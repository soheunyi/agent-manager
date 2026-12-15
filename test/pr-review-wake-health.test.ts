import { execFileSync } from "node:child_process";
import { it } from "vitest";

it("compacts wake health JSON without changing its contents or escaping", () => {
  execFileSync("python3", ["-I", "-B", "-c", String.raw`
import io, json, sys, tempfile
from pathlib import Path
from contextlib import redirect_stdout
from unittest.mock import patch

sys.path.insert(0, "plugin/skills/agent-manager")
import pr_review as review

health = {
    "workstream": {"id": "ws", "name": "Agent Manager"},
    "workers": [
        dict(id=str(i), ref=f"w1:p{i}", kind="codex", label=f"review-pr-{i}-ticket",
             idea="usage", status="blocked" if i == 1 else "working",
             lastActivityAt=1797321600000, resume=None, pane=None)
        for i in range(1, 6)
    ],
    "threads": [dict(ref="owner", title='Résumé: "a, b"\nnext', place="idea",
                     status="idle", queued=1, oldestQueuedAt=1797321600000)],
    "problems": [dict(kind="worker-blocked", agent="w1:p1", detail="waiting for approval")],
    "prReviewWake": "Use the every-wake command in coordinator.md.",
    "usage": [dict(provider=p, headroom=50, windows=[], plan=None, updatedAt=1797321600000,
                   stale=False, note=None, authError=None) for p in ("claude", "codex", "agy")],
    "peerDigest": "abc123",
    "dispatchQueue": [],
}
old = json.dumps(health) + "\n"
out = io.StringIO()
with tempfile.TemporaryDirectory() as tmp, patch.object(review, "ROOT", Path(tmp)), review.ledger() as db:
    with patch.object(review, "idea", return_value=health), patch.object(review, "api", return_value=[]), \
         patch.object(review, "check_account"), redirect_stdout(out):
        review.wake(db, "coordinator")
actual = out.getvalue()
assert json.loads(actual) == json.loads(old)
assert actual == json.dumps(json.loads(old), separators=(",", ":")) + "\n"
assert len(actual.encode()) < len(old.encode())
`]);
});
