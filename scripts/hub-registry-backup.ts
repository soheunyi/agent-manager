// Local operator CLI. Only checkpoint-hub opens the stopped default hub stores.
// The single-machine commands continue to reject live registry inputs.
import { backupRegistry, restoreRegistryCopy, verifyBackup } from "../server/registryBackup.ts";

const USAGE = [
  "Usage:",
  "  hub-registry-backup.ts checkpoint-hub HOME NEW_DIR",
  "  hub-registry-backup.ts verify-hub DIR --sha256 HEX",
  "  hub-registry-backup.ts recover-hub DIR --sha256 HEX NEW_DIR",
  "  hub-registry-backup.ts peer-copy BACKUP_DIR NEW_COPY_DIR --sha256 HEX WORKSTREAM IDEA",
  "  hub-registry-backup.ts restore BACKUP_DIR NEW_COPY_DIR --sha256 HEX",
  "  hub-registry-backup.ts backup SOURCE_DB NEW_BACKUP_DIR",
  "  hub-registry-backup.ts verify BACKUP_DIR --sha256 HEX",
].join("\n");

export async function runRegistryBackupCli(args: readonly string[]): Promise<unknown> {
  const [op, ...rest] = args;
  if (op === "checkpoint-hub" || op === "verify-hub" || op === "recover-hub") {
    const { checkpointHub, verifyHubCheckpoint, recoverHub } = await import("../server/hubRecovery.ts");
    const [dir, flag, digest, output] = rest;
    if (op === "checkpoint-hub" && rest.length === 2 && dir && flag) return checkpointHub(dir, flag);
    if (dir && flag === "--sha256" && digest) {
      if (op === "verify-hub" && rest.length === 3) return verifyHubCheckpoint(dir, digest);
      if (op === "recover-hub" && rest.length === 4 && output) return recoverHub(dir, digest, output);
    }
    throw new Error(USAGE);
  }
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
