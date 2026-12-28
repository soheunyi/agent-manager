"""CLI scenarios against the isolated manager in pr-review-root-recovery.test.ts."""
import os
from pathlib import Path
import sys
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "plugin/skills/agent-manager"))
import pr_review as review

ws, main_id, child = sys.argv[1:]
actor = ["--actor", "w1:p1"]
sha = "a" * 40
pulls = [dict(number=n, state="open", draft=False, user={"login": review.OWNER},
              head={"sha": sha}, base={"sha": "b" * 40}) for n in range(1, 7)]
published = {5, 6}  # These receipts already have public reviews.


def github(path, pages=False):
    repo = f"repos/{review.REPO}"
    if path == "user":
        return {"login": review.OWNER}
    if path == repo:
        return {"full_name": review.REPO, "id": review.REPO_ID}
    if path == f"{repo}/pulls?state=open&per_page=100":
        return pulls
    for pr in pulls:
        number = pr["number"]
        if path == f"{repo}/pulls/{number}":
            return pr
        if path == f"{repo}/issues/{number}/comments?per_page=100":
            return [dict(user={"login": review.OWNER}, html_url=f"https://example.test/reviews/{number}",
                         body=f"Actionable findings\n\nFixture finding.\n{review.marker(sha)}")] if number in published else []
    raise AssertionError(path)


def gh(*args):
    if args[:2] == ("pr", "create"):
        return f"https://github.com/{review.REPO}/pull/{args[-1]}"
    if args[-2:] == ("--jq", ".files | @json"):
        return '[{"filename":"server/actions.ts","status":"modified"}]'
    raise AssertionError(args)


def cli(*args, thread=""):
    with patch.dict(os.environ, ANTIGRAVITY_CONVERSATION_ID=thread), patch.object(sys, "argv", ["pr_review.py", *args]):
        review.main()


def stored(pr):
    with review.ledger() as db:
        opener = db.execute("select idea from openers where pr=?", (pr,)).fetchone()[0]
        return (opener, *review.origin_for(db, pr))


with patch.object(review, "api", github), patch.object(review, "gh", gh):
    cli("open", "agy", "--", "--title", "1", thread="promoted")
    cli("open", "--idea", "root", "agy", "--", "--title", "2", thread="promoted")
    assert stored(1) == stored(2) == (ws, ws, main_id)
    cli("attest", "--idea", "root", "codex", "3", thread="child")
    assert stored(3) == (ws, ws, None)  # Attester is on a child today.
    cli("open", "--idea", "root", "codex", "--", "--title", "4")  # No manager identity.
    cli("attest", "--idea", "root", "codex", "6")

    # PR 4's old dispatcher reserved the head before the server rejected its literal node.
    # PR 5 has a published review and a legacy receipt, with no implementer yet.
    with review.ledger() as db:
        db.execute("""insert into heads(pr,sha,base,author,idea,state,ticket)
                      values(4,?,?,'codex','root','reserved','old-ticket')""", (sha, "b" * 40))
        db.execute("insert into openers values(5,'agy','root')")
        db.execute("insert into origins values(5,'root',null,'agy')")
    try:
        cli("resolve", *actor, "5", "--idea", child)
    except ValueError as exc:
        assert "conflicts with existing assignment" in str(exc)
    else:
        raise AssertionError("legacy root was reassigned to a child")
    cli("resolve", *actor, "5", "--idea", "root", "--implementer", main_id)
    assert stored(5) == (ws, ws, main_id)
    cli("wake", *actor)
    assert stored(4) == stored(6) == (ws, ws, None)
    with review.ledger() as db:
        head = db.execute("select idea,state,ticket from heads where pr=4").fetchone()
        assert tuple(head) == (ws, "reserved", "old-ticket")
    # The fixture has no worker or public review for this interrupted dispatch.
    cli("recover", "4", sha)
    cli("wake", *actor)
    published.update(range(1, 5))
    cli("wake", *actor)
    cli("wake", *actor)
