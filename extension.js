import { config } from './config.js';
import { initApi, apiBases } from './fb.js';

initApi([config.apiUrl, ...(config.apiUrls || [])]);

const API_TIMEOUT_MS = 5000;
const TWITCH_CONTEXT_TIMEOUT_MS = 10000;
const $ = (id) => document.getElementById(id);
let channelId = '';
let viewerRole = 'viewer';
let currentData = null;
let lastAttemptedChannelId = '';
let loadingChannelId = '';
let loadGeneration = 0;
let contextTimeoutId = null;
let followerCursors = [''];
let followerPageIndex = 0;
let followerLoadGeneration = 0;

function setStatus(text, error = false) {
  $('status').textContent = text || '';
  $('status').classList.toggle('error', error);
}

async function request(path, init) {
  let lastError = 'network';
  for (const base of apiBases()) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), API_TIMEOUT_MS);
    try {
      const response = await fetch(`${base}${path}`, { cache: 'no-store', ...init, signal: controller.signal });
      const body = await response.json().catch(() => ({}));
      if (response.ok) return body;
      lastError = body.error || `http_${response.status}`;
      if (response.status < 500 && response.status !== 429) return { error: lastError };
    } catch (e) {
      lastError = e?.name === 'AbortError' ? 'timeout' : 'network';
    } finally {
      clearTimeout(timeoutId);
    }
  }
  return { error: lastError };
}

function formatTime(seconds) {
  let n = Math.max(0, Math.floor(Number(seconds) || 0));
  const years = Math.floor(n / 31536000); n %= 31536000;
  const days = Math.floor(n / 86400); n %= 86400;
  const hours = Math.floor(n / 3600); n %= 3600;
  const minutes = Math.floor(n / 60);
  const parts = [];
  if (years) parts.push(`${years} г.`);
  if (days) parts.push(`${days} д.`);
  if (hours) parts.push(`${hours} ч.`);
  if (minutes && parts.length < 2) parts.push(`${minutes} мин.`);
  if (!parts.length) parts.push('< 1 мин.');
  return parts.slice(0, 2).join(' ');
}

function renderFollowers(rows) {
  const list = $('followerList');
  list.replaceChildren(...rows.map((row) => {
    const item = document.createElement('li');
    const main = document.createElement('div');
    main.className = 'follower-main';
    const identity = document.createElement('div');
    identity.className = 'follower-identity';
    const displayName = String(row.user_name || row.user_login || '');
    const avatar = document.createElement('span');
    avatar.className = 'follower-avatar';
    avatar.textContent = displayName.slice(0, 1).toUpperCase() || '?';
    avatar.setAttribute('aria-hidden', 'true');
    const user = document.createElement('span');
    user.className = 'viewer';
    user.textContent = displayName || 'Неизвестный пользователь';
    user.setAttribute('translate', 'no');
    const duration = document.createElement('span');
    duration.className = 'duration';
    const followedAt = new Date(row.followed_at);
    duration.textContent = Number.isNaN(followedAt.getTime())
      ? 'Стаж неизвестен'
      : `Стаж: ${formatTime((Date.now() - followedAt.getTime()) / 1000)}`;
    const date = document.createElement('small');
    date.className = 'follower-date';
    date.textContent = Number.isNaN(followedAt.getTime())
      ? 'Дата подписки недоступна'
      : `Подписан: ${followedAt.toLocaleDateString('ru-RU', { year: 'numeric', month: 'long', day: 'numeric' })}`;
    identity.append(avatar, user);
    main.append(identity, duration);
    item.append(main, date);
    return item;
  }));
}

function setFollowersMessage(message, error = false) {
  $('followersStatus').textContent = message;
  $('followersStatus').classList.toggle('error', error);
}

async function loadFollowersPage(pageIndex = 0, reset = false) {
  if (!currentData || !channelId) return;
  if (reset) {
    followerCursors = [''];
    pageIndex = 0;
  }
  if (pageIndex < 0 || pageIndex >= followerCursors.length) return;
  followerPageIndex = pageIndex;
  const generation = ++followerLoadGeneration;
  const cursor = followerCursors[pageIndex];
  const params = new URLSearchParams({ channelId, first: '50' });
  if (cursor) params.set('after', cursor);
  $('previousFollowers').disabled = true;
  $('nextFollowers').disabled = true;
  $('followerPage').textContent = `Страница ${pageIndex + 1}`;
  setFollowersMessage('Загружаем список фолловеров…');
  $('followHelp').textContent = '';
  $('connectBtn').hidden = true;
  $('authLink').hidden = true;
  try {
    const result = await request(`/followers/list?${params}`);
    if (generation !== followerLoadGeneration) return;
    if (result.error) {
      const needsConnect = ['notconnected', 'revoked', 'scope'].includes(result.error);
      $('followHelp').textContent = needsConnect
        ? result.error === 'scope'
          ? 'Владелец канала должен повторно подключить Twitch и выдать разрешение на чтение фолловеров.'
          : 'Владелец канала должен подключить Twitch, чтобы зрители могли видеть список фолловеров.'
        : result.error === 'noconfig'
          ? 'Список фолловеров пока не настроен на сервере.'
          : 'Не удалось загрузить список фолловеров. Попробуйте обновить позже.';
      $('connectBtn').hidden = !(needsConnect && viewerRole === 'broadcaster');
      setFollowersMessage('', Boolean(!needsConnect && result.error !== 'noconfig'));
      $('followerList').replaceChildren();
      $('previousFollowers').disabled = pageIndex === 0;
      return;
    }
    const rows = Array.isArray(result.data) ? result.data : [];
    renderFollowers(rows);
    const nextCursor = String(result.pagination?.cursor || '');
    if (nextCursor) followerCursors[pageIndex + 1] = nextCursor;
    else followerCursors.length = pageIndex + 1;
    $('previousFollowers').disabled = pageIndex === 0;
    $('nextFollowers').disabled = !nextCursor;
    setFollowersMessage(rows.length ? '' : 'Пока нет фолловеров.');
  } catch {
    if (generation === followerLoadGeneration) {
      $('followerList').replaceChildren();
      setFollowersMessage('Не удалось загрузить список фолловеров. Проверьте подключение и попробуйте ещё раз.', true);
    }
  } finally {
    if (generation === followerLoadGeneration) {
      $('previousFollowers').disabled = pageIndex === 0;
      $('nextFollowers').disabled = !followerCursors[pageIndex + 1];
    }
  }
}

function makeEl(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

const formatCount = (n) => `${Math.max(0, Math.floor(Number(n) || 0)).toLocaleString('ru-RU')}`;

// Что показывает общая страница рейтинга. Сервер в /extension-data может отдавать:
//   chatTime, chatTimeWeek, chatTimeMonth        — [{ user, timeSec }]
//   chatMessages, chatMessagesWeek, chatMessagesMonth — [{ user, count }]
// Если какого-то списка нет, этот период на панели недоступен (кнопка серая).
const METRICS = {
  time: {
    kicker: 'АКТИВНОСТЬ СООБЩЕСТВА',
    title: 'Больше всего времени в чате',
    sub: 'Время считается, пока канал в эфире и зритель активен в чате.',
    keys: { all: 'chatTime', week: 'chatTimeWeek', month: 'chatTimeMonth' },
    value: (row) => Number(row.timeSec) || 0,
    format: formatTime,
    totalLabel: 'Время топа',
    countLabel: 'Зрителей',
  },
  messages: {
    kicker: 'ГОВОРЛИВЫЕ ЗРИТЕЛИ',
    title: 'Больше всего сообщений',
    sub: 'Считаются сообщения в чате, которые бот видел во время эфира.',
    keys: { all: 'chatMessages', week: 'chatMessagesWeek', month: 'chatMessagesMonth' },
    value: (row) => Number(row.count) || 0,
    format: (n) => `${formatCount(n)} сообщ.`,
    totalLabel: 'Сообщений',
    countLabel: 'Зрителей',
  },
};
let boardMetric = 'time';
let boardPeriod = 'all';

// Список строк для метрики и периода: отсортированный по убыванию массив или null, если сервер не прислал.
function boardRows() {
  const metric = METRICS[boardMetric];
  const raw = currentData && currentData[metric.keys[boardPeriod]];
  if (!Array.isArray(raw)) return null;
  return raw.filter((row) => row && row.user).sort((a, b) => metric.value(b) - metric.value(a));
}

// Карточка трёх лидеров: серебро слева, золото по центру, бронза справа (расстановку делает CSS по классу place-N).
function makePodiumSlot(row, place, metric) {
  const slot = makeEl('div', `pod-slot place-${place}`);
  const name = String(row.user || '');
  const avatar = makeEl('span', 'pod-avatar', name.slice(0, 1).toUpperCase() || '?');
  avatar.setAttribute('aria-hidden', 'true');
  const user = makeEl('span', 'pod-name', name);
  user.setAttribute('translate', 'no');
  const time = makeEl('span', 'pod-time', metric.format(metric.value(row)));
  const base = makeEl('span', 'pod-base', String(place));
  base.setAttribute('aria-label', `${place} место`);
  slot.append(avatar, user, time, base);
  return slot;
}

function makeLeaderItem(row, place, maxValue, metric) {
  const li = makeEl('li');
  const user = makeEl('span', 'viewer', String(row.user || ''));
  user.setAttribute('translate', 'no');
  li.append(makeEl('span', 'place', String(place)), user, makeEl('span', 'duration', metric.format(metric.value(row))));
  const share = maxValue > 0 ? Math.max(2, Math.min(100, Math.round((metric.value(row) / maxValue) * 100))) : 0;
  li.style.setProperty('--w', `${share}%`);
  return li;
}

function renderBoard() {
  if (!currentData) return;
  const metric = METRICS[boardMetric];
  $('boardKicker').textContent = metric.kicker;
  $('boardTitle').textContent = metric.title;
  $('boardSub').textContent = metric.sub;
  $('statCountLabel').textContent = metric.countLabel;
  $('statTotalLabel').textContent = metric.totalLabel;
  document.querySelectorAll('#periods button').forEach((button) => {
    const period = button.dataset.period;
    const has = Array.isArray(currentData[metric.keys[period]]);
    button.classList.toggle('active', period === boardPeriod);
    button.disabled = period !== 'all' && !has;
    button.title = button.disabled ? 'Для этого периода пока нет данных' : '';
  });

  const rows = boardRows();
  const list = rows || [];
  const query = $('boardSearch').value.trim().toLowerCase();
  const maxValue = list.reduce((max, row) => Math.max(max, metric.value(row)), 0);
  const ranked = list.map((row, i) => ({ row, place: i + 1 }));
  const searching = query.length > 0;
  const top = searching ? [] : ranked.slice(0, 3);
  const rest = searching
    ? ranked.filter((item) => String(item.row.user || '').toLowerCase().includes(query))
    : ranked.slice(3);

  const total = list.reduce((sum, row) => sum + metric.value(row), 0);
  $('boardSummary').hidden = !list.length;
  $('statCount').textContent = String(list.length);
  $('statTotal').textContent = boardMetric === 'time' ? formatTime(total) : formatCount(total);
  $('statLeader').textContent = list.length ? String(list[0].user || '') : '—';
  $('boardSearchWrap').hidden = list.length <= 3;

  $('podium').replaceChildren(...top.map((item) => makePodiumSlot(item.row, item.place, metric)));
  const items = rest.map((item) => makeLeaderItem(item.row, item.place, maxValue, metric));
  if (!rows) {
    items.push(makeEl('li', 'empty', 'Эта статистика пока недоступна для выбранного периода.'));
  } else if (!list.length) {
    items.push(makeEl('li', 'empty', 'Пока нет данных. Статистика начнёт накапливаться, когда бот будет видеть активность в чате во время эфира.'));
  } else if (searching && !items.length) {
    items.push(makeEl('li', 'empty', 'Никого не нашли. Проверьте ник.'));
  }
  $('boardList').replaceChildren(...items);
}

// Уровни считаются по времени в чате за всё время (chatTime). Пороги в секундах.
const LEVELS = [
  { name: 'Новичок', min: 0, label: 'от первой минуты' },
  { name: 'Свой', min: 3600, label: 'от 1 ч.' },
  { name: 'Завсегдатай', min: 18000, label: 'от 5 ч.' },
  { name: 'Ветеран', min: 72000, label: 'от 20 ч.' },
  { name: 'Легенда', min: 180000, label: 'от 50 ч.' },
];

function levelIndex(sec) {
  let index = 0;
  LEVELS.forEach((level, i) => { if (sec >= level.min) index = i; });
  return index;
}

function renderLevels() {
  if (!currentData) return;
  const rows = (Array.isArray(currentData.chatTime) ? currentData.chatTime : []).filter((row) => row && row.user);
  const groups = LEVELS.map(() => []);
  rows.forEach((row) => groups[levelIndex(Number(row.timeSec) || 0)].push(row));
  const items = LEVELS.map((level, i) => {
    const li = makeEl('li', `lvl lvl-${i + 1}`);
    const badge = makeEl('span', 'lvl-badge', String(i + 1));
    badge.setAttribute('aria-hidden', 'true');
    const body = makeEl('div', 'lvl-body');
    const names = groups[i].slice(0, 3).map((row) => String(row.user)).join(', ');
    const more = groups[i].length > 3 ? ` +${groups[i].length - 3}` : '';
    const who = makeEl('span', 'lvl-who', groups[i].length ? `${names}${more}` : 'пока никого');
    who.setAttribute('translate', 'no');
    body.append(makeEl('strong', '', level.name), makeEl('span', 'lvl-min', level.label), who);
    li.append(badge, body, makeEl('span', 'duration', String(groups[i].length)));
    return li;
  }).reverse();
  $('levelList').replaceChildren(...items);
  renderLevelResult();
}

function renderLevelResult() {
  const box = $('levelResult');
  const query = $('levelSearch').value.trim().toLowerCase();
  if (!query) { box.hidden = true; box.replaceChildren(); return; }
  const rows = Array.isArray(currentData && currentData.chatTime) ? currentData.chatTime : [];
  const row = rows.find((item) => String(item.user || '').toLowerCase() === query.replace(/^@/, ''));
  box.hidden = false;
  if (!row) {
    box.replaceChildren(makeEl('p', 'sub', 'Этого ника нет в рейтинге. На панели показаны только самые активные зрители.'));
    return;
  }
  const sec = Number(row.timeSec) || 0;
  const i = levelIndex(sec);
  const next = LEVELS[i + 1];
  const head = makeEl('div', 'lvl-head');
  const name = makeEl('strong', '', String(row.user));
  name.setAttribute('translate', 'no');
  head.append(makeEl('span', 'lvl-badge', String(i + 1)), name, makeEl('span', 'duration', LEVELS[i].name));
  const bar = makeEl('div', 'lvl-bar');
  const percent = next ? Math.max(3, Math.min(100, Math.round(((sec - LEVELS[i].min) / (next.min - LEVELS[i].min)) * 100))) : 100;
  bar.style.setProperty('--w', `${percent}%`);
  const hint = makeEl('p', 'sub', next
    ? `В чате: ${formatTime(sec)} До уровня «${next.name}» осталось ${formatTime(next.min - sec)}`
    : `В чате: ${formatTime(sec)} Это максимальный уровень.`);
  box.replaceChildren(head, bar, hint);
}

function selectPage(page) {
  document.querySelectorAll('.tab').forEach((item) => {
    const active = item.dataset.page === page;
    item.classList.toggle('active', active);
    item.setAttribute('aria-selected', String(active));
  });
  const board = page === 'time' || page === 'messages';
  $('page-board').hidden = !board;
  $('page-followers').hidden = page !== 'followers';
  $('page-levels').hidden = page !== 'levels';
  if (board) {
    boardMetric = page;
    $('boardSearch').value = '';
    renderBoard();
  }
}

function render(data) {
  currentData = data;
  $('channelName').textContent = `#${data.chan}`;
  $('boardSearch').value = '';
  renderBoard();
  renderLevels();

  loadFollowersPage(0, true);
  setStatus('');
}

async function load(force = false) {
  if (!channelId) return;
  const requestedChannelId = channelId;
  if (!force && (lastAttemptedChannelId === requestedChannelId || loadingChannelId === requestedChannelId)) return;
  lastAttemptedChannelId = requestedChannelId;
  loadingChannelId = requestedChannelId;
  const generation = ++loadGeneration;
  setStatus('Загружаем статистику…');
  try {
    const data = await request(`/extension-data?channelId=${encodeURIComponent(requestedChannelId)}`);
    if (generation !== loadGeneration || requestedChannelId !== channelId) return;
    if (data.error) {
      const message = data.error === 'notfound'
        ? 'Канал не найден или бот не подключён.'
        : data.error === 'timeout'
          ? 'Сервер долго не отвечает. Нажмите обновить, чтобы попробовать снова.'
          : 'Не удалось загрузить статистику. Нажмите обновить, чтобы попробовать снова.';
      setStatus(message, true);
      $('channelName').textContent = 'Статистика канала';
      $('authLink').hidden = true;
      $('connectBtn').hidden = true;
      return;
    }
    render(data);
  } finally {
    if (generation === loadGeneration) loadingChannelId = '';
  }
}

async function prepareAuthorization() {
  if (!currentData || viewerRole !== 'broadcaster') return;
  setStatus('Готовим подключение Twitch…');
  const result = await request('/followers/auth/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ channel: currentData.chan }),
  });
  if (result.url) {
    $('authLink').href = result.url;
    $('authLink').hidden = false;
    $('connectBtn').hidden = true;
    setStatus('Откройте ссылку в новой вкладке, войдите аккаунтом владельца канала и разрешите чтение фолловеров.');
    return;
  }
  setStatus(result.error === 'noconfig' ? 'Подключение пока не настроено на сервере.' : 'Не удалось начать подключение. Попробуйте позже.', true);
}

async function finishAuthorization(code, state) {
  setStatus('Проверяем разрешение Twitch…');
  const result = await request('/followers/auth/complete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, state }),
  });
  history.replaceState(null, '', location.pathname);
  if (!result.chan) {
    const text = result.error === 'wrong_channel'
      ? 'Войдите именно аккаунтом владельца канала, для которого подключаете список фолловеров.'
      : result.error === 'missing_scope'
        ? 'Не выдано разрешение на чтение фолловеров. Попробуйте подключить ещё раз.'
        : 'Не удалось подключить Twitch. Попробуйте начать заново на странице расширения.';
    setStatus(text, true);
    return;
  }
  $('channelName').textContent = `#${result.chan}`;
  setStatus('Twitch подключён. Обновите список фолловеров на панели.');
  if (currentData && currentData.chan === result.chan) loadFollowersPage(0, true);
  else if (channelId) load(true);
}

document.querySelectorAll('.tab').forEach((tab) => tab.addEventListener('click', () => selectPage(tab.dataset.page)));
document.querySelectorAll('#periods button').forEach((button) => button.addEventListener('click', () => {
  if (button.disabled) return;
  boardPeriod = button.dataset.period;
  renderBoard();
}));
$('boardSearch').addEventListener('input', renderBoard);
$('levelSearch').addEventListener('input', renderLevelResult);
$('refreshBtn').addEventListener('click', () => load(true));
$('connectBtn').addEventListener('click', prepareAuthorization);
$('previousFollowers').addEventListener('click', () => loadFollowersPage(followerPageIndex - 1));
$('nextFollowers').addEventListener('click', () => loadFollowersPage(followerPageIndex + 1));

const oauth = new URLSearchParams(location.search);
if (oauth.has('error')) {
  history.replaceState(null, '', location.pathname);
  setStatus('Подключение Twitch отменено. Его можно начать снова со страницы канала.', true);
} else if (oauth.has('code') && oauth.has('state')) {
  finishAuthorization(oauth.get('code'), oauth.get('state'));
} else if (window.Twitch && window.Twitch.ext) {
  window.Twitch.ext.onContext(() => {
    viewerRole = String(window.Twitch.ext.viewer && window.Twitch.ext.viewer.role || 'viewer').toLowerCase();
    if (currentData) render(currentData);
  });
  window.Twitch.ext.onAuthorized((auth) => {
    const nextChannelId = String(auth.channelId || '');
    if (!nextChannelId) return;
    if (contextTimeoutId !== null) {
      clearTimeout(contextTimeoutId);
      contextTimeoutId = null;
    }
    const channelChanged = nextChannelId !== channelId;
    channelId = nextChannelId;
    viewerRole = String(window.Twitch.ext.viewer && window.Twitch.ext.viewer.role || 'viewer').toLowerCase();
    if (channelChanged) {
      currentData = null;
      followerLoadGeneration++;
      lastAttemptedChannelId = '';
      loadingChannelId = '';
      loadGeneration++;
      load();
    } else if (!currentData) {
      load();
    } else {
      render(currentData);
    }
  });
  contextTimeoutId = setTimeout(() => {
    if (!channelId) setStatus('Twitch не передал данные канала. Закройте и снова откройте расширение.', true);
  }, TWITCH_CONTEXT_TIMEOUT_MS);
} else {
  setStatus('Откройте это расширение на странице Twitch-канала.', true);
}
