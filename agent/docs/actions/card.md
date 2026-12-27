# Cards from your agent

Send a card with the owner's approval or under a standing rule they approved. The owner enables Cards for this agent in **Settings › Home › Agents**. Cards require Agent Toolkit. Check that the selected phone's `actions` in `status --json` includes `card`. The phone's `cards` report lists supported block kinds, chart styles, and whether links and reply buttons are interactive.

| CLI | What it does |
| --- | --- |
| `syncky-agent card set --json card.json` | Adds or updates the card described in the file. Use `--json -` to read JSON from standard input. |
| `syncky-agent card remove daily-build --revision 2` | Removes the card using a revision higher than its previous one. |
| `syncky-agent card result <command_id>` | Looks up the outcome already received for this operation. |

Use `--to <phone>` to select the paired phone. Add `--wait <seconds>` to a send to wait for the phone's ack. A send or a timeout prints `sent <command_id>`; use that ID with `card result`. The CLI uses a fresh command ID at version 1 for each operation. Each envelope carries a single operation. For a queued send, let the receiver retry the original envelope.

An unadorned applied ack is `ok`. The phone stores the whole card. When a tile size you supplied cannot show part of it, the result lists `warnings` with the field path, the reason (`hidden` or `truncated`) and the tile size; the detail still shows everything. An unknown `icon` or `tint` shows the default with reason `default`. A link the phone will not open is dropped and listed under `clipped` with its reason. An omitted or substituted block may give `partial`. These can come together. `card set` prints each warning. `slow_down: true` asks the agent to reduce its update rate after sustained frequent changes. A refusal includes its detail, for example `card_invalid`, `too_large`, `too_many_cards` or `stale_revision`. See [Agent actions](../REFERENCE.md#agent-actions).

## Card format

Use this object as the file for `card set`.

```json
{
  "schema": 1,
  "id": "daily-build",
  "revision": 1,
  "generated_at": "2027-01-03T18:14:00Z",
  "title": "Daily build",
  "summary": "Build finished at 18:14 UTC.",
  "compact": [
    { "t": "text", "text": "Build finished at 18:14 UTC." }
  ]
}
```

The required fields are `schema`, `id`, `revision`, `generated_at`, `title` and `summary`. Use a 1–40 character ID from lowercase letters, digits, underscores and hyphens, and a nonnegative safe integer revision. Use one increasing revision counter across all your cards for every create, update and removal. The phone remembers the last 64 removed IDs. Once it drops an older record, a new ID with a revision at or below that discarded revision gets `stale_revision`. There is no limit on the number of cards. Keep the serialized card object within 131,072 UTF-8 bytes; all live cards of one agent together may use up to 4,194,304 bytes on a phone (`too_many_cards` beyond that).

Supply at least one of `compact`, `expanded` or `detail`, or supply `answers` for a question-only card. An optional `large` list holds the blocks for the double-height tile. Without it the phone fills that tile from `expanded` and then `detail`, so an existing card needs no change. `large` alone is refused as `card_invalid`: phones that do not know it need one of the other lists. Optional fields include `short_title`, `icon`, `tint`, `stale_after` and `links`. Use an RFC 3339 timestamp with a time zone for `generated_at`. The phone measures age from the earlier of that timestamp and first receipt. The default age limit is 24 hours. An explicit `stale_after` can use days, hours and minutes, with a one-minute minimum. A tile shows about 28 user-perceived characters of the title and 14 of the short title; the detail shows them whole.

Send as much as the owner needs. Each tile draws what fits in this budget and offers the detail for the rest; the detail scrolls and draws everything.

| Tile | Blocks | List items per block | Chart points per series | Chart series | Links |
| --- | ---: | ---: | ---: | ---: | ---: |
| `compact` | 3 | 2 | 31 | 3 | 0 |
| `expanded` | 6 | 3 | 31 | 3 | 2 |
| `large` | 12 | 8 | 31 | 3 | 2 |

Use `value`, `text`, `list`, `row`, `gauge`, `progress`, `chart`, `segments` and `table` blocks. A `table` has `columns` (2 to 4 headers), `rows` (one cell per column, strings or numbers) and optionally `title` and `align` (`start` or `end` per column; number columns default to `end`). A tile shows the first rows and the detail all of them. Give a table a `fallback` text for phones that do not draw it. The large tile stacks its blocks and leaves out the last ones when they do not fit. A row has two or more children; a tile shows three of them, and the detail wraps the rest. Chart styles are `line`, `area`, `bar` and `point`. Use one or more series with equal-length arrays of finite numbers or null gaps. Give each series a distinct name when there are several. An optional `x` label array must be the same length. A supplied band needs `low < high` and a highlight uses a zero-based point index. A tile draws the newest 31 points of each series and moves the highlight with its point; the detail draws them all.

Describe observed facts and identify their source and time when relevant. Keep medical interpretation, advice, recommendations and purchase links out of samples and templates.

## Link buttons

The `links` array takes any number of objects with `label` and `url`; the medium tile shows the first two and cuts labels longer than about 24 user-perceived characters. Use a plain, nonblank label. The URL must use printable ASCII from `!` through `~`. Percent-encode spaces and other characters. Use punycode for international domain names. Keep personal information, credentials and health data out of links, including their query strings and shortcut inputs.

| Target | Link rules |
| --- | --- |
| Web | Use `https` with a hostname or an IP address and an optional port. Avoid credentials and a trailing dot. Hosts on the owner's network (a single-label name, `.local`, `.lan`, `.internal`, `home.arpa`, `localhost`, private and link-local addresses) work; the phone shows the full host and says it is on the local network before opening. |
| Call or message | `tel`, `facetime`, `facetime-audio`, `sms` and `mailto` are supported schemes. Use a valid recipient. `sms` takes recipients only. A `mailto` link should account for all recipients, including any query `to`, `cc` and `bcc`. |
| A user's Shortcut | Use `shortcuts://open-shortcut?name=…` or `shortcuts://run-shortcut?name=…`. A run can include `input=text&text=…`. Percent-encode spaces and plus signs as `%20` and `%2B`. Use a known, user-owned shortcut. |
| Other apps | Use the scheme registered by the target app for navigation. The phone shows the scheme before opening. |

Syncky schemes and hosts are blocked, including `syncky`, `syncky.app` and every subdomain. The other blocked schemes are `http`, `javascript`, `data`, `file`, `blob`, `about`, `app-settings`, `workflow`, `itms-services`, `prefs`, `app-prefs`, `telprompt` and all `x-apple-*` schemes. Shortcut callbacks, clipboard input, duplicate parameters and raw `+` are rejected. Controls and bidirectional override, isolate or mark characters are invalid in labels and decoded recipients.

The phone can show or open a link only when it advertises `cards.links: true`. Where available, the phone asks before an open unless the user has chosen to always open that exact HTTPS hostname, and displays the actual destination. Use links for navigation. The confirmed Shortcuts run form is reserved for the owner's own named automation. If a link is rejected, correct the URL rather than trying another spelling or scheme to get around the rule.

Reply buttons refer to an existing question by `answers: {"question":"<command_id>","version":1}`. Check `cards.answers` for interactivity. The question's own version and deadline still apply. [Questions](question.md)

## Send and place on Home

```sh
syncky-agent card set --json card.json --place after:today --size expanded --save-layout morning
```

Choose `first`, `last`, `after:<widget>` or `before:<widget>`. Another card can be the anchor, for example `before:card:daily`. The card cannot anchor itself. `--size` takes `compact`, `expanded` or `large`. When the phone has not reported that it shows large cards (`cards.large` in `status`), the command places the card as `expanded` and prints a warning. Both `--size` and `--save-layout <id>` require `--place`. Invalid placement options stop both sends.

The agent sends the card and then a separate [Arrange Home](home.md) request to the same phone without waiting for a reply. A queued card holds the Home request until delivery to the relay. A terminal card send failure stops it.

If Arrange Home is off, the phone can still store the card. If the owner turned on Cards in Set up Home, the phone may put a new card on Home by itself. Before saying the card is missing from Home, check `home status` if Arrange Home is now on. If it’s still off, ask the owner.

Keep both command IDs. Check them with `card result` and `home result`. Only `applied` or `allowed` for Home confirms placement. With `--wait <seconds>`, both answers and any retry share one deadline. Without it, you get the send results immediately.
