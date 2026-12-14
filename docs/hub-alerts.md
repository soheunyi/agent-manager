# Hub job watcher and phone notifications

The [hub installer](hub-base.md) sets `AM_HUB_MODE=1`. Other installations
keep their existing notification settings. The hub starts with no clusters
and no outbound notifications. To opt in, prepare a private file at
`~/.config/agent-manager/hub-alerts.json` before the approved service start.
Only the hub account may read or write it (mode 0600). It must be a regular
file. Replace the example values locally. Never commit the file.

```json
{
  "clusters": [
    {"alias": "my-cluster", "fingerprint": "SHA256:replace-with-verified-host-key-fingerprint"}
  ],
  "alertMachines": ["laptop"],
  "pushEnabled": true,
  "webhookUrl": "https://example.invalid/private-phone-notification-endpoint",
  "webhookSecret": "replace-with-a-hub-local-signing-secret"
}
```

Use an existing SSH alias, an independently verified SHA256 host key in known_hosts
and noninteractive access. Pins are required. A private, per-destination and
per-pin SSH control socket persists for 10 minutes. One remote command runs
[squeue](https://slurm.schedmd.com/squeue.html) and
[sacct](https://slurm.schedmd.com/sacct.html) for the logged-in user on each
cluster. No agent starts there. Polls run sequentially with a minute between
passes. Check the site's polling policy before opting in.

The watcher writes the current queue, last successful poll and two days of
accounting outcomes in `~/.config/agent-manager/slurm/<alias>.json`.
A missing queue entry is inconclusive. Job alerts require a terminal
accounting state with an end timestamp. The watcher records PREEMPTED,
SPECIAL_EXIT, BOOT_FAIL and NODE_FAIL in history only. These attempts can
requeue. If no definitive outcome follows, the phone receives no job alert,
even if the queue stays empty. A timeout cannot confirm that the job ended.
The watcher only sees records returned by the configured accounting query.
Other states with distinct end times can still produce separate alerts.
The first query looks back 15 minutes. Subsequent queries overlap by at
least 15 minutes. Catch-up is
bounded at 24 hours. Outages longer than that or late accounting outside
the query window can leave gaps. Failed polls and wholly unreadable responses retain the
last successful record. Mixed accounting responses keep readable rows
and log the number skipped. The hub uses its own receipt time for retention.

With scoped device reporting enabled, alertMachines explicitly opts machines
into notifications for blocked panes and unread Codex desktop replies.
Omit it to ignore remote device events. Only reports fresher than 45 seconds
are used. The hub qualifies session revisions by machine and never sends
approval text or device identifiers to the webhook.

Use an empty clusters array for phone alerts alone. Omit pushEnabled or set
it to false to record jobs without sending anything. Invalid cluster entries
or corrupt Slurm history disable job polling until corrected and restarted.
Approval and reply alerts continue with valid notification settings. Invalid
JSON, unsafe file permissions, invalid machine lists, an invalid phone host
or an invalid enabled webhook disable both polling and notifications.
The HTTPS webhook must forward the existing
Agent Manager JSON notification format to your phone. Configure the receiver
to verify the HMAC-SHA256 signature over the request body in
`x-agent-manager-signature` when the optional signing secret is set. The
receiver sees the private phone page URL, a generic summary, an opaque
reference and event metadata. Keep it trusted. Redirects are rejected.

The three categories are confirmed job outcomes, blocked workers or
coordinators, and new unread completed replies in Main or idea threads.
The latter uses the existing human unread indicator. Machine inbox traffic
alone does not count. No recovery alerts, raw job output, agent titles,
message contents or phone credentials are sent. The notification link opens
the read-only phone page. The existing delivery store handles retries and
deduplication. Review noise after a week of actual use.
