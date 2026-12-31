import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import {
    ArcadeError,
    compareSemVer,
    GATE_ERROR_CODES,
    parseGameManifest,
    type GameManifest,
    type GateCheckSummary,
    type GateViolation,
} from '../../src/protocol';

export const BUDGET_INITIAL_COMPRESSED_BYTES = 50 * 1024 * 1024; // 50 MB gzipped code/WASM
export const BUDGET_TOTAL_PRIVATE_BYTES = 150 * 1024 * 1024; // 150 MB uncompressed private bundle
export const BUDGET_COVER_BYTES = 2 * 1024 * 1024; // 2 MB cover image
export const BUDGET_PREVIEW_VIDEO_BYTES = 10 * 1024 * 1024; // 10 MB preview video

export interface VaultCatalogLike {
    readonly entries?: Record<string, { readonly sha256: string; readonly bytes: number }>;
}

export interface StaticGateOptions {
    readonly bundleDir: string;
    readonly previousVersion?: string;
    readonly vaultCatalogPath?: string;
}

export interface StaticGateResult {
    readonly manifest: GameManifest | null;
    readonly bundleBytes: number;
    readonly initialBytes: number;
    readonly sharedVaultCount: number;
    readonly gates: GateCheckSummary[];
    readonly violations: GateViolation[];
}

function walkAllFiles(dir: string, out: string[] = []): string[] {
    if (!fs.existsSync(dir)) return out;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
            walkAllFiles(full, out);
        } else if (ent.isFile()) {
            out.push(full);
        }
    }
    return out;
}

function sha256File(filePath: string): string {
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function toPosix(p: string): string {
    return p.replace(/\\/g, '/');
}

export function runStaticGates(opts: StaticGateOptions): StaticGateResult {
    const violations: GateViolation[] = [];
    const gates: GateCheckSummary[] = [];

    // ── G1: Manifest & SemVer Immutability Gate ──
    const g1Start = performance.now();
    let manifest: GameManifest | null = null;
    const manifestPath = path.join(opts.bundleDir, 'game.manifest.json');
    if (!fs.existsSync(manifestPath)) {
        violations.push({
            gate: 'G1',
            code: GATE_ERROR_CODES.MANIFEST_INVALID,
            file: 'game.manifest.json',
            message: 'Missing required game.manifest.json at bundle root.',
        });
    } else {
        try {
            const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
            manifest = parseGameManifest(raw);
            const entryAbs = path.join(opts.bundleDir, manifest.entry);
            if (!fs.existsSync(entryAbs)) {
                violations.push({
                    gate: 'G1',
                    code: GATE_ERROR_CODES.MANIFEST_INVALID,
                    file: manifest.entry,
                    message: `Declared entry HTML "${manifest.entry}" does not exist in bundle.`,
                });
            }
            if (opts.previousVersion && compareSemVer(manifest.version, opts.previousVersion) <= 0) {
                violations.push({
                    gate: 'G1',
                    code: GATE_ERROR_CODES.VERSION_IMMUTABLE,
                    file: 'game.manifest.json',
                    message: `Release version "${manifest.version}" must be strictly greater than existing version "${opts.previousVersion}".`,
                });
            }
        } catch (err) {
            const code = err instanceof ArcadeError ? (err.code as typeof GATE_ERROR_CODES.MANIFEST_INVALID) : GATE_ERROR_CODES.MANIFEST_INVALID;
            violations.push({
                gate: 'G1',
                code,
                file: 'game.manifest.json',
                message: err instanceof Error ? err.message : String(err),
            });
        }
    }
    const g1Failed = violations.some((v) => v.gate === 'G1');
    gates.push({
        gate: 'G1',
        name: 'Manifest Schema & Immutable SemVer',
        passed: !g1Failed,
        durationMs: Math.round(performance.now() - g1Start),
        detail: manifest ? `${manifest.slug}@${manifest.version}` : 'manifest invalid',
    });

    // ── G2: Bundle Budget, Forbidden Artifacts & Relative Path Hygiene ──
    const g2Start = performance.now();
    const allFiles = walkAllFiles(opts.bundleDir);
    let bundleBytes = 0;
    let initialBytes = 0;

    for (const abs of allFiles) {
        const rel = toPosix(path.relative(opts.bundleDir, abs));
        const base = path.basename(abs);
        const size = fs.statSync(abs).size;
        bundleBytes += size;

        if (
            rel.endsWith('.map') ||
            base === '.env' ||
            base.startsWith('.env.') ||
            base === '.DS_Store' ||
            rel.split('/').includes('.git')
        ) {
            violations.push({
                gate: 'G2',
                code: GATE_ERROR_CODES.FORBIDDEN_ARTIFACT,
                file: rel,
                message: `Forbidden artifact "${rel}" found in release bundle (strip source maps and dotfiles).`,
            });
        }

        if (/\.(html|js|mjs|css|wasm)$/i.test(rel)) {
            const gz = zlib.gzipSync(fs.readFileSync(abs), { level: 6 }).length;
            initialBytes += gz;
        }

        if (/\.(html|css)$/i.test(rel)) {
            const text = fs.readFileSync(abs, 'utf8');
            // Match root-absolute src="/..." or href="/..." or url(/...) except allowed sandbox paths `/vault/` and `/sdk/`
            const attrRe = /\b(?:src|href)\s*=\s*["'](\/[^"']*)["']/gi;
            let m: RegExpExecArray | null;
            while ((m = attrRe.exec(text)) !== null) {
                const target = m[1];
                if (!target.startsWith('/vault/') && !target.startsWith('/sdk/') && !target.startsWith('//')) {
                    violations.push({
                        gate: 'G2',
                        code: GATE_ERROR_CODES.ABSOLUTE_PATH,
                        file: rel,
                        message: `Root-absolute asset reference "${target}" breaks under /g/<gameId>/<version>/. Use relative "./..." paths.`,
                    });
                }
            }
            if (targetHasIllegalCssUrl(text)) {
                violations.push({
                    gate: 'G2',
                    code: GATE_ERROR_CODES.ABSOLUTE_PATH,
                    file: rel,
                    message: `Root-absolute CSS url(/...) found in "${rel}". Use relative paths.`,
                });
            }
        }
    }

    if (initialBytes > BUDGET_INITIAL_COMPRESSED_BYTES) {
        violations.push({
            gate: 'G2',
            code: GATE_ERROR_CODES.BUNDLE_OVER_BUDGET,
            message: `Initial code/WASM compressed size ${(initialBytes / (1024 * 1024)).toFixed(2)} MB exceeds 50.00 MB limit.`,
        });
    }
    if (bundleBytes > BUDGET_TOTAL_PRIVATE_BYTES) {
        violations.push({
            gate: 'G2',
            code: GATE_ERROR_CODES.BUNDLE_OVER_BUDGET,
            message: `Total private bundle size ${(bundleBytes / (1024 * 1024)).toFixed(2)} MB exceeds 150.00 MB uncompressed limit.`,
        });
    }

    const g2Failed = violations.some((v) => v.gate === 'G2');
    gates.push({
        gate: 'G2',
        name: 'Bundle Budget & Relative Path Hygiene',
        passed: !g2Failed,
        durationMs: Math.round(performance.now() - g2Start),
        detail: `initial ${(initialBytes / 1024).toFixed(1)} KB gz / total ${(bundleBytes / 1024).toFixed(1)} KB`,
    });

    // ── G8: Shared Vault Zero-Duplication & Promo Media Gate ──
    const g8Start = performance.now();
    const sharedVaultCount = manifest?.sharedVault?.length ?? 0;

    if (manifest) {
        const coverAbs = path.join(opts.bundleDir, manifest.media.cover);
        if (!fs.existsSync(coverAbs)) {
            violations.push({
                gate: 'G8',
                code: GATE_ERROR_CODES.PROMO_MEDIA_INVALID,
                file: manifest.media.cover,
                message: `Missing cover image "${manifest.media.cover}".`,
            });
        } else {
            const coverSize = fs.statSync(coverAbs).size;
            if (coverSize === 0 || coverSize > BUDGET_COVER_BYTES) {
                violations.push({
                    gate: 'G8',
                    code: GATE_ERROR_CODES.PROMO_MEDIA_INVALID,
                    file: manifest.media.cover,
                    message: `Cover image "${manifest.media.cover}" must be >0 and <= ${BUDGET_COVER_BYTES / 1024} KB (got ${(coverSize / 1024).toFixed(1)} KB).`,
                });
            }
        }

        if (manifest.media.previewVideo) {
            const vidAbs = path.join(opts.bundleDir, manifest.media.previewVideo);
            if (!fs.existsSync(vidAbs)) {
                violations.push({
                    gate: 'G8',
                    code: GATE_ERROR_CODES.PROMO_MEDIA_INVALID,
                    file: manifest.media.previewVideo,
                    message: `Declared previewVideo "${manifest.media.previewVideo}" does not exist.`,
                });
            } else {
                const vidSize = fs.statSync(vidAbs).size;
                if (vidSize === 0 || vidSize > BUDGET_PREVIEW_VIDEO_BYTES) {
                    violations.push({
                        gate: 'G8',
                        code: GATE_ERROR_CODES.PROMO_MEDIA_INVALID,
                        file: manifest.media.previewVideo,
                        message: `Preview video must be <= 10 MB (got ${(vidSize / 1024).toFixed(1)} KB).`,
                    });
                }
            }
        }
    }

    if (opts.vaultCatalogPath && fs.existsSync(opts.vaultCatalogPath)) {
        const catalog = JSON.parse(fs.readFileSync(opts.vaultCatalogPath, 'utf8')) as VaultCatalogLike;
        const shaToVaultPath = new Map<string, string>();
        for (const [vaultRel, meta] of Object.entries(catalog.entries ?? {})) {
            shaToVaultPath.set(meta.sha256, vaultRel);
        }
        for (const abs of allFiles) {
            const rel = toPosix(path.relative(opts.bundleDir, abs));
            if (rel === 'game.manifest.json') continue;
            const digest = sha256File(abs);
            const hit = shaToVaultPath.get(digest);
            if (hit) {
                violations.push({
                    gate: 'G8',
                    code: GATE_ERROR_CODES.DUPLICATE_VAULT_ASSET,
                    file: rel,
                    message: `Private file "${rel}" duplicates global Shared Vault asset "${hit}" (sha256=${digest.slice(0, 12)}...). Strip it via "orbis-arcade pack" to use /vault/shared/!`,
                });
            }
        }
    }

    const g8Failed = violations.some((v) => v.gate === 'G8');
    gates.push({
        gate: 'G8',
        name: 'Shared Vault Dedup & Promo Media',
        passed: !g8Failed,
        durationMs: Math.round(performance.now() - g8Start),
        detail: `${sharedVaultCount} shared vault refs`,
    });

    return {
        manifest,
        bundleBytes,
        initialBytes,
        sharedVaultCount,
        gates,
        violations,
    };
}

function targetHasIllegalCssUrl(text: string): boolean {
    const cssUrlRe = /url\(\s*["']?(\/[^)"'\s]+)["']?\s*\)/gi;
    let m: RegExpExecArray | null;
    while ((m = cssUrlRe.exec(text)) !== null) {
        const target = m[1];
        if (!target.startsWith('/vault/') && !target.startsWith('/sdk/') && !target.startsWith('//')) {
            return true;
        }
    }
    return false;
}
