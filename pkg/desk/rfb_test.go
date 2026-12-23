package desk

import (
	"bytes"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"strings"
	"testing"
)

func be(parts ...any) []byte {
	var b bytes.Buffer
	for _, p := range parts {
		switch v := p.(type) {
		case string:
			b.WriteString(v)
		case int:
			b.WriteByte(byte(v))
		default:
			_ = binary.Write(&b, binary.BigEndian, v)
		}
	}
	return b.Bytes()
}

var format = append([]byte{0, 0, 0, 0}, pixelFormat...)

// sent is what reaches the screen server of what a viewer sends, without the ClientInit before it.
func sent(t *testing.T, control bool, msgs ...[]byte) ([]byte, *input, error) {
	t.Helper()
	in := &input{control: control}
	var out bytes.Buffer
	err := in.toScreen(&out, bytes.NewReader(append([]byte{0}, bytes.Join(msgs, nil)...)))
	if errors.Is(err, io.EOF) {
		err = nil
	}
	if out.Len() == 0 || out.Bytes()[0] != 1 {
		t.Fatalf("the screen server was not asked to share: %v", out.Bytes())
	}
	return out.Bytes()[1:], in, err
}

func TestViewerMessages(t *testing.T) {
	key := be(4, 1, 0, 0, uint32('a'))
	keyUp := be(4, 0, 0, 0, uint32('a'))
	extended := be(255, 0, uint16(1), uint32('a'), uint32(30))
	pointer := be(5, 1, uint16(10), uint16(20))
	ask := be(3, 1, uint16(0), uint16(0), uint16(800), uint16(600))
	continuous := be(150, 1, uint16(0), uint16(0), uint16(800), uint16(600))
	fence := be(248, 0, 0, 0, uint32(1), 2, "ab")
	cut := be(6, 0, 0, 0, uint32(6), "secret")
	extendedCut := be(6, 0, 0, 0, int32(-6), "secret")
	seen := bytes.Join([][]byte{format, ask, continuous, fence}, nil)
	all := [][]byte{format, ask, key, extended, pointer, cut, extendedCut, keyUp, continuous, fence}

	got, _, err := sent(t, false, all...)
	if err != nil || !bytes.Equal(got, seen) {
		t.Fatalf("a viewer who only watches got %v through, want %v (%v)", got, seen, err)
	}
	got, _, err = sent(t, true, all...)
	want := bytes.Join([][]byte{format, ask, key, extended, pointer, keyUp, continuous, fence}, nil)
	if err != nil || !bytes.Equal(got, want) {
		t.Fatalf("a viewer in control got %v through, want %v (%v)", got, want, err)
	}

	for name, msg := range map[string][]byte{
		"power off (xvp)":      be(250, 0, 1, 2),
		"unknown":              be(77),
		"QEMU audio":           be(255, 1, uint16(0), uint32(0), uint32(0)),
		"another pixel format": append([]byte{0, 0, 0, 0, 16}, pixelFormat[1:]...),
		"huge text":            be(6, 0, 0, 0, uint32(maxText+1)),
		"most negative text":   be(6, 0, 0, 0, uint32(1<<31)),
		"long fence":           be(248, 0, 0, 0, uint32(1), 65),
	} {
		if got, _, err := sent(t, true, format, msg, key); err == nil || len(got) != len(format) && !strings.Contains(name, "format") {
			t.Errorf("%s: %v passed (%v)", name, got, err)
		}
	}
	if _, _, err := sent(t, true, ask); err == nil {
		t.Error("a picture in the server's own format was asked for")
	}
}

func TestEncodingsOffered(t *testing.T) {
	list := []int32{encCopyRect, 50, encTight, -260, encZRLE, 5, encRaw, -26, -254, encDesktopSize, -308, -309, -316, encCursor, 0x574d5664, -0x3f5e1a32}
	want := []int32{encCopyRect, encTight, encZRLE, encRaw, -26, -254, encDesktopSize, encCursor}
	got, _, err := sent(t, true, be(2, 0, uint16(len(list)), list))
	if err != nil || !bytes.Equal(got, be(2, 0, uint16(len(want)), want)) {
		t.Fatalf("got %v (%v)", got, err)
	}
}

func TestReleaseLetsGoOfWhatIsHeld(t *testing.T) {
	_, in, _ := sent(t, true,
		be(4, 1, 0, 0, uint32(0xffe3)), be(4, 1, 0, 0, uint32('c')), be(4, 0, 0, 0, uint32('c')),
		be(255, 0, uint16(1), uint32(0xffe9), uint32(56)), be(5, 1, uint16(3), uint16(4)))
	var out bytes.Buffer
	in.release(&out)
	for _, up := range [][]byte{be(4, 0, 0, 0, uint32(0xffe3)), be(255, 0, uint16(0), uint32(0xffe9), uint32(56)), be(5, 0, uint16(3), uint16(4))} {
		if !bytes.Contains(out.Bytes(), up) {
			t.Errorf("%v is missing in %v", up, out.Bytes())
		}
	}
	if out.Len() != 8+12+6 {
		t.Errorf("more than what was held: %v", out.Bytes())
	}
	_, in, _ = sent(t, false, be(4, 1, 0, 0, uint32(0xffe3)), be(5, 1, uint16(3), uint16(4)))
	out.Reset()
	if in.release(&out); out.Len() != 0 {
		t.Errorf("a viewer who only watched left %v", out.Bytes())
	}
}

var serverInit = be(uint16(64), uint16(48), pixelFormat, uint32(4), "desk")

func shown(msgs ...[]byte) ([]byte, error) {
	var out bytes.Buffer
	err := toViewer(&out, bytes.NewReader(bytes.Join(msgs, nil)))
	if errors.Is(err, io.EOF) {
		err = nil
	}
	return out.Bytes(), err
}

func rect(w, h int, enc int32, body ...any) []byte {
	return append(be(uint16(1), uint16(2), uint16(w), uint16(h), enc), be(body...)...)
}

func TestScreenMessages(t *testing.T) {
	zeros := func(n int) []byte { return make([]byte, n) }
	rects := [][]byte{
		rect(3, 2, encRaw, zeros(24)),
		rect(3, 2, encCopyRect, zeros(4)),
		rect(9, 2, encCursor, zeros(9*2*4+2*2)),
		rect(0, 0, encZRLE, uint32(5), "zdata"),
		rect(64, 48, encTight, 0x80, "rgb"),
		rect(64, 48, encTight, 0x90, 0x85, 0x01, zeros(133)),
		rect(64, 48, encTight, 0x00, 0x80, 0x80, 0x01, zeros(16384)),
		rect(1, 3, encTight, 0x00, zeros(9)),                     // below 12 bytes: no length
		rect(1, 4, encTight, 0x40, 2, 5, "abcde"),                // gradient
		rect(16, 4, encTight, 0x50, 1, 1, zeros(6), zeros(8)),    // two colours: a bit for each pixel
		rect(20, 9, encTight, 0x60, 1, 1, zeros(6), 3, "abc"),    // the same, compressed
		rect(4, 4, encTight, 0x70, 1, 2, zeros(9), 7, "abcdefg"), // three colours: a byte for each
		rect(0, 0, encDesktopName, uint32(3), "new"),
		rect(800, 600, encDesktopSize),
		rect(0, 0, encQEMUKey),
	}
	update := append(be(0, 0, uint16(len(rects))), bytes.Join(rects, nil)...)
	open := bytes.Join([][]byte{be(0, 0, uint16(0xffff)), rect(1, 1, encRaw, zeros(4)), rect(0, 0, encLastRect)}, nil)
	fence := be(248, 0, 0, 0, uint32(1), 3, "xyz")
	end := be(150)
	want := bytes.Join([][]byte{serverInit, update, open, fence, end}, nil)
	got, err := shown(serverInit, be(2), be(3, 0, 0, 0, uint32(6), "secret"), update, be(3, 0, 0, 0, int32(-6), "secret"), open, fence, be(2), end)
	if err != nil || !bytes.Equal(got, want) {
		t.Fatalf("passed %d bytes, want %d (%v)", len(got), len(want), err)
	}
	if bytes.Contains(got, []byte("secret")) {
		t.Fatal("the clipboard went out")
	}

	for name, msg := range map[string][]byte{
		"colour map":          be(1, 0, uint16(0), uint16(1), zeros(6)),
		"xvp":                 be(250, 0, 1, 1),
		"unknown encoding":    append(be(0, 0, uint16(1)), rect(1, 1, 5, 0)...),
		"huge rectangle":      append(be(0, 0, uint16(1)), rect(65535, 65535, encRaw)...),
		"huge block":          append(be(0, 0, uint16(1)), rect(1, 1, encZRLE, uint32(1<<31))...),
		"tight png":           append(be(0, 0, uint16(1)), rect(1, 1, encTight, 0xa0)...),
		"unknown filter":      append(be(0, 0, uint16(1)), rect(1, 1, encTight, 0x40, 9)...),
		"huge name of screen": {},
	} {
		start := serverInit
		if len(msg) == 0 {
			start = be(uint16(64), uint16(48), pixelFormat, uint32(1<<30))
		}
		if _, err := shown(start, msg, zeros(64)); err == nil || errors.Is(err, io.ErrUnexpectedEOF) {
			t.Errorf("%s was not refused: %v", name, err)
		}
	}
}

// The proof of the example session in the RFC's errata does not exist; this pair was checked against a real server
// (scripts/dev/test-desk.py signs in to TigerVNC with a password).
func TestOpenScreen(t *testing.T) {
	try := func(password string, server func(net.Conn)) error {
		here, there := net.Pipe()
		defer here.Close()
		go func() { defer there.Close(); server(there) }()
		return openScreen(here, password)
	}
	read := func(c net.Conn, n int) string { b := make([]byte, n); _, _ = io.ReadFull(c, b); return string(b) }

	if err := try("", func(c net.Conn) {
		_, _ = c.Write([]byte("RFB 003.889\n"))
		read(c, 12)
		_, _ = c.Write([]byte{2, 30, 1})
		read(c, 1)
		_, _ = c.Write([]byte{0, 0, 0, 0})
	}); err != nil {
		t.Errorf("no password: %v", err)
	}
	if err := try("pw", func(c net.Conn) {
		_, _ = c.Write([]byte("RFB 003.008\n"))
		read(c, 12)
		_, _ = c.Write([]byte{1, 2})
		read(c, 1)
		_, _ = c.Write(make([]byte, 16))
		read(c, 16)
		_, _ = c.Write([]byte{0, 0, 0, 1})
	}); !errors.Is(err, errRefused) {
		t.Errorf("wrong password: %v", err)
	}
	if err := try("pw", func(c net.Conn) {
		_, _ = c.Write([]byte("RFB 003.008\n"))
		read(c, 12)
		_, _ = c.Write([]byte{1, 1})
		read(c, 1)
		_, _ = c.Write([]byte{0, 0, 0, 0})
	}); err == nil {
		t.Error("a server that does not ask for the configured password was accepted")
	}
	for name, server := range map[string]func(net.Conn){
		"old version":  func(c net.Conn) { _, _ = c.Write([]byte("RFB 003.003\n")) },
		"not a screen": func(c net.Conn) { _, _ = c.Write([]byte("SSH-2.0-OpenSSH_9.6\r\n")) },
		"password wanted, none given": func(c net.Conn) {
			_, _ = c.Write([]byte("RFB 003.008\n"))
			read(c, 12)
			_, _ = c.Write([]byte{1, 2})
		},
		"too many tries": func(c net.Conn) {
			_, _ = c.Write([]byte("RFB 003.008\n"))
			read(c, 12)
			_, _ = c.Write(be(0, uint32(4), "wait"))
		},
	} {
		if err := try("", server); err == nil {
			t.Errorf("%s was accepted", name)
		}
	}
}

func FuzzToViewer(f *testing.F) {
	f.Add(append(bytes.Clone(serverInit), be(3, 0, 0, 0, uint32(6), "secret", 0, 0, uint16(1), rect(1, 1, encTight, 0x90, 1, 0))...))
	f.Fuzz(func(t *testing.T, data []byte) {
		out, _ := shown(data)
		if len(out) > len(data) {
			t.Fatalf("%d bytes became %d", len(data), len(out))
		}
	})
}

func FuzzToScreen(f *testing.F) {
	f.Add(append(bytes.Clone(format), be(3, 1, uint16(0), uint16(0), uint16(8), uint16(6), 4, 1, 0, 0, uint32('a'))...))
	f.Fuzz(func(t *testing.T, data []byte) {
		in := &input{}
		var out bytes.Buffer
		_ = in.toScreen(&out, bytes.NewReader(data))
		if len(out.Bytes()) > len(data)+1 {
			t.Fatalf("%d bytes became %d", len(data), out.Len())
		}
		if len(in.keys) != 0 || in.pressed {
			t.Fatal("a viewer who only watches holds a key")
		}
	})
}
