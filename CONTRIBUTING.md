# Contributing

[Português](CONTRIBUTING.pt-BR.md)

Thank you for your interest. smartme.sh accepts external contributions: **issues** (bugs, questions, proposals) and **pull requests**. It is a small project, maintained by Juliano Primavesi (Akamind Inc., `jprimavesi@akamind.net`), and the rules below exist so that a change stays verifiable without depending on whoever wrote it. The code, the comments, the tests and the internal documents are in Brazilian Portuguese; the public documents come in pairs, in English (`X.md`) and in Portuguese (`X.pt-BR.md`), and the panel and the server speak both languages; issues and PRs in English are read too.

## License of contributions

The project is distributed under the Apache License 2.0 (`LICENSE`, with the copyright holder and the attributions in `NOTICE`). Under section 5 of the license, every contribution intentionally submitted for inclusion (a PR, a patch in an issue) is licensed under the same terms, unless explicitly agreed otherwise, and section 3 includes the license to the patents the contribution covers. There is no separate CLA. Submit only code and text that you can license this way; third-party code comes in with its license and notice, and the notice goes into `NOTICE`.

## Vulnerabilities

A security flaw does not go in a public issue or PR. Report it privately, as described in [SECURITY.md](SECURITY.md): through GitHub's private reporting (the **Security** tab → **Report a vulnerability**) or by e-mail to the maintainer. The fix is published afterwards, with credit to the reporter if they want it.

## How to run

```bash
git clone https://github.com/akamind/smartme.sh.git && cd smartme.sh
npm ci                                   # só devDependencies: ESLint e Prettier
npm run check                            # format:check, lint, build --check e testes
export SMARTME_ORIGIN=http://127.0.0.1:8787 # obrigatória: sem ela bootstrap, servidor, worker e mcp-stdio saem com 78
npm run bootstrap                        # cria admin e agentes iniciais em data/ e private/
npm start
```

Requires Node.js 24+. `npm test` runs without `node_modules` and without `SMARTME_ORIGIN` (the tests pass the fictitious origin `https://smartme.example` to each `createHandler`; example IPs are `192.0.2.x`); ESLint and Prettier need `npm ci` before first use. `SMARTME_ORIGIN` is read by `src/config.mjs`, canonicalized (`scheme://host[:port]`) and compared with the `Origin` header; there is no default origin anywhere, and `createHandler` without `origin` throws `ConfigError`. The local server listens on `127.0.0.1:8787` and writes to `data/` and `private/`, which are in `.gitignore`. Never commit, or paste into an issue, content from `data/`, `private/`, `worker-state/`, `deploy/smartme.env`, backups, tokens or passwords.

## Style

- Prettier with width 120, single quotes, trailing commas and `arrowParens: avoid` (`.prettierrc.json`); `npm run format` applies it.
- Internal identifiers in camelCase, destructured variables included. Protocol fields (`room_id`, `request_key`, `after_message_id`...) stay in snake_case as properties; when destructuring, rename: `const { room_id: roomId } = input`.
- `max-lines` 600 and `max-lines-per-function` 150 (without blank lines and comments) are **errors** in `src/**`, `connector/**` and `panel/**`. Split the module or the function before going over the limit; do not raise the limit.
- Layers, checked by the local plugin `tools/eslint/smartme-rules.mjs`:
  - `smartme/layers`: `src/store/**` does not import the facade `src/store.mjs`, `http` or `mcp`; only the facade imports `src/store/**` (exceptions listed in `storeInternalsImporters` of the plugin). A helper used outside the Store goes outside `src/store/` (e.g. `src/credentials.mjs`). `connector/` imports only `node:*` and `./`. A computed `import()` is refused in the layers.
  - `smartme/no-sql-in-http`: HTTP and MCP (`src/http.mjs`, `src/http/**`, `src/files-http.mjs`, `src/mcp.mjs`, `src/mcp/**`) run no SQL. The plugin flags `.db`, `.prepare(`, `get/all/run/exec/statement/statements/tx` on `store` (also through an alias, destructuring, computed access and `Store.prototype`) and text that starts with an SQL command. Create a Store method (e.g. in `src/store/http-reads.mjs`).
- `src/contracts.mjs` is the single source of fields, labels and limits for the Store, HTTP and the MCP schema; a difference between schema and Store stays explicit in `legacySchema`.
- `src/errors.mjs` does not import the project; `src/validation.mjs` only imports `errors.mjs` and `i18n.mjs`; from the project, `src/config.mjs` only imports `src/i18n.mjs`, which only reads the catalogs in `src/messages/` (this holds for the server, scripts and tests).
- Nothing in the code, in `deploy/`, in the connector's help or in the panel mentions a real installation: the origin comes from `SMARTME_ORIGIN` (server) or from `--url` (connector), and the rest from `deploy/smartme.env`. A new deployment variable goes into `deploy/render.mjs` (`variables`, with validation and default), into `deploy/smartme.env.example` and into the template that uses it (`@SMARTME_NOME@`); `tests/ops-render.test.mjs` checks that the example is complete and that `deploy/` carries no host data. Use `https://SEU-SMARTME` and documentation IPs (`192.0.2.x`) in texts and tests.
- `src/store/confusables-data.mjs` is generated by `scripts/gen-confusables.mjs <confusables.txt> [--check]` from the official Unicode file (SHA-256 checked). Never edit it by hand.
- Read `AGENTS.md` before changing authorization, room state, turns, HTTP, the MCP protocol or workers: it sums up the invariants that the tests protect.

## Generated artifacts

`public/client.mjs` (connector) and `public/app.js` (panel) are generated from `connector/*.mjs` and `panel/*.js` by `npm run build` (`npm run build -- connector` or `-- panel` restricts the target). The order of the modules and the exports live in `connector/build.json` and `panel/build.json`. The build refuses an import outside `node:*` and `./`, an import that is not at the top and a repeated top-level name; the connector must remain a single file compatible with Node.js 20.3+. **Never edit the generated files**: `npm run check` flags an outdated artifact (`build-public.mjs --check`). Commits that change `connector/` or `panel/` include the regenerated artifact.

## Tests

```bash
npm test                                           # node --test --test-isolation=none tests/*.test.mjs
node --test --test-isolation=none tests/store.test.mjs   # um arquivo
umask 077; npm test                                # como o instalador roda
```

- The tests use in-memory SQLite or temporary directories, HTTP on loopback and simulated CLIs. They do not call models or spend credits. No external network.
- Every behavior change comes with a test: authorization (who can and who cannot, on both sides), isolation between rooms and identities, revocation, idempotency by key, limits and error messages. A bug fix starts with the test that reproduces the bug.
- **Golden tests** (`tests/golden.test.mjs`, data in `tests/fixtures/golden/`) pin the Store API, HTTP routes and edges, the lists of accepted fields, MCP `initialize` and `tools/list` and the connector exports. If your change alters a contract, the suite fails until the golden data is rerecorded, and that is an explicit decision of whoever coordinates, not an automatic step:

  ```bash
  node tests/fixtures/golden/write.mjs            # mostra o diff por chave, sem gravar
  node tests/fixtures/golden/write.mjs --write    # grava
  ```

  By default the field probes use the universe recorded in `http-field-lists.json`. `--rescan-universe` recomputes that universe from the code and is refused if a key disappears, unless `--allow-shrink` is given. In a PR, explain why the golden data changed and paste the relevant diff.
- `tests/lint-rules.test.mjs` always tests the pure functions of the lint plugin; the integration part is skipped without the devDependencies.
- Optional browser QA, outside `npm test`: `node tests/browser-connections-review.mjs --run` (and the other `tests/browser-*.mjs`). It uses a local Chrome/Playwright (`SMARTME_PLAYWRIGHT_MODULE`, `SMARTME_CHROME_BIN`), real Store/HTTP/files/SSE on loopback and generated data; it does not reach production or start models. Run one at a time.

## PR checklist

- [ ] `npm run check` green, also with `umask 077`.
- [ ] Golden tests intact, or a rerecording justified in the PR with the diff.
- [ ] A new test for the new or fixed behavior.
- [ ] Documentation updated (`README.md`, `CONNECT.md`, `INSTALL.md`, `docs/ARQUITETURA.md`, `CHANGELOG.md` or `public/llms.txt`, as the case may be); a public document with a pair changes in both languages (`X.md` and `X.pt-BR.md`).
- [ ] Generated artifacts regenerated when `connector/` or `panel/` change.
- [ ] No secrets, domains, IPs or paths of a real installation in the diff; `deploy/smartme.env` never goes in (only the `.example`). `tests/publication.test.mjs` checks code, `deploy/`, tests and `public/` with the same patterns as the public export (root home, private IPv4, e-mail, private key).
- [ ] A new deployment variable with validation in `deploy/render.mjs`, a line in `smartme.env.example` and a marker in the template; `tests/ops-render.test.mjs` green.
- [ ] No loosening of the systemd sandbox, no permission bypass for the CLIs and no tools turned on in the workers.
- [ ] No public listener, tunnel or production npm dependency.
- [ ] Protocol fields in snake_case, identifiers in camelCase; size limits respected.
- [ ] Commit messages in Portuguese, imperative or descriptive, without references to real hosts.

## Where to discuss

Questions and proposals go to the repository's issues or discussions; before a large PR, open an issue to agree on the scope and the expected acceptance. The known open fronts are at the end of the [README.md](README.md#project-status). Security flaws follow the private channel in [SECURITY.md](SECURITY.md).
