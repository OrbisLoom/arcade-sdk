import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
    parseGameManifest,
    type GameManifest,
    type GateId,
    type GateReport,
    type SharedVaultEntry,
} from '../src/protocol';
import { runStaticGates, type VaultCatalogLike } from './gates/staticGates';
import { runHeadlessGates } from './gates/headlessGates';

export interface CheckReleaseOptions {
    readonly bundleDir: string;
    readonly sdkRootDir: string;
    readonly vaultDir?: string;
    readonly previousVersion?: string;
    readonly skipHeadless?: boolean;
    readonly initTimeoutMs?: number;
    readonly loadTimeoutMs?: number;
}

const GATE_ORDER: readonly GateId[] = ['G1', 'G2', 'G3', 'G4', 'G5', 'G6', 'G7', 'G8'];

/**
 * Runs the full G1-G8 Automated Release Gate pipeline on a packaged game directory
 * and returns a structured, machine-verifiable `GateReport`.
 */
export async function checkGameRelease(opts: CheckReleaseOptions): Promise<GateReport> {
    const vaultCatalogPath = opts.vaultDir ? path.join(opts.vaultDir, 'catalog.json') : undefined;
    const vaultSharedDir = opts.vaultDir ? path.join(opts.vaultDir, 'shared') : undefined;

    const staticRes = runStaticGates({
        bundleDir: opts.bundleDir,
        previousVersion: opts.previousVersion,
        vaultCatalogPath,
    });

    const allGates = [...staticRes.gates];
    const allViolations = [...staticRes.violations];

    if (staticRes.manifest && !opts.skipHeadless && !allViolations.some((v) => v.gate === 'G1')) {
        const headlessRes = await runHeadlessGates({
            bundleDir: opts.bundleDir,
            manifest: staticRes.manifest,
            sdkRootDir: opts.sdkRootDir,
            vaultSharedDir,
            initTimeoutMs: opts.initTimeoutMs,
            loadTimeoutMs: opts.loadTimeoutMs,
        });
        allGates.push(...headlessRes.gates);
        allViolations.push(...headlessRes.violations);
    }

    allGates.sort((a, b) => GATE_ORDER.indexOf(a.gate) - GATE_ORDER.indexOf(b.gate));

    return {
        passed: allViolations.length === 0,
        slug: staticRes.manifest?.slug ?? 'unknown',
        version: staticRes.manifest?.version ?? '0.0.0',
        checkedAt: new Date().toISOString(),
        bundleBytes: staticRes.bundleBytes,
        initialBytes: staticRes.initialBytes,
        sharedVaultCount: staticRes.sharedVaultCount,
        gates: allGates,
        violations: allViolations,
    };
}

export interface PackGameOptions {
    /** Built static output directory (e.g. `./dist`). */
    readonly distDir: string;
    /** Path to base `game.manifest.json` (in game source root or dist root). */
    readonly manifestPath: string;
    /** Destination immutable release directory (e.g. `.arcade-runtime/g/<slug>/<version>`). */
    readonly outDir: string;
    /** Optional global `game-assets/` directory for automatic SHA-256 deduplication into `sharedVault`. */
    readonly vaultDir?: string;
    /** Optional promo directory containing `cover.*` and `previewVideo` to copy into `outDir`. */
    readonly promoSourceDir?: string;
}

function walkFiles(dir: string, out: string[] = []): string[] {
    if (!fs.existsSync(dir)) return out;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) walkFiles(full, out);
        else if (ent.isFile()) out.push(full);
    }
    return out;
}

function removeEmptyDirs(dir: string): void {
    if (!fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (ent.isDirectory()) {
            removeEmptyDirs(path.join(dir, ent.name));
        }
    }
    if (fs.readdirSync(dir).length === 0) {
        fs.rmdirSync(dir);
    }
}

function sha256File(p: string): string {
    return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

/**
 * Packages a built web game into a clean, immutable release bundle:
 * 1. Strips `.map` / dotfiles and copies private runtime assets into `outDir`.
 * 2. Cross-checks every asset's SHA-256 against `game-assets/catalog.json`: automatically deduplicates
 *    any Shared Vault hit out of the private bundle, records it in `manifest.sharedVault[]`, and injects
 *    the zero-dependency Shared Vault URL resolver pre-script into `entry` HTML!
 * 3. Copies declared promo media (`cover` / `previewVideo`) and writes validated `game.manifest.json`.
 */
export function packGameRelease(opts: PackGameOptions): {
    manifest: GameManifest;
    strippedVaultBytes: number;
    privateBundleBytes: number;
} {
    const baseManifest = parseGameManifest(JSON.parse(fs.readFileSync(opts.manifestPath, 'utf8')));

    fs.rmSync(opts.outDir, { recursive: true, force: true });
    fs.mkdirSync(opts.outDir, { recursive: true });

    const shaToVaultRel = new Map<string, string>();
    if (opts.vaultDir) {
        const catalogPath = path.join(opts.vaultDir, 'catalog.json');
        if (fs.existsSync(catalogPath)) {
            const catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8')) as VaultCatalogLike;
            for (const [vaultRel, meta] of Object.entries(catalog.entries ?? {})) {
                shaToVaultRel.set(meta.sha256, vaultRel.replace(/\\/g, '/'));
            }
        }
    }

    const sharedMap = new Map<string, SharedVaultEntry>();
    for (const item of baseManifest.sharedVault ?? []) {
        sharedMap.set(item.mountPath, item);
    }

    let strippedVaultBytes = 0;
    let privateBundleBytes = 0;

    for (const srcAbs of walkFiles(opts.distDir)) {
        const rel = path.relative(opts.distDir, srcAbs).replace(/\\/g, '/');
        const base = path.basename(srcAbs);
        if (rel.endsWith('.map') || base === '.DS_Store' || base.startsWith('.env') || rel === 'game.manifest.json') {
            continue;
        }

        const bytes = fs.statSync(srcAbs).size;
        const digest = sha256File(srcAbs);
        const hitVaultRel = shaToVaultRel.get(digest);

        if (hitVaultRel && rel === `assets/${hitVaultRel}`) {
            sharedMap.set(rel, { mountPath: rel, sha256: digest, bytes });
            strippedVaultBytes += bytes;
            continue;
        }

        const dstAbs = path.join(opts.outDir, rel);
        fs.mkdirSync(path.dirname(dstAbs), { recursive: true });
        fs.copyFileSync(srcAbs, dstAbs);
        privateBundleBytes += bytes;
    }

    // Copy promo media if located in game source root rather than distDir
    if (opts.promoSourceDir) {
        for (const mediaRel of [baseManifest.media.cover, baseManifest.media.previewVideo]) {
            if (!mediaRel) continue;
            const dstAbs = path.join(opts.outDir, mediaRel);
            if (!fs.existsSync(dstAbs)) {
                const candidate = path.join(opts.promoSourceDir, mediaRel);
                if (fs.existsSync(candidate)) {
                    fs.mkdirSync(path.dirname(dstAbs), { recursive: true });
                    fs.copyFileSync(candidate, dstAbs);
                    privateBundleBytes += fs.statSync(candidate).size;
                }
            }
        }
    }

    const sharedVault = Array.from(sharedMap.values()).sort((a, b) => a.mountPath.localeCompare(b.mountPath));
    const finalManifest: GameManifest = parseGameManifest({
        ...baseManifest,
        ...(sharedVault.length > 0 ? { sharedVault } : {}),
    });

    // Inject CDN Shared Vault URL resolver pre-script into entry HTML when sharedVault is non-empty
    const entryHtmlPath = path.join(opts.outDir, finalManifest.entry);
    if (sharedVault.length > 0 && fs.existsSync(entryHtmlPath)) {
        const html = fs.readFileSync(entryHtmlPath, 'utf8');
        if (!html.includes('__ORBIS_SHARED_VAULT__')) {
            const compactEntries = sharedVault.map((e) => ({ mountPath: e.mountPath, sha256: e.sha256 }));
            const bootstrapTag =
                `    <script src="/sdk/v1/arcade-sdk.min.js"></script>\n` +
                `    <script>window.__ORBIS_SHARED_VAULT__=true;if(window.OrbisArcade){window.OrbisArcade.installSharedVaultResolver(${JSON.stringify(compactEntries)});}</script>\n`;
            const patched = html.includes('</head>')
                ? html.replace('</head>', `${bootstrapTag}</head>`)
                : `${bootstrapTag}${html}`;
            fs.writeFileSync(entryHtmlPath, patched, 'utf8');
        }
    }

    fs.writeFileSync(path.join(opts.outDir, 'game.manifest.json'), JSON.stringify(finalManifest, null, 2) + '\n', 'utf8');
    removeEmptyDirs(opts.outDir);

    return {
        manifest: finalManifest,
        strippedVaultBytes,
        privateBundleBytes,
    };
}
