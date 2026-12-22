package meshnode

import (
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/sovereign/proxy/v4/pkg/control"
)

func TestNewControlClientWithoutCA(t *testing.T) {
	c, err := newControlClient("http://127.0.0.1:8443", "", false)
	if err != nil || c == nil {
		t.Fatalf("no CA must give a plain client, got %v, %v", c, err)
	}
}

func TestNewControlClientRefusesAnUnreadableCA(t *testing.T) {
	missing := filepath.Join(t.TempDir(), "absent-ca.pem")
	if _, err := newControlClient("https://frontend:8443", missing, false); err == nil {
		t.Fatal("a CA file that does not exist must stop the node, not fall back to the system roots")
	}
}

func TestNewControlClientRefusesAFileWithNoCertificate(t *testing.T) {
	path := filepath.Join(t.TempDir(), "ca.pem")
	if err := os.WriteFile(path, []byte("hello"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := newControlClient("https://frontend:8443", path, false); err == nil {
		t.Fatal("a CA file without a certificate was accepted")
	}
}

func TestNewControlClientRefusesPlainHTTPToAnotherMachine(t *testing.T) {
	if _, err := newControlClient("http://10.0.0.5:8081", "", false); !errors.Is(err, control.ErrInsecureURL) {
		t.Fatalf("plain http to another machine was accepted: %v", err)
	}
	if c, err := newControlClient("http://10.0.0.5:8081", "", true); err != nil || c == nil {
		t.Fatalf("the explicit laboratory override was refused: %v", err)
	}
	if _, err := newControlClient("ftp://10.0.0.5", "", false); err == nil {
		t.Fatal("an address that is neither http nor https was accepted")
	}
}
