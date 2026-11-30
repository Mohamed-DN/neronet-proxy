//go:build !linux && !windows

package dataplane

func platformTUN(Config) (*tunBackend, error) { return nil, ErrTUNUnsupported }
