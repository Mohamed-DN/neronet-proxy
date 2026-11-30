//go:build !linux && !windows && !darwin

package dataplane

func platformTUN(Config) (*tunBackend, error) { return nil, ErrTUNUnsupported }
