"""Main can always answer: the same link keeps its code, another link gets a new one. No network or real refs."""
import unittest

import server_merge as base
from pr_approval import REASONS, approval_question, approval_reasons
from server_merge import HEAD, fixture, merge, r


class MainAnswers(unittest.TestCase):
    def setUp(self):
        m = self.m = base.Merges()
        m.setUp()
        self.addCleanup(m.doCleanups)
        self.link = "link-1"
        self.answers = {}  # What the user typed, by the code it names.
        self.to_main = []
        self.main_up = True
        self.idea_up = True
        frame = m.frame

        def serve(op, **fields):
            if op == "owner" and fields.get("main"):
                return dict(m.identity, main=self.link)
            if op == "notice" and "main" in fields:
                if fields["main"] != self.link or not self.main_up:
                    return {}
                self.to_main.append((fields["nonce"], fields["text"]))
                return {"ok": True}
            if op == "notice" and not self.idea_up:
                return {"ok": False}
            if op == "approval":
                said = self.answers.get(fields["nonce"], {})
                chats = ["idea"] + (["main"] if fields["main"] and fields["main"] == self.link else [])
                found = [said[chat] for chat in chats if chat in said]
                if found:
                    return dict(decision="denied" if "denied" in found else "approved", at=fields["issued"], id="one")
                return {"renew": True} if self.link and self.link != fields["main"] else {}
            return frame(op, **fields)

        m.actor = m.h.actor = r._ReviewRuntime("local", "ws", m.actor.generation, serve)
        m.protect()

    def run_pass(self):
        merge.run(self.m.actor)
        return self.m.row()["state"]

    def code(self):
        return self.m.row()["nonce"]

    def say(self, chat, decision, code=None):
        self.answers.setdefault(code or self.code(), {})[chat] = decision

    def test_both_chats_get_the_same_two_lines_once(self):
        self.run_pass()
        self.assertEqual(len(self.m.notices), 1)
        self.assertEqual(self.to_main, [(self.code(), self.m.notices[0]["text"])])
        for word in ("approve", "decline"):
            self.assertIn(f"‘{word} #1 {self.code()}’", self.to_main[0][1])

    def test_the_same_main_answers_with_the_same_code(self):
        code = self.code()
        for _ in range(3):  # A restart changes nothing that the merge pass can see.
            self.assertEqual(self.run_pass(), "waiting")
        self.assertEqual(self.code(), code)
        self.say("main", "approved")
        self.assertEqual(self.run_pass(), "merged")
        self.assertEqual(len(self.m.calls), 1)

    def test_another_main_gets_one_new_code_and_the_old_one_is_dead(self):
        old = self.code()
        self.link = "link-2"
        self.assertEqual(self.run_pass(), "waiting")
        self.assertNotEqual(self.code(), old)
        self.say("main", "approved", old)
        self.say("idea", "approved", old)
        self.assertEqual(self.run_pass(), "waiting")
        self.assertEqual([nonce for nonce, _ in self.to_main], [old, self.code()])
        self.assertEqual(len(self.m.notices), 2)
        self.assertIn("replaces the earlier one", self.to_main[1][1])
        self.say("main", "approved")
        self.assertEqual(self.run_pass(), "merged")

    def test_an_answer_in_the_idea_chat_counts_before_a_new_code_is_made(self):
        for decision, state in (("denied", "denied"), ("approved", "merged")):
            with self.subTest(decision=decision):
                self.setUp()
                self.say("idea", decision)
                self.link = "link-2"
                self.assertEqual(self.run_pass(), state)
                self.assertEqual(len(self.to_main), 1)

    def test_no_new_code_while_main_is_missing(self):
        code = self.code()
        self.link = ""
        self.run_pass()
        self.assertEqual(self.code(), code)
        self.say("idea", "approved")
        self.assertEqual(self.run_pass(), "merged")

    def test_a_request_from_before_this_rule_gets_one_new_code(self):
        old = self.code()
        with r.ledger() as db:
            db.execute("drop table merge_mains")
        self.say("main", "approved", old)
        self.assertEqual(self.run_pass(), "waiting")
        new = self.code()
        self.assertNotEqual(new, old)
        self.assertEqual(self.run_pass(), "waiting")
        self.assertEqual(self.code(), new)
        self.assertEqual(self.m.calls, [])

    def test_a_decline_is_never_asked_again_for_the_same_commit(self):
        self.say("main", "denied")
        self.assertEqual(self.run_pass(), "denied")
        for change in (lambda: setattr(self, "link", "link-2"), lambda: self.m.identity.update(generation=2)):
            change()
            self.assertEqual(self.run_pass(), "denied")
        for draft in (True, False):
            self.m.pull["draft"] = draft
            self.m.observe()
            self.assertEqual(self.run_pass(), "denied")
        self.assertEqual((len(self.m.notices), len(self.to_main), self.m.calls), (1, 1, []))
        self.m.pull["draft"] = True
        self.m.pull["head"]["sha"] = fixture.B
        self.m.observe()
        self.assertIsNone(self.m.row())

    def test_a_decline_during_the_checks_stops_the_merge(self):
        self.say("main", "approved")
        self.m.during = lambda: self.say("main", "denied")
        self.assertEqual(self.run_pass(), "denied")
        self.assertEqual(self.m.calls, [])

    def test_a_new_commit_needs_a_new_answer(self):
        self.say("main", "approved")
        self.m.during = lambda: self.m.pull["head"].update(sha=fixture.B)
        merge.run(self.m.actor)
        self.assertIsNone(self.m.row())
        self.assertEqual(self.m.calls, [])

    def ask_again(self):
        with r.ledger() as db:
            db.execute("delete from server_merges")
        self.to_main.clear()
        self.m.notices.clear()

    def test_a_question_that_missed_main_is_sent_later_with_the_same_code(self):
        self.ask_again()
        self.main_up = False
        self.assertEqual(self.run_pass(), "waiting")
        code = self.code()
        self.main_up = True
        self.run_pass()
        self.run_pass()
        self.assertEqual([nonce for nonce, _ in self.to_main], [code])
        self.assertEqual(len(self.m.notices), 1)

    def test_the_idea_chat_gets_a_missed_question_later_once(self):
        self.ask_again()
        self.idea_up = False
        self.run_pass()
        self.assertEqual(self.m.notices, [])
        self.idea_up = True
        self.run_pass()
        self.run_pass()
        self.assertEqual(len(self.m.notices), 1)
        self.assertEqual(len(self.to_main), 1)

    def test_a_question_that_reached_nobody_goes_to_the_main_that_leads_later(self):
        for first in ("", "link-1"):
            with self.subTest(first=first):
                self.setUp()
                self.ask_again()
                self.idea_up = self.main_up = False
                self.link = first
                self.assertEqual(self.run_pass(), "new")
                self.assertEqual(self.run_pass(), "new")
                self.main_up = True
                self.link = "link-2"
                self.assertEqual(self.run_pass(), "waiting")
                code = self.code()
                self.assertEqual([nonce for nonce, _ in self.to_main], [code])
                self.assertNotIn("replaces", self.to_main[0][1])  # Nobody saw the earlier code.
                self.idea_up = True
                self.run_pass()
                self.run_pass()
                self.assertEqual((len(self.m.notices), self.code()), (1, code))
                self.say("main", "approved")
                self.assertEqual(self.run_pass(), "merged")

    def test_an_unsent_question_from_before_this_rule_is_asked(self):
        for link in ("link-1", ""):
            with self.subTest(link=link):
                self.setUp()
                self.ask_again()
                self.idea_up = self.main_up = False
                self.run_pass()
                with r.ledger() as db:
                    db.execute("drop table merge_mains")
                self.idea_up = self.main_up = True
                self.link = link
                self.assertEqual(self.run_pass(), "waiting")
                self.run_pass()
                self.assertEqual((len(self.m.notices), len(self.to_main)), (1, 1 if link else 0))

    def test_a_late_copy_also_says_that_it_replaces_the_earlier_code(self):
        self.idea_up = False
        self.link = "link-2"
        self.run_pass()
        self.idea_up = True
        self.run_pass()
        self.assertEqual(len(self.m.notices), 2)
        self.assertIn("replaces the earlier one", self.m.notices[1]["text"])

    def test_another_owner_also_gets_a_code_that_says_it_replaces_the_earlier_one(self):
        self.m.identity.update(generation=2)
        self.assertEqual(self.run_pass(), "waiting")
        self.assertEqual(len(self.to_main), 2)
        self.assertIn("replaces the earlier one", self.to_main[1][1])

    def test_a_change_to_the_stored_link_needs_the_user(self):
        self.assertEqual(approval_reasons([fixture.edit("server/mainBinding.ts")]), ["approval-rules"])

    def test_the_longest_new_question_fits_the_notice(self):
        text = approval_question(12345, "f" * 16, sorted(REASONS), True)
        self.assertLessEqual(len(text), 1000)

    def test_main_can_answer_when_the_idea_chat_cannot_be_woken(self):
        self.ask_again()
        self.idea_up = False
        self.assertEqual(self.run_pass(), "waiting")
        self.say("main", "approved")
        self.assertEqual(self.run_pass(), "merged")
        self.assertEqual(self.m.calls, [dict(sha=HEAD, merge_method="merge")])


if __name__ == "__main__":
    unittest.main()
