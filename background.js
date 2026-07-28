/**
 * YouTube Playlist Video Hider - Background Service Worker / Script
 * Handles playlist discovery, video ID extraction, storage updates, and periodic background sync.
 */

const DEFAULT_SETTINGS = {
  enabled: true,
  hideMode: 'hide', // 'hide' or 'dim'
  selectedPlaylistIds: ['WL'], // Default: Watch Later
  autoSyncMinutes: 30,
  availablePlaylists: [
    { id: 'WL', title: 'Watch Later', count: 0 }
  ],
  hiddenVideoIds: [],
  hiddenVideoMap: {}, // videoId -> { playlistId, title }
  lastSyncTime: null,
  syncStatus: { state: 'idle', message: '', count: 0 }
};

// Initialize extension defaults on install
chrome.runtime.onInstalled.addListener(async () => {
  const existing = await chrome.storage.local.get(null);
  const updated = { ...DEFAULT_SETTINGS, ...existing };
  await chrome.storage.local.set(updated);
  
  setupAlarm(updated.autoSyncMinutes);
  // Perform initial sync
  syncPlaylists();
});

// Setup background auto-sync alarm
function setupAlarm(intervalMinutes) {
  chrome.alarms.clear('playlist_sync_alarm', () => {
    if (intervalMinutes > 0) {
      chrome.alarms.create('playlist_sync_alarm', {
        periodInMinutes: Number(intervalMinutes)
      });
    }
  });
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'playlist_sync_alarm') {
    syncPlaylists();
  }
});

// Debounced sync trigger
let syncTimeout = null;
function triggerDebouncedSync(delayMs = 1500) {
  if (syncTimeout) clearTimeout(syncTimeout);
  syncTimeout = setTimeout(() => {
    syncTimeout = null;
    syncPlaylists();
  }, delayMs);
}

// Monitor YouTube network calls for playlist modifications (e.g., adding to Watch Later or custom playlists)
if (chrome.webRequest && chrome.webRequest.onCompleted) {
  chrome.webRequest.onCompleted.addListener(
    (details) => {
      console.log('[YouTube Playlist Hider] Detected playlist modification network call:', details.url);
      triggerDebouncedSync(1500);
    },
    {
      urls: [
        'https://www.youtube.com/youtubei/v1/browse/edit_playlist*',
        'https://www.youtube.com/youtubei/v1/playlist/add_to_playlist*'
      ]
    }
  );
}

// Message listener for popup & content scripts
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action === 'SYNC_NOW') {
    syncPlaylists().then(res => sendResponse(res));
    return true; // Keep channel open for async response
  }

  if (message.action === 'WATCH_LATER_ADDED') {
    handleWatchLaterAdded(message.videoId);
    sendResponse({ success: true });
    return true;
  }
  
  if (message.action === 'FETCH_AVAILABLE_PLAYLISTS') {
    fetchUserPlaylists().then(playlists => sendResponse({ playlists }));
    return true;
  }
  
  if (message.action === 'UPDATE_SETTINGS') {
    chrome.storage.local.set(message.settings).then(() => {
      if (message.settings.autoSyncMinutes !== undefined) {
        setupAlarm(message.settings.autoSyncMinutes);
      }
      sendResponse({ success: true });
    });
    return true;
  }
});

async function handleWatchLaterAdded(videoId) {
  if (videoId && typeof videoId === 'string') {
    try {
      const data = await chrome.storage.local.get(['hiddenVideoIds', 'hiddenVideoMap']);
      const hiddenIds = new Set(data.hiddenVideoIds || []);
      const hiddenMap = data.hiddenVideoMap || {};

      hiddenIds.add(videoId);
      if (!hiddenMap[videoId]) {
        hiddenMap[videoId] = { playlistId: 'WL', playlistTitle: 'Watch Later' };
      }

      await chrome.storage.local.set({
        hiddenVideoIds: Array.from(hiddenIds),
        hiddenVideoMap: hiddenMap
      });
      console.log(`[YouTube Playlist Hider] Immediately added video ${videoId} to Watch Later local filter.`);
    } catch (err) {
      console.error('[YouTube Playlist Hider] Error processing instant Watch Later addition:', err);
    }
  }
  
  // Trigger debounced full sync to ensure server data is fully synchronized
  triggerDebouncedSync(1500);
}

/**
 * Main Sync Function: Fetches all selected playlists and extracts video IDs.
 */
async function syncPlaylists() {
  await updateStatus('syncing', 'Syncing selected playlists...');
  
  try {
    const data = await chrome.storage.local.get(['selectedPlaylistIds', 'availablePlaylists']);
    const selectedIds = data.selectedPlaylistIds || ['WL'];
    
    // Also refresh available playlists list
    const freshPlaylists = await fetchUserPlaylists();
    
    const hiddenMap = {};
    const hiddenIdsSet = new Set();

    for (const playlistId of selectedIds) {
      const playlistName = getPlaylistTitle(playlistId, freshPlaylists);
      await updateStatus('syncing', `Fetching "${playlistName}"...`);
      
      const videoIds = await fetchVideoIdsFromPlaylist(playlistId);
      for (const id of videoIds) {
        hiddenIdsSet.add(id);
        if (!hiddenMap[id]) {
          hiddenMap[id] = { playlistId, playlistTitle: playlistName };
        }
      }
    }

    const hiddenIdsArray = Array.from(hiddenIdsSet);
    const syncTime = new Date().toISOString();

    await chrome.storage.local.set({
      hiddenVideoIds: hiddenIdsArray,
      hiddenVideoMap: hiddenMap,
      availablePlaylists: freshPlaylists,
      lastSyncTime: syncTime,
      syncStatus: {
        state: 'idle',
        message: `Synced ${hiddenIdsArray.length} video(s) across ${selectedIds.length} playlist(s).`,
        count: hiddenIdsArray.length
      }
    });

    console.log(`[YouTube Playlist Hider] Sync complete. Hidden videos count: ${hiddenIdsArray.length}`);
    return { success: true, count: hiddenIdsArray.length, lastSyncTime: syncTime };

  } catch (err) {
    console.error('[YouTube Playlist Hider] Sync failed:', err);
    await updateStatus('error', `Sync failed: ${err.message}`);
    return { success: false, error: err.message };
  }
}

function getPlaylistTitle(id, playlists) {
  if (id === 'WL') return 'Watch Later';
  const found = playlists.find(p => p.id === id);
  return found ? found.title : id;
}

async function updateStatus(state, message) {
  const current = await chrome.storage.local.get(['hiddenVideoIds']);
  const count = (current.hiddenVideoIds || []).length;
  await chrome.storage.local.set({
    syncStatus: { state, message, count }
  });
}

/**
 * Fetch YouTube user playlists from /feed/playlists page
 */
async function fetchUserPlaylists() {
  const playlists = [{ id: 'WL', title: 'Watch Later' }];
  
  try {
    const response = await fetch('https://www.youtube.com/feed/playlists', {
      credentials: 'include',
      headers: { 'Accept-Language': 'en-US,en;q=0.9' }
    });
    
    if (!response.ok) return playlists;
    
    const html = await response.text();
    const ytInitialData = parseYtInitialData(html);
    
    if (!ytInitialData) return playlists;
    
    // Extract playlist items from HTML / JSON structure
    const items = extractPlaylistsFromInitialData(ytInitialData);
    
    // Combine Watch Later + User created playlists (deduplicate)
    const existingIds = new Set(['WL']);
    for (const item of items) {
      if (item.id && !existingIds.has(item.id)) {
        existingIds.add(item.id);
        playlists.push(item);
      }
    }

  } catch (err) {
    console.warn('[YouTube Playlist Hider] Could not fetch playlist list:', err);
  }

  return playlists;
}

/**
 * Fetch all video IDs from a YouTube playlist page (e.g. list=WL or list=PL...)
 */
async function fetchVideoIdsFromPlaylist(playlistId) {
  const videoIds = new Set();
  const url = `https://www.youtube.com/playlist?list=${encodeURIComponent(playlistId)}`;

  try {
    const response = await fetch(url, {
      credentials: 'include',
      headers: { 'Accept-Language': 'en-US,en;q=0.9' }
    });

    if (!response.ok) {
      console.warn(`[YouTube Playlist Hider] Failed to load playlist ${playlistId}: status ${response.status}`);
      return Array.from(videoIds);
    }

    const html = await response.text();
    const ytInitialData = parseYtInitialData(html);

    if (ytInitialData) {
      extractVideoIdsFromData(ytInitialData, videoIds);
      
      // Extract apiKey and continuation token if present to fetch extra pages
      const apiKey = extractApiKey(html);
      let continuationToken = extractContinuationToken(ytInitialData);
      
      let pagesFetched = 1;
      const MAX_PAGES = 10; // Cap at ~1000 videos per playlist to prevent infinite recursion

      while (continuationToken && apiKey && pagesFetched < MAX_PAGES) {
        pagesFetched++;
        const nextData = await fetchContinuation(continuationToken, apiKey);
        if (!nextData) break;

        extractVideoIdsFromData(nextData, videoIds);
        continuationToken = extractContinuationToken(nextData);
      }
    } else {
      // Fallback regex scan for watch?v= parameter in HTML string if ytInitialData parse fails
      const matches = html.matchAll(/\/watch\?v=([a-zA-Z0-9_-]{11})/g);
      for (const match of matches) {
        if (match[1]) videoIds.add(match[1]);
      }
    }

  } catch (err) {
    console.error(`[YouTube Playlist Hider] Error parsing playlist ${playlistId}:`, err);
  }

  return Array.from(videoIds);
}

/**
 * Extract `var ytInitialData = {...};` from HTML response string
 */
function parseYtInitialData(html) {
  try {
    const match = html.match(/var\s+ytInitialData\s*=\s*({[\s\S]*?});\s*<\/script>/) ||
                  html.match(/window\["ytInitialData"\]\s*=\s*({[\s\S]*?});\s*<\/script>/);
    if (match && match[1]) {
      return JSON.parse(match[1]);
    }
  } catch (e) {
    console.warn('[YouTube Playlist Hider] ytInitialData JSON parse error:', e);
  }
  return null;
}

function extractApiKey(html) {
  const match = html.match(/"INNERTUBE_API_KEY"\s*:\s*"([a-zA-Z0-9_-]+)"/);
  return match ? match[1] : null;
}

/**
 * Traverse ytInitialData structure recursively to extract all `videoId` strings
 */
function extractVideoIdsFromData(data, videoIdsSet) {
  if (!data || typeof data !== 'object') return;

  if (Array.isArray(data)) {
    for (const item of data) {
      extractVideoIdsFromData(item, videoIdsSet);
    }
    return;
  }

  if (data.playlistVideoRenderer && data.playlistVideoRenderer.videoId) {
    videoIdsSet.add(data.playlistVideoRenderer.videoId);
  }

  if (data.gridVideoRenderer && data.gridVideoRenderer.videoId) {
    videoIdsSet.add(data.gridVideoRenderer.videoId);
  }

  if (data.videoId && typeof data.videoId === 'string' && data.videoId.length === 11) {
    videoIdsSet.add(data.videoId);
  }

  // Recurse down nested objects
  for (const key in data) {
    if (Object.prototype.hasOwnProperty.call(data, key)) {
      if (typeof data[key] === 'object' && data[key] !== null) {
        extractVideoIdsFromData(data[key], videoIdsSet);
      }
    }
  }
}

/**
 * Extract playlist items from /feed/playlists initial data
 */
function extractPlaylistsFromInitialData(ytInitialData) {
  const playlists = [];
  try {
    const sections = ytInitialData?.contents?.twoColumnBrowseResultsRenderer?.tabs?.[0]?.tabRenderer?.content?.sectionListRenderer?.contents ||
                     ytInitialData?.contents?.singleColumnBrowseResultsRenderer?.tabs?.[0]?.tabRenderer?.content?.sectionListRenderer?.contents || [];

    function searchGrid(obj) {
      if (!obj || typeof obj !== 'object') return;
      if (obj.gridPlaylistRenderer) {
        const p = obj.gridPlaylistRenderer;
        const id = p.playlistId;
        const title = p.title?.runs?.[0]?.text || p.title?.simpleText || 'Untitled Playlist';
        if (id) playlists.push({ id, title });
        return;
      }
      if (obj.playlistRenderer) {
        const p = obj.playlistRenderer;
        const id = p.playlistId;
        const title = p.title?.simpleText || p.title?.runs?.[0]?.text || 'Untitled Playlist';
        if (id) playlists.push({ id, title });
        return;
      }
      for (const k in obj) {
        if (typeof obj[k] === 'object' && obj[k] !== null) searchGrid(obj[k]);
      }
    }

    searchGrid(sections);
  } catch (e) {
    console.warn('[YouTube Playlist Hider] Error extracting playlists:', e);
  }
  return playlists;
}

/**
 * Extract continuation token from JSON tree
 */
function extractContinuationToken(data) {
  let token = null;
  function findToken(obj) {
    if (!obj || typeof obj !== 'object' || token) return;
    if (obj.continuationEndpoint && obj.continuationEndpoint.continuationCommand) {
      token = obj.continuationEndpoint.continuationCommand.token;
      return;
    }
    if (obj.continuationItemRenderer && obj.continuationItemRenderer.continuationEndpoint) {
      token = obj.continuationItemRenderer.continuationEndpoint.continuationCommand?.token;
      return;
    }
    for (const k in obj) {
      if (typeof obj[k] === 'object' && obj[k] !== null) findToken(obj[k]);
    }
  }
  findToken(data);
  return token;
}

/**
 * Fetch continuation items via YouTube InnerTube API
 */
async function fetchContinuation(token, apiKey) {
  try {
    const url = `https://www.youtube.com/youtubei/v1/browse?key=${apiKey}`;
    const response = await fetch(url, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        context: {
          client: {
            clientName: 'WEB',
            clientVersion: '2.20230920.00.00'
          }
        },
        continuation: token
      })
    });
    if (response.ok) {
      return await response.json();
    }
  } catch (e) {
    console.warn('[YouTube Playlist Hider] Continuation fetch failed:', e);
  }
  return null;
}
