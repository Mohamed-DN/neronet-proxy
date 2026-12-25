package door

import (
	"testing"

	"github.com/sovereign/proxy/v4/internal/powercut"
)

// A certificate is asked for with this key, and an authority gives only a few a week.
func TestKeyOfTheDoorSurvivesAPowerCut(t *testing.T) {
	disk := powercut.New(t)
	made, err := (&ownCertificate{dir: disk.Dir}).nextKey()
	if err != nil {
		t.Fatal(err)
	}
	disk.CutNow()
	if again, err := (&ownCertificate{dir: disk.Dir}).nextKey(); err != nil || !again.Equal(made) {
		t.Fatalf("after the cut the key is another one: %v", err)
	}
}
