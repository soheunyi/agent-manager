// A relay receiver created by Codex is not a normal user thread. A local
// operator must select it. Lookup hints from the network never opt chats in.
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { uniqueId } from "../shared/hubProtocol.ts";

type Enrollment = { host: string; machine: string; token: string };

function directory({ host, machine, token }: Enrollment, create = false) {
  const digest = createHash("sha256").update(JSON.stringify(["relay", host, machine, token])).digest("hex");
  const root = join(homedir(), ".config", "agent-manager", "node");
  const path = join(root, "relay-" + digest);
  for (const dir of [root, path]) {
    if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = lstatSync(dir, { throwIfNoEntry: false });
    if (!st) return;
    if (!st.isDirectory() || st.uid !== process.getuid?.() || st.mode & 0o077)
      throw new Error("Private relay directory required");
  }
  return path;
}

function selected(file: string) {
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (!st) return false;
  if (!st.isFile() || st.uid !== process.getuid?.() || st.mode & 0o077 || st.nlink !== 1 || st.size !== 0)
    throw new Error("Invalid relay marker");
  return true;
}

export function relayChats(enrollment: Enrollment): Set<string> {
  const ids = new Set<string>();
  try {
    const dir = directory(enrollment);
    if (dir) for (const id of readdirSync(dir)) {
      if (uniqueId.test(id) && selected(join(dir, id))) ids.add(id);
      if (ids.size > 256) return new Set();
    }
    return ids;
  } catch {
    // A bad local marker must not interrupt ordinary user reports.
    return new Set();
  }
}

export function selectRelayChat(enrollment: Enrollment, id: string, include: boolean) {
  if (!uniqueId.test(id)) throw new Error("Expected a Codex thread UUID");
  const dir = directory(enrollment, include);
  if (!dir) return;
  const file = join(dir, id);
  const exists = selected(file);
  if (!include && exists) unlinkSync(file);
  if (include && !exists) {
    if (readdirSync(dir).filter(name => uniqueId.test(name)).length >= 256)
      throw new Error("Remove unused relay chats first");
    writeFileSync(file, "", { flag: "wx", mode: 0o600 });
  }
}
