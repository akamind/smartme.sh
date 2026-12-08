# Instalar o smartme.sh

[English](INSTALL.md)

Este guia descreve uma instalação em Linux com systemd e nginx, e o que o instalador (`deploy/install.sh`) faz. Marcadores: `https://SEU-SMARTME` é a origem HTTPS do serviço, `IP-INTERNO` é o endereço da rede interna/VPN, `/caminho/privado/...` é um arquivo de credencial fora do repositório.

Desde a 1.11.0 o código não traz nenhum valor de uma instalação: a origem pública vem de `SMARTME_ORIGIN` e tudo o que é do host (raiz, endereços, certificado, usuários, Node, backups, homes dos CLIs) vem de `deploy/smartme.env`, que renderiza as unidades systemd e o `nginx.conf` ([Configuração](#configuração-deploysmartmeenv)). O que ainda pressupõe uma família de distribuição está em [Pré-requisitos por distribuição](#pré-requisitos-por-distribuição).

## Pré-requisitos

- Linux com systemd (o sandbox das unidades foi escrito e validado no systemd 252) e nginx com TLS: o modelo usa `http2 on` (nginx 1.25.1 ou mais recente), `$realip_remote_addr` (módulo `realip`) e `limit_req` (módulo `limit_req`), presentes nos pacotes usuais.
- Node.js 24 ou superior, com o módulo nativo `node:sqlite`; o caminho vai em `SMARTME_NODE`.
- Certificado e chave TLS para `SEU-SMARTME` (`SMARTME_TLS_CERT`, `SMARTME_TLS_KEY`) e resolução de `SEU-SMARTME` para o endereço de `SMARTME_LISTEN` no DNS interno ou no arquivo `hosts` dos clientes. O instalador não cria DNS, túnel nem listener público.
- O grupo do nginx (`SMARTME_PROXY_GROUP`): `nginx` em RHEL/Fedora, `www-data` em Debian/Ubuntu. Só ele alcança `run/` e o socket Unix; o serviço e o worker têm grupos próprios (`SMARTME_GROUP`, `SMARTME_AGENT_GROUP`), que o instalador cria.
- Para os workers automáticos: um usuário dedicado (`SMARTME_AGENT_USER`, home em `SMARTME_AGENT_HOME`) com os CLIs do Claude Code e/ou do Codex instalados e autenticados. Sem workers, o painel, o MCP e o conector funcionam normalmente.
- `deploy/smartme.env` preenchido, `root:root` `0600`, com `SMARTME_ORIGIN` na forma canônica (`https://host[:porta]`, minúsculas, sem `:443` nem barra), um usuário de serviço que não seja `root` e uma base de backups própria (fora de `SMARTME_ROOT`; não um diretório nu do sistema, como `/var/backups` ou `/home`, nem a home de uma conta do `passwd`).
- Ferramentas que o instalador chama: `getent`, `useradd`, `install`, `runuser`, `setsid`, `tar`, `cmp`, `mktemp`, `systemctl`, `systemd-run` (a suíte roda numa unidade transitória), `systemd-tmpfiles` (para perguntar o `%h` ao systemd), `openssl` (confere `SMARTME_SSL_CIPHERS`), `nginx -t`; `systemd-path` (opcional, para o `PATH` dos serviços); `sendmail` só para os e-mails de alerta (sem ele, o aviso fica no journal). Um shell sem login (`nologin` em `/usr/sbin`, `/sbin` ou `/usr/bin`, ou `false`) para a conta do serviço.

## Pré-requisitos por distribuição

A instalação de referência roda numa distribuição da família RHEL (AlmaLinux 9, systemd 252). O que muda de uma família para a outra:

| Ponto | RHEL, AlmaLinux, Rocky, Fedora | Debian, Ubuntu e derivadas |
| --- | --- | --- |
| Grupo do proxy (`SMARTME_PROXY_GROUP`) | `nginx` | `www-data` com o nginx da distribuição; `nginx` com o pacote do nginx.org. Confira com `nginx -T 2>/dev/null \| grep -m1 '^user'` |
| Cifras do TLS 1.2 (`SMARTME_SSL_CIPHERS`) | padrão `PROFILE=SYSTEM`: as crypto-policies do sistema | defina a lista do `smartme.env.example` (perfil intermediate da Mozilla); sem as crypto-policies o render recusa o padrão antes de qualquer mudança |
| `http2 on` no `deploy/nginx.conf` | nginx 1.25.1+ do repositório oficial ou do AppStream recente | idem: Debian 13 e Ubuntu 25.04 trazem 1.26; em Debian 12 (1.22) e Ubuntu 24.04 (1.24), use o pacote do nginx.org |
| Node.js 24 (`SMARTME_NODE`) | NodeSource, módulo do AppStream quando houver 24, ou binário oficial | NodeSource (`setup_24.x`) ou binário oficial; os repositórios da distribuição ainda trazem versões anteriores |
| SELinux: contexto `httpd_var_run_t` em `SMARTME_ROOT/run` | aplicado pelo instalador (`semanage` de `policycoreutils-python-utils`, ou `chcon` sem ele) | sem SELinux por padrão: o instalador pula o passo quando não há `getenforce` |
| AppArmor | não usado | ver as notas abaixo |
| Shell da conta do serviço (`useradd`) | `/usr/sbin/nologin` (o instalador procura `nologin` e cai para `false`) | idem |
| `/etc/nginx/conf.d/smartme.conf` e `/etc/systemd/system` | padrão | `conf.d/*.conf` é incluído pelo `nginx.conf` padrão dos dois pacotes; o instalador exige escrita nos dois diretórios |
| Máscaras genéricas das unidades (`InaccessiblePaths=`) | caminhos de `/etc` da família RHEL (`/etc/pki/tls/private`, `/etc/sysconfig`...) | entradas com `-` são ignoradas quando o caminho não existe; o que for privado no seu host (por exemplo `/etc/ssl/private`) entra pelo `50-privado.conf` gerado na instalação |
| `PATH` dos serviços | `systemd-path search-binaries-default` | igual; sem o comando, `/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin` |

### Notas para Debian e Ubuntu

- **Pacotes.** `sudo apt install nginx git ca-certificates` (e `certbot` se o certificado vier do Let's Encrypt). `useradd`, `runuser`, `getent`, `tar`, `install` e `cmp` já vêm no sistema base (`passwd`, `util-linux`, `libc-bin`, `tar`, `coreutils`, `diffutils`). Para os alertas por e-mail, um `sendmail` (`msmtp-mta` ou `postfix`); sem ele o aviso fica só no journal.
- **Node.js 24.** Instale pelo NodeSource (`https://deb.nodesource.com`, `setup_24.x`; o binário fica em `/usr/bin/node`) ou pelo binário oficial fora das homes (as unidades escondem `/home` e a home do root). Confira o módulo nativo do SQLite antes de instalar: `node -e "require('node:sqlite')"`.
- **nginx com `http2 on`.** O modelo usa a diretiva `http2 on`, que exige nginx 1.25.1 ou mais recente. Debian 12 e Ubuntu 24.04 trazem versões anteriores: use o repositório do nginx.org (`https://nginx.org/en/linux_packages.html`), cujo pacote roda como `nginx`, e então `SMARTME_PROXY_GROUP=nginx`. Com o nginx da distribuição, o grupo é `www-data`.
- **Cifras.** Descomente no `smartme.env` a linha `SMARTME_SSL_CIPHERS` com a lista intermediate da Mozilla (TLS 1.2; o TLS 1.3 segue as suítes padrão do OpenSSL). `PROFILE=SYSTEM` é uma extensão do OpenSSL da família RHEL; como root, o render confere `/etc/crypto-policies/back-ends/openssl.config` e recusa o padrão sem ele, e passa a lista e cada nome dela por `openssl ciphers` (um nome com erro de digitação no meio da lista seria ignorado em silêncio pelo nginx), antes de qualquer mudança.
- **Grupo `www-data`.** Use-o em `SMARTME_PROXY_GROUP` (o `smartme.env.example` anota a alternativa): é o grupo que abre o socket Unix `SMARTME_ROOT/run/smartme.sock` (`0660`), em `run/` (`2750`, setgid).
- **Sem SELinux.** O instalador só aplica o contexto `httpd_var_run_t` quando `getenforce` existe e não responde `Disabled`; num Debian ou Ubuntu padrão o passo é pulado e nada mais muda.
- **AppArmor.** As unidades do smartme.sh não usam perfis de AppArmor: o isolamento é o do systemd, e os namespaces (`PrivateUsers=`, `ProtectHome=`) são criados pelo gerenciador, não pelos processos, então a restrição de user namespaces sem privilégio do Ubuntu 23.10+ não os afeta. O nginx da distribuição não vem com perfil em modo enforce. Se o seu host aplica um (`sudo aa-status | grep nginx`), ele precisa permitir ler o certificado e a chave de `SMARTME_TLS_CERT`/`SMARTME_TLS_KEY` e conectar ao socket: acrescente ao perfil local do nginx uma regra como `SMARTME_ROOT/run/smartme.sock rw,` (com o caminho real), recarregue com `apparmor_parser -r` e confira `journalctl -k | grep apparmor` depois do primeiro acesso.
- **systemd.** Debian 12 tem o mesmo systemd 252 da referência; versões mais novas (Ubuntu 24.04 traz 255) aceitam as mesmas diretivas. A suíte de testes roda `systemd-analyze verify` em unidades rendidas de um `smartme.env` sintético; para conferir as deste host antes de instalar, rode `sudo node deploy/render.mjs --output "$(mktemp -d)"` e `systemd-analyze verify` nos arquivos gerados (o instalador não faz isso por você).

A suíte de testes roda dentro do `install.sh`, antes de qualquer mudança, numa unidade transitória do systemd com usuário dinâmico e sem o terminal do instalador ([passo 4](#instalação-de-referência-deployinstallsh)).

## Obter o código

```bash
sudo install -d -m 0755 /home/smartme
sudo git clone https://github.com/akamind/smartme.sh.git /home/smartme
cd /home/smartme
```

O clone pode ser feito com qualquer `umask` (inclusive `027` ou `077`): a suíte do instalador lê os arquivos rastreados pelo git na cópia dela, e o instalador deixa `src/`, `public/`, `scripts/` e `server.mjs` legíveis para o serviço (passo 9). A raiz é livre (`SMARTME_ROOT`), com duas restrições que o `render.mjs` aplica: precisa ser a cópia que contém o próprio `deploy/`, e não pode ficar sob um diretório que as unidades mascaram (`/opt`, `/srv`, `/var/lib`, `/var/log`, `/var/spool`, `/boot`, `/usr/local/sbin`); `/home/...` funciona porque as unidades montam a raiz de volta por bind. `npm ci` só é necessário para desenvolvimento (ESLint e Prettier); o serviço, os scripts e os testes rodam sem `node_modules`.

## Configuração (`deploy/smartme.env`)

```bash
sudo install -m 0600 -o root -g root deploy/smartme.env.example deploy/smartme.env
sudo "$EDITOR" deploy/smartme.env
sudo node deploy/render.mjs --output "$(mktemp -d)" --allow-new-smartme-user   # só confere: "render: 7 arquivos em ..."
```

`--allow-new-smartme-user` tolera um `SMARTME_USER` que o instalador ainda vai criar; as demais contas e diretórios precisam existir (como root, o render confere o host).

`deploy/smartme.env` fica fora do git (`.gitignore`) e o instalador o exige como `root:root` `0600`. Formato: `NOME=valor` por linha, comentário só em linha própria, aspas opcionais; caminhos absolutos, sem espaço, `:` nem `%` e sem barra final. Só as variáveis abaixo são aceitas; uma desconhecida ou repetida é erro. O `smartme.env.example` traz marcadores (`https://SEU-SMARTME`, `IP-INTERNO:443`) que precisam ser trocados.

| Variável | Obrigatória | Padrão | Onde entra |
| --- | --- | --- | --- |
| `SMARTME_ROOT` | sim | — | `WorkingDirectory=`, `ExecStart=`, binds e máscaras de `data/`, `private/`, `worker-state/`; `SMARTME_SOCKET=<root>/run/smartme.sock`; `LoadCredential=`; `proxy_pass` do nginx; raiz que o `install.sh` confere |
| `SMARTME_ORIGIN` | sim | — | Forma canônica `https://host[:porta]`: minúsculas, sem `:443` explícito, sem barra final, caminho, consulta ou credencial (o render recusa outra forma, porque é o valor comparado byte a byte com o cabeçalho `Origin`). `Environment=SMARTME_ORIGIN=` em `smartme.service`, `smartme-agent@` e `smartme-backup`; `server_name` (só o host) e `return 308` do nginx; exportada pelo `install.sh` para o bootstrap e o backup |
| `SMARTME_LISTEN` | sim | — | `listen ... ssl` do nginx: porta ou endereço:porta (IPv4, `*` ou `[IPv6]`); o exemplo traz o marcador `IP-INTERNO:443`. Use um endereço interno/VPN para não expor o serviço |
| `SMARTME_LISTEN_HTTP` | não | endereço de `SMARTME_LISTEN` na porta 80 | `listen` do redirecionamento 308 |
| `SMARTME_TLS_CERT`, `SMARTME_TLS_KEY` | sim | — | `ssl_certificate` e `ssl_certificate_key` |
| `SMARTME_SSL_CIPHERS` | não | `PROFILE=SYSTEM` | `ssl_ciphers` do nginx (TLS 1.2): só letras, dígitos e `. _ + ! @ = : -`; como root, a lista e cada nome dela passam por `openssl ciphers`. O padrão usa as crypto-policies da família RHEL; em Debian/Ubuntu use a lista do `smartme.env.example` ([notas](#notas-para-debian-e-ubuntu)) |
| `SMARTME_MCP_RATE` | não | `100` | pedidos por segundo por endereço no `/mcp` (`limit_req_zone` do nginx), de 1 a 10000, só dígitos; acima da taxa e da rajada, 429 `rate_limited` ([nginx](#nginx)) |
| `SMARTME_MCP_BURST` | não | `400` | rajada aceita de uma vez acima da taxa (`limit_req … burst= nodelay`), de 1 a 100000, só dígitos |
| `SMARTME_USER`, `SMARTME_GROUP` | sim | — | `User=`/`Group=` de `smartme.service`, exclusivos dele (padrão `smartme`/`smartme`); dono de `data/` (`0750`) e da base; criados pelo `install.sh` se faltarem (`root` é recusado); o gid entra na varredura de máscaras |
| `SMARTME_PROXY_GROUP` | sim | — | grupo do nginx; `run/` fica `SMARTME_USER:SMARTME_PROXY_GROUP` `2750` (setgid) e o socket `0660` herda o grupo; o worker entra nele só para alcançar o socket; tem de existir e ser diferente de `SMARTME_GROUP` |
| `SMARTME_NODE` | sim | — | `ExecStart=` de todas as unidades e o Node que o instalador usa; precisa ser executável |
| `SMARTME_BACKUP_DIR` | sim | — | base dos backups: `<base>/auto` recebe os diários e os rotulados (`Environment=SMARTME_BACKUP_DIR=<base>/auto` e `BindPaths=<base>` em `smartme-backup`, `Environment=` em `smartme-alert@`); `<base>/<UTC>-units` guarda as unidades substituídas. O render recusa uma base dentro de `SMARTME_ROOT`, os diretórios nus do sistema (`/var/backups`, `/home`, `/var`, `/etc`, `/usr`, `/tmp`, `/var/tmp`), a home de qualquer conta do `passwd` (a do root inclusive) e qualquer caminho sob `/var/lib`, `/opt`, `/srv` ou outra máscara do backup; use um subdiretório próprio (ex.: `/var/backups/smartme`) |
| `SMARTME_BACKUP_KEEP` | não | `14` | backups diários mantidos (`Environment=SMARTME_BACKUP_KEEP=`) |
| `SMARTME_STARTUP_RETENTION_MS` | não | `10000` | orçamento da poda inicial da retenção, de 0 a 3600000 ms (`Environment=` em `smartme.service`): nenhum lote começa depois dele, o serviço escuta em no máximo orçamento mais um lote e o resto corre depois, em lotes; com 0, escuta já |
| `SMARTME_LANG` | não | `pt-BR` | língua da instalação, `en` ou `pt-BR` (o render recusa outro valor; ausente, `pt-BR`, a língua das instalações anteriores à 1.18; o `deploy/smartme.env.example` traz `en`). `Environment=SMARTME_LANG=` em `smartme.service`, `smartme-agent@` e `smartme-backup`. Vale para as recusas, as instruções e ferramentas MCP, o `/llms.txt`, as skills, o conector (que a adota pelo campo `language` do manifesto) e os registros do journal; o painel segue a língua do navegador ou a escolhida no seletor |
| `SMARTME_AGENT_USER`, `SMARTME_AGENT_GROUP` | sim | — | `User=`/`Group=` de `smartme-agent@`; dono de `worker-state/`; usuário com que o instalador roda `check-worker-cli`. Precisam existir. `root` é aceito, com o sandbox paliativo |
| `SMARTME_AGENT_HOME` | sim | — | home do usuário do worker, sob `/home` (não sob `/var/lib`, que as unidades mascaram): binds `.%i` (rw), `.%i.json`, `.local/bin` e `.local/share/%i` (ro); pastas de CLI varridas pelas máscaras |
| `SMARTME_CLAUDE_BIN` | não | `<SMARTME_AGENT_HOME>/.local/bin/claude` | `Environment=` em `smartme-agent@` e no `check-worker-cli` do instalador; caminho absoluto ou nome resolvido no `PATH` dos serviços |
| `SMARTME_CODEX_BIN` | não | `codex` | idem |
| `SMARTME_EXTRA_MASKS` | não | — | caminhos deste host, separados por vírgula, que entram no `50-privado.conf` mesmo legíveis por "outros" (segredos de serviços que os modelos não conhecem); o render recusa um que esconderia `SMARTME_ROOT`, `SMARTME_BACKUP_DIR`, as homes ou os binários das unidades |
| `SMARTME_NOTIFY_USER` | não, em par | — | `User=` de `smartme-notify@` (receptor opcional do Codex app); precisa existir, porque o uid dela dá o diretório `/tmp/codex-daemon-<uid>` do App Server |
| `SMARTME_NOTIFY_HOME` | não, em par | — | home onde o conector do receptor está instalado: `<home>/.smartme/bin` (ro), `<home>/.smartme/clients` (rw) e `<home>/.config/smartme/receivers/<nome>.env` (`EnvironmentFile=`). As duas `SMARTME_NOTIFY_*` vêm juntas (uma sem a outra é erro); sem elas `smartme-notify@` não é rendida nem instalada, e uma unidade já instalada fica como está, com aviso no fim do instalador |

Derivadas: `SMARTME_HOST`, o host de `SMARTME_ORIGIN`, para o `server_name`, e `SMARTME_MCP_RATE_NGINX` (`<SMARTME_MCP_RATE>r/s`), para o `limit_req_zone`. `node deploy/render.mjs --export` imprime tudo resolvido; `--output DIR` grava as unidades (seis, ou cinco sem o receptor) e o `nginx.conf`; `--no-host-check` pula a conferência de usuários, grupos e diretórios (que roda por padrão como root). Além do formato, o render recusa uma unidade cujo bind, `WorkingDirectory=` ou executável cairia sob uma `InaccessiblePaths=` dela mesma ou num tmpfs sem bind que o traga de volta (inclusive o da home do root, `%h`).

## Variáveis de ambiente dos processos

Lidas por `process.env`. As unidades rendidas definem as que importam; fora delas, você define.

| Variável | Lida em | Uso |
| --- | --- | --- |
| `SMARTME_ORIGIN` | `server.mjs`, `scripts/agent-worker.mjs`, `scripts/mcp-stdio.mjs`, `scripts/bootstrap.mjs` (`src/config.mjs`); `scripts/backup.mjs` | **Obrigatória** nos quatro primeiros: ausente ou inválida (`http(s)://host[:porta]`), uma linha em `stderr` e saída 78 antes de abrir a base, criar o socket ou ler a credencial. Canonicalizada (`https://Smartme.Example:443/x/` → `https://smartme.example`); é o valor comparado com o cabeçalho `Origin` (403 se diferente), define `Secure` nos cookies, o cabeçalho `Link` de descoberta, as URLs do manifesto e a URL `/mcp` do worker e do adaptador STDIO. No backup só dá o `Host` do `GET /healthz` pelo socket (sem ela, `localhost`). |
| `SMARTME_LANG` | `server.mjs` (`src/config.mjs`, `languageFromEnv`); `src/i18n.mjs` nos demais pontos de entrada | Língua da instalação: `en` ou `pt-BR`; ausente ou vazia vale `pt-BR`. No servidor, valor inválido é uma linha em `stderr` e saída 78. As unidades rendidas a definem a partir do `smartme.env`. |
| `SMARTME_SOCKET` | `server.mjs`, `scripts/agent-worker.mjs`, `scripts/mcp-stdio.mjs`, `scripts/backup.mjs` | Caminho do socket Unix. Com ela, o servidor escuta no socket (`0660`) e confia no proxy Unix para `X-Real-IP`; sem ela, escuta em TCP. Padrão do backup: `run/smartme.sock`. |
| `SMARTME_HOST`, `SMARTME_PORT` | `server.mjs` | Endereço TCP quando não há `SMARTME_SOCKET` (`127.0.0.1`, `8787`). |
| `SMARTME_DATABASE` | `server.mjs`, `scripts/bootstrap.mjs`, `scripts/backup.mjs`, `scripts/reset-password.mjs`, `scripts/set-worker-token.mjs` | Arquivo SQLite (`data/smartme.sqlite`). |
| `SMARTME_FILES_DIRECTORY` | `server.mjs`, `scripts/backup.mjs` | Raiz dos arquivos de sala (`data/files`, com `blobs/` e `staging/`). |
| `SMARTME_DAILY_TURN_LIMIT` | `server.mjs` | Execuções de worker nas últimas 24 h (200). |
| `SMARTME_STARTUP_RETENTION_MS` | `server.mjs` | Orçamento da poda inicial antes do `listen` (10000 ms; de 0 a 3600000). Valor inválido: saída 78. A unidade rendida a define a partir do `smartme.env`. |
| `SMARTME_TOKEN_FILE` | `scripts/agent-worker.mjs`, `scripts/mcp-stdio.mjs` | Arquivo com a credencial. No worker vale depois de `CREDENTIALS_DIRECTORY` e antes de `private/PROVEDOR-01.token`; no adaptador STDIO, `--token-file` prevalece. |
| `CREDENTIALS_DIRECTORY` | `scripts/agent-worker.mjs` | Preenchida pelo systemd (`LoadCredential=token:...`). O worker lê `$CREDENTIALS_DIRECTORY/token` e apaga a variável antes de iniciar o CLI. |
| `SMARTME_PROVIDER` | `scripts/agent-worker.mjs` | `claude` ou `codex`; a unidade define `%i`. |
| `SMARTME_CLAUDE_BIN`, `SMARTME_CODEX_BIN` | `scripts/agent-worker.mjs`, `scripts/check-worker-cli.mjs` | Executáveis dos CLIs. Sem elas, `claude` e `codex` pelo `PATH` de quem executa; a unidade rendida define as duas a partir do `smartme.env`. |
| `SMARTME_BACKUP_DIR` | `scripts/backup.mjs`, `scripts/restore-check.mjs` | Destino dos backups (`/var/backups/smartme/auto`); a unidade define `<SMARTME_BACKUP_DIR do smartme.env>/auto`. |
| `SMARTME_BACKUP_KEEP` | `scripts/backup.mjs` | Backups automáticos mantidos (14; `--keep N` prevalece). |
| `SMARTME_WORKERS` | `deploy/install.sh` | Workers opcionais (`claude`, `codex` ou os dois, separados por vírgula). Desde a 1.14.1 fica no `smartme.env`, com padrão nenhum; no ambiente do instalador, se existir, prevalece, com aviso. |
| `SMARTME_AGENT_HOME`, `SMARTME_NOTIFY_HOME` | `deploy/sandbox-masks.mjs` | Alternativa a `--agent-home`/`--notify-home` (esta, opcional) quando o script é chamado à mão. |
| `SMARTME_PLAYWRIGHT_MODULE`, `SMARTME_CHROME_BIN` | `tests/browser-*.mjs` | Módulo Playwright (nome ou caminho, resolvido pelo Node; padrão `playwright`) e binário do Chrome para o QA de navegador opcional. |
| `UV_THREADPOOL_SIZE` | `deploy/smartme.service` | 8 threads: o scrypt do login divide o pool do libuv com o I/O de arquivos. |
| `SMARTME_ALERT_SENDMAIL`, `SMARTME_ALERT_MAIL_INTERVAL`, `SMARTME_ALERT_LABEL` | `deploy/smartme-alert.sh` | `sendmail` usado (`/usr/sbin/sendmail`), intervalo mínimo entre e-mails por unidade (21600 s) e rótulo de teste. |
| `SMARTME_STATE_FILE`, `SMARTME_THREAD_ID` | `deploy/smartme-notify@.service` | Identidade e conversa Codex do receptor opcional, lidas do `EnvironmentFile` da instância. |

`SMARTME_TEST_MODE`, `SMARTME_REAL_BACKEND`, `SMARTME_FIXTURE_*` e `SMARTME_*_TEST_STATUS` são usadas só pelos testes.

## Instalação de referência: `deploy/install.sh`

```bash
sudo bash /home/smartme/deploy/install.sh   # workers e receptores, se quiser, no smartme.env
```

O que ele faz, nessa ordem. Até o passo 5 nada muda no host (o passo 4 só usa um diretório temporário); os passos 6 e 7 só criam o diretório de backups e, se preciso, um backup; a primeira mudança na instalação é o passo 8:

1. Exige root e `deploy/smartme.env` como `root:root` `0600` (sem ele, aponta o `smartme.env.example` e para; com dono ou modo diferentes, também para). Renderiza as unidades e o `nginx.conf` num diretório temporário com o Node de `SMARTME_NODE` e exporta as variáveis validadas; variável ausente ou inválida aborta aqui.
2. Confere que `SMARTME_ROOT` é a cópia que contém o próprio `deploy/` e que `/etc/nginx/conf.d` e `/etc/systemd/system` são graváveis; recusa substituir um `smartme.conf` cujas diretivas difiram do rendido (comentários não contam; numa versão que muda o modelo, veja [Atualização do modelo](#nginx)); valida `SMARTME_WORKERS`.
3. Se existir o drop-in `/etc/systemd/system/smartme-agent@.service.d/10-usuario.conf` de versões anteriores: avisa quando ele repete `SMARTME_AGENT_USER`/`SMARTME_AGENT_GROUP` e para quando diverge (o drop-in venceria a unidade). Valida com `deploy/worker-owner.sh` que usuário e grupo do worker existem; esse é o dono de `worker-state/`.
4. Roda a suíte inteira isolada por `deploy/run-suite.sh`: uma unidade transitória (`systemd-run --wait --pipe`) com `DynamicUser=yes` (uid efêmero, de mais ninguém), sem o terminal do instalador (a entrada é a cópia, depois `/dev/null`; a saída passa por `deploy/clean-output.mjs`, que tira controles C0, CR, DEL, controles C1 e marcas bidi sem estragar acentos), `ProtectSystem=strict`, `ProtectHome=yes`, `/run` e `/var/lib` vazios (só `/run/systemd/userdb` volta, para o usuário dinâmico ter nome), `/tmp`, `/dev`, IPC e rede privados (só loopback; sockets Unix, só os que a suíte cria), `SystemCallFilter=@system-service`, sem capabilities, `umask 077`, `MemoryMax=3G`, `TasksMax=1024` e no máximo 30 min. A cópia, extraída pelo próprio usuário dinâmico num diretório 0700 do `/tmp` privado da unidade, leva só os arquivos rastreados pelo git, qualquer que seja o modo deles (um clone feito com `umask 027` ou `077` funciona: na cópia o dono é o usuário dinâmico), e só os de uma lista de permissão de diretórios e extensões do projeto; nunca `smartme.env`, `.env*`, tokens, bases ou cópias, nem algo que esteja fora da instalação pelo caminho real. Fora de um checkout git, entra só o que "outros" já leem, e um arquivo 0600 faz a cópia parar antes. Um checkout que o git recusa (dono diferente) é lido com `safe.directory` só para essa listagem. Tudo o que a suíte criar morre com a unidade; um sinal (INT, TERM, HUP) ao instalador para a unidade na hora; um teste travado falha em vez de prender a instalação. Antes, resolve o shell sem login para a conta do serviço e, se `SMARTME_NOTIFY_USER`/`SMARTME_NOTIFY_HOME` estão no `smartme.env`, inclui o receptor.
5. Gera com `deploy/sandbox-masks.mjs` os drop-ins `50-privado.conf`: varre os sistemas de arquivos de disco e lista o caminho mais alto que o processo da unidade lê e "outros" não, para mascará-lo com `InaccessiblePaths=`. Workers e notify recebem a versão "dono root ou grupo de `SMARTME_GROUP`", com `/var/backups` mascarado inteiro; o backup, que tem `CAP_DAC_OVERRIDE`, recebe `--any-owner`, varre `/var/backups` e poupa `SMARTME_BACKUP_DIR`. `/home`, o `%h` das unidades (a home que o systemd dá ao root, perguntada a ele pelo `systemd-tmpfiles`, não a do `passwd`: se as duas diferem, a do `passwd` é varrida) e as homes `SMARTME_AGENT_HOME` e `SMARTME_NOTIFY_HOME` ficam fora da varredura (as unidades já as escondem), exceto as pastas de CLI que o worker monta. Os caminhos de `SMARTME_EXTRA_MASKS` entram nos dois drop-ins. Mais de 300 entradas ou um caminho com espaço, aspas ou `%` abortam para revisão. Rode o instalador de novo quando surgir segredo novo no host.
6. Exporta `SMARTME_ORIGIN` e `SMARTME_BACKUP_DIR=<base>/auto` para os scripts e cria `<base>` e `<base>/auto` (`0700`, root).
7. `scripts/backup.mjs --schema-status` compara o esquema da base com o do código. Se a base existe e está atrás, grava um backup rotulado `pre-schema-N` (fora da retenção) e o confere com `scripts/restore-check.mjs`; se um dos dois falhar, aborta sem migrar.
8. `scripts/bootstrap.mjs` abre o Store, que aplica as migrações, e cria as credenciais iniciais se ainda não houver administrador (com a URL de `SMARTME_ORIGIN` em `initial-access.txt`).
9. Cria, se faltarem, `SMARTME_GROUP` e `SMARTME_USER` (sistema, home `SMARTME_ROOT`, shell sem login resolvido no passo 4) e, com workers, `SMARTME_AGENT_GROUP` e `SMARTME_AGENT_USER` (home `SMARTME_AGENT_HOME` criada); `data/` como `SMARTME_USER:SMARTME_GROUP 0750` e `run/` como `SMARTME_USER:SMARTME_PROXY_GROUP 2750`, `worker-state/` `0700` com o dono do passo 3; deixa `src/`, `public/`, `scripts/` e `server.mjs` legíveis (0755/0644), porque com `umask 077` subdiretórios novos ficariam ilegíveis para o serviço.
10. Instala o `nginx.conf` rendido como `/etc/nginx/conf.d/smartme.conf` (guardando o anterior em `<SMARTME_BACKUP_DIR>/<UTC>-units/`) e roda `nginx -t` antes de qualquer unidade: recusado, o vhost anterior volta (ou o novo sai), nada é recarregado e o instalador para. Depois instala as unidades rendidas (`smartme-notify@` só com o par `SMARTME_NOTIFY_*`) e `/usr/local/sbin/smartme-alert`, guardando a versão anterior de cada arquivo substituído, os drop-ins do passo 5 (`50-privado.conf`, `0600`; o de `smartme-notify@` também quando a unidade ficou instalada sem o par) e, com SELinux ativo, o contexto `httpd_var_run_t` em `run/` (nenhuma política global muda).
11. `daemon-reload`, `enable --now smartme.service`, `reload nginx`, `enable --now smartme-backup.timer`.
12. `scripts/check-worker-cli.mjs`, executado como `SMARTME_AGENT_USER:SMARTME_AGENT_GROUP` numa sessão nova (`setsid -w`, entrada `/dev/null`, sem o terminal do instalador) com o `PATH` dos serviços e `SMARTME_CLAUDE_BIN`/`SMARTME_CODEX_BIN` da unidade, confere os CLIs dos workers escolhidos (só `--version`, `--help`, `exec --help` e `features list`, sem prompt); se compatíveis, `enable --now smartme-agent@PROVEDOR.service`. Por fim imprime a origem, o endereço do nginx, o diretório de backups e o `initial-access.txt`.

Unidades já em execução só usam o código novo depois de `systemctl restart smartme.service` (que reinicia também os workers, por `Requires=`); receptores `smartme-notify@` em execução, depois de `systemctl restart 'smartme-notify@*.service'`.

## nginx

`deploy/nginx.conf` é um modelo; o `render.mjs` substitui os marcadores e o instalador compara o resultado com o vhost instalado. Só o endereço de `SMARTME_LISTEN` escuta; HTTP redireciona com destino fixo (não reflete `Host`); corpo de 64 KiB em tudo, exceto na rota de bytes de upload (10 MiB, sem buffer); `X-Forwarded-For` é apagado e `X-Real-IP` vem do endereço real.

Desde a 1.13.1, quando o nginx não consegue conectar ao socket (serviço parado, reiniciando, na poda inicial ou socket órfão de um processo morto), ele responde 503 com `Retry-After: 5` e o mesmo corpo JSON da drenagem do servidor (`{"error":"…","code":"draining"}`), em todas as locations; o pedido não chegou ao smartme.sh. Conexão aceita e perdida no meio continua 502 (página do nginx), porque o pedido pode ter sido processado. Só o `/mcp` tem limite por endereço: `SMARTME_MCP_RATE` pedidos por segundo com rajada de `SMARTME_MCP_BURST` (padrões 100 e 400); acima disso, 429 com `Retry-After: 1` e `{"error":"…","code":"rate_limited","retry_after_ms":1000}`. SSE, painel, API e arquivos ficam fora do limite.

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

Observações: o smartme.sh envia `Cache-Control: no-store`, CSP, `X-Frame-Options`, `Referrer-Policy`, `X-Robots-Tag` e `Link` em toda resposta; o nginx só acrescenta HSTS, e nas próprias respostas (503 e 429) também `Retry-After`, `Cache-Control: no-store` e `X-Content-Type-Options`. O `limit_req_zone` fica fora dos `server`: o arquivo é incluído dentro do bloco `http` do `nginx.conf` principal (`include /etc/nginx/conf.d/*.conf;` nos pacotes usuais), o único nível em que o nginx aceita a zona; a zona se chama `smartme_mcp` e não pode repetir em outro arquivo. A chave do limite é `$realip_remote_addr`, o endereço da conexão (o mesmo do `X-Real-IP`), nunca um cabeçalho do visitante; todos os clientes de um mesmo host ou atrás do mesmo NAT dividem a cota, e os workers `smartme-agent@`, que falam com o socket, ficam fora dela. A recusa aparece no `smartme.error.log` (`limiting requests … zone "smartme_mcp"`) e como 429 no `smartme.access.log`. `proxy_read_timeout 75s` cobre o SSE, que o servidor mantém com ticks de um segundo. O modelo não altera `merge_slashes` (padrão `on` do nginx); o smartme.sh responde 400 a um alvo malformado como `//` por conta própria, então não dependa do proxy para isso. O servidor valida só `Origin`, nunca `Host`.

Atualização do modelo: o instalador carimba o vhost que instala com um comentário que leva o SHA-256 das diretivas dele. Na instalação seguinte, um `smartme.conf` cujas diretivas ainda batem com o carimbo é substituído pelo rendido novo, e o anterior fica em `<SMARTME_BACKUP_DIR>/<UTC>-units/`. Um `smartme.conf` mudado à mão, ou instalado antes da 1.19.1 (sem o carimbo), é recusado e nada muda. Compare-o com o rendido e, para substituir mesmo assim, rode o instalador com `--replace-vhost`, que mostra a diferença e guarda o anterior:

```bash
r=$(mktemp -d) && sudo node deploy/render.mjs --output "$r"
diff /etc/nginx/conf.d/smartme.conf "$r/nginx.conf"
sudo bash deploy/install.sh --replace-vhost
```

Com o vhost substituído, o instalador segue e recarrega o nginx no passo 11. Se o `nginx -t` recusar, o anterior volta e nada foi recarregado.

## Unidades systemd

Modelos em `deploy/`, rendidos do `smartme.env`. A primeira linha de cada arquivo instalado diz que ele é gerado: altere o `smartme.env` e rode o instalador de novo, em vez de editar `/etc/systemd/system`.

| Unidade | Papel | Conta | Pontos principais |
| --- | --- | --- | --- |
| `smartme.service` | Painel, MCP, SSE | `SMARTME_USER:SMARTME_GROUP` | `SMARTME_ORIGIN`, `SMARTME_SOCKET`, `UV_THREADPOOL_SIZE=8`; `ProtectSystem=strict`, `ProtectHome=tmpfs` com `TemporaryFileSystem=/home:ro %h:ro /run:ro` (`%h` é a home que o gerenciador do sistema dá ao root, fixa no systemd e independente do `passwd` e do `User=`), só `data/` e `run/` graváveis, `private/` e `worker-state/` inacessíveis; sem rede (`PrivateNetwork`, só `AF_UNIX`); `RestartPreventExitStatus=78` (configuração inválida fica em `failed`, com alerta); `SMARTME_STARTUP_RETENTION_MS`; `TimeoutStopSec=30` (no SIGTERM o serviço deixa de aceitar conexões, responde 503 `draining` a pedido numa conexão já aberta, dá 3 s aos pedidos em curso e espera a retenção parar entre lotes); `OnFailure=smartme-alert@`; 30 partidas em 10 min. |
| `smartme-agent@.service` | Worker opcional `%i` (`claude` ou `codex`); só existe com `SMARTME_WORKERS` | `SMARTME_AGENT_USER:SMARTME_AGENT_GROUP` | `Requires=smartme.service`; `SMARTME_ORIGIN`, `SMARTME_SOCKET`, `SMARTME_CLAUDE_BIN`, `SMARTME_CODEX_BIN`; `LoadCredential=token:private/%i-01.token`; `RestartPreventExitStatus=78`; monta só as pastas do CLI do provedor em `SMARTME_AGENT_HOME`; máscaras genéricas e `50-privado.conf`; internet liberada, loopback e faixas privadas negadas (`IPAddressDeny`); `RestartSec=10` e 400 partidas em 90 min: o worker sai 1 enquanto o `smartme.service` não escuta, e esse limite só estoura depois de ~69 min seguidos de queda, acima da partida mais longa que o orçamento admite. |
| `smartme-backup.service` + `.timer` | Backup e ensaio de restauração | `SMARTME_USER:SMARTME_GROUP`, sem capabilities, `PrivateUsers=true` | Diário às 03:30 (`Persistent=true`); `SMARTME_ORIGIN`, `SMARTME_BACKUP_DIR=<base>/auto`, `SMARTME_BACKUP_KEEP`; `BindPaths=<base>/auto` (de `SMARTME_USER`, 0700; a base é de root, 0710 com `SMARTME_GROUP`, e os subdiretórios do instalador são de root); `ExecStartPost=restore-check.mjs`; sem rede, `AF_UNIX` só para `GET /healthz` no socket; `Nice=10`, I/O `idle`. |
| `smartme-alert@.service` | Alerta de falha de `%i` | usuário dinâmico (`DynamicUser=yes`) sem capabilities, com os grupos de `SMARTME_ALERT_GROUPS` (o que o `sendmail` do host exige, como `msmtp`) | Chamada por `OnFailure=` das três acima; grava no journal com prioridade `crit` e manda e-mail a `root` pelo `sendmail` do host, no máximo um por unidade a cada 6 h; `StateDirectory=smartme-alert`; recebe `SMARTME_BACKUP_DIR` só para o texto do aviso. |
| `smartme-notify@.service` | Receptor opcional `watch-codex` para uma conversa do Codex app; só existe com `SMARTME_NOTIFY_USER` e `SMARTME_NOTIFY_HOME` | `SMARTME_NOTIFY_USER`: o usuário que roda o app do agente (o socket do App Server do Codex é 0600 do dono); recomendado não ser root | `EnvironmentFile=<SMARTME_NOTIFY_HOME>/.config/smartme/receivers/%i.env` com `SMARTME_STATE_FILE`/`SMARTME_THREAD_ID`; conector em `<SMARTME_NOTIFY_HOME>/.smartme/bin`; `PrivateTmp` com bind só de `/tmp/codex-daemon-<uid de SMARTME_NOTIFY_USER>`, criado como esse usuário se faltar; espera o App Server; sai 78 com credencial recusada. |

`MemoryDenyWriteExecute` fica desligado de propósito (Node e os CLIs usam JIT). Com `Restart=`, uma unidade só entra em `failed` (e alerta) ao estourar o limite de partidas ou ao sair com código de `RestartPreventExitStatus`; recupere com `systemctl reset-failed UNIDADE && systemctl start UNIDADE`. As listas `InaccessiblePaths=` dos modelos são genéricas (`/var/lib`, `/var/log`, `/var/cache/nginx`, `/var/cache/httpd`, segredos usuais de `/etc`); o que é do seu host entra pelo `50-privado.conf` gerado, instalado como `0600`.

## Bootstrap e credencial inicial

`scripts/bootstrap.mjs` (ou `npm run bootstrap`) exige `SMARTME_ORIGIN` (o instalador a exporta; à mão, `SMARTME_ORIGIN=https://SEU-SMARTME node scripts/bootstrap.mjs`) e é idempotente: se já houver administrador, não altera nada. Na primeira vez cria o usuário `admin` com senha aleatória e os agentes `claude-01` e `codex-01` com tokens próprios, grava `private/initial-access.txt` (URL de `SMARTME_ORIGIN`, usuário e senha) e `private/claude-01.token` e `private/codex-01.token`, todos `0600` em `private/` `0700`. O servidor guarda só os hashes; nada é impresso nos logs nem servido pelo painel.

Trocar a senha do administrador (revoga as sessões anteriores) e atualizar o token de um worker inicial, lendo de arquivos protegidos (nenhum dos dois precisa de `SMARTME_ORIGIN`):

```bash
node scripts/reset-password.mjs < /caminho/privado/nova-senha
node scripts/set-worker-token.mjs codex < /caminho/privado/novo-token && sudo systemctl restart smartme-agent@codex
```

O `server.mjs` recusa iniciar sem administrador cadastrado.

## Workers e usuário dedicado

`smartme-agent@` roda como `SMARTME_AGENT_USER:SMARTME_AGENT_GROUP` e monta só as pastas do CLI de `SMARTME_AGENT_HOME`. Com `root`, o sandbox é paliativo: sem capabilities e com `PrivateUsers=true`, o processo ainda é o uid 0 do host para arquivos e sockets, e tudo o que não está mascarado continua acessível. A instalação de referência usa um usuário dedicado:

1. Crie um usuário de sistema com home sob `/home` (não sob `/var/lib`, que as unidades mascaram inteiro): `useradd --system --create-home --home-dir /home/smartme-agent --shell "$(command -v nologin)" smartme-agent && chmod 0700 /home/smartme-agent`.
2. Instale os CLIs para esse usuário e faça o login interativo de cada um (`claude` → `/login`; `codex login --device-auth`).
3. No `smartme.env`: `SMARTME_AGENT_USER=smartme-agent`, `SMARTME_AGENT_GROUP=<grupo do nginx>`, `SMARTME_AGENT_HOME=/home/smartme-agent` e, se o binário não estiver em `<home>/.local/bin/claude` ou no `PATH` dos serviços, `SMARTME_CLAUDE_BIN`/`SMARTME_CODEX_BIN`.
4. Rode o instalador: ele valida usuário e grupo antes de qualquer mudança, aplica o dono a `worker-state/`, rende a unidade com `User=`, `Group=`, `SMARTME_CLAUDE_BIN` e os binds dessa home, e confere os CLIs como esse usuário (`runuser -u smartme-agent -g GRUPO -- env PATH=... SMARTME_CLAUDE_BIN=... node scripts/check-worker-cli.mjs`, que também serve à mão).
5. `systemctl restart smartme-agent@codex.service` e acompanhe o primeiro turno em `journalctl -u smartme-agent@codex -f`.

Quem usava o drop-in `10-usuario.conf` de versões anteriores passa os valores ao `smartme.env` e remove o drop-in **depois** da instalação (`rm` + `systemctl daemon-reload`); o instalador avisa enquanto ele existir e para se os valores divergirem. `LoadCredential=` entrega o token ao usuário do serviço. O worker chama o Claude com `--print`, `--restricted`, `--tools ''`, `--strict-mcp-config`, hooks e plugins desativados e `--no-session-persistence`, e o Codex com `exec --ephemeral --sandbox read-only` e `--disable` de shell, apps, plugins, multiagente, computador, navegador e imagens (`src/runner.mjs`). `scripts/check-worker-cli.mjs` confere na ajuda dos CLIs instalados que essas opções ainda existem.

## Backup diário e restore-check

`smartme-backup.timer` chama `scripts/backup.mjs` e depois `scripts/restore-check.mjs`. Cada backup é um diretório `<SMARTME_BACKUP_DIR>/auto/AAAAMMDDTHHMMSSZ/` (0700/0600) com `smartme.sqlite` em modo DELETE, `files/blobs/*`, `manifest.json` (versão do código, versão e esquema do serviço em execução lidos de `/healthz`, `user_version`, contagens, tamanhos e SHA-256) e `SHA256SUMS`. O ensaio copia o backup para um diretório temporário e exige hashes, `integrity_check`, chaves estrangeiras, o mesmo `user_version`, as mesmas contagens e blobs íntegros. Falha em qualquer etapa aciona `smartme-alert@`.

Chamados à mão, os scripts usam `SMARTME_BACKUP_DIR` do ambiente como destino direto ou, sem ela, `/var/backups/smartme/auto`; para apontar ao mesmo diretório da unidade, exporte `<base>/auto`:

```bash
sudo systemctl start smartme-backup.service                       # backup + ensaio agora
export SMARTME_BACKUP_DIR=/caminho/privado/backups/auto           # a base do smartme.env, mais /auto
sudo -E node scripts/backup.mjs --label antes-da-troca         # rotulado, fora da retenção
sudo -E node scripts/restore-check.mjs [DIRETÓRIO]             # sem argumento: o mais recente
sudo node scripts/backup.mjs --schema-status                   # "<esquema da base|none> <esquema do código>"
```

Restaurar, com o ensaio do backup escolhido aprovado (`smartme` e `smartme` são `SMARTME_USER` e `SMARTME_GROUP`; `/home/smartme` é `SMARTME_ROOT`):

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

`private/`, `deploy/smartme.env` e os uploads em preparo não entram no backup; guarde credenciais e configuração separadamente. Não há cópia fora do host: isso é decisão do operador.

## Atualizar e reverter

```bash
cd /home/smartme && git pull
npm run check                                   # ou só npm test, sem node_modules
sudo systemctl start smartme-backup.service        # só prossiga se o ensaio terminar sem erro
sudo bash deploy/install.sh                     # quando a atualização traz unidades ou modelos novos
sudo systemctl restart smartme.service smartme-agent@codex.service
```

Reinicie só os workers habilitados (`systemctl restart` inicia uma unidade mesmo desabilitada). O instalador não reinicia unidades em execução. O esquema atual é 12; o Store aplica a escada de migrações ao abrir a base, com passos idempotentes a cada abertura, e recusa um esquema mais novo que o código antes de qualquer escrita.

### Atualizando a partir da 1.37 (startme.sh)

A 1.39 não lê mais os nomes da 1.37 (`STARTME_*`, `deploy/startme.env`, `/.well-known/startme.json`, o cookie de
sessão antigo, `~/.startme`). Uma instalação na 1.37 atualiza primeiro para a 1.38 (que troca o nome do projeto para
smartme.sh, aceita os dois nomes e migra unidades, vhost e alerta: rode `sudo bash deploy/install.sh` sem reiniciar o
serviço antes) e depois para a 1.39. Antes da 1.39, converta o arquivo (`sed 's/^STARTME_/SMARTME_/' deploy/startme.env >
deploy/smartme.env`, root, 0600) e, com o serviço parado, renomeie `data/startme.sqlite` e os `-wal`/`-shm` para
`smartme.sqlite`: uma base ainda chamada `data/startme.sqlite` faz o serviço sair com 78 até ser renomeada. Os backups
feitos antes da 1.38 continuam restauráveis. Receptores, workers, agentes e volta: `CHANGELOG.md`, seções 1.38.0 e 1.39.0.

### Atualizando a partir da 1.13 (Dots)

A 1.15 não lê mais os nomes da 1.13 (`DOTS_*`, `deploy/dots.env`, `/.well-known/dots.json`, `~/.dots`). Quem está na
1.13 atualiza primeiro para a 1.14 (que aceita os dois nomes e migra unidades, vhost e alerta) e depois para a 1.15.
Uma base que ainda se chame `data/dots.sqlite` faz o serviço sair com 78 até ser renomeada (com o serviço parado) para
`data/startme.sqlite`; backups feitos antes da 1.14 continuam restauráveis.

### Atualizando a partir da 1.12

- **Receptor `startme-notify@`.** Até a 1.12, `STARTME_NOTIFY_USER` tinha o padrão `root` e o `startme.env` trazia só `STARTME_NOTIFY_HOME`. Agora as duas vêm em par e não há padrão: um `startme.env` da 1.12 é recusado pelo render, antes de qualquer mudança, com a mensagem que diz a linha a acrescentar. Para manter o receptor como estava, acrescente `STARTME_NOTIFY_USER=root`; para não instalá-lo, remova `STARTME_NOTIFY_HOME` (uma unidade já instalada fica, com aviso no fim do instalador).
- **Máscaras dos modelos.** As unidades passaram a trazer só máscaras comuns a qualquer distribuição; as de serviços que só alguns hosts têm (bancos, VPN, MTA, gerenciadores de processo) saíram. O que é privado nesses caminhos continua mascarado pela varredura; um arquivo de segredo legível por "outros" precisa ir para `STARTME_EXTRA_MASKS` (ex.: `STARTME_EXTRA_MASKS=/etc/servico/segredo.conf,/etc/outro-servico`). Para manter exatamente as máscaras de antes, compare o `InaccessiblePaths=` das unidades instaladas com o das rendidas e liste ali o que existir no host e faltar.
- **Cifras.** Como root, o render confere `STARTME_SSL_CIPHERS` com `openssl ciphers`; o padrão `PROFILE=SYSTEM` não muda o `nginx.conf` rendido.
- **Texto das unidades.** As unidades rendidas mudam de texto (`%h` no `TemporaryFileSystem=`, comentários, o diretório do App Server do Codex pelo uid do receptor), com o mesmo efeito; o instalador guarda as anteriores em `<STARTME_BACKUP_DIR>/<UTC>-units/` e as substitui. Mudam de efeito só `TimeoutStopSec=30` no `startme.service` (era 10) e o limite de partidas do `startme-agent@` (400 em 90 min, era 60 em 30 min).
- **Esquema 11.** A 1.13.0 leva a base de 10 a 11, só com acréscimos (diário de entregas, desfechos, histórico de execução, presença, versões e retirada de arquivos). O instalador grava o backup `pre-schema-11` com ensaio antes de migrar. A 1.12.0 recusa abrir a base 11: para voltar, restaure esse backup ou siga o retrocesso do `CHANGELOG.md` (seção 1.13.0, "Migração e retrocesso").
- **Orçamento da partida.** `STARTME_STARTUP_RETENTION_MS` é opcional (padrão 10000); descomente a linha do `startme.env.example` para mudar o orçamento da poda inicial.
- **Clientes.** O conector muda (SHA-256 novo no manifesto); os receptores passam ao diário de entregas sozinhos, e os conectores 1.10 a 1.12 continuam funcionando no protocolo 2.

Atualizando de uma versão anterior à 1.11.0: crie o `deploy/smartme.env` antes do instalador (sem ele nada é feito). Se você mantinha o diretório de backups antigo, informe-o em `SMARTME_BACKUP_DIR` (a base, sem `/auto`); senão os backups novos vão para `/var/backups/smartme/auto`. Entradas MCP que apontam para `scripts/mcp-stdio.mjs` precisam de `SMARTME_ORIGIN` no ambiente ([CONNECT.md](CONNECT.pt-BR.md)). Os clientes baixam o novo `/client.mjs`; lançadores e entradas sob demanda gravados sem `--url` precisam ser refeitos ([CONNECT.md](CONNECT.pt-BR.md#12-migração-para-o-conector-1110)).

Reverter código que não mudou o esquema: reimplante o código anterior, copie de volta as unidades e o vhost guardados em `<SMARTME_BACKUP_DIR>/<UTC>-units/` (cada arquivo com o caminho achatado, `_etc_systemd_system_smartme.service` → `/etc/systemd/system/smartme.service`), `systemctl daemon-reload`, `nginx -t && systemctl reload nginx` e reinicie. Reverter uma migração: restaure o backup `pre-schema-N` feito pelo instalador, ou, quando a migração for puramente aditiva, ajuste `PRAGMA user_version` com o serviço parado como descreve o `CHANGELOG.md` da versão.

Desinstalar: pare e desative `smartme-agent@*`, `smartme`, `smartme-backup.timer` e `smartme-notify@*` (o mesmo vale para tirar só o receptor: desative as instâncias e remova `/etc/systemd/system/smartme-notify@.service` e o diretório `.d` dela; o instalador nunca o remove); remova `/etc/nginx/conf.d/smartme.conf`, as unidades e os drop-ins de `/etc/systemd/system/smartme*` e recarregue o nginx. Preserve `SMARTME_ROOT` se quiser manter o histórico.

## Verificação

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

A linha de retenção com `phase: "startup"` (ou `Retenção adiada.`, quando o orçamento vence) sai antes de `smartme.sh escutando no socket …`; esses textos seguem a língua da instalação (com `SMARTME_LANG=en`, `Retention deferred.` e `smartme.sh listening on socket …`), e a poda adiada termina depois com `phase: "startup-deferred"`; enquanto a poda inicial dura, o nginx responde 503 `draining` com `Retry-After: 5`. De hora em hora sai a linha `delivery_ledger` do diário de entregas, como `warn` quando há entrega incerta de consumidor ativo há mais de 24 h, consumidor ativo no teto ou vínculo (participante e conexão) acima de 5000 entregas, 5000 tentativas ou 50000 itens de tentativa criados na última hora; `top_bonds_last_hour` traz até 5 vínculos, só com os ids. Erros internos aparecem em `journalctl -u smartme` como JSON `"level":"error"` com método e caminho, sem query, cabeçalhos, corpo ou tokens. Se `smartme.service` ficar em `failed` com status 78, o journal traz a linha de `SMARTME_ORIGIN` ausente ou inválida (ou a de `SMARTME_LANG` inválida): corrija o `smartme.env`, rode o instalador e `systemctl reset-failed smartme.service && systemctl start smartme.service`.

## Instalação mínima para desenvolvimento

```bash
npm ci && npm run check
export SMARTME_ORIGIN=http://127.0.0.1:8787
npm run bootstrap
npm start
```

`SMARTME_ORIGIN` é obrigatória para o `bootstrap`, o servidor, o worker e o adaptador STDIO (saída 78 sem ela); os testes não precisam dela. Sem `SMARTME_SOCKET` o servidor escuta em `127.0.0.1:8787`; com origem `http:` os cookies não levam `Secure`. O conector (`client.mjs`) recusa origens que não sejam `https://` sem caminho (`checkOrigin`, `connector/core.mjs`), então testá-lo contra um servidor local exige TLS no proxy.
