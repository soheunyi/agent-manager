// Installs the Project Atlas (formerly Agent Manager) and relay skills for every agent app found on this Mac.
//   node scripts/skill.ts install    (npm run skill:install)
//   node scripts/skill.ts uninstall  (npm run skill:uninstall)
//   node scripts/skill.ts status     (npm run skill:status)
//
// Claude Code and Codex: a symlink to the skill folder in this repo, so edits reach them at once.
// Antigravity: `agy plugin install <repo>/plugin`, which copies the plugin. Run install again after
// editing the skill. Running install twice changes nothing else.
// The skill is project-atlas. The agent-manager link must stay beside it: that folder has no SKILL.md, so no app
// lists it, but it holds the role guides and the tools, at paths the server verifies.
// Only links that point into this repo are replaced or removed; a real folder at a target is left alone.
//
// Install also adds a UserPromptSubmit hook (scripts/inbox-hook.ts) to ~/.claude/settings.json and
// ~/.codex/hooks.json, so a desktop-app thread gets the messages queued for it with the user's next
// prompt. Only the entry that runs inbox-hook.ts is added or removed; other hooks stay as they are.
// Codex also picks up queued messages on PostToolUse. It may ask the user to trust the hook.
// Install also sets the statusLine of ~/.claude/settings.json to scripts/statusline.ts (it saves the Claude
// subscription usage for the Agent Manager) when the user has no statusLine. A statusLine that is not ours
// stays; install prints the command for the user to call from it. Uninstall removes only ours.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const PLUGIN_DIR = path.join(REPO, "plugin");
export const SKILL_DIR = path.join(PLUGIN_DIR, "skills", "agent-manager");
/** The internal name. Tool paths, the Antigravity plugin and its hooks depend on it. */
const NAME = "agent-manager";
/** The name of the skill, which users and chats see. */
const PUBLIC_NAME = "project-atlas";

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

interface HookCommand {
  type: "command";
  command: string;
  timeout?: number;
}
interface HookGroup {
  matcher?: string;
  hooks: HookCommand[];
}
interface HookConfig {
  hooks?: Record<string, HookGroup[] | undefined>;
  [key: string]: unknown;
}

export const HOOK_SCRIPT = path.join(REPO, "scripts", "inbox-hook.ts");
type InboxEvent = "UserPromptSubmit" | "PostToolUse";

export interface HookTarget {
  app: "claude" | "codex";
  label: string;
  appDir: string;
  file: string;
}

export function hookTargets(home = os.homedir()): HookTarget[] {
  return [
    { app: "claude", label: "Claude Code", appDir: path.join(home, ".claude"), file: path.join(home, ".claude", "settings.json") },
    { app: "codex", label: "Codex", appDir: path.join(home, ".codex"), file: path.join(home, ".codex", "hooks.json") },
  ];
}

/**
 * The node on PATH, not process.execPath: Homebrew's execPath is a versioned Cellar folder that an
 * upgrade deletes, while the PATH entry (for example /opt/homebrew/bin/node) keeps working.
 */
export function nodeOnPath(): string {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    const p = path.join(dir, "node");
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch {
      // Not here.
    }
  }
  return process.execPath;
}

/** The hook command. Absolute node path: an app can start hooks with a short PATH. */
export function hookCommand(app: "claude" | "codex", node = nodeOnPath()): string {
  return `'${node}' '${HOOK_SCRIPT}' ${app}`;
}

const isOurs = (h: HookCommand): boolean => typeof h.command === "string" && /\/scripts\/inbox-hook\.ts['"]? (?:codex|claude)$/.test(h.command);

/** Adds our inbox hook entry (or updates its command). Returns the new config and what happened. */
export function withHook(cfg: HookConfig, command: string, event: InboxEvent = "UserPromptSubmit"): { cfg: HookConfig; result: "added" | "unchanged" | "updated" } {
  const groups = cfg.hooks?.[event] ?? [];
  const found = groups.flatMap((g) => g.hooks).find(isOurs);
  if (found?.command === command) return { cfg, result: "unchanged" };
  const kept = groups.map((g) => ({ ...g, hooks: g.hooks.filter((h) => !isOurs(h)) })).filter((g) => g.hooks.length > 0);
  const next = [...kept, { hooks: [{ type: "command" as const, command, timeout: 5 }] }];
  return { cfg: { ...cfg, hooks: { ...cfg.hooks, [event]: next } }, result: found ? "updated" : "added" };
}

/** Removes only our entry. Drops the event key when nothing else is left in it. */
export function withoutHook(cfg: HookConfig, event: InboxEvent = "UserPromptSubmit"): { cfg: HookConfig; result: "removed" | "absent" } {
  const groups = cfg.hooks?.[event];
  if (!groups?.some((g) => g.hooks.some(isOurs))) return { cfg, result: "absent" };
  const kept = groups.map((g) => ({ ...g, hooks: g.hooks.filter((h) => !isOurs(h)) })).filter((g) => g.hooks.length > 0);
  const hooks = { ...cfg.hooks };
  if (kept.length) hooks[event] = kept;
  else delete hooks[event];
  return { cfg: { ...cfg, hooks }, result: "removed" };
}

export const STATUS_SCRIPT = path.join(REPO, "scripts", "statusline.ts");

/** The statusLine command. Absolute node path, as for the hook. */
export function statusLineCommand(node = nodeOnPath()): string {
  return `'${node}' '${STATUS_SCRIPT}'`;
}

type StatusLine = { type?: string; command?: string; [key: string]: unknown };
const isOurStatus = (s: unknown): boolean =>
  typeof s === "object" && s !== null && typeof (s as StatusLine).command === "string" && (s as StatusLine).command!.includes("statusline.ts");

/** Sets our statusLine when none exists. A foreign statusLine stays. */
export function withStatusLine(cfg: HookConfig, command: string): { cfg: HookConfig; result: "added" | "unchanged" | "updated" | "foreign" } {
  const cur = cfg.statusLine;
  if (cur === undefined || cur === null) return { cfg: { ...cfg, statusLine: { type: "command", command } }, result: "added" };
  if (!isOurStatus(cur)) return { cfg, result: "foreign" };
  if ((cur as StatusLine).command === command) return { cfg, result: "unchanged" };
  return { cfg: { ...cfg, statusLine: { ...(cur as StatusLine), type: "command", command } }, result: "updated" };
}

/** Removes only our statusLine. */
export function withoutStatusLine(cfg: HookConfig): { cfg: HookConfig; result: "removed" | "absent" } {
  if (!isOurStatus(cfg.statusLine)) return { cfg, result: "absent" };
  const next = { ...cfg };
  delete next.statusLine;
  return { cfg: next, result: "removed" };
}

function statusLine(cmd: string): string {
  const t = hookTargets().find((x) => x.app === "claude")!;
  if (!fs.existsSync(t.appDir)) return `Claude status line: not found (${t.appDir}), skipped`;
  const cfg = readConfig(t.file);
  const mine = statusLineCommand();
  if (cmd === "status") {
    if (isOurStatus(cfg.statusLine)) return `Claude status line: installed ${t.file}`;
    return `Claude status line: ${cfg.statusLine ? "not ours (usage tracking needs it to call ours)" : "not installed"} ${t.file}`;
  }
  const out = cmd === "install" ? withStatusLine(cfg, mine) : withoutStatusLine(cfg);
  if (out.result === "foreign") {
    return `Claude status line: kept your own. Usage tracking for Claude needs your status line to call ours: ${mine} (pipe the same stdin to it)`;
  }
  if (out.result !== "unchanged" && out.result !== "absent") {
    if (fs.existsSync(t.file)) fs.copyFileSync(t.file, `${t.file}.bak-agent-manager`);
    fs.writeFileSync(t.file, JSON.stringify(out.cfg, null, 2) + "\n");
  }
  return `Claude status line: ${out.result} ${t.file}`;
}

function readConfig(file: string): HookConfig {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as HookConfig;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`${file} is not valid JSON; fix it first (${err instanceof Error ? err.message : err})`);
  }
}

function hookLine(t: HookTarget, cmd: string): string {
  if (!fs.existsSync(t.appDir)) return `${t.label} hook: not found (${t.appDir}), skipped`;
  const cfg = readConfig(t.file);
  const events: InboxEvent[] = t.app === "codex" ? ["UserPromptSubmit", "PostToolUse"] : ["UserPromptSubmit"];
  let next = cfg;
  const results = events.map(event => {
    if (cmd === "status") return cfg.hooks?.[event]?.some(g => g.hooks.some(isOurs)) ? "installed" : "not installed";
    const out = cmd === "install" ? withHook(next, hookCommand(t.app), event) : withoutHook(next, event);
    next = out.cfg;
    return out.result;
  });
  if (next !== cfg) {
    if (fs.existsSync(t.file)) fs.copyFileSync(t.file, `${t.file}.bak-agent-manager`);
    fs.writeFileSync(t.file, JSON.stringify(next, null, 2) + "\n");
  }
  const trust = t.app === "codex" && results.includes("added") ? " (Codex may ask you to trust it once)" : "";
  return events.map((event, i) => `${t.label} ${event} hook: ${results[i]} ${t.file}`).join("\n") + trust;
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
    const skills = [
      { label: t.app, link: t.link, source: SKILL_DIR },
      {
        label: `${t.app} ${PUBLIC_NAME}`,
        link: path.join(path.dirname(t.link), PUBLIC_NAME),
        source: path.join(PLUGIN_DIR, "skills", PUBLIC_NAME),
        needs: t.link,
      },
      { label: t.app + " relay", link: path.join(path.dirname(t.link), "relay"), source: path.join(PLUGIN_DIR, "skills", "relay") },
    ];
    for (const { label, link, source, needs } of skills) {
      // Without our tools at the earlier name, the new skill would point the chat at someone else's folder.
      if (cmd === "install" && needs && !isOurLink(needs, REPO)) lines.push(`${label}: skipped: ${needs} is not our link`);
      else if (cmd === "install") lines.push(`${label}: ${ensureLink(link, source)} ${link}`);
      else if (cmd === "uninstall") lines.push(`${label}: ${removeLink(link)} ${link}`);
      else lines.push(`${label}: ${[link, needs ?? link].every((l) => isOurLink(l, REPO) && fs.existsSync(l)) ? "installed" : "not installed"} ${link}`);
    }
  }
  for (const t of hookTargets()) {
    try {
      lines.push(hookLine(t, cmd ?? "status"));
    } catch (err) {
      lines.push(`${t.label} hook: error: ${err instanceof Error ? err.message : err}`);
    }
  }
  try {
    lines.push(statusLine(cmd ?? "status"));
  } catch (err) {
    lines.push(`Claude status line: error: ${err instanceof Error ? err.message : err}`);
  }
  if (!hasAgy()) {
    lines.push("Antigravity: agy not found, skipped");
  } else if (cmd === "install") {
    const handlers = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR,"hooks.json"),"utf8"))["agent-manager-inbox"];
    if (!handlers?.PostToolUse?.some((h:{matcher:string;hooks:{command:string}[]})=>
      h.matcher==="run_command" && h.hooks?.some(k=>k.command.includes("./hooks/agy-idea.mjs"))) ||
      !fs.existsSync(path.join(PLUGIN_DIR,"hooks","agy-idea.mjs"))) throw Error("Missing Desktop Idea hook");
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

export const AGY_WAKE_ID = "agent-manager-wake";
export const AGY_WAKE_DISPLAY_NAME = "Agent Manager Wake";
const AGY_WAKE_FILES = ["sidecar.json", "sidecar.mjs"] as const;

export function agyWakeDir(home = os.homedir()): string {
  return path.join(home, ".gemini", "config", "sidecars", AGY_WAKE_ID);
}

function agyWakeSourceDir(repo = REPO): string {
  return path.join(repo, "sidecars", "agy-wake");
}

function isOurAgyWakeDir(dir: string): boolean {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(dir);
  } catch {
    return false;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
  // We only ever write regular files. A link here could lead outside the folder.
  if (AGY_WAKE_FILES.some((name) => fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false })?.isFile() === false)) return false;
  const manifestPath = path.join(dir, "sidecar.json");
  try {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as { display_name?: unknown; args?: unknown };
    return (
      manifest?.display_name === AGY_WAKE_DISPLAY_NAME &&
      Array.isArray(manifest.args) &&
      manifest.args.length === 1 &&
      manifest.args[0] === "sidecar.mjs"
    );
  } catch {
    return false;
  }
}

/**
 * Installs only the opt-in Antigravity wake sidecar folder. Never modifies ~/.gemini/config/config.json
 * and never enables the sidecar; the user enables it in the Antigravity app.
 */
export function installAgyWakeSidecar(
  home = os.homedir(),
  repo = REPO,
  node = nodeOnPath(),
): "installed" | "updated" | "unchanged" | "skipped: not our sidecar" {
  const srcDir = agyWakeSourceDir(repo);
  const rawManifest = JSON.parse(fs.readFileSync(path.join(srcDir, "sidecar.json"), "utf8")) as Record<string, unknown>;
  const manifestContent = JSON.stringify({ ...rawManifest, command: node }, null, 2) + "\n";
  const scriptContent = fs.readFileSync(path.join(srcDir, "sidecar.mjs"), "utf8");
  const destDir = agyWakeDir(home);

  let existed = false;
  try {
    fs.lstatSync(destDir);
    existed = true;
  } catch {
    // Not installed yet.
  }
  if (existed) {
    if (!isOurAgyWakeDir(destDir)) return "skipped: not our sidecar";
    const sameManifest =
      fs.existsSync(path.join(destDir, "sidecar.json")) &&
      fs.readFileSync(path.join(destDir, "sidecar.json"), "utf8") === manifestContent;
    const sameScript =
      fs.existsSync(path.join(destDir, "sidecar.mjs")) &&
      fs.readFileSync(path.join(destDir, "sidecar.mjs"), "utf8") === scriptContent;
    if (sameManifest && sameScript) return "unchanged";
  } else {
    fs.mkdirSync(destDir, { recursive: true });
  }
  fs.writeFileSync(path.join(destDir, "sidecar.json"), manifestContent, "utf8");
  fs.writeFileSync(path.join(destDir, "sidecar.mjs"), scriptContent, "utf8");
  return existed ? "updated" : "installed";
}

/** Removes only our two sidecar files, and removes the folder if empty. */
export function uninstallAgyWakeSidecar(home = os.homedir()): "removed" | "absent" | "skipped: not our sidecar" {
  const destDir = agyWakeDir(home);
  try {
    fs.lstatSync(destDir);
  } catch {
    return "absent";
  }
  if (!isOurAgyWakeDir(destDir)) return "skipped: not our sidecar";
  for (const name of AGY_WAKE_FILES) {
    const file = path.join(destDir, name);
    try {
      if (fs.lstatSync(file).isFile()) fs.unlinkSync(file);
    } catch {
      // Already absent.
    }
  }
  if (fs.readdirSync(destDir).length === 0) fs.rmdirSync(destDir);
  return "removed";
}

export function statusAgyWakeSidecar(home = os.homedir()): "installed" | "incomplete" | "not installed" | "not ours" {
  const destDir = agyWakeDir(home);
  try {
    fs.lstatSync(destDir);
  } catch {
    return "not installed";
  }
  if (!isOurAgyWakeDir(destDir)) return "not ours";
  return fs.existsSync(path.join(destDir, "sidecar.mjs")) ? "installed" : "incomplete";
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cmd = process.argv[2];
  if (cmd === "install-agy-wake") {
    const result = installAgyWakeSidecar();
    console.log(
      `Antigravity wake sidecar: ${result} ${agyWakeDir()}` +
        (result === "installed" || result === "updated" ? " (not enabled; enable it in Antigravity Automations)" : ""),
    );
  } else if (cmd === "uninstall-agy-wake") {
    console.log(`Antigravity wake sidecar: ${uninstallAgyWakeSidecar()} ${agyWakeDir()}`);
  } else if (cmd === "status-agy-wake") {
    console.log(`Antigravity wake sidecar: ${statusAgyWakeSidecar()} ${agyWakeDir()}`);
  } else if (cmd !== "install" && cmd !== "uninstall" && cmd !== "status") {
    console.error("usage: node scripts/skill.ts install|uninstall|status|install-agy-wake|uninstall-agy-wake|status-agy-wake");
    process.exit(2);
  } else {
    main(cmd);
  }
}
