# The research page on the phone

Status on 1 Jan 2027: built and tested with an invented server. Nothing serves it yet.

The page reads one copy of a project from the Hub: CURRENT, History and Notes. It only reads. It has no assistant, no sign-in of its own and no way to the control page.

## Build it

```sh
npm run build:phone-research
node scripts/verify-phone-research-browser.mjs   # PHONE_RESEARCH_SHOTS=<folder> saves pictures
```

The build goes to `dist/phone-research`, with the base `/phone/research/`. `index.html` is the page. Every other file has the name that the server must give it after this base. The normal build, the preview with invented data and this build do not contain each other.

Types of the files: `.js` is `text/javascript`, `.css` is `text/css`, `.woff2` is `font/woff2`, `.woff` is `font/woff`, `.ttf` is `font/ttf` and `.txt` is `text/plain`. Scripts need the right type, because the server sends `nosniff`.

Chrome sends an `Origin` header with the scripts, styles and fonts, also from the same address. So the private address must be exactly the one that the entry expects, with its port.

The page works under this policy:

```
default-src 'none'; script-src 'self'; style-src 'self'; style-src-attr 'unsafe-inline'; font-src 'self' data:; img-src 'self' data:; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'
```

## What the source must give

`shared/phoneResearch.ts` has the types and a check for both texts. The writer of the copies can use the same check (`readOverview`, `readItem`) in its tests.

**Overview,** from `GET api/projects/<project ID>`:

```json
{
  "format": 1,
  "project": "5f0c1a52-7c1e-4b0a-9a7e-0d6f2f1c9b11",
  "title": "Tide gauges",
  "copy": {
    "copiedAt": 1935000000000,
    "omitted": 0,
    "current": true,
    "records": [
      { "id": "record-4be1", "title": "Correct for air pressure first", "date": "2031-05-12", "significance": "major", "superseded": false }
    ],
    "notes": [{ "id": "note-91c0", "title": "Cold nights" }]
  },
  "sync": { "laptopSeenAt": 1935000600000, "stale": { "reason": "away", "since": 1935000600000 } }
}
```

**Item,** from `GET api/projects/<project ID>/items/<item ID>`, for `current`, a record or a note:

```json
{ "format": 1, "id": "record-4be1", "text": "Markdown, already cleared for the phone" }
```

| Field | Rule |
|---|---|
| `copy` | Belongs to the version in the `ETag`. It never changes under the same version. |
| `sync` | What the Hub knows now. It can change while the version stays, so that a silent laptop does not make the texts look old. Put it together with the stored copy when the overview is read. |
| `copiedAt` | When the laptop had read the whole copy, in ms. |
| `laptopSeenAt`, `since` | In ms, by the clock of the Hub. `null` if the Hub never heard from the laptop. |
| `stale` | `null`, or why the copy may be behind. `away`: no recent word. `incomplete`: a newer copy did not arrive whole. `off`: the laptop does not send this project any more. |
| `omitted` | The number of files that the laptop left out. The page says it, but not which ones. |
| `title` | Plain words, cleared like the texts. Marks for bold or code are left out, and a formula shows as it was written. An empty title of a note shows as "Untitled note". |
| `significance` | `major`, `standard`, `minor`, or `null` for a record without a label. |
| `id` | Small letters, digits and hyphens, at most 100, each one once. `current` is only for CURRENT. |

**All fields are required.** An overview with a missing field or an unknown value is not shown, and the page says that it cannot read the copy. Extra fields are dropped and never kept. **The page does not look for private paths.** It shows each text as it comes, so the writer must clear titles and texts first.

## What the page does

| When | Then |
|---|---|
| It opens | It asks for the projects, then for the overview of the first one. With more projects, it also asks for their overviews, because the list has only IDs. It keeps only their titles. |
| A text is opened | It asks for this one text, with the version of the overview in `If-Match`. CURRENT counts as opened while History shows. |
| 412 | What is on the screen stays. Texts that were not loaded wait. The page offers the newer copy, and only the user changes to it. |
| The newer copy is shown | All texts of the old one are dropped. Those that are open are loaded again. |
| The page comes back to the front | It asks for the overview once. A newer copy is offered, not put in. There is no timer, because each request locks the registry for a moment. |
| Another project is chosen | The old project is dropped at once, and a late answer for it is ignored. |
| 401 or 403 | Everything is dropped, and open requests stop. A link opens the page again, where the server can show its form. |
| 404 for a project | Its texts are dropped. The page says that there is no complete copy. |
| No answer, or 503 | What is on the screen stays, with a line that says so. |

Research text is only in the memory of the page: not in the storage of the browser, not in the address and not in the title of the tab. Formulas load their own files when the first one is shown. If that fails, the page shows the formula as it was written.

## Limits

- The preview in `web/src/hubPhone` is still separate. It has invented data and the conversation.
- A file or a record that a text links to is only a name.
- Not tested: a real iPhone with Safari and VoiceOver, the real proxy, and real copies.
