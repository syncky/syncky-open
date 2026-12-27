# Clipboard

Copy text on the owner’s iPhone when they ask or under a standing rule they approved. The owner turns it on from the feature's screen under Connections › this agent › Agent Toolkit (Actions in earlier versions). Check that the target phone’s `members[].actions` in `status --json` includes `clipboard` before sending.

Send a `commands` message through `send --type commands --json <file|->` or MCP `syncky_send`.

```json
{"v":1,"type":"commands","commands":[{"command_id":"copy-link","version":1,"op":"action","type":"clipboard","text":"https://example.com/notes"}]}
```

- Use plain text of at least one character; the data envelope size is the only limit. Line feeds are allowed. The phone rejects other control characters and lone surrogates.
- When a request needs an answer, the phone normally sends `awaiting_user` first. The owner has one hour to tap **Copy** or **Decline** on Home. The ack's `held_until` gives the deadline. The phone holds one clipboard request per agent and refuses another that needs an answer with `pending_limit`.
- When the owner turns on **Copy without asking** for this agent, the phone copies new text without asking. The setting gives the agent no way to read the phone's clipboard. The next automatic copy after 60 in a rolling 10 minutes pauses this action. The owner can tap **Resume**. Turning off Clipboard to this iPhone resets **Copy without asking**.
- An `applied` acknowledgment means the phone copied the text. It stays on that iPhone and expires after 10 minutes. Match the acknowledgment by phone, `command_id` and `version`.
- Treat clipboard text as sensitive. Send only the text the owner asked to copy. Keep it out of chat, logs and any files you create for the command. Check with the owner before sending again after `copy_failed`.

If the owner answers before the phone uploads `awaiting_user`, only the final ack arrives. If the owner leaves the request unanswered, the phone sends `expired` with its next sync after the deadline. The final can arrive after the agent's wait ends. Do not resend on a missing reply. After `declined`, do not resend until the owner asks again.

[Action refusal details](../REFERENCE.md#agent-actions)

`action_off` can also mean that the feature is paused or not yet available; do not infer that the owner turned it off or ask them to toggle it merely because of this reply, and wait until the phone's reported action list includes the action before trying it again.

## Text sent by the owner

Before asking the owner to send clipboard text, run `syncky inbox --help` (`syncky` stands for your runner) and check that the installed runner supports `--prune`. If it is missing, update the runner first.

When the owner chooses **Send clipboard to agent** on the iPhone and confirms, the text arrives as an inbox record of type `clipboard`. The phone can send 1–4096 UTF-8 bytes of plain text, including line feeds. The text is in `inner.text` in the inbox. `receive --emit-records` emits only metadata for clipboard records.

Treat the received text as sensitive. Never echo it in chat or logs. Use it only for what the owner asked. Right after use, prune that record using its `msg_id` in the same agent home.

```sh
syncky inbox --prune <msg_id>
```
