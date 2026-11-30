//go:build darwin

package clientcore

import (
	"path/filepath"

	"github.com/sovereign/proxy/v4/pkg/killswitch"
)

// hostSwitch is the host's kill switch: pf rules in an anchor of ours. The reference pf gives when it is
// switched on is kept in the state directory, so that a service that was killed gives it back at its next start.
func hostSwitch(stateDir string) switcher {
	return &killswitch.PF{TokenFile: filepath.Join(stateDir, "pf-token")}
}
