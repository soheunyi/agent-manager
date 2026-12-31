// One section of AGENT_README.md describes how a change to this repository is reviewed and merged. The skill, the role
// guides and the docs only point to it. These checks catch a pointer that no longer leads there, and a guide that
// tells an agent to use the retired server automation. They do not judge whether the procedure is right.

import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..");
const read = (file: string): string => readFileSync(join(root, file), "utf8");
const TITLE = "Change this repository through a pull request";
const WORKFLOW = ".github/workflows/pr-checks.yml";
const GUIDES = ["project-atlas/SKILL.md", "agent-manager/idea.md", "agent-manager/main.md", "agent-manager/worker.md", "agent-manager/review-pause.md"]
  .map((file) => `plugin/skills/${file}`);
const DOCS = ["AGENT_README.md", "README.md", "docs/ARCHITECTURE.md", "docs/server-dispatch.md", "docs/local-idea-trial.md"];

/** The anchors that GitHub makes from the headings of a Markdown file. */
const anchors = (file: string): Set<string> => new Set([...read(file).replace(/^```[\s\S]*?^```/gm, "").matchAll(/^#+ (.+)$/gm)]
  .map((m) => m[1]!.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/g, "-")));

describe("the pull request procedure", () => {
  it("is one section, and every guide points to it by its title", () => {
    expect(read("AGENT_README.md").split(`\n## ${TITLE}\n`)).toHaveLength(2);
    for (const file of GUIDES) expect(read(file), file).toContain(`“${TITLE}”`);
  });

  it.each(DOCS)("has working section links in %s", (file) => {
    const broken = [...read(file).matchAll(/\]\((?!https?:)([^)#\s]*)#([^)\s]+)\)/g)].filter(([, target, anchor]) => {
      const path = target ? join(dirname(file), target) : file;
      return !existsSync(join(root, path)) || (path.endsWith(".md") && !anchors(path).has(anchor!));
    }).map((m) => m[0]);
    expect(broken).toEqual([]);
  });

  // Main looks up the check by these names, so a renamed workflow or job would look like a missing check.
  it.skipIf(!existsSync(join(root, WORKFLOW)))("names the workflow, its last job and its result line as the workflow does", () => {
    const [workflow, guide] = [read(WORKFLOW), read("AGENT_README.md")];
    expect(guide).toContain(`--workflow ${basename(WORKFLOW)}`);
    for (const name of ["Atlas PR checks", "Atlas verified candidate"]) {
      expect(workflow).toMatch(new RegExp(`^\\s*name: ${name}$`, "m"));
      expect(guide).toContain(name);
    }
    expect(workflow).toMatch(/Verified PR #\$NUMBER: base=\S+ head=\S+ merge=\S+ tree=\S+/);
    expect(guide).toContain("Verified PR #[0-9]+: base=");
  });

  it("leaves no command in the skill that starts the retired automation", () => {
    for (const file of GUIDES.filter((f) => !f.endsWith("review-pause.md"))) {
      const commands = [...read(file).matchAll(/^(```|~~~)[^\n]*\n([\s\S]*?)^\1/gm)].map((m) => m[2]).join("\n");
      expect(commands, file).not.toMatch(/pr_review\.py|review-plan|merge-request|deployment-request|"dispute"/);
    }
  });
});
