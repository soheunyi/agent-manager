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
| Two times | Shows apart from each other when the last complete copy was saved, and when the laptop was last seen. |
| Copy | A newer incomplete copy never replaces it, and the page names what is missing. |
| Quiet laptop | A hint that later changes may be missing. It does not say that the laptop sleeps. |
| History | Confirmed. CURRENT.md first, then the dated records. A linked file is only a name, because files are not copied. |
| Notes | Tentative, on a page of their own with a dashed edge. |
| First message | Only the button **Send and start assistant** starts something. Reading, a draft and the Return key do not. |
| Lost answer | The words stay. A second try has the same ID. The page does not say that nothing runs while it cannot know. |
| Main takes over | New messages pause. The page shows what Main gets, which jobs go on, and which submission must be checked before a new try. |
| Main took over | The conversation stays to read. An unsent draft stays to copy. |

`web/src/hubPhone/model.ts` has types for this preview only. Replace them with the shared interfaces when Project Atlas has defined them.

## Rules of this preview

- No assistant can start without a complete copy.
- New messages pause while Main takes over. After that the conversation stays to read, and a draft stays to copy.
- The hint about a quiet laptop comes after 15 minutes. This number is for the demo only. Silence is not evidence that the laptop sleeps, and it never gives the Hub or anyone else authority. Real use needs the time at which the Hub received the last report, not the clock of the laptop.

## Required before live use

1. **A request identity that survives a reload.** An iPhone can reload a tab in the background. The preview then loses the draft and the message ID, and the same words would be a new message.
2. **Deduplication on the server.** The server must refuse a second start for the same request or project. The page alone cannot promise this.
3. **Access for the owner only,** enforced by the server, also for reading. "Private to you" is not true before that.
4. **A separate pilot database for website data.** An architecture audit of 1 Jan 2027 found that later pairing rejects a Hub registry with extra state. So copies, conversations and requests of the website must not go into that registry.
5. **A real iPhone with Safari:** the keyboard, safe areas, VoiceOver and larger text.

## Design notes: desktop shortcuts while the Hub is away

These notes are for a later step. Nothing of this is built.

**Goal.** When the Hub does not answer, `localhost:7777` still lets the user edit Notes, read History and open the desktop apps. Shared coordination is off.

1. **Say what is off, once.** One line at the top: "The Hub does not answer. Notes, History and your apps work. Messages between agents and workers wait." Do not show a dialog, and do not gray out the whole page.
2. **Shortcuts come from the laptop.** The server already builds the links (`server/open.ts`): a Claude session and a Codex thread open directly. Antigravity has no link to one chat, so its shortcut opens the project folder and names the chat.
3. **Keep a small list for this.** For Main and each connected chat: project, role, app, native session ID and the time of the last confirmation. Write it while the Hub answers. Show the time, because a connection can have changed on the Hub.
4. **A shortcut only opens.** It sends no message, changes no connection, starts no worker and claims no role. What the user writes in the native app is not coordinated by Atlas.
5. **Notes stay with the laptop.** They are not in the project folder. The Research Manager app and Atlas share one file for each project, `~/.local/share/research-manager/<key>/map.md`, and the key comes from the path of the folder (`mapPath` in `server/researchMap.ts`). Save there as now, with the same check for a change elsewhere. A complete copy must take this file in addition to the folder, and must name the project by its own ID, because the key differs on another computer.
6. **No second writer.** Losing the connection never makes the laptop the owner of shared records. Buttons for shared actions say "Needs the Hub" and are not queued, unless a later decision defines a queue.
7. **Coming back is quiet.** The line goes away after the shared state is loaded again. Drafts stay.

Open questions: what to show when the list was never written, and if a chat that was connected on another device belongs in the list.
