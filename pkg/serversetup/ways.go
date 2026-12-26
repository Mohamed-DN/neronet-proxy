package serversetup

import (
	"context"
	"errors"
	"slices"
	"strconv"
	"time"

	"golang.org/x/mod/semver"
)

const (
	// exitSetting lets devices leave to the Internet through this computer (ADR 0032).
	exitSetting = "NERONET_GATEWAY_EXIT"
	// awgSetting is the port of AmneziaWG (ADR 0036), and awgPort the one the guide takes.
	awgSetting = "NERONET_AWG_PORT"
	awgPort    = 51821
)

// Way is how many devices were made for a way in, and when one last came in through it.
type Way struct {
	Devices int        `json:"devices"`
	Last    *time.Time `json:"last"`
}

// Ways are the ways in for networks that block VPNs, by the console's names for them.
type Ways map[string]Way

// WaysState is what the guide shows of the ways in and out.
type WaysState struct {
	Exit   bool `json:"exit"`
	Strict bool `json:"strict"`
	// Port is the one for the router to forward, once Strict is on.
	Port int `json:"port"`
	// Can says whether there is anything to switch on: a server that is only for the home opens nothing.
	Can bool `json:"can"`
	// Signed says whether the gateway obeys the owner's signed list.
	Signed bool `json:"signed"`
}

// Ways reads what is on.
func (i *Installer) Ways() WaysState {
	env, _ := readEnv(i.Dir)
	port, err := strconv.Atoi(env[awgSetting])
	if err != nil {
		port = awgPort
	}
	state := WaysState{Exit: env[exitSetting] == "true", Port: port}
	if rec := i.Status().Record; rec != nil {
		state.Strict = rec.strict()
		state.Can = rec.Reach != Home
		state.Signed = rec.Signed
	}
	return state
}

func (s Settings) strict() bool {
	return s.Strict || !slices.ContainsFunc(strictFiles, func(name string) bool { return !slices.Contains(s.Kept, name) })
}

// Used asks the server who has come in through the ways for strict networks. Nothing else can say that they work: this
// computer cannot see itself from such a network.
func (i *Installer) Used(ctx context.Context) (Ways, error) {
	rec := i.Status().Record
	if rec == nil || !rec.Ready {
		return nil, &Problem{Code: "no_server"}
	}
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute) // the script asks its database for 90 seconds
	defer cancel()
	answer, err := i.firstSetup(ctx, rec.Settings, map[string]any{"ways": true})
	if err != nil {
		return nil, err
	}
	return answer.Ways, nil
}

func (i *Installer) changeable() (Settings, error) {
	rec := i.Status().Record
	switch {
	case rec == nil || !rec.Ready:
		return Settings{}, &Problem{Code: "no_server"}
	case semver.Compare(i.Version, rec.Version) > 0:
		return Settings{}, &Problem{Code: "update_first"} // the files of an older server do not hand the setting on
	}
	return rec.Settings, nil
}

// SetExit lets devices leave to the Internet through this computer, or no longer. Who does is chosen in the site.
func (i *Installer) SetExit(ctx context.Context, on bool) error {
	s, err := i.changeable()
	if err != nil {
		return err
	}
	return i.run(ctx, "exit", func(ctx context.Context) error {
		i.step("start")
		ctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
		defer cancel()
		value := ""
		if on {
			value = "true"
		}
		if err := writeEnv(i.Dir, s, map[string]string{exitSetting: value}); err != nil {
			return err
		}
		if err := writeCompose(i.Dir, s, i.Images); err != nil {
			return err
		}
		if err := i.gateway(ctx, s); err != nil {
			return err
		}
		for {
			id, log, err := i.gatewayID(ctx, s)
			if err != nil {
				return err
			}
			if id != "" {
				answer, err := i.firstSetup(ctx, s, map[string]any{"exit": map[string]any{"node_id": id, "on": on}})
				if err != nil {
					return err
				}
				if answer.Exit == "set" {
					return nil
				}
			}
			select {
			case <-ctx.Done():
				return &failure{err: errNoAnswer, output: log}
			case <-time.After(i.wait):
			}
		}
	})
}

// SetStrict opens the ways in for networks that block VPNs, or closes them.
func (i *Installer) SetStrict(ctx context.Context, on bool) error {
	s, err := i.changeable()
	if err != nil {
		return err
	}
	if on && s.Reach == Home {
		return &Problem{Code: "bad_choice"}
	}
	return i.run(ctx, "strict", func(ctx context.Context) error {
		was := s
		s.Strict = on
		if !on {
			s.Kept = slices.DeleteFunc(slices.Clone(s.Kept), func(name string) bool { return slices.Contains(strictFiles, name) })
		}
		if err := writeEnv(i.Dir, s, map[string]string{awgSetting: strconv.Itoa(i.Ways().Port)}); err != nil {
			return err
		}
		if on {
			if err := i.rewrite(s); err != nil {
				return err
			}
			if err := i.download(ctx, s); err != nil {
				return errors.Join(err, i.rewrite(was))
			}
		} else {
			i.step("start")
			if _, err := i.compose(ctx, was, "rm", "--stop", "--force", "wstunnel"); err != nil {
				return err
			}
			if err := i.rewrite(s); err != nil {
				return err
			}
		}
		// When the start fails the ways stay on: a port that is taken is put right and tried again, or they are closed.
		if err := i.start(ctx, s); err != nil {
			return err
		}
		_, err := i.firstSetup(ctx, s, map[string]any{"strict": on})
		return err
	})
}
