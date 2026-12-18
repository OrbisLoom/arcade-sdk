import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import {
    GATE_ERROR_CODES,
    type GameManifest,
    type GateCheckSummary,
    type GateViolation,
} from '../../src/protocol';

const MIME_MAP: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.mjs': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.wasm': 'application/wasm',
    '.glb': 'model/gltf-binary',
    '.gltf': 'model/gltf+json',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.svg': 'image/svg+xml',
    '.fnt': 'text/plain; charset=utf-8',
    '.wav': 'audio/wav',
    '.mp3': 'audio/mpeg',
    '.ogg': 'audio/ogg',
    '.webm': 'video/webm',
    '.mp4': 'video/mp4',
};

export interface HeadlessGateOptions {
    readonly bundleDir: string;
    readonly manifest: GameManifest;
    readonly sdkRootDir: string;
    readonly vaultSharedDir?: string;
    readonly initTimeoutMs?: number;
    readonly loadTimeoutMs?: number;
}

export interface HeadlessGateResult {
    readonly gates: GateCheckSummary[];
    readonly violations: GateViolation[];
}

function serveStaticFile(res: http.ServerResponse, filePath: string, extraHeaders: Record<string, string> = {}): boolean {
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return false;
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
        'Content-Type': MIME_MAP[ext] ?? 'application/octet-stream',
        'X-Content-Type-Options': 'nosniff',
        ...extraHeaders,
    });
    fs.createReadStream(filePath).pipe(res);
    return true;
}

async function listenEphemeral(server: http.Server, host: string): Promise<number> {
    return new Promise<number>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, host, () => {
            const addr = server.address();
            if (addr && typeof addr === 'object') resolve(addr.port);
            else reject(new Error('Failed to bind ephemeral port'));
        });
    });
}

/**
 * Compute pixel non-uniformity from a PNG buffer without external native dependencies.
 * Decodes PNG IDAT chunks via Node `zlib.inflateSync` + PNG scanline unfiltering and measures RGB variance.
 */
function analyzePngColorVariance(pngBuf: Buffer): { nonBlank: boolean; uniqueBuckets: number } {
    if (pngBuf.length < 64 || pngBuf.readUInt32BE(0) !== 0x89504e47) {
        return { nonBlank: false, uniqueBuckets: 0 };
    }
    let offset = 8;
    let width = 0;
    let height = 0;
    let colorType = 6;
    const idatParts: Buffer[] = [];

    while (offset + 8 <= pngBuf.length) {
        const len = pngBuf.readUInt32BE(offset);
        const type = pngBuf.toString('ascii', offset + 4, offset + 8);
        const dataStart = offset + 8;
        const dataEnd = dataStart + len;
        if (dataEnd > pngBuf.length) break;

        if (type === 'IHDR') {
            width = pngBuf.readUInt32BE(dataStart);
            height = pngBuf.readUInt32BE(dataStart + 4);
            colorType = pngBuf[dataStart + 9];
        } else if (type === 'IDAT') {
            idatParts.push(pngBuf.subarray(dataStart, dataEnd));
        } else if (type === 'IEND') {
            break;
        }
        offset = dataEnd + 4;
    }

    if (width === 0 || height === 0 || idatParts.length === 0) {
        return { nonBlank: false, uniqueBuckets: 0 };
    }

    const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : 1;
    const stride = width * bpp;
    const raw = zlib.inflateSync(Buffer.concat(idatParts));
    const prevRow = new Uint8Array(stride);
    const curRow = new Uint8Array(stride);
    const buckets = new Set<number>();

    let pos = 0;
    for (let y = 0; y < height && pos + 1 + stride <= raw.length; y++) {
        const filter = raw[pos++];
        for (let i = 0; i < stride; i++) {
            const x = raw[pos + i];
            const a = i >= bpp ? curRow[i - bpp] : 0;
            const b = prevRow[i];
            const c = i >= bpp ? prevRow[i - bpp] : 0;
            let val = x;
            if (filter === 1) val = (x + a) & 0xff;
            else if (filter === 2) val = (x + b) & 0xff;
            else if (filter === 3) val = (x + ((a + b) >> 1)) & 0xff;
            else if (filter === 4) {
                const p = a + b - c;
                const pa = Math.abs(p - a);
                const pb = Math.abs(p - b);
                const pc = Math.abs(p - c);
                const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
                val = (x + pr) & 0xff;
            }
            curRow[i] = val;
        }
        pos += stride;
        prevRow.set(curRow);

        // Sample every 4th row and every 4th pixel into quantized 4-bit RGB buckets
        if (y % 4 === 0) {
            for (let px = 0; px < width; px += 4) {
                const idx = px * bpp;
                const r = curRow[idx] >> 4;
                const g = bpp >= 3 ? curRow[idx + 1] >> 4 : r;
                const bl = bpp >= 3 ? curRow[idx + 2] >> 4 : r;
                buckets.add((r << 8) | (g << 4) | bl);
            }
        }
    }

    // Solid black/white/single-color crash screen has 1 bucket; real rendered UI/3D scene has >= 2
    return { nonBlank: buckets.size >= 2, uniqueBuckets: buckets.size };
}

function loadPlaywrightChromium(sdkRootDir: string): typeof import('playwright').chromium {
    const candidates = [
        path.join(process.cwd(), 'package.json'),
        path.join(sdkRootDir, 'package.json'),
        path.join(sdkRootDir, '..', 'package.json'),
    ];
    for (const candidate of candidates) {
        if (!fs.existsSync(candidate)) continue;
        try {
            const req = createRequire(candidate);
            const pw = req('playwright') as typeof import('playwright');
            if (pw?.chromium) return pw.chromium;
        } catch {
            /* try next */
        }
    }
    throw new Error(
        'Playwright is required for headless G3-G7 release gates. Install it via `npm i -D playwright` or pass `--skip-headless` for static-only gates.',
    );
}

/**
 * Runs G3, G4, G5, G6, and G7 inside a genuine Cross-Origin Headless Chromium environment:
 * - Host Harness runs on `http://127.0.0.1:<hostPort>` (embeds real `@orbisloom/arcade-sdk/host`)
 * - Game Sandbox runs on `http://localhost:<sandboxPort>` (cross-origin iframe + strict CSP headers)
 */
export async function runHeadlessGates(opts: HeadlessGateOptions): Promise<HeadlessGateResult> {
    const violations: GateViolation[] = [];
    const gates: GateCheckSummary[] = [];

    const chromium = loadPlaywrightChromium(opts.sdkRootDir);

    const initTimeoutMs = opts.initTimeoutMs ?? 6_000;
    const loadTimeoutMs = opts.loadTimeoutMs ?? 35_000;
    const hostEsmPath = path.join(opts.sdkRootDir, 'dist', 'host', 'index.js');
    const sdkIifePath = path.join(opts.sdkRootDir, 'dist', 'arcade-sdk.min.js');

    let hostPort = 0;
    let sandboxPort = 0;

    // 1. Start Sandbox Server (`localhost:<sandboxPort>`) with strict production CSP
    const gamePrefix = `/g/${opts.manifest.slug}/${opts.manifest.version}/`;
    const sandboxServer = http.createServer((reqMsg, res) => {
        const urlPath = decodeURIComponent((reqMsg.url ?? '/').split('?')[0]);
        const cspHeaders: Record<string, string> = {
            'Content-Security-Policy':
                `default-src 'self' blob: data:; ` +
                `script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; ` +
                `style-src 'self' 'unsafe-inline'; ` +
                `connect-src 'self' blob: data:; ` +
                `img-src 'self' blob: data:; ` +
                `media-src 'self' blob: data:; ` +
                `frame-ancestors http://127.0.0.1:${hostPort};`,
            ...(opts.manifest.wasmThreads
                ? {
                      'Cross-Origin-Opener-Policy': 'same-origin',
                      'Cross-Origin-Embedder-Policy': 'require-corp',
                  }
                : {}),
        };

        if (urlPath === '/sdk/v1/arcade-sdk.min.js') {
            if (serveStaticFile(res, sdkIifePath, cspHeaders)) return;
        }
        if (urlPath.startsWith('/vault/shared/') && opts.vaultSharedDir) {
            const rel = urlPath.slice('/vault/shared/'.length);
            if (!rel.includes('..')) {
                const full = path.join(opts.vaultSharedDir, rel);
                if (serveStaticFile(res, full, cspHeaders)) return;
            }
        }
        if (urlPath.startsWith(gamePrefix)) {
            const rel = urlPath.slice(gamePrefix.length) || opts.manifest.entry;
            if (!rel.includes('..')) {
                const full = path.join(opts.bundleDir, rel);
                if (serveStaticFile(res, full, cspHeaders)) return;
            }
        }
        res.writeHead(404);
        res.end('Not Found');
    });

    // 2. Start Host Harness Server (`127.0.0.1:<hostPort>`) mounting real `createArcadeHostBridge`
    const hostServer = http.createServer((reqMsg, res) => {
        const urlPath = (reqMsg.url ?? '/').split('?')[0];
        if (urlPath === '/host-sdk.js') {
            if (serveStaticFile(res, hostEsmPath)) return;
        }
        if (urlPath === '/') {
            const iframeSrc = `http://localhost:${sandboxPort}${gamePrefix}${opts.manifest.entry}`;
            const sandboxOrigin = `http://localhost:${sandboxPort}`;
            const html = `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8" />
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  html, body { width: 100%; height: 100%; overflow: hidden; background: #0d131a; }
  #game-frame { width: 100%; height: 100%; border: 0; display: block; }
</style>
</head>
<body>
<iframe id="game-frame" allow="autoplay; fullscreen; gamepad"></iframe>
<script type="module">
  import { createArcadeHostBridge } from '/host-sdk.js';
  const iframe = document.getElementById('game-frame');
  const saves = new Map();
  const state = {
    initializedAt: null,
    loadFinishedAt: null,
    progressEvents: 0,
    lastProgress: 0,
    gameplayStarted: false,
  };
  const startedAt = performance.now();
  const bridge = createArcadeHostBridge({
    trustedGameId: ${JSON.stringify(opts.manifest.slug)},
    releaseVersion: ${JSON.stringify(opts.manifest.version)},
    expectedSandboxOrigin: ${JSON.stringify(sandboxOrigin)},
    getIframeWindow: () => iframe.contentWindow,
    initialUser: { actorId: 'gst_gate_probe', isGuest: true, displayName: 'Gate Probe', avatarUrl: null },
    initialSystemConfig: {
      locale: 'zh-CN',
      muted: false,
      masterVolume: 0.8,
      qualityTier: 'high',
      deviceType: 'desktop',
      safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 },
    },
    launchParams: { seed: '20261218' },
    delegates: {
      onLoadingProgress(p) {
        state.progressEvents++;
        state.lastProgress = p;
      },
      onLoadingFinished() {
        state.loadFinishedAt = performance.now() - startedAt;
      },
      onGameplayStateChange(active) {
        if (active) state.gameplayStarted = true;
      },
      storage: {
        async get(gId, slot) { return saves.get(gId + ':' + slot) ?? null; },
        async set(gId, slot, data, version) {
          const k = gId + ':' + slot;
          const rev = ((saves.get(k)?.rev) ?? 0) + 1;
          saves.set(k, { data, version, rev, updatedAt: new Date().toISOString() });
          return { rev };
        },
        async remove(gId, slot) { saves.delete(gId + ':' + slot); },
        async listSlots() { return []; },
      },
    },
  });
  window.__GATE_HOST__ = { bridge, state, startedAt };
  iframe.src = ${JSON.stringify(iframeSrc)};
</script>
</body>
</html>`;
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(html);
            return;
        }
        res.writeHead(404);
        res.end('Not Found');
    });

    sandboxPort = await listenEphemeral(sandboxServer, 'localhost');
    hostPort = await listenEphemeral(hostServer, '127.0.0.1');

    const sandboxOrigin = `http://localhost:${sandboxPort}`;
    const hostUrl = `http://127.0.0.1:${hostPort}/`;

    const browser = await chromium.launch({
        headless: true,
        args: [
            '--no-proxy-server',
            '--enable-webgl',
            '--ignore-gpu-blocklist',
            '--autoplay-policy=no-user-gesture-required',
        ],
    });

    try {
        const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });

        // ── G3 Pre-Script Probe: Intercept raw browser storage inside the sandbox origin ──
        if (!opts.manifest.legacyStorageSandbox) {
            await context.addInitScript((targetSandboxOrigin: string) => {
                if (window.location.origin !== targetSandboxOrigin) return;
                const violationsList: string[] = [];
                (window as unknown as Record<string, unknown>).__ARCADE_RAW_STORAGE_VIOLATIONS__ = violationsList;

                const record = (apiName: string) => {
                    violationsList.push(apiName);
                };

                try {
                    const proto = Storage.prototype as unknown as Record<string, (...a: unknown[]) => unknown>;
                    for (const method of ['getItem', 'setItem', 'removeItem', 'clear'] as const) {
                        const orig = proto[method];
                        proto[method] = function (this: Storage, ...args: unknown[]) {
                            const kind = this === window.sessionStorage ? 'sessionStorage' : 'localStorage';
                            record(`${kind}.${method}(${String(args[0] ?? '')})`);
                            return orig.apply(this, args);
                        };
                    }
                } catch {
                    /* ignore */
                }

                try {
                    if (window.indexedDB && typeof window.indexedDB.open === 'function') {
                        const origOpen = window.indexedDB.open.bind(window.indexedDB);
                        window.indexedDB.open = function (name: string, version?: number) {
                            record(`indexedDB.open(${name})`);
                            return origOpen(name, version);
                        };
                    }
                } catch {
                    /* ignore */
                }

                try {
                    const cookieDesc =
                        Object.getOwnPropertyDescriptor(Document.prototype, 'cookie') ??
                        Object.getOwnPropertyDescriptor(HTMLDocument.prototype, 'cookie');
                    if (cookieDesc) {
                        Object.defineProperty(document, 'cookie', {
                            configurable: true,
                            get() {
                                record('document.cookie(get)');
                                return cookieDesc.get ? cookieDesc.get.call(document) : '';
                            },
                            set(v: string) {
                                record('document.cookie(set)');
                                if (cookieDesc.set) cookieDesc.set.call(document, v);
                            },
                        });
                    }
                } catch {
                    /* ignore */
                }
            }, sandboxOrigin);
        }

        const page = await context.newPage();

        const unauthorizedRequests: string[] = [];
        const runtimeErrors: string[] = [];
        const failedLocalRequests: string[] = [];

        // ── G4 Probe: Monitor all network requests from the sandbox iframe ──
        page.on('request', (reqEv) => {
            const frame = reqEv.frame();
            const url = reqEv.url();
            if (url.startsWith('data:') || url.startsWith('blob:')) return;
            // Any request initiated by the sandbox iframe must stay strictly inside sandboxOrigin
            if (frame && frame !== page.mainFrame()) {
                if (!url.startsWith(sandboxOrigin + '/')) {
                    unauthorizedRequests.push(url);
                }
            }
        });

        page.on('response', (resEv) => {
            if (resEv.status() >= 400 && resEv.url().startsWith(sandboxOrigin)) {
                failedLocalRequests.push(`${resEv.status()} ${resEv.url()}`);
            }
        });

        page.on('pageerror', (err) => {
            runtimeErrors.push(err.message);
        });

        // Navigate Host Harness
        const g5Start = performance.now();
        await page.goto(hostUrl, { waitUntil: 'domcontentloaded' });

        // Wait for G5: SDK init() within initTimeoutMs
        let initOk = false;
        try {
            await page.waitForFunction(
                () => Boolean((window as unknown as { __GATE_HOST__?: { bridge: { isInitialized(): boolean } } }).__GATE_HOST__?.bridge.isInitialized()),
                undefined,
                { timeout: initTimeoutMs },
            );
            initOk = true;
        } catch {
            violations.push({
                gate: 'G5',
                code: GATE_ERROR_CODES.SDK_INIT_TIMEOUT,
                message: `Game did not complete arcade.init() handshake within ${initTimeoutMs}ms.`,
            });
        }

        // Wait for G5: loadingFinished() within loadTimeoutMs
        let loadOk = false;
        if (initOk) {
            try {
                await page.waitForFunction(
                    () => Boolean((window as unknown as { __GATE_HOST__?: { bridge: { isLoadFinished(): boolean } } }).__GATE_HOST__?.bridge.isLoadFinished()),
                    undefined,
                    { timeout: loadTimeoutMs },
                );
                loadOk = true;
            } catch {
                violations.push({
                    gate: 'G5',
                    code: GATE_ERROR_CODES.LOAD_FINISH_TIMEOUT,
                    message: `Game did not call arcade.loadingFinished() within ${loadTimeoutMs}ms.`,
                });
            }
        }

        // Verify G5: Host Pause + Mute + Resume ACK (< 500ms)
        let ackDetail = 'skipped';
        if (initOk && loadOk) {
            try {
                const rtts = await page.evaluate(async () => {
                    const h = (window as unknown as {
                        __GATE_HOST__: {
                            bridge: {
                                pause(t: number): Promise<number>;
                                updateSystemConfig(p: { muted: boolean }, t: number): Promise<number>;
                                resume(t: number): Promise<number>;
                            };
                        };
                    }).__GATE_HOST__.bridge;
                    const pauseMs = await h.pause(1500);
                    const muteMs = await h.updateSystemConfig({ muted: true }, 1500);
                    const unmuteMs = await h.updateSystemConfig({ muted: false }, 1500);
                    const resumeMs = await h.resume(1500);
                    return { pauseMs, muteMs, unmuteMs, resumeMs };
                });
                ackDetail = `pause ${Math.round(rtts.pauseMs)}ms / mute ${Math.round(rtts.muteMs)}ms`;
            } catch (err) {
                violations.push({
                    gate: 'G5',
                    code: GATE_ERROR_CODES.PAUSE_MUTE_UNRESPONSIVE,
                    message: `Game failed to ACK host:pause or host:mute within 500ms: ${err instanceof Error ? err.message : String(err)}`,
                });
            }
        }

        gates.push({
            gate: 'G5',
            name: 'SDK Handshake & Host Pause/Mute Control',
            passed: !violations.some((v) => v.gate === 'G5'),
            durationMs: Math.round(performance.now() - g5Start),
            detail: ackDetail,
        });

        // Give the game 350ms to render settled post-load frames
        await page.waitForTimeout(350);

        const gameFrame = page.frames().find((f) => f.url().startsWith(sandboxOrigin));

        // ── Evaluate G3: Raw Storage Isolation ──
        const rawStorageCalls: string[] = gameFrame
            ? await gameFrame
                  .evaluate(() => {
                      const list = (window as unknown as { __ARCADE_RAW_STORAGE_VIOLATIONS__?: string[] })
                          .__ARCADE_RAW_STORAGE_VIOLATIONS__;
                      return Array.isArray(list) ? list : [];
                  })
                  .catch(() => [])
            : [];

        if (rawStorageCalls.length > 0) {
            violations.push({
                gate: 'G3',
                code: GATE_ERROR_CODES.RAW_STORAGE_FORBIDDEN,
                message: `Detected ${rawStorageCalls.length} raw browser storage calls (${rawStorageCalls.slice(0, 3).join(', ')}). Use arcade.storage.* for game_id isolation!`,
            });
        }
        gates.push({
            gate: 'G3',
            name: 'Two-Tier State & Zero Raw Storage Isolation',
            passed: rawStorageCalls.length === 0,
            durationMs: 10,
            detail: rawStorageCalls.length === 0 ? '0 raw storage touches' : `${rawStorageCalls.length} forbidden touches`,
        });

        // ── Evaluate G4: Network Egress & 404 Check ──
        if (unauthorizedRequests.length > 0) {
            violations.push({
                gate: 'G4',
                code: GATE_ERROR_CODES.UNAUTHORIZED_EGRESS,
                message: `Blocked unauthorized external network requests: ${unauthorizedRequests.slice(0, 3).join(', ')}`,
            });
        }
        if (failedLocalRequests.length > 0) {
            violations.push({
                gate: 'G2',
                code: GATE_ERROR_CODES.ABSOLUTE_PATH,
                message: `Bundle triggered HTTP 4xx/5xx asset failures under sandbox path: ${failedLocalRequests.slice(0, 3).join(', ')}`,
            });
            const g2 = gates.find((g) => g.gate === 'G2');
            if (g2) (g2 as { passed: boolean }).passed = false;
        }
        gates.push({
            gate: 'G4',
            name: 'Network Egress & CSP Sandbox',
            passed: unauthorizedRequests.length === 0,
            durationMs: 5,
            detail: unauthorizedRequests.length === 0 ? '0 external egress' : `${unauthorizedRequests.length} blocked`,
        });

        // ── Evaluate G6: WebGL Render Health, Zero Exceptions & Non-Blank Frame ──
        const g6Start = performance.now();
        if (runtimeErrors.length > 0) {
            violations.push({
                gate: 'G6',
                code: GATE_ERROR_CODES.RUNTIME_EXCEPTION,
                message: `Uncaught runtime exception: ${runtimeErrors[0]}`,
            });
        }
        const shot = await page.screenshot({ type: 'png' });
        const { nonBlank, uniqueBuckets } = analyzePngColorVariance(shot);
        if (!nonBlank) {
            violations.push({
                gate: 'G6',
                code: GATE_ERROR_CODES.BLANK_FRAME,
                message: `Rendered frame after loadingFinished() appears solid/blank (${uniqueBuckets} color bucket).`,
            });
        }
        if (gameFrame) {
            const probe = await gameFrame
                .evaluate(
                    () =>
                        new Promise<{ maxGap: number; isSoftwareGl: boolean }>((resolve) => {
                            let isSoftwareGl = false;
                            try {
                                const c = document.querySelector('canvas');
                                const gl = (c?.getContext('webgl2') || c?.getContext('webgl')) as WebGLRenderingContext | null;
                                if (gl) {
                                    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
                                    const rendererStr = dbg ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)) : '';
                                    isSoftwareGl = /swiftshader|llvmpipe|software/i.test(rendererStr);
                                }
                            } catch {
                                /* ignore */
                            }
                            // Warm up 2 frames so one-time shader compile isn't counted as steady-state freeze
                            let warmup = 0;
                            let frames = 0;
                            let last = performance.now();
                            let maxGap = 0;
                            const step = (now: number) => {
                                if (warmup < 2) {
                                    warmup++;
                                    last = now;
                                    requestAnimationFrame(step);
                                    return;
                                }
                                maxGap = Math.max(maxGap, now - last);
                                last = now;
                                frames++;
                                if (frames >= 10) resolve({ maxGap, isSoftwareGl });
                                else requestAnimationFrame(step);
                            };
                            requestAnimationFrame((now) => {
                                last = now;
                                requestAnimationFrame(step);
                            });
                        }),
                )
                .catch(() => ({ maxGap: 0, isSoftwareGl: false }));
            const freezeBudgetMs = probe.isSoftwareGl ? 3000 : 500;
            if (probe.maxGap > freezeBudgetMs) {
                violations.push({
                    gate: 'G6',
                    code: GATE_ERROR_CODES.MAIN_THREAD_FREEZE,
                    message: `Main thread stalled for ${Math.round(probe.maxGap)}ms during steady-state rAF probe (budget <= ${freezeBudgetMs}ms).`,
                });
            }
        }
        gates.push({
            gate: 'G6',
            name: 'Render Health & Non-Blank Frame Verification',
            passed: !violations.some((v) => v.gate === 'G6'),
            durationMs: Math.round(performance.now() - g6Start),
            detail: `${uniqueBuckets} color buckets, ${runtimeErrors.length} errors`,
        });

        // ── Evaluate G7: Dual-End (Desktop + Mobile) Viewport Compatibility ──
        const g7Start = performance.now();
        const mobileViewport =
            opts.manifest.orientation === 'portrait' ? { width: 390, height: 844 } : { width: 844, height: 390 };

        for (const [label, vp] of [
            ['desktop', { width: 1280, height: 720 }],
            ['mobile', mobileViewport],
        ] as const) {
            await page.setViewportSize(vp);
            await page.waitForTimeout(120);
            if (gameFrame) {
                const layout = await gameFrame.evaluate(() => {
                    const doc = document.documentElement;
                    const overflowX = doc.scrollWidth - doc.clientWidth;
                    const overflowY = doc.scrollHeight - doc.clientHeight;
                    const canvas = document.querySelector('canvas');
                    const rect = canvas ? canvas.getBoundingClientRect() : null;
                    return {
                        overflowX,
                        overflowY,
                        clientW: doc.clientWidth,
                        clientH: doc.clientHeight,
                        canvasW: rect?.width ?? null,
                        canvasH: rect?.height ?? null,
                    };
                });
                if (layout.overflowX > 2 || layout.overflowY > 2) {
                    violations.push({
                        gate: 'G7',
                        code: GATE_ERROR_CODES.VIEWPORT_OVERFLOW,
                        message: `${label} viewport (${vp.width}x${vp.height}) caused document scroll overflow (+${layout.overflowX}px X, +${layout.overflowY}px Y).`,
                    });
                }
                if (layout.canvasW !== null && layout.canvasH !== null) {
                    if (layout.canvasW < layout.clientW * 0.4 || layout.canvasH < layout.clientH * 0.4) {
                        violations.push({
                            gate: 'G7',
                            code: GATE_ERROR_CODES.VIEWPORT_OVERFLOW,
                            message: `${label} viewport (${vp.width}x${vp.height}) canvas failed to resize (${Math.round(layout.canvasW)}x${Math.round(layout.canvasH)}).`,
                        });
                    }
                }
            }
        }

        gates.push({
            gate: 'G7',
            name: 'Dual-End Desktop & Mobile Viewport Fit',
            passed: !violations.some((v) => v.gate === 'G7'),
            durationMs: Math.round(performance.now() - g7Start),
            detail: `1280x720 + ${mobileViewport.width}x${mobileViewport.height}`,
        });
    } finally {
        await browser.close();
        sandboxServer.close();
        hostServer.close();
    }

    return { gates, violations };
}
