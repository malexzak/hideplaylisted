/**
 * Async wrappers over chrome.storage.local with safe defaults and migration.
 */

import { DEFAULT_SETTINGS, STORAGE_KEYS, VIDEO_ID_PATTERN } from './constants.js';
import { filterValidPlaylists, isValidPlaylistId, normalizePlaylistId } from './playlists.js';

function cloneDefault(value) {
  if (Array.isArray(value)) return value.map(cloneDefault);
  if (value && typeof value === 'object') {
    const copy = {};
    for (const [k, v] of Object.entries(value)) {
      copy[k] = cloneDefault(v);
    }
    return copy;
  }
  return value;
}

/**
 * Read settings from chrome.storage.local, filling any missing keys with defaults.
 */
export async function getSettings(keys = STORAGE_KEYS) {
  const requested = Array.isArray(keys) ? keys : STORAGE_KEYS;
  const raw = await chrome.storage.local.get(requested);
  const result = {};

  for (const key of requested) {
    if (raw[key] !== undefined) {
      result[key] = raw[key];
    } else if (Object.prototype.hasOwnProperty.call(DEFAULT_SETTINGS, key)) {
      result[key] = cloneDefault(DEFAULT_SETTINGS[key]);
    }
  }

  return result;
}

/**
 * Persist partial settings to chrome.storage.local.
 */
export async function setSettings(partial) {
  if (!partial || typeof partial !== 'object') return;
  await chrome.storage.local.set(partial);
}

/**
 * Ensure all default keys exist on install/upgrade without overwriting user choices.
 */
export async function initializeStorage() {
  const existing = await chrome.storage.local.get(null);
  const updates = {};

  for (const [key, defaultValue] of Object.entries(DEFAULT_SETTINGS)) {
    if (existing[key] === undefined) {
      updates[key] = cloneDefault(defaultValue);
    }
  }

  // Normalize any legacy playlist entries while preserving order & metadata
  if (Array.isArray(existing.availablePlaylists)) {
    updates.availablePlaylists = filterValidPlaylists(existing.availablePlaylists);
  }

  if (Array.isArray(existing.selectedPlaylistIds)) {
    updates.selectedPlaylistIds = Array.from(
      new Set(
        existing.selectedPlaylistIds
          .map(normalizePlaylistId)
          .filter((id) => Boolean(id) && isValidPlaylistId(id)),
      ),
    );
  }

  // Seed playlistVideos['WL'] from legacy v1.0.1 hiddenVideoMap if upgrading
  if (
    existing.playlistVideos === undefined
    && existing.hiddenVideoMap
    && typeof existing.hiddenVideoMap === 'object'
  ) {
    const migrated = {};
    for (const [videoId, info] of Object.entries(existing.hiddenVideoMap)) {
      const playlistId = normalizePlaylistId(info?.playlistId);
      if (!playlistId || !isValidPlaylistId(playlistId) || !VIDEO_ID_PATTERN.test(videoId)) continue;
      if (!migrated[playlistId]) migrated[playlistId] = [];
      migrated[playlistId].push(videoId);
    }
    updates.playlistVideos = migrated;
  }

  // Reset any stale syncing status left behind by a reload/upgrade mid-sync
  if (existing.syncStatus?.state === 'syncing') {
    updates.syncStatus = {
      state: 'idle',
      message: '',
      count: Array.isArray(existing.hiddenVideoIds) ? existing.hiddenVideoIds.length : 0,
    };
  }

  if (Object.keys(updates).length > 0) {
    await chrome.storage.local.set(updates);
  }

  // Remove deprecated periodic auto-sync key from earlier versions
  if (existing.autoSyncMinutes !== undefined) {
    await chrome.storage.local.remove('autoSyncMinutes');
  }

  return { ...cloneDefault(DEFAULT_SETTINGS), ...existing, ...updates };
}
