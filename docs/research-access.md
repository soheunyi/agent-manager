# Phone access to research on the Hub

The Hub starts with research disabled. This release provides no authorized copy source, so changing environment variables alone cannot expose the page. No grant or credential is issued at startup.

## Startup and shutdown

`server/hubResearchStartup.ts` composes the private page with the existing control listener. It needs all of the following.

- Explicit `AM_HUB_RESEARCH=1`, Hub mode and control enabled, the standard Hub phone settings from `scripts/hub.ts` with one trusted owner, and no registry override.
- The approved release with its separately built private page. The loader checks the private page against its inventory before opening the research stores.
- An owner-only directory `~/.config/project-atlas-research/` containing exactly two pre-provisioned private files, `grants.db` and `copies.db`. Keep these outside profile backups. Never replace them while running or restore them from backup.
- A one-use authorization for a [planned restart](#planned-restart).
- A trusted `openAuthorizedCopies` factory supplied in code. It must return the approved local copy store for the exact path or refuse. Only the store's synchronous read source reaches the handler.

If preparation fails, the ordinary control listener starts without a research route. The listener owns the two open stores until it stops. Neither the receiver nor a provisioning command is installed. Before activation, verify that the reader discards earlier content on a change of `X-Atlas-Research-Access`, even with the same copy version.

## Planned restart

**Production remains disabled.** The operator channel in `server/researchRestart.ts` is an interface. Only the disposable test supplies it. A real operator must independently authenticate the approved release, keep durable custody outside Hub recovery and exclude other starts, restores and writers throughout the handover. A file restored along with the Hub cannot establish continuity.

1. After a known clean stop, close the stores and checkpoint the registry. While the operator holds the stopped Hub, call `captureStoppedResearch` with the approved target release and phone settings. The operator must refuse retention unless the state is current and quiescent. Never capture after an uncertain stop or from recovered files. Resolve any sidecars through the owning database first. Never delete them to pass the check.
2. The operator retains one random ID and a digest. It binds the host and owner, release path, `REVISION`, `SHA256SUMS`, the entire stopped registry and both private databases, including file identities and change times. This covers revoked credentials, grant IDs and scopes, project epochs and opt-outs, including projects with no current grant. Even copying identical bytes to another file requires a fresh decision.
3. At the next planned start, call `claimStoppedResearch` **before** opening the profile or registry. The independent operator must atomically retire the pending record before returning it exactly once. Refuse on uncertainty, any intervening start or loss of the maintenance hold. A failed check, crash or failed listener start spends the attempt. Never replay a record or mint a replacement on the Hub.
4. Pass the returned in-process ticket as `restart` to `composeHubControl` for this start only. A missing or invalid ticket leaves control alone. The registry normally opens in WAL mode. After that open, compare its identity and all phone rows, including revocations, to the cold check. Recheck the private pair and release around opening, and verify that every existing grant still names the current project epoch. The first startup attempt takes the ticket, including on failure.
5. Release the maintenance hold after the startup decision. Ordinary reads use the existing local gate, grants and copies. They need no operator round trip or online laptop. Phone or grant revocation still blocks subsequent reads.

**Upgrade check.** `scripts/check-hub-upgrade.ts` reconstructs the supported LaunchAgent from `hubEnvironment` and enrollment pins. Adding `AM_HUB_RESEARCH` to the plist, even as `0`, currently fails that comparison. Leave the variable absent. A supported rollout needs a reviewed installer and upgrade check that agree on the independent expected setting, a trusted cold-start channel before profile reservation, and the approved provider. No change here installs these or authorizes recovery.

## What it decides

The Hub will hold copies of research that only the owner may read from a phone. The access that exists today cannot express this:

- A phone credential opens the read-only status page.
- A machine grant lets a phone see, message, stop and approve agents on one machine ([access boundaries](hub-access.md#access-boundaries)).

A research grant is a third permission. It names one phone credential, one project and one scope. Without it the answer is no. The other permissions give no research access, and a research grant gives no other permission.

| Scope | Allows |
|---|---|
| `read` | Read the copy and the conversation of this project |
| `assistant` | Also send a request that can start the assistant |

**Neither scope allows a compute job.** That is a separate decision about one exact job.

## Who gets which part

`server/researchAccess.ts` has three parts. Give each side only its own.

| Part | For | Can |
|---|---|---|
| `ResearchGrants` | The code that starts the server | Opens the file |
| `ResearchOwner`, from `researchOwner()` | A desktop page behind the control token, or a command of the local account | Grant, revoke, list |
| `ResearchGate`, from `researchGate()` | The routes for the phone | Check. It has no way to grant |

```ts
const sources = settings.on ? {
  grants: new ResearchGrants(settings.file),
  registry: registry.getDatabase(),             // with the phone credentials
  projectEpoch: (id) => copies.epochOf(id),     // null: not on the Hub now
} : null;                                       // null: every answer is no
const owner = sources && researchOwner(sources);
const gate = researchGate(phoneConfig, "https://<hub-dns>:8443", sources);

// In a route. The route, not the request, says which scope it needs.
const call = { headers: req.headers, remoteAddress: req.socket.remoteAddress };
const sent = gate.enter(call, { project, scope: "assistant" }, (permit) => requests.store(body, permit));
if (!sent.ok) return reply(sent.status);

// Later. First record the step under the permission, then do it.
const marked = gate.resume(request.permit, () => turns.markStarting(request.id));
if (marked.ok) await startTurn(request.id);
```

## Revocation and removed projects

Each check locks the registry, then the grant file, and only then looks. Both stay locked until `act` is done. So the end of a grant, of a phone credential or of a project comes either before the check, and `act` does not run, or after `act`.

- **Phone:** this holds for each way to revoke a credential, also from another process, because the credential is a row in the locked registry.
- **Project:** `projectEpoch()` says if the Hub has the project now. A removed project is closed for the list, for requests and for waiting work. It must give a new ID each time the project is added. So an old grant does not count again, also if the project ID is the same.
- **Change the projects in the server process,** or inside `owner.change()` if another process does it. Otherwise the change is not in this order.
- Each check also deletes the grants of a revoked phone or a removed project. Call `owner.change(() => {})` after each such change, so that this does not wait for the next check.

If `projectEpoch()` does not know the answer, it must throw. Null deletes the grants.

**One unknown project stops all.** Each check looks at every grant, so until this project has an answer, no phone can read any project, and `owner.change()` and `owner.grant()` fail. `owner.revoke()` still works. Revoking the grants of the unknown project also opens the others again. So answer from stored state on this computer, and not from a connection.

## Rules for the code that uses it

- **Inside `act`, only read or store.** It is short and ends before it returns. Read the body before `enter()`, and begin no transaction on the registry.
- **Start nothing inside `act`:** no process, network call, SSH or timer. The gate refuses an async function before it starts. If another function returns a promise, the gate throws, but that work goes on, also after a revocation. If it returns nothing, the gate does not notice. This is a duty of the calling code.
- **An effect comes after the check.** A revocation between `markStarting` and `startTurn` does not stop that one step.
- **Keep the permit with stored work,** and call `resume()` before each later step: a turn of the assistant, and each event of an open stream. A grant that was revoked and given again has a new ID, so the older work stays stopped.
- **`resume()` is not a sign-in.** Use it only with a permit that the server stored. Never take a permit from a request.
- A turn that already runs does not stop by itself. Stop it when the next `resume()` says no.
- An exception means that nothing was decided. Answer with an error, and do not repeat `act` if it can have run.
- Do not show `reason` to the phone. "grant" is also the answer for a project that does not exist.
- Keep the other rules of the phone routes: no credential in an address, `no-store`, and the cookie only from the sign-in page.

## The private page

`server/researchEntry.ts` answers under `/phone/research/` on the listener of the control page (port 8443). It needs a research grant and no machine grant. A machine grant alone opens nothing there, and the page never leads to the control page.

| Address after `/phone/research/` | Answer |
|---|---|
| nothing | The page, or the sign-in form |
| `assets/...` and other files of the page | The file, only for a phone that can read a project |
| `api/projects` | `{"projects": [project IDs]}`, only those that this phone may read |
| `api/projects/<project ID>` | The overview, as the source gives it, with its version in the `ETag` header |
| `api/projects/<project ID>/items/<item ID>` | One item of that version. The request needs `If-Match` |

- Only GET works. 401 means sign in again, 403 no access, 404 not there or no complete copy yet, 412 a newer copy arrived, 428 no single version in `If-Match`, and 503 not available now.
- Each read checks the grant and the epoch of the project. A text with another epoch is not sent.
- **Sign-in** uses the existing form and cookie. It sets the cookie only if the phone can read a project now. A cookie does not renew itself.
- The cookie is the one of the status and control pages. Signing in here with another credential replaces it there too. What each page allows does not change.
- Nothing is cached. No address has a credential, and the page gets none.

**An item always belongs to the overview on the screen.** One grant covers many copies of a project, and an item keeps its ID in all of them. So the page sends back the version of its overview:

```ts
const overview = await fetch(`api/projects/${project}`);
const version = overview.headers.get("etag")!;            // keep it with this overview, in memory
const item = await fetch(`api/projects/${project}/items/${id}`, { headers: { "If-Match": version } });
if (item.status === 412) offerRefresh();                  // keep what is shown, and say that a newer copy is there
```

Send the value as it came, with its quotes. After 412, load the overview again and drop all items of the old one. Do not mix them, and do not repeat the request with the new version alone.

**A newer copy or a new access.** A phone that was offline can miss that its access ended and was given again. Then the next answer looks like an ordinary newer copy, or like no change at all. So every answer about a project that the phone may read has `X-Atlas-Research-Access`, with 64 lowercase hexadecimal digits. This includes 404, 412 and 428.

- It stays the same through new copies. It changes if the access was revoked and given again, if the project was turned off and added again, or if the scope changed.
- Keep it with the overview, in memory. **If another value comes, drop all that is shown of this project first,** and then load the overview again. Do this also if the `ETag` is the same.
- The list of projects, the page, its files, a sign-in and 503 do not have it. Nor does any refusal (401, 403).
- It is a hash of the ID of the grant. It is no credential, and the Hub does not read it from a request.

**To connect it,** pass it to the existing start. Without it, the address does not exist.

```ts
const research = researchEntry({ config: phoneConfig, registry: registry.getDatabase(), grants, source, page });
const hubControl = startHubControl(phoneConfig, registry.phoneCredentials, research);
```

`researchEntry()` throws if the proxy settings do not fit. Catch this and start without it, so that the control page still works.

**The read source** (`ResearchReadSource`) is the part that stores the copies. `projectEpoch`, `overview` and `item` read only stored state and are not async. Each text is JSON that was prepared for export **before** it was stored, with the epoch of its project and the version of its copy. `item()` gets the version and answers `"changed"` if it is not the current one. Replace a copy in one transaction, so that `overview()` and `item()` never see half of it. Two different copies must not have the same version. The entry does not look inside the JSON. Do not connect `readResearchSource()` from `server/researchSource.ts`: its texts are the originals.

**The page** (`ResearchPage`) is a build with the base `/phone/research/`. Read it once at the start and pass the HTML and each file with its type.
- Scripts and styles must be files. The policy refuses inline ones, except for style attributes, which formulas need.
- Use `fetch` with the paths above, without a query. Put no credential and no research text into the storage of the browser.
- Item IDs have small letters, digits and hyphens, at most 100.
- On 401 or 403, load `/phone/research/` again. It shows the form.

## Checks for each request

1. The connection comes from the proxy on this computer, to the exact private host and port.
2. Tailscale names the one owner. With two trusted accounts the gate does not start, because a grant names a phone and not the person who holds it.
3. An `Origin` header must be the page itself. An assistant action needs this header and `X-AM-Research: 1`. The cookie also reaches other ports of this host, so it is not enough.
4. `PhoneCredentialStore.verify()` accepts the phone credential.
5. A stored grant covers this phone, this project as it is now, and this scope.

Steps 4 and 5 happen under the locks.

## The file

Use a file of its own in a private folder, outside `~/.config/agent-manager/hub`. Do not add the table to the Hub registry or to `devices.db`. The later pairing refuses a registry with an extra table (`server/offlineHubIdentity.ts`).

- It stores the grant ID, the phone credential ID, the project ID and its epoch, the scope and the time. It has no token, name, account or research text. A revocation deletes the row.
- The store refuses a file that is not its own, without a change to it. It also refuses a link, and a file or folder that others can read.
- **Do not restore an old copy of this file.** It could bring back a revoked grant. After a loss start with an empty file and grant again.

## Limits

- No function makes a revoked phone credential valid again, but a restored older registry could. Its grants come back only if no check ran and nobody called `owner.change()` since the revocation.
- Each check holds the write lock of the registry for a moment. Other writers wait, and the check fails if the registry stays busy for 5 seconds. Measure this before live use.
- A grant has no end date.
- The page can keep text that it already showed. A revocation stops the next request, not what is on the screen.
- It does not protect against another program of the same account on the Hub, because that program can change the file.
- Not tested: a real iPhone, a real proxy and a busy Hub.
