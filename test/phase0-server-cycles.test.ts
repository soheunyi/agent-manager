import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { RegistryError as ReexportedRegistryError } from "../server/registry.ts";
import { RegistryError } from "../server/registryError.ts";
import { relayChatPane as reexportedRelayChatPane } from "../server/hubRelayChats.ts";
import { relayChatPane } from "../server/relayChatTypes.ts";

const SERVER_DIR = path.resolve(new URL("../server", import.meta.url).pathname);

function walkTs(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTs(full));
    else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) out.push(full);
  }
  return out;
}

const VALUE_IMPORT_RE = /^\s*(?:import|export)\s+(?!type\b)(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/gm;

function findValueImportCycles(rootDir: string): string[][] {
  const files = new Set(walkTs(rootDir));
  const edges = new Map<string, string[]>();
  for (const file of files) {
    const src = fs.readFileSync(file, "utf8");
    const targets: string[] = [];
    for (const match of src.matchAll(VALUE_IMPORT_RE)) {
      const spec = match[1];
      if (!spec || !spec.startsWith(".")) continue;
      const resolved = path.resolve(path.dirname(file), spec);
      if (files.has(resolved) && resolved !== file) targets.push(resolved);
    }
    edges.set(file, targets);
  }

  let index = 0;
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const cycles: string[][] = [];

  function strongConnect(v: string): void {
    indices.set(v, index);
    lowlink.set(v, index);
    index++;
    stack.push(v);
    onStack.add(v);
    for (const w of edges.get(v) ?? []) {
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!));
      }
    }
    if (lowlink.get(v) === indices.get(v)) {
      const comp: string[] = [];
      for (;;) {
        const w = stack.pop()!;
        onStack.delete(w);
        comp.push(path.relative(rootDir, w));
        if (w === v) break;
      }
      if (comp.length > 1) cycles.push(comp.sort());
    }
  }

  for (const file of [...files].sort()) {
    if (!indices.has(file)) strongConnect(file);
  }
  return cycles;
}

describe("Phase 0 server dependency hygiene", () => {
  it("keeps RegistryError identity identical across registry.ts and registryError.ts", () => {
    expect(ReexportedRegistryError).toBe(RegistryError);
    const err = new RegistryError(409, "conflict");
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(ReexportedRegistryError);
    expect(err.status).toBe(409);
    expect(err.message).toBe("conflict");
  });

  it("keeps relayChatPane identical across hubRelayChats.ts and relayChatTypes.ts", () => {
    expect(reexportedRelayChatPane).toBe(relayChatPane);
    expect(relayChatPane.test("codex-app:thread_123")).toBe(true);
    expect(relayChatPane.test("claude-app:local_abc-1")).toBe(true);
    expect(relayChatPane.test("herdr:w1:p1")).toBe(false);
  });

  it("has zero runtime value-import cycles across server/", () => {
    expect(findValueImportCycles(SERVER_DIR)).toEqual([]);
  });

  it("does not keep dead mirror/adoptTokens wiring in server/main.ts", () => {
    const main = fs.readFileSync(path.join(SERVER_DIR, "main.ts"), "utf8");
    expect(main).not.toContain("./mirror.ts");
    expect(main).not.toContain("function adoptTokens(");
    expect(main).not.toContain("function mirrorToHerdr(");
    expect(main).not.toContain("writtenTokens");
  });
});
