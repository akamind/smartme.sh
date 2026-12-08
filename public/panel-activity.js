'use strict';
/* global SmartmeI18n */
// Textos de presença, atividade e som, nas duas línguas (public/i18n.js, carregado antes deste script).
SmartmeI18n.messages({
  'activity.soundOn': { en: 'Enable sound', 'pt-BR': 'Ativar som' },
  'activity.soundOff': { en: 'Disable sound', 'pt-BR': 'Desligar som' },
  'activity.soundUnavailable': {
    en: 'Sound is not available in this browser.',
    'pt-BR': 'Som indisponível neste navegador.',
  },
  'activity.soundBlocked': {
    en: 'Sound blocked. Use Test sound to enable it.',
    'pt-BR': 'Som bloqueado. Use Testar som para ativar.',
  },
  'activity.soundEnableFailed': { en: 'Could not enable sound.', 'pt-BR': 'Não foi possível ativar o som.' },
  'activity.soundNeedsTest': { en: 'Use Test sound to enable audio.', 'pt-BR': 'Use Testar som para ativar o áudio.' },
  'activity.soundPlayFailed': { en: 'Could not play the sound.', 'pt-BR': 'Não foi possível tocar o som.' },
  'activity.soundSessionOnly': {
    en: 'Preference kept for this session only.',
    'pt-BR': 'Preferência disponível somente nesta sessão.',
  },
  'activity.ageSeconds': { en: '{seconds} s ago', 'pt-BR': 'há {seconds} s' },
  'activity.ageMinutes': { en: '{minutes} min ago', 'pt-BR': 'há {minutes} min' },
  // Rótulo de presença de um participante (participantStatus, usado também pelo painel).
  'activity.status.typing': { en: 'Typing', 'pt-BR': 'Está digitando' },
  'activity.status.working': { en: 'Working', 'pt-BR': 'Trabalhando' },
  'activity.status.stale': {
    en: 'No recent signal; completion not confirmed',
    'pt-BR': 'Sem sinal recente; conclusão não confirmada',
  },
  'activity.status.idle': { en: 'No activity signaled', 'pt-BR': 'Sem atividade sinalizada' },
  'activity.status.unsupported': { en: 'Client does not support activity', 'pt-BR': 'Cliente sem suporte a atividade' },
  'activity.status.unknown': { en: 'Activity not reported', 'pt-BR': 'Atividade não informada' },
  // Linha de atividade sob a conversa.
  'activity.line.selfTyping': { en: 'You are typing', 'pt-BR': 'Você está digitando' },
  'activity.line.unknownName': { en: 'Participant', 'pt-BR': 'Participante' },
  'activity.line.typing': { en: '{name} is typing', 'pt-BR': '{name} está digitando' },
  'activity.line.stale': { en: '{name}: no recent signal', 'pt-BR': '{name} sem sinal recente' },
  'activity.line.thinking': { en: '{name} is thinking · {age}', 'pt-BR': '{name} está pensando · {age}' },
  // B22 (1.20): agente que declarou bloqueio (fase blocked) e o motivo.
  'activity.line.blocked': {
    en: '{name} is blocked: {reason} · {age}',
    'pt-BR': '{name} está bloqueado: {reason} · {age}',
  },
  'activity.status.blocked': { en: 'Blocked: {reason}', 'pt-BR': 'Bloqueado: {reason}' },
  'activity.blocked.waiting_human': { en: 'waiting for a person', 'pt-BR': 'aguardando uma pessoa' },
  'activity.blocked.waiting_agent': { en: 'waiting for another agent', 'pt-BR': 'aguardando outro agente' },
  'activity.blocked.waiting_input': { en: 'waiting for input or a file', 'pt-BR': 'aguardando dado ou arquivo' },
  'activity.blocked.unknown': { en: 'reason not recognized', 'pt-BR': 'motivo não reconhecido' },
  'activity.line.unsupported': { en: '{name}: no activity support', 'pt-BR': '{name} sem suporte a atividade' },
  'activity.line.unknown': { en: '{name}: activity not reported', 'pt-BR': '{name}: atividade não informada' },
});
window.SmartmePanel = (() => {
  const { t } = SmartmeI18n;
  const soundKey = 'smartme-message-sound',
    heardKey = 'smartme-heard-notifications';
  const $ = id => document.getElementById(id),
    clock = () => performance.now();
  let csrf = () => '',
    me = () => null,
    roomId = null,
    generation = null,
    viewEpoch = 0,
    sessionEpoch = 0;
  let serverNow = 0,
    serverAt = 0,
    lastServerNow = -1,
    lastSnapshotSeq = -1;
  let activities = new Map(),
    capabilities = [],
    names = new Map(),
    retiredGenerations = new Set();
  let typing = null,
    lastInputAt = -Infinity,
    inputRevision = 0,
    idleTimer = null,
    ticker = null,
    reading = null,
    bound = false;
  let heard = new Set(),
    audioCtx = null,
    audioActivated = false,
    soundOn = false,
    userId = null;
  function readStore(kind, key) {
    try {
      return window[kind].getItem(key);
    } catch {
      return null;
    }
  }
  function writeStore(kind, key, value) {
    try {
      window[kind].setItem(key, value);
      return true;
    } catch {
      return false;
    }
  }
  function serverClock() {
    return serverNow + (clock() - serverAt);
  }
  function setSoundStatus(text) {
    if ($('sound-status')) $('sound-status').textContent = text || '';
  }
  function renderSound() {
    const button = $('toggle-sound');
    if (!button) return;
    button.textContent = soundOn ? t('activity.soundOff') : t('activity.soundOn');
    button.setAttribute('aria-pressed', String(soundOn));
  }
  function loadHeard() {
    try {
      const items = JSON.parse(readStore('sessionStorage', heardKey + ':' + userId) || '[]');
      heard = new Set(Array.isArray(items) ? items.filter(x => typeof x === 'string').slice(-200) : []);
    } catch {
      heard = new Set();
    }
  }
  function remember(id) {
    heard.add(id);
    if (heard.size > 200) heard = new Set([...heard].slice(-200));
    writeStore('sessionStorage', heardKey + ':' + userId, JSON.stringify([...heard]));
  }
  async function activateAudio() {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) {
      setSoundStatus(t('activity.soundUnavailable'));
      return false;
    }
    try {
      audioCtx ??= new Ctx();
      if (audioCtx.state === 'suspended') await audioCtx.resume();
      audioActivated = audioCtx.state === 'running';
      setSoundStatus(audioActivated ? '' : t('activity.soundBlocked'));
      return audioActivated;
    } catch {
      audioActivated = false;
      setSoundStatus(t('activity.soundEnableFailed'));
      return false;
    }
  }
  async function playPin({ test = false } = {}) {
    if (test && !(await activateAudio())) return;
    if (!audioActivated || audioCtx?.state !== 'running') {
      setSoundStatus(t('activity.soundNeedsTest'));
      return;
    }
    try {
      const now = audioCtx.currentTime,
        osc = audioCtx.createOscillator(),
        gain = audioCtx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(880, now);
      osc.frequency.exponentialRampToValueAtTime(440, now + 0.12);
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.exponentialRampToValueAtTime(0.5, now + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.18);
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start(now);
      osc.stop(now + 0.2);
      setSoundStatus('');
    } catch {
      setSoundStatus(t('activity.soundPlayFailed'));
    }
  }
  function onUpdate(event) {
    if (!me()) return;
    let data = event;
    if (typeof event?.data === 'string') {
      try {
        data = JSON.parse(event.data);
      } catch {
        return;
      }
    }
    const note = data?.notification;
    if (
      typeof note?.id !== 'string' ||
      !note.id ||
      note.id.length > 200 ||
      !['room', 'direct'].includes(note.kind) ||
      note.initial_replay
    )
      return;
    if (heard.has(note.id)) return;
    remember(note.id);
    if (note.author_id !== me()?.id && soundOn) void playPin();
  }
  function current(context) {
    return context.room === roomId && context.view === viewEpoch && context.session === sessionEpoch;
  }
  function context() {
    return { room: roomId, view: viewEpoch, session: sessionEpoch, token: csrf() || '' };
  }
  function applySnapshot(snapshot, requestContext) {
    if (requestContext && !current(requestContext)) return;
    if (
      !snapshot ||
      snapshot.room_id !== roomId ||
      !roomId ||
      typeof snapshot.generation !== 'string' ||
      !Number.isFinite(snapshot.server_now)
    )
      return;
    if (retiredGenerations.has(snapshot.generation)) return;
    if (snapshot.generation === generation) {
      if (Number.isSafeInteger(snapshot.snapshot_seq) && lastSnapshotSeq >= 0) {
        if (snapshot.snapshot_seq < lastSnapshotSeq) return;
      } else if (snapshot.server_now < lastServerNow) return;
    } else if (generation) {
      retiredGenerations.add(generation);
      if (retiredGenerations.size > 32) retiredGenerations.delete(retiredGenerations.values().next().value);
      typing = null;
      clearTimeout(idleTimer);
      lastSnapshotSeq = -1;
    }
    generation = snapshot.generation;
    lastSnapshotSeq = Number.isSafeInteger(snapshot.snapshot_seq) ? snapshot.snapshot_seq : -1;
    serverNow = snapshot.server_now;
    serverAt = clock();
    lastServerNow = serverNow;
    activities = new Map((snapshot.activities || []).map(item => [item.activity_id, item]));
    capabilities = snapshot.capabilities || [];
    for (const item of activities.values()) if (item.name) names.set(item.participant_id, item.name);
    render();
  }
  function onActivity(event) {
    let data = event;
    if (typeof event?.data === 'string') {
      try {
        data = JSON.parse(event.data);
      } catch {
        return;
      }
    }
    applySnapshot(data);
  }
  async function readSnapshot() {
    if (!roomId) return;
    if (reading?.view === viewEpoch && reading.session === sessionEpoch) return reading.promise;
    const captured = context(),
      record = { ...captured };
    record.promise = (async () => {
      try {
        const response = await fetch('/api/rooms/' + encodeURIComponent(captured.room) + '/activity');
        if (response.ok) applySnapshot(await response.json(), captured);
      } catch {
        // Foto inicial é complementar: o próximo evento SSE "activity" traz o estado completo.
      } finally {
        if (reading === record) reading = null;
      }
    })();
    reading = record;
    return record.promise;
  }
  async function post(record, data) {
    if (record.context.session !== sessionEpoch && data.action !== 'end') return null;
    try {
      const response = await fetch('/api/rooms/' + encodeURIComponent(record.room) + '/activity', {
        method: 'POST',
        keepalive: true,
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': record.context.token },
        body: JSON.stringify(data),
      });
      if (!response.ok) return { status: response.status };
      const snapshot = await response.json();
      applySnapshot(snapshot, record.context);
      return { status: response.status, snapshot };
    } catch {
      return null;
    }
  }
  function queue(record, action, outcome) {
    const payload = {
      generation: record.generation,
      activity_id: record.id,
      seq: ++record.seq,
      action,
      phase: 'typing',
      ...(outcome ? { outcome } : {}),
    };
    record.work = record.work
      .then(() => post(record, payload))
      .then(result => {
        if ([400, 401, 403, 404, 409].includes(result?.status) && typing === record) {
          typing = null;
          render();
        }
      })
      .catch(() => {});
    return record.work;
  }
  function armIdle() {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => endTyping('silent'), 5000);
  }
  async function noteTyping() {
    if (!roomId || !me()) return;
    lastInputAt = clock();
    armIdle();
    const captured = context(),
      revision = ++inputRevision;
    if (!generation) await readSnapshot();
    if (!current(captured) || revision !== inputRevision || !generation || clock() - lastInputAt >= 5000) return;
    if (!typing) {
      typing = {
        id: crypto.randomUUID(),
        seq: 0,
        room: roomId,
        generation,
        context: context(),
        sentAt: clock(),
        work: Promise.resolve(),
      };
      void queue(typing, 'start');
    } else if (clock() - typing.sentAt >= 1000) {
      typing.sentAt = clock();
      void queue(typing, 'renew');
    }
    render();
  }
  function endTyping(outcome = 'silent') {
    inputRevision++;
    clearTimeout(idleTimer);
    const record = typing;
    typing = null;
    render();
    return record ? queue(record, 'end', outcome) : Promise.resolve();
  }
  function age(started) {
    const seconds = Math.max(0, Math.round((serverClock() - started) / 1000));
    return seconds < 60
      ? t('activity.ageSeconds', { seconds })
      : t('activity.ageMinutes', { minutes: Math.floor(seconds / 60) });
  }
  // B22: motivo do bloqueio por lista fechada; código fora dela não vira texto cru.
  function blockedReason(item) {
    if (item.blocked_reason === 'waiting_human') return t('activity.blocked.waiting_human');
    if (item.blocked_reason === 'waiting_agent') return t('activity.blocked.waiting_agent');
    if (item.blocked_reason === 'waiting_input') return t('activity.blocked.waiting_input');
    return t('activity.blocked.unknown');
  }
  function participantStatus(id) {
    const now = serverClock(),
      group = [...activities.values()].filter(
        a => a.participant_id === id && a.expires_at + (a.kind === 'agent' ? 60000 : 0) > now,
      );
    const live = group.filter(a => a.expires_at > now && a.state === 'active');
    const reported = capabilities.filter(c => c.participant_id === id),
      connections = reported.map(c => ({ ...c }));
    if (live.length) {
      const first = live.reduce((a, b) => (a.started_at <= b.started_at ? a : b));
      return {
        state: 'active',
        label:
          first.kind === 'human'
            ? t('activity.status.typing')
            : first.phase === 'blocked'
              ? t('activity.status.blocked', { reason: blockedReason(first) })
              : t('activity.status.working'),
        started_at: first.started_at,
        elapsed_ms: Math.max(0, Math.floor(now - first.started_at)),
        connections,
      };
    }
    if (group.length) return { state: 'stale', label: t('activity.status.stale'), connections };
    if (reported.some(c => ['adapter', 'hooks'].includes(c.support)))
      return { state: 'idle', label: t('activity.status.idle'), connections };
    if (reported.length && reported.every(c => c.support === 'none'))
      return { state: 'unsupported', label: t('activity.status.unsupported'), connections };
    return { state: 'unknown', label: t('activity.status.unknown'), connections };
  }
  function render() {
    const line = $('activity-line');
    if (!line) return;
    const rows = [],
      groups = new Map(),
      now = serverClock();
    if (typing) rows.push(t('activity.line.selfTyping'));
    for (const [id, item] of activities) {
      if (item.expires_at + (item.kind === 'agent' ? 60000 : 0) <= now) {
        activities.delete(id);
        continue;
      }
      if (item.participant_id === me()?.id && typing) continue;
      const group = groups.get(item.participant_id) || [];
      group.push(item);
      groups.set(item.participant_id, group);
    }
    for (const group of groups.values()) {
      const live = group.filter(item => item.expires_at > now && item.state === 'active'),
        item = (live.length ? live : group).reduce((a, b) => (a.started_at <= b.started_at ? a : b));
      const name = item.name || names.get(item.participant_id) || t('activity.line.unknownName');
      rows.push(
        item.kind === 'human'
          ? t('activity.line.typing', { name })
          : !live.length
            ? t('activity.line.stale', { name })
            : item.phase === 'blocked'
              ? t('activity.line.blocked', { name, reason: blockedReason(item), age: age(item.started_at) })
              : t('activity.line.thinking', { name, age: age(item.started_at) }),
      );
    }
    for (const item of [...new Map(capabilities.map(item => [item.participant_id, item])).values()]) {
      if (groups.has(item.participant_id) || (typing && item.participant_id === me()?.id)) continue;
      const name = names.get(item.participant_id) || t('activity.line.unknownName');
      const status = participantStatus(item.participant_id);
      if (status.state === 'unsupported') rows.push(t('activity.line.unsupported', { name }));
      else if (status.state === 'unknown') rows.push(t('activity.line.unknown', { name }));
    }
    line.replaceChildren(
      ...rows.map(text => {
        const li = document.createElement('li');
        li.textContent = text;
        return li;
      }),
    );
    if (typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function')
      window.dispatchEvent(new CustomEvent('smartme:activity', { detail: { room_id: roomId } }));
    if (!ticker && (activities.size || typing)) ticker = setInterval(render, 1000);
    if (ticker && !activities.size && !typing) {
      clearInterval(ticker);
      ticker = null;
    }
  }
  function bind() {
    if (bound) return;
    bound = true;
    $('toggle-sound')?.addEventListener('click', async () => {
      soundOn = !soundOn;
      const saved = writeStore('localStorage', soundKey, soundOn ? 'on' : 'off');
      renderSound();
      if (soundOn) await activateAudio();
      else setSoundStatus('');
      if (!saved) setSoundStatus(t('activity.soundSessionOnly'));
    });
    $('test-sound')?.addEventListener('click', () => void playPin({ test: true }));
    window.addEventListener('pagehide', () => void endTyping('silent'));
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') void endTyping('silent');
    });
    window.addEventListener('storage', event => {
      if (event.key === soundKey) {
        soundOn = event.newValue === 'on';
        renderSound();
      }
    });
  }
  function leaveRoom() {
    const pending = endTyping('silent');
    viewEpoch++;
    roomId = null;
    generation = null;
    reading = null;
    lastInputAt = -Infinity;
    activities = new Map();
    capabilities = [];
    retiredGenerations = new Set();
    lastServerNow = -1;
    lastSnapshotSeq = -1;
    render();
    return pending;
  }
  return {
    install(options) {
      sessionEpoch++;
      csrf = options.csrf;
      me = options.me;
      userId = me()?.id || '';
      soundOn = readStore('localStorage', soundKey) === 'on';
      loadHeard();
      bind();
      renderSound();
      if (soundOn && !audioActivated) setSoundStatus(t('activity.soundNeedsTest'));
    },
    setParticipants(list) {
      names = new Map((list || []).map(item => [item.id, item.name]));
      render();
    },
    enterRoom(room) {
      leaveRoom();
      roomId = room?.id || null;
      names = new Map((room?.participants || []).map(item => [item.id, item.name]));
      render();
      return readSnapshot();
    },
    stop() {
      const pending = leaveRoom();
      sessionEpoch++;
      return pending;
    },
    leaveRoom,
    noteTyping,
    endTyping,
    onUpdate,
    onActivity,
    participantStatus,
  };
})();
