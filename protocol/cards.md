# Agent cards

Send a `commands` data envelope labelled `card` with exactly one action. A set contains `card` and a removal contains `remove: {"id":"daily","revision":2}`. Use `version: 1` and a fresh `command_id` for each operation. Repeat the same envelope on retry. The [command schema](schemas/inner-commands.schema.json) defines the branches and block fields.

```json
{
  "v": 1,
  "type": "commands",
  "commands": [{
    "command_id": "daily.1",
    "version": 1,
    "op": "action",
    "type": "card",
    "card": {
      "schema": 1,
      "id": "daily",
      "revision": 1,
      "generated_at": "2027-01-03T12:00:00Z",
      "title": "Daily status",
      "summary": "All jobs complete",
      "compact": [{"t": "text", "text": "All jobs complete"}]
    }
  }]
}
```

The card object occupies at most 184,320 UTF-8 bytes as sent (131,072 on a phone that does not report `card_limits`); this is the only size limit, and a larger card is refused as `too_large`. It requires `schema`, `id`, `revision`, `generated_at`, `title` and `summary`. Use a 1–40 character ID from `[a-z0-9_-]`, a nonnegative safe integer revision, and a zoned RFC 3339 timestamp. Every update or removal for the same ID needs a higher revision. There is no limit on the number of live cards. The live cards of one agent together may occupy up to 4,194,304 bytes as sent on the phone; a set that would exceed this is refused as `too_many_cards`. The bound keeps one agent from filling the phone's storage and memory; it is about 22 cards of the largest size or thousands of typical ones. A removal preserves the card's revision floor, and turning cards off preserves floors until unpairing.

Provide at least one of `compact`, `expanded` or `detail`, or supply `answers` for a question-only card. An optional `large` list holds the blocks for the double-height tile; without it the phone builds that tile from the `expanded` blocks followed by the `detail` blocks they do not already show. `large` does not replace the other lists: older phones ignore it, and the other sizes never borrow it. Optional display fields include `short_title`, `icon`, `symbol`, `tint`, `stale_after` and `links`. The phone computes effective time as the earlier of `generated_at` and first receipt. Staleness defaults to 24 hours, with a one-minute minimum and no maximum. Links and answers may be supplied. The agent can check whether they are interactive in the current `sync.cards` report.

The phone stores every surface whole. A phone that reports `card_limits.trims: true` keeps the first map places, pages and other counted parts up to its count, leaves out the rest and shows the card; other phones refuse such a card. More than 48 entries in a `frames` block are always refused. Each tile draws what fits in the budget below and offers the detail when something is left out. The detail scrolls and draws everything.

| Tile | Blocks | List items per block | Chart points per series | Chart series | Row children | Gauge rings | Progress items | Segments | Links |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `compact` | 3 | 2 | 31 | 3 | 3 | 3 | 4 | 6 | 0 |
| `expanded` | 6 | 3 | 31 | 3 | 3 | 3 | 4 | 6 | 2 |
| `large` | 12 | 8 | 31 | 3 | 3 | 3 | 4 | 6 | 2 |

Use the block kinds `value`, `text`, `list`, `row`, `gauge`, `progress`, `chart`, `segments` and `table`. The large tile draws blocks one under another and, when they do not all fit its height, leaves out blocks from the end; a list or table at the end loses its last rows first. Row children count against the tile's block budget, up to three per row, or four when all of them are `button`, `call` or `set` blocks; the detail wraps longer rows. In a card with `vars` a row with a control counts as one block. Chart styles are `line`, `area`, `bar` and `point` with one or more series. Series share the same number of points and an optional `x` array of that length. For unknown blocks and chart styles the phone uses the supplied `fallback` text when available and otherwise omits the block. On a tile, chart points beyond the budget are left out from the oldest end, including their x values, and the highlight moves with its point. Tiles also cut long text to the width they have.

A `table` has `columns` (two to four header cells), `rows` (arrays with one cell per column) and an optional `title`. A cell is a string or a number. A column whose cells are all numbers is aligned to the end; an optional `align` array with `start` or `end` per column overrides this. A tile shows the first rows, as many as its list item budget, and the detail shows all. A table cannot be a row child. Phones that do not know `table` show its `fallback` text, so always supply one.

The phone reports what it draws in the `cards` object of its sync: `blocks` lists the block kinds, and `large: true` says it shows the large tile. A Home `add` or `resize` takes `size: "large"` for a `card:<id>` widget on such a phone. `activity`, `recent_activity`, `calendar`, `reminders`, `map` and `agent_status` take it when the phone reports `home_stacks.large_widgets`. A phone without `large: true` refuses it as `invalid_size`, so use `expanded` there.

The phone accepts any number of validated links; the `expanded` tile shows the first two and cuts long labels, the detail shows all. URLs are printable ASCII. For `https` use a DNS hostname with punycode for internationalized names, or an IPv4 or bracketed IPv6 address, with an optional port, and omit credentials. A single-label host, a host under `local`, `lan`, `internal`, `home.arpa` or `localhost`, and a private, loopback or link-local address is a local-network host: its normalized target carries `local: true`, and the phone says so when the user touches and holds the link, and before each open that it asks about. Recipient schemes and Shortcuts URLs have their own field rules. Blocked links are dropped individually and reported in the ack.

A `list` item can carry its own `url`, which the phone shows as an Open control on that row. Item links follow the same rules as card links, on any number of items. A blocked item link is dropped from its item alone: the item stays, and the ack reports the list's `url` path (its row's `items` path inside a row) with the same reasons as card links. The phone does not show item links on the `compact` surface. Older phones ignore `url`.

A button of a card can open a document instead of an address. The card carries its documents in the list `documents`, and an entry of `links` or an item of a `list` block names one with `document` instead of `url`: `{"label":"Open plan","document":"plan"}`. An entry of `documents` has an `id`, a `format` and a `text`. The `id` follows the rules of a card `id` and occurs once in the card. A link or item with both `url` and `document` gets no button. Documents count towards the size of the card, which is the only limit on their number and length. The `button` block does not open documents.

A phone that opens documents reports `sync.card_documents` with the list `formats`, now `html`. Accept formats and fields you do not know. Older phones ignore `documents` and leave out the buttons that name one. When a phone starts to report `sync.card_documents`, send the card again with a higher `revision`.

A document without `text` or with a `format` the phone does not know never refuses the card. Each button that names it, or that names a document the card does not have, is left out and reported in `clipped` as `invalid`; the card, its other links and its answer buttons stay. The phone ignores fields of an entry it does not know. Unlike other card text, the `text` of an `html` document may hold tabs and carriage returns as well as line feeds. An empty `text`, another control character or a lone surrogate in it refuses the card as `card_invalid`, and so does a missing, invalid or repeated `id`.

Inside an `html` document, `<syncky-button>` is a button in the look of the app: `<syncky-button answer="2">Take plan B</syncky-button>`. Exactly one of four attributes gives its action. `answer` answers the question the card names in `answers` with the option of that number, counted from 1 like `option.index` in the answer. `page` opens another document of the same card by its `id`. `href` opens an absolute `https` address by the link rules above. `press` presses the `button` block with that `id` in the same card, under the same rules as a press on the card. Every other attribute, such as `class`, `style` or `title`, is allowed and changes nothing about the action. The page can change the colours, the font, the corners and the padding of the button, but not its position, its margin, its size apart from that, or its visibility. A button without a label is not shown as a button. Only a tap of the user starts an action. An agent must not put HTML from others into a page unchanged, because a `<syncky-button>` in it works like the agent's own. A `<syncky-button>` with none or several of the four is shown as plain text, and so is one that names an option the question does not have, a document or a `button` block the card does not have, or an address the rules refuse. An `answer` button of a question that no longer waits is shown as off, and so is a `press` button that cannot be pressed now, for example while Quick connection is off. After a saved answer or a press the page closes.

The format `html` is one page that the phone shows without network access. These work: HTML with CSS in `style` elements and attributes, pictures whose address is `data:`, inline SVG, `<syncky-button>`, and links (`a href`) with an absolute `https` address that the link rules above allow. These never work: script in any form; anything loaded from an address, such as pictures, fonts, style sheets, frames and media; forms and input fields; video and audio; frames, `object` and `embed`; `base`; a page that moves by itself (`meta refresh`); and every other address in a link, such as a relative one, `tel:` or `mailto:`. A link in a document opens outside the page, by the rules of card links.

A `map` block shows places and a route, and a `pages` block holds two or more pages that the user swipes between, up to `max` of the phone's `sync.card_pages`. The `cards.blocks` list names neither: send `fallback` text with both.

## Variables

A card can declare variables in `vars`, each with its first value. An `if` block shows one of two lists of blocks by the present value of a variable, and a `set` block is a button that changes values on the phone at once, without a message to the agent. So one card can hold several screens:

```json
{ "vars": {"screen": "main"},
  "expanded": [
    {"t": "if", "var": "screen", "is": "main", "then": [
      {"t": "row", "items": [
        {"t": "value", "value": "50", "unit": "%", "label": "Light"},
        {"t": "set", "label": "Change", "set": {"screen": "light"}}
      ]}
    ], "else": [
      {"t": "row", "items": [
        {"t": "button", "id": "light_25", "label": "25 %", "set": {"screen": "main"}},
        {"t": "button", "id": "light_75", "label": "75 %", "set": {"screen": "main"}},
        {"t": "set", "label": "Back", "set": {"screen": "main"}}
      ]}
    ]}
  ] }
```

- `vars` is an object. A name follows the rules of a card `id`. A first value is `true`, `false` or a string by the same rules, and the variable keeps the type of its first value.
- An `if` block has `var`, a declared name, `is`, a value of its type, `then` and optionally `else`. Each list takes the blocks that can stand in the place of the `if` block, further `if` blocks included, but no `pages` and no `frames`. An `if` block stands on a surface, in another `if` block, on a page and in a row, not in `frames`. Without `else` the other case shows nothing. A surface that then has no block shows the `summary`.
- A `set` block has `label`, `symbol` and `style` like a `button`, and `set`, an object that is not empty with new values of declared variables. It has no `id`, `wait_s` or `fallback`.
- A `button` can carry the same `set`. Its values change when the phone accepts the press for sending. A press that the phone refuses at the tap changes nothing; a failure after that does not change the values back. When the button is no longer shown, the tile and the open card show the outcome of the press in the line with the agent and the time.
- Another form of `vars` refuses the card as `card_invalid` with the path `card`; another form of a block refuses it with the path of that block.
- The `id` of a `button`, `call`, `toggle` or `video` occurs once in a list of blocks. The same `id` in the other list of an `if` block or in another `if` block is the same control and keeps its type and `wait_s`. The same `id` outside an `if` block and in one of its lists refuses the card.

The phone keeps one set of values for each card. All its tiles and the open card share it. A new revision keeps the present value of a variable that it still declares with the same type; `"vars_reset": true` in a revision puts every variable back to its first value when that revision arrives. A restart of the app does the same. Values are never sent to the agent. A compact tile always uses the first values and does not draw `set` blocks. While a question of the card waits for its answer, the other tiles do not draw them either.

Syncky draws no title and no Back button for a screen: send both, as in the example. On a tile of a card with variables the controls keep their room first, and other blocks give way.

The phone reports `sync.card_vars` while it accepts cards from this agent. Its `row_buttons` is how many children a row shows on a tile when all of them are `button`, `call` or `set` blocks. A phone that does not report it leaves out the `if` and `set` blocks and shows the rest of the card, so send such a phone a card without variables.

`set` and `if` work without Quick connection. The card and its command together hold at most 32 nested objects and arrays, which leaves room for about 14 `if` blocks inside each other. The phone drops a deeper command without an answer.

## Buttons that call a server

A `call` block is a button that sends one HTTPS request from the phone straight to a server of yours, for example to open a gate. The relay takes no part and the agent gets no event.

```json
{ "t": "call", "id": "gate", "label": "Open gate",
  "url": "https://agent.example.com/hooks/gate", "key": "whsec_…" }
```

- `id`, `label`, `symbol` and `style` are those of a `button`, and a `call` can stand where a `button` can. It has no `wait_s` and no `fallback`. A page of the card cannot press it, and a compact tile does not draw it.
- `url` is a public `https` address of at most 2048 characters with a host name, not an IP address. The phone refuses names of a home or VPN network (`localhost`, `.local`, `.lan`, `.internal`, `home.arpa`, `.ts.net`), addresses of Syncky, a user name, a fragment, square brackets and a `%` without two hex digits. The array `calls` in [`card-links.json`](test-vectors/card-links.json) lists examples of both kinds.
- `key` is optional: `whsec_` and 43 base64url characters. The phone never sends it. With a key the request has `X-Syncky-Timestamp` and `X-Syncky-Signature`; check them as in [section 6 of the server guide](server.md#6-authentication-and-signatures).
- `set` changes variables of the card as with a `button`. The values change when the call starts, and a failure does not change them back.
- Another form refuses the card as `card_invalid` with the path of the block.

The request is a `POST` with `Content-Type: application/json` and this body, nothing else from the card:

```json
{ "card": "gate-card", "block": "gate", "press": "9f0c6a5e-3a57-4c0e-9a55-6f2f1f6f4a10", "time": "2027-01-03T12:00:00Z" }
```

`press` is an ID of this one press. The phone makes the call at most once and does not follow a redirect. It reads only the status: 2xx shows that the server took the call, never that the gate moved. Send the new state in a new revision of the card. On the server, check the signature, accept a time within 300 seconds, and answer a `press` you know with the same 2xx without acting again. Use separate calls to open and to close, not one that switches over.

The user allows calls for each agent and is asked once for each host. Until then a tap asks first and sends nothing. The phone reports `sync.card_call` while it accepts cards from this agent: `timeout_s` is how long it waits for the answer, `allowed` is whether the user has turned calls on for this agent. A phone that does not report it leaves out the `call` blocks. Calls work without Quick connection.

## Live blocks

`button`, `toggle`, `timer`, `frames`, `image` and `video` are live blocks. The phone reports in `sync.card_live` whether it accepts them from this agent. With `state: "on"` it accepts them. With `state: "quick_connection_off"` it shows only those listed in `sync.card_limits.without_quick_connection` (`video_hls` there means a `video` block), and the user cannot press a button or toggle. Quick connection is the user's switch for each agent. Phones that do not report `card_live` do not know these blocks.

The [command schema](schemas/inner-commands.schema.json) defines the fields. The phone also checks these limits:

- `button`: `label` up to 40 characters. It is the only live block that can be a row child. `toggle`: `label` and `detail` up to 60, `on` is the state the agent last checked.
- `id` of a `button`, `call`, `toggle` or `video` occurs once per surface; different frames or pages, and the lists of `if` blocks, can repeat it. The same `id` on another surface keeps its type and `wait_s`.
- `wait_s` is how long the phone waits for an answer to a press: 5 to 900 seconds, 30 by default.
- `timer`: exactly one of `end` and `start`. `frames`: up to 48 entries in time order, at least 5 seconds apart, with up to 12 blocks each; `repeat: "daily"` needs `tz`; `every_s` is at least 10, and at least the time from the first to the last frame plus 5.
- `image`: `mime`, `w`, `h` and base64 `data`, up to 4096 pixels per side and 16 million in total. `video`: `source` is `{"kind": "hls", "url": "https://…"}` for any video or audio address that the iPhone player plays.

There is no slider or text field. Show the value in a `value` or `gauge` block and offer buttons for the steps.

## Presses

A press of a `button` or `toggle` reaches the agent as a `card_event` control message ([schema](schemas/inner-system.schema.json)):

```json
{ "v": 1, "type": "card_event", "event_id": "p-81c2", "card": "workshop", "revision": 12,
  "block": "desk_lamp", "kind": "toggle", "value": true, "sent_at": 1799604000, "expires_at": 1799604030 }
```

`kind` is `press` for a button, without `value`, and `toggle` for a toggle, where `value` is the state the user wants. Times are Unix seconds. Do not act at or after `expires_at`. The phone can repeat a press with the same `event_id`; act on it once.

After success, send the card again with a higher `revision` and the real state. After a failure, first send a `card_signal` action in a `commands` envelope labelled `card`, always with `version: 1`. A new revision counts as success:

```json
{ "command_id": "signal.1", "version": 1, "op": "action", "type": "card_signal",
  "signal": { "card": "workshop", "block": "desk_lamp", "kind": "event_result",
    "data": { "event_id": "p-81c2", "ok": false, "text": "The lamp does not respond." } } }
```

`text` has up to 80 characters. With `ok: true` a button shows that it is done; a toggle returns to the state in the card, so send a new revision for it.

## SF Symbols

An optional `symbol` object can appear on the card header, a `row` block, a `value` block, or an entry in `list.items`. `name` is the case-sensitive Apple system symbol name, with 1–128 ASCII letters or digits in segments separated by dots. Include Apple variants such as `.fill` in the name. The phone resolves the name on the device and omits unavailable symbols while still displaying the card. The header uses the existing `icon` when `symbol` is absent. Older phones can ignore `symbol`.

- `mode` accepts `monochrome` (default), `hierarchical`, `palette` or `multicolor`. Optional `tints` accepts one existing card tint, or one to three ordered tints in palette mode. Monochrome, hierarchical and palette use the card tint or `slate` when `tints` is absent. Multicolor uses Apple's built-in colors and applies an explicit tint to layers that use the foreground style.
- Optional `background` has a `shape` of `circle` or `rounded_square` and an optional `tint` that defaults to the card tint. `border: true` outlines that shape in its tint. With no background it adds a rounded-square outline in the card tint. Size follows the block.
- `label` is optional nonblank, single-line text. VoiceOver reads the label if present. Omit it for decorative symbols. `variable_value` optionally supplies a number from 0 to 1 for symbols that support variable rendering.

Colors use the card tint set `orange`, `teal`, `violet`, `berry`, `blue`, `amber`, `green` and `slate`. An unknown `icon` or card `tint` shows the default and is reported as a warning with reason `default`. Malformed symbol fields result in `card_invalid`. The diagnostic points to `card` for the header, the containing block for a row or value, and its `items` for list entries or nested row children. Symbol availability has no effect on the ack.

## Ack diagnostics

The ordinary `sync` ack reports a card's outcome. An `applied` ack may include a `card` object with `warnings` (an array of `{path,reason,surface}`), `clipped` (an array of `{path,reason}`), `partial:true` for fallback or omitted blocks, and `slow_down:true` after more than 60 updates of one card in each of three clock hours in a row. A warning means the card is stored whole but a tile the agent supplied cannot show that part (a tile that borrows another surface is not reported): reason `hidden` (left out of the tile) or `truncated` (cut to the tile's width), with `surface` `compact`, `expanded` or `large`, or reason `default` for an unknown icon or tint. `clipped` lists links the phone dropped. Paths come from a closed field vocabulary with optional indices and subfields. Each list returns at most eight entries; a longer list ends with `{"path":"card","reason":"count"}`. Agents must accept reasons and surfaces they do not know. Only agents 1.0.0 and later receive card acks. See [the ack schema](schemas/inner-sync.schema.json) for the vocabularies.

| Ack reason | Possible details |
| --- | --- |
| `invalid` | `card_invalid`, `too_large`, `too_many_cards`, `stale_revision`, `not_single`, `unexpected_field`; `signal_invalid` for a `card_signal` |
| `type_not_allowed` | `action_off`, `plan_required`, `feature_off`, `quick_connection_off` |

A `card_invalid` refusal can include the first bad field as a single clipped entry with reason `invalid`. Diagnostics carry only safe field paths and codes.
