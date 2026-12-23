package meshnode

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io/fs"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/control"
)

const diskLow = `{"version":1,"server":"srv-1","at":%d,"open":[{"code":"disk-low","severity":"warning","since":1797990000,"subject":"x1","later":"ignored"}],"later":1}`

func storageOf(s *storageAlerts) []control.StorageReport {
	var beat control.HeartbeatRequest
	s.report(&beat)
	return beat.Storage
}

func TestAStorageServerTellsTheNodeWhatIsWrong(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("no unix socket with rights on Windows")
	}
	s := newStorageAlerts()
	path := filepath.Join(t.TempDir(), "storage.sock")
	if err := s.serve(t.Context(), path, ""); err != nil {
		t.Fatal(err)
	}
	if info, err := os.Stat(path); err != nil || info.Mode().Perm() != 0o600 || info.Mode()&fs.ModeSocket == 0 {
		t.Fatalf("the socket is %v, %v", info.Mode(), err)
	}
	say := func(line string) storageAnswer {
		t.Helper()
		c, err := net.Dial("unix", path)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = c.Close() }()
		_ = c.SetDeadline(time.Now().Add(5 * time.Second))
		// The node may answer, and close, before a line that is too long is written out.
		go func() { _, _ = c.Write([]byte(line + "\n")) }()
		var out storageAnswer
		raw, err := bufio.NewReader(c).ReadBytes('\n')
		if err != nil || json.Unmarshal(raw, &out) != nil {
			t.Fatalf("answer %q, %v", raw, err)
		}
		return out
	}
	if got := say(fmt.Sprintf(diskLow, 10)); !got.Taken {
		t.Fatalf("not taken: %+v", got)
	}
	want := control.StorageProblem{Code: "disk-low", Severity: "warning", Since: 1797990000, Subject: "x1"}
	if got := storageOf(s); len(got) != 1 || got[0].Server != "srv-1" || len(got[0].Open) != 1 || got[0].Open[0] != want {
		t.Fatalf("the heartbeat has %+v", got)
	}

	for name, line := range map[string]string{
		"an older list":     fmt.Sprintf(diskLow, 9),
		"no list":           `{"version":1,"server":"srv-1","at":11}`,
		"another version":   `{"version":2,"server":"srv-1","at":11,"open":[]}`,
		"text for an id":    `{"version":1,"server":"my server","at":11,"open":[]}`,
		"text for a code":   `{"version":1,"server":"srv-1","at":11,"open":[{"code":"The disk of Anna","severity":"urgent","since":1,"subject":"x"}]}`,
		"a path as subject": `{"version":1,"server":"srv-1","at":11,"open":[{"code":"disk-low","severity":"urgent","since":1,"subject":"/home/anna"}]}`,
		"no JSON":           `hello`,
		"too long":          `{"version":1,"server":"` + strings.Repeat("a", storageMaxLine) + `"}`,
	} {
		if got := say(line); got.Taken || got.Reason == "" {
			t.Errorf("%s: %+v", name, got)
		}
	}
	if got := storageOf(s); len(got) != 1 || len(got[0].Open) != 1 {
		t.Errorf("a refused list changed what is held: %+v", got)
	}

	// Over: an empty list is a list.
	if got := say(`{"version":1,"server":"srv-1","at":12,"open":[]}`); !got.Taken {
		t.Fatalf("%+v", got)
	}
	raw, _ := json.Marshal(storageOf(s))
	if string(raw) != `[{"server":"srv-1","age_seconds":0,"open":[]}]` {
		t.Errorf("the heartbeat has %s", raw)
	}
}

func TestAServerSaysThatItEnds(t *testing.T) {
	s := newStorageAlerts()
	hourAgo := time.Now().Add(-time.Hour)
	for id, ends := range map[string]string{"a": storageOff, "b": storageStopped, "c": "", "d": "word-of-tomorrow"} {
		list := storageList{Version: 1, Server: id, At: 100, Open: []control.StorageProblem{}, Ends: ends}
		if err := s.take(list, hourAgo); err != nil {
			t.Fatal(err)
		}
	}
	got := storageOf(s)
	if len(got) != 2 || got[0].Ends != storageOff || got[1].Ends != storageStopped || got[1].AgeSeconds < 3600 {
		t.Fatalf("an hour later the heartbeat has %+v", got)
	}
	// It is back.
	if err := s.take(storageList{Version: 1, Server: "b", At: 200, Open: []control.StorageProblem{}}, time.Now()); err != nil {
		t.Fatal(err)
	}
	if got := storageOf(s); got[1].Ends != "" || got[1].AgeSeconds != 0 {
		t.Errorf("after it came back: %+v", got)
	}
}

func TestANewServerTakesThePlaceOfOneThatEnded(t *testing.T) {
	s := newStorageAlerts()
	now := time.Now()
	take := func(id, ends string, ago time.Duration) error {
		return s.take(storageList{Version: 1, Server: id, At: 100, Open: []control.StorageProblem{}, Ends: ends}, now.Add(-ago))
	}
	for id, ends := range map[string]string{"a": "", "b": storageOff, "c": storageStopped, "d": ""} {
		if err := take(id, ends, map[string]time.Duration{"b": 20 * time.Minute, "c": 10 * time.Minute}[id]); err != nil {
			t.Fatal(err)
		}
	}
	for _, id := range []string{"e", "f"} {
		if err := take(id, "", 0); err != nil {
			t.Errorf("%s: %v", id, err)
		}
		if id == "e" {
			if _, there := s.held["c"]; !there {
				t.Error("the one that ended last went first")
			}
		}
	}
	if err := take("g", "", 0); err == nil || len(s.held) != storageMaxServers {
		t.Errorf("a fifth live server: %v, %d held", err, len(s.held))
	}
}

func TestAnOldListNoLongerSpeaksForItsServer(t *testing.T) {
	s := newStorageAlerts()
	list := func(server string, at int64) storageList {
		return storageList{Version: 1, Server: server, At: at, Open: []control.StorageProblem{}}
	}
	long := time.Now().Add(-storageFresh - time.Second)
	for i := range storageMaxServers {
		if err := s.take(list(fmt.Sprint(i), 100), long); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.take(list("one-more", 1), long); err == nil {
		t.Error("more servers than a computer has")
	}
	if got := storageOf(s); len(got) != 0 {
		t.Errorf("still reported: %+v", got)
	}
	// Its clock was set back meanwhile, and the others are gone.
	for _, id := range []string{"0", "one-more"} {
		if err := s.take(list(id, 50), time.Now()); err != nil {
			t.Errorf("%s: %v", id, err)
		}
	}
	// A clock that is set back does not make a server silent.
	set := time.Now().Add(storageOrder - time.Second)
	if err := s.take(list("0", 40), set); err == nil {
		t.Error("an older list was taken at once")
	}
	if err := s.take(list("0", 40), set.Add(2*time.Second)); err != nil {
		t.Errorf("after the clock was set back: %v", err)
	}
	if err := s.take(list("0", 40), set.Add(2*time.Second)); err != nil {
		t.Errorf("two lists of one second: %v", err)
	}
	var none *storageAlerts
	if got := storageOf(none); got != nil {
		t.Errorf("a node that listens for nobody reports %+v", got)
	}
}
