import type { GateErrorCode } from './errors';

export const ARCADE_CHANNEL = 'orbis-arcade/v1' as const;
export const ARCADE_SDK_VERSION = '1.0' as const;

/** Storage quota limits per game_id */
export const STORAGE_MAX_SLOT_BYTES = 512 * 1024; // 512 KB per slot
export const STORAGE_MAX_TOTAL_BYTES = 5 * 1024 * 1024; // 5 MB total per (actor, game)

export type DeviceType = 'desktop' | 'mobile' | 'tablet';
export type QualityTier = 'low' | 'medium' | 'high';
export type GameOrientation = 'landscape' | 'portrait' | 'any';
export type GameInputKind = 'pointer' | 'touch' | 'keyboard' | 'gamepad';

export interface SafeAreaInsets {
    readonly top: number;
    readonly right: number;
    readonly bottom: number;
    readonly left: number;
}

/**
 * Level 1 (Platform-Global): Shared identity across all games on play.orbisloom.com.
 */
export interface PlatformUser {
    readonly actorId: string;
    readonly isGuest: boolean;
    readonly displayName: string;
    readonly avatarUrl: string | null;
}

/**
 * Level 1 (Platform-Global): Shared system preferences managed exclusively by the Host Shell.
 */
export interface PlatformSystemConfig {
    readonly locale: string;
    readonly muted: boolean;
    readonly masterVolume: number;
    readonly qualityTier: QualityTier;
    readonly deviceType: DeviceType;
    readonly safeAreaInsets: SafeAreaInsets;
}

export interface LaunchParams {
    readonly seed?: string;
    readonly challengeId?: string;
    readonly roomCode?: string;
}

export interface InitContext {
    readonly sdkVersion: typeof ARCADE_SDK_VERSION;
    readonly gameId: string;
    readonly releaseVersion: string;
    readonly user: PlatformUser;
    readonly systemConfig: PlatformSystemConfig;
    readonly launchParams: LaunchParams;
}

/**
 * Level 2 (Game-Scoped): Partitioned strictly by (actorId, trusted host gameId, slot).
 */
export interface ArcadeSaveRecord<T = unknown> {
    readonly data: T;
    readonly version: number;
    readonly rev: number;
    readonly updatedAt: string;
}

export interface ArcadeSaveSlotMeta {
    readonly slot: string;
    readonly bytes: number;
    readonly version: number;
    readonly rev: number;
    readonly updatedAt: string;
}

export interface LeaderboardSubmitMeta {
    readonly seed?: string;
    readonly replayBase64?: string;
    readonly displayValue?: string;
}

export interface LeaderboardSubmitResult {
    readonly rank: number;
    readonly bestScore: number;
    readonly updated: boolean;
}

export interface LeaderboardEntry {
    readonly rank: number;
    readonly actorId: string;
    readonly displayName: string;
    readonly avatarUrl: string | null;
    readonly score: number;
    readonly displayValue?: string;
    readonly seed?: string;
    readonly updatedAt: string;
}

export interface InterstitialAdResult {
    readonly shown: boolean;
    readonly reason?: 'cooldown' | 'no_fill' | 'ad_free';
}

export interface RewardedAdResult {
    readonly rewarded: boolean;
    readonly receiptToken?: string;
}

export interface ArcadeProduct {
    readonly skuId: string;
    readonly title: string;
    readonly description: string;
    readonly priceCents: number;
    readonly currency: string;
    readonly kind: 'consumable' | 'permanent';
}

export interface PurchaseResult {
    readonly status: 'completed' | 'cancelled';
    readonly orderId?: string;
    readonly purchaseToken?: string;
}

/**
 * Standard game.manifest.json contract for all games distributed on OrbisLoom Play.
 */
export interface SharedVaultEntry {
    readonly mountPath: string;
    readonly sha256: string;
    readonly bytes?: number;
}

export interface LeaderboardSpec {
    readonly key: string;
    readonly sort: 'desc' | 'asc';
    readonly label: string;
}

export interface GameManifest {
    readonly schemaVersion: 1;
    readonly slug: string;
    readonly version: string;
    readonly title: Record<string, string>;
    readonly summary?: Record<string, string>;
    readonly category: string;
    readonly tags: readonly string[];
    readonly entry: string;
    readonly sdkVersion: string;
    readonly orientation: GameOrientation;
    readonly inputs: readonly GameInputKind[];
    readonly wasmThreads?: boolean;
    readonly legacyStorageSandbox?: boolean;
    readonly media: {
        readonly cover: string;
        readonly previewVideo?: string;
    };
    readonly sharedVault?: readonly SharedVaultEntry[];
    readonly leaderboards?: readonly LeaderboardSpec[];
}

/**
 * Release Gate (G1-G8) structured verification report.
 */
export type GateId = 'G1' | 'G2' | 'G3' | 'G4' | 'G5' | 'G6' | 'G7' | 'G8';

export interface GateViolation {
    readonly gate: GateId;
    readonly code: GateErrorCode;
    readonly message: string;
    readonly file?: string;
}

export interface GateCheckSummary {
    readonly gate: GateId;
    readonly name: string;
    readonly passed: boolean;
    readonly durationMs: number;
    readonly detail?: string;
}

export interface GateReport {
    readonly passed: boolean;
    readonly slug: string;
    readonly version: string;
    readonly checkedAt: string;
    readonly bundleBytes: number;
    readonly initialBytes: number;
    readonly sharedVaultCount: number;
    readonly gates: readonly GateCheckSummary[];
    readonly violations: readonly GateViolation[];
}

/**
 * Wire protocol envelopes over window.postMessage ('orbis-arcade/v1').
 */
export type ClientToHostMethod =
    | 'lifecycle.init'
    | 'lifecycle.loadingProgress'
    | 'lifecycle.loadingFinished'
    | 'lifecycle.gameplayStart'
    | 'lifecycle.gameplayStop'
    | 'lifecycle.ackHostState'
    | 'account.requestUpgrade'
    | 'storage.get'
    | 'storage.set'
    | 'storage.remove'
    | 'storage.listSlots'
    | 'leaderboard.submit'
    | 'leaderboard.listTop'
    | 'leaderboard.createChallengeLink'
    | 'ads.showInterstitial'
    | 'ads.showRewarded'
    | 'iap.listProducts'
    | 'iap.purchase'
    | 'iap.consume'
    | 'iap.getEntitlements';

export type HostToClientEvent =
    | 'host.pause'
    | 'host.resume'
    | 'host.systemConfigChanged'
    | 'host.userChanged'
    | 'host.audioUnlockGesture';

export interface RpcRequestEnvelope {
    readonly channel: typeof ARCADE_CHANNEL;
    readonly kind: 'req';
    readonly id: number;
    readonly method: ClientToHostMethod;
    readonly payload?: unknown;
}

export interface RpcResponseEnvelope {
    readonly channel: typeof ARCADE_CHANNEL;
    readonly kind: 'res';
    readonly id: number;
    readonly ok: boolean;
    readonly payload?: unknown;
    readonly error?: { readonly code: string; readonly message: string };
}

export interface RpcEventEnvelope {
    readonly channel: typeof ARCADE_CHANNEL;
    readonly kind: 'evt';
    readonly event: HostToClientEvent;
    readonly seq?: number;
    readonly payload?: unknown;
}

export type ArcadeWireMessage = RpcRequestEnvelope | RpcResponseEnvelope | RpcEventEnvelope;
