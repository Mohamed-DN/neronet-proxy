#!/usr/bin/env python3
"""Usage: scripts/ci/check-copied-modules.py

third_party holds changed copies of a few packages of Go modules. The copies have import paths of their own, so
govulncheck, which looks for calls by path, says nothing about them.

Fails when the vulnerability database names anything for one of these modules at the version in go.mod, called or not.
Names, without failing, the copied files that are different in the module's newest version: read that difference, take
what repairs something, and see the PATCHES.md of the copy for how to update.
"""
import filecmp
import json
import os
import pathlib
import subprocess
import sys
import tempfile

ROOT = pathlib.Path(__file__).resolve().parents[2]
# Module, the branch with its newest version, and which of its directories are copied where.
COPIED = {
    "gvisor.dev/gvisor": ("go", {
        "pkg/tcpip/transport/tcp": "third_party/gvisor-tcp/tcp",
        "pkg/tcpip/internal/tcp": "third_party/gvisor-tcp/internal/tcp",
        "pkg/tcpip/adapters/gonet": "third_party/gvisor-tcp/gonet",
    }),
    "golang.zx2c4.com/wireguard": ("master", {"tun/netstack": "third_party/wireguard-netstack"}),
}


def objects(text):
    """The JSON values that govulncheck writes one after another."""
    decoder, at = json.JSONDecoder(), 0
    while text[at:].strip():
        at += len(text[at:]) - len(text[at:].lstrip())
        value, at = decoder.raw_decode(text, at)
        yield value


def known_holes(output):
    found, scanned = set(), False
    for value in objects(output):
        scanned = scanned or "SBOM" in value or "config" in value
        for step in value.get("finding", {}).get("trace", []):
            if step.get("module") in COPIED:
                found.add((step["module"], step.get("version", ""), value["finding"]["osv"]))
    if not scanned:
        raise SystemExit("govulncheck gave no result")
    return sorted(found)


def module(query, folder):
    done = subprocess.run(["go", "mod", "download", "-json", query], cwd=folder, capture_output=True, text=True)
    answer = json.loads(done.stdout or "{}")
    if done.returncode or "Dir" not in answer:
        raise SystemExit(f"{query}: {answer.get('Error') or done.stderr}")
    return answer["Version"], pathlib.Path(answer["Dir"])


def changed(old, new, copies, root=ROOT):
    """Files of the copied directories that differ between two versions, tests and files that are not copied left out."""
    for source, copy in copies.items():
        for path in sorted((root / copy).glob("*.go")):
            before, after = old / source / path.name, new / source / path.name
            if before.exists() and not (after.exists() and filecmp.cmp(before, after, shallow=False)):
                yield f"{source}/{path.name}"
        for path in sorted((new / source).glob("*.go")):
            if not path.name.endswith("_test.go") and not (old / source / path.name).exists():
                yield f"{source}/{path.name} (new)"


def main():
    scan = subprocess.run(["govulncheck", "-scan=module", "-format=json"], cwd=ROOT, capture_output=True, text=True)
    if scan.returncode:
        raise SystemExit(f"govulncheck: {scan.stderr}")
    holes = known_holes(scan.stdout)
    for name, version, osv in holes:
        print(f"::error::{osv} names {name} {version}, and third_party has a copy of a part of it: https://pkg.go.dev/vuln/{osv}")

    versions = json.loads(subprocess.run(["go", "mod", "edit", "-json"], cwd=ROOT, capture_output=True, text=True, check=True).stdout)
    versions = {r["Path"]: r["Version"] for r in versions["Require"]}
    lines = []
    with tempfile.TemporaryDirectory() as empty:  # outside the module, so that go.sum is neither used nor changed
        for name, (branch, copies) in COPIED.items():
            _, old = module(f"{name}@{versions[name]}", empty)
            newest, new = module(f"{name}@{branch}", empty)
            files = list(changed(old, new, copies))
            lines.append(f"{name}: {len(files)} copied files differ between {versions[name]} and {newest}")
            lines += [f"- {file}" for file in files]
            if files:
                print(f"::warning::{lines[-len(files) - 1]}")
    print("\n".join(lines))
    if summary := os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(summary, "a", encoding="utf-8") as out:
            out.write("### Copied Go modules\n\n" + "\n".join(lines) + "\n")
    return 1 if holes else 0


if __name__ == "__main__":
    sys.exit(main())
