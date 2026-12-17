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


def command(binding, data):
    import pr_opinion as opinion
    actor = pr_review._ReviewRuntime(binding["instance"], binding["workstream"], binding["generation"], request)
    pr, head, node = data["pr"], data["head"], data["idea"]
    owner, generation = data["agent"], data["generation"]

    def permits(idea, agent, gen):
        return (node, owner, generation) == (idea, agent, gen) and request("owner").get("ok") is True

    with pr_review.ledger() as db:
        pr_review._require_writer(db, actor)
        if not permits(node, owner, generation) or pr_review.origin_for(db, pr)[0] != node:
            raise ValueError("wrong PR origin")
        if data["op"] == "review-plan":
            live = pr_review.api(f"repos/{pr_review.REPO}/pulls/{pr}")
            if (live["number"] != pr or live["head"]["sha"] != head or live["state"] != "open"
                    or not permits(node, owner, generation)
                    or not db.execute("select 1 from openers where pr=? and idea=?", (pr, node)).fetchone()):
                raise ValueError("stale or unowned review plan")
            values = (pr, node, owner, generation, data["key"], head, data["depth"], data["tier"])
            old = db.execute("select * from review_plans where pr=?", (pr,)).fetchone()
            if old:
                if tuple(old) != values:
                    raise ValueError("PR already has a different review plan")
            elif (live.get("draft") is not True or db.execute(
                    "select 1 from review_checks where pr=? union all select 1 from reviews where pr=? "
                    "union all select 1 from heads where pr=? and ticket is not null", (pr, pr, pr)).fetchone()):
                raise ValueError("choose review effort on a draft before the first reservation")
            else:
                db.execute("insert into review_plans values(?,?,?,?,?,?,?,?)", values)
            return dict(state="planned", depth=data["depth"], tier=data["tier"])
        if data["op"] == "dispute":
            state = opinion.request(db, actor, pr, head, node, owner, generation, permits)

            def launch(job, excluded, guard):
                if not guard():
                    raise ValueError("stale assignment")
                try:
                    return request("dispatch", **job, excluded=excluded)
                except HTTPError as exc:
                    if exc.code == 409:
                        return None
                    raise

            if state == "pending":
                state = opinion.dispatch(db, actor, pr, head, permits, launch)
            report = opinion.report(db, actor, pr, head) if state == "saved" else None
            return dict(state=state, opinion=report)
        if data["op"] not in ("merge-request", "deployment-request"):
            raise ValueError("unsupported request")
        live = pr_review.api(f"repos/{pr_review.REPO}/pulls/{pr}")
        if live["number"] != pr or live["head"]["sha"] != head:
            raise ValueError("stale head")
        if data["op"] == "deployment-request":
            if not live.get("merged"):
                raise ValueError("not merged")
        elif live["state"] != "open" or live.get("draft") is not False:
            raise ValueError("not ready")
        elif db.execute("select 1 from sqlite_master where name='server_merges'").fetchone():
            row = db.execute("select state from server_merges where pr=? and head=?", (pr,head)).fetchone()
            if row:
                if row["state"] == "failed":
                    db.execute("update server_merges set state='retry' where pr=? and head=?", (pr,head))
                    return dict(state="retry")
                return dict(state=row["state"])
        return dict(state="request-only")


def run():
    binding = json.loads(sys.stdin.readline())
    # Keep human-readable helper diagnostics outside the request stream.
    with contextlib.redirect_stdout(sys.stderr):
        if "command" in binding:
            request("receipt", **command(binding, binding["command"]))
            exchange(dict(done=True))
            return
        signal = pr_review.reconcile_server_reviews(
            binding["instance"], binding["workstream"], binding["generation"], request,
            observe=pr_observe.observe)
    exchange(dict(done=True, baseline=signal["baseline"], fingerprint=signal["fingerprint"],
                  counts=signal["counts"], open=signal["open"], limited=signal["status"] != "ok"))


if __name__ == "__main__":
    run()
