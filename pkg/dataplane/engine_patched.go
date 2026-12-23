package dataplane

import "github.com/tailscale/wireguard-go/device"

// The build stops here when a module compiles this package with the original engine instead of the
// copy in third_party/tailscale-wireguard-go. A replace directive counts only in the module that is being
// built, so every module that imports this one has to repeat it. The Android library did not: its
// tunnels came up, and nothing ever learned over which path.
var _ = (*device.Peer).SetEndpointFromPacket
