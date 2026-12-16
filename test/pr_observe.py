"""Synthetic checks for the read-only PR inventory helper. No network, ledger, workers or credentials."""
from contextlib import ExitStack
import copy
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parents[1] / "plugin/skills/agent-manager"
sys.path.insert(0, str(HERE))
import pr_review as review
import pr_observe as obs

A, B, C = (c * 40 for c in "abc")


def pull(number=1, sha=A, *, draft=False, state="open"):
    return dict(number=number, state=state, draft=draft, head=dict(sha=sha), user=dict(login="anyone"))


def kinds(signal):
    return [(t["kind"], t["pr"]) for t in signal["transitions"]]


class Base(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        # Anything that could reach a service, a process or the review helper's transport fails the test.
        for name in ("api", "gh", "manager", "idea"):
            stack.enter_context(patch.object(review, name, side_effect=AssertionError(f"unexpected {name} call")))
        stack.enter_context(patch.object(socket.socket, "connect", side_effect=AssertionError("network")))
        stack.enter_context(patch.object(subprocess, "run", side_effect=AssertionError("subprocess")))
        self.root = Path(stack.enter_context(tempfile.TemporaryDirectory()))

    def baseline(self, *pulls):
        signal = obs.observe(list(pulls))
        self.assertEqual((signal["status"], signal["known"], signal["baseline"]), ("ok", True, True))
        return signal


class TransitionTests(Base):
    def test_first_observation_is_a_baseline_and_invents_nothing(self):
        signal = obs.observe([pull(1), pull(2, B)])
        self.assertEqual((signal["transitions"], signal["changed"], signal["baseline"], signal["previous"]),
                         ([], False, True, "none"))
        self.assertEqual(signal["inventory"], {"1": dict(sha=A, draft=False), "2": dict(sha=B, draft=False)})

    def test_each_transition_kind(self):
        before = self.baseline(pull(1), pull(2, draft=True), pull(3), pull(4))
        signal = obs.observe([pull(1), pull(2, draft=False), pull(3, draft=True), pull(4, B), pull(5, C)], before)
        self.assertEqual(kinds(signal), [("draft-to-ready", 2), ("ready-to-draft", 3), ("head-changed", 4), ("opened", 5)])
        self.assertEqual(signal["transitions"][2], dict(kind="head-changed", pr=4, sha=B, **{"from": A}))
        closed = obs.observe([pull(1)], before)
        self.assertEqual(kinds(closed), [("closed", 2), ("closed", 3), ("closed", 4)])
        self.assertEqual(signal["counts"], {"draft-to-ready": 1, "ready-to-draft": 1, "head-changed": 1, "opened": 1})
        self.assertTrue(signal["changed"] and not signal["baseline"] and signal["previous"] == "valid")

    def test_head_and_draft_change_together_report_both(self):
        before = self.baseline(pull(1, draft=True))
        signal = obs.observe([pull(1, B, draft=False)], before)
        self.assertEqual(kinds(signal), [("draft-to-ready", 1), ("head-changed", 1)])

    def test_non_open_entries_count_as_closed_not_as_invalid(self):
        before = self.baseline(pull(1), pull(2))
        signal = obs.observe([pull(1), pull(2, state="closed")], before)
        self.assertEqual((signal["status"], kinds(signal)), ("ok", [("closed", 2)]))

    def test_unchanged_input_is_stable_and_byte_identical(self):
        first = self.baseline(pull(1), pull(2, B))
        second = obs.observe([pull(2, B), pull(1)], first)  # order does not matter
        self.assertEqual((second["transitions"], second["changed"], second["fingerprint"]),
                         ([], False, first["fingerprint"]))
        self.assertEqual(second["inventory"], first["inventory"])
        again = obs.observe([pull(1), pull(2, B)], first)
        self.assertEqual(json.dumps(second, sort_keys=True), json.dumps(again, sort_keys=True))

    def test_transitions_are_not_repeated_when_the_new_signal_is_the_next_previous(self):
        first = self.baseline(pull(1))
        second = obs.observe([pull(1, B)], first)
        third = obs.observe([pull(1, B)], second)
        self.assertEqual((kinds(second), kinds(third), third["changed"]), ([("head-changed", 1)], [], False))

    def test_extra_pull_fields_do_not_matter_and_author_is_not_inventoried(self):
        a, b = pull(1), pull(1)
        b["user"], b["title"], b["labels"] = dict(login="someone else"), "x", [1]
        self.assertEqual(obs.observe([a])["fingerprint"], obs.observe([b])["fingerprint"])

    def test_transitions_and_inventory_are_bounded(self):
        before = self.baseline(*[pull(n) for n in range(1, 101)])
        moved = obs.observe([pull(n, B) for n in range(1, 101)], before)
        self.assertEqual((len(moved["transitions"]), moved["truncated"], moved["counts"]["head-changed"]),
                         (obs.MAX_TRANSITIONS, True, 100))
        closed = obs.observe([], before)
        self.assertEqual((closed["counts"], closed["truncated"]), ({"closed": 100}, True))
        self.assertLess(len(json.dumps(moved)), 40000)


class IncompleteInputTests(Base):
    def incomplete_cases(self):
        yield "pulls-unavailable", None
        yield "pulls-unavailable", {"not": "a list"}
        yield "invalid-pull", [pull(1), "junk"]
        yield "invalid-pull", [pull(1), dict(pull(2), draft=None)]
        yield "invalid-pull", [pull(1), dict(pull(2), head={})]
        yield "invalid-pull", [pull(1), dict(pull(2), head=dict(sha="abc"))]
        yield "invalid-pull", [pull(1), pull(True)]
        yield "invalid-pull", [pull(1), pull(0)]
        yield "invalid-pull", [pull(1), pull(10 ** 10)]
        yield "invalid-pull", [pull(1), dict(pull(2), state=None)]
        yield "duplicate-pr:#1", [pull(1), pull(1, B)]
        yield "pulls-truncated", [pull(n) for n in range(1, 102)]

    def test_incomplete_observation_keeps_the_last_good_inventory_and_reports_no_transition(self):
        before = self.baseline(pull(1), pull(2, draft=True))
        for reason, pulls in self.incomplete_cases():
            signal = obs.observe(pulls, before)
            self.assertIn(reason, signal["partial"], reason)
            self.assertEqual(signal["status"], "unavailable" if reason == "pulls-unavailable" else "partial")
            self.assertEqual((signal["transitions"], signal["changed"], signal["retained"], signal["known"]),
                             ([], False, True, True), reason)
            self.assertEqual((signal["inventory"], signal["fingerprint"]), (before["inventory"], before["fingerprint"]))

    def test_recovery_after_an_incomplete_run_compares_with_the_retained_inventory(self):
        before = self.baseline(pull(1), pull(2))
        gap = obs.observe(None, before)
        gap_again = obs.observe([pull(1), "junk"], gap)  # incomplete twice in a row
        back = obs.observe([pull(1, B), pull(3)], gap_again)
        self.assertEqual(kinds(back), [("head-changed", 1), ("closed", 2), ("opened", 3)])

    def test_incomplete_first_run_is_unknown_and_never_causes_opened_transitions_later(self):
        for reason, pulls in self.incomplete_cases():
            signal = obs.observe(pulls)
            self.assertEqual((signal["known"], signal["inventory"], signal["retained"], signal["transitions"]),
                             (False, {}, False, []), reason)
            later = obs.observe([pull(1), pull(2)], signal)
            self.assertEqual((later["previous"], later["baseline"], later["transitions"]),
                             ("unbaselined", True, []), reason)
            self.assertEqual(sorted(later["inventory"]), ["1", "2"])

    def test_empty_but_complete_list_is_a_real_baseline(self):
        empty = obs.observe([])
        self.assertEqual((empty["known"], empty["status"], empty["inventory"]), (True, "ok", {}))
        self.assertEqual(kinds(obs.observe([pull(7)], empty)), [("opened", 7)])


class PreviousValidationTests(Base):
    def bad_previous(self):
        good = self.baseline(pull(1), pull(2, B))

        def mutate(fn, refit=True):
            # Recompute the fingerprint so that only the mutated field can make the snapshot invalid.
            value = copy.deepcopy(good)
            fn(value)
            if refit and isinstance(value.get("inventory"), dict) and "known" in value:
                value["fingerprint"] = obs.fingerprint(value["known"], value["inventory"])
            return value

        yield "empty", {}
        yield "list", []
        yield "text", "text"
        yield "number", 5
        yield "version bool", mutate(lambda v: v.update(version=True))
        yield "version float", mutate(lambda v: v.update(version=2.0))
        yield "version string", mutate(lambda v: v.update(version="2"))
        yield "version old", mutate(lambda v: v.update(version=1))
        yield "repo", mutate(lambda v: v.update(repo="other/repo"))
        yield "no inventory", mutate(lambda v: v.pop("inventory"))
        yield "inventory list", mutate(lambda v: v.update(inventory=[]))
        yield "no fingerprint", mutate(lambda v: v.pop("fingerprint"), refit=False)
        yield "fingerprint case", mutate(lambda v: v.update(fingerprint=v["fingerprint"].upper()), refit=False)
        yield "fingerprint wrong", mutate(lambda v: v.update(fingerprint="0" * 64), refit=False)
        yield "fingerprint type", mutate(lambda v: v.update(fingerprint=5), refit=False)
        yield "tampered sha", mutate(lambda v: v["inventory"]["1"].update(sha=C), refit=False)
        yield "known string", mutate(lambda v: v.update(known="true"))
        yield "known int", mutate(lambda v: v.update(known=1))
        yield "known false with inventory", mutate(lambda v: v.update(known=False))
        for key in ("²", "٣", "01", "0", "-1", "1.0", " 1", "", "1" * 10, "x"):
            yield f"key {key!r}", mutate(lambda v, k=key: v["inventory"].update({k: dict(sha=A, draft=False)}))
        yield "entry list", mutate(lambda v: v["inventory"].update({"3": []}))
        yield "entry extra field", mutate(lambda v: v["inventory"]["1"].update(extra=1))
        yield "entry missing draft", mutate(lambda v: v["inventory"]["1"].pop("draft"))
        yield "draft none", mutate(lambda v: v["inventory"]["1"].update(draft=None))
        yield "draft int", mutate(lambda v: v["inventory"]["1"].update(draft=0))
        yield "sha short", mutate(lambda v: v["inventory"]["1"].update(sha="abc"))
        yield "sha upper", mutate(lambda v: v["inventory"]["1"].update(sha=A.upper()))
        yield "sha none", mutate(lambda v: v["inventory"]["1"].update(sha=None))
        yield "too many", mutate(lambda v: v.update(inventory={str(n): dict(sha=A, draft=False) for n in range(1, 102)}))

    def test_invalid_previous_never_raises_and_never_invents_transitions(self):
        for name, bad in self.bad_previous():
            signal = obs.observe([pull(1), pull(2), pull(3)], bad)
            self.assertEqual((signal["previous"], signal["transitions"], signal["changed"], signal["baseline"]),
                             ("invalid", [], False, True), name)
            self.assertEqual(sorted(signal["inventory"]), ["1", "2", "3"], name)  # a good observation re-baselines
            incomplete = obs.observe(None, bad)
            self.assertEqual((incomplete["previous"], incomplete["known"], incomplete["inventory"],
                              incomplete["transitions"]), ("invalid", False, {}, []), name)

    def test_valid_previous_round_trips_through_json(self):
        first = obs.observe([pull(1)])
        again = obs.observe([pull(1, B)], json.loads(json.dumps(first)))
        self.assertEqual((again["previous"], kinds(again)), ("valid", [("head-changed", 1)]))

    def test_arbitrary_json_values_do_not_raise(self):
        values = [None, True, 0, 1.5, "", "x", [], [[]], {}, {"version": []}, {"version": 2, "known": {}},
                  {"version": 2, "repo": review.REPO, "known": True, "inventory": {"1": {"sha": [], "draft": {}}},
                   "fingerprint": "0" * 64}]
        for value in values:
            self.assertEqual(obs.observe([pull(1)], value)["transitions"], [])


class NoPolicyTests(Base):
    def test_signal_has_only_inventory_fields(self):
        signal = obs.observe([pull(1)])
        self.assertEqual(sorted(signal), sorted(["version", "repo", "status", "partial", "known", "retained", "previous",
                                                 "baseline", "changed", "fingerprint", "inventory", "counts",
                                                 "transitions", "truncated"]))
        self.assertEqual(obs.KINDS, ("opened", "closed", "draft-to-ready", "ready-to-draft", "head-changed"))

    def test_source_has_no_ledger_or_action_policy(self):
        code = (HERE / "pr_observe.py").read_text().split('"""', 2)[2]
        for word in ("sqlite3", "ledger", "wake", "eligible", "check_rounds", "paused", "idea(", "manager(", "deliver"):
            self.assertNotIn(word, code, word)

    def test_draft_state_is_data_not_policy(self):
        self.assertEqual(obs.observe([pull(1, draft=True)])["inventory"], {"1": dict(sha=A, draft=True)})

    def test_observing_creates_no_file(self):
        before = sorted(p.name for p in self.root.iterdir())
        obs.observe([pull(1)], obs.observe([pull(1, B)]))
        self.assertEqual(sorted(p.name for p in self.root.iterdir()), before)


class LiveTests(Base):
    def test_live_collection_is_one_get_and_failures_mean_unknown(self):
        calls = []

        def fetch(path, pages):
            calls.append((path, pages))
            return [pull(1)]

        self.assertEqual(obs.collect_live(fetch), [pull(1)])
        self.assertEqual(calls, [(f"repos/{review.REPO}/pulls?state=open&per_page=100", True)])
        before = self.baseline(pull(1))
        for failure in (OSError("down"), ValueError("bad json"), KeyError("x"), TypeError("x"),
                        subprocess.CalledProcessError(1, "gh")):
            def broken(path, pages, failure=failure):
                raise failure
            self.assertIsNone(obs.collect_live(broken))
            self.assertEqual(obs.observe(obs.collect_live(broken), before)["retained"], True)


class CommandLineTests(Base):
    def command(self, *args):
        home = self.root / "home"
        home.mkdir(exist_ok=True)
        clean = {k: v for k, v in os.environ.items() if not k.startswith(("AM_", "CODEX_", "HERDR_", "CLAUDE"))}
        clean.update(HOME=str(home), TMPDIR=str(self.root), PYTHONDONTWRITEBYTECODE="1")
        # Popen: the fixture replaces subprocess.run to prove the observation itself starts nothing.
        proc = subprocess.Popen([sys.executable, "-I", "-B", str(HERE / "pr_observe.py"), *args], env=clean,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        out, err = proc.communicate(timeout=30)
        return subprocess.CompletedProcess(proc.args, proc.returncode, out, err)

    def write(self, name, value):
        path = self.root / name
        path.write_text(value if isinstance(value, str) else json.dumps(value))
        return str(path)

    def test_cli_chain_is_deterministic_one_line_and_writes_nothing(self):
        pulls = self.write("pulls.json", [pull(1), pull(2)])
        first = self.command("observe", "--pulls", pulls)
        self.assertEqual((first.returncode, first.stderr, first.stdout.count("\n")), (0, "", 1))
        self.assertEqual(first.stdout, self.command("observe", "--pulls", pulls).stdout)
        previous = self.write("previous.json", first.stdout)
        moved = self.write("moved.json", [pull(1, B), pull(3)])
        signal = json.loads(self.command("observe", "--pulls", moved, "--previous", previous).stdout)
        self.assertEqual(kinds(signal), [("head-changed", 1), ("closed", 2), ("opened", 3)])
        self.assertEqual(sorted(p.name for p in (self.root / "home").iterdir()), [])
        self.assertEqual(sorted(p.name for p in self.root.iterdir()), ["home", "moved.json", "previous.json", "pulls.json"])

    def test_cli_unreadable_inputs_are_reported_not_fatal_and_keep_the_inventory(self):
        good = self.write("previous.json", json.dumps(obs.observe([pull(1)])))
        out = self.command("observe", "--pulls", str(self.root / "missing.json"), "--previous", good)
        signal = json.loads(out.stdout)
        self.assertEqual((out.returncode, signal["status"], signal["retained"], signal["transitions"]),
                         (0, "unavailable", True, []))
        pulls = self.write("p.json", [pull(1)])
        for broken in ("{not json", "", "null"):
            out = self.command("observe", "--pulls", pulls, "--previous", self.write("b.json", broken))
            self.assertEqual((json.loads(out.stdout)["previous"], json.loads(out.stdout)["transitions"]), ("invalid", []))
        out = self.command("observe", "--pulls", pulls, "--previous", str(self.root / "gone.json"))
        self.assertEqual(json.loads(out.stdout)["previous"], "invalid")

    def test_cli_rejects_other_sources_and_ledger_options(self):
        self.assertNotEqual(self.command("observe").returncode, 0)
        self.assertNotEqual(self.command("observe", "--live", "--pulls", "p.json").returncode, 0)
        for option in ("--ledger", "--comments"):
            self.assertNotEqual(self.command("observe", "--pulls", "p.json", option, "x").returncode, 0)


if __name__ == "__main__":
    unittest.main()
