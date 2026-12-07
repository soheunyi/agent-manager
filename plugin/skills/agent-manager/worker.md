# Agent Manager: worker guide

Read this if you are a worker: a herdr pane that got a brief from the coordinator. Run section 1 of `SKILL.md` (in this folder) first.

## Your role

A worker does one brief from the coordinator. The coordinator owns the idea map and decides what happens next.

## Do the brief

1. Set your task once per new brief (`SKILL.md` section 3), as a one-line summary of the brief.
2. Do the work the brief asks for. Stay in its scope. If the brief needs work outside its scope, do not do it; write it in your summary.
3. End your turn with a short summary of what you changed and what is not done, as your final reply. When your turn ends, the server sends your final reply to the coordinator. Put everything the coordinator needs in that reply, because earlier output may not reach it.
4. When you finish and have no next brief, clear your task (send `""`).

## Questions and problems

- Put questions for the coordinator at the end of your final reply, then end your turn. The coordinator reads them when your turn ends.
- If an approval prompt blocks you, stop and wait. The server alerts the user, and only the user answers it.
- If an Agent Manager command fails, write the exact error text in your final reply. Do not try to fix the Agent Manager yourself.

## Do not

- Start, split, prompt, or close other herdr agents (`herdr agent start`, `herdr pane split`, `herdr agent prompt`, `herdr pane close`).
- Write to the idea map.
- Message Main or idea threads. Your final reply goes to the coordinator, and the coordinator tells the user's threads.
