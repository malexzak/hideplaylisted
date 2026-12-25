/**
 * Shared constants for YouTube Playlist Video Hider.
 */

export const WATCH_LATER_ID = 'WL';
export const WATCH_LATER_TITLE = 'Watch Later';
export const VALID_PLAYLIST_PREFIXES = ['PL', 'LL', 'FL', 'LM', 'UU'];
export const YOUTUBE_ORIGIN = 'https://www.youtube.com';
export const VIDEO_ID_PATTERN = /^[a-zA-Z0-9_-]{11}$/;
export const SYNC_STALE_MS = 5 * 60 * 1000;

export const MESSAGE_ACTIONS = Object.freeze({
  SYNC_NOW: 'SYNC_NOW',
  ENSURE_FRESH: 'ENSURE_FRESH',
  FETCH_AVAILABLE_PLAYLISTS: 'FETCH_AVAILABLE_PLAYLISTS',
  UPDATE_SETTINGS: 'UPDATE_SETTINGS',
  WATCH_LATER_ADDED: 'WATCH_LATER_ADDED',
  EXTRACT_DOM_PLAYLISTS: 'EXTRACT_DOM_PLAYLISTS',
  GET_PAGE_STATS: 'GET_PAGE_STATS',
  INNERTUBE_REQUEST: 'INNERTUBE_REQUEST',
  ACCOUNT_CHECK: 'ACCOUNT_CHECK',
});

export const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  hideMode: 'hide', // 'hide' | 'dim'
  selectedPlaylistIds: [WATCH_LATER_ID],
  availablePlaylists: [{ id: WATCH_LATER_ID, title: WATCH_LATER_TITLE, count: null }],
  playlistVideos: {}, // playlistId -> string[]
  hiddenVideoIds: [],
  hiddenVideoMap: {}, // videoId -> { playlistId, playlistTitle }
  lastAccountKey: null,
  accountSelections: {}, // accountKey -> string[]
  lastSyncTime: null,
  syncStatus: { state: 'idle', message: '', count: 0 },
});

export const STORAGE_KEYS = Object.freeze(Object.keys(DEFAULT_SETTINGS));
