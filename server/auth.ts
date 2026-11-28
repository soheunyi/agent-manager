// Access token for the local web UI. The UI can later send prompts to agents,
// so every request must carry this token even though the server binds to 127.0.0.1.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const TOKEN_FILE = path.join(os.homedir(), ".config", "agent-manager", "token");

export function loadOrCreateToken(file = TOKEN_FILE): string {
  try {
    const existing = fs.readFileSync(file, "utf8").trim();
    if (existing.length >= 32) return existing;
  } catch {
    // No token yet.
  }
  const token = crypto.randomBytes(32).toString("hex");
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, token + "\n", { mode: 0o600 });
  return token;
}

/** Constant-time compare, so response timing does not leak the token. */
export function tokenMatches(expected: string, given: string | null | undefined): boolean {
  if (!given) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Reads the token from "Authorization: Bearer <t>" or, for EventSource, the "token" query parameter. */
export function tokenFromRequest(authHeader: string | undefined, url: URL): string | null {
  if (authHeader?.startsWith("Bearer ")) return authHeader.slice("Bearer ".length).trim();
  return url.searchParams.get("token");
}
