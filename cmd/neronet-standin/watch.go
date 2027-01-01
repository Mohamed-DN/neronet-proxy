package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/sovereign/proxy/v4/pkg/standin"
)

const watchEvery = time.Minute

var errCounter = errors.New("it had counted further than this program")

// watcher asks the judge once a minute. It is the only thing in this program that calls out.
type watcher struct {
	*server
	url     string
	client  *http.Client
	counter int64
	failing string // what was last said about it, so that the log has it once
}

func newWatcher(s *server, judge string, caFile string) (*watcher, error) {
	endpoint, err := judgeEndpoint(judge)
	if err != nil {
		return nil, err
	}
	roots, err := judgeRoots(caFile)
	if err != nil {
		return nil, err
	}
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.TLSClientConfig = roots
	transport.MaxIdleConns = 1
	return &watcher{server: s, url: endpoint, client: &http.Client{Transport: transport, Timeout: 15 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}}, nil
}

func judgeEndpoint(judge string) (string, error) {
	u, err := url.Parse(judge)
	if err != nil || u.Scheme != "https" || u.Host == "" || u.User != nil || u.RawQuery != "" || strings.Trim(u.Path, "/") != "" {
		return "", errors.New("the judge's address has to be https://name, without a path")
	}
	return "https://" + u.Host + "/v1/request", nil
}

func judgeRoots(caFile string) (*tls.Config, error) {
	cfg := &tls.Config{MinVersion: tls.VersionTLS12}
	if caFile == "" {
		return cfg, nil
	}
	pem, err := os.ReadFile(caFile)
	if err != nil {
		return nil, fmt.Errorf("reading the CA bundle: %w", err)
	}
	cfg.RootCAs = x509.NewCertPool()
	if !cfg.RootCAs.AppendCertsFromPEM(pem) {
		return nil, errors.New("the CA bundle holds no certificate")
	}
	return cfg, nil
}

// run asks until ctx ends, and ends a grant on time also when nobody answers.
func (w *watcher) run(ctx context.Context, every time.Duration) {
	ask, tidy := time.NewTicker(every), time.NewTicker(time.Second)
	defer ask.Stop()
	defer tidy.Stop()
	go func() {
		for {
			select {
			case <-ctx.Done():
				return
			case <-tidy.C:
				w.tidy()
			}
		}
	}()
	for {
		w.round(ctx)
		select {
		case <-ctx.Done():
			return
		case <-ask.C:
		}
	}
}

// round is one question, and a second one when the first ended the standing in: the judge waits for that.
func (w *watcher) round(ctx context.Context) {
	for range 2 {
		answer, err := w.ask(ctx)
		if errors.Is(err, errCounter) {
			answer, err = w.ask(ctx)
		}
		if ctx.Err() != nil {
			return
		}
		if err != nil {
			if w.failing != err.Error() {
				w.failing = err.Error()
				w.logf("the judge: %v", err)
			}
			return // what runs goes on until its grant is over
		}
		if w.failing != "" {
			w.failing = ""
			w.logf("the judge answers again")
		}
		if !w.take(answer) {
			return
		}
	}
}

func (w *watcher) ask(ctx context.Context) (out word, err error) {
	w.counter = max(w.counter+1, w.now().wall.UnixMilli())
	signed, err := standin.Sign(w.key, standin.TypeJudgeRequest, w.report(w.counter))
	if err != nil {
		return out, err
	}
	body, err := json.Marshal(signed)
	if err != nil {
		return out, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, w.url, bytes.NewReader(body))
	if err != nil {
		return out, err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := w.client.Do(req)
	if err != nil {
		return out, errors.New("does not answer")
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusConflict {
		var last struct {
			Counter int64 `json:"counter"`
		}
		if json.NewDecoder(io.LimitReader(resp.Body, 4<<10)).Decode(&last) == nil && last.Counter > w.counter {
			// The clock of this computer went back. The judge counts on from its own last number.
			w.counter = last.Counter
			return out, errCounter
		}
	}
	if resp.StatusCode == http.StatusUnauthorized {
		return out, errors.New("does not take our signature (HTTP 401)")
	}
	if resp.StatusCode != http.StatusOK {
		return out, fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 64<<10)).Decode(&out); err != nil {
		return word{}, errors.New("the answer cannot be read")
	}
	if out.Phase == "" {
		return word{}, errors.New("the answer names no phase")
	}
	return out, nil
}
