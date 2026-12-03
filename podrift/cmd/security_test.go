package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"go.jetify.com/typeid"

	"github.com/stephenlacy/podrift/internal/testdb"
	"github.com/stephenlacy/podrift/pkg"
)

func TestMain(m *testing.M) { testdb.Main(m) }

type fixture struct {
	db       *pgxpool.Pool
	app      *Mathom
	mux      *http.ServeMux
	hits     *atomic.Int32
	userA    typeid.AnyID
	userB    typeid.AnyID
	instance typeid.AnyID
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	f := &fixture{db: testdb.Pool(t), hits: &atomic.Int32{}}
	f.userA = mustTypeID(t, "users")
	f.userB = mustTypeID(t, "users")
	f.instance = mustTypeID(t, "instances")

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.hits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(upstream.Close)

	f.app = &Mathom{db: f.db, oauthClients: &pkg.AuthCache{}, client: &http.Client{Timeout: time.Second}}
	f.app.proxy = f.app.createReverseProxy()
	// running container so the proxy path never touches docker
	f.app.containers = []*pkg.Container{{
		ID:        f.instance.UUID(),
		TypeID:    f.instance.String(),
		Host:      strings.TrimPrefix(upstream.URL, "http://"),
		StartedAt: time.Now().UnixMilli(),
	}}
	f.mux = http.NewServeMux()
	f.mux.HandleFunc("/run", f.app.runHandler)
	f.mux.HandleFunc("/mcp/{id}", f.app.directHandler)
	return f
}

func mustTypeID(t *testing.T, prefix string) typeid.AnyID {
	t.Helper()
	id, err := typeid.WithPrefix(prefix)
	if err != nil {
		t.Fatal(err)
	}
	return id
}

// better-auth defaultKeyHasher: base64url(sha256(key)) without padding
func betterAuthHash(key string) string {
	sum := sha256.Sum256([]byte(key))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

type keyOpts struct {
	configID  string
	enabled   *bool
	expiresAt *time.Time
}

func boolPtr(b bool) *bool { return &b }

func (f *fixture) insertKey(t *testing.T, raw string, user typeid.AnyID, o keyOpts) {
	t.Helper()
	if o.configID == "" {
		o.configID = "default"
	}
	if o.enabled == nil {
		o.enabled = boolPtr(true)
	}
	_, err := f.db.Exec(context.Background(),
		"INSERT INTO api_keys (config_id, key, user_id, enabled, expires_at) VALUES ($1, $2, $3, $4, $5)",
		o.configID, betterAuthHash(raw), user.UUID(), *o.enabled, o.expiresAt)
	if err != nil {
		t.Fatal(err)
	}
}

func (f *fixture) insertInstance(t *testing.T, id typeid.AnyID, user typeid.AnyID, apiKey string) {
	t.Helper()
	_, err := f.db.Exec(context.Background(),
		`INSERT INTO instances (id, user_id, runtime, name, cmd, args, env, api_key) VALUES ($1, $2, 'ghcr.io/stephenlacy/mathom/mathom-proxy:main', 'srv', 'npx', '[]', '{}', $3)`,
		id.UUID(), user.UUID(), apiKey)
	if err != nil {
		t.Fatal(err)
	}
}

// insertToken stores an access token the way dashboard/src/lib/oauth/helpers.ts does
func (f *fixture) insertToken(t *testing.T, user typeid.AnyID, expiresAt time.Time) string {
	t.Helper()
	grant := mustTypeID(t, "oauth_grants")
	token := user.String() + ":" + grant.String() + ":" + "s3cretS3cretS3cretS3cretS3cretS3"
	sum := sha256.Sum256([]byte(token))
	_, err := f.db.Exec(context.Background(),
		"INSERT INTO oauth_tokens (grant_id, user_id, token_id, expires_at) VALUES ($1, $2, $3, $4)",
		grant.UUID(), user.UUID(), hex.EncodeToString(sum[:]), expiresAt.UTC())
	if err != nil {
		t.Fatal(err)
	}
	return token
}

func (f *fixture) mcp(headers map[string]string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodPost, "/mcp/"+f.instance.String(), strings.NewReader("{}"))
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	w := httptest.NewRecorder()
	f.mux.ServeHTTP(w, req)
	return w
}

func (f *fixture) run(id typeid.AnyID, apiKey string) *httptest.ResponseRecorder {
	body, _ := json.Marshal(map[string]string{"id": id.String()})
	req := httptest.NewRequest(http.MethodPost, "/run", bytes.NewReader(body))
	req.Header.Set("X-Api-Key", apiKey)
	w := httptest.NewRecorder()
	f.mux.ServeHTTP(w, req)
	return w
}

func expect(t *testing.T, f *fixture, w *httptest.ResponseRecorder, status int, proxied bool) {
	t.Helper()
	if w.Code != status {
		t.Fatalf("status = %d, want %d (body %q)", w.Code, status, w.Body.String())
	}
	if got := f.hits.Load() > 0; got != proxied {
		t.Fatalf("proxied to container = %v, want %v", got, proxied)
	}
}

func TestDirectHandlerAcceptsOwnerApiKey(t *testing.T) {
	f := newFixture(t)
	f.insertInstance(t, f.instance, f.userA, "inst-key")
	f.insertKey(t, "user-a-key", f.userA, keyOpts{})
	expect(t, f, f.mcp(map[string]string{"X-Api-Key": "user-a-key"}), http.StatusOK, true)
}

// C1
func TestDirectHandlerRejectsOtherUsersApiKey(t *testing.T) {
	f := newFixture(t)
	f.insertInstance(t, f.instance, f.userA, "inst-key")
	f.insertKey(t, "user-b-key", f.userB, keyOpts{})
	expect(t, f, f.mcp(map[string]string{"X-Api-Key": "user-b-key"}), http.StatusNotFound, false)
}

// C1
func TestDirectHandlerRejectsOtherUsersOAuthToken(t *testing.T) {
	f := newFixture(t)
	f.insertInstance(t, f.instance, f.userA, "inst-key")
	token := f.insertToken(t, f.userB, time.Now().Add(time.Hour))
	expect(t, f, f.mcp(map[string]string{"Authorization": "Bearer " + token}), http.StatusNotFound, false)
}

func TestDirectHandlerAcceptsOwnerOAuthToken(t *testing.T) {
	f := newFixture(t)
	f.insertInstance(t, f.instance, f.userA, "inst-key")
	token := f.insertToken(t, f.userA, time.Now().Add(time.Hour))
	expect(t, f, f.mcp(map[string]string{"Authorization": "Bearer " + token}), http.StatusOK, true)
}

// C2
func TestDirectHandlerRejectsForgedOAuthSecret(t *testing.T) {
	f := newFixture(t)
	f.insertInstance(t, f.instance, f.userA, "inst-key")
	token := f.insertToken(t, f.userA, time.Now().Add(time.Hour))
	forged := token[:strings.LastIndex(token, ":")+1] + "guessed"
	expect(t, f, f.mcp(map[string]string{"Authorization": "Bearer " + forged}), http.StatusUnauthorized, false)
}

func TestDirectHandlerRejectsExpiredOAuthToken(t *testing.T) {
	f := newFixture(t)
	f.insertInstance(t, f.instance, f.userA, "inst-key")
	token := f.insertToken(t, f.userA, time.Now().Add(-time.Minute))
	expect(t, f, f.mcp(map[string]string{"Authorization": "Bearer " + token}), http.StatusUnauthorized, false)
}

// H3
func TestDirectHandlerRejectsDisabledApiKey(t *testing.T) {
	f := newFixture(t)
	f.insertInstance(t, f.instance, f.userA, "inst-key")
	f.insertKey(t, "user-a-key", f.userA, keyOpts{enabled: boolPtr(false)})
	expect(t, f, f.mcp(map[string]string{"X-Api-Key": "user-a-key"}), http.StatusUnauthorized, false)
}

// H3
func TestDirectHandlerRejectsExpiredApiKey(t *testing.T) {
	f := newFixture(t)
	f.insertInstance(t, f.instance, f.userA, "inst-key")
	past := time.Now().UTC().Add(-time.Minute)
	f.insertKey(t, "user-a-key", f.userA, keyOpts{expiresAt: &past})
	expect(t, f, f.mcp(map[string]string{"X-Api-Key": "user-a-key"}), http.StatusUnauthorized, false)
}

func TestDirectHandlerAcceptsUnexpiredApiKey(t *testing.T) {
	f := newFixture(t)
	f.insertInstance(t, f.instance, f.userA, "inst-key")
	future := time.Now().UTC().Add(time.Hour)
	f.insertKey(t, "user-a-key", f.userA, keyOpts{expiresAt: &future})
	expect(t, f, f.mcp(map[string]string{"X-Api-Key": "user-a-key"}), http.StatusOK, true)
}

// H3: container keys must not reach podrift's user-auth path
func TestDirectHandlerRejectsInstanceKey(t *testing.T) {
	f := newFixture(t)
	f.insertInstance(t, f.instance, f.userA, "inst-key")
	f.insertKey(t, "inst-key", f.userA, keyOpts{configID: "instance"})
	expect(t, f, f.mcp(map[string]string{"X-Api-Key": "inst-key"}), http.StatusUnauthorized, false)
}

func TestRunHandlerAcceptsBoundInstanceKey(t *testing.T) {
	f := newFixture(t)
	f.insertInstance(t, f.instance, f.userA, "inst-key")
	f.insertKey(t, "inst-key", f.userA, keyOpts{configID: "instance"})
	if w := f.run(f.instance, "inst-key"); w.Code != http.StatusOK {
		t.Fatalf("status = %d (body %q)", w.Code, w.Body.String())
	}
}

// C1: a container key may only (re)register its own instance
func TestRunHandlerRejectsKeyOfAnotherInstance(t *testing.T) {
	f := newFixture(t)
	other := mustTypeID(t, "instances")
	f.insertInstance(t, f.instance, f.userA, "inst-key")
	f.insertInstance(t, other, f.userA, "other-key")
	f.insertKey(t, "other-key", f.userA, keyOpts{configID: "instance"})
	if w := f.run(f.instance, "other-key"); w.Code != http.StatusNotFound {
		t.Fatalf("status = %d, want 404 (body %q)", w.Code, w.Body.String())
	}
}

// H3: /run is only reachable with the instance's own key
func TestRunHandlerRejectsUserKey(t *testing.T) {
	f := newFixture(t)
	f.insertInstance(t, f.instance, f.userA, "inst-key")
	f.insertKey(t, "user-a-key", f.userA, keyOpts{})
	if w := f.run(f.instance, "user-a-key"); w.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401 (body %q)", w.Code, w.Body.String())
	}
}

// H3
func TestRunHandlerRejectsDisabledInstanceKey(t *testing.T) {
	f := newFixture(t)
	f.insertInstance(t, f.instance, f.userA, "inst-key")
	f.insertKey(t, "inst-key", f.userA, keyOpts{configID: "instance", enabled: boolPtr(false)})
	if w := f.run(f.instance, "inst-key"); w.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401 (body %q)", w.Code, w.Body.String())
	}
}
