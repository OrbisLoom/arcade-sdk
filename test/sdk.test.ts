import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { createDirectoryZipBuffer } from '../cli/zipWriter';
import {
    ArcadeError,
    compareSemVer,
    createArcade,
    createSharedVaultUrlMapper,
    GATE_ERROR_CODES,
    parseGameManifest,
    type PlatformSystemConfig,
    type PlatformUser,
} from '../src/index';
import { createArcadeHostBridge } from '../src/host/index';

interface FakeWindowPair {
    hostWin: Window;
    childWin: Window;
}

/**
 * Deterministic in-memory cross-origin window pair simulating
 * `https://play.orbisloom.com` <-> `<iframe src="https://sandbox.orbisloom.dev/...">`
 */
function createCrossOriginWindowPair(
    hostOrigin = 'https://play.orbisloom.com',
    sandboxOrigin = 'https://sandbox.orbisloom.dev',
): FakeWindowPair {
    const hostListeners = new Set<(ev: MessageEvent) => void>();
    const childListeners = new Set<(ev: MessageEvent) => void>();

    const hostWin: Record<string, unknown> = {
        location: { origin: hostOrigin, pathname: '/play/coastal-demo', search: '' },
        addEventListener: (type: string, fn: (ev: MessageEvent) => void) => {
            if (type === 'message') hostListeners.add(fn);
        },
        removeEventListener: (type: string, fn: (ev: MessageEvent) => void) => {
            if (type === 'message') hostListeners.delete(fn);
        },
        postMessage: (data: unknown, targetOrigin: string) => {
            if (targetOrigin !== '*' && targetOrigin !== hostOrigin) return;
            queueMicrotask(() => {
                const ev = { data, origin: sandboxOrigin, source: childWin } as unknown as MessageEvent;
                for (const fn of hostListeners) fn(ev);
            });
        },
    };

    const childWin: Record<string, unknown> = {
        parent: hostWin,
        location: { origin: sandboxOrigin, pathname: '/g/coastal-demo/0.1.0/index.html', search: '' },
        addEventListener: (type: string, fn: (ev: MessageEvent) => void) => {
            if (type === 'message') childListeners.add(fn);
        },
        removeEventListener: (type: string, fn: (ev: MessageEvent) => void) => {
            if (type === 'message') childListeners.delete(fn);
        },
        postMessage: (data: unknown, targetOrigin: string) => {
            if (targetOrigin !== '*' && targetOrigin !== sandboxOrigin) return;
            queueMicrotask(() => {
                const ev = { data, origin: hostOrigin, source: hostWin } as unknown as MessageEvent;
                for (const fn of childListeners) fn(ev);
            });
        },
    };
    hostWin.parent = hostWin;

    return {
        hostWin: hostWin as unknown as Window,
        childWin: childWin as unknown as Window,
    };
}

describe('@orbisloom/arcade-sdk protocol & cross-origin bridge', () => {
    it('keeps CDN IIFE bundle strictly under 5KB gzipped', () => {
        const iifePath = path.resolve(__dirname, '../dist/arcade-sdk.min.js');
        expect(fs.existsSync(iifePath)).toBe(true);
        const gz = zlib.gzipSync(fs.readFileSync(iifePath), { level: 9 });
        expect(gz.length).toBeLessThanOrEqual(5120);
    });

    it('validates game.manifest.json strictly and rejects invalid paths/versions', () => {
        const valid = parseGameManifest({
            schemaVersion: 1,
            slug: 'coastal-demo',
            version: '0.1.0',
            title: { 'zh-CN': '海岸示例' },
            category: 'casual-sim',
            tags: ['3d', 'fishing'],
            entry: 'index.html',
            sdkVersion: '^0.1.0',
            orientation: 'landscape',
            inputs: ['pointer', 'touch', 'keyboard'],
            media: { cover: 'promo/cover.webp' },
            sharedVault: [
                {
                    mountPath: 'assets/fonts/generated/pixel12.fnt',
                    sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
                },
            ],
        });
        expect(valid.slug).toBe('coastal-demo');
        expect(compareSemVer('0.1.1', '0.1.0')).toBe(1);

        expect(() =>
            parseGameManifest({
                schemaVersion: 1,
                slug: 'BAD_SLUG',
                version: '0.1.0',
                title: { 'zh-CN': 'x' },
                category: 'sim',
                tags: [],
                sdkVersion: '^0.1.0',
                orientation: 'landscape',
                inputs: ['touch'],
                media: { cover: '/abs/cover.webp' },
            }),
        ).toThrowError(ArcadeError);

        try {
            parseGameManifest({ schemaVersion: 2 });
        } catch (err) {
            expect((err as ArcadeError).code).toBe(GATE_ERROR_CODES.MANIFEST_INVALID);
        }
    });

    it('enforces Level-1 global context sharing & Level-2 trusted gameId storage isolation over postMessage', async () => {
        const backingSaves = new Map<string, { data: unknown; version: number; rev: number; updatedAt: string }>();
        const sharedUser: PlatformUser = {
            actorId: 'gst_test_player',
            isGuest: true,
            displayName: 'Harbor Guest',
            avatarUrl: null,
        };
        const sharedSysConfig: PlatformSystemConfig = {
            locale: 'zh-CN',
            muted: false,
            masterVolume: 0.85,
            qualityTier: 'high',
            deviceType: 'mobile',
            safeAreaInsets: { top: 44, right: 0, bottom: 34, left: 0 },
        };

        const makeGameSession = (trustedGameId: string) => {
            const pair = createCrossOriginWindowPair();
            let progress = 0;
            let loaded = false;
            const host = createArcadeHostBridge({
                trustedGameId,
                releaseVersion: '0.1.0',
                expectedSandboxOrigin: 'https://sandbox.orbisloom.dev',
                getIframeWindow: () => pair.childWin,
                hostWindow: pair.hostWin,
                initialUser: sharedUser,
                initialSystemConfig: sharedSysConfig,
                launchParams: { seed: '20261218' },
                delegates: {
                    onLoadingProgress: (p) => {
                        progress = p;
                    },
                    onLoadingFinished: () => {
                        loaded = true;
                    },
                    storage: {
                        async get(gId, slot) {
                            return backingSaves.get(`${sharedUser.actorId}:${gId}:${slot}`) ?? null;
                        },
                        async set(gId, slot, data, version) {
                            const k = `${sharedUser.actorId}:${gId}:${slot}`;
                            const rev = (backingSaves.get(k)?.rev ?? 0) + 1;
                            backingSaves.set(k, { data, version, rev, updatedAt: '2026-12-18T00:00:00Z' });
                            return { rev };
                        },
                        async remove(gId, slot) {
                            backingSaves.delete(`${sharedUser.actorId}:${gId}:${slot}`);
                        },
                        async listSlots() {
                            return [];
                        },
                    },
                    ads: {
                        async showInterstitial() {
                            return { shown: true };
                        },
                        async showRewarded() {
                            return { rewarded: true, receiptToken: 'rcpt_verified_1' };
                        },
                    },
                },
            });
            const client = createArcade({ targetWindow: pair.childWin });
            return { host, client, getProgress: () => progress, isLoaded: () => loaded };
        };

        const gameA = makeGameSession('gm_coastal_demo');
        const gameB = makeGameSession('gm_planet_demo');

        const ctx1 = await gameA.client.init();
        const ctx2 = await gameB.client.init();

        // Level 1: Both games receive the exact same user & platform systemConfig
        expect(ctx1.user.actorId).toBe('gst_test_player');
        expect(ctx2.user.actorId).toBe('gst_test_player');
        expect(ctx1.systemConfig.safeAreaInsets.top).toBe(44);
        expect(ctx1.launchParams.seed).toBe('20261218');

        // Level 2: Writing to the exact same slot name 'main' is 100% isolated by host-bound gameId
        await gameA.client.storage.set('main', { coins: 888, fish: 'tuna' }, { version: 2 });
        await gameB.client.storage.set('main', { ore: 42 }, { version: 1 });

        const saveA = await gameA.client.storage.get<{ coins: number }>('main');
        const saveB = await gameB.client.storage.get<{ ore: number; coins?: number }>('main');
        expect(saveA?.data.coins).toBe(888);
        expect(saveB?.data.ore).toBe(42);
        expect(saveB?.data.coins).toBeUndefined();

        // Lifecycle + Host Pause/Mute ACK round-trip (< 500ms G5 requirement)
        let pausedCount = 0;
        let lastMutedState = false;
        gameA.client.onPause(() => {
            pausedCount++;
        });
        gameA.client.onSystemConfigChange((cfg) => {
            lastMutedState = cfg.muted;
        });

        gameA.client.loadingProgress(0.6);
        gameA.client.loadingFinished();
        await new Promise((r) => setTimeout(r, 10));
        expect(gameA.getProgress()).toBe(1);
        expect(gameA.isLoaded()).toBe(true);

        const pauseRtt = await gameA.host.pause(500);
        expect(pauseRtt).toBeGreaterThanOrEqual(0);
        expect(pausedCount).toBe(1);

        const muteRtt = await gameA.host.updateSystemConfig({ muted: true }, 500);
        expect(muteRtt).toBeGreaterThanOrEqual(0);
        expect(lastMutedState).toBe(true);
        expect(gameA.client.getSystemConfig().muted).toBe(true);

        // Rewarded ad auto-pauses, mutes, and restores previous mute state
        await gameA.host.updateSystemConfig({ muted: false }, 500);
        const adRes = await gameA.client.ads.showRewarded('double_catch');
        expect(adRes.rewarded).toBe(true);
        expect(adRes.receiptToken).toBe('rcpt_verified_1');
        expect(gameA.client.getSystemConfig().muted).toBe(false);

        gameA.client.destroy();
        gameA.host.dispose();
        gameB.client.destroy();
        gameB.host.dispose();
    });

    it('maps declared Shared Vault relative URLs while preserving exclusive private assets', () => {
        const mapper = createSharedVaultUrlMapper([
            {
                mountPath: 'assets/fonts/generated/pixel12.fnt',
                sha256: '1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef',
            },
            {
                mountPath: 'assets/fonts/generated/pixel12_0.png',
                sha256: 'fedcba0987654321fedcba0987654321fedcba0987654321fedcba0987654321',
            },
        ]);

        expect(mapper('./assets/fonts/generated/pixel12.fnt')).toBe(
            '/vault/shared/fonts/generated/pixel12.fnt?v=1234567890ab',
        );
        expect(mapper('./assets/fonts/generated/pixel12_0.png')).toBe(
            '/vault/shared/fonts/generated/pixel12_0.png?v=fedcba098765',
        );
        // Exclusive game-specific audio stays untouched in private bundle!
        expect(mapper('./assets/audio/demo/bgm_day.mp3')).toBe('./assets/audio/demo/bgm_day.mp3');
    });

    it('creates valid cross-platform PKZIP buffers for remote release uploads', () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'arcade-zip-test-'));
        try {
            fs.mkdirSync(path.join(tmp, 'promo'), { recursive: true });
            fs.writeFileSync(path.join(tmp, 'game.manifest.json'), '{"schemaVersion":1,"slug":"zip-demo"}\n');
            fs.writeFileSync(path.join(tmp, 'promo', 'cover.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>'.repeat(10));

            const zipBuf = createDirectoryZipBuffer(tmp);
            // Local file header magic PK\x03\x04 & End of Central Directory PK\x05\x06
            expect(zipBuf.readUInt32LE(0)).toBe(0x04034b50);
            expect(zipBuf.readUInt32LE(zipBuf.length - 22)).toBe(0x06054b50);
            expect(zipBuf.includes(Buffer.from('promo/cover.svg', 'utf8'))).toBe(true);
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });
});
