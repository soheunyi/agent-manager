import { execFile } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

let home: string;
let server: http.Server;
let port: string;
let requests: string[];
let messages: string[];
let status: number;
const token = "private-test-credential";
const config = () => path.join(home, ".config", "agent-manager");

beforeEach(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "agy-relay-"));
  fs.mkdirSync(config(), { recursive: true });
  fs.writeFileSync(path.join(config(), "token"), token);
  messages = ["first"];
  requests = [];
  status = 200;
  server = http.createServer((req, res) => {
    requests.push(req.url!);
    if (!status) return;
    res.writeHead(status);
    const peek = req.url!.includes("peek=1");
    res.end(JSON.stringify({ messages, text: messages.join("\n") }));
    if (!peek) messages = [];
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("no listener");
  port = String(addr.port);
});

afterEach(() => {
  server.closeAllConnections();
  server.close();
  fs.rmSync(home, { recursive: true, force: true });
});

function run(args: string[], input = "", current = "chat") {
  return new Promise<{ code: number; stdout: string; stderr: string }>(resolve => {
    const child = execFile(process.execPath, ["plugin/hooks/inbox-hook.mjs", ...args], {
      env: { ...process.env, HOME: home, AM_PORT: port, ANTIGRAVITY_CONVERSATION_ID: current },
      timeout: 10000,
    }, (err, stdout, stderr) => resolve({ code: err ? Number(err.code) : 0, stdout, stderr }));
    child.stdin?.end(input);
  });
}

const unavailable = { code: 1, stdout: "", stderr: "Agent Manager inbox unavailable.\n" };
const notice = { injectSteps: [{ systemMessage: { systemMessage: expect.stringContaining("--read chat") } }] };
async function peek(invocationNum: number, conversationId = "chat") {
  const result = await run([], JSON.stringify({ conversationId, invocationNum }));
  expect(result.code).toBe(0);
  expect(result.stderr).toBe("");
  return JSON.parse(result.stdout);
}

it("rejects missing, malformed and mismatched conversations before any request", async () => {
  expect(await peek(1, "chat; echo unexpected")).toEqual({});
  expect(await run(["--read"])).toEqual(unavailable);
  expect(await run(["--read", "bad id"], "", "")).toEqual(unavailable);
  expect(await run(["--read", "other"])).toEqual(unavailable);
  fs.unlinkSync(path.join(config(), "token"));
  expect(await run(["--read", "chat"])).toEqual(unavailable);
  expect(requests).toEqual([]);
}, 20000);

it.each([401, 500, 0])("distinguishes read failure from an empty inbox (0 means timeout), status %i", async code => {
  status = code;
  expect(await run(["--read", "chat"])).toEqual(unavailable);
  expect(requests).toEqual(["/api/act/inbox?agent=agy-app%3Achat"]);
}, 15000);

it("reports unavailable server without leaking credentials", async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
  expect(await run(["--read", "chat"])).toEqual(unavailable);
});

it("retries on batch change, expiry and turn start, then consumes mail once", async () => {
  expect(await peek(1)).toEqual(notice);
  expect(await peek(2)).toEqual({});
  messages.push("second");
  expect(await peek(3)).toEqual(notice);
  const dir = path.join(config(), "agy-notices");
  const file = path.join(dir, fs.readdirSync(dir)[0]!);
  expect(fs.readFileSync(file, "utf8")).toMatch(/^[a-f0-9]{64}$/);
  const past = new Date(Date.now() - 61000);
  fs.utimesSync(file, past, past);
  expect(await peek(4)).toEqual(notice);
  expect(await peek(0)).toEqual(notice);
  expect(await run(["--read", "chat"])).toEqual({ code: 0, stdout: "first\nsecond", stderr: "" });
  expect(await run(["--read", "chat"])).toEqual({ code: 0, stdout: "", stderr: "" });
  expect(await peek(1)).toEqual({});
}, 25000);

it("still notifies if the cache cannot be created", async () => {
  fs.writeFileSync(path.join(config(), "agy-notices"), "occupied");
  expect(await peek(2)).toEqual(notice);
  expect(messages).toEqual(["first"]);
});
