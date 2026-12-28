"""Disposable repositories and the existing mocked review workflow only."""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import pr_review_policy_132 as f

review = f.review


class Focus(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.addCleanup(os.chdir, os.getcwd())
        os.chdir(tmp.name)
        self.git("init", "-q")
        self.base = self.commit("README.md", "intro")
        self.git("update-ref", "refs/remotes/origin/main", self.base)
        self.name = "web/src/title.css"
        self.old = self.commit(self.name, "one\ntwo\nthree\nfour\nfive")
        self.head = self.commit(self.name, "one\ntwo\nthree\nfour\nsix")

    def git(self, *args):
        return subprocess.check_output(["git", "-c", "user.name=test", "-c", "user.email=test@example.invalid",
                                        "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", *args],
                                       text=True).strip()

    def commit(self, name, text):
        p = Path(name)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text + "\n")
        self.git("add", name)
        self.git("commit", "-qm", "example")
        return self.git("rev-parse", "HEAD")

    def test_local_gate(self):
        check = review.small_followup
        self.assertTrue(check(self.base, self.old, self.head))
        self.assertFalse(check(self.base, self.head, self.old))
        self.assertFalse(check(self.base, "c"*40, self.head))
        self.assertFalse(check(self.base, self.head, self.commit("docs/more.md", "scope")))
        self.git("update-ref", "refs/remotes/origin/main", self.head)
        self.assertFalse(check(self.base, self.old, self.head))

    def test_sensitive_or_large_delta(self):
        for term in ("delete", "permission", "security", "approval", "unsaved", "auth", "write",
                     "one\n" * 135):
            new = self.commit(self.name, "one\ntwo\nthree\nfour\n" + term)
            self.assertFalse(review.small_followup(self.base, self.old, new))

    def test_sensitive_change_reverted_in_delta_still_requires_whole_review(self):
        prior = self.commit(self.name, "one\ntwo\nthree\nfour\npermission")
        head = self.commit(self.name, "one\ntwo\nthree\nfour\nsix")
        self.assertFalse(review.small_followup(self.base, prior, head))

    def test_mixed_group_and_second_opinion_default(self):
        tickets = [(1, self.head, self.base, "one", "light"), (2, self.head, self.base, "two", "full")]
        plain = review.review_brief(tickets)
        self.assertNotIn("Focus candidate", plain)
        mixed = review.review_brief(tickets, {"one", "two"}, focus={"one": self.old})
        self.assertEqual(mixed.count("Focus candidate"), 1)
        self.assertNotIn("Focus candidate", mixed.split("PR #2,")[1])
        self.assertEqual(mixed.count(" recheck "), 2)
        self.assertIn("npm run build", mixed)

    def test_large_sensitive_review_prioritizes_delta_without_reducing_coverage(self):
        h = f.WorkflowTests()
        h.setUp()
        self.addCleanup(h.doCleanups)
        with review.ledger() as db:
            h.enroll(db, 1, self.old, [f.edit("web/src/research/store.ts")])
        h.pulls[1]["base"]["sha"] = self.base
        h.wake()
        first = h.dispatches[-1]["brief"]
        self.assertIn("typing during save", first)
        self.assertNotIn("prior endpoint", first)
        h.save(1, self.old, "Actionable findings\n[P2] store.ts:1 lost edits\nCoverage: complete\n"
                            "Trace: type -> delayed save -> draft lost at store.ts:1")
        h.wake()
        h.pulls[1]["head"]["sha"] = self.head
        h.diffs[self.head] = h.diffs[self.old]
        h.wake()
        brief = h.dispatches[-1]["brief"]
        self.assertIn("Full coverage with prior endpoint " + self.old, brief)
        self.assertIn("--source " + self.old, brief)
        self.assertNotIn("lost edits", brief)
        self.assertIn("every sensitive path end to end", brief)
        self.assertNotIn("Focus candidate", brief)
        with review.ledger() as db:
            job = dict(pr=1, sha=self.head, base=self.base)
            info = dict(review.classify_files(h.diffs[self.head]), lines=2644, protected=["api-surface"])
            prior = review.reviewed_pin(db, job, info)
            self.assertEqual(prior, self.old)
            self.assertIsNone(review.focus_pin(db, job, info, prior))
            with patch.object(review, "review_lines", return_value=["Coverage: complete", "[P2] lost edits"]):
                self.assertIsNone(review.reviewed_pin(db, job, info))

    def test_receipt_and_brief(self):
        h = f.WorkflowTests()
        h.setUp()
        self.addCleanup(h.doCleanups)
        with review.ledger() as db:
            h.enroll(db, 1, self.old, [f.edit(self.name)])
        h.pulls[1]["base"]["sha"] = self.base
        h.wake()
        self.assertNotIn("Focus candidate", h.dispatches[-1]["brief"])
        h.save(1, self.old, "Actionable findings\n[P3] title.css:1 wrapping\nCoverage: complete\nTrace: resize -> wrapping -> clipped at title.css:1")
        h.wake()
        h.pulls[1]["head"]["sha"] = self.head
        h.diffs[self.head] = h.diffs[self.old]
        h.wake()
        brief = h.dispatches[-1]["brief"]
        self.assertIn("Focus candidate from " + self.old, brief)
        self.assertIn("recheck ", brief)
        self.assertNotIn("wrapping", brief)
        self.assertIn("entire three-dot diff", brief)
        with review.ledger() as db:
            info = review.classify_files(h.diffs[self.head])
            job = dict(pr=1,sha=self.head,base=self.base)
            self.assertIsNone(review.reviewed_pin(db, dict(job,base=f.BASE), info))
            self.assertIsNone(review.focus_pin(db, job, dict(info,protected=["existing-test"]), self.old))
            self.assertIsNone(review.reviewed_pin(db, job, dict(info,lines=None)))
            for body in ("[P2] hidden in other tab", "[P3] approval button", "unclear impact"):
                with patch.object(review, "historical_reports", return_value=review.historical_reports(db, 1, self.head) + [dict(sha=f.A, report=body)]):
                    self.assertIsNone(review.focus_pin(db, job, info, self.old))
            db.execute("update review_checks set digest=null")
            self.assertIsNone(review.reviewed_pin(db, job, info))
        with self.assertRaisesRegex(ValueError, "graded findings"):
            h.save(1, self.head, "No findings\n[P2] lost changes")


if __name__ == "__main__":
    unittest.main()
