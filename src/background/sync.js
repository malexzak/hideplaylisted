/**
 * Concurrency-safe playlist sync coordinator and settings updater.
 */

import {
  SYNC_STALE_MS,
  VIDEO_ID_PATTERN,
  WATCH_LATER_ID,
  WATCH_LATER_TITLE,
} from '../shared/constants.js';
import {
  buildHiddenIndex,
  filterValidPlaylists,
  getPlaylistTitle,
  isValidPlaylistId,
  mergePlaylists,
  normalizePlaylistId,
} from '../shared/playlists.js';
import { getSettings, setSettings } from '../shared/storage.js';
import { fetchPlaylistVideoIds, fetchUserPlaylists } from './youtube.js';

const SYNC_CONCURRENCY = 3;

let activeSyncPromise = null;
let pendingResync = false;
let debouncedTimer = null;
let dirtyWhileDisabled = false;
let accountChangeQueue = Promise.resolve();

function normalizeSelectedIds(ids) {
  return Array.from(
    new Set(
      (Array.isArray(ids) ? ids : [])
        .map(normalizePlaylistId)
        .filter((id) => Boolean(id) && isValidPlaylistId(id)),
    ),
  );
}

/**
 * Handle active YouTube account/channel switches without leaking cached playlists or videos.
 * Preserves per-account selectedPlaylistIds across switches.
 */
export function handleAccountChange(accountKey) {
  const run = async () => {
    if (typeof accountKey !== 'string' || !accountKey) {
      return { switched: false };
    }

    const current = await getSettings([
      'enabled',
      'lastAccountKey',
      'selectedPlaylistIds',
      'accountSelections',
    ]);

    if (!current.lastAccountKey) {
      await setSettings({ lastAccountKey: accountKey });
      return { switched: false };
    }

    if (current.lastAccountKey === accountKey) {
      return { switched: false };
    }

    const nextSelections = { ...(current.accountSelections || {}) };
    if (current.lastAccountKey !== 'signed_out') {
      nextSelections[current.lastAccountKey] = normalizeSelectedIds(current.selectedPlaylistIds);
    }

    const nextSelectedIds = accountKey === 'signed_out'
      ? [WATCH_LATER_ID]
      : (Array.isArray(nextSelections[accountKey])
        ? normalizeSelectedIds(nextSelections[accountKey])
        : [WATCH_LATER_ID]);

    const nextStatus = accountKey === 'signed_out'
      ? { state: 'signed_out', message: 'Sign in to YouTube to sync your playlists', count: 0 }
      : { state: 'idle', message: '', count: 0 };

    await setSettings({
      lastAccountKey: accountKey,
      accountSelections: nextSelections,
      selectedPlaylistIds: nextSelectedIds,
      availablePlaylists: [{ id: WATCH_LATER_ID, title: WATCH_LATER_TITLE, count: null }],
      playlistVideos: {},
      hiddenVideoIds: [],
      hiddenVideoMap: {},
      lastSyncTime: null,
      syncStatus: nextStatus,
    });

    if (accountKey !== 'signed_out') {
      if (current.enabled) {
        syncPlaylists();
      } else {
        dirtyWhileDisabled = true;
      }
    }

    return { switched: true };
  };

  const resultPromise = accountChangeQueue.then(run, run);
  accountChangeQueue = resultPromise.catch(() => {});
  return resultPromise;
}

function applySyncedPlaylistCounts(playlists, playlistVideos) {
  if (!Array.isArray(playlists) || !playlistVideos || typeof playlistVideos !== 'object') {
    return playlists;
  }
  return playlists.map((pl) => (
    pl && Array.isArray(playlistVideos[pl.id])
      ? { ...pl, count: playlistVideos[pl.id].length }
      : pl
  ));
}

/**
 * Refresh available playlists while isolating cache and selections on account switches.
 */
export async function refreshAvailablePlaylists() {
  const { playlists, loggedOut, ok, accountKey } = await fetchUserPlaylists();
  const current = await getSettings([
    'enabled',
    'availablePlaylists',
    'selectedPlaylistIds',
    'playlistVideos',
    'hiddenVideoIds',
    'syncStatus',
    'lastAccountKey',
    'accountSelections',
  ]);

  if (!ok) {
    return { playlists: current.availablePlaylists, loggedOut: false, ok: false };
  }

  const switched = Boolean(
    accountKey
    && current.lastAccountKey
    && accountKey !== current.lastAccountKey,
  );

  if (switched) {
    const nextSelections = { ...(current.accountSelections || {}) };
    if (current.lastAccountKey !== 'signed_out') {
      nextSelections[current.lastAccountKey] = normalizeSelectedIds(current.selectedPlaylistIds);
    }

    const nextSelectedIds = accountKey === 'signed_out'
      ? [WATCH_LATER_ID]
      : (Array.isArray(nextSelections[accountKey])
        ? normalizeSelectedIds(nextSelections[accountKey])
        : [WATCH_LATER_ID]);

    const nextPlaylists = filterValidPlaylists(playlists);
    const hasCustomPlaylists = nextPlaylists.some((p) => p.id !== WATCH_LATER_ID);
    const nextStatus = loggedOut && !hasCustomPlaylists
      ? { state: 'signed_out', message: 'Sign in to YouTube to discover playlists', count: 0 }
      : { state: 'idle', message: '', count: 0 };

    await setSettings({
      lastAccountKey: accountKey,
      accountSelections: nextSelections,
      selectedPlaylistIds: nextSelectedIds,
      availablePlaylists: nextPlaylists,
      playlistVideos: {},
      hiddenVideoIds: [],
      hiddenVideoMap: {},
      lastSyncTime: null,
      syncStatus: nextStatus,
    });

    if (!loggedOut) {
      if (current.enabled) {
        syncPlaylists();
      } else {
        dirtyWhileDisabled = true;
      }
    }

    return { playlists: nextPlaylists, loggedOut, ok: true };
  }

  const merged = applySyncedPlaylistCounts(
    mergePlaylists(current.availablePlaylists, playlists),
    current.playlistVideos,
  );
  const updates = { availablePlaylists: merged };
  if (!current.lastAccountKey && accountKey) {
    updates.lastAccountKey = accountKey;
  }
  if (loggedOut && !merged.some((p) => p.id !== WATCH_LATER_ID)) {
    updates.syncStatus = {
      state: 'signed_out',
      message: 'Sign in to YouTube to discover playlists',
      count: current.hiddenVideoIds.length,
    };
  } else if (!loggedOut && current.syncStatus?.state === 'signed_out') {
    updates.syncStatus = {
      state: 'idle',
      message: '',
      count: current.hiddenVideoIds.length,
    };
  }
  await setSettings(updates);
  return { playlists: merged, loggedOut, ok: true };
}

/**
 * Trigger a background sync only when filtering is enabled, no sync is running,
 * and cached data is missing or older than staleMs.
 */
export async function ensureFreshSync(staleMs = SYNC_STALE_MS) {
  const { enabled, lastSyncTime, syncStatus, hiddenVideoIds } = await getSettings([
    'enabled',
    'lastSyncTime',
    'syncStatus',
    'hiddenVideoIds',
  ]);

  // Recover from a stale syncing state left behind if the service worker terminated mid-sync
  if (!activeSyncPromise && syncStatus?.state === 'syncing') {
    await setSettings({
      syncStatus: {
        state: 'idle',
        message: '',
        count: Array.isArray(hiddenVideoIds) ? hiddenVideoIds.length : 0,
      },
    });
  }

  if (!enabled) {
    return { triggered: false, reason: 'disabled' };
  }

  if (activeSyncPromise) {
    return { triggered: false, reason: 'already_syncing' };
  }

  if (!dirtyWhileDisabled) {
    const lastMs = lastSyncTime ? Date.parse(lastSyncTime) : NaN;
    const isFresh = Number.isFinite(lastMs) && (Date.now() - lastMs) < staleMs;
    if (isFresh) {
      return { triggered: false, reason: 'fresh' };
    }
  }

  dirtyWhileDisabled = false;
  syncPlaylists();
  return { triggered: true };
}

/**
 * Coalesce bursty sync triggers (e.g., rapid playlist edits) into a single sync run.
 */
export function triggerDebouncedSync(delayMs = 1800) {
  if (debouncedTimer) clearTimeout(debouncedTimer);
  debouncedTimer = setTimeout(async () => {
    debouncedTimer = null;
    const { enabled } = await getSettings(['enabled']);
    if (!enabled) {
      dirtyWhileDisabled = true;
      return;
    }
    syncPlaylists();
  }, delayMs);
}

/**
 * Run a full sync across all selected playlists.
 * Concurrent calls coalesce cleanly so storage writes never race.
 */
export function syncPlaylists() {
  if (activeSyncPromise) {
    pendingResync = true;
    return activeSyncPromise;
  }

  activeSyncPromise = (async () => {
    let lastResult;
    do {
      pendingResync = false;
      lastResult = await executeSync();
    } while (pendingResync);
    return lastResult;
  })().finally(() => {
    activeSyncPromise = null;
  });

  return activeSyncPromise;
}

async function runWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;

  async function next() {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await worker(items[index], index);
    }
  }

  const workers = Array.from({ length: Math.min(limit, items.length) }, () => next());
  await Promise.all(workers);
  return results;
}

async function executeSync() {
  const current = await getSettings([
    'selectedPlaylistIds',
    'availablePlaylists',
    'playlistVideos',
    'hiddenVideoIds',
    'lastAccountKey',
    'accountSelections',
  ]);

  const existingCount = current.hiddenVideoIds.length;

  await setSettings({
    syncStatus: {
      state: 'syncing',
      message: 'Discovering playlists...',
      count: existingCount,
    },
  });

  try {
    let selectedIds = normalizeSelectedIds(current.selectedPlaylistIds);

    const {
      playlists: discovered,
      loggedOut: discoveryLoggedOut,
      accountKey: detectedAccountKey,
      tabId: discoveryTabId,
    } = await fetchUserPlaylists();

    const switchedDuringSync = Boolean(
      detectedAccountKey
      && current.lastAccountKey
      && detectedAccountKey !== current.lastAccountKey,
    );

    const activeAccountKey = detectedAccountKey || current.lastAccountKey || null;
    const nextAccountSelections = { ...(current.accountSelections || {}) };

    let mergedPlaylists;
    let nextPlaylistVideos;
    if (switchedDuringSync) {
      if (current.lastAccountKey !== 'signed_out') {
        nextAccountSelections[current.lastAccountKey] = selectedIds;
      }
      selectedIds = detectedAccountKey === 'signed_out'
        ? [WATCH_LATER_ID]
        : (Array.isArray(nextAccountSelections[detectedAccountKey])
          ? normalizeSelectedIds(nextAccountSelections[detectedAccountKey])
          : [WATCH_LATER_ID]);
      mergedPlaylists = filterValidPlaylists(discovered);
      nextPlaylistVideos = {};
    } else {
      mergedPlaylists = mergePlaylists(current.availablePlaylists, discovered);
      nextPlaylistVideos = { ...(current.playlistVideos || {}) };
    }

    let anyLoggedOut = discoveryLoggedOut;
    let successfulFetches = 0;
    let failedFetches = 0;
    let loggedOutFetches = 0;
    const baselineCount = switchedDuringSync ? 0 : existingCount;

    if (selectedIds.length > 0) {
      const fetched = await runWithConcurrency(selectedIds, SYNC_CONCURRENCY, async (playlistId) => {
        const title = getPlaylistTitle(playlistId, mergedPlaylists);
        await setSettings({
          syncStatus: {
            state: 'syncing',
            message: `Syncing "${title}"...`,
            count: baselineCount,
          },
        });
        const res = await fetchPlaylistVideoIds(playlistId, {
          preferredTabId: discoveryTabId,
          expectedAccountKey: activeAccountKey,
        });
        return { playlistId, ...res };
      });

      for (const item of fetched) {
        if (item.loggedOut) anyLoggedOut = true;
        if (item.ok) {
          if (item.loggedOut && item.videoIds.length === 0) {
            loggedOutFetches++;
          } else {
            successfulFetches++;
            nextPlaylistVideos[item.playlistId] = item.videoIds;
          }
        } else {
          failedFetches++;
        }
      }
    }

    mergedPlaylists = applySyncedPlaylistCounts(mergedPlaylists, nextPlaylistVideos);

    // Re-read latest settings so mid-sync checkbox toggles or account switches are respected
    const latest = await getSettings([
      'selectedPlaylistIds',
      'lastAccountKey',
      'accountSelections',
      'syncStatus',
    ]);

    const divergedAccount = switchedDuringSync
      ? Boolean(
          latest.lastAccountKey
          && latest.lastAccountKey !== current.lastAccountKey
          && latest.lastAccountKey !== activeAccountKey,
        )
      : Boolean(
          (latest.lastAccountKey && activeAccountKey && latest.lastAccountKey !== activeAccountKey)
          || (latest.lastAccountKey && !activeAccountKey && latest.lastAccountKey !== current.lastAccountKey),
        );
    if (divergedAccount) {
      if (!pendingResync && latest.syncStatus?.state === 'syncing') {
        await setSettings({
          syncStatus: latest.lastAccountKey === 'signed_out'
            ? { state: 'signed_out', message: 'Sign in to YouTube to sync your playlists', count: 0 }
            : { state: 'idle', message: '', count: 0 },
        });
      }
      return { success: false, state: 'aborted' };
    }

    const latestSelectedIds = switchedDuringSync && latest.lastAccountKey === current.lastAccountKey
      ? selectedIds
      : normalizeSelectedIds(latest.selectedPlaylistIds);

    const mergedAccountSelections = {
      ...(latest.accountSelections || {}),
    };
    if (switchedDuringSync && current.lastAccountKey !== 'signed_out') {
      mergedAccountSelections[current.lastAccountKey] = nextAccountSelections[current.lastAccountKey];
    }
    if (activeAccountKey && activeAccountKey !== 'signed_out') {
      mergedAccountSelections[activeAccountKey] = latestSelectedIds;
    }

    const accountStateUpdates = {};
    if (activeAccountKey) {
      accountStateUpdates.lastAccountKey = activeAccountKey;
    }
    if (switchedDuringSync || (activeAccountKey && activeAccountKey !== 'signed_out')) {
      accountStateUpdates.accountSelections = mergedAccountSelections;
    }
    if (switchedDuringSync) {
      accountStateUpdates.selectedPlaylistIds = latestSelectedIds;
      accountStateUpdates.playlistVideos = nextPlaylistVideos;
      accountStateUpdates.hiddenVideoIds = [];
      accountStateUpdates.hiddenVideoMap = {};
      accountStateUpdates.lastSyncTime = null;
    }

    const { hiddenVideoIds, hiddenVideoMap } = buildHiddenIndex(
      latestSelectedIds,
      nextPlaylistVideos,
      mergedPlaylists,
    );

    // Explicitly surface signed-out state when YouTube reports logged out and nothing synced
    if (anyLoggedOut && successfulFetches === 0 && (selectedIds.length === 0 || loggedOutFetches > 0)) {
      await setSettings({
        ...accountStateUpdates,
        availablePlaylists: filterValidPlaylists(mergedPlaylists),
        syncStatus: {
          state: 'signed_out',
          message: 'Sign in to YouTube to sync your playlists',
          count: baselineCount,
        },
      });
      return {
        success: false,
        state: 'signed_out',
        error: 'Sign in to YouTube to sync your playlists',
      };
    }

    // If every selected playlist fetch failed (e.g., offline), keep prior index and report error
    if (selectedIds.length > 0 && successfulFetches === 0 && failedFetches > 0) {
      await setSettings({
        ...accountStateUpdates,
        availablePlaylists: filterValidPlaylists(mergedPlaylists),
        syncStatus: {
          state: 'error',
          message: 'Could not reach YouTube. Check your connection.',
          count: baselineCount,
        },
      });
      return {
        success: false,
        state: 'error',
        error: 'Could not reach YouTube. Check your connection.',
      };
    }

    const syncTime = new Date().toISOString();
    const videoLabel = `${hiddenVideoIds.length} video${hiddenVideoIds.length === 1 ? '' : 's'}`;
    let message;
    if (failedFetches > 0) {
      message = `Synced ${videoLabel} (${failedFetches} playlist${failedFetches === 1 ? '' : 's'} failed)`;
    } else if (loggedOutFetches > 0) {
      message = `Synced ${videoLabel} (sign in for private playlists)`;
    } else {
      message = `Synced ${videoLabel}`;
    }

    await setSettings({
      ...accountStateUpdates,
      availablePlaylists: filterValidPlaylists(mergedPlaylists),
      playlistVideos: nextPlaylistVideos,
      hiddenVideoIds,
      hiddenVideoMap,
      lastSyncTime: syncTime,
      syncStatus: {
        state: 'idle',
        message,
        count: hiddenVideoIds.length,
      },
    });

    return { success: true, count: hiddenVideoIds.length, lastSyncTime: syncTime };
  } catch (err) {
    const message = err?.message || 'Unexpected sync error';
    await setSettings({
      syncStatus: {
        state: 'error',
        message: `Sync failed: ${message}`,
        count: existingCount,
      },
    });
    return { success: false, state: 'error', error: message };
  }
}

/**
 * Optimistically apply a Watch Later add/remove locally, then trigger a debounced sync.
 */
export async function handleWatchLaterChange({ videoId, removed = false } = {}) {
  const current = await getSettings([
    'selectedPlaylistIds',
    'availablePlaylists',
    'playlistVideos',
    'hiddenVideoMap',
  ]);

  if (!current.selectedPlaylistIds.includes(WATCH_LATER_ID)) {
    return { skipped: true };
  }

  if (typeof videoId === 'string' && VIDEO_ID_PATTERN.test(videoId)) {
    const nextPlaylistVideos = { ...(current.playlistVideos || {}) };
    let wlList = Array.isArray(nextPlaylistVideos[WATCH_LATER_ID])
      ? [...nextPlaylistVideos[WATCH_LATER_ID]]
      : [];

    // Seed WL list from legacy map if playlistVideos['WL'] isn't populated yet
    if (wlList.length === 0 && current.hiddenVideoMap) {
      for (const [id, info] of Object.entries(current.hiddenVideoMap)) {
        if (info?.playlistId === WATCH_LATER_ID && VIDEO_ID_PATTERN.test(id)) {
          wlList.push(id);
        }
      }
    }

    const wlSet = new Set(wlList);
    if (removed) {
      wlSet.delete(videoId);
    } else {
      wlSet.add(videoId);
    }
    nextPlaylistVideos[WATCH_LATER_ID] = Array.from(wlSet);

    const nextPlaylists = (current.availablePlaylists || []).map((pl) => (
      pl.id === WATCH_LATER_ID
        ? { id: WATCH_LATER_ID, title: WATCH_LATER_TITLE, count: wlSet.size }
        : pl
    ));

    const { hiddenVideoIds, hiddenVideoMap } = buildHiddenIndex(
      current.selectedPlaylistIds,
      nextPlaylistVideos,
      nextPlaylists,
    );

    await setSettings({
      availablePlaylists: filterValidPlaylists(nextPlaylists),
      playlistVideos: nextPlaylistVideos,
      hiddenVideoIds,
      hiddenVideoMap,
    });
  }

  triggerDebouncedSync(1800);
  return { success: true };
}

/**
 * Persist updated user settings and immediately apply derived side effects.
 */
export async function updateSettings(partialSettings) {
  if (!partialSettings || typeof partialSettings !== 'object') {
    return { success: false, error: 'Invalid settings payload' };
  }

  const updates = {};
  let needsSync = false;

  if (partialSettings.enabled !== undefined) {
    updates.enabled = Boolean(partialSettings.enabled);
  }

  if (partialSettings.hideMode !== undefined) {
    updates.hideMode = partialSettings.hideMode === 'dim' ? 'dim' : 'hide';
  }

  if (partialSettings.selectedPlaylistIds !== undefined) {
    const normalizedSelected = normalizeSelectedIds(partialSettings.selectedPlaylistIds);
    updates.selectedPlaylistIds = normalizedSelected;

    const current = await getSettings([
      'playlistVideos',
      'availablePlaylists',
      'lastAccountKey',
      'accountSelections',
    ]);
    const playlistVideos = current.playlistVideos || {};

    if (current.lastAccountKey && current.lastAccountKey !== 'signed_out') {
      updates.accountSelections = {
        ...(current.accountSelections || {}),
        [current.lastAccountKey]: normalizedSelected,
      };
    }

    // Recompute hidden index immediately from cached playlists
    const { hiddenVideoIds, hiddenVideoMap } = buildHiddenIndex(
      normalizedSelected,
      playlistVideos,
      current.availablePlaylists,
    );
    updates.hiddenVideoIds = hiddenVideoIds;
    updates.hiddenVideoMap = hiddenVideoMap;

    needsSync = normalizedSelected.some((id) => !Array.isArray(playlistVideos[id]));
  }

  if (partialSettings.availablePlaylists !== undefined) {
    updates.availablePlaylists = filterValidPlaylists(partialSettings.availablePlaylists);
  }

  if (Object.keys(updates).length > 0) {
    await setSettings(updates);
  }

  return { success: true, needsSync };
}
