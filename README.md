# Syncky Health: open protocol, Apple Health MCP agent and reference server

Connect your own AI agent to your iPhone: two-way Apple Health, iPhone actions and cards on Home. A local MCP server and shell skill, an end-to-end encrypted relay, permission per Health type and per feature; no account.

Syncky Health sends the Apple Health data you choose from your iPhone to your own AI agent, such as Claude Code, OpenClaw, Hermes or Codex (local MCP server or shell skill), or your own server. The AI agent route is end-to-end encrypted. Your agent and your server can both write entries back into Health once you allow writing on the iPhone, so the connection is two-way: read and write. Setup, connection tests and local file export are free. Sync covers direct-server delivery and write-back, Sync + Relay adds agent delivery, and Agent Toolkit adds optional iPhone actions and agent cards on Home. Launch access: if your Apple Account first got Syncky Health from the App Store before 1 January 2027 (00:00 UTC), Launch includes the features of all three plans at no charge until your Launch grace ends. Paid plans need Syncky 1.0.0 or later. See [pricing](https://syncky.app/pricing). No Syncky account required.

Client health-data envelopes are end-to-end encrypted (HPKE Auth + ChaCha20-Poly1305): the relay sees delivery metadata and emits plaintext hub notices, but sees no health values. The app can also send straight to a server the user runs, with no relay at all. The user's agent or server receives plaintext, and a chosen model sees what the agent supplies.

## What your agent can do

- **Health sync.** Your agent or server receives the Apple Health data you choose and can write entries back for the types you allow.
- **Agent Toolkit.** Your agent can act on your iPhone: add a calendar event, set a reminder, find a free slot, or send a notification with a question you answer there. Each feature stays off until you turn it on for that agent.
- **Cards and widgets on Home.** With Agent Toolkit, your agent can show its own cards on Home in Syncky, with text, lists, progress or charts. With Arrange Home, included in Sync + Relay and Agent Toolkit, it can also change widgets, goals and layouts.

Agent Toolkit and Home features need Syncky 1.0.0 or later on the iPhone and agent 1.0.0 or later. Cards and Arrange Home open on their start date; before it, Relay refuses the request and gives the date.

**Website:** [syncky.app](https://syncky.app) · [agent setup](https://syncky.app/agent) · [writing to Apple Health](https://syncky.app/write-to-apple-health) · [options compared](https://syncky.app/apple-health-mcp)

```text
Agent route: end-to-end encrypted, no inbound port on your side
  iPhone (Syncky Health) --sealed--> Syncky Relay <--outbound HTTPS-- your agent (@syncky/agent)
                                     queues ciphertext,              local MCP server and CLI;
                                     sees no health values           writes for allowed types go back the same way

Direct route: no Syncky service in between
  iPhone (Syncky Health) --HTTP(S)--> your server (webhook, Home Assistant, n8n or the own-server template)
                                      a compatible server can return writes for allowed types in its reply
```

Use HTTPS for remote servers. The Home Assistant LAN recipe receives data only; the n8n and own-server recipes can return permitted writes in their data reply.

[![Glama MCP server score](https://glama.ai/mcp/servers/syncky/syncky-open/badges/score.svg)](https://glama.ai/mcp/servers/syncky/syncky-open)
[![npm](https://img.shields.io/npm/v/@syncky/agent)](https://www.npmjs.com/package/@syncky/agent)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)
[![Node.js](https://img.shields.io/node/v/@syncky/agent)](https://nodejs.org)

[![Download on the App Store](https://syncky.app/app-store-badge.svg)](https://apps.apple.com/app/id6827472070)

Get [Syncky Health on the App Store](https://apps.apple.com/app/id6827472070) or visit [syncky.app](https://syncky.app). Agents that read web pages can do the agent-side setup themselves from [syncky.app/agent](https://syncky.app/agent); you confirm on the iPhone. In Hermes, install the skill and start setup with its `/syncky` command, as the [Hermes guide](https://syncky.app/guides/hermes) shows.

## Install for an MCP client

Requires Node.js ≥22.15 and npm. On Windows, use the same POSIX recipe with Linux Node inside WSL, keep the agent home on the Linux filesystem and run the MCP command there. The npm package embeds its runtime packages and has no runtime dependencies. Start the local stdio server with:

```sh
npx -y @syncky/agent mcp
```

The client examples below apply when the client runs on macOS or Linux, including inside WSL. For a native Windows client, use its WSL configuration in the [client guides](https://syncky.app/guides).

Use this JSON for a client that expects `mcpServers`.

```json
{"mcpServers":{"syncky":{"command":"npx","args":["-y","@syncky/agent","mcp"]}}}
```

Pair first using `SKILL.md` or the [operator guide](agent/SETUP.md). Use the same `SYNCKY_AGENT_HOME` during setup and in the MCP client's environment variables when selecting a custom home. Grant only the read/write types you want to share. Delivery can be delayed because iOS schedules background work and Health reads require an unlocked iPhone.

### Cursor

[Add to Cursor](https://cursor.com/en/install-mcp?name=syncky&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsIkBzeW5ja3kvYWdlbnQiLCJtY3AiXX0%3D)

The default home is `~/.syncky-agent`; add `env.SYNCKY_AGENT_HOME` only for a custom home, using the absolute path of the same initialized/paired home used by your receiver. JSON environment-variable values do not expand `$HOME` or `~`; use the absolute path in the runtime that runs the agent.

For manual configuration, merge this server into global `~/.cursor/mcp.json` or project `.cursor/mcp.json`, preserving other servers:

```json
{"mcpServers":{"syncky":{"command":"npx","args":["-y","@syncky/agent","mcp"]}}}
```

Cursor enables MCP tool approval by default. Do not auto-allow `syncky_send` or `syncky_ack`; approve only writes, iPhone actions, diagnostics requests and access requests you intend. Cursor's `mcp.json` cannot disable individual tools, so this recipe leaves both mutating tools available and is not a read-only setup. You can toggle the whole server in **Customize**. A write is applied only when its type is in the app write allowance (device-wide) or granted to this agent at pairing, within the agent's write scope, and authorized by HealthKit (iOS write permission). The [operator guide's security rules](https://github.com/syncky/syncky-open/blob/main/agent/SETUP.md#6-security-rules) still apply. A command that needs permission can wait on Home. Check for the final `applied` reply before treating a write as saved. MCP does not start a receiver or complete pairing; keep one receiver per home.

### Claude Desktop

For manual local setup, the [official MCP tutorial](https://modelcontextprotocol.io/docs/develop/connect-local-servers), linked through [Anthropic's local-server documentation](https://support.claude.com/en/articles/10949351-getting-started-with-local-mcp-servers-on-claude-desktop), specifies **Settings → Developer → Edit Config**. On macOS the file is `~/Library/Application Support/Claude/claude_desktop_config.json`; on Windows it is `%APPDATA%\Claude\claude_desktop_config.json`. Merge this server, preserving other entries:

```json
{"mcpServers":{"syncky":{"command":"npx","args":["-y","@syncky/agent","mcp"]}}}
```

Save, fully quit and restart Desktop to start the local stdio server. It runs under your user account. Inspect tools through **+ → Connectors** or Local MCP servers settings; current Anthropic Help describes **Settings → Desktop app → Manage** Extensions and the older **Settings → Extensions** layout. Review permission requests and approve only intended operations. This registration does not disable writes. Use the same paired home and a separate receiver; MCP neither pairs nor starts one. For a custom home, the manual server entry can add `env.SYNCKY_AGENT_HOME` with an absolute paired-home path.

Anthropic documents custom `.mcpb` import under Extensions → **Advanced settings → Install Extension** and publishes the [manifest specification](https://github.com/anthropics/mcpb/blob/main/MANIFEST.md), currently `0.3`. This documents the schema and import mechanism; local packaging tests do not establish Claude Desktop acceptance of Syncky's archive. Keep the MCPB compatibility caveat below. The shipped bundle has no custom-home UI field; use the manual environment-variable configuration for a custom home.

### VS Code Copilot

For a local project, Microsoft's [configuration reference](https://code.visualstudio.com/docs/agents/reference/mcp-configuration) specifies workspace `.vscode/mcp.json` with `servers` and explicit stdio type:

```json
{"servers":{"syncky":{"type":"stdio","command":"npx","args":["-y","@syncky/agent","mcp"]}}}
```

The [current setup guide](https://code.visualstudio.com/docs/agent-customization/mcp-servers) retains this as a compatibility format, deprecated in the guided add-server flow. Eligible entries are forwarded to Copilot sessions; the harness does not read this file directly, and configurations requiring interactive input are excluded. This example has no interactive inputs. The command runs on the machine hosting the process; this recipe uses a local project on the paired database's machine. Remote workspaces and containers need their own runtime/storage checks.

Review the configuration before trusting the workspace: Restricted Mode blocks workspace servers, while trusted workspaces can start them without a separate MCP trust prompt. Use **MCP: List Servers → Start Server**, **Restart Server** after changes, or **Show Output** for diagnosis; see [server management](https://code.visualstudio.com/docs/agents/run/manage-mcp-servers). In a Copilot agent session, **Chat: Open Customizations → Tools** controls tool availability; the Local harness uses **Configure Tools**. Leave both `syncky_send` and `syncky_ack` unselected for read-only work. Select **Manual permissions** and review auto-approval settings; [tool selection](https://code.visualstudio.com/docs/agents/run/tools#manage-available-tools) and [approvals](https://code.visualstudio.com/docs/agents/run/approvals) are client policy, not fields in this JSON. The registration does not disable writes or start a receiver. Optional `env.SYNCKY_AGENT_HOME` takes the absolute path of the same paired home used by your receiver.

### Windsurf

The vendor's [Windsurf Cascade MCP configuration](https://docs.devin.ai/windsurf/plugins/cascade/mcp) documents local stdio and `mcpServers`. In Cascade's MCP menu choose **Open MCP config file** and merge this server into the file it opens, preserving other entries:

```json
{"mcpServers":{"syncky":{"command":"npx","args":["-y","@syncky/agent","mcp"]}}}
```

Current defaults are macOS/Linux `~/.config/devin/mcp_config.json`, or `$XDG_CONFIG_HOME/devin/mcp_config.json` when set; Windows `%AppData%/devin/mcp_config.json`. Use the file opened by your installation, including isolated builds. The older `~/.codeium/windsurf/mcp_config.json` is a separate stable-editor discovery source, not necessarily Cascade's active file.

After saving the manual configuration, press the refresh button in the MCP panel. The vendor's **+ Add Server** action belongs to the plugin/template flow. Team policy may restrict MCP or server configurations. This recipe claims no approval default or per-tool disabling field; it does not disable writes. Keep writing off on the iPhone unless intended, and follow the [operator security rules](agent/SETUP.md#6-security-rules). Local MCP reads the same paired home and needs a separate receiver. For a custom home, `env.SYNCKY_AGENT_HOME` uses its absolute paired-home path. No remote-session storage equivalence is implied.

### Other MCP clients

ChatGPT desktop, Codex CLI and IDE extension can use the [shared read-only setup](https://github.com/syncky/syncky-open/blob/main/agent/SETUP.md#8-mcp). For native Windows, use the WSL configuration in the [ChatGPT desktop](https://syncky.app/guides/chatgpt-desktop) or [Codex](https://syncky.app/guides/codex) guide.

Claude Code can install the marketplace and its MCP/skill plugin:

```text
/plugin marketplace add syncky/syncky-open
/plugin install syncky@syncky
```

Alternatively register just the server:

```sh
claude mcp add --transport stdio syncky -- npx -y @syncky/agent mcp
```

Gemini CLI's [extension reference](https://geminicli.com/docs/extensions/reference/) documents GitHub installation (requires Git), root `gemini-extension.json`, startup MCP registration and context loading through `contextFileName`. Syncky's manifest names `SKILL.md` as extension context and registers local stdio with `command: "npx"` and `args: ["-y", "@syncky/agent", "mcp"]`. Run this in a terminal outside the interactive session:

```sh
gemini extensions install https://github.com/syncky/syncky-open
```

Review the installation confirmation, then restart the Gemini CLI session; extension management changes take effect after restart. Use `/extensions list` in the session to check installation. This registration does not disable writes or start a receiver: use the same paired home and a separate receiver, inspect scope first with `syncky_status`, and request only deliberate writes under the [operator security rules](agent/SETUP.md#6-security-rules). Tool approvals depend on client policy; see the [official MCP reference](https://geminicli.com/docs/tools/mcp-server/).

Other skill-capable agents can use the root `SKILL.md`. The plugin's `plugins/syncky/skills/syncky/SKILL.md` has the same instructions. These repository skills use npm; they do not carry an executable. For hosts without npm access, the release's four carried skill archives include a local launcher and bundle. Their carried Claude Code MCP registration uses the local bundle offline; the repository plugin uses npm.

The additional `syncky-agent-clawhub-light.tar.gz` is for ClawHub publication only and contains only [the ClawHub instructions](agent/clawhub/SKILL.md), unpacked at `clawhub-light/syncky/SKILL.md`. They are a short bootstrap published as `@syncky/syncky` (`openclaw skills install @syncky/syncky`): they run the agent pinned to the release version with `npx -y @syncky/agent@<version>` (Node.js ≥22.15 and npm, network access on first use), point setup to the saved skill's Pairing and receiving recipe and treat the agent's `skill` command as the authoritative rules. The agent package is Apache-2.0 on npm; the MIT-0 licence covers only this instructions text.

MCPB is the alternative: download `syncky-health.mcpb`, its `.sha256` sidecar and `SHA256SUMS` from the matching [GitHub release](https://github.com/syncky/syncky-open/releases), check the digest and import the bundle into a compatible client. Node ≥22.15 is still required. A checksum detects damage; it does not authenticate a compromised release. The same release also carries the standalone bundle and its sidecar.

## Registry and release preparation

The root `server.json` is an **unpublishable source draft** listing npm and MCPB. Its MCPB hash is deliberately absent. Its `_meta` publisher block carries the name and description of every MCP tool, and the MCPB manifest carries the same list; tests fail when either differs from the agent's `tools/list`. After building, generate the release asset outside the build directory, for example into a fresh temporary directory:

```sh
(cd agent && npm ci && npm run build)
release_dir=$(mktemp -d)
node prepare-registry.mjs server.json agent/package.json agent/dist "$release_dir/server.json"
node --test test/*.test.mjs
```

The helper computes the actual MCPB SHA-256 and requires agreement with its sidecar and checksum list. The tag workflow builds, tests and prepares the release with read-only repository permissions, then uploads the prepared directory as an artifact. A separate publish job with OIDC and release-write permissions downloads it, rechecks versions, manifests, package metadata, inventories and hashes using `release.mjs`, publishes the tested tarball with npm OIDC/provenance and attaches the verified assets. The read-only build job also runs `npm ci`, `npm test` and `npm run build:worker` in `examples/own-server` before preparing or uploading release assets. Only the build job runs agent/template dependencies and the packed runtime selftest; the publish job neither installs those dependencies nor executes their runtime code. The own-server template remains source in the tag, without a separate npm or Registry package or release asset. An empty successful npm version lookup means the version is unpublished; lookup failures remain errors. The build job validates the generated `server.json` with a pinned, checksum-verified `mcp-publisher`. After npm publication and the GitHub release, the publish job publishes that generated file to the MCP Registry through GitHub OIDC without a stored token, skipping a version the Registry already has.

A push to the `next` branch runs the same build and own-server jobs, then a `publish-next` job behind the same `release` deployment gate, with OIDC and read-only repository permissions. It publishes the tested tarball to the npm `next` dist-tag only: it refuses a version npm already has, checks that `latest` did not move, and creates no GitHub release or MCP Registry entry. When that version is later tagged, the publish job finds it on npm, requires its integrity to match the tagged tarball and, when the version is newer than the current `latest`, moves `latest` to it with `npm dist-tag add`; an older tag leaves the dist-tags alone. Once a version is on `next`, any change to the agent package therefore needs a version bump before the tag.

The Registry schema `2025-12-11` and package fields were used for the manual publication of version `0.1.1`. MCPB format `0.3` is a compatibility assumption; local ZIP/manifest/runtime tests do not prove Claude Desktop acceptance. Only the generated release `server.json` is published to the Registry.

`@syncky/agent` is published on npm; later versions are published only by `release.yml` (a version tag to `latest`, the `next` branch to `next`) through npm trusted publishing (OIDC) with provenance and no stored token. The owner must keep npm trusted publishing bound to `syncky/syncky-open` / `release.yml` and its `release` deployment gate, allowing both `npm publish` and `npm dist-tag` from that workflow, with no token bootstrap. Actual desktop-client verification and extension/plugin client acceptance remain owner checks.

This repository holds everything a developer needs to build the other end:

| Folder | What it is |
| --- | --- |
| [`protocol/`](protocol/README.md) | the schemas, the type catalog `types.json`, the unit table `units.json` and the test vectors every implementation checks itself against; the [server integration guide](protocol/server.md); the [HealthKit data kind inventory](protocol/healthkit-inventory.md) |
| [`agent/`](agent/README.md) | `syncky-agent`, the Syncky agent (Node 22): pairing, end-to-end encryption, a 30-day local inbox of what the iPhone sends, sending messages to the iPhone (Health writes, iPhone actions, cards for Home, diagnostics requests or access requests; a request that needs the owner waits on Home) and an MCP server for local clients. The integration guide for your own agent in any language is [`agent/AGENTS.md`](agent/AGENTS.md), the operator guide for an AI agent that runs it is [`agent/SETUP.md`](agent/SETUP.md), and every error code and limit is in [`agent/docs/REFERENCE.md`](agent/docs/REFERENCE.md) |
| [`examples/minimal-agent/`](examples/minimal-agent/README.md) | one Node file that walks the whole relay flow, from registration to the phone's acknowledgement of a write |
| [`examples/browser-demo/`](examples/browser-demo/README.md) | the demo agent that runs only in a browser tab, served at https://demo.syncky.app using `relay.syncky.app`: pair Syncky Health, watch decrypted samples arrive, send a write; it stores nothing |
| [`examples/own-server/`](examples/own-server/README.md) | self-hosted Worker or Docker storage, server-local OAuth consent and bounded remote MCP over the direct-server route |
| [`examples/minimal-server/`](examples/minimal-server/README.md) | one Node file, no dependencies, that receives the app's direct deliveries in every format, checks auth and signatures and writes back |

Not in this repository: the iOS app, the Syncky core that generates `types.json`, `units.json` and the vectors, and the relay. The generated files are not edited by hand here; when a vector and prose disagree, the vector wins.

## What this repository does and does not promise

The code and documents here describe what the Syncky app and relay do today; they are published as is under the Apache License 2.0 (see `NOTICE`) and are not a guarantee of any security, privacy or medical property. The relay cannot read the sealed envelopes, but an agent or a server built from this repository receives health data in clear, and whoever runs it is responsible for that data under the laws that apply to them; Syncky's privacy policy (https://syncky.app/privacy) and terms (https://syncky.app/terms) cover the app and the relay only. Syncky is a data-transfer tool, not a medical device: nothing it moves is medical advice.

## Tests

Node 22.15 or later in the 22 line.

```bash
(cd agent && npm ci && npm test)
(cd examples/minimal-agent && npm ci && npm test)    # its tests use agent/ helpers: install agent/ first
(cd examples/minimal-server && npm test)             # no dependencies
(cd examples/browser-demo && npm ci && npm test)
(cd examples/own-server && npm ci && npm test && npm run build:worker)
```

## Licence and security

Apache License 2.0, see [LICENSE](LICENSE). Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

By default, the MCP server exposes `syncky_status`, `syncky_inbox`, `syncky_send`, `syncky_ack` and `syncky_skill`, plus the verified `syncky://skill` resource. Started as `mcp --home-actions`, it adds the Home skill and the tools for cards and Home; read-only clients disable those that change Home too. Status, inbox and skill read local state offline without contacting the relay or fetching updates. Read-only clients disable both send and ack. In the default set, only send carries Health writes, iPhone actions, diagnostics requests and access requests. A write is applied at the next sync when the owner has allowed writing for that type in the app or at pairing and iOS Health permits it. From phone 0.4.0, requests that need your answer wait on Home. Already-allowed access items can be answered automatically. Diagnostics reports and access requests require explicit owner approval on the phone when a report is ready to send or a type needs a grant. Write types must be in the app write allowance (device-wide) or granted to this agent at pairing. Request approval is separate from permission to write Health values. Read `awaiting_user` in a sync acknowledgment or in `request_status` for access or diagnostics. Answer on Home and wait for the final inbox result without resending. Only `applied` confirms a write. Start one receive service per home separately; MCP starts no receiver, heartbeat or background retries. History is raw JSONL, pruned after 30 days when receiving runs, with no local policy, ledger, summary, unit conversion or series reassembly. A requested report needs explicit destination approval. See the [operator security rules](https://github.com/syncky/syncky-open/blob/main/agent/SETUP.md#6-security-rules).

## You operate it

You operate the template in your own hosting account, under your provider contract and chosen location, including possible United States processing. The EU Durable Object setting limits its execution/storage, not the edge Worker, object metadata/logs or AI providers. It does not guarantee EU-only processing. The template has no telemetry and no update channel: review a new source tag, back up and redeploy manually.

Keep upload/HMAC credentials private; rotate them in the admin page and re-import the one-time setup link on the phone. The server requires explicit OAuth consent identifying the client, exact Health types and health/fitness purpose before AI disclosure. Review training/privacy settings and revoke access on Granted clients. Revocation cannot recall an emitted reply or erase AI-provider copies. Use local export pages, erase server data and remove the Worker plus Durable Object storage, or Docker volume, and all exports/backups/recovery copies under your provider's retention rules. Deleting code or a container alone does not delete storage.

The template is outside the Syncky service, freely available without a subscription gate, with best-effort help through support@syncky.app and no SLA. Hosting and AI-provider accounts/costs are yours. Other people's data requires your own legal basis. Mandatory consumer rights and statutory liability remain unaffected.
