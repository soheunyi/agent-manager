# Phone view of the Hub: preview and design notes

Status on 1 Jan 2027: a preview with invented data. It has no server, no sign-in and no assistant, and the normal build does not contain it. The decisions behind it are in the Project History of the user.

## Look at it

```sh
npm run dev:fixture        # then open http://127.0.0.1:4173/hub-phone.html
```

The bar at the top chooses a state. `?scene=stale` in the address opens one directly.

```sh
npm run build:fixture && node scripts/verify-hub-phone-browser.mjs
```

The check runs headless Chrome at iPhone sizes. `HUB_PHONE_SHOTS=<folder>` saves pictures.

## What it promises

| Part | Behavior |
|---|---|
| Copy | Always shows when the last complete copy was saved. A newer incomplete copy never replaces it, and the page names what is missing. |
| Laptop | After 15 minutes without a sign of the laptop, the page says when it was last seen. |
| History | Confirmed. CURRENT.md first, then the dated records. A linked file is only a name, because files are not copied. |
| Notes | Tentative, on a page of their own with a dashed edge. |
| First message | Only the button **Send and start assistant** starts something. Reading, a draft and the Return key do not. |
| Lost answer | The words stay. A second try has the same ID. The page does not say that nothing runs while it cannot know. |
| Main takes over | New messages pause. The page shows what Main gets, which jobs go on, and which submission must be checked before a new try. |
| Main took over | The conversation stays to read. An unsent draft stays to copy. |

`web/src/hubPhone/model.ts` has types for this preview only. Replace them with the shared interfaces when Project Atlas has defined them.

## Choices to confirm

1. The 15 minutes for "last seen" are a guess. Use the time at which the Hub received the last report, not the clock of the laptop.
2. No assistant can start without a complete copy.
3. Messages pause while Main takes over. The alternative is to pass them on to Main.
4. After Main took over, the page has no way to write to Main.

## Before real use

- **Keep the message ID outside of the page.** An iPhone can reload a tab in the background. The draft and the ID are then lost, and the same words would be a new message. Save both on the phone, or let the Hub keep the draft.
- The server must also refuse a second start with the same ID, and a second start for the same project. The page alone cannot promise this.
- Reading must need the grant of the owner. "Private to you" is only true once the server enforces it.
- Try it on a real iPhone with Safari: the keyboard, the safe areas, VoiceOver and larger text.

## Design notes: desktop shortcuts while the Hub is away

These notes are for a later step. Nothing of this is built.

**Goal.** When the Hub does not answer, `localhost:7777` still lets the user edit Notes, read History and open the desktop apps. Shared coordination is off.

1. **Say what is off, once.** One line at the top: "The Hub does not answer. Notes, History and your apps work. Messages between agents and workers wait." Do not show a dialog, and do not gray out the whole page.
2. **Shortcuts come from the laptop.** The server already builds the links (`server/open.ts`): a Claude session and a Codex thread open directly. Antigravity has no link to one chat, so its shortcut opens the project folder and names the chat.
3. **Keep a small list for this.** For Main and each connected chat: project, role, app, native session ID and the time of the last confirmation. Write it while the Hub answers. Show the time, because a connection can have changed on the Hub.
4. **A shortcut only opens.** It sends no message, changes no connection, starts no worker and claims no role. What the user writes in the native app is not coordinated by Atlas.
5. **Notes stay with the laptop.** They are saved in the project folder as now, with the same check for a change elsewhere. The next complete copy brings them to the Hub.
6. **No second writer.** Losing the connection never makes the laptop the owner of shared records. Buttons for shared actions say "Needs the Hub" and are not queued, unless a later decision defines a queue.
7. **Coming back is quiet.** The line goes away after the shared state is loaded again. Drafts stay.

Open questions: what to show when the list was never written, and if a chat that was connected on another device belongs in the list.
