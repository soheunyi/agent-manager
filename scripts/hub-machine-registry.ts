// Local operator CLI for an opt-in persistent machine-scoped offline registry copy.
// Default off: never touches ~/.config/agent-manager/registry.db or AM_REGISTRY.
import { lstatSync } from "node:fs";
import { HubStore } from "../server/hubStore.ts";
import {
  PersistentMachineRegistry,
  backupRegistry,
  preparePersistentMachineRegistry,
  restoreRegistryBackup,
  verifyPersistentMachineRegistryFile,
  verifyRegistryBackup,
} from "../server/persistentMachineRegistry.ts";

const USAGE = [
  "Usage:",
  "  hub-machine-registry.ts prepare SOURCE_DB COPY_DB BACKUP_DB LOCAL_MACHINE",
  "  hub-machine-registry.ts sync --opt-in DEVICES_DB COPY_DB MACHINE",
  "  hub-machine-registry.ts backup SOURCE_DB BACKUP_DB",
  "  hub-machine-registry.ts restore BACKUP_DB TARGET_DB [--sha256 HEX]",
  "  hub-machine-registry.ts verify DB_FILE [--backup]",
].join("\n");

export function runMachineRegistryCli(args: readonly string[]): unknown {
  const [op, ...rest] = args;
  if (op === "prepare") {
    const [sourceFile, targetFile, backupFile, localMachine, ...extra] = rest;
    if (!sourceFile || !targetFile || !backupFile || !localMachine || extra.length) {
      throw new Error(USAGE);
    }
    return preparePersistentMachineRegistry({ sourceFile, targetFile, backupFile, localMachine });
  }
  if (op === "sync") {
    const optInIndex = rest.indexOf("--opt-in");
    if (optInIndex === -1) {
      throw new Error("Persistent machine registry sync requires explicit --opt-in");
    }
    const positional = rest.filter((_, i) => i !== optInIndex);
    const [devicesFile, copyFile, machine, ...extra] = positional;
    if (!devicesFile || !copyFile || !machine || extra.length) {
      throw new Error(USAGE);
    }
    const devStat = lstatSync(devicesFile);
    if (devStat.isSymbolicLink() || !devStat.isFile()) {
      throw new Error("Expected an existing regular devices database file");
    }
    const store = new HubStore(devicesFile);
    try {
      const target = PersistentMachineRegistry.open(copyFile, { optIn: true });
      try {
        return store.syncPersistentRegistry(target, machine);
      } finally {
        target.close();
      }
    } finally {
      store.close();
    }
  }
  if (op === "backup") {
    const [sourceFile, backupFile, ...extra] = rest;
    if (!sourceFile || !backupFile || extra.length) throw new Error(USAGE);
    return backupRegistry(sourceFile, backupFile);
  }
  if (op === "restore") {
    const [backupFile, targetFile, flag, sha, ...extra] = rest;
    if (!backupFile || !targetFile || extra.length || (flag !== undefined && (flag !== "--sha256" || !sha))) {
      throw new Error(USAGE);
    }
    return restoreRegistryBackup(backupFile, targetFile, sha ? { expectedSha256: sha } : {});
  }
  if (op === "verify") {
    const [file, flag, ...extra] = rest;
    if (!file || extra.length || (flag !== undefined && flag !== "--backup")) throw new Error(USAGE);
    if (flag === "--backup") return verifyRegistryBackup(file);
    return verifyPersistentMachineRegistryFile(file);
  }
  throw new Error(USAGE);
}

if (import.meta.main) {
  try {
    const result = runMachineRegistryCli(process.argv.slice(2));
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(2);
  }
}
