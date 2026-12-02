// Кабинет Twitch-бота. Чистый JS-модуль, без сборки. Данные приходят с сервера бота (fb.js), Firebase не используется.
import {
  initApi, ref, onValue, set, update, runTransaction, serverTimestamp,
  loginWithTwitch, currentSession, logoutSession, onSessionChange, getPublicConfig, apiBases, apiProbeErrors,
} from './fb.js';

import { getLang, setLang, locale } from './i18n.js';
import { config } from './config.js';
import { ERR, errText } from './errors.js';
import { initFx, nextFx, FX } from './fx.js';
import { initCabinetExtras, resetExtras, showPolls, showSummaries } from './extras.js';
import { initClips, resetClips, renderClipSettings, clipModeText, showClips, clipsAvailable } from './clips.js';
import { CHANGELOG } from './changelog.js';
import { initMusic, consumeMusicReturn } from './music-ui.js';
import { QUICK, answer as assistAnswer } from './assistant.js';
import {
  LIMITS, TOKEN_PATTERN,
  validateValorantName, validateTag, validateRegion, validateCommandName,
  validateMessageText, validateInterval,
  normalizeChannel, timersAdd, timersEdit, timersRemove,
  accountsToList, listToAccounts, validateModLogin, renderPreview, MAX_ACCOUNTS,
  validatePointsSettings, validateShopItem, shopAdd, shopEdit, shopRemove, topOf, purchasesOf, PTS_LIMITS, SHOP_MAX,
  PERM_SHORT, CMD_CD, ALIASES_MAX, validateCmdOptions, parseAliasList,
  FILTER_KINDS, FILTER_NAMES, FILTER_PARAMS, validateFilterSettings,
  parseTwitchHash, buildTwitchAuthUrl, makeState, parseTwitchQuery, buildTwitchCodeUrl, PRED_CODE_PATTERN, topChatters, activitySeries,
  validateAdminLimit, formatAgo, formatDuration, alertsOf, botOnline, buildAdminRows,
} from './validation.js';

const $ = (id) => document.getElementById(id);
const VIEWS = ['loading', 'error', 'login', 'linking', 'linkfail', 'nochannel', 'dashboard', 'admin'];
const STATE_KEY = 'twitch_oauth_state';
const PRED_STATE_KEY = 'twitch_pred_state';
const TAB_KEY = 'bot_tab';
const BASE_TITLE = document.title;
const PANEL_KEY = 'bot_panel';
const PANELS = ['overview', 'stats', 'valorant', 'commands', 'timers', 'filters', 'games', 'points', 'pred', 'polls', 'summaries', 'clips', 'shop', 'music', 'mods'];
const ADMIN_TICK_MS = 15 * 1000;
const PERM_HINT = 'Сервер отклонил действие. Проверьте, что бот обновлён до последней версии (файл database.rules.json) и что ваш ник есть в ADMINS бота.';
const LIMIT_FIELDS = [
  ['limMaxChannels', 'maxChannels'],
  ['limMaxCommands', 'maxCommands'],
  ['limMaxTimers', 'maxTimers'],
  ['limInactiveDays', 'inactiveDays'],
];

const db = null;   // оставлен для совместимости вызовов ref(db, ...)

// Состояние текущей сессии (сбрасывается при выходе)
let S = null;
let musicRet = null;   // ответ Twitch для вкладки «Музыка» (после возврата с авторизации)
function freshState() {
  return {
    id: Date.now() + Math.random(),
    uid: null,
    email: '',                 // ник Twitch из сессии (для подписи)
    nick: null,
    channel: undefined,        // undefined = ещё не загружен, null = канала нет
    pendingToken: null,
    linking: false,
    linkTimer: null,
    unsubUser: null,
    unsubChannel: null,
    editingCmd: null,          // название команды, которую правим
    editingTimer: null,        // { index, old }
    dirtyValorant: false,
    dirtyInterval: false,
    dirtyFilters: false,
    // админ-панель
    isAdmin: false,
    tab: null,                 // 'cabinet' | 'admin' | null (= выбрать автоматически)
    unsubAdminFlag: null,
    adminUnsubs: [],
    adminTimer: null,
    admin: null,
    dirtyLimits: false,
    // подключение бота через сайт
    joining: null,             // { id, timer, unsub } пока ждём ответ бота
    predLink: undefined,       // undefined = не загружено, иначе true/false: подключены ли предсказания Twitch
    predFor: null,
    unsubPred: null,
    statsData: undefined,      // undefined = не загружено, иначе { users, hours } из stats/{канал}
    statsFor: null,
    unsubStats: null,
    statsMode: '24h',
    predJob: null,             // { id, timer, unsub } пока ждём ответ бота по предсказаниям
    showModHint: false,        // показать подсказку «выдайте боту модератора»
    // модераторы кабинета и переключатель каналов
    active: null,              // ник канала, которым управляем сейчас (свой или тот, куда добавили модератором)
    access: [],                // каналы, куда нас добавили модератором (modAccess/{ник})
    accessLoaded: false,
    autoLanded: false,         // у модератора без своего канала автоматически открыть первый доступный (один раз)
    unsubAccess: null,
    mods: null,                // наши модераторы (channelMods/{ник}), только для владельца
    unsubMods: null,
    testing: false,            // идёт тест: ждём ответ бота
    // меню кабинета, очки и магазин
    panel: loadPanel(),
    editingShop: null,         // { index, old }
    dirtyPoints: false,
    pointsData: undefined,     // points/{канал}: undefined = ещё не загружено
    pointsFor: null,           // для какого канала загружены очки
    unsubPoints: null,
    purchases: [],
    unsubPurchases: null,
  };
}

// ---------- Вспомогательное ----------

function loadPanel() {
  try { const v = localStorage.getItem(PANEL_KEY); return PANELS.includes(v) ? v : 'overview'; } catch { return 'overview'; }
}
function savePanel(v) { try { localStorage.setItem(PANEL_KEY, v); } catch { /* не страшно */ } }

let currentView = 'loading';
function isOwn() { return !!S && S.active === S.nick; }

function showView(name) {
  currentView = name;
  for (const v of VIEWS) $('view-' + v).hidden = v !== name;
  const inCabinet = name === 'dashboard' || name === 'nochannel' || name === 'admin';
  $('userbox').hidden = !(inCabinet && S?.nick);
  $('unlinkBtn').hidden = true;
  $('tabs').hidden = !(inCabinet && S?.isAdmin && S?.nick);
  $('main').classList.toggle('wide', name === 'admin');
  $('main').classList.toggle('wide-cab', name === 'dashboard');
  document.body.classList.toggle('cab-wide', name === 'dashboard' || name === 'admin');
  renderTabs();
  renderChanBar();
}

// Каналы, которые можно открыть, кроме своего: куда нас добавили модератором, а владельцу бота ещё и все подключённые.
function viewList() {
  const set = new Set(S.access);
  if (S.isAdmin && S.admin && S.admin.channels && typeof S.admin.channels === 'object') {
    for (const k of Object.keys(S.admin.channels)) if (LOGIN_RE.test(k)) set.add(k);
  }
  set.delete(S.nick);
  return [...set].sort();
}

// Выбор канала: виден, если нас добавили модератором чужого канала или мы владелец бота.
function renderChanBar() {
  const bar = $('chanBar');
  const list = S && S.nick ? viewList() : [];
  const show = !!S && !!S.nick && list.length > 0 && (currentView === 'dashboard' || currentView === 'nochannel');
  bar.hidden = !show;
  if (!show) return;
  // В кабинете выбор канала лежит внизу меню слева; на экране «нет канала» меню нет, там он остаётся карточкой сверху.
  const host = currentView === 'dashboard' ? $('sideNav') : $('chanBarHome');
  if (bar.parentNode !== host) host.append(bar);
  bar.classList.toggle('card', host !== $('sideNav'));
  const sel = $('chanSelect');
  const options = [S.nick, ...list];
  const key = options.join(',');
  if (sel.dataset.key !== key) {
    sel.dataset.key = key;
    sel.replaceChildren(...options.map((n) => el('option', { value: n, text: n === S.nick ? `${n} (мой канал)` : n })));
  }
  sel.value = S.active;
  sel.title = S.isAdmin
    ? 'Вы владелец бота: можно открыть любой подключённый канал и проверить его настройки с правами модератора.'
    : 'Выберите канал, которым хотите управлять. На чужих каналах доступны команды, авто-сообщения, фильтры, Valorant и игры.';
  $('chanBarNote').textContent = isOwn() ? '' : `Чужой канал: ${S.active}`;
  $('chanBarNote').hidden = isOwn();
}

let toastTimer = null;
function toast(msg, kind = 'ok') {
  const t = $('toast');
  t.textContent = msg;
  t.className = 'toast ' + kind;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, kind === 'err' ? 6500 : 2500);
}

// Экран ошибки: короткое описание, код и технические данные (их можно скопировать и прислать).
let lastErrorDump = '';
function showFatal(code, info) {
  const lines = [`код: ${code}`, ...(info || []), `страница: ${location.origin}${location.pathname}`, `время: ${new Date().toISOString()}`];
  lastErrorDump = lines.join('\n');
  $('errorCode').textContent = code;
  $('errorText').textContent = ERR[code] || 'Ошибка.';
  $('errorInfo').textContent = (info || []).join('\n');
  showView('error');
}

async function copyErrorDump() {
  const b = $('errorCopy');
  try { await navigator.clipboard.writeText(lastErrorDump); b.textContent = 'Скопировано'; setTimeout(() => { b.textContent = 'Скопировать данные'; }, 1500); } catch { prompt('Скопируйте данные:', lastErrorDump); }
}

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  for (const c of [].concat(children)) if (c) node.append(c);
  return node;
}

function setError(id, msg) {
  const p = $(id);
  p.textContent = msg || '';
  p.hidden = !msg;
}

function friendlyError(e) {
  const code = String(e?.code || '');
  const msg = String(e?.message || '');
  if (/permission_denied/i.test(code + msg)) return errText('E301');
  if (/network|unavailable|offline|disconnected/i.test(code + msg)) return errText('E302');
  return errText('E309', code || msg.slice(0, 40) || 'unknown');
}

async function save(fn, okMsg, permHint) {
  try {
    await fn();
    if (okMsg) toast(okMsg, 'ok');
    return true;
  } catch (e) {
    console.error(e);
    toast(friendlyError(e, permHint), 'err');
    return false;
  }
}

function channelRef() { return ref(db, `channels/${S.active}`); }

// ---------- Настройки и запуск ----------

// Адрес бота — единственное, что нужно вписать в config.js. Client ID Twitch, ник бота и ключ YouTube сайт берёт у бота сам.
const PUB = { twitchClientId: String(config.twitchClientId || ''), botName: String(config.botName || ''), youtubeApiKey: '' };

function configProblem() {
  if (!config.apiUrl || String(config.apiUrl).includes('ВСТАВЬТЕ')) {
    return 'E100';
  }
  return null;
}

async function loadPublicConfig() {
  try {
    const c = await getPublicConfig();
    if (typeof c.twitchClientId === 'string' && /^[a-z0-9]{20,40}$/i.test(c.twitchClientId)) PUB.twitchClientId = c.twitchClientId;
    if (typeof c.botName === 'string' && /^[A-Za-z0-9_]{3,25}$/.test(c.botName)) PUB.botName = c.botName;
    if (typeof c.youtubeApiKey === 'string') PUB.youtubeApiKey = c.youtubeApiKey;
    return true;
  } catch (e) {
    console.error(e);
    return false;
  }
}

function redirectUri() {
  if (config.redirectUri) return config.redirectUri;
  const path = location.pathname.replace(/index\.html$/, '');
  return location.origin + path;
}

function saveOauthState(value) {
  try { sessionStorage.setItem(STATE_KEY, value); return true; } catch { /* ниже запасной вариант */ }
  try { localStorage.setItem(STATE_KEY, value); return true; } catch { return false; }
}
function takeOauthState() {
  let v = null;
  try { v = sessionStorage.getItem(STATE_KEY); sessionStorage.removeItem(STATE_KEY); } catch { /* */ }
  if (!v) {
    try { v = localStorage.getItem(STATE_KEY); localStorage.removeItem(STATE_KEY); } catch { /* */ }
  }
  return v;
}

function startLogin() {
  const state = makeState(crypto.getRandomValues(new Uint8Array(16)));
  if (!saveOauthState(state)) {
    toast('Браузер блокирует хранение данных сайта, вход через Twitch невозможен. Отключите приватный режим или блокировщик.', 'err');
    return;
  }
  location.href = buildTwitchAuthUrl({
    clientId: PUB.twitchClientId,
    redirectUri: redirectUri(),
    state,
  });
}

// Разбираем ответ Twitch из адресной строки и сразу убираем его оттуда.
function consumeTwitchReturn() {
  if (!/access_token=|error=/.test(location.hash)) return { token: null, message: null };
  const p = parseTwitchHash(location.hash);
  history.replaceState(null, '', location.pathname + location.search);
  const expected = takeOauthState();
  if (p.error) {
    return { token: null, message: errText('E210') };
  }
  if (!expected || p.state !== expected) {
    return { token: null, message: errText('E211') };
  }
  if (!p.accessToken || !TOKEN_PATTERN.test(p.accessToken)) {
    return { token: null, message: errText('E212') };
  }
  return { token: p.accessToken, message: null };
}

function loginErrorText(e) {
  const code = String(e?.code || '');
  if (code === 'unavailable') return errText('E201');
  if (code === 'wrong_app') return errText('E202');
  if (code === 'invalid_token' || code === 'bad_token') return errText('E203');
  if (code === 'rate_limited') return errText('E204');
  return errText('E209', code || String(e?.message || '').slice(0, 40) || 'unknown');
}

async function startSession() {
  teardown();
  S = freshState();
  showView('loading');
  $('loadingText').textContent = 'Загрузка…';
  const user = currentSession();
  if (!user) {
    showView('login');
    return;
  }
  S.uid = user.uid;
  S.email = user.login || '';
  $('userNick').textContent = S.email;
  subscribeUser();
  subscribeSupport();
}

function teardown() {
  if (!S) return;
  endJoin();
  endPredJob();
  clearTimeout(S.linkTimer);
  try { S.unsubUser?.(); } catch { /* */ }
  try { S.unsubChannel?.(); } catch { /* */ }
  stopAccess();
  stopExtras();
  stopSupport();
  S.unsubUser = S.unsubChannel = null;
  stopAdmin();
  S.id = null;
}

// ---------- Привязка ----------

function subscribeUser() {
  const sid = S.id;
  S.unsubUser = onValue(
    ref(db, `users/${S.uid}`),
    (snap) => {
      if (!S || S.id !== sid) return;
      const v = snap.val();
      if (typeof v === 'string' && v) onLinked(v);
      else onUnlinked();
    },
    (err) => {
      console.error(err);
      if (!S || S.id !== sid) return;
      showFatal('E103', [`ошибка: ${err?.code || err?.message || 'unknown'}`]);
    },
  );
}

function onLinked(nick) {
  clearTimeout(S.linkTimer);
  S.linking = false;
  S.pendingToken = null;
  if (S.nick === nick) return;
  S.nick = nick;
  S.active = nick;
  $('userNick').textContent = nick;
  S.channel = undefined;
  $('loadingText').textContent = 'Загружаем настройки…';
  showView('loading');
  subscribeChannel();
  subscribeAdminFlag();
  subscribeAccess();
  subscribeMods();
}

function onUnlinked() {
  if (S.nick) { // связь пропала на лету: начинаем заново
    try { S.unsubChannel?.(); } catch { /* */ }
    stopAdmin();
    stopAccess();
    stopExtras();
    endJoin();
    S.nick = null;
    S.active = null;
    S.autoLanded = false;
    S.channel = undefined;
    S.editingCmd = null;
    S.editingTimer = null;
    S.dirtyValorant = S.dirtyInterval = S.dirtyFilters = false;
    $('userNick').textContent = S.email;
  }
  // Запись users/{uid} создаёт сервер при входе. Если её нет, сессия устарела: входим заново.
  logoutSession();
}

// ---------- Канал ----------

function subscribeChannel() {
  const sid = S.id;
  const nick = S.active;
  try { S.unsubChannel?.(); } catch { /* */ }
  stopExtras();
  subscribeExtras();
  S.unsubChannel = onValue(
    ref(db, `channels/${nick}`),
    (snap) => {
      if (!S || S.id !== sid || S.active !== nick) return;
      S.channel = normalizeChannel(snap.val());
      if (!S.channel) {
        S.editingCmd = null;
        S.editingTimer = null;
        if (nick !== S.nick) {          // чужой канал удалили
          toast(`Канал ${nick} больше недоступен. Открыт ваш канал.`, 'err');
          switchChannel(S.nick);
          return;
        }
      }
      route();
      maybeAutoLand();
    },
    (err) => {
      console.error(err);
      if (!S || S.id !== sid || S.active !== nick) return;
      if (nick !== S.nick) {            // доступ модератора отозвали
        toast(`Нет доступа к каналу ${nick}. Возможно, владелец убрал вас из модераторов.`, 'err');
        switchChannel(S.nick);
        return;
      }
      showFatal('E104', [`канал: ${nick}`, `ошибка: ${err?.code || err?.message || 'unknown'}`]);
    },
  );
}

// Переключение на другой канал (свой или тот, где мы модератор кабинета).
function switchChannel(nick) {
  if (!S || !S.nick || S.active === nick) return;
  S.active = nick;
  S.channel = undefined;
  S.editingCmd = null;
  S.editingTimer = null;
  S.dirtyValorant = S.dirtyInterval = S.dirtyPoints = S.dirtyFilters = false;
  S.editingShop = null;
  resetCommandForm();
  resetTimerForm();
  resetShopForm();
  setError('accError', '');
  setError('vError', '');
  setError('filtersError', '');
  subscribeChannel();
  route();
}

// Модератор без собственного канала при первом входе сразу попадает на первый доступный канал.
function maybeAutoLand() {
  if (!S || S.autoLanded || !S.accessLoaded || !isOwn() || S.channel !== null || !S.access.length) return;
  S.autoLanded = true;
  switchChannel(S.access[0]);
}

const LOGIN_RE = /^[a-z0-9_]{3,25}$/;
function loginsOf(v, except) {
  return v && typeof v === 'object'
    ? Object.keys(v).filter((k) => v[k] === true && LOGIN_RE.test(k) && k !== except).sort()
    : [];
}

// Каналы, куда нас добавили модератором: modAccess/{наш ник}.
function subscribeAccess() {
  const sid = S.id;
  const nick = S.nick;
  S.unsubAccess = onValue(
    ref(db, `modAccess/${nick}`),
    (snap) => {
      if (!S || S.id !== sid || S.nick !== nick) return;
      S.access = loginsOf(snap.val(), nick);
      S.accessLoaded = true;
      if (!isOwn() && !viewList().includes(S.active)) {
        toast(`Доступ к каналу ${S.active} закрыт. Открыт ваш канал.`, 'err');
        switchChannel(nick);
      }
      maybeAutoLand();
      renderChanBar();
    },
    (err) => {
      console.error(err);
      if (!S || S.id !== sid) return;
      S.access = [];
      S.accessLoaded = true;
      renderChanBar();
    },
  );
}

// Наши модераторы: channelMods/{наш ник} (читает только владелец).
function subscribeMods() {
  const sid = S.id;
  const nick = S.nick;
  S.unsubMods = onValue(
    ref(db, `channelMods/${nick}`),
    (snap) => {
      if (!S || S.id !== sid || S.nick !== nick) return;
      S.mods = loginsOf(snap.val(), null);
      renderMods();
    },
    (err) => {
      console.error(err);
      if (!S || S.id !== sid) return;
      S.mods = null;
      renderMods();
    },
  );
}

// Заказы из магазина (всегда) и очки зрителей (когда открыт раздел «Очки») выбранного канала.
function subscribeExtras() {
  const sid = S.id;
  const nick = S.active;
  S.purchases = [];
  S.unsubPurchases = onValue(
    ref(db, `purchases/${nick}`),
    (snap) => {
      if (!S || S.id !== sid || S.active !== nick) return;
      S.purchases = purchasesOf(snap.val());
      renderOrders();
    },
    (err) => { console.error(err); if (S && S.id === sid && S.active === nick) { S.purchases = []; renderOrders(); } },
  );
}

function ensurePointsSub() {
  if (!S || !S.active || S.pointsFor === S.active) return;
  try { S.unsubPoints?.(); } catch { /* */ }
  const sid = S.id;
  const nick = S.active;
  S.pointsFor = nick;
  S.pointsData = undefined;
  S.unsubPoints = onValue(
    ref(db, `points/${nick}`),
    (snap) => {
      if (!S || S.id !== sid || S.active !== nick) return;
      S.pointsData = snap.val() || null;
      renderLeaders();
    },
    (err) => { console.error(err); if (S && S.id === sid && S.active === nick) { S.pointsData = null; renderLeaders(); } },
  );
}

// ---------- Предсказания Twitch ----------

const PRED_WAIT_MS = 25 * 1000;
const PRED_MESSAGES = {
  expired: 'Заявка устарела. Нажмите «Подключить предсказания» ещё раз.',
  busy: 'Бот сейчас занят. Попробуйте через минуту.',
  noconfig: 'Бот ещё не настроен для предсказаний (в его файле .env нет TWITCH_CLIENT_SECRET). Скажите администратору бота.',
  notlinked: 'Twitch не привязан к этому входу. Выйдите и привяжите Twitch заново.',
  blocked: 'Бот недоступен для вашего канала.',
  denied: 'Twitch не принял разрешение. Попробуйте ещё раз.',
  wronguser: 'Вы вошли в Twitch под другим аккаунтом. Нужен аккаунт этого канала (в окне Twitch выберите его).',
  noscope: 'Не дано право управлять предсказаниями. Разрешите его в окне Twitch.',
  error: 'Боту не удалось подключить предсказания. Попробуйте позже.',
};

function ensurePredSub() {
  if (!S || !S.active || S.predFor === S.active) return;
  try { S.unsubPred?.(); } catch { /* */ }
  const sid = S.id;
  const nick = S.active;
  S.predFor = nick;
  S.predLink = undefined;
  S.unsubPred = onValue(
    ref(db, `predLink/${nick}`),
    (snap) => {
      if (!S || S.id !== sid || S.active !== nick) return;
      const v = snap.val();
      S.predLink = !!(v && v.on === true);
      renderPred();
      if (S.channel) renderSummary(S.channel);
    },
    (err) => {
      console.error(err);
      if (S && S.id === sid && S.active === nick) { S.predLink = false; renderPred(); }
    },
  );
}

function setPredBusy(text) {
  const b = $('predBusy');
  b.textContent = text || '';
  b.hidden = !text;
}

function renderPred() {
  if (!S) return;
  const own = isOwn();
  const busy = !!S.predJob;
  const on = S.predLink === true;
  $('predStatus').textContent = S.predLink === undefined ? 'загрузка…' : on ? 'подключены: бот может запускать предсказания' : 'не подключены';
  $('predConnect').hidden = !own || on;
  $('predDisconnect').hidden = !own || !on;
  $('predConnect').disabled = busy;
  $('predDisconnect').disabled = busy;
  $('predOwnerNote').hidden = own;
}

function endPredJob() {
  const j = S?.predJob;
  if (!j) return;
  clearTimeout(j.timer);
  try { j.unsub?.(); } catch { /* */ }
  S.predJob = null;
  setPredBusy('');
  renderPred();
}

function startPredConnect() {
  if (!S || !isOwn() || S.predJob) return;
  const state = makeState(crypto.getRandomValues(new Uint8Array(16)));
  try { sessionStorage.setItem(PRED_STATE_KEY, state); } catch {
    try { localStorage.setItem(PRED_STATE_KEY, state); } catch {
      toast('Браузер блокирует хранение данных сайта, подключение невозможно. Отключите приватный режим или блокировщик.', 'err');
      return;
    }
  }
  location.href = buildTwitchCodeUrl({ clientId: PUB.twitchClientId, redirectUri: redirectUri(), state });
}

// Отправляет боту код от Twitch или просьбу отключиться и ждёт ответ (predAuthRequests -> predAuthResults).
async function sendPredRequest(payload, okText) {
  if (!S || S.predJob) return;
  const sid = S.id;
  const uid = S.uid;
  const id = makeState(crypto.getRandomValues(new Uint8Array(12)));
  const job = { id, timer: null, unsub: null };
  S.predJob = job;
  setError('predError', '');
  setPredBusy('Бот обрабатывает запрос… обычно это несколько секунд.');
  renderPred();

  job.unsub = onValue(
    ref(db, `predAuthResults/${uid}`),
    (snap) => {
      if (!S || S.id !== sid || S.predJob !== job) return;
      const v = snap.val();
      if (!v || v.id !== id) return;
      endPredJob();
      if (v.code === 'ok' || v.code === 'disconnected') toast(okText(v.code), 'ok');
      else setError('predError', PRED_MESSAGES[v.code] || PRED_MESSAGES.error);
    },
    (err) => {
      console.error(err);
      if (!S || S.id !== sid || S.predJob !== job) return;
      endPredJob();
      setError('predError', friendlyError(err, 'Нет доступа к ответу бота. Проверьте, что бот обновлён до последней версии (файл database.rules.json).'));
    },
  );
  job.timer = setTimeout(() => {
    if (!S || S.id !== sid || S.predJob !== job) return;
    endPredJob();
    setError('predError', 'Бот не ответил. Возможно, он сейчас выключен. Попробуйте ещё раз позже.');
  }, PRED_WAIT_MS);

  try {
    await set(ref(db, `predAuthRequests/${uid}`), { id, createdAt: serverTimestamp(), ...payload });
  } catch (e) {
    console.error(e);
    if (S && S.id === sid && S.predJob === job) {
      endPredJob();
      setError('predError', friendlyError(e, 'Сервер отклонил заявку. Проверьте, что бот обновлён до последней версии (файл database.rules.json).'));
    }
  }
}

function onPredConnectCode(code) {
  return sendPredRequest({ code, redirect: redirectUri() }, () => 'Предсказания подключены');
}

function onPredDisconnect() {
  if (!S || !isOwn() || S.predJob) return;
  if (!confirm('Отключить предсказания? Активное предсказание будет отменено, баллы вернутся зрителям.')) return;
  sendPredRequest({ action: 'disconnect' }, () => 'Предсказания отключены');
}

// Ответ Twitch после запроса права: ?code=...&state=... (или ?error=...). Сразу убираем из адресной строки.
function consumePredReturn() {
  if (!/[?&](code|error)=/.test(location.search)) return null;
  const q = parseTwitchQuery(location.search);
  let expected = null;
  try { expected = sessionStorage.getItem(PRED_STATE_KEY); sessionStorage.removeItem(PRED_STATE_KEY); } catch { /* */ }
  if (!expected) {
    try { expected = localStorage.getItem(PRED_STATE_KEY); localStorage.removeItem(PRED_STATE_KEY); } catch { /* */ }
  }
  if (!expected || q.state !== expected) return null;      // не наш ответ: оставляем адрес как есть
  history.replaceState(null, '', location.pathname + location.hash);
  if (q.error) return { code: null, message: 'Разрешение для предсказаний не выдано.' };
  if (!q.code || !PRED_CODE_PATTERN.test(q.code)) return { code: null, message: 'Twitch вернул неожиданный ответ. Попробуйте ещё раз.' };
  return { code: q.code, message: null };
}

// ---------- Тема, «Что нового», ассистент ----------

const THEME_KEY = 'bot_theme';
const NEWS_KEY = 'bot_news_seen';

function currentTheme() {
  const t = document.documentElement.getAttribute('data-theme');
  if (t === 'light' || t === 'dark') return t;
  return 'dark';
}

function applyThemeIcon() {
  // Показываем то, на что тема переключится: в тёмной теме солнце, в светлой луна
  $('themeIcon').setAttribute('href', currentTheme() === 'dark' ? '#i-sun' : '#i-moon');
}

function onThemeToggle() {
  const next = currentTheme() === 'dark' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);
  try { localStorage.setItem(THEME_KEY, next); } catch { /* не страшно */ }
  applyThemeIcon();
}

function newsSeen() {
  try { return localStorage.getItem(NEWS_KEY); } catch { return null; }
}

// Запись считается прочитанной и по старому id (записи одного дня объединены в одну)
function entrySeen(r, seen) { return r.id === seen || (Array.isArray(r.legacy) && r.legacy.includes(seen)); }

const NEWS_LABELS = { new: 'Новое', imp: 'Улучшено', fix: 'Исправлено' };

function renderNews(unseenFrom) {
  const body = $('newsBody');
  body.replaceChildren();
  CHANGELOG.forEach((r, i) => {
    const when = el('div', { class: 'when', text: r.date });
    if (unseenFrom !== null && i < unseenFrom) when.append(el('span', { class: 'tag-new', text: 'новая запись' }));
    body.append(el('div', { class: 'rel' }, [
      when,
      el('h3', { class: 'relcode', translate: 'no', text: r.code }),
      el('ul', {}, r.items.map((it) => {
        const o = typeof it === 'string' ? { t: it } : it;
        const label = NEWS_LABELS[o.k];
        return el('li', {}, [label ? el('span', { class: 'chg ' + o.k, text: label }) : null, document.createTextNode(String(o.t).replace(/`/g, ''))]);
      })),
    ]));
  });
}

function openNews() {
  const seen = newsSeen();
  const idx = seen ? CHANGELOG.findIndex((r) => entrySeen(r, seen)) : -1;
  renderNews(seen ? (idx === -1 ? CHANGELOG.length : idx) : CHANGELOG.length);
  try { localStorage.setItem(NEWS_KEY, CHANGELOG[0].id); } catch { /* не страшно */ }
  $('newsPip').hidden = true;
  const dlg = $('newsDlg');
  if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.setAttribute('open', '');
}

function assistCtx() {
  return { ch: S?.channel || null, predLink: S?.predLink, isOwn: S ? isOwn() : false };
}

function assistAdd(cls, nodes, top) {
  const log = $('assistLog');
  const m = el('div', { class: 'msg ' + cls }, nodes);
  log.append(m);
  if (top) log.scrollTop = 0; else log.scrollTop = log.scrollHeight;
  return m;
}

function assistChips(list, go) {
  const box = el('div', { class: 'chips' });
  for (const g of go || []) {
    if (g.action === 'support') { box.append(el('button', { class: 'chip go', type: 'button', text: g.label, onclick: () => setAssistMode('support') })); continue; }
    box.append(el('button', { class: 'chip go', type: 'button', text: g.label, onclick: () => {
      if (S?.channel) { onNavClick(g.panel); if (window.innerWidth <= 520) closeAssistant(); } else toast('Сначала откройте кабинет канала', 'err');
    } }));
  }
  for (const q of list || []) box.append(el('button', { class: 'chip', type: 'button', text: q, onclick: () => assistAsk(q) }));
  return box;
}

function assistAsk(text) {
  const q = String(text || '').trim().slice(0, 200);
  if (!q) return;
  assistAdd('me', [document.createTextNode(q)]);
  const r = assistAnswer(q, assistCtx());
  const nodes = [el('b', { text: r.title })];
  for (const line of r.lines) nodes.push(el('p', { text: line }));
  if ((r.go && r.go.length) || (r.more && r.more.length)) nodes.push(assistChips(r.more, r.go));
  assistAdd('bot', nodes);
}

function openAssistantIntro() {
  assistAdd('bot', [
    el('b', { text: 'Привет! Я помогу разобраться с кабинетом.' }),
    el('p', { text: 'Я не нейросеть, а помощник с готовыми подсказками: отвечаю про команды, фильтры, очки, предсказания и могу проверить, что у вас ещё не настроено. Если ответа нет, можно написать в поддержку.' }),
    assistChips(QUICK, [{ label: 'Написать в поддержку', action: 'support' }]),
  ], true);
}

function openAssistant() {
  $('assist').hidden = false;
  $('assistBtn').hidden = true;
  const focusInput = () => { if (window.innerWidth > 520) $('assistInput').focus(); };
  if (assistMode === 'support') { renderSupport(); updateSupportPip(); focusInput(); return; }
  if (!$('assistLog').childElementCount) openAssistantIntro();
  focusInput();
}

function closeAssistant() {
  $('assist').hidden = true;
  updateSupportPip();
  $('assistBtn').hidden = false;
  $('assistBtn').focus();
}

// ---------- Поддержка (кабинет -> Telegram владельца -> ответ в кабинет) ----------

const SUPPORT_SEEN_KEY = 'bot_support_seen';
const SUPPORT_TEXT_MAX = 1000;
let assistMode = 'help';
let supportTimer = null;

function growInput() {
  const t = $('assistInput');
  t.style.height = 'auto';
  t.style.height = Math.min(t.scrollHeight, 120) + 'px';
}

function supportSeen() {
  try { return Number(localStorage.getItem(SUPPORT_SEEN_KEY)) || 0; } catch { return 0; }
}

function supportLatest() {
  let m = 0;
  for (const x of S?.supportMsgs || []) if (x.from !== 'user' && x.at > m) m = x.at;
  return m;
}

function supportUnread() {
  const seen = supportSeen();
  return (S?.supportMsgs || []).filter((x) => x.from === 'staff' && x.at > seen).length;
}

function markSupportSeen() {
  const m = supportLatest();
  if (!m) return;
  try { localStorage.setItem(SUPPORT_SEEN_KEY, String(m)); } catch { /* не страшно */ }
}

function updateSupportPip() {
  const open = !$('assist').hidden && assistMode === 'support';
  if (open) markSupportSeen();
  $('assistPip').hidden = open || supportUnread() === 0;
}

function subscribeSupport() {
  if (!S || !S.uid) return;
  const sid = S.id;
  const uid = S.uid;
  S.supportMsgs = [];
  S.supportPending = null;
  S.unsubSupport = onValue(ref(db, `support/${uid}`), (snap) => {
    if (!S || S.id !== sid) return;
    const v = snap.val() || {};
    S.supportMsgs = Object.keys(v)
      .map((k) => ({ id: k, from: v[k].from, text: String(v[k].text || ''), at: Number(v[k].at) || 0, delivered: v[k].delivered === true }))
      .filter((x) => x.from === 'user' || x.from === 'staff' || x.from === 'sys')
      .sort((a, b) => a.at - b.at);
    renderSupport();
    updateSupportPip();
  }, (err) => { console.error(err); });
  S.unsubSupportInbox = onValue(ref(db, `supportInbox/${uid}`), (snap) => {
    if (!S || S.id !== sid) return;
    const v = snap.val();
    S.supportPending = v && typeof v.text === 'string' ? { id: v.id, text: v.text, since: Date.now() } : null;
    clearTimeout(supportTimer);
    if (S.supportPending) supportTimer = setTimeout(renderSupport, 15000);
    renderSupport();
  }, (err) => { console.error(err); });
}

function stopSupport() {
  if (!S) return;
  try { S.unsubSupport?.(); } catch { /* */ }
  try { S.unsubSupportInbox?.(); } catch { /* */ }
  S.unsubSupport = S.unsubSupportInbox = null;
  S.supportMsgs = [];
  S.supportPending = null;
  clearTimeout(supportTimer);
  updateSupportPip();
}

function fmtWhen(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  const hm = d.toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString() ? hm : `${d.toLocaleDateString(locale(), { day: '2-digit', month: '2-digit' })} ${hm}`;
}

function renderSupport() {
  if (assistMode !== 'support') return;
  const log = $('assistLog');
  log.textContent = '';
  const add = (cls, nodes) => log.append(el('div', { class: 'msg ' + cls }, nodes));
  add('bot', [
    el('b', { text: 'Поддержка' }),
    el('p', { text: 'Опишите проблему или вопрос. Сообщение придёт владельцу бота, а ответ появится здесь. Если вы закроете окно, на кнопке ассистента загорится красная точка.' }),
  ]);
  if (!S || !S.uid) {
    add('sys', [document.createTextNode('Чтобы написать в поддержку, войдите в кабинет через Twitch.')]);
    return;
  }
  for (const m of S.supportMsgs || []) {
    const meta = el('span', { class: 'meta', text: [fmtWhen(m.at), m.from === 'user' && m.delivered ? 'доставлено' : ''].filter(Boolean).join(' · ') });
    if (m.from === 'sys') add('sys', [document.createTextNode(m.text)]);
    else if (m.from === 'user') add('me', [el('span', { class: 'txt', text: m.text }), meta]);
    else add('bot', [el('b', { text: 'Поддержка' }), el('p', { text: m.text }), meta]);
  }
  const p = S.supportPending;
  if (p && !(S.supportMsgs || []).some((x) => x.id === p.id)) {
    const late = Date.now() - p.since > 15000;
    add('me wait', [el('span', { class: 'txt', text: p.text }), el('span', { class: 'meta', text: late ? 'в очереди: бот сейчас не отвечает, сообщение отправится, когда он включится' : 'отправляется…' })]);
  }
  log.scrollTop = log.scrollHeight;
}

function setAssistMode(mode) {
  assistMode = mode === 'support' ? 'support' : 'help';
  const sup = assistMode === 'support';
  $('assistTitle').textContent = sup ? 'Поддержка' : 'Ассистент';
  $('assistSub').textContent = sup ? 'сообщение владельцу бота' : 'подсказки по кабинету и командам';
  $('assistSwitch').textContent = sup ? 'К ассистенту' : 'Написать в поддержку';
  const inp = $('assistInput');
  inp.maxLength = sup ? SUPPORT_TEXT_MAX : 200;
  inp.placeholder = sup ? 'Опишите проблему…' : 'Спросите про команды…';
  inp.setAttribute('aria-label', sup ? 'Сообщение в поддержку' : 'Вопрос ассистенту');
  if (sup) { renderSupport(); } else { $('assistLog').textContent = ''; openAssistantIntro(); }
  updateSupportPip();
  if (window.innerWidth > 520) inp.focus();
}

async function sendSupport(raw) {
  const text = String(raw || '').replace(/\r\n/g, '\n').trim();
  if (!text) return;
  if (!S || !S.uid) { toast('Сначала войдите в кабинет', 'err'); return; }
  if (text.length > SUPPORT_TEXT_MAX) { toast(`Слишком длинное сообщение (максимум ${SUPPORT_TEXT_MAX} символов)`, 'err'); return; }
  if (S.supportPending) { toast('Предыдущее сообщение ещё отправляется', 'err'); return; }
  const id = makeState(crypto.getRandomValues(new Uint8Array(12)));
  $('assistInput').value = '';
  growInput();
  try {
    await set(ref(db, `supportInbox/${S.uid}`), { id, text, createdAt: serverTimestamp() });
  } catch (e) {
    console.error(e);
    $('assistInput').value = text;
    growInput();
    toast(friendlyError(e, 'Сервер отклонил сообщение. Проверьте, что бот обновлён до последней версии (файл database.rules.json).'), 'err');
  }
}

function initExtras() {
  for (const b of document.querySelectorAll('#langSw button')) {
    b.setAttribute('aria-pressed', String(b.dataset.lang === getLang()));
    b.addEventListener('click', () => setLang(b.dataset.lang));
  }
  applyThemeIcon();
  $('themeBtn').addEventListener('click', onThemeToggle);
  initFx();
  $('fxBtn').addEventListener('click', () => { const id = nextFx(); toast(FX.find((f) => f.id === id).name, 'ok'); });
  $('newsPip').hidden = !!newsSeen() && entrySeen(CHANGELOG[0], newsSeen());
  $('newsBtn').addEventListener('click', openNews);
  $('newsClose').addEventListener('click', () => $('newsDlg').close());
  $('newsDlg').addEventListener('click', (e) => { if (e.target === $('newsDlg')) $('newsDlg').close(); });
  $('assistBtn').addEventListener('click', openAssistant);
  $('assistClose').addEventListener('click', closeAssistant);
  $('assistForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const v = $('assistInput').value;
    if (assistMode === 'support') { sendSupport(v); return; }
    $('assistInput').value = '';
    growInput();
    assistAsk(v);
  });
  $('assistInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); $('assistForm').requestSubmit(); }
  });
  $('assistInput').addEventListener('input', growInput);
  $('assistSwitch').addEventListener('click', () => setAssistMode(assistMode === 'support' ? 'help' : 'support'));
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('assist').hidden && !$('newsDlg').open) closeAssistant(); });
}

// Плитки и заголовок на обзоре
function renderStats(ch) {
  $('ovTitle').textContent = S?.active ? `Добро пожаловать, ${S.active}!` : 'Добро пожаловать!';
}

// ---------- Статистика чата ----------

function ensureStatsSub() {
  if (!S || !S.active || S.statsFor === S.active) return;
  try { S.unsubStats?.(); } catch { /* */ }
  const sid = S.id;
  const nick = S.active;
  S.statsFor = nick;
  S.statsData = undefined;
  S.unsubStats = onValue(
    ref(db, `stats/${nick}`),
    (snap) => {
      if (!S || S.id !== sid || S.active !== nick) return;
      S.statsData = snap.val() || {};
      renderChatStats();
    },
    (err) => {
      console.error(err);
      if (S && S.id === sid && S.active === nick) { S.statsData = null; renderChatStats(); }
    },
  );
}

const SVG_NS = 'http://www.w3.org/2000/svg';
function svgEl(tag, attrs = {}, children = []) {
  const n = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
  for (const c of children) n.append(c);
  return n;
}

// Подходящий «круглый» максимум для оси: 5, 10, 20, 50, 100, 200...
function niceMax(v) {
  if (v <= 5) return 5;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 5, 10]) if (v <= m * p) return m * p;
  return 10 * p;
}

function drawActivityChart(series, mode) {
  const box = $('statChart');
  box.replaceChildren();
  const W = 640, H = 220, L = 38, R = 8, T = 10, B = 26;
  const iw = W - L - R, ih = H - T - B;
  const max = niceMax(Math.max(0, ...series.bars.map((b) => b.value)));
  const svg = svgEl('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', class: 'chart',
    'aria-label': mode === '24h' ? 'Сообщений в чате по часам за последние 24 часа' : 'Сообщений в чате по дням за последние 14 дней' });
  for (let i = 0; i <= 4; i++) {
    const y = T + ih - (ih * i) / 4;
    svg.append(svgEl('line', { x1: L, x2: W - R, y1: y, y2: y, class: 'grid' }));
    svg.append(svgEl('text', { x: L - 6, y: y + 4, class: 'axis', 'text-anchor': 'end' }, [document.createTextNode(String(Math.round((max * i) / 4)))]));
  }
  const n = series.bars.length;
  const slot = iw / n;
  const bw = Math.max(3, slot * 0.68);
  const every = mode === '24h' ? 3 : 2;
  series.bars.forEach((b, i) => {
    const h = b.value ? Math.max(2, (b.value / max) * ih) : 0;
    const x = L + i * slot + (slot - bw) / 2;
    const g = svgEl('g', {}, [svgEl('title', {}, [document.createTextNode(`${b.title}: ${b.value}`)])]);
    // невидимая область нажатия на всю колонку, чтобы подсказка появлялась и у низких столбиков
    g.append(svgEl('rect', { x: L + i * slot, y: T, width: slot, height: ih, class: 'hit' }));
    if (h) g.append(svgEl('rect', { x, y: T + ih - h, width: bw, height: h, rx: 3, class: 'bar' }));
    svg.append(g);
    if ((n - 1 - i) % every === 0) {
      svg.append(svgEl('text', { x: x + bw / 2, y: H - 8, class: 'axis', 'text-anchor': 'middle' }, [document.createTextNode(b.label)]));
    }
  });
  box.append(svg);
}

function renderChatStats() {
  if (!S) return;
  const d = S.statsData;
  const mode = S.statsMode;
  $('statMode24').setAttribute('aria-pressed', String(mode === '24h'));
  $('statMode14').setAttribute('aria-pressed', String(mode === '14d'));
  const list = $('chatTop');
  list.replaceChildren();
  if (d === undefined) {
    $('chatTopEmpty').textContent = 'Загрузка…'; $('chatTopEmpty').hidden = false;
    $('statChart').replaceChildren(); $('statChartEmpty').hidden = true;
    for (const id of ['stat24', 'stat14', 'statPeak']) $(id).textContent = '…';
    return;
  }
  if (d === null) {
    $('chatTopEmpty').textContent = 'Нет доступа к статистике. Проверьте, что бот обновлён до последней версии (файл database.rules.json).'; $('chatTopEmpty').hidden = false;
    return;
  }
  const nowMs = Date.now();
  const hours = d.hours || {};
  const s24 = activitySeries(hours, nowMs, '24h');
  const s14 = activitySeries(hours, nowMs, '14d');
  $('stat24').textContent = String(s24.sum);
  $('stat14').textContent = String(s14.sum);
  $('statPeak').textContent = s24.peak ? `${s24.peak.title.slice(-5)}` : '—';
  const cur = mode === '24h' ? s24 : s14;
  drawActivityChart(cur, mode);
  $('statChartEmpty').hidden = cur.sum > 0;
  const { total, top } = topChatters(d.users, 10);
  const topMax = top.length ? top[0].n : 1;
  top.forEach((r, i) => {
    list.append(el('li', { class: 'toprow' }, [
      el('span', { class: `rankno r${i + 1}`, text: `#${i + 1}` }),
      el('span', { class: 'topname' }, [
        el('span', { text: r.nick }),
        el('span', { class: 'meter' }, [el('span', { class: 'meter-fill', style: `width:${Math.max(3, Math.round((r.n / topMax) * 100))}%` })]),
      ]),
      el('span', { class: 'topval', text: `${r.n} сообщ.` }),
    ]));
  });
  $('chatTopTotal').textContent = total ? `(всего зрителей в списке: ${total})` : '';
  $('chatTopEmpty').textContent = 'Пока нет данных: статистика копится с момента, как бот обновлён и в чате появились сообщения.';
  $('chatTopEmpty').hidden = total > 0;
}

function onStatMode(mode) {
  if (!S) return;
  S.statsMode = mode;
  renderChatStats();
}

function stopExtras() {
  if (!S) return;
  try { S.unsubPurchases?.(); } catch { /* */ }
  try { S.unsubPoints?.(); } catch { /* */ }
  try { S.unsubPred?.(); } catch { /* */ }
  try { S.unsubStats?.(); } catch { /* */ }
  S.unsubPurchases = S.unsubPoints = S.unsubPred = S.unsubStats = null;
  resetExtras();
  resetClips();
  S.statsData = undefined;
  S.statsFor = null;
  S.predLink = undefined;
  S.predFor = null;
  S.purchases = [];
  S.pointsFor = null;
  S.pointsData = undefined;
}

function stopAccess() {
  if (!S) return;
  try { S.unsubAccess?.(); } catch { /* */ }
  try { S.unsubMods?.(); } catch { /* */ }
  S.unsubAccess = S.unsubMods = null;
  S.access = [];
  S.accessLoaded = false;
  S.mods = null;
}

// ---------- Подключение бота через сайт ----------

const JOIN_WAIT_MS = 25 * 1000;
const JOIN_MESSAGES = {
  notfound: 'Аккаунт Valorant не найден. Проверьте ник и тег.',
  ratelimit: 'Сервис рангов сейчас перегружен. Попробуйте через минуту.',
  apierror: 'Не удалось проверить аккаунт Valorant. Попробуйте позже.',
  blocked: 'Бот недоступен для вашего канала.',
  full: 'Свободных мест у бота пока нет. Попробуйте позже.',
  notlinked: 'Twitch не привязан к этому входу. Выйдите и привяжите Twitch заново.',
  badformat: 'Проверьте ник, тег и регион.',
  expired: 'Заявка устарела. Попробуйте ещё раз.',
  busy: 'Бот сейчас занят. Попробуйте через минуту.',
  error: 'Боту не удалось подключиться. Попробуйте позже.',
};

function setJoinBusy(busy, text = '') {
  for (const id of ['jName', 'jTag', 'jRegion', 'jSave']) $(id).disabled = busy;
  const st = $('jStatus');
  st.textContent = text;
  st.hidden = !text;
}

// Прекращает ожидание ответа бота (таймер и подписка на joinResults).
function endJoin() {
  const j = S?.joining;
  if (!j) return;
  clearTimeout(j.timer);
  try { j.unsub?.(); } catch { /* */ }
  S.joining = null;
  setJoinBusy(false);
}

function renderModHint() {
  const name = String(PUB.botName || '').replace(/[^A-Za-z0-9_]/g, '');
  $('modCmd').textContent = '/mod ' + (name || 'имя_бота');
  $('modHint').hidden = !S?.showModHint || !isOwn();
}

async function onJoinSubmit(ev) {
  ev.preventDefault();
  if (!S || S.joining) return;
  // Аккаунт Valorant необязателен: пустые ник и тег = подключить бота без него (добавить можно позже)
  const withValorant = $('jName').value.trim() !== '' || $('jTag').value.trim() !== '';
  const n = validateValorantName($('jName').value);
  const t = validateTag($('jTag').value);
  const r = validateRegion($('jRegion').value);
  if (withValorant) {
    const bad = [n, t, r].find((x) => !x.ok);
    if (bad) { setError('jError', bad.error + ' Или оставьте ник и тег пустыми, чтобы подключить бота без Valorant.'); return; }
  }
  setError('jError', '');

  const sid = S.id;
  const uid = S.uid;
  const id = makeState(crypto.getRandomValues(new Uint8Array(12)));
  const job = { id, timer: null, unsub: null };
  S.joining = job;
  setJoinBusy(true, 'Подключаем бота… обычно это занимает несколько секунд.');

  job.unsub = onValue(
    ref(db, `joinResults/${uid}`),
    (snap) => {
      if (!S || S.id !== sid || S.joining !== job) return;
      const v = snap.val();
      if (!v || v.id !== id) return;              // ответ на какую-то прошлую заявку
      endJoin();
      if (v.code === 'ok') {
        S.showModHint = true;
        renderModHint();
        toast('Бот подключён к вашему каналу', 'ok');
      } else if (v.code === 'exists') {
        toast('Бот уже подключён к вашему каналу', 'ok');
      } else {
        setError('jError', JOIN_MESSAGES[v.code] || JOIN_MESSAGES.error);
      }
    },
    (err) => {
      console.error(err);
      if (!S || S.id !== sid || S.joining !== job) return;
      endJoin();
      setError('jError', friendlyError(err, 'Нет доступа к ответу бота. Проверьте, что бот обновлён до последней версии (файл database.rules.json).'));
    },
  );
  job.timer = setTimeout(() => {
    if (!S || S.id !== sid || S.joining !== job) return;
    endJoin();
    if (S.channel === null) setError('jError', 'Бот не ответил. Возможно, он сейчас выключен. Попробуйте ещё раз позже.');
  }, JOIN_WAIT_MS);

  try {
    await set(ref(db, `joinRequests/${uid}`), {
      id, ...(withValorant ? { name: n.value, tag: t.value, region: r.value } : {}), createdAt: serverTimestamp(),
    });
  } catch (e) {
    console.error(e);
    if (S && S.id === sid && S.joining === job) {
      endJoin();
      setError('jError', friendlyError(e, 'Сервер отклонил заявку. Проверьте, что бот обновлён до последней версии (файл database.rules.json).'));
    }
  }
}

// ---------- Вкладки и выбор экрана ----------

function loadTab() {
  try {
    const v = localStorage.getItem(TAB_KEY);
    return v === 'admin' || v === 'cabinet' ? v : null;
  } catch { return null; }
}
function saveTab(v) {
  try { localStorage.setItem(TAB_KEY, v); } catch { /* не страшно */ }
}

function effectiveTab() {
  if (!S || !S.isAdmin) return 'cabinet';
  if (S.tab) return S.tab;
  return S.channel === null ? 'admin' : 'cabinet';   // у владельца бота может не быть своего канала
}

function renderTabs() {
  const t = effectiveTab();
  $('tabCabinet').setAttribute('aria-selected', String(t === 'cabinet'));
  $('tabAdmin').setAttribute('aria-selected', String(t === 'admin'));
}

function setTab(tab) {
  if (!S || !S.isAdmin) return;
  S.tab = tab;
  saveTab(tab);
  route();
}

// Показывает нужный экран по текущему состоянию (вкладка, загружен ли канал, есть ли он).
function route() {
  if (!S || !S.nick) return;
  if (effectiveTab() === 'admin') {
    showView('admin');
    renderAdmin();
    return;
  }
  if (S.channel === undefined) { showView('loading'); return; }
  if (S.channel === null) { showView('nochannel'); return; }
  showView('dashboard');
  renderDashboard();
}

// ---------- Админ-панель ----------

function freshAdmin() {
  return {
    status: null, channels: null, stats: null, settings: null, blocked: null,
    loaded: {}, errors: {},
    offset: 0,                 // разница между часами сервера и этого устройства
    filter: '',
    seenAlertAt: null,         // самое новое оповещение, о котором уже знаем
    wasOnline: null,
  };
}

function serverNow() { return Date.now() + (S?.admin?.offset || 0); }

// Владелец бота определяется по узлу admins/{ник}: его пишет только бот из списка ADMINS.
function subscribeAdminFlag() {
  const sid = S.id;
  const nick = S.nick;
  S.unsubAdminFlag = onValue(
    ref(db, `admins/${nick}`),
    (snap) => {
      if (!S || S.id !== sid || S.nick !== nick) return;
      const is = snap.val() === true;
      if (is === S.isAdmin) return;
      S.isAdmin = is;
      if (is) { S.tab = loadTab(); startAdmin(); } else stopAdminData();
      route();
    },
    (err) => { console.error(err); /* не владелец или правила не обновлены: вкладки просто не будет */ },
  );
}

let adminRaf = null;
const adminPending = new Set();
function scheduleAdminRender(...parts) {
  for (const p of parts) adminPending.add(p);
  if (adminRaf) return;
  adminRaf = requestAnimationFrame(() => {
    adminRaf = null;
    const p = new Set(adminPending);
    adminPending.clear();
    if (S?.isAdmin && effectiveTab() === 'admin') renderAdmin(p);
  });
}

const ADMIN_SOURCES = [
  ['admin/status', 'status', ['status', 'alerts', 'limits']],
  ['channels', 'channels', ['channels']],
  ['admin/channelStats', 'stats', ['channels']],
  ['admin/settings', 'settings', ['limits']],
  ['admin/blocked', 'blocked', ['channels']],
];

function startAdmin() {
  stopAdminData();
  S.admin = freshAdmin();
  const sid = S.id;
  for (const [path, key, parts] of ADMIN_SOURCES) {
    S.adminUnsubs.push(onValue(
      ref(db, path),
      (snap) => {
        if (!S || S.id !== sid || !S.admin) return;
        S.admin[key] = snap.val();
        S.admin.loaded[key] = true;
        delete S.admin.errors[key];
        if (key === 'status') checkAdminEvents();
        if (key === 'channels') renderChanBar();
        scheduleAdminRender(...parts, ...(Object.keys(S.admin.errors).length ? ['status'] : []));
      },
      (err) => {
        console.error(err);
        if (!S || S.id !== sid || !S.admin) return;
        S.admin.errors[key] = err?.code || 'error';
        scheduleAdminRender('status');
      },
    ));
  }
  S.adminUnsubs.push(onValue(ref(db, '.info/serverTimeOffset'), (snap) => {
    if (S?.admin) S.admin.offset = Number(snap.val()) || 0;
  }));
  S.adminTimer = setInterval(() => {
    if (!S?.admin) return;
    checkAdminEvents();
    if (effectiveTab() === 'admin') renderAdmin(new Set(['status', 'alerts']));
  }, ADMIN_TICK_MS);
}

// Закрывает только данные админ-панели (подписки, таймер, значок в названии), флаг владельца остаётся.
function stopAdminData() {
  if (!S) return;
  for (const off of S.adminUnsubs) { try { off(); } catch { /* */ } }
  S.adminUnsubs = [];
  clearInterval(S.adminTimer);
  S.adminTimer = null;
  S.admin = null;
  document.title = BASE_TITLE;
}

// Закрывает всё: и данные, и слежение за флагом владельца (выход, потеря привязки).
function stopAdmin() {
  if (!S) return;
  stopAdminData();
  try { S.unsubAdminFlag?.(); } catch { /* */ }
  S.unsubAdminFlag = null;
  S.isAdmin = false;
}

function renderAdmin(parts = new Set(['status', 'alerts', 'channels', 'limits'])) {
  if (!S?.isAdmin || !S.admin) return;
  if (parts.has('status')) renderBotState();
  if (parts.has('alerts')) renderAlerts();
  if (parts.has('channels')) renderAdminChannels();
  if (parts.has('limits')) renderLimits();
  renderKpis();
  updateNotifyButton();
}

// ---- плитки сверху админ-панели ----
let admChip = 'all';
let admSort = 'activity';

function kpi(label, value, sub, cls, bar) {
  return el('div', { class: 'kpi' + (cls ? ' ' + cls : '') }, [
    el('div', { class: 'kpi-label', text: label }),
    el('div', { class: 'kpi-value', text: value }),
    el('div', { class: 'kpi-sub', text: sub || '' }),
    Number.isFinite(bar) ? el('div', { class: 'kpi-bar' }, [el('i', { style: `width:${Math.max(2, Math.min(100, Math.round(bar * 100)))}%` })]) : null,
  ]);
}

function renderKpis() {
  const A = S?.admin;
  const box = $('admKpi');
  if (!A || !box) return;
  box.replaceChildren();
  const st = A.status;
  const now = serverNow();
  if (!st) { box.append(kpi('Бот', A.loaded.status ? 'нет данных' : '…', '', 'warn')); return; }
  const online = botOnline(st, now);
  const tw = st.twitch || {};
  const c = st.channels || {};
  const lim = st.limits || {};
  const h = st.henrik || {};
  const rows = A.loaded.channels ? buildAdminRows(A.channels, A.stats, A.blocked) : [];
  const msgs = rows.reduce((n, r) => n + (r.stat.messages || 0), 0);
  const ranks = rows.reduce((n, r) => n + (r.stat.rank || 0), 0);
  const al = alertsOf(st);
  const bad = al.filter((a) => a.level !== 'info').length;

  box.append(
    kpi('Бот', online ? 'онлайн' : 'не отвечает', online && Number.isFinite(st.startedAt) ? 'без перезапуска ' + formatDuration(now - st.startedAt) : (Number.isFinite(st.heartbeatAt) ? 'сигнал ' + formatAgo(now - st.heartbeatAt) : ''), online ? 'ok' : 'bad'),
    kpi('Twitch', tw.connected ? 'подключён' : 'нет связи', Number.isFinite(tw.lastDisconnectAt) ? 'разрыв ' + formatAgo(now - tw.lastDisconnectAt) : 'разрывов не было', tw.connected ? 'ok' : 'bad'),
    kpi('Каналы', `${c.total ?? 0}${lim.maxChannels ? ' / ' + lim.maxChannels : ''}`, `работают ${c.enabled ?? 0} · блок ${c.blocked ?? 0}`, '', lim.maxChannels ? (c.total || 0) / lim.maxChannels : null),
    kpi('Сообщений в чатах', msgs.toLocaleString('ru-RU'), `команд !rank: ${ranks.toLocaleString('ru-RU')}`),
    kpi('HenrikDev', `${h.requestsHour ?? 0} / час`, `ошибок за час ${h.errorsHour ?? 0} · за сутки ${h.requestsDay ?? 0} запросов`, (h.errorsHour || 0) > 5 ? 'warn' : '', Number.isFinite(h.remaining) && Number.isFinite(h.limit) && h.limit ? h.remaining / h.limit : null),
    kpi('Оповещения', String(bad), bad ? 'требуют внимания' : 'всё спокойно', bad ? 'warn' : 'ok'),
  );
  const n = $('admAlertN');
  n.hidden = !bad;
  n.textContent = String(bad);
}

function setAdmTab(name) {
  for (const t of document.querySelectorAll('[data-atab]')) t.setAttribute('aria-selected', String(t.dataset.atab === name));
  for (const p of document.querySelectorAll('[data-apane]')) p.hidden = p.dataset.apane !== name;
}

function kvRow(grid, label, value) {
  grid.append(el('dt', { text: label }), el('dd', { text: value }));
}

function renderBotState() {
  const A = S.admin;
  const st = A.status;
  const box = $('botState');
  const grid = $('statusGrid');
  box.replaceChildren();
  grid.replaceChildren();

  const setState = (cls, text) => box.append(el('span', { class: 'dot ' + cls, 'aria-hidden': 'true' }), el('span', { text }));

  if (Object.keys(A.errors).length) {
    setState('bad', 'Нет доступа к данным админ-панели (' + Object.values(A.errors)[0] + '). ' + PERM_HINT);
    return;
  }
  if (!A.loaded.status) { setState('warn', 'Загрузка…'); return; }
  if (!st) {
    setState('warn', 'Бот ещё не передавал своё состояние. Обновите bot.js на хостинге и перезапустите бота.');
    return;
  }

  const now = serverNow();
  const online = botOnline(st, now);
  if (online) setState('ok', 'Бот онлайн');
  else setState('bad', 'Бот не отвечает: последний сигнал ' + (Number.isFinite(st.heartbeatAt) ? formatAgo(now - st.heartbeatAt) : 'неизвестно когда'));

  kvRow(grid, 'Работает без перезапуска', online && Number.isFinite(st.startedAt) ? formatDuration(now - st.startedAt) : '—');

  const tw = st.twitch || {};
  let twText = tw.connected ? 'Подключён' : 'Нет соединения';
  if (Number.isFinite(tw.lastDisconnectAt)) {
    twText += ` (последний разрыв ${formatAgo(now - tw.lastDisconnectAt)}${tw.lastDisconnectReason ? ': ' + tw.lastDisconnectReason : ''})`;
  }
  kvRow(grid, 'Twitch', twText);

  // Модерация через Twitch API: нужна фильтрам чата и таймауту рулетки
  const mod = st.moderation;
  if (mod && typeof mod === 'object') {
    const missing = mod.missing ? Object.values(mod.missing) : [];
    let modText;
    if (mod.ready) modText = `работает (токен аккаунта ${mod.login || 'бота'})`;
    else if (mod.error) modText = `недоступна: ${mod.error}`;
    else if (missing.length) modText = `недоступна: у токена бота нет прав ${missing.join(', ')}`;
    else modText = 'недоступна: токен ещё не проверен';
    kvRow(grid, 'Модерация чата (фильтры)', modText);
  } else {
    kvRow(grid, 'Модерация чата (фильтры)', 'нет данных (обновите bot.js и перезапустите бота)');
  }

  const chat = st.chat;
  if (chat && typeof chat === 'object') {
    kvRow(grid, 'Сообщения бота (значок «бот»)', chat.viaApi
      ? `через Twitch API · отправлено: ${chat.sent ?? 0}, через IRC вместо API: ${chat.fallback ?? 0}`
      : `через IRC, без значка: ${chat.problem || 'причина неизвестна'}`);
  }

  const pr = st.predictions;
  if (pr && typeof pr === 'object') {
    kvRow(grid, 'Предсказания Twitch', pr.configured
      ? `доступны · подключено каналов: ${pr.linked ?? 0} · идут сейчас: ${pr.active ?? 0}`
      : 'не настроены: в .env бота нет TWITCH_CLIENT_SECRET');
  } else {
    kvRow(grid, 'Предсказания Twitch', 'нет данных (обновите bot.js и перезапустите бота)');
  }

  const c = st.channels || {};
  const lim = st.limits || {};
  kvRow(grid, 'Каналы', `${c.total ?? 0} из ${lim.maxChannels ?? '?'} · включено ${c.enabled ?? 0} · заблокировано ${c.blocked ?? 0}`);

  const h = st.henrik || {};
  kvRow(grid, 'HenrikDev: запросов', `за час ${h.requestsHour ?? 0}, за сутки ${h.requestsDay ?? 0}`);
  kvRow(grid, 'HenrikDev: ошибок', `за час ${h.errorsHour ?? 0}, за сутки ${h.errorsDay ?? 0} (ответов 429 за сутки: ${h.rateLimitedDay ?? 0})`);

  if (Number.isFinite(h.remaining) && Number.isFinite(h.limit)) {
    const expired = Number.isFinite(h.resetAt) && now > h.resetAt;
    const ago = Number.isFinite(h.observedAt) ? formatAgo(now - h.observedAt) : '';
    const text = expired
      ? `окно уже сбросилось, доступно до ${h.limit} запросов (по последнему ответу, ${ago}, оставалось ${h.remaining})`
      : `осталось ${h.remaining} из ${h.limit}${Number.isFinite(h.resetAt) ? `, сброс через ${Math.max(0, Math.ceil((h.resetAt - now) / 1000))} с` : ''} (по последнему ответу, ${ago})`;
    kvRow(grid, 'HenrikDev: лимит запросов', text);
  } else {
    kvRow(grid, 'HenrikDev: лимит запросов', 'пока нет данных (появятся после первого запроса !rank)');
  }

  let last = '—';
  if (h.lastStatus) last = `HTTP ${h.lastStatus}`;
  if (Number.isFinite(h.lastOkAt)) last += `, последний успешный ответ ${formatAgo(now - h.lastOkAt)}`;
  kvRow(grid, 'HenrikDev: последний ответ', last);
  if (h.lastError && Number.isFinite(h.lastErrorAt)) kvRow(grid, 'HenrikDev: последняя ошибка', `${h.lastError} (${formatAgo(now - h.lastErrorAt)})`);
}

const ALERT_LEVEL = { info: ['Инфо', ''], warn: ['Внимание', 'warn'], error: ['Ошибка', 'bad'] };

function renderAlerts() {
  const list = $('alertList');
  list.replaceChildren();
  const alerts = alertsOf(S.admin.status);
  const now = serverNow();
  for (const a of alerts) {
    const [label, cls] = ALERT_LEVEL[a.level];
    list.append(el('li', { class: 'item alert-item' }, [
      el('span', { class: 'pill ' + cls, text: label }),
      el('span', { class: 'item-text', text: a.text }),
      el('span', { class: 'when', text: formatAgo(now - a.at) }),
    ]));
  }
  $('alertEmpty').hidden = alerts.length > 0;
}

const STATUS_VIEW = {
  active: ['Работает', 'ok'],
  off: ['Выключен', 'warn'],
  'auto-off': ['Отключён из-за тишины', 'warn'],
  blocked: ['Заблокирован', 'bad'],
};

const ADM_CHIPS = [['all', 'Все'], ['active', 'Работают'], ['off', 'Выключены'], ['blocked', 'Заблокированы']];

function renderAdminChannels() {
  const A = S.admin;
  const list = $('chanList');
  list.replaceChildren();
  if (!A.loaded.channels) { $('chanEmpty').textContent = 'Загрузка…'; $('chanEmpty').hidden = false; return; }

  const rows = buildAdminRows(A.channels, A.stats, A.blocked);
  $('chanCount').textContent = `(${rows.length})`;
  const now = serverNow();

  const inChip = (r) => admChip === 'all' || (admChip === 'active' && r.status === 'active') || (admChip === 'off' && (r.status === 'off' || r.status === 'auto-off')) || (admChip === 'blocked' && r.status === 'blocked');
  const chips = $('admChips');
  chips.replaceChildren();
  for (const [key, label] of ADM_CHIPS) {
    const count = rows.filter((r) => key === 'all' || (key === 'active' && r.status === 'active') || (key === 'off' && (r.status === 'off' || r.status === 'auto-off')) || (key === 'blocked' && r.status === 'blocked')).length;
    chips.append(el('button', { class: 'ftab', type: 'button', role: 'tab', 'aria-selected': String(admChip === key), onclick: () => { admChip = key; renderAdminChannels(); } }, [el('span', { text: label }), el('span', { class: 'cnt', text: String(count) })]));
  }

  const q = A.filter.trim().toLowerCase();
  const shown = rows.filter((r) => inChip(r) && (!q || r.nick.includes(q)));
  const by = {
    activity: (x, y) => (y.stat.lastMessageAt || 0) - (x.stat.lastMessageAt || 0),
    messages: (x, y) => (y.stat.messages || 0) - (x.stat.messages || 0),
    nick: (x, y) => x.nick.localeCompare(y.nick),
  }[admSort] || (() => 0);
  shown.sort(by);
  const maxMsgs = Math.max(1, ...rows.map((r) => r.stat.messages || 0));

  for (const r of shown) {
    const [label, cls] = STATUS_VIEW[r.status];
    const nameEl = /^[a-z0-9_]{3,25}$/.test(r.nick)
      ? el('a', { href: `https://www.twitch.tv/${r.nick}`, target: '_blank', rel: 'noopener', text: r.nick })
      : el('span', { text: r.nick });
    const live = r.stat.lastMessageAt && now - r.stat.lastMessageAt < 10 * 60 * 1000;
    const activity = r.stat.lastMessageAt ? 'чат ' + formatAgo(now - r.stat.lastMessageAt) : 'чат молчит';
    const metrics = el('div', { class: 'chan-metrics' }, [
      el('span', { text: `💬 ${(r.stat.messages || 0).toLocaleString('ru-RU')}` }),
      el('span', { text: `!rank ${r.stat.rank || 0}` }),
      el('span', { text: `команд ${r.commands}` }),
      el('span', { text: `авто ${r.timers}` }),
      el('span', { class: live ? 'hot' : '', text: activity }),
    ]);
    const main = el('div', { class: 'item-main' }, [
      el('div', { class: 'chan-head' }, [nameEl, el('span', { class: 'pill ' + cls, text: label })]),
      el('div', { class: 'chan-meta', text: `Valorant: ${r.name || '—'}#${r.tag || '—'} (${r.region})` }),
      metrics,
      el('div', { class: 'chan-bar' }, [el('i', { style: `width:${Math.max(1, Math.round(((r.stat.messages || 0) / maxMsgs) * 100))}%` })]),
      r.blocked ? el('div', { class: 'chan-reason', text: 'Причина блокировки: ' + (r.blocked.reason || 'не указана') }) : null,
    ]);

    const more = el('div', { class: 'chan-more', hidden: '' });
    const actions = [el('button', { class: 'btn small primary', type: 'button', text: 'Открыть', title: 'Открыть в кабинете', onclick: () => openChannelAsAdmin(r.nick) })];
    if (r.status !== 'blocked') {
      actions.push(el('button', { class: 'btn small', type: 'button', text: r.enabled ? 'Выключить' : 'Включить', onclick: () => adminSetEnabled(r.nick, !r.enabled) }));
      more.append(el('button', { class: 'btn small danger', type: 'button', text: 'Заблокировать', onclick: () => adminBlock(r.nick) }));
    } else {
      actions.push(el('button', { class: 'btn small', type: 'button', text: 'Разблокировать', onclick: () => adminUnblock(r.nick) }));
    }
    more.append(el('button', { class: 'btn small danger', type: 'button', text: 'Удалить', onclick: () => adminRemove(r.nick) }));
    actions.push(el('button', { class: 'btn small ghost', type: 'button', text: '⋯', title: 'Ещё', 'aria-label': 'Ещё', onclick: () => { more.hidden = !more.hidden; } }));

    const initial = (r.nick[0] || '?').toUpperCase();
    list.append(el('li', { class: 'item chan' + (r.status === 'blocked' ? ' blocked' : '') }, [
      el('div', { class: 'chan-ava ' + cls, 'aria-hidden': 'true', text: initial }),
      main,
      el('div', { class: 'item-actions' }, [...actions, more]),
    ]));
  }

  const empty = $('chanEmpty');
  if (!rows.length) { empty.textContent = 'К боту пока не подключён ни один канал.'; empty.hidden = false; }
  else if (!shown.length) { empty.textContent = 'Ничего не найдено.'; empty.hidden = false; }
  else empty.hidden = true;
}

function renderLimits() {
  const A = S.admin;
  const st = A.status;
  const settings = A.settings && typeof A.settings === 'object' ? A.settings : {};
  for (const [id, key] of LIMIT_FIELDS) {
    const input = $(id);
    const def = st?.defaults?.[key];
    input.placeholder = Number.isFinite(def) ? `по умолчанию: ${def}` : 'по умолчанию';
    if (!S.dirtyLimits) input.value = Number.isInteger(settings[key]) ? String(settings[key]) : '';
  }
  const l = st?.limits;
  $('limitsNote').textContent = l
    ? `Сейчас действует: каналов до ${l.maxChannels}, команд до ${l.maxCommands}, авто-сообщений до ${l.maxTimers}, ${l.inactiveDays ? `отключение после ${l.inactiveDays} дн. тишины` : 'автоотключение выключено'}. Лимиты не удаляют то, что уже есть: они только не дают добавить сверх нормы.`
    : '';
}

// ---------- Админ-панель: действия ----------

// Владелец бота открывает любой канал в обычном кабинете (с правами модератора).
function openChannelAsAdmin(nick) {
  if (!S || !S.isAdmin || !LOGIN_RE.test(nick)) return;
  if (nick !== S.active) switchChannel(nick);
  setTab('cabinet');
}

async function adminSetEnabled(nick, on) {
  await save(
    () => update(ref(db, `channels/${nick}`), { enabled: on }),
    on ? `Канал ${nick} включён` : `Канал ${nick} выключен`,
    PERM_HINT,
  );
}

async function adminBlock(nick) {
  const reason = prompt(`Заблокировать канал ${nick}? Бот перестанет отвечать в его чате и не даст ему подключиться снова.\n\nПричина (можно оставить пустой):`, '');
  if (reason === null) return;
  const text = reason.replace(/\s+/g, ' ').trim().slice(0, 100);
  const data = { at: serverTimestamp() };
  if (text) data.reason = text;
  await save(() => set(ref(db, `admin/blocked/${nick}`), data), `Канал ${nick} заблокирован`, PERM_HINT);
}

async function adminUnblock(nick) {
  await save(() => set(ref(db, `admin/blocked/${nick}`), null), `Канал ${nick} разблокирован`, PERM_HINT);
}

async function adminRemove(nick) {
  if (!confirm(`Удалить канал ${nick} из бота?\n\nКоманды, авто-сообщения и настройки этого канала пропадут. Стример сможет подключиться заново командой !join.`)) return;
  await save(() => set(ref(db, `channels/${nick}`), null), `Канал ${nick} удалён`, PERM_HINT);
}

async function onLimitsSubmit(ev) {
  ev.preventDefault();
  const changes = {};
  for (const [id, key] of LIMIT_FIELDS) {
    const r = validateAdminLimit(key, $(id).value);
    if (!r.ok) { setError('limitsError', r.error); return; }
    changes[key] = r.value;       // null = убрать своё значение, бот возьмёт значение по умолчанию
  }
  setError('limitsError', '');
  $('limitsSave').disabled = true;
  const ok = await save(() => update(ref(db, 'admin/settings'), changes), 'Лимиты сохранены', PERM_HINT);
  $('limitsSave').disabled = false;
  if (ok) S.dirtyLimits = false;
}

// ---------- Админ-панель: события и уведомления ----------

function notify(msg, kind = 'err') {
  toast(msg, kind);
  try {
    if ('Notification' in window && Notification.permission === 'granted') {
      new Notification('Кабинет Twitch-бота', { body: msg });
    }
  } catch { /* не страшно */ }
}

// Следит за состоянием бота: новые оповещения, пропажа и возвращение сигнала, значок в названии вкладки.
function checkAdminEvents() {
  const A = S?.admin;
  if (!A || !A.loaded.status || !A.status) return;
  const now = serverNow();
  const alerts = alertsOf(A.status);
  const newest = alerts.reduce((m, a) => Math.max(m, a.at), 0);

  if (A.seenAlertAt === null) {
    A.seenAlertAt = newest;                       // при открытии страницы про старые оповещения не уведомляем
  } else if (newest > A.seenAlertAt) {
    const fresh = alerts.filter((a) => a.at > A.seenAlertAt && a.level !== 'info');
    A.seenAlertAt = newest;
    for (const a of fresh.slice(0, 3)) notify('Бот: ' + a.text, 'err');
  }

  const online = botOnline(A.status, now);
  if (A.wasOnline === true && !online) notify('Бот не отвечает: сигнал пропал.');
  else if (A.wasOnline === false && online) notify('Бот снова онлайн.', 'ok');
  A.wasOnline = online;

  const recentError = alerts.some((a) => a.level === 'error' && now - a.at < 30 * 60 * 1000);
  document.title = !online || recentError ? '⚠ ' + BASE_TITLE : BASE_TITLE;
}

function updateNotifyButton() {
  const b = $('notifyBtn');
  if (!('Notification' in window)) { b.hidden = true; return; }
  b.hidden = false;
  const p = Notification.permission;
  b.disabled = p !== 'default';
  b.textContent = p === 'granted' ? 'Уведомления в браузере включены'
    : p === 'denied' ? 'Уведомления запрещены в браузере'
      : 'Включить уведомления в браузере';
}

async function onNotifyClick() {
  try { await Notification.requestPermission(); } catch (e) { console.error(e); }
  updateNotifyButton();
}

// ---------- Отрисовка кабинета ----------

function renderDashboard() {
  const ch = S.channel;
  if (!ch) return;

  // Бот вкл/выкл
  $('enabledToggle').checked = ch.enabled;
  $('enabledLabel').textContent = ch.enabled ? 'Включён' : 'Выключен';
  $('enabledNote').textContent = ch.enabled
    ? 'Бот отвечает в чате: !rank, свои команды и авто-сообщения работают.'
    : 'Бот молчит в чате: !rank, команды и авто-сообщения не отправляются. Управление через чат продолжает работать.';

  // Valorant
  if (!S.dirtyValorant) {
    $('vName').value = ch.name;
    $('vTag').value = ch.tag;
    $('vRegion').value = ch.region;
  }

  // Игры
  $('autoPredToggle').checked = ch.autoPred === true;
  renderClipSettings(ch);
  $('autoPredLabel').textContent = ch.autoPred === true ? 'Включены' : 'Выключены';
  $('gamesToggle').checked = ch.games;
  $('gamesLabel').textContent = ch.games ? 'Включены' : 'Выключены';
  $('rouletteToggle').checked = ch.roulette;
  $('rouletteLabel').textContent = ch.roulette ? 'Включена' : 'Выключена';

  renderModHint();
  renderAccounts(ch);
  renderMods();
  renderCommands(ch);
  renderTimers(ch);
  renderFilters(ch);
  renderPreviews();
  renderPoints(ch);
  renderShop(ch);
  renderOrders();
  ensurePredSub();
  renderPred();
  renderSummary(ch);
  showPanel(S.panel);
}

// ---------- Меню кабинета ----------

const NAV_MAIN = ['overview', 'commands', 'filters', 'points'];

function showPanel(name) {
  if (!PANELS.includes(name) || (name === 'mods' && !isOwn()) || (name === 'clips' && !clipsAvailable())) name = 'overview';
  S.panel = name;
  for (const p of document.querySelectorAll('.panel')) p.hidden = p.dataset.panel !== name;
  for (const b of document.querySelectorAll('.navbtn')) {
    if (b.dataset.nav === name) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  }
  const sideNav = $('sideNav');
  sideNav.classList.remove('more-open');
  document.body.classList.remove('nav-more');
  $('navMore').setAttribute('aria-expanded', 'false');
  $('navMore').classList.toggle('active', !NAV_MAIN.includes(name));
  sideNav.querySelector('[data-nav="mods"]').hidden = !isOwn();
  sideNav.querySelector('[data-nav="clips"]').hidden = !clipsAvailable();
  sideNav.querySelector('[data-nav="music"]').hidden = false;
  $('navGroupManage').hidden = !isOwn();
  if (name === 'points' || name === 'overview') { ensurePointsSub(); renderLeaders(); }
  if (name === 'pred') { ensurePredSub(); renderPred(); }
  if (name === 'polls') showPolls();
  if (name === 'summaries') showSummaries();
  if (name === 'clips') showClips();
  if (name === 'stats') { ensureStatsSub(); renderChatStats(); }
  if (name === 'music' && S.nick && S.active) {
    initMusic({ uid: S.uid, nick: S.active, isOwner: isOwn(), redirect: redirectUri(), ret: isOwn() ? musicRet : null });
    musicRet = null;
  }
}

function onNavClick(name) {
  if (!S) return;
  savePanel(name);
  showPanel(name);
  window.scrollTo({ top: 0 });
}

function renderSummary(ch) {
  renderStats(ch);
  const g = $('summary');
  g.replaceChildren();
  // Плитка ведёт в раздел; у разделов с включателем справа есть мини-переключатель
  const row = (label, value, panel, state, sw) => {
    const kids = [
      el('span', { class: 'sum-k', text: label }),
      el('span', { class: 'sum-v' + (state === true ? ' on' : state === false ? ' off' : ''), text: value }),
    ];
    if (sw) {
      const box = el('input', { type: 'checkbox', 'aria-label': label });
      box.checked = sw.on;
      const wrap = el('label', { class: 'switch mini', title: sw.on ? 'Выключить' : 'Включить' }, [box, el('span', { class: 'slider' })]);
      wrap.addEventListener('click', (e) => e.stopPropagation());
      box.addEventListener('change', async () => {
        box.disabled = true;
        await save(() => update(channelRef(), { [sw.path]: sw.value(box.checked) }), box.checked ? sw.okOn : sw.okOff);
        box.disabled = false;
      });
      kids.push(wrap);
    }
    const go = () => onNavClick(panel);
    g.append(el('div', { class: 'sum' + (sw ? ' has-sw' : ''), role: 'link', tabindex: '0', onclick: go, onkeydown: (e) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); go(); } } }, kids));
  };
  const act = activeNumber(ch);
  const acc = allAccounts(ch)[act - 1];
  row('Valorant', ch.name && ch.tag ? `${acc.name}#${acc.tag}${allAccounts(ch).length > 1 ? ` · №${act} из ${allAccounts(ch).length}` : ''}` : 'не указан', 'valorant', ch.name && ch.tag ? true : null);
  row('Команды', String(ch.commands.length), 'commands');
  row('Авто-сообщения', ch.timers.length ? `${ch.timers.length} · ${ch.timerOff ? 'выкл' : 'вкл'}` : 'нет', 'timers', ch.timers.length ? !ch.timerOff : null, ch.timers.length ? { on: !ch.timerOff, path: 'timerOff', value: (v) => !v, okOn: 'Авто-сообщения включены', okOff: 'Авто-сообщения выключены' } : null);
  const activeFilters = FILTER_KINDS.filter((k) => ch.filters[k].on).length;
  row('Фильтры чата', ch.filters.on ? `вкл · ${activeFilters} из ${FILTER_KINDS.length}` : 'выкл', 'filters', ch.filters.on, { on: !!ch.filters.on, path: 'filters/on', value: (v) => v, okOn: 'Фильтры включены', okOff: 'Фильтры выключены' });
  row('Мини-игры', ch.games ? `вкл${ch.roulette ? ' · рулетка' : ''}` : 'выкл', 'games', ch.games, { on: !!ch.games, path: 'games', value: (v) => v, okOn: 'Мини-игры включены', okOff: 'Мини-игры выключены' });
  row('Очки', ch.points.on ? 'вкл' : 'выкл', 'points', ch.points.on, { on: !!ch.points.on, path: 'points/on', value: (v) => v, okOn: 'Очки включены', okOff: 'Очки выключены' });
  row('Предсказания', S.predLink === undefined ? '…' : S.predLink ? 'подключены' : 'не подключены', 'pred', S.predLink === undefined ? null : S.predLink);
  row('Магазин', S.purchases.length ? `наград: ${ch.shop.length} · заказов: ${S.purchases.length}` : `наград: ${ch.shop.length}`, 'shop');
  if (clipsAvailable()) row('Моменты стрима', clipModeText(ch), 'clips', ch.clipMode && ch.clipMode !== 'off' ? true : null);
}

// ---------- Фильтры чата ----------

const FILTER_HELP = {
  links: 'Сообщения со ссылками. Сайты из списка разрешены. Одну ссылку конкретному зрителю можно разрешить в чате командой !permit @ник.',
  caps: 'Сообщения, где слишком много заглавных букв. Короткие сообщения (меньше указанного числа букв) не проверяются.',
  repeat: 'Одно и то же сообщение от одного зрителя несколько раз подряд (в течение минуты).',
  emotes: 'Сообщения, где эмоутов больше допустимого.',
  words: 'Сообщения, где встречается слово или фраза из списка (регистр и «ё» не важны, ищется внутри слова).',
};
const FILTER_TEXT_FIELDS = {
  links: ['allow', 'Разрешённые сайты (через запятую)', 'twitch.tv, youtube.com', 'input'],
  words: ['list', 'Запрещённые слова и фразы (через запятую)', 'слово1, слово2', 'textarea'],
};

function fid(kind, key) { return `flt-${kind}-${key}`; }

// Форма фильтров строится один раз: пять одинаковых блоков.
function showFilterTab(kind) {
  for (const k of FILTER_KINDS) {
    const b = $('fblock-' + k);
    if (b) b.hidden = k !== kind;
  }
  for (const t of document.querySelectorAll('#filterTabs [data-ftab]')) t.setAttribute('aria-selected', String(t.dataset.ftab === kind));
}

function buildFilterForm() {
  const box = $('filterBlocks');
  box.replaceChildren();
  const tabs = $('filterTabs');
  tabs.replaceChildren();
  for (const kind of FILTER_KINDS) {
    tabs.append(el('button', { class: 'ftab', type: 'button', role: 'tab', 'data-ftab': kind, id: 'ftab-' + kind, onclick: () => showFilterTab(kind) }, [
      el('span', { class: 'dot', id: 'fdot-' + kind, 'aria-hidden': 'true' }), el('span', { text: FILTER_NAMES[kind] }),
    ]));
  }
  for (const kind of FILTER_KINDS) {
    const rows = [];
    const toggleLabel = el('span', { class: 'switch-label', id: fid(kind, 'label') });
    const toggle = el('input', { type: 'checkbox', id: fid(kind, 'on') });
    toggle.addEventListener('change', () => { toggleLabel.textContent = toggle.checked ? 'Включён' : 'Выключен'; $('fdot-' + kind).classList.toggle('ok', toggle.checked); });
    rows.push(el('div', { class: 'row between' }, [
      el('h3', { text: FILTER_NAMES[kind] }),
      el('label', { class: 'switch' }, [toggle, el('span', { class: 'slider' }), toggleLabel]),
    ]));
    rows.push(el('details', { class: 'info' }, [el('summary', { title: 'Подробнее', 'aria-label': 'Подробнее', text: 'i' }), el('p', { class: 'muted', text: FILTER_HELP[kind] })]));

    const fields = [];
    const action = el('select', { id: fid(kind, 'action') }, [
      el('option', { value: 'delete', text: 'Удалить сообщение' }),
      el('option', { value: 'timeout', text: 'Удалить и дать таймаут' }),
    ]);
    fields.push(el('label', { class: 'field' }, [el('span', { text: 'Действие' }), action]));
    fields.push(el('label', { class: 'field' }, [
      el('span', { text: 'Таймаут, секунд' }),
      el('input', { id: fid(kind, 'sec'), type: 'text', inputmode: 'numeric', autocomplete: 'off' }),
    ]));
    for (const [k, spec] of Object.entries(FILTER_PARAMS[kind] || {})) {
      fields.push(el('label', { class: 'field' }, [
        el('span', { text: spec.label }),
        el('input', { id: fid(kind, k), type: 'text', inputmode: 'numeric', autocomplete: 'off', placeholder: String(spec.def) }),
      ]));
    }
    rows.push(el('div', { class: 'grid3' }, fields));

    const tf = FILTER_TEXT_FIELDS[kind];
    if (tf) {
      const [key, label, placeholder, tag] = tf;
      const input = tag === 'textarea'
        ? el('textarea', { id: fid(kind, key), rows: '3', maxlength: '1500', spellcheck: 'false', placeholder })
        : el('input', { id: fid(kind, key), type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder });
      rows.push(el('label', { class: 'field' }, [el('span', { text: label }), input]));
    }
    box.append(el('div', { class: 'editor fblock', id: 'fblock-' + kind }, rows));
  }
  showFilterTab(FILTER_KINDS[0]);
}

function renderFilters(ch) {
  const f = ch.filters;
  $('filtersToggle').checked = f.on;
  $('filtersLabel').textContent = f.on ? 'Включены' : 'Выключены';
  if (S.dirtyFilters) return;
  for (const kind of FILTER_KINDS) {
    const x = f[kind];
    $(fid(kind, 'on')).checked = x.on;
    $(fid(kind, 'label')).textContent = x.on ? 'Включён' : 'Выключен';
    $('fdot-' + kind).classList.toggle('ok', x.on);
    $(fid(kind, 'action')).value = x.action;
    $(fid(kind, 'sec')).value = String(x.sec);
    for (const k of Object.keys(FILTER_PARAMS[kind] || {})) $(fid(kind, k)).value = String(x[k]);
    if (kind === 'links') $(fid(kind, 'allow')).value = x.allow.split(',').filter(Boolean).join(', ');
    if (kind === 'words') $(fid(kind, 'list')).value = x.list.split(',').filter(Boolean).join(', ');
  }
}

function collectFilterForm() {
  const form = {};
  for (const kind of FILTER_KINDS) {
    form[kind] = { action: $(fid(kind, 'action')).value, sec: $(fid(kind, 'sec')).value };
    for (const k of Object.keys(FILTER_PARAMS[kind] || {})) form[kind][k] = $(fid(kind, k)).value;
    if (kind === 'links') form[kind].allow = $(fid(kind, 'allow')).value;
    if (kind === 'words') form[kind].list = $(fid(kind, 'list')).value;
  }
  return form;
}

async function onFiltersToggle() {
  const box = $('filtersToggle');
  box.disabled = true;
  await save(() => update(channelRef(), { 'filters/on': box.checked }), box.checked ? 'Фильтры включены' : 'Фильтры выключены');
  box.disabled = false;
}

async function onFiltersSubmit(ev) {
  ev.preventDefault();
  const r = validateFilterSettings(collectFilterForm());
  if (!r.ok) { setError('filtersError', r.error); return; }
  setError('filtersError', '');
  const changes = {};
  for (const [k, v] of Object.entries(r.value)) changes[`filters/${k}`] = v;
  for (const kind of FILTER_KINDS) changes[`filters/${kind}/on`] = $(fid(kind, 'on')).checked;
  $('filtersSave').disabled = true;
  const ok = await save(() => update(channelRef(), changes), 'Фильтры сохранены');
  $('filtersSave').disabled = false;
  if (ok) S.dirtyFilters = false;
}

// ---------- Очки ----------

function renderPoints(ch) {
  $('pointsToggle').checked = ch.points.on;
  $('pointsLabel').textContent = ch.points.on ? 'Включены' : 'Выключены';
  if (!S.dirtyPoints) {
    $('ptsPerChat').value = String(ch.points.perChat);
    $('ptsEveryMin').value = String(ch.points.everyMin);
    $('ptsDaily').value = String(ch.points.daily);
    $('ptsMaxBet').value = String(ch.points.maxBet);
  }
}

function renderLeaders() {
  if (!S) return;
  const list = $('topList');
  list.replaceChildren();
  if (S.pointsData === undefined) { $('topEmpty').textContent = 'Загрузка…'; $('topEmpty').hidden = false; $('pointsTotal').textContent = ''; $('ovTop').replaceChildren(); $('ovTopEmpty').textContent = 'Загрузка…'; $('ovTopEmpty').hidden = false; $('ovTopMore').hidden = true; return; }
  const { total, top } = topOf(S.pointsData, 10);
  for (const r of top) {
    list.append(el('li', { class: 'item' }, [
      el('div', { class: 'item-main' }, [el('div', { class: 'item-name', text: r.nick })]),
      el('div', { class: 'item-actions' }, [el('span', { class: 'pill ok', text: '🪙 ' + r.b })]),
    ]));
  }
  $('pointsTotal').textContent = total ? `(зрителей с очками: ${total})` : '';
  $('topEmpty').textContent = 'Пока ни у кого нет очков.';
  $('topEmpty').hidden = total > 0;
  renderOverviewTop(top.slice(0, 5), total);
}

function renderOverviewTop(rows, total) {
  const ol = $('ovTop');
  ol.replaceChildren();
  const max = Math.max(1, ...rows.map((r) => Number(r.b) || 0));
  rows.forEach((r, i) => {
    const pct = Math.max(4, Math.round(((Number(r.b) || 0) / max) * 100));
    const bar = el('span', { class: 'topbar-fill' });
    bar.style.width = pct + '%';
    ol.append(el('li', { class: 'toprow' }, [
      el('span', { class: `rankno r${i + 1}`, text: `#${i + 1}` }),
      el('span', { class: 'avatar', text: String(r.nick || '?').trim().charAt(0).toUpperCase() || '?', 'aria-hidden': 'true' }),
      el('span', { class: 'topmain' }, [
        el('span', { class: 'topname', text: r.nick }),
        el('span', { class: 'topgauge' }, [bar]),
      ]),
      el('span', { class: 'topval', text: `${r.b} очк.` }),
    ]));
  });
  $('ovTopEmpty').textContent = 'Пока ни у кого нет очков.';
  $('ovTopEmpty').hidden = total > 0;
  $('ovTopMore').hidden = total === 0;
}

async function onPointsToggle() {
  const box = $('pointsToggle');
  box.disabled = true;
  await save(() => update(channelRef(), { 'points/on': box.checked }), box.checked ? 'Очки включены' : 'Очки выключены');
  box.disabled = false;
}

async function onPointsSubmit(ev) {
  ev.preventDefault();
  const r = validatePointsSettings({
    perChat: $('ptsPerChat').value, everyMin: $('ptsEveryMin').value,
    daily: $('ptsDaily').value, maxBet: $('ptsMaxBet').value,
  });
  if (!r.ok) { setError('pointsError', r.error); return; }
  setError('pointsError', '');
  $('pointsSave').disabled = true;
  const changes = {};
  for (const [k, v] of Object.entries(r.value)) changes[`points/${k}`] = v;
  const ok = await save(() => update(channelRef(), changes), 'Настройки очков сохранены');
  $('pointsSave').disabled = false;
  if (ok) S.dirtyPoints = false;
}

async function onPointsReset() {
  if (!confirm('Обнулить очки всех зрителей этого канала?\n\nЭто нельзя отменить. Обнуление выполнит бот, он должен быть включён.')) return;
  await save(() => update(channelRef(), { pointsReset: serverTimestamp() }), 'Запрос на обнуление отправлен боту', PERM_HINT);
}

async function onRouletteChange() {
  const box = $('rouletteToggle');
  box.disabled = true;
  await save(() => update(channelRef(), { roulette: box.checked }), box.checked ? 'Рулетка включена' : 'Рулетка выключена');
  box.disabled = false;
}

// ---------- Магазин ----------

function renderShop(ch) {
  const list = $('shopList');
  list.replaceChildren();
  ch.shop.forEach((it, index) => {
    list.append(el('li', { class: 'item' + (S.editingShop?.index === index ? ' editing' : '') }, [
      el('div', { class: 'item-main' }, [
        el('div', { class: 'item-name', text: it.name }),
        el('div', { class: 'item-text', text: `🪙 ${it.cost}` }),
      ]),
      el('div', { class: 'item-actions' }, [
        el('button', { class: 'btn small', type: 'button', text: 'Изменить', onclick: () => editShopItem(index, it) }),
        el('button', { class: 'btn small danger', type: 'button', text: 'Удалить', onclick: () => deleteShopItem(index, it) }),
      ]),
    ]));
  });
  $('shopEmpty').hidden = ch.shop.length > 0;
  if (S.editingShop) {
    const cur = ch.shop[S.editingShop.index];
    if (!cur || cur.name !== S.editingShop.old.name || cur.cost !== S.editingShop.old.cost) resetShopForm();
  }
}

function resetShopForm() {
  if (!S) return;
  S.editingShop = null;
  $('shopName').value = '';
  $('shopCost').value = '';
  $('shopFormTitle').textContent = 'Новая награда';
  $('shopSave').textContent = 'Добавить награду';
  $('shopCancel').hidden = true;
  setError('shopError', '');
}

function editShopItem(index, old) {
  S.editingShop = { index, old };
  $('shopName').value = old.name;
  $('shopCost').value = String(old.cost);
  $('shopFormTitle').textContent = 'Изменить награду';
  $('shopSave').textContent = 'Сохранить изменения';
  $('shopCancel').hidden = false;
  setError('shopError', '');
  renderShop(S.channel);
  $('shopForm').scrollIntoView({ behavior: 'smooth', block: 'center' });
  $('shopName').focus();
}

async function shopTransaction(mutator) {
  const res = await runTransaction(ref(db, `channels/${S.active}/shop`), mutator);
  return res.committed;
}

async function onShopSubmit(ev) {
  ev.preventDefault();
  const r = validateShopItem($('shopName').value, $('shopCost').value);
  if (!r.ok) { setError('shopError', r.error); return; }
  const editing = S.editingShop;
  if (!editing && S.channel.shop.length >= SHOP_MAX) { setError('shopError', `Достигнут максимум: ${SHOP_MAX} наград. Удалите ненужную.`); return; }
  setError('shopError', '');
  $('shopSave').disabled = true;
  let committed = false;
  const ok = await save(async () => {
    committed = await shopTransaction(editing ? shopEdit(editing.index, editing.old, r.value) : shopAdd(r.value));
  });
  $('shopSave').disabled = false;
  if (!ok) return;
  if (committed) { toast(editing ? 'Награда изменена' : 'Награда добавлена', 'ok'); resetShopForm(); }
  else toast('Список изменился или достигнут лимит. Проверьте список и повторите.', 'err');
}

async function deleteShopItem(index, old) {
  if (!confirm(`Удалить награду «${old.name}»?`)) return;
  let committed = false;
  const ok = await save(async () => { committed = await shopTransaction(shopRemove(index, old)); });
  if (!ok) return;
  if (committed) { toast('Награда удалена', 'ok'); if (S.editingShop) resetShopForm(); }
  else toast('Список изменился. Проверьте его и повторите.', 'err');
}

// ---------- Заказы ----------

function renderOrders() {
  if (!S) return;
  const list = $('orderList');
  list.replaceChildren();
  const now = Date.now();
  for (const o of S.purchases) {
    list.append(el('li', { class: 'item' }, [
      el('div', { class: 'item-main' }, [
        el('div', { class: 'item-name', text: `${o.user}: ${o.item}` }),
        el('div', { class: 'item-text', text: `🪙 ${o.cost}${o.at ? ', ' + formatAgo(now - o.at) : ''}` }),
      ]),
      el('div', { class: 'item-actions' }, [
        el('button', { class: 'btn small', type: 'button', text: 'Выполнено', onclick: () => completeOrder(o.id) }),
      ]),
    ]));
  }
  $('orderEmpty').hidden = S.purchases.length > 0;
  const badge = $('shopBadge');
  badge.hidden = S.purchases.length === 0;
  badge.textContent = String(S.purchases.length);
  if (S.channel) renderSummary(S.channel);
}

async function completeOrder(id) {
  await save(() => set(ref(db, `purchases/${S.active}/${id}`), null), 'Заказ выполнен');
}

// ---------- Свои команды: права, кулдаун, алиасы ----------

function aliasesOfCommand(ch, name) {
  return Object.keys(ch.aliases).filter((a) => ch.aliases[a] === name).sort();
}

function cmdOptionsOf(ch, name) {
  return ch.cmdOpts[name] || { perm: 'all', cd: CMD_CD.def };
}

function renderCommands(ch) {
  const list = $('cmdList');
  list.replaceChildren();
  for (const [name, text] of ch.commands) {
    const o = cmdOptionsOf(ch, name);
    const aliases = aliasesOfCommand(ch, name);
    const meta = `Кто может: ${PERM_SHORT[o.perm]} · кулдаун ${o.cd} с${aliases.length ? ` · алиасы: ${aliases.join(', ')}` : ''}`;
    const li = el('li', { class: 'item' + (S.editingCmd === name ? ' editing' : '') }, [
      el('div', { class: 'item-main' }, [
        el('div', { class: 'item-name', text: name }),
        el('div', { class: 'item-text', text: text }),
        el('div', { class: 'chan-meta', text: meta }),
      ]),
      el('div', { class: 'item-actions' }, [
        testButton(text),
        el('button', { class: 'btn small', type: 'button', text: 'Изменить', onclick: () => editCommand(name, text) }),
        el('button', { class: 'btn small danger', type: 'button', text: 'Удалить', onclick: () => deleteCommand(name) }),
      ]),
    ]);
    list.append(li);
  }
  $('cmdEmpty').hidden = ch.commands.length > 0;
  // если правимую команду удалили в чате: выходим из режима правки
  if (S.editingCmd && !ch.commands.some(([n]) => n === S.editingCmd)) resetCommandForm();
}

function renderTimers(ch) {
  $('timerToggle').checked = !ch.timerOff;
  $('timerLabel').textContent = ch.timerOff ? 'Выключены' : 'Включены';

  if (!S.dirtyInterval) $('tInterval').value = ch.timerInterval == null ? '' : String(ch.timerInterval);
  $('intervalNote').textContent = ch.timerInterval == null
    ? 'Сейчас используется интервал по умолчанию, заданный в боте. Чтобы задать свой, введите число минут от 1 до 1440.'
    : `Бот пишет одно сообщение раз в ${ch.timerInterval} мин. (если в чате есть активность). Пустое поле = интервал по умолчанию.`;

  const list = $('timerList');
  list.replaceChildren();
  ch.timers.forEach((text, index) => {
    list.append(el('li', { class: 'item' + (S.editingTimer?.index === index ? ' editing' : '') }, [
      el('div', { class: 'item-main' }, [el('div', { class: 'item-text', text })]),
      el('div', { class: 'item-actions' }, [
        testButton(text),
        el('button', { class: 'btn small', type: 'button', text: 'Изменить', onclick: () => editTimer(index, text) }),
        el('button', { class: 'btn small danger', type: 'button', text: 'Удалить', onclick: () => deleteTimer(index, text) }),
      ]),
    ]));
  });
  $('timerEmpty').hidden = ch.timers.length > 0;

  const botLimit = config.botTimersLimit;
  const warn = $('timerWarn');
  if (botLimit && ch.timers.length > botLimit) {
    warn.textContent = `Бот по умолчанию принимает до ${botLimit} авто-сообщений (лимит задаёт владелец бота), остальные могут не отправляться.`;
    warn.hidden = false;
  } else {
    warn.hidden = true;
  }

  if (S.editingTimer && ch.timers[S.editingTimer.index] !== S.editingTimer.old) resetTimerForm();
}

// ---------- Действия: бот и Valorant ----------

async function onEnabledChange() {
  const box = $('enabledToggle');
  box.disabled = true;
  await save(() => update(channelRef(), { enabled: box.checked }), box.checked ? 'Бот включён' : 'Бот выключен');
  box.disabled = false;
}

async function onValorantSubmit(ev) {
  ev.preventDefault();
  const n = validateValorantName($('vName').value);
  const t = validateTag($('vTag').value);
  const r = validateRegion($('vRegion').value);
  const bad = [n, t, r].find((x) => !x.ok);
  if (bad) { setError('vError', bad.error); return; }
  setError('vError', '');
  $('vSave').disabled = true;
  const ok = await save(() => update(channelRef(), { name: n.value, tag: t.value, region: r.value }), 'Аккаунт Valorant сохранён');
  $('vSave').disabled = false;
  if (ok) {
    S.dirtyValorant = false;
    $('vName').value = n.value;
    $('vTag').value = t.value;
  }
}

// ---------- Аккаунты Valorant ----------

function allAccounts(ch) { return [{ name: ch.name, tag: ch.tag, region: ch.region }, ...ch.accounts]; }
function activeNumber(ch) { return ch.activeAccount <= allAccounts(ch).length ? ch.activeAccount : 1; }

function renderAccounts(ch) {
  const all = allAccounts(ch);
  const act = activeNumber(ch);
  const list = $('accList');
  list.replaceChildren();
  const noMain = !(ch.name && ch.tag);
  if (noMain) {
    list.append(el('li', { class: 'item' }, [el('div', { class: 'item-main' }, [
      el('div', { class: 'item-name', text: 'Аккаунт Valorant не указан. Он необязателен: укажите его выше, если хотите, чтобы работали !rank, !peak, !lastgame и !today.' }),
    ])]));
  }
  (noMain ? [] : all).forEach((a, i) => {
    const n = i + 1;
    const actions = [];
    if (act !== n) {
      actions.push(el('button', { class: 'btn small', type: 'button', text: 'Сделать активным', onclick: () => setActiveAccount(n) }));
    }
    if (n > 1) actions.push(el('button', { class: 'btn small danger', type: 'button', text: 'Удалить', onclick: () => deleteAccount(n) }));
    list.append(el('li', { class: 'item' }, [
      el('div', { class: 'item-main' }, [
        el('div', { class: 'item-name' }, [
          document.createTextNode(`${n}) ${a.name}#${a.tag} (${a.region})`),
          n === 1 ? el('span', { class: 'pill', text: 'основной' }) : null,
          act === n ? el('span', { class: 'pill ok', text: 'активный' }) : null,
        ]),
      ]),
      el('div', { class: 'item-actions' }, actions),
    ]));
  });
  const full = all.length >= MAX_ACCOUNTS;
  $('accFull').hidden = !full;
  for (const id of ['aName', 'aTag', 'aRegion', 'accAdd']) $(id).disabled = full || noMain;
}

async function setActiveAccount(n) {
  await save(() => update(channelRef(), { activeAccount: n === 1 ? null : n }), `Активный аккаунт: №${n}`);
}

async function onAccountAdd(ev) {
  ev.preventDefault();
  const ch = S.channel;
  if (!(ch.name && ch.tag)) { setError('accError', 'Сначала укажите основной аккаунт Valorant выше.'); return; }
  const n = validateValorantName($('aName').value);
  const t = validateTag($('aTag').value);
  const r = validateRegion($('aRegion').value);
  const bad = [n, t, r].find((x) => !x.ok);
  if (bad) { setError('accError', bad.error); return; }
  const all = allAccounts(ch);
  if (all.length >= MAX_ACCOUNTS) { setError('accError', `Максимум аккаунтов: ${MAX_ACCOUNTS}.`); return; }
  if (all.some((a) => a.name.toLowerCase() === n.value.toLowerCase() && a.tag.toLowerCase() === t.value.toLowerCase())) {
    setError('accError', 'Этот аккаунт уже добавлен.');
    return;
  }
  setError('accError', '');
  $('accAdd').disabled = true;
  const ok = await save(() => update(channelRef(), {
    accounts: listToAccounts([...ch.accounts, { name: n.value, tag: t.value, region: r.value }]),
  }), `Аккаунт №${all.length + 1} добавлен`);
  $('accAdd').disabled = false;
  if (ok) { $('aName').value = ''; $('aTag').value = ''; }
}

async function deleteAccount(n) {
  const ch = S.channel;
  const all = allAccounts(ch);
  const target = all[n - 1];
  if (!target || !confirm(`Удалить аккаунт ${target.name}#${target.tag}?`)) return;
  const extras = ch.accounts.filter((_, i) => i !== n - 2);
  let act = activeNumber(ch);
  if (act === n) act = 1; else if (act > n) act -= 1;
  await save(() => update(channelRef(), {
    accounts: listToAccounts(extras),
    activeAccount: act === 1 ? null : act,
  }), 'Аккаунт удалён');
}

async function onAutoPredChange() {
  const box = $('autoPredToggle');
  box.disabled = true;
  await save(() => update(channelRef(), { autoPred: box.checked }), box.checked ? 'Автопредсказания включены' : 'Автопредсказания выключены');
  box.disabled = false;
}

async function onGamesChange() {
  const box = $('gamesToggle');
  box.disabled = true;
  await save(() => update(channelRef(), { games: box.checked }), box.checked ? 'Мини-игры включены' : 'Мини-игры выключены');
  box.disabled = false;
}

// ---------- Модераторы кабинета ----------

function renderMods() {
  const card = $('modsCard');
  const own = isOwn();
  card.hidden = !own || S?.mods === null;
  if (card.hidden) return;
  const list = $('modList');
  list.replaceChildren();
  for (const login of S.mods) {
    list.append(el('li', { class: 'item' }, [
      el('div', { class: 'item-main' }, [el('div', { class: 'item-name', text: login })]),
      el('div', { class: 'item-actions' }, [
        el('button', { class: 'btn small danger', type: 'button', text: 'Убрать', onclick: () => removeMod(login) }),
      ]),
    ]));
  }
  $('modEmpty').hidden = S.mods.length > 0;
}

const MODS_MAX = 20;

async function onModAdd(ev) {
  ev.preventDefault();
  if (!isOwn()) return;
  const r = validateModLogin($('modName').value);
  if (!r.ok) { setError('modError', r.error); return; }
  if (r.value === S.nick) { setError('modError', 'Это ваш собственный ник: вы и так владелец.'); return; }
  if (S.mods.includes(r.value)) { setError('modError', 'Этот человек уже добавлен.'); return; }
  if (S.mods.length >= MODS_MAX) { setError('modError', `Максимум модераторов: ${MODS_MAX}.`); return; }
  setError('modError', '');
  $('modAdd').disabled = true;
  const ok = await save(() => update(ref(db), {
    [`channelMods/${S.nick}/${r.value}`]: true,
    [`modAccess/${r.value}/${S.nick}`]: true,
  }), `${r.value} добавлен(а) как модератор кабинета`, PERM_HINT);
  $('modAdd').disabled = false;
  if (ok) $('modName').value = '';
}

async function removeMod(login) {
  if (!isOwn() || !confirm(`Убрать ${login} из модераторов кабинета?`)) return;
  await save(() => update(ref(db), {
    [`channelMods/${S.nick}/${login}`]: null,
    [`modAccess/${login}/${S.nick}`]: null,
  }), `${login} больше не модератор кабинета`, PERM_HINT);
}

// ---------- Предпросмотр и тест ----------

function renderChat(boxId, lines) {
  const box = $(boxId);
  box.replaceChildren();
  box.hidden = lines.length === 0;
  for (const [kind, who, text] of lines) {
    box.append(el('div', { class: 'chat-line ' + kind }, [el('span', { class: 'who', text: who + ':' }), document.createTextNode(text)]));
  }
}

function renderPreviews() {
  const text = $('cmdText').value.trim();
  const name = $('cmdName').value.trim().toLowerCase();
  renderChat('cmdPreview', text
    ? [['viewer', 'Зритель', name ? (name.startsWith('!') ? name : '!' + name) : '!команда'], ['bot', 'Бот', renderPreview(text)]]
    : []);
  const t = $('timerText').value.trim();
  renderChat('timerPreview', t ? [['bot', 'Бот', renderPreview(t, 'Зритель', false)]] : []);
}

const TEST_WAIT_MS = 12 * 1000;
const TEST_MESSAGES = {
  forbidden: 'Нет прав писать в чат этого канала.',
  blocked: 'Бот недоступен для этого канала.',
  nochannel: 'Бот сейчас не подключён к чату этого канала.',
  badtext: 'Бот не принял текст: он пустой, слишком длинный или начинается с «/» или «.».',
  cooldown: 'Слишком часто. Подождите несколько секунд.',
  expired: 'Запрос устарел. Попробуйте ещё раз.',
  notlinked: 'Twitch не привязан к этому входу. Выйдите и привяжите Twitch заново.',
  error: 'Боту не удалось отправить сообщение. Попробуйте позже.',
};

function testButton(getText) {
  const btn = el('button', { class: 'btn small test-btn', type: 'button', text: 'Тест' });
  btn.disabled = !!S?.testing;
  btn.addEventListener('click', () => sendTest(typeof getText === 'function' ? getText() : getText));
  return btn;
}

function setTestBusy(busy) {
  for (const b of document.querySelectorAll('.test-btn')) b.disabled = busy;
}

// Просит бота отправить текст в чат канала (testRequests -> testResults). Бот сам подставит {user} = ваш ник.
async function sendTest(raw) {
  if (!S || !S.channel || S.testing) return;
  const t = validateMessageText(raw);
  if (!t.ok) { toast(t.error, 'err'); return; }
  const sid = S.id;
  const uid = S.uid;
  const chan = S.active;
  const id = makeState(crypto.getRandomValues(new Uint8Array(12)));
  S.testing = true;
  setTestBusy(true);
  let finished = false;
  let unsub = null;
  let timer = null;
  const done = (msg, kind) => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    try { unsub?.(); } catch { /* */ }
    if (S && S.id === sid) S.testing = false;
    setTestBusy(false);
    toast(msg, kind);
  };
  unsub = onValue(
    ref(db, `testResults/${uid}`),
    (snap) => {
      const v = snap.val();
      if (!v || v.id !== id) return;                // ответ на прошлый запрос
      if (v.code === 'ok') done('Сообщение отправлено в чат', 'ok');
      else done(TEST_MESSAGES[v.code] || TEST_MESSAGES.error, 'err');
    },
    (err) => {
      console.error(err);
      done(friendlyError(err, 'Нет доступа к ответу бота. Проверьте, что бот обновлён до последней версии (файл database.rules.json).'), 'err');
    },
  );
  timer = setTimeout(() => done('Бот не ответил. Возможно, он сейчас выключен.', 'err'), TEST_WAIT_MS);
  try {
    await set(ref(db, `testRequests/${uid}`), { id, text: t.value, channel: chan, createdAt: serverTimestamp() });
  } catch (e) {
    console.error(e);
    done(friendlyError(e, 'Сервер отклонил запрос. Проверьте, что бот обновлён до последней версии (файл database.rules.json).'), 'err');
  }
}

// ---------- Действия: команды ----------

function resetCommandForm() {
  S.editingCmd = null;
  $('cmdName').value = '';
  $('cmdText').value = '';
  $('cmdPerm').value = 'all';
  $('cmdCd').value = '';
  $('cmdAliases').value = '';
  $('cmdFormTitle').textContent = 'Новая команда';
  $('cmdSave').textContent = 'Добавить команду';
  $('cmdCancel').hidden = true;
  setError('cmdError', '');
  updateCounter('cmdText', 'cmdCount');
  renderPreviews();
}

function editCommand(name, text) {
  const ch = S.channel;
  const o = cmdOptionsOf(ch, name);
  S.editingCmd = name;
  $('cmdName').value = name;
  $('cmdText').value = text;
  $('cmdPerm').value = o.perm;
  $('cmdCd').value = o.cd === CMD_CD.def ? '' : String(o.cd);
  $('cmdAliases').value = aliasesOfCommand(ch, name).join(', ');
  $('cmdFormTitle').textContent = 'Изменить команду';
  $('cmdSave').textContent = 'Сохранить изменения';
  $('cmdCancel').hidden = false;
  setError('cmdError', '');
  updateCounter('cmdText', 'cmdCount');
  renderPreviews();
  renderCommands(ch);
  $('cmdForm').scrollIntoView({ behavior: 'smooth', block: 'center' });
  $('cmdText').focus();
}

async function onCommandSubmit(ev) {
  ev.preventDefault();
  const ch = S.channel;
  const n = validateCommandName($('cmdName').value);
  if (!n.ok) { setError('cmdError', n.error); return; }
  const t = validateMessageText($('cmdText').value);
  if (!t.ok) { setError('cmdError', t.error); return; }
  const o = validateCmdOptions($('cmdPerm').value, $('cmdCd').value);
  if (!o.ok) { setError('cmdError', o.error); return; }
  const a = parseAliasList($('cmdAliases').value, n.value);
  if (!a.ok) { setError('cmdError', a.error); return; }

  const old = S.editingCmd;
  const exists = ch.commands.some(([name]) => name === n.value);
  if (exists && n.value !== old) {
    setError('cmdError', `Команда ${n.value} уже есть. Нажмите «Изменить» рядом с ней.`);
    return;
  }
  if (Object.prototype.hasOwnProperty.call(ch.aliases, n.value)) {
    setError('cmdError', `${n.value} уже используется как алиас другой команды. Уберите алиас там или выберите другое название.`);
    return;
  }

  // алиасы: не должны совпадать с командами и с чужими алиасами
  const owner = old || n.value;
  const owned = aliasesOfCommand(ch, owner);
  for (const al of a.value) {
    if (ch.commands.some(([name]) => name === al)) { setError('cmdError', `Алиас ${al} совпадает с названием существующей команды.`); return; }
    if (Object.prototype.hasOwnProperty.call(ch.aliases, al) && ch.aliases[al] !== owner) {
      setError('cmdError', `Алиас ${al} уже принадлежит команде ${ch.aliases[al]}.`);
      return;
    }
  }
  const total = Object.keys(ch.aliases).length - owned.length + a.value.length;
  if (total > ALIASES_MAX) { setError('cmdError', `Достигнут максимум алиасов на канале: ${ALIASES_MAX}.`); return; }
  setError('cmdError', '');

  const changes = { [`commands/${n.value}`]: t.value };
  if (old && old !== n.value) {                      // переименование: убираем старое название и его настройки
    changes[`commands/${old}`] = null;
    changes[`cmdOpts/${old}`] = null;
  }
  const isDefault = o.value.perm === 'all' && o.value.cd === CMD_CD.def;
  changes[`cmdOpts/${n.value}`] = isDefault ? null : { perm: o.value.perm, cd: o.value.cd };
  for (const x of owned) if (!a.value.includes(x)) changes[`aliases/${x}`] = null;
  for (const x of a.value) changes[`aliases/${x}`] = n.value;

  $('cmdSave').disabled = true;
  const ok = await save(() => update(channelRef(), changes), old ? 'Команда изменена' : 'Команда добавлена');
  $('cmdSave').disabled = false;
  if (ok) resetCommandForm();
}

async function deleteCommand(name) {
  if (!confirm(`Удалить команду ${name}?`)) return;
  const changes = { [`commands/${name}`]: null, [`cmdOpts/${name}`]: null };
  for (const x of aliasesOfCommand(S.channel, name)) changes[`aliases/${x}`] = null;
  const ok = await save(() => update(channelRef(), changes), 'Команда удалена');
  if (ok && S.editingCmd === name) resetCommandForm();
}

// ---------- Действия: авто-сообщения ----------

function resetTimerForm() {
  S.editingTimer = null;
  $('timerText').value = '';
  $('timerFormTitle').textContent = 'Новое авто-сообщение';
  $('timerSave').textContent = 'Добавить сообщение';
  $('timerCancel').hidden = true;
  setError('timerError', '');
  updateCounter('timerText', 'timerCount');
  renderPreviews();
}

function editTimer(index, old) {
  S.editingTimer = { index, old };
  $('timerText').value = old;
  $('timerFormTitle').textContent = 'Изменить авто-сообщение';
  $('timerSave').textContent = 'Сохранить изменения';
  $('timerCancel').hidden = false;
  setError('timerError', '');
  updateCounter('timerText', 'timerCount');
  renderPreviews();
  renderTimers(S.channel);
  $('timerForm').scrollIntoView({ behavior: 'smooth', block: 'center' });
  $('timerText').focus();
}

async function timersTransaction(mutator) {
  const res = await runTransaction(ref(db, `channels/${S.active}/timers`), mutator);
  return res.committed;
}

async function onTimerSubmit(ev) {
  ev.preventDefault();
  const t = validateMessageText($('timerText').value);
  if (!t.ok) { setError('timerError', t.error); return; }
  const editing = S.editingTimer;
  if (!editing && S.channel.timers.length >= LIMITS.timersMax) {
    setError('timerError', `Достигнут максимум: ${LIMITS.timersMax} авто-сообщений. Удалите ненужное.`);
    return;
  }
  setError('timerError', '');
  $('timerSave').disabled = true;
  let committed = false;
  const ok = await save(async () => {
    committed = await timersTransaction(
      editing ? timersEdit(editing.index, editing.old, t.value) : timersAdd(t.value),
    );
  });
  $('timerSave').disabled = false;
  if (!ok) return;
  if (committed) {
    toast(editing ? 'Сообщение изменено' : 'Сообщение добавлено', 'ok');
    resetTimerForm();
  } else {
    toast('Список изменился (возможно, правка из чата) или достигнут лимит. Проверьте список и повторите.', 'err');
  }
}

async function deleteTimer(index, old) {
  if (!confirm('Удалить это авто-сообщение?')) return;
  let committed = false;
  const ok = await save(async () => { committed = await timersTransaction(timersRemove(index, old)); });
  if (!ok) return;
  if (committed) {
    toast('Сообщение удалено', 'ok');
    if (S.editingTimer) resetTimerForm();
  } else {
    toast('Список изменился. Проверьте его и повторите.', 'err');
  }
}

async function onTimerToggle() {
  const box = $('timerToggle');
  box.disabled = true;
  await save(() => update(channelRef(), { timerOff: !box.checked }), box.checked ? 'Авто-сообщения включены' : 'Авто-сообщения выключены');
  box.disabled = false;
}

async function onIntervalSubmit(ev) {
  ev.preventDefault();
  const raw = $('tInterval').value.trim();
  let value;
  if (raw === '') {
    value = null; // сброс до значения по умолчанию в боте
  } else {
    const r = validateInterval(raw);
    if (!r.ok) { setError('intervalError', r.error); return; }
    value = r.value;
  }
  setError('intervalError', '');
  $('tIntervalSave').disabled = true;
  const ok = await save(
    () => update(channelRef(), { timerInterval: value }),
    value === null ? 'Интервал сброшен до значения по умолчанию' : 'Интервал сохранён',
  );
  $('tIntervalSave').disabled = false;
  if (ok) S.dirtyInterval = false;
}

// ---------- Выход ----------

async function logout() {
  teardown();
  S = null;
  document.title = BASE_TITLE;
  logoutSession();
  $('userNick').textContent = '';
  await startSession();
}

// ---------- Подсказки ----------

function updateCounter(textId, counterId) {
  const len = $(textId).value.trim().length;
  const c = $(counterId);
  c.textContent = `${len}/${LIMITS.textMax}`;
  c.classList.toggle('over', len > LIMITS.textMax);
}

function fillBotName() {
  if (!PUB.botName) return;
  const name = String(PUB.botName).replace(/[^A-Za-z0-9_]/g, '');
  if (!name) return;
  for (const span of document.querySelectorAll('.botname')) {
    span.append(' (', el('a', { href: `https://www.twitch.tv/${name}`, target: '_blank', rel: 'noopener', text: name }), ')');
  }
}

// ---------- Запуск ----------

function bindUi() {
  initExtras();
  $('ovTopMore').addEventListener('click', () => onNavClick('points'));
  $('navMore').addEventListener('click', () => {
    const open = $('sideNav').classList.toggle('more-open');
    document.body.classList.toggle('nav-more', open);
    $('navMore').setAttribute('aria-expanded', String(open));
  });
  document.addEventListener('click', (e) => {
    if (!$('sideNav').classList.contains('more-open') || e.target.closest('#sideNav')) return;
    $('sideNav').classList.remove('more-open');
    document.body.classList.remove('nav-more');
    $('navMore').setAttribute('aria-expanded', 'false');
  });
  $('statMode24').addEventListener('click', () => onStatMode('24h'));
  $('statMode14').addEventListener('click', () => onStatMode('14d'));
  buildFilterForm();

  $('loginBtn').addEventListener('click', startLogin);
  $('linkRetry').addEventListener('click', startLogin);
  $('errorRetry').addEventListener('click', () => location.reload());
  $('errorCopy').addEventListener('click', copyErrorDump);
  $('logoutBtn').addEventListener('click', logout);

  $('tabCabinet').addEventListener('click', () => setTab('cabinet'));
  $('tabAdmin').addEventListener('click', () => setTab('admin'));

  $('joinForm').addEventListener('submit', onJoinSubmit);
  $('modHintClose').addEventListener('click', () => { if (S) S.showModHint = false; renderModHint(); });

  $('enabledToggle').addEventListener('change', onEnabledChange);
  $('valorantForm').addEventListener('submit', onValorantSubmit);
  for (const id of ['vName', 'vTag', 'vRegion']) {
    $(id).addEventListener('input', () => { if (S) S.dirtyValorant = true; });
    $(id).addEventListener('change', () => { if (S) S.dirtyValorant = true; });
  }

  $('cmdForm').addEventListener('submit', onCommandSubmit);
  $('cmdCancel').addEventListener('click', resetCommandForm);
  $('cmdText').addEventListener('input', () => { updateCounter('cmdText', 'cmdCount'); renderPreviews(); });
  $('cmdName').addEventListener('input', renderPreviews);
  $('cmdTest').addEventListener('click', () => sendTest($('cmdText').value));
  $('timerTest').addEventListener('click', () => sendTest($('timerText').value));
  $('accForm').addEventListener('submit', onAccountAdd);
  $('gamesToggle').addEventListener('change', onGamesChange);
  $('autoPredToggle').addEventListener('change', onAutoPredChange);
  initClips({ ctx: () => ({ nick: S?.active || null, isOwn: S ? isOwn() : false, isAdmin: !!S?.isAdmin }), onGate: () => { if (S && S.panel) showPanel(S.panel); }, toast, saveSetting: (patch, msg) => save(() => update(channelRef(), patch), msg) });
  initCabinetExtras({ ctx: () => ({ nick: S?.active || null, isOwn: S ? isOwn() : false }), toast });
  $('modForm').addEventListener('submit', onModAdd);
  $('chanSelect').addEventListener('change', () => switchChannel($('chanSelect').value));
  for (const b of document.querySelectorAll('.navbtn[data-nav]')) b.addEventListener('click', () => onNavClick(b.dataset.nav));
  $('pointsToggle').addEventListener('change', onPointsToggle);
  $('pointsForm').addEventListener('submit', onPointsSubmit);
  for (const id of ['ptsPerChat', 'ptsEveryMin', 'ptsDaily', 'ptsMaxBet']) $(id).addEventListener('input', () => { if (S) S.dirtyPoints = true; });
  $('pointsReset').addEventListener('click', onPointsReset);
  $('predConnect').addEventListener('click', startPredConnect);
  $('predDisconnect').addEventListener('click', onPredDisconnect);
  $('rouletteToggle').addEventListener('change', onRouletteChange);
  $('shopForm').addEventListener('submit', onShopSubmit);
  $('shopCancel').addEventListener('click', resetShopForm);

  // фильтры чата
  $('filtersToggle').addEventListener('change', onFiltersToggle);
  $('filtersForm').addEventListener('submit', onFiltersSubmit);
  for (const evName of ['input', 'change']) $('filterBlocks').addEventListener(evName, () => { if (S) S.dirtyFilters = true; });

  $('timerToggle').addEventListener('change', onTimerToggle);
  $('intervalForm').addEventListener('submit', onIntervalSubmit);
  $('tInterval').addEventListener('input', () => { if (S) S.dirtyInterval = true; });
  $('timerForm').addEventListener('submit', onTimerSubmit);
  $('timerCancel').addEventListener('click', resetTimerForm);
  $('timerText').addEventListener('input', () => { updateCounter('timerText', 'timerCount'); renderPreviews(); });

  // админ-панель
  $('chanSearch').addEventListener('input', () => {
    if (!S?.admin) return;
    S.admin.filter = $('chanSearch').value;
    renderAdminChannels();
  });
  $('admSort').addEventListener('change', () => { admSort = $('admSort').value; if (S?.admin) renderAdminChannels(); });
  for (const t of document.querySelectorAll('[data-atab]')) t.addEventListener('click', () => setAdmTab(t.dataset.atab));
  $('limitsForm').addEventListener('submit', onLimitsSubmit);
  for (const [id] of LIMIT_FIELDS) $(id).addEventListener('input', () => { if (S) S.dirtyLimits = true; });
  $('notifyBtn').addEventListener('click', onNotifyClick);

  updateCounter('cmdText', 'cmdCount');
  updateCounter('timerText', 'timerCount');
  fillBotName();
}

async function main() {
  window.__botReady = true;
  bindUi();
  showView('loading');

  const problem = configProblem();
  if (problem) { showFatal(problem, [`apiUrl: ${config.apiUrl || '(пусто)'}`]); return; }

  const ret = consumeTwitchReturn(); // сразу убирает токен из адресной строки
  const predRet = consumePredReturn(); // и код предсказаний (после возврата с Twitch)
  if (predRet) { try { localStorage.setItem(PANEL_KEY, 'pred'); } catch { /* */ } }
  musicRet = consumeMusicReturn();
  if (musicRet) { try { localStorage.setItem(PANEL_KEY, 'music'); } catch { /* */ } }

  initApi([config.apiUrl, ...(config.apiUrls || [])]);
  fillBotName();
  const gotPub = await loadPublicConfig();
  fillBotName();
  if (!PUB.twitchClientId) {
    if (gotPub) showFatal('E102');
    else {
      const errs = apiProbeErrors();
      showFatal('E101', apiBases().map((b) => `${b}: ${errs[b] || 'нет ответа'}`));
    }
    return;
  }

  // Сессия закончилась или отозвана сервером: возвращаем на экран входа
  onSessionChange((s) => { if (!s && S && S.uid) startSession(); });

  let loginMessage = ret.message;
  if (ret.token) {
    $('loadingText').textContent = 'Входим…';
    try { await loginWithTwitch(ret.token); } catch (e) { console.error(e); loginMessage = loginErrorText(e); }
  }
  await startSession();
  if (loginMessage) toast(loginMessage, 'err');
  if (musicRet && !S?.uid) { toast('Сессия не найдена. Войдите и подключите музыку ещё раз.', 'err'); musicRet = null; }
  if (predRet) {
    if (predRet.message) toast(predRet.message, 'err');
    else if (S?.uid) onPredConnectCode(predRet.code);
    else toast('Сессия не найдена. Войдите и подключите предсказания ещё раз.', 'err');
  }
}

main();
