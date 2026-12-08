# Install smartme.sh

[Português](INSTALL.pt-BR.md)

This guide describes an installation on Linux with systemd and nginx, and what the installer (`deploy/install.sh`) does. Placeholders: `https://SEU-SMARTME` is the HTTPS origin of the service, `IP-INTERNO` is the address on the internal network/VPN, `/caminho/privado/...` is a credential file outside the repository.

Since 1.11.0 the code carries no value from any installation: the public origin comes from `SMARTME_ORIGIN`, and everything that belongs to the host (root, addresses, certificate, users, Node, backups, CLI homes) comes from `deploy/smartme.env`, which renders the systemd units and `nginx.conf` ([Configuration](#configuration-deploysmartmeenv)). What still assumes a distribution family is in [Prerequisites by distribution](#prerequisites-by-distribution).

## Prerequisites

- Linux with systemd (the unit sandbox was written and validated on systemd 252) and nginx with TLS: the template uses `http2 on` (nginx 1.25.1 or later), `$realip_remote_addr` (`realip` module) and `limit_req` (`limit_req` module), present in the usual packages.
- Node.js 24 or later, with the native `node:sqlite` module; its path goes in `SMARTME_NODE`.
- TLS certificate and key for `SEU-SMARTME` (`SMARTME_TLS_CERT`, `SMARTME_TLS_KEY`), and `SEU-SMARTME` resolving to the `SMARTME_LISTEN` address in the internal DNS or in the clients' `hosts` file. The installer creates no DNS record, tunnel or public listener.
- The nginx group (`SMARTME_PROXY_GROUP`): `nginx` on RHEL/Fedora, `www-data` on Debian/Ubuntu. Only it reaches `run/` and the Unix socket; the service and the worker have their own groups (`SMARTME_GROUP`, `SMARTME_AGENT_GROUP`), which the installer creates.
- For the automatic workers: a dedicated user (`SMARTME_AGENT_USER`, home in `SMARTME_AGENT_HOME`) with the Claude Code and/or Codex CLIs installed and authenticated. Without workers, the panel, MCP and the connector work normally.
- `deploy/smartme.env` filled in, `root:root` `0600`, with `SMARTME_ORIGIN` in canonical form (`https://host[:porta]`, lowercase, without `:443` or a slash), a service user other than `root` and a backup base of its own (outside `SMARTME_ROOT`; not a bare system directory such as `/var/backups` or `/home`, nor the home of a `passwd` account).
- Tools the installer calls: `getent`, `useradd`, `install`, `runuser`, `setsid`, `tar`, `cmp`, `mktemp`, `systemctl`, `systemd-run` (the suite runs in a transient unit), `systemd-tmpfiles` (to ask systemd for `%h`), `openssl` (checks `SMARTME_SSL_CIPHERS`), `nginx -t`; `systemd-path` (optional, for the `PATH` of the services); `sendmail` only for the alert e-mails (without it, the notice stays in the journal). A no-login shell (`nologin` in `/usr/sbin`, `/sbin` or `/usr/bin`, or `false`) for the service account.

## Prerequisites by distribution

The reference installation runs on a RHEL-family distribution (AlmaLinux 9, systemd 252). What changes from one family to the other:

| Item | RHEL, AlmaLinux, Rocky, Fedora | Debian, Ubuntu and derivatives |
| --- | --- | --- |
| Proxy group (`SMARTME_PROXY_GROUP`) | `nginx` | `www-data` with the distribution's nginx; `nginx` with the nginx.org package. Check with `nginx -T 2>/dev/null \| grep -m1 '^user'` |
| TLS 1.2 ciphers (`SMARTME_SSL_CIPHERS`) | default `PROFILE=SYSTEM`: the system crypto-policies | set the list from `smartme.env.example` (Mozilla intermediate profile); without the crypto-policies the render refuses the default before any change |
| `http2 on` in `deploy/nginx.conf` | nginx 1.25.1+ from the official repository or a recent AppStream | same: Debian 13 and Ubuntu 25.04 ship 1.26; on Debian 12 (1.22) and Ubuntu 24.04 (1.24), use the nginx.org package |
| Node.js 24 (`SMARTME_NODE`) | NodeSource, the AppStream module when it offers 24, or the official binary | NodeSource (`setup_24.x`) or the official binary; the distribution repositories still ship older versions |
| SELinux: `httpd_var_run_t` context on `SMARTME_ROOT/run` | applied by the installer (`semanage` from `policycoreutils-python-utils`, or `chcon` without it) | no SELinux by default: the installer skips the step when there is no `getenforce` |
| AppArmor | not used | see the notes below |
| Shell of the service account (`useradd`) | `/usr/sbin/nologin` (the installer looks for `nologin` and falls back to `false`) | same |
| `/etc/nginx/conf.d/smartme.conf` and `/etc/systemd/system` | default | `conf.d/*.conf` is included by the default `nginx.conf` of both packages; the installer requires write access to both directories |
| Generic unit masks (`InaccessiblePaths=`) | RHEL-family `/etc` paths (`/etc/pki/tls/private`, `/etc/sysconfig`...) | entries with `-` are ignored when the path does not exist; whatever is private on your host (for example `/etc/ssl/private`) comes in through the `50-privado.conf` generated at install time |
| `PATH` of the services | `systemd-path search-binaries-default` | same; without the command, `/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin` |

### Notes for Debian and Ubuntu

- **Packages.** `sudo apt install nginx git ca-certificates` (and `certbot` if the certificate comes from Let's Encrypt). `useradd`, `runuser`, `getent`, `tar`, `install` and `cmp` already come with the base system (`passwd`, `util-linux`, `libc-bin`, `tar`, `coreutils`, `diffutils`). For the alert e-mails, a `sendmail` (`msmtp-mta` or `postfix`); without it the notice stays only in the journal.
- **Node.js 24.** Install it from NodeSource (`https://deb.nodesource.com`, `setup_24.x`; the binary goes to `/usr/bin/node`) or use the official binary outside the homes (the units hide `/home` and root's home). Check the native SQLite module before installing: `node -e "require('node:sqlite')"`.
- **nginx with `http2 on`.** The template uses the `http2 on` directive, which requires nginx 1.25.1 or later. Debian 12 and Ubuntu 24.04 ship older versions: use the nginx.org repository (`https://nginx.org/en/linux_packages.html`), whose package runs as `nginx`, and then `SMARTME_PROXY_GROUP=nginx`. With the distribution's nginx, the group is `www-data`.
- **Ciphers.** In `smartme.env`, uncomment the `SMARTME_SSL_CIPHERS` line with the Mozilla intermediate list (TLS 1.2; TLS 1.3 follows the default OpenSSL suites). `PROFILE=SYSTEM` is an extension of the RHEL-family OpenSSL; as root, the render checks `/etc/crypto-policies/back-ends/openssl.config` and refuses the default without it, and passes the list and each name in it through `openssl ciphers` (a misspelled name in the middle of the list would be silently ignored by nginx), before any change.
- **`www-data` group.** Use it in `SMARTME_PROXY_GROUP` (the `smartme.env.example` notes the alternative): it is the group that opens the Unix socket `SMARTME_ROOT/run/smartme.sock` (`0660`), in `run/` (`2750`, setgid).
- **No SELinux.** The installer only applies the `httpd_var_run_t` context when `getenforce` exists and does not answer `Disabled`; on a default Debian or Ubuntu the step is skipped and nothing else changes.
- **AppArmor.** The smartme.sh units do not use AppArmor profiles: the isolation is systemd's, and the namespaces (`PrivateUsers=`, `ProtectHome=`) are created by the manager, not by the processes, so the restriction on unprivileged user namespaces in Ubuntu 23.10+ does not affect them. The distribution's nginx does not ship a profile in enforce mode. If your host applies one (`sudo aa-status | grep nginx`), it must allow reading the certificate and key in `SMARTME_TLS_CERT`/`SMARTME_TLS_KEY` and connecting to the socket: add to the local nginx profile a rule such as `SMARTME_ROOT/run/smartme.sock rw,` (with the real path), reload with `apparmor_parser -r` and check `journalctl -k | grep apparmor` after the first access.
- **systemd.** Debian 12 has the same systemd 252 as the reference; newer versions (Ubuntu 24.04 ships 255) accept the same directives. The test suite runs `systemd-analyze verify` on units rendered from a synthetic `smartme.env`; to check the units of this host before installing, run `sudo node deploy/render.mjs --output "$(mktemp -d)"` and `systemd-analyze verify` on the generated files (the installer does not do this for you).

The test suite runs inside `install.sh`, before any change, in a transient systemd unit with a dynamic user and without the installer's terminal ([step 4](#reference-installation-deployinstallsh)).

## Get the code

```bash
sudo install -d -m 0755 /home/smartme
sudo git clone https://github.com/akamind/smartme.sh.git /home/smartme
cd /home/smartme
```

The clone can be made with any `umask` (including `027` or `077`): the installer's suite reads the files tracked by git in its own copy, and the installer leaves `src/`, `public/`, `scripts/` and `server.mjs` readable for the service (step 9). The root is free (`SMARTME_ROOT`), with two restrictions that `render.mjs` applies: it must be the copy that contains its own `deploy/`, and it cannot sit under a directory that the units mask (`/opt`, `/srv`, `/var/lib`, `/var/log`, `/var/spool`, `/boot`, `/usr/local/sbin`); `/home/...` works because the units bind-mount the root back. `npm ci` is only needed for development (ESLint and Prettier); the service, the scripts and the tests run without `node_modules`.

## Configuration (`deploy/smartme.env`)

```bash
sudo install -m 0600 -o root -g root deploy/smartme.env.example deploy/smartme.env
sudo "$EDITOR" deploy/smartme.env
sudo node deploy/render.mjs --output "$(mktemp -d)" --allow-new-smartme-user   # só confere: "render: 7 arquivos em ..."
```

`--allow-new-smartme-user` tolerates a `SMARTME_USER` that the installer has yet to create; the other accounts and directories must exist (as root, the render checks the host).

`deploy/smartme.env` stays out of git (`.gitignore`) and the installer requires it as `root:root` `0600`. Format: `NOME=valor` per line, comments only on their own line, optional quotes; absolute paths, with no space, `:` or `%` and no trailing slash. Only the variables below are accepted; an unknown or repeated one is an error. `smartme.env.example` carries placeholders (`https://SEU-SMARTME`, `IP-INTERNO:443`) that must be replaced.

| Variable | Required | Default | Where it goes |
| --- | --- | --- | --- |
| `SMARTME_ROOT` | yes | — | `WorkingDirectory=`, `ExecStart=`, binds and masks of `data/`, `private/`, `worker-state/`; `SMARTME_SOCKET=<root>/run/smartme.sock`; `LoadCredential=`; nginx `proxy_pass`; the root that `install.sh` checks |
| `SMARTME_ORIGIN` | yes | — | Canonical form `https://host[:porta]`: lowercase, no explicit `:443`, no trailing slash, path, query or credential (the render refuses any other form, because this is the value compared byte for byte with the `Origin` header). `Environment=SMARTME_ORIGIN=` in `smartme.service`, `smartme-agent@` and `smartme-backup`; nginx `server_name` (host only) and `return 308`; exported by `install.sh` for the bootstrap and the backup |
| `SMARTME_LISTEN` | yes | — | nginx `listen ... ssl`: port or address:port (IPv4, `*` or `[IPv6]`); the example carries the placeholder `IP-INTERNO:443`. Use an internal/VPN address so the service is not exposed |
| `SMARTME_LISTEN_HTTP` | no | the `SMARTME_LISTEN` address on port 80 | `listen` of the 308 redirect |
| `SMARTME_TLS_CERT`, `SMARTME_TLS_KEY` | yes | — | `ssl_certificate` and `ssl_certificate_key` |
| `SMARTME_SSL_CIPHERS` | no | `PROFILE=SYSTEM` | nginx `ssl_ciphers` (TLS 1.2): only letters, digits and `. _ + ! @ = : -`; as root, the list and each name in it go through `openssl ciphers`. The default uses the RHEL-family crypto-policies; on Debian/Ubuntu use the list from `smartme.env.example` ([notes](#notes-for-debian-and-ubuntu)) |
| `SMARTME_MCP_RATE` | no | `100` | requests per second per address on `/mcp` (nginx `limit_req_zone`), from 1 to 10000, digits only; above the rate and the burst, 429 `rate_limited` ([nginx](#nginx)) |
| `SMARTME_MCP_BURST` | no | `400` | burst accepted at once above the rate (`limit_req … burst= nodelay`), from 1 to 100000, digits only |
| `SMARTME_USER`, `SMARTME_GROUP` | yes | — | `User=`/`Group=` of `smartme.service`, exclusive to it (default `smartme`/`smartme`); owner of `data/` (`0750`) and of the database; created by `install.sh` if missing (`root` is refused); the gid goes into the mask scan |
| `SMARTME_PROXY_GROUP` | yes | — | the nginx group; `run/` is `SMARTME_USER:SMARTME_PROXY_GROUP` `2750` (setgid) and the `0660` socket inherits the group; the worker joins it only to reach the socket; it must exist and differ from `SMARTME_GROUP` |
| `SMARTME_NODE` | yes | — | `ExecStart=` of every unit and the Node the installer uses; it must be executable |
| `SMARTME_BACKUP_DIR` | yes | — | backup base: `<base>/auto` receives the daily and the labeled backups (`Environment=SMARTME_BACKUP_DIR=<base>/auto` and `BindPaths=<base>` in `smartme-backup`, `Environment=` in `smartme-alert@`); `<base>/<UTC>-units` keeps the replaced units. The render refuses a base inside `SMARTME_ROOT`, the bare system directories (`/var/backups`, `/home`, `/var`, `/etc`, `/usr`, `/tmp`, `/var/tmp`), the home of any `passwd` account (root's included) and any path under `/var/lib`, `/opt`, `/srv` or another mask of the backup; use a subdirectory of its own (e.g. `/var/backups/smartme`) |
| `SMARTME_BACKUP_KEEP` | no | `14` | daily backups kept (`Environment=SMARTME_BACKUP_KEEP=`) |
| `SMARTME_STARTUP_RETENTION_MS` | no | `10000` | budget of the initial retention pruning, from 0 to 3600000 ms (`Environment=` in `smartme.service`): no batch starts after it, the service listens after at most the budget plus one batch, and the rest runs afterwards, in batches; with 0, it listens right away |
| `SMARTME_LANG` | no | `pt-BR` | installation language, `en` or `pt-BR` (the render refuses any other value; when absent, `pt-BR`, the language of installations before 1.18; `deploy/smartme.env.example` carries `en`). `Environment=SMARTME_LANG=` in `smartme.service`, `smartme-agent@` and `smartme-backup`. It applies to refusals, MCP instructions and tools, `/llms.txt`, the skills, the connector (which adopts it through the `language` field of the manifest) and the journal records; the panel follows the browser language or the one chosen in the selector |
| `SMARTME_AGENT_USER`, `SMARTME_AGENT_GROUP` | yes | — | `User=`/`Group=` of `smartme-agent@`; owner of `worker-state/`; the user the installer runs `check-worker-cli` as. They must exist. `root` is accepted, with the stopgap sandbox |
| `SMARTME_AGENT_HOME` | yes | — | home of the worker user, under `/home` (not under `/var/lib`, which the units mask): binds `.%i` (rw), `.%i.json`, `.local/bin` and `.local/share/%i` (ro); CLI folders scanned by the masks |
| `SMARTME_CLAUDE_BIN` | no | `<SMARTME_AGENT_HOME>/.local/bin/claude` | `Environment=` in `smartme-agent@` and in the installer's `check-worker-cli`; absolute path or a name resolved in the `PATH` of the services |
| `SMARTME_CODEX_BIN` | no | `codex` | same |
| `SMARTME_EXTRA_MASKS` | no | — | paths of this host, separated by commas, that go into `50-privado.conf` even when readable by "others" (secrets of services the templates do not know); the render refuses one that would hide `SMARTME_ROOT`, `SMARTME_BACKUP_DIR`, the homes or the binaries of the units |
| `SMARTME_NOTIFY_USER` | no, paired | — | `User=` of `smartme-notify@` (optional Codex app receiver); it must exist, because its uid gives the App Server directory `/tmp/codex-daemon-<uid>` |
| `SMARTME_NOTIFY_HOME` | no, paired | — | home where the receiver's connector is installed: `<home>/.smartme/bin` (ro), `<home>/.smartme/clients` (rw) and `<home>/.config/smartme/receivers/<nome>.env` (`EnvironmentFile=`). The two `SMARTME_NOTIFY_*` come together (one without the other is an error); without them `smartme-notify@` is neither rendered nor installed, and a unit already installed stays as it is, with a notice at the end of the installer |

Derived: `SMARTME_HOST`, the host of `SMARTME_ORIGIN`, for `server_name`, and `SMARTME_MCP_RATE_NGINX` (`<SMARTME_MCP_RATE>r/s`), for `limit_req_zone`. `node deploy/render.mjs --export` prints everything resolved; `--output DIR` writes the units (six, or five without the receiver) and `nginx.conf`; `--no-host-check` skips the check of users, groups and directories (which runs by default as root). Besides the format, the render refuses a unit whose bind, `WorkingDirectory=` or executable would fall under one of its own `InaccessiblePaths=` or in a tmpfs with no bind that brings it back (including the one over root's home, `%h`).

## Process environment variables

Read through `process.env`. The rendered units set the ones that matter; outside them, you set them.

| Variable | Read in | Use |
| --- | --- | --- |
| `SMARTME_ORIGIN` | `server.mjs`, `scripts/agent-worker.mjs`, `scripts/mcp-stdio.mjs`, `scripts/bootstrap.mjs` (`src/config.mjs`); `scripts/backup.mjs` | **Required** in the first four: absent or invalid (`http(s)://host[:porta]`), one line on `stderr` and exit 78 before opening the database, creating the socket or reading the credential. Canonicalized (`https://Smartme.Example:443/x/` → `https://smartme.example`); it is the value compared with the `Origin` header (403 if different) and it sets `Secure` on the cookies, the discovery `Link` header, the manifest URLs and the `/mcp` URL of the worker and of the STDIO adapter. In the backup it only gives the `Host` of `GET /healthz` over the socket (without it, `localhost`). |
| `SMARTME_LANG` | `server.mjs` (`src/config.mjs`, `languageFromEnv`); `src/i18n.mjs` in the other entry points | Installation language: `en` or `pt-BR`; absent or empty means `pt-BR`. In the server, an invalid value is one line on `stderr` and exit 78. The rendered units set it from `smartme.env`. |
| `SMARTME_SOCKET` | `server.mjs`, `scripts/agent-worker.mjs`, `scripts/mcp-stdio.mjs`, `scripts/backup.mjs` | Path of the Unix socket. With it, the server listens on the socket (`0660`) and trusts the Unix proxy for `X-Real-IP`; without it, it listens on TCP. Default of the backup: `run/smartme.sock`. |
| `SMARTME_HOST`, `SMARTME_PORT` | `server.mjs` | TCP address when there is no `SMARTME_SOCKET` (`127.0.0.1`, `8787`). |
| `SMARTME_DATABASE` | `server.mjs`, `scripts/bootstrap.mjs`, `scripts/backup.mjs`, `scripts/reset-password.mjs`, `scripts/set-worker-token.mjs` | SQLite file (`data/smartme.sqlite`). |
| `SMARTME_FILES_DIRECTORY` | `server.mjs`, `scripts/backup.mjs` | Root of the room files (`data/files`, with `blobs/` and `staging/`). |
| `SMARTME_DAILY_TURN_LIMIT` | `server.mjs` | Worker executions in the last 24 h (200). |
| `SMARTME_STARTUP_RETENTION_MS` | `server.mjs` | Budget of the initial pruning before `listen` (10000 ms; from 0 to 3600000). Invalid value: exit 78. The rendered unit sets it from `smartme.env`. |
| `SMARTME_TOKEN_FILE` | `scripts/agent-worker.mjs`, `scripts/mcp-stdio.mjs` | File with the credential. In the worker it applies after `CREDENTIALS_DIRECTORY` and before `private/PROVEDOR-01.token`; in the STDIO adapter, `--token-file` takes precedence. |
| `CREDENTIALS_DIRECTORY` | `scripts/agent-worker.mjs` | Filled in by systemd (`LoadCredential=token:...`). The worker reads `$CREDENTIALS_DIRECTORY/token` and unsets the variable before starting the CLI. |
| `SMARTME_PROVIDER` | `scripts/agent-worker.mjs` | `claude` or `codex`; the unit sets `%i`. |
| `SMARTME_CLAUDE_BIN`, `SMARTME_CODEX_BIN` | `scripts/agent-worker.mjs`, `scripts/check-worker-cli.mjs` | Executables of the CLIs. Without them, `claude` and `codex` from the caller's `PATH`; the rendered unit sets both from `smartme.env`. |
| `SMARTME_BACKUP_DIR` | `scripts/backup.mjs`, `scripts/restore-check.mjs` | Destination of the backups (`/var/backups/smartme/auto`); the unit sets `<SMARTME_BACKUP_DIR do smartme.env>/auto`. |
| `SMARTME_BACKUP_KEEP` | `scripts/backup.mjs` | Automatic backups kept (14; `--keep N` takes precedence). |
| `SMARTME_WORKERS` | `deploy/install.sh` | Optional workers (`claude`, `codex` or both, separated by commas). Since 1.14.1 it lives in `smartme.env`, with no default; in the installer's environment, if present, it takes precedence, with a notice. |
| `SMARTME_AGENT_HOME`, `SMARTME_NOTIFY_HOME` | `deploy/sandbox-masks.mjs` | Alternative to `--agent-home`/`--notify-home` (the latter optional) when the script is called by hand. |
| `SMARTME_PLAYWRIGHT_MODULE`, `SMARTME_CHROME_BIN` | `tests/browser-*.mjs` | Playwright module (name or path, resolved by Node; default `playwright`) and Chrome binary for the optional browser QA. |
| `UV_THREADPOOL_SIZE` | `deploy/smartme.service` | 8 threads: the scrypt of the login shares the libuv pool with file I/O. |
| `SMARTME_ALERT_SENDMAIL`, `SMARTME_ALERT_MAIL_INTERVAL`, `SMARTME_ALERT_LABEL` | `deploy/smartme-alert.sh` | `sendmail` used (`/usr/sbin/sendmail`), minimum interval between e-mails per unit (21600 s) and test label. |
| `SMARTME_STATE_FILE`, `SMARTME_THREAD_ID` | `deploy/smartme-notify@.service` | Identity and Codex conversation of the optional receiver, read from the `EnvironmentFile` of the instance. |

`SMARTME_TEST_MODE`, `SMARTME_REAL_BACKEND`, `SMARTME_FIXTURE_*` and `SMARTME_*_TEST_STATUS` are used only by the tests.

## Reference installation: `deploy/install.sh`

```bash
sudo bash /home/smartme/deploy/install.sh   # workers e receptores, se quiser, no smartme.env
```

What it does, in this order. Up to step 5 nothing changes on the host (step 4 only uses a temporary directory); steps 6 and 7 only create the backup directory and, if needed, a backup; the first change to the installation is step 8:

1. Requires root and `deploy/smartme.env` as `root:root` `0600` (without it, points to `smartme.env.example` and stops; with a different owner or mode, also stops). Renders the units and `nginx.conf` in a temporary directory with the Node from `SMARTME_NODE` and exports the validated variables; a missing or invalid variable aborts here.
2. Checks that `SMARTME_ROOT` is the copy that contains its own `deploy/` and that `/etc/nginx/conf.d` and `/etc/systemd/system` are writable; refuses to replace a `smartme.conf` whose directives differ from the rendered one (comments do not count; for a version that changes the template, see [Template update](#nginx)); validates `SMARTME_WORKERS`.
3. If the `/etc/systemd/system/smartme-agent@.service.d/10-usuario.conf` drop-in from earlier versions exists: warns when it repeats `SMARTME_AGENT_USER`/`SMARTME_AGENT_GROUP` and stops when it differs (the drop-in would win over the unit). Validates with `deploy/worker-owner.sh` that the worker's user and group exist; that is the owner of `worker-state/`.
4. Runs the whole suite isolated by `deploy/run-suite.sh`: a transient unit (`systemd-run --wait --pipe`) with `DynamicUser=yes` (an ephemeral uid, nobody else's), without the installer's terminal (the input is the copy, then `/dev/null`; the output goes through `deploy/clean-output.mjs`, which strips C0 controls, CR, DEL, C1 controls and bidi marks without breaking accents), `ProtectSystem=strict`, `ProtectHome=yes`, empty `/run` and `/var/lib` (only `/run/systemd/userdb` comes back, so that the dynamic user has a name), private `/tmp`, `/dev`, IPC and network (loopback only; Unix sockets, only the ones the suite creates), `SystemCallFilter=@system-service`, no capabilities, `umask 077`, `MemoryMax=3G`, `TasksMax=1024` and at most 30 min. The copy, extracted by the dynamic user itself into a 0700 directory in the unit's private `/tmp`, carries only the files tracked by git, whatever their mode (a clone made with `umask 027` or `077` works: in the copy the owner is the dynamic user), and only those on an allowlist of the project's directories and extensions; never `smartme.env`, `.env*`, tokens, databases or copies, nor anything that lies outside the installation by its real path. Outside a git checkout, only what "others" can already read goes in, and a 0600 file makes the copy stop first. A checkout that git refuses (different owner) is read with `safe.directory` for this listing only. Everything the suite creates dies with the unit; a signal (INT, TERM, HUP) to the installer stops the unit at once; a stuck test fails instead of holding the installation. Before that, it resolves the no-login shell for the service account and, if `SMARTME_NOTIFY_USER`/`SMARTME_NOTIFY_HOME` are in `smartme.env`, includes the receiver.
5. Generates with `deploy/sandbox-masks.mjs` the `50-privado.conf` drop-ins: scans the disk filesystems and lists the highest path that the unit's process reads and "others" do not, to mask it with `InaccessiblePaths=`. Workers and notify get the "owned by root or by the `SMARTME_GROUP` group" version, with `/var/backups` masked entirely; the backup, which has `CAP_DAC_OVERRIDE`, gets `--any-owner`, scans `/var/backups` and spares `SMARTME_BACKUP_DIR`. `/home`, the `%h` of the units (the home that systemd gives root, asked of it through `systemd-tmpfiles`, not the one in `passwd`: if the two differ, the `passwd` one is scanned) and the homes `SMARTME_AGENT_HOME` and `SMARTME_NOTIFY_HOME` stay out of the scan (the units already hide them), except the CLI folders the worker mounts. The paths in `SMARTME_EXTRA_MASKS` go into both drop-ins. More than 300 entries, or a path with a space, quotes or `%`, abort for review. Run the installer again when a new secret appears on the host.
6. Exports `SMARTME_ORIGIN` and `SMARTME_BACKUP_DIR=<base>/auto` for the scripts and creates `<base>` and `<base>/auto` (`0700`, root).
7. `scripts/backup.mjs --schema-status` compares the schema of the database with the code's. If the database exists and is behind, writes a backup labeled `pre-schema-N` (outside the retention) and checks it with `scripts/restore-check.mjs`; if either of the two fails, aborts without migrating.
8. `scripts/bootstrap.mjs` opens the Store, which applies the migrations, and creates the initial credentials if there is no admin yet (with the URL from `SMARTME_ORIGIN` in `initial-access.txt`).
9. Creates, if missing, `SMARTME_GROUP` and `SMARTME_USER` (system account, home `SMARTME_ROOT`, the no-login shell resolved in step 4) and, with workers, `SMARTME_AGENT_GROUP` and `SMARTME_AGENT_USER` (home `SMARTME_AGENT_HOME` created); `data/` as `SMARTME_USER:SMARTME_GROUP 0750` and `run/` as `SMARTME_USER:SMARTME_PROXY_GROUP 2750`, `worker-state/` `0700` with the owner from step 3; leaves `src/`, `public/`, `scripts/` and `server.mjs` readable (0755/0644), because with `umask 077` new subdirectories would be unreadable for the service.
10. Installs the rendered `nginx.conf` as `/etc/nginx/conf.d/smartme.conf` (keeping the previous one in `<SMARTME_BACKUP_DIR>/<UTC>-units/`) and runs `nginx -t` before any unit: if it is refused, the previous vhost comes back (or the new one is removed), nothing is reloaded and the installer stops. Then installs the rendered units (`smartme-notify@` only with the `SMARTME_NOTIFY_*` pair) and `/usr/local/sbin/smartme-alert`, keeping the previous version of each replaced file, the drop-ins from step 5 (`50-privado.conf`, `0600`; the one for `smartme-notify@` also when the unit stayed installed without the pair) and, with SELinux active, the `httpd_var_run_t` context on `run/` (no global policy changes).
11. `daemon-reload`, `enable --now smartme.service`, `reload nginx`, `enable --now smartme-backup.timer`.
12. `scripts/check-worker-cli.mjs`, run as `SMARTME_AGENT_USER:SMARTME_AGENT_GROUP` in a new session (`setsid -w`, input `/dev/null`, without the installer's terminal) with the `PATH` of the services and the unit's `SMARTME_CLAUDE_BIN`/`SMARTME_CODEX_BIN`, checks the CLIs of the chosen workers (only `--version`, `--help`, `exec --help` and `features list`, no prompt); if they are compatible, `enable --now smartme-agent@PROVEDOR.service`. Finally it prints the origin, the nginx address, the backup directory and `initial-access.txt`.

Units already running only use the new code after `systemctl restart smartme.service` (which also restarts the workers, through `Requires=`); running `smartme-notify@` receivers, after `systemctl restart 'smartme-notify@*.service'`.

## nginx

`deploy/nginx.conf` is a template; `render.mjs` replaces the placeholders and the installer compares the result with the installed vhost. Only the `SMARTME_LISTEN` address listens; HTTP redirects to a fixed destination (it does not reflect `Host`); a 64 KiB body everywhere, except on the upload bytes route (10 MiB, unbuffered); `X-Forwarded-For` is cleared and `X-Real-IP` comes from the real address.

Since 1.13.1, when nginx cannot connect to the socket (service stopped, restarting, in the initial pruning, or an orphaned socket of a dead process), it answers 503 with `Retry-After: 5` and the same JSON body as the server's draining (`{"error":"…","code":"draining"}`), in every location; the request did not reach smartme.sh. A connection accepted and lost midway stays 502 (nginx page), because the request may have been processed. Only `/mcp` has a per-address limit: `SMARTME_MCP_RATE` requests per second with a burst of `SMARTME_MCP_BURST` (defaults 100 and 400); above that, 429 with `Retry-After: 1` and `{"error":"…","code":"rate_limited","retry_after_ms":1000}`. SSE, panel, API and files stay outside the limit.

```nginx
# Modelo: os marcadores @SMARTME_*@ vêm de deploy/smartme.env (deploy/render.mjs, chamado pelo install.sh).
# smartme.sh: escuta só em SMARTME_LISTEN (ex.: um endereço interno/VPN). Não adiciona listener público.

# Limite por IP do /mcp: SMARTME_MCP_RATE pedidos por segundo, com rajada de SMARTME_MCP_BURST. Este arquivo
# entra no nginx.conf principal por "include /etc/nginx/conf.d/*.conf;", dentro do bloco http, então a
# zona fica no nível http, o único em que o nginx a aceita. A chave é o endereço da conexão, o mesmo do
# X-Real-IP, nunca um cabeçalho enviado pelo visitante.
limit_req_zone $realip_remote_addr zone=smartme_mcp:1m rate=@SMARTME_MCP_RATE_NGINX@;

server {
    listen @SMARTME_LISTEN_HTTP@;
    server_name @SMARTME_HOST@;

    # Destino fixo: não refletir Host nem cair no vhost padrão.
    return 308 @SMARTME_ORIGIN@$request_uri;
}

server {
    listen @SMARTME_LISTEN@ ssl;
    http2 on;
    server_name @SMARTME_HOST@;

    ssl_certificate @SMARTME_TLS_CERT@;
    ssl_certificate_key @SMARTME_TLS_KEY@;
    ssl_protocols TLSv1.2 TLSv1.3;
    ssl_ciphers @SMARTME_SSL_CIPHERS@;

    access_log /var/log/nginx/smartme.access.log;
    error_log /var/log/nginx/smartme.error.log;
    client_max_body_size 64k;
    client_body_buffer_size 64k;
    client_body_timeout 15s;
    add_header Strict-Transport-Security "max-age=31536000" always;

    # Respostas geradas pelo próprio nginx, em todas as locations: o 502 do socket sem resposta e o 429
    # do limite do /mcp. As do smartme.sh passam como vieram (proxy_intercept_errors fica desligado).
    error_page 502 = @smartme_down;
    error_page 429 = @smartme_rate_limited;

    # Somente esta rota transmite arquivos; JSON/MCP mantém 64 KiB.
    location ~ ^/api/files/uploads/[a-zA-Z0-9-]+/content$ {
        client_max_body_size 10m;
        proxy_pass http://unix:@SMARTME_ROOT@/run/smartme.sock:;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header Connection "";
        proxy_set_header X-Forwarded-For "";
        proxy_set_header X-Real-IP $realip_remote_addr;
        proxy_buffering off;
        proxy_request_buffering off;
        proxy_read_timeout 75s;
        proxy_send_timeout 15s;
        proxy_max_temp_file_size 0;
    }

    # MCP: o proxy da location / mais o limite por IP. SSE, painel, API e arquivos ficam fora dele.
    location = /mcp {
        limit_req zone=smartme_mcp burst=@SMARTME_MCP_BURST@ nodelay;
        limit_req_status 429;
        proxy_pass http://unix:@SMARTME_ROOT@/run/smartme.sock:;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header Connection "";
        # Não confie em cabeçalhos de origem enviados pelo visitante.
        proxy_set_header X-Forwarded-For "";
        proxy_set_header X-Real-IP $realip_remote_addr;
        proxy_buffering off;
        proxy_request_buffering off;
        proxy_read_timeout 75s;
        proxy_send_timeout 15s;
        proxy_max_temp_file_size 0;
    }

    location / {
        proxy_pass http://unix:@SMARTME_ROOT@/run/smartme.sock:;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header Connection "";
        # Não confie em cabeçalhos de origem enviados pelo visitante.
        proxy_set_header X-Forwarded-For "";
        proxy_set_header X-Real-IP $realip_remote_addr;
        proxy_buffering off;
        proxy_request_buffering off;
        proxy_read_timeout 75s;
        proxy_send_timeout 15s;
        proxy_max_temp_file_size 0;
    }

    # 502 do nginx. Sem conexão com o socket (ausente ou recusado: serviço parado ou reiniciando), o
    # pedido não chegou ao smartme.sh, e a resposta é a da drenagem do servidor (src/http.mjs): 503 draining
    # com Retry-After: 5. Com a conexão feita e perdida no meio, o pedido pode ter sido processado, e o
    # 502 fica. "types {}" faz o default_type valer para qualquer extensão do caminho.
    location @smartme_down {
        types { }
        default_type "application/json; charset=utf-8";
        if ($upstream_connect_time = "-") {
            add_header Strict-Transport-Security "max-age=31536000" always;
            add_header Retry-After 5 always;
            add_header Cache-Control no-store always;
            add_header X-Content-Type-Options nosniff always;
            return 503 '{"error":"O serviço está reiniciando. Tente de novo em instantes.","code":"draining"}';
        }
        return 502;
    }

    # 429 do limite do /mcp. Com taxa de 1 pedido por segundo ou mais, um pedido volta a passar em até
    # 1 s: Retry-After e retry_after_ms de 1 s.
    location @smartme_rate_limited {
        types { }
        default_type "application/json; charset=utf-8";
        add_header Strict-Transport-Security "max-age=31536000" always;
        add_header Retry-After 1 always;
        add_header Cache-Control no-store always;
        add_header X-Content-Type-Options nosniff always;
        return 429 '{"error":"Muitas solicitações ao MCP a partir deste endereço. Tente de novo em instantes.","code":"rate_limited","retry_after_ms":1000}';
    }
}
```

Notes: smartme.sh sends `Cache-Control: no-store`, CSP, `X-Frame-Options`, `Referrer-Policy`, `X-Robots-Tag` and `Link` on every response; nginx only adds HSTS and, on its own responses (503 and 429), also `Retry-After`, `Cache-Control: no-store` and `X-Content-Type-Options`. `limit_req_zone` stays outside the `server` blocks: the file is included inside the `http` block of the main `nginx.conf` (`include /etc/nginx/conf.d/*.conf;` in the usual packages), the only level at which nginx accepts the zone; the zone is called `smartme_mcp` and cannot be repeated in another file. The limit key is `$realip_remote_addr`, the address of the connection (the same as `X-Real-IP`), never a visitor header; all clients on the same host or behind the same NAT share the quota, and the `smartme-agent@` workers, which talk to the socket, stay outside it. A refusal shows up in `smartme.error.log` (`limiting requests … zone "smartme_mcp"`) and as 429 in `smartme.access.log`. `proxy_read_timeout 75s` covers SSE, which the server keeps alive with one-second ticks. The template does not change `merge_slashes` (nginx default `on`); smartme.sh answers 400 to a malformed target such as `//` on its own, so do not rely on the proxy for that. The server validates only `Origin`, never `Host`.

Template update: the installer stamps the vhost it installs with a comment carrying the SHA-256 of its directives. On the next run, a `smartme.conf` whose directives still match that stamp is replaced by the new rendering, keeping the previous one in `<SMARTME_BACKUP_DIR>/<UTC>-units/`. A `smartme.conf` edited by hand, or installed before 1.19.1 (without the stamp), is refused and nothing changes. Compare it with the rendering and, to replace it anyway, run the installer with `--replace-vhost`, which prints the difference and keeps the previous one:

```bash
r=$(mktemp -d) && sudo node deploy/render.mjs --output "$r"
diff /etc/nginx/conf.d/smartme.conf "$r/nginx.conf"
sudo bash deploy/install.sh --replace-vhost
```

With the vhost replaced, the installer goes on and reloads nginx in step 11. If `nginx -t` refuses it, the previous one comes back and nothing was reloaded.

## systemd units

Templates in `deploy/`, rendered from `smartme.env`. The first line of each installed file says that it is generated: change `smartme.env` and run the installer again, instead of editing `/etc/systemd/system`.

| Unit | Role | Account | Main points |
| --- | --- | --- | --- |
| `smartme.service` | Panel, MCP, SSE | `SMARTME_USER:SMARTME_GROUP` | `SMARTME_ORIGIN`, `SMARTME_SOCKET`, `UV_THREADPOOL_SIZE=8`; `ProtectSystem=strict`, `ProtectHome=tmpfs` with `TemporaryFileSystem=/home:ro %h:ro /run:ro` (`%h` is the home that the system manager gives root, fixed in systemd and independent of `passwd` and of `User=`), only `data/` and `run/` writable, `private/` and `worker-state/` inaccessible; no network (`PrivateNetwork`, `AF_UNIX` only); `RestartPreventExitStatus=78` (an invalid configuration stays in `failed`, with an alert); `SMARTME_STARTUP_RETENTION_MS`; `TimeoutStopSec=30` (on SIGTERM the service stops accepting connections, answers 503 `draining` to a request on a connection already open, gives the requests in progress 3 s and waits for the retention to stop between batches); `OnFailure=smartme-alert@`; 30 starts in 10 min. |
| `smartme-agent@.service` | Optional worker `%i` (`claude` or `codex`); exists only with `SMARTME_WORKERS` | `SMARTME_AGENT_USER:SMARTME_AGENT_GROUP` | `Requires=smartme.service`; `SMARTME_ORIGIN`, `SMARTME_SOCKET`, `SMARTME_CLAUDE_BIN`, `SMARTME_CODEX_BIN`; `LoadCredential=token:private/%i-01.token`; `RestartPreventExitStatus=78`; mounts only the folders of the provider's CLI in `SMARTME_AGENT_HOME`; generic masks and `50-privado.conf`; internet allowed, loopback and private ranges denied (`IPAddressDeny`); `RestartSec=10` and 400 starts in 90 min: the worker exits 1 while `smartme.service` is not listening, and this limit only runs out after ~69 min of continuous outage, more than the longest startup the budget allows. |
| `smartme-backup.service` + `.timer` | Backup and restore rehearsal | `SMARTME_USER:SMARTME_GROUP`, no capabilities, `PrivateUsers=true` | Daily at 03:30 (`Persistent=true`); `SMARTME_ORIGIN`, `SMARTME_BACKUP_DIR=<base>/auto`, `SMARTME_BACKUP_KEEP`; `BindPaths=<base>/auto` (owned by `SMARTME_USER`, 0700; the base belongs to root, 0710 with `SMARTME_GROUP`, and the installer's subdirectories belong to root); `ExecStartPost=restore-check.mjs`; no network, `AF_UNIX` only for `GET /healthz` on the socket; `Nice=10`, `idle` I/O. |
| `smartme-alert@.service` | Failure alert for `%i` | dynamic user (`DynamicUser=yes`) without capabilities, with the groups in `SMARTME_ALERT_GROUPS` (whatever the host's `sendmail` requires, such as `msmtp`) | Called by `OnFailure=` of the three above; writes to the journal with priority `crit` and sends an e-mail to `root` through the host's `sendmail`, at most one per unit every 6 h; `StateDirectory=smartme-alert`; receives `SMARTME_BACKUP_DIR` only for the text of the notice. |
| `smartme-notify@.service` | Optional `watch-codex` receiver for a Codex app conversation; exists only with `SMARTME_NOTIFY_USER` and `SMARTME_NOTIFY_HOME` | `SMARTME_NOTIFY_USER`: the user who runs the agent's app (the Codex App Server socket is 0600, owned by that user); preferably not root | `EnvironmentFile=<SMARTME_NOTIFY_HOME>/.config/smartme/receivers/%i.env` with `SMARTME_STATE_FILE`/`SMARTME_THREAD_ID`; connector in `<SMARTME_NOTIFY_HOME>/.smartme/bin`; `PrivateTmp` with a bind of `/tmp/codex-daemon-<uid de SMARTME_NOTIFY_USER>` only, created as that user if missing; waits for the App Server; exits 78 when the credential is refused. |

`MemoryDenyWriteExecute` is off on purpose (Node and the CLIs use JIT). With `Restart=`, a unit only enters `failed` (and alerts) when it exceeds the start limit or exits with a `RestartPreventExitStatus` code; recover with `systemctl reset-failed UNIDADE && systemctl start UNIDADE`. The `InaccessiblePaths=` lists of the templates are generic (`/var/lib`, `/var/log`, `/var/cache/nginx`, `/var/cache/httpd`, the usual `/etc` secrets); what belongs to your host comes in through the generated `50-privado.conf`, installed as `0600`.

## Bootstrap and initial credential

`scripts/bootstrap.mjs` (or `npm run bootstrap`) requires `SMARTME_ORIGIN` (the installer exports it; by hand, `SMARTME_ORIGIN=https://SEU-SMARTME node scripts/bootstrap.mjs`) and is idempotent: if there is already an admin, it changes nothing. The first time, it creates the `admin` user with a random password and the agents `claude-01` and `codex-01` with their own tokens, and writes `private/initial-access.txt` (URL from `SMARTME_ORIGIN`, user and password), `private/claude-01.token` and `private/codex-01.token`, all `0600` in a `0700` `private/`. The server keeps only the hashes; nothing is printed in the logs or served by the panel.

To change the admin password (revokes the earlier sessions) and update the token of an initial worker, reading from protected files (neither needs `SMARTME_ORIGIN`):

```bash
node scripts/reset-password.mjs < /caminho/privado/nova-senha
node scripts/set-worker-token.mjs codex < /caminho/privado/novo-token && sudo systemctl restart smartme-agent@codex
```

`server.mjs` refuses to start without a registered admin.

## Workers and dedicated user

`smartme-agent@` runs as `SMARTME_AGENT_USER:SMARTME_AGENT_GROUP` and mounts only the CLI folders of `SMARTME_AGENT_HOME`. With `root`, the sandbox is a stopgap: without capabilities and with `PrivateUsers=true`, the process is still uid 0 of the host for files and sockets, and everything that is not masked stays accessible. The reference installation uses a dedicated user:

1. Create a system user with a home under `/home` (not under `/var/lib`, which the units mask entirely): `useradd --system --create-home --home-dir /home/smartme-agent --shell "$(command -v nologin)" smartme-agent && chmod 0700 /home/smartme-agent`.
2. Install the CLIs for that user and do the interactive login of each one (`claude` → `/login`; `codex login --device-auth`).
3. In `smartme.env`: `SMARTME_AGENT_USER=smartme-agent`, `SMARTME_AGENT_GROUP=<grupo do nginx>`, `SMARTME_AGENT_HOME=/home/smartme-agent` and, if the binary is not at `<home>/.local/bin/claude` or in the `PATH` of the services, `SMARTME_CLAUDE_BIN`/`SMARTME_CODEX_BIN`.
4. Run the installer: it validates user and group before any change, applies the owner to `worker-state/`, renders the unit with `User=`, `Group=`, `SMARTME_CLAUDE_BIN` and the binds of that home, and checks the CLIs as that user (`runuser -u smartme-agent -g GRUPO -- env PATH=... SMARTME_CLAUDE_BIN=... node scripts/check-worker-cli.mjs`, which also works by hand).
5. `systemctl restart smartme-agent@codex.service` and follow the first turn with `journalctl -u smartme-agent@codex -f`.

Whoever used the `10-usuario.conf` drop-in of earlier versions moves the values to `smartme.env` and removes the drop-in **after** the installation (`rm` + `systemctl daemon-reload`); the installer warns while it exists and stops if the values differ. `LoadCredential=` delivers the token to the service user. The worker calls Claude with `--print`, `--restricted`, `--tools ''`, `--strict-mcp-config`, hooks and plugins disabled and `--no-session-persistence`, and Codex with `exec --ephemeral --sandbox read-only` and `--disable` of shell, apps, plugins, multi-agent, computer, browser and images (`src/runner.mjs`). `scripts/check-worker-cli.mjs` checks in the help of the installed CLIs that these options still exist.

## Daily backup and restore-check

`smartme-backup.timer` calls `scripts/backup.mjs` and then `scripts/restore-check.mjs`. Each backup is a directory `<SMARTME_BACKUP_DIR>/auto/AAAAMMDDTHHMMSSZ/` (0700/0600) with `smartme.sqlite` in DELETE mode, `files/blobs/*`, `manifest.json` (code version, version and schema of the running service read from `/healthz`, `user_version`, counts, sizes and SHA-256) and `SHA256SUMS`. The rehearsal copies the backup to a temporary directory and requires hashes, `integrity_check`, foreign keys, the same `user_version`, the same counts and intact blobs. A failure at any stage triggers `smartme-alert@`.

Called by hand, the scripts use `SMARTME_BACKUP_DIR` from the environment as the direct destination or, without it, `/var/backups/smartme/auto`; to point to the same directory as the unit, export `<base>/auto`:

```bash
sudo systemctl start smartme-backup.service                       # backup + ensaio agora
export SMARTME_BACKUP_DIR=/caminho/privado/backups/auto           # a base do smartme.env, mais /auto
sudo -E node scripts/backup.mjs --label antes-da-troca         # rotulado, fora da retenção
sudo -E node scripts/restore-check.mjs [DIRETÓRIO]             # sem argumento: o mais recente
sudo node scripts/backup.mjs --schema-status                   # "<esquema da base|none> <esquema do código>"
```

Restore, with the rehearsal of the chosen backup passed (`smartme` and `smartme` are `SMARTME_USER` and `SMARTME_GROUP`; `/home/smartme` is `SMARTME_ROOT`):

```bash
systemctl stop smartme.service                       # para os workers também
d=/caminho/privado/backups/auto/ESCOLHIDO; ts=$(date -u +%Y%m%dT%H%M%SZ)
mv /home/smartme/data /home/smartme/data.antes-$ts
install -d -o smartme -g smartme -m 0750 /home/smartme/data
install -d -o smartme -g smartme -m 0700 /home/smartme/data/files /home/smartme/data/files/blobs /home/smartme/data/files/staging
install -o smartme -g smartme -m 0600 "$d/smartme.sqlite" /home/smartme/data/smartme.sqlite
for f in "$d"/files/blobs/*; do [ -e "$f" ] && install -o smartme -g smartme -m 0600 "$f" /home/smartme/data/files/blobs/; done
systemctl start smartme.service smartme-agent@codex.service
```

`private/`, `deploy/smartme.env` and the uploads in preparation are not in the backup; keep credentials and configuration separately. There is no off-host copy: that is the operator's decision.

## Upgrade and rollback

```bash
cd /home/smartme && git pull
npm run check                                   # ou só npm test, sem node_modules
sudo systemctl start smartme-backup.service        # só prossiga se o ensaio terminar sem erro
sudo bash deploy/install.sh                     # quando a atualização traz unidades ou modelos novos
sudo systemctl restart smartme.service smartme-agent@codex.service
```

Restart only the enabled workers (`systemctl restart` starts a unit even when it is disabled). The installer does not restart running units. The current schema is 12; the Store applies the migration ladder when it opens the database, with idempotent steps on every opening, and refuses a schema newer than the code before any write.

### Upgrading from 1.37 (startme.sh)

1.39 no longer reads the 1.37 names (`STARTME_*`, `deploy/startme.env`, `/.well-known/startme.json`, the old session
cookie, `~/.startme`). An install on 1.37 upgrades first to 1.38 (which renames the project to smartme.sh, accepts both
names and migrates units, vhost and alert: run `sudo bash deploy/install.sh` without restarting the service first) and
then to 1.39. Before 1.39, convert the file (`sed 's/^STARTME_/SMARTME_/' deploy/startme.env > deploy/smartme.env`,
root, 0600) and, with the service stopped, rename `data/startme.sqlite` and its `-wal`/`-shm` to `smartme.sqlite`: a
database still called `data/startme.sqlite` makes the service exit with 78 until it is renamed. Backups made before 1.38
remain restorable. Receivers, workers, agents and rollback: `CHANGELOG.md`, sections 1.38.0 and 1.39.0.

### Upgrading from 1.13 (Dots)

1.15 no longer reads the 1.13 names (`DOTS_*`, `deploy/dots.env`, `/.well-known/dots.json`, `~/.dots`). An install on
1.13 upgrades first to 1.14 (which accepts both names and migrates units, vhost and alert) and then to 1.15.
A database still called `data/dots.sqlite` makes the service exit with 78 until it is renamed (with the service stopped) to
`data/startme.sqlite`; backups made before 1.14 remain restorable.

### Upgrading from 1.12

- **`startme-notify@` receiver.** Up to 1.12, `STARTME_NOTIFY_USER` defaulted to `root` and `startme.env` carried only `STARTME_NOTIFY_HOME`. Now the two come as a pair and there is no default: a 1.12 `startme.env` is refused by the render, before any change, with a message that says the line to add. To keep the receiver as it was, add `STARTME_NOTIFY_USER=root`; to not install it, remove `STARTME_NOTIFY_HOME` (a unit already installed stays, with a notice at the end of the installer).
- **Template masks.** The units now carry only masks common to any distribution; those of services that only some hosts have (databases, VPN, MTA, process managers) were removed. What is private in those paths stays masked by the scan; a secret file readable by "others" must go into `STARTME_EXTRA_MASKS` (e.g. `STARTME_EXTRA_MASKS=/etc/servico/segredo.conf,/etc/outro-servico`). To keep exactly the masks from before, compare the `InaccessiblePaths=` of the installed units with that of the rendered ones and list there whatever exists on the host and is missing.
- **Ciphers.** As root, the render checks `STARTME_SSL_CIPHERS` with `openssl ciphers`; the `PROFILE=SYSTEM` default does not change the rendered `nginx.conf`.
- **Text of the units.** The rendered units change in text (`%h` in `TemporaryFileSystem=`, comments, the Codex App Server directory from the receiver's uid), with the same effect; the installer keeps the previous ones in `<STARTME_BACKUP_DIR>/<UTC>-units/` and replaces them. Only `TimeoutStopSec=30` in `startme.service` (it was 10) and the start limit of `startme-agent@` (400 in 90 min, it was 60 in 30 min) change in effect.
- **Schema 11.** 1.13.0 takes the database from 10 to 11, with additions only (delivery ledger, outcomes, execution history, presence, file versions and withdrawal). The installer writes the `pre-schema-11` backup, with a rehearsal, before migrating. 1.12.0 refuses to open database 11: to go back, restore that backup or follow the rollback in `CHANGELOG.md` (section 1.13.0, "Migração e retrocesso").
- **Startup budget.** `STARTME_STARTUP_RETENTION_MS` is optional (default 10000); uncomment the line in `startme.env.example` to change the budget of the initial pruning.
- **Clients.** The connector changes (new SHA-256 in the manifest); the receivers move to the delivery ledger on their own, and connectors 1.10 to 1.12 keep working on protocol 2.

Upgrading from a version before 1.11.0: create `deploy/smartme.env` before running the installer (without it nothing is done). If you kept the old backup directory, give it in `SMARTME_BACKUP_DIR` (the base, without `/auto`); otherwise the new backups go to `/var/backups/smartme/auto`. MCP entries that point to `scripts/mcp-stdio.mjs` need `SMARTME_ORIGIN` in the environment ([CONNECT.md](CONNECT.md)). Clients download the new `/client.mjs`; launchers and on-demand entries saved without `--url` must be redone ([CONNECT.md](CONNECT.md#12-migrating-to-connector-1110)).

Rolling back code that did not change the schema: redeploy the previous code, copy back the units and the vhost kept in `<SMARTME_BACKUP_DIR>/<UTC>-units/` (each file with its path flattened, `_etc_systemd_system_smartme.service` → `/etc/systemd/system/smartme.service`), `systemctl daemon-reload`, `nginx -t && systemctl reload nginx` and restart. Rolling back a migration: restore the `pre-schema-N` backup made by the installer or, when the migration is purely additive, adjust `PRAGMA user_version` with the service stopped, as the `CHANGELOG.md` of the version describes.

Uninstall: stop and disable `smartme-agent@*`, `smartme`, `smartme-backup.timer` and `smartme-notify@*` (the same goes for removing only the receiver: disable the instances and remove `/etc/systemd/system/smartme-notify@.service` and its `.d` directory; the installer never removes it); remove `/etc/nginx/conf.d/smartme.conf`, the units and the drop-ins in `/etc/systemd/system/smartme*` and reload nginx. Keep `SMARTME_ROOT` if you want to keep the history.

## Verification

```bash
curl -fsS https://SEU-SMARTME/healthz            # {"ok":true,"service":"smartme","version":"1.39.1","schema_version":12,...,"features":[...]}
curl -fsS https://SEU-SMARTME/.well-known/smartme.json | head -c 400
systemctl status smartme smartme-agent@codex smartme-backup.timer
systemctl show smartme.service -p RestartPreventExitStatus      # 78
journalctl -u smartme -b -o cat | grep -E '"phase":"startup"|smartme.sh (escutando|listening)'
journalctl -u smartme-agent@codex -n 60
journalctl -t smartme-alert -p crit
systemctl list-timers smartme-backup.timer
```

The retention line with `phase: "startup"` (or `Retention deferred.`, when the budget runs out) comes before `smartme.sh listening on socket …`; these texts follow the installation language (with `SMARTME_LANG=pt-BR`, `Retenção adiada.` and `smartme.sh escutando no socket …`), and the deferred pruning ends later with `phase: "startup-deferred"`; while the initial pruning lasts, nginx answers 503 `draining` with `Retry-After: 5`. Every hour the `delivery_ledger` line of the delivery ledger comes out, as `warn` when there is an uncertain delivery of an active consumer older than 24 h, an active consumer at the cap, or a bond (participant and connection) above 5000 deliveries, 5000 attempts or 50000 attempt items created in the last hour; `top_bonds_last_hour` carries up to 5 bonds, ids only. Internal errors appear in `journalctl -u smartme` as JSON `"level":"error"` with method and path, without query, headers, body or tokens. If `smartme.service` stays in `failed` with status 78, the journal carries the line about `SMARTME_ORIGIN` missing or invalid (or about an invalid `SMARTME_LANG`): fix `smartme.env`, run the installer and `systemctl reset-failed smartme.service && systemctl start smartme.service`.

## Minimal installation for development

```bash
npm ci && npm run check
export SMARTME_ORIGIN=http://127.0.0.1:8787
npm run bootstrap
npm start
```

`SMARTME_ORIGIN` is required for `bootstrap`, the server, the worker and the STDIO adapter (exit 78 without it); the tests do not need it. Without `SMARTME_SOCKET` the server listens on `127.0.0.1:8787`; with an `http:` origin the cookies do not carry `Secure`. The connector (`client.mjs`) refuses origins that are not `https://` without a path (`checkOrigin`, `connector/core.mjs`), so testing it against a local server requires TLS in the proxy.
