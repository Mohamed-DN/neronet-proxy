package entrance

import (
	"bytes"
	"errors"
	"io"
	"regexp"
	"strings"

	"golang.org/x/crypto/cryptobyte"
)

const (
	// helloLimit is all that is read of a visitor before it is known where they want to go. A browser's first message has
	// about two thousand bytes, so few places are kept for those with more than usualHello.
	helloLimit = 64 << 10
	usualHello = 8 << 10
	recordMax  = 16 << 10
)

var (
	errNoHello = errors.New("this is not the beginning of TLS")
	errNoName  = errors.New("no name was asked for")
	errTooLong = errors.New("the beginning is too long")
)

var nameShape = regexp.MustCompile(`^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$`)

// PlainName is a host name in the one way it is compared: in lower case and without its final dot. Empty for what is none,
// such as an address.
func PlainName(name string) string {
	name = strings.TrimSuffix(strings.ToLower(name), ".")
	if len(name) > 253 || !nameShape.MatchString(name) {
		return ""
	}
	return name
}

// readHello reads the first message of TLS, and not a byte more, and says which name it asks for. Nothing is answered.
// seen is all that was read, for whoever does answer. Memory is taken for what came and not for what was announced.
// long is asked once, before more than usualHello is kept.
func readHello(from io.Reader, long func() bool) (name string, seen []byte, err error) {
	var all, message bytes.Buffer
	asked := false
	next := func(n int) ([]byte, error) {
		at := all.Len()
		if at+n > helloLimit {
			return nil, errTooLong
		}
		if at+n > usualHello && !asked {
			if asked = true; !long() {
				return nil, errTooLong
			}
		}
		_, err := io.CopyN(&all, from, int64(n))
		return all.Bytes()[at:], err
	}
	for {
		head, err := next(5)
		if err != nil {
			return "", nil, err
		}
		size := int(head[3])<<8 | int(head[4])
		if head[0] != 22 || head[1] != 3 || size == 0 || size > recordMax {
			return "", nil, errNoHello
		}
		piece, err := next(size)
		if err != nil {
			return "", nil, err
		}
		message.Write(piece)
		m := message.Bytes()
		if m[0] != 1 {
			return "", nil, errNoHello
		}
		if len(m) < 4 {
			continue
		}
		whole := 4 + (int(m[1])<<16 | int(m[2])<<8 | int(m[3]))
		if whole > helloLimit {
			return "", nil, errTooLong
		}
		if len(m) < whole {
			continue
		}
		if len(m) > whole {
			return "", nil, errNoHello
		}
		name, err = nameIn(m[4:])
		return name, all.Bytes(), err
	}
}

// nameIn is the name in the body of a ClientHello (RFC 8446, 4.1.2, and RFC 6066, 3).
func nameIn(body []byte) (string, error) {
	s := cryptobyte.String(body)
	var id, suites, compressions, extensions cryptobyte.String
	if !s.Skip(2+32) || !s.ReadUint8LengthPrefixed(&id) || !s.ReadUint16LengthPrefixed(&suites) || !s.ReadUint8LengthPrefixed(&compressions) {
		return "", errNoHello
	}
	if s.Empty() {
		return "", errNoName
	}
	if !s.ReadUint16LengthPrefixed(&extensions) || !s.Empty() {
		return "", errNoHello
	}
	found := ""
	for !extensions.Empty() {
		var kind uint16
		var extension, names, name cryptobyte.String
		if !extensions.ReadUint16(&kind) || !extensions.ReadUint16LengthPrefixed(&extension) {
			return "", errNoHello
		}
		if kind != 0 {
			continue
		}
		var form uint8
		// One name, of the one form there is. With two, this program and the door could each take another.
		if found != "" || !extension.ReadUint16LengthPrefixed(&names) || !extension.Empty() || !names.ReadUint8(&form) || form != 0 ||
			!names.ReadUint16LengthPrefixed(&name) || !names.Empty() {
			return "", errNoHello
		}
		if found = PlainName(string(name)); found == "" {
			return "", errNoName
		}
	}
	if found == "" {
		return "", errNoName
	}
	return found, nil
}
