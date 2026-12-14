import { randomBytes } from "node:crypto";

// No form submission, external resources or redirects. If JS fails the password
// input has no name and can't be serialized into the location.
export function phoneSignInPage() {
  const nonce = randomBytes(18).toString("base64");
  return {
    policy: `default-src 'none'; connect-src 'self'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    html: `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sign in · Agent Manager</title>
<style nonce="${nonce}">
body {font: 1rem/1.5 system-ui; color: #19334a; background: #f4f7fa; margin: 12vh auto; max-width: 24rem; padding: 1.5rem}
input,button {box-sizing: border-box; width: 100%; padding: .85rem; margin-top: .6rem; font: inherit; border: 1px solid #74879a; border-radius: .6rem}
button {background: #185d52; color: white; font-weight: bold}
</style></head>
<body><main><h1>Agent Manager</h1><p>Use the phone credential from Phone access on your hub. This view is read-only.</p>
<form><label>Phone credential<input type="password" autocomplete="off" required></label>
<button>View status</button></form><p role="status"></p></main>
<script nonce="${nonce}">
const form = document.querySelector("form"), input = document.querySelector("input");
form.onsubmit = async event => {
  event.preventDefault();
  const status = document.querySelector("[role=status]");
  if (location.protocol !== "https:") {
    status.textContent = "Open the HTTPS address from Tailscale Serve.";
    return;
  }
  const token = input.value.trim();
  input.value = "";
  status.textContent = "Checking credential…";
  try {
    const response = await fetch("/phone/", {headers: {
      Authorization: "Bearer " + token, "X-AM-Phone-Sign-In": "1"
    }, redirect: "error", cache: "no-store"});
    if (response.ok) return location.replace("/phone/");
    status.textContent = "Check your phone credential and Tailscale account.";
  } catch { status.textContent = "Could not reach the hub. Try again."; }
};
</script></body></html>`,
  };
}
