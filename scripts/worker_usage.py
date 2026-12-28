"""Aggregate the latest retained Agent Manager worker assignments in an offline registry copy."""

import argparse
import json
import math
import sqlite3
import statistics
import sys
from collections import Counter
from contextlib import closing
from pathlib import Path


def interval(events, assigned, until, closed):
    """Measure only the first observed working spell. Never bridge an unknown state."""
    start = previous = None
    outcome = None
    for at, status in events:
        # Later rows can invalidate the clock even after the first spell or cutoff.
        if type(at) is not int or (previous is not None and at <= previous):
            return "ambiguous", None
        previous = at
        if outcome is not None or at < assigned or at >= until or (closed is not None and at > closed):
            continue
        if status in ("stopped", "blocked"):
            outcome = (status, None)
        elif status == "working":
            if start is None:
                start = at
        elif start is not None and status in ("done", "idle"):
            outcome = ("observed", at - start)
        else:
            outcome = ("ambiguous", None)
    if outcome is not None:
        return outcome
    return ("unfinished" if start is not None else "unobserved"), None


def summarize(values):
    ordered = sorted(values)
    n = len(ordered)
    return {
        "n": n,
        "total": sum(ordered) if n else None,
        "median": statistics.median(ordered) if n else None,
        "p90": ordered[math.ceil(0.9 * n) - 1] if n else None,
    }


def report(db, since, until):
    streams = db.execute("SELECT id FROM workstreams WHERE name IN ('Agent Manager', 'Project Atlas')").fetchall()
    if len(streams) != 1:
        raise ValueError("A unique Agent Manager workstream is required")
    assignments = db.execute("""
        SELECT d.agent_id, a.product, a.kind, d.last_task_at, d.closed_at
        FROM dispatch_workers d JOIN agents a ON a.id = d.agent_id
        JOIN workstreams w ON w.id = d.workstream_id
        WHERE w.id = ? AND a.source = 'herdr'
          AND a.id IS NOT w.main_agent_id AND a.id IS NOT w.coordinator_id
          AND d.last_task_at >= ? AND d.last_task_at < ?
    """, (streams[0][0], since, until))
    coverage = dict.fromkeys(("observed", "unobserved", "ambiguous", "unfinished", "blocked", "stopped"), 0)
    providers = Counter()
    durations = []
    for agent, product, kind, assigned, closed in assignments:
        if product is None:
            product = "agy-cli" if kind == "agy" else kind
        providers[product if product in ("codex", "claude", "agy-cli") else "unavailable"] += 1
        if type(assigned) is not int or (closed is not None and (type(closed) is not int or closed < assigned)):
            coverage["ambiguous"] += 1
            continue
        events = db.execute("""
            SELECT at, status FROM status_events WHERE agent_id = ? ORDER BY rowid
        """, (agent,))
        outcome, elapsed = interval(events, assigned, until, closed)
        coverage[outcome] += 1
        if elapsed is not None:
            durations.append(elapsed)
    return {
        "windowMs": {"fromInclusive": since, "untilExclusive": until},
        "retainedAssignments": sum(coverage.values()),
        "assignmentsByProvider": dict(providers),
        "coverage": coverage,
        "observedWorkingMs": summarize(durations),
        "tokenUsage": None,
        "limits": [
            "One latest retained Herdr dispatch per worker in the window. Earlier assignments can be overwritten.",
            "Status changes can be pruned or missed. Working to first quiet observation does not establish success.",
            "Only observed intervals contribute to the total, median and nearest-rank p90. Overlaps count separately.",
            "Provider counts describe assignments. The registry has no attributable token totals.",
        ],
    }


class ReportParser(argparse.ArgumentParser):
    def error(self, message):
        # argparse normally echoes invalid values, which can include private paths.
        self.print_usage(sys.stderr)
        self.exit(2, "Invalid arguments. Supply a snapshot and an increasing nonnegative time window.\n")


def main():
    parser = ReportParser(description=__doc__)
    parser.add_argument("snapshot", type=Path, help="standalone, closed SQLite backup without sidecars")
    parser.add_argument("--since-ms", type=int, required=True, help="inclusive Unix milliseconds")
    parser.add_argument("--until-ms", type=int, required=True, help="exclusive Unix milliseconds")
    args = parser.parse_args()
    if not 0 <= args.since_ms < args.until_ms < 2**63:
        parser.error("expected an increasing nonnegative time window")
    try:
        path = args.snapshot.resolve(strict=True)
        # Immutable mode avoids creating SQLite sidecars and ignores WAL contents.
        if not path.is_file() or any(Path(str(path) + s).exists() for s in ("-wal", "-shm", "-journal")):
            raise ValueError("expected a standalone snapshot")
        with closing(sqlite3.connect(path.as_uri() + "?mode=ro&immutable=1", uri=True)) as db:
            db.execute("PRAGMA trusted_schema=OFF")
            db.execute("PRAGMA query_only=ON")
            result = report(db, args.since_ms, args.until_ms)
    except (OSError, RuntimeError, ValueError, sqlite3.Error):
        sys.exit("Report unavailable. Supply a standalone registry backup with one Agent Manager workstream.")
    print(json.dumps(result, sort_keys=True))


if __name__ == "__main__":
    main()
