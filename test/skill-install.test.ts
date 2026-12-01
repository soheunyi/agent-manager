// The skill installer replaces or removes only its own symlinks.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ensureLink, removeLink } from "../scripts/skill.ts";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "am-skill-")));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
const repo = path.join(tmp, "repo");
const source = path.join(repo, "plugin", "skills", "agent-manager");
fs.mkdirSync(source, { recursive: true });

describe("ensureLink and removeLink", () => {
  it("creates the link once, then reports it unchanged", () => {
    const link = path.join(tmp, "home1", "skills", "agent-manager");
    expect(ensureLink(link, source, repo)).toBe("created");
    expect(ensureLink(link, source, repo)).toBe("unchanged");
    expect(fs.realpathSync(link)).toBe(source);
  });

  it("replaces a stale link into the repo (the old skill/ folder)", () => {
    const link = path.join(tmp, "home2", "skills", "agent-manager");
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(path.join(repo, "skill", "agent-manager"), link);
    expect(ensureLink(link, source, repo)).toBe("replaced");
    expect(fs.readlinkSync(link)).toBe(source);
  });

  it("leaves a real folder or a foreign link alone", () => {
    const dir = path.join(tmp, "home3", "skills", "agent-manager");
    fs.mkdirSync(dir, { recursive: true });
    expect(ensureLink(dir, source, repo)).toBe("skipped: not our link");
    expect(removeLink(dir, repo)).toBe("skipped: not our link");
    const foreign = path.join(tmp, "home4", "agent-manager");
    fs.mkdirSync(path.dirname(foreign), { recursive: true });
    fs.symlinkSync(path.join(tmp, "elsewhere"), foreign);
    expect(ensureLink(foreign, source, repo)).toBe("skipped: not our link");
  });

  it("removes only its own link", () => {
    const link = path.join(tmp, "home5", "agent-manager");
    ensureLink(link, source, repo);
    expect(removeLink(link, repo)).toBe("removed");
    expect(removeLink(link, repo)).toBe("absent");
  });
});
