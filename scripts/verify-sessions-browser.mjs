// Runs inside the normal-build browser suite, on its synthetic loopback origin. No requests reach an Agent Manager
// service. All sessions finds the chats that wait or have an unread reply, reads what was said and marks it as read. A
// reply that arrives with the click stays unread, drafts stay with their chat, and a transcript without a chat is only read.
import { slimTriageForWire } from "../server/snapshotWire.ts";

const DAY = 86_400_000;

/** Synthetic chats and a server that keeps what was read, as the real one does. */
export function sessionsWorld() {
  const now = Date.now();
  const chat = (id, title, ago, more = {}) => ({ id, key: `codex-app:${id}`, source: "codex-app", kind: "codex", title, status: "recent", projects: ["/workspace/synthetic"], lastActivityAt: now - ago, role: "unassigned", roleNote: "", parentKey: null, parentSource: null, app: { id, model: "gpt-6.2-sol" }, ...more });
  const agents = [
    chat("main", "Bird calls, Main", 240_000), chat("noise", "Noise labels", 600_000), chat("old", "Old field notes", 40 * DAY, { status: "quiet" }),
    chat("asks", "Which split to keep", 300_000, { status: "blocked" }), chat("loose", "Loose question", 900_000),
  ];
  const idea = (id, name) => ({ id, workstreamId: "birds", parentId: "birds", name, description: "", status: "open", pending: null, proposedBy: null, latestFinding: null, findingCount: 0, createdAt: now - DAY, updatedAt: now });
  const place = { noise: "a-noise", old: "a-old", asks: "a-asks" };
  const world = {
    agents: agents.map((a) => ({ ...a, ideaId: place[a.id] ?? null })),
    // The last reply of each, and how far it was read. The last two chats are gone.
    said: { main: 7, noise: 4, old: 9, asks: 3, loose: 5, gone1: 6, gone2: 2 },
    seen: { main: 5, noise: 4, old: 1, asks: 3, loose: 5, gone1: 1, gone2: 2 },
    revision: 1, asked: [], posts: [], sends: [], hold: false, held: [],
  };
  const at = (id) => world.agents.find((a) => a.id === id)?.lastActivityAt ?? agents.find((a) => a.id === id)?.lastActivityAt ?? now - 3 * DAY;
  world.triage = () => {
    const bySessionId = {}, byAgentKey = {};
    for (const [id, last] of Object.entries(world.said)) {
      const linked = world.agents.some((a) => a.id === id), unread = Math.max(0, last - world.seen[id]);
      const view = { sessionId: `codex:${id}`, provider: "codex", agentKey: linked ? `codex-app:${id}` : null, coverage: "indexed", state: unread ? "unread" : "clear", unreadCount: unread, hasNew: false, latestAssistantSeq: last, latestAssistantUid: `uid-${id}-${last}`, humanSeenSeq: world.seen[id], freshnessAt: at(id), latestAssistantAt: at(id), latestTurnRole: "assistant", latestTurnAt: at(id), effectiveSeenAt: 0, unseenAssistant: unread > 0, turnInProgress: false };
      bySessionId[view.sessionId] = view;
      if (linked) byAgentKey[view.agentKey] = view;
    }
    return { revision: String(world.revision), lastIndexedAt: now, indexing: false, byAgentKey, bySessionId, totalUnread: 0, totalNew: 0 };
  };
  world.fields = () => ({
    hubMailWorkstreams: undefined, peerEdgeCounts: undefined, peerHeldExchanges: [], usage: [], agents: world.agents, triage: slimTriageForWire(world.triage()),
    workstreams: [{ id: "birds", name: "Bird calls", mainId: "main", threadIds: ["main", "noise", "old", "asks"], coordinatorId: null }],
    ideas: [idea("a-noise", "Noise labels"), idea("a-old", "Old field notes"), idea("a-asks", "Which split to keep")],
  });
  const history = (id) => ({
    sessionId: `codex:${id}`, coverage: "indexed", hasMore: false, humanSeenSeq: world.seen[id], latestAssistantSeq: world.said[id], latestAssistantUid: `uid-${id}-${world.said[id]}`,
    messages: Array.from({ length: world.said[id] }, (_, i) => ({ seq: i + 1, messageUid: `uid-${id}-${i + 1}`, sessionId: `codex:${id}`, provider: "codex", role: i % 2 === world.said[id] % 2 ? "user" : "assistant", body: `Turn ${i + 1} of ${id}`, at: at(id) - (world.said[id] - i) * 60_000 })),
  });
  /** `changed` tells the page about a new state. */
  world.handler = (changed) => (req, res, url) => {
    if (url.pathname === "/api/events") return false;
    if (!url.pathname.startsWith("/api/")) return false;
    const reply = (data, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };
    world.asked.push(`${req.method} ${url.pathname}`);
    if (url.pathname === "/api/triage") reply(world.triage());
    else if (url.pathname === "/api/history") {
      const data = history(url.searchParams.get("sessionId").slice("codex:".length)), answer = () => reply(data);
      world.hold ? world.held.push(answer) : answer();
    } else if (req.method === "POST") {
      let raw = "";
      req.on("data", (chunk) => (raw += chunk));
      req.on("end", () => {
        const body = JSON.parse(raw || "{}");
        world.posts.push({ path: url.pathname, body });
        // Nothing is delivered. The check says when the answer comes, and what it is.
        if (url.pathname === "/api/router/send") return void world.sends.push((data, status) => reply(data, status));
        if (url.pathname !== "/api/triage/mark-read") return reply({ error: "not in this check" }, 500);
        for (const i of body.items) world.seen[i.sessionId.slice("codex:".length)] = Math.max(world.seen[i.sessionId.slice("codex:".length)], i.displayedHighWaterSeq);
        world.revision++;
        reply({ updated: body.items.length, triage: world.triage() });
        changed();
      });
    } else reply({}, 404);
    return true;
  };
  return world;
}

export async function verifySessions(server, cdp, waitFor, assert, setViewport, saveShot = async () => {}) {
  const world = sessionsWorld();
  const show = () => server.showHub(world.fields(), handler);
  const handler = world.handler(() => show());
  const has = (sel, text) => cdp.evalJs(`__ui.all(${JSON.stringify(sel)}, ${JSON.stringify(text)}).length > 0`);
  const click = (sel, text) => cdp.evalJs(`__ui.click(${JSON.stringify(sel)}, ${JSON.stringify(text)})`);
  const write = (sel, text) => cdp.evalJs(`__ui.type(__ui.all(${JSON.stringify(sel)})[0], ${JSON.stringify(text)})`);
  const value = (sel) => cdp.evalJs(`__ui.all(${JSON.stringify(sel)})[0]?.value ?? null`);
  const rows = () => cdp.evalJs(`__ui.all('.ov-table tbody tr').map((r) => r.querySelector('td').textContent.replace(r.querySelector('td svg title')?.textContent ?? '', '').trim()).sort()`);
  const overflow = () => cdp.evalJs(`document.documentElement.scrollWidth - document.documentElement.clientWidth`);
  const marks = () => world.posts.map((p) => p.body.items.map((i) => `${i.sessionId}:${i.displayedHighWaterSeq}`).sort().join());
  const same = (found, wanted, what) => assert(JSON.stringify(found) === JSON.stringify(wanted), `${what}: ${JSON.stringify(found)} instead of ${JSON.stringify(wanted)}`);
  let phone = false;
  const side = async (text) => {
    if (phone) await click("button", "Show the sidebar");
    await waitFor(() => has(".ov-section-side button", text), `${text} in the sidebar`);
    await click(".ov-section-side button", text);
  };
  const count = async (label) => {
    if (phone) await click("button", "Show the sidebar");
    const n = await cdp.evalJs(`Number(__ui.all('.ov-section-side button', ${JSON.stringify(label)})[0]?.querySelector('.ov-row-count')?.textContent ?? 0)`);
    if (phone) await cdp.evalJs("__ui.escape()");
    return n;
  };
  const details = async (title, text) => {
    await click(".ov-table button", `Details of ${title}`);
    await waitFor(() => has(".ov-sheet .ov-reader-body li", text), `${title}: ${text}`);
  };
  const close = async () => {
    await cdp.evalJs("__ui.escape()");
    await waitFor(async () => !(await has(".ov-sheet")), "Sheet closed");
  };
  const go = async (page) => {
    if (phone) await click("button", "Show the sidebar");
    await click(".ov-rail button", page);
  };

  await setViewport(cdp, 1440, 900);
  show();
  await waitFor(() => has(".ov-stream", "Bird calls"), "Project of the sessions check");
  assert(!(await has(".ov-rail button", "Search")), "Search & Triage is still in the rail");

  // A draft for one agent, before the visit to All sessions.
  const field = ".ov-talk .ov-composer textarea";
  await cdp.evalJs(`__ui.jump("Noise labels")`);
  await waitFor(() => has(".ov-idea-head h1", "Noise labels"), "Agent open");
  await write(field, "Unsent words for the labels");
  const recipient = () => cdp.evalJs(`__ui.all(${JSON.stringify(field)})[0].getAttribute("aria-label") + "|" + __ui.all(".ov-talk .ov-composer")[0].textContent`);
  const to = await recipient();

  await go("All sessions");
  await waitFor(() => has(".ov-sessions"), "All sessions");
  // The project showed the chat of Main, which marked it as read. Its last reply is new again from here.
  world.posts.length = 0;
  world.seen.main = 5;
  world.revision++;
  show();
  await waitFor(async () => (await count("New reply")) === 2, "Two new replies");
  same(await rows(), ["Loose question", "Main", "Noise labels", "Old field notes", "Which split to keep"], "The usual list");
  same([await count("New reply"), await count("Needs you")], [2, 1], "What waits");
  assert(!world.asked.includes("GET /api/triage"), "The usual list read every transcript");
  await saveShot(cdp, "sessions-now");
  await side("Needs you");
  same(await rows(), ["Which split to keep"], "Needs you");
  await side("New reply");
  same(await rows(), ["Main", "Old field notes"], "New reply");
  await saveShot(cdp, "sessions-new-reply");

  // A reply arrives between what the page shows and the click.
  await details("Main", "Turn 7 of main");
  await saveShot(cdp, "sessions-transcript");
  world.hold = true;
  world.said.main = 9;
  world.revision++;
  show();
  await waitFor(() => world.held.length > 0, "Next answer on its way");
  await click(".ov-reader button", "Mark as read");
  await waitFor(() => world.posts.length === 1, "Marked as read");
  same(marks(), ["codex:main:7"], "Marked up to what was on the page");
  world.hold = false;
  for (const answer of world.held.splice(0)) answer();
  await waitFor(() => has(".ov-reader-body li", "Turn 9 of main"), "The reply that came meanwhile");
  assert(await has(".ov-reader button", "Mark as read"), "The reply that came meanwhile counts as read");
  await click(".ov-reader button", "Mark as read");
  await waitFor(async () => !(await has(".ov-reader button", "Mark as read")), "Nothing left to mark in the chat");
  same(marks().slice(1), ["codex:main:9"], "Marked the next reply");

  // The chat goes and comes back while its transcript is open. Its draft waits for it.
  await write(".ov-sheet .ov-composer textarea", "Half a thought");
  const all = world.agents;
  world.agents = all.filter((a) => a.id !== "main");
  world.revision++;
  show();
  await waitFor(() => has(".ov-reader", "This transcript is linked to no chat in the list"), "Read-only once the chat is gone");
  assert(!(await has(".ov-sheet textarea")) && (await has(".ov-reader-body li", "Turn 9 of main")), "A chat that is gone can still be written to, or not be read");
  world.agents = all;
  world.revision++;
  show();
  await waitFor(() => has(".ov-sheet .ov-composer textarea"), "Chat back");
  same(await value(".ov-sheet .ov-composer textarea"), "Half a thought", "Draft of the chat");
  await close();
  same(await rows(), ["Old field notes"], "New reply after one was read");
  await click("button", "Mark all as read");
  await waitFor(async () => (await rows()).length === 0, "Everything read");
  same(marks().slice(2), ["codex:old:9"], "Marked all");

  // The details close while a message is on its way. It is not sent twice, and its result is told once.
  world.posts.length = 0;
  await side("Now");
  const box = ".ov-sheet .ov-composer textarea", sendable = () => cdp.evalJs(`!__ui.all(".ov-sheet .ov-send")[0].disabled`);
  const note = () => cdp.evalJs(`__ui.all(".ov-sheet .ov-composer-note")[0]?.textContent ?? ""`);
  const sentIds = () => world.posts.filter((p) => p.path === "/api/router/send").map((p) => p.body.draftId);
  await details("Main", "Turn 9 of main");
  same(await value(box), "Half a thought", "Draft before it is sent");
  await click(".ov-sheet .ov-send");
  await waitFor(() => world.sends.length === 1, "Message on its way");
  await close();
  await details("Noise labels", "Turn 4 of noise");
  same([await value(box), await note()], ["", ""], "Another chat");
  await write(box, "For the labels");
  assert(await sendable(), "Another chat is locked by a message that is not its own");
  await close();
  await details("Main", "Turn 9 of main");
  assert(!(await sendable()) && (await note()).startsWith("Sending to"), "A message on its way can be sent again after closing the details");
  await saveShot(cdp, "sessions-still-sending");
  await close();
  world.sends.shift()({ error: "synthetic gateway failure" }, 502);
  await waitFor(() => has(".toast", "It is not known whether this arrived"), "The result after closing");
  await details("Main", "Turn 9 of main");
  same([await value(box), await note(), await sendable()], ["Half a thought", "", true], "Words after an unclear try");
  await click(".ov-sheet .ov-send");
  await waitFor(() => world.sends.length === 1, "Second try");
  same(sentIds()[1], sentIds()[0], "ID of the second try");
  await write(box, "A later thought");
  world.sends.shift()({ deliveryState: "submitted", deliveryNote: "Accepted." }, 200);
  await waitFor(async () => (await note()).startsWith("Sent to"), "Second try arrived");
  same(await value(box), "A later thought", "Words written meanwhile");
  await close();
  await details("Noise labels", "Turn 4 of noise");
  same(await value(box), "For the labels", "Draft of the other chat");
  await close();
  same(sentIds().length, 2, "Messages sent");

  // Back at the agent: the words and who gets them are as they were.
  await go("Projects");
  await waitFor(() => has(".ov-idea-head h1", "Noise labels"), "Same agent after All sessions");
  same([await value(field), await recipient()], ["Unsent words for the labels", to], "Draft and recipient of the agent");
  await go("All sessions");
  await waitFor(() => has(".ov-sessions"), "All sessions again");

  // Transcripts without a chat: only when asked for, and only to read. One of them has replies that nobody read.
  const unread = async (id) => {
    world.said[id] += 2;
    world.revision++;
    show();
    await waitFor(async () => (await count("New reply")) === 1, "One new reply");
  };
  for (const width of [1440, 360]) {
    phone = width === 360;
    await setViewport(cdp, width, 800);
    const say = (text) => `${width}px: ${text}`;
    await side("Transcripts only");
    await waitFor(async () => (await rows()).length === 2, say("Transcripts without a chat"));
    same(await rows(), ["Codex chat gone1", "Codex chat gone2"], say("Transcripts without a chat"));
    await saveShot(cdp, `sessions-records-${width}`);
    await write(".ov-filter input", "gone1");
    await waitFor(async () => (await rows()).length === 1, say("found by its ID"));
    await click(".ov-table button", "Codex chat gone1");
    await waitFor(() => has(".ov-sheet .ov-reader-body li", "Turn 6 of gone1"), say("what was said"));
    assert(!(await has(".ov-sheet textarea")) && !(await has(".ov-sheet button", "Mark as read")), say("more than reading is offered"));
    assert((await overflow()) <= 1, say("the transcript is wider than the page"));
    await saveShot(cdp, `sessions-record-${width}`);
    await close();
    await write(".ov-filter input", "");
    await side("Now");
    same(await rows(), ["Loose question", "Main", "Noise labels", "Old field notes", "Which split to keep"], say("the usual list afterwards"));
    same(await count("New reply"), 0, say("no new alert"));
    if (!phone) continue;
    await unread("noise");
    await side("New reply");
    assert(!(await has(".ov-drawer")), say("the sidebar stayed over the list"));
    await details("Noise labels", "Turn 6 of noise");
    assert((await overflow()) <= 1, say("a chat is wider than the page"));
    await saveShot(cdp, "sessions-transcript-360");
    // The foot of the details, also above an open keyboard.
    for (const height of [800, 420]) {
      await setViewport(cdp, width, height);
      const reach = await cdp.evalJs(`["Close", "Save"].map((name) => { const b = [...document.querySelectorAll(".ov-sheet .editor .actions button")].find((e) => e.textContent === name); b.scrollIntoView({ block: "nearest" }); const r = b.getBoundingClientRect(); return r.bottom <= innerHeight && b.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)); })`);
      same(reach, [true, true], say(`Close and Save in ${height}px`));
      await saveShot(cdp, `sessions-foot-360-${height}`);
    }
    await setViewport(cdp, width, 800);
    await click(".ov-reader button", "Mark as read");
    await waitFor(async () => !(await has(".ov-reader button", "Mark as read")), say("marked as read"));
    await close();
    same(await count("New reply"), 0, say("nothing left"));
  }
  assert(world.posts.every((p) => ["/api/triage/mark-read", "/api/router/send"].includes(p.path)) && sentIds().length === 2, `Something else was sent: ${JSON.stringify(world.posts.map((p) => p.path))}`);
  console.log("PASS sessions: what waits, transcripts, a reply that arrives with the click, drafts, a message on its way while the details close, chats that are gone, wide and phone");
}
