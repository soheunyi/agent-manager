// Antigravity PreInvocation hook: fetches messages queued for this desktop conversation
// from the local Agent Manager and injects them as a sender-labeled userMessage step.
// Fails open (prints `{}` and exits 0) on any error, timeout, or empty inbox, and never
// logs or emits the bearer token.

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TIMEOUT_MS = 2000;

function readStdin(stream = process.stdin) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    stream.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    stream.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    stream.on("error", reject);
  });
}

function getJson(url, token, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = http.get(
      url,
      { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(timeoutMs) },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`http ${res.statusCode ?? 0}`));
          return;
        }
        const chunks = [];
        res.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on("end", () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch (err) {
            reject(err);
          }
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
  });
}

export async function runPreInvocationHook(rawInput, opts = {}) {
  let input;
  try {
    input = JSON.parse(rawInput);
  } catch {
    return {};
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) return {};
  const id = typeof input.conversationId === "string" ? input.conversationId.trim() : "";
  if (!id) return {};

  const home = opts.home ?? os.homedir();
  const port = opts.port ?? process.env.AM_PORT ?? "7777";
  const timeoutMs = opts.timeoutMs ?? TIMEOUT_MS;

  let token = "";
  try {
    token = fs.readFileSync(path.join(home, ".config", "agent-manager", "token"), "utf8").trim();
  } catch {
    return {};
  }
  if (!token) return {};

  const agent = `agy-app:${id}`;
  const url = `http://127.0.0.1:${port}/api/act/inbox?agent=${encodeURIComponent(agent)}&context=1`;

  let reply;
  try {
    reply = await getJson(url, token, timeoutMs);
  } catch {
    return {};
  }

  const combined = [reply?.contextHeader, reply?.text]
    .map((s) => (typeof s === "string" ? s.trim() : ""))
    .filter(Boolean)
    .join("\n\n");
  if (!combined) return {};
  return { injectSteps: [{ userMessage: combined }] };
}

async function main() {
  let output = {};
  try {
    const raw = await readStdin();
    output = await runPreInvocationHook(raw);
  } catch {
    output = {};
  }
  process.stdout.write(JSON.stringify(output));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().finally(() => process.exit(0));
}
