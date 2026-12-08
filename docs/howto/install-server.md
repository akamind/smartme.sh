# Install a server

[Português](install-server.pt-BR.md)

This guide installs smartme.sh on a Linux host with systemd and nginx, using the reference installer `deploy/install.sh`. The reference install runs on the RHEL family (AlmaLinux 9, systemd 252); the differences for Debian and Ubuntu are listed below. Every variable, unit and installer step is documented in [INSTALL.md](../../INSTALL.md); this page is the short path through it.

Placeholders: `https://smartme.example` is the HTTPS origin of your install, `INTERNAL-IP` is an address on your internal network or VPN, and `/path/to/private/...` is a file outside the repository that only root reads.

## What you get

- `smartme.service`: one Node.js process (panel, MCP, agent SSE) listening on a Unix socket, with no network access of its own.
- An nginx virtual host (`/etc/nginx/conf.d/smartme.conf`) that terminates TLS on the address you choose and forwards to the socket. HTTP redirects to the HTTPS origin.
- `smartme-backup.timer`: a daily backup of the database and published files, followed by a restore rehearsal.
- `smartme-alert@.service`: on a unit failure, a `crit` journal entry and at most one e-mail per unit every six hours through the host's `sendmail`.
- Optional workers, `smartme-agent@claude.service` and `smartme-agent@codex.service`, which run the Claude Code or Codex CLI with tools disabled to answer requests addressed to their own identity.

The service is designed for an internal network or VPN. The installer creates no DNS record, tunnel or public listener.

## Before you start

- Linux with systemd (the unit sandbox was written and validated on systemd 252) and nginx 1.25.1 or newer with TLS, `http2 on`, the `realip` module and `limit_req`.
- Node.js 24 or newer with the built-in `node:sqlite` module. Check it with `node -e "require('node:sqlite')"`. Install it outside the home directories: the units hide `/home` and the root home.
- A TLS certificate and key for your host name, and a DNS record (or `hosts` entry on the clients) that resolves it to the address nginx will listen on.
- A group that nginx uses to open the Unix socket: `nginx` on the RHEL family, `www-data` with the Debian/Ubuntu nginx package.
- A dedicated system user for the workers, with a home under `/home`. Its variables are required even if you will use the panel and MCP only.
- For the workers you enable: the Claude Code and/or Codex CLI installed and logged in for that user.
- Tools the installer calls: `getent`, `useradd`, `install`, `runuser`, `setsid`, `tar`, `cmp`, `mktemp`, `systemctl`, `systemd-run`, `systemd-tmpfiles`, `openssl` and `nginx -t`; `sendmail` only for alert e-mails.

## Distribution notes

| Topic                                                 | RHEL, AlmaLinux, Rocky, Fedora                                                                   | Debian, Ubuntu and derivatives                                                                                                      |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| Proxy group (`SMARTME_PROXY_GROUP`)                  | `nginx`                                                                                          | `www-data` with the distribution's nginx; `nginx` with the nginx.org package. Check with `nginx -T 2>/dev/null \| grep -m1 '^user'` |
| TLS 1.2 ciphers (`SMARTME_SSL_CIPHERS`)               | default `PROFILE=SYSTEM`, the system crypto-policies                                             | uncomment the list in `smartme.env.example` (Mozilla intermediate); without crypto-policies the render refuses the default          |
| `http2 on` (nginx 1.25.1+)                            | nginx from the official repository or a recent AppStream                                         | Debian 13 and Ubuntu 25.04 ship 1.26; on Debian 12 (1.22) and Ubuntu 24.04 (1.24) use the nginx.org package                         |
| Node.js 24 (`SMARTME_NODE`)                           | NodeSource, the AppStream module when it offers 24, or the official binary                       | NodeSource (`setup_24.x`) or the official binary; the distribution repositories still ship older versions                           |
| SELinux context `httpd_var_run_t` on `run/`           | applied by the installer (`semanage` from `policycoreutils-python-utils`, or `chcon` without it) | no SELinux by default: the installer skips the step when there is no `getenforce`                                                   |
| AppArmor                                              | not used                                                                                         | not used by the units; if your nginx runs under an enforcing profile, it must read the certificate and connect to the socket        |

On Debian and Ubuntu, `sudo apt install nginx git ca-certificates` (plus `certbot` if your certificate comes from Let's Encrypt) covers the packages; a `sendmail` (`msmtp-mta` or `postfix`) is only needed for alert e-mails. With the nginx.org package, nginx runs as `nginx`, so set `SMARTME_PROXY_GROUP=nginx`. More detail, including AppArmor and `systemd-analyze verify`, is in [INSTALL.md](../../INSTALL.md#prerequisites-by-distribution).

## 1. Get the code

Clone into the directory that will be the install root (`SMARTME_ROOT`). The root must be the checkout that contains its own `deploy/`, and it cannot sit under a directory the units mask (`/opt`, `/srv`, `/var/lib`, `/var/log`, `/var/spool`, `/boot`, `/usr/local/sbin`). A path under `/home` works because the units bind the root back in.

```bash
sudo install -d -m 0755 /home/smartme
sudo git clone https://github.com/akamind/smartme.sh.git /home/smartme
cd /home/smartme
```

Any `umask` works for the clone. `npm ci` is only needed for development (ESLint and Prettier); the service, the scripts and the tests run without `node_modules`.

## 2. Create the worker user

The workers run as a dedicated system user whose home is under `/home` (not under `/var/lib`, which the units mask):

```bash
sudo useradd --system --create-home --home-dir /home/smartme-agent --shell "$(command -v nologin)" smartme-agent
sudo chmod 0700 /home/smartme-agent
```

For each worker you will enable, install the CLI for that user and log in interactively once (`claude`, then `/login`; `codex login --device-auth`). The installer checks the CLIs as this user before enabling the workers.

## 3. Fill in `deploy/smartme.env`

```bash
sudo install -m 0600 -o root -g root deploy/smartme.env.example deploy/smartme.env
sudo "$EDITOR" deploy/smartme.env
```

The file stays out of git, must be `root:root` `0600`, and accepts only known variables, one `NAME=value` per line. Replace every placeholder of the example. The ones you must set:

| Variable                                    | What it is                                                                                                                     |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `SMARTME_ROOT`                              | the install root from step 1                                                                                                   |
| `SMARTME_ORIGIN`                            | the canonical origin, `https://host[:port]`: lowercase, no `:443`, no trailing slash, path, query or credential                |
| `SMARTME_LISTEN`                            | what nginx listens on: a port or `address:port`; use an internal or VPN address                                                |
| `SMARTME_TLS_CERT`, `SMARTME_TLS_KEY`       | certificate and key paths                                                                                                      |
| `SMARTME_USER`, `SMARTME_GROUP`             | the service account and its own group (default `smartme`; created by the installer if missing; `root` is refused) |
| `SMARTME_PROXY_GROUP`                       | the nginx group: it alone reaches `run/` (`2750`, setgid) and the socket (`0660`); it must exist and differ from `SMARTME_GROUP` |
| `SMARTME_NODE`                              | the Node.js 24 executable used by every unit                                                                                   |
| `SMARTME_BACKUP_DIR`                        | the backup base, outside `SMARTME_ROOT`, not a bare system directory nor a home directory (for example `/var/backups/smartme`) |
| `SMARTME_AGENT_USER`, `SMARTME_AGENT_GROUP` | the worker user from step 2 and the nginx group                                                                                |
| `SMARTME_AGENT_HOME`                        | that user's home, under `/home`                                                                                                |

Optional ones have safe defaults: `SMARTME_LISTEN_HTTP` (the redirect listener), `SMARTME_SSL_CIPHERS`, `SMARTME_MCP_RATE` and `SMARTME_MCP_BURST` (per-address limit on `/mcp`, 100 requests per second with a burst of 400), `SMARTME_BACKUP_KEEP` (14 daily backups), `SMARTME_STARTUP_RETENTION_MS`, `SMARTME_LANG` (the installation language, `en` or `pt-BR`; absent means `pt-BR`, and `deploy/smartme.env.example` carries `en`; refusals, MCP, `/llms.txt`, the skills, the connector and the journal follow it, while the panel follows the browser or the language selector), `SMARTME_CLAUDE_BIN` and `SMARTME_CODEX_BIN`, `SMARTME_EXTRA_MASKS`, and the pair `SMARTME_NOTIFY_USER`/`SMARTME_NOTIFY_HOME` for the optional Codex app receiver. Each one is described in [INSTALL.md](../../INSTALL.md).

## 4. Run the installer

```bash
sudo bash /home/smartme/deploy/install.sh
```

The minimal install has no adapters. Workers are optional: `SMARTME_WORKERS` in `deploy/smartme.env` lists them (`claude`, `codex` or both, comma-separated; the default is none), and only then are `SMARTME_AGENT_USER`, `SMARTME_AGENT_GROUP` and `SMARTME_AGENT_HOME` required. The same variable in the installer environment, if set, wins with a warning. The Codex app receiver (`smartme-notify@`) is optional too, and runs as the user that runs the agent app, preferably not root. The service, the backup and the alert never run as root. In order, the installer:

1. Requires root and a `root:root` `0600` `deploy/smartme.env`, renders the units and the nginx configuration into a temporary directory and stops on any missing or invalid variable.
2. Refuses to replace an installed virtual host whose directives differ from the rendered one.
3. Runs the whole test suite in a transient systemd unit with a dynamic user, no terminal, private `/tmp` and loopback-only network, over a copy of the tracked files that never includes `smartme.env`, tokens or databases.
4. Generates the private mask drop-ins (`50-privado.conf`) for the sandbox. Up to here nothing on the host has changed.
5. Creates the backup base and, if the database exists and its schema is behind, writes a labeled backup and rehearses its restore before migrating.
6. Applies the migrations and, on a fresh install, creates the admin account and the initial agents.
7. Installs the virtual host (and checks it with `nginx -t`, restoring the previous one on failure), the units and the alert script, keeping a copy of every replaced file under the backup base.
8. Enables `smartme.service`, reloads nginx, enables `smartme-backup.timer`, checks the worker CLIs as the worker user and enables the chosen workers.

At the end it prints the origin, the nginx address, the backup directory and where the initial credentials are.

## 5. Verify

```bash
curl -fsS https://smartme.example/healthz                      # ok, version, schema_version, features
curl -fsS https://smartme.example/.well-known/smartme.json | head -c 400
systemctl status smartme.service smartme-agent@codex.service smartme-backup.timer
systemctl show smartme.service -p RestartPreventExitStatus     # 78
journalctl -u smartme.service -b -o cat | grep '"phase":"startup"'
journalctl -t smartme-alert -p crit
```

If `smartme.service` stays `failed` with status 78, the journal names the missing or invalid `SMARTME_ORIGIN`: fix `deploy/smartme.env`, run the installer again, then `systemctl reset-failed smartme.service && systemctl start smartme.service`.

## 6. First login

The installer leaves the panel URL, the user `admin` and a random password in `private/initial-access.txt` (`0600`, root only), and the initial worker tokens in `private/*.token`. The server stores only hashes. Sign in at your origin, then change the password from a protected file (this also revokes earlier sessions):

```bash
node scripts/reset-password.mjs < /path/to/private/new-password
```

Next: [Your first room](first-room.md).

## Upgrades, backups and rollback

```bash
cd /home/smartme && git pull
npm test                                        # or npm run check, with the dev dependencies
sudo systemctl start smartme-backup.service     # continue only if the restore rehearsal ends without error
sudo bash deploy/install.sh                     # when the update brings new units or templates
sudo systemctl restart smartme.service smartme-agent@codex.service
```

Restart only the workers you enabled. The store applies migrations when it opens the database and refuses a schema newer than the code before any write. Upgrading a 1.13 install: follow the "Migração da 1.13" steps in the 1.14.0 section of [CHANGELOG.md](../../CHANGELOG.md) before running the installer.

Backups go to `<SMARTME_BACKUP_DIR>/auto`, with 14 kept by default; labeled backups (`--label`) stay outside the rotation. `private/`, `deploy/smartme.env` and uploads still in staging are not backed up, and there is no off-host copy by default: keep credentials and configuration elsewhere. Restore, rollback and uninstall procedures are in [INSTALL.md](../../INSTALL.md).

## Local development instead

For a trial without TLS or systemd, see the quickstart in the [README](../../README.md#quickstart): `SMARTME_ORIGIN=http://127.0.0.1:8787`, `npm run bootstrap`, `npm start`. The connector only accepts `https://` origins, so testing it against a local server needs TLS in a proxy.
