"""Merges wait for the user only for stored data, the approval rules or an unreadable diff."""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "plugin/skills/agent-manager"))
from pr_approval import GATE_PATHS, REASONS, approval_question, approval_reasons


def edit(path, before="old", after="new", **fields):
    return dict(dict(filename=path, status="modified", additions=1, deletions=1, changes=2,
                     patch=f"@@ -1 +1 @@\n-{before}\n+{after}"), **fields)


class Scope(unittest.TestCase):
    def test_merges_without_a_question(self):
        for file in [
            edit("server/main.ts"),
            edit("server/routes/xRoutes.ts", 'p === "/api/old"', 'p === "/api/new"'),
            edit("shared/types.ts", "oldField: string;", "newField: string;"),
            edit("test/old.test.ts"),
            edit("test/migrate.test.ts", "x", 'db.exec("DROP TABLE a")'),
            edit("server/a.ts", "x", "if(typed?.type===other)"),
            edit("server/a.ts", "x", 'db.exec("CREATE TABLE IF NOT EXISTS a(x)")'),
            edit("server/a.ts", "x", "// DROP TABLE a"),
            edit("server/a.ts", "x", "if (user_version === 2) return;"),
            edit("docs/a.md", "x", "DROP TABLE a"),
            edit("docs/a.png", patch=None),
            edit("plugin/a.d.mts"),
            edit("server/b.ts", previous_filename="server/a.ts", status="renamed", patch=None,
                 additions=0, deletions=0, changes=0),
        ]:
            self.assertEqual(approval_reasons([file]), [], file)

    def test_asks_about_stored_data(self):
        for line in ['db.exec("DROP TABLE a")', "ALTER TABLE a ADD b", "alter table a rename to b",
                     "PRAGMA user_version=3;", "migrateRegistry(db);", 'db.exec("delete from messages")',
                     'fs.rmSync(path.join(root,"registry.db"))', "/* old */ DROP TABLE a"]:
            self.assertEqual(approval_reasons([edit("server/a.ts", "x", line)]), ["existing-data"], line)
            self.assertEqual(approval_reasons([edit("server/a.ts", line, "x")]), ["existing-data"], line)
        self.assertEqual(approval_reasons([edit("scripts/identity-migrate.ts")]), ["existing-data"])
        self.assertEqual(approval_reasons([edit("server/a.ts", "x", "DROP TABLE a", previous_filename="test/a.ts",
                                                status="renamed")]), ["existing-data"])
        for path in ("test/a.test.ts", "docs/old.md"):
            self.assertEqual(approval_reasons([edit(path, "DROP TABLE a", "x", previous_filename="server/a.ts",
                                                    status="renamed")]), ["existing-data"])
        self.assertEqual(approval_reasons([edit("test/migrate.test.ts", previous_filename="server/migrate.ts",
                                                status="renamed")]), ["existing-data"])
        self.assertEqual(approval_reasons([edit("server/a.ts", "x", "rmSync(temp,{recursive:true})")]), [])

    def test_asks_about_the_gate_itself(self):
        root = Path(__file__).resolve().parents[1]
        for path in GATE_PATHS:
            self.assertTrue((root / path).is_file(), path)
            self.assertEqual(approval_reasons([edit("docs/a.md"), edit(path)]), ["approval-rules"])
            self.assertEqual(approval_reasons([edit("server/x.ts", previous_filename=path, status="renamed")]), ["approval-rules"])

    def test_asks_when_the_diff_is_not_visible(self):
        for files in [None, [], [edit("docs/a.md")] * 300, [edit("server/a.ts", patch=None)],
                      [edit("server/a.ts", truncated=True)], [edit("server/a.ts", additions=9)],
                      *([edit("server/a.ts", **{**dict(additions=0, deletions=0, changes=0, patch=None), **odd})] for odd in
                        [dict(truncated=True), dict(patch_truncated=True), dict(additions=10, deletions=5), dict(patch="x")])]:
            self.assertEqual(approval_reasons(files), ["unreadable-diff"])

    def test_question_fits_the_notice_and_keeps_the_exact_lines(self):
        text = approval_question(12345, "f" * 16, sorted(REASONS))
        self.assertLessEqual(len(text), 1000)
        for word in ("approve", "decline"):
            self.assertIn(f"‘{word} #12345 {'f' * 16}’", text)


if __name__ == "__main__":
    unittest.main()
