#!/usr/bin/env python3
"""Usage: scripts/ci/check-action-pins.py [--online]

Every action a workflow uses must be named by a full commit SHA, with the release it came
from in a comment. A tag can be moved to other code by whoever takes over the action.

--online also asks GitHub whether that release of that repository is that commit. A SHA
alone does not say whose it is: GitHub serves a commit of any fork under the original
repository's name.
"""
import pathlib
import re
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parents[2]
USES = re.compile(r"""^\s*(?:-\s*)?["']?uses["']?\s*:\s*(.*)$""")
PINNED = re.compile(r"^([\w.-]+/[\w.-]+)(?:/[\w./-]+)?@([0-9a-f]{40})\s+#\s*(v\d+\.\d+\.\d+)\s*$")
IMAGE = re.compile(r"""^["']?docker://[^@\s]+@sha256:[0-9a-f]{64}["']?\s*(?:#.*)?$""")


def workflow_files(root):
    for folder in (".github/workflows", ".github/actions"):
        for pattern in ("*.yml", "*.yaml"):
            yield from sorted((root / folder).rglob(pattern))


def problems_and_pins(root):
    problems, pins = [], set()
    for path in workflow_files(root):
        for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
            found = USES.match(line)
            if not found:
                # Flow style ({uses: x}) would pass unseen, so it is not allowed at all.
                if re.search(r"""[{,]\s*["']?uses["']?\s*:""", line):
                    problems.append(f"{path.relative_to(root)}:{number}: write `uses:` on a line of its own")
                continue
            value = found.group(1).strip()
            if value.startswith("./") or IMAGE.match(value):
                continue
            pinned = PINNED.match(value)
            if pinned:
                pins.add(pinned.groups())
            else:
                problems.append(f"{path.relative_to(root)}:{number}: not `owner/action@<40 hex> # vX.Y.Z`: {value}")
    return problems, pins


def upstream_problem(repository, sha, release):
    ref = f"refs/tags/{release}"
    listed = subprocess.run(
        ["git", "ls-remote", f"https://github.com/{repository}", ref, ref + "^{}"],
        capture_output=True, text=True, timeout=60)
    if listed.returncode != 0:
        return f"{repository}: cannot read its releases: {listed.stderr.strip()}"
    commits = dict(reversed(line.split("\t")) for line in listed.stdout.splitlines())
    # An annotated tag has an object of its own; ^{} is the commit it names.
    actual = commits.get(ref + "^{}", commits.get(ref))
    if actual != sha:
        return f"{repository} {release} is {actual or 'not a release'}, the workflows pin {sha}"
    return None


def main(arguments):
    problems, pins = problems_and_pins(ROOT)
    if not pins:
        problems.append("no pinned action was found: this check reads the wrong place")
    if "--online" in arguments:
        problems += filter(None, (upstream_problem(*pin) for pin in sorted(pins)))
    for problem in problems:
        print("FAIL ", problem)
    if not problems:
        print(f"PASS  {len(pins)} actions pinned by commit" + (", each one its project's own release" if "--online" in arguments else ""))
    return bool(problems)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
