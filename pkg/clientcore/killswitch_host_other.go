//go:build !linux && !windows

package clientcore

// hostSwitch is nil where there is no kill switch: the state says "unsupported".
func hostSwitch() switcher { return nil }
