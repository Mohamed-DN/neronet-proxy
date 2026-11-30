//go:build windows

package clientcore

import "github.com/sovereign/proxy/v4/pkg/killswitch"

// hostSwitch is the host's kill switch: Windows Filtering Platform filters.
func hostSwitch() switcher { return &killswitch.WFP{} }
