// Кабинет: «Моменты стрима». Клипы создаёт бот (clips/{канал}/{время}), настройки лежат в channels/{канал}.
import { ref, onValue, set } from './fb.js';
import { ERR } from './errors.js';

const $ = (id) => document.getElementById(id);
function h(tag, props = {}, kids = []) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'text') n.textContent = v;
    else if (k === 'class') n.className = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v);
  }
  for (const c of [].concat(kids)) if (c) n.append(c);
  return n;
}

export const CLIP_ERR = {
  C101: 'Боту не хватает разрешения на клипы (clips:edit). Создайте токен бота заново с этим разрешением.',
  C102: 'Twitch не разрешил клип: у канала клипы выключены или ограничены, либо боту нужна роль модератора.',
  C103: 'Клип можно создать только во время эфира.',
  C104: 'Twitch не создал клип (неожиданный ответ).',
  C105: 'Слишком много запросов к Twitch, бот подождёт.',
  C106: 'Бот ещё не видел сообщений чата, не знает канал.',
  C107: 'Клип уже создаётся.',
  C108: 'Twitch не успел собрать клип.',
};
Object.assign(ERR, CLIP_ERR);

let ctx = () => ({ nick: null, isOwn: false });
let toast = () => {};
let saveSetting = async () => {};
let sub = null;
let gateSub = null;
let gateOpen = false;
let onGate = () => {};
let subState = null;
let forNick = null;
let clips = null;
let state = null;

export function initClips(opts) {
  ctx = opts.ctx; toast = opts.toast; saveSetting = opts.saveSetting; onGate = opts.onGate || (() => {});
  const bind = (id, key, conv) => $(id).addEventListener('change', async () => {
    const el = $(id);
    el.disabled = true;
    await saveSetting({ [key]: conv(el) }, 'Сохранено');
    el.disabled = false;
  });
  bind('clipMode', 'clipMode', (e) => e.value);
  bind('clipSens', 'clipSens', (e) => e.value);
  bind('clipLen', 'clipLen', (e) => Number(e.value));
  bind('clipChat', 'clipChat', (e) => e.checked);
  // Админ: открыть клипер всем стримерам (пока выключено, он работает только на каналах админов)
  $('clipOpenToggle').addEventListener('change', async () => {
    const box = $('clipOpenToggle');
    box.disabled = true;
    try { await set(ref(null, 'clipperOpen'), box.checked); toast(box.checked ? 'Автоклипер открыт всем' : 'Автоклипер снова только для админов'); } catch (e) { console.error(e); box.checked = gateOpen; toast('Не удалось сохранить'); }
    box.disabled = false;
  });
}

// Доступен ли раздел: всем после открытия, до этого только админам
export function clipsAvailable() { return gateOpen || ctx().isAdmin === true; }

function ensureGate() {
  if (gateSub) return;
  gateSub = onValue(ref(null, 'clipperOpen'), (snap) => {
    gateOpen = snap.val() === true;
    const box = $('clipOpenToggle');
    if (box) { box.checked = gateOpen; $('clipOpenLabel').textContent = gateOpen ? 'Открыт всем' : 'Только админы'; }
    const beta = $('clipBeta');
    if (beta) beta.hidden = gateOpen;
    onGate();
  }, () => { gateOpen = false; onGate(); });
}

export function resetClips() {
  try { sub?.(); } catch { /* */ }
  try { subState?.(); } catch { /* */ }
  try { gateSub?.(); } catch { /* */ }
  sub = subState = gateSub = null; gateOpen = false; forNick = null; clips = null; state = null;
}

// Показ настроек канала (вызывается при каждой перерисовке кабинета)
export function renderClipSettings(ch) {
  ensureGate();
  const mode = ch.clipMode || 'off';
  $('clipMode').value = mode;
  $('clipSens').value = ch.clipSens || 'mid';
  $('clipLen').value = String(ch.clipLen || 30);
  $('clipChat').checked = ch.clipChat === true;
  $('clipChatLabel').textContent = ch.clipChat === true ? 'Да' : 'Нет';
  $('clipAutoOpts').hidden = mode !== 'auto';
  const own = ctx().isOwn;
  for (const id of ['clipMode', 'clipSens', 'clipLen', 'clipChat']) $(id).disabled = !own;
}

export function clipModeText(ch) {
  return ch.clipMode === 'auto' ? 'авто' : ch.clipMode === 'manual' ? 'вручную' : 'выкл';
}

export function showClips() {
  const { nick } = ctx();
  if (!nick || forNick === nick) { render(); return; }
  resetClips();
  forNick = nick;
  sub = onValue(ref(null, `clips/${nick}`), (snap) => {
    if (forNick !== nick) return;
    const v = snap.val() || {};
    clips = Object.entries(v).filter(([, c]) => c && typeof c === 'object' && Number.isFinite(c.at)).map(([k, c]) => ({ ...c, key: k })).sort((a, b) => b.at - a.at);
    render();
  }, (e) => { console.error(e); clips = []; render(); });
  subState = onValue(ref(null, `clipState/${nick}`), (snap) => { if (forNick === nick) { state = snap.val() || null; render(); } }, () => { state = null; render(); });
  render();
}

const pad = (n) => String(n).padStart(2, '0');
function when(ms) {
  const d = new Date(ms);
  const today = new Date();
  const same = d.toDateString() === today.toDateString();
  return `${same ? '' : `${pad(d.getDate())}.${pad(d.getMonth() + 1)} `}${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function safeUrl(u, host) {
  try { const x = new URL(String(u)); return x.protocol === 'https:' && (!host || host.test(x.hostname)) ? x.href : ''; } catch { return ''; }
}

function render() {
  const list = $('clipList');
  if (!list) return;
  const { isOwn } = ctx();
  const err = $('clipErr');
  const code = state && typeof state.code === 'string' && CLIP_ERR[state.code] ? state.code : null;
  err.hidden = !code;
  if (code) {
    $('clipErrCode').textContent = code;
    $('clipErrText').textContent = CLIP_ERR[code];
    $('clipErrAt').textContent = state.at ? when(state.at) : '';
  }
  list.replaceChildren();
  $('clipEmpty').hidden = !(clips && clips.length === 0);
  $('clipCount').textContent = clips ? String(clips.length) : '…';
  for (const c of clips || []) {
    const url = safeUrl(c.url, /(^|\.)twitch\.tv$/);
    const thumb = safeUrl(c.thumb);
    const why = c.kind === 'cmd'
      ? h('span', { class: 'chip', text: c.by ? `✋ команда !clip · ${c.by}` : '✋ команда !clip' })
      : h('span', { class: 'chip hot', text: `🔥 ${c.n} сообщ. за 10 с · ${c.u} чел.` });
    const th = h('div', { class: 'clipthumb' }, [thumb ? h('img', { src: thumb, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' }) : null, h('span', { class: 'clipplay', text: '▶' }), h('span', { class: 'clipdur', text: `0:${pad(Math.round(c.len || 30))}` })]);
    const acts = h('div', { class: 'clipact' }, [
      url ? h('a', { class: 'btn primary small', href: url, target: '_blank', rel: 'noopener noreferrer', text: 'Открыть клип' }) : null,
      isOwn ? h('button', { class: 'btn small ghost danger', type: 'button', text: 'Удалить', onclick: async (e) => {
        e.currentTarget.disabled = true;
        try { await set(ref(null, `clips/${forNick}/${c.key}`), null); } catch (er) { console.error(er); toast('Не удалось удалить'); }
      } }) : null,
    ]);
    list.append(h('li', { class: 'clipitem' }, [th, h('div', { class: 'clipbody' }, [h('div', { class: 'clipt', text: when(c.at) }), h('div', { class: 'clipmeta' }, [why])]), acts]));
  }
}
