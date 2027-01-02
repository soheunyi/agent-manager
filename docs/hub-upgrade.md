# Check a staged Hub upgrade offline

Run this before planning a switch. It works without the Atlas API. It does
not install anything, contact the network, open the registry, read the token,
or run launchctl. It cannot authorize a switch, migration or rollback.

## Check the source runtime separately

The service check below tests the Hub installation only. Before any offline
registry transfer, run this separate probe **on the source laptop** with the
exact Node executable planned for source commands. Keep a verified executable
available for rollback.

```sh
"$SOURCE_NODE" scripts/check-hub-upgrade.ts --source-sqlite
```

This mode takes no observations or profile. It copies an attached in-memory
SQLite database and restores it into a named database inside a transaction.
Exit 0 confirms only those operations on that executable. Exit 1 blocks
source preparation, cutover and rollback until a compatible executable passes.
Exit 2 indicates invalid arguments. A version number alone is insufficient.
A local Node 24.23.0 build passed while a 25.9.0 build lacked both methods.

| Commands in `scripts/hub-machine-registry.ts` | Dependency on SQLite serialization |
| --- | --- |
| `prepare`, `inspect`, `pair`, `pair-hub`, `directory-copy` | The generation helpers require both methods on the machine preparing or inspecting images. |
| `hold-source`, `cancel-source`, `offer-source`, `seal-source`, `release-source`, `restore-source` | The source cutover checks require both methods. Restore also needs named deserialization. |
| `source-status` | Reads writer status without the image helpers. |
| `reserve-hub`, `activate-hub`, `reject-hub`, `install-workstreams`, `retire-hub`, `retirement-receipt` | These receiver paths use the exported projection, files or SQLite backup. They do not require these two methods. |

### Rehearsed runtime combination

Two operator rehearsals used disposable profiles on one laptop. Node 24.23.0
handled the laptop backup, preparation, `pair-hub`, directory export, hold,
offer, seal and restore. Node 25.9.0 handled the Hub checkpoint, verification,
recovery, reservation, activation, workstream installation, retirement and
receipt retrieval with the enrollment pin. An acknowledged edit survived
rollback. These were synthetic runs from checkout `42e6d359`. They did not
exercise a packaged release or a live Hub.

Keep the Hub service runtime and the source executable separate when needed.
The probe cannot verify backups, transfer authority, data compatibility or
recovery. Rehearse the [offline transfer and return](hub-access.md) separately.

## Private phone package

The packaging script builds `dist/web` and `dist/phone-research` separately.
The release inventory includes `vite.phone-research.config.ts`, the private
HTML and the generated scripts, styles, fonts and font licenses. Never copy
the private page into the ordinary site or expose the package directory.

After authenticating the archive and checking the release, a future caller
can use `loadResearchPage(canonicalReleaseRoot)` from `server/researchPage.ts`.
It returns the HTML and a map keyed by exact names relative to
`/phone/research/` for the `ResearchPage` interface. Loading fails closed
on missing, mismatched, unsafe or extra private assets. An older service
release with no phone build remains usable for service rollback. It cannot
supply the private page. No listener or grant is enabled by packaging.

## Service check inputs

1. Use a trusted copy of the checker and its sibling modules from the approved
   revision. Verify the archive SHA-256 independently against the builder's
   output before extracting it into a new, private directory. Keep the prior
   directory and its runtime dependencies intact. The new package must include
   SHA256SUMS. Prepare its production dependencies separately as in
   [First installation](hub-base.md). Never run the first-install command over
   an existing profile.
2. Use the logged-in Hub owner and the same Node executable as the service
   (24.2 or newer). Use absolute canonical paths without links. Keep a private
   copy of the unchanged LaunchAgent outside both releases, the profile and
   LaunchAgents. Keep all files stable while checking. Have an independent
   backup and recovery plan for state.
3. Supply expected identities and locally observed facts on standard input
   (JSON up to 64 KiB). Pin both full commits from independent release records.
   Use the account home, expected host (device.tailnet.ts.net), trusted login
   email and existing control setting. Confirm the account and HOME independently.
   An existing installation must match the process home. A fresh result applies
   only to the supplied directory and cannot rule out an installation elsewhere.
   Use a private input file. Never include tokens, database contents, raw
   process dumps or extra environment variables.

If the LaunchAgent has `AM_HUB_LOCAL_ENROLLMENT`, supply its independently
verified Hub reporter fingerprint as `installed.localEnrollment`. For
`AM_HUB_RETURN_ENROLLMENT` also supply the distinct laptop fingerprint as
`installed.returnEnrollment`. Use [independent enrollment records](hub-access.md)
and 64 lowercase hexadecimal characters per fingerprint. Never copy a value
from the plist being checked or supply a credential. Omit fields for absent
settings. A missing, extra or mismatched pin blocks the upgrade. Do not
enable a relay or remove an existing pin to pass this check.

After transfer, a mounted Hub can also have the following three settings.
They remain unsupported by this checker until the operator can supply all
three independent expectations from the approved transfer records.

| Setting | Required independent expectation |
| --- | --- |
| `AM_HUB_DIRECTORY_IMAGE` | Absolute private path of the approved directory projection on the Hub |
| `AM_HUB_DIRECTORY_SHA256` | SHA-256 of the exported directory projection |
| `AM_HUB_WORKSTREAMS_SHA256` | SHA-256 of the paired workstream generation |

Preserve those settings and stop for review. Reading the expected values
from the LaunchAgent under inspection would not verify them.

Example with invented values for a Hub with local enrollment and control enabled

```json
{
  "home": "/Users/example",
  "installed": {
    "directory": "/Users/example/releases/prior",
    "revision": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    "host": "hub.example.ts.net",
    "login": "owner@example.org",
    "control": true,
    "localEnrollment": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "savedPlist": "/Users/example/backup/hub.plist"
  },
  "service": {
    "label": "local.agent-manager.hub",
    "pid": 1234,
    "directory": "/Users/example/releases/prior",
    "args": ["/opt/example/bin/node", "server/main.ts"]
  },
  "listeners": [
    {"address":"127.0.0.1","port":7777,"pid":1234},
    {"address":"127.0.0.1","port":7778,"pid":1234},
    {"address":"127.0.0.1","port":7779,"pid":1234}
  ]
}
```

Use the loaded job's exact label, PID, working directory and argument vector.
List **all** its TCP listeners plus every listener on 7777–7779 regardless of
owner, once per socket. With control disabled expect only 7777 and 7778.
If the job is down, supply `service: null` and any remaining listeners.
For a confirmed empty home use null for both installed and service, and an
empty listener array. Omit unavailable observations instead of guessing.

```sh
node scripts/check-hub-upgrade.ts "$STAGE" "$APPROVED_COMMIT" < observations.json
```

| Exit | Meaning and next step |
| --- | --- |
| 0 | Hub service passed offline checks only. Transfer remains unchecked. Complete the live checks below. |
| 1 | Blocked or unsupported layout. Investigate the reported step and preserve the prior installation. |
| 2 | Unknown. Supply missing evidence or resolve access, format or service problems. |
| 3 | Fresh layout with no detected profile, job or listeners. Use the separate first-install checks. |

The checker uses macOS `/usr/bin/plutil` with standard input to compare
standard UTF-8 XML or binary LaunchAgents. Dictionary order and formatting
may differ. Every field, value, type and argument order must match the
bootstrap configuration plus the supplied pins. Custom keys, ambiguous
XML and other formats need manual review. The saved backup must match the
original **byte for byte**, even if reformatting would preserve its meaning.
Keep both releases, checked subdirectories, profile and LaunchAgents folders
owned by the operator without group or other write access. The same rule
applies to checked files, including the inventory and runtime dependencies. It checks only
owner, permissions and file metadata for the registry and token. It checks
the inventory against extracted bytes, selected runtime helpers, web entry
points and release-local ws files and version. Older fallbacks without a
checker or inventory get structural checks only. For example, a nonempty
but damaged server file can pass in a legacy release. Before relying on
rollback, compare all installed files including built web assets with an
independently authenticated prior archive and rehearse recovery. Exit 0
cannot establish that rollback works. An inventory does not authenticate a build, detect
extra files, verify npm package contents or prove that a process will start.

## Remaining live checks

Independently confirm the machine, owner, running revision, loaded environment
and complete socket observations immediately before any approved cutover.
Verify FileVault, AC and sleep settings, private Tailscale Serve routing,
identity rejection and read-only phone access. Confirm health and expected
control exposure. Verify backups, data compatibility and a rehearsed return
to the prior release and plist with a single writer. Stop if any evidence
is stale, access is unavailable or recovery is uncertain. This check makes
no decision about registry transfer or other migration phases.

## Reproduce with a local package

From a committed checkout with test dependencies, run
`bash scripts/package-hub.sh`, then
`AM_TEST_HUB_ARCHIVE="$PWD/dist/hub-$(git rev-parse HEAD).tar.gz" npm test -- test/hub-upgrade.test.ts`.
Use only a trusted local build. Tests extract to a disposable home, copy
the checkout's ws and simulate service observations. With no archive the
same tests use the Git packaging inputs and small synthetic web assets.
