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
	l.Print("a\u0085b\u009bc\u2028d\u2029e\x9bf\ufffd")
	if want := "held: x\\n[SOVEREIGN-NODE] Signed device list 9 in force\\x1b[2J\tè\nnext\na\\u0085b\\u009bc\\u2028d\\u2029e\\x9bf\ufffd\n"; out.String() != want {
		t.Fatalf("%q", out.String())
	}
}
