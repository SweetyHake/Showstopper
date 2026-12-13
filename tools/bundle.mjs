#!/usr/bin/env node
/**
 * Bundle & minify Showstopper (Free + Plus) JS and CSS into `dist/` via esbuild.
 *
 * Usage:
 *   node tools/bundle.mjs           # single build (expects tsc output in scripts/)
 *   node tools/bundle.mjs --watch   # parallel `tsc --watch` + esbuild watch
 */

import { existsSync, mkdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import * as esbuild from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUS_DIR = path.join(ROOT, 'plus');
const WATCH = process.argv.includes('--watch');

const FREE_JS_ENTRIES = [
    './scripts/main.mjs',
    './scripts/core/time-dilation.mjs',
    './scripts/general/mesh-animator.mjs',
    './scripts/general/cinematic-bars.mjs',
    './scripts/general/drag-preview.mjs',
    './scripts/general/drag-attack.mjs',
    './scripts/player-portraits.mjs',
    './scripts/animations/attack.mjs',
    './scripts/animations/attack-triggers.mjs',
    './scripts/animations/token-movement.mjs',
    './scripts/general/smooth-camera.mjs',
    './scripts/general/smooth-scroll.mjs',
    './scripts/general/door-lighting.mjs',
    './scripts/general/door-peek.mjs',
    './scripts/general/immersive-vision.mjs',
    './scripts/vignette/vignette.js',
    './scripts/general/damage-numbers.mjs',
    './scripts/general/inventory-notifications.mjs',
    './scripts/blood/entry.mjs',
    './scripts/integrations/boundless-ux/index.mjs',
];

const FREE_CSS_ENTRIES = [
    './styles/main.css',
    './styles/inventory-notifications.css',
    './styles/vignette.css',
    './styles/stats.css',
    './styles/blood.css',
    './styles/boundless-integration.css',
    './styles/drag-attack.css',
    './styles/smooth-ui.css',
];

const PLUS_JS_ENTRIES = [
    './scripts/main.mjs',
];

const PLUS_CSS_ENTRIES = [
    './styles/plus.css',
];

function fmtKB(bytes) {
    return `${(bytes / 1024).toFixed(1)} KB`;
}

function makeReportPlugin(label, outfile) {
    let t0 = 0;
    return {
        name: `report-${label}`,
        setup(build) {
            build.onStart(() => {
                t0 = performance.now();
            });
            build.onEnd((result) => {
                const ms = Math.round(performance.now() - t0);
                if (result.errors.length > 0) {
                    console.error(`[bundle] ${label} FAILED (${result.errors.length} error(s), ${ms} ms)`);
                    return;
                }
                const outBytes = existsSync(outfile) ? statSync(outfile).size : 0;
                const inputs = result.metafile ? Object.values(result.metafile.inputs) : [];
                const inCount = inputs.length;
                const inBytes = inputs.reduce((sum, i) => sum + (i.bytes || 0), 0);
                const ratio = inBytes > 0 ? Math.round((1 - outBytes / inBytes) * 100) : 0;
                console.log(
                    `[bundle] ${label}: ${inCount} files (${fmtKB(inBytes)}) -> ${fmtKB(outBytes)} (-${ratio}%, ${ms} ms)`
                );
            });
        },
    };
}

function createJsConfig(label, resolveDir, entries, outfile) {
    mkdirSync(path.dirname(outfile), { recursive: true });
    return {
        stdin: {
            contents: entries.map((e) => `import ${JSON.stringify(e)};`).join('\n') + '\n',
            resolveDir,
            sourcefile: `__entry_${label}.mjs`,
            loader: 'js',
        },
        bundle: true,
        format: 'esm',
        platform: 'browser',
        target: ['es2022'],
        minify: true,
        keepNames: true,
        sourcemap: true,
        legalComments: 'none',
        metafile: true,
        outfile,
        plugins: [makeReportPlugin(label, outfile)],
    };
}

function createCssConfig(label, resolveDir, entries, outfile) {
    mkdirSync(path.dirname(outfile), { recursive: true });
    return {
        stdin: {
            contents: entries.map((e) => `@import ${JSON.stringify(e)};`).join('\n') + '\n',
            resolveDir,
            sourcefile: `__entry_${label}.css`,
            loader: 'css',
        },
        bundle: true,
        target: ['chrome115', 'firefox115', 'safari16'],
        minify: true,
        sourcemap: true,
        legalComments: 'none',
        metafile: true,
        outfile,
        plugins: [makeReportPlugin(label, outfile)],
    };
}

function buildConfigs() {
    const configs = [
        createJsConfig(
            'showstopper.mjs',
            ROOT,
            FREE_JS_ENTRIES,
            path.join(ROOT, 'dist', 'showstopper.mjs')
        ),
        createCssConfig(
            'showstopper.css',
            ROOT,
            FREE_CSS_ENTRIES,
            path.join(ROOT, 'dist', 'showstopper.css')
        ),
    ];

    if (existsSync(path.join(PLUS_DIR, 'module.json'))) {
        configs.push(
            createJsConfig(
                'showstopper-plus.mjs',
                PLUS_DIR,
                PLUS_JS_ENTRIES,
                path.join(PLUS_DIR, 'dist', 'showstopper-plus.mjs')
            ),
            createCssConfig(
                'showstopper-plus.css',
                PLUS_DIR,
                PLUS_CSS_ENTRIES,
                path.join(PLUS_DIR, 'dist', 'showstopper-plus.css')
            )
        );
    }

    return configs;
}

async function main() {
    const configs = buildConfigs();

    if (!WATCH) {
        const t0 = performance.now();
        await Promise.all(configs.map((cfg) => esbuild.build(cfg)));
        console.log(`[bundle] Done in ${Math.round(performance.now() - t0)} ms`);
        return;
    }

    const tscBin = path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
    const tscProc = spawn(process.execPath, [tscBin, '--watch', '--preserveWatchOutput'], {
        cwd: ROOT,
        stdio: 'inherit',
    });

    const contexts = await Promise.all(configs.map((cfg) => esbuild.context(cfg)));
    await Promise.all(contexts.map((ctx) => ctx.watch()));
    console.log('[bundle] Watching for changes (tsc + esbuild)...');

    const shutdown = async () => {
        tscProc.kill();
        await Promise.all(contexts.map((ctx) => ctx.dispose()));
        process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
