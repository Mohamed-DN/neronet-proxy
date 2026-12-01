package clientcore

import "errors"

// What a platform cannot do is said as it is: a tunnel with no kill switch reports it as "unsupported", never "off".

func errNoExit() error {
	return errors.New("an exit needs the whole-computer (tun) mode")
}

func errNoKillSwitch() error {
	return errors.New("this tunnel has no kill switch: it needs the whole-computer (tun) mode")
}
