import {
    ARCADE_SDK_VERSION,
    ArcadeError,
    RPC_ERROR_CODES,
    STORAGE_MAX_SLOT_BYTES,
    STORAGE_MAX_TOTAL_BYTES,
    type ArcadeProduct,
    type ArcadeSaveRecord,
    type ArcadeSaveSlotMeta,
    type ClientToHostMethod,
    type DeviceType,
    type InitContext,
    type InterstitialAdResult,
    type LeaderboardEntry,
    type PlatformSystemConfig,
    type PlatformUser,
    type PurchaseResult,
    type RewardedAdResult,
} from '../protocol';

function detectDeviceType(): DeviceType {
    if (typeof window === 'undefined') return 'desktop';
    const w = window.innerWidth || 1280;
    const coarse = typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
    if (!coarse) return 'desktop';
    return Math.min(w, window.innerHeight || 720) >= 740 ? 'tablet' : 'mobile';
}

function byteLengthUtf8(s: string): number {
    return typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(s).byteLength : s.length * 2;
}

export interface LocalMockOptions {
    readonly gameId?: string;
    readonly releaseVersion?: string;
    readonly simulatedAdDelayMs?: number;
}

/**
 * Built-in zero-dependency standalone simulator when a game runs outside PlayerShell
 * (e.g. `vite dev` on localhost). Keeps state strictly partitioned by `(actorId, gameId, slot)`
 * in memory without touching raw `window.localStorage` / `indexedDB`.
 */
export function createLocalMockHandler(opts: LocalMockOptions = {}) {
    const search = typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : new URLSearchParams();
    const gameId = opts.gameId ?? search.get('gameId') ?? 'local-dev-game';
    const releaseVersion = opts.releaseVersion ?? '0.0.0-dev';
    const adDelayMs = opts.simulatedAdDelayMs ?? 120;

    let user: PlatformUser = {
        actorId: 'gst_local_dev_01',
        isGuest: true,
        displayName: 'Local Guest',
        avatarUrl: null,
    };

    const systemConfig: PlatformSystemConfig = {
        locale: (typeof navigator !== 'undefined' && navigator.language) || 'zh-CN',
        muted: search.get('muted') === '1',
        masterVolume: 1.0,
        qualityTier: 'high',
        deviceType: detectDeviceType(),
        safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 },
    };

    // Partitioned by `${actorId}::${gameId}::${slot}`
    const saves = new Map<string, { rawJson: string; bytes: number; version: number; rev: number; updatedAt: string }>();
    const boards = new Map<string, Map<string, LeaderboardEntry>>();
    const entitlements = new Set<string>();
    const products: ArcadeProduct[] = [
        {
            skuId: 'starter_pack',
            title: 'Starter Pack (Sandbox)',
            description: 'Local dev sandbox item',
            priceCents: 600,
            currency: 'CNY',
            kind: 'permanent',
        },
    ];
    let lastInterstitialAt = 0;

    const savePrefix = () => `${user.actorId}::${gameId}::`;

    return async function handleLocalRpc(method: ClientToHostMethod, payload: unknown): Promise<unknown> {
        const p = (payload ?? {}) as Record<string, unknown>;
        switch (method) {
            case 'lifecycle.init': {
                const ctx: InitContext = {
                    sdkVersion: ARCADE_SDK_VERSION,
                    gameId,
                    releaseVersion,
                    user,
                    systemConfig,
                    launchParams: {
                        ...(search.get('seed') ? { seed: search.get('seed')! } : {}),
                        ...(search.get('challenge') ? { challengeId: search.get('challenge')! } : {}),
                        ...(search.get('room') ? { roomCode: search.get('room')! } : {}),
                    },
                };
                return ctx;
            }
            case 'lifecycle.loadingProgress':
            case 'lifecycle.loadingFinished':
            case 'lifecycle.gameplayStart':
            case 'lifecycle.gameplayStop':
            case 'lifecycle.ackHostState':
                return { ok: true };

            case 'account.requestUpgrade': {
                const prevActor = user.actorId;
                user = {
                    actorId: 'usr_local_dev_01',
                    isGuest: false,
                    displayName: 'Orbis Dev Player',
                    avatarUrl: null,
                };
                // Migrate guest saves for this gameId cleanly to upgraded user
                const oldPrefix = `${prevActor}::${gameId}::`;
                const newPrefix = `${user.actorId}::${gameId}::`;
                for (const [k, val] of Array.from(saves.entries())) {
                    if (k.startsWith(oldPrefix)) {
                        const slot = k.slice(oldPrefix.length);
                        saves.set(`${newPrefix}${slot}`, val);
                        saves.delete(k);
                    }
                }
                return user;
            }

            case 'storage.get': {
                const slot = String(p.slot ?? '');
                const rec = saves.get(`${savePrefix()}${slot}`);
                if (!rec) return null;
                const parsed: ArcadeSaveRecord = {
                    data: JSON.parse(rec.rawJson),
                    version: rec.version,
                    rev: rec.rev,
                    updatedAt: rec.updatedAt,
                };
                return parsed;
            }

            case 'storage.set': {
                const slot = String(p.slot ?? '').trim();
                if (!slot || slot.length > 64) {
                    throw new ArcadeError(RPC_ERROR_CODES.INVALID_ARGUMENT, 'Save slot must be 1..64 characters.');
                }
                const rawJson = JSON.stringify(p.data ?? null);
                const bytes = byteLengthUtf8(rawJson);
                if (bytes > STORAGE_MAX_SLOT_BYTES) {
                    throw new ArcadeError(RPC_ERROR_CODES.QUOTA_EXCEEDED, `Slot "${slot}" exceeds 512KB limit (${bytes} bytes).`);
                }
                const prefix = savePrefix();
                const key = `${prefix}${slot}`;
                let totalBytes = bytes;
                for (const [k, rec] of saves.entries()) {
                    if (k.startsWith(prefix) && k !== key) totalBytes += rec.bytes;
                }
                if (totalBytes > STORAGE_MAX_TOTAL_BYTES) {
                    throw new ArcadeError(RPC_ERROR_CODES.QUOTA_EXCEEDED, `Total game storage exceeds 5MB limit (${totalBytes} bytes).`);
                }
                const prev = saves.get(key);
                const rev = (prev?.rev ?? 0) + 1;
                const version = typeof p.version === 'number' ? p.version : (prev?.version ?? 1);
                saves.set(key, { rawJson, bytes, version, rev, updatedAt: new Date().toISOString() });
                return { rev };
            }

            case 'storage.remove': {
                const slot = String(p.slot ?? '');
                saves.delete(`${savePrefix()}${slot}`);
                return { ok: true };
            }

            case 'storage.listSlots': {
                const prefix = savePrefix();
                const out: ArcadeSaveSlotMeta[] = [];
                for (const [k, rec] of saves.entries()) {
                    if (k.startsWith(prefix)) {
                        out.push({
                            slot: k.slice(prefix.length),
                            bytes: rec.bytes,
                            version: rec.version,
                            rev: rec.rev,
                            updatedAt: rec.updatedAt,
                        });
                    }
                }
                return out;
            }

            case 'leaderboard.submit': {
                const boardKey = String(p.boardKey ?? 'default');
                const score = Number(p.score ?? 0);
                const meta = (p.meta ?? {}) as Record<string, unknown>;
                const bKey = `${gameId}::${boardKey}`;
                let board = boards.get(bKey);
                if (!board) {
                    board = new Map();
                    boards.set(bKey, board);
                }
                const existing = board.get(user.actorId);
                const updated = !existing || score > existing.score;
                const bestScore = updated ? score : existing.score;
                board.set(user.actorId, {
                    rank: 1,
                    actorId: user.actorId,
                    displayName: user.displayName,
                    avatarUrl: user.avatarUrl,
                    score: bestScore,
                    ...(typeof meta.displayValue === 'string' ? { displayValue: meta.displayValue } : {}),
                    ...(typeof meta.seed === 'string' ? { seed: meta.seed } : {}),
                    updatedAt: new Date().toISOString(),
                });
                const sorted = Array.from(board.values()).sort((a, b) => b.score - a.score);
                const rank = sorted.findIndex((e) => e.actorId === user.actorId) + 1;
                return { rank, bestScore, updated };
            }

            case 'leaderboard.listTop': {
                const boardKey = String(p.boardKey ?? 'default');
                const limit = Math.min(100, Math.max(1, Number(p.limit ?? 20)));
                const board = boards.get(`${gameId}::${boardKey}`);
                if (!board) return [];
                return Array.from(board.values())
                    .sort((a, b) => b.score - a.score)
                    .slice(0, limit)
                    .map((entry, i) => ({ ...entry, rank: i + 1 }));
            }

            case 'leaderboard.createChallengeLink': {
                const seed = encodeURIComponent(String(p.seed ?? '0'));
                const base = typeof window !== 'undefined' ? window.location.origin + window.location.pathname : 'https://play.orbisloom.com';
                return { url: `${base}?seed=${seed}` };
            }

            case 'ads.showInterstitial': {
                const now = Date.now();
                if (now - lastInterstitialAt < 60_000) {
                    const res: InterstitialAdResult = { shown: false, reason: 'cooldown' };
                    return res;
                }
                lastInterstitialAt = now;
                await new Promise((r) => setTimeout(r, adDelayMs));
                const res: InterstitialAdResult = { shown: true };
                return res;
            }

            case 'ads.showRewarded': {
                await new Promise((r) => setTimeout(r, adDelayMs));
                const res: RewardedAdResult = {
                    rewarded: true,
                    receiptToken: `rcpt_mock_${Date.now()}`,
                };
                return res;
            }

            case 'iap.listProducts':
                return products;

            case 'iap.purchase': {
                const skuId = String(p.skuId ?? '');
                entitlements.add(skuId);
                const res: PurchaseResult = {
                    status: 'completed',
                    orderId: `ord_mock_${Date.now()}`,
                    purchaseToken: `ptok_${skuId}_${Date.now()}`,
                };
                return res;
            }

            case 'iap.consume':
                return { ok: true };

            case 'iap.getEntitlements':
                return Array.from(entitlements);
        }
    };
}
