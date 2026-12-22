/**
 * Finisher Warmup — eliminates first-frame hitches, WebGL shader-compilation stalls,
 * procedural texture baking spikes, WebAudio reverb/noise generation, and cold
 * Sequencer/PSFX asset fetches during finisher playback.
 *
 * Runs automatically in small, non-blocking idle slices after `canvasReady` and
 * `sequencerReady`, plus performs an immediate priority warm-up for the active
 * finisher during its `playLeadIn()` camera glide.
 *
 * Safe no-op in headless Node smoke tests (no `window` / `document` / `renderer`).
 */
import { effectRegistry } from '../registry.mjs';
import { warmupFinisherEnginePrimitives } from './finisher-engine.mjs';
import { warmupFinisherAudio } from './finisher-audio.mjs';
import { getCorpseHolesFilterClass } from './corpse-holes.mjs';
import { hasSequencer, hasJB2A } from './finisher-integrations.mjs';
import { preloadPsfxKeys } from '../../core/psfx-audio.mjs';
import { isRingToken, resolveRingSheetUrl, loadRingFrames } from '../../general/token-ring.mjs';
const RING_ONLY_ART = 'modules/showstopper/assets/ring-blank.png';
/** Maximum variant files preloaded per JB2A database key (keeps Sequencer's 512MB LRU cache lean). */
const MAX_JB2A_FILES_PER_KEY = 3;
/** Files per idle batch when warming JB2A WebM clips in the background. */
const JB2A_BATCH_SIZE = 4;
/** Pause between background JB2A batches so map pan/zoom stays 60+ FPS. */
const JB2A_BATCH_DELAY_MS = 90;
const _registeredJb2a = new Set();
const _registeredPsfx = [];
const _registeredPsfxSig = new Set();
const _customWarmups = [];
const _customWarmed = new WeakSet();
const _preloadedJb2aUrls = new Set();
const _preloadedSounds = new Set();
const _preloadedRings = new Set();
let _warmedRendererRef = null;
let _ringBlankLoaded = false;
let _sceneWarmupEpoch = 0;
let _jb2aDrainRunning = false;
const _jb2aQueue = [];
const _pendingTimers = new Set();
const _pendingIdles = new Set();
function isBrowserEnv() {
    return typeof window !== 'undefined' && typeof document !== 'undefined';
}
function scheduleIdle(fn, delayMs = 0, idleTimeoutMs = 1500) {
    if (!isBrowserEnv())
        return;
    const epoch = _sceneWarmupEpoch;
    const run = () => {
        if (epoch !== _sceneWarmupEpoch)
            return;
        if (typeof requestIdleCallback === 'function') {
            let handle = null;
            handle = requestIdleCallback(() => {
                _pendingIdles.delete(handle);
                if (epoch !== _sceneWarmupEpoch)
                    return;
                try {
                    fn();
                }
                catch { /* warmup is strictly best-effort */ }
            }, { timeout: idleTimeoutMs });
            _pendingIdles.add(handle);
        }
        else {
            try {
                fn();
            }
            catch { /* noop */ }
        }
    };
    if (delayMs > 0) {
        let tid = null;
        tid = setTimeout(() => {
            _pendingTimers.delete(tid);
            run();
        }, delayMs);
        tid?.unref?.();
        _pendingTimers.add(tid);
    }
    else {
        run();
    }
}
function cancelScheduledWarmup() {
    _sceneWarmupEpoch++;
    for (const tid of _pendingTimers) {
        try {
            clearTimeout(tid);
        }
        catch { /* noop */ }
    }
    _pendingTimers.clear();
    for (const hid of _pendingIdles) {
        try {
            if (typeof cancelIdleCallback === 'function')
                cancelIdleCallback(hid);
        }
        catch { /* noop */ }
    }
    _pendingIdles.clear();
    _jb2aDrainRunning = false;
}
/**
 * Compiles all finisher WebGL shader programs (Sprite NORMAL/ADD, ColorMatrixFilter
 * for impactFrame, CorpseHolesFilter for perforated corpses, SmoothGraphics) and
 * uploads procedural finisher textures into VRAM via one tiny 16x16 offscreen render.
 */
function warmupGpuShadersAndTextures() {
    if (!isBrowserEnv())
        return false;
    const textures = warmupFinisherEnginePrimitives();
    const renderer = globalThis.canvas?.app?.renderer;
    if (!renderer || typeof renderer.render !== 'function')
        return false;
    if (_warmedRendererRef === renderer)
        return true;
    if (typeof PIXI?.RenderTexture?.create !== 'function' || typeof PIXI?.Container !== 'function') {
        return false;
    }
    let rt = null;
    let stage = null;
    const tempFilters = [];
    try {
        rt = PIXI.RenderTexture.create({ width: 16, height: 16, resolution: 1 });
        stage = new PIXI.Container();
        const ADD_BLEND = PIXI.BLEND_MODES?.ADD ?? 'add';
        const NORMAL_BLEND = PIXI.BLEND_MODES?.NORMAL ?? 'normal';
        // 1. Upload all ParticleTextures + beam texture & warm NORMAL + ADD batch shaders
        for (let i = 0; i < textures.length; i++) {
            const tex = textures[i];
            if (!tex)
                continue;
            try {
                renderer.texture?.bind?.(tex.baseTexture ?? tex);
            }
            catch { /* noop */ }
            const sp = new PIXI.Sprite(tex);
            sp.width = 4;
            sp.height = 4;
            sp.blendMode = i % 2 === 0 ? NORMAL_BLEND : ADD_BLEND;
            stage.addChild(sp);
        }
        const baseTex = textures[0] ?? PIXI.Texture?.WHITE;
        // 2. Pre-compile ColorMatrixFilter shader (used by impactFrame)
        try {
            const CMF = PIXI.ColorMatrixFilter ?? PIXI.filters?.ColorMatrixFilter;
            if (typeof CMF === 'function' && baseTex) {
                const cmf = new CMF();
                cmf.matrix = [0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 1, 0];
                tempFilters.push(cmf);
                const sp = new PIXI.Sprite(baseTex);
                sp.width = 8;
                sp.height = 8;
                sp.filters = [cmf];
                stage.addChild(sp);
            }
        }
        catch { /* ColorMatrixFilter optional */ }
        // 3. Pre-compile CorpseHolesFilter GLSL shader (heavy loop shader used by ranged/piercing finishers)
        try {
            const CorpseFilterCls = getCorpseHolesFilterClass();
            if (typeof CorpseFilterCls === 'function' && baseTex) {
                const cf = new CorpseFilterCls(null, {
                    tint: 0xffffff,
                    holes: [{ nx: 0, ny: 0, nr: 0.12, jaggedness: 0.24, seed: 1, scorch: true, bloodDisabled: false }]
                });
                tempFilters.push(cf);
                const sp = new PIXI.Sprite(baseTex);
                sp.width = 8;
                sp.height = 8;
                sp.filters = [cf];
                stage.addChild(sp);
            }
        }
        catch { /* CorpseHolesFilter optional */ }
        // 4. Warm PIXI.Graphics / SmoothGraphics polygon & stroke pipeline
        try {
            if (typeof PIXI.Graphics === 'function') {
                const g = new PIXI.Graphics();
                g.beginFill(0xffffff, 0.5);
                g.drawPolygon([0, 0, 12, 2, 10, 12, 2, 10]);
                g.drawCircle(8, 8, 4);
                g.endFill();
                g.lineStyle(2, 0xffffff, 0.8);
                g.moveTo(0, 0);
                g.lineTo(14, 14);
                stage.addChild(g);
            }
        }
        catch { /* noop */ }
        renderer.render(stage, { renderTexture: rt, clear: true });
        // 5. Warm WebGL FBO readback driver path on a tiny 16x16 RT (~1KB)
        try {
            renderer.extract?.canvas?.(rt);
        }
        catch { /* noop */ }
        _warmedRendererRef = renderer;
        return true;
    }
    catch {
        return false;
    }
    finally {
        try {
            stage?.destroy?.({ children: true, texture: false, baseTexture: false });
        }
        catch { /* noop */ }
        for (const f of tempFilters) {
            try {
                f?.destroy?.();
            }
            catch { /* noop */ }
        }
        try {
            rt?.destroy?.(true);
        }
        catch { /* noop */ }
    }
}
/** Runs all registered custom warm-up hooks (e.g. procedural thrown-weapon textures in Plus). */
function runCustomWarmups() {
    for (const fn of _customWarmups) {
        if (_customWarmed.has(fn))
            continue;
        _customWarmed.add(fn);
        try {
            const res = fn();
            if (res && typeof res.catch === 'function') {
                res.catch(() => { });
            }
        }
        catch { /* noop */ }
    }
}
/** Resolves a list of JB2A DB keys or file URLs to deduplicated concrete file URLs (capped per key). */
function resolveJb2aUrls(entries, maxPerKey = MAX_JB2A_FILES_PER_KEY) {
    if (!hasSequencer())
        return [];
    const db = globalThis.Sequencer?.Database;
    const out = [];
    const localSeen = new Set();
    for (const raw of entries) {
        if (typeof raw !== 'string' || !raw)
            continue;
        if (raw.startsWith('jb2a.')) {
            if (!hasJB2A())
                continue;
            try {
                if (!db?.entryExists?.(raw))
                    continue;
                const files = db.getAllFileEntries?.(raw);
                if (Array.isArray(files) && files.length) {
                    const cap = Math.min(files.length, maxPerKey);
                    for (let i = 0; i < cap; i++) {
                        const url = files[i];
                        if (typeof url === 'string' && url && !_preloadedJb2aUrls.has(url) && !localSeen.has(url)) {
                            localSeen.add(url);
                            out.push(url);
                        }
                    }
                }
            }
            catch { /* skip unknown DB path */ }
        }
        else if (!_preloadedJb2aUrls.has(raw) && !localSeen.has(raw)) {
            localSeen.add(raw);
            out.push(raw);
        }
    }
    return out;
}
function enqueueJb2aUrls(urls, priority = false) {
    if (!urls.length)
        return;
    if (priority) {
        for (let i = urls.length - 1; i >= 0; i--) {
            const u = urls[i];
            if (!_preloadedJb2aUrls.has(u))
                _jb2aQueue.unshift(u);
        }
    }
    else {
        for (const u of urls) {
            if (!_preloadedJb2aUrls.has(u))
                _jb2aQueue.push(u);
        }
    }
    if (!_jb2aDrainRunning)
        drainJb2aQueue();
}
function drainJb2aQueue() {
    if (!isBrowserEnv() || !hasSequencer()) {
        _jb2aDrainRunning = false;
        return;
    }
    const preloader = globalThis.Sequencer?.Preloader;
    if (typeof preloader?.preload !== 'function') {
        _jb2aDrainRunning = false;
        return;
    }
    const batch = [];
    while (batch.length < JB2A_BATCH_SIZE && _jb2aQueue.length > 0) {
        const u = _jb2aQueue.shift();
        if (_preloadedJb2aUrls.has(u))
            continue;
        _preloadedJb2aUrls.add(u);
        batch.push(u);
    }
    if (!batch.length) {
        _jb2aDrainRunning = false;
        return;
    }
    _jb2aDrainRunning = true;
    const epoch = _sceneWarmupEpoch;
    Promise.resolve()
        .then(() => preloader.preload(batch, false))
        .catch(() => {
        // On failure remove from preloaded set so a later explicit run can retry
        for (const u of batch)
            _preloadedJb2aUrls.delete(u);
    })
        .finally(() => {
        if (epoch !== _sceneWarmupEpoch) {
            _jb2aDrainRunning = false;
            return;
        }
        if (_jb2aQueue.length > 0) {
            scheduleIdle(() => drainJb2aQueue(), JB2A_BATCH_DELAY_MS, 2000);
        }
        else {
            _jb2aDrainRunning = false;
        }
    });
}
function collectEffectSequencerPaths(effectClass) {
    const paths = [];
    const defs = effectClass?.sequencer;
    if (Array.isArray(defs)) {
        for (const d of defs) {
            if (!d?.file)
                continue;
            if (Array.isArray(d.file)) {
                for (const f of d.file)
                    if (typeof f === 'string')
                        paths.push(f);
            }
            else if (typeof d.file === 'string') {
                paths.push(d.file);
            }
        }
    }
    const extra = effectClass?.warmupJb2a;
    if (Array.isArray(extra)) {
        for (const f of extra)
            if (typeof f === 'string')
                paths.push(f);
    }
    return paths;
}
function warmupRingForToken(token) {
    try {
        const doc = token?.document;
        if (!doc || !isRingToken(doc))
            return;
        const sheetUrl = resolveRingSheetUrl(doc) || CONFIG?.Token?.ring?.spritesheet || '';
        const sizeCells = Math.max(1, Math.round(Math.max(Number(doc.width) || 1, Number(doc.height) || 1)));
        const key = `${sheetUrl}|${sizeCells}`;
        if (_preloadedRings.has(key))
            return;
        _preloadedRings.add(key);
        void loadRingFrames(sheetUrl || null, sizeCells).catch(() => {
            _preloadedRings.delete(key);
        });
    }
    catch { /* noop */ }
}
function warmupSceneRings() {
    try {
        const worldSheet = globalThis.CONFIG?.Token?.ring?.spritesheet ?? null;
        if (worldSheet) {
            for (const sz of [1, 2]) {
                const key = `${worldSheet}|${sz}`;
                if (!_preloadedRings.has(key)) {
                    _preloadedRings.add(key);
                    void loadRingFrames(worldSheet, sz).catch(() => { _preloadedRings.delete(key); });
                }
            }
        }
        const tokens = globalThis.canvas?.tokens?.placeables;
        if (Array.isArray(tokens)) {
            for (const tok of tokens)
                warmupRingForToken(tok);
        }
    }
    catch { /* noop */ }
}
function warmupStaticAssetsAndSounds() {
    // 1. ring-blank.png used by ringOnly aftermath finishers
    if (!_ringBlankLoaded) {
        _ringBlankLoaded = true;
        try {
            const loader = globalThis.foundry?.canvas?.loadTexture ?? globalThis.loadTexture;
            if (typeof loader === 'function') {
                void Promise.resolve(loader(RING_ONLY_ART)).catch(() => { _ringBlankLoaded = false; });
            }
        }
        catch {
            _ringBlankLoaded = false;
        }
    }
    // 2. Any custom soundPath configured on registered finishers
    try {
        const preloadSound = globalThis.foundry?.audio?.AudioHelper?.preloadSound;
        if (typeof preloadSound === 'function') {
            const finishers = effectRegistry.getByCategory('finishers');
            for (const f of finishers) {
                const p = f?.getSoundPath?.();
                if (typeof p === 'string' && p && !_preloadedSounds.has(p)) {
                    _preloadedSounds.add(p);
                    void Promise.resolve(preloadSound.call(globalThis.foundry.audio.AudioHelper, p))
                        .catch(() => { _preloadedSounds.delete(p); });
                }
            }
        }
    }
    catch { /* noop */ }
}
function warmupAllMedia() {
    // 1. PSFX audio decode cache (non-blocking batched WebAudio decode)
    if (_registeredPsfx.length) {
        try {
            preloadPsfxKeys(_registeredPsfx);
        }
        catch { /* noop */ }
    }
    // 2. Sequencer JB2A WebM clips
    if (hasSequencer()) {
        const allKeys = new Set(_registeredJb2a);
        try {
            const finishers = effectRegistry.getByCategory('finishers');
            for (const f of finishers) {
                for (const p of collectEffectSequencerPaths(f))
                    allKeys.add(p);
            }
        }
        catch { /* noop */ }
        const urls = resolveJb2aUrls(allKeys, MAX_JB2A_FILES_PER_KEY);
        enqueueJb2aUrls(urls, false);
    }
}
/* ------------------------------- Public API ------------------------------- */
/**
 * Registers additional JB2A paths, PSFX audio keys, and/or custom warmup callbacks
 * (used by `showstopper-plus` and third-party finisher packs).
 */
export function registerFinisherWarmup(opts = {}) {
    let addedMedia = false;
    if (Array.isArray(opts.jb2a)) {
        for (const p of opts.jb2a) {
            if (typeof p === 'string' && p && !_registeredJb2a.has(p)) {
                _registeredJb2a.add(p);
                addedMedia = true;
            }
        }
    }
    if (Array.isArray(opts.psfx)) {
        for (const k of opts.psfx) {
            const sig = Array.isArray(k) ? k.join('|') : String(k ?? '');
            if (sig && !_registeredPsfxSig.has(sig)) {
                _registeredPsfxSig.add(sig);
                _registeredPsfx.push(k);
                addedMedia = true;
            }
        }
    }
    if (opts.custom) {
        const list = Array.isArray(opts.custom) ? opts.custom : [opts.custom];
        for (const fn of list) {
            if (typeof fn === 'function' && !_customWarmups.includes(fn)) {
                _customWarmups.push(fn);
            }
        }
    }
    // If the canvas is already live when a pack registers late, schedule warm-up cleanly
    if (isBrowserEnv() && globalThis.canvas?.ready) {
        scheduleIdle(() => {
            runCustomWarmups();
            if (addedMedia)
                warmupAllMedia();
        }, 300, 1500);
    }
}
/**
 * Schedules the full multi-stage finisher warm-up pipeline (safe to call repeatedly;
 * already-warmed shaders, textures, audio buffers, and media URLs are skipped).
 */
export function warmupFinisherPipeline({ immediate = false } = {}) {
    if (!isBrowserEnv())
        return;
    // Stage 1: GPU shaders, procedural textures, blood particles, DOM cinema chrome, WebAudio IR
    const stage1 = () => {
        warmupGpuShadersAndTextures();
        try {
            globalThis.showstopper?.blood?.warmup?.();
        }
        catch { /* noop */ }
        warmupFinisherAudio();
        runCustomWarmups();
        warmupStaticAssetsAndSounds();
    };
    if (immediate) {
        stage1();
        warmupSceneRings();
        warmupAllMedia();
        return;
    }
    scheduleIdle(stage1, 220, 1200);
    scheduleIdle(() => warmupSceneRings(), 650, 1800);
    scheduleIdle(() => warmupAllMedia(), 1050, 2200);
}
/**
 * Priority warm-up invoked right as a finisher begins (before `playLeadIn()` glides the
 * camera): guarantees GPU shaders, blood particles, token ring frames, custom audio,
 * and this finisher's Sequencer clips are hot before choreography frame 0.
 */
export function warmupForFinisherRun(effectClass, token = null, attacker = null) {
    if (!isBrowserEnv())
        return;
    // Synchronous micro-checks (each is an O(1) boolean guard once already warm)
    warmupGpuShadersAndTextures();
    try {
        globalThis.showstopper?.blood?.warmup?.();
    }
    catch { /* noop */ }
    warmupFinisherAudio();
    runCustomWarmups();
    // Non-blocking priority preload during the ~540–1080ms lead-in window
    if (token)
        warmupRingForToken(token);
    if (attacker)
        warmupRingForToken(attacker);
    try {
        const soundPath = effectClass?.getSoundPath?.();
        const preloadSound = globalThis.foundry?.audio?.AudioHelper?.preloadSound;
        if (typeof soundPath === 'string' && soundPath && typeof preloadSound === 'function' && !_preloadedSounds.has(soundPath)) {
            _preloadedSounds.add(soundPath);
            void Promise.resolve(preloadSound.call(globalThis.foundry.audio.AudioHelper, soundPath))
                .catch(() => { _preloadedSounds.delete(soundPath); });
        }
    }
    catch { /* noop */ }
    if (hasSequencer()) {
        const ownPaths = collectEffectSequencerPaths(effectClass);
        if (ownPaths.length) {
            const urls = resolveJb2aUrls(ownPaths, MAX_JB2A_FILES_PER_KEY);
            if (urls.length) {
                const preloader = globalThis.Sequencer?.Preloader;
                if (typeof preloader?.preload === 'function') {
                    for (const u of urls)
                        _preloadedJb2aUrls.add(u);
                    void Promise.resolve(preloader.preload(urls, false)).catch(() => {
                        for (const u of urls)
                            _preloadedJb2aUrls.delete(u);
                    });
                }
            }
        }
    }
}
/** Diagnostic snapshot for console inspection (`showstopper.finishers.warmupStatus()`). */
export function getFinisherWarmupStatus() {
    return {
        gpuWarmed: Boolean(_warmedRendererRef && _warmedRendererRef === globalThis.canvas?.app?.renderer),
        ringBlankLoaded: _ringBlankLoaded,
        ringsWarmed: _preloadedRings.size,
        soundsWarmed: _preloadedSounds.size,
        jb2aRegistered: _registeredJb2a.size,
        jb2aPreloaded: _preloadedJb2aUrls.size,
        jb2aQueued: _jb2aQueue.length,
        psfxRegistered: _registeredPsfx.length,
        customRegistered: _customWarmups.length
    };
}
/* ------------------------------ Lifecycle Hooks ------------------------------ */
if (isBrowserEnv() && typeof Hooks !== 'undefined') {
    Hooks.on('canvasReady', () => {
        warmupFinisherPipeline();
    });
    Hooks.once('sequencerReady', () => {
        if (globalThis.canvas?.ready) {
            scheduleIdle(() => warmupAllMedia(), 900, 2000);
        }
    });
    Hooks.on('canvasTearDown', () => {
        cancelScheduledWarmup();
        // Reset per-scene rings cache? Keep sheet caches since PIXI/fetch caches persist across scenes,
        // but cancel pending idle work cleanly.
    });
}
