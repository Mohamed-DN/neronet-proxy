package clientcore

import (
	"errors"
	"runtime"
)

// What a platform cannot do is said as it is. On Windows the kill switch and the full-tunnel exit are not
// built yet (ADR 0040, Windows addendum); the state reports the kill switch as "unsupported", never "off".

func errNoExit() error {
	if runtime.GOOS == "windows" {
		return errors.New("a full-tunnel exit is not available on Windows yet")
	}
	return errors.New("an exit needs the whole-computer (tun) mode")
}

func errNoKillSwitch() error {
	if runtime.GOOS == "windows" {
		return errors.New("the kill switch is not available on Windows yet")
	}
	return errors.New("this tunnel has no kill switch: it needs the whole-computer (tun) mode")
}
