package main

import (
	"bufio"
	"crypto/tls"
	"encoding/binary"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"os"
	"slices"
	"sync"
	"time"
)

// The request a client sends: an operation, a number and a length. The shapes are NFSv3's: a metadata call is
// about 130 bytes and its answer about 240, a file is read and written in calls of up to 1 MiB.
const (
	opMeta = iota
	opRead
	opWrite

	requestLen = 128
	metaAnswer = 240
	dataAnswer = 128
)

func serve(args []string) error {
	fs := flag.NewFlagSet("serve", flag.ExitOnError)
	addr := fs.String("listen", ":7000", "address, TCP for rpc, UDP for gap")
	_ = fs.Parse(args)

	udp, err := net.ListenPacket("udp", *addr)
	if err != nil {
		return err
	}
	go func() {
		buf := make([]byte, 2048)
		for {
			n, from, err := udp.ReadFrom(buf)
			if err != nil {
				return
			}
			_, _ = udp.WriteTo(buf[:n], from)
		}
	}()
	ln, err := net.Listen("tcp", *addr)
	if err != nil {
		return err
	}
	for {
		c, err := ln.Accept()
		if err != nil {
			return err
		}
		go answer(c)
	}
}

func answer(c net.Conn) {
	defer c.Close()
	in := bufio.NewReaderSize(c, 256<<10)
	block := make([]byte, 1<<20)
	request := make([]byte, requestLen)
	for {
		if _, err := io.ReadFull(in, request); err != nil {
			return
		}
		size := int64(binary.BigEndian.Uint32(request[8:]))
		out := net.Buffers{request[:16]}
		switch binary.BigEndian.Uint32(request) {
		case opWrite:
			if _, err := io.CopyN(io.Discard, in, size); err != nil {
				return
			}
			out = append(out, block[:dataAnswer-16])
		case opRead:
			out = append(out, block[:size])
		default:
			out = append(out, block[:metaAnswer-16])
		}
		if _, err := out.WriteTo(c); err != nil {
			return
		}
	}
}

func dial(addr string) (net.Conn, error) { return net.DialTimeout("tcp", addr, 15*time.Second) }

func report(v any) error { return json.NewEncoder(os.Stdout).Encode(v) }

// rpc keeps a number of calls in flight on each connection, as an NFS client does.
func rpc(args []string) error {
	fs := flag.NewFlagSet("rpc", flag.ExitOnError)
	to := fs.String("to", "", "server address")
	op := fs.String("op", "meta", "meta, read or write")
	size := fs.Int("size", 1<<20, "bytes of a read or a write")
	inFlight := fs.Int("in-flight", 1, "calls in flight on a connection")
	connections := fs.Int("connections", 1, "connections")
	d := fs.Duration("for", 5*time.Second, "how long to measure")
	_ = fs.Parse(args)
	code := map[string]uint32{"meta": opMeta, "read": opRead, "write": opWrite}[*op]

	var (
		mu    sync.Mutex
		times []float64
		errs  []error
		wg    sync.WaitGroup
	)
	start := time.Now()
	end := start.Add(*d)
	for range *connections {
		c, err := dial(*to)
		if err != nil {
			return err
		}
		defer c.Close()
		_ = c.SetDeadline(end.Add(15 * time.Second))
		wg.Add(1)
		go func() {
			defer wg.Done()
			sent := make(chan time.Time, *inFlight)
			slots := make(chan struct{}, *inFlight)
			go func() {
				defer close(sent)
				request := make([]byte, requestLen)
				binary.BigEndian.PutUint32(request, code)
				binary.BigEndian.PutUint32(request[8:], uint32(*size))
				data := make([]byte, *size)
				for time.Now().Before(end) {
					slots <- struct{}{}
					sent <- time.Now()
					out := net.Buffers{request}
					if code == opWrite {
						out = append(out, data)
					}
					if _, err := out.WriteTo(c); err != nil {
						return
					}
				}
			}()
			in := bufio.NewReaderSize(c, 256<<10)
			length := int64(map[uint32]int{opMeta: metaAnswer, opRead: 16 + *size, opWrite: dataAnswer}[code])
			var own []float64
			var failed error
			for at := range sent {
				if failed == nil {
					_, failed = io.CopyN(io.Discard, in, length)
				}
				if now := time.Now(); failed == nil && now.Before(end) {
					own = append(own, float64(now.Sub(at).Microseconds())/1000)
				}
				<-slots
			}
			mu.Lock()
			times = append(times, own...)
			if failed != nil {
				errs = append(errs, failed)
			}
			mu.Unlock()
		}()
	}
	wg.Wait()
	if err := errors.Join(errs...); err != nil {
		return err
	}
	if len(times) == 0 {
		return errors.New("no call was answered")
	}
	slices.Sort(times)
	seconds := d.Seconds()
	result := map[string]any{
		"calls_per_s": float64(len(times)) / seconds,
		"p50_ms":      times[len(times)/2],
		"p99_ms":      times[len(times)*99/100],
	}
	if code != opMeta {
		result["mbit_per_s"] = float64(len(times)) * float64(*size) * 8 / seconds / 1e6
	}
	return report(result)
}

// gap sends a small datagram at a steady pace and prints one line for each: when it was sent, in seconds of the
// wall clock, and its round trip in milliseconds or -1 when no answer came.
func gap(args []string) error {
	fs := flag.NewFlagSet("gap", flag.ExitOnError)
	to := fs.String("to", "", "server address")
	every := fs.Duration("every", 50*time.Millisecond, "pace")
	d := fs.Duration("for", 10*time.Second, "how long to send")
	_ = fs.Parse(args)
	c, err := net.Dial("udp", *to)
	if err != nil {
		return err
	}
	defer c.Close()
	count := int(*d / *every)
	sent := make([]time.Time, count)
	back := make([]time.Time, count)
	var mu sync.Mutex
	go func() {
		buf := make([]byte, 64)
		for {
			n, err := c.Read(buf)
			if errors.Is(err, net.ErrClosed) {
				return
			}
			if err != nil || n != 32 {
				continue // a refused datagram is an answer that did not come
			}
			mu.Lock()
			if i := binary.BigEndian.Uint32(buf); int(i) < count && back[i].IsZero() {
				back[i] = time.Now()
			}
			mu.Unlock()
		}
	}()
	tick := time.NewTicker(*every)
	defer tick.Stop()
	packet := make([]byte, 32)
	for i := range count {
		<-tick.C
		binary.BigEndian.PutUint32(packet, uint32(i))
		mu.Lock()
		sent[i] = time.Now()
		mu.Unlock()
		_, _ = c.Write(packet)
	}
	time.Sleep(time.Second)
	mu.Lock()
	defer mu.Unlock()
	out := bufio.NewWriter(os.Stdout)
	defer out.Flush()
	for i := range count {
		rtt := -1.0
		if !back[i].IsZero() {
			rtt = float64(back[i].Sub(sent[i]).Microseconds()) / 1000
		}
		fmt.Fprintf(out, "%.3f %.3f\n", float64(sent[i].UnixMilli())/1000, rtt)
	}
	return nil
}

// tlsFront ends TLS for the control plane, which itself speaks HTTP.
func tlsFront(args []string) error {
	fs := flag.NewFlagSet("tls", flag.ExitOnError)
	listen := fs.String("listen", ":443", "address")
	to := fs.String("to", "", "where the plain server listens")
	cert := fs.String("cert", "", "certificate")
	key := fs.String("key", "", "key")
	_ = fs.Parse(args)
	pair, err := tls.LoadX509KeyPair(*cert, *key)
	if err != nil {
		return err
	}
	ln, err := tls.Listen("tcp", *listen, &tls.Config{Certificates: []tls.Certificate{pair}, MinVersion: tls.VersionTLS12})
	if err != nil {
		return err
	}
	for {
		c, err := ln.Accept()
		if err != nil {
			return err
		}
		go func() {
			defer c.Close()
			s, err := net.Dial("tcp", *to)
			if err != nil {
				return
			}
			defer s.Close()
			done := make(chan struct{}, 2)
			go func() { _, _ = io.Copy(s, c); done <- struct{}{} }()
			go func() { _, _ = io.Copy(c, s); done <- struct{}{} }()
			<-done
		}()
	}
}
