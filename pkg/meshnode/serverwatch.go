package meshnode

import (
	"bytes"
	"cmp"
	"context"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/sockmark"
)

// A server at home that has no power cannot say so. A device elsewhere that an administrator chose notices that it does not
// answer, and sends the administrators the messages the server made for that beforehand (ADR 0085). They are encrypted to
// their browsers and signed by the server: this device holds no key and cannot read them.

// ServerWatchCapability tells the control plane that this node can be that device.
const ServerWatchCapability = "server-watch-v1"

// WatchTelegramCapability tells it that this node can also write to Telegram then (ADR 0087).
const WatchTelegramCapability = "server-watch-telegram-v1"

const (
	watchFileName = "server-watch.json"
	watchEvery    = 15 * time.Second
	// watchSilence is how many looks in a row find that nothing answered: 5 minutes, longer than a router that starts again or
	// an ordinary update. Counted and not measured, because a computer that slept heard nothing and that says nothing.
	watchSilence = 20
	// watchRetry is after how many looks a message that did not get out is tried again, and watchTries how often. Its
	// signature is no good for longer.
	watchRetry = 4
	watchTries = 120
	// watchCalm is the least time between two messages, so that a line that comes and goes does not ring each time.
	watchCalm = time.Hour
	// watchQuietMax bounds how long the server can say that it stops on purpose.
	watchQuietMax = 30 * time.Minute

	maxWatchMessages = 20
	maxWatchBody     = 4096
	watchSendTime    = 15 * time.Second

	telegramHost  = "api.telegram.org"
	maxWatchChats = 10
	maxWatchText  = 500
)

// pushHosts are the push services of the browsers, the same as in console/backend/services/WebPush.js. The node has its own
// list, so that a control plane in the wrong hands cannot make it call other machines.
var pushHosts = []string{"fcm.googleapis.com", "updates.push.services.mozilla.com", ".push.apple.com", ".notify.windows.com"}

var (
	watchWord  = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)
	watchTopic = regexp.MustCompile(`^[A-Za-z0-9_-]{1,32}$`)
	watchToken = regexp.MustCompile(`^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$`)
	botToken   = regexp.MustCompile(`^[0-9]{5,19}:[A-Za-z0-9_-]{30,64}$`)
)

// watchState is what survives a restart of this computer.
type watchState struct {
	Version  string                 `json:"version"`
	Messages []control.WatchMessage `json:"messages"`
	// Telegram holds the token of a bot, the one secret in this file.
	Telegram *control.WatchTelegram `json:"telegram,omitempty"`
	// Addresses are those of the push services, asked for while all was well. When home is silent nobody is asked: the
	// resolver of this computer may be at home.
	Addresses map[string][]netip.Addr `json:"addresses"`
	ToldAt    time.Time               `json:"told_at,omitzero"`
	// Told is still to be reported.
	Told bool `json:"told,omitempty"`
}

// watchParcel is one message with its way out.
type watchParcel struct {
	key  string // tells it from the others
	host string
	send func(ctx context.Context, at []netip.Addr) (gone bool, err error)
}

type watchTrial struct {
	control.WatchTrialResult
	done bool
}

// serverWatch is nil on a node that cannot be the watch.
type serverWatch struct {
	path     string
	answers  func() uint64 // counts what the control plane answered
	lookUp   func(ctx context.Context, host string) ([]netip.Addr, error)
	send     func(ctx context.Context, m control.WatchMessage, at []netip.Addr) (gone bool, err error)
	write    func(ctx context.Context, token string, m control.WatchChatMessage, at []netip.Addr) (gone bool, err error)
	now      func() time.Time
	resolved sync.Mutex // one look-up at a time

	mu     sync.Mutex
	state  watchState
	trial  watchTrial
	quiet  time.Time // the server stops on purpose until then
	heard  uint64
	silent int // looks in a row that found no answer
	tries  int
	out    map[string]bool // by key, what is through with in this silence
}

func newServerWatch(identityPath string, answers func() uint64) *serverWatch {
	w := &serverWatch{
		path:    filepath.Join(filepath.Dir(netmapPathFor(identityPath)), watchFileName),
		answers: answers, lookUp: lookUpPublic, send: sendWatchMessage, write: writeWatchChat, now: time.Now, heard: answers(),
	}
	raw, err := os.ReadFile(w.path)
	if err != nil {
		return w
	}
	var kept watchState
	if json.Unmarshal(raw, &kept) != nil || checkWatchOrder(kept.Messages, kept.Telegram) != nil {
		log.Printf("[SOVEREIGN-NODE] %s cannot be used, the server is asked for it again", w.path)
		return w
	}
	w.state = kept
	return w
}

// parcels are all messages of one kind of news.
func (w *serverWatch) parcels(messages []control.WatchMessage, telegram *control.WatchTelegram) []watchParcel {
	var all []watchParcel
	for _, m := range messages {
		host, err := pushHost(m.Address)
		if err != nil {
			continue // checked when it came
		}
		all = append(all, watchParcel{m.Address, host, func(ctx context.Context, at []netip.Addr) (bool, error) { return w.send(ctx, m, at) }})
	}
	if telegram != nil {
		for _, m := range telegram.Chats {
			all = append(all, watchParcel{telegramHost + strconv.FormatInt(m.Chat, 10), telegramHost, func(ctx context.Context, at []netip.Addr) (bool, error) {
				return w.write(ctx, telegram.Token, m, at)
			}})
		}
	}
	return all
}

// held is what this device would send now. The lock is held.
func (w *serverWatch) held() []watchParcel { return w.parcels(w.state.Messages, w.state.Telegram) }

// run looks until ctx ends. It does not hang on the heartbeats, because a node that starts while home is silent has none.
func (w *serverWatch) run(ctx context.Context) {
	if w == nil {
		return
	}
	ticker := time.NewTicker(watchEvery)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			w.look(ctx)
		}
	}
}

// look is one look at whether home answers, and the message when it has not for long.
func (w *serverWatch) look(ctx context.Context) {
	w.mu.Lock()
	heard, now := w.answers(), w.now()
	if heard != w.heard || now.Before(w.quiet) {
		w.heard, w.silent, w.tries, w.out = heard, 0, 0, nil
		w.mu.Unlock()
		return
	}
	w.silent++
	since := now.Sub(w.state.ToldAt)
	// Told, and all of them are through with; or too soon after the last. A time that is still to come is from a wrong clock.
	calm := w.tries == 0 && since >= 0 && since < watchCalm
	due := w.silent >= watchSilence && (w.silent-watchSilence)%watchRetry == 0
	parcels := w.held()
	if len(parcels) == 0 || !due || calm || w.tries >= watchTries {
		w.mu.Unlock()
		return
	}
	w.tries++
	if w.out == nil {
		w.out = map[string]bool{}
		log.Printf("[SOVEREIGN-NODE] The server has not answered for %s, its administrators are told", watchSilence*watchEvery)
	}
	left := slices.DeleteFunc(parcels, func(p watchParcel) bool { return w.out[p.key] })
	addresses := w.state.Addresses
	w.mu.Unlock()

	through, sent := w.sendAll(ctx, left, addresses)
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.out != nil {
		for _, key := range through {
			w.out[key] = true
		}
	}
	if sent > 0 {
		w.state.ToldAt, w.state.Told = w.now(), true
		w.keep()
	}
}

// sendAll answers with the keys of those that need no other try, and how many were taken.
func (w *serverWatch) sendAll(ctx context.Context, parcels []watchParcel, addresses map[string][]netip.Addr) (through []string, sent int) {
	ctx, cancel := context.WithTimeout(ctx, watchSendTime)
	defer cancel()
	var mu sync.Mutex
	var all sync.WaitGroup
	for _, p := range parcels {
		all.Go(func() {
			gone, err := p.send(ctx, addresses[p.host])
			mu.Lock()
			defer mu.Unlock()
			if err == nil {
				sent++
			} else {
				log.Printf("[SOVEREIGN-NODE] %s did not take a message for the administrators: %v", p.host, err)
			}
			if err == nil || gone {
				through = append(through, p.key)
			}
		})
	}
	all.Wait()
	return through, sent
}

// report goes with every heartbeat.
func (w *serverWatch) report(request *control.HeartbeatRequest) {
	if w == nil {
		return
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	parcels := w.held()
	r := &control.WatchReport{Version: w.state.Version, Ready: len(parcels) > 0, Told: w.state.Told}
	for _, p := range parcels {
		if len(w.state.Addresses[p.host]) == 0 {
			r.Ready = false
		}
	}
	if w.trial.done {
		result := w.trial.WatchTrialResult
		r.Trial = &result
	}
	request.ServerWatch = r
}

// answered takes what the control plane says to the report that went with the same heartbeat. Nil is that this device is not
// the watch, or no more.
func (w *serverWatch) answered(ctx context.Context, reported *control.WatchReport, order *control.WatchOrder) {
	if w == nil || reported == nil {
		return
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if order == nil {
		if w.state.Version != "" || len(w.held()) > 0 || w.state.Told {
			w.state = watchState{}
			if err := os.Remove(w.path); err != nil && !errors.Is(err, os.ErrNotExist) {
				log.Printf("[SOVEREIGN-NODE] %s could not be removed: %v", w.path, err)
			}
			log.Printf("[SOVEREIGN-NODE] This device no longer watches the server")
		}
		w.trial, w.quiet = watchTrial{}, time.Time{}
		return
	}
	w.quiet = time.Time{}
	if order.QuietSeconds > 0 {
		w.quiet = w.now().Add(min(time.Duration(min(order.QuietSeconds, 86400))*time.Second, watchQuietMax))
	}
	changed := reported.Told && w.state.Told && order.ToldHeard
	if changed {
		w.state.Told = false
	}
	if order.Messages != nil && order.Version != w.state.Version {
		if err := checkWatchOrder(*order.Messages, order.Telegram); err != nil || !watchWord.MatchString(order.Version) {
			log.Printf("[SOVEREIGN-NODE] The messages for the administrators were not taken: %v", cmp.Or(err, errors.New("no version")))
		} else {
			if w.state.Version == "" {
				log.Printf("[SOVEREIGN-NODE] This device watches the server and tells its administrators when it does not answer")
			}
			w.state.Version, w.state.Messages, w.state.Telegram, changed = order.Version, *order.Messages, order.Telegram, true
			go w.findAddresses(ctx, w.held())
		}
	}
	if changed {
		w.keep()
	}
	if order.Trial == nil {
		w.trial = watchTrial{}
	} else if order.Trial.ID != w.trial.ID && watchWord.MatchString(order.Trial.ID) && checkWatchOrder(order.Trial.Messages, order.Trial.Telegram) == nil {
		parcels := w.parcels(order.Trial.Messages, order.Trial.Telegram)
		w.trial = watchTrial{WatchTrialResult: control.WatchTrialResult{ID: order.Trial.ID, Of: len(parcels)}}
		go w.try(ctx, order.Trial.ID, parcels)
	}
}

// try sends the messages of a trial the way the real ones go.
func (w *serverWatch) try(ctx context.Context, id string, parcels []watchParcel) {
	w.findAddresses(ctx, parcels)
	w.mu.Lock()
	addresses := w.state.Addresses
	w.mu.Unlock()
	_, sent := w.sendAll(ctx, parcels, addresses)
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.trial.ID == id {
		w.trial.Sent, w.trial.done = sent, true
	}
}

// findAddresses asks where these messages have to go, and keeps the last answer when there is none now.
func (w *serverWatch) findAddresses(ctx context.Context, parcels []watchParcel) {
	w.resolved.Lock()
	defer w.resolved.Unlock()
	ctx, cancel := context.WithTimeout(ctx, watchSendTime)
	defer cancel()
	found := map[string][]netip.Addr{}
	for _, p := range parcels {
		if found[p.host] != nil {
			continue
		}
		if at, err := w.lookUp(ctx, p.host); err != nil || len(at) == 0 {
			log.Printf("[SOVEREIGN-NODE] The address of %s was not found: %v", p.host, err)
		} else {
			found[p.host] = at
		}
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.state.Version == "" {
		return // meanwhile it is no watch any more
	}
	for _, p := range w.held() {
		if found[p.host] == nil && w.state.Addresses[p.host] != nil {
			found[p.host] = w.state.Addresses[p.host]
		}
	}
	w.state.Addresses = found
	w.keep()
}

// keep writes the state down, for whoever runs this node only. The lock is held.
func (w *serverWatch) keep() {
	raw, err := json.Marshal(w.state)
	if err == nil {
		err = writeWatchFile(w.path, raw)
	}
	if err != nil {
		log.Printf("[SOVEREIGN-NODE] What to tell the administrators is not kept across a restart: %v", err)
	}
}

func writeWatchFile(path string, raw []byte) error {
	f, err := os.CreateTemp(filepath.Dir(path), ".server-watch-*") // mode 0600
	if err != nil {
		return err
	}
	defer func() { _ = os.Remove(f.Name()) }()
	_, err = f.Write(raw)
	if err == nil {
		err = f.Sync()
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return os.Rename(f.Name(), path)
}

func checkWatchOrder(messages []control.WatchMessage, telegram *control.WatchTelegram) error {
	if err := checkWatchMessages(messages); err != nil || telegram == nil {
		return err
	}
	if !botToken.MatchString(telegram.Token) || len(telegram.Chats) > maxWatchChats || len(messages)+len(telegram.Chats) > maxWatchMessages {
		return errors.New("a bot that is not described as it should be")
	}
	for _, m := range telegram.Chats {
		// A group has a number below zero.
		if m.Chat <= 0 || m.Text == "" || len(m.Text) > maxWatchText {
			return errors.New("a chat that is not described as it should be")
		}
	}
	return nil
}

func checkWatchMessages(messages []control.WatchMessage) error {
	if len(messages) > maxWatchMessages {
		return fmt.Errorf("%d messages are too many", len(messages))
	}
	for _, m := range messages {
		if _, err := pushHost(m.Address); err != nil {
			return err
		}
		body, err := base64.RawURLEncoding.DecodeString(m.Body)
		if err != nil || len(body) == 0 || len(body) > maxWatchBody {
			return errors.New("a message without a usable body")
		}
		if len(m.Token) > 2048 || !watchToken.MatchString(m.Token) || !watchWord.MatchString(m.Key) || !watchTopic.MatchString(m.Topic) || m.TTL < 0 || m.TTL > 86400 {
			return errors.New("a message that is not made as it should be")
		}
	}
	return nil
}

// pushHost is the name of the push service in an address, if it is one.
func pushHost(address string) (string, error) {
	u, err := url.Parse(address)
	if err != nil || len(address) > 1024 {
		return "", errors.New("not the address of a push service")
	}
	host := u.Hostname()
	known := slices.ContainsFunc(pushHosts, func(h string) bool {
		return host == h || (h[0] == '.' && strings.HasSuffix(host, h))
	})
	if u.Scheme != "https" || u.Host != host || u.User != nil || u.Fragment != "" || !known || host[0] == '.' {
		return "", errors.New("not the address of a push service")
	}
	return host, nil
}

// notPublic are addresses that no push service has, besides those netip knows.
var notPublic = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"), netip.MustParsePrefix("100.64.0.0/10"), netip.MustParsePrefix("192.0.0.0/24"),
	netip.MustParsePrefix("198.18.0.0/15"), netip.MustParsePrefix("240.0.0.0/4"),
}

func isPublic(a netip.Addr) bool {
	return a.IsGlobalUnicast() && !a.IsPrivate() && !slices.ContainsFunc(notPublic, func(p netip.Prefix) bool { return p.Contains(a) })
}

func lookUpPublic(ctx context.Context, host string) ([]netip.Addr, error) {
	all, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
	var public []netip.Addr
	for _, a := range all {
		if a = a.Unmap(); isPublic(a) && len(public) < 8 {
			public = append(public, a)
		}
	}
	return public, err
}

// watchClient reaches a host at one of these addresses: directly, without a proxy, a resolver or a redirect. The name in its
// certificate is checked as always.
func watchClient(at []netip.Addr) *http.Client {
	return &http.Client{
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		Transport: &http.Transport{
			DisableKeepAlives: true, ForceAttemptHTTP2: true,
			TLSClientConfig: &tls.Config{MinVersion: tls.VersionTLS12},
			DialContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
				dialer := sockmark.Dialer()
				dialer.Timeout = 4 * time.Second
				err := errors.New("its address is not known")
				for _, a := range at {
					var c net.Conn
					if c, err = dialer.DialContext(ctx, network, netip.AddrPortFrom(a, 443).String()); err == nil {
						return c, nil
					}
				}
				return nil, err
			},
		},
	}
}

// sendWatchMessage hands one message to its push service. Gone is an answer that no other try changes.
func sendWatchMessage(ctx context.Context, m control.WatchMessage, at []netip.Addr) (gone bool, err error) {
	return postWatchMessage(ctx, watchClient(at), m)
}

// writeWatchChat writes into one chat, as sendWatchMessage does to a browser.
func writeWatchChat(ctx context.Context, token string, m control.WatchChatMessage, at []netip.Addr) (gone bool, err error) {
	return postWatchChat(ctx, watchClient(at), token, m)
}

func postWatchChat(ctx context.Context, client *http.Client, token string, m control.WatchChatMessage) (gone bool, err error) {
	body, err := json.Marshal(map[string]any{"chat_id": m.Chat, "text": m.Text, "protect_content": true})
	if err != nil {
		return true, err
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, "https://"+telegramHost+"/bot"+token+"/sendMessage", bytes.NewReader(body))
	if err != nil {
		return true, errors.New("not the token of a bot") // the error itself would name it
	}
	request.Header.Set("Content-Type", "application/json")
	return postWatch(client, request)
}

func postWatchMessage(ctx context.Context, client *http.Client, m control.WatchMessage) (gone bool, err error) {
	body, err := base64.RawURLEncoding.DecodeString(m.Body)
	if err != nil {
		return true, err
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, m.Address, bytes.NewReader(body))
	if err != nil {
		return true, errors.New("not the address of a push service")
	}
	request.Header.Set("Authorization", "vapid t="+m.Token+", k="+m.Key)
	request.Header.Set("Content-Encoding", "aes128gcm")
	request.Header.Set("Content-Type", "application/octet-stream")
	request.Header.Set("TTL", strconv.Itoa(m.TTL))
	request.Header.Set("Topic", m.Topic)
	request.Header.Set("Urgency", "high")
	return postWatch(client, request)
}

// postWatch never names the address in an error: it is the browser's own, or holds the token of the bot.
func postWatch(client *http.Client, request *http.Request) (gone bool, err error) {
	response, err := client.Do(request)
	if err != nil {
		var of *url.Error
		if errors.As(err, &of) {
			err = of.Err
		}
		return false, err
	}
	defer func() { _ = response.Body.Close() }()
	_, _ = io.CopyN(io.Discard, response.Body, 512)
	if response.StatusCode/100 == 2 {
		return false, nil
	}
	// Refused for what it is. Anything else can pass.
	gone = response.StatusCode/100 != 5 && response.StatusCode != http.StatusTooManyRequests
	return gone, fmt.Errorf("status %d", response.StatusCode)
}
