package clientcore

import (
	"errors"

	"github.com/sovereign/proxy/v4/pkg/meshnode"
)

// Failure says why the last connection did not come up, for an interface to say it in its own language.
// Message says the same in English.
type Failure string

const (
	// FailureConsole: the console did not answer, so nothing else could be tried.
	FailureConsole Failure = "console_unreachable"
	// FailureRefused: the console answered and did not accept this device.
	FailureRefused Failure = "refused"
	// FailureNotAdmitted: the console knows this device and gave it no network. A blocked device and one that
	// waits for approval both look like this from here.
	FailureNotAdmitted Failure = "not_admitted"
	// FailureNoPath: the node ran, and no other device answered on the only path it was allowed to try.
	FailureNoPath Failure = "no_path"
)

// ErrNoNetmap is what a Tunnel returns when the console accepted the registration and never sent the network.
var ErrNoNetmap = errors.New("the console sent no network for this device")

func (f Failure) message() string {
	switch f {
	case FailureConsole:
		return "The console did not answer. Check the internet connection, and that the console is running."
	case FailureRefused:
		return "The console did not accept this device. Ask an administrator."
	case FailureNotAdmitted:
		return "The console gave this device no network: an administrator may have blocked it, or still has to approve it."
	case FailureNoPath:
		return "No other device answered on the connection method that was chosen. Try another method."
	}
	return "no connection method worked"
}

// failureOf reads the reason from what each method failed with. The console's own answer says more than a silence,
// and any trouble with the console more than a path on which nobody answered.
func failureOf(res WalkResult) Failure {
	found := map[Failure]bool{}
	for _, err := range res.Errs {
		var re *meshnode.RegistrationError
		switch {
		case errors.As(err, &re) && re.Refused():
			found[FailureRefused] = true
		case errors.As(err, &re) && (re.Status() == 0 || re.Status() >= 500):
			found[FailureConsole] = true
		case errors.Is(err, ErrNoNetmap):
			found[FailureNotAdmitted] = true
		}
	}
	for _, f := range []Failure{FailureRefused, FailureNotAdmitted, FailureConsole} {
		if found[f] {
			return f
		}
	}
	if res.NobodyAnswered() {
		return FailureNoPath
	}
	return ""
}
