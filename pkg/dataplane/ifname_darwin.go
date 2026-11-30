//go:build darwin

package dataplane

// DefaultInterfaceName is the name of the tunnel interface when the configuration gives none. macOS names
// its tunnel devices utunN and nothing else, and the service must know the name before the device exists
// (the kill switch, the mesh resolver address and the cleanup after a crash refer to it), so it asks for a
// fixed unit high above the ones VPN clients take from 0 upwards. A unit that is taken is an error, said as
// such; the device of a service that died is gone with it.
const DefaultInterfaceName = "utun233"
