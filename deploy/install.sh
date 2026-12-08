#!/usr/bin/env bash
set -euo pipefail
umask 077
deploy_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
# shellcheck source=deploy/install-lib.sh
. "$deploy_dir/install-lib.sh"
env_file=$deploy_dir/smartme.env
# Workers (adaptadores opcionais por plataforma): SMARTME_WORKERS do smartme.env, padrão nenhum
# (1.14.1). A do ambiente do instalador, se existir, prevalece, com aviso.
workers_override=()
if [ -n "${SMARTME_WORKERS+x}" ]; then
  workers_env=$SMARTME_WORKERS
  workers_env=$(tr ' ,' '\n\n' <<< "$workers_env" | sed '/^$/d' | paste -sd, -)
  echo "Aviso: SMARTME_WORKERS do ambiente (${workers_env:-nenhum}) prevalece sobre a do smartme.env." >&2
  workers_override=(--workers "$workers_env")
fi
unset SMARTME_WORKERS
# --replace-vhost (1.19.1): substitui um smartme.conf mudado à mão, mostrando a diferença e guardando a cópia.
replace_vhost=no
for arg in "$@"; do
  case "$arg" in
    --replace-vhost) replace_vhost=yes ;;
    *)
      echo "Opção desconhecida: $arg (só --replace-vhost). Nada foi alterado." >&2
      exit 1
      ;;
  esac
done
if [ "$(id -u)" -ne 0 ]; then
  echo "Execute como root: sudo bash $deploy_dir/install.sh" >&2
  exit 1
fi
# Parâmetros deste host. Sem eles nada é feito: copie o modelo e preencha.
if [ ! -f "$env_file" ]; then
  echo "Falta $env_file. Copie $deploy_dir/smartme.env.example para $env_file, preencha os valores deste host e rode de novo. Nada foi alterado." >&2
  exit 1
fi
# Só root escreve o que vira unidade e vhost: o arquivo tem de ser root:root 0600.
if [ "$(stat -c '%u:%g %a' "$env_file")" != '0:0 600' ]; then
  echo "$env_file precisa ser root:root com modo 0600 (hoje $(stat -c '%U:%G %a' "$env_file")): chown root:root $env_file && chmod 0600 $env_file. Nada foi alterado." >&2
  exit 1
fi
# O Node que renderiza é o SMARTME_NODE do smartme.env (ou o do PATH); o render valida o resto.
node_bin=$(sed -n 's/^SMARTME_NODE=//p' "$env_file" | tail -n 1 | tr -d "\"' ")
node_bin=${node_bin:-$(command -v node || true)}
if [ -z "$node_bin" ] || [ ! -x "$node_bin" ]; then
  echo "SMARTME_NODE em $env_file (${node_bin:-vazio}) não é um executável; nada foi alterado." >&2
  exit 1
fi
# Renderiza as unidades e o nginx.conf num diretório temporário e exporta as variáveis
# validadas (SMARTME_*). Qualquer variável ausente ou inválida aborta aqui, antes de mudar algo.
render_dir=$(mktemp -d)
private_dropin=$(mktemp)
backup_dropin=$(mktemp)
vhost_previous=$(mktemp)
trap 'rm -rf "$render_dir" "$private_dropin" "$backup_dropin" "$vhost_previous"' EXIT
rendered_vars=$("$node_bin" "$deploy_dir/render.mjs" --env "$env_file" --output "$render_dir" --export --allow-new-accounts ${workers_override[@]+"${workers_override[@]}"})
eval "$rendered_vars"
workers=${SMARTME_WORKERS:-}
workers=${workers//,/ }
task_root=$SMARTME_ROOT
if [ "$(cd "$task_root/deploy" 2>/dev/null && pwd -P)" != "$deploy_dir" ]; then
  echo "SMARTME_ROOT=$SMARTME_ROOT não é a raiz desta cópia ($deploy_dir); nada foi alterado." >&2
  exit 1
fi
backup_root=$SMARTME_BACKUP_DIR
if [ ! -w /etc/nginx/conf.d ] || [ ! -w /etc/systemd/system ]; then
  echo "A instalação está pronta em $task_root, mas este ambiente não permite gravar em /etc/nginx/conf.d e /etc/systemd/system." >&2
  exit 1
fi
# Vhost já instalado com diretivas diferentes das rendidas (comentários não contam): o da instalação
# anterior, sem mudança à mão, é substituído; o mudado à mão só com --replace-vhost (vhost_guard).
vhost_stamp "$render_dir/nginx.conf"
vhost_guard "$render_dir/nginx.conf" /etc/nginx/conf.d/smartme.conf "$replace_vhost" || exit 1
for worker in $workers; do
  case "$worker" in claude | codex) ;; *)
    echo "Worker desconhecido em SMARTME_WORKERS: $worker" >&2
    exit 1
    ;;
  esac
done
# O usuário e o grupo do worker vêm do smartme.env e já estão na unidade rendida. O drop-in
# 10-usuario.conf de versões anteriores ficou dispensado: com valores iguais só avisa; com
# valores diferentes a instalação para, porque o drop-in venceria a unidade.
for worker_dropin in /etc/systemd/system/smartme-agent@.service.d/10-usuario.conf; do
  if [ -n "$workers" ] && [ -f "$worker_dropin" ]; then
    dropin_user=$(sed -n 's/^User=//p' "$worker_dropin" | tail -n 1)
    dropin_group=$(sed -n 's/^Group=//p' "$worker_dropin" | tail -n 1)
    if [ "$dropin_user" != "$SMARTME_AGENT_USER" ] || [ "${dropin_group:-$SMARTME_AGENT_GROUP}" != "$SMARTME_AGENT_GROUP" ]; then
      echo "$worker_dropin define ${dropin_user}:${dropin_group} e o smartme.env define $SMARTME_AGENT_USER:$SMARTME_AGENT_GROUP. Alinhe o smartme.env ou remova o drop-in (INSTALL.md, \"Workers and dedicated user\"; INSTALL.pt-BR.md, \"Workers e usuário dedicado\"); nada foi alterado." >&2
      exit 1
    fi
    echo "Aviso: $worker_dropin repete o smartme.env e não é mais necessário; remova-o e rode systemctl daemon-reload (INSTALL.md, \"Workers and dedicated user\"; INSTALL.pt-BR.md, \"Workers e usuário dedicado\")."
  fi
done
# Receptor smartme-notify@ só com SMARTME_NOTIFY_USER e SMARTME_NOTIFY_HOME (em par) no smartme.env: sem elas o
# render não o gera, e uma unidade já instalada fica como está (aviso no fim).
notify_rendered=no
if [ -f "$render_dir/smartme-notify@.service" ]; then notify_rendered=yes; fi
# Shell de conta sem login para o usuário do serviço: nologin onde existir (/usr/sbin ou /sbin,
# conforme a distribuição), senão false.
nologin_shell=
for candidate in "$(command -v nologin || true)" /usr/sbin/nologin /sbin/nologin /usr/bin/nologin "$(command -v false || true)"; do
  if [ -n "$candidate" ] && [ -x "$candidate" ]; then
    nologin_shell=$candidate
    break
  fi
done
if [ -z "$nologin_shell" ]; then
  echo 'Nenhum shell sem login (nologin ou false) neste host para a conta do serviço; nada foi alterado.' >&2
  exit 1
fi
# A suíte roda sem root e sem o terminal deste shell (deploy/run-suite.sh): unidade transitória
# com usuário dinâmico, sistema somente leitura, sobre uma cópia só com os arquivos rastreados pelo
# git; o que a suíte criar morre com a unidade, e um sinal a este shell a para (run_suite). Teste
# travado falha em vez de prender a instalação.
run_suite "$task_root" \
  /bin/sh -c 'exec "$0" --test --test-isolation=none --test-timeout=120000 tests/*.test.mjs' "$SMARTME_NODE"

# Contas (1.15): grupo exclusivo e usuário do serviço e, com workers, os do worker, se faltarem.
ensure_accounts "$workers"
# Dono de worker-state: SMARTME_AGENT_USER:SMARTME_AGENT_GROUP, validado (deploy/worker-owner.sh) antes de
# mexer na pasta: `install -d` aplica dono e modo também a uma pasta existente, e um dono errado tiraria do
# worker a própria pasta de estado.
worker_owner=
if [ -n "$workers" ]; then worker_owner=$(bash "$deploy_dir/worker-owner.sh" "$env_file"); fi

# Gerado antes de mexer em qualquer coisa (falha aqui não deixa nada pela metade).
# Paliativo enquanto workers, notify e backup rodam como uid 0: drop-in com o
# caminho mais alto de cada segredo do disco (dono root ou grupo da unidade, sem
# leitura para "outros"), escondido por InaccessiblePaths=. Regenerado a cada
# instalação; rode o install.sh de novo quando surgir segredo novo no host.
# O backup tem CAP_DAC_OVERRIDE (lê arquivo de qualquer dono): recebe a versão
# --any-owner, varre também /var/backups (que os workers e o notify mascaram
# inteiro) e poupa só o próprio destino. Mais de 300 entradas aborta para revisão.
# SMARTME_EXTRA_MASKS: segredos deste host legíveis por "outros", mascarados mesmo assim.
generate_dropins "$private_dropin" "$backup_dropin"

# Daqui em diante os scripts do smartme.sh recebem o mesmo ambiente das unidades: a origem e o
# destino dos backups (<base>/auto, como em smartme-backup.service).
export SMARTME_ORIGIN
export SMARTME_BACKUP_DIR="$backup_root/auto"
# O bootstrap abre o Store, e o Store migra o esquema. Se a base existe e está
# atrás do código, faz antes um backup rotulado (fora da retenção) e o ensaio de
# restauração dele; se qualquer um falhar, aborta sem migrar.
# O usuário do serviço já existe (ensure_accounts): o backup automático (auto/) é dele, e o backup
# anterior à migração do esquema roda como ele (nada roda como root em execução, 1.14.1).
prepare_backup_dirs
schema_status=$("$SMARTME_NODE" "$task_root/scripts/backup.mjs" --schema-status)
read -r schema_current schema_target <<< "$schema_status"
if ! [[ "$schema_target" =~ ^[0-9]+$ ]] || ! [[ "$schema_current" =~ ^([0-9]+|none)$ ]]; then
  echo "Resposta inesperada de backup.mjs --schema-status: $schema_status" >&2
  exit 1
fi
if [ "$schema_current" != none ] && [ "$schema_current" -lt "$schema_target" ]; then
  echo "Esquema da base $schema_current < código $schema_target: backup e ensaio antes de migrar."
  if ! pre_output=$(as_service "$SMARTME_NODE" "$task_root/scripts/backup.mjs" --label "pre-schema-$schema_target"); then
    echo "Backup anterior à migração falhou; nada foi migrado." >&2
    exit 1
  fi
  echo "$pre_output"
  pre_directory=$(sed -n 's/^Backup concluído: \(\/[^ ]*\) .*/\1/p' <<< "$pre_output")
  if [ -z "$pre_directory" ] || ! as_service "$SMARTME_NODE" "$task_root/scripts/restore-check.mjs" "$pre_directory"; then
    echo "Ensaio de restauração do backup anterior à migração falhou (${pre_directory:-sem diretório}); nada foi migrado." >&2
    exit 1
  fi
  echo "Backup anterior à migração: $pre_directory (rollback em INSTALL.md, \"Upgrade and rollback\"; INSTALL.pt-BR.md, \"Atualizar e reverter\")."
fi
"$SMARTME_NODE" "$task_root/scripts/bootstrap.mjs"
prepare_service_dirs
# worker-state existe sempre (as unidades a escondem); sem workers, de root se ainda não existir.
if [ -n "$worker_owner" ]; then
  install -d -o "${worker_owner%%:*}" -g "${worker_owner#*:}" -m 0700 "$task_root/worker-state"
elif [ ! -d "$task_root/worker-state" ]; then
  mkdir -m 0700 "$task_root/worker-state"
fi
# A base pela mesma resolução do servidor (src/env.mjs).
database=$("$SMARTME_NODE" "$task_root/scripts/backup.mjs" --database-path)
chown "$SMARTME_USER:$SMARTME_GROUP" "$database"
for task_file in "$database-wal" "$database-shm"; do
  if [ -e "$task_file" ]; then chown "$SMARTME_USER:$SMARTME_GROUP" "$task_file"; fi
done
chmod 0755 "$task_root"
# Diretórios 0755 e módulos 0644: com umask 077, subdiretórios novos ficariam
# ilegíveis para o usuário do serviço.
for task_dir in src public scripts; do
  find "$task_root/$task_dir" -type d -exec chmod 0755 {} +
  find "$task_root/$task_dir" -type f -exec chmod 0644 {} +
done
chmod 0644 "$task_root/server.mjs"

# Unidades, alerta e vhost: a versão instalada que difere da nova é guardada em $unit_backup antes
# de ser substituída (install_owned). O vhost vai primeiro e passa no nginx -t antes de qualquer
# unidade (install_vhost); recusado, volta o anterior e nada mais muda.
unit_backup="$backup_root/$(date -u +%Y%m%dT%H%M%SZ)-units"
install_vhost "$render_dir/nginx.conf" /etc/nginx/conf.d/smartme.conf "$vhost_previous" || exit 1
units='smartme.service smartme-alert@.service smartme-backup.service smartme-backup.timer'
if [ "$notify_rendered" = yes ]; then units="$units smartme-notify@.service"; fi
if [ -f "$render_dir/smartme-agent@.service" ]; then units="$units smartme-agent@.service"; fi
for unit in $units; do
  install_owned "$render_dir/$unit" "/etc/systemd/system/$unit" 0644
done
install_owned "$deploy_dir/smartme-alert.sh" /usr/local/sbin/smartme-alert 0755

# Drop-ins de máscara gerados no início (sandbox-masks.mjs), também para um smartme-notify@ que ficou
# instalado sem as variáveis do receptor: as máscaras só apertam o sandbox dele.
for unit in smartme-agent@.service smartme-notify@.service smartme-backup.service; do
  if [ ! -e "/etc/systemd/system/$unit" ]; then continue; fi
  install -d -o root -g root -m 0755 "/etc/systemd/system/$unit.d"
  source_dropin=$private_dropin
  if [ "$unit" = smartme-backup.service ]; then source_dropin=$backup_dropin; fi
  # Só o systemd lê o drop-in; ele lista caminhos privados do host.
  install_owned "$source_dropin" "/etc/systemd/system/$unit.d/50-privado.conf" 0600
done
if command -v getenforce >/dev/null 2>&1 && [ "$(getenforce)" != Disabled ]; then
  # Restrito aos arquivos do smartme.sh; nenhuma política global do SELinux é alterada.
  if command -v semanage >/dev/null 2>&1; then
    semanage fcontext -a -t httpd_var_run_t "$task_root/run(/.*)?" 2>/dev/null || semanage fcontext -m -t httpd_var_run_t "$task_root/run(/.*)?"
    restorecon -R "$task_root/run"
  else
    chcon -t httpd_var_run_t "$task_root/run"
  fi
fi
systemctl daemon-reload
systemctl enable --now smartme.service
systemctl reload nginx
systemctl enable --now smartme-backup.timer
# Sem inferência: só --version/--help/features list, como o usuário do worker, com
# os binários da unidade e o PATH que o systemd dá aos serviços (um nome de comando
# em SMARTME_CODEX_BIN/SMARTME_CLAUDE_BIN é resolvido nele). Recusa habilitar workers se
# o CLI instalado não aceita mais as opções de src/runner.mjs.
service_path=$(systemd-path search-binaries-default 2>/dev/null || echo /usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin)
# Sem workers (o padrão), nenhum CLI é conferido e nenhum smartme-agent@ é ligado.
if [ -n "$workers" ]; then
  # Sessão nova (setsid -w), entrada /dev/null e saída filtrada (deploy/clean-output.mjs): os
  # binários vêm da home do usuário do worker e não recebem o terminal deste shell root.
  # shellcheck disable=SC2086
  setsid -w runuser -u "$SMARTME_AGENT_USER" -g "$SMARTME_AGENT_GROUP" -- \
    env PATH="$service_path" SMARTME_CLAUDE_BIN="$SMARTME_CLAUDE_BIN" SMARTME_CODEX_BIN="$SMARTME_CODEX_BIN" \
    "$SMARTME_NODE" "$task_root/scripts/check-worker-cli.mjs" $workers < /dev/null 2>&1 | "$SMARTME_NODE" "$deploy_dir/clean-output.mjs"
fi
for worker in $workers; do
  systemctl enable --now "smartme-agent@$worker.service"
done
warn_unlisted_workers "$workers"
echo "smartme.sh ativado em $SMARTME_ORIGIN (nginx em $SMARTME_LISTEN)."
echo 'Unidades já em execução só usam a versão nova após: systemctl restart smartme.service (reinicia também os workers).'
if [ "$notify_rendered" = yes ]; then
  echo "Receptores em execução (smartme-notify@) só usam a unidade nova após: systemctl restart 'smartme-notify@*.service'."
fi
echo "Backup diário: systemctl list-timers smartme-backup.timer; backups em $backup_root/auto (só $SMARTME_USER); cópias do instalador ao lado (só root)."
echo "Credenciais iniciais: $task_root/private/initial-access.txt (somente root)."
echo "No DNS, $SMARTME_HOST deve resolver para o endereço de SMARTME_LISTEN ($SMARTME_LISTEN)."
if [ -z "$workers" ] && [ -e /etc/systemd/system/smartme-agent@.service ]; then
  echo 'Aviso: /etc/systemd/system/smartme-agent@.service ficou como estava (sem SMARTME_WORKERS no smartme.env nenhum worker é instalado nem ligado). Para manter um worker, declare SMARTME_WORKERS e rode o instalador de novo.'
fi
if [ "$notify_rendered" = no ] && [ -e /etc/systemd/system/smartme-notify@.service ]; then
  echo 'Aviso: /etc/systemd/system/smartme-notify@.service ficou como estava, sem atualização nem remoção (só o drop-in de máscaras foi refeito), porque o smartme.env não define SMARTME_NOTIFY_USER e SMARTME_NOTIFY_HOME. Defina as duas e rode o instalador de novo, ou desative e remova o receptor (INSTALL.md).'
fi
