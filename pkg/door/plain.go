package door

import (
	"bufio"
	"io"
	"net/http"
	"strings"
	"time"
)

const (
	// plainPatience is how long a visitor without https has to say what they want and to take the answer.
	plainPatience = 15 * time.Second
	plainLimit    = 64 << 10
)

// sendOn answers one request that came without https: the same page is at https. Nothing of the page passes here, and the
// name is that of the service, whatever the request says.
func (d *Door) sendOn(v *visitor) {
	defer func() { _ = v.Close() }()
	_ = v.SetDeadline(time.Now().Add(plainPatience))
	r, err := http.ReadRequest(bufio.NewReader(io.LimitReader(v, plainLimit)))
	if err != nil {
		return
	}
	a := http.Response{StatusCode: http.StatusTemporaryRedirect, ProtoMajor: 1, ProtoMinor: 1, Close: true, Header: http.Header{"Cache-Control": {"no-store"}}}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		// It has been sent in the clear already; to ask for it a second time would hide that.
		a.StatusCode = http.StatusMethodNotAllowed
		a.Header.Set("Allow", "GET, HEAD")
	} else {
		path := r.URL.RequestURI()
		if !strings.HasPrefix(path, "/") {
			path = "/"
		}
		a.Header.Set("Location", "https://"+v.page.Name+path)
	}
	_ = a.Write(v)
	d.logf("service %s device %s: %d, without https", v.visit.Service, v.visit.Device, a.StatusCode)
}
