# `@orbisloom/arcade-sdk`

Engine-agnostic **Web Mini-Game Distribution SDK (`< 5 KB` gzipped, zero runtime dependencies)**, Cross-Origin Host `postMessage` Bridge, Shared Vault URL Mapper, and **G1–G8 Automated Release Gate CLI (`orbis-arcade`)**.

Works with **Three.js, Vertecs, PixiJS, Phaser, Cocos Creator, Godot HTML5 (`JavaScriptBridge`), Unity WebGL (`.jslib`), and vanilla HTML5 Canvas**.

---

## Features

- **Ultra-Light & Zero Dependencies**: `< 5 KB` gzipped single-file IIFE (`window.OrbisArcade`) and typed ESM package.
- **Two-Tier State Isolation**:
  - **Level 1 (Platform-Global)**: Read-only user identity (`guest` or bound account) and system preferences (`locale`, `muted`, `masterVolume`, `qualityTier`, `safeAreaInsets`) shared across all games.
  - **Level 2 (Game-Scoped)**: Persistent cloud saves (`arcade.storage.*`), leaderboards, and IAP entitlements strictly partitioned by the outer Host's trusted `gameId` — zero cross-game `localStorage` collisions.
- **Standalone Local Dev Simulator**: Automatically falls back to an in-memory `LocalMockBridge` when opened directly on `localhost` outside an iframe host.
- **Shared Asset Vault Deduplication**: Transparently maps declared shared assets (`./assets/...`) to an immutable shared CDN path (`/vault/shared/...`) while preserving relative companion links inside `.glb` and `.fnt` files.
- **Automated G1–G8 Release Gate CLI (`orbis-arcade`)**: Static & Playwright Headless Chromium verification before any build goes live.

---

## Quick Start (Game Client)

### Option A: ESM / TypeScript (`npm i @orbisloom/arcade-sdk`)

```ts
import { createArcade } from '@orbisloom/arcade-sdk';

const arcade = createArcade();
const ctx = await arcade.init();

arcade.onPause(() => engine.pause());
arcade.onResume(() => engine.resume());
arcade.onSystemConfigChange((cfg) => audio.setMuted(cfg.muted, cfg.masterVolume));

const saved = await arcade.storage.get<{ coins: number }>('main');
await arcade.storage.set('main', { coins: (saved?.data.coins ?? 0) + 10 }, { version: 1 });

arcade.loadingProgress(1);
arcade.loadingFinished();
arcade.gameplayStart();
```

### Option B: Single-File Script Tag (Unity / Godot / Vanilla HTML5)

```html
<script src="/sdk/v1/arcade-sdk.min.js"></script>
<script>
  const arcade = window.OrbisArcade.createArcade();
  arcade.init().then((ctx) => {
    arcade.loadingFinished();
    arcade.gameplayStart();
  });
</script>
```

---

## CLI (`orbis-arcade`) & G1–G8 Release Gates

```bash
# 1. Scaffold game.manifest.json in your project
npx @orbisloom/arcade-sdk init --slug my-web-game

# 2. Pack production build & emit ready-to-upload .zip archive
npx @orbisloom/arcade-sdk pack --dist ./dist --manifest ./game.manifest.json --out ./.arcade-bundle --zip

# 3. Run G1–G8 static & headless Chromium release gates locally
npx @orbisloom/arcade-sdk check --dir ./.arcade-bundle

# 4. Connect your OrbisLoom Play developer account via 1-click browser login (once per machine)
npx @orbisloom/arcade-sdk login

# 5. Submit verified bundle under your developer account & check review status / analytics anytime
npx @orbisloom/arcade-sdk publish --dir ./.arcade-bundle
npx @orbisloom/arcade-sdk status
```

| Gate | Verification Rule |
| :--- | :--- |
| **G1** | `game.manifest.json` schema & monotonic immutable SemVer |
| **G2** | Bundle size budget (`<= 50 MB` initial gz / `<= 150 MB` uncompressed) & relative path hygiene |
| **G3** | Zero raw `localStorage` / `sessionStorage` / `indexedDB` / `document.cookie` calls inside sandbox |
| **G4** | Zero unauthorized external network egress under strict `Content-Security-Policy` |
| **G5** | `arcade.init()` + `loadingFinished()` handshake & `< 1.5s` `host:pause` / `host:mute` ACK |
| **G6** | Zero uncaught runtime/WebGL errors & non-blank rendered frame pixel variance |
| **G7** | Dual-end Desktop (`1280×720`) & Mobile (`844×390` / `390×844`) zero-overflow viewport fit |
| **G8** | SHA-256 Shared Vault zero-duplication & promo media budget |

---

## License

MIT © OrbisLoom
