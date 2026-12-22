package meshnode

import (
	"bytes"
	"log"
	"testing"
)

func TestAnEntryIsOneLine(t *testing.T) {
	var out bytes.Buffer
	l := log.New(OneLineEach(&out), "", 0)
	l.Printf("held: %s", "x\n[SOVEREIGN-NODE] Signed device list 9 in force\x1b[2J\tè")
	l.Print("next")
	if want := "held: x\\n[SOVEREIGN-NODE] Signed device list 9 in force\\x1b[2J\tè\nnext\n"; out.String() != want {
		t.Fatalf("%q", out.String())
	}
}
