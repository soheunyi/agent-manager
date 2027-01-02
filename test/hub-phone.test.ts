// The phone view of the Hub, with invented data: what it says about its copy, and when it may send.

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { HubPhone, type Tab } from "../web/src/hubPhone/HubPhone.tsx";
import { NOW, projectsOf, SCENES, type Scene } from "../web/src/hubPhone/fixtures.ts";
import { DEMO_QUIET_AFTER, isQuiet, jobLines, warnings, type HubProject } from "../web/src/hubPhone/model.ts";
import { createOutbox, type Outgoing, type SendResult } from "../web/src/hubPhone/outbox.ts";

const never = vi.fn(async (): Promise<SendResult> => "accepted");
const show = (scene: Scene, tab: Tab = SCENES[scene].tab, outbox = createOutbox(never)): string =>
  renderToStaticMarkup(createElement(HubPhone, { projects: projectsOf(scene), now: NOW, outbox, startTab: tab }))
    .replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ").replace(/ ([.,])/g, "$1");

describe("the copy", () => {
  it("always says when the last complete one was saved, and warns only when something is wrong", () => {
    expect(show("up-to-date")).toContain("Complete copy from 18:42 Laptop last seen 21:28");
    expect(show("stale")).toContain("Complete copy from 18:42 Laptop last seen 18:43");
    expect(warnings(projectsOf("up-to-date")[0]!, NOW)).toEqual([]);
    expect(warnings(projectsOf("stale")[0]!, NOW)).toEqual(["No recent word from the laptop. Its later changes may be missing here."]);
  });

  it("hints at a quiet laptop after a while, and never says why it is quiet or who acts for it", () => {
    const seen = (laptopSeenAt: number | null): HubProject => ({ ...projectsOf("stale")[0]!, laptopSeenAt });
    expect([isQuiet(seen(NOW - DEMO_QUIET_AFTER), NOW), isQuiet(seen(NOW - DEMO_QUIET_AFTER - 1), NOW), isQuiet(seen(null), NOW)]).toEqual([false, true, true]);
    for (const tab of ["History", "Notes", "Conversation"] as const) expect(show("stale", tab)).not.toMatch(/asleep|sleeping|offline|took over|taking over/i);
  });

  it("stays the last complete one when a newer one is incomplete, and says what is missing", () => {
    const said = show("partial");
    expect(said).toContain("A newer copy did not arrive whole. Missing: 2 records, Notes. You see the last complete one.");
    expect(said).toContain("Complete copy from 18:42");
    expect(said).toContain("Correct the readings for air pressure first");
  });

  it("can be missing, and then no assistant can start", () => {
    expect(show("empty")).toContain("This project shows here once the laptop has saved a complete copy.");
    expect(warnings(projectsOf("empty")[0]!, NOW)).toEqual(["The first copy did not arrive whole. Missing: Notes."]);
    const talk = show("empty", "Conversation");
    expect(talk).toContain("An assistant needs a complete copy of the project first.");
    expect(talk).not.toContain("Send and start assistant");
  });

  it("keeps History and Notes apart", () => {
    const history = show("up-to-date", "History"), notes = show("up-to-date", "Notes");
    expect(history).toContain("Confirmed. What was decided and found.");
    expect(history).toContain("Replaced by a later record");
    expect(history).not.toContain("Maybe ice holds the float");
    expect(notes).toContain("Tentative. Your own thoughts, not decisions.");
    expect(notes).not.toContain("Correct the readings for air pressure first");
  });

  it("names a linked file without a link, because files are not copied", () => {
    const html = renderToStaticMarkup(createElement(HubPhone, { projects: projectsOf("up-to-date"), now: NOW, outbox: createOutbox(never) }));
    expect(html).toContain("correct.py");
    expect(html).not.toContain("href=");
  });
});

describe("the conversation", () => {
  it("says before the first message that nothing runs, and what the message starts", () => {
    const said = show("first");
    for (const words of ["Nothing is running", "Your first message starts a temporary assistant", "not what the laptop saved later", "Starting it approves no computation", "Send and start assistant"]) expect(said).toContain(words);
    expect(show("talking")).not.toContain("starts a temporary assistant");
  });

  it("takes no message while Main takes over or after it did, and keeps an unsent draft", () => {
    for (const [scene, words] of [["returning", "Sending is paused while Main takes over."], ["returned", "Main on the laptop answers from here on."]] as const) {
      const outbox = createOutbox(never);
      outbox.write("gauges", "One more thing");
      const html = renderToStaticMarkup(createElement(HubPhone, { projects: projectsOf(scene), now: NOW, outbox, startTab: "Conversation" }));
      expect(html).toContain(`${words} Your unsent words are kept here to copy.`);
      expect(html).toContain("One more thing");
      expect(html).not.toContain('type="submit"');
      // What was said stays to read.
      expect(html).toContain("splits the nights at 0 °C");
    }
  });

  it("tells what Main gets, with jobs that go on and one that must not be sent twice", () => {
    const said = show("returning");
    for (const words of ["The assistant first finishes this: checking job 4101.", "1 job keeps running.", "1 submission has no answer. Main checks before it tries again.", "split_nights.py, revision 3", "Still open"]) expect(said).toContain(words);
    expect(show("returned")).toContain("Main took over: 21:24");
    expect(jobLines([])).toEqual([]);
  });

  it("tells one story in the example: what was asked, allowed, reported and handed over", () => {
    const { messages, handover } = SCENES.returning.project.talk, [asked, report] = messages.map((m) => m.text) as [string, string];
    expect(SCENES.returned.project.talk.handover).toBe(handover);
    expect(SCENES.talking.project.talk.messages).toBe(messages);
    // The user asked for these jobs, and allowed as many as there are.
    expect(asked).toMatch(/cold nights.*other nights.*second sensor.*up to three short jobs on the small queue/);
    expect(handover.task).toMatch(/cold nights.*other nights.*second sensor/);
    expect(handover.approvals).toEqual(["Up to three short jobs on the small queue, 20:02"]);
    expect(handover.jobs).toHaveLength(3);
    expect(report).toContain("submitted three jobs");
    expect(handover.script).toContain("split_nights.py");
    expect(report).toContain("split_nights.py");
    // The report has one line for each job, with the same state.
    const lines = report.split("\n").filter((l) => l.startsWith("- "));
    const words = { running: "running", finished: "finished", unsure: "no answer from the cluster" };
    expect(lines).toHaveLength(handover.jobs.length);
    handover.jobs.forEach((j, i) => {
      expect(lines[i]).toMatch(new RegExp(`^- ${j.id ? `\`${j.id}\` ` : ""}${j.name}: ${words[j.state]}`));
      // Only a submission without an answer lacks a number, and only a finished job is evidence.
      expect(j.id === null).toBe(j.state === "unsure");
      if (j.id) expect(handover.evidence.some((e) => e.includes(j.id!))).toBe(j.state === "finished");
    });
    expect(handover.evidence).toHaveLength(1);
    expect(handover.issues.join(" ")).toContain("before submitting it again");
  });

  it("sends nothing by being shown", () => {
    for (const scene of Object.keys(SCENES) as Scene[]) for (const tab of ["History", "Notes", "Conversation"] as const) show(scene, tab);
    expect(never).not.toHaveBeenCalled();
  });
});

describe("sending", () => {
  const setup = (...results: (SendResult | Error)[]) => {
    const sent: Outgoing[] = [], answers: (() => void)[] = [];
    let n = 0;
    const outbox = createOutbox((m) => new Promise((ok, no) => {
      sent.push(m);
      const result = results.shift() ?? "accepted";
      answers.push(() => (result instanceof Error ? no(result) : ok(result)));
    }), () => `id${++n}`);
    return { outbox, sent, answer: async () => { answers.shift()!(); await new Promise((ok) => setTimeout(ok, 0)); } };
  };

  it("needs words, and sends them once although the button is pressed twice", async () => {
    const { outbox, sent, answer } = setup();
    outbox.write("a", "  ");
    void outbox.submit("a", true);
    expect(sent).toEqual([]);
    outbox.write("a", "Look at the cold nights ");
    void outbox.submit("a", true);
    void outbox.submit("a", true);
    outbox.write("a", "Changed while it is on its way");
    expect(sent).toEqual([{ projectId: "a", id: "id1", text: "Look at the cold nights", first: true }]);
    await answer();
    expect(outbox.of("a")).toEqual({ draft: "", sending: false, note: null, unclear: false });
  });

  it("keeps the words and the ID when the answer is lost, also after other words", async () => {
    const { outbox, sent, answer } = setup(new Error("offline"), "refused", "refused");
    const attempt = async (text: string) => {
      outbox.write("a", text);
      void outbox.submit("a", true);
      await answer();
    };
    await attempt("Same words");
    expect(outbox.of("a")).toMatchObject({ draft: "Same words", sending: false, note: expect.stringContaining("It is not known whether this arrived") });
    await attempt("Other words");
    expect(outbox.of("a").note).toBe("Not sent. Your words are still here.");
    await attempt("Same words");
    // A refusal of the second try does not say what became of the first one.
    expect(outbox.of("a").note).toContain("It is not known");
    await attempt("Same words");
    await attempt("Same words");
    expect(sent.map((m) => m.id)).toEqual(["id1", "id2", "id1", "id1", "id3"]);
  });

  it("keeps projects apart", async () => {
    const { outbox, sent, answer } = setup("unknown");
    outbox.write("a", "Hello");
    void outbox.submit("a", true);
    outbox.write("b", "Hello");
    await answer();
    expect(outbox.of("b")).toEqual({ draft: "Hello", sending: false, note: null, unclear: false });
    void outbox.submit("b", false);
    expect(sent[1]).toEqual({ projectId: "b", id: "id2", text: "Hello", first: false });
    expect(outbox.of("a").draft).toBe("Hello");
  });

  it("never says that nothing runs while a first message may have arrived", async () => {
    const { outbox, answer } = setup("unknown");
    outbox.write("gauges", "Hello");
    void outbox.submit("gauges", true);
    expect(show("first", "Conversation", outbox)).toContain("Starting the assistant…");
    await answer();
    const said = show("first", "Conversation", outbox);
    expect(said).toContain("The assistant may have started");
    expect(said).not.toContain("Nothing is running");
    // Other words in the box change nothing about the first ones.
    outbox.write("gauges", "Something else");
    expect(show("first", "Conversation", outbox)).toContain("The assistant may have started");
  });

  it("knows that a message arrived once the conversation shows it", async () => {
    const { outbox, answer } = setup("unknown", "unknown");
    outbox.write("a", "Hello");
    void outbox.submit("a", true);
    await answer();
    outbox.arrived("a", ["id1"]);
    expect(outbox.of("a")).toEqual({ draft: "", sending: false, note: null, unclear: false });
    outbox.write("a", "Again");
    void outbox.submit("a", false);
    outbox.arrived("a", ["id2"]);
    expect(outbox.of("a").sending).toBe(true);
    await answer();
    expect(outbox.of("a")).toEqual({ draft: "", sending: false, note: null, unclear: false });
  });
});
