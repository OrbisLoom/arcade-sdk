/**
 * Canonical error codes for @orbisloom/arcade-sdk RPC & G1-G8 Release Gates.
 */
export const GATE_ERROR_CODES = {
    MANIFEST_INVALID: 'E_MANIFEST_INVALID',
    VERSION_IMMUTABLE: 'E_VERSION_IMMUTABLE',
    ABSOLUTE_PATH: 'E_ABSOLUTE_PATH',
    BUNDLE_OVER_BUDGET: 'E_BUNDLE_OVER_BUDGET',
    FORBIDDEN_ARTIFACT: 'E_FORBIDDEN_ARTIFACT',
    RAW_STORAGE_FORBIDDEN: 'E_RAW_STORAGE_FORBIDDEN',
    UNAUTHORIZED_EGRESS: 'E_UNAUTHORIZED_EGRESS',
    SDK_INIT_TIMEOUT: 'E_SDK_INIT_TIMEOUT',
    LOAD_FINISH_TIMEOUT: 'E_LOAD_FINISH_TIMEOUT',
    PAUSE_MUTE_UNRESPONSIVE: 'E_PAUSE_MUTE_UNRESPONSIVE',
    RUNTIME_EXCEPTION: 'E_RUNTIME_EXCEPTION',
    BLANK_FRAME: 'E_BLANK_FRAME',
    MAIN_THREAD_FREEZE: 'E_MAIN_THREAD_FREEZE',
    VIEWPORT_OVERFLOW: 'E_VIEWPORT_OVERFLOW',
    DUPLICATE_VAULT_ASSET: 'E_DUPLICATE_VAULT_ASSET',
    PROMO_MEDIA_INVALID: 'E_PROMO_MEDIA_INVALID',
} as const;

export type GateErrorCode = (typeof GATE_ERROR_CODES)[keyof typeof GATE_ERROR_CODES];

export const RPC_ERROR_CODES = {
    TIMEOUT: 'E_RPC_TIMEOUT',
    NOT_INITIALIZED: 'E_NOT_INITIALIZED',
    DISPOSED: 'E_SDK_DISPOSED',
    ORIGIN_DENIED: 'E_ORIGIN_DENIED',
    QUOTA_EXCEEDED: 'E_STORAGE_QUOTA_EXCEEDED',
    INVALID_ARGUMENT: 'E_INVALID_ARGUMENT',
    HOST_REJECTED: 'E_HOST_REJECTED',
} as const;

export type RpcErrorCode = (typeof RPC_ERROR_CODES)[keyof typeof RPC_ERROR_CODES];

export class ArcadeError extends Error {
    readonly code: string;
    readonly details?: unknown;

    constructor(code: string, message: string, details?: unknown) {
        super(`[${code}] ${message}`);
        this.name = 'ArcadeError';
        this.code = code;
        this.details = details;
    }
}
