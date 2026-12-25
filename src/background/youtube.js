/**
 * YouTube HTML / InnerTube fetching and parsing helpers.
 */

import {
  MESSAGE_ACTIONS,
  VIDEO_ID_PATTERN,
  WATCH_LATER_ID,
  WATCH_LATER_TITLE,
  YOUTUBE_ORIGIN,
} from '../shared/constants.js';
import {
  isValidPlaylistId,
  mergePlaylists,
  normalizePlaylistId,
  parseVideoCount,
} from '../shared/playlists.js';

const FETCH_TIMEOUT_MS = 15000;
const MAX_PLAYLIST_PAGES = 25;
const FALLBACK_CLIENT_VERSION = '2.20260101.00.00';

const PLAYLIST_DISCOVERY_URLS = [
  `${YOUTUBE_ORIGIN}/feed/playlists`,
  `${YOUTUBE_ORIGIN}/feed/library`,
  `${YOUTUBE_ORIGIN}/you`,
];

/**
 * fetch() wrapper that aborts after timeoutMs.
 */
export async function fetchWithTimeout(url, options = {}, timeoutMs = FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timeoutId);
  }
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Balanced-brace JSON extractor for inline YouTube script variables.
 * Supports `var X = {...}`, `let X = {...}`, `const X = {...}`,
 * `window["X"] = {...}`, `window['X'] = {...}`, `window.X = {...}`, and `X = {...}`.
 */
export function extractJsonObject(html, varName) {
  if (!html || typeof html !== 'string' || !varName) return null;

  const escaped = escapeRegExp(varName);
  const pattern = new RegExp(
    `(?:(?:var|let|const)\\s+${escaped}|window\\[['"]${escaped}['"]\\]|window\\.${escaped}|(?<![.$\\w])${escaped})\\s*=\\s*`,
    'g',
  );

  for (const match of html.matchAll(pattern)) {
    if (match.index === undefined) continue;
    const startIndex = match.index + match[0].length;
    if (html[startIndex] !== '{') continue;

    let depth = 0;
    let quote = null;
    let escaping = false;

    for (let i = startIndex; i < html.length; i++) {
      const ch = html[i];

      if (escaping) {
        escaping = false;
        continue;
      }

      if (quote) {
        if (ch === '\\') {
          escaping = true;
        } else if (ch === quote) {
          quote = null;
        }
        continue;
      }

      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }

      if (ch === '{') {
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0) {
          try {
            return JSON.parse(html.slice(startIndex, i + 1));
          } catch {
            break;
          }
        }
      }
    }
  }

  return null;
}

/**
 * Extract InnerTube config values from a YouTube HTML page.
 */
export function extractYtConfig(html) {
  if (!html || typeof html !== 'string') {
    return { apiKey: null, clientVersion: FALLBACK_CLIENT_VERSION, loggedIn: null };
  }

  const apiKeyMatch = html.match(/"INNERTUBE_API_KEY"\s*:\s*"([a-zA-Z0-9_-]+)"/);
  const clientVersionMatch = html.match(/"INNERTUBE_CLIENT_VERSION"\s*:\s*"([^"]+)"/);
  const loggedInMatch = html.match(/"LOGGED_IN"\s*:\s*(true|false)/);

  return {
    apiKey: apiKeyMatch ? apiKeyMatch[1] : null,
    clientVersion: clientVersionMatch ? clientVersionMatch[1] : FALLBACK_CLIENT_VERSION,
    loggedIn: loggedInMatch ? loggedInMatch[1] === 'true' : null,
  };
}

/**
 * Extract plain text from a YouTube text node (string, simpleText, content, or runs).
 */
export function extractText(node) {
  if (!node) return '';
  if (typeof node === 'string') return node.trim();
  if (typeof node.content === 'string') return node.content.trim();
  if (typeof node.simpleText === 'string') return node.simpleText.trim();
  if (Array.isArray(node.runs)) {
    return node.runs.map((run) => (run && typeof run.text === 'string' ? run.text : '')).join('').trim();
  }
  return '';
}

function extractCountFromNode(node) {
  if (!node || typeof node !== 'object') return null;

  const direct = extractText(node.videoCountText)
    || extractText(node.videoCountShortText);
  if (direct && /\d/.test(direct)) {
    const parsed = parseVideoCount(direct);
    if (parsed !== null && !/ago|view/i.test(direct)) return parsed;
  }

  if (typeof node.videoCount === 'string' || typeof node.videoCount === 'number') {
    const parsed = parseVideoCount(node.videoCount);
    if (parsed !== null) return parsed;
  }

  // Modern lockupViewModel thumbnail badges (e.g. "42 videos")
  const overlays = node.contentImage?.collectionThumbnailViewModel?.primaryThumbnail
    ?.thumbnailViewModel?.overlays;
  if (Array.isArray(overlays)) {
    for (const overlay of overlays) {
      const badges = overlay?.thumbnailOverlayBadgeViewModel?.thumbnailBadges;
      if (!Array.isArray(badges)) continue;
      for (const badge of badges) {
        const text = badge?.thumbnailBadgeViewModel?.text;
        if (typeof text === 'string' && /video/i.test(text)) {
          const parsed = parseVideoCount(text);
          if (parsed !== null) return parsed;
        }
      }
    }
  }

  // Lockup metadata rows (e.g. "12 videos" or "Updated today")
  const rows = node.metadata?.lockupMetadataViewModel?.metadata?.contentMetadataViewModel?.metadataRows;
  if (Array.isArray(rows)) {
    for (const row of rows) {
      const parts = row?.metadataParts;
      if (!Array.isArray(parts)) continue;
      for (const part of parts) {
        const text = extractText(part?.text);
        if (text && /\bvideos?\b/i.test(text)) {
          const parsed = parseVideoCount(text);
          if (parsed !== null) return parsed;
        }
      }
    }
  }

  return null;
}

/**
 * Extract user playlists from ytInitialData or ytInitialGuideData JSON trees.
 */
export function extractPlaylistsFromTree(tree) {
  if (!tree || typeof tree !== 'object') return [];

  const found = new Map();

  function record(rawId, title, count = null) {
    const id = normalizePlaylistId(rawId);
    if (!id || !isValidPlaylistId(id)) return;

    const cleanTitle = id === WATCH_LATER_ID
      ? WATCH_LATER_TITLE
      : (typeof title === 'string' ? title.trim() : '');
    const resolvedTitle = cleanTitle || 'Untitled Playlist';

    const prev = found.get(id);
    if (!prev) {
      found.set(id, { id, title: resolvedTitle, count: parseVideoCount(count) });
      return;
    }

    found.set(id, {
      id,
      title: prev.title === 'Untitled Playlist' && resolvedTitle !== 'Untitled Playlist'
        ? resolvedTitle
        : prev.title,
      count: parseVideoCount(count) ?? prev.count,
    });
  }

  function walk(node) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }

    const standard = node.gridPlaylistRenderer
      || node.playlistRenderer
      || node.compactPlaylistRenderer
      || node.playlistLockupViewModel;
    if (standard) {
      const rawId = standard.playlistId || standard.contentId;
      const title = extractText(standard.title || standard.heading);
      const count = extractCountFromNode(standard);
      record(rawId, title, count);
    }

    if (node.lockupViewModel) {
      const lvm = node.lockupViewModel;
      const isVideo = lvm.contentType === 'LOCKUP_CONTENT_TYPE_VIDEO';
      if (!isVideo) {
        const nav = lvm.rendererContext?.commandContext?.onTap?.innertubeCommand
          || lvm.onTap?.innertubeCommand;
        const rawId = [
          lvm.contentId,
          nav?.browseEndpoint?.browseId,
          nav?.watchEndpoint?.playlistId,
        ].find((candidate) => isValidPlaylistId(candidate));
        const title = extractText(
          lvm.metadata?.lockupMetadataViewModel?.title || lvm.title,
        );
        const count = extractCountFromNode(lvm);
        record(rawId, title, count);
      }
    }

    if (node.guideEntryRenderer) {
      const entry = node.guideEntryRenderer;
      const nav = entry.navigationEndpoint;
      let rawId = nav?.watchEndpoint?.playlistId || nav?.browseEndpoint?.browseId;
      const url = nav?.commandMetadata?.webCommandMetadata?.url;
      if (!rawId && typeof url === 'string' && url.includes('list=')) {
        const match = url.match(/[?&]list=([a-zA-Z0-9_-]+)/);
        if (match) rawId = match[1];
      }
      const title = extractText(entry.title || entry.formattedTitle);
      record(rawId, title, null);
    }

    for (const key of Object.keys(node)) {
      const child = node[key];
      if (child && typeof child === 'object') {
        walk(child);
      }
    }
  }

  walk(tree);
  return Array.from(found.values());
}

/**
 * Collect objects matching a predicate across a JSON tree.
 */
function collectContainers(root, keyName) {
  const results = [];
  function walk(node) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (Object.prototype.hasOwnProperty.call(node, keyName) && node[keyName] != null) {
      results.push(node[keyName]);
    }
    for (const key of Object.keys(node)) {
      const child = node[key];
      if (child && typeof child === 'object') {
        walk(child);
      }
    }
  }
  walk(root);
  return results;
}

function addIfVideoId(value, set) {
  if (typeof value === 'string' && VIDEO_ID_PATTERN.test(value)) {
    set.add(value);
  }
}

function extractVideoIdsFromItems(items, set) {
  if (!Array.isArray(items)) return;
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (item.playlistVideoRenderer) {
      addIfVideoId(item.playlistVideoRenderer.videoId, set);
    }
    if (item.lockupViewModel) {
      const lvm = item.lockupViewModel;
      const watchId = lvm.rendererContext?.commandContext?.onTap?.innertubeCommand?.watchEndpoint?.videoId;
      if (lvm.contentType === 'LOCKUP_CONTENT_TYPE_VIDEO' || watchId) {
        addIfVideoId(lvm.contentId || watchId, set);
      }
    }
    if (item.gridVideoRenderer) {
      addIfVideoId(item.gridVideoRenderer.videoId, set);
    }
    if (item.richItemRenderer?.content) {
      extractVideoIdsFromItems([item.richItemRenderer.content], set);
    }
  }
}

/**
 * Extract video IDs belonging strictly to the playlist itself (avoiding sidebar noise).
 */
export function extractPlaylistVideosFromTree(tree) {
  const videoIds = new Set();
  if (!tree || typeof tree !== 'object') return [];

  // 1. Primary initial playlist page container
  const listRenderers = collectContainers(tree, 'playlistVideoListRenderer');
  for (const renderer of listRenderers) {
    extractVideoIdsFromItems(renderer?.contents, videoIds);
  }

  // 2. InnerTube continuation actions
  const continuationActions = collectContainers(tree, 'appendContinuationItemsAction');
  for (const action of continuationActions) {
    extractVideoIdsFromItems(action?.continuationItems, videoIds);
  }

  // 3. Fallback: explicit playlistVideoRenderer entries anywhere in the tree
  if (videoIds.size === 0) {
    const pvRenderers = collectContainers(tree, 'playlistVideoRenderer');
    for (const pv of pvRenderers) {
      addIfVideoId(pv?.videoId, videoIds);
    }
  }

  // 4. Last-resort fallback: gridVideoRenderer entries (older/alternate playlist layouts)
  if (videoIds.size === 0) {
    const gvRenderers = collectContainers(tree, 'gridVideoRenderer');
    for (const gv of gvRenderers) {
      addIfVideoId(gv?.videoId, videoIds);
    }
  }

  return Array.from(videoIds);
}

function findContinuationTokenInNode(node) {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const token = findContinuationTokenInNode(item);
      if (token) return token;
    }
    return null;
  }

  const direct = node.continuationEndpoint?.continuationCommand?.token
    || node.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token;
  if (typeof direct === 'string' && direct.length > 0) {
    return direct;
  }

  for (const key of Object.keys(node)) {
    const child = node[key];
    if (child && typeof child === 'object') {
      const token = findContinuationTokenInNode(child);
      if (token) return token;
    }
  }
  return null;
}

/**
 * Extract the next-page continuation token, preferring the playlist container.
 */
export function extractPlaylistContinuationToken(tree) {
  if (!tree || typeof tree !== 'object') return null;

  const listRenderers = collectContainers(tree, 'playlistVideoListRenderer');
  for (const renderer of listRenderers) {
    const token = findContinuationTokenInNode(renderer?.contents);
    if (token) return token;
  }

  const continuationActions = collectContainers(tree, 'appendContinuationItemsAction');
  for (const action of continuationActions) {
    const token = findContinuationTokenInNode(action?.continuationItems);
    if (token) return token;
  }

  if (listRenderers.length > 0 || continuationActions.length > 0) {
    return null;
  }

  return findContinuationTokenInNode(tree);
}

async function fetchContinuationPage(token, apiKey, clientVersion) {
  try {
    const url = `${YOUTUBE_ORIGIN}/youtubei/v1/browse?key=${encodeURIComponent(apiKey)}`;
    const response = await fetchWithTimeout(url, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        context: {
          client: {
            clientName: 'WEB',
            clientVersion: clientVersion || FALLBACK_CLIENT_VERSION,
          },
        },
        continuation: token,
      }),
    });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

/**
 * Discover user playlists from YouTube pages (in parallel) and open YouTube tabs.
 */
export async function fetchUserPlaylists() {
  let discovered = [{ id: WATCH_LATER_ID, title: WATCH_LATER_TITLE, count: null }];
  let sawLoggedIn = false;
  let sawLoggedOut = false;
  let anyFetchSucceeded = false;

  const pageResults = await Promise.allSettled(
    PLAYLIST_DISCOVERY_URLS.map(async (url) => {
      const response = await fetchWithTimeout(url, {
        credentials: 'include',
        headers: { 'Accept-Language': 'en-US,en;q=0.9' },
      });
      if (!response.ok) return null;
      return response.text();
    }),
  );

  for (const result of pageResults) {
    if (result.status !== 'fulfilled' || !result.value) continue;
    anyFetchSucceeded = true;
    const html = result.value;
    const config = extractYtConfig(html);
    if (config.loggedIn === true) sawLoggedIn = true;
    if (config.loggedIn === false) sawLoggedOut = true;

    const initialData = extractJsonObject(html, 'ytInitialData');
    if (initialData) {
      discovered = mergePlaylists(discovered, extractPlaylistsFromTree(initialData));
    }

    const guideData = extractJsonObject(html, 'ytInitialGuideData');
    if (guideData) {
      discovered = mergePlaylists(discovered, extractPlaylistsFromTree(guideData));
    }
  }

  // Supplement with any playlists currently visible in open YouTube tabs
  try {
    const tabs = await chrome.tabs.query({ url: `${YOUTUBE_ORIGIN}/*` });
    const tabResults = await Promise.allSettled(
      tabs
        .filter((tab) => typeof tab.id === 'number')
        .map((tab) => chrome.tabs.sendMessage(tab.id, { action: MESSAGE_ACTIONS.EXTRACT_DOM_PLAYLISTS })),
    );
    for (const res of tabResults) {
      if (res.status === 'fulfilled' && Array.isArray(res.value?.playlists)) {
        if (res.value.playlists.length > 0) anyFetchSucceeded = true;
        discovered = mergePlaylists(discovered, res.value.playlists, { preferNewTitle: false });
      }
    }
  } catch {
    // Ignore tab query errors (e.g., content script not injected yet)
  }

  const hasCustomPlaylists = discovered.some((p) => p.id !== WATCH_LATER_ID);
  const loggedOut = sawLoggedOut && !sawLoggedIn && !hasCustomPlaylists;

  return { playlists: discovered, loggedOut, ok: anyFetchSucceeded };
}

/**
 * Fetch all video IDs from a single YouTube playlist, following InnerTube pagination.
 */
export async function fetchPlaylistVideoIds(playlistId) {
  const normalizedId = normalizePlaylistId(playlistId);
  if (!normalizedId) {
    return { videoIds: [], loggedOut: false, ok: false };
  }

  const url = `${YOUTUBE_ORIGIN}/playlist?list=${encodeURIComponent(normalizedId)}`;
  try {
    const response = await fetchWithTimeout(url, {
      credentials: 'include',
      headers: { 'Accept-Language': 'en-US,en;q=0.9' },
    });

    if (!response.ok) {
      return { videoIds: [], loggedOut: false, ok: false };
    }

    const html = await response.text();
    const config = extractYtConfig(html);
    const loggedOut = config.loggedIn === false;

    const initialData = extractJsonObject(html, 'ytInitialData');
    const videoIds = new Set();

    if (initialData) {
      for (const id of extractPlaylistVideosFromTree(initialData)) {
        videoIds.add(id);
      }

      const seenTokens = new Set();
      let token = extractPlaylistContinuationToken(initialData);
      let pagesFetched = 1;

      while (token && config.apiKey && pagesFetched < MAX_PLAYLIST_PAGES && !seenTokens.has(token)) {
        seenTokens.add(token);
        pagesFetched++;
        const nextData = await fetchContinuationPage(token, config.apiKey, config.clientVersion);
        if (!nextData) break;

        for (const id of extractPlaylistVideosFromTree(nextData)) {
          videoIds.add(id);
        }
        token = extractPlaylistContinuationToken(nextData);
      }
    } else if (!loggedOut) {
      // Narrow fallback only when ytInitialData itself failed to parse on a logged-in page
      const matches = html.matchAll(/"playlistVideoRenderer"\s*:\s*\{\s*"videoId"\s*:\s*"([a-zA-Z0-9_-]{11})"/g);
      for (const match of matches) {
        addIfVideoId(match[1], videoIds);
      }
    }

    return {
      videoIds: Array.from(videoIds),
      loggedOut,
      ok: true,
    };
  } catch {
    return { videoIds: [], loggedOut: false, ok: false };
  }
}
