// Shows a message the way its writer formatted it.

import { createContext, memo, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { openFile } from "../api.ts";
import { Formula } from "./Formula.tsx";
import { hideMath } from "./tex.ts";
import { parseBlocks, parseInline, type Block, type Inline } from "./prose.ts";

/** Lets a page show a file itself. It gives null for a file that opens in its own app. */
export const FileReader = createContext<(path: string, by: string | null) => (() => void) | null>(() => null);

/** Which files the page may open in their own apps: any on this computer, only those of its project, or none. */
export const OpensFiles = createContext<"any" | "project" | "none">("any");

/** Room for the bubble above a link. With less, it goes below. */
const BUBBLE_ROOM = 84;
const SHOW_AFTER_MS = 250;
const HIDE_AFTER_MS = 180;

/** Opens the file through the server, since a web page may not. What it really points to shows on hover, because a chat chose the words. */
export function FileLink({ path, line, by, children }: { path: string; line: string | null; by: string | null; children: ReactNode }) {
  const [shown, setShown] = useState<{ below: boolean; shift: number } | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const read = useContext(FileReader)(path, by);
  const opens = useContext(OpensFiles);
  const root = useRef<HTMLSpanElement | null>(null);
  const timer = useRef(0);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const show = () => {
    window.clearTimeout(timer.current);
    const at = root.current?.getClientRects()[0];
    const box = root.current?.closest(".ov-chat, .ov-reader-body, .rs-reader-body, .rs-note, main")?.getBoundingClientRect();
    if (!at || !box) return;
    const width = Math.min(360, box.width - 32);
    setShown({ below: at.top - box.top < BUBBLE_ROOM, shift: Math.min(0, box.right - 16 - width - at.left) });
  };
  const later = (run: () => void, ms: number) => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(run, ms);
  };
  const hide = () => {
    setShown(null);
    setNote(null);
    setCopied(false);
  };
  const open = async () => {
    setNote(null);
    try {
      const { result } = await openFile(path, by);
      if (result === "opened") return;
      setNote(result === "revealed" ? "Shown in Finder. Files of this type are not opened from here." : "There is no file here now.");
    } catch (err) {
      const status = (err as { status?: number }).status;
      const why = err instanceof Error ? err.message : String(err);
      setNote(status === 404 ? "The server has to be updated before it can open files." : `Not opened: ${why}.`);
    }
    show();
    later(hide, 8000); // a finger never leaves the link
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(path);
      setCopied(true);
    } catch {
      window.prompt("Copy the path:", path); // no clipboard outside a secure page
    }
  };
  if (!read && opens !== "any") return <span title={path}>{children}</span>;
  return (
    <span
      ref={root}
      className="ov-file"
      onPointerEnter={(e) => e.pointerType === "mouse" && later(show, shown ? 0 : SHOW_AFTER_MS)}
      onPointerLeave={(e) => e.pointerType === "mouse" && later(hide, HIDE_AFTER_MS)}
      onFocus={(e) => e.target.matches(":focus-visible") && show()}
      onBlur={(e) => !e.currentTarget.contains(e.relatedTarget) && hide()}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || !shown) return;
        e.stopPropagation(); // the page around it stays open
        hide();
      }}
    >
      <button type="button" onClick={() => (read ? read() : void open())}>{children}</button>
      {shown && (
        <span className={`ov-file-info ${shown.below ? "is-below" : ""}`} style={{ left: shown.shift }}>
          <span>
            <span role="status">{note}</span>
            <span className="ov-file-path">{path}{line && `, line ${line}`}</span>
            <button type="button" className="ov-link" onClick={() => void copy()}>{copied ? "Copied" : "Copy path"}</button>
          </span>
        </span>
      )}
    </span>
  );
}

function inline(parts: Inline[], by: string | null): ReactNode[] {
  return parts.map((part, i) => {
    switch (part.kind) {
      case "text": return part.text;
      case "math": return <Formula key={i} tex={part.tex} display={part.display} source={part.source} />;
      case "code": return <code key={i}>{part.text}</code>;
      case "strong": return <strong key={i}>{inline(part.children, by)}</strong>;
      case "em": return <em key={i}>{inline(part.children, by)}</em>;
      case "link": return /^http/i.test(part.href)
        ? <a key={i} href={part.href} target="_blank" rel="noreferrer noopener">{inline(part.children, by)}</a>
        // Another app opens this one. A new tab would stay behind empty.
        : <a key={i} href={part.href} rel="noreferrer">{inline(part.children, by)}</a>;
      case "file": return <FileLink key={i} path={part.path} line={part.line} by={by}>{inline(part.children, by)}</FileLink>;
    }
  });
}

function block(b: Block, key: number, by: string | null): ReactNode {
  const text = (source: string) => inline(parseInline(source), by);
  switch (b.kind) {
    case "p": return <p key={key}>{text(b.text)}</p>;
    // A chat that answers late can quote the question. It then stands above the answer.
    case "quote": return <blockquote key={key}>{text(b.text)}</blockquote>;
    // The page has its own headings, so a message's headings only look like ones.
    case "heading": return <p key={key} className={`is-heading ${b.level < 3 ? "is-large" : ""}`}>{text(b.text)}</p>;
    case "code": return <pre key={key} tabIndex={0}>{b.text}</pre>;
    case "rule": return <hr key={key} />;
    case "list": return (
      <ul key={key}>
        {b.items.map((item, i) => (
          <li key={i} style={item.depth > 0 ? { marginLeft: item.depth * 20 } : undefined}>
            <span>{item.mark}</span>
            <div>{text(item.text)}</div>
          </li>
        ))}
      </ul>
    );
    case "table": return (
      <div key={key} className="ov-prose-table" tabIndex={0}>
        <table>
          <thead><tr>{b.head.map((c, i) => <th key={i}>{text(c)}</th>)}</tr></thead>
          <tbody>{b.rows.map((row, r) => <tr key={r}>{row.map((c, i) => <td key={i}>{text(c)}</td>)}</tr>)}</tbody>
        </table>
      </div>
    );
  }
}

/** `by` is the chat that wrote it. A file path without a folder is looked up where that chat works. */
export const Prose = memo(function Prose({ source, by = null }: { source: string; by?: string | null }) {
  return <div className="ov-prose">{parseBlocks(source).map((b, i) => block(b, i, by))}</div>;
});

/** The words and formulas alone, for a line that sums a message up or stands inside a button. */
export const PlainProse = memo(function PlainProse({ source }: { source: string }) {
  const words = (part: Inline, key: string): ReactNode => {
    if (part.kind === "math") return <Formula key={key} tex={part.tex} display={false} source={part.source} />;
    return "children" in part ? part.children.map((child, i) => words(child, `${key}.${i}`)) : part.text;
  };
  return <>{parseInline(hideMath(source)).map((part, i) => words(part, String(i)))}</>;
});
