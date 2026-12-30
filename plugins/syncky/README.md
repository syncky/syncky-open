# Syncky plugin: two-way Apple Health for your own agent

This folder is one plugin package for two hosts:

- **Hermes Agent**: a Portable Agent Plugins v1 package (`plugin.json`, `mcp.json`, `skills/`).
- **Claude Code**: a Claude Code plugin (`.claude-plugin/plugin.json`, `.mcp.json`, `skills/`).

With the [Syncky Health](https://apps.apple.com/app/id6827472070) iPhone app, your agent reads the Apple Health types you choose and can write entries back to Apple Health for the types you allow for writing on the iPhone. With features you turn on for the agent, it can also act on your iPhone, for example add a calendar event or send a notification, and show cards on Home in Syncky. Health data is end-to-end encrypted between the iPhone and the Syncky agent on your own machine; Syncky Relay, which queues the sealed messages, sees delivery metadata but no health values. No Syncky account and no public URL are needed: the agent connects out to the relay over HTTPS. Agent delivery needs the Sync + Relay plan or Agent Toolkit, unless Launch covers you; setup is free. See [pricing](https://syncky.app/pricing).

## What it contains

- One stdio MCP server, `npx -y @syncky/agent@1.1.0 mcp`, with five tools: `syncky_status`, `syncky_inbox`, `syncky_skill` (read-only), and `syncky_send`, `syncky_ack`.
- One skill, `syncky`, with setup, pairing and operating rules.

## Setup in Hermes

1. Install the plugin from this folder (Hermes v0.23.2 or newer), then start a new chat. Hermes pins a plugin to a full 40-character commit SHA. This command looks up this Syncky release's tag:

   ```sh
   git ls-remote https://github.com/syncky/syncky-open 'refs/tags/v1.1.0' 'refs/tags/v1.1.0^{}'
   ```

   Use the SHA from the line whose tag ends in `^{}`. If there is no such line, use the SHA from the exact release-tag line. If neither line appears, stop: that release is not available. Put that SHA in place of `<release commit sha>` below.

   ```sh
   hermes plugins install syncky/syncky-open/plugins/syncky --ref <release commit sha> --enable
   ```

   Use this folder path to install the Syncky plugin.
2. In the interactive Hermes CLI, TUI or desktop app, type `/syncky:syncky Use Syncky and start onboarding with a QR code.` If Hermes does not list that command, send the same request without it. The plugin gives no slash command on messaging surfaces such as Telegram or in one-shot `hermes chat --query` runs. For those, copy the skill into Hermes's skills folder as the [Hermes guide](https://syncky.app/guides/hermes) shows and type `/syncky Use Syncky and start onboarding with a QR code.` Save the output of `npx -y @syncky/agent@1.1.0 skill`. New connection: follow [Pairing and receiving](skills/syncky/SKILL.md#pairing-and-receiving). Existing connection: use its saved home and receiver.

The MCP server and the skill's commands use the agent home `~/.syncky-agent` of the user that runs them. If Hermes runs its terminal and its MCP servers with different home directories, as in some container setups, use the manual MCP setup with an explicit `SYNCKY_AGENT_HOME` from the [Hermes guide](https://syncky.app/guides/hermes) instead.

## What to know before installing

- **Network.** On first use, `npx` can download the pinned `@syncky/agent` package from npm. The agent sends and receives sealed messages over HTTPS to Syncky Relay (`relay.syncky.app`).
- **Health data reaches your model.** Health data you choose appears in tool results and command output, so the model provider your Hermes session uses sees it. Use a local model or one you trust with health data.
- **Writes to Apple Health.** `syncky_send` delivers write commands. The skill instructs Hermes to send a write only when you ask for that entry or approve a standing rule. The iPhone checks write permissions and does not prompt for each entry: it applies a write only for types you allowed for writing, at its next sync, and records the requesting agent in the entry's metadata. You can remove written entries on the iPhone.
- **iPhone actions.** `syncky_send` also carries actions and cards for features you turned on for this agent. The skill instructs Hermes to send an action only with your approval or under a standing rule you approved. Calendar events, reminders, location or clipboard text you share reach your model too.
- **Local files.** The agent home holds the agent's keys and received records. The receiver deletes records older than 30 days when it runs. Before pairing, the skill installs the same pinned package with npm under `~/.local/share/syncky-agent`; the startup service, scheduled job or background receiver runs that copy. A new startup service also writes a private launcher and a copy of all exported `SYNCKY_*` settings under `~/.config/syncky-agent/`. Default pairing can save a private QR PNG under the agent home. Pairing maintenance removes it on completion, replacement or expiry; an idle home or a cleanup failure can retain it longer.
- **Shell commands.** The skill runs `npx -y @syncky/agent@1.1.0` commands, including `selftest`, `skill`, `init`, `pair`, `status`, `receive`, `inbox`, `send`, `ack`, `service` and `scheduler`. To install or remove the service, the skill runs the agent's `service` and `scheduler` commands, which run shell scripts bundled in the pinned package locally. Installation registers a service with the host and can enable lingering for your user account on systemd. Outside WSL, if a startup service cannot be set up or verified, the skill can add a one-minute job to a running Hermes or OpenClaw gateway. A new job stores a private script in that gateway’s folder and a copy of all exported `SYNCKY_*` settings under `~/.config/syncky-agent/`.
- **Background process.** Before showing you the pairing QR, the skill normally sets up or reuses a startup service. On WSL, or if neither a startup service nor a scheduled job can be set up or verified, it tries to start or reuse a background job. You can ask your agent to turn the service off or to receive only on request. On Windows it runs inside WSL.
- **Daily version report.** By default, the receiver reports its agent version and operating-system family to Syncky Relay once a day. You can turn this off with `SYNCKY_HEARTBEAT=off`. The report contains no health values. The relay's reply may name the latest agent version. When it names a newer version, the skill tells you once per version. How you update depends on your installation. The skill requires the computer operator's permission for manual updates; phone-requested updates require that operator's separate authorization. Turning off the daily report disables this release hint, not an independently authorized phone-requested update.
- **Updates requested from the iPhone.** Before `init`, setup asks whoever runs this computer whether confirmed paired iPhone users may trigger package updates. On a supported standard installation, the receiver can install the latest release after registry-signature and release-provenance checks pass, then stop for restart; other agent homes using that installation can be affected. Its configured service or scheduled job, or the operator, must start it again. A new home defaults to on unless `init` runs with `SYNCKY_SELF_UPDATE=off`; setup must ensure a refusal remains effective for the running receiver. Unknown choice stops setup. Existing homes without this setting keep updates off until their operator enables them. Unsupported installations answer `manual`. These checks do not prove a release is free of defects.

Source, protocol and test vectors: [syncky-open](https://github.com/syncky/syncky-open). Licence: Apache-2.0.
