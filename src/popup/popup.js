/**
 * YouTube Playlist Video Hider - Popup Controller (ES Module).
 */

import {
  DEFAULT_SETTINGS,
  MESSAGE_ACTIONS,
  STORAGE_KEYS,
  WATCH_LATER_ID,
} from '../shared/constants.js';
import { filterValidPlaylists } from '../shared/playlists.js';

const SEARCH_VISIBILITY_THRESHOLD = 5;
const SVG_NS = 'http://www.w3.org/2000/svg';

const els = {
  app: document.getElementById('app'),
  versionPill: document.getElementById('version-pill'),
  masterToggle: document.getElementById('master-toggle'),
  hiddenCount: document.getElementById('hidden-count'),
  activePlaylistCount: document.getElementById('active-playlist-count'),
  tabChip: document.getElementById('tab-chip'),
  tabChipText: document.getElementById('tab-chip-text'),
  statusDot: document.getElementById('status-dot'),
  statusText: document.getElementById('status-text'),
  lastSync: document.getElementById('last-sync'),
  selectedChip: document.getElementById('selected-chip'),
  refreshBtn: document.getElementById('btn-refresh-playlists'),
  refreshIcon: document.querySelector('#btn-refresh-playlists .refresh-icon'),
  searchWrap: document.getElementById('search-wrap'),
  searchInput: document.getElementById('playlist-search'),
  clearSearchBtn: document.getElementById('btn-clear-search'),
  playlistList: document.getElementById('playlist-list'),
  hideModeRadios: document.querySelectorAll('input[name="hideMode"]'),
  syncBtn: document.getElementById('btn-sync-now'),
  syncIcon: document.querySelector('#btn-sync-now .sync-icon'),
  syncBtnLabel: document.getElementById('sync-btn-label'),
};

let currentPlaylists = [];
let currentSelectedIds = [WATCH_LATER_ID];
let currentHideMode = 'hide';
let currentEnabled = true;
let currentPageStats = null;
let lastPlaylistSignature = '';
let searchQuery = '';
let isManualSyncing = false;
let isSyncingState = false;
let tabStatsTimer = null;

init();

async function init() {
  const manifestVersion = chrome.runtime.getManifest?.().version;
  if (manifestVersion) {
    els.versionPill.textContent = `v${manifestVersion}`;
  }

  bindEvents();
  await Promise.all([loadAndRender(), queryActiveTabStats()]);
  sendRuntimeMessage({ action: MESSAGE_ACTIONS.ENSURE_FRESH }).catch(() => {});

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local') return;
    handleStorageUpdates(changes);
  });
}

function bindEvents() {
  els.masterToggle.addEventListener('change', async () => {
    const enabled = els.masterToggle.checked;
    currentEnabled = enabled;
    applyPausedState(enabled);
    updateTabChip();
    await sendRuntimeMessage({
      action: MESSAGE_ACTIONS.UPDATE_SETTINGS,
      settings: { enabled },
    });
    if (enabled) {
      sendRuntimeMessage({ action: MESSAGE_ACTIONS.ENSURE_FRESH }).catch(() => {});
      scheduleTabStatsRefresh();
    }
  });

  els.refreshBtn.addEventListener('click', async () => {
    els.refreshBtn.disabled = true;
    els.refreshIcon.classList.add('spinning');
    if (!isSyncingState && !isManualSyncing) {
      els.statusText.textContent = 'Discovering playlists…';
    }

    try {
      const response = await sendRuntimeMessage({
        action: MESSAGE_ACTIONS.FETCH_AVAILABLE_PLAYLISTS,
      });
      if (!isSyncingState && !isManualSyncing) {
        if (!response || response.ok === false) {
          updateStatusUI({ state: 'error', message: 'Could not reach YouTube' });
        } else if (Array.isArray(response.playlists)) {
          const count = response.playlists.length;
          if (response.loggedOut && count <= 1) {
            updateStatusUI({
              state: 'signed_out',
              message: 'Sign in to YouTube to discover playlists',
            });
          } else {
            updateStatusUI({
              state: 'idle',
              message: `Found ${count} playlist${count === 1 ? '' : 's'}`,
            });
          }
        }
      }
    } catch {
      if (!isSyncingState && !isManualSyncing) {
        updateStatusUI({ state: 'error', message: 'Failed to refresh playlists' });
      }
    } finally {
      els.refreshBtn.disabled = false;
      els.refreshIcon.classList.remove('spinning');
    }
  });

  els.searchInput.addEventListener('input', () => {
    searchQuery = els.searchInput.value.trim().toLowerCase();
    els.clearSearchBtn.hidden = searchQuery.length === 0;
    renderPlaylistList(true);
  });

  els.clearSearchBtn.addEventListener('click', () => {
    els.searchInput.value = '';
    searchQuery = '';
    els.clearSearchBtn.hidden = true;
    els.searchInput.focus();
    renderPlaylistList(true);
  });

  els.hideModeRadios.forEach((radio) => {
    radio.addEventListener('change', async () => {
      if (!radio.checked) return;
      currentHideMode = radio.value === 'dim' ? 'dim' : 'hide';
      updateTabChip();
      await sendRuntimeMessage({
        action: MESSAGE_ACTIONS.UPDATE_SETTINGS,
        settings: { hideMode: currentHideMode },
      });
    });
  });

  els.syncBtn.addEventListener('click', async () => {
    if (isManualSyncing) return;
    isManualSyncing = true;
    setSyncingButton(true);
    let caughtError = false;
    try {
      const result = await sendRuntimeMessage({ action: MESSAGE_ACTIONS.SYNC_NOW });
      if (result && result.success === false && result.error) {
        updateStatusUI({
          state: result.state || 'error',
          message: result.error,
        });
      }
    } catch {
      caughtError = true;
      updateStatusUI({ state: 'error', message: 'Sync failed. Try again.' });
    } finally {
      isManualSyncing = false;
      setSyncingButton(false);
      if (!caughtError) {
        await loadAndRender();
      }
      scheduleTabStatsRefresh(140);
    }
  });
}

async function loadAndRender() {
  const raw = await chrome.storage.local.get(STORAGE_KEYS);
  const data = { ...DEFAULT_SETTINGS, ...raw };

  currentEnabled = Boolean(data.enabled);
  currentHideMode = data.hideMode === 'dim' ? 'dim' : 'hide';
  currentPlaylists = filterValidPlaylists(data.availablePlaylists);
  currentSelectedIds = Array.isArray(data.selectedPlaylistIds) ? [...data.selectedPlaylistIds] : [WATCH_LATER_ID];

  els.masterToggle.checked = currentEnabled;
  applyPausedState(currentEnabled);

  els.hideModeRadios.forEach((radio) => {
    radio.checked = radio.value === currentHideMode;
  });

  updateMetrics(data.hiddenVideoIds, currentSelectedIds, currentPlaylists);
  updateStatusUI(data.syncStatus || { state: 'idle', message: '' });
  updateLastSync(data.lastSyncTime);
  updateTabChip();
  renderPlaylistList(false);
}

function handleStorageUpdates(changes) {
  let playlistChanged = false;
  let metricsChanged = false;

  if (changes.enabled) {
    currentEnabled = Boolean(changes.enabled.newValue);
    els.masterToggle.checked = currentEnabled;
    applyPausedState(currentEnabled);
    updateTabChip();
  }

  if (changes.hideMode) {
    currentHideMode = changes.hideMode.newValue === 'dim' ? 'dim' : 'hide';
    els.hideModeRadios.forEach((radio) => {
      radio.checked = radio.value === currentHideMode;
    });
    updateTabChip();
  }

  if (changes.availablePlaylists) {
    currentPlaylists = filterValidPlaylists(changes.availablePlaylists.newValue);
    playlistChanged = true;
    metricsChanged = true;
  }

  if (changes.selectedPlaylistIds) {
    currentSelectedIds = Array.isArray(changes.selectedPlaylistIds.newValue)
      ? changes.selectedPlaylistIds.newValue
      : [WATCH_LATER_ID];
    playlistChanged = true;
    metricsChanged = true;
  }

  if (changes.hiddenVideoIds) {
    const count = Array.isArray(changes.hiddenVideoIds.newValue) ? changes.hiddenVideoIds.newValue.length : 0;
    els.hiddenCount.textContent = count.toLocaleString();
  }

  if (metricsChanged) {
    updatePlaylistCounters();
  }

  if (changes.hiddenVideoIds || changes.enabled || changes.hideMode) {
    scheduleTabStatsRefresh(140);
  }

  if (changes.syncStatus) {
    updateStatusUI(changes.syncStatus.newValue || { state: 'idle', message: '' });
  }

  if (changes.lastSyncTime) {
    updateLastSync(changes.lastSyncTime.newValue);
  }

  if (playlistChanged) {
    renderPlaylistList(false);
  }
}

function applyPausedState(enabled) {
  els.app.classList.toggle('app-paused', !enabled);
}

function updateMetrics(hiddenVideoIds, selectedIds, playlists) {
  const hiddenCount = Array.isArray(hiddenVideoIds) ? hiddenVideoIds.length : 0;
  els.hiddenCount.textContent = hiddenCount.toLocaleString();
  updatePlaylistCounters(selectedIds, playlists);
}

function updatePlaylistCounters(selectedIds = currentSelectedIds, playlists = currentPlaylists) {
  const validSet = new Set(playlists.map((p) => p.id));
  const activeCount = Array.from(new Set(selectedIds)).filter((id) => validSet.has(id)).length;
  const totalCount = playlists.length;

  els.activePlaylistCount.textContent = '';
  els.activePlaylistCount.appendChild(document.createTextNode(`${activeCount} `));
  const totalSpan = document.createElement('span');
  totalSpan.className = 'metric-total';
  totalSpan.textContent = `/ ${totalCount}`;
  els.activePlaylistCount.appendChild(totalSpan);

  els.selectedChip.textContent = `${activeCount} selected`;
}

function updateTabChip() {
  if (!currentEnabled || !currentPageStats?.isHomePage) {
    els.tabChip.hidden = true;
    return;
  }

  const count = Number(currentPageStats.filteredCount) || 0;
  const verb = currentHideMode === 'dim' ? 'dimmed' : 'hidden';
  els.tabChipText.textContent = `${count.toLocaleString()} ${verb} on this tab`;
  els.tabChip.hidden = false;
}

function updateStatusUI(status) {
  const state = status?.state || 'idle';
  const message = typeof status?.message === 'string' ? status.message.trim() : '';
  isSyncingState = state === 'syncing';

  els.statusDot.className = 'status-dot';
  if (state === 'syncing') {
    els.statusDot.classList.add('syncing');
    els.statusText.textContent = message || 'Syncing…';
    setSyncingButton(true);
  } else if (state === 'signed_out') {
    els.statusDot.classList.add('signed-out');
    els.statusText.textContent = message || 'Sign in to YouTube to sync';
    if (!isManualSyncing) setSyncingButton(false);
  } else if (state === 'error') {
    els.statusDot.classList.add('error');
    els.statusText.textContent = message || 'Sync error';
    if (!isManualSyncing) setSyncingButton(false);
  } else {
    els.statusText.textContent = message || 'Up to date';
    if (!isManualSyncing) setSyncingButton(false);
  }

  els.statusText.title = els.statusText.textContent;
}

function updateLastSync(isoString) {
  if (!isoString) {
    els.lastSync.textContent = 'Never synced';
    return;
  }
  els.lastSync.textContent = formatRelativeTime(isoString);
}

function setSyncingButton(syncing) {
  if (syncing) {
    els.syncBtn.disabled = true;
    els.syncIcon.classList.add('spinning');
    els.syncBtnLabel.textContent = 'Syncing…';
  } else {
    els.syncBtn.disabled = false;
    els.syncIcon.classList.remove('spinning');
    els.syncBtnLabel.textContent = 'Sync Now';
  }
}

function renderPlaylistList(force) {
  const hideSearch = currentPlaylists.length <= SEARCH_VISIBILITY_THRESHOLD;
  els.searchWrap.hidden = hideSearch;
  if (hideSearch && searchQuery) {
    searchQuery = '';
    els.searchInput.value = '';
    els.clearSearchBtn.hidden = true;
  }

  const signature = JSON.stringify({
    playlists: currentPlaylists.map((p) => [p.id, p.title, p.count]),
    selected: [...currentSelectedIds].sort(),
    query: searchQuery,
  });

  if (!force && signature === lastPlaylistSignature) return;
  lastPlaylistSignature = signature;

  const scrollTop = els.playlistList.scrollTop;
  const selectedSet = new Set(currentSelectedIds);
  const filtered = searchQuery
    ? currentPlaylists.filter((p) => p.title.toLowerCase().includes(searchQuery))
    : currentPlaylists;

  els.playlistList.textContent = '';

  if (filtered.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'playlist-empty';
    empty.textContent = searchQuery
      ? `No playlists match "${els.searchInput.value.trim()}"`
      : 'No playlists found yet';
    els.playlistList.appendChild(empty);
    return;
  }

  const fragment = document.createDocumentFragment();
  for (const pl of filtered) {
    const isSelected = selectedSet.has(pl.id);
    const row = document.createElement('label');
    row.className = isSelected ? 'playlist-item is-selected' : 'playlist-item';

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.className = 'playlist-checkbox';
    checkbox.value = pl.id;
    checkbox.checked = isSelected;

    checkbox.addEventListener('change', async () => {
      const nextSet = new Set(currentSelectedIds);
      if (checkbox.checked) {
        nextSet.add(pl.id);
      } else {
        nextSet.delete(pl.id);
      }
      currentSelectedIds = Array.from(nextSet);
      row.classList.toggle('is-selected', checkbox.checked);
      updatePlaylistCounters();

      const res = await sendRuntimeMessage({
        action: MESSAGE_ACTIONS.UPDATE_SETTINGS,
        settings: { selectedPlaylistIds: currentSelectedIds },
      });

      if (res?.needsSync) {
        sendRuntimeMessage({ action: MESSAGE_ACTIONS.SYNC_NOW }).catch(() => {});
      }
    });

    const glyph = document.createElement('span');
    glyph.className = 'playlist-glyph';
    glyph.setAttribute('aria-hidden', 'true');
    glyph.appendChild(createPlaylistGlyph(pl.id === WATCH_LATER_ID));

    const titleSpan = document.createElement('span');
    titleSpan.className = 'playlist-title';
    titleSpan.textContent = pl.title;
    titleSpan.title = pl.title;

    row.appendChild(checkbox);
    row.appendChild(glyph);
    row.appendChild(titleSpan);

    if (typeof pl.count === 'number' && Number.isFinite(pl.count)) {
      const countSpan = document.createElement('span');
      countSpan.className = 'playlist-count';
      countSpan.textContent = pl.count.toLocaleString();
      row.appendChild(countSpan);
    }

    fragment.appendChild(row);
  }

  els.playlistList.appendChild(fragment);
  els.playlistList.scrollTop = scrollTop;
}

function createPlaylistGlyph(isWatchLater) {
  const makeEl = (tag, attrs) => {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
      el.setAttribute(k, v);
    }
    return el;
  };

  const svg = makeEl('svg', {
    width: '16',
    height: '16',
    viewBox: '0 0 16 16',
  });

  if (isWatchLater) {
    // Glossy metallic-blue-rimmed analog clock (KDE Crystal / Tango style)
    svg.appendChild(makeEl('circle', {
      cx: '8', cy: '8', r: '6.9',
      fill: 'url(#y2k-clock-rim)',
      stroke: '#163a6e',
      'stroke-width': '0.9',
    }));
    svg.appendChild(makeEl('circle', {
      cx: '8', cy: '8', r: '5.1',
      fill: 'url(#y2k-clock-face)',
      stroke: '#6c95cc',
      'stroke-width': '0.6',
    }));
    // Subtle top glass crescent highlight
    svg.appendChild(makeEl('ellipse', {
      cx: '8', cy: '4.6', rx: '3.6', ry: '1.6',
      fill: '#ffffff',
      'fill-opacity': '0.72',
    }));
    // 4 crisp hour ticks
    const ticks = [
      ['8', '3.5', '8', '4.5'],
      ['8', '11.5', '8', '12.5'],
      ['3.5', '8', '4.5', '8'],
      ['11.5', '8', '12.5', '8'],
    ];
    for (const [x1, y1, x2, y2] of ticks) {
      svg.appendChild(makeEl('line', {
        x1, y1, x2, y2,
        stroke: '#516c8f',
        'stroke-width': '0.9',
        'stroke-linecap': 'round',
      }));
    }
    // Navy clock hands
    svg.appendChild(makeEl('polyline', {
      points: '8,4.9 8,8 10.6,9.5',
      fill: 'none',
      stroke: '#183358',
      'stroke-width': '1.35',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
    }));
    // Tiny ruby center pin
    svg.appendChild(makeEl('circle', {
      cx: '8', cy: '8', r: '0.95',
      fill: '#cf2137',
    }));
  } else {
    // Dog-eared playlist document sheet with mini glossy cobalt play triangle
    svg.appendChild(makeEl('path', {
      d: 'M2.2 1.6 H9.6 L12.6 4.6 V14.2 H2.2 Z',
      fill: 'url(#y2k-sheet-bg)',
      stroke: '#6f8096',
      'stroke-width': '0.95',
      'stroke-linejoin': 'round',
    }));
    // Folded top-right corner
    svg.appendChild(makeEl('path', {
      d: 'M9.6 1.6 V4.6 H12.6 Z',
      fill: 'url(#y2k-sheet-fold)',
      stroke: '#6f8096',
      'stroke-width': '0.8',
      'stroke-linejoin': 'round',
    }));
    // 3 neat playlist track lines
    const lines = [
      ['4.0', '6.1', '10.6', '6.1'],
      ['4.0', '8.6', '9.4', '8.6'],
      ['4.0', '11.1', '7.6', '11.1'],
    ];
    for (const [x1, y1, x2, y2] of lines) {
      svg.appendChild(makeEl('line', {
        x1, y1, x2, y2,
        stroke: '#5b718f',
        'stroke-width': '1.15',
        'stroke-linecap': 'round',
      }));
    }
    // Glossy royal-blue mini play triangle badge in bottom-right corner
    svg.appendChild(makeEl('polygon', {
      points: '8.9,9.4 14.8,12.5 8.9,15.4',
      fill: 'url(#y2k-play-blue)',
      stroke: '#133a73',
      'stroke-width': '0.85',
      'stroke-linejoin': 'round',
    }));
  }

  return svg;
}

function scheduleTabStatsRefresh(delayMs = 140) {
  if (tabStatsTimer) clearTimeout(tabStatsTimer);
  tabStatsTimer = setTimeout(() => {
    tabStatsTimer = null;
    queryActiveTabStats();
  }, delayMs);
}

async function queryActiveTabStats() {
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const tab = tabs?.[0];
    if (!tab?.id || !tab.url || !tab.url.startsWith('https://www.youtube.com/')) {
      currentPageStats = null;
      updateTabChip();
      return;
    }

    const stats = await chrome.tabs.sendMessage(tab.id, {
      action: MESSAGE_ACTIONS.GET_PAGE_STATS,
    });
    if (stats && typeof stats === 'object') {
      currentPageStats = stats;
      updateTabChip();
    }
  } catch {
    currentPageStats = null;
    updateTabChip();
  }
}

function sendRuntimeMessage(message) {
  return chrome.runtime.sendMessage(message);
}

function formatRelativeTime(isoString) {
  try {
    const date = new Date(isoString);
    if (Number.isNaN(date.getTime())) return '';

    const diffMs = Date.now() - date.getTime();
    const diffMins = Math.floor(diffMs / 60000);
    if (diffMins < 1) return 'Just now';
    if (diffMins < 60) return `${diffMins}m ago`;

    const diffHours = Math.floor(diffMins / 60);
    if (diffHours < 24) return `${diffHours}h ago`;

    const diffDays = Math.floor(diffHours / 24);
    if (diffDays < 7) return `${diffDays}d ago`;

    return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  } catch {
    return '';
  }
}
