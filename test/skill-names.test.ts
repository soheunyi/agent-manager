// The skill is project-atlas. The folder of its earlier name, agent-manager, holds only the guides and tools.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const repo = fileURLToPath(new URL("../", import.meta.url));
const skills = path.join(repo, "plugin", "skills");
const homes: string[] = [];
afterEach(() => {
  for (const dir of homes.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function home(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "am-names-")));
  homes.push(dir);
  for (const app of [".claude/skills", ".agents/skills", ".codex"]) fs.mkdirSync(path.join(dir, app), { recursive: true });
  return dir;
}

function run(dir: string, op: string): string {
  return execFileSync(process.execPath, [path.join(repo, "scripts/skill.ts"), op], {
    env: { HOME: dir, PATH: path.join(dir, "empty-bin") },
    encoding: "utf8",
    stdio: "pipe",
  });
}

const link = (dir: string, app: string, name: string): string => path.join(dir, app, "skills", name);
const names = (dir: string, app: string): string[] => fs.readdirSync(path.join(dir, app, "skills")).sort();
const config = (dir: string): string =>
  fs.readFileSync(path.join(dir, ".claude/settings.json"), "utf8") + fs.readFileSync(path.join(dir, ".codex/hooks.json"), "utf8");

function parts(name: string): { name: string | undefined; body: string } {
  const text = fs.readFileSync(path.join(skills, name, "SKILL.md"), "utf8");
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text)!;
  return { name: /^name:\s*(\S+)$/m.exec(match[1]!)?.[1], body: match[2]! };
}

describe("the skill", () => {
  it("is the only one that an app can list besides relay", () => {
    const listed = fs.readdirSync(skills).filter((name) => fs.existsSync(path.join(skills, name, "SKILL.md"))).sort();
    expect(listed).toEqual(["project-atlas", "relay"]);
    expect(parts("project-atlas").name).toBe("project-atlas");
  });

  it("points at guides and tools that exist in the agent-manager folder", () => {
    const { body } = parts("project-atlas");
    for (const file of ["main.md", "idea.md", "worker.md", "review-pause.md", "pr_review.py"]) {
      expect(body).toContain(file);
      expect(fs.existsSync(path.join(skills, "agent-manager", file)), file).toBe(true);
    }
    // A relative link would break in the folder that holds only SKILL.md.
    expect(body).not.toMatch(/\]\((?!https?:|#)/);
  });
});

describe("installing the skill beside its tools", () => {
  it("adds the skill to an earlier install without touching its link or hooks", () => {
    const dir = home();
    run(dir, "install");
    for (const app of [".claude", ".agents"]) fs.unlinkSync(link(dir, app, "project-atlas"));
    const before = config(dir);
    const out = run(dir, "install");
    for (const app of ["Claude Code", "Codex"]) {
      expect(out).toContain(`${app}: unchanged`);
      expect(out).toContain(`${app} project-atlas: created`);
    }
    // Codex asks for trust again when a hook changes.
    expect(config(dir)).toBe(before);
    expect(before.match(/inbox-hook\.ts/g)).toHaveLength(3);
    for (const app of [".claude", ".agents"]) {
      expect(fs.realpathSync(link(dir, app, "project-atlas"))).toBe(path.join(skills, "project-atlas"));
      expect(fs.existsSync(path.join(link(dir, app, "agent-manager"), "idea_request.py"))).toBe(true);
    }
  });

  it("changes nothing on a second run and removes only its own links", () => {
    const dir = home();
    const own = link(dir, ".claude", "mine");
    fs.mkdirSync(own);
    run(dir, "install");
    expect(run(dir, "install")).not.toMatch(/: (created|replaced|added|updated) /);
    expect(run(dir, "status")).toContain("Claude Code project-atlas: installed");
    run(dir, "uninstall");
    expect(names(dir, ".claude")).toEqual(["mine"]);
    expect(names(dir, ".agents")).toEqual([]);
  });

  it("keeps a user's own project-atlas folder and still installs the tools", () => {
    const dir = home();
    const own = link(dir, ".claude", "project-atlas");
    fs.mkdirSync(own);
    fs.writeFileSync(path.join(own, "SKILL.md"), "mine");
    expect(run(dir, "install")).toContain("Claude Code project-atlas: skipped: not our link");
    run(dir, "uninstall");
    expect(fs.readFileSync(path.join(own, "SKILL.md"), "utf8")).toBe("mine");
  });

  it("does not add the skill when the tools folder belongs to someone else", () => {
    const dir = home();
    fs.mkdirSync(link(dir, ".agents", "agent-manager"));
    expect(run(dir, "install")).toContain("Codex project-atlas: skipped:");
    expect(run(dir, "status")).toContain("Codex project-atlas: not installed");
    expect(names(dir, ".agents")).toEqual(["agent-manager", "relay"]);
  });
});
