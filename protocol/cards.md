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

The card object occupies at most 131,072 UTF-8 bytes as sent; this is the only size limit, and a larger card is refused as `too_large`. It requires `schema`, `id`, `revision`, `generated_at`, `title` and `summary`. Use a 1–40 character ID from `[a-z0-9_-]`, a nonnegative safe integer revision, and a zoned RFC 3339 timestamp. Every update or removal for the same ID needs a higher revision. There is no limit on the number of live cards. The live cards of one agent together may occupy up to 4,194,304 bytes as sent on the phone; a set that would exceed this is refused as `too_many_cards`. The bound keeps one agent from filling the phone's storage and memory; it is about 32 cards of the largest size or thousands of typical ones. A removal preserves the card's revision floor, and turning cards off preserves floors until unpairing.

Provide at least one of `compact`, `expanded` or `detail`, or supply `answers` for a question-only card. An optional `large` list holds the blocks for the double-height tile; without it the phone builds that tile from the `expanded` blocks followed by the `detail` blocks they do not already show. `large` does not replace the other lists: older phones ignore it, and the other sizes never borrow it. Optional display fields include `short_title`, `icon`, `symbol`, `tint`, `stale_after` and `links`. The phone computes effective time as the earlier of `generated_at` and first receipt. Staleness defaults to 24 hours, with a one-minute minimum and no maximum. Links and answers may be supplied. The agent can check whether they are interactive in the current `sync.cards` report.

The phone stores every surface whole and never refuses or cuts a card for its content. Each tile draws what fits in the budget below and offers the detail when something is left out. The detail scrolls and draws everything.

| Tile | Blocks | List items per block | Chart points per series | Chart series | Row children | Gauge rings | Progress items | Segments | Links |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `compact` | 3 | 2 | 31 | 3 | 3 | 3 | 4 | 6 | 0 |
| `expanded` | 6 | 3 | 31 | 3 | 3 | 3 | 4 | 6 | 2 |
| `large` | 12 | 8 | 31 | 3 | 3 | 3 | 4 | 6 | 2 |

Use the block kinds `value`, `text`, `list`, `row`, `gauge`, `progress`, `chart`, `segments` and `table`. The large tile draws blocks one under another and, when they do not all fit its height, leaves out blocks from the end; a list or table at the end loses its last rows first. Row children count against the tile's block budget, up to three per row; the detail wraps longer rows. Chart styles are `line`, `area`, `bar` and `point` with one or more series. Series share the same number of points and an optional `x` array of that length. For unknown blocks and chart styles the phone uses the supplied `fallback` text when available and otherwise omits the block. On a tile, chart points beyond the budget are left out from the oldest end, including their x values, and the highlight moves with its point. Tiles also cut long text to the width they have.

A `table` has `columns` (two to four header cells), `rows` (arrays with one cell per column) and an optional `title`. A cell is a string or a number. A column whose cells are all numbers is aligned to the end; an optional `align` array with `start` or `end` per column overrides this. A tile shows the first rows, as many as its list item budget, and the detail shows all. A table cannot be a row child. Phones that do not know `table` show its `fallback` text, so always supply one.

The phone reports what it draws in the `cards` object of its sync: `blocks` lists the block kinds, and `large: true` says it shows the large tile. A Home `add` or `resize` takes `size: "large"` for a `card:<id>` widget only; a phone without `large: true` refuses it as `invalid_size`, so use `expanded` there.

The phone accepts any number of validated links; the `expanded` tile shows the first two and cuts long labels, the detail shows all. URLs are printable ASCII. For `https` use a DNS hostname with punycode for internationalized names, or an IPv4 or bracketed IPv6 address, with an optional port, and omit credentials. A single-label host, a host under `local`, `lan`, `internal`, `home.arpa` or `localhost`, and a private, loopback or link-local address is a local-network host: its normalized target carries `local: true`, and the phone says so before opening it. Recipient schemes and Shortcuts URLs have their own field rules. Blocked links are dropped individually and reported in the ack.

A `list` item can carry its own `url`, which the phone shows as an Open control on that row. Item links follow the same rules as card links, on any number of items. A blocked item link is dropped from its item alone: the item stays, and the ack reports the list's `url` path (its row's `items` path inside a row) with the same reasons as card links. The phone does not show item links on the `compact` surface. Older phones ignore `url`.

## SF Symbols

An optional `symbol` object can appear on the card header, a `row` block, a `value` block, or an entry in `list.items`. `name` is the case-sensitive Apple system symbol name, with 1–128 ASCII letters or digits in segments separated by dots. Include Apple variants such as `.fill` in the name. The phone resolves the name on the device and omits unavailable symbols while still displaying the card. The header uses the existing `icon` when `symbol` is absent. Older phones can ignore `symbol`.

- `mode` accepts `monochrome` (default), `hierarchical`, `palette` or `multicolor`. Optional `tints` accepts one existing card tint, or one to three ordered tints in palette mode. Monochrome, hierarchical and palette use the card tint or `slate` when `tints` is absent. Multicolor uses Apple's built-in colors and applies an explicit tint to layers that use the foreground style.
- Optional `background` has a `shape` of `circle` or `rounded_square` and an optional `tint` that defaults to the card tint. `border: true` outlines that shape in its tint. With no background it adds a rounded-square outline in the card tint. Size follows the block.
- `label` is optional nonblank, single-line text. VoiceOver reads the label if present. Omit it for decorative symbols. `variable_value` optionally supplies a number from 0 to 1 for symbols that support variable rendering.

Colors use the card tint set `orange`, `teal`, `violet`, `berry`, `blue`, `amber`, `green` and `slate`. An unknown `icon` or card `tint` shows the default and is reported as a warning with reason `default`. Malformed symbol fields result in `card_invalid`. The diagnostic points to `card` for the header, the containing block for a row or value, and its `items` for list entries or nested row children. Symbol availability has no effect on the ack.

## Ack diagnostics

The ordinary `sync` ack reports a card's outcome. An `applied` ack may include a `card` object with `warnings` (an array of `{path,reason,surface}`), `clipped` (an array of `{path,reason}`), `partial:true` for fallback or omitted blocks, and `slow_down:true` for sustained high update rates. A warning means the card is stored whole but a tile the agent supplied cannot show that part (a tile that borrows another surface is not reported): reason `hidden` (left out of the tile) or `truncated` (cut to the tile's width), with `surface` `compact`, `expanded` or `large`, or reason `default` for an unknown icon or tint. `clipped` lists links the phone dropped. Paths come from a closed field vocabulary with optional indices and subfields. Each list returns at most eight entries; a longer list ends with `{"path":"card","reason":"count"}`. Agents must accept reasons and surfaces they do not know. Only agents 1.0.0 and later receive card acks. See [the ack schema](schemas/inner-sync.schema.json) for the vocabularies.

| Ack reason | Possible details |
| --- | --- |
| `invalid` | `card_invalid`, `too_large`, `too_many_cards`, `stale_revision`, `not_single` |
| `type_not_allowed` | `action_off`, `plan_required`, `feature_off` |

A `card_invalid` refusal can include the first bad field as a single clipped entry with reason `invalid`. Diagnostics carry only safe field paths and codes.
