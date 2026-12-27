# Location

Ask for the paired iPhone’s current location under the owner’s approval or a standing rule they approved. The owner turns it on from the feature's screen under Connections › this agent › Agent Toolkit (Actions in earlier versions). The owner grants iOS location permission. Check that the target phone’s `members[].actions` in `status --json` includes `location_request`.

Send an identity-only action with `send --type commands --json <file|->` or MCP `syncky_send`.

```json
{"v":1,"type":"commands","commands":[{"command_id":"location-1","version":1,"op":"action","type":"location_request"}]}
```

With **Ask me each time** on, the request waits for **Share** or **Decline** on Home. The phone normally sends `awaiting_user` first, with the deadline in `held_until`. The 15-minute freshness window starts at the earlier of the send time and the phone's receipt time. The phone holds one location request per agent. Foreground access can also delay the reply.

If the owner answers before the phone uploads `awaiting_user`, only the final ack arrives. If the owner leaves the request unanswered, the phone sends `expired` with its next sync after the deadline. The final can arrive after the agent's wait ends. Do not resend on a missing reply. After `declined`, do not resend until the owner asks again.

The next request after 60 in a rolling 10 minutes pauses this action. Wait for the owner to tap **Resume** and for status to list it again.

Match the `location` inbox record with `source: "request"` and its `applied` acknowledgment to the target phone, `command_id` and `version`. A fix includes latitude, longitude, horizontal accuracy in meters and a UTC timestamp. [Action refusal details](../REFERENCE.md#agent-actions)

Treat these records as private. The inbox and `receive --emit-records` output contain the coordinates, so anyone with access to them can read the location. Keep and share them only as authorized by the owner.

`action_off` can also mean that the feature is paused or not yet available; do not infer that the owner turned it off or ask them to toggle it merely because of this reply, and wait until the phone's reported action list includes the action before trying it again.

## Location updates

In a supporting version, after the owner enables Location updates for this agent and its availability, setup and consent conditions are met, the phone can send `location` inbox records with `source: "significant_change"` without an agent request. Significant changes can produce these records, and starting or resuming monitoring can also produce a position even if the phone has not just moved. The agent cannot turn this feature on, and `members[].actions` does not list it. Each record contains latitude, longitude, horizontal accuracy in meters and a UTC timestamp, but no `command_id` or `version`; there is no corresponding command acknowledgment. Never match it to a pending `location_request` or infer a new move from the `source` value alone. Updates can be late or missing and are not a complete record of movements. Read them with `inbox --type location` and treat them as private in the same way as requested locations. The phone owner's off switch does not recall messages already sent or delete copies the operator received.

## Arriving or leaving

Syncky sends no arrival or departure events, and reminders sent through Syncky have no location alert. To act when the owner arrives at or leaves a place, the agent watches the Location updates itself:

- Get the place from the owner as coordinates, an address the agent can look up, or “here” from the newest fix. Save it with a radius (for example 300 m) in the host's own memory.
- Set up a recurring job in the host that reads new `significant_change` records from that phone. This needs a running receiver: a fix reaches the inbox at the receiver's next relay check (`transport.poll_interval_s`, 30 minutes by default) or sooner over a renewable connection.
- Ignore fixes whose `horizontal_accuracy` exceeds the radius. Count an arrival when a fix lies within the radius after one outside it, and a departure when a fix lies farther than the radius plus its `horizontal_accuracy` after one inside it.
- Then do what the owner asked, such as a notification, a reminder or a chat message. Stop watching once it is done or the owner cancels. Promise it only once the job runs.
- Updates can be late or missing, so the action can fire late or not at all. Do not repeat `location_request` to watch: it can wait for the owner's answer and pauses after 60 requests in 10 minutes.
- The agent cannot see whether Location updates are on. Without recent records, do not claim they are off; tell the owner where to turn them on.
