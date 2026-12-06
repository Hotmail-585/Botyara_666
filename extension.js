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

function render(data) {
  currentData = data;
  $('channelName').textContent = `#${data.chan}`;
  const leaders = $('chatLeaders');
  const rows = Array.isArray(data.chatTime) ? data.chatTime : [];
  leaders.replaceChildren(...(rows.length ? rows.map((row, i) => {
    const li = document.createElement('li');
    const place = document.createElement('span');
    place.className = 'place';
    place.textContent = String(i + 1);
    const user = document.createElement('span');
    user.className = 'viewer';
    user.textContent = row.user;
    user.setAttribute('translate', 'no');
    const duration = document.createElement('span');
    duration.className = 'duration';
    duration.textContent = formatTime(row.timeSec);
    li.append(place, user, duration);
    return li;
  }) : [Object.assign(document.createElement('li'), { className: 'empty', textContent: 'Пока нет данных. Время начнёт накапливаться, когда бот будет видеть активность в чате во время эфира.' })]));

  const followers = data.followers || {};
  $('followerCount').textContent = Number.isSafeInteger(followers.count) ? followers.count.toLocaleString('ru-RU') : '—';
  $('updatedAt').textContent = followers.updatedAt
    ? `Обновлено: ${new Date(followers.updatedAt).toLocaleString('ru-RU')}`
    : '';
  const needsConnect = followers.error === 'notconnected' || followers.error === 'revoked';
  $('followHelp').textContent = followers.count !== undefined
    ? ''
    : needsConnect
      ? 'Владелец канала должен один раз подключить Twitch для чтения общего числа фолловеров.'
      : followers.error === 'noconfig'
        ? 'Счётчик пока не настроен владельцем бота.'
        : 'Не удалось получить число фолловеров. Попробуйте обновить позже.';
  $('connectBtn').hidden = !(needsConnect && viewerRole === 'broadcaster');
  $('authLink').hidden = true;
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
      ? 'Войдите именно аккаунтом владельца канала, для которого подключаете счётчик.'
      : result.error === 'missing_scope'
        ? 'Не выдано разрешение на чтение фолловеров. Попробуйте подключить ещё раз.'
        : 'Не удалось подключить Twitch. Попробуйте начать заново на странице расширения.';
    setStatus(text, true);
    return;
  }
  $('channelName').textContent = `#${result.chan}`;
  setStatus('Twitch подключён. Вернитесь на страницу канала, чтобы увидеть число фолловеров.');
}

document.querySelectorAll('.tab').forEach((tab) => tab.addEventListener('click', () => {
  document.querySelectorAll('.tab').forEach((item) => {
    const active = item === tab;
    item.classList.toggle('active', active);
    item.setAttribute('aria-selected', String(active));
  });
  document.querySelectorAll('.page').forEach((page) => { page.hidden = page.id !== `page-${tab.dataset.page}`; });
}));
$('refreshBtn').addEventListener('click', () => load(true));
$('connectBtn').addEventListener('click', prepareAuthorization);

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
