/** Small line icons, drawn in the text colour. They sit next to a text label, so screen readers skip them. */
const PATHS = {
  /** Agent Manager's mark: one node that leads to two others. */
  brand: "M3.5 6.25a1.75 1.75 0 1 1 0 3.5 1.75 1.75 0 0 1 0-3.5ZM12.5 1.75a1.75 1.75 0 1 1 0 3.5 1.75 1.75 0 0 1 0-3.5ZM12.5 10.75a1.75 1.75 0 1 1 0 3.5 1.75 1.75 0 0 1 0-3.5ZM5.1 7.3l5.8-3M5.1 8.7l5.8 3",
  workstreams: "M8 2 14 5 8 8 2 5ZM2 8l6 3 6-3M2 11l6 3 6-3",
  todos: "M3.5 2.5h9a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1ZM5.5 8l2 2 3.5-4",
  search: "M7 2.5a4.5 4.5 0 1 1 0 9 4.5 4.5 0 0 1 0-9ZM10.5 10.5l3 3",
  sessions: "M5.5 4h8M5.5 8h8M5.5 12h8M2.5 4h.01M2.5 8h.01M2.5 12h.01",
  settings: "M2 4.5h6M11.5 4.5H14M2 11.5h2.5M8 11.5h6M9.75 2.75a1.75 1.75 0 1 1 0 3.5 1.75 1.75 0 0 1 0-3.5ZM6.25 9.75a1.75 1.75 0 1 1 0 3.5 1.75 1.75 0 0 1 0-3.5Z",
  chevron: "M6 4l4 4-4 4",
  back: "M10 4 6 8l4 4",
  swap: "M5.5 6 8 3.5 10.5 6M5.5 10 8 12.5 10.5 10",
  chat: "M3 3h10a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H8.5l-3 2.5V11H3a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Z",
  plus: "M8 3.5v9M3.5 8h9",
  more: "M3.5 8h.01M8 8h.01M12.5 8h.01",
  sidebar: "M3 3h10a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1ZM6 3v10",
  panel: "M3 3h10a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1ZM10 3v10",
  expand: "M9.5 2.5h4v4M13.5 2.5 9.5 6.5M6.5 13.5h-4v-4M2.5 13.5l4-4",
  shrink: "M13 6.5H9.5V3M9.5 6.5l4-4M3 9.5h3.5V13M6.5 9.5l-4 4",
  send: "M8 13V3M4 7l4-4 4 4",
  close: "M4 4l8 8M12 4l-8 8",
  check: "M3.5 8.5l3 3 6-7",
  tidy: "M2.5 8h3M5.5 8V4h3M5.5 8v4h3M10.5 4h3M10.5 12h3",
  note: "M3 3h10v7l-3 3H3ZM13 10h-3v3",
  /** Edges brought into line. */
  align: "M2.75 2.5v11M5.5 4h8v2.75h-8ZM5.5 9.25h5V12h-5Z",
  /** The project's own history: a book, so that it cannot be taken for a file. */
  record: "M3.25 12.5v-9A1.5 1.5 0 0 1 4.75 2h7a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1h-7a1.5 1.5 0 0 1 0-3h8M6.25 5h3.5",
  /** A file that a note rests on. */
  source: "M4.5 2h4.75l3.25 3.25V13a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1ZM9 2v3.5h3.5M6 8.5h4M6 11h4",
  undo: "M5.5 3.5 3 6l2.5 2.5M3 6h6.5a3.5 3.5 0 0 1 0 7H7",
} as const;

export type IconName = keyof typeof PATHS;

export function Icon({ name }: { name: IconName }) {
  return (
    <svg className={`icon icon-${name}`} viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor"
      strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d={PATHS[name]} />
    </svg>
  );
}
