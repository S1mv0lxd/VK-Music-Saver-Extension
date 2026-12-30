/*
 * VK Music Downloader — адаптерный слой для DOM VK Музыки (world: ISOLATED).
 *
 * Здесь собраны:
 *  - селекторы строк треков, названий и исполнителей (классический UI и новый SPA);
 *  - извлечение метаданных и идентификатора трека;
 *  - поиск уже доступного странице прямого HTTPS-URL аудиофайла;
 *  - определение текущего (играющего) трека;
 *  - выбор места вставки кнопки (обложка нового SPA или строка).
 *
 * При изменении вёрстки VK чаще всего достаточно поправить константы
 * SELECTORS и функции чтения URL в этом файле.
 */
(() => {
  'use strict';

  const VERSION = '1.0.3';
  const BRIDGE_URL_TTL_MS = 20 * 60 * 1000;
  const MAX_TEXT_LENGTH = 300;
  const BRIDGE_FILE_EXTENSIONS = new Set(['mp3', 'm4a']);

  // --- Селекторы строк треков -------------------------------------------------

  // Явные, наиболее надёжные строки треков (современный VK Music и старый аудиоплеер).
  const EXPLICIT_ROW_SELECTOR = [
    '[data-testid="MusicAlbumPlaylistTrackRow"]',
    '[data-testid="MusicPlaylistTracks_MusicTrackRow"]',
    '[data-testid="MusicTrackRow"]',
    '[data-testid="MusicTrackCell"]',
    '.audio_row[data-full-id]',
    '._audio_row[data-full-id]'
  ].join(', ');

  // Универсальная современная строка: контейнер с data-audio-id.
  const GENERIC_AUDIO_ROW_SELECTOR = '[data-audio-id]';

  // Запасной вариант для компактных ячеек треков без data-audio-id.
  const CELL_ROW_SELECTOR = '[data-testid="music-cell"]';

  // Селекторы названия трека (в порядке приоритета).
  const TITLE_SELECTORS = [
    '[data-testid="music-cell-title"]',
    '[data-testid="MusicTrackRow_Title"]',
    '[data-testid="MusicAlbumPlaylistTrackRow_Title"]',
    '[data-testid="MusicPlaylistTracks_Title"]',
    '.audio_row__title_inner',
    '.audio_row__title',
    '[data-testid$="_Title"]'
  ];

  // Селекторы исполнителя (в порядке приоритета).
  const ARTIST_SELECTORS = [
    '[data-testid="music-cell-artists"]',
    '[data-testid="MusicTrackRow_Artists"]',
    '[data-testid="MusicAlbumPlaylistTrackRow_Artists"]',
    '[data-testid="AudioList_Author"]',
    '.audio_row__performers',
    '[data-testid$="_Artists"]',
    '[data-testid$="_Authors"]'
  ];

  // Селекторы метаданных текущего трека в плеере.
  const PLAYER_TITLE_SELECTORS = [
    '[data-testid="AudioPlayerBlock_AudioTitle"]',
    '.top_audio_player_title',
    '.top_audio_player__title'
  ];

  const PLAYER_ARTIST_SELECTORS = [
    '[data-testid="AudioPlayerBlock_Authors"]',
    '[data-testid="AudioPlayerBlock_AudioSubtitle"]',
    '.top_audio_player_artist'
  ];

  // Ссылки новой вёрстки VK Музыки (SPA с хешированными CSS-классами).
  // Название трека: /audio<id>, /audio-<id>, /audio_<id>, /audio/<id>.
  // Не подходят: /audio?performer=... (исполнитель) и /audios<id> (раздел «Мои аудио»).
  const TRACK_LINK_PATH_PATTERN = /^\/audio(?:[-_/]|\d)/i;
  const ARTIST_LINK_PATH_PATTERN = /^\/artist\//i;

  // Маркер ячейки трека в новой вёрстке VK Музыки.
  const VK_CELL_MARKER_SELECTOR = '[data-testentitytag="audio"]';

  // Атрибуты строки/контейнера, в которых страница может явно хранить прямой URL.
  const DIRECT_MEDIA_ATTRIBUTES = [
    'data-audio-url',
    'data-media-url',
    'data-download-url',
    'data-play-url',
    'data-src'
  ];

  // Атрибуты с JSON старого VK (data-audio) — используем только как дополнительный источник.
  const LEGACY_TUPLE_ATTRIBUTES = ['data-audio', 'data-audio-data'];

  const BLOCKED_MEDIA_EXTENSIONS = /\.(?:m3u8|mpd|ts|m4s)$/i;
  // Служебные звуки интерфейса VK (/mp3/bb1.mp3, bb2.mp3, ...), которые страница
  // тоже загружает через HTMLAudioElement. Это не аудиофайлы треков.
  const VK_SERVICE_SOUND_PATH = /^\/mp3\/bb\d+\.mp3$/i;
  const VK_HOST_PATTERN = /(?:^|\.)vk\.(?:com|ru)$/i;
  // Аудио-CDN нового DASH-плеера VK (ok4-14.vkuser.net и т. п.).
  // URL с type=6 на этом CDN — DASH-манифест (MPD), а не аудиофайл.
  const AUDIO_CDN_HOST_PATTERN = /^ok\d+-\d+\.vkuser\.net$/i;
  const DASH_MANIFEST_TYPE = '6';
  const AUDIO_FILE_EXTENSIONS = /\.(?:mp3|m4a|aac|ogg|oga|opus|wav|flac|webm)$/i;
  const TRACK_ID_HOST_SELECTOR = '[data-audio-id], [data-full-id], [data-track-id]';

  // --- Текстовые утилиты ------------------------------------------------------

  function cleanText(value, maxLength = MAX_TEXT_LENGTH) {
    if (value === null || value === undefined) {
      return '';
    }
    return String(value)
      .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, maxLength);
  }

  function normalizeKey(value) {
    return cleanText(value, 1000)
      .toLowerCase()
      .replace(/ё/g, 'е')
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim();
  }

  function hashString(value) {
    let hash = 5381;
    const text = String(value || '');
    for (let index = 0; index < text.length; index += 1) {
      hash = ((hash << 5) + hash) ^ text.charCodeAt(index);
    }
    return (hash >>> 0).toString(36);
  }

  function sanitizeTrackId(value) {
    if (value === null || value === undefined) {
      return null;
    }
    const cleaned = String(value)
      .replace(/[\u0000-\u001f\u007f]/g, '')
      .trim()
      .slice(0, 128);
    return cleaned || null;
  }

  /**
   * Допустимое расширение файла из данных моста:
   *  - mp3 — классические прямые ссылки;
   *  - m4a — полный fMP4 (audio/mp4, AAC) нового DASH-плеера VK.
   * Всё остальное игнорируется, имя файла по умолчанию остаётся .mp3.
   */
  function normalizeFileExtension(value) {
    if (typeof value !== 'string') {
      return null;
    }
    const cleaned = value.trim().toLowerCase().replace(/^\.+/, '');
    return BRIDGE_FILE_EXTENSIONS.has(cleaned) ? cleaned : null;
  }

  // --- Проверка URL -----------------------------------------------------------

  /**
   * Возвращает нормализованный HTTPS-URL, если это прямой медиафайл,
   * доступный странице. Не выполняет unmask/декодирование ссылок VK.
   */
  function normalizeAllowedMediaUrl(rawValue) {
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
      // Оставляем исходный pathname.
    }
    if (BLOCKED_MEDIA_EXTENSIONS.test(pathname)) {
      return null;
    }
    if (VK_SERVICE_SOUND_PATH.test(pathname) && VK_HOST_PATTERN.test(parsed.hostname)) {
      return null;
    }
    if (AUDIO_CDN_HOST_PATTERN.test(parsed.hostname) &&
        (parsed.pathname === '/' || parsed.pathname === '') &&
        parsed.searchParams.get('type') === DASH_MANIFEST_TYPE) {
      return null;
    }
    return parsed.href;
  }

  function isAllowedMediaUrl(rawValue) {
    return Boolean(normalizeAllowedMediaUrl(rawValue));
  }

  function isAudioFileUrl(rawValue) {
    const normalized = normalizeAllowedMediaUrl(rawValue);
    if (!normalized) {
      return false;
    }
    let pathname = '';
    try {
      pathname = decodeURIComponent(new URL(normalized).pathname || '');
    } catch (error) {
      pathname = new URL(normalized).pathname || '';
    }
    return AUDIO_FILE_EXTENSIONS.test(pathname);
  }

  /**
   * URL из явного атрибута/ссылки скачивания. Принимает:
   *  - прямую ссылку с аудиорасширением (mp3, m4a, aac, ogg, opus, wav, flac, webm);
   *  - абсолютный HTTPS-URL без расширения, но только с другого хоста (CDN),
   *    чтобы не принять относительный путь или адрес самой страницы за аудиофайл.
   * Заглушки вида "#" и "?..." отклоняются.
   */
  function normalizeExplicitMediaUrl(rawValue) {
    if (typeof rawValue !== 'string') {
      return null;
    }
    const value = rawValue.trim();
    if (!value || /^[#?]/.test(value)) {
      return null;
    }
    const normalized = normalizeAllowedMediaUrl(value);
    if (!normalized) {
      return null;
    }
    if (isAudioFileUrl(normalized)) {
      return normalized;
    }
    if (!/^https:\/\//i.test(value)) {
      return null;
    }
    try {
      const candidate = new URL(normalized);
      const page = new URL(window.location.href);
      if (candidate.origin === page.origin) {
        return null;
      }
    } catch (error) {
      return null;
    }
    return normalized;
  }

  // --- Поиск строк и метаданных ----------------------------------------------

  function queryAll(selector, root) {
    const scope = root && typeof root.querySelectorAll === 'function' ? root : document;
    try {
      return Array.from(scope.querySelectorAll(selector));
    } catch (error) {
      return [];
    }
  }

  function textOfFirst(selectors, root, maxLength = MAX_TEXT_LENGTH) {
    for (const selector of selectors) {
      let nodes;
      try {
        nodes = (root || document).querySelectorAll(selector);
      } catch (error) {
        continue;
      }
      for (const node of nodes) {
        const text = cleanText(node.textContent, maxLength);
        if (text) {
          return text;
        }
      }
    }
    return '';
  }

  function parseLinkUrl(rawHref) {
    if (typeof rawHref !== 'string') {
      return null;
    }
    const href = rawHref.trim();
    if (!href || /^[#?]/.test(href) || /^javascript:/i.test(href)) {
      return null;
    }
    try {
      // Корневые относительные ссылки (/audio..., /artist/...) разбираем от
      // нейтрального HTTPS-origin: на страницах VK результат тот же, а в
      // файловых тестовых окружениях (file://) путь не искажается диском.
      if (href.startsWith('/') && !href.startsWith('//')) {
        return new URL(href, 'https://vk.invalid/');
      }
      return new URL(href, window.location.href);
    } catch (error) {
      return null;
    }
  }

  /**
   * Ссылка-название трека в новой вёрстке VK Музыки.
   * Возвращает первый <a> с путём вида /audio<id> и непустым текстом.
   */
  function findTrackTitleLink(row) {
    if (!row || typeof row.querySelectorAll !== 'function') {
      return null;
    }
    for (const link of row.querySelectorAll('a[href]')) {
      const parsed = parseLinkUrl(link.getAttribute('href'));
      if (!parsed || !TRACK_LINK_PATH_PATTERN.test(parsed.pathname || '')) {
        continue;
      }
      if (cleanText(link.textContent, MAX_TEXT_LENGTH)) {
        return link;
      }
    }
    return null;
  }

  /**
   * Ссылки на исполнителей в новой вёрстке: /artist/<id> и /audio?performer=...
   * Возвращает тексты в порядке появления в DOM.
   */
  function findArtistLinkNames(row) {
    const names = [];
    if (!row || typeof row.querySelectorAll !== 'function') {
      return names;
    }
    for (const link of row.querySelectorAll('a[href]')) {
      const parsed = parseLinkUrl(link.getAttribute('href'));
      if (!parsed) {
        continue;
      }
      const pathname = parsed.pathname || '';
      const isArtist = ARTIST_LINK_PATH_PATTERN.test(pathname) ||
        (pathname === '/audio' && parsed.searchParams.has('performer'));
      if (!isArtist) {
        continue;
      }
      const text = cleanText(link.textContent, MAX_TEXT_LENGTH);
      if (text) {
        names.push(text);
      }
    }
    return names;
  }

  function joinArtistNames(names) {
    const seen = new Set();
    const unique = [];
    for (const name of names) {
      const key = name.toLowerCase();
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      unique.push(name);
      if (unique.length >= 12) {
        break;
      }
    }
    return cleanText(unique.join(', '));
  }

  function findTitleElement(row) {
    for (const selector of TITLE_SELECTORS) {
      let nodes;
      try {
        nodes = row.querySelectorAll(selector);
      } catch (error) {
        continue;
      }
      for (const node of nodes) {
        if (cleanText(node.textContent, MAX_TEXT_LENGTH)) {
          return node;
        }
      }
    }
    return findTrackTitleLink(row);
  }

  function findArtistElement(row) {
    for (const selector of ARTIST_SELECTORS) {
      let nodes;
      try {
        nodes = row.querySelectorAll(selector);
      } catch (error) {
        continue;
      }
      for (const node of nodes) {
        if (cleanText(node.textContent, MAX_TEXT_LENGTH)) {
          return node;
        }
      }
    }
    return null;
  }

  function hasUsableTitle(element) {
    return Boolean(findTitleElement(element));
  }

  function keepInnermost(elements) {
    return elements.filter((element) => {
      return !elements.some((other) => other !== element && element.contains(other));
    });
  }

  function compareDocumentOrder(first, second) {
    if (first === second) {
      return 0;
    }
    const position = first.compareDocumentPosition(second);
    if (position & Node.DOCUMENT_POSITION_FOLLOWING) {
      return -1;
    }
    if (position & Node.DOCUMENT_POSITION_PRECEDING) {
      return 1;
    }
    return 0;
  }

  function getTrackId(row) {
    if (!row || typeof row.closest !== 'function') {
      return null;
    }
    const host = row.closest(TRACK_ID_HOST_SELECTOR);
    if (!host) {
      return null;
    }
    return sanitizeTrackId(
      host.getAttribute('data-audio-id') ||
      host.getAttribute('data-full-id') ||
      host.getAttribute('data-track-id')
    );
  }

  /**
   * Возвращает канонический список строк треков:
   *  - явные строки VK Music (включая старый .audio_row);
   *  - строки с data-audio-id, не являющиеся обёртками вокруг явных строк;
   *  - одиночные music-cell без data-audio-id (запасной вариант).
   */
  function getTrackRows(root) {
    const scope = root && typeof root.querySelectorAll === 'function' ? root : document;

    const explicit = keepInnermost(
      queryAll(EXPLICIT_ROW_SELECTOR, scope).filter(hasUsableTitle)
    );

    const genericRaw = queryAll(GENERIC_AUDIO_ROW_SELECTOR, scope)
      .filter(hasUsableTitle)
      .filter((element) => {
        return !explicit.some((row) => row === element || row.contains(element) || element.contains(row));
      });
    const generic = keepInnermost(genericRaw);

    const cellsRaw = queryAll(CELL_ROW_SELECTOR, scope)
      .filter(hasUsableTitle)
      .filter((element) => {
        const insideExplicit = explicit.some((row) => row === element || row.contains(element) || element.contains(row));
        const insideGeneric = generic.some((row) => row === element || row.contains(element) || element.contains(row));
        return !insideExplicit && !insideGeneric;
      });
    const cells = keepInnermost(cellsRaw);

    const unique = Array.from(new Set([...explicit, ...generic, ...cells]));
    unique.sort(compareDocumentOrder);
    return unique;
  }

  function getTrackInfo(row) {
    if (!row || row.nodeType !== Node.ELEMENT_NODE) {
      return null;
    }
    const titleElement = findTitleElement(row);
    const title = titleElement ? cleanText(titleElement.textContent) : '';
    if (!title) {
      return null;
    }
    const artistFromLinks = joinArtistNames(findArtistLinkNames(row));
    let artist = artistFromLinks;
    if (!artist) {
      const artistElement = findArtistElement(row);
      artist = artistElement ? cleanText(artistElement.textContent) : '';
    }
    const trackId = getTrackId(row);
    const rowKey = trackId
      ? `id:${trackId}`
      : `local:${hashString(`${artist}\u0001${title}`)}`;

    return {
      row,
      trackId,
      title,
      artist,
      rowKey
    };
  }

  /**
   * Контейнер обложки в новой вёрстке VK Музыки: ближайший positioned-предок
   * <img> обложки внутри строки (обычно 40×40), не содержащий ссылок на трек
   * или исполнителя. Именно в него безопасно встроить кнопку-бейдж, не
   * затрагивая CSS grid строки (ячейка 404×48 / 240×48).
   */
  function findCoverHost(row) {
    if (!row || typeof row.querySelectorAll !== 'function') {
      return null;
    }
    for (const image of row.querySelectorAll('img')) {
      const parent = image.parentElement;
      if (!parent || parent === row || !row.contains(parent)) {
        continue;
      }
      // Обложка не должна быть ссылкой или содержать ссылки.
      const parentLink = typeof parent.closest === 'function' ? parent.closest('a[href]') : null;
      if ((parentLink && row.contains(parentLink)) || parent.querySelector('a[href]')) {
        continue;
      }
      if (parent.closest('.vkdl-download-btn')) {
        continue;
      }
      let looksLikeCover = Boolean(parent.querySelector('[role="button"], svg, [aria-hidden="true"]'));
      if (!looksLikeCover) {
        try {
          const style = window.getComputedStyle(parent);
          looksLikeCover = style.position === 'relative' || style.position === 'absolute';
        } catch (error) {
          looksLikeCover = false;
        }
      }
      if (looksLikeCover) {
        return parent;
      }
    }
    return null;
  }

  function findTappableWrapper(row) {
    const tappable = row.querySelector('[data-testid="audiorow-tappable"]');
    if (!tappable) {
      return null;
    }
    const overlay = tappable.nextElementSibling;
    const wrapper = overlay && overlay.firstElementChild;
    if (wrapper && wrapper.querySelector('[data-testid="music-cell-title"], [data-testid="audiorow-actions"]')) {
      return wrapper;
    }
    return null;
  }

  /**
   * Куда вставить нашу кнопку, не ломая раскладку VK:
   *  - современный AudioRow с data-testid: в конец flex-обёртки;
   *  - новая вёрстка VK Музыки (data-audio-id + обложка): бейдж в контейнер обложки;
   *  - legacy .audio_row: во внутренний контейнер;
   *  - запасной вариант: в саму строку.
   * Для ячейки новой вёрстки без обложки возвращается null — лучше не показать
   * кнопку, чем сломать grid-раскладку строки.
   */
  function getInjectTarget(row) {
    if (!row || row.nodeType !== Node.ELEMENT_NODE) {
      return null;
    }
    const tappableWrapper = findTappableWrapper(row);
    if (tappableWrapper) {
      return tappableWrapper;
    }

    const coverHost = findCoverHost(row);
    if (coverHost) {
      return coverHost;
    }

    if (row.matches && row.matches(VK_CELL_MARKER_SELECTOR)) {
      return null;
    }

    const legacyInner = row.querySelector('.audio_row__inner');
    if (legacyInner) {
      return legacyInner;
    }
    return row;
  }

  /**
   * Вариант оформления кнопки: 'cover' — компактный бейдж на обложке,
   * 'inline' — обычная кнопка с подписью внутри строки.
   */
  function getInjectKind(row) {
    if (!row || row.nodeType !== Node.ELEMENT_NODE) {
      return 'inline';
    }
    if (findTappableWrapper(row)) {
      return 'inline';
    }
    return findCoverHost(row) ? 'cover' : 'inline';
  }

  function getDownloadButton(row) {
    return row ? row.querySelector('.vkdl-download-btn') : null;
  }

  // --- Определение текущего трека --------------------------------------------

  function isRowActive(row) {
    if (!row) {
      return false;
    }
    const className = typeof row.className === 'string' ? row.className : '';
    if (/(?:^|\s)(?:audio_row_playing|audio_row_current|_audio_row_playing|_audio_row_current)(?:\s|$)/.test(className)) {
      return true;
    }
    return row.getAttribute('data-playing') === '1' ||
      row.getAttribute('data-activated') === 'true' ||
      row.getAttribute('aria-current') === 'true';
  }

  function getNowPlaying() {
    let title = textOfFirst(PLAYER_TITLE_SELECTORS, document, MAX_TEXT_LENGTH);
    let artist = textOfFirst(PLAYER_ARTIST_SELECTORS, document, MAX_TEXT_LENGTH);

    if (!title && typeof navigator !== 'undefined' && navigator.mediaSession) {
      try {
        const metadata = navigator.mediaSession.metadata;
        if (metadata) {
          title = cleanText(metadata.title || '');
          if (!artist) {
            artist = cleanText(metadata.artist || metadata.album || '');
          }
        }
      } catch (error) {
        // Media Session может быть недоступен в изолированном мире.
      }
    }

    if (!title) {
      return null;
    }
    return { title, artist };
  }

  function titlesMatch(rowTitle, playerTitle) {
    if (!rowTitle || !playerTitle) {
      return false;
    }
    if (rowTitle === playerTitle) {
      return true;
    }
    if (rowTitle.length < 3 || playerTitle.length < 3) {
      return false;
    }
    return rowTitle.startsWith(playerTitle) || playerTitle.startsWith(rowTitle);
  }

  function artistsCompatible(rowArtist, playerArtist) {
    if (!rowArtist || !playerArtist) {
      return true;
    }
    if (rowArtist === playerArtist || rowArtist.includes(playerArtist) || playerArtist.includes(rowArtist)) {
      return true;
    }
    const ignored = new Set(['feat', 'ft', 'and', 'the', 'x']);
    const rowTokens = rowArtist.split(' ').filter((token) => token.length > 1 && !ignored.has(token));
    const playerTokens = new Set(playerArtist.split(' ').filter((token) => token.length > 1 && !ignored.has(token)));
    return rowTokens.some((token) => playerTokens.has(token));
  }

  function matchesNowPlaying(info, nowPlaying) {
    if (!info || !nowPlaying) {
      return false;
    }
    const rowTitle = normalizeKey(info.title);
    const playerTitle = normalizeKey(nowPlaying.title);
    if (!titlesMatch(rowTitle, playerTitle)) {
      return false;
    }
    const rowArtist = normalizeKey(info.artist);
    const playerArtist = normalizeKey(nowPlaying.artist);
    return artistsCompatible(rowArtist, playerArtist);
  }

  // --- Извлечение прямого URL из DOM ------------------------------------------

  function readAudioElementUrl(audioElement) {
    if (!audioElement) {
      return null;
    }
    const candidates = [];
    try {
      if (audioElement.currentSrc) {
        candidates.push(audioElement.currentSrc);
      }
      if (audioElement.src) {
        candidates.push(audioElement.src);
      }
      const rawSrc = audioElement.getAttribute('src');
      if (rawSrc) {
        candidates.push(rawSrc);
      }
      for (const source of audioElement.querySelectorAll('source[src]')) {
        candidates.push(source.getAttribute('src'));
      }
    } catch (error) {
      return null;
    }
    for (const candidate of candidates) {
      const normalized = normalizeAllowedMediaUrl(candidate);
      if (normalized) {
        return normalized;
      }
    }
    return null;
  }

  function readAudioElementTrackId(audioElement) {
    if (!audioElement) {
      return null;
    }
    const direct = audioElement.getAttribute('data-audio-id') ||
      audioElement.getAttribute('data-full-id') ||
      audioElement.getAttribute('data-track-id');
    if (direct) {
      return sanitizeTrackId(direct);
    }
    if (typeof audioElement.closest === 'function') {
      const host = audioElement.closest(TRACK_ID_HOST_SELECTOR);
      if (host) {
        return sanitizeTrackId(
          host.getAttribute('data-audio-id') ||
          host.getAttribute('data-full-id') ||
          host.getAttribute('data-track-id')
        );
      }
    }
    return null;
  }

  function findPageAudioUrl(trackId, allowAny) {
    if (!trackId && !allowAny) {
      return null;
    }
    let audioElements;
    try {
      audioElements = Array.from(document.querySelectorAll('audio'));
    } catch (error) {
      return null;
    }

    // Сначала проверяем элементы, которые выглядят активными.
    audioElements.sort((first, second) => {
      const firstScore = (first.paused ? 0 : 2) + (first.currentTime > 0 ? 1 : 0);
      const secondScore = (second.paused ? 0 : 2) + (second.currentTime > 0 ? 1 : 0);
      return secondScore - firstScore;
    });

    for (const audioElement of audioElements) {
      const elementTrackId = readAudioElementTrackId(audioElement);
      if (trackId) {
        if (elementTrackId !== trackId) {
          continue;
        }
      } else if (elementTrackId) {
        // Без привязки к trackId не берём <audio>, который явно относится к другому треку.
        continue;
      }
      const url = readAudioElementUrl(audioElement);
      if (url) {
        return url;
      }
    }
    return null;
  }

  function collectStringsFromJson(value, output, depth) {
    if (output.length >= 200 || depth > 4) {
      return;
    }
    if (typeof value === 'string') {
      if (value.length <= 8192) {
        output.push(value);
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        collectStringsFromJson(item, output, depth + 1);
        if (output.length >= 200) {
          break;
        }
      }
      return;
    }
    if (value && typeof value === 'object') {
      for (const key of Object.keys(value)) {
        collectStringsFromJson(value[key], output, depth + 1);
        if (output.length >= 200) {
          break;
        }
      }
    }
  }

  function readLegacyTupleUrl(holder) {
    for (const attribute of LEGACY_TUPLE_ATTRIBUTES) {
      const rawValue = holder.getAttribute(attribute);
      if (!rawValue || rawValue.length > 200000) {
        continue;
      }
      let parsed;
      try {
        parsed = JSON.parse(rawValue);
      } catch (error) {
        continue;
      }
      const strings = [];
      collectStringsFromJson(parsed, strings, 0);
      for (const candidate of strings) {
        if (isAudioFileUrl(candidate)) {
          const normalized = normalizeAllowedMediaUrl(candidate);
          if (normalized) {
            return normalized;
          }
        }
      }
    }
    return null;
  }

  function findDomMediaUrl(row) {
    const holders = [row];
    if (typeof row.closest === 'function') {
      const host = row.closest(TRACK_ID_HOST_SELECTOR);
      if (host && host !== row) {
        holders.push(host);
      }
    }

    for (const holder of holders) {
      // 1. Явные data-атрибуты с медиа-URL.
      for (const attribute of DIRECT_MEDIA_ATTRIBUTES) {
        const rawValue = holder.getAttribute(attribute);
        if (!rawValue) {
          continue;
        }
        const normalized = normalizeExplicitMediaUrl(rawValue);
        if (normalized) {
          return normalized;
        }
      }

      // 2. Старый JSON-атрибут data-audio: только готовый прямой URL, без unmask.
      const legacyUrl = readLegacyTupleUrl(holder);
      if (legacyUrl) {
        return legacyUrl;
      }

      // 3. Ссылки на аудиофайл внутри строки.
      for (const link of holder.querySelectorAll('a[href]')) {
        const href = link.getAttribute('href');
        if (!href) {
          continue;
        }
        const hasDownloadAttribute = link.hasAttribute('download');
        let normalized = null;
        if (hasDownloadAttribute) {
          normalized = normalizeExplicitMediaUrl(href);
        } else if (isAudioFileUrl(href)) {
          normalized = normalizeAllowedMediaUrl(href);
        }
        if (normalized) {
          return normalized;
        }
      }

      // 4. Встроенный <audio>/<source> в самой строке.
      for (const audioElement of holder.querySelectorAll('audio')) {
        const url = readAudioElementUrl(audioElement);
        if (url) {
          return url;
        }
      }
    }
    return null;
  }

  // --- Сопоставление с захваченными URL --------------------------------------

  function freshBridgeRecord(record, now) {
    if (!record || typeof record !== 'object') {
      return null;
    }
    if (typeof record.capturedAt !== 'number' || !Number.isFinite(record.capturedAt)) {
      return null;
    }
    if (record.capturedAt > now + 60000 || now - record.capturedAt > BRIDGE_URL_TTL_MS) {
      return null;
    }
    const normalized = normalizeAllowedMediaUrl(record.url);
    if (!normalized) {
      return null;
    }
    const fresh = {
      trackId: sanitizeTrackId(record.trackId),
      url: normalized,
      capturedAt: record.capturedAt
    };
    const fileExtension = normalizeFileExtension(record.fileExtension);
    if (fileExtension) {
      fresh.fileExtension = fileExtension;
    }
    return fresh;
  }

  function bridgeResult(record, source) {
    const resolved = { url: record.url, source };
    if (record.fileExtension) {
      resolved.fileExtension = record.fileExtension;
    }
    return resolved;
  }

  /**
   * Возвращает { url, source } либо null.
   * Никаких сетевых запросов и попыток обойти ограничения здесь нет:
   * используются только DOM-данные и URL, уже присвоенные страницей аудиоэлементу.
   */
  function resolveUrl(row, info, bridgeSnapshot) {
    if (!row || !info) {
      return null;
    }
    const now = Date.now();
    const nowPlaying = getNowPlaying();
    const currentByMeta = matchesNowPlaying(info, nowPlaying);
    const rowIsCurrent = isRowActive(row) || currentByMeta;

    // 1. Прямой URL в атрибутах/ссылке/вложенном audio текущей строки.
    const domUrl = findDomMediaUrl(row);
    if (domUrl) {
      return { url: domUrl, source: 'dom' };
    }

    // 2. URL, который страница присвоила аудиоэлементу после клика по этому треку.
    if (info.trackId && bridgeSnapshot && bridgeSnapshot.byTrack instanceof Map) {
      const record = freshBridgeRecord(bridgeSnapshot.byTrack.get(info.trackId), now);
      if (record) {
        return bridgeResult(record, 'bridge-track');
      }
    }

    // 3. <audio> в DOM с совпадающим data-id трека.
    const audioByTrackId = findPageAudioUrl(info.trackId, false);
    if (audioByTrackId) {
      return { url: audioByTrackId, source: 'audio-element-track-id' };
    }

    // 4. Трек сейчас играет/активен: используем последний прямой URL,
    //    только если он не привязан к другому треку.
    if (rowIsCurrent) {
      const lastDirect = freshBridgeRecord(bridgeSnapshot && bridgeSnapshot.lastDirect, now);
      if (lastDirect && (!lastDirect.trackId || lastDirect.trackId === info.trackId)) {
        return bridgeResult(lastDirect, 'bridge-current');
      }
      const pageAudio = findPageAudioUrl(null, true);
      if (pageAudio) {
        return { url: pageAudio, source: 'audio-element-current' };
      }
    }

    return null;
  }

  // --- Определение страницы VK Музыки -----------------------------------------

  function isMusicPage(rawUrl) {
    let parsed;
    try {
      parsed = new URL(typeof rawUrl === 'string' ? rawUrl : window.location.href);
    } catch (error) {
      return false;
    }
    if (parsed.protocol !== 'https:') {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    if (host === 'music.vk.com' || host === 'music.vk.ru') {
      return true;
    }
    if (host === 'vk.com' || host === 'vk.ru') {
      return /^\/(?:audio|audios|music|playlist|album|artist|search)(?:[\/_\-]|\d|$)/i.test(parsed.pathname || '');
    }
    return false;
  }

  window.VKMusicDownloaderAdapter = Object.freeze({
    version: VERSION,
    getTrackRows,
    getTrackInfo,
    getInjectTarget,
    getInjectKind,
    getDownloadButton,
    getNowPlaying,
    matchesNowPlaying,
    resolveUrl,
    normalizeAllowedMediaUrl,
    isAllowedMediaUrl,
    isAudioFileUrl,
    isMusicPage
  });
})();
