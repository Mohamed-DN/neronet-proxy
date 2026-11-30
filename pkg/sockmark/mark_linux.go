//go:build linux

package sockmark

import (
	"fmt"
	"syscall"
)

// soMark is SO_MARK.
const soMark = 36

func setMark(c syscall.RawConn, m uint32) error {
	var serr error
	if err := c.Control(func(fd uintptr) {
		serr = syscall.SetsockoptInt(int(fd), syscall.SOL_SOCKET, soMark, int(m))
	}); err != nil {
		return err
	}
	if serr != nil {
		return fmt.Errorf("sockmark: setting the packet mark: %w", serr)
	}
	return nil
}
