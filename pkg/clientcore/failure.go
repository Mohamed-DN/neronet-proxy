package clientcore

import (
	"errors"

	"github.com/sovereign/proxy/v4/pkg/meshnode"
)

// Failure says why the last connection did not come up, for an interface to say it in its own language.
// Message says the same in English.
type Failure string

const (
	// FailureConsole: the console did not answer, or answered with an error of its own.
	FailureConsole Failure = "console_unreachable"
	// FailureRefused: the console answered and did not accept this device.
	FailureRefused Failure = "refused"
	// FailureNotAdmitted: the console knows this device and refuses to tell it the network.
	FailureNotAdmitted Failure = "not_admitted"
	// FailureNoPath: the node ran, and no other device answered on the only path it was allowed to try.
	FailureNoPath Failure = "no_path"
)

// ErrNotAdmitted is what a Tunnel returns when the console accepted the registration and then refused the network,
// ErrNoNetmap when it accepted the registration and the network never came.
var (
	ErrNotAdmitted = errors.New("the console does not give this device the network")
	ErrNoNetmap    = errors.New("the node did not get a netmap in time")
)

func (f Failure) message() string {
	switch f {
	case FailureConsole:
		return "The console did not answer as it should. Check the internet connection, and that the console is running."
	case FailureRefused:
		return "The console did not accept this device. Ask an administrator."
	case FailureNotAdmitted:
		return "The console does not let this device into the network. Ask an administrator."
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
		case errors.Is(err, ErrNotAdmitted):
			found[FailureNotAdmitted] = true
		case errors.Is(err, ErrNoNetmap):
			found[FailureConsole] = true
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
