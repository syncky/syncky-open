# Alarms and timers

Set an alarm or timer with the owner's approval or under a standing rule they approved. The owner turns it on from the feature's screen under Connections › this agent › Agent Toolkit (Actions in earlier versions). The owner grants alarm access on iOS 26 or later. Check that the target phone's `members[].actions` in `status --json` includes `alarm` before sending.

Send a `commands` message with `op: "action"` and `type: "alarm"` through `send --type commands --json <file|->` or MCP `syncky_send`.

```json
{"v":1,"type":"commands","commands":[{"command_id":"tea-timer","version":1,"op":"action","type":"alarm","label":"Tea is ready","duration_seconds":300}]}
```

- Use a non-blank plain-text `label`. The phone rejects control characters and lone surrogates.
- Use exactly one timing field. `at` is a future time in whole Unix epoch seconds. `duration_seconds` is a whole countdown duration of at least 1 second. Alarms and timers can sound during Focus and in silent mode.
- The phone does not hold alarm or timer requests for the owner's answer. It can schedule them when it processes the request, including during the owner's quiet hours, so an alarm can ring at night.
- Use a fresh `command_id` for each new alarm or timer across all command kinds. To replace one, send the same `command_id` and `type` with a higher version and the new label and time. To cancel, send a higher version with only `command_id`, `version`, `op`, `type` and `remove: true`.
- The handle stays reusable after ringing, stopping or cancellation from the system alarm or timer controls. An agent's `remove: true` or the owner's **Cancel all alarms from this agent** on the agent page retires the affected handles. Unpairing cancels the agent's alarms and timers and ends its access to them.
- The phone counts each set, replacement and cancellation that it applied or may have applied. The next eligible action after 60 in a rolling 10 minutes pauses new requests. Wait for the owner to tap **Resume** and for status to list it again.

The final ack can arrive after the agent's wait ends. Do not resend on a missing reply.

Match acks by phone, `command_id` and `version`. An `applied` ack means the phone scheduled or canceled the alarm or timer. Check with the owner before using a higher version after `schedule_failed`, since the phone may have been unable to confirm the outcome. [Action refusal details](../REFERENCE.md#agent-actions)

`action_off` can also mean that the feature is paused or not yet available; do not infer that the owner turned it off or ask them to toggle it merely because of this reply, and wait until the phone's reported action list includes the action before trying it again.
