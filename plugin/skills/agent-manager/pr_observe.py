"""Read-only PR review observation for server reconciliation. Never acts. See coordinator.md.

Prints one bounded JSON signal. The signal says whether `pr_review.py wake` has work, so the server
can skip the coordinator model when the fingerprint did not change. All policy lives in pr_review.py.
This helper only reads: the ledger is opened read-only and copied to memory, and live mode uses GET.
"""
import argparse
import contextlib
import hashlib
import importlib.util
import json
from pathlib import Path
import re
import sqlite3
import subprocess
import sys
from urllib.parse import quote

VERSION = 1
MAX_ITEMS, MAX_PRS, MAX_COMMENT_PRS, MAX_DETAIL, MAX_PARTIAL = 64, 100, 50, 120, 16
NONTERMINAL = ("reserved", "running", "posting", "ready", "pending")
MARKER = re.compile(r"<!-- am-review sha=([0-9a-f]{40}) -->")
# Transitions annotate one observation against the previous one. They never wake and never
# enter the fingerprint, so the next unchanged observation does not look like a change.
TRANSITIONS = ("head-changed", "draft-to-ready", "ready-to-draft", "closed")
RANK = {"attention": 0, "wake": 1, "wait": 2}


def load_policy():
    loaded = sys.modules.get("pr_review")
    if loaded:
        return loaded
    spec = importlib.util.spec_from_file_location("pr_review", Path(__file__).resolve().with_name("pr_review.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)  # Definitions only. Importing creates no file and makes no call.
    return module


policy = load_policy()

# Same columns as pr_review.ledger(), for the tables the policy functions read. Only the memory copy
# ever receives them, so an older ledger without a table reads as empty. test/pr_observe.py checks parity.
MEMORY_SCHEMA = """
    create table if not exists openers(pr integer primary key, kind text not null, idea text);
    create table if not exists heads(
        pr integer, sha text, base text not null, author text not null, idea text,
        state text not null default 'pending', ticket text unique, body text, primary key(pr, sha));
    create table if not exists origins(pr integer primary key, idea text, implementer text, provider text);
    create table if not exists manual(pr integer primary key);
    create table if not exists reviews(pr integer, sha text, url text not null, report text not null,
        result text, routed integer default 0, primary key(pr,sha));
    create table if not exists deliveries(key text primary key, recipient text not null, state text not null);
    create table if not exists reconciled(key text primary key, through_ms integer not null);
    create table if not exists round_holds(pr integer, sha text, reason text, decision text, primary key(pr,sha));
    create table if not exists pr_pauses(
        repo text not null, pr integer not null, paused integer not null default 1,
        actor text not null, reason text not null, updated_at_ms integer not null,
        revision integer not null default 1, primary key(repo, pr));
"""


class Ledger:
    """A private in-memory copy of the review ledger. `state` is present, absent or unreadable."""

    def __init__(self, state, db=None):
        self.state, self.db = state, db

    def close(self):
        if self.db:
            self.db.close()


def copy_tables(source, memory):
    """Copy the policy tables in one read transaction. A lock or a different schema raises sqlite3.Error."""
    source.execute("begin")
    try:
        tables = [r[0] for r in source.execute("select name from sqlite_master where type='table'")]
        for table in [r[0] for r in memory.execute("select name from sqlite_master where type='table'")]:
            if table in tables:
                columns = [r[1] for r in memory.execute(f"pragma table_info({table})")]
                rows = source.execute(f"select {','.join(columns)} from {table}").fetchall()
                memory.executemany(f"insert into {table} values({','.join('?' * len(columns))})", rows)
    finally:
        source.rollback()


def open_ledger(path):
    """Copy the ledger at `path` into memory through a read-only connection. Creates nothing and never waits long."""
    path = Path(path)
    memory = sqlite3.connect(":memory:")
    memory.row_factory = sqlite3.Row
    state = "absent"
    try:
        memory.executescript(MEMORY_SCHEMA)
        if path.exists():
            source = sqlite3.connect(f"file:{quote(str(path))}?mode=ro", uri=True, timeout=0.25, isolation_level=None)
            with contextlib.closing(source):
                copy_tables(source, memory)
            state = "present"
        # pr_review.ledger() restores manual requests from human heads. Do it on the copy only.
        memory.execute("insert or ignore into manual select distinct pr from heads where author='human'")
        # check_rounds materializes holds. Run it on the copy so the real ledger is never written.
        numbers = [r[0] for r in memory.execute(
            "select pr from reviews where result='actionable' union select pr from round_holds")]
        for number in numbers:
            policy.check_rounds(memory, number)
    except (sqlite3.Error, OSError):
        memory.close()
        return Ledger("unreadable")
    return Ledger(state, memory)


def markers(comments):
    """Map each full SHA to how many owner comments carry its marker on the first or last line."""
    found = {}
    for comment in comments if isinstance(comments, list) else ():
        user = comment.get("user") if isinstance(comment, dict) else None
        body = comment.get("body") if isinstance(comment, dict) else None
        if not isinstance(user, dict) or user.get("login") != policy.OWNER or not isinstance(body, str):
            continue
        lines = body.strip().splitlines()
        for sha in {m[1] for m in (MARKER.fullmatch(line) for line in lines[:1] + lines[-1:]) if m}:
            found[sha] = found.get(sha, 0) + 1
    return found


def head_sha(pull):
    sha = (pull.get("head") or {}).get("sha") if isinstance(pull.get("head"), dict) else None
    return sha if isinstance(sha, str) and policy.SHA.fullmatch(sha) else None


def base_sha(pull):
    sha = (pull.get("base") or {}).get("sha") if isinstance(pull.get("base"), dict) else None
    return sha if isinstance(sha, str) and policy.SHA.fullmatch(sha) else None


def live_pulls(pulls, partial):
    """Return {number: pull} for open PRs of the owner, and the numbers that appear twice."""
    live, duplicate = {}, set()
    for pull in pulls:
        number = pull.get("number") if isinstance(pull, dict) else None
        if type(number) is not int or number < 1:
            partial.add("invalid-pull")
            continue
        user = pull.get("user")
        if not isinstance(user, dict) or user.get("login") != policy.OWNER or pull.get("state") != "open":
            continue
        if number in live:
            duplicate.add(number)
        live[number] = pull
    if len(live) > MAX_PRS:
        partial.add("pulls-truncated")
    return dict(sorted(live.items())[:MAX_PRS]), duplicate


def comment_targets(pulls, ledger):
    """PRs whose public comments the observation needs. Bounded, so live mode makes a bounded number of GETs."""
    if not isinstance(pulls, list) or not ledger.db:
        return []
    db = ledger.db
    live, _ = live_pulls(pulls, set())
    wanted = {r[0] for r in db.execute(
        "select h.pr from heads h left join reviews r using(pr,sha) where h.state in (?,?,?,?,?) "
        "or (h.state='done' and r.pr is null)", NONTERMINAL)}
    for number, pull in live.items():
        sha = head_sha(pull)
        if (sha and policy.eligible(db, pull) and enrolled(db, number)
                and not db.execute("select 1 from reviews where pr=? and sha=?", (number, sha)).fetchone()):
            wanted.add(number)
    return sorted(wanted)[:MAX_COMMENT_PRS]


def enrolled(db, number):
    return bool(db.execute("select 1 from openers where pr=?", (number,)).fetchone() or policy.manual(db, number))


def item(kind, action, pr, sha=None, detail=None):
    out = dict(kind=kind, action=action, pr=pr)
    if sha:
        out["sha"] = sha
    if detail:
        out["detail"] = str(detail)[:MAX_DETAIL]
    return out


def valid_previous(previous):
    if not isinstance(previous, dict) or previous.get("version") != VERSION:
        return None
    fingerprint, observed = previous.get("fingerprint"), previous.get("observed")
    if not (isinstance(fingerprint, str) and re.fullmatch(r"[0-9a-f]{64}", fingerprint) and isinstance(observed, dict)):
        return None
    for number, value in observed.items():
        if not (isinstance(number, str) and number.isdigit() and isinstance(value, dict)):
            return None
    return previous


def observe(pulls, comments, ledger, previous=None):
    """Build the signal from GitHub's open pulls, per-PR comments, a Ledger and the previous signal."""
    partial, items = set(), []
    observed = {}
    comments = comments if isinstance(comments, dict) else {}
    inputs = dict(pulls="ok" if isinstance(pulls, list) else "missing", comments="ok", ledger=ledger.state)
    if previous is not None:
        previous = valid_previous(previous)
        if previous is None:
            partial.add("previous-invalid")
    live, duplicate = live_pulls(pulls if isinstance(pulls, list) else [], partial)
    db = ledger.db
    if inputs["pulls"] == "missing":
        partial.add("pulls-unavailable")
    if ledger.state == "unreadable":
        partial.add("ledger-unreadable")

    for number, pull in live.items():
        draft = pull.get("draft") if isinstance(pull.get("draft"), bool) else None
        observed[str(number)] = dict(sha=head_sha(pull), draft=draft,
                                     eligible=bool(db and policy.eligible(db, pull)))
    for number in sorted(duplicate):
        items.append(item("ambiguous-pr", "attention", number, detail="GitHub returned this PR twice"))
        live.pop(number, None)

    if db:
        needed = set(comment_targets(pulls, ledger))
        found = {}
        for number in sorted(needed):
            value = comments.get(str(number), comments.get(number))
            if isinstance(value, list):
                found[number] = markers(value)
        missing = sorted(needed - found.keys())
        if missing:
            inputs["comments"] = "partial" if found else "missing"
            shown = ",".join(f"#{n}" for n in missing[:3])
            partial.add(f"comments-unavailable:{shown}" + (f"(+{len(missing) - 3})" if len(missing) > 3 else ""))
        items += ledger_items(db, live, found, observed)

    items += transition_items(previous, observed)
    state_items = [i for i in items if i["kind"] not in TRANSITIONS]
    reasons = sorted(partial)[:MAX_PARTIAL]
    status = "unavailable" if inputs["pulls"] == "missing" else "partial" if partial else "ok"
    fingerprint = hashlib.sha256(json.dumps(
        dict(inputs=inputs, partial=reasons, observed=observed, items=sorted(state_items, key=key)),
        sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    wake = any(i["action"] == "wake" for i in state_items)
    attention = status != "ok" or any(i["action"] == "attention" for i in state_items)
    items.sort(key=key)
    counts = {}
    for entry in items:
        counts[entry["kind"]] = counts.get(entry["kind"], 0) + 1
    unchanged = bool(previous) and previous["fingerprint"] == fingerprint
    return dict(version=VERSION, repo=policy.REPO, status=status, partial=reasons, inputs=inputs,
                wake=wake, attention=attention, fingerprint=fingerprint, unchanged=unchanged,
                decision="wake" if (wake or attention) and not unchanged else "skip",
                next="pr_review.py wake" if wake else None,
                counts=dict(sorted(counts.items())), items=items[:MAX_ITEMS], truncated=len(items) > MAX_ITEMS,
                observed=observed)


def key(entry):
    return (RANK[entry["action"]], entry["kind"], entry["pr"], entry.get("sha", ""), entry.get("detail", ""))


def ledger_items(db, live, found, observed):
    """Items derived from the ledger, the live heads and the public markers. Mirrors what wake would do.

    `live` holds the owner's open PRs. `active` holds only the eligible ones: wake's `open_prs`, the only
    PRs on which it publishes, supersedes or routes against a live head.
    """
    items = []

    def one(sql, *args):
        return db.execute(sql, args).fetchone()

    active = {n: p for n, p in live.items() if observed[str(n)]["eligible"]}
    paused = {r["pr"]: r for r in db.execute("select * from pr_pauses where repo=? and paused=1", (policy.REPO,))}
    holds = {}
    for r in db.execute("select * from round_holds where decision is null order by rowid"):
        holds.setdefault(r["pr"], r)  # check_rounds reports the oldest open hold
    done = {r["key"] for r in db.execute("select key from deliveries where state='done'")}
    for number, row in sorted(paused.items()):
        items.append(item("paused", "wait", number, detail=f"revision {row['revision']}: {row['reason']}"))
    for number, row in sorted(holds.items()):
        escalated = f"notice-pr-{number}-{row['sha']}-1000000" in done
        # wake escalates a hold only for an eligible open PR. A review that still needs routing escalates it too,
        # and that review has its own item.
        items.append(item("hold", "wake" if number in active and not escalated else "wait", number, row["sha"],
                          "escalated to Main" if escalated else row["reason"] if number in active
                          else "PR not open or not eligible"))

    def blocked(number):
        return "paused" if number in paused else "held" if number in holds else None

    def marker_item(number, sha, live_sha):
        """The public marker decides first: a head with a marker and no ledger review needs reconciliation."""
        count = found.get(number, {}).get(sha, 0)
        if count > 1:
            return item("ambiguous-marker", "attention", number, sha, f"{count} public markers")
        if count == 1:
            return item("unreconciled-marker", "wake", number, sha,
                        "stale head" if live_sha and live_sha != sha else None)
        return None

    for row in db.execute("select pr, sha, state from heads order by pr, rowid"):
        number, sha, state = row["pr"], row["sha"], row["state"]
        live_sha = head_sha(live[number]) if number in live else None
        act_sha = head_sha(active[number]) if number in active else None
        has_review = one("select 1 from reviews where pr=? and sha=?", number, sha)
        if state == "done" and not has_review:
            items.append(marker_item(number, sha, live_sha) or item(
                "missing-review", "attention" if number in found else "wait", number, sha,
                "no public marker" if number in found else "comments not read"))
            continue
        if state not in NONTERMINAL + ("superseded",) or has_review:
            continue
        if state == "superseded":
            # wake restores only the exact live head of an enrolled, eligible PR.
            if act_sha != sha or not enrolled(db, number):
                continue
            items.append(marker_item(number, sha, sha) or item(
                "pending-head", "wait" if blocked(number) else "wake", number, sha, blocked(number) or "restored"))
        elif state in ("reserved", "running"):
            items.append(marker_item(number, sha, live_sha) or item(
                "pending-claim" if live_sha == sha else "stale-claim", "wait", number, sha, state))
        elif state == "posting":
            items.append(marker_item(number, sha, live_sha) or item(
                "posting-head", "wake", number, sha, "delivery unconfirmed"))
        elif number not in active:
            # wake publishes a ready head and supersedes or dispatches a pending head only on an eligible open PR.
            items.append(item("orphan-head", "wait", number, sha, f"{state}; PR not open or not eligible"))
        elif state == "ready":
            items.append(marker_item(number, sha, act_sha) or item(
                "ready-head", "wake", number, sha, None if act_sha == sha else "stale head"))
        elif act_sha != sha:  # pending
            items.append(marker_item(number, sha, act_sha) or item("stale-head", "wake", number, sha, "head moved"))
        else:  # pending at the live head
            items.append(marker_item(number, sha, sha) or item(
                "pending-head", "wait" if blocked(number) else "wake", number, sha, blocked(number)))

    for number, pull in active.items():
        sha = head_sha(pull)
        if not enrolled(db, number) or (sha and one("select 1 from heads where pr=? and sha=?", number, sha)):
            continue
        if not sha or not base_sha(pull):
            items.append(item("invalid-head", "attention", number, sha, "GitHub did not return full commit SHAs"))
        elif not one("select 1 from reviews where pr=? and sha=?", number, sha):
            items.append(marker_item(number, sha, sha) or item(
                "new-head", "wait" if blocked(number) else "wake", number, sha, blocked(number)))

    def exists(*keys):
        return bool(db.execute(f"select 1 from reconciled where key in ({','.join('?' * len(keys))})", keys).fetchone())

    for row in db.execute("select pr, sha, result, report, routed from reviews order by rowid").fetchall():
        number, sha, clean = row["pr"], row["sha"], row["result"] == "clean"
        route_sha = head_sha(active[number]) if number in active else None  # route() sees only eligible PRs
        reactivated = False
        if row["routed"]:
            # wake clears `routed` for an actionable review whose exact head returns and whose fix was never sent.
            if row["result"] != "actionable" or f"fix-pr-{number}-{sha}" in done:
                continue
            reactivated = (number in live and head_sha(live[number]) == sha and exists(f"moved-fix-{number}-{sha}")) or (
                route_sha == sha and base_sha(active[number]) and enrolled(db, number)
                and exists(f"pause-superseded-fix-{number}-{sha}"))
            if not reactivated:
                continue
        if not row["result"]:
            items.append(item("unrouted-review", "attention", number, sha, "classify the public review"))
            continue
        # Decide as route() does: does it have any notice, hold escalation or fix left to deliver?
        report = row["report"] or "Review text missing; reconcile the public comment."
        notices = any(f"notice-pr-{number}-{sha}-{o // 8000 + 1}" not in done for o in range(0, len(report), 8000))
        hold = holds.get(number)
        escalation = bool(hold) and f"notice-pr-{number}-{hold['sha']}-1000000" not in done
        unresolved = bool(policy.awaiting_publication(db, number))
        deferred = exists(f"pause-superseded-fix-{number}-{sha}") or (unresolved and not clean)
        superseded = route_sha is not None and route_sha != sha
        fix = (not clean and number not in paused and not hold and not superseded and not unresolved
               and not (deferred and route_sha is None) and f"fix-pr-{number}-{sha}" not in done)
        flags = [name for name, on in (
            ("reactivated", reactivated), ("deferred", deferred or exists(f"pause-deferred-head-{number}-{sha}",
                                                                          f"moved-fix-{number}-{sha}")),
            ("superseded", superseded), ("paused", number in paused), ("held", hold),
            ("no delivery due", not (notices or escalation or fix)),
        ) if on]
        items.append(item("unrouted-review", "wake" if notices or escalation or fix else "wait", number, sha,
                          ",".join(flags) or None))
    return [i for i in items if i]


def transition_items(previous, observed):
    if not previous:
        return []
    items = []
    before = previous["observed"]
    for name, now in observed.items():
        old = before.get(name)
        number = int(name)
        if not isinstance(old, dict):
            continue
        if old.get("sha") != now["sha"]:
            items.append(item("head-changed", "wait", number, now["sha"], f"from {str(old.get('sha'))[:12]}"))
        if old.get("draft") is False and now["draft"] is True:
            items.append(item("ready-to-draft", "wait", number, now["sha"]))
        elif old.get("draft") is True and now["draft"] is False:
            items.append(item("draft-to-ready", "wait", number, now["sha"]))
    for name in before:
        if name not in observed:
            items.append(item("closed", "wait", int(name)))
    return items


def collect_live(fetch, ledger):
    """Read open pulls and the needed comments with GET-only calls. A failed call leaves its input missing."""
    errors = (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError)
    try:
        pulls = fetch(f"repos/{policy.REPO}/pulls?state=open&per_page=100", True)
    except errors:
        return None, {}
    comments = {}
    for number in comment_targets(pulls, ledger):
        try:
            comments[str(number)] = fetch(f"repos/{policy.REPO}/issues/{number}/comments?per_page=100", True)
        except errors:
            pass
    return pulls, comments


def read_json(path):
    try:
        return json.loads(Path(path).read_text())
    except (OSError, ValueError):
        return None


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="op", required=True)
    p = sub.add_parser("observe", help="print one read-only JSON signal")
    p.add_argument("--live", action="store_true", help="read GitHub with gh api GET calls")
    p.add_argument("--pulls", type=Path, help="JSON list of open pulls")
    p.add_argument("--comments", type=Path, help="JSON object: PR number to its issue comments")
    p.add_argument("--ledger", type=Path, default=policy.ROOT / "reviews" / "pr-review.db")
    p.add_argument("--previous", type=Path, help="the previous signal, for unchanged detection and transitions")
    args = parser.parse_args(argv)
    if args.live == bool(args.pulls):
        parser.error("choose exactly one of --live and --pulls")
    ledger = open_ledger(args.ledger)
    try:
        if args.live:
            pulls, comments = collect_live(policy.api, ledger)
        else:
            pulls, comments = read_json(args.pulls), read_json(args.comments) if args.comments else {}
        previous = read_json(args.previous) if args.previous else None
        if args.previous and previous is None:
            previous = {}  # Given but unreadable: report it instead of treating the state as first seen.
        signal = observe(pulls, comments, ledger, previous)
    finally:
        ledger.close()
    print(json.dumps(signal, sort_keys=True, separators=(",", ":")))


if __name__ == "__main__":
    main()
