# Advisory board: plan

> **Retired (2026-12-14):** The Advisory Board feature, routes, snapshot fields, and UI were removed. Existing board SQLite tables in `registry.db` are preserved untouched. This document is kept for historical reference only.

Status: draft, 2026-12-04. Decisions come from an interview with the user (Q1 to Q21). Nothing is built yet.

## Goal

The user talks with 2 or 3 advisors at once, like a meeting with real advisors. Each advisor has its own
perspective. The advisors talk to the user and to each other in a natural way: not every advisor answers
every remark; an advisor speaks when it has something to add, and can ask another advisor a direct question.

Today the user can only chat with one agent at a time.

## Decisions

| # | Topic | Decision |
|---|---|---|
| Q2 | Big questions | "Around the table": every advisor answers blind (does not see the others), then the answers show side by side. |
| Q3 | Perspective | Role and model differ: each seat has a role text and a different model (Claude, Codex, Gemini). |
| Q4 | Where advisors run | herdr panes. Messages go in with `herdr agent prompt`. The user's 1:1 chat with an advisor is typing into its pane. |
| Q5 | 1:1 side chats | Private. On the user's request, the advisor posts a short summary to the board. |
| Q6 | Who runs the flow | The Agent Manager server. No orchestrator involvement. |
| Q8 | How answers reach the server | Explicit post: the advisor runs one command (`board reply`). If its turn ends with no post, the board shows "no answer". |
| — | What advisors see of each other | Final answers only. Never tool calls or reasoning. |
| Q9 | Lifetime | One standing board per workstream. Advisors keep their sessions across topics and can read the workstream's idea map and findings. |
| Q10 | Powers | Read only (code, papers, web, idea map, read-only checks), plus proposing an idea to the map (pending the user's approval, with a reason). No edits, no workers. |
| Q11 | Roles | Preset panel that the user can edit in the page: Skeptic, Theorist, Big Picture (see "Preset roles"). A Pragmatist seat can be added by editing roles. |
| Q12/Q14 | Rebuttal guards | Advisors hold their position unless another answer brings a new fact or argument, and name what changed their mind. Each reply that responds to another advisor ends with a stance: held, refined or changed. |
| Q13 | Addressing | A message goes to the board; `@skeptic` addresses one advisor. The others see that exchange (final text) the next time they take part. |
| Q15 | Synthesis | "Synthesize" button: a fresh headless agent (not an advisor) writes where the advisors agree, where they split, and the open decisions. |
| Q16 | Hand-off | Buttons only: "Send to Main" (queues to the Main thread) and "Save as finding" (on an idea the user picks). |
| Q17 | Models | Fixed model per seat. If a seat's provider has under 10% left, the board warns; it does not swap the model (a swap loses the advisor's memory). |
| Q18 | Topics | A board has topics. Advisors keep one memory; each prompt names the topic. |
| Q19/Q21 | Floor control | Open conversation by default. Who speaks next is decided by "inner thoughts" (below). A speaker may `@ask` another advisor, which gives that advisor the floor directly. |
| Q20 | Layout | Chat timeline (labeled bubbles, @asks as replies). An around-the-table round shows as one side-by-side block in the timeline. |

## Preset roles

- Skeptic: finds holes, asks for evidence, checks feasibility and cost (it also covers the practical
  questions, since the preset panel has no Pragmatist).
- Theorist: rigor, assumptions, related work, whether the argument holds.
- Big Picture: significance. Does this matter, who in the field would care and how many, how it fits
  current trends and open problems, and what would make it more interesting to a wider audience.

## Conversation model

Two modes in a topic:

1. Open conversation (default). After each new message (from the user or an advisor):
   - If the message has an `@ask` (or the user's `@name`), that advisor speaks next.
   - Else run the inner-thoughts step: for each advisor that did not just speak, one cheap headless call
     gets the advisor's role, the topic thread (final texts only) and returns a private thought and an urge
     score from 1 to 5. The advisor with the highest score of 4 or more speaks. Ties: the advisor who spoke
     least recently. No score of 4 or more: silence; the board waits for the user.
   - The speaker runs a real turn in its pane and posts with `board reply`.
   - Cap: 6 advisor speeches after one user message. Then the board waits for the user.
   - A new user message during a chain goes next; the chain restarts from it.
2. Around the table (button). Every advisor gets the user's message without the others' answers for this
   round, answers, and posts. The block shows when all have posted or have timed out.

Thoughts and urge scores are hidden from the other advisors. The user can expand them in the page.

Why inner thoughts and not a moderator: a model that predicts the next speaker in a group chat does about
as well as chance unless someone is named directly (Hilgert and Niehues, ICNLSP 2025). The Inner Thoughts
framework, where each agent rates its own wish to speak, did better on turn fit and coherence
(Liu et al., arXiv 2501.00383).

Cost per step in open conversation: up to 3 cheap headless calls plus 1 advisor turn. An `@ask` skips the
cheap calls.

## Prompts (outline)

- Seat brief (sent once when the advisor starts): role text, the workstream and its idea map pointer, the
  rules (read only; may propose an idea; post every board answer with `board reply`; final answers only),
  the guards (hold unless new evidence; end with a stance when replying to another advisor), and how to
  `@ask` another seat by name.
- Board turn prompt: topic name, the new messages since this advisor last took part (final texts, with
  speaker labels), and the request (answer, or answer blind for around the table).
- Inner-thought prompt (headless, cheap model): role text, the last N messages, and "write one private
  thought and rate 1 to 5 how much you need to say it now; 5 = a correction or key risk others missed,
  1 = nothing new". Output JSON `{thought, urge}`.
- Synthesis prompt (headless): the topic thread; output agree / split / open decisions.

## Server parts

- Storage (SQLite): `boards` (workstream), `seats` (board, name, role text, kind, pane, agent ID),
  `topics`, `board_messages` (topic, speaker: user or seat, text, kind: say / around / summary / synthesis,
  stance, reply-to, created_at), `thoughts` (message ID, seat, thought, urge).
- Actions: `board reply` (seat posts its answer; the server checks the seat's pane and the open request),
  `board summary` (seat posts a side-chat summary on request).
- Flow runner: per topic, a small state machine (waiting for user / scoring / waiting for seat / around
  the table). It uses the existing herdr prompt call and the existing turn-end detection.
- Headless runner for inner thoughts and synthesis: `agy -p` with a small Gemini model first, then Codex,
  then `claude -p` with a small model (saves Claude usage; skip a provider under 10% left). Same flags as the usage reader (no MCP, no settings, no
  saved session).
- Seats are herdr agents placed in the workstream with a new place, "advisor", so the page and the
  orchestrator's health check know them. The orchestrator does not direct advisors.
- Revive: reuse the existing worker revive path (resume in the old pane).

## Page

- Board view per workstream: seat row (role, model, usage ring, state: idle / thinking / speaking, link
  to the pane), topic list, timeline, input box with `@` completion.
- Buttons: Around the table, Synthesize, Send to Main, Save as finding, Edit roles.

## Step 0: checks before building

1. Open a herdr Claude, Codex and Antigravity session in its desktop app by session ID (the user wants
   this for rich UI on 1:1 chats). Known: `codex://threads/<id>` likely works; Claude's link takes the
   app's own `local_` ID; Antigravity is unknown. Rule if it works: open in the app only to read, or stop
   the pane agent first. Two front ends that both continue one session lose each other's turns.
2. Measure the latency and cost of one inner-thought call per model choice.
3. Check that each advisor kind follows "post with `board reply`" reliably over 10 turns.

## Build order

1. Storage, seats, `board reply`, around the table (no open conversation yet). Page: timeline and blocks.
2. Open conversation: inner thoughts, `@ask`, cap, interruption.
3. Synthesize, Send to Main, Save as finding, side-chat summaries.
4. Role editing, usage warnings per seat, revive.

## How to build

The user wants to save Claude usage. Main (a Claude thread) sends each build step to the workstream
orchestrator as a brief, and the orchestrator runs Antigravity hydrogen workers in herdr
(`agy --model gemini-4-hydrogen-medium --mode accept-edits`; `gemini-4-hydrogen-high` for the hard parts,
such as the flow runner). Main keeps to planning and review.

For the same reason, the headless runner for inner thoughts and synthesis tries Gemini (`agy -p`) first,
then Codex, and uses Claude last.

## Risks

- Conformity: advisors cave to each other, worst with mixed models (Wynn et al., arXiv 2509.05396).
  Guards: blind rounds, hold-unless-new-evidence, stance flags. Not proven to be enough.
- Cost: long-lived advisors grow their context; every advisor turn costs subscription usage.
- Missed posts: an advisor may forget `board reply`. The board shows "no answer"; step 0 measures how often.
- Inner-thought calls see only the recent thread, not the advisor's full memory, so a score can be wrong.
  `@name` lets the user override.

## Sources

- Virtual Lab (Swanson et al., Nature 2025): team meetings and individual meetings with a PI and a
  Scientific Critic. https://github.com/zou-group/virtual-lab
- AI co-scientist (Google): generation, reflection, Elo ranking, meta-review agents. https://arxiv.org/abs/2502.18864
- Inner Thoughts (Liu et al.): https://arxiv.org/abs/2501.00383
- MUCA, the what / when / who of group chat agents: https://arxiv.org/abs/2401.04883
- Next-speaker prediction near chance (Hilgert and Niehues, ICNLSP 2025): https://aclanthology.org/2025.icnlsp-1.7.pdf
- AI advisor panels of 1, 3, 5 with 348 participants: https://arxiv.org/abs/2603.22152
- Debate failure modes: https://arxiv.org/abs/2509.05396 ; sycophancy in debate: https://arxiv.org/abs/2509.23055
