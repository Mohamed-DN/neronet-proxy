package clientcore

import (
	"strings"
	"testing"
)

func TestPipeSDDLNamesOnlySystemAndOwner(t *testing.T) {
	sd, err := PipeSDDL("S-1-5-21-111-222-333-1001")
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.Count(sd, "(A;"); got != 2 {
		t.Fatalf("want exactly two entries, got %d in %s", got, sd)
	}
	if !strings.HasPrefix(sd, "D:P(") {
		t.Fatalf("descriptor must be protected: %s", sd)
	}
	for _, wide := range []string{";;;WD)", ";;;BU)", ";;;AU)", ";;;BA)", ";;;IU)", ";;;NU)"} {
		if strings.Contains(sd, wide) {
			t.Fatalf("descriptor admits a group (%s): %s", wide, sd)
		}
	}
	if strings.Contains(sd, "GA;;;S-1-5-21") {
		t.Fatalf("the person must not hold full control of the pipe: %s", sd)
	}
}

func TestPipeSDDLRefusesBadOwners(t *testing.T) {
	for _, bad := range []string{"", "S-1-5-18", "WD", "S-1-5-21-1-2-3-1001)(A;;GA;;;WD", "s-1-5-21-1-2-3-1001", "S-1-5-21-1-2-3-1001 "} {
		if sd, err := PipeSDDL(bad); err == nil {
			t.Errorf("owner %q accepted: %s", bad, sd)
		}
	}
}
