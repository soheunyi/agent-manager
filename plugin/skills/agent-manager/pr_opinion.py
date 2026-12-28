"""One independent second opinion per disputed public review.

Server-only functions use the existing exclusive review ledger. Only begin
and finish are exposed to workers, both save-only. A second opinion never
overwrites the first verdict, authorizes a merge or clears a round hold.
"""
import argparse
import re
from pathlib import Path
import secrets
import shlex
import sqlite3
import subprocess
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
import pr_review as review


def _require(condition):
    if not condition:
        raise ValueError("stale or unverified independent opinion")


def _writer(db, actor):
    _require(isinstance(actor, review._ReviewRuntime))
    review._require_writer(db, actor)


def _allowed(db, number):
    _require(not review.paused_pr(db, number) and not review.check_rounds(db, number))


def _evidence(db, number, head):
    _require(type(number) is int and number > 0 and isinstance(head, str) and review.SHA.fullmatch(head))
    _allowed(db, number)
    row = db.execute("""select h.base,h.author,r.result,r.url,r.report,c.digest,c.depth
        from heads h join reviews r using(pr,sha) join review_checks c using(pr,sha,base)
        where h.pr=? and h.sha=? and h.state='done'""", (number, head)).fetchone()
    _require(row and row["result"] == "actionable" and row["digest"] and row["depth"] in ("full", "light")
             and row["author"] in (*review.KINDS, "human"))
    posted = review.posted(number, head)
    _require(posted and review.same_link(posted["html_url"], row["url"]) and
             review.comment_digest(posted["body"]) == row["digest"] and
             review.verdict(posted["body"], head) == (row["report"], "actionable"))
    live = review.api(f"repos/{review.REPO}/pulls/{number}")
    _require(live.get("number") == number and review.eligible(db, live) and live["head"]["sha"] == head
             and review.SHA.fullmatch(row["base"]) and review.SHA.fullmatch(live["base"]["sha"])
             and review.same_comparison(row["base"], live["base"]["sha"], head))
    return dict(row, description=live.get("body"), repository=review.pull_home(live))


def _require_table(db):
    _require(db.execute("select 1 from sqlite_master where type='table' and name='second_opinions'").fetchone())


def _row(db, number, head):
    _require_table(db)
    return db.execute("select * from second_opinions where pr=? and sha=?", (number, head)).fetchone()


def _owner(db, number, node, agent, generation, permits):
    origin, implementer = review.origin_for(db, number)
    _require(origin == node and all(isinstance(x, str) and x.strip() for x in (node, agent, implementer))
             and type(generation) is int and generation > 0 and permits(node, agent, generation) is True)
    return implementer


# Called only from a private server pass with authenticated Idea evidence.
# The owner callback must re-read the current pin, never trust actor strings.
def request(db, actor, number, head, node, agent, generation, permits):
    _writer(db, actor)
    _require(not db.in_transaction)
    _owner(db, number, node, agent, generation, permits)
    evidence = _evidence(db, number, head)
    _owner(db, number, node, agent, generation, permits)
    db.execute("""create table if not exists second_opinions(
        pr integer not null, sha text not null, base text not null, digest text not null,
        instance text not null, workstream text not null, writer integer not null,
        idea text not null, owner text not null, generation integer not null,
        state text not null, ticket text unique, reviewer text, body text, verdict text,
        waiver_actor text, waiver_reason text, primary key(pr,sha)) strict""")
    db.execute("""insert into second_opinions(pr,sha,base,digest,instance,workstream,writer,
        idea,owner,generation,state) values(?,?,?,?,?,?,?,?,?,?,'pending')
        on conflict(pr,sha) do nothing""",
        (number, head, evidence["base"], evidence["digest"], actor.instance, actor.workstream,
         actor.generation, node, agent, generation))
    row = _row(db, number, head)
    _same(row, actor, evidence)
    _require((node, agent, generation) == (row["idea"], row["owner"], row["generation"]))
    return row["state"]


def _same(row, actor, evidence):
    _require(row and row["digest"] == evidence["digest"] and row["base"] == evidence["base"] and
             (row["instance"], row["workstream"], row["writer"]) ==
             (actor.instance, actor.workstream, actor.generation))


def dispatch(db, actor, number, head, permits, launch):
    """launch must enforce excluded agent IDs and the live guard before prompting.
    A definite refusal before execution returns None. Ambiguity retains the ticket.
    """
    _writer(db, actor)
    _require(not db.in_transaction)
    row = _row(db, number, head)
    _require(row)
    if row["state"] != "pending":
        return row["state"]
    evidence = _evidence(db, number, head)
    _same(row, actor, evidence)
    node, agent, generation = row["idea"], row["owner"], row["generation"]
    implementer = _owner(db, number, node, agent, generation, permits)
    reviewers = {r[0] for r in db.execute("select agent from reviewers where pr=?", (number,))}
    _require(reviewers and all(isinstance(x, str) and x.strip() for x in reviewers))
    excluded = sorted(reviewers | {agent, implementer})
    ticket = secrets.token_hex(8)
    _require(not db.execute("select 1 from heads where ticket=?", (ticket,)).fetchone())
    brief = review.review_brief([(number, head, row["base"], ticket, "full")],
                                scopes={number: evidence["description"]}, name=evidence["repository"])
    # Only rewrite the two executable command lines. Quoted scope evidence
    # is untrusted and must stay identical to the original review format.
    script = shlex.quote(str(Path(__file__).resolve()))
    brief = "\n".join(line.replace(review.SCRIPT, script, 1) if line.startswith(("Begin: ", "Save: ")) else line
                      for line in brief.split("\n"))
    _require(db.execute("""update second_opinions set state='reserved',ticket=?
        where pr=? and sha=? and state='pending'""", (ticket, number, head)).rowcount == 1)
    result = launch(dict(label=f"review-pr-{number}-{ticket}", idea=node,
                         reviewAuthor=evidence["author"], reviewImplementer=implementer, brief=brief,
                         tier="heavy", tierReason="Independent full review of a disputed head"),
                    excluded, lambda: permits(node, agent, generation) is True)
    if result is None:
        db.execute("update second_opinions set state='pending', ticket=null where ticket=?", (ticket,))
        return "pending"
    _require(isinstance(result, dict) and result.get("decision") in ("fresh-session", "new-slot"))
    receiver = result.get("agent")
    _require(isinstance(receiver, str) and receiver.strip() and receiver not in excluded)
    db.execute("begin immediate")
    try:
        db.execute("insert into reviewers(pr,agent) values(?,?)", (number, receiver))
        db.execute("update second_opinions set reviewer=? where ticket=?", (receiver, ticket))
        db.commit()
    except Exception:
        db.rollback()
        raise
    return "reserved"


def submit(db, ticket, body=None):
    _require_table(db)
    _require(isinstance(ticket, str) and re.fullmatch(r"[0-9a-f]{16}", ticket))
    job = db.execute("select * from second_opinions where ticket=?", (ticket,)).fetchone()
    _require(job and job["reviewer"] and review._review_writer(db) ==
             ("server", job["instance"], job["workstream"], job["writer"]))
    # Require both the original ticket and the exact current assignment.
    caller = review.current_identity()
    worker = caller.get("agent") or {}
    _require(worker.get("place") == "worker" and worker.get("id") == job["reviewer"]
             and (caller.get("workstream") or {}).get("id") == job["workstream"]
             and (caller.get("idea") or {}).get("id") == job["idea"])
    if body is None:
        _require(job["state"] == "reserved")
        _allowed(db, job["pr"])
        db.execute("update second_opinions set state='running' where ticket=?", (ticket,))
        return
    # Preserve late evidence without publishing, including during a pause.
    _require(job["state"] == "running" and isinstance(body, str) and 0 < len(body) <= 64000
             and "<!-- am-review " not in body)
    report, verdict = review.verdict(body, job["sha"])
    _require(verdict in ("clean", "actionable"))
    db.execute("update second_opinions set state='saved',body=?,verdict=? where ticket=?",
               (report, verdict, ticket))


def report(db, actor, number, head):
    _writer(db, actor)
    row = _row(db, number, head)
    _require(row and row["state"] == "saved")
    _same(row, actor, _evidence(db, number, head))
    return dict(pr=number, head=head, verdict=row["verdict"], report=row["body"],
                reviewer=row["reviewer"], waiver=row["waiver_actor"])


def record_waiver(db, actor, number, head, reason, verify):
    """Administrative boundary. verify authenticates this exact decision.
    No Idea-supplied role, CLI option or change to merge eligibility.
    """
    result = report(db, actor, number, head)
    _require(isinstance(reason, str) and reason.strip() and len(reason) <= 2000 and not result["waiver"])
    principal = verify(actor.workstream, number, head, reason)
    _require(principal in ("main", "user"))
    _require(db.execute("""update second_opinions set waiver_actor=?, waiver_reason=?
        where pr=? and sha=? and waiver_actor is null""", (principal, reason, number, head)).rowcount == 1)


def main():
    parser = argparse.ArgumentParser()
    verbs = parser.add_subparsers(dest="op", required=True)
    verbs.add_parser("begin").add_argument("ticket")
    finish = verbs.add_parser("finish")
    finish.add_argument("ticket")
    finish.add_argument("--body-file", required=True, type=Path)
    args = parser.parse_args()
    body = args.body_file.read_text().strip() if args.op == "finish" else None
    with review.ledger() as db:
        submit(db, args.ticket, body)


def cli():
    try:
        main()
    except (ValueError, OSError, RuntimeError, subprocess.SubprocessError, sqlite3.Error) as error:
        sys.exit(str(error))


if __name__ == "__main__":
    cli()
