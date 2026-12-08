# Funções do install.sh, num arquivo à parte para os testes poderem exercitá-las (tests/ops-install-lib).
# Uso: source deploy/install-lib.sh (com set -euo pipefail no chamador).
# Os testes trocam os binários do sistema por falsos com caminho absoluto (systemctl_bin, nginx_bin).
: "${systemctl_bin:=systemctl}" "${nginx_bin:=nginx}"

# install_owned ORIGEM DESTINO MODO: a versão instalada que difere da nova é guardada em
# $unit_backup antes de ser substituída (rollback: copiar de volta e systemctl daemon-reload).
install_owned() {
  if [ -e "$2" ] && ! cmp -s "$1" "$2"; then
    install -d -m 0700 "$unit_backup"
    cp -a "$2" "$unit_backup/${2//\//_}"
    echo "Versão anterior de $2 guardada em $unit_backup/${2//\//_}"
  fi
  install -o root -g root -m "$3" "$1" "$2"
}

# Trava do vhost (1.19.1). nginx_directives: as linhas que não são comentário nem vazias. vhost_stamp
# RENDIDO: acrescenta ao rendido um comentário com o SHA-256 das diretivas dele. vhost_guard RENDIDO
# INSTALADO SUBSTITUIR: devolve 0 sem vhost instalado, com as mesmas diretivas, com o vhost que a
# instalação anterior gravou sem mudança à mão (o carimbo confere com as diretivas dele) ou com
# SUBSTITUIR=yes (--replace-vhost), que mostra a diferença; senão recusa e devolve 1.
vhost_stamp_prefix='# smartme.sh: sha256 das diretivas rendidas '
nginx_directives() { grep -vE '^[[:space:]]*(#|$)' "$1" || true; }
vhost_directives_hash() { nginx_directives "$1" | sha256sum | cut -d' ' -f1; }
vhost_stamp() {
  printf '%s%s\n' "$vhost_stamp_prefix" "$(vhost_directives_hash "$1")" >> "$1"
}
vhost_guard() {
  local rendered=$1 installed=$2 replace=$3 stamp
  [ -e "$installed" ] || return 0
  cmp -s <(nginx_directives "$rendered") <(nginx_directives "$installed") && return 0
  stamp=$(sed -n "s/^${vhost_stamp_prefix}\([0-9a-f]\{64\}\)\$/\1/p" "$installed" | tail -n 1)
  if [ -n "$stamp" ] && [ "$stamp" = "$(vhost_directives_hash "$installed")" ]; then
    echo "O vhost $installed é o da instalação anterior, sem mudança à mão: será substituído (a cópia fica em <SMARTME_BACKUP_DIR>/<UTC>-units)."
    return 0
  fi
  if [ "$replace" = yes ]; then
    echo "--replace-vhost: $installed tem diretivas diferentes das rendidas e será substituído (a cópia fica em <SMARTME_BACKUP_DIR>/<UTC>-units). Diferença (- instalado, + rendido):" >&2
    diff -u <(nginx_directives "$installed") <(nginx_directives "$rendered") | tail -n +3 >&2 || true
    return 0
  fi
  echo "Já existe uma configuração diferente em $installed, mudada à mão ou instalada antes da 1.19.1. Revise a diferença e, para substituir guardando a cópia, rode o instalador com --replace-vhost. Nada foi alterado." >&2
  return 1
}

# install_vhost ORIGEM VHOST CÓPIA: o nginx é compartilhado, então o vhost novo passa no nginx -t antes de
# qualquer unidade mudar; recusado, volta o anterior (ou nenhum) e a função devolve 1.
install_vhost() {
  local source=$1 vhost=$2 previous=$3 had_vhost=no
  if [ -e "$vhost" ]; then
    cp -p "$vhost" "$previous"
    had_vhost=yes
  fi
  install_owned "$source" "$vhost" 0644
  if ! "${nginx_bin:-nginx}" -t; then
    if [ "$had_vhost" = yes ]; then install -o root -g root -m 0644 "$previous" "$vhost"; else rm -f "$vhost"; fi
    echo "nginx -t recusou o vhost rendido: $vhost voltou ao estado anterior, nada foi recarregado e nenhuma unidade mudou. Corrija o smartme.env (SMARTME_SSL_CIPHERS, certificado) e rode de novo." >&2
    return 1
  fi
}

# generate_dropins PRIVADO BACKUP: os drop-ins 50-privado.conf (deploy/sandbox-masks.mjs), com a
# home do receptor (se houver) e as máscaras de SMARTME_EXTRA_MASKS nos dois. Lê SMARTME_NODE, SMARTME_GROUP,
# SMARTME_AGENT_HOME, SMARTME_NOTIFY_HOME, SMARTME_EXTRA_MASKS, deploy_dir e backup_root.
generate_dropins() {
  local service_gid args=()
  service_gid=$(getent group "$SMARTME_GROUP" | cut -d: -f3)
  if [ -n "${SMARTME_NOTIFY_HOME:-}" ]; then args+=(--notify-home "$SMARTME_NOTIFY_HOME"); fi
  if [ -n "${SMARTME_EXTRA_MASKS:-}" ]; then args+=(--mask "$SMARTME_EXTRA_MASKS"); fi
  if [ -n "${SMARTME_AGENT_HOME:-}" ]; then args+=(--agent-home "$SMARTME_AGENT_HOME"); fi
  "$SMARTME_NODE" "$deploy_dir/sandbox-masks.mjs" --groups "0,$service_gid" \
    ${args[@]+"${args[@]}"} --prune /var/backups --output "$1"
  "$SMARTME_NODE" "$deploy_dir/sandbox-masks.mjs" --groups 0 --any-owner \
    ${args[@]+"${args[@]}"} --keep "$backup_root" --output "$2"
}

# ensure_accounts WORKERS (1.15): cria, se faltarem, o grupo exclusivo e o usuário do serviço e, só com
# workers, os do worker (contas de sistema, shell sem login; a home do worker é criada, fora da raiz).
# Conta que já existe não muda. O grupo do proxy é dele e não é criado aqui. Lê task_root e nologin_shell.
ensure_accounts() {
  ensure_group "$SMARTME_GROUP"
  ensure_user "$SMARTME_USER" "$SMARTME_GROUP" "$task_root" --no-create-home
  if [ -n "$1" ]; then
    ensure_group "$SMARTME_AGENT_GROUP"
    ensure_user "$SMARTME_AGENT_USER" "$SMARTME_AGENT_GROUP" "$SMARTME_AGENT_HOME" --create-home
  fi
}
ensure_group() {
  if ! getent group "$1" >/dev/null; then
    groupadd --system "$1"
    echo "Grupo $1 criado."
  fi
}
ensure_user() {
  if ! id -u "$1" >/dev/null 2>&1; then
    useradd --system --gid "$2" --home-dir "$3" "$4" --shell "$nologin_shell" "$1"
    echo "Usuário $1 criado."
  fi
}

# prepare_service_dirs (1.15): data/ só do serviço (SMARTME_USER:SMARTME_GROUP, 0750; o grupo é
# exclusivo); run/ do serviço com o grupo do proxy, 2750: o setgid faz o socket (0660) nascer com esse
# grupo, e o proxy só alcança o socket. Lê task_root, SMARTME_USER, SMARTME_GROUP e SMARTME_PROXY_GROUP.
prepare_service_dirs() {
  install -d -o "$SMARTME_USER" -g "$SMARTME_GROUP" -m 0750 "$task_root/data"
  install -d -o "$SMARTME_USER" -g "$SMARTME_PROXY_GROUP" -m 0750 "$task_root/run"
  chmod 2750 "$task_root/run"
}

# prepare_backup_dirs (1.14.1, nada roda como root): a base SMARTME_BACKUP_DIR fica de root, 0710 com o
# grupo do serviço (que só a atravessa); <base>/auto é do SMARTME_USER, 0700, onde o smartme-backup grava
# e aplica a retenção. Os subdiretórios do instalador (<UTC>-units e as cópias anteriores) continuam
# de root, 0700, e não são tocados. Um auto/ de root (até a 1.14.0) passa ao usuário do serviço com o
# que tem dentro. Idempotente. Lê backup_root, SMARTME_USER e SMARTME_GROUP.
prepare_backup_dirs() {
  install -d -m 0710 "$backup_root"
  chgrp "$SMARTME_GROUP" "$backup_root"
  chmod 0710 "$backup_root"
  if [ -d "$backup_root/auto" ] && [ -n "$(find "$backup_root/auto" \( ! -user "$SMARTME_USER" -o ! -group "$SMARTME_GROUP" \) -print -quit)" ]; then
    chown -R -P "$SMARTME_USER:$SMARTME_GROUP" "$backup_root/auto"
    echo "Backups automáticos em $backup_root/auto passam a $SMARTME_USER:$SMARTME_GROUP (o smartme-backup não roda mais como root)."
  fi
  install -d -m 0700 -o "$SMARTME_USER" -g "$SMARTME_GROUP" "$backup_root/auto"
}

# as_service COMANDO...: roda como SMARTME_USER:SMARTME_GROUP, em sessão nova e sem o terminal deste
# shell (o mesmo cuidado do check-worker-cli), com a origem e o destino dos backups.
as_service() {
  setsid -w runuser -u "$SMARTME_USER" -g "$SMARTME_GROUP" -- \
    env SMARTME_ORIGIN="$SMARTME_ORIGIN" SMARTME_BACKUP_DIR="$SMARTME_BACKUP_DIR" "$@" < /dev/null
}

# warn_unlisted_workers WORKERS: uma instância smartme-agent@X habilitada que não está em WORKERS
# continua como está, com aviso (nunca desligada em silêncio).
warn_unlisted_workers() {
  local link instance
  for link in "${systemd_dir:-/etc/systemd/system}"/*.wants/smartme-agent@*.service; do
    [ -L "$link" ] || continue
    instance=$(basename "$link" .service)
    instance=${instance#smartme-agent@}
    case " $1 " in
      *" $instance "*) ;;
      *) echo "Aviso: smartme-agent@$instance está habilitado e não está em SMARTME_WORKERS (${1:-nenhum}); continua como está. Para desligar: systemctl disable --now smartme-agent@$instance." ;;
    esac
  done
}

# run_suite ORIGEM COMANDO...: deploy/run-suite.sh em segundo plano; INT, TERM e HUP neste shell
# chegam a ele (que para a unidade) em vez de deixar a suíte rodando até o fim.
run_suite() {
  local status=0
  SMARTME_NODE="$SMARTME_NODE" bash "$deploy_dir/run-suite.sh" "$@" &
  suite_pid=$!
  trap 'kill -TERM "$suite_pid" 2>/dev/null; wait "$suite_pid"; exit 130' INT TERM HUP
  wait "$suite_pid" || status=$?
  trap - INT TERM HUP
  return "$status"
}

