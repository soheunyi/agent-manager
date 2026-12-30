/** What is left of a draft once it was sent: words written while it was on its way. */
export const leftOf = (now: string, sent: string): string => (now.startsWith(sent) ? now.slice(sent.length).trimStart() : now);
