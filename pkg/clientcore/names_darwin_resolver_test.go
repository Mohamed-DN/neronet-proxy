package clientcore

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func darwinHost(t *testing.T) (*osNames, string, *recordedRunner) {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "resolver")
	r := &recordedRunner{}
	h := hostWith(r)
	h.darwin = true
	h.resolverDir = dir
	return h, dir, r
}

func TestMacNamesAreOneMarkedFilePerMeshDomain(t *testing.T) {
	h, dir, _ := darwinHost(t)
	st := h.apply("utun233", MeshResolverAddr, []string{"mesh", "neronet"})
	if st.Status != NamesOK || st.Method != "resolver-files" {
		t.Fatalf("%+v", st)
	}
	for _, d := range []string{"mesh", "neronet"} {
		b, err := os.ReadFile(filepath.Join(dir, d))
		if err != nil {
			t.Fatal(err)
		}
		want := resolverMarker + "\nnameserver 100.100.100.100\n"
		if string(b) != want {
			t.Errorf("%s holds %q, want %q", d, b, want)
		}
	}
	entries, _ := os.ReadDir(dir)
	if len(entries) != 2 {
		t.Errorf("%d files, want one per domain", len(entries))
	}
}

func TestMacNamesRemoveTakesOnlyOurFiles(t *testing.T) {
	h, dir, _ := darwinHost(t)
	h.apply("utun233", MeshResolverAddr, []string{"mesh"})
	other := filepath.Join(dir, "corp.example")
	if err := os.WriteFile(other, []byte("nameserver 10.0.0.1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := h.remove("utun233"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dir, "mesh")); !os.IsNotExist(err) {
		t.Error("our file is still there")
	}
	if b, err := os.ReadFile(other); err != nil || string(b) != "nameserver 10.0.0.1\n" {
		t.Errorf("somebody else's file was touched: %q %v", b, err)
	}
}

func TestMacNamesRemoveDeletesTheDirectoryWhenItIsEmptyAndNotOtherwise(t *testing.T) {
	h, dir, _ := darwinHost(t)
	h.apply("utun233", MeshResolverAddr, nil)
	if err := h.remove("utun233"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Error("the empty directory was left")
	}
	// Removing with nothing there is not an error (the service calls it at every start).
	if err := h.remove("utun233"); err != nil {
		t.Error(err)
	}
}

func TestMacNamesDoNotReplaceAFileThatIsNotOurs(t *testing.T) {
	h, dir, _ := darwinHost(t)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	mine := filepath.Join(dir, "mesh")
	if err := os.WriteFile(mine, []byte("nameserver 10.9.9.9\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	st := h.apply("utun233", MeshResolverAddr, []string{"neronet", "mesh"})
	if st.Status != NamesNotSetUp || !strings.Contains(st.Reason, "not ours") {
		t.Fatalf("%+v", st)
	}
	if b, _ := os.ReadFile(mine); string(b) != "nameserver 10.9.9.9\n" {
		t.Errorf("the file was replaced: %q", b)
	}
	if _, err := os.Stat(filepath.Join(dir, "neronet")); !os.IsNotExist(err) {
		t.Error("a half set-up state was left: the file written before the conflict is still there")
	}
}

func TestMacNamesRefuseADomainThatIsNotAPlainName(t *testing.T) {
	h, dir, _ := darwinHost(t)
	for _, d := range []string{"../etc", "a b", "mesh/x", ""} {
		list := []string{d}
		if d == "" {
			list = []string{"ok", "bad name"}
		}
		if st := h.apply("utun233", MeshResolverAddr, list); st.Status != NamesNotSetUp {
			t.Errorf("%q: %+v", d, st)
		}
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		entries, _ := os.ReadDir(dir)
		t.Errorf("something was written: %v", entries)
	}
}

func TestMacResolverAddressIsAnAliasOfTheUtun(t *testing.T) {
	h, _, r := darwinHost(t)
	if err := h.addResolverAddr("utun233"); err != nil {
		t.Fatal(err)
	}
	if err := h.delResolverAddr("utun233"); err != nil {
		t.Fatal(err)
	}
	want := []string{
		"/sbin/ifconfig utun233 inet 100.100.100.100 100.100.100.100 netmask 255.255.255.255 alias",
		"/sbin/ifconfig utun233 inet 100.100.100.100 -alias",
	}
	if strings.Join(r.calls, "|") != strings.Join(want, "|") {
		t.Errorf("calls %q", r.calls)
	}
}

func TestMacFullTunnelNamesAreNotAvailableAndSayWhy(t *testing.T) {
	h, _, _ := darwinHost(t)
	st := h.applyFull("utun233", MeshResolverAddr)
	if st.Status != NamesNotSetUp || !strings.Contains(st.Reason, "macOS") {
		t.Errorf("%+v", st)
	}
}
