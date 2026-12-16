"""Private pipe adapter for the local server. No TCP listener or credential."""
import contextlib
import io
import json
from urllib.error import HTTPError
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
import pr_review
import pr_observe


def exchange(data):
    sys.__stdout__.write(json.dumps(data, separators=(",", ":")) + "\n")
    sys.__stdout__.flush()


def request(op, **fields):
    exchange(dict(op=op, fields=fields))
    reply = json.loads(sys.stdin.readline())
    if not isinstance(reply, dict):
        raise ValueError("invalid server receipt")
    if op == "dispatch" and reply == {"status": "deferred"}:
        # Only an explicit refusal before any effect may release the ticket.
        raise HTTPError("local", 409, "Conflict", {}, io.BytesIO(b"review deferred: capacity"))
    return reply


def run():
    binding = json.loads(sys.stdin.readline())
    # Keep human-readable helper diagnostics outside the request stream.
    with contextlib.redirect_stdout(sys.stderr):
        signal = pr_review.reconcile_server_reviews(
            binding["instance"], binding["workstream"], binding["generation"], request,
            observe=pr_observe.observe)
    exchange(dict(done=True, baseline=signal["baseline"], fingerprint=signal["fingerprint"],
                  counts=signal["counts"], open=signal["open"], limited=signal["status"] != "ok"))


if __name__ == "__main__":
    run()
