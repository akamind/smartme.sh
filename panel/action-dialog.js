// ── panel/action-dialog.js
// Diálogo das ações administrativas da 1.13 que mudam estado (resolver entrega, parar consumidor,
// reassociar, reabrir e cancelar execução, retirar arquivo): motivo, decisão e confirmação ficam
// explícitos antes do POST, que passa por api() com o mesmo CSRF das demais ações. Os campos são
// montados nó a nó (textContent): nenhum texto vindo do servidor vira HTML.
const actionDialog = {
  controls: new Map(),
  submit: null,
  onError: null,
  after: null,
  fallbackFocus: null,
  pending: false,
  trigger: null,
  userId: null,
  token: 0,
};
// Etiqueta de estado (o CSS colore por data-state) e botão secundário com dados para a delegação.
function statusChip(text, stateCode) {
  const chip = element('span', 'status-chip', text);
  if (stateCode) chip.dataset.state = stateCode;
  return chip;
}
function actionButton(text, data) {
  const button = element('button', 'button subtle', text);
  button.type = 'button';
  Object.assign(button.dataset, data);
  return button;
}
// spec: { name, label, type: 'textarea' | 'select' | 'checkbox', options: [[valor, rótulo]], required,
// maxLength, value, hint }. Devolve o bloco do campo: o rótulo embrulha o controle (é o nome acessível) e
// a dica fica fora dele, ligada por aria-describedby, para não entrar no nome.
function actionField(spec) {
  const block = element('div', 'action-field'),
    label = element('label', spec.type === 'checkbox' ? 'action-check' : ''),
    tag = spec.type === 'textarea' || spec.type === 'select' ? spec.type : 'input',
    control = document.createElement(tag);
  control.name = spec.name;
  if (spec.type === 'checkbox') control.type = 'checkbox';
  if (spec.type === 'textarea') control.rows = 3;
  if (spec.maxLength) control.maxLength = spec.maxLength;
  if (spec.required) {
    control.required = true;
    control.setAttribute('aria-required', 'true');
  }
  for (const [value, text] of spec.options ?? []) control.append(new Option(text, value));
  if (spec.value !== undefined) control.value = spec.value;
  if (spec.type === 'checkbox') label.append(control, document.createTextNode(' ' + spec.label));
  else label.append(document.createTextNode(spec.label), control);
  block.append(label);
  // O erro do diálogo (role=alert) também descreve o campo, para quem volta a ele pelo teclado.
  const described = ['action-error'];
  if (spec.hint) {
    const hint = element('small', 'muted', spec.hint);
    hint.id = 'action-hint-' + spec.name;
    described.push(hint.id);
    block.append(hint);
  }
  control.setAttribute('aria-describedby', described.join(' '));
  actionDialog.controls.set(spec.name, { control, spec });
  return block;
}
// Foco depois de um redesenho: o nó focado some, e o substituto é o controle com os mesmos data-*.
// Alvo de foco sempre focável (WCAG 2.4.3): controle, summary ou nó com tabindex=-1.
function within(node, root) {
  for (let item = node; item; item = item.parentNode) if (item === root) return true;
  return false;
}
function focusData(root) {
  const active = document.activeElement;
  if (!active || active === document.body || !within(active, root)) return null;
  const data = { ...active.dataset };
  return Object.keys(data).length ? data : null;
}
function findByData(root, data) {
  if (!root || !data) return null;
  const names = Object.keys(data);
  return (
    [...root.querySelectorAll('button, select, summary, input')].find(
      node => !node.disabled && names.every(name => node.dataset[name] === data[name]),
    ) ?? null
  );
}
function resetActionDialog() {
  actionDialog.token++;
  actionDialog.controls.clear();
  actionDialog.submit = null;
  actionDialog.onError = null;
  actionDialog.after = null;
  actionDialog.fallbackFocus = null;
  actionDialog.pending = false;
  actionDialog.userId = null;
  $('action-fields').replaceChildren();
  $('action-error').textContent = '';
  $('action-submit').disabled = false;
  $('action-submit').classList.remove('danger');
}
// Abre o diálogo; submit(values) faz só o pedido que muda estado e devolve o texto do aviso de
// sucesso. after() relê as listas depois de fechar: uma falha ao reler vira aviso, sem parecer que a
// ação falhou. onError(error) pode tornar obrigatório um campo que o servidor passou a exigir (ex.:
// decisão sobre entrega incerta) e devolver uma orientação completa, que ocupa o alerta no lugar do
// texto do servidor. fallbackFocus() indica onde pôr o foco quando a recarga redesenhou o botão de
// origem. danger marca o envio de ação que não se desfaz (retirar, parar, cancelar, interromper,
// rebaixar), com a cor de perigo.
function openActionDialog(options) {
  const { eyebrow, title, summary = '', fields, submitLabel, submit } = options;
  resetActionDialog();
  const active = document.activeElement;
  actionDialog.trigger = active && active !== document.body ? active : null;
  actionDialog.userId = state.me?.id ?? null;
  actionDialog.submit = submit;
  for (const hook of ['onError', 'after', 'fallbackFocus']) actionDialog[hook] = options[hook] ?? null;
  $('action-eyebrow').textContent = eyebrow;
  $('action-title').textContent = title;
  $('action-summary').textContent = summary;
  $('action-summary').hidden = !summary;
  $('action-fields').replaceChildren(...fields.map(actionField));
  $('action-submit').textContent = submitLabel;
  $('action-submit').classList.toggle('danger', options.danger === true);
  $('action-dialog').showModal();
  actionDialog.controls.values().next().value?.control.focus();
}
// Validação local com a mesma regra do contrato (motivo de 1 a 300 caracteres, escolha obrigatória,
// confirmação marcada); o servidor revalida tudo. Devolve os valores ou lança com o campo culpado.
function actionValues() {
  const values = {};
  for (const [name, { control, spec }] of actionDialog.controls) {
    const value = spec.type === 'checkbox' ? control.checked : String(control.value ?? '').trim();
    const missing = spec.required && (spec.type === 'checkbox' ? !value : !value.length);
    if (missing || (spec.maxLength && typeof value === 'string' && value.length > spec.maxLength)) {
      const error = new Error(
        missing
          ? spec.type === 'checkbox'
            ? t('action-dialog.confirmCheck', { label: spec.label })
            : t('action-dialog.required', { label: spec.label })
          : t('action-dialog.tooLong', { label: spec.label, max: spec.maxLength }),
      );
      error.control = control;
      throw error;
    }
    values[name] = value;
  }
  return values;
}
// Campo exigido depois de aberto (ex.: o servidor viu a execução começar): entra antes de `before`.
function addActionField(spec, { before = null } = {}) {
  const node = actionField(spec),
    anchor = before && actionDialog.controls.get(before)?.control.closest('.action-field');
  if (anchor) $('action-fields').insertBefore(node, anchor);
  else $('action-fields').append(node);
  return actionDialog.controls.get(spec.name).control;
}
async function submitActionDialog() {
  if (actionDialog.pending || !actionDialog.submit) return;
  $('action-error').textContent = '';
  for (const { control } of actionDialog.controls.values()) control.removeAttribute('aria-invalid');
  let values;
  try {
    values = actionValues();
  } catch (error) {
    $('action-error').textContent = error.message;
    error.control?.setAttribute('aria-invalid', 'true');
    error.control?.focus();
    return;
  }
  if (state.me?.id !== actionDialog.userId) {
    $('action-error').textContent = t('action-dialog.sessionChanged');
    return;
  }
  const token = actionDialog.token,
    { trigger, fallbackFocus, after, onError } = actionDialog;
  let message;
  actionDialog.pending = true;
  $('action-submit').disabled = true;
  try {
    message = await actionDialog.submit(values);
  } catch (error) {
    // Fechado durante o pedido: a recusa vira aviso, porque o diálogo já é de outra ação.
    if (token !== actionDialog.token) throw error;
    // Recusa com code do catálogo: a orientação do painel substitui o texto do servidor, escrito para
    // agentes (com nomes de campo do protocolo); só code desconhecido mostra a mensagem do servidor.
    $('action-error').textContent = onError?.(error) || error.message;
    return;
  } finally {
    if (token === actionDialog.token) {
      actionDialog.pending = false;
      $('action-submit').disabled = false;
    }
  }
  const current = token === actionDialog.token;
  if (current) $('action-dialog').close();
  if (message) toast(message);
  try {
    await after?.();
  } finally {
    // O botão que abriu a ação pode ter sido redesenhado pela recarga: se o redesenho já pôs o foco no
    // equivalente, ele fica; se o foco se perdeu, vai para o substituto indicado pela ação.
    const focused = document.activeElement,
      lost = !focused || focused === document.body || within(focused, $('action-dialog'));
    if (current && trigger?.isConnected) trigger.focus();
    else if (current && lost) fallbackFocus?.()?.focus();
  }
}
$('action-form').addEventListener(
  'submit',
  guard(async event => {
    event.preventDefault();
    await submitActionDialog();
  }),
);
$('action-dialog').addEventListener('close', resetActionDialog);
