// Runs inside the normal-build browser suite, on its synthetic loopback origin. No requests reach an Agent Manager
// service. The Timeline is reached from All sessions, and Phone access from Settings.
export async function verifyQuietMenus(server, cdp, waitFor, assert, setViewport, saveShot = async () => {}) {
  const at = Date.UTC(2026, 11, 5, 16, 0, 0);
  const chat = (id, title, more = {}) => ({ id, key: `codex-app:${id}`, source: "codex-app", kind: "codex", title, status: "active", projects: ["/workspace/synthetic"], lastActivityAt: at, role: "unassigned", roleNote: "", parentKey: null, parentSource: null, app: { id, model: "gpt-6.2-sol" }, ...more });
  const idea = (id, workstreamId, name) => ({ id, workstreamId, parentId: workstreamId, name, description: "", status: "open", pending: null, proposedBy: null, latestFinding: null, findingCount: 0, createdAt: at, updatedAt: at });
  const stream = (id, name, mainId) => ({ id, name, mainId, threadIds: [mainId], coordinatorId: null });
  server.showHub({
    hubMailWorkstreams: undefined, peerEdgeCounts: undefined, peerHeldExchanges: [],
    agents: ["bare"].map((id) => chat(`${id}-main`, `Chat of ${id}`)),
    workstreams: [stream("bare", "Bare project", "bare-main")],
    ideas: [idea("bare-a", "bare", "Bare agent")],
  }, (req, res, url) => {
    if (url.pathname === "/api/events") return false;
    const reply = (data, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };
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

  await setViewport(cdp, 1440, 900);
  await waitFor(() => has(".ov-stream", "Bare project"), "The project");

  await open("Bare agent", true);
  const entries = await menu("More");
  assert(entries.includes("Timeline"), "The project's own Timeline is gone from its menu");

  // The rail names what is used often. Timeline and Phone access are one step further.
  const rail = () => cdp.evalJs(`__ui.all('.ov-rail-btn').map((e) => e.getAttribute('aria-label').split('.')[0] + (e.getAttribute('aria-current') ? '*' : ''))`);
  assert(JSON.stringify(await rail()) === JSON.stringify(["Projects*", "All sessions", "Settings"]), `Unexpected rail: ${await rail()}`);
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

  // The same on a phone.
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
  await cdp.evalJs("__ui.escape()");
  await waitFor(async () => !(await has(".ov-drawer")), "Sidebar closed");
  console.log("PASS quiet menus: Timeline and Settings, wide and phone");
}
