// Opens a file that a chat linked to, for the web page (POST /api/open-file).
//
// The link is written by an agent, and macOS `open` also starts apps and scripts. So a click may only show something:
// - The path goes to /usr/bin/open as one argument, never through a shell, and only after its links are resolved.
// - Known documents open in their app, and code in the text editor (`open -t`), so a script is never run.
// - Everything else, above all apps, installers, .command files and bundles, is only shown in Finder.
// The server listens on 127.0.0.1 alone and the phone has its own listener without this route, so files open only for
// the person at this computer.

import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import type http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { AgentView } from "../shared/types.ts";
import { RegistryError } from "./registry.ts";

const MAX_PATH = 4096;

const DOCUMENTS = new Set([
  "pdf", "txt", "md", "markdown", "rtf", "html", "htm", "csv", "tsv",
  "png", "jpg", "jpeg", "gif", "webp", "svg", "tif", "tiff", "bmp", "heic", "avif", "eps", "ps",
  "doc", "docx", "xls", "xlsx", "ppt", "pptx", "odt", "ods", "odp", "pages", "numbers", "key", "epub",
  "mp3", "m4a", "wav", "flac", "ogg", "mp4", "m4v", "mov", "webm",
]);
/** Some of these run when they are opened: Python Launcher takes .py, and a terminal takes .sh. */
const TEXT = new Set([
  "tex", "bib", "bbl", "sty", "cls", "bst", "rst", "org", "log", "out", "err", "diff", "patch",
  "json", "jsonl", "yaml", "yml", "toml", "ini", "cfg", "conf", "xml", "sql", "css", "scss",
  "py", "pyi", "ipynb", "r", "rmd", "qmd", "jl", "m", "lua", "rb", "pl", "php", "sh", "bash", "zsh", "sbatch", "slurm",
  "js", "mjs", "cjs", "jsx", "ts", "tsx", "c", "h", "cc", "cpp", "hpp", "cu", "f90", "go", "rs", "java", "kt", "swift", "scala",
]);

export type OpenFileResult = "opened" | "revealed" | "missing";
type Way = "open" | "text" | "reveal";

export interface OpenFileDeps {
  home: string;
  /** Runs macOS `open` with these arguments. */
  open: (args: string[]) => Promise<unknown>;
}

/** What a click may do with a real path. A folder with an extension can be an app or another bundle. */
export function wayToOpen(real: string, kind: "file" | "folder" | "bundle"): Way {
  const ext = path.extname(real).slice(1).toLowerCase();
  if (kind !== "file") return kind === "folder" && !ext ? "open" : "reveal";
  return DOCUMENTS.has(ext) ? "open" : TEXT.has(ext) ? "text" : "reveal";
}

/** The places a written path can mean. A relative one is looked up in the chat's project folders. */
export function candidatePaths(written: string, projects: readonly string[], home: string): string[] {
  if (written.length > MAX_PATH || /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(written) || !written.trim()) {
    throw new RegistryError(400, "that is not a file path");
  }
  if (written.startsWith("//") || /^[a-z][a-z0-9+.-]*:/i.test(written)) throw new RegistryError(400, "only files on this computer can be opened");
  if (written.startsWith("/")) return [path.normalize(written)];
  if (written.startsWith("~/")) return [path.join(home, written.slice(2))];
  if (written.startsWith("~")) throw new RegistryError(400, "that is not a file path");
  const roots = projects.filter((p) => path.isAbsolute(p));
  if (roots.length === 0) throw new RegistryError(409, "this path is relative, and the chat's folder is not known");
  return roots.map((root) => path.resolve(root, written));
}

/** Null when nothing is there. */
async function realOf(file: string): Promise<{ real: string; kind: "file" | "folder" | "bundle" } | null> {
  try {
    const real = await fs.realpath(file);
    const stat = await fs.stat(real);
    if (stat.isFile()) return { real, kind: "file" };
    if (!stat.isDirectory()) throw new RegistryError(400, "that is not a file or a folder");
    const bundle = await fs.stat(path.join(real, "Contents")).then(() => true, () => false);
    return { real, kind: bundle ? "bundle" : "folder" };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    if (code === "EACCES" || code === "EPERM") throw new RegistryError(403, "this computer does not let the Agent Manager read that file");
    throw err;
  }
}

export async function openFile(written: string, projects: readonly string[], deps: OpenFileDeps): Promise<{ result: OpenFileResult; path: string }> {
  const places = candidatePaths(written, projects, deps.home);
  for (const place of places) {
    const found = await realOf(place);
    if (!found) continue;
    const { real } = found;
    const way = wayToOpen(real, found.kind);
    if (way !== "reveal") {
      try {
        await deps.open(way === "text" ? ["-t", real] : [real]);
        return { result: "opened", path: real };
      } catch {
        // No app takes this kind of file. Finder still shows where it is.
      }
    }
    await deps.open(["-R", real]);
    return { result: "revealed", path: real };
  }
  return { result: "missing", path: places[0]! };
}

const run = promisify(execFile);
export const openInApp: OpenFileDeps["open"] = (args) => run("/usr/bin/open", args, { timeout: 15_000 });

export interface OpenFileRouteContext {
  agents: () => readonly Pick<AgentView, "id" | "key" | "projects">[];
  readJson: (req: http.IncomingMessage) => Promise<unknown>;
  sendJson: (res: http.ServerResponse, status: number, body: unknown) => void;
  platform?: string;
  deps?: OpenFileDeps;
}

/**
 * Handles `POST /api/open-file` with `{ path, agent? }`, where `agent` is the chat that wrote the link.
 * Returns true if the request matched (and a response was written). The caller checks the token first.
 */
export async function handleOpenFileRoute(
  ctx: OpenFileRouteContext,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  method: string,
): Promise<boolean> {
  if (url.pathname !== "/api/open-file") return false;
  try {
    if (method !== "POST") throw new RegistryError(405, "method not allowed");
    if (!req.headers["content-type"]?.startsWith("application/json")) throw new RegistryError(415, "content-type must be application/json");
    const body = (await ctx.readJson(req)) as { path?: unknown; agent?: unknown } | null;
    if (typeof body?.path !== "string") throw new RegistryError(400, "path must be a string");
    if ((ctx.platform ?? process.platform) !== "darwin") throw new RegistryError(501, "files can be opened only when the Agent Manager runs on a Mac");
    const agent = typeof body.agent === "string" ? ctx.agents().find((a) => a.id === body.agent) : undefined;
    if (agent?.key.startsWith("machine:")) throw new RegistryError(409, "this chat runs on another computer, and so its files are there");
    const deps = ctx.deps ?? { home: os.homedir(), open: openInApp };
    ctx.sendJson(res, 200, await openFile(body.path, agent?.projects ?? [], deps));
  } catch (err) {
    if (err instanceof RegistryError) ctx.sendJson(res, err.status, { error: err.message });
    else {
      console.error("open-file failed:", err);
      ctx.sendJson(res, 502, { error: "the file could not be opened" });
    }
  }
  return true;
}
