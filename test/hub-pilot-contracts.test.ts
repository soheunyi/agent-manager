import { describe, expect, it } from "vitest";
import { contextDigest, textDigest } from "../server/hubPilotDigest.ts";
import { decodeMap, readRecord } from "../server/researchMap.ts";
import {
  acceptContext, admit, advanceTask, authorityFound, confirmContext, CONTEXT_FRESH_MS, contextFreshness, jobName, mayPilot, parseContextUpdate,
  parseHandback, parsePhoneRequest, parseTaskReceipt, REVOKED, sealSession, sessionBlock, type ContextHead, type ContextUpdate, type PilotPrincipal,
} from "../shared/hubPilot.ts";
import { handback, ids, laptop, prepared, request, revocation, session, snapshot, step, t0, texts, versionOf } from "./fixtures/hubPilotProject.ts";

const wire = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown;
function accepted(head: ContextHead | null, update: ContextUpdate, now = t0): ContextHead {
  const result = acceptContext(head, update, laptop, now);
  if (result.outcome !== "accepted") throw new Error(result.outcome);
  return result.head;
}

describe("the copy of a project", () => {
  const first = snapshot();
  const edited = snapshot(versionOf(first), { ...texts, "CURRENT.md": "# Tide pools\n\nEdited.\n" });

  it("uses files that Atlas itself can read", () => {
    expect(parseContextUpdate(wire(first))).toEqual(first);
    expect(decodeMap(Buffer.from(texts["map.md"]!)).notes).toHaveLength(1);
    expect(readRecord("2027-01-02_tide-pools-recounted.md", texts["2027-01-02_tide-pools-recounted.md"]!)).toMatchObject({ significance: "major", title: "Recount at low tide" });
  });

  it("has one identity for the same content, in any order", () => {
    expect(contextDigest({ ...first, files: [...first.files].reverse() })).toBe(first.digest);
    expect(edited.digest).not.toBe(first.digest);
    const bom = "\uFEFF# 기록\r\n";
    const read = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.from(bom));
    expect(textDigest(read)).toBe(textDigest(bom));
  });

  it("moves forward only from the version that the laptop saw", () => {
    const one = accepted(null, first);
    const two = accepted(one, edited);
    expect(two.version).toEqual(versionOf(edited));
    // A lost reply, then a late copy of the first update.
    expect(acceptContext(two, edited, laptop, t0 + 5)).toMatchObject({ outcome: "duplicate", head: { receivedAt: t0, confirmedAt: t0 + 5 } });
    expect(acceptContext(two, first, laptop, t0)).toEqual({ outcome: "stale", head: two });
    expect(acceptContext(null, edited, laptop, t0)).toEqual({ outcome: "stale", head: null });
    expect(acceptContext(two, snapshot(two.version), "other-mac", t0)).toEqual({ outcome: "wrong-source" });
  });

  it("does not bring back a revoked copy when an older update arrives late", () => {
    const gone = accepted(accepted(null, first), revocation(versionOf(first)));
    expect(contextFreshness(gone, t0)).toBe("revoked");
    expect(acceptContext(gone, edited, laptop, t0).outcome).toBe("stale");
    expect(sessionBlock(gone, request, null)).toBe("revoked");
    // The user turns it on again.
    expect(contextFreshness(accepted(gone, snapshot({ seq: 2, digest: REVOKED })), t0)).toBe("current");
  });

  it("is current only while the laptop confirms it", () => {
    const head = accepted(null, first);
    expect(contextFreshness(null, t0)).toBe("none");
    expect(contextFreshness(head, t0 + CONTEXT_FRESH_MS)).toBe("current");
    expect(contextFreshness(head, t0 + CONTEXT_FRESH_MS + 1)).toBe("last-known");
    expect(contextFreshness(head, t0 - 1)).toBe("last-known");
    expect(confirmContext(head, head.version, laptop, t0 + 9)).toEqual({ ...head, confirmedAt: t0 + 9 });
    expect(confirmContext(head, versionOf(edited), laptop, t0)).toBeNull();
    expect(confirmContext(head, head.version, "other-mac", t0)).toBeNull();
  });

  it.each([
    ["a path", { files: [{ ...first.files[0], name: "../2027-01-01_x.md" }] }],
    ["a History name with a folder", { files: [{ ...first.files[0], name: "2027-01-01_a/b.md" }] }],
    ["another file", { files: [{ ...first.files[2], name: ".env" }] }],
    ["the same file twice", { files: [first.files[0], first.files[0]] }],
    ["a skipped version", { seq: 3 }],
    ["an unknown field", { root: "/synthetic" }],
    ["another protocol", { protocol: "atlas-hub-pilot-v2" }],
  ])("refuses %s", (_what, change) => {
    expect(() => parseContextUpdate({ ...first, ...change })).toThrow(TypeError);
  });
});

describe("phone requests", () => {
  it("counts a retry once and refuses another text under the same ID", () => {
    const sent = parsePhoneRequest(wire(request));
    expect(admit(null, sent)).toBe("new");
    expect(admit(sent, parsePhoneRequest(wire(request)))).toBe("duplicate");
    expect(admit(sent, { ...sent, text: "Something else" })).toBe("conflict");
    expect(() => parsePhoneRequest({ ...request, phoneId: ids.phone })).toThrow(TypeError);
    expect(() => parsePhoneRequest({ ...request, text: " " })).toThrow(TypeError);
  });

  it("starts at most one open session, and only with a copy", () => {
    const head = accepted(null, snapshot());
    expect(sessionBlock(null, request, null)).toBe("no-context");
    expect(sessionBlock({ ...head, projectId: ids.otherProject }, request, null)).toBe("no-context");
    expect(sessionBlock(head, request, session)).toBe("session-open");
    expect(sessionBlock(head, request, { ...session, state: "sealed" })).toBeNull();
  });
});

it("keeps each credential inside its part", () => {
  const owner: PilotPrincipal = { kind: "owner", phoneId: ids.phone };
  const source: PilotPrincipal = { kind: "source", machine: laptop };
  const assistant: PilotPrincipal = { kind: "assistant", sessionId: ids.session, projectId: ids.project };
  expect(mayPilot(owner, "request:write", ids.project)).toBe(true);
  expect(mayPilot(owner, "context:write", ids.project)).toBe(false);
  expect(mayPilot(source, "context:write", ids.project)).toBe(true);
  expect(mayPilot(source, "conversation:read", ids.project)).toBe(false);
  expect(mayPilot(assistant, "task:write", ids.project)).toBe(true);
  expect(mayPilot(assistant, "context:read", ids.otherProject)).toBe(false);
  for (const action of ["context:write", "request:write", "handback:accept"] as const) expect(mayPilot(assistant, action, ids.project)).toBe(false);
});

describe("remote jobs", () => {
  const submitting = step(prepared, "submitting");
  const uncertain = step(submitting, "uncertain");

  it("records a job from start to end", () => {
    const submitted = step(submitting, "submitted", { jobId: "4242" });
    const finished = step(submitted, "finished", { outcome: "succeeded" });
    expect(advanceTask(session, null, prepared)).toBe("new");
    for (const [before, next] of [[prepared, submitting], [submitting, submitted], [submitted, finished]] as const) {
      expect(advanceTask(session, before, parseTaskReceipt(wire(next)))).toBe("new");
    }
    expect(advanceTask(session, submitted, submitted)).toBe("duplicate");
    expect(advanceTask(session, submitted, step(submitted, "finished", { outcome: "failed", jobId: "4243" }))).toBe("refused");
    expect(jobName(ids.task)).toBe(`atlas-${ids.task}`);
  });

  it("never submits a task again after a lost reply", () => {
    for (const before of [submitting, uncertain, step(uncertain, "not-submitted", { note: "No such job name" })]) {
      expect(advanceTask(session, before, step(before, "submitting"))).toBe("refused");
    }
    expect(advanceTask(session, uncertain, step(uncertain, "submitted", { jobId: "4242" }))).toBe("new");
    expect(() => parseTaskReceipt(step(uncertain, "not-submitted"))).toThrow(TypeError);
  });

  it("cannot change what was allowed, or act outside an open session", () => {
    const other = textDigest("another script");
    expect(advanceTask(session, prepared, step(prepared, "submitting", { script: { ...prepared.script, sha256: other } }))).toBe("refused");
    expect(() => parseTaskReceipt({ ...prepared, script: { ...prepared.script, sha256: other } })).toThrow("authority");
    expect(() => parseTaskReceipt({ ...prepared, host: "other-cluster" })).toThrow("authority");
    expect(advanceTask({ ...session, state: "sealed" }, prepared, submitting)).toBe("refused");
    expect(advanceTask({ ...session, sessionId: ids.phone }, prepared, submitting)).toBe("refused");
  });

  it("finds the basis of a job in the conversation or the copy, and never in Notes", () => {
    const copy = snapshot();
    const rule = (name: string) => ({ ...prepared, authority: { kind: "project-rule" as const, file: name, sha256: textDigest(texts[name]!) } });
    expect(authorityFound(prepared, copy, new Set([ids.request]))).toBe(true);
    expect(authorityFound(prepared, copy, new Set())).toBe(false);
    expect(authorityFound(rule("2027-01-02_tide-pools-recounted.md"), copy, new Set())).toBe(true);
    expect(authorityFound(rule("map.md"), copy, new Set())).toBe(false);
    expect(() => parseTaskReceipt(rule("map.md"))).toThrow(TypeError);
  });
});

describe("the handback", () => {
  const submitting = step(prepared, "submitting");
  const uncertain = step(submitting, "uncertain");

  it("waits until no submission is in progress, and never opens again", () => {
    expect(sealSession(session, [submitting])).toBeNull();
    const sealed = sealSession(session, [uncertain]);
    expect(sealed?.state).toBe("sealed");
    expect(sealSession(sealed!, [uncertain])).toBeNull();
    expect(() => parseHandback(handback([submitting]))).toThrow(TypeError);
  });

  it("reaches Main once, also when the reply is lost", () => {
    const sent = handback([uncertain]);
    const stored = parseHandback(wire(sent));
    expect(stored).toEqual(sent);
    expect(admit(stored, parseHandback(wire(sent)))).toBe("duplicate");
    expect(admit(stored, { ...sent, summary: "Changed" })).toBe("conflict");
  });

  it("holds only the tasks of its own session", () => {
    expect(() => parseHandback(handback([{ ...uncertain, sessionId: ids.phone }]))).toThrow(TypeError);
    expect(() => parseHandback({ ...handback([uncertain]), findings: [{ text: "x", taskId: ids.phone, evidence: [] }] })).toThrow(TypeError);
  });
});
