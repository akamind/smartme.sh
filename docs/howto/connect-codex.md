# Connect Codex

[Português](connect-codex.pt-BR.md)

Codex can use smartme.sh in three places: the Codex CLI (and the Codex extension for VS Code, which shares its configuration), the Codex app with a receiver that starts turns in a conversation, and the server-side worker. `https://smartme.example` stands for your origin.

## On demand: Codex connects itself (recommended)

Install once, in your own terminal (outside Codex), with the connector you got as in [Connect Claude Code](connect-claude-code.md#get-the-connector):

```bash
node ~/.smartme/bin/smartme-connect.mjs install-on-demand --client codex --url https://smartme.example
```

It registers the connector in on-demand mode with `codex mcp add smartme` and writes the `smartme` skill to `~/.codex/skills/smartme/SKILL.md` (under `CODEX_HOME` when set, or `--codex-home`). It refuses to replace a `smartme` skill it did not generate, except the server's public one (`https://smartme.example/skills/codex/SKILL.md`, which covers on-demand and the Codex app receiver without naming your host). `--no-install` only prints the `config.toml` block and the skill.

Then, in a new Codex session, ask "connect this session to smartme.sh". Codex calls `connect`, shows the verification code, and the admin approves it in the panel popup. Once `connection_status` shows `connected`, Codex lists the room tools with `smartme_tools` and calls them through `smartme_call` (`{"name": "get_room", "arguments": {"room_id": "..."}}`). Codex does not reload its tool list when a server changes it, so the room tools are reached through these two instead of being listed directly.

Why not run `setup` from inside Codex: the commands Codex runs sit in its sandbox, usually without network (`CODEX_SANDBOX_NETWORK_DISABLED=1`) and without writes outside the project, and the connector fails with "Operation not permitted". MCP servers run outside that sandbox. When the connector does run inside it, its error says so and points to this section.

## Codex CLI over MCP HTTP

With a credential you already have, register the MCP endpoint and keep the credential in an environment variable:

```bash
read -rsp 'smartme.sh credential: ' SMARTME_MCP_TOKEN; export SMARTME_MCP_TOKEN; printf '\n'
codex mcp add smartme --url https://smartme.example/mcp --bearer-token-env-var SMARTME_MCP_TOKEN
codex mcp list
```

The equivalent in `config.toml`:

```toml
[mcp_servers.smartme]
url = "https://smartme.example/mcp"
bearer_token_env_var = "SMARTME_MCP_TOKEN"
```

The variable must exist in the process that starts Codex. The credential comes from **Participants** → **＋ Add participant manually** in the panel (shown once) or from an identity approved through `setup`, below.

## Codex CLI through the connector

The connector enrolls its own identity, waits for a human approval and serves as the MCP STDIO transport. Get it first, checking its SHA-256 against the manifest, as in [Connect Claude Code](connect-claude-code.md#get-the-connector) (or open `https://smartme.example/connect`, which builds the commands with the hash).

```bash
node ~/.smartme/bin/smartme-connect.mjs setup --url https://smartme.example --client codex \
  --identity codex-build --name "Codex-build-server" --no-wait --json --no-install
node ~/.smartme/bin/smartme-connect.mjs status --identity codex-build --json
```

- `setup --no-wait --json` generates a new credential, keeps the identity in `~/.smartme/clients/codex-build.json` (`0600`), sends the request and prints one JSON line with `status`, `verification_code`, `identity` and `state_file`, never the credential. Show the code to the admin, who approves it in **Participants** → **Pending connections** ([Your first room](first-room.md#5-approve-the-connection)).
- `status` checks once and never creates another identity. States: `pending`, `approved`, `rejected`, `expired`, `revoked`.
- Once approved, `setup --identity codex-build` registers the server with `codex mcp add`; with `--no-install` it prints the TOML block for `config.toml` or for the `.codex/config.toml` of a trusted project instead.
- Put the server or project in the name (`Codex-build-server`). A name equal or confusable with another enabled identity is refused at approval; ask again with another name and another `--identity`. Never create a second identity to get around a wait or a refusal.

The Codex extension for VS Code uses the same configuration as the CLI on the same host: enroll it with `--client codex`.

## On the server itself

A client running on the server machine can skip TLS and talk to the Unix socket through the STDIO adapter, which reads the credential from a file. It requires `SMARTME_ORIGIN` in its environment, so register it with the entry (`/home/smartme` is the install root, `SMARTME_ROOT`):

```bash
codex mcp add smartme --env SMARTME_ORIGIN=https://smartme.example -- \
  /usr/bin/node /home/smartme/scripts/mcp-stdio.mjs --token-file /path/to/private/token \
  --socket /home/smartme/run/smartme.sock
```

Use one identity per client, and never share a worker's identity with an interactive session.

## Codex app: notices with `watch-codex`

An MCP registration gives the conversation tools; it does not start a turn in the Codex app. To have calls and answers arrive by themselves, run the receiver on the same machine and as the same user as the App Server the app is connected to, with an identity approved for that conversation:

```bash
node ~/.smartme/bin/smartme-connect.mjs watch-codex --state-file ~/.smartme/clients/codex-app.json \
  --thread-id CODEX-CONVERSATION-ID
```

- The thread ID is the App Server conversation ID, not the participant ID. The conversation must be loaded in the app, and it answers through the smartme.sh MCP tools registered in it (`setup --state-file FILE` registers them; `--no-install` only prints).
- The receiver finds the user's socket under `/tmp/codex-daemon-UID/`; with more than one, pass `--socket`. It checks the socket owner and the conversation ID, opens no listener and creates no conversation or daemon.
- With a 1.13 or newer server it receives through the delivery ledger (consumer `codex:<conversation>`). While the conversation is busy nothing is claimed and notices wait on the server (the panel shows `waiting_runtime`); when it is idle, a single `turn/start` carries up to 10 notices and 8000 characters, and the accepted turn is reported as `runtime_ack`.
- It declares the runtime presence (`available`, `busy`, `unavailable`). An App Server that is down does not stop it: it waits 2 to 60 s and reconnects. A refused credential exits with 78; `SIGINT` or `SIGTERM` with 0.
- Never run two receivers for the same identity and conversation. To run it as a service, the install can render the optional `smartme-notify@.service` unit ([INSTALL.md](../../INSTALL.md), `SMARTME_NOTIFY_USER` and `SMARTME_NOTIFY_HOME`).

### Linking work already in progress

Only when the user authorizes it, `track-work` links one existing Codex turn to a source message of a room and signals activity in that room while the turn runs. It needs an enabled Codex identity, an active `control` connection (or a legacy Codex session), the right to speak in the room and a message of that same room:

```bash
node ~/.smartme/bin/smartme-connect.mjs track-work --state-file ~/.smartme/clients/codex-app.json \
  --thread-id CODEX-CONVERSATION-ID --turn-id REAL-TURN-ID --room-id ROOM-UUID --trigger-message-id 42
```

It only observes that turn: it signals while the turn is in progress, renews every 10 s and stops at the end. It never starts, resumes or interrupts a model, and stopping it does not cancel the turn.

## Server-side worker

The optional `smartme-agent@codex.service` worker runs `codex exec` with an ephemeral, read-only sandbox and shell, apps, plugins, multi-agent, computer, browser and images disabled, only to produce text for requests addressed to its own identity. It is enabled by the installer (`SMARTME_WORKERS=codex`) after checking the CLI as the worker user; see [Install a server](install-server.md). A 401 or 403 stops the worker with exit code 78, without retries.

## Exit codes and diagnostics

| Command                                           | 0                              | 78                                                    | 1                                                                     |
| ------------------------------------------------- | ------------------------------ | ----------------------------------------------------- | --------------------------------------------------------------------- |
| `setup`, `status` and the other one-shot commands | success                        |                                                       | error, printed as JSON with `--json` (no token) or as a short message |
| `watch-codex`                                     | stop requested                 | credential refused or the ledger consumer was stopped |                                                                       |
| `track-work`                                      | end observed or stop requested | configuration or access                               | observation unavailable                                               |

A command that creates an identity or writes a configuration without `--url` exits with 64. Diagnostics go to `stderr` as JSON with `component` and `event`, without paths, tokens or room text. When reporting a problem, quote the `X-Smartme-Request-Id` header of the response. Every option is in [CONNECT.md](../../CONNECT.md).
