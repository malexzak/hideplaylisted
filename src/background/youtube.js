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
const MAX_PLAYLIST_PAGES = 50;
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
    return {
      apiKey: null,
      clientVersion: FALLBACK_CLIENT_VERSION,
      loggedIn: null,
      sessionIndex: null,
      delegatedSessionId: null,
      visitorData: null,
      datasyncId: null,
    };
  }

  const apiKeyMatch = html.match(/"INNERTUBE_API_KEY"\s*:\s*"([a-zA-Z0-9_-]+)"/);
  const clientVersionMatch = html.match(/"INNERTUBE_CLIENT_VERSION"\s*:\s*"([^"]+)"/);
  const loggedInMatch = html.match(/"LOGGED_IN"\s*:\s*(true|false)/);
  const sessionIndexMatch = html.match(/"SESSION_INDEX"\s*:\s*"?(\d+)"?/);
  const delegatedSessionIdMatch = html.match(/"DELEGATED_SESSION_ID"\s*:\s*"([^"]+)"/);
  const visitorDataMatch = html.match(/"VISITOR_DATA"\s*:\s*"([^"]+)"/);
  const datasyncIdMatch = html.match(/"DATASYNC_ID"\s*:\s*"([^"]+)"/);

  return {
    apiKey: apiKeyMatch ? apiKeyMatch[1] : null,
    clientVersion: clientVersionMatch ? clientVersionMatch[1] : FALLBACK_CLIENT_VERSION,
    loggedIn: loggedInMatch ? loggedInMatch[1] === 'true' : null,
    sessionIndex: sessionIndexMatch ? sessionIndexMatch[1] : null,
    delegatedSessionId: delegatedSessionIdMatch ? delegatedSessionIdMatch[1] : null,
    visitorData: visitorDataMatch ? visitorDataMatch[1] : null,
    datasyncId: datasyncIdMatch ? datasyncIdMatch[1] : null,
  };
}

export function buildAccountKey(config) {
  if (!config) return null;
  if (config.loggedIn === false) return 'signed_out';
  if (config.datasyncId) return `ds:${config.datasyncId}`;
  if (config.sessionIndex != null || config.delegatedSessionId) {
    return `idx:${config.sessionIndex ?? ''}|del:${config.delegatedSessionId ?? ''}`;
  }
  return null;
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

  // Modern lockupViewModel thumbnail badges (e.g. "42 videos" or localized "16 videí")
  const overlays = node.contentImage?.collectionThumbnailViewModel?.primaryThumbnail
    ?.thumbnailViewModel?.overlays;
  if (Array.isArray(overlays)) {
    for (const overlay of overlays) {
      const badgeLists = [
        overlay?.thumbnailOverlayBadgeViewModel?.thumbnailBadges,
        overlay?.thumbnailBottomOverlayViewModel?.badges,
      ];
      for (const badges of badgeLists) {
        if (!Array.isArray(badges)) continue;
        for (const badge of badges) {
          const text = badge?.thumbnailBadgeViewModel?.text;
          if (typeof text === 'string' && /\d/.test(text) && !text.includes(':')) {
            const parsed = parseVideoCount(text);
            if (parsed !== null) return parsed;
          }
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
      const isNonPlaylist = lvm.contentType === 'LOCKUP_CONTENT_TYPE_VIDEO'
        || lvm.contentType === 'LOCKUP_CONTENT_TYPE_SHORTS'
        || lvm.contentType === 'LOCKUP_CONTENT_TYPE_CLIP'
        || lvm.contentType === 'LOCKUP_CONTENT_TYPE_CHANNEL';
      if (!isNonPlaylist) {
        const nav = lvm.rendererContext?.commandContext?.onTap?.innertubeCommand
          || lvm.onTap?.innertubeCommand;
        const candidates = [
          lvm.contentId,
          nav?.browseEndpoint?.browseId,
          nav?.watchEndpoint?.playlistId,
        ];
        let rawId = candidates.find((candidate) => isValidPlaylistId(candidate));
        if (!rawId) {
          const rows = lvm.metadata?.lockupMetadataViewModel?.metadata?.contentMetadataViewModel?.metadataRows;
          if (Array.isArray(rows)) {
            for (const row of rows) {
              const parts = row?.metadataParts;
              if (!Array.isArray(parts)) continue;
              for (const part of parts) {
                const commandRuns = [
                  ...(Array.isArray(part?.text?.commandRuns) ? part.text.commandRuns : []),
                  ...(Array.isArray(part?.commandRuns) ? part.commandRuns : []),
                ];
                for (const run of commandRuns) {
                  const browseId = run?.onTap?.innertubeCommand?.browseEndpoint?.browseId;
                  if (isValidPlaylistId(browseId)) {
                    rawId = browseId;
                    break;
                  }
                }
                if (rawId) break;
              }
              if (rawId) break;
            }
          }
        }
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

const PLAYLIST_LOCKUP_CONTENT_TYPES = new Set([
  'LOCKUP_CONTENT_TYPE_VIDEO',
  'LOCKUP_CONTENT_TYPE_SHORTS',
  'LOCKUP_CONTENT_TYPE_CLIP',
]);

function getLockupWatchEndpoints(lvm) {
  const commands = [
    lvm?.rendererContext?.commandContext?.onTap?.innertubeCommand,
    lvm?.onTap?.innertubeCommand,
  ].filter(Boolean);
  const endpoints = [];
  for (const cmd of commands) {
    if (cmd.watchEndpoint) endpoints.push(cmd.watchEndpoint);
    if (cmd.reelWatchEndpoint) endpoints.push(cmd.reelWatchEndpoint);
  }
  return endpoints;
}

function getLockupVideoId(lvm) {
  if (!lvm || typeof lvm !== 'object') return null;
  if (lvm.contentType && !PLAYLIST_LOCKUP_CONTENT_TYPES.has(lvm.contentType)) {
    return null;
  }
  const endpoints = getLockupWatchEndpoints(lvm);
  const watchId = endpoints.find((ep) => typeof ep.videoId === 'string')?.videoId || null;

  if (PLAYLIST_LOCKUP_CONTENT_TYPES.has(lvm.contentType) || watchId) {
    if (typeof lvm.contentId === 'string' && VIDEO_ID_PATTERN.test(lvm.contentId)) {
      return lvm.contentId;
    }
    if (typeof watchId === 'string' && VIDEO_ID_PATTERN.test(watchId)) {
      return watchId;
    }
  }
  return null;
}

function isPlaylistVideoItem(item) {
  if (!item || typeof item !== 'object') return false;
  if (
    item.playlistVideoListRenderer
    || item.playlistVideoRenderer
    || item.gridVideoRenderer
    || item.shortsLockupViewModel
  ) {
    return true;
  }
  if (item.lockupViewModel && getLockupVideoId(item.lockupViewModel)) {
    return true;
  }
  if (item.richItemRenderer?.content && isPlaylistVideoItem(item.richItemRenderer.content)) {
    return true;
  }
  if (Array.isArray(item.richGridRenderer?.contents) && item.richGridRenderer.contents.some(isPlaylistVideoItem)) {
    return true;
  }
  if (Array.isArray(item.gridRenderer?.items) && item.gridRenderer.items.some(isPlaylistVideoItem)) {
    return true;
  }
  return false;
}

function itemMatchesPlaylist(item, normalizedExpected) {
  if (!item || typeof item !== 'object' || !normalizedExpected) return false;
  if (
    item.playlistVideoListRenderer
    && normalizePlaylistId(item.playlistVideoListRenderer.playlistId) === normalizedExpected
  ) {
    return true;
  }
  if (item.playlistVideoRenderer) {
    return true;
  }
  if (item.lockupViewModel) {
    const endpoints = getLockupWatchEndpoints(item.lockupViewModel);
    if (endpoints.some((ep) => normalizePlaylistId(ep?.playlistId) === normalizedExpected)) {
      return true;
    }
  }
  if (item.richItemRenderer?.content && itemMatchesPlaylist(item.richItemRenderer.content, normalizedExpected)) {
    return true;
  }
  if (
    Array.isArray(item.richGridRenderer?.contents)
    && item.richGridRenderer.contents.some((child) => itemMatchesPlaylist(child, normalizedExpected))
  ) {
    return true;
  }
  if (
    Array.isArray(item.gridRenderer?.items)
    && item.gridRenderer.items.some((child) => itemMatchesPlaylist(child, normalizedExpected))
  ) {
    return true;
  }
  return false;
}

function sectionMatchesPlaylist(section, normalizedExpected) {
  if (!Array.isArray(section?.contents) || !normalizedExpected) return false;
  return section.contents.some((item) => itemMatchesPlaylist(item, normalizedExpected));
}

function getPlaylistItemSections(tree, expectedPlaylistId) {
  const twoCol = tree?.contents?.twoColumnBrowseResultsRenderer;
  let sections = [];

  if (twoCol) {
    const tabs = Array.isArray(twoCol.tabs) ? twoCol.tabs : [];
    for (const tab of tabs) {
      const sectionList = tab?.tabRenderer?.content?.sectionListRenderer?.contents;
      if (!Array.isArray(sectionList)) continue;
      for (const entry of sectionList) {
        if (entry?.itemSectionRenderer && typeof entry.itemSectionRenderer === 'object') {
          sections.push(entry.itemSectionRenderer);
        }
      }
    }
  } else {
    sections = collectContainers(tree, 'itemSectionRenderer');
  }

  const videoSections = sections.filter(
    (section) => Array.isArray(section?.contents) && section.contents.some(isPlaylistVideoItem),
  );

  const normalizedExpected = normalizePlaylistId(expectedPlaylistId);
  if (normalizedExpected) {
    const targetMatches = sections.filter(
      (section) => normalizePlaylistId(section?.targetId) === normalizedExpected,
    );
    if (targetMatches.length > 0) {
      const targetVideoMatches = targetMatches.filter(
        (section) => Array.isArray(section?.contents) && section.contents.some(isPlaylistVideoItem),
      );
      if (targetVideoMatches.length > 0) {
        return targetVideoMatches;
      }
      const playlistMatchingSections = videoSections.filter(
        (section) => sectionMatchesPlaylist(section, normalizedExpected),
      );
      if (playlistMatchingSections.length > 0) {
        return playlistMatchingSections;
      }
      if (videoSections.length > 0) {
        return videoSections;
      }
      return targetMatches;
    }

    const playlistMatchingSections = videoSections.filter(
      (section) => sectionMatchesPlaylist(section, normalizedExpected),
    );
    if (playlistMatchingSections.length > 0) {
      return playlistMatchingSections;
    }
  }

  return videoSections;
}

function extractVideoIdsFromItems(items, set) {
  if (!Array.isArray(items)) return;
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (item.playlistVideoRenderer) {
      addIfVideoId(item.playlistVideoRenderer.videoId, set);
    }
    if (item.lockupViewModel) {
      addIfVideoId(getLockupVideoId(item.lockupViewModel), set);
    }
    if (item.shortsLockupViewModel) {
      const svm = item.shortsLockupViewModel;
      const reelId = svm.onTap?.innertubeCommand?.reelWatchEndpoint?.videoId
        || svm.rendererContext?.commandContext?.onTap?.innertubeCommand?.reelWatchEndpoint?.videoId;
      addIfVideoId(reelId, set);
    }
    if (item.gridVideoRenderer) {
      addIfVideoId(item.gridVideoRenderer.videoId, set);
    }
    if (item.richItemRenderer?.content) {
      extractVideoIdsFromItems([item.richItemRenderer.content], set);
    }
    if (item.playlistVideoListRenderer?.contents) {
      extractVideoIdsFromItems(item.playlistVideoListRenderer.contents, set);
    }
    if (item.richGridRenderer?.contents) {
      extractVideoIdsFromItems(item.richGridRenderer.contents, set);
    }
    if (item.gridRenderer?.items) {
      extractVideoIdsFromItems(item.gridRenderer.items, set);
    }
  }
}

/**
 * Extract video IDs belonging strictly to the playlist itself (avoiding sidebar noise).
 */
export function extractPlaylistVideosFromTree(tree, expectedPlaylistId = null) {
  const videoIds = new Set();
  if (!tree || typeof tree !== 'object') return [];

  const normalizedExpected = normalizePlaylistId(expectedPlaylistId);

  // 1. Primary legacy playlist page container
  const allListRenderers = collectContainers(tree, 'playlistVideoListRenderer');
  let listRenderers = allListRenderers;
  if (normalizedExpected && allListRenderers.length > 1) {
    const matchingLists = allListRenderers.filter(
      (renderer) => normalizePlaylistId(renderer?.playlistId) === normalizedExpected,
    );
    if (matchingLists.length > 0) {
      listRenderers = matchingLists;
    }
  }
  for (const renderer of listRenderers) {
    extractVideoIdsFromItems(renderer?.contents, videoIds);
  }

  // 2. InnerTube continuation actions
  const continuationActions = [
    ...collectContainers(tree, 'appendContinuationItemsAction'),
    ...collectContainers(tree, 'reloadContinuationItemsCommand'),
  ];
  for (const action of continuationActions) {
    extractVideoIdsFromItems(action?.continuationItems, videoIds);
  }

  // 3. Modern ViewModel playlist page sections (only when structured list/continuation absent)
  if (listRenderers.length === 0 && continuationActions.length === 0) {
    const itemSections = getPlaylistItemSections(tree, expectedPlaylistId);
    for (const section of itemSections) {
      extractVideoIdsFromItems(section?.contents, videoIds);
    }
  }

  // 4. Fallbacks only when structured containers were absent and yielded nothing
  if (listRenderers.length === 0 && continuationActions.length === 0 && videoIds.size === 0) {
    const pvRenderers = collectContainers(tree, 'playlistVideoRenderer');
    for (const pv of pvRenderers) {
      addIfVideoId(pv?.videoId, videoIds);
    }

    if (normalizedExpected) {
      const scope = tree.contents || tree;
      const lockups = collectContainers(scope, 'lockupViewModel');
      for (const lvm of lockups) {
        const endpoints = getLockupWatchEndpoints(lvm);
        const matchesPlaylist = endpoints.some(
          (ep) => normalizePlaylistId(ep?.playlistId) === normalizedExpected,
        );
        if (matchesPlaylist) {
          addIfVideoId(getLockupVideoId(lvm), videoIds);
        }
      }

      const watchEndpoints = collectContainers(scope, 'watchEndpoint');
      for (const ep of watchEndpoints) {
        if (normalizePlaylistId(ep?.playlistId) === normalizedExpected) {
          addIfVideoId(ep?.videoId, videoIds);
        }
      }
    }

    if (videoIds.size === 0) {
      const gvRenderers = collectContainers(tree, 'gridVideoRenderer');
      for (const gv of gvRenderers) {
        addIfVideoId(gv?.videoId, videoIds);
      }
    }
  }

  return Array.from(videoIds);
}

function extractTokenFromContinuationObject(obj) {
  if (!obj || typeof obj !== 'object') return null;
  if (Array.isArray(obj)) {
    for (const item of obj) {
      const token = extractTokenFromContinuationObject(item);
      if (token) return token;
    }
    return null;
  }

  const direct = obj.continuationEndpoint?.continuationCommand?.token
    || obj.continuationCommand?.innertubeCommand?.continuationCommand?.token
    || obj.continuationCommand?.continuationCommand?.token
    || obj.innertubeCommand?.continuationCommand?.token
    || obj.continuationCommand?.token;
  if (typeof direct === 'string' && direct.length > 0) {
    return direct;
  }

  for (const key of Object.keys(obj)) {
    const child = obj[key];
    if (child && typeof child === 'object') {
      const token = extractTokenFromContinuationObject(child);
      if (token) return token;
    }
  }
  return null;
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

  const direct = node.continuationEndpoint?.continuationCommand?.token;
  if (typeof direct === 'string' && direct.length > 0) {
    return direct;
  }

  if (node.continuationItemRenderer && typeof node.continuationItemRenderer === 'object') {
    const token = node.continuationItemRenderer.continuationEndpoint?.continuationCommand?.token
      || extractTokenFromContinuationObject(node.continuationItemRenderer);
    if (typeof token === 'string' && token.length > 0) {
      return token;
    }
  }

  if (node.continuationItemViewModel && typeof node.continuationItemViewModel === 'object') {
    const vm = node.continuationItemViewModel;
    const token = vm.continuationCommand?.innertubeCommand?.continuationCommand?.token
      || vm.continuationCommand?.continuationCommand?.token
      || vm.continuationEndpoint?.continuationCommand?.token
      || extractTokenFromContinuationObject(vm);
    if (typeof token === 'string' && token.length > 0) {
      return token;
    }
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
export function extractPlaylistContinuationToken(tree, expectedPlaylistId = null) {
  if (!tree || typeof tree !== 'object') return null;

  const normalizedExpected = normalizePlaylistId(expectedPlaylistId);
  const allListRenderers = collectContainers(tree, 'playlistVideoListRenderer');
  let listRenderers = allListRenderers;
  if (normalizedExpected && allListRenderers.length > 1) {
    const matchingLists = allListRenderers.filter(
      (renderer) => normalizePlaylistId(renderer?.playlistId) === normalizedExpected,
    );
    if (matchingLists.length > 0) {
      listRenderers = matchingLists;
    }
  }
  if (listRenderers.length > 0) {
    for (const renderer of listRenderers) {
      const token = findContinuationTokenInNode(renderer?.contents);
      if (token) return token;
    }
    return null;
  }

  const continuationActions = [
    ...collectContainers(tree, 'appendContinuationItemsAction'),
    ...collectContainers(tree, 'reloadContinuationItemsCommand'),
  ];
  if (continuationActions.length > 0) {
    for (const action of continuationActions) {
      const token = findContinuationTokenInNode(action?.continuationItems);
      if (token) return token;
    }
    return null;
  }

  const itemSections = getPlaylistItemSections(tree, expectedPlaylistId);
  for (const section of itemSections) {
    const token = findContinuationTokenInNode(section?.contents);
    if (token) return token;
  }

  if (
    itemSections.length > 0
    || tree.contents?.twoColumnBrowseResultsRenderer
  ) {
    return null;
  }

  return findContinuationTokenInNode(tree);
}

async function fetchContinuationPage(token, config) {
  try {
    const apiKey = config?.apiKey;
    if (!apiKey) return null;
    const clientVersion = config?.clientVersion || FALLBACK_CLIENT_VERSION;
    const url = `${YOUTUBE_ORIGIN}/youtubei/v1/browse?key=${encodeURIComponent(apiKey)}`;
    const headers = {
      'Content-Type': 'application/json',
      'X-YouTube-Client-Name': '1',
      'X-YouTube-Client-Version': clientVersion,
    };
    if (config?.sessionIndex != null) {
      headers['X-Goog-AuthUser'] = String(config.sessionIndex);
    }
    if (config?.delegatedSessionId) {
      headers['X-Goog-PageId'] = String(config.delegatedSessionId);
    }
    if (config?.visitorData) {
      headers['X-Goog-Visitor-Id'] = String(config.visitorData);
    }

    const response = await fetchWithTimeout(url, {
      method: 'POST',
      credentials: 'include',
      headers,
      body: JSON.stringify({
        context: {
          client: {
            clientName: 'WEB',
            clientVersion,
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

async function getPreferredYouTubeTabIds(preferredTabId = null) {
  try {
    const tabs = await chrome.tabs.query({ url: `${YOUTUBE_ORIGIN}/*` });
    const sorted = tabs
      .filter((tab) => typeof tab.id === 'number' && !tab.discarded)
      .sort((a, b) => {
        if (Boolean(a.active) !== Boolean(b.active)) {
          return a.active ? -1 : 1;
        }
        return (b.lastAccessed || 0) - (a.lastAccessed || 0);
      })
      .map((tab) => tab.id);

    if (typeof preferredTabId === 'number' && sorted.includes(preferredTabId)) {
      return [preferredTabId, ...sorted.filter((id) => id !== preferredTabId)];
    }
    return sorted;
  } catch {
    return [];
  }
}

async function requestTabInnertube(tabId, endpoint, body) {
  try {
    const res = await chrome.tabs.sendMessage(tabId, {
      action: MESSAGE_ACTIONS.INNERTUBE_REQUEST,
      endpoint,
      body,
    });
    if (res && typeof res === 'object') {
      return res;
    }
    return { ok: false };
  } catch {
    return { ok: false };
  }
}

/**
 * Discover user playlists from the active YouTube tab's InnerTube session first,
 * falling back to background page fetches only when no YouTube tab responds.
 */
export async function fetchUserPlaylists() {
  let discovered = [{ id: WATCH_LATER_ID, title: WATCH_LATER_TITLE, count: null }];
  let sawLoggedIn = false;
  let sawLoggedOut = false;
  let anyFetchSucceeded = false;
  let usedTabId = null;
  let accountKey = null;

  const tabIds = await getPreferredYouTubeTabIds();
  for (const tabId of tabIds) {
    const results = await Promise.all([
      requestTabInnertube(tabId, '/youtubei/v1/browse', { browseId: 'FEplaylist_aggregation' }),
      requestTabInnertube(tabId, '/youtubei/v1/browse', { browseId: 'FElibrary' }),
      requestTabInnertube(tabId, '/youtubei/v1/guide', {}),
    ]);

    const succeeded = results.filter((res) => res?.ok && res.data);
    if (succeeded.length === 0) continue;

    usedTabId = tabId;
    anyFetchSucceeded = true;

    for (const res of succeeded) {
      if (!accountKey && res.accountKey) accountKey = res.accountKey;
      if (res.loggedIn === true) sawLoggedIn = true;
      if (res.loggedIn === false) sawLoggedOut = true;
      discovered = mergePlaylists(discovered, extractPlaylistsFromTree(res.data));
    }

    // Supplement with playlists currently visible in the same tab's DOM only when not signed out
    if (!(sawLoggedOut && !sawLoggedIn)) {
      try {
        const domRes = await chrome.tabs.sendMessage(usedTabId, {
          action: MESSAGE_ACTIONS.EXTRACT_DOM_PLAYLISTS,
        });
        if (Array.isArray(domRes?.playlists)) {
          discovered = mergePlaylists(discovered, domRes.playlists, { preferNewTitle: false });
        }
      } catch {
        // Ignore DOM extraction errors on that tab
      }
    }
    break;
  }

  if (usedTabId === null) {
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
      if (!accountKey) accountKey = buildAccountKey(config);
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

    // Supplement with any playlists currently visible in open YouTube tabs when not signed out
    if (!(sawLoggedOut && !sawLoggedIn)) {
      try {
        const tabs = await chrome.tabs.query({ url: `${YOUTUBE_ORIGIN}/*` });
        const tabResults = await Promise.allSettled(
          tabs
            .filter((tab) => typeof tab.id === 'number' && !tab.discarded)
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
    }
  }

  const hasCustomPlaylists = discovered.some((p) => p.id !== WATCH_LATER_ID);
  const loggedOut = sawLoggedOut && !sawLoggedIn && !hasCustomPlaylists;

  return { playlists: discovered, loggedOut, ok: anyFetchSucceeded, accountKey, tabId: usedTabId };
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const CONTINUATION_RETRY_DELAY_MS = 400;

/**
 * Fetch all video IDs from a single YouTube playlist, preferring the active
 * YouTube tab's InnerTube session and falling back to background HTML fetches.
 */
export async function fetchPlaylistVideoIds(
  playlistId,
  { preferredTabId = null, expectedAccountKey = null } = {},
) {
  const normalizedId = normalizePlaylistId(playlistId);
  if (!normalizedId) {
    return { videoIds: [], loggedOut: false, ok: false, accountKey: null };
  }

  const tabIds = await getPreferredYouTubeTabIds(preferredTabId);
  for (const tabId of tabIds) {
    const initialRes = await requestTabInnertube(tabId, '/youtubei/v1/browse', {
      browseId: `VL${normalizedId}`,
    });
    if (!initialRes?.ok || !initialRes.data) continue;
    if (expectedAccountKey && initialRes.accountKey && initialRes.accountKey !== expectedAccountKey) {
      continue;
    }

    const videoIds = new Set();
    for (const id of extractPlaylistVideosFromTree(initialRes.data, normalizedId)) {
      videoIds.add(id);
    }

    const seenTokens = new Set();
    let token = extractPlaylistContinuationToken(initialRes.data, normalizedId);
    let pagesFetched = 1;
    let continuationFailed = false;

    while (token && pagesFetched < MAX_PLAYLIST_PAGES && !seenTokens.has(token)) {
      seenTokens.add(token);
      pagesFetched++;
      let nextRes = await requestTabInnertube(tabId, '/youtubei/v1/browse', {
        continuation: token,
      });
      if (!nextRes?.ok || !nextRes.data) {
        await delay(CONTINUATION_RETRY_DELAY_MS);
        nextRes = await requestTabInnertube(tabId, '/youtubei/v1/browse', {
          continuation: token,
        });
      }
      if (!nextRes?.ok || !nextRes.data) {
        continuationFailed = true;
        break;
      }
      if (expectedAccountKey && nextRes.accountKey && nextRes.accountKey !== expectedAccountKey) {
        continuationFailed = true;
        break;
      }

      for (const id of extractPlaylistVideosFromTree(nextRes.data, normalizedId)) {
        videoIds.add(id);
      }
      token = extractPlaylistContinuationToken(nextRes.data, normalizedId);
    }

    if (continuationFailed) {
      return {
        videoIds: [],
        loggedOut: false,
        ok: false,
        accountKey: null,
      };
    }

    return {
      videoIds: Array.from(videoIds),
      loggedOut: initialRes.loggedIn === false,
      ok: true,
      accountKey: initialRes.accountKey || null,
    };
  }

  const url = `${YOUTUBE_ORIGIN}/playlist?list=${encodeURIComponent(normalizedId)}`;
  try {
    const response = await fetchWithTimeout(url, {
      credentials: 'include',
      headers: { 'Accept-Language': 'en-US,en;q=0.9' },
    });

    if (!response.ok) {
      return { videoIds: [], loggedOut: false, ok: false, accountKey: null };
    }

    const html = await response.text();
    const config = extractYtConfig(html);
    const loggedOut = config.loggedIn === false;
    const bgAccountKey = buildAccountKey(config);

    if (expectedAccountKey && bgAccountKey && bgAccountKey !== expectedAccountKey) {
      return { videoIds: [], loggedOut, ok: false, accountKey: bgAccountKey };
    }

    const initialData = extractJsonObject(html, 'ytInitialData');
    const videoIds = new Set();

    if (initialData) {
      for (const id of extractPlaylistVideosFromTree(initialData, normalizedId)) {
        videoIds.add(id);
      }

      const seenTokens = new Set();
      let token = extractPlaylistContinuationToken(initialData, normalizedId);
      let pagesFetched = 1;

      while (token && config.apiKey && pagesFetched < MAX_PLAYLIST_PAGES && !seenTokens.has(token)) {
        seenTokens.add(token);
        pagesFetched++;
        let nextData = await fetchContinuationPage(token, config);
        if (!nextData) {
          await delay(CONTINUATION_RETRY_DELAY_MS);
          nextData = await fetchContinuationPage(token, config);
        }
        if (!nextData) {
          return {
            videoIds: [],
            loggedOut,
            ok: false,
            accountKey: bgAccountKey,
          };
        }

        for (const id of extractPlaylistVideosFromTree(nextData, normalizedId)) {
          videoIds.add(id);
        }
        token = extractPlaylistContinuationToken(nextData, normalizedId);
      }
    } else if (!loggedOut) {
      // Narrow fallback only when ytInitialData itself failed to parse on a logged-in page
      const pvMatches = html.matchAll(/"playlistVideoRenderer"\s*:\s*\{\s*"videoId"\s*:\s*"([a-zA-Z0-9_-]{11})"/g);
      for (const match of pvMatches) {
        addIfVideoId(match[1], videoIds);
      }
      const watchEndpointPattern = new RegExp(
        `"watchEndpoint"\\s*:\\s*\\{\\s*"videoId"\\s*:\\s*"([a-zA-Z0-9_-]{11})"\\s*,\\s*"playlistId"\\s*:\\s*"${escapeRegExp(normalizedId)}"`,
        'g',
      );
      for (const match of html.matchAll(watchEndpointPattern)) {
        addIfVideoId(match[1], videoIds);
      }
    }

    return {
      videoIds: Array.from(videoIds),
      loggedOut,
      ok: true,
      accountKey: bgAccountKey,
    };
  } catch {
    return { videoIds: [], loggedOut: false, ok: false, accountKey: null };
  }
}
