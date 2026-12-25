package mobile

import (
	"context"
	"net"
	"testing"
	"time"

	"golang.org/x/net/dns/dnsmessage"
)

// The first server of a network is often a router that has gone silent. The second one must then be asked.
func TestTheSecondResolverAnswersWhenTheFirstIsSilent(t *testing.T) {
	silent, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer silent.Close()
	good, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer good.Close()
	go func() {
		buf := make([]byte, 1500)
		for {
			n, from, err := good.ReadFrom(buf)
			if err != nil {
				return
			}
			var m dnsmessage.Message
			if m.Unpack(buf[:n]) != nil {
				continue
			}
			m.Response, m.RecursionAvailable, m.Additionals = true, true, nil
			if m.Questions[0].Type == dnsmessage.TypeA {
				m.Answers = []dnsmessage.Resource{{
					Header: dnsmessage.ResourceHeader{Name: m.Questions[0].Name, Type: dnsmessage.TypeA, Class: dnsmessage.ClassINET, TTL: 60},
					Body:   &dnsmessage.AResource{A: [4]byte{198, 51, 100, 7}},
				}}
			}
			out, _ := m.Pack()
			_, _ = good.WriteTo(out, from)
		}
	}()
	old := net.DefaultResolver
	defer func() { net.DefaultResolver = old }()
	installResolver([]string{silent.LocalAddr().String(), good.LocalAddr().String()})

	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	if got, err := net.DefaultResolver.LookupHost(ctx, "console.example.org."); err != nil || len(got) != 1 || got[0] != "198.51.100.7" {
		t.Fatalf("got %v, %v", got, err)
	}
	// And it is remembered: the next lookup does not wait for the silent one again.
	start := time.Now()
	if _, err := net.DefaultResolver.LookupHost(ctx, "relay.example.org."); err != nil || time.Since(start) > 3*time.Second {
		t.Fatalf("the next lookup took %v, %v", time.Since(start), err)
	}
}
