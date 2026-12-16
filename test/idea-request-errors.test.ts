import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

const script = "plugin/skills/agent-manager/idea_request.py";
const secret = "test-token-not-for-output";
const fake = `
import http.client, io, json, os, runpy, sys
case = sys.argv[1]
sys.argv = [sys.argv[2], '{"op":"status","key":"test"}']
class Fake:
    def __init__(self, *args, **kwargs): pass
    def connect(self):
        if case=="permission": raise PermissionError("private diagnostic")
        if case=="refused": raise ConnectionRefusedError()
        if case=="connect-timeout": raise TimeoutError()
    def request(self,*args):
        if case=="write": raise PermissionError("private diagnostic")
        self.token = args[-1]["Authorization"].split()[1]
    def getresponse(self):
        if case=="lost": raise ConnectionResetError(self.token)
        if case=="timeout": raise TimeoutError()
        self.status = 202 if case=="bad-receipt" else 409
        return self
    def read(self, limit):
        if case=="bad-receipt": return b'{"marker":"bad"}'
        if case=="bad-body": return self.token.encode()
        if case=="body-timeout": raise TimeoutError()
        return json.dumps({"error":"busy "+self.token+"\\n\\u001b[31m"}).encode()
    def close(self): pass
http.client.HTTPConnection = Fake
runpy.run_path(sys.argv[0], run_name="__main__")
`;
function failure(mode: string) {
  const home = mkdtempSync(join(tmpdir(), "request-"));
  try {
    const folder = join(home, ".config/agent-manager");
    mkdirSync(folder, { recursive: true });
    if (mode !== "no-token") writeFileSync(join(folder, "token"), secret);
    const env: NodeJS.ProcessEnv = { HOME: home, PATH: process.env.PATH, AM_PORT: "9876" };
    if (mode !== "no-thread") env.CODEX_THREAD_ID = "fixture";
    const run = spawnSync("python3", ["-I", "-B", "-c", fake, mode, script], { encoding: "utf8", env });
    expect(run.status).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).not.toContain(secret);
    expect(run.stderr).not.toMatch(/Traceback|private diagnostic|\x1b/);
    return run.stderr;
  } finally { rmSync(home, { recursive: true, force: true }); }
}

it.each(["no-token", "no-thread", "refused", "connect-timeout"])("distinguishes pre-send %s", mode => {
  const error = failure(mode);
  expect(error).toContain("not sent");
  expect(error).not.toContain("approval");
});
it("names the approval path only for loopback denial before sending", () => {
  expect(failure("permission")).toMatch(/not sent.*Loopback permission denied.*SKILL.md section 1.*approval/);
});
it.each(["write", "timeout", "lost", "bad-receipt"])("preserves uncertainty after %s", mode => {
  expect(failure(mode)).toBe("Request unconfirmed. Check the original key before retrying.\n");
});
it("reports HTTP rejection with sanitized server error text", () => {
  expect(failure("busy")).toContain("HTTP 409). busy [redacted]");
});
it.each(["bad-body", "body-timeout"])("retains explicit rejection with %s", mode => {
  expect(failure(mode)).toContain("HTTP 409");
});
