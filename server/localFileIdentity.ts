// A macOS reboot can renumber the device holding the data volume. Opted-in
// profiles use its persistent UUID plus the inode. Never infer a new volume
// from a failed legacy comparison.
import { execFileSync } from "node:child_process";
import { lstatSync, type BigIntStats } from "node:fs";

type FileKey = Pick<BigIntStats, "dev" | "ino">;
const data = "/System/Volumes/Data";
let cached: { dev: bigint; uuid: string } | undefined;

function dataVolume() {
  if (process.platform !== "darwin") throw Error("Expected macOS data volume");
  if (cached) return cached;
  const dev = lstatSync(data, { bigint: true }).dev;
  const input = execFileSync("/usr/sbin/diskutil", ["info", "-plist", data], { timeout: 5000 });
  const field = (key: string) => execFileSync("/usr/bin/plutil", ["-extract", key, "raw", "-"],
    { input, timeout: 3000, encoding: "utf8" }).trim();
  const uuid = field("VolumeUUID").toLowerCase();
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(uuid) ||
      field("MountPoint") !== data || field("FilesystemType") !== "apfs" ||
      dev !== lstatSync(data, { bigint: true }).dev) throw Error("Unverified APFS data volume");
  // The system data volume stays mounted for this process's lifetime.
  return cached = { dev, uuid };
}

export function volumeIdentity(file: FileKey, volume = dataVolume()) {
  if (file.dev !== volume.dev) throw Error("File outside the pinned data volume");
  return `apfs:${volume.uuid}:${file.ino}`;
}

export function localFileIdentity(file: FileKey, expected?: unknown) {
  return typeof expected === "string" && expected.startsWith("apfs:")
    ? volumeIdentity(file) : file.dev + ":" + file.ino;
}
