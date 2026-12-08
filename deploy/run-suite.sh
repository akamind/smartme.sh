#!/usr/bin/env bash
# Roda a suíte (ou outro comando de teste) isolada do host, para o install.sh e para a exportação
# pública quando executados como root. O comando roda numa unidade transitória do systemd com
# usuário dinâmico (uid efêmero, de ninguém mais), sessão e cgroup próprios e sem terminal: a
# entrada é a cópia (um tar) e depois /dev/null, e a saída passa por deploy/clean-output.mjs, que
# tira controles C0, CR, DEL, controles C1 e marcas bidi (UTF-8 decodificado, acentos passam).
# Sistema somente leitura, homes, /run (menos /run/systemd/userdb, que resolve o usuário dinâmico) e
# /var/lib invisíveis, /tmp, /dev, IPC e rede privados (só loopback; sockets Unix só os que a suíte
# cria e o do userdb), filtro de chamadas de sistema (@system-service), sem capabilities
# nem novos privilégios, com teto de memória, de tarefas e de tempo. Tudo o que o comando criar
# morre com a unidade, e um sinal (INT, TERM, HUP) a este script para a unidade.
#
# Uso: bash deploy/run-suite.sh [--files LISTA] ORIGEM COMANDO [ARGUMENTOS...]
#   A cópia de ORIGEM é extraída pelo próprio usuário dinâmico num diretório 0700 dele no /tmp
#   privado da unidade e vira o diretório de trabalho. Entram só arquivos de uma lista de permissão
#   (raiz: package*.json, server.mjs, eslint.config.mjs, .prettier*, .gitignore, LICENSE, NOTICE e
#   *.md; src/, public/, scripts/, tests/, connector/, panel/, deploy/, tools/, docs/, site/ e .github/
#   com extensões de código e texto), nunca smartme.env (nem o startme.env da 1.37 nem o dots.env da 1.13, que um host antigo ainda pode ter no disco: ficam excluídos por segurança, mesmo que nada mais os leia), .env*, tokens, bases, .db nem cópias (.bak,
#   .old, .orig, .save, .swp, ~), em nenhum componente do caminho. Num checkout git, só os rastreados (o git tem de responder; um
#   checkout que ele recusa para a cópia), qualquer que seja o modo deles: na cópia o dono é o
#   usuário dinâmico. Com --files LISTA (caminhos relativos separados por NUL), os da lista. Fora
#   de um checkout, só os legíveis por "outros" (em diretórios que "outros" atravessam). Todo
#   arquivo escolhido tem de estar dentro da origem pelo caminho real.
set -euo pipefail
umask 077
given_list=
if [ "${1:-}" = --files ]; then
  given_list=${2:?informe a lista}
  shift 2
fi
source_dir=$(cd "${1:?informe a origem}" && pwd -P)
shift
[ "$#" -gt 0 ] || { echo 'run-suite.sh: informe o comando' >&2; exit 64; }
if [ "$(id -u)" -ne 0 ]; then
  echo 'run-suite.sh: precisa de root (systemd-run com DynamicUser=)' >&2
  exit 1
fi
script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
node_bin=${SMARTME_NODE:-$(command -v node || true)}
[ -n "$node_bin" ] && [ -x "$node_bin" ] || { echo 'run-suite.sh: sem Node para filtrar a saída (SMARTME_NODE)' >&2; exit 1; }
clean() { "$node_bin" "$script_dir/clean-output.mjs"; }
name="smartme-suite-$(od -An -N6 -tx1 /dev/urandom | tr -d ' \n')"
list=$(mktemp)
selected=$(mktemp)
pipeline=
cleanup() {
  if [ -n "$pipeline" ]; then
    pkill -TERM -P "$pipeline" 2>/dev/null || true
    kill -TERM "$pipeline" 2>/dev/null || true
  fi
  systemctl stop "$name.service" >/dev/null 2>&1 || true
  rm -f "$list" "$selected"
}
trap cleanup EXIT
trap 'exit 130' INT TERM HUP

# Git sem a configuração global e de sistema, sem variáveis GIT_* herdadas e sem fsmonitor; o
# safe.directory vale só para esta leitura do índice (um checkout de outro dono é lido, não
# trocado pela varredura do disco).
safe_git() {
  env $(compgen -e | grep '^GIT_' | sed 's/^/-u /') GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null \
    git -c core.fsmonitor=false -c safe.directory="$source_dir" -C "$source_dir" "$@"
}
tracked=no
if [ -n "$given_list" ]; then
  cat -- "$given_list" > "$list"
  tracked=yes
elif [ -e "$source_dir/.git" ]; then
  if ! command -v git >/dev/null || ! safe_git ls-files -z > "$list"; then
    echo 'run-suite.sh: a origem é um checkout git, mas o git não listou os arquivos rastreados; nada rodou' >&2
    exit 1
  fi
  tracked=yes
else
  (cd "$source_dir" && find . -mindepth 1 \( -name node_modules -o -name .git -o \( -type d ! -perm -o=x \) \) -prune \
    -o -type f -printf '%P\0') > "$list"
fi

allowed() { # $1 = caminho relativo
  local path=$1 base=${1##*/} part
  # Nenhum componente (arquivo ou diretório, como uma cópia src.orig/ ou tests~/) pode ser segredo
  # ou cópia de trabalho.
  local IFS=/
  for part in $path; do
    case "$part" in
      smartme.env | startme.env | dots.env | .env | .env.* | *.token | *.sqlite* | *.db | *.bak | *.old | *.orig | *.save | *.swp | *~) return 1 ;;
    esac
  done
  unset IFS
  case "$path" in
    package.json | package-lock.json | server.mjs | eslint.config.mjs | .prettierrc.json | .prettierignore | .gitignore | LICENSE | NOTICE) return 0 ;;
    */*) ;;
    *.md) return 0 ;;
    *) return 1 ;;
  esac
  case "${path%%/*}" in
    src | public | scripts | tests | connector | panel | deploy | tools | docs | site | .github) ;;
    *) return 1 ;;
  esac
  case "$base" in
    *.mjs | *.js | *.cjs | *.json | *.md | *.txt | *.css | *.html | *.svg | *.sh | *.service | *.timer | *.conf | *.example | *.yml | *.yaml) return 0 ;;
  esac
  return 1
}
refused=()
while IFS= read -r -d '' path; do
  allowed "$path" || continue
  [ -f "$source_dir/$path" ] && [ ! -L "$source_dir/$path" ] || continue
  # Pelo caminho real: um diretório intermediário que é link não leva o tar (root) para fora.
  real=$(realpath -e -- "$source_dir/$path")
  case "$real" in
    "$source_dir"/*) ;;
    *)
      refused+=("$path (fora da origem pelo caminho real)")
      continue
      ;;
  esac
  if [ "$tracked" = no ] && [ -z "$(find "$source_dir/$path" -maxdepth 0 -perm -o=r)" ]; then
    refused+=("$path (fora de um checkout git, só entra o que outros leem)")
    continue
  fi
  printf '%s\0' "$path" >> "$selected"
done < "$list"
if [ "${#refused[@]}" -gt 0 ]; then
  printf 'run-suite.sh: arquivo recusado, nada rodou: %s\n' "${refused[@]:0:5}" | clean >&2
  exit 1
fi

service_path=$(systemd-path search-binaries-default 2>/dev/null || echo /usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin)
# A cópia entra pela entrada padrão (nunca o terminal), com modo normalizado, e é extraída pelo
# usuário dinâmico; o comando roda depois com </dev/null. O pipeline fica em segundo plano para que
# um sinal chegue ao trap na hora (o bash só trata o sinal depois de um comando em primeiro plano).
{
  tar -C "$source_dir" --null --no-recursion -T "$selected" --mode=u=rwX,go= -cf - |
    systemd-run --quiet --wait --pipe --collect --unit="$name" \
      -p DynamicUser=yes -p PrivateTmp=yes -p PrivateDevices=yes -p PrivateIPC=yes -p PrivateNetwork=yes \
      -p ProtectSystem=strict -p ProtectHome=yes -p 'TemporaryFileSystem=/run:ro /var/lib:ro' \
      -p BindReadOnlyPaths=/run/systemd/userdb \
      -p ProtectProc=invisible -p ProtectKernelTunables=yes -p ProtectKernelModules=yes -p ProtectKernelLogs=yes \
      -p ProtectControlGroups=yes -p ProtectClock=yes -p ProtectHostname=yes -p NoNewPrivileges=yes \
      -p CapabilityBoundingSet= -p AmbientCapabilities= -p RestrictSUIDSGID=yes -p RestrictNamespaces=yes \
      -p RestrictRealtime=yes -p LockPersonality=yes -p 'RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6' \
      -p IPAddressDeny=any -p IPAddressAllow=localhost -p SystemCallArchitectures=native \
      -p SystemCallFilter=@system-service -p SystemCallErrorNumber=EPERM -p MemoryMax=3G -p TasksMax=1024 \
      -p UMask=0077 -p RuntimeMaxSec=1800 -p TimeoutStopSec=10 \
      -E HOME=/tmp -E TMPDIR=/tmp -E LANG=C.UTF-8 -E PATH="$service_path" \
      -- /bin/sh -c 'mkdir -m 0700 /tmp/suite && tar -x -f - -C /tmp/suite && cd /tmp/suite && exec "$@" < /dev/null' \
      run-suite "$@" 2>&1 |
    clean
} &
pipeline=$!
wait "$pipeline"
