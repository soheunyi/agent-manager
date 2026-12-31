# Pause or resume a PR review (retired)

The server no longer reviews or merges PRs. Follow “Change this repository through a pull request” in `AGENT_README.md` instead. To stop a PR now, keep it a draft or tell Main to hold it.

These commands stay for recovery and for a return to the earlier automation. They change only the local review ledger. Only the current Main of the Project named `Agent Manager` or `Project Atlas` can run them, from its own session.

```sh
SKILL_DIR="${SKILL_DIR:-$HOME/.agents/skills/agent-manager}"
python3 "$SKILL_DIR/pr_review.py" status --verdicts
python3 "$SKILL_DIR/pr_review.py" pause NUMBER --reason "Review is on standby"
python3 "$SKILL_DIR/pr_review.py" resume NUMBER --reason "Ready for review"
```

A pause stays in the ledger across new commits. Resume never releases a separate review-round hold. Never edit the ledger by hand.
