/*
 * VK Music Downloader — логика окна расширения (popup).
 *
 * Отвечает за:
 *  - переключатель вкл/выкл (chrome.storage.local, ключ vkdl_enabled);
 *  - проверку активной вкладки и статуса content script (PING / ENSURE_CONTENT_SCRIPT);
 *  - запуск пакетного скачивания видимых треков (с подтверждением на странице);
 *  - отображение последних статусов скачивания и их очистку.
 *
 * Рендер выполняется только через DOM API и textContent, без вставки HTML-строк.
 */
(() => {
  'use strict';

  const MAX_STATUSES = 25;
  const SUPPORTED_HOSTS = new Set(['vk.com', 'vk.ru', 'music.vk.com', 'music.vk.ru']);
  const STATUS_LABELS = Object.freeze({
    in_progress: 'Скачивание…',
    done: 'Готово',
    error: 'Ошибка'
  });
  const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g;

  const els = {};
  const state = {
    enabled: true,
    statuses: [],
    tab: null,
    connected: false,
    supportedPage: false,
    rowCount: 0,
    batchInProgress: false,
    batchPending: false,
    clearPending: false,
    phase: 'checking',
    pageTitle: 'Проверяем вкладку…',
    pageDetails: '',
    pageTone: 'neutral',
    note: ''
  };

  // --- Утилиты -----------------------------------------------------------------

  function safeText(value, maxLength) {
    if (typeof value !== 'string' && typeof value !== 'number') {
      return '';
    }
    const cleaned = String(value)
      .replace(CONTROL_CHARS_RE, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    return cleaned.slice(0, maxLength);
  }

  function normalizeStatuses(raw) {
    if (!Array.isArray(raw)) {
      return [];
    }
    const result = [];
    for (const item of raw) {
      if (!item || typeof item !== 'object') {
        continue;
      }
      const createdAt = Number(item.createdAt);
      const updatedAt = Number(item.updatedAt);
      const stateName = Object.prototype.hasOwnProperty.call(STATUS_LABELS, item.state)
        ? item.state
        : 'error';
      result.push({
        id: safeText(item.id, 128),
        state: stateName,
        artist: safeText(item.artist, 120),
        title: safeText(item.title, 160),
        filename: safeText(item.filename, 200),
        message: safeText(item.message, 400) || 'Не удалось скачать трек.',
        createdAt: Number.isFinite(createdAt) && createdAt > 0 ? createdAt : 0,
        updatedAt: Number.isFinite(updatedAt) && updatedAt > 0 ? updatedAt : 0
      });
      if (result.length >= MAX_STATUSES) {
        break;
      }
    }
    result.sort((first, second) => second.createdAt - first.createdAt);
    return result;
  }

  function isSupportedVkUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl) {
      return false;
    }
    try {
      const parsed = new URL(rawUrl);
      return parsed.protocol === 'https:' && SUPPORTED_HOSTS.has(parsed.hostname);
    } catch (error) {
      return false;
    }
  }

  function buildOpenVkUrl() {
    const rawUrl = state.tab && state.tab.url ? state.tab.url : '';
    let host = '';
    try {
      host = new URL(rawUrl).hostname.toLowerCase();
    } catch (error) {
      host = '';
    }
    if (host === 'vk.ru' || host === 'music.vk.ru') {
      return 'https://vk.ru/audio';
    }
    return 'https://vk.com/audio';
  }

  function delay(ms) {
    return new Promise((resolve) => {
      window.setTimeout(resolve, ms);
    });
  }

  function sendRuntimeMessage(message) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(message, (response) => {
          const lastError = chrome.runtime.lastError;
          if (lastError) {
            resolve({
              ok: false,
              code: 'RUNTIME_ERROR',
              message: 'Не удалось связаться с расширением. Закройте и откройте окно расширения снова.'
            });
            return;
          }
          resolve(response || {
            ok: false,
            code: 'NO_RESPONSE',
            message: 'Расширение не ответило. Повторите попытку.'
          });
        });
      } catch (error) {
        resolve({
          ok: false,
          code: 'RUNTIME_ERROR',
          message: 'Не удалось связаться с расширением. Закройте и откройте окно расширения снова.'
        });
      }
    });
  }

  function sendTabMessage(tabId, message) {
    return new Promise((resolve) => {
      try {
        chrome.tabs.sendMessage(tabId, message, (response) => {
          const lastError = chrome.runtime.lastError;
          if (lastError) {
            resolve({
              ok: false,
              code: 'NO_RECEIVER',
              message: 'На странице нет активного скрипта расширения.'
            });
            return;
          }
          resolve(response || {
            ok: false,
            code: 'NO_RESPONSE',
            message: 'Страница не ответила. Обновите вкладку и повторите.'
          });
        });
      } catch (error) {
        resolve({
          ok: false,
          code: 'NO_RECEIVER',
          message: 'На странице нет активного скрипта расширения.'
        });
      }
    });
  }

  function formatTime(timestamp) {
    if (!Number.isFinite(timestamp) || timestamp <= 0) {
      return '';
    }
    const date = new Date(timestamp);
    if (Number.isNaN(date.getTime())) {
      return '';
    }
    try {
      return new Intl.DateTimeFormat('ru-RU', {
        day: '2-digit',
        month: '2-digit',
        hour: '2-digit',
        minute: '2-digit'
      }).format(date);
    } catch (error) {
      return date.toLocaleString();
    }
  }

  function displayName(entry) {
    if (entry.artist && entry.title) {
      return `${entry.artist} — ${entry.title}`;
    }
    return entry.title || entry.artist || entry.filename || 'Трек без названия';
  }

  // --- Рендер ------------------------------------------------------------------

  function setPhase(phase, title, details, tone) {
    state.phase = phase;
    state.pageTitle = title;
    state.pageDetails = details;
    state.pageTone = tone;
  }

  function renderToggle() {
    els.enableToggle.checked = state.enabled;
  }

  function renderPage() {
    els.pageDot.dataset.tone = state.pageTone;
    els.pageStatus.textContent = state.pageTitle;

    const detailParts = [];
    if (state.pageDetails) {
      detailParts.push(state.pageDetails);
    }
    if (state.phase === 'ready') {
      if (!state.enabled) {
        detailParts.push('Расширение выключено: кнопки «Скачать» на странице скрыты.');
      }
      if (state.batchInProgress) {
        detailParts.push('Пакетное скачивание уже выполняется на странице.');
      }
    }
    if (state.note) {
      detailParts.push(state.note);
    }
    els.pageDetails.textContent = detailParts.join(' ');

    els.openVkButton.hidden = !(state.phase === 'not_vk' || state.phase === 'not_music');

    const canBatch = state.enabled &&
      state.connected &&
      state.supportedPage &&
      state.phase === 'ready' &&
      state.rowCount > 0 &&
      !state.batchInProgress &&
      !state.batchPending;

    els.batchButton.disabled = !canBatch;
    if (state.batchPending) {
      els.batchButton.textContent = 'Ожидание подтверждения…';
    } else if (state.batchInProgress && state.phase === 'ready') {
      els.batchButton.textContent = 'Скачивание уже выполняется';
    } else {
      els.batchButton.textContent = 'Скачать видимые треки';
    }

    if (canBatch) {
      els.batchButton.title = 'Скачать треки, видимые в текущей области страницы. Потребуется подтверждение.';
    } else if (!state.enabled) {
      els.batchButton.title = 'Сначала включите расширение.';
    } else if (state.batchInProgress) {
      els.batchButton.title = 'Дождитесь завершения текущего пакетного скачивания.';
    } else if (state.batchPending) {
      els.batchButton.title = 'Подтвердите действие в диалоге на странице.';
    } else if (state.phase === 'ready') {
      els.batchButton.title = 'На странице не найдено доступных треков.';
    } else {
      els.batchButton.title = 'Откройте список треков VK Музыки.';
    }
  }

  function buildStatusItem(entry) {
    const item = document.createElement('li');
    item.className = 'status-item';
    item.dataset.state = entry.state;

    const dot = document.createElement('span');
    dot.className = 'status-item__dot';
    dot.setAttribute('aria-hidden', 'true');

    const content = document.createElement('div');
    content.className = 'status-item__content';

    const head = document.createElement('div');
    head.className = 'status-item__head';

    const title = document.createElement('span');
    title.className = 'status-item__title';
    const name = displayName(entry);
    title.textContent = name;
    title.title = name;

    const badge = document.createElement('span');
    badge.className = 'status-item__badge';
    badge.textContent = STATUS_LABELS[entry.state] || STATUS_LABELS.error;

    head.appendChild(title);
    head.appendChild(badge);

    const message = document.createElement('p');
    message.className = 'status-item__message';
    message.textContent = entry.message;

    const meta = document.createElement('div');
    meta.className = 'status-item__meta';

    const timeText = formatTime(entry.createdAt);
    if (timeText) {
      const time = document.createElement('span');
      time.className = 'status-item__time';
      time.textContent = timeText;
      meta.appendChild(time);
    }

    if (entry.filename) {
      if (meta.childNodes.length > 0) {
        const separator = document.createElement('span');
        separator.className = 'status-item__sep';
        separator.textContent = '·';
        meta.appendChild(separator);
      }
      const filename = document.createElement('span');
      filename.className = 'status-item__filename';
      filename.textContent = entry.filename;
      filename.title = entry.filename;
      meta.appendChild(filename);
    }

    content.appendChild(head);
    content.appendChild(message);
    if (meta.childNodes.length > 0) {
      content.appendChild(meta);
    }

    item.appendChild(dot);
    item.appendChild(content);
    return item;
  }

  function renderHistory() {
    els.historyCount.textContent = String(state.statuses.length);
    els.historyCount.hidden = state.statuses.length === 0;
    els.clearButton.disabled = state.statuses.length === 0 || state.clearPending;

    els.statusEmpty.hidden = state.statuses.length > 0;
    els.statusList.hidden = state.statuses.length === 0;
    els.statusList.replaceChildren();

    for (const entry of state.statuses) {
      els.statusList.appendChild(buildStatusItem(entry));
    }
  }

  function render() {
    renderToggle();
    renderPage();
    renderHistory();
  }

  // --- Проверка активной вкладки ------------------------------------------------

  function isPingOk(response) {
    return Boolean(response && response.ok === true);
  }

  function applyUnsupportedPage() {
    state.connected = false;
    state.supportedPage = false;
    state.rowCount = 0;
    state.batchInProgress = false;
    setPhase(
      'not_vk',
      'Откройте VK Музыку',
      'Расширение работает на vk.com и vk.ru (раздел Музыки), а также на music.vk.com и music.vk.ru. Откройте трек или плейлист.',
      'neutral'
    );
  }

  async function refreshTab(options = {}) {
    const allowInjection = options.allowInjection !== false;

    state.connected = false;
    state.supportedPage = false;
    state.rowCount = 0;
    state.batchInProgress = false;
    if (!options.preserveNote) {
      state.note = '';
    }
    setPhase('checking', 'Проверяем вкладку…', '', 'neutral');
    render();

    const tab = state.tab;
    if (!tab || !Number.isInteger(tab.id)) {
      state.connected = false;
      setPhase('not_vk', 'Откройте VK Музыку', 'Активная вкладка не найдена.', 'neutral');
      render();
      return;
    }

    if (tab.url && !isSupportedVkUrl(tab.url)) {
      applyUnsupportedPage();
      render();
      return;
    }

    let ping = await sendTabMessage(tab.id, { type: 'PING' });

    if (!isPingOk(ping) && allowInjection) {
      const ensured = await sendRuntimeMessage({ type: 'ENSURE_CONTENT_SCRIPT', tabId: tab.id });
      if (ensured && ensured.ok) {
        ping = await sendTabMessage(tab.id, { type: 'PING' });
        if (!isPingOk(ping)) {
          await delay(150);
          ping = await sendTabMessage(tab.id, { type: 'PING' });
        }
      } else if (ensured && ensured.code === 'UNSUPPORTED_PAGE') {
        applyUnsupportedPage();
        render();
        return;
      } else {
        state.connected = false;
        setPhase(
          'error',
          'Не удалось подключиться к странице',
          (ensured && ensured.message)
            ? ensured.message
            : 'Обновите вкладку (F5) и откройте окно расширения снова.',
          'error'
        );
        render();
        return;
      }
    }

    if (!isPingOk(ping)) {
      state.connected = false;
      const details = (ping && ping.message)
        ? ping.message
        : 'Обновите вкладку (F5) и откройте окно расширения снова. Если ошибка повторяется, переустановите расширение.';
      setPhase('error', 'Не удалось подключиться к странице', details, 'error');
      render();
      return;
    }

    state.connected = true;
    state.supportedPage = ping.supportedPage === true;
    state.rowCount = Math.max(0, Math.min(9999, Number(ping.rowCount) || 0));
    state.batchInProgress = ping.batchInProgress === true;

    if (!state.supportedPage) {
      setPhase(
        'not_music',
        'Откройте VK Музыку',
        'Страница VK открыта, но это не раздел Музыки. Перейдите в Музыку и откройте список треков.',
        'neutral'
      );
      render();
      return;
    }

    // После обновления расширения открытая вкладка может держать старый content script.
    // Его код не совпадает с popup, поэтому просим перезагрузить страницу.
    // Очень старый content script может не отвечать версией — тогда версия неизвестна.
    const extensionVersion = chrome.runtime.getManifest().version;
    const pageVersion = typeof ping.version === 'string' ? ping.version : '';
    if (pageVersion !== extensionVersion) {
      const oldVersionText = pageVersion ? ` (v${pageVersion})` : '';
      setPhase(
        'stale',
        'Обновите вкладку VK',
        `На странице работает прежняя версия расширения${oldVersionText}. Нажмите F5 и откройте окно расширения снова.`,
        'warn'
      );
      render();
      return;
    }

    if (state.rowCount > 0) {
      setPhase(
        'ready',
        'Готово',
        `Найдено треков на странице: ${state.rowCount}. Кнопка «Скачать» добавлена к каждому треку.`,
        'ok'
      );
    } else {
      setPhase(
        'empty',
        'Страница VK Музыки открыта',
        'Треки пока не найдены. Дождитесь загрузки списка, откройте плейлист или обновите страницу.',
        'warn'
      );
    }
    render();
  }

  // --- Обработчики действий -----------------------------------------------------

  async function handleToggle() {
    const next = Boolean(els.enableToggle.checked);
    if (next === state.enabled) {
      return;
    }
    state.enabled = next;
    if (next) {
      state.note = (state.connected && state.supportedPage)
        ? 'Расширение включено: кнопки «Скачать» снова появятся рядом с треками.'
        : '';
    } else {
      state.note = 'Расширение выключено: кнопки «Скачать» скрыты на странице.';
    }
    if (!next) {
      state.pageTone = state.phase === 'ready' ? 'warn' : state.pageTone;
    } else if (state.phase === 'ready') {
      state.pageTone = 'ok';
    }
    render();

    try {
      await chrome.storage.local.set({ vkdl_enabled: next });
    } catch (error) {
      state.enabled = !next;
      state.note = 'Не удалось сохранить настройку. Попробуйте ещё раз.';
      render();
    }
  }

  async function handleClearClick() {
    if (state.clearPending || state.statuses.length === 0) {
      return;
    }
    state.clearPending = true;
    render();

    const response = await sendRuntimeMessage({ type: 'CLEAR_STATUSES' });
    state.clearPending = false;

    if (response && response.ok) {
      state.statuses = [];
      state.note = '';
    } else {
      state.note = (response && response.message)
        ? response.message
        : 'Не удалось очистить историю. Попробуйте ещё раз.';
    }
    render();
  }

  async function handleBatchClick() {
    if (state.batchPending || !state.tab || !Number.isInteger(state.tab.id)) {
      return;
    }
    state.batchPending = true;
    state.note = '';
    render();

    const response = await sendTabMessage(state.tab.id, { type: 'START_BATCH_DOWNLOAD' });
    state.batchPending = false;

    if (response && response.ok) {
      if (response.cancelled) {
        state.note = 'Пакетное скачивание отменено.';
      } else if (response.started) {
        const count = Math.max(0, Number(response.count) || state.rowCount);
        const skipped = Math.max(0, Number(response.skipped) || 0);
        const skippedText = skipped > 0 ? ` Без прямой ссылки пропущено: ${skipped}.` : '';
        state.batchInProgress = true;
        state.note = `Пакетное скачивание запущено: ${count} трек(ов).${skippedText} Ход выполнения и итог показываются в уведомлении на странице.`;
      }
    } else if (response && response.code === 'NO_RECEIVER') {
      state.note = 'Не удалось связаться со страницей. Обновите вкладку (F5) и откройте окно расширения снова.';
    } else {
      state.note = (response && response.message)
        ? response.message
        : 'Не удалось запустить пакетное скачивание.';
    }
    render();
  }

  function handleStorageChanged(changes, areaName) {
    if (areaName !== 'local') {
      return;
    }

    if (changes.vkdl_enabled) {
      const next = changes.vkdl_enabled.newValue !== false;
      if (next !== state.enabled) {
        state.enabled = next;
        state.note = next ? '' : 'Расширение выключено: кнопки «Скачать» скрыты на странице.';
        if (!next) {
          state.pageTone = state.phase === 'ready' ? 'warn' : state.pageTone;
        } else if (state.phase === 'ready') {
          state.pageTone = 'ok';
        }
        render();
      }
    }

    if (changes.vkdl_statuses) {
      state.statuses = normalizeStatuses(changes.vkdl_statuses.newValue);
      render();
    }
  }

  // --- Инициализация ------------------------------------------------------------

  function cacheElements() {
    const ids = {
      version: 'version-label',
      enableToggle: 'enable-toggle',
      pageDot: 'page-dot',
      pageStatus: 'page-status',
      pageDetails: 'page-details',
      batchButton: 'batch-button',
      openVkButton: 'open-vk-button',
      historyCount: 'history-count',
      clearButton: 'clear-button',
      statusEmpty: 'status-empty',
      statusList: 'status-list'
    };
    for (const [key, id] of Object.entries(ids)) {
      const element = document.getElementById(id);
      if (!element) {
        throw new Error(`Не найден элемент popup: ${id}`);
      }
      els[key] = element;
    }
  }

  function bindEvents() {
    els.enableToggle.addEventListener('change', () => {
      handleToggle().catch(() => {});
    });

    els.batchButton.addEventListener('click', () => {
      handleBatchClick().catch(() => {});
    });

    els.clearButton.addEventListener('click', () => {
      handleClearClick().catch(() => {});
    });

    els.openVkButton.addEventListener('click', () => {
      try {
        chrome.tabs.create({ url: buildOpenVkUrl() }, () => {
          // Читаем lastError, чтобы Chrome не писал предупреждение в консоль.
          void chrome.runtime.lastError;
        });
      } catch (error) {
        // Открытие вкладки — вспомогательное действие.
      }
    });

    chrome.storage.onChanged.addListener(handleStorageChanged);
  }

  async function init() {
    cacheElements();
    bindEvents();

    try {
      els.version.textContent = `v${chrome.runtime.getManifest().version}`;
    } catch (error) {
      // Оставляем версию из разметки.
    }

    render();

    try {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      const tab = Array.isArray(tabs) && tabs[0] ? tabs[0] : null;
      state.tab = tab
        ? { id: tab.id, url: tab.url || tab.pendingUrl || '' }
        : null;
    } catch (error) {
      state.tab = null;
    }

    const backgroundState = await sendRuntimeMessage({ type: 'GET_STATE' });
    if (backgroundState && backgroundState.ok) {
      state.enabled = backgroundState.enabled !== false;
      state.statuses = normalizeStatuses(backgroundState.statuses);
    } else {
      state.note = (backgroundState && backgroundState.message)
        ? backgroundState.message
        : 'Не удалось получить состояние расширения. Откройте окно расширения ещё раз.';
    }
    render();

    // preserveNote сохраняет ошибку GET_STATE или заметку пользователя,
    // если он успел переключить тумблер во время проверки вкладки.
    await refreshTab({ allowInjection: true, preserveNote: true });
  }

  init().catch(() => {
    try {
      state.connected = false;
      state.note = '';
      setPhase(
        'error',
        'Ошибка окна расширения',
        'Закройте и откройте окно расширения снова. Если ошибка повторяется, переустановите расширение.',
        'error'
      );
      render();
    } catch (error) {
      // Если не удалось даже отрисовать ошибку, ничего не остаётся.
    }
  });
})();
