import fs from 'node:fs';
import path from 'node:path';
import type { GateReport } from '../src/protocol';
import { checkGameRelease, packGameRelease } from './packager';
import { createDirectoryZipBuffer } from './zipWriter';

const SDK_ROOT = path.resolve(import.meta.dirname, '..');
const DEFAULT_PORTAL_API = 'https://play.orbisloom.com';

function parseArgs(argv: string[]) {
    let subcmd = '';
    const flags: Record<string, string | boolean> = {};
    for (let i = 0; i < argv.length; i++) {
        const tok = argv[i];
        if (tok.startsWith('--')) {
            const key = tok.slice(2);
            const next = argv[i + 1];
            if (!next || next.startsWith('--')) {
                flags[key] = true;
            } else {
                flags[key] = next;
                i++;
            }
        } else if (!subcmd) {
            subcmd = tok;
        }
    }
    return { subcmd, flags };
}

function copyDirRecursive(src: string, dst: string): void {
    fs.mkdirSync(dst, { recursive: true });
    for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
        const s = path.join(src, ent.name);
        const d = path.join(dst, ent.name);
        if (ent.isDirectory()) copyDirRecursive(s, d);
        else if (ent.isFile()) fs.copyFileSync(s, d);
    }
}

function printGateReport(report: GateReport): void {
    console.log(`\n=== OrbisLoom Arcade Release Gate Report: ${report.slug}@${report.version} ===`);
    for (const g of report.gates) {
        const badge = g.passed ? 'PASS' : 'FAIL';
        console.log(`  [${badge}] ${g.gate} ${g.name} (${g.durationMs}ms)${g.detail ? ` — ${g.detail}` : ''}`);
    }
    if (report.violations.length > 0) {
        console.error(`\nViolations (${report.violations.length}):`);
        for (const v of report.violations) {
            console.error(`  ✗ [${v.gate} ${v.code}]${v.file ? ` (${v.file})` : ''} ${v.message}`);
        }
    } else {
        console.log(
            `\n✓ All G1–G8 release gates PASSED! Private bundle: ${(report.bundleBytes / 1024).toFixed(1)} KB, Shared Vault refs: ${report.sharedVaultCount}\n`,
        );
    }
}

function printHelp(): void {
    console.log(`orbis-arcade — Engine-agnostic Web mini-game packager & G1–G8 release gate CLI

Usage:
  orbis-arcade init [--slug <kebab-slug>] [--dir <gameDir>]
  orbis-arcade pack --dist <buildDir> --manifest <game.manifest.json> --out <bundleDir> [--zip [out.zip]] [--vault <vaultDir>]
  orbis-arcade check --dir <bundleDir> [--vault <vaultDir>] [--skip-headless] [--json]
  orbis-arcade publish --dir <bundleDir> [--submit-token <gsub_...>] [--token <adminToken>] [--api <https://play.orbisloom.com>] [--activate]
  orbis-arcade publish --dir <bundleDir> --runtime-root <localSandboxDir> [--vault <vaultDir>]
`);
}

async function main(): Promise<void> {
    const { subcmd, flags } = parseArgs(process.argv.slice(2));

    if (!subcmd || subcmd === 'help' || flags.help) {
        printHelp();
        return;
    }

    if (subcmd === 'version' || flags.version) {
        const pkg = JSON.parse(fs.readFileSync(path.join(SDK_ROOT, 'package.json'), 'utf8')) as { version: string };
        console.log(pkg.version);
        return;
    }

    if (subcmd === 'init') {
        const targetDir = path.resolve(String(flags.dir || process.cwd()));
        const slug = String(flags.slug || path.basename(targetDir).toLowerCase().replace(/[^a-z0-9-]+/g, '-'));
        const manifestOut = path.join(targetDir, 'game.manifest.json');
        if (fs.existsSync(manifestOut) && !flags.force) {
            console.error(`[orbis-arcade] ${manifestOut} already exists (pass --force to overwrite).`);
            process.exit(1);
        }
        const template = {
            schemaVersion: 1,
            slug,
            version: '0.1.0',
            title: { 'en-US': slug, 'zh-CN': slug },
            summary: { 'en-US': 'Web mini-game powered by @orbisloom/arcade-sdk', 'zh-CN': '基于 @orbisloom/arcade-sdk 的即点即玩 Web 小游戏' },
            category: 'casual',
            tags: ['web', 'arcade'],
            entry: 'index.html',
            sdkVersion: '^0.1.0',
            orientation: 'landscape',
            inputs: ['pointer', 'touch', 'keyboard'],
            wasmThreads: false,
            media: { cover: 'promo/cover.svg' },
        };
        fs.mkdirSync(path.join(targetDir, 'promo'), { recursive: true });
        const coverPath = path.join(targetDir, 'promo', 'cover.svg');
        if (!fs.existsSync(coverPath)) {
            fs.writeFileSync(
                coverPath,
                `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="450"><rect width="800" height="450" fill="#142638"/><text x="60" y="235" fill="#f4bb60" font-family="sans-serif" font-size="42" font-weight="700">${slug}</text></svg>\n`,
                'utf8',
            );
        }
        fs.writeFileSync(manifestOut, JSON.stringify(template, null, 2) + '\n', 'utf8');
        console.log(`[orbis-arcade] Initialized ${manifestOut}`);
        return;
    }

    if (subcmd === 'pack') {
        const distDir = path.resolve(String(flags.dist || 'dist'));
        const manifestPath = path.resolve(String(flags.manifest || 'game.manifest.json'));
        const outDir = path.resolve(String(flags.out || '.arcade-bundle'));
        const vaultDir = typeof flags.vault === 'string' ? path.resolve(flags.vault) : undefined;
        const promoSourceDir = typeof flags.promo === 'string' ? path.resolve(flags.promo) : path.dirname(manifestPath);

        const res = packGameRelease({ distDir, manifestPath, outDir, vaultDir, promoSourceDir });
        console.log(
            `[orbis-arcade] Packed ${res.manifest.slug}@${res.manifest.version} -> ${outDir}\n` +
                `  Private bundle: ${(res.privateBundleBytes / 1024).toFixed(1)} KB | Deduplicated to Shared Vault: ${(res.strippedVaultBytes / (1024 * 1024)).toFixed(2)} MB (${res.manifest.sharedVault?.length ?? 0} files)`,
        );

        if (flags.zip) {
            const zipPath =
                typeof flags.zip === 'string'
                    ? path.resolve(flags.zip)
                    : path.resolve(`${outDir}.zip`);
            const zipBuf = createDirectoryZipBuffer(outDir);
            fs.mkdirSync(path.dirname(zipPath), { recursive: true });
            fs.writeFileSync(zipPath, zipBuf);
            console.log(`  ZIP archive ready: ${zipPath} (${(zipBuf.length / 1024).toFixed(1)} KB)`);
        }
        return;
    }

    if (subcmd === 'check') {
        const bundleDir = path.resolve(String(flags.dir || '.arcade-bundle'));
        const vaultDir = typeof flags.vault === 'string' ? path.resolve(flags.vault) : undefined;
        const report = await checkGameRelease({
            bundleDir,
            sdkRootDir: SDK_ROOT,
            vaultDir,
            previousVersion: typeof flags['prev-version'] === 'string' ? flags['prev-version'] : undefined,
            skipHeadless: Boolean(flags['skip-headless']),
        });
        if (flags.json) {
            console.log(JSON.stringify(report, null, 2));
        } else {
            printGateReport(report);
        }
        if (!report.passed) process.exit(1);
        return;
    }

    if (subcmd === 'publish') {
        const bundleDir = path.resolve(String(flags.dir || '.arcade-bundle'));
        const vaultDir = typeof flags.vault === 'string' ? path.resolve(flags.vault) : undefined;
        const token = typeof flags.token === 'string' ? flags.token.trim() : (process.env.ORBIS_PUBLISH_TOKEN || '').trim();
        const isLocalSandboxMode = Boolean(flags['runtime-root']);

        const report = await checkGameRelease({
            bundleDir,
            sdkRootDir: SDK_ROOT,
            vaultDir: vaultDir && fs.existsSync(vaultDir) ? vaultDir : undefined,
            skipHeadless: Boolean(flags['skip-headless']),
        });
        printGateReport(report);
        if (!report.passed) {
            console.error('[orbis-arcade] Publish ABORTED: Release failed G1–G8 automated gates.');
            process.exit(1);
        }

        const manifest = JSON.parse(fs.readFileSync(path.join(bundleDir, 'game.manifest.json'), 'utf8')) as {
            slug: string;
            version: string;
            wasmThreads?: boolean;
        };

        // Default Mode: Remote HTTPS ZIP upload to OrbisLoom Play
        // - Without `--token`: submits directly to zero-token pending review queue (`/api/v1/arcade/submissions`)!
        // - With `--token`: uploads via admin endpoint (`/api/v1/arcade/admin/upload`, supports `--activate`).
        if (!isLocalSandboxMode) {
            const apiBase = (typeof flags.api === 'string' ? flags.api : DEFAULT_PORTAL_API).replace(/\/+$/, '');
            const submitTokensFile = path.resolve(process.cwd(), '.arcade-submit.json');
            let storedSubmitTokens: Record<string, string> = {};
            if (fs.existsSync(submitTokensFile)) {
                try {
                    storedSubmitTokens = JSON.parse(fs.readFileSync(submitTokensFile, 'utf8'));
                } catch {
                    storedSubmitTokens = {};
                }
            }
            const submitToken =
                typeof flags['submit-token'] === 'string'
                    ? flags['submit-token'].trim()
                    : (process.env.ORBIS_SUBMIT_TOKEN || storedSubmitTokens[manifest.slug] || '').trim();

            const zipBuf = createDirectoryZipBuffer(bundleDir);
            const isAdminUpload = Boolean(token);
            const activateNow = isAdminUpload && Boolean(flags.activate) && !flags['no-activate'];
            const endpoint = isAdminUpload ? `${apiBase}/api/v1/arcade/admin/upload` : `${apiBase}/api/v1/arcade/submissions`;

            console.log(
                `[orbis-arcade] Uploading ${manifest.slug}@${manifest.version} (${(zipBuf.length / 1024).toFixed(1)} KB zip) -> ${endpoint} ...`,
            );

            const form = new FormData();
            form.append('file', new Blob([new Uint8Array(zipBuf)], { type: 'application/zip' }), `${manifest.slug}-${manifest.version}.zip`);
            if (isAdminUpload) {
                form.append('activate', activateNow ? 'true' : 'false');
            }

            const headers: Record<string, string> = {};
            if (isAdminUpload) {
                headers.Authorization = `Bearer ${token}`;
            } else if (submitToken) {
                headers['X-Arcade-Submit-Token'] = submitToken;
            }

            const res = await fetch(endpoint, {
                method: 'POST',
                headers,
                body: form,
            });
            const rawText = await res.text();
            let parsed: {
                code?: number;
                message?: string;
                data?: {
                    passed: boolean;
                    submitToken?: string;
                    gateReport?: { violations?: Array<{ gate: string; code: string; file?: string; message: string }> };
                    release?: { sandboxEntryUrl?: string; status?: string };
                };
            } | null = null;
            try {
                parsed = JSON.parse(rawText);
            } catch {
                /* handled below */
            }

            if (!res.ok || !parsed || parsed.code !== 1 || !parsed.data) {
                console.error(`[orbis-arcade] Upload failed (HTTP ${res.status}): ${parsed?.message || rawText}`);
                process.exit(1);
            }
            if (!parsed.data.passed) {
                console.error('[orbis-arcade] Server rejected bundle during static gate verification:');
                for (const v of parsed.data.gateReport?.violations ?? []) {
                    console.error(`  ✗ [${v.gate}/${v.code}] ${v.file ? `(${v.file}) ` : ''}${v.message}`);
                }
                process.exit(1);
            }

            if (parsed.data.submitToken) {
                storedSubmitTokens[manifest.slug] = parsed.data.submitToken;
                fs.writeFileSync(submitTokensFile, JSON.stringify(storedSubmitTokens, null, 2) + '\n', 'utf8');
                console.log(`[orbis-arcade] Saved per-game update token for "${manifest.slug}" -> .arcade-submit.json (add to .gitignore!)`);
            }

            const sandboxUrl = parsed.data.release?.sandboxEntryUrl ?? '';
            if (activateNow) {
                console.log(`\n✓ LIVE: ${manifest.slug}@${manifest.version} is now published and active!`);
                console.log(`  Play URL:      ${apiBase}/play/${manifest.slug}`);
                console.log(`  Shortlink:     https://game.orbisloom.com/${manifest.slug}`);
                if (sandboxUrl) console.log(`  Sandbox URL:   ${sandboxUrl}`);
            } else {
                console.log(`\n✓ SUBMITTED FOR REVIEW: ${manifest.slug}@${manifest.version} is now staged on OrbisLoom Play!`);
                console.log(`  Status:        Pending platform review (will appear on ${apiBase} once approved)`);
                if (sandboxUrl) console.log(`  Sandbox Preview: ${sandboxUrl}`);
            }
            return;
        }

        // Mode B: Local filesystem sandbox publish (`--runtime-root`)
        const runtimeRoot = path.resolve(String(flags['runtime-root'] || path.join(process.cwd(), '.arcade-sandbox')));
        const destPrefix = manifest.wasmThreads ? 'g-threads' : 'g';
        const releaseDest = path.join(runtimeRoot, destPrefix, manifest.slug, manifest.version);
        if (fs.existsSync(releaseDest) && !flags.force) {
            console.error(`[orbis-arcade] Immutable version ${manifest.slug}@${manifest.version} already exists at ${releaseDest}`);
            process.exit(1);
        }
        fs.rmSync(releaseDest, { recursive: true, force: true });
        copyDirRecursive(bundleDir, releaseDest);
        fs.writeFileSync(path.join(releaseDest, 'gate-report.json'), JSON.stringify(report, null, 2), 'utf8');

        const sdkDst = path.join(runtimeRoot, 'sdk', 'v1', 'arcade-sdk.min.js');
        fs.mkdirSync(path.dirname(sdkDst), { recursive: true });
        fs.copyFileSync(path.join(SDK_ROOT, 'dist', 'arcade-sdk.min.js'), sdkDst);

        console.log(`[orbis-arcade] Published static sandbox bundle -> ${releaseDest}`);

        if (typeof flags.api === 'string') {
            const apiBase = flags.api.replace(/\/+$/, '');
            const headers: Record<string, string> = {
                'Content-Type': 'application/json',
                ...(token ? { Authorization: `Bearer ${token}` } : {}),
            };
            const regRes = await fetch(`${apiBase}/api/v1/arcade/admin/games/${encodeURIComponent(manifest.slug)}/releases`, {
                method: 'POST',
                headers,
                body: JSON.stringify({
                    manifest,
                    gateReport: report,
                    activate: flags['no-activate'] ? false : true,
                }),
            });
            if (!regRes.ok) {
                const body = await regRes.text();
                console.error(`[orbis-arcade] Backend release registration failed (${regRes.status}): ${body}`);
                process.exit(1);
            }
            console.log(`[orbis-arcade] Registered & activated ${manifest.slug}@${manifest.version} on ${apiBase}`);
        }
        return;
    }

    printHelp();
    process.exit(1);
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
