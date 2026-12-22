package meshnode

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"testing"
	"time"

	"golang.org/x/crypto/curve25519"
	"golang.org/x/crypto/hkdf"

	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/crypto"
)

// rotationServer is a control plane that knows one node. It checks proofs as the console does.
type rotationServer struct {
	*httptest.Server
	t  *testing.T
	cp *crypto.Keypair

	mu         sync.Mutex
	key        string   // the key in force
	retired    []string // the keys it gave up
	ask        bool     // ask for a new key at the next heartbeat
	loseAnswer bool     // accept the rotation and drop the connection instead of answering
	refuse     bool     // answer 500 to rotations, before doing anything
	registered []string // every key that registered, in order
	preauth    []string // the pre-auth key each registration carried
	offered    []string // every new key a rotation offered
	beats      int
}

func newRotationServer(t *testing.T, key string) *rotationServer {
	cp, err := crypto.GenerateKeypair()
	if err != nil {
		t.Fatal(err)
	}
	s := &rotationServer{t: t, cp: cp, key: key}
	s.Server = httptest.NewServer(http.HandlerFunc(s.serve))
	t.Cleanup(s.Close)
	return s
}

func (s *rotationServer) proves(keyHex, nonce, proof, role string) bool {
	pub, _ := hex.DecodeString(keyHex)
	shared, err := curve25519.X25519(s.cp.PrivateKey[:], pub)
	if err != nil {
		return false
	}
	derived := make([]byte, 32)
	_, _ = io.ReadFull(hkdf.New(sha256.New, shared, nil, []byte("neronet/v4/register")), derived)
	mac := hmac.New(sha256.New, derived)
	n, _ := hex.DecodeString(nonce)
	mac.Write(n)
	mac.Write(pub)
	mac.Write([]byte(role))
	return hex.EncodeToString(mac.Sum(nil)) == proof
}

func (s *rotationServer) serve(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	refuse := func(status int, code string) {
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(map[string]string{"error": code, "code": code})
	}
	credential := "Bearer nnt1_" + s.key
	switch r.URL.Path {
	case "/v4/control/challenge":
		_ = json.NewEncoder(w).Encode(control.ChallengeResponse{Nonce: hex.EncodeToString(make([]byte, 32)), ControlPlanePubHex: hex.EncodeToString(s.cp.PublicKey[:])})
	case "/v4/control/register":
		var req control.RegisterRequest
		_ = json.NewDecoder(r.Body).Decode(&req)
		if !s.proves(req.PublicKeyHex, req.Nonce, req.Proof, req.Role) {
			refuse(401, "invalid_proof")
			return
		}
		if slices.Contains(s.retired, req.PublicKeyHex) {
			refuse(403, "key_rotated")
			return
		}
		if req.PublicKeyHex != s.key {
			refuse(401, "unknown")
			return
		}
		if !slices.Contains(req.Capability.Capabilities, control.RotationCapability) {
			s.t.Error("the node did not announce that it can replace its key")
		}
		s.registered = append(s.registered, req.PublicKeyHex)
		s.preauth = append(s.preauth, req.PreAuthKey)
		_ = json.NewEncoder(w).Encode(control.RegisterResponse{AssignedNodeID: "pk_same", OverlayIPv4: "100.64.0.2", OverlayIPv6: "fd7a:115c:a1e0::2", Credential: "nnt1_" + s.key})
	case "/v4/control/heartbeat":
		if r.Header.Get("Authorization") != credential {
			refuse(401, "unauthorized")
			return
		}
		s.beats++
		_ = json.NewEncoder(w).Encode(control.HeartbeatResponse{Acknowledged: true, RotateKey: s.ask})
	case "/v4/control/rotate-key":
		var req control.RotateKeyRequest
		_ = json.NewDecoder(r.Body).Decode(&req)
		s.offered = append(s.offered, req.NewPublicKeyHex)
		if s.refuse {
			refuse(500, "unavailable")
			return
		}
		if r.Header.Get("Authorization") != credential ||
			!s.proves(s.key, req.Nonce, req.OldProof, "rotate:"+req.NewPublicKeyHex) ||
			!s.proves(req.NewPublicKeyHex, req.Nonce, req.NewProof, "rotate:"+s.key) {
			refuse(401, "invalid_proof")
			return
		}
		s.retired = append(s.retired, s.key)
		s.key, s.ask = req.NewPublicKeyHex, false
		if s.loseAnswer {
			s.loseAnswer = false
			panic(http.ErrAbortHandler)
		}
		_ = json.NewEncoder(w).Encode(control.RotateKeyResponse{Rotated: true, NodeID: req.NodeID})
	default:
		w.WriteHeader(404)
	}
}

func (s *rotationServer) state(read func()) {
	s.mu.Lock()
	defer s.mu.Unlock()
	read()
}

// runNode runs the node as the binary does, against s until its key is settled.
func runNode(t *testing.T, s *rotationServer, path string) {
	t.Helper()
	stop, done := make(chan os.Signal), make(chan error, 1)
	go func() {
		done <- runUntil(stop, Params{ControlURL: s.URL, IdentityPath: path, DataplaneMode: "off", EnrolmentKey: "spent-once", beatEvery: 20 * time.Millisecond})
	}()
	deadline := time.Now().Add(15 * time.Second)
	for {
		var ready bool
		s.state(func() {
			ready = len(s.registered) > 0 && s.registered[len(s.registered)-1] == s.key && !s.ask && s.beats > 0
		})
		if ready || time.Now().After(deadline) {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	close(stop)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

func newIdentity(t *testing.T) (path, keyHex string) {
	t.Helper()
	path = filepath.Join(t.TempDir(), "node_identity.key")
	kp, err := loadOrCreateIdentity(path)
	if err != nil {
		t.Fatal(err)
	}
	return path, hex.EncodeToString(kp.PublicKey[:])
}

func storedKey(t *testing.T, path string) string {
	t.Helper()
	kp, err := readIdentity(path)
	if err != nil {
		t.Fatal(err)
	}
	return hex.EncodeToString(kp.PublicKey[:])
}

func TestRotationReplacesTheKeyAndTheNodeRunsWithIt(t *testing.T) {
	for _, lost := range []bool{false, true} {
		path, old := newIdentity(t)
		s := newRotationServer(t, old)
		s.ask, s.loseAnswer = true, lost
		runNode(t, s, path)

		if s.key == old || len(s.offered) != 1 {
			t.Fatalf("answer lost %v: %d keys were offered and the key in force is new: %v; want one rotation", lost, len(s.offered), s.key != old)
		}
		if got := storedKey(t, path); got != s.key {
			t.Fatalf("answer lost %v: the node stores %s, the control plane knows %s: locked out", lost, got, s.key)
		}
		if _, err := os.Stat(path + nextIdentitySuffix); !os.IsNotExist(err) {
			t.Fatalf("answer lost %v: the new key was left beside the identity", lost)
		}
		if s.registered[len(s.registered)-1] != s.key {
			t.Fatalf("answer lost %v: the node never registered with the new key", lost)
		}
		if got := s.preauth[len(s.preauth)-1]; got != "" {
			t.Fatalf("answer lost %v: the node sent its spent pre-auth key again", lost)
		}
	}
}

// The node stopped after the control plane accepted the new key and before it was in place.
func TestANodeStoppedInTheMiddleOfARotationStartsWithTheNewKey(t *testing.T) {
	path, old := newIdentity(t)
	next, err := loadOrCreateIdentity(path + nextIdentitySuffix)
	if err != nil {
		t.Fatal(err)
	}
	s := newRotationServer(t, hex.EncodeToString(next.PublicKey[:]))
	s.retired = []string{old}
	runNode(t, s, path)
	if got := storedKey(t, path); got != s.key {
		t.Fatalf("the node stores %s, the control plane knows %s", got, s.key)
	}
}

// A second attempt must offer the key of the first: the first may have been accepted.
func TestAFailedRotationKeepsBothKeysAndOffersTheSameOne(t *testing.T) {
	path, old := newIdentity(t)
	s := newRotationServer(t, old)
	r := &identityRotator{path: path, replaced: func() { t.Error("the key was reported replaced") }}
	client := control.NewClient(s.URL)
	current, _ := readIdentity(path)
	s.refuse = true
	for range 2 {
		if err := r.rotate(t.Context(), client, "pk_same", current); err == nil {
			t.Fatal("a refused rotation reported success")
		}
	}
	if storedKey(t, path) != old {
		t.Fatal("a refused rotation changed the identity")
	}
	if len(s.offered) != 2 || s.offered[0] != s.offered[1] {
		t.Fatalf("the two attempts offered %v", s.offered)
	}
}

// An old copy of the identity, on a machine that never had the new key, must not destroy what it has or loop.
func TestAnOldCopyOfTheIdentityIsNotRecovered(t *testing.T) {
	path, old := newIdentity(t)
	r := &identityRotator{path: path, replaced: func() { t.Error("the key was reported replaced") }}
	if r.recover(&wrapped{control.ErrKeyRotated}) || r.recover(nil) || (*identityRotator)(nil).recover(control.ErrKeyRotated) {
		t.Fatal("recovered without a new key")
	}
	if storedKey(t, path) != old {
		t.Fatal("the identity changed")
	}
}

type wrapped struct{ error }

func (w *wrapped) Unwrap() error { return w.error }

func TestANodeThatDoesNotOwnItsKeyFileDoesNotAnnounceRotation(t *testing.T) {
	if got := withRotation(control.CapabilityDesc{}, nil).Capabilities; len(got) != 0 {
		t.Fatalf("announced %v", got)
	}
	if err := (*identityRotator)(nil).rotate(t.Context(), nil, "", nil); err == nil {
		t.Fatal("rotated without a file")
	}
}
