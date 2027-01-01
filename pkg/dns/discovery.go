package dns

import (
	"slices"
	"strings"

	"golang.org/x/net/dns/dnsmessage"
)

// Printers that phones find by themselves (ADR 0110): a phone asks the resolver of its network for the printers under the
// network's ending (DNS-SD, RFC 6763), as it asks everybody at home. Each asker hears only of those it may open. To
// somebody who may open none, the names are as unknown as any other.

const (
	printers        = "_ipp._tcp"
	airPrinters     = "_universal._sub._ipp._tcp" // what an iPhone asks for
	kindsOfServices = "_services._dns-sd._udp"
	browseHere      = "b._dns-sd._udp"
	browseByDefault = "lb._dns-sd._udp"
)

// SetPrinters hands over what is known of the printer behind a TCP port of this computer: the texts of its DNS record, or
// nil. It is asked for each question. Call it before the first one.
func (s *Server) SetPrinters(of func(port uint16) []string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.printers = of
}

// discover answers a question of somebody who looks for printers. ok is false for everything else, and when there is none
// that the asker may open.
func (s *Server) discover(question dnsmessage.Question, qName string, visible Visible) (answers []dnsmessage.Resource, ok bool) {
	s.mu.RLock()
	of, domains := s.printers, s.searchDomains
	s.mu.RUnlock()
	if of == nil || !strings.HasPrefix(qName, "_") && !strings.Contains(qName, "._") {
		return nil, false
	}
	for _, domain := range domains {
		what, here := strings.CutSuffix(qName, "."+domain)
		if !here {
			continue
		}
		add := func(body dnsmessage.ResourceBody, kind dnsmessage.Type) {
			if question.Type != kind && question.Type != dnsmessage.TypeALL {
				return
			}
			answers = append(answers, dnsmessage.Resource{
				Header: dnsmessage.ResourceHeader{Name: question.Name, Type: kind, Class: dnsmessage.ClassINET, TTL: DefaultTTL},
				Body:   body,
			})
		}
		leadsTo := func(name string) {
			if n, err := dnsmessage.NewName(name + "." + domain + "."); err == nil {
				add(&dnsmessage.PTRResource{PTR: n}, dnsmessage.TypePTR)
			}
		}
		label, one := strings.CutSuffix(what, "."+printers)
		one = one && !strings.Contains(label, ".")
		for _, name := range s.printerNames() {
			if one && name != label {
				continue
			}
			entry, found := s.lookupName(name + "." + domain)
			if !found || entry.door == nil {
				continue
			}
			s.mu.RLock()
			mine := s.selfAddrs[entry.device] && entry.door.Protocol == "TCP"
			s.mu.RUnlock()
			if !mine || s.visibleEntry(entry, visible) == nil {
				continue
			}
			txt := of(entry.door.Port)
			if len(txt) == 0 {
				continue
			}
			switch {
			case one:
				if target, err := dnsmessage.NewName(name + "." + domain + "."); err == nil {
					add(&dnsmessage.SRVResource{Port: entry.port, Target: target}, dnsmessage.TypeSRV)
					add(&dnsmessage.TXTResource{TXT: txt}, dnsmessage.TypeTXT)
				}
				return answers, true
			case what == printers, what == airPrinters:
				leadsTo(name + "." + printers)
				ok = true
			case what == kindsOfServices:
				leadsTo(printers)
				return answers, true
			case what == browseHere, what == browseByDefault:
				if n, err := dnsmessage.NewName(domain + "."); err == nil {
					add(&dnsmessage.PTRResource{PTR: n}, dnsmessage.TypePTR)
				}
				return answers, true
			}
		}
		return answers, ok
	}
	return nil, false
}

// printerNames are the names of the services that may be one, in order.
func (s *Server) printerNames() []string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return slices.Clone(s.services)
}
