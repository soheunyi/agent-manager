// Minimal local operator CLI for Phase 5 read-only SQLite online backup and verification.
// Default off: never touches ~/.config/agent-manager/registry.db or AM_REGISTRY.
import { backupRegistry, verifyBackup, type RegistrySchemaKind } from "../server/registryBackup.ts";

const USAGE = [
  "Usage:",
  "  hub-registry-backup.ts backup SOURCE_DB NEW_BACKUP_DIR [--kind single-machine|persistent-machine]",
  "  hub-registry-backup.ts verify BACKUP_DIR --sha256 HEX [--kind single-machine|persistent-machine]",
].join("\n");

function parseKind(value: string | undefined): RegistrySchemaKind {
  if (value === "single-machine" || value === "persistent-machine") return value;
  throw new Error(USAGE);
}

export async function runRegistryBackupCli(args: readonly string[]): Promise<unknown> {
  const [op, ...rest] = args;
  if (op === "backup") {
    const [sourceFile, destinationDir, flag, kindArg, ...extra] = rest;
    if (!sourceFile || !destinationDir || extra.length || (flag !== undefined && flag !== "--kind")) {
      throw new Error(USAGE);
    }
    const expectedKind = flag === "--kind" ? parseKind(kindArg) : undefined;
    return await backupRegistry(sourceFile, destinationDir, { expectedKind });
  }
  if (op === "verify") {
    const [backupDir, ...flags] = rest;
    if (!backupDir) throw new Error(USAGE);
    let expectedSha256: string | undefined;
    let expectedKind: RegistrySchemaKind | undefined;
    for (let i = 0; i < flags.length; i += 2) {
      const flag = flags[i];
      const val = flags[i + 1];
      if (flag === "--sha256" && val && !expectedSha256) expectedSha256 = val;
      else if (flag === "--kind" && val && !expectedKind) expectedKind = parseKind(val);
      else throw new Error(USAGE);
    }
    if (!expectedSha256) throw new Error(USAGE);
    return verifyBackup(backupDir, { expectedSha256, expectedKind });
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
