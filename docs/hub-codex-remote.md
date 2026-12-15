# Verify Codex remote access

Run this smoke test separately on the hub and the designated CPU server
after deployment approval. Do not run it on a Slurm login node. Use a
disposable Codex session with no private data. The hub needs a temporary
exception to the no-agents rule for a live test, or an actual emergency relay.
Until then the end-to-end result is unknown.

1. On the target host confirm the installed CLI offers `codex remote-control
   --help`. With authorization, start `codex remote-control start` and pair
   the phone using `codex remote-control pair`. Use the code privately and
   keep it out of logs and chat. The service may route traffic through OpenAI.
2. In the disposable herdr pane ask Codex to echo a new random phrase.
   From the same host run `node scripts/check-codex-remote.ts w1:p1`, replacing
   the pane ID. The command checks the existing local app-server via its proxy
   without reading turns, sending input, resuming the thread or starting a
   daemon. It reads the pane twice to reject a session change. Set
   `AM_CODEX_APP_SERVER_SOCKET` only when testing a specific existing owner.
3. A loaded session (exit 0) is a candidate. Not loaded (exit 1) means the
   selected daemon did not have the thread loaded. Unknown (exit 2) means
   the owner or pane could not be verified. None proves phone access.
4. On the phone locate that exact conversation by its phrase. Ask it to
   echo a second unique phrase. Verify the existing pane receives the second
   turn and the reply appears on both devices without opening another thread.
   Record host role, CLI version, host probe result and the two-way outcome.
   A new chat or a resumed copy does not pass. If the pane is unavailable,
   compare with a disposable daemon-started chat to distinguish an unsupported
   pane from a pairing failure.
5. End only the disposable session. If remote control was enabled solely for
   the test, stop it with `codex remote-control stop` after ensuring no other
   sessions depend on it. Leave pre-existing remote access unchanged.

## Interpreting a local probe

A Codex terminal and the desktop app can use different app servers on one
Mac. On a host with an existing authorized managed daemon, `codex --remote unix://`
connects a new terminal to that local daemon. In the two-Mac rehearsal a
synthetic terminal using this option received a second turn on the same
screen through the daemon. A separate native connection could read saved
turns while reporting the same live CLI thread as unloaded.

A probe only describes its selected server. A missing Herdr session ID
leaves the pane unverified. Do not pick a thread by matching a working
directory or title, infer that a writer stopped, or resume a second copy.
For mobile use, check the actual phone reply in the exact destination
conversation. Agent Manager web grants do not establish native access.
