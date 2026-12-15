import { chmodSync, closeSync, symlinkSync, fstatSync, fsyncSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setupPeerRelayDelivery } from "../server/peerMailbox.ts";
import { Registry } from "../server/registry.ts";
import { ensureRouterSendTable } from "../server/routerActions.ts";
import { BACKUP_DB_FILENAME, backupRegistry, verifyBackup } from "../server/registryBackup.ts";

let root: string, input: string, output: string, captured: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "offline-backup-"));
  vi.stubEnv("HOME", root);
  vi.stubEnv("AM_REGISTRY", join(root, "unused"));
  input = join(root, "source.db");
  output = join(root, "output");
  captured = join(output, BACKUP_DB_FILENAME);
  const reg = new Registry(input, { cacheFile: ":memory:" });
  reg.createWorkstream("original");
  reg.getDatabase().exec("PRAGMA journal_mode=DELETE");
  reg.close();
  chmodSync(input, 0o600);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function edit(file: string, modify: (db: DatabaseSync) => void) {
  const db = new DatabaseSync(file);
  try { modify(db); } finally { db.close(); }
}

it.each(["beforeSourceOpen", "afterCapture"] as const)("leaves replacements intact at %s", async phase => {
  const mode = phase === "afterCapture" ? 0o400 : 0o600;
  let original: Buffer | undefined;
  await expect(backupRegistry(input, output, {
    [phase]: () => {
      renameSync(captured, captured + ".original");
      edit(captured, db => db.exec("CREATE TABLE unrelated(id); INSERT INTO unrelated VALUES (42)"));
      chmodSync(captured, mode);
      original = readFileSync(captured);
    },
  })).rejects.toThrow(/identity changed/);
  expect(readFileSync(captured)).toEqual(original);
  expect(statSync(captured).mode & 0o777).toBe(mode);
});

it.each(["afterCapture", "syncManifest"] as const)("does not certify intervening changes at %s", async phase => {
  await expect(backupRegistry(input, output, {
    [phase]: (fd?: number) => {
      if (fd !== undefined) fsyncSync(fd);
      edit(captured, db => db.exec("UPDATE workstreams SET name='later edit'"));
    },
  })).rejects.toThrow(/differs from source|SHA-256 mismatch/);
});

it("refuses a receipt if persisting the new directory entry fails", async () => {
  await expect(backupRegistry(input, output, {
    syncParent(fd) {
      expect(fstatSync(fd).ino).toBe(statSync(root).ino);
      fsyncSync(fd);
      throw new Error("simulated parent sync failure");
    },
  })).rejects.toThrow("simulated parent sync failure");
});

it("checks directory privacy after writing the manifest", async () => {
  await expect(backupRegistry(input, output, {
    syncManifest(fd) { fsyncSync(fd); chmodSync(output, 0o755); },
  })).rejects.toThrow(/non-private/);
});

it.each(["peer", "hub"])("refuses offline %s relay metadata", async kind => {
  edit(input, db => {
    if (kind === "peer") setupPeerRelayDelivery(db);
    else db.exec("CREATE TABLE HUB_FutureMetadata(id TEXT)");
  });
  await expect(backupRegistry(input, output)).rejects.toThrow(/machine-scoped/);
});

it.each(["current", "legacy", "missing", "bad-key"])("validates %s router claims", async mode => {
  edit(input, db => {
    ensureRouterSendTable(db);
    if (mode === "legacy") db.exec("ALTER TABLE router_sends DROP COLUMN status");
    if (mode === "missing") db.exec("ALTER TABLE router_sends DROP COLUMN message_id");
    if (mode === "bad-key") db.exec("ALTER TABLE router_sends RENAME TO old; CREATE TABLE router_sends AS SELECT * FROM old");
  });
  if (mode === "missing" || mode === "bad-key") {
    await expect(backupRegistry(input, output)).rejects.toThrow(/router_sends/);
  } else {
    const saved = await backupRegistry(input, output);
    expect(verifyBackup(output, { expectedSha256: saved.sha256 })).toEqual(saved);
  }
});

it("preserves int64 values in the row and autoincrement sequence digests", async () => {
  edit(input, db => db.exec("UPDATE workstreams SET created_at=9223372036854775807; INSERT INTO sqlite_sequence(name,seq) VALUES ('messages',9223372036854775806)"));
  const saved = await backupRegistry(input, output);
  expect(verifyBackup(output, { expectedSha256: saved.sha256 })).toEqual(saved);
  expect(readFileSync(captured)).toEqual(readFileSync(input));
});

it("refuses a symlinked backup directory even with slash or dot suffixes", async () => {
  const saved = await backupRegistry(input, output);
  const opts = { expectedSha256: saved.sha256 };
  const alias = join(root, "alias");
  symlinkSync(output, alias);
  for (const suffix of ["", "/", "//", "/.", "/./"]) {
    expect(() => verifyBackup(alias + suffix, opts)).toThrow(/symlink|directory name/i);
  }
  expect(verifyBackup(output + "/", opts)).toEqual(saved);
});

it("cleans up the source descriptors without masking the original sync error", async () => {
  await expect(backupRegistry(input, output, {
    syncParent(fd) {
      closeSync(fd);
      throw new Error("injected sync failure");
    },
  })).rejects.toThrow("injected sync failure");
});
