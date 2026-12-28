// The small controls every part of the overview shares.

import { useEffect, useId, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type KeyboardEvent, type ReactNode } from "react";
import { Icon, type IconName } from "../icons.tsx";
import type { Glyph } from "./model.ts";

/** "new" stands for a finding since the last look, on the tab of another workstream. */
export type Mark = Glyph | "new";
const GLYPH_LABEL: Record<Mark, string> = { need: "Needs you", new: "New finding", work: "Working", reply: "New reply", wait: "Waiting for timer", unsure: "State not known", seen: "Idle", done: "Finished" };

export function GlyphMark({ glyph }: { glyph: Mark | null }) {
  if (!glyph) return null;
  return (
    <svg className={`ov-glyph is-${glyph}`} role="img" aria-label={GLYPH_LABEL[glyph]} width="12" height="12" viewBox="0 0 12 12" fill="none">
      <title>{GLYPH_LABEL[glyph]}</title>
      {(glyph === "need" || glyph === "new") && <circle cx="6" cy="6" r="4.5" />}
      {glyph === "work" && <><circle className="ov-glyph-dot" cx="6" cy="6" r="3.25" /><circle className="ov-glyph-ring" cx="6" cy="6" r="5.25" /></>}
      {glyph === "reply" && <><circle cx="6" cy="6" r="5.5" /><path d="M3.75 6.25l1.6 1.6 3-3.6" /></>}
      {glyph === "wait" && <><circle cx="6" cy="6" r="4.75" /><path d="M6 3.5V6l1.6 1.1" /></>}
      {glyph === "done" && <path d="M2.5 6.5l2.5 2.5 4.5-5.5" />}
      {(glyph === "seen" || glyph === "unsure") && <circle cx="6" cy="6" r="3.75" />}
    </svg>
  );
}

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement>;

export function ToolGroup({ children }: { children: ReactNode }) {
  return <div role="group" className="ov-group">{children}</div>;
}

export function IconButton({ icon, label, className = "", ...rest }: { icon: IconName; label: string } & ButtonProps) {
  return (
    <button type="button" className={`ov-icon-btn ${className}`} aria-label={label} title={label} {...rest}>
      <Icon name={icon} />
    </button>
  );
}

export function ToolButton({ icon, pressed, children, ...rest }: { icon?: IconName; pressed?: boolean } & ButtonProps) {
  return (
    <button type="button" className="ov-tool" aria-pressed={pressed} {...rest}>
      {icon && <Icon name={icon} />}
      <span>{children}</span>
    </button>
  );
}

export function PushButton({ primary, children, ...rest }: { primary?: boolean } & ButtonProps) {
  return <button type="button" className={`ov-btn ${primary ? "is-primary" : ""}`} {...rest}>{children}</button>;
}

/**
 * Closes a popover on a click outside it or on Escape, which then does not also close the inspector.
 * `except` selects the button that toggles the popover, when it stands outside of it.
 */
export function useDismiss(open: boolean, close: () => void, except?: string) {
  const ref = useRef<HTMLDivElement | null>(null);
  const latest = useRef(close);
  latest.current = close;
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as Element;
      if (!ref.current?.contains(target) && !(except && target.closest(except))) latest.current();
    };
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing) return;
      e.stopPropagation();
      latest.current();
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open, except]);
  return ref;
}

export interface MenuItem {
  /** Set when labels can repeat. */
  key?: string;
  label: string;
  lead?: ReactNode;
  note?: string;
  onSelect: () => void;
  mark?: ReactNode;
  danger?: boolean;
  disabled?: boolean;
}

/** The list of a menu. It takes the focus, and the arrow keys go through it. */
function MenuList({ id, label, groups, onDone }: { id?: string; label: string; groups: MenuItem[][]; onDone: () => void }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const items = () => [...(ref.current?.querySelectorAll<HTMLButtonElement>("[role=menuitem]:not(:disabled)") ?? [])];
  useEffect(() => items()[0]?.focus({ preventScroll: true }), []);
  const onKeyDown = (e: KeyboardEvent) => {
    const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
    if (step === 0) return;
    e.preventDefault();
    const all = items();
    all[(all.indexOf(document.activeElement as HTMLButtonElement) + step + all.length) % all.length]?.focus();
  };
  return (
    <div className="ov-menu" role="menu" id={id} aria-label={label} ref={ref} onKeyDown={onKeyDown}>
      {groups.filter((g) => g.length > 0).map((group, i) => (
        <div key={i} role="group">
          {group.map((item) => (
            <button key={item.key ?? item.label} type="button" role="menuitem" className={item.danger ? "is-danger" : ""} disabled={item.disabled}
              onClick={() => {
                onDone();
                item.onSelect();
              }}>
              {item.lead !== undefined && <span className="ov-stream-mark">{item.lead}</span>}
              <span className="ov-menu-label">{item.label}</span>
              {item.note && <small>{item.note}</small>}
              {item.mark}
            </button>
          ))}
        </div>
      ))}
    </div>
  );
}

/** A menu at the pointer, inside the nearest positioned box around it. Closing it gives the focus back. */
export function PointMenu({ at, label, groups, onClose }: { at: { x: number; y: number }; label: string; groups: MenuItem[][]; onClose: () => void }) {
  const before = useRef(document.activeElement);
  const chose = useRef(false);
  const ref = useDismiss(true, onClose);
  const [place, setPlace] = useState<{ left: number; top: number } | null>(null);
  useLayoutEffect(() => {
    const menu = ref.current?.firstElementChild as HTMLElement | null;
    const area = ref.current?.offsetParent?.getBoundingClientRect();
    if (menu && area) setPlace({
      left: Math.max(8, Math.min(at.x - area.left, area.width - menu.offsetWidth - 8)),
      top: Math.max(8, Math.min(at.y - area.top, area.height - menu.offsetHeight - 8)),
    });
  }, [at.x, at.y]);
  useEffect(() => () => {
    if (!chose.current && (document.activeElement === document.body || ref.current?.contains(document.activeElement))) (before.current as HTMLElement | null)?.focus?.({ preventScroll: true });
  }, []);
  return (
    <div className="ov-point-menu" ref={ref} style={place ?? { left: 0, top: 0 }}>
      <MenuList label={label} groups={groups} onDone={() => {
        chose.current = true;
        onClose();
      }} />
    </div>
  );
}

/** A button with a menu: an icon, or `text` that says what is chosen. `groups` are separated by a rule; empty groups are skipped. */
export function MenuButton({ icon, label, text, mark, groups }: { icon: IconName; label: string; text?: string; mark?: ReactNode; groups: MenuItem[][] }) {
  const [open, setOpen] = useState(false);
  const ref = useDismiss(open, () => setOpen(false));
  const id = useId();
  return (
    <div className="ov-menu-wrap" ref={ref}>
      {text === undefined
        ? <IconButton icon={icon} label={label} aria-haspopup="menu" aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setOpen(!open)} />
        : (
          <button type="button" className="ov-tool ov-menu-text" aria-label={`${label}: ${text}`} title={label} aria-haspopup="menu" aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setOpen(!open)}>
            {mark}<span>{text}</span><Icon name={icon} />
          </button>
        )}
      {open && <MenuList id={id} label={label} groups={groups} onDone={() => setOpen(false)} />}
    </div>
  );
}

/** A small menu that shows its current choice, for one filter with a few options. */
export function PickMenu<T extends string | number | null>({ label, value, options, onPick }: {
  label: string;
  value: T;
  options: readonly { id: T; label: string }[];
  onPick: (id: T) => void;
}) {
  const at = Math.max(0, options.findIndex((o) => o.id === value));
  return (
    <label className="ov-pick">
      <span>{options[at]?.label}</span>
      <Icon name="swap" />
      <select aria-label={label} value={at} onChange={(e) => onPick(options[Number(e.target.value)]!.id)}>
        {options.map((o, i) => <option key={String(o.id)} value={i}>{o.label}</option>)}
      </select>
    </label>
  );
}
