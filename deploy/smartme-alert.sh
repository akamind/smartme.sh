#!/bin/bash
# smartme-alert — acionado por OnFailure=smartme-alert@%N.service nas unidades do smartme.sh.
# Instalado como /usr/local/sbin/smartme-alert por deploy/install.sh.
#
# 1. Sempre registra no journal com prioridade crit (identificador smartme-alert).
# 2. Envia e-mail para "root" pelo /usr/sbin/sendmail do host (msmtp → alias do
#    root), no máximo um por unidade a cada SMARTME_ALERT_MAIL_INTERVAL segundos.
#
# O aviso leva só o estado do systemd (resultado, código, reinícios). Nenhuma
# linha do journal da unidade, conteúdo de sala ou credencial entra no e-mail.
set -uo pipefail
PATH=/usr/sbin:/usr/bin:/sbin:/bin

instance="${1:-}"
# Só as unidades do smartme.sh: smartme, smartme-backup e smartme-agent@<provedor>.
if ! [[ "$instance" =~ ^(smartme|smartme-backup|smartme-agent@[a-z0-9]+)$ ]]; then
  echo "smartme-alert: unidade fora do escopo: ${instance:0:80}" | systemd-cat -t smartme-alert -p err
  exit 2
fi
unit="$instance.service"
sendmail_bin="${SMARTME_ALERT_SENDMAIL:-/usr/sbin/sendmail}"
state_dir="${STATE_DIRECTORY:-/var/lib/smartme-alert}"
interval="${SMARTME_ALERT_MAIL_INTERVAL:-21600}"
[[ "$interval" =~ ^[0-9]+$ ]] || interval=21600
host="$(hostname -s 2>/dev/null || echo host)"

field() { systemctl show "$unit" -p "$1" --value 2>/dev/null | head -n1; }
result="$(field Result)"
code="$(field ExecMainCode)"
status="$(field ExecMainStatus)"
restarts="$(field NRestarts)"
since="$(field InactiveEnterTimestamp)"
# Valores do systemd, mas nunca confie em texto livre: só caracteres simples.
clean() { printf '%s' "$1" | tr -cd 'A-Za-z0-9 :._@+-' | cut -c1-80; }
result="$(clean "$result")" code="$(clean "$code")" status="$(clean "$status")"
restarts="$(clean "$restarts")" since="$(clean "$since")"

summary="${SMARTME_ALERT_LABEL:+$SMARTME_ALERT_LABEL }$unit falhou em $host: result=${result:-?} status=${status:-?} code=${code:-?} restarts=${restarts:-?} desde=${since:-?}"
hint="Diagnóstico: journalctl -u $unit -n 50 --no-pager; após corrigir: systemctl reset-failed $unit && systemctl start $unit"
case "$instance" in
  smartme)
    [ "$status" = 78 ] &&
      hint="Saída 78: configuração ausente ou inválida (ex.: SMARTME_ORIGIN na unidade). $hint" ;;
  smartme-agent@*)
    [ "$status" = 78 ] &&
      hint="Saída 78: credencial recusada ou participante desativado no painel (decisão administrativa?). $hint" ;;
  smartme-backup)
    # SMARTME_BACKUP_DIR vem da unidade smartme-alert@ (deploy/smartme.env); sem ela, frase genérica.
    hint="Backup/ensaio de restauração falhou; o último backup bom continua${SMARTME_BACKUP_DIR:+ em $SMARTME_BACKUP_DIR}. $hint" ;;
esac

printf '%s\n%s\n' "$summary" "$hint" | systemd-cat -t smartme-alert -p crit

# E-mail: só se o host tiver sendmail e a última mensagem desta unidade for antiga.
if [ ! -x "$sendmail_bin" ]; then
  echo "smartme-alert: sem sendmail; aviso somente no journal." | systemd-cat -t smartme-alert -p warning
  exit 0
fi
stamp="$state_dir/$instance.last-mail"
now="$(date +%s)"
if [ -f "$stamp" ]; then
  last="$(stat -c %Y "$stamp" 2>/dev/null || echo 0)"
  if [ $((now - last)) -lt "$interval" ]; then
    echo "smartme-alert: e-mail de $unit suprimido (último há $((now - last)) s)." | systemd-cat -t smartme-alert -p notice
    exit 0
  fi
fi
if {
  printf 'To: root\nSubject: [smartme] %s falhou em %s\nContent-Type: text/plain; charset=UTF-8\n\n' "$unit" "$host"
  printf '%s\n\n%s\n' "$summary" "$hint"
} | timeout 60 "$sendmail_bin" -t; then
  mkdir -p "$state_dir" && touch "$stamp"
  echo "smartme-alert: e-mail enviado para root ($unit)." | systemd-cat -t smartme-alert -p notice
else
  echo "smartme-alert: falha ao enviar e-mail ($unit); aviso somente no journal." | systemd-cat -t smartme-alert -p err
  # A unidade termina em falha: um alerta que não chega aparece em systemctl --failed (1.14.2).
  exit 1
fi
exit 0
