# YouTube Playlist Hider

A browser extension for Chrome, Firefox, and Chromium-based browsers that hides YouTube homepage video recommendations if they are already in your Watch Later list or selected custom playlists.

## Features

- **Automatic homepage filtering**: Hides or dims recommendation cards for videos present in your playlists.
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

## Usage

1. Click the extension icon in your browser toolbar to open the settings popup.
2. Select the playlists you want to filter (Watch Later is enabled by default).
3. Click **Sync Now** to fetch your playlist items immediately.
4. Refresh or browse [YouTube](https://www.youtube.com/)—videos in your active playlists will be hidden or dimmed automatically as you scroll.

## Project Structure

```
.
├── manifest.json            # Manifest V3 configuration for Chromium
├── manifest.firefox.json    # Manifest V3 variant for Firefox
├── background.js            # Background worker (playlist fetcher & sync manager)
├── content.js               # Content script (DOM observer & video filter)
├── content.css              # Styles for hidden and dimmed video cards
├── popup/
│   ├── popup.html           # Settings popup UI
│   ├── popup.js             # UI controls & state handler
│   └── popup.css            # Popup styling
├── icons/                   # Extension icons
└── .gitignore               # Git ignore rules
```

## License

MIT
