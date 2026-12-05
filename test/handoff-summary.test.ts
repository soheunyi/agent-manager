import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildHandoff, finalReplyFromTail, readGitDiffStat } from "../server/dispatch.ts";
import { cleanTail } from "../server/health.ts";

const AGY_WITH_BANNER_AND_BRIEF = `
  ▀███▄  ▄███▀  Antigravity v0.1
   ▀███████▀    Gemini 4 Hydrogen

────────────────────────────────────────────────────────────
> In /Users/soheunyi/agent_manager, fix the handoff summary.

  Finish with a short summary of what you changed and what is not done.

4.7k in | 1.5k out | 1.1k thinking
● Read(~/agent_manager/server/dispatch.ts) (ctrl+o to expand)

  → Changed: Updated buildHandoff() and readGitDiffStat() in server/dispatch.ts.

  → Not done: Pending PR review.

────────────────────────────────────────────────────────────────────────
>
────────────────────────────────────────────────────────────────────────
? for shortcuts                  accept-edits · Gemini 4 Hydrogen · high
`;

const AGY_BANNER_AND_BRIEF_ONLY = `
  ▀███▄  ▄███▀  Antigravity v0.1
   ▀███████▀    Gemini 4 Hydrogen

> In /Users/soheunyi/agent_manager, fix the handoff summary.

  Finish with a short summary of what you changed and what is not done.
`;

const CODEX_WITH_TOOL_AND_RECAP = `
› Post your two-sentence assessment to the board and include no logs.
  Follow the board format carefully.

• I'll post the two-sentence assessment to the board.

• Ran AM="http://localhost:7777" …
  └   "messageId": "be9482cc-33cb-4905-9884-8b9566f387b6",
      "error": null
    }
    + 1 line (⌃t to expand)

• A pane works for a quick question, but the loss matters for long derivations.
  The cheapest fix is a one-click action that focuses the existing pane.

  Worked for 14s • 4:19 PM

  ↳ Recap: Theorist recommended routing named turns directly and using one
           moderator otherwise.

› Ask Codex to do anything

  GPT-6.2-Astra high · ~/agent_manager · Advise Agent Manager
  workstream
  ← for agents · ? for shortcuts
`;

const CODEX_PRE_REPLY_WORKED = `
› Reread orchestrator.md and reply in one line to confirm.

▸ Worked for 6s • 1:35 AM

• I reread orchestrator.md, including both unnumbered headings and the updated table.

  ↳ Recap: Both CPU audits are complete.

› Ask Codex to do anything

  GPT-6.2-Astra high · ~/single_cell_readings · orchestrator
  ← for agents · ? for shortcuts
`;

const CLAUDE_WITH_TOOL_AND_CHROME = `
❯ Post your second-round answer to the board via HTTP.
  Include only your final answer text.

  Ran 1 shell command

⏺ Posted: my second-round answer is on the board, and the request shows
  answered.

  → My verdict: losing the app UI is a real but narrow problem.

✻ Baked for 12s · done 4:19 PM

──────────────────────────────────────────────────────────────────────────
❯
──────────────────────────────────────────────────────────────────────────
  7d 48%
  ⏵⏵ auto mode on (shift+tab to cycle) · ← 1 agent
`;

const CLAUDE_EXPANDED_TOOL = `
❯ Check git status and report.

⏺ Bash(git status --short)
  ⎿  M server/dispatch.ts
     M server/health.ts

⏺ Working tree has 2 modified files.

✻ Crunched for 4s · done 2:10 PM

❯
  5h 12% · 7d 48%
  ⏵⏵ bypass permissions on (shift+tab to cycle)
`;

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test User",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test User",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("finalReplyFromTail", () => {
  it("extracts only the final reply from an agy tail with banner art and echoed brief", () => {
    const rawOut = finalReplyFromTail(AGY_WITH_BANNER_AND_BRIEF);
    const cleanedOut = finalReplyFromTail(cleanTail(AGY_WITH_BANNER_AND_BRIEF));

    const expected = [
      "→ Changed: Updated buildHandoff() and readGitDiffStat() in server/dispatch.ts.",
      "",
      "→ Not done: Pending PR review.",
    ].join("\n");

    expect(rawOut).toBe(expected);
    expect(cleanedOut).toBe(expected);
    expect(rawOut).not.toMatch(/[▀▄█]/);
    expect(rawOut).not.toContain("In /Users/soheunyi/agent_manager");
    expect(rawOut).not.toContain("4.7k in");
    expect(rawOut).not.toContain("Read(");
  });

  it("extracts only the final reply from codex tails (post-tool and pre-reply Worked for)", () => {
    const out1 = finalReplyFromTail(cleanTail(CODEX_WITH_TOOL_AND_RECAP));
    expect(out1).toBe(
      [
        "• A pane works for a quick question, but the loss matters for long derivations.",
        "  The cheapest fix is a one-click action that focuses the existing pane.",
      ].join("\n"),
    );
    expect(out1).not.toContain("I'll post");
    expect(out1).not.toContain("Ran AM=");
    expect(out1).not.toContain("Recap:");
    expect(out1).not.toContain("GPT-6.2-Astra");
    expect(out1).not.toContain("workstream");

    const out2 = finalReplyFromTail(cleanTail(CODEX_PRE_REPLY_WORKED));
    expect(out2).toBe("• I reread orchestrator.md, including both unnumbered headings and the updated table.");
  });

  it("extracts only the final reply from claude tails (collapsed and expanded tool calls)", () => {
    const out1 = finalReplyFromTail(cleanTail(CLAUDE_WITH_TOOL_AND_CHROME));
    expect(out1).toBe(
      [
        "⏺ Posted: my second-round answer is on the board, and the request shows",
        "  answered.",
        "",
        "  → My verdict: losing the app UI is a real but narrow problem.",
      ].join("\n"),
    );
    expect(out1).not.toContain("Ran 1 shell command");
    expect(out1).not.toContain("Baked for");
    expect(out1).not.toContain("7d 48%");
    expect(out1).not.toContain("auto mode on");

    const out2 = finalReplyFromTail(cleanTail(CLAUDE_EXPANDED_TOOL));
    expect(out2).toBe("⏺ Working tree has 2 modified files.");
  });

  it("returns null when only banner art, brief, or a trailing tool call with no reply is present", () => {
    expect(finalReplyFromTail(cleanTail(AGY_BANNER_AND_BRIEF_ONLY))).toBeNull();
    expect(
      finalReplyFromTail(
        cleanTail(`
● Bash(npm test) (ctrl+o to expand)
───
>
? for shortcuts
`),
      ),
    ).toBeNull();
    expect(
      finalReplyFromTail(`
╭─── OpenAI Codex (v0.1.0) ───╮
│ model: gpt-5.3-codex        │
╰─────────────────────────────╯
› Ask Codex to do anything
← for agents · ? for shortcuts
`),
    ).toBeNull();
  });
});

describe("buildHandoff label choice", () => {
  it("uses 'Previous worker's final reply:' when a reply is extracted from the tail", () => {
    const out = buildHandoff({
      summary: cleanTail(AGY_WITH_BANNER_AND_BRIEF),
      diffStat: " server/dispatch.ts | 10 ++++++++++\n 1 file changed, 10 insertions(+)",
      fromLabel: "worker-1",
      fromPane: "w8:p4",
    });

    expect(out).toContain("Previous worker's final reply:\n→ Changed: Updated buildHandoff()");
    expect(out).not.toContain("Last lines of the previous worker's pane");
    expect(out).not.toMatch(/[▀▄█]/);
    expect(out).not.toContain("In /Users/soheunyi/agent_manager");
  });

  it("uses 'Last lines of the previous worker's pane (may include unrelated screen text):' when no reply is found", () => {
    const cleaned = cleanTail(AGY_BANNER_AND_BRIEF_ONLY);
    const out = buildHandoff({
      summary: cleaned,
      fromLabel: "worker-1",
    });

    expect(out).toContain(
      `Last lines of the previous worker's pane (may include unrelated screen text):\n${cleaned}`,
    );
    expect(out).not.toContain("Previous worker's final reply:");
  });

  it("keeps '(no final summary recorded)' when summary input is missing", () => {
    const out = buildHandoff({});
    expect(out).toContain("(no final summary recorded)");
    expect(out).not.toContain("Previous worker's final reply:");
    expect(out).not.toContain("Last lines of the previous worker's pane");
  });
});

describe("readGitDiffStat", () => {
  it("shows committed changes on a branch against main and returns empty on clean main", async () => {
    const repo = makeTempDir("handoff-git-");
    git(repo, ["init", "-b", "main"]);
    fs.writeFileSync(path.join(repo, "README.md"), "base\n", "utf8");
    git(repo, ["add", "README.md"]);
    git(repo, ["commit", "-m", "initial"]);

    // On main with no uncommitted changes -> empty.
    expect(await readGitDiffStat(repo)).toBe("");

    // On a branch with a committed change -> shows the committed file.
    git(repo, ["checkout", "-b", "fix/sample"]);
    fs.writeFileSync(path.join(repo, "feature.ts"), "export const x = 1;\n", "utf8");
    git(repo, ["add", "feature.ts"]);
    git(repo, ["commit", "-m", "add feature"]);

    const branchDiff = await readGitDiffStat(repo);
    expect(branchDiff).toContain("feature.ts");
    expect(branchDiff).toContain("1 file changed");

    // Switching back to main with no uncommitted changes -> empty again.
    git(repo, ["checkout", "main"]);
    expect(await readGitDiffStat(repo)).toBe("");
  });

  it("prefers merge-base with origin/main and includes both committed and uncommitted branch changes", async () => {
    const remote = makeTempDir("handoff-remote-");
    git(remote, ["init", "--bare", "-b", "main"]);

    const repo = makeTempDir("handoff-clone-");
    git(repo, ["init", "-b", "main"]);
    git(repo, ["remote", "add", "origin", remote]);
    fs.writeFileSync(path.join(repo, "README.md"), "base\n", "utf8");
    git(repo, ["add", "README.md"]);
    git(repo, ["commit", "-m", "initial"]);
    git(repo, ["push", "-u", "origin", "main"]);

    git(repo, ["checkout", "-b", "fix/both"]);
    fs.writeFileSync(path.join(repo, "committed.ts"), "export const a = 1;\n", "utf8");
    git(repo, ["add", "committed.ts"]);
    git(repo, ["commit", "-m", "commit change"]);

    fs.writeFileSync(path.join(repo, "README.md"), "base\nmodified\n", "utf8");

    const diff = await readGitDiffStat(repo);
    expect(diff).toContain("committed.ts");
    expect(diff).toContain("README.md");
    expect(diff).toContain("2 files changed");
  });
});
