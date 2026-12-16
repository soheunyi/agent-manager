"""Synthetic checks for the read-only PR observation helper. No network, workers, credentials or real ledger."""
from contextlib import ExitStack
import hashlib
import json
import os
from pathlib import Path
import socket
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parents[1] / "plugin/skills/agent-manager"
sys.path.insert(0, str(HERE))
import pr_review as review
import pr_observe as observe_mod

OLD, NEW, BASE = (c * 40 for c in "abc")
OWNER = review.OWNER


def pull(number=1, sha=OLD, *, draft=False, login=OWNER, state="open", base=BASE):
    return dict(number=number, user=dict(login=login), state=state, draft=draft, head=dict(sha=sha), base=dict(sha=base))


def comment(sha, *, login=OWNER, body=None):
    text = body if body is not None else f"Independent review of commit `{sha}`.\n\nNo findings.\n\n{review.marker(sha)}"
    return dict(user=dict(login=login), body=text, html_url=f"https://example.invalid/{sha[:6]}")


class Fixture(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        self.root = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        stack.enter_context(patch.object(review, "ROOT", self.root))
        # Any call that could reach a service fails the test.
        for name in ("api", "gh", "manager", "idea"):
            stack.enter_context(patch.object(review, name, side_effect=AssertionError(f"unexpected {name} call")))
        stack.enter_context(patch.object(socket.socket, "connect", side_effect=AssertionError("network")))
        stack.enter_context(patch.object(subprocess, "run", side_effect=AssertionError("subprocess")))
        with review.ledger():
            pass
        self.path = self.root / "reviews" / "pr-review.db"
        self.db = sqlite3.connect(self.path, isolation_level=None)
        self.addCleanup(self.db.close)

    def sql(self, text, *args):
        self.db.execute(text, args)

    def enroll(self, number=1, kind="codex"):
        self.sql("insert or ignore into openers values(?,?,?)", number, kind, "idea")

    def head(self, state, number=1, sha=OLD, base=BASE, author="codex"):
        self.sql("insert into heads values(?,?,?,?,?,?,?,?)", number, sha, base, author, "idea", state,
                 f"t-{number}-{sha[:4]}-{state}", "No findings.")

    def review_row(self, result="actionable", number=1, sha=OLD, routed=0, report="Actionable findings\n\n[P2] Bug A"):
        self.sql("insert into reviews values(?,?,?,?,?,?)", number, sha, "https://example.invalid/r", report, result, routed)

    def run_observe(self, pulls, comments=None, previous=None, path=None):
        ledger = observe_mod.open_ledger(path or self.path)
        try:
            return observe_mod.observe(pulls, {} if comments is None else comments, ledger, previous)
        finally:
            ledger.close()

    def kinds(self, signal, action=None):
        return sorted(i["kind"] for i in signal["items"] if action in (None, i["action"]))

    def digest(self):
        return hashlib.sha256(self.path.read_bytes()).hexdigest(), sorted(p.name for p in self.path.parent.iterdir())


class DetectionTests(Fixture):
    def test_enrolled_eligible_head_without_a_claim_wakes(self):
        self.enroll()
        signal = self.run_observe([pull()], {"1": []})
        self.assertEqual(self.kinds(signal), ["new-head"])
        self.assertTrue(signal["wake"] and not signal["attention"])
        self.assertEqual((signal["status"], signal["decision"], signal["next"]), ("ok", "wake", "pr_review.py wake"))

    def test_unenrolled_draft_foreign_and_closed_pulls_are_ignored(self):
        self.enroll(2)
        self.enroll(3)
        signal = self.run_observe([pull(1), pull(2, draft=True), pull(3, login="someone"), pull(4, state="closed")])
        self.assertEqual(signal["items"], [])
        self.assertEqual((signal["wake"], signal["decision"]), (False, "skip"))
        self.assertEqual(sorted(signal["observed"]), ["1", "2"])
        self.assertEqual(signal["observed"]["2"], dict(sha=OLD, draft=True, eligible=False))

    def test_manual_draft_is_eligible_like_the_helper(self):
        self.sql("insert into manual values(1)")
        signal = self.run_observe([pull(1, draft=True)], {"1": []})
        self.assertEqual(self.kinds(signal), ["new-head"])

    def test_eligibility_matches_pr_review_for_every_shape(self):
        self.sql("insert into manual values(2)")
        shapes = [pull(1), pull(2, draft=True), pull(3, draft=True), pull(4, login="x"), pull(5, state="closed"),
                  dict(pull(6), draft=None), {k: v for k, v in pull(7).items() if k != "draft"}]
        signal = self.run_observe(shapes)
        for p in shapes:
            expected = bool(review.eligible(self.db, p))
            seen = signal["observed"].get(str(p["number"]), {}).get("eligible", False)
            self.assertEqual(seen, expected, p)

    def test_reviewed_head_has_no_work(self):
        self.enroll()
        self.head("done")
        self.review_row("clean", routed=1, report="No findings.")
        signal = self.run_observe([pull()], {"1": [comment(OLD)]})
        self.assertEqual((signal["items"], signal["wake"], signal["decision"]), ([], False, "skip"))

    def test_pending_ready_posting_heads_wake_and_claims_wait(self):
        for number, state in enumerate(("pending", "ready", "posting", "reserved", "running"), 1):
            self.enroll(number)
            self.head(state, number)
        signal = self.run_observe([pull(n) for n in range(1, 6)], {str(n): [] for n in range(1, 6)})
        by_pr = {i["pr"]: (i["kind"], i["action"]) for i in signal["items"]}
        self.assertEqual(by_pr, {1: ("pending-head", "wake"), 2: ("ready-head", "wake"), 3: ("posting-head", "wake"),
                                 4: ("pending-claim", "wait"), 5: ("pending-claim", "wait")})

    def test_claim_alone_does_not_wake(self):
        self.enroll()
        self.head("running")
        signal = self.run_observe([pull()], {"1": []})
        self.assertEqual((self.kinds(signal), signal["wake"], signal["decision"]), (["pending-claim"], False, "skip"))

    def test_moved_head_marks_old_pending_stale_and_new_head_due(self):
        self.enroll()
        self.head("pending", sha=OLD)
        self.head("running", sha="d" * 40, author="codex")
        signal = self.run_observe([pull(sha=NEW)], {"1": []})
        self.assertEqual(self.kinds(signal), ["new-head", "stale-claim", "stale-head"])
        self.assertEqual(self.kinds(signal, "wake"), ["new-head", "stale-head"])

    def test_restored_superseded_head_is_due_again(self):
        self.enroll()
        self.head("superseded")
        signal = self.run_observe([pull()], {"1": []})
        self.assertEqual([(i["kind"], i["detail"]) for i in signal["items"]], [("pending-head", "restored")])

    def test_orphan_heads_of_closed_prs_wait(self):
        self.head("pending", number=9)
        signal = self.run_observe([], {"9": []})
        self.assertEqual([(i["kind"], i["action"]) for i in signal["items"]], [("orphan-head", "wait")])


class MarkerTests(Fixture):
    def test_unreconciled_public_marker_on_current_and_stale_heads_wakes(self):
        self.enroll()
        self.head("running", sha=OLD)
        signal = self.run_observe([pull(sha=NEW)], {"1": [comment(OLD), comment(NEW)]})
        self.assertEqual([(i["kind"], i["sha"], i.get("detail")) for i in signal["items"]],
                         [("unreconciled-marker", OLD, "stale head"), ("unreconciled-marker", NEW, None)])
        self.assertTrue(signal["wake"])

    def test_marker_of_a_reviewed_head_is_history_not_work(self):
        self.enroll()
        self.head("done", sha=OLD)
        self.review_row("clean", routed=1, report="No findings.")
        signal = self.run_observe([pull(sha=NEW)], {"1": [comment(OLD)]})
        self.assertEqual(self.kinds(signal), ["new-head"])

    def test_duplicate_markers_are_ambiguous_and_need_attention(self):
        self.enroll()
        self.head("pending")
        signal = self.run_observe([pull()], {"1": [comment(OLD), comment(OLD)]})
        self.assertEqual(self.kinds(signal), ["ambiguous-marker"])
        self.assertTrue(signal["attention"] and not signal["wake"])

    def test_marker_parsing_matches_pr_review_posted(self):
        cases = [
            [comment(OLD)],
            [comment(OLD), comment(OLD)],
            [comment(OLD, login="someone")],
            [comment(OLD, body=f"text\n{review.marker(OLD)}\nmore")],
            [comment(OLD, body=f"{review.marker(OLD)}\nbody")],
            [comment(OLD, body=review.marker(OLD))],
            [dict(user=None, body=review.marker(OLD)), dict(user=dict(login=OWNER), body=None), "junk"],
            [comment(OLD, body=f"Quoted {review.marker(OLD)} inline")],
        ]
        for comments in cases:
            clean = [c for c in comments if isinstance(c, dict)]
            with patch.object(review, "api", return_value=clean):
                try:
                    expected = 1 if review.posted(1, OLD) else 0
                except ValueError:
                    expected = 2
            self.assertEqual(min(observe_mod.markers(comments).get(OLD, 0), 2), expected, comments)

    def test_done_head_without_a_review_row_needs_its_marker(self):
        self.enroll()
        self.head("done")
        recovered = self.run_observe([pull()], {"1": [comment(OLD)]})
        self.assertEqual(self.kinds(recovered, "wake"), ["unreconciled-marker"])
        missing = self.run_observe([pull()], {"1": []})
        self.assertEqual([(i["kind"], i["action"]) for i in missing["items"]], [("missing-review", "attention")])


class ReviewWorkTests(Fixture):
    def test_unrouted_deferred_and_unclassified_reviews(self):
        self.review_row("actionable", 1, OLD)
        self.review_row("actionable", 2, OLD)
        self.review_row(None, 3, OLD)
        self.review_row("clean", 4, OLD, routed=1, report="No findings.")
        self.sql("insert into reconciled values(?,?)", f"pause-superseded-fix-2-{OLD}", 1)
        signal = self.run_observe([pull(1), pull(2), pull(3), pull(4)])
        got = {i["pr"]: (i["action"], i.get("detail")) for i in signal["items"] if i["kind"] == "unrouted-review"}
        self.assertEqual(got, {1: ("wake", None), 2: ("wake", "deferred"), 3: ("attention", "classify the public review")})

    def test_review_on_a_moved_head_is_marked_superseded(self):
        self.review_row("actionable", 1, OLD)
        signal = self.run_observe([pull(sha=NEW)])
        self.assertEqual([i.get("detail") for i in signal["items"]], ["superseded"])

    def test_hold_is_found_without_writing_the_ledger(self):
        self.review_row("actionable", 1, OLD, report="Actionable findings\n\n[P1] First problem")
        self.review_row("actionable", 1, NEW, report="Actionable findings\n\n[P1] Different new problem")
        before = self.digest()
        signal = self.run_observe([pull(sha=NEW)])
        hold = [i for i in signal["items"] if i["kind"] == "hold"]
        self.assertEqual([(i["action"], i["sha"]) for i in hold], [("wake", NEW)])
        self.assertEqual(self.digest(), before)
        self.assertEqual(self.db.execute("select count(*) from round_holds").fetchone()[0], 0)
        self.sql("insert into deliveries values(?,?,?)", f"notice-pr-1-{NEW}-1000000", "main", "done")
        again = self.run_observe([pull(sha=NEW)])
        self.assertEqual([i["action"] for i in again["items"] if i["kind"] == "hold"], ["wait"])

    def test_pause_and_hold_stop_new_dispatch_but_stay_visible(self):
        self.enroll()
        self.sql("insert into pr_pauses values(?,?,?,?,?,?,?)", review.REPO, 1, 1, "coord", "waiting for a decision", 5, 3)
        signal = self.run_observe([pull()], {"1": []})
        self.assertEqual([(i["kind"], i["action"]) for i in signal["items"]],
                         [("new-head", "wait"), ("paused", "wait")])
        self.assertEqual((signal["wake"], signal["decision"]), (False, "skip"))
        self.sql("update pr_pauses set paused=0")
        self.assertEqual(self.kinds(self.run_observe([pull()], {"1": []}), "wake"), ["new-head"])

    def test_pause_revision_and_reason_change_the_fingerprint_but_timestamps_do_not(self):
        self.sql("insert into pr_pauses values(?,?,?,?,?,?,?)", review.REPO, 1, 1, "coord", "r", 5, 1)
        first = self.run_observe([pull()])["fingerprint"]
        self.sql("update pr_pauses set updated_at_ms=99")
        self.assertEqual(self.run_observe([pull()])["fingerprint"], first)
        self.sql("update pr_pauses set revision=2")
        self.assertNotEqual(self.run_observe([pull()])["fingerprint"], first)


class WakeParityTests(Fixture):
    """Items must match what `pr_review.wake` would actually do, not merely what the ledger holds."""

    def notice(self, number=1, sha=OLD, chunk=1):
        self.sql("insert or replace into deliveries values(?,?,?)", f"notice-pr-{number}-{sha}-{chunk}", "owner", "done")

    def only(self, signal, kind="unrouted-review"):
        return [(i["action"], i.get("detail")) for i in signal["items"] if i["kind"] == kind]

    def test_returning_head_reactivates_an_unsent_fix(self):
        self.enroll()
        self.review_row("actionable", 1, OLD, routed=1)
        self.notice()
        self.assertEqual(self.run_observe([pull(sha=OLD)], {"1": []})["items"], [])
        self.sql("insert into reconciled values(?,?)", f"moved-fix-1-{OLD}", 1)
        signal = self.run_observe([pull(sha=OLD)], {"1": []})
        self.assertEqual((self.only(signal), signal["wake"], signal["decision"]), ([("wake", "reactivated,deferred")], True, "wake"))
        self.assertEqual(self.run_observe([pull(sha=NEW)], {"1": []})["items"][0]["kind"], "new-head")
        self.sql("insert into deliveries values(?,?,?)", f"fix-pr-1-{OLD}", "implementer", "done")
        self.assertEqual(self.only(self.run_observe([pull(sha=OLD)], {"1": []})), [])

    def test_pause_deferred_fix_returns_only_for_an_enrolled_eligible_pr(self):
        self.review_row("actionable", 1, OLD, routed=1)
        self.notice()
        self.sql("insert into reconciled values(?,?)", f"pause-superseded-fix-1-{OLD}", 1)
        self.assertEqual(self.only(self.run_observe([pull()], {})), [])  # not enrolled
        self.enroll()
        self.assertEqual(self.only(self.run_observe([pull(draft=True)], {})), [])  # ineligible draft
        self.assertEqual(self.only(self.run_observe([pull(base="bad")], {})), [])  # wake rejects the base first
        self.assertEqual([a for a, _ in self.only(self.run_observe([pull()], {}))], ["wake"])
        self.assertEqual(self.only(self.run_observe([pull(sha=NEW)], {})), [])  # a different head

    def test_blocked_review_with_delivered_notices_does_not_wake(self):
        self.enroll()
        self.review_row("actionable", 1, OLD)
        self.notice()
        self.assertEqual([a for a, _ in self.only(self.run_observe([pull()], {}))], ["wake"])  # the fix is due
        self.sql("insert into pr_pauses values(?,?,?,?,?,?,?)", review.REPO, 1, 1, "c", "wait", 1, 1)
        paused = self.run_observe([pull()], {})
        self.assertEqual((self.only(paused), paused["wake"], paused["decision"]),
                         ([("wait", "paused,no delivery due")], False, "skip"))
        self.assertEqual(self.run_observe([pull()], {}, previous=None)["decision"], "skip")
        self.notice(chunk=2)  # an unrelated chunk key changes nothing: the report has one chunk
        self.sql("update pr_pauses set paused=0")
        self.sql("insert into reconciled values(?,?)", f"pause-superseded-fix-1-{OLD}", 1)
        self.assertEqual([a for a, _ in self.only(self.run_observe([pull(draft=True)], {}))], ["wait"])  # deferred, ineligible

    def test_unsent_notice_or_hold_escalation_still_wakes_a_blocked_review(self):
        self.enroll()
        self.sql("insert into pr_pauses values(?,?,?,?,?,?,?)", review.REPO, 1, 1, "c", "wait", 1, 1)
        self.review_row("actionable", 1, OLD)
        self.assertEqual([a for a, _ in self.only(self.run_observe([pull()], {}))], ["wake"])
        self.notice()
        self.assertEqual([a for a, _ in self.only(self.run_observe([pull()], {}))], ["wait"])
        self.sql("insert into round_holds values(?,?,?,?)", 1, OLD, "scope", None)
        held = self.run_observe([pull()], {})
        self.assertEqual([a for a, _ in self.only(held)], ["wake"])  # escalation to Main is outstanding
        self.sql("insert into deliveries values(?,?,?)", f"notice-pr-1-{OLD}-1000000", "main", "done")
        self.assertEqual([a for a, _ in self.only(self.run_observe([pull()], {}))], ["wait"])

    def test_unpublished_deferred_posting_blocks_the_fix(self):
        self.enroll()
        self.review_row("actionable", 1, OLD)
        self.notice()
        self.head("posting", sha=NEW)
        self.sql("insert into reconciled values(?,?)", f"pause-superseded-posting-1-{NEW}", 1)
        signal = self.run_observe([pull(sha=NEW)], {"1": []})
        self.assertEqual([a for a, _ in self.only(signal)], ["wait"])

    def test_ineligible_draft_heads_are_not_acted_on(self):
        self.enroll(1)
        self.enroll(2)
        self.enroll(3)
        self.head("ready", 1)
        self.head("pending", 2, sha=OLD)
        self.head("pending", 3, sha=NEW)
        self.review_row("actionable", 3, OLD)
        self.notice(3)
        drafts = [pull(1, draft=True), pull(2, sha=NEW, draft=True), pull(3, sha=NEW, draft=True)]
        signal = self.run_observe(drafts, {"1": [], "2": [], "3": []})
        self.assertEqual(sorted((i["pr"], i["kind"], i["action"]) for i in signal["items"]),
                         [(1, "orphan-head", "wait"), (2, "orphan-head", "wait"), (3, "orphan-head", "wait"),
                          (3, "unrouted-review", "wake")])
        # Prior-head review on an ineligible draft is not marked superseded by route(): its fix is still due.
        self.assertEqual(self.only(signal), [("wake", None)])
        self.sql("insert into manual values(1)")
        manual = self.run_observe(drafts, {"1": [], "2": [], "3": []})
        self.assertEqual([(i["pr"], i["kind"]) for i in manual["items"] if i["action"] == "wake"],
                         [(1, "ready-head"), (3, "unrouted-review")])

    def wake_ops(self, pulls):
        """Run the real wake against fakes and return the manager operations it attempted."""
        ops = []

        def api(path, pages=False):
            if path == "user":
                return {"login": OWNER}
            if "/pulls?" in path:
                return pulls
            if "/comments?" in path:
                return []
            return next(p for p in pulls if path.endswith(f"/pulls/{p['number']}"))

        def idea(actor, op, **fields):
            ops.append(op)
            if op == "health":
                return dict(workstream={"name": "Agent Manager"}, workers=[], prReviewWake=True)
            if op == "list":
                return dict(agents=[], ideas=[{"id": "idea"}], workstream={"name": "Agent Manager"})
            return {"status": "delivered"}

        with ExitStack() as stack, open(os.devnull, "w") as quiet:
            stack.enter_context(patch.object(review, "api", side_effect=api))
            stack.enter_context(patch.object(review, "idea", side_effect=idea))
            stack.enter_context(patch.object(sys, "stdout", quiet))
            stack.enter_context(patch.object(sys, "stderr", quiet))
            with review.ledger() as db:
                try:
                    review.wake(db, "coordinator")
                except RuntimeError:
                    pass
        return [op for op in ops if op != "health"]

    def test_signal_agrees_with_the_real_wake_on_blocked_and_reactivated_fixes(self):
        self.enroll()
        self.head("done")
        self.review_row("actionable", 1, OLD)
        self.notice()
        self.sql("insert into pr_pauses values(?,?,?,?,?,?,?)", review.REPO, 1, 1, "c", "wait", 1, 1)
        self.assertEqual(self.run_observe([pull()], {"1": []})["wake"], False)
        self.assertEqual(self.wake_ops([pull()]), [])  # nothing for wake to deliver
        self.sql("update pr_pauses set paused=0")
        self.assertEqual(self.run_observe([pull()], {"1": []})["wake"], True)
        self.assertIn("list", self.wake_ops([pull()]))  # the fix path starts
        self.sql("update reviews set routed=1")
        self.sql("insert into reconciled values(?,?)", f"moved-fix-1-{OLD}", 1)
        self.assertEqual(self.run_observe([pull()], {"1": []})["wake"], True)
        self.assertIn("list", self.wake_ops([pull()]))  # wake clears `routed` and reaches the same path

    def test_unescalated_hold_wakes_only_for_an_eligible_open_pr(self):
        self.sql("insert into round_holds values(?,?,?,?)", 1, OLD, "scope", None)
        for shapes, action in (([pull()], "wake"), ([], "wait"), ([pull(draft=True)], "wait")):
            hold = [i for i in self.run_observe(shapes)["items"] if i["kind"] == "hold"]
            self.assertEqual([i["action"] for i in hold], [action], shapes)

    def test_pending_head_on_an_unenrolled_eligible_pr_is_dispatched_and_retired_head_is_ignored(self):
        self.head("pending", 1)
        self.head("retired", 2)
        signal = self.run_observe([pull(1), pull(2)], {"1": [], "2": []})
        self.assertEqual([(i["pr"], i["kind"]) for i in signal["items"]], [(1, "pending-head")])
        self.enroll(2)
        self.assertEqual([i["pr"] for i in self.run_observe([pull(1), pull(2)], {"1": [], "2": []})["items"]], [1])


class TransitionTests(Fixture):
    def previous(self, **observed):
        return dict(version=1, fingerprint="0" * 64, observed=observed)

    def test_unchanged_state_skips_and_is_byte_identical(self):
        self.enroll()
        first = self.run_observe([pull()], {"1": []})
        second = self.run_observe([pull()], {"1": []}, previous=first)
        self.assertTrue(second["unchanged"])
        self.assertEqual((second["decision"], second["wake"]), ("skip", True))
        self.assertEqual(json.dumps(first, sort_keys=True), json.dumps(self.run_observe([pull()], {"1": []}), sort_keys=True))

    def test_item_order_and_input_order_do_not_change_the_fingerprint(self):
        for n in (1, 2, 3):
            self.enroll(n)
        forward = self.run_observe([pull(1), pull(2), pull(3)], {})
        backward = self.run_observe([pull(3), pull(2), pull(1)], {})
        self.assertEqual(forward["fingerprint"], backward["fingerprint"])

    def test_changed_head_is_an_annotation_and_new_head_work(self):
        self.enroll()
        self.head("done")
        self.review_row("clean", routed=1, report="No findings.")
        first = self.run_observe([pull(sha=OLD)], {"1": []})
        second = self.run_observe([pull(sha=NEW)], {"1": []}, previous=first)
        self.assertEqual(self.kinds(second), ["head-changed", "new-head"])
        self.assertFalse(second["unchanged"])
        self.assertEqual(second["decision"], "wake")
        third = self.run_observe([pull(sha=NEW)], {"1": []}, previous=second)
        self.assertEqual(self.kinds(third), ["new-head"])
        self.assertEqual(third["fingerprint"], second["fingerprint"])

    def test_draft_transitions_in_both_directions(self):
        self.enroll()
        draft = self.run_observe([pull(draft=True)], {"1": []})
        ready = self.run_observe([pull(draft=False)], {"1": []}, previous=draft)
        self.assertEqual(self.kinds(ready), ["draft-to-ready", "new-head"])
        back = self.run_observe([pull(draft=True)], {"1": []}, previous=ready)
        self.assertEqual(back["items"][0]["kind"], "ready-to-draft")
        self.assertEqual((back["wake"], back["decision"]), (False, "skip"))

    def test_transition_alone_never_wakes_and_closed_pr_is_reported(self):
        previous = self.previous(**{"7": dict(sha=OLD, draft=False, eligible=True)})
        signal = self.run_observe([], previous=previous)
        self.assertEqual([(i["kind"], i["pr"], i["action"]) for i in signal["items"]], [("closed", 7, "wait")])
        self.assertEqual((signal["wake"], signal["decision"]), (False, "skip"))

    def test_invalid_previous_is_reported_not_trusted(self):
        for bad in ({}, dict(version=2, fingerprint="0" * 64, observed={}), dict(version=1, fingerprint="x", observed={}),
                    dict(version=1, fingerprint="0" * 64, observed={"a": {}}), "text"):
            signal = self.run_observe([pull()], previous=bad)
            self.assertIn("previous-invalid", signal["partial"], bad)
            self.assertEqual(signal["status"], "partial")


class PartialInputTests(Fixture):
    def test_missing_pulls_is_unavailable_and_needs_attention(self):
        self.enroll()
        signal = self.run_observe(None)
        self.assertEqual((signal["status"], signal["items"], signal["attention"], signal["wake"]),
                         ("unavailable", [], True, False))
        self.assertIn("pulls-unavailable", signal["partial"])

    def test_missing_comments_are_partial_but_work_is_still_reported(self):
        self.enroll()
        self.head("running")
        signal = self.run_observe([pull()], None)
        self.assertEqual((signal["status"], signal["inputs"]["comments"]), ("partial", "missing"))
        self.assertEqual(signal["partial"], ["comments-unavailable:#1"])
        self.assertEqual(self.kinds(signal), ["pending-claim"])
        self.assertEqual(self.run_observe([pull()], {"1": "junk"})["status"], "partial")

    def test_malformed_pulls_duplicates_and_missing_shas(self):
        self.enroll(1)
        self.enroll(2)
        broken = [None, "x", dict(number=True), dict(number=0), dict(number=5, user=None), pull(1), pull(1, sha=NEW),
                  dict(pull(2), head={})]
        signal = self.run_observe(broken, {})
        self.assertIn("invalid-pull", signal["partial"])
        self.assertEqual(sorted((i["kind"], i["pr"]) for i in signal["items"]),
                         [("ambiguous-pr", 1), ("invalid-head", 2)])
        self.assertTrue(signal["attention"])

    def test_base_without_a_full_sha_is_invalid_head(self):
        self.enroll()
        signal = self.run_observe([pull(base="abc")])
        self.assertEqual(self.kinds(signal), ["invalid-head"])

    def test_unreadable_ledger_is_partial_and_invents_no_work(self):
        self.path.write_bytes(b"not a database" * 100)
        signal = self.run_observe([pull()])
        self.assertEqual((signal["status"], signal["inputs"]["ledger"], signal["items"]), ("partial", "unreadable", []))
        self.assertTrue(signal["attention"])
        self.assertEqual(signal["decision"], "wake")
        self.assertEqual(signal["observed"]["1"]["eligible"], False)

    def test_locked_ledger_is_partial_not_an_error(self):
        self.enroll()
        self.sql("begin exclusive")
        try:
            signal = self.run_observe([pull()])
        finally:
            self.sql("rollback")
        self.assertEqual((signal["status"], signal["inputs"]["ledger"]), ("partial", "unreadable"))

    def test_absent_ledger_reads_as_empty_and_is_not_created(self):
        missing = self.root / "nowhere" / "pr-review.db"
        signal = self.run_observe([pull()], path=missing)
        self.assertEqual((signal["status"], signal["inputs"]["ledger"], signal["items"]), ("ok", "absent", []))
        self.assertFalse(missing.parent.exists())

    def test_old_ledger_without_newer_tables_reads_as_empty_for_them(self):
        old = self.root / "old.db"
        db = sqlite3.connect(old)
        db.executescript("create table openers(pr integer primary key, kind text not null, idea text);"
                         "insert into openers values(1,'codex','idea');")
        db.close()
        signal = self.run_observe([pull()], {"1": []}, path=old)
        self.assertEqual((signal["status"], self.kinds(signal)), ("ok", ["new-head"]))

    def test_wrong_schema_is_unreadable(self):
        bad = self.root / "bad.db"
        db = sqlite3.connect(bad)
        db.executescript("create table heads(x); create table reviews(pr integer, sha text);")
        db.close()
        self.assertEqual(self.run_observe([pull()], path=bad)["inputs"]["ledger"], "unreadable")


class BoundTests(Fixture):
    def test_items_and_observed_are_bounded_but_counts_and_fingerprint_are_complete(self):
        total = 90
        for n in range(1, total + 1):
            self.enroll(n)
        pulls = [pull(n) for n in range(1, total + 1)]
        signal = self.run_observe(pulls, {})
        self.assertEqual(signal["partial"], ["comments-unavailable:#1,#2,#3(+47)"])
        self.assertEqual((len(signal["items"]), signal["truncated"], signal["counts"]["new-head"]), (observe_mod.MAX_ITEMS, True, total))
        fewer = self.run_observe(pulls[:-1], {})
        self.assertNotEqual(signal["fingerprint"], fewer["fingerprint"])
        many = self.run_observe([pull(n) for n in range(1, 131)], {})
        self.assertEqual(len(many["observed"]), observe_mod.MAX_PRS)
        self.assertIn("pulls-truncated", many["partial"])

    def test_comment_requests_are_bounded_and_text_is_clipped(self):
        for n in range(1, 71):
            self.enroll(n)
            self.head("pending", n)
        ledger = observe_mod.open_ledger(self.path)
        targets = observe_mod.comment_targets([pull(n) for n in range(1, 71)], ledger)
        ledger.close()
        self.assertEqual(len(targets), observe_mod.MAX_COMMENT_PRS)
        self.sql("insert into pr_pauses values(?,?,?,?,?,?,?)", review.REPO, 99, 1, "c", "x" * 5000, 1, 1)
        signal = self.run_observe([])
        self.assertLessEqual(len(signal["items"][0]["detail"]), observe_mod.MAX_DETAIL)
        self.assertLess(len(json.dumps(signal)), 40000)


class SideEffectTests(Fixture):
    def test_observation_never_changes_the_ledger_or_its_directory(self):
        self.enroll()
        self.head("pending")
        self.review_row("actionable", 1, NEW, report="Actionable findings\n\n[P1] A")
        self.review_row("actionable", 1, OLD, report="Actionable findings\n\n[P1] B")
        before = self.digest()
        for _ in range(3):
            self.run_observe([pull()], {"1": [comment(OLD)]})
        self.assertEqual(self.digest(), before)

    def test_the_real_ledger_is_only_ever_opened_read_only(self):
        real = sqlite3.connect
        targets = []

        def spy(database, *args, **kwargs):
            if database != ":memory:":
                targets.append(str(database))
            return real(database, *args, **kwargs)

        with patch.object(sqlite3, "connect", side_effect=spy):
            self.run_observe([pull()])
            self.run_observe([pull()], path=self.root / "absent.db")
        self.assertEqual(len(targets), 1)
        self.assertTrue(targets[0].startswith("file:") and targets[0].endswith("?mode=ro"), targets)
        self.assertFalse((self.root / "absent.db").exists())

    def test_ledger_schema_parity_with_pr_review(self):
        names = [r[0] for r in self.db.execute("select name from sqlite_master where type='table'")]
        memory = sqlite3.connect(":memory:")
        memory.executescript(observe_mod.MEMORY_SCHEMA)
        for table in [r[0] for r in memory.execute("select name from sqlite_master where type='table'")]:
            self.assertIn(table, names)
            mine = [(r[1], r[2], r[3], r[4], r[5]) for r in memory.execute(f"pragma table_info({table})")]
            real = [(r[1], r[2], r[3], r[4], r[5]) for r in self.db.execute(f"pragma table_info({table})")]
            self.assertEqual(mine, real, table)
        memory.close()

    def test_live_collection_only_issues_bounded_get_reads(self):
        self.enroll()
        self.head("pending")
        calls = []

        def fetch(path, pages):
            calls.append(path)
            if "pulls?" in path:
                return [pull()]
            return [comment(OLD)]

        ledger = observe_mod.open_ledger(self.path)
        pulls, comments = observe_mod.collect_live(fetch, ledger)
        self.assertEqual(calls, [f"repos/{review.REPO}/pulls?state=open&per_page=100",
                                 f"repos/{review.REPO}/issues/1/comments?per_page=100"])
        self.assertEqual(self.kinds(observe_mod.observe(pulls, comments, ledger)), ["unreconciled-marker"])
        for failure in (OSError("down"), ValueError("bad json"), subprocess.CalledProcessError(1, "gh")):
            def broken(path, pages, failure=failure):
                if "pulls?" in path:
                    return [pull()]
                raise failure
            pulls, comments = observe_mod.collect_live(broken, ledger)
            signal = observe_mod.observe(pulls, comments, ledger)
            self.assertEqual((signal["status"], signal["inputs"]["comments"]), ("partial", "missing"))
        self.assertEqual(observe_mod.collect_live(lambda p, pages: (_ for _ in ()).throw(OSError("x")), ledger), (None, {}))
        ledger.close()


class CommandLineTests(Fixture):
    def command(self, *args, env=None):
        home = self.root / "home"
        home.mkdir(exist_ok=True)
        clean = {k: v for k, v in os.environ.items() if not k.startswith(("AM_", "CODEX_", "HERDR_", "CLAUDE"))}
        clean.update(HOME=str(home), TMPDIR=str(self.root), PYTHONDONTWRITEBYTECODE="1", **(env or {}))
        # Popen: the fixture replaces subprocess.run to prove the observation itself starts nothing.
        proc = subprocess.Popen([sys.executable, "-I", "-B", str(HERE / "pr_observe.py"), *args], env=clean,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        out, err = proc.communicate(timeout=30)
        return subprocess.CompletedProcess(proc.args, proc.returncode, out, err)

    def test_cli_prints_one_deterministic_line_and_writes_nothing(self):
        self.enroll()
        pulls = self.root / "pulls.json"
        comments = self.root / "comments.json"
        pulls.write_text(json.dumps([pull()]))
        comments.write_text(json.dumps({"1": []}))
        before = self.digest()
        args = ("observe", "--pulls", str(pulls), "--comments", str(comments), "--ledger", str(self.path))
        first, second = self.command(*args), self.command(*args)
        self.assertEqual((first.returncode, first.stderr), (0, ""))
        self.assertEqual(first.stdout, second.stdout)
        self.assertEqual(first.stdout.count("\n"), 1)
        signal = json.loads(first.stdout)
        self.assertEqual((signal["version"], signal["wake"], self.kinds(signal)), (1, True, ["new-head"]))
        self.assertEqual(self.digest(), before)
        self.assertEqual(sorted(p.name for p in (self.root / "home").iterdir()), [])
        again = self.root / "previous.json"
        again.write_text(first.stdout)
        third = self.command(*args, "--previous", str(again))
        self.assertEqual((json.loads(third.stdout)["unchanged"], json.loads(third.stdout)["decision"]), (True, "skip"))

    def test_cli_reports_unreadable_inputs_without_failing(self):
        out = self.command("observe", "--pulls", str(self.root / "missing.json"), "--ledger", str(self.root / "x.db"),
                           "--previous", str(self.root / "gone.json"))
        self.assertEqual(out.returncode, 0)
        signal = json.loads(out.stdout)
        self.assertEqual((signal["status"], signal["attention"]), ("unavailable", True))
        self.assertIn("previous-invalid", signal["partial"])
        self.assertFalse((self.root / "x.db").exists())

    def test_cli_rejects_ambiguous_source_choice(self):
        self.assertNotEqual(self.command("observe").returncode, 0)
        self.assertNotEqual(self.command("observe", "--live", "--pulls", "p.json").returncode, 0)


if __name__ == "__main__":
    unittest.main()
