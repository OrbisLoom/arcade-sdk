import {
    ARCADE_CHANNEL,
    ARCADE_SDK_VERSION,
    ArcadeError,
    RPC_ERROR_CODES,
    STORAGE_MAX_SLOT_BYTES,
    type ArcadeProduct,
    type ArcadeSaveRecord,
    type ArcadeSaveSlotMeta,
    type ArcadeWireMessage,
    type HostToClientEvent,
    type InitContext,
    type InterstitialAdResult,
    type LaunchParams,
    type LeaderboardEntry,
    type LeaderboardSubmitMeta,
    type LeaderboardSubmitResult,
    type PlatformSystemConfig,
    type PlatformUser,
    type PurchaseResult,
    type RewardedAdResult,
    type RpcEventEnvelope,
    type RpcResponseEnvelope,
} from '../protocol';

/**
 * Host-side service delegates injected by PlayerShell (or by `arcade-cli` G5 gate runner).
 * Notice every game-scoped method receives `trustedGameId` bound by the Host — NEVER from the iframe!
 */
export interface ArcadeHostDelegates {
    onLoadingProgress?(progress01: number): void;
    onLoadingFinished?(): void;
    onGameplayStateChange?(playing: boolean): void;
    requestAccountUpgrade?(): Promise<PlatformUser>;

    storage: {
        get(trustedGameId: string, slot: string): Promise<ArcadeSaveRecord | null>;
        set(trustedGameId: string, slot: string, data: unknown, version: number): Promise<{ rev: number }>;
        remove(trustedGameId: string, slot: string): Promise<void>;
        listSlots(trustedGameId: string): Promise<ArcadeSaveSlotMeta[]>;
    };

    leaderboard?: {
        submit(trustedGameId: string, boardKey: string, score: number, meta?: LeaderboardSubmitMeta): Promise<LeaderboardSubmitResult>;
        listTop(trustedGameId: string, boardKey: string, limit: number): Promise<LeaderboardEntry[]>;
        createChallengeLink?(trustedGameId: string, params: { seed: string; title?: string }): Promise<{ url: string }>;
    };

    ads?: {
        showInterstitial(trustedGameId: string, placement: string): Promise<InterstitialAdResult>;
        showRewarded(trustedGameId: string, placement: string): Promise<RewardedAdResult>;
    };

    iap?: {
        listProducts(trustedGameId: string): Promise<ArcadeProduct[]>;
        purchase(trustedGameId: string, skuId: string): Promise<PurchaseResult>;
        consume(trustedGameId: string, purchaseToken: string): Promise<void>;
        getEntitlements(trustedGameId: string): Promise<string[]>;
    };
}

export interface CreateArcadeHostBridgeOptions {
    /** Trusted immutable game_id owned by the Host route (e.g. 'gm_coastal_demo' or slug). */
    readonly trustedGameId: string;
    readonly releaseVersion: string;
    /** Target sandbox iframe element or contentWindow. */
    readonly getIframeWindow: () => Window | null;
    /** Expected cross-origin sandbox origin (e.g. 'https://sandbox.example.com' or 'http://localhost:5191'). */
    readonly expectedSandboxOrigin: string;
    readonly initialUser: PlatformUser;
    readonly initialSystemConfig: PlatformSystemConfig;
    readonly launchParams?: LaunchParams;
    readonly delegates: ArcadeHostDelegates;
    readonly hostWindow?: Window;
}

export interface ArcadeHostBridge {
    readonly trustedGameId: string;
    isInitialized(): boolean;
    isLoadFinished(): boolean;
    isGameplayActive(): boolean;
    /** Send host.pause and optionally await client ACK within `ackTimeoutMs` ( returns RTT ms ). */
    pause(ackTimeoutMs?: number): Promise<number>;
    /** Send host.resume and optionally await client ACK within `ackTimeoutMs` ( returns RTT ms ). */
    resume(ackTimeoutMs?: number): Promise<number>;
    /** Broadcast updated platform-wide system preferences (e.g. global mute toggle) and await ACK. */
    updateSystemConfig(patch: Partial<PlatformSystemConfig>, ackTimeoutMs?: number): Promise<number>;
    updateUser(user: PlatformUser): void;
    notifyAudioUnlockGesture(): void;
    dispose(): void;
}

function byteLengthUtf8(s: string): number {
    return typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(s).byteLength : s.length * 2;
}

export function createArcadeHostBridge(options: CreateArcadeHostBridgeOptions): ArcadeHostBridge {
    const hostWin = options.hostWindow ?? (typeof window !== 'undefined' ? window : undefined);
    const { trustedGameId, releaseVersion, expectedSandboxOrigin, delegates } = options;

    let disposed = false;
    let initialized = false;
    let loadFinished = false;
    let gameplayActive = false;
    let user = options.initialUser;
    let systemConfig = options.initialSystemConfig;
    let seqCounter = 1;

    const pendingAcks = new Map<
        number,
        {
            startedAt: number;
            resolve: (rttMs: number) => void;
            reject: (err: Error) => void;
            timer: ReturnType<typeof setTimeout>;
        }
    >();

    const postToIframe = (msg: RpcResponseEnvelope | RpcEventEnvelope) => {
        const target = options.getIframeWindow();
        if (!target || disposed) return;
        target.postMessage(msg, expectedSandboxOrigin === '*' ? '*' : expectedSandboxOrigin);
    };

    const emitEventWithAck = (event: HostToClientEvent, payload: unknown, ackTimeoutMs = 1500): Promise<number> => {
        const seq = seqCounter++;
        const startedAt = performance.now();
        const envelope: RpcEventEnvelope = {
            channel: ARCADE_CHANNEL,
            kind: 'evt',
            event,
            seq,
            ...(payload !== undefined ? { payload } : {}),
        };
        if (!initialized) {
            postToIframe(envelope);
            return Promise.resolve(0);
        }
        return new Promise<number>((resolve, reject) => {
            const timer = setTimeout(() => {
                pendingAcks.delete(seq);
                reject(new ArcadeError(RPC_ERROR_CODES.TIMEOUT, `Iframe did not ACK "${event}" within ${ackTimeoutMs}ms.`));
            }, ackTimeoutMs);
            pendingAcks.set(seq, { startedAt, resolve, reject, timer });
            postToIframe(envelope);
        });
    };

    const handleRequest = async (method: string, rawPayload: unknown): Promise<unknown> => {
        const p = (rawPayload ?? {}) as Record<string, unknown>;
        switch (method) {
            case 'lifecycle.init': {
                initialized = true;
                const ctx: InitContext = {
                    sdkVersion: ARCADE_SDK_VERSION,
                    gameId: trustedGameId,
                    releaseVersion,
                    user,
                    systemConfig,
                    launchParams: options.launchParams ?? {},
                };
                return ctx;
            }
            case 'lifecycle.loadingProgress': {
                const prog = Math.max(0, Math.min(1, Number(p.progress ?? 0)));
                delegates.onLoadingProgress?.(prog);
                return { ok: true };
            }
            case 'lifecycle.loadingFinished': {
                loadFinished = true;
                delegates.onLoadingProgress?.(1);
                delegates.onLoadingFinished?.();
                return { ok: true };
            }
            case 'lifecycle.gameplayStart': {
                gameplayActive = true;
                delegates.onGameplayStateChange?.(true);
                return { ok: true };
            }
            case 'lifecycle.gameplayStop': {
                gameplayActive = false;
                delegates.onGameplayStateChange?.(false);
                return { ok: true };
            }
            case 'lifecycle.ackHostState': {
                const seq = Number(p.seq ?? 0);
                const waiter = pendingAcks.get(seq);
                if (waiter) {
                    clearTimeout(waiter.timer);
                    pendingAcks.delete(seq);
                    waiter.resolve(Math.max(0, performance.now() - waiter.startedAt));
                }
                return { ok: true };
            }
            case 'account.requestUpgrade': {
                if (!delegates.requestAccountUpgrade) return user;
                const nextUser = await delegates.requestAccountUpgrade();
                user = nextUser;
                return nextUser;
            }
            case 'storage.get': {
                const slot = String(p.slot ?? '').trim();
                if (!slot) throw new ArcadeError(RPC_ERROR_CODES.INVALID_ARGUMENT, 'Missing save slot name.');
                return delegates.storage.get(trustedGameId, slot);
            }
            case 'storage.set': {
                const slot = String(p.slot ?? '').trim();
                if (!slot || slot.length > 64) {
                    throw new ArcadeError(RPC_ERROR_CODES.INVALID_ARGUMENT, 'Invalid save slot name.');
                }
                const serialized = JSON.stringify(p.data ?? null);
                if (byteLengthUtf8(serialized) > STORAGE_MAX_SLOT_BYTES) {
                    throw new ArcadeError(RPC_ERROR_CODES.QUOTA_EXCEEDED, `Save slot "${slot}" exceeds 512KB limit.`);
                }
                const version = typeof p.version === 'number' ? p.version : 1;
                return delegates.storage.set(trustedGameId, slot, p.data ?? null, version);
            }
            case 'storage.remove': {
                const slot = String(p.slot ?? '').trim();
                await delegates.storage.remove(trustedGameId, slot);
                return { ok: true };
            }
            case 'storage.listSlots':
                return delegates.storage.listSlots(trustedGameId);

            case 'leaderboard.submit': {
                if (!delegates.leaderboard) return { rank: 1, bestScore: Number(p.score ?? 0), updated: false };
                return delegates.leaderboard.submit(
                    trustedGameId,
                    String(p.boardKey ?? 'default'),
                    Number(p.score ?? 0),
                    p.meta as LeaderboardSubmitMeta | undefined,
                );
            }
            case 'leaderboard.listTop': {
                if (!delegates.leaderboard) return [];
                return delegates.leaderboard.listTop(
                    trustedGameId,
                    String(p.boardKey ?? 'default'),
                    Math.min(100, Math.max(1, Number(p.limit ?? 20))),
                );
            }
            case 'leaderboard.createChallengeLink': {
                if (delegates.leaderboard?.createChallengeLink) {
                    return delegates.leaderboard.createChallengeLink(trustedGameId, {
                        seed: String(p.seed ?? '0'),
                        ...(typeof p.title === 'string' ? { title: p.title } : {}),
                    });
                }
                const origin = hostWin?.location?.origin ?? 'https://play.orbisloom.com';
                return { url: `${origin}/play/${encodeURIComponent(trustedGameId)}?seed=${encodeURIComponent(String(p.seed ?? '0'))}` };
            }

            case 'ads.showInterstitial': {
                if (!delegates.ads) return { shown: false, reason: 'no_fill' } satisfies InterstitialAdResult;
                // Automatically mute & pause the game while ad overlay runs
                const prevMuted = systemConfig.muted;
                void emitEventWithAck('host.pause', undefined, 500).catch(() => {});
                if (!prevMuted) {
                    void emitEventWithAck('host.systemConfigChanged', { ...systemConfig, muted: true }, 500).catch(() => {});
                }
                try {
                    return await delegates.ads.showInterstitial(trustedGameId, String(p.placement ?? 'interstitial'));
                } finally {
                    if (!prevMuted) {
                        void emitEventWithAck('host.systemConfigChanged', systemConfig, 500).catch(() => {});
                    }
                    void emitEventWithAck('host.resume', undefined, 500).catch(() => {});
                }
            }

            case 'ads.showRewarded': {
                if (!delegates.ads) return { rewarded: false } satisfies RewardedAdResult;
                const prevMuted = systemConfig.muted;
                void emitEventWithAck('host.pause', undefined, 500).catch(() => {});
                if (!prevMuted) {
                    void emitEventWithAck('host.systemConfigChanged', { ...systemConfig, muted: true }, 500).catch(() => {});
                }
                try {
                    return await delegates.ads.showRewarded(trustedGameId, String(p.placement ?? 'rewarded'));
                } finally {
                    if (!prevMuted) {
                        void emitEventWithAck('host.systemConfigChanged', systemConfig, 500).catch(() => {});
                    }
                    void emitEventWithAck('host.resume', undefined, 500).catch(() => {});
                }
            }

            case 'iap.listProducts':
                return delegates.iap ? delegates.iap.listProducts(trustedGameId) : [];
            case 'iap.purchase': {
                if (!delegates.iap) return { status: 'cancelled' } satisfies PurchaseResult;
                void emitEventWithAck('host.pause', undefined, 500).catch(() => {});
                try {
                    return await delegates.iap.purchase(trustedGameId, String(p.skuId ?? ''));
                } finally {
                    void emitEventWithAck('host.resume', undefined, 500).catch(() => {});
                }
            }
            case 'iap.consume':
                if (delegates.iap) await delegates.iap.consume(trustedGameId, String(p.purchaseToken ?? ''));
                return { ok: true };
            case 'iap.getEntitlements':
                return delegates.iap ? delegates.iap.getEntitlements(trustedGameId) : [];
            default:
                throw new ArcadeError(RPC_ERROR_CODES.INVALID_ARGUMENT, `Unknown RPC method "${method}".`);
        }
    };

    const onMessage = (ev: MessageEvent) => {
        if (disposed) return;
        const iframeWin = options.getIframeWindow();
        if (!iframeWin || ev.source !== iframeWin) return;
        if (expectedSandboxOrigin !== '*' && ev.origin !== expectedSandboxOrigin) return;

        const msg = ev.data as ArcadeWireMessage | undefined;
        if (!msg || typeof msg !== 'object' || msg.channel !== ARCADE_CHANNEL || msg.kind !== 'req') return;

        void (async () => {
            try {
                const result = await handleRequest(msg.method, msg.payload);
                postToIframe({
                    channel: ARCADE_CHANNEL,
                    kind: 'res',
                    id: msg.id,
                    ok: true,
                    payload: result,
                });
            } catch (err) {
                const code = err instanceof ArcadeError ? err.code : RPC_ERROR_CODES.HOST_REJECTED;
                const message = err instanceof Error ? err.message : String(err);
                postToIframe({
                    channel: ARCADE_CHANNEL,
                    kind: 'res',
                    id: msg.id,
                    ok: false,
                    error: { code, message },
                });
            }
        })();
    };

    hostWin?.addEventListener('message', onMessage);

    return {
        trustedGameId,
        isInitialized: () => initialized,
        isLoadFinished: () => loadFinished,
        isGameplayActive: () => gameplayActive,
        pause: (ackTimeoutMs = 500) => emitEventWithAck('host.pause', undefined, ackTimeoutMs),
        resume: (ackTimeoutMs = 500) => emitEventWithAck('host.resume', undefined, ackTimeoutMs),
        updateSystemConfig(patch: Partial<PlatformSystemConfig>, ackTimeoutMs = 500): Promise<number> {
            systemConfig = { ...systemConfig, ...patch };
            return emitEventWithAck('host.systemConfigChanged', systemConfig, ackTimeoutMs);
        },
        updateUser(nextUser: PlatformUser): void {
            user = nextUser;
            postToIframe({
                channel: ARCADE_CHANNEL,
                kind: 'evt',
                event: 'host.userChanged',
                payload: nextUser,
            });
        },
        notifyAudioUnlockGesture(): void {
            postToIframe({
                channel: ARCADE_CHANNEL,
                kind: 'evt',
                event: 'host.audioUnlockGesture',
            });
        },
        dispose(): void {
            if (disposed) return;
            disposed = true;
            hostWin?.removeEventListener('message', onMessage);
            for (const [, waiter] of pendingAcks) {
                clearTimeout(waiter.timer);
                waiter.reject(new ArcadeError(RPC_ERROR_CODES.DISPOSED, 'Host bridge disposed.'));
            }
            pendingAcks.clear();
        },
    };
}
