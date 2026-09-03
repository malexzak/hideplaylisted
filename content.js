/**
 * YouTube Playlist Video Hider - Content Script
 * Scans YouTube homepage / grid video items and hides those present in user's selected playlists.
 */

(function () {
  let state = {
    enabled: true,
    hideMode: 'hide',
    selectedPlaylistIds: ['WL'],
    hiddenIdsSet: new Set(),
    hiddenMap: {}
  };

  let isScheduled = false;

  // Load state from local storage and start observing DOM
  init();

  async function init() {
    await loadSettings();

    // Listen for live storage updates (e.g. background sync completes or user changes popup options)
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName === 'local') {
        loadSettings().then(scanAndFilterPage);
      }
    });

    // Listen for Watch Later additions via user interaction
    setupWatchLaterListener();

    // Listen for YouTube SPA navigation events
    setupNavigationListeners();

    // Start DOM Mutation Observer
    observeDOM();

    // Initial DOM scan
    scanAndFilterPage();
  }

  async function loadSettings() {
    try {
      const data = await chrome.storage.local.get(['enabled', 'hideMode', 'selectedPlaylistIds', 'hiddenVideoIds', 'hiddenVideoMap']);
      state.enabled = data.enabled !== undefined ? data.enabled : true;
      state.hideMode = data.hideMode || 'hide';
      state.selectedPlaylistIds = data.selectedPlaylistIds !== undefined ? data.selectedPlaylistIds : ['WL'];
      state.hiddenIdsSet = new Set(data.hiddenVideoIds || []);
      state.hiddenMap = data.hiddenVideoMap || {};
    } catch (err) {
      console.error('[YouTube Playlist Hider] Content script failed to load settings:', err);
    }
  }

  function scheduleScan() {
    if (isScheduled) return;
    isScheduled = true;
    requestAnimationFrame(() => {
      scanAndFilterPage();
      isScheduled = false;
    });
  }

  function observeDOM() {
    const observer = new MutationObserver((mutations) => {
      let shouldScan = false;
      for (const m of mutations) {
        if (m.addedNodes.length > 0) {
          shouldScan = true;
          break;
        }
      }
      if (shouldScan) {
        scheduleScan();
      }
    });

    // Observe body for changes (handles SPA navigation & infinite scroll)
    const targetNode = document.body || document.documentElement;
    if (targetNode) {
      observer.observe(targetNode, { childList: true, subtree: true });
    }
  }

  /**
   * Scans video elements exclusively on the YouTube homepage and applies hiding logic
   */
  function scanAndFilterPage() {
    if (!state.enabled || state.hiddenIdsSet.size === 0) {
      // Clean up previously hidden elements if extension disabled or set is empty
      unhideAll();
      return;
    }

    // Only hide videos on the YouTube home page
    if (!isHomePage()) {
      unhideNonHomeElements();
      return;
    }

    // Select video cards strictly on the homepage
    // Modern YouTube homepage renders cards as ytd-rich-item-renderer inside ytd-browse[page-subtype="home"]
    const homeBrowse = document.querySelector('ytd-browse[page-subtype="home"]');
    const container = homeBrowse || (isHomePage() ? document.querySelector('ytd-page-manager > ytd-browse') : null);
    if (!container) return;

    // Double check container is not a channel or other non-home browse page
    const subtype = container.getAttribute('page-subtype');
    if (subtype && subtype !== 'home') {
      return;
    }

    const cards = container.querySelectorAll('ytd-rich-item-renderer');

    for (const card of cards) {
      // Ensure the card actually belongs to the home page container and not a channel/other view
      const browseParent = card.closest('ytd-browse');
      if (browseParent && browseParent.getAttribute('page-subtype') && browseParent.getAttribute('page-subtype') !== 'home') {
        continue;
      }
      processVideoCard(card);
    }

    triggerInfiniteScrollIfNeeded();
  }

  /**
   * Triggers YouTube infinite scroll if hiding videos leaves too few items in the viewport
   */
  function triggerInfiniteScrollIfNeeded() {
    if (!isHomePage() || !state.enabled || state.hideMode !== 'hide') return;

    const homeBrowse = document.querySelector('ytd-browse[page-subtype="home"]');
    const continuation = homeBrowse
      ? homeBrowse.querySelector('ytd-continuation-item-renderer')
      : document.querySelector('ytd-continuation-item-renderer');
    if (!continuation) return;

    const rect = continuation.getBoundingClientRect();
    if (rect.top <= window.innerHeight + 1200) {
      window.dispatchEvent(new Event('scroll'));
      document.dispatchEvent(new Event('scroll'));
    }
  }

  function processVideoCard(card) {
    const videoId = extractVideoId(card);
    if (!videoId) return;

    const isMatch = state.hiddenIdsSet.has(videoId);

    if (isMatch) {
      const matchInfo = state.hiddenMap[videoId];
      const playlistName = matchInfo ? matchInfo.playlistTitle : 'Watch Later';

      if (state.hideMode === 'hide') {
        card.classList.add('hp-hidden');
        card.classList.remove('hp-dimmed');
        removeBadge(card);
      } else {
        card.classList.remove('hp-hidden');
        card.classList.add('hp-dimmed');
        addBadge(card, playlistName);
      }
      card.setAttribute('data-hp-filtered', 'true');
    } else {
      if (card.hasAttribute('data-hp-filtered')) {
        card.classList.remove('hp-hidden', 'hp-dimmed');
        card.removeAttribute('data-hp-filtered');
        removeBadge(card);
      }
    }
  }

  function extractVideoId(card) {
    // Check main link anchors
    const anchor = card.querySelector('a#thumbnail[href*="v="], a#thumbnail[href*="/shorts/"], a#video-title-link[href*="v="], a#video-title-link[href*="/shorts/"], a.ytd-thumbnail[href*="v="], a.ytd-thumbnail[href*="/shorts/"], a[href*="/watch?v="], a[href*="/shorts/"]');
    if (!anchor) return null;

    const href = anchor.getAttribute('href');
    if (!href) return null;

    const match = href.match(/[?&]v=([a-zA-Z0-9_-]{11})/) || href.match(/\/shorts\/([a-zA-Z0-9_-]{11})/);
    return match ? (match[1] || match[2]) : null;
  }

  function addBadge(card, playlistName) {
    if (card.querySelector('.hp-badge')) return;
    const badge = document.createElement('div');
    badge.className = 'hp-badge';

    const dot = document.createElement('span');
    dot.className = 'hp-badge-dot';
    badge.appendChild(dot);
    badge.appendChild(document.createTextNode(` In ${playlistName}`));
    
    // Position relative on container if needed
    if (window.getComputedStyle(card).position === 'static') {
      card.style.position = 'relative';
    }
    card.appendChild(badge);
  }

  function removeBadge(card) {
    const badge = card.querySelector('.hp-badge');
    if (badge) badge.remove();
  }

  function unhideAll() {
    const hiddenCards = document.querySelectorAll('[data-hp-filtered]');
    for (const card of hiddenCards) {
      card.classList.remove('hp-hidden', 'hp-dimmed');
      card.removeAttribute('data-hp-filtered');
      removeBadge(card);
    }
  }

  /**
   * Restores any video elements outside the home page container
   */
  function unhideNonHomeElements() {
    const hiddenCards = document.querySelectorAll('[data-hp-filtered]');
    if (hiddenCards.length === 0) return;

    for (const card of hiddenCards) {
      const homeParent = card.closest('ytd-browse[page-subtype="home"]');
      if (!homeParent) {
        card.classList.remove('hp-hidden', 'hp-dimmed');
        card.removeAttribute('data-hp-filtered');
        removeBadge(card);
      }
    }
  }

  /**
   * Returns true if the current page is YouTube's home page
   */
  function isHomePage() {
    const path = window.location.pathname;
    return path === '/' || path === '';
  }

  /**
   * Checks if a card belongs to YouTube's home browse container
   */
  function isHomePageCard(card) {
    if (!isHomePage()) return false;
    const browseParent = card.closest('ytd-browse');
    if (!browseParent) return true;
    const subtype = browseParent.getAttribute('page-subtype');
    return !subtype || subtype === 'home';
  }

  /**
   * Listen for YouTube single-page app navigation events to enforce homepage-only filtering
   */
  function setupNavigationListeners() {
    const handleNavigation = () => {
      if (!isHomePage()) {
        unhideNonHomeElements();
      } else {
        scheduleScan();
      }
    };

    window.addEventListener('yt-navigate-finish', handleNavigation);
    document.addEventListener('yt-navigate-finish', handleNavigation);
    window.addEventListener('popstate', handleNavigation);
  }

  function escapeHTML(str) {
    return String(str).replace(/[&<>"']/g, (m) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[m]);
  }

  /**
   * Listen for user interactions with YouTube's Watch Later controls
   */
  function setupWatchLaterListener() {
    document.addEventListener('click', (event) => {
      const target = event.target;
      if (!target || !(target instanceof Element)) return;

      if (!isWatchLaterElement(target)) return;

      // Skip instant Watch Later addition if Watch Later is turned off in settings
      if (!state.selectedPlaylistIds || !state.selectedPlaylistIds.includes('WL')) return;

      // Try to get video ID from closest video card or current watch URL
      const card = target.closest('ytd-rich-item-renderer, ytd-compact-video-renderer, ytd-grid-video-renderer, ytd-video-renderer, ytd-playlist-video-renderer');
      let videoId = card ? extractVideoId(card) : null;

      if (!videoId && window.location.pathname === '/watch') {
        const match = window.location.search.match(/[?&]v=([a-zA-Z0-9_-]{11})/);
        if (match) videoId = match[1];
      }

      if (videoId) {
        state.hiddenIdsSet.add(videoId);
        if (!state.hiddenMap[videoId]) {
          state.hiddenMap[videoId] = { playlistId: 'WL', playlistTitle: 'Watch Later' };
        }
        // Only hide the card immediately if currently on the homepage and it is a homepage card
        if (isHomePage()) {
          if (card && isHomePageCard(card)) {
            processVideoCard(card);
          } else {
            scanAndFilterPage();
          }
        }
      }

      // Notify background script to save and trigger debounced sync
      try {
        chrome.runtime.sendMessage({ action: 'WATCH_LATER_ADDED', videoId }).catch(() => {});
      } catch (e) {
        // Context invalidated or channel closed
      }
    }, true);
  }

  function isWatchLaterElement(el) {
    let current = el;
    for (let i = 0; i < 5 && current && current !== document.body; i++) {
      const ariaLabel = (current.getAttribute('aria-label') || '').toLowerCase();
      const title = (current.getAttribute('title') || '').toLowerCase();
      const text = (current.textContent || '').trim().toLowerCase();

      if (ariaLabel.includes('watch later') || title.includes('watch later')) {
        return true;
      }

      if (current.tagName.toLowerCase() === 'ytd-thumbnail-overlay-toggle-button-renderer') {
        return true;
      }

      if (
        (current.tagName.toLowerCase().includes('menu') || 
         current.tagName.toLowerCase().includes('item') || 
         current.tagName.toLowerCase().includes('checkbox')) && 
        text.includes('watch later')
      ) {
        return true;
      }

      current = current.parentElement;
    }
    return false;
  }

  // Listen for DOM playlist extraction request from background script
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.action === 'EXTRACT_DOM_PLAYLISTS') {
      const playlists = extractDOMPlaylists();
      sendResponse({ playlists });
      return true;
    }
  });

  function extractDOMPlaylists() {
    const playlistsMap = new Map();

    const links = document.querySelectorAll('a[href*="list="], a[href*="/playlist?list="]');
    for (const link of links) {
      const href = link.getAttribute('href') || '';
      const match = href.match(/[?&]list=([a-zA-Z0-9_-]+)/);
      if (match && match[1]) {
        let id = match[1];
        if (id.startsWith('VLPL') || id.startsWith('VLLL') || id.startsWith('VLFL') || id.startsWith('VLLM') || id.startsWith('VLUU')) {
          id = id.substring(2);
        }
        if (id.startsWith('VLWL')) id = 'WL';

        if (id !== 'WL' && (id.startsWith('PL') || id.startsWith('LL') || id.startsWith('FL') || id.startsWith('LM') || id.startsWith('UU'))) {
          let title = (link.textContent || '').trim();
          if (title.includes('\n')) {
            title = title.split('\n')[0].trim();
          }
          if (!title) {
            title = link.getAttribute('title') || link.getAttribute('aria-label') || 'Untitled Playlist';
          }
          if (id && title && title.length < 100 && !playlistsMap.has(id)) {
            playlistsMap.set(id, { id, title });
          }
        }
      }
    }

    return Array.from(playlistsMap.values());
  }
})();

