import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Registry } from "../server/registry.ts";
import type { AgentView, WorkstreamView } from "../shared/types.ts";

const workstreams = ["local", "remote"].map(id => ({
  id, name: id, mainId: id, threadIds: [],
})) as WorkstreamView[];
const agents = ["local", "remote", "worker"].map(id => ({
  id, key: "codex-app:" + id, title: id, source: "codex-app", kind: "codex",
  app: { id, model: null }, ideaId: id === "worker" ? "local" : null,
})) as AgentView[];
const scope = { workstreams, workstreamId: "local", scope: "ideas" as const };
let registry: Registry;
beforeEach(() => {
  registry = new Registry(":memory:");
});
afterEach(() => {
  registry.close();
});

function seed(id: string, bodies: string[], start = 0) {
  const path = `/synthetic/${id}.jsonl`;
  const now = 1_800_000_000_000;
  registry.transcripts.commitFileBatch(
    { path, provider: "codex", inode: "1", byte_offset: bodies.length, file_size: bodies.length,
      source_session_id: id, meta_json: "{}" },
    bodies.map((body, i) => ({
      sessionId: "codex:" + id, provider: "codex", sourceSessionId: id, messageUid: id + "-" + (start + i),
      role: "assistant", body, at: now - 1000 + start + i, sourcePath: path, sourceOffset: start + i,
    })), false, now);
}

describe("retained transcript result selection", () => {
  it.each([
    [20, "baseline", "baseline"],
    [40, "baseline", "baseline"],
    [40, "오류", "실험오류입니다"],
    [40, "baseline 오류", "baseline 오류입니다"],
    [40, "오류", "실험오류입니다".normalize("NFD")],
    [40, "오류".normalize("NFD"), "실험오류입니다"],
  ] as const)("filters before limit %i for %s in %s", (limit, query, body) => {
    seed("local", [body]);
    seed("remote", Array(2 * limit + 1).fill(body), 1);
    const result = registry.transcripts.searchMessages(query, agents, { ...scope, limit });
    expect(result.total).toBe(1);
    expect(result.hits).toMatchObject([{ sessionId: "codex:local", body, workstreamId: "local" }]);
    expect(registry.transcripts.searchMessages(query, agents, {
      ...scope, limit, sessionId: "codex:remote",
    }).hits).toEqual([]);
  });

  it("intersects Idea chat membership with the workstream and session, preserving distinct repeated turns", () => {
    seed("local", ["오류", "오류", "서버오류"]);
    seed("worker", Array(81).fill("오류"), 3);
    const find = registry.transcripts.searchMessages.bind(registry.transcripts, "오류", agents);
    const page = find({ ...scope, limit: 3 });
    expect(page.hits.map(h => h.seq)).toEqual([2, 1, 3]);
    expect(find({ ...scope, sessionId: "codex:worker" }).hits).toEqual([]);
    expect(find({ ...scope, scope: "all", sessionId: "codex:worker", limit: 2 }).hits).toHaveLength(2);
    expect(find({ scope: "ideas", workstreams, limit: 3 }).hits).toEqual(page.hits);
  });
});

it("gives each hit a window of real neighbors, and leaves read state alone", () => {
  const store = registry.transcripts;
  const rows = Array.from({ length: 90 }, (_, i) => i === 7 || i === 17 ? "baseline" : "context " + i);
  seed("local", rows.slice(0, 9));
  seed("remote", Array(50).fill("unrelated"));
  seed("local", rows.slice(9), 9);
  const before = store.getCursor("codex:local");
  const { hits } = store.searchMessages("baseline", agents, scope);
  for (const [i, start] of [[0, 12], [1, 2]] as const) {
    const page = store.getHistory("codex:local", { beforeSeq: hits[i]!.contextEndSeq! + 1, limit: 11 });
    expect(page.messages.map(m => m.body)).toEqual(rows.slice(start, start + 11));
    expect(page.messages[5]?.messageUid).toBe(hits[i]!.messageUid);
  }
  expect(store.getCursor("codex:local")).toEqual(before);
});

it.each(["NFC", "NFD"])("shows the actual separated Korean terms in a long %s substring match", (form) => {
  const phrase = "서버오류 then some words 실험실패".normalize(form);
  seed("local", ["prefix ".repeat(60) + phrase + " more".repeat(60)]);
  const query = "오류 실패".normalize(form === "NFC" ? "NFD" : "NFC");
  const result = registry.transcripts.searchMessages(query, agents, scope);
  expect(result.hits[0]?.snippet).toContain(phrase);
});
