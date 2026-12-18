#!/usr/bin/env node
/**
 * One-command release helper for @orbisloom/arcade-sdk (GitHub OIDC Trusted Publishing by default).
 */
import fs from 'node:fs';
import path from 'node:path';
import { execSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REGISTRY = 'https://registry.npmjs.org/';
const PKG_PATH = path.join(ROOT, 'package.json');

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith('--') && !a.includes('=')));
const dryRun = flags.has('--dry-run');
const localPublish = flags.has('--local');
const noPush = flags.has('--no-push');
const noTag = flags.has('--no-tag');
const allowDirty = flags.has('--allow-dirty');

const otpFlag = args.find((a) => a.startsWith('--otp='));
const cliOtp = otpFlag ? otpFlag.slice('--otp='.length).trim() : '';

const bumpArg = args.find((a) => !a.startsWith('--')) || 'patch';
const validBumps = new Set(['patch', 'minor', 'major', 'prepatch', 'preminor', 'premajor', 'prerelease']);
const semverRe = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
if (!validBumps.has(bumpArg) && !semverRe.test(bumpArg)) {
    console.error(`[release] Invalid version bump "${bumpArg}"`);
    process.exit(1);
}

function run(cmd) {
    console.log(`\n> ${cmd}`);
    execSync(cmd, { cwd: ROOT, stdio: 'inherit' });
}

function capture(cmd) {
    return execSync(cmd, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function readPkg() {
    return JSON.parse(fs.readFileSync(PKG_PATH, 'utf8'));
}

const pkgBefore = readPkg();
if (!dryRun && !allowDirty) {
    const status = capture('git status --porcelain');
    if (status) {
        console.error('[release] Working tree is dirty. Commit changes first or pass --allow-dirty:\n' + status);
        process.exit(1);
    }
}

run('npm run check');
run(`node ./dist/cli.mjs --version`);

if (dryRun) {
    run('npm pack --dry-run');
    console.log('\n[release] DRY-RUN passed.\n');
    process.exit(0);
}

const pkgBackup = fs.readFileSync(PKG_PATH, 'utf8');
let committed = false;

try {
    run(`npm version ${bumpArg} --no-git-tag-version`);
    const newVersion = readPkg().version;

    if (localPublish) {
        const pubArgs = ['publish', '--ignore-scripts', '--access', 'public', `--registry=${REGISTRY}`];
        if (cliOtp) pubArgs.push(`--otp=${cliOtp}`);
        const res = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', pubArgs, {
            cwd: ROOT,
            stdio: 'inherit',
            shell: process.platform === 'win32',
        });
        if (res.status !== 0) {
            fs.writeFileSync(PKG_PATH, pkgBackup, 'utf8');
            process.exit(res.status ?? 1);
        }
    }

    run('git add package.json');
    run(`git commit -m "chore(release): v${newVersion}"`);
    committed = true;

    if (!noTag) run(`git tag -a v${newVersion} -m "v${newVersion}"`);
    if (!noPush) run(noTag ? 'git push origin main' : 'git push origin main --follow-tags');

    console.log(`\nPublished tag v${newVersion} -> https://github.com/OrbisLoom/arcade-sdk/actions/workflows/publish.yml`);
} catch (err) {
    if (!committed) fs.writeFileSync(PKG_PATH, pkgBackup, 'utf8');
    console.error('[release] Failed:', err);
    process.exit(1);
}
