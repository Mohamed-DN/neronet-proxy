package clientcore

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"time"

	"github.com/sovereign/proxy/v4/pkg/keystore"
)

// Exit choice (ADR 0032 addendum). An app device is a direct client of a mesh exit: the console lists the
// exits this person may use, records the choice and gives the exit and the device each other in their
// netmaps; this file is the app side of that conversation. The choice is kept on the device as well, so
// that a tunnel that is up and loses sight of the console does not forget it: an app that chose an exit
// never falls back to the open network by itself.

// ExitInfo is one exit the person may use.
type ExitInfo struct {
	NodeID string `json:"node_id"`
	Name   string `json:"name"`
	Kind   string `json:"kind"`
	Online bool   `json:"online"`
}

// ExitList is the console answer: the exits, the one this device chose, and whether this device may
// reach its own local network while everything goes through the exit.
type ExitList struct {
	CanChoose bool       `json:"can_choose"`
	Exits     []ExitInfo `json:"exits"`
	Selected  *ExitInfo  `json:"selected"`
	AllowLAN  bool       `json:"allow_lan"`

	gone bool // Selected is the choice kept here, of an exit the console offers no more
}

// ExitChoice is a change to ask the console for. SetExit false leaves the exit alone (to change AllowLAN
// only); SetExit true with an empty NodeID clears it.
type ExitChoice struct {
	NodeID   string
	SetExit  bool
	AllowLAN *bool
}

// ExitConsole is what a Console that also knows exits offers. The HTTP console does.
type ExitConsole interface {
	Exits(ctx context.Context, accessToken string) (*ExitList, error)
	ChooseExit(ctx context.Context, accessToken string, c ExitChoice) (*ExitList, error)
}

// Exits asks the console for the exits and the choice of this device.
func (c *HTTPConsole) Exits(ctx context.Context, accessToken string) (*ExitList, error) {
	var out ExitList
	if err := c.do(ctx, http.MethodGet, "/api/app-auth/app/exits", accessToken, nil, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// ChooseExit tells the console what the person chose.
func (c *HTTPConsole) ChooseExit(ctx context.Context, accessToken string, ch ExitChoice) (*ExitList, error) {
	body := map[string]any{}
	if ch.SetExit {
		if ch.NodeID == "" {
			body["node_id"] = nil
		} else {
			body["node_id"] = ch.NodeID
		}
	}
	if ch.AllowLAN != nil {
		body["allow_lan"] = *ch.AllowLAN
	}
	var out ExitList
	if err := c.do(ctx, http.MethodPut, "/api/app-auth/app/exit", accessToken, body, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// storedExit is what is kept on the device.
type storedExit struct {
	NodeID   string `json:"node_id"`
	Name     string `json:"name"`
	AllowLAN bool   `json:"allow_lan"`
	Gone     bool   `json:"gone,omitempty"` // the console offered it no more when it was last asked
}

const aliasExit = "exit-choice"

func (c *Core) saveExit(st storedExit) {
	if st.NodeID == "" && !st.AllowLAN {
		_ = c.cfg.Store.DeleteKey(aliasExit)
		return
	}
	raw, _ := json.Marshal(st)
	_ = c.cfg.Store.StoreKey(aliasExit, raw)
}

func loadExit(ks keystore.KeyStore) (storedExit, bool) {
	raw, err := ks.LoadKey(aliasExit)
	if err != nil {
		return storedExit{}, false
	}
	var st storedExit
	if json.Unmarshal(raw, &st) != nil || (st.NodeID != "" && !nodeIDRe.MatchString(st.NodeID)) {
		return storedExit{}, false
	}
	return st, true
}

// applyExit puts the console answer in the state and keeps it on the device.
func (c *Core) applyExit(l *ExitList) {
	st := storedExit{AllowLAN: l.AllowLAN}
	if l.Selected != nil {
		st.NodeID, st.Name, st.Gone = l.Selected.NodeID, l.Selected.Name, l.gone
	}
	c.saveExit(st)
	c.hub.Update(func(s *State) {
		s.Exit, s.ExitNodeID, s.AllowLAN, s.ExitGone = st.Name, st.NodeID, st.AllowLAN, st.Gone
	})
	// A tunnel that is up follows at once, and without coming down.
	if sw, ok := c.cfg.Tunnel.(ExitSwitcher); ok && c.hub.Get().Phase == PhaseConnected {
		if err := sw.SetExit(context.Background(), st.NodeID, st.AllowLAN); err != nil {
			c.hub.Update(func(s *State) { s.Message = "the exit could not be applied: " + err.Error() })
		}
	}
	c.refreshTunnelFacts()
}

var errNoExitConsole = errors.New("this console does not offer exits")

func (c *Core) exitConsole() (ExitConsole, string, error) {
	ec, ok := c.cfg.Console.(ExitConsole)
	if !ok {
		return nil, "", errNoExitConsole
	}
	tok, err := c.loadToken()
	if err != nil {
		return nil, "", errors.New("not signed in")
	}
	return ec, tok.AccessToken, nil
}

// ListExits asks the console which exits this person may use.
func (c *Core) ListExits(ctx context.Context) (*ExitList, error) {
	ec, tok, err := c.exitConsole()
	if err != nil {
		return nil, err
	}
	l, err := ec.Exits(ctx, tok)
	if err != nil {
		return nil, err
	}
	if st := c.hub.Get(); st.ExitNodeID != "" && st.ExitGone != c.isLost(l) {
		st.ExitGone = !st.ExitGone
		c.saveExit(storedExit{NodeID: st.ExitNodeID, Name: st.Exit, AllowLAN: st.AllowLAN, Gone: st.ExitGone})
		c.hub.Update(func(s *State) { s.ExitGone = st.ExitGone })
	}
	return l, nil
}

// ChooseExit chooses the exit by name (or node id), or clears it with "". The console decides whether this
// person may; a refusal changes nothing here. Only an exit that is gone can always be cleared, also by who may not
// choose and with the console out of reach: the device would have no internet until sign-out. A console that offers
// no exits leaves the choice local.
func (c *Core) ChooseExit(ctx context.Context, name string) error {
	err := c.chooseExit(ctx, name)
	if err == nil || name != "" || !c.exitIsGone(ctx) {
		return err
	}
	c.applyExit(&ExitList{AllowLAN: c.hub.Get().AllowLAN})
	return nil
}

// exitIsGone asks the console whether it still offers the exit chosen here. Without an answer what was last known
// counts, or a tunnel that is up on a netmap without the exit.
func (c *Core) exitIsGone(ctx context.Context) bool {
	_, err := c.ListExits(ctx)
	st := c.hub.Get()
	return st.ExitNodeID != "" && (st.ExitGone || err != nil && st.Phase == PhaseConnected && c.tunnelExitStatus() == ExitWaiting)
}

func (c *Core) chooseExit(ctx context.Context, name string) error {
	ec, tok, err := c.exitConsole()
	if errors.Is(err, errNoExitConsole) {
		return c.SetExit(name)
	}
	if err != nil {
		return err
	}
	nodeID := ""
	if name != "" {
		l, err := ec.Exits(ctx, tok)
		if err != nil {
			return err
		}
		for _, e := range l.Exits {
			if e.Name == name || e.NodeID == name {
				nodeID = e.NodeID
			}
		}
		if nodeID == "" {
			return fmt.Errorf("no exit called %q is offered to you", name)
		}
	}
	l, err := ec.ChooseExit(ctx, tok, ExitChoice{NodeID: nodeID, SetExit: true})
	if err != nil {
		return err
	}
	c.applyExit(l)
	return nil
}

// SetAllowLAN says whether this device may reach its own local network while all its traffic goes
// through an exit. It takes effect at the next connect.
func (c *Core) SetAllowLAN(ctx context.Context, allow bool) error {
	ec, tok, err := c.exitConsole()
	if errors.Is(err, errNoExitConsole) {
		c.hub.Update(func(s *State) { s.AllowLAN = allow })
		return nil
	}
	if err != nil {
		return err
	}
	l, err := ec.ChooseExit(ctx, tok, ExitChoice{AllowLAN: &allow})
	if err != nil {
		return err
	}
	c.applyExit(c.withLostExit(l))
	return nil
}

// withLostExit keeps the exit chosen here where the console offers it no more, because it is gone or blocked there: the
// tunnel then waits for it, and nothing leaves the open way until the person chooses. An exit that is still offered and no
// longer the choice was taken back on purpose.
func (c *Core) withLostExit(l *ExitList) *ExitList {
	if !c.isLost(l) {
		return l
	}
	st := c.hub.Get()
	kept := *l
	kept.Selected, kept.gone = &ExitInfo{NodeID: st.ExitNodeID, Name: st.Exit}, true
	return &kept
}

// isLost says whether the exit chosen here is one that the console neither offers nor has as the choice.
func (c *Core) isLost(l *ExitList) bool {
	id := c.hub.Get().ExitNodeID
	return id != "" && l.Selected == nil && !slices.ContainsFunc(l.Exits, func(e ExitInfo) bool { return e.NodeID == id })
}

// syncExit follows the console before a connection: a person who lost the right to the exit, or an
// administrator who changed it, is obeyed. With the console out of reach the choice kept here stands.
func (c *Core) syncExit(ctx context.Context) {
	ec, tok, err := c.exitConsole()
	if err != nil {
		return
	}
	cctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	l, err := ec.Exits(cctx, tok)
	if err != nil {
		return
	}
	c.applyExit(c.withLostExit(l))
}
