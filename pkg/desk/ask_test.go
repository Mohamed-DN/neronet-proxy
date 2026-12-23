package desk

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// zenity puts a program in its place. It gets the number of the question, from 1, as $n.
func zenity(t *testing.T, script string) (asked func() int) {
	t.Helper()
	dir := t.TempDir()
	count := filepath.Join(dir, "count")
	text := "#!/bin/sh\necho >>" + count + "\nn=$(wc -l <" + count + ")\n" + script + "\n"
	if err := os.WriteFile(filepath.Join(dir, "zenity"), []byte(text), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+":"+os.Getenv("PATH"))
	return func() int {
		lines, _ := os.ReadFile(count)
		return len(lines)
	}
}

func TestYesThatComesTooSoonDoesNotCount(t *testing.T) {
	for name, c := range map[string]struct {
		script string
		want   Answer
		asked  int
	}{
		"a yes at once, then a considered one": {`[ $n = 1 ] && exit 0; sleep 3.2; exit 0`, Control, 2},
		"watch at once, then a no":             {`[ $n = 1 ] && { echo "Watch only"; exit 1; }; exit 1`, No, 2},
		"a no at once":                         {`exit 1`, No, 1},
		"a considered watch":                   {`sleep 3.2; echo "Watch only"; exit 1`, Watch, 1},
	} {
		t.Run(name, func(t *testing.T) {
			asked := zenity(t, c.script)
			got, err := Dialogs{}.Ask(context.Background(), "Anna", "phone", false)
			if got != c.want || err != nil || asked() != c.asked {
				t.Errorf("%v, %v, asked %d times", got, err, asked())
			}
		})
	}
	t.Run("only ever too soon", func(t *testing.T) {
		zenity(t, `exit 0`)
		ctx, stop := context.WithTimeout(context.Background(), time.Second)
		defer stop()
		if got, err := (Dialogs{}).Ask(ctx, "Anna", "phone", false); got != No || err == nil {
			t.Errorf("%v, %v", got, err)
		}
	})
}
