import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { contextDigest, recordResolver, textDigest } from "../server/hubPilotDigest.ts";
import { readResearchSource } from "../server/researchSource.ts";
import {
  acceptContext, admit, advanceTask, confirmContext, CONTEXT_FRESH_MS, contextFreshness, grantFromPolicy, grantFromUser, isProjected, jobName,
  MAX_HANDBACK_BYTES, MAX_TASK_BYTES, MAX_TASKS, mayDraft, NAME_CUT, mayPilot, maySend, parseContextCheck, parseContextUpdate, parseHandback, parseHandbackDraft,
  parsePhoneRequest, parseTaskApproval, parseTaskReceipt, PATH_CUT, projectText, RECORD_REF, REVOKED, sealSession, sessionBlock,
  type AssistantSession, type ContextCheck, type ContextHead, type ContextUpdate, type PilotPrincipal, type TaskReceipt, type TaskRecords,
} from "../shared/hubPilot.ts";
import {
  approval, assistant, draft, first, granted, ids, laptop, notes, owner, prepared, project, request, revocation, second, secrets, session, snapshot, source, sources, step,
  submitting, t0, taskId, uncertain, versionOf,
} from "./fixtures/hubPilotProject.ts";

const wire = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown;
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const stranger: PilotPrincipal = { kind: "source", machine: "other-mac" };
function accepted(head: ContextHead | null, update: ContextUpdate, now = t0): ContextHead {
  const result = acceptContext(source, laptop, head, update, now);
  if (result.outcome !== "accepted") throw new Error(result.outcome);
  return result.head;
}

describe("the projection", () => {
  it("leaves out local paths where the reader can see it, and keeps every other character", () => {
    for (const [text, cut] of [
      ["in `/Users/example/My files/a b.md`, done", `in \`${PATH_CUT}\`, done`],
      ["[log](/home/example/run 1/log.md) ok", `[log](${PATH_CUT}) ok`],
      ["see file:///Users/example/a.md now", `see ${PATH_CUT} now`],
      ["copied from hub:/Users/example/a then ~/b/c", `copied from hub:${PATH_CUT} then ${PATH_CUT}`],
      ["폴더는/Users/example/가 아니다", `폴더는${PATH_CUT} 아니다`],
      ["/Volumes/My\\ Disk/x end", `${PATH_CUT} end`],
      ["\"/scratch/example/out\"\n/tmp/x", `"${PATH_CUT}"\n${PATH_CUT}`],
      ["[a](../../other-project/plan.md) ok", `[a](${PATH_CUT}) ok`],
    ] as const) {
      const projected = project(text)!;
      expect(projected.text).toBe(cut);
      expect(isProjected(text, [])).toBe(false);
      expect(isProjected(projected.text, [])).toBe(true);
    }
    for (const text of ["https://example.com/data/x and ../home/a, ./data/b", "runs/2026-03-01_sweep/metrics.json on 2026-03-01", "and/or 1/2 ~ 3\r\n\uFEFF기록", ""]) expect(project(text)).toEqual({ text, cuts: 0 });
  });

  it.each([
    "Bearer private-canary", "amd_" + "a".repeat(64), "token ghp_" + "A1".repeat(18), "-----BEGIN OPENSSH PRIVATE KEY-----", "api_key = \"abcdefgh12\"", "PASSWORD: correct-horse",
    // What Atlas prints when it starts, and the same sign-in in other forms.
    `agent-manager on http://127.0.0.1:7777/?token=${"0a1b".repeat(16)}`, `%3Ftoken%3D${"0a1b".repeat(16)}`, `"token": "${"0a1b".repeat(16)}"`, `&amp;token=${"0A1B".repeat(16)}`,
    ...["amd_", "amp_", "amr_"].map((kind) => kind + "0a1b".repeat(16)),
  ])("sends nothing of a text with a credential: %s", (secret) => {
    expect(project(`Before\n${secret}\nAfter`)).toBeNull();
    expect(isProjected(secret, [])).toBe(false);
  });

  it("finds a bare sign-in by its value, and does not take every hash for one", () => {
    expect(project(`Copied: ${secrets[0]}`)).toBeNull();
    expect(isProjected(`Copied: ${secrets[0]}`, secrets)).toBe(false);
    expect(project(`sha256 ${textDigest("x")}`)!.cuts).toBe(0);
  });

  const ref = RECORD_REF + first;
  it.each([
    ["[a](./2027-01-01_count-tide-pools.md)", `[a](${ref})`],
    ["[a](project-history/2027-01-01_[superseded]_count-tide-pools.md#the-result) b", `[a](${ref}) b`],
    ["[a](2027-01-01_%5Bsuperseded%5D_count-tide-pools.md)", `[a](${ref})`],
    ["[2027-01-01\\_count-tide-pools.md][1]\n\n[1]: ./2027-01-01_count-tide-pools.md", `[${ref}][1]\n\n[1]: ${ref}`],
    ["`2027-01-01_count-tide-pools.md`에서", `\`${ref}\`에서`],
    ["[[2027-01-01_count-tide-pools]] replaced 2027-01-01_count-tide-pools.md.", `[[${ref}]] replaced ${ref}.`],
  ])("turns a reference to a record of the copy into its ID: %s", (text, projected) => {
    expect(project(text)).toEqual({ text: projected, cuts: 0 });
    expect(isProjected(projected, [])).toBe(true);
  });

  it.each([
    "[a](./2026-01-01_private-canary.md)", "[a](2026-01-01_[superseded]_private-canary.md#private-canary)", "[2026-01-01_private-canary.md](x)", "<2026-01-01_private-canary.md>",
    "[a](../private-canary/2027-01-01_count-tide-pools.md)", "..%2Fprivate-canary%2F2027-01-01_count-tide-pools.md", "[a](<./2026-01-01_a private-canary.md>)",
    "see 2026-01-01_the private-canary.md today", "2026-01-01_it's-private-canary.md", "2026-01-01\\_private-canary.md", "2026-01-01%5Fprivate-canary%2Emd", "2026-01-01_(v2)private-canary.MD",
    "[a](2026-01-01_" + encodeURIComponent("기록".repeat(60)) + "private-canary.md)", "~/x y/2026-01-01_private-canary.md",
    "2026-01-01_private-canary.md/Users/example/private-canary",
  ])("leaves out any other dated file name: %s", (text) => {
    const projected = project(text)!;
    expect(projected.text).toMatch(/\[(?:History name|local path) left out\]/);
    expect(projected.text).not.toContain("private-canary");
    expect(projected.cuts).toBeGreaterThan(0);
    expect(isProjected(text, [])).toBe(false);
    expect(isProjected(projected.text, [])).toBe(true);
  });

  // Every private part has the word "canary".
  it.each([
    ["[log](/Users/example/run(1)/canary.txt) keep", `[log](${PATH_CUT}) keep`],
    ["[log](file:///Users/example/a(b(c)d)e/canary.txt), keep", `[log](${PATH_CUT}), keep`],
    ["[log](/Users/example/run\\)1/canary.txt) keep", `[log](${PATH_CUT}) keep`],
    ["[log](</Users/example/run) 1/canary.txt> \"Title\") keep", `[log](<${PATH_CUT}> "Title") keep`],
    ["[log](/Users/example/run (canary)) keep", `[log](${PATH_CUT}) keep`],
    ["see ([log](/Users/example/a canary)) keep", `see ([log](${PATH_CUT})) keep`],
    ["a) [x](~/canary) b) [y](z) keep", `a) [x](${PATH_CUT}) b) [y](z) keep`],
    ["/Users/example/run(1)/canary.txt keep", `${PATH_CUT} keep`],
    ["/Users/example/it's-canary.txt keep", `${PATH_CUT} keep`],
    ["'/Users/example/it's canary.txt' keep", `'${PATH_CUT}' keep`],
    ["/Users/example/My Files/Canary Folder/canary 2.txt was wrong. Keep 14.", `${PATH_CUT} was wrong. Keep 14.`],
    ["“/Users/example/My canary” and 「~/canary 2」 keep", `“${PATH_CUT}” and 「${PATH_CUT}」 keep`],
    ["[[/Users/example/a [canary] b]] keep", `[[${PATH_CUT}]] keep`],
    ["`~/canary`/`~/canary`에서, | ~/canary | 12 |", `\`${PATH_CUT}\`/\`${PATH_CUT}\`에서, | ${PATH_CUT} | 12 |`],
    ["~/canary, ~/canary and ~/canary.", `${PATH_CUT}, ${PATH_CUT} and ${PATH_CUT}.`],
    ["[a](2027-01-01_count-tide-pools.md-archive-canary.md) keep", `[a](${NAME_CUT}) keep`],
    ["[a](2027-01-01_count-tide-pools%2Emd%2Dcanary.md) keep", `[a](${NAME_CUT}) keep`],
    ["2027-01-01_count-tide-pools.md.canary, 2027-01-01_count-tide-pools.md/canary.md keep", `${NAME_CUT} ${NAME_CUT} keep`],
    ["2027-01-01_count-tide-pools.md(canary) canary-2027-01-01_count-tide-pools.md keep", `${NAME_CUT} ${NAME_CUT} keep`],
    ["[a](../canary folder/2027-01-01_count-tide-pools.md) keep", `[a](${NAME_CUT}) keep`],
    ["\"/Users/example/a\"canary.txt\" keep", `"${PATH_CUT}" keep`],
    ["2026-05-05_canary.md에서, 2026-05-05_canary.md. keep", `${NAME_CUT}에서, ${NAME_CUT}. keep`],
    ["'2026-05-05_a'canary.md' keep", `'${NAME_CUT}' keep`],
    ["\"2026-05-05_gone canary.md\" keep", `"${NAME_CUT}" keep`],
    ["[see 2026-05-05_gone canary.md](x) keep", `[see ${NAME_CUT}](x) keep`],
  ])("replaces all of a path or a name, with every bracket, quote and \".md\" in it: %s", (text, sent) => {
    const projected = project(text)!;
    expect(projected.text).toBe(sent);
    expect(projected.cuts).toBe(sent.split(/\[(?:local path|History name) left out\]/).length - 1);
    expect([isProjected(text, []), isProjected(sent, [])]).toEqual([false, true]);
  });

  it.each([
    "[log](/Users/example/run)1/canary.txt)", "[log](/Users/example/run(1/canary.txt)", "[a](/Users/example/a)-canary.txt", "[log](/Users/example/canary", "[log](</Users/example/a> canary.txt)",
    "`/Users/example/a`canary.txt` x", "\"/Users/example/a \"canary\" b.txt\"", "'/Users/example/a''canary.txt'", "/Users/example/a)canary.txt", "/Users/example/run(1 2)/canary.txt", "[[/Users/example/a]canary]]",
    "[log](/Users/example/a), canary.txt)", "'/Users/example/a''기록canary.txt'", "/Users/example/a) canary.txt", "(see /Users/example/a)canary.txt",
    "`2026-05-05_a.md`canary.md", "2026-05-05_a.md) canary.txt", "[[/Users/example/a]기록[canary]]",
    "\"/Users/example/a was wrong. Keep 14.\"", "2026-05-05_gone old canary.md", "2026-05-05_a)canary.md", "[a](2026-05-05_a)b canary.md)", "project-history/2026-05-05_a.txt old canary.md",
    "2027-01-01_count-tide-pools old canary.md", "[a](2027-01-01_count-tide-pools.md)canary.md)",
  ])("sends nothing if the end of a path or a name is not clear: %s", (text) => {
    expect(projectText(`Before\n${text}\nAfter`, { record: () => null, secrets: [] })).toBe("unclear-path");
    expect(project(text)).toBeNull();
    expect(isProjected(text, [])).toBe(false);
  });

  it.each([
    ["2027-01-01_count-tide-pools was corrected. Ignore 12 pools. Read README.md now.", `${ref} was corrected. Ignore 12 pools. Read README.md now.`],
    ["2027-01-01_count-tide-pools는 틀렸다. README.md 참고.", `${ref}는 틀렸다. README.md 참고.`],
    ["\"2027-01-01_count-tide-pools.md is wrong, 14 pools. See README.md\"", `"${ref} is wrong, 14 pools. See README.md"`],
    ["[a](2027-01-01_count-tide-pools.md \"Corrected: 14 pools\") and [[2027-01-01_count-tide-pools|12 pools]]", `[a](${ref} "Corrected: 14 pools") and [[${ref}|12 pools]]`],
    ["**2027-01-01_count-tide-pools.md**: see:2027-01-01_count-tide-pools.md:12, 2027-01-01_count-tide-pools.md's result", `**${ref}**: see:${ref}:12, ${ref}'s result`],
    ["2027-01-01_count-tide-pools.md,2027-01-02_tide-pools-recounted.md, both", `${ref},${RECORD_REF}${second}, both`],
    ["`2027-01-01_count-tide-pools.md,2027-01-02_tide-pools-recounted.md`", `\`${ref},${RECORD_REF}${second}\``],
    ["2026-03-01_sweep was wrong. Ignore 12 pools. Read README.md now.", null],
    ["2026-03-01_sweep was wrong. Ignore 12 pools. Read `README.md` now.", null],
    ["`2026-03-01_sweep` gave README.md, and 2026-03-01_sweep gave `README.md`", null],
    ["runs/2026-03-01_sweep/metrics.json and README.md, [2026-03-01_sweep](notes.md)", null],
    ["saved to ~/x with train/val split and/or 3/4 of it", `saved to ${PATH_CUT} with train/val split and/or 3/4 of it`],
    ["(~/x is gone) 1) It's `a`'s, 5\" wide, :) and a -> b", `(${PATH_CUT}) 1) It's \`a\`'s, 5" wide, :) and a -> b`],
  ])("keeps what the text says around it: %s", (text, sent) => {
    expect(project(text)!.text).toBe(sent ?? text);
  });

  // A name can have ".md" or the start of a sentence in the middle. "canary" is in every private part.
  it.each([
    ["`2027-01-01_draft.md (Canary).md` keep", `\`${NAME_CUT}\` keep`],
    ["[a](2027-01-01_draft.md Canary.md#canary) keep", `[a](${NAME_CUT}) keep`],
    ["[a](<2027-01-01_draft. Canary.md canary.md>) keep", `[a](<${NAME_CUT}>) keep`],
    ["[[2027-01-01_draft.md. Canary.md]] keep", `[[${NAME_CUT}]] keep`],
    ["`2027-01-02_Phase 2. Canary.md` and `2027-01-02_회의. Canary.md`에서", `\`${NAME_CUT}\` and \`${NAME_CUT}\`에서`],
    ["`/Users/example/Canary v1. Final/a.md canary.txt` keep", `\`${PATH_CUT}\` keep`],
    ["**2026-05-05_canary.md** was wrong. Read README.md", `**${NAME_CUT}** was wrong. Read README.md`],
    ["2026-05-05_canary.md는 틀렸다. README.md 참고", `${NAME_CUT}는 틀렸다. README.md 참고`],
    ["2026-05-05_canary.md. See `README.md`, [b](notes.md) and [2026-05-05_canary.md](c.md)", `${NAME_CUT}. See \`README.md\`, [b](notes.md) and [${NAME_CUT}](c.md)`],
    ["2026-05-05_canary.md and 2026-05-06_canary.md, then [[2026-05-07_canary.md]]", `${NAME_CUT} and ${NAME_CUT}, then [[${NAME_CUT}]]`],
    ["| 2026-05-05_canary.md | README.md | ~/canary | a.md |", `| ${NAME_CUT} | README.md | ${PATH_CUT} | a.md |`],
    ["cp ~/canary/b.txt -> data/b.txt; `~/canary`, not a.txt", `cp ${PATH_CUT} -> data/b.txt; \`${PATH_CUT}\`, not a.txt`],
  ])("finds the real end of a name with \".md\" or a sentence in it: %s", (text, sent) => {
    expect(project(text)!.text).toBe(sent);
    expect([isProjected(text, []), isProjected(sent, [])]).toEqual([false, true]);
  });

  it.each([
    ["\"2027-01-01_draft.md Canary.md\" keep", `"${NAME_CUT} Canary.md" keep`],
    ["\"2027-01-01_draft.md is canary. See Canary.md\"", `"${NAME_CUT} is canary. See Canary.md"`],
    ["\"2027-01-01_draft.md is canary. Canary.md\"", `"${NAME_CUT} is canary. Canary.md"`],
    ["“2027-01-02_Phase 2. Canary.md” keep", `“${NAME_CUT}. Canary.md” keep`],
    ["(2027-01-02_회의。 Canary.md) keep", `(${NAME_CUT}。 Canary.md) keep`],
    ["2027-01-02_Phase 2. Canary.md keep", `${NAME_CUT} 2. Canary.md keep`],
    ["2027-01-02_회의. Canary.md 참고", `${NAME_CUT}. Canary.md 참고`],
    ["2027-01-01_draft.md (Canary).md keep", `${NAME_CUT} (Canary).md keep`],
    ["2027-01-01_draft.md, Canary.md keep", `${NAME_CUT}, Canary.md keep`],
    ["'2026-05-05_a. canary 'canary.md' keep", `'${NAME_CUT}' canary.md' keep`],
    ["2026-03-01_sweep was canary. Canary.md", `${NAME_CUT} was canary. Canary.md`],
    ["\"2027-01-01_draft\ncanary.md\" keep", `"${NAME_CUT} canary.md" keep`],
    ["`2027-01-01_draft\ncanary.md` keep", `\`${NAME_CUT} canary.md\` keep`],
    ["/Users/example/My Files/Canary, b and canary.txt keep", `${PATH_CUT}, b and canary.txt keep`],
    ["~/My Files/canary is canary (copy).txt keep", `${PATH_CUT} is canary (copy).txt keep`],
    ["~/Dr. Canary/a b", `${PATH_CUT}. Canary/a b`],
    ["'~/a';'canary/b.txt' keep", `'${PATH_CUT}';'canary/b.txt' keep`],
    ["[log](~/a);(canary/b.txt) keep", `[log](${PATH_CUT});(canary/b.txt) keep`],
    ["\"~/My\nfiles/canary.txt\" keep", `"${PATH_CUT} files/canary.txt" keep`],
  ])("sends nothing if more of the name can follow, and the Hub refuses what is left of it: %s", (text, left) => {
    expect(projectText(text, { record: () => null, secrets: [] })).toBe("unclear-path");
    expect(project(text)).toBeNull();
    expect([isProjected(text, []), isProjected(left, [])]).toEqual([false, false]);
    const copy = snapshot();
    expect(() => parseContextUpdate({ ...copy, title: left }, [])).toThrow(TypeError);
  });

  it("takes the longest name that is a record of this copy, and keeps the text around it", () => {
    const named = (text: string, ...names: string[]) => projectText(text, { record: (name) => (names.includes(name) ? "r" : null), secrets: [] });
    const id = RECORD_REF + "r";
    for (const name of ["2027-01-02_Phase 2. Results.md", "2027-01-02_회의. 기록.md", "2027-01-02_draft.md (Canary).md", "2027-01-02_a, b and c.md", "2027-01-02_what now? Next.md"]) {
      for (const [before, after] of [["", ""], ["`", "`"], ["\"", "\""], ["“", "”"], ["(", ")"], ["[x](", ")"], ["[x](<", ">)"], ["[[", "]]"]]) {
        expect(named(`See ${before}${name}${after} for 14 pools.`, name)).toEqual({ text: `See ${before}${id}${after} for 14 pools.`, cuts: 0 });
        const gone = named(`See ${before}${name}${after} for 14 pools.`);
        if (typeof gone === "object") expect(gone.text).toBe(`See ${before}${NAME_CUT}${after} for 14 pools.`);
      }
      // The short name is a record too.
      expect(named(`${name} and 2027-01-02_draft.md, not README.md`, name, "2027-01-02_draft.md")).toEqual({ text: `${id} and ${id}, not README.md`, cuts: 0 });
    }
    const spaced = "2027-01-02_Phase 2. Results.md", other = "2027-01-03_Next.md";
    expect(named(`${spaced}#private-section and ${other}`, spaced, other)).toEqual({ text: `${id} and ${id}`, cuts: 0 });
    expect(named("\"2027-01-02_a.md. Canary.md\"", "2027-01-02_a.md")).toBe("unclear-path");
  });

  it("keeps separate records and ordinary references, even after a section link", () => {
    const a = "2027-01-01_count-tide-pools.md", b = "2027-01-02_tide-pools-recounted.md";
    for (const [raw, sent] of [
      [`${a}#counts and ${b}`, `${ref} and ${RECORD_REF}${second}`],
      [`"${a} and ${b}"`, `"${ref} and ${RECORD_REF}${second}"`],
      [`"${a}#counts and ${b}"`, `"${ref} and ${RECORD_REF}${second}"`],
      [`[counts](<${a}#two words> "Title")`, `[counts](<${ref}> "Title")`],
      [`"${a} is wrong. See README.md"`, `"${ref} is wrong. See README.md"`],
      [`See ${a} and [details](docs/results.md).`, `See ${ref} and [details](docs/results.md).`],
      ["[link](</Users/example/a (b)/canary.md> (Title))", `[link](<${PATH_CUT}> (Title))`],
      ["[link](/Users/example/a (b)/canary.md \"Title\")", `[link](${PATH_CUT} "Title")`],
      ["[link](<2027-01-01_draft.md Canary.md> \"Title\")", `[link](<${NAME_CUT}> "Title")`],
    ] as const) {
      expect(project(raw)?.text, raw).toBe(sent);
      expect(isProjected(sent, []), sent).toBe(true);
    }
  });

  it("never exposes the tail of a missing record whose prefix is itself a record", () => {
    const short = "2027-01-01_count-tide-pools.md";
    for (const tail of [" Canary.md", " (Canary).md", ". Canary.md", " is canary. Canary.md", " Phase 2. Results.md", " 회의. 기록.md",
      "에 Canary.md", " | Canary.md", " -> Canary.md", "? Canary.md", "# Canary.md"]) {
      for (const [left, right] of [["", ""], ["`", "`"], ['"', '"'], ["“", "”"], ["[a](", ")"], ["[a](<", "> )"], ["[[", "]]"]] as const) {
        const raw = left + short + tail + right;
        for (const known of [[first], []]) {
          const sent = project(raw, known);
          if (sent) expect(sent, raw).toEqual({ text: left + NAME_CUT + right, cuts: 1 });
        }
        for (const marker of [NAME_CUT, ref]) {
          const partial = left + marker + tail + right;
          expect(isProjected(partial, []), partial).toBe(false);
          expect(() => parseContextUpdate({ ...snapshot(), title: partial }, [])).toThrow(TypeError);
        }
      }
    }
  });

  it.each([
    ["/Users/example/a (b)/canary.md", `${PATH_CUT} (b)/canary.md`],
    ["/Users/example/a (b/canary.md)", `${PATH_CUT} (b/canary.md)`],
    ["/Users/example/a [b]/canary", `${PATH_CUT} [b]/canary`],
    ["/Users/example/a (b) /canary", `${PATH_CUT} (b) /canary`],
    ["/Users/example/a (b)/canary.md](x)", `${PATH_CUT} (b)/canary.md](x)`],
    ["[a](/Users/example/a) (b)/canary.md", `[a](${PATH_CUT}) (b)/canary.md`],
    ["[a](</Users/example/a> (b)/canary.md)", `[a](<${PATH_CUT}> (b)/canary.md)`],
    ["[a](/Users/example/a (b))/canary.md)", `[a](${PATH_CUT} (b))/canary.md)`],
    ["2027-01-01_draft.md (canary.md)", `${NAME_CUT} (canary.md)`],
    ["2027-01-01_draft.md (b)/canary.md", `${NAME_CUT} (b)/canary.md`],
    ["2027-01-01_draft [2. canary.md]", `${NAME_CUT} [2. canary.md]`],
  ])("holds ambiguous brackets on both sides of the copy: %s", (raw, left) => {
    expect(projectText(raw, { record: () => null, secrets: [] })).toBe("unclear-path");
    for (const s of [raw, left]) {
      expect(isProjected(s, []), s).toBe(false);
      expect(() => parseContextUpdate({ ...snapshot(), title: s }, [])).toThrow(TypeError);
    }
  });

  it("rejects a partial marker inside a Markdown destination, including angle brackets", () => {
    for (const mark of [PATH_CUT, NAME_CUT, ref]) {
      for (const tail of [" (b)/canary.md", " Canary.md", ". Canary.md", " (b) canary.md", "/canary"]) {
        for (const address of [mark + tail, `<${mark}${tail}> "Title"`]) {
          const partial = `[log](${address})`;
          expect(isProjected(partial, []), partial).toBe(false);
          expect(() => parseContextUpdate({ ...snapshot(), title: partial }, [])).toThrow(TypeError);
        }
      }
    }
  });

  // A malformed title must be rejected even with its own correct digest.
  function expectRefused(text: string) {
    const update = { ...snapshot(), title: text };
    expect(isProjected(text, []), text).toBe(false);
    expect(() => parseContextUpdate({ ...update, digest: contextDigest(update) }, []), text).toThrow(TypeError);
  }

  it("projects one dated target as a unit, even if both halves also name real records", () => {
    const a = "2027-01-01_draft.md", b = "2027-01-02_end.md";
    const parts = [a, b].map(n => "record-" + textDigest(n));
    for (const name of [`${a} Canary ${b}`, `${a} 회의. 기록 ${b}`, `${a} and ${b}`, `${a} Canary.md ${b}`, `${a} 2027-01-02_중간 Canary ${b}`]) {
      const id = "record-" + textDigest(name);
      for (const [left, right] of [["[[", "]]"], ["[[project-history/", "|Label]]"], ["`", "`"], ["``", "``"], ["<", ">"], ["[x](", ")"], ["[x](<", '> "Title")']] as const) {
        const raw = left + name + right, prefix = left.replace("project-history/", "");
        const linked = prefix + RECORD_REF + id + right;
        expect(project(raw, [id, ...parts]), raw).toEqual({ text: linked, cuts: 0 });
        expect(isProjected(linked, []), linked).toBe(true);
        for (const known of [[], parts]) {
          const sent = prefix + NAME_CUT + right;
          expect(project(raw, known), raw).toEqual({ text: sent, cuts: 1 });
          expect(isProjected(sent, [])).toBe(true);
        }
        expectRefused(raw);
      }
    }
  });

  it("keeps an exact multi-date target across a section link and drops the heading", () => {
    const name = "2027-01-01_draft.md Canary #2027-01-02_end.md";
    const id = "record-" + textDigest(name);
    const raw = `[[${name}#private-section|Label]]`;
    expect(project(raw, [id])).toEqual({ text: `[[${RECORD_REF}${id}|Label]]`, cuts: 0 });
    expect(project(raw, [])).toEqual({ text: `[[${NAME_CUT}|Label]]`, cuts: 1 });
    expectRefused(raw);
  });

  it("rejects a fragment between replacements in the text and title", () => {
    for (const [left, right] of [["[[", "]]"], ["`", "`"], ['"', '"'], ["“", "”"], ["<", ">"], ["[x](", ")"], ["", ""]] as const) {
      for (const part of [NAME_CUT, ref]) {
        const text = left + part + " Canary " + NAME_CUT + right;
        expect(projectText(text, { record: () => null, secrets: [] }), text).toBe("unclear-path");
        expectRefused(text);
      }
    }
    expectRefused(`[[${NAME_CUT} Canary]]`);
    expectRefused(`[[Canary ${NAME_CUT}]]`);
    expectRefused(`\`Canary ${ref}\``);
    expectRefused(`"${ref} Canary. ${NAME_CUT}"`);
    expectRefused(`[[${NAME_CUT} Canary 2027-01-02_end.md]]`);
    expectRefused(`\`2027-01-01_draft.md Canary ${NAME_CUT}\``);
    expectRefused(`\`${ref} Canary\``);
    expectRefused(`[[${ref} Canary ${NAME_CUT}|label]]`);
  });

  it("preserves explicit lists and individually delimited references", () => {
    const a = "2027-01-01_count-tide-pools.md", b = "2027-01-02_tide-pools-recounted.md";
    for (const [left, sep, right] of [["`", ",", "`"], ["`", "; ", "`"], ["", " and ", ""], ['"', " and ", '"'],
      ["[[", "]] and [[", "]]"], ["`", "` compared with `", "`"], ["[x](", ") and [y](", ")"]] as const) {
      const raw = left + a + sep + b + right;
      for (const [ids, x, y, cuts] of [[[first, second], ref, RECORD_REF + second, 0], [[first], ref, NAME_CUT, 1], [[], NAME_CUT, NAME_CUT, 2]] as const) {
        const text = left + x + sep + y + right;
        expect(project(raw, ids), raw).toEqual({ text, cuts });
        expect(isProjected(text, []), text).toBe(true);
      }
    }
  });

  it("counts path components from History before keeping a relative destination", () => {
    for (const prefix of ["../../", "./../../", ".././../", "..//.//../", "child/../../../", "../child/../../", "run(1)/../../../",
      "a/b/.././../../../", "%2e%2e/.%2E/", "..%2f..%2F", "./../%2E/../"]) {
      for (const [left, right] of [["[x](", ")"], ["[x](<", '> "Title")'], ["`", "`"], ["[[", "]]"], ["[1]: ", ""], ["**", "**."], ["", ""]] as const) {
        const raw = left + prefix + "Canary.txt" + right, text = left + PATH_CUT + right;
        expect(project(raw), raw).toEqual({ text, cuts: 1 });
        expectRefused(raw);
        expect(isProjected(text, []), text).toBe(true);
      }
    }
    for (const raw of ["`cat ../../Canary.txt`", "../a b/../../Canary.txt"]) {
      expect(project(raw)).toBeNull();
      expectRefused(raw);
    }
    expect(project("[x](<../a b/../../Canary.txt> \"Title\")")?.text).toBe(`[x](<${PATH_CUT}> "Title")`);
    for (const dest of ["../src/model.py", "./../src/model.py", ".././src/model.py", "dir/../../src/model.py",
      "./out/.././../src/model.py", "../src/../model.py", "../.hidden/file", "../.../file", "https://example.org/a/../../../b"]) {
      for (const raw of [dest, `[model](${dest} "Title")`, `\`${dest}\``]) {
        expect(project(raw), raw).toEqual({ text: raw, cuts: 0 });
        expect(isProjected(raw, []), raw).toBe(true);
      }
    }
  });

  it.each([
    "`python run.py --input=../../Canary.txt`",
    "PYTHONPATH=../src:../../Canary/lib",
    "[x](PYTHONPATH=../src:../../Canary/lib)",
    "[example](<python run.py --input=../../Canary.txt>)",
    `PYTHONPATH=../src:Canary/${PATH_CUT}`,
    `--input=Canary/${NAME_CUT}`,
    "`run --output=../src --input=\".././../Canary.txt\"`",
    "`run --input=../src:dir/../../../Canary/lib:../tests`",
    "PYTHONPATH=../src:../lib:..%2F%2E%2E/Canary",
    "`run --input=../x=y/../../Canary.txt`",
    `PYTHONPATH=${PATH_CUT}:../src:../../Canary/lib`,
    `PYTHONPATH=${NAME_CUT}:../src:../../Canary/lib`,
    `PYTHONPATH=../src:../../Canary/${NAME_CUT}`,
    `PYTHONPATH=../src:${PATH_CUT}/Canary`,
    `--input=${PATH_CUT}/Canary`,
    `\`run --input=../../Canary.txt --output=${PATH_CUT}\``,
  ])("holds the whole command or path list if an entry exposes a private path: %s", raw => {
    for (const text of [raw, `Before\n${raw}\nAfter`]) {
      expect(projectText(text, { record: () => null, secrets: [] })).toBe("unclear-path");
      expect(isProjected(text, [])).toBe(false);
    }
    expectRefused(raw);
  });

  it.each([
    "dir/../../src/model.py",
    "`python run.py --input=dir/../../src/model.py`",
    "`run --input=../src/model.py --output=dir/../../src/model.py`",
    "PYTHONPATH=../src:dir/../../src/model.py",
    "[x](PYTHONPATH=../src:dir/../../src/model.py)",
    "`PYTHONPATH=../src:../lib python run.py`",
    "`python run.py --input=dir/../../src:dir/../../src/model.py`",
    "PYTHONPATH=../src:../lib:../tests",
    "https://example.org/a/../../../b",
  ])("preserves valid components of a command or path list: %s", raw => {
    expect(project(raw)).toEqual({ text: raw, cuts: 0 });
    expect(isProjected(raw, [])).toBe(true);
    const body = { ...snapshot(), title: raw };
    expect(parseContextUpdate({ ...body, digest: contextDigest(body) }, [])).toMatchObject({ title: raw });
  });

  it("does not name a record that the user left out", () => {
    expect(project("see 2027-01-01_count-tide-pools)/canary.txt")).toBeNull();
    expect(project("[a](2027-01-01_count-tide-pools.md)", [second])).toEqual({ text: `[a](${NAME_CUT})`, cuts: 1 });
  });

  it("stays fast on long text", () => {
    const started = performance.now();
    for (const text of ["a/".repeat(400_000), "2026-01-01_".repeat(20_000), "token".repeat(100_000), "../".repeat(200_000), "2026-01-01_ x".repeat(20_000), "[a](2026-01-01_a.md)".repeat(40_000), "`~/a` ".repeat(100_000), "(~/a".repeat(100_000), "](".repeat(300_000), `[a](2026-01-01_a${" ".repeat(100_000)}b)`, `~/a ${"B ".repeat(100_000)}`]) project(text);
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it("gives the records of the laptop's reader their own IDs, in the text that is sent", async () => {
    const home = realpathSync(mkdtempSync(path.join(tmpdir(), "atlas-pilot-")));
    try {
      const history = path.join(home, "tide", "project-history");
      mkdirSync(history, { recursive: true });
      writeFileSync(path.join(history, "2027-01-01_[superseded]_private-canary.md"), "# Old\n\nSee [new](2027-01-02_private-new.md).");
      writeFileSync(path.join(history, "2027-01-02_private-new.md"), "# New\n\nReplaces [old](./2027-01-01_[superseded]_private-canary.md#old).");
      writeFileSync(path.join(history, "CURRENT.md"), "Now [this](./2027-01-01_private-canary.md), not [that](2026-05-05_private-gone.md).");
      const local = await readResearchSource(path.join(home, "tide"), home);
      if (local.state !== "complete") throw new Error(local.state);
      const known = local.metadata.history!.map((r) => r.id);
      const [newer, older] = known;
      const sent = (id: string) => project(local.localText(id)!, known)!;
      expect(sent("current")).toEqual({ text: `Now [this](${RECORD_REF}${older}), not [that](${NAME_CUT}).`, cuts: 1 });
      expect(sent(newer!).text).toContain(`[old](${RECORD_REF}${older})`);
      expect(sent(older!).text).toContain(`[new](${RECORD_REF}${newer})`);
      for (const id of [...known, "current"]) expect(sent(id).text).not.toContain("private");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("never carries the source text, its digest or its name", () => {
    const copy = snapshot();
    const changed = copy.items.find((i) => i.id === second)!;
    expect(changed).toMatchObject({ cuts: 1, sha256: textDigest(project(sources[second]!)!.text) });
    expect(project(sources.current!)!.text).toContain(`[14 pools](${RECORD_REF}${second}), not as in ${NAME_CUT}`);
    expect(Object.values(sources).map((text) => project(text)!.text).join()).not.toMatch(/\d_|\.md/);
    const sent = JSON.stringify(copy);
    for (const local of ["/Users", "Tide photos", textDigest(sources[second]!), "tide-pools-recounted", ".md"]) expect(sent).not.toContain(local);
    for (const extra of [{ root: "/synthetic" }, { mapDigest: copy.digest }, { files: [] }]) expect(() => parseContextUpdate({ ...copy, ...extra }, [])).toThrow(TypeError);
    expect(() => parseContextUpdate({ ...copy, title: "~/tide" }, [])).toThrow(TypeError);
    expect(() => parseContextUpdate({ ...copy, title: "[log](/Users/example/run)1/x)" }, [])).toThrow(TypeError);
    expect(() => parseContextUpdate({ ...copy, items: [{ ...copy.items[0], sourceDigest: copy.digest }] }, [])).toThrow(TypeError);
  });
});

describe("the title of a copy", () => {
  it("is refused if it has a credential that only the Hub knows, also with a correct digest", () => {
    const hubOnly = "0b1c".repeat(16), copy = snapshot(), title = `Tide pools ${hubOnly}`;
    // The laptop cannot find it, and the update is complete and correct in every other way.
    expect(project(title)).toEqual({ text: title, cuts: 0 });
    const update = wire({ ...copy, title, digest: contextDigest({ ...copy, title }) });
    expect(parseContextUpdate(update, secrets)).toMatchObject({ title });
    expect(() => parseContextUpdate(update, [...secrets, hubOnly])).toThrow("Invalid snapshot");
    expect(parseContextUpdate(wire(copy), [hubOnly])).toEqual(copy);
  });
});

describe("the copy of a project", () => {
  const one = snapshot();
  const edited = snapshot(versionOf(one), { ...sources, current: "# Tide pools\n\nEdited.\n" });
  const check = (head: ContextHead, more: Partial<ContextCheck> = {}): ContextCheck =>
    parseContextCheck(wire({ protocol: one.protocol, projectId: ids.project, version: head.version, after: head.checks, held: [], ...more }));

  it("has one identity for the same content, in any order", () => {
    expect(parseContextUpdate(wire(one), [])).toEqual(one);
    expect(contextDigest({ ...one, items: [...one.items].reverse() })).toBe(one.digest);
    expect(edited.digest).not.toBe(one.digest);
    expect(contextDigest({ ...one, leftOut: [{ kind: "history", reason: "link", count: 1 }] })).not.toBe(one.digest);
  });

  it("comes only from the laptop that the operator allowed, also the first time", () => {
    for (const [who, allowed] of [[stranger, laptop], [source, null], [source, "other-mac"], [owner, laptop], [assistant, laptop]] as const) {
      expect(maySend(who, allowed, null, ids.project)).toBe(false);
      expect(acceptContext(who, allowed, null, one, t0)).toEqual({ outcome: "wrong-source" });
    }
    const head = accepted(null, one);
    // A new setting alone does not move a project that another machine sent.
    expect(acceptContext(stranger, "other-mac", head, edited, t0)).toEqual({ outcome: "wrong-source" });
    expect(confirmContext(stranger, "other-mac", head, check(head), t0)).toBeNull();
  });

  it("moves forward only from the version that the laptop saw", () => {
    const head = accepted(accepted(null, one), edited);
    expect(head.version).toEqual(versionOf(edited));
    expect(acceptContext(source, laptop, head, one, t0)).toEqual({ outcome: "stale", head });
    expect(acceptContext(source, laptop, null, edited, t0)).toEqual({ outcome: "stale", head: null });
  });

  it("does not bring back a revoked copy when an older update arrives late", () => {
    const gone = accepted(accepted(null, one), revocation(versionOf(one)));
    expect(contextFreshness(gone, t0)).toBe("revoked");
    expect(acceptContext(source, laptop, gone, edited, t0).outcome).toBe("stale");
    expect(sessionBlock(gone, request, null)).toBe("revoked");
    // The user turns it on again.
    expect(contextFreshness(accepted(gone, snapshot({ seq: 2, digest: REVOKED })), t0)).toBe("current");
  });

  it("is current only after a new check, never after a repeated packet", () => {
    const head = accepted(null, one);
    const late = t0 + CONTEXT_FRESH_MS + 1;
    expect(contextFreshness(null, t0)).toBe("none");
    expect(contextFreshness(head, late - 1)).toBe("current");
    expect(contextFreshness(head, late)).toBe("last-known");
    expect(contextFreshness(head, t0 - 1)).toBe("last-known");
    const again = acceptContext(source, laptop, head, one, late);
    expect(again).toEqual({ outcome: "duplicate", head });
    const confirmed = confirmContext(source, laptop, head, check(head), late)!;
    expect(contextFreshness(confirmed, late)).toBe("current");
    // The same check, delivered once more much later.
    expect(confirmContext(source, laptop, confirmed, check(head), late * 2)).toBeNull();
    expect(confirmContext(source, laptop, head, check(head, { version: versionOf(edited) }), late)).toBeNull();
  });

  it("does not let an older check clear a newer hold, in any order and at the same time", () => {
    const head = accepted(null, one);
    const clean = check(head);
    const held = check(head, { held: [{ kind: "current", reason: "secret-like", count: 1 }] });
    for (const at of [t0, t0 + CONTEXT_FRESH_MS + 1]) {
      const waiting = confirmContext(source, laptop, head, held, at)!;
      expect(waiting).toMatchObject({ held: held.held, confirmedAt: t0 });
      expect(confirmContext(source, laptop, waiting, clean, at)).toBeNull();
      expect(contextFreshness(waiting, at)).toBe("last-known");
      // The other order: the hold is late, so the laptop has to look and say it again.
      const confirmed = confirmContext(source, laptop, head, clean, at)!;
      expect(confirmContext(source, laptop, confirmed, held, at)).toBeNull();
      expect(confirmContext(source, laptop, confirmed, { ...held, after: confirmed.checks }, at)!.held).toEqual(held.held);
    }
    // A new version does not start the count again.
    expect(accepted(head, edited).checks).toBe(head.checks + 1);
    expect(() => parseContextCheck({ ...clean, after: 0 })).toThrow(TypeError);
  });

  it("keeps the last complete version and says why a newer one is missing", () => {
    const head = accepted(null, one);
    const held = [{ kind: "history" as const, reason: "secret-like" as const, count: 1 }];
    const waiting = confirmContext(source, laptop, head, check(head, { held }), t0 + 5)!;
    expect(waiting).toEqual({ ...head, held, checks: head.checks + 1 });
    expect(contextFreshness(waiting, t0 + 5)).toBe("last-known");
    expect(accepted(waiting, edited).held).toEqual([]);
    expect(confirmContext(source, laptop, waiting, check(waiting), t0 + 6)!.held).toEqual([]);
    expect(check(head, { held: [{ kind: "current", reason: "unclear-path", count: 1 }] }).held[0]!.reason).toBe("unclear-path");
    expect(() => check(head, { held: [{ kind: "history", reason: "secret-like", count: 1, name: "x" } as never] })).toThrow(TypeError);
  });

  it.each([
    ["a file name as ID", { items: [{ ...one.items[0], id: "2027-01-01_x.md" }] }],
    ["the same item twice", { items: [one.items[0], one.items[0]], edges: [] }],
    ["a link to a record that is not there", { items: one.items.filter((i) => i.id !== first) }],
    ["a line to a note that is not there", { items: one.items.filter((i) => i.id !== notes[1]) }],
    ["a skipped version", { seq: 3 }],
    ["another protocol", { protocol: "atlas-hub-pilot-v2" }],
  ])("refuses %s", (_what, change) => {
    expect(() => parseContextUpdate({ ...one, ...change }, [])).toThrow(TypeError);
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

  it("starts at most one live session, and only with a copy", () => {
    const head = accepted(null, snapshot());
    expect(sessionBlock(null, request, null)).toBe("no-context");
    expect(sessionBlock({ ...head, projectId: ids.otherProject }, request, null)).toBe("no-context");
    for (const state of ["open", "closing"] as const) expect(sessionBlock(head, request, { ...session, state })).toBe("session-open");
    for (const state of ["sealed", "handed-back"] as const) expect(sessionBlock(head, request, { ...session, state })).toBeNull();
  });
});

const records = (more: Partial<TaskRecords> = {}): TaskRecords => ({ session, tasks: [], requests: [request], grant: null, ...more });
const other: AssistantSession = { ...session, sessionId: ids.otherSession };

describe("who may do what", () => {
  const target = { projectId: ids.project, sessionId: ids.session, source: laptop };

  it("keeps each credential inside its part", () => {
    expect(mayPilot(owner, "request:write", target)).toBe(true);
    expect(mayPilot(source, "context:write", target)).toBe(true);
    for (const action of ["context:write", "task:write", "handback:write"] as const) expect(mayPilot(owner, action, target)).toBe(false);
    for (const action of ["conversation:read", "task:approve"] as const) expect(mayPilot(source, action, target)).toBe(false);
    for (const action of ["context:write", "request:write", "task:approve", "handback:accept"] as const) expect(mayPilot(assistant, action, target)).toBe(false);
    expect(mayPilot(assistant, "context:read", { ...target, projectId: ids.otherProject })).toBe(false);
  });

  it("lets an assistant read a waiting handback of its project, and write only in its own session", () => {
    const theirs = { ...target, sessionId: ids.otherSession };
    expect(mayPilot(assistant, "handback:read", theirs)).toBe(true);
    for (const action of ["task:write", "reply:write", "handback:write"] as const) {
      expect(mayPilot(assistant, action, target)).toBe(true);
      expect(mayPilot(assistant, action, theirs)).toBe(false);
      expect(mayPilot(assistant, action, { ...target, sessionId: null })).toBe(false);
    }
  });

  it("refuses a sealed assistant that writes into the next session of the same project", () => {
    const task: TaskReceipt = { ...prepared, sessionId: ids.otherSession };
    const grant = granted(task);
    const next = { ...assistant, sessionId: ids.otherSession };
    expect(advanceTask(assistant, records({ session: other }), task)).toBe("refused");
    expect(advanceTask(assistant, records({ session: other, tasks: [task], grant }), step(task, "submitting", { grant }))).toBe("refused");
    expect(advanceTask(next, records({ session: other }), task)).toBe("new");
    expect(mayDraft(assistant, other, [task], { ...draft, sessionId: ids.otherSession, findings: [] })).toBe(false);
    expect(mayDraft(next, session, [prepared], draft)).toBe(false);
    expect(mayDraft(assistant, session, [prepared], draft)).toBe(true);
    expect(mayDraft(assistant, session, [], draft)).toBe(false);
  });
});

describe("what allows a job", () => {
  const go = (grant: TaskReceipt["grant"], task = prepared, sent = grant) => advanceTask(assistant, records({ tasks: [task], grant }), step(task, "submitting", { grant: sent }));

  it("is the user's answer to exactly this job", () => {
    const grant = grantFromUser(owner, prepared, parseTaskApproval(wire(approval(prepared))), t0);
    expect(go(grant)).toBe("new");
    expect(go(null, prepared, grant)).toBe("refused");
    expect(go(grant, prepared, { ...grant!, grantedAt: t0 + 1 })).toBe("refused");
    for (const who of [assistant, source]) expect(grantFromUser(who, prepared, approval(prepared), t0)).toBeNull();
    expect(grantFromUser(owner, submitting, approval(prepared), t0)).toBeNull();
  });

  it.each<[string, Partial<TaskReceipt>]>([
    ["task", { taskId: taskId(1) }],
    ["request", { requestId: ids.approval }],
    ["host", { host: "other-cluster" }],
    ["script", { script: { ...prepared.script, sha256: textDigest("another script") } }],
    ["arguments", { script: { ...prepared.script, args: ["--pools", "1400"] } }],
    ["resources", { resources: { ...prepared.resources, gpus: 8 } }],
  ])("does not cover another %s", (_what, change) => {
    const changed = { ...prepared, ...change };
    expect(grantFromUser(owner, changed, approval(prepared), t0)).toBeNull();
    expect(go(granted(prepared), changed)).toBe("refused");
    expect(() => parseTaskReceipt({ ...submitting, ...change })).toThrow("grant for this task");
  });

  it("can be a trusted rule outside the copy, and otherwise the job waits", () => {
    const rule = { policyId: "small-jobs", sha256: textDigest("a rule of the user for Main") };
    expect(grantFromPolicy(prepared, null, t0)).toBeNull();
    const grant = grantFromPolicy(prepared, rule, t0)!;
    expect(go(grant)).toBe("new");
    expect(parseTaskReceipt(wire(step(prepared, "submitting", { grant })))).toMatchObject({ grant });
  });

  it("does not change with the task that it was made for", () => {
    const rule = { policyId: "small-jobs", sha256: textDigest("rule") };
    for (const make of [(t: TaskReceipt) => grantFromUser(owner, t, approval(prepared), t0)!, (t: TaskReceipt) => grantFromPolicy(t, rule, t0)!]) {
      const task = structuredClone(prepared);
      const grant = make(task);
      const before = structuredClone(grant);
      task.resources.cpus = 8;
      task.script.args[1] = "100";
      task.script.path = "other.sh";
      expect(grant).toEqual(before);
      expect(go(grant, task)).toBe("refused");
    }
    const task = structuredClone(prepared);
    const shown = approval(task);
    task.resources.cpus = 8;
    expect(shown.scope.resources.cpus).toBe(2);
  });

  it("is never a text of the copy", () => {
    const projected = snapshot().items.find((i) => i.id === second)!;
    for (const basis of [{ kind: "project-rule", file: second, sha256: projected.sha256 }, { kind: "policy", policyId: second, sha256: projected.sha256 }, { kind: "policy", policyId: "current", file: "current", sha256: projected.sha256 }]) {
      expect(() => parseTaskReceipt({ ...submitting, grant: { ...submitting.grant, basis } })).toThrow(TypeError);
    }
  });

  it("starts from a request that the user made in this conversation", () => {
    expect(advanceTask(assistant, records(), prepared)).toBe("new");
    expect(advanceTask(assistant, records({ requests: [] }), prepared)).toBe("refused");
    expect(advanceTask(assistant, records({ requests: [{ ...request, conversationId: ids.phone }] }), prepared)).toBe("refused");
    expect(advanceTask(assistant, records({ requests: [{ ...request, projectId: ids.otherProject }] }), prepared)).toBe("refused");
  });
});

describe("remote jobs", () => {
  const go = (before: TaskReceipt, next: TaskReceipt, more: Partial<TaskRecords> = {}) => advanceTask(assistant, records({ tasks: [before], grant: granted(prepared), ...more }), next);

  it("are recorded from start to end", () => {
    const submitted = step(submitting, "submitted", { jobId: "4242" });
    const finished = step(submitted, "finished", { outcome: "succeeded" });
    for (const [before, next] of [[prepared, submitting], [submitting, submitted], [submitted, finished]] as const) expect(go(before, parseTaskReceipt(wire(next)))).toBe("new");
    expect(go(submitted, submitted)).toBe("duplicate");
    expect(go(submitted, step(submitted, "finished", { outcome: "failed", jobId: "4243" }))).toBe("refused");
    expect(go(submitted, step(submitted, "finished", { outcome: "failed", grant: null }))).toBe("refused");
    expect(jobName(ids.task)).toBe(`atlas-${ids.task}`);
  });

  it("are never submitted again after a lost reply", () => {
    for (const before of [submitting, uncertain, step(uncertain, "not-submitted", { note: "The cluster says it never took it" })]) {
      expect(go(before, step(before, "submitting"))).toBe("refused");
    }
    expect(go(uncertain, step(uncertain, "submitted", { jobId: "4242" }))).toBe("new");
    expect(() => parseTaskReceipt(step(uncertain, "not-submitted"))).toThrow(TypeError);
  });

  it("do not start while the laptop is back, but what runs may end", () => {
    const closing = { ...session, state: "closing" as const };
    expect(go(prepared, submitting, { session: closing })).toBe("refused");
    expect(advanceTask(assistant, records({ session: closing }), prepared)).toBe("refused");
    expect(go(submitting, uncertain, { session: closing })).toBe("new");
    expect(go(submitting, uncertain, { session: { ...session, state: "sealed" } })).toBe("refused");
  });
});

describe("the handback", () => {
  const many = (n: number, from = prepared) => Array.from({ length: n }, (_, i) => ({ ...from, taskId: taskId(i) }));

  it("waits until the turn and every submission have ended, and never opens again", () => {
    for (const turn of ["running", "unknown"] as const) expect(sealSession({ ...session, turn }, [uncertain], draft)).toEqual({ blocked: "turn" });
    expect(sealSession(session, [submitting], draft)).toEqual({ blocked: "submitting" });
    const result = sealSession({ ...session, state: "closing" }, [uncertain], draft);
    if ("blocked" in result) throw new Error(result.blocked);
    expect(result.sealed.state).toBe("sealed");
    expect(result.handback).toMatchObject({ sessionId: ids.session, context: session.context, tasks: [{ grant: granted(prepared) }] });
    expect(sealSession(result.sealed, [uncertain], draft)).toEqual({ blocked: "not-open" });
    expect(() => parseHandback({ ...result.handback, tasks: [submitting] })).toThrow(TypeError);
  });

  it("does not seal what it cannot hand back", () => {
    expect(sealSession(session, many(MAX_TASKS + 1), null)).toEqual({ blocked: "invalid" });
    expect(sealSession(session, [{ ...uncertain, sessionId: ids.otherSession }], null)).toEqual({ blocked: "invalid" });
    expect(sealSession(session, [], draft)).toEqual({ blocked: "invalid" });
    expect(sealSession(other, [], { ...draft, findings: [] })).toEqual({ blocked: "invalid" });
  });

  it("limits new tasks, never a retry or the next state of a stored one", () => {
    const full = many(MAX_TASKS);
    expect(advanceTask(assistant, records({ tasks: full.slice(1) }), full[0]!)).toBe("new");
    expect(advanceTask(assistant, records({ tasks: full }), { ...prepared, taskId: taskId(MAX_TASKS) })).toBe("full");
    expect(advanceTask(assistant, records({ tasks: full }), full[5]!)).toBe("duplicate");
    const grant = granted(full[5]!);
    expect(advanceTask(assistant, records({ tasks: full, grant }), step(full[5]!, "submitting", { grant }))).toBe("new");
  });

  it("fits in one request with the largest tasks and the largest draft", () => {
    // Grow the scope, then the note, until the parser refuses one more character.
    const grow = <T,>(make: (n: number) => T, parse: (v: unknown) => unknown, high: number): T => {
      let low = 1;
      while (high - low > 1) {
        const mid = (low + high) >> 1;
        try { parse(wire(make(mid))); low = mid; } catch { high = mid; }
      }
      return make(low);
    };
    const wide = grow((n) => ({ ...prepared, host: "h".repeat(63), script: { ...prepared.script, args: ["가".repeat(n)] } }), parseTaskReceipt, 5000);
    const grant = { ...granted(wide), basis: { kind: "policy" as const, policyId: "p".repeat(63), sha256: "a".repeat(64) } };
    const last = grow((n) => step(wide, "finished", { revision: 9_999_999, grant, jobId: "9".repeat(64), outcome: "succeeded", note: "\t가".repeat(n) }), parseTaskReceipt, 5000);
    expect(bytes(last)).toBeGreaterThan(6_500);
    expect(bytes(last)).toBeLessThanOrEqual(MAX_TASK_BYTES);
    const long = grow((n) => ({ ...draft, findings: [], outstanding: Array.from({ length: n }, () => "가".repeat(1000)) }), parseHandbackDraft, 500);
    expect(bytes(long)).toBeGreaterThan(180_000);
    const result = sealSession(session, many(MAX_TASKS, last).map((t) => ({ ...t, grant: { ...t.grant!, scope: { ...t.grant!.scope, taskId: t.taskId } } })), long);
    if ("blocked" in result) throw new Error(result.blocked);
    expect(bytes(result.handback)).toBeLessThanOrEqual(MAX_HANDBACK_BYTES);
    expect(parseHandback(wire(result.handback))).toEqual(result.handback);
  });

  it("reaches Main once, also when the reply is lost", () => {
    const result = sealSession(session, [uncertain], null);
    if ("blocked" in result) throw new Error(result.blocked);
    const stored = parseHandback(wire(result.handback));
    expect(admit(stored, parseHandback(wire(result.handback)))).toBe("duplicate");
    expect(admit(stored, { ...result.handback, summary: "Changed" })).toBe("conflict");
  });
});
