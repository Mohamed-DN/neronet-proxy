//go:build linux

package clientcore

import "github.com/sovereign/proxy/v4/pkg/killswitch"

// hostSwitch is the host's kill switch: nftables.
func hostSwitch() switcher { return &killswitch.Switch{} }
