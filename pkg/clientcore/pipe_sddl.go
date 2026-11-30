package clientcore

import (
	"errors"
	"regexp"
)

// PipeName is the named pipe the Windows service serves its local API on. It plays the part of the unix
// socket of the Linux service: the same newline-delimited JSON, behind an access control list.
const PipeName = `\\.\pipe\neronet-app`

// sidSystem is LocalSystem, the account the service runs as. It is always admitted.
const sidSystem = "S-1-5-18"

var sidPattern = regexp.MustCompile(`^S-1-[0-9]{1,10}(-[0-9]{1,10}){1,14}$`)

// PipeSDDL is the security descriptor of the pipe: protected (inherits nothing), and one entry each for
// SYSTEM and for the user the installation belongs to. Everybody else, administrators and other users of
// the machine included, is not named and so is refused at the open. It is the Windows form of the
// per-owner directory and SO_PEERCRED check of the unix transport; the transport checks the peer again
// after the connection is made, so that a wrong descriptor alone does not admit anyone.
func PipeSDDL(ownerSID string) (string, error) {
	if !sidPattern.MatchString(ownerSID) {
		return "", errors.New("clientcore: the owner is not a valid SID")
	}
	if ownerSID == sidSystem {
		return "", errors.New("clientcore: the owner of the installation must be a user, not SYSTEM")
	}
	// GA for the service itself; read and write only for the person, who must not be able to rewrite the
	// descriptor.
	return "D:P(A;;GA;;;SY)(A;;GRGW;;;" + ownerSID + ")", nil
}
