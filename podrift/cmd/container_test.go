package main

import (
	"net/netip"
	"slices"
	"strings"
	"testing"

	"github.com/stephenlacy/podrift/pkg"
)

func TestGuardHostConfigBindsLoopback(t *testing.T) {
	bindings := guardHostConfig().PortBindings[containerTCPPort]
	if len(bindings) != 1 {
		t.Fatalf("bindings = %v", bindings)
	}
	if want := netip.MustParseAddr("127.0.0.1"); bindings[0].HostIP != want {
		t.Fatalf("HostIP = %v, want %v", bindings[0].HostIP, want)
	}
}

func TestMcpHostConfigJoinsGuardWithoutRawSockets(t *testing.T) {
	hc := mcpHostConfig("abc123")
	if hc.NetworkMode != "container:abc123" {
		t.Fatalf("NetworkMode = %q", hc.NetworkMode)
	}
	// AF_PACKET sockets would bypass the guard's netfilter rules
	if !slices.Contains(hc.CapDrop, "NET_RAW") {
		t.Fatalf("CapDrop = %v", hc.CapDrop)
	}
	if len(hc.PortBindings) != 0 || len(hc.CapAdd) != 0 {
		t.Fatalf("PortBindings = %v CapAdd = %v", hc.PortBindings, hc.CapAdd)
	}
}

func TestContainerEnvHasNoDashboardCredentials(t *testing.T) {
	item := &pkg.Container{ApiKey: "instance-secret-key", Env: map[string]string{"FOO": "bar"}}
	env := containerEnv(item)
	if !slices.Equal(env, []string{"FOO=bar"}) {
		t.Fatalf("env = %q", env)
	}
	for _, e := range env {
		if strings.Contains(e, item.ApiKey) {
			t.Fatalf("env leaks the instance key: %q", e)
		}
	}
	for _, wrapped := range []bool{false, true} {
		entrypoint, cmd := containerCommand(&pkg.Container{Name: "srv"}, wrapped, []string{"/bin/server"})
		for _, a := range append(entrypoint, cmd...) {
			if strings.Contains(a, "log-url") || strings.Contains(a, "access-token") {
				t.Fatalf("wrapped=%v command passes %q", wrapped, a)
			}
		}
	}
}

func TestWrappedImageNameDependsOnBaseImageID(t *testing.T) {
	a := wrappedImageName("acme-tools/server", "sha256:"+hex64('a'))
	b := wrappedImageName("acme/tools-server", "sha256:"+hex64('b'))
	if a == b {
		t.Fatalf("distinct base images share wrapper name %q", a)
	}
	rebuilt := wrappedImageName("acme-tools/server", "sha256:"+hex64('c'))
	if a == rebuilt {
		t.Fatalf("new base image ID reuses stale wrapper %q", a)
	}
}

func hex64(c byte) string {
	b := make([]byte, 64)
	for i := range b {
		b[i] = c
	}
	return string(b)
}

func TestWrappedContainerCommandPassesBaseCmdVerbatim(t *testing.T) {
	baseCmd := []string{"/bin/server", "it's", "a\nRUN touch /pwned", "$(id)"}
	entrypoint, cmd := containerCommand(&pkg.Container{}, true, baseCmd)
	if !slices.Equal(entrypoint, []string{"/usr/local/bin/mcp-proxy"}) {
		t.Fatalf("entrypoint = %q", entrypoint)
	}
	want := append(slices.Clone(LaunchArgs), baseCmd...)
	if !slices.Equal(cmd, want) {
		t.Fatalf("cmd = %q, want %q", cmd, want)
	}
}
