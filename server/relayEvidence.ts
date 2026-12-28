// File identity and run checks are separate from ownership and from interpreting a result.
// Only explicit checkpoint references are eligible. Never follow links inside notes.
import { createHash } from "node:crypto";

type ReadBlob = (path: string) => Buffer | undefined;
const digest = "[a-f0-9]{64}";
const decisionRef = new RegExp("^decision-v1 (" + digest + ") (.+)$");
const runRef = new RegExp("^run-v1 ([A-Za-z0-9][A-Za-z0-9._-]{0,127}) (" + digest + ") (.+)$");

function checkRun(text: string, expected: string) {
  // Deliberately narrow: do not infer a run from a filename, a substring or just the first row.
  const [header, ...rows] = text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
  if (!header || !rows.length || /["\r]/.test(header)) return "unsupported";
  const separator = header.includes("\t") ? "\t" : ",";
  const columns = header.split(separator);
  if (columns.length < 2 || !/^(run|run_id|version)$/.test(columns[0]!) ||
      columns.some((c, i) => !c.trim() || (i > 0 && /^(run|run_id|version)$/.test(c.trim())))) return "unsupported";
  for (const row of rows) {
    const cells = row.split(separator);
    if (/["\r]/.test(row) || cells.length !== columns.length || !cells.slice(1).some(c => c.trim())) return "unsupported";
    if (cells[0] !== expected) return "wrong-run";
  }
  return "matched";
}

function checkFile(read: ReadBlob, path: string, sha: string, run?: string) {
  if (path.length > 1024 || /[\\:\x00-\x1f\x7f]/.test(path) ||
      path.split("/").some(part => !part || part.startsWith(".") || part.trim() !== part)) return "unsafe-path";
  try {
    const bytes = read(path);
    if (!bytes) return "unavailable";
    if (createHash("sha256").update(bytes).digest("hex") !== sha) return "changed";
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (!text.trim() || text.includes("\0")) return "unsupported";
    return run ? checkRun(text, run) : "matched";
  } catch {
    return "unavailable";
  }
}

export function checkRelayEvidence(fields: Record<string, string>, read: ReadBlob) {
  const decision = decisionRef.exec(fields.decisions ?? "");
  const run = runRef.exec(fields.evidence ?? "");
  if (!decision || !run) return { status: "hold", reason: "incomplete-references" };
  if (decision[2] === run[3]) return { status: "hold", reason: "same-source" };
  const decisions = checkFile(read, decision[2]!, decision[1]!);
  const evidence = checkFile(read, run[3]!, run[2]!, run[1]!);
  return { status: decisions === "matched" && evidence === "matched" ? "matched" : "hold", decisions, evidence };
}
