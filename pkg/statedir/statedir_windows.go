// Package statedir makes the directories where a Windows service keeps its keys and its settings.
package statedir

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

// SYSTEM and Administrators, and nothing inherited: ProgramData lets every user read. The owner matters as much as the
// list, because an owner can always write a new list.
const protected = "O:BAD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)"

// Protect creates dir, or takes it as it is, and leaves it to SYSTEM and Administrators only. Every user may make a
// directory in ProgramData, so one that was there before and belongs to somebody else is refused. What lies between
// ProgramData and dir is treated in the same way: who owns a directory can put another one in the place of those in it.
func Protect(dir string) error {
	sd, err := windows.SecurityDescriptorFromString(protected)
	if err != nil {
		return err
	}
	for _, d := range ours(filepath.Clean(dir), os.Getenv("ProgramData")) {
		if err := protect(d, sd); err != nil {
			return err
		}
	}
	return nil
}

// ours lists dir and its parents below programData, the outermost first. Elsewhere it is dir alone.
func ours(dir, programData string) []string {
	rel, err := filepath.Rel(programData, dir)
	if programData == "" || err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, `..\`) {
		return []string{dir}
	}
	var all []string
	at := filepath.Clean(programData)
	for _, part := range strings.Split(rel, `\`) {
		at = filepath.Join(at, part)
		all = append(all, at)
	}
	return all
}

func protect(dir string, sd *windows.SECURITY_DESCRIPTOR) error {
	if err := os.MkdirAll(filepath.Dir(dir), 0o700); err != nil {
		return fmt.Errorf("create %s: %w", filepath.Dir(dir), err)
	}
	name, err := windows.UTF16PtrFromString(dir)
	if err != nil {
		return fmt.Errorf("create %s: %w", dir, err)
	}
	attributes := windows.SecurityAttributes{SecurityDescriptor: sd}
	attributes.Length = uint32(unsafe.Sizeof(attributes))
	switch err := windows.CreateDirectory(name, &attributes); {
	case errors.Is(err, windows.ERROR_ALREADY_EXISTS):
		if err := trusted(dir, name); err != nil {
			return err
		}
	case err != nil:
		return fmt.Errorf("create %s (as Administrator): %w", dir, err)
	}
	dacl, _, err := sd.DACL()
	if err != nil {
		return err
	}
	if err := windows.SetNamedSecurityInfo(dir, windows.SE_FILE_OBJECT,
		windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION, nil, nil, dacl, nil); err != nil {
		return fmt.Errorf("restrict %s: %w", dir, err)
	}
	return nil
}

// trusted says whether what stands at dir is a plain directory of the administrators or of SYSTEM.
func trusted(dir string, name *uint16) error {
	kind, err := windows.GetFileAttributes(name)
	if err != nil {
		return fmt.Errorf("look at %s: %w", dir, err)
	}
	if kind&windows.FILE_ATTRIBUTE_DIRECTORY == 0 || kind&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		return fmt.Errorf("%s is not a plain directory: remove it and try again", dir)
	}
	found, err := windows.GetNamedSecurityInfo(dir, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION)
	if err != nil {
		return fmt.Errorf("who owns %s: %w", dir, err)
	}
	owner, _, err := found.Owner()
	if err != nil {
		return fmt.Errorf("who owns %s: %w", dir, err)
	}
	if !owner.IsWellKnown(windows.WinLocalSystemSid) && !owner.IsWellKnown(windows.WinBuiltinAdministratorsSid) {
		return fmt.Errorf("%s belongs to %s and not to the administrators: remove it and try again", dir, owner)
	}
	return nil
}
