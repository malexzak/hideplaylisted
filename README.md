# YouTube Playlist Video Hider Extension

A lightweight, privacy-first browser extension for **Firefox** and **Chromium-based browsers** (Chrome, Edge, Brave, Opera) that automatically hides YouTube homepage recommendation cards if they exist in your **Watch Later** playlist or any user-selected playlists.

![Icon](icons/icon48.png)

## Features

- 🛑 **Automatic Homepage Filtering**: Hides video recommendations on `https://www.youtube.com/` if they are in your Watch Later playlist.
- 📋 **Custom Playlist Support**: Select any of your saved or custom YouTube playlists to filter homepage recommendations.
- ⚡ **Real-Time Dynamic DOM Observer**: Uses `MutationObserver` to filter newly loaded items instantly as you scroll through YouTube infinite feed.
- 🔒 **Privacy-First (No API Keys Needed)**: Operates 100% locally by reading your playlists using your existing YouTube web session cookies. No OAuth, API keys, or external servers involved.
- 🎨 **Flexible Hiding Modes**: Choose between **Hide Completely** (removes video cards from layout) or **Dim & Blur** (adds a sleek "In Watch Later" badge).
- 🔄 **Auto-Sync & Manual Sync**: Configurable periodic background sync (15m, 30m, 1h) or instant manual sync.

---

## Installation Guide

### Chromium Browsers (Google Chrome, Brave, Microsoft Edge, Opera)

1. Clone or download this repository folder to your computer.
2. Open your browser and navigate to `chrome://extensions/` (or `edge://extensions/` / `brave://extensions/`).
3. Toggle **Developer mode** in the top right corner.
4. Click **Load unpacked**.
5. Select the project directory (`hideplaylisted`).
6. Pin the extension icon to your toolbar for quick access!

---

### Firefox

1. Open Firefox and navigate to `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on...**.
3. Select `manifest.firefox.json` (or rename `manifest.firefox.json` to `manifest.json` inside the project folder).
4. The extension is now loaded and active!

---

## How to Use

1. Click the **Playlist Hider** icon in your browser extension toolbar.
2. Ensure **Watch Later** is checked under **Active Playlists** (or click the refresh icon to detect your custom playlists).
3. Click **Sync Now** to fetch your playlist video IDs immediately.
4. Visit or refresh [YouTube](https://www.youtube.com/) — videos from your Watch Later playlist will automatically disappear from your homepage!

---

## Project Structure

```
hideplaylisted/
├── manifest.json            # Manifest V3 for Chrome/Brave/Edge
├── manifest.firefox.json    # Manifest V3 variant for Firefox
├── background.js            # Background service worker (playlist fetcher & sync manager)
├── content.js               # Content script (YouTube DOM observer & video filter)
├── content.css              # Styling rules for hidden and dimmed cards
├── popup/
│   ├── popup.html           # Dark-theme popup dashboard
│   ├── popup.js             # UI controller & settings state sync
│   └── popup.css            # Modern glassmorphism UI styles
├── icons/                   # Extension SVG & PNG icons (16px, 48px, 128px)
└── README.md                # Documentation & installation guide
```

## License

MIT License. Free and open source!
