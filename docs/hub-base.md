# First installation on a home Mac

This is phase 1 of the [hub plan](hub-plan.md). The phone shows the hub's own state.
Laptop agents will appear only after machine reporting is configured in a later phase.
Use an unused macOS account with no existing Agent Manager installation. Keep the
laptop server running. Never copy its token, registry or chat directories.

For an existing Hub, use the [offline upgrade checks](hub-upgrade.md).

## Prepare the release on the laptop

After review and merge, check out the approved revision and run
`scripts/package-hub.sh`. It builds a clean Git archive of HEAD. Transfer only
the resulting archive over an authenticated connection, verify its SHA-256
against the laptop output and extract it into a new permanent directory on
the hub. Check the REVISION file. All builds and tests stay on the laptop.

## Check the hub

Use a logged-in, non-root macOS account. Enable FileVault, connect AC power,
disable idle system sleep on AC, and keep the lid open. The display may sleep.
After a reboot, unlock the encrypted disk and sign in again. A user LaunchAgent
cannot run before login. Keep an empty herdr server available for later relay.
Use Node 24.2 or newer with npm. Install Tailscale on the laptop, hub and phone
and sign into the same private tailnet. Use a personal device identity on the
phone. The trusted login is the phone user's Tailscale account email.

From the extracted directory on the hub, install runtime dependencies and
run the read-only preflight with your account in place of the example.

```sh
npm ci --omit=dev --ignore-scripts --no-audit --no-fund
node scripts/hub.ts check you@example.com
```

The check expects both loopback ports free, an online Tailscale device with a
DNS name, an active login session and a fresh installation. It does not change
sleep settings, credentials, network routes or services.

## Start only after deployment approval

Run `scripts/restart-server.sh --hub-install you@example.com` once on the hub.
This separate path creates a per-user LaunchAgent, verifies that its process
owns both loopback listeners and leaves the laptop server alone. The plist
points to this release directory and the current Node binary. Keep both in place.
An existing token, registry or plist blocks installation. A failed launch can leave a
new registry. Inspect it before retrying and preserve any data.

The hub control page stays on 127.0.0.1 port 7777. Its startup URL is discarded
to avoid persistent logs. On the hub itself, use your local browser to open
`http://127.0.0.1:7777/?token=<local-control-token>` using the hub account's
private token from `~/.config/agent-manager/token`. Keep this URL private.
In Phone access issue a separate credential with sensitive details disabled.
Use a secure channel to transfer that credential to the phone.

## Publish only the read-only listener

Check `tailscale serve status` first. Reserve a dedicated HTTPS origin. Stop
if an existing route would be replaced or public access is enabled. Follow
[Tailscale Serve](https://tailscale.com/docs/reference/tailscale-cli/serve)
to configure private HTTPS after approval. Do not enable Funnel or serve 7777.

```sh
tailscale serve --bg --https=443 http://127.0.0.1:7778
tailscale serve status
```

On the phone open the HTTPS address shown by Serve with `/phone/` appended.
Only the configured host and trusted Tailscale login reach the sign-in page.
Enter the phone credential. The browser sends it as a bearer header on a GET
with `X-AM-Phone-Sign-In: 1`. The response sets a Secure, HttpOnly, SameSite
Strict cookie for /phone for 24 hours. The credential itself remains valid
until revoked. Refresh to see changes. Verify a different account is denied,
revoke the credential from Phone access and verify refreshing requires sign-in.
Issue a fresh credential for normal use. This sign-in is opt-in through
`AM_PHONE_BROWSER_SIGN_IN=1`, mandatory identity checking and a nonempty
trusted login list. Existing phone clients continue to work.

## Roll back

Remove the dedicated Serve route first with `tailscale serve --https=443 off`
and verify the status. Revoke phone credentials. Stop this service with
`launchctl bootout "gui/$(id -u)/local.agent-manager.hub"` and move
`~/Library/LaunchAgents/local.agent-manager.hub.plist` outside LaunchAgents.
Keep the private registry and release for recovery. Do not run the laptop
restart workflow on the hub.
