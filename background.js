/*
 * VK Music Downloader — background service worker (MV3).
 *
 * Отвечает за:
 *  - проверку прямого HTTPS-URL перед скачиванием (повторно, независимо от content script);
 *  - вызов chrome.downloads.download с безопасным именем файла;
 *  - хранение истории статусов (без URL и персональных данных) в chrome.storage.local;
 *  - обновление статусов по событиям chrome.downloads.onChanged;
 *  - однократную инъекцию content script в уже открытую вкладку по запросу popup.
 *
 * Чего здесь намеренно НЕТ:
 *  - перехвата сетевых запросов браузера, обращений к API VK, обхода DRM/ограничений доступа;
 *  - удалённого или динамически исполняемого кода, вставки недоверенного HTML.
 */
'use strict';

const MAX_STATUSES = 25;
const MAX_URL_LENGTH = 8192;
const MAX_FILENAME_BASE_LENGTH = 100;
const ALLOWED_TAB_HOSTS = new Set(['vk.com', 'vk.ru', 'music.vk.com', 'music.vk.ru']);
const BLOCKED_MEDIA_EXTENSIONS = /\.(?:m3u8|mpd|ts|m4s)$/i;
// Служебные звуки интерфейса VK (/mp3/bb1.mp3 и т. п.) — не аудио треков.
const VK_SERVICE_SOUND_PATH = /^\/mp3\/bb\d+\.mp3$/i;
const VK_HOST_PATTERN = /(?:^|\.)vk\.(?:com|ru)$/i;
// Аудио-CDN нового DASH-плеера VK; URL с type=6 — манифест (MPD), не аудиофайл.
const AUDIO_CDN_HOST_PATTERN = /^ok\d+-\d+\.vkuser\.net$/i;
const DASH_MANIFEST_TYPE = '6';
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g;
const STATUS_STATES = new Set(['in_progress', 'done', 'error']);
const ALLOWED_FILE_EXTENSIONS = new Set(['mp3', 'm4a']);
const DEFAULT_FILE_EXTENSION = 'mp3';

const ERROR_MESSAGES = Object.freeze({
  NO_URL: 'Этот трек нельзя скачать: страница не предоставила прямую ссылку на аудиофайл.',
  INVALID_URL: 'Этот трек нельзя скачать: ссылка не является прямым HTTPS-аудиофайлом.',
  PERMISSION: 'Недостаточно прав для скачивания. Проверьте разрешения расширения и доступ к папке загрузок.',
  NETWORK: 'Сетевая ошибка: не удалось получить файл. Проверьте подключение к интернету и повторите.',
  SERVER_DENIED: 'Сервер не разрешил скачивание: ссылка устарела или нет доступа. Включите трек в плеере VK заново и повторите.',
  DISK_FULL: 'Недостаточно места на диске для сохранения файла.',
  FILE_BLOCKED: 'Браузер заблокировал скачивание файла. Проверьте настройки безопасности и загрузок.',
  FILE_ERROR: 'Не удалось сохранить файл в папку загрузок. Проверьте права доступа и свободное место.',
  CANCELLED: 'Скачивание отменено.',
  INTERRUPTED: 'Скачивание прервано. Повторите попытку.',
  PAGE_CHANGED: 'Не удалось определить трек: возможно, изменилась структура страницы VK. Обновите страницу и повторите.',
  FORBIDDEN: 'Недоступное действие.',
  UNKNOWN: 'Не удалось скачать трек. Повторите попытку.'
});

const SERVER_DENIED_CODES = new Set(['SERVER_UNAUTHORIZED', 'SERVER_FORBIDDEN']);
const NETWORK_CODES = new Set([
  'NETWORK_FAILED',
  'NETWORK_TIMEOUT',
  'NETWORK_DISCONNECTED',
  'NETWORK_SERVER_DOWN',
  'NETWORK_INVALID_REQUEST',
  'SERVER_FAILED',
  'SERVER_NO_RANGE',
  'SERVER_BAD_CONTENT',
  'SERVER_CERT_PROBLEM',
  'SERVER_UNREACHABLE',
  'SERVER_CONTENT_LENGTH_MISMATCH',
  'SERVER_CROSS_ORIGIN_REDIRECT'
]);
const FILE_BLOCKED_CODES = new Set([
  'FILE_BLOCKED',
  'FILE_SECURITY_CHECK_FAILED',
  'FILE_VIRUS_INFECTED'
]);
const FILE_ERROR_CODES = new Set([
  'FILE_FAILED',
  'FILE_NAME_TOO_LONG',
  'FILE_TOO_LARGE',
  'FILE_TRANSIENT_ERROR',
  'FILE_TOO_SHORT',
  'FILE_HASH_MISMATCH',
  'FILE_SAME_AS_SOURCE'
]);
const INTERRUPTED_CODES = new Set(['USER_SHUTDOWN', 'CRASH']);

/** @type {Array<object>|null} */
let statuses = null;
/** @type {Promise<void>|null} */
let loadPromise = null;
/** @type {Promise<any>} */
let mutationQueue = Promise.resolve();
/** @type {Map<number, string>} */
const downloadToStatus = new Map();
let statusCounter = 0;

// --- Утилиты -----------------------------------------------------------------

function truncateChars(text, maxLength) {
  const chars = Array.from(String(text));
  if (chars.length <= maxLength) {
    return String(text);
  }
  return chars.slice(0, maxLength).join('');
}

function cleanMetaText(value, maxLength) {
  if (typeof value !== 'string' && typeof value !== 'number') {
    return '';
  }
  const cleaned = String(value)
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return truncateChars(cleaned, maxLength);
}

function sanitizeFilenamePart(value, maxLength) {
  let text = cleanMetaText(value, 600);
  text = text
    .replace(/[<>:"/\\|?*]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '');
  text = truncateChars(text, maxLength).replace(/[.\s]+$/g, '');
  return text;
}

/**
 * Допустимое расширение файла из сообщения content script:
 * mp3 — классические прямые ссылки, m4a — полный fMP4 (audio/mp4, AAC)
 * нового плеера VK Музыки. Неизвестные значения игнорируются.
 */
function normalizeFileExtension(value) {
  if (typeof value !== 'string') {
    return null;
  }
  const cleaned = value.trim().toLowerCase().replace(/^\.+/, '');
  return ALLOWED_FILE_EXTENSIONS.has(cleaned) ? cleaned : null;
}

/**
 * Расширение для имени файла: явное допустимое значение из content script,
 * иначе .m4a для ссылки с расширением .m4a, иначе .mp3 (как раньше).
 */
function resolveDownloadFileExtension(requested, validatedUrl) {
  const explicit = normalizeFileExtension(requested);
  if (explicit) {
    return explicit;
  }
  try {
    const pathname = new URL(validatedUrl).pathname.toLowerCase();
    if (pathname.endsWith('.m4a')) {
      return 'm4a';
    }
  } catch (error) {
    // validatedUrl уже проверен validateDownloadUrl; запасной вариант — mp3.
  }
  return DEFAULT_FILE_EXTENSION;
}

/**
 * Формирует имя файла «Исполнитель - Название.mp3» (или `.m4a` для fMP4
 * нового плеера VK):
 *  - убирает недопустимые в Windows/macOS/Linux символы и управляющие коды;
 *  - убирает точки и пробелы по краям, ведущие точки;
 *  - защищает зарезервированные имена Windows (CON, PRN, AUX, NUL, COM1-9, LPT1-9);
 *  - ограничивает длину, чтобы не превысить лимиты файловых систем.
 */
function buildDownloadFilename(rawArtist, rawTitle, rawFileExtension) {
  const artist = sanitizeFilenamePart(rawArtist, 60);
  const title = sanitizeFilenamePart(rawTitle, 90);
  let base = artist && title ? `${artist} - ${title}` : (title || artist || 'track');
  base = base.replace(/[.\s]+$/g, '').trim();
  if (!base) {
    base = 'track';
  }
  if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(base)) {
    base = `_${base}`;
  }
  base = truncateChars(base, MAX_FILENAME_BASE_LENGTH).replace(/[.\s]+$/g, '');
  if (!base) {
    base = 'track';
  }
  const fileExtension = normalizeFileExtension(rawFileExtension) || DEFAULT_FILE_EXTENSION;
  return `${base}.${fileExtension}`;
}

// --- Проверка URL и вкладок ---------------------------------------------------

/**
 * Повторная проверка URL в background: только прямой HTTPS-адрес без логина/пароля,
 * без blob/data/file, без HLS/DASH-манифестов и фрагментов потоков,
 * без служебных замаскированных ссылок VK.
 */
function validateDownloadUrl(rawValue) {
  const fail = (code) => ({
    ok: false,
    code,
    message: ERROR_MESSAGES[code] || ERROR_MESSAGES.INVALID_URL
  });

  if (typeof rawValue !== 'string') {
    return fail('INVALID_URL');
  }
  const value = rawValue.trim();
  if (!value || value.length > MAX_URL_LENGTH) {
    return fail('INVALID_URL');
  }
  if (/^(?:blob|data|javascript|file|filesystem):/i.test(value)) {
    return fail('INVALID_URL');
  }
  if (value.toLowerCase().includes('audio_api_unavailable')) {
    return fail('INVALID_URL');
  }

  let parsed;
  try {
    parsed = new URL(value);
  } catch (error) {
    return fail('INVALID_URL');
  }
  if (parsed.protocol !== 'https:') {
    return fail('INVALID_URL');
  }
  if (!parsed.hostname || parsed.username || parsed.password) {
    return fail('INVALID_URL');
  }

  let pathname = parsed.pathname || '';
  try {
    pathname = decodeURIComponent(pathname);
  } catch (error) {
    // Если декодирование не удалось, проверяем исходный pathname.
  }
  if (BLOCKED_MEDIA_EXTENSIONS.test(pathname)) {
    return fail('INVALID_URL');
  }
  if (VK_SERVICE_SOUND_PATH.test(pathname) && VK_HOST_PATTERN.test(parsed.hostname)) {
    return fail('INVALID_URL');
  }
  if (AUDIO_CDN_HOST_PATTERN.test(parsed.hostname) &&
      (parsed.pathname === '/' || parsed.pathname === '') &&
      parsed.searchParams.get('type') === DASH_MANIFEST_TYPE) {
    return fail('INVALID_URL');
  }

  return { ok: true, url: parsed.href, code: 'OK', message: '' };
}

function isSupportedVkUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' && ALLOWED_TAB_HOSTS.has(parsed.hostname);
  } catch (error) {
    return false;
  }
}

function isTrustedExtensionSender(sender) {
  return Boolean(sender && sender.id === chrome.runtime.id);
}

function isExtensionPageSender(sender) {
  return isTrustedExtensionSender(sender) && !sender.tab;
}

function isTrustedVkTabSender(sender) {
  if (!isTrustedExtensionSender(sender) || !sender.tab) {
    return false;
  }
  return isSupportedVkUrl(sender.url || sender.tab.url || '');
}

function forbiddenResponse() {
  return { ok: false, code: 'FORBIDDEN', message: ERROR_MESSAGES.FORBIDDEN };
}

// --- Статусы в chrome.storage.local ------------------------------------------

function createStatusId(now) {
  statusCounter = (statusCounter + 1) % 100000;
  return `st-${now.toString(36)}-${statusCounter.toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function createStatusEntry(fields) {
  const now = Number.isFinite(fields.now) ? fields.now : Date.now();
  const state = STATUS_STATES.has(fields.state) ? fields.state : 'error';
  return {
    id: makeId(fields.id, now),
    downloadId: Number.isInteger(fields.downloadId) ? fields.downloadId : null,
    trackId: cleanMetaText(fields.trackId, 128) || null,
    artist: cleanMetaText(fields.artist, 120),
    title: cleanMetaText(fields.title, 160),
    filename: cleanMetaText(fields.filename, 200),
    state,
    code: fields.code ? cleanMetaText(fields.code, 64) : null,
    message: cleanMetaText(fields.message, 400) || ERROR_MESSAGES.UNKNOWN,
    createdAt: now,
    updatedAt: Number.isFinite(fields.updatedAt) && fields.updatedAt > 0 ? fields.updatedAt : now
  };
}

function makeId(candidate, now) {
  if (typeof candidate === 'string' && candidate.length > 0) {
    return cleanMetaText(candidate, 128) || createStatusId(now);
  }
  return createStatusId(now);
}

function normalizeStoredStatuses(raw) {
  if (!Array.isArray(raw)) {
    return [];
  }
  const result = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const createdAt = Number(item.createdAt);
    const safeCreatedAt = Number.isFinite(createdAt) && createdAt > 0 ? createdAt : Date.now();
    const updatedAt = Number(item.updatedAt);
    result.push(createStatusEntry({
      id: item.id,
      downloadId: item.downloadId,
      trackId: item.trackId,
      artist: item.artist,
      title: item.title,
      filename: item.filename,
      state: item.state,
      code: item.code,
      message: item.message,
      now: safeCreatedAt,
      updatedAt: Number.isFinite(updatedAt) && updatedAt > 0 ? updatedAt : safeCreatedAt
    }));
    if (result.length >= MAX_STATUSES) {
      break;
    }
  }
  return result;
}

function rebuildDownloadMap() {
  downloadToStatus.clear();
  if (!statuses) {
    return;
  }
  for (const entry of statuses) {
    if (Number.isInteger(entry.downloadId)) {
      downloadToStatus.set(entry.downloadId, entry.id);
    }
  }
}

function ensureLoaded() {
  if (statuses) {
    return Promise.resolve();
  }
  if (!loadPromise) {
    loadPromise = (async () => {
      try {
        const items = await chrome.storage.local.get({ vkdl_statuses: [] });
        statuses = normalizeStoredStatuses(items.vkdl_statuses);
      } catch (error) {
        statuses = [];
      }
      rebuildDownloadMap();
    })();
  }
  return loadPromise;
}

/**
 * Все изменения массива статусов выполняются последовательно,
 * чтобы параллельные скачивания и события onChanged не теряли записи.
 */
function enqueueMutation(task) {
  const run = mutationQueue.then(async () => {
    await ensureLoaded();
    return task();
  });
  mutationQueue = run.catch(() => {});
  return run;
}

async function persistStatuses() {
  try {
    await chrome.storage.local.set({ vkdl_statuses: statuses.slice(0, MAX_STATUSES) });
  } catch (error) {
    console.warn('VK Music Downloader: не удалось сохранить историю статусов.', error);
  }
}

function trimStatuses() {
  while (statuses.length > MAX_STATUSES) {
    const removed = statuses.pop();
    if (removed && Number.isInteger(removed.downloadId)) {
      const stillPresent = statuses.some((entry) => entry.downloadId === removed.downloadId);
      if (!stillPresent) {
        downloadToStatus.delete(removed.downloadId);
      }
    }
  }
}

async function appendStatus(entry) {
  return enqueueMutation(async () => {
    statuses.unshift(entry);
    if (Number.isInteger(entry.downloadId)) {
      downloadToStatus.set(entry.downloadId, entry.id);
    }
    trimStatuses();
    await persistStatuses();
    return entry;
  });
}

// --- Ошибки скачивания --------------------------------------------------------

function resolveDownloadError(rawCode) {
  const code = cleanMetaText(rawCode, 64).toUpperCase() || 'UNKNOWN';
  if (code === 'USER_CANCELED') {
    return { code, message: ERROR_MESSAGES.CANCELLED };
  }
  if (INTERRUPTED_CODES.has(code)) {
    return { code, message: ERROR_MESSAGES.INTERRUPTED };
  }
  if (code === 'FILE_NO_SPACE') {
    return { code: 'DISK_FULL', message: ERROR_MESSAGES.DISK_FULL };
  }
  if (code === 'FILE_ACCESS_DENIED') {
    return { code: 'PERMISSION', message: ERROR_MESSAGES.PERMISSION };
  }
  if (FILE_BLOCKED_CODES.has(code)) {
    return { code, message: ERROR_MESSAGES.FILE_BLOCKED };
  }
  if (SERVER_DENIED_CODES.has(code)) {
    return { code: 'SERVER_DENIED', message: ERROR_MESSAGES.SERVER_DENIED };
  }
  if (NETWORK_CODES.has(code)) {
    return { code: 'NETWORK', message: ERROR_MESSAGES.NETWORK };
  }
  if (FILE_ERROR_CODES.has(code)) {
    return { code: 'FILE_ERROR', message: ERROR_MESSAGES.FILE_ERROR };
  }
  return { code: 'UNKNOWN', message: ERROR_MESSAGES.UNKNOWN };
}

function mapStartError(rawError) {
  const message = cleanMetaText(rawError, 300);
  const lower = message.toLowerCase();
  if (lower.includes('permission') || lower.includes('denied') ||
      lower.includes('not allowed') || lower.includes('access')) {
    return { code: 'PERMISSION', message: ERROR_MESSAGES.PERMISSION };
  }
  if (lower.includes('filename') || lower.includes('file name')) {
    return { code: 'FILE_ERROR', message: ERROR_MESSAGES.FILE_ERROR };
  }
  if (lower.includes('network') || lower.includes('timeout')) {
    return { code: 'NETWORK', message: ERROR_MESSAGES.NETWORK };
  }
  if (lower.includes('url') || lower.includes('scheme') || lower.includes('invalid')) {
    return { code: 'INVALID_URL', message: ERROR_MESSAGES.INVALID_URL };
  }
  return { code: 'DOWNLOAD_START_FAILED', message: ERROR_MESSAGES.UNKNOWN };
}

// --- Скачивание ---------------------------------------------------------------

function startBrowserDownload(url, filename) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };

    try {
      chrome.downloads.download({
        url,
        filename,
        conflictAction: 'uniquify',
        saveAs: false
      }, (downloadId) => {
        const lastError = chrome.runtime.lastError;
        if (lastError) {
          finish({ ok: false, error: lastError.message || 'Unknown error' });
          return;
        }
        if (!Number.isInteger(downloadId)) {
          finish({ ok: false, error: 'Download id was not returned' });
          return;
        }
        finish({ ok: true, downloadId });
      });
    } catch (error) {
      finish({ ok: false, error: error && error.message ? error.message : String(error) });
    }
  });
}

function readTrackMeta(message) {
  return {
    trackId: cleanMetaText(message.trackId, 128) || null,
    artist: cleanMetaText(message.artist, 120),
    title: cleanMetaText(message.title, 160)
  };
}

async function handleDownloadTrack(message, sender) {
  if (!isTrustedVkTabSender(sender)) {
    return forbiddenResponse();
  }

  const meta = readTrackMeta(message);
  const validated = validateDownloadUrl(message.url);

  if (!validated.ok) {
    const entry = createStatusEntry({
      ...meta,
      state: 'error',
      code: validated.code,
      message: validated.message
    });
    await appendStatus(entry);
    return {
      ok: false,
      code: validated.code,
      message: validated.message,
      statusId: entry.id
    };
  }

  const fileExtension = resolveDownloadFileExtension(message.fileExtension, validated.url);
  const filename = buildDownloadFilename(meta.artist, meta.title, fileExtension);
  const started = await startBrowserDownload(validated.url, filename);

  if (!started.ok) {
    const mapped = mapStartError(started.error);
    const entry = createStatusEntry({
      ...meta,
      filename,
      state: 'error',
      code: mapped.code,
      message: mapped.message
    });
    await appendStatus(entry);
    return {
      ok: false,
      code: mapped.code,
      message: mapped.message,
      statusId: entry.id
    };
  }

  const entry = createStatusEntry({
    ...meta,
    downloadId: started.downloadId,
    filename,
    state: 'in_progress',
    code: null,
    message: 'Скачивание началось.'
  });
  await appendStatus(entry);

  return {
    ok: true,
    downloadId: started.downloadId,
    statusId: entry.id,
    filename,
    message: 'Скачивание началось.'
  };
}

async function handleReportTrackError(message, sender) {
  if (!isTrustedVkTabSender(sender)) {
    return forbiddenResponse();
  }

  const meta = readTrackMeta(message);
  const rawCode = typeof message.code === 'string' ? message.code.slice(0, 64) : '';
  let code = 'UNKNOWN';
  let text = ERROR_MESSAGES.UNKNOWN;

  if (rawCode === 'NO_URL') {
    code = 'NO_URL';
    text = ERROR_MESSAGES.NO_URL;
  } else if (rawCode === 'TRACK_UNAVAILABLE' || rawCode === 'PAGE_CHANGED') {
    code = 'PAGE_CHANGED';
    text = ERROR_MESSAGES.PAGE_CHANGED;
  }

  const entry = createStatusEntry({
    ...meta,
    state: 'error',
    code,
    message: text
  });
  await appendStatus(entry);
  return { ok: true, statusId: entry.id };
}

/**
 * Обновляет статус по событиям браузера о ходе скачивания.
 * В историю попадает только имя файла (basename), без полного пути.
 */
function handleDownloadChanged(delta) {
  if (!delta || !Number.isInteger(delta.id)) {
    return;
  }
  const stateChange = delta.state && typeof delta.state.current === 'string'
    ? delta.state.current
    : null;
  const errorChange = delta.error && typeof delta.error.current === 'string'
    ? delta.error.current
    : null;
  const filenameChange = delta.filename && typeof delta.filename.current === 'string'
    ? delta.filename.current
    : null;

  if (!stateChange && !errorChange && !filenameChange) {
    return;
  }

  enqueueMutation(async () => {
    const statusId = downloadToStatus.get(delta.id);
    if (!statusId) {
      return;
    }
    const status = statuses.find((entry) => entry.id === statusId);
    if (!status) {
      return;
    }

    let changed = false;

    if (filenameChange) {
      const pathParts = filenameChange.split(/[\\/]/);
      const baseName = cleanMetaText(pathParts[pathParts.length - 1] || '', 200);
      if (baseName && status.filename !== baseName) {
        status.filename = baseName;
        changed = true;
      }
    }

    if (stateChange === 'complete') {
      if (status.state !== 'done') {
        status.state = 'done';
        status.code = null;
        status.message = 'Файл сохранён в папку загрузок.';
        status.updatedAt = Date.now();
        changed = true;
      }
    } else if (errorChange || stateChange === 'interrupted') {
      // События state=interrupted и error могут прийти разными сообщениями;
      // при появлении кода ошибки уточняем сообщение.
      if (status.state !== 'error' || errorChange) {
        const mapped = resolveDownloadError(errorChange || 'UNKNOWN');
        status.state = 'error';
        status.code = mapped.code;
        status.message = mapped.message;
        status.updatedAt = Date.now();
        changed = true;
      }
    }

    if (changed) {
      await persistStatuses();
    }
  }).catch(() => {});
}

// --- Сообщения popup и content script ----------------------------------------

async function handleGetState(sender) {
  if (!isExtensionPageSender(sender)) {
    return forbiddenResponse();
  }
  await ensureLoaded();
  let enabled = true;
  try {
    const items = await chrome.storage.local.get({ vkdl_enabled: true });
    enabled = items.vkdl_enabled !== false;
  } catch (error) {
    enabled = true;
  }
  return {
    ok: true,
    enabled,
    statuses: statuses.map((entry) => ({ ...entry }))
  };
}

async function handleClearStatuses(sender) {
  if (!isExtensionPageSender(sender)) {
    return forbiddenResponse();
  }
  return enqueueMutation(async () => {
    statuses = [];
    downloadToStatus.clear();
    await persistStatuses();
    return { ok: true };
  });
}

async function handleEnsureContentScript(message, sender) {
  if (!isExtensionPageSender(sender)) {
    return forbiddenResponse();
  }
  const tabId = message.tabId;
  if (!Number.isInteger(tabId) || tabId < 0) {
    return { ok: false, code: 'BAD_TAB', message: 'Не удалось определить активную вкладку.' };
  }

  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch (error) {
    return { ok: false, code: 'NO_TAB', message: 'Вкладка недоступна. Обновите страницу и повторите.' };
  }

  const url = (tab && (tab.url || tab.pendingUrl)) || '';
  if (!isSupportedVkUrl(url)) {
    return {
      ok: false,
      code: 'UNSUPPORTED_PAGE',
      message: 'Откройте страницу VK Музыки (vk.com, vk.ru, music.vk.com или music.vk.ru).'
    };
  }

  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: false },
      files: ['vk-page-bridge.js'],
      world: 'MAIN'
    });
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: false },
      files: ['vk-adapter.js', 'content.js'],
      world: 'ISOLATED'
    });
    await chrome.scripting.insertCSS({
      target: { tabId, allFrames: false },
      files: ['styles.css']
    });
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      code: 'INJECTION_FAILED',
      message: 'Не удалось подключиться к странице. Обновите вкладку (F5) и попробуйте снова.'
    };
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== 'object' || typeof message.type !== 'string') {
    return false;
  }

  let task;
  switch (message.type) {
    case 'GET_STATE':
      task = handleGetState(sender);
      break;
    case 'CLEAR_STATUSES':
      task = handleClearStatuses(sender);
      break;
    case 'ENSURE_CONTENT_SCRIPT':
      task = handleEnsureContentScript(message, sender);
      break;
    case 'DOWNLOAD_TRACK':
      task = handleDownloadTrack(message, sender);
      break;
    case 'REPORT_TRACK_ERROR':
      task = handleReportTrackError(message, sender);
      break;
    default:
      return false;
  }

  Promise.resolve(task)
    .then((response) => sendResponse(response))
    .catch(() => {
      sendResponse({
        ok: false,
        code: 'INTERNAL_ERROR',
        message: 'Внутренняя ошибка расширения. Повторите попытку.'
      });
    });
  return true;
});

chrome.downloads.onChanged.addListener(handleDownloadChanged);

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.get(['vkdl_enabled'])
    .then((items) => {
      if (typeof items.vkdl_enabled !== 'boolean') {
        return chrome.storage.local.set({ vkdl_enabled: true });
      }
      return undefined;
    })
    .catch(() => {});
});
