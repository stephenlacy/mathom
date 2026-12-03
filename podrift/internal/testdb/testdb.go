// Package testdb runs a throwaway Postgres container for tests.
package testdb

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

const image = "postgres:17"

// subset of the dashboard schema that podrift reads
const schema = `
CREATE TABLE api_keys (
	id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	config_id text NOT NULL DEFAULT 'default',
	key text NOT NULL,
	user_id uuid NOT NULL,
	enabled boolean,
	expires_at timestamp
);
CREATE TABLE oauth_tokens (
	id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	grant_id uuid NOT NULL,
	user_id uuid NOT NULL,
	token_id text NOT NULL,
	expires_at timestamp NOT NULL
);
CREATE TABLE instances (
	id uuid PRIMARY KEY,
	user_id uuid NOT NULL,
	runtime text NOT NULL,
	name text NOT NULL,
	cmd text NOT NULL,
	args jsonb NOT NULL,
	env jsonb,
	slug text NOT NULL DEFAULT '',
	status text NOT NULL DEFAULT 'pending',
	exit_code text,
	api_key text
);
CREATE TABLE instance_logs (
	id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	created_at timestamp NOT NULL DEFAULT timezone('utc', now()),
	updated_at timestamp NOT NULL DEFAULT timezone('utc', now()),
	instance_id uuid NOT NULL REFERENCES instances(id),
	level text NOT NULL,
	message text NOT NULL,
	timestamp timestamp NOT NULL,
	log_type text NOT NULL DEFAULT 'cmd_log'
);
`

var (
	pool        *pgxpool.Pool
	containerID string
)

// Main starts Postgres, runs the tests, and removes the container.
func Main(m *testing.M) {
	code, err := run(m)
	if err != nil {
		fmt.Fprintln(os.Stderr, "testdb:", err)
		code = 1
	}
	os.Exit(code)
}

func run(m *testing.M) (int, error) {
	var err error
	containerID, err = start()
	if err != nil {
		return 1, err
	}
	defer remove(containerID)

	out, err := exec.Command("docker", "port", containerID, "5432/tcp").Output()
	if err != nil {
		return 1, fmt.Errorf("docker port: %w", err)
	}
	addr := strings.TrimSpace(strings.Split(string(out), "\n")[0])
	url := "postgresql://postgres:postgres@" + addr + "/postgres"

	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	pool, err = pgxpool.New(ctx, url)
	if err != nil {
		return 1, err
	}
	defer pool.Close()
	for {
		if _, err = pool.Exec(ctx, schema); err == nil {
			break
		}
		if ctx.Err() != nil {
			return 1, fmt.Errorf("postgres not ready: %w", err)
		}
		time.Sleep(200 * time.Millisecond)
	}
	return m.Run(), nil
}

func start() (string, error) {
	out, err := exec.Command("docker", "run", "-d", "--rm",
		"-e", "POSTGRES_PASSWORD=postgres",
		"-p", "127.0.0.1::5432",
		image).Output()
	if err != nil {
		return "", fmt.Errorf("docker run: %w", err)
	}
	return strings.TrimSpace(string(out)), nil
}

// -v: rm -f skips --rm's anonymous volume cleanup
func remove(id string) error {
	return exec.Command("docker", "rm", "-f", "-v", id).Run()
}

// Pool returns the shared pool with all tables emptied.
func Pool(t *testing.T) *pgxpool.Pool {
	t.Helper()
	if _, err := pool.Exec(context.Background(), "TRUNCATE api_keys, oauth_tokens, instance_logs, instances"); err != nil {
		t.Fatal(err)
	}
	return pool
}
