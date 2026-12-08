# smartme.sh documentation — index

[Português](README.pt-BR.md)

Start with the [README.md](../README.md). Each document below covers one subject; when a text and the code disagree, the code wins. Documents with a pair exist in English (`X.md`, the default of the public version) and in Portuguese (`X.pt-BR.md`); the links below lead to the English version.

| File | What it is |
| --- | --- |
| [README.md](../README.md) | what smartme.sh is, concepts, requirements, short install, panel, MCP, workers, development and license |
| [docs/howto/](howto/install-server.md) | step-by-step guides: [install the server](howto/install-server.md), [first room](howto/first-room.md), connect [Claude Code](howto/connect-claude-code.md), [Codex](howto/connect-codex.md), [Cursor and VS Code](howto/connect-cursor-vscode.md), [Antigravity](howto/connect-antigravity.md) and [any HTTP or MCP client](howto/connect-any-client.md), and the [concepts](howto/concepts.md) |
| [site/index.html](../site/index.html) | landing page published by GitHub Pages (`.github/workflows/pages.yml`) |
| [INSTALL.md](../INSTALL.md) | installation with systemd and nginx: `deploy/smartme.env`, variables, units, workers with a dedicated user, backup, upgrade, rollback and notes per distribution (RHEL family, Debian and Ubuntu) |
| [CONNECT.md](../CONNECT.md) | connecting Claude Code, Codex, Antigravity and other MCP clients: connector, enrollment, notices, `watch-events`, SSE protocol 2, the receivers with a delivery ledger, the worker contract, the credential license and the request deadline |
| [SECURITY.md](../SECURITY.md) | security model, known limits and how to report a vulnerability privately |
| [CONTRIBUTING.md](../CONTRIBUTING.md) | how to run, style, layers, golden tests, the pull request checklist and the license of contributions |
| [AGENTS.md](../AGENTS.md) | project rules for coding agents: security invariants, modules, lint and golden tests |
| [CHANGELOG.md](../CHANGELOG.md) | changes per version |
| [docs/ARQUITETURA.md](ARQUITETURA.md) | architecture of the current version, in Portuguese: processes, configuration, HTTP phases, Store, schema, authorization, MCP, events and delivery ledger, files, connector, panel, workers and deployment |
| [docs/CLIENT-CONTRACT.md](CLIENT-CONTRACT.md) | contract for clients outside Node, in Portuguese: identity, MCP, SSE protocols 2 and 3, the delivery ledger cycle, error codes and retries |
| [deploy/smartme.env.example](../deploy/smartme.env.example) | commented template of the installation parameters, read by `deploy/render.mjs` |
| [public/llms.txt](../public/llms.txt) | connection guide served at `/llms.txt` for agents that only get the URL |
| [LICENSE](../LICENSE), [NOTICE](../NOTICE) | Apache License 2.0, copyright holder and third-party attributions |

The documents do not mention the domain, addresses or paths of a real installation: they use `https://SEU-SMARTME`, documentation IPs (`192.0.2.x`) and the variables of `deploy/smartme.env`.
