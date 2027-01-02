// Local composition only. No request, module name or backup can supply the trusted store.
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { startHubControl } from "./hubControl.ts";
import type { PhoneProjectionConfig } from "./phoneServer.ts";
import type { PhoneCredentialStore } from "./phoneCredentials.ts";
import { ResearchGrants } from "./researchAccess.ts";
import { researchEntry, type ResearchReadSource } from "./researchEntry.ts";
import { loadResearchPage } from "./researchPage.ts";

interface Copies {
  source: ResearchReadSource;
  close(): void;
}

interface Startup {
  database: () => DatabaseSync;
  releaseRoot: string;
  // Inject only for a separately authorized, current pair. Return null on uncertainty.
  // ResearchCopies satisfies this without giving the handler its receiver.
  openAuthorizedCopies?: (file: string) => Copies | null;
  startControl?: typeof startHubControl;
}

// Both constructors can initialize empty files. Never discover backups, recover a sidecar
// or provision state here. The owner must keep the pair in place until shutdown.
function pilotFiles() {
  const dir = join(homedir(), ".config", "project-atlas-research");
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || stat.mode & 0o077 ||
      realpathSync.native(dir) !== dir || readdirSync(dir).length !== 2) throw new Error();
  function existing(name: string) {
    const file = join(dir, name);
    const s = lstatSync(file);
    if (!s.isFile() || s.nlink !== 1 || s.uid !== process.getuid?.() || s.mode & 0o077 || !s.size) throw new Error();
    return file;
  }
  return { grants: existing("grants.db"), copies: existing("copies.db") };
}

function prepare(config: PhoneProjectionConfig, { database, releaseRoot, openAuthorizedCopies }: Startup) {
  const env = process.env;
  if (env.AM_HUB_RESEARCH !== "1" || env.AM_HUB_MODE !== "1" || env.AM_HUB_CONTROL !== "1") return;
  let copies: Copies | null = null;
  let grants: ResearchGrants | undefined;
  function close() {
    try { grants?.close(); } catch { /* still release the source */ }
    try { copies?.close(); } catch { /* never take down control */ }
  }
  try {
    if (!openAuthorizedCopies || env.AM_REGISTRY !== undefined || !config.enabled || !config.ready ||
        config.configError || config.host !== "127.0.0.1" || config.port !== 7778 || config.allowSensitiveDetails ||
        !config.browserSignIn || !config.requireTailscaleIdentity || config.trustedTailscaleUsers.length !== 1 ||
        !/^[a-zA-Z0-9._+%-]+@[a-zA-Z0-9.-]+$/.test(config.trustedTailscaleUsers[0]!) ||
        config.allowedHosts.length !== 1 ||
        !/^[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9-]*\.ts\.net$/.test(config.allowedHosts[0]!)) throw new Error();
    const page = loadResearchPage(releaseRoot);
    const files = pilotFiles();
    copies = openAuthorizedCopies(files.copies);
    if (!copies || typeof copies.close !== "function") throw new Error();
    const source = copies.source;
    if (typeof source.projectEpoch !== "function" || typeof source.overview !== "function" ||
        typeof source.item !== "function") throw new Error();
    grants = new ResearchGrants(files.grants);
    // Probe existing grants without running the gate (which can prune grants).
    for (const { project } of grants.list()) {
      const epoch = source.projectEpoch(project);
      if (epoch !== null && (typeof epoch !== "string" || !epoch)) throw new Error();
    }
    const entry = researchEntry({ config, registry: database(), grants, source, page });
    return { entry, close };
  } catch {
    close();
    console.error("Hub research unavailable. Check the private page, Hub settings and authorized stores.");
    return;
  }
}

export function composeHubControl(options: Startup) {
  const start = options.startControl ?? startHubControl;
  return (config: PhoneProjectionConfig, phones: PhoneCredentialStore) => {
    const pilot = prepare(config, options);
    if (!pilot) return start(config, phones);
    try {
      const control = start(config, phones, pilot.entry);
      if (!control) { pilot.close(); return; }
      let stopped = false;
      return {
        store: control.store,
        stop() {
          if (stopped) return;
          stopped = true;
          try { control.stop(); } finally { pilot.close(); }
        },
      };
    } catch (error) {
      pilot.close();
      throw error;
    }
  };
}
