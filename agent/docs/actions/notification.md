# Notifications

Send a notification with the owner's approval for the message or under a standing rule they approved. The owner turns it on from the feature's screen under Connections › this agent › Agent Toolkit (Actions in earlier versions). The phone needs Relay access through the free Launch plan or Sync + Relay, plus iOS notification permission. Check that its `members[].actions` in `status --json` includes `notification`.

Send a `commands` message with `op: "action"` and `type: "notification"`. Pass the JSON to `send --type commands --json <file|->` or MCP `syncky_send`.

```json
{"v":1,"type":"commands","commands":[{"command_id":"report-ready","version":1,"op":"action","type":"notification","title":"Report ready","body":"Your weekly report is ready."}]}
```

- Use a non-blank plain-text `title` and an optional `body`. The phone rejects control characters and lone surrogates, accepts line feeds in the body, and strips bidirectional controls before display. It identifies the paired agent in the notification and shows the supplied text literally. Tapping opens Syncky.
- Optional `deliver_at` is a whole Unix epoch second in the safe-integer range. An omitted or past time requests immediate scheduling while the notice is fresh. The phone refuses a notice more than 24 hours after `deliver_at` or, when omitted, after the authenticated send time. If the send time is unavailable, the phone uses receipt time. Omit unused fields. If Relay access ends, already received commands stay pending until it returns, and the phone still checks freshness.
- Set `expires_at` for time-sensitive notices. Use whole Unix seconds strictly after `deliver_at`. The earlier of this deadline and the 24-hour limit wins. The phone skips late notices (`invalid / expired`) and clears expired notices on its next run. Check for `question` in the phone's actions first. If `question` is absent, send and MCP strip any supplied notification deadline and return a warning.
- An `applied` ack means iOS accepted scheduling. Delivery depends on iOS settings. Syncky quiet hours make the notice silent and passive at its effective fire time. An accepted higher version of the same command replaces a still-pending notice. Turning Notifications off for this agent or unpairing cancels its pending notices.
- The phone allows up to 60 schedules in a rolling 10 minutes for this agent. Scheduling attempts whose outcome is uncertain count toward that limit. The next command that would cross it is refused with `type_not_allowed` and `paused_flood`. The action stays paused until the owner taps **Resume**. Pending limits still apply. The phone allows up to 20 pending notices for the pairing, up to 48 pending agent notices in the app and up to 64 pending notifications overall for Syncky.

Match acks by phone, `command_id` and `version`. Use the same version when retrying identical delivery. After the owner resolves a refusal or you correct its fields, use a higher version. A `schedule_failed` result can mean the phone could not confirm whether iOS accepted the request. Check with the owner before trying another version. [Action refusal details](../REFERENCE.md#agent-actions)

`action_off` can also mean that the feature is paused or not yet available; do not infer that the owner turned it off or ask them to toggle it merely because of this reply, and wait until the phone's reported action list includes the action before trying it again.
