# Named actions on the hub

This optional extension of [scoped device control](hub-access.md) is
disabled without a private action list on the hub. Devices request a
name and a fresh UUID. They cannot supply commands or override an action's
arguments. A phone with a grant for that machine must explicitly approve
each request within five minutes. The phone can deny a request instead.
Open the control page and refresh to see pending requests.

## Configure on the hub

Use a regular, user-owned file at `~/.config/agent-manager/hub-actions.json`
with permissions 0600. Each machine and name pair must be unique. Only
configure actions whose full effect is acceptable to the person using the
phone. For example, use the following structure with your own verified values.

```json
[
  {"machine":"laptop","name":"check-pr","kind":"github.pr","repo":"owner/repository","number":1},
  {"machine":"laptop","name":"view-dashboard","kind":"browser.open","url":"https://example.invalid/dashboard"},
  {"machine":"cpu","name":"run-analysis","kind":"slurm.submit","alias":"cluster","fingerprint":"SHA256:replace-with-verified-host-key-fingerprint","script":"/path/to/approved.sbatch","sha256":"replace-with-lowercase-64-character-digest"}
]
```

- GitHub reads only a configured PR's status with the hub account's gh CLI.
- Browser access opens a fixed HTTPS page in the default local browser
  after approval. Use trusted, read-only destinations. The action does not
  click, type, submit, send, or copy out browser data. There is no automated
  browser write or generic URL action. Browser requests may follow redirects.
- A Slurm request uses the hub's pinned SSH connection to copy the specified
  file into a private temporary file, check its SHA-256 and pass the same
  bytes to sbatch. The remote host must supply a POSIX shell, mktemp,
  sha256sum and sbatch. Use a reviewed script with explicit paths, Slurm
  resources and an isolated experiment branch. The digest covers the batch
  script only. Pin any dependencies separately. No agent runs on the login
  node. Jobs can consume allocation time after approval.

## Request and review

From the enrolled machine, run
`node scripts/hub-action.ts HUB_DNS MACHINE TOKEN_FILE NAME REQUEST_UUID`.
Generate the lowercase UUID locally. Repeat that same command and ID to
read the status, including after a lost response. A new UUID means a new
request. An uncertain outcome means the operation may have happened.
Check the target before making another request.

The hub stores a private record of each accepted request with the machine,
name, action kind, configuration digest, timestamps, phone decision, state
and bounded result. Secrets, raw command output and browser URLs are not
stored in the audit record. A configuration change invalidates pending
approval. Removing a device cancels its pending requests. A claimed action
may finish even if the device disconnects or a grant is later revoked.

The approving phone sees the configured HTTPS address including the path.
Use paths that contain no secrets. The device sees only the action name,
kind and bounded status. Each machine can have eight pending requests and
10,000 recorded request IDs. At capacity, new IDs are refused. Old IDs
remain available for checking results, including after a client loses a
reply. Do not clear the audit table to make room, since it prevents repeats.

## Test the phone controls locally

Run `node scripts/verify-hub-browser.mjs` separately from `npm test`.
It uses a temporary browser profile, synthetic data and a loopback server.
It checks sign-in and control at four widths and simulates a denial.
The default is Google Chrome in /Applications on macOS. Set `CHROME_BIN`
to the full path of another compatible Chrome executable if needed.
