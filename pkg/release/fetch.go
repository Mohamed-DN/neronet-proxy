package release

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"golang.org/x/mod/semver"

	"github.com/sovereign/proxy/v4/pkg/sigbundle"
)

// DownloadPage is where NeroNet's releases are.
const DownloadPage = "https://github.com/Mohamed-DN/neronet-proxy/releases"

var (
	// ErrNoRelease means that there is no signed release to look at.
	ErrNoRelease = errors.New("no signed release was found")
	// ErrNoConnection means that the download page could not be reached, or that the download broke off.
	ErrNoConnection = errors.New("the download page cannot be reached")
	// ErrNotNewer means that the newest release is not newer than what is installed.
	ErrNotNewer = errors.New("no newer version")
	// ErrTooLarge means that the file is larger than the caller allows.
	ErrTooLarge = errors.New("the file is larger than expected")
	// ErrNoFile means that the release has no file for this system.
	ErrNoFile = errors.New("the release has no file for this system")
)

const (
	maxManifest = 4 << 20
	// stall ends a download that stands still. There is no limit on the whole: a slow line is not a failure.
	stall = 60 * time.Second
)

// Source is where releases come from and what is trusted. The zero value is the real one.
type Source struct {
	Page    string // default DownloadPage; https only
	Client  *http.Client
	Trusted []sigbundle.Signer // default TrustedSigners

	stall time.Duration
}

// Newer returns the newest release for everybody if it is newer than installed. An update is offered on its word
// alone, so ErrNotNewer covers the same version, any older one, and one for trying out when the installed one is not. It cannot tell that someone hides a newer release.
func (s Source) Newer(ctx context.Context, installed string) (*Manifest, error) {
	if !semver.IsValid(installed) {
		return nil, fmt.Errorf("the version %q is not of the form v1.2.3", installed)
	}
	trusted := s.Trusted
	if trusted == nil {
		var err error
		if trusted, err = TrustedSigners(); err != nil {
			return nil, err
		}
	}
	if len(trusted) == 0 {
		return nil, ErrNoReleaseKey
	}
	body, done, err := s.get(ctx, "latest", "download", ManifestName)
	if err != nil {
		return nil, err
	}
	defer done()
	data, err := io.ReadAll(io.LimitReader(body, maxManifest+1))
	if err != nil {
		return nil, noConnection(ctx, err)
	}
	if len(data) > maxManifest {
		return nil, ErrTooLarge
	}
	m, err := Open(data, trusted)
	if err != nil {
		return nil, err
	}
	if m.CanReplace(installed) != nil || semver.Compare(m.Version, installed) == 0 {
		return nil, fmt.Errorf("%w: %s is installed, the newest release is %s", ErrNotNewer, installed, m.Version)
	}
	return m, nil
}

// Download is what to fetch from a release.
type Download struct {
	// Name is the file's name in the release, where {version} stands for 4.1.0.
	Name string
	// Dir is an existing directory. Whoever can write there can exchange the file after it was checked, so a service
	// that installs with more rights than the user gives one that only it can write to.
	Dir string
	// MaxBytes refuses a larger file before anything is downloaded.
	MaxBytes int64
	// Progress, when given, is told how much has arrived.
	Progress func(done, total int64)
}

// Fetch downloads one file of a release Newer returned and gives its path. A file is there under its name only when
// it is, byte for byte, the one the owner signed.
func (s Source) Fetch(ctx context.Context, m *Manifest, d Download) (string, error) {
	name := strings.ReplaceAll(d.Name, "{version}", strings.TrimPrefix(m.Version, "v"))
	var want *File
	for i := range m.Files {
		if m.Files[i].Name == name {
			want = &m.Files[i]
		}
	}
	if want == nil {
		return "", fmt.Errorf("%w: %s in %s", ErrNoFile, name, m.Version)
	}
	if want.Size > d.MaxBytes {
		return "", fmt.Errorf("%w: %s has %d bytes", ErrTooLarge, name, want.Size)
	}
	body, done, err := s.get(ctx, "download", m.Version, name)
	if err != nil {
		return "", err
	}
	defer done()

	f, err := os.CreateTemp(d.Dir, ".neronet-*.part")
	if err != nil {
		return "", err
	}
	kept := false
	defer func() {
		_ = f.Close()
		if !kept {
			_ = os.Remove(f.Name())
		}
	}()
	h := sha256.New()
	buf := make([]byte, 128<<10)
	var got int64
	for {
		n, readErr := body.Read(buf)
		if got += int64(n); got > want.Size {
			return "", fmt.Errorf("%w: %s", ErrFile, name)
		}
		h.Write(buf[:n])
		if _, err := f.Write(buf[:n]); err != nil {
			return "", err
		}
		if d.Progress != nil && n > 0 {
			d.Progress(got, want.Size)
		}
		if errors.Is(readErr, io.EOF) {
			break
		}
		if readErr != nil {
			return "", noConnection(ctx, readErr)
		}
	}
	if got != want.Size || hex.EncodeToString(h.Sum(nil)) != want.SHA256 {
		return "", fmt.Errorf("%w: %s", ErrFile, name)
	}
	if err := errors.Join(f.Sync(), f.Close()); err != nil {
		return "", err
	}
	path := filepath.Join(d.Dir, name)
	if err := os.Rename(f.Name(), path); err != nil {
		return "", err
	}
	kept = true
	return path, nil
}

// get opens a file of the download page. The body fails when nothing arrives for a while; done ends it.
func (s Source) get(ctx context.Context, path ...string) (io.Reader, func(), error) {
	page := s.Page
	if page == "" {
		page = DownloadPage
	}
	if !strings.HasPrefix(page, "https://") {
		return nil, nil, errors.New("releases are fetched over https only")
	}
	address, err := url.JoinPath(page, path...)
	if err != nil {
		return nil, nil, err
	}
	limit := s.stall
	if limit == 0 {
		limit = stall
	}
	caller := ctx
	ctx, cancel := context.WithCancel(ctx)
	timer := time.AfterFunc(limit, cancel)
	done := func() { timer.Stop(); cancel() }
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, address, nil)
	if err != nil {
		done()
		return nil, nil, err
	}
	client := http.Client{}
	if s.Client != nil {
		client = *s.Client
	}
	client.CheckRedirect = func(next *http.Request, via []*http.Request) error {
		if next.URL.Scheme != "https" || len(via) > 5 {
			return errors.New("the download page leads somewhere else than https")
		}
		return nil
	}
	resp, err := client.Do(req)
	if err != nil {
		done()
		return nil, nil, noConnection(caller, err)
	}
	end := func() { done(); _ = resp.Body.Close() }
	switch resp.StatusCode {
	case http.StatusOK:
		return &watched{r: resp.Body, timer: timer, limit: limit}, end, nil
	case http.StatusNotFound:
		end()
		return nil, nil, ErrNoRelease
	}
	end()
	return nil, nil, fmt.Errorf("%w: it answered %d", ErrNoConnection, resp.StatusCode)
}

// noConnection keeps a cancellation by the caller apart from a line that failed.
func noConnection(ctx context.Context, err error) error {
	if errors.Is(ctx.Err(), context.Canceled) && errors.Is(err, context.Canceled) {
		return err
	}
	return fmt.Errorf("%w: %w", ErrNoConnection, err)
}

type watched struct {
	r     io.Reader
	timer *time.Timer
	limit time.Duration
}

func (w *watched) Read(p []byte) (int, error) {
	n, err := w.r.Read(p)
	if n > 0 {
		w.timer.Reset(w.limit)
	}
	return n, err
}
