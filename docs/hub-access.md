# Scoped hub control

These changes are opt-in. Prepare the [read-only hub](hub-base.md) first.
Use only after the operator approves deployment. Keep port 7777 private to
the desktop Mac. Never expose these services with Funnel.

## Access boundaries

The desktop control token is valid only on the desktop listener. Phone
credentials come from the existing Phone access page. Each phone needs a
separate explicit grant for each machine. A grant permits viewing its
reported status and sending, interrupting or approving a turn on that
machine. Do not grant this to a read-only device. A machine token may
report only that machine's state and collect its own commands. It cannot
see the phone page, change grants or select commands for other machines.

On the hub set `AM_HUB_CONTROL=1` in the LaunchAgent EnvironmentVariables
before the next approved start. Keep the existing hub identity settings.
The additional loopback listener on 7779 must have a dedicated private
Tailscale Serve HTTPS port 8443 on the same DNS host. Verify the port is
unused and the machine has no public routes before setting it up.

```sh
tailscale serve --bg --https=8443 http://127.0.0.1:7779
tailscale serve status
```

Both endpoints require the configured login identity and exact host.
The phone signs in on port 443 at /phone/ and opens
`https://<hub-dns>:8443/phone/control/` in the same browser. The Secure
cookie is host-only and scoped to /phone, and cookies are shared across
ports on a host. Reserve this host for trusted services. The existing
read-only listener does not accept commands. Phone commands also require
the exact HTTPS origin, a custom request header and a JSON body.

## Enroll and revoke

Use the local hub account. Replace the placeholders below. The credential
ID is the phone's UUID, never the phone token. Use the ID from the local
Phone access credentials list. The new device file contains one random
secret and is created exclusively with mode 0600. Transfer it once over
an authenticated private channel, keep it on that machine outside the
checkout and remove the temporary hub copy. No device token goes into a
URL, the LaunchAgent or Git.

```sh
node scripts/hub-access.ts enroll laptop /private/path/new-device-file
node scripts/hub-access.ts grant laptop PHONE_UUID
```

On the laptop use the release with runtime dependencies installed and
the existing local herdr server. The reporter runs in the foreground.

```sh
node scripts/hub-node.ts HOST.tail.ts.net laptop /private/path/device-file
```

The hub stores only token digests, grants, last reports and action audit
data in the private hub/devices.db file under the manager configuration
directory. Command text is cleared on claim or expiry processing. Only
the hub clock determines freshness. Refresh the control page for receipts.
The reporter polls every five seconds, backs off during outages and sends
the latest state on reconnect. A missing report for 45 seconds marks the
machine offline. A machine going offline does not mark agents stopped.
Commands expire after 30 seconds. The hub never replays claimed commands.
An uncertain outcome requires checking the pane before another attempt.

Only panes with a stable session and state sequence are controllable. A
send requires an idle, readable composer without a draft. Stop turn sends
one interrupt. To enable the optional approval button on a trusted machine,
pass `--share-approval-prompts` to the reporter. This sends the text of a
recognized Codex one-time command request to the hub and authorized phones.
Leave it off for sensitive sessions. Text filtering cannot guarantee secret
removal. Only a user-confirmed click on an unchanged, focused one-time
choice sends Enter. Other prompts require the native interface. The
reporter rechecks session, revision and prompt before acting. Terminal
changes between that check and input cannot be excluded by the herdr API.

Remove control for one phone or invalidate the device and all its grants
from the hub with the following commands.

```sh
node scripts/hub-access.ts revoke laptop PHONE_UUID
node scripts/hub-access.ts remove laptop
```

Revoking the underlying phone credential also denies subsequent requests
and prevents delivery of unclaimed commands. Already claimed commands can
still run. To disable control, stop the reporters, remove the dedicated
Serve mapping with `tailscale serve --https=8443 off`, remove the control
flag and use the approved hub service restart procedure.
