# Agent Manager

Agent Manager is a local web page for running a team of coding agents on your Mac. You talk with one or two chats in your usual apps (Claude, Codex, Antigravity). A coordinator agent starts and directs worker agents for you, and the page shows every agent, its task and its state, grouped by line of work.

![Agent Manager walkthrough showing a user linking two workshop ideas to chats and a coordinator routing work to three workers](docs/demo/agent-manager-loop.gif)

> AI agents: read [AGENT_README.md](AGENT_README.md) instead of this file.

## Getting started

Requirements:

- macOS.
- Node 24 or later (`node --version`).
- herdr installed, with its server running. The coordinator and the workers run in herdr panes.
- `curl` and `jq` on your PATH. The agent skill uses them.
- One or more agent apps: Claude Code or the Claude desktop app, Codex (CLI or ChatGPT desktop app), Antigravity (app or `agy` CLI).

Steps:

1. Install the dependencies and build the page:

   ```bash
   npm install
   npm run build
   ```

2. Start the server. Keep this terminal open.

   ```bash
   npm start
   ```

3. Open the URL that `npm start` prints. It contains the access token, so open this link and not a bare `http://localhost:7777`. The page shows "live" next to the title when it is connected.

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

- Claude Code and Codex get links to the Agent Manager and [relay](plugin/skills/relay/SKILL.md) skills in this repo. Existing unrelated skills are left alone.
- In Codex, try `$relay preview` before leaving. Use `$relay to hub` for the current task or `$relay back` to return. Clients with a slash skill menu can select `relay` there. The skill guides a handoff using the tools available in that session. It never starts a background watcher or moves other work just because the lid closes.
- Codex can ask you one time to trust the new prompt hook. Accept it, or messages from agents do not reach your Codex chats.
- Antigravity gets a copy of `plugin/`. Run `npm run skill:install` again after each skill edit.

Try it:

1. In an agent app, open a new chat and ask: "Report your current task to the Agent Manager." The task shows on that chat's row in **All sessions**.
2. On the **Workstreams** tab, click **New workstream**, give it a name, and attach that chat as Main.
3. On the workstream's idea map, click **Start coordinator**. Then ask your Main chat for work that needs workers.

To remove everything that the installer added, run `npm run skill:uninstall`.

## How it works

### Workstreams and ideas

A **workstream** is one line of work, for example "paper revision". Each workstream has an **idea map**: a tree with the workstream at the root and ideas (directions to try) below it. Results are posted on the ideas as **findings**, so the map is the record of what was tried and what was learned.

### The agents

Each agent has one **place** in a workstream:

| Agent | Where it runs | What it does |
|---|---|---|
| **Main** (★) | A chat in your desktop app | Your main conversation for the workstream. It is the agent of the root idea. You attach it. |
| **Idea thread** | A chat in your desktop app | Your conversation about one idea. You link it in the idea's panel. Optional. |
| **Coordinator** | A herdr pane (tab `coordinator`) | Plans and coordinates. It starts workers, reads their results, posts findings and proposes ideas. One per workstream. It does not do the work itself. |
| **Worker** | A herdr pane (tab `workers`) | Does one task from a brief: code, a run, a review. Up to 6 per workstream. |
| **Advisor** (optional) | A herdr pane (tab `advisory-board`) | A seat on the workstream's advisory board: 2 or 3 advisors with different roles and models discuss a question with you. |

You talk only to Main and the idea threads. They pass work to the coordinator, and the coordinator handles everything between agents. Chat threads never start or prompt workers themselves.

### How they communicate

herdr is the backbone. It is a terminal workspace for agents with an API: the Agent Manager and the agents use it to start agents in panes, type prompts into them and read their output.

```mermaid
flowchart LR
  You((You)) --- Main["Main / idea thread<br/>(desktop app)"]
  Main -- "herdr agent prompt" --> Orch["Coordinator<br/>(herdr pane)"]
  Orch -- "message via inbox" --> Main
  Orch -- "op:dispatch" --> Workers["Workers<br/>(herdr panes)"]
  Server[["Agent Manager server"]] -- "watches herdr" --> Workers
  Server -- "worker status notice" --> Orch
  Server -- "alerts" --> Main
```

1. **Chat → coordinator.** Your Main or idea thread sends the request into the coordinator's pane with herdr and waits for the reply.
2. **Coordinator → workers.** The coordinator asks the server to dispatch a worker with a brief. The server starts it in the `workers` tab (or reuses an idle one) and types the brief.
3. **Workers → coordinator.** Workers do not message anyone. The server watches their panes through herdr. When a worker's turn ends, the server types a short status notice with the end of the worker's output into the coordinator's pane.
4. **Coordinator → you.** Desktop apps cannot be typed into from outside, so messages to your chats wait in a local inbox. The prompt hook adds them to your next prompt in that chat, and Codex and Claude also get a short notice that can wake the chat.

Without herdr, the page still shows your desktop chats, but there is no coordinator and no workers.

### What needs you

- **Approvals in a worker pane.** If a worker stops at a permission prompt, nobody answers it for you. You get an alert in Main and a banner with **Go to pane**.
- **Idea changes.** New ideas, "done" and "dropped" proposed by the coordinator wait for your Accept or Reject on the map (dashed outline, question mark). Findings show at once.
- **Sign-in problems.** When a provider needs a new sign-in, Main gets an alert and no new workers start on that provider until you sign in.

## The page

- **Workstreams**: one card per workstream with Main's activity, a summary of its workers and **Open**. Expand a card to manage its threads, rename it or see its timeline.
- **Idea map**: the workstream in the center, ideas around it. Click an idea for its panel: description, findings, agents, **Open**, "Add a sub-idea" and **Start work on this** (sends the idea to the coordinator). Done and dropped ideas are hidden; **Show done** brings them back.
- **All sessions**: every agent, grouped by workstream, with its place, task and status. "Not linked" lists agents in no workstream. Click a herdr agent to see its live output and send it a prompt.
- **Timeline**: when each agent worked, needed input or was idle, over the last 1 h to 7 days.
- **Advisory board**: the workstream's advisors, topics and discussion.
- **Usage**: how much each provider's plan has left. The coordinator prefers providers with more left.
- **Open** on any row brings that agent to the front: herdr focuses its pane, and desktop chats open in their app. On a stopped herdr agent, Open resumes its session.

Desktop chats from Claude and Codex report no run state, so the page shows when they were last active. herdr agents and Antigravity report a real state ("working", "needs input", "idle").

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `AM_PORT` | `7777` | Port on 127.0.0.1 |
| `AM_MAX_AGE_HOURS` | `24` | Hide app sessions with no activity for longer than this. Workstream threads always show. |
| `AM_HERDR_SOCKET` | `~/.config/herdr/herdr.sock` | herdr server socket |
| `AM_REGISTRY` | `~/.config/agent-manager/registry.db` | Registry database (workstreams, ideas, messages) |

## Security

- The server listens on 127.0.0.1 only and rejects other `Host` headers.
- Every API call needs the token in `~/.config/agent-manager/token` (made at first start, mode 0600). Delete the file and restart to get a new one.
- Risk: any process that can read the token file can use the whole API, including typing into herdr panes. Agents already run as you, so this adds little new exposure.

## Troubleshooting

- **A chat says it cannot reach the Agent Manager.** Check that `npm start` still runs. Antigravity's proxy refuses `localhost:7777`; the skill tells Antigravity agents to add `--noproxy localhost`.
- **Messages from agents do not show in a Codex chat.** Run `npm run skill:status` and accept the hook trust prompt in Codex.
- **A provider shows as stale in the usage bar.** Its last reading is older than 2 hours, usually because no session of that app ran recently.

## Develop

See "Change this repository" in [AGENT_README.md](AGENT_README.md) for the layout, commands and rules. The design and milestones are in [PLAN.md](PLAN.md). For an overview of how the parts fit together, see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and its [interactive page](https://soheunyi.github.io/agent-manager/architecture.html).

## License

[MIT](LICENSE). The bundled Atkinson Hyperlegible fonts are under the SIL Open Font License (see `web/public/fonts/`).
