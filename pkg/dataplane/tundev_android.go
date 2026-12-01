//go:build android

package dataplane

// On Android an app cannot create a TUN interface: the VpnService does, and hands the node its descriptor, which
// reaches the data plane as Config.ExternalTUN. Asking for one by name is an error.
func platformTUN(Config) (*tunBackend, error) { return nil, ErrTUNUnsupported }
