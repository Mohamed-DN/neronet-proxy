package serversetup

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/sovereign/proxy/v4/internal/durable"
	"github.com/sovereign/proxy/v4/pkg/membership"
)

const ownerKeyFile = "owner-public.json" // as in docker-compose.gateway-signed.yml

// SetSigned makes the gateway refuse devices that the owner did not sign, or stops that. The public half of the owner's key
// comes from the owner: from the server it could be anybody's. The list has to be there first, signed with that key and up to
// date, or every phone would be shut out at once.
func (i *Installer) SetSigned(ctx context.Context, on bool, ownerKey string) error {
	s, err := i.changeable()
	if err != nil {
		return err
	}
	path := filepath.Join(i.Dir, ownerKeyFile)
	if on {
		if err := i.signedWith(ctx, s, path, ownerKey); err != nil {
			return err
		}
	}
	return i.run(ctx, "signed", func(ctx context.Context) error {
		i.step("start")
		ctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
		defer cancel()
		if on {
			if err := durable.Write(path, []byte(ownerKey), 0o644); err != nil {
				return err
			}
		}
		s.Signed = on
		if err := i.rewrite(s); err != nil {
			return err
		}
		return i.gateway(ctx, s)
	})
}

func (i *Installer) signedWith(ctx context.Context, s Settings, path, ownerKey string) error {
	trial := path + ".new"
	if err := durable.Write(trial, []byte(ownerKey), 0o644); err != nil {
		return err
	}
	defer func() { _ = os.Remove(trial) }()
	trusted, err := membership.LoadTrusted(trial)
	if err != nil {
		return errors.Join(&Problem{Code: "not_owner_key"}, err)
	}
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute) // the script asks its database for 90 seconds
	defer cancel()
	answer, err := i.firstSetup(ctx, s, map[string]any{"signed": true})
	if err != nil {
		return err
	}
	if answer.Signed.Bundle == "" {
		return &Problem{Code: "no_signed_list"}
	}
	if _, err := membership.Open([]byte(answer.Signed.Bundle), trusted); err != nil {
		return errors.Join(&Problem{Code: "signed_with_another"}, err)
	}
	if len(answer.Signed.Waiting) > 0 {
		return &Problem{Code: "sign_again", Detail: strings.Join(answer.Signed.Waiting, ", ")}
	}
	return nil
}
