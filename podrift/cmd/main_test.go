package main

import (
	"bufio"
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"go.jetify.com/typeid"

	"github.com/stephenlacy/podrift/pkg"
)

func TestContainerIndexMatchesTypeIDAgainstDBUUID(t *testing.T) {
	// pgx scans instances.id (uuid) into Container.ID as a plain uuid string
	dbUUID := "01936f1e-7c2a-7d4b-9a3e-5f6a7b8c9d0e"
	containers := []*pkg.Container{{ID: "01936f1e-0000-7000-8000-000000000000"}, {ID: dbUUID}}

	for _, prefix := range []string{"instances", "instance"} {
		tid, err := typeid.FromUUIDWithPrefix(prefix, dbUUID)
		if err != nil {
			t.Fatal(err)
		}
		if got := containerIndex(containers, tid.String()); got != 1 {
			t.Fatalf("%s: containerIndex = %d, want 1", tid, got)
		}
	}
}

func proxyTo(t *testing.T, upstream *httptest.Server) *httptest.Server {
	t.Helper()
	m := &Mathom{}
	m.proxy = m.createReverseProxy()
	host := strings.TrimPrefix(upstream.URL, "http://")
	front := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r = r.WithContext(context.WithValue(r.Context(), KeyRequestContainer, &pkg.Container{Host: host}))
		r.URL.Path = "/"
		m.proxy.ServeHTTP(w, r)
	}))
	t.Cleanup(front.Close)
	return front
}

func TestReverseProxyForwardsMcpHeadersAndDelete(t *testing.T) {
	var gotMethod, gotSession, gotVersion string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotMethod = r.Method
		gotSession = r.Header.Get("Mcp-Session-Id")
		gotVersion = r.Header.Get("Mcp-Protocol-Version")
		w.Header().Set("Mcp-Session-Id", "sess-2")
		w.WriteHeader(http.StatusOK)
	}))
	defer upstream.Close()
	front := proxyTo(t, upstream)

	req, _ := http.NewRequest(http.MethodDelete, front.URL+"/mcp/x", nil)
	req.Header.Set("Mcp-Session-Id", "sess-1")
	req.Header.Set("Mcp-Protocol-Version", "2025-11-25")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if gotMethod != http.MethodDelete || gotSession != "sess-1" || gotVersion != "2025-11-25" {
		t.Fatalf("upstream got method=%q session=%q version=%q", gotMethod, gotSession, gotVersion)
	}
	if res.Header.Get("Mcp-Session-Id") != "sess-2" {
		t.Fatalf("response session = %q", res.Header.Get("Mcp-Session-Id"))
	}
}

func TestReverseProxyStreamsSSE(t *testing.T) {
	release := make(chan struct{})
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		io.WriteString(w, "data: first\n\n")
		w.(http.Flusher).Flush()
		<-release
	}))
	defer upstream.Close()
	defer close(release)
	front := proxyTo(t, upstream)

	res, err := http.Get(front.URL + "/mcp/x")
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()

	line := make(chan string, 1)
	go func() {
		l, _ := bufio.NewReader(res.Body).ReadString('\n')
		line <- l
	}()
	select {
	case l := <-line:
		if l != "data: first\n" {
			t.Fatalf("got %q", l)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("first SSE event was buffered by the proxy")
	}
}

func TestWrapperBuildOptionsRemovesIntermediateContainers(t *testing.T) {
	// the moby client sends rm=0 unless Remove is set, leaking build containers
	opts := wrapperBuildOptions("mathom-wrapped-mcp-everything", "mcp/everything")
	if !opts.Remove || !opts.ForceRemove {
		t.Fatalf("Remove=%v ForceRemove=%v, want both true", opts.Remove, opts.ForceRemove)
	}
	if len(opts.Tags) != 1 || opts.Tags[0] != "mathom-wrapped-mcp-everything" {
		t.Fatalf("Tags = %v", opts.Tags)
	}
	if base := opts.BuildArgs["BASE_IMAGE"]; base == nil || *base != "mcp/everything" {
		t.Fatalf("BASE_IMAGE = %v", base)
	}
}
