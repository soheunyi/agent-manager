// macOS hub bootstrap. No Tailscale configuration changes, power changes or
// credentials in the plist. Existing installations must be managed separately.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { loadPhoneProjectionConfig } from "../server/phoneServer.ts";

const label = "local.agent-manager.hub";
const root = dirname(import.meta.dirname);
const home = homedir();
const domain = "gui/" + process.getuid?.();
const agents = join(home, "Library/LaunchAgents");
const plist = join(agents, label + ".plist");

export function checkPower(vault: string, battery: string, settings: string) {
  const errors = [];
  if (!/^FileVault is On\.\s*$/.test(vault)) errors.push("FileVault must be on and encryption complete");
  if (!battery.includes("Now drawing from 'AC Power'")) errors.push("Connect AC power");
  const ac = settings.split(/^AC Power:\s*$/m)[1]?.split(/^\S[^\n]*Power:/m)[0];
  if (!ac || !/^\s*sleep\s+0\s*$/m.test(ac)) errors.push("Disable idle system sleep on AC power");
  return errors;
}

export function hubEnvironment(status: { BackendState?: string; Self?: { DNSName?: string; Online?: boolean } }, user: string, control = false) {
  const host = status.Self?.DNSName?.toLowerCase().replace(/\.$/, "") ?? "";
  if (status.BackendState !== "Running" || status.Self?.Online !== true ||
      !/^[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9-]*\.ts\.net$/.test(host)) {
    throw new Error("Expected an online Tailscale device with a ts.net DNS name");
  }
  if (!/^[a-zA-Z0-9._+%-]+@[a-zA-Z0-9.-]+$/.test(user)) throw new Error("Supply one trusted Tailscale account email");
  const env = {
    AM_HUB_MODE: "1",
    AM_HUB_CONTROL: control ? "1" : "0",
    AM_PORT: "7777",
    AM_PHONE_PROJECTION_ENABLED: "1",
    AM_PHONE_HOST: "127.0.0.1",
    AM_PHONE_PORT: "7778",
    AM_PHONE_ALLOWED_HOSTS: host,
    AM_PHONE_REQUIRE_TAILSCALE_IDENTITY: "1",
    AM_PHONE_TRUSTED_TAILSCALE_USERS: user,
    AM_PHONE_BROWSER_SIGN_IN: "1",
    AM_PHONE_ALLOW_SENSITIVE_DETAILS: "0",
  };
  const config = loadPhoneProjectionConfig(env);
  if (!config.ready || !config.browserSignIn) throw new Error(config.configError ?? "Invalid phone configuration");
  return env;
}

export function launchAgent(env: ReturnType<typeof hubEnvironment>, dir: string, node: string, userHome: string) {
  const xml = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const vars = { ...env, PATH: [dirname(node), join(userHome, ".local/bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":") };
  // main.ts prints the local control URL on stdout. Never persist it to logs.
  return `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array><string>${xml(node)}</string><string>server/main.ts</string></array>
<key>WorkingDirectory</key><string>${xml(dir)}</string>
<key>EnvironmentVariables</key><dict>
${Object.entries(vars).map(([k,v]) => `<key>${k}</key><string>${xml(v)}</string>`).join("\n")}
</dict>
<key>StandardOutPath</key><string>/dev/null</string>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><true/>
<key>ThrottleInterval</key><integer>30</integer>
<key>Umask</key><integer>63</integer>
</dict></plist>\n`;
}

function read(command: string, ...args: string[]) {
  return execFileSync(command, args, { encoding: "utf8", timeout: 10000, stdio: ["ignore", "pipe", "pipe"] });
}

function requireFreePort(port: number) {
  return new Promise<void>((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(port, "127.0.0.1", () => probe.close(() => resolve()));
  });
}

export function hubPorts(control: boolean) {
  return control ? [7777, 7778, 7779] : [7777, 7778];
}

async function prepare(user: string, control: boolean) {
  if (process.platform !== "darwin" || !process.getuid?.()) throw new Error("Run as the logged-in macOS user");
  const errors = checkPower(read("fdesetup", "status"), read("pmset", "-g", "batt"), read("pmset", "-g", "custom"));
  if (errors.length) throw new Error(errors.join(". "));
  execFileSync("launchctl", ["print", domain], { stdio: "ignore", timeout: 10000 });
  if (existsSync(plist) || ["registry.db", "token"].some(file => existsSync(join(home, ".config/agent-manager", file)))) {
    throw new Error("First installation only. Found an existing hub plist, token or Agent Manager registry");
  }
  for (const file of ["server/main.ts", "dist/web/index.html", "config/worker-defaults.json"]) {
    if (!existsSync(join(root, file))) throw new Error("Missing release file " + file);
  }
  createRequire(import.meta.url).resolve("ws");
  for (const port of hubPorts(control)) await requireFreePort(port);
  const cli = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";
  const status = read(existsSync(cli) ? cli : "tailscale", "status", "--json", "--peers=false");
  return hubEnvironment(JSON.parse(status), user, control);
}

async function install(env: ReturnType<typeof hubEnvironment>) {
  mkdirSync(agents, { recursive: true });
  writeFileSync(plist, launchAgent(env, root, process.execPath, home), { mode: 0o600, flag: "wx" });
  let loaded = false;
  try {
    read("plutil", "-lint", plist);
    read("launchctl", "bootstrap", domain, plist);
    loaded = true;
    for (let i = 0; i < 30; i++) {
      await delay(1000);
      const pid = read("launchctl", "print", domain + "/" + label).match(/^\s*pid = (\d+)$/m)?.[1];
      if (!pid) continue;
      try {
        const listeners = read("lsof", "-nP", "-a", "-p", pid, "-iTCP", "-sTCP:LISTEN", "-Fn").split("\n");
        if (hubPorts(env.AM_HUB_CONTROL === "1").every(port => listeners.includes("n127.0.0.1:" + port))) return;
      } catch { /* lsof exits nonzero while no listeners exist */ }
    }
    throw new Error("Hub failed to bind the required loopback listeners");
  } catch (error) {
    if (loaded) read("launchctl", "bootout", domain + "/" + label);
    unlinkSync(plist);
    throw error;
  }
}

if (import.meta.main) {
  const [mode, account, ...extra] = process.argv.slice(2);
  try {
    if (!account || extra.length > 1 || (extra.length && extra[0] !== "--control") || (mode !== "check" && mode !== "install")) {
      throw new Error("Usage: node scripts/hub.ts check <trusted-login> [--control] or scripts/restart-server.sh --hub-install <trusted-login> [--control]");
    }
    const env = await prepare(account, extra[0] === "--control");
    if (mode === "install") await install(env);
    console.log(mode === "install" ? "Hub listening on loopback." : "Preflight passed. No changes made.");
    console.log("Keep the lid open. Verify Tailscale Serve separately for https://" + env.AM_PHONE_ALLOWED_HOSTS + "/phone/");
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Hub setup failed");
    process.exitCode = 1;
  }
}
