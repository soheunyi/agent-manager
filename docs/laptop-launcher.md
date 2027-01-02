# Laptop fallback after cutover

Use this manually on the laptop only after a verified cutover. It requires the sealed local profile and a project index saved before suspension. A connection failure never starts this mode. It does not run the normal server, contact the Hub, transfer authority or update the index.

## Build both parts

Run in the trusted checkout with the existing Node and package dependencies.

```sh
npm run build:fallback
node scripts/build-laptop-launcher.ts
```

The first command builds the page in `dist/laptop-fallback`. The second builds a standalone Node entry beside it, outside the served directory. The build checks the modules retained after removing unused imports. Use only this entry. The shared TypeScript sources also reference ordinary server code.

## Start explicitly

Use a private, unrecorded interactive Mac terminal. Obtain the machine ID, profile generation and minimum acceptable index generation from the operator's laptop capture record, and the hold ID from the sealed cutover receipt. Do not fill them in from the index being checked. The canonical home of the local account fixes the profile directory. The minimum is the persisted index generation, not its source counter.

```sh
node dist/laptop-launcher.mjs --start "$MACHINE_ID" "$PROFILE_GENERATION" "$MIN_INDEX_GENERATION" "$HOLD_ID"
```

Use the address shown on the terminal. The single IPv4 loopback listener accepts `localhost:7777` and `127.0.0.1:7777`. A busy port stops startup. The launcher shows a fresh key directly on the controlling terminal's alternate screen. Enter it in the page's password field. Press Enter in the terminal to hide it, or wait 60 seconds. The key never goes to stdout, stderr, a file or a URL. Do not use a terminal recorder or save the key in a password manager.

The page keeps the key in memory. Reloading forgets it. On reconnect, the page waits for both the health check and the project list before allowing requests. A pending save cannot use a replacement key. Check any unsaved text and use Try again to retry. If needed, save any edits, stop with Ctrl-C and restart to get a new key. Any observed seal loss, seal replacement or index change stops access for this run. Preserve unsaved text and verify the cutover and index before restarting. Never start a registry writer to work around a refusal.

## Scope

The page and the fallback API share one listener. The only research edit is a requested Notes save with a matching revision. History stays read-only. The fallback handler still checks requests to view or open a project file.

The separate `POST /api/fallback/open-app` action requires the same origin, the current bearer key and a JSON body of at most 128 bytes. The only field is `app`, with value `codex`, `claude` or `agy`. The launcher checks the pinned profile again before asking macOS to open that app by bundle ID. It passes no project, conversation, URL or message. The app can restore its own windows. The matching buttons belong to the page change.

Generate one UUID with `crypto.randomUUID()` on each click. Send exactly one `X-Atlas-Open-Id` header and keep that ID for every attempt of that click. A missing, repeated or malformed header returns 400 (`invalid_open_id`). The launcher reserves the ID for the life of the current key before invoking macOS. A repeated request returns 409 (`open_already_requested`), including when the first result was lost, is still pending or reported an error. If the macOS opener reports an error after invocation, the launcher returns 503 (`app_open_uncertain`). A timeout can occur after macOS received the request. Check whether the app opened before trying again. Never retry automatically with a new ID. Only a new user click starts another request.
