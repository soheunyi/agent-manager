"""Read-only inventory of open PRs. Reports only transitions between two observations. Never acts.

It prints one bounded JSON signal. `inventory` is the snapshot the caller keeps and passes back as
`--previous`. `transitions` lists what changed since that snapshot:
`opened`, `closed` (merged or closed), `draft-to-ready`, `ready-to-draft`, `head-changed`.

It has no ledger, review, eligibility, wake or action logic. Reconciliation belongs to pr_review.py.

Rules that keep the inventory honest:
- A complete observation is a pull list where every entry is valid, no PR number repeats and at most
  MAX_PRS PRs are open. Only a complete observation replaces the inventory.
- An incomplete observation (no list, an invalid entry, a duplicate, too many PRs) reports no
  transitions and keeps the last good inventory from `--previous` unchanged (`retained: true`).
  With no usable previous inventory it reports an empty, unknown inventory (`known: false`).
- `--previous` is checked strictly. A missing, malformed, tampered or unbaselined previous snapshot
  never produces a transition. The next complete observation becomes the new baseline (`baseline: true`).
- Output is deterministic: the same inputs give the same bytes. It has no clock, store or network access
  unless `--live` is given, which makes one paginated `gh api` GET of the open pull list.
"""
import argparse
import hashlib
import importlib.util
import json
from pathlib import Path
import re
import subprocess
import sys

VERSION = 2
MAX_PRS, MAX_TRANSITIONS, MAX_REASONS = 100, 64, 16
KINDS = ("opened", "closed", "draft-to-ready", "ready-to-draft", "head-changed")
NUMBER = re.compile(r"[1-9][0-9]{0,8}")  # ASCII digits only, no leading zero
HEX64 = re.compile(r"[0-9a-f]{64}")
SHA = re.compile(r"[0-9a-f]{40}")


def load_policy():
    """Reuse pr_review.py's repository name and its gh transport. Importing runs definitions only."""
    loaded = sys.modules.get("pr_review")
    if loaded:
        return loaded
    spec = importlib.util.spec_from_file_location("pr_review", Path(__file__).resolve().with_name("pr_review.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


policy = load_policy()


def fingerprint(known, inventory):
    return hashlib.sha256(json.dumps(dict(version=VERSION, repo=policy.REPO, known=known, inventory=inventory),
                                     sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def inventory_of(pulls):
    """Return (inventory, reasons). An empty reason list means the observation is complete."""
    if not isinstance(pulls, list):
        return None, ["pulls-unavailable"]
    inventory, duplicates, invalid = {}, set(), False
    for pull in pulls:
        number = pull.get("number") if isinstance(pull, dict) else None
        head = pull.get("head") if isinstance(pull, dict) else None
        sha = head.get("sha") if isinstance(head, dict) else None
        if (type(number) is not int or not 1 <= number <= 999_999_999 or not isinstance(pull.get("state"), str)
                or not (isinstance(sha, str) and SHA.fullmatch(sha)) or type(pull.get("draft")) is not bool):
            invalid = True
            continue
        if pull["state"] != "open":
            continue
        if str(number) in inventory:
            duplicates.add(number)
        inventory[str(number)] = dict(sha=sha, draft=pull["draft"])
    reasons = []
    if invalid:
        reasons.append("invalid-pull")
    if duplicates:
        shown = ",".join(f"#{n}" for n in sorted(duplicates)[:3])
        reasons.append(f"duplicate-pr:{shown}" + (f"(+{len(duplicates) - 3})" if len(duplicates) > 3 else ""))
    if len(inventory) > MAX_PRS:
        reasons.append("pulls-truncated")
    return (None if reasons else dict(sorted(inventory.items(), key=lambda kv: int(kv[0])))), reasons


def valid_inventory(value):
    if not isinstance(value, dict) or len(value) > MAX_PRS:
        return False
    for number, entry in value.items():
        if not (isinstance(number, str) and NUMBER.fullmatch(number) and isinstance(entry, dict)
                and set(entry) == {"sha", "draft"} and type(entry["draft"]) is bool
                and isinstance(entry["sha"], str) and SHA.fullmatch(entry["sha"])):
            return False
    return True


def read_previous(previous):
    """Return (state, inventory). State is none, invalid, unbaselined or valid. Never raises."""
    if previous is None:
        return "none", {}
    try:
        if not isinstance(previous, dict) or type(previous.get("version")) is not int or previous["version"] != VERSION:
            return "invalid", {}
        known, inventory, digest = previous.get("known"), previous.get("inventory"), previous.get("fingerprint")
        if (previous.get("repo") != policy.REPO or type(known) is not bool or not valid_inventory(inventory)
                or not (isinstance(digest, str) and HEX64.fullmatch(digest)) or (not known and inventory)
                or digest != fingerprint(known, inventory)):
            return "invalid", {}
    except (TypeError, ValueError, AttributeError):
        return "invalid", {}
    return ("valid" if known else "unbaselined"), inventory


def transitions_between(old, new):
    found = []
    for number in sorted(set(old) | set(new), key=int):
        before, after = old.get(number), new.get(number)
        pr = int(number)
        if before is None:
            found.append(dict(kind="opened", pr=pr, sha=after["sha"]))
        elif after is None:
            found.append(dict(kind="closed", pr=pr, sha=before["sha"]))
        else:
            if before["draft"] and not after["draft"]:
                found.append(dict(kind="draft-to-ready", pr=pr, sha=after["sha"]))
            elif not before["draft"] and after["draft"]:
                found.append(dict(kind="ready-to-draft", pr=pr, sha=after["sha"]))
            if before["sha"] != after["sha"]:
                found.append(dict(kind="head-changed", pr=pr, sha=after["sha"], **{"from": before["sha"]}))
    return found


def observe(pulls, previous=None):
    """Build the signal from the open pull list and the previous signal. Pure and deterministic."""
    state, old = read_previous(previous)
    current, reasons = inventory_of(pulls)
    complete = current is not None
    if complete:
        inventory, known = current, True
        baseline = state != "valid"
        found = [] if baseline else transitions_between(old, inventory)
    else:
        # Keep the last good inventory. Without one, nothing is known and nothing can change.
        inventory, known = (old, True) if state == "valid" else ({}, False)
        baseline, found = False, []
    counts = {kind: sum(t["kind"] == kind for t in found) for kind in KINDS if any(t["kind"] == kind for t in found)}
    return dict(version=VERSION, repo=policy.REPO,
                status="ok" if complete else "unavailable" if not isinstance(pulls, list) else "partial",
                partial=reasons[:MAX_REASONS], known=known, retained=known and not complete,
                previous=state, baseline=baseline, changed=bool(found),
                fingerprint=fingerprint(known, inventory), inventory=inventory,
                counts=counts, transitions=found[:MAX_TRANSITIONS], truncated=len(found) > MAX_TRANSITIONS)


def collect_live(fetch):
    """One paginated GET of the open pulls. A failed or malformed call gives None (an unknown list)."""
    try:
        return fetch(f"repos/{policy.REPO}/pulls?state=open&per_page=100", True)
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
        return None


def read_json(path):
    try:
        return json.loads(Path(path).read_text())
    except (OSError, ValueError, UnicodeError):
        return None


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="op", required=True)
    p = sub.add_parser("observe", help="print one read-only JSON signal")
    p.add_argument("--live", action="store_true", help="read the open pulls with one gh api GET")
    p.add_argument("--pulls", type=Path, help="JSON list of open pulls")
    p.add_argument("--previous", type=Path, help="the previous signal, from an earlier run")
    args = parser.parse_args(argv)
    if args.live == bool(args.pulls):
        parser.error("choose exactly one of --live and --pulls")
    pulls = collect_live(policy.api) if args.live else read_json(args.pulls)
    previous = read_json(args.previous) if args.previous else None
    if args.previous and previous is None:
        previous = {}  # Given but unreadable: report it as invalid, never as "no previous".
    print(json.dumps(observe(pulls, previous), sort_keys=True, separators=(",", ":")))


if __name__ == "__main__":
    main()
