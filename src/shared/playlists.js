/**
 * Pure playlist normalization, merging, count parsing, and index-building utilities.
 */

import {
  VALID_PLAYLIST_PREFIXES,
  VIDEO_ID_PATTERN,
  WATCH_LATER_ID,
  WATCH_LATER_TITLE,
} from './constants.js';

const PLAYLIST_ID_CHARS = /^[a-zA-Z0-9_-]{2,}$/;
const UNTITLED_FALLBACK = 'Untitled Playlist';

/**
 * Strip YouTube's browse-endpoint "VL" prefix from playlist IDs when present.
 */
export function normalizePlaylistId(rawId) {
  if (typeof rawId !== 'string') return null;
  const trimmed = rawId.trim();
  if (!trimmed) return null;

  let normalized = trimmed;
  if (trimmed === 'VLWL') {
    normalized = WATCH_LATER_ID;
  } else if (trimmed.startsWith('VL') && trimmed.length >= 4) {
    const candidate = trimmed.slice(2);
    if (VALID_PLAYLIST_PREFIXES.some((prefix) => candidate.startsWith(prefix))) {
      normalized = candidate;
    }
  }

  return PLAYLIST_ID_CHARS.test(normalized) ? normalized : null;
}

/**
 * Return true if id is Watch Later or a supported user playlist prefix.
 */
export function isValidPlaylistId(id) {
  const normalized = normalizePlaylistId(id);
  if (!normalized) return false;
  if (normalized === WATCH_LATER_ID) return true;
  return VALID_PLAYLIST_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

/**
 * Parse a numeric video count from strings like "42 videos", "1,234 videos", "2.0K videos", or "42".
 */
export function parseVideoCount(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.floor(value);
  }
  if (typeof value !== 'string') return null;

  const abbrevMatch = value.match(
    /(?<![\p{L}\p{N}])(\d+(?:[.,]\d+)?)\s*(?:(млрд\.?|млн\.?|тыс\.?|tis\.?|tys\.?|tsd\.?|mld\.?|mrd\.?|mio\.?|mln\.?|mil\.?|[kmb])(?![\p{L}\p{N}])|(万|만))/iu,
  );
  if (abbrevMatch) {
    const num = Number.parseFloat(abbrevMatch[1].replace(',', '.'));
    const rawUnit = (abbrevMatch[2] || abbrevMatch[3]).toLowerCase();
    const multipliers = {
      k: 1e3,
      tis: 1e3,
      tys: 1e3,
      tsd: 1e3,
      тыс: 1e3,
      mil: 1e3,
      万: 1e4,
      만: 1e4,
      m: 1e6,
      'mil.': 1e6,
      mio: 1e6,
      mln: 1e6,
      млн: 1e6,
      b: 1e9,
      mld: 1e9,
      mrd: 1e9,
      млрд: 1e9,
    };
    const multiplier = multipliers[rawUnit] ?? multipliers[rawUnit.replace(/\.$/, '')];
    if (Number.isFinite(num) && num >= 0 && multiplier) {
      return Math.round(num * multiplier);
    }
  }

  const match = value.replace(/[\s,.\u00a0]/g, '').match(/(\d+)/);
  if (!match) return null;

  const parsed = Number.parseInt(match[1], 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

/**
 * Sanitize and normalize a single playlist entry.
 */
function normalizeEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const id = normalizePlaylistId(entry.id);
  if (!id || !isValidPlaylistId(id)) return null;

  const rawTitle = typeof entry.title === 'string' ? entry.title.trim() : '';
  const title = id === WATCH_LATER_ID
    ? WATCH_LATER_TITLE
    : (rawTitle || UNTITLED_FALLBACK);

  const count = parseVideoCount(entry.count);
  return { id, title, count };
}

/**
 * Filter and normalize an array of playlists, guaranteeing Watch Later is present and first.
 */
export function filterValidPlaylists(list) {
  const map = new Map();
  map.set(WATCH_LATER_ID, { id: WATCH_LATER_ID, title: WATCH_LATER_TITLE, count: null });

  if (Array.isArray(list)) {
    for (const raw of list) {
      const entry = normalizeEntry(raw);
      if (!entry) continue;

      if (entry.id === WATCH_LATER_ID) {
        const current = map.get(WATCH_LATER_ID);
        map.set(WATCH_LATER_ID, {
          id: WATCH_LATER_ID,
          title: WATCH_LATER_TITLE,
          count: entry.count ?? current.count,
        });
        continue;
      }

      if (!map.has(entry.id)) {
        map.set(entry.id, entry);
      } else {
        const current = map.get(entry.id);
        map.set(entry.id, {
          id: entry.id,
          title: current.title === UNTITLED_FALLBACK && entry.title !== UNTITLED_FALLBACK
            ? entry.title
            : current.title,
          count: entry.count ?? current.count,
        });
      }
    }
  }

  return orderPlaylists(Array.from(map.values()));
}

/**
 * Merge existing and newly discovered playlists, preserving real titles and known counts.
 */
export function mergePlaylists(existing, discovered, { preferNewTitle = true } = {}) {
  const map = new Map();
  map.set(WATCH_LATER_ID, { id: WATCH_LATER_ID, title: WATCH_LATER_TITLE, count: null });

  const applyList = (list, preferNewTitle) => {
    if (!Array.isArray(list)) return;
    for (const raw of list) {
      const entry = normalizeEntry(raw);
      if (!entry) continue;

      const prev = map.get(entry.id);
      if (!prev) {
        map.set(entry.id, entry);
        continue;
      }

      let title = prev.title;
      if (entry.id === WATCH_LATER_ID) {
        title = WATCH_LATER_TITLE;
      } else if (entry.title !== UNTITLED_FALLBACK) {
        if (preferNewTitle || prev.title === UNTITLED_FALLBACK) {
          title = entry.title;
        }
      }

      map.set(entry.id, {
        id: entry.id,
        title,
        count: entry.count ?? prev.count,
      });
    }
  };

  applyList(existing, false);
  applyList(discovered, preferNewTitle);

  return orderPlaylists(Array.from(map.values()));
}

function orderPlaylists(playlists) {
  const wl = playlists.find((p) => p.id === WATCH_LATER_ID)
    || { id: WATCH_LATER_ID, title: WATCH_LATER_TITLE, count: null };
  const others = playlists.filter((p) => p.id !== WATCH_LATER_ID);
  return [wl, ...others];
}

/**
 * Look up display title for a playlist ID.
 */
export function getPlaylistTitle(playlistId, playlists) {
  const normalized = normalizePlaylistId(playlistId) || playlistId;
  if (normalized === WATCH_LATER_ID) return WATCH_LATER_TITLE;
  if (Array.isArray(playlists)) {
    const match = playlists.find((p) => p && p.id === normalized);
    if (match && match.title) return match.title;
  }
  return normalized;
}

/**
 * Build flat hiddenVideoIds and first-match hiddenVideoMap from per-playlist caches.
 */
export function buildHiddenIndex(selectedPlaylistIds, playlistVideos, availablePlaylists) {
  const hiddenIdsSet = new Set();
  const hiddenVideoMap = {};

  if (!Array.isArray(selectedPlaylistIds) || !playlistVideos || typeof playlistVideos !== 'object') {
    return { hiddenVideoIds: [], hiddenVideoMap };
  }

  for (const rawPlaylistId of selectedPlaylistIds) {
    const playlistId = normalizePlaylistId(rawPlaylistId);
    if (!playlistId) continue;

    const videos = playlistVideos[playlistId];
    if (!Array.isArray(videos)) continue;

    const playlistTitle = getPlaylistTitle(playlistId, availablePlaylists);
    for (const videoId of videos) {
      if (typeof videoId !== 'string' || !VIDEO_ID_PATTERN.test(videoId)) continue;
      hiddenIdsSet.add(videoId);
      if (!hiddenVideoMap[videoId]) {
        hiddenVideoMap[videoId] = { playlistId, playlistTitle };
      }
    }
  }

  return {
    hiddenVideoIds: Array.from(hiddenIdsSet),
    hiddenVideoMap,
  };
}
