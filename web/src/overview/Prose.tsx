// Shows a message the way its writer formatted it.

import { memo, useEffect, useState, type ReactNode } from "react";
import { parseBlocks, parseInline, type Block, type Inline } from "./prose.ts";

/** Copies the path, since a browser does not open files from a web page. */
function FileLink({ path, line, children }: { path: string; line: string | null; children: ReactNode }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1600);
    return () => window.clearTimeout(timer);
  }, [copied]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(path);
      setCopied(true);
    } catch {
      window.prompt("Copy the path:", path); // no clipboard outside a secure page
    }
  };
  return (
    <span className="ov-file">
      <button type="button" title={`Copy path: ${path}${line ? `, line ${line}` : ""}`} onClick={() => void copy()}>{children}</button>
      <span role="status">{copied && <span>Path copied</span>}</span>
    </span>
  );
}

function inline(parts: Inline[]): ReactNode[] {
  return parts.map((part, i) => {
    switch (part.kind) {
      case "text": return part.text;
      case "code": return <code key={i}>{part.text}</code>;
      case "strong": return <strong key={i}>{inline(part.children)}</strong>;
      case "em": return <em key={i}>{inline(part.children)}</em>;
      case "link": return <a key={i} href={part.href} target="_blank" rel="noreferrer noopener">{inline(part.children)}</a>;
      case "file": return <FileLink key={i} path={part.path} line={part.line}>{inline(part.children)}</FileLink>;
    }
  });
}
const text = (source: string) => inline(parseInline(source));

function block(b: Block, key: number): ReactNode {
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

export const Prose = memo(function Prose({ source }: { source: string }) {
  return <div className="ov-prose">{parseBlocks(source).map(block)}</div>;
});
