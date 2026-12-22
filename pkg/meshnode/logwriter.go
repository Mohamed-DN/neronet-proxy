package meshnode

import (
	"bytes"
	"io"
	"strconv"
)

// OneLineEach is a destination for the standard logger that keeps each entry on one line. Entries repeat what the
// control plane sent; with a line break in it, that could pass for an entry of the node's own.
func OneLineEach(w io.Writer) io.Writer { return oneLineEach{w} }

type oneLineEach struct{ w io.Writer }

func (o oneLineEach) Write(entry []byte) (int, error) {
	body := bytes.TrimSuffix(entry, []byte("\n"))
	out := make([]byte, 0, len(entry))
	for _, c := range body {
		// Bytes, not characters: control characters are single bytes in UTF-8, and no other character contains one.
		if (c < 0x20 && c != '\t') || c == 0x7f {
			q := strconv.QuoteRune(rune(c))
			out = append(out, q[1:len(q)-1]...)
			continue
		}
		out = append(out, c)
	}
	if _, err := o.w.Write(append(out, '\n')); err != nil {
		return 0, err
	}
	return len(entry), nil
}
