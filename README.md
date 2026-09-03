# YouTube Playlist Hider

A browser extension for Chrome, Firefox, and Chromium-based browsers that hides YouTube homepage video recommendations if they are already in your Watch Later list or selected custom playlists.

![Playlist Hider Popup](assets/screenshot.png)

## Features

- **Automatic homepage filtering**: Hides or dims recommendation cards for videos present in your playlists exclusively on the YouTube home page, leaving channel pages, search results, and other feeds untouched.
- **Custom playlist support**: Choose which of your saved playlists to filter by directly from the extension menu.
- **Real-time & background sync**: Captures "Watch Later" additions instantly while browsing YouTube, with configurable periodic background sync.
- **Flexible display options**: Toggle between hiding matching video cards completely or dimming them with an indicator badge.
- **Zero setup**: Operates client-side using your active YouTube web session—no OAuth credentials or API keys needed.

## Installation

### Chrome & Chromium Browsers (Brave, Edge, Opera)

1. Clone or download this repository.
2. Navigate to `chrome://extensions/` in your browser.
3. Enable **Developer mode** using the toggle in the top-right corner.
4. Click **Load unpacked** and select the `hideplaylisted` directory.

### Firefox

1. Open Firefox and go to `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on...**.
3. Select `manifest.firefox.json` (or copy `manifest.firefox.json` to `manifest.json`).

We are currently awaiting approval by the Mozilla Add-ons team to publish this extension on the Firefox Add-ons website.

## Usage

1. Click the extension icon in your browser toolbar to open the settings popup.
2. Select the playlists you want to filter (Watch Later is enabled by default).
3. Click **Sync Now** to fetch your playlist items immediately.
4. Refresh or browse [YouTube](https://www.youtube.com/)—videos in your active playlists will be hidden or dimmed automatically as you scroll.

## License

This project is licensed under the MIT license.