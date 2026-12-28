# Pause or resume a PR review

Only the current Main of the Project that reviews this app's repository may run these commands from its own session. That Project is named `Agent Manager` or `Project Atlas`. The tool also checks its ID when one is recorded, and it refuses if more than one Project has either name. Use the installed skill directory and the PR number. The optional --actor must resolve to the same caller. This is a local workflow check using shared credentials.

```sh
SKILL_DIR="${SKILL_DIR:-$HOME/.agents/skills/agent-manager}"
python3 "$SKILL_DIR/pr_review.py" pause NUMBER --reason "Review is on standby"
python3 "$SKILL_DIR/pr_review.py" status --verdicts
python3 "$SKILL_DIR/pr_review.py" resume NUMBER --reason "Ready for review"
```

A pause persists across new commits and worker changes. It stops new review dispatch, publication, fixes and merge handoff for that PR. A worker can still save its review. Resume reconciles published evidence and the next server poll processes eligible work. An uncertain earlier post can delay fixes and merge handoff while the current review proceeds. Verify the remote comment, ticket and worker state before recovering an interrupted claim. Resume never releases a separate review-round hold.
