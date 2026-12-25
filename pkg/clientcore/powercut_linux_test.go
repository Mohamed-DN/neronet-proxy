package clientcore

import (
	"testing"

	"github.com/sovereign/proxy/v4/internal/powercut"
)

// Without its file the switch is in its automatic mode, which lets traffic out where the chosen one does not.
func TestKillSwitchModeSurvivesAPowerCut(t *testing.T) {
	disk := powercut.New(t)
	if err := newKSController(&fakeSwitch{}, disk.Dir).SetMode(KillSwitchModeLockdown); err != nil {
		t.Fatal(err)
	}
	disk.Cut()
	if got := newKSController(&fakeSwitch{}, disk.Dir).Mode(); got != KillSwitchModeLockdown {
		t.Fatalf("after the cut the mode is %q", got)
	}
}
