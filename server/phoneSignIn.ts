import { randomBytes } from "node:crypto";

// Stable IDs and autocomplete hints let password managers identify the fields.
// Neither input has a name. Native form submission is also blocked by CSP.
export function phoneSignInPage(mode: "status" | "control" | "access-needed" | "research" | "research-needed" = "status") {
  const nonce = randomBytes(18).toString("base64");
  const research = mode === "research" || mode === "research-needed";
  const control = mode !== "status" && !research;
  const path = research ? "/phone/research/" : control ? "/phone/control/" : "/phone/";
  const name = research ? "Research" : control ? "Laptop Control" : "Phone status";
  return {
    policy: `default-src 'none'; connect-src 'self'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    html: `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${name} · Project Atlas</title>
<style nonce="${nonce}">
* {box-sizing:border-box}
body {font:1rem/1.5 system-ui;color:#19334a;background:#f4f7fa;margin:0;padding:clamp(1rem,9vh,5rem) 1rem}
main {max-width:26rem;margin:auto}
header {display:flex;align-items:center;gap:.65rem;font-weight:650;margin:0 0 1.4rem .2rem}
svg {background:#185d52;border-radius:.6rem;padding:.4rem}
section {border:1px solid #d9e3e9;background:white;border-radius:1.2rem;padding:clamp(1rem,5vw,1.6rem)}
h1 {font-size:1.6rem;letter-spacing:-.03em;line-height:1.2;margin:0}
p {color:#486174;margin:.6rem 0 1.3rem}
label,button {font-weight:600}
input,button {width:100%;padding:.8rem;font:inherit;border:1px solid #74879a;border-radius:.65rem}
input {margin:.4rem 0 1rem;min-width:0}
button {background:#185d52;color:white;font-weight:650;border:none}
button:disabled {opacity:.65}
:focus-visible {outline:3px solid #25786c;outline-offset:3px}
details {margin-top:1.1rem;font-size:.94rem;color:#486174}
summary {color:#185d52;font-weight:600;cursor:pointer}
details p {margin-bottom:0}
[role=status] {margin:1rem 0 0;color:#773d20}
[role=status]:empty {display:none}
footer {font-size:.88rem;text-align:center;color:#546b7a;margin:1rem auto}
</style></head>
<body><main>
<header><svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="1.8" aria-hidden="true"><rect x="2" y="3" width="20" height="14" rx="3"/><path d="M8 21h8M12 17v4M6 10h3l2-4 3 8 2-4h2"/></svg>Project Atlas</header>
<section>
<h1>${name}</h1>
<p>${mode === "access-needed" ? "Machine access is unavailable. Sign in with a credential that has access, or check your grant on the hub." :
    mode === "research-needed" ? "This credential has no research access. Sign in with one that has, or allow a project for it on the hub." :
    research ? "Sign in to read your projects." :
    control ? "Sign in to view and control your connected machines." : "Sign in to view your read-only dashboard."}</p>
<form id="phone-sign-in" autocomplete="on">
<label for="phone-account">Username for AutoFill</label>
<input type="text" id="phone-account" autocomplete="username" value="Agent Manager" autocapitalize="none" spellcheck="false" enterkeyhint="next">
<label for="phone-credential">Phone credential</label>
<input id="phone-credential" type="password" autocomplete="current-password" autocapitalize="none" spellcheck="false" enterkeyhint="go" placeholder="Use AutoFill or paste" required>
<button type="submit">Sign in</button>
</form><p role="status"></p>
<details><summary>Set up iPhone Passwords</summary>
<p>Save your phone credential as the password for this site in the Passwords app. Use <strong>Agent Manager</strong> as the username. Next time, tap the field and choose the saved password.</p>
</details>
</section>
<footer>Private via Tailscale · 24-hour sign-in</footer>
</main>
<script nonce="${nonce}">
const form = document.querySelector("form"), input = document.getElementById("phone-credential");
const button = form.querySelector("button"), statusLine = document.querySelector("[role=status]");
const path = "${path}";
window.addEventListener("pagehide", () => { input.value = ""; });
form.onsubmit = async event => {
  event.preventDefault();
  if (button.disabled) return;
  if (location.protocol !== "https:") {
    input.value = "";
    statusLine.textContent = "Open the HTTPS address from Tailscale Serve.";
    return;
  }
  const token = input.value.trim();
  if (!token) return;
  button.disabled = true;
  statusLine.textContent = "Checking credential…";
  try {
    const response = await fetch(path, {headers: {
      Authorization: "Bearer " + token, "X-AM-Phone-Sign-In": "1"
    }, redirect: "error", cache: "no-store"});
    if (response.status === 204) return location.replace(path);
    statusLine.textContent = ${research ? '"Check your phone credential, Tailscale account and research access."' : control ? '"Check your phone credential, Tailscale account and machine access."' : '"Check your phone credential and Tailscale account."'};
  } catch { statusLine.textContent = "Could not reach the hub. Try again."; }
  input.value = "";
  button.disabled = false;
};
</script></body></html>`,
  };
}
