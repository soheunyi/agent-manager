"""Which merges wait for the user. The default is to merge after a clean independent review.

The user does not follow implementation details, so a question about tests, API names or file types gets a
blind yes. Ask only where the user would lose something: existing stored data, or control over merges.
Everything else is the reviewer's job. That includes a hidden diff in a test or another file type, and the server
modules that start reviews (serverReviewHost.ts, localReviewService.ts, reviewRuntime.ts). pr_review.py still picks the review depth from its own, wider rules.
"""
import re
from pathlib import Path

from pr_review import COMMENT_PREFIX, TEST, changed_lines

# A change here could let later changes merge unreviewed or without the user. The code that finds the user's chat
# log (server/*Idea*.ts, server/localTrial.ts) is left to the reviewer because it changes often for other reasons.
GATE_PATHS = {"plugin/skills/agent-manager/pr_approval.py", "plugin/skills/agent-manager/pr_merge.py",
              "plugin/skills/agent-manager/pr_integration.py", "plugin/skills/agent-manager/pr_runtime.py",
              "plugin/skills/agent-manager/pr_review.py",
              "server/mainBinding.ts", "server/mergeApproval.ts", "server/mergeQueue.ts"}
REASONS = {
    "approval-rules": "it changes how merges are reviewed or when they need the user's approval",
    "existing-data": "it can change or delete data that is already stored",
    "unreadable-diff": "GitHub does not show all of its code, so it could not be checked for the two cases above",
}
CODE = set(COMMENT_PREFIX) | {".mts", ".cts", ".cjs", ".sql"}
MIGRATION_PATH = re.compile(r"migrat", re.I)
# A new table leaves stored data alone. This is a text check: a shorter retention time or a broad UPDATE passes it.
DATA_LINE = re.compile(r"\b(?:(?:alter|drop)\s+table|delete\s+from|rename\s+to|user_version\s*=(?!=)|migrat\w*\s*\(|"
                       r"(?:rmSync|unlinkSync|rmtree|rm\s+-rf?)\b.*(?:\.db\b|\.config/agent-manager))", re.I)


def approval_reasons(files):
    """Sorted REASONS keys for one GitHub comparison. Empty means a clean review is enough."""
    if not isinstance(files, list) or not 0 < len(files) < 300:  # Compare caps the file list at 300.
        return ["unreadable-diff"]
    reasons = set()
    for file in files:
        names = [n for n in (file["filename"], file.get("previous_filename")) if n]
        if GATE_PATHS & set(names):
            reasons.add("approval-rules")
        # Both paths count: code moved into the tests or docs stops running.
        code = [n for n in names if Path(n).suffix.lower() in CODE and not TEST.search(n)]
        if not code:
            continue
        if any(MIGRATION_PATH.search(n) for n in code):
            reasons.add("existing-data")
        lines = changed_lines(file)
        if lines is None or file.get("truncated") or file.get("patch_truncated"):
            # Only a pure rename or an empty file has no patch and hides nothing.
            hidden = any(file.get(key) for key in ("patch", "truncated", "patch_truncated"))
            if hidden or [file.get(key) for key in ("additions", "deletions", "changes")] != [0, 0, 0]:
                reasons.add("unreadable-diff")
            continue
        comment = COMMENT_PREFIX.get(Path(code[0]).suffix.lower(), "//")
        if any(DATA_LINE.search(line) for line in lines if not line.startswith((comment, "* "))):
            reasons.add("existing-data")
    return sorted(reasons)


def approval_question(number, nonce, reasons, replaces=False):
    why = "; ".join(REASONS[r] for r in reasons)
    code = f"#{number} {nonce}"
    new = "This code replaces the earlier one, which cannot be used in the current Main chat. " if replaces else ""
    return (f"PR #{number} waits for the user's merge approval because {why}. {new}Tell the user in one or two plain "
            "sentences what they would notice or could lose, without implementation details, and what you recommend. "
            f"Then ask for exactly one line, in the Idea chat that owns the PR or in the current Main chat: ‘approve {code}’ "
            f"or ‘decline {code}’. A decline in either chat wins. The code stays valid after a server restart. "
            "An agent cannot approve for the user.")
