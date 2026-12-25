//go:build unix

package meshnode

import (
	"os"
	"syscall"
)

// hasGroup says whether a file belongs to the group already, as in a directory that gives its group to what is made in it.
func hasGroup(path string, gid int) bool {
	info, err := os.Stat(path)
	if err != nil {
		return false
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	return ok && int(st.Gid) == gid
}
