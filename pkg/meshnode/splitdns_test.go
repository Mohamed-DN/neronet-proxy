package meshnode

import (
	"strings"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/control"
)

func splitSays(t *testing.T, s *splitDNS, want string) {
	t.Helper()
	got := ""
	if r := s.report(); r != nil {
		got = r.State
	}
	if got != want {
		t.Errorf("reports %q, want %q", got, want)
	}
}

func TestSplitDNSTakesOnlyAHomeAndRealEndings(t *testing.T) {
	const home = "192.168.7.5:53"
	long := strings.Repeat("a", 64)
	for _, c := range []struct {
		at      string
		domains []string
		used    bool
	}{
		{home, []string{"home.example"}, true},
		{"10.0.0.2:5353", []string{"internal", "home.arpa", "xn--bcher-kva.example", "_x.lan"}, true},
		{"127.0.0.1:53", []string{"home.example"}, false},
		{"100.64.0.1:53", []string{"home.example"}, false},
		{"9.9.9.9:53", []string{"home.example"}, false},
		{"192.168.7.5", []string{"home.example"}, false},
		{home, nil, false},
		{home, []string{""}, false},
		{home, []string{"home.example", "."}, false},
		{home, []string{".home.example"}, false},
		{home, []string{"Home.example"}, false},
		{home, []string{"*.home.example"}, false},
		{home, []string{"arpa"}, false},
		{home, []string{"168.192.in-addr.arpa"}, false},
		{home, []string{"d.f.ip6.arpa"}, false},
		{home, []string{long + ".example"}, false},
		{home, []string{strings.Repeat("a.", 127) + "a"}, false},
	} {
		s := newSplitDNS()
		s.set(&control.SplitDNS{Resolver: c.at, Domains: c.domains})
		if got := s.now() != nil; got != c.used {
			t.Errorf("%s for %q: used %v, want %v", c.at, c.domains, got, c.used)
		}
		want := "refused"
		if c.used {
			want = "loading"
		}
		splitSays(t, s, want)
		s.set(nil)
		if s.now() != nil {
			t.Error("still used after it was taken away")
		}
		splitSays(t, s, "")
	}
}

func TestSplitDNSRemembersItsResolverAcrossDocuments(t *testing.T) {
	s := newSplitDNS()
	s.set(&control.SplitDNS{Resolver: "192.168.7.5:53", Domains: []string{"home.example"}})
	first := s.now()
	first.At.Note(false, time.Now())
	s.set(&control.SplitDNS{Resolver: "192.168.7.5:53", Domains: []string{"home.example", "internal"}})
	if got := s.now(); got.At != first.At || len(got.Endings) != 2 || len(first.Endings) != 1 {
		t.Errorf("%+v after %+v", got, first)
	}
	splitSays(t, s, "silent")
	s.now().At.Note(true, time.Now())
	splitSays(t, s, "on")
	s.set(&control.SplitDNS{Resolver: "192.168.7.6:53", Domains: []string{"home.example"}})
	splitSays(t, s, "loading")
}

func TestANodeWithoutNamesHasNoSplitDNS(t *testing.T) {
	var s *splitDNS
	s.set(&control.SplitDNS{})
	splitSays(t, s, "")
}
