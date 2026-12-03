package main

import (
	"bufio"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"strings"
	"time"

	cerrdefs "github.com/containerd/errdefs"
	"github.com/jackc/pgx/v5"
	"github.com/moby/moby/client"
)

// mcp-proxy prints every captured line to its stdout with one of these prefixes
var proxyLogPrefixes = []struct{ prefix, logType string }{
	{"[STDOUT] - ", "mcp_stdout"},
	{"[STDERR] - ", "mcp_stderr"},
	{"[STDIN] - ", "mcp_stdin"},
	{"[CMD] - ", "cmd_log"},
}

// parseProxyLine maps a mcp-proxy stdout line to an instance_logs type; other lines are proxy diagnostics
func parseProxyLine(line string) (string, string, bool) {
	for _, p := range proxyLogPrefixes {
		if msg, ok := strings.CutPrefix(line, p.prefix); ok && strings.TrimSpace(msg) != "" {
			return p.logType, msg, true
		}
	}
	return "", "", false
}

// logState is a follower's position in a container's log stream
type logState struct {
	since       time.Time
	lastType    string
	lastMessage string
}

type logFollower struct {
	state   logState
	running bool
	again   bool
}

// followLogs persists a container's mcp-proxy output until the container stops; safe to call on every start
func (m *Mathom) followLogs(instanceID, containerID string) {
	m.logMu.Lock()
	defer m.logMu.Unlock()
	if m.followers == nil {
		m.followers = map[string]*logFollower{}
	}
	f, ok := m.followers[containerID]
	if !ok {
		f = &logFollower{}
		m.followers[containerID] = f
	}
	if f.running {
		f.again = true
		return
	}
	f.running = true
	go m.runFollower(instanceID, containerID, f, !ok)
}

func (m *Mathom) isFollowing(containerID string) bool {
	m.logMu.Lock()
	defer m.logMu.Unlock()
	f, ok := m.followers[containerID]
	return ok && f.running
}

func (m *Mathom) runFollower(instanceID, containerID string, f *logFollower, fresh bool) {
	ctx := context.Background()
	if fresh {
		if err := m.loadLogState(ctx, instanceID, &f.state); err != nil {
			log.Printf("logs %s: loading position: %v", containerID, err)
		}
	}
	for {
		if err := m.streamLogs(ctx, instanceID, containerID, &f.state); err != nil {
			log.Printf("logs %s: %v", containerID, err)
		}
		res, err := m.containerRuntime.ContainerInspect(ctx, containerID, client.ContainerInspectOptions{})
		m.logMu.Lock()
		switch {
		case cerrdefs.IsNotFound(err):
			delete(m.followers, containerID)
			m.logMu.Unlock()
			return
		case err == nil && !res.Container.State.Running && !f.again:
			f.running = false
			m.logMu.Unlock()
			return
		}
		f.again = false
		m.logMu.Unlock()
		time.Sleep(time.Second)
	}
}

// loadLogState resumes after the newest stored row, so a podrift restart does not re-insert old output
func (m *Mathom) loadLogState(ctx context.Context, instanceID string, st *logState) error {
	err := m.db.QueryRow(ctx,
		"SELECT timestamp, log_type, message FROM instance_logs WHERE instance_id = $1 ORDER BY timestamp DESC LIMIT 1",
		instanceID).Scan(&st.since, &st.lastType, &st.lastMessage)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	st.since = st.since.UTC()
	return err
}

func (m *Mathom) streamLogs(ctx context.Context, instanceID, containerID string, st *logState) error {
	opts := client.ContainerLogsOptions{ShowStdout: true, Follow: true, Timestamps: true}
	if !st.since.IsZero() {
		// the daemon includes entries at exactly since
		next := st.since.Add(time.Nanosecond)
		opts.Since = fmt.Sprintf("%d.%09d", next.Unix(), next.Nanosecond())
	}
	rc, err := m.containerRuntime.ContainerLogs(ctx, containerID, opts)
	if err != nil {
		return err
	}
	defer rc.Close()
	return m.persistLogs(ctx, instanceID, rc, st)
}

// persistLogs reads a multiplexed, timestamped docker log stream and writes instance_logs rows
func (m *Mathom) persistLogs(ctx context.Context, instanceID string, r io.Reader, st *logState) error {
	br := bufio.NewReader(r)
	hdr := make([]byte, 8)
	var line strings.Builder
	for {
		if _, err := io.ReadFull(br, hdr); err != nil {
			if errors.Is(err, io.EOF) {
				return nil
			}
			return err
		}
		payload := make([]byte, binary.BigEndian.Uint32(hdr[4:]))
		if _, err := io.ReadFull(br, payload); err != nil {
			return err
		}
		tsText, content, ok := strings.Cut(string(payload), " ")
		if !ok {
			return fmt.Errorf("log frame without timestamp: %q", payload)
		}
		ts, err := time.Parse(time.RFC3339Nano, tsText)
		if err != nil {
			return fmt.Errorf("log frame timestamp: %w", err)
		}
		// the daemon splits long lines into partial frames
		content, complete := strings.CutSuffix(content, "\n")
		line.WriteString(content)
		if !complete {
			continue
		}
		text := line.String()
		line.Reset()
		if err := m.persistLine(ctx, instanceID, ts, text, st); err != nil {
			return err
		}
		st.since = ts
	}
}

func (m *Mathom) persistLine(ctx context.Context, instanceID string, ts time.Time, text string, st *logState) error {
	logType, message, ok := parseProxyLine(text)
	if !ok {
		return nil
	}
	// mcp-proxy prints process_exit twice in a row
	if logType == "cmd_log" && logType == st.lastType && message == st.lastMessage {
		return nil
	}
	st.lastType, st.lastMessage = logType, message

	batch := &pgx.Batch{}
	batch.Queue("INSERT INTO instance_logs (instance_id, level, message, timestamp, log_type) VALUES ($1, 'info', $2, $3, $4)",
		instanceID, message, ts.UTC(), logType)
	if status, exitCode, ok := processEventStatus(message); ok {
		batch.Queue("UPDATE instances SET status = $2, exit_code = COALESCE($3, exit_code) WHERE id = $1", instanceID, status, exitCode)
	} else {
		batch.Queue("UPDATE instances SET status = 'running' WHERE id = $1 AND status <> 'running'", instanceID)
	}
	return m.db.SendBatch(ctx, batch).Close()
}

// processEventStatus maps mcp-proxy process events to an instance status
func processEventStatus(message string) (string, *string, bool) {
	var ev struct {
		Event        string       `json:"event"`
		Action       string       `json:"action"`
		ExitCode     *json.Number `json:"exit_code"`
		SignalNumber *json.Number `json:"signal_number"`
	}
	if json.Unmarshal([]byte(message), &ev) != nil {
		return "", nil, false
	}
	switch ev.Event {
	case "process_start":
		return "running", nil, true
	case "process_exit":
		for _, n := range []*json.Number{ev.SignalNumber, ev.ExitCode} {
			if n != nil {
				code := n.String()
				return "exited", &code, true
			}
		}
		return "exited", nil, true
	case "signal_received":
		if ev.Action == "shutting_down" {
			return "exited", nil, true
		}
	}
	return "", nil, false
}
