// Minimal local operator CLI for Phase 5 read-only SQLite snapshot backup and verification.
// Default off: never touches ~/.config/agent-manager/registry.db or AM_REGISTRY.
import { backupRegistry, restoreRegistryCopy, verifyBackup } from "../server/registryBackup.ts";

const USAGE = [
  "Usage:",
  "  hub-registry-backup.ts peer-copy BACKUP_DIR NEW_COPY_DIR --sha256 HEX WORKSTREAM IDEA",
  "  hub-registry-backup.ts restore BACKUP_DIR NEW_COPY_DIR --sha256 HEX",
  "  hub-registry-backup.ts backup SOURCE_DB NEW_BACKUP_DIR",
  "  hub-registry-backup.ts verify BACKUP_DIR --sha256 HEX",
].join("\n");

export async function runRegistryBackupCli(args: readonly string[]): Promise<unknown> {
  const [op, ...rest] = args;
  if (op === "peer-copy") {
    const [backup, target, flag, digest, workstream, idea] = rest;
    if (rest.length !== 6 || !backup || !target || flag !== "--sha256" || !digest || !workstream || !idea)
      throw new Error(USAGE);
    const { preparePeerBranch } = await import("../server/peerBranch.ts");
    return preparePeerBranch(backup, digest, workstream, idea, target);
  }
  if (op === "backup") {
    const [sourceFile, destinationDir, ...extra] = rest;
    if (!sourceFile || !destinationDir || extra.length) {
      throw new Error(USAGE);
    }
    return await backupRegistry(sourceFile, destinationDir);
  }
  if (op === "restore") {
    const [backupDir, targetDir, flag, expectedSha256, ...extra] = rest;
    if (!backupDir || !targetDir || flag !== "--sha256" || !expectedSha256 || extra.length) {
      throw new Error(USAGE);
    }
    return restoreRegistryCopy(backupDir, targetDir, { expectedSha256 });
  }
  if (op === "verify") {
    const [backupDir, flag, expectedSha256, ...extra] = rest;
    if (!backupDir || flag !== "--sha256" || !expectedSha256 || extra.length) {
      throw new Error(USAGE);
    }
    return verifyBackup(backupDir, { expectedSha256 });
  }
  throw new Error(USAGE);
}

if (import.meta.main) {
  try {
    const result = await runRegistryBackupCli(process.argv.slice(2));
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(2);
  }
}
