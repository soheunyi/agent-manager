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

  it("consistently describes optional post-transition independent review and Switch/Return safeguards", () => {
    const agentReadme = read("AGENT_README.md");
    const readme = read("README.md");
    const skill = read("plugin/skills/project-atlas/SKILL.md");
    const idea = read("plugin/skills/agent-manager/idea.md");
    const main = read("plugin/skills/agent-manager/main.md");
    const trialDoc = read("docs/local-idea-trial.md");

    // Optional independent review after transition across procedure docs and role guides.
    expect(agentReadme).toContain("independent review is skipped by default");
    expect(agentReadme).toContain("do not block the merge for lacking a review");
    expect(readme).toContain("optional by default");
    expect(skill).toContain("optional by default");
    expect(idea).toContain("skipped by default for ordinary PRs");
    expect(main).toContain("Skip independent review by default for ordinary PRs");
    expect(main).toContain("do not block because there is no review");

    // Switch leftover-pane guidance, Return pre-flight check, reserved prefixes, and earlier-release scope.
    expect(agentReadme).toContain("review-pr-*");
    expect(agentReadme).toContain("inspectLegacyReturn()");
    expect(agentReadme).toContain("blocked-stale-review-writer");
    expect(idea).toContain("review-pr-");
    expect(idea).toContain("fix-pr-");
    expect(trialDoc).toContain("Only the earlier release");
    expect(trialDoc).toContain("inspectLegacyReturn()");
  });
});
