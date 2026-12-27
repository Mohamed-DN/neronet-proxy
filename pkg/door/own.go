package door

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/sovereign/proxy/v4/internal/durable"
)

// Request is what the door asks a certificate with. The key itself stays with the door: this is its public half, and a
// signature that proves the door has the other one (ADR 0066).
type Request struct {
	// PublicKey is a P-256 key as SubjectPublicKeyInfo. Signature is over the certification request (PKCS #10) with an empty
	// subject and Name as its only name, which whoever orders the certificate writes again from these two.
	PublicKey []byte `json:"public_key"`
	Signature []byte `json:"signature"`
	Name      string `json:"name"`
	// InUse is the SHA-256 of the certificate the door uses now, in hexadecimal. Empty without one.
	InUse string `json:"in_use,omitempty"`
}

// Offer is what the node writes for the door: the name to have a certificate for, and the newest certificate there is. A
// certificate is public, and the door uses none that is not for a key of its own.
type Offer struct {
	Name  string `json:"name"`
	Chain string `json:"chain,omitempty"`
}

// OffersFile is the Offer, beside the list of pages.
const OffersFile = "certificate.json"

// The door's own directory. inUse holds a key and its chain together, so that they change together. next is the key of
// the certificate to come.
const (
	inUse = "in-use.pem"
	next  = "next.pem"
)

// chainLimit is what the control plane may send, too.
const chainLimit = 1 << 16

// ownCertificate is a certificate whose key the door made itself and shows to nobody.
type ownCertificate struct {
	dir, offers string
	seen        []byte
	now         *tls.Certificate
	next        *ecdsa.PrivateKey
	asked       *Request // with next
}

// load reads what a door before this one kept.
func (o *ownCertificate) load() (*tls.Certificate, error) {
	raw, err := read(filepath.Join(o.dir, inUse))
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	pair, err := tls.X509KeyPair(raw, raw)
	if err != nil {
		return nil, fmt.Errorf("the certificate kept in %s: %w", o.dir, err)
	}
	// Its key and its first certificate are good. If one of the others is not, the chain offered takes their place.
	if whole(&pair) != nil {
		pair.Certificate = pair.Certificate[:1]
	}
	return &pair, nil
}

// whole looks at the certificates after the first, of which tls reads nothing: each has to have signed the one before it.
func whole(pair *tls.Certificate) error {
	below := pair.Leaf
	for _, raw := range pair.Certificate[1:] {
		above, err := x509.ParseCertificate(raw)
		if err != nil {
			return err
		}
		if err := below.CheckSignatureFrom(above); err != nil {
			return err
		}
		below = above
	}
	return nil
}

// step looks at the offer. It answers with a certificate to use from now on, if there is a new one, and with the request
// for the next, if somebody can get it.
func (o *ownCertificate) step() (*tls.Certificate, *Request, error) {
	raw, err := read(o.offers)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil, nil
	}
	if err != nil {
		return nil, nil, err
	}
	var offer Offer
	if err := json.Unmarshal(raw, &offer); err != nil {
		return nil, nil, fmt.Errorf("offer %s: %w", o.offers, err)
	}
	if offer.Name == "" {
		return nil, nil, nil
	}
	if under, ok := strings.CutPrefix(offer.Name, "*."); !ok || !nameShape.MatchString(under) || len(offer.Name) > 253 {
		return nil, nil, fmt.Errorf("offer %s: %q is no name for the certificate of a door", o.offers, offer.Name)
	}
	if o.next == nil {
		if o.next, err = o.nextKey(); err != nil {
			return nil, nil, err
		}
	}
	var fresh *tls.Certificate
	var refused error
	if offer.Chain != "" && !bytes.Equal(raw, o.seen) {
		if fresh, refused = o.take(offer); refused == nil {
			o.seen = raw
		}
	}
	if o.next == nil {
		// The new certificate is in use, and the key after it could not be kept: the next look makes one.
		return fresh, nil, refused
	}
	if o.asked == nil || o.asked.Name != offer.Name {
		if o.asked, err = newRequest(o.next, offer.Name); err != nil {
			return fresh, nil, err
		}
	}
	request := *o.asked
	if o.now != nil {
		sum := sha256.Sum256(o.now.Leaf.Raw)
		request.InUse = hex.EncodeToString(sum[:])
	}
	return fresh, &request, refused
}

// take puts an offered certificate to use, unless it is the one in use. Its key is the next one, or the present one.
func (o *ownCertificate) take(offer Offer) (*tls.Certificate, error) {
	if len(offer.Chain) > chainLimit {
		return nil, errors.New("the certificate offered is too long")
	}
	chain := []byte(offer.Chain)
	// The certificate in use, and also with the same ones after it, or with fewer: those would mend nothing.
	again := false
	if o.now != nil {
		var offered [][]byte
		for block, rest := pem.Decode(chain); block != nil; block, rest = pem.Decode(rest) {
			offered = append(offered, block.Bytes)
		}
		again = len(offered) > 0 && bytes.Equal(offered[0], o.now.Leaf.Raw)
		if again && (len(offered) < len(o.now.Certificate) || slices.EqualFunc(offered, o.now.Certificate, bytes.Equal)) {
			return nil, nil
		}
	}
	key, err := pemOf(o.next)
	if err != nil {
		return nil, err
	}
	pair, err := tls.X509KeyPair(chain, key)
	renewed := err == nil
	if !renewed && o.now != nil {
		if key, err = pemOf(o.now.PrivateKey.(*ecdsa.PrivateKey)); err != nil {
			return nil, err
		}
		pair, err = tls.X509KeyPair(chain, key)
	}
	switch {
	case err != nil:
		return nil, fmt.Errorf("the certificate offered is not for a key of this door: %w", err)
	case whole(&pair) != nil:
		return nil, fmt.Errorf("the chain offered does not hold together: %w", whole(&pair))
	case !slices.Equal(pair.Leaf.DNSNames, []string{offer.Name}):
		return nil, fmt.Errorf("the certificate offered is for %v and not for %s", pair.Leaf.DNSNames, offer.Name)
	case time.Now().After(pair.Leaf.NotAfter):
		return nil, errors.New("the certificate offered is over")
	case time.Until(pair.Leaf.NotBefore) > time.Hour:
		return nil, errors.New("the certificate offered begins later")
	// By when they were made: one with a far end would keep all after it out.
	case o.now != nil && !again && slices.Equal(o.now.Leaf.DNSNames, pair.Leaf.DNSNames) && !pair.Leaf.NotBefore.After(o.now.Leaf.NotBefore):
		return nil, errors.New("the certificate offered is older than the one in use")
	}
	if err := o.keep(inUse, append(key, chain...)); err != nil {
		return nil, err
	}
	o.now = &pair
	if renewed {
		// The file is written over by the key after it, or read again as the present key, which harms nobody.
		o.next, o.asked = nil, nil
		if err := os.Remove(filepath.Join(o.dir, next)); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return &pair, err
		}
		if o.next, err = o.nextKey(); err != nil {
			return &pair, err
		}
	}
	return &pair, nil
}

func (o *ownCertificate) nextKey() (*ecdsa.PrivateKey, error) {
	raw, err := read(filepath.Join(o.dir, next))
	if err == nil {
		if block, _ := pem.Decode(raw); block != nil {
			if key, err := x509.ParsePKCS8PrivateKey(block.Bytes); err == nil {
				if key, ok := key.(*ecdsa.PrivateKey); ok && key.Curve == elliptic.P256() {
					return key, nil
				}
			}
		}
	} else if !errors.Is(err, fs.ErrNotExist) {
		return nil, err
	}
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, err
	}
	raw, err = pemOf(key)
	if err != nil {
		return nil, err
	}
	// A key that is not kept is another one after the next start: no certificate is asked for with it.
	if err := o.keep(next, raw); err != nil {
		return nil, err
	}
	return key, nil
}

func (o *ownCertificate) keep(name string, content []byte) error {
	return keepFile(o.dir, name, content)
}

// keepFile writes a file that nobody else reads, in one step.
func keepFile(dir, name string, content []byte) error {
	made, err := os.CreateTemp(dir, ".new") // 0600
	if err != nil {
		return err
	}
	defer func() { _ = os.Remove(made.Name()) }()
	_, err = made.Write(content)
	if err = errors.Join(err, made.Sync(), made.Close()); err != nil {
		return err
	}
	return durable.Rename(made.Name(), filepath.Join(dir, name))
}

func pemOf(key *ecdsa.PrivateKey) ([]byte, error) {
	der, err := x509.MarshalPKCS8PrivateKey(key)
	return pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der}), err
}

func newRequest(key *ecdsa.PrivateKey, name string) (*Request, error) {
	der, err := x509.CreateCertificateRequest(rand.Reader, &x509.CertificateRequest{DNSNames: []string{name}}, key)
	if err != nil {
		return nil, err
	}
	made, err := x509.ParseCertificateRequest(der)
	if err != nil {
		return nil, err
	}
	return &Request{PublicKey: made.RawSubjectPublicKeyInfo, Signature: made.Signature, Name: name}, nil
}
