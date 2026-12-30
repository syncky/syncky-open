# Questions

Ask only with the owner's approval or under an approved standing rule. Never ask for secrets or health values. Check that the target phone lists `question` in `members[].actions`. Questions use the Notifications switch and permission.

```sh
syncky-agent ask "Ready?" --option Yes --option Later --text --expires-in 30m --wait
```

Use one or more distinct nonblank options, free text, or both. Each option can be up to 4096 UTF-8 bytes. A notification shows the options iOS has room for; the owner answers the rest in Syncky. The title is required and the body optional. A free-text answer holds up to 4096 UTF-8 bytes. Use `--body` for context, `--to` to select the phone and s, m, h or d for seconds, minutes, hours or days. Without `--wait` the command prints a receipt. With it, the command waits for the final ack and answer, using the existing receiver or checking for replies itself. Use `--json` for structured output.

With `--wait`, the command first prints the question's `command_id` on stderr, before it waits. Keep it. If the wait stops for any reason, do not ask again. Look the answer up:

```sh
syncky-agent ask --result <command_id> --json
```

This sends no new question. `state` is `answered`, `waiting`, `pending` (the relay does not have the question yet), `expired`, `refused`, `failed`, `no_answer` or `unknown` (this agent has no question with this ID).

To show the owner pages with pictures before they answer, see [Pages with a question](card.md#pages-with-a-question).

For `syncky_send`, use this shape with a fresh ID and set `expires_at` to a future whole Unix second. The example omits the deadline to use the 24-hour default.

```json
{"v":1,"type":"commands","commands":[{"command_id":"ready-1","version":1,"op":"action","type":"question","title":"Ready?","options":["Yes","Later"],"text_reply":true}]}
```

The deadline must follow optional `deliver_at` and fall within seven days of receipt. Up to 20 questions can wait per agent. A notification can be silent during quiet hours. The owner can answer from Home or expand the notification and unlock to reply. Dismiss ends only that question.

An interim `awaiting_user` ack carries `held_until`. Wait without resending. Match the control message `question_answer` and final `applied` ack by phone, `command_id` and `version`. The answer includes `answered_at` in Unix seconds and either `option` with a one-based `index` and `label`, or `text` of up to 4096 UTF-8 bytes. If `text_truncated` is true the reply is incomplete. Never log the answer. The inbox retains the reply. A rejected ack with `invalid` and `expired` means the deadline passed. A wait ending without a result does not prove expiry. Check the inbox later.
