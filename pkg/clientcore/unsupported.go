package clientcore

import (
	"errors"
	"runtime"
)

// What a platform cannot do is said as it is. On Windows the full-tunnel exit is not built yet (ADR 0040,
// Windows addendum); a tunnel with no kill switch reports it as "unsupported", never "off".

func errNoExit() error {
	switch runtime.GOOS {
	case "windows":
		return errors.New("a full-tunnel exit is not available on Windows yet")
	case "darwin":
		return errors.New("a full-tunnel exit is not available on macOS yet")
	}
	return errors.New("an exit needs the whole-computer (tun) mode")
}

func errNoKillSwitch() error {
	return errors.New("this tunnel has no kill switch: it needs the whole-computer (tun) mode")
}
