/**
 * Optional integration with the Wild Canvas module (`burn-living-map`).
 *
 * Capabilities:
 *  1. Water / swamp surface detection at a canvas point (via Wild Canvas's
 *     `api.surfaceUnder`, scene region flags, and bridge `cut` regions).
 *  2. Water / swamp splash effects (ripples under tokens, arcing droplets
 *     over tokens, and Wild Canvas's native splash audio) triggered by
 *     Showstopper jump takeoffs, jump landings, and plunges into water.
 *
 * Safe to import in headless Node smoke harnesses and when Wild Canvas is not installed.
 */
const WILD_CANVAS_ID = 'burn-living-map';
const UNDER_TOKENS = 650;
const ABOVE_TOKENS = 800;
const SPLASH_CAP = 180;
const MUD_TINT = 0x9aa070;
const WATER_DROP_TINT = 0xe8f6ff;
const SWAMP_DROP_TINT = 0x6f7a45;
const SWAMP_BUBBLE_TINT = 0xdde4b8;
const SOUND_COOLDOWN_MS = 120;
let _underLayer = null;
let _overLayer = null;
let _rippleTex = null;
let _dropTex = null;
let _ticking = false;
const _live = [];
const _pool = [];
const _soundCooldown = new Map();
/* ---------------------------- module & settings ---------------------------- */
let _wcActiveCache = null;
let _wcHooksBound = false;
function _bindWildCanvasHooks() {
    if (_wcHooksBound)
        return;
    const H = globalThis.Hooks;
    if (typeof H?.on !== 'function')
        return;
    _wcHooksBound = true;
    const prefix = `${WILD_CANVAS_ID}.`;
    H.on('updateSetting', (setting) => {
        if (!setting?.key || String(setting.key).startsWith(prefix))
            _wcActiveCache = null;
    });
    H.on('closeSettingsConfig', () => { _wcActiveCache = null; });
}
/** Whether the Wild Canvas (`burn-living-map`) module is installed, active, and enabled. */
export function isWildCanvasActive() {
    try {
        const g = globalThis.game;
        const canCache = typeof globalThis.window !== 'undefined' && g?.ready === true;
        if (canCache) {
            _bindWildCanvasHooks();
            const now = performance.now();
            if (_wcActiveCache && now - _wcActiveCache.at < 1000)
                return _wcActiveCache.val;
            const mod = g?.modules?.get?.(WILD_CANVAS_ID);
            const val = Boolean(mod?.active) && g?.settings?.get?.(WILD_CANVAS_ID, 'enabled') !== false;
            _wcActiveCache = { val, at: now };
            return val;
        }
        const mod = g?.modules?.get?.(WILD_CANVAS_ID);
        if (!mod?.active)
            return false;
        return g?.settings?.get?.(WILD_CANVAS_ID, 'enabled') !== false;
    }
    catch {
        return false;
    }
}
function _isTokenSplashEnabled() {
    try {
        const g = globalThis.game;
        if (g?.settings?.get?.(WILD_CANVAS_ID, 'enabled') === false)
            return false;
        return g?.settings?.get?.(WILD_CANVAS_ID, 'tokenSplash') !== false;
    }
    catch {
        return true;
    }
}
function _isFootstepsAudioEnabled() {
    try {
        const g = globalThis.game;
        if (g?.settings?.get?.(WILD_CANVAS_ID, 'enabled') === false)
            return false;
        return g?.settings?.get?.(WILD_CANVAS_ID, 'footsteps') !== false;
    }
    catch {
        return false;
    }
}
/* ---------------------------- surface detection ---------------------------- */
function _pointInRegion(region, x, y, levelId) {
    if (!region)
        return false;
    if (levelId && typeof region.includedInLevel === 'function') {
        try {
            if (!region.includedInLevel(levelId))
                return false;
        }
        catch { /* ignore */ }
    }
    try {
        if (region.polygonTree?.testPoint)
            return Boolean(region.polygonTree.testPoint({ x, y }));
        if (typeof region.testPoint === 'function')
            return Boolean(region.testPoint({ x, y, elevation: 0 }));
    }
    catch { /* ignore */ }
    return false;
}
/**
 * Inspect Wild Canvas scene regions directly (covers `fountain`, `swamp`, `cut` bridges,
 * and scenes where `api.surfaceUnder` does not map `fountain` to `'water'`).
 */
function _regionEffectAt(scene, x, y, levelId) {
    const regions = scene?.regions;
    if (!regions)
        return undefined;
    let found;
    for (const region of regions) {
        const eff = region?.flags?.[WILD_CANVAS_ID]?.effect;
        if (!eff)
            continue;
        if (!['water', 'waterfall', 'fountain', 'swamp', 'lava', 'fire', 'cut'].includes(eff))
            continue;
        if (!_pointInRegion(region, x, y, levelId))
            continue;
        // A `cut` region (e.g. a bridge over water) keeps the surface dry regardless of regions below it
        if (eff === 'cut')
            return 'cut';
        if (found === undefined) {
            found = eff === 'waterfall' || eff === 'fountain' ? 'water' : eff;
        }
    }
    return found;
}
/**
 * Resolve the Wild Canvas surface type at `(x, y)` on `scene`:
 * checks Wild Canvas's public `api.surfaceUnder(scene, pt)` first (manual surface
 * behaviors, Wild Canvas regions, bridges, and Cartographer's surface grid) and
 * supplements it with `fountain` / `swamp` region checks.
 */
export function getWildCanvasSurfaceAt(scene, x, y, levelId = null, assumeActive = false) {
    if (!scene || (!assumeActive && !isWildCanvasActive()))
        return null;
    const px = Number(x);
    const py = Number(y);
    if (!Number.isFinite(px) || !Number.isFinite(py))
        return null;
    const regEff = _regionEffectAt(scene, px, py, levelId);
    if (regEff === 'cut')
        return null;
    try {
        const api = globalThis.game?.modules?.get?.(WILD_CANVAS_ID)?.api;
        if (typeof api?.surfaceUnder === 'function') {
            const under = api.surfaceUnder(scene, { x: px, y: py });
            if (under === 'water')
                return 'water';
            if (under === 'mud')
                return regEff === 'swamp' ? 'swamp' : 'mud';
            if (typeof under === 'string' && under) {
                // Explicit manual surface / bridge (`wood`, `stone`, etc.) takes precedence over regions beneath
                return under;
            }
        }
    }
    catch { /* fall back to region scan */ }
    return regEff ?? null;
}
/** Whether `(x, y)` lies on a Wild Canvas water surface (water, waterfall, fountain, or water grid cell). */
export function isWildCanvasWaterAt(scene, x, y, levelId = null, assumeActive = false) {
    return getWildCanvasSurfaceAt(scene, x, y, levelId, assumeActive) === 'water';
}
/** Whether `(x, y)` lies on a Wild Canvas surface that produces liquid splashes (`'water'` or `'swamp'`). */
export function isWildCanvasSplashSurfaceAt(scene, x, y, levelId = null) {
    const surf = getWildCanvasSurfaceAt(scene, x, y, levelId);
    if (surf === 'water')
        return 'water';
    if (surf === 'swamp' || surf === 'mud')
        return 'swamp';
    return null;
}
/**
 * Base floor elevation for `levelId` on the active scene (Foundry v14 multi-level support;
 * returns `0` on single-level scenes).
 */
function _baseElevationForLevel(scene, levelId) {
    const cv = globalThis.canvas;
    const lvl = (levelId && scene?.levels?.get?.(levelId))
        ?? cv?.level
        ?? null;
    const base = Number(lvl?.elevation?.base);
    if (Number.isFinite(base))
        return base;
    const bottom = Number(lvl?.elevation?.bottom);
    if (Number.isFinite(bottom))
        return bottom;
    return 0;
}
/**
 * Whether a token at `elevation` touches ground-level water on `levelId`
 * (matches Wild Canvas's `elevation <= 1` rule relative to the level's base floor).
 */
export function isElevationAtWaterLevel(elevation, scene = globalThis.canvas?.scene, levelId = null) {
    const elev = Number(elevation);
    if (!Number.isFinite(elev))
        return true;
    const base = _baseElevationForLevel(scene, levelId);
    return elev <= base + 1;
}
/* ----------------------------- splash visuals ----------------------------- */
function _bakeTexture(draw, size) {
    const P = globalThis.PIXI;
    const renderer = globalThis.canvas?.app?.renderer;
    if (!P?.Graphics || !renderer?.generateTexture)
        return null;
    const g = new P.Graphics();
    draw(g, size);
    const opts = {
        resolution: 1,
        region: new P.Rectangle(-size, -size, size * 2, size * 2)
    };
    if (P.MSAA_QUALITY?.HIGH !== undefined)
        opts.multisample = P.MSAA_QUALITY.HIGH;
    const tex = renderer.generateTexture(g, opts);
    g.destroy();
    return tex;
}
function _ensureTextures() {
    if (_rippleTex && !_rippleTex.destroyed && _dropTex && !_dropTex.destroyed)
        return true;
    _rippleTex = _bakeTexture((g, s) => {
        g.lineStyle(s * 0.07, 0xffffff, 0.9);
        g.drawCircle(0, 0, s * 0.9);
        g.lineStyle(s * 0.05, 0xffffff, 0.4);
        g.drawCircle(0, 0, s * 0.68);
    }, 32);
    _dropTex = _bakeTexture((g, s) => {
        for (let k = 8; k >= 1; k--) {
            g.beginFill(0xffffff, k === 1 ? 1 : 0.07);
            g.drawCircle(0, 0, (s * k) / 8);
            g.endFill();
        }
    }, 16);
    return Boolean(_rippleTex && _dropTex);
}
function _ensureLayers(elevation = 0) {
    const cv = globalThis.canvas;
    const P = globalThis.PIXI;
    if (!cv?.ready || !cv?.primary || !P?.Container)
        return false;
    const elev = Number.isFinite(Number(elevation)) ? Number(elevation) : 0;
    if (!_underLayer || _underLayer.destroyed || _underLayer.parent !== cv.primary) {
        _underLayer = new P.Container();
        _underLayer.name = 'showstopper.wildCanvasUnder';
        _underLayer.eventMode = 'none';
        _underLayer.interactiveChildren = false;
        _underLayer.elevation = elev;
        _underLayer.sortLayer = UNDER_TOKENS;
        _underLayer.sort = 2;
        cv.primary.addChild(_underLayer);
        cv.primary.sortDirty = true;
    }
    else if (_underLayer.elevation !== elev) {
        _underLayer.elevation = elev;
        cv.primary.sortDirty = true;
    }
    if (!_overLayer || _overLayer.destroyed || _overLayer.parent !== cv.primary) {
        _overLayer = new P.Container();
        _overLayer.name = 'showstopper.wildCanvasOver';
        _overLayer.eventMode = 'none';
        _overLayer.interactiveChildren = false;
        _overLayer.elevation = elev;
        _overLayer.sortLayer = ABOVE_TOKENS;
        _overLayer.sort = 2;
        cv.primary.addChild(_overLayer);
        cv.primary.sortDirty = true;
    }
    else if (_overLayer.elevation !== elev) {
        _overLayer.elevation = elev;
        cv.primary.sortDirty = true;
    }
    return true;
}
function _acquireSprite(tex, parent) {
    const P = globalThis.PIXI;
    const s = _pool.pop() ?? new P.Sprite();
    s.texture = tex;
    s.anchor.set(0.5);
    s.blendMode = P.BLEND_MODES?.NORMAL ?? 0;
    s.alpha = 0;
    s.rotation = 0;
    s.visible = true;
    parent.addChild(s);
    return s;
}
function _retireParticle(index) {
    const p = _live[index];
    _live.splice(index, 1);
    if (p.sprite) {
        p.sprite.parent?.removeChild(p.sprite);
        if (!p.sprite.destroyed)
            _pool.push(p.sprite);
    }
}
function _ease(v) {
    return v <= 0 ? 0 : v >= 1 ? 1 : v;
}
function _spawnRipple(token, x, y, grid, { size = 0.45, delay = 0, alpha = 0.45, tint = 0xffffff, life = 1.8, from = 0.25 } = {}) {
    if (_live.length >= SPLASH_CAP || !_underLayer || !_rippleTex)
        return;
    const s = _acquireSprite(_rippleTex, _underLayer);
    s.tint = tint;
    s.position.set(x, y);
    _live.push({
        kind: 'ripple',
        sprite: s,
        token,
        age: -delay,
        life,
        x,
        y,
        size: (grid * size) / 32,
        peak: alpha,
        from
    });
}
function _spawnDrops(token, cx, cy, r, grid, count, tint, surface, power = 1) {
    if (!_overLayer || !_dropTex)
        return;
    for (let k = 0; k < count; k++) {
        if (_live.length >= SPLASH_CAP)
            break;
        const a = Math.random() * Math.PI * 2;
        const v = grid * (0.65 + Math.random() * 0.95) * power;
        const x = cx + Math.cos(a) * r * 0.7;
        const y = cy + Math.sin(a) * r * 0.7;
        const sz = (grid * (0.036 + Math.random() * 0.032)) / 16;
        const s = _acquireSprite(_dropTex, _overLayer);
        s.tint = tint;
        s.scale.set(sz);
        s.position.set(x, y);
        _live.push({
            kind: 'drop',
            sprite: s,
            token,
            age: 0,
            life: 2.0,
            x,
            y,
            vx: Math.cos(a) * v * 0.55,
            vy: Math.sin(a) * v * 0.55,
            h: 0,
            vh: grid * (1.1 + Math.random() * 1.25) * power,
            size: sz,
            peak: 0.85,
            surface
        });
    }
}
function _spawnBubbles(token, cx, cy, r, grid, count) {
    if (!_underLayer || !_rippleTex)
        return;
    for (let k = 0; k < count; k++) {
        if (_live.length >= SPLASH_CAP)
            break;
        const a = Math.random() * Math.PI * 2;
        const d = r * (0.75 + Math.random() * 0.6);
        const x = cx + Math.cos(a) * d;
        const y = cy + Math.sin(a) * d;
        const sz = (grid * (0.07 + Math.random() * 0.07)) / 32;
        const s = _acquireSprite(_rippleTex, _underLayer);
        s.tint = SWAMP_BUBBLE_TINT;
        s.scale.set(sz);
        s.position.set(x, y);
        _live.push({
            kind: 'bubble',
            sprite: s,
            token,
            age: 0,
            life: 0.65 + Math.random() * 0.75,
            x,
            y,
            size: sz,
            peak: 0.8
        });
    }
}
function _tickSplash() {
    const cv = globalThis.canvas;
    if (!_live.length || !cv?.ready || !_underLayer || _underLayer.destroyed) {
        cv?.app?.ticker?.remove?.(_tickSplash);
        _ticking = false;
        return;
    }
    const dt = Math.min(Math.max((Number(cv.app?.ticker?.deltaMS) || 16.67) / 1000, 0), 0.1);
    const grid = Number(cv.grid?.size) || 100;
    for (let k = _live.length - 1; k >= 0; k--) {
        const p = _live[k];
        p.age += dt;
        if (p.age >= p.life) {
            _retireParticle(k);
            continue;
        }
        const s = p.sprite;
        if (!s || s.destroyed) {
            _retireParticle(k);
            continue;
        }
        if (p.kind === 'ripple') {
            if (p.age < 0) {
                s.alpha = 0;
                continue;
            }
            const f = p.age / p.life;
            const from = p.from ?? 0.25;
            s.scale.set(p.size * (from + (1.38 - from) * Math.sqrt(f)));
            s.alpha = p.peak * (1 - f) * _ease(p.age / 0.12);
        }
        else if (p.kind === 'drop') {
            p.vh = (p.vh ?? 0) - grid * 6 * dt;
            p.h = (p.h ?? 0) + p.vh * dt;
            p.x += (p.vx ?? 0) * dt;
            p.y += (p.vy ?? 0) * dt;
            s.position.set(p.x, p.y - Math.max(0, p.h));
            s.alpha = p.peak * _ease(p.age / 0.05);
            if (p.h < 0 && p.vh < 0) {
                p.age = p.life;
                if (p.surface === 'water') {
                    _spawnRipple(p.token, p.x, p.y, grid, { size: 0.09, alpha: 0.32 });
                }
            }
        }
        else if (p.kind === 'bubble') {
            const f = p.age / p.life;
            s.scale.set(p.size * Math.sqrt(f));
            s.alpha = p.peak * _ease(f * 4);
            if (p.age + dt >= p.life) {
                _spawnRipple(p.token, p.x, p.y, grid, { size: 0.12, alpha: 0.35, tint: 0xc8d0a0 });
            }
        }
        const tokVisible = !p.token || (p.token.visible !== false && !p.token.document?.hidden);
        s.visible = tokVisible;
    }
    if (!_live.length) {
        cv?.app?.ticker?.remove?.(_tickSplash);
        _ticking = false;
    }
}
function _ensureTicker() {
    if (_ticking)
        return;
    const ticker = globalThis.canvas?.app?.ticker;
    if (!ticker?.add)
        return;
    ticker.add(_tickSplash);
    _ticking = true;
}
function _playSplashSound(surface, phase, tokenId) {
    if (!_isFootstepsAudioEnabled())
        return;
    const now = Date.now();
    const prev = _soundCooldown.get(tokenId) ?? 0;
    if (now - prev < SOUND_COOLDOWN_MS)
        return;
    _soundCooldown.set(tokenId, now);
    const audio = globalThis.game?.audio;
    if (typeof audio?.play !== 'function')
        return;
    const src = surface === 'water'
        ? `modules/${WILD_CANVAS_ID}/sounds/steps/water/water_entry.wav`
        : `modules/${WILD_CANVAS_ID}/sounds/steps/mud/mud1.wav`;
    const volume = phase === 'takeoff' ? 0.65 : 1;
    const rate = phase === 'takeoff'
        ? (1.06 + Math.random() * 0.1)
        : (0.9 + Math.random() * 0.14);
    try {
        const p = audio.play(src, { volume, loop: false, context: audio.environment });
        if (p && typeof p.then === 'function') {
            p.then((sound) => {
                if (sound?.node?.playbackRate)
                    sound.node.playbackRate.value = rate;
            }).catch(() => { });
        }
    }
    catch { /* ignore */ }
}
/**
 * Trigger a Wild Canvas water / swamp splash for `token` at `(x, y)` (defaults to token center).
 * Returns `true` if a splash was triggered, `false` otherwise (Wild Canvas inactive, dry surface,
 * hidden token, or airborne above water level).
 */
export function triggerWildCanvasSplash(token, opts = {}) {
    if (!token || token.destroyed || !isWildCanvasActive())
        return false;
    if (token.visible === false || token.document?.hidden)
        return false;
    const cv = globalThis.canvas;
    const scene = token.document?.parent ?? cv?.scene;
    if (!scene)
        return false;
    const grid = Number(cv?.grid?.size) || 100;
    const wPx = Number(token.w) || (Math.abs(Number(token.document?.width ?? 1)) || 1) * grid;
    const hPx = Number(token.h) || (Math.abs(Number(token.document?.height ?? 1)) || 1) * grid;
    const cx = Number.isFinite(Number(opts.x))
        ? Number(opts.x)
        : Number(token.center?.x ?? ((Number(token.document?.x) || 0) + wPx * 0.5));
    const cy = Number.isFinite(Number(opts.y))
        ? Number(opts.y)
        : Number(token.center?.y ?? ((Number(token.document?.y) || 0) + hPx * 0.5));
    const level = opts.level !== undefined ? opts.level : (token.document?.level ?? null);
    const elev = opts.elevation !== undefined
        ? Number(opts.elevation)
        : Number(token.document?.elevation ?? 0);
    if (!isElevationAtWaterLevel(elev, scene, level))
        return false;
    const surface = isWildCanvasSplashSurfaceAt(scene, cx, cy, level);
    if (!surface)
        return false;
    const phase = opts.phase ?? 'land';
    const scale = Math.max(0.5, Math.min(2.0, Number(opts.scale) || 1));
    // Forward to a native Wild Canvas splash API if a future version adds one
    try {
        const api = globalThis.game?.modules?.get?.(WILD_CANVAS_ID)?.api;
        if (typeof api?.splash === 'function') {
            api.splash(token, { x: cx, y: cy, surface, phase, scale });
            if (opts.playSound !== false)
                _playSplashSound(surface, phase, String(token.id ?? token.document?.id ?? 'tok'));
            return true;
        }
    }
    catch { /* fallback to built-in matching renderer */ }
    const baseElev = _baseElevationForLevel(scene, level);
    if (_isTokenSplashEnabled() && _ensureLayers(baseElev) && _ensureTextures()) {
        const r = Math.max(wPx, hPx) * 0.5;
        const ring = (k = 1) => ((r * 1.25) / grid) * k * scale;
        if (surface === 'water') {
            if (phase === 'takeoff') {
                _spawnRipple(token, cx, cy, grid, { size: ring(0.95), alpha: 0.42 });
                _spawnRipple(token, cx, cy, grid, { size: ring(1.22), alpha: 0.24, delay: 0.22 });
                _spawnDrops(token, cx, cy, r, grid, 7, WATER_DROP_TINT, 'water', 0.8 * scale);
            }
            else {
                _spawnRipple(token, cx, cy, grid, { size: ring(1.18), alpha: 0.56 });
                _spawnRipple(token, cx, cy, grid, { size: ring(0.90), alpha: 0.40, delay: 0.18 });
                _spawnRipple(token, cx, cy, grid, { size: ring(1.48), alpha: 0.24, delay: 0.42 });
                _spawnDrops(token, cx, cy, r, grid, Math.round(15 * scale), WATER_DROP_TINT, 'water', 1.08 * scale);
            }
        }
        else {
            if (phase === 'takeoff') {
                _spawnRipple(token, cx, cy, grid, { size: ring(0.9), alpha: 0.26, tint: MUD_TINT });
                _spawnDrops(token, cx, cy, r, grid, 4, SWAMP_DROP_TINT, 'swamp', 0.75 * scale);
            }
            else {
                _spawnRipple(token, cx, cy, grid, { size: ring(1.08), alpha: 0.36, tint: MUD_TINT });
                _spawnRipple(token, cx, cy, grid, { size: ring(0.84), alpha: 0.24, tint: MUD_TINT, delay: 0.26 });
                _spawnDrops(token, cx, cy, r, grid, Math.round(8 * scale), SWAMP_DROP_TINT, 'swamp', 1.0 * scale);
                _spawnBubbles(token, cx, cy, r, grid, 4);
            }
        }
        _ensureTicker();
    }
    if (opts.playSound !== false) {
        _playSplashSound(surface, phase, String(token.id ?? token.document?.id ?? 'tok'));
    }
    return true;
}
/** Tear down PIXI containers, textures, and ticker (on scene unload). */
export function destroyWildCanvasEffects() {
    const cv = globalThis.canvas;
    if (_ticking) {
        cv?.app?.ticker?.remove?.(_tickSplash);
        _ticking = false;
    }
    for (const p of _live) {
        try {
            p.sprite?.destroy?.();
        }
        catch { /* noop */ }
    }
    _live.length = 0;
    for (const s of _pool) {
        try {
            s?.destroy?.();
        }
        catch { /* noop */ }
    }
    _pool.length = 0;
    if (_underLayer && !_underLayer.destroyed) {
        try {
            _underLayer.destroy({ children: true });
        }
        catch { /* noop */ }
    }
    if (_overLayer && !_overLayer.destroyed) {
        try {
            _overLayer.destroy({ children: true });
        }
        catch { /* noop */ }
    }
    _underLayer = null;
    _overLayer = null;
    if (_rippleTex && !_rippleTex.destroyed) {
        try {
            _rippleTex.destroy(true);
        }
        catch { /* noop */ }
    }
    if (_dropTex && !_dropTex.destroyed) {
        try {
            _dropTex.destroy(true);
        }
        catch { /* noop */ }
    }
    _rippleTex = null;
    _dropTex = null;
    _soundCooldown.clear();
}
if (typeof globalThis.Hooks?.on === 'function') {
    globalThis.Hooks.on('canvasTearDown', () => destroyWildCanvasEffects());
}
