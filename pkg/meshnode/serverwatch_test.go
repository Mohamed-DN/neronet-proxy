package meshnode

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/sovereign/proxy/v4/pkg/control"
)

func watchMessage(address string) control.WatchMessage {
	return control.WatchMessage{Address: address, Token: "a.b.c", Key: "key", Body: "Ym9keQ", Topic: "server", TTL: 60}
}

const (
	chrome  = "https://fcm.googleapis.com/fcm/send/one"
	firefox = "https://updates.push.services.mozilla.com/wpush/v2/two"
)

// watchHome is a home with a watch elsewhere, in simulated time.
type watchHome struct {
	*testing.T
	path    string
	answers uint64
	on      bool // home has power
	line    bool // the watch reaches the Internet
	gone    string
	mu      sync.Mutex
	sent    []string
	watch   *serverWatch
}

func (h *watchHome) start() {
	h.watch = newServerWatch(h.path, func() uint64 { return h.answers })
	h.watch.lookUp = func(context.Context, string) ([]netip.Addr, error) {
		if !h.on {
			return nil, errors.New("the resolver is at home")
		}
		return []netip.Addr{netip.MustParseAddr("8.8.4.4")}, nil
	}
	h.watch.send = func(_ context.Context, m control.WatchMessage, at []netip.Addr) (bool, error) {
		if len(at) == 0 || !h.line {
			return false, errors.New("no way out")
		}
		if m.Address == h.gone {
			return true, errors.New("status 410")
		}
		h.mu.Lock()
		defer h.mu.Unlock()
		h.sent = append(h.sent, m.Address)
		return false, nil
	}
	h.watch.write = func(_ context.Context, token string, m control.WatchChatMessage, at []netip.Addr) (bool, error) {
		if len(at) == 0 || !h.line || token != testBot {
			return false, errors.New("no way out")
		}
		h.mu.Lock()
		defer h.mu.Unlock()
		h.sent = append(h.sent, fmt.Sprint(m.Chat))
		return false, nil
	}
}

// chats are messages to private chats, with the bot of the watch.
func chats(numbers ...int64) *control.WatchTelegram {
	t := &control.WatchTelegram{Token: testBot}
	for _, n := range numbers {
		t.Chats = append(t.Chats, control.WatchChatMessage{Chat: n, Text: "silent"})
	}
	return t
}

const testBot = "123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"

// beat is one heartbeat that gets through, with what the server answers.
func (h *watchHome) beat(order *control.WatchOrder) *control.WatchReport {
	h.answers++
	var request control.HeartbeatRequest
	h.watch.report(&request)
	h.watch.answered(h.Context(), request.ServerWatch, order)
	synctest.Wait()
	return request.ServerWatch
}

func (h *watchHome) after(d time.Duration, sent int) {
	h.Helper()
	for end := time.Now().Add(d); time.Now().Before(end); {
		time.Sleep(watchEvery)
		if h.on {
			h.answers++
		}
		h.watch.look(h.Context())
	}
	if len(h.sent) != sent {
		h.Fatalf("%d messages were sent, want %d: %v", len(h.sent), sent, h.sent)
	}
}

func order(version string, messages ...control.WatchMessage) *control.WatchOrder {
	return &control.WatchOrder{Version: version, Messages: &messages}
}

func atHome(t *testing.T, test func(h *watchHome)) {
	synctest.Test(t, func(t *testing.T) {
		h := &watchHome{T: t, path: filepath.Join(t.TempDir(), "identity"), on: true, line: true}
		h.start()
		test(h)
	})
}

func TestWatchTellsOnceThatHomeIsSilent(t *testing.T) {
	atHome(t, func(h *watchHome) {
		h.on = false
		h.after(time.Hour, 0) // nobody chose it
		h.on = true
		if r := h.beat(order("v1", watchMessage(chrome), watchMessage(firefox))); r.Ready || r.Version != "" {
			t.Fatalf("it says it is ready before it is: %+v", r)
		}
		if r := h.beat(&control.WatchOrder{Version: "v1"}); !r.Ready || r.Version != "v1" || r.Told {
			t.Fatalf("a watch with all it needs says %+v", r)
		}
		h.on = false
		h.after(4*time.Minute, 0) // a router that starts again
		h.on = true
		h.after(time.Minute, 0)
		h.on = false
		h.after(5*time.Minute, 2)
		h.after(5*time.Hour, 2)
		h.on = true
		if r := h.beat(&control.WatchOrder{Version: "v1"}); !r.Told {
			t.Fatal("it does not report that it told")
		}
		if r := h.beat(&control.WatchOrder{Version: "v1", ToldHeard: true}); !r.Told {
			t.Fatal("it takes an answer that did not hear it for one that did")
		}
		if r := h.beat(&control.WatchOrder{Version: "v1"}); r.Told {
			t.Fatal("reported twice")
		}
	})
}

func TestWatchIsCalmWhenTheLineComesAndGoes(t *testing.T) {
	atHome(t, func(h *watchHome) {
		h.beat(order("v1", watchMessage(chrome)))
		for i := range 5 { // 8 minutes away and 2 back
			h.on = false
			h.after(8*time.Minute, 1)
			h.on = true
			h.after(2*time.Minute, 1)
			_ = i
		}
		h.after(20*time.Minute, 1)
		h.on = false
		h.after(6*time.Minute, 2)
	})
}

func TestWatchTriesUntilItsOwnLineIsBack(t *testing.T) {
	atHome(t, func(h *watchHome) {
		h.gone = firefox
		h.beat(order("v1", watchMessage(chrome), watchMessage(firefox)))
		h.on, h.line = false, false
		h.after(20*time.Minute, 0)
		h.line = true
		h.after(2*time.Minute, 1)
		h.after(3*time.Hour, 1) // also the browser that is gone is not asked again
	})
	atHome(t, func(h *watchHome) { // it was only the line of the watch
		h.beat(order("v1", watchMessage(chrome)))
		h.on, h.line = false, false
		h.after(20*time.Minute, 0)
		h.on, h.line = true, true
		h.after(time.Hour, 0)
		if r := h.beat(&control.WatchOrder{Version: "v1"}); r.Told {
			t.Fatal("it says it told")
		}
	})
	atHome(t, func(h *watchHome) { // the signature is no good after two hours
		h.beat(order("v1", watchMessage(chrome)))
		h.on, h.line = false, false
		h.after(3*time.Hour, 0)
		h.line = true
		h.after(time.Hour, 0)
	})
}

func TestWatchStartsAgainWhileHomeIsSilent(t *testing.T) {
	atHome(t, func(h *watchHome) {
		h.beat(order("v1", watchMessage(chrome)))
		h.on = false
		h.after(3*time.Minute, 0)
		h.start() // the resolver is at home, so it needs the addresses it kept
		h.after(4*time.Minute, 0)
		h.after(2*time.Minute, 1)
		h.start()
		h.after(30*time.Minute, 1)
		h.on = true
		if r := h.beat(&control.WatchOrder{Version: "v1"}); !r.Told || r.Version != "v1" {
			t.Fatalf("after a restart it reports %+v", r)
		}
		if info, err := os.Stat(h.watch.path); err != nil || info.Mode().Perm()&0o077 != 0 {
			t.Fatalf("others can read what it keeps: %v %v", info, err)
		}
	})
}

func TestWatchKnowsThatTheServerStopsOnPurpose(t *testing.T) {
	atHome(t, func(h *watchHome) {
		o := order("v1", watchMessage(chrome))
		o.QuietSeconds = 1 << 40 // cut down
		h.beat(o)
		h.on = false
		h.after(34*time.Minute, 0)
		h.after(2*time.Minute, 1)
	})
	atHome(t, func(h *watchHome) {
		o := order("v1", watchMessage(chrome))
		o.QuietSeconds = 1800
		h.beat(o)
		h.beat(&control.WatchOrder{Version: "v1"}) // back already
		h.on = false
		h.after(6*time.Minute, 1)
	})
}

func TestWatchForgetsWhenItIsNoMore(t *testing.T) {
	atHome(t, func(h *watchHome) {
		h.beat(order("v1", watchMessage(chrome)))
		h.beat(nil)
		if _, err := os.Stat(h.watch.path); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("its file is still there: %v", err)
		}
		h.on = false
		h.after(time.Hour, 0)
	})
	atHome(t, func(h *watchHome) { // a browser was removed just before
		h.beat(order("v1", watchMessage(chrome), watchMessage(firefox)))
		h.beat(order("v2", watchMessage(firefox)))
		h.on = false
		h.after(6*time.Minute, 1)
		if h.sent[0] != firefox {
			t.Fatal("the removed one was told")
		}
	})
	atHome(t, func(h *watchHome) { // all of them
		h.beat(order("v1", watchMessage(chrome)))
		h.beat(order("v2"))
		h.on = false
		h.after(time.Hour, 0)
	})
}

func TestWatchTriesTheSameWay(t *testing.T) {
	atHome(t, func(h *watchHome) {
		trial := func(id string) *control.WatchOrder {
			o := order("v1", watchMessage(chrome))
			o.Trial = &control.WatchTrial{ID: id, Messages: []control.WatchMessage{watchMessage(chrome), watchMessage(firefox)}}
			return o
		}
		h.gone = firefox
		h.beat(trial("t1"))
		r := h.beat(trial("t1"))
		if r.Trial == nil || *r.Trial != (control.WatchTrialResult{ID: "t1", Sent: 1, Of: 2}) {
			t.Fatalf("the trial says %+v", r.Trial)
		}
		h.after(time.Minute, 1)
		if r := h.beat(&control.WatchOrder{Version: "v1"}); r.Trial == nil {
			t.Fatal("not reported until the server knows")
		}
		if r := h.beat(&control.WatchOrder{Version: "v1"}); r.Trial != nil || r.Told {
			t.Fatalf("still reported: %+v", r)
		}
		h.beat(trial("t2"))
		h.after(time.Minute, 2)
	})
}

func TestWatchWritesToTelegram(t *testing.T) {
	atHome(t, func(h *watchHome) { // a chat alone is enough
		o := order("v1")
		o.Telegram = chats(7, 8)
		h.beat(o)
		if r := h.beat(&control.WatchOrder{Version: "v1"}); !r.Ready {
			t.Fatalf("a watch with two chats says %+v", r)
		}
		h.on = false
		h.after(3*time.Minute, 0)
		h.start()
		h.after(6*time.Minute, 2)
		h.after(3*time.Hour, 2)
	})
	atHome(t, func(h *watchHome) { // the bot was taken away from it, the browser stays
		o := order("v1", watchMessage(chrome))
		o.Telegram = chats(7)
		h.beat(o)
		h.beat(order("v2", watchMessage(chrome)))
		if data, err := os.ReadFile(h.watch.path); err != nil || strings.Contains(string(data), testBot) {
			t.Fatalf("it still holds the token: %v", err)
		}
		h.on = false
		h.after(6*time.Minute, 1)
	})
	atHome(t, func(h *watchHome) {
		o := order("v1")
		o.Trial = &control.WatchTrial{ID: "t1", Messages: []control.WatchMessage{watchMessage(chrome)}, Telegram: chats(7)}
		h.beat(o)
		if r := h.beat(o); r.Trial == nil || *r.Trial != (control.WatchTrialResult{ID: "t1", Sent: 2, Of: 2}) {
			t.Fatalf("the trial says %+v", r.Trial)
		}
	})
}

func TestWatchTakesNoOtherBotOrChat(t *testing.T) {
	for what, change := range map[string]func(*control.WatchTelegram){
		"path in the token": func(w *control.WatchTelegram) { w.Token = "123456789:" + strings.Repeat("A", 30) + "/../x" },
		"token of nothing":  func(w *control.WatchTelegram) { w.Token = "" },
		"group":             func(w *control.WatchTelegram) { w.Chats[0].Chat = -100 },
		"empty text":        func(w *control.WatchTelegram) { w.Chats[0].Text = "" },
		"long text":         func(w *control.WatchTelegram) { w.Chats[0].Text = strings.Repeat("a", 501) },
		"eleven chats":      func(w *control.WatchTelegram) { w.Chats = slices.Repeat(w.Chats, 11) },
	} {
		w := chats(7)
		change(w)
		if checkWatchOrder(nil, w) == nil {
			t.Errorf("taken: %s", what)
		}
	}
	if checkWatchOrder(nil, chats(7)) != nil {
		t.Error("a chat as it should be is refused")
	}
	if checkWatchOrder(slices.Repeat([]control.WatchMessage{watchMessage(chrome)}, 20), chats(7)) == nil {
		t.Error("21 messages are taken")
	}
}

// The token stands in the address, and every way in which a request can fail names the address.
func TestWatchNeverNamesTheTokenOfItsBot(t *testing.T) {
	broken := map[string]answerWith{
		"cut off":   func(*http.Request) (*http.Response, error) { return nil, io.ErrUnexpectedEOF },
		"no answer": func(*http.Request) (*http.Response, error) { return nil, context.DeadlineExceeded },
		"certificate": func(*http.Request) (*http.Response, error) {
			return nil, &tls.CertificateVerificationError{Err: x509.UnknownAuthorityError{}}
		},
		"sent on": func(r *http.Request) (*http.Response, error) {
			return &http.Response{StatusCode: 302, Header: http.Header{"Location": {r.URL.String()}}, Body: io.NopCloser(strings.NewReader(r.URL.String()))}, nil
		},
		"refused": func(r *http.Request) (*http.Response, error) {
			return &http.Response{StatusCode: 401, Body: io.NopCloser(strings.NewReader(r.URL.String()))}, nil
		},
	}
	for what, transport := range broken {
		client := &http.Client{CheckRedirect: watchClient(nil).CheckRedirect, Transport: transport}
		_, err := postWatchChat(t.Context(), client, testBot, control.WatchChatMessage{Chat: 7, Text: "x"})
		if err == nil || strings.Contains(fmt.Sprintf("%v %+v %#v", err, err, err), testBot) {
			t.Errorf("%s: %v", what, err)
		}
	}
	if _, err := postWatchChat(t.Context(), &http.Client{}, testBot+"\n", control.WatchChatMessage{}); err == nil || strings.Contains(err.Error(), testBot) {
		t.Errorf("a token that makes no address: %v", err)
	}
	client := &http.Client{Transport: answerWith(func(r *http.Request) (*http.Response, error) {
		body, _ := io.ReadAll(r.Body)
		if r.URL.String() != "https://api.telegram.org/bot"+testBot+"/sendMessage" || string(body) != `{"chat_id":7,"protect_content":true,"text":"x"}` {
			t.Errorf("sent %s %q", r.URL, body)
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader("{}"))}, nil
	})}
	if gone, err := postWatchChat(t.Context(), client, testBot, control.WatchChatMessage{Chat: 7, Text: "x"}); gone || err != nil {
		t.Error(gone, err)
	}
}

func TestWatchTakesNoOtherAddress(t *testing.T) {
	for _, address := range []string{
		"http://fcm.googleapis.com/x", "https://fcm.googleapis.com:8443/x", "https://a@fcm.googleapis.com/x",
		"https://192.168.1.1/x", "https://evilfcm.googleapis.com/x", "https://push.apple.com/x", "https://fcm.googleapis.com.evil.org/x",
		"https://notify.windows.com.evil.org/x", "https://fcm.googleapis.com/x#y", "https://.push.apple.com/", "//fcm.googleapis.com/x", "",
	} {
		if checkWatchMessages([]control.WatchMessage{watchMessage(address)}) == nil {
			t.Errorf("%s is taken for a push service", address)
		}
	}
	for _, address := range []string{chrome, firefox, "https://web.push.apple.com/x", "https://wns2-am3p.notify.windows.com/w/?token=a%2fb"} {
		if err := checkWatchMessages([]control.WatchMessage{watchMessage(address)}); err != nil {
			t.Errorf("%s: %v", address, err)
		}
	}
	for what, change := range map[string]func(*control.WatchMessage){
		"token": func(m *control.WatchMessage) { m.Token = "a.b.c, k=x\r\nX: y" },
		"key":   func(m *control.WatchMessage) { m.Key = "a b" },
		"body":  func(m *control.WatchMessage) { m.Body = strings.Repeat("A", 8000) },
		"empty": func(m *control.WatchMessage) { m.Body = "" },
		"topic": func(m *control.WatchMessage) { m.Topic = "a\n" },
		"ttl":   func(m *control.WatchMessage) { m.TTL = -1 },
	} {
		m := watchMessage(chrome)
		change(&m)
		if checkWatchMessages([]control.WatchMessage{m}) == nil {
			t.Errorf("a wrong %s is taken", what)
		}
	}
	if checkWatchMessages(slices.Repeat([]control.WatchMessage{watchMessage(chrome)}, 21)) == nil {
		t.Error("21 messages are taken")
	}
	atHome(t, func(h *watchHome) {
		h.beat(order("v1", watchMessage(chrome)))
		h.beat(order("v2", watchMessage("https://192.168.1.1/")))
		if r := h.beat(&control.WatchOrder{Version: "v2"}); r.Version != "v1" {
			t.Fatalf("it holds %q", r.Version)
		}
	})
	for _, address := range []string{"127.0.0.1", "10.0.0.1", "192.168.1.1", "100.64.0.1", "169.254.1.1", "::1", "fd00::1", "fe80::1", "224.0.0.1", "0.0.0.0"} {
		if isPublic(netip.MustParseAddr(address)) {
			t.Errorf("%s is taken for a public address", address)
		}
	}
}

type answerWith func(*http.Request) (*http.Response, error)

func (f answerWith) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestWatchMakesTheRequestItself(t *testing.T) {
	for status, want := range map[int]string{201: "false <nil>", 410: "true status 410", 404: "true status 404", 403: "true status 403", 307: "true status 307", 429: "false status 429", 503: "false status 503"} {
		client := &http.Client{
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
			Transport: answerWith(func(r *http.Request) (*http.Response, error) {
				body, _ := io.ReadAll(r.Body)
				if r.Method != "POST" || r.URL.String() != chrome || string(body) != "body" || r.Header.Get("Authorization") != "vapid t=a.b.c, k=key" ||
					r.Header.Get("TTL") != "60" || r.Header.Get("Topic") != "server" || r.Header.Get("Content-Encoding") != "aes128gcm" {
					t.Errorf("sent %s %s %v %q", r.Method, r.URL, r.Header, body)
				}
				return &http.Response{StatusCode: status, Header: http.Header{"Location": {"https://192.168.1.1/"}}, Body: io.NopCloser(strings.NewReader("x"))}, nil
			}),
		}
		gone, err := postWatchMessage(t.Context(), client, watchMessage(chrome))
		if got := fmt.Sprint(gone, " ", err); strings.ReplaceAll(got, "  ", " ") != want {
			t.Errorf("%d: %q, want %q", status, got, want)
		}
	}
	if _, err := sendWatchMessage(t.Context(), watchMessage(chrome), nil); err == nil || strings.Contains(err.Error(), "/fcm/") {
		t.Errorf("without a known address: %v", err)
	}
}

func TestWatchWithABrokenFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "identity")
	kept := newServerWatch(path, func() uint64 { return 0 }).path
	bad, _ := json.Marshal(watchState{Version: "v1", Messages: []control.WatchMessage{watchMessage("https://192.168.1.1/")}})
	for _, raw := range [][]byte{[]byte("{"), bad} {
		if err := os.WriteFile(kept, raw, 0o600); err != nil {
			t.Fatal(err)
		}
		if w := newServerWatch(path, func() uint64 { return 0 }); w.state.Version != "" || len(w.state.Messages) > 0 {
			t.Errorf("%s was used", raw)
		}
	}
	var none *serverWatch
	none.run(t.Context())
	var request control.HeartbeatRequest
	none.report(&request)
	none.answered(t.Context(), request.ServerWatch, nil)
	if request.ServerWatch != nil {
		t.Error("a node that cannot be the watch reports")
	}
}
