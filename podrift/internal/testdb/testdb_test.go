package testdb

import (
	"os/exec"
	"strings"
	"testing"
)

func TestRemoveDeletesDataVolume(t *testing.T) {
	id, err := start()
	if err != nil {
		t.Fatal(err)
	}
	out, err := exec.Command("docker", "inspect", "--format", "{{range .Mounts}}{{.Name}}{{end}}", id).Output()
	if err != nil {
		remove(id)
		t.Fatal(err)
	}
	volume := strings.TrimSpace(string(out))
	if volume == "" {
		remove(id)
		t.Fatal("expected an anonymous data volume")
	}
	if err := remove(id); err != nil {
		t.Fatal(err)
	}
	if exec.Command("docker", "volume", "inspect", volume).Run() == nil {
		exec.Command("docker", "volume", "rm", volume).Run()
		t.Fatalf("volume %s left behind", volume)
	}
}
