---
name: syncky-home
description: Show cards and manage Home widgets, goals, layouts and the schedule once the user turns on each feature for this agent.
homepage: https://syncky.app/agents
metadata: {"openclaw":{"requires":{"bins":["node"]}}}
---

# Syncky Home

Use this skill for **Cards** and **Arrange Home** (widgets, goals, layouts and the schedule). Use the same pairing, runner and agent home as the main skill. Install the main skill first. This skill needs `syncky-agent` 1.0.0 or later (`syncky_run --version`). Update it if needed.

Both features are **off until the user turns them on for this agent** in the app. You cannot turn them on.

- If `feature_off` includes `not_before`, tell the user the date it opens. Otherwise, give the matching Settings instruction below.
- `feature_off` or `action_off` on a card: tell the user "Turn on Cards for me in Syncky: Settings › Home › Agents."
- `action_off` on a Home change, or `feature_off` without `invited` or `invite_after`: tell the user "Turn on Arrange Home for me in Syncky: Settings › Home › Agents."
- While Arrange Home is off for you, Relay refuses Home requests with `feature_off`. At most once every 24 hours it also sends the phone an invitation with nothing from your request. `invited: true` in the reply says that it did. Do not resend. When `status` lists `home` for the phone, send the request again. It waits for the user only if they chose Ask first.
- `plan_required`: cards need Agent Toolkit, arranging Home needs Sync + Relay or Agent Toolkit; Launch covers both. Say so once; do not retry.
- Do not resend a refused command unchanged.

## Cards

A card is one JSON object, at most 128 KB as sent. Syncky draws it in its own look and shows an agent icon on the tile. Your agent's name and the time of the last update are in the card detail. No HTML, Markdown, images or colours of your own. Write the text in the user's language and format your own numbers.

```sh
syncky_run card set --json card.json --wait 30
syncky_run card set --json card.json --place first --wait 30
syncky_run card remove calories-left --revision 42
syncky_run card result <command_id> [--to <phone>]
```

Every command prints its command id; `--to <phone>` works as in the main skill.

```json
{
  "schema": 1,
  "id": "calories-left",
  "revision": 41,
  "generated_at": "2026-12-18T20:36:00Z",
  "title": "Calories left",
  "short_title": "Calories",
  "icon": "food",
  "tint": "teal",
  "summary": "640 kcal left of 2,200. Protein 92 of 140 g.",
  "stale_after": "PT6H",
  "compact": [ { "t": "value", "value": "640", "unit": "kcal", "label": "left today" } ],
  "expanded": [
    { "t": "progress", "items": [ { "label": "Protein", "value": 92, "max": 140, "unit": "g" } ] },
    { "t": "text", "style": "muted", "text": "1,560 kcal logged today" } ]
}
```

- `id`: your key for the card (lowercase letters, digits, `-`, `_`; up to 40). Sending the same id again replaces the card. There is no limit on the number of cards; all cards of one agent together may use up to 4 MB on the phone (`too_many_cards` beyond that), so remove cards you no longer need.
- `revision`: a whole number that rises with every update, across all your cards; use the current Unix time in seconds, or your last revision plus one if that is higher. A remove needs a higher revision too. An equal or lower revision is ignored (`stale_revision`), also after a remove.
- `generated_at`: when you made this version (RFC 3339 with a time zone). `stale_after`: at least `PT1M`, default `P1D`; after it the card is shown as old.
- `title`, `short_title` and `summary` (required: it is read aloud and shown when nothing else can be drawn). A tile shows about 28 characters of `title` and 14 of `short_title`; the detail shows `title` whole and does not show `short_title`.
- `icon`: one of `food`, `run`, `heart`, `moon`, `sun`, `server`, `chart`, `note`, `bell`, `star`, `check`, `bolt`. `tint`: orange, teal, violet, berry, blue, amber, green, slate. Another name shows the default and the result warns about it.
- `compact`, `expanded`, `detail`: at least one, except for a question card (see Answer buttons). A missing size uses the next one.
- `large` (optional): the blocks for the double-height tile (full width, two rows). Leave it out and the phone fills that tile from `expanded` and then `detail`; send it when you want to choose what the large tile shows. It never replaces the other lists: a card with only `large` is refused, and older apps ignore `large`. With `home add` and `home resize`, only your cards can be large, not the built-in widgets.
- Send as much as the user needs within the card size limit. The small tile shows about 3 blocks, the medium tile about 6 and the large tile up to 12, one under another; what does not fit is cut on the tile, usually from the end, and the tile offers the detail. For a size you sent, the result lists what was cut under `warnings`; a size you left out borrows another and is not reported. The detail scrolls and shows everything, so put everything the user should see in `detail`.

Blocks (`t`):

| Block | Fields |
|---|---|
| `value` | `value` (text; a tile shows about 10 characters), `unit`, `label`, optional `change` and `trend` up, down or flat |
| `text` | `text` (a tile shows about 140 characters), `style` body or muted |
| `list` | `title`, `items` [{`text`, `value`, `url`}]; tiles show the first 2 or 3, the large tile up to 8 |
| `row` | `items`: 2 or more blocks side by side (the detail wraps them 3 to a line); no row inside a row |
| `gauge` | `style` ring or arc, `rings` (a tile shows 3) [{`value`, `max`, `tint`}], `center` {`value`, `unit`}, `alt` |
| `progress` | `items` (a tile shows 4) [{`label`, `value`, `max`, `unit`, `tint`}] |
| `chart` | see Charts |
| `segments` | `parts` (a tile shows 6) [{`label`, `value`, `tint`}], `unit`, `alt` |
| `table` | `columns` (2 to 4 headers), `rows` (one cell per column, text or number), optional `title` and `align` (`start` or `end` per column; number columns go to the end). Tiles show the first 2, 3 or 8 rows, the detail all. Use it for real columns, such as days by measures or sets by reps; not inside a row. Always add `fallback` text: older apps show that instead |

Any block may carry `fallback` (plain text) for apps that do not know it yet. The phone tells you what it can draw: `syncky_run status` shows `cards` with the schema version, block names, chart styles, whether link and answer buttons work in that app version, and `large: true` when the app shows the large tile.

### SF Symbols

You can put `symbol` at the top level for the card header, on a `row` or `value` block, or on an entry in `list.items`. Use Apple's exact, case-sensitive system `name`, including variants such as `.fill`. Use ASCII letters and digits in segments separated by single dots, 1–128 characters including the dots. The phone skips names it cannot draw. Keep the essential information in the card text.

- `mode` is `monochrome` by default. Also available are `hierarchical`, `palette`, and `multicolor`. Use one card color in `tints`, or up to three in palette mode, in order. With no `tints`, the first three modes use the card tint (`slate` if unset). Multicolor uses Apple's built-in colors and applies an explicit tint to layers that use the foreground style.
- Optional `background` has a `shape` of `circle` or `rounded_square` and a `tint` from the card colors. Omit the background tint to use the card tint. `border` defaults to `false`. Set it to `true` to outline the background. Without a background, it draws an unfilled rounded-square outline. The app sizes the symbol and its outline for where they appear.
- Give an informative symbol a nonblank, single-line `label` for VoiceOver. Leave out tabs and other control characters. Omit it when the surrounding text already says the same thing. `variable_value` is an optional number from 0 to 1, used only by symbols that support variable rendering.

### Morning digest

These five objects are templates. Use your own data, set `generated_at` to when you made each card, and use a `revision` that rises with every update. Send each object in the array as its own `card set` command. Include the article links when `syncky_run status` reports `cards.links: true`. The headlines and forecast text remain useful on their own.

```json
[
  {
    "schema": 1,
    "id": "news",
    "revision": 401,
    "generated_at": "2026-12-19T07:00:00Z",
    "title": "Morning headlines",
    "symbol": {"name": "newspaper", "mode": "hierarchical"},
    "tint": "blue",
    "summary": "A new tram line opens, and the library adds Sunday hours.",
    "stale_after": "PT360M",
    "links": [
      {"label": "Tram opening", "url": "https://example.org/news/tram-opening"},
      {"label": "Library hours", "url": "https://example.org/news/library-hours"}
    ],
    "compact": [
      {"t": "list", "items": [{"text": "New tram line opens downtown", "url": "https://example.org/news/tram-opening"}, {"text": "Library adds Sunday opening hours", "url": "https://example.org/news/library-hours"}]}
    ],
    "expanded": [
      {"t": "list", "items": [{"text": "New tram line opens downtown", "url": "https://example.org/news/tram-opening"}, {"text": "Library adds Sunday opening hours", "url": "https://example.org/news/library-hours"}, {"text": "Museum announces a winter exhibit"}]}
    ]
  },
  {
    "schema": 1,
    "id": "portfolio",
    "revision": 402,
    "generated_at": "2026-12-19T07:00:00Z",
    "title": "Portfolio, daily change",
    "short_title": "Portfolio",
    "symbol": {"name": "chart.line.uptrend.xyaxis"},
    "tint": "violet",
    "summary": "Portfolio up 1.1 percent this week: three days up, two down.",
    "stale_after": "PT1440M",
    "compact": [
      {"t": "value", "value": "+1.1%", "label": "this week", "symbol": {"name": "chart.bar.fill", "variable_value": 0.65}}
    ],
    "expanded": [
      {"t": "chart", "style": "bar", "series": [{"values": [0.004, -0.006, 0.009, -0.002, 0.006]}], "x": ["Mon", "Tue", "Wed", "Thu", "Fri"], "highlight": 4, "rule": {"value": 0}, "format": {"style": "percent", "decimals": 1}, "alt": "Daily change this week: Monday +0.4, Tuesday −0.6, Wednesday +0.9, Thursday −0.2, Friday +0.6 percent"},
      {"t": "text", "style": "muted", "text": "Three days up, two down. Bars below the line are losses."}
    ]
  },
  {
    "schema": 1,
    "id": "btc",
    "revision": 403,
    "generated_at": "2026-12-19T07:00:00Z",
    "title": "Bitcoin",
    "short_title": "BTC",
    "symbol": {"name": "bitcoinsign.circle"},
    "tint": "green",
    "summary": "Bitcoin 97,412 dollars, up 3.2 percent in 7 days.",
    "stale_after": "PT120M",
    "compact": [
      {"t": "value", "value": "$97.4K", "change": "+3.2%", "trend": "up"},
      {"t": "chart", "style": "line", "series": [{"values": [94390, 95120, 93880, 95960, 96240, 96810, 97412]}], "alt": "Up from 94,390 to 97,412 dollars in 7 days"}
    ]
  },
  {
    "schema": 1,
    "id": "fx",
    "revision": 404,
    "generated_at": "2026-12-19T07:00:00Z",
    "title": "EUR/USD",
    "symbol": {"name": "eurosign.circle"},
    "tint": "blue",
    "summary": "One euro buys 1.0512 US dollars, down 0.4 percent this week.",
    "stale_after": "PT360M",
    "compact": [
      {"t": "value", "value": "1.0512", "change": "−0.4%", "trend": "down", "label": "US dollars per euro"},
      {"t": "chart", "style": "line", "title": "EUR/USD this week", "series": [{"values": [1.0554, 1.0541, 1.0551, 1.053, 1.0512]}], "x": ["Mon", "Tue", "Wed", "Thu", "Fri"], "format": {"decimals": 4}, "alt": "The euro fell from 1.0554 to 1.0512 US dollars over the week."}
    ]
  },
  {
    "schema": 1,
    "id": "weather",
    "revision": 405,
    "generated_at": "2026-12-19T07:00:00Z",
    "title": "Vienna weather",
    "symbol": {"name": "cloud.sun.fill", "mode": "multicolor", "border": true, "background": {"shape": "circle", "tint": "blue"}},
    "tint": "blue",
    "summary": "Sunny at 8, cloudy by 10, rain at noon. Temperatures from 3 to 8 degrees.",
    "stale_after": "PT360M",
    "compact": [
      {"t": "text", "text": "Sunny at 08:00, cloudy by 10:00. Rain from 11:00, heaviest at noon."},
      {"t": "value", "value": "3–8", "unit": "°C", "label": "Morning temperatures"}
    ],
    "expanded": [
      {"t": "list", "items": [{"text": "08:00 · Sunny", "value": "3 °C", "symbol": {"name": "sun.max.fill", "tints": ["amber"]}}, {"text": "10:00 · Cloudy", "value": "6 °C", "symbol": {"name": "cloud.fill", "tints": ["slate"]}}, {"text": "12:00 · Rain", "value": "7 °C", "symbol": {"name": "cloud.rain.fill", "mode": "palette", "tints": ["slate", "blue"]}}]},
      {"t": "chart", "style": "line", "title": "Hourly temperature", "x": ["08:00", "09:00", "10:00", "11:00", "12:00", "13:00"], "series": [{"values": [3, 5, 6, 8, 7, 6], "tint": "amber"}], "format": {"unit": "°C"}, "alt": "3 degrees at 8, peaking at 8 degrees at 11, then 6 degrees at 13."}
    ],
    "detail": [
      {"t": "row", "symbol": {"name": "thermometer"}, "items": [{"t": "value", "value": "3", "unit": "°C", "label": "Morning low"}, {"t": "value", "value": "8", "unit": "°C", "label": "Morning high"}]},
      {"t": "list", "items": [{"text": "08:00 · Sunny", "value": "3 °C", "symbol": {"name": "sun.max.fill", "tints": ["amber"]}}, {"text": "10:00 · Cloudy", "value": "6 °C", "symbol": {"name": "cloud.fill", "tints": ["slate"]}}, {"text": "12:00 · Rain", "value": "7 °C", "symbol": {"name": "cloud.rain.fill", "mode": "palette", "tints": ["slate", "blue"]}}]},
      {"t": "chart", "style": "line", "title": "Hourly temperature", "x": ["08:00", "09:00", "10:00", "11:00", "12:00", "13:00"], "series": [{"values": [3, 5, 6, 8, 7, 6], "tint": "amber"}], "format": {"unit": "°C"}, "alt": "3 degrees at 8, peaking at 8 degrees at 11, then 6 degrees at 13."},
      {"t": "chart", "style": "bar", "title": "Precipitation by hour", "x": ["08:00", "09:00", "10:00", "11:00", "12:00", "13:00"], "series": [{"values": [0, 0, 0, 0.2, 1.4, 0.8], "tint": "blue"}], "format": {"unit": "mm", "decimals": 1}, "alt": "Rain starts at 11 and peaks at 1.4 millimetres at noon."}
    ]
  }
]
```

### Charts

One `chart` block: `style` line, area, bar or point; `series` (one or more; a tile draws the first 3) of {`name`, `values`, `tint`}, every series the same length and, with more than one, each with its own `name`, `null` for a gap; optional `x` labels of the same length, `rule` {`value`, `label`}, `band` {`low`, `high`, `label`}, `format` {`style` number, currency or percent, `currency` (three capital letters, required with the currency style), `unit`, `decimals` 0–4}, `highlight` (index, from 0), `zero`, `axes` auto or none, `title`, and `alt` (always write it: it is the chart's spoken description). A tile draws the newest 31 points of each series; the detail draws every point. Percent takes fractions (0.032 is 3.2 %). Series with different units go on separate charts, or send each as % change from the same start.

**Seven-day line with a change value**

```json
{
  "schema": 1,
  "id": "sample-btc",
  "revision": 310,
  "generated_at": "2026-12-18T20:34:00Z",
  "title": "Bitcoin",
  "short_title": "BTC",
  "icon": "chart",
  "tint": "green",
  "stale_after": "PT2H",
  "summary": "Bitcoin 97,412 dollars, up 3.2 percent in 7 days.",
  "compact": [{"t": "value", "value": "$97.4K", "change": "+3.2%", "trend": "up"}, {"t": "chart", "style": "line", "series": [{"values": [94390, 95120, 93880, 95960, 96240, 96810, 97412]}], "alt": "Up from 94,390 to 97,412 dollars in 7 days"}]
}
```

**Two series as percent change with a zero rule**

```json
{
  "schema": 1,
  "id": "sample-fx",
  "revision": 96,
  "generated_at": "2026-12-18T20:34:00Z",
  "title": "Euro and pound in dollars",
  "short_title": "EUR · GBP",
  "icon": "chart",
  "tint": "blue",
  "stale_after": "PT6H",
  "summary": "EUR/USD 1.0512, down 0.4 percent this week. GBP/USD 1.2688, up 0.3 percent.",
  "expanded": [{"t": "row", "items": [{"t": "value", "value": "1.0512", "change": "−0.4%", "trend": "down", "label": "EUR/USD"}, {"t": "value", "value": "1.2688", "change": "+0.3%", "trend": "up", "label": "GBP/USD"}]}, {"t": "chart", "style": "line", "series": [{"name": "EUR/USD", "values": [0, -0.0012, 0.0011, -0.0023, -0.0034, -0.0054, -0.004], "tint": "blue"}, {"name": "GBP/USD", "values": [0, 0.0017, 0.0009, 0.0041, 0.0035, 0.0023, 0.003], "tint": "orange"}], "x": ["Dec 12", "Dec 13", "Dec 14", "Dec 15", "Dec 16", "Dec 17", "Today"], "rule": {"value": 0}, "format": {"style": "percent", "decimals": 1}, "alt": "Change since December 12: euro in dollars down 0.4 percent, pound in dollars up 0.3 percent"}, {"t": "text", "style": "muted", "text": "Change since Dec 12, both against the dollar."}]
}
```

**Area chart with a previous-close rule**

```json
{
  "schema": 1,
  "id": "sample-spx",
  "revision": 1288,
  "generated_at": "2026-12-18T20:34:00Z",
  "title": "S&P 500 today",
  "short_title": "S&P 500",
  "icon": "chart",
  "tint": "green",
  "stale_after": "PT1H",
  "summary": "S&P 500 at 6,048, up 0.6 percent from the prior close of 6,012.",
  "expanded": [{"t": "value", "value": "6,048.3", "change": "+0.6%", "trend": "up", "label": "+35.9 · open · 15:34 ET"}, {"t": "chart", "style": "area", "series": [{"values": [6012, 6020, 6008, 5999, 6011, 6026, 6031, 6024, 6037, 6041, 6036, 6044, 6048]}], "rule": {"value": 6012.4, "label": "Prev close"}, "x": ["9:30", "10:00", "10:30", "11:00", "11:30", "12:00", "12:30", "13:00", "13:30", "14:00", "14:30", "15:00", "15:30"], "format": {"decimals": 0}, "alt": "S&P 500 today: dipped below the prior close of 6,012 in the morning, then rose to 6,048"}]
}
```

**Daily change as bars above and below zero**

```json
{
  "schema": 1,
  "id": "sample-portfolio",
  "revision": 58,
  "generated_at": "2026-12-18T20:34:00Z",
  "title": "Portfolio, daily change",
  "short_title": "Portfolio",
  "icon": "chart",
  "tint": "violet",
  "stale_after": "P1D",
  "summary": "Portfolio up 1.1 percent this week: three days up, two down.",
  "expanded": [{"t": "chart", "style": "bar", "series": [{"values": [0.004, -0.006, 0.009, -0.002, 0.006]}], "x": ["Mon", "Tue", "Wed", "Thu", "Fri"], "highlight": 4, "rule": {"value": 0}, "format": {"style": "percent", "decimals": 1}, "alt": "Daily change this week: Monday +0.4, Tuesday −0.6, Wednesday +0.9, Thursday −0.2, Friday +0.6 percent"}, {"t": "text", "style": "muted", "text": "Three days up, two down. Bars below the line are losses."}]
}
```

### What you get back

`ok`; `warnings` (the card is stored whole, but a tile cannot show all of it: each entry names the place, the reason `hidden` or `truncated` and the tile size `compact`, `expanded` or `large`; `default` means an unknown icon or tint was replaced; the detail still shows everything, so this needs no action unless the tile matters); `clipped` (a link the phone will not open was dropped; the entries name the place and the reason); `partial` (the app does not know a block and used its fallback or left it out); they can come together. Refused: `card_invalid` with the first bad field, `too_large`, `too_many_cards`, `stale_revision`, `not_single`, `feature_off`, `action_off`, `plan_required`. `slow_down` means you updated one card more than 60 times an hour for three hours in a row: update less often. `sent` means the relay accepted it. `pending` means it is still queued on this machine. Keep the same command id and read the outcome later with `card result`. Do not resend. A card's result never says whether the card is on Home, its size or position, or whether anyone looked at it.

If the user turned on Cards in Set up Home, new cards go onto Home automatically while Arrange Home is off. Otherwise a card appears on Home when the user adds it (Add widget › From your agents) or when you place it yourself, which needs Arrange Home on for you.

### Send a card and place it in one step

```sh
syncky_run card set --json card.json --place first|last|after:<widget>|before:<widget> [--size compact|expanded|large] [--save-layout <id>] [--wait <seconds>]
```

- Use this when the user wants to see the card on Home. It sends the card and, right after it, the Home change. Do not wait between the two, and do not ask for `home status` first.
- Use `--size large` when the card has several blocks to show at once: a chart with values and text, a longer list with answer buttons, a table, a workout summary. If the app has not reported `large: true`, the command asks for `expanded` and prints a warning. Check again after the phone syncs before you say that the app needs an update.
- If your last Home snapshot shows the card, the command moves it, and resizes it when you give `--size`. With `--wait` it also corrects this when the snapshot was missing or old. `--save-layout` also saves Home as it is after the change to that layout.
- It prints the command id of the card and, unless the card was refused, one for the Home change. With `--wait` it waits for both results and tells you whether the card is placed, stored but not placed by this command (with the reason), or not answered yet. With `--wait` it also retries a refused placement at most once, if it can correct it.
- If Arrange Home is off for you, the card can still arrive. Report both results, and for the Home request follow the `feature_off` rules above. The phone may still put a new card on Home by itself, so do not say it is missing.
- Tell the user whether the card and the Home request were sent, queued or refused. Say it is on Home only after the Home result is `applied` or `allowed`.

### Link buttons

As many as you need: `"links": [{"label": "Race recap", "url": "https://example.org/recap"}]`. The phone shows links only if it reports `cards.links: true`. The medium tile shows the first 2 and cuts labels longer than about 24 characters; the detail shows them all. The app shows where each link leads and asks before it opens, unless the user always allows that exact HTTPS site.

- Web links: `https` only, a host name in ASCII (write an internationalized name in its `xn--` form) or an IP address, with an optional port; no user name or password. Hosts on the user's own network work too (`https://homeassistant.local:8123/`); the app shows the full host and says it is on the local network before opening.
- Other apps' links, `tel:`, `sms:` (recipient only, no message text), `mailto:`, `facetime:`, `facetime-audio:`.
- The user's own shortcuts: `shortcuts://open-shortcut?name=…` opens one, `shortcuts://run-shortcut?name=…` runs one, optionally with `&input=text&text=…`. Write spaces as `%20`. The user sees the shortcut's name and your whole input text.
- Refused and dropped from the card: links into Syncky itself, `http`, `javascript:`, `data:`, `file:`, `blob:`, `about:`, `app-settings:`, `workflow:`, `itms-services:`, `prefs:`, `app-prefs:`, `telprompt:`, `x-apple-…`, any other Shortcuts form.
- The destination receives everything in the link. Keep personal and health details, account identifiers, tokens and tracking identifiers out of URLs. Do not link straight to an action that changes data or commits a purchase, except a shortcut the user built and named. Never use a card to sell or unlock Syncky features.

A `list` item can carry its own link: `{"text": "Tram line opens", "url": "https://example.org/news/tram"}`. The app shows an Open button on that row of the medium tile and the card's detail, and asks before it opens, unless the user always allows that exact HTTPS site. Item links follow the same rules as link buttons, on as many items as you like. `card set` warns about a link the phone will drop and still sends the card; the phone drops that link alone, keeps its item and reports `clipped` for the list. The small tile never shows item links and older app versions ignore them, so also put the one or two most important links in `links`.

### Answer buttons

Answer buttons are an open **question** from the main skill shown on your card.

1. Ask without waiting: `syncky_run ask "<title>" --option "<a>" --option "<b>"` (one or more options, no `--wait`). It prints the question's command id; its version is 1.
2. Send the card again with a higher `revision` and `"answers": {"question": "<command id>", "version": 1}`.
3. Read the answer the way the main skill describes for a question asked without waiting. Nothing about the card is added to it.

The question must be yours, still open and not past its deadline; buttons on an older revision of the card stop working when you update it. A card with `answers` and no blocks is a question card; it still needs `schema`, `id`, `revision`, `generated_at`, `title` and `summary`. For a standing button ("+250 ml water"), after each answer ask a new question and update the card with its id; the buttons rest for 5 seconds after an answer. They work only while Notifications and Cards are on for you and the card is not old, on every tile except the small one and in the detail. If the answer should change something on the phone, send that request as usual; it gets its usual confirmation.

## Arranging Home

```sh
syncky_run home add <widget> [--size compact|expanded|large] [--after <widget> | --before <widget> | --first | --last]
syncky_run home remove <widget>
syncky_run home move <widget> (--after <widget> | --before <widget> | --first | --last)
syncky_run home resize <widget> compact|expanded|large
syncky_run home goal <widget> <value> --unit <unit>
syncky_run home goal <widget> --clear
syncky_run home source calendar --calendar "Family" --calendar "Work" [--to <phone>] [--wait <seconds>]
syncky_run home source reminders --list "Shopping" [--to <phone>] [--wait <seconds>]
syncky_run home apply --json changes.json [--reason "<text>"]
syncky_run home result <command_id> [--to <phone>]
```

```json
{ "changes": [
    { "op": "add",  "widget": "calories", "size": "compact", "last": true },
    { "op": "goal", "widget": "calories", "value": 2200, "unit": "kcal" } ],
  "reason": "You log food with me. This shows what is left of 2,200 kcal today." }
```

- One command is one request with one change. `home apply` sends up to 50 changes as one request that the user sees and allows as a whole; if one change does not apply, nothing changes and the result names that change by its number and the reason.
- Put everything for one purpose in ONE `home apply`: for one card use `card set --place`; when you add several cards, first send each with `card set`, then, without waiting, place them all (with any moves, sizes and goals) in a single `home apply`. If the result says `unknown_widget`, check that every card is stored, then send the placement again. Never send Home changes one at a time: in Ask first each request is a separate confirmation, and a new change request replaces the one that waits.
- Widgets: `connections`, `today`, `recent_activity`, `whats_new`, `files`, `plan_info`, `feature_guide`, `activity`, `activity_rings`, `active_energy`, `resting_energy`, `steps`, `daylight`, `weight`, `body_composition`, `nutrition`, `calories`, `protein`, `fat`, `carbs`, `cholesterol`, `caffeine`, `saturated_fat`, `sugar`, `fiber`, `overnight`, `daytime`, `heart_rate`, `resting_heart_rate`, `hrv`, `cardio_recovery`, `sleep`, `calendar`, `reminders`, and `card:<id>` for your own cards.
- Goals use these units: `kg` (weight), `kcal` (calories, active_energy; `nutrition` is another name for calories, a limit unless you give a kind), `g` (protein, fat, carbs, saturated_fat, sugar, fiber; without a kind, `saturated_fat` and `sugar` are a limit and `fiber` is a minimum), `mg` (cholesterol; caffeine, with `limit` only), `count` (steps), `min` (daylight), `h` (sleep). A goal can be set without its widget on Home. The phone saves it and shows it when you or the user add the widget. The user can change or clear it. The goal editor shows that you set it.
- A source change can pick any number of sources for a widget. It counts as one change and the widget must already be on Home. The owner must have chosen every source for this agent in Agent Toolkit and in the widget’s Home chooser. Ask each time requires Review before Allow. Automatic requests have the same requirements and can be undone.
- Use unique, exact names from one grant on the selected phone. Check that phone in `syncky_run status --json` or `syncky_status`. `read targets` shows the read grants. Repeat `--calendar` or `--list` for several names. `home source` uses the write grant if it advertises each name exactly once, then tries the read grant. If neither grant covers every name, ask the owner to check Agent Toolkit and sync again.
- `--reason`: optional plain text, shown to the user in quotes.

For `home apply`, use one or more names in `calendars` or `lists` and copy the matching token from a single `read_targets.calendar_read`, `read_targets.reminder_read`, `action_targets.calendar_event` or `action_targets.reminder` entry. Use a phone’s token only with that phone. The token below is an example.

```json
{ "changes": [
    { "op": "source", "widget": "reminders", "lists": ["Shopping"], "target_set": "0123456789abcdef0123456789abcdef" }
] }
```

The user chose how your requests are handled: **Ask each time** (the request waits on the phone, up to 24 hours) or **Automatically** (it applies at once with no Allow; the user can undo it). You are not told which until you see the result. A widget that shows Health, Calendar or Reminders data shows data only if the user already turned that on; you cannot supply a missing consent, permission or choice of calendars.

### Layouts and schedule

```sh
syncky_run home layout save <id> --name "<name>"
syncky_run home layout set <id> --name "<name>" --widgets <widget[:compact|expanded|large]>,…
syncky_run home layout remove <id>
syncky_run home rule set <id> --layout <id> --from HH:MM [--until HH:MM] [--days mon,…]
syncky_run home rule remove <id>
syncky_run home schedule on|off [--default <id>] --if-revision <revision>
syncky_run home schedule --default <id> --if-revision <revision>
syncky_run home status [--to <phone>] [--wait <seconds>]
```

- You can see and change every layout and rule, including the user's. Layouts and rules use one ID space. Use 1–40 characters from `a–z`, `0–9`, `_` and `-`.
- There is no limit on layouts, rules or widgets per layout. Use a non-empty single-line name; narrow places in the app cut a long name. Only older phone versions return `too_many_layouts` or `too_many_rules`.
Layouts, rules, the schedule, status and the snapshot need the user's current Arrange Home consent; on `action_off`, ask the user to review Arrange Home for you.

- `layout save` saves Home as it is now, including earlier changes in the batch. `layout set` replaces the whole layout in the given widget order. A layout rebuilt from the snapshot loses other agents' cards, which you cannot see. Replacing an existing layout keeps its name. Use distinct widgets, with `compact`, `expanded` or `large` if supported. Removing a layout also removes its rules. Removing the default layout turns the schedule off.
- Rules use the phone's local time and run every day if you omit `--days`. With `--until`, the rule ends at that time. An end earlier than the start falls on the next day. `until` must differ from `from`. The default shows when no rule is active. Without `--until`, the rule lasts until another rule starts. If rules overlap, the first one in the user's list wins.
- Rules switch Home only while the schedule is on. Turning it off keeps all layouts and rules. If there is no default yet, the first rule saves the current Home as the default and turns the schedule on.
- To replace or remove an existing layout or rule, or change the schedule, pass `--if-revision <revision>` with the last revision you read from that phone. In JSON, put `if_revision` next to `changes`. The phone checks `if_revision` when it applies the request (in Ask first, when the user allows it). An outdated revision stops the whole batch before the changes are checked; a missing one stops at the change that needs it.
- `syncky_run home status` returns the same picture without changing anything, at most 30 times an hour. It runs without Review and leaves waiting requests in place (`paused` beyond the limit). Without `--wait`, read it with `home result <command_id>` after the receiver has checked; in on-request mode run `receive --once` first.

### Results

Every applied change or refusal with a Home result includes `home` with `revision`, `tiles`, `showing`, `schedule` and `layouts`. Declines, expiries and permission refusals have no snapshot. The snapshot omits goals, Health values, source picks and other agents' cards. If `home.truncated` is true, the snapshot is incomplete: an ID that is not listed can still exist. `made_by` appears only for your own items. A rule the user turned off shows `enabled: false`; replacing it keeps it off. Do not tell the user what other agents did.

- Tell the user that a Home change is done only after the phone's result says `applied`, `allowed` or `succeeded, result pending`. `sent` and `pending` do not mean it is done.
- `sent` means the relay accepted it. `pending` means it is still queued on this machine. Keep the same command id and read the outcome later with `home result`. Do not resend.
- `succeeded, result pending`: the change was made and the details have not arrived yet; read them with `home result`.
- If the phone cannot verify every source in Review, Allow is disabled and the request stays `waiting`. The owner can decline the existing request. Do not resend.
- `applied` or `allowed`: a change result also gives the position for add or move, the accepted value or cleared flag for a goal, and the layout ID for `layout save`. An add or move of a widget that is not on Home after the batch (removed later, or a layout switch) gets an empty row, as do changes without result fields.
- `declined`, `expired`, `withdrawn`, `replaced`, `closed`: the request ended without a change; no change number comes with these.
- Refused before reaching Home: `feature_off` (not turned on for you; with a date, not available before it), `action_off`, `plan_required`, `paused` (too many requests), `not_single`, `too_many_changes`, `unknown_change`, `unknown_widget`, `invalid_size`, `wrong_unit`, `bad_sources`, `too_many_widgets`.
- A refusal based on Home as it is now names the change number and a reason: `already_on_home`, `not_on_home`, `unknown_widget`, `unknown_position`, `invalid_size`, `no_goal`, `goal_out_of_range`, `health_widgets_off`, `cards_off`, `needs_agent_toolkit`, `event_widgets_off`, `bad_calendar`, `bad_list`, `unknown_layout`, `unknown_rule`, `too_many_layouts`, `too_many_rules`, `id_in_use`, `too_many_widgets`, `revision_required` or `home_changed`. If more than one change fails, `failures` lists them all (the first is also in `failed`): fix them all and send once. If the details are gone you get `refused` alone.
- `revision_required`: send the last revision you read from this phone. `home_changed` is a `conflict` in either mode. Read the new snapshot in that result and decide again. Do not resend blindly.
- `unknown_change` for a layout, rule, schedule or status command can mean the app on the phone needs an update.

- One request waits at a time: a newer request that the phone accepts replaces it (`replaced`); a newer one that is refused does not. After `declined`, do not ask again for the same thing unless the user asks you to.
- At most 20 requests an hour; beyond that `paused`.
- `health_widgets_off`: goals need "Your data on Home" and the Health category of this goal turned on by the user in Settings › Home. Tell them once.
- `event_widgets_off`: ask the owner to check Calendar and Reminders in Your data on Home, choose sources for the widget, and check in iOS Settings that Syncky has Full Access to Calendars or Reminders for that widget.
- `bad_sources`: name at least one calendar or list, each one once, and send again.
- `bad_calendar` or `bad_list`: at least one named source is unavailable for this request. Ask the owner to check the destinations for this agent and the widget’s Home sources, then sync again. The result does not tell you what else the owner picked or what the widget currently shows.

## Safety

- Cards and goals are your content. State facts; the app adds no assessment. Do not present a card or a goal as medical advice.
- Never put pairing codes, tokens or other secrets on a card, in a link or in a reason.
- Do not log card bodies, goal values or reasons.
