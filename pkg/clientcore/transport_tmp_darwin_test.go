//go:build darwin

package clientcore

// tempBase is where the unix transport tests make their run directories. macOS's default temporary
// directory is a private directory of the user, which a service running as root refuses to sit under
// (it is not a directory of root or of the service user); /private/tmp is root's and sticky.
const tempBase = "/private/tmp"
