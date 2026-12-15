import { spawnSync } from "node:child_process";
import {
  chmodSync, copyFileSync, existsSync, linkSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Registry } from "../server/registry.ts";
import { backupRegistry, restoreRegistryCopy, verifyBackup } from "../server/registryBackup.ts";

let root: string, source: string, backup: string, dst: string, image: string;
let original: Awaited<ReturnType<typeof backupRegistry>>;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "registry-copy-"));
  vi.stubEnv("HOME", root);
  vi.stubEnv("AM_REGISTRY", join(root, "live.db"));
  source = join(root, "source.db");
  backup = join(root, "verified");
  dst = join(root, "recovered");
  image = join(dst, "registry.restored.db");
  const db = new Registry(source, { cacheFile: ":memory:" });
  db.createWorkstream("preserved");
  db.getDatabase().exec("PRAGMA journal_mode=DELETE");
  db.close();
  chmodSync(source, 0o600);
  original = await backupRegistry(source, backup);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function run(...args: string[]) {
  const result = spawnSync(process.execPath, ["scripts/hub-registry-backup.ts", "restore", backup, dst, ...args], {
    env: { HOME: root, AM_REGISTRY: process.env.AM_REGISTRY, PATH: process.env.PATH },
    encoding: "utf8", timeout: 5000,
  });
  expect(result.error).toBeUndefined();
  return result;
}

function restore(afterCopy?: () => void) {
  return restoreRegistryCopy(backup, dst, { expectedSha256: original.sha256, afterCopy });
}

it("recovers the actual earlier registry through the CLI and leaves source, backup and existing copy intact", () => {
  const db = new Registry(source, { cacheFile: ":memory:" });
  db.createWorkstream("later");
  db.close();
  const before = readFileSync(source);
  const args = ["--sha256", original.sha256];
  expect(run().status).toBe(2);
  expect(run(...args, "extra").status).toBe(2);
  expect(run("--sha256", "0".repeat(64)).status).toBe(2);
  expect(existsSync(dst)).toBe(false);
  const first = run(...args);
  expect(first.status, first.stderr).toBe(0);
  expect(JSON.parse(first.stdout)).toEqual({
    restoredFile: realpathSync.native(image), sha256: original.sha256, size: original.size, stateDigest: original.stateDigest,
  });
  expect(statSync(dst).mode & 0o777).toBe(0o700);
  expect(statSync(image).mode & 0o777).toBe(0o600);
  expect(readdirSync(dst)).toEqual(["registry.restored.db"]);
  expect(readFileSync(image)).toEqual(readFileSync(original.backupFile));
  const recovered = new Registry(image, { cacheFile: ":memory:" });
  expect(recovered.listWorkstreams().map(w => w.name)).toEqual(["preserved"]);
  recovered.createWorkstream("local edit");
  recovered.close();
  const changed = readFileSync(image);
  expect(run(...args).status).toBe(2);
  expect(readFileSync(image)).toEqual(changed);
  expect(readFileSync(source)).toEqual(before);
  expect(verifyBackup(backup, { expectedSha256: original.sha256 })).toEqual(original);
});

it("refuses to create output inside the package even through an alias", () => {
  const link = join(root, "parent");
  symlinkSync(backup, link);
  dst = join(link, "nested");
  expect(() => restore()).toThrow(/outside/);
  expect(existsSync(dst)).toBe(false);
  expect(readdirSync(backup)).toHaveLength(2);
});

it("refuses live paths, trailing-space values, existing destinations and a dangling symlink", () => {
  for (const live of [image, dst, dst + "-wal", image.toUpperCase()]) {
    process.env.AM_REGISTRY = live;
    expect(() => restore()).toThrow(/live registry/);
    expect(existsSync(dst)).toBe(false);
  }
  dst += " ";
  process.env.AM_REGISTRY = dst;
  expect(() => restore()).toThrow(/live registry/);
  process.env.AM_REGISTRY = join(root, "elsewhere");
  symlinkSync(join(root, "missing"), dst);
  expect(() => restore()).toThrow(/symlink/);
  dst = source;
  expect(() => restore()).toThrow(/already exists/);
});

it("refuses corrupted backup bytes even with the original manifest", () => {
  writeFileSync(original.backupFile, "bad");
  expect(() => restore()).toThrow();
  expect(existsSync(dst)).toBe(false);
});

it.each(["edit", "sidecar", "link", "mode", "replace", "manifest"])("withholds a receipt on %s during recovery", action => {
  const other = join(root, "foreign");
  writeFileSync(other, "untouched");
  expect(() => restore(() => {
    if (action === "edit") writeFileSync(image, "changed");
    if (action === "sidecar") writeFileSync(image + "-wal", "incident");
    if (action === "link") linkSync(image, join(root, "alias"));
    if (action === "mode") chmodSync(image, 0o644);
    if (action === "replace") {
      renameSync(image, image + ".old");
      copyFileSync(other, image);
    }
    if (action === "manifest") writeFileSync(original.manifestFile, "{}");
  })).toThrow();
  expect(readFileSync(other, "utf8")).toBe("untouched");
  if (action === "replace") expect(readFileSync(image, "utf8")).toBe("untouched");
});
