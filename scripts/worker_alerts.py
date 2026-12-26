"""Read-only audit of worker-unavailable messages for one local attempt cohort."""
import argparse
import json
import sqlite3
from collections import Counter
from contextlib import closing
from pathlib import Path
from uuid import UUID


def report(registry, execution, since, until, workstream=None):
    if not 0 <= since < until <= 2**63-1:
        raise ValueError("expected 0 <= since-ms < until-ms")
    with closing(sqlite3.connect(registry.resolve().as_uri()+"?mode=ro", uri=True)) as db:
        db.execute("PRAGMA trusted_schema=OFF")
        db.execute("PRAGMA query_only=ON")
        db.execute("BEGIN")
        if execution is None:
            instances = db.execute("SELECT instance FROM local_trial").fetchall()
            if len(instances) != 1 or not isinstance(instances[0][0], str):
                raise ValueError("cannot identify one local instance; specify --execution PATH for the matching ledger")
            execution = registry.parent / "writer" / ("local-" + str(UUID(instances[0][0])) + ".db")
        db.execute("ATTACH DATABASE ? AS ledger", (execution.resolve().as_uri()+"?mode=ro",))
        rows = db.execute("""
          SELECT a.created_at, a.state, x.message, m.sent_at, m.read_at,
                 d.last_task_at, g.generation, r.status, r.recorded_at
          FROM ledger.attempts a JOIN ledger.tasks t ON t.task_id=a.task_id
          LEFT JOIN main.main_exceptions x ON x.workstream=t.workstream
            AND x.kind='worker-unavailable' AND x.item=a.attempt_id
          LEFT JOIN main.messages m ON m.id=x.message AND m.to_agent_id=x.recipient
          LEFT JOIN ledger.assignments g ON g.attempt_id=a.attempt_id
          LEFT JOIN main.local_dispatch_binding b ON b.agent=a.worker
            AND b.attempt=a.attempt_id AND b.generation=g.generation
          LEFT JOIN main.dispatch_workers d ON d.agent_id=b.agent AND d.workstream_id=t.workstream
          LEFT JOIN ledger.results r ON r.attempt_id=a.attempt_id
          WHERE a.created_at>=? AND a.created_at<? AND (? IS NULL OR t.workstream=?)
            AND json_extract(t.payload,'$.protocol')='agent-manager-local-v1'
        """, (since, until, workstream, workstream))
        attempts = alerts = picked_up = missing_message = assigned = successes = 0
        states = Counter()
        delays = []
        for created, state, message, sent, read, placed, generation, result, recorded in rows:
            attempts += 1
            if message is None:
                continue
            alerts += 1
            states[state] += 1
            assigned += generation is not None
            if sent is None or sent < created:
                missing_message += 1
                continue
            picked_up += read is not None and read >= sent
            if placed is not None and placed >= created:
                delays.append(placed-sent)
            if state == result == "succeeded" and recorded > sent:
                successes += 1
    return {
        "attempts": attempts, "alerts": alerts,
        "alerts_per_100_attempts": round(100*alerts/attempts, 2) if attempts else None,
        "alerted_attempts": {
            "current_states": dict(states), "inbox_pickups": picked_up,
            "missing_or_invalid_message": missing_message,
            "with_assignment": assigned, "missing_comparable_assignment_time": alerts-len(delays),
            "assigned_at_or_before_alert": sum(ms <= 0 for ms in delays),
            "assigned_within_60s_after_alert": sum(0 < ms <= 60000 for ms in delays),
            "assigned_later_than_60s": sum(ms > 60000 for ms in delays),
            "success_recorded_after_alert": successes,
        },
    }


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--registry", type=Path, default=Path.home()/".config/agent-manager/registry.db")
    cli.add_argument("--execution", type=Path, help="matching local execution database for a copied registry")
    cli.add_argument("--since-ms", type=int, default=0, help="inclusive attempt creation time")
    cli.add_argument("--until-ms", type=int, default=2**63-1, help="exclusive attempt creation time")
    cli.add_argument("--workstream", help="exact workstream ID, default all local workstreams")
    args = cli.parse_args()
    try:
        print(json.dumps(report(args.registry, args.execution, args.since_ms, args.until_ms, args.workstream),
                         indent=2, sort_keys=True))
    except ValueError as exc:
        cli.error(str(exc))
    except (sqlite3.Error, OSError):
        cli.error("check time bounds and the matching readable --registry and --execution databases")
