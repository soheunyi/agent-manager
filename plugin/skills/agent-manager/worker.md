# Worker guide

Use `SKILL.md` §1 first. Leave the Agents map to the persistent agent that owns the work. Work only on your assigned brief.

When implementing changes in the Project Atlas repository (earlier Agent Manager), follow “Choosing tests during implementation” in its `AGENT_README.md`. If the brief is a PR review, follow step 2 of “Change this repository through a pull request” there: read the whole difference at the given SHA, and change no file, branch or PR.

1. Report the task once per brief using §3. When finished with no next brief, clear it with `""`.
2. If an approval blocks you, stop and wait. The server alerts the user. Only the user can answer.
   If a run needs the user's permission for a machine or resource and neither the brief nor the project's instructions give it, do not start the run or choose another resource. End with one question that names the task and one specific machine or resource you recommend. The persistent agent handles it.
3. End your turn with a short final reply for the persistent agent that owns the work. Include changes, checks, unfinished or out-of-scope work, any finding that could affect other work, with its evidence, and any exact Project Atlas errors, excluding secrets. Put questions last. The server forwards this reply and earlier output may be missing.

Never start, split, prompt or close Herdr agents, edit the map, message Main or connected chats, or try to repair Project Atlas after a command fails.
