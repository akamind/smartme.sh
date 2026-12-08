// ── panel/diagnosis.js
// Diagnóstico de conexão (1.16, B19): o mesmo resumo do comando doctor do conector, por conexão ativa
// (ou pela identidade de sessão), em Participantes > Conexões. Só leitura; o texto vem do servidor e
// entra só por textContent. Servidor sem a rota (anterior à 1.16) ou sem permissão: nada aparece.
const diagnosisSeverity = {
  fail: t('diagnosis.severity.fail'),
  warn: t('diagnosis.severity.warn'),
  info: t('diagnosis.severity.info'),
};
async function loadConnectionDiagnosis(principal) {
  if (principal?.kind !== 'agent') return null;
  try {
    return await api(`/participants/${encodeURIComponent(principal.id)}/diagnosis`);
  } catch (error) {
    if ([403, 404].includes(error.status)) return null;
    throw error;
  }
}
function diagnosisFor(diagnosis, connectionId) {
  return diagnosis?.diagnoses?.find(item => (item.connection?.id ?? null) === connectionId) ?? null;
}
function diagnosisNode(item) {
  const findings = Array.isArray(item?.findings) ? item.findings : [],
    ok = findings.length === 1 && findings[0].code === 'ok',
    box = element('div', 'diagnosis');
  box.dataset.diagnosisState = ok ? 'ok' : (findings[0]?.severity ?? 'info');
  box.append(element('strong', '', ok ? t('diagnosis.ok') : t('diagnosis.title')));
  if (!ok) {
    const list = element('ul');
    for (const finding of findings) {
      const count = Number.isSafeInteger(finding.count) ? ` (${finding.count})` : '',
        severity = diagnosisSeverity[finding.severity] ?? t('diagnosis.severity.info'),
        line = element('li', '', t('diagnosis.finding', { severity, action: finding.action }) + count);
      line.dataset.severity = finding.severity;
      line.dataset.code = finding.code;
      list.append(line);
    }
    box.append(list);
  }
  return box;
}
