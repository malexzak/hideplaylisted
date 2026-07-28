/**
 * YouTube Playlist Video Hider - Popup Script
 * Handles UI interactions, settings updates, playlist selection, and manual sync requests.
 */

document.addEventListener('DOMContentLoaded', async () => {
  const masterToggle = document.getElementById('master-toggle');
  const hiddenCountEl = document.getElementById('hidden-count');
  const statusDot = document.getElementById('status-dot');
  const statusText = document.getElementById('status-text');
  const lastSyncEl = document.getElementById('last-sync');
  const playlistListEl = document.getElementById('playlist-list');
  const refreshPlaylistsBtn = document.getElementById('btn-refresh-playlists');
  const hideModeRadios = document.querySelectorAll('input[name="hideMode"]');
  const autoSyncSelect = document.getElementById('auto-sync-select');
  const syncNowBtn = document.getElementById('btn-sync-now');
  const syncIcon = syncNowBtn.querySelector('.sync-icon');
  const syncBtnLabel = document.getElementById('sync-btn-label');

  // Load initial settings and status
  await loadState();

  // Listen to storage changes to update UI in real-time
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local') {
      loadState();
    }
  });

  // Master Enable Switch
  masterToggle.addEventListener('change', async () => {
    const enabled = masterToggle.checked;
    await chrome.runtime.sendMessage({
      action: 'UPDATE_SETTINGS',
      settings: { enabled }
    });
  });

  // Refresh Playlists Button
  refreshPlaylistsBtn.addEventListener('click', async () => {
    refreshPlaylistsBtn.classList.add('spinning');
    statusText.textContent = 'Discovering playlists...';
    try {
      const response = await chrome.runtime.sendMessage({ action: 'FETCH_AVAILABLE_PLAYLISTS' });
      if (response && response.playlists) {
        const validPlaylists = filterValidPlaylists(response.playlists);
        await chrome.storage.local.set({ availablePlaylists: validPlaylists });
        const selectedIds = await getSelectedPlaylistIds();
        renderPlaylists(validPlaylists, selectedIds);

        const count = validPlaylists.length;
        statusText.textContent = `Found ${count} playlist${count === 1 ? '' : 's'}`;

        // Automatically sync videos for checked playlists
        chrome.runtime.sendMessage({ action: 'SYNC_NOW' });
      }
    } catch (e) {
      console.error('[Popup] Error refreshing playlists:', e);
      statusText.textContent = 'Failed to refresh playlists';
    } finally {
      refreshPlaylistsBtn.classList.remove('spinning');
    }
  });

  // Hiding Mode Radio Change
  hideModeRadios.forEach(radio => {
    radio.addEventListener('change', async () => {
      if (radio.checked) {
        await chrome.runtime.sendMessage({
          action: 'UPDATE_SETTINGS',
          settings: { hideMode: radio.value }
        });
      }
    });
  });

  // Auto-sync Interval Dropdown
  autoSyncSelect.addEventListener('change', async () => {
    const minutes = Number(autoSyncSelect.value);
    await chrome.runtime.sendMessage({
      action: 'UPDATE_SETTINGS',
      settings: { autoSyncMinutes: minutes }
    });
  });

  // Manual Sync Button
  syncNowBtn.addEventListener('click', async () => {
    setSyncingUI(true);
    try {
      const result = await chrome.runtime.sendMessage({ action: 'SYNC_NOW' });
      if (result && result.success) {
        statusText.textContent = `Synced ${result.count} videos`;
      } else if (result && result.error) {
        statusText.textContent = `Error: ${result.error}`;
      }
    } catch (e) {
      console.error('[Popup] Sync error:', e);
      statusText.textContent = 'Sync failed';
    } finally {
      setSyncingUI(false);
      await loadState();
    }
  });

  async function loadState() {
    const data = await chrome.storage.local.get([
      'enabled',
      'hideMode',
      'selectedPlaylistIds',
      'autoSyncMinutes',
      'availablePlaylists',
      'hiddenVideoIds',
      'lastSyncTime',
      'syncStatus'
    ]);

    masterToggle.checked = data.enabled !== undefined ? data.enabled : true;

    // Mode
    const currentMode = data.hideMode || 'hide';
    hideModeRadios.forEach(r => {
      r.checked = (r.value === currentMode);
    });

    // Auto sync select
    if (data.autoSyncMinutes !== undefined) {
      autoSyncSelect.value = String(data.autoSyncMinutes);
    }

    // Hidden count
    const hiddenCount = (data.hiddenVideoIds || []).length;
    hiddenCountEl.textContent = hiddenCount.toLocaleString();

    // Status & Last Sync
    const syncStatus = data.syncStatus || { state: 'idle', message: '' };
    updateStatusUI(syncStatus);

    if (data.lastSyncTime) {
      lastSyncEl.textContent = `Last sync: ${formatTime(data.lastSyncTime)}`;
    } else {
      lastSyncEl.textContent = 'Last sync: Never';
    }

    // Render Playlists
    const rawPlaylists = data.availablePlaylists || [{ id: 'WL', title: 'Watch Later' }];
    const playlists = filterValidPlaylists(rawPlaylists);
    const selectedIds = data.selectedPlaylistIds || ['WL'];
    renderPlaylists(playlists, selectedIds);
  }

  function filterValidPlaylists(list) {
    if (!Array.isArray(list)) return [{ id: 'WL', title: 'Watch Later' }];
    return list.filter(p => {
      if (!p || !p.id) return false;
      if (p.id === 'WL') return true;
      return p.id.startsWith('PL') || p.id.startsWith('LL') || p.id.startsWith('FL') || p.id.startsWith('LM') || p.id.startsWith('UU');
    });
  }

  function renderPlaylists(playlists, selectedIds) {
    playlistListEl.innerHTML = '';
    const selectedSet = new Set(selectedIds);

    playlists.forEach(pl => {
      const item = document.createElement('label');
      item.className = 'playlist-item';

      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.value = pl.id;
      checkbox.checked = selectedSet.has(pl.id);

      checkbox.addEventListener('change', async () => {
        const newSelected = Array.from(
          playlistListEl.querySelectorAll('input[type="checkbox"]:checked')
        ).map(cb => cb.value);

        // Ensure Watch Later or at least one is selected if empty
        if (newSelected.length === 0) {
          checkbox.checked = true;
          return;
        }

        await chrome.runtime.sendMessage({
          action: 'UPDATE_SETTINGS',
          settings: { selectedPlaylistIds: newSelected }
        });

        // Trigger sync automatically when user changes selected playlists
        chrome.runtime.sendMessage({ action: 'SYNC_NOW' });
      });

      const titleSpan = document.createElement('span');
      titleSpan.className = 'playlist-title';
      titleSpan.textContent = pl.title;

      item.appendChild(checkbox);
      item.appendChild(titleSpan);
      playlistListEl.appendChild(item);
    });
  }

  async function getSelectedPlaylistIds() {
    const data = await chrome.storage.local.get(['selectedPlaylistIds']);
    return data.selectedPlaylistIds || ['WL'];
  }

  function updateStatusUI(status) {
    statusDot.className = 'status-dot';
    if (status.state === 'syncing') {
      statusDot.classList.add('syncing');
      statusText.textContent = 'Syncing...';
      syncIcon.classList.add('spinning');
    } else if (status.state === 'error') {
      statusDot.classList.add('error');
      statusText.textContent = 'Error';
      syncIcon.classList.remove('spinning');
    } else {
      statusText.textContent = 'Idle';
      syncIcon.classList.remove('spinning');
    }
  }

  function setSyncingUI(isSyncing) {
    if (isSyncing) {
      syncIcon.classList.add('spinning');
      syncBtnLabel.textContent = 'Syncing...';
      syncNowBtn.disabled = true;
      statusDot.className = 'status-dot syncing';
      statusText.textContent = 'Syncing...';
    } else {
      syncIcon.classList.remove('spinning');
      syncBtnLabel.textContent = 'Sync Now';
      syncNowBtn.disabled = false;
    }
  }

  function formatTime(isoString) {
    try {
      const date = new Date(isoString);
      const now = new Date();
      const diffMs = now - date;
      const diffMins = Math.floor(diffMs / (1000 * 60));

      if (diffMins < 1) return 'Just now';
      if (diffMins < 60) return `${diffMins}m ago`;
      const diffHours = Math.floor(diffMins / 60);
      if (diffHours < 24) return `${diffHours}h ago`;
      return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    } catch (e) {
      return isoString;
    }
  }
});
