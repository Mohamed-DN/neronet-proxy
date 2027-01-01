package meshnode

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/sovereign/proxy/v4/pkg/control"
)

// Printers that phones find by themselves (ADR 0110). At home a printer calls into the network what it can do, and a phone
// lists it. That call does not leave the home. So this node asks a printer that is opened as a service, in the printers' own
// protocol (IPP, RFC 8011), and the resolver for phones tells it to who may open the service.

const (
	printerPort = 631
	printerTime = 5 * time.Second
	// What a printer can do hardly changes, and each question could keep it from its sleep. What is no printer is asked no
	// more often. One that does not answer is tried more often than other things.
	printerEvery       = time.Hour
	printerSilentEvery = time.Minute
	maxIPP             = 256 << 10
	// A text of a DNS record has 255 bytes at most, and the whole should pass in one packet.
	maxPrinterText = 255
	maxPrinterTXT  = 1000
	// What is kept of one answer: no real printer says more of one thing, and nothing longer would be told on.
	maxPrinterValues = 64
	maxPrinterValue  = 400
	maxPrinterHeader = 16 << 10
)

// printer is what one said, and when. Without texts it answered and is none that a phone can use.
type printer struct {
	txt  []string
	said time.Time
}

var (
	errNoPrinter = errors.New("meshnode: no printer that a phone can print to without a driver")
	// One that starts, or has too much to do, is asked again soon.
	errPrinterLater = errors.New("meshnode: the printer cannot answer now")
)

// printerPaths are where printers answer: the first is the one that AirPrint and IPP Everywhere ask for.
var printerPaths = []string{"ipp/print", "ipp"}

// askPrinter asks a printer what it can do, and returns it as the texts that describe one in DNS.
func askPrinter(ctx context.Context, s control.LANShare, dial func(context.Context) (net.Conn, error)) ([]string, error) {
	ctx, cancel := context.WithTimeout(ctx, printerTime)
	defer cancel()
	client := &http.Client{
		Transport: &http.Transport{
			DisableKeepAlives:      true,
			MaxResponseHeaderBytes: maxPrinterHeader,
			DialContext:            func(ctx context.Context, _, _ string) (net.Conn, error) { return dial(ctx) },
		},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	at := net.JoinHostPort(s.Host, strconv.Itoa(int(s.HostPort)))
	no := errNoPrinter
	for _, path := range printerPaths {
		attributes, err := printerAttributes(ctx, client, at, path)
		if err == nil {
			return printerTXT(path, attributes)
		}
		// One that starts can say "later" at the right place and "nothing here" at the other: then it is no answer yet.
		if !errors.Is(err, errNoPrinter) {
			no = err
		}
	}
	return nil, no
}

func printerAttributes(ctx context.Context, client *http.Client, at, path string) (map[string][]string, error) {
	to := url.URL{Scheme: "http", Host: at, Path: "/" + path}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, to.String(), bytes.NewReader(ippQuestion("ipp://"+at+"/"+path)))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/ipp")
	res, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer func() { _ = res.Body.Close() }()
	if res.StatusCode >= http.StatusInternalServerError {
		return nil, errPrinterLater
	}
	if res.StatusCode != http.StatusOK {
		return nil, errNoPrinter
	}
	raw, err := io.ReadAll(io.LimitReader(res.Body, maxIPP))
	if err != nil {
		return nil, err
	}
	return readIPP(raw)
}

// What an IPP message is made of (RFC 8010).
const (
	ippGetPrinterAttributes = 0x000b
	ippOperationGroup       = 0x01
	ippEnd                  = 0x03
	ippPrinterGroup         = 0x04
	ippBoolean              = 0x22
	ippCharset              = 0x47
	ippLanguage             = 0x48
	ippURI                  = 0x45
	ippKeyword              = 0x44
	ippLastDelimiter        = 0x0f
	ippFirstText            = 0x40
)

var printerAsks = []string{
	"printer-make-and-model", "printer-location", "printer-uuid", "document-format-supported", "urf-supported", "color-supported",
	"sides-supported",
}

func ippQuestion(printer string) []byte {
	b := []byte{2, 0, 0, ippGetPrinterAttributes, 0, 0, 0, 1, ippOperationGroup}
	add := func(tag byte, name, value string) {
		b = append(b, tag)
		b = append(binary.BigEndian.AppendUint16(b, uint16(len(name))), name...)
		b = append(binary.BigEndian.AppendUint16(b, uint16(len(value))), value...)
	}
	add(ippCharset, "attributes-charset", "utf-8")
	add(ippLanguage, "attributes-natural-language", "en")
	add(ippURI, "printer-uri", printer)
	for i, name := range printerAsks {
		if i == 0 {
			add(ippKeyword, "requested-attributes", name)
		} else {
			add(ippKeyword, "", name) // one more value of the same
		}
	}
	return append(b, ippEnd)
}

// readIPP reads the texts, words and yes or no of the printer. A thing that is no printer, or means harm, can send anything.
func readIPP(raw []byte) (map[string][]string, error) {
	// Version, status and number; a status below 0x0100 is a yes, and one from 0x0500 is trouble of the printer.
	if len(raw) < 9 || binary.BigEndian.Uint16(raw[2:]) >= 0x0100 {
		if len(raw) >= 9 && raw[2] == 0x05 {
			return nil, errPrinterLater
		}
		return nil, errNoPrinter
	}
	out, group, name := map[string][]string{}, byte(0), ""
	for i := 8; i < len(raw); {
		tag := raw[i]
		i++
		if tag == ippEnd {
			return out, nil
		}
		if tag <= ippLastDelimiter {
			group, name = tag, ""
			continue
		}
		var parts [2][]byte
		for p := range parts {
			if i+2 > len(raw) {
				return nil, errNoPrinter
			}
			n := int(binary.BigEndian.Uint16(raw[i:]))
			if i += 2; i+n > len(raw) {
				return nil, errNoPrinter
			}
			parts[p], i = raw[i:i+n], i+n
		}
		if len(parts[0]) > 0 {
			name = string(parts[0])
		}
		if group != ippPrinterGroup || !slices.Contains(printerAsks, name) || len(out[name]) == maxPrinterValues {
			continue
		}
		switch {
		case tag == ippBoolean && len(parts[1]) == 1:
			out[name] = append(out[name], strconv.FormatBool(parts[1][0] != 0))
		case tag >= ippFirstText:
			out[name] = append(out[name], string(parts[1][:min(len(parts[1]), maxPrinterValue)]))
		}
	}
	return nil, errNoPrinter // cut off
}

// printerTXT is what a phone reads of a printer. It names nothing of the home: no address and no page of the printer's own.
func printerTXT(path string, a map[string][]string) ([]string, error) {
	first := func(name string) string {
		if len(a[name]) == 0 {
			return ""
		}
		return plainText(a[name][0])
	}
	var formats []string
	for _, known := range []string{"image/urf", "application/pdf", "image/jpeg", "image/pwg-raster", "application/postscript"} {
		if slices.Contains(a["document-format-supported"], known) {
			formats = append(formats, known)
		}
	}
	var urf []string
	for _, word := range a["urf-supported"] {
		if word = plainText(word); word != "" && !strings.Contains(word, ",") {
			urf = append(urf, word)
		}
	}
	// Without these a phone lists nothing.
	if len(urf) == 0 || !slices.Contains(formats, "image/urf") {
		return nil, errNoPrinter
	}
	model := first("printer-make-and-model")
	if model == "" {
		model = "Printer"
	}
	txt := []string{"txtvers=1", "qtotal=1", "rp=" + path}
	size := 0
	add := func(key, value string) {
		text := key + "=" + value
		if value == "" || len(text) > maxPrinterText || size+len(text) > maxPrinterTXT {
			return
		}
		size += len(text) + 1
		txt = append(txt, text)
	}
	add("ty", model)
	add("product", "("+model+")")
	add("pdl", strings.Join(formats, ","))
	add("URF", strings.Join(urf, ","))
	add("note", first("printer-location"))
	add("UUID", strings.TrimPrefix(first("printer-uuid"), "urn:uuid:"))
	add("Color", map[string]string{"true": "T", "false": "F"}[first("color-supported")])
	if sides := a["sides-supported"]; len(sides) > 0 {
		duplex := "F"
		if slices.ContainsFunc(sides, func(s string) bool { return strings.HasPrefix(s, "two-sided") }) {
			duplex = "T"
		}
		add("Duplex", duplex)
	}
	return txt, nil
}

// plainText is a short text without anything in it that a screen would act on.
func plainText(s string) string {
	s = strings.Map(func(r rune) rune {
		if r == unicode.ReplacementChar || !unicode.IsPrint(r) {
			return -1
		}
		return r
	}, strings.ToValidUTF8(s, ""))
	if len(s) > 100 {
		end := 100
		for !utf8.RuneStart(s[end]) {
			end--
		}
		s = s[:end]
	}
	return strings.TrimSpace(s)
}

// lookAtPrinter asks the printer behind a port, and keeps what it said before when it is asleep.
func (l *lanShares) lookAtPrinter(ctx context.Context, s control.LANShare) {
	if s.HostPort != printerPort {
		return
	}
	l.mu.Lock()
	known := l.printers[s]
	l.mu.Unlock()
	if time.Since(known.said) < printerEvery {
		return
	}
	txt, err := askPrinter(ctx, s, func(ctx context.Context) (net.Conn, error) { return l.reach(ctx, s) })
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.open[s] == nil {
		return
	}
	if err == nil {
		l.printers[s] = printer{txt: txt, said: time.Now()}
	} else if errors.Is(err, errNoPrinter) {
		l.printers[s] = printer{txt: known.txt, said: time.Now()}
	}
}

// printer is what the printer behind a port of this node can do, or nil for none that is known.
func (l *lanShares) printer(port uint16) []string {
	if l == nil {
		return nil
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	for s, known := range l.printers {
		if s.Port == port && l.open[s] != nil {
			return known.txt
		}
	}
	return nil
}
