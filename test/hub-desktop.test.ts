import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { desktopCommand, desktopReport } from "../server/hubDesktop.ts";
import { bufferMail, pickupMail } from "../server/hubMail.ts";
import { codexRowToView } from "../server/sources/codexApp.ts";
import { allowed, parseAgent } from "../shared/hubProtocol.ts";

it("delivers buffered instructions once to the intended app and session while the desktop manager is offline", () => {
  const root = mkdtempSync(path.join(tmpdir(), "am-mail-"));
  const file = path.join(root, ".config/agent-manager/node/mail.db");
  try {
    expect(bufferMail("codex", "a", "id1", "test instruction", file)).toBe(1);
    expect(bufferMail("codex", "a", "id1", "test instruction", file)).toBeNull();
    expect(pickupMail("claude", "a", file)).toBe("");
    expect(pickupMail("codex", "b", file)).toBe("");
    const hook = () => execFileSync(process.execPath, ["scripts/inbox-hook.ts", "codex"], {
      env: { ...process.env, HOME: root }, input: JSON.stringify({ session_id: "a" }), encoding: "utf8",
    });
    expect(JSON.parse(hook()).hookSpecificOutput.additionalContext).toBe("[Agent Manager] Phone instruction: test instruction");
    expect(hook()).toBe("");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it("projects only status and identity, rejects arbitrary URLs, and revalidates a desktop action", async () => {
  const view = codexRowToView({
    id: "a", title: "private", cwd: "/private/project", updated_at: 12, name: null, model: null, updated_at_ms: null,
  }, 12000);
  const report = parseAgent(desktopReport(view)!);
  expect(JSON.stringify(report)).not.toContain("private");
  expect(allowed(report, "approve")).toBe(false);
  expect(allowed(report, "open")).toBe(true);
  expect(desktopReport({ ...view, app: { ...view.app!, id: "https://example.invalid" } })).toBeNull();
  expect((await desktopCommand({ ...report, id: "1", action: "open" }, [{ ...view, lastActivityAt: 1 }])).result).toBe("stale");
});
