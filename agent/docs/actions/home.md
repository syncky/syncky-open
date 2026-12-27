# Arrange Home

Ask the owner to turn on Arrange Home for this agent in **Settings › Home › Agents**. Arrange Home requires Sync + Relay and the owner's two consents. **Ask each time** holds the batch on the phone for approval. **Automatically** applies an eligible batch immediately. Both modes apply the changes as one decision. A data widget reads only after the owner has enabled the relevant data access and any source choices on the phone.

| CLI | Operation |
| --- | --- |
| `syncky-agent home add <widget> [--size compact\|expanded\|large] [--after <widget> \| --before <widget> \| --first \| --last]` | Adds a widget, at the end if no anchor is supplied. |
| `syncky-agent home remove <widget>` | Removes a widget from Home. |
| `syncky-agent home move <widget> (--after <widget> \| --before <widget> \| --first \| --last)` | Moves a widget using exactly one anchor. |
| `syncky-agent home resize <widget> compact\|expanded` | Requests a supported size for the widget. A card (`card:<id>`) also takes `large`; on a phone that has not reported large cards the request is sent as `expanded` with a warning. |
| `syncky-agent home goal <widget> <value> --unit <unit> [--kind minimum\|limit\|journey] [--start <value> [--start-date YYYY-MM-DD]]` | Requests an owner-approved goal in the widget's canonical unit. |
| `syncky-agent home goal <widget> --clear` | Clears the goal or limit. |
| `syncky-agent home source calendar --calendar "Family" --calendar "Work"` | Shows only the named calendars in the Calendar widget. |
| `syncky-agent home source reminders --list "Shopping"` | Shows only the named list in the Reminders widget. |
| `syncky-agent home layout save <id> --name "<text>"` | Saves the current Home, including earlier changes in the same batch. |
| `syncky-agent home layout set <id> --name "<text>" --widgets <widget[:size]>,…` | Creates or replaces the whole layout in widget order. Use `compact`, `expanded` or `large` to specify a size. |
| `syncky-agent home layout remove <id>` | Removes the saved layout and its rules. |
| `syncky-agent home rule set <id> --layout <id> --from HH:MM [--until HH:MM] [--days mon,tue,…]` | Creates or replaces a schedule rule. Omit days for every day. |
| `syncky-agent home rule remove <id>` | Removes the rule. |
| `syncky-agent home schedule on\|off [--default <id>]` | Turns the schedule on or off and optionally sets its default layout. |
| `syncky-agent home schedule --default <id>` | Sets the default layout. |
| `syncky-agent home status` | Reads only the current Home snapshot without Review. |
| `syncky-agent home apply --json <file\|-> [--reason "<text>"]` | Reads a batch from a file or standard input. A reason is optional plain text. |
| `syncky-agent home result <command_id>` | Looks up the corresponding reply and ack already received. |

To [send and place a card](card.md#send-and-place-on-home), use `card set --json card.json --place first`. The agent uses the newest valid Home result from the selected phone’s current key. If its snapshot shows the card, the agent moves it and, when requested, resizes it. Otherwise it asks to add the card. Plain placement needs no revision. With `--save-layout <id>`, the same batch saves the resulting Home, preserving an existing layout’s name and supplying the snapshot revision. A new layout takes its ID as its name.

With `--wait`, the agent can send one corrected Home batch if the card is already on Home, is absent, or is still unknown after the phone accepted the card. A revision refusal uses the fresh snapshot or requests status once if the snapshot is missing. Use the final Home command ID to check the outcome. A bad anchor, a permission refusal or an owner decision stops retries.

All commands take `--to <phone>` to select the paired phone. Sending commands also take `--wait <seconds>` and `--if-revision <revision>`. One envelope holds one command at version 1 with a fresh command ID. The phone accepts up to 50 changes in one `home apply` request and evaluates them in input order. For example, a file can ask to add one widget and move another.

```json
{
  "changes": [
    { "op": "add", "widget": "files", "size": "compact" },
    { "op": "move", "widget": "recent_activity", "after": "files" }
  ],
  "reason": "Put Files and Recent activity together."
}
```

Widget IDs include `connections`, `today`, `recent_activity`, `whats_new`, `files`, `plan_info`, `feature_guide`, `activity`, `activity_rings`, `active_energy`, `resting_energy`, `steps`, `daylight`, `weight`, `body_composition`, `nutrition`, `calories`, `protein`, `fat`, `carbs`, `cholesterol`, `saturated_fat`, `sugar`, `fiber`, `caffeine`, `overnight`, `daytime`, `heart_rate`, `resting_heart_rate`, `hrv`, `cardio_recovery`, `sleep`, `calendar` and `reminders`. Use `card:<id>` for your own card. Placing an agent card requires Cards and Agent Toolkit in addition to Arrange Home. [Cards](card.md)

| Widget | Canonical goal unit | Allowed kinds | Default |
| --- | --- | --- | --- |
| `weight` | `kg` | `journey` | `journey` |
| `active_energy` | `kcal` | `minimum` | `minimum` |
| `calories`, `nutrition` | `kcal` | `minimum`, `limit` | `limit` |
| `protein`, `fiber` | `g` | `minimum`, `limit` | `minimum` |
| `fat`, `carbs`, `saturated_fat`, `sugar` | `g` | `minimum`, `limit` | `limit` |
| `cholesterol` | `mg` | `minimum`, `limit` | `limit` |
| `caffeine` | `mg` | `limit` | `limit` |
| `steps` | `count` | `minimum` | `minimum` |
| `daylight` | `min` | `minimum` | `minimum` |
| `sleep` | `h` | `minimum` | `minimum` |

`minimum` sets a daily floor, `limit` sets a daily cap, and `journey` sets a target for the latest recording. Omit `--kind` to use the widget's default. `nutrition` shares the `calories` goal. Use finite positive values within the widget's technical limits.

Use `--start` with `--kind journey` and give a start in the goal's unit that the owner recorded or supplied. Use `--start-date` with `--start` for the date of an earlier recording. A journey without a start shows the distance to the goal. In `home apply` JSON and MCP `syncky_home_apply`, the optional keys are `kind`, `start` and `start_date`. A goal change replaces the previous goal, including its start. `--kind`, `--start`, `--start-date` and these keys need `syncky-agent` 1.0.0 or later.

The phone stores the goal even if the widget is absent. The goal shows when the owner or the agent adds the widget to Home. An agent-set goal is attributed to the agent in the app. A goal change needs **Your data on Home** enabled on the phone.

## Calendar and Reminders sources

One source row counts as one change. Name at least one calendar or list, each one only once. The widget must already be on Home. In either approval mode, every source must be in the same Toolkit grant and among the sources the owner already picked for the widget. The owner can undo an automatic change.

Repeat `--calendar` or `--list` for multiple unique, exact names. `home source` chooses the selected phone’s write grant if it advertises each name exactly once and otherwise tries its read grant. For `home apply`, put the names in `calendars` or `lists` and use a single grant from the selected member's `read_targets.calendar_read.allowed`, `read_targets.reminder_read.allowed`, `action_targets.calendar_event.allowed` or `action_targets.reminder.allowed` in `status --json` or `syncky_status`. Copy the token from the same advertisement into `target_set`. The token below is an example.

```json
{
  "changes": [
    { "op": "source", "widget": "reminders", "lists": ["Shopping"], "target_set": "0123456789abcdef0123456789abcdef" }
  ]
}
```

## Saved layouts and schedule

With Arrange Home, you can see and change every layout and rule, including the owner's. Layouts and rules use one ID space. Use 1–40 lowercase ASCII letters, digits, underscores or hyphens. There is no limit on layouts, rules or widgets per layout. Layout names are nonblank single-line text. In a layout, use distinct widget IDs or your own `card:<id>` references.

Rules use the phone’s local clock and apply every day when `--days` is omitted. A rule with `--until` ends at that time, on the next day if the end is earlier than the start. A rule without an end lasts until another rule starts. If several rules are active, the first one in the owner's list wins. The schedule shows the default layout when no rule is active.

Rules switch Home only while the schedule is on. Turning it off keeps all layouts and rules. The first rule turns it on and saves the current Home as the default if none exists. Removing the default layout turns the schedule off.

When replacing or removing an existing layout or rule or changing the schedule, pass the last revision you read from that phone with `--if-revision <revision>`, or supply `if_revision` alongside `changes` in JSON or MCP.

`home status` uses Arrange Home permission and can run in either approval mode without Review. It returns only the snapshot. The phone allows up to 30 status requests per hour under a separate limit and returns `paused` beyond it. A status request is a batch containing only `{"op":"status"}` and leaves waiting changes in place. Retrieve the snapshot with `home result <command_id>` or wait for it with `home status --wait <seconds>`. With MCP Home tools enabled, use `syncky_home_status` then `syncky_home_result`.

## Outcomes

A send or timeout prints `sent <command_id>`. Keep the ID and use `home result`. When the phone reports `waiting`, ask the owner to review it in Syncky. One Home request per agent can wait for up to 24 hours. A newer accepted change request replaces the waiting one. Use the existing ID to look up that decision instead of resending.

The final ack and encrypted `home_result` can arrive in either order. `succeeded, result pending` means the phone sent an applied ack and the private result has yet to arrive. Once both arrive, the CLI prints `applied` for an automatic decision or a status read and `allowed` for an owner-approved decision. Add and move return the resulting position among the tiles visible to the agent and any anchor supplied. A goal set returns `value`, `unit` and any `kind`, `start` or `start_date` supplied in the change. A goal clear returns `cleared: true`. Layout save returns its layout ID. Earlier changes to widgets removed later in the same batch return empty rows, as do the other change operations. For removal matching, `nutrition` and `calories` count as the same widget. A status result has zero rows.

Under the current Arrange Home consent, every applied or refused change that produces a `home_result` includes a `home` snapshot with `revision`, `tiles`, `showing`, `schedule` and `layouts`. Declines, expiries and permission refusals have no snapshot. The snapshot omits goals, Health values, Calendar and Reminders picks and other agents’ cards. `made_by` appears only on the reading agent’s own items. If `home.truncated` is true, the snapshot is incomplete. An ID missing from it can still exist. Do not tell the owner what other agents did.

A refused batch leaves Home unchanged. The result gives the first failed change in `failed` and, when there are multiple per-change failures, lists them all in `failures` in change order. Both use a 1-based `index` and a `reason`. Fix all listed changes before sending the corrected batch once. Revision failures stop validation and use `failed` alone.

`goal_out_of_range` covers an unsupported unit or kind, a value outside the widget's technical limits, a start equal to the goal, or a start date more than one day after the phone's local today. If you sent `kind` or `start` and received `unknown_change`, the app on the phone may need an update.

`declined`, `expired`, `replaced`, `withdrawn` and `closed` are final outcomes. Layout and rule refusals include `unknown_layout` and `unknown_rule`. Only older phone versions return `too_many_layouts` or `too_many_rules`. `revision_required` means the request needs the snapshot revision. For `home_changed`, read the new snapshot in the `conflict` result and decide again. Do not resend blindly. An `unknown_change` ack for a layout, rule, schedule or status request can mean the phone needs an update.

While Arrange Home is off for you, Relay refuses Home requests with `feature_off`. At most once every 24 hours it also sends the phone an invitation with nothing from your request. Do not resend. When `status` lists `home` for the phone, send the request again. It waits for the user only if they chose Ask first. The refusal then carries `invited: true` when Relay sent the invitation, and `invite_after` with the time Relay can send the next one.

For `feature_off` without `invited` or `invite_after`, say “Turn on Arrange Home for me in Syncky: Settings › Home › Agents.” For `plan_required`, ask the owner to check the plan. If status reaches its hourly limit, wait until there is room in that limit. For a change request paused by the phone, wait for the owner to resume this agent and sync the phone. For `bad_sources`, send a nonempty list of unique source names.
