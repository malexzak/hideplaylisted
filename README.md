# YouTube Playlist Hider

A lightweight, zero-dependency browser extension for Chrome, Firefox, and Chromium-based browsers that hides or dims YouTube homepage video recommendations if they are already in your Watch Later list or selected custom playlists. It's just a little thing I made for my girlfriend, but it might be useful to someone else as well.

![Playlist Hider Popup](assets/screenshot.png)

## Features

- **Homepage-only filtering**: Hides or dims matching video cards strictly on the YouTube home feed—channel pages, search results, and subscriptions are never altered.
- **Custom playlist support**: Choose Watch Later and any of your saved playlists directly from the popup.
- **Instant & smart sync**: Detects Watch Later and playlist changes immediately while browsing YouTube, and quietly refreshes stale caches when you visit YouTube Home, return to the tab, or open the popup (in case you playlisted a video another device).
- **Hide or Dim mode**: Remove matching cards completely (reflowing the grid cleanly with no blank gaps) or dim them with a crisp overlay pill showing which playlist matched.
- **Live tab stats & clear status**: Displays how many videos are currently hidden/dimmed on the active YouTube Home tab.
- **Zero setup**: Runs entirely client-side using your existing YouTube web session—no API keys, OAuth setup, or build step required.

## Installation

### Chrome & Chromium Browsers (Brave, Edge, Opera)

1. Clone or download this repository.
2. Navigate to `chrome://extensions/` in your browser.
3. Enable **Developer mode** using the toggle in the top-right corner.
4. Click **Load unpacked** and select the `hideplaylisted` directory.

### Firefox

1. Open Firefox (112+) and go to `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on...**.
3. Select `manifest.firefox.json` (or copy `manifest.firefox.json` to `manifest.json`).

Alternatively, Firefox users can simply add it as an extension from the [Mozilla Add-ons](https://addons.mozilla.org/addon/youtube-playlist-video-hider/) store.

## Usage

1. Click the extension icon in your browser toolbar to open the popup.
2. Select the playlists you want to filter (Watch Later is enabled by default).
3. Click **Sync Now** to fetch your playlist items immediately.
4. Browse [YouTube](https://www.youtube.com/)—videos in your selected playlists will be hidden or dimmed automatically as you scroll.

## Project Structure

```text
manifest.json           Chrome / Chromium MV3 manifest
manifest.firefox.json   Firefox MV3 manifest
icons/                  Vector source and rendered PNG icons (16/32/48/128)
src/
  shared/               Constants, playlist utilities, and storage wrappers
  background/           YouTube parser, sync coordinator, and service worker entry
  content/              Homepage card scanner, Watch Later watcher, and scoped CSS
  popup/                popup UI and controller
```

## License

This project is licensed under the MIT license.
