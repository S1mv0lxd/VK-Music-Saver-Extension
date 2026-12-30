/*
 * VK Music Downloader — мост страницы (world: MAIN).
 *
 * Назначение:
 *  - наблюдать только за медиа-URL, которые сама страница VK Music использует
 *    для воспроизведения:
 *      · HTMLMediaElement (src / setAttribute / play / load);
 *      · ресурсы, которые плеер запрашивает через fetch (PerformanceObserver),
 *        включая DASH-манифесты нового плеера VK Музыки;
 *  - связать URL с треком, по которому пользователь кликнул в списке;
 *  - передать эти сведения изолированному content script через CustomEvent.
 *
 * Для нового DASH-плеера мост пассивно читает записи resource timing
 * (PerformanceObserver), находит запрошенный страницей DASH-манифест (MPD),
 * читает его тем же GET-запросом и берёт подписанный BaseURL выбранного
 * Representation без каких-либо изменений: по этому адресу CDN отдаёт полный
 * fMP4-файл (audio/mp4, AAC). Подписи, параметры запросов и содержимое
 * ответов не изменяются; size-bytes из манифеста используется только для
 * проверки разумного размера файла.
 *
 * Чего здесь намеренно НЕТ:
 *  - изменения запросов/ответов страницы, перехвата трафика браузера (webRequest),
 *    хуков fetch/XMLHttpRequest;
 *  - вызовов API VK, расшифровки/подделки подписей ссылок, обхода DRM;
 *  - изменения поведения медиаэлементов, кроме безопасного наблюдения.
 */
(() => {
  'use strict';

  const INSTALL_FLAG = '__vkMusicDownloaderPageBridgeV1__';
  if (window[INSTALL_FLAG]) {
    return;
  }
  try {
    Object.defineProperty(window, INSTALL_FLAG, {
      value: true,
      configurable: false,
      enumerable: false,
      writable: false
    });
  } catch (error) {
    window[INSTALL_FLAG] = true;
  }

  const EVENT_CAPTURED = 'vk-music-downloader:media-captured';
  const EVENT_REQUEST = 'vk-music-downloader:request-snapshot';
  const EVENT_SNAPSHOT = 'vk-music-downloader:snapshot';
  const TRACK_SELECTOR = '[data-audio-id], [data-full-id], [data-track-id]';
  const IGNORE_CLICK_SELECTOR = '[data-vkdl-action], [data-vkdl-ui], .vkdl-download-btn';
  const BLOCKED_MEDIA_EXTENSIONS = /\.(?:m3u8|mpd|ts|m4s)$/i;
  // Служебные звуки интерфейса VK (/mp3/bb1.mp3 и т. п.) — не аудио треков.
  const VK_SERVICE_SOUND_PATH = /^\/mp3\/bb\d+\.mp3$/i;
  const VK_HOST_PATTERN = /(?:^|\.)vk\.(?:com|ru)$/i;
  // Аудио-CDN VK (DASH/fMP4): ok4-14.vkuser.net и т. п.
  const AUDIO_CDN_HOST_PATTERN = /^ok\d+-\d+\.vkuser\.net$/i;
  // Манифест DASH, который плеер запрашивает перед воспроизведением трека.
  const DASH_MANIFEST_TYPE = '6';
  const DASH_FILE_EXTENSION = 'm4a';
  const MAX_URL_LENGTH = 8192;
  // Сколько ждём манифест после доверенного клика по строке трека.
  const DASH_MANIFEST_CLICK_TTL_MS = 10000;
  // Запрос манифеста не может стартовать заметно раньше клика, но может
  // попасть в очередь наблюдателя чуть раньше события click (mousedown → click).
  const DASH_CLICK_START_SLACK_MS = 250;
  const DASH_FETCH_TIMEOUT_MS = 8000;
  const MAX_MANIFEST_BYTES = 256 * 1024;
  // Разумный предел размера одного трека (защита от подмены манифеста).
  const MAX_MEDIA_BYTES = 300 * 1024 * 1024;
  const MAX_TRACK_RECORDS = 60;
  const RECORD_TTL_MS = 20 * 60 * 1000;
  const CLICK_TTL_MS = 15000;

  /** @type {Map<string, {trackId: string|null, url: string, capturedAt: number, fileExtension?: string}>} */
  const recordsByTrack = new Map();
  /** @type {{trackId: string|null, url: string, capturedAt: number, fileExtension?: string}|null} */
  let lastDirectRecord = null;
  /** @type {{trackId: string, at: number, perfAt: number}|null} */
  let pendingClick = null;
  /** @type {PerformanceObserver|null} */
  let resourceObserver = null;

  function cleanTrackId(value) {
    if (typeof value !== 'string') {
      return null;
    }
    const trimmed = value.trim().slice(0, 128);
    return trimmed || null;
  }

  /**
   * Проверяет, что URL — прямой HTTPS-адрес медиафайла, а не blob/data,
   * не HLS/DASH-манифест и не служебная замаскированная ссылка VK.
   */
  function normalizeMediaUrl(rawValue) {
    if (typeof rawValue !== 'string') {
      return null;
    }
    const value = rawValue.trim();
    if (!value || value.length > 8192 || /^[#?]/.test(value)) {
      return null;
    }
    if (/^(?:blob|data|javascript|file|filesystem):/i.test(value)) {
      return null;
    }
    if (value.toLowerCase().includes('audio_api_unavailable')) {
      return null;
    }

    let parsed;
    try {
      parsed = new URL(value, window.location.href);
    } catch (error) {
      return null;
    }
    if (parsed.protocol !== 'https:') {
      return null;
    }
    if (parsed.username || parsed.password) {
      return null;
    }

    let pathname = parsed.pathname || '';
    try {
      pathname = decodeURIComponent(pathname);
    } catch (error) {
      // Оставляем исходный pathname, если декодирование не удалось.
    }
    if (BLOCKED_MEDIA_EXTENSIONS.test(pathname)) {
      return null;
    }
    if (VK_SERVICE_SOUND_PATH.test(pathname) && VK_HOST_PATTERN.test(parsed.hostname)) {
      return null;
    }
    return parsed.href;
  }

  function pruneRecords() {
    const cutoff = Date.now() - RECORD_TTL_MS;
    for (const [trackId, record] of recordsByTrack) {
      if (!record || record.capturedAt < cutoff) {
        recordsByTrack.delete(trackId);
      }
    }
    while (recordsByTrack.size > MAX_TRACK_RECORDS) {
      const oldestKey = recordsByTrack.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      recordsByTrack.delete(oldestKey);
    }
  }

  function serializeRecord(record) {
    if (!record) {
      return null;
    }
    const serialized = {
      trackId: record.trackId || null,
      url: record.url,
      capturedAt: record.capturedAt
    };
    if (record.fileExtension) {
      serialized.fileExtension = record.fileExtension;
    }
    return serialized;
  }

  function emitCaptured(record) {
    try {
      const detail = {
        v: 1,
        trackId: record.trackId || null,
        url: record.url,
        capturedAt: record.capturedAt
      };
      if (record.fileExtension) {
        detail.fileExtension = record.fileExtension;
      }
      document.dispatchEvent(new CustomEvent(EVENT_CAPTURED, {
        detail: JSON.stringify(detail)
      }));
    } catch (error) {
      // Событие не должно влиять на воспроизведение или работу страницы.
    }
  }

  /**
   * Запоминает прямой URL, который страница сама присвоила аудиоэлементу.
   * Если незадолго до этого пользователь кликнул по строке трека, URL
   * связывается с идентификатором этого трека.
   */
  function recordMediaUrl(rawUrl) {
    const url = normalizeMediaUrl(rawUrl);
    if (!url) {
      return;
    }

    const now = Date.now();
    let trackId = null;

    if (pendingClick) {
      if (now - pendingClick.at <= CLICK_TTL_MS) {
        trackId = pendingClick.trackId;
      }
      pendingClick = null;
    }

    // Повторные вызовы для того же URL (src + play + load) не создают спам.
    if (!trackId && lastDirectRecord &&
        lastDirectRecord.url === url &&
        now - lastDirectRecord.capturedAt < 1500) {
      return;
    }

    /** @type {{trackId: string|null, url: string, capturedAt: number}} */
    const record = {
      trackId,
      url,
      capturedAt: now
    };

    if (trackId) {
      recordsByTrack.delete(trackId);
      recordsByTrack.set(trackId, record);
      pruneRecords();
    }
    lastDirectRecord = record;
    emitCaptured(record);
  }

  /**
   * Запоминает URL полного аудиофайла, полученный из DASH-манифеста,
   * который страница запросила для трека trackId.
   */
  function recordDashMedia(trackId, rawUrl, fileExtension) {
    const cleanId = cleanTrackId(trackId);
    if (!cleanId) {
      return;
    }
    const url = normalizeMediaUrl(rawUrl);
    if (!url) {
      return;
    }
    // Повторное чтение манифеста по новому клику обновляет время записи,
    // даже если URL тот же: подпись подтверждена страницей заново.
    const now = Date.now();
    /** @type {{trackId: string, url: string, capturedAt: number, fileExtension: string}} */
    const record = {
      trackId: cleanId,
      url,
      capturedAt: now,
      fileExtension: fileExtension || DASH_FILE_EXTENSION
    };
    recordsByTrack.delete(cleanId);
    recordsByTrack.set(cleanId, record);
    pruneRecords();
    lastDirectRecord = record;
    emitCaptured(record);
  }

  /**
   * URL манифеста DASH, который плеер VK Музыки запрашивает через fetch
   * (type=6 на аудио-CDN). Используется только для чтения подписанного
   * BaseURL и размера файла; подписи не изменяются.
   */
  function isDashManifestUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || rawUrl.length > MAX_URL_LENGTH) {
      return false;
    }
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch (error) {
      return false;
    }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
      return false;
    }
    if (!AUDIO_CDN_HOST_PATTERN.test(parsed.hostname)) {
      return false;
    }
    if (parsed.pathname !== '/' && parsed.pathname !== '') {
      return false;
    }
    return parsed.searchParams.get('type') === DASH_MANIFEST_TYPE;
  }

  /**
   * Разбирает MPD и выбирает Representation с наибольшим bandwidth.
   * Возвращает подписанный BaseURL из манифеста без изменений: по нему CDN
   * отдаёт полный fMP4-файл (audio/mp4, AAC). Параметры подписи и запроса
   * не добавляются, не удаляются и не изменяются; size-bytes нужен только
   * для проверки разумного размера файла.
   */
  function parseDashManifest(xml, manifestUrl) {
    if (typeof xml !== 'string' || !xml || xml.length > MAX_MANIFEST_BYTES) {
      return null;
    }
    let doc;
    try {
      doc = new DOMParser().parseFromString(xml, 'application/xml');
    } catch (error) {
      return null;
    }
    if (!doc || doc.getElementsByTagName('parsererror').length > 0) {
      return null;
    }
    const root = doc.documentElement;
    if (!root || root.localName !== 'MPD') {
      return null;
    }

    const representations = doc.getElementsByTagNameNS('*', 'Representation');
    let best = null;
    for (const representation of representations) {
      const baseNode = representation.getElementsByTagNameNS('*', 'BaseURL')[0];
      const rawBase = baseNode && baseNode.textContent ? baseNode.textContent.trim() : '';
      if (!rawBase) {
        continue;
      }
      let base;
      try {
        base = new URL(rawBase, manifestUrl);
      } catch (error) {
        continue;
      }
      if (base.protocol !== 'https:' || base.username || base.password) {
        continue;
      }
      if (!AUDIO_CDN_HOST_PATTERN.test(base.hostname)) {
        continue;
      }
      if (base.searchParams.has('bytes')) {
        continue;
      }
      if (base.href.length > MAX_URL_LENGTH) {
        continue;
      }

      let size = 0;
      for (const property of representation.getElementsByTagNameNS('*', 'SupplementalProperty')) {
        const scheme = String(property.getAttribute('schemeIdUri') || '');
        if (!/size-bytes$/i.test(scheme)) {
          continue;
        }
        const value = Number(property.getAttribute('value'));
        if (Number.isInteger(value) && value > 0) {
          size = value;
        }
        break;
      }
      if (size > MAX_MEDIA_BYTES) {
        continue;
      }

      const bandwidth = Number(representation.getAttribute('bandwidth')) || 0;
      if (!best || bandwidth > best.bandwidth || (bandwidth === best.bandwidth && size > best.size)) {
        best = { url: base.href, bandwidth, size };
      }
    }
    if (!best) {
      return null;
    }
    const normalized = normalizeMediaUrl(best.url);
    if (!normalized) {
      return null;
    }
    return { url: normalized, fileExtension: DASH_FILE_EXTENSION };
  }

  /**
   * Читает манифест по уже запрошенному страницей URL (без изменения запроса)
   * и сохраняет URL полного файла для трека.
   */
  async function loadDashManifest(manifestUrl, trackId) {
    let controller = null;
    let timer = null;
    try {
      if (typeof AbortController === 'function') {
        controller = new AbortController();
        timer = window.setTimeout(() => {
          try {
            controller.abort();
          } catch (error) {
            // Таймаут не должен влиять на страницу.
          }
        }, DASH_FETCH_TIMEOUT_MS);
      }
      const request = { method: 'GET', credentials: 'omit' };
      if (controller) {
        request.signal = controller.signal;
      }
      const response = await window.fetch(manifestUrl, request);
      if (!response || !response.ok) {
        return;
      }
      const headers = response.headers;
      const contentType = String(headers && headers.get ? headers.get('content-type') : '').toLowerCase();
      if (contentType.includes('html')) {
        return;
      }
      const contentLength = Number(headers && headers.get ? headers.get('content-length') : NaN);
      if (Number.isFinite(contentLength) && contentLength > MAX_MANIFEST_BYTES) {
        return;
      }
      const xml = await response.text();
      const parsed = parseDashManifest(xml, manifestUrl);
      if (parsed) {
        recordDashMedia(trackId, parsed.url, parsed.fileExtension);
      }
    } catch (error) {
      // Манифест недоступен — просто не записываем URL.
    } finally {
      if (timer !== null) {
        window.clearTimeout(timer);
      }
    }
  }

  /**
   * Манифест связывается только с последним доверенным кликом по строке трека.
   * Один клик даёт не более одного чтения: после совпадения клик сбрасывается,
   * поэтому повторные записи ресурса и манифесты других запросов игнорируются.
   * Если чтение не удалось, пользователь просто повторяет клик.
   */
  function handleResourceEntry(entry) {
    if (!entry || typeof entry.name !== 'string') {
      return;
    }
    const manifestUrl = entry.name;
    if (!isDashManifestUrl(manifestUrl)) {
      return;
    }
    const click = pendingClick;
    if (!click || Date.now() - click.at > DASH_MANIFEST_CLICK_TTL_MS) {
      return;
    }
    // Манифест, запрошенный до клика по этой строке, относится к другому треку.
    const startTime = Number(entry.startTime);
    if (Number.isFinite(startTime) && startTime < click.perfAt - DASH_CLICK_START_SLACK_MS) {
      return;
    }
    pendingClick = null;
    loadDashManifest(manifestUrl, click.trackId).catch(() => {});
  }

  /**
   * Наблюдение за ресурсами страницы через PerformanceObserver (только чтение).
   * Новый плеер VK Музыки запрашивает аудио из Service Worker, поэтому
   * перехват window.fetch его не видит, а записи resource timing — видит.
   * PerformanceObserver получает записи даже при переполненном буфере.
   */
  function installResourceObserver() {
    if (typeof window.PerformanceObserver !== 'function') {
      return;
    }
    try {
      // Ссылка на наблюдатель хранится в области видимости моста, чтобы его
      // не собрал сборщик мусора, пока живы обработчики страницы.
      resourceObserver = new window.PerformanceObserver((list) => {
        let entries;
        try {
          entries = list.getEntries();
        } catch (error) {
          return;
        }
        for (const entry of entries) {
          try {
            handleResourceEntry(entry);
          } catch (error) {
            // Наблюдение не должно влиять на воспроизведение.
          }
        }
      });
      try {
        resourceObserver.observe({ type: 'resource' });
      } catch (error) {
        resourceObserver.observe({ entryTypes: ['resource'] });
      }
    } catch (error) {
      resourceObserver = null;
      // Без PerformanceObserver остаётся наблюдение за HTMLMediaElement.
    }
  }

  function readTrackIdFromTarget(target) {
    if (!(target instanceof Element)) {
      return null;
    }
    const row = target.closest(TRACK_SELECTOR);
    if (!row) {
      return null;
    }
    return cleanTrackId(
      row.getAttribute('data-audio-id') ||
      row.getAttribute('data-full-id') ||
      row.getAttribute('data-track-id')
    );
  }

  /** Время события в той же шкале, что и startTime записей resource timing. */
  function readEventTime(event) {
    if (typeof event.timeStamp === 'number' && Number.isFinite(event.timeStamp)) {
      return event.timeStamp;
    }
    return window.performance.now();
  }

  function handleDocumentClick(event) {
    if (!event.isTrusted) {
      return;
    }
    const target = event.target;
    if (!(target instanceof Element)) {
      pendingClick = null;
      return;
    }
    // Клики по нашим кнопкам и уведомлениям не должны менять ожидаемый трек.
    if (target.closest(IGNORE_CLICK_SELECTOR)) {
      return;
    }
    const trackId = readTrackIdFromTarget(target);
    if (trackId) {
      pendingClick = { trackId, at: Date.now(), perfAt: readEventTime(event) };
    } else {
      pendingClick = null;
    }
  }

  function installMediaHooks() {
    const MediaElementPrototype = window.HTMLMediaElement && window.HTMLMediaElement.prototype;
    if (!MediaElementPrototype) {
      return;
    }

    // 1. Свойство src (основной путь большинства плееров).
    try {
      const srcDescriptor = Object.getOwnPropertyDescriptor(MediaElementPrototype, 'src');
      if (srcDescriptor && typeof srcDescriptor.get === 'function' && typeof srcDescriptor.set === 'function') {
        Object.defineProperty(MediaElementPrototype, 'src', {
          configurable: true,
          enumerable: srcDescriptor.enumerable,
          get: function getSrc() {
            return srcDescriptor.get.call(this);
          },
          set: function setSrc(value) {
            try {
              if (this instanceof window.HTMLAudioElement) {
                recordMediaUrl(typeof value === 'string' ? value : String(value));
              }
            } catch (error) {
              // Ошибка наблюдения не должна ломать установку src.
            }
            return srcDescriptor.set.call(this, value);
          }
        });
      }
    } catch (error) {
      // Если свойство нельзя переопределить, остаются другие точки наблюдения.
    }

    // 2. setAttribute('src', ...).
    try {
      const originalSetAttribute = MediaElementPrototype.setAttribute;
      if (typeof originalSetAttribute === 'function') {
        MediaElementPrototype.setAttribute = function patchedSetAttribute(name, value) {
          try {
            if (this instanceof window.HTMLAudioElement &&
                String(name).toLowerCase() === 'src') {
              recordMediaUrl(String(value));
            }
          } catch (error) {
            // Ничего не делаем: вызов исходного метода важен для страницы.
          }
          return originalSetAttribute.call(this, name, value);
        };
      }
    } catch (error) {
      // Пропускаем необязательную точку наблюдения.
    }

    // 3. play() — на случай, если URL был передан в конструктор new Audio(url).
    try {
      const originalPlay = MediaElementPrototype.play;
      if (typeof originalPlay === 'function') {
        MediaElementPrototype.play = function patchedPlay() {
          try {
            if (this instanceof window.HTMLAudioElement) {
              recordMediaUrl(this.currentSrc || this.src);
            }
          } catch (error) {
            // Не мешаем воспроизведению.
          }
          return originalPlay.apply(this, arguments);
        };
      }
    } catch (error) {
      // Пропускаем необязательную точку наблюдения.
    }

    // 4. load() — вызывает загрузку уже установленного прямого URL.
    try {
      const originalLoad = MediaElementPrototype.load;
      if (typeof originalLoad === 'function') {
        MediaElementPrototype.load = function patchedLoad() {
          try {
            if (this instanceof window.HTMLAudioElement) {
              recordMediaUrl(this.currentSrc || this.src);
            }
          } catch (error) {
            // Не мешаем загрузке.
          }
          return originalLoad.apply(this, arguments);
        };
      }
    } catch (error) {
      // Пропускаем необязательную точку наблюдения.
    }
  }

  function handleSnapshotRequest(event) {
    let payload;
    try {
      payload = JSON.parse(event.detail);
    } catch (error) {
      return;
    }
    if (!payload || payload.v !== 1 || typeof payload.requestId !== 'string') {
      return;
    }
    const requestId = payload.requestId.slice(0, 128);
    pruneRecords();
    const byTrack = [];
    for (const record of recordsByTrack.values()) {
      byTrack.push(serializeRecord(record));
    }
    try {
      document.dispatchEvent(new CustomEvent(EVENT_SNAPSHOT, {
        detail: JSON.stringify({
          v: 1,
          requestId,
          lastDirect: serializeRecord(lastDirectRecord),
          byTrack
        })
      }));
    } catch (error) {
      // Ответ на запрос — вспомогательный канал, ошибка не критична.
    }
  }

  installMediaHooks();
  installResourceObserver();
  document.addEventListener('click', handleDocumentClick, true);
  document.addEventListener(EVENT_REQUEST, handleSnapshotRequest, false);
})();
