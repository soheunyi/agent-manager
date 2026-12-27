// The small controls every part of the overview shares.

import { useEffect, useId, useRef, useState, type ButtonHTMLAttributes, type KeyboardEvent, type ReactNode } from "react";
import { Icon, type IconName } from "../icons.tsx";
import type { Glyph } from "./model.ts";

const GLYPH_LABEL: Record<Glyph, string> = { need: "Needs you", work: "Working", done: "Finished", seen: "Idle" };

export function GlyphMark({ glyph }: { glyph: Glyph | null }) {
  if (!glyph) return null;
  return (
    <svg className={`ov-glyph is-${glyph}`} role="img" aria-label={GLYPH_LABEL[glyph]} width="12" height="12" viewBox="0 0 12 12" fill="none">
      {glyph === "need" && <circle cx="6" cy="6" r="4" />}
      {glyph === "work" && <path d="M6 1.75a4.25 4.25 0 1 1-4.25 4.25" />}
      {glyph === "done" && <path d="M2.5 6.5l2.5 2.5 4.5-5.5" />}
      {glyph === "seen" && <circle cx="6" cy="6" r="3.75" />}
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
  label: string;
  onSelect: () => void;
  mark?: ReactNode;
  danger?: boolean;
  disabled?: boolean;
}

/** An icon button with a menu. `groups` are separated by a rule; empty groups are skipped. */
export function MenuButton({ icon, label, groups }: { icon: IconName; label: string; groups: MenuItem[][] }) {
  const [open, setOpen] = useState(false);
  const ref = useDismiss(open, () => setOpen(false));
  const id = useId();
  const items = () => [...(ref.current?.querySelectorAll<HTMLButtonElement>("[role=menuitem]:not(:disabled)") ?? [])];
  useEffect(() => {
    if (open) items()[0]?.focus();
  }, [open]);
  const onKeyDown = (e: KeyboardEvent) => {
    const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
    if (!open || step === 0) return;
    e.preventDefault();
    const all = items();
    all[(all.indexOf(document.activeElement as HTMLButtonElement) + step + all.length) % all.length]?.focus();
  };
  return (
    <div className="ov-menu-wrap" ref={ref} onKeyDown={onKeyDown}>
      <IconButton icon={icon} label={label} aria-haspopup="menu" aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setOpen(!open)} />
      {open && (
        <div className="ov-menu" role="menu" id={id} aria-label={label}>
          {groups.filter((g) => g.length > 0).map((group, i) => (
            <div key={i} role="group">
              {group.map((item) => (
                <button key={item.label} type="button" role="menuitem" className={item.danger ? "is-danger" : ""} disabled={item.disabled}
                  onClick={() => {
                    setOpen(false);
                    item.onSelect();
                  }}>
                  <span>{item.label}</span>
                  {item.mark}
                </button>
              ))}
            </div>
          ))}
        </div>
      )}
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
