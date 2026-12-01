// Installs the agent-manager skill for every agent app found on this Mac.
//   node scripts/skill.ts install    (npm run skill:install)
//   node scripts/skill.ts uninstall  (npm run skill:uninstall)
//   node scripts/skill.ts status     (npm run skill:status)
//
// Claude Code and Codex: a symlink to the skill folder in this repo, so edits reach them at once.
// Antigravity: `agy plugin install <repo>/plugin`, which copies the plugin. Run install again after
// editing the skill. Running install twice changes nothing else.
// Only links that point into this repo are replaced or removed; a real folder at a target is left alone.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const PLUGIN_DIR = path.join(REPO, "plugin");
export const SKILL_DIR = path.join(PLUGIN_DIR, "skills", "agent-manager");
const NAME = "agent-manager";

export interface LinkTarget {
  app: string;
  /** Folder that must exist for the app to count as installed. */
  appDir: string;
  /** Where the skill link goes. */
  link: string;
}

/** Skill folders that Claude Code and Codex read (Codex: ~/.agents/skills). */
export function linkTargets(home = os.homedir()): LinkTarget[] {
  return [
    { app: "Claude Code", appDir: path.join(home, ".claude"), link: path.join(home, ".claude", "skills", NAME) },
    { app: "Codex", appDir: path.join(home, ".agents"), link: path.join(home, ".agents", "skills", NAME) },
  ];
}

/**
 * True when `p` is a symlink that points into this repo (including the old skill/ folder, now gone),
 * or at the Codex link (the first install linked Claude Code through it).
 */
function isOurLink(p: string, repo: string, home = os.homedir()): boolean {
  try {
    if (!fs.lstatSync(p).isSymbolicLink()) return false;
  } catch {
    return false;
  }
  const dest = path.resolve(path.dirname(p), fs.readlinkSync(p));
  const real = (() => {
    try {
      return fs.realpathSync(p);
    } catch {
      return dest;
    }
  })();
  // Through the Codex link only when that link itself leads into this repo (not another checkout).
  return dest.startsWith(repo + path.sep) || real.startsWith(repo + path.sep) || (dest === path.join(home, ".agents", "skills", NAME) && real === dest);
}

/** Points `link` at `source`. Returns what happened. Refuses to replace anything that is not our link. */
export function ensureLink(link: string, source: string, repo = REPO): "created" | "unchanged" | "replaced" | "skipped: not our link" {
  let exists = false;
  try {
    fs.lstatSync(link);
    exists = true;
  } catch {
    // Nothing there.
  }
  if (exists) {
    if (!isOurLink(link, repo)) return "skipped: not our link";
    if (fs.readlinkSync(link) === source) return "unchanged";
    fs.unlinkSync(link);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(source, link);
    return "replaced";
  }
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.symlinkSync(source, link);
  return "created";
}

/** Removes `link` only when it is our symlink. */
export function removeLink(link: string, repo = REPO): "removed" | "absent" | "skipped: not our link" {
  try {
    fs.lstatSync(link);
  } catch {
    return "absent";
  }
  if (!isOurLink(link, repo)) return "skipped: not our link";
  fs.unlinkSync(link);
  return "removed";
}

function agy(args: string[]): string {
  return execFileSync("agy", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function hasAgy(): boolean {
  try {
    agy(["plugin", "list"]);
    return true;
  } catch {
    return false;
  }
}

function main(cmd: string | undefined): void {
  const lines: string[] = [];
  for (const t of linkTargets()) {
    if (!fs.existsSync(t.appDir)) {
      lines.push(`${t.app}: not found (${t.appDir}), skipped`);
      continue;
    }
    if (cmd === "install") lines.push(`${t.app}: ${ensureLink(t.link, SKILL_DIR)} ${t.link}`);
    else if (cmd === "uninstall") lines.push(`${t.app}: ${removeLink(t.link)} ${t.link}`);
    else lines.push(`${t.app}: ${isOurLink(t.link, REPO) && fs.existsSync(t.link) ? "installed" : "not installed"} ${t.link}`);
  }
  if (!hasAgy()) {
    lines.push("Antigravity: agy not found, skipped");
  } else if (cmd === "install") {
    agy(["plugin", "validate", PLUGIN_DIR, "--strict"]);
    agy(["plugin", "install", PLUGIN_DIR]);
    lines.push("Antigravity: plugin installed (a copy; run install again after editing the skill)");
  } else if (cmd === "uninstall") {
    const listed = agy(["plugin", "list"]).includes(`- ${NAME} `);
    if (listed) agy(["plugin", "uninstall", NAME]);
    lines.push(`Antigravity: ${listed ? "plugin uninstalled" : "plugin not installed"}`);
  } else {
    lines.push(`Antigravity: ${agy(["plugin", "list"]).includes(`- ${NAME} `) ? "plugin installed" : "plugin not installed"}`);
  }
  console.log(lines.join("\n"));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cmd = process.argv[2];
  if (cmd !== "install" && cmd !== "uninstall" && cmd !== "status") {
    console.error("usage: node scripts/skill.ts install|uninstall|status");
    process.exit(2);
  }
  main(cmd);
}
