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

      return false;
    });

    setupWatchLaterListener();
    setupNavigationListeners();
    observeDOM();
    scanAndFilterPage();
    requestFreshSyncIfNeeded();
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
      } else {
        scheduleScan();
        requestFreshSyncIfNeeded();
      }
    };

    window.addEventListener('yt-navigate-finish', handleNavigation);
    window.addEventListener('popstate', handleNavigation);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        requestFreshSyncIfNeeded();
      }
    });
  }

  const VIDEO_CARD_SELECTOR = 'ytd-rich-item-renderer, ytd-compact-video-renderer, ytd-grid-video-renderer, ytd-video-renderer, ytd-playlist-video-renderer';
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

  function detectWatchLaterClick(target) {
    if (target.closest('a[href], ytd-guide-entry-renderer, ytd-mini-guide-entry-renderer')) {
      return { matched: false, removed: false };
    }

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
        ariaLabel.includes('watch later')
        || title.includes('watch later')
        || tooltip.includes('watch later')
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
        && trimmedText.includes('watch later');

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
          if (card && isHomePageCard(card)) {
            const wasFiltered = Boolean(card.dataset.yphMode);
            const isNowFiltered = processVideoCard(card);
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
