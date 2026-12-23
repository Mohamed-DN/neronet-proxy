"""Run by gdb: where the thread that crashed was, and what its stack points at.

gdb -batch -c <core> -x android-core.py, with ANDROIDCORE set to the androidcore binary and
LIBS to a directory with the libraries of the phone. No symbols of the phone are needed.
"""
import os
import re
import subprocess

import gdb

LIBS, TOOL = os.environ["LIBS"], os.environ["ANDROIDCORE"]


def run(command):
    try:
        return gdb.execute(command, to_string=True)
    except gdb.error as err:
        return "%s: %s\n" % (command, err)


maps = []
for line in run("info proc mappings").splitlines():
    m = re.match(r"\s*(0x[0-9a-f]+)\s+(0x[0-9a-f]+)\s+(0x[0-9a-f]+)\s+(0x[0-9a-f]+)\s+(\S.*)$", line)
    if m:
        maps.append((int(m[1], 16), int(m[2], 16), int(m[4], 16), m[5].strip()))


def place(address):
    """The library and the virtual address in it, or None."""
    for start, end, offset, name in maps:
        if start <= address < end:
            return name, address - start + offset
    return None


def symbol(name, offset):
    path = os.path.join(LIBS, os.path.basename(name))
    if not os.path.exists(path):
        return ""
    # File offset to virtual address, by the program headers.
    vaddr = offset
    for row in subprocess.run(["readelf", "-lW", path], capture_output=True, text=True).stdout.splitlines():
        f = row.split()
        if f and f[0] == "LOAD" and int(f[1], 16) <= offset < int(f[1], 16) + int(f[4], 16):
            vaddr = offset - int(f[1], 16) + int(f[2], 16)
    out = subprocess.run([TOOL, "symbols", path, hex(vaddr)], capture_output=True, text=True).stdout.strip()
    if out and "not a Go" not in out:
        return out
    best = None
    for row in subprocess.run(["nm", "-DnC", "--defined-only", path], capture_output=True, text=True).stdout.splitlines():
        f = row.split(None, 2)
        if len(f) == 3 and int(f[0], 16) <= vaddr:
            best = "%s+%#x" % (f[2], vaddr - int(f[0], 16))
    return "%#x %s" % (vaddr, best)


def describe(address):
    at = place(address)
    return "" if at is None else "%s %s" % (os.path.basename(at[0]), symbol(*at))


print(run("p $_siginfo"))
print(run("info registers"))
print("fault address:", run("p/x $_siginfo._sifields._sigfault.si_addr"))
pc, sp = int(gdb.parse_and_eval("(unsigned long)$rip")), int(gdb.parse_and_eval("(unsigned long)$rsp"))
print("pc %#x %s" % (pc, describe(pc)))
print("fs_base", run("p/x $fs_base"))
print(run("x/40gx $fs_base-0x40"))
memory = gdb.selected_inferior()
print("the stack of the thread that crashed, return addresses only as far as they can be told:")
shown = 0
for n in range(0, 2048):
    try:
        word = int.from_bytes(memory.read_memory(sp + 8 * n, 8).tobytes(), "little")
    except gdb.MemoryError:
        print("  the stack ends at sp+%#x" % (8 * n))
        break
    at = place(word)
    if at and at[0].endswith((".so", "linker64", ".oat", ".odex")):
        print("  sp+%#06x %#x %s" % (8 * n, word, describe(word)))
        shown += 1
        if shown > 70:
            break
print(run("info threads"))
