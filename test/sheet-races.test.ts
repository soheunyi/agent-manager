// Answers that arrive late in the sheets of All sessions: nothing the user wrote is lost, sent
// twice or sent elsewhere.

import { isValidElement, type ReactElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { placeIndex } from "../shared/places.ts";
import type { AgentView } from "../shared/types.ts";

/** Runs one component at a time: a new state renders it again, and unmounting it runs its cleanups. */
const hooks = vi.hoisted(() => {
  interface Slot { value?: unknown; deps?: readonly unknown[]; cleanup?: (() => void) | void }
  let slots: Slot[] = [], at = 0, effects: (() => void)[] = [], changed = () => {};
  const slot = (first: () => Slot): Slot => (slots[at] ??= first(), slots[at++]!);
  return {
    useState(initial: unknown) {
      const mine = slot(() => ({ value: typeof initial === "function" ? (initial as () => unknown)() : initial })), again = changed;
      return [mine.value, (next: unknown) => {
        mine.value = typeof next === "function" ? (next as (v: unknown) => unknown)(mine.value) : next;
        again();
      }];
    },
    useRef: (initial: unknown) => slot(() => ({ value: { current: initial } })).value,
    useMemo: (make: () => unknown) => slot(() => ({})) && make(),
    useCallback(fn: unknown, deps: readonly unknown[]) {
      const mine = slot(() => ({ value: fn, deps }));
      if (!deps.every((d, i) => Object.is(d, mine.deps![i]))) Object.assign(mine, { value: fn, deps });
      return mine.value;
    },
    useEffect(run: () => (() => void) | void, deps?: readonly unknown[]) {
      const mine = slot(() => ({}));
      if (mine.deps && deps && deps.every((d, i) => Object.is(d, mine.deps![i]))) return;
      mine.deps = deps ?? [Symbol()];
      effects.push(() => {
        mine.cleanup?.();
        mine.cleanup = run();
      });
    },
    mount<P>(component: (props: P) => ReactNode, props: P) {
      const own: Slot[] = [];
      let on = true;
      const view = {
        tree: null as ReactNode,
        render(next: P = props) {
          if (!on) return;
          props = next;
          [slots, at, effects, changed] = [own, 0, [], () => view.render()];
          view.tree = component(props);
          for (const effect of effects) effect();
        },
        unmount() {
          on = false;
          for (const s of own) s.cleanup?.();
        },
      };
      view.render();
      return view;
    },
  };
});
vi.mock("react", async () => ({ ...(await vi.importActual<object>("react")), useState: hooks.useState, useRef: hooks.useRef, useCallback: hooks.useCallback, useMemo: hooks.useMemo, useEffect: hooks.useEffect }));

const api = vi.hoisted(() => ({
  patchAgent: vi.fn(), addWorkstreamThread: vi.fn(), createWorkstream: vi.fn(),
  sendPrompt: vi.fn(), listMessages: vi.fn(async () => []), readOutput: vi.fn(async () => ({ text: "" })),
}));
vi.mock("../web/src/api.ts", async () => ({ ...(await vi.importActual<object>("../web/src/api.ts")), ...api }));

import { Conversation } from "../web/src/Conversation.tsx";
import { buildOverviewDataset } from "../web/src/fixtures/overviewFixtures.ts";
import { SessionSheet } from "../web/src/overview/SessionSheet.tsx";
import { NameForm } from "../web/src/overview/Sidebar.tsx";
import { TaskEditor } from "../web/src/TaskEditor.tsx";

type Props = Record<string, any>;
type Element = ReactElement<Props>;
function all(node: ReactNode, wanted: (el: Element) => boolean): Element[] {
  if (Array.isArray(node)) return node.flatMap((n) => all(n, wanted));
  if (!isValidElement<Props>(node)) return [];
  return [...(wanted(node) ? [node] : []), ...all(node.props.children, wanted)];
}
const one = (node: ReactNode, wanted: (el: Element) => boolean): Element => {
  const hits = all(node, wanted);
  expect(hits).toHaveLength(1);
  return hits[0]!;
};
const said = (node: ReactNode): string => (Array.isArray(node) ? node.map(said).join("") : isValidElement<Props>(node) ? said(node.props.children) : typeof node === "string" || typeof node === "number" ? String(node) : "");
const labelled = (node: ReactNode, text: string) => one(node, (el) => el.props.onClick && said(el) === text);
function later<T>() {
  let resolve!: (value: T) => void, reject!: (err: Error) => void;
  const promise = new Promise<T>((ok, no) => ([resolve, reject] = [ok, no]));
  return { promise, resolve, reject };
}
const settle = () => new Promise((ok) => setTimeout(ok, 0));

const NOW = 1_800_000_000_000;
const { snapshot } = buildOverviewDataset(NOW);
const agent = (id: string): AgentView => snapshot.agents.find((a) => a.id === id)!;
let flash = vi.fn();
beforeEach(() => {
  flash = vi.fn();
  for (const fn of [api.patchAgent, api.addWorkstreamThread, api.createWorkstream, api.sendPrompt]) fn.mockReset();
});

describe("the task and note of a session", () => {
  const chat = (task: string): AgentView => ({ ...agent("ag-main"), roleNote: "Old note", task: { text: task } as AgentView["task"] });
  const inputs = (tree: ReactNode) => all(tree, (el) => el.type === "input");

  it("saves only what was changed here, so a task the agent set meanwhile stays", async () => {
    const onClose = vi.fn();
    api.patchAgent.mockResolvedValue({});
    const view = hooks.mount(TaskEditor, { agent: chat("Old task"), onClose, flash });
    inputs(view.tree)[1]!.props.onChange({ target: { value: "New note" } });
    view.render({ agent: chat("Set by the agent"), onClose, flash });
    labelled(view.tree, "Save").props.onClick();
    await settle();
    expect(api.patchAgent).toHaveBeenCalledExactlyOnceWith("ag-main", { roleNote: "New note" });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("takes no words while it saves, and gives them back when that fails", async () => {
    const way = later<unknown>();
    api.patchAgent.mockReturnValue(way.promise);
    const view = hooks.mount(TaskEditor, { agent: chat("Old task"), onClose: vi.fn(), flash });
    inputs(view.tree)[0]!.props.onChange({ target: { value: "New task" } });
    labelled(view.tree, "Save").props.onClick();
    expect(inputs(view.tree).map((el) => el.props.disabled)).toEqual([true, true]);
    way.reject(new Error("offline"));
    await settle();
    expect(inputs(view.tree).map((el) => [el.props.disabled, el.props.value])).toEqual([[false, "New task"], [false, "Old note"]]);
    expect(said(view.tree)).toContain("offline");
  });

  it.each(["saved", "failed"])("closes nothing when an earlier sheet %s late", async (how) => {
    const onClose = vi.fn(), way = later<unknown>();
    api.patchAgent.mockReturnValue(way.promise);
    const view = hooks.mount(TaskEditor, { agent: chat("Old task"), onClose, flash });
    inputs(view.tree)[0]!.props.onChange({ target: { value: "New task" } });
    labelled(view.tree, "Save").props.onClick();
    view.unmount();
    if (how === "saved") way.resolve({});
    else way.reject(new Error("offline"));
    await settle();
    expect(onClose).not.toHaveBeenCalled();
    expect(flash.mock.calls).toEqual(how === "saved" ? [] : [[expect.stringContaining("was not saved: offline"), true]]);
  });

  it("keeps words written to a pane while a prompt was on its way", async () => {
    const way = later<unknown>();
    api.sendPrompt.mockReturnValue(way.promise);
    const view = hooks.mount(({ agent }: { agent: AgentView }) => Conversation({ agent }), { agent: agent("ag-w-sweep") });
    const field = () => one(view.tree, (el) => el.type === "textarea");
    field().props.onChange({ target: { value: "Go on" } });
    labelled(view.tree, "Send").props.onClick();
    field().props.onChange({ target: { value: "Go on and plot it" } });
    way.resolve({});
    await settle();
    expect(field().props.value).toBe("and plot it");
    view.unmount();
  });
});

describe("a chat in no project", () => {
  const loose: AgentView = { ...agent("ag-main"), id: "ag-loose", key: "claude-app:ag-loose", title: "Loose chat" };
  const agents = [...snapshot.agents, loose];
  const field = () => {
    const world = { agents, workstreams: snapshot.workstreams!, ideas: snapshot.ideas!, places: placeIndex(agents, snapshot.workstreams!, snapshot.ideas!), held: [], now: NOW } as never;
    const sheet = SessionSheet({ agent: loose, world, projects: snapshot.workstreams!, flash, onClose() {} });
    const add = one(sheet, (el) => typeof el.type === "function" && el.type.name === "AddToProject");
    return hooks.mount(add.type as (props: Props) => ReactNode, add.props);
  };
  const select = (tree: ReactNode) => one(tree, (el) => el.type === "select");

  it("is on this computer where the server does not say its name, as in the list", () => {
    const world = { agents, workstreams: snapshot.workstreams!, ideas: snapshot.ideas!, places: placeIndex(agents, snapshot.workstreams!, snapshot.ideas!), held: [], now: NOW } as never;
    const lineWith = (machine?: string) => said(one(SessionSheet({ agent: loose, world, machine, projects: null, flash, onClose() {} }), (el) => el.type === "p"));
    expect([undefined, "  ", "studio-mac"].map((m) => lineWith(m).split(" · ")[0])).toEqual(["This computer", "This computer", "studio-mac"]);
  });

  it("cannot be put into a project when an app started it for itself", () => {
    const offered = (over: Partial<AgentView>) => {
      const chat = { ...loose, ...over }, everyone = [...snapshot.agents, chat];
      const world = { agents: everyone, workstreams: snapshot.workstreams!, ideas: snapshot.ideas!, places: placeIndex(everyone, snapshot.workstreams!, snapshot.ideas!), held: [], now: NOW } as never;
      return all(SessionSheet({ agent: chat, world, projects: snapshot.workstreams!, flash, onClose() {} }), (el) => typeof el.type === "function" && el.type.name === "AddToProject").length;
    };
    // Its parent is gone, so it stands in no project.
    expect([{}, { source: "claude-subagent" as const, parentKey: "claude-app:gone" }].map(offered)).toEqual([1, 0]);
  });

  it("can be put into one project at a time, and again after that failed", async () => {
    const view = field(), way = later<unknown>();
    api.addWorkstreamThread.mockReturnValue(way.promise);
    select(view.tree).props.onChange({ target: { value: "ws-birds" } });
    expect(select(view.tree).props.disabled).toBe(true);
    expect(said(view.tree)).toContain("Adding to Bird-call detection");
    way.reject(new Error("offline"));
    await settle();
    expect(select(view.tree).props.disabled).toBe(false);
    expect(flash).toHaveBeenCalledExactlyOnceWith("offline", true);
  });

  it("does not offer a project again once a new one was made for it", async () => {
    const view = field();
    api.createWorkstream.mockResolvedValue({});
    select(view.tree).props.onChange({ target: { value: "new" } });
    const form = view.tree as Element;
    expect(form.type).toBe(NameForm);
    await form.props.onSave("Frogs");
    form.props.onClose();
    expect(select(view.tree).props.disabled).toBe(true);
    expect(said(view.tree)).toContain("Adding to Frogs…");
    expect(flash).toHaveBeenCalledExactlyOnceWith("Added “Loose chat” to Frogs");
  });

  it("closes only the name field with Escape, and not while a word is being composed", () => {
    const onClose = vi.fn(), stopPropagation = vi.fn();
    const form = hooks.mount(NameForm, { label: "Project name", action: "Create", onSave: async () => {}, onClose }).tree as Element;
    form.props.onKeyDown({ key: "Escape", nativeEvent: { isComposing: true }, stopPropagation });
    expect([onClose, stopPropagation].map((f) => f.mock.calls.length)).toEqual([0, 0]);
    form.props.onKeyDown({ key: "Escape", nativeEvent: { isComposing: false }, stopPropagation });
    expect([onClose, stopPropagation].map((f) => f.mock.calls.length)).toEqual([1, 1]);
  });
});
