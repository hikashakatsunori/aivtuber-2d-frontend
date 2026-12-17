# AI VTuber 2D Frontend — Live2D Desktop Companion

An always-on-top, transparent **Live2D Cubism desktop companion** (airi-vtuber
style) built with **Electron + PixiJS + pixi-live2d-display**, plus a
multistream chat overlay powered by the official **BotRix** widget
(Twitch / YouTube / Kick in one panel, with live viewer counts).

The companion sits on top of everything, is click-through everywhere except
the character herself, breathes naturally with the Cubism framework runtime,
tracks the cursor with her eyes/head, plays Hiyori's own authored motions,
and can be dragged, scaled and pinned anywhere on your screen. It is set up
for **Hiyori** (`Hiyori/Hiyori.model3.json`) with her full authored Idle
motion set and `TapBody` reaction.

## Features

- 🎭 **Transparent, borderless, always-on-top overlay window** — the renderer
  hit-tests the character and toggles window interactivity over IPC, so clicks
  on empty space fall through to whatever app is underneath.
- 🌸 **Live2D Cubism 4 rendering** via [pixi-live2d-display](https://github.com/guansss/pixi-live2d-display)
  on PixiJS 6, with full SDK physics (hair, ribbons, clothes) kept live.
- 🎬 **Smooth authored-motion idle** — only the model's own motions are used.
  All of Hiyori's Idle motions play in shuffled cycles at a calm 0.85× pace,
  each fading into the next with long overlapping crossfades (short clips are
  spaced apart by long ones so the idle never feels hurried). Her `TapBody`
  reaction blends in/out on click. The Cubism framework provides natural
  breathing, and cursor tracking uses the built-in smoothed `FocusController`
  look system.
- ✋ **Interactions** — click/poke triggers Hiyori's own `TapBody` reaction
  with a crossfade (rapid clicks retrigger smoothly), drag to move, toolbar
  scaling.
- 🛠️ **Edit mode** — drag, resize and reposition the companion with on-screen
  handles; position survives restarts.
- 💬 **Multistream chat panel** — embeds the official BotRix widget page
  (the exact one OBS loads), aggregating **Twitch + YouTube + Kick chat**,
  with per-platform viewer counts polled from BotRix's REST API. The widget
  URL is configured in the panel's settings sheet and stored encrypted in a
  local SQLite database (OS keystore), not in a `.env` file.
- 🧷 **Tray menu** — pin/unpin, track mouse, edit modes, chat widget settings,
  quit; the overlay survives renderer crashes (auto-reload) and logs errors to
  `error.log`.
- 🔒 **CSP-locked renderer** — `script-src 'self'`, no remote code; model files
  are served through a custom `vtuber-model://` protocol in dev *and* packaged
  builds, with fuzzy path resolution for archives with mojibake filenames.

## Architecture

| Piece | What it does |
| --- | --- |
| `electron/main.js` | Main process: overlay window, tray, click-through IPC, `vtuber-model://` protocol, viewer-count polling, chat panel settings |
| `electron/db.js` | SQLite persistence (`app_state` + OS-keystore-encrypted `secrets`) via built-in `node:sqlite` |
| `electron/widget-url.js` | Widget URL validation / bid extraction / legacy `.env` parsing helpers |
| `src/main.js` | Renderer entry: PixiJS stage, Hiyori Live2D model attach, controls toolbar |
| `src/motion-director.js` | MotionDirector — continuous crossfaded idle playlist of all authored Idle motions plus the layered TapBody reaction |
| `src/overlay.js` | Overlay UX: hit-testing, pokes, hover states |
| `src/edit-mode.js` | Move/scale edit mode with resize handles |
| `chat.html` + `src/chat.js` | Multistream chat panel (BotRix widget + viewer pills) |
| `public/live2d/` | `live2dcubismcore.min.js` — Live2D Cubism Core runtime |

## Getting started

### Prerequisites

- [Node.js](https://nodejs.org) 22.12+ (Vite 7 requires 20.19+/22.12+;
  `npm test` uses Node's built-in `node:sqlite`)
- A **Live2D Cubism 4 model** you have the rights to use (see below)

### Install

```bash
git clone https://github.com/biswas445/aivtuber-2d-frontend.git
cd aivtuber-2d-frontend
npm install
```

### Add the Live2D model

Models are **not** bundled with this repo — Live2D models are copyrighted by
their creators/riggers, so ship your own. The app targets Hiyori at
`character_models/Hiyori/Hiyori.model3.json` **inside the project root** (if
Hiyori is absent it falls back to the first `.model3.json` found):

```
aivtuber-2d-frontend/         ← this repo (project root)
├── character_models/
│   └── Hiyori/
│       ├── Hiyori.model3.json
│       ├── Hiyori.moc3
│       ├── Hiyori.physics3.json
│       ├── Hiyori.pose3.json
│       ├── Hiyori.2048/
│       ├── motions/
│       └── ...
├── electron/
├── src/
└── ...
```

Hiyori comes from the official [Live2D sample data](https://www.live2d.com/en/learn/sample/);
grab the Cubism 4 sample there (or use any Cubism 4 rig you own under the
`Hiyori/` folder).

### Optional: multistream chat panel

Open the chat panel from the character toolbar (or tray → **Chat widget
settings…**), paste your widget URL from <https://botrix.live> (sign in →
Widgets → copy the widget URL) into the settings sheet and press **Save**.
The URL contains a private session id (`bid`); it is validated and stored
encrypted in the local SQLite database (see Privacy & security below), so
there is no `.env` file to manage. The panel saves the URL on this device and
reuses it on future launches.

### Run

```bash
npm run dev    # Vite dev server + Electron with hot reload
npm start      # production build + launch
npm run build  # vite build only (dist/renderer)
```

## Scripts

| Command | Description |
| --- | --- |
| `npm run dev` | Vite dev server (127.0.0.1:5173) + Electron, concurrently |
| `npm run build` | Production build to `dist/renderer` |
| `npm start` | Build then launch via `electron/launch.js` |
| `npm run lint` | ESLint |
| `npm test` | Unit tests (Node test runner) |
| `npm run format` | Prettier write |

## Privacy & security notes

- Preferences and configuration live in a local SQLite database at
  `app.getPath('userData')/aivtuber.db`
  (`%APPDATA%\vtuber-frontend-live2d\aivtuber.db` on Windows). The BotRix
  widget URL / private `bid` is encrypted at rest with Electron `safeStorage`
  (DPAPI on Windows, Keychain on macOS, libsecret on Linux) before it is
  written; only ciphertext is stored in the `secrets` table. If OS encryption
  is unavailable, the app refuses to store the secret rather than falling
  back to plaintext.
- Chat messages are **never** stored by this app — they exist only inside the
  embedded widget iframe while the panel is open.
- On first launch after upgrading, a legacy `.env` (`BOTRIX_WIDGET_URL`) and
  the old `overlay-state.json` are imported into the database once; the env
  file is removed after the encrypted import succeeds and the JSON file is
  renamed to `overlay-state.json.migrated`. The `.env` config system is no
  longer read at runtime.
- The renderer runs under a strict CSP (`script-src 'self'`, sandboxed
  renderer, popups/navigation denied); all model I/O goes through the
  `vtuber-model://` protocol, not arbitrary `file://` access.
- Unexpected main-process errors are appended to `error.log` under the
  Electron `userData` directory for post-mortem debugging.

## License

All rights reserved by the author for now — add a `LICENSE` file before
others reuse the code.
