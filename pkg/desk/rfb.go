package desk

import (
	"bufio"
	"bytes"
	"crypto/des"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"slices"
)

// The screen protocol, RFB 3.8 (RFC 6143), as far as this program lets it through.
//
// Both directions are read message by message, and only what is listed here passes. That is what makes "watch only"
// true: without it the word would be a promise of the page in the viewer's browser. It also keeps the clipboard on
// this computer. A server may send it at any time, to a viewer who only watches too, and passwords go through it.

const (
	encRaw      = 0
	encCopyRect = 1
	encTight    = 7
	encZRLE     = 16

	encDesktopSize = -223
	encLastRect    = -224
	encCursor      = -239
	encQEMUKey     = -258
	encDesktopName = -307
	encFence       = -312
	encContinuous  = -313

	maxSide  = 16384
	maxBlock = 64 << 20
	maxText  = 1 << 20
)

// passes says whether the viewer may announce an encoding: only those whose length toViewer can work out.
func passes(enc int32) bool {
	switch enc {
	case encRaw, encCopyRect, encTight, encZRLE,
		encDesktopSize, encLastRect, encCursor, encQEMUKey, encDesktopName, encFence, encContinuous:
		return true
	}
	return enc >= -32 && enc <= -23 || enc >= -256 && enc <= -247 // picture quality, compression
}

// pixelFormat is the one format allowed: 32 bits, true colour, a byte for each of red, green and blue, in that order.
var pixelFormat = []byte{32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 0, 8, 16, 0, 0, 0}

var errRefused = errors.New("the screen server refused the password")

// openScreen does the greeting with the screen server and stops before ClientInit.
func openScreen(rw io.ReadWriter, password string) error {
	var hello [12]byte
	if _, err := io.ReadFull(rw, hello[:]); err != nil {
		return fmt.Errorf("the screen server did not greet: %w", err)
	}
	// 3.8 and what counts itself above it, such as macOS (3.889). Older ones choose the method themselves.
	if string(hello[:8]) != "RFB 003." || string(hello[8:11]) < "008" || hello[11] != '\n' {
		return fmt.Errorf("the screen server speaks %q, not RFB 3.8", hello[:])
	}
	if _, err := io.WriteString(rw, "RFB 003.008\n"); err != nil {
		return err
	}
	var n [1]byte
	if _, err := io.ReadFull(rw, n[:]); err != nil {
		return err
	}
	if n[0] == 0 {
		return fmt.Errorf("the screen server refused: %s", reason(rw))
	}
	kinds := make([]byte, n[0])
	if _, err := io.ReadFull(rw, kinds); err != nil {
		return err
	}
	const none, vncPassword = 1, 2
	switch {
	case password != "" && slices.Contains(kinds, vncPassword):
		if _, err := rw.Write([]byte{vncPassword}); err != nil {
			return err
		}
		var challenge [16]byte
		if _, err := io.ReadFull(rw, challenge[:]); err != nil {
			return err
		}
		if _, err := rw.Write(answer(password, challenge)); err != nil {
			return err
		}
	case password != "":
		// Whoever answers on this address is not the screen server that was set up.
		return fmt.Errorf("the screen server does not ask for the password it was given (types %v)", kinds)
	case slices.Contains(kinds, none):
		if _, err := rw.Write([]byte{none}); err != nil {
			return err
		}
	default:
		return fmt.Errorf("the screen server asks for a sign-in this program does not have (types %v)", kinds)
	}
	var result uint32
	if err := binary.Read(rw, binary.BigEndian, &result); err != nil {
		return err
	}
	if result != 0 {
		return errRefused
	}
	return nil
}

func reason(r io.Reader) string {
	var n uint32
	if binary.Read(r, binary.BigEndian, &n) != nil {
		return "no reason given"
	}
	text, _ := io.ReadAll(io.LimitReader(r, int64(min(n, 500))))
	return fmt.Sprintf("%q", text)
}

// answer is VNC's password proof: DES, with the bits of each byte of the key reversed. It is weak, and here it only
// keeps other programs of this computer away from the screen server; it never crosses the network.
func answer(password string, challenge [16]byte) []byte {
	var key [8]byte
	copy(key[:], password)
	for i, b := range key {
		var r byte
		for bit := range 8 {
			r |= b >> bit & 1 << (7 - bit)
		}
		key[i] = r
	}
	block, _ := des.NewCipher(key[:]) // the key always has the right length
	out := make([]byte, 16)
	block.Encrypt(out[:8], challenge[:8])
	block.Encrypt(out[8:], challenge[8:])
	return out
}

// openViewer greets the viewer. It asks for no password: who the viewer is was settled before.
func openViewer(rw io.ReadWriter) error {
	if _, err := io.WriteString(rw, "RFB 003.008\n"); err != nil {
		return err
	}
	var hello [12]byte
	if _, err := io.ReadFull(rw, hello[:]); err != nil {
		return err
	}
	if string(hello[:]) != "RFB 003.008\n" {
		return fmt.Errorf("the viewer speaks %q", hello[:])
	}
	if _, err := rw.Write([]byte{1, 1}); err != nil {
		return err
	}
	var choice [1]byte
	if _, err := io.ReadFull(rw, choice[:]); err != nil {
		return err
	}
	if choice[0] != 1 {
		return errors.New("the viewer chose a sign-in that was not offered")
	}
	_, err := rw.Write([]byte{0, 0, 0, 0})
	return err
}

// input is the viewer's half of a session.
type input struct {
	control bool
	keys    map[string][]byte // keys held down, and the message that lets each go
	pressed bool              // a mouse button is held down
	last    [4]byte           // where the pointer is
}

// toScreen passes the viewer's messages on, starting with ClientInit, until either side ends.
func (in *input) toScreen(screen io.Writer, viewer io.Reader) error {
	r := bufio.NewReader(viewer)
	if _, err := r.ReadByte(); err != nil {
		return err
	}
	// Always shared: a viewer must not throw out somebody who uses the screen server otherwise.
	if _, err := screen.Write([]byte{1}); err != nil {
		return err
	}
	formatted := false
	for {
		kind, err := r.ReadByte()
		if err != nil {
			return err
		}
		var msg []byte
		pass := true
		switch kind {
		case 0: // SetPixelFormat
			if msg, err = body(r, kind, 19); err == nil && !bytes.Equal(msg[4:17], pixelFormat[:13]) {
				err = errors.New("the viewer asked for another pixel format")
			}
			formatted = true
		case 2: // SetEncodings
			msg, err = encodings(r)
		case 3: // FramebufferUpdateRequest
			msg, err = body(r, kind, 9)
			if !formatted {
				err = errors.Join(err, errors.New("the viewer asked for a picture before its format"))
			}
		case 4: // KeyEvent
			if msg, err = body(r, kind, 7); err == nil && in.control {
				in.held(msg, 1, msg[4:])
			}
			pass = in.control
		case 5: // PointerEvent
			if msg, err = body(r, kind, 5); err == nil {
				in.pressed = in.control && msg[1] != 0
				copy(in.last[:], msg[2:])
			}
			pass = in.control
		case 6: // ClientCutText; a negative length is the extended clipboard
			pass = false
			var head []byte
			if head, err = body(r, kind, 7); err == nil {
				n := int64(int32(binary.BigEndian.Uint32(head[4:])))
				if n = max(n, -n); n > maxText {
					err = errors.New("the viewer sent too long a text")
				} else {
					_, err = r.Discard(int(n))
				}
			}
		case 150: // EnableContinuousUpdates
			msg, err = body(r, kind, 9)
			if !formatted {
				err = errors.Join(err, errors.New("the viewer asked for a picture before its format"))
			}
		case 248: // ClientFence
			msg, err = fence(r)
		case 255: // QEMU: extended key event, the only one there is
			if msg, err = body(r, kind, 11); err == nil && msg[1] != 0 {
				err = fmt.Errorf("the viewer sent the unknown message 255/%d", msg[1])
			}
			if err == nil && in.control {
				in.held(msg, 3, msg[4:])
			}
			pass = in.control
		default:
			err = fmt.Errorf("the viewer sent the unknown message %d", kind)
		}
		if err != nil {
			return err
		}
		if pass {
			if _, err := screen.Write(msg); err != nil {
				return err
			}
		}
	}
}

// held remembers a key that is down. at is where the message says so; which names the key.
func (in *input) held(msg []byte, at int, which []byte) {
	if in.keys == nil {
		in.keys = make(map[string][]byte)
	}
	id := string(msg[0]) + string(which)
	if msg[at] == 0 {
		delete(in.keys, id)
		return
	}
	if len(in.keys) < 64 {
		up := bytes.Clone(msg)
		up[at] = 0
		in.keys[id] = up
	}
}

// release lets go of everything the viewer still holds, so that a lost connection does not leave Ctrl pressed.
func (in *input) release(screen io.Writer) {
	for _, up := range in.keys {
		_, _ = screen.Write(up)
	}
	if in.pressed {
		_, _ = screen.Write(append([]byte{5, 0}, in.last[:]...))
	}
}

func body(r io.Reader, kind byte, n int) ([]byte, error) {
	msg := make([]byte, 1+n)
	msg[0] = kind
	_, err := io.ReadFull(r, msg[1:])
	return msg, err
}

func encodings(r io.Reader) ([]byte, error) {
	head, err := body(r, 2, 3)
	if err != nil {
		return nil, err
	}
	n := int(binary.BigEndian.Uint16(head[2:]))
	list := make([]byte, 4*n)
	if _, err := io.ReadFull(r, list); err != nil {
		return nil, err
	}
	out := head
	for i := 0; i < len(list); i += 4 {
		if passes(int32(binary.BigEndian.Uint32(list[i:]))) {
			out = append(out, list[i:i+4]...)
		}
	}
	binary.BigEndian.PutUint16(out[2:], uint16((len(out)-4)/4))
	return out, nil
}

func fence(r io.Reader) ([]byte, error) {
	head, err := body(r, 248, 8)
	if err != nil {
		return nil, err
	}
	if head[8] > 64 {
		return nil, errors.New("a fence is too long")
	}
	rest := make([]byte, head[8])
	_, err = io.ReadFull(r, rest)
	return append(head, rest...), err
}

// toViewer passes the screen server's messages on, starting with ServerInit. The clipboard and the bell stay here.
func toViewer(viewer io.Writer, screen io.Reader) error {
	c := &copier{r: bufio.NewReaderSize(screen, 64<<10), w: bufio.NewWriterSize(viewer, 64<<10)}
	c.pass(20)
	c.pass(int64(c.length(c.number(4), maxText)))
	for c.flush(); c.err == nil; c.flush() {
		switch kind := c.peek(); kind {
		case 0:
			c.update()
		case 2: // Bell
			c.drop(1)
		case 3: // ServerCutText; a negative length is the extended clipboard
			c.drop(4)
			n := int64(int32(c.take(4)))
			c.drop(int64(c.length(uint32(max(n, -n)), maxBlock)))
		case 150: // EndOfContinuousUpdates
			c.pass(1)
		case 248: // ServerFence
			c.pass(8)
			c.pass(int64(c.length(c.number(1), 64)))
		default:
			c.fail(fmt.Errorf("the screen server sent the unknown message %d", kind))
		}
	}
	return c.err
}

// copier copies and keeps the first error; after it every step does nothing and every number is 0.
type copier struct {
	r   *bufio.Reader
	w   *bufio.Writer
	err error
}

func (c *copier) fail(err error) {
	if c.err == nil {
		c.err = err
	}
}

func (c *copier) pass(n int64) {
	if c.err == nil {
		_, c.err = io.CopyN(c.w, c.r, n)
	}
}

func (c *copier) drop(n int64) {
	if c.err == nil {
		_, c.err = io.CopyN(io.Discard, c.r, n)
	}
}

func (c *copier) flush() {
	if c.err == nil {
		c.err = c.w.Flush()
	}
}

func (c *copier) peek() byte {
	if c.err == nil {
		var b []byte
		if b, c.err = c.r.Peek(1); c.err == nil {
			return b[0]
		}
	}
	return 0
}

// take reads a number of n bytes without passing it on.
func (c *copier) take(n int) uint32 {
	var v uint32
	for range n {
		b := c.peek()
		c.drop(1)
		v = v<<8 | uint32(b)
	}
	return v
}

// number passes a number of n bytes on and returns it.
func (c *copier) number(n int) uint32 {
	var v uint32
	for range n {
		b := c.peek()
		c.pass(1)
		v = v<<8 | uint32(b)
	}
	return v
}

func (c *copier) length(n, most uint32) uint32 {
	if n > most {
		c.fail(fmt.Errorf("the screen server announced %d bytes", n))
		return 0
	}
	return n
}

func (c *copier) update() {
	c.pass(2)
	count := c.number(2)
	for i := uint32(0); c.err == nil && (i < count || count == 0xffff); i++ {
		c.pass(4)
		w, h := int64(c.number(2)), int64(c.number(2))
		enc := int32(c.number(4))
		if w > maxSide || h > maxSide {
			c.fail(fmt.Errorf("the screen server sent a rectangle of %d by %d", w, h))
		}
		switch enc {
		case encRaw:
			c.pass(w * h * 4)
		case encCopyRect:
			c.pass(4)
		case encTight:
			c.tight(w, h)
		case encZRLE:
			c.pass(int64(c.length(c.number(4), maxBlock)))
		case encCursor:
			c.pass(w*h*4 + (w+7)/8*h)
		case encDesktopName:
			c.pass(int64(c.length(c.number(4), maxText)))
		case encDesktopSize, encQEMUKey:
		case encLastRect:
			return
		default:
			c.fail(fmt.Errorf("the screen server used the encoding %d, which was not offered", enc))
		}
	}
}

// tight passes one rectangle of the Tight encoding on. Its pixels have three bytes in the one format allowed.
func (c *copier) tight(w, h int64) {
	control := c.number(1)
	switch kind := control >> 4; {
	case kind == 8: // one colour
		c.pass(3)
	case kind == 9: // JPEG
		c.pass(c.compact())
	case kind < 8:
		size := w * h * 3
		if kind&4 != 0 {
			switch filter := c.number(1); filter {
			case 0, 2: // copy, gradient
			case 1: // palette
				colours := int64(c.number(1)) + 1
				c.pass(colours * 3)
				if size = w * h; colours <= 2 {
					size = (w + 7) / 8 * h
				}
			default:
				c.fail(fmt.Errorf("the screen server used the unknown filter %d", filter))
			}
		}
		if size >= 12 {
			size = c.compact()
		}
		c.pass(size)
	default:
		c.fail(fmt.Errorf("the screen server used the unknown compression %#x", control))
	}
}

// compact passes a length of one to three bytes on and returns it.
func (c *copier) compact() int64 {
	b := c.number(1)
	n := b & 0x7f
	if b&0x80 != 0 {
		b = c.number(1)
		n |= b & 0x7f << 7
		if b&0x80 != 0 {
			n |= c.number(1) << 14
		}
	}
	return int64(n)
}
