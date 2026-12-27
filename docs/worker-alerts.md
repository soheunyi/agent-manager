# Worker availability alerts

Run `python3 -I -B scripts/worker_alerts.py` on the server machine to count recorded Main alerts per 100 local Idea dispatch attempts. The default covers all retained attempts across the workstreams in this profile. No messages, identifiers or prompts appear in the output.

For a before/after comparison, use `--workstream ID` and two adjacent windows with `--since-ms` (inclusive) and `--until-ms` (exclusive). Both bounds are Unix milliseconds and select **attempt creation**, not alert time. Compare similarly aged cohorts. Each report uses current outcomes, including evidence after the window. Retries count as separate attempts. An empty cohort has a null rate.

The registry and execution ledger are opened read-only. Automatic selection requires exactly one local trial instance. If there are multiple instances, specify the matching ledger with `--execution PATH`. To use copies, provide a matching pair with `--registry PATH --execution PATH`. Snapshots across files can differ during a live update. Repeat after activity settles.

- Each recorded worker-unavailable exception counts once. Inbox pickup can happen automatically. It does not establish a wake, human attention or attributable token cost.
- Assignment timing requires the same worker, attempt, generation and workstream in the retained dispatch binding. Reassignment or closure can erase timing evidence. The 60-second bucket flags cases to inspect, not proven false alarms. Assignment does not prove prompt delivery.
- A successful result must belong to the same attempt and be recorded strictly after the notice. This count can overlap the timing buckets. Later success does not establish whether intervention was needed. An unknown result can still represent work that ran.
