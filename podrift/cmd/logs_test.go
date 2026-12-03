package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/moby/moby/client"
)

// probeImage is a local alpine image with sh, wget and getent
const probeImage = "node:26-alpine"

func TestParseProxyLine(t *testing.T) {
	cases := []struct {
		line, logType, message string
		ok                     bool
	}{
		{"[STDOUT] - {\"id\":1}", "mcp_stdout", "{\"id\":1}", true},
		{"[STDERR] - boom", "mcp_stderr", "boom", true},
		{"[STDIN] - {\"method\":\"x\"}", "mcp_stdin", "{\"method\":\"x\"}", true},
		{"[CMD] - {\"event\":\"process_start\"}", "cmd_log", "{\"event\":\"process_start\"}", true},
		{"\x1b[2m2026-11-20T18:48:50Z\x1b[0m INFO rmcp_proxy: Starting", "", "", false},
		{"[STDOUT] -", "", "", false},
	}
	for _, c := range cases {
		logType, message, ok := parseProxyLine(c.line)
		if logType != c.logType || message != c.message || ok != c.ok {
			t.Errorf("parseProxyLine(%q) = %q, %q, %v", c.line, logType, message, ok)
		}
	}
}

// frame encodes one docker log stream frame as the daemon sends it with timestamps
func frame(ts time.Time, payload string) []byte {
	body := ts.UTC().Format(time.RFC3339Nano) + " " + payload
	hdr := make([]byte, 8)
	hdr[0] = 1
	binary.BigEndian.PutUint32(hdr[4:], uint32(len(body)))
	return append(hdr, body...)
}

type logRow struct {
	logType, level, message string
	ts                      time.Time
}

func instanceLogRows(t *testing.T, f *fixture, instanceUUID string) []logRow {
	t.Helper()
	rows, err := f.db.Query(context.Background(),
		"SELECT log_type, level, message, timestamp FROM instance_logs WHERE instance_id = $1 ORDER BY timestamp, created_at", instanceUUID)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var out []logRow
	for rows.Next() {
		var r logRow
		if err := rows.Scan(&r.logType, &r.level, &r.message, &r.ts); err != nil {
			t.Fatal(err)
		}
		out = append(out, r)
	}
	return out
}

func instanceStatus(t *testing.T, f *fixture, instanceUUID string) (string, *string) {
	t.Helper()
	var status string
	var exitCode *string
	if err := f.db.QueryRow(context.Background(), "SELECT status, exit_code FROM instances WHERE id = $1", instanceUUID).Scan(&status, &exitCode); err != nil {
		t.Fatal(err)
	}
	return status, exitCode
}

func TestPersistLogsWritesInstanceLogs(t *testing.T) {
	f := newFixture(t)
	f.insertInstance(t, f.instance, f.userA, "k")
	id := f.instance.UUID()

	t0 := time.Date(2026, 11, 20, 10, 0, 0, 123456000, time.UTC)
	long := strings.Repeat("x", 40)
	exit := `{"event":"process_exit","exit_type":"normal","exit_code":3,"timestamp":"t"}`
	var stream bytes.Buffer
	for _, b := range [][]byte{
		frame(t0, "\x1b[2mtracing noise\x1b[0m\n"),
		frame(t0.Add(time.Second), `[CMD] - {"event":"process_start","command":"node"}`+"\n"),
		frame(t0.Add(2*time.Second), `[STDIN] - {"jsonrpc":"2.0","id":0}`+"\n"),
		// a long line arrives as partial frames, each with its own timestamp
		frame(t0.Add(3*time.Second), "[STDOUT] - "+long[:10]),
		frame(t0.Add(3*time.Second), long[10:]+"\n"),
		frame(t0.Add(4*time.Second), "[STDERR] - warn\n"),
		// mcp-proxy prints process_exit twice
		frame(t0.Add(5*time.Second), "[CMD] - "+exit+"\n"),
		frame(t0.Add(5*time.Second), "[CMD] - "+exit+"\n"),
	} {
		stream.Write(b)
	}

	st := &logState{}
	if err := f.app.persistLogs(context.Background(), id, &stream, st); err != nil {
		t.Fatal(err)
	}

	want := []logRow{
		{"cmd_log", "info", `{"event":"process_start","command":"node"}`, t0.Add(time.Second)},
		{"mcp_stdin", "info", `{"jsonrpc":"2.0","id":0}`, t0.Add(2 * time.Second)},
		{"mcp_stdout", "info", long, t0.Add(3 * time.Second)},
		{"mcp_stderr", "info", "warn", t0.Add(4 * time.Second)},
		{"cmd_log", "info", exit, t0.Add(5 * time.Second)},
	}
	got := instanceLogRows(t, f, id)
	if len(got) != len(want) {
		t.Fatalf("rows = %+v", got)
	}
	for i := range want {
		if got[i].logType != want[i].logType || got[i].level != want[i].level || got[i].message != want[i].message || !got[i].ts.Equal(want[i].ts) {
			t.Errorf("row %d = %+v, want %+v", i, got[i], want[i])
		}
	}
	if !st.since.Equal(t0.Add(5 * time.Second)) {
		t.Errorf("since = %v", st.since)
	}

	status, exitCode := instanceStatus(t, f, id)
	if status != "exited" || exitCode == nil || *exitCode != "3" {
		t.Fatalf("status = %q exit_code = %v", status, exitCode)
	}
}

func TestPersistLogsMarksRunningOnOutput(t *testing.T) {
	f := newFixture(t)
	f.insertInstance(t, f.instance, f.userA, "k")
	id := f.instance.UUID()

	stream := bytes.NewReader(frame(time.Now(), "[STDERR] - listening\n"))
	if err := f.app.persistLogs(context.Background(), id, stream, &logState{}); err != nil {
		t.Fatal(err)
	}
	if status, _ := instanceStatus(t, f, id); status != "running" {
		t.Fatalf("status = %q", status)
	}
}

func dockerClient(t *testing.T) *client.Client {
	t.Helper()
	c, err := client.New(client.FromEnv)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close() })
	return c
}

func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(30 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(100 * time.Millisecond)
	}
}

func TestFollowLogsPersistsContainerOutputAcrossRestarts(t *testing.T) {
	f := newFixture(t)
	f.insertInstance(t, f.instance, f.userA, "k")
	id := f.instance.UUID()
	f.app.containerRuntime = dockerClient(t)

	// prints one line per start, then exits
	out, err := exec.Command("docker", "run", "-d", "--label", "podrift-test=1", probeImage,
		"sh", "-c", `echo "[STDOUT] - started $(date +%s%N)"; echo "[CMD] - {\"event\":\"process_exit\",\"exit_code\":0}"; sleep 1`).Output()
	if err != nil {
		t.Fatal(err)
	}
	containerID := strings.TrimSpace(string(out))
	t.Cleanup(func() { exec.Command("docker", "rm", "-f", containerID).Run() })

	f.app.followLogs(id, containerID)
	waitFor(t, "first run logs", func() bool { return len(instanceLogRows(t, f, id)) == 2 })

	// the follower ends with the container and picks up where it left off
	waitFor(t, "container exit", func() bool {
		o, _ := exec.Command("docker", "inspect", "-f", "{{.State.Running}}", containerID).Output()
		return strings.TrimSpace(string(o)) == "false"
	})
	if err := exec.Command("docker", "start", containerID).Run(); err != nil {
		t.Fatal(err)
	}
	f.app.followLogs(id, containerID)
	waitFor(t, "second run logs", func() bool { return len(instanceLogRows(t, f, id)) == 4 })

	rows := instanceLogRows(t, f, id)
	if rows[0].message == rows[2].message {
		t.Fatalf("second run duplicated the first: %+v", rows)
	}
	for i, typ := range []string{"mcp_stdout", "cmd_log", "mcp_stdout", "cmd_log"} {
		if rows[i].logType != typ {
			t.Fatalf("row %d type = %q: %+v", i, rows[i].logType, rows)
		}
	}

	if err := exec.Command("docker", "rm", "-f", containerID).Run(); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "follower to stop after removal", func() bool { return !f.app.isFollowing(containerID) })
	time.Sleep(500 * time.Millisecond)
	if n := len(instanceLogRows(t, f, id)); n != 4 {
		t.Fatalf("rows after removal = %d", n)
	}
}
