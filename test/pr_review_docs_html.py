"""Published HTML pages under docs/ are documentation, not an API change."""
import importlib.util
from pathlib import Path
import unittest


spec = importlib.util.spec_from_file_location(
    "pr_review", Path(__file__).resolve().parents[1] / "plugin/skills/agent-manager/pr_review.py")
review = importlib.util.module_from_spec(spec)
spec.loader.exec_module(review)


def edit(path, before="<p>old</p>", after="<p>See /api/events and /api/act/send.</p>"):
    return dict(filename=path, status="modified", additions=1, deletions=1, changes=2,
                patch=f"@@ -1 +1 @@\n-{before}\n+{after}")


class DocsHtmlTests(unittest.TestCase):
    def test_docs_html_with_example_api_paths_is_not_protected(self):
        result = review.classify_files([edit("docs/architecture.html"), edit("README.md")])
        self.assertEqual(result["protected"], [])
        self.assertEqual(result["uncertain"], [])

    def test_html_outside_docs_and_other_docs_files_still_fail_closed(self):
        for path in ("web/index.html", "docs/page.htm", "docs/page.js", "docs/nested/page.ts"):
            with self.subTest(path=path):
                self.assertTrue(review.classify_files([edit(path)])["protected"])


if __name__ == "__main__":
    unittest.main()
