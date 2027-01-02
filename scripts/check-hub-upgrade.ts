// Offline only. Run from a trusted release. Never import code from either directory under inspection.
import { createHash } from "node:crypto";
import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

const label = "local.agent-manager.hub";
const sha = /^[0-9a-f]{40}$/;
type Launch = { label: string; pid: number; directory: string; args: string[] };
type Installed = { directory: string; revision: string; host: string; login: string; control: boolean; savedPlist: string };
interface Observations {
  home: string;
  installed: Installed | null;
  service: Launch | null;
  listeners: { address: string; port: number; pid: number }[];
}

class Stop extends Error {
  readonly status: "blocked" | "unknown";
  constructor(message: string, status: "blocked" | "unknown" = "blocked") {
    super(message);
    this.status = status;
  }
}

function requireCheck(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Stop(message);
}

function directory(dir: string) {
  requireCheck(typeof dir === "string" && isAbsolute(dir) && dir !== sep &&
    realpathSync.native(dir) === dir && lstatSync(dir).isDirectory(), "Use an existing canonical directory without links.");
}

function separate(a: string, b: string) {
  // Also reject case aliases on a default macOS volume.
  a = a.normalize().toLowerCase();
  b = b.normalize().toLowerCase();
  requireCheck(a !== b && !a.startsWith(b + sep) && !b.startsWith(a + sep),
    "Keep the stage, fallback release, profile and saved service file separate.");
}

function bytes(file: string, max = 16 * 1024 * 1024) {
  const info = lstatSync(file);
  requireCheck(info.isFile() && info.nlink === 1 && realpathSync.native(file) === file, "Expected a regular unlinked file.");
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    requireCheck(stat.dev === info.dev && stat.ino === info.ino && stat.size > 0 && stat.size <= max, "Invalid or changing file.");
    return readFileSync(fd);
  } finally { closeSync(fd); }
}

const required = [
  "REVISION", "package.json", "package-lock.json", "config/worker-defaults.json", "dist/web/index.html",
  "server/main.ts", "server/phoneServer.ts", "server/hubControl.ts", "server/hubStore.ts", "server/hubRecovery.ts",
  "server/agy-usage-bin/open", "shared/hubProtocol.ts", "shared/phoneProjection.ts", "scripts/hub.ts",
  "scripts/restart-server.sh", "scripts/open-agy-chat.swift", "scripts/hub-registry-backup.ts",
];

// SHA256SUMS detects missing or damaged extracted files. Authenticate the archive separately before extraction.
function verifyFiles(dir: string, assets: string[]) {
  const seen = new Set<string>();
  for (const line of bytes(join(dir, "SHA256SUMS"), 2_000_000).toString().trimEnd().split("\n")) {
    const match = /^([a-f0-9]{64})  ([A-Za-z0-9._/-]+)$/.exec(line);
    const name = match?.[2];
    requireCheck(name && /^(?:REVISION|package(?:-lock)?\.json|(?:dist\/web|server|shared|config|scripts)\/.+)$/.test(name) &&
      !name.split("/").some(part => !part || part === "." || part === "..") && !seen.has(name), "Malformed release inventory.");
    seen.add(name);
    const actual = createHash("sha256").update(bytes(join(dir, name))).digest("hex");
    requireCheck(actual === match![1], "Release checksum mismatch. Verify the archive and extract a clean copy.");
  }
  requireCheck([...required, "scripts/check-hub-upgrade.ts", ...assets].every(f => seen.has(f)),
    "Incomplete release inventory. Rebuild from the approved commit.");
}

function release(dir: string, revision: string, stage: boolean) {
  directory(dir);
  requireCheck(typeof revision === "string" && sha.test(revision) &&
    bytes(join(dir, "REVISION"), 64).toString().trim() === revision, "Check the full approved REVISION.");
  const json = (file: string) => JSON.parse(bytes(join(dir, file)).toString());
  const pkg = json("package.json"), lock = json("package-lock.json");
  requireCheck(pkg.name === "agent-manager" && pkg.type === "module" && pkg.scripts?.start === "node server/main.ts" &&
    typeof pkg.version === "string" && typeof pkg.dependencies?.ws === "string" &&
    lock.name === pkg.name && lock.version === pkg.version && isDeepStrictEqual(lock.packages[""].dependencies, pkg.dependencies),
    "Unexpected Atlas package or lockfile.");
  for (const name of required) {
    const info = lstatSync(join(dir, name));
    requireCheck(info.isFile() && info.nlink === 1 && info.size && realpathSync.native(join(dir, name)) === join(dir, name),
      "Missing or linked runtime asset.");
    if (name.endsWith("/open") || name.endsWith(".sh")) requireCheck(info.mode & 0o100, "Runtime helper lost executable permission.");
  }
  const web = bytes(join(dir, "dist/web/index.html")).toString();
  const assets = Array.from(web.matchAll(/(?:src|href)="(\/(?:assets|fonts)\/[a-zA-Z0-9._-]+)"/g), m => "dist/web" + m[1]);
  requireCheck(assets.some(f => f.endsWith(".js")) && assets.some(f => f.endsWith(".css")), "Missing built web entry points.");
  for (const file of assets) bytes(join(dir, file));
  const defaults = json("config/worker-defaults.json");
  requireCheck(defaults.executor?.light && defaults.executor.heavy, "Check packaged worker defaults.");
  const manifest = lstatSync(join(dir, "SHA256SUMS"), { throwIfNoEntry: false });
  if (stage || manifest || lstatSync(join(dir, "scripts/check-hub-upgrade.ts"), { throwIfNoEntry: false })) {
    requireCheck(manifest, "Missing SHA256SUMS. Use a complete release built with the upgrade checker.");
    verifyFiles(dir, assets);
  }
  // Do not accept ws resolved from the operator's checkout or a parent node_modules.
  try {
    const ws = json("node_modules/ws/package.json");
    requireCheck(ws.name === "ws" && ws.version === lock.packages["node_modules/ws"].version &&
      ws.main === "index.js" && ws.exports?.["."]?.import === "./wrapper.mjs", "Unexpected ws version or entry point.");
    const libs = ["buffer-util", "constants", "event-target", "extension", "limiter", "permessage-deflate",
      "receiver", "sender", "stream", "subprotocol", "validation", "websocket", "websocket-server"];
    for (const name of ["index.js", "wrapper.mjs", ...libs.map(lib => "lib/" + lib + ".js")]) bytes(join(dir, "node_modules/ws", name));
  } catch { throw new Stop("Missing or mismatched release-local ws. Check runtime dependencies separately."); }
  return Boolean(manifest);
}

function profile(home: string) {
  const root = join(home, ".config/agent-manager");
  const plist = join(home, "Library/LaunchAgents", label + ".plist");
  for (const part of [".config", ".config/agent-manager", "Library", "Library/LaunchAgents"]) {
    const p = join(home, part);
    if (lstatSync(p, { throwIfNoEntry: false })) directory(p);
  }
  // Existence and permissions only. No database connections or credential reads.
  const markers = [plist, join(root, "registry.db"), join(root, "token")].map(f => lstatSync(f, { throwIfNoEntry: false }));
  if (!markers.some(Boolean) && !lstatSync(root, { throwIfNoEntry: false })) return null;
  requireCheck(markers.every(s => s?.isFile() && s.nlink === 1 && s.size && s.uid === process.getuid?.() && !(s.mode & 0o077)),
    "Incomplete or unsafe profile. Preserve it and reconcile the installation before proceeding.");
  return plist;
}

async function inspect(stage: string, target: string, obs: Observations) {
  let step = "observations";
  try {
    const [major, minor] = process.versions.node.split(".").map(Number);
    requireCheck(major! > 24 || (major === 24 && minor! >= 2), "Use the service Node binary, version 24.2 or newer.");
    if (!obs || !obs.home || obs.installed === undefined || obs.service === undefined || !Array.isArray(obs.listeners))
      throw new Stop("Supply complete local installation, service and listener observations.", "unknown");
    const { hubEnvironment, hubPorts, launchAgent } = await import("./hub.ts");
    directory(obs.home);
    step = "staged release";
    directory(stage);
    separate(stage, join(obs.home, ".config/agent-manager"));
    separate(stage, join(obs.home, "Library/LaunchAgents"));
    release(stage, target, true);
    step = "installation";
    const plist = profile(obs.home);
    const current = obs.installed;
    if (!plist) {
      requireCheck(current === null && obs.service === null && obs.listeners.length === 0,
        "Unexpected existing service or listeners. Reconcile ownership first.");
      return "fresh: no installation found. Use the separate first-install checks.";
    }
    requireCheck(current && typeof current.control === "boolean" &&
      [current.host, current.login, current.directory, current.savedPlist].every(v => typeof v === "string" && v.length > 0),
      "Existing installation needs a pinned fallback, identity, saved LaunchAgent and control mode.");
    step = "fallback release";
    separate(stage, current.directory);
    separate(current.directory, join(obs.home, ".config/agent-manager"));
    separate(current.directory, join(obs.home, "Library/LaunchAgents"));
    requireCheck(current.revision !== target, "Staged revision is already installed.");
    const verified = release(current.directory, current.revision, false);
    step = "service configuration";
    // Reconstruct the supported bootstrap layout from the operator's independent expectations.
    const env = hubEnvironment({ BackendState: "Running", Self: { Online: true, DNSName: current.host } }, current.login, current.control);
    const expected = launchAgent(env, current.directory, process.execPath, obs.home);
    requireCheck(bytes(plist, 65536).toString() === expected,
      "Unsupported LaunchAgent or changed identity. Review custom settings and Node path without overwriting them.");
    step = "saved LaunchAgent";
    separate(stage, current.savedPlist);
    separate(current.directory, current.savedPlist);
    separate(join(obs.home, "Library/LaunchAgents"), current.savedPlist);
    separate(join(obs.home, ".config/agent-manager"), current.savedPlist);
    const saved = lstatSync(current.savedPlist);
    requireCheck(!(saved.mode & 0o077) && saved.uid === process.getuid?.() && bytes(current.savedPlist, 65536).toString() === expected,
      "Preserve a separate private copy of the unchanged LaunchAgent.");
    step = "service observation";
    const service = obs.service;
    if (!service) throw new Stop("Service unavailable. Fallback files checked. Verify launchd and listener ownership independently.", "unknown");
    requireCheck(service.label === label && service.directory === current.directory && Number.isSafeInteger(service.pid) &&
      service.pid > 0 && isDeepStrictEqual(service.args, [process.execPath, "server/main.ts"]),
      "Loaded job does not match the expected LaunchAgent, directory or Node command.");
    step = "listeners";
    const ports = hubPorts(current.control);
    requireCheck(obs.listeners.length === ports.length && ports.every(port =>
      obs.listeners.some(l => l.address === "127.0.0.1" && l.pid === service.pid && l.port === port)),
      "Check loopback addresses, control mode, unexpected listeners and PID ownership.");
    return "upgrade: offline checks passed. " + (verified ? "" : "Legacy fallback has no inventory. Verify its archive independently. ") +
      "Verify live health and recovery before any switch.";
  } catch (err) {
    if (err instanceof Stop) throw new Stop(step + ". " + err.message, err.status);
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") throw new Stop("Missing file in " + step + ". Check the release and backup inventory.");
    throw new Stop("Could not verify " + step + ". Check missing files, access and format.", "unknown");
  }
}

if (import.meta.main || process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const [stage, target, ...extra] = process.argv.slice(2);
    if (!stage || !target || extra.length || process.stdin.isTTY)
      throw new Stop("Usage: node scripts/check-hub-upgrade.ts STAGE FULL_SHA < observations.json", "unknown");
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > 65536) throw new Stop("Observations exceed 64 KiB.", "unknown");
      chunks.push(chunk);
    }
    const report = await inspect(stage, target, JSON.parse(Buffer.concat(chunks).toString()));
    console.log(report);
    if (report.startsWith("fresh:")) process.exitCode = 3;
  } catch (err) {
    const failure = err instanceof Stop ? err : new Stop("Invalid local observations.", "unknown");
    console.error(failure.status + ": " + failure.message);
    process.exitCode = failure.status === "blocked" ? 1 : 2;
  }
}
