// Local operator CLI for Phase 5 Part A: reversible offline copy preparation,
// atomic verified backup, and recovery to NEW private destinations only.
// Default off: never touches ~/.config/agent-manager/registry.db or AM_REGISTRY.
import {
  backupRegistry,
  preparePersistentMachineRegistry,
  restoreRegistryBackup,
  verifyRegistryBackup,
  verifyRegistryFile,
} from "../server/persistentMachineRegistry.ts";

const USAGE = [
  "Usage:",
  "  hub-machine-registry.ts prepare SOURCE_DB NEW_COPY_DB NEW_BACKUP_DB LOCAL_MACHINE",
  "  hub-machine-registry.ts backup SOURCE_DB NEW_BACKUP_DB",
  "  hub-machine-registry.ts restore BACKUP_DB NEW_TARGET_DB [--sha256 HEX]",
  "  hub-machine-registry.ts verify DB_FILE [--backup | --persistent | --single-machine]",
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
    if (
      !file ||
      extra.length ||
      (flag !== undefined && flag !== "--backup" && flag !== "--persistent" && flag !== "--single-machine")
    ) {
      throw new Error(USAGE);
    }
    if (flag === "--backup") return verifyRegistryBackup(file);
    if (flag === "--persistent") return verifyRegistryFile(file, { expectedKind: "persistent-machine" });
    if (flag === "--single-machine") return verifyRegistryFile(file, { expectedKind: "single-machine" });
    return verifyRegistryFile(file);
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
