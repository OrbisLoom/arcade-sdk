import { execSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { GateReport } from '../src/protocol';
import { checkGameRelease, packGameRelease } from './packager';
import { createDirectoryZipBuffer } from './zipWriter';

const SDK_ROOT = path.resolve(import.meta.dirname, '..');
const DEFAULT_PORTAL_API = 'https://play.orbisloom.com';
const CREDENTIALS_PATH = path.join(os.homedir(), '.orbisloom', 'arcade-credentials.json');

interface SavedDeveloperCredentials {
    api: string;
    token: string;
    developer?: {
        id: number;
        username: string;
        displayName: string;
        isAdmin?: boolean;
    };
    savedAt: string;
}

function readSavedCredentials(): SavedDeveloperCredentials | null {
    try {
        if (!fs.existsSync(CREDENTIALS_PATH)) return null;
        const parsed = JSON.parse(fs.readFileSync(CREDENTIALS_PATH, 'utf8')) as SavedDeveloperCredentials;
        return parsed?.token ? parsed : null;
    } catch {
        return null;
    }
}

function writeSavedCredentials(creds: SavedDeveloperCredentials): void {
    fs.mkdirSync(path.dirname(CREDENTIALS_PATH), { recursive: true, mode: 0o700 });
    fs.writeFileSync(CREDENTIALS_PATH, JSON.stringify(creds, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
}

function tryOpenBrowser(url: string): void {
    try {
        if (process.platform === 'win32') {
            const child = spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' });
            child.unref();
        } else if (process.platform === 'darwin') {
            const child = spawn('open', [url], { detached: true, stdio: 'ignore' });
            child.unref();
        } else {
            const child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
            child.unref();
        }
    } catch {
        /* headless environment: user opens printed URL manually */
    }
}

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

function bumpSemVer(ver: string, level: 'patch' | 'minor' = 'patch'): string {
    const parts = ver.split('.').map((n) => Number.parseInt(n, 10));
    if (parts.length !== 3 || parts.some((n) => Number.isNaN(n))) return '0.1.0';
    if (level === 'minor') return `${parts[0]}.${parts[1] + 1}.0`;
    return `${parts[0]}.${parts[1]}.${parts[2] + 1}`;
}

function compareVerTuple(a: string, b: string): number {
    const pa = a.split('.').map((n) => Number.parseInt(n, 10) || 0);
    const pb = b.split('.').map((n) => Number.parseInt(n, 10) || 0);
    for (let i = 0; i < 3; i++) {
        if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
    }
    return 0;
}

function printHelp(): void {
    console.log(`orbis-arcade — Engine-agnostic Web mini-game packager & G1–G8 release gate CLI

Usage:
  orbis-arcade login [--label <deviceName>] [--no-open] [--api <https://play.orbisloom.com>]
  orbis-arcade ship [--dist <buildDir>] [--manifest <game.manifest.json>] [--bump patch|minor] [--no-build] [--skip-headless]
  orbis-arcade status [--api <https://play.orbisloom.com>] [--token <cak_...>]
  orbis-arcade whoami [--api <https://play.orbisloom.com>]
  orbis-arcade logout
  orbis-arcade init [--slug <kebab-slug>] [--dir <gameDir>]
  orbis-arcade pack --dist <buildDir> --manifest <game.manifest.json> --out <bundleDir> [--zip [out.zip]] [--vault <vaultDir>]
  orbis-arcade check --dir <bundleDir> [--vault <vaultDir>] [--skip-headless] [--json]
  orbis-arcade publish --dir <bundleDir> [--token <cak_|apub_>] [--submit-token <gsub_...>] [--api <https://play.orbisloom.com>] [--activate]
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

    if (subcmd === 'login') {
        const apiBase = (typeof flags.api === 'string' ? flags.api : DEFAULT_PORTAL_API).replace(/\/+$/, '');
        const label =
            typeof flags.label === 'string'
                ? flags.label.trim()
                : `Orbis Arcade CLI (${os.hostname()})`;

        const startRes = await fetch(`${apiBase}/api/v1/arcade/dev/cli-auth/start`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ label }),
        });
        const startJson = (await startRes.json()) as {
            code: number;
            message?: string;
            data?: { deviceCode: string; userCode: string; authorizeUrl: string; expiresIn: number };
        };
        if (!startRes.ok || startJson.code !== 1 || !startJson.data) {
            console.error(`[orbis-arcade] Failed to start CLI authorization: ${startJson.message || startRes.status}`);
            process.exit(1);
        }

        const { deviceCode, userCode, authorizeUrl, expiresIn } = startJson.data;
        console.log(`\n[orbis-arcade] Browser Developer Login`);
        console.log(`  Verification Code: ${userCode}`);
        console.log(`  Authorize URL:     ${authorizeUrl}\n`);
        if (!flags['no-open']) {
            tryOpenBrowser(authorizeUrl);
        }
        console.log('Waiting for you to register/sign in and click "确认授权终端登录" in your browser...');

        const deadline = Date.now() + expiresIn * 1000;
        while (Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 2000));
            const pollRes = await fetch(
                `${apiBase}/api/v1/arcade/dev/cli-auth/poll?deviceCode=${encodeURIComponent(deviceCode)}`,
            );
            const pollJson = (await pollRes.json()) as {
                code: number;
                data?: {
                    status: 'pending' | 'approved' | 'expired';
                    apiKey?: string;
                    developer?: SavedDeveloperCredentials['developer'];
                };
            };
            const st = pollJson.data?.status;
            if (st === 'approved' && pollJson.data?.apiKey) {
                writeSavedCredentials({
                    api: apiBase,
                    token: pollJson.data.apiKey,
                    developer: pollJson.data.developer,
                    savedAt: new Date().toISOString(),
                });
                const dev = pollJson.data.developer;
                console.log(
                    `\n✓ Logged in as ${dev?.displayName || 'Developer'} (${dev?.username || ''})!\n` +
                        `  Credentials saved to ${CREDENTIALS_PATH}`,
                );
                return;
            }
            if (st === 'expired') {
                console.error('[orbis-arcade] Authorization code expired. Run `orbis-arcade login` again.');
                process.exit(1);
            }
        }
        console.error('[orbis-arcade] Timed out waiting for browser authorization.');
        process.exit(1);
    }

    if (subcmd === 'logout') {
        if (fs.existsSync(CREDENTIALS_PATH)) {
            fs.rmSync(CREDENTIALS_PATH, { force: true });
            console.log(`[orbis-arcade] Logged out (removed ${CREDENTIALS_PATH}).`);
        } else {
            console.log('[orbis-arcade] Not currently logged in.');
        }
        return;
    }

    if (subcmd === 'whoami') {
        const saved = readSavedCredentials();
        const apiBase = (typeof flags.api === 'string' ? flags.api : saved?.api || DEFAULT_PORTAL_API).replace(/\/+$/, '');
        const token =
            typeof flags.token === 'string'
                ? flags.token.trim()
                : (process.env.ORBIS_PUBLISH_TOKEN || saved?.token || '').trim();
        if (!token) {
            console.log('[orbis-arcade] Not logged in. Run `npx @orbisloom/arcade-sdk login` to connect your developer account.');
            process.exit(1);
        }
        const res = await fetch(`${apiBase}/api/v1/arcade/dev/me`, {
            headers: { Authorization: `Bearer ${token}` },
        });
        const body = (await res.json()) as {
            code: number;
            message?: string;
            data?: { id: number; username: string; displayName: string; isAdmin: boolean };
        };
        if (!res.ok || body.code !== 1 || !body.data) {
            console.error(`[orbis-arcade] Authentication invalid: ${body.message || res.status}`);
            process.exit(1);
        }
        console.log(
            `${body.data.displayName} (${body.data.username})${body.data.isAdmin ? ' [Platform Admin]' : ''} — ${apiBase}`,
        );
        return;
    }

    if (subcmd === 'status') {
        const saved = readSavedCredentials();
        const apiBase = (typeof flags.api === 'string' ? flags.api : saved?.api || DEFAULT_PORTAL_API).replace(/\/+$/, '');
        const token =
            typeof flags.token === 'string'
                ? flags.token.trim()
                : (process.env.ORBIS_PUBLISH_TOKEN || saved?.token || '').trim();
        if (!token) {
            console.error('[orbis-arcade] Please log in first (`npx @orbisloom/arcade-sdk login`) or pass `--token cak_...`.');
            process.exit(1);
        }
        const res = await fetch(`${apiBase}/api/v1/arcade/dev/games`, {
            headers: { Authorization: `Bearer ${token}` },
        });
        const body = (await res.json()) as {
            code: number;
            message?: string;
            data?: {
                items: Array<{
                    slug: string;
                    title: Record<string, string>;
                    activeVersion?: string;
                    telemetry?: { impressions: number; clicks: number; loadFinishes: number; validPlaySeconds: number };
                    releases: Array<{ version: string; status: string; reviewNote?: string }>;
                }>;
            };
        };
        if (!res.ok || body.code !== 1 || !body.data) {
            console.error(`[orbis-arcade] Failed to fetch games: ${body.message || res.status}`);
            process.exit(1);
        }
        const items = body.data.items ?? [];
        if (items.length === 0) {
            console.log(`[orbis-arcade] No games under your developer account yet on ${apiBase}.`);
            return;
        }
        console.log(`\n=== My Games on ${apiBase} (${items.length}) ===`);
        for (const g of items) {
            const name = g.title['zh-CN'] || g.title['en-US'] || Object.values(g.title)[0] || g.slug;
            const liveBadge = g.activeVersion ? `LIVE v${g.activeVersion}` : 'NOT LIVE YET';
            const t = g.telemetry;
            const stats = t
                ? `impressions=${t.impressions} clicks=${t.clicks} loads=${t.loadFinishes} play=${Math.round(t.validPlaySeconds / 60)}m`
                : '';
            console.log(`\n• ${name} (${g.slug}) [${liveBadge}] ${stats}`);
            for (const r of g.releases) {
                console.log(`    - v${r.version}: ${r.status.toUpperCase()}${r.reviewNote ? ` — Review Note: ${r.reviewNote}` : ''}`);
            }
        }
        console.log('');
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

        const pkgJsonPath = path.join(targetDir, 'package.json');
        if (fs.existsSync(pkgJsonPath)) {
            try {
                const pkgObj = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as {
                    scripts?: Record<string, string>;
                };
                pkgObj.scripts ??= {};
                let added = false;
                for (const [k, v] of [
                    ['arcade:login', 'npx @orbisloom/arcade-sdk@latest login'],
                    ['arcade:ship', 'npx @orbisloom/arcade-sdk@latest ship'],
                    ['arcade:status', 'npx @orbisloom/arcade-sdk@latest status'],
                ] as const) {
                    if (!pkgObj.scripts[k]) {
                        pkgObj.scripts[k] = v;
                        added = true;
                    }
                }
                if (added) {
                    fs.writeFileSync(pkgJsonPath, JSON.stringify(pkgObj, null, 2) + '\n', 'utf8');
                    console.log('[orbis-arcade] Added npm scripts (`arcade:login`, `arcade:ship`, `arcade:status`) to package.json');
                }
            } catch {
                /* ignore malformed package.json */
            }
        }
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

    if (subcmd === 'ship') {
        const manifestPath = path.resolve(String(flags.manifest || 'game.manifest.json'));
        if (!fs.existsSync(manifestPath)) {
            console.error(`[orbis-arcade] Missing ${manifestPath}. Run \`npx @orbisloom/arcade-sdk init\` first.`);
            process.exit(1);
        }
        const distDir = path.resolve(String(flags.dist || 'dist'));
        const outDir = path.resolve(String(flags.out || '.arcade-bundle'));
        const vaultDir = typeof flags.vault === 'string' ? path.resolve(flags.vault) : undefined;
        const promoSourceDir = typeof flags.promo === 'string' ? path.resolve(flags.promo) : path.dirname(manifestPath);

        const savedCreds = readSavedCredentials();
        const apiBase = (typeof flags.api === 'string' ? flags.api : savedCreds?.api || DEFAULT_PORTAL_API).replace(/\/+$/, '');
        const token =
            typeof flags.token === 'string'
                ? flags.token.trim()
                : (process.env.ORBIS_PUBLISH_TOKEN || savedCreds?.token || '').trim();

        const rawManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
            slug: string;
            version: string;
            [k: string]: unknown;
        };

        // 1. Auto-bump version if `--bump` requested OR if current version is already live/immutable on server
        let nextVer = rawManifest.version || '0.1.0';
        if (flags.bump === 'minor' || flags.bump === 'patch') {
            nextVer = bumpSemVer(nextVer, flags.bump);
        } else {
            const immutableVersions = new Set<string>();
            let highestVer = nextVer;
            if (token) {
                try {
                    const r = await fetch(`${apiBase}/api/v1/arcade/dev/games`, {
                        headers: { Authorization: `Bearer ${token}` },
                    });
                    const b = (await r.json()) as {
                        code?: number;
                        data?: { items?: Array<{ slug: string; releases: Array<{ version: string; status: string }> }> };
                    };
                    const match = b.data?.items?.find((g) => g.slug === rawManifest.slug);
                    for (const rel of match?.releases ?? []) {
                        if (compareVerTuple(rel.version, highestVer) > 0) highestVer = rel.version;
                        if (rel.status === 'live' || rel.status === 'rolled_back') {
                            immutableVersions.add(rel.version);
                        }
                    }
                } catch {
                    /* offline or network glitch — fall back to public check */
                }
            }
            if (immutableVersions.size === 0) {
                try {
                    const r = await fetch(`${apiBase}/api/v1/arcade/games/${encodeURIComponent(rawManifest.slug)}`);
                    const b = (await r.json()) as { code?: number; data?: { version?: string } };
                    if (b.code === 1 && b.data?.version) {
                        immutableVersions.add(b.data.version);
                        if (compareVerTuple(b.data.version, highestVer) > 0) highestVer = b.data.version;
                    }
                } catch {
                    /* brand-new game */
                }
            }
            if (immutableVersions.has(nextVer) || compareVerTuple(nextVer, highestVer) < 0) {
                nextVer = bumpSemVer(highestVer, 'patch');
            }
        }

        if (nextVer !== rawManifest.version) {
            console.log(`[orbis-arcade] Auto-bumped ${rawManifest.slug} version: ${rawManifest.version} -> ${nextVer}`);
            rawManifest.version = nextVer;
            fs.writeFileSync(manifestPath, JSON.stringify(rawManifest, null, 2) + '\n', 'utf8');
        }

        // 2. Run project build automatically unless `--no-build`
        if (!flags['no-build']) {
            let buildCmd = typeof flags.build === 'string' ? flags.build.trim() : '';
            if (!buildCmd) {
                const pkgPath = path.resolve(process.cwd(), 'package.json');
                if (fs.existsSync(pkgPath)) {
                    try {
                        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { scripts?: Record<string, string> };
                        if (pkg.scripts?.build) buildCmd = 'npm run build';
                    } catch {
                        /* ignore */
                    }
                }
            }
            if (buildCmd) {
                console.log(`[orbis-arcade] Running build: ${buildCmd} ...`);
                execSync(buildCmd, { stdio: 'inherit' });
            }
        }

        // 3. Pack into `.arcade-bundle`
        const res = packGameRelease({ distDir, manifestPath, outDir, vaultDir, promoSourceDir });
        console.log(
            `[orbis-arcade] Packed ${res.manifest.slug}@${res.manifest.version} -> ${outDir} (${(res.privateBundleBytes / 1024).toFixed(1)} KB)`,
        );
        flags.dir = outDir;
    }

    if (subcmd === 'publish' || subcmd === 'ship') {
        const bundleDir = path.resolve(String(flags.dir || '.arcade-bundle'));
        const vaultDir = typeof flags.vault === 'string' ? path.resolve(flags.vault) : undefined;
        const savedCreds = readSavedCredentials();
        const token =
            typeof flags.token === 'string'
                ? flags.token.trim()
                : (process.env.ORBIS_PUBLISH_TOKEN || savedCreds?.token || '').trim();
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

        if (!isLocalSandboxMode) {
            const apiBase = (
                typeof flags.api === 'string' ? flags.api : savedCreds?.api || DEFAULT_PORTAL_API
            ).replace(/\/+$/, '');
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
            const isAdminKey = token.startsWith('apub_');
            const isDevAuth = Boolean(token) && !isAdminKey;
            const activateNow = (isAdminKey || Boolean(savedCreds?.developer?.isAdmin)) && Boolean(flags.activate) && !flags['no-activate'];
            const endpoint = isAdminKey
                ? `${apiBase}/api/v1/arcade/admin/upload`
                : isDevAuth
                  ? `${apiBase}/api/v1/arcade/dev/upload`
                  : `${apiBase}/api/v1/arcade/submissions`;

            console.log(
                `[orbis-arcade] Uploading ${manifest.slug}@${manifest.version} (${(zipBuf.length / 1024).toFixed(1)} KB zip) -> ${endpoint} ...`,
            );

            const form = new FormData();
            form.append('file', new Blob([new Uint8Array(zipBuf)], { type: 'application/zip' }), `${manifest.slug}-${manifest.version}.zip`);
            if (isAdminKey || isDevAuth) {
                form.append('activate', activateNow ? 'true' : 'false');
            }

            const headers: Record<string, string> = {};
            if (token) {
                headers.Authorization = `Bearer ${token}`;
            }
            if (submitToken) {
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
                    release?: { status?: string };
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

            if (parsed.data.submitToken && !isDevAuth) {
                storedSubmitTokens[manifest.slug] = parsed.data.submitToken;
                fs.writeFileSync(submitTokensFile, JSON.stringify(storedSubmitTokens, null, 2) + '\n', 'utf8');
                console.log(`[orbis-arcade] Saved per-game update token for "${manifest.slug}" -> .arcade-submit.json (add to .gitignore!)`);
            }

            if (activateNow) {
                console.log(`\n✓ LIVE: ${manifest.slug}@${manifest.version} is now published and active!`);
                console.log(`  Play URL:      ${apiBase}/play/${manifest.slug}`);
                console.log(`  Shortlink:     https://game.orbisloom.com/${manifest.slug}`);
            } else {
                console.log(`\n✓ SUBMITTED FOR REVIEW: ${manifest.slug}@${manifest.version} is now staged on OrbisLoom Play!`);
                if (isDevAuth) {
                    console.log(`  Developer Hub: ${apiBase}/publish  (in-page sandbox QA & review status, or run \`npx @orbisloom/arcade-sdk status\`)`);
                } else {
                    console.log(`  Developer Hub: ${apiBase}/publish  (run \`npx @orbisloom/arcade-sdk login\` to test in the hosted sandbox & track review status)`);
                }
                console.log(`  After Review:  ${apiBase}/play/${manifest.slug}  (shortlink: https://game.orbisloom.com/${manifest.slug})`);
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
