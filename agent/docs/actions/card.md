# Cards from your agent

Send a card with the owner's approval or under a standing rule they approved. The owner allows this agent's cards on Home in **Settings › Home › Agents**. Cards require Agent Toolkit. Check that the selected phone's `actions` in `status --json` includes `card`. The phone's `cards` report lists supported block kinds, chart styles, and whether links and reply buttons are interactive.

| CLI | What it does |
| --- | --- |
| `syncky-agent card set --json card.json` | Adds or updates the card described in the file. Use `--json -` to read JSON from standard input. |
| `syncky-agent card remove daily-build --revision 2` | Removes the card using a revision higher than its previous one. |
| `syncky-agent card result <command_id>` | Looks up the outcome already received for this operation. |
| `syncky-agent card events [--wait <seconds>] [--card <id>]` | Prints the presses of [buttons and switches](#when-the-owner-presses), one JSON object per line, and marks them read. |
| `syncky-agent card signal --json result.json` | Tells the phone how a press ended. |

Use `--to <phone>` to select the paired phone. Add `--wait <seconds>` (1 to 86,400) to a send to wait for the phone's ack. A send or a timeout prints `sent <command_id>`; use that ID with `card result`. The CLI uses a fresh command ID at version 1 for each operation. Each envelope carries a single operation. For a queued send, let the receiver retry the original envelope.

An unadorned applied ack is `ok`. The phone stores the whole card. When a tile size you supplied cannot show part of it, the result lists `warnings` with the field path, the reason (`hidden` or `truncated`) and the tile size; the detail still shows everything. Not every cut is reported. When you also sent `large` with the same blocks and the phone reports nothing cut there, `card set --wait` can add that the large tile shows more. An unknown `icon` or `tint` shows the default with reason `default`. A link the phone will not open is dropped and listed under `clipped` with its reason. An omitted or substituted block may give `partial`. These can come together. `card set` prints each warning. It also warns about a field it does not know, for example a misspelt one, and still sends the card. `slow_down: true` means more than 60 updates of one card in each of three clock hours in a row: update less often. A refusal includes its detail, for example `card_invalid`, `too_large`, `too_many_cards` or `stale_revision`. See [Agent actions](../REFERENCE.md#agent-actions).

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

The required fields are `schema`, `id`, `revision`, `generated_at`, `title` and `summary`. Use a 1–40 character ID from lowercase letters, digits, underscores and hyphens, and a nonnegative safe integer revision. Use one increasing revision counter across all your cards for every create, update and removal. The phone remembers the last 64 removed IDs. Once it drops an older record, a new ID with a revision at or below that discarded revision gets `stale_revision`. There is no limit on the number of cards. Keep the serialized card object within 184,320 UTF-8 bytes (131,072 for a phone that does not report `card_limits`); all live cards of one agent together may use up to 4,194,304 bytes on a phone (`too_many_cards` beyond that).

Supply at least one of `compact`, `expanded` or `detail`, or supply `answers` for a question-only card. An optional `large` list holds the blocks for the double-height tile. Without it the phone fills that tile from `expanded` and then `detail`, so an existing card needs no change. `large` alone is refused as `card_invalid`: phones that do not know it need one of the other lists. Optional fields include `short_title`, `icon`, `tint`, `stale_after` and `links`. Use an RFC 3339 timestamp with a time zone for `generated_at`. The phone measures age from the earlier of that timestamp and first receipt. The default age limit is 24 hours. An explicit `stale_after` can use days, hours and minutes, with a one-minute minimum. A tile shows about 28 user-perceived characters of the title and 14 of the short title; the detail shows them whole.

Send as much as the owner needs. Each tile draws what fits in this budget and offers the detail for the rest; the detail scrolls and draws everything.

| Tile | Blocks | List items per block | Chart points per series | Chart series | Links |
| --- | ---: | ---: | ---: | ---: | ---: |
| `compact` | 3 | 2 | 31 | 3 | 0 |
| `expanded` | 6 | 3 | 31 | 3 | 2 |
| `large` | 12 | 8 | 31 | 3 | 2 |

Use `value`, `text`, `list`, `row`, `gauge`, `progress`, `chart`, `segments` and `table` blocks. A `table` has `columns` (2 to 4 headers), `rows` (one cell per column, strings or numbers) and optionally `title` and `align` (`start` or `end` per column; number columns default to `end`). A tile shows the first rows and the detail all of them. Give a table a `fallback` text for phones that do not draw it. The large tile stacks its blocks and leaves out the last ones when they do not fit. A row has two or more children; a tile shows three of them, or up to `card_vars.row_buttons` when all are `button` or `set` blocks, and the detail wraps the rest. Chart styles are `line`, `area`, `bar` and `point`. Use one or more series with equal-length arrays of numbers from −10¹⁵ to 10¹⁵ or null gaps. Give each series a distinct name when there are several. An optional `x` label array must be the same length. A supplied band needs `low < high` and a highlight uses a zero-based point index. A tile draws the newest 31 points of each series and moves the highlight with its point; the detail draws them all.

| Block | Fields |
| --- | --- |
| `value` | `value` (text), optional `unit`, `label`, `change` and `trend` (`up`, `down` or `flat`) |
| `text` | `text`, optional `style` (`body` or `muted`) |
| `list` | `items` with `text` and optional `value` and either `url` or `document`, optional `title` |
| `row` | `items`: two or more blocks, but no row |
| `gauge` | `style` (`ring` or `arc`), `rings` with `value`, `max` and optional `tint`, optional `center` (`value`, `unit`) and `alt` |
| `progress` | `items` with `label`, `value` and optional `max`, `unit` and `tint` |
| `segments` | `parts` with `label`, `value` and optional `tint`, optional `unit` and `alt` |

The phone drops a field it does not know without a warning, so take the field names from these tables or from the [command schema](../../../protocol/schemas/inner-commands.schema.json).

A static `map` block takes 1–50 `places` (1–8 for a phone that does not report `card_limits`) (objects with finite `lat` −90 to 90, `lon` −180 to 180 and optional `label` up to 40 characters), an optional `route` of 2–200 [lat, lon] pairs, and required `alt` of 1–200 characters. Always send `fallback` text for older phones. A tile shows one picture (image or map); maps can appear in pages and frames, outside rows. The iPhone asks Apple for the map area when it draws the card.

A phone that reports `card_limits.trims: true` in `status` keeps the first map places, pages, table columns and other parts up to its count, leaves out the rest and still shows the card. `card set` prints a warning for each such part. A `frames` block takes at most 48 frames; a longer one is refused, and the refusal names `max_frames`. Send the later part of a schedule in a new revision.

`card_limits.without_quick_connection` lists the live blocks that the phone shows while Quick connection is off for this agent. Buttons and switches in that list are shown but cannot be used until the owner turns Quick connection on. Signals to a card always need Quick connection. In the list, `video_hls` means a `video` block.

Describe observed facts and identify their source and time when relevant. Keep medical interpretation, advice, recommendations and purchase links out of samples and templates.

## Pages

A `pages` block holds several pages that the owner swipes between: `pages` with two or more objects, each with `blocks`, up to `card_pages.max` of the phone. Use one `pages` block per tile or detail, outside rows, frames and other pages. The compact tile shows only the first page. Always send `fallback` text for phones that do not report `card_pages`.

```json
{ "t": "pages", "fallback": "Chapter 7 today. 6 of 12 chapters read.", "pages": [
  { "blocks": [{ "t": "value", "value": "Ch. 7", "label": "Today" }] },
  { "blocks": [{ "t": "list", "items": [{ "text": "Chapter 3", "value": "Mon" }, { "text": "Chapter 4", "value": "Tue" }] }] }
] }
```

## Live blocks

`button`, `toggle`, `timer`, `frames`, `image` and `video` make a card live. They need `syncky-agent` 1.1.0 or later and a phone that reports `card_live` in `status --json`.

| `card_live.state` | What to send |
| --- | --- |
| `on` | Any live block. |
| `quick_connection_off` | Only the blocks listed in `card_limits.without_quick_connection`. Without that list, no live block. For working buttons and switches, ask the owner to turn on **Connections › this agent › Agent Toolkit › Quick connection**. |
| `not_covered` | No live block. Live cards need Agent Toolkit. |

Without `card_live`, check the newest sync first. If `card` is missing in the phone's `actions`, the owner has not allowed this agent's cards yet. If `card` is there, the app may need an update.

| Block | Required | Optional |
| --- | --- | --- |
| `button` | `id`, `label` (up to 40 characters) | `style` `plain` or `primary`, `symbol`, `wait_s` |
| `toggle` (a switch) | `id`, `label` (up to 60), `on` (the state you last checked) | `detail` (up to 60), `symbol`, `wait_s` |
| `timer` | `end` to count down or `start` to count up, as an RFC 3339 time with a zone | `label` (up to 40), `done` (up to 60), `style` `large` or `inline` |
| `frames` | `frames`: 1 to 48 objects with `at` (RFC 3339) and up to 12 `blocks`, in time order and at least 5 seconds apart | `repeat` `"daily"` (needs `tz`) or `{"every_s": n}` (`n` at least 10), `tz` `"device"` or a zone name, `until`, `transition` `fade`, `slide` or `none` |
| `image` | `mime` `image/jpeg`, `image/png` or `image/heic`, `w` and `h` in pixels (up to 4096 each, 16 million in total), `data` (base64), and `alt` (up to 200) or `decorative: true` | `fit` `cover` or `contain`, `caption` (up to 80) |
| `video` | `id`, `source`: `{"kind": "hls", "url": "https://…"}` | `poster` (an image with `data`), `label` (up to 40) |

A `button` can stand in a `row`; the other live blocks cannot. An `id` takes 1–40 lowercase letters, digits, underscores or hyphens and occurs once per tile or detail; different frames, pages or lists of an `if` can repeat it. When the same control stands in several sizes, keep its type and `wait_s` the same. There is no slider or text field. For a value, show a `value` or `gauge` block with buttons for the steps, or use [answer buttons](question.md).

A timer and frames run by themselves, so send no updates to move them. A repeat must leave at least 5 seconds between the last frame and the next first one: `every_s` is at least the time from the first to the last frame plus 5. A picture counts toward the size of the card. The `url` of a video can be any video or audio that the iPhone player plays, such as an HLS stream or an MP4 file; keep `"kind": "hls"` for all of them.

This card shows a value, a switch and two buttons:

```json
{
  "schema": 1,
  "id": "workshop",
  "revision": 12,
  "generated_at": "2027-01-10T18:00:00Z",
  "title": "Workshop",
  "summary": "The desk lamp is off. The heating is set to 20 °C.",
  "expanded": [
    { "t": "value", "value": "20", "unit": "°C", "label": "Heating" },
    { "t": "toggle", "id": "desk_lamp", "label": "Desk lamp", "on": false },
    { "t": "row", "items": [
      { "t": "button", "id": "cooler", "label": "− 1 °C" },
      { "t": "button", "id": "warmer", "label": "+ 1 °C", "wait_s": 60 }
    ] }
  ]
}
```

This card shows a small picture and two texts that take turns: each shows for 10 seconds. The picture is a complete PNG file of 32 by 32 pixels:

```json
{
  "schema": 1,
  "id": "door_sign",
  "revision": 1,
  "generated_at": "2027-01-10T18:00:00Z",
  "title": "Door sign",
  "summary": "Open today until 20:00.",
  "expanded": [
    { "t": "image", "mime": "image/png", "w": 32, "h": 32, "alt": "Blue and yellow squares", "data": "iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAOklEQVR42mP4f8UaK1LqfoYVkaqeYdSCUQuGgAXUMgiX+lELRi0YChaMFhWjFoxaMFofjFowagEQAQDAPkJqNpg2ugAAAABJRU5ErkJggg==" },
    { "t": "frames", "repeat": { "every_s": 20 }, "frames": [
      { "at": "2027-01-10T18:00:00Z", "blocks": [{ "t": "text", "text": "Open today" }] },
      { "at": "2027-01-10T18:00:10Z", "blocks": [{ "t": "text", "text": "Until 20:00" }] }
    ] }
  ]
}
```

## Variables: buttons that change the card on the phone

A card can hold variables, and a button can change them on the phone without you. Use it when one tile has several things to set, such as light and ventilation. Needs `syncky-agent` 1.1.0 and `card_vars` for the phone in `syncky-agent status --json`.

```json
{
  "schema": 1,
  "id": "smarthome",
  "revision": 1,
  "generated_at": "2027-01-10T18:00:00Z",
  "title": "Smart home",
  "summary": "Living room 21 °C, light 50 %, ventilation low",
  "vars": { "screen": "main" },
  "compact": [{ "t": "value", "value": "21", "unit": "°C", "label": "Living room" }],
  "expanded": [
    { "t": "if", "var": "screen", "is": "main", "then": [
      { "t": "row", "items": [
        { "t": "value", "value": "21", "unit": "°C", "label": "Living room" },
        { "t": "set", "label": "Light", "set": { "screen": "light" } },
        { "t": "set", "label": "Ventilation", "set": { "screen": "ventilation" } }
      ] }
    ] },
    { "t": "if", "var": "screen", "is": "light", "then": [
      { "t": "row", "items": [
        { "t": "text", "text": "Brightness · now 50 %" },
        { "t": "set", "label": "Back", "set": { "screen": "main" } }
      ] },
      { "t": "row", "items": [
        { "t": "button", "id": "light_25", "label": "25 %", "set": { "screen": "main" } },
        { "t": "button", "id": "light_50", "label": "50 %", "set": { "screen": "main" } },
        { "t": "button", "id": "light_75", "label": "75 %", "set": { "screen": "main" } },
        { "t": "button", "id": "light_100", "label": "100 %", "set": { "screen": "main" } }
      ] }
    ] },
    { "t": "if", "var": "screen", "is": "ventilation", "then": [
      { "t": "row", "items": [
        { "t": "text", "text": "Ventilation · now low" },
        { "t": "set", "label": "Back", "set": { "screen": "main" } }
      ] },
      { "t": "row", "items": [
        { "t": "button", "id": "vent_off", "label": "Off" },
        { "t": "button", "id": "vent_low", "label": "Low" },
        { "t": "button", "id": "vent_high", "label": "High" }
      ] }
    ] }
  ]
}
```

Here a light button also goes back to the main part; a ventilation button leaves its part open.

A button has three uses:

| The button | Write |
|---|---|
| sends the press to you | `button` |
| changes variables on the phone and sends you nothing | `set` block |
| does both at once | `button` with `set` |

A variable can also be `true` or `false`. With `"rooms": false` in `vars`, this block in `large` or `detail` shows and hides details:

```json
{ "t": "if", "var": "rooms", "is": true, "then": [
  { "t": "list", "items": [{ "text": "Bedroom", "value": "19 °C" }, { "text": "Bath", "value": "23 °C" }] },
  { "t": "set", "label": "Hide rooms", "set": { "rooms": false } }
], "else": [
  { "t": "set", "label": "Show rooms", "set": { "rooms": true } }
] }
```

- `vars` gives each variable its first value: `true`, `false` or a string. Names and strings have the form of a card ID. Declare every variable that `if` and `set` name; `is` and the values in `set` have the type of the first value.
- `if` shows the list `then` while the variable has the value `is`, otherwise the list `else`, which is optional. The lists take the blocks that a page of a `pages` block takes, and further `if` blocks, but no `pages` and no `frames`. A card can nest at most 31 objects and lists in each other, which is about 14 `if` blocks. An `if` can also stand on a page and in a `row`, not in `frames`; in a `row` its lists take only what a `row` takes.
- `set` needs `label` (up to 40 characters) and `set`; `symbol` and `style` are optional, as for a `button`. `set` has no `id` and no `wait_s`; `if` and `set` have no `fallback`. A `toggle` takes no `set`.
- Syncky adds no Back button and closes nothing by itself. All sizes share the values: in each size that uses a variable, show something for every value, and put a `set` block that leads back into every part that the owner can open.
- `set` on a `button` works at once when the phone takes the press, before you answer. A failure does not undo it. Answer it as any press (see [When the owner presses](#when-the-owner-presses)). The owner sees the result even when the button is no longer drawn.
- A new revision keeps the current values. To go back to the first values, for example to close a part, send one revision with `"vars_reset": true` at the top level of the card, and leave it out of the next one. A restart of the app also brings back the first values.
- The `id` of a `button`, `toggle` or `video` occurs once in a list. The same `id` in `else` or in another `if` is the same control: keep its type and `wait_s`. Do not use it both inside and outside an `if` in the same size.
- On tiles of such a card, buttons and toggles keep their room and other blocks give way. The medium tile holds two rows of them and no more. A `value` above a row of buttons does not fit there: put it into the row, as in the example. A row of only `button` and `set` blocks shows up to `card_vars.row_buttons` of them, any other row three.
- The small tile shows the first values and no `set` block.
- While Quick connection is off, `set` blocks work. A `button` is shown but cannot be used, and changes nothing.
- For a phone without `card_vars` the command sends only the blocks that the first values show, and says so on stderr. MCP sends the card as written: such a phone leaves out `if` and `set` blocks, so send it a card without them.

## A button that calls your server

A `call` block is a button that makes the phone send one HTTPS request straight to your own server, without Relay and without `syncky-agent`. Use it when an action must start fast and your server can pass it on, for example to Home Assistant to open a gate. For everything else use a `button`: you get its press as an event, and you can answer it. Needs `syncky-agent` 1.1.0 and `card_call` for the phone in `syncky-agent status --json`.

```json
{ "t": "call", "id": "gate_open", "label": "Open gate", "url": "https://agent.example.com/hooks/gate", "key": "whsec_<your key>" }
```

- **The owner allows it first.** Calls are off until the owner allows them for you, and the phone asks once for each host. `card_call.allowed` in the status says whether calls are on, not for which hosts. While it is `false`, use an ordinary `button` for the action, or tell the owner that the first tap asks. Use one host for all your calls.
- **The phone does not ask before each tap.** For an action that can do harm, such as opening a gate, let a `set` block open a part with the `call` and a Back button (see the variables above), so that one wrong tap does nothing.
- `id`, `label`, `symbol` and `style` are those of a `button`, and it stands where a `button` can. It has no `wait_s` and no `fallback`. The small tile does not show it, and a button of an HTML page cannot press it. With `set` it also changes variables as soon as the call starts. A failed call does not change them back, so do not let a variable say that the gate is open.
- `url` is `https` with a public host name. An IP address, `http`, a home or VPN name such as `.local`, `.lan`, `.internal`, `home.arpa` or `.ts.net`, a Syncky host, a user name or password and a `#` part refuse the card. Point it at your own server that makes the check below, not directly at another service that does not check the signature.
- `key` signs the call: `whsec_` and 32 random bytes as base64url without `=`, 43 characters. Let a script make one, for example `"whsec_" + randomBytes(32).toString("base64url")` with `randomBytes` from `node:crypto`. Put it in place of the whole `whsec_<your key>` above, and give your server the same text, not decoded. Always send a key: without one, anyone who knows the address can call it. Never show the key or the full address in a text, a log or a chat, and keep the card file private, because it holds both. Put no other secret, such as a Home Assistant token, into the card; that stays on your server.
- To stop a button at once, stop accepting its key on your server. Taking it out of the card works only when the phone has received the new card. Change the key when a phone is lost or removed.
- After your connection was removed and is back, send your cards again with a higher `revision`. Until then a button that had a `key` stays off, or its card is gone. The first tap on a call then asks the owner again for each host.
- The phone sends one `POST` with the body `{"card":"gate","block":"gate_open","press":"<one-time ID>","time":"<RFC 3339>"}`, waits up to `card_call.timeout_s` seconds, and Syncky does not send it again. It follows no redirect and reads only the status.
- You get no event for a call; only your server knows of it. A 2xx answer says that the server took the call, not that the gate moved. When you know the new state, send the whole card again with a higher `revision`.
- Write one button for each action, such as open and close. Do not write one that switches over: after a lost answer nobody knows what a second tap does. If your gate has only one impulse for all, let your server ignore every further call while the gate moves.
- It works while Quick connection is off.
- For a phone without `card_call` the command leaves the block out and says so on stderr. MCP sends the card as written, and such a phone leaves the block out itself.

Your server checks each call before it acts, and answers at once:

1. Take the body as raw bytes, before anything parses it, and refuse one over 4 KB.
2. Compute HMAC-SHA256 over the `X-Syncky-Timestamp` header, a dot and the raw body. The HMAC key is the whole `key` as text, with `whsec_`, not decoded. Compare `v1=` and the 64 lowercase hex digits with `X-Syncky-Signature` in constant time.
3. Refuse a timestamp more than 300 seconds from your clock.
4. Keep each `press` for 10 minutes, in a file or database, so that a restart does not forget it. For one that you know, answer the same 2xx and do nothing: a network can deliver one call twice.
5. Do only what you planned for this `card` and `block`. Answer with a 2xx, then pass the action on once and at once. If that fails, do not try again later: a gate must not open minutes after the tap.

```js
import { createHmac, timingSafeEqual } from "node:crypto";

const seen = new Map(); // Keep it in a file or database, so that a restart does not forget.

// Returns { card, block, repeat }, or null for a call to refuse with 401.
export function takeCall(headers, rawBody, key, now = Date.now()) {
  if (!/^whsec_[A-Za-z0-9_-]{43}$/.test(key)) throw new Error("no key");
  const time = String(headers["x-syncky-timestamp"]), given = Buffer.from(String(headers["x-syncky-signature"]));
  const expected = Buffer.from("v1=" + createHmac("sha256", key).update(time + ".").update(rawBody).digest("hex"));
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  if (!/^[0-9]+$/.test(time) || Math.abs(now / 1000 - Number(time)) > 300) return null;
  const { card, block, press } = JSON.parse(rawBody);
  for (const [id, at] of seen) if (now - at > 600000) seen.delete(id);
  const repeat = seen.has(press);
  if (!repeat) seen.set(press, now);
  return { card, block, repeat };
}
```

## Pages that open from a button

Requires `syncky-agent` 1.1.0 and a phone whose `status --json` entry has `card_documents`. A link of the card or an item of a `list` block can open a page inside Syncky instead of an address: a report, an article, a plan. You write the page in HTML or Markdown. The button names it with `document`:

```json
"links": [{ "label": "Open report", "document": "report" }]
```

```sh
syncky-agent card set --json card.json --page report=report.md --page open=open.html
```

`--page <name>=<file>[,<file>...]` takes `.html` and `.md` files and joins several files into one page in the given order. Repeat it for more pages. A name uses lowercase letters, digits, `_` and `-`, up to 40 characters. A button that names a missing page, and a page that no button leads to, stop the command. For a phone without `card_documents` the command leaves out the pages and their buttons, sends the card and says so on stderr.

Over MCP, `syncky_card_set` takes the pages inside the card object: `"documents": [{"id": "report", "format": "html", "text": "<h1>Week report</h1>"}]`. Write HTML there, with `<syncky-button>` for buttons and pictures as `data:` addresses; Markdown and file names are not converted, and the buttons inside pages are not checked.

Buttons inside a page use Syncky's own tag, with exactly one of these attributes:

| HTML | Markdown | On a tap |
| --- | --- | --- |
| `<syncky-button page="open">Open item</syncky-button>` | `[Open item](page:open)` | opens another page of the same card |
| `<syncky-button href="https://example.org">Site</syncky-button>` | the same tag | opens the address outside Syncky |
| `<syncky-button answer="1">Take it</syncky-button>` | `[Take it](answer:1)` | answers the question of the card with that option, counted from 1, and closes the page. With `card set` the command cannot know the options: a number the question does not have shows as plain text |
| `<syncky-button press="cooler">Cooler</syncky-button>` | `[Cooler](press:cooler)` | presses the [`button` block](#when-the-owner-presses) of the card with this `id` and closes the page. The block shows what happened, so put it where the page opens from |

| In a page | |
| --- | --- |
| Works | HTML with its own CSS in `style`, inline SVG, pictures from files, the buttons above, links to full `https` addresses, which open outside Syncky |
| Never works | scripts, forms, input fields and `<button>`, video, audio, frames, style sheets and anything else loaded from an address. The command refuses these tags and `<img>` addresses. It does not find addresses in CSS, `srcset` or SVG; they load nothing on the phone |

- Pictures: name a PNG or JPEG file next to the page, as `<img src="shot.png" alt="...">` or as a Markdown picture. The command puts it into the page as Base64. It does not make it smaller.
- Size: all pages and their pictures count toward the size of the one card. The command prints on stderr how many bytes the card has, how many the phone takes and how many are left. If the card is too large, nothing is sent and the command names the size of each page. Make the pictures smaller, or save them with fewer colours or as JPEG.
- Do not put HTML from others, such as a web page or a mail, into a page unchanged: a `<syncky-button>` in it answers and presses as your own.
- The page has the look of Syncky from the start. Set no text size and no background, so it follows the owner's text size.

### Pages with a question

`ask` takes `--page` too and sends a card together with the question:

```sh
syncky-agent ask "Which layout?" --option Bar --option Panel --page bar=bar.html --page panel=panel.md --wait
```

Without `--card` the command makes a simple card with one button per page, named after the page. `--card <file>` sends your own card instead, for example with swiped pages; the command sets its `id`, `revision`, `generated_at`, `answers` and `stale_after`. An `answer` that the question does not have stops the command. A free-text answer is given at the question, not on a page.

The card goes first. If the relay does not take it, no question is sent and the command ends with an error. When the question has ended, `--wait` or `--result` removes the card. For your own cards use one rising counter or Unix seconds as `revision` across all of them.

If the phone does not open pages, the question goes alone and a line on stderr says why: `cards_off` or `documents_unsupported`. Its body is `--body`, or else the text of the pages, cut to 4096 UTF-8 bytes. Put everything the owner needs for the answer into the title, the options and the body.

## When the owner presses

After the owner turns on Quick connection, a receiver that is already running can take a few minutes to connect while `card events` waits, and longer when nothing waits. Presses can arrive too late until then; restart the receiver to connect at once. Offer buttons and switches only while something answers them: your session waiting in `card events`, or a program the owner asked for. MCP has no tool that waits for a press. With MCP, poll `syncky_inbox` with type `card_event`, act on each `event_id` once and answer with `syncky_send` and a `card_signal` action.

1. Wait for a press. `--wait` returns as soon as one arrives.

   ```sh
   syncky-agent card events --wait 60 --card workshop
   ```

   Each line is one press. Handle every line, because it is not printed again:

   ```json
   {"event_id":"p-81c2","card":"workshop","revision":12,"block":"desk_lamp","kind":"toggle","value":true,"sent_at":1799604000,"expires_at":1799604030,"from":"<phone>","received_at":"2027-01-10T18:00:01.000Z"}
   ```

   `kind` is `press` for a button and `toggle` for a switch. In a toggle event, `value` is the state the owner wants.
2. Compare `expires_at` (Unix seconds) with the clock right before you act. If it has passed, do nothing: the owner has already seen that no answer came. `wait_s` in the block sets this time, 5 to 900 seconds, 30 by default.
3. Do only what the label of that block said in that `revision`.
4. If it worked, send the whole card again to the same phone with a higher `revision` and the state you checked, here with `"on": true`.

   ```sh
   syncky-agent card set --json card.json --to <phone>
   ```

5. If it failed, send a signal before any new revision of the card, because a new revision counts as success. The owner sees `text`, up to 80 characters.

   ```json
   { "card": "workshop", "block": "desk_lamp", "kind": "event_result",
     "data": { "event_id": "p-81c2", "ok": false, "text": "The lamp does not respond." } }
   ```

   ```sh
   syncky-agent card signal --json result.json --to <phone>
   ```

With `"ok": true`, a button shows that it is done, without a new card. A switch goes back to the state in the card, so send a new revision for it.

An agent without this CLI receives the press as an inner message with `"v": 1` and `"type": "card_event"` and answers with an `action` command of type `card_signal`, whose `signal` is the object of step 5.

## Link buttons

The `links` array takes any number of objects with `label` and `url`; the medium tile shows the first two, only if there is room, and cuts labels longer than about 24 user-perceived characters. The detail shows them all. Use a plain, nonblank label. The URL must use printable ASCII from `!` through `~`. Percent-encode spaces and other characters. Use punycode for international domain names. Keep personal information, credentials and health data out of links, including their query strings and shortcut inputs.

| Target | Link rules |
| --- | --- |
| Web | Use `https` with a hostname or an IP address and an optional port. Avoid credentials and a trailing dot. Hosts on the owner's network (a single-label name, `.local`, `.lan`, `.internal`, `home.arpa`, `localhost`, private and link-local addresses) work; the phone shows the full host and says that it is on the local network when the user touches and holds the link, and before each open that it asks about. |
| Call or message | `tel`, `facetime`, `facetime-audio`, `sms` and `mailto` are supported schemes. Use a valid recipient. `sms` takes recipients only. A `mailto` link should account for all recipients, including any query `to`, `cc` and `bcc`. |
| A user's Shortcut | Use `shortcuts://open-shortcut?name=…` or `shortcuts://run-shortcut?name=…`. A run can include `input=text&text=…`. Percent-encode spaces and plus signs as `%20` and `%2B`. Use a known, user-owned shortcut. |
| Other apps | Use the scheme registered by the target app for navigation. The phone shows the scheme before opening. |

Syncky schemes and hosts are blocked, including `syncky`, `syncky.app` and every subdomain. This also applies to the `url` of a video. The other blocked schemes are `http`, `javascript`, `data`, `file`, `blob`, `about`, `app-settings`, `workflow`, `itms-services`, `prefs`, `app-prefs`, `telprompt` and all `x-apple-*` schemes. Shortcut callbacks, clipboard input, duplicate parameters and raw `+` are rejected. Controls and bidirectional override, isolate or mark characters are invalid in labels and decoded recipients.

The phone can show or open a link only when it advertises `cards.links: true`. From phone 1.1.0, web pages, calls, messages and emails open when the user taps the link; the phone asks once before the first use of a shortcut, FaceTime or another app. App versions before 1.1.0 ask before each open unless the user always allows that exact HTTPS hostname. Use links for navigation. The confirmed Shortcuts run form is reserved for the owner's own named automation. If a link is rejected, correct the URL rather than trying another spelling or scheme to get around the rule.

Reply buttons refer to an existing question by `answers: {"question":"<command_id>","version":1}`. Check `cards.answers` for interactivity. The question's own version and deadline still apply. [Questions](question.md)

## Send and place on Home

Without `--place`, `card set` sends only the card. From phone 1.1.0, Syncky adds a new card to Home itself, normally at the end and in the small size, when the app is open and Arrange Home is off or set to **Without asking**. In **Ask first**, it offers all new cards to the owner together on Home, without a notification. An update of an existing card does not put it back on Home after the owner removed it. Use `--place` to request a specific position. In MCP, use `place` with `syncky_card_set`. `--no-place` and `no_place: true` are accepted and change nothing.

```sh
syncky-agent card set --json card.json --place after:today --size expanded --save-layout morning
```

Choose `first`, `last`, `after:<widget>` or `before:<widget>`. Another card can be the anchor, for example `before:card:daily`. The card cannot anchor itself. `--size` takes `compact`, `expanded` or `large`. When the phone has not reported that it shows large cards (`cards.large` in `status`), the command places the card as `expanded` and prints a warning. Both `--size` and `--save-layout <id>` require `--place`. Invalid placement options stop both sends.

With `--place`, the agent sends the card and then a separate [Arrange Home](home.md) request to the same phone without waiting for a reply. A queued card holds the Home request until delivery to the relay. A terminal card send failure stops it. “Waiting for the owner on the phone” means Ask first. The phone applies the change when the owner allows it.

A new card can be missing from `home status` until the owner opens Syncky. Do not report it as lost for that reason.

With `--place`, keep both command IDs. Check them with `card result` and `home result`. Only `applied` or `allowed` for Home confirms placement. With `--wait <seconds>`, both answers and any retry share one deadline. Without it, you get the send results immediately.
