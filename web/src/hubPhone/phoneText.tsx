// Written text from the laptop or the assistant. Files behind it are not on the Hub, so a file is only a name here.

import { memo, type ComponentType, type ReactNode } from "react";
import { parseBlocks, parseInline, type Block, type Inline } from "../overview/prose.ts";

export type FormulaProps = { tex: string; display: boolean; source: string };

/** The page chooses how a formula gets on the screen, because KaTeX is larger than everything else. */
export function phoneText(Formula: ComponentType<FormulaProps>) {
  const inline = (parts: Inline[]): ReactNode[] => parts.map((part, i) => {
    switch (part.kind) {
      case "text": return part.text;
      case "code": return <code key={i}>{part.text}</code>;
      case "math": return <Formula key={i} tex={part.tex} display={part.display} source={part.source} />;
      case "strong": return <strong key={i}>{inline(part.children)}</strong>;
      case "em": return <em key={i}>{inline(part.children)}</em>;
      case "file": return <span key={i}>{inline(part.children)}</span>;
      case "link": return /^https?:/i.test(part.href)
        ? <a key={i} href={part.href} target="_blank" rel="noreferrer noopener">{inline(part.children)}</a>
        : <span key={i}>{inline(part.children)}</span>;
    }
  });
  const text = (source: string) => inline(parseInline(source));

  function block(b: Block, key: number): ReactNode {
    switch (b.kind) {
      case "p": return <p key={key}>{text(b.text)}</p>;
      case "quote": return <blockquote key={key}>{text(b.text)}</blockquote>;
      case "heading": return <p key={key} className="is-heading">{text(b.text)}</p>;
      case "code": return <pre key={key} tabIndex={0}>{b.text}</pre>;
      case "rule": return <hr key={key} />;
      case "list": return <ul key={key}>{b.items.map((item, i) => <li key={i} style={{ marginLeft: item.depth * 20 }}><span>{item.mark}</span><div>{text(item.text)}</div></li>)}</ul>;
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

  return memo(function PhoneText({ source }: { source: string }) {
    return <div className="ov-prose">{parseBlocks(source).map(block)}</div>;
  });
}
