---
name: syncky-home
description: Show cards and manage Home widgets, goals, layouts and the schedule once the user turns on each feature for this agent.
homepage: https://syncky.app/agents
metadata: {"openclaw":{"requires":{"bins":["node"]}}}
---

# Syncky Home

Use this skill for **Cards** and **Arrange Home** (widgets, goals, layouts and the schedule). Use the same pairing, runner and agent home as the main skill. Install the main skill first. This skill needs `syncky-agent` 1.0.0 or later (`syncky_run --version`). Stacks, swiped pages, full pages, live blocks and variables need 1.1.0. Update it if needed.

Both features are **off until the user allows them for this agent** in the app, under Settings › Home › Agents. App 1.1.0 has one Home switch there; older apps have two, Cards and Arrange Home. You cannot turn them on.

- Give the opening date for `not_before`. Otherwise follow `invited`, `invite_after` or the result’s `hint`.
- Only if all four are absent, for `feature_off` or `action_off` say:
  - Card: "Allow my cards on Home in Syncky: Settings › Home › Agents."
  - Home change: "Allow me to arrange Home in Syncky: Settings › Home › Agents."
  - If the setting is missing, ask the user to update Syncky.
- While Arrange Home is off for you, Relay refuses Home requests with `feature_off`. At most once every 24 hours it also sends the phone an invitation with nothing from your request. `invited: true` in the reply says that it did. Do not resend. When `status` lists `home` for the phone, send the request again. It waits for the user only if they chose Ask first.
- `plan_required`: cards need Agent Toolkit, arranging Home needs Sync + Relay or Agent Toolkit; Launch covers both. Say so once; do not retry.
- Do not resend a refused command unchanged.

## Cards

A card is one JSON object, at most 180 KB as sent. Phones that do not report `card_limits` accept 128 KB; the command checks this before it sends. Syncky draws it in its own look and shows an agent icon on the tile. Your agent's name and the time of the last update are in the card detail. No HTML, Markdown or colours of your own on the card itself; a button can open a page (see Full pages behind a button). Pictures go in an `image` block (see Live blocks). Write the text in the user's language and format your own numbers.

```sh
syncky_run card set --json card.json --wait 30
syncky_run card set --json card.json --place first --wait 30
syncky_run card remove calories-left --revision 42
syncky_run card result <command_id> [--to <phone>]
```

Every command prints its command id. With several confirmed phones, add `--to <member_id>` to these commands.

```json
{"schema":1,
"id":"calories-left",
"revision":41,
"generated_at":"2026-12-18T20:36:00Z",
"title":"Calories left",
"short_title":"Calories",
"icon":"food",
"tint":"teal",
"summary":"640 kcal left of 2,200. Protein 92 of 140 g.",
"stale_after":"PT6H",
"compact":[{"t":"value","value":"640","unit":"kcal","label":"left today"}],
"expanded":[{"t":"progress","items":[{"label":"Protein","value":92,"max":140,"unit":"g"}]},{"t":"text","style":"muted","text":"1,560 kcal logged today"}]}
```

- `id`: your key for the card (lowercase letters, digits, `-`, `_`; up to 40). Sending the same id again replaces the card. There is no limit on the number of cards; all cards of one agent together may use up to 4 MB on the phone (`too_many_cards` beyond that), so remove cards you no longer need.
- `revision`: a whole number that rises with every update, across all your cards; use the current Unix time in seconds, or your last revision plus one if that is higher. A remove needs a higher revision too. An equal or lower revision is ignored (`stale_revision`), also after a remove.
- `generated_at`: when you made this version (RFC 3339 with a time zone). `stale_after`: at least `PT1M`, default `P1D`; after it the card is shown as old.
- `title`, `short_title` and `summary` (required: it is read aloud and shown when nothing else can be drawn). A tile shows about 28 characters of `title` and 14 of `short_title`; the detail shows `title` whole and does not show `short_title`.
- `icon`: one of `food`, `run`, `heart`, `moon`, `sun`, `server`, `chart`, `note`, `bell`, `star`, `check`, `bolt`. `tint`: orange, teal, violet, berry, blue, amber, green, slate. Another name shows the default and the result warns about it.
- `compact`, `expanded`, `detail`: at least one, except for a question card (see Answer buttons). A missing size uses the next one.
- `large` (optional): the blocks for the double-height tile (full width, two rows). Leave it out and the phone fills that tile from `expanded` and then `detail`; send it when you want to choose what the large tile shows. It never replaces the other lists: a card with only `large` is refused, and older apps ignore `large`. With `home add` and `home resize`, your cards and some built-in widgets can be large: `activity`, `recent_activity`, `calendar`, `reminders`, `map` and `agent_status`.
- Send as much as the user needs within the card size limit, and put everything the user should see in `detail`: it scrolls and shows everything. A tile does not scroll, so plan each size with "What fits on a tile" below. What does not fit is cut on the tile, and the tile offers the detail. For a size you sent, the result lists what was cut under `warnings`; not every cut is reported, so no warning does not prove that everything fits. A size you left out borrows another and is not reported. With `--wait`, a warning line can also tell you that the large tile shows more: suggest that size to the user, and do not change a size the user chose unless they ask.

**What fits on a tile**

Approximate sizes in points, at the default text size on an iPhone 375 points wide.

| Tile | Space under the title | On a page of `pages` | Characters per line | Blocks, at most | List or table rows, at most |
|---|---|---|---|---|---|
| small (`compact`) | 138 × 77 | first page only | 20 | 3 | 2 |
| medium (`expanded`) | 315 × 77 | 315 × 63 | 45 | 6 | 3 |
| large (`large`) | 315 × 245 | 315 × 231 | 45 | 12 | 8 |

| Block | Height on small and medium | Height on large |
|---|---|---|
| Line of `text`, inline `timer` | 16 | 16 |
| `value`, `timer` | 43 | 43 |
| `value` with `label` or `change`, `timer` with `label` | 61 | 61 |
| Row of a `list`, title of a `list` | 20 | 20 |
| `chart` | 44 | 120 |
| `chart` with title and days | 74 | 138 |
| `image`, `map` | 44 to 72 | 80 to 240 |
| `gauge` | 28 to 74 | 98 |
| `button`, `toggle` | 44 | 44 |
| Link button | 32 | 32 |

- Blocks stand one under another. Add up their heights, plus 8 between two blocks.
- The small and medium tiles have room for one main block. On the small tile a `value` and a `chart` also fit together; both are drawn smaller. A `value` with a `label` leaves no room for text; a `value` without one, or a picture at its smallest, leaves room for one line of `text`. On the small and medium tiles, where the ring of a `gauge` has no room, the app draws it as a flat bar with its number. Put more in `large`.
- When room is short on the medium tile, a picture, map, chart or gauge gets smaller first. Then links, and `text` and inline timers at the end, are hidden before a `value`, `list`, chart or picture. If a `value` or `list` stands before a picture or map and both do not fit, the picture or map is hidden. On the medium tile, `pages` directly after a `value` that comes first stand beside it, and so does a `map` when the number and its label are short enough. On the large tile, blocks and rows go from the end.

Blocks (`t`):

| Block | Fields |
|---|---|
| `value` | `value` (text; a tile shows about 10 characters), `unit`, `label`, optional `change` and `trend` up, down or flat |
| `text` | `text` (a tile shows about 140 characters), `style` body or muted |
| `list` | `title`, `items` [{`text`, `value`, `url` or `document`}]; tiles show the first 2 or 3, the large tile up to 8 |
| `row` | `items`: 2 or more blocks side by side (the detail wraps them 3 to a line, only buttons 4); no row inside a row |
| `gauge` | `style` ring or arc, `rings` (a tile shows 3) [{`value`, `max`, `tint`}], `center` {`value`, `unit`}, `alt` |
| `progress` | `items` (a tile shows 4) [{`label`, `value`, `max`, `unit`, `tint`}] |
| `chart` | see Charts |
| `segments` | `parts` (a tile shows 6) [{`label`, `value`, `tint`}], `unit`, `alt` |
| `table` | `columns` (2 to 4 headers), `rows` (one cell per column, text or number), optional `title` and `align` (`start` or `end` per column; number columns go to the end). Tiles show the first 2, 3 or 8 rows, the detail all. Use it for real columns, such as days by measures or sets by reps; not inside a row |
| `map` | `places` (1 to `card_limits.map_places` in `status`; 1 to 8 if the phone does not report it) [{`lat`, `lon`, `label`}], optional `route` (2 to 200 points [`lat`, `lon`], drawn as a line), `alt` (required, read aloud). Syncky draws it on an Apple map and numbers the places in your order; the detail has a button for Apple Maps. Counts as the tile's one picture; not inside a row. The iPhone asks Apple for the map area |
| `pages` | `pages` (2 or more of {`blocks`}, up to `card_pages.max` of the phone), `fallback`. The user swipes between them. Put the most important page first: the small tile shows only that one. One per tile or detail, not inside a row or a page |

A card with two pages:

```json
{"t":"pages",
"fallback":"Chapter 7 today. 6 of 12 chapters read.",
"pages":[{"blocks":[{"t":"value","value":"Ch. 7","label":"Today"}]},{"blocks":[{"t":"list","items":[{"text":"Chapter 3","value":"Mon"},{"text":"Chapter 4","value":"Tue"}]}]}]}
```

Any block may carry `fallback` (plain text) for apps that do not know it yet. Always give one to `table`, `map` and `pages`: a phone that does not list `card_pages` in `status --json` shows it for `pages`. The phone tells you what it can draw: `syncky_run status` shows `cards` with the schema version, block names, chart styles, whether link and answer buttons work in that app version, and `large: true` when the app shows the large tile. The list does not name `map`: send a map anyway.

### SF Symbols

You can put `symbol` at the top level for the card header, on a `row` or `value` block, or on an entry in `list.items`. Use Apple's exact, case-sensitive system `name`, including variants such as `.fill`. Use ASCII letters and digits in segments separated by single dots, 1–128 characters including the dots. The phone skips names it cannot draw. Keep the essential information in the card text.

- `mode` is `monochrome` by default. Also available are `hierarchical`, `palette`, and `multicolor`. Use one card color in `tints`, or up to three in palette mode, in order. With no `tints`, the first three modes use the card tint (`slate` if unset). Multicolor uses Apple's built-in colors and applies an explicit tint to layers that use the foreground style.
- Optional `background` has a `shape` of `circle` or `rounded_square` and a `tint` from the card colors. Omit the background tint to use the card tint. `border` defaults to `false`. Set it to `true` to outline the background. Without a background, it draws an unfilled rounded-square outline. The app sizes the symbol and its outline for where they appear.
- Give an informative symbol a nonblank, single-line `label` for VoiceOver. Leave out tabs and other control characters. Omit it when the surrounding text already says the same thing. `variable_value` is an optional number from 0 to 1, used only by symbols that support variable rendering.

### Morning digest

These two objects are templates; for prices or a portfolio, add cards like those under Charts. Use your own data, set `generated_at` to when you made each card, and use a `revision` that rises with every update. Send each object in the array as its own `card set` command. If their order or sizes matter, then place all of them with one `home apply` (see Arranging Home), not with `--place` for each: in Ask first a newer request replaces the one that waits. New cards every day need a scheduled job on your side; without one, say so. Include the article links when `syncky_run status` reports `cards.links: true`. The headlines and forecast text remain useful on their own.

```json
[
{"schema":1,
"id":"news",
"revision":401,
"generated_at":"2026-12-19T07:00:00Z",
"title":"Morning headlines",
"symbol":{"name":"newspaper","mode":"hierarchical"},
"tint":"blue",
"summary":"A new tram line opens, and the library adds Sunday hours.",
"stale_after":"PT360M",
"links":[{"label":"Tram opening","url":"https://example.org/news/tram-opening"},{"label":"Library hours","url":"https://example.org/news/library-hours"}],
"expanded":[
{"t":"list",
"items":[
{"text":"New tram line opens downtown","url":"https://example.org/news/tram-opening"},
{"text":"Library adds Sunday opening hours","url":"https://example.org/news/library-hours"},
{"text":"Museum announces a winter exhibit"}]}]},
{"schema":1,
"id":"weather",
"revision":405,
"generated_at":"2026-12-19T07:00:00Z",
"title":"Vienna weather",
"symbol":{"name":"cloud.sun.fill","mode":"multicolor","border":true,"background":{"shape":"circle","tint":"blue"}},
"tint":"blue",
"summary":"Sunny at 8, cloudy by 10, rain at noon. Temperatures from 3 to 8 degrees.",
"stale_after":"PT360M",
"compact":[{"t":"text","text":"Sunny at 08:00, cloudy by 10:00. Rain from 11:00, heaviest at noon."},{"t":"value","value":"3–8","unit":"°C","label":"Morning temperatures"}],
"expanded":[
{"t":"list",
"items":[
{"text":"08:00 · Sunny","value":"3 °C","symbol":{"name":"sun.max.fill","tints":["amber"]}},
{"text":"10:00 · Cloudy","value":"6 °C","symbol":{"name":"cloud.fill","tints":["slate"]}},
{"text":"12:00 · Rain","value":"7 °C","symbol":{"name":"cloud.rain.fill","mode":"palette","tints":["slate","blue"]}}]}],
"detail":[
{"t":"row",
"symbol":{"name":"thermometer"},
"items":[{"t":"value","value":"3","unit":"°C","label":"Morning low"},{"t":"value","value":"8","unit":"°C","label":"Morning high"}]},
{"t":"list",
"items":[
{"text":"08:00 · Sunny","value":"3 °C","symbol":{"name":"sun.max.fill","tints":["amber"]}},
{"text":"10:00 · Cloudy","value":"6 °C","symbol":{"name":"cloud.fill","tints":["slate"]}},
{"text":"12:00 · Rain","value":"7 °C","symbol":{"name":"cloud.rain.fill","mode":"palette","tints":["slate","blue"]}}]},
{"t":"chart",
"style":"line",
"title":"Hourly temperature",
"x":["08:00","09:00","10:00","11:00","12:00","13:00"],
"series":[{"values":[3,5,6,8,7,6],"tint":"amber"}],
"format":{"unit":"°C"},
"alt":"3 degrees at 8, peaking at 8 degrees at 11, then 6 degrees at 13."}]}]
```

### Charts

One `chart` block: `style` line, area, bar or point; `series` (one or more; a tile draws the first 3) of {`name`, `values`, `tint`}, every series the same length and, with more than one, each with its own `name`, `null` for a gap; optional `x` labels of the same length, `rule` {`value`, `label`}, `band` {`low`, `high`, `label`}, `format` {`style` number, currency or percent, `currency` (three capital letters, required with the currency style), `unit`, `decimals` 0–4}, `highlight` (index, from 0), `zero`, `axes` auto or none, `title`, and `alt` (always write it: it is the chart's spoken description). A tile draws the newest 31 points of each series; the detail draws every point. Percent takes fractions (0.032 is 3.2 %). Series with different units go on separate charts, or send each as % change from the same start.

**Seven-day line with a change value**

```json
{"schema":1,
"id":"sample-btc",
"revision":310,
"generated_at":"2026-12-18T20:34:00Z",
"title":"Bitcoin",
"short_title":"BTC",
"icon":"chart",
"tint":"green",
"stale_after":"PT2H",
"summary":"Bitcoin 97,412 dollars, up 3.2 percent in 7 days.",
"compact":[
{"t":"value","value":"$97.4K","change":"+3.2%","trend":"up"},
{"t":"chart","style":"line","series":[{"values":[94390,95120,93880,95960,96240,96810,97412]}],"alt":"Up from 94,390 to 97,412 dollars in 7 days"}]}
```

**Two series as percent change with a zero rule**

```json
{"schema":1,
"id":"sample-fx",
"revision":96,
"generated_at":"2026-12-18T20:34:00Z",
"title":"Euro and pound in dollars",
"short_title":"EUR · GBP",
"icon":"chart",
"tint":"blue",
"stale_after":"PT6H",
"summary":"EUR/USD 1.0512, down 0.4 percent this week. GBP/USD 1.2688, up 0.3 percent.",
"expanded":[
{"t":"row",
"items":[{"t":"value","value":"1.0512","change":"−0.4%","trend":"down","label":"EUR/USD"},{"t":"value","value":"1.2688","change":"+0.3%","trend":"up","label":"GBP/USD"}]},
{"t":"chart",
"style":"line",
"series":[
{"name":"EUR/USD","values":[0,-0.0012,0.0011,-0.0023,-0.0034,-0.0054,-0.004],"tint":"blue"},
{"name":"GBP/USD","values":[0,0.0017,0.0009,0.0041,0.0035,0.0023,0.003],"tint":"orange"}],
"x":["Dec 12","Dec 13","Dec 14","Dec 15","Dec 16","Dec 17","Today"],
"rule":{"value":0},
"format":{"style":"percent","decimals":1},
"alt":"Change since December 12: euro in dollars down 0.4 percent, pound in dollars up 0.3 percent"},
{"t":"text","style":"muted","text":"Change since Dec 12, both against the dollar."}]}
```

**Area chart with a previous-close rule**

```json
{"schema":1,
"id":"sample-spx",
"revision":1288,
"generated_at":"2026-12-18T20:34:00Z",
"title":"S&P 500 today",
"short_title":"S&P 500",
"icon":"chart",
"tint":"green",
"stale_after":"PT1H",
"summary":"S&P 500 at 6,048, up 0.6 percent from the prior close of 6,012.",
"expanded":[
{"t":"value","value":"6,048.3","change":"+0.6%","trend":"up","label":"+35.9 · open · 15:34 ET"},
{"t":"chart",
"style":"area",
"series":[{"values":[6012,6020,6008,5999,6011,6026,6031,6024,6037,6041,6036,6044,6048]}],
"rule":{"value":6012.4,"label":"Prev close"},
"x":["9:30","10:00","10:30","11:00","11:30","12:00","12:30","13:00","13:30","14:00","14:30","15:00","15:30"],
"format":{"decimals":0},
"alt":"S&P 500 today: dipped below the prior close of 6,012 in the morning, then rose to 6,048"}]}
```

**Daily change as bars above and below zero**

```json
{"schema":1,
"id":"sample-portfolio",
"revision":58,
"generated_at":"2026-12-18T20:34:00Z",
"title":"Portfolio, daily change",
"short_title":"Portfolio",
"icon":"chart",
"tint":"violet",
"stale_after":"P1D",
"summary":"Portfolio up 1.1 percent this week: three days up, two down.",
"expanded":[
{"t":"chart",
"style":"bar",
"series":[{"values":[0.004,-0.006,0.009,-0.002,0.006]}],
"x":["Mon","Tue","Wed","Thu","Fri"],
"highlight":4,
"rule":{"value":0},
"format":{"style":"percent","decimals":1},
"alt":"Daily change this week: Monday +0.4, Tuesday −0.6, Wednesday +0.9, Thursday −0.2, Friday +0.6 percent"},
{"t":"text","style":"muted","text":"Three days up, two down. Bars below the line are losses."}]}
```

### What you get back

`ok`; `warnings` (the card is stored whole, but a tile cannot show all of it: each entry names the place, the reason `hidden` or `truncated` and the tile size `compact`, `expanded` or `large`; `default` means an unknown icon or tint was replaced; the detail still shows everything, so this needs no action unless the tile matters); `clipped` (a link the phone will not open was dropped; the entries name the place and the reason); `partial` (the app does not know a block and used its fallback or left it out); they can come together. Refused: `card_invalid` with the first bad field, `too_large`, `too_many_cards`, `stale_revision`, `not_single`, `feature_off`, `action_off`, `plan_required`, `quick_connection_off` (see Live blocks). `slow_down` means you updated one card more than 60 times in each of three clock hours in a row: update less often. `sent` means the relay accepted it. `pending` means it is still queued on this machine. Keep the same command id and read the outcome later with `card result`. Do not resend. A card's result never says whether the card is on Home, its size or position, or whether anyone looked at it.

With Cards on, Syncky puts a new card on Home by itself, normally at the end and in the small size, when the app is open and Arrange Home is off or set to Without asking. In Ask first, it offers all new cards to the user together on Home, without a notification; a card that your waiting Home request places is not in that offer. If a phone does not report `card_limits` and Arrange Home is on, it does not put a new card on Home by itself: use `--place` there. The user can also add a card with Add widget › From your agents. A card that the user removed stays off Home.

### Send a card and place it in one step

```sh
syncky_run card set --json card.json --place first|last|after:<widget>|before:<widget> [--size compact|expanded|large] [--save-layout <id>] [--wait <seconds>]
```

- Use this when the card needs a certain place or size. It sends the card and, right after it, the Home change. Do not wait between the two, and do not ask for `home status` first.
- Without `--size` a new card gets the small tile. If a chart or picture is only in `expanded`, use `--size expanded`.
- Use `--size large` when the card has several blocks to show at once: a chart with values and text, a longer list with answer buttons, a table, a workout summary. If the app has not reported `large: true`, the command asks for `expanded` and prints a warning. Check again after the phone syncs before you say that the app needs an update.
- If your last Home snapshot shows the card, the command moves it, and resizes it when you give `--size`. With `--wait` it also corrects this when the snapshot was missing or old. `--save-layout` also saves Home as it is after the change to that layout.
- It prints the command id of the card and, unless the card was refused, one for the Home change. With `--wait` it waits for both results and tells you whether the card is placed, stored but not placed by this command (with the reason), or not answered yet. With `--wait` it also retries a refused placement at most once, if it can correct it.
- If Arrange Home is off for you, the card can still arrive. Report both results, and for the Home request follow the `feature_off` rules above. The phone may still put a new card on Home by itself, so do not say it is missing.
- Tell the user whether the card and the Home request were sent, queued or refused. Say it is on Home only after the Home result is `applied` or `allowed`.

### Link buttons

As many as you need: `"links": [{"label": "Race recap", "url": "https://example.org/recap"}]`. The phone shows links only if it reports `cards.links: true`. The medium tile shows the first 2, only if there is room, and cuts labels longer than about 24 characters. The detail shows them all. Web pages, calls, messages and emails open when the user taps the link; for a shortcut, FaceTime or another app the app asks once. App versions before 1.1.0 ask before each open, unless the user always allows that exact HTTPS site.

- Web links: `https` only, a host name in ASCII (write an internationalized name in its `xn--` form) or an IP address, with an optional port; no user name or password. Hosts on the user's own network work too (`https://homeassistant.local:8123/`); the app shows the full host and says that it is on the local network when the user touches and holds the link, and before each open that it asks about.
- Other apps' links, `tel:`, `sms:` (recipient only, no message text), `mailto:`, `facetime:`, `facetime-audio:`.
- The user's own shortcuts: `shortcuts://open-shortcut?name=…` opens one, `shortcuts://run-shortcut?name=…` runs one, optionally with `&input=text&text=…`. Write spaces as `%20`. When the app asks before a shortcut, the user sees its name and your whole input text. After the first yes, the same shortcut can run without that question, also with another input.
- Refused and dropped from the card: links into Syncky itself, `http`, `javascript:`, `data:`, `file:`, `blob:`, `about:`, `app-settings:`, `workflow:`, `itms-services:`, `prefs:`, `app-prefs:`, `telprompt:`, `x-apple-…`, any other Shortcuts form.
- The destination receives everything in the link. Keep personal and health details, account identifiers, tokens and tracking identifiers out of URLs. Do not link straight to an action that changes data or commits a purchase, except a shortcut the user built and named. Never use a card to sell or unlock Syncky features.

A `list` item can carry its own link: `{"text": "Tram line opens", "url": "https://example.org/news/tram"}`. The app shows an Open button on that row of the medium tile and the card's detail. Item links follow the same rules as link buttons, on as many items as you like. `card set` warns about a link the phone will drop and still sends the card; the phone drops that link alone, keeps its item and reports `clipped` for the list. The small tile never shows item links and older app versions ignore them, so also put the one or two most important links in `links`.

### Answer buttons

Answer buttons are an open **question** from the main skill shown on your card.

1. Ask without waiting: `syncky_run ask "<title>" --option "<a>" --option "<b>"` (one or more options, no `--wait`). It prints the question's command id; its version is 1.
2. Send the card, with a higher `revision` if it exists already, and with `"answers": {"question": "<command id>", "version": 1}`.
3. Read the answer with `syncky_run inbox --type question_answer` and match phone, command id and version; check the final result in `sync` too. Nothing about the card is added to it.

The question must be yours, still open and not past its deadline; buttons on an older revision of the card stop working when you update it. A card with `answers` and no blocks is a question card; it still needs `schema`, `id`, `revision`, `generated_at`, `title` and `summary`. After the answer to a one-time question, update or remove the card. For a standing button ("+250 ml water"), after each answer ask a new question and update the card with its id; the buttons rest for 5 seconds after an answer. They work only while Notifications and Cards are on for you and the card is not old, on every tile except the small one and in the detail. If the answer should change something on the phone, send that request as usual; it gets its usual confirmation.

### Full pages behind a button

A button of your card can open a page that you draw yourself in HTML or Markdown: a report, an article, a plan, a comparison. No question is needed. Needs `card_documents` for the phone in `syncky_run status --json`.

The card needs its usual fields and a link or a `list` item that opens the page, for example `"links":[{"label":"Open report","document":"report"}]`.

```sh
syncky_run card set --json card.json --page report=report.md --page open=open.html
```

The next section shows a page in Markdown and one in HTML.

The small tile shows no buttons: there the user opens the card first and finds the button in its detail.

- `--page <name>=<file>` adds one page; several files, separated by commas, become one page. A link or a `list` item of the card opens it with `"document": "<name>"`. Every page needs a button that leads to it, on the card or on another page. Over MCP, put the pages into the card as `documents` (`id`, `format` `html`, `text`), with pictures as `data:` addresses; buttons inside pages are not checked there.
- A button inside a page is `<syncky-button>` with exactly one of these:
  - `page="name"` opens another page of this card. Markdown: `[text](page:name)`.
  - `href="https://..."` opens a site outside Syncky. An ordinary link does the same; both need a full `https` address.
  - `answer="1"` answers the question of the card with its first option, then the page closes. Markdown: `[text](answer:1)`.
  - `press="id"` presses the `button` block of the card with this id (see Live blocks), then the page closes. Markdown: `[text](press:id)`. Put that block on the tile or detail from which the page opens, because it shows what happened.
- The page already has the look of Syncky. Set no text size and no background, so it follows the text size of the iPhone and stays light.
- Scripts, forms, `<button>`, video, frames and anything loaded from an address never work. The command refuses most of these, but not addresses inside CSS or SVG: those stay empty on the phone.
- Pictures are PNG or JPEG files next to the page; the command puts them inside. All pages and pictures count toward the size of the one card. The command prints how many bytes the card has, how many this phone takes and how many are left. If it is too large, nothing is sent and the pages are listed by size, heaviest first.
- Shrink pictures first (on a Mac: `sips -Z 930 shot.png --out bar.png`; only for pictures larger than that, because it also enlarges small ones; it does not reduce the colours). For screenshots, a PNG with few colours is smaller than a JPEG. Example: three pictures of 390×380 and three of 585×930 pixels, as PNG with 32 colours, take 169,004 bytes and fit one card.
- To change a page, send the card again with a higher `revision` and all its pages. A phone without pages gets the card without them and their buttons, and stderr says so.
- No passwords, keys, tokens or health values in the card, the pages or the pictures.

### Let the user choose with pages

Use this when the user has to choose between things they need to see, such as designs or plans. Ask only for a decision that is the user's, with their approval or under a rule they gave.

Make the variants, take and shrink the pictures, look at every picture, write the card and the pages, send, and go on when the answer arrives. The first swiped page names the task, every option and the one you recommend, with the reason. Then one swiped page per option: a picture, one line and a row that opens its full page. Use the same option names in the card, the pages and `--option`.

`card.json`:

```json
{"title":"Search in the app",
"summary":"Bar or Panel? I recommend Bar.",
"detail":[
{"t":"pages",
"fallback":"Bar: a field at the top. Panel: a side panel. I recommend Bar.",
"pages":[
{"blocks":[{"t":"text","text":"Where should search go? I recommend Bar: it is always in sight."},{"t":"list","items":[{"text":"Bar","value":"recommended"},{"text":"Panel"}]}]},
{"blocks":[{"t":"text","text":"Bar: a field at the top of every screen."},{"t":"list","items":[{"text":"Bar, full page","document":"bar"}]}]},
{"blocks":[{"t":"text","text":"Panel: opens from the side."},{"t":"list","items":[{"text":"Panel, full page","document":"panel"}]}]}]}]}
```

The command fills in `schema`, `generated_at`, `id`, `revision`, `answers` and `stale_after`; leave them out.

`bar.md`:

```md
# Bar
<img src="bar.png" alt="Search field at the top">

- Always in sight
- Takes one line of every screen

[Take Bar](answer:1)
```

`panel.html`:

```html
<h1>Panel</h1>
<img src="panel.png" alt="Search panel on the right">
<p>More room for filters, one more tap.</p>
<syncky-button answer="2">Take Panel</syncky-button>
```

```sh
syncky_run ask "Where should search go?" --option Bar --option Panel --body "Bar: a field at the top. Panel: a side panel. I recommend Bar." --card card.json --page bar=bar.md --page panel=panel.html --wait --json
```

- All options also stand as buttons on the card itself. A page shows only the buttons you write into it. Without `--card` the command makes a simple card with one button per page.
- To show the option also on the swiped page, add an `image` block with a small picture (see Live blocks).
- The command prints the question's `command_id` on stderr before it waits. Run it in the background if your tool stops long commands. In a tool that allows commands by their text, such as Claude Code, call the installed copy, if there is one, instead of `syncky_run`, always written the same way: `~/.local/share/syncky-agent/node_modules/.bin/syncky-agent ask ...`; a home other than the default goes to the end as `--home <path>`. If the wait stops, never ask again: run `ask --result <command_id> --json`, called the same way as `ask`. `waiting` and `pending` mean: look again later. Ask again only if the command said that the question was not sent.
- The question ends after 24 hours; `--expires-in 2h` sets another time, at most `7d`. The choice is in `answer.option.label`.
- Follow the answer, also when it differs from your advice. No answer, or `expired`, is not a yes.
- A phone without cards or pages gets the question alone, and stderr says so. The title, the options and `--body` must be enough to answer.

### Live blocks

`image`, `button`, `toggle`, `timer`, `frames` and `video` make a card live. Read `card_live` for the phone in `syncky_run status --json` first:

- `state: "on"`: send live cards.
- `state: "quick_connection_off"`: send only the blocks listed in `card_limits.without_quick_connection`; without that list, send no live blocks. Buttons and switches then show but cannot be used. If the card needs them, tell the user once "Turn on Quick connection for me in Syncky: Connections › your agent › Agent Toolkit › Quick connection."
- `state: "not_covered"`: live cards need Agent Toolkit. Say so once.
- No `card_live`: check the newest sync first. If `card` is missing in the phone's `actions`, follow Cards and `feature_off` above. Only if `card` is there after a sync, suggest an update of Syncky.

| Block | Fields |
|---|---|
| `button` | `id`, `label` (up to 40 characters), optional `symbol`, `style` plain or primary, `wait_s`; can stand in a `row` |
| `toggle` | `id`, `label` (up to 60), `on` (the state you know), optional `detail` (up to 60), `symbol`, `wait_s` |
| `timer` | `end` to count down or `start` to count up (time with a zone), optional `label` (up to 40), `done` (up to 60), `style` large or inline |
| `image` | `mime` image/jpeg, image/png or image/heic, `w` and `h` in pixels (up to 4096 each, 16 million in total), `data` (base64), `alt` (up to 200) or `decorative: true`, optional `fit` cover or contain, `caption` (up to 80) |
| `frames` | `frames` [{`at` (RFC 3339), `blocks`}] (up to 48, at least 5 seconds apart, up to 12 blocks each), optional `repeat` `"daily"` (needs `tz`) or `{"every_s": n}`, `tz`, `until`, `transition` fade, slide or none |
| `video` | `id`, `source` {`kind`: `hls`, `url`: `https://…`}, optional `poster` (an image with `data`), `label` (up to 40) |

- An `id` takes 1–40 lowercase letters, digits, underscores or hyphens and occurs once per tile or detail; different frames, pages or lists of an `if` can repeat it. When the same control stands in several sizes, keep its type and `wait_s` the same. Of the live blocks, only a `button` can stand in a `row`.
- `every_s` is at least 10, and at least the time from the first to the last frame plus 5 seconds.
- The `url` of a `video` block can be any video or audio that the iPhone player plays, from any server except Syncky's own: an HLS stream, an MP4 or MOV file, or an audio file. Keep `"kind": "hls"` for all of them. It must start with `https://`. Syncky plays it without a question and shows the name of the server.
- A picture counts toward the size limit of the card: scale it down first.
- A timer and frames run by themselves. Do not send updates to move them. `"repeat": "daily"` with `"tz": "device"` shows the frames every day at the user's local time; give that card a long `stale_after`, such as `P30D`.

```json
{"schema":1,
"id":"workshop",
"revision":12,
"generated_at":"2027-01-10T18:00:00Z",
"title":"Workshop",
"summary":"The desk lamp is off. The print ends at 19:30.",
"expanded":[
{"t":"timer","end":"2027-01-10T19:30:00Z","label":"Print ends","done":"Print finished"},
{"t":"toggle","id":"desk_lamp","label":"Desk lamp","on":false},
{"t":"button","id":"pause_print","label":"Pause print","wait_s":60}]}
```

### Variables: buttons that change the card on the phone

A card can hold variables, and a button can change them on the phone without you. Use it when one tile has several things to set, such as light and ventilation. Needs `card_vars` for the phone in `syncky_run status --json`.

The part of a card with variables; the card also needs its usual fields (`schema`, `id`, `revision`, `generated_at`, `title`, `summary`):

```json
{"vars":{"screen":"main"},
"compact":[{"t":"value","value":"21","unit":"°C","label":"Living room"}],
"expanded":[
{"t":"if",
"var":"screen",
"is":"main",
"then":[{"t":"row","items":[{"t":"value","value":"21","unit":"°C","label":"Living room"},{"t":"set","label":"Light","set":{"screen":"light"}}]}]},
{"t":"if",
"var":"screen",
"is":"light",
"then":[
{"t":"row","items":[{"t":"text","text":"Brightness · now 50 %"},{"t":"set","label":"Back","set":{"screen":"main"}}]},
{"t":"row",
"items":[
{"t":"button","id":"light_25","label":"25 %","set":{"screen":"main"}},
{"t":"button","id":"light_50","label":"50 %","set":{"screen":"main"}},
{"t":"button","id":"light_100","label":"100 %","set":{"screen":"main"}}]}]}]}
```

Here a light button also goes back to the main part. Without its `set` the part stays open.

A button has three uses:

| The button | Write |
|---|---|
| sends the press to you | `button` |
| changes variables on the phone and sends you nothing | `set` block |
| does both at once | `button` with `set` |

A variable can also be `true` or `false`. With `"rooms": false` in `vars`, this block in `large` or `detail` shows and hides details:

```json
{"t":"if",
"var":"rooms",
"is":true,
"then":[{"t":"list","items":[{"text":"Bedroom","value":"19 °C"},{"text":"Bath","value":"23 °C"}]},{"t":"set","label":"Hide rooms","set":{"rooms":false}}],
"else":[{"t":"set","label":"Show rooms","set":{"rooms":true}}]}
```

- `vars` gives each variable its first value: `true`, `false` or a string. Names and strings have the form of a card ID. Declare every variable that `if` and `set` name; `is` and the values in `set` have the type of the first value.
- `if` shows the list `then` while the variable has the value `is`, otherwise the list `else`, which is optional. The lists take the blocks that a page of a `pages` block takes, and further `if` blocks, but no `pages` and no `frames`. A card can nest at most 31 objects and lists in each other, which is about 14 `if` blocks. An `if` can also stand on a page and in a `row`, not in `frames`; in a `row` its lists take only what a `row` takes.
- `set` needs `label` (up to 40 characters) and `set`; `symbol` and `style` are optional, as for a `button`. `set` has no `id` and no `wait_s`; `if` and `set` have no `fallback`. A `toggle` takes no `set`.
- Syncky adds no Back button and closes nothing by itself. All sizes share the values: in each size that uses a variable, show something for every value, and put a `set` block that leads back into every part that the user can open.
- `set` on a `button` works at once when the phone takes the press, before you answer. A failure does not undo it. Answer it as any press (see When the user presses). The user sees the result even when the button is no longer drawn.
- A new revision keeps the current values. To go back to the first values, for example to close a part, send one revision with `"vars_reset": true` at the top level of the card, and leave it out of the next one. A restart of the app also brings back the first values.
- The `id` of a `button`, `toggle` or `video` occurs once in a list. The same `id` in `else` or in another `if` is the same control: keep its type and `wait_s`. Do not use it both inside and outside an `if` in the same size.
- On tiles of such a card, buttons and toggles keep their room and other blocks give way. The medium tile holds two rows of them and no more. A `value` above a row of buttons does not fit there: put it into the row, as in the example. A row of only `button` and `set` blocks shows up to `card_vars.row_buttons` of them, any other row three.
- The small tile shows the first values and no `set` block.
- While Quick connection is off, `set` blocks work. A `button` is shown but cannot be used and changes nothing.
- For a phone without `card_vars` the command sends only the blocks that the first values show, and says so on stderr. MCP sends the card as written: such a phone leaves out `if` and `set` blocks, so send it a card without them.

### A button that calls your server

A `call` block is a button that makes the phone send one HTTPS request straight to your own server, without Relay and without `syncky-agent`. Use it when an action must start fast and your server can pass it on, for example to Home Assistant to open a gate. For everything else use a `button`: you get its press as an event, and you can answer it. Needs `syncky-agent` 1.1.0 and `card_call` for the phone in `syncky_run status --json`.

```json
{ "t": "call", "id": "gate_open", "label": "Open gate", "url": "https://agent.example.com/hooks/gate", "key": "whsec_<your key>" }
```

- **The user allows it first.** Calls are off until the user allows them for you, and the phone asks once for each host. `card_call.allowed` in the status says whether calls are on, not for which hosts. While it is `false`, use an ordinary `button` for the action, or tell the user that the first tap asks. Use one host for all your calls.
- **The phone does not ask before each tap.** For an action that can do harm, such as opening a gate, let a `set` block open a part with the `call` and a Back button (see the variables above), so that one wrong tap does nothing.
- `id`, `label`, `symbol` and `style` are those of a `button`, and it stands where a `button` can. It has no `wait_s` and no `fallback`. The small tile does not show it, and a button of an HTML page cannot press it. With `set` it also changes variables as soon as the call starts. A failed call does not change them back, so do not let a variable say that the gate is open.
- `url` is `https` with a public host name. An IP address, `http`, a home or VPN name such as `.local`, `.lan`, `.internal`, `home.arpa` or `.ts.net`, a Syncky host, a user name or password and a `#` part refuse the card. Point it at your own server that makes the check below, not directly at another service that does not check the signature.
- `key` signs the call: `whsec_` and 32 random bytes as base64url without `=`, 43 characters. Let a script make one, for example `"whsec_" + randomBytes(32).toString("base64url")` with `randomBytes` from `node:crypto`. Put it in place of the whole `whsec_<your key>` above, and give your server the same text, not decoded. Always send a key: without one, anyone who knows the address can call it. Never show the key or the full address in a text, a log or a chat, and keep the card file private, because it holds both. Put no other secret, such as a Home Assistant token, into the card; that stays on your server.
- To stop a button at once, stop accepting its key on your server. Taking it out of the card works only when the phone has received the new card. Change the key when a phone is lost or removed.
- After your connection was removed and is back, send your cards again with a higher `revision`. Until then a button that had a `key` stays off, or its card is gone. The first tap on a call then asks the user again for each host.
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

### When the user presses

```sh
syncky_run card events --wait 60 [--card <id>]
syncky_run card signal --json result.json [--to <phone>]
```

1. `card events` prints one JSON object per press, with `from` (the phone), `card`, `revision`, `block`, `kind` (`press` or `toggle`), `event_id` and `expires_at`, and marks it read. Handle every line; it is not printed again.
2. Check `expires_at` (Unix seconds) right before you act. If it has passed, do nothing: the user has already seen that no answer came. `wait_s` in the block sets this time, 5 to 900 seconds, 30 by default. Give slow work a longer one.
3. Do only what the label of that block said in that `revision`, and send the result to the same phone with `--to <from>`. In a toggle event, `value` is the state the user wants.
4. If it worked, send the card again with a higher `revision` and the real result, such as the new `on`. Never show a state you have not checked.
5. If it failed, send a signal before any new revision, because a new revision counts as success. The user sees `text` (up to 80 characters):

```json
{"card":"workshop","block":"desk_lamp","kind":"event_result","data":{"event_id":"p-81c2","ok":false,"text":"The lamp does not respond."}}
```

With `ok: true` a button shows that it is done, without a new card. A toggle goes back to the state in the card, so send a new revision.

Offer buttons and toggles only while something answers them: your session waiting in `card events`, or a program the user asked for. Otherwise use Answer buttons. MCP has no tool that waits for a press: poll `syncky_inbox` with type `card_event` and answer with `syncky_send` and a `card_signal` action.

## Arranging Home

```sh
syncky_run home add <widget> [--size compact|expanded|large] [--after <widget> | --before <widget> | --first | --last]
syncky_run home remove <widget>
syncky_run home move <widget> (--after <widget> | --before <widget> | --first | --last)
syncky_run home resize <widget> compact|expanded|large
syncky_run home goal <widget> <value> --unit <unit> [--kind minimum|limit|journey] [--start <value> [--start-date YYYY-MM-DD]]
syncky_run home goal <widget> --clear
syncky_run home source calendar --calendar "Family" --calendar "Work" [--to <phone>] [--wait <seconds>]
syncky_run home source reminders --list "Shopping" [--to <phone>] [--wait <seconds>]
syncky_run home apply --json changes.json [--reason "<text>"] [--to <phone>] [--wait <seconds>]
syncky_run home result <command_id> [--to <phone>]
```

```json
{"changes":[
{"op":"add","widget":"calories","size":"compact","last":true},
{"op":"goal","widget":"calories","value":2200,"unit":"kcal"},
{"op":"move","widget":"calendar","first":true},
{"op":"resize","widget":"calendar","size":"large"}],
"reason":"Calendar first, and what is left of 2,200 kcal today."}
```

This example needs Calendar on Home already. Your own card is `"widget":"card:<id>"`; a place is `"first":true`, `"last":true`, `"after":"<widget>"` or `"before":"<widget>"`.

- One command is one request with one change. `home apply` sends up to 50 changes as one request that the user sees and allows as a whole; if one change does not apply, nothing changes and the result names that change by its number and the reason.
- Put everything for one purpose in ONE `home apply`. Normally `card set` alone is enough: Syncky places or offers the new card. When a position or size matters, or the phone does not report `card_limits` and Arrange Home is on, use `card set --place` for one card; for several, send each with `card set`, then, without waiting, place them all (with any moves, sizes and goals) in a single `home apply`: `add` for each new card, also if Syncky has just placed it; `move` and `resize` for older ones. If the user has rearranged a new card, `add` keeps their change: read the returned Home before you report its place or size. An update of a card never moves it or puts it back. "Waiting for the owner on the phone" means that the phone uses Ask first. If the result says `unknown_widget`, check that every card is stored, then send the placement again. Never send Home changes one at a time: in Ask first each request is a separate confirmation, and a new change request replaces the one that waits.
- Widgets: `connections`, `today`, `recent_activity`, `whats_new`, `files`, `plan_info`, `feature_guide`, `activity`, `activity_rings`, `active_energy`, `resting_energy`, `steps`, `daylight`, `weight`, `body_composition`, `nutrition`, `calories`, `protein`, `fat`, `carbs`, `cholesterol`, `caffeine`, `saturated_fat`, `sugar`, `fiber`, `overnight`, `daytime`, `heart_rate`, `resting_heart_rate`, `hrv`, `recovery_hrv` (heart rate variability during recovery), `cardio_recovery`, `cardio_fitness`, `sleep`, `water`, `agent_status`, `map`, `calendar`, `reminders`, and `card:<id>` for your own cards. `water` takes `compact` and `expanded`; `agent_status` also takes `large`. `connections`, `today`, `files`, `plan_info`, `whats_new` and `feature_guide` have only `expanded`; `activity` and `recent_activity` have `expanded` and `large`. `water` and `agent_status` have no goal for agents. `agent_status` shows the connections on the phone; you see only its ID and size. `map` shows the user's own position; you see only its ID and size, never the position, and the user allows it in iOS.
- Goals use these units: `kg` (weight), `kcal` (calories, active_energy; `nutrition` is another name for calories), `g` (protein, fat, carbs, saturated_fat, sugar, fiber), `mg` (cholesterol, caffeine), `count` (steps), `min` (daylight), `h` (sleep). Without `--kind`, weight is a `journey` to a target, calories, fat, carbs, saturated_fat, sugar, cholesterol and caffeine are a `limit`, and the others are a `minimum`. You can choose between `minimum` and `limit` for calories, protein, fiber, fat, carbs, saturated_fat, sugar and cholesterol. To give a starting weight, use `--kind journey --start <kg>`; in JSON `"kind": "journey", "start": 81`. A goal can be set without its widget on Home. The phone saves it and shows it when you or the user add the widget. The user can change or clear it. The goal editor shows that you set it.
- A source change can pick any number of sources for a widget. It counts as one change and the widget must already be on Home. The owner must have chosen every source for this agent in Agent Toolkit and in the widget’s Home chooser. In Ask first the user has to open Review before Allow. In Without asking the same requirements apply, and the user can undo the change.
- Use unique, exact names from one grant on the selected phone. Check that phone in `syncky_run status --json` or `syncky_status`. `read targets` shows the read grants. Repeat `--calendar` or `--list` for several names. `home source` uses the write grant if it advertises each name exactly once, then tries the read grant. If neither grant covers every name, ask the owner to check Agent Toolkit and sync again.
- `--reason`: optional plain text, shown to the user in quotes.

For `home apply`, use one or more names in `calendars` or `lists` and copy the matching token from a single `read_targets.calendar_read`, `read_targets.reminder_read`, `action_targets.calendar_event` or `action_targets.reminder` entry. Use a phone’s token only with that phone. The token below is an example.

```json
{"changes":[{"op":"source","widget":"reminders","lists":["Shopping"],"target_set":"0123456789abcdef0123456789abcdef"}]}
```

The user chose how your requests are handled: **Ask first** (the request waits on the phone, up to 24 hours) or **Without asking** (it applies at once with no Allow; the user can undo it). You are not told which until you see the result. A widget that shows Health, Calendar or Reminders data shows data only if the user already turned that on; you cannot supply a missing consent, permission or choice of calendars.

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
Layouts, rules, the schedule, status and the snapshot need the user's current Arrange Home consent. For `not_before`, give the opening date. Otherwise, follow the invitation or the result’s `hint`.

- `layout save` saves Home as it is now, including earlier changes in the batch. `layout set` replaces the whole layout in the given widget order. A layout rebuilt from the snapshot loses other agents' cards, which you cannot see. Replacing an existing layout keeps its name. Use distinct widgets, with `compact`, `expanded` or `large` if supported. Removing a layout also removes its rules. Removing the default layout turns the schedule off.
- Rules use the phone's local time and run every day if you omit `--days`. With `--until`, the rule ends at that time. An end earlier than the start falls on the next day. `until` must differ from `from`. The default shows when no rule is active. Without `--until`, the rule lasts until another rule starts. If rules overlap, the first one in the user's list wins.
- Rules switch Home only while the schedule is on. Turning it off keeps all layouts and rules. If there is no default yet, the first rule saves the current Home as the default and turns the schedule on. From app 1.1.0, if Home shows a saved layout unchanged, a change of its widgets is also saved in that layout, even if the user picked it by hand.
- To replace or remove an existing layout, rule or stack, or change the schedule, pass `--if-revision <revision>` with the last revision you read from that phone. In JSON, put `if_revision` next to `changes`. The phone checks `if_revision` when it applies the request (in Ask first, when the user allows it). An outdated revision stops the whole batch before the changes are checked; a missing one stops at the change that needs it.
- `syncky_run home status` returns the same picture without changing anything, at most 30 times an hour. It runs without Review and leaves waiting requests in place (`paused` beyond the limit). Without `--wait`, read it with `home result <command_id>` after the receiver has checked; in on-request mode run `receive --once` first.

### Stacks

A stack shows several widgets in the place of one. The user swipes between them, and the stack can change by itself. Stacks need a phone that lists `home_stacks` in `syncky_run status --json`. Otherwise the whole request fails with `stacks_unsupported` and nothing is sent. Check the newest sync first. If `home` is missing in the phone's `actions`, follow `feature_off` above. Only if `home` is there after a sync, suggest an update of Syncky.

```sh
syncky_run home stack set --widgets <widget>,<widget>,… [--size compact|expanded|large] [--interval 0|5|10|15|30|60] [--order in_turn|smart] [--allow-show]
syncky_run home stack set <id> --widgets <widget>,<widget>,… --if-revision <revision> [the same options]
syncky_run home stack remove <id> --if-revision <revision>
syncky_run home stack show <id> <widget> [--reason "<text>"] [--for <seconds>]
```

- `stack set` without an ID makes a stack; the phone assigns the ID, so read it in `stacks` of the result. With an ID it changes that stack, also one the user made. Options you leave out stay as they are.
- Name two or more different widgets in the order to show them, up to `home_stacks.max_widgets` of the phone. Each must be on Home or added earlier in the same `home apply`. The stack stands where its first widget was. A widget you leave out of a changed stack stays on Home.
- Pass `--if-revision` to change or remove a stack, or to take a widget out of another one.
- Every widget must offer the stack's size. A new stack takes the size of its first widget.
- `--interval` is the seconds between widgets, 10 for a new stack; with `0` only the user changes them. With `--order smart` the phone chooses which comes first and does not tell you.
- `connections`, `whats_new`, `files`, `plan_info` and `feature_guide` cannot be in a stack. Home holds up to `home_stacks.max_stacks` stacks.
- `--allow-show` (`"allow_show": true` in JSON) asks the user to let you use `stack show` on this stack.
- `stack remove` separates the widgets and leaves them on Home.

To stack new widgets, send everything in ONE `home apply`:

```json
{"changes":[
{"op":"add","widget":"today","last":true},
{"op":"add","widget":"recent_activity","size":"expanded","last":true},
{"op":"stack_set","widgets":["today","recent_activity"],"interval_s":10}],
"reason":"Today and recent activity in one place."}
```

`stack show` brings one widget to the front for a time, on a phone that reports `home_stacks.show: true`. Use it when something is worth a look now.

- In Without asking it applies at once. In Ask first the user allows it once for each stack; `allow_show` in `stacks` says whether you may. If the user turned it off, the answer is `declined`: do not ask again.
- `--reason` is one line of up to 80 characters, shown with your name. Put no Health value in it unless the user asked for that.
- `--for` is 60 to 86400 seconds, 3600 by default. At most 60 requests an hour for a stack, at least 5 seconds apart (`rate_limited`).
- `accepted: true` does not mean that the user saw it. Never say so, and never say which widget of a stack shows now.

### Results

Every applied change or refusal with a Home result includes `home` with `revision`, `tiles`, `showing`, `schedule` and `layouts`. A phone that supports stacks adds `stacks`: `stack`, `widgets`, `size`, `interval_s`, `order` and `allow_show`. A request with only `stack_show` returns no snapshot. Declines, expiries and permission refusals have no snapshot. The snapshot omits goals, Health values, source picks and other agents' cards. If `home.truncated` is true, the snapshot is incomplete: an ID that is not listed can still exist. `made_by` appears only for your own items. The snapshot does not say who last changed Home. The schedule, a Focus or a new card can change `revision` or `showing`. `made_by` marks only a layout you made and can disappear later. `decided: user` means that a waiting request was allowed, possibly by a switch to Without asking. Do not remove or replace a layout based on these fields alone. A rule the user turned off shows `enabled: false`; replacing it keeps it off. Do not tell the user what other agents did.

- Tell the user that a Home change is done only after the phone's result says `applied`, `allowed` or `succeeded, result pending`. `sent` and `pending` do not mean it is done.
- `sent` and `pending` mean the same as for a card (see What you get back). Do not resend; read the outcome with `home result`.
- `succeeded, result pending`: the change was made and the details have not arrived yet; read them with `home result`.
- If the phone cannot verify every source in Review, Allow is disabled and the request stays `waiting`. The owner can decline the existing request. Do not resend.
- `applied` or `allowed`: a change result also gives the position for add or move, the accepted value or cleared flag for a goal, and the layout ID for `layout save`. An add or move of a widget that is not on Home after the batch (removed later, or a layout switch) gets an empty row, as do changes without result fields.
- `declined`, `expired`, `withdrawn`, `replaced`, `closed`: the request ended without a change; no change number comes with these.
- Refused before reaching Home: `feature_off` (not turned on for you; with a date, not available before it), `action_off`, `plan_required`, `paused` (too many requests), `not_single`, `too_many_changes`, `unknown_change`, `unknown_widget`, `invalid_size`, `wrong_unit`, `bad_sources`, `too_many_widgets`.
- A refusal based on Home as it is now names the change number and a reason: `already_on_home`, `not_on_home`, `unknown_widget`, `unknown_position`, `invalid_size`, `no_goal`, `goal_out_of_range`, `health_widgets_off`, `cards_off`, `needs_agent_toolkit`, `event_widgets_off`, `bad_calendar`, `bad_list`, `unknown_layout`, `unknown_rule`, `too_many_layouts`, `too_many_rules`, `id_in_use`, `too_many_widgets`, `unknown_stack`, `too_many_stacks`, `cannot_stack`, `not_in_stack`, `rate_limited`, `revision_required` or `home_changed`. If more than one change fails, `failures` lists them all (the first is also in `failed`): fix them all and send once. If the details are gone you get `refused` alone.
- `revision_required`: send the last revision you read from this phone. `home_changed` is a `conflict` in either mode. Read the new snapshot in that result and decide again. Do not resend blindly.
- `quick_connection_off` on a `stack_show`: that card is paused because Quick connection is off for you. Nothing in the request was applied. Do not resend.
- `unknown_change` for a layout, rule, schedule or status command can mean the app on the phone needs an update.

- One request waits at a time: a newer request that the phone accepts replaces it (`replaced`); a newer one that is refused does not. After `declined`, do not ask again for the same thing unless the user asks you to.
- At most 120 requests an hour; beyond that `paused`.
- `health_widgets_off`: goals need "Your data on Home" and the Health category of this goal turned on by the user in Settings › Home. Tell them once.
- `event_widgets_off`: ask the owner to check Calendar and Reminders in Your data on Home, choose sources for the widget, and check in iOS Settings that Syncky has Full Access to Calendars or Reminders for that widget.
- `bad_sources`: name at least one calendar or list, each one once, and send again.
- `bad_calendar` or `bad_list`: at least one named source is unavailable for this request. Ask the owner to check the destinations for this agent and the widget’s Home sources, then sync again. The result does not tell you what else the owner picked or what the widget currently shows.

## Safety

- Cards and goals are your content. State facts; the app adds no assessment. Do not present a card or a goal as medical advice.
- Never put pairing codes, tokens or other secrets on a card, in a link or in a reason.
- A press is a request for what the label says, nothing more. Put no purchase, deletion or unlock behind a button unless the user asked for that button.
- Do not log card bodies, goal values or reasons.
