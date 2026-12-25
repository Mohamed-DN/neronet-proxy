package dns

import (
	"errors"
	"fmt"
	"strings"
	"testing"
)

func blocklist(t *testing.T, allowed []string, lists ...string) *Blocklist {
	t.Helper()
	b := NewBlocklistBuilder(allowed)
	for _, l := range lists {
		if _, err := b.Add(strings.NewReader(l)); err != nil {
			t.Fatal(err)
		}
	}
	return b.Build()
}

func TestBlocklistTakesAnEntryAndEverythingBelowIt(t *testing.T) {
	l := blocklist(t, nil, "# a comment\n\nads.example\r\nTracker.Example.NET.\n", "ads.example\n")
	if l.Len() != 2 {
		t.Fatalf("Len = %d, want 2: the same entry on two lists counts once", l.Len())
	}
	for name, want := range map[string]bool{
		"ads.example": true, "ADS.example.": true, "a.b.ads.example": true, "tracker.example.net": true,
		"example": false, "badads.example": false, "example.net": false, "other.example.net": false, "": false, ".": false,
	} {
		if got := l.Blocks(name); got != want {
			t.Errorf("Blocks(%q) = %v, want %v", name, got, want)
		}
	}
}

func TestBlocklistAnExceptionWinsAndCoversTheNamesBelow(t *testing.T) {
	l := blocklist(t, []string{"Good.ads.example."}, "ads.example\nx.good.ads.example\n")
	for name, want := range map[string]bool{
		"ads.example": true, "good.ads.example": false, "x.good.ads.example": false, "notgood.ads.example": true,
	} {
		if got := l.Blocks(name); got != want {
			t.Errorf("Blocks(%q) = %v, want %v", name, got, want)
		}
	}
	if !l.Allows("a.good.ads.example") || l.Allows("ads.example") {
		t.Error("Allows does not follow the exceptions")
	}
}

func TestBlocklistWithOtherExceptions(t *testing.T) {
	was := blocklist(t, []string{"a.example"}, "a.example\nb.example\n")
	now := was.WithAllowed([]string{"b.example"})
	if !now.Blocks("a.example") || now.Blocks("b.example") || was.Blocks("a.example") || !was.Blocks("b.example") {
		t.Error("the exceptions of one list changed those of the other")
	}
}

func TestBlocklistPassesOverWhatIsNoName(t *testing.T) {
	b := NewBlocklistBuilder(nil)
	n, err := b.Add(strings.NewReader("com\n0.0.0.0 ads.example\n||ads.example^\n<html>\na..example\nok_1.example\n"))
	if err != nil || n != 1 {
		t.Fatalf("Add = %d, %v; want the one real name", n, err)
	}
	l := b.Build()
	if l.Blocks("shop.com") || l.Blocks("ads.example") || !l.Blocks("ok_1.example") {
		t.Error("a line that is no name changed what is blocked")
	}
}

func TestBlocklistRefusesALineNoListHas(t *testing.T) {
	if _, err := NewBlocklistBuilder(nil).Add(strings.NewReader(strings.Repeat("a", maxListLine+1))); err == nil {
		t.Error("a line longer than any name was taken")
	}
}

func TestBlocklistStopsAtItsLimit(t *testing.T) {
	b := NewBlocklistBuilder(nil)
	b.list.entries = make([]uint64, MaxBlockedNames)
	if _, err := b.Add(strings.NewReader("ads.example\n")); !errors.Is(err, ErrTooManyNames) {
		t.Errorf("err = %v, want ErrTooManyNames", err)
	}
}

func TestANilBlocklistBlocksNothing(t *testing.T) {
	var l *Blocklist
	if l.Blocks("ads.example") || l.Allows("ads.example") || l.Len() != 0 {
		t.Error("a node without lists must answer every name")
	}
}

func BenchmarkBlocklistBlocks(b *testing.B) {
	builder := NewBlocklistBuilder(nil)
	var text strings.Builder
	for i := range 500_000 {
		fmt.Fprintf(&text, "host%d.example\n", i)
	}
	if _, err := builder.Add(strings.NewReader(text.String())); err != nil {
		b.Fatal(err)
	}
	l := builder.Build()
	b.ReportAllocs()
	for b.Loop() {
		l.Blocks("www.shop.example.org")
	}
}
