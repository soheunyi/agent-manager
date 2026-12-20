import { agyId, agyProof } from "./agyIdea.ts";
import { claudeHost, claudeSession, claudeProofSource, bashReceipt } from "./claudeIdea.ts";
import { createHash, randomBytes } from "node:crypto";
import { latestCodexTurn } from "./codexDirect.ts";

// This module verifies one intent, not an account or a reusable authorization.
// No child command receives a task result or permission to act on another chat.
export interface IdeaBinding {
  threadId: string;
  agent: string;
  workstream: string;
  idea: string;
  generation: number;
}

export interface VerifiedIntent {
  binding: Readonly<IdeaBinding>;
  turnId: string;
  itemId: string;
  claudeId?: string;
  raw: string;
}

type Reader = (threadId: string, full: boolean) => Promise<unknown>;
type Lookup = (threadId: string) => IdeaBinding | null;
const record = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const nonempty = (x: unknown): x is string => typeof x === "string" && x.trim() !== "" && !x.includes("\0");
const stamp = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x >= 0;
const TTL = 15_000;

function same(a: IdeaBinding, b: IdeaBinding | null) {
  return b !== null && a.threadId === b.threadId && a.agent === b.agent && a.idea === b.idea &&
    a.workstream === b.workstream && a.generation === b.generation;
}

// Exact argv rendering observed on macOS Codex. Fail closed on other wrappers,
// output-only echoes, manually typed commands, pipelines or substitutions.
function expectedCommands(raw: string) {
  if (!raw || Buffer.byteLength(raw) > 16_384 || /['\x00-\x1f\x7f]/.test(raw) || !record(JSON.parse(raw)))
    throw new TypeError("Expected a single-line Idea request object");
  const cmd = "python3 -I -B ~/.agents/skills/agent-manager/idea_request.py '" + raw + "'";
  const forms = [JSON.stringify(cmd)];
  // Codex can switch from double to single quotes at a caret, then
  // double-quote the final apostrophe. Match only that exact rendering.
  const caret = cmd.indexOf("^");
  if (caret >= 0) forms.push(JSON.stringify(cmd.slice(0, caret)) +
    "'" + cmd.slice(caret, -1) + "'" + JSON.stringify("'"));
  return ["/bin/zsh", "/bin/bash"].flatMap(shell =>
    ["-lc", "-c"].flatMap(flags => forms.map(form => [shell, flags, form].join(" "))));
}

function completedItem(items: unknown[], commands: string[], marker: string, issued: number, now: number) {
  const matches = items.filter(item => record(item) && item.type === "commandExecution" &&
    typeof item.aggregatedOutput === "string" && item.aggregatedOutput.includes(marker));
  if (matches.length !== 1) return null;
  const item = matches[0];
  if (!record(item) || !nonempty(item.id) || item.source !== "unifiedExecStartup" ||
      item.status !== "completed" || item.exitCode !== 0 || typeof item.command !== "string" ||
      !commands.includes(item.command) || !stamp(item.startedAtMs) || !stamp(item.completedAtMs) ||
      item.startedAtMs > issued || issued - item.startedAtMs > TTL ||
      item.completedAtMs < issued || item.completedAtMs > now) return null;
  // Some CLI versions put system diagnostics before stdout. Accept one exact
  // terminal receipt line only. Never parse the contents of user messages.
  const lines = String(item.aggregatedOutput).replace(/\r\n/g, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  if (lines.at(-1) !== marker || lines.filter(l => l.includes("AM-IDEA-PROOF ")).length !== 1) return null;
  return item.id;
}

/** The host supplies a trusted, primary-account, local Idea lookup. The HTTP
 * caller can only suggest a thread to inspect. The helper must exit after it
 * prints the public one-use receipt: Codex lists command items only on exit.
 * Keep verify() in the server and return only marker to the helper. */
export async function prepareIdeaProof(threadId: string, raw: string, lookup: Lookup,
                                       read: Reader = latestCodexTurn, now: () => number = Date.now) {
  if (!nonempty(threadId)) throw new TypeError("Invalid thread");
  const commands = expectedCommands(raw);
  const found = lookup(threadId);
  if (!found || found.threadId !== threadId || ![found.agent, found.workstream, found.idea].every(nonempty) ||
      !stamp(found.generation) || !found.generation) throw new Error("Unverified Idea owner");
  const binding = Object.freeze({ ...found });
  const agy=agyId(threadId);
  const claude=claudeHost(threadId);
  const source=claude ? claudeProofSource(threadId) : null;
  if(claude && !source) throw Error("Unavailable Claude owner");
  const active = agy ? {id:agy,status:"inProgress"} : source ? {id:source.id,status:"inProgress"} : await read(threadId, false);
  if (!record(active) || active.status !== "inProgress" || !nonempty(active.id) ||
      !same(binding, lookup(threadId))) throw new Error("No current Idea turn");
  const turnId = active.id;
  const issued = now();
  if (!stamp(issued)) throw new Error("Invalid receipt clock");
  const marker = "AM-IDEA-PROOF " + randomBytes(16).toString("hex") + " " +
    createHash("sha256").update(raw).digest("hex");
  const hook=agy ? agyProof(threadId,raw,marker,issued) : null;
  let consumed = false;
  let last = issued;
  function valid() {
    if (consumed) return false;
    const time = now();
    if (!stamp(time) || time < last || time - issued > TTL || !same(binding, lookup(threadId))) {
      consumed = true;
      return false;
    }
    last = time;
    return true;
  }
  return {
    marker,
    acceptHook:(input:unknown)=>!!hook && valid() && hook.accept(input),
    // Polling an unfinished command does not consume its receipt. Success is
    // one-shot even if two observers resume on the same event loop tick.
    async verify(): Promise<VerifiedIntent | null> {
      if (!valid()) return null;
      if(hook){
        const receipt=hook.verify(last);
        if(!receipt || !valid()) return null;
        consumed=true;
        return Object.freeze({binding,...receipt,raw});
      }
      if(source){
        const latest=claudeSession(threadId);
        if(latest?.id!==source.id) { consumed=true; return null; }
        if(claudeProofSource(threadId)?.path!==source.path) return null;
        const cmds=[".claude",".agents"].map(dir=>"python3 -I -B ~/"+dir+"/skills/agent-manager/idea_request.py --claude '"+raw+"'");
        const receipt=bashReceipt(source.path,source.id,cmds,marker,issued,last);
        if(!receipt || !valid()) return null;
        consumed=true;
        return Object.freeze({binding,...receipt,raw,claudeId:source.id});
      }
      const turn = await read(threadId, true);
      if (!valid()) return null;
      if (!record(turn) || turn.id !== turnId ||
          (turn.status !== "inProgress" && turn.status !== "completed") || !Array.isArray(turn.items)) {
        consumed = true;
        return null;
      }
      const itemId = completedItem(turn.items, commands, marker, issued, last);
      if (!itemId) return null;
      consumed = true;
      return Object.freeze({ binding, turnId, itemId, raw });
    },
  };
}
