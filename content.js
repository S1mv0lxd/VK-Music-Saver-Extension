/*
 * VK Music Downloader — content script (world: ISOLATED).
 *
 * Отвечает за:
 *  - добавление кнопки «Скачать» рядом с треками и защиту от повторов;
 *  - наблюдение за динамическими списками через MutationObserver;
 *  - получение легального URL через адаптер и page bridge;
 *  - отправку команды скачивания в background service worker;
 *  - уведомления и пакетное скачивание видимых треков.
 */
(() => {
  'use strict';

  const adapter = window.VKMusicDownloaderAdapter;

  // Если адаптер не загрузился, не ломаем страницу и честно сообщаем об ошибке в popup.
  if (!adapter) {
    try {
      chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
        if (message && message.type === 'PING') {
          sendResponse({
            ok: false,
            code: 'ADAPTER_MISSING',
            message: 'Не удалось загрузить адаптер расширения. Переустановите расширение.'
          });
        } else if (message && message.type === 'START_BATCH_DOWNLOAD') {
          sendResponse({
            ok: false,
            code: 'ADAPTER_MISSING',
            message: 'Не удалось загрузить адаптер расширения. Переустановите расширение.'
          });
        }
        return false;
      });
    } catch (error) {
      // Контекст расширения недоступен — остаётся только ничего не делать.
    }
    return;
  }

  // Защита от повторного запуска content script в одном isolated world
  // (например, после ручной повторной инъекции из popup).
  const CONTENT_FLAG = '__vkMusicDownloaderContentV1__';
  if (window[CONTENT_FLAG]) {
    return;
  }
  try {
    Object.defineProperty(window, CONTENT_FLAG, {
      value: true,
      configurable: false,
      enumerable: false,
      writable: false
    });
  } catch (error) {
    window[CONTENT_FLAG] = true;
  }

  const INSTANCE_ID = `vkdl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const EVENTS = {
    captured: 'vk-music-downloader:media-captured',
    request: 'vk-music-downloader:request-snapshot',
    snapshot: 'vk-music-downloader:snapshot'
  };
  const BRIDGE_URL_TTL_MS = 20 * 60 * 1000;
  const MAX_BRIDGE_RECORDS = 60;
  const MAX_BATCH_ROWS = 30;
  const BATCH_DELAY_MS = 350;
  const SNAPSHOT_TIMEOUT_MS = 80;
  // Ссылка трека, запущенного только что, появляется через доли секунды после клика.
  const NO_URL_RETRY_COUNT = 4;
  const NO_URL_RETRY_DELAY_MS = 300;

  const NO_URL_MESSAGE = 'Этот трек нельзя скачать: страница не предоставила прямую ссылку на аудиофайл.';
  const NO_URL_HINT = 'Включите трек в плеере VK и повторите.';
  const NO_URL_SINGLE_HINT = `${NO_URL_MESSAGE} ${NO_URL_HINT}`;
  const RUNTIME_ERROR_MESSAGE = 'Не удалось связаться с расширением. Обновите страницу и повторите.';

  const BUTTON_LABELS = {
    idle: 'Скачать',
    loading: 'Скачать',
    done: 'Готово',
    error: 'Ошибка'
  };

  const state = {
    enabled: true,
    observer: null,
    scanTimer: null,
    bridgeByTrack: new Map(),
    bridgeLastDirect: null,
    pendingSnapshots: new Map(),
    batchInProgress: false,
    toastTimer: null
  };

  /** @type {WeakMap<Element, object>} */
  const buttonInfo = new WeakMap();
  /** @type {WeakMap<Element, number>} */
  const buttonResetTimers = new WeakMap();

  // --- Page bridge: приём и запрос захваченных медиа-URL ----------------------

  function normalizeBridgeFileExtension(value) {
    if (typeof value !== 'string') {
      return null;
    }
    const cleaned = value.trim().toLowerCase().replace(/^\.+/, '');
    return cleaned === 'mp3' || cleaned === 'm4a' ? cleaned : null;
  }

  function toBridgeRecord(raw) {
    if (!raw || typeof raw !== 'object') {
      return null;
    }
    const url = adapter.normalizeAllowedMediaUrl(raw.url);
    const capturedAt = Number(raw.capturedAt);
    const now = Date.now();
    if (!url || !Number.isFinite(capturedAt)) {
      return null;
    }
    if (capturedAt > now + 60000 || now - capturedAt > BRIDGE_URL_TTL_MS) {
      return null;
    }
    let trackId = null;
    if (typeof raw.trackId === 'string' && raw.trackId.trim()) {
      trackId = raw.trackId.trim().slice(0, 128);
    }
    const record = { trackId, url, capturedAt };
    const fileExtension = normalizeBridgeFileExtension(raw.fileExtension);
    if (fileExtension) {
      record.fileExtension = fileExtension;
    }
    return record;
  }

  function pruneBridgeCache() {
    const cutoff = Date.now() - BRIDGE_URL_TTL_MS;
    for (const [trackId, record] of state.bridgeByTrack) {
      if (!record || record.capturedAt < cutoff) {
        state.bridgeByTrack.delete(trackId);
      }
    }
    while (state.bridgeByTrack.size > MAX_BRIDGE_RECORDS) {
      const oldestKey = state.bridgeByTrack.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      state.bridgeByTrack.delete(oldestKey);
    }
    if (state.bridgeLastDirect && state.bridgeLastDirect.capturedAt < cutoff) {
      state.bridgeLastDirect = null;
    }
  }

  function mergeBridgeRecord(record) {
    if (!record) {
      return;
    }
    if (record.trackId) {
      state.bridgeByTrack.delete(record.trackId);
      state.bridgeByTrack.set(record.trackId, record);
      pruneBridgeCache();
    }
    if (!state.bridgeLastDirect || record.capturedAt >= state.bridgeLastDirect.capturedAt) {
      state.bridgeLastDirect = record;
    }
  }

  function getCachedBridgeSnapshot() {
    return {
      byTrack: new Map(state.bridgeByTrack),
      lastDirect: state.bridgeLastDirect
    };
  }

  function parseEventDetail(event) {
    if (!event || typeof event.detail !== 'string') {
      return null;
    }
    try {
      return JSON.parse(event.detail);
    } catch (error) {
      return null;
    }
  }

  function registerBridgeEvents() {
    document.addEventListener(EVENTS.captured, (event) => {
      const payload = parseEventDetail(event);
      if (!payload || payload.v !== 1) {
        return;
      }
      mergeBridgeRecord(toBridgeRecord(payload));
    });

    document.addEventListener(EVENTS.snapshot, (event) => {
      const payload = parseEventDetail(event);
      if (!payload || payload.v !== 1 || typeof payload.requestId !== 'string') {
        return;
      }
      const pending = state.pendingSnapshots.get(payload.requestId);
      if (!pending) {
        return;
      }
      state.pendingSnapshots.delete(payload.requestId);
      if (payload.lastDirect) {
        mergeBridgeRecord(toBridgeRecord(payload.lastDirect));
      }
      if (Array.isArray(payload.byTrack)) {
        for (const item of payload.byTrack) {
          mergeBridgeRecord(toBridgeRecord(item));
        }
      }
      pending.resolve(getCachedBridgeSnapshot());
    });
  }

  function requestBridgeSnapshot() {
    return new Promise((resolve) => {
      const requestId = `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      let settled = false;

      const finish = () => {
        if (settled) {
          return;
        }
        settled = true;
        state.pendingSnapshots.delete(requestId);
        resolve(getCachedBridgeSnapshot());
      };

      state.pendingSnapshots.set(requestId, {
        resolve: (snapshot) => {
          if (settled) {
            return;
          }
          settled = true;
          resolve(snapshot);
        }
      });

      window.setTimeout(finish, SNAPSHOT_TIMEOUT_MS);

      try {
        document.dispatchEvent(new CustomEvent(EVENTS.request, {
          detail: JSON.stringify({ v: 1, requestId })
        }));
      } catch (error) {
        finish();
      }
    });
  }

  // --- Уведомления на странице -------------------------------------------------

  function ensureToastRegion() {
    let region = document.getElementById('vkdl-toast-region');
    if (region) {
      return region;
    }
    region = document.createElement('div');
    region.id = 'vkdl-toast-region';
    region.className = 'vkdl-toast-region';
    region.setAttribute('data-vkdl-ui', 'toast');
    region.setAttribute('role', 'status');
    region.setAttribute('aria-live', 'polite');
    (document.body || document.documentElement).appendChild(region);
    return region;
  }

  function clearToast() {
    if (state.toastTimer !== null) {
      window.clearTimeout(state.toastTimer);
      state.toastTimer = null;
    }
    const region = document.getElementById('vkdl-toast-region');
    if (region) {
      region.replaceChildren();
    }
  }

  function showToast(message, type = 'info', duration = 4500) {
    if (!document.body) {
      return;
    }
    clearToast();
    const region = ensureToastRegion();
    const toast = document.createElement('div');
    toast.className = `vkdl-toast vkdl-toast--${type}`;
    toast.dataset.type = type;
    toast.textContent = String(message || '').slice(0, 700);
    region.appendChild(toast);

    if (duration > 0) {
      state.toastTimer = window.setTimeout(() => {
        state.toastTimer = null;
        if (toast.isConnected) {
          toast.remove();
        }
      }, duration);
    }
  }

  function updateToast(message, type = 'info') {
    const region = document.getElementById('vkdl-toast-region');
    const toast = region ? region.querySelector('.vkdl-toast') : null;
    if (!toast) {
      showToast(message, type, 0);
      return;
    }
    toast.className = `vkdl-toast vkdl-toast--${type}`;
    toast.dataset.type = type;
    toast.textContent = String(message || '').slice(0, 700);
  }

  // --- Кнопка скачивания --------------------------------------------------------

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const ICON_PATHS = {
    download: [
      'M8 2.2v7.5',
      'M5.1 6.9 8 9.8l2.9-2.9',
      'M2.9 12.8h10.2'
    ],
    check: [
      'M2.8 8.4 6.3 11.9 13.2 4.6'
    ],
    error: [
      'M8 1.8a6.2 6.2 0 1 0 0 12.4A6.2 6.2 0 0 0 8 1.8Z',
      'M8 4.8v3.9',
      'M8 11.1v.2'
    ]
  };

  function createSvgIcon(kind) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', `vkdl-icon vkdl-icon--${kind}`);
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', '14');
    svg.setAttribute('height', '14');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.6');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');

    const paths = ICON_PATHS[kind] || [];
    for (const pathData of paths) {
      const path = document.createElementNS(SVG_NS, 'path');
      path.setAttribute('d', pathData);
      svg.appendChild(path);
    }
    return svg;
  }

  function getDisplayName(info) {
    if (!info) {
      return '';
    }
    return info.artist ? `${info.artist} — ${info.title}` : info.title;
  }

  function buildButtonTooltip(info) {
    return `Скачать трек «${getDisplayName(info)}». Только для личного использования.`.slice(0, 240);
  }

  function buildButtonAriaLabel(info) {
    return `Скачать трек ${getDisplayName(info)}`.slice(0, 240);
  }

  function createDownloadButton(row, info, kind = 'inline') {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = kind === 'cover'
      ? 'vkdl-download-btn vkdl-download-btn--cover'
      : 'vkdl-download-btn';
    button.dataset.state = 'idle';
    button.dataset.vkdlAction = 'download';
    button.dataset.vkdlOwner = INSTANCE_ID;
    button.dataset.vkdlTrackKey = info.rowKey;
    button.title = buildButtonTooltip(info);
    button.setAttribute('aria-label', buildButtonAriaLabel(info));
    button.setAttribute('aria-busy', 'false');

    const icon = document.createElement('span');
    icon.className = 'vkdl-download-btn__icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.appendChild(createSvgIcon('download'));
    icon.appendChild(createSvgIcon('check'));
    icon.appendChild(createSvgIcon('error'));

    const spinner = document.createElement('span');
    spinner.className = 'vkdl-spinner';
    spinner.setAttribute('aria-hidden', 'true');
    icon.appendChild(spinner);

    const label = document.createElement('span');
    label.className = 'vkdl-download-btn__label';
    label.textContent = BUTTON_LABELS.idle;

    button.appendChild(icon);
    button.appendChild(label);

    // Клик по нашей кнопке не должен запускать воспроизведение/переход по строке VK.
    const stopBubbling = (event) => {
      event.stopPropagation();
    };
    button.addEventListener('pointerdown', stopBubbling);
    button.addEventListener('pointerup', stopBubbling);
    button.addEventListener('mousedown', stopBubbling);
    button.addEventListener('mouseup', stopBubbling);
    button.addEventListener('dblclick', stopBubbling);
    button.addEventListener('contextmenu', stopBubbling);
    button.addEventListener('keydown', stopBubbling);

    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      // Синтетический клик со стороны страницы не должен запускать скачивание.
      if (!event.isTrusted) {
        return;
      }
      handleButtonClick(row, button);
    });

    buttonInfo.set(button, info);
    return button;
  }

  function syncButtonInfo(button, info) {
    const previous = buttonInfo.get(button);
    buttonInfo.set(button, info);
    button.dataset.vkdlTrackKey = info.rowKey;
    button.dataset.vkdlOwner = INSTANCE_ID;
    if (!previous || button.dataset.state === 'idle') {
      button.title = buildButtonTooltip(info);
      button.setAttribute('aria-label', buildButtonAriaLabel(info));
    }
  }

  function setButtonState(button, nextState, errorMessage = '') {
    if (!button) {
      return;
    }
    const existingTimer = buttonResetTimers.get(button);
    if (existingTimer !== undefined) {
      window.clearTimeout(existingTimer);
      buttonResetTimers.delete(button);
    }

    const info = buttonInfo.get(button);
    const stateName = Object.prototype.hasOwnProperty.call(BUTTON_LABELS, nextState) ? nextState : 'idle';
    button.dataset.state = stateName;
    button.disabled = stateName === 'loading';
    button.setAttribute('aria-busy', stateName === 'loading' ? 'true' : 'false');

    const label = button.querySelector('.vkdl-download-btn__label');
    if (label) {
      label.textContent = BUTTON_LABELS[stateName];
    }

    if (stateName === 'error' && errorMessage) {
      button.title = errorMessage;
    } else if (info) {
      button.title = buildButtonTooltip(info);
    }

    if (stateName === 'done' || stateName === 'error') {
      const delay = stateName === 'done' ? 2200 : 4200;
      const timer = window.setTimeout(() => {
        buttonResetTimers.delete(button);
        if (!button.isConnected) {
          return;
        }
        const currentInfo = buttonInfo.get(button);
        button.disabled = false;
        button.dataset.state = 'idle';
        button.setAttribute('aria-busy', 'false');
        const currentLabel = button.querySelector('.vkdl-download-btn__label');
        if (currentLabel) {
          currentLabel.textContent = BUTTON_LABELS.idle;
        }
        if (currentInfo) {
          button.title = buildButtonTooltip(currentInfo);
        }
      }, delay);
      buttonResetTimers.set(button, timer);
    }
  }

  // --- Сканирование DOM и инъекция кнопок --------------------------------------

  function removeAllDownloadButtons() {
    for (const button of document.querySelectorAll('.vkdl-download-btn')) {
      button.remove();
    }
  }

  function scanTracks() {
    if (!document.documentElement) {
      return;
    }

    const rows = state.enabled ? adapter.getTrackRows(document) : [];
    const keepButtons = new Set();

    for (const row of rows) {
      if (!row.isConnected) {
        continue;
      }
      const info = adapter.getTrackInfo(row);
      if (!info) {
        continue;
      }

      const target = adapter.getInjectTarget(row);
      if (!target || !target.isConnected) {
        continue;
      }
      const kind = typeof adapter.getInjectKind === 'function' ? adapter.getInjectKind(row) : 'inline';

      let button = adapter.getDownloadButton(row);
      if (button && (button.dataset.vkdlOwner !== INSTANCE_ID ||
                     button.dataset.vkdlTrackKey !== info.rowKey)) {
        // Кнопка от предыдущего экземпляра content script или от другой строки.
        button.remove();
        button = null;
      }

      if (!button) {
        button = createDownloadButton(row, info, kind);
      } else {
        syncButtonInfo(button, info);
        button.classList.toggle('vkdl-download-btn--cover', kind === 'cover');
      }

      if (button.parentElement !== target) {
        target.appendChild(button);
      }
      keepButtons.add(button);
    }

    // Удаляем кнопки, оставшиеся от исчезнувших/изменённых строк или старой версии.
    for (const button of document.querySelectorAll('.vkdl-download-btn')) {
      if (!keepButtons.has(button)) {
        button.remove();
      }
    }
  }

  function scheduleScan(delay = 90) {
    if (state.scanTimer !== null) {
      return;
    }
    state.scanTimer = window.setTimeout(() => {
      state.scanTimer = null;
      if (!state.enabled) {
        return;
      }
      scanTracks();
    }, Math.max(0, delay));
  }

  function startObserver() {
    if (state.observer || !document.documentElement) {
      return;
    }
    state.observer = new MutationObserver(() => {
      if (!state.enabled) {
        return;
      }
      scheduleScan(120);
    });
    state.observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: [
        'data-audio-id',
        'data-full-id',
        'data-track-id',
        'data-testid'
      ]
    });
  }

  // --- Взаимодействие с background -------------------------------------------

  function sendRuntimeMessage(message) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(message, (response) => {
          const error = chrome.runtime.lastError;
          if (error) {
            resolve({
              ok: false,
              code: 'RUNTIME_ERROR',
              message: RUNTIME_ERROR_MESSAGE
            });
            return;
          }
          resolve(response || {
            ok: false,
            code: 'NO_RESPONSE',
            message: RUNTIME_ERROR_MESSAGE
          });
        });
      } catch (error) {
        resolve({
          ok: false,
          code: 'RUNTIME_ERROR',
          message: RUNTIME_ERROR_MESSAGE
        });
      }
    });
  }

  async function resolveLegalUrl(row, info) {
    const snapshot = await requestBridgeSnapshot();
    try {
      const result = adapter.resolveUrl(row, info, snapshot);
      if (!result || !result.url || !adapter.isAllowedMediaUrl(result.url)) {
        return null;
      }
      return result;
    } catch (error) {
      return null;
    }
  }

  /**
   * Одиночное скачивание: если ссылки ещё нет, короткое время ждём — страница
   * могла ещё не запросить манифест только что запущенного трека.
   */
  async function resolveLegalUrlWithRetry(row, info) {
    let resolved = await resolveLegalUrl(row, info);
    for (let attempt = 1; !resolved && attempt <= NO_URL_RETRY_COUNT && state.enabled; attempt += 1) {
      await sleep(NO_URL_RETRY_DELAY_MS);
      resolved = await resolveLegalUrl(row, info);
    }
    return resolved;
  }

  async function reportTrackError(info, code) {
    try {
      await sendRuntimeMessage({
        type: 'REPORT_TRACK_ERROR',
        code,
        trackId: info && info.trackId ? info.trackId : null,
        artist: info && info.artist ? info.artist : '',
        title: info && info.title ? info.title : 'Трек без названия'
      });
    } catch (error) {
      // История статусов — вспомогательная функция; ошибка не должна ломать страницу.
    }
  }

  async function downloadTrack(row, button, info, options = {}) {
    const silent = Boolean(options.silent);

    if (!state.enabled) {
      return { ok: false, code: 'DISABLED', message: 'Расширение отключено. Включите его в окне расширения.' };
    }

    if (button) {
      setButtonState(button, 'loading');
    }

    const resolved = silent
      ? await resolveLegalUrl(row, info)
      : await resolveLegalUrlWithRetry(row, info);

    if (!state.enabled) {
      if (button) {
        setButtonState(button, 'idle');
      }
      return { ok: false, code: 'DISABLED', message: 'Расширение отключено. Включите его в окне расширения.' };
    }

    if (!resolved) {
      if (button) {
        setButtonState(button, 'error', NO_URL_MESSAGE);
      }
      // В пакетном режиме такие строки не пишем в историю: иначе десятки записей
      // «нет ссылки» вытеснят успешные скачивания. Итог есть в уведомлении.
      if (!silent) {
        showToast(NO_URL_SINGLE_HINT, 'error', 6500);
        await reportTrackError(info, 'NO_URL');
      }
      return { ok: false, code: 'NO_URL', message: NO_URL_MESSAGE };
    }

    const downloadMessage = {
      type: 'DOWNLOAD_TRACK',
      url: resolved.url,
      trackId: info.trackId,
      artist: info.artist,
      title: info.title
    };
    // Для fMP4/DASH нового плеера VK мост сообщает расширение m4a;
    // классические прямые mp3-ссылки сохраняют имя с .mp3.
    const fileExtension = normalizeBridgeFileExtension(resolved.fileExtension);
    if (fileExtension) {
      downloadMessage.fileExtension = fileExtension;
    }
    const response = await sendRuntimeMessage(downloadMessage);

    if (response && response.ok) {
      if (button) {
        setButtonState(button, 'done');
      }
      if (!silent) {
        showToast(`Скачивание началось: ${getDisplayName(info)}`, 'success', 3600);
      }
      return { ok: true, message: response.message || 'Скачивание началось.' };
    }

    const message = response && response.message
      ? response.message
      : 'Не удалось начать скачивание. Обновите страницу и повторите.';
    if (button) {
      setButtonState(button, 'error', message);
    }
    if (!silent) {
      showToast(message, 'error', 6500);
    }
    return {
      ok: false,
      code: response && response.code ? response.code : 'DOWNLOAD_FAILED',
      message
    };
  }

  async function handleButtonClick(row, button) {
    if (!state.enabled || !button || button.dataset.state === 'loading') {
      return;
    }
    const info = (row && row.isConnected ? adapter.getTrackInfo(row) : null) || buttonInfo.get(button);
    if (!info) {
      showToast('Не удалось определить трек. Возможно, изменилась структура страницы VK.', 'error', 6000);
      return;
    }
    await downloadTrack(row, button, info, { silent: false });
  }

  // --- Пакетное скачивание видимых треков -------------------------------------

  function isElementVisible(element) {
    if (!element || !element.isConnected) {
      return false;
    }
    try {
      const rect = element.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) {
        return false;
      }
      const viewportWidth = window.innerWidth || document.documentElement.clientWidth || 0;
      const viewportHeight = window.innerHeight || document.documentElement.clientHeight || 0;
      return rect.bottom > 0 && rect.top < viewportHeight && rect.right > 0 && rect.left < viewportWidth;
    } catch (error) {
      return false;
    }
  }

  function getVisibleTrackRows() {
    const rows = [];
    for (const row of adapter.getTrackRows(document)) {
      if (!isElementVisible(row)) {
        continue;
      }
      if (!adapter.getTrackInfo(row)) {
        continue;
      }
      rows.push(row);
      if (rows.length >= MAX_BATCH_ROWS) {
        break;
      }
    }
    return rows;
  }

  function sleep(delay) {
    return new Promise((resolve) => {
      window.setTimeout(resolve, delay);
    });
  }

  /**
   * Строки, для которых страница уже предоставила прямой URL. Только чтение
   * DOM и кеша моста: никаких сетевых запросов и обращений к плееру.
   */
  function collectReadyRows(rows, snapshot) {
    const readyRows = [];
    for (const row of rows) {
      const info = adapter.getTrackInfo(row);
      if (!info) {
        continue;
      }
      let resolved = null;
      try {
        resolved = adapter.resolveUrl(row, info, snapshot);
      } catch (error) {
        resolved = null;
      }
      if (resolved && resolved.url && adapter.isAllowedMediaUrl(resolved.url)) {
        readyRows.push(row);
      }
    }
    return readyRows;
  }

  async function beginBatchDownload() {
    if (!state.enabled) {
      return {
        ok: false,
        code: 'DISABLED',
        message: 'Расширение отключено. Включите его в окне расширения.'
      };
    }
    if (state.batchInProgress) {
      return {
        ok: false,
        code: 'BUSY',
        message: 'Пакетное скачивание уже выполняется.'
      };
    }

    const rows = getVisibleTrackRows();
    if (rows.length === 0) {
      const message = 'Треки не найдены. Если список VK Музыки загружен, возможно, изменилась структура страницы VK.';
      showToast(message, 'error', 6500);
      return { ok: false, code: 'NO_ROWS', message };
    }

    // Флаг ставится до первого await: параллельный запрос получит BUSY.
    state.batchInProgress = true;
    let started = false;
    try {
      const snapshot = await requestBridgeSnapshot();
      const readyRows = collectReadyRows(rows, snapshot);
      const skippedCount = rows.length - readyRows.length;

      if (readyRows.length === 0) {
        const message = `Ни у одного из видимых треков (${rows.length}) пока нет прямой ссылки. ${NO_URL_HINT}`;
        showToast(message, 'error', 7000);
        return { ok: false, code: 'NO_READY_TRACKS', message };
      }

      const confirmed = window.confirm(
        `Скачать готовые треки: ${readyRows.length} из ${rows.length}?\n\n` +
        (skippedCount > 0
          ? `Без прямой ссылки будут пропущены: ${skippedCount}. Включите такие треки в плеере VK и повторите.\n\n`
          : '') +
        'Файлы сохраняются в папку загрузок браузера.\n\n' +
        'Продолжить?'
      );
      if (!confirmed) {
        return { ok: true, cancelled: true };
      }

      started = true;
      runBatchDownload(readyRows, skippedCount).catch(() => {
        state.batchInProgress = false;
        showToast('Пакетное скачивание прервано из-за ошибки. Попробуйте ещё раз.', 'error', 6000);
      });
      return { ok: true, started: true, count: readyRows.length, skipped: skippedCount };
    } finally {
      if (!started) {
        state.batchInProgress = false;
      }
    }
  }

  async function runBatchDownload(rows, skippedCount = 0) {
    let successCount = 0;
    let failedCount = 0;

    showToast(`Пакетное скачивание: 0 из ${rows.length}. Успешно: 0, ошибок: 0.`, 'info', 0);

    try {
      for (let index = 0; index < rows.length; index += 1) {
        if (!state.enabled) {
          failedCount += rows.length - index;
          break;
        }

        const row = rows[index];
        let info = row && row.isConnected ? adapter.getTrackInfo(row) : null;
        let button = info ? adapter.getDownloadButton(row) : null;
        if (button && info && button.dataset.vkdlTrackKey !== info.rowKey) {
          button = null;
        }

        if (!info) {
          failedCount += 1;
          await reportTrackError(null, 'TRACK_UNAVAILABLE');
        } else {
          const result = await downloadTrack(row, button, info, { silent: true });
          if (result.ok) {
            successCount += 1;
          } else {
            failedCount += 1;
          }
        }

        if (state.enabled) {
          updateToast(
            `Пакетное скачивание: ${index + 1} из ${rows.length}. Успешно: ${successCount}, ошибок: ${failedCount}.`,
            'info'
          );
        }

        if (index < rows.length - 1) {
          await sleep(BATCH_DELAY_MS);
        }
      }
    } finally {
      state.batchInProgress = false;
    }

    if (!state.enabled) {
      showToast(
        `Пакетное скачивание остановлено: расширение отключено. Успешно: ${successCount}, ошибок: ${failedCount}.`,
        'warning',
        6500
      );
      return;
    }

    const skippedText = skippedCount > 0 ? ` Без прямой ссылки пропущено: ${skippedCount}.` : '';
    const summaryType = failedCount === 0 && skippedCount === 0
      ? 'success'
      : (successCount > 0 ? 'warning' : 'error');
    showToast(
      `Пакетное скачивание завершено. Успешно: ${successCount}, ошибок: ${failedCount}.${skippedText}`,
      summaryType,
      7000
    );
  }

  // --- Сообщения от popup/background ------------------------------------------

  function handleRuntimeMessage(message, sender, sendResponse) {
    if (!message || typeof message.type !== 'string') {
      return false;
    }

    if (message.type === 'PING') {
      let rowCount = 0;
      let supportedPage = false;
      try {
        rowCount = adapter.getTrackRows(document).length;
      } catch (error) {
        rowCount = 0;
      }
      try {
        supportedPage = adapter.isMusicPage(window.location.href);
      } catch (error) {
        supportedPage = false;
      }
      sendResponse({
        ok: true,
        enabled: state.enabled,
        rowCount,
        supportedPage,
        batchInProgress: state.batchInProgress,
        version: adapter.version
      });
      return false;
    }

    if (message.type === 'START_BATCH_DOWNLOAD') {
      if (!sender || sender.id !== chrome.runtime.id) {
        sendResponse({ ok: false, code: 'FORBIDDEN', message: 'Недоступное действие.' });
        return false;
      }
      // Ответ асинхронный: сначала проверяем готовые треки, потом спрашиваем подтверждение.
      beginBatchDownload()
        .then((result) => sendResponse(result))
        .catch(() => {
          sendResponse({
            ok: false,
            code: 'BATCH_ERROR',
            message: 'Не удалось запустить пакетное скачивание. Обновите страницу и повторите.'
          });
        });
      return true;
    }

    return false;
  }

  // --- Реакция на переключатель расширения ------------------------------------

  function handleStorageChanged(changes, areaName) {
    if (areaName !== 'local' || !changes.vkdl_enabled) {
      return;
    }
    const nextEnabled = changes.vkdl_enabled.newValue !== false;
    if (nextEnabled === state.enabled) {
      return;
    }
    state.enabled = nextEnabled;
    if (!state.enabled) {
      removeAllDownloadButtons();
    } else {
      scheduleScan(0);
    }
  }

  function boot() {
    registerBridgeEvents();
    chrome.runtime.onMessage.addListener(handleRuntimeMessage);
    chrome.storage.onChanged.addListener(handleStorageChanged);

    chrome.storage.local.get({ vkdl_enabled: true }, (items) => {
      const error = chrome.runtime.lastError;
      state.enabled = !error && items && items.vkdl_enabled !== false;
      if (!document.documentElement) {
        document.addEventListener('DOMContentLoaded', () => {
          startObserver();
          if (state.enabled) {
            scheduleScan(0);
          } else {
            removeAllDownloadButtons();
          }
        }, { once: true });
        return;
      }
      startObserver();
      if (state.enabled) {
        scheduleScan(0);
      } else {
        removeAllDownloadButtons();
      }
    });

    document.addEventListener('DOMContentLoaded', () => {
      if (state.enabled) {
        scheduleScan(0);
      }
    }, { once: true });

    window.addEventListener('pageshow', () => {
      if (state.enabled) {
        scheduleScan(0);
      }
    });
    window.addEventListener('popstate', () => {
      if (state.enabled) {
        scheduleScan(0);
      }
    });
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && state.enabled) {
        scheduleScan(0);
      }
    });
  }

  boot();
})();
