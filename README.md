# Project Atlas

**Keep your notes, project history and AI agents together on your Mac.** Project Atlas is a local web page and server. Your notes and past decisions sit beside the chat you are working in, so they stay with the project when you switch between Claude, Codex and Antigravity. When there is work to do, your Main chat helps you plan it and passes tasks on when you ask.

![The Project Atlas page for a sample project called Recipe site. On the left is a map of notes about how people find recipes. Lines join the notes, and some have a link to a source or a record. On the right, the person asks Main why search results are not saved in the browser. Main answers with a link to the record of that decision. Below, Needs you lists a suggested idea with Accept and Reject buttons.](docs/demo/project-notes.png)

*A sample project: your notes on the left, the conversation with Main on the right.*

You keep one Main chat per project and, if you like, one chat per idea. Main is where you discuss the work. When you ask, it passes a task to the Idea chat that owns it. That chat asks the server for a worker, the server runs it in a [herdr](https://herdr.dev) pane, and the result returns to that chat.

[![Map of Project Atlas. You talk with the Main chat. If you ask, Main passes a task to an Idea chat. The Idea chat asks the server for a worker, the server starts it, and the result returns to the same Idea chat. The Idea chat adds findings to the Idea map. Main and Idea chats can also suggest ideas there, shown with a dashed outline until you accept or reject them. A home hub is optional and separate.](docs/architecture-map.svg)](https://soheunyi.github.io/project-atlas/architecture.html)

**[Open the interactive version](https://soheunyi.github.io/project-atlas/architecture.html)** to follow each path step by step. Four things to know:

- **Your notes are yours.** A note goes to a chat only inside a message that you send, after you choose **Add to message** or **Mention in chat**. **Link** ties a note to Main or an idea and sends nothing.
- **You decide which ideas go on the map.** Main and Idea chats can suggest an idea. It keeps a dashed outline until you accept or reject it.
- **A message is not a running worker.** A message waits in a chat's inbox and can wake the chat. A worker starts only when the Idea chat asks and the server has checked the request.
- **The home hub is optional.** It is a separate install for your phone. Everything else runs on one Mac.

**Finished work merges itself.** When an agent marks a pull request ready, a separate agent reviews it, the server tests it together with the current `main`, and then merges it. You are asked only when something is really yours to decide. See [Automatic pull requests](#automatic-pull-requests). For now this works only for this repository.

> Project Atlas was called Agent Manager. Commands, settings and file paths keep the old name, and in them a project is a `workstream`.

> AI agents: read [AGENT_README.md](AGENT_README.md) instead of this file.

## Getting started

Requirements:

- macOS.
- Node 24 or later (`node --version`).
- [herdr](https://herdr.dev) installed, with its server running. Workers run in herdr panes.
- `curl` and `jq` on your PATH. The agent skill uses them.
- One or more agent apps: Claude Code or the Claude desktop app, Codex (CLI or ChatGPT desktop app), Antigravity (app or `agy` CLI).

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

- Claude Code and Codex get links to the `project-atlas` and [relay](plugin/skills/relay/SKILL.md) skills in this repo. A link with the earlier name, `agent-manager`, stays because running chats and the server use it. Existing unrelated skills are left alone.
- In Codex, try `$relay preview` before leaving. Use `$relay to hub` for the current task or `$relay back` to return. Clients with a slash skill menu can select `relay` there. The skill guides a handoff using the tools available in that session. It never starts a background watcher or moves other work just because the lid closes.
- Codex can ask you one time to trust the new prompt hook. Accept it, or messages from agents do not reach your Codex chats.
- Antigravity gets a copy of `plugin/`. Run `npm run skill:install` again after each skill edit.

Try it:

1. In an agent app, open a new chat and ask: "Report your current task to Project Atlas." The task shows as that chat's name in **All sessions**.
2. In **Projects**, press **+** (New project), give it a name, and choose that chat as Main.
3. Turn on workers for the project. Stop the server with Ctrl-C, run this command with your project's name, then run `npm start` again. The command makes a private backup first.

   ```bash
   node scripts/workers-on.ts "Project name"
   ```

4. Add an Idea with the **+** on the map, open it, and connect a Desktop chat to it. Once the server verifies it, that chat can request workers. If upgrading, read [offline migration](docs/server-dispatch.md) before restarting.
5. To see your notes and past decisions beside Main, press **Connect project folder** and choose the folder of your project. This step is optional.

To remove everything that the installer added, run `npm run skill:uninstall`.

## How it works

### Projects and ideas

A **project** is one line of work, for example "paper revision". Each project has an **idea map**: a tree with the project at the root and ideas (directions to try) below it. Results are posted on the ideas as **findings**, so the map is the record of what was tried and what was learned.

### Notes and history

A project can also have a **project folder**: a folder on your Mac that you connect to it. The page then shows two things beside your chats:

- **Your notes**, on a map that you arrange freely. A note can link to a file in the folder or to a past decision.
- **The project's history**, one short record per decision, from `project-history/` in that folder.

They belong to the project, so they stay when you choose another chat as Main or another model. Notes are saved in one file on your Mac. To change the folder, choose **Project folder…** in the **⋯** menu.

Click a note to use it:

- **Add to message** copies the words of the note into your draft.
- **Mention in chat** puts an **@title** chip above the message box and leaves your draft as it is. Right-click the note, or open its **⋯** menu. Click the chip to see the exact words that go with your message.
- **Link** ties the note to Main or an idea.

The app sends nothing until you send the message. Only the words of a note go to the chat. Its files, records and links are never sent.

### The agents

Each agent has one **place** in a project:

| Agent | Where it runs | What it does |
|---|---|---|
| **Main** (★) | A chat in your desktop app | Your main conversation for the project. It is the agent of the root idea. You choose it. |
| **Idea thread** | A chat in your desktop app | Your conversation about one idea. You connect it when you open the idea. Optional. |
| **Worker** | A herdr pane (tab `workers`) | Does one task from a brief: code, a run, a review. Up to 6 per project. |

Main routes work to an eligible Idea chat. That chat sends a verified request to the server, which schedules a Herdr worker and delivers results to its owner. Without Herdr you can still browse desktop chats. A queued inbox message confirms storage only. Verify pickup before expecting a result.

### Automatic pull requests

You do not need to read diffs or follow the details. **Merging is the default:**

1. An Idea chat opens a draft pull request and marks it ready when the work is done.
2. A separate agent reviews that exact commit. If it finds a problem, the fix goes back to the Idea chat and the new commit gets its own review.
3. The server merges the commit onto the current `main` in a test copy and runs the type check, build and tests.
4. If everything passes, the server merges it.

The server stops and asks you, with a message in the Idea chat, only when a pull request:

- can change or delete data that is already stored,
- changes how pull requests are reviewed or when you are asked, or
- has code that GitHub does not show in full.

The question says what you would notice or could lose. You answer with one of these lines, alone in a message.

To approve:

```text
approve #N CODE
```

To decline:

```text
decline #N CODE
```

Type the line in the Idea chat that owns the pull request or in the current Main chat, in the desktop app itself. If you decline in either chat, the pull request does not merge. A code keeps working after a server restart. When another chat becomes Main, both chats get a new code and the old one stops working. After a decline the server does not ask again for the same commit. The server does not accept an agent's answer or a line sent through the Project Atlas page.

Agents are also told to ask first when a change would do something you did not request, such as opening a window. That relies on the agent noticing it, and the data check reads only the text of the change. A merge does not restart the running server.

### What needs you

- **A few merges.** Most pull requests merge without you. See the three cases above.
- **Approvals in a worker pane.** If a worker stops at a permission prompt, nobody answers it for you. You get an alert in Main, and the page lists it under **Needs you** with **Go to pane**.
- **Idea changes.** New ideas suggested by Main or an Idea chat, and "done" and "dropped" proposed by Idea chats, wait for your Accept or Reject under **Needs you**. A suggested idea has a dashed outline on the map. Findings show at once.
- **Sign-in problems.** When a provider needs a new sign-in, Main gets an alert and no new workers start on that provider until you sign in.

## The page

![The same project with the Agents map open. Main links to three ideas: Faster search, Mobile layout and Print view. A fourth, Search by ingredient, has a dashed outline because it waits for a decision. On the right, Main reports why search is slow. Below, Needs you lists Search by ingredient with Accept and Reject buttons, and one worker is running.](docs/demo/workstream-example.png)

*The same project with the Agents map open. One suggestion waits for an answer.*

- **Projects**: one tab per project along the top. The open one shows a map beside a conversation. Drag the line between them to give either one more room. **⌘K** jumps to any project or idea.
- **Agents map**: the idea map, with Main at the root and the ideas around it. Click an idea to open it, or Main to go back. An orange dot means it needs you, a blue one means someone is working. Done and dropped ideas are hidden until you press the button that shows them, for example **Show 3 done**.
- **Notes**: your own notes on a map, once you connect a project folder. **Notes | Agents** switches between the two maps, and the conversation stays where it was. Records and sources open over the map. **Add to message** puts a note in your draft. **Mention in chat** (right-click a note, or open its **⋯** menu) attaches it as an **@title** chip above the message box without changing your draft; click the chip to preview the exact words sent. **Link** ties a note to Main or an idea. None of these sends anything: a note goes out only with a message that you send, and its files, records and links are never sent. Without a folder you see only the Agents map.
- **Conversation**: read the chat of Main or of the open idea, and write to it in the box below. Each idea also has its **Findings**, **Logs** and **Details**. The app cannot read Antigravity chats, so there you see only what you sent.
- **Needs you**: what waits for your answer, above the message box: suggested ideas with **Accept** and **Reject**, chats with a question, and workers stopped for permission.
- **Activity**: who is working now, then the messages, findings and decisions of the project.
- **Arrange the Agents map**: drag ideas where you want them; sub-ideas come along (hold Alt to move one alone), and turn around when a branch crosses to the other side of its parent. Double-click empty space, or press **Note**, to write a loose note. Drag a dot on a card's edge to another card to connect them, or to empty space to write a connected note. **Make idea** turns a note into a real idea. **Tidy up** restores the tree and **Undo** reverses your last change. Shift-drag selects several cards. Notes and drawn connections are only for you: they are not sent to agents and change no parent, status or permission.
- **Search & Triage**: search what was said in every chat that can be read, and find chats that need input or finished unread.
- **All sessions**: every agent, grouped by project, with its idea, app, computer and last activity. Click one to open it. How much each provider's plan has left is at the top; the server prefers providers with more left.
- **Timeline**: when each agent worked or waited for you, over the last hour to 7 days.
- **Phone access**: sign-in for the optional phone page.
- **Token history** — [Compare two periods](docs/token-usage.md) by project, provider and role with `node scripts/token-usage.ts`.
- **Open in Claude** (or Codex, or Antigravity) and **Go to pane** bring that agent to the front. Opening a stopped herdr agent resumes its session.
- **Previous layout**, in the **⋯** menu, brings back the earlier page.
- A file link in a conversation opens that file on this Mac. Documents and folders open in their app and code opens in your text editor. Apps, installers and unknown types are only shown in Finder, so a link never runs anything.

Desktop chats from Claude and Codex do not report a run state. The page reads it from their own records, and says so when there has been no sign for 10 minutes. herdr agents and Antigravity report a real state ("working", "needs input", "idle").

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `AM_PORT` | `7777` | Port on 127.0.0.1 |
| `AM_MAX_AGE_HOURS` | `24` | Hide app sessions with no activity for longer than this. Chats that belong to a project always show. |
| `AM_HERDR_SOCKET` | `~/.config/herdr/herdr.sock` | herdr server socket |
| `AM_REGISTRY` | `~/.config/agent-manager/registry.db` | Registry database (projects, ideas, messages) |

## Security

- The server listens on 127.0.0.1 only and rejects other `Host` headers.
- Every API call needs the token in `~/.config/agent-manager/token` (made at first start, mode 0600). Delete the file and restart to get a new one.
- Risk: any process that can read the token file can use the whole API, including typing into herdr panes. Agents already run as you, so this adds little new exposure.

## Troubleshooting

- **A chat says it cannot reach Project Atlas.** Check that `npm start` still runs. Antigravity's proxy refuses `localhost:7777`; the skill tells Antigravity agents to add `--noproxy localhost`.
- **Messages from agents do not show in a Codex chat.** Run `npm run skill:status` and accept the hook trust prompt in Codex.
- **All sessions says that a provider's usage can be out of date.** Its last reading is older than 2 hours, usually because no session of that app ran recently.

## Develop

See "Change this repository" in [AGENT_README.md](AGENT_README.md) for the layout, commands and rules. The design and milestones are in [PLAN.md](PLAN.md). For an overview of how the parts fit together, see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and its [interactive page](https://soheunyi.github.io/project-atlas/architecture.html).

## License

[MIT](LICENSE). The bundled Atkinson Hyperlegible fonts are under the SIL Open Font License (see `web/public/fonts/`).
