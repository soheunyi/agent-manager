// Opt-in Antigravity Desktop sidecar that long-polls the local Agent Manager server for wake offers.
// Dependency-free Node script. Never logs tokens, never runs a shell, and never launches or focuses the app.
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const UUID_RE = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const OFFER_ID_RE = /^[a-zA-Z0-9._:-]{1,128}$/;
const NOTICE_TITLE = "Agent Manager";
const POLL_REQUEST_TIMEOUT_MS = 35_000;
const RESULT_REQUEST_TIMEOUT_MS = 5_000;
// Shorter than the server's 15 s result wait, so a slow call still reports in time.
const AGENTAPI_TIMEOUT_MS = 10_000;
const MIN_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 30_000;

export function isValidConversationId(value) {
  return typeof value === "string" && UUID_RE.test(value);
}

export function isValidMessageId(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function isValidOfferId(value) {
  return typeof value === "string" && OFFER_ID_RE.test(value);
}

export function wakeMessageText(conversationId, messageId) {
  return `[Agent Manager] Inbox message #${messageId} is waiting; read it once with node ~/.gemini/config/plugins/agent-manager/hooks/inbox-hook.mjs --read ${conversationId} or the agent-manager skill.`;
}

function readToken(home) {
  try {
    const token = fs.readFileSync(path.join(home, ".config", "agent-manager", "token"), "utf8").trim();
    return token.length > 0 ? token : "";
  } catch {
    return "";
  }
}

function resolvePort(rawPort) {
  const n = Number(rawPort ?? "7777");
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : 7777;
}

function requestJson(opts) {
  const { method, port, route, token, body, timeoutMs, signal } = opts;
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), "utf8");
    const headers = { Authorization: `Bearer ${token}` };
    if (payload !== null) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = String(payload.length);
    }
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: route,
        method,
        headers,
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on("end", () => {
          const status = res.statusCode ?? 0;
          if (status === 204) {
            resolve({ status, data: null });
            return;
          }
          const raw = Buffer.concat(chunks).toString("utf8");
          if (status < 200 || status >= 300) {
            resolve({ status, data: null });
            return;
          }
          try {
            resolve({ status, data: raw ? JSON.parse(raw) : null });
          } catch {
            reject(new Error("invalid JSON response"));
          }
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function defaultRunAgentApi(args) {
  return new Promise((resolve) => {
    execFile("agentapi", args, { shell: false, timeout: AGENTAPI_TIMEOUT_MS, windowsHide: true }, (err) => {
      resolve(!err);
    });
  });
}

/**
 * Validates one wake offer and runs `agentapi` by argument array without a shell.
 * Never passes message text, sender, or chat titles.
 */
export async function handleOffer(offer, runAgentApi = defaultRunAgentApi) {
  if (!offer || typeof offer !== "object") return { id: null, ok: false, reason: "invalid offer" };
  const id = isValidOfferId(offer.id) ? offer.id : null;
  if (!id || !isValidConversationId(offer.conversation) || !isValidMessageId(offer.message)) {
    return { id, ok: false, reason: "invalid fields" };
  }
  const content = wakeMessageText(offer.conversation, offer.message);
  const args = ["send-message", `--title=${NOTICE_TITLE}`, offer.conversation, content];
  const ok = await Promise.resolve(runAgentApi(args)).then(Boolean, () => false);
  return { id, ok, reason: ok ? "queued" : "agentapi failed" };
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function runSidecarLoop(opts = {}) {
  const home = opts.home ?? os.homedir();
  const port = resolvePort(opts.port ?? process.env.AM_PORT);
  const signal = opts.signal;
  const runAgentApi = opts.runAgentApi ?? defaultRunAgentApi;
  const log = opts.log ?? ((line) => process.stderr.write(`[am-agy-wake] ${line}\n`));
  const minBackoffMs = opts.minBackoffMs ?? MIN_BACKOFF_MS;
  const maxBackoffMs = opts.maxBackoffMs ?? MAX_BACKOFF_MS;
  const pollTimeoutMs = opts.pollTimeoutMs ?? POLL_REQUEST_TIMEOUT_MS;
  const resultTimeoutMs = opts.resultTimeoutMs ?? RESULT_REQUEST_TIMEOUT_MS;
  const getToken = opts.readToken ?? (() => readToken(home));

  let backoff = minBackoffMs;
  while (!signal?.aborted) {
    const token = getToken();
    if (!token) {
      log("token unavailable; waiting before retry");
      await sleep(backoff, signal);
      backoff = Math.min(maxBackoffMs, backoff * 2);
      continue;
    }
    let reply;
    try {
      reply = await requestJson({
        method: "GET",
        port,
        route: "/api/agy-wake/poll",
        token,
        timeoutMs: pollTimeoutMs,
        signal,
      });
    } catch {
      if (signal?.aborted) break;
      log(`poll failed; retrying in ${backoff}ms`);
      await sleep(backoff, signal);
      backoff = Math.min(maxBackoffMs, backoff * 2);
      continue;
    }
    if (reply.status === 204) {
      backoff = minBackoffMs;
      continue;
    }
    if (reply.status !== 200) {
      log(`poll returned HTTP ${reply.status}; retrying in ${backoff}ms`);
      await sleep(backoff, signal);
      backoff = Math.min(maxBackoffMs, backoff * 2);
      continue;
    }
    const outcome = await handleOffer(reply.data, runAgentApi);
    if (!outcome.ok) log(`wake rejected or failed (${outcome.reason})`);
    if (!outcome.id) {
      // Nothing to report back. Without a pause a broken reply would repeat at full speed.
      await sleep(backoff, signal);
      backoff = Math.min(maxBackoffMs, backoff * 2);
    } else {
      backoff = minBackoffMs;
      try {
        const report = await requestJson({
          method: "POST",
          port,
          route: "/api/agy-wake/result",
          token,
          body: { id: outcome.id, ok: outcome.ok },
          timeoutMs: resultTimeoutMs,
          signal,
        });
        if (report.status !== 200) log(`wake result returned HTTP ${report.status}`);
      } catch {
        if (signal?.aborted) break;
        log("failed to report wake result");
      }
    }
  }
}

async function main() {
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  await runSidecarLoop({ signal: controller.signal });
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(() => {
    process.stderr.write("[am-agy-wake] exited unexpectedly\n");
    process.exitCode = 1;
  });
}
