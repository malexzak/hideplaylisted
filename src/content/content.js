/**
 * YouTube Playlist Video Hider - Content Script
 * Filters YouTube homepage recommendation cards matching the user's selected playlists.
 */

(() => {
  const WATCH_LATER_ID = 'WL';
  const WATCH_LATER_TITLE = 'Watch Later';
  const VALID_PREFIXES = ['PL', 'LL', 'FL', 'LM', 'UU'];
  const HIDE_ACTIVE_CLASS = 'yph-hide-active';
  const HIDDEN_CLASS = 'yph-hidden';
  const DIMMED_CLASS = 'yph-dimmed';
  const BADGE_CLASS = 'yph-badge';
  const INFINITE_SCROLL_THROTTLE_MS = 450;
  const ALLOWED_INNERTUBE_ENDPOINTS = new Set([
    '/youtubei/v1/browse',
    '/youtubei/v1/guide',
  ]);
  const INNERTUBE_TIMEOUT_MS = 15000;
  const FALLBACK_CLIENT_VERSION = '2.20260101.00.00';

  const state = {
    enabled: true,
    hideMode: 'hide',
    selectedPlaylistIds: [WATCH_LATER_ID],
    hiddenIdsSet: new Set(),
    hiddenMap: {},
  };

  let scanScheduled = false;
  let lastScrollTriggerAt = 0;
  let currentFilteredCount = 0;
  let cachedLocalizedWatchLaterLabel = null;

  init();

  async function init() {
    await loadSettings();

    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'local') return;
      const relevant = (
        changes.enabled
        || changes.hideMode
        || changes.selectedPlaylistIds
        || changes.hiddenVideoIds
        || changes.hiddenVideoMap
      );
      if (!relevant) return;
      applyStorageChanges(changes);
      scheduleScan();
    });

    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (!message || typeof message.action !== 'string') return false;

      if (message.action === 'EXTRACT_DOM_PLAYLISTS') {
        sendResponse({ playlists: extractDOMPlaylists() });
        return false;
      }

      if (message.action === 'GET_PAGE_STATS') {
        sendResponse({
          isHomePage: isHomePage(),
          filteredCount: isHomePage() ? currentFilteredCount : 0,
        });
        return false;
      }

      if (message.action === 'INNERTUBE_REQUEST') {
        handleInnertubeRequest(message)
          .then((result) => sendResponse(result))
          .catch((err) => sendResponse({ ok: false, error: err?.message || 'Request failed' }));
        return true;
      }

      return false;
    });

    setupWatchLaterListener();
    setupNavigationListeners();
    observeDOM();
    scanAndFilterPage();
    checkAccountAndEnsureFresh();
  }

  async function notifyActiveAccount() {
    if (document.visibilityState !== 'visible') return null;
    const accountKey = buildAccountKey(extractTabYtConfig());
    if (!accountKey) return null;
    try {
      return await chrome.runtime.sendMessage({ action: 'ACCOUNT_CHECK', accountKey });
    } catch {
      return null;
    }
  }

  async function checkAccountAndEnsureFresh() {
    const res = await notifyActiveAccount();
    if (!res?.switched) {
      requestFreshSyncIfNeeded();
    }
  }

  function requestFreshSyncIfNeeded() {
    if (!state.enabled || !isHomePage()) return;
    try {
      chrome.runtime.sendMessage({ action: 'ENSURE_FRESH' }).catch(() => {});
    } catch {
      // Context invalidated
    }
  }

  async function loadSettings() {
    try {
      const data = await chrome.storage.local.get([
        'enabled',
        'hideMode',
        'selectedPlaylistIds',
        'hiddenVideoIds',
        'hiddenVideoMap',
      ]);
      state.enabled = data.enabled !== undefined ? Boolean(data.enabled) : true;
      state.hideMode = data.hideMode === 'dim' ? 'dim' : 'hide';
      state.selectedPlaylistIds = Array.isArray(data.selectedPlaylistIds)
        ? data.selectedPlaylistIds
        : [WATCH_LATER_ID];
      state.hiddenIdsSet = new Set(Array.isArray(data.hiddenVideoIds) ? data.hiddenVideoIds : []);
      state.hiddenMap = data.hiddenVideoMap && typeof data.hiddenVideoMap === 'object'
        ? data.hiddenVideoMap
        : {};
    } catch {
      // Extension context may be invalidated during reload
    }
  }

  function applyStorageChanges(changes) {
    if (changes.enabled) {
      state.enabled = Boolean(changes.enabled.newValue);
    }
    if (changes.hideMode) {
      state.hideMode = changes.hideMode.newValue === 'dim' ? 'dim' : 'hide';
    }
    if (changes.selectedPlaylistIds) {
      state.selectedPlaylistIds = Array.isArray(changes.selectedPlaylistIds.newValue)
        ? changes.selectedPlaylistIds.newValue
        : [WATCH_LATER_ID];
    }
    if (changes.hiddenVideoIds) {
      state.hiddenIdsSet = new Set(
        Array.isArray(changes.hiddenVideoIds.newValue) ? changes.hiddenVideoIds.newValue : [],
      );
    }
    if (changes.hiddenVideoMap) {
      state.hiddenMap = changes.hiddenVideoMap.newValue && typeof changes.hiddenVideoMap.newValue === 'object'
        ? changes.hiddenVideoMap.newValue
        : {};
    }
  }

  function scheduleScan() {
    if (scanScheduled) return;
    scanScheduled = true;
    requestAnimationFrame(() => {
      scanScheduled = false;
      scanAndFilterPage();
    });
  }

  function isOnlyExtensionBadgeMutation(mutation) {
    const nodes = [...mutation.addedNodes, ...mutation.removedNodes];
    if (nodes.length === 0) return true;
    return nodes.every(
      (node) => node instanceof Element && node.classList.contains(BADGE_CLASS),
    );
  }

  function observeDOM() {
    const target = document.body || document.documentElement;
    if (!target) return;

    const observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        if (mutation.type === 'attributes') {
          scheduleScan();
          break;
        }
        if (mutation.addedNodes.length === 0 && mutation.removedNodes.length === 0) continue;
        if (!isOnlyExtensionBadgeMutation(mutation)) {
          scheduleScan();
          break;
        }
      }
    });

    observer.observe(target, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['href'],
    });
  }

  function isHomePage() {
    const path = window.location.pathname;
    return path === '/' || path === '';
  }

  function getHomeBrowseContainer() {
    const explicit = document.querySelector('ytd-browse[page-subtype="home"]:not([hidden])')
      || document.querySelector('ytd-browse[page-subtype="home"]');
    if (explicit) return explicit;
    if (!isHomePage()) return null;

    const candidates = document.querySelectorAll('ytd-page-manager > ytd-browse');
    for (const candidate of candidates) {
      if (candidate.hasAttribute('hidden')) continue;
      const subtype = candidate.getAttribute('page-subtype');
      if (!subtype || subtype === 'home') return candidate;
    }
    for (const candidate of candidates) {
      const subtype = candidate.getAttribute('page-subtype');
      if (!subtype || subtype === 'home') return candidate;
    }
    return null;
  }

  function setHideGridReflowActive(active) {
    document.documentElement.classList.toggle(HIDE_ACTIVE_CLASS, Boolean(active));
  }

  function scanAndFilterPage() {
    if (!state.enabled || state.hiddenIdsSet.size === 0) {
      unhideAll();
      currentFilteredCount = 0;
      setHideGridReflowActive(false);
      return;
    }

    if (!isHomePage()) {
      unhideNonHomeElements();
      currentFilteredCount = 0;
      setHideGridReflowActive(false);
      return;
    }

    const container = getHomeBrowseContainer();
    if (!container) {
      setHideGridReflowActive(false);
      return;
    }

    const cards = container.querySelectorAll('ytd-rich-item-renderer');
    let filteredCount = 0;

    for (const card of cards) {
      const browseParent = card.closest('ytd-browse');
      const subtype = browseParent?.getAttribute('page-subtype');
      if (subtype && subtype !== 'home') {
        restoreCard(card);
        continue;
      }

      if (processVideoCard(card)) {
        filteredCount++;
      }
    }

    currentFilteredCount = filteredCount;
    setHideGridReflowActive(state.hideMode === 'hide' && filteredCount > 0);
    triggerInfiniteScrollIfNeeded(container);
  }

  function triggerInfiniteScrollIfNeeded(container) {
    if (!isHomePage() || !state.enabled || state.hideMode !== 'hide' || currentFilteredCount === 0) {
      return;
    }

    const now = Date.now();
    if (now - lastScrollTriggerAt < INFINITE_SCROLL_THROTTLE_MS) return;

    const continuation = container.querySelector('ytd-continuation-item-renderer');
    if (!continuation) return;

    const rect = continuation.getBoundingClientRect();
    if (rect.top <= window.innerHeight + 1200) {
      lastScrollTriggerAt = now;
      window.dispatchEvent(new Event('scroll'));
    }
  }

  function processVideoCard(card) {
    const videoId = extractVideoId(card);
    if (!videoId || !state.hiddenIdsSet.has(videoId)) {
      restoreCard(card);
      return false;
    }

    const info = state.hiddenMap[videoId];
    const playlistName = info?.playlistTitle || WATCH_LATER_TITLE;
    const targetMode = state.hideMode;

    // Skip DOM writes if the card is already in the exact target state
    if (card.dataset.yphMode === targetMode && card.dataset.yphPlaylist === playlistName) {
      return true;
    }

    card.dataset.yphMode = targetMode;
    card.dataset.yphPlaylist = playlistName;

    if (targetMode === 'hide') {
      card.classList.add(HIDDEN_CLASS);
      card.classList.remove(DIMMED_CLASS);
      removeBadge(card);
    } else {
      card.classList.remove(HIDDEN_CLASS);
      card.classList.add(DIMMED_CLASS);
      upsertBadge(card, playlistName);
    }

    return true;
  }

  function restoreCard(card) {
    if (!card.dataset.yphMode) return;
    card.classList.remove(HIDDEN_CLASS, DIMMED_CLASS);
    delete card.dataset.yphMode;
    delete card.dataset.yphPlaylist;
    removeBadge(card);
  }

  function unhideAll() {
    const filtered = document.querySelectorAll('[data-yph-mode]');
    for (const card of filtered) {
      restoreCard(card);
    }
  }

  function unhideNonHomeElements() {
    const filtered = document.querySelectorAll('[data-yph-mode]');
    for (const card of filtered) {
      if (!card.closest('ytd-browse[page-subtype="home"]')) {
        restoreCard(card);
      }
    }
  }

  function upsertBadge(card, playlistName) {
    const labelText = `In ${playlistName}`;
    let badge = card.querySelector(`:scope > .${BADGE_CLASS}`);
    if (!badge) {
      badge = document.createElement('div');
      badge.className = BADGE_CLASS;

      const dot = document.createElement('span');
      dot.className = 'yph-badge-dot';
      dot.setAttribute('aria-hidden', 'true');

      const text = document.createElement('span');
      text.className = 'yph-badge-text';
      text.textContent = labelText;

      badge.appendChild(dot);
      badge.appendChild(text);
      card.appendChild(badge);
      return;
    }

    const textEl = badge.querySelector('.yph-badge-text');
    if (textEl && textEl.textContent !== labelText) {
      textEl.textContent = labelText;
    }
  }

  function removeBadge(card) {
    const badge = card.querySelector(`:scope > .${BADGE_CLASS}`);
    if (badge) badge.remove();
  }

  function extractVideoId(card) {
    const anchor = card.querySelector(
      'a#thumbnail[href*="v="], a#thumbnail[href*="/shorts/"], a#video-title-link[href*="v="], a#video-title-link[href*="/shorts/"], a.ytd-thumbnail[href*="v="], a.ytd-thumbnail[href*="/shorts/"], a[href*="/watch?v="], a[href*="/watch?"][href*="v="], a[href*="/shorts/"]',
    );
    if (!anchor) return null;

    const href = anchor.getAttribute('href');
    if (!href) return null;

    const match = href.match(/[?&]v=([a-zA-Z0-9_-]{11})/) || href.match(/\/shorts\/([a-zA-Z0-9_-]{11})/);
    return match ? match[1] : null;
  }

  function setupNavigationListeners() {
    const handleNavigation = () => {
      if (!isHomePage()) {
        unhideNonHomeElements();
        currentFilteredCount = 0;
        setHideGridReflowActive(false);
        notifyActiveAccount();
      } else {
        scheduleScan();
        checkAccountAndEnsureFresh();
      }
    };

    window.addEventListener('yt-navigate-finish', handleNavigation);
    window.addEventListener('popstate', handleNavigation);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        checkAccountAndEnsureFresh();
      }
    });
  }

  const VIDEO_CARD_SELECTOR = 'ytd-rich-item-renderer, ytd-compact-video-renderer, ytd-grid-video-renderer, ytd-video-renderer, ytd-playlist-video-renderer, yt-lockup-view-model';
  const MENU_CONTAINER_TAGS = new Set([
    'ytd-menu-popup-renderer',
    'ytd-menu-renderer',
    'tp-yt-paper-listbox',
    'yt-list-view-model',
  ]);
  const MENU_ITEM_TAGS = new Set([
    'ytd-menu-service-item-renderer',
    'yt-list-item-view-model',
    'tp-yt-paper-item',
    'ytd-playlist-add-to-option-renderer',
  ]);

  function getLocalizedWatchLaterLabel() {
    if (cachedLocalizedWatchLaterLabel !== null) {
      return cachedLocalizedWatchLaterLabel || null;
    }

    const link = document.querySelector(
      'ytd-guide-entry-renderer a[href="/playlist?list=WL"], ytd-guide-entry-renderer a[href*="/playlist?list=WL&"], ytd-mini-guide-entry-renderer a[href="/playlist?list=WL"], ytd-mini-guide-entry-renderer a[href*="/playlist?list=WL&"]',
    );
    if (!link) return null;

    const ignoredLabels = new Set(['view full playlist', 'play all', 'shuffle']);
    const candidates = [
      link.getAttribute('title'),
      link.getAttribute('aria-label'),
      (link.textContent || '').split('\n')[0],
    ];
    for (const raw of candidates) {
      const label = (raw || '').trim().toLowerCase();
      if (!label || label.length > 60 || ignoredLabels.has(label)) continue;
      if (label === 'watch later') {
        cachedLocalizedWatchLaterLabel = '';
        return null;
      }
      cachedLocalizedWatchLaterLabel = label;
      return label;
    }
    return null;
  }

  function detectWatchLaterClick(target) {
    if (target.closest('a[href], ytd-guide-entry-renderer, ytd-mini-guide-entry-renderer')) {
      return { matched: false, removed: false };
    }

    const localizedLabel = getLocalizedWatchLaterLabel();
    const matchesWatchLaterText = (text) => (
      text.includes('watch later')
      || (localizedLabel !== null && text.includes(localizedLabel))
    );

    let current = target;
    for (let i = 0; i < 8 && current && current !== document.body; i++) {
      if (current.matches(VIDEO_CARD_SELECTOR)) {
        break;
      }

      const tag = current.tagName.toLowerCase();
      const role = (current.getAttribute('role') || '').toLowerCase();

      if (MENU_CONTAINER_TAGS.has(tag) || role === 'menu' || role === 'listbox') {
        current = current.parentElement;
        continue;
      }

      const ariaLabel = (current.getAttribute('aria-label') || '').toLowerCase();
      const title = (current.getAttribute('title') || '').toLowerCase();
      const tooltip = (current.getAttribute('data-tooltip-text') || '').toLowerCase();

      const hasWatchLaterLabel = (
        matchesWatchLaterText(ariaLabel)
        || matchesWatchLaterText(title)
        || matchesWatchLaterText(tooltip)
      );

      const trimmedText = (current.textContent || '').trim().toLowerCase();
      const isMenuItemLike = (
        tag.includes('item')
        || tag.includes('checkbox')
        || tag.includes('option')
        || role === 'menuitem'
        || role === 'menuitemcheckbox'
        || role === 'checkbox'
        || role === 'option'
      );
      const isMenuWatchLater = isMenuItemLike
        && trimmedText.length > 0
        && trimmedText.length <= 80
        && matchesWatchLaterText(trimmedText);

      if (hasWatchLaterLabel || isMenuWatchLater) {
        const label = `${ariaLabel} ${title} ${tooltip}`;
        const isChecked = current.getAttribute('aria-pressed') === 'true'
          || current.getAttribute('aria-checked') === 'true'
          || current.hasAttribute('toggled')
          || current.hasAttribute('checked');

        // Clicking an already-added Watch Later button removes the video
        const removed = isChecked
          || label.includes('added to watch later')
          || label.includes('remove from watch later');

        return { matched: true, removed };
      }

      // Stop at a non-Watch-Later menu item boundary so clicks don't bleed upward
      if (
        MENU_ITEM_TAGS.has(tag)
        || role === 'menuitem'
        || role === 'menuitemcheckbox'
      ) {
        return { matched: false, removed: false };
      }

      current = current.parentElement;
    }

    return { matched: false, removed: false };
  }

  function isHomePageCard(card) {
    if (!isHomePage()) return false;
    const browseParent = card.closest('ytd-browse');
    if (!browseParent) return true;
    const subtype = browseParent.getAttribute('page-subtype');
    return !subtype || subtype === 'home';
  }

  function setupWatchLaterListener() {
    document.addEventListener('click', (event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;

      const detection = detectWatchLaterClick(target);
      if (!detection.matched) return;
      if (!state.selectedPlaylistIds.includes(WATCH_LATER_ID)) return;

      const card = target.closest(VIDEO_CARD_SELECTOR);
      let videoId = card ? extractVideoId(card) : null;

      if (!videoId && window.location.pathname === '/watch') {
        const match = window.location.search.match(/[?&]v=([a-zA-Z0-9_-]{11})/);
        if (match) videoId = match[1];
      }

      if (videoId) {
        if (detection.removed) {
          if (state.hiddenMap[videoId]?.playlistId === WATCH_LATER_ID) {
            state.hiddenIdsSet.delete(videoId);
            delete state.hiddenMap[videoId];
          }
        } else {
          state.hiddenIdsSet.add(videoId);
          if (!state.hiddenMap[videoId]) {
            state.hiddenMap[videoId] = {
              playlistId: WATCH_LATER_ID,
              playlistTitle: WATCH_LATER_TITLE,
            };
          }
        }

        if (state.enabled && isHomePage()) {
          const homeCard = target.closest('ytd-rich-item-renderer');
          if (homeCard && isHomePageCard(homeCard)) {
            const wasFiltered = Boolean(homeCard.dataset.yphMode);
            const isNowFiltered = processVideoCard(homeCard);
            currentFilteredCount = Math.max(
              0,
              currentFilteredCount + (isNowFiltered ? 1 : 0) - (wasFiltered ? 1 : 0),
            );
            setHideGridReflowActive(state.hideMode === 'hide' && currentFilteredCount > 0);
          }
          scheduleScan();
        }
      }

      try {
        chrome.runtime
          .sendMessage({
            action: 'WATCH_LATER_ADDED',
            videoId,
            removed: detection.removed,
          })
          .catch(() => {});
      } catch {
        // Context invalidated
      }
    }, true);
  }

  function normalizePlaylistId(rawId) {
    if (typeof rawId !== 'string') return null;
    const trimmed = rawId.trim();
    if (!trimmed) return null;
    if (trimmed === 'VLWL') return WATCH_LATER_ID;
    if (trimmed.startsWith('VL') && trimmed.length >= 4) {
      const candidate = trimmed.slice(2);
      if (VALID_PREFIXES.some((prefix) => candidate.startsWith(prefix))) {
        return candidate;
      }
    }
    return trimmed;
  }

  function extractTabYtConfig() {
    let apiKey = null;
    let clientVersion = FALLBACK_CLIENT_VERSION;
    let loggedIn = null;
    let sessionIndex = null;
    let delegatedSessionId = null;
    let visitorData = null;
    let datasyncId = null;

    const scripts = document.scripts;
    for (let i = 0; i < scripts.length; i++) {
      const script = scripts[i];
      if (script.src) continue;
      const text = script.textContent || '';
      if (!text.includes('INNERTUBE_API_KEY') && !text.includes('ytcfg.set')) continue;

      const apiKeyMatch = text.match(/"INNERTUBE_API_KEY"\s*:\s*"([a-zA-Z0-9_-]+)"/);
      if (apiKeyMatch) apiKey = apiKeyMatch[1];

      const clientVersionMatch = text.match(/"INNERTUBE_CLIENT_VERSION"\s*:\s*"([^"]+)"/);
      if (clientVersionMatch) clientVersion = clientVersionMatch[1];

      const loggedInMatch = text.match(/"LOGGED_IN"\s*:\s*(true|false)/);
      if (loggedInMatch) loggedIn = loggedInMatch[1] === 'true';

      const sessionIndexMatch = text.match(/"SESSION_INDEX"\s*:\s*"?(\d+)"?/);
      if (sessionIndexMatch) sessionIndex = sessionIndexMatch[1];

      const delegatedSessionIdMatch = text.match(/"DELEGATED_SESSION_ID"\s*:\s*"([^"]+)"/);
      if (delegatedSessionIdMatch) delegatedSessionId = delegatedSessionIdMatch[1];

      const visitorDataMatch = text.match(/"VISITOR_DATA"\s*:\s*"([^"]+)"/);
      if (visitorDataMatch) visitorData = visitorDataMatch[1];

      const datasyncIdMatch = text.match(/"DATASYNC_ID"\s*:\s*"([^"]+)"/);
      if (datasyncIdMatch) datasyncId = datasyncIdMatch[1];
    }

    return {
      apiKey,
      clientVersion,
      loggedIn,
      sessionIndex,
      delegatedSessionId,
      visitorData,
      datasyncId,
    };
  }

  function buildAccountKey(config) {
    if (!config) return null;
    if (config.loggedIn === false) return 'signed_out';
    if (config.datasyncId) return `ds:${config.datasyncId}`;
    if (config.sessionIndex != null || config.delegatedSessionId) {
      return `idx:${config.sessionIndex ?? ''}|del:${config.delegatedSessionId ?? ''}`;
    }
    return null;
  }

  function getCookieValue(name) {
    const cookieStr = document.cookie;
    if (!cookieStr) return null;
    const parts = cookieStr.split(';');
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const eqIndex = part.indexOf('=');
      if (eqIndex !== -1 && part.slice(0, eqIndex).trim() === name) {
        return part.slice(eqIndex + 1);
      }
    }
    return null;
  }

  async function sha1Hex(input) {
    const bytes = new TextEncoder().encode(input);
    const digest = await crypto.subtle.digest('SHA-1', bytes);
    return Array.from(new Uint8Array(digest))
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join('');
  }

  async function buildSapisidAuthHeader() {
    if (!globalThis.crypto?.subtle) return null;
    const origin = window.location.origin;
    const timestamp = Math.floor(Date.now() / 1000);
    const sapisid = getCookieValue('SAPISID') || getCookieValue('__Secure-3PAPISID');
    const sapisid1p = getCookieValue('__Secure-1PAPISID');
    const sapisid3p = getCookieValue('__Secure-3PAPISID');

    const entries = [
      ['SAPISIDHASH', sapisid],
      ['SAPISID1PHASH', sapisid1p],
      ['SAPISID3PHASH', sapisid3p],
    ];

    const parts = [];
    for (const [scheme, value] of entries) {
      if (!value) continue;
      const hash = await sha1Hex(`${timestamp} ${value} ${origin}`);
      parts.push(`${scheme} ${timestamp}_${hash}`);
    }

    return parts.length > 0 ? parts.join(' ') : null;
  }

  async function handleInnertubeRequest(message) {
    const endpoint = message?.endpoint;
    if (!ALLOWED_INNERTUBE_ENDPOINTS.has(endpoint)) {
      return { ok: false, reason: 'disallowed_endpoint', loggedIn: null, accountKey: null };
    }

    const config = extractTabYtConfig();
    const accountKey = buildAccountKey(config);
    if (!config.apiKey) {
      return { ok: false, reason: 'no_api_key', loggedIn: config.loggedIn, accountKey };
    }

    const headers = {
      'Content-Type': 'application/json',
      'X-Origin': window.location.origin,
      'X-YouTube-Client-Name': '1',
      'X-YouTube-Client-Version': config.clientVersion,
    };
    if (config.loggedIn !== false) {
      const authHeader = await buildSapisidAuthHeader();
      if (authHeader) {
        headers.Authorization = authHeader;
      }
      if (config.sessionIndex != null) {
        headers['X-Goog-AuthUser'] = String(config.sessionIndex);
      }
      if (config.delegatedSessionId) {
        headers['X-Goog-PageId'] = String(config.delegatedSessionId);
      }
    }
    if (config.visitorData) {
      headers['X-Goog-Visitor-Id'] = String(config.visitorData);
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), INNERTUBE_TIMEOUT_MS);
    try {
      const url = `${window.location.origin}${endpoint}?key=${encodeURIComponent(config.apiKey)}`;
      const response = await fetch(url, {
        method: 'POST',
        credentials: 'include',
        headers,
        body: JSON.stringify({
          ...(message.body || {}),
          context: {
            client: {
              clientName: 'WEB',
              clientVersion: config.clientVersion,
            },
          },
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        return { ok: false, status: response.status, loggedIn: config.loggedIn, accountKey };
      }

      const data = await response.json();
      return { ok: true, data, loggedIn: config.loggedIn, accountKey };
    } catch (err) {
      return {
        ok: false,
        error: err?.message || 'Request failed',
        loggedIn: config.loggedIn,
        accountKey,
      };
    } finally {
      clearTimeout(timeoutId);
    }
  }

  function extractDOMPlaylists() {
    const map = new Map();
    const links = document.querySelectorAll('a[href*="/playlist?list="]');
    const ignoredTitles = new Set(['view full playlist', 'play all', 'shuffle']);

    for (const link of links) {
      const href = link.getAttribute('href') || '';
      const match = href.match(/[?&]list=([a-zA-Z0-9_-]+)/);
      if (!match) continue;

      const id = normalizePlaylistId(match[1]);
      if (!id || id === WATCH_LATER_ID) continue;
      if (!VALID_PREFIXES.some((prefix) => id.startsWith(prefix))) continue;

      let title = (link.textContent || '').trim();
      if (title.includes('\n')) {
        title = title.split('\n')[0].trim();
      }
      if (!title) {
        title = (link.getAttribute('title') || link.getAttribute('aria-label') || '').trim();
      }
      const lowerTitle = title.toLowerCase();
      if (
        !title
        || title.length > 100
        || ignoredTitles.has(lowerTitle)
        || /^\d+:\d+(?::\d+)?$/.test(title)
        || /^\d[\d,.\s]*\s*videos?$/i.test(title)
        || map.has(id)
      ) {
        continue;
      }

      map.set(id, { id, title, count: null });
    }

    return Array.from(map.values());
  }
})();
