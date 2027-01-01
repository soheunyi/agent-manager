# Project Atlas

**Keep your notes, project history and AI agents together on your Mac.** Project Atlas is a local web page and server that puts your notes and past decisions beside your chats in Claude, Codex and Antigravity.

![The Project Atlas page for a sample project called Recipe site. A dark bar on the far left holds the menu icons. The Notes map is open beside it: five notes about how people find recipes, joined by arrows, each of the four below the opening question with a link to a source or a record. On the right is the conversation with Main. The person asks why search results are not saved in the browser, and Main answers with a link to the record of that decision. Below, Needs you lists a suggested new agent, Search by ingredient, with Accept and Reject buttons, and one worker is running. The message box at the bottom is addressed to Main.](docs/demo/readme-notes.png)

*A sample project: your notes on the left, the conversation with Main on the right.*

## Why Project Atlas exists

Project Atlas exists to help you remember why you made a decision. When you return to a project weeks later, you should be able to see what you tried, what ruled out an approach, and where to pick up. You can follow a decision back to its evidence even if you have switched AI tools.

We expect the labs building frontier models to do a better job of coordinating agents than we can. As their models and tools improve, our priority is to help you keep a record of your work that you can read, question, and build on yourself.

## Overview

Each project has **Main** (the orchestrator) and, when you want them, **persistent agents** on the Agents map for durable lines of work. Connecting a desktop chat to a persistent agent is optional. Main is where you discuss the project. When you ask, Main passes a task to the persistent agent that owns it through its connected chat. Once workers are enabled for the project and the server verifies that connected chat, it can ask the server for a **worker**; the server runs the worker in a [herdr](https://herdr.dev) pane and returns the result to that persistent agent's current connected chat.

[![Map of Project Atlas. You talk with Main. If you ask, Main passes a task to a persistent agent's connected chat. That connected chat asks the server for a worker, the server starts it, and the result returns to that persistent agent's current connected chat. The persistent agent adds findings to the Agents map. Main and persistent agents can also suggest new persistent agents there, shown with a dashed outline until you accept or reject them. A home hub is optional and separate.](docs/architecture-map.svg)](https://soheunyi.github.io/project-atlas/architecture.html)

**[Open the interactive version](https://soheunyi.github.io/project-atlas/architecture.html)** to follow each path step by step. Four things to know:

- **Your notes are yours.** A note goes to a chat only inside a message that you send, after you choose **Add to message** or **Mention in chat**. **Link** ties a note to Main or a persistent agent and sends nothing.
- **You decide which agents go on the map.** Main and persistent agents can suggest a new persistent agent, which keeps a dashed outline until you accept or reject it. Proposed `done` or `dropped` status changes also wait under **Needs you** (without a dashed outline).
- **A message is not a running worker.** A persistent agent is not always running, and connecting a chat does not grant automatic worker access. A message waits in a connected chat's inbox and can wake the chat. A worker starts only when workers are enabled for the project, the server has verified the connected chat, and that chat submits a checked request.
- **The home hub is optional.** It is a separate install for your phone. Everything else runs on one Mac.

**Changes to this repository use ordinary GitHub pull requests.** GitHub runs the full check once, Main runs an optional independent review when you ask or when risk calls for one, and Main merges it. Main asks you first when the change is sensitive. See [Pull requests for this repository](#pull-requests-for-this-repository). Your own projects are not affected.

> Project Atlas was called Agent Manager. Commands, settings and file paths keep the old name; in them, a project is a `workstream` and a persistent agent is an `idea`.

> AI agents: read [AGENT_README.md](AGENT_README.md) instead of this file.

## Getting started

Requirements:

- macOS.
- Node 24 or later (`node --version`).
- `curl` and `jq` on your PATH. The agent skill uses them.
- One or more agent apps: Claude Code or the Claude desktop app, Codex (CLI or ChatGPT desktop app), Antigravity (app or `agy` CLI).
- Optional, only for workers: [herdr](https://herdr.dev) installed, with its server running. Workers run in herdr panes. Notes, history, both maps and messages between chats work without it.

Steps:

1. Get the code, install the dependencies and build the page:

   ```bash
   git clone https://github.com/soheunyi/project-atlas.git
   cd project-atlas
   npm install
   npm run build
   ```

2. Start the server. Keep this terminal open.

   ```bash
   npm start
   ```

3. Open the URL that `npm start` prints. It contains the access token, so open this link and not a bare `http://localhost:7777`. The first time, the page offers to start a project.

4. In a second terminal, install the agent skill and the prompt hooks for every agent app on this Mac:

   ```bash
   npm run skill:install
   ```

5. Check the install. Each app that you use must show `installed`:

   ```bash
   npm run skill:status
   ```

6. Restart your agent apps, or open new chats, so that they load the skill.

What to expect in each app:

- Claude Code and Codex get links to the [Project Atlas](plugin/skills/project-atlas/SKILL.md) and [relay](plugin/skills/relay/SKILL.md) skills in this repo. Existing unrelated skills are left alone.
- In Codex, try `$relay preview` before leaving. Use `$relay to hub` for the current task or `$relay back` to return. Clients with a slash skill menu can select `relay` there. The skill guides a handoff using the tools available in that session. It never starts a background watcher or moves other work just because the lid closes.
- Codex can ask you one time to trust the new prompt hook. Accept it, or messages from agents do not reach your Codex chats.
- Antigravity gets a copy of `plugin/`. Run `npm run skill:install` again after each skill edit.

Try it:

1. In an agent app, open a new chat and ask: "Report your current task to Project Atlas." The task shows as that chat's name in **All sessions**.
2. In **Projects**, press **+** (New project), give it a name, and choose that chat as Main.
3. To use workers, start herdr and turn them on for the project. Skip this step if you do not need workers. Stop the server with Ctrl-C, run this command with your project's name, then run `npm start` again. The command makes a private backup first.

   ```bash
   node scripts/workers-on.ts "Project name"
   ```

4. Add a persistent agent with **+** (**New agent**) on the Agents map. Connecting a Desktop chat to it is optional; when you connect one and workers are turned on for the project, the server verifies that connected chat before it can request workers. If upgrading, read [offline migration](docs/server-dispatch.md) before restarting.
5. To see your notes and past decisions beside Main, press **Connect project folder** and choose the folder of your project. This step is optional.

To remove everything that the installer added, run `npm run skill:uninstall`.

## How it works

### Projects and persistent agents

A **project** is one line of work, for example "paper revision". Each project has an **Agents map**: a tree with **Main** at the root and **persistent agents** (durable roles for directions or areas of work) below it. Results are posted on those agents as **findings**, so the map is the record of what was tried and what was learned.

**Switching a connected chat.** A persistent agent is a durable project role, not a single chat session, and it is not always running. For example, suppose your **Faster search** persistent agent is connected to a Claude chat that gets too long, or you want to continue in Codex or Antigravity. You open **Faster search** on the Agents map and connect a new chat to it: its place on the map, its description, its findings and its linked notes stay with **Faster search**, while the previous chat loses worker access. A worker result that is still pending goes to the newly connected chat. The new chat does not inherit the earlier conversation (connecting an existing chat sends nothing; only the optional starter note for a new chat carries the description and recent findings). Connecting a chat does not grant automatic access; the new connected chat can request workers only when workers are enabled for the project and the server has verified that link.

### Notes and history

A project can also have a **project folder**: a folder on your Mac that you connect to it. The page then shows two things beside your chats:

- **Your notes**, on a map that you arrange freely. Keep ordinary thoughts and ideas here; a note can link to a file in the folder or to a past decision.
- **The project's history**, one short record per decision, from `project-history/` in that folder.

They belong to the project, so they stay when you choose another chat as Main or another model. Notes are saved in one file on your Mac. To change the folder, choose **Project folder…** in the **⋯** menu.

Click a note to use it:

- **Add to message** copies the words of the note into your draft.
- **Mention in chat** puts an **@title** chip above the message box and leaves your draft as it is. Right-click the note, or open its **⋯** menu. Click the chip to see the exact words that go with your message.
- **Link** ties the note to Main or a persistent agent.

The app sends nothing until you send the message. Only the words of a note go to the chat. Its files, records and links are never sent.

### The agents

Each role has one **place** in a project:

| Role | Where it runs | What it does |
|---|---|---|
| **Main** (★) | A connected chat in your desktop app | Orchestrator for the whole project (the root role). You discuss plans here, and Main passes tasks on when you ask. |
| **Persistent agent** | On the Agents map | A role you can connect to a chat. Its description, findings and linked notes stay with the role when you switch chats. The new chat does not inherit the old conversation. |
| **Worker** | A herdr pane (tab `workers`) | One-task helper that runs one brief: code, a run, a review. Up to 6 per project. |

Main passes work to the connected chat of a persistent agent. That chat does the work itself, or sends a verified request to the server, which schedules a herdr worker and delivers results back to it. Without herdr, Main can still pass work to connected chats, but no worker can run. A queued inbox message confirms storage only. Verify pickup before expecting a result.

### Pull requests for this repository

This part is about changes to Project Atlas itself. Pull requests in your own projects follow the rules of those projects.

You do not need to read diffs or follow the details:

1. A persistent agent's connected chat makes the change and opens a pull request.
2. GitHub Actions runs the full check once, on the change combined with `main`.
3. Independent review by a separate Claude or Codex session is optional by default: it runs only when you ask or when Main selects one for a risky change (if selected, a fix gets a new review).
4. Main confirms that the full check (and any selected review) is current, then merges the pull request on GitHub.

Main asks you first, in the Main chat, when a change:

- can change or delete data that is already stored,
- changes the rules for review, approval or merging, or
- cannot be read in full.

Main says what you would notice or could lose. Answer in your own words in that chat. Your answer covers only that commit, so a later commit needs a new answer. There is no approval code to copy. A merge does not restart the running server.

**Limit:** you and your agents share one GitHub account, so GitHub cannot check who approved a change. Main follows these rules, but GitHub does not enforce them. The full procedure is in [AGENT_README.md](AGENT_README.md#change-this-repository-through-a-pull-request).

### What needs you

- **Sensitive changes to this repository.** Main asks you before it merges one. See the three cases above.
- **Approvals in a worker pane.** If a worker stops at a permission prompt, nobody answers it for you. You get an alert in Main, and the page lists it under **Needs you** with **Go to pane**.
- **Agent changes.** New persistent agents suggested by Main or a persistent agent wait for your Accept or Reject under **Needs you** and appear with a dashed outline on the Agents map. Proposed `done` and `dropped` status changes also wait under **Needs you**, without a dashed outline. Findings show at once.
- **Sign-in problems.** When a provider needs a new sign-in, Main gets an alert and no new workers start on that provider until you sign in.

## The page

![The same project with the Agents map open. Lines join Main to four cards: Faster search, Search by ingredient, Mobile layout and Print view. Search by ingredient has a dashed outline and an orange dot because Main proposed it and it waits for a decision. Mobile layout has a blue dot because a worker is running. On the right, the conversation with Main stays open, and Main reports why search is slow. Below, Needs you lists Search by ingredient as a new agent, with Accept and Reject buttons.](docs/demo/readme-agents.png)

*The same project with the Agents map open. One suggested persistent agent waits for an answer.*

- **Projects**: one tab per project along the top. The open one shows a map beside a conversation. Drag the line between them to give either one more room. **⌘K** jumps to any project or agent.
- **Agents map**: the tree of persistent agents, with **Main** at the root and agents around it. Press **+** (**New agent**) on the map to add one. Click an agent to open it, or **Main** to go back. An orange dot means it needs you, a blue one means someone is working. Done and dropped agents are hidden until you press the button that shows them, for example **Show 3 done**.
- **Notes**: your own notes on a map, once you connect a project folder. **Notes | Agents** switches between the two maps, and the conversation stays where it was. Records and sources open over the map. **Add to message** puts a note in your draft. **Mention in chat** (right-click a note, or open its **⋯** menu) attaches it as an **@title** chip above the message box without changing your draft; click the chip to preview the exact words sent. **Link** ties a note to Main or a persistent agent. None of these sends anything: a note goes out only with a message that you send, and its files, records and links are never sent. Without a folder you see only the Agents map.
- **Conversation**: read the connected chat of Main or of the open agent, and write to it in the box below. Each agent also has its **Findings** and **Details**, and you can switch its connected chat while keeping its role. The app cannot read Antigravity chats, so there you see only what you sent.
- **Needs you**: what waits for your answer, above the message box: suggested persistent agents and status changes with **Accept** and **Reject**, chats with a question, and workers stopped for permission.
- **Activity**: who is working now, then the messages, findings and decisions of the project.
- **Arrange the Agents map**: drag agents where you want them; sub-agents come along (hold Alt to move one alone), and turn around when a branch crosses to the other side of its parent. Double-click empty space, or press **Note**, to write a loose note. Drag a dot on a card's edge to another card to connect them, or to empty space to write a connected note. **Make agent** turns a loose note on the Agents map into a persistent agent, **Tidy up** restores the tree, and **Undo** reverses your last change. Shift-drag selects several cards. Notes and drawn connections are only for you: they are not sent to agents and change no parent, status or permission.
- **All sessions**: every chat and worker, grouped by project, with its persistent agent role, app, computer and last activity. Click one to open it. **Needs you** and **New reply**, in the list beside it, show the chats that wait for you or finished unread, whatever their age. Press **…** on a row to read what was said, mark it as read or write to it, and **Mark all as read** to mark every reply in the **New reply** list that has a linked transcript. A chat without one stays in the list until you read it in its own app. **Transcripts only** lists what was said in chats that ended or are not linked to a chat in the list, to read only. How much each provider's plan has left is at the top; the server prefers providers with more left.
- **Timeline**: when each agent worked or waited for you, over the last hour to 7 days. Open it from the list beside **All sessions**; the **⋯** menu of a project has its last 24 hours.
- **Logs**: experiment logs that you registered, read-only. An agent has a **Logs** tab once a log is registered for it, and the **⋯** menu then lists the logs of the whole project. Add the first one from the project's own menu, on its tab: **Add experiment log…**
- **Settings**: **Phone access**, the sign-in for the optional phone page.
- **Token history** — [Compare two periods](docs/token-usage.md) by project, provider and role with `node scripts/token-usage.ts`.
- **Open in Claude** (or Codex, or Antigravity) and **Go to pane** bring that agent to the front. Opening a stopped herdr agent resumes its session.
- A file link in a conversation opens that file on this Mac. Documents and folders open in their app and code opens in your text editor. Apps, installers and unknown types are only shown in Finder, so a link never runs anything.

Desktop chats from Claude and Codex do not report a run state. The page reads it from their own records, and says so when there has been no sign for 10 minutes. herdr agents and Antigravity report a real state ("working", "needs input", "idle").

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `AM_PORT` | `7777` | Port on 127.0.0.1 |
| `AM_MAX_AGE_HOURS` | `24` | Hide app sessions with no activity for longer than this. Chats that belong to a project always show. |
| `AM_HERDR_SOCKET` | `~/.config/herdr/herdr.sock` | herdr server socket |
| `AM_REGISTRY` | `~/.config/agent-manager/registry.db` | Registry database (projects, persistent agents / `ideas`, messages) |

## Security

- The server listens on 127.0.0.1 only and rejects other `Host` headers.
- Every API call needs the token in `~/.config/agent-manager/token` (made at first start, mode 0600). Delete the file and restart to get a new one.
- Risk: any process that can read the token file can use the whole API, including typing into herdr panes. Agents already run as you, so this adds little new exposure.

## Troubleshooting

- **A chat says it cannot reach Project Atlas.** Check that `npm start` still runs. Antigravity's proxy refuses `localhost:7777`; the skill tells Antigravity agents to add `--noproxy localhost`.
- **Messages from agents do not show in a Codex chat.** Run `npm run skill:status` and accept the hook trust prompt in Codex.
- **All sessions says that a provider's usage can be out of date.** Its last reading is older than 2 hours, usually because no session of that app ran recently.

## Develop

See "Change this repository" in [AGENT_README.md](AGENT_README.md) for the layout, commands and rules. For an overview of how the parts fit together, see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and its [interactive page](https://soheunyi.github.io/project-atlas/architecture.html). [PLAN.md](PLAN.md) keeps the early design, up to about 3 December 2026, and its history. It does not describe the current app.

## License

[MIT](LICENSE). The bundled Atkinson Hyperlegible fonts are under the SIL Open Font License (see `web/public/fonts/`).
