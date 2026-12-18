#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const ROOT = path.resolve(import.meta.dirname, '..');
const DIST = path.join(ROOT, 'dist');

function resolveToolRequire() {
    const localPkg = path.join(ROOT, 'package.json');
    const parentPkg = path.resolve(ROOT, '..', 'package.json');
    if (fs.existsSync(path.join(ROOT, 'node_modules', 'esbuild'))) {
        return { req: createRequire(localPkg), nmRoot: path.join(ROOT, 'node_modules') };
    }
    if (fs.existsSync(parentPkg) && fs.existsSync(path.resolve(ROOT, '..', 'node_modules', 'esbuild'))) {
        return { req: createRequire(parentPkg), nmRoot: path.resolve(ROOT, '..', 'node_modules') };
    }
    return { req: createRequire(localPkg), nmRoot: path.join(ROOT, 'node_modules') };
}

const { req, nmRoot } = resolveToolRequire();
const esbuild = req('esbuild');

fs.rmSync(DIST, { recursive: true, force: true });
fs.mkdirSync(DIST, { recursive: true });

// 1. Emit .d.ts declarations via tsc
const tscBin = path.join(nmRoot, 'typescript', 'bin', 'tsc');
const tscRes = spawnSync(
    process.execPath,
    [tscBin, '-p', path.join(ROOT, 'tsconfig.build.json'), '--emitDeclarationOnly', '--outDir', DIST],
    { cwd: ROOT, encoding: 'utf8', stdio: 'pipe' },
);
if (tscRes.status !== 0) {
    console.error('[arcade-sdk] TypeScript declaration build failed:\n', tscRes.stdout, tscRes.stderr);
    process.exit(1);
}

// 2. Bundle ESM runtime entrypoints (client, host, protocol)
await esbuild.build({
    entryPoints: {
        index: path.join(ROOT, 'src/index.ts'),
        'host/index': path.join(ROOT, 'src/host/index.ts'),
        'protocol/index': path.join(ROOT, 'src/protocol/index.ts'),
    },
    outdir: DIST,
    bundle: true,
    format: 'esm',
    target: 'es2022',
    splitting: false,
    sourcemap: false,
});

// 3. Bundle ultra-compact single-file CDN IIFE (`window.OrbisArcade`)
const iifeOut = path.join(DIST, 'arcade-sdk.min.js');
await esbuild.build({
    entryPoints: [path.join(ROOT, 'src/iife.ts')],
    outfile: iifeOut,
    bundle: true,
    minify: true,
    format: 'iife',
    target: 'es2020',
    sourcemap: false,
});

// 4. Bundle standalone Node CLI (`orbis-arcade` -> `dist/cli.mjs`, zero runtime esbuild required!)
const cliOut = path.join(DIST, 'cli.mjs');
await esbuild.build({
    entryPoints: [path.join(ROOT, 'cli/cli.ts')],
    outfile: cliOut,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    external: ['playwright'],
    banner: { js: '#!/usr/bin/env node' },
});
fs.chmodSync(cliOut, 0o755);

const rawBytes = fs.statSync(iifeOut).size;
const gzBytes = zlib.gzipSync(fs.readFileSync(iifeOut), { level: 9 }).length;
if (gzBytes > 5120) {
    console.error(`[arcade-sdk] Size budget exceeded: arcade-sdk.min.js is ${gzBytes} B gzipped (budget <= 5120 B)`);
    process.exit(1);
}
console.log(
    `[arcade-sdk] Built cleanly: arcade-sdk.min.js = ${rawBytes} B raw / ${gzBytes} B gzip (<= 5120 B) + dist/cli.mjs`,
);
