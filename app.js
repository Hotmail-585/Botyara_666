// Кабинет Twitch-бота. Чистый JS-модуль, без сборки. Данные приходят с сервера бота (fb.js), Firebase не используется.
import {
  initApi, ref, onValue, get, set, update, push, runTransaction, serverTimestamp,
  loginWithTwitch, currentSession, logoutSession, onSessionChange, getPublicConfig, apiBases,
  importWizeBotStats,
} from './fb.js';

import { getLang, setLang, locale, t } from './i18n.js';
import { config } from './config.js';
import { initFx } from './fx.js?v=stars-only-always-20261210';
import { CHANGELOG } from './changelog.js';
import { initMusic, consumeMusicReturn } from './music-ui.js';
import { QUICK, answer as assistAnswer } from './assistant.js?v=settings-load-fix-20261209';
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
} from './validation.js?v=settings-load-fix-20261209';

const $ = (id) => document.getElementById(id);
function bindIfPresent(id, event, handler) {
  const node = $(id);
  if (node) node.addEventListener(event, handler);
}
const VIEWS = ['loading', 'error', 'login', 'linking', 'linkfail', 'nochannel', 'dashboard', 'admin'];
const STATE_KEY = 'twitch_oauth_state';
const PRED_STATE_KEY = 'twitch_pred_state';
const TAB_KEY = 'bot_tab';
const BASE_TITLE = document.title;
const PANEL_KEY = 'bot_panel';
const PANELS = ['overview', 'stats', 'valorant', 'commands', 'timers', 'filters', 'games', 'points', 'pred', 'shop', 'music', 'settings', 'mods'];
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
    mods: null,                // модераторы выбранного канала (channelMods/{канал}), для владельца канала и владельца бота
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
// Полные права на выбранный канал: владелец канала или владелец бота (админ).
function canManage() { return isOwn() || !!S?.isAdmin; }

// Если кабинет не загрузился за 15 секунд, показываем причину вместо бесконечного «Загрузка…».
let loadWatch = null;
function armLoadWatch() {
  clearTimeout(loadWatch);
  loadWatch = setTimeout(() => {
    if (currentView !== 'loading' || !S) return;
    const what = S.channel === undefined ? `настройки канала ${S.active || ''}` : 'данные кабинета';
    showFatal(`Не удалось загрузить ${what} за 15 секунд. Нажмите «Повторить». Если не помогает, откройте консоль (F12) и пришлите красные строки.`);
  }, 15000);
}

function showView(name) {
  currentView = name;
  if (name === 'loading') armLoadWatch(); else clearTimeout(loadWatch);
  for (const v of VIEWS) $('view-' + v).hidden = v !== name;
  const inCabinet = name === 'dashboard' || name === 'nochannel' || name === 'admin';
  $('userbox').hidden = !(inCabinet && S?.nick);
  $('unlinkBtn').hidden = true;
  $('tabs').hidden = !(inCabinet && S?.isAdmin && S?.nick);
  $('main').classList.toggle('wide', name === 'admin');
  $('main').classList.toggle('wide-cab', name === 'dashboard');
  document.body.classList.toggle('cab-wide', name === 'dashboard');
  renderTabs();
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

let toastTimer = null;
function toast(msg, kind = 'ok') {
  const t = $('toast');
  t.textContent = msg;
  t.className = 'toast ' + kind;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, kind === 'err' ? 6500 : 2500);
}

function showFatal(text) {
  $('errorText').textContent = text;
  showView('error');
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

function friendlyError(e, permHint) {
  const code = String(e?.code || '');
  const msg = String(e?.message || '');
  if (/permission_denied/i.test(code + msg)) {
    return permHint || 'Сервер не принял изменение. Возможно, бот отключён от канала (!leave) или данные не прошли проверку. Если вы только что обновляли сайт, проверьте, что бот тоже обновлён.';
  }
  if (/network|unavailable|offline|disconnected/i.test(code + msg)) {
    return 'Нет связи с сервером. Проверьте интернет и попробуйте ещё раз.';
  }
  return 'Не удалось сохранить: ' + (code || msg || 'неизвестная ошибка');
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
    return 'Сайт ещё не настроен: откройте файл config.js и впишите apiUrl (адрес бота).';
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
    return { token: null, message: 'Вход через Twitch отменён или не удался.' };
  }
  if (!expected || p.state !== expected) {
    return { token: null, message: 'Не удалось подтвердить вход (проверка state). Попробуйте войти ещё раз.' };
  }
  if (!p.accessToken || !TOKEN_PATTERN.test(p.accessToken)) {
    return { token: null, message: 'Twitch вернул неожиданный ответ. Попробуйте войти ещё раз.' };
  }
  return { token: p.accessToken, message: null };
}

function loginErrorText(e) {
  const code = String(e?.code || '');
  if (code === 'unavailable') return 'Нет связи с сервером бота. Возможно, бот сейчас выключен. Попробуйте позже.';
  if (code === 'wrong_app') return 'Вход выполнен через другое приложение Twitch. Проверьте TWITCH_CLIENT_ID в .env бота: сайт берёт Client ID у бота.';
  if (code === 'invalid_token' || code === 'bad_token') return 'Twitch не подтвердил вход. Попробуйте войти ещё раз.';
  if (code === 'rate_limited') return 'Слишком много попыток входа. Подождите минуту.';
  return 'Не удалось войти: ' + (code || e?.message || 'неизвестная ошибка');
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
      showFatal('Нет доступа к базе данных: ' + (err?.code || err?.message) + '. Проверьте, что бот запущен и обновлён.');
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
      showFatal('Нет доступа к настройкам канала (' + (err?.code || err?.message) + '). Попробуйте выйти и войти заново.');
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
  if ($('filtersError')) setError('filtersError', '');
  subscribeChannel();
  subscribeMods();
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
    },
    (err) => {
      console.error(err);
      if (!S || S.id !== sid) return;
      S.access = [];
      S.accessLoaded = true;
    },
  );
}

// Модераторы выбранного канала: channelMods/{канал}. Читает владелец канала и владелец бота (нужны обновлённые правила).
function subscribeMods() {
  const sid = S.id;
  const nick = S.active;
  try { S.unsubMods?.(); } catch { /* */ }
  S.mods = null;
  S.unsubMods = onValue(
    ref(db, `channelMods/${nick}`),
    (snap) => {
      if (!S || S.id !== sid || S.active !== nick) return;
      S.mods = loginsOf(snap.val(), null);
      renderMods();
    },
    (err) => {
      console.error(err);
      if (!S || S.id !== sid || S.active !== nick) return;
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

const NEWS_KEY = 'bot_news_seen';

function newsSeen() {
  try { return localStorage.getItem(NEWS_KEY); } catch { return null; }
}

const NEWS_LABELS = { new: 'Новое', imp: 'Улучшено', fix: 'Исправлено' };

function renderNews(unseenFrom) {
  const body = $('newsBody');
  body.replaceChildren();
  CHANGELOG.forEach((r, i) => {
    const when = el('div', { class: 'when', text: r.date });
    if (unseenFrom !== null && i < unseenFrom) when.append(el('span', { class: 'tag-new', text: 'новая запись' }));
    body.append(el('div', { class: 'rel' }, [
      when,
      el('h3', { text: r.title }),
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
  const idx = seen ? CHANGELOG.findIndex((r) => r.id === seen) : -1;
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
  initFx();
  $('newsPip').hidden = newsSeen() === CHANGELOG[0].id;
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
  bindIfPresent('assistSwitch', 'click', () => setAssistMode(assistMode === 'support' ? 'help' : 'support'));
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
  renderWizeBotStats(d.wizebot);
}

function renderWizeBotStats(data) {
  const box = $('wizebotImported');
  if (!box) return;
  box.replaceChildren();
  if (!data) { box.textContent = 'Импортированные данные WizeBot пока не загружены.'; return; }
  const labels = [
    ['Сообщения · всё время', data.messages?.global], ['Сообщения · месяц', data.messages?.month], ['Сообщения · неделя', data.messages?.week],
    ['Время просмотра · всё время', data.uptime?.global], ['Время просмотра · месяц', data.uptime?.month], ['Время просмотра · неделя', data.uptime?.week],
    ['Валюта', data.currency], ['Ранг', data.ranks], ['Уровень', data.levels],
  ];
  for (const [title, rows] of labels) {
    const entries = Object.entries(rows || {}).sort((a, b) => Number(b[1]) - Number(a[1])).slice(0, 5);
    const section = el('div', { class: 'wizebot-rank' }, [el('h3', { text: title })]);
    if (!entries.length) section.append(el('p', { class: 'muted small', text: 'Нет записей' }));
    for (const [nick, value] of entries) section.append(el('div', { class: 'wizebot-row' }, [
      el('span', { text: nick }), el('strong', { text: title.startsWith('Время') ? formatDuration(Number(value) || 0) : String(value) }),
    ]));
    box.append(section);
  }
  const date = Number(data.importedAt);
  if (date) box.prepend(el('p', { class: 'muted small', text: `Последний импорт: ${new Date(date).toLocaleString('ru-RU')}. WizeBot отдаёт до ${data.limit || 100} записей в каждом рейтинге.` }));
}

async function submitWizeBotImport(event) {
  event.preventDefault();
  const input = $('wizebotApiKey');
  const button = $('wizebotImportButton');
  const status = $('wizebotImportStatus');
  const apiKey = input.value.trim();
  if (!apiKey) { status.textContent = 'Введите API-ключ WizeBot.'; return; }
  input.value = '';
  button.disabled = true;
  status.textContent = 'Загружаю рейтинги WizeBot…';
  try {
    const result = await importWizeBotStats(apiKey);
    status.textContent = `Импорт завершён. Сообщения: ${result.counts.messages.join('/')}, время просмотра: ${result.counts.uptime.join('/')}, валюта: ${result.counts.currency}, ранги: ${result.counts.ranks}, уровни: ${result.counts.levels}.`;
    const nick = S?.active;
    if (nick) {
      const snap = await get(ref(db, `stats/${nick}`));
      S.statsData = snap.val() || {};
      renderChatStats();
    }
  } catch (error) {
    status.textContent = error?.code === 'unauthorized' ? 'Войдите в кабинет через Twitch и повторите импорт.' : 'Не удалось импортировать. Проверьте API-ключ WizeBot и попробуйте ещё раз.';
  } finally { button.disabled = false; }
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
  if (!st) {
    const status = A.errors.status ? 'нет доступа' : A.loaded.status ? 'нет данных' : '…';
    box.append(kpi('Бот', status, A.errors.status ? 'admin/status · ' + A.errors.status : '', 'warn'));
    return;
  }
  const online = botOnline(st, now);
  const tw = st.twitch || {};
  const c = st.channels || {};
  const lim = st.limits || {};
  const h = st.henrik || {};
  const rows = A.loaded.channels ? buildAdminRows(A.channels, A.stats, A.blocked) : [];
  const msgs = rows.reduce((n, r) => n + (r.stat.messages || 0), 0);
  const ranks = rows.reduce((n, r) => n + (r.stat.rank || 0), 0);
  const alerts = alertsOf(st);
  const bad = alerts.filter((a) => a.level !== 'info').length;

  box.append(
    kpi('Бот', online ? 'онлайн' : 'не отвечает', online && Number.isFinite(st.startedAt) ? 'без перезапуска ' + formatDuration(now - st.startedAt) : (Number.isFinite(st.heartbeatAt) ? 'сигнал ' + formatAgo(now - st.heartbeatAt) : ''), online ? 'ok' : 'bad'),
    kpi('Twitch', tw.connected ? 'подключён' : 'нет связи', Number.isFinite(tw.lastDisconnectAt) ? 'разрыв ' + formatAgo(now - tw.lastDisconnectAt) : 'разрывов не было', tw.connected ? 'ok' : 'bad'),
    kpi('Каналы', `${c.total ?? 0}${lim.maxChannels ? ' / ' + lim.maxChannels : ''}`, `работают ${c.enabled ?? 0} · блок ${c.blocked ?? 0}`, '', lim.maxChannels ? (c.total || 0) / lim.maxChannels : null),
    kpi('Сообщений в чатах', msgs.toLocaleString('ru-RU'), `команд !rank: ${ranks.toLocaleString('ru-RU')}`),
    kpi('HenrikDev', `${h.requestsHour ?? 0} / час`, `ошибок за час ${h.errorsHour ?? 0} · за сутки ${h.requestsDay ?? 0} запросов`, (h.errorsHour || 0) > 5 ? 'warn' : '', Number.isFinite(h.remaining) && Number.isFinite(h.limit) && h.limit ? h.remaining / h.limit : null),
    kpi('Оповещения', String(bad), bad ? 'требуют внимания' : 'всё спокойно', bad ? 'warn' : 'ok'),
  );
  const alertCount = $('admAlertN');
  if (alertCount) {
    alertCount.hidden = !bad;
    alertCount.textContent = String(bad);
  }
}

function setAdmTab(name) {
  for (const tab of document.querySelectorAll('[data-atab]')) tab.setAttribute('aria-selected', String(tab.dataset.atab === name));
  for (const pane of document.querySelectorAll('[data-apane]')) pane.hidden = pane.dataset.apane !== name;
  if (name === 'logs') loadAdminLogs();
}

function recordAdminAction(action, target = '', details = '') {
  if (!S?.isAdmin) return;
  (async () => {
    await push(ref(db, 'admin/logs/admin'), {
      type: 'admin', at: serverTimestamp(), actor: S.nick || '', action,
      target: String(target).slice(0, 80), details: String(details).slice(0, 300),
    });
    const snapshot = await get(ref(db, 'admin/logs/admin'));
    const rows = snapshot.val() || {};
    const keys = Object.keys(rows).sort((a, b) => (Number(rows[a]?.at) || 0) - (Number(rows[b]?.at) || 0) || a.localeCompare(b));
    await Promise.all(keys.slice(0, Math.max(0, keys.length - 300)).map((key) => set(ref(db, `admin/logs/admin/${key}`), null)));
  })().catch((e) => console.error('Не удалось записать действие админа:', e));
}

async function loadAdminLogs(force = false) {
  const A = S?.admin;
  if (!A || A.logsLoading) return;
  if (A.logsLoaded && !force) return;
  A.logsLoading = true;
  $('logsState').textContent = 'Загрузка логов…';
  $('logsState').hidden = false;
  try {
    const snapshot = await get(ref(db, 'admin/logs'));
    if (S?.admin !== A) return;
    A.logs = snapshot.val() || {};
    A.logsLoaded = true;
    $('logsState').hidden = true;
    renderAdminLogs();
  } catch (e) {
    if (S?.admin !== A) return;
    $('logsState').textContent = 'Не удалось загрузить логи.';
    $('logsState').hidden = false;
  } finally {
    A.logsLoading = false;
  }
}

async function refreshAdminLogs() {
  if (!S?.admin) return;
  await loadAdminLogs(true);
}

const LOG_LABELS = { chat: 'Чат', command: 'Команда', moderation: 'Модерация', system: 'Система', admin: 'Админка' };
function renderAdminLogs() {
  const A = S?.admin;
  if (!A) return;
  const list = $('logList');
  list.replaceChildren();
  const filter = $('logFilter').value;
  const rows = [];
  for (const [category, entries] of Object.entries(A.logs || {})) {
    if (!LOG_LABELS[category] || (filter !== 'all' && filter !== category)) continue;
    for (const [key, row] of Object.entries(entries || {})) {
      if (row && typeof row === 'object') rows.push({ ...row, category, key });
    }
  }
  rows.sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0) || b.key.localeCompare(a.key));
  const shown = rows.slice(0, 300);
  const now = serverNow();
  for (const row of shown) {
    let text = row.message || '';
    if (row.category === 'chat') text = `${row.user || 'зритель'} в #${row.channel || '?'}: ${text}`;
    else if (row.category === 'command') text = `${row.user || 'зритель'} в #${row.channel || '?'}: ${row.command || 'команда'}`;
    else if (row.category === 'moderation') text = `${row.action || 'действие'} в #${row.channel || '?'} → ${row.target || '?'}${row.duration ? ` (${row.duration} с)` : ''}${row.reason ? ` · ${row.reason}` : ''}${row.success === false ? ' · не выполнено' : ''}`;
    else if (row.category === 'admin') text = `${row.actor || 'админ'}: ${row.action || 'изменение'}${row.target ? ` · ${row.target}` : ''}${row.details ? ` · ${row.details}` : ''}`;
    else text = `${row.event ? `[${row.event}] ` : ''}${text}`;
    const stamp = Number(row.at) || 0;
    list.append(el('li', { class: 'item log-item' }, [
      el('span', { class: `pill ${row.level === 'error' ? 'bad' : row.level === 'warn' ? 'warn' : ''}`, text: LOG_LABELS[row.category] }),
      el('span', { class: 'item-text', text }),
      el('time', { class: 'when', text: stamp ? formatAgo(now - stamp) : '—', title: stamp ? new Date(stamp).toLocaleString() : '' }),
    ]));
  }
  $('logEmpty').hidden = rows.length > 0;
  $('logEmpty').textContent = 'Записей пока нет.';
  $('logsState').textContent = 'Показаны последние 300 записей. Уточните фильтр, чтобы найти более ранние.';
  $('logsState').hidden = rows.length <= 300;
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

  if (A.errors.status) {
    setState('bad', `Нет доступа к admin/status (${A.errors.status}). ${PERM_HINT}`);
    return;
  }
  if (!A.loaded.status) { setState('warn', 'Загрузка…'); return; }
  if (!st) {
    setState('warn', 'Бот ещё не передавал своё состояние. Обновите bot.js на хостинге и перезапустите бота.');
    return;
  }

  const now = serverNow();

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
      ? `через Twitch API · отправлено: ${chat.sent ?? 0}`
      : `Twitch API недоступен: ${chat.problem || 'нет данных'}`);
  }

  const pr = st.predictions;
  if (pr && typeof pr === 'object') {
    kvRow(grid, 'Предсказания Twitch', pr.configured
      ? `доступны · подключено каналов: ${pr.linked ?? 0} · идут сейчас: ${pr.active ?? 0}`
      : 'не настроены: в .env бота нет TWITCH_CLIENT_SECRET');
  } else {
    kvRow(grid, 'Предсказания Twitch', 'нет данных (обновите bot.js и перезапустите бота)');
  }

  const h = st.henrik || {};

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

  const partialErrors = Object.entries(A.errors).filter(([key]) => key !== 'status');
  if (partialErrors.length) {
    const labels = partialErrors.map(([key, code]) => {
      const source = ADMIN_SOURCES.find(([, sourceKey]) => sourceKey === key);
      return `${source ? source[0] : key} (${code})`;
    });
    setState('warn', `Часть данных недоступна: ${labels.join(', ')}. Остальные данные показаны.`);
  }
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
  if (A.errors.channels) { $('chanEmpty').textContent = `Нет доступа к channels (${A.errors.channels}). ${PERM_HINT}`; $('chanEmpty').hidden = false; return; }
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
  $('limitsNote').textContent = A.errors.settings
    ? `Нет доступа к admin/settings (${A.errors.settings}). ${PERM_HINT}`
    : l
    ? `Сейчас действует: каналов до ${l.maxChannels}, команд до ${l.maxCommands}, авто-сообщений до ${l.maxTimers}, ${l.inactiveDays ? `отключение после ${l.inactiveDays} дн. тишины` : 'автоотключение выключено'}. Лимиты не удаляют то, что уже есть: они только не дают добавить сверх нормы.`
    : '';
}

// ---------- Админ-панель: действия ----------

// Владелец бота открывает любой канал в обычном кабинете (с полными правами владельца).
function openChannelAsAdmin(nick) {
  if (!S || !S.isAdmin || !LOGIN_RE.test(nick)) return;
  if (nick !== S.active) switchChannel(nick);
  setTab('cabinet');
}

async function adminSetEnabled(nick, on) {
  const ok = await save(
    () => update(ref(db, `channels/${nick}`), { enabled: on }),
    on ? `Канал ${nick} включён` : `Канал ${nick} выключен`,
    PERM_HINT,
  );
  if (ok) recordAdminAction(on ? 'Канал включён' : 'Канал выключен', nick);
}

async function adminBlock(nick) {
  const reason = prompt(`Заблокировать канал ${nick}? Бот перестанет отвечать в его чате и не даст ему подключиться снова.\n\nПричина (можно оставить пустой):`, '');
  if (reason === null) return;
  const text = reason.replace(/\s+/g, ' ').trim().slice(0, 100);
  const data = { at: serverTimestamp() };
  if (text) data.reason = text;
  if (await save(() => set(ref(db, `admin/blocked/${nick}`), data), `Канал ${nick} заблокирован`, PERM_HINT)) {
    recordAdminAction('Канал заблокирован', nick, text);
  }
}

async function adminUnblock(nick) {
  if (await save(() => set(ref(db, `admin/blocked/${nick}`), null), `Канал ${nick} разблокирован`, PERM_HINT)) {
    recordAdminAction('Канал разблокирован', nick);
  }
}

async function adminRemove(nick) {
  if (!confirm(`Удалить канал ${nick} из бота?\n\nКоманды, авто-сообщения и настройки этого канала пропадут. Стример сможет подключиться заново командой !join.`)) return;
  if (await save(() => set(ref(db, `channels/${nick}`), null), `Канал ${nick} удалён`, PERM_HINT)) {
    recordAdminAction('Канал удалён', nick);
  }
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
  if (ok) {
    S.dirtyLimits = false;
    recordAdminAction('Лимиты изменены', '', Object.entries(changes).map(([key, value]) => `${key}: ${value ?? 'по умолчанию'}`).join(', '));
  }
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
  $('gamesToggle').checked = ch.games;
  $('gamesLabel').textContent = ch.games ? 'Включены' : 'Выключены';
  $('rouletteToggle').checked = ch.roulette;
  $('rouletteLabel').textContent = ch.roulette ? 'Включена' : 'Выключена';
  $('personalitySelect').value = ch.personality || 'meme';
  $('personalitySelect').disabled = !canManage();
  $('autoPredToggle').checked = ch.autoPred;
  $('autoPredLabel').textContent = ch.autoPred ? 'Включено' : 'Выключено';
  $('autoPredToggle').disabled = !canManage() || !ch.name || !ch.tag;
  $('matchOverlayLink').href = `session-overlay.html?c=${encodeURIComponent(S.active)}`;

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

function showPanel(name) {
  const panels = [...document.querySelectorAll('.panel')];
  if (!PANELS.includes(name) || (name === 'mods' && !canManage()) || !panels.some((panel) => panel.dataset.panel === name)) name = 'overview';
  S.panel = name;
  for (const p of panels) p.hidden = p.dataset.panel !== name;
  for (const b of document.querySelectorAll('.navbtn')) {
    if (b.dataset.nav === name) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  }
  $('sideNav')?.querySelector('[data-nav="mods"]')?.toggleAttribute('hidden', !canManage());
  $('sideNav')?.querySelector('[data-nav="music"]')?.removeAttribute('hidden');
  if ($('navGroupManage')) $('navGroupManage').hidden = !canManage();
  if (name === 'points' || name === 'overview') { ensurePointsSub(); renderLeaders(); }
  if (name === 'pred') { ensurePredSub(); renderPred(); }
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
  const row = (label, value, panel, state) => g.append(el('button', { class: 'sum', type: 'button', onclick: () => onNavClick(panel) }, [
    el('span', { class: 'sum-k', text: label }),
    el('span', { class: 'sum-v' + (state === true ? ' on' : state === false ? ' off' : ''), text: value }),
  ]));
  const act = activeNumber(ch);
  const acc = allAccounts(ch)[act - 1];
  row('Valorant', ch.name && ch.tag ? `${acc.name}#${acc.tag}${allAccounts(ch).length > 1 ? ` · №${act} из ${allAccounts(ch).length}` : ''}` : 'не указан', 'valorant', ch.name && ch.tag ? true : null);
  row('Команды', String(ch.commands.length), 'commands');
  row('Авто-сообщения', ch.timers.length ? `${ch.timers.length} · ${ch.timerOff ? 'выкл' : 'вкл'}` : 'нет', 'timers', ch.timers.length ? !ch.timerOff : null);
  if (document.querySelector('.panel[data-panel="filters"]')) {
    const activeFilters = FILTER_KINDS.filter((k) => ch.filters[k].on).length;
    row('Фильтры чата', ch.filters.on ? `вкл · ${activeFilters} из ${FILTER_KINDS.length}` : 'выкл', 'filters', ch.filters.on);
  }
  row('Мини-игры', ch.games ? `вкл${ch.roulette ? ' · рулетка' : ''}` : 'выкл', 'games', ch.games);
  if (document.querySelector('.panel[data-panel="points"]')) row('Очки', ch.points.on ? 'вкл' : 'выкл', 'points', ch.points.on);
  row('Предсказания', S.predLink === undefined ? '…' : S.predLink ? 'подключены' : 'не подключены', 'pred', S.predLink === undefined ? null : S.predLink);
  if (document.querySelector('.panel[data-panel="shop"]')) {
    row('Магазин', S.purchases.length ? `наград: ${ch.shop.length} · заказов: ${S.purchases.length}` : `наград: ${ch.shop.length}`, 'shop');
  }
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
function buildFilterForm() {
  const box = $('filterBlocks');
  if (!box) return;
  box.replaceChildren();
  for (const kind of FILTER_KINDS) {
    const rows = [];
    const toggleLabel = el('span', { class: 'switch-label', id: fid(kind, 'label') });
    const toggle = el('input', { type: 'checkbox', id: fid(kind, 'on') });
    toggle.addEventListener('change', () => { toggleLabel.textContent = toggle.checked ? 'Включён' : 'Выключен'; });
    rows.push(el('div', { class: 'row between' }, [
      el('h3', { text: FILTER_NAMES[kind] }),
      el('label', { class: 'switch' }, [toggle, el('span', { class: 'slider' }), toggleLabel]),
    ]));
    rows.push(el('p', { class: 'hint', text: FILTER_HELP[kind] }));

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
    box.append(el('div', { class: 'editor' }, rows));
  }
}

function renderFilters(ch) {
  if (!$('filtersToggle')) return;
  const f = ch.filters;
  $('filtersToggle').checked = f.on;
  $('filtersLabel').textContent = f.on ? 'Включены' : 'Выключены';
  if (S.dirtyFilters) return;
  for (const kind of FILTER_KINDS) {
    const x = f[kind];
    $(fid(kind, 'on')).checked = x.on;
    $(fid(kind, 'label')).textContent = x.on ? 'Включён' : 'Выключен';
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
  if (!$('pointsToggle')) return;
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
  if (!S || !$('topList')) return;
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
  rows.forEach((r, i) => {
    ol.append(el('li', { class: 'toprow' }, [
      el('span', { class: `rankno r${i + 1}`, text: `#${i + 1}` }),
      el('span', { class: 'topname', text: r.nick }),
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

async function onAutoPredChange() {
  const box = $('autoPredToggle');
  box.disabled = true;
  await save(() => update(channelRef(), { autoPred: box.checked }), box.checked ? 'Автоматика матчей включена' : 'Автоматика матчей выключена', PERM_HINT);
  box.disabled = false;
}

async function onPersonalityChange() {
  const box = $('personalitySelect');
  box.disabled = true;
  await save(() => update(channelRef(), { personality: box.value }), 'Характер бота обновлён', PERM_HINT);
  box.disabled = false;
}

// ---------- Магазин ----------

function renderShop(ch) {
  const list = $('shopList');
  if (!list) return;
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
  if (!S || !$('shopName')) return;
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
  if (!S || !$('orderList')) return;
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

async function onGamesChange() {
  const box = $('gamesToggle');
  box.disabled = true;
  await save(() => update(channelRef(), { games: box.checked }), box.checked ? 'Мини-игры включены' : 'Мини-игры выключены');
  box.disabled = false;
}

// ---------- Модераторы кабинета ----------

function renderMods() {
  const card = $('modsCard');
  const own = canManage();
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
  if (!canManage() || !S.mods) return;
  const r = validateModLogin($('modName').value);
  if (!r.ok) { setError('modError', r.error); return; }
  if (r.value === S.active) { setError('modError', 'Это сам владелец канала: он и так имеет полный доступ.'); return; }
  if (S.mods.includes(r.value)) { setError('modError', 'Этот человек уже добавлен.'); return; }
  if (S.mods.length >= MODS_MAX) { setError('modError', `Максимум модераторов: ${MODS_MAX}.`); return; }
  setError('modError', '');
  const owner = S.active;
  $('modAdd').disabled = true;
  const ok = await save(() => update(ref(db), {
    [`channelMods/${owner}/${r.value}`]: true,
    [`modAccess/${r.value}/${owner}`]: true,
  }), `${r.value} добавлен(а) как модератор кабинета`, PERM_HINT);
  $('modAdd').disabled = false;
  if (ok) $('modName').value = '';
}

async function removeMod(login) {
  if (!canManage() || !confirm(`Убрать ${login} из модераторов кабинета?`)) return;
  const owner = S.active;
  await save(() => update(ref(db), {
    [`channelMods/${owner}/${login}`]: null,
    [`modAccess/${login}/${owner}`]: null,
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

function wizeRows(value) {
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).map(([name, row]) => typeof row === 'string' ? { name, text: row } : { name, ...(row || {}) });
}

function wizeField(row, names) {
  for (const name of names) if (row && row[name] !== undefined && row[name] !== null) return row[name];
  return '';
}

function wizeText(value) {
  return String(value || '')
    .replace(/\$\(\s*nick\s*\)/gi, '{user}')
    .replace(/\$arg\(\s*1\s*\)/gi, '{touser}')
    .replace(/\$\(\s*channel\s*\)/gi, '{channel}');
}

function wizePermission(value) {
  const v = String(value || 'all').trim().toLowerCase();
  if (!v || /^(all|viewer|user|everyone|public|0)$/.test(v)) return 'all';
  if (/^(vip|vip\+|subscriber|subscriber\+|sub|sub\+)$/.test(v)) return v.startsWith('vip') ? 'vip' : 'sub';
  if (/^(mod|moderator|moderators)$/.test(v)) return 'mod';
  return null;
}

function prepareWizeBotSettings(raw) {
  const root = raw?.settings && typeof raw.settings === 'object' ? raw.settings : raw;
  const commandData = root?.commands ?? root?.custom_commands ?? root?.customCommands;
  const timerData = root?.timers ?? root?.announces ?? root?.auto_messages ?? root?.autoMessages;
  const issues = [];
  const commands = [];
  const channel = S?.channel;
  if (!channel) return { commands, timers: [], issues: [t('Сначала откройте настройки канала.')] };
  if (commandData === undefined && timerData === undefined) {
    return { commands, timers: [], issues: [t('В JSON не найдены разделы commands и timers.')] };
  }

  const claimed = new Set([...channel.commands.map(([name]) => name), ...Object.keys(channel.aliases || {})]);
  let aliasesTotal = Object.keys(channel.aliases || {}).length;
  let writeOps = 0;
  for (const row of wizeRows(commandData)) {
    const rawName = wizeField(row, ['name', 'command', 'cmd', 'trigger', 'command_name']);
    const nameResult = validateCommandName(rawName);
    if (!nameResult.ok) { issues.push(t('Команда «{0}»: {1}', rawName || '?', nameResult.error)); continue; }
    const name = nameResult.value;
    if (claimed.has(name)) { issues.push(t('{0}: такая команда или алиас уже есть, пропущено.', name)); continue; }
    const sourceText = wizeField(row, ['text', 'response', 'message', 'content', 'value', 'command_text']);
    const text = wizeText(sourceText);
    if (/\$\([^)]+\)|\$arg\([^)]*\)|\$twitch\([^)]*\)|#viewer_name#/i.test(text)) {
      issues.push(t('{0}: есть переменные WizeBot, которые нужно заменить вручную; команда пропущена.', name)); continue;
    }
    const textResult = validateMessageText(text);
    if (!textResult.ok) { issues.push(t('{0}: {1}', name, textResult.error)); continue; }
    const permission = wizePermission(wizeField(row, ['permission', 'perm', 'role', 'access']));
    if (permission === null) { issues.push(t('{0}: право доступа «{1}» нельзя точно перенести.', name, wizeField(row, ['permission', 'perm', 'role', 'access']))); continue; }
    const cdRaw = wizeField(row, ['cooldown', 'global_cooldown', 'globalCooldown', 'cooldown_global', 'cd']);
    const cd = cdRaw === '' ? '' : String(Math.max(0, Math.floor(Number(cdRaw))));
    if (wizeField(row, ['user_cooldown', 'per_user_cooldown', 'cooldown_user', 'userCooldown']) !== '') {
      issues.push(t('{0}: кулдаун на пользователя в этой панели не поддерживается; будет перенесён только общий кулдаун.', name));
    }
    const options = validateCmdOptions(permission, cd);
    if (!options.ok) { issues.push(t('{0}: {1}', name, options.error)); continue; }
    const aliasesRaw = wizeField(row, ['aliases', 'alias']);
    const aliasesResult = parseAliasList(Array.isArray(aliasesRaw) ? aliasesRaw.join(' ') : aliasesRaw, name);
    if (!aliasesResult.ok) { issues.push(t('{0}: {1}', name, aliasesResult.error)); continue; }
    const aliases = [];
    for (const alias of aliasesResult.value) {
      if (claimed.has(alias)) issues.push(t('{0}: алиас {1} уже занят и будет пропущен.', name, alias));
      else if (aliasesTotal + aliases.length >= ALIASES_MAX) issues.push(t('{0}: превышен общий лимит алиасов; остальные алиасы пропущены.', name));
      else aliases.push(alias);
    }
    if (writeOps + 2 + aliases.length > 50) {
      issues.push(t('Достигнут предел размера импорта; оставшиеся команды пропущены.'));
      break;
    }
    claimed.add(name);
    for (const alias of aliases) claimed.add(alias);
    aliasesTotal += aliases.length;
    writeOps += 2 + aliases.length;
    commands.push({ name, text: textResult.value, perm: options.value.perm, cd: options.value.cd, aliases });
  }

  const currentTimers = channel.timers.slice();
  const timers = [];
  const timerValues = Array.isArray(timerData) ? timerData : Object.values(timerData || {});
  for (const item of timerValues) {
    const text = validateMessageText(typeof item === 'string' ? item : wizeField(item, ['text', 'message', 'content', 'announce']));
    if (!text.ok) { issues.push(t('Авто-сообщение: {0}', text.error)); continue; }
    if (currentTimers.includes(text.value) || timers.includes(text.value)) { issues.push(t('Повторяющееся авто-сообщение пропущено.')); continue; }
    if (currentTimers.length + timers.length >= LIMITS.timersMax) { issues.push(t('Достигнут лимит в {0} авто-сообщений; остаток пропущен.', LIMITS.timersMax)); break; }
    timers.push(text.value);
  }
  let interval = null;
  const intervalRaw = wizeField(root, ['timerInterval', 'timer_interval', 'announce_interval', 'interval']);
  if (intervalRaw !== '') {
    const parsed = validateInterval(String(intervalRaw));
    if (parsed.ok) interval = parsed.value;
    else issues.push(t('Интервал авто-сообщений не перенесён: {0}', parsed.error));
  }
  return { commands, timers, interval, issues };
}

async function previewWizeBotSettings() {
  const file = $('wizebotSettingsFile').files?.[0];
  const input = $('wizebotSettingsJson');
  const status = $('wizebotSettingsStatus');
  const list = $('wizebotSettingsPreview');
  const apply = $('wizebotSettingsApply');
  apply.disabled = true;
  list.replaceChildren();
  try {
    const source = file ? await file.text() : input.value;
    const data = JSON.parse(source);
    const preview = prepareWizeBotSettings(data);
    S.wizebotSettingsPreview = preview;
    const total = preview.commands.length + preview.timers.length;
    status.textContent = t('Будет добавлено: команд {0}, авто-сообщений {1}{2}. Пропусков или замечаний: {3}.', preview.commands.length, preview.timers.length, preview.interval ? t('; интервал {0} мин.', preview.interval) : '', preview.issues.length);
    for (const command of preview.commands) list.append(el('li', { class: 'item', text: `${t('Команда {0} → {1}', command.name, command.text)} · ${t('Доступ: {0}; кулдаун: {1} с', PERM_SHORT[command.perm], command.cd)}${command.aliases.length ? t(' · алиасы: {0}', command.aliases.join(', ')) : ''}` }));
    for (const timer of preview.timers) list.append(el('li', { class: 'item', text: t('Авто-сообщение → {0}', timer) }));
    for (const issue of preview.issues) list.append(el('li', { class: 'item import-issue', text: t('Пропущено/проверьте: {0}', issue) }));
    list.hidden = list.childElementCount === 0;
    apply.disabled = total === 0 && !preview.interval;
  } catch (e) {
    S.wizebotSettingsPreview = null;
    status.textContent = e instanceof SyntaxError ? t('Не удалось прочитать JSON. Проверьте файл или вставленный текст.') : t('Сначала откройте настройки канала.');
    list.hidden = true;
  }
}

function downloadWizeBotTemplate() {
  const template = {
    commands: [{ name: '!discord', text: 'Наш Discord: {user}', aliases: ['!ds'], permission: 'all', cooldown: 10 }],
    timers: ['Не забудьте подписаться!'],
  };
  const url = URL.createObjectURL(new Blob([JSON.stringify(template, null, 2)], { type: 'application/json' }));
  const link = el('a', { href: url, download: 'botyara-settings-template.json' });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function applyWizeBotSettings() {
  const preview = S?.wizebotSettingsPreview;
  if (!preview || !S?.channel) return;
  const total = preview.commands.length + preview.timers.length;
  if (!total && !preview.interval) return;
  const changes = {};
  for (const command of preview.commands) {
    changes[`commands/${command.name}`] = command.text;
    changes[`cmdOpts/${command.name}`] = command.perm === 'all' && command.cd === CMD_CD.def ? null : { perm: command.perm, cd: command.cd };
    for (const alias of command.aliases) changes[`aliases/${alias}`] = command.name;
  }
  if (preview.timers.length) {
    const timers = [...S.channel.timers, ...preview.timers];
    changes.timers = Object.fromEntries(timers.map((text, index) => [String(index), text]));
  }
  if (preview.interval) changes.timerInterval = preview.interval;
  $('wizebotSettingsApply').disabled = true;
  const ok = await save(() => update(channelRef(), changes), t('Импорт настроек завершён'));
  $('wizebotSettingsApply').disabled = false;
  if (ok) {
    $('wizebotSettingsStatus').textContent = t('Импортировано: команд {0}, авто-сообщений {1}.', preview.commands.length, preview.timers.length);
    S.wizebotSettingsPreview = null;
    $('wizebotSettingsPreview').replaceChildren();
    $('wizebotSettingsPreview').hidden = true;
    $('wizebotSettingsApply').disabled = true;
  }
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
  bindIfPresent('ovTopMore', 'click', () => onNavClick('points'));
  bindIfPresent('statMode24', 'click', () => onStatMode('24h'));
  bindIfPresent('statMode14', 'click', () => onStatMode('14d'));
  bindIfPresent('wizebotImportForm', 'submit', submitWizeBotImport);
  bindIfPresent('wizebotSettingsPreviewButton', 'click', previewWizeBotSettings);
  bindIfPresent('wizebotSettingsApply', 'click', applyWizeBotSettings);
  bindIfPresent('wizebotSettingsTemplate', 'click', downloadWizeBotTemplate);
  bindIfPresent('wizebotSettingsFile', 'change', previewWizeBotSettings);
  bindIfPresent('wizebotSettingsJson', 'input', () => {
    if (S) S.wizebotSettingsPreview = null;
    $('wizebotSettingsApply').disabled = true;
    $('wizebotSettingsPreview').hidden = true;
    $('wizebotSettingsStatus').textContent = '';
  });
  buildFilterForm();

  $('loginBtn').addEventListener('click', startLogin);
  $('linkRetry').addEventListener('click', startLogin);
  $('errorRetry').addEventListener('click', () => location.reload());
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
  $('modForm').addEventListener('submit', onModAdd);
  const sideNav = $('sideNav');
  const navMore = $('navMore');
  navMore?.addEventListener('click', () => {
    const expanded = sideNav.classList.toggle('more-open');
    document.body.classList.toggle('nav-more', expanded);
    navMore.setAttribute('aria-expanded', String(expanded));
  });
  for (const b of document.querySelectorAll('.navbtn')) {
    if (b === navMore) continue;
    b.addEventListener('click', () => {
      onNavClick(b.dataset.nav);
      if (sideNav?.classList.contains('more-open')) {
        sideNav.classList.remove('more-open');
        document.body.classList.remove('nav-more');
        navMore?.setAttribute('aria-expanded', 'false');
      }
    });
  }
  bindIfPresent('pointsToggle', 'change', onPointsToggle);
  bindIfPresent('pointsForm', 'submit', onPointsSubmit);
  for (const id of ['ptsPerChat', 'ptsEveryMin', 'ptsDaily', 'ptsMaxBet']) bindIfPresent(id, 'input', () => { if (S) S.dirtyPoints = true; });
  bindIfPresent('pointsReset', 'click', onPointsReset);
  $('predConnect').addEventListener('click', startPredConnect);
  $('predDisconnect').addEventListener('click', onPredDisconnect);
  $('rouletteToggle').addEventListener('change', onRouletteChange);
  bindIfPresent('autoPredToggle', 'change', onAutoPredChange);
  bindIfPresent('personalitySelect', 'change', onPersonalityChange);
  bindIfPresent('shopForm', 'submit', onShopSubmit);
  bindIfPresent('shopCancel', 'click', resetShopForm);

  // фильтры чата
  bindIfPresent('filtersToggle', 'change', onFiltersToggle);
  bindIfPresent('filtersForm', 'submit', onFiltersSubmit);
  for (const evName of ['input', 'change']) bindIfPresent('filterBlocks', evName, () => { if (S) S.dirtyFilters = true; });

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
  for (const tab of document.querySelectorAll('[data-atab]')) tab.addEventListener('click', () => setAdmTab(tab.dataset.atab));
  $('limitsForm').addEventListener('submit', onLimitsSubmit);
  $('logsRefresh').addEventListener('click', refreshAdminLogs);
  $('logFilter').addEventListener('change', renderAdminLogs);
  for (const [id] of LIMIT_FIELDS) $(id).addEventListener('input', () => { if (S) S.dirtyLimits = true; });
  $('notifyBtn').addEventListener('click', onNotifyClick);

  updateCounter('cmdText', 'cmdCount');
  updateCounter('timerText', 'timerCount');
  fillBotName();
}

async function main() {
  bindUi();
  showView('loading');
  window.__botReady = true;

  const problem = configProblem();
  if (problem) { showFatal(problem); return; }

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
    showFatal(gotPub
      ? 'Бот не передал сайту Client ID Twitch: проверьте TWITCH_CLIENT_ID в файле .env бота и перезапустите бота.'
      : 'Нет связи с ботом (' + apiBases().join(', ') + '). Проверьте, что бот запущен и адрес apiUrl в config.js верный.');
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
