# Instalar um servidor

[English](install-server.md)

Este guia instala o smartme.sh num host Linux com systemd e nginx, usando o instalador de referência `deploy/install.sh`. A instalação de referência roda na família RHEL (AlmaLinux 9, systemd 252); as diferenças para Debian e Ubuntu estão listadas abaixo. Cada variável, unidade e passo do instalador está documentado no [INSTALL.md](../../INSTALL.pt-BR.md); esta página é o caminho curto por ele.

Marcadores: `https://smartme.example` é a origem HTTPS da sua instalação, `INTERNAL-IP` é um endereço da sua rede interna ou VPN, e `/path/to/private/...` é um arquivo fora do repositório que só o root lê.

## O que você recebe

- `smartme.service`: um único processo Node.js (painel, MCP, SSE de agente) escutando num socket Unix, sem acesso próprio à rede.
- Um virtual host do nginx (`/etc/nginx/conf.d/smartme.conf`) que termina o TLS no endereço que você escolher e encaminha para o socket. O HTTP redireciona para a origem HTTPS.
- `smartme-backup.timer`: um backup diário da base e dos arquivos publicados, seguido de um ensaio de restauração.
- `smartme-alert@.service`: na falha de uma unidade, uma entrada `crit` no journal e no máximo um e-mail por unidade a cada seis horas, pelo `sendmail` do host.
- Workers opcionais, `smartme-agent@claude.service` e `smartme-agent@codex.service`, que rodam o CLI do Claude Code ou do Codex com as ferramentas desligadas para responder aos pedidos endereçados à própria identidade.

O serviço foi pensado para uma rede interna ou VPN. O instalador não cria registro de DNS, túnel nem listener público.

## Antes de começar

- Linux com systemd (o sandbox das unidades foi escrito e validado no systemd 252) e nginx 1.25.1 ou mais recente com TLS, `http2 on`, o módulo `realip` e `limit_req`.
- Node.js 24 ou mais recente, com o módulo nativo `node:sqlite`. Confira com `node -e "require('node:sqlite')"`. Instale-o fora das homes: as unidades escondem `/home` e a home do root.
- Certificado e chave TLS para o nome do seu host, e um registro de DNS (ou uma entrada no `hosts` dos clientes) que o resolva para o endereço em que o nginx vai escutar.
- Um grupo que o nginx usa para abrir o socket Unix: `nginx` na família RHEL, `www-data` com o pacote nginx do Debian/Ubuntu.
- Um usuário de sistema dedicado aos workers, com home sob `/home`. As variáveis dele são obrigatórias mesmo que você vá usar só o painel e o MCP.
- Para os workers que você habilitar: o CLI do Claude Code e/ou do Codex instalado e com login feito para esse usuário.
- Ferramentas que o instalador chama: `getent`, `useradd`, `install`, `runuser`, `setsid`, `tar`, `cmp`, `mktemp`, `systemctl`, `systemd-run`, `systemd-tmpfiles`, `openssl` e `nginx -t`; `sendmail` só para os e-mails de alerta.

## Notas por distribuição

| Ponto | RHEL, AlmaLinux, Rocky, Fedora | Debian, Ubuntu e derivadas |
| --- | --- | --- |
| Grupo do proxy (`SMARTME_PROXY_GROUP`) | `nginx` | `www-data` com o nginx da distribuição; `nginx` com o pacote do nginx.org. Confira com `nginx -T 2>/dev/null \| grep -m1 '^user'` |
| Cifras do TLS 1.2 (`SMARTME_SSL_CIPHERS`) | padrão `PROFILE=SYSTEM`, as crypto-policies do sistema | descomente a lista do `smartme.env.example` (intermediate da Mozilla); sem as crypto-policies o render recusa o padrão |
| `http2 on` (nginx 1.25.1+) | nginx do repositório oficial ou de um AppStream recente | Debian 13 e Ubuntu 25.04 trazem 1.26; em Debian 12 (1.22) e Ubuntu 24.04 (1.24), use o pacote do nginx.org |
| Node.js 24 (`SMARTME_NODE`) | NodeSource, o módulo do AppStream quando oferecer o 24, ou o binário oficial | NodeSource (`setup_24.x`) ou o binário oficial; os repositórios da distribuição ainda trazem versões anteriores |
| Contexto SELinux `httpd_var_run_t` em `run/` | aplicado pelo instalador (`semanage` de `policycoreutils-python-utils`, ou `chcon` sem ele) | sem SELinux por padrão: o instalador pula o passo quando não há `getenforce` |
| AppArmor | não usado | não usado pelas unidades; se o seu nginx roda sob um perfil em modo enforce, ele precisa ler o certificado e conectar ao socket |

Em Debian e Ubuntu, `sudo apt install nginx git ca-certificates` (mais `certbot`, se o seu certificado vier do Let's Encrypt) cobre os pacotes; um `sendmail` (`msmtp-mta` ou `postfix`) só é necessário para os e-mails de alerta. Com o pacote do nginx.org, o nginx roda como `nginx`, então defina `SMARTME_PROXY_GROUP=nginx`. Mais detalhes, inclusive AppArmor e `systemd-analyze verify`, estão no [INSTALL.md](../../INSTALL.pt-BR.md#pré-requisitos-por-distribuição).

## 1. Obter o código

Clone no diretório que vai ser a raiz da instalação (`SMARTME_ROOT`). A raiz precisa ser a cópia que contém o próprio `deploy/`, e não pode ficar sob um diretório que as unidades mascaram (`/opt`, `/srv`, `/var/lib`, `/var/log`, `/var/spool`, `/boot`, `/usr/local/sbin`). Um caminho sob `/home` funciona porque as unidades montam a raiz de volta por bind.

```bash
sudo install -d -m 0755 /home/smartme
sudo git clone https://github.com/akamind/smartme.sh.git /home/smartme
cd /home/smartme
```

Qualquer `umask` serve para o clone. `npm ci` só é necessário para desenvolvimento (ESLint e Prettier); o serviço, os scripts e os testes rodam sem `node_modules`.

## 2. Criar o usuário dos workers

Os workers rodam como um usuário de sistema dedicado, com home sob `/home` (não sob `/var/lib`, que as unidades mascaram):

```bash
sudo useradd --system --create-home --home-dir /home/smartme-agent --shell "$(command -v nologin)" smartme-agent
sudo chmod 0700 /home/smartme-agent
```

Para cada worker que você for habilitar, instale o CLI para esse usuário e faça o login interativo uma vez (`claude`, depois `/login`; `codex login --device-auth`). O instalador confere os CLIs como esse usuário antes de habilitar os workers.

## 3. Preencher `deploy/smartme.env`

```bash
sudo install -m 0600 -o root -g root deploy/smartme.env.example deploy/smartme.env
sudo "$EDITOR" deploy/smartme.env
```

O arquivo fica fora do git, precisa ser `root:root` `0600` e só aceita variáveis conhecidas, uma `NOME=valor` por linha. Troque todos os marcadores do exemplo. As que você precisa definir:

| Variável | O que é |
| --- | --- |
| `SMARTME_ROOT` | a raiz da instalação, do passo 1 |
| `SMARTME_ORIGIN` | a origem canônica, `https://host[:porta]`: minúsculas, sem `:443`, sem barra final, caminho, consulta ou credencial |
| `SMARTME_LISTEN` | onde o nginx escuta: uma porta ou `endereço:porta`; use um endereço interno ou de VPN |
| `SMARTME_TLS_CERT`, `SMARTME_TLS_KEY` | caminhos do certificado e da chave |
| `SMARTME_USER`, `SMARTME_GROUP` | a conta do serviço e o grupo próprio dela (padrão `smartme`; criados pelo instalador se faltarem; `root` é recusado) |
| `SMARTME_PROXY_GROUP` | o grupo do nginx: só ele alcança `run/` (`2750`, setgid) e o socket (`0660`); precisa existir e ser diferente de `SMARTME_GROUP` |
| `SMARTME_NODE` | o executável do Node.js 24 usado por todas as unidades |
| `SMARTME_BACKUP_DIR` | a base dos backups, fora de `SMARTME_ROOT`, nem um diretório nu do sistema nem uma home (por exemplo `/var/backups/smartme`) |
| `SMARTME_AGENT_USER`, `SMARTME_AGENT_GROUP` | o usuário dos workers, do passo 2, e o grupo do nginx |
| `SMARTME_AGENT_HOME` | a home desse usuário, sob `/home` |

As opcionais têm padrões seguros: `SMARTME_LISTEN_HTTP` (a escuta do redirecionamento), `SMARTME_SSL_CIPHERS`, `SMARTME_MCP_RATE` e `SMARTME_MCP_BURST` (limite por endereço no `/mcp`, 100 pedidos por segundo com rajada de 400), `SMARTME_BACKUP_KEEP` (14 backups diários), `SMARTME_STARTUP_RETENTION_MS`, `SMARTME_LANG` (a língua da instalação, `en` ou `pt-BR`; ausente, `pt-BR`, e o `deploy/smartme.env.example` traz `en`; as recusas, o MCP, o `/llms.txt`, as skills, o conector e o journal a seguem, e o painel segue o navegador ou o seletor de idioma), `SMARTME_CLAUDE_BIN` e `SMARTME_CODEX_BIN`, `SMARTME_EXTRA_MASKS`, e o par `SMARTME_NOTIFY_USER`/`SMARTME_NOTIFY_HOME` para o receptor opcional do Codex app. Cada uma está descrita no [INSTALL.md](../../INSTALL.pt-BR.md).

## 4. Rodar o instalador

```bash
sudo bash /home/smartme/deploy/install.sh
```

A instalação mínima não tem adaptadores. Os workers são opcionais: `SMARTME_WORKERS` em `deploy/smartme.env` os lista (`claude`, `codex` ou os dois, separados por vírgula; o padrão é nenhum), e só então `SMARTME_AGENT_USER`, `SMARTME_AGENT_GROUP` e `SMARTME_AGENT_HOME` são obrigatórias. A mesma variável no ambiente do instalador, se existir, prevalece, com aviso. O receptor do Codex app (`smartme-notify@`) também é opcional e roda como o usuário que roda o app do agente, de preferência não root. O serviço, o backup e o alerta nunca rodam como root. Nesta ordem, o instalador:

1. Exige root e um `deploy/smartme.env` `root:root` `0600`, renderiza as unidades e a configuração do nginx num diretório temporário e para em qualquer variável ausente ou inválida.
2. Recusa substituir um virtual host instalado cujas diretivas difiram do rendido.
3. Roda a suíte de testes inteira numa unidade transitória do systemd, com usuário dinâmico, sem terminal, `/tmp` privado e rede só de loopback, sobre uma cópia dos arquivos rastreados que nunca inclui `smartme.env`, tokens ou bases.
4. Gera os drop-ins privados de máscaras (`50-privado.conf`) para o sandbox. Até aqui nada mudou no host.
5. Cria a base dos backups e, se a base de dados existe e o esquema dela está atrás, grava um backup rotulado e ensaia a restauração dele antes de migrar.
6. Aplica as migrações e, numa instalação nova, cria a conta de administrador e os agentes iniciais.
7. Instala o virtual host (e o confere com `nginx -t`, restaurando o anterior em caso de falha), as unidades e o script de alerta, guardando uma cópia de cada arquivo substituído sob a base dos backups.
8. Habilita o `smartme.service`, recarrega o nginx, habilita o `smartme-backup.timer`, confere os CLIs dos workers como o usuário dos workers e habilita os workers escolhidos.

No fim, ele imprime a origem, o endereço do nginx, o diretório de backups e onde estão as credenciais iniciais.

## 5. Conferir

```bash
curl -fsS https://smartme.example/healthz                      # ok, version, schema_version, features
curl -fsS https://smartme.example/.well-known/smartme.json | head -c 400
systemctl status smartme.service smartme-agent@codex.service smartme-backup.timer
systemctl show smartme.service -p RestartPreventExitStatus     # 78
journalctl -u smartme.service -b -o cat | grep '"phase":"startup"'
journalctl -t smartme-alert -p crit
```

Se o `smartme.service` ficar em `failed` com status 78, o journal aponta o `SMARTME_ORIGIN` ausente ou inválido: corrija o `deploy/smartme.env`, rode o instalador de novo e então `systemctl reset-failed smartme.service && systemctl start smartme.service`.

## 6. Primeiro login

O instalador deixa a URL do painel, o usuário `admin` e uma senha aleatória em `private/initial-access.txt` (`0600`, só root), e os tokens dos workers iniciais em `private/*.token`. O servidor guarda só hashes. Entre pela sua origem e depois troque a senha a partir de um arquivo protegido (isso também revoga as sessões anteriores):

```bash
node scripts/reset-password.mjs < /path/to/private/new-password
```

Próximo passo: [Sua primeira sala](first-room.pt-BR.md).

## Atualizações, backups e reversão

```bash
cd /home/smartme && git pull
npm test                                        # or npm run check, with the dev dependencies
sudo systemctl start smartme-backup.service     # continue only if the restore rehearsal ends without error
sudo bash deploy/install.sh                     # when the update brings new units or templates
sudo systemctl restart smartme.service smartme-agent@codex.service
```

Reinicie só os workers que você habilitou. O Store aplica as migrações ao abrir a base e recusa um esquema mais novo que o código antes de qualquer escrita. Para atualizar uma instalação 1.13: siga os passos de "Migração da 1.13" na seção 1.14.0 do [CHANGELOG.md](../../CHANGELOG.md) antes de rodar o instalador.

Os backups vão para `<SMARTME_BACKUP_DIR>/auto`, com 14 mantidos por padrão; backups rotulados (`--label`) ficam fora da rotação. `private/`, `deploy/smartme.env` e os uploads ainda em staging não entram no backup, e não há cópia fora do host por padrão: guarde credenciais e configuração em outro lugar. Os procedimentos de restauração, reversão e desinstalação estão no [INSTALL.md](../../INSTALL.pt-BR.md).

## Desenvolvimento local, em vez disso

Para um teste sem TLS nem systemd, veja o início rápido no [README](../../README.pt-BR.md#início-rápido): `SMARTME_ORIGIN=http://127.0.0.1:8787`, `npm run bootstrap`, `npm start`. O conector só aceita origens `https://`, então testá-lo contra um servidor local exige TLS num proxy.
