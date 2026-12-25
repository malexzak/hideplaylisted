/**
 * YouTube Playlist Video Hider - Background Entry Point (MV3 ESM).
 */

import {
  MESSAGE_ACTIONS,
  YOUTUBE_ORIGIN,
} from '../shared/constants.js';
import { initializeStorage } from '../shared/storage.js';
import {
  ensureFreshSync,
  handleAccountChange,
  handleWatchLaterChange,
  refreshAvailablePlaylists,
  syncPlaylists,
  triggerDebouncedSync,
  updateSettings,
} from './sync.js';

chrome.runtime.onInstalled.addListener(async () => {
  await initializeStorage();
  syncPlaylists();
});

// Detect playlist additions/removals/creates/deletes triggered inside YouTube's web app
if (chrome.webRequest?.onCompleted) {
  chrome.webRequest.onCompleted.addListener(
    (details) => {
      if (typeof details.statusCode === 'number' && (details.statusCode < 200 || details.statusCode >= 300)) {
        return;
      }
      triggerDebouncedSync(1800);
    },
    {
      urls: [
        `${YOUTUBE_ORIGIN}/youtubei/v1/browse/edit_playlist*`,
        `${YOUTUBE_ORIGIN}/youtubei/v1/playlist/add_to_playlist*`,
        `${YOUTUBE_ORIGIN}/youtubei/v1/playlist/create*`,
        `${YOUTUBE_ORIGIN}/youtubei/v1/playlist/delete*`,
      ],
    },
  );
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message.action !== 'string') {
    return false;
  }

  const handle = async () => {
    switch (message.action) {
      case MESSAGE_ACTIONS.SYNC_NOW:
        return syncPlaylists();

      case MESSAGE_ACTIONS.ENSURE_FRESH:
        return ensureFreshSync();

      case MESSAGE_ACTIONS.ACCOUNT_CHECK:
        return handleAccountChange(message.accountKey);

      case MESSAGE_ACTIONS.WATCH_LATER_ADDED:
        return handleWatchLaterChange({
          videoId: message.videoId,
          removed: Boolean(message.removed),
        });

      case MESSAGE_ACTIONS.FETCH_AVAILABLE_PLAYLISTS:
        return refreshAvailablePlaylists();

      case MESSAGE_ACTIONS.UPDATE_SETTINGS:
        return updateSettings(message.settings);

      default:
        return null;
    }
  };

  handle()
    .then((result) => sendResponse(result))
    .catch((err) => sendResponse({ success: false, error: err?.message || 'Unknown error' }));

  return true;
});
