// Runs inside the normal-build browser suite, on its synthetic loopback origin. No requests reach an Agent Manager
// service. Logs stay out of the way until there are any, the first one can still be added, and a slow or failed answer
// hides nothing. The Timeline is reached from All sessions, and Phone access from Settings.
export async function verifyQuietMenus(server, cdp, waitFor, assert, setViewport, saveShot = async () => {}) {
  const at = Date.UTC(2026, 11, 5, 16, 0, 0);
  const chat = (id, title, more = {}) => ({ id, key: `codex-app:${id}`, source: "codex-app", kind: "codex", title, status: "active", projects: ["/workspace/synthetic"], lastActivityAt: at, role: "unassigned", roleNote: "", parentKey: null, parentSource: null, app: { id, model: "gpt-6.2-sol" }, ...more });
  const idea = (id, workstreamId, name) => ({ id, workstreamId, parentId: workstreamId, name, description: "", status: "open", pending: null, proposedBy: null, latestFinding: null, findingCount: 0, createdAt: at, updatedAt: at });
  const stream = (id, name, mainId) => ({ id, name, mainId, threadIds: [mainId], coordinatorId: null });
  const roots = (id) => [{ rootId: "runs", workstreamId: id, hostId: "local", label: "Local runs", enabled: true }];
  const source = (n, workstreamId, ideaId, label) => ({ sourceId: `${n}1111111-1111-4111-8111-111111111111`, workstreamId, ideaId, hostId: "local", rootId: "runs", relPath: `${label}.log`, kind: "text", label, createdAt: at, updatedAt: at, createdBy: "user" });
  const sources = { bare: [], full: [source(1, "full", "full-a", "first run")], broken: [], slow: [] };
  const posts = [], held = [];
  server.showHub({
    hubMailWorkstreams: undefined, peerEdgeCounts: undefined, peerHeldExchanges: [],
    agents: ["bare", "full", "broken", "slow"].map((id) => chat(`${id}-main`, `Chat of ${id}`)),
    workstreams: [stream("bare", "Bare project", "bare-main"), stream("full", "Full project", "full-main"), stream("broken", "Broken project", "broken-main"), stream("slow", "Slow project", "slow-main")],
    ideas: [idea("bare-a", "bare", "Bare agent"), idea("full-a", "full", "Logged agent"), idea("full-b", "full", "Quiet agent"), idea("broken-a", "broken", "Broken agent"), idea("slow-a", "slow", "Slow agent")],
  }, (req, res, url) => {
    if (url.pathname === "/api/events") return false;
    const reply = (data, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };
    const list = url.pathname.match(/^\/api\/workstreams\/(\w+)\/experiment-logs$/);
    if (list && req.method === "GET") {
      const answer = () => reply({ workstreamId: list[1], remoteLogsEnabled: false, roots: roots(list[1]), sources: sources[list[1]] });
      if (list[1] === "broken") reply({ error: "synthetic failure" }, 500);
      else if (list[1] === "slow" && held !== null && !held.open) held.push(answer);
      else answer();
      return true;
    }
    if (list && req.method === "POST") {
      let raw = "";
      req.on("data", (chunk) => (raw += chunk));
      req.on("end", () => {
        const body = JSON.parse(raw);
        posts.push(body);
        const made = source(2 + posts.length, list[1], body.ideaId ?? null, body.label ?? body.relPath);
        sources[list[1]].push(made);
        reply({ source: made });
      });
      return true;
    }
    const one = url.pathname.match(/^\/api\/experiment-logs\/([^/]+)(\/tail)?$/);
    if (one && req.method === "DELETE") {
      for (const id of Object.keys(sources)) sources[id] = sources[id].filter((s) => s.sourceId !== one[1]);
      reply({ sourceId: one[1], deleted: true });
      return true;
    }
    if (one) {
      reply({ status: "ok", text: "step 1", bytesRead: 6, fileSize: 6, truncatedStart: false, truncatedLines: 0 });
      return true;
    }
    if (url.pathname.startsWith("/api/timeline")) {
      reply({ since: at - 3_600_000, until: at, events: { "bare-main": [{ at: at - 1_800_000, status: "working" }] } });
      return true;
    }
    if (url.pathname.startsWith("/api/")) {
      reply({}, 404);
      return true;
    }
    return false;
  });
  const has = (sel, text) => cdp.evalJs(`__ui.all(${JSON.stringify(sel)}, ${JSON.stringify(text)}).length > 0`);
  const click = (sel, text) => cdp.evalJs(`__ui.click(${JSON.stringify(sel)}, ${JSON.stringify(text)})`);
  const items = () => cdp.evalJs(`__ui.all('[role=menuitem] .ov-menu-label').map((e) => e.textContent)`);
  const open = async (name, isAgent) => {
    await cdp.evalJs(`__ui.jump(${JSON.stringify(name)})`);
    await waitFor(() => (isAgent ? has(".ov-idea-head h1", name) : has(".ov-stream.is-open", name)), `${name} open`);
  };
  const menu = async (label) => {
    await click("button", label);
    const found = await items();
    await cdp.evalJs(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await waitFor(async () => (await items()).length === 0, `${label} closed`);
    return found;
  };
  const tab = () => has(".ov-idea-head [role=tab]", "Logs");

  await setViewport(cdp, 1440, 900);
  await waitFor(() => has(".ov-stream", "Bare project"), "Projects of the logs check");

  // No log anywhere: no tab and no menu entry, but the project's own menu can add the first.
  await open("Bare project", false);
  await waitFor(async () => !(await menu("More")).includes("Experiment logs"), "Logs left the menu of a project without any");
  await open("Bare agent", true);
  assert(!(await tab()), "An agent without logs shows the Logs tab");
  assert((await menu("More")).includes("Timeline"), "The project's own Timeline is gone from its menu");
  assert((await menu("Edit Bare project")).includes("Add experiment log…"), "The first log cannot be added");
  await saveShot(cdp, "quiet-no-logs");
  await click("button", "Edit Bare project");
  await click("[role=menuitem]", "Add experiment log…");
  await waitFor(() => has(".ov-sheet .exp-logs-form button", "Register"), "Form for the first log");
  await saveShot(cdp, "quiet-add-log");
  await cdp.evalJs(`(() => { const form = document.querySelector('.exp-logs-form'); __ui.type(form.querySelector('input'), 'run-01/train.log'); const pick = [...form.querySelectorAll('select')].at(-1); pick.value = 'bare-a'; pick.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await click(".exp-logs-form button", "Register");
  await waitFor(() => posts.length === 1, "First log registered");
  assert(posts[0].relPath === "run-01/train.log" && posts[0].ideaId === "bare-a", `Wrong registration: ${JSON.stringify(posts[0])}`);
  await waitFor(() => has(".ov-sheet .exp-log-label", "run-01/train.log"), "The new log in the list");
  await cdp.evalJs("__ui.escape()");
  await waitFor(tab, "Logs tab after the first log");
  assert((await menu("More")).includes("Experiment logs"), "The logs of the project are not in the menu after the first one");
  assert(!(await menu("Edit Bare project")).includes("Add experiment log…"), "Two ways to add a log");

  // The last log removed: the open tab stays for this visit, and is gone on the next.
  await click(".ov-idea-head [role=tab]", "Logs");
  await waitFor(() => has(".ov-logs .exp-log-remove", "Remove"), "Log in the agent's tab");
  await click(".ov-logs .exp-log-remove", "Remove");
  await waitFor(async () => !(await has(".ov-logs .exp-log-label")), "Log removed");
  assert(await tab(), "Removing the last log closed the tab under the user");
  await open("Logged agent", true);
  assert(await tab(), "An agent with a log has no Logs tab");
  await open("Quiet agent", true);
  assert(!(await tab()), "An agent without its own log shows an empty tab");
  assert((await menu("More")).includes("Experiment logs"), "The logs of the project got out of reach from an agent without its own");
  await open("Bare agent", true);
  assert(!(await tab()), "The empty Logs tab came back");

  // Not knowing hides nothing.
  await open("Broken agent", true);
  await waitFor(tab, "Logs tab after a failed answer");
  assert((await menu("More")).includes("Experiment logs"), "A failed answer took the logs out of the menu");
  await open("Slow agent", true);
  assert(held.length > 0 && (await tab()) && (await menu("More")).includes("Experiment logs"), "A slow answer hid the logs");
  held.open = true;
  for (const answer of held.splice(0)) answer();
  await waitFor(async () => !(await tab()), "Logs tab gone once the answer says there are none");

  // The rail names what is used often. Timeline and Phone access are one step further.
  const rail = () => cdp.evalJs(`__ui.all('.ov-rail-btn').map((e) => e.getAttribute('aria-label').split('.')[0] + (e.getAttribute('aria-current') ? '*' : ''))`);
  assert(JSON.stringify(await rail()) === JSON.stringify(["Projects*", "Search & Triage", "All sessions", "Settings"]), `Unexpected rail: ${await rail()}`);
  await click(".ov-rail button", "All sessions");
  await click(".ov-section-side button", "Timeline");
  await waitFor(() => has(".ov-timeline h1", "Timeline"), "Timeline from All sessions");
  assert((await rail()).includes("All sessions*"), "The rail does not say where the Timeline is");
  await click(".ov-timeline button", "All sessions");
  await waitFor(() => has(".ov-sessions"), "Back to All sessions");
  await click(".ov-rail button", "Settings");
  await waitFor(() => has(".ov-section h1", "Settings"), "Settings open");
  assert(await has(".ov-section h2", "Phone access"), "Phone access is not in the settings");
  await saveShot(cdp, "quiet-settings");

  // The same on a phone, where the first log is added from the sidebar.
  await setViewport(cdp, 360, 780);
  const side = () => click("button", "Show the sidebar");
  const overflow = () => cdp.evalJs(`document.documentElement.scrollWidth - document.documentElement.clientWidth`);
  await side();
  await click(".ov-rail button", "All sessions");
  await waitFor(() => has(".ov-sessions"), "All sessions on a phone");
  await side();
  await click(".ov-drawer .ov-section-side button", "Timeline");
  await waitFor(() => has(".ov-timeline h1", "Timeline"), "Timeline on a phone");
  assert(!(await has(".ov-drawer")), "The sidebar stayed over the Timeline");
  assert((await overflow()) <= 1, "The Timeline is wider than the phone");
  await saveShot(cdp, "quiet-phone-timeline");
  await cdp.evalJs(`__ui.jump("Bare project")`);
  await waitFor(async () => !(await has(".ov-timeline")), "Project on a phone");
  await side();
  await waitFor(() => has(".ov-drawer h1", "Bare project"), "Project in the sidebar");
  await click(".ov-drawer button", "Edit project");
  await click("[role=menuitem]", "Add experiment log…");
  await waitFor(() => has(".ov-sheet .exp-logs-form button", "Register"), "Form for the first log on a phone");
  assert(!(await has(".ov-drawer")), "The sidebar stayed over the form");
  assert((await overflow()) <= 1, "The form is wider than the phone");
  await saveShot(cdp, "quiet-phone-add-log");
  await cdp.evalJs("__ui.escape()");
  await waitFor(async () => !(await has(".ov-sheet")), "Form closed");
  console.log("PASS quiet menus: logs only where there are any, first log, failed and slow answers, Timeline and Settings, wide and phone");
}
