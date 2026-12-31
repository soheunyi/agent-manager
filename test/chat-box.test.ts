// Sending from the details of a session, which can close, open again or show another chat while a message is on its way.

import { isValidElement, type ReactElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EligibleDestination } from "../shared/router.ts";
import type { RouterSendRequest, RouterSendResponse } from "../shared/types.ts";

/** Runs one component: a new state or new props render it again until nothing changes. */
const hooks = vi.hoisted(() => {
  interface Slot { value?: unknown; deps?: readonly unknown[]; cleanup?: (() => void) | void }
  let slots: Slot[] = [], at = 0, effects: (() => void)[] = [], changed = () => {};
  const slot = (first: () => Slot): Slot => (slots[at] ??= first(), slots[at++]!);
  const same = (a?: readonly unknown[], b?: readonly unknown[]) => !!a && !!b && a.length === b.length && a.every((d, i) => Object.is(d, b[i]));
  return {
    useState(initial: unknown) {
      const mine = slot(() => ({ value: typeof initial === "function" ? (initial as () => unknown)() : initial })), again = changed;
      return [mine.value, (next: unknown) => {
        const value = typeof next === "function" ? (next as (v: unknown) => unknown)(mine.value) : next;
        if (Object.is(value, mine.value)) return;
        mine.value = value;
        again();
      }];
    },
    useRef: (initial: unknown) => slot(() => ({ value: { current: initial } })).value,
    useMemo(make: () => unknown, deps: readonly unknown[]) {
      const mine = slot(() => ({}));
      if (!same(mine.deps, deps)) Object.assign(mine, { value: make(), deps });
      return mine.value;
    },
    useEffect(run: () => (() => void) | void, deps?: readonly unknown[]) {
      const mine = slot(() => ({}));
      if (same(mine.deps, deps)) return;
      mine.deps = deps;
      effects.push(() => {
        mine.cleanup?.();
        mine.cleanup = run();
      });
    },
    mount<P>(component: (props: P) => ReactNode, first: P) {
      const own: Slot[] = [];
      let props = first, busy = false, dirty = false;
      const view = {
        tree: null as ReactNode,
        render(next: P = props) {
          props = next;
          dirty = true;
          if (busy) return;
          busy = true;
          while (dirty) {
            dirty = false;
            const mine: (() => void)[] = [];
            [slots, at, effects, changed] = [own, 0, mine, () => view.render()];
            view.tree = component(props);
            for (const effect of mine) effect();
          }
          busy = false;
        },
        unmount() {
          busy = true;
          for (const s of own) s.cleanup?.();
        },
      };
      view.render();
      return view;
    },
  };
});
vi.mock("react", async () => ({ ...(await vi.importActual<object>("react")), useState: hooks.useState, useRef: hooks.useRef, useMemo: hooks.useMemo, useEffect: hooks.useEffect }));
const api = vi.hoisted(() => ({ sendRouterMessage: vi.fn() }));
vi.mock("../web/src/api.ts", async () => ({ ...(await vi.importActual<object>("../web/src/api.ts")), ...api }));

import { ChatBox } from "../web/src/overview/ChatBox.tsx";
import { MessageBox } from "../web/src/overview/MessageBox.tsx";

type Element = ReactElement<Record<string, any>>;
const all = (node: ReactNode): Element[] =>
  Array.isArray(node) ? node.flatMap(all) : isValidElement<Record<string, any>>(node) ? [node, ...all(node.props.children)] : [];
const text = (node: ReactNode): string =>
  Array.isArray(node) ? node.map(text).join("") : isValidElement<Record<string, any>>(node) ? text(node.props.children) : typeof node === "string" ? node : "";
const settle = () => new Promise((ok) => setTimeout(ok, 0));
function later<T>() {
  let resolve!: (value: T) => void, reject!: (err: Error) => void;
  return { promise: new Promise<T>((ok, no) => ([resolve, reject] = [ok, no])), resolve, reject };
}
const answer = (over: Partial<RouterSendResponse> = {}) => ({ deliveryState: "submitted", deliveryNote: "Accepted.", ...over }) as RouterSendResponse;
const refused = (words: string, status: number) => Object.assign(new Error(words), { status });

let flash = vi.fn(), drafts: Record<string, string> = {}, chats = 0, one = "", two = "";
const targetOf = (id: string) => ({ agent: { id, title: `Chat ${id}`, source: "codex-app", kind: "codex" }, placeKind: "main", workstreamId: "ws", ideaId: null, liveSessionId: "s", livePaneId: null }) as unknown as EligibleDestination;
const drawn = new Set<() => void>();
/** Opens the details of a chat. The drafts live in the page, which draws what is open again when one changes. */
const open = (id: string) => {
  const props = () => ({ target: targetOf(id), draft: drafts[id] ?? "", flash, onDraft: (next: string | ((now: string) => string)) => {
    drafts[id] = typeof next === "string" ? next : next(drafts[id] ?? "");
    for (const draw of drawn) draw();
  } });
  const view = hooks.mount((p: Parameters<typeof ChatBox>[0]) => MessageBox((ChatBox(p) as Element).props as Parameters<typeof MessageBox>[0]), props());
  const draw = () => view.render(props());
  drawn.add(draw);
  const find = (wanted: (el: Element) => boolean) => all(view.tree).find(wanted);
  return {
    close: () => {
      drawn.delete(draw);
      view.unmount();
    },
    write: (words: string) => find((el) => el.type === "textarea")!.props.onChange({ target: { value: words } }),
    send: () => find((el) => el.type === "form")!.props.onSubmit({ preventDefault() {} }),
    draft: () => find((el) => el.type === "textarea")!.props.value as string,
    canSend: () => !find((el) => el.props["aria-label"] === "Send")!.props.disabled,
    says: () => text(find((el) => el.props.role === "status") ?? null),
  };
};
const sent = () => api.sendRouterMessage.mock.calls.map(([r]) => r as RouterSendRequest);
const ids = () => sent().map((r) => r.draftId);

beforeEach(() => {
  flash = vi.fn();
  drafts = {};
  drawn.clear();
  api.sendRouterMessage.mockReset();
  // What is known about a chat outlives a test, as it outlives the details.
  [one, two] = [`one${++chats}`, `two${chats}`];
});

describe("while a message is on its way", () => {
  it("does not send it again from the same details, or after they were closed and opened", async () => {
    const way = later<RouterSendResponse>();
    api.sendRouterMessage.mockReturnValue(way.promise);
    const first = open(one);
    first.write("Hello");
    first.send();
    first.send();
    first.close();
    const again = open(one);
    expect([again.draft(), again.canSend(), again.says()]).toEqual(["Hello", false, "Sending to Main…"]);
    again.send();
    expect(sent()).toHaveLength(1);
    way.resolve(answer());
    await settle();
    expect([again.draft(), again.says()]).toEqual(["", "Sent to Main."]);
    expect(flash).not.toHaveBeenCalled();
  });

  it("leaves another chat its own draft, message and result", async () => {
    const way = later<RouterSendResponse>();
    api.sendRouterMessage.mockReturnValueOnce(way.promise).mockResolvedValueOnce(answer({ deliveryState: "queued" }));
    const first = open(one);
    first.write("Hello");
    first.send();
    first.close();
    const other = open(two);
    expect([other.draft(), other.says()]).toEqual(["", ""]);
    other.write("Hello");
    expect(other.canSend()).toBe(true);
    other.send();
    await settle();
    expect(other.says()).toBe("Sent to Main, which had not read it yet.");
    other.write("Next words");
    way.reject(new Error("offline"));
    await settle();
    expect(sent().map((r) => r.targetAgentId)).toEqual([one, two]);
    expect(new Set(ids()).size).toBe(2);
    expect([other.draft(), other.says(), drafts[one]]).toEqual(["Next words", "", "Hello"]);
    expect(flash).toHaveBeenCalledOnce();
    expect(flash.mock.calls[0]![0]).toContain(`Chat ${one}`);
  });

  it.each([
    ["other words", "Second thought", "Second thought"],
    ["a longer word that begins alike", "Helloween party", "Helloween party"],
    ["words added to it", "Hello\nand more", "and more"],
  ])("keeps what was written meanwhile: %s", async (_name, written, left) => {
    const way = later<RouterSendResponse>();
    api.sendRouterMessage.mockReturnValue(way.promise);
    const first = open(one);
    first.write("Hello");
    first.send();
    first.close();
    const again = open(one);
    again.write(written);
    again.close();
    way.resolve(answer());
    await settle();
    expect(drafts[one]).toBe(left);
    expect(flash).toHaveBeenCalledExactlyOnceWith(`Your message to “Chat ${one}”: Sent to Main.`, false);
  });
});

describe("after a try that did not end well", () => {
  it("tells it once when the details are closed, keeps the words, and gives a second try the same ID", async () => {
    api.sendRouterMessage.mockRejectedValueOnce(new Error("Failed to fetch"));
    const first = open(one);
    first.write("Hello");
    first.send();
    first.close();
    await settle();
    expect(flash).toHaveBeenCalledOnce();
    expect(flash.mock.calls[0]).toEqual([expect.stringContaining("It is not known whether this arrived: Failed to fetch."), true]);
    const again = open(one);
    expect([again.draft(), again.says()]).toEqual(["Hello", ""]);
    api.sendRouterMessage.mockRejectedValueOnce(refused("already in progress or uncertain", 409)).mockResolvedValue(answer());
    // Other words are another message. The first ones are still the same one.
    again.send();
    await settle();
    expect(again.says()).toContain("It is not known whether this arrived");
    again.write("Something else");
    again.send();
    await settle();
    again.write("Hello");
    again.send();
    await settle();
    const [a, b, c, d] = ids();
    expect([b, d]).toEqual([a, a]);
    expect(c).not.toBe(a);
    expect(flash).toHaveBeenCalledOnce();
  });

  it("keeps the words and the ID also when the server itself does not know", async () => {
    api.sendRouterMessage.mockResolvedValueOnce(answer({ deliveryState: "uncertain", deliveryNote: "The pane did not answer." })).mockResolvedValue(answer());
    const box = open(one);
    box.write("Hello");
    box.send();
    await settle();
    expect(box.draft()).toBe("Hello");
    expect(box.says()).toBe("It is not known whether this arrived: The pane did not answer. Sending the same words again from here cannot deliver them twice.");
    box.send();
    await settle();
    expect(ids()[1]).toBe(ids()[0]);
    expect(box.draft()).toBe("");
  });

  it("says that a refused message was not sent", async () => {
    api.sendRouterMessage.mockRejectedValue(refused("nothing was sent; draft preserved", 409));
    const box = open(one);
    box.write("Hello");
    box.send();
    await settle();
    expect([box.draft(), box.says(), box.canSend()]).toEqual(["Hello", "Not sent. nothing was sent; draft preserved", true]);
  });
});

it("sends the same words again as a new message once they arrived", async () => {
  api.sendRouterMessage.mockResolvedValue(answer());
  const box = open(one);
  for (let i = 0; i < 2; i++) {
    box.write("Any news?");
    box.send();
    await settle();
  }
  expect(new Set(ids()).size).toBe(2);
});
