/**
 * Shared helpers for the blood system (consolidated from copies scattered across
 * events/brush/snow/renderer: TAU ×5, clamp ×3, custom settings getter ×4).
 * Single source of truth. Stateless functions ONLY — classes and engines live
 * in their own modules.
 */
import { MODULE_ID } from '../config.mjs';
import { parseColor, toHex8 } from './colors.mjs';
import { tokenBloodColor } from './token-color.mjs';
import { resolveLevel } from './elevation.mjs';
export const TAU = Math.PI * 2;
export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
export const round1 = (v) => Math.round(v * 10) / 10;
const _settingCache = new Map();
let _settingHooksBound = false;
const SETTING_CACHE_TTL_MS = 1000;
function _bindSettingCacheHooks() {
    if (_settingHooksBound)
        return;
    const H = globalThis.Hooks;
    if (typeof H?.on !== 'function')
        return;
    _settingHooksBound = true;
    const clearPrefix = `${MODULE_ID}.`;
    H.on('updateSetting', (setting) => {
        if (!setting?.key || String(setting.key).startsWith(clearPrefix))
            _settingCache.clear();
    });
    // Foundry v14 ClientSettings#setClient fires `clientSettingChanged` (NOT `updateSetting`)
    // for `scope: "client"` settings such as brush parameters.
    H.on('clientSettingChanged', (key) => {
        if (!key || String(key).startsWith(clearPrefix))
            _settingCache.clear();
    });
    H.on('closeSettingsConfig', () => { _settingCache.clear(); });
}
/** Drop a cached module setting immediately (or all cached settings when `key` is omitted). */
export function invalidateSettingCache(key) {
    if (key)
        _settingCache.delete(key);
    else
        _settingCache.clear();
}
/**
 * Check whether a lazy unlinked TokenDocument (`!actorLink && isLazyDelta`) already carries
 * persisted `ActorDelta` overrides in `_source.delta` (e.g. damaged HP, statuses, flags after F5).
 * Untouched unlinked NPCs have `_source.delta == null`, so callers can safely read `baseActor`
 * without triggering Foundry v14's expensive `ActorDelta` materialization.
 */
export function hasLazyDeltaOverrides(doc, { effectsOnly = false } = {}) {
    if (!doc || doc.actorLink || !doc.isLazyDelta)
        return false;
    const src = doc._source?.delta;
    if (!src || typeof src !== 'object')
        return false;
    if (effectsOnly)
        return Array.isArray(src.effects) && src.effects.length > 0;
    if (src.system && typeof src.system === 'object' && Object.keys(src.system).length > 0)
        return true;
    if (Array.isArray(src.effects) && src.effects.length > 0)
        return true;
    if (src.flags && typeof src.flags === 'object' && Object.keys(src.flags).length > 0)
        return true;
    if (Array.isArray(src.items) && src.items.length > 0)
        return true;
    if (typeof src.name === 'string' && src.name.length > 0)
        return true;
    if (typeof src.type === 'string' && src.type.length > 0)
        return true;
    return false;
}
/** Read a setting with a silent fallback (pre-ready world / unregistered keys).
 *  In a live browser session (`game.ready`), caches values briefly (1s TTL, invalidated
 *  immediately on `updateSetting` / `closeSettingsConfig`) so hot movement hooks never
 *  pay Foundry v14's DataModel `settings.get` overhead dozens of times per step. */
export function settingGet(key, fallback) {
    const g = globalThis.game;
    if (typeof globalThis.window !== 'undefined' && g?.ready === true) {
        _bindSettingCacheHooks();
        const hit = _settingCache.get(key);
        const now = performance.now();
        if (hit && now - hit.at < SETTING_CACHE_TTL_MS) {
            return hit.val ?? fallback;
        }
        try {
            const raw = g.settings.get(MODULE_ID, key);
            _settingCache.set(key, { val: raw, at: now });
            return raw ?? fallback;
        }
        catch {
            return fallback;
        }
    }
    try {
        return game.settings.get(MODULE_ID, key) ?? fallback;
    }
    catch {
        return fallback;
    }
}
/** Token/tile document elevation (missing = floor 0). */
export const elevOf = (doc) => (Number.isFinite(doc?.elevation) ? doc.elevation : 0);
/** Token size in scene pixels (larger side × grid size). */
export function tsizeOf(doc, grid = canvas.grid?.size ?? 100) {
    return Math.max(Math.abs(doc?.width ?? 1), Math.abs(doc?.height ?? 1)) * grid;
}
/** Current worldTime (stain age is measured from it). */
export function worldTime() {
    try {
        return Number(game.time?.worldTime) || 0;
    }
    catch {
        return 0;
    }
}
/** Darken/lighten hex8 while preserving alpha — footprints render darker than the stain. */
export function shadeHex8(hex, k) {
    const p = parseColor(hex);
    if (!p)
        return hex;
    const t = k < 0 ? 0 : 255;
    const q = Math.abs(k);
    return toHex8({
        r: p.r + (t - p.r) * q,
        g: p.g + (t - p.g) * q,
        b: p.b + (t - p.b) * q,
        a: p.a
    });
}
/** Token blood color in hex8 — unified record format for all generators. */
export function hexOf(token) {
    const color = tokenBloodColor(token);
    return `#${[color.r, color.g, color.b].map(v => v.toString(16).padStart(2, '0')).join('')}`
        + Math.round((color.a ?? 0.85) * 255).toString(16).padStart(2, '0');
}
/** Canonical wall profile radius multiplier relative to stain size (generation = revalidation). */
export const WALL_RADIUS_K = 1.3;
const _wallPolyCache = new Map();
const WALL_POLY_CACHE_MAX = 64;
const WALL_POLY_CACHE_TTL_MS = 500;
let _wallCacheHooksBound = false;
function _bindWallCacheHooks() {
    if (_wallCacheHooksBound)
        return;
    const H = globalThis.Hooks;
    if (typeof H?.on !== 'function')
        return;
    _wallCacheHooksBound = true;
    const clear = () => { _wallPolyCache.clear(); };
    H.on('createWall', clear);
    H.on('updateWall', clear);
    H.on('deleteWall', clear);
    H.on('canvasReady', clear);
    H.on('canvasTearDown', clear);
}
/** Squared distance from point `(px, py)` to segment `(x1, y1)-(x2, y2)`. */
function _pointToSegDistSq(px, py, x1, y1, x2, y2) {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const len2 = dx * dx + dy * dy;
    if (len2 <= 1e-9) {
        const ox = px - x1, oy = py - y1;
        return ox * ox + oy * oy;
    }
    let t = ((px - x1) * dx + (py - y1) * dy) / len2;
    if (t < 0)
        t = 0;
    else if (t > 1)
        t = 1;
    const cx = x1 + dx * t - px;
    const cy = y1 + dy * t - py;
    return cx * cx + cy * cy;
}
/** Whether closed segments `(ax,ay)-(bx,by)` and `(cx,cy)-(dx,dy)` intersect. */
function _segsIntersect(ax, ay, bx, by, cx, cy, dx, dy) {
    const rX = bx - ax, rY = by - ay;
    const sX = dx - cx, sY = dy - cy;
    const denom = rX * sY - rY * sX;
    const qpx = cx - ax, qpy = cy - ay;
    if (Math.abs(denom) <= 1e-9) {
        // Collinear overlap check
        if (Math.abs(qpx * rY - qpy * rX) > 1e-6)
            return false;
        const minAX = Math.min(ax, bx), maxAX = Math.max(ax, bx);
        const minAY = Math.min(ay, by), maxAY = Math.max(ay, by);
        const minCX = Math.min(cx, dx), maxCX = Math.max(cx, dx);
        const minCY = Math.min(cy, dy), maxCY = Math.max(cy, dy);
        return maxAX >= minCX && maxCX >= minAX && maxAY >= minCY && maxCY >= minAY;
    }
    const t = (qpx * sY - qpy * sX) / denom;
    const u = (qpx * rY - qpy * rX) / denom;
    return t >= 0 && t <= 1 && u >= 0 && u <= 1;
}
/** Query candidate walls overlapping an AABB via `canvas.walls.quadtree` (O(log N)), falling back to `placeables`. */
function _wallsInBounds(minX, minY, maxX, maxY) {
    const wallsLayer = globalThis.canvas?.walls;
    if (!wallsLayer)
        return null;
    const qt = wallsLayer.quadtree;
    if (qt && typeof qt.getObjects === 'function' && typeof globalThis.PIXI?.Rectangle === 'function') {
        try {
            // 1px padding ensures zero-width/zero-height axis-aligned walls overlap the query rect cleanly
            const rect = new PIXI.Rectangle(minX - 1, minY - 1, Math.max(0, maxX - minX) + 2, Math.max(0, maxY - minY) + 2);
            const res = qt.getObjects(rect);
            if (res)
                return res;
        }
        catch { /* fall through to placeables */ }
    }
    return Array.isArray(wallsLayer.placeables) ? wallsLayer.placeables : null;
}
function _isWallBlockingOnLevel(doc, lvl, lvlId) {
    if (!doc || doc.disabled)
        return false;
    if (doc.move === 0)
        return false;
    if ((Number(doc.door) || 0) > 0 && Number(doc.ds) === 1)
        return false; // open door
    if (lvl && typeof doc.includedInLevel === 'function') {
        if (!doc.includedInLevel(lvl))
            return false;
    }
    else if (lvlId) {
        if (typeof doc.level === 'string' && doc.level && doc.level !== lvlId)
            return false;
        if (doc.levels?.size && !doc.levels.has(lvlId))
            return false;
    }
    return Array.isArray(doc.c) && doc.c.length >= 4;
}
/** Fast pre-filter: returns `false` when NO movement-blocking wall on `lvl` passes within `radius` of `center`. */
function _hasBlockingWallNear(center, radius, lvl, lvlId) {
    const walls = _wallsInBounds(center.x - radius, center.y - radius, center.x + radius, center.y + radius);
    if (!walls)
        return true; // no wall layer available (e.g. isolated polygonBackend stub) — do not skip
    const r2 = radius * radius;
    for (const w of walls) {
        const doc = w?.document;
        if (!_isWallBlockingOnLevel(doc, lvl, lvlId))
            continue;
        const c = doc.c;
        if (_pointToSegDistSq(center.x, center.y, c[0], c[1], c[2], c[3]) <= r2) {
            return true;
        }
    }
    return false;
}
/** Whether any blocking wall separates two nearby origins (prevents cross-wall cache reuse). */
function _segmentCrossesBlockingWall(x0, y0, x1, y1, lvl, lvlId) {
    const walls = _wallsInBounds(Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1));
    if (!walls)
        return false;
    for (const w of walls) {
        const doc = w?.document;
        if (!_isWallBlockingOnLevel(doc, lvl, lvlId))
            continue;
        const c = doc.c;
        if (_segsIntersect(x0, y0, x1, y1, c[0], c[1], c[2], c[3]))
            return true;
    }
    return false;
}
/** Wall profile: 16 sectors encoded as hex digits ('f' = unblocked), or `undefined` if completely unblocked. */
export function wallProfile(center, radius, levelOrId = null) {
    if (!settingGet('bloodWallsBlock', true))
        return undefined;
    try {
        const backend = CONFIG.Canvas.polygonBackends?.move;
        if (!backend?.create)
            return undefined;
        const lvl = resolveLevel(levelOrId);
        const lvlId = typeof levelOrId === 'string' && levelOrId
            ? levelOrId
            : (typeof lvl?.id === 'string' && lvl.id ? lvl.id : '');
        // O(log N) quadtree pre-filter: skip expensive scene-wide move-polygon construction
        // whenever no solid wall/closed door passes within `radius` of `center`.
        if (!_hasBlockingWallNear(center, radius, lvl, lvlId || null))
            return undefined;
        _bindWallCacheHooks();
        const now = performance.now();
        const cacheKey = `${Math.round(center.x)}|${Math.round(center.y)}|${lvlId}`;
        let polygon = null;
        const hit = _wallPolyCache.get(cacheKey);
        const hitValid = Boolean(hit &&
            now - hit.at < WALL_POLY_CACHE_TTL_MS &&
            ((hit.x === center.x && hit.y === center.y) || !_segmentCrossesBlockingWall(hit.x, hit.y, center.x, center.y, lvl, lvlId || null)));
        if (hitValid) {
            _wallPolyCache.delete(cacheKey);
            _wallPolyCache.set(cacheKey, hit);
            polygon = hit.poly;
        }
        else {
            const polyOpts = { type: 'move', density: 12 };
            if (lvl)
                polyOpts.level = lvl;
            const poly = backend.create({ x: center.x, y: center.y }, polyOpts);
            const pts = poly?.points;
            if (!pts?.length)
                return undefined;
            polygon = new PIXI.Polygon(pts);
            if (_wallPolyCache.size >= WALL_POLY_CACHE_MAX) {
                const oldest = _wallPolyCache.keys().next().value;
                if (oldest !== undefined)
                    _wallPolyCache.delete(oldest);
            }
            _wallPolyCache.set(cacheKey, { poly: polygon, x: center.x, y: center.y, at: now });
        }
        const chars = [];
        let allOpen = true;
        for (let s = 0; s < 16; s++) {
            const a = ((s + 0.5) / 16) * TAU;
            let allowed = 0;
            for (let f = 0.95; f >= 0.15; f -= 0.1) {
                const px = center.x + Math.cos(a) * radius * f;
                const py = center.y + Math.sin(a) * radius * f;
                if (polygon.contains(px, py)) {
                    allowed = f + 0.05;
                    break;
                }
            }
            const nib = Math.max(0, Math.min(15, Math.round(allowed * 15)));
            if (nib < 15)
                allOpen = false;
            chars.push(nib.toString(16));
        }
        return allOpen ? undefined : chars.join('');
    }
    catch {
        return undefined;
    }
}
/**
 * Cast a ray from (x0,y0) at angle `ang` up to `maxD`: nearest intersection with a
 * scene wall (all walls including doors — blood hitting a closed door looks right).
 * Returns {x, y} or null. Classic line-segment intersection (quadtree-accelerated).
 */
export function wallRayHit(x0, y0, ang, maxD, levelOrId = null) {
    try {
        const x1 = x0 + Math.cos(ang) * maxD, y1 = y0 + Math.sin(ang) * maxD;
        const walls = _wallsInBounds(Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1));
        if (!walls)
            return null;
        const lvl = resolveLevel(levelOrId);
        const dx = x1 - x0, dy = y1 - y0;
        let best = null, bestT = maxD;
        for (const w of walls) {
            if (lvl && typeof w.document?.includedInLevel === 'function' && !w.document.includedInLevel(lvl))
                continue;
            const c = w?.document?.c;
            if (!Array.isArray(c) || c.length < 4)
                continue;
            if (w.document?.disabled)
                continue;
            const ex = c[2] - c[0], ey = c[3] - c[1];
            const den = dx * ey - dy * ex;
            if (Math.abs(den) < 1e-9)
                continue; // parallel
            const t = ((c[0] - x0) * ey - (c[1] - y0) * ex) / den; // along ray, 0..1
            const u = ((c[0] - x0) * dy - (c[1] - y0) * dx) / den; // along wall segment
            if (t <= 0.02 || u < 0 || u > 1)
                continue;
            const dist = t * maxD;
            if (dist < bestT) {
                bestT = dist;
                best = { x: x0 + dx * t, y: y0 + dy * t };
            }
        }
        return best;
    }
    catch {
        return null;
    }
}
/**
 * Whether a physical blood-spray segment between two scene points is blocked by a
 * solid wall or closed door on `levelOrId` (non-blocking movement walls, open doors,
 * and the passable side of one-way walls let spray pass through). Respects `bloodWallsBlock`.
 */
export function isSplashBlockedByWall(x0, y0, x1, y1, levelOrId = null) {
    if (!settingGet('bloodWallsBlock', true))
        return false;
    try {
        const dx = x1 - x0, dy = y1 - y0;
        if (dx * dx + dy * dy < 1)
            return false;
        const lvl = resolveLevel(levelOrId);
        const lvlId = typeof levelOrId === 'string' && levelOrId
            ? levelOrId
            : (typeof lvl?.id === 'string' && lvl.id ? lvl.id : null);
        // Prefer Foundry v14's native quadtree move collision backend (handles doors, one-way walls,
        // thresholds, and multi-level walls natively); fall back to exact segment checks when absent.
        const backend = globalThis.CONFIG?.Canvas?.polygonBackends?.move;
        if (backend && typeof backend.testCollision === 'function') {
            try {
                const opts = { type: 'move', mode: 'any' };
                if (lvl)
                    opts.level = lvl;
                return Boolean(backend.testCollision({ x: x0, y: y0 }, { x: x1, y: y1 }, opts));
            }
            catch { /* fall through to manual wall segment scan */ }
        }
        const walls = _wallsInBounds(Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1));
        if (!walls)
            return false;
        for (const w of walls) {
            const doc = w?.document;
            if (!doc || doc.disabled)
                continue;
            if (doc.move === 0)
                continue; // ethereal / sight-only walls do not block liquid spray
            if ((Number(doc.door) || 0) > 0 && Number(doc.ds) === 1)
                continue; // open door
            if (lvl && typeof doc.includedInLevel === 'function') {
                if (!doc.includedInLevel(lvl))
                    continue;
            }
            else if (lvlId) {
                if (typeof doc.level === 'string' && doc.level && doc.level !== lvlId)
                    continue;
                if (doc.levels?.size && !doc.levels.has(lvlId))
                    continue;
            }
            const c = doc.c;
            if (!Array.isArray(c) || c.length < 4)
                continue;
            const dir = Number(doc.dir) || 0;
            if (dir === 1 || dir === 2) {
                // Match Foundry's orient2dFast(A, B, origin): LEFT(1) blocks orient > 0, RIGHT(2) blocks orient < 0
                const orient = (c[1] - y0) * (c[2] - x0) - (c[0] - x0) * (c[3] - y0);
                if (dir === 1 && orient <= 0)
                    continue;
                if (dir === 2 && orient >= 0)
                    continue;
            }
            const ex = c[2] - c[0], ey = c[3] - c[1];
            const den = dx * ey - dy * ex;
            if (Math.abs(den) < 1e-9)
                continue;
            const t = ((c[0] - x0) * ey - (c[1] - y0) * ex) / den;
            const u = ((c[0] - x0) * dy - (c[1] - y0) * dx) / den;
            if (t > 0.02 && t < 0.98 && u >= 0 && u <= 1)
                return true;
        }
        return false;
    }
    catch {
        return false;
    }
}
export const SNOW_WEATHER_RE = /snow|blizzard|flurr|sleet|winter|ice.?storm|permafrost|снег|метель|вьюг|буран|пург|мороз/i;
export const BLIZZARD_WEATHER_RE = /blizzard|heavy.?snow|winter.?storm|whiteout|ice.?storm|permafrost|метель|вьюг|буран|пург/i;
export const NON_RAIN_WEATHER_RE = /sand.?storm|dust.?storm|meteor.?shower|fire.?storm|ash.?storm|wind.?storm|blood.?rain/i;
export const RAIN_WEATHER_RE = /rain|storm|thunder|downpour|shower|drizzle|monsoon|typhoon|hurricane|дожд|ливень|гроз/i;
export const STORM_WEATHER_RE = /storm|thunder|downpour|monsoon|typhoon|hurricane|heavy.?rain|cloudburst|ливень|гроз|шторм/i;
export const WARM_WEATHER_RE = /heat.?wave|sunshower|thaw|scorch|оттепел|жар|зной/i;
const FX_LIGHTNING_RE = /lightning/i;
const FX_STORM_MULT = 1.65;
export function isRainWeatherTag(tag) {
    const s = String(tag ?? '');
    return Boolean(s && !NON_RAIN_WEATHER_RE.test(s) && RAIN_WEATHER_RE.test(s));
}
export function isStormWeatherTag(tag) {
    const s = String(tag ?? '');
    return Boolean(s && !NON_RAIN_WEATHER_RE.test(s) && STORM_WEATHER_RE.test(s));
}
/** Whether FXMaster is allowed to render effects (respects module toggle and global disable flags). */
export function isFxMasterRenderingEnabled() {
    try {
        const mod = globalThis.game?.modules?.get?.('fxmaster');
        if (mod?.id === 'fxmaster' && mod.active === false)
            return false;
        if (mod?.active) {
            const gs = globalThis.game?.settings;
            if (gs?.settings?.has?.('fxmaster.enable') && gs.get('fxmaster', 'enable') === false)
                return false;
            if (gs?.settings?.has?.('fxmaster.disableAll') && gs.get('fxmaster', 'disableAll') === true)
                return false;
        }
    }
    catch { /* noop */ }
    return true;
}
/** Whether an FXMaster effect's darkness activation window matches the scene's current darkness level. */
export function isFxMasterDarknessActive(options, scene = globalThis.canvas?.scene) {
    if (!options || typeof options !== 'object')
        return true;
    if (options.darknessActivationEnabled !== true)
        return true;
    const rawDark = scene?.environment?.darknessLevel
        ?? (scene === globalThis.canvas?.scene ? globalThis.canvas?.environment?.darknessLevel : undefined)
        ?? 0;
    const dark = clamp(Number(rawDark) || 0, 0, 1);
    const range = options.darknessActivationRange;
    const lo = clamp(Number(range?.min ?? options.darknessActivationRange_min ?? 0) || 0, 0, 1);
    const hi = clamp(Number(range?.max ?? options.darknessActivationRange_max ?? 1) || 1, 0, 1);
    const min = Math.min(lo, hi);
    const max = Math.max(lo, hi);
    return dark + 1e-4 >= min && dark - 1e-4 <= max;
}
/**
 * Normalize an FXMaster scene effect's `options.levels` into either `null` (applies to all
 * scene levels) or a non-empty list of valid scene `levelId` strings.
 */
export function resolveFxMasterEffectLevels(options, scene = globalThis.canvas?.scene) {
    const raw = options?.levels;
    if (!raw)
        return null;
    const list = raw instanceof Set ? Array.from(raw) : (Array.isArray(raw) ? raw : [raw]);
    const ids = list.map((v) => String(v ?? '').trim()).filter((v) => v.length > 0 && v !== '__all__');
    if (!ids.length)
        return null;
    const sceneLevels = scene?.levels;
    let validIds = [];
    if (sceneLevels) {
        if (typeof sceneLevels.keys === 'function') {
            validIds = [...sceneLevels.keys()].map((id) => String(id ?? '').trim()).filter(Boolean);
        }
        else if (Array.isArray(sceneLevels)) {
            validIds = sceneLevels.map((l) => String(l?.id ?? '').trim()).filter(Boolean);
        }
    }
    if (validIds.length <= 1)
        return null;
    const validSet = new Set(validIds);
    const filtered = [...new Set(ids.filter((id) => validSet.has(id)))];
    if (!filtered.length || filtered.length >= validSet.size)
        return null;
    return filtered;
}
/**
 * Compute washout multiplier for an FXMaster rain effect from its density, alpha,
 * storm keywords, and accompanying lightning filter. Returns `0` for invisible effects.
 */
export function computeFxRainWashMultiplier(options, { isStormTag = false, hasLightning = false } = {}) {
    const alpha = options?.alpha !== undefined ? Number(options.alpha) : NaN;
    if (Number.isFinite(alpha) && alpha <= 0.01)
        return { mult: 0, storm: false };
    const density = options?.density !== undefined ? Number(options.density) : NaN;
    if (Number.isFinite(density) && density <= 0)
        return { mult: 0, storm: false };
    const storm = Boolean(isStormTag || hasLightning || (Number.isFinite(density) && density >= 0.65));
    if (storm)
        return { mult: FX_STORM_MULT, storm: true };
    if (Number.isFinite(density)) {
        const scaled = Math.round(clamp(0.45 + density * 1.4, 0.5, 1.35) * 100) / 100;
        return { mult: scaled, storm: false };
    }
    return { mult: 1, storm: false };
}
function _levelsOverlap(a, b) {
    if (!a || !b)
        return true;
    for (const id of a) {
        if (b.includes(id))
            return true;
    }
    return false;
}
function _collectSceneLightningLevels(scene) {
    const out = [];
    const filters = scene?.getFlag?.('fxmaster', 'filters') ?? scene?.flags?.fxmaster?.filters;
    if (!filters || typeof filters !== 'object')
        return out;
    for (const [k, eff] of Object.entries(filters)) {
        if (!eff || typeof eff !== 'object' || eff.enabled === false)
            continue;
        const tag = `${k} ${eff?.type ?? ''}`;
        if (!FX_LIGHTNING_RE.test(tag))
            continue;
        if (!isFxMasterDarknessActive(eff.options, scene))
            continue;
        out.push(resolveFxMasterEffectLevels(eff.options, scene));
    }
    return out;
}
/**
 * Inspect all FXMaster particle/filter behaviors on a single RegionDocument and summarize
 * active rain (with density/lightning multiplier) and snow state for that region.
 */
export function inspectFxMasterRegionWeather(region, scene = globalThis.canvas?.scene) {
    let rain = false;
    let storm = false;
    let mult = 0;
    let snow = false;
    let blizzard = false;
    if (!region || !isFxMasterRenderingEnabled())
        return { rain, storm, mult, snow, blizzard };
    const getRegionParticles = globalThis.CONFIG?.fxmaster?.getRegionParticleEffectDefinitions;
    const getRegionFilters = globalThis.CONFIG?.fxmaster?.getRegionFilterEffectDefinitions;
    // Detect active lightning filter on the same region so rain + lightning counts as a storm
    let hasRegionLightning = false;
    for (const b of region?.behaviors ?? []) {
        if (!b || b.disabled || b.type !== 'fxmaster.filterEffectsRegion')
            continue;
        let handledByApi = false;
        if (typeof getRegionFilters === 'function') {
            try {
                const defs = getRegionFilters(b);
                if (defs && typeof defs === 'object') {
                    handledByApi = true;
                    for (const [k, eff] of Object.entries(defs)) {
                        if (!eff || eff.enabled === false)
                            continue;
                        if (!FX_LIGHTNING_RE.test(`${k} ${eff?.type ?? ''}`))
                            continue;
                        if (isFxMasterDarknessActive(eff.options, scene))
                            hasRegionLightning = true;
                    }
                }
            }
            catch { /* fall through to raw system inspection */ }
        }
        if (!handledByApi) {
            const sys = b.system ?? {};
            for (const prefix of ['lightning', 'lightningBolts', 'lightning_bolts']) {
                if (!sys[`${prefix}_enabled`])
                    continue;
                const opts = {
                    darknessActivationEnabled: sys[`${prefix}_darknessActivationEnabled`],
                    darknessActivationRange_min: sys[`${prefix}_darknessActivationRange_min`],
                    darknessActivationRange_max: sys[`${prefix}_darknessActivationRange_max`]
                };
                if (isFxMasterDarknessActive(opts, scene))
                    hasRegionLightning = true;
            }
        }
    }
    for (const b of region?.behaviors ?? []) {
        if (!b || b.disabled || b.type !== 'fxmaster.particleEffectsRegion')
            continue;
        const seenTypes = new Set();
        if (typeof getRegionParticles === 'function') {
            try {
                const defs = getRegionParticles(b);
                if (defs && typeof defs === 'object') {
                    for (const [typeKey, eff] of Object.entries(defs)) {
                        if (!eff || typeof eff !== 'object' || eff.enabled === false)
                            continue;
                        seenTypes.add(typeKey);
                        const opts = eff.options ?? {};
                        if (!isFxMasterDarknessActive(opts, scene))
                            continue;
                        const effType = String(eff.type ?? typeKey);
                        const tag = `${typeKey} ${effType} ${eff.name ?? ''} ${eff.label ?? ''}`;
                        const isExplicitRain = /^rain(storm)?$/i.test(effType);
                        if (!isExplicitRain && SNOW_WEATHER_RE.test(tag)) {
                            snow = true;
                            if (BLIZZARD_WEATHER_RE.test(tag))
                                blizzard = true;
                        }
                        else if (isExplicitRain || isRainWeatherTag(tag)) {
                            const w = computeFxRainWashMultiplier(opts, {
                                isStormTag: isStormWeatherTag(tag),
                                hasLightning: hasRegionLightning
                            });
                            if (w.mult > 0) {
                                rain = true;
                                if (w.storm)
                                    storm = true;
                                if (w.mult > mult)
                                    mult = w.mult;
                            }
                        }
                    }
                }
            }
            catch { /* fall through to system/flags */ }
        }
        const sys = b.system ?? {};
        if (!seenTypes.has('snowstorm') && sys.snowstorm_enabled) {
            const opts = {
                darknessActivationEnabled: sys.snowstorm_darknessActivationEnabled,
                darknessActivationRange_min: sys.snowstorm_darknessActivationRange_min,
                darknessActivationRange_max: sys.snowstorm_darknessActivationRange_max
            };
            if (isFxMasterDarknessActive(opts, scene)) {
                snow = true;
                blizzard = true;
            }
        }
        if (!seenTypes.has('snow') && sys.snow_enabled) {
            const opts = {
                darknessActivationEnabled: sys.snow_darknessActivationEnabled,
                darknessActivationRange_min: sys.snow_darknessActivationRange_min,
                darknessActivationRange_max: sys.snow_darknessActivationRange_max
            };
            if (isFxMasterDarknessActive(opts, scene))
                snow = true;
        }
        for (const [key, isStormKey] of [['rainstorm', true], ['rain', false]]) {
            if (seenTypes.has(key) || !sys[`${key}_enabled`])
                continue;
            const opts = {
                density: sys[`${key}_density`],
                alpha: sys[`${key}_alpha`],
                darknessActivationEnabled: sys[`${key}_darknessActivationEnabled`],
                darknessActivationRange_min: sys[`${key}_darknessActivationRange_min`],
                darknessActivationRange_max: sys[`${key}_darknessActivationRange_max`]
            };
            if (!isFxMasterDarknessActive(opts, scene))
                continue;
            const w = computeFxRainWashMultiplier(opts, {
                isStormTag: isStormKey,
                hasLightning: hasRegionLightning
            });
            if (w.mult > 0) {
                rain = true;
                if (w.storm)
                    storm = true;
                if (w.mult > mult)
                    mult = w.mult;
            }
        }
        const bFx = b.flags?.fxmaster?.particleEffects;
        if (bFx && typeof bFx === 'object') {
            for (const [k, eff] of Object.entries(bFx)) {
                if (!eff || (typeof eff === 'object' && eff.enabled === false))
                    continue;
                const opts = eff?.options ?? {};
                if (!isFxMasterDarknessActive(opts, scene))
                    continue;
                const effType = String(eff?.type ?? '');
                const tag = `${k} ${effType} ${eff?.name ?? ''} ${eff?.label ?? ''}`;
                const isExplicitRain = /^rain(storm)?$/i.test(effType);
                if (!isExplicitRain && SNOW_WEATHER_RE.test(tag)) {
                    snow = true;
                    if (BLIZZARD_WEATHER_RE.test(tag))
                        blizzard = true;
                }
                else if (isExplicitRain || isRainWeatherTag(tag)) {
                    const w = computeFxRainWashMultiplier(opts, {
                        isStormTag: isStormWeatherTag(tag),
                        hasLightning: hasRegionLightning
                    });
                    if (w.mult > 0) {
                        rain = true;
                        if (w.storm)
                            storm = true;
                        if (w.mult > mult)
                            mult = w.mult;
                    }
                }
            }
        }
    }
    return { rain, storm, mult, snow, blizzard };
}
function _matchCalendariaWeatherObj(cw) {
    if (!cw || typeof cw !== 'object')
        return null;
    const cId = String(cw.id ?? cw.preset?.id ?? '').trim();
    const fxPreset = String(cw.fxPreset ?? cw.preset?.fxPreset ?? '').trim();
    const hudEffect = String(cw.hudEffect ?? cw.preset?.hudEffect ?? '').trim();
    const label = String(cw.label ?? cw.preset?.label ?? '').trim();
    const icon = String(cw.icon ?? cw.preset?.icon ?? '').trim();
    const precipType = String(cw.precipitation?.type ?? '').trim().toLowerCase();
    const precipInt = Number(cw.precipitation?.intensity) || 0;
    const windSpeed = Number(cw.wind?.speed) || 0;
    const temp = Number(cw.temperature);
    const snow = precipType === 'snow' || precipType === 'sleet'
        || SNOW_WEATHER_RE.test(cId) || SNOW_WEATHER_RE.test(fxPreset)
        || SNOW_WEATHER_RE.test(hudEffect) || SNOW_WEATHER_RE.test(label)
        || SNOW_WEATHER_RE.test(icon) || /fa-snowflake|fa-icicles|fa-cloud-meatball/i.test(icon)
        || ((precipType === 'hail' || precipInt > 0) && Number.isFinite(temp) && temp <= 0);
    const blizzard = BLIZZARD_WEATHER_RE.test(cId) || BLIZZARD_WEATHER_RE.test(fxPreset)
        || BLIZZARD_WEATHER_RE.test(label)
        || hudEffect === 'snow-heavy'
        || (snow && (precipInt >= 0.75 || windSpeed >= 4));
    const rain = !snow && (precipType === 'rain' || precipType === 'drizzle'
        || isRainWeatherTag(cId) || isRainWeatherTag(fxPreset)
        || isRainWeatherTag(hudEffect) || isRainWeatherTag(label));
    const storm = rain && (isStormWeatherTag(cId) || isStormWeatherTag(fxPreset)
        || isStormWeatherTag(hudEffect) || isStormWeatherTag(label)
        || precipInt >= 0.7 || windSpeed >= 4);
    const warm = !snow && (rain
        || WARM_WEATHER_RE.test(cId) || WARM_WEATHER_RE.test(fxPreset)
        || WARM_WEATHER_RE.test(hudEffect) || WARM_WEATHER_RE.test(label)
        || (Number.isFinite(temp) && temp >= 6));
    return { id: cId || fxPreset || hudEffect || label || null, snow, blizzard, rain, storm, warm };
}
/**
 * Unified scene weather resolver: reads Foundry's native `scene.weather`,
 * all FXMaster stores and live particle layer (`particleEffects`, `effects`,
 * regions, and `canvas.particleeffects`), plus active weather from Calendaria.
 * Snow takes priority: if AT LEAST ONE source on the map currently indicates snow
 * (e.g. FXMaster snow particles are active on the scene even while the calendar
 * says "clear"), the scene is treated as snowy — snow accumulates and does NOT thaw.
 */
export function sceneWeatherInfo(scene = globalThis.canvas?.scene) {
    const isActiveCanvasScene = Boolean(scene && scene === globalThis.canvas?.scene);
    const rawScene = String(scene?.weather
        || (isActiveCanvasScene ? (globalThis.canvas?.weather?.weatherEffectId ?? globalThis.canvas?.environment?.weather ?? '') : '')
        || '').trim();
    const cfgWeather = rawScene ? globalThis.CONFIG?.weatherEffects?.[rawScene] : null;
    const sceneTag = `${rawScene} ${cfgWeather?.id ?? ''} ${cfgWeather?.label ?? ''}`.trim();
    let snow = SNOW_WEATHER_RE.test(sceneTag);
    let blizzard = BLIZZARD_WEATHER_RE.test(sceneTag);
    let rain = !snow && isRainWeatherTag(sceneTag);
    let storm = rain && isStormWeatherTag(sceneTag);
    let globalRain = rain;
    let warm = !snow && (rain || WARM_WEATHER_RE.test(sceneTag));
    let id = rawScene || null;
    let source = rawScene ? 'scene' : null;
    const rainLayers = [];
    if (rain) {
        rainLayers.push({ levels: null, mult: storm ? FX_STORM_MULT : 1, storm });
    }
    const pushRainLayer = (levels, mult, isStorm, fallbackId, isRegional = false) => {
        if (!(mult > 0))
            return;
        rain = true;
        if (!isRegional) {
            globalRain = true;
            rainLayers.push({ levels, mult, storm: isStorm });
        }
        if (isStorm)
            storm = true;
        warm = true;
        if (!id) {
            id = fallbackId || 'rain';
            source = 'fxmaster';
        }
    };
    const inspectFxTag = (tag, fallbackId, isRegional = false, opts = null, hasLightning = false, explicitType = '') => {
        if (!tag)
            return;
        if (!isFxMasterDarknessActive(opts, scene))
            return;
        const isExplicitRain = /^rain(storm)?$/i.test(explicitType);
        if (!isExplicitRain && SNOW_WEATHER_RE.test(tag)) {
            snow = true;
            if (BLIZZARD_WEATHER_RE.test(tag))
                blizzard = true;
            // Only scene-wide snow overrides scene-wide rain; a regional snow pocket must not
            // silence rain falling elsewhere on the map.
            if (!isRegional) {
                rain = false;
                storm = false;
                globalRain = false;
                warm = false;
                rainLayers.length = 0;
            }
            if (!id || source !== 'scene') {
                id = fallbackId || id || 'snow';
                source = 'fxmaster';
            }
        }
        else if ((!snow || isRegional) && (isExplicitRain || isRainWeatherTag(tag))) {
            // Explicit `blood-rain` preset uses `type: 'rain'` with a red tint and `blood-rain` id:
            // do not let blood rain wash blood away!
            if (NON_RAIN_WEATHER_RE.test(tag))
                return;
            const w = computeFxRainWashMultiplier(opts, {
                isStormTag: isStormWeatherTag(tag),
                hasLightning
            });
            if (w.mult > 0) {
                const levels = isRegional ? null : resolveFxMasterEffectLevels(opts, scene);
                pushRainLayer(levels, w.mult, w.storm, fallbackId, isRegional);
            }
        }
    };
    // FXMaster: check modern 'effects' / 'particleEffects' flags (FXMaster v13/v14),
    // FXMaster regions, active presets, and the live canvas.particleeffects layer
    if (isFxMasterRenderingEnabled())
        try {
            const lightningLevels = _collectSceneLightningLevels(scene);
            const hasLightningFor = (lvls) => lightningLevels.some(l => _levelsOverlap(l, lvls));
            const seenFlagIds = new Set();
            for (const flagKey of ['particleEffects', 'effects']) {
                const fxObj = scene?.getFlag?.('fxmaster', flagKey) ?? scene?.flags?.fxmaster?.[flagKey];
                if (!fxObj || typeof fxObj !== 'object')
                    continue;
                for (const [k, eff] of Object.entries(fxObj)) {
                    if (!eff || (typeof eff === 'object' && eff.enabled === false))
                        continue;
                    seenFlagIds.add(k);
                    const effType = String(eff?.type ?? '');
                    const opts = eff?.options ?? null;
                    const lvls = resolveFxMasterEffectLevels(opts, scene);
                    const tag = `${k} ${effType} ${eff?.name ?? ''} ${eff?.label ?? ''}`;
                    inspectFxTag(tag, effType || k, false, opts, hasLightningFor(lvls), effType);
                }
            }
            // FXMaster regions (fxmaster.particleEffectsRegion + paired fxmaster.filterEffectsRegion)
            for (const reg of scene?.regions ?? []) {
                const rw = inspectFxMasterRegionWeather(reg, scene);
                if (rw.snow) {
                    snow = true;
                    if (rw.blizzard)
                        blizzard = true;
                    if (!id || source !== 'scene') {
                        id = rw.blizzard ? 'snowstorm' : 'snow';
                        source = 'fxmaster';
                    }
                }
                if (rw.rain && rw.mult > 0) {
                    pushRainLayer(null, rw.mult, rw.storm, rw.storm ? 'rainstorm' : 'rain', true);
                }
            }
            // Active FXMaster API presets (skip non-rain presets like sandstorm / meteor-shower / blood-rain)
            const listActive = globalThis.FXMASTER?.api?.presets?.listActive;
            if (typeof listActive === 'function') {
                const activePresets = (scene?.uuid ? listActive({ scene: scene.uuid }) : null) ?? listActive() ?? [];
                if (Array.isArray(activePresets)) {
                    for (const p of activePresets) {
                        const pTag = typeof p === 'string' ? p : `${p?.id ?? ''} ${p?.name ?? ''} ${p?.type ?? ''}`;
                        // Only let preset names upgrade storm flag or fill in when flags did not already cover it
                        if (!NON_RAIN_WEATHER_RE.test(pTag) && isStormWeatherTag(pTag) && rainLayers.length) {
                            storm = true;
                            for (const layer of rainLayers) {
                                layer.storm = true;
                                if (layer.mult < FX_STORM_MULT)
                                    layer.mult = FX_STORM_MULT;
                            }
                        }
                        else if (!seenFlagIds.size) {
                            inspectFxTag(pTag, typeof p === 'string' ? p : (p?.id || p?.name), false, null, false);
                        }
                    }
                }
            }
            // Live particle layer on the active canvas (canvas.particleeffects) — fallback for runtime-only effects
            if (isActiveCanvasScene) {
                const pe = globalThis.canvas?.particleeffects;
                const iterMapOrObj = (col, cb) => {
                    if (!col)
                        return;
                    if (typeof col.entries === 'function') {
                        for (const [k, v] of col.entries())
                            cb(k, v);
                    }
                    else if (typeof col === 'object') {
                        for (const [k, v] of Object.entries(col))
                            cb(k, v);
                    }
                };
                iterMapOrObj(pe?.particleEffects, (k, v) => {
                    if (!v || v.enabled === false || v.active === false || v.dying)
                        return;
                    if (seenFlagIds.has(String(k)))
                        return;
                    const ctx = v?.options?.__fxmParticleContext;
                    const effType = String(ctx?.type ?? v?.type ?? v?.effectType ?? '');
                    const lvls = resolveFxMasterEffectLevels(v?.options, scene);
                    inspectFxTag(`${k} ${effType} ${v?.constructor?.name ?? ''}`, effType || String(k), false, v?.options, hasLightningFor(lvls), effType);
                });
                iterMapOrObj(pe?.regionEffects, (k, v) => {
                    if (!v || v.enabled === false || v.active === false || v.dying)
                        return;
                    const ctx = v?.options?.__fxmParticleContext;
                    const effType = String(ctx?.type ?? v?.type ?? v?.effectType ?? '');
                    inspectFxTag(`${k} ${effType} ${v?.constructor?.name ?? ''}`, effType || String(k), true, v?.options, false, effType);
                });
                iterMapOrObj(pe?.stackEntries, (k, v) => {
                    if (!v || v.enabled === false || v.active === false || v.dying)
                        return;
                    const ctx = v?.options?.__fxmParticleContext;
                    const effId = String(ctx?.effectId ?? v?.effectId ?? '');
                    if (effId && seenFlagIds.has(effId))
                        return;
                    const isReg = ctx?.scope === 'region' || String(k).startsWith('region:');
                    const effType = String(ctx?.type ?? v?.type ?? v?.effectType ?? '');
                    const lvls = isReg ? null : resolveFxMasterEffectLevels(v?.options, scene);
                    inspectFxTag(`${k} ${effType} ${effId} ${v?.uid ?? ''} ${v?.label ?? ''}`, effType || String(k), isReg, v?.options, !isReg && hasLightningFor(lvls), effType);
                });
                iterMapOrObj(pe?._particleBackgroundTrailStores, (k, v) => {
                    if (!v?.enabled)
                        return;
                    const effType = String(v?.type ?? '');
                    inspectFxTag(`${k} ${effType}`, effType || String(k), false, null, false, effType);
                });
            }
        }
        catch { /* noop */ }
    try {
        const noZone = scene?.getFlag?.('calendaria', 'climateZoneOverride') === 'none';
        const fxOff = scene?.getFlag?.('calendaria', 'weatherFxOverride') === 'off';
        if (!noZone && !fxOff) {
            const wm = globalThis.CALENDARIA?.managers?.WeatherManager;
            const candidates = [];
            const pushCand = (w) => {
                if (!w || typeof w !== 'object')
                    return;
                if (!candidates.includes(w))
                    candidates.push(w);
                // if intraday weather periods are enabled, also inspect the active period
                const periodId = wm?.getCurrentPeriod?.() ?? w.activePeriod;
                const pw = periodId && w.periods?.[periodId];
                if (pw && typeof pw === 'object' && !candidates.includes(pw))
                    candidates.push(pw);
            };
            if (wm?.getCurrentWeather) {
                try {
                    pushCand(wm.getCurrentWeather(null, scene));
                }
                catch { /* noop */ }
                try {
                    pushCand(wm.getCurrentWeather());
                }
                catch { /* noop */ }
                try {
                    pushCand(wm.getCurrentWeather('_default'));
                }
                catch { /* noop */ }
            }
            if (globalThis.CALENDARIA?.api?.getCurrentWeather) {
                try {
                    pushCand(globalThis.CALENDARIA.api.getCurrentWeather());
                }
                catch { /* noop */ }
            }
            if (!candidates.length && globalThis.game?.modules?.get?.('calendaria')?.active) {
                const raw = globalThis.game?.settings?.get?.('calendaria', 'currentWeather');
                if (raw && typeof raw === 'object') {
                    if ('id' in raw || 'precipitation' in raw || 'label' in raw)
                        pushCand(raw);
                    else {
                        if (raw._default)
                            pushCand(raw._default);
                        for (const v of Object.values(raw))
                            pushCand(v);
                    }
                }
            }
            for (const cw of candidates) {
                const m = _matchCalendariaWeatherObj(cw);
                if (!m)
                    continue;
                if (m.snow)
                    snow = true;
                if (m.blizzard) {
                    snow = true;
                    blizzard = true;
                }
                if (m.rain && !snow) {
                    rain = true;
                    globalRain = true;
                    if (m.storm)
                        storm = true;
                    rainLayers.push({ levels: null, mult: m.storm ? FX_STORM_MULT : 1, storm: m.storm });
                }
                if (m.warm && !snow)
                    warm = true;
                if (snow) {
                    rain = false;
                    storm = false;
                    globalRain = false;
                    warm = false;
                    rainLayers.length = 0;
                }
                if (!id && m.id) {
                    id = m.id;
                    source = 'calendaria';
                }
                // first valid weather object for the current zone takes precedence
                if (m.id)
                    break;
            }
        }
    }
    catch { /* third-party weather module errors must not break the scene */ }
    const rainIntensity = rain
        ? (rainLayers.length ? Math.max(...rainLayers.map(l => l.mult)) : (storm ? FX_STORM_MULT : 1))
        : 0;
    return { id, snow, blizzard, rain, storm, regionalRain: rain && !globalRain, warm, source, rainIntensity, rainLayers };
}
