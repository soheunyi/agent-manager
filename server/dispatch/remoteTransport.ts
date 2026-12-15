// Optional client for RemoteExecutor.step. No enrollment, background polling or worker startup.
import https from "node:https";
import { runnerKey, remoteSessionKey, type RunnerRef, type RemoteSession } from "../../shared/herdrDispatchProtocol.ts";
import { uniqueId } from "../../shared/hubProtocol.ts";
import { dispatchDigest } from "./remoteAuthority.ts";
import type { RemoteExecutor } from "./remoteExecutor.ts";

type Send = Parameters<RemoteExecutor["step"]>[0];
type Reply = Awaited<ReturnType<Send>>;
const hostName = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.ts\.net$/;
const digest = /^[a-f0-9]{64}$/;
const identity = ["machine", "enrollment", "executor", "herdr"];
const limit = 64 * 1024;

function requireValid(ok: unknown): asserts ok {
  if (!ok) throw new Error("Unexpected dispatch exchange");
}

function exact(value: unknown, keys: string[]) {
  requireValid(
    value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      Object.keys(value).length === keys.length &&
      keys.every((key) => Object.hasOwn(value, key)),
  );
}

// Validate the serialized request. Never pass caller-supplied options, paths or a task brief.
function validateRequest(body: Record<string, unknown>, key: string) {
  const { op, runner, seq, id, digest: hash } = body;
  exact(runner, identity);
  requireValid(
    runnerKey(runner as RunnerRef) === key && typeof seq === "number" && Number.isSafeInteger(seq) && seq > 0,
  );
  const base = ["op", "runner", "seq"];
  if (op === "poll") return exact(body, base);
  requireValid(op === "claim" || op === "begin" || op === "report");
  requireValid(typeof id === "string" && uniqueId.test(id) && typeof hash === "string" && digest.test(hash));
  exact(body, [...base, "id", "digest", ...(op === "report" ? ["outcome"] : [])]);
  if (op !== "report") return;
  const outcome = body.outcome as { result: string; session?: RemoteSession };
  if (outcome.result === "started") {
    exact(outcome, ["result", "session"]);
    exact(outcome.session, [...identity, "pane", "provider", "session"]);
    requireValid(outcome.session && runnerKey(outcome.session) === key);
    remoteSessionKey(outcome.session);
  } else {
    exact(outcome, ["result"]);
    requireValid(outcome.result === "uncertain" || outcome.result === "rejected");
  }
}

function validateReply(request: Record<string, unknown>, reply: Reply, key: string) {
  requireValid(reply.seq === request.seq);
  switch (request.op) {
    case "poll":
      exact(reply, ["seq", "offer"]);
      if (reply.offer !== null) {
        exact(reply.offer, ["id", "digest"]);
        requireValid(
          reply.offer &&
            typeof reply.offer.id === "string" &&
            uniqueId.test(reply.offer.id) &&
            typeof reply.offer.digest === "string" &&
            digest.test(reply.offer.digest),
        );
      }
      break;
    case "claim":
      exact(reply, ["seq", "grant"]);
      if (reply.grant !== null) {
        requireValid(
          reply.grant &&
            dispatchDigest(reply.grant) === request.digest &&
            reply.grant.task.id === request.id &&
            runnerKey(reply.grant.runner) === key,
        );
      }
      break;
    case "begin":
      exact(reply, ["seq", "begin"]);
      requireValid(reply.begin === null || reply.begin === request.id);
      break;
    case "report":
      exact(reply, ["seq", "ack"]);
      requireValid(reply.ack === request.id);
      break;
    default:
      throw new Error("Unknown operation");
  }
}

function post(host: string, token: string, payload: string) {
  return new Promise<Reply>((resolve, reject) => {
    // One connection to the configured TLS identity. Node's request does not follow redirects.
    const req = https.request(
      {
        hostname: host,
        servername: host,
        port: 8443,
        path: "/device/dispatch/v1",
        method: "POST",
        rejectUnauthorized: true,
        agent: false,
        signal: AbortSignal.timeout(10000),
        headers: { "content-type": "application/json", authorization: "Bearer " + token },
      },
      async (response) => {
        try {
          requireValid(response.statusCode === 200 && response.headers["content-type"] === "application/json");
          const chunks: Buffer[] = [];
          let size = 0;
          for await (const chunk of response) {
            size += chunk.length;
            requireValid(size <= limit);
            chunks.push(chunk);
          }
          requireValid(response.complete);
          resolve(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))));
        } catch (error) {
          response.destroy();
          reject(error);
        }
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

export function dispatchTransport(host: string, token: string, runner: RunnerRef): Send {
  if (
    typeof host !== "string" ||
    !hostName.test(host) ||
    typeof token !== "string" ||
    !/^amr_[a-f0-9]{64}$/.test(token)
  ) {
    throw new Error("Expected a private hub name and a dispatch credential");
  }
  const key = runnerKey(runner);
  return async (body) => {
    try {
      const payload = JSON.stringify(body);
      requireValid(Buffer.byteLength(payload) <= limit);
      const request = JSON.parse(payload);
      validateRequest(request, key);
      const reply = await post(host, token, payload);
      validateReply(request, reply, key);
      return reply;
    } catch {
      // A lost reply does not prove non-delivery. Recovery belongs to the journal and authority.
      throw new Error("Dispatch exchange not confirmed. Check the operation before retrying.");
    }
  };
}
