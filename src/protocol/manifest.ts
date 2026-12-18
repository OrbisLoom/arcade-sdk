import { ArcadeError, GATE_ERROR_CODES } from './errors';
import type { GameInputKind, GameManifest, GameOrientation, LeaderboardSpec, SharedVaultEntry } from './types';

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const VALID_ORIENTATIONS = new Set<GameOrientation>(['landscape', 'portrait', 'any']);
const VALID_INPUTS = new Set<GameInputKind>(['pointer', 'touch', 'keyboard', 'gamepad']);

function isPlainObject(v: unknown): v is Record<string, unknown> {
    return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isRelativeSafePath(p: unknown): p is string {
    if (typeof p !== 'string' || p.trim().length === 0) return false;
    if (p.startsWith('/') || p.startsWith('\\') || /^[a-zA-Z]:/.test(p)) return false;
    const parts = p.replace(/\\/g, '/').split('/');
    return !parts.some((seg) => seg === '..' || seg === '');
}

function validateI18nMap(raw: unknown, field: string, required: boolean): Record<string, string> | undefined {
    if (raw === undefined && !required) return undefined;
    if (!isPlainObject(raw)) {
        throw new ArcadeError(GATE_ERROR_CODES.MANIFEST_INVALID, `"${field}" must be a locale->string map.`);
    }
    const entries = Object.entries(raw);
    if (required && entries.length === 0) {
        throw new ArcadeError(GATE_ERROR_CODES.MANIFEST_INVALID, `"${field}" must contain at least one locale entry.`);
    }
    const out: Record<string, string> = {};
    for (const [k, v] of entries) {
        if (typeof v !== 'string' || v.trim().length === 0) {
            throw new ArcadeError(GATE_ERROR_CODES.MANIFEST_INVALID, `"${field}.${k}" must be a non-empty string.`);
        }
        out[k] = v.trim();
    }
    return out;
}

/**
 * Compare two SemVer versions (core major.minor.patch + pre-release).
 * Returns 1 if a > b, -1 if a < b, 0 if equal.
 */
export function compareSemVer(a: string, b: string): number {
    const parse = (v: string) => {
        const [core, pre] = v.split('+')[0].split('-', 2);
        const nums = core.split('.').map((n) => Number(n));
        return { nums, pre: pre ?? null };
    };
    const pa = parse(a);
    const pb = parse(b);
    for (let i = 0; i < 3; i++) {
        if (pa.nums[i] !== pb.nums[i]) return pa.nums[i] > pb.nums[i] ? 1 : -1;
    }
    if (pa.pre === pb.pre) return 0;
    if (pa.pre === null) return 1;
    if (pb.pre === null) return -1;
    return pa.pre.localeCompare(pb.pre);
}

/**
 * Zero-dependency strict runtime validator for `game.manifest.json`.
 * Throws `ArcadeError(E_MANIFEST_INVALID)` on any contract violation.
 */
export function parseGameManifest(raw: unknown): GameManifest {
    if (!isPlainObject(raw)) {
        throw new ArcadeError(GATE_ERROR_CODES.MANIFEST_INVALID, 'Manifest root must be a JSON object.');
    }
    if (raw.schemaVersion !== 1) {
        throw new ArcadeError(GATE_ERROR_CODES.MANIFEST_INVALID, `Unsupported schemaVersion "${String(raw.schemaVersion)}" (expected 1).`);
    }
    if (typeof raw.slug !== 'string' || !SLUG_RE.test(raw.slug) || raw.slug.length > 64) {
        throw new ArcadeError(GATE_ERROR_CODES.MANIFEST_INVALID, `"slug" must be lowercase kebab-case (1-64 chars), got "${String(raw.slug)}".`);
    }
    if (typeof raw.version !== 'string' || !SEMVER_RE.test(raw.version)) {
        throw new ArcadeError(GATE_ERROR_CODES.MANIFEST_INVALID, `"version" must be valid SemVer (e.g. "0.1.0"), got "${String(raw.version)}".`);
    }
    const title = validateI18nMap(raw.title, 'title', true)!;
    const summary = validateI18nMap(raw.summary, 'summary', false);

    if (typeof raw.category !== 'string' || raw.category.trim().length === 0) {
        throw new ArcadeError(GATE_ERROR_CODES.MANIFEST_INVALID, '"category" must be a non-empty string.');
    }
    if (!Array.isArray(raw.tags) || raw.tags.some((t) => typeof t !== 'string' || t.trim().length === 0)) {
        throw new ArcadeError(GATE_ERROR_CODES.MANIFEST_INVALID, '"tags" must be an array of non-empty strings.');
    }
    const entry = raw.entry === undefined ? 'index.html' : raw.entry;
    if (!isRelativeSafePath(entry) || !entry.endsWith('.html')) {
        throw new ArcadeError(GATE_ERROR_CODES.MANIFEST_INVALID, `"entry" must be a safe relative .html path, got "${String(entry)}".`);
    }
    if (typeof raw.sdkVersion !== 'string' || raw.sdkVersion.trim().length === 0) {
        throw new ArcadeError(GATE_ERROR_CODES.MANIFEST_INVALID, '"sdkVersion" must be declared (e.g. "^1.0.0").');
    }
    if (typeof raw.orientation !== 'string' || !VALID_ORIENTATIONS.has(raw.orientation as GameOrientation)) {
        throw new ArcadeError(GATE_ERROR_CODES.MANIFEST_INVALID, `"orientation" must be landscape | portrait | any, got "${String(raw.orientation)}".`);
    }
    if (
        !Array.isArray(raw.inputs) ||
        raw.inputs.length === 0 ||
        raw.inputs.some((i) => typeof i !== 'string' || !VALID_INPUTS.has(i as GameInputKind))
    ) {
        throw new ArcadeError(GATE_ERROR_CODES.MANIFEST_INVALID, '"inputs" must be a non-empty array of pointer | touch | keyboard | gamepad.');
    }
    if (!isPlainObject(raw.media) || !isRelativeSafePath(raw.media.cover)) {
        throw new ArcadeError(GATE_ERROR_CODES.MANIFEST_INVALID, '"media.cover" must be a safe relative file path.');
    }
    if (raw.media.previewVideo !== undefined && !isRelativeSafePath(raw.media.previewVideo)) {
        throw new ArcadeError(GATE_ERROR_CODES.MANIFEST_INVALID, '"media.previewVideo" must be a safe relative file path when provided.');
    }

    let sharedVault: SharedVaultEntry[] | undefined;
    if (raw.sharedVault !== undefined) {
        if (!Array.isArray(raw.sharedVault)) {
            throw new ArcadeError(GATE_ERROR_CODES.MANIFEST_INVALID, '"sharedVault" must be an array.');
        }
        sharedVault = raw.sharedVault.map((item, idx) => {
            if (!isPlainObject(item) || !isRelativeSafePath(item.mountPath) || typeof item.sha256 !== 'string' || !SHA256_RE.test(item.sha256)) {
                throw new ArcadeError(
                    GATE_ERROR_CODES.MANIFEST_INVALID,
                    `"sharedVault[${idx}]" requires safe relative mountPath and 64-hex sha256.`,
                );
            }
            return {
                mountPath: item.mountPath.replace(/\\/g, '/'),
                sha256: item.sha256,
                ...(typeof item.bytes === 'number' ? { bytes: item.bytes } : {}),
            };
        });
    }

    let leaderboards: LeaderboardSpec[] | undefined;
    if (raw.leaderboards !== undefined) {
        if (!Array.isArray(raw.leaderboards)) {
            throw new ArcadeError(GATE_ERROR_CODES.MANIFEST_INVALID, '"leaderboards" must be an array.');
        }
        leaderboards = raw.leaderboards.map((lb, idx) => {
            if (
                !isPlainObject(lb) ||
                typeof lb.key !== 'string' ||
                !SLUG_RE.test(lb.key) ||
                (lb.sort !== 'asc' && lb.sort !== 'desc') ||
                typeof lb.label !== 'string' ||
                lb.label.trim().length === 0
            ) {
                throw new ArcadeError(GATE_ERROR_CODES.MANIFEST_INVALID, `"leaderboards[${idx}]" requires kebab-case key, sort ('asc'|'desc'), and label.`);
            }
            return { key: lb.key, sort: lb.sort, label: lb.label.trim() };
        });
    }

    return {
        schemaVersion: 1,
        slug: raw.slug,
        version: raw.version,
        title,
        ...(summary ? { summary } : {}),
        category: raw.category.trim(),
        tags: raw.tags.map((t) => String(t).trim()),
        entry: entry.replace(/\\/g, '/'),
        sdkVersion: raw.sdkVersion.trim(),
        orientation: raw.orientation as GameOrientation,
        inputs: Array.from(new Set(raw.inputs as GameInputKind[])),
        wasmThreads: Boolean(raw.wasmThreads),
        legacyStorageSandbox: Boolean(raw.legacyStorageSandbox),
        media: {
            cover: raw.media.cover.replace(/\\/g, '/'),
            ...(typeof raw.media.previewVideo === 'string' ? { previewVideo: raw.media.previewVideo.replace(/\\/g, '/') } : {}),
        },
        ...(sharedVault ? { sharedVault } : {}),
        ...(leaderboards ? { leaderboards } : {}),
    };
}
