package standin

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
)

// ShareSize is the size of each half of a box key. The judge has one half and the stand-in the other.
const ShareSize = 32

// Box is what home puts on a stand-in. Network and People are sealed.
type Box struct {
	Number         uint64   `json:"number"`
	MadeAt         int64    `json:"made_at"`
	Network        string   `json:"network"`
	People         string   `json:"people"`
	RelayKeys      []string `json:"relay_keys"`
	BackupDays     int      `json:"backup_days"`
	SurvivalNumber uint64   `json:"survival_number"`
	// The halves of the stand-in, in hexadecimal.
	ShareNetwork string `json:"share_network"`
	SharePeople  string `json:"share_people"`
}

func (b *Box) Check() error {
	if b.Number == 0 || b.MadeAt <= 0 || b.Network == "" || b.People == "" {
		return errors.New("a box without a number, a time or its two parts")
	}
	for _, share := range []string{b.ShareNetwork, b.SharePeople} {
		if _, err := lowerHex(share, ShareSize); err != nil {
			return fmt.Errorf("a share: %w", err)
		}
	}
	for _, key := range b.RelayKeys {
		if !isKey(key) {
			return errors.New("a relay key that is none")
		}
	}
	return nil
}

// BoxNode is one node in the network part.
type BoxNode struct {
	NodeID           string    `json:"node_id"`
	PublicKey        string    `json:"public_key"`
	CredentialSHA256 string    `json:"credential_sha256"`
	State            *Envelope `json:"state"`
	// Others are the keys this node knows besides its own and those of its peers: of devices behind a gateway.
	Others []string `json:"others,omitempty"`
}

// NetworkBox is what the network part holds.
type NetworkBox struct {
	Nodes []BoxNode `json:"nodes"`
}

// PeopleBox is what the people part holds.
type PeopleBox struct {
	Codes   []BoxCodes  `json:"codes"`
	People  []BoxPerson `json:"people"`
	Devices []BoxDevice `json:"devices"`
}

// BoxCodes are the hashes of the one-time codes of one person.
type BoxCodes struct {
	Person string   `json:"person"`
	SHA256 []string `json:"sha256"`
}

type BoxPerson struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	// Keys are those of devices that home does not show. They are closed with the person, and named nowhere.
	Keys []string `json:"keys,omitempty"`
}

type BoxDevice struct {
	PublicKey string `json:"public_key"`
	Name      string `json:"name"`
	// Person is nil for a device of nobody.
	Person *string `json:"person"`
}

func boxLabel(part Kind) (string, error) {
	if part != KindNetwork && part != KindPeople {
		return "", fmt.Errorf("a box has no part %q", part)
	}
	return "nero-box-v1|" + string(part), nil
}

// boxKey joins the two halves, in hexadecimal.
func boxKey(part Kind, shareJudge, shareStandIn string) ([]byte, error) {
	label, err := boxLabel(part)
	if err != nil {
		return nil, err
	}
	a, err := lowerHex(shareJudge, ShareSize)
	if err != nil {
		return nil, fmt.Errorf("the share of the judge: %w", err)
	}
	b, err := lowerHex(shareStandIn, ShareSize)
	if err != nil {
		return nil, fmt.Errorf("the share of the stand-in: %w", err)
	}
	joined := make([]byte, ShareSize)
	for i := range joined {
		joined[i] = a[i] ^ b[i]
	}
	return hkdf.Key(sha256.New, joined, nil, label, 32)
}

func boxCipher(part Kind, number uint64, shareJudge, shareStandIn string) (cipher.AEAD, []byte, error) {
	key, err := boxKey(part, shareJudge, shareStandIn)
	if err != nil {
		return nil, nil, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, nil, err
	}
	gcm, err := cipher.NewGCM(block)
	label, _ := boxLabel(part)
	return gcm, fmt.Appendf(nil, "%s|%d", label, number), err
}

// NewShare makes one half of a box key.
func NewShare() string {
	raw := make([]byte, ShareSize)
	_, _ = rand.Read(raw) // it never fails
	return hex.EncodeToString(raw)
}

// SealPart seals one part of the box with this number.
func SealPart(part Kind, number uint64, shareJudge, shareStandIn string, content any) (string, error) {
	raw, err := json.Marshal(content)
	if err != nil {
		return "", err
	}
	nonce := make([]byte, 12)
	_, _ = rand.Read(nonce)
	return sealPart(part, number, shareJudge, shareStandIn, raw, nonce)
}

func sealPart(part Kind, number uint64, shareJudge, shareStandIn string, raw, nonce []byte) (string, error) {
	gcm, label, err := boxCipher(part, number, shareJudge, shareStandIn)
	if err != nil {
		return "", err
	}
	return base64.StdEncoding.EncodeToString(gcm.Seal(nonce, nonce, raw, label)), nil
}

// OpenPart opens one part of the box with this number and reads it into content.
func OpenPart(part Kind, number uint64, shareJudge, shareStandIn, sealed string, content any) error {
	gcm, label, err := boxCipher(part, number, shareJudge, shareStandIn)
	if err != nil {
		return err
	}
	raw, err := base64.StdEncoding.Strict().DecodeString(sealed)
	if err != nil {
		return err
	}
	if len(raw) < gcm.NonceSize() {
		return errors.New("a sealed part that is too short")
	}
	plain, err := gcm.Open(nil, raw[:gcm.NonceSize()], raw[gcm.NonceSize():], label)
	if err != nil {
		return err
	}
	return json.Unmarshal(plain, content)
}
