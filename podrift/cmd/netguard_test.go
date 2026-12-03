package main

import (
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/stephenlacy/podrift/pkg"
)

// probe prints "<name> OPEN|blocked" per target; host.docker.internal is also dialed by IP to defeat DNS-only blocks
const probeScript = `
t() { if wget -q -T 3 -O - "$2" >/dev/null 2>&1; then echo "$1 OPEN"; else echo "$1 blocked"; fi; }
GW=$(ip route | awk '/default/ {print $3}')
t gateway http://$GW:$PORT/
for ip in $(getent ahostsv4 host.docker.internal | awk '{print $1}' | sort -u); do t "hostip-$ip" http://$ip:$PORT/; done
t egress https://registry.npmjs.org/
`

func probe(t *testing.T, port int, dockerArgs ...string) map[string]bool {
	t.Helper()
	args := append([]string{"run", "--rm", "--label", "podrift-test=1", "-e", fmt.Sprintf("PORT=%d", port)}, dockerArgs...)
	args = append(args, probeImage, "sh", "-c", probeScript)
	out, err := exec.Command("docker", args...).CombinedOutput()
	if err != nil {
		t.Fatalf("probe: %v\n%s", err, out)
	}
	res := map[string]bool{}
	for _, l := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		if f := strings.Fields(l); len(f) == 2 {
			res[f[0]] = f[1] == "OPEN"
		}
	}
	t.Logf("%v: %v", dockerArgs, res)
	return res
}

func TestGuardBlocksHostAllowsEgress(t *testing.T) {
	m := &Mathom{containerRuntime: dockerClient(t)}
	mcpNetwork = "podrift-test-mcp"
	t.Cleanup(func() { mcpNetwork = defaultMcpNetwork })

	// all interfaces, so Docker Desktop (host.docker.internal) and Linux (gateway) both reach it
	ln, err := net.Listen("tcp", "0.0.0.0:0")
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "host") })}
	go srv.Serve(ln)
	t.Cleanup(func() { srv.Close() })
	port := ln.Addr().(*net.TCPAddr).Port

	guard := fmt.Sprintf("podrift-test-guard-%d", time.Now().UnixNano())
	t.Cleanup(func() {
		exec.Command("docker", "rm", "-f", guard+"-mcp", guard).Run()
		exec.Command("docker", "network", "rm", mcpNetwork).Run()
	})
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	host, guardID, err := m.ensureGuard(ctx, guard)
	if err != nil {
		t.Fatal(err)
	}

	// control: the same network without the guard reaches the host
	control := probe(t, port, "--network", mcpNetwork)
	reachable := 0
	for k, open := range control {
		if k != "egress" && open {
			reachable++
		}
	}
	if reachable == 0 {
		t.Fatalf("control probe reached no host path, test proves nothing: %v", control)
	}

	guarded := probe(t, port, "--network", "container:"+guard, "--cap-drop", "NET_RAW")
	for k, open := range guarded {
		if k != "egress" && open {
			t.Errorf("guarded container reached the host via %s", k)
		}
	}
	if !guarded["egress"] {
		t.Errorf("guarded container lost internet egress: %v", guarded)
	}

	// podrift reaches the container's port 80 through the guard's loopback binding
	if out, err := exec.Command("docker", "run", "-d", "--name", guard+"-mcp", "--label", "podrift-test=1",
		"--network", "container:"+guard, "--cap-drop", "NET_RAW", probeImage,
		"node", "-e", `require("http").createServer((q,s)=>s.end("mcp")).listen(80)`).CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	waitFor(t, "published port", func() bool {
		res, err := http.Get("http://" + host)
		if err != nil {
			return false
		}
		defer res.Body.Close()
		b, _ := io.ReadAll(res.Body)
		return string(b) == "mcp"
	})

	// the MCP container cannot lift the rules
	out, _ := exec.Command("docker", "exec", guard+"-mcp", "sh", "-c",
		"apk add -q iptables >/dev/null 2>&1; iptables -P OUTPUT ACCEPT && iptables -F OUTPUT && echo LIFTED").CombinedOutput()
	if strings.Contains(string(out), "LIFTED") {
		t.Fatalf("MCP container flushed the guard rules: %s", out)
	}

	// a second call reuses the running guard
	host2, id2, err := m.ensureGuard(ctx, guard)
	if err != nil || host2 != host || id2 != guardID {
		t.Fatalf("ensureGuard again = %q %q, %v; want %q %q", host2, id2, err, host, guardID)
	}

	// docker pins NetworkMode to the guard's ID, so a recreated guard must be reported
	if err := exec.Command("docker", "rm", "-f", guard+"-mcp", guard).Run(); err != nil {
		t.Fatal(err)
	}
	_, id3, err := m.ensureGuard(ctx, guard)
	if err != nil || id3 == guardID {
		t.Fatalf("recreated guard id = %q, %v; old %q", id3, err, guardID)
	}
}

func TestMcpContainerRecreatedWhenGuardChanges(t *testing.T) {
	item := &pkg.Container{ContainerID: "c1", GuardID: "g1"}
	resetIfGuardChanged(item, "g1")
	if item.ContainerID != "c1" {
		t.Fatal("same guard dropped the container")
	}
	resetIfGuardChanged(item, "g2")
	if item.ContainerID != "" || item.GuardID != "g2" {
		t.Fatalf("container = %q guard = %q, want recreate against g2", item.ContainerID, item.GuardID)
	}
}
