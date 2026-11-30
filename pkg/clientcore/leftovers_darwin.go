//go:build darwin

package clientcore

import "errors"

// RemoveHostLeftovers takes out of the system what the service puts there and a service that was killed
// leaves: the resolver files of ours in /etc/resolver, and the pf anchor with the reference that switched
// pf on. The uninstaller calls it after the service has stopped; the state directory is where the pf token is.
func RemoveHostLeftovers(stateDir string) error {
	return errors.Join(newOSNames().removeDarwin(), hostSwitch(stateDir).Disarm(killSwitchTable))
}
