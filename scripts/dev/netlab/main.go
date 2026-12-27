// Command netlab holds the moving parts of scripts/dev/net-bench.py: a wide-area network made of
// one TUN device, the load generators, and a TLS front for the control plane.
//
// The network is a program and not tc netem because netem is a kernel module many build machines
// and containers lack, and because its losses are not repeatable. Here they come from a seed.
package main

import (
	"fmt"
	"os"
)

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "usage: netlab impair|serve|rpc|gap|tls|phone [flags]")
		os.Exit(2)
	}
	commands := map[string]func([]string) error{
		"impair": impair, "serve": serve, "rpc": rpc, "gap": gap, "tls": tlsFront, "phone": phone,
	}
	run, ok := commands[os.Args[1]]
	if !ok {
		fmt.Fprintf(os.Stderr, "netlab: unknown command %q\n", os.Args[1])
		os.Exit(2)
	}
	if err := run(os.Args[2:]); err != nil {
		fmt.Fprintln(os.Stderr, "netlab:", err)
		os.Exit(1)
	}
}
