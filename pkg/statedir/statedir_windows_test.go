package statedir

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"golang.org/x/sys/windows"
)

func describe(t *testing.T, dir string) string {
	t.Helper()
	sd, err := windows.GetNamedSecurityInfo(dir, windows.SE_FILE_OBJECT,
		windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		t.Fatal(err)
	}
	return sd.String()
}

func give(t *testing.T, dir string, owner *windows.SID) {
	t.Helper()
	if err := windows.SetNamedSecurityInfo(dir, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION, owner, nil, nil, nil); err != nil {
		t.Fatal(err)
	}
}

func TestProtect(t *testing.T) {
	if !windows.GetCurrentProcessToken().IsElevated() {
		t.Skip("needs an administrator")
	}
	me, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		t.Fatal(err)
	}
	administrators, err := windows.CreateWellKnownSid(windows.WinBuiltinAdministratorsSid)
	if err != nil {
		t.Fatal(err)
	}
	data := t.TempDir()
	t.Setenv("ProgramData", data)
	outer, dir := filepath.Join(data, "NeroNet"), filepath.Join(data, "NeroNet", "app")

	// Made by somebody else beforehand: nothing is put into it, and its own directory is not made.
	if err := os.Mkdir(outer, 0o700); err != nil {
		t.Fatal(err)
	}
	give(t, outer, me.User.Sid)
	if err := Protect(dir); err == nil || !strings.Contains(err.Error(), "not to the administrators") {
		t.Fatalf("a directory of somebody else was taken: %v", err)
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatalf("something was made in it: %v", err)
	}

	// One of the administrators is taken, and closed. A second time changes nothing.
	give(t, outer, administrators)
	for range 2 {
		if err := Protect(dir); err != nil {
			t.Fatal(err)
		}
		for _, d := range []string{outer, dir} {
			got := describe(t, d)
			if !strings.HasPrefix(got, "O:BA") || !strings.Contains(got, "D:P") || strings.Count(got, "(A;") != 2 {
				t.Errorf("%s: %s", d, got)
			}
		}
	}

	file := filepath.Join(data, "file")
	if err := os.WriteFile(file, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := Protect(file); err == nil {
		t.Error("a file was taken for a directory")
	}
}

func TestOurs(t *testing.T) {
	for _, c := range []struct {
		dir  string
		want []string
	}{
		{`C:\ProgramData\NeroNet\app`, []string{`C:\ProgramData\NeroNet`, `C:\ProgramData\NeroNet\app`}},
		{`c:\programdata\NeroNet`, []string{`C:\ProgramData\NeroNet`}},
		{`D:\my state\app`, []string{`D:\my state\app`}},
		{`C:\ProgramDataOther\x`, []string{`C:\ProgramDataOther\x`}},
	} {
		if got := ours(c.dir, `C:\ProgramData`); !slices.Equal(got, c.want) {
			t.Errorf("%s: %q", c.dir, got)
		}
	}
}
