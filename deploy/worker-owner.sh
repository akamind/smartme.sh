#!/usr/bin/env bash
# Imprime "usuário:grupo" do worker (SMARTME_AGENT_USER e SMARTME_AGENT_GROUP de deploy/smartme.env), validado
# contra o sistema. Usado pelo install.sh para o dono de worker-state antes de qualquer mudança: um
# usuário ou grupo inexistente aborta a instalação, e root:root tiraria do worker a própria pasta.
# Uso: bash deploy/worker-owner.sh deploy/smartme.env
set -euo pipefail
env_file=${1:?informe o caminho do smartme.env}
value() { # $1=variável; aspas opcionais em volta do valor, como no render.mjs
  sed -n "s/^$1=//p" "$env_file" | tail -n 1 | sed "s/^[[:space:]]*//; s/[[:space:]]*$//; s/^\"\(.*\)\"$/\1/; s/^'\(.*\)'$/\1/"
}
user=$(value SMARTME_AGENT_USER)
group=$(value SMARTME_AGENT_GROUP)
if [ -z "$user" ] || ! id -u "$user" >/dev/null 2>&1; then
  echo "SMARTME_AGENT_USER ausente ou inexistente em $env_file; worker-state não foi alterada." >&2
  exit 1
fi
if [ -z "$group" ] || ! getent group "$group" >/dev/null; then
  echo "SMARTME_AGENT_GROUP ausente ou inexistente em $env_file: ${group:-(vazio)}; worker-state não foi alterada." >&2
  exit 1
fi
printf '%s:%s\n' "$user" "$group"
