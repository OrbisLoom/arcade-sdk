import { createLocalMockHandler, type LocalMockOptions } from '../mock/localMockBridge';
import {
    ARCADE_CHANNEL,
    ArcadeError,
    RPC_ERROR_CODES,
    type ArcadeProduct,
    type ArcadeSaveRecord,
    type ArcadeSaveSlotMeta,
    type ArcadeWireMessage,
    type ClientToHostMethod,
    type InitContext,
    type InterstitialAdResult,
    type LeaderboardEntry,
    type LeaderboardSubmitMeta,
    type LeaderboardSubmitResult,
    type PlatformSystemConfig,
    type PlatformUser,
    type PurchaseResult,
    type RewardedAdResult,
    type RpcRequestEnvelope,
} from '../protocol';

export interface OrbisArcadeClient {
    init(): Promise<InitContext>;
    isEmbedded(): boolean;
    loadingProgress(progress01: number): void;
    loadingFinished(): void;
    gameplayStart(): void;
    gameplayStop(): void;
    onPause(handler: () => void): () => void;
    onResume(handler: () => void): () => void;
    onAudioUnlockGesture(handler: () => void): () => void;

    getUser(): PlatformUser;
    getSystemConfig(): PlatformSystemConfig;
    onSystemConfigChange(handler: (cfg: PlatformSystemConfig) => void): () => void;
    requestAccountUpgrade(): Promise<PlatformUser>;

    readonly storage: {
        get<T = unknown>(slot: string): Promise<ArcadeSaveRecord<T> | null>;
        set<T = unknown>(slot: string, data: T, opts?: { version?: number }): Promise<{ rev: number }>;
        remove(slot: string): Promise<void>;
        listSlots(): Promise<ArcadeSaveSlotMeta[]>;
    };

    readonly leaderboard: {
        submit(boardKey: string, score: number, meta?: LeaderboardSubmitMeta): Promise<LeaderboardSubmitResult>;
        listTop(boardKey: string, limit?: number): Promise<LeaderboardEntry[]>;
        createChallengeLink(params: { seed: string; title?: string }): Promise<{ url: string }>;
    };

    readonly ads: {
        showInterstitial(placement: string): Promise<InterstitialAdResult>;
        showRewarded(placement: string): Promise<RewardedAdResult>;
    };

    readonly iap: {
        listProducts(): Promise<ArcadeProduct[]>;
        purchase(skuId: string): Promise<PurchaseResult>;
        consume(purchaseToken: string): Promise<void>;
        getEntitlements(): Promise<string[]>;
    };

    destroy(): void;
}

export interface CreateArcadeOptions extends LocalMockOptions {
    /**
     * Allowed parent host origins when running inside an iframe.
     * Defaults to `https://play.orbisloom.com`, `https://orbisloom.com`, and local dev `http://localhost:*` / `http://127.0.0.1:*`.
     */
    readonly allowedHostOrigins?: readonly string[];
    /** Handshake timeout before falling back (default `2500` ms when embedded, `0` ms when standalone). */
    readonly handshakeTimeoutMs?: number;
    /** Default RPC timeout in ms (default `10000`). */
    readonly rpcTimeoutMs?: number;
    /** Explicit window override for deterministic unit testing. */
    readonly targetWindow?: Window;
}

const DEFAULT_HOST_ORIGIN_PATTERNS = [
    /^https:\/\/play\.orbisloom\.com$/,
    /^https:\/\/orbisloom\.com$/,
    /^http:\/\/localhost(?::\d+)?$/,
    /^http:\/\/127\.0\.0\.1(?::\d+)?$/,
];

function isAllowedHostOrigin(origin: string, custom?: readonly string[]): boolean {
    if (custom && custom.length > 0) {
        return custom.includes(origin) || custom.includes('*');
    }
    return DEFAULT_HOST_ORIGIN_PATTERNS.some((re) => re.test(origin));
}

export function createArcade(options: CreateArcadeOptions = {}): OrbisArcadeClient {
    const win = options.targetWindow ?? (typeof window !== 'undefined' ? window : undefined);
    const embedded = Boolean(win && win.parent && win.parent !== win);

    const rpcTimeoutMs = options.rpcTimeoutMs ?? 10_000;
    const handshakeTimeoutMs = options.handshakeTimeoutMs ?? 2_500;

    let disposed = false;
    let initPromise: Promise<InitContext> | null = null;
    let lockedHostOrigin: string | null = null;
    let useLocalMock = !embedded;
    const localMock = createLocalMockHandler(options);

    let currentContext: InitContext | null = null;
    let nextId = 1;
    const pending = new Map<
        number,
        {
            resolve: (val: unknown) => void;
            reject: (err: Error) => void;
            timer: ReturnType<typeof setTimeout>;
        }
    >();

    const pauseHandlers = new Set<() => void>();
    const resumeHandlers = new Set<() => void>();
    const configHandlers = new Set<(cfg: PlatformSystemConfig) => void>();
    const unlockHandlers = new Set<() => void>();

    const sendRaw = (msg: RpcRequestEnvelope, targetOrigin: string) => {
        if (!win || !win.parent) return;
        win.parent.postMessage(msg, targetOrigin);
    };

    const callRpc = <T>(method: ClientToHostMethod, payload?: unknown, customTimeoutMs?: number): Promise<T> => {
        if (disposed) {
            return Promise.reject(new ArcadeError(RPC_ERROR_CODES.DISPOSED, 'Arcade client has been destroyed.'));
        }
        if (useLocalMock) {
            return localMock(method, payload) as Promise<T>;
        }
        const id = nextId++;
        const timeout = customTimeoutMs ?? rpcTimeoutMs;
        const envelope: RpcRequestEnvelope = {
            channel: ARCADE_CHANNEL,
            kind: 'req',
            id,
            method,
            ...(payload !== undefined ? { payload } : {}),
        };
        // During initial handshake before lockedHostOrigin is known, send handshake (zero sensitive user data)
        // to '*' and lock immediately upon verifying the response's `event.origin` against allowlist.
        const targetOrigin = lockedHostOrigin ?? '*';
        return new Promise<T>((resolve, reject) => {
            const timer = setTimeout(() => {
                pending.delete(id);
                reject(new ArcadeError(RPC_ERROR_CODES.TIMEOUT, `RPC "${method}" timed out after ${timeout}ms.`));
            }, timeout);
            pending.set(id, {
                resolve: resolve as (val: unknown) => void,
                reject,
                timer,
            });
            sendRaw(envelope, targetOrigin);
        });
    };

    const onWindowMessage = (ev: MessageEvent) => {
        if (disposed || !win) return;
        if (ev.source !== win.parent) return;
        const data = ev.data as ArcadeWireMessage | undefined;
        if (!data || typeof data !== 'object' || data.channel !== ARCADE_CHANNEL) return;

        if (!isAllowedHostOrigin(ev.origin, options.allowedHostOrigins)) {
            return;
        }
        if (lockedHostOrigin && ev.origin !== lockedHostOrigin) {
            return;
        }
        if (!lockedHostOrigin) {
            lockedHostOrigin = ev.origin;
        }

        if (data.kind === 'res') {
            const entry = pending.get(data.id);
            if (!entry) return;
            clearTimeout(entry.timer);
            pending.delete(data.id);
            if (data.ok) {
                entry.resolve(data.payload);
            } else {
                entry.reject(
                    new ArcadeError(
                        data.error?.code ?? RPC_ERROR_CODES.HOST_REJECTED,
                        data.error?.message ?? 'Host rejected RPC request.',
                    ),
                );
            }
            return;
        }

        if (data.kind === 'evt') {
            switch (data.event) {
                case 'host.pause': {
                    for (const fn of pauseHandlers) {
                        try {
                            fn();
                        } catch (err) {
                            console.error('[arcade-sdk] onPause handler error:', err);
                        }
                    }
                    void callRpc('lifecycle.ackHostState', { event: 'host.pause', seq: data.seq ?? 0 }).catch(() => {});
                    break;
                }
                case 'host.resume': {
                    for (const fn of resumeHandlers) {
                        try {
                            fn();
                        } catch (err) {
                            console.error('[arcade-sdk] onResume handler error:', err);
                        }
                    }
                    void callRpc('lifecycle.ackHostState', { event: 'host.resume', seq: data.seq ?? 0 }).catch(() => {});
                    break;
                }
                case 'host.systemConfigChanged': {
                    const nextCfg = data.payload as PlatformSystemConfig;
                    if (currentContext && nextCfg) {
                        currentContext = { ...currentContext, systemConfig: nextCfg };
                    }
                    for (const fn of configHandlers) {
                        try {
                            fn(nextCfg);
                        } catch (err) {
                            console.error('[arcade-sdk] onSystemConfigChange handler error:', err);
                        }
                    }
                    void callRpc('lifecycle.ackHostState', {
                        event: 'host.systemConfigChanged',
                        seq: data.seq ?? 0,
                        muted: nextCfg?.muted,
                    }).catch(() => {});
                    break;
                }
                case 'host.userChanged': {
                    const nextUser = data.payload as PlatformUser;
                    if (currentContext && nextUser) {
                        currentContext = { ...currentContext, user: nextUser };
                    }
                    break;
                }
                case 'host.audioUnlockGesture': {
                    for (const fn of unlockHandlers) fn();
                    break;
                }
            }
        }
    };

    if (embedded && win) {
        win.addEventListener('message', onWindowMessage);
    }

    const requireInit = (): InitContext => {
        if (!currentContext) {
            throw new ArcadeError(RPC_ERROR_CODES.NOT_INITIALIZED, 'Call `await arcade.init()` before reading context.');
        }
        return currentContext;
    };

    return {
        init(): Promise<InitContext> {
            if (initPromise) return initPromise;
            initPromise = (async () => {
                if (!useLocalMock) {
                    try {
                        const ctx = await callRpc<InitContext>('lifecycle.init', undefined, handshakeTimeoutMs);
                        currentContext = ctx;
                        return ctx;
                    } catch {
                        // Graceful fallback when embedded inside a local preview tool that doesn't host ArcadeHostBridge
                        useLocalMock = true;
                    }
                }
                const mockCtx = (await localMock('lifecycle.init', undefined)) as InitContext;
                currentContext = mockCtx;
                return mockCtx;
            })();
            return initPromise;
        },

        isEmbedded(): boolean {
            return embedded && !useLocalMock;
        },

        loadingProgress(progress01: number): void {
            const clamped = Math.max(0, Math.min(1, Number.isFinite(progress01) ? progress01 : 0));
            void callRpc('lifecycle.loadingProgress', { progress: clamped }).catch(() => {});
        },

        loadingFinished(): void {
            void callRpc('lifecycle.loadingFinished', { ts: Date.now() }).catch(() => {});
        },

        gameplayStart(): void {
            void callRpc('lifecycle.gameplayStart').catch(() => {});
        },

        gameplayStop(): void {
            void callRpc('lifecycle.gameplayStop').catch(() => {});
        },

        onPause(handler: () => void): () => void {
            pauseHandlers.add(handler);
            return () => pauseHandlers.delete(handler);
        },

        onResume(handler: () => void): () => void {
            resumeHandlers.add(handler);
            return () => resumeHandlers.delete(handler);
        },

        onAudioUnlockGesture(handler: () => void): () => void {
            unlockHandlers.add(handler);
            return () => unlockHandlers.delete(handler);
        },

        getUser(): PlatformUser {
            return requireInit().user;
        },

        getSystemConfig(): PlatformSystemConfig {
            return requireInit().systemConfig;
        },

        onSystemConfigChange(handler: (cfg: PlatformSystemConfig) => void): () => void {
            configHandlers.add(handler);
            return () => configHandlers.delete(handler);
        },

        async requestAccountUpgrade(): Promise<PlatformUser> {
            const upgraded = await callRpc<PlatformUser>('account.requestUpgrade', undefined, 300_000);
            if (currentContext) {
                currentContext = { ...currentContext, user: upgraded };
            }
            return upgraded;
        },

        storage: {
            get<T = unknown>(slot: string): Promise<ArcadeSaveRecord<T> | null> {
                return callRpc<ArcadeSaveRecord<T> | null>('storage.get', { slot });
            },
            set<T = unknown>(slot: string, data: T, opts?: { version?: number }): Promise<{ rev: number }> {
                return callRpc<{ rev: number }>('storage.set', { slot, data, version: opts?.version ?? 1 });
            },
            async remove(slot: string): Promise<void> {
                await callRpc('storage.remove', { slot });
            },
            listSlots(): Promise<ArcadeSaveSlotMeta[]> {
                return callRpc<ArcadeSaveSlotMeta[]>('storage.listSlots');
            },
        },

        leaderboard: {
            submit(boardKey: string, score: number, meta?: LeaderboardSubmitMeta): Promise<LeaderboardSubmitResult> {
                return callRpc<LeaderboardSubmitResult>('leaderboard.submit', { boardKey, score, meta });
            },
            listTop(boardKey: string, limit = 20): Promise<LeaderboardEntry[]> {
                return callRpc<LeaderboardEntry[]>('leaderboard.listTop', { boardKey, limit });
            },
            createChallengeLink(params: { seed: string; title?: string }): Promise<{ url: string }> {
                return callRpc<{ url: string }>('leaderboard.createChallengeLink', params);
            },
        },

        ads: {
            showInterstitial(placement: string): Promise<InterstitialAdResult> {
                return callRpc<InterstitialAdResult>('ads.showInterstitial', { placement }, 300_000);
            },
            showRewarded(placement: string): Promise<RewardedAdResult> {
                return callRpc<RewardedAdResult>('ads.showRewarded', { placement }, 300_000);
            },
        },

        iap: {
            listProducts(): Promise<ArcadeProduct[]> {
                return callRpc<ArcadeProduct[]>('iap.listProducts');
            },
            purchase(skuId: string): Promise<PurchaseResult> {
                return callRpc<PurchaseResult>('iap.purchase', { skuId }, 300_000);
            },
            async consume(purchaseToken: string): Promise<void> {
                await callRpc('iap.consume', { purchaseToken });
            },
            getEntitlements(): Promise<string[]> {
                return callRpc<string[]>('iap.getEntitlements');
            },
        },

        destroy(): void {
            if (disposed) return;
            disposed = true;
            if (embedded && win) {
                win.removeEventListener('message', onWindowMessage);
            }
            for (const [, p] of pending) {
                clearTimeout(p.timer);
                p.reject(new ArcadeError(RPC_ERROR_CODES.DISPOSED, 'Arcade client disposed.'));
            }
            pending.clear();
            pauseHandlers.clear();
            resumeHandlers.clear();
            configHandlers.clear();
            unlockHandlers.clear();
        },
    };
}
