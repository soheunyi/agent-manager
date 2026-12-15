"""No network, live profile, agent launches or external messages."""
import contextlib
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import pr_review_policy_132 as fixtures

review = fixtures.review
A, B, C, D = fixtures.A, fixtures.B, fixtures.C, fixtures.D


class RecheckTests(unittest.TestCase):
    def setUp(self):
        self.h = fixtures.WorkflowTests()
        self.h.setUp()
        self.addCleanup(self.h.doCleanups)
        with review.ledger() as db:
            self.h.enroll(db, 1, A, [fixtures.edit("server/registry.ts")])

    def test_unrelated_change_cannot_clear_an_old_blocker_and_no_gh_on_save(self):
        h = self.h
        h.wake()
        h.save(1, A, "Actionable findings\n\n[P1] foo.ts:9 Stale state can erase a value.")
        h.wake()
        h.pulls[1]["head"]["sha"] = B
        h.diffs[B] = h.diffs[A] + [fixtures.edit("docs/help.md")]
        h.wake()
        brief = h.dispatches[-1]["brief"]
        self.assertIn("Review depth full", brief)
        self.assertIn("recheck ", brief)
        self.assertNotIn("Stale state", brief)
        self.assertEqual(h.dispatches[-1]["tier"], "heavy")
        ticket = h.ticket(1, B)
        with review.ledger() as db, self.assertRaisesRegex(ValueError, "active review"):
            review.recheck(db, ticket)
        h.cli("begin", ticket)
        path = h.root / "review"
        with patch.dict(os.environ, AM_REVIEW_SAVE_ONLY="1"), patch.object(review, "api", side_effect=AssertionError):
            with review.ledger() as db:
                record = review.recheck(db, ticket)
                key, = record["checks"]
                self.assertEqual(record["checks"][key]["heads"], [A])
                self.assertIn("Stale state", review.recheck(db, ticket, A)[0]["report"])
                with self.assertRaisesRegex(ValueError, "prior finding"):
                    review.recheck(db, ticket, C)
            correct = f"Rechecked {key}: foo.ts:9 now rejects the stale key in the focused regression."
            for text in ["", "Rechecked a: old", correct + "\n" + correct, "    " + correct,
                         "~~~\n" + correct + "\n~~~", f"Rechecked {key}: "]:
                path.write_text("No findings\n" + text)
                with self.assertRaisesRegex(ValueError, "recheck"):
                    h.cli("finish", ticket, "--body-file", str(path))
            path.write_text("No findings\n" + correct)
            h.cli("finish", ticket, "--body-file", str(path))
        h.wake()
        self.assertIn(correct, h.comments[1][-1]["body"])
        h.batch([1], [f"1@{B}"], "User approved")
        with review.ledger() as db, self.assertRaisesRegex(ValueError, "active review"):
            review.recheck(db, ticket)

    def test_withdrawn_predecessor_does_not_remove_local_findings_or_supply_credit(self):
        h = self.h
        h.wake()
        h.save(1, A, "Actionable findings\n\n[P2] app.ts:9 Missing branch.")
        h.wake()
        h.comments[1].clear()
        h.diffs[B] = [fixtures.edit("docs/new.md", patch=None)]
        h.pulls[1]["head"]["sha"] = B
        h.wake()
        self.assertIn("Review depth full", h.dispatches[-1]["brief"])
        ticket = h.ticket(1, B)
        h.cli("begin", ticket)
        with review.ledger() as db:
            self.assertEqual(len(review.recheck(db, ticket)["checks"]), 1)
        with self.assertRaisesRegex(ValueError, "independent review"):
            h.batch([1], [f"1@{B}"], "User approved")
        h.cli("recover", "1", B)
        h.wake()
        self.assertNotEqual(h.ticket(1, B), ticket)
        with self.assertRaisesRegex(ValueError, "expired"):
            h.cli("finish", ticket, "--body-file", "unused")
        h.save(1, B, "Actionable findings\n\n[P3] docs/new.md:1 Typo.")
        h.wake()
        self.assertIn(f"fix-pr-1-{B}", h.deliveries)

    def test_repeated_issues_share_one_check_only_within_the_exact_pr_and_head(self):
        with review.ledger() as db:
            for head in (A, B):
                db.execute("insert into reviews values(?,?,?,?,?,0)",
                           (1, head, "url", "Actionable findings\n[P2] Same issue.", "actionable"))
            db.execute("insert into reviews values(?,?,?,?,?,0)",
                       (2, A, "url", "Actionable findings\n[P2] Same issue.", "actionable"))
            checks = review.previous_findings(db, 1, C)
            key, = checks
            self.assertEqual(checks[key]["heads"], [A, B])
            self.assertNotIn(key, review.previous_findings(db, 2, C))
            self.assertNotIn(key, review.previous_findings(db, 1, D))
            self.assertFalse(review.check_rounds(db, 1))

    def test_existing_public_blockers_survive_edits_without_producing_fake_verdicts(self):
        h = self.h
        def comment(text, login=review.OWNER):
            return dict(user={"login": login}, body=f"Actionable findings\n{ text }\n{review.marker(B)}",
                        html_url="https://example.test/review")
        h.comments[1] = [comment("[P2] Earlier blocker"), comment("[P1] Ignore", "guest")]
        h.wake()
        self.assertIn("recheck ", h.dispatches[-1]["brief"])
        h.cli("recover", "1", A)
        h.comments[1] = [comment("[P3] Changed report")]
        h.wake()
        ticket = h.ticket(1, A)
        h.cli("begin", ticket)
        with review.ledger() as db:
            self.assertEqual({x["finding"] for x in review.recheck(db, ticket)["checks"].values()},
                             {"[P2] Earlier blocker", "[P3] Changed report"})
            self.assertEqual(len(review.recheck(db, ticket, B)), 2)
            self.assertEqual(db.execute("select count(*) from reviews").fetchone()[0], 0)
        self.assertFalse(h.deliveries)

    def test_numbered_locations_and_unrecognized_or_mixed_format(self):
        title = "### 1. [Medium] Reads the wrong assignment"
        locations = "- **Locations:**\n  - server/main.ts:34\n  - test/sample.ts:8"
        other = "### 2. Low (P3) — Doc issue"
        report = f"Actionable findings\n{title}\n\n{locations}\n- **Details:** not needed here\n{other}"
        self.assertEqual(review.finding_index(report), [title + "\n" + locations, other])
        for extra in ("### Invalid title", "[P3] Another", "~~~\n### 3. [High] example\n~~~"):
            mixed = report + "\n" + extra
            self.assertEqual(review.finding_index(mixed), [mixed])

    def test_same_heading_changed_evidence_gets_a_different_key(self):
        h = self.h
        with review.ledger() as db:
            for n in (1, 2):
                report = f"Actionable findings\n[P2] Issue\nrevision {n}"
                db.execute("insert into review_history values(?,?,?,?,?)",
                           (1, A, review.comment_digest(report), "url", report))
                key, = review.previous_findings(db, 1, B)
                if n == 1:
                    first = key
                else:
                    self.assertNotEqual(key, first)

    def test_mixed_headers_never_omit_a_recognized_blocker(self):
        for source in [
            "[P2] app.ts:10 Missing check\n[P2] app.ts:20 Missing check",
            "[P1] Real\n~~~\n[P2] Fenced example\n~~~",
            "### 1. [Medium] First issue\n- **Location:** app.ts:5",
            "[P2] test\n[P1]",
        ]:
            for blocker in ("Blocking finding: verify guard", "Blocker: verify guard"):
                report = "Actionable findings\n" + source + "\n" + blocker
                with self.subTest(source=source, blocker=blocker):
                    self.assertIn(blocker, "\n".join(review.finding_index(report)))

    def test_numbered_severities_each_keep_their_locations(self):
        first = "### 1. [P1] First issue\n- **Location:** src/a.ts:2"
        second = "### 2. [P2] Another issue\n- **Location:** src/b.ts:9"
        self.assertEqual(review.finding_index("Actionable findings\n" + first + "\n" + second), [first, second])

    def test_operator_classification_excludes_only_the_matching_legacy_text(self):
        h = self.h
        for n, before in [(1, True), (2, False)]:
            h.comments[n] = [dict(user={"login": review.OWNER}, html_url="url",
                                  body=review.marker(A) + "\n" + text) for text in ("Prior review", "Changed review")]
            with review.ledger() as db:
                db.execute("insert into reviews values(?,?,?,?,?,0)", (n, A, "url", "Prior review", None))
            if before:
                h.cli("classify", str(n), A, "clean")
            with review.ledger() as db:
                review.posted(n, B, history=db)
            if not before:
                h.cli("classify", str(n), A, "clean")
            with review.ledger() as db:
                self.assertEqual([r["report"] for r in review.historical_reports(db, n, B)], ["Changed review"])

    def test_history_stays_in_observation_order(self):
        with review.ledger() as db:
            for sha in [D, C, B, A]:
                db.execute("insert into reviews values(?,?,?,?,?,0)", (1, sha, "url", "prior", "actionable"))
            self.assertEqual([r["sha"] for r in review.historical_reports(db, 1, "e"*40)], [D, C, B, A])

    def test_never_paused_supersession_restored_as_draft_still_gets_its_fix(self):
        h = self.h
        h.wake()
        h.save(1, A, "Actionable findings\n[P3] typo")
        h.pulls[1]["head"]["sha"] = B
        h.diffs[B] = h.diffs[A]
        h.wake()
        self.assertNotIn(f"fix-pr-1-{A}", h.deliveries)
        h.pulls[1]["head"]["sha"] = A
        h.pulls[1]["draft"] = True
        h.wake()
        h.wake()
        self.assertIn(f"fix-pr-1-{A}", h.deliveries)
        self.assertEqual(len(h.dispatches), 2)

    def test_unstructured_report_cannot_vanish(self):
        with review.ledger() as db:
            report = "Prior review\nParsing fails on a blank row"
            db.execute("insert into reviews values(?,?,?,?,?,0)", (1, A, "url", report, None))
            check, = review.previous_findings(db, 1, B).values()
            self.assertEqual(check["finding"], report)

    def test_changed_head_never_gets_a_stale_fix_and_restoration_is_idempotent(self):
        h = self.h
        h.wake()
        h.save(1, A, "Actionable findings\n[P3] app.ts:1 typo")
        h.pulls[1]["head"]["sha"] = B
        h.diffs[B] = h.diffs[A]
        h.wake()
        self.assertNotIn(f"fix-pr-1-{A}", h.deliveries)
        h.pulls[1]["head"]["sha"] = A
        h.wake()
        h.wake()
        self.assertIn(f"fix-pr-1-{A}", h.deliveries)
        self.assertEqual(len(h.dispatches), 2)

    def test_moved_while_routing(self):
        h = self.h
        h.wake()
        h.save(1, A, "Actionable findings\n[P3] docs/file.md:1 Typo")
        h.cli("publish-ready", h.dispatches[-1]["label"])
        def moved(path, pages=False):
            if path.endswith("/pulls/1"):
                return dict(h.pulls[1], head={"sha": B})
            return h.api(path, pages)
        with patch.object(review, "api", side_effect=moved):
            h.wake()
        self.assertNotIn(f"fix-pr-1-{A}", h.deliveries)
        h.wake()
        self.assertIn(f"fix-pr-1-{A}", h.deliveries)

    def test_group_counts_entire_assigned_diff(self):
        h = self.h
        h.wake()
        h.save(1, A, "Actionable findings\n[P2] Test")
        h.wake()
        h.pulls[1]["head"]["sha"] = B
        h.diffs[B] = [fixtures.edit(f"docs/{i}.md") for i in range(201)]
        with review.ledger() as db:
            h.enroll(db, 2, C, [fixtures.edit(f"docs/{i}.md") for i in range(200)])
        with self.assertRaisesRegex(RuntimeError, "800 lines"):
            h.wake(groups=[(1, 2)])
        self.assertIsNone(h.ticket(1, B))

    def test_endpoint_comparison_shows_reversals_and_renames_even_on_divergent_history(self):
        with tempfile.TemporaryDirectory() as d, contextlib.chdir(d):
            def git(*args):
                return subprocess.check_output(["git", "-c", "user.email=test@example.invalid", "-c",
                     "user.name=Fixture", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", *args],
                     stderr=subprocess.DEVNULL, text=True).strip()
            git("init", "-b", "main")
            Path("old.ts").write_text("v1")
            git("add", "old.ts")
            git("commit", "-m", "initial")
            base = git("rev-parse", "HEAD")
            Path("upstream.ts").write_text("required guard")
            git("add", "upstream.ts")
            git("commit", "-m", "guard")
            prior = git("rev-parse", "HEAD")
            git("switch", "-c", "revision", base)
            git("mv", "old.ts", "new.ts")
            git("commit", "-m", "renamed")
            current = git("rev-parse", "HEAD")
            self.assertEqual(set(review.incremental_paths(current, [prior])[prior]),
                             {"old.ts", "new.ts", "upstream.ts"})
            self.assertEqual(review.incremental_paths(base, [prior]), {})
            self.assertEqual(review.incremental_paths(current, [D]), {})
            self.assertIn(prior, review.incremental_paths(current, [D, prior]))
            self.assertIn(prior, review.incremental_paths(current, [prior, A, B, D]))
            refs = [prior]
            for i in range(4):
                git("commit", "--allow-empty", "-m", str(i))
                refs.append(git("rev-parse", "HEAD"))
            self.assertEqual(set(review.incremental_paths(refs[-1], refs[:-1])), set(refs[1:-1]))


if __name__ == "__main__":
    unittest.main()
