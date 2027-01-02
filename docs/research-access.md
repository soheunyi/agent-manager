# Phone access to research on the Hub

Status on 1 Jan 2027: the grant store and the check exist, with tests. Nothing uses them. No route, setting, default file or command was added, and nobody has a grant. Connecting them needs its own change and the approval of the user.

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
