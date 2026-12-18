# Orchestrator

A small web page for the owner of an [OpenClaw](https://openclaw.ai) Gateway. One screen, phone or desktop, for what is waiting on you and what happened:

- **Needs me / Inbox**: exec approvals (Allow once / Deny), hand-offs (Done / Send back), and decisions to answer.
- **Work**: sessions from the last 24 hours, and snoozed sessions with a Wake button.
- **News**: finished (archived) sessions, decisions and approvals per day, with an optional AI recap.
- **Alerts**: Web Push for new approvals, hand-offs and decisions, plus the Home Screen badge.

Hand-offs need the public `openclaw-handoffs` plugin (plugin id `openclaw-handoffs-panel`); decisions need `openclaw-decisions`. Without a plugin its cards stay hidden.

## Requirements

- Node 20 or newer and `npm ci` (one dependency, `web-push`).
- An OpenClaw Gateway on the same host, with the OpenClaw install readable by the user running this.
- Tailscale Serve in front of the server. Serve adds the `tailscale-user-login` header; the server trusts it, so it must only be reachable through Serve (it listens on 127.0.0.1).

The server calls the Gateway through OpenClaw's `dist/plugin-sdk/gateway-runtime.js`. That file is not a public API and can change or move between OpenClaw releases; point `ORCH_GW_RUNTIME` at it if needed and re-test after each update.

## Run

```
npm ci
ORCH_ALLOWED=you@example.com \
ORCH_ORIGINS=https://orch.example.com \
ORCH_UI_BASE=https://openclaw.example.com \
node server.mjs
```

It exits with a message if `ORCH_ALLOWED`, `ORCH_ORIGINS` or `ORCH_UI_BASE` is empty. Then publish it, for example `tailscale serve --bg --https=443 http://127.0.0.1:18792`.

## Environment

| Variable | Required | Meaning |
| --- | --- | --- |
| `ORCH_ALLOWED` | yes | Comma-separated Tailscale logins allowed in |
| `ORCH_ORIGINS` | yes | Comma-separated origins this page is served from (checked on every POST) |
| `ORCH_UI_BASE` | yes | Origin of your OpenClaw Control UI, used for session links |
| `ORCH_PORT` | no | Listen port on 127.0.0.1 (18792) |
| `ORCH_STATE_DIR` | no | Where push keys, subscriptions and digests are kept (`~/.orchestrator`) |
| `ORCH_ACCESS_LOG` | no | Access log path (next to `server.mjs`) |
| `ORCH_OPENCLAW_DIR` | no | OpenClaw install directory (`~/.local/lib/node_modules/openclaw`) |
| `ORCH_GW_RUNTIME` | no | Path to `gateway-runtime.js` (under `ORCH_OPENCLAW_DIR`) |
| `ORCH_NODE` | no | Node binary used to run Gateway calls |
| `ORCH_APPROVALS_IN_PAGE` | no | `1` shows Allow once / Deny on the page; otherwise a link to the Control UI |
| `ORCH_DECISIONS_TOKEN_FILE` | no | File holding the service token the decisions plugin expects for answers |
| `ORCH_DIGEST` | no | `1` turns on the AI recap in News (off by default) |
| `ORCH_DIGEST_MODEL` | with digest | Model for the recap; there is no default |
| `ORCH_DIGEST_GAP_MS` | no | Minimum time between recaps (20 min) |
| `ORCH_OC_UI_DIR` | no | Control UI build directory, for themes and fonts |
| `ORCH_THEME`, `ORCH_THEME_MODE` | no | Theme id (`manuscript`) and `light`, `dark` or system |
| `ORCH_PUSH_EVERY_MS`, `ORCH_PUSH_SUBJECT` | no | Push check interval (20 s); VAPID subject (first origin) |
| `ORCH_PUSH_CLEAR`, `ORCH_PUSH_CLEAR_GAP_MS` | no | Close alerts already handled (`0` turns off); minimum gap (90 s) |
| `ORCH_STREAM_EVERY_MS` | no | Live update interval while a page is open (4 s) |
| `ORCH_TZ` | no | Time zone for News days (the host's) |

## Service examples

systemd (user unit):

```
[Service]
WorkingDirectory=/path/to/orchestrator
Environment=ORCH_ALLOWED=you@example.com ORCH_ORIGINS=https://orch.example.com ORCH_UI_BASE=https://openclaw.example.com
ExecStart=/path/to/node server.mjs
Restart=always
```

launchd (`~/Library/LaunchAgents/example.orchestrator.plist`):

```
<plist version="1.0"><dict>
  <key>Label</key><string>example.orchestrator</string>
  <key>WorkingDirectory</key><string>/path/to/orchestrator</string>
  <key>ProgramArguments</key><array><string>/path/to/node</string><string>server.mjs</string></array>
  <key>EnvironmentVariables</key><dict>
    <key>ORCH_ALLOWED</key><string>you@example.com</string>
    <key>ORCH_ORIGINS</key><string>https://orch.example.com</string>
    <key>ORCH_UI_BASE</key><string>https://openclaw.example.com</string>
  </dict>
  <key>KeepAlive</key><true/>
</dict></plist>
```

## Tests

`npm test` runs every offline check. No network and no Gateway are needed; the push test starts a throwaway server and needs `openssl` on the PATH.

## How this was built

This project was written with AI coding agents (Claude), and every change was reviewed by the maintainer.
