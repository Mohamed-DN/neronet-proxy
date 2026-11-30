package sockmark

import "syscall"

func getMark(fd int) (int, error) { return syscall.GetsockoptInt(fd, syscall.SOL_SOCKET, 36) }
