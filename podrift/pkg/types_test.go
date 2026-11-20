package pkg

import (
	"encoding/json"
	"testing"
)

// body the dashboard posts to /run: JSON.stringify of a drizzle instances row
const dashboardInstance = `{
	"id": "instances_01jz8d3k7xf0q9s3m5v1n2b4c6",
	"createdAt": "2026-11-20T09:00:00.000Z",
	"updatedAt": "2026-11-20T09:00:00.000Z",
	"userId": "users_01jz8d3k7xf0q9s3m5v1n2b4c7",
	"runtime": "ghcr.io/stephenlacy/mathom/mathom-proxy:main",
	"name": "@modelcontextprotocol/server-everything",
	"cmd": "npx",
	"args": ["-y"],
	"env": {"FOO": "bar"},
	"status": "exited",
	"exitCode": "1",
	"slug": "",
	"apiKey": "key"
}`

func TestRunRequestDecodesDashboardInstance(t *testing.T) {
	var req RunRequest
	if err := json.Unmarshal([]byte(dashboardInstance), &req); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if req.ID != "instances_01jz8d3k7xf0q9s3m5v1n2b4c6" {
		t.Fatalf("id = %q", req.ID)
	}
}

func TestRunRequestDecodesNullExitCode(t *testing.T) {
	var req RunRequest
	if err := json.Unmarshal([]byte(`{"id":"instances_01jz8d3k7xf0q9s3m5v1n2b4c6","exitCode":null}`), &req); err != nil {
		t.Fatalf("decode: %v", err)
	}
}
