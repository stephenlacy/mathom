package main

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log"
	"strings"
	"time"

	cerrdefs "github.com/containerd/errdefs"
	"github.com/moby/moby/api/pkg/stdcopy"
	"github.com/moby/moby/api/types/container"
	"github.com/moby/moby/api/types/network"
	"github.com/moby/moby/client"

	"github.com/stephenlacy/podrift/pkg"
)

// MCP containers join a guard container's network namespace. The guard drops egress to the
// host and private ranges before the MCP container starts, and the MCP container has no
// NET_ADMIN to undo it. Works the same on Docker Desktop and Linux.

const defaultMcpNetwork = "mathom-mcp"

var mcpNetwork = defaultMcpNetwork

const guardDockerfile = `FROM alpine:3.24.3
RUN apk add --no-cache iptables ip6tables
`

// guardScript fails closed: the DROP policy is set before anything is allowed
const guardScript = `set -e
for c in iptables ip6tables; do
  $c -P OUTPUT DROP
  $c -A OUTPUT -o lo -j ACCEPT
  $c -A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
done
for n in 0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 192.0.0.0/24 192.168.0.0/16 198.18.0.0/15 224.0.0.0/3; do
  iptables -A OUTPUT -d $n -j DROP
done
# Docker Desktop forwards this address to the host's loopback
for ip in $(getent ahostsv4 host.docker.internal | awk '{print $1}' | sort -u); do
  iptables -A OUTPUT -d $ip -j DROP
done
iptables -A OUTPUT -j ACCEPT
echo ` + guardReady + `
exec sleep infinity
`

const guardReady = "mathom-guard-ready"

var guardImage = "mathom-netguard:" + shortHash(guardDockerfile)

var guardConfigHash = shortHash(guardImage + guardScript)

func shortHash(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:6])
}

func guardName(typeID string) string { return typeID + "-net" }

// guardHostConfig owns the published port, since containers sharing a namespace cannot publish
func guardHostConfig() *container.HostConfig {
	return &container.HostConfig{
		NetworkMode: container.NetworkMode(mcpNetwork),
		CapDrop:     []string{"ALL"},
		CapAdd:      []string{"NET_ADMIN"},
		SecurityOpt: []string{"no-new-privileges"},
		PortBindings: network.PortMap{
			containerTCPPort: []network.PortBinding{
				{HostIP: loopback},
			},
		},
	}
}

// mcpHostConfig joins the guard by ID; docker resolves names to IDs at create anyway
func mcpHostConfig(guardID string) *container.HostConfig {
	return &container.HostConfig{
		NetworkMode: container.NetworkMode("container:" + guardID),
		CapDrop:     []string{"NET_RAW"},
	}
}

func (m *Mathom) ensureMcpNetwork(ctx context.Context) error {
	_, err := m.containerRuntime.NetworkInspect(ctx, mcpNetwork, client.NetworkInspectOptions{})
	if err == nil || !cerrdefs.IsNotFound(err) {
		return err
	}
	// user-defined for the embedded DNS resolver, which the guard's private-range drop would otherwise break
	_, err = m.containerRuntime.NetworkCreate(ctx, mcpNetwork, client.NetworkCreateOptions{
		Driver:  "bridge",
		Options: map[string]string{"com.docker.network.bridge.enable_icc": "false"},
		Labels:  map[string]string{"mathom.managed": "true"},
	})
	if cerrdefs.IsConflict(err) {
		return nil
	}
	return err
}

func (m *Mathom) ensureGuardImage(ctx context.Context) error {
	if _, err := m.containerRuntime.ImageInspect(ctx, guardImage); err == nil {
		return nil
	}
	log.Printf("Building network guard image %s", guardImage)
	return m.buildImage(ctx, dockerfileContext(guardDockerfile), client.ImageBuildOptions{
		Tags:        []string{guardImage},
		Dockerfile:  "Dockerfile",
		Remove:      true,
		ForceRemove: true,
	})
}

// ensureGuard creates and starts the named guard with its rules applied, returning podrift's address for port 80 and the guard's container ID
func (m *Mathom) ensureGuard(ctx context.Context, name string) (string, string, error) {
	if err := m.ensureMcpNetwork(ctx); err != nil {
		return "", "", fmt.Errorf("mcp network: %w", err)
	}
	if err := m.ensureGuardImage(ctx); err != nil {
		return "", "", fmt.Errorf("guard image: %w", err)
	}

	res, err := m.containerRuntime.ContainerInspect(ctx, name, client.ContainerInspectOptions{})
	switch {
	case cerrdefs.IsNotFound(err):
		if err := m.createGuard(ctx, name); err != nil {
			return "", "", err
		}
	case err != nil:
		return "", "", err
	case res.Container.Config.Labels["mathom.guard.hash"] != guardConfigHash:
		if _, err := m.containerRuntime.ContainerRemove(ctx, name, client.ContainerRemoveOptions{Force: true}); err != nil {
			return "", "", err
		}
		if err := m.createGuard(ctx, name); err != nil {
			return "", "", err
		}
	case res.Container.State.Running:
		host, err := guardHost(res.Container)
		return host, res.Container.ID, err
	}

	if _, err := m.containerRuntime.ContainerStart(ctx, name, client.ContainerStartOptions{}); err != nil {
		return "", "", fmt.Errorf("starting guard: %w", err)
	}
	res, err = m.containerRuntime.ContainerInspect(ctx, name, client.ContainerInspectOptions{})
	if err != nil {
		return "", "", err
	}
	if err := m.waitGuardReady(ctx, name, res.Container.State.StartedAt); err != nil {
		return "", "", err
	}
	host, err := guardHost(res.Container)
	return host, res.Container.ID, err
}

func (m *Mathom) createGuard(ctx context.Context, name string) error {
	_, err := m.containerRuntime.ContainerCreate(ctx, client.ContainerCreateOptions{
		Name: name,
		Config: &container.Config{
			Image:        guardImage,
			Entrypoint:   []string{"/bin/sh", "-c", guardScript},
			ExposedPorts: network.PortSet{containerTCPPort: struct{}{}},
			Labels:       map[string]string{"mathom.guard.hash": guardConfigHash},
		},
		HostConfig: guardHostConfig(),
	})
	if err != nil {
		return fmt.Errorf("creating guard: %w", err)
	}
	return nil
}

// waitGuardReady blocks until this start's rules are in place; the MCP container must not start before
func (m *Mathom) waitGuardReady(ctx context.Context, name string, startedAt string) error {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	// daemon clock, so earlier runs' output is excluded
	since, err := time.Parse(time.RFC3339Nano, startedAt)
	if err != nil {
		return fmt.Errorf("guard start time: %w", err)
	}
	rc, err := m.containerRuntime.ContainerLogs(ctx, name, client.ContainerLogsOptions{
		ShowStdout: true,
		ShowStderr: true,
		Follow:     true,
		Since:      fmt.Sprintf("%d.%09d", since.Unix(), since.Nanosecond()),
	})
	if err != nil {
		return err
	}
	defer rc.Close()
	pr, pw := io.Pipe()
	go func() {
		_, err := stdcopy.StdCopy(pw, pw, rc)
		pw.CloseWithError(err)
	}()
	sc := bufio.NewScanner(pr)
	var output []string
	for sc.Scan() {
		if sc.Text() == guardReady {
			return nil
		}
		output = append(output, sc.Text())
	}
	return errors.New("network guard exited before applying rules: " + strings.Join(output, "; "))
}

func guardHost(c container.InspectResponse) (string, error) {
	bindings := c.NetworkSettings.Ports[containerTCPPort]
	if len(bindings) == 0 {
		return "", errors.New("guard has no published port")
	}
	return loopback.String() + ":" + bindings[0].HostPort, nil
}

// resetIfGuardChanged forces the MCP container to be recreated against a new guard namespace
func resetIfGuardChanged(item *pkg.Container, guardID string) {
	if item.GuardID != guardID {
		item.ContainerID = ""
		item.GuardID = guardID
	}
}
