// Agent text is untrusted. Populate DOM text nodes only.
export function controlPage(nonce: string) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Laptop Control · Project Atlas</title>
<style nonce="${nonce}">
body{font:16px/1.5 system-ui;color:#203349;background:#f2f5f7;max-width:42rem;margin:auto;padding:1rem}
article{background:white;border-radius:1rem;padding:1rem;margin:.8rem 0}
h1,h2,h3,p{margin:.45rem 0;overflow-wrap:anywhere}
h2{margin-top:1.6rem} h3{font-size:1.1rem} pre{white-space:pre-wrap;overflow-wrap:anywhere}
button,textarea{font:inherit;border:1px solid #637886;border-radius:.55rem;padding:.6rem;min-height:44px}
textarea{width:100%;box-sizing:border-box} button{margin:.25rem .5rem .25rem 0;color:white;background:#185d52}
button.stop{background:#902923}button:disabled{opacity:.5}small{color:#496175}
</style></head><body><h1>Laptop Control</h1>
<button id="reload">Refresh</button><p role="status"></p><main></main>
<script nonce="${nonce}">
const root = "/phone/control/";
const main = document.querySelector("main"), statusLine = document.querySelector("[role=status]");
const reload = document.querySelector("#reload");
function add(parent, tag, text) {
  const el = document.createElement(tag);
  el.textContent = text;
  parent.append(el);
  return el;
}
function show(host) {
  add(main,"h2",host.machine + (host.offline ? " · offline" : " · online"));
  add(main,"small",host.received ? "Last report " + new Date(host.received).toLocaleString() : "Awaiting first report");
  for (const item of host.recent) add(main,"p",item.pane + " · " + item.action + " · " + item.state);
  for (const route of host.ideas ?? []) {
    const card = add(main,"article","");
    add(card,"h3","Persistent agent " + route.idea);
    add(card,"small","Connected chat · " + route.pane);
    const input = add(card,"textarea","");
    input.setAttribute("aria-label","Message to agent " + route.idea);
    input.maxLength = 4000;
    add(card,"small","Messages to an agent wait up to 7 days. Limit of 32 waiting per phone credential.");
    const send = add(card,"button","Message agent");
    let attempt;
    send.onclick = async () => {
      const text = input.value.trim();
      if (!text) return;
      if (!attempt || attempt.text !== text) attempt = { id:crypto.randomUUID(),idea:route.idea,text };
      send.disabled = true;
      try {
        const response = await fetch(root + "idea-messages",{method:"POST",redirect:"error",
          headers:{"Content-Type":"application/json","X-AM-Control":"1"},body:JSON.stringify(attempt)});
        if (!response.ok) throw Error();
        input.value = "";
        attempt = undefined;
        statusLine.textContent = "Queued for the agent’s connected chat.";
      } catch { statusLine.textContent = "Delivery unconfirmed. Retry this message to check."; }
      finally { send.disabled = false; }
    };
  }
  for (const action of host.actions ?? []) {
    const panel = add(main,"article","");
    add(panel,"small","Hub action requested by " + host.machine);
    add(panel,"h3",action.name + " · " + action.kind);
    add(panel,"p",action.result || action.state);
    if (action.state !== "pending") continue;
    add(panel,"p",action.target || "Configuration changed. Deny this request.");
    for (const approve of action.target ? [false, true] : [false]) {
      const label = approve ? "Run once" : "Deny";
      const btn = add(panel,"button",label);
      btn.onclick = async () => {
        if (approve && !confirm("Run " + action.kind + " " + action.name + " (" + action.target + ") on behalf of " + host.machine + "?")) return;
        for (const el of panel.querySelectorAll("button")) el.disabled = true;
        try {
          const response = await fetch(root + "actions",{ method:"POST", redirect:"error",
            headers:{"Content-Type":"application/json","X-AM-Control":"1"},
            body:JSON.stringify({machine:host.machine,id:action.id,approve}) });
          statusLine.textContent = response.ok ? "Decision recorded. Refresh for status." : "Decision rejected. Refresh to check access.";
        } catch { statusLine.textContent = "Result unknown. Check status before another request."; }
      };
    }
  }
  for (const agent of host.agents) {
    const card = add(main,"article","");
    add(card,"h3",agent.provider + " · " + agent.pane + " · " + agent.status);
    if (agent.unread) add(card,"p","Unread reply");
    if (agent.summary) { add(card,"small","Shared result"); add(card,"pre",agent.summary); }
    if (agent.approval) add(card,"pre",agent.approval);
    const app = agent.provider.endsWith("-app");
    if (host.offline && (!app || agent.provider === "agy-app")) continue;
    function button(action,label,input) {
      const el = add(card,"button",label);
      el.className = action;
      el.onclick = async () => {
        const text = input?.value.trim();
        if (input && !text) return;
        if (!confirm(label + " on " + host.machine + " " + agent.pane + "?")) return;
        const command = { id:crypto.randomUUID(), pane:agent.pane, session:agent.session, revision:agent.revision, action, text };
        for (const child of card.querySelectorAll("button")) child.disabled = true;
        try {
          const response = await fetch(root + "commands",{method:"POST",redirect:"error",
            headers:{"Content-Type":"application/json","X-AM-Control":"1"},
            body:JSON.stringify({machine:host.machine,command})});
          statusLine.textContent = response.ok ? "Queued. Refresh to check delivery." : "Command rejected. Refresh to check access and state.";
          if (response.ok && input) input.value = "";
        } catch { statusLine.textContent = "Delivery unknown. Check the pane before retrying."; }
      };
    }
    if (app && !host.offline) button("open","Open on machine");
    if (app ? agent.provider !== "agy-app" : ["done","idle"].includes(agent.status)) {
      const input = add(card,"textarea","");
      input.setAttribute("aria-label","Instruction for " + agent.pane);
      input.maxLength = 4000;
      button("send",host.offline ? "Queue for reconnect (24 hours)" : "Send instruction",input);
    }
    if (agent.status === "blocked" && agent.approval) button("approve","Approve once");
    if (!app && ["working","blocked"].includes(agent.status)) button("stop","Stop turn");
  }
}
async function refresh() {
  reload.disabled = true;
  main.replaceChildren();
  try {
    const response = await fetch(root + "status",{redirect:"error",cache:"no-store"});
    if (response.status === 401 || response.status === 403) {
      statusLine.textContent = response.status === 401 ? "Session expired. " : "Check your machine access. ";
      add(statusLine,"a","Sign in again").href = root;
      return;
    }
    if (!response.ok) throw Error();
    const hosts = await response.json();
    statusLine.textContent = "Updated " + new Date().toLocaleTimeString();
    hosts.forEach(show);
  } catch { statusLine.textContent = "Check your connection, phone sign-in and machine grants."; }
  finally { reload.disabled = false; }
}
reload.onclick = refresh;
refresh();
</script></body></html>`;
}
