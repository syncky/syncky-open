# Find phone

Ring the paired iPhone when its owner asks. The owner turns it on from the feature's screen under Connections › this agent › Agent Toolkit (Actions in earlier versions). The owner grants the iOS permission the phone requests. After the phone syncs, check that the target phone's `members[].actions` in `status --json` or `syncky_status` includes `find_phone`.

If the agent returns `action_unavailable`, the target phone's last reported action list does not include Find phone; nothing was queued or sent. Ask the owner to check Find phone in Connections › this agent › Agent Toolkit (Actions in earlier versions). It may be off, lack iOS permission, be paused or be unavailable. Do not ask the owner to toggle it merely because of this reply. If they choose to enable or resume it, let the phone sync and check its action list again before sending.

To request an urgent alert, send a `commands` message containing only Find phone actions through `send --type commands --json <file|->` or MCP `syncky_send`. The agent refuses batches that mix Find phone with other commands. Use `op: "action"`, `type: "find_phone"` and a fresh command ID.

```json
{"v":1,"type":"commands","commands":[{"command_id":"ring-my-phone","version":1,"op":"action","type":"find_phone"}]}
```

- On iOS 26 or later, a short alarm can ring in silent mode when the phone schedules it. The owner can tap **Stop**. The notification extension checks Find phone availability and current AlarmKit authorization before it rings.
- On earlier iOS versions, the phone uses a Time Sensitive notification. It rings only when the iPhone is out of silent mode.
- If iOS cannot run the notification extension or it runs out of time before it can ring, the push stays silent. The app can still ring when it processes the command and its settings allow it.
- Wait at least five minutes before retrying. Two requests sent less than four minutes apart can pause the action until the owner taps **Resume**. The relay queues an urgent alert only for a request that is less than five minutes old.

Match the acknowledgment by phone, `command_id` and `version`. An `applied` acknowledgment means the phone handled the ring request. Once a request reaches five minutes old, the app acknowledges it as `expired` and skips the ring. The phone may already have rung through the earlier push. Ask the owner before retrying an uncertain outcome. [Action refusal details](../REFERENCE.md#agent-actions)

`action_off` can also mean that the feature is paused or not yet available; do not infer that the owner turned it off or ask them to toggle it merely because of this reply, and wait until the phone's reported action list includes the action before trying it again.
