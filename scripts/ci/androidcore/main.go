//go:build linux

// Command androidcore helps scripts/ci/android-app-e2e.sh to say where the app's native code crashed.
//
//	androidcore limit <pid>             lets that process write a core file (run on the phone, as root)
//	androidcore symbols <lib.so> <hex>  names the Go function at each virtual address of a stripped library
package main

import (
	"debug/elf"
	"debug/gosym"
	"fmt"
	"os"
	"strconv"

	"golang.org/x/sys/unix"
)

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "androidcore:", err)
		os.Exit(1)
	}
}

func run(args []string) error {
	if len(args) < 2 {
		return fmt.Errorf("usage: androidcore limit <pid> | symbols <lib.so> <hex address>...")
	}
	switch args[0] {
	case "limit":
		pid, err := strconv.Atoi(args[1])
		if err != nil {
			return err
		}
		return unix.Prlimit(pid, unix.RLIMIT_CORE, &unix.Rlimit{Cur: unix.RLIM_INFINITY, Max: unix.RLIM_INFINITY}, nil)
	case "symbols":
		return symbols(args[1], args[2:])
	}
	return fmt.Errorf("unknown command %q", args[0])
}

func symbols(path string, addresses []string) error {
	f, err := elf.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	lines, text := f.Section(".gopclntab"), f.Section(".text")
	if lines == nil || text == nil {
		return fmt.Errorf("%s has no Go line table", path)
	}
	data, err := lines.Data()
	if err != nil {
		return err
	}
	table, err := gosym.NewTable(nil, gosym.NewLineTable(data, text.Addr))
	if err != nil {
		return err
	}
	for _, a := range addresses {
		pc, err := strconv.ParseUint(a, 0, 64)
		if err != nil {
			return err
		}
		file, line, fn := table.PCToLine(pc)
		name := "not a Go function"
		if fn != nil {
			name = fmt.Sprintf("%s (%s:%d)", fn.Name, file, line)
		}
		fmt.Printf("%s %s\n", a, name)
	}
	return nil
}
