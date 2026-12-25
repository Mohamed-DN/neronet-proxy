package meshnode

import (
	"context"
	"errors"
	"testing"
	"time"
)

// The group a socket belongs to may be made after the node has started.
func TestASocketThatCannotBeOpenedIsTriedAgain(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	tries := 0
	untilOpen(ctx, time.Millisecond, "open", func() error {
		if tries++; tries < 4 {
			return errors.New("group nerofs: unknown")
		}
		return nil
	})
	if tries != 4 || ctx.Err() != nil {
		t.Fatalf("%d tries, %v", tries, ctx.Err())
	}
}
