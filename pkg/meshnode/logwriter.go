package meshnode

import (
	"bytes"
	"fmt"
	"io"
	"strconv"
	"unicode"
	"unicode/utf8"
)

// OneLineEach is a destination for the standard logger that keeps each entry on one line. Entries repeat what the
// control plane sent; with a line break in it, that could pass for an entry of the node's own.
func OneLineEach(w io.Writer) io.Writer { return oneLineEach{w} }

type oneLineEach struct{ w io.Writer }

func (o oneLineEach) Write(entry []byte) (int, error) {
	body := bytes.TrimSuffix(entry, []byte("\n"))
	out := make([]byte, 0, len(entry))
	for len(body) > 0 {
		r, size := utf8.DecodeRune(body)
		switch {
		case r == utf8.RuneError && size == 1:
			out = fmt.Appendf(out, `\x%02x`, body[0])
		// Some viewers also break a line at U+0085 (a control character), U+2028 and U+2029.
		case (unicode.IsControl(r) && r != '\t') || r == '\u2028' || r == '\u2029':
			q := strconv.QuoteRune(r)
			out = append(out, q[1:len(q)-1]...)
		default:
			out = append(out, body[:size]...)
		}
		body = body[size:]
	}
	if _, err := o.w.Write(append(out, '\n')); err != nil {
		return 0, err
	}
	return len(entry), nil
}
