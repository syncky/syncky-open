# Syncky browser demo agent

An agent that runs only in a browser tab: a static page and one bundle, `demo.js`, built from [`src/`](src/). The hosted demo is `https://demo.syncky.app`, where anyone can pair Syncky Health with it and watch end-to-end encrypted Health data arrive, without running a server. The protocol code is a browser port of [`examples/minimal-agent/agent.mjs`](../minimal-agent/agent.mjs): the same three pinned `@hpke/*` packages, WebCrypto instead of `node:crypto`, `qrcode` 1.5.4 for the pairing QR and esbuild 0.28.1 for the bundle.

**In your browser, demo data lives only in this tab's memory and is lost when you close or reload it.** Pairing needs Syncky 0.3.0 or later. The keys, the bearer token, the pairing and every decrypted sample live in the tab's memory. The page reads and writes no cookie, `localStorage`, `sessionStorage`, IndexedDB or cache, loads nothing from a third party, has no analytics and talks only to the relay it was built for.

## What it does

1. **Start demo** generates an X25519 key pair and registers with the relay as a demo hub (`POST /v1/agents/register` with `"demo": true`).
2. It creates a public pairing (`POST /v1/pairings` with `"public": true`) and shows a version 3 HTTPS pairing link, its QR code and the pairing code. The link carries no credential. The short form is `https://<site>/pair#v=3<fingerprint>`, where the fingerprint is 22 characters and names a record stored on the relay (`POST /v1/pair-links` with the pairing id, the agent name, a salt and the fingerprint). The relay keeps that record with the agent's name and public key, the hub and pairing ids, the salt, the fingerprint and the expiry time; anyone who has the link can fetch these pairing details until the link expires, and the relay deletes the record 15 minutes after that, even when the demo or its hub ended earlier. If the relay is not eligible for short links or the page cannot confirm that the record was stored, it shows the long form `https://<site>/pair#v=3&…` with `r,h,p,k,n` and optional `s=http`. The pairing code has three groups of three digits. The first two groups and three choices for the last one are derived from the hub id, the pairing id and the page's public key; the page draws one of the three choices as the last group. The phone opens the link, joins, shows the first two groups and asks its owner to pick the last one among the three choices, then sends the pick in a `pair_pick` control envelope; the page keeps the code on screen until the pick arrives.
3. The page sends `confirmed` when the pick is the group it shows and arrives no later than 15 minutes after the link's expiry. It removes the phone on another pick, a late pick or no pick by then. If the link expires before a phone joins, choose **New pairing code** to create another.
4. It polls every 5 seconds (the relay's poll floor for demo hubs; 2 seconds while it waits for the pick, during the 15 minutes after the phone joined), opens each `sync` envelope from the confirmed phone, lists its samples (type, time, value; at most 500 rows) and acks the page.
5. **Add 250 mL water** and **Add a 10-minute mindful session** each send one sealed `commands` envelope to the phone; its ack shows `applied` or `rejected` with the reason. The relay allows a burst of up to 60 data envelopes per agent, then about one a minute (about 60 data envelopes per hour per agent sustained), within the per-token limit of 60 requests a minute shared with polling, ACKs and heartbeats. A 429 supplies `Retry-After`; the demo asks the user to wait before trying again.
6. **End demo** leaves the hub (`DELETE /v1/members/me` with `{"purge":true}`), so the phone shows that the agent left. Closing the tab sends the same request with `keepalive`. The relay also ends the demo exactly 1 hour after it starts, regardless of activity: it revokes the agent at the cap and deletes the hub within one 5-second alarm step. A visible "Demo ends in MM:SS" countdown ticks every second. Registration returns `demo_ends_at` and `demo_remaining_s`; the page adds the relay's remaining seconds to response receipt time, so client clock skew does not change the countdown (response transit time can delay the local end). At 0:00 it enters the same ended state as End demo and drops keys, pairing, samples and commands from memory.

Supported browsers: Safari 17 or later and current Chrome, on a page served over HTTPS (WebCrypto needs a secure context). Other browsers that lack it get a "not supported" note.

## Build

```bash
npm ci
node build.mjs --relay https://relay.syncky.app         # production app
node build.mjs --relay https://relay.example.test
```

`dist/` then holds `index.html`, `demo.css` and `demo.js`. The relay origin is a build constant. Pairing uses `https://syncky.app/pair#…` by default. A relay hostname of `relay-<label>.syncky.app` selects `<label>.syncky.app`. The fragment is not included in the browser's HTTP request to the pairing page. After installing, reopen the link or scan the QR code inside Syncky. The short form needs an HTTPS relay on the default port named `relay.syncky.app` or `relay-<label>.syncky.app`; any other relay gets the long form. The relay answers CORS only for the demo origins it is configured with, so serve `dist/` from such an origin, with a Content Security Policy like:

```
default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src https://relay.syncky.app; base-uri 'none'; form-action 'none'; frame-ancestors 'none'
```

## Tests

`npm test` (Node 22.15 or later): the shared vectors in `protocol/test-vectors/` (`test/vectors.test.mjs`: envelopes of both kinds and the negative cases, version 3 pairing codes, short-link fingerprints and long links on each supported site), the session against an in-memory relay with a scripted phone (`test/session.test.mjs`: pairing by the right pick through the short and the long link, a wrong pick, a late pick, no pick, an expired link, samples, writes and their acks, `Retry-After`, End demo, the hub ending on the relay, the countdown under clock skew and cleanup at 0:00), the pairing view (`test/view.test.mjs`: code visibility and QR/link cleanup across pairing phases) and the build (`test/build.test.mjs`: no storage API, no third-party URL, no inline script or style, the page's notice).

## Unsupported Health access requests

The thin agent offers generic send/inbox for `access_request` / `access_reply`; this example has no access command, decision UI, cooldown storage or scope mutation. It validates `access=request|reply` on control envelopes, mutually exclusive with `diagnostics`, and checks the authenticated inner type before safely skipping it with no reason/type/body output. Unmarked access inners, dual/malformed markers and kind/type mismatches are rejected safely. Both HPKE Auth and payload AEAD bind base AAD followed by optional `|control`, `|diagnostics=<value>` or `|access=<value>` in fixed order, without legacy fallback. The current phone, relay and thin agent use a 131072-byte cap for access envelopes and a 4096-byte cap for ordinary controls. Senders budget the complete serialized UTF-8 request and largest legal reply, including cryptographic overhead. Syncky 0.1.5 drops access requests above 4096 bytes. Unsupported/poison controls do not block cursor advancement, ACK or later ordinary sync processing. This demo relies on relay admission for byte limits. Its cursor stays in memory and reload starts a new session. Use the [thin agent access skill](../../agent/skills/syncky/SKILL.md#access-request) for explicit consent, outcomes and next-sync scope; update old endpoints rather than stripping markers.

The demo requests no Health scope in its pairing link. Use the [agent setup guide](../../agent/SETUP.md#5-pair-the-owners-iphone) to request scope and review access outcomes.
