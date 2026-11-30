//go:build !linux && !windows && !darwin

package clientcore

// hostSwitch is nil where there is no kill switch: the state says "unsupported".
func hostSwitch(string) switcher { return nil }
