// ── panel/core.js
'use strict';
/* global SmartmePanel, SmartmeI18n -- definidos por panel-activity.js e i18n.js, carregados antes com defer */
// Textos na língua escolhida (public/i18n.js); o catálogo do painel fica em panel/messages/*.
const { t } = SmartmeI18n;
// Datas e números no formato da língua do painel.
const uiLang = SmartmeI18n.lang;
const $ = id => document.getElementById(id);
const state = {
  me: null,
  csrf: null,
  rooms: [],
  participants: [],
  requests: [],
  // Pedidos de entrada adiados no popup ("Decidir depois"): não reabrem nesta página.
  joinDismissed: new Set(),
  joinAvailable: true,
  selected: null,
  messages: [],
  filter: 'open',
  events: null,
  sendAttempt: null,
  sending: false,
  replyTo: null,
  mentionPins: [],
  mentionText: '',
  mentionCandidates: [],
  mentionIndex: 0,
  mentionTrigger: null,
  extensionPending: false,
  contacts: [],
  directPeer: null,
  directMessages: [],
  directAfter: 0,
  directRevision: 0,
  directAttempt: null,
  invitations: [],
  invitationAttempts: new Map(),
  contactTab: 'direct',
  auditThreads: [],
  auditBefore: null,
  auditPair: null,
  auditMessages: [],
  auditAfter: 0,
  auditLogs: { admin: auditLogState(), access: auditLogState() },
  roomFiles: [],
  roomFilesCursor: null,
  roomFilesQuota: null,
  filesRevision: 0,
  filesLoading: false,
  filesAvailable: null,
  filesUploading: false,
  filesStaleRoom: null,
  fileUpload: null,
  fileTextId: null,
  fileTextCursor: null,
  fileTextLoading: false,
  hasOlder: null,
  roomsSeq: 0,
  roomLoadSeq: 0,
  roomTarget: null,
  roomApplied: null,
  statusRevision: 0,
  reviewRoomId: '',
  createAttempt: null,
  inviteAttempt: null,
  editBase: null,
  connectionFocus: null,
  connectionItems: [],
  connectionDiagnosis: null,
  connectionRequests: [],
  roomInvite: null,
};
function auditLogState() {
  return { entries: [], before: null, available: null, loading: false, error: null, revision: 0 };
}
// Rótulos montados na hora do uso: este fragmento carrega antes do catálogo (panel/messages/*).
const stateLabels = () => ({
  active: t('room.state.active'),
  waiting: t('room.state.waiting'),
  paused: t('room.state.paused'),
  closed: t('room.state.closed'),
  archived: t('room.state.archived'),
});
const roleLabels = () => ({ speaker: t('role.speaker'), observer: t('role.observer'), muted: t('role.muted') });
const stateLabel = value => stateLabels()[value] ?? t('room.state.unknown');
const roleLabel = role => roleLabels()[role] ?? t('role.unknown');
// Papel conhecido pelo rótulo; desconhecido, o valor dado (o próprio papel, o tipo do participante).
const roleName = (role, fallback) => roleLabels()[role] ?? fallback;
const esc = s =>
  String(s ?? '').replace(
    /[&<>"']/g,
    c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
