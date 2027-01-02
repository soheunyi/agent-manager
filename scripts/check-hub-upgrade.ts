// Offline only. Run from a trusted release. Never import code from either directory under inspection.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { loadResearchPage, phoneFile } from "../server/researchPage.ts";

const label = "local.agent-manager.hub";
const sha = /^[0-9a-f]{40}$/;
type Launch = { label: string; pid: number; directory: string; args: string[] };
type Installed = {
  directory: string; revision: string; host: string; login: string; control: boolean; savedPlist: string;
  localEnrollment?: string; returnEnrollment?: string;
};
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
    realpathSync.native(dir) === dir, "Use an existing canonical directory without links.");
  const info = lstatSync(dir);
  requireCheck(info.isDirectory() && info.uid === process.getuid?.() && !(info.mode & 0o022),
    "Use an operator-owned directory without group or other write access.");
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
    requireCheck(stat.uid === process.getuid?.() && !(stat.mode & 0o022), "Use owner-controlled files without group or other write access.");
    return readFileSync(fd);
  } finally { closeSync(fd); }
}

const required = [
  "REVISION", "package.json", "package-lock.json", "config/worker-defaults.json", "dist/web/index.html",
  "server/main.ts", "server/registry.ts", "server/phoneServer.ts", "server/hubControl.ts", "server/hubStore.ts", "server/hubRecovery.ts",
  "server/agy-usage-bin/open", "shared/hubProtocol.ts", "shared/phoneProjection.ts", "scripts/hub.ts",
  "scripts/restart-server.sh", "scripts/open-agy-chat.swift", "scripts/hub-registry-backup.ts",
];

// SHA256SUMS detects missing or damaged extracted files. Authenticate the archive separately before extraction.
function verifyFiles(dir: string, assets: string[], checkParents: (name: string) => void) {
  const seen = new Set<string>();
  const config = "vite.phone-research.config.ts", phone = "dist/phone-research/";
  // Older service packages have neither the private build nor its Vite configuration.
  let hasPage = ["dist/phone-research", config].some(path => lstatSync(join(dir, path), { throwIfNoEntry: false }));
  for (const line of bytes(join(dir, "SHA256SUMS"), 2_000_000).toString().trimEnd().split("\n")) {
    const match = /^([a-f0-9]{64})  ([A-Za-z0-9._/-]+)$/.exec(line);
    const name = match?.[2];
    const privateAsset = name?.startsWith(phone) && phoneFile(name.slice(phone.length));
    if (privateAsset || name === config) hasPage = true;
    requireCheck(name && (privateAsset || name === config || /^(?:REVISION|package(?:-lock)?\.json|(?:dist\/web|server|shared|config|scripts)\/.+)$/.test(name)) &&
      !name.split("/").some(part => !part || part === "." || part === "..") && !seen.has(name), "Malformed release inventory.");
    seen.add(name);
    checkParents(name);
    const actual = createHash("sha256").update(bytes(join(dir, name))).digest("hex");
    requireCheck(actual === match![1], "Release checksum mismatch. Verify the archive and extract a clean copy.");
  }
  if (hasPage) {
    requireCheck(seen.has(config) && seen.has("server/researchPage.ts"), "Incomplete private research build inventory.");
    try { loadResearchPage(dir); }
    catch { throw new Stop("Missing, unsafe or mismatched private research page. Verify the approved Hub archive."); }
  }
  // Legacy releases without an inventory predate the packaged recovery commands.
  const tools = ["scripts/check-hub-upgrade.ts", "scripts/hub-machine-registry.ts", "scripts/hub-coordinator.ts"];
  requireCheck([...required, ...tools, ...assets].every(f => seen.has(f)),
    "Incomplete release inventory. Rebuild from the approved commit.");
}

function release(dir: string, revision: string, stage: boolean) {
  directory(dir);
  const checked = new Set([dir]);
  function checkParents(name: string) {
    let folder = dirname(join(dir, name));
    while (!checked.has(folder)) {
      directory(folder);
      checked.add(folder);
      folder = dirname(folder);
    }
  }
  requireCheck(typeof revision === "string" && sha.test(revision) &&
    bytes(join(dir, "REVISION"), 64).toString().trim() === revision, "Check the full approved REVISION.");
  const json = (file: string) => JSON.parse(bytes(join(dir, file)).toString());
  const pkg = json("package.json"), lock = json("package-lock.json");
  requireCheck(pkg.name === "agent-manager" && pkg.type === "module" && pkg.scripts?.start === "node server/main.ts" &&
    typeof pkg.version === "string" && typeof pkg.dependencies?.ws === "string" &&
    lock.name === pkg.name && lock.version === pkg.version && isDeepStrictEqual(lock.packages[""].dependencies, pkg.dependencies),
    "Unexpected Atlas package or lockfile.");
  for (const name of required) {
    checkParents(name);
    const info = lstatSync(join(dir, name));
    requireCheck(info.isFile() && info.nlink === 1 && info.size && realpathSync.native(join(dir, name)) === join(dir, name),
      "Missing or linked runtime asset.");
    requireCheck(info.uid === process.getuid?.() && !(info.mode & 0o022), "Unsafe runtime asset ownership or write permissions.");
    if (name.endsWith("/open") || name.endsWith(".sh")) requireCheck(info.mode & 0o100, "Runtime helper lost executable permission.");
  }
  const web = bytes(join(dir, "dist/web/index.html")).toString();
  requireCheck(!web.includes("/phone/research/"), "Keep the private research page outside the ordinary site.");
  const assets = Array.from(web.matchAll(/(?:src|href)="(\/(?:assets|fonts)\/[a-zA-Z0-9._-]+)"/g), m => "dist/web" + m[1]);
  requireCheck(assets.some(f => f.endsWith(".js")) && assets.some(f => f.endsWith(".css")), "Missing built web entry points.");
  for (const file of assets) { checkParents(file); bytes(join(dir, file)); }
  const defaults = json("config/worker-defaults.json");
  requireCheck(defaults.executor?.light && defaults.executor.heavy, "Check packaged worker defaults.");
  const manifest = lstatSync(join(dir, "SHA256SUMS"), { throwIfNoEntry: false });
  if (stage || manifest || lstatSync(join(dir, "scripts/check-hub-upgrade.ts"), { throwIfNoEntry: false })) {
    requireCheck(manifest, "Missing SHA256SUMS. Use a complete release built with the upgrade checker.");
    verifyFiles(dir, assets, checkParents);
  }
  // Do not accept ws resolved from the operator's checkout or a parent node_modules.
  try {
    checkParents("node_modules/ws/lib/websocket.js");
    const ws = json("node_modules/ws/package.json");
    requireCheck(ws.name === "ws" && ws.version === lock.packages["node_modules/ws"].version &&
      ws.main === "index.js" && ws.exports?.["."]?.import === "./wrapper.mjs", "Unexpected ws version or entry point.");
    const libs = ["buffer-util", "constants", "event-target", "extension", "limiter", "permessage-deflate",
      "receiver", "sender", "stream", "subprotocol", "validation", "websocket", "websocket-server"];
    for (const name of ["index.js", "wrapper.mjs", ...libs.map(lib => "lib/" + lib + ".js")]) bytes(join(dir, "node_modules/ws", name));
  } catch { throw new Stop("Missing, unsafe or mismatched release-local ws. Check runtime dependencies and permissions."); }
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

function enrollmentPins({ localEnrollment: local, returnEnrollment: remote }: Installed) {
  const pins: Record<string, string> = {};
  const valid = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
  if (local !== undefined) {
    requireCheck(valid(local), "Supply the independently verified Hub enrollment fingerprint.");
    pins.AM_HUB_LOCAL_ENROLLMENT = local;
  }
  if (remote !== undefined) {
    requireCheck(local && valid(remote) && remote !== local, "Return enrollment needs distinct Hub and laptop fingerprints.");
    pins.AM_HUB_RETURN_ENROLLMENT = remote;
  }
  return pins;
}

// Use the system plist parser on bounded stdin only. XML output keeps integer, real,
// boolean and string types distinct and orders dictionary keys independently of layout.
function canonicalPlist(input: Buffer): Buffer {
  try {
    const binary = input.subarray(0, 8).toString() === "bplist00";
    const xml = binary ? "" : new TextDecoder("utf-8", { fatal: true }).decode(input);
    if (!binary) {
      const plain = xml.replace('<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">', "");
      requireCheck(!plain.includes("<!") && !plain.includes("\0") && plain.includes("<plist"), "Unsupported XML plist.");
    }
    const result = execFileSync("/usr/bin/plutil", ["-convert", "xml1", "-o", "-", "-"], {
      input, stdio: "pipe", env: {}, timeout: 3000, maxBuffer: 256 * 1024,
    });
    // plutil can collapse repeated XML keys while decoding.
    if (!binary) requireCheck((xml.match(/<key\b/g) ?? []).length === (result.toString().match(/<key>/g) ?? []).length,
      "Duplicate or unsupported LaunchAgent keys.");
    return result;
  } catch {
    throw new Stop("Could not validate LaunchAgent. Check plist syntax, duplicate keys and macOS plutil.");
  }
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
      return "fresh: no installation detected in the supplied home only. Confirm the account home before first-install checks.";
    }
    requireCheck(realpathSync.native(homedir()) === obs.home, "Use the service account home. Check HOME and the supplied home.");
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
    let env;
    try {
      env = hubEnvironment({ BackendState: "Running", Self: { Online: true, DNSName: current.host } }, current.login, current.control);
    } catch { throw new Stop("Check the expected host (device.tailnet.ts.net) and trusted login email."); }
    const expected = launchAgent({ ...env, ...enrollmentPins(current) }, current.directory, process.execPath, obs.home);
    const original = bytes(plist, 65536);
    requireCheck(canonicalPlist(original).equals(canonicalPlist(Buffer.from(expected))),
      "Unexpected LaunchAgent. Check identity, enrollment pins, environment and Node command. Preserve custom settings.");
    step = "saved LaunchAgent";
    separate(stage, current.savedPlist);
    separate(current.directory, current.savedPlist);
    separate(join(obs.home, "Library/LaunchAgents"), current.savedPlist);
    separate(join(obs.home, ".config/agent-manager"), current.savedPlist);
    directory(dirname(current.savedPlist));
    const saved = lstatSync(current.savedPlist);
    requireCheck(!(saved.mode & 0o077) && saved.uid === process.getuid?.() && bytes(current.savedPlist, 65536).equals(original),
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
    return "upgrade: offline service checks passed. Transfer not checked. Run --source-sqlite on the source laptop. " + (verified ? "" : "Legacy fallback has no inventory. Structural checks only. Verify all files against its trusted archive and rehearse recovery. ") +
      "Verify live health and recovery before any switch.";
  } catch (err) {
    if (err instanceof Stop) throw new Stop(step + ". " + err.message, err.status);
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") throw new Stop("Missing file in " + step + ". Check the release and backup inventory.");
    throw new Stop("Could not verify " + step + ". Check missing files, access and format.", "unknown");
  }
}

// Exercise both the cutover snapshot and the named history restore without opening a profile.
async function probeSourceSqlite() {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`PRAGMA temp_store=MEMORY;
      CREATE TABLE probe(value INTEGER); INSERT INTO probe VALUES(1);
      ATTACH ':memory:' AS source; BEGIN IMMEDIATE;
      CREATE TABLE source.probe(value INTEGER); INSERT INTO source.probe VALUES(2);`);
    const copy = new DatabaseSync(":memory:");
    try {
      copy.deserialize(db.serialize("source"));
      if (copy.prepare("SELECT value FROM probe").get()?.value !== 2) return false;
      db.exec("ATTACH ':memory:' AS history");
      db.deserialize(copy.serialize(), { dbName: "history" });
      return db.isTransaction && db.prepare("SELECT value FROM history.probe").get()?.value === 2 &&
        db.prepare("SELECT value FROM main.probe").get()?.value === 1;
    } finally { copy.close(); }
  } finally { db.close(); }
}

if (import.meta.main || process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === "--source-sqlite") {
    if (process.argv.length !== 3) {
      console.error("Usage: node scripts/check-hub-upgrade.ts --source-sqlite");
      process.exitCode = 2;
    } else if (await probeSourceSqlite().catch(() => false)) {
      console.log("source-sqlite: supported on Node " + process.version + ". In-memory serialize/deserialize passed. Transfer readiness still needs independent checks.");
    } else {
      console.error("source-sqlite: blocked on Node " + process.version + ". Use a source runtime with working node:sqlite serialize/deserialize before preparation, cutover or rollback.");
      process.exitCode = 1;
    }
  } else await checkService();
}

async function checkService() {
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
