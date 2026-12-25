package serversetup

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// A test that installs a server as root must not change the machine it runs on.
func init() { hostQueues = queues{} }

func fakeQueues(t *testing.T, sizes ...string) queues {
	t.Helper()
	dir := t.TempDir()
	for i, size := range sizes {
		if err := os.WriteFile(filepath.Join(dir, wantedQueues[i].name), []byte(size+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return queues{dir, filepath.Join(dir, "60-neronet.conf")}
}

func TestSmallQueuesAreRaisedAndLargeOnesKept(t *testing.T) {
	q := fakeQueues(t, "67108864", "212992", "212992", "212992")
	want := "net.core.rmem_max=67108864 net.core.wmem_max=7340032 net.core.rmem_default=1048576 net.core.wmem_default=1048576"
	if got := q.command(); !strings.Contains(got, want) {
		t.Fatalf("command %q", got)
	}
	if err := q.raise(); err != nil {
		t.Fatal(err)
	}
	conf, err := os.ReadFile(q.conf)
	if err != nil || !strings.HasSuffix(string(conf), "\n"+strings.ReplaceAll(want, " ", "\n")+"\n") {
		t.Fatalf("file %q, %v", conf, err)
	}
	if now, _ := os.ReadFile(filepath.Join(q.dir, "rmem_default")); string(now) != "1048576" {
		t.Fatalf("rmem_default is %s", now)
	}
	if got := q.command(); got != "" {
		t.Fatalf("still asks for %q", got)
	}
}

func TestQueuesThatAreLargeEnoughOrUnknownAreLeftAlone(t *testing.T) {
	for _, q := range []queues{fakeQueues(t, "7340032", "7340032", "1048576", "1048576"), fakeQueues(t)} {
		if err := q.raise(); err != nil || q.command() != "" {
			t.Fatalf("raise %v, command %q", err, q.command())
		}
		if _, err := os.Stat(q.conf); err == nil {
			t.Fatal("a file was written")
		}
	}
}
