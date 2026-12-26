/**
 * Blood renderer: chunked Canvas2D baking + one PIXI sprite per chunk.
 *
 * Optimized for thousands of stains: each stain is drawn into its chunk's
 * offscreen canvas (1024 scene px) ONCE when it appears; only a handful of
 * static chunk sprites participate in each canvas frame. Render cost is
 * independent of blood volume — 10 or 1000 stains run at the same FPS.
 *
 * Layers live in canvas.primary (sortLayer TILES+1): ONE container per
 * distinct elevation. The primary group's native comparator sorts them by
 * elevation (`elevation || sortLayer || …`): blood renders ABOVE its surface
 * tile and BELOW tokens standing at that elevation; elevation 0 behaves
 * identically to the legacy single container. Mutations coalesce into a single
 * flush per frame (ticker). Empty chunks are destroyed to reclaim memory.
 *
 * Determinism: the entire stain shape is derived from st.seed via Rng; draw
 * order is ascending by id. Identical inputs yield pixel-identical output on
 * every client.
 */
import { MODULE_ID } from '../config.mjs';
import { BloodAtlas } from './textures.mjs';
import { Rng } from './rng.mjs';
import { STAIN, FP_KIND_BY_SUBTYPE } from './stains.mjs';
import { spawnStepPuff } from './particles.mjs';
import { parseColor, shadeHex } from './colors.mjs';
import { isStainVisibleOnLevel } from './elevation.mjs';
import { getViewportWorldRect } from '../integrations/boundless.mjs';
import { simNowMs } from '../core/time-dilation.mjs';
const CHUNK = 1024;
const KIND_BY_TYPE = ['splat', 'splash', 'smear', 'pool', 'droplet', 'footprint', 'drip', 'handprint'];
const FLUSH_BUDGET = 8; // max redrawn chunks per frame (remainder rolls over to next frame)
const FLUSH_TIME_BUDGET_MS = 4.5; // wall-clock cap: keeps 60–144 FPS headroom during mass erase/rebake
const OVERLAY_FLUSH_BUDGET = 2; // overlays cost far more than chunks (full bake + GPU texture upload)
const OVERLAY_MAX_PX = 2048; // pixel cap for an overlay's longest side (memory/upload)
const OVERLAY_UPLOAD_MS = 66; // GPU texture upload throttle for overlays (~15/s)
const CHUNK_UPLOAD_MS = 32; // GPU texture upload & snow-brush bake coalesce window (~31 Hz smooth stroke, 0 ms delay on 80 ms step ticks)
const FADE_STEPS = 16; // fade-in quantization steps (floor chunks): ~16 redraws
const FADE_STEPS_OVERLAY = 8; // tile overlays: full-area rebake — half as many steps
// clamp sample span radius: an unsanitized `s` from a flag would blow up grid
// iteration loops into a minute-long freeze
const MAX_SPAN_R = 8192;
// tile overlay: margin past the tile bounds for satellite droplets (clipped afterward)
const OVERLAY_PAD = 256;
const TAU = Math.PI * 2;
const HF_PAD_SCENE = 160; // max world-space margin for crisp 3D snow heightfield shadows + rWide AO (up to 5 ft / lv=7) across chunk/dirtyRect seams
const HF_PAD_SE_SCENE = 116; // symmetric SE query margin for subMembers (covers L7 ~112 px shadow projection + 2.5D rim)
const HF_CACHE_PAD_NW = Math.ceil(HF_PAD_SCENE * 0.5) + 2; // 82 hf-texels: world-chunk hfCache always covers L2..L7 without pad misses
const HF_CACHE_PAD_SE = 24; // 24 hf-texels: covers rWide(10) + blur + margin (centered 3D snow domes, no upward prism shift)
const HF_CACHE_SOFT_BUDGET_BYTES = 56 * 1024 * 1024; // Tier-1a soft LRU: drop rebuildable carvedH/finalH while keeping base H + sparse carveAcc/bermAcc warm!
const HF_CACHE_HARD_BUDGET_BYTES = 80 * 1024 * 1024; // Tier-2 hard LRU cap for 40–60 chunk Boundless maps (prevents 400+ MB GC spikes)
const HF_CACHE_MIN_HOT = 4; // keep the 4 most-recently-used chunks hot (eliminates thrashing at 4-chunk corner intersections)
const CHUNK_VRAM_LRU_MIN = 40; // idle-evict offscreen chunk GPU textures after CHUNK_VRAM_IDLE_MS on huge maps (>40 chunks)
const CHUNK_VRAM_IDLE_MS = 45000; // keep recently panned chunks resident on GPU for 45s
const CHUNK_VRAM_BUDGET_BYTES = 96 * 1024 * 1024; // 96 MB soft GPU texture budget across chunks + tile overlays
const BASE_CANVAS_POOL_MAX = 4; // reuse 1024×1024 fade-in base canvases instead of 4 MB GC spikes per hit
let _BloodOverlaySpriteClass = null;
function _getBloodOverlaySpriteClass() {
    if (_BloodOverlaySpriteClass)
        return _BloodOverlaySpriteClass;
    class BloodOverlaySprite extends PIXI.Sprite {
        constructor(tex, renderer) {
            super(tex);
            this.eventMode = 'none';
            this._ssRenderer = renderer;
            this._ssFadeWrapped = true;
            this._ssAlphaTick = -1;
        }
        updateTransform() {
            const parentMesh = this.parent;
            if (parentMesh && this._ssRenderer) {
                this.alpha = this._ssRenderer._computeOverlayAlpha(parentMesh);
                const tick = canvas?.app?.ticker?.lastTime;
                this._ssAlphaTick = typeof tick === 'number' ? tick : -1;
            }
            const baseUpdate = PIXI.Sprite.prototype.updateTransform;
            if (typeof baseUpdate === 'function')
                return baseUpdate.call(this);
        }
        _render(pixiRenderer) {
            const parentMesh = this.parent;
            if (parentMesh && this._ssRenderer) {
                const tick = canvas?.app?.ticker?.lastTime;
                const alreadySynced = typeof tick === 'number' && tick === this._ssAlphaTick;
                const nextAlpha = alreadySynced ? this.alpha : this._ssRenderer._computeOverlayAlpha(parentMesh);
                this.alpha = nextAlpha;
                this.worldAlpha = nextAlpha * (parentMesh.worldAlpha ?? 1);
                if (this.worldAlpha <= 0.001)
                    return;
            }
            const baseRender = PIXI.Sprite.prototype._render;
            if (typeof baseRender === 'function')
                return baseRender.call(this, pixiRenderer);
        }
    }
    _BloodOverlaySpriteClass = BloodOverlaySprite;
    return _BloodOverlaySpriteClass;
}
/** First index in `members` (sorted ascending by `i`) whose `i >= minId`. */
function _lowerBoundById(members, minId) {
    let lo = 0, hi = members.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (members[mid].i < minId)
            lo = mid + 1;
        else
            hi = mid;
    }
    return lo;
}
const FLUSH_SNOW_BUDGET_MS = 3.5; // tight frame budget for 3D snow heightfield bakes so erasing/walking stays locked at 60–144 FPS
const STRIP_MAX_AREA_SNOW = 280 * 280; // max world px² per progressive snow strip bake (~2–3 ms/frame)
const STRIP_MAX_AREA_BLOOD = 512 * 512; // max world px² per progressive dense-blood strip bake
const STRIP_BLOOD_MIN_STAINS = 180; // only time-slice blood-only chunks once they are dense enough to matter
const _IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([0x01020304]).buffer)[0] === 4;
// Precomputed tone-mapping LUTs (0..511.5 in 0.5 steps) eliminate 3 float divisions per pixel in _hfComposeHiRes
const _TONE_LUT_R = new Uint8Array(1024);
const _TONE_LUT_G = new Uint8Array(1024);
const _TONE_LUT_B = new Uint8Array(1024);
for (let i = 0; i < 1024; i++) {
    const v = i * 0.5;
    const r = v > 202 ? 202 + (v - 202) / (1 + (v - 202) * 0.07) : v;
    const g = v > 205 ? 205 + (v - 205) / (1 + (v - 205) * 0.07) : v;
    const b = v > 209 ? 209 + (v - 209) / (1 + (v - 209) * 0.07) : v;
    _TONE_LUT_R[i] = r < 0 ? 0 : r > 255 ? 255 : (r + 0.5) | 0;
    _TONE_LUT_G[i] = g < 0 ? 0 : g > 255 ? 255 : (g + 0.5) | 0;
    _TONE_LUT_B[i] = b < 0 ? 0 : b > 255 ? 255 : (b + 0.5) | 0;
}
// Monotonic physical elevation table (height units) for 7 snow layers lv = 0..7 (L1 frost, L2 0.5 ft, L3..L7 = 1..5 ft)
const SNOW_TIER_HEIGHTS = new Float32Array([
    0,
    0.22, // lv 1 (dusting) porous airy frost veil in unified 3D heightfield (no cast shadow)
    0.60, // lv 2 (0.5 ft) thin pressed cover (depresses to ground)
    2.00, // lv 3 (1.0 ft) 1 ft drift
    5.30, // lv 4 (2.0 ft) 2 ft drift
    9.65, // lv 5 (3.0 ft) 3 ft drift
    14.45, // lv 6 (4.0 ft) 4 ft drift
    19.80 // lv 7 (5.0 ft) 5 ft towering barchan
]);
// Precomputed LUTs (zero Math.pow / Math.sin inside the 0.5x HD heightfield inner loops!)
const _HF_PROF_LUT = Array.from({ length: 8 }, (_, lv) => {
    const lut = new Float32Array(257);
    // Smooth rounded snow-dune dome profile:
    //  - L1 (dusting): broad gentle frost veil that breaks into organic snowy patches at the edge;
    //  - L2 (0.5 ft cover): soft pillowy blanket with feathered edge;
    //  - L3..L7 (1..5 ft drifts): C1-smooth foot with continuous rounded crown all the way to u=1
    //    (avoids smoothstep's flat top plateau so both single clicks and overlapping strokes form natural ridges).
    if (lv <= 2) {
        const pExp = lv === 1 ? 0.72 : 0.85;
        for (let i = 0; i <= 256; i++) {
            const u = i / 256;
            const s = u * u * (3 - 2 * u);
            lut[i] = Math.pow(s, pExp);
        }
    }
    else {
        const exp = Math.max(1.22, 1.38 - (lv - 3) * 0.035);
        for (let i = 0; i <= 256; i++) {
            const u = i / 256;
            lut[i] = Math.pow(u, exp) * (1.22 - 0.22 * u);
        }
    }
    return lut;
});
const _HF_HCURVE_LUT = (() => {
    const lut = new Float32Array(257);
    for (let i = 0; i <= 256; i++)
        lut[i] = Math.pow(i / 256, 0.76);
    return lut;
})();
// Scratch tables for continuous swept-prism 2.5D snow cliff raymarching (zero per-call allocations)
const _RAY_DISTS_SCENE = [2, 5, 10, 16, 24, 34, 46, 60, 76, 94, 115, 138];
const _RAY_DX_INT = new Int32Array(12);
const _RAY_DY_INT = new Int32Array(12);
const _RAY_OFF = new Int32Array(12);
const _RAY_HSTEP = new Float32Array(12);
const _RAY_INVPEN = new Float32Array(12);
const _RAY_FADE = new Float32Array(12);
const SNOW_TONE_FAMILIES = Object.freeze([
    { flatEdge: '#8e98a6', frost: '#bcc4d0', flat: '#ccd4e0' },
    { flatEdge: '#8a94a2', frost: '#b6beca', flat: '#c8d0dc' },
    { flatEdge: '#92969e', frost: '#c0c4cc', flat: '#d0d4dc' },
    { flatEdge: '#8892a0', frost: '#b4bcc8', flat: '#c6ceda' },
    { flatEdge: '#909aa8', frost: '#bec6d2', flat: '#ced6e2' },
    { flatEdge: '#8c96a4', frost: '#b8c0cc', flat: '#cad2de' }
]);
let _realCanvas2DCached = null;
/** Detect whether the runtime has a real pixel-rasterizing Canvas2D (true in browsers, false in headless FakeCanvas tests). */
function _hasRealCanvas2D() {
    if (_realCanvas2DCached !== null)
        return _realCanvas2DCached;
    try {
        const c = document.createElement('canvas');
        c.width = c.height = 2;
        const g = c.getContext('2d');
        if (!g || typeof g.getImageData !== 'function' || typeof g.putImageData !== 'function') {
            return (_realCanvas2DCached = false);
        }
        g.fillStyle = '#ffffff';
        g.fillRect(0, 0, 2, 2);
        const d = g.getImageData(0, 0, 1, 1)?.data;
        return (_realCanvas2DCached = Boolean(d && d[3] === 255));
    }
    catch {
        return (_realCanvas2DCached = false);
    }
}
let _nativeCanvas2DCached = null;
/** Detect native browser HTMLCanvasElement (true in Chromium/Foundry, false in JS FakeCanvas stubs). */
function _isNativeCanvas2D() {
    if (_nativeCanvas2DCached !== null)
        return _nativeCanvas2DCached;
    try {
        const Ctor = globalThis.HTMLCanvasElement;
        if (typeof Ctor !== 'function')
            return (_nativeCanvas2DCached = false);
        const c = document.createElement('canvas');
        return (_nativeCanvas2DCached = c instanceof Ctor);
    }
    catch {
        return (_nativeCanvas2DCached = false);
    }
}
const _key = (e, cx, cy, lvl = '') => (lvl ? `${e}|${cx},${cy}|${lvl}` : `${e}|${cx},${cy}`);
const _elevKey = (e, lvl = '') => (lvl ? `${e}|${lvl}` : (Number(e) || 0));
const _chunkLevel = (st) => (!st?.lvl || !canvas?.scene?.levels || canvas.scene.levels.size <= 1 ? '' : String(st.lvl));
/** Step puff toggle (separate from hit bursts so walking noise can be muted independently). */
const _stepPuffsOn = () => {
    try {
        return game.settings.get(MODULE_ID, 'bloodStepPuffs') ?? true;
    }
    catch {
        return true;
    }
};
/* ----------------------- aging (drying) and weather ----------------------- */
const _worldTime = () => {
    try {
        return Number(game.time?.worldTime) || 0;
    }
    catch {
        return 0;
    }
};
/** In-game hours until blood dries completely (0 = aging disabled). */
const _dryHours = () => {
    try {
        return Number(game.settings.get(MODULE_ID, 'bloodDryHours')) || 0;
    }
    catch {
        return 0;
    }
};
const _agingOn = () => {
    try {
        return game.settings.get(MODULE_ID, 'bloodAging') ?? true;
    }
    catch {
        return true;
    }
};
/**
 * Stain dryness factor 0..1: fresh → dried over world time elapsed since record T.
 * Blood only (m 0/unset); snow does not "dry". Records without T (legacy) do not
 * age — otherwise all accumulated blood would snap-dry at once.
 * Paused world time → blood does not age (just as snow stops accumulating).
 * Context ({on, hours, wt}) is snapshotted ONCE per flush (see flush()): three
 * settings.get/worldTime calls per stain were noticeable on a 10k full bake.
 */
function _dryK(renderer, st) {
    const age = renderer._age;
    if (!age.on || age.hours <= 0)
        return 0;
    if (!Number.isFinite(st.T))
        return 0;
    const mat = Number(st.m) || 0;
    if (mat !== 0)
        return 0;
    const dt = age.wt - st.T;
    if (dt <= 0)
        return 0;
    return Math.min(1, dt / (age.hours * 3600));
}
// Scratch RNG: allocation-free mulberry32 per stain (a full bake of 5-10k
// stains previously allocated as many objects — causing GC sawtooth on scene load).
// Reentrancy-safe: _drawStain is non-recursive.
const _scratchRng = new Rng(1);
/**
 * Binary search for a stain by id inside a chunk's sorted member array (`_sorted`).
 * Returns index `>= 0` if found, or `~lo` (`-(lo + 1) < 0`) for the insertion point.
 * Enables O(log M) (~12 comparisons) deletion/update/insertion of non-monotonic IDs
 * without invalidating the cache to null or running `[...set].sort()` over thousands of elements per step.
 */
function _bsearchId(arr, id) {
    let lo = 0, hi = arr.length - 1;
    while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        const midId = arr[mid].i;
        if (midId < id)
            lo = mid + 1;
        else if (midId > id)
            hi = mid - 1;
        else
            return mid;
    }
    return ~lo;
}
/**
 * Quantize deferred step wake-up time (d) onto an 80 ms grid (~12.5 Hz):
 * adjacent footsteps/sub-stamps wake synchronously on a SINGLE tick and coalesce
 * into one tiny dirtyRect heightfield update and one GPU texture upload.
 */
function _quantizeDue(now, delay) {
    return delay >= 80 ? Math.ceil((now + delay) / 80) * 80 : now + delay;
}
/** Whether a carved snow footprint/trench carries a non-snow blood/ichor tint (warm red/green OR cool blue/purple/black). */
function _isTintedCarveColor(hex, col) {
    if (!col || hex === '#9aa4b4d0' || hex === '#e8ecf2e0')
        return false;
    return (col.r > col.b + 14 ||
        col.g > col.b + 14 ||
        col.r < 105 ||
        (col.b - col.r) > 36 ||
        (col.r > col.g + 18));
}
const _HF_SAMPLE_OUT = { hVal: 0, sId: 0, hIdx: 0 };
const _CT_TILE_FLOATS = 32 * 32 * 4;
const _CT_TILE_BYTES = _CT_TILE_FLOATS * 4;
const _SFG_TILE_FLOATS = 32 * 32;
const _SFG_TILE_BYTES = _SFG_TILE_FLOATS * 4;
function _sfgCreate(w, h) {
    const tileW = (w + 31) >> 5;
    const tileH = (h + 31) >> 5;
    return { w, h, tileW, tileH, tiles: new Array(tileW * tileH).fill(null), bytes: 0 };
}
function _sfgCopyFromDense(g, src, stride, x0, y0, x1, y1) {
    const tx0 = x0 >> 5, tx1 = x1 >> 5;
    const ty0 = y0 >> 5, ty1 = y1 >> 5;
    const tileW = g.tileW;
    const tiles = g.tiles;
    for (let ty = ty0; ty <= ty1; ty++) {
        const sy0 = Math.max(y0, ty << 5);
        const sy1 = Math.min(y1, (ty << 5) + 31);
        const tRow = ty * tileW;
        for (let tx = tx0; tx <= tx1; tx++) {
            const sx0 = Math.max(x0, tx << 5);
            const sx1 = Math.min(x1, (tx << 5) + 31);
            let anyNz = false;
            for (let y = sy0; y <= sy1 && !anyNz; y++) {
                const sRow = y * stride;
                for (let x = sx0; x <= sx1; x++) {
                    if (src[sRow + x] !== 0) {
                        anyNz = true;
                        break;
                    }
                }
            }
            if (!anyNz)
                continue;
            const tIdx = tRow + tx;
            let tile = tiles[tIdx];
            if (!tile) {
                tile = new Float32Array(_SFG_TILE_FLOATS);
                tiles[tIdx] = tile;
                g.bytes += _SFG_TILE_BYTES;
            }
            const lx0 = sx0 & 31;
            const span = sx1 - sx0 + 1;
            for (let y = sy0; y <= sy1; y++) {
                const sOff = y * stride + sx0;
                tile.set(src.subarray(sOff, sOff + span), ((y & 31) << 5) + lx0);
            }
        }
    }
}
function _sfgCopyToDense(g, dst, dstStride, srcX0, srcY0, locW, locH) {
    let hasPos = false;
    const tileW = g.tileW;
    const tiles = g.tiles;
    for (let ly = 0; ly < locH; ly++) {
        const cy = srcY0 + ly;
        const tRow = (cy >> 5) * tileW;
        const localYOff = (cy & 31) << 5;
        const dRow = ly * dstStride;
        let lx = 0;
        while (lx < locW) {
            const cx = srcX0 + lx;
            const tx = cx >> 5;
            const lxInTile = cx & 31;
            const span = Math.min(locW - lx, 32 - lxInTile);
            const tile = tiles[tRow + tx];
            if (!tile) {
                dst.fill(0, dRow + lx, dRow + lx + span);
            }
            else {
                const tOff = localYOff + lxInTile;
                dst.set(tile.subarray(tOff, tOff + span), dRow + lx);
                if (!hasPos) {
                    for (let k = 0; k < span; k++) {
                        if (tile[tOff + k] > 0) {
                            hasPos = true;
                            break;
                        }
                    }
                }
            }
            lx += span;
        }
    }
    return hasPos;
}
function _sfgClearRect(g, x0, y0, x1, y1) {
    const tx0 = x0 >> 5, tx1 = x1 >> 5;
    const ty0 = y0 >> 5, ty1 = y1 >> 5;
    const tileW = g.tileW;
    const tiles = g.tiles;
    for (let ty = ty0; ty <= ty1; ty++) {
        const sy0 = Math.max(y0, ty << 5);
        const sy1 = Math.min(y1, (ty << 5) + 31);
        const tRow = ty * tileW;
        for (let tx = tx0; tx <= tx1; tx++) {
            const tile = tiles[tRow + tx];
            if (!tile)
                continue;
            const sx0 = Math.max(x0, tx << 5);
            const sx1 = Math.min(x1, (tx << 5) + 31);
            const lx0 = sx0 & 31;
            const lx1 = (sx1 & 31) + 1;
            for (let y = sy0; y <= sy1; y++) {
                const r = (y & 31) << 5;
                tile.fill(0, r + lx0, r + lx1);
            }
        }
    }
}
function _ctCreate(w, h) {
    const tileW = (w + 31) >> 5;
    const tileH = (h + 31) >> 5;
    return { tileW, tileH, tiles: new Array(tileW * tileH).fill(null), bytes: 0 };
}
function _ctBlend(ct, x, y, colR, colG, colB, w) {
    const tIdx = (y >> 5) * ct.tileW + (x >> 5);
    let tile = ct.tiles[tIdx];
    if (!tile) {
        tile = new Float32Array(_CT_TILE_FLOATS);
        ct.tiles[tIdx] = tile;
        ct.bytes += _CT_TILE_BYTES;
    }
    const ci = (((y & 31) << 5) | (x & 31)) << 2;
    const oldA = tile[ci + 3];
    const newA = oldA + w * (1 - oldA);
    if (newA <= 0.001)
        return false;
    const inv = 1 / newA;
    tile[ci] = (tile[ci] * oldA * (1 - w) + colR * w) * inv;
    tile[ci + 1] = (tile[ci + 1] * oldA * (1 - w) + colG * w) * inv;
    tile[ci + 2] = (tile[ci + 2] * oldA * (1 - w) + colB * w) * inv;
    tile[ci + 3] = newA;
    return true;
}
function _hfPhaseN(v, n) {
    return (((v % n) + n) % n) + 1e-4;
}
function _hfPhase512(v) {
    return (((v % 512) + 512) % 512) + 1e-4;
}
function _hfDryK(age, st) {
    if (!age.on || age.hours <= 0)
        return 0;
    if (!Number.isFinite(st.T))
        return 0;
    const mat = Number(st.m) || 0;
    if (mat !== 0)
        return 0;
    const dt = age.wt - st.T;
    if (dt <= 0)
        return 0;
    return Math.min(1, dt / (age.hours * 3600));
}
function _sectorAllowed(st, angle, distFrac) {
    if (!st.w || st.w.length < 16)
        return true;
    let a = angle % TAU;
    if (a < 0)
        a += TAU;
    const sector = Math.min(15, Math.floor((a / TAU) * 16));
    const allowed = parseInt(st.w[sector], 16) / 15;
    return distFrac <= allowed;
}
function _hfRasterizeBaseTiers(byLv, maxLv, fullW, fullH, outW, outH, outOff, worldX0, worldY0, hfScale, invScale, now, hasTinted, needMaskBuf, needTierTint, fading, H, tierAcc, snowId, tierId, maskBuf, tintR, tintG, tintB, tintA, tierTintR, tierTintG, tierTintB, tierTintA, uPillow, uSastrugi, uVeil, boxState) {
    let snowBoxX0 = boxState.snowBoxX0;
    let snowBoxY0 = boxState.snowBoxY0;
    let snowBoxX1 = boxState.snowBoxX1;
    let snowBoxY1 = boxState.snowBoxY1;
    let maxPeakH = boxState.maxPeakH;
    for (let lv = 1; lv <= maxLv; lv++) {
        const arr = byLv[lv];
        if (!arr || !arr.length)
            continue;
        let bMinX = fullW, bMinY = fullH, bMaxX = -1, bMaxY = -1;
        const baseA = lv === 1 ? 0.84 : lv === 2 ? 0.90 : 0.96;
        for (let i = 0; i < arr.length; i++) {
            const st = arr[i];
            const halfR = (Number(st.s) || 80) * (lv >= 5 ? 0.62 : 0.58);
            const fx0 = Math.max(0, Math.floor((st.x - halfR - worldX0) * hfScale));
            const fy0 = Math.max(0, Math.floor((st.y - halfR - worldY0) * hfScale));
            const fx1 = Math.min(fullW - 1, Math.ceil((st.x + halfR - worldX0) * hfScale));
            const fy1 = Math.min(fullH - 1, Math.ceil((st.y + halfR - worldY0) * hfScale));
            if (fx0 < bMinX)
                bMinX = fx0;
            if (fy0 < bMinY)
                bMinY = fy0;
            if (fx1 > bMaxX)
                bMaxX = fx1;
            if (fy1 > bMaxY)
                bMaxY = fy1;
        }
        if (bMaxX < bMinX || bMaxY < bMinY)
            continue;
        if (bMinX < snowBoxX0)
            snowBoxX0 = bMinX;
        if (bMinY < snowBoxY0)
            snowBoxY0 = bMinY;
        if (bMaxX > snowBoxX1)
            snowBoxX1 = bMaxX;
        if (bMaxY > snowBoxY1)
            snowBoxY1 = bMaxY;
        const useTierTintLv = Boolean(needTierTint && lv >= 3 && tierTintA);
        let lvHasColored = false;
        for (let y = bMinY; y <= bMaxY; y++) {
            const rs = y * fullW + bMinX;
            const re = y * fullW + bMaxX + 1;
            tierAcc.fill(0, rs, re);
            if (tierId)
                tierId.fill(0, rs, re);
            if (useTierTintLv) {
                tierTintA.fill(0, rs, re);
                tierTintR.fill(0, rs, re);
                tierTintG.fill(0, rs, re);
                tierTintB.fill(0, rs, re);
            }
        }
        // When no stains are colored (`!hasTinted`), iterate newest-to-oldest (`st.i` descending):
        // `tierAcc = 1 - Π(1 - a)` is commutative, and writing the highest `stId` first lets
        // `prev >= 0.992 && tierId[idx] >= stId` skip buried older stamps immediately!
        const iterRev = !hasTinted;
        for (let ii = 0; ii < arr.length; ii++) {
            const st = arr[iterRev ? (arr.length - 1 - ii) : ii];
            const rng = _scratchRng.reset(st.seed);
            const kind = st.t === STAIN.FOOTPRINT
                ? (FP_KIND_BY_SUBTYPE[st.fp] ?? 'footprint')
                : (KIND_BY_TYPE[st.t] ?? 'splat');
            const kindN = Math.max(1, BloodAtlas.kindCount(kind));
            const variant = rng.int(kindN);
            let size = st.s * rng.range(0.94, 1.06);
            if (lv >= 5)
                size *= 1.06;
            else if (lv === 4)
                size *= 1.03;
            else if (lv === 2)
                size *= 1.08;
            rng.range(0.92, 1);
            const rot = st.r + rng.range(-0.05, 0.05);
            let alphaMul = 1, grow = 1;
            const fade = fading.get(st.i);
            if (fade) {
                const p = Math.min(1, Math.max(0, (now - fade.start) / Math.max(1, fade.ms)));
                alphaMul = p;
                if (fade.grow)
                    grow = 1 - Math.pow(1 - p, 3);
            }
            const effSize = size * grow;
            if (!(effSize > 2))
                continue;
            const sil = BloodAtlas.snowSilhouetteData(kind, variant);
            const silData = sil.data;
            const silS = sil.size;
            const invSize = silS / effSize;
            const halfSil = silS * 0.5;
            const cosR = Math.cos(-rot);
            const sinR = Math.sin(-rot);
            const stainOpacity = Number.isFinite(st.a) ? Math.min(1, Math.max(0.08, st.a / 0.85)) : 1;
            const stampAlpha = Math.min(1, baseA * stainOpacity * alphaMul);
            const halfExtent = effSize * 0.52;
            const px0 = Math.max(bMinX, Math.floor((st.x - halfExtent - worldX0) * hfScale));
            const py0 = Math.max(bMinY, Math.floor((st.y - halfExtent - worldY0) * hfScale));
            const px1 = Math.min(bMaxX, Math.ceil((st.x + halfExtent - worldX0) * hfScale));
            const py1 = Math.min(bMaxY, Math.ceil((st.y + halfExtent - worldY0) * hfScale));
            const col = hasTinted ? parseColor(st.c) : null;
            const isColored = Boolean(hasTinted && col &&
                st.c !== '#e8ecf2e0' && st.c !== '#dce8f6e0' && st.c !== '#c5d6eae0' && st.c !== '#ffffffe8' && st.c !== '#9aa4b4d0' &&
                (Math.abs(col.r - col.b) > 22 || Math.abs(col.g - col.b) > 22 || col.r < 208));
            if (isColored)
                lvHasColored = true;
            const colR = isColored ? col.r : 0;
            const colG = isColored ? col.g : 0;
            const colB = isColored ? col.b : 0;
            const stId = st.i | 0;
            const dux = invScale * cosR * invSize;
            const dvx = invScale * sinR * invSize;
            const inv255 = stampAlpha / 255;
            const silMax = silS - 1;
            const maxR2 = halfExtent * halfExtent;
            if (!isColored) {
                for (let y = py0; y <= py1; y++) {
                    const dy = (worldY0 + (y + 0.5) * invScale) - st.y;
                    const rem2 = maxR2 - dy * dy;
                    if (rem2 <= 0)
                        continue;
                    const dxMax = Math.sqrt(rem2);
                    const rx0 = Math.max(px0, Math.floor((st.x - dxMax - worldX0) * hfScale));
                    const rx1 = Math.min(px1, Math.ceil((st.x + dxMax - worldX0) * hfScale));
                    if (rx1 < rx0)
                        continue;
                    const rowOff = y * fullW;
                    const xStartW = worldX0 + (rx0 + 0.5) * invScale - st.x;
                    let u = (xStartW * cosR - dy * sinR) * invSize + halfSil;
                    let v = (xStartW * sinR + dy * cosR) * invSize + halfSil;
                    if (tierId) {
                        for (let x = rx0; x <= rx1; x++, u += dux, v += dvx) {
                            if (u < 0 || u >= silMax || v < 0 || v >= silMax)
                                continue;
                            const idx = rowOff + x;
                            const prev = tierAcc[idx];
                            if (prev >= 0.992 && tierId[idx] >= stId)
                                continue;
                            const aByte = silData[(v | 0) * silS + (u | 0)];
                            if (aByte < 4)
                                continue;
                            const aS = aByte * inv255;
                            if (prev < 0.992)
                                tierAcc[idx] = prev + aS * (1 - prev);
                            if (aS >= 0.04 && stId > tierId[idx])
                                tierId[idx] = stId;
                        }
                    }
                    else {
                        for (let x = rx0; x <= rx1; x++, u += dux, v += dvx) {
                            if (u < 0 || u >= silMax || v < 0 || v >= silMax)
                                continue;
                            const idx = rowOff + x;
                            const prev = tierAcc[idx];
                            if (prev >= 0.992)
                                continue;
                            const aByte = silData[(v | 0) * silS + (u | 0)];
                            if (aByte < 4)
                                continue;
                            tierAcc[idx] = prev + (aByte * inv255) * (1 - prev);
                        }
                    }
                }
            }
            else {
                const xStartWorld = worldX0 + (px0 + 0.5) * invScale - st.x;
                for (let y = py0; y <= py1; y++) {
                    const dy = (worldY0 + (y + 0.5) * invScale) - st.y;
                    const rowOff = y * fullW;
                    const oy = y - outOff;
                    const directTintRow = (!useTierTintLv && oy >= 0 && oy < outH) ? oy * outW : -1;
                    let u = (xStartWorld * cosR - dy * sinR) * invSize + halfSil;
                    let v = (xStartWorld * sinR + dy * cosR) * invSize + halfSil;
                    for (let x = px0; x <= px1; x++, u += dux, v += dvx) {
                        if (u < 0 || u >= silMax || v < 0 || v >= silMax)
                            continue;
                        const idx = rowOff + x;
                        const prev = tierAcc[idx];
                        const aByte = silData[(v | 0) * silS + (u | 0)];
                        if (aByte < 4)
                            continue;
                        const aS = aByte * inv255;
                        if (prev < 0.992)
                            tierAcc[idx] = prev + aS * (1 - prev);
                        if (tierId && aS >= 0.04 && stId > tierId[idx])
                            tierId[idx] = stId;
                        if (useTierTintLv) {
                            const w = aS * 0.85;
                            const oldA = tierTintA[idx];
                            const newA = oldA + w * (1 - oldA);
                            if (newA > 0.001) {
                                const inv = 1 / newA;
                                tierTintR[idx] = (tierTintR[idx] * oldA * (1 - w) + colR * w) * inv;
                                tierTintG[idx] = (tierTintG[idx] * oldA * (1 - w) + colG * w) * inv;
                                tierTintB[idx] = (tierTintB[idx] * oldA * (1 - w) + colB * w) * inv;
                                tierTintA[idx] = newA;
                            }
                        }
                        else if (directTintRow >= 0) {
                            const ox = x - outOff;
                            if (ox >= 0 && ox < outW) {
                                const ti = directTintRow + ox;
                                const w = aS * 0.85;
                                const oldA = tintA[ti];
                                const newA = oldA + w * (1 - oldA);
                                if (newA > 0.001) {
                                    const inv = 1 / newA;
                                    tintR[ti] = (tintR[ti] * oldA * (1 - w) + colR * w) * inv;
                                    tintG[ti] = (tintG[ti] * oldA * (1 - w) + colG * w) * inv;
                                    tintB[ti] = (tintB[ti] * oldA * (1 - w) + colB * w) * inv;
                                    tintA[ti] = newA;
                                }
                            }
                        }
                    }
                }
            }
        }
        const th = SNOW_TIER_HEIGHTS[lv];
        if (th > maxPeakH)
            maxPeakH = th;
        const kSm = lv <= 2 ? 0 : Math.min(0.85, 0.30 + (lv - 2) * 0.11);
        const lo = lv === 1 ? 0.06 : lv === 2 ? 0.04 : 0.05;
        const hi = lv === 1 ? 0.82 : lv === 2 ? 0.86 : 0.975;
        const invSpan = 1 / (hi - lo);
        const profLut = _HF_PROF_LUT[lv];
        const edgeWobMul = lv === 1 ? 0.26 : lv === 2 ? 0.16 : 0.11;
        const applyTintLv = Boolean(useTierTintLv && lvHasColored && tintA);
        const wxStart0 = worldX0 + (bMinX + 0.5) * invScale;
        const step072 = invScale * 0.72;
        for (let y = bMinY; y <= bMaxY; y++) {
            const row = y * fullW;
            const wy = worldY0 + (y + 0.5) * invScale;
            const vy = (Math.floor(wy * 0.72 + 1e-4) & 511) << 9;
            const oyT = y - outOff;
            const extTintRow = (applyTintLv && oyT >= 0 && oyT < outH) ? oyT * outW : -1;
            let fx072 = _hfPhase512(wxStart0 * 0.72);
            for (let x = bMinX; x <= bMaxX; x++, fx072 += step072) {
                const idx = row + x;
                const aBase = tierAcc[idx];
                if (aBase < 0.018)
                    continue;
                const kMap = vy | ((fx072 | 0) & 511);
                const edgeWob = (uPillow[kMap] * 0.44 + uSastrugi[kMap] * 0.34 + (uVeil[kMap] - 0.5) * 0.42) * edgeWobMul;
                let u = (aBase + edgeWob - lo) * invSpan;
                if (u <= 0)
                    continue;
                if (u > 1)
                    u = 1;
                if (needMaskBuf) {
                    const mVal = u >= 0.30 ? 255 : ((u * (255 / 0.30) + 0.5) | 0);
                    if (mVal > maskBuf[idx])
                        maskBuf[idx] = mVal;
                }
                const hNew = th * profLut[(u * 256) | 0];
                if (hNew <= 0.001)
                    continue;
                if (snowId && tierId) {
                    const idNew = tierId[idx];
                    if (idNew > snowId[idx])
                        snowId[idx] = idNew;
                }
                if (extTintRow >= 0) {
                    const tA = tierTintA[idx];
                    if (tA > 0.002) {
                        const oxT = x - outOff;
                        if (oxT >= 0 && oxT < outW) {
                            const ti = extTintRow + oxT;
                            const oldA = tintA[ti];
                            const newA = oldA + tA * (1 - oldA);
                            if (newA > 0.001) {
                                const inv = 1 / newA;
                                tintR[ti] = (tintR[ti] * oldA * (1 - tA) + tierTintR[idx] * tA) * inv;
                                tintG[ti] = (tintG[ti] * oldA * (1 - tA) + tierTintG[idx] * tA) * inv;
                                tintB[ti] = (tintB[ti] * oldA * (1 - tA) + tierTintB[idx] * tA) * inv;
                                tintA[ti] = newA;
                            }
                        }
                    }
                }
                const hOld = H[idx];
                if (hOld <= 0.001 || kSm <= 0) {
                    if (hNew > hOld) {
                        H[idx] = hNew;
                        if (hNew > maxPeakH)
                            maxPeakH = hNew;
                    }
                }
                else {
                    const diff = Math.abs(hNew - hOld);
                    const hm = kSm - diff;
                    if (hm > 0) {
                        const r = hm / kSm;
                        const hBlend = (hNew > hOld ? hNew : hOld) + r * r * kSm * 0.20;
                        H[idx] = hBlend;
                        if (hBlend > maxPeakH)
                            maxPeakH = hBlend;
                    }
                    else if (hNew > hOld) {
                        H[idx] = hNew;
                        if (hNew > maxPeakH)
                            maxPeakH = hNew;
                    }
                }
            }
        }
    }
    boxState.snowBoxX0 = snowBoxX0;
    boxState.snowBoxY0 = snowBoxY0;
    boxState.snowBoxX1 = snowBoxX1;
    boxState.snowBoxY1 = snowBoxY1;
    boxState.maxPeakH = maxPeakH;
}
function _hfApplyCarves(carveList, fullW, fullH, outW, outH, outOff, worldX0, worldY0, hfScale, invScale, reqMinGx, reqMinGy, now, hasAnyTint, useFinalCache, hfCache, fading, H, H2, tierAcc, tintR, tintG, tintB, tintA, uPillow, uVeil, uCrust, dHeight, boxState, saveAccTo = null) {
    const snowBoxX0 = boxState.snowBoxX0;
    const snowBoxY0 = boxState.snowBoxY0;
    const snowBoxX1 = boxState.snowBoxX1;
    const snowBoxY1 = boxState.snowBoxY1;
    let cMinX = fullW, cMinY = fullH, cMaxX = -1, cMaxY = -1;
    for (let i = 0; i < carveList.length; i++) {
        const st = carveList[i];
        const hr = (Number(st.s) || 80) * 0.73;
        const x0 = Math.max(snowBoxX0, Math.floor((st.x - hr - worldX0) * hfScale));
        const y0 = Math.max(snowBoxY0, Math.floor((st.y - hr - worldY0) * hfScale));
        const x1 = Math.min(snowBoxX1, Math.ceil((st.x + hr - worldX0) * hfScale));
        const y1 = Math.min(snowBoxY1, Math.ceil((st.y + hr - worldY0) * hfScale));
        if (x0 < cMinX)
            cMinX = x0;
        if (y0 < cMinY)
            cMinY = y0;
        if (x1 > cMaxX)
            cMaxX = x1;
        if (y1 > cMaxY)
            cMaxY = y1;
    }
    if (cMaxX < cMinX || cMaxY < cMinY)
        return;
    boxState.carveBoxX0 = cMinX;
    boxState.carveBoxY0 = cMinY;
    boxState.carveBoxX1 = cMaxX;
    boxState.carveBoxY1 = cMaxY;
    if (useFinalCache && hfCache) {
        const rX0 = Math.max(0, cMinX - 2);
        const rY0 = Math.max(0, cMinY - 2);
        const rX1 = Math.min(fullW - 1, cMaxX + 2);
        const rY1 = Math.min(fullH - 1, cMaxY + 2);
        const rawH = hfCache.H;
        const cW = hfCache.w;
        const srcOffX = reqMinGx - hfCache.minGx;
        const srcOffY = reqMinGy - hfCache.minGy;
        const rSpan = rX1 - rX0 + 1;
        for (let y = rY0; y <= rY1; y++) {
            const sIdx = (srcOffY + y) * cW + (srcOffX + rX0);
            H.set(rawH.subarray(sIdx, sIdx + rSpan), y * fullW + rX0);
        }
    }
    for (let y = cMinY; y <= cMaxY; y++) {
        const rStart = y * fullW + cMinX;
        const rEnd = y * fullW + cMaxX + 1;
        tierAcc.fill(0, rStart, rEnd);
        H2.fill(0, rStart, rEnd);
    }
    for (let i = 0; i < carveList.length; i++) {
        const st = carveList[i];
        const rng = _scratchRng.reset(st.seed);
        const kind = st.t === STAIN.FOOTPRINT
            ? (FP_KIND_BY_SUBTYPE[st.fp] ?? 'footprint')
            : (KIND_BY_TYPE[st.t] ?? 'splat');
        const kindN = Math.max(1, BloodAtlas.kindCount(kind));
        const variant = rng.int(kindN);
        const size = st.s * rng.range(0.94, 1.06);
        let grow = 1;
        const fade = fading.get(st.i);
        if (fade && fade.grow) {
            const p = Math.min(1, Math.max(0, (now - fade.start) / Math.max(1, fade.ms)));
            grow = 1 - Math.pow(1 - p, 3);
        }
        rng.range(0.92, 1);
        const rot = st.r + rng.range(-0.05, 0.05);
        const isTrench = st.t === STAIN.SMEAR;
        const flipX = (isTrench && (st.seed & 2)) ? -1 : 1;
        const flipY = (isTrench && (st.seed & 4)) ? -1 : 1;
        const effSize = size * grow;
        if (!(effSize > 4))
            continue;
        const carveAlpha = Math.min(1, (Number(st.a) || 0.75) / 0.72);
        const sil = BloodAtlas.snowSilhouetteData(kind, variant);
        const silData = sil.data;
        const silS = sil.size;
        const halfSil = silS * 0.5;
        const cosR = Math.cos(-rot);
        const sinR = Math.sin(-rot);
        const invXCenter = (silS / (effSize * (isTrench ? 1.04 : 0.96))) * flipX;
        const invYCenter = (silS / (effSize * (isTrench ? 1.24 : 0.96))) * flipY;
        const invXBerm = (silS / (effSize * (isTrench ? 1.24 : 1.18))) * flipX;
        const invYBerm = (silS / (effSize * (isTrench ? 1.32 : 1.18))) * flipY;
        const halfExtent = effSize * 0.68;
        const px0 = Math.max(cMinX, Math.floor((st.x - halfExtent - worldX0) * hfScale));
        const py0 = Math.max(cMinY, Math.floor((st.y - halfExtent - worldY0) * hfScale));
        const px1 = Math.min(cMaxX, Math.ceil((st.x + halfExtent - worldX0) * hfScale));
        const py1 = Math.min(cMaxY, Math.ceil((st.y + halfExtent - worldY0) * hfScale));
        if (px1 < px0 || py1 < py0)
            continue;
        const col = hasAnyTint ? parseColor(st.c) : null;
        const isBloody = Boolean(hasAnyTint && _isTintedCarveColor(st.c, col));
        const colR = isBloody ? col.r : 0;
        const colG = isBloody ? col.g : 0;
        const colB = isBloody ? col.b : 0;
        const inv255 = carveAlpha / 255;
        const duxC = invScale * cosR * invXCenter;
        const dvxC = invScale * sinR * invYCenter;
        const duxB = invScale * cosR * invXBerm;
        const dvxB = invScale * sinR * invYBerm;
        const xStartW = worldX0 + (px0 + 0.5) * invScale - st.x;
        for (let y = py0; y <= py1; y++) {
            const dy = (worldY0 + (y + 0.5) * invScale) - st.y;
            const rowOff = y * fullW;
            const oy = y - outOff;
            const tintRow = (isBloody && oy >= 0 && oy < outH) ? oy * outW : -1;
            const rx0 = xStartW * cosR - dy * sinR;
            const ry0 = xStartW * sinR + dy * cosR;
            let uc = rx0 * invXCenter + halfSil;
            let vc = ry0 * invYCenter + halfSil;
            let ub = rx0 * invXBerm + halfSil;
            let vb = ry0 * invYBerm + halfSil;
            for (let x = px0; x <= px1; x++, uc += duxC, vc += dvxC, ub += duxB, vb += dvxB) {
                const idx = rowOff + x;
                if (H[idx] <= 0.04)
                    continue;
                if (uc >= 0 && uc < silS - 1 && vc >= 0 && vc < silS - 1) {
                    const uci = uc | 0, vci = vc | 0;
                    const sRc = vci * silS + uci;
                    const c00 = silData[sRc], c10 = silData[sRc + 1], c01 = silData[sRc + silS], c11 = silData[sRc + silS + 1];
                    if ((c00 | c10 | c01 | c11) >= 6) {
                        const fuc = uc - uci, fvc = vc - vci;
                        const b = (c00 + (c10 - c00) * fuc) * (1 - fvc) + (c01 + (c11 - c01) * fuc) * fvc;
                        if (b >= 5.5) {
                            const aC = Math.min(1, b * inv255 * (isTrench ? 1.32 : 1.18));
                            const val = isTrench ? aC : -aC;
                            const prev = tierAcc[idx];
                            if (Math.abs(val) > Math.abs(prev))
                                tierAcc[idx] = val;
                            if (tintRow >= 0) {
                                const ox = x - outOff;
                                if (ox >= 0 && ox < outW) {
                                    const ti = tintRow + ox;
                                    const wyT = worldY0 + (y + 0.5) * invScale;
                                    const wxT = worldX0 + (x + 0.5) * invScale;
                                    const kT = ((Math.floor(wyT * 1.15 + 1e-4) & 511) << 9) | (Math.floor(wxT * 1.15 + 1e-4) & 511);
                                    const clodPatch = 0.52 + uVeil[kT] * 0.42 + uPillow[kT] * 0.28 + dHeight[kT] * 0.22;
                                    const w = Math.min(0.92, aC * 0.76 * (clodPatch < 0.18 ? 0.18 : clodPatch > 1.25 ? 1.25 : clodPatch));
                                    const oldA = tintA[ti];
                                    const newA = oldA + w * (1 - oldA);
                                    if (newA > 0.001) {
                                        const inv = 1 / newA;
                                        tintR[ti] = (tintR[ti] * oldA * (1 - w) + colR * w) * inv;
                                        tintG[ti] = (tintG[ti] * oldA * (1 - w) + colG * w) * inv;
                                        tintB[ti] = (tintB[ti] * oldA * (1 - w) + colB * w) * inv;
                                        tintA[ti] = newA;
                                    }
                                    if (saveAccTo) {
                                        let ct = saveAccTo.carveTint;
                                        if (!ct) {
                                            ct = _ctCreate(outW, outH);
                                            saveAccTo.carveTint = ct;
                                        }
                                        _ctBlend(ct, ox, oy, colR, colG, colB, w);
                                    }
                                }
                            }
                        }
                    }
                }
                if (ub >= 0 && ub < silS - 1 && vb >= 0 && vb < silS - 1) {
                    const ubi = ub | 0, vbi = vb | 0;
                    const sRb = vbi * silS + ubi;
                    const b00 = silData[sRb], b10 = silData[sRb + 1], b01 = silData[sRb + silS], b11 = silData[sRb + silS + 1];
                    if ((b00 | b10 | b01 | b11) >= 12) {
                        const fub = ub - ubi, fvb = vb - vbi;
                        const bb = (b00 + (b10 - b00) * fub) * (1 - fvb) + (b01 + (b11 - b01) * fub) * fvb;
                        if (bb >= 11) {
                            const aB = bb * inv255;
                            if (aB > H2[idx])
                                H2[idx] = aB;
                        }
                    }
                }
            }
        }
    }
    if (saveAccTo) {
        _sfgCopyFromDense(saveAccTo.carveAcc, tierAcc, fullW, cMinX, cMinY, cMaxX, cMaxY);
        _sfgCopyFromDense(saveAccTo.bermAcc, H2, fullW, cMinX, cMinY, cMaxX, cMaxY);
        for (let i = 0; i < carveList.length; i++)
            saveAccTo.bakedIds.add(carveList[i].i);
    }
    const smX0 = Math.max(cMinX + 1, 1);
    const smX1 = Math.min(cMaxX - 1, fullW - 2);
    const smY0 = Math.max(cMinY + 1, 1);
    const smY1 = Math.min(cMaxY - 1, fullH - 2);
    if (smX1 >= smX0 && smY1 >= smY0) {
        for (let pass = 0; pass < 2; pass++) {
            for (let y = cMinY; y <= cMaxY; y++) {
                const row = y * fullW;
                let prev = tierAcc[row + smX0 - 1];
                if (prev < 0)
                    prev = 0;
                for (let x = smX0; x <= smX1; x++) {
                    const idx = row + x;
                    const cur = tierAcc[idx];
                    if (cur < 0) {
                        prev = 0;
                        continue;
                    }
                    let nxt = tierAcc[idx + 1];
                    if (nxt < 0)
                        nxt = 0;
                    tierAcc[idx] = prev * 0.25 + cur * 0.50 + nxt * 0.25;
                    prev = cur;
                }
            }
            for (let x = cMinX; x <= cMaxX; x++) {
                let prev = tierAcc[(smY0 - 1) * fullW + x];
                if (prev < 0)
                    prev = 0;
                for (let y = smY0; y <= smY1; y++) {
                    const idx = y * fullW + x;
                    const cur = tierAcc[idx];
                    if (cur < 0) {
                        prev = 0;
                        continue;
                    }
                    let nxt = tierAcc[idx + fullW];
                    if (nxt < 0)
                        nxt = 0;
                    tierAcc[idx] = prev * 0.25 + cur * 0.50 + nxt * 0.25;
                    prev = cur;
                }
            }
        }
    }
    const wxCarve0 = worldX0 + (cMinX + 0.5) * invScale;
    const stepCarveWob = invScale * 0.85;
    let maxPeakH = boxState.maxPeakH;
    for (let y = cMinY; y <= cMaxY; y++) {
        const row = y * fullW;
        const wy = worldY0 + (y + 0.5) * invScale;
        const vyWob = (Math.floor(wy * 0.85 + 1e-4) & 511) << 9;
        let fxWob = _hfPhase512(wxCarve0 * 0.85);
        for (let x = cMinX; x <= cMaxX; x++, fxWob += stepCarveWob) {
            const idx = row + x;
            const hOld = H[idx];
            if (hOld <= 0.04)
                continue;
            const cRaw = tierAcc[idx];
            let aC = Math.abs(cRaw);
            const aB = H2[idx];
            if (aC <= 0.002 && aB <= 0.02)
                continue;
            const kWob = vyWob | ((fxWob | 0) & 511);
            if (cRaw > 0.02 && aC < 0.96) {
                const wob = (uPillow[kWob] * 0.22 + uCrust[kWob] * 0.12);
                aC = aC + wob * (1 - Math.abs(aC * 2 - 1));
                if (aC < 0)
                    aC = 0;
                else if (aC > 1)
                    aC = 1;
            }
            const isTrench = cRaw > 0;
            const isShallowCover = hOld <= 0.72;
            const tEff = (isTrench && isShallowCover) ? Math.min(1, aC * 1.35) : aC;
            const tC = tEff >= 1 ? 1 : tEff * tEff * (3 - 2 * tEff);
            let hNext = hOld;
            if (tC > 0) {
                const deepK = hOld <= 0.68 ? 0 : hOld >= 1.45 ? 1 : (hOld - 0.68) * (1 / 0.77);
                const deepS = deepK * deepK * (3 - 2 * deepK);
                const shallowFloor = isTrench ? 0 : Math.max(0.01, hOld * 0.14);
                const deepFloor = Math.max(0.20, hOld * (isTrench ? 0.10 : 0.56));
                const floorH = shallowFloor + (deepFloor - shallowFloor) * deepS;
                hNext = hOld - (hOld - floorH) * tC;
                if (isTrench && hNext > 0.18) {
                    hNext += dHeight[kWob] * 0.16 * tC;
                }
            }
            if (aB > 0.02 && hOld > 0.30) {
                const invC = 1 - tC;
                const bermEnv = invC * invC * invC;
                if (bermEnv > 0.002) {
                    const lift = Math.min(1.65, (0.24 + hOld * 0.085) * aB * bermEnv);
                    hNext += lift;
                }
            }
            H[idx] = hNext > 0.005 ? hNext : 0;
            if (hNext > maxPeakH)
                maxPeakH = hNext;
        }
    }
    boxState.maxPeakH = maxPeakH;
}
/**
 * O(1) incremental snow carve update directly into `chunk.hfCache`:
 * rasterizes ONLY newly arrived carves (typically 1–2 stamps per token stride) into the
 * persistent `carveAcc`/`bermAcc` monoid buffers, updates `hfCache.carvedH` strictly inside
 * their tight local bbox (±4 texels), and records exact changed 16×16 blocks for downstream culling.
 */
function _hfApplyIncrementalCarves(newCarves, hfCache, reqMinGx, reqMinGy, fullW, fullH, blkW, blkH, hfScale, invScale, tierAcc, H2, uPillow, uSastrugi, uVeil, uCrust, dHeight, changedBlkMask, changedBlkMaxH) {
    if (!newCarves.length || !hfCache?.carvedH || !hfCache?.carveAcc || !hfCache?.bermAcc) {
        return { changedCount: 0, hasNewTint: false };
    }
    const cW = hfCache.w;
    const cH = hfCache.h;
    const cMinGx = hfCache.minGx;
    const cMinGy = hfCache.minGy;
    const cWorldX0 = cMinGx * invScale;
    const cWorldY0 = cMinGy * invScale;
    const rawH = hfCache.H;
    const carvedH = hfCache.carvedH;
    const carveAcc = hfCache.carveAcc;
    const bermAcc = hfCache.bermAcc;
    const cAccTiles = carveAcc.tiles;
    const cAccTileW = carveAcc.tileW;
    const bAccTiles = bermAcc.tiles;
    const bAccTileW = bermAcc.tileW;
    const bakedIds = hfCache.bakedCarveIds;
    const sMinX = Math.max(0, hfCache.sBoxGx0 - cMinGx);
    const sMinY = Math.max(0, hfCache.sBoxGy0 - cMinGy);
    const sMaxX = Math.min(cW - 1, hfCache.sBoxGx1 - cMinGx);
    const sMaxY = Math.min(cH - 1, hfCache.sBoxGy1 - cMinGy);
    if (sMaxX < sMinX || sMaxY < sMinY) {
        for (let i = 0; i < newCarves.length; i++)
            bakedIds.add(newCarves[i].i);
        return { changedCount: 0, hasNewTint: false };
    }
    let nX0 = cW, nY0 = cH, nX1 = -1, nY1 = -1;
    let accModified = false;
    let hasNewTint = false;
    let changedCount = 0;
    const offReqX = cMinGx - reqMinGx;
    const offReqY = cMinGy - reqMinGy;
    const baseMinGx = hfCache.baseMinGx;
    const baseMinGy = hfCache.baseMinGy;
    const baseOutW = hfCache.baseOutW;
    const baseOutH = hfCache.baseOutH;
    for (let i = 0; i < newCarves.length; i++) {
        const st = newCarves[i];
        if (!st)
            continue;
        bakedIds.add(st.i);
        const rng = _scratchRng.reset(st.seed);
        const kind = st.t === STAIN.FOOTPRINT
            ? (FP_KIND_BY_SUBTYPE[st.fp] ?? 'footprint')
            : (KIND_BY_TYPE[st.t] ?? 'splat');
        const kindN = Math.max(1, BloodAtlas.kindCount(kind));
        const variant = rng.int(kindN);
        const size = st.s * rng.range(0.94, 1.06);
        rng.range(0.92, 1);
        const rot = st.r + rng.range(-0.05, 0.05);
        const isTrench = st.t === STAIN.SMEAR;
        const flipX = (isTrench && (st.seed & 2)) ? -1 : 1;
        const flipY = (isTrench && (st.seed & 4)) ? -1 : 1;
        if (!(size > 4))
            continue;
        const carveAlpha = Math.min(1, (Number(st.a) || 0.75) / 0.72);
        const sil = BloodAtlas.snowSilhouetteData(kind, variant);
        const silData = sil.data;
        const silS = sil.size;
        const halfSil = silS * 0.5;
        const cosR = Math.cos(-rot);
        const sinR = Math.sin(-rot);
        const invXCenter = (silS / (size * (isTrench ? 1.04 : 0.96))) * flipX;
        const invYCenter = (silS / (size * (isTrench ? 1.24 : 0.96))) * flipY;
        const invXBerm = (silS / (size * (isTrench ? 1.24 : 1.18))) * flipX;
        const invYBerm = (silS / (size * (isTrench ? 1.32 : 1.18))) * flipY;
        const halfExtent = size * 0.68;
        const px0 = Math.max(sMinX, Math.floor((st.x - halfExtent - cWorldX0) * hfScale));
        const py0 = Math.max(sMinY, Math.floor((st.y - halfExtent - cWorldY0) * hfScale));
        const px1 = Math.min(sMaxX, Math.ceil((st.x + halfExtent - cWorldX0) * hfScale));
        const py1 = Math.min(sMaxY, Math.ceil((st.y + halfExtent - cWorldY0) * hfScale));
        if (px1 < px0 || py1 < py0)
            continue;
        const col = parseColor(st.c);
        const isBloody = _isTintedCarveColor(st.c, col);
        let ct = null;
        const colR = isBloody ? col.r : 0;
        const colG = isBloody ? col.g : 0;
        const colB = isBloody ? col.b : 0;
        if (isBloody && baseOutW > 0 && baseOutH > 0) {
            if (!hfCache.carveTint)
                hfCache.carveTint = _ctCreate(baseOutW, baseOutH);
            ct = hfCache.carveTint;
            hasNewTint = true;
        }
        const inv255 = carveAlpha / 255;
        const duxC = invScale * cosR * invXCenter;
        const dvxC = invScale * sinR * invYCenter;
        const duxB = invScale * cosR * invXBerm;
        const dvxB = invScale * sinR * invYBerm;
        const xStartW = cWorldX0 + (px0 + 0.5) * invScale - st.x;
        const silMax = silS - 1;
        let stMod = false;
        let modX0 = cW, modY0 = cH, modX1 = -1, modY1 = -1;
        for (let y = py0; y <= py1; y++) {
            const wyT = cWorldY0 + (y + 0.5) * invScale;
            const dy = wyT - st.y;
            const rowOff = y * cW;
            const byT = (cMinGy + y) - baseMinGy;
            const ctRow = (ct && byT >= 0 && byT < baseOutH) ? byT * baseOutW : -1;
            const rx0 = xStartW * cosR - dy * sinR;
            const ry0 = xStartW * sinR + dy * cosR;
            let uc = rx0 * invXCenter + halfSil;
            let vc = ry0 * invYCenter + halfSil;
            let ub = rx0 * invXBerm + halfSil;
            let vb = ry0 * invYBerm + halfSil;
            const cTileRow = (y >> 5) * cAccTileW;
            const bTileRow = (y >> 5) * bAccTileW;
            const yInTileOff = (y & 31) << 5;
            let prevTx = -1;
            let curCTile = null;
            let curBTile = null;
            for (let x = px0; x <= px1; x++, uc += duxC, vc += dvxC, ub += duxB, vb += dvxB) {
                const idx = rowOff + x;
                if (rawH[idx] <= 0.04)
                    continue;
                const tx = x >> 5;
                if (tx !== prevTx) {
                    prevTx = tx;
                    curCTile = cAccTiles[cTileRow + tx];
                    curBTile = bAccTiles[bTileRow + tx];
                }
                const tLocal = yInTileOff | (x & 31);
                const prevV = curCTile ? curCTile[tLocal] : 0;
                const absPrev = prevV < 0 ? -prevV : prevV;
                if ((absPrev < 1 || ctRow >= 0) && uc >= 0 && uc < silMax && vc >= 0 && vc < silMax) {
                    const uci = uc | 0, vci = vc | 0;
                    const sRc = vci * silS + uci;
                    const c00 = silData[sRc], c10 = silData[sRc + 1], c01 = silData[sRc + silS], c11 = silData[sRc + silS + 1];
                    if ((c00 | c10 | c01 | c11) >= 6) {
                        const fuc = uc - uci, fvc = vc - vci;
                        const b = (c00 + (c10 - c00) * fuc) * (1 - fvc) + (c01 + (c11 - c01) * fuc) * fvc;
                        if (b >= 5.5) {
                            const aC = Math.min(1, b * inv255 * (isTrench ? 1.32 : 1.18));
                            const val = isTrench ? aC : -aC;
                            if (aC > absPrev) {
                                if (!curCTile) {
                                    curCTile = new Float32Array(_SFG_TILE_FLOATS);
                                    cAccTiles[cTileRow + tx] = curCTile;
                                    carveAcc.bytes += _SFG_TILE_BYTES;
                                }
                                curCTile[tLocal] = val;
                                stMod = true;
                                if (x < modX0)
                                    modX0 = x;
                                if (x > modX1)
                                    modX1 = x;
                                if (y < modY0)
                                    modY0 = y;
                                if (y > modY1)
                                    modY1 = y;
                            }
                            if (ctRow >= 0) {
                                const bxT = (cMinGx + x) - baseMinGx;
                                if (bxT >= 0 && bxT < baseOutW) {
                                    const wxT = cWorldX0 + (x + 0.5) * invScale;
                                    const kT = ((Math.floor(wyT * 1.15 + 1e-4) & 511) << 9) | (Math.floor(wxT * 1.15 + 1e-4) & 511);
                                    const clodPatch = 0.52 + uVeil[kT] * 0.42 + uPillow[kT] * 0.28 + dHeight[kT] * 0.22;
                                    const w = Math.min(0.92, aC * 0.76 * (clodPatch < 0.18 ? 0.18 : clodPatch > 1.25 ? 1.25 : clodPatch));
                                    if (_ctBlend(ct, bxT, byT, colR, colG, colB, w) && changedBlkMask) {
                                        const fx = x + offReqX;
                                        const fy = y + offReqY;
                                        if (fx >= 0 && fx < fullW && fy >= 0 && fy < fullH) {
                                            const bIdx = (fy >> 3) * blkW + (fx >> 3);
                                            if (changedBlkMask[bIdx] === 0) {
                                                changedBlkMask[bIdx] = 1;
                                                changedCount++;
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                const prevB = curBTile ? curBTile[tLocal] : 0;
                if (prevB < 1 && ub >= 0 && ub < silMax && vb >= 0 && vb < silMax) {
                    const ubi = ub | 0, vbi = vb | 0;
                    const sRb = vbi * silS + ubi;
                    const b00 = silData[sRb], b10 = silData[sRb + 1], b01 = silData[sRb + silS], b11 = silData[sRb + silS + 1];
                    if ((b00 | b10 | b01 | b11) >= 12) {
                        const fub = ub - ubi, fvb = vb - vbi;
                        const bb = (b00 + (b10 - b00) * fub) * (1 - fvb) + (b01 + (b11 - b01) * fub) * fvb;
                        if (bb >= 11) {
                            const aB = bb * inv255;
                            if (aB > prevB) {
                                if (!curBTile) {
                                    curBTile = new Float32Array(_SFG_TILE_FLOATS);
                                    bAccTiles[bTileRow + tx] = curBTile;
                                    bermAcc.bytes += _SFG_TILE_BYTES;
                                }
                                curBTile[tLocal] = aB;
                                stMod = true;
                                if (x < modX0)
                                    modX0 = x;
                                if (x > modX1)
                                    modX1 = x;
                                if (y < modY0)
                                    modY0 = y;
                                if (y > modY1)
                                    modY1 = y;
                            }
                        }
                    }
                }
            }
        }
        if (stMod) {
            accModified = true;
            if (modX0 < nX0)
                nX0 = modX0;
            if (modY0 < nY0)
                nY0 = modY0;
            if (modX1 > nX1)
                nX1 = modX1;
            if (modY1 > nY1)
                nY1 = modY1;
        }
    }
    if (!accModified || nX1 < nX0 || nY1 < nY0) {
        return { changedCount, hasNewTint };
    }
    // Update carvedH strictly inside [nX0-3..nX1+3, nY0-3..nY1+3] (exact radius: 2-pass smooth ±2 + 3-tap blur ±1)
    const bX0 = Math.max(1, nX0 - 3);
    const bY0 = Math.max(1, nY0 - 3);
    const bX1 = Math.min(cW - 2, nX1 + 3);
    const bY1 = Math.min(cH - 2, nY1 + 3);
    if (bX1 < bX0 || bY1 < bY0)
        return { changedCount, hasNewTint };
    const uX0 = Math.max(0, bX0 - 3);
    const uY0 = Math.max(0, bY0 - 3);
    const uX1 = Math.min(cW - 1, bX1 + 3);
    const uY1 = Math.min(cH - 1, bY1 + 3);
    const locW = uX1 - uX0 + 1;
    const locH = uY1 - uY0 + 1;
    const locTotal = locW * locH;
    const accBuf = locTotal <= tierAcc.length ? tierAcc : new Float32Array(locTotal);
    const hBuf = locTotal <= H2.length ? H2 : new Float32Array(locTotal);
    const hasPosCarve = _sfgCopyToDense(carveAcc, accBuf, locW, uX0, uY0, locW, locH);
    const smX0 = 1, smX1 = locW - 2;
    const smY0 = 1, smY1 = locH - 2;
    if (hasPosCarve && smX1 >= smX0 && smY1 >= smY0) {
        for (let pass = 0; pass < 2; pass++) {
            for (let ly = 0; ly < locH; ly++) {
                const row = ly * locW;
                let prev = accBuf[row + smX0 - 1];
                if (prev < 0)
                    prev = 0;
                for (let lx = smX0; lx <= smX1; lx++) {
                    const idx = row + lx;
                    const cur = accBuf[idx];
                    if (cur < 0) {
                        prev = 0;
                        continue;
                    }
                    let nxt = accBuf[idx + 1];
                    if (nxt < 0)
                        nxt = 0;
                    accBuf[idx] = prev * 0.25 + cur * 0.50 + nxt * 0.25;
                    prev = cur;
                }
            }
            for (let lx = 0; lx < locW; lx++) {
                let prev = accBuf[(smY0 - 1) * locW + lx];
                if (prev < 0)
                    prev = 0;
                for (let ly = smY0; ly <= smY1; ly++) {
                    const idx = ly * locW + lx;
                    const cur = accBuf[idx];
                    if (cur < 0) {
                        prev = 0;
                        continue;
                    }
                    let nxt = accBuf[idx + locW];
                    if (nxt < 0)
                        nxt = 0;
                    accBuf[idx] = prev * 0.25 + cur * 0.50 + nxt * 0.25;
                    prev = cur;
                }
            }
        }
    }
    // Apply depression + berm formula to rawH -> hBuf over [bX0-1..bX1+1, bY0-1..bY1+1]
    const apX0 = bX0 - 1 - uX0;
    const apY0 = bY0 - 1 - uY0;
    const apX1 = bX1 + 1 - uX0;
    const apY1 = bY1 + 1 - uY0;
    const wxAp0 = cWorldX0 + (uX0 + apX0 + 0.5) * invScale;
    const stepCarveWob = invScale * 0.85;
    for (let ly = apY0; ly <= apY1; ly++) {
        const cy = uY0 + ly;
        const cRow = cy * cW + uX0;
        const lRow = ly * locW;
        const bTileRow = (cy >> 5) * bAccTileW;
        const bYInTile = (cy & 31) << 5;
        let prevBTx = -1;
        let curBTile = null;
        const wy = cWorldY0 + (cy + 0.5) * invScale;
        const vyWob = (Math.floor(wy * 0.85 + 1e-4) & 511) << 9;
        let fxWob = _hfPhase512(wxAp0 * 0.85);
        for (let lx = apX0; lx <= apX1; lx++, fxWob += stepCarveWob) {
            const cIdx = cRow + lx;
            const hOld = rawH[cIdx];
            if (hOld <= 0.04) {
                hBuf[lRow + lx] = hOld;
                continue;
            }
            const cRaw = accBuf[lRow + lx];
            let aC = Math.abs(cRaw);
            const cx = uX0 + lx;
            const bTx = cx >> 5;
            if (bTx !== prevBTx) {
                prevBTx = bTx;
                curBTile = bAccTiles[bTileRow + bTx];
            }
            const aB = curBTile ? curBTile[bYInTile | (cx & 31)] : 0;
            if (aC <= 0.002 && aB <= 0.02) {
                hBuf[lRow + lx] = hOld;
                continue;
            }
            const kWob = vyWob | ((fxWob | 0) & 511);
            if (cRaw > 0.02 && aC < 0.96) {
                const wob = (uPillow[kWob] * 0.22 + uCrust[kWob] * 0.12);
                aC = aC + wob * (1 - Math.abs(aC * 2 - 1));
                if (aC < 0)
                    aC = 0;
                else if (aC > 1)
                    aC = 1;
            }
            const isTrench = cRaw > 0;
            const isShallowCover = hOld <= 0.72;
            const tEff = (isTrench && isShallowCover) ? Math.min(1, aC * 1.35) : aC;
            const tC = tEff >= 1 ? 1 : tEff * tEff * (3 - 2 * tEff);
            let hNext = hOld;
            if (tC > 0) {
                const deepK = hOld <= 0.68 ? 0 : hOld >= 1.45 ? 1 : (hOld - 0.68) * (1 / 0.77);
                const deepS = deepK * deepK * (3 - 2 * deepK);
                const shallowFloor = isTrench ? 0 : Math.max(0.01, hOld * 0.14);
                const deepFloor = Math.max(0.20, hOld * (isTrench ? 0.10 : 0.56));
                const floorH = shallowFloor + (deepFloor - shallowFloor) * deepS;
                hNext = hOld - (hOld - floorH) * tC;
                if (isTrench && hNext > 0.18) {
                    hNext += dHeight[kWob] * 0.16 * tC;
                }
            }
            if (aB > 0.02 && hOld > 0.30) {
                const invC = 1 - tC;
                const bermEnv = invC * invC * invC;
                if (bermEnv > 0.002) {
                    const lift = Math.min(1.65, (0.24 + hOld * 0.085) * aB * bermEnv);
                    hNext += lift;
                }
            }
            hBuf[lRow + lx] = hNext > 0.005 ? hNext : 0;
        }
    }
    // 3-tap horizontal blur (hBuf -> accBuf) then vertical blur + sastrugi -> hfCache.carvedH
    const lbX0 = bX0 - uX0;
    const lbY0 = bY0 - uY0;
    const lbX1 = bX1 - uX0;
    const lbY1 = bY1 - uY0;
    for (let ly = lbY0 - 1; ly <= lbY1 + 1; ly++) {
        const lRow = ly * locW;
        accBuf[lRow + lbX0 - 1] = hBuf[lRow + lbX0 - 1];
        for (let lx = lbX0; lx <= lbX1; lx++) {
            const li = lRow + lx;
            accBuf[li] = hBuf[li - 1] * 0.20 + hBuf[li] * 0.60 + hBuf[li + 1] * 0.20;
        }
        accBuf[lRow + lbX1 + 1] = hBuf[lRow + lbX1 + 1];
    }
    let maxPeakH = hfCache.maxPeakH || 0;
    const wxBl0 = cWorldX0 + (bX0 + 0.5) * invScale;
    const step062 = invScale * 0.62;
    for (let ly = lbY0; ly <= lbY1; ly++) {
        const cy = uY0 + ly;
        const cRow = cy * cW + uX0;
        const lRow = ly * locW;
        const wy = cWorldY0 + (cy + 0.5) * invScale;
        const vy = (Math.floor(wy * 0.62 + 1e-4) & 511) << 9;
        let fx062 = _hfPhase512(wxBl0 * 0.62);
        const fyReq = cy + offReqY;
        const inReqY = Boolean(changedBlkMask && fyReq >= 0 && fyReq < fullH);
        const blkRowReq = inReqY ? (fyReq >> 3) * blkW : 0;
        for (let lx = lbX0; lx <= lbX1; lx++, fx062 += step062) {
            const li = lRow + lx;
            let h = Math.fround(accBuf[li - locW] * 0.20 + accBuf[li] * 0.60 + accBuf[li + locW] * 0.20);
            if (h <= 0.02) {
                h = 0;
            }
            else if (h > 0.14) {
                const kMap = vy | ((fx062 | 0) & 511);
                const amp = Math.min(1, (h - 0.14) * 0.55) * (0.10 + Math.min(0.42, h * 0.024));
                const nextH = h + (uPillow[kMap] * 0.44 + uSastrugi[kMap] * 0.44) * amp;
                h = nextH > 0.02 ? nextH : 0.02;
            }
            const cIdx = cRow + lx;
            const prevH = carvedH[cIdx];
            carvedH[cIdx] = h;
            if (h > maxPeakH)
                maxPeakH = h;
            if (inReqY && Math.abs(h - prevH) > 0.003) {
                const fxReq = (uX0 + lx) + offReqX;
                if (fxReq >= 0 && fxReq < fullW) {
                    const bIdx = blkRowReq + (fxReq >> 3);
                    if (changedBlkMask[bIdx] === 0) {
                        changedBlkMask[bIdx] = 1;
                        changedCount++;
                    }
                    if (changedBlkMaxH) {
                        const peak = prevH > h ? prevH : h;
                        if (peak > changedBlkMaxH[bIdx])
                            changedBlkMaxH[bIdx] = peak;
                    }
                }
            }
        }
    }
    hfCache.maxPeakH = maxPeakH;
    return { changedCount, hasNewTint };
}
/**
 * Fast (~3 ms) full-chunk `hfCache.carvedH` reconstruction directly from warm `hfCache.H`
 * plus preserved sparse `carveAcc` + `bermAcc` (no re-rasterization of 100+ carve silhouettes!).
 * Bit-exact with `_hfApplyCarves` + `_hfBlurAndDunes` (`maxDiff = 0`).
 */
function _hfRebuildCarvedFromAcc(hfCache, invScale, tierAcc, H2, uPillow, uSastrugi, uVeil, uCrust, dHeight) {
    const cW = hfCache.w;
    const cH = hfCache.h;
    const cTotal = cW * cH;
    const rawH = hfCache.H;
    const carvedH = hfCache.carvedH;
    const carveAcc = hfCache.carveAcc;
    const bermAcc = hfCache.bermAcc;
    const cWorldX0 = hfCache.minGx * invScale;
    const cWorldY0 = hfCache.minGy * invScale;
    const accBuf = cTotal <= tierAcc.length ? tierAcc : new Float32Array(cTotal);
    const hBuf = cTotal <= H2.length ? H2 : new Float32Array(cTotal);
    const hasPosCarve = _sfgCopyToDense(carveAcc, accBuf, cW, 0, 0, cW, cH);
    const smX0 = 1, smX1 = cW - 2;
    const smY0 = 1, smY1 = cH - 2;
    if (hasPosCarve && smX1 >= smX0 && smY1 >= smY0) {
        for (let pass = 0; pass < 2; pass++) {
            for (let ly = 0; ly < cH; ly++) {
                const row = ly * cW;
                let prev = accBuf[row + smX0 - 1];
                if (prev < 0)
                    prev = 0;
                for (let lx = smX0; lx <= smX1; lx++) {
                    const idx = row + lx;
                    const cur = accBuf[idx];
                    if (cur < 0) {
                        prev = 0;
                        continue;
                    }
                    let nxt = accBuf[idx + 1];
                    if (nxt < 0)
                        nxt = 0;
                    accBuf[idx] = prev * 0.25 + cur * 0.50 + nxt * 0.25;
                    prev = cur;
                }
            }
            for (let lx = 0; lx < cW; lx++) {
                let prev = accBuf[(smY0 - 1) * cW + lx];
                if (prev < 0)
                    prev = 0;
                for (let ly = smY0; ly <= smY1; ly++) {
                    const idx = ly * cW + lx;
                    const cur = accBuf[idx];
                    if (cur < 0) {
                        prev = 0;
                        continue;
                    }
                    let nxt = accBuf[idx + cW];
                    if (nxt < 0)
                        nxt = 0;
                    accBuf[idx] = prev * 0.25 + cur * 0.50 + nxt * 0.25;
                    prev = cur;
                }
            }
        }
    }
    const bAccTiles = bermAcc.tiles;
    const bAccTileW = bermAcc.tileW;
    const wxAp0 = cWorldX0 + 0.5 * invScale;
    const stepCarveWob = invScale * 0.85;
    for (let cy = 0; cy < cH; cy++) {
        const cRow = cy * cW;
        const bTileRow = (cy >> 5) * bAccTileW;
        const bYInTile = (cy & 31) << 5;
        let prevBTx = -1;
        let curBTile = null;
        const wy = cWorldY0 + (cy + 0.5) * invScale;
        const vyWob = (Math.floor(wy * 0.85 + 1e-4) & 511) << 9;
        let fxWob = _hfPhase512(wxAp0 * 0.85);
        for (let cx = 0; cx < cW; cx++, fxWob += stepCarveWob) {
            const idx = cRow + cx;
            const hOld = rawH[idx];
            if (hOld <= 0.04) {
                hBuf[idx] = hOld;
                continue;
            }
            const cRaw = accBuf[idx];
            let aC = Math.abs(cRaw);
            const bTx = cx >> 5;
            if (bTx !== prevBTx) {
                prevBTx = bTx;
                curBTile = bAccTiles[bTileRow + bTx];
            }
            const aB = curBTile ? curBTile[bYInTile | (cx & 31)] : 0;
            if (aC <= 0.002 && aB <= 0.02) {
                hBuf[idx] = hOld;
                continue;
            }
            const kWob = vyWob | ((fxWob | 0) & 511);
            if (cRaw > 0.02 && aC < 0.96) {
                const wob = (uPillow[kWob] * 0.22 + uCrust[kWob] * 0.12);
                aC = aC + wob * (1 - Math.abs(aC * 2 - 1));
                if (aC < 0)
                    aC = 0;
                else if (aC > 1)
                    aC = 1;
            }
            const isTrench = cRaw > 0;
            const isShallowCover = hOld <= 0.72;
            const tEff = (isTrench && isShallowCover) ? Math.min(1, aC * 1.35) : aC;
            const tC = tEff >= 1 ? 1 : tEff * tEff * (3 - 2 * tEff);
            let hNext = hOld;
            if (tC > 0) {
                const deepK = hOld <= 0.68 ? 0 : hOld >= 1.45 ? 1 : (hOld - 0.68) * (1 / 0.77);
                const deepS = deepK * deepK * (3 - 2 * deepK);
                const shallowFloor = isTrench ? 0 : Math.max(0.01, hOld * 0.14);
                const deepFloor = Math.max(0.20, hOld * (isTrench ? 0.10 : 0.56));
                const floorH = shallowFloor + (deepFloor - shallowFloor) * deepS;
                hNext = hOld - (hOld - floorH) * tC;
                if (isTrench && hNext > 0.18)
                    hNext += dHeight[kWob] * 0.16 * tC;
            }
            if (aB > 0.02 && hOld > 0.30) {
                const invC = 1 - tC;
                const bermEnv = invC * invC * invC;
                if (bermEnv > 0.002)
                    hNext += Math.min(1.65, (0.24 + hOld * 0.085) * aB * bermEnv);
            }
            hBuf[idx] = hNext > 0.005 ? hNext : 0;
        }
    }
    for (let y = 0; y < cH; y++) {
        const row = y * cW;
        accBuf[row] = hBuf[row];
        for (let x = 1; x < cW - 1; x++) {
            const i = row + x;
            accBuf[i] = hBuf[i - 1] * 0.20 + hBuf[i] * 0.60 + hBuf[i + 1] * 0.20;
        }
        accBuf[row + cW - 1] = hBuf[row + cW - 1];
    }
    let maxPeakH = hfCache.maxPeakH || 0;
    carvedH.set(accBuf.subarray(0, cW), 0);
    if (cH > 1)
        carvedH.set(accBuf.subarray((cH - 1) * cW, cTotal), (cH - 1) * cW);
    const wxBl0 = cWorldX0 + 1.5 * invScale;
    const step062 = invScale * 0.62;
    for (let y = 1; y < cH - 1; y++) {
        const row = y * cW;
        carvedH[row] = accBuf[row];
        carvedH[row + cW - 1] = accBuf[row + cW - 1];
        const wy = cWorldY0 + (y + 0.5) * invScale;
        const vy = (Math.floor(wy * 0.62 + 1e-4) & 511) << 9;
        let fx062 = _hfPhase512(wxBl0 * 0.62);
        for (let x = 1; x < cW - 1; x++, fx062 += step062) {
            const i = row + x;
            let h = Math.fround(accBuf[i - cW] * 0.20 + accBuf[i] * 0.60 + accBuf[i + cW] * 0.20);
            if (h <= 0.02) {
                h = 0;
            }
            else if (h > 0.14) {
                const kMap = vy | ((fx062 | 0) & 511);
                const amp = Math.min(1, (h - 0.14) * 0.55) * (0.10 + Math.min(0.42, h * 0.024));
                const nextH = h + (uPillow[kMap] * 0.44 + uSastrugi[kMap] * 0.44) * amp;
                h = nextH > 0.02 ? nextH : 0.02;
            }
            carvedH[i] = h;
            if (h > maxPeakH)
                maxPeakH = h;
        }
    }
    hfCache.maxPeakH = maxPeakH;
}
function _hfRestoreCleanFinalBox(rawH, rawW, srcOffX, srcOffY, fBuf, dstW, dstOffX, dstOffY, H2, fullW, fullH, carveBoxX0, carveBoxY0, carveBoxX1, carveBoxY1, limX0, limY0, limX1, limY1, worldX0, worldY0, invScale, uPillow, uSastrugi) {
    const ix0 = Math.max(limX0, carveBoxX0);
    const iy0 = Math.max(limY0, carveBoxY0);
    const ix1 = Math.min(limX1, carveBoxX1);
    const iy1 = Math.min(limY1, carveBoxY1);
    if (ix1 < ix0 || iy1 < iy0)
        return 0;
    if (ix0 === 0) {
        for (let y = iy0; y <= iy1; y++) {
            fBuf[(dstOffY + y) * dstW + dstOffX] = rawH[(srcOffY + y) * rawW + srcOffX];
        }
    }
    if (ix1 === fullW - 1) {
        const col = fullW - 1;
        for (let y = iy0; y <= iy1; y++) {
            fBuf[(dstOffY + y) * dstW + dstOffX + col] = rawH[(srcOffY + y) * rawW + srcOffX + col];
        }
    }
    if (iy0 === 0) {
        const sIdx = srcOffY * rawW + srcOffX + ix0;
        const dIdx = dstOffY * dstW + dstOffX + ix0;
        fBuf.set(rawH.subarray(sIdx, sIdx + (ix1 - ix0 + 1)), dIdx);
    }
    if (iy1 === fullH - 1) {
        const row = fullH - 1;
        const sIdx = (srcOffY + row) * rawW + srcOffX + ix0;
        const dIdx = (dstOffY + row) * dstW + dstOffX + ix0;
        fBuf.set(rawH.subarray(sIdx, sIdx + (ix1 - ix0 + 1)), dIdx);
    }
    const cX0 = Math.max(1, limX0, carveBoxX0 - 1);
    const cY0 = Math.max(1, limY0, carveBoxY0 - 1);
    const cX1 = Math.min(fullW - 2, limX1, carveBoxX1 + 1);
    const cY1 = Math.min(fullH - 2, limY1, carveBoxY1 + 1);
    let maxCleanH = 0;
    if (cX1 >= cX0 && cY1 >= cY0) {
        const cYTop = cY0 - 1;
        const cYBot = cY1 + 1;
        for (let y = cYTop; y <= cYBot; y++) {
            const hRow = y * fullW;
            const rRow = (srcOffY + y) * rawW + srcOffX;
            H2[hRow + cX0 - 1] = rawH[rRow + cX0 - 1];
            for (let x = cX0; x <= cX1; x++) {
                const ri = rRow + x;
                H2[hRow + x] = rawH[ri - 1] * 0.20 + rawH[ri] * 0.60 + rawH[ri + 1] * 0.20;
            }
            H2[hRow + cX1 + 1] = rawH[rRow + cX1 + 1];
        }
        const wxClean0 = worldX0 + (cX0 + 0.5) * invScale;
        const step062c = invScale * 0.62;
        for (let y = cY0; y <= cY1; y++) {
            const hRow = y * fullW;
            const dRow = (dstOffY + y) * dstW + dstOffX;
            const wy = worldY0 + (y + 0.5) * invScale;
            const vy = (Math.floor(wy * 0.62 + 1e-4) & 511) << 9;
            let fx062c = _hfPhase512(wxClean0 * 0.62);
            for (let x = cX0; x <= cX1; x++, fx062c += step062c) {
                const hi = hRow + x;
                let h = Math.fround(H2[hi - fullW] * 0.20 + H2[hi] * 0.60 + H2[hi + fullW] * 0.20);
                if (h <= 0.02) {
                    h = 0;
                }
                else if (h > 0.14) {
                    const kMap = vy | ((fx062c | 0) & 511);
                    const amp = Math.min(1, (h - 0.14) * 0.55) * (0.10 + Math.min(0.42, h * 0.024));
                    const nextH = h + (uPillow[kMap] * 0.44 + uSastrugi[kMap] * 0.44) * amp;
                    h = nextH > 0.02 ? nextH : 0.02;
                }
                fBuf[dRow + x] = h;
                if (h > maxCleanH)
                    maxCleanH = h;
            }
        }
    }
    return maxCleanH;
}
function _hfBlurAndDunes(fullW, fullH, worldX0, worldY0, invScale, reqMinGx, reqMinGy, useFinalCache, hfCache, H, H2, uPillow, uSastrugi, boxState) {
    const carveBoxX0 = boxState.carveBoxX0;
    const carveBoxY0 = boxState.carveBoxY0;
    const carveBoxX1 = boxState.carveBoxX1;
    const carveBoxY1 = boxState.carveBoxY1;
    const needBlurAndSastrugi = !useFinalCache || (carveBoxX1 >= carveBoxX0 && carveBoxY1 >= carveBoxY0);
    if (!needBlurAndSastrugi)
        return;
    const blurX0 = Math.max(1, (useFinalCache ? carveBoxX0 - 1 : boxState.snowBoxX0 - 2));
    const blurY0 = Math.max(1, (useFinalCache ? carveBoxY0 - 1 : boxState.snowBoxY0 - 2));
    const blurX1 = Math.min(fullW - 2, (useFinalCache ? carveBoxX1 + 1 : boxState.snowBoxX1 + 2));
    const blurY1 = Math.min(fullH - 2, (useFinalCache ? carveBoxY1 + 1 : boxState.snowBoxY1 + 2));
    if (blurX1 < blurX0 || blurY1 < blurY0)
        return;
    const blurYTop = blurY0 - 1;
    const blurYBot = blurY1 + 1;
    for (let y = blurYTop; y <= blurYBot; y++) {
        const row = y * fullW;
        H2[row + blurX0 - 1] = H[row + blurX0 - 1];
        for (let x = blurX0; x <= blurX1; x++) {
            const i = row + x;
            H2[i] = H[i - 1] * 0.20 + H[i] * 0.60 + H[i + 1] * 0.20;
        }
        H2[row + blurX1 + 1] = H[row + blurX1 + 1];
    }
    for (let y = blurY0; y <= blurY1; y++) {
        const row = y * fullW;
        for (let x = blurX0; x <= blurX1; x++) {
            const i = row + x;
            const hb = H2[i - fullW] * 0.20 + H2[i] * 0.60 + H2[i + fullW] * 0.20;
            H[i] = hb > 0.02 ? hb : 0;
        }
    }
    let maxPeakH = boxState.maxPeakH;
    const wxBlur0 = worldX0 + (blurX0 + 0.5) * invScale;
    const step062 = invScale * 0.62;
    for (let y = blurY0; y <= blurY1; y++) {
        const row = y * fullW;
        const wy = worldY0 + (y + 0.5) * invScale;
        const vy = (Math.floor(wy * 0.62 + 1e-4) & 511) << 9;
        let fx062 = _hfPhase512(wxBlur0 * 0.62);
        for (let x = blurX0; x <= blurX1; x++, fx062 += step062) {
            const i = row + x;
            const h = H[i];
            if (h <= 0.14)
                continue;
            const kMap = vy | ((fx062 | 0) & 511);
            const amp = Math.min(1, (h - 0.14) * 0.55) * (0.10 + Math.min(0.42, h * 0.024));
            const nextH = h + (uPillow[kMap] * 0.44 + uSastrugi[kMap] * 0.44) * amp;
            const finalVal = nextH > 0.02 ? nextH : 0.02;
            H[i] = finalVal;
            if (finalVal > maxPeakH)
                maxPeakH = finalVal;
        }
    }
    boxState.maxPeakH = maxPeakH;
    if (useFinalCache && hfCache?.finalH) {
        const rX0 = Math.max(0, carveBoxX0 - 2);
        const rY0 = Math.max(0, carveBoxY0 - 2);
        const rX1 = Math.min(fullW - 1, carveBoxX1 + 2);
        const rY1 = Math.min(fullH - 1, carveBoxY1 + 2);
        const fH = hfCache.finalH;
        const cW = hfCache.w;
        const srcOffX = reqMinGx - hfCache.minGx;
        const srcOffY = reqMinGy - hfCache.minGy;
        const rSpan = rX1 - rX0 + 1;
        if (rY0 < blurY0) {
            const sIdx = (srcOffY + rY0) * cW + (srcOffX + rX0);
            H.set(fH.subarray(sIdx, sIdx + rSpan), rY0 * fullW + rX0);
        }
        if (rY1 > blurY1) {
            const sIdx = (srcOffY + rY1) * cW + (srcOffX + rX0);
            H.set(fH.subarray(sIdx, sIdx + rSpan), rY1 * fullW + rX0);
        }
        for (let y = blurY0; y <= blurY1; y++) {
            const sRow = (srcOffY + y) * cW + srcOffX;
            const dRow = y * fullW;
            if (rX0 < blurX0)
                H[dRow + rX0] = fH[sRow + rX0];
            if (rX1 > blurX1)
                H[dRow + rX1] = fH[sRow + rX1];
        }
    }
}
function _hfPatchBaseToCache(cache, H, snowId, fullW, reqMinGx, reqMinGy, pX0, pY0, pX1, pY1, tintR, tintG, tintB, tintA, outW, outH, outMinGx, outMinGy, hasBaseTinted, maxLv, maxPeakH, snowBoxX0, snowBoxY0, snowBoxX1, snowBoxY1) {
    const cW = cache.w;
    const cH = cache.H;
    cache.meltedH = null;
    cache.bloodTiles = null;
    cache.blkMinSnowId = null;
    let cId = cache.snowId;
    const offX = reqMinGx - cache.minGx;
    const offY = reqMinGy - cache.minGy;
    const span = pX1 - pX0 + 1;
    if (span > 0 && pY1 >= pY0) {
        if (cId instanceof Uint16Array) {
            let need32 = false;
            for (let y = pY0; y <= pY1 && !need32; y++) {
                const sIdx = y * fullW + pX0;
                for (let k = 0; k < span; k++) {
                    if (snowId[sIdx + k] > 65535) {
                        need32 = true;
                        break;
                    }
                }
            }
            if (need32) {
                const up = new Uint32Array(cId.length);
                up.set(cId);
                cache.snowId = up;
                cId = up;
            }
        }
        for (let y = pY0; y <= pY1; y++) {
            const sIdx = y * fullW + pX0;
            const dIdx = (offY + y) * cW + (offX + pX0);
            cH.set(H.subarray(sIdx, sIdx + span), dIdx);
            if (cId)
                cId.set(snowId.subarray(sIdx, sIdx + span), dIdx);
        }
    }
    if (hasBaseTinted || cache.baseTint) {
        const bW = cache.baseOutW;
        const bH = cache.baseOutH;
        if (cache.baseTint && (cache.baseTintW !== bW || cache.baseTintH !== bH || cache.baseTintMinGx !== cache.baseMinGx || cache.baseTintMinGy !== cache.baseMinGy)) {
            // Promote tight `baseTint` bbox to full chunk grid once on patch
            const fullBt = new Float32Array(bW * bH * 4);
            const oldBt = cache.baseTint;
            const ow = cache.baseTintW || 0;
            const oh = cache.baseTintH || 0;
            const dx0 = (cache.baseTintMinGx ?? cache.baseMinGx) - cache.baseMinGx;
            const dy0 = (cache.baseTintMinGy ?? cache.baseMinGy) - cache.baseMinGy;
            for (let y = 0; y < oh; y++) {
                const dy = y + dy0;
                if (dy < 0 || dy >= bH)
                    continue;
                const srcRow = (y * ow) << 2;
                const dstRow = (dy * bW + dx0) << 2;
                fullBt.set(oldBt.subarray(srcRow, srcRow + (ow << 2)), dstRow);
            }
            cache.baseTint = fullBt;
            cache.baseTintMinGx = cache.baseMinGx;
            cache.baseTintMinGy = cache.baseMinGy;
            cache.baseTintW = bW;
            cache.baseTintH = bH;
        }
        else if (!cache.baseTint && bW > 0 && bH > 0) {
            cache.baseTint = new Float32Array(bW * bH * 4);
            cache.baseTintMinGx = cache.baseMinGx;
            cache.baseTintMinGy = cache.baseMinGy;
            cache.baseTintW = bW;
            cache.baseTintH = bH;
        }
        const bt = cache.baseTint;
        if (bt) {
            const dOffX = outMinGx - cache.baseMinGx;
            const dOffY = outMinGy - cache.baseMinGy;
            const xStart = Math.max(0, -dOffX);
            const yStart = Math.max(0, -dOffY);
            const xEnd = Math.min(outW, bW - dOffX);
            const yEnd = Math.min(outH, bH - dOffY);
            if (hasBaseTinted && tintA && tintR && tintG && tintB) {
                for (let y = yStart; y < yEnd; y++) {
                    const sRow = y * outW;
                    const dRow = (y + dOffY) * bW + dOffX;
                    for (let x = xStart; x < xEnd; x++) {
                        const k = sRow + x;
                        const ta = tintA[k];
                        const bi = (dRow + x) << 2;
                        if (ta <= 0.001) {
                            bt[bi + 3] = 0;
                        }
                        else {
                            bt[bi] = tintR[k];
                            bt[bi + 1] = tintG[k];
                            bt[bi + 2] = tintB[k];
                            bt[bi + 3] = ta;
                        }
                    }
                }
            }
            else {
                for (let y = yStart; y < yEnd; y++) {
                    const dRow = (y + dOffY) * bW + dOffX;
                    for (let x = xStart; x < xEnd; x++) {
                        bt[((dRow + x) << 2) + 3] = 0;
                    }
                }
            }
        }
    }
    if (maxLv > cache.maxLv)
        cache.maxLv = maxLv;
    if (maxPeakH > cache.maxPeakH)
        cache.maxPeakH = maxPeakH;
    if (snowBoxX1 >= snowBoxX0 && snowBoxY1 >= snowBoxY0) {
        const gx0 = reqMinGx + snowBoxX0;
        const gy0 = reqMinGy + snowBoxY0;
        const gx1 = reqMinGx + snowBoxX1;
        const gy1 = reqMinGy + snowBoxY1;
        if (gx0 < cache.sBoxGx0)
            cache.sBoxGx0 = gx0;
        if (gy0 < cache.sBoxGy0)
            cache.sBoxGy0 = gy0;
        if (gx1 > cache.sBoxGx1)
            cache.sBoxGx1 = gx1;
        if (gy1 > cache.sBoxGy1)
            cache.sBoxGy1 = gy1;
    }
}
function _hfPatchFinalToCache(cache, H, H2, fullW, fullH, reqMinGx, reqMinGy, pX0, pY0, pX1, pY1, carveBoxX0, carveBoxY0, carveBoxX1, carveBoxY1, worldX0, worldY0, invScale, uPillow, uSastrugi, maxPeakH) {
    const fH = cache.finalH;
    if (!fH)
        return;
    const cW = cache.w;
    const offX = reqMinGx - cache.minGx;
    const offY = reqMinGy - cache.minGy;
    const span = pX1 - pX0 + 1;
    if (span > 0 && pY1 >= pY0) {
        for (let y = pY0; y <= pY1; y++) {
            const sIdx = y * fullW + pX0;
            const dIdx = (offY + y) * cW + (offX + pX0);
            fH.set(H.subarray(sIdx, sIdx + span), dIdx);
        }
        if (carveBoxX1 >= carveBoxX0 && carveBoxY1 >= carveBoxY0) {
            const cleanPeak = _hfRestoreCleanFinalBox(cache.H, cW, offX, offY, fH, cW, offX, offY, H2, fullW, fullH, carveBoxX0, carveBoxY0, carveBoxX1, carveBoxY1, pX0, pY0, pX1, pY1, worldX0, worldY0, invScale, uPillow, uSastrugi);
            if (cleanPeak > cache.maxPeakH)
                cache.maxPeakH = cleanPeak;
        }
    }
    if (maxPeakH > cache.maxPeakH)
        cache.maxPeakH = maxPeakH;
}
function _hfSampleSnowAt(wx, wy, worldX0, worldY0, hfScale, hStride, hBaseOff, H, snowId, idStride, idBaseOff, hiResComposer) {
    if (!hiResComposer) {
        const fx = ((wx - worldX0) * hfScale) | 0;
        const fy = ((wy - worldY0) * hfScale) | 0;
        const hIdx = hBaseOff + fy * hStride + fx;
        const idIdx = idBaseOff + fy * idStride + fx;
        _HF_SAMPLE_OUT.hVal = H[hIdx];
        _HF_SAMPLE_OUT.sId = snowId[idIdx];
        _HF_SAMPLE_OUT.hIdx = hIdx;
        return;
    }
    const fxF = (wx - worldX0) * hfScale;
    const fyF = (wy - worldY0) * hfScale;
    const fxi = fxF | 0, fyi = fyF | 0;
    const nIdx = hBaseOff + fyi * hStride + fxi;
    const nh = H[nIdx];
    if (nh > 0.03) {
        _HF_SAMPLE_OUT.hVal = nh;
        _HF_SAMPLE_OUT.sId = snowId[idBaseOff + fyi * idStride + fxi];
        _HF_SAMPLE_OUT.hIdx = nIdx;
        return;
    }
    const rx = fxF - 0.5, ry = fyF - 0.5;
    const x0 = rx < 0 ? 0 : (rx | 0), y0 = ry < 0 ? 0 : (ry | 0);
    const fIdx = hBaseOff + y0 * hStride + x0;
    const h00 = H[fIdx], h10 = H[fIdx + 1], h01 = H[fIdx + hStride], h11 = H[fIdx + hStride + 1];
    if (h00 <= 0.03 && h10 <= 0.03 && h01 <= 0.03 && h11 <= 0.03) {
        _HF_SAMPLE_OUT.hVal = 0;
        _HF_SAMPLE_OUT.sId = 0;
        _HF_SAMPLE_OUT.hIdx = nIdx;
        return;
    }
    const tx = rx - x0, ty = ry - y0;
    const bh = (h00 + (h10 - h00) * tx) * (1 - ty) + (h01 + (h11 - h01) * tx) * ty;
    if (bh <= 0.03) {
        _HF_SAMPLE_OUT.hVal = 0;
        _HF_SAMPLE_OUT.sId = 0;
        _HF_SAMPLE_OUT.hIdx = nIdx;
        return;
    }
    const idIdx = idBaseOff + y0 * idStride + x0;
    let maxSid = 0;
    if (h00 > 0.03 && snowId[idIdx] > maxSid)
        maxSid = snowId[idIdx];
    if (h10 > 0.03 && snowId[idIdx + 1] > maxSid)
        maxSid = snowId[idIdx + 1];
    if (h01 > 0.03 && snowId[idIdx + idStride] > maxSid)
        maxSid = snowId[idIdx + idStride];
    if (h11 > 0.03 && snowId[idIdx + idStride + 1] > maxSid)
        maxSid = snowId[idIdx + idStride + 1];
    _HF_SAMPLE_OUT.hVal = bh;
    _HF_SAMPLE_OUT.sId = maxSid;
    _HF_SAMPLE_OUT.hIdx = nIdx;
}
function _hfApplyBloodMelt(bloodList, worldX0, worldY0, hfScale, invScale, fullW, fullH, snowBoxX0, snowBoxY0, snowBoxX1, snowBoxY1, now, ageCtx, fading, H, hStride, hBaseOff, snowId, idStride, idBaseOff, uGrain, uCrust, meltBlkMask = null, blkW = 0, blkH = 0) {
    if (snowBoxX1 < snowBoxX0 || snowBoxY1 < snowBoxY0)
        return;
    for (let i = 0; i < bloodList.length; i++) {
        const st = bloodList[i];
        if (!st)
            continue;
        const canMelt = st.t === STAIN.POOL || st.t === STAIN.SPLAT || st.t === STAIN.SPLASH;
        if (!canMelt)
            continue;
        const stId = st.i | 0;
        const rng = _scratchRng.reset(st.seed);
        const kind = KIND_BY_TYPE[st.t] ?? 'splat';
        const kindN = Math.max(1, BloodAtlas.kindCount(kind));
        const variant = rng.int(kindN);
        const col = parseColor(st.c);
        const colA = col ? (col.a ?? 1) : 1;
        const dry = _hfDryK(ageCtx, st);
        const size = st.s * rng.range(0.94, 1.06);
        let alphaMul = 1, grow = 1;
        const fade = fading.get(st.i);
        if (fade) {
            const p = Math.min(1, Math.max(0, (now - fade.start) / Math.max(1, fade.ms)));
            alphaMul = p;
            if (fade.grow)
                grow = 1 - Math.pow(1 - p, 3);
        }
        const stainA = st.a * colA;
        const baseAlpha = Math.min(1, stainA * rng.range(0.92, 1) * alphaMul * (1 - 0.22 * dry));
        const rot = st.r + rng.range(-0.05, 0.05);
        const effSize = size * grow;
        if (!(effSize > 3) || baseAlpha <= 0.01)
            continue;
        const haloScale = 1.10;
        const halfExtent = effSize * haloScale * 0.54;
        const hx0 = Math.max(0, snowBoxX0 - 2, Math.floor((st.x - halfExtent - worldX0) * hfScale));
        const hy0 = Math.max(0, snowBoxY0 - 2, Math.floor((st.y - halfExtent - worldY0) * hfScale));
        const hx1 = Math.min(fullW - 1, snowBoxX1 + 2, Math.ceil((st.x + halfExtent - worldX0) * hfScale));
        const hy1 = Math.min(fullH - 1, snowBoxY1 + 2, Math.ceil((st.y + halfExtent - worldY0) * hfScale));
        if (hx1 < hx0 || hy1 < hy0)
            continue;
        const mbx0 = meltBlkMask ? (hx0 >> 3) : 0;
        const mbx1 = meltBlkMask ? Math.min(blkW - 1, hx1 >> 3) : 0;
        if (meltBlkMask) {
            const mby0 = hy0 >> 3;
            const mby1 = Math.min(blkH - 1, hy1 >> 3);
            let touchesMelt = false;
            for (let by = mby0; by <= mby1 && !touchesMelt; by++) {
                const bRow = by * blkW;
                for (let bx = mbx0; bx <= mbx1; bx++) {
                    if (meltBlkMask[bRow + bx] !== 0) {
                        touchesMelt = true;
                        break;
                    }
                }
            }
            if (!touchesMelt)
                continue;
        }
        const sil = BloodAtlas.bloodSilhouetteData(kind, variant);
        const silData = sil.data;
        const silS = sil.size;
        const halfSil = silS * 0.5;
        const cosR = Math.cos(-rot);
        const sinR = Math.sin(-rot);
        const invCore = silS / effSize;
        const inv255 = baseAlpha / 255;
        const meltMaxHf = (st.t === STAIN.POOL ? 0.52 : 0.28) * baseAlpha * (1 - dry * 0.55);
        const duxHf = invScale * cosR * invCore;
        const dvxHf = invScale * sinR * invCore;
        const xStartHf = worldX0 + (hx0 + 0.5) * invScale - st.x;
        const wxHf0 = worldX0 + (hx0 + 0.5) * invScale;
        const stepWickHf = invScale * 1.15;
        const silMax = silS - 1;
        let prevMby = -1;
        let rowNeedsMelt = true;
        for (let hy = hy0; hy <= hy1; hy++) {
            let mRowOff = 0;
            if (meltBlkMask) {
                const mby = hy >> 3;
                mRowOff = mby * blkW;
                if (mby !== prevMby) {
                    prevMby = mby;
                    rowNeedsMelt = false;
                    for (let bx = mbx0; bx <= mbx1; bx++) {
                        if (meltBlkMask[mRowOff + bx] !== 0) {
                            rowNeedsMelt = true;
                            break;
                        }
                    }
                }
                if (!rowNeedsMelt)
                    continue;
            }
            const wy = worldY0 + (hy + 0.5) * invScale;
            const dy = wy - st.y;
            const hRow = hBaseOff + hy * hStride;
            const idRow = idBaseOff + hy * idStride;
            const vyWick = (Math.floor(wy * 1.15 + 1e-4) & 511) << 9;
            let fxWick = _hfPhase512(wxHf0 * 1.15);
            const rx0 = xStartHf * cosR - dy * sinR;
            const ry0 = xStartHf * sinR + dy * cosR;
            let uc = rx0 * invCore + halfSil;
            let vc = ry0 * invCore + halfSil;
            for (let hx = hx0; hx <= hx1; hx++, uc += duxHf, vc += dvxHf, fxWick += stepWickHf) {
                if (meltBlkMask) {
                    const mbx = hx >> 3;
                    if (meltBlkMask[mRowOff + mbx] === 0) {
                        const skip = Math.min(hx1 - hx, (((mbx + 1) << 3) - 1) - hx);
                        if (skip >= 1) {
                            hx += skip;
                            uc += duxHf * skip;
                            vc += dvxHf * skip;
                            fxWick += stepWickHf * skip;
                        }
                        continue;
                    }
                }
                if (uc < 0 || uc >= silMax || vc < 0 || vc >= silMax)
                    continue;
                // Test 16 KB L1-resident silhouette BEFORE 3 MB H/snowId arrays (skips ~55% empty bbox pixels!)
                const uci = uc | 0, vci = vc | 0;
                const sRc = vci * silS + uci;
                const c00 = silData[sRc], c10 = silData[sRc + 1], c01 = silData[sRc + silS], c11 = silData[sRc + silS + 1];
                if ((c00 | c10 | c01 | c11) < 4)
                    continue;
                const hIdx = hRow + hx;
                const hCur = H[hIdx];
                if (hCur <= 0.24 || snowId[idRow + hx] > stId)
                    continue;
                const fuc = uc - uci, fvc = vc - vci;
                const b = (c00 + (c10 - c00) * fuc) * (1 - fvc) + (c01 + (c11 - c01) * fuc) * fvc;
                if (b < 3.5)
                    continue;
                const kWick = vyWick | ((fxWick | 0) & 511);
                const coreSharp = Math.max(0.75, Math.min(1.22, 1.08 + uGrain[kWick] * 0.22 + uCrust[kWick] * 0.14));
                const aCore = Math.min(1, b * inv255 * 1.24 * coreSharp);
                if (aCore > 0.18) {
                    const melt = Math.min(hCur * 0.20, meltMaxHf * (aCore - 0.18) * 1.22);
                    if (melt > 0.005)
                        H[hIdx] = hCur - melt;
                }
            }
        }
    }
}
function _hfStampBloodDrop(cxW, cyW, dropSize, angle, dropVariant, colR, colG, colB, alpha, dryVal, stId, bScale, bInvScale, bWorldX0, bWorldY0, bGridW, bGridH, bStepHf, hiResComposer, worldX0, worldY0, hfScale, hStride, hBaseOff, outOff, H, snowId, idStride, idBaseOff, blockMask, blkW, blkH, dirtyMaskBit, uCrust, uPowder, uVeil, bloodR, bloodG, bloodB, bloodCore, bloodHalo, bloodDry) {
    const dSil = BloodAtlas.bloodSilhouetteData('droplet', dropVariant);
    const dSilData = dSil.data;
    const dSilS = dSil.size;
    const dHalfSil = dSilS * 0.5;
    const dCos = Math.cos(-angle);
    const dSin = Math.sin(-angle);
    const dInvCore = dSilS / dropSize;
    const dHaloScale = 1.07;
    const dInvHalo = dSilS / (dropSize * dHaloScale);
    const haloR = dropSize * dHaloScale * 0.56;
    const px0 = Math.max(0, Math.floor((cxW - haloR - bWorldX0) * bScale));
    const py0 = Math.max(0, Math.floor((cyW - haloR - bWorldY0) * bScale));
    const px1 = Math.min(bGridW - 1, Math.ceil((cxW + haloR - bWorldX0) * bScale));
    const py1 = Math.min(bGridH - 1, Math.ceil((cyW + haloR - bWorldY0) * bScale));
    if (px1 < px0 || py1 < py0)
        return false;
    if (blockMask) {
        const fbx0 = Math.max(0, Math.floor((bWorldX0 + (px0 + 0.5) * bInvScale - worldX0) * hfScale) >> 3);
        const fby0 = Math.max(0, Math.floor((bWorldY0 + (py0 + 0.5) * bInvScale - worldY0) * hfScale) >> 3);
        const fbx1 = Math.min(blkW - 1, Math.floor((bWorldX0 + (px1 + 0.5) * bInvScale - worldX0) * hfScale) >> 3);
        const fby1 = Math.min(blkH - 1, Math.floor((bWorldY0 + (py1 + 0.5) * bInvScale - worldY0) * hfScale) >> 3);
        let anyDirty = false;
        for (let by = fby0; by <= fby1 && !anyDirty; by++) {
            const rOff = by * blkW;
            for (let bx = fbx0; bx <= fbx1; bx++) {
                if ((blockMask[rOff + bx] & dirtyMaskBit) !== 0) {
                    anyDirty = true;
                    break;
                }
            }
        }
        if (!anyDirty)
            return false;
    }
    let wrote = false;
    const inv255D = alpha / 255;
    const duxC = bInvScale * dCos * dInvCore;
    const dvxC = bInvScale * dSin * dInvCore;
    const duxH = bInvScale * dCos * dInvHalo;
    const dvxH = bInvScale * dSin * dInvHalo;
    const xStartW = bWorldX0 + (px0 + 0.5) * bInvScale - cxW;
    const wxDrop0 = bWorldX0 + (px0 + 0.5) * bInvScale;
    const stepWickD = bInvScale * 1.15;
    for (let y = py0; y <= py1; y++) {
        const wy = bWorldY0 + (y + 0.5) * bInvScale;
        const fyF = (wy - worldY0) * hfScale + 1e-5;
        const fyi = hiResComposer ? (fyF | 0) : (y + outOff);
        const blkRow = blockMask ? (fyi >> 3) * blkW : 0;
        const dy = wy - cyW;
        const bRow = y * bGridW;
        const vyWick = (Math.floor(wy * 1.15 + 1e-4) & 511) << 9;
        let fxWick = _hfPhase512(wxDrop0 * 1.15);
        const rx0 = xStartW * dCos - dy * dSin;
        const ry0 = xStartW * dSin + dy * dCos;
        let uc = rx0 * dInvCore + dHalfSil;
        let vc = ry0 * dInvCore + dHalfSil;
        let uh = rx0 * dInvHalo + dHalfSil;
        let vh = ry0 * dInvHalo + dHalfSil;
        let fxF = (wxDrop0 - worldX0) * hfScale + 1e-5;
        const hRow = hBaseOff + fyi * hStride;
        const idRow = idBaseOff + fyi * idStride;
        for (let x = px0; x <= px1; x++, uc += duxC, vc += dvxC, uh += duxH, vh += dvxH, fxWick += stepWickD, fxF += bStepHf) {
            const fxi = hiResComposer ? (fxF | 0) : (x + outOff);
            if (blockMask && (blockMask[blkRow + (fxi >> 3)] & dirtyMaskBit) === 0)
                continue;
            let hVal;
            let sId;
            if (!hiResComposer) {
                hVal = H[hRow + fxi];
                sId = snowId[idRow + fxi];
            }
            else {
                hVal = H[hRow + fxi];
                sId = snowId[idRow + fxi];
                if (hVal <= 0.03) {
                    _hfSampleSnowAt(bWorldX0 + (x + 0.5) * bInvScale, wy, worldX0, worldY0, hfScale, hStride, hBaseOff, H, snowId, idStride, idBaseOff, true);
                    hVal = _HF_SAMPLE_OUT.hVal;
                    sId = _HF_SAMPLE_OUT.sId;
                }
            }
            if (hVal <= 0.03 || sId > stId)
                continue;
            let aCore = 0;
            if (uc >= 0 && uc < dSilS - 1 && vc >= 0 && vc < dSilS - 1) {
                const uci = uc | 0, vci = vc | 0;
                const sRc = vci * dSilS + uci;
                const c00 = dSilData[sRc], c10 = dSilData[sRc + 1], c01 = dSilData[sRc + dSilS], c11 = dSilData[sRc + dSilS + 1];
                if ((c00 | c10 | c01 | c11) >= 4) {
                    const fuc = uc - uci, fvc = vc - vci;
                    const b = (c00 + (c10 - c00) * fuc) * (1 - fvc) + (c01 + (c11 - c01) * fuc) * fvc;
                    if (b >= 3.5)
                        aCore = Math.min(1, b * inv255D * 1.24);
                }
            }
            let aHalo = 0;
            if (uh >= 0 && uh < dSilS - 1 && vh >= 0 && vh < dSilS - 1) {
                const uhi = uh | 0, vhi = vh | 0;
                const sRh = vhi * dSilS + uhi;
                const h00 = dSilData[sRh], h10 = dSilData[sRh + 1], h01 = dSilData[sRh + dSilS], h11 = dSilData[sRh + dSilS + 1];
                if ((h00 | h10 | h01 | h11) >= 4) {
                    const fuh = uh - uhi, fvh = vh - vhi;
                    const bh = (h00 + (h10 - h00) * fuh) * (1 - fvh) + (h01 + (h11 - h01) * fuh) * fvh;
                    if (bh >= 3.5) {
                        const kWick = vyWick | ((fxWick | 0) & 511);
                        const crystalMod = Math.max(0, 0.55 + uCrust[kWick] * 0.45 + uPowder[kWick] * 0.30 + (uVeil[kWick] - 0.5) * 0.40);
                        aHalo = Math.min(1, bh * inv255D * 0.78 * crystalMod);
                    }
                }
            }
            if (aCore <= 0.005 && aHalo <= 0.005)
                continue;
            wrote = true;
            if (blockMask)
                blockMask[blkRow + (fxi >> 3)] |= 16;
            const bi = bRow + x;
            const oldC = bloodCore[bi];
            const oldH = bloodHalo[bi];
            const oldMax = oldC > oldH ? oldC : oldH;
            if (oldMax <= 0) {
                bloodR[bi] = colR;
                bloodG[bi] = colG;
                bloodB[bi] = colB;
                bloodDry[bi] = dryVal;
            }
            else {
                const newSample = aCore > aHalo ? aCore : aHalo;
                const wCol = newSample / Math.max(0.001, oldMax + newSample);
                const omw = 1 - wCol;
                bloodR[bi] = bloodR[bi] * omw + colR * wCol;
                bloodG[bi] = bloodG[bi] * omw + colG * wCol;
                bloodB[bi] = bloodB[bi] * omw + colB * wCol;
                bloodDry[bi] = bloodDry[bi] * omw + dryVal * wCol;
            }
            if (aCore > 0.005)
                bloodCore[bi] = oldC + aCore * (1 - oldC);
            if (aHalo > 0.005)
                bloodHalo[bi] = oldH + aHalo * (1 - oldH);
        }
    }
    return wrote;
}
function _hfStampBlood(bloodList, hiResComposer, bodyScale, bodyDrawX, bodyDrawY, gx0, gy0, bGridW, bGridH, worldX0, worldY0, hfScale, invScale, hStride, hBaseOff, outOff, now, ageCtx, fading, H, snowId, idStride, idBaseOff, blockMask, blkW, blkH, dirtyMaskBit, uGrain, uCrust, uPowder, uVeil, bloodR, bloodG, bloodB, bloodCore, bloodHalo, bloodDry) {
    let hasBloodPixels = false;
    const bScale = hiResComposer ? bodyScale : hfScale;
    const bInvScale = hiResComposer ? (1 / bodyScale) : invScale;
    const bWorldX0 = hiResComposer ? bodyDrawX : (gx0 - 1) * invScale;
    const bWorldY0 = hiResComposer ? bodyDrawY : (gy0 - 1) * invScale;
    const bStepHf = hiResComposer ? (bInvScale * hfScale) : 1;
    const dropCount = BloodAtlas.kindCount('droplet');
    for (let i = 0; i < bloodList.length; i++) {
        const st = bloodList[i];
        if (!st)
            continue;
        if (blockMask) {
            const spanR = (Number(st.s) || 80) * 0.80 + 8;
            const sbx0 = Math.max(0, Math.floor((st.x - spanR - worldX0) * hfScale) >> 3);
            const sby0 = Math.max(0, Math.floor((st.y - spanR - worldY0) * hfScale) >> 3);
            const sbx1 = Math.min(blkW - 1, Math.floor((st.x + spanR - worldX0) * hfScale) >> 3);
            const sby1 = Math.min(blkH - 1, Math.floor((st.y + spanR - worldY0) * hfScale) >> 3);
            let stDirty = false;
            for (let by = sby0; by <= sby1 && !stDirty; by++) {
                const rOff = by * blkW;
                for (let bx = sbx0; bx <= sbx1; bx++) {
                    if ((blockMask[rOff + bx] & dirtyMaskBit) !== 0) {
                        stDirty = true;
                        break;
                    }
                }
            }
            if (!stDirty)
                continue;
        }
        const stId = st.i | 0;
        const rng = _scratchRng.reset(st.seed);
        const kind = st.t === STAIN.FOOTPRINT
            ? (FP_KIND_BY_SUBTYPE[st.fp] ?? 'footprint')
            : (KIND_BY_TYPE[st.t] ?? 'splat');
        const kindN = Math.max(1, BloodAtlas.kindCount(kind));
        const variant = rng.int(kindN);
        const col = parseColor(st.c);
        const colA = col ? (col.a ?? 1) : 1;
        const dry = _hfDryK(ageCtx, st);
        const dryQ = Math.round(dry * 8) / 8;
        const drawCol = (dryQ > 0 ? parseColor(shadeHex(st.c, -0.45 * dryQ)) : col) ?? col ?? { r: 165, g: 20, b: 20, a: 0.85 };
        const size = st.s * rng.range(0.94, 1.06);
        let alphaMul = 1, grow = 1;
        const fade = fading.get(st.i);
        if (fade) {
            const p = Math.min(1, Math.max(0, (now - fade.start) / Math.max(1, fade.ms)));
            alphaMul = p;
            if (fade.grow)
                grow = 1 - Math.pow(1 - p, 3);
        }
        const stainA = st.a * colA;
        const dryFade = st.t === STAIN.FOOTPRINT ? 0.48 : 0.22;
        const baseAlpha = Math.min(1, stainA * rng.range(0.92, 1) * alphaMul * (1 - dryFade * dry));
        const rot = st.r + rng.range(-0.05, 0.05);
        const effSize = size * grow;
        if (!(effSize > 3) || baseAlpha <= 0.01)
            continue;
        const haloScale = st.t === STAIN.FOOTPRINT ? 1.05 : (st.t === STAIN.DROPLETS ? 1.07 : 1.10);
        const halfExtent = effSize * haloScale * 0.54;
        const px0 = Math.max(0, Math.floor((st.x - halfExtent - bWorldX0) * bScale));
        const py0 = Math.max(0, Math.floor((st.y - halfExtent - bWorldY0) * bScale));
        const px1 = Math.min(bGridW - 1, Math.ceil((st.x + halfExtent - bWorldX0) * bScale));
        const py1 = Math.min(bGridH - 1, Math.ceil((st.y + halfExtent - bWorldY0) * bScale));
        const colR = drawCol.r, colG = drawCol.g, colB = drawCol.b;
        const inv255 = baseAlpha / 255;
        let bodyDirty = px1 >= px0 && py1 >= py0;
        const wxBlood0 = bWorldX0 + (px0 + 0.5) * bInvScale;
        const bxBlk0 = (bodyDirty && blockMask) ? Math.max(0, ((hiResComposer ? ((wxBlood0 - worldX0) * hfScale + 1e-5) : (px0 + outOff)) | 0) >> 3) : 0;
        const bxBlk1 = (bodyDirty && blockMask) ? Math.min(blkW - 1, ((hiResComposer ? ((bWorldX0 + (px1 + 0.5) * bInvScale - worldX0) * hfScale + 1e-5) : (px1 + outOff)) | 0) >> 3) : 0;
        if (bodyDirty && blockMask) {
            const byBlk0 = Math.max(0, ((hiResComposer ? ((bWorldY0 + (py0 + 0.5) * bInvScale - worldY0) * hfScale + 1e-5) : (py0 + outOff)) | 0) >> 3);
            const byBlk1 = Math.min(blkH - 1, ((hiResComposer ? ((bWorldY0 + (py1 + 0.5) * bInvScale - worldY0) * hfScale + 1e-5) : (py1 + outOff)) | 0) >> 3);
            bodyDirty = false;
            for (let by = byBlk0; by <= byBlk1 && !bodyDirty; by++) {
                const bRowOff = by * blkW;
                for (let bx = bxBlk0; bx <= bxBlk1; bx++) {
                    if ((blockMask[bRowOff + bx] & dirtyMaskBit) !== 0) {
                        bodyDirty = true;
                        break;
                    }
                }
            }
        }
        if (bodyDirty) {
            const sil = BloodAtlas.bloodSilhouetteData(kind, variant);
            const silData = sil.data;
            const silS = sil.size;
            const halfSil = silS * 0.5;
            const cosR = Math.cos(-rot);
            const sinR = Math.sin(-rot);
            const invCore = silS / effSize;
            const invHalo = silS / (effSize * haloScale);
            const duxC = bInvScale * cosR * invCore;
            const dvxC = bInvScale * sinR * invCore;
            const duxH = bInvScale * cosR * invHalo;
            const dvxH = bInvScale * sinR * invHalo;
            const stepWick = bInvScale * 1.15;
            const silMax = silS - 1;
            let prevByBlk = -1;
            let rowDirty = true;
            for (let y = py0; y <= py1; y++) {
                const wy = bWorldY0 + (y + 0.5) * bInvScale;
                const fyF = (wy - worldY0) * hfScale + 1e-5;
                const fyi = hiResComposer ? (fyF | 0) : (y + outOff);
                const byBlk = fyi >> 3;
                const blkRow = blockMask ? byBlk * blkW : 0;
                if (blockMask) {
                    if (byBlk !== prevByBlk) {
                        prevByBlk = byBlk;
                        rowDirty = false;
                        for (let b = bxBlk0; b <= bxBlk1; b++) {
                            if ((blockMask[blkRow + b] & dirtyMaskBit) !== 0) {
                                rowDirty = true;
                                break;
                            }
                        }
                    }
                    if (!rowDirty)
                        continue;
                }
                const dy = wy - st.y;
                const bRow = y * bGridW;
                const vyWick = (Math.floor(wy * 1.15 + 1e-4) & 511) << 9;
                const hRow = hBaseOff + fyi * hStride;
                const idRow = idBaseOff + fyi * idStride;
                let bCur = bxBlk0;
                let ranSingle = false;
                while (true) {
                    let segX0;
                    let segX1;
                    if (!blockMask) {
                        if (ranSingle)
                            break;
                        ranSingle = true;
                        segX0 = px0;
                        segX1 = px1;
                    }
                    else {
                        while (bCur <= bxBlk1 && (blockMask[blkRow + bCur] & dirtyMaskBit) === 0)
                            bCur++;
                        if (bCur > bxBlk1)
                            break;
                        const bStart = bCur;
                        while (bCur <= bxBlk1 && (blockMask[blkRow + bCur] & dirtyMaskBit) !== 0)
                            bCur++;
                        const bEnd = bCur - 1;
                        if (!hiResComposer) {
                            segX0 = Math.max(px0, (bStart << 3) - outOff);
                            segX1 = Math.min(px1, ((bEnd + 1) << 3) - 1 - outOff);
                        }
                        else {
                            segX0 = Math.max(px0, Math.floor((worldX0 + (bStart << 3) * invScale - bWorldX0) * bScale - 0.5));
                            segX1 = Math.min(px1, Math.ceil((worldX0 + ((bEnd + 1) << 3) * invScale - bWorldX0) * bScale - 0.5));
                            while (segX0 > px0 && ((((bWorldX0 + (segX0 - 0.5) * bInvScale - worldX0) * hfScale + 1e-5) | 0) >> 3) >= bStart)
                                segX0--;
                            while (segX0 <= segX1 && ((((bWorldX0 + (segX0 + 0.5) * bInvScale - worldX0) * hfScale + 1e-5) | 0) >> 3) < bStart)
                                segX0++;
                            while (segX1 < px1 && ((((bWorldX0 + (segX1 + 1.5) * bInvScale - worldX0) * hfScale + 1e-5) | 0) >> 3) <= bEnd)
                                segX1++;
                            while (segX1 >= segX0 && ((((bWorldX0 + (segX1 + 0.5) * bInvScale - worldX0) * hfScale + 1e-5) | 0) >> 3) > bEnd)
                                segX1--;
                        }
                        if (segX1 < segX0)
                            continue;
                    }
                    const wxSeg0 = bWorldX0 + (segX0 + 0.5) * bInvScale;
                    const xSegW = wxSeg0 - st.x;
                    let fxWick = _hfPhase512(wxSeg0 * 1.15);
                    const rx0 = xSegW * cosR - dy * sinR;
                    const ry0 = xSegW * sinR + dy * cosR;
                    let uc = rx0 * invCore + halfSil;
                    let vc = ry0 * invCore + halfSil;
                    let uh = rx0 * invHalo + halfSil;
                    let vh = ry0 * invHalo + halfSil;
                    let fxF = (wxSeg0 - worldX0) * hfScale + 1e-5;
                    let prevFxi = -1;
                    let cachedH = 0;
                    let cachedSid = 0;
                    for (let x = segX0; x <= segX1; x++, uc += duxC, vc += dvxC, uh += duxH, vh += dvxH, fxWick += stepWick, fxF += bStepHf) {
                        // Since haloScale > 1.0, pixels outside halo UV bounds are guaranteed outside core UV bounds too.
                        if (uh < 0 || uh >= silMax || vh < 0 || vh >= silMax)
                            continue;
                        // Sample 16 KB L1-resident silhouette BEFORE touching 3 MB H/snowId arrays (~55% fewer L2/L3 misses!)
                        let aHalo = 0;
                        const uhi = uh | 0, vhi = vh | 0;
                        const sRh = vhi * silS + uhi;
                        const h00 = silData[sRh], h10 = silData[sRh + 1], h01 = silData[sRh + silS], h11 = silData[sRh + silS + 1];
                        let kWick = -1;
                        if ((h00 | h10 | h01 | h11) >= 4) {
                            const fuh = uh - uhi, fvh = vh - vhi;
                            const bh = (h00 + (h10 - h00) * fuh) * (1 - fvh) + (h01 + (h11 - h01) * fuh) * fvh;
                            if (bh >= 3.5) {
                                kWick = vyWick | ((fxWick | 0) & 511);
                                const crystalMod = Math.max(0, 0.55 + uCrust[kWick] * 0.45 + uPowder[kWick] * 0.30 + (uVeil[kWick] - 0.5) * 0.40);
                                aHalo = Math.min(1, bh * inv255 * 0.78 * crystalMod);
                            }
                        }
                        let aCore = 0;
                        if (uc >= 0 && uc < silMax && vc >= 0 && vc < silMax) {
                            const uci = uc | 0, vci = vc | 0;
                            const sRc = vci * silS + uci;
                            const c00 = silData[sRc], c10 = silData[sRc + 1], c01 = silData[sRc + silS], c11 = silData[sRc + silS + 1];
                            if ((c00 | c10 | c01 | c11) >= 4) {
                                const fuc = uc - uci, fvc = vc - vci;
                                const b = (c00 + (c10 - c00) * fuc) * (1 - fvc) + (c01 + (c11 - c01) * fuc) * fvc;
                                if (b >= 3.5) {
                                    if (kWick < 0)
                                        kWick = vyWick | ((fxWick | 0) & 511);
                                    const coreSharp = Math.max(0.75, Math.min(1.22, 1.08 + uGrain[kWick] * 0.22 + uCrust[kWick] * 0.14));
                                    aCore = Math.min(1, b * inv255 * 1.24 * coreSharp);
                                }
                            }
                        }
                        if (aCore <= 0.005 && aHalo <= 0.005)
                            continue;
                        const fxi = hiResComposer ? (fxF | 0) : (x + outOff);
                        let hVal;
                        let sId;
                        if (!hiResComposer) {
                            hVal = H[hRow + fxi];
                            sId = snowId[idRow + fxi];
                        }
                        else {
                            if (fxi !== prevFxi) {
                                prevFxi = fxi;
                                cachedH = H[hRow + fxi];
                                cachedSid = snowId[idRow + fxi];
                            }
                            hVal = cachedH;
                            sId = cachedSid;
                            if (hVal <= 0.03) {
                                _hfSampleSnowAt(bWorldX0 + (x + 0.5) * bInvScale, wy, worldX0, worldY0, hfScale, hStride, hBaseOff, H, snowId, idStride, idBaseOff, true);
                                hVal = _HF_SAMPLE_OUT.hVal;
                                sId = _HF_SAMPLE_OUT.sId;
                            }
                        }
                        if (hVal <= 0.03 || sId > stId)
                            continue;
                        hasBloodPixels = true;
                        if (blockMask)
                            blockMask[blkRow + (fxi >> 3)] |= 16;
                        const bi = bRow + x;
                        const oldC = bloodCore[bi];
                        const oldH = bloodHalo[bi];
                        const oldMax = oldC > oldH ? oldC : oldH;
                        if (oldMax <= 0) {
                            bloodR[bi] = colR;
                            bloodG[bi] = colG;
                            bloodB[bi] = colB;
                            bloodDry[bi] = dry;
                        }
                        else {
                            const newSample = aCore > aHalo ? aCore : aHalo;
                            const wCol = newSample / Math.max(0.001, oldMax + newSample);
                            const omw = 1 - wCol;
                            bloodR[bi] = bloodR[bi] * omw + colR * wCol;
                            bloodG[bi] = bloodG[bi] * omw + colG * wCol;
                            bloodB[bi] = bloodB[bi] * omw + colB * wCol;
                            bloodDry[bi] = bloodDry[bi] * omw + dry * wCol;
                        }
                        if (aCore > 0.005)
                            bloodCore[bi] = oldC + aCore * (1 - oldC);
                        if (aHalo > 0.005)
                            bloodHalo[bi] = oldH + aHalo * (1 - oldH);
                    }
                }
            }
        }
        const isPrint = st.t === STAIN.FOOTPRINT;
        const nDrops = isPrint ? (stainA >= 0.48 ? 1 + rng.int(2) : 0)
            : st.t === STAIN.POOL ? 2 + rng.int(4)
                : st.t === STAIN.SPLASH ? 5 + rng.int(9)
                    : st.t === STAIN.SPLAT ? 4 + rng.int(8)
                        : 0;
        if (nDrops > 0) {
            const dropAlpha = Math.min(1, stainA * 0.9 * alphaMul * (1 - dryFade * dry));
            for (let k = 0; k < nDrops; k++) {
                const angle = isPrint ? st.r + rng.range(-0.9, 0.9)
                    : st.t === STAIN.SPLASH
                        ? st.r + rng.range(-0.55, 0.55)
                        : rng.angle();
                const distFrac = isPrint ? rng.range(0.5, 0.72) : rng.range(0.35, 0.62);
                if (!_sectorAllowed(st, angle, distFrac))
                    continue;
                const ds = st.s * (isPrint ? rng.range(0.035, 0.075) : rng.range(0.05, 0.14)) * grow;
                const d = distFrac * st.s * grow;
                const dropVariant = rng.int(dropCount);
                if (_hfStampBloodDrop(st.x + Math.cos(angle) * d, st.y + Math.sin(angle) * d, Math.max(4, ds), angle, dropVariant, colR, colG, colB, dropAlpha, dry, stId, bScale, bInvScale, bWorldX0, bWorldY0, bGridW, bGridH, bStepHf, hiResComposer, worldX0, worldY0, hfScale, hStride, hBaseOff, outOff, H, snowId, idStride, idBaseOff, blockMask, blkW, blkH, dirtyMaskBit, uCrust, uPowder, uVeil, bloodR, bloodG, bloodB, bloodCore, bloodHalo, bloodDry)) {
                    hasBloodPixels = true;
                }
            }
        }
    }
    return hasBloodPixels;
}
function _hfBuildBlockMask(H, hStride, hBaseOff, fullW, fullH, snowBoxX0, snowBoxY0, snowBoxX1, snowBoxY1, maxRaySteps, rayDxInt, rayDyInt, rayHStep, blockMask, blockMaxH, blockMinH, blockUpMaxH, blkW, blkH, changedBlkMask = null, changedBlkMaxH = null, meltBlkMask = null) {
    const blkTotal = blkW * blkH;
    blockMask.fill(0, 0, blkTotal);
    blockUpMaxH.fill(0, 0, blkTotal);
    const bX0 = Math.max(0, snowBoxX0 >> 3);
    const bY0 = Math.max(0, snowBoxY0 >> 3);
    const bX1 = Math.min(blkW - 1, snowBoxX1 >> 3);
    const bY1 = Math.min(blkH - 1, snowBoxY1 >> 3);
    // Fast lazy-scan + pull-ray path for incremental dirty-block carves:
    // scans only blocks touched by `changedBlkMask`, their dirty halo, and upstream ray occluders
    // (~10-15% of blocks instead of 100% of fullW*fullH) while remaining mathematically identical!
    if (changedBlkMask) {
        blockMaxH.fill(-1, 0, blkTotal);
        blockMinH.fill(0, 0, blkTotal);
        const ensureBlock = (bx, by) => {
            const idx = by * blkW + bx;
            const cached = blockMaxH[idx];
            if (cached >= 0)
                return cached;
            if (bx < bX0 || bx > bX1 || by < bY0 || by > bY1) {
                blockMaxH[idx] = 0;
                blockMinH[idx] = 0;
                return 0;
            }
            const yStart = by << 3;
            const yEnd = yStart + 8 < fullH ? yStart + 8 : fullH;
            const xStart = bx << 3;
            const xEnd = xStart + 8 < fullW ? xStart + 8 : fullW;
            let bMax = 0;
            let bMin = 1e9;
            for (let y = yStart; y < yEnd; y++) {
                const row = hBaseOff + y * hStride;
                for (let x = xStart; x < xEnd; x++) {
                    const hv = H[row + x];
                    if (hv > bMax)
                        bMax = hv;
                    if (hv < bMin)
                        bMin = hv;
                }
            }
            if (bMax > 0.03) {
                blockMask[idx] |= 1;
                blockMaxH[idx] = bMax;
                blockMinH[idx] = bMin < 1e8 ? bMin : 0;
                return bMax;
            }
            blockMaxH[idx] = 0;
            blockMinH[idx] = 0;
            return 0;
        };
        for (let by = 0; by < blkH; by++) {
            const blkRow = by * blkW;
            const yBase = by << 3;
            for (let bx = 0; bx < blkW; bx++) {
                const idx = blkRow + bx;
                if (changedBlkMask[idx] === 0)
                    continue;
                const ny0 = by > 0 ? by - 1 : 0;
                const ny1 = by + 1 < blkH ? by + 1 : blkH - 1;
                const nx0 = bx > 0 ? bx - 1 : 0;
                const nx1 = bx + 1 < blkW ? bx + 1 : blkW - 1;
                for (let ty = ny0; ty <= ny1; ty++) {
                    const tRow = ty * blkW;
                    for (let tx = nx0; tx <= nx1; tx++)
                        blockMask[tRow + tx] |= 4;
                }
                const chPeak = changedBlkMaxH ? changedBlkMaxH[idx] : ensureBlock(bx, by);
                if (bx >= 2 && (chPeak > 0.56 || ensureBlock(bx - 2, by) > 0.56))
                    blockMask[idx - 2] |= 4;
                if (bx + 2 < blkW && (chPeak > 0.56 || ensureBlock(bx + 2, by) > 0.56))
                    blockMask[idx + 2] |= 4;
                if (by >= 2 && (chPeak > 0.56 || ensureBlock(bx, by - 2) > 0.56))
                    blockMask[idx - (blkW << 1)] |= 4;
                if (by + 2 < blkH && (chPeak > 0.56 || ensureBlock(bx, by + 2) > 0.56))
                    blockMask[idx + (blkW << 1)] |= 4;
                if (chPeak > 0.05) {
                    const xBase = bx << 3;
                    for (let k = 0; k < maxRaySteps; k++) {
                        const hStep = rayHStep[k];
                        if (chPeak <= hStep * 0.85)
                            break;
                        const dx = -rayDxInt[k];
                        const dy = -rayDyInt[k];
                        const tx0 = (xBase + dx) >> 3;
                        const tx1 = Math.min(blkW - 1, (xBase + 7 + dx) >> 3);
                        const ty0 = (yBase + dy) >> 3;
                        const ty1 = Math.min(blkH - 1, (yBase + 7 + dy) >> 3);
                        if (tx0 >= blkW || ty0 >= blkH)
                            break;
                        for (let ty = ty0; ty <= ty1; ty++) {
                            const tRow = ty * blkW;
                            for (let tx = tx0; tx <= tx1; tx++) {
                                const tIdx = tRow + tx;
                                if ((blockMask[tIdx] & 4) !== 0 || (meltBlkMask && (meltBlkMask[tIdx] & 1) === 0))
                                    continue;
                                ensureBlock(tx, ty);
                                if (chPeak > blockMinH[tIdx] + hStep - 0.02) {
                                    blockMask[tIdx] |= 4;
                                }
                            }
                        }
                    }
                }
            }
        }
        for (let by = 0; by < blkH; by++) {
            const blkRow = by * blkW;
            const sy0 = by > 0 ? by - 1 : 0;
            const sy1 = by + 1 < blkH ? by + 1 : blkH - 1;
            for (let bx = 0; bx < blkW; bx++) {
                const idx = blkRow + bx;
                if ((blockMask[idx] & 4) === 0)
                    continue;
                const sx0 = bx > 0 ? bx - 1 : 0;
                const sx1 = bx + 1 < blkW ? bx + 1 : blkW - 1;
                for (let ty = sy0; ty <= sy1; ty++) {
                    const tRow = ty * blkW;
                    for (let tx = sx0; tx <= sx1; tx++)
                        blockMask[tRow + tx] |= 8;
                }
            }
        }
        // Pull exact upstream shadow bounds (`blockMask |= 2` and `blockUpMaxH`) strictly for `(blockMask & 12) !== 0` blocks
        for (let ty = 0; ty < blkH; ty++) {
            const tRow = ty * blkW;
            const yBase = ty << 3;
            for (let tx = 0; tx < blkW; tx++) {
                const tIdx = tRow + tx;
                if ((blockMask[tIdx] & 12) === 0)
                    continue;
                ensureBlock(tx, ty);
                const xBase = tx << 3;
                let upMax = 0;
                for (let k = 0; k < maxRaySteps; k++) {
                    const rdx = rayDxInt[k];
                    const rdy = rayDyInt[k];
                    const sx1 = Math.min(bX1, (xBase + 7 + rdx) >> 3);
                    const sy1 = Math.min(bY1, (yBase + 7 + rdy) >> 3);
                    if (sx1 < bX0 || sy1 < bY0)
                        break;
                    const sx0 = Math.max(bX0, (xBase + rdx) >> 3);
                    const sy0 = Math.max(bY0, (yBase + rdy) >> 3);
                    if (sx0 > sx1 || sy0 > sy1)
                        continue;
                    const hStep = rayHStep[k];
                    for (let sy = sy0; sy <= sy1; sy++) {
                        const sRow = sy * blkW;
                        for (let sx = sx0; sx <= sx1; sx++) {
                            if (meltBlkMask && meltBlkMask[sRow + sx] === 0)
                                continue;
                            const bMax = ensureBlock(sx, sy);
                            if (bMax > hStep) {
                                blockMask[tIdx] |= 2;
                                if (bMax > upMax)
                                    upMax = bMax;
                            }
                        }
                    }
                }
                blockUpMaxH[tIdx] = upMax;
            }
        }
        return;
    }
    blockMaxH.fill(0, 0, blkTotal);
    blockMinH.fill(0, 0, blkTotal);
    for (let by = bY0; by <= bY1; by++) {
        const yStart = by << 3;
        const yEnd = yStart + 8 < fullH ? yStart + 8 : fullH;
        const blkRow = by * blkW;
        for (let bx = bX0; bx <= bX1; bx++) {
            const xStart = bx << 3;
            const xEnd = xStart + 8 < fullW ? xStart + 8 : fullW;
            let bMax = 0;
            let bMin = 1e9;
            for (let y = yStart; y < yEnd; y++) {
                const row = hBaseOff + y * hStride;
                for (let x = xStart; x < xEnd; x++) {
                    const hv = H[row + x];
                    if (hv > bMax)
                        bMax = hv;
                    if (hv < bMin)
                        bMin = hv;
                }
            }
            if (bMax > 0.03) {
                const idx = blkRow + bx;
                blockMask[idx] = 1;
                blockMaxH[idx] = bMax;
                blockMinH[idx] = bMin < 1e8 ? bMin : 0;
            }
        }
    }
    // Propagate shadow reach & tight per-block upstream maxH strictly along the NW->SE ray steps
    for (let by = bY0; by <= bY1; by++) {
        const blkRow = by * blkW;
        const yBase = by << 3;
        for (let bx = bX0; bx <= bX1; bx++) {
            const idx = blkRow + bx;
            const bMax = blockMaxH[idx];
            if (bMax <= 0.03)
                continue;
            const xBase = bx << 3;
            for (let k = 0; k < maxRaySteps; k++) {
                if (bMax <= rayHStep[k])
                    break;
                const dx = -rayDxInt[k];
                const dy = -rayDyInt[k];
                const tx0 = (xBase + dx) >> 3;
                const tx1 = Math.min(blkW - 1, (xBase + 7 + dx) >> 3);
                const ty0 = (yBase + dy) >> 3;
                const ty1 = Math.min(blkH - 1, (yBase + 7 + dy) >> 3);
                if (tx0 >= blkW || ty0 >= blkH)
                    break;
                for (let ty = ty0; ty <= ty1; ty++) {
                    const tRow = ty * blkW;
                    for (let tx = tx0; tx <= tx1; tx++) {
                        const tIdx = tRow + tx;
                        blockMask[tIdx] |= 2;
                        if (bMax > blockUpMaxH[tIdx])
                            blockUpMaxH[tIdx] = bMax;
                    }
                }
            }
        }
    }
}
/**
 * Convert world-space dirty blocks (`blockMask & 4`) on a rotated tile overlay into integer
 * canvas-space horizontal clip strips (`STRIP_H = 16` px, zero diagonal clip-edge AA seams),
 * then mark all 8x8 world blocks intersecting those strips (± bilinear sampling margin) in
 * `blockMask` and lazily run pull-ray shadow bounds for any newly added `(blockMask & 12)` blocks.
 */
function _hfExpandRotClipBlocks(rotClip, H, hStride, hBaseOff, fullW, fullH, snowBoxX0, snowBoxY0, snowBoxX1, snowBoxY1, worldX0, worldY0, invScale, hfScale, outOff, innerW, innerH, maxRaySteps, rayDxInt, rayDyInt, rayHStep, blockMask, blockMaxH, blockMinH, blockUpMaxH, blkW, blkH, meltBlkMask) {
    const { cos, sin, fk, px0, py0, lx0, ly0, rx0, ry0, rx1, ry1 } = rotClip;
    const a = cos * fk, c = sin * fk;
    const b = -sin * fk, d = cos * fk;
    const e = fk * (-cos * px0 - sin * py0 - lx0);
    const f = fk * (sin * px0 - cos * py0 - ly0);
    const STRIP_H = 16;
    const clipH = ry1 - ry0;
    if (clipH <= 0 || rx1 <= rx0)
        return [];
    const stripCount = Math.ceil(clipH / STRIP_H);
    const stripMinX = new Int32Array(stripCount);
    const stripMaxX = new Int32Array(stripCount);
    stripMinX.fill(0x7fffffff);
    stripMaxX.fill(-1);
    const bRowStart = Math.max(0, outOff >> 3);
    const bRowEnd = Math.min(blkH - 1, (outOff + innerH + 1) >> 3);
    const bColStart = Math.max(0, outOff >> 3);
    const bColEnd = Math.min(blkW - 1, (outOff + innerW + 1) >> 3);
    const halfWorld = 4 * invScale; // 8 scene px
    const blockRadC = halfWorld * (Math.abs(cos) + Math.abs(sin)) * fk + 1;
    for (let by = bRowStart; by <= bRowEnd; by++) {
        const rowOff = by * blkW;
        const wcy = worldY0 + ((by << 3) + 4) * invScale;
        for (let bx = bColStart; bx <= bColEnd; bx++) {
            if ((blockMask[rowOff + bx] & 4) === 0)
                continue;
            const wcx = worldX0 + ((bx << 3) + 4) * invScale;
            const ccx = a * wcx + c * wcy + e;
            const ccy = b * wcx + d * wcy + f;
            const cx0 = Math.max(rx0, Math.floor(ccx - blockRadC));
            const cx1 = Math.min(rx1, Math.ceil(ccx + blockRadC));
            const cy0 = Math.max(ry0, Math.floor(ccy - blockRadC));
            const cy1 = Math.min(ry1, Math.ceil(ccy + blockRadC));
            if (cx1 <= cx0 || cy1 <= cy0)
                continue;
            const s0 = Math.max(0, ((cy0 - ry0) / STRIP_H) | 0);
            const s1 = Math.min(stripCount - 1, ((cy1 - 1 - ry0) / STRIP_H) | 0);
            for (let s = s0; s <= s1; s++) {
                if (cx0 < stripMinX[s])
                    stripMinX[s] = cx0;
                if (cx1 > stripMaxX[s])
                    stripMaxX[s] = cx1;
            }
        }
    }
    const strips = [];
    for (let s = 0; s < stripCount; s++) {
        const sx0 = stripMinX[s], sx1 = stripMaxX[s];
        if (sx1 <= sx0)
            continue;
        const sy0 = ry0 + s * STRIP_H;
        const sy1 = Math.min(ry1, sy0 + STRIP_H);
        const prev = strips.length ? strips[strips.length - 1] : null;
        if (prev && prev.x0 === sx0 && prev.x1 === sx1 && prev.y1 === sy0) {
            prev.y1 = sy1;
        }
        else {
            strips.push({ x0: sx0, y0: sy0, x1: sx1, y1: sy1 });
        }
    }
    if (!strips.length)
        return strips;
    // Expand `blockMask & 4` to cover every 8x8 world block intersecting each integer canvas strip
    // (± bilinear filter pad) so rotated `drawImage` never samples unrendered corner pixels.
    const padC = Math.max(3, Math.ceil(2.5 * fk));
    const invFk = 1 / fk;
    const added4 = [];
    const needPull = [];
    for (let si = 0; si < strips.length; si++) {
        const stp = strips[si];
        const ex0 = stp.x0 - padC, ey0 = stp.y0 - padC;
        const ex1 = stp.x1 + padC, ey1 = stp.y1 + padC;
        const lxA = lx0 + ex0 * invFk, lyA = ly0 + ey0 * invFk;
        const lxB = lx0 + ex1 * invFk, lyB = ly0 + ey1 * invFk;
        const w00x = px0 + cos * lxA - sin * lyA, w00y = py0 + sin * lxA + cos * lyA;
        const w10x = px0 + cos * lxB - sin * lyA, w10y = py0 + sin * lxB + cos * lyA;
        const w01x = px0 + cos * lxA - sin * lyB, w01y = py0 + sin * lxA + cos * lyB;
        const w11x = px0 + cos * lxB - sin * lyB, w11y = py0 + sin * lxB + cos * lyB;
        const wMinX = Math.min(w00x, w10x, w01x, w11x);
        const wMinY = Math.min(w00y, w10y, w01y, w11y);
        const wMaxX = Math.max(w00x, w10x, w01x, w11x);
        const wMaxY = Math.max(w00y, w10y, w01y, w11y);
        const bx0 = Math.max(bColStart, Math.floor((wMinX - worldX0) * hfScale) >> 3);
        const by0 = Math.max(bRowStart, Math.floor((wMinY - worldY0) * hfScale) >> 3);
        const bx1 = Math.min(bColEnd, Math.ceil((wMaxX - worldX0) * hfScale) >> 3);
        const by1 = Math.min(bRowEnd, Math.ceil((wMaxY - worldY0) * hfScale) >> 3);
        for (let by = by0; by <= by1; by++) {
            const rowOff = by * blkW;
            const wcy = worldY0 + ((by << 3) + 4) * invScale;
            for (let bx = bx0; bx <= bx1; bx++) {
                const idx = rowOff + bx;
                if ((blockMask[idx] & 4) !== 0)
                    continue;
                const wcx = worldX0 + ((bx << 3) + 4) * invScale;
                const ccx = a * wcx + c * wcy + e;
                const ccy = b * wcx + d * wcy + f;
                if (ccx + blockRadC >= ex0 && ccx - blockRadC <= ex1 && ccy + blockRadC >= ey0 && ccy - blockRadC <= ey1) {
                    const prev = blockMask[idx];
                    blockMask[idx] = prev | 4;
                    added4.push(idx);
                    if ((prev & 12) === 0)
                        needPull.push(idx);
                }
            }
        }
    }
    if (added4.length > 0) {
        for (let i = 0; i < added4.length; i++) {
            const idx = added4[i];
            const by = (idx / blkW) | 0;
            const bx = idx - by * blkW;
            const sy0 = by > 0 ? by - 1 : 0;
            const sy1 = by + 1 < blkH ? by + 1 : blkH - 1;
            const sx0 = bx > 0 ? bx - 1 : 0;
            const sx1 = bx + 1 < blkW ? bx + 1 : blkW - 1;
            for (let ty = sy0; ty <= sy1; ty++) {
                const tRow = ty * blkW;
                for (let tx = sx0; tx <= sx1; tx++) {
                    const nIdx = tRow + tx;
                    const prev = blockMask[nIdx];
                    if ((prev & 8) === 0) {
                        blockMask[nIdx] = prev | 8;
                        if ((prev & 12) === 0)
                            needPull.push(nIdx);
                    }
                }
            }
        }
        if (needPull.length > 0) {
            const bX0 = Math.max(0, snowBoxX0 >> 3);
            const bY0 = Math.max(0, snowBoxY0 >> 3);
            const bX1 = Math.min(blkW - 1, snowBoxX1 >> 3);
            const bY1 = Math.min(blkH - 1, snowBoxY1 >> 3);
            const ensureBlock = (bx, by) => {
                const idx = by * blkW + bx;
                const cached = blockMaxH[idx];
                if (cached >= 0)
                    return cached;
                if (bx < bX0 || bx > bX1 || by < bY0 || by > bY1) {
                    blockMaxH[idx] = 0;
                    blockMinH[idx] = 0;
                    return 0;
                }
                const yStart = by << 3;
                const yEnd = yStart + 8 < fullH ? yStart + 8 : fullH;
                const xStart = bx << 3;
                const xEnd = xStart + 8 < fullW ? xStart + 8 : fullW;
                let bMax = 0;
                let bMin = 1e9;
                for (let y = yStart; y < yEnd; y++) {
                    const row = hBaseOff + y * hStride;
                    for (let x = xStart; x < xEnd; x++) {
                        const hv = H[row + x];
                        if (hv > bMax)
                            bMax = hv;
                        if (hv < bMin)
                            bMin = hv;
                    }
                }
                if (bMax > 0.03) {
                    blockMask[idx] |= 1;
                    blockMaxH[idx] = bMax;
                    blockMinH[idx] = bMin < 1e8 ? bMin : 0;
                    return bMax;
                }
                blockMaxH[idx] = 0;
                blockMinH[idx] = 0;
                return 0;
            };
            for (let i = 0; i < needPull.length; i++) {
                const tIdx = needPull[i];
                const ty = (tIdx / blkW) | 0;
                const tx = tIdx - ty * blkW;
                ensureBlock(tx, ty);
                const xBase = tx << 3;
                const yBase = ty << 3;
                let upMax = 0;
                for (let k = 0; k < maxRaySteps; k++) {
                    const rdx = rayDxInt[k];
                    const rdy = rayDyInt[k];
                    const sx1 = Math.min(bX1, (xBase + 7 + rdx) >> 3);
                    const sy1 = Math.min(bY1, (yBase + 7 + rdy) >> 3);
                    if (sx1 < bX0 || sy1 < bY0)
                        break;
                    const sx0 = Math.max(bX0, (xBase + rdx) >> 3);
                    const sy0 = Math.max(bY0, (yBase + rdy) >> 3);
                    if (sx0 > sx1 || sy0 > sy1)
                        continue;
                    const hStep = rayHStep[k];
                    for (let sy = sy0; sy <= sy1; sy++) {
                        const sRow = sy * blkW;
                        for (let sx = sx0; sx <= sx1; sx++) {
                            if (meltBlkMask && meltBlkMask[sRow + sx] === 0)
                                continue;
                            const bMax = ensureBlock(sx, sy);
                            if (bMax > hStep) {
                                blockMask[tIdx] |= 2;
                                if (bMax > upMax)
                                    upMax = bMax;
                            }
                        }
                    }
                }
                blockUpMaxH[tIdx] = upMax;
            }
        }
    }
    return strips;
}
/**
 * Specialized, compact TurboFan-friendly shading + raymarching kernel for the 99% hiRes browser path
 * (`hiResComposer && !maskOut && _IS_LITTLE_ENDIAN && outU32 && shU32`).
 * Omits all non-hiRes albedo/tint/blood/mask variables to eliminate x86-64 register spilling (~2x faster, bit-exact).
 */
function _hfShadeAndRaymarchHiRes(H, hStride, hBaseOff, blockMask, blockUpMaxH, filterByDirtyBlk, blkW, blkH, outOff, oyMin, oyMax, oxMin, oxMax, sBoxMinX, sBoxMinY, sBoxMaxX, sBoxMaxY, worldX0, worldY0, hfScale, invScale, maxRaySteps, rayDxInt, rayDyInt, rayOff, rayHStep, rayInvPen, rayFade, outU32, outStride, shU32, shStride, uPillow, uSastrugi, uPowder, uVeil, uCrust) {
    let hasGroundShadow = false;
    const lx = -0.54, ly = -0.56, lz = 0.628;
    const flatDiffRaw = (lz + 0.22) * (1 / 0.94);
    const FLAT_DIFF = flatDiffRaw * flatDiffRaw * (3 - 2 * flatDiffRaw);
    const minRayH = maxRaySteps > 0 ? rayHStep[0] : 0.31;
    const r1 = 2, r1Row = 2 * hStride;
    const rMid = 5, rMidRow = 5 * hStride;
    const rWide = 10, rWideRow = 10 * hStride;
    const halfSlopeOverR1 = (0.5 / r1) * (2.75 * hfScale);
    const wxStartSh = worldX0 + (oxMin + outOff + 0.5) * invScale;
    const stepMacro = invScale * 0.42;
    const stepMid = invScale * 0.98;
    const maxRayDx = maxRaySteps > 0 ? rayDxInt[maxRaySteps - 1] : 0;
    const maxRayDy = maxRaySteps > 0 ? rayDyInt[maxRaySteps - 1] : 0;
    const bxMinRow = Math.max(0, (oxMin + outOff) >> 3);
    const bxMaxRow = Math.min(blkW - 1, (oxMax + outOff) >> 3);
    for (let iy = oyMin; iy <= oyMax; iy++) {
        const fy = iy + outOff;
        const byBlk = fy >> 3;
        const blkRow = byBlk * blkW;
        const lyInBlk = fy & 7;
        if (filterByDirtyBlk) {
            let rowDirty = false;
            for (let b = bxMinRow; b <= bxMaxRow; b++) {
                if ((blockMask[blkRow + b] & 12) !== 0) {
                    rowDirty = true;
                    break;
                }
            }
            if (!rowDirty)
                continue;
        }
        const row = hBaseOff + fy * hStride;
        const wy = worldY0 + (fy + 0.5) * invScale;
        const vyMacro = (Math.floor(wy * 0.42 + 1e-4) & 511) << 9;
        const vyMid = (Math.floor(wy * 0.98 + 1e-4) & 511) << 9;
        const imgRow = iy * outStride;
        const shImgRow = iy * shStride;
        const rayYInside = (fy + maxRayDy >= sBoxMinY) && (fy <= sBoxMaxY);
        let fxMacro = _hfPhase512(wxStartSh * 0.42);
        let fxMid = _hfPhase512(wxStartSh * 0.98);
        for (let ix = oxMin; ix <= oxMax;) {
            const fxStart = ix + outOff;
            const bxBlk = fxStart >> 3;
            const blkIdx = blkRow + bxBlk;
            const rawBlk = blockMask[blkIdx];
            const blkEnd = Math.min(oxMax, (((bxBlk + 1) << 3) - 1) - outOff);
            if (filterByDirtyBlk && (rawBlk & 12) === 0) {
                let nb = bxBlk + 1;
                while (nb <= bxMaxRow && (blockMask[blkRow + nb] & 12) === 0)
                    nb++;
                ix = Math.min(oxMax + 1, (nb << 3) - outOff);
                if (ix <= oxMax) {
                    const wxN = worldX0 + (ix + outOff + 0.5) * invScale;
                    fxMacro = _hfPhase512(wxN * 0.42);
                    fxMid = _hfPhase512(wxN * 0.98);
                }
                continue;
            }
            let haloOnlyEdges = false;
            let haloNeedLeft = false;
            let haloNeedRight = false;
            if (filterByDirtyBlk && (rawBlk & 4) === 0) {
                let needFullRow = false;
                if (lyInBlk === 0 && byBlk > 0) {
                    const upRow = blkRow - blkW;
                    const u0 = bxBlk > 0 ? bxBlk - 1 : 0;
                    const u1 = bxBlk + 1 < blkW ? bxBlk + 1 : blkW - 1;
                    for (let ub = u0; ub <= u1; ub++) {
                        if ((blockMask[upRow + ub] & 4) !== 0) {
                            needFullRow = true;
                            break;
                        }
                    }
                }
                else if (lyInBlk === 7 && byBlk + 1 < blkH) {
                    const dnRow = blkRow + blkW;
                    const d0 = bxBlk > 0 ? bxBlk - 1 : 0;
                    const d1 = bxBlk + 1 < blkW ? bxBlk + 1 : blkW - 1;
                    for (let db = d0; db <= d1; db++) {
                        if ((blockMask[dnRow + db] & 4) !== 0) {
                            needFullRow = true;
                            break;
                        }
                    }
                }
                if (!needFullRow) {
                    haloNeedLeft = bxBlk > 0 && (blockMask[blkIdx - 1] & 4) !== 0;
                    haloNeedRight = bxBlk + 1 < blkW && (blockMask[blkIdx + 1] & 4) !== 0;
                    if (!haloNeedLeft && !haloNeedRight) {
                        ix = blkEnd + 1;
                        if (ix <= oxMax) {
                            const wxN = worldX0 + (ix + outOff + 0.5) * invScale;
                            fxMacro = _hfPhase512(wxN * 0.42);
                            fxMid = _hfPhase512(wxN * 0.98);
                        }
                        continue;
                    }
                    haloOnlyEdges = true;
                }
            }
            const blkFlags = rawBlk & 3;
            if (blkFlags === 0) {
                ix = blkEnd + 1;
                if (ix <= oxMax) {
                    const wxN = worldX0 + (ix + outOff + 0.5) * invScale;
                    fxMacro = _hfPhase512(wxN * 0.42);
                    fxMid = _hfPhase512(wxN * 0.98);
                }
                continue;
            }
            const blkUpMax = blockUpMaxH[blkIdx];
            const blkRayGate = blkUpMax - minRayH;
            const rayBlkInside = rayYInside && (fxStart + maxRayDx >= sBoxMinX) && ((blkEnd + outOff) <= sBoxMaxX);
            if (blkFlags === 2) {
                for (; ix <= blkEnd; ix++) {
                    const fx = ix + outOff;
                    if (haloOnlyEdges) {
                        const lxB = fx & 7;
                        if (!((lxB === 0 && haloNeedLeft) || (lxB === 7 && haloNeedRight)))
                            continue;
                    }
                    const idx = row + fx;
                    const h0 = H[idx];
                    let shadow = 0;
                    if (h0 < blkRayGate) {
                        if (rayBlkInside) {
                            for (let k = 0; k < maxRaySteps; k++) {
                                const thresh = h0 + rayHStep[k];
                                if (thresh >= blkUpMax)
                                    break;
                                const excess = H[idx + rayOff[k]] - thresh;
                                if (excess > 0) {
                                    let occ = excess * rayInvPen[k];
                                    if (occ > 1)
                                        occ = 1;
                                    occ = occ * occ * (3 - 2 * occ) * rayFade[k];
                                    if (occ > shadow)
                                        shadow = occ;
                                    if (shadow > 0.96)
                                        break;
                                }
                            }
                        }
                        else {
                            for (let k = 0; k < maxRaySteps; k++) {
                                const sx = fx + rayDxInt[k];
                                const sy = fy + rayDyInt[k];
                                if (sx < sBoxMinX || sy < sBoxMinY)
                                    break;
                                const thresh = h0 + rayHStep[k];
                                if (thresh >= blkUpMax)
                                    break;
                                if (sx > sBoxMaxX || sy > sBoxMaxY)
                                    continue;
                                const excess = H[idx + rayOff[k]] - thresh;
                                if (excess > 0) {
                                    let occ = excess * rayInvPen[k];
                                    if (occ > 1)
                                        occ = 1;
                                    occ = occ * occ * (3 - 2 * occ) * rayFade[k];
                                    if (occ > shadow)
                                        shadow = occ;
                                    if (shadow > 0.96)
                                        break;
                                }
                            }
                        }
                    }
                    if (shadow > 0.015) {
                        hasGroundShadow = true;
                        const sa = shadow * 0.68;
                        const saByte = ((sa > 0.70 ? 0.70 : sa) * 255 + 0.5) | 0;
                        shU32[shImgRow + ix] = (saByte << 24) | 0x00361a0e;
                    }
                }
                if (ix <= oxMax) {
                    const wxN = worldX0 + (ix + outOff + 0.5) * invScale;
                    fxMacro = _hfPhase512(wxN * 0.42);
                    fxMid = _hfPhase512(wxN * 0.98);
                }
                continue;
            }
            for (; ix <= blkEnd; ix++, fxMacro += stepMacro, fxMid += stepMid) {
                const fx = ix + outOff;
                if (haloOnlyEdges) {
                    const lxB = fx & 7;
                    if (!((lxB === 0 && haloNeedLeft) || (lxB === 7 && haloNeedRight))) {
                        const jump = (haloNeedRight && lxB < 7) ? (Math.min(blkEnd - ix, 7 - lxB) - 1) : (blkEnd - ix);
                        if (jump > 0) {
                            ix += jump;
                            fxMacro += stepMacro * jump;
                            fxMid += stepMid * jump;
                        }
                        continue;
                    }
                }
                const idx = row + fx;
                const h0 = H[idx];
                let shadow = 0;
                if (h0 < blkRayGate) {
                    if (rayBlkInside) {
                        for (let k = 0; k < maxRaySteps; k++) {
                            const thresh = h0 + rayHStep[k];
                            if (thresh >= blkUpMax)
                                break;
                            const excess = H[idx + rayOff[k]] - thresh;
                            if (excess > 0) {
                                let occ = excess * rayInvPen[k];
                                if (occ > 1)
                                    occ = 1;
                                occ = occ * occ * (3 - 2 * occ) * rayFade[k];
                                if (occ > shadow)
                                    shadow = occ;
                                if (shadow > 0.96)
                                    break;
                            }
                        }
                    }
                    else {
                        for (let k = 0; k < maxRaySteps; k++) {
                            const sx = fx + rayDxInt[k];
                            const sy = fy + rayDyInt[k];
                            if (sx < sBoxMinX || sy < sBoxMinY)
                                break;
                            const thresh = h0 + rayHStep[k];
                            if (thresh >= blkUpMax)
                                break;
                            if (sx > sBoxMaxX || sy > sBoxMaxY)
                                continue;
                            const excess = H[idx + rayOff[k]] - thresh;
                            if (excess > 0) {
                                let occ = excess * rayInvPen[k];
                                if (occ > 1)
                                    occ = 1;
                                occ = occ * occ * (3 - 2 * occ) * rayFade[k];
                                if (occ > shadow)
                                    shadow = occ;
                                if (shadow > 0.96)
                                    break;
                            }
                        }
                    }
                }
                if (h0 <= 0.03) {
                    if (shadow > 0.015) {
                        hasGroundShadow = true;
                        const sa = shadow * 0.68;
                        const saByte = ((sa > 0.70 ? 0.70 : sa) * 255 + 0.5) | 0;
                        shU32[shImgRow + ix] = (saByte << 24) | 0x00361a0e;
                    }
                    continue;
                }
                const hL1 = H[idx - r1], hR1 = H[idx + r1];
                const hU1 = H[idx - r1Row], hD1 = H[idx + r1Row];
                let gx = 0, gy = 0, gSq = 0, ndotl = lz, diff = FLAT_DIFF;
                if (hR1 !== hL1 || hD1 !== hU1) {
                    gx = (hR1 - hL1) * halfSlopeOverR1;
                    gy = (hD1 - hU1) * halfSlopeOverR1;
                    gSq = gx * gx + gy * gy;
                    const invLen = 1 / Math.sqrt(gSq + 1.85 + (h0 > 3 ? (h0 - 3) * 0.14 : 0));
                    ndotl = (-gx * lx - gy * ly + lz) * invLen;
                    diff = (ndotl + 0.22) * (1 / 0.94);
                    if (diff < 0)
                        diff = 0;
                    else if (diff > 1)
                        diff = 1;
                    diff = diff * diff * (3 - 2 * diff);
                }
                const kMacro = vyMacro | ((fxMacro | 0) & 511);
                const kMid = vyMid | ((fxMid | 0) & 511);
                const warmShift = uPillow[kMacro];
                const windGrain = uSastrugi[kMid] * 0.72 + uPowder[kMid] * 0.28;
                let creaseAO = 0;
                const avg1 = (hL1 + hR1 + hU1 + hD1) * 0.25;
                if (h0 > 0.72 || avg1 > 0.76) {
                    const avgMid = (H[idx - rMid] + H[idx + rMid] + H[idx - rMidRow] + H[idx + rMidRow]) * 0.25;
                    const avgWide = (H[idx - rWide] + H[idx + rWide] + H[idx - rWideRow] + H[idx + rWideRow]) * 0.25;
                    const occS = avg1 > h0 ? avg1 - h0 : 0;
                    const occM = avgMid > h0 ? avgMid - h0 : 0;
                    const occW = avgWide > h0 ? avgWide - h0 : 0;
                    const multiAO = occS * 0.42 + occM * 0.26 + occW * 0.14;
                    if (multiAO > 0.06)
                        creaseAO = Math.min(0.76, multiAO * 0.38);
                }
                else if (avg1 - h0 > 0.05) {
                    const ao1 = (avg1 - h0) * 0.36;
                    creaseAO = ao1 > 0.34 ? 0.34 : ao1;
                }
                const hNorm = h0 > 19.8 ? 1 : h0 * (1 / 19.8);
                const hCurve = _HF_HCURVE_LUT[(hNorm * 256) | 0];
                const shallowT = h0 <= 0.60 ? 1 : h0 >= 1.45 ? 0 : (1.45 - h0) * (1 / 0.85);
                const driftWaveK = h0 > 0.72 ? Math.min(1, (h0 - 0.72) * 0.42) : 0;
                const waveShade = windGrain * (5.5 + driftWaveK * 10.0);
                const waveR = waveShade * (waveShade < 0 ? 1.06 : 0.95);
                const waveG = waveShade * 0.90;
                const waveB = waveShade * (waveShade < 0 ? 0.64 : 0.78);
                const sunWarmth = ndotl > 0.44 ? (ndotl - 0.44) * 4.5 : 0;
                const litR = 186 + 17 * hCurve + warmShift * 6.0 + waveR + sunWarmth;
                const litG = 192 + 16 * hCurve + warmShift * 3.5 + waveG + sunWarmth * 0.55;
                const litB = 200 + 13 * hCurve - warmShift * 1.4 + waveB - sunWarmth * 0.35;
                const shdR = 130 + shallowT * 14 - 16 * hNorm + warmShift * 4.0 + waveR * 0.45;
                const shdG = 150 + shallowT * 12 - 13 * hNorm + warmShift * 2.2 + waveG * 0.42;
                const shdB = 184 + shallowT * 8 - 6 * hNorm - warmShift * 1.8 + waveB * 0.34;
                const sunVis = 1 - shadow * 0.86;
                let lightK = diff * sunVis * (1 - creaseAO * 0.28);
                if (lightK < 0)
                    lightK = 0;
                else if (lightK > 1)
                    lightK = 1;
                let r = shdR + (litR - shdR) * lightK;
                let g = shdG + (litG - shdG) * lightK;
                let b = shdB + (litB - shdB) * lightK;
                if (h0 > 1.4 && lightK > 0.12 && lightK < 0.78) {
                    const sssT = (lightK - 0.12) * (1 / 0.66);
                    const sssBell = 4 * sssT * (1 - sssT);
                    const hSss = (h0 - 1.4) * (1 / 6.5);
                    const sssAmt = sssBell * (hSss > 1 ? 1 : hSss);
                    r -= sssAmt * 7;
                    g += sssAmt * 5;
                    b += sssAmt * 15;
                }
                if (creaseAO > 0.01) {
                    r -= creaseAO * 22;
                    g -= creaseAO * 14;
                    b -= creaseAO * 4;
                }
                if (h0 < 0.72 && shadow > 0.015) {
                    const eAmp = 0.18 + shallowT * 0.08;
                    const eSpan = 0.22 + shallowT * 0.04;
                    const eDet = (uPillow[kMid] * 0.34 + uSastrugi[kMid] * 0.24 + (uVeil[kMid] - 0.48) * 0.54 + uPowder[kMid] * 0.18) * eAmp;
                    let eA = (h0 + eDet - 0.05) * (1 / eSpan);
                    if (eA < 0)
                        eA = 0;
                    else if (eA > 1)
                        eA = 1;
                    eA = eA * eA * (3 - 2 * eA);
                    if (eA < 0.99) {
                        hasGroundShadow = true;
                        const sa = shadow * 0.68;
                        const saByte = ((sa > 0.70 ? 0.70 : sa) * 255 + 0.5) | 0;
                        shU32[shImgRow + ix] = (saByte << 24) | 0x00361a0e;
                    }
                }
                const rb = r < 0 ? 0 : r > 255 ? 255 : (r + 0.5) | 0;
                const gb = g < 0 ? 0 : g > 255 ? 255 : (g + 0.5) | 0;
                const bb = b < 0 ? 0 : b > 255 ? 255 : (b + 0.5) | 0;
                const ab = 1 + ((lightK * 254 + 0.5) | 0);
                outU32[imgRow + ix] = (ab << 24) | (bb << 16) | (gb << 8) | rb;
            }
        }
    }
    return hasGroundShadow;
}
function _hfShadeAndRaymarch(H, hStride, hBaseOff, blockMask, blockUpMaxH, filterByDirtyBlk, blkW, blkH, outW, outH, outOff, oyMin, oyMax, oxMin, oxMax, sBoxMinX, sBoxMinY, sBoxMaxX, sBoxMaxY, worldX0, worldY0, hfScale, invScale, maxPeakH, maxRaySteps, rayDxInt, rayDyInt, rayOff, rayHStep, rayInvPen, rayFade, hiResComposer, gpuMultFallback, albRgb, albSize, albMask, albShift, invAlbPeriod, hasAnyTint, tintR, tintG, tintB, tintA, hasBloodPixels, bloodR, bloodG, bloodB, bloodCore, bloodHalo, bloodDry, maskOut, maskBuf, maskStride, outData, outU32, outStride, shData, shU32, shStride, uPillow, uSastrugi, uPowder, uVeil, uCrust, uGrain, uSparkle) {
    let hasGroundShadow = false;
    const lx = -0.54, ly = -0.56, lz = 0.628;
    const flatDiffRaw = (lz + 0.22) * (1 / 0.94);
    const FLAT_DIFF = flatDiffRaw * flatDiffRaw * (3 - 2 * flatDiffRaw);
    const useOutU32 = Boolean(_IS_LITTLE_ENDIAN && outU32);
    const useShU32 = Boolean(_IS_LITTLE_ENDIAN && shU32);
    const minRayH = maxRaySteps > 0 ? rayHStep[0] : 0.31;
    const r1 = 2;
    const r1Row = r1 * hStride;
    const rMid = 5;
    const rMidRow = rMid * hStride;
    const rWide = 10;
    const rWideRow = rWide * hStride;
    const slopeGain = 2.75 * hfScale;
    const halfSlopeOverR1 = (0.5 / r1) * slopeGain;
    const stepAlb = invScale * invAlbPeriod;
    const wxStartSh = worldX0 + (oxMin + outOff + 0.5) * invScale;
    const stepMacro = invScale * 0.42;
    const stepMid = invScale * 0.98;
    const stepStrata = invScale * 2.4;
    const litRBase = gpuMultFallback ? 212 : 186, litRScale = gpuMultFallback ? 40 : 17;
    const litGBase = gpuMultFallback ? 216 : 192, litGScale = gpuMultFallback ? 37 : 16;
    const litBBase = gpuMultFallback ? 220 : 200, litBScale = gpuMultFallback ? 33 : 13;
    const shdRBase = gpuMultFallback ? 148 : 130;
    const shdGBase = gpuMultFallback ? 166 : 150;
    const shdBBase = gpuMultFallback ? 196 : 184;
    const sunWarmMul = gpuMultFallback ? 5.5 : 4.5;
    const sampleAlb = !hiResComposer && Boolean(albRgb);
    const INV_215 = 1 / 215;
    const maxRayDx = maxRaySteps > 0 ? rayDxInt[maxRaySteps - 1] : 0;
    const maxRayDy = maxRaySteps > 0 ? rayDyInt[maxRaySteps - 1] : 0;
    const bxMinRow = Math.max(0, (oxMin + outOff) >> 3);
    const bxMaxRow = Math.min(blkW - 1, (oxMax + outOff) >> 3);
    for (let iy = oyMin; iy <= oyMax; iy++) {
        const fy = iy + outOff;
        const byBlk = fy >> 3;
        const blkRow = byBlk * blkW;
        const lyInBlk = fy & 7;
        if (filterByDirtyBlk) {
            let rowDirty = false;
            for (let b = bxMinRow; b <= bxMaxRow; b++) {
                if ((blockMask[blkRow + b] & 12) !== 0) {
                    rowDirty = true;
                    break;
                }
            }
            if (!rowDirty)
                continue;
        }
        const row = hBaseOff + fy * hStride;
        const maskRow = fy * hStride; // only used when maskOut != null (where hStride === fullW, hBaseOff === 0)
        const wy = worldY0 + (fy + 0.5) * invScale;
        const vyMacro = (Math.floor(wy * 0.42 + 1e-4) & 511) << 9;
        const vyMid = (Math.floor(wy * 0.98 + 1e-4) & 511) << 9;
        const vyAlb = sampleAlb ? ((Math.floor(wy * invAlbPeriod + 1e-4) & albMask) << albShift) : 0;
        const outRow = iy * outW;
        const imgRow = iy * outStride;
        const shImgRow = iy * shStride;
        const mkImgRow = maskOut ? iy * maskStride : 0;
        const rayYInside = (fy + maxRayDy >= sBoxMinY) && (fy <= sBoxMaxY);
        let fxMacro = _hfPhase512(wxStartSh * 0.42);
        let fxMid = _hfPhase512(wxStartSh * 0.98);
        let fxStrata = _hfPhase512(wxStartSh * 2.4);
        let fxAlb = sampleAlb ? _hfPhaseN(wxStartSh * invAlbPeriod, albSize) : 0;
        for (let ix = oxMin; ix <= oxMax;) {
            const fxStart = ix + outOff;
            const bxBlk = fxStart >> 3;
            const blkIdx = blkRow + bxBlk;
            const rawBlk = blockMask[blkIdx];
            const blkEnd = Math.min(oxMax, (((bxBlk + 1) << 3) - 1) - outOff);
            if (filterByDirtyBlk && (rawBlk & 12) === 0) {
                let nb = bxBlk + 1;
                while (nb <= bxMaxRow && (blockMask[blkRow + nb] & 12) === 0)
                    nb++;
                ix = Math.min(oxMax + 1, (nb << 3) - outOff);
                if (ix <= oxMax) {
                    const wxN = worldX0 + (ix + outOff + 0.5) * invScale;
                    fxMacro = _hfPhase512(wxN * 0.42);
                    fxMid = _hfPhase512(wxN * 0.98);
                    fxStrata = _hfPhase512(wxN * 2.4);
                    if (sampleAlb)
                        fxAlb = _hfPhaseN(wxN * invAlbPeriod, albSize);
                }
                continue;
            }
            // Halo-only block (`bit 8` set, `bit 4` clear): bilinear 2x2 taps from adjacent `bit 4` blocks
            // can ONLY read the 1-texel border facing a `bit 4` neighbor! Skip interior texels for -35% shade cost.
            let haloOnlyEdges = false;
            let haloNeedLeft = false;
            let haloNeedRight = false;
            if (filterByDirtyBlk && (rawBlk & 4) === 0) {
                let needFullRow = false;
                if (lyInBlk === 0 && byBlk > 0) {
                    const upRow = blkRow - blkW;
                    const u0 = bxBlk > 0 ? bxBlk - 1 : 0;
                    const u1 = bxBlk + 1 < blkW ? bxBlk + 1 : blkW - 1;
                    for (let ub = u0; ub <= u1; ub++) {
                        if ((blockMask[upRow + ub] & 4) !== 0) {
                            needFullRow = true;
                            break;
                        }
                    }
                }
                else if (lyInBlk === 7 && byBlk + 1 < blkH) {
                    const dnRow = blkRow + blkW;
                    const d0 = bxBlk > 0 ? bxBlk - 1 : 0;
                    const d1 = bxBlk + 1 < blkW ? bxBlk + 1 : blkW - 1;
                    for (let db = d0; db <= d1; db++) {
                        if ((blockMask[dnRow + db] & 4) !== 0) {
                            needFullRow = true;
                            break;
                        }
                    }
                }
                if (!needFullRow) {
                    haloNeedLeft = bxBlk > 0 && (blockMask[blkIdx - 1] & 4) !== 0;
                    haloNeedRight = bxBlk + 1 < blkW && (blockMask[blkIdx + 1] & 4) !== 0;
                    if (!haloNeedLeft && !haloNeedRight) {
                        ix = blkEnd + 1;
                        if (ix <= oxMax) {
                            const wxN = worldX0 + (ix + outOff + 0.5) * invScale;
                            fxMacro = _hfPhase512(wxN * 0.42);
                            fxMid = _hfPhase512(wxN * 0.98);
                            fxStrata = _hfPhase512(wxN * 2.4);
                            if (sampleAlb)
                                fxAlb = _hfPhaseN(wxN * invAlbPeriod, albSize);
                        }
                        continue;
                    }
                    haloOnlyEdges = true;
                }
            }
            const blkFlags = rawBlk & 3;
            const blkUpMax = blockUpMaxH[blkIdx];
            const blkRayGate = blkUpMax - minRayH;
            const rayBlkInside = rayYInside && (fxStart + maxRayDx >= sBoxMinX) && ((blkEnd + outOff) <= sBoxMaxX);
            if (!hasAnyTint && !maskOut) {
                if (blkFlags === 0) {
                    ix = blkEnd + 1;
                    if (ix <= oxMax) {
                        const wxN = worldX0 + (ix + outOff + 0.5) * invScale;
                        fxMacro = _hfPhase512(wxN * 0.42);
                        fxMid = _hfPhase512(wxN * 0.98);
                        fxStrata = _hfPhase512(wxN * 2.4);
                        if (sampleAlb)
                            fxAlb = _hfPhaseN(wxN * invAlbPeriod, albSize);
                    }
                    continue;
                }
                if (blkFlags === 2) {
                    for (; ix <= blkEnd; ix++) {
                        const fx = ix + outOff;
                        if (haloOnlyEdges) {
                            const lxB = fx & 7;
                            if (!((lxB === 0 && haloNeedLeft) || (lxB === 7 && haloNeedRight)))
                                continue;
                        }
                        const idx = row + fx;
                        const h0 = H[idx];
                        let shadow = 0;
                        if (h0 < blkRayGate) {
                            if (rayBlkInside) {
                                for (let k = 0; k < maxRaySteps; k++) {
                                    const thresh = h0 + rayHStep[k];
                                    if (thresh >= blkUpMax)
                                        break;
                                    const excess = H[idx + rayOff[k]] - thresh;
                                    if (excess > 0) {
                                        let occ = excess * rayInvPen[k];
                                        if (occ > 1)
                                            occ = 1;
                                        occ = occ * occ * (3 - 2 * occ) * rayFade[k];
                                        if (occ > shadow)
                                            shadow = occ;
                                        if (shadow > 0.96)
                                            break;
                                    }
                                }
                            }
                            else {
                                for (let k = 0; k < maxRaySteps; k++) {
                                    const sx = fx + rayDxInt[k];
                                    const sy = fy + rayDyInt[k];
                                    if (sx < sBoxMinX || sy < sBoxMinY)
                                        break;
                                    const thresh = h0 + rayHStep[k];
                                    if (thresh >= blkUpMax)
                                        break;
                                    if (sx > sBoxMaxX || sy > sBoxMaxY)
                                        continue;
                                    const excess = H[idx + rayOff[k]] - thresh;
                                    if (excess > 0) {
                                        let occ = excess * rayInvPen[k];
                                        if (occ > 1)
                                            occ = 1;
                                        occ = occ * occ * (3 - 2 * occ) * rayFade[k];
                                        if (occ > shadow)
                                            shadow = occ;
                                        if (shadow > 0.96)
                                            break;
                                    }
                                }
                            }
                        }
                        if (shadow > 0.015) {
                            hasGroundShadow = true;
                            const sa = shadow * 0.68;
                            const saByte = ((sa > 0.70 ? 0.70 : sa) * 255 + 0.5) | 0;
                            if (useShU32) {
                                shU32[shImgRow + ix] = (saByte << 24) | 0x00361a0e;
                            }
                            else {
                                const shIdx = (shImgRow + ix) << 2;
                                shData[shIdx] = 14;
                                shData[shIdx + 1] = 26;
                                shData[shIdx + 2] = 54;
                                shData[shIdx + 3] = saByte;
                            }
                        }
                    }
                    if (ix <= oxMax) {
                        const wxN = worldX0 + (ix + outOff + 0.5) * invScale;
                        fxMacro = _hfPhase512(wxN * 0.42);
                        fxMid = _hfPhase512(wxN * 0.98);
                        fxStrata = _hfPhase512(wxN * 2.4);
                        if (sampleAlb)
                            fxAlb = _hfPhaseN(wxN * invAlbPeriod, albSize);
                    }
                    continue;
                }
            }
            for (; ix <= blkEnd; ix++, fxMacro += stepMacro, fxMid += stepMid, fxStrata += stepStrata, fxAlb += stepAlb) {
                const fx = ix + outOff;
                if (haloOnlyEdges) {
                    const lxB = fx & 7;
                    if (!((lxB === 0 && haloNeedLeft) || (lxB === 7 && haloNeedRight))) {
                        if (haloNeedRight && lxB < 7) {
                            const jump = Math.min(blkEnd - ix, 7 - lxB) - 1;
                            if (jump > 0) {
                                ix += jump;
                                fxMacro += stepMacro * jump;
                                fxMid += stepMid * jump;
                                fxStrata += stepStrata * jump;
                                if (sampleAlb)
                                    fxAlb += stepAlb * jump;
                            }
                        }
                        else {
                            const jump = blkEnd - ix;
                            if (jump > 0) {
                                ix += jump;
                                fxMacro += stepMacro * jump;
                                fxMid += stepMid * jump;
                                fxStrata += stepStrata * jump;
                                if (sampleAlb)
                                    fxAlb += stepAlb * jump;
                            }
                        }
                        continue;
                    }
                }
                const idx = row + fx;
                const h0 = H[idx];
                if (maskOut) {
                    const mv = maskBuf[maskRow + fx];
                    if (mv > 0) {
                        const mIdx = (mkImgRow + ix) << 2;
                        maskOut[mIdx] = 220;
                        maskOut[mIdx + 1] = 228;
                        maskOut[mIdx + 2] = 238;
                        maskOut[mIdx + 3] = mv;
                    }
                }
                let shadow = 0;
                if (h0 < blkRayGate) {
                    if (rayBlkInside) {
                        for (let k = 0; k < maxRaySteps; k++) {
                            const thresh = h0 + rayHStep[k];
                            if (thresh >= blkUpMax)
                                break;
                            const excess = H[idx + rayOff[k]] - thresh;
                            if (excess > 0) {
                                let occ = excess * rayInvPen[k];
                                if (occ > 1)
                                    occ = 1;
                                occ = occ * occ * (3 - 2 * occ) * rayFade[k];
                                if (occ > shadow)
                                    shadow = occ;
                                if (shadow > 0.96)
                                    break;
                            }
                        }
                    }
                    else {
                        for (let k = 0; k < maxRaySteps; k++) {
                            const sx = fx + rayDxInt[k];
                            const sy = fy + rayDyInt[k];
                            if (sx < sBoxMinX || sy < sBoxMinY)
                                break;
                            const thresh = h0 + rayHStep[k];
                            if (thresh >= blkUpMax)
                                break;
                            if (sx > sBoxMaxX || sy > sBoxMaxY)
                                continue;
                            const excess = H[idx + rayOff[k]] - thresh;
                            if (excess > 0) {
                                let occ = excess * rayInvPen[k];
                                if (occ > 1)
                                    occ = 1;
                                occ = occ * occ * (3 - 2 * occ) * rayFade[k];
                                if (occ > shadow)
                                    shadow = occ;
                                if (shadow > 0.96)
                                    break;
                            }
                        }
                    }
                }
                if (h0 <= 0.03) {
                    if (shadow > 0.015) {
                        hasGroundShadow = true;
                        const sa = shadow * 0.68;
                        const saByte = ((sa > 0.70 ? 0.70 : sa) * 255 + 0.5) | 0;
                        if (useShU32) {
                            shU32[shImgRow + ix] = (saByte << 24) | 0x00361a0e;
                        }
                        else {
                            const shIdx = (shImgRow + ix) << 2;
                            shData[shIdx] = 14;
                            shData[shIdx + 1] = 26;
                            shData[shIdx + 2] = 54;
                            shData[shIdx + 3] = saByte;
                        }
                    }
                    if (!hiResComposer && hasAnyTint && tintA) {
                        const ti = outRow + ix;
                        const ta = tintA[ti];
                        if (ta > 0.04) {
                            const tBoost = ta >= 1 ? 1 : Math.min(1, Math.pow(ta, 0.72));
                            const shDim = 0.82 * (1 - shadow * 0.45);
                            const oIdx = (imgRow + ix) << 2;
                            outData[oIdx] = Math.min(255, tintR[ti] * shDim);
                            outData[oIdx + 1] = Math.min(255, tintG[ti] * shDim);
                            outData[oIdx + 2] = Math.min(255, tintB[ti] * shDim);
                            outData[oIdx + 3] = Math.round(Math.min(0.88, tBoost * 0.86) * 255);
                        }
                    }
                    continue;
                }
                const hL1 = H[idx - r1], hR1 = H[idx + r1];
                const hU1 = H[idx - r1Row], hD1 = H[idx + r1Row];
                let gx = 0, gy = 0, gSq = 0, ndotl = lz, diff = FLAT_DIFF;
                if (hR1 !== hL1 || hD1 !== hU1) {
                    gx = (hR1 - hL1) * halfSlopeOverR1;
                    gy = (hD1 - hU1) * halfSlopeOverR1;
                    gSq = gx * gx + gy * gy;
                    const invLen = 1 / Math.sqrt(gSq + 1.85 + (h0 > 3 ? (h0 - 3) * 0.14 : 0));
                    ndotl = (-gx * lx - gy * ly + lz) * invLen;
                    diff = (ndotl + 0.22) * (1 / 0.94);
                    if (diff < 0)
                        diff = 0;
                    else if (diff > 1)
                        diff = 1;
                    diff = diff * diff * (3 - 2 * diff);
                }
                const kMacro = vyMacro | ((fxMacro | 0) & 511);
                const kMid = vyMid | ((fxMid | 0) & 511);
                const warmShift = uPillow[kMacro];
                const windGrain = uSastrugi[kMid] * 0.72 + uPowder[kMid] * 0.28;
                let creaseAO = 0;
                const avg1 = (hL1 + hR1 + hU1 + hD1) * 0.25;
                if (h0 > 0.72 || avg1 > 0.76) {
                    const avgMid = (H[idx - rMid] + H[idx + rMid] + H[idx - rMidRow] + H[idx + rMidRow]) * 0.25;
                    const avgWide = (H[idx - rWide] + H[idx + rWide] + H[idx - rWideRow] + H[idx + rWideRow]) * 0.25;
                    const occS = avg1 > h0 ? avg1 - h0 : 0;
                    const occM = avgMid > h0 ? avgMid - h0 : 0;
                    const occW = avgWide > h0 ? avgWide - h0 : 0;
                    const multiAO = occS * 0.42 + occM * 0.26 + occW * 0.14;
                    if (multiAO > 0.06)
                        creaseAO = Math.min(0.76, multiAO * 0.38);
                }
                else if (avg1 - h0 > 0.05) {
                    const ao1 = (avg1 - h0) * 0.36;
                    creaseAO = ao1 > 0.34 ? 0.34 : ao1;
                }
                const hNorm = h0 > 19.8 ? 1 : h0 * (1 / 19.8);
                const hCurve = _HF_HCURVE_LUT[(hNorm * 256) | 0];
                const shallowT = h0 <= 0.60 ? 1 : h0 >= 1.45 ? 0 : (1.45 - h0) * (1 / 0.85);
                const driftWaveK = h0 > 0.72 ? Math.min(1, (h0 - 0.72) * 0.42) : 0;
                const waveShade = windGrain * (5.5 + driftWaveK * 10.0);
                const waveR = waveShade * (waveShade < 0 ? 1.06 : 0.95);
                const waveG = waveShade * 0.90;
                const waveB = waveShade * (waveShade < 0 ? 0.64 : 0.78);
                const sunWarmth = ndotl > 0.44 ? (ndotl - 0.44) * sunWarmMul : 0;
                const litR = litRBase + litRScale * hCurve + warmShift * 6.0 + waveR + sunWarmth;
                const litG = litGBase + litGScale * hCurve + warmShift * 3.5 + waveG + sunWarmth * 0.55;
                const litB = litBBase + litBScale * hCurve - warmShift * 1.4 + waveB - sunWarmth * 0.35;
                const shdR = shdRBase + shallowT * 14 - 16 * hNorm + warmShift * 4.0 + waveR * 0.45;
                const shdG = shdGBase + shallowT * 12 - 13 * hNorm + warmShift * 2.2 + waveG * 0.42;
                const shdB = shdBBase + shallowT * 8 - 6 * hNorm - warmShift * 1.8 + waveB * 0.34;
                const sunVis = 1 - shadow * 0.86;
                let lightK = diff * sunVis * (1 - creaseAO * 0.28);
                if (lightK < 0)
                    lightK = 0;
                else if (lightK > 1)
                    lightK = 1;
                let r = shdR + (litR - shdR) * lightK;
                let g = shdG + (litG - shdG) * lightK;
                let b = shdB + (litB - shdB) * lightK;
                if (h0 > 1.4 && lightK > 0.12 && lightK < 0.78) {
                    const sssT = (lightK - 0.12) * (1 / 0.66);
                    const sssBell = 4 * sssT * (1 - sssT);
                    const hSss = (h0 - 1.4) * (1 / 6.5);
                    const sssAmt = sssBell * (hSss > 1 ? 1 : hSss);
                    r -= sssAmt * 7;
                    g += sssAmt * 5;
                    b += sssAmt * 15;
                }
                if (creaseAO > 0.01) {
                    r -= creaseAO * 22;
                    g -= creaseAO * 14;
                    b -= creaseAO * 4;
                }
                if (hiResComposer) {
                    if (h0 < 0.72 && shadow > 0.015) {
                        const eAmp = 0.18 + shallowT * 0.08;
                        const eSpan = 0.22 + shallowT * 0.04;
                        const eDet = (uPillow[kMid] * 0.34 + uSastrugi[kMid] * 0.24 + (uVeil[kMid] - 0.48) * 0.54 + uPowder[kMid] * 0.18) * eAmp;
                        let eA = (h0 + eDet - 0.05) * (1 / eSpan);
                        if (eA < 0)
                            eA = 0;
                        else if (eA > 1)
                            eA = 1;
                        eA = eA * eA * (3 - 2 * eA);
                        if (eA < 0.99) {
                            hasGroundShadow = true;
                            const sa = shadow * 0.68;
                            const saByte = ((sa > 0.70 ? 0.70 : sa) * 255 + 0.5) | 0;
                            if (useShU32) {
                                shU32[shImgRow + ix] = (saByte << 24) | 0x00361a0e;
                            }
                            else {
                                const shIdx = (shImgRow + ix) << 2;
                                shData[shIdx] = 14;
                                shData[shIdx + 1] = 26;
                                shData[shIdx + 2] = 54;
                                shData[shIdx + 3] = saByte;
                            }
                        }
                    }
                    const rb = r < 0 ? 0 : r > 255 ? 255 : (r + 0.5) | 0;
                    const gb = g < 0 ? 0 : g > 255 ? 255 : (g + 0.5) | 0;
                    const bb = b < 0 ? 0 : b > 255 ? 255 : (b + 0.5) | 0;
                    const ab = 1 + ((lightK * 254 + 0.5) | 0);
                    if (useOutU32) {
                        outU32[imgRow + ix] = (ab << 24) | (bb << 16) | (gb << 8) | rb;
                    }
                    else {
                        const oIdx = (imgRow + ix) << 2;
                        outData[oIdx] = rb;
                        outData[oIdx + 1] = gb;
                        outData[oIdx + 2] = bb;
                        outData[oIdx + 3] = ab;
                    }
                    continue;
                }
                const micro0 = (uCrust[kMid] * 3.2 + uGrain[kMid] * 4.8) * (0.45 + 0.55 * lightK);
                r += micro0;
                g += micro0 * 0.96;
                b += micro0 * 0.90;
                if (lightK > 0.56) {
                    const spark = uSparkle[kMid];
                    if (spark > 0.34) {
                        const spBoost = (spark - 0.34) * (lightK - 0.56) * 52;
                        r += spBoost;
                        g += spBoost;
                        b += spBoost * 0.98;
                    }
                }
                if (albRgb) {
                    const ai = (vyAlb | ((fxAlb | 0) & albMask)) * 3;
                    r *= albRgb[ai] * INV_215;
                    g *= albRgb[ai + 1] * INV_215;
                    b *= albRgb[ai + 2] * INV_215;
                }
                if (gpuMultFallback) {
                    if (r > 244)
                        r = 244 + (r - 244) / (1 + (r - 244) * 0.12);
                    if (g > 245)
                        g = 245 + (g - 245) / (1 + (g - 245) * 0.12);
                    if (b > 246)
                        b = 246 + (b - 246) / (1 + (b - 246) * 0.12);
                }
                else {
                    r = r <= 0 ? 0 : (r < 511.5 ? _TONE_LUT_R[(r * 2 + 0.5) | 0] : 202 + (r - 202) / (1 + (r - 202) * 0.07));
                    g = g <= 0 ? 0 : (g < 511.5 ? _TONE_LUT_G[(g * 2 + 0.5) | 0] : 205 + (g - 205) / (1 + (g - 205) * 0.07));
                    b = b <= 0 ? 0 : (b < 511.5 ? _TONE_LUT_B[(b * 2 + 0.5) | 0] : 209 + (b - 209) / (1 + (b - 209) * 0.07));
                }
                let tintSlushA = 0;
                if (hasAnyTint && tintA) {
                    const ti = outRow + ix;
                    const ta = tintA[ti];
                    if (ta > 0.02) {
                        const snLum = Math.max(0.30, Math.min(1.16, (r * 0.299 + g * 0.587 + b * 0.114) * (1 / 212)));
                        const tBoost = ta >= 1 ? 1 : Math.min(1, Math.pow(ta, 0.68) * 1.06);
                        const tR = tintR[ti], tG = tintG[ti], tB = tintB[ti];
                        const absR = r * (0.24 + 0.76 * (tR * (1 / 255)));
                        const absG = g * (0.16 + 0.84 * (tG * (1 / 255)));
                        const absB = b * (0.16 + 0.84 * (tB * (1 / 255)));
                        const lightFactor = 0.22 + 0.78 * snLum;
                        const pigR = tR * lightFactor;
                        const pigG = tG * lightFactor;
                        const pigB = tB * lightFactor;
                        const subW = Math.min(0.95, tBoost * 0.88);
                        const pigW = Math.min(0.90, tBoost * 0.72);
                        const sr = r * (1 - subW) + absR * subW;
                        const sg = g * (1 - subW) + absG * subW;
                        const sb = b * (1 - subW) + absB * subW;
                        r = sr * (1 - pigW) + pigR * pigW;
                        g = sg * (1 - pigW) + pigG * pigW;
                        b = sb * (1 - pigW) + pigB * pigW;
                        tintSlushA = Math.min(0.88, tBoost * 0.90);
                    }
                }
                let edgeA = 1;
                if (h0 < 0.72) {
                    const edgeAmp = 0.18 + shallowT * 0.08;
                    const edgeSpan = 0.22 + shallowT * 0.04;
                    const edgeDetail = (uPillow[kMid] * 0.34 + uSastrugi[kMid] * 0.24 + (uVeil[kMid] - 0.48) * 0.54 + uPowder[kMid] * 0.18) * edgeAmp;
                    edgeA = (h0 + edgeDetail - 0.05) * (1 / edgeSpan);
                    if (edgeA < 0)
                        edgeA = 0;
                    else if (edgeA > 1)
                        edgeA = 1;
                    edgeA = edgeA * edgeA * (3 - 2 * edgeA);
                    edgeA *= 0.84 + 0.16 * (h0 * (1 / 0.72));
                    if (tintSlushA > edgeA && h0 < 0.35) {
                        edgeA = tintSlushA;
                    }
                }
                if (hasBloodPixels && bloodCore && bloodHalo) {
                    const bi = outRow + ix;
                    const hA = bloodHalo[bi];
                    const cA = bloodCore[bi];
                    if (hA > 0.01 || cA > 0.01) {
                        const edgeBloodK = edgeA > 0.02 ? 1 : edgeA * 50;
                        const snLum = Math.max(0.28, Math.min(1.18, (r * 0.299 + g * 0.587 + b * 0.114) * (1 / 212)));
                        const br = bloodR[bi];
                        const bg = bloodG[bi];
                        const bb = bloodB[bi];
                        if (hA > 0.01 && edgeBloodK > 0.02) {
                            const tR = br * (1 / 255), tG = bg * (1 / 255), tB = bb * (1 / 255);
                            const absR = r * (0.18 + 0.82 * tR);
                            const absG = g * (0.06 + 0.94 * tG);
                            const absB = b * (0.06 + 0.94 * tB);
                            const lightFactor = 0.22 + 0.78 * snLum;
                            const hw = Math.min(0.86, hA * 0.78) * edgeBloodK;
                            const pigMix = 0.24;
                            const fr = absR * (1 - pigMix) + (br * lightFactor) * pigMix;
                            const fg = absG * (1 - pigMix) + (bg * lightFactor) * pigMix;
                            const fb = absB * (1 - pigMix) + (bb * lightFactor) * pigMix;
                            r = r * (1 - hw) + fr * hw;
                            g = g * (1 - hw) + fg * hw;
                            b = b * (1 - hw) + fb * hw;
                        }
                        if (cA > 0.01 && edgeBloodK > 0.02) {
                            const cBoost = cA >= 1 ? 1 : Math.min(1, Math.sqrt(cA) * 1.08);
                            const cw = Math.min(0.96, cBoost * 0.94) * edgeBloodK;
                            const depthK = 1 - Math.max(0, cBoost - 0.35) * 0.46;
                            const lightFactor = 0.22 + 0.78 * snLum;
                            const cr = br * depthK * lightFactor;
                            const cg = bg * depthK * lightFactor;
                            const cb = bb * depthK * lightFactor;
                            r = r * (1 - cw) + cr * cw;
                            g = g * (1 - cw) + cg * cw;
                            b = b * (1 - cw) + cb * cw;
                            const bDry = bloodDry[bi];
                            if (bDry < 0.5 && cA > 0.45 && ndotl > 0.50 && sunVis > 0.55) {
                                const spec = (cA - 0.45) * (ndotl - 0.50) * (1 - bDry * 2) * sunVis * 96 * edgeBloodK;
                                r += spec;
                                g += spec * 0.70;
                                b += spec * 0.70;
                            }
                        }
                    }
                }
                if (edgeA < 0.99 && shadow > 0.015) {
                    hasGroundShadow = true;
                    const sa = shadow * 0.68;
                    const saByte = ((sa > 0.70 ? 0.70 : sa) * 255 + 0.5) | 0;
                    if (useShU32) {
                        shU32[shImgRow + ix] = (saByte << 24) | 0x00361a0e;
                    }
                    else {
                        const shIdx = (shImgRow + ix) << 2;
                        shData[shIdx] = 14;
                        shData[shIdx + 1] = 26;
                        shData[shIdx + 2] = 54;
                        shData[shIdx + 3] = saByte;
                    }
                }
                const rb = r < 0 ? 0 : r > 255 ? 255 : (r + 0.5) | 0;
                const gb = g < 0 ? 0 : g > 255 ? 255 : (g + 0.5) | 0;
                const bb = b < 0 ? 0 : b > 255 ? 255 : (b + 0.5) | 0;
                const ab = (edgeA * 255 + 0.5) | 0;
                if (useOutU32) {
                    outU32[imgRow + ix] = (ab << 24) | (bb << 16) | (gb << 8) | rb;
                }
                else {
                    const oIdx = (imgRow + ix) << 2;
                    outData[oIdx] = rb;
                    outData[oIdx + 1] = gb;
                    outData[oIdx + 2] = bb;
                    outData[oIdx + 3] = ab;
                }
            }
        }
    }
    return hasGroundShadow;
}
/**
 * 2-pixel-per-texel unrolled hiRes snow body composer for clean snow (`!hasBloodPixels && !hasAnyTint && bodyScale === 1`).
 * Eliminates `ox0 !== prevOx0` branch misprediction on every pixel and drops all blood/tint live registers.
 */
function _hfComposeFastSpanClean(segX0, segX1, H, hStride, hBaseRow, blockMask, filterByDirtyBlk, fySub7, byBlkRow, outU32, outBaseRow, outNextRow, outW, outOff, bodyU32, imgBRow, bodyDrawX, drawX, hfScale, ty, omy, vyMid1, vy1, vyAlb1, albRgb, albSize, albMask, invAlbPeriod, uPillow, uSastrugi, uPowder, uVeil, uCrust, uGrain, uSparkle) {
    const INV_215 = 1 / 215;
    const INV_254 = 1 / 254;
    let bx = segX0;
    // Align to odd `bx` so each pair `(bx, bx + 1)` shares exact texel `ox0 = (bx + 1) >> 1` with `tx = 0.25` and `0.75`.
    if ((bx & 1) === 0 && bx <= segX1) {
        _hfComposeFastSpan(bx, bx, H, hStride, hBaseRow, blockMask, filterByDirtyBlk, fySub7, byBlkRow, outU32, outBaseRow, outNextRow, outW, outOff, bodyU32, imgBRow, 0, bodyDrawX, drawX, hfScale, ty, omy, vyMid1, vy1, vyAlb1, albRgb, albSize, albMask, invAlbPeriod, false, null, null, null, null, null, null, uPillow, uSastrugi, uPowder, uVeil, uCrust, uGrain, uSparkle);
        bx++;
    }
    const wx0 = bodyDrawX + (bx + 0.5);
    let fxMid1 = _hfPhase512(wx0 * 0.98);
    let ix1 = (_hfPhase512(wx0) | 0) & 511;
    let fxAlb1 = _hfPhaseN(wx0 * invAlbPeriod, albSize);
    let ox0 = (bx + 1) >> 1;
    const maxPairOx = outW - 2;
    for (; bx + 1 <= segX1 && ox0 <= maxPairOx; bx += 2, ox0++, fxMid1 += 1.96, ix1 = (ix1 + 2) & 511, fxAlb1 += invAlbPeriod * 2) {
        if (!filterByDirtyBlk && fySub7) {
            const fx = ox0 + outOff;
            if ((fx & 7) < 7) {
                const bxBlk = fx >> 3;
                if ((blockMask[byBlkRow + bxBlk] & 1) === 0) {
                    const maxOxInBlock = Math.min(maxPairOx, (((bxBlk + 1) << 3) - 2) - outOff);
                    const skipTex = maxOxInBlock - ox0;
                    if (skipTex >= 1) {
                        ox0 += skipTex;
                        bx += skipTex << 1;
                        const wxN = bodyDrawX + (bx + 0.5);
                        fxMid1 = _hfPhase512(wxN * 0.98);
                        ix1 = (_hfPhase512(wxN) | 0) & 511;
                        fxAlb1 = _hfPhaseN(wxN * invAlbPeriod, albSize);
                        continue;
                    }
                }
            }
        }
        const fIdx = hBaseRow + ox0;
        const h00 = H[fIdx], h10 = H[fIdx + 1], h01 = H[fIdx + hStride], h11 = H[fIdx + hStride + 1];
        if (h00 <= 0.03 && h10 <= 0.03 && h01 <= 0.03 && h11 <= 0.03)
            continue;
        const p00 = outU32[outBaseRow + ox0];
        const p10 = outU32[outBaseRow + ox0 + 1];
        const p01 = outU32[outNextRow + ox0];
        const p11 = outU32[outNextRow + ox0 + 1];
        const a00 = p00 >>> 24, a10 = p10 >>> 24, a01 = p01 >>> 24, a11 = p11 >>> 24;
        const r00 = p00 & 255, g00 = (p00 >>> 8) & 255, b00 = (p00 >>> 16) & 255;
        const r10 = p10 & 255, g10 = (p10 >>> 8) & 255, b10 = (p10 >>> 16) & 255;
        const r01 = p01 & 255, g01 = (p01 >>> 8) & 255, b01 = (p01 >>> 16) & 255;
        const r11 = p11 & 255, g11 = (p11 >>> 8) & 255, b11 = (p11 >>> 16) & 255;
        if (a00 > 0 && a10 > 0 && a01 > 0 && a11 > 0) {
            const allDeep = h00 >= 0.72 && h10 >= 0.72 && h01 >= 0.72 && h11 >= 0.72;
            const hL = allDeep ? 1 : (h00 * omy + h01 * ty);
            const hR = allDeep ? 1 : (h10 * omy + h11 * ty);
            const rL = r00 * omy + r01 * ty, rR = r10 * omy + r11 * ty;
            const gL = g00 * omy + g01 * ty, gR = g10 * omy + g11 * ty;
            const bL = b00 * omy + b01 * ty, bR = b10 * omy + b11 * ty;
            const aL = a00 * omy + a01 * ty, aR = a10 * omy + a11 * ty;
            // Pixel 0 (bx, tx = 0.25, omt = 0.75)
            const h0a = allDeep ? 1 : (hL * 0.75 + hR * 0.25);
            if (h0a > 0.03) {
                let r = rL * 0.75 + rR * 0.25;
                let g = gL * 0.75 + gR * 0.25;
                let b = bL * 0.75 + bR * 0.25;
                const lightK = ((aL * 0.75 + aR * 0.25) - 1) * INV_254;
                const kMid = vyMid1 | ((fxMid1 | 0) & 511);
                const k1 = vy1 | ix1;
                const micro = (uCrust[kMid] * 3.2 + uGrain[k1] * 4.8) * (0.45 + 0.55 * lightK);
                r += micro;
                g += micro * 0.96;
                b += micro * 0.90;
                if (lightK > 0.56) {
                    const spark = uSparkle[k1];
                    if (spark > 0.34) {
                        const spBoost = (spark - 0.34) * (lightK - 0.56) * 52;
                        r += spBoost;
                        g += spBoost;
                        b += spBoost * 0.98;
                    }
                }
                const ai = (vyAlb1 | ((fxAlb1 | 0) & albMask)) * 3;
                r *= albRgb[ai] * INV_215;
                g *= albRgb[ai + 1] * INV_215;
                b *= albRgb[ai + 2] * INV_215;
                r = r <= 0 ? 0 : (r < 511.5 ? _TONE_LUT_R[(r * 2 + 0.5) | 0] : 202 + (r - 202) / (1 + (r - 202) * 0.07));
                g = g <= 0 ? 0 : (g < 511.5 ? _TONE_LUT_G[(g * 2 + 0.5) | 0] : 205 + (g - 205) / (1 + (g - 205) * 0.07));
                b = b <= 0 ? 0 : (b < 511.5 ? _TONE_LUT_B[(b * 2 + 0.5) | 0] : 209 + (b - 209) / (1 + (b - 209) * 0.07));
                let ab = 255;
                if (h0a < 0.72) {
                    const shallowT = h0a <= 0.60 ? 1 : (1.45 - h0a) * (1 / 0.85);
                    const edgeAmp = 0.18 + shallowT * 0.08;
                    const edgeSpan = 0.22 + shallowT * 0.04;
                    const edgeDetail = (uPillow[kMid] * 0.34 + uSastrugi[kMid] * 0.24 + (uVeil[kMid] - 0.48) * 0.54 + uPowder[kMid] * 0.18) * edgeAmp;
                    let edgeA = (h0a + edgeDetail - 0.05) * (1 / edgeSpan);
                    if (edgeA < 0)
                        edgeA = 0;
                    else if (edgeA > 1)
                        edgeA = 1;
                    edgeA = edgeA * edgeA * (3 - 2 * edgeA);
                    edgeA *= 0.84 + 0.16 * (h0a * (1 / 0.72));
                    ab = (edgeA * 255 + 0.5) | 0;
                }
                const rb = r < 0 ? 0 : r > 255 ? 255 : (r + 0.5) | 0;
                const gb = g < 0 ? 0 : g > 255 ? 255 : (g + 0.5) | 0;
                const bb = b < 0 ? 0 : b > 255 ? 255 : (b + 0.5) | 0;
                bodyU32[imgBRow + bx] = (ab << 24) | (bb << 16) | (gb << 8) | rb;
            }
            // Pixel 1 (bx + 1, tx = 0.75, omt = 0.25)
            const h0b = allDeep ? 1 : (hL * 0.25 + hR * 0.75);
            if (h0b > 0.03) {
                let r = rL * 0.25 + rR * 0.75;
                let g = gL * 0.25 + gR * 0.75;
                let b = bL * 0.25 + bR * 0.75;
                const lightK = ((aL * 0.25 + aR * 0.75) - 1) * INV_254;
                const kMid = vyMid1 | (((fxMid1 + 0.98) | 0) & 511);
                const k1 = vy1 | ((ix1 + 1) & 511);
                const micro = (uCrust[kMid] * 3.2 + uGrain[k1] * 4.8) * (0.45 + 0.55 * lightK);
                r += micro;
                g += micro * 0.96;
                b += micro * 0.90;
                if (lightK > 0.56) {
                    const spark = uSparkle[k1];
                    if (spark > 0.34) {
                        const spBoost = (spark - 0.34) * (lightK - 0.56) * 52;
                        r += spBoost;
                        g += spBoost;
                        b += spBoost * 0.98;
                    }
                }
                const ai = (vyAlb1 | (((fxAlb1 + invAlbPeriod) | 0) & albMask)) * 3;
                r *= albRgb[ai] * INV_215;
                g *= albRgb[ai + 1] * INV_215;
                b *= albRgb[ai + 2] * INV_215;
                r = r <= 0 ? 0 : (r < 511.5 ? _TONE_LUT_R[(r * 2 + 0.5) | 0] : 202 + (r - 202) / (1 + (r - 202) * 0.07));
                g = g <= 0 ? 0 : (g < 511.5 ? _TONE_LUT_G[(g * 2 + 0.5) | 0] : 205 + (g - 205) / (1 + (g - 205) * 0.07));
                b = b <= 0 ? 0 : (b < 511.5 ? _TONE_LUT_B[(b * 2 + 0.5) | 0] : 209 + (b - 209) / (1 + (b - 209) * 0.07));
                let ab = 255;
                if (h0b < 0.72) {
                    const shallowT = h0b <= 0.60 ? 1 : (1.45 - h0b) * (1 / 0.85);
                    const edgeAmp = 0.18 + shallowT * 0.08;
                    const edgeSpan = 0.22 + shallowT * 0.04;
                    const edgeDetail = (uPillow[kMid] * 0.34 + uSastrugi[kMid] * 0.24 + (uVeil[kMid] - 0.48) * 0.54 + uPowder[kMid] * 0.18) * edgeAmp;
                    let edgeA = (h0b + edgeDetail - 0.05) * (1 / edgeSpan);
                    if (edgeA < 0)
                        edgeA = 0;
                    else if (edgeA > 1)
                        edgeA = 1;
                    edgeA = edgeA * edgeA * (3 - 2 * edgeA);
                    edgeA *= 0.84 + 0.16 * (h0b * (1 / 0.72));
                    ab = (edgeA * 255 + 0.5) | 0;
                }
                const rb = r < 0 ? 0 : r > 255 ? 255 : (r + 0.5) | 0;
                const gb = g < 0 ? 0 : g > 255 ? 255 : (g + 0.5) | 0;
                const bb = b < 0 ? 0 : b > 255 ? 255 : (b + 0.5) | 0;
                bodyU32[imgBRow + bx + 1] = (ab << 24) | (bb << 16) | (gb << 8) | rb;
            }
            continue;
        }
        // Shallow / edge texel: delegate exact 2-pixel pair to `_hfComposeFastSpan`
        _hfComposeFastSpan(bx, bx + 1, H, hStride, hBaseRow, blockMask, filterByDirtyBlk, fySub7, byBlkRow, outU32, outBaseRow, outNextRow, outW, outOff, bodyU32, imgBRow, 0, bodyDrawX, drawX, hfScale, ty, omy, vyMid1, vy1, vyAlb1, albRgb, albSize, albMask, invAlbPeriod, false, null, null, null, null, null, null, uPillow, uSastrugi, uPowder, uVeil, uCrust, uGrain, uSparkle);
    }
    if (bx <= segX1) {
        _hfComposeFastSpan(bx, segX1, H, hStride, hBaseRow, blockMask, filterByDirtyBlk, fySub7, byBlkRow, outU32, outBaseRow, outNextRow, outW, outOff, bodyU32, imgBRow, 0, bodyDrawX, drawX, hfScale, ty, omy, vyMid1, vy1, vyAlb1, albRgb, albSize, albMask, invAlbPeriod, false, null, null, null, null, null, null, uPillow, uSastrugi, uPowder, uVeil, uCrust, uGrain, uSparkle);
    }
}
/**
 * 2-pixel-per-texel unrolled hiRes composer for snow with blood (`hasBloodPixels && !hasAnyTint && bodyScale === 1 && bodyDrawX === drawX`).
 * Shares texel fetch & Y-preinterpolation across each `(bx, bx + 1)` pair (`tx = 0.25 / 0.75`) and fast-skips blood shading on clean pixels.
 */
function _hfComposeFastSpanBlood(segX0, segX1, H, hStride, hBaseRow, blockMask, filterByDirtyBlk, fySub7, byBlkRow, outU32, outBaseRow, outNextRow, outW, outOff, bodyU32, imgBRow, bRow, bodyDrawX, drawX, hfScale, ty, omy, vyMid1, vy1, vyAlb1, albRgb, albSize, albMask, invAlbPeriod, bloodR, bloodG, bloodB, bloodCore, bloodHalo, bloodDry, uPillow, uSastrugi, uPowder, uVeil, uCrust, uGrain, uSparkle) {
    const INV_215 = 1 / 215;
    const INV_254 = 1 / 254;
    let bx = segX0;
    if ((bx & 1) === 0 && bx <= segX1) {
        _hfComposeFastSpan(bx, bx, H, hStride, hBaseRow, blockMask, filterByDirtyBlk, fySub7, byBlkRow, outU32, outBaseRow, outNextRow, outW, outOff, bodyU32, imgBRow, bRow, bodyDrawX, drawX, hfScale, ty, omy, vyMid1, vy1, vyAlb1, albRgb, albSize, albMask, invAlbPeriod, true, bloodR, bloodG, bloodB, bloodCore, bloodHalo, bloodDry, uPillow, uSastrugi, uPowder, uVeil, uCrust, uGrain, uSparkle);
        bx++;
    }
    const wx0 = bodyDrawX + (bx + 0.5);
    let fxMid1 = _hfPhase512(wx0 * 0.98);
    let ix1 = (_hfPhase512(wx0) | 0) & 511;
    let fxAlb1 = _hfPhaseN(wx0 * invAlbPeriod, albSize);
    let ox0 = (bx + 1) >> 1;
    const maxPairOx = outW - 2;
    for (; bx + 1 <= segX1 && ox0 <= maxPairOx; bx += 2, ox0++, fxMid1 += 1.96, ix1 = (ix1 + 2) & 511, fxAlb1 += invAlbPeriod * 2) {
        if (!filterByDirtyBlk && fySub7) {
            const fx = ox0 + outOff;
            if ((fx & 7) < 7) {
                const bxBlk = fx >> 3;
                if ((blockMask[byBlkRow + bxBlk] & 1) === 0) {
                    const maxOxInBlock = Math.min(maxPairOx, (((bxBlk + 1) << 3) - 2) - outOff);
                    const skipTex = maxOxInBlock - ox0;
                    if (skipTex >= 1) {
                        ox0 += skipTex;
                        bx += skipTex << 1;
                        const wxN = bodyDrawX + (bx + 0.5);
                        fxMid1 = _hfPhase512(wxN * 0.98);
                        ix1 = (_hfPhase512(wxN) | 0) & 511;
                        fxAlb1 = _hfPhaseN(wxN * invAlbPeriod, albSize);
                        continue;
                    }
                }
            }
        }
        const fIdx = hBaseRow + ox0;
        const h00 = H[fIdx], h10 = H[fIdx + 1], h01 = H[fIdx + hStride], h11 = H[fIdx + hStride + 1];
        if (h00 <= 0.03 && h10 <= 0.03 && h01 <= 0.03 && h11 <= 0.03)
            continue;
        const p00 = outU32[outBaseRow + ox0];
        const p10 = outU32[outBaseRow + ox0 + 1];
        const p01 = outU32[outNextRow + ox0];
        const p11 = outU32[outNextRow + ox0 + 1];
        const a00 = p00 >>> 24, a10 = p10 >>> 24, a01 = p01 >>> 24, a11 = p11 >>> 24;
        const r00 = p00 & 255, g00 = (p00 >>> 8) & 255, b00 = (p00 >>> 16) & 255;
        const r10 = p10 & 255, g10 = (p10 >>> 8) & 255, b10 = (p10 >>> 16) & 255;
        const r01 = p01 & 255, g01 = (p01 >>> 8) & 255, b01 = (p01 >>> 16) & 255;
        const r11 = p11 & 255, g11 = (p11 >>> 8) & 255, b11 = (p11 >>> 16) & 255;
        if (a00 > 0 && a10 > 0 && a01 > 0 && a11 > 0) {
            const allDeep = h00 >= 0.72 && h10 >= 0.72 && h01 >= 0.72 && h11 >= 0.72;
            const hL = allDeep ? 1 : (h00 * omy + h01 * ty);
            const hR = allDeep ? 1 : (h10 * omy + h11 * ty);
            const rL = r00 * omy + r01 * ty, rR = r10 * omy + r11 * ty;
            const gL = g00 * omy + g01 * ty, gR = g10 * omy + g11 * ty;
            const bL = b00 * omy + b01 * ty, bR = b10 * omy + b11 * ty;
            const aL = a00 * omy + a01 * ty, aR = a10 * omy + a11 * ty;
            // Pixel 0 (bx, tx = 0.25, omt = 0.75)
            const h0a = allDeep ? 1 : (hL * 0.75 + hR * 0.25);
            if (h0a > 0.03) {
                let r = rL * 0.75 + rR * 0.25;
                let g = gL * 0.75 + gR * 0.25;
                let b = bL * 0.75 + bR * 0.25;
                const lightK = ((aL * 0.75 + aR * 0.25) - 1) * INV_254;
                const kMid = vyMid1 | ((fxMid1 | 0) & 511);
                const k1 = vy1 | ix1;
                const micro = (uCrust[kMid] * 3.2 + uGrain[k1] * 4.8) * (0.45 + 0.55 * lightK);
                r += micro;
                g += micro * 0.96;
                b += micro * 0.90;
                if (lightK > 0.56) {
                    const spark = uSparkle[k1];
                    if (spark > 0.34) {
                        const spBoost = (spark - 0.34) * (lightK - 0.56) * 52;
                        r += spBoost;
                        g += spBoost;
                        b += spBoost * 0.98;
                    }
                }
                const ai = (vyAlb1 | ((fxAlb1 | 0) & albMask)) * 3;
                r *= albRgb[ai] * INV_215;
                g *= albRgb[ai + 1] * INV_215;
                b *= albRgb[ai + 2] * INV_215;
                r = r <= 0 ? 0 : (r < 511.5 ? _TONE_LUT_R[(r * 2 + 0.5) | 0] : 202 + (r - 202) / (1 + (r - 202) * 0.07));
                g = g <= 0 ? 0 : (g < 511.5 ? _TONE_LUT_G[(g * 2 + 0.5) | 0] : 205 + (g - 205) / (1 + (g - 205) * 0.07));
                b = b <= 0 ? 0 : (b < 511.5 ? _TONE_LUT_B[(b * 2 + 0.5) | 0] : 209 + (b - 209) / (1 + (b - 209) * 0.07));
                let edgeA = 1;
                if (h0a < 0.72) {
                    const shallowT = h0a <= 0.60 ? 1 : (1.45 - h0a) * (1 / 0.85);
                    const edgeAmp = 0.18 + shallowT * 0.08;
                    const edgeSpan = 0.22 + shallowT * 0.04;
                    const edgeDetail = (uPillow[kMid] * 0.34 + uSastrugi[kMid] * 0.24 + (uVeil[kMid] - 0.48) * 0.54 + uPowder[kMid] * 0.18) * edgeAmp;
                    edgeA = (h0a + edgeDetail - 0.05) * (1 / edgeSpan);
                    if (edgeA < 0)
                        edgeA = 0;
                    else if (edgeA > 1)
                        edgeA = 1;
                    edgeA = edgeA * edgeA * (3 - 2 * edgeA);
                    edgeA *= 0.84 + 0.16 * (h0a * (1 / 0.72));
                }
                const bi = bRow + bx;
                const hA = bloodHalo[bi];
                const cA = bloodCore[bi];
                if (hA > 0.01 || cA > 0.01) {
                    const edgeBloodK = edgeA > 0.02 ? 1 : edgeA * 50;
                    if (edgeBloodK > 0.02) {
                        const snLum = Math.max(0.28, Math.min(1.18, (r * 0.299 + g * 0.587 + b * 0.114) * (1 / 212)));
                        const br = bloodR[bi], bg = bloodG[bi], bb2 = bloodB[bi];
                        const lightFactor = 0.22 + 0.78 * snLum;
                        if (hA > 0.01) {
                            const tR = br * (1 / 255), tG = bg * (1 / 255), tB = bb2 * (1 / 255);
                            const absR = r * (0.18 + 0.82 * tR);
                            const absG = g * (0.06 + 0.94 * tG);
                            const absB = b * (0.06 + 0.94 * tB);
                            const hw = Math.min(0.86, hA * 0.78) * edgeBloodK;
                            const fr = absR * 0.76 + (br * lightFactor) * 0.24;
                            const fg = absG * 0.76 + (bg * lightFactor) * 0.24;
                            const fb = absB * 0.76 + (bb2 * lightFactor) * 0.24;
                            r = r * (1 - hw) + fr * hw;
                            g = g * (1 - hw) + fg * hw;
                            b = b * (1 - hw) + fb * hw;
                        }
                        if (cA > 0.01) {
                            const cBoost = cA >= 1 ? 1 : Math.min(1, Math.sqrt(cA) * 1.08);
                            const cw = Math.min(0.96, cBoost * 0.94) * edgeBloodK;
                            const depthK = 1 - Math.max(0, cBoost - 0.35) * 0.46;
                            r = r * (1 - cw) + (br * depthK * lightFactor) * cw;
                            g = g * (1 - cw) + (bg * depthK * lightFactor) * cw;
                            b = b * (1 - cw) + (bb2 * depthK * lightFactor) * cw;
                            const bDry = bloodDry[bi];
                            if (bDry < 0.5 && cA > 0.45 && lightK > 0.55) {
                                const spec = (cA - 0.45) * (lightK - 0.55) * (1 - bDry * 2) * 86 * edgeBloodK;
                                r += spec;
                                g += spec * 0.70;
                                b += spec * 0.70;
                            }
                        }
                    }
                }
                const rb = r < 0 ? 0 : r > 255 ? 255 : (r + 0.5) | 0;
                const gb = g < 0 ? 0 : g > 255 ? 255 : (g + 0.5) | 0;
                const bb = b < 0 ? 0 : b > 255 ? 255 : (b + 0.5) | 0;
                const ab = allDeep ? 255 : ((edgeA * 255 + 0.5) | 0);
                bodyU32[imgBRow + bx] = (ab << 24) | (bb << 16) | (gb << 8) | rb;
            }
            // Pixel 1 (bx + 1, tx = 0.75, omt = 0.25)
            const h0b = allDeep ? 1 : (hL * 0.25 + hR * 0.75);
            if (h0b > 0.03) {
                let r = rL * 0.25 + rR * 0.75;
                let g = gL * 0.25 + gR * 0.75;
                let b = bL * 0.25 + bR * 0.75;
                const lightK = ((aL * 0.25 + aR * 0.75) - 1) * INV_254;
                const kMid = vyMid1 | (((fxMid1 + 0.98) | 0) & 511);
                const k1 = vy1 | ((ix1 + 1) & 511);
                const micro = (uCrust[kMid] * 3.2 + uGrain[k1] * 4.8) * (0.45 + 0.55 * lightK);
                r += micro;
                g += micro * 0.96;
                b += micro * 0.90;
                if (lightK > 0.56) {
                    const spark = uSparkle[k1];
                    if (spark > 0.34) {
                        const spBoost = (spark - 0.34) * (lightK - 0.56) * 52;
                        r += spBoost;
                        g += spBoost;
                        b += spBoost * 0.98;
                    }
                }
                const ai = (vyAlb1 | (((fxAlb1 + invAlbPeriod) | 0) & albMask)) * 3;
                r *= albRgb[ai] * INV_215;
                g *= albRgb[ai + 1] * INV_215;
                b *= albRgb[ai + 2] * INV_215;
                r = r <= 0 ? 0 : (r < 511.5 ? _TONE_LUT_R[(r * 2 + 0.5) | 0] : 202 + (r - 202) / (1 + (r - 202) * 0.07));
                g = g <= 0 ? 0 : (g < 511.5 ? _TONE_LUT_G[(g * 2 + 0.5) | 0] : 205 + (g - 205) / (1 + (g - 205) * 0.07));
                b = b <= 0 ? 0 : (b < 511.5 ? _TONE_LUT_B[(b * 2 + 0.5) | 0] : 209 + (b - 209) / (1 + (b - 209) * 0.07));
                let edgeA = 1;
                if (h0b < 0.72) {
                    const shallowT = h0b <= 0.60 ? 1 : (1.45 - h0b) * (1 / 0.85);
                    const edgeAmp = 0.18 + shallowT * 0.08;
                    const edgeSpan = 0.22 + shallowT * 0.04;
                    const edgeDetail = (uPillow[kMid] * 0.34 + uSastrugi[kMid] * 0.24 + (uVeil[kMid] - 0.48) * 0.54 + uPowder[kMid] * 0.18) * edgeAmp;
                    edgeA = (h0b + edgeDetail - 0.05) * (1 / edgeSpan);
                    if (edgeA < 0)
                        edgeA = 0;
                    else if (edgeA > 1)
                        edgeA = 1;
                    edgeA = edgeA * edgeA * (3 - 2 * edgeA);
                    edgeA *= 0.84 + 0.16 * (h0b * (1 / 0.72));
                }
                const bi = bRow + bx + 1;
                const hA = bloodHalo[bi];
                const cA = bloodCore[bi];
                if (hA > 0.01 || cA > 0.01) {
                    const edgeBloodK = edgeA > 0.02 ? 1 : edgeA * 50;
                    if (edgeBloodK > 0.02) {
                        const snLum = Math.max(0.28, Math.min(1.18, (r * 0.299 + g * 0.587 + b * 0.114) * (1 / 212)));
                        const br = bloodR[bi], bg = bloodG[bi], bb2 = bloodB[bi];
                        const lightFactor = 0.22 + 0.78 * snLum;
                        if (hA > 0.01) {
                            const tR = br * (1 / 255), tG = bg * (1 / 255), tB = bb2 * (1 / 255);
                            const absR = r * (0.18 + 0.82 * tR);
                            const absG = g * (0.06 + 0.94 * tG);
                            const absB = b * (0.06 + 0.94 * tB);
                            const hw = Math.min(0.86, hA * 0.78) * edgeBloodK;
                            const fr = absR * 0.76 + (br * lightFactor) * 0.24;
                            const fg = absG * 0.76 + (bg * lightFactor) * 0.24;
                            const fb = absB * 0.76 + (bb2 * lightFactor) * 0.24;
                            r = r * (1 - hw) + fr * hw;
                            g = g * (1 - hw) + fg * hw;
                            b = b * (1 - hw) + fb * hw;
                        }
                        if (cA > 0.01) {
                            const cBoost = cA >= 1 ? 1 : Math.min(1, Math.sqrt(cA) * 1.08);
                            const cw = Math.min(0.96, cBoost * 0.94) * edgeBloodK;
                            const depthK = 1 - Math.max(0, cBoost - 0.35) * 0.46;
                            r = r * (1 - cw) + (br * depthK * lightFactor) * cw;
                            g = g * (1 - cw) + (bg * depthK * lightFactor) * cw;
                            b = b * (1 - cw) + (bb2 * depthK * lightFactor) * cw;
                            const bDry = bloodDry[bi];
                            if (bDry < 0.5 && cA > 0.45 && lightK > 0.55) {
                                const spec = (cA - 0.45) * (lightK - 0.55) * (1 - bDry * 2) * 86 * edgeBloodK;
                                r += spec;
                                g += spec * 0.70;
                                b += spec * 0.70;
                            }
                        }
                    }
                }
                const rb = r < 0 ? 0 : r > 255 ? 255 : (r + 0.5) | 0;
                const gb = g < 0 ? 0 : g > 255 ? 255 : (g + 0.5) | 0;
                const bb = b < 0 ? 0 : b > 255 ? 255 : (b + 0.5) | 0;
                const ab = allDeep ? 255 : ((edgeA * 255 + 0.5) | 0);
                bodyU32[imgBRow + bx + 1] = (ab << 24) | (bb << 16) | (gb << 8) | rb;
            }
            continue;
        }
        _hfComposeFastSpan(bx, bx + 1, H, hStride, hBaseRow, blockMask, filterByDirtyBlk, fySub7, byBlkRow, outU32, outBaseRow, outNextRow, outW, outOff, bodyU32, imgBRow, bRow, bodyDrawX, drawX, hfScale, ty, omy, vyMid1, vy1, vyAlb1, albRgb, albSize, albMask, invAlbPeriod, true, bloodR, bloodG, bloodB, bloodCore, bloodHalo, bloodDry, uPillow, uSastrugi, uPowder, uVeil, uCrust, uGrain, uSparkle);
    }
    if (bx <= segX1) {
        _hfComposeFastSpan(bx, segX1, H, hStride, hBaseRow, blockMask, filterByDirtyBlk, fySub7, byBlkRow, outU32, outBaseRow, outNextRow, outW, outOff, bodyU32, imgBRow, bRow, bodyDrawX, drawX, hfScale, ty, omy, vyMid1, vy1, vyAlb1, albRgb, albSize, albMask, invAlbPeriod, true, bloodR, bloodG, bloodB, bloodCore, bloodHalo, bloodDry, uPillow, uSastrugi, uPowder, uVeil, uCrust, uGrain, uSparkle);
    }
}
/**
 * Compact, register-resident hiRes snow body composer for a horizontal span at `bodyScale === 1`
 * without tint (`!hasAnyTint && _IS_LITTLE_ENDIAN && outU32 && bodyU32`).
 * Reads 4 packed Uint32s from `outU32` instead of 16 byte loads and skips `h0`/`edgeA` on all
 * deep-interior pixels (`h00..h11 >= 0.72`) while remaining bit-exact (`maxDiff = 0`).
 */
function _hfComposeFastSpan(segX0, segX1, H, hStride, hBaseRow, blockMask, filterByDirtyBlk, fySub7, byBlkRow, outU32, outBaseRow, outNextRow, outW, outOff, bodyU32, imgBRow, bRow, bodyDrawX, drawX, hfScale, ty, omy, vyMid1, vy1, vyAlb1, albRgb, albSize, albMask, invAlbPeriod, hasBloodPixels, bloodR, bloodG, bloodB, bloodCore, bloodHalo, bloodDry, uPillow, uSastrugi, uPowder, uVeil, uCrust, uGrain, uSparkle) {
    const INV_215 = 1 / 215;
    const INV_254 = 1 / 254;
    const wxSeg0 = bodyDrawX + (segX0 + 0.5);
    let fxMid1 = _hfPhase512(wxSeg0 * 0.98);
    let ix1 = (_hfPhase512(wxSeg0) | 0) & 511;
    let fxAlb1 = _hfPhaseN(wxSeg0 * invAlbPeriod, albSize);
    let oxCont = 0.5 + (wxSeg0 - drawX) * hfScale;
    let prevOx0 = -1;
    let hL = 0, hR = 0;
    let allLowH = true;
    let allDeep = false;
    let allOpaque4 = false;
    let rL = 0, rR = 0, gL = 0, gR = 0, bL = 0, bR = 0, aL = 0, aR = 0;
    let r00 = 0, g00 = 0, b00 = 0, a00 = 0;
    let r10 = 0, g10 = 0, b10 = 0, a10 = 0;
    let r01 = 0, g01 = 0, b01 = 0, a01 = 0;
    let r11 = 0, g11 = 0, b11 = 0, a11 = 0;
    for (let bx = segX0; bx <= segX1; bx++, fxMid1 += 0.98, ix1 = (ix1 + 1) & 511, fxAlb1 += invAlbPeriod, oxCont += 0.5) {
        const oxRaw = oxCont < 0 ? 0 : (oxCont | 0);
        const ox0 = oxRaw >= outW - 1 ? outW - 2 : oxRaw;
        if (ox0 !== prevOx0) {
            if (!filterByDirtyBlk && fySub7 && oxRaw < outW - 1) {
                const fx = ox0 + outOff;
                if ((fx & 7) < 7) {
                    const bxBlk = fx >> 3;
                    if ((blockMask[byBlkRow + bxBlk] & 1) === 0) {
                        const maxOxInBlock = Math.min(outW - 2, (((bxBlk + 1) << 3) - 2) - outOff);
                        const jump = Math.min(segX1 - bx, Math.floor((maxOxInBlock - oxCont) * 2));
                        if (jump >= 2) {
                            bx += jump;
                            const wxN = bodyDrawX + (bx + 0.5);
                            fxMid1 = _hfPhase512(wxN * 0.98);
                            ix1 = (_hfPhase512(wxN) | 0) & 511;
                            fxAlb1 = _hfPhaseN(wxN * invAlbPeriod, albSize);
                            oxCont = 0.5 + (wxN - drawX) * hfScale;
                            prevOx0 = -1;
                            continue;
                        }
                    }
                }
            }
            prevOx0 = ox0;
            const fIdx = hBaseRow + ox0;
            const h00 = H[fIdx], h10 = H[fIdx + 1], h01 = H[fIdx + hStride], h11 = H[fIdx + hStride + 1];
            allLowH = (h00 <= 0.03 && h10 <= 0.03 && h01 <= 0.03 && h11 <= 0.03);
            if (!allLowH) {
                allDeep = (h00 >= 0.72 && h10 >= 0.72 && h01 >= 0.72 && h11 >= 0.72);
                if (!allDeep) {
                    hL = h00 * omy + h01 * ty;
                    hR = h10 * omy + h11 * ty;
                }
                const p00 = outU32[outBaseRow + ox0];
                const p10 = outU32[outBaseRow + ox0 + 1];
                const p01 = outU32[outNextRow + ox0];
                const p11 = outU32[outNextRow + ox0 + 1];
                a00 = p00 >>> 24;
                a10 = p10 >>> 24;
                a01 = p01 >>> 24;
                a11 = p11 >>> 24;
                r00 = p00 & 255;
                g00 = (p00 >>> 8) & 255;
                b00 = (p00 >>> 16) & 255;
                r10 = p10 & 255;
                g10 = (p10 >>> 8) & 255;
                b10 = (p10 >>> 16) & 255;
                r01 = p01 & 255;
                g01 = (p01 >>> 8) & 255;
                b01 = (p01 >>> 16) & 255;
                r11 = p11 & 255;
                g11 = (p11 >>> 8) & 255;
                b11 = (p11 >>> 16) & 255;
                allOpaque4 = (a00 > 0 && a10 > 0 && a01 > 0 && a11 > 0);
                if (allOpaque4) {
                    rL = r00 * omy + r01 * ty;
                    rR = r10 * omy + r11 * ty;
                    gL = g00 * omy + g01 * ty;
                    gR = g10 * omy + g11 * ty;
                    bL = b00 * omy + b01 * ty;
                    bR = b10 * omy + b11 * ty;
                    aL = a00 * omy + a01 * ty;
                    aR = a10 * omy + a11 * ty;
                }
            }
        }
        if (allLowH)
            continue;
        const tx = oxCont - ox0;
        const omt = 1 - tx;
        let h0 = 1;
        if (!allDeep) {
            h0 = hL * omt + hR * tx;
            if (h0 <= 0.03)
                continue;
        }
        let r, g, b, lightK;
        if (allOpaque4) {
            r = rL * omt + rR * tx;
            g = gL * omt + gR * tx;
            b = bL * omt + bR * tx;
            lightK = ((aL * omt + aR * tx) - 1) * INV_254;
        }
        else {
            const w00 = a00 > 0 ? omt * omy : 0;
            const w10 = a10 > 0 ? tx * omy : 0;
            const w01 = a01 > 0 ? omt * ty : 0;
            const w11 = a11 > 0 ? tx * ty : 0;
            const wSum = w00 + w10 + w01 + w11;
            if (wSum <= 0.0001)
                continue;
            const invW = 1 / wSum;
            r = (r00 * w00 + r10 * w10 + r01 * w01 + r11 * w11) * invW;
            g = (g00 * w00 + g10 * w10 + g01 * w01 + g11 * w11) * invW;
            b = (b00 * w00 + b10 * w10 + b01 * w01 + b11 * w11) * invW;
            lightK = ((a00 * w00 + a10 * w10 + a01 * w01 + a11 * w11) * invW - 1) * INV_254;
        }
        const kMid1 = vyMid1 | ((fxMid1 | 0) & 511);
        const k1 = vy1 | ix1;
        const micro = (uCrust[kMid1] * 3.2 + uGrain[k1] * 4.8) * (0.45 + 0.55 * lightK);
        r += micro;
        g += micro * 0.96;
        b += micro * 0.90;
        if (lightK > 0.56) {
            const spark = uSparkle[k1];
            if (spark > 0.34) {
                const spBoost = (spark - 0.34) * (lightK - 0.56) * 52;
                r += spBoost;
                g += spBoost;
                b += spBoost * 0.98;
            }
        }
        const ai = (vyAlb1 | ((fxAlb1 | 0) & albMask)) * 3;
        r *= albRgb[ai] * INV_215;
        g *= albRgb[ai + 1] * INV_215;
        b *= albRgb[ai + 2] * INV_215;
        r = r <= 0 ? 0 : (r < 511.5 ? _TONE_LUT_R[(r * 2 + 0.5) | 0] : 202 + (r - 202) / (1 + (r - 202) * 0.07));
        g = g <= 0 ? 0 : (g < 511.5 ? _TONE_LUT_G[(g * 2 + 0.5) | 0] : 205 + (g - 205) / (1 + (g - 205) * 0.07));
        b = b <= 0 ? 0 : (b < 511.5 ? _TONE_LUT_B[(b * 2 + 0.5) | 0] : 209 + (b - 209) / (1 + (b - 209) * 0.07));
        let edgeA = 1;
        if (!allDeep && h0 < 0.72) {
            const shallowT = h0 <= 0.60 ? 1 : (1.45 - h0) * (1 / 0.85);
            const edgeAmp = 0.18 + shallowT * 0.08;
            const edgeSpan = 0.22 + shallowT * 0.04;
            const edgeDetail = (uPillow[kMid1] * 0.34 + uSastrugi[kMid1] * 0.24 + (uVeil[kMid1] - 0.48) * 0.54 + uPowder[kMid1] * 0.18) * edgeAmp;
            edgeA = (h0 + edgeDetail - 0.05) * (1 / edgeSpan);
            if (edgeA < 0)
                edgeA = 0;
            else if (edgeA > 1)
                edgeA = 1;
            edgeA = edgeA * edgeA * (3 - 2 * edgeA);
            edgeA *= 0.84 + 0.16 * (h0 * (1 / 0.72));
        }
        if (hasBloodPixels && bloodCore && bloodHalo) {
            const bi = bRow + bx;
            const hA = bloodHalo[bi];
            const cA = bloodCore[bi];
            if (hA > 0.01 || cA > 0.01) {
                const edgeBloodK = edgeA > 0.02 ? 1 : edgeA * 50;
                const snLum = Math.max(0.28, Math.min(1.18, (r * 0.299 + g * 0.587 + b * 0.114) * (1 / 212)));
                const br = bloodR[bi];
                const bg = bloodG[bi];
                const bb2 = bloodB[bi];
                if (hA > 0.01 && edgeBloodK > 0.02) {
                    const tR = br * (1 / 255), tG = bg * (1 / 255), tB = bb2 * (1 / 255);
                    const absR = r * (0.18 + 0.82 * tR);
                    const absG = g * (0.06 + 0.94 * tG);
                    const absB = b * (0.06 + 0.94 * tB);
                    const lightFactor = 0.22 + 0.78 * snLum;
                    const hw = Math.min(0.86, hA * 0.78) * edgeBloodK;
                    const fr = absR * 0.76 + (br * lightFactor) * 0.24;
                    const fg = absG * 0.76 + (bg * lightFactor) * 0.24;
                    const fb = absB * 0.76 + (bb2 * lightFactor) * 0.24;
                    r = r * (1 - hw) + fr * hw;
                    g = g * (1 - hw) + fg * hw;
                    b = b * (1 - hw) + fb * hw;
                }
                if (cA > 0.01 && edgeBloodK > 0.02) {
                    const cBoost = cA >= 1 ? 1 : Math.min(1, Math.sqrt(cA) * 1.08);
                    const cw = Math.min(0.96, cBoost * 0.94) * edgeBloodK;
                    const depthK = 1 - Math.max(0, cBoost - 0.35) * 0.46;
                    const lightFactor = 0.22 + 0.78 * snLum;
                    r = r * (1 - cw) + (br * depthK * lightFactor) * cw;
                    g = g * (1 - cw) + (bg * depthK * lightFactor) * cw;
                    b = b * (1 - cw) + (bb2 * depthK * lightFactor) * cw;
                    const bDry = bloodDry[bi];
                    if (bDry < 0.5 && cA > 0.45 && lightK > 0.55) {
                        const spec = (cA - 0.45) * (lightK - 0.55) * (1 - bDry * 2) * 86 * edgeBloodK;
                        r += spec;
                        g += spec * 0.70;
                        b += spec * 0.70;
                    }
                }
            }
        }
        const rb = r < 0 ? 0 : r > 255 ? 255 : (r + 0.5) | 0;
        const gb = g < 0 ? 0 : g > 255 ? 255 : (g + 0.5) | 0;
        const bb = b < 0 ? 0 : b > 255 ? 255 : (b + 0.5) | 0;
        const ab = allDeep ? 255 : ((edgeA * 255 + 0.5) | 0);
        bodyU32[imgBRow + bx] = (ab << 24) | (bb << 16) | (gb << 8) | rb;
    }
}
function _hfComposeTintedPixel(px, ox0, tx, fMid, i1, fAlb, H, hStride, hBaseRow, outU32, outBaseRow, outNextRow, bodyData, bodyU32, imgBRow, bRow, tintBaseRow, ty, omy, vyMid1, vy1, vyAlb1, albRgb, albMask, tintR, tintG, tintB, tintA, hasBloodPixels, bloodR, bloodG, bloodB, bloodCore, bloodHalo, bloodDry, uPillow, uSastrugi, uPowder, uVeil, uCrust, uGrain, uSparkle) {
    const INV_215 = 1 / 215;
    const INV_254 = 1 / 254;
    const fIdx = hBaseRow + ox0;
    const h00 = H[fIdx], h10 = H[fIdx + 1], h01 = H[fIdx + hStride], h11 = H[fIdx + hStride + 1];
    const ti = tintBaseRow + ox0;
    if (h00 <= 0.03 && h10 <= 0.03 && h01 <= 0.03 && h11 <= 0.03) {
        const ta = tintA[ti];
        if (ta > 0.04) {
            const tBoost = ta >= 1 ? 1 : Math.min(1, Math.pow(ta, 0.72));
            const bIdx = (imgBRow + px) << 2;
            bodyData[bIdx] = Math.min(255, tintR[ti] * 0.82);
            bodyData[bIdx + 1] = Math.min(255, tintG[ti] * 0.82);
            bodyData[bIdx + 2] = Math.min(255, tintB[ti] * 0.82);
            bodyData[bIdx + 3] = Math.round(Math.min(0.88, tBoost * 0.86) * 255);
        }
        return;
    }
    const omt = 1 - tx;
    const h0 = (h00 * omy + h01 * ty) * omt + (h10 * omy + h11 * ty) * tx;
    if (h0 <= 0.03) {
        const ta = tintA[ti];
        if (ta > 0.04) {
            const tBoost = ta >= 1 ? 1 : Math.min(1, Math.pow(ta, 0.72));
            const bIdx = (imgBRow + px) << 2;
            bodyData[bIdx] = Math.min(255, tintR[ti] * 0.82);
            bodyData[bIdx + 1] = Math.min(255, tintG[ti] * 0.82);
            bodyData[bIdx + 2] = Math.min(255, tintB[ti] * 0.82);
            bodyData[bIdx + 3] = Math.round(Math.min(0.88, tBoost * 0.86) * 255);
        }
        return;
    }
    const p00 = outU32[outBaseRow + ox0], p10 = outU32[outBaseRow + ox0 + 1];
    const p01 = outU32[outNextRow + ox0], p11 = outU32[outNextRow + ox0 + 1];
    const a00 = p00 >>> 24, a10 = p10 >>> 24, a01 = p01 >>> 24, a11 = p11 >>> 24;
    let r, g, b, lightK;
    if (a00 > 0 && a10 > 0 && a01 > 0 && a11 > 0) {
        const rL = (p00 & 255) * omy + (p01 & 255) * ty, rR = (p10 & 255) * omy + (p11 & 255) * ty;
        const gL = ((p00 >>> 8) & 255) * omy + ((p01 >>> 8) & 255) * ty, gR = ((p10 >>> 8) & 255) * omy + ((p11 >>> 8) & 255) * ty;
        const bL = ((p00 >>> 16) & 255) * omy + ((p01 >>> 16) & 255) * ty, bR = ((p10 >>> 16) & 255) * omy + ((p11 >>> 16) & 255) * ty;
        const aL = a00 * omy + a01 * ty, aR = a10 * omy + a11 * ty;
        r = rL * omt + rR * tx;
        g = gL * omt + gR * tx;
        b = bL * omt + bR * tx;
        lightK = ((aL * omt + aR * tx) - 1) * INV_254;
    }
    else {
        const w00 = a00 > 0 ? omt * omy : 0, w10 = a10 > 0 ? tx * omy : 0;
        const w01 = a01 > 0 ? omt * ty : 0, w11 = a11 > 0 ? tx * ty : 0;
        const wSum = w00 + w10 + w01 + w11;
        if (wSum <= 0.0001)
            return;
        const invW = 1 / wSum;
        r = ((p00 & 255) * w00 + (p10 & 255) * w10 + (p01 & 255) * w01 + (p11 & 255) * w11) * invW;
        g = (((p00 >>> 8) & 255) * w00 + ((p10 >>> 8) & 255) * w10 + ((p01 >>> 8) & 255) * w01 + ((p11 >>> 8) & 255) * w11) * invW;
        b = (((p00 >>> 16) & 255) * w00 + ((p10 >>> 16) & 255) * w10 + ((p01 >>> 16) & 255) * w01 + ((p11 >>> 16) & 255) * w11) * invW;
        lightK = ((a00 * w00 + a10 * w10 + a01 * w01 + a11 * w11) * invW - 1) * INV_254;
    }
    const kMid = vyMid1 | ((fMid | 0) & 511);
    const k1 = vy1 | i1;
    const micro = (uCrust[kMid] * 3.2 + uGrain[k1] * 4.8) * (0.45 + 0.55 * lightK);
    r += micro;
    g += micro * 0.96;
    b += micro * 0.90;
    if (lightK > 0.56) {
        const spark = uSparkle[k1];
        if (spark > 0.34) {
            const spBoost = (spark - 0.34) * (lightK - 0.56) * 52;
            r += spBoost;
            g += spBoost;
            b += spBoost * 0.98;
        }
    }
    const ai = (vyAlb1 | ((fAlb | 0) & albMask)) * 3;
    r *= albRgb[ai] * INV_215;
    g *= albRgb[ai + 1] * INV_215;
    b *= albRgb[ai + 2] * INV_215;
    r = r <= 0 ? 0 : (r < 511.5 ? _TONE_LUT_R[(r * 2 + 0.5) | 0] : 202 + (r - 202) / (1 + (r - 202) * 0.07));
    g = g <= 0 ? 0 : (g < 511.5 ? _TONE_LUT_G[(g * 2 + 0.5) | 0] : 205 + (g - 205) / (1 + (g - 205) * 0.07));
    b = b <= 0 ? 0 : (b < 511.5 ? _TONE_LUT_B[(b * 2 + 0.5) | 0] : 209 + (b - 209) / (1 + (b - 209) * 0.07));
    let tintSlushA = 0;
    const ta = tintA[ti];
    if (ta > 0.02) {
        const snLum = Math.max(0.30, Math.min(1.16, (r * 0.299 + g * 0.587 + b * 0.114) * (1 / 212)));
        const tBoost = ta >= 1 ? 1 : Math.min(1, Math.pow(ta, 0.68) * 1.06);
        const tR = tintR[ti], tG = tintG[ti], tB = tintB[ti];
        const absR = r * (0.24 + 0.76 * (tR * (1 / 255)));
        const absG = g * (0.16 + 0.84 * (tG * (1 / 255)));
        const absB = b * (0.16 + 0.84 * (tB * (1 / 255)));
        const lightFactor = 0.22 + 0.78 * snLum;
        const subW = Math.min(0.95, tBoost * 0.88);
        const pigW = Math.min(0.90, tBoost * 0.72);
        const sr = r * (1 - subW) + absR * subW;
        const sg = g * (1 - subW) + absG * subW;
        const sb = b * (1 - subW) + absB * subW;
        r = sr * (1 - pigW) + (tR * lightFactor) * pigW;
        g = sg * (1 - pigW) + (tG * lightFactor) * pigW;
        b = sb * (1 - pigW) + (tB * lightFactor) * pigW;
        tintSlushA = Math.min(0.88, tBoost * 0.90);
    }
    let edgeA = 1;
    if (h0 < 0.72) {
        const shallowT = h0 <= 0.60 ? 1 : (1.45 - h0) * (1 / 0.85);
        const edgeAmp = 0.18 + shallowT * 0.08;
        const edgeSpan = 0.22 + shallowT * 0.04;
        const edgeDetail = (uPillow[kMid] * 0.34 + uSastrugi[kMid] * 0.24 + (uVeil[kMid] - 0.48) * 0.54 + uPowder[kMid] * 0.18) * edgeAmp;
        edgeA = (h0 + edgeDetail - 0.05) * (1 / edgeSpan);
        if (edgeA < 0)
            edgeA = 0;
        else if (edgeA > 1)
            edgeA = 1;
        edgeA = edgeA * edgeA * (3 - 2 * edgeA);
        edgeA *= 0.84 + 0.16 * (h0 * (1 / 0.72));
        if (tintSlushA > edgeA && h0 < 0.35)
            edgeA = tintSlushA;
    }
    if (hasBloodPixels && bloodCore && bloodHalo) {
        const bi = bRow + px;
        const hA = bloodHalo[bi], cA = bloodCore[bi];
        if (hA > 0.01 || cA > 0.01) {
            const edgeBloodK = edgeA > 0.02 ? 1 : edgeA * 50;
            const snLum = Math.max(0.28, Math.min(1.18, (r * 0.299 + g * 0.587 + b * 0.114) * (1 / 212)));
            const br = bloodR[bi], bg = bloodG[bi], bb2 = bloodB[bi];
            const lightFactor = 0.22 + 0.78 * snLum;
            if (hA > 0.01 && edgeBloodK > 0.02) {
                const tR = br * (1 / 255), tG = bg * (1 / 255), tB = bb2 * (1 / 255);
                const absR = r * (0.18 + 0.82 * tR), absG = g * (0.06 + 0.94 * tG), absB = b * (0.06 + 0.94 * tB);
                const hw = Math.min(0.86, hA * 0.78) * edgeBloodK;
                r = r * (1 - hw) + (absR * 0.76 + br * lightFactor * 0.24) * hw;
                g = g * (1 - hw) + (absG * 0.76 + bg * lightFactor * 0.24) * hw;
                b = b * (1 - hw) + (absB * 0.76 + bb2 * lightFactor * 0.24) * hw;
            }
            if (cA > 0.01 && edgeBloodK > 0.02) {
                const cBoost = cA >= 1 ? 1 : Math.min(1, Math.sqrt(cA) * 1.08);
                const cw = Math.min(0.96, cBoost * 0.94) * edgeBloodK;
                const depthK = 1 - Math.max(0, cBoost - 0.35) * 0.46;
                r = r * (1 - cw) + (br * depthK * lightFactor) * cw;
                g = g * (1 - cw) + (bg * depthK * lightFactor) * cw;
                b = b * (1 - cw) + (bb2 * depthK * lightFactor) * cw;
                const bDry = bloodDry[bi];
                if (bDry < 0.5 && cA > 0.45 && lightK > 0.55) {
                    const spec = (cA - 0.45) * (lightK - 0.55) * (1 - bDry * 2) * 86 * edgeBloodK;
                    r += spec;
                    g += spec * 0.70;
                    b += spec * 0.70;
                }
            }
        }
    }
    const rb = r < 0 ? 0 : r > 255 ? 255 : (r + 0.5) | 0;
    const gb = g < 0 ? 0 : g > 255 ? 255 : (g + 0.5) | 0;
    const bb = b < 0 ? 0 : b > 255 ? 255 : (b + 0.5) | 0;
    const ab = (edgeA * 255 + 0.5) | 0;
    bodyU32[imgBRow + px] = (ab << 24) | (bb << 16) | (gb << 8) | rb;
}
/**
 * Fast 2-pixel-unrolled hiRes snow body composer for tinted snow / bloody footprints at `bodyScale === 1`
 * (`_IS_LITTLE_ENDIAN && outU32 && bodyU32 && bodyDrawX === drawX && hasAnyTint`).
 * Zero closures so TurboFan keeps all hot buffers in registers (~3-4x faster on bloody boots, bit-exact).
 */
function _hfComposeFastSpanTinted(segX0, segX1, H, hStride, hBaseRow, outU32, outBaseRow, outNextRow, outW, bodyData, bodyU32, imgBRow, bRow, tintBaseRow, bodyDrawX, ty, omy, vyMid1, vy1, vyAlb1, albRgb, albSize, albMask, invAlbPeriod, tintR, tintG, tintB, tintA, hasBloodPixels, bloodR, bloodG, bloodB, bloodCore, bloodHalo, bloodDry, uPillow, uSastrugi, uPowder, uVeil, uCrust, uGrain, uSparkle) {
    const INV_215 = 1 / 215;
    const INV_254 = 1 / 254;
    const maxPairOx = outW - 2;
    let bx = segX0;
    const wxInit = bodyDrawX + (bx + 0.5);
    let fxMid1 = _hfPhase512(wxInit * 0.98);
    let ix1 = (_hfPhase512(wxInit) | 0) & 511;
    let fxAlb1 = _hfPhaseN(wxInit * invAlbPeriod, albSize);
    if ((bx & 1) === 0 && bx <= segX1) {
        const oxC = 0.5 + (bx + 0.5) * 0.5;
        const oxRaw = oxC | 0;
        const ox0 = oxRaw >= outW - 1 ? outW - 2 : oxRaw;
        _hfComposeTintedPixel(bx, ox0, oxC - ox0, fxMid1, ix1, fxAlb1, H, hStride, hBaseRow, outU32, outBaseRow, outNextRow, bodyData, bodyU32, imgBRow, bRow, tintBaseRow, ty, omy, vyMid1, vy1, vyAlb1, albRgb, albMask, tintR, tintG, tintB, tintA, hasBloodPixels, bloodR, bloodG, bloodB, bloodCore, bloodHalo, bloodDry, uPillow, uSastrugi, uPowder, uVeil, uCrust, uGrain, uSparkle);
        bx++;
        fxMid1 += 0.98;
        ix1 = (ix1 + 1) & 511;
        fxAlb1 += invAlbPeriod;
    }
    let ox0 = (bx + 1) >> 1;
    for (; bx + 1 <= segX1 && ox0 <= maxPairOx; bx += 2, ox0++, fxMid1 += 1.96, ix1 = (ix1 + 2) & 511, fxAlb1 += invAlbPeriod * 2) {
        const fIdx = hBaseRow + ox0;
        const h00 = H[fIdx], h10 = H[fIdx + 1], h01 = H[fIdx + hStride], h11 = H[fIdx + hStride + 1];
        const ti = tintBaseRow + ox0;
        const ta = tintA[ti];
        if (h00 > 0.03 || h10 > 0.03 || h01 > 0.03 || h11 > 0.03) {
            const p00 = outU32[outBaseRow + ox0], p10 = outU32[outBaseRow + ox0 + 1];
            const p01 = outU32[outNextRow + ox0], p11 = outU32[outNextRow + ox0 + 1];
            const a00 = p00 >>> 24, a10 = p10 >>> 24, a01 = p01 >>> 24, a11 = p11 >>> 24;
            if (a00 > 0 && a10 > 0 && a01 > 0 && a11 > 0) {
                const allDeep = h00 >= 0.72 && h10 >= 0.72 && h01 >= 0.72 && h11 >= 0.72;
                const hL = allDeep ? 1 : (h00 * omy + h01 * ty);
                const hR = allDeep ? 1 : (h10 * omy + h11 * ty);
                const rL = (p00 & 255) * omy + (p01 & 255) * ty, rR = (p10 & 255) * omy + (p11 & 255) * ty;
                const gL = ((p00 >>> 8) & 255) * omy + ((p01 >>> 8) & 255) * ty, gR = ((p10 >>> 8) & 255) * omy + ((p11 >>> 8) & 255) * ty;
                const bL = ((p00 >>> 16) & 255) * omy + ((p01 >>> 16) & 255) * ty, bR = ((p10 >>> 16) & 255) * omy + ((p11 >>> 16) & 255) * ty;
                const aL = a00 * omy + a01 * ty, aR = a10 * omy + a11 * ty;
                const hasTa = ta > 0.02;
                const tBoost = hasTa ? (ta >= 1 ? 1 : Math.min(1, Math.pow(ta, 0.68) * 1.06)) : 0;
                const tR = hasTa ? tintR[ti] : 0, tG = hasTa ? tintG[ti] : 0, tB = hasTa ? tintB[ti] : 0;
                const tRScale = hasTa ? (0.24 + 0.76 * (tR * (1 / 255))) : 0;
                const tGScale = hasTa ? (0.16 + 0.84 * (tG * (1 / 255))) : 0;
                const tBScale = hasTa ? (0.16 + 0.84 * (tB * (1 / 255))) : 0;
                const subW = hasTa ? Math.min(0.95, tBoost * 0.88) : 0;
                const pigW = hasTa ? Math.min(0.90, tBoost * 0.72) : 0;
                const omSub = 1 - subW, omPig = 1 - pigW;
                const tintSlushA = hasTa ? Math.min(0.88, tBoost * 0.90) : 0;
                for (let sub = 0; sub < 2; sub++) {
                    const px = bx + sub;
                    const omt = sub === 0 ? 0.75 : 0.25;
                    const tx = sub === 0 ? 0.25 : 0.75;
                    const h0 = allDeep ? 1 : (hL * omt + hR * tx);
                    if (h0 <= 0.03) {
                        if (ta > 0.04) {
                            const tB0 = ta >= 1 ? 1 : Math.min(1, Math.pow(ta, 0.72));
                            const bIdx = (imgBRow + px) << 2;
                            bodyData[bIdx] = Math.min(255, tintR[ti] * 0.82);
                            bodyData[bIdx + 1] = Math.min(255, tintG[ti] * 0.82);
                            bodyData[bIdx + 2] = Math.min(255, tintB[ti] * 0.82);
                            bodyData[bIdx + 3] = Math.round(Math.min(0.88, tB0 * 0.86) * 255);
                        }
                        continue;
                    }
                    let r = rL * omt + rR * tx;
                    let g = gL * omt + gR * tx;
                    let b = bL * omt + bR * tx;
                    const lightK = ((aL * omt + aR * tx) - 1) * INV_254;
                    const kMid = vyMid1 | (((sub === 0 ? fxMid1 : fxMid1 + 0.98) | 0) & 511);
                    const k1 = vy1 | ((ix1 + sub) & 511);
                    const micro = (uCrust[kMid] * 3.2 + uGrain[k1] * 4.8) * (0.45 + 0.55 * lightK);
                    r += micro;
                    g += micro * 0.96;
                    b += micro * 0.90;
                    if (lightK > 0.56) {
                        const spark = uSparkle[k1];
                        if (spark > 0.34) {
                            const spBoost = (spark - 0.34) * (lightK - 0.56) * 52;
                            r += spBoost;
                            g += spBoost;
                            b += spBoost * 0.98;
                        }
                    }
                    const ai = (vyAlb1 | (((sub === 0 ? fxAlb1 : fxAlb1 + invAlbPeriod) | 0) & albMask)) * 3;
                    r *= albRgb[ai] * INV_215;
                    g *= albRgb[ai + 1] * INV_215;
                    b *= albRgb[ai + 2] * INV_215;
                    r = r <= 0 ? 0 : (r < 511.5 ? _TONE_LUT_R[(r * 2 + 0.5) | 0] : 202 + (r - 202) / (1 + (r - 202) * 0.07));
                    g = g <= 0 ? 0 : (g < 511.5 ? _TONE_LUT_G[(g * 2 + 0.5) | 0] : 205 + (g - 205) / (1 + (g - 205) * 0.07));
                    b = b <= 0 ? 0 : (b < 511.5 ? _TONE_LUT_B[(b * 2 + 0.5) | 0] : 209 + (b - 209) / (1 + (b - 209) * 0.07));
                    if (hasTa) {
                        const snLum = Math.max(0.30, Math.min(1.16, (r * 0.299 + g * 0.587 + b * 0.114) * (1 / 212)));
                        const lightFactor = 0.22 + 0.78 * snLum;
                        r = (r * omSub + (r * tRScale) * subW) * omPig + (tR * lightFactor) * pigW;
                        g = (g * omSub + (g * tGScale) * subW) * omPig + (tG * lightFactor) * pigW;
                        b = (b * omSub + (b * tBScale) * subW) * omPig + (tB * lightFactor) * pigW;
                    }
                    let edgeA = 1;
                    if (h0 < 0.72) {
                        const shallowT = h0 <= 0.60 ? 1 : (1.45 - h0) * (1 / 0.85);
                        const edgeAmp = 0.18 + shallowT * 0.08;
                        const edgeSpan = 0.22 + shallowT * 0.04;
                        const edgeDetail = (uPillow[kMid] * 0.34 + uSastrugi[kMid] * 0.24 + (uVeil[kMid] - 0.48) * 0.54 + uPowder[kMid] * 0.18) * edgeAmp;
                        edgeA = (h0 + edgeDetail - 0.05) * (1 / edgeSpan);
                        if (edgeA < 0)
                            edgeA = 0;
                        else if (edgeA > 1)
                            edgeA = 1;
                        edgeA = edgeA * edgeA * (3 - 2 * edgeA);
                        edgeA *= 0.84 + 0.16 * (h0 * (1 / 0.72));
                        if (tintSlushA > edgeA && h0 < 0.35)
                            edgeA = tintSlushA;
                    }
                    if (hasBloodPixels && bloodCore && bloodHalo) {
                        const bi = bRow + px;
                        const hA = bloodHalo[bi], cA = bloodCore[bi];
                        if (hA > 0.01 || cA > 0.01) {
                            const edgeBloodK = edgeA > 0.02 ? 1 : edgeA * 50;
                            if (edgeBloodK > 0.02) {
                                const snLum = Math.max(0.28, Math.min(1.18, (r * 0.299 + g * 0.587 + b * 0.114) * (1 / 212)));
                                const br = bloodR[bi], bg = bloodG[bi], bb2 = bloodB[bi];
                                const lightFactor = 0.22 + 0.78 * snLum;
                                if (hA > 0.01) {
                                    const tR2 = br * (1 / 255), tG2 = bg * (1 / 255), tB2 = bb2 * (1 / 255);
                                    const absR = r * (0.18 + 0.82 * tR2), absG = g * (0.06 + 0.94 * tG2), absB = b * (0.06 + 0.94 * tB2);
                                    const hw = Math.min(0.86, hA * 0.78) * edgeBloodK;
                                    r = r * (1 - hw) + (absR * 0.76 + br * lightFactor * 0.24) * hw;
                                    g = g * (1 - hw) + (absG * 0.76 + bg * lightFactor * 0.24) * hw;
                                    b = b * (1 - hw) + (absB * 0.76 + bb2 * lightFactor * 0.24) * hw;
                                }
                                if (cA > 0.01) {
                                    const cBoost = cA >= 1 ? 1 : Math.min(1, Math.sqrt(cA) * 1.08);
                                    const cw = Math.min(0.96, cBoost * 0.94) * edgeBloodK;
                                    const depthK = 1 - Math.max(0, cBoost - 0.35) * 0.46;
                                    r = r * (1 - cw) + (br * depthK * lightFactor) * cw;
                                    g = g * (1 - cw) + (bg * depthK * lightFactor) * cw;
                                    b = b * (1 - cw) + (bb2 * depthK * lightFactor) * cw;
                                    const bDry = bloodDry[bi];
                                    if (bDry < 0.5 && cA > 0.45 && lightK > 0.55) {
                                        const spec = (cA - 0.45) * (lightK - 0.55) * (1 - bDry * 2) * 86 * edgeBloodK;
                                        r += spec;
                                        g += spec * 0.70;
                                        b += spec * 0.70;
                                    }
                                }
                            }
                        }
                    }
                    const rb = r < 0 ? 0 : r > 255 ? 255 : (r + 0.5) | 0;
                    const gb = g < 0 ? 0 : g > 255 ? 255 : (g + 0.5) | 0;
                    const bb = b < 0 ? 0 : b > 255 ? 255 : (b + 0.5) | 0;
                    const ab = allDeep ? 255 : ((edgeA * 255 + 0.5) | 0);
                    bodyU32[imgBRow + px] = (ab << 24) | (bb << 16) | (gb << 8) | rb;
                }
                continue;
            }
        }
        _hfComposeTintedPixel(bx, ox0, 0.25, fxMid1, ix1, fxAlb1, H, hStride, hBaseRow, outU32, outBaseRow, outNextRow, bodyData, bodyU32, imgBRow, bRow, tintBaseRow, ty, omy, vyMid1, vy1, vyAlb1, albRgb, albMask, tintR, tintG, tintB, tintA, hasBloodPixels, bloodR, bloodG, bloodB, bloodCore, bloodHalo, bloodDry, uPillow, uSastrugi, uPowder, uVeil, uCrust, uGrain, uSparkle);
        _hfComposeTintedPixel(bx + 1, ox0, 0.75, fxMid1 + 0.98, (ix1 + 1) & 511, fxAlb1 + invAlbPeriod, H, hStride, hBaseRow, outU32, outBaseRow, outNextRow, bodyData, bodyU32, imgBRow, bRow, tintBaseRow, ty, omy, vyMid1, vy1, vyAlb1, albRgb, albMask, tintR, tintG, tintB, tintA, hasBloodPixels, bloodR, bloodG, bloodB, bloodCore, bloodHalo, bloodDry, uPillow, uSastrugi, uPowder, uVeil, uCrust, uGrain, uSparkle);
    }
    for (; bx <= segX1; bx++, fxMid1 += 0.98, ix1 = (ix1 + 1) & 511, fxAlb1 += invAlbPeriod) {
        const oxC = 0.5 + (bx + 0.5) * 0.5;
        const oxRaw = oxC | 0;
        const ox0c = oxRaw >= outW - 1 ? outW - 2 : oxRaw;
        _hfComposeTintedPixel(bx, ox0c, oxC - ox0c, fxMid1, ix1, fxAlb1, H, hStride, hBaseRow, outU32, outBaseRow, outNextRow, bodyData, bodyU32, imgBRow, bRow, tintBaseRow, ty, omy, vyMid1, vy1, vyAlb1, albRgb, albMask, tintR, tintG, tintB, tintA, hasBloodPixels, bloodR, bloodG, bloodB, bloodCore, bloodHalo, bloodDry, uPillow, uSastrugi, uPowder, uVeil, uCrust, uGrain, uSparkle);
    }
}
function _hfComposeHiRes(H, hStride, hBaseOff, blockMask, filterByDirtyBlk, blkW, outData, outU32, outStride, outW, outH, outOff, bodyData, bodyU32, bodyStride, bodyW, bodyH, bodyScale, bodyDrawX, bodyDrawY, drawX, drawY, hfScale, snowBoxX0, snowBoxY0, snowBoxX1, snowBoxY1, padNW, invScale, albRgb, albSize, albMask, albShift, invAlbPeriod, hasAnyTint, tintR, tintG, tintB, tintA, hasBloodPixels, bloodR, bloodG, bloodB, bloodCore, bloodHalo, bloodDry, uPillow, uSastrugi, uPowder, uVeil, uCrust, uGrain, uSparkle) {
    const bxMin = Math.max(0, Math.floor((drawX - bodyDrawX + (snowBoxX0 - 2 - padNW) * invScale) * bodyScale));
    const byMin = Math.max(0, Math.floor((drawY - bodyDrawY + (snowBoxY0 - 2 - padNW) * invScale) * bodyScale));
    const bxMax = Math.min(bodyW - 1, Math.ceil((drawX - bodyDrawX + (snowBoxX1 + 2 - padNW) * invScale) * bodyScale));
    const byMax = Math.min(bodyH - 1, Math.ceil((drawY - bodyDrawY + (snowBoxY1 + 2 - padNW) * invScale) * bodyScale));
    if (bxMax < bxMin || byMax < byMin)
        return 0;
    const useBodyU32 = Boolean(_IS_LITTLE_ENDIAN && bodyU32);
    const putH = byMax + 1;
    if (!filterByDirtyBlk) {
        if (bodyU32) {
            for (let y = 0; y < putH; y++) {
                const rs = y * bodyStride;
                bodyU32.fill(0, rs, rs + bodyW);
            }
        }
        else {
            const bodyRowBytes = bodyW << 2;
            for (let y = 0; y < putH; y++) {
                const rs = (y * bodyStride) << 2;
                bodyData.fill(0, rs, rs + bodyRowBytes);
            }
        }
    }
    const INV_215 = 1 / 215;
    const INV_254 = 1 / 254;
    const invBS = 1 / bodyScale;
    const inv2BS = 1 / (2 * bodyScale);
    const stepMid1 = invBS * 0.98;
    const step1 = invBS;
    const stepAlb1 = invBS * invAlbPeriod;
    const wxStart1 = bodyDrawX + (bxMin + 0.5) * invBS;
    const oxStartCont = 0.5 + (wxStart1 - drawX) * hfScale;
    const isUnitBodyScale = bodyScale === 1;
    const twoBodyScale = 2 * bodyScale;
    const worldX0 = drawX - padNW * invScale;
    const bxBlk0Const = Math.max(0, (((oxStartCont + outOff + 0.5) | 0) >> 3));
    const bxBlk1Const = Math.min(blkW - 1, ((((0.5 + (bodyDrawX + (bxMax + 0.5) * invBS - drawX) * hfScale) + outOff + 0.5) | 0) >> 3));
    for (let by = byMin; by <= byMax; by++) {
        const wy = bodyDrawY + (by + 0.5) * invBS;
        const oyCont = 0.5 + (wy - drawY) * hfScale;
        const oyRaw = oyCont < 0 ? 0 : (oyCont | 0);
        const oy0 = oyRaw >= outH - 1 ? outH - 2 : oyRaw;
        const fyTrue = ((oyCont + outOff + 0.5) | 0);
        const byBlkRowTrue = (fyTrue >> 3) * blkW;
        const imgBRow = by * bodyStride;
        if (filterByDirtyBlk) {
            let rowHasDirty = false;
            for (let b = bxBlk0Const; b <= bxBlk1Const; b++) {
                if ((blockMask[byBlkRowTrue + b] & 4) !== 0) {
                    rowHasDirty = true;
                    break;
                }
            }
            if (!rowHasDirty)
                continue;
        }
        const ty = oyCont - oy0;
        const omy = 1 - ty;
        const vyMid1 = (Math.floor(wy * 0.98 + 1e-4) & 511) << 9;
        const vy1 = (Math.floor(wy + 1e-4) & 511) << 9;
        const vyAlb1 = (Math.floor(wy * invAlbPeriod + 1e-4) & albMask) << albShift;
        const fy = oy0 + outOff;
        const hBaseRow = hBaseOff + fy * hStride + outOff;
        const outBaseRow = oy0 * outStride;
        const outNextRow = outBaseRow + outStride;
        const tintBaseRow = oy0 * outW;
        const bRow = by * bodyW;
        const fySub7 = (fy & 7) < 7;
        const byBlkRow = (fy >> 3) * blkW;
        // Flat segment loop (NO per-scanline closure allocation!) with Y-preinterpolation per 2px texel
        let bCursor = bxBlk0Const;
        let ranSingle = false;
        while (true) {
            let segX0;
            let segX1;
            if (!filterByDirtyBlk) {
                if (ranSingle)
                    break;
                ranSingle = true;
                segX0 = bxMin;
                segX1 = bxMax;
            }
            else {
                while (bCursor <= bxBlk1Const && (blockMask[byBlkRowTrue + bCursor] & 4) === 0)
                    bCursor++;
                if (bCursor > bxBlk1Const)
                    break;
                const bStart = bCursor;
                while (bCursor <= bxBlk1Const && (blockMask[byBlkRowTrue + bCursor] & 4) !== 0)
                    bCursor++;
                const bEnd = bCursor - 1;
                segX0 = Math.max(bxMin, Math.floor((worldX0 + (bStart << 3) * invScale - bodyDrawX) * bodyScale - 0.5));
                segX1 = Math.min(bxMax, Math.ceil((worldX0 + ((bEnd + 1) << 3) * invScale - bodyDrawX) * bodyScale - 0.5));
                while (segX0 > bxMin && ((((0.5 + (bodyDrawX + (segX0 - 0.5) * invBS - drawX) * hfScale) + outOff + 0.5) | 0) >> 3) >= bStart)
                    segX0--;
                while (segX0 <= segX1 && ((((0.5 + (bodyDrawX + (segX0 + 0.5) * invBS - drawX) * hfScale) + outOff + 0.5) | 0) >> 3) < bStart)
                    segX0++;
                while (segX1 < bxMax && ((((0.5 + (bodyDrawX + (segX1 + 1.5) * invBS - drawX) * hfScale) + outOff + 0.5) | 0) >> 3) <= bEnd)
                    segX1++;
                while (segX1 >= segX0 && ((((0.5 + (bodyDrawX + (segX1 + 0.5) * invBS - drawX) * hfScale) + outOff + 0.5) | 0) >> 3) > bEnd)
                    segX1--;
                if (segX1 < segX0)
                    continue;
                if (bodyU32)
                    bodyU32.fill(0, imgBRow + segX0, imgBRow + segX1 + 1);
                else
                    bodyData.fill(0, (imgBRow + segX0) << 2, (imgBRow + segX1 + 1) << 2);
            }
            let segHasBlood = hasBloodPixels;
            if (filterByDirtyBlk && segHasBlood) {
                segHasBlood = false;
                const sb0 = Math.max(bxBlk0Const, bCursor - 1);
                // Check bit 16 (stamped blood in block) across the current contiguous dirty span
                const spanB0 = Math.max(0, ((((0.5 + (bodyDrawX + (segX0 + 0.5) * invBS - drawX) * hfScale) + outOff + 0.5) | 0) >> 3));
                const spanB1 = Math.min(blkW - 1, Math.max(sb0, ((((0.5 + (bodyDrawX + (segX1 + 0.5) * invBS - drawX) * hfScale) + outOff + 0.5) | 0) >> 3)));
                for (let b = spanB0; b <= spanB1; b++) {
                    if ((blockMask[byBlkRowTrue + b] & 16) !== 0) {
                        segHasBlood = true;
                        break;
                    }
                }
            }
            let segHasTint = hasAnyTint;
            if (segHasTint && tintA && isUnitBodyScale && bodyDrawX === drawX) {
                segHasTint = false;
                const oxS0 = Math.max(0, (segX0 + 1) >> 1);
                const oxS1 = Math.min(outW - 2, (segX1 + 1) >> 1);
                for (let ox = oxS0; ox <= oxS1; ox++) {
                    if (tintA[tintBaseRow + ox] > 0.02) {
                        segHasTint = true;
                        break;
                    }
                }
            }
            if (isUnitBodyScale && useBodyU32 && outU32 && !segHasTint) {
                if (!segHasBlood && bodyDrawX === drawX) {
                    _hfComposeFastSpanClean(segX0, segX1, H, hStride, hBaseRow, blockMask, filterByDirtyBlk, fySub7, byBlkRow, outU32, outBaseRow, outNextRow, outW, outOff, bodyU32, imgBRow, bodyDrawX, drawX, hfScale, ty, omy, vyMid1, vy1, vyAlb1, albRgb, albSize, albMask, invAlbPeriod, uPillow, uSastrugi, uPowder, uVeil, uCrust, uGrain, uSparkle);
                }
                else if (segHasBlood && bodyDrawX === drawX && bloodR && bloodG && bloodB && bloodCore && bloodHalo && bloodDry) {
                    _hfComposeFastSpanBlood(segX0, segX1, H, hStride, hBaseRow, blockMask, filterByDirtyBlk, fySub7, byBlkRow, outU32, outBaseRow, outNextRow, outW, outOff, bodyU32, imgBRow, bRow, bodyDrawX, drawX, hfScale, ty, omy, vyMid1, vy1, vyAlb1, albRgb, albSize, albMask, invAlbPeriod, bloodR, bloodG, bloodB, bloodCore, bloodHalo, bloodDry, uPillow, uSastrugi, uPowder, uVeil, uCrust, uGrain, uSparkle);
                }
                else {
                    _hfComposeFastSpan(segX0, segX1, H, hStride, hBaseRow, blockMask, filterByDirtyBlk, fySub7, byBlkRow, outU32, outBaseRow, outNextRow, outW, outOff, bodyU32, imgBRow, bRow, bodyDrawX, drawX, hfScale, ty, omy, vyMid1, vy1, vyAlb1, albRgb, albSize, albMask, invAlbPeriod, segHasBlood, bloodR, bloodG, bloodB, bloodCore, bloodHalo, bloodDry, uPillow, uSastrugi, uPowder, uVeil, uCrust, uGrain, uSparkle);
                }
                continue;
            }
            if (isUnitBodyScale && useBodyU32 && outU32 && bodyDrawX === drawX && segHasTint && tintR && tintG && tintB && tintA) {
                _hfComposeFastSpanTinted(segX0, segX1, H, hStride, hBaseRow, outU32, outBaseRow, outNextRow, outW, bodyData, bodyU32, imgBRow, bRow, tintBaseRow, bodyDrawX, ty, omy, vyMid1, vy1, vyAlb1, albRgb, albSize, albMask, invAlbPeriod, tintR, tintG, tintB, tintA, segHasBlood, bloodR, bloodG, bloodB, bloodCore, bloodHalo, bloodDry, uPillow, uSastrugi, uPowder, uVeil, uCrust, uGrain, uSparkle);
                continue;
            }
            const wxSeg0 = bodyDrawX + (segX0 + 0.5) * invBS;
            let fxMid1 = _hfPhase512(wxSeg0 * 0.98);
            let fx1 = _hfPhase512(wxSeg0);
            let ix1 = (fx1 | 0) & 511;
            let fxAlb1 = _hfPhaseN(wxSeg0 * invAlbPeriod, albSize);
            let oxCont = 0.5 + (wxSeg0 - drawX) * hfScale;
            let prevOx0 = -1;
            let hL = 0, hR = 0;
            let allLowH = true;
            let r00 = 0, g00 = 0, b00 = 0, a00 = 0;
            let r10 = 0, g10 = 0, b10 = 0, a10 = 0;
            let r01 = 0, g01 = 0, b01 = 0, a01 = 0;
            let r11 = 0, g11 = 0, b11 = 0, a11 = 0;
            let rL = 0, rR = 0, gL = 0, gR = 0, bL = 0, bR = 0, aL = 0, aR = 0;
            let allOpaque4 = false;
            for (let bx = segX0; bx <= segX1; bx++, fxMid1 += stepMid1, fx1 += step1, ix1 = (ix1 + 1) & 511, fxAlb1 += stepAlb1, oxCont += inv2BS) {
                const oxRaw = oxCont < 0 ? 0 : (oxCont | 0);
                const ox0 = oxRaw >= outW - 1 ? outW - 2 : oxRaw;
                if (ox0 !== prevOx0) {
                    if (!filterByDirtyBlk && !hasAnyTint && fySub7 && oxRaw < outW - 1) {
                        const fx = ox0 + outOff;
                        if ((fx & 7) < 7) {
                            const bxBlk = fx >> 3;
                            if ((blockMask[byBlkRow + bxBlk] & 1) === 0) {
                                const maxOxInBlock = Math.min(outW - 2, (((bxBlk + 1) << 3) - 2) - outOff);
                                const jump = Math.min(segX1 - bx, Math.floor((maxOxInBlock - oxCont) * twoBodyScale));
                                if (jump >= 2) {
                                    bx += jump;
                                    const wxN = bodyDrawX + (bx + 0.5) * invBS;
                                    fxMid1 = _hfPhase512(wxN * 0.98);
                                    fx1 = _hfPhase512(wxN);
                                    ix1 = (fx1 | 0) & 511;
                                    fxAlb1 = _hfPhaseN(wxN * invAlbPeriod, albSize);
                                    oxCont = 0.5 + (wxN - drawX) * hfScale;
                                    prevOx0 = -1;
                                    continue;
                                }
                            }
                        }
                    }
                    prevOx0 = ox0;
                    const fIdx = hBaseRow + ox0;
                    const h00 = H[fIdx], h10 = H[fIdx + 1], h01 = H[fIdx + hStride], h11 = H[fIdx + hStride + 1];
                    allLowH = (h00 <= 0.03 && h10 <= 0.03 && h01 <= 0.03 && h11 <= 0.03);
                    if (!allLowH) {
                        hL = h00 * omy + h01 * ty;
                        hR = h10 * omy + h11 * ty;
                        if (_IS_LITTLE_ENDIAN && outU32) {
                            const p00 = outU32[outBaseRow + ox0];
                            const p10 = outU32[outBaseRow + ox0 + 1];
                            const p01 = outU32[outNextRow + ox0];
                            const p11 = outU32[outNextRow + ox0 + 1];
                            a00 = p00 >>> 24;
                            a10 = p10 >>> 24;
                            a01 = p01 >>> 24;
                            a11 = p11 >>> 24;
                            r00 = p00 & 255;
                            g00 = (p00 >>> 8) & 255;
                            b00 = (p00 >>> 16) & 255;
                            r10 = p10 & 255;
                            g10 = (p10 >>> 8) & 255;
                            b10 = (p10 >>> 16) & 255;
                            r01 = p01 & 255;
                            g01 = (p01 >>> 8) & 255;
                            b01 = (p01 >>> 16) & 255;
                            r11 = p11 & 255;
                            g11 = (p11 >>> 8) & 255;
                            b11 = (p11 >>> 16) & 255;
                        }
                        else {
                            const i00 = (outBaseRow + ox0) << 2;
                            const i10 = i00 + 4;
                            const i01 = (outNextRow + ox0) << 2;
                            const i11 = i01 + 4;
                            a00 = outData[i00 + 3];
                            a10 = outData[i10 + 3];
                            a01 = outData[i01 + 3];
                            a11 = outData[i11 + 3];
                            r00 = outData[i00];
                            g00 = outData[i00 + 1];
                            b00 = outData[i00 + 2];
                            r10 = outData[i10];
                            g10 = outData[i10 + 1];
                            b10 = outData[i10 + 2];
                            r01 = outData[i01];
                            g01 = outData[i01 + 1];
                            b01 = outData[i01 + 2];
                            r11 = outData[i11];
                            g11 = outData[i11 + 1];
                            b11 = outData[i11 + 2];
                        }
                        allOpaque4 = (a00 > 0 && a10 > 0 && a01 > 0 && a11 > 0);
                        if (allOpaque4) {
                            rL = r00 * omy + r01 * ty;
                            rR = r10 * omy + r11 * ty;
                            gL = g00 * omy + g01 * ty;
                            gR = g10 * omy + g11 * ty;
                            bL = b00 * omy + b01 * ty;
                            bR = b10 * omy + b11 * ty;
                            aL = a00 * omy + a01 * ty;
                            aR = a10 * omy + a11 * ty;
                        }
                    }
                }
                const k1Idx = isUnitBodyScale ? ix1 : ((fx1 | 0) & 511);
                if (allLowH) {
                    if (hasAnyTint && tintA) {
                        const ti = tintBaseRow + ox0;
                        const ta = tintA[ti];
                        if (ta > 0.04) {
                            const tBoost = ta >= 1 ? 1 : Math.min(1, Math.pow(ta, 0.72));
                            const bIdx = (imgBRow + bx) << 2;
                            bodyData[bIdx] = Math.min(255, tintR[ti] * 0.82);
                            bodyData[bIdx + 1] = Math.min(255, tintG[ti] * 0.82);
                            bodyData[bIdx + 2] = Math.min(255, tintB[ti] * 0.82);
                            bodyData[bIdx + 3] = Math.round(Math.min(0.88, tBoost * 0.86) * 255);
                        }
                    }
                    continue;
                }
                const tx = oxCont - ox0;
                const omt = 1 - tx;
                const h0 = hL * omt + hR * tx;
                if (h0 <= 0.03) {
                    if (hasAnyTint && tintA) {
                        const ti = tintBaseRow + ox0;
                        const ta = tintA[ti];
                        if (ta > 0.04) {
                            const tBoost = ta >= 1 ? 1 : Math.min(1, Math.pow(ta, 0.72));
                            const bIdx = (imgBRow + bx) << 2;
                            bodyData[bIdx] = Math.min(255, tintR[ti] * 0.82);
                            bodyData[bIdx + 1] = Math.min(255, tintG[ti] * 0.82);
                            bodyData[bIdx + 2] = Math.min(255, tintB[ti] * 0.82);
                            bodyData[bIdx + 3] = Math.round(Math.min(0.88, tBoost * 0.86) * 255);
                        }
                    }
                    continue;
                }
                let r, g, b, lightK;
                if (allOpaque4) {
                    r = rL * omt + rR * tx;
                    g = gL * omt + gR * tx;
                    b = bL * omt + bR * tx;
                    lightK = ((aL * omt + aR * tx) - 1) * INV_254;
                }
                else {
                    const w00 = a00 > 0 ? omt * omy : 0;
                    const w10 = a10 > 0 ? tx * omy : 0;
                    const w01 = a01 > 0 ? omt * ty : 0;
                    const w11 = a11 > 0 ? tx * ty : 0;
                    const wSum = w00 + w10 + w01 + w11;
                    if (wSum <= 0.0001)
                        continue;
                    const invW = 1 / wSum;
                    r = (r00 * w00 + r10 * w10 + r01 * w01 + r11 * w11) * invW;
                    g = (g00 * w00 + g10 * w10 + g01 * w01 + g11 * w11) * invW;
                    b = (b00 * w00 + b10 * w10 + b01 * w01 + b11 * w11) * invW;
                    lightK = ((a00 * w00 + a10 * w10 + a01 * w01 + a11 * w11) * invW - 1) * INV_254;
                }
                const kMid1 = vyMid1 | ((fxMid1 | 0) & 511);
                const k1 = vy1 | k1Idx;
                const micro = (uCrust[kMid1] * 3.2 + uGrain[k1] * 4.8) * (0.45 + 0.55 * lightK);
                r += micro;
                g += micro * 0.96;
                b += micro * 0.90;
                if (lightK > 0.56) {
                    const spark = uSparkle[k1];
                    if (spark > 0.34) {
                        const spBoost = (spark - 0.34) * (lightK - 0.56) * 52;
                        r += spBoost;
                        g += spBoost;
                        b += spBoost * 0.98;
                    }
                }
                const ai = (vyAlb1 | ((fxAlb1 | 0) & albMask)) * 3;
                r *= albRgb[ai] * INV_215;
                g *= albRgb[ai + 1] * INV_215;
                b *= albRgb[ai + 2] * INV_215;
                r = r <= 0 ? 0 : (r < 511.5 ? _TONE_LUT_R[(r * 2 + 0.5) | 0] : 202 + (r - 202) / (1 + (r - 202) * 0.07));
                g = g <= 0 ? 0 : (g < 511.5 ? _TONE_LUT_G[(g * 2 + 0.5) | 0] : 205 + (g - 205) / (1 + (g - 205) * 0.07));
                b = b <= 0 ? 0 : (b < 511.5 ? _TONE_LUT_B[(b * 2 + 0.5) | 0] : 209 + (b - 209) / (1 + (b - 209) * 0.07));
                let tintSlushA = 0;
                if (hasAnyTint && tintA) {
                    const ti = tintBaseRow + ox0;
                    const ta = tintA[ti];
                    if (ta > 0.02) {
                        const snLum = Math.max(0.30, Math.min(1.16, (r * 0.299 + g * 0.587 + b * 0.114) * (1 / 212)));
                        const tBoost = ta >= 1 ? 1 : Math.min(1, Math.pow(ta, 0.68) * 1.06);
                        const tR = tintR[ti], tG = tintG[ti], tB = tintB[ti];
                        const absR = r * (0.24 + 0.76 * (tR * (1 / 255)));
                        const absG = g * (0.16 + 0.84 * (tG * (1 / 255)));
                        const absB = b * (0.16 + 0.84 * (tB * (1 / 255)));
                        const lightFactor = 0.22 + 0.78 * snLum;
                        const pigR = tR * lightFactor;
                        const pigG = tG * lightFactor;
                        const pigB = tB * lightFactor;
                        const subW = Math.min(0.95, tBoost * 0.88);
                        const pigW = Math.min(0.90, tBoost * 0.72);
                        const sr = r * (1 - subW) + absR * subW;
                        const sg = g * (1 - subW) + absG * subW;
                        const sb = b * (1 - subW) + absB * subW;
                        r = sr * (1 - pigW) + pigR * pigW;
                        g = sg * (1 - pigW) + pigG * pigW;
                        b = sb * (1 - pigW) + pigB * pigW;
                        tintSlushA = Math.min(0.88, tBoost * 0.90);
                    }
                }
                let edgeA = 1;
                if (h0 < 0.72) {
                    const shallowT = h0 <= 0.60 ? 1 : (1.45 - h0) * (1 / 0.85);
                    const edgeAmp = 0.18 + shallowT * 0.08;
                    const edgeSpan = 0.22 + shallowT * 0.04;
                    const edgeDetail = (uPillow[kMid1] * 0.34 + uSastrugi[kMid1] * 0.24 + (uVeil[kMid1] - 0.48) * 0.54 + uPowder[kMid1] * 0.18) * edgeAmp;
                    edgeA = (h0 + edgeDetail - 0.05) * (1 / edgeSpan);
                    if (edgeA < 0)
                        edgeA = 0;
                    else if (edgeA > 1)
                        edgeA = 1;
                    edgeA = edgeA * edgeA * (3 - 2 * edgeA);
                    edgeA *= 0.84 + 0.16 * (h0 * (1 / 0.72));
                    if (tintSlushA > edgeA && h0 < 0.35) {
                        edgeA = tintSlushA;
                    }
                }
                if (segHasBlood && bloodCore && bloodHalo) {
                    const bi = bRow + bx;
                    const hA = bloodHalo[bi];
                    const cA = bloodCore[bi];
                    if (hA > 0.01 || cA > 0.01) {
                        const edgeBloodK = edgeA > 0.02 ? 1 : edgeA * 50;
                        const snLum = Math.max(0.28, Math.min(1.18, (r * 0.299 + g * 0.587 + b * 0.114) * (1 / 212)));
                        const br = bloodR[bi];
                        const bg = bloodG[bi];
                        const bb = bloodB[bi];
                        if (hA > 0.01 && edgeBloodK > 0.02) {
                            const tR = br * (1 / 255), tG = bg * (1 / 255), tB = bb * (1 / 255);
                            const absR = r * (0.18 + 0.82 * tR);
                            const absG = g * (0.06 + 0.94 * tG);
                            const absB = b * (0.06 + 0.94 * tB);
                            const lightFactor = 0.22 + 0.78 * snLum;
                            const hw = Math.min(0.86, hA * 0.78) * edgeBloodK;
                            const pigMix = 0.24;
                            const fr = absR * (1 - pigMix) + (br * lightFactor) * pigMix;
                            const fg = absG * (1 - pigMix) + (bg * lightFactor) * pigMix;
                            const fb = absB * (1 - pigMix) + (bb * lightFactor) * pigMix;
                            r = r * (1 - hw) + fr * hw;
                            g = g * (1 - hw) + fg * hw;
                            b = b * (1 - hw) + fb * hw;
                        }
                        if (cA > 0.01 && edgeBloodK > 0.02) {
                            const cBoost = cA >= 1 ? 1 : Math.min(1, Math.sqrt(cA) * 1.08);
                            const cw = Math.min(0.96, cBoost * 0.94) * edgeBloodK;
                            const depthK = 1 - Math.max(0, cBoost - 0.35) * 0.46;
                            const lightFactor = 0.22 + 0.78 * snLum;
                            const cr = br * depthK * lightFactor;
                            const cg = bg * depthK * lightFactor;
                            const cb = bb * depthK * lightFactor;
                            r = r * (1 - cw) + cr * cw;
                            g = g * (1 - cw) + cg * cw;
                            b = b * (1 - cw) + cb * cw;
                            const bDry = bloodDry[bi];
                            if (bDry < 0.5 && cA > 0.45 && lightK > 0.55) {
                                const spec = (cA - 0.45) * (lightK - 0.55) * (1 - bDry * 2) * 86 * edgeBloodK;
                                r += spec;
                                g += spec * 0.70;
                                b += spec * 0.70;
                            }
                        }
                    }
                }
                const rb = r < 0 ? 0 : r > 255 ? 255 : (r + 0.5) | 0;
                const gb = g < 0 ? 0 : g > 255 ? 255 : (g + 0.5) | 0;
                const bb = b < 0 ? 0 : b > 255 ? 255 : (b + 0.5) | 0;
                const ab = (edgeA * 255 + 0.5) | 0;
                if (useBodyU32) {
                    bodyU32[imgBRow + bx] = (ab << 24) | (bb << 16) | (gb << 8) | rb;
                }
                else {
                    const bIdx = (imgBRow + bx) << 2;
                    bodyData[bIdx] = rb;
                    bodyData[bIdx + 1] = gb;
                    bodyData[bIdx + 2] = bb;
                    bodyData[bIdx + 3] = ab;
                }
            }
        }
    }
    return putH;
}
function _hfClearCacheRect(chunk, bounds) {
    const cache = chunk?.hfCache;
    if (!cache || !bounds)
        return;
    if (cache.carvedH)
        cache.carveDirty = true;
    cache.meltedH = null;
    cache.bloodTiles = null;
    const invScale = 2;
    const gx0 = Math.max(cache.minGx, Math.floor(bounds.x0 * 0.5) - 2);
    const gy0 = Math.max(cache.minGy, Math.floor(bounds.y0 * 0.5) - 2);
    const gx1 = Math.min(cache.minGx + cache.w - 1, Math.ceil(bounds.x1 * 0.5) + 2);
    const gy1 = Math.min(cache.minGy + cache.h - 1, Math.ceil(bounds.y1 * 0.5) + 2);
    if (gx1 >= gx0 && gy1 >= gy0) {
        const cW = cache.w;
        const lx0 = gx0 - cache.minGx;
        const lx1 = gx1 - cache.minGx + 1;
        const ly0 = gy0 - cache.minGy;
        const ly1 = gy1 - cache.minGy;
        const H = cache.H;
        const snowId = cache.snowId;
        const finalH = cache.finalH;
        for (let y = ly0; y <= ly1; y++) {
            const rs = y * cW + lx0;
            const re = y * cW + lx1;
            H.fill(0, rs, re);
            if (snowId)
                snowId.fill(0, rs, re);
            if (finalH)
                finalH.fill(0, rs, re);
        }
        if (cache.baseTint) {
            const bt = cache.baseTint;
            const bW = cache.baseOutW;
            const bx0 = Math.max(0, gx0 - cache.baseMinGx);
            const by0 = Math.max(0, gy0 - cache.baseMinGy);
            const bx1 = Math.min(bW - 1, gx1 - cache.baseMinGx);
            const by1 = Math.min(cache.baseOutH - 1, gy1 - cache.baseMinGy);
            for (let y = by0; y <= by1; y++) {
                const bRow = y * bW;
                for (let x = bx0; x <= bx1; x++) {
                    bt[((bRow + x) << 2) + 3] = 0;
                }
            }
        }
    }
    const dr = chunk.hfCacheDirtyRect;
    if (dr) {
        const reqCovX0 = Math.max(dr.x0, cache.minGx * invScale + 4);
        const reqCovY0 = Math.max(dr.y0, cache.minGy * invScale + 4);
        const reqCovX1 = Math.min(dr.x1, (cache.minGx + cache.w) * invScale - 4);
        const reqCovY1 = Math.min(dr.y1, (cache.minGy + cache.h) * invScale - 4);
        if (gx0 * invScale <= reqCovX0 && gy0 * invScale <= reqCovY0 && (gx1 + 1) * invScale >= reqCovX1 && (gy1 + 1) * invScale >= reqCovY1) {
            chunk.hfCacheDirtyRect = null;
            chunk.hfBaseDirtyRect = null;
            chunk.hfExtraDirtyRect = null;
        }
    }
}
export class BloodRenderer {
    /** @param {{scale?: number}} opts bake resolution scale (0.25..1) */
    constructor({ scale = 0.5 } = {}) {
        this.scale = Math.min(1, Math.max(0.25, Number(scale) || 0.5));
        this.stains = [];
        this.chunks = new Map();
        this._dirty = new Set();
        this._dirtyRects = new Map(); // chunkKey → { x0, y0, x1, y1 } | null (null = full chunk)
        this._flushScheduled = false;
        this._flushRafId = 0;
        this._uploadRafId = 0;
        this._lastFlushTick = -1;
        this._destroyed = false;
        this._deferred = []; // stains awaiting delayed spawn (d): { st, due, replacePrev? }
        this._deferredIds = new Set();
        this._replacedHold = new Map(); // id → snapshot of removed stain during two-step replacement (removeStains + addStains with d > 0)
        this._fading = new Map(); // i → { start, ms, grow, st, step, keys } (st is a direct reference, avoiding O(N) lookup)
        this._chunkFading = new Map(); // chunkKey → Set<stainId>: O(1) animated check + O(k) minFade lookup
        this._baseCanvasPool = []; // reusable fade-in base canvases (avoids 4 MB Canvas2D allocs on every combat hit)
        this._clock = null; // ticker callback for deferred/fading stains
        this._ids = new Set(); // activated IDs — O(1) dedup in addStains
        this._stainIdx = new Map(); // id → index in this.stains (O(1) removal/replacement without indexOf/filter)
        this._stainById = new Map(); // id → stain object
        this._members = new Map(); // chunkKey → Set<stain>: flush touches only that chunk's OWN members
        // sorted array cache of the same set: maintained in O(1) on append
        // and O(log M) via binary search on removals/replacements without re-sorting
        this._sorted = new Map();
        this._carveMembers = new Map(); // chunkKey → Set<stain>: depressed snow footprints/trenches only (O(1) lookup without scanning all 2000 drifts in a chunk!)
        this._bloodMembers = new Map(); // chunkKey → Set<stain>: non-snow decals (m !== 2) in chunk (O(bloodCount) query in fast snow carve path!)
        this._l1Members = new Map(); // chunkKey → Set<stain>: L1 frost stains (m === 2, lv <= 1) in chunk (exact overlap test for fast carve path!)
        this._bloodCounts = new Map(); // chunkKey → count of blood stains (m === 0) in chunk (for targeted refreshAging without touching snow)
        this._nonSnowCounts = new Map(); // chunkKey → count of non-snow stains (m !== 2) in chunk
        this._lowSnowCounts = new Map(); // chunkKey → count of light/medium snow cover stains (m === 2, lv <= 2) in chunk
        this._medSnowCounts = new Map(); // chunkKey → count of L2 snow cover stains (m === 2, lv === 2) in chunk
        this._driftCounts = new Map(); // chunkKey → count of snowdrift stains (m === 2, lv >= 3) in chunk
        this._tallDriftCounts = new Map(); // chunkKey → count of tall 3–5 ft snowdrifts (m === 2, lv >= 5) in chunk (long SE shadow reach)
        this._currentDriftPass = null; // active topographic snowdrift pass ('ao' | 'bank' | 'terrace' | 'plateau' | 'crest' | 'mask' | null)
        this._fullRedraw = new Set(); // chunks requiring redraw (localized via _dirtyRects or full-chunk)
        this._opaqueTex = new Map(); // texture.uuid → true: fully opaque textures (alpha mask is a no-op)
        this._scratchCarve = null; // lazy offscreen canvas for pixel-perfect, non-self-overlapping depressed snow rendering
        this._scratchMask = null; // lazy offscreen canvas for existing snow alpha mask
        this._scratchOverlayCarve = null; // lazy offscreen canvas for 3D snow trenches on tiles (st.tid)
        this._scratchOverlayMask = null; // lazy offscreen canvas for snow alpha mask on tiles
        this._hfOutCanvas = null; // lazy offscreen canvas for shaded 3D snow heightfield body output
        this._hfShadowCanvas = null; // lazy offscreen canvas for smooth cast shadows on bare ground
        this._hfBodyCanvas = null; // lazy full-chunk-res scratch canvas for 1:1 crisp world-space snow texture compositing
        this._hfMaskCanvas = null; // lazy offscreen canvas for 3D snow heightfield mask output
        this._hfOutImg = null; // reusable ImageData for heightfield body output (zero GC churn)
        this._hfShadowImg = null; // reusable ImageData for ground cast-shadow output
        this._hfBodyImg = null; // reusable ImageData for 1:1 CPU composer output
        this._hfMaskImg = null; // reusable ImageData for heightfield mask output
        this._hfOutU32 = null;
        this._hfShadowU32 = null;
        this._hfBodyU32 = null;
        this._hfDirtyBodySlot = null; // compact CPU-backed scratch tile for dirty-rect blitting (avoids 22 MB full-canvas GPU re-upload!)
        this._hfDirtyAuxSlot = null; // compact CPU-backed scratch tile for dirty-rect shadow/out blitting
        this._hfBlockMask = null; // reusable Uint8Array 16x16 block culling mask (0x01=snow, 0x02=shadow-reachable, 0x04=dirty-clip, 0x08=dirty-shade)
        this._hfBlockMaxH = null; // reusable Float32Array per-16x16-block max height
        this._hfBlockMinH = null; // reusable Float32Array per-16x16-block min height
        this._hfBlockUpMaxH = null; // reusable Float32Array per-16x16-block max upstream occluder height (raymarch skip!)
        this._hfChangedBlkMask = null; // reusable Uint8Array changed 16x16 blocks during incremental carve
        this._hfChangedBlkMaxH = null; // reusable Float32Array peak changed height per 16x16 block
        this._hfMeltBlkMask = null; // reusable Uint8Array conservative H-read mask for blood-melt culling
        this._hfH = null; // reusable Float32Array height buffer
        this._hfH2 = null; // reusable Float32Array blur scratch buffer
        this._hfTierAcc = null; // reusable Float32Array per-tier CPU alpha accumulator (zero getImageData stalls!)
        this._hfMaskBuf = null; // reusable Uint8Array dense snow mask buffer
        this._hfTintR = null; // reusable Float32Array CPU tint channels (only allocated if colored snow exists)
        this._hfTintG = null;
        this._hfTintB = null;
        this._hfTintA = null;
        this._hfBloodR = null; // reusable Float32Array CPU blood-on-snow capillary soak buffers (lazy)
        this._hfBloodG = null;
        this._hfBloodB = null;
        this._hfBloodCore = null;
        this._hfBloodHalo = null;
        this._hfBloodDry = null;
        this._hfUseSeq = 0;
        this._flushSeq = 0;
        this._carveRebuildFlushSeq = -1;
        this._lastSnowPuffAt = 0; // throttle timestamp for snow puffs while carving trenches
        this._flushOnce = () => this.flush(true);
        this._frameUploads = 0; // synchronous WebGL texImage2D uploads issued in the current frame
        this._pendingUploads = new Set(); // chunks/overlays waiting for their GPU upload slot
        this._uploadScheduled = false;
        this._flushPendingUploadsOnce = () => this._drainPendingUploads();
        this._panCullHook = null;
        this._needsPostRebuildCull = false;
        // elevation layers: ONE direct child of canvas.primary per distinct elevation
        // value (created lazily). The primary-group comparator compares elevation FIRST —
        // an elevation-10 container renders above everything at 0 (tiles, floor, floor blood)
        // and beneath tokens at elevation 10
        this._elevContainers = new Map(); // elevation → PIXI.Container (TILES+1, below tokens)
        this._sortLayer = null; // TILES+1; null = primary sort unavailable, falls back to zIndex
        this._sort = 1e100;
        this._age = { on: true, hours: 12, wt: 0 }; // aging snapshot (updated in flush())
        // tile-attached blood (st.tid): baked into an OVERLAY LAYER parented directly
        // to the tile's own mesh — dragging/rotating/hiding the tile moves the blood
        // instantaneously with zero debounce. tid → record
        this._overlays = new Map();
        try {
            const layers = foundry.canvas.groups.PrimaryCanvasGroup.SORT_LAYERS;
            this._sortLayer = layers.TILES + 1;
        }
        catch (e) {
            console.debug(`${MODULE_ID} | blood layer sort fallback:`, e?.message ?? e);
        }
        try {
            if (globalThis.Hooks?.on) {
                this._panCullHook = () => this._cullChunks();
                Hooks.on('canvasPan', this._panCullHook);
            }
        }
        catch { /* headless test environment */ }
        // Preload the high-res FA-style hand-painted snow albedo texture and rebake any snow chunks once decoded
        BloodAtlas.preloadSnowAlbedo(() => {
            if (this._destroyed || !this.chunks.size)
                return;
            let touched = false;
            for (const key of this.chunks.keys()) {
                if ((this._lowSnowCounts.get(key) || 0) > 0 || (this._driftCounts.get(key) || 0) > 0) {
                    this._markFullChunk(key);
                    this._dirty.add(key);
                    touched = true;
                }
            }
            if (touched)
                this._requestFlush();
        });
    }
    /** Fast O(chunks + overlays) frustum culling + MB-budget soft GPU VRAM eviction (disposes furthest/oldest offscreen GL textures). */
    _cullChunks() {
        if (this._destroyed || (!this.chunks.size && !this._overlays.size))
            return;
        const vp = getViewportWorldRect(0.30);
        if (!vp) {
            for (const ch of this.chunks.values()) {
                if (ch?.sprite)
                    ch.sprite.renderable = true;
            }
            for (const rec of this._overlays.values()) {
                if (rec?.sprite && !rec.sprite.destroyed)
                    rec.sprite.renderable = true;
            }
            return;
        }
        const now = performance.now();
        const vpCx = (vp.x0 + vp.x1) * 0.5;
        const vpCy = (vp.y0 + vp.y1) * 0.5;
        const idleCheck = this.chunks.size > CHUNK_VRAM_LRU_MIN;
        let residentBytes = 0;
        let evictable = null;
        const isResident = (tex) => {
            const bt = tex?.baseTexture;
            if (!bt || typeof bt.dispose !== 'function' || !bt._glTextures)
                return null;
            for (const _k in bt._glTextures)
                return bt;
            return null;
        };
        for (const [key, ch] of this.chunks) {
            const sp = ch?.sprite;
            if (!sp)
                continue;
            const x0 = sp.position?.x ?? 0;
            const y0 = sp.position?.y ?? 0;
            const visible = !(x0 + CHUNK < vp.x0 || x0 > vp.x1 || y0 + CHUNK < vp.y0 || y0 > vp.y1);
            sp.renderable = visible;
            if (visible) {
                ch._hiddenSince = null;
            }
            else if (ch._hiddenSince == null) {
                ch._hiddenSince = now;
            }
            const baseTex = isResident(ch.tex);
            if (!baseTex)
                continue;
            const bytes = (ch.canvas?.width || ch.px || 0) * (ch.canvas?.height || ch.px || 0) * 4;
            residentBytes += bytes;
            if (!visible &&
                ch.baked &&
                !ch.texDirty &&
                !this._dirty.has(key) &&
                !this._pendingUploads.has(ch)) {
                if (idleCheck && (now - ch._hiddenSince) > CHUNK_VRAM_IDLE_MS) {
                    try {
                        baseTex.dispose();
                        ch.uploadRect = null;
                        ch.uploadFull = false;
                        residentBytes -= bytes;
                        continue;
                    }
                    catch { /* noop */ }
                }
                const dx = (x0 + CHUNK * 0.5) - vpCx;
                const dy = (y0 + CHUNK * 0.5) - vpCy;
                (evictable ??= []).push({ target: ch, baseTex, bytes, hiddenSince: ch._hiddenSince, dist2: dx * dx + dy * dy });
            }
        }
        for (const [tid, rec] of this._overlays) {
            if (!rec?.canvas || !rec.sprite || rec.sprite.destroyed)
                continue;
            const tile = rec.tile;
            if (!tile || tile.destroyed)
                continue;
            const doc = tile.document;
            const b = tile.bounds;
            let ox0, oy0, ox1, oy1;
            if (b && Number.isFinite(b.x) && Number.isFinite(b.y) && Number.isFinite(b.width) && Number.isFinite(b.height)) {
                ox0 = Math.min(b.x, b.x + b.width);
                oy0 = Math.min(b.y, b.y + b.height);
                ox1 = Math.max(b.x, b.x + b.width);
                oy1 = Math.max(b.y, b.y + b.height);
            }
            else if (doc && Number.isFinite(doc.x) && Number.isFinite(doc.y)) {
                const tw = Number(doc.width) || 128;
                const th = Number(doc.height) || 128;
                const dx0 = Number(doc.x);
                const dy0 = Number(doc.y);
                ox0 = Math.min(dx0, dx0 + tw);
                oy0 = Math.min(dy0, dy0 + th);
                ox1 = Math.max(dx0, dx0 + tw);
                oy1 = Math.max(dy0, dy0 + th);
            }
            else {
                rec.sprite.renderable = true;
                continue;
            }
            const visible = !(ox1 < vp.x0 || ox0 > vp.x1 || oy1 < vp.y0 || oy0 > vp.y1);
            rec.sprite.renderable = visible;
            if (visible) {
                rec._hiddenSince = null;
            }
            else if (rec._hiddenSince == null) {
                rec._hiddenSince = now;
            }
            const baseTex = isResident(rec.tex);
            if (!baseTex)
                continue;
            const bytes = (rec.canvas.width || 0) * (rec.canvas.height || 0) * 4;
            residentBytes += bytes;
            if (!visible &&
                !rec.texDirty &&
                !this._dirty.has(this._overlayKey(tid)) &&
                !this._pendingUploads.has(rec)) {
                const dx = (ox0 + ox1) * 0.5 - vpCx;
                const dy = (oy0 + oy1) * 0.5 - vpCy;
                (evictable ??= []).push({ target: rec, baseTex, bytes, hiddenSince: rec._hiddenSince, dist2: dx * dx + dy * dy });
            }
        }
        if (residentBytes > CHUNK_VRAM_BUDGET_BYTES && evictable?.length) {
            // Evict oldest-hidden offscreen textures first, breaking ties by furthest distance from viewport center.
            evictable.sort((a, b) => (a.hiddenSince - b.hiddenSince) || (b.dist2 - a.dist2));
            for (let i = 0; i < evictable.length && residentBytes > CHUNK_VRAM_BUDGET_BYTES; i++) {
                const item = evictable[i];
                try {
                    item.baseTex.dispose();
                    item.target.uploadRect = null;
                    item.target.uploadFull = false;
                    residentBytes -= item.bytes;
                }
                catch { /* noop */ }
            }
        }
    }
    _acquireBaseCanvas(px) {
        for (let i = this._baseCanvasPool.length - 1; i >= 0; i--) {
            const cv = this._baseCanvasPool[i];
            if (cv && cv.width === px && cv.height === px) {
                this._baseCanvasPool.splice(i, 1);
                const c = cv.getContext('2d');
                c.setTransform(1, 0, 0, 1, 0, 0);
                c.clearRect(0, 0, px, px);
                return cv;
            }
        }
        const cv = document.createElement('canvas');
        cv.width = cv.height = px;
        return cv;
    }
    _releaseBaseCanvas(chunk) {
        if (!chunk?.base)
            return;
        const cv = chunk.base;
        chunk.base = null;
        chunk.baseMinFade = 0;
        chunk.lastFadeRect = null;
        if (!this._destroyed && this._baseCanvasPool.length < BASE_CANVAS_POOL_MAX) {
            this._baseCanvasPool.push(cv);
        }
    }
    _addFading(st, now, keys) {
        this._fading.set(st.i, { start: now, ms: Number(st.f), grow: !!st.g, st, step: -1, keys });
        if (keys) {
            for (let i = 0; i < keys.length; i++) {
                const mk = keys[i];
                let set = this._chunkFading.get(mk);
                if (!set) {
                    set = new Set();
                    this._chunkFading.set(mk, set);
                }
                set.add(st.i);
            }
        }
    }
    _deleteFading(id) {
        const f = this._fading.get(id);
        if (!f)
            return;
        this._fading.delete(id);
        const keys = f.keys;
        if (keys) {
            for (let i = 0; i < keys.length; i++) {
                const mk = keys[i];
                const set = this._chunkFading.get(mk);
                if (set) {
                    set.delete(id);
                    if (!set.size)
                        this._chunkFading.delete(mk);
                }
            }
        }
    }
    /** Estimate CPU RAM bytes held by a chunk/overlay's `hfCache` + `hfUnderlay`. */
    _hfEntryBytes(entry) {
        if (!entry)
            return 0;
        let bytes = 0;
        const c = entry.hfCache;
        if (c) {
            if (c.H)
                bytes += c.H.byteLength;
            if (c.snowId)
                bytes += c.snowId.byteLength;
            if (c.blkMinSnowId)
                bytes += c.blkMinSnowId.byteLength;
            if (c.finalH)
                bytes += c.finalH.byteLength;
            if (c.carvedH)
                bytes += c.carvedH.byteLength;
            if (c.meltedH)
                bytes += c.meltedH.byteLength;
            if (c.carveAcc)
                bytes += c.carveAcc.bytes ?? c.carveAcc.byteLength ?? 0;
            if (c.bermAcc)
                bytes += c.bermAcc.bytes ?? c.bermAcc.byteLength ?? 0;
            if (c.baseTint)
                bytes += c.baseTint.byteLength;
            if (c.carveTint)
                bytes += c.carveTint.bytes ?? c.carveTint.byteLength ?? 0;
            if (c.bloodTilesBytes)
                bytes += c.bloodTilesBytes;
        }
        if (entry.hfUnderlay)
            bytes += (entry.hfUnderlay.width || 0) * (entry.hfUnderlay.height || 0) * 4;
        return bytes;
    }
    _touchHfUse(entry) {
        if (entry)
            entry._hfUseSeq = ++this._hfUseSeq;
    }
    /**
     * Two-tier bounded LRU eviction for per-chunk/overlay CPU snow caches (`hfCache` + `hfUnderlay`):
     *  - Tier 1a (soft, > `HF_CACHE_SOFT_BUDGET_BYTES`): drops `hfUnderlay` (4 MB) and optional blood caches
     *    (`meltedH`/`bloodTiles`) on all but the 2 hottest chunks;
     *  - Tier 1b: drops secondary carve/final working buffers (`carvedH`/`carveAcc`/`bermAcc`/`carveTint`/`finalH`)
     *    on older chunks outside the 4-chunk hot set (`HF_CACHE_MIN_HOT = 4`, preventing 4-chunk corner thrashing!)
     *    while KEEPING `hfCache.H` (+ `snowId`/`baseTint`) warm so stepping back onto any map chunk avoids
     *    90+ ms full snowdrift re-rasterization!
     *  - Tier 2 (hard, > `HF_CACHE_HARD_BUDGET_BYTES`): evicts entire `hfCache` on oldest chunks for
     *    30–50 chunk Boundless maps so steady-state RAM stays strictly bounded.
     * Eviction never alters `chunk.canvas` or GPU textures — visible snow stays intact on screen.
     */
    _evictHfCaches(keepEntry = null) {
        let totalBytes = 0;
        let count = 0;
        for (const ch of this.chunks.values()) {
            const b = this._hfEntryBytes(ch);
            if (b > 0) {
                totalBytes += b;
                count++;
            }
        }
        for (const rec of this._overlays.values()) {
            const b = this._hfEntryBytes(rec);
            if (b > 0) {
                totalBytes += b;
                count++;
            }
        }
        if (totalBytes <= HF_CACHE_SOFT_BUDGET_BYTES || count <= 2)
            return;
        const entries = [];
        for (const ch of this.chunks.values()) {
            const b = this._hfEntryBytes(ch);
            if (b > 0)
                entries.push({ entry: ch, bytes: b, seq: ch._hfUseSeq || 0 });
        }
        for (const rec of this._overlays.values()) {
            const b = this._hfEntryBytes(rec);
            if (b > 0)
                entries.push({ entry: rec, bytes: b, seq: rec._hfUseSeq || 0 });
        }
        entries.sort((a, b) => a.seq - b.seq); // oldest first
        const maxEvictIdx = Math.max(0, entries.length - HF_CACHE_MIN_HOT);
        // Tier 1a: drop dense `hfUnderlay` (4 MB/chunk) and `finalH` / `carvedH` (1.54–1.75 MB/chunk)
        // outside the 4-chunk hot corner set FIRST, while PRESERVING compact sparse
        // `carveAcc`/`bermAcc`/`carveTint`/`bakedCarveIds` (~50–150 KB/chunk) so revisiting an evicted
        // chunk rebuilds `carvedH` in ~3 ms (`_hfRebuildCarvedFromAcc`) instead of re-rasterizing all carves (~55 ms)!
        for (let i = 0; i < maxEvictIdx && totalBytes > HF_CACHE_SOFT_BUDGET_BYTES; i++) {
            const item = entries[i];
            if (item.entry === keepEntry)
                continue;
            let freed = 0;
            if (item.entry.hfUnderlay) {
                freed += (item.entry.hfUnderlay.width || 0) * (item.entry.hfUnderlay.height || 0) * 4;
                item.entry.hfUnderlay = null;
                item.entry.hfUnderlayValid = false;
            }
            const c = item.entry.hfCache;
            if (c) {
                if (c.finalH) {
                    freed += c.finalH.byteLength;
                    c.finalH = null;
                }
                if (c.carvedH) {
                    freed += c.carvedH.byteLength;
                    c.carvedH = null;
                }
            }
            if (freed > 0) {
                item.bytes -= freed;
                totalBytes -= freed;
            }
        }
        // Tier 2: hard eviction when even base `H` across massive 25–50 chunk maps exceeds the hard cap.
        // Evict entire oldest chunks (1.75 MB each) rather than stripping tiny `carveAcc`/`bermAcc` off
        // all remaining warm chunks (which previously caused 55 ms carve re-rasterization spikes on step-back!).
        for (let i = 0; i < maxEvictIdx && totalBytes > HF_CACHE_HARD_BUDGET_BYTES; i++) {
            const item = entries[i];
            if (item.entry === keepEntry || !item.entry.hfCache)
                continue;
            item.entry.hfCache = null;
            item.entry.hfCacheDirtyRect = null;
            item.entry.hfBaseDirtyRect = null;
            item.entry.hfExtraDirtyRect = null;
            totalBytes -= item.bytes;
            item.bytes = 0;
        }
    }
    /** Direct child container of canvas.primary at elevation `e` (lazy). */
    _elevContainer(e, lvl = '') {
        const key = _elevKey(e, lvl);
        let c = this._elevContainers.get(key);
        if (c)
            return c;
        c = new PIXI.Container();
        c.name = lvl ? `showstopperBlood@${e}@${lvl}` : `showstopperBlood@${e}`;
        c.interactiveChildren = false;
        try {
            canvas.primary.addChild(c);
        }
        catch { /* empty */ }
        if (this._sortLayer != null) {
            c.sortLayer = this._sortLayer;
            c.sort = this._sort;
            c.elevation = e; // keep 0 explicit so blood neither sinks nor floats in the comparator
        }
        else {
            c.zIndex = 1e8; // fallback if the primary-group sorting API changes
        }
        this._elevContainers.set(key, c);
        return c;
    }
    get chunkPixelSize() { return Math.round(CHUNK * this.scale); }
    get stats() {
        return { stains: this.stains.length, chunks: this.chunks.size, scale: this.scale, overlays: this._overlays.size };
    }
    /** Stains awaiting delayed appearance (`d` field) — the eraser must reach
     *  them too, even though they enter `this.stains` only once due. */
    get deferredStains() {
        return this._deferred.map(e => e.st);
    }
    /* --------------------- tile overlays (tile-attached blood) --------------------- */
    _overlayKey(tid) { return `o:${tid}`; }
    _findTile(tid) {
        try {
            return canvas.tiles?.placeables?.find(p => p.document?.id === tid) ?? null;
        }
        catch {
            return null;
        }
    }
    _overlayRecord(tid) {
        let rec = this._overlays.get(tid);
        if (!rec) {
            rec = {
                tid,
                _isOverlay: true,
                tile: this._findTile(tid),
                stains: new Set(), // stain record objects belonging to this tile
                canvas: null, ctx: null, tex: null, sprite: null,
                k: 0, lx0: 0, ly0: 0, lw: 0, lh: 0,
                maxId: 0, needFull: true,
                dirtyRect: null, hfCacheDirtyRect: null
            };
            this._overlays.set(tid, rec);
        }
        return rec;
    }
    /** Record a localized world-space dirty rectangle on an existing tile overlay (avoids full 2048px rebakes while erasing/walking). */
    _markDirtyOverlay(rec, st) {
        if (!rec || !st)
            return;
        if (!rec.sprite || rec.sprite.destroyed || !rec.canvas || rec.needFull) {
            rec.needFull = true;
            rec.dirtyRect = null;
            return;
        }
        const db = this._stainDirtyBounds(st);
        const isCarve = this._isSnowCarveStain(st);
        const isMeltBlood = (Number(st.m) || 0) === 0 && (st.t === STAIN.POOL || st.t === STAIN.SPLAT || st.t === STAIN.SPLASH);
        let extraSE = 0;
        if ((isCarve || isMeltBlood) && rec.hfCache) {
            const chLv = rec.hfCache.maxLv || 7;
            extraSE = chLv <= 2 ? 8 : chLv <= 4 ? 36 : chLv === 5 ? 58 : chLv === 6 ? 84 : 116;
        }
        const ex1 = db.x1 + extraSE;
        const ey1 = db.y1 + extraSE;
        if (rec.dirtyRect) {
            const cur = rec.dirtyRect;
            if (db.x0 < cur.x0)
                cur.x0 = db.x0;
            if (db.y0 < cur.y0)
                cur.y0 = db.y0;
            if (ex1 > cur.x1)
                cur.x1 = ex1;
            if (ey1 > cur.y1)
                cur.y1 = ey1;
        }
        else {
            rec.dirtyRect = { x0: db.x0, y0: db.y0, x1: ex1, y1: ey1 };
        }
        if (isCarve && rec.hfCache?.bakedCarveIds?.has?.(st.i)) {
            rec.hfCache.carveDirty = true;
        }
        const affectsHf = Number(st.m) === 2 && !isCarve;
        if (affectsHf && rec.hfCache) {
            if (rec.hfCache.carvedH)
                rec.hfCache.carveDirty = true;
            const hfx0 = db.x0 - 4, hfy0 = db.y0 - 4, hfx1 = db.x1 + 4, hfy1 = db.y1 + 4;
            const hcur = rec.hfCacheDirtyRect;
            if (hcur) {
                if (hfx0 < hcur.x0)
                    hcur.x0 = hfx0;
                if (hfy0 < hcur.y0)
                    hcur.y0 = hfy0;
                if (hfx1 > hcur.x1)
                    hcur.x1 = hfx1;
                if (hfy1 > hcur.y1)
                    hcur.y1 = hfy1;
            }
            else {
                rec.hfCacheDirtyRect = { x0: hfx0, y0: hfy0, x1: hfx1, y1: hfy1 };
            }
        }
    }
    /** Stain influence radius in scene coordinates (accounting for the wide 1.38× / 1.24× snow trench berm and lv=2..5 drift offsets). */
    _stainSpanRadius(st) {
        const s = Number(st?.s) || 0;
        if (Number(st?.m) === 2) {
            if (this._isSnowCarveStain(st)) {
                // Ensure carves near a chunk seam also notify the adjacent SE chunk where a tall L5–L7 peak's shadow falls
                return Math.min(Math.max(s * 1.26 + 18, s * 0.68 + 116), MAX_SPAN_R);
            }
            if (st.lv >= 3) {
                const lv = Math.min(7, Math.round(Number(st.lv) || 3));
                const tier = lv - 2; // 1 (lv=3) .. 5 (lv=7)
                const shadowReach = lv >= 4 ? Math.ceil((SNOW_TIER_HEIGHTS[lv] / 0.155) * 0.78) + 28 : 0;
                return Math.min(Math.max(s * (0.98 + tier * 0.15) + 14 + tier * 4, s * 0.64 + shadowReach + 20), MAX_SPAN_R);
            }
            if (st.lv === 2) {
                return Math.min(Math.max(s * 1.02 + 14, s * 0.62 + 40), MAX_SPAN_R);
            }
        }
        if ((Number(st?.m) || 0) === 0 && (st.t === STAIN.POOL || st.t === STAIN.SPLAT || st.t === STAIN.SPLASH)) {
            // Ensure warm blood pools/splats near a chunk seam also notify the adjacent SE chunk where L5–L7 melt shadow changes fall
            return Math.min(Math.max(s * 0.92 + 12, s * 0.56 + 116), MAX_SPAN_R);
        }
        return Math.min(s * 0.92 + 12, MAX_SPAN_R);
    }
    /** Dirty routing: tile-attached blood marks the overlay key; floor blood marks chunks. */
    _touchStain(st) {
        if (st.tid) {
            this._dirty.add(this._overlayKey(st.tid));
            return;
        }
        if (this._isSnowCarveStain(st)) {
            const s = Number(st?.s) || 0;
            const nwR = Math.min(s * 0.68 + HF_PAD_SE_SCENE, MAX_SPAN_R);
            const seR = Math.min(Math.max(s * 0.68 + HF_PAD_SCENE, nwR), MAX_SPAN_R);
            const e = Number(st.e) || 0;
            const lvl = _chunkLevel(st);
            const cx0 = Math.floor((st.x - nwR) / CHUNK), cx1 = Math.floor((st.x + seR) / CHUNK);
            const cy0 = Math.floor((st.y - nwR) / CHUNK), cy1 = Math.floor((st.y + seR) / CHUNK);
            for (let cx = cx0; cx <= cx1; cx++) {
                for (let cy = cy0; cy <= cy1; cy++)
                    this._dirty.add(_key(e, cx, cy, lvl));
            }
            return;
        }
        this._touch(st.x, st.y, this._stainSpanRadius(st), Number(st.e) || 0, _chunkLevel(st));
    }
    /** Asymmetric world-space dirty rectangle for a stain (accounts for NW->SE shadow reach, rWide AO halo, and -Y 2.5D cliff extrusion without inflating dirtyRects 4x!). */
    _stainDirtyBounds(st) {
        const s = Number(st?.s) || 0;
        if (Number(st?.m) === 2) {
            if (this._isSnowCarveStain(st)) {
                // Carve heightfield stamps affect `halfExtent = s * 0.65` + 4 px smoothing/berm shadow
                const r = Math.min(s * 0.68 + 14, MAX_SPAN_R);
                return { x0: st.x - r, y0: st.y - r, x1: st.x + r, y1: st.y + r };
            }
            const lv = Math.max(1, Math.min(7, Math.round(Number(st.lv) || 1)));
            const bodyR = s * (lv >= 4 ? 0.64 : lv >= 2 ? 0.60 : 0.58) + (lv >= 2 ? 18 : 14);
            const shadowReach = lv >= 3 ? Math.ceil((SNOW_TIER_HEIGHTS[lv] / 0.155) * 0.78) + 18 : (lv === 2 ? 14 : 10);
            return {
                x0: st.x - Math.min(bodyR + 6, MAX_SPAN_R),
                y0: st.y - Math.min(bodyR + 6, MAX_SPAN_R),
                x1: st.x + Math.min(bodyR + shadowReach, MAX_SPAN_R),
                y1: st.y + Math.min(bodyR + shadowReach, MAX_SPAN_R)
            };
        }
        const r = this._stainSpanRadius(st);
        return { x0: st.x - r, y0: st.y - r, x1: st.x + r, y1: st.y + r };
    }
    /**
     * Record a localized redraw rectangle (dirty-rect) for stain `st` in all affected chunks.
     * If `_dirtyRects` already holds `null` for a chunk (full-chunk rebake required),
     * it stays `null`. Otherwise the bbox expands to cover the stain's exact asymmetric influence.
     */
    _markDirtyStain(st, keys = null) {
        if (!st || st.tid)
            return;
        const { x0, y0, x1, y1 } = this._stainDirtyBounds(st);
        const isCarve = this._isSnowCarveStain(st);
        const isMeltBlood = (Number(st.m) || 0) === 0 && (st.t === STAIN.POOL || st.t === STAIN.SPLAT || st.t === STAIN.SPLASH);
        for (const key of keys ?? this._memberKeys(st)) {
            this._fullRedraw.add(key);
            // Carving a trench/footprint (or warm blood melt) inside a drift depresses height and shifts its NW→SE cast shadow:
            // lv 3..4 shadows reach <=36 px SE; tall lv 5..7 drifts cast shadows up to 54..100 px SE (zero ghost shadows!)
            let extraSE = 0;
            if (isCarve || isMeltBlood) {
                if ((this._tallDriftCounts.get(key) || 0) > 0) {
                    const ch = this.chunks.get(key);
                    const cache = ch?.hfCache;
                    const hBuf = cache?.carvedH || cache?.finalH || cache?.H || null;
                    if (cache && hBuf && !ch?.hfCacheDirtyRect) {
                        const cW = cache.w;
                        const gx0 = Math.max(0, Math.floor(x0 * 0.5) - cache.minGx);
                        const gy0 = Math.max(0, Math.floor(y0 * 0.5) - cache.minGy);
                        const gx1 = Math.min(cW - 1, Math.ceil(x1 * 0.5) - cache.minGx);
                        const gy1 = Math.min(cache.h - 1, Math.ceil(y1 * 0.5) - cache.minGy);
                        let localMaxH = 0;
                        if (gx1 >= gx0 && gy1 >= gy0) {
                            for (let gy = gy0; gy <= gy1; gy += 4) {
                                const row = gy * cW;
                                for (let gx = gx0; gx <= gx1; gx += 4) {
                                    const hv = hBuf[row + gx];
                                    if (hv > localMaxH)
                                        localMaxH = hv;
                                }
                            }
                        }
                        extraSE = localMaxH > 0.03
                            ? Math.min(116, Math.max(localMaxH <= 0.72 ? 8 : 18, Math.ceil((localMaxH / 0.155) * 0.78) + 12))
                            : 8;
                    }
                    else {
                        const chLv = cache?.maxLv || 7;
                        extraSE = chLv <= 5 ? 58 : chLv === 6 ? 84 : 116;
                    }
                }
                else if ((this._driftCounts.get(key) || 0) > 0) {
                    extraSE = 36;
                }
                else if ((this._medSnowCounts.get(key) || 0) > 0) {
                    extraSE = 8;
                }
            }
            const ex1 = x1 + extraSE;
            const ey1 = y1 + extraSE;
            if (this._dirtyRects.has(key)) {
                const cur = this._dirtyRects.get(key);
                if (cur === null)
                    continue; // already marked for full-chunk redraw
                if (x0 < cur.x0)
                    cur.x0 = x0;
                if (y0 < cur.y0)
                    cur.y0 = y0;
                if (ex1 > cur.x1)
                    cur.x1 = ex1;
                if (ey1 > cur.y1)
                    cur.y1 = ey1;
            }
            else {
                this._dirtyRects.set(key, { x0, y0, x1: ex1, y1: ey1 });
            }
        }
    }
    /** Unconditionally mark a chunk for a full-area rebake (1024×1024). */
    _markFullChunk(key) {
        this._fullRedraw.add(key);
        this._dirtyRects.set(key, null);
        const chunk = this.chunks.get(key);
        if (chunk) {
            this._releaseBaseCanvas(chunk);
            chunk.snowBaseValid = false;
            chunk.snowBaseDirty = true;
            chunk.snowBaseDirtyRect = null;
            chunk.hfCache = null;
            chunk.hfCacheDirtyRect = null;
            chunk.hfBaseDirtyRect = null;
            chunk.hfExtraDirtyRect = null;
            chunk.hfUnderlay = null;
            chunk.hfUnderlayValid = false;
        }
    }
    /** Invalidate a chunk's cached non-carved snow base layer when a base stain is removed or replaced. */
    _invalidateSnowBaseForStain(st, keys = null) {
        if (!st || st.tid || this._isSnowCarveStain(st))
            return;
        const affectsHf = Number(st.m) === 2;
        const r = this._stainSpanRadius(st);
        const x0 = st.x - r, y0 = st.y - r, x1 = st.x + r, y1 = st.y + r;
        const db = affectsHf ? this._stainDirtyBounds(st) : null;
        const lvHf = affectsHf ? Math.max(1, Math.min(7, Math.round(Number(st.lv) || 1))) : 0;
        const bodyRHf = affectsHf ? (Number(st.s) || 80) * (lvHf >= 5 ? 0.68 : 0.64) + 10 : 0;
        const extraR = !affectsHf ? (Number(st.s) || 80) * 0.66 + 8 : 0;
        for (const key of keys ?? this._memberKeys(st)) {
            const chunk = this.chunks.get(key);
            if (chunk) {
                if (chunk.hfCache && Number(st.m) !== 2) {
                    chunk.hfCache.meltedH = null;
                    chunk.hfCache.bloodTiles = null;
                }
                if (affectsHf && chunk.hfCache && db) {
                    const cache = chunk.hfCache;
                    cache.meltedH = null;
                    cache.bloodTiles = null;
                    const cX0 = cache.minGx * 2, cY0 = cache.minGy * 2;
                    const cX1 = (cache.minGx + cache.w) * 2, cY1 = (cache.minGy + cache.h) * 2;
                    const hfx0 = Math.max(cX0, db.x0 - 4);
                    const hfy0 = Math.max(cY0, db.y0 - 4);
                    const hfx1 = Math.min(cX1, db.x1 + 4);
                    const hfy1 = Math.min(cY1, db.y1 + 4);
                    if (hfx1 > hfx0 && hfy1 > hfy0) {
                        const hcur = chunk.hfCacheDirtyRect;
                        if (hcur) {
                            if (hfx0 < hcur.x0)
                                hcur.x0 = hfx0;
                            if (hfy0 < hcur.y0)
                                hcur.y0 = hfy0;
                            if (hfx1 > hcur.x1)
                                hcur.x1 = hfx1;
                            if (hfy1 > hcur.y1)
                                hcur.y1 = hfy1;
                        }
                        else {
                            chunk.hfCacheDirtyRect = { x0: hfx0, y0: hfy0, x1: hfx1, y1: hfy1 };
                        }
                    }
                    const bx0 = Math.max(cX0, st.x - bodyRHf);
                    const by0 = Math.max(cY0, st.y - bodyRHf);
                    const bx1 = Math.min(cX1, st.x + bodyRHf);
                    const by1 = Math.min(cY1, st.y + bodyRHf);
                    if (bx1 > bx0 && by1 > by0) {
                        const bcur = chunk.hfBaseDirtyRect;
                        if (bcur) {
                            if (bx0 < bcur.x0)
                                bcur.x0 = bx0;
                            if (by0 < bcur.y0)
                                bcur.y0 = by0;
                            if (bx1 > bcur.x1)
                                bcur.x1 = bx1;
                            if (by1 > bcur.y1)
                                bcur.y1 = by1;
                        }
                        else {
                            chunk.hfBaseDirtyRect = { x0: bx0, y0: by0, x1: bx1, y1: by1 };
                        }
                    }
                }
                else if (!affectsHf && chunk.hfCache && extraR > 0) {
                    const ex0 = st.x - extraR, ey0 = st.y - extraR, ex1 = st.x + extraR, ey1 = st.y + extraR;
                    const ecur = chunk.hfExtraDirtyRect;
                    if (ecur) {
                        if (ex0 < ecur.x0)
                            ecur.x0 = ex0;
                        if (ey0 < ecur.y0)
                            ecur.y0 = ey0;
                        if (ex1 > ecur.x1)
                            ecur.x1 = ex1;
                        if (ey1 > ecur.y1)
                            ecur.y1 = ey1;
                    }
                    else {
                        chunk.hfExtraDirtyRect = { x0: ex0, y0: ey0, x1: ex1, y1: ey1 };
                    }
                }
                if (chunk.snowBaseValid && chunk.snowBase) {
                    const cur = chunk.snowBaseDirtyRect;
                    if (cur) {
                        if (x0 < cur.x0)
                            cur.x0 = x0;
                        if (y0 < cur.y0)
                            cur.y0 = y0;
                        if (x1 > cur.x1)
                            cur.x1 = x1;
                        if (y1 > cur.y1)
                            cur.y1 = y1;
                    }
                    else {
                        chunk.snowBaseDirtyRect = { x0, y0, x1, y1 };
                    }
                }
                else {
                    chunk.snowBaseValid = false;
                    chunk.snowBaseDirty = true;
                    chunk.snowBaseDirtyRect = null;
                }
            }
        }
    }
    /** Force-upload dirty overlay textures (end of brush stroke — ensures exact state). */
    flushOverlays() {
        if (this._destroyed)
            return;
        for (const rec of this._overlays.values()) {
            if (rec.texDirty && rec.tex) {
                this._pendingUploads.delete(rec);
                this._flushTargetUpload(rec);
                rec.lastUpload = performance.now();
                rec.texDirty = false;
                clearTimeout(rec.uploadTimer);
                rec.uploadTimer = null;
            }
        }
    }
    /** Rebake a tile overlay layer: its mesh may have been recreated (texture/document change). */
    touchOverlay(tid) {
        if (this._destroyed)
            return;
        const rec = this._overlays.get(tid);
        if (!rec)
            return;
        rec.needFull = true; // mesh may have been recreated/resized — full bake required
        rec.dirtyRect = null;
        this._dirty.add(this._overlayKey(tid));
        this._requestFlush();
    }
    /* --------------------- O(1) management of this.stains --------------------- */
    _pushStain(st) {
        this._stainIdx.set(st.i, this.stains.length);
        this._stainById.set(st.i, st);
        this.stains.push(st);
    }
    _replaceStainInPlace(prev, next) {
        const idx = this._stainIdx.get(prev.i);
        if (idx !== undefined) {
            this.stains[idx] = next;
            this._stainById.set(next.i, next);
        }
        else {
            this._pushStain(next);
        }
    }
    _removeSingleStain(st) {
        const idx = this._stainIdx.get(st.i);
        if (idx === undefined)
            return;
        const lastIdx = this.stains.length - 1;
        if (idx !== lastIdx) {
            const tailSt = this.stains[lastIdx];
            this.stains[idx] = tailSt;
            this._stainIdx.set(tailSt.i, idx);
        }
        this.stains.pop();
        this._stainIdx.delete(st.i);
        this._stainById.delete(st.i);
    }
    /* -------------------------------- mutations -------------------------------- */
    /**
     * Batched atomic mutation from `BloodStore.applyBatch`:
     *  - `replacedPrev` / `replacedNext`: same-id stains (trampled snow):
     *    - if `next.d > 0` (progressive step): the old stain `prev` stays in place until `due`
     *      WITHOUT spuriously rebaking all route chunks on frame 0!
     *    - if `next.d` is absent: replaced in-place in O(1) in `this.stains` and O(log M) in `_sorted`,
     *      confining redraw to the stain's localized `dirtyRect`.
     *  - `removedIds`: stain IDs to remove;
     *  - `added`: newly minted stains (footprints, trenches).
     */
    applyBatch({ replacedPrev = [], replacedNext = [], removedIds = [], added = [] } = {}) {
        if (this._destroyed)
            return;
        const now = simNowMs();
        for (let i = 0; i < replacedNext.length; i++) {
            const prev = replacedPrev[i];
            const next = replacedNext[i];
            if (!prev || !next)
                continue;
            if (!isStainVisibleOnLevel(next)) {
                if (this._ids.has(prev.i) || this._deferredIds.has(prev.i))
                    this.removeStains([prev.i]);
                continue;
            }
            const delay = Number(next.d) || 0;
            if (delay > 0) {
                // If a deferred replacement is already pending for this ID, update its target state in place
                if (this._deferredIds.has(next.i)) {
                    for (let d = this._deferred.length - 1; d >= 0; d--) {
                        if (this._deferred[d].st.i === next.i) {
                            this._deferred[d].st = next;
                            if (now + delay < this._deferred[d].due) {
                                this._deferred[d].due = _quantizeDue(now, delay);
                            }
                            break;
                        }
                    }
                }
                else {
                    this._deferred.push({ st: next, due: _quantizeDue(now, delay), replacePrev: prev });
                    this._deferredIds.add(next.i);
                }
            }
            else {
                if (!next.f) {
                    this._deleteFading(prev.i);
                }
                else {
                    const f = this._fading.get(prev.i);
                    if (f) {
                        const oldKeys = f.keys;
                        const newKeys = next.tid ? null : this._memberKeys(next);
                        if (oldKeys) {
                            for (let k = 0; k < oldKeys.length; k++) {
                                const set = this._chunkFading.get(oldKeys[k]);
                                if (set) {
                                    set.delete(prev.i);
                                    if (!set.size)
                                        this._chunkFading.delete(oldKeys[k]);
                                }
                            }
                        }
                        if (newKeys) {
                            for (let k = 0; k < newKeys.length; k++) {
                                let set = this._chunkFading.get(newKeys[k]);
                                if (!set) {
                                    set = new Set();
                                    this._chunkFading.set(newKeys[k], set);
                                }
                                set.add(next.i);
                            }
                        }
                        f.st = next;
                        f.keys = newKeys;
                    }
                }
                this._replaceStainInPlace(prev, next);
                if (prev.tid || next.tid) {
                    if (prev.tid && prev.tid === next.tid) {
                        const rec = this._overlayRecord(prev.tid);
                        rec.stains.delete(prev);
                        rec.stains.add(next);
                        this._markDirtyOverlay(rec, prev);
                        this._markDirtyOverlay(rec, next);
                        this._dirty.add(this._overlayKey(prev.tid));
                    }
                    else {
                        if (prev.tid) {
                            const rec = this._overlays.get(prev.tid);
                            if (rec) {
                                rec.stains.delete(prev);
                                this._markDirtyOverlay(rec, prev);
                            }
                            this._dirty.add(this._overlayKey(prev.tid));
                        }
                        if (next.tid) {
                            const rec = this._overlayRecord(next.tid);
                            rec.stains.add(next);
                            rec.needFull = true;
                            rec.dirtyRect = null;
                            this._dirty.add(this._overlayKey(next.tid));
                        }
                    }
                }
                else {
                    const prevKeys = this._memberKeys(prev);
                    const nextKeys = this._memberKeys(next);
                    this._replaceIndexedStain(prev, next);
                    this._invalidateSnowBaseForStain(prev, prevKeys);
                    this._invalidateSnowBaseForStain(next, nextKeys);
                    this._markDirtyStain(prev, prevKeys);
                    this._markDirtyStain(next, nextKeys);
                    for (let k = 0; k < prevKeys.length; k++) {
                        const ch = this.chunks.get(prevKeys[k]);
                        if (ch?.base && prev.i < ch.baseMinFade)
                            this._markFullChunk(prevKeys[k]);
                    }
                    for (let k = 0; k < nextKeys.length; k++) {
                        const ch = this.chunks.get(nextKeys[k]);
                        if (ch?.base && next.i < ch.baseMinFade)
                            this._markFullChunk(nextKeys[k]);
                    }
                    this._touchStain(prev);
                    this._touchStain(next);
                }
            }
        }
        if (removedIds.length) {
            this.removeStains(removedIds, { trackReplace: false });
            this._replacedHold.clear();
        }
        if (added.length) {
            this.addStains(added, { defer: true });
        }
        else {
            this._ensureClock();
            this._requestFlush();
        }
    }
    /**
     * Add stains. `defer=true` (live stream) schedules stains carrying `d` (ms delay);
     * the rebuild path passes `defer=false` (old blood draws immediately).
     * `invalidate=true` (reconcile: stains may be MOVES sharing the same ID) forces
     * full chunk redraws and disables the tail-append fast path for affected chunks.
     */
    addStains(list, { defer = true, invalidate = false } = {}) {
        if (this._destroyed || !Array.isArray(list))
            return;
        const now = simNowMs();
        for (const st of list) {
            if (!st || !isStainVisibleOnLevel(st) || this._ids.has(st.i) || this._deferredIds.has(st.i))
                continue;
            if (invalidate) {
                if (st.tid) {
                    const rec = this._overlays.get(st.tid);
                    if (rec)
                        rec.needFull = true;
                    this._dirty.add(this._overlayKey(st.tid));
                }
                else {
                    for (const key of this._memberKeys(st))
                        this._markFullChunk(key);
                }
            }
            const delay = defer ? Number(st.d) : 0;
            if (delay > 0) {
                const hold = this._replacedHold.get(st.i);
                if (hold) {
                    this._replacedHold.delete(st.i);
                    const prevSt = hold.st;
                    // Restore the old stain without marking chunks dirty on frame 0:
                    // visually nothing has changed yet, and it will be swapped only once `due` arrives!
                    this._pushStain(prevSt);
                    this._ids.add(prevSt.i);
                    if (prevSt.tid) {
                        const rec = this._overlayRecord(prevSt.tid);
                        rec.stains.add(prevSt);
                        rec.needFull = hold.wasNeedFull;
                        rec.dirtyRect = hold.prevDirtyRect ? { ...hold.prevDirtyRect } : null;
                        if (!hold.wasDirty)
                            this._dirty.delete(this._overlayKey(prevSt.tid));
                    }
                    else {
                        this._indexStain(prevSt);
                        for (const snap of hold.chunkSnaps) {
                            if (!snap.wasFull)
                                this._fullRedraw.delete(snap.key);
                            if (!snap.wasDirty)
                                this._dirty.delete(snap.key);
                            if (snap.hadRect) {
                                this._dirtyRects.set(snap.key, snap.prevRect ? { ...snap.prevRect } : null);
                            }
                            else {
                                this._dirtyRects.delete(snap.key);
                            }
                            const ch = this.chunks.get(snap.key);
                            if (ch) {
                                ch.snowBaseValid = snap.wasSnowBaseValid;
                                ch.snowBaseDirty = snap.wasSnowBaseDirty;
                                ch.snowBaseDirtyRect = snap.prevSnowBaseDirtyRect ? { ...snap.prevSnowBaseDirtyRect } : null;
                                ch.hfUnderlayValid = snap.wasHfUnderlayValid;
                                ch.hfCacheDirtyRect = snap.prevHfCacheDirtyRect ? { ...snap.prevHfCacheDirtyRect } : null;
                                ch.hfBaseDirtyRect = snap.prevHfBaseDirtyRect ? { ...snap.prevHfBaseDirtyRect } : null;
                                ch.hfExtraDirtyRect = snap.prevHfExtraDirtyRect ? { ...snap.prevHfExtraDirtyRect } : null;
                                if (ch.hfCache)
                                    ch.hfCache.carveDirty = snap.wasCarveDirty;
                            }
                        }
                    }
                    this._deferred.push({ st, due: _quantizeDue(now, delay), replacePrev: prevSt });
                    this._deferredIds.add(st.i);
                }
                else {
                    this._deferred.push({ st, due: _quantizeDue(now, delay) });
                    this._deferredIds.add(st.i);
                }
            }
            else {
                this._replacedHold.delete(st.i);
                this._activate(st, now, defer);
            }
        }
        this._replacedHold.clear();
        this._ensureClock();
        this._requestFlush();
    }
    /* --------------------- chunk → members index --------------------- */
    /** Chunks whose bake overlaps the stain (asymmetric NW/SE span for snow carves avoids touching upwind chunks). */
    _memberKeys(st) {
        const e = Number(st.e) || 0;
        const lvl = _chunkLevel(st);
        const keys = [];
        let cx0, cx1, cy0, cy1;
        if (this._isSnowCarveStain(st)) {
            const s = Number(st?.s) || 0;
            const nwR = Math.min(s * 0.68 + HF_PAD_SE_SCENE, MAX_SPAN_R);
            const seR = Math.min(Math.max(s * 0.68 + HF_PAD_SCENE, nwR), MAX_SPAN_R);
            cx0 = Math.floor((st.x - nwR) / CHUNK);
            cx1 = Math.floor((st.x + seR) / CHUNK);
            cy0 = Math.floor((st.y - nwR) / CHUNK);
            cy1 = Math.floor((st.y + seR) / CHUNK);
        }
        else {
            const r = this._stainSpanRadius(st);
            cx0 = Math.floor((st.x - r) / CHUNK);
            cx1 = Math.floor((st.x + r) / CHUNK);
            cy0 = Math.floor((st.y - r) / CHUNK);
            cy1 = Math.floor((st.y + r) / CHUNK);
        }
        for (let cx = cx0; cx <= cx1; cx++) {
            for (let cy = cy0; cy <= cy1; cy++)
                keys.push(_key(e, cx, cy, lvl));
        }
        return keys;
    }
    _indexStain(st) {
        const isCarve = this._isSnowCarveStain(st);
        const mat = Number(st.m) || 0;
        const isBlood = mat === 0;
        const isNonSnow = mat !== 2;
        const isL1Frost = !isCarve && mat === 2 && (st.lv || 1) <= 1;
        const isLowSnow = !isCarve && mat === 2 && (st.lv || 1) <= 2;
        const isMedSnow = !isCarve && mat === 2 && (st.lv || 1) === 2;
        const isDrift = !isCarve && mat === 2 && (st.lv || 1) >= 3;
        const isTallDrift = !isCarve && mat === 2 && (st.lv || 1) >= 5;
        for (const key of this._memberKeys(st)) {
            let set = this._members.get(key);
            if (!set) {
                set = new Set();
                this._members.set(key, set);
            }
            const added = !set.has(st);
            set.add(st);
            if (added) {
                if (isBlood)
                    this._bloodCounts.set(key, (this._bloodCounts.get(key) || 0) + 1);
                if (isNonSnow) {
                    this._nonSnowCounts.set(key, (this._nonSnowCounts.get(key) || 0) + 1);
                    let bset = this._bloodMembers.get(key);
                    if (!bset) {
                        bset = new Set();
                        this._bloodMembers.set(key, bset);
                    }
                    bset.add(st);
                }
                if (isL1Frost) {
                    let l1set = this._l1Members.get(key);
                    if (!l1set) {
                        l1set = new Set();
                        this._l1Members.set(key, l1set);
                    }
                    l1set.add(st);
                }
                if (isLowSnow)
                    this._lowSnowCounts.set(key, (this._lowSnowCounts.get(key) || 0) + 1);
                if (isMedSnow)
                    this._medSnowCounts.set(key, (this._medSnowCounts.get(key) || 0) + 1);
                if (isDrift)
                    this._driftCounts.set(key, (this._driftCounts.get(key) || 0) + 1);
                if (isTallDrift)
                    this._tallDriftCounts.set(key, (this._tallDriftCounts.get(key) || 0) + 1);
            }
            if (isCarve) {
                let cset = this._carveMembers.get(key);
                if (!cset) {
                    cset = new Set();
                    this._carveMembers.set(key, cset);
                }
                cset.add(st);
            }
            const arr = this._sorted.get(key);
            if (arr) {
                // append keeps the array sorted in O(1); out-of-order IDs insert via
                // binary search in O(log M) without invalidating the cache to null
                if (!arr.length || st.i > arr[arr.length - 1].i) {
                    arr.push(st);
                }
                else {
                    const pos = _bsearchId(arr, st.i);
                    if (pos >= 0)
                        arr[pos] = st;
                    else
                        arr.splice(~pos, 0, st);
                }
            }
        }
    }
    _unindexStain(st, keys = null, deferSorted = false) {
        const isCarve = this._isSnowCarveStain(st);
        const mat = Number(st.m) || 0;
        const isBlood = mat === 0;
        const isNonSnow = mat !== 2;
        const isL1Frost = !isCarve && mat === 2 && (st.lv || 1) <= 1;
        const isLowSnow = !isCarve && mat === 2 && (st.lv || 1) <= 2;
        const isMedSnow = !isCarve && mat === 2 && (st.lv || 1) === 2;
        const isDrift = !isCarve && mat === 2 && (st.lv || 1) >= 3;
        const isTallDrift = !isCarve && mat === 2 && (st.lv || 1) >= 5;
        for (const key of keys ?? this._memberKeys(st)) {
            if (isCarve) {
                const cset = this._carveMembers.get(key);
                if (cset) {
                    cset.delete(st);
                    if (!cset.size)
                        this._carveMembers.delete(key);
                }
                const ch = this.chunks.get(key);
                if (ch?.hfCache?.bakedCarveIds?.has?.(st.i))
                    ch.hfCache.carveDirty = true;
                if (!_hasRealCanvas2D() && ch && st.t === STAIN.FOOTPRINT && (this._lowSnowCounts.get(key) || 0) > (this._medSnowCounts.get(key) || 0)) {
                    ch.snowBaseDirty = true;
                }
            }
            const set = this._members.get(key);
            if (!set || !set.delete(st))
                continue;
            if (isBlood) {
                const bc = (this._bloodCounts.get(key) || 1) - 1;
                if (bc > 0)
                    this._bloodCounts.set(key, bc);
                else
                    this._bloodCounts.delete(key);
            }
            if (isNonSnow) {
                const nsc = (this._nonSnowCounts.get(key) || 1) - 1;
                if (nsc > 0)
                    this._nonSnowCounts.set(key, nsc);
                else
                    this._nonSnowCounts.delete(key);
                const bset = this._bloodMembers.get(key);
                if (bset) {
                    bset.delete(st);
                    if (!bset.size)
                        this._bloodMembers.delete(key);
                }
            }
            if (isL1Frost) {
                const l1set = this._l1Members.get(key);
                if (l1set) {
                    l1set.delete(st);
                    if (!l1set.size)
                        this._l1Members.delete(key);
                }
            }
            if (isLowSnow) {
                const lsc = (this._lowSnowCounts.get(key) || 1) - 1;
                if (lsc > 0)
                    this._lowSnowCounts.set(key, lsc);
                else
                    this._lowSnowCounts.delete(key);
            }
            if (isMedSnow) {
                const msc = (this._medSnowCounts.get(key) || 1) - 1;
                if (msc > 0)
                    this._medSnowCounts.set(key, msc);
                else
                    this._medSnowCounts.delete(key);
            }
            if (isDrift) {
                const dc = (this._driftCounts.get(key) || 1) - 1;
                if (dc > 0)
                    this._driftCounts.set(key, dc);
                else
                    this._driftCounts.delete(key);
            }
            if (isTallDrift) {
                const tdc = (this._tallDriftCounts.get(key) || 1) - 1;
                if (tdc > 0)
                    this._tallDriftCounts.set(key, tdc);
                else
                    this._tallDriftCounts.delete(key);
            }
            if (!set.size) {
                this._members.delete(key);
                this._sorted.delete(key);
                continue;
            }
            if (!deferSorted) {
                const arr = this._sorted.get(key);
                if (arr) {
                    const pos = _bsearchId(arr, st.i);
                    if (pos >= 0)
                        arr.splice(pos, 1);
                }
            }
        }
    }
    /** Fast O(log M) replacement of a same-ID stain inside chunk member indices. */
    _replaceIndexedStain(prev, next) {
        const prevKeys = this._memberKeys(prev);
        const nextKeys = this._memberKeys(next);
        const prevCarve = this._isSnowCarveStain(prev);
        const nextCarve = this._isSnowCarveStain(next);
        const prevMat = Number(prev.m) || 0;
        const nextMat = Number(next.m) || 0;
        const prevLv = prev.lv || 1;
        const nextLv = next.lv || 1;
        if (prevCarve === nextCarve &&
            prevMat === nextMat &&
            prevLv === nextLv &&
            prevKeys.length === nextKeys.length &&
            prevKeys.every((k, i) => k === nextKeys[i])) {
            const isNonSnow = prevMat !== 2;
            const isL1Frost = !prevCarve && prevMat === 2 && prevLv <= 1;
            for (const key of prevKeys) {
                const set = this._members.get(key);
                if (set) {
                    set.delete(prev);
                    set.add(next);
                }
                if (prevCarve) {
                    const cset = this._carveMembers.get(key);
                    if (cset) {
                        cset.delete(prev);
                        cset.add(next);
                    }
                    const ch = this.chunks.get(key);
                    if (ch?.hfCache?.bakedCarveIds?.has?.(prev.i))
                        ch.hfCache.carveDirty = true;
                }
                if (isNonSnow) {
                    const bset = this._bloodMembers.get(key);
                    if (bset) {
                        bset.delete(prev);
                        bset.add(next);
                    }
                }
                if (isL1Frost) {
                    const l1set = this._l1Members.get(key);
                    if (l1set) {
                        l1set.delete(prev);
                        l1set.add(next);
                    }
                }
                const arr = this._sorted.get(key);
                if (arr) {
                    const pos = _bsearchId(arr, prev.i);
                    if (pos >= 0)
                        arr[pos] = next;
                    else
                        arr.splice(~pos, 0, next);
                }
            }
        }
        else {
            this._unindexStain(prev, prevKeys);
            this._indexStain(next);
        }
    }
    /** Chunk members sorted ascending by id (cached; Set remains the source of truth). */
    _membersSorted(key) {
        const set = this._members.get(key);
        if (!set)
            return [];
        let arr = this._sorted.get(key);
        if (!arr) {
            arr = [...set].sort((a, b) => a.i - b.i);
            this._sorted.set(key, arr);
        }
        return arr;
    }
    /** @param {boolean} live live stream (not rebuild): footprints spawn step puffs,
     *  and stains with `f`/`g` play fade/grow animations. Rebuild/reconcile (`live=false`)
     *  renders existing blood INSTANTLY without re-fading on every scene load. */
    _activate(st, now, live = false) {
        this._pushStain(st);
        this._ids.add(st.i);
        this._deferredIds.delete(st.i);
        const keys = st.tid ? null : this._memberKeys(st);
        if (st.tid) {
            const rec = this._overlayRecord(st.tid);
            rec.stains.add(st);
            if (rec.maxId > 0 && st.i <= rec.maxId)
                rec.needFull = true;
            else if (rec.sprite && !rec.sprite.destroyed && !rec.needFull && (this._isSnowCarveStain(st) || Number(st.m) === 2)) {
                this._markDirtyOverlay(rec, st);
            }
        }
        else
            this._indexStain(st);
        if (live && Number(st.f) > 0) {
            this._addFading(st, now, keys);
        }
        if (live && st.t === STAIN.FOOTPRINT && (Number(st.a) || 0) >= 0.55 && _stepPuffsOn()) {
            // step puff only on FRESH footprints (alpha 0.55–0.7): fading sole wear-off
            // (a ≤ 0.5) spawning full-color clouds on every step is visual noise;
            // also gated by the step-puff setting (separate from hit bursts)
            try {
                spawnStepPuff({ x: st.x, y: st.y, color: st.c, material: st.m, seed: st.seed ^ 0x5eed, size: st.s * 1.6, dir: st.r, elevation: Number(st.e) || 0, level: st.lvl ?? null });
            }
            catch { /* cosmetics must never crash rendering */ }
        }
        else if (live && Number(st.m) === 2 && st.t === STAIN.SMEAR && !(st.lv >= 3) && st.c !== '#e8ecf2e0' && _stepPuffsOn()) {
            if (now - this._lastSnowPuffAt >= 85) {
                this._lastSnowPuffAt = now;
                try {
                    spawnStepPuff({ x: st.x, y: st.y, color: '#e8ecf2e0', material: 2, seed: st.seed ^ 0x5eed, size: st.s * 0.95, dir: st.r, elevation: Number(st.e) || 0, level: st.lvl ?? null });
                }
                catch { /* cosmetics must never crash rendering */ }
            }
        }
        if (!st.tid && keys) {
            const isCarve = this._isSnowCarveStain(st);
            if (isCarve) {
                this._markDirtyStain(st, keys);
            }
            else {
                for (const key of keys) {
                    const ch = this.chunks.get(key);
                    const hasCarve = Boolean(ch?.hasCarve || (this._carveMembers.get(key)?.size ?? 0) > 0);
                    const outOfOrder = Boolean(ch && st.i <= ch.maxId);
                    const hasDrifts = (this._driftCounts.get(key) || 0) > 0;
                    const hasMedSnow = (this._medSnowCounts.get(key) || 0) > 0;
                    const hasLowSnow = (this._lowSnowCounts.get(key) || 0) > 0;
                    const hasSnowInChunk = hasLowSnow || hasDrifts;
                    const hasNonSnow = (this._nonSnowCounts.get(key) || 0) > 0;
                    const isPureL1Append = Boolean(ch?.baked &&
                        !outOfOrder &&
                        !hasCarve &&
                        !hasDrifts &&
                        !hasMedSnow &&
                        !hasNonSnow &&
                        !this._fullRedraw.has(key) &&
                        Number(st.m) === 2 &&
                        (Number(st.lv) || 1) <= 1);
                    // Route any incremental addition of snow (m === 2) into an already baked chunk (or blood over snow)
                    // through a localized dirtyRect so layered rendering (_renderBaseMembersLayered) seamlessly merges
                    // all tiers (lv=1..5: slope/ao → bank → terrace → body/plateau → crest) and the world-space pattern!
                    // Pure L1 frost chunks without carves/blood/deep snow append monotonically in O(tail)!
                    const needLayeredDirtyRect = Boolean(ch?.baked && !isPureL1Append && (Number(st.m) === 2 || (hasSnowInChunk && hasNonSnow)));
                    if (outOfOrder || hasCarve || needLayeredDirtyRect) {
                        this._invalidateSnowBaseForStain(st, [key]);
                        this._markDirtyStain(st, [key]);
                    }
                    else if (this._fullRedraw.has(key)) {
                        this._markDirtyStain(st, [key]);
                    }
                }
            }
        }
        this._touchStain(st);
    }
    removeStains(ids, { trackReplace = true } = {}) {
        if (this._destroyed || !Array.isArray(ids) || !ids.length)
            return;
        if (this._replacedHold.size)
            this._replacedHold.clear();
        const shouldHold = trackReplace && ids.length <= 64;
        const batchSorted = ids.length > 4;
        const dirtySortedKeys = batchSorted ? new Set() : null;
        let minIdx = Infinity;
        let mutated = false;
        const kill = new Set();
        for (let i = 0; i < ids.length; i++) {
            const id = ids[i];
            if (kill.has(id))
                continue;
            kill.add(id);
            this._deleteFading(id);
            const idx = this._stainIdx.get(id);
            if (idx === undefined)
                continue;
            mutated = true;
            if (idx < minIdx)
                minIdx = idx;
            const st = this.stains[idx];
            this._ids.delete(id);
            this._stainIdx.delete(id);
            this._stainById.delete(id);
            if (st.tid) {
                const oKey = this._overlayKey(st.tid);
                const rec = this._overlays.get(st.tid);
                if (shouldHold) {
                    const wasNeedFull = rec ? rec.needFull : false;
                    const wasDirty = this._dirty.has(oKey);
                    const prevDirtyRect = rec?.dirtyRect ? { ...rec.dirtyRect } : null;
                    this._replacedHold.set(id, { st, wasNeedFull, wasDirty, prevDirtyRect, chunkSnaps: null });
                }
                if (rec) {
                    rec.stains.delete(st);
                    this._markDirtyOverlay(rec, st);
                }
                this._dirty.add(oKey);
            }
            else {
                const keys = this._memberKeys(st);
                if (shouldHold) {
                    const chunkSnaps = [];
                    for (let k = 0; k < keys.length; k++) {
                        const key = keys[k];
                        const curRect = this._dirtyRects.get(key);
                        const ch = this.chunks.get(key);
                        chunkSnaps.push({
                            key,
                            wasFull: this._fullRedraw.has(key),
                            wasDirty: this._dirty.has(key),
                            hadRect: this._dirtyRects.has(key),
                            prevRect: curRect ? { ...curRect } : null,
                            wasSnowBaseValid: ch ? ch.snowBaseValid : false,
                            wasSnowBaseDirty: ch ? ch.snowBaseDirty : false,
                            prevSnowBaseDirtyRect: ch?.snowBaseDirtyRect ? { ...ch.snowBaseDirtyRect } : null,
                            wasHfUnderlayValid: ch ? ch.hfUnderlayValid : false,
                            prevHfCacheDirtyRect: ch?.hfCacheDirtyRect ? { ...ch.hfCacheDirtyRect } : null,
                            prevHfBaseDirtyRect: ch?.hfBaseDirtyRect ? { ...ch.hfBaseDirtyRect } : null,
                            prevHfExtraDirtyRect: ch?.hfExtraDirtyRect ? { ...ch.hfExtraDirtyRect } : null,
                            wasCarveDirty: Boolean(ch?.hfCache?.carveDirty)
                        });
                    }
                    this._replacedHold.set(id, { st, wasNeedFull: false, wasDirty: false, prevDirtyRect: null, chunkSnaps });
                }
                this._invalidateSnowBaseForStain(st, keys);
                this._markDirtyStain(st, keys);
                this._unindexStain(st, keys, batchSorted);
                for (let k = 0; k < keys.length; k++) {
                    const key = keys[k];
                    const ch = this.chunks.get(key);
                    if (ch?.base) {
                        if (st.i < ch.baseMinFade) {
                            // Erasing a stain already baked into `chunk.base` invalidates the static base layer.
                            this._markFullChunk(key);
                        }
                        else {
                            // Erasing a stain above `baseMinFade` during active fade: expand `lastFadeRect`
                            // so the localized sub-clip clears its pixels on the next composite pass.
                            const ox = ch.sprite?.position?.x ?? 0;
                            const oy = ch.sprite?.position?.y ?? 0;
                            const sr = this._stainSpanRadius(st);
                            const bx0 = Math.max(0, Math.floor((st.x - sr - ox) * this.scale - 4));
                            const by0 = Math.max(0, Math.floor((st.y - sr - oy) * this.scale - 4));
                            const bx1 = Math.min(ch.px, Math.ceil((st.x + sr - ox) * this.scale + 4));
                            const by1 = Math.min(ch.px, Math.ceil((st.y + sr - oy) * this.scale + 4));
                            if (bx1 > bx0 && by1 > by0) {
                                if (ch.lastFadeRect) {
                                    if (bx0 < ch.lastFadeRect.x0)
                                        ch.lastFadeRect.x0 = bx0;
                                    if (by0 < ch.lastFadeRect.y0)
                                        ch.lastFadeRect.y0 = by0;
                                    if (bx1 > ch.lastFadeRect.x1)
                                        ch.lastFadeRect.x1 = bx1;
                                    if (by1 > ch.lastFadeRect.y1)
                                        ch.lastFadeRect.y1 = by1;
                                }
                                else {
                                    ch.lastFadeRect = { x0: bx0, y0: by0, x1: bx1, y1: by1 };
                                }
                            }
                        }
                    }
                    this._dirty.add(key);
                    if (!this._members.has(key)) {
                        this._dirtyRects.delete(key);
                        this._fullRedraw.delete(key);
                    }
                    else if (dirtySortedKeys && this._sorted.has(key)) {
                        dirtySortedKeys.add(key);
                    }
                }
            }
        }
        if (dirtySortedKeys && dirtySortedKeys.size) {
            // Single O(M) in-place compaction per affected chunk instead of O(K * M) splice loops
            for (const key of dirtySortedKeys) {
                const arr = this._sorted.get(key);
                if (!arr)
                    continue;
                let w = 0;
                for (let r = 0; r < arr.length; r++) {
                    if (!kill.has(arr[r].i))
                        arr[w++] = arr[r];
                }
                arr.length = w;
            }
        }
        if (minIdx < Infinity) {
            let w = minIdx;
            for (let r = minIdx; r < this.stains.length; r++) {
                const st = this.stains[r];
                if (!kill.has(st.i)) {
                    this.stains[w] = st;
                    this._stainIdx.set(st.i, w);
                    w++;
                }
            }
            this.stains.length = w;
        }
        if (this._deferred.length) {
            let w = 0;
            for (let i = 0; i < this._deferred.length; i++) {
                const e = this._deferred[i];
                if (kill.has(e.st.i)) {
                    this._deferredIds.delete(e.st.i);
                    mutated = true;
                }
                else {
                    this._deferred[w++] = e;
                }
            }
            this._deferred.length = w;
        }
        if (mutated)
            this._requestFlush();
    }
    clear() {
        if (this._destroyed)
            return;
        this.stains = [];
        this._ids.clear();
        this._stainIdx.clear();
        this._stainById.clear();
        this._members.clear();
        this._sorted.clear();
        this._carveMembers.clear();
        this._bloodMembers.clear();
        this._l1Members.clear();
        this._bloodCounts.clear();
        this._nonSnowCounts.clear();
        this._lowSnowCounts.clear();
        this._medSnowCounts.clear();
        this._driftCounts.clear();
        this._tallDriftCounts.clear();
        this._fullRedraw.clear();
        this._dirtyRects.clear();
        this._deferred = [];
        this._deferredIds.clear();
        this._replacedHold.clear();
        this._fading.clear();
        this._chunkFading.clear();
        this._baseCanvasPool.length = 0;
        this._pendingUploads.clear();
        this._uploadScheduled = false;
        if (this._flushRafId && typeof cancelAnimationFrame === 'function') {
            try {
                cancelAnimationFrame(this._flushRafId);
            }
            catch { /* empty */ }
        }
        this._flushRafId = 0;
        if (this._uploadRafId && typeof cancelAnimationFrame === 'function') {
            try {
                cancelAnimationFrame(this._uploadRafId);
            }
            catch { /* empty */ }
        }
        this._uploadRafId = 0;
        this._lastFlushTick = -1;
        this._stopClock();
        for (const key of [...this.chunks.keys()])
            this._destroyChunk(key);
        this._dirty.clear();
        // elevation layers die alongside their chunks (sprites were already destroyed above)
        for (const c of this._elevContainers.values()) {
            try {
                c.destroy({ children: true });
            }
            catch { /* empty */ }
        }
        this._elevContainers.clear();
        // tile overlays (child sprites parented to external tile meshes) take their textures with them
        for (const tid of [...this._overlays.keys()])
            this._destroyOverlay(tid);
    }
    rebuildFrom(stains) {
        this.clear();
        this.addStains(stains, { defer: false });
        this._needsPostRebuildCull = true;
        this._cullChunks();
    }
    destroy() {
        // CLEAR BEFORE setting the flag: clear() bails early on the `_destroyed` guard,
        // so reversing the order leaked all chunks/overlays/elevation layers (and their
        // textures in PIXI's global TextureCache) — ~1 MB per chunk accumulating on every scene switch.
        this.clear();
        this._destroyed = true;
        this._stopClock();
        if (this._panCullHook) {
            try {
                Hooks.off('canvasPan', this._panCullHook);
            }
            catch { /* empty */ }
            this._panCullHook = null;
        }
        // explicitly detach any pending addOnce flush: it would bail early on
        // `_destroyed` anyway, but avoid leaving dead callbacks on the persistent canvas ticker
        try {
            canvas.app?.ticker?.remove(this._flushOnce);
        }
        catch { /* empty */ }
        try {
            canvas.app?.ticker?.remove(this._flushPendingUploadsOnce);
        }
        catch { /* empty */ }
        this._scratchCarve = null;
        this._scratchMask = null;
        this._scratchOverlayCarve = null;
        this._scratchOverlayMask = null;
        this._hfOutCanvas = null;
        this._hfShadowCanvas = null;
        this._hfBodyCanvas = null;
        this._hfMaskCanvas = null;
        this._hfOutImg = null;
        this._hfShadowImg = null;
        this._hfBodyImg = null;
        this._hfMaskImg = null;
        this._hfOutU32 = null;
        this._hfShadowU32 = null;
        this._hfBodyU32 = null;
        this._hfDirtyBodySlot = null; // compact CPU-backed scratch tile for dirty-rect blitting (avoids 22 MB full-canvas GPU re-upload!)
        this._hfDirtyAuxSlot = null; // compact CPU-backed scratch tile for dirty-rect shadow/out blitting
        this._hfBlockMask = null;
        this._hfBlockMaxH = null;
        this._hfBlockMinH = null;
        this._hfBlockUpMaxH = null;
        this._hfChangedBlkMask = null;
        this._hfChangedBlkMaxH = null;
        this._hfMeltBlkMask = null;
        this._hfH = null;
        this._hfH2 = null;
        this._hfTierAcc = null;
        this._hfSnowId = null;
        this._hfTierId = null;
        this._hfMaskBuf = null;
        this._hfTintR = null;
        this._hfTintG = null;
        this._hfTintB = null;
        this._hfTintA = null;
        this._hfTierTintR = null;
        this._hfTierTintG = null;
        this._hfTierTintB = null;
        this._hfTierTintA = null;
        this._hfBloodR = null;
        this._hfBloodG = null;
        this._hfBloodB = null;
        this._hfBloodCore = null;
        this._hfBloodHalo = null;
        this._hfBloodDry = null;
    }
    /* -------------------------------- rendering -------------------------------- */
    _touch(x, y, r, e = 0, lvl = '') {
        r = Math.min(r, MAX_SPAN_R);
        const cx0 = Math.floor((x - r) / CHUNK), cx1 = Math.floor((x + r) / CHUNK);
        const cy0 = Math.floor((y - r) / CHUNK), cy1 = Math.floor((y + r) / CHUNK);
        for (let cx = cx0; cx <= cx1; cx++) {
            for (let cy = cy0; cy <= cy1; cy++)
                this._dirty.add(_key(e, cx, cy, lvl));
        }
    }
    _requestFlush() {
        if (this._flushScheduled || this._flushRafId || this._destroyed)
            return;
        this._flushScheduled = true;
        try {
            canvas.app.ticker.addOnce(this._flushOnce);
        }
        catch (e) {
            this._flushScheduled = false;
            console.error(`${MODULE_ID} | blood flush scheduling failed`, e);
        }
    }
    /**
     * Schedule a continuation flush strictly on the NEXT animation frame.
     * PIXI.Ticker executes newly added `addOnce` callbacks inside the SAME `ticker.update()` loop,
     * which otherwise defeated `FLUSH_SNOW_BUDGET_MS` by re-entering `flush()` 4–10× in one frame!
     */
    _requestNextFrameFlush() {
        if (this._destroyed || !this._dirty.size || this._flushRafId)
            return;
        const hasTickerStamp = typeof canvas?.app?.ticker?.lastTime === 'number';
        if (hasTickerStamp && typeof requestAnimationFrame === 'function') {
            this._flushRafId = requestAnimationFrame(() => {
                this._flushRafId = 0;
                if (!this._destroyed && this._dirty.size)
                    this._requestFlush();
            });
        }
        else {
            this._requestFlush();
        }
    }
    /**
     * Full rebake of ALL live chunks and overlays (via `_fullRedraw` — otherwise
     * the fast path would only append tails, leaving aging/washout invisible).
     */
    refreshAll() {
        if (this._destroyed || !this.stains.length)
            return;
        for (const key of this.chunks.keys()) {
            this._markFullChunk(key);
            this._dirty.add(key);
        }
        for (const tid of this._overlays.keys()) {
            const rec = this._overlays.get(tid);
            if (rec)
                rec.needFull = true;
            this._dirty.add(this._overlayKey(tid));
        }
        this._requestFlush();
    }
    /**
     * Targeted rebake of ONLY chunks and overlays containing blood stains (`m === 0`).
     * Invoked on hourly world-time jumps (`updateWorldTime`) and rain weather transitions:
     * snow-only chunks (`m === 2`) neither dry nor wash away like blood, so advancing time
     * never rebakes their `snowBase` caches or `1024×1024` textures (0 ms frame hit)!
     */
    refreshAging() {
        if (this._destroyed || !this.stains.length)
            return;
        for (const key of this.chunks.keys()) {
            if ((this._bloodCounts.get(key) || 0) > 0) {
                this._markFullChunk(key);
                this._dirty.add(key);
            }
        }
        for (const [tid, rec] of this._overlays) {
            if (!rec)
                continue;
            let hasBlood = false;
            for (const st of rec.stains) {
                if ((Number(st.m) || 0) === 0) {
                    hasBlood = true;
                    break;
                }
            }
            if (hasBlood) {
                rec.needFull = true;
                this._dirty.add(this._overlayKey(tid));
            }
        }
        if (this._dirty.size)
            this._requestFlush();
    }
    /**
     * Redraw dirty chunks — at most FLUSH_BUDGET per frame, rolling the remainder
     * over to the next frame (a long trail must not swallow an entire frame).
     */
    flush(fromTicker = false) {
        if (fromTicker)
            this._flushScheduled = false;
        this._frameUploads = 0;
        if (this._destroyed || !this._dirty.size)
            return;
        const tickStamp = canvas?.app?.ticker?.lastTime;
        if (fromTicker && typeof tickStamp === 'number' && tickStamp === this._lastFlushTick) {
            this._requestNextFrameFlush();
            return;
        }
        if (typeof tickStamp === 'number')
            this._lastFlushTick = tickStamp;
        this._flushSeq++;
        // snapshot aging context ONCE per flush (per-stain settings.get
        // across a 5-10k stain bake was a measurable bottleneck)
        this._age = { on: _agingOn(), hours: _dryHours(), wt: _worldTime() };
        let keys = [...this._dirty];
        // Viewport-first scheduling when multiple chunks are dirty (e.g. Boundless snowfall / brush strokes):
        // O(K) 3-bucket partition without `.sort()` or `.split()` allocations.
        if (keys.length > 2) {
            const vp = getViewportWorldRect(0.25);
            if (vp) {
                const b0 = [];
                const b1 = [];
                const b2 = [];
                for (let i = 0; i < keys.length; i++) {
                    const k = keys[i];
                    if (k.charCodeAt(0) === 111 && k.charCodeAt(1) === 58) { // 'o:'
                        b0.push(k);
                        continue;
                    }
                    const bar = k.indexOf('|');
                    const comma = bar >= 0 ? k.indexOf(',', bar + 1) : -1;
                    if (bar < 0 || comma < 0) {
                        b1.push(k);
                        continue;
                    }
                    const bar2 = k.indexOf('|', comma + 1);
                    const x0 = Number(k.slice(bar + 1, comma)) * CHUNK;
                    const y0 = Number(bar2 >= 0 ? k.slice(comma + 1, bar2) : k.slice(comma + 1)) * CHUNK;
                    if (x0 + CHUNK < vp.x0 || x0 > vp.x1 || y0 + CHUNK < vp.y0 || y0 > vp.y1)
                        b2.push(k);
                    else
                        b0.push(k);
                }
                keys = b0.concat(b1, b2);
            }
        }
        const flushStart = performance.now();
        const nativeCanvas = _isNativeCanvas2D();
        const masks = BloodAtlas.maskCanvases?.();
        const atlasCold = !masks?.blood && !masks?.snow && !BloodAtlas.hasSnowAlbedo();
        let deadline = (nativeCanvas && !atlasCold) ? flushStart + FLUSH_TIME_BUDGET_MS : Infinity;
        let hasSnowBudget = false;
        let done = 0, overlays = 0;
        for (let i = 0; i < keys.length && done < FLUSH_BUDGET; i++) {
            const key = keys[i];
            const isOverlay = key.startsWith('o:');
            // 'o:<tileId>' is a tile overlay; otherwise 'e|cx,cy' chunk. Overlays
            // cost far more (full bake + texture upload) — allow fewer per frame
            if (isOverlay && overlays >= OVERLAY_FLUSH_BUDGET)
                continue;
            const isSnowChunk = !isOverlay && ((this._lowSnowCounts.get(key) || 0) > 0 || (this._driftCounts.get(key) || 0) > 0);
            // Coalesce rapid 60-144 Hz snow-brush base bakes to the GPU upload cadence (`CHUNK_UPLOAD_MS`):
            // never burn CPU baking intermediate snow heightfield frames that `_uploadChunkTex` would skip anyway!
            if (fromTicker && nativeCanvas && isSnowChunk) {
                const chRef = this.chunks.get(key);
                if (chRef?.baked &&
                    (chRef.hfBaseDirtyRect || chRef.hfCacheDirtyRect) &&
                    flushStart - (chRef.lastUpload ?? -1e9) < CHUNK_UPLOAD_MS) {
                    continue;
                }
            }
            if (nativeCanvas && !atlasCold && isSnowChunk && !hasSnowBudget) {
                hasSnowBudget = true;
                deadline = flushStart + FLUSH_SNOW_BUDGET_MS;
            }
            // time-budget guard: eraser/reconcile/snow brush can queue up to 8 DENSE bakes in one frame —
            // defer the rest while preserving key order; done === 0 always guarantees forward progress
            if (done > 0 && performance.now() > deadline)
                break;
            this._dirty.delete(key);
            if (isOverlay) {
                overlays++;
                this._flushOverlay(key.slice(2));
            }
            else {
                try {
                    this._flushChunk(key);
                }
                catch (e) {
                    console.error(`${MODULE_ID} | blood chunk bake failed (${key})`, e);
                }
            }
            done++;
            if (deadline === Infinity && nativeCanvas) {
                hasSnowBudget = isSnowChunk;
                deadline = flushStart + (isSnowChunk ? FLUSH_SNOW_BUDGET_MS : FLUSH_TIME_BUDGET_MS);
            }
        }
        if (this._dirty.size) {
            if (fromTicker)
                this._requestNextFrameFlush();
            else
                this._requestFlush();
        }
        else if (this._needsPostRebuildCull) {
            this._needsPostRebuildCull = false;
            this._cullChunks();
        }
        else if (done > 0) {
            const px = this.chunkPixelSize;
            if ((this.chunks.size + this._overlays.size) * px * px * 4 > CHUNK_VRAM_BUDGET_BYTES) {
                this._cullChunks();
            }
        }
    }
    /* --------------------- deferred and fading stains --------------------- */
    _ensureClock() {
        if (this._clock || this._destroyed || !canvas?.app?.ticker)
            return;
        if (!this._deferred.length && !this._fading.size)
            return;
        this._clock = () => this._tickClock();
        canvas.app.ticker.add(this._clock);
    }
    _stopClock() {
        if (!this._clock)
            return;
        try {
            canvas.app?.ticker?.remove(this._clock);
        }
        catch { /* empty */ }
        this._clock = null;
    }
    /** Activate due deferred stains and advance active fade animations. */
    _tickClock() {
        if (this._destroyed) {
            this._stopClock();
            return;
        }
        const now = simNowMs();
        let changed = false;
        if (this._deferred.length) {
            // single-pass in-place compaction: running two filter() calls per frame during a
            // deferred cascade (staggered burst `d`) previously churned O(D) garbage every frame
            const due = [];
            let w = 0;
            for (let i = 0; i < this._deferred.length; i++) {
                const e = this._deferred[i];
                if (e.due <= now)
                    due.push(e);
                else
                    this._deferred[w++] = e;
            }
            this._deferred.length = w;
            if (due.length) {
                changed = true;
                for (const e of due) {
                    if (e.replacePrev) {
                        const prev = e.replacePrev;
                        this._removeSingleStain(prev);
                        this._ids.delete(prev.i);
                        if (prev.tid) {
                            const rec = this._overlays.get(prev.tid);
                            if (rec) {
                                rec.stains.delete(prev);
                                rec.needFull = true;
                            }
                        }
                        else {
                            const keys = this._memberKeys(prev);
                            this._invalidateSnowBaseForStain(prev, keys);
                            this._markDirtyStain(prev, keys);
                            this._unindexStain(prev, keys);
                        }
                    }
                    this._activate(e.st, now, !e.replacePrev); // replacing an existing stain (trampled snow) must not dip to 0 alpha at fade start
                }
            }
        }
        if (this._fading.size) {
            // deleting the CURRENT entry during Map iteration is spec-legal — no spread copy needed
            for (const [, f] of this._fading) {
                const p = Math.min(1, (now - f.start) / Math.max(1, f.ms));
                if (p >= 1) {
                    this._deleteFading(f.st.i);
                    // stain is now static: if the chunk contains snow trenches (hasCarve) or snow,
                    // update only its local rectangle in snowBase and dirtyRect without resetting the whole chunk;
                    // otherwise mark the full chunk for redraw (flattening the two-layer animation base)
                    if (!f.st.tid) {
                        for (const mk of this._memberKeys(f.st)) {
                            const ch = this.chunks.get(mk);
                            const hasCarve = Boolean(ch?.hasCarve || (this._carveMembers.get(mk)?.size ?? 0) > 0);
                            const hasSnow = (this._lowSnowCounts.get(mk) || 0) > 0 || (this._driftCounts.get(mk) || 0) > 0;
                            if ((hasCarve || hasSnow) && ch?.baked) {
                                this._invalidateSnowBaseForStain(f.st, [mk]);
                                this._markDirtyStain(f.st, [mk]);
                            }
                            else if (!ch?.base) {
                                this._markFullChunk(mk);
                            }
                        }
                    }
                    // tile overlay: without this, coalescing with a newly activated stain would take
                    // the fast path, drawing only the TAIL (id > maxId) and leaving the finished stain
                    // permanently stuck at its last quantized fade step (up to −12.5% alpha) — force a full rebake
                    else {
                        const rec = this._overlays.get(f.st.tid);
                        if (rec)
                            rec.needFull = true;
                    }
                    this._touchStain(f.st);
                    changed = true;
                }
                else {
                    // quantization: redraw only when crossing a progress step boundary. Tile overlays
                    // rebake their ENTIRE area — so they use half as many steps
                    const steps = f.st.tid ? FADE_STEPS_OVERLAY : FADE_STEPS;
                    const step = Math.floor(p * steps);
                    if (step > f.step) {
                        f.step = step;
                        changed = true;
                        if (!f.st.tid) {
                            for (const mk of this._memberKeys(f.st)) {
                                const ch = this.chunks.get(mk);
                                const hasCarve = Boolean(ch?.hasCarve || (this._carveMembers.get(mk)?.size ?? 0) > 0);
                                const hasSnow = (this._lowSnowCounts.get(mk) || 0) > 0 || (this._driftCounts.get(mk) || 0) > 0;
                                if ((hasCarve || hasSnow) && ch?.baked) {
                                    this._invalidateSnowBaseForStain(f.st, [mk]);
                                    this._markDirtyStain(f.st, [mk]);
                                }
                            }
                        }
                        this._touchStain(f.st);
                    }
                }
            }
        }
        // schedule flush only when deferred/fading actually mutated a chunk (avoids idle per-frame flush checks)
        if (changed)
            this._requestFlush();
        if (!this._deferred.length && !this._fading.size)
            this._stopClock();
    }
    _flushChunk(key) {
        const parts = key.split('|');
        const e = Number(parts[0]);
        const [cx, cy] = parts[1].split(',').map(Number);
        const lvl = parts[2] || '';
        const elevKey = _elevKey(e, lvl);
        const ox = cx * CHUNK, oy = cy * CHUNK;
        // members from sorted array cache (avoiding `[...set].sort()` on every
        // flush — which previously allocated + ran O(N log N) on EVERY brush-stroke frame)
        const members = this._membersSorted(key);
        let chunk = this.chunks.get(key);
        if (!members.length) {
            this._members.delete(key);
            this._sorted.delete(key);
            this._carveMembers.delete(key);
            this._bloodMembers.delete(key);
            this._l1Members.delete(key);
            this._bloodCounts.delete(key);
            this._nonSnowCounts.delete(key);
            this._lowSnowCounts.delete(key);
            this._medSnowCounts.delete(key);
            this._driftCounts.delete(key);
            this._tallDriftCounts.delete(key);
            this._fullRedraw.delete(key);
            this._dirtyRects.delete(key);
            if (chunk)
                this._destroyChunk(key);
            // tear down empty elevation containers so only occupied elevations live on the scene
            const cont = this._elevContainers.get(elevKey);
            if (cont && !cont.children.length) {
                this._elevContainers.delete(elevKey);
                try {
                    cont.destroy({ children: true });
                }
                catch { /* empty */ }
            }
            return;
        }
        const lastId = members[members.length - 1].i;
        // FAST PATH (brush stroke / fresh trail): chunk exists and has no removals,
        // animations, snow, or carved snow footprints/trenches — new stains are simply
        // APPENDED on top (IDs are monotonic, so appending the tail preserves draw order).
        // IMPORTANT: if the chunk contains or gains carved snow footprints/trenches (`hasCarve`),
        // the fast path with `this._drawStain` is FORBIDDEN — otherwise a trench would draw as
        // a dull gray smudge over snow without 3D relief or pixel-perfect masking, and then
        // snap to a different appearance on the next `dirtyRect` redraw!
        const fadeSet = this._fading.size > 0 ? this._chunkFading.get(key) : null;
        const animated = Boolean(fadeSet && fadeSet.size > 0);
        const hasCarveInChunk = Boolean(chunk?.hasCarve || (this._carveMembers.get(key)?.size ?? 0) > 0);
        const hasSnowInChunk = (this._lowSnowCounts.get(key) || 0) > 0 || (this._driftCounts.get(key) || 0) > 0;
        if (chunk && !chunk.base && !this._fullRedraw.has(key) && !animated && !hasCarveInChunk && !hasSnowInChunk && lastId > chunk.maxId) {
            const tail = [];
            let mnX = Infinity, mnY = Infinity, mxX = -Infinity, mxY = -Infinity;
            for (let i = members.length - 1; i >= 0; i--) {
                const st = members[i];
                if (st.i <= chunk.maxId)
                    break;
                tail.push(st);
                const sr = this._stainSpanRadius(st);
                const px0 = (st.x - sr - ox) * this.scale - 2;
                const py0 = (st.y - sr - oy) * this.scale - 2;
                const px1 = (st.x + sr - ox) * this.scale + 2;
                const py1 = (st.y + sr - oy) * this.scale + 2;
                if (px0 < mnX)
                    mnX = px0;
                if (py0 < mnY)
                    mnY = py0;
                if (px1 > mxX)
                    mxX = px1;
                if (py1 > mxY)
                    mxY = py1;
            }
            tail.reverse();
            const { ctx } = chunk;
            ctx.setTransform(this.scale, 0, 0, this.scale, -ox * this.scale, -oy * this.scale);
            this._renderBaseMembersLayered(ctx, tail, null);
            ctx.setTransform(1, 0, 0, 1, 0, 0);
            chunk.maxId = lastId;
            const uRect = mxX > mnX && mxY > mnY ? { x0: mnX, y0: mnY, x1: mxX, y1: mxY } : null;
            this._uploadChunkTex(chunk, false, uRect);
            return;
        }
        // (Pure L1 snow chunks now route through the unified 3D heightfield + `canFastHfBasePatch` incremental path.)
        if (!chunk) {
            const px = this.chunkPixelSize;
            const canvasEl = document.createElement('canvas');
            canvasEl.width = canvasEl.height = px;
            const tex = PIXI.Texture.from(canvasEl);
            const sprite = new PIXI.Sprite(tex);
            sprite.position.set(ox, oy);
            sprite.width = CHUNK;
            sprite.height = CHUNK;
            sprite.eventMode = 'none';
            this._elevContainer(e, lvl).addChild(sprite);
            chunk = {
                canvas: canvasEl,
                ctx: canvasEl.getContext('2d'),
                tex,
                sprite,
                px,
                maxId: 0,
                base: null,
                baseMinFade: 0,
                lastFadeRect: null,
                baked: false,
                snowBase: null,
                snowMask: null,
                snowBaseValid: false,
                snowBaseDirty: false,
                snowBaseDirtyRect: null,
                snowBaseMaxId: 0,
                hasCarve: false,
                hfCache: null,
                hfCacheDirtyRect: null,
                hfBaseDirtyRect: null,
                hfExtraDirtyRect: null,
                hfUnderlay: null,
                hfUnderlayValid: false,
                lastUpload: -1e9,
                texDirty: false,
                uploadTimer: null,
                uploadRect: null,
                uploadFull: false,
                _hiddenSince: null
            };
            this.chunks.set(key, chunk);
        }
        // TWO-LAYER animation baking (for blood-only chunks without snow): the static BASE
        // is baked ONCE (using a pooled offscreen canvas to avoid 4 MB GC spikes per hit),
        // and each animation step recomposites + texSubImage2D-uploads ONLY the active fading bbox.
        if (animated && !this._fullRedraw.has(key) && !hasCarveInChunk && !hasSnowInChunk) {
            let minFade = Infinity;
            for (const fid of fadeSet)
                if (fid < minFade)
                    minFade = fid;
            const startIdx = _lowerBoundById(members, minFade);
            let newlySettled = null;
            let gapTail = null;
            let rebuiltBaseFromScratch = false;
            if (!chunk.base || minFade < chunk.baseMinFade) {
                const hadBase = Boolean(chunk.base);
                const bcv = chunk.base ?? this._acquireBaseCanvas(chunk.px);
                const bctx = bcv.getContext('2d');
                if (hadBase) {
                    bctx.setTransform(1, 0, 0, 1, 0, 0);
                    bctx.clearRect(0, 0, chunk.px, chunk.px);
                }
                if (chunk.baked && chunk.maxId > 0 && !hadBase && minFade > chunk.maxId) {
                    bctx.drawImage(chunk.canvas, 0, 0);
                    const gapStart = _lowerBoundById(members, chunk.maxId + 1);
                    if (gapStart < startIdx) {
                        gapTail = members.slice(gapStart, startIdx);
                        bctx.setTransform(this.scale, 0, 0, this.scale, -ox * this.scale, -oy * this.scale);
                        this._renderBaseMembersLayered(bctx, gapTail, null);
                        bctx.setTransform(1, 0, 0, 1, 0, 0);
                    }
                }
                else {
                    rebuiltBaseFromScratch = true;
                    if (startIdx > 0) {
                        bctx.setTransform(this.scale, 0, 0, this.scale, -ox * this.scale, -oy * this.scale);
                        this._renderBaseMembersLayered(bctx, members.slice(0, startIdx), null);
                        bctx.setTransform(1, 0, 0, 1, 0, 0);
                    }
                }
                chunk.base = bcv;
                chunk.baseMinFade = minFade;
            }
            else if (minFade > chunk.baseMinFade) {
                const s0 = _lowerBoundById(members, chunk.baseMinFade);
                if (s0 < startIdx) {
                    newlySettled = members.slice(s0, startIdx);
                    const bctx = chunk.base.getContext('2d');
                    bctx.setTransform(this.scale, 0, 0, this.scale, -ox * this.scale, -oy * this.scale);
                    this._renderBaseMembersLayered(bctx, newlySettled, null);
                    bctx.setTransform(1, 0, 0, 1, 0, 0);
                }
                chunk.baseMinFade = minFade;
            }
            const activeFade = members.slice(startIdx);
            const { ctx, px } = chunk;
            let mnX = Infinity, mnY = Infinity, mxX = -Infinity, mxY = -Infinity;
            const growBounds = (st) => {
                const sr = this._stainSpanRadius(st);
                const bx0 = (st.x - sr - ox) * this.scale - 4;
                const by0 = (st.y - sr - oy) * this.scale - 4;
                const bx1 = (st.x + sr - ox) * this.scale + 4;
                const by1 = (st.y + sr - oy) * this.scale + 4;
                if (bx0 < mnX)
                    mnX = bx0;
                if (by0 < mnY)
                    mnY = by0;
                if (bx1 > mxX)
                    mxX = bx1;
                if (by1 > mxY)
                    mxY = by1;
            };
            for (let i = 0; i < activeFade.length; i++)
                growBounds(activeFade[i]);
            if (newlySettled)
                for (let i = 0; i < newlySettled.length; i++)
                    growBounds(newlySettled[i]);
            if (gapTail)
                for (let i = 0; i < gapTail.length; i++)
                    growBounds(gapTail[i]);
            const prevRect = chunk.lastFadeRect;
            if (prevRect) {
                if (prevRect.x0 < mnX)
                    mnX = prevRect.x0;
                if (prevRect.y0 < mnY)
                    mnY = prevRect.y0;
                if (prevRect.x1 > mxX)
                    mxX = prevRect.x1;
                if (prevRect.y1 > mxY)
                    mxY = prevRect.y1;
            }
            const rx0 = Math.max(0, Math.floor(mnX));
            const ry0 = Math.max(0, Math.floor(mnY));
            const rx1 = Math.min(px, Math.ceil(mxX));
            const ry1 = Math.min(px, Math.ceil(mxY));
            const rw = rx1 - rx0, rh = ry1 - ry0;
            const useSubClip = !rebuiltBaseFromScratch && chunk.baked && rw > 0 && rh > 0 && rw * rh < px * px * 0.72;
            if (useSubClip) {
                ctx.save();
                ctx.setTransform(1, 0, 0, 1, 0, 0);
                ctx.beginPath();
                ctx.rect(rx0, ry0, rw, rh);
                ctx.clip();
                ctx.clearRect(rx0, ry0, rw, rh);
                ctx.drawImage(chunk.base, rx0, ry0, rw, rh, rx0, ry0, rw, rh);
                ctx.setTransform(this.scale, 0, 0, this.scale, -ox * this.scale, -oy * this.scale);
                this._renderBaseMembersLayered(ctx, activeFade, null);
                ctx.restore();
            }
            else {
                ctx.setTransform(1, 0, 0, 1, 0, 0);
                ctx.clearRect(0, 0, px, px);
                ctx.drawImage(chunk.base, 0, 0);
                ctx.setTransform(this.scale, 0, 0, this.scale, -ox * this.scale, -oy * this.scale);
                this._renderBaseMembersLayered(ctx, activeFade, null);
                ctx.setTransform(1, 0, 0, 1, 0, 0);
            }
            // Track active fading bbox for the next step (in case a stain finishes or is erased mid-fade)
            let actX0 = Infinity, actY0 = Infinity, actX1 = -Infinity, actY1 = -Infinity;
            for (let i = 0; i < activeFade.length; i++) {
                const st = activeFade[i];
                const sr = this._stainSpanRadius(st);
                const bx0 = (st.x - sr - ox) * this.scale - 4;
                const by0 = (st.y - sr - oy) * this.scale - 4;
                const bx1 = (st.x + sr - ox) * this.scale + 4;
                const by1 = (st.y + sr - oy) * this.scale + 4;
                if (bx0 < actX0)
                    actX0 = bx0;
                if (by0 < actY0)
                    actY0 = by0;
                if (bx1 > actX1)
                    actX1 = bx1;
                if (by1 > actY1)
                    actY1 = by1;
            }
            chunk.lastFadeRect = actX1 > actX0 && actY1 > actY0
                ? { x0: Math.max(0, Math.floor(actX0)), y0: Math.max(0, Math.floor(actY0)), x1: Math.min(px, Math.ceil(actX1)), y1: Math.min(px, Math.ceil(actY1)) }
                : null;
            chunk.maxId = lastId;
            chunk.baked = true;
            const uploadRect = useSubClip ? { x0: rx0, y0: ry0, x1: rx1, y1: ry1 } : null;
            this._uploadChunkTex(chunk, _isNativeCanvas2D(), uploadRect);
            return;
        }
        if (chunk.base && !animated && !this._fullRedraw.has(key) && !hasCarveInChunk && !hasSnowInChunk) {
            const { ctx, px } = chunk;
            const s0 = _lowerBoundById(members, chunk.baseMinFade);
            const tailSettled = s0 < members.length ? members.slice(s0) : [];
            let mnX = Infinity, mnY = Infinity, mxX = -Infinity, mxY = -Infinity;
            for (let i = 0; i < tailSettled.length; i++) {
                const st = tailSettled[i];
                const sr = this._stainSpanRadius(st);
                const bx0 = (st.x - sr - ox) * this.scale - 4;
                const by0 = (st.y - sr - oy) * this.scale - 4;
                const bx1 = (st.x + sr - ox) * this.scale + 4;
                const by1 = (st.y + sr - oy) * this.scale + 4;
                if (bx0 < mnX)
                    mnX = bx0;
                if (by0 < mnY)
                    mnY = by0;
                if (bx1 > mxX)
                    mxX = bx1;
                if (by1 > mxY)
                    mxY = by1;
            }
            if (chunk.lastFadeRect) {
                if (chunk.lastFadeRect.x0 < mnX)
                    mnX = chunk.lastFadeRect.x0;
                if (chunk.lastFadeRect.y0 < mnY)
                    mnY = chunk.lastFadeRect.y0;
                if (chunk.lastFadeRect.x1 > mxX)
                    mxX = chunk.lastFadeRect.x1;
                if (chunk.lastFadeRect.y1 > mxY)
                    mxY = chunk.lastFadeRect.y1;
            }
            const rx0 = Math.max(0, Math.floor(mnX));
            const ry0 = Math.max(0, Math.floor(mnY));
            const rx1 = Math.min(px, Math.ceil(mxX));
            const ry1 = Math.min(px, Math.ceil(mxY));
            const rw = rx1 - rx0, rh = ry1 - ry0;
            const useSubClip = chunk.baked && rw > 0 && rh > 0 && rw * rh < px * px * 0.72;
            if (useSubClip) {
                ctx.save();
                ctx.setTransform(1, 0, 0, 1, 0, 0);
                ctx.beginPath();
                ctx.rect(rx0, ry0, rw, rh);
                ctx.clip();
                ctx.clearRect(rx0, ry0, rw, rh);
                ctx.drawImage(chunk.base, rx0, ry0, rw, rh, rx0, ry0, rw, rh);
                if (tailSettled.length) {
                    ctx.setTransform(this.scale, 0, 0, this.scale, -ox * this.scale, -oy * this.scale);
                    this._renderBaseMembersLayered(ctx, tailSettled, null);
                }
                ctx.restore();
            }
            else {
                ctx.setTransform(1, 0, 0, 1, 0, 0);
                ctx.clearRect(0, 0, px, px);
                ctx.drawImage(chunk.base, 0, 0);
                ctx.setTransform(this.scale, 0, 0, this.scale, -ox * this.scale, -oy * this.scale);
                if (tailSettled.length)
                    this._renderBaseMembersLayered(ctx, tailSettled, null);
                ctx.setTransform(1, 0, 0, 1, 0, 0);
            }
            this._releaseBaseCanvas(chunk);
            chunk.maxId = lastId;
            chunk.baked = true;
            this._uploadChunkTex(chunk, false, useSubClip ? { x0: rx0, y0: ry0, x1: rx1, y1: ry1 } : null);
            return;
        }
        // LOCALIZED DIRTY-RECT BAKE (stepping in snow / snow brush stroke / eraser inside an already baked chunk):
        // when the chunk is already baked (`chunk.baked`) and `drect` is valid, redraw ONLY
        // the pixel sub-rectangle `(rx0, ry0, rw, rh)` in strict topographic order!
        // In real Canvas2D, oversized dirty regions (e.g. giant eraser, clearMaterial, rain wash)
        // are time-sliced into horizontal strips so a single dense rebake never drops frames.
        const wasBaked = Boolean(chunk.baked);
        const nativeCanvas = _isNativeCanvas2D();
        const hasDeepSnow = _hasRealCanvas2D()
            ? hasSnowInChunk
            : ((this._medSnowCounts.get(key) || 0) > 0 || (this._driftCounts.get(key) || 0) > 0);
        let drect = this._dirtyRects.get(key);
        this._dirtyRects.delete(key);
        if (wasBaked && nativeCanvas && !drect && (!animated || hasCarveInChunk || hasSnowInChunk) && (!hasDeepSnow || chunk.hfCache)) {
            if (hasSnowInChunk || members.length >= STRIP_BLOOD_MIN_STAINS) {
                drect = { x0: ox, y0: oy, x1: ox + CHUNK, y1: oy + CHUNK };
            }
        }
        if (wasBaked && (!animated || hasCarveInChunk || hasSnowInChunk) && drect) {
            if (chunk.snowBaseDirtyRect) {
                const sdr = chunk.snowBaseDirtyRect;
                if (sdr.x0 < drect.x0)
                    drect.x0 = sdr.x0;
                if (sdr.y0 < drect.y0)
                    drect.y0 = sdr.y0;
                if (sdr.x1 > drect.x1)
                    drect.x1 = sdr.x1;
                if (sdr.y1 > drect.y1)
                    drect.y1 = sdr.y1;
            }
            // If tail stains (id > chunk.maxId) were added on the same frame prior to `_fullRedraw` being set,
            // expand `drect` by their bounds so they are guaranteed to be rendered as well.
            // In real Canvas2D mode, use tight `_stainDirtyBounds` (keeps `scale = 1.0` step bakes ~144x144 instead of ~312x312).
            const useTightDirty = _hasRealCanvas2D();
            for (let i = members.length - 1; i >= 0; i--) {
                const m = members[i];
                if (m.i <= chunk.maxId)
                    break;
                if (useTightDirty) {
                    const db = this._stainDirtyBounds(m);
                    if (db.x0 < drect.x0)
                        drect.x0 = db.x0;
                    if (db.y0 < drect.y0)
                        drect.y0 = db.y0;
                    if (db.x1 > drect.x1)
                        drect.x1 = db.x1;
                    if (db.y1 > drect.y1)
                        drect.y1 = db.y1;
                }
                else {
                    const mr = this._stainSpanRadius(m);
                    if (m.x - mr < drect.x0)
                        drect.x0 = m.x - mr;
                    if (m.y - mr < drect.y0)
                        drect.y0 = m.y - mr;
                    if (m.x + mr > drect.x1)
                        drect.x1 = m.x + mr;
                    if (m.y + mr > drect.y1)
                        drect.y1 = m.y + mr;
                }
            }
            const cset = this._carveMembers.get(key);
            const hasL1Frost = !_hasRealCanvas2D() && (this._lowSnowCounts.get(key) || 0) > (this._medSnowCounts.get(key) || 0);
            const hasNonSnowInChunk = (this._nonSnowCounts.get(key) || 0) > 0;
            // Fast incremental L1-footprint path (real Canvas2D):
            // When ONLY new L1 FOOTPRINT stains arrived (`id > chunk.maxId`) on an already-baked chunk
            // without overlapping any prior FOOTPRINT in their tight bbox `fb`, composite them directly
            // over `chunk.canvas` (and `chunk.hfUnderlay` in mixed chunks when `fb` is outside L2+ snow)
            // using only the 1..5 intersecting L1 frost stains instead of redrawing 2000+ blood stains!
            let hasNewL1Print = false;
            let newL1PrintsForHf = null;
            if (hasL1Frost) {
                const l1set = this._l1Members.get(key);
                if (l1set && l1set.size > 0) {
                    const newL1Prints = [];
                    let onlyNewPrints = Boolean(useTightDirty && !animated && !chunk.snowBaseDirty && !chunk.snowBaseDirtyRect && lastId > chunk.maxId);
                    for (let i = members.length - 1; i >= 0; i--) {
                        const m = members[i];
                        if (m.i <= chunk.maxId)
                            break;
                        if (m.t === STAIN.FOOTPRINT && this._isSnowCarveStain(m)) {
                            const mr = (Number(m.s) || 80) * 0.76;
                            let hitsL1 = false;
                            for (const l1 of l1set) {
                                const l1r = (Number(l1.s) || 80) * 0.60 + mr;
                                if (Math.abs(m.x - l1.x) <= l1r && Math.abs(m.y - l1.y) <= l1r) {
                                    hitsL1 = true;
                                    break;
                                }
                            }
                            if (hitsL1) {
                                hasNewL1Print = true;
                                newL1Prints.push(m);
                            }
                        }
                        else {
                            onlyNewPrints = false;
                        }
                    }
                    if (newL1Prints.length > 0)
                        newL1PrintsForHf = newL1Prints;
                    if (hasNewL1Print && onlyNewPrints && newL1Prints.length > 0 && (!hasDeepSnow || (chunk.hfCache?.H && !chunk.hfCacheDirtyRect))) {
                        newL1Prints.sort((a, b) => a.i - b.i);
                        let fMinX = Infinity, fMinY = Infinity, fMaxX = -Infinity, fMaxY = -Infinity;
                        for (let k = 0; k < newL1Prints.length; k++) {
                            const fp = newL1Prints[k];
                            const fr = (Number(fp.s) || 80) * 0.72;
                            if (fp.x - fr < fMinX)
                                fMinX = fp.x - fr;
                            if (fp.y - fr < fMinY)
                                fMinY = fp.y - fr;
                            if (fp.x + fr > fMaxX)
                                fMaxX = fp.x + fr;
                            if (fp.y + fr > fMaxY)
                                fMaxY = fp.y + fr;
                        }
                        // Verify no older FOOTPRINT overlaps `fb` (preserves exact batch wall->bed compositing parity)
                        let overlapsOlderPrint = false;
                        if (cset && cset.size > newL1Prints.length) {
                            for (const old of cset) {
                                if (old.i > chunk.maxId || old.t !== STAIN.FOOTPRINT)
                                    continue;
                                const or = (Number(old.s) || 80) * 0.72;
                                if (old.x + or >= fMinX && old.x - or <= fMaxX && old.y + or >= fMinY && old.y - or <= fMaxY) {
                                    overlapsOlderPrint = true;
                                    break;
                                }
                            }
                        }
                        // In mixed chunks (L1 + L2+), only fast-composite onto `chunk.canvas` when `fb` is completely free of L2+ snow
                        let hitsDeepSnow = false;
                        if (!overlapsOlderPrint && hasDeepSnow && chunk.hfCache?.H) {
                            const hc = chunk.hfCache;
                            const hX0 = Math.max(0, Math.floor(fMinX * 0.5) - hc.minGx - 2);
                            const hY0 = Math.max(0, Math.floor(fMinY * 0.5) - hc.minGy - 2);
                            const hX1 = Math.min(hc.w - 1, Math.ceil(fMaxX * 0.5) - hc.minGx + 2);
                            const hY1 = Math.min(hc.h - 1, Math.ceil(fMaxY * 0.5) - hc.minGy + 2);
                            const rawH = hc.H;
                            for (let hy = hY0; hy <= hY1 && !hitsDeepSnow; hy++) {
                                const row = hy * hc.w;
                                for (let hx = hX0; hx <= hX1; hx++) {
                                    if (rawH[row + hx] > 0.03) {
                                        hitsDeepSnow = true;
                                        break;
                                    }
                                }
                            }
                        }
                        if (!overlapsOlderPrint && !hitsDeepSnow) {
                            const l1Hits = [];
                            let l1MinX = Infinity, l1MinY = Infinity, l1MaxX = -Infinity, l1MaxY = -Infinity;
                            for (const l1 of l1set) {
                                const sr = (Number(l1.s) || 80) * 0.56;
                                if (l1.x + sr >= fMinX && l1.x - sr <= fMaxX && l1.y + sr >= fMinY && l1.y - sr <= fMaxY) {
                                    l1Hits.push(l1);
                                    if (l1.x - sr < l1MinX)
                                        l1MinX = l1.x - sr;
                                    if (l1.y - sr < l1MinY)
                                        l1MinY = l1.y - sr;
                                    if (l1.x + sr > l1MaxX)
                                        l1MaxX = l1.x + sr;
                                    if (l1.y + sr > l1MaxY)
                                        l1MaxY = l1.y + sr;
                                }
                            }
                            if (l1Hits.length > 0) {
                                const { ctx, px } = chunk;
                                const fx0 = Math.max(0, Math.floor((Math.max(fMinX, l1MinX) - ox) * this.scale) - 2);
                                const fy0 = Math.max(0, Math.floor((Math.max(fMinY, l1MinY) - oy) * this.scale) - 2);
                                const fx1 = Math.min(px, Math.ceil((Math.min(fMaxX, l1MaxX) - ox) * this.scale) + 2);
                                const fy1 = Math.min(px, Math.ceil((Math.min(fMaxY, l1MaxY) - oy) * this.scale) + 2);
                                const fw = fx1 - fx0, fh = fy1 - fy0;
                                if (fw > 0 && fh > 0) {
                                    if (!this._scratchMask || this._scratchMask.width < px || this._scratchMask.height < px) {
                                        this._scratchMask = document.createElement('canvas');
                                        this._scratchMask.width = Math.max(px, this._scratchMask.width || 0);
                                        this._scratchMask.height = Math.max(px, this._scratchMask.height || 0);
                                    }
                                    if (!this._scratchCarve || this._scratchCarve.width < px || this._scratchCarve.height < px) {
                                        this._scratchCarve = document.createElement('canvas');
                                        this._scratchCarve.width = Math.max(px, this._scratchCarve.width || 0);
                                        this._scratchCarve.height = Math.max(px, this._scratchCarve.height || 0);
                                    }
                                    const l1Canvas = this._scratchMask;
                                    const l1Ctx = l1Canvas.getContext('2d');
                                    const haloCanvas = this._scratchCarve;
                                    const haloCtx = haloCanvas.getContext('2d');
                                    const l1Pat = BloodAtlas.snowWorldPattern(haloCtx);
                                    l1Ctx.setTransform(1, 0, 0, 1, 0, 0);
                                    l1Ctx.globalCompositeOperation = 'source-over';
                                    l1Ctx.globalAlpha = 1;
                                    l1Ctx.clearRect(fx0, fy0, fw, fh);
                                    for (let k = 0; k < l1Hits.length; k++) {
                                        const s = l1Hits[k];
                                        const sr = (Number(s.s) || 80) * 0.56;
                                        if (l1Pat) {
                                            haloCtx.setTransform(1, 0, 0, 1, 0, 0);
                                            haloCtx.globalCompositeOperation = 'source-over';
                                            haloCtx.globalAlpha = 1;
                                            haloCtx.clearRect(fx0, fy0, fw, fh);
                                            haloCtx.setTransform(this.scale, 0, 0, this.scale, -ox * this.scale, -oy * this.scale);
                                            this._drawStain(haloCtx, s);
                                            haloCtx.save();
                                            haloCtx.globalCompositeOperation = 'source-atop';
                                            haloCtx.globalAlpha = 0.42;
                                            haloCtx.fillStyle = l1Pat;
                                            haloCtx.fillRect(s.x - sr, s.y - sr, sr * 2, sr * 2);
                                            haloCtx.restore();
                                            l1Ctx.setTransform(1, 0, 0, 1, 0, 0);
                                            l1Ctx.drawImage(haloCanvas, fx0, fy0, fw, fh, fx0, fy0, fw, fh);
                                        }
                                        else {
                                            l1Ctx.setTransform(this.scale, 0, 0, this.scale, -ox * this.scale, -oy * this.scale);
                                            this._drawStain(l1Ctx, s);
                                        }
                                    }
                                    haloCtx.setTransform(1, 0, 0, 1, 0, 0);
                                    haloCtx.globalCompositeOperation = 'source-over';
                                    haloCtx.globalAlpha = 1;
                                    haloCtx.clearRect(fx0, fy0, fw, fh);
                                    haloCtx.setTransform(this.scale, 0, 0, this.scale, -ox * this.scale, -oy * this.scale);
                                    for (let k = 0; k < newL1Prints.length; k++)
                                        this._drawSnowCarvePass(haloCtx, newL1Prints[k], 'wall');
                                    for (let k = 0; k < newL1Prints.length; k++)
                                        this._drawSnowCarvePass(haloCtx, newL1Prints[k], 'bed');
                                    haloCtx.setTransform(1, 0, 0, 1, 0, 0);
                                    haloCtx.globalCompositeOperation = 'destination-in';
                                    haloCtx.globalAlpha = 1;
                                    haloCtx.drawImage(l1Canvas, fx0, fy0, fw, fh, fx0, fy0, fw, fh);
                                    haloCtx.globalCompositeOperation = 'source-over';
                                    ctx.save();
                                    ctx.setTransform(1, 0, 0, 1, 0, 0);
                                    ctx.globalCompositeOperation = 'source-over';
                                    ctx.globalAlpha = 1;
                                    ctx.drawImage(haloCanvas, fx0, fy0, fw, fh, fx0, fy0, fw, fh);
                                    ctx.restore();
                                    if (chunk.hfUnderlayValid && chunk.hfUnderlay) {
                                        const uctx = chunk.hfUnderlay.getContext('2d');
                                        uctx.setTransform(1, 0, 0, 1, 0, 0);
                                        uctx.globalCompositeOperation = 'source-over';
                                        uctx.globalAlpha = 1;
                                        uctx.drawImage(haloCanvas, fx0, fy0, fw, fh, fx0, fy0, fw, fh);
                                        this._touchHfUse(chunk);
                                    }
                                }
                                chunk.hasCarve = true;
                                chunk.maxId = lastId;
                                this._uploadChunkTex(chunk, true, { x0: fx0, y0: fy0, x1: fx0 + fw, y1: fy0 + fh });
                                this._fullRedraw.delete(key);
                                return;
                            }
                        }
                    }
                }
            }
            const l1PrintBlocksFast = hasNewL1Print && Boolean(chunk.hfUnderlayValid && chunk.hfUnderlay);
            const canFastHfCarve = Boolean(useTightDirty &&
                !animated &&
                hasDeepSnow &&
                !l1PrintBlocksFast &&
                cset && cset.size > 0 &&
                chunk.hfCache?.H &&
                chunk.hfCache.w >= (CHUNK >> 1) + HF_CACHE_PAD_NW + HF_CACHE_PAD_SE &&
                !chunk.hfCacheDirtyRect &&
                !chunk.hfCache.carveDirty &&
                !chunk.snowBaseDirty &&
                !chunk.snowBaseDirtyRect);
            const bdrCheck = chunk.hfBaseDirtyRect;
            const bdrArea = bdrCheck ? (bdrCheck.x1 - bdrCheck.x0) * (bdrCheck.y1 - bdrCheck.y0) : 0;
            let hasUnbakedCarveTail = false;
            if (hasCarveInChunk && chunk.hfCache?.carvedH && !chunk.hfCache.carveDirty && bdrCheck) {
                const bakedIds = chunk.hfCache.bakedCarveIds;
                if (!bakedIds) {
                    hasUnbakedCarveTail = true;
                }
                else {
                    for (let i = members.length - 1; i >= 0; i--) {
                        const m = members[i];
                        if (m.i <= chunk.maxId)
                            break;
                        if (this._isSnowCarveStain(m) && !bakedIds.has(m.i)) {
                            hasUnbakedCarveTail = true;
                            break;
                        }
                    }
                }
            }
            const hasUsablePatchTarget = Boolean(chunk.hfCache?.H &&
                ((!hasCarveInChunk && chunk.hfCache.finalH && !chunk.hfCache.carvedH) ||
                    (hasCarveInChunk && chunk.hfCache.carvedH && chunk.hfCache.carveAcc && chunk.hfCache.bermAcc && !chunk.hfCache.carveTint && !hasUnbakedCarveTail)));
            const canFastHfBasePatch = Boolean(useTightDirty &&
                nativeCanvas &&
                !animated &&
                hasDeepSnow &&
                !canFastHfCarve &&
                hasUsablePatchTarget &&
                !chunk.hfCache.carveDirty &&
                !chunk.hfCache.baseTint &&
                chunk.hfCache.w >= (CHUNK >> 1) + HF_CACHE_PAD_NW + HF_CACHE_PAD_SE &&
                (!hasNonSnowInChunk || chunk.hfCache.snowId) &&
                bdrCheck &&
                bdrArea > 0 &&
                bdrArea <= 960 * 960 &&
                !chunk.snowBaseValid);
            // If a deep-snow chunk has no `hfCache` yet (e.g. previously L1/blood-only chunk or Tier-2 LRU eviction),
            // only bypass strip-slicing when the dirty region already spans a large chunk area (>= 35%):
            // small step/brush edits stay on the localized ~3-5 ms path instead of triggering a 50-120 ms main-thread stall!
            const prePx = chunk.px;
            const preRx0 = Math.max(0, Math.floor((drect.x0 - ox) * this.scale) - 4);
            const preRy0 = Math.max(0, Math.floor((drect.y0 - oy) * this.scale) - 4);
            const preRx1 = Math.min(prePx, Math.ceil((drect.x1 - ox) * this.scale) + 4);
            const preRy1 = Math.min(prePx, Math.ceil((drect.y1 - oy) * this.scale) + 4);
            const preArea = Math.max(0, preRx1 - preRx0) * Math.max(0, preRy1 - preRy0);
            const needTier2Warmup = Boolean(useTightDirty && nativeCanvas && hasDeepSnow && !chunk.hfCache && !animated && preArea >= prePx * prePx * 0.35);
            let sliceRem = null;
            if (nativeCanvas && !needTier2Warmup) {
                const wx0 = Math.max(ox, drect.x0);
                const wy0 = Math.max(oy, drect.y0);
                const wx1 = Math.min(ox + CHUNK, drect.x1);
                const wy1 = Math.min(oy + CHUNK, drect.y1);
                const ww = wx1 - wx0;
                const wh = wy1 - wy0;
                const maxSnowArea = canFastHfBasePatch ? 1024 * 1024 : canFastHfCarve ? 768 * 768 : STRIP_MAX_AREA_SNOW;
                const needSlice = hasSnowInChunk
                    ? (ww * wh > maxSnowArea && wh > 144)
                    : (members.length >= STRIP_BLOOD_MIN_STAINS && ww * wh > STRIP_MAX_AREA_BLOOD && wh > 192);
                if (needSlice) {
                    const maxArea = hasSnowInChunk ? STRIP_MAX_AREA_SNOW : STRIP_MAX_AREA_BLOOD;
                    const minStrip = hasSnowInChunk ? 128 : 192;
                    const stripH = Math.max(minStrip, Math.floor(maxArea / Math.max(1, ww)));
                    const splitY = Math.ceil((wy0 + stripH) / 4) * 4;
                    if (splitY < wy1 - 16) {
                        sliceRem = { x0: wx0, y0: splitY, x1: wx1, y1: wy1 };
                        drect = { x0: wx0, y0: wy0, x1: wx1, y1: splitY };
                    }
                }
            }
            const { ctx, px } = chunk;
            const rx0 = Math.max(0, Math.floor((drect.x0 - ox) * this.scale) - 4);
            const ry0 = Math.max(0, Math.floor((drect.y0 - oy) * this.scale) - 4);
            const rx1 = Math.min(px, Math.ceil((drect.x1 - ox) * this.scale) + 4);
            const ry1 = Math.min(px, Math.ceil((drect.y1 - oy) * this.scale) + 4);
            const rw = rx1 - rx0, rh = ry1 - ry0;
            if (useTightDirty && !sliceRem && (rw <= 0 || rh <= 0)) {
                chunk.snowBaseDirty = false;
                chunk.snowBaseDirtyRect = null;
                if (lastId > chunk.maxId)
                    chunk.maxId = lastId;
                this._fullRedraw.delete(key);
                return;
            }
            if (!needTier2Warmup && rw > 0 && rh > 0 && (sliceRem || hasCarveInChunk || (wasBaked && hasDeepSnow && chunk.hfCache) || rw * rh < px * px * 0.72)) {
                const sx0 = ox + rx0 / this.scale, sy0 = oy + ry0 / this.scale;
                const sx1 = ox + rx1 / this.scale, sy1 = oy + ry1 / this.scale;
                let dirtyBasePatch = null;
                if (canFastHfBasePatch && !sliceRem) {
                    dirtyBasePatch = this._applyIncrementalSnowBasePatch(chunk, members, bdrCheck, key);
                    if (dirtyBasePatch && dirtyBasePatch.extraRect && chunk.hfUnderlayValid && chunk.hfUnderlay) {
                        this._refreshHfUnderlayRect(chunk, ox, oy, key, dirtyBasePatch.extraRect);
                    }
                }
                const useFastBase = Boolean(dirtyBasePatch);
                let subMembers;
                const fastHfCarve = Boolean(canFastHfCarve && !sliceRem);
                const fastHfAny = fastHfCarve || useFastBase;
                // Ultra-fast O(carveCount) / O(localPatch) path:
                //  - in real Canvas2D with valid `chunk.hfCache.finalH`, skip scanning thousands of base drifts
                //    and feed only intersecting carves (or incremental snow-brush patches) into the dirty-block updater;
                //  - in headless FakeCanvas tests, keep the O(carveCount) `snowBase` fast-path.
                const canSkipNonCarveScan = Boolean(fastHfAny || (!_hasRealCanvas2D() &&
                    cset && cset.size > 0 && !chunk.snowBaseDirty && !chunk.snowBaseDirtyRect &&
                    (chunk.snowBaseValid || (!chunk.hasCarve && (this._nonSnowCounts.get(key) || 0) === 0))));
                if (useFastBase) {
                    subMembers = [];
                }
                else if (canSkipNonCarveScan && cset) {
                    subMembers = [];
                    const qx0 = sx0 - (fastHfCarve ? HF_PAD_SCENE : 0);
                    const qy0 = sy0 - (fastHfCarve ? HF_PAD_SCENE : 0);
                    const qx1 = sx1 + (fastHfCarve ? HF_PAD_SE_SCENE : 0);
                    const qy1 = sy1 + (fastHfCarve ? HF_PAD_SE_SCENE : 0);
                    for (const st of cset) {
                        const sr = this._stainSpanRadius(st);
                        if (st.x + sr >= qx0 && st.x - sr <= qx1 && st.y + sr >= qy0 && st.y - sr <= qy1) {
                            subMembers.push(st);
                        }
                    }
                    if (subMembers.length > 1)
                        subMembers.sort((a, b) => a.i - b.i);
                }
                else {
                    subMembers = [];
                    const realSnow = hasSnowInChunk && _hasRealCanvas2D();
                    const qx0 = sx0 - (realSnow ? HF_PAD_SCENE : 0);
                    const qy0 = sy0 - (realSnow ? HF_PAD_SCENE : 0);
                    const qx1 = sx1 + (realSnow ? HF_PAD_SE_SCENE : 0);
                    const qy1 = sy1 + (realSnow ? HF_PAD_SE_SCENE : 0);
                    for (let i = 0; i < members.length; i++) {
                        const st = members[i];
                        const sr = this._stainSpanRadius(st);
                        if (st.x + sr >= qx0 && st.x - sr <= qx1 && st.y + sr >= qy0 && st.y - sr <= qy1) {
                            subMembers.push(st);
                        }
                    }
                }
                let fastBlood = null;
                if (fastHfAny && hasNonSnowInChunk) {
                    const bset = this._bloodMembers.get(key);
                    if (bset && bset.size > 0) {
                        fastBlood = [];
                        const qx0 = sx0 - HF_PAD_SCENE;
                        const qy0 = sy0 - HF_PAD_SCENE;
                        const qx1 = sx1 + HF_PAD_SE_SCENE;
                        const qy1 = sy1 + HF_PAD_SE_SCENE;
                        for (const st of bset) {
                            const sr = this._stainSpanRadius(st);
                            if (st.x + sr >= qx0 && st.x - sr <= qx1 && st.y + sr >= qy0 && st.y - sr <= qy1) {
                                fastBlood.push(st);
                            }
                        }
                        if (fastBlood.length > 1)
                            fastBlood.sort((a, b) => a.i - b.i);
                    }
                }
                let fastL1 = null;
                if (fastHfAny && hasL1Frost && !(chunk.hfUnderlayValid && chunk.hfUnderlay)) {
                    const l1set = this._l1Members.get(key);
                    if (l1set && l1set.size > 0) {
                        fastL1 = [];
                        const qx0 = sx0 - HF_PAD_SCENE;
                        const qy0 = sy0 - HF_PAD_SCENE;
                        const qx1 = sx1 + HF_PAD_SE_SCENE;
                        const qy1 = sy1 + HF_PAD_SE_SCENE;
                        for (const st of l1set) {
                            const sr = this._stainSpanRadius(st);
                            if (st.x + sr >= qx0 && st.x - sr <= qx1 && st.y + sr >= qy0 && st.y - sr <= qy1) {
                                fastL1.push(st);
                            }
                        }
                        if (fastL1.length > 1)
                            fastL1.sort((a, b) => a.i - b.i);
                    }
                }
                this._releaseBaseCanvas(chunk);
                const didDraw = this._renderMembersWithSnowCarve(ctx, px, ox, oy, subMembers, { rx0, ry0, rw, rh }, chunk, members, key, !animated, fastHfAny, fastBlood, Boolean(sliceRem), fastL1, newL1PrintsForHf, dirtyBasePatch);
                ctx.setTransform(1, 0, 0, 1, 0, 0);
                if (lastId > chunk.maxId)
                    chunk.maxId = lastId;
                if (didDraw !== false)
                    this._uploadChunkTex(chunk, true, { x0: rx0, y0: ry0, x1: rx1, y1: ry1 });
                if (sliceRem) {
                    this._dirtyRects.set(key, sliceRem);
                    this._dirty.add(key);
                    if (chunk.hfCacheDirtyRect) {
                        if (sliceRem.y0 >= chunk.hfCacheDirtyRect.y1)
                            chunk.hfCacheDirtyRect = null;
                        else if (sliceRem.y0 > chunk.hfCacheDirtyRect.y0)
                            chunk.hfCacheDirtyRect.y0 = sliceRem.y0;
                    }
                    if (chunk.hfBaseDirtyRect) {
                        if (sliceRem.y0 >= chunk.hfBaseDirtyRect.y1)
                            chunk.hfBaseDirtyRect = null;
                        else if (sliceRem.y0 > chunk.hfBaseDirtyRect.y0)
                            chunk.hfBaseDirtyRect.y0 = sliceRem.y0;
                    }
                }
                else {
                    this._fullRedraw.delete(key);
                }
                return;
            }
        }
        // Full bake (chunk creation / reconcile / fade completion / large-area edit):
        // invalidate the two-layer animation base — rebuilt lazily if another animation is active.
        // Do NOT clear `ctx` before calling `_renderMembersWithSnowCarve`, otherwise `_ensureChunkSnowBase`
        // could copy a blank canvas; `_renderMembersWithSnowCarve` clears `ctx` itself!
        this._releaseBaseCanvas(chunk);
        const { ctx, px } = chunk;
        this._renderMembersWithSnowCarve(ctx, px, ox, oy, members, null, chunk, members, key, false);
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        chunk.maxId = lastId;
        chunk.baked = true;
        this._uploadChunkTex(chunk, wasBaked, null);
        this._fullRedraw.delete(key);
    }
    /** Whether a stain is a depressed snow footprint/furrow (`m === 2`) that must
     *  apply ONLY over existing snow pixels without self-overlapping. */
    _isSnowCarveStain(st) {
        if (!st || Number(st.m) !== 2)
            return false;
        if (st.t === STAIN.FOOTPRINT && st.c !== '#e8ecf2e0')
            return true;
        if (st.t === STAIN.SMEAR && !(st.lv >= 3) && st.c !== '#e8ecf2e0')
            return true;
        return false;
    }
    /** Synchronize per-chunk pre-heightfield underlay cache (L1 frost + L1 prints + bare-ground blood) so incremental snow carves can skip redrawing static L1/blood layers. */
    _syncHfUnderlay(chunk, ctx, chunkOx, chunkOy, chunkKey, bounds, forceClear = false) {
        if (!chunk || chunk.tid !== undefined || !_hasRealCanvas2D() || ctx?.canvas !== chunk.canvas)
            return;
        const px = chunk.px || this.chunkPixelSize;
        const isFull = !bounds || (bounds.x0 <= chunkOx + 1e-4 &&
            bounds.y0 <= chunkOy + 1e-4 &&
            bounds.x1 >= chunkOx + CHUNK - 1e-4 &&
            bounds.y1 >= chunkOy + CHUNK - 1e-4);
        if (forceClear) {
            if (isFull) {
                chunk.hfUnderlay = null;
                chunk.hfUnderlayValid = false;
            }
            return;
        }
        // Cache `hfUnderlay` ONLY on extreme blood+L1 mixed chunks:
        // batched `l1Pat` in `_renderL1BloodUnderlay` draws 100+ L1 stains in < 0.5 ms directly inside
        // the dirty-block clip, eliminating 12+ MB of per-chunk underlay canvas RAM on maps like applewood_cottage!
        const nonSnowCnt = chunkKey ? (this._nonSnowCounts.get(chunkKey) || 0) : 0;
        const chunkNeedsUnderlay = Boolean(chunkKey && nonSnowCnt > 128);
        if (isFull) {
            if (!chunkNeedsUnderlay) {
                chunk.hfUnderlay = null;
                chunk.hfUnderlayValid = false;
                return;
            }
            if (!chunk.hfUnderlay || chunk.hfUnderlay.width !== px || chunk.hfUnderlay.height !== px) {
                chunk.hfUnderlay = document.createElement('canvas');
                chunk.hfUnderlay.width = chunk.hfUnderlay.height = px;
            }
            const uctx = chunk.hfUnderlay.getContext('2d');
            uctx.setTransform(1, 0, 0, 1, 0, 0);
            uctx.clearRect(0, 0, px, px);
            uctx.drawImage(chunk.canvas, 0, 0);
            chunk.hfUnderlayValid = true;
            this._touchHfUse(chunk);
            this._evictHfCaches(chunk);
            return;
        }
        if (!chunk.hfUnderlayValid || !bounds)
            return;
        if (!chunkNeedsUnderlay) {
            chunk.hfUnderlay = null;
            chunk.hfUnderlayValid = false;
            return;
        }
        if (!chunk.hfUnderlay || chunk.hfUnderlay.width !== px || chunk.hfUnderlay.height !== px) {
            chunk.hfUnderlay = document.createElement('canvas');
            chunk.hfUnderlay.width = chunk.hfUnderlay.height = px;
        }
        const ux0 = Math.max(0, Math.round((bounds.x0 - chunkOx) * this.scale));
        const uy0 = Math.max(0, Math.round((bounds.y0 - chunkOy) * this.scale));
        const ux1 = Math.min(px, Math.round((bounds.x1 - chunkOx) * this.scale));
        const uy1 = Math.min(px, Math.round((bounds.y1 - chunkOy) * this.scale));
        const uw = ux1 - ux0, uh = uy1 - uy0;
        if (uw > 0 && uh > 0) {
            const uctx = chunk.hfUnderlay.getContext('2d');
            uctx.setTransform(1, 0, 0, 1, 0, 0);
            uctx.clearRect(ux0, uy0, uw, uh);
            uctx.drawImage(chunk.canvas, ux0, uy0, uw, uh, ux0, uy0, uw, uh);
            this._touchHfUse(chunk);
        }
    }
    /** Incrementally refresh ONLY `extraRect` inside a valid `chunk.hfUnderlay` (L1 frost + L1 prints + bare-ground blood). */
    _refreshHfUnderlayRect(chunk, chunkOx, chunkOy, chunkKey, extraRect) {
        if (!chunk?.hfUnderlayValid || !chunk.hfUnderlay)
            return;
        const px = chunk.px || this.chunkPixelSize;
        const ux0 = Math.max(0, Math.floor((extraRect.x0 - chunkOx) * this.scale) - 4);
        const uy0 = Math.max(0, Math.floor((extraRect.y0 - chunkOy) * this.scale) - 4);
        const ux1 = Math.min(px, Math.ceil((extraRect.x1 - chunkOx) * this.scale) + 4);
        const uy1 = Math.min(px, Math.ceil((extraRect.y1 - chunkOy) * this.scale) + 4);
        const uw = ux1 - ux0, uh = uy1 - uy0;
        if (uw <= 0 || uh <= 0)
            return;
        const wx0 = chunkOx + ux0 / this.scale;
        const wy0 = chunkOy + uy0 / this.scale;
        const wx1 = chunkOx + ux1 / this.scale;
        const wy1 = chunkOy + uy1 / this.scale;
        const subBlood = [];
        const bset = this._bloodMembers.get(chunkKey);
        if (bset && bset.size > 0) {
            for (const b of bset) {
                const br = this._stainSpanRadius(b);
                if (b.x + br >= wx0 - 4 && b.x - br <= wx1 + 4 && b.y + br >= wy0 - 4 && b.y - br <= wy1 + 4)
                    subBlood.push(b);
            }
            if (subBlood.length > 1)
                subBlood.sort((a, b) => a.i - b.i);
        }
        const uctx = chunk.hfUnderlay.getContext('2d');
        const prevPass = this._currentDriftPass;
        this._currentDriftPass = null;
        uctx.save();
        try {
            uctx.setTransform(1, 0, 0, 1, 0, 0);
            uctx.beginPath();
            uctx.rect(ux0, uy0, uw, uh);
            uctx.clip();
            uctx.clearRect(ux0, uy0, uw, uh);
            uctx.setTransform(this.scale, 0, 0, this.scale, -chunkOx * this.scale, -chunkOy * this.scale);
            for (let i = 0; i < subBlood.length; i++)
                this._drawStain(uctx, subBlood[i]);
        }
        finally {
            uctx.restore();
            this._currentDriftPass = prevPass;
        }
        this._touchHfUse(chunk);
    }
    /**
     * Chronological merge-walk of L1 frost (`tier0Light`), L1 boot/paw prints (`l1Prints`),
     * and bare-ground blood (`tier4`) with per-pixel `l1Canvas` masking and `clipBox` clamping.
     */
    _renderL1BloodUnderlay(ctx, tier0Light, l1Prints, tier4, bounds = null, mctx = null) {
        const cvW = ctx.canvas?.width || CHUNK;
        const cvH = ctx.canvas?.height || CHUNK;
        if (!this._scratchMask || this._scratchMask.width < cvW || this._scratchMask.height < cvH) {
            this._scratchMask = document.createElement('canvas');
            this._scratchMask.width = Math.max(cvW, this._scratchMask.width || 0);
            this._scratchMask.height = Math.max(cvH, this._scratchMask.height || 0);
        }
        if (!this._scratchCarve || this._scratchCarve.width < cvW || this._scratchCarve.height < cvH) {
            this._scratchCarve = document.createElement('canvas');
            this._scratchCarve.width = Math.max(cvW, this._scratchCarve.width || 0);
            this._scratchCarve.height = Math.max(cvH, this._scratchCarve.height || 0);
        }
        const l1Canvas = this._scratchMask;
        const l1Ctx = l1Canvas.getContext('2d');
        const haloCanvas = this._scratchCarve;
        const haloCtx = haloCanvas.getContext('2d');
        const tr = typeof ctx.getTransform === 'function' ? ctx.getTransform() : null;
        const worldRectToPx = (wx0, wy0, wx1, wy1) => {
            if (!tr)
                return { x: 0, y: 0, w: cvW, h: cvH };
            const c0x = tr.a * wx0 + tr.c * wy0 + tr.e;
            const c0y = tr.b * wx0 + tr.d * wy0 + tr.f;
            const c1x = tr.a * wx1 + tr.c * wy0 + tr.e;
            const c1y = tr.b * wx1 + tr.d * wy0 + tr.f;
            const c2x = tr.a * wx0 + tr.c * wy1 + tr.e;
            const c2y = tr.b * wx0 + tr.d * wy1 + tr.f;
            const c3x = tr.a * wx1 + tr.c * wy1 + tr.e;
            const c3y = tr.b * wx1 + tr.d * wy1 + tr.f;
            const x0 = Math.max(0, Math.floor(Math.min(c0x, c1x, c2x, c3x)) - 2);
            const y0 = Math.max(0, Math.floor(Math.min(c0y, c1y, c2y, c3y)) - 2);
            const x1 = Math.min(cvW, Math.ceil(Math.max(c0x, c1x, c2x, c3x)) + 2);
            const y1 = Math.min(cvH, Math.ceil(Math.max(c0y, c1y, c2y, c3y)) + 2);
            return { x: x0, y: y0, w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0) };
        };
        const clipBox = bounds ? worldRectToPx(bounds.x0, bounds.y0, bounds.x1, bounds.y1) : { x: 0, y: 0, w: cvW, h: cvH };
        const clampToClip = (r) => {
            if (!bounds)
                return r;
            const x0 = Math.max(r.x, clipBox.x);
            const y0 = Math.max(r.y, clipBox.y);
            const x1 = Math.min(r.x + r.w, clipBox.x + clipBox.w);
            const y1 = Math.min(r.y + r.h, clipBox.y + clipBox.h);
            return { x: x0, y: y0, w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0) };
        };
        const needL1Mask = l1Prints.length > 0 || tier4.length > 0;
        if (needL1Mask) {
            l1Ctx.setTransform(1, 0, 0, 1, 0, 0);
            l1Ctx.globalCompositeOperation = 'source-over';
            l1Ctx.globalAlpha = 1;
            if (clipBox.w > 0 && clipBox.h > 0)
                l1Ctx.clearRect(clipBox.x, clipBox.y, clipBox.w, clipBox.h);
        }
        let pL1 = 0, pB = 0, pF = 0;
        let drawnL1Count = 0;
        let l1MinX = Infinity, l1MinY = Infinity, l1MaxX = -Infinity, l1MaxY = -Infinity;
        const nowH = this._fading.size ? simNowMs() : 0;
        const l1Pat = BloodAtlas.snowWorldPattern(haloCtx);
        const applyBatchPrints = (batchPrints) => {
            if (!batchPrints.length || drawnL1Count === 0)
                return;
            let fMinX = Infinity, fMinY = Infinity, fMaxX = -Infinity, fMaxY = -Infinity;
            for (let k = 0; k < batchPrints.length; k++) {
                const fp = batchPrints[k];
                const fr = (Number(fp.s) || 80) * 0.72;
                if (fp.x - fr < fMinX)
                    fMinX = fp.x - fr;
                if (fp.y - fr < fMinY)
                    fMinY = fp.y - fr;
                if (fp.x + fr > fMaxX)
                    fMaxX = fp.x + fr;
                if (fp.y + fr > fMaxY)
                    fMaxY = fp.y + fr;
            }
            if (fMaxX < l1MinX || fMinX > l1MaxX || fMaxY < l1MinY || fMinY > l1MaxY)
                return;
            const fb = clampToClip(worldRectToPx(Math.max(fMinX, l1MinX), Math.max(fMinY, l1MinY), Math.min(fMaxX, l1MaxX), Math.min(fMaxY, l1MaxY)));
            if (fb.w <= 0 || fb.h <= 0)
                return;
            haloCtx.setTransform(1, 0, 0, 1, 0, 0);
            haloCtx.globalCompositeOperation = 'source-over';
            haloCtx.globalAlpha = 1;
            haloCtx.clearRect(fb.x, fb.y, fb.w, fb.h);
            if (tr)
                haloCtx.setTransform(tr);
            for (let k = 0; k < batchPrints.length; k++)
                this._drawSnowCarvePass(haloCtx, batchPrints[k], 'wall');
            for (let k = 0; k < batchPrints.length; k++)
                this._drawSnowCarvePass(haloCtx, batchPrints[k], 'bed');
            haloCtx.setTransform(1, 0, 0, 1, 0, 0);
            haloCtx.globalCompositeOperation = 'destination-in';
            haloCtx.globalAlpha = 1;
            haloCtx.drawImage(l1Canvas, fb.x, fb.y, fb.w, fb.h, fb.x, fb.y, fb.w, fb.h);
            haloCtx.globalCompositeOperation = 'source-over';
            ctx.save();
            ctx.setTransform(1, 0, 0, 1, 0, 0);
            ctx.globalCompositeOperation = 'source-over';
            ctx.globalAlpha = 1;
            ctx.drawImage(haloCanvas, fb.x, fb.y, fb.w, fb.h, fb.x, fb.y, fb.w, fb.h);
            ctx.restore();
        };
        while (pL1 < tier0Light.length || pB < tier4.length || pF < l1Prints.length) {
            const iL1 = pL1 < tier0Light.length ? tier0Light[pL1].i : Infinity;
            const iB = pB < tier4.length ? tier4[pB].i : Infinity;
            const iF = pF < l1Prints.length ? l1Prints[pF].i : Infinity;
            if (iF < iL1 && iF < iB) {
                const fpBatch = [];
                const stopI = Math.min(iL1, iB);
                while (pF < l1Prints.length && l1Prints[pF].i < stopI) {
                    fpBatch.push(l1Prints[pF++]);
                }
                applyBatchPrints(fpBatch);
                continue;
            }
            if (iL1 <= iB) {
                const s = tier0Light[pL1++];
                const sr = (Number(s.s) || 80) * 0.56;
                const sb = clampToClip(worldRectToPx(s.x - sr, s.y - sr, s.x + sr, s.y + sr));
                this._currentDriftPass = null;
                if (l1Pat && sb.w > 0 && sb.h > 0) {
                    haloCtx.setTransform(1, 0, 0, 1, 0, 0);
                    haloCtx.globalCompositeOperation = 'source-over';
                    haloCtx.globalAlpha = 1;
                    haloCtx.clearRect(sb.x, sb.y, sb.w, sb.h);
                    if (tr)
                        haloCtx.setTransform(tr);
                    try {
                        this._drawStain(haloCtx, s);
                        haloCtx.save();
                        haloCtx.globalCompositeOperation = 'source-atop';
                        haloCtx.globalAlpha = 0.42;
                        haloCtx.fillStyle = l1Pat;
                        haloCtx.fillRect(s.x - sr, s.y - sr, sr * 2, sr * 2);
                        haloCtx.restore();
                        haloCtx.setTransform(1, 0, 0, 1, 0, 0);
                        haloCtx.globalAlpha = 1;
                        if (needL1Mask) {
                            l1Ctx.setTransform(1, 0, 0, 1, 0, 0);
                            l1Ctx.globalCompositeOperation = 'source-over';
                            l1Ctx.globalAlpha = 1;
                            l1Ctx.drawImage(haloCanvas, sb.x, sb.y, sb.w, sb.h, sb.x, sb.y, sb.w, sb.h);
                        }
                        ctx.save();
                        ctx.setTransform(1, 0, 0, 1, 0, 0);
                        ctx.globalCompositeOperation = 'source-over';
                        ctx.globalAlpha = 1;
                        ctx.drawImage(haloCanvas, sb.x, sb.y, sb.w, sb.h, sb.x, sb.y, sb.w, sb.h);
                        ctx.restore();
                    }
                    catch (e) {
                        this._currentDriftPass = null;
                        console.error(`${MODULE_ID} | blood stain draw failed (id=${s.i})`, e);
                    }
                }
                else if (sb.w > 0 && sb.h > 0) {
                    try {
                        this._drawStain(ctx, s);
                        if (needL1Mask) {
                            if (tr)
                                l1Ctx.setTransform(tr);
                            this._drawStain(l1Ctx, s);
                        }
                    }
                    catch (e) {
                        this._currentDriftPass = null;
                        console.error(`${MODULE_ID} | blood stain draw failed (id=${s.i})`, e);
                    }
                }
                if (mctx) {
                    try {
                        this._drawSnowMaskStain(mctx, s);
                    }
                    catch { /* empty */ }
                }
                drawnL1Count++;
                if (s.x - sr < l1MinX)
                    l1MinX = s.x - sr;
                if (s.y - sr < l1MinY)
                    l1MinY = s.y - sr;
                if (s.x + sr > l1MaxX)
                    l1MaxX = s.x + sr;
                if (s.y + sr > l1MaxY)
                    l1MaxY = s.y + sr;
            }
            else {
                const b = tier4[pB++];
                if (!b)
                    continue;
                const bSpan = (Number(b.s) || 80) * 0.62;
                if (drawnL1Count > 0 && b.x + bSpan >= l1MinX && b.x - bSpan <= l1MaxX && b.y + bSpan >= l1MinY && b.y - bSpan <= l1MaxY) {
                    const bb = clampToClip(worldRectToPx(Math.max(b.x - bSpan, l1MinX), Math.max(b.y - bSpan, l1MinY), Math.min(b.x + bSpan, l1MaxX), Math.min(b.y + bSpan, l1MaxY)));
                    if (bb.w > 0 && bb.h > 0) {
                        let alphaMulH = 1, growH = 1;
                        const fadeH = this._fading.get(b.i);
                        if (fadeH) {
                            const pH = Math.min(1, Math.max(0, (nowH - fadeH.start) / Math.max(1, fadeH.ms)));
                            alphaMulH = pH;
                            if (fadeH.grow)
                                growH = 1 - Math.pow(1 - pH, 3);
                        }
                        if (growH > 0.02 && alphaMulH > 0.01) {
                            const rngH = _scratchRng.reset(b.seed);
                            const kindH = b.t === STAIN.FOOTPRINT
                                ? (FP_KIND_BY_SUBTYPE[b.fp] ?? 'footprint')
                                : (KIND_BY_TYPE[b.t] ?? 'splat');
                            const variantH = rngH.int(Math.max(1, BloodAtlas.kindCount(kindH)));
                            const sizeH = b.s * rngH.range(0.94, 1.06) * 1.07 * growH;
                            rngH.range(0.92, 1);
                            const rotH = b.r + rngH.range(-0.05, 0.05);
                            const colH = parseColor(b.c);
                            const colAH = colH ? (colH.a ?? 1) : 1;
                            const dryH = _dryK(this, b);
                            const dryFadeH = b.t === STAIN.FOOTPRINT ? 0.48 : 0.22;
                            const haloCol = dryH > 0.12 ? shadeHex(b.c, -0.35 * dryH) : shadeHex(b.c, -0.15);
                            const haloImg = BloodAtlas.tinted(kindH, variantH, haloCol, 0);
                            haloCtx.setTransform(1, 0, 0, 1, 0, 0);
                            haloCtx.globalCompositeOperation = 'source-over';
                            haloCtx.globalAlpha = 1;
                            haloCtx.clearRect(bb.x, bb.y, bb.w, bb.h);
                            if (tr)
                                haloCtx.setTransform(tr);
                            haloCtx.globalAlpha = Math.min(0.28, (Number(b.a) || 0.85) * colAH * alphaMulH * (1 - dryFadeH * dryH) * 0.34);
                            haloCtx.save();
                            haloCtx.translate(b.x, b.y);
                            haloCtx.rotate(rotH);
                            haloCtx.drawImage(haloImg, -sizeH / 2, -sizeH / 2, sizeH, sizeH);
                            haloCtx.restore();
                            haloCtx.setTransform(1, 0, 0, 1, 0, 0);
                            haloCtx.globalAlpha = 1;
                            haloCtx.globalCompositeOperation = 'destination-in';
                            haloCtx.drawImage(l1Canvas, bb.x, bb.y, bb.w, bb.h, bb.x, bb.y, bb.w, bb.h);
                            haloCtx.globalCompositeOperation = 'source-over';
                            ctx.save();
                            ctx.setTransform(1, 0, 0, 1, 0, 0);
                            ctx.globalCompositeOperation = 'source-over';
                            ctx.globalAlpha = 1;
                            ctx.drawImage(haloCanvas, bb.x, bb.y, bb.w, bb.h, bb.x, bb.y, bb.w, bb.h);
                            ctx.restore();
                        }
                    }
                }
                this._currentDriftPass = null;
                try {
                    this._drawStain(ctx, b);
                }
                catch (e) {
                    console.error(`${MODULE_ID} | blood stain draw failed (id=${b.i})`, e);
                }
            }
        }
    }
    /**
     * Layered topographic rendering of base (non-carved) stains:
     *  - Tier 0 (m === 2, lv <= 2): Light/medium snow cover (translucent frost veil over map floor);
     *  - Tier 1 (m === 2, lv === 3): Small snowdrift (global passes: ao → bank → plateau);
     *  - Tier 2 (m === 2, lv === 4): Medium snowdrift (ao → bank → plateau → crest);
     *  - Tier 3 (m === 2, lv >= 5): Tall barchan drift (ao → bank → terrace → plateau → crest);
     *  - Tier 4 (m !== 2): Surface decals (blood, mud, oil) — rendered atop all snow tiers.
     * When `mctx` (separate `snowMask` canvas) is provided, all snow stains (`m === 2`)
     * are additionally stamped into `mctx` in `'mask'` mode (dense blood-free alpha mask).
     */
    _renderBaseMembersLayered(ctx, list, mctx = null, bounds = null, carveList = null, chunk = null, chunkOx = 0, chunkOy = 0, chunkKey = '') {
        let hasSnow = false;
        for (let i = 0; i < list.length; i++) {
            const st = list[i];
            if (!this._isSnowCarveStain(st) && Number(st.m) === 2) {
                hasSnow = true;
                break;
            }
        }
        if (!hasSnow) {
            if (chunk?.hfCache) {
                if (!bounds) {
                    chunk.hfCache = null;
                    chunk.hfCacheDirtyRect = null;
                    chunk.hfBaseDirtyRect = null;
                    chunk.hfExtraDirtyRect = null;
                }
                else if (chunk.hfCacheDirtyRect) {
                    _hfClearCacheRect(chunk, bounds);
                }
            }
            this._currentDriftPass = null;
            for (let i = 0; i < list.length; i++) {
                const st = list[i];
                if (this._isSnowCarveStain(st))
                    continue;
                try {
                    this._drawStain(ctx, st);
                }
                catch (e) {
                    console.error(`${MODULE_ID} | blood stain draw failed (id=${st.i})`, e);
                }
            }
            if (!mctx && chunk && chunk.tid === undefined) {
                const hasAnyDeepInChunk = Boolean(chunkKey && ((this._lowSnowCounts.get(chunkKey) || 0) > 0 || (this._driftCounts.get(chunkKey) || 0) > 0));
                this._syncHfUnderlay(chunk, ctx, chunkOx, chunkOy, chunkKey, bounds, !hasAnyDeepInChunk);
            }
            return;
        }
        const tier0Light = [];
        const tier0Med = [];
        const tier1 = [];
        const tier2 = [];
        const tier3 = [];
        const tier4 = [];
        let snowMinX = Infinity, snowMinY = Infinity, snowMaxX = -Infinity, snowMaxY = -Infinity;
        for (let i = 0; i < list.length; i++) {
            const st = list[i];
            if (this._isSnowCarveStain(st))
                continue;
            if (Number(st.m) !== 2) {
                tier4.push(st);
            }
            else {
                const sr = this._stainSpanRadius(st);
                if (st.x - sr < snowMinX)
                    snowMinX = st.x - sr;
                if (st.y - sr < snowMinY)
                    snowMinY = st.y - sr;
                if (st.x + sr > snowMaxX)
                    snowMaxX = st.x + sr;
                if (st.y + sr > snowMaxY)
                    snowMaxY = st.y + sr;
                const lv = st.lv || 1;
                if (lv <= 1)
                    tier0Light.push(st);
                else if (lv === 2)
                    tier0Med.push(st);
                else if (lv === 3)
                    tier1.push(st);
                else if (lv === 4)
                    tier2.push(st);
                else
                    tier3.push(st);
            }
        }
        const prevPass = this._currentDriftPass;
        try {
            const hasDeepSnow = tier0Med.length > 0 || tier1.length > 0 || tier2.length > 0 || tier3.length > 0;
            const hasHfSnow = hasDeepSnow || tier0Light.length > 0;
            const realCanvas = _hasRealCanvas2D();
            // Unified 3D Heightfield snow pipeline (real Canvas2D): ALL snow tiers (lv = 1..7) render
            // inside `_renderSnowHeightfield` so L1 dusting shares real `snow-albedo.webp`, snow-white
            // palette, seamless transitions into L2..L7 drifts, and per-pixel `snowId` blood chronology.
            const deepSnowAll = (hasHfSnow && realCanvas) ? [] : null;
            if (deepSnowAll) {
                for (let i = 0; i < tier0Light.length; i++)
                    deepSnowAll.push(tier0Light[i]);
                for (let i = 0; i < tier0Med.length; i++)
                    deepSnowAll.push(tier0Med[i]);
                for (let i = 0; i < tier1.length; i++)
                    deepSnowAll.push(tier1[i]);
                for (let i = 0; i < tier2.length; i++)
                    deepSnowAll.push(tier2[i]);
                for (let i = 0; i < tier3.length; i++)
                    deepSnowAll.push(tier3[i]);
            }
            if (!realCanvas) {
                // Headless FakeCanvas fallback: draw L1 frost before L2..L7 / blood
                this._currentDriftPass = null;
                for (let i = 0; i < tier0Light.length; i++) {
                    const st = tier0Light[i];
                    try {
                        this._drawStain(ctx, st);
                        if (mctx)
                            this._drawSnowMaskStain(mctx, st);
                    }
                    catch (e) {
                        this._currentDriftPass = null;
                        console.error(`${MODULE_ID} | blood stain draw failed (id=${st.i})`, e);
                    }
                }
            }
            if (!hasHfSnow && chunk?.hfCache) {
                if (!bounds) {
                    chunk.hfCache = null;
                    chunk.hfCacheDirtyRect = null;
                    chunk.hfBaseDirtyRect = null;
                    chunk.hfExtraDirtyRect = null;
                }
                else if (chunk.hfCacheDirtyRect) {
                    _hfClearCacheRect(chunk, bounds);
                }
            }
            if (hasHfSnow && realCanvas && deepSnowAll) {
                // Draw `tier4` blood BEFORE the 3D heightfield so bare-ground portions stay crisp;
                // inside `_renderSnowHeightfield`, `snowId` resolves blood-over-snow vs snow-over-blood per pixel!
                if (tier4.length) {
                    this._currentDriftPass = null;
                    for (let i = 0; i < tier4.length; i++) {
                        try {
                            this._drawStain(ctx, tier4[i]);
                        }
                        catch (e) {
                            console.error(`${MODULE_ID} | blood stain draw failed (id=${tier4[i].i})`, e);
                        }
                    }
                }
                if (!mctx)
                    this._syncHfUnderlay(chunk, ctx, chunkOx, chunkOy, chunkKey, bounds, false);
                // Real browser Canvas2D: zero-readback CPU 3D Heightfield renderer supporting all 7 depth layers (L1..L7)
                const hfBounds = bounds ?? { x0: snowMinX, y0: snowMinY, x1: snowMaxX, y1: snowMaxY };
                this._renderSnowHeightfield(ctx, deepSnowAll, mctx, hfBounds, carveList, chunk, chunkOx, chunkOy, tier4, chunkKey, false);
            }
            else if (hasDeepSnow) {
                // Deterministic multi-pass fallback for headless FakeCanvas test harness
                if (tier0Med.length) {
                    const passes0 = ['slope', 'body'];
                    for (let p = 0; p < passes0.length; p++) {
                        this._currentDriftPass = passes0[p];
                        for (let i = 0; i < tier0Med.length; i++) {
                            try {
                                this._drawStain(ctx, tier0Med[i]);
                            }
                            catch (e) {
                                console.error(`${MODULE_ID} | blood stain draw failed (id=${tier0Med[i].i})`, e);
                            }
                        }
                    }
                    if (mctx) {
                        for (let i = 0; i < tier0Med.length; i++) {
                            try {
                                this._drawSnowMaskStain(mctx, tier0Med[i]);
                            }
                            catch (e) {
                                console.error(`${MODULE_ID} | blood stain draw failed (id=${tier0Med[i].i})`, e);
                            }
                        }
                    }
                }
                if (tier1.length) {
                    const passes1 = ['ao', 'bank', 'plateau', 'crest'];
                    for (let p = 0; p < passes1.length; p++) {
                        this._currentDriftPass = passes1[p];
                        for (let i = 0; i < tier1.length; i++) {
                            try {
                                this._drawStain(ctx, tier1[i]);
                            }
                            catch (e) {
                                console.error(`${MODULE_ID} | blood stain draw failed (id=${tier1[i].i})`, e);
                            }
                        }
                    }
                    if (mctx) {
                        for (let i = 0; i < tier1.length; i++) {
                            try {
                                this._drawSnowMaskStain(mctx, tier1[i]);
                            }
                            catch (e) {
                                console.error(`${MODULE_ID} | blood stain draw failed (id=${tier1[i].i})`, e);
                            }
                        }
                    }
                }
                if (tier2.length) {
                    const passes2 = ['ao', 'bank', 'terrace', 'plateau', 'crest'];
                    for (let p = 0; p < passes2.length; p++) {
                        this._currentDriftPass = passes2[p];
                        for (let i = 0; i < tier2.length; i++) {
                            try {
                                this._drawStain(ctx, tier2[i]);
                            }
                            catch (e) {
                                console.error(`${MODULE_ID} | blood stain draw failed (id=${tier2[i].i})`, e);
                            }
                        }
                    }
                    if (mctx) {
                        for (let i = 0; i < tier2.length; i++) {
                            try {
                                this._drawSnowMaskStain(mctx, tier2[i]);
                            }
                            catch (e) {
                                console.error(`${MODULE_ID} | blood stain draw failed (id=${tier2[i].i})`, e);
                            }
                        }
                    }
                }
                if (tier3.length) {
                    const passes3 = ['ao', 'bank', 'terrace', 'plateau', 'crest'];
                    for (let p = 0; p < passes3.length; p++) {
                        this._currentDriftPass = passes3[p];
                        for (let i = 0; i < tier3.length; i++) {
                            try {
                                this._drawStain(ctx, tier3[i]);
                            }
                            catch (e) {
                                console.error(`${MODULE_ID} | blood stain draw failed (id=${tier3[i].i})`, e);
                            }
                        }
                    }
                    if (mctx) {
                        for (let i = 0; i < tier3.length; i++) {
                            try {
                                this._drawSnowMaskStain(mctx, tier3[i]);
                            }
                            catch (e) {
                                console.error(`${MODULE_ID} | blood stain draw failed (id=${tier3[i].i})`, e);
                            }
                        }
                    }
                }
                if (snowMaxX > snowMinX && typeof ctx.createPattern === 'function') {
                    const snowPat = BloodAtlas.snowWorldPattern(ctx);
                    if (snowPat) {
                        ctx.save();
                        ctx.globalCompositeOperation = 'source-atop';
                        ctx.globalAlpha = 1;
                        ctx.fillStyle = snowPat;
                        ctx.fillRect(snowMinX, snowMinY, snowMaxX - snowMinX, snowMaxY - snowMinY);
                        ctx.restore();
                    }
                }
                // Headless fallback: draw blood decals atop snow tiers
                this._currentDriftPass = null;
                for (let i = 0; i < tier4.length; i++) {
                    const st = tier4[i];
                    try {
                        this._drawStain(ctx, st);
                    }
                    catch (e) {
                        console.error(`${MODULE_ID} | blood stain draw failed (id=${st.i})`, e);
                    }
                }
            }
            else if (!realCanvas || !tier0Light.length) {
                // Headless fallback L1-only snow chunk: draw fresh blood atop L1 frost
                this._currentDriftPass = null;
                for (let i = 0; i < tier4.length; i++) {
                    const st = tier4[i];
                    try {
                        this._drawStain(ctx, st);
                    }
                    catch (e) {
                        console.error(`${MODULE_ID} | blood stain draw failed (id=${st.i})`, e);
                    }
                }
            }
            if (!hasHfSnow && realCanvas && !mctx && chunk && chunk.tid === undefined) {
                const hasAnyDeepInChunk = Boolean(chunkKey && ((this._lowSnowCounts.get(chunkKey) || 0) > 0 || (this._driftCounts.get(chunkKey) || 0) > 0));
                this._syncHfUnderlay(chunk, ctx, chunkOx, chunkOy, chunkKey, bounds, !hasAnyDeepInChunk);
            }
        }
        finally {
            this._currentDriftPass = prevPass;
        }
    }
    /**
     * Maintains the cached non-trench stain base (`chunk.snowBase`) and snow alpha mask (`chunk.snowMask`)
     * for a chunk. When a token walks/drags across snowdrifts, the snowdrifts themselves are NOT redrawn at all:
     *  1) when the first footprint/furrow enters an already-baked snow chunk, the base is copied from `chunk.canvas`
     *     via a single `drawImage` call with 0 `_drawStain` invocations;
     *  2) on every subsequent step, the base is already valid (`snowBaseValid = true`) and is simply blitted into `drect`
     *     with one `drawImage`, redrawing only the 1–4 new trench stamps intersecting `drect`!
     */
    _ensureChunkSnowBase(chunk, ox, oy, allMembers, key = '', canCopyCanvas = false) {
        const px = chunk.px;
        if (!chunk.snowBase || chunk.snowBase.width !== px) {
            chunk.snowBase = document.createElement('canvas');
            chunk.snowBase.width = chunk.snowBase.height = px;
            chunk.snowBaseValid = false;
            chunk.snowBaseMaxId = 0;
        }
        const hasNonSnow = key
            ? (this._nonSnowCounts.get(key) || 0) > 0
            : allMembers.some(s => !this._isSnowCarveStain(s) && Number(s.m) !== 2);
        const hasLowSnow = key
            ? (this._lowSnowCounts.get(key) || 0) > 0
            : allMembers.some(s => !this._isSnowCarveStain(s) && Number(s.m) === 2 && (s.lv || 1) <= 2);
        const needSeparateMask = hasNonSnow || hasLowSnow;
        let maxNonCarveId = 0;
        for (let i = allMembers.length - 1; i >= 0; i--) {
            const st = allMembers[i];
            if (!this._isSnowCarveStain(st)) {
                maxNonCarveId = st.i;
                break;
            }
        }
        if (chunk.snowBaseValid) {
            // When a non-trench stain in a chunk with a valid `snowBase` was locally replaced, added, or removed
            // (e.g. raising snow level with the Droplets brush or tinting a snowdrift with blood),
            // redraw ONLY `snowBaseDirtyRect` directly onto `chunk.snowBase` (and `chunk.snowMask`),
            // preserving `snowBaseValid = true` and exact visual parity with neighboring chunks!
            if (chunk.snowBaseDirtyRect) {
                const dr = chunk.snowBaseDirtyRect;
                chunk.snowBaseDirtyRect = null;
                chunk.snowBaseDirty = false;
                const limitId = Math.max(chunk.snowBaseMaxId, maxNonCarveId);
                const brx0 = Math.max(0, Math.floor((dr.x0 - ox) * this.scale) - 4);
                const bry0 = Math.max(0, Math.floor((dr.y0 - oy) * this.scale) - 4);
                const brx1 = Math.min(px, Math.ceil((dr.x1 - ox) * this.scale) + 4);
                const bry1 = Math.min(px, Math.ceil((dr.y1 - oy) * this.scale) + 4);
                const brw = brx1 - brx0, brh = bry1 - bry0;
                if (brw > 0 && brh > 0) {
                    const bsx0 = ox + brx0 / this.scale, bsy0 = oy + bry0 / this.scale;
                    const bsx1 = ox + brx1 / this.scale, bsy1 = oy + bry1 / this.scale;
                    const bctx = chunk.snowBase.getContext('2d');
                    bctx.save();
                    bctx.setTransform(1, 0, 0, 1, 0, 0);
                    bctx.beginPath();
                    bctx.rect(brx0, bry0, brw, brh);
                    bctx.clip();
                    bctx.clearRect(brx0, bry0, brw, brh);
                    bctx.setTransform(this.scale, 0, 0, this.scale, -ox * this.scale, -oy * this.scale);
                    let mctx = null;
                    if (needSeparateMask && (!chunk.snowMask || chunk.snowMask === chunk.snowBase)) {
                        const mcv = document.createElement('canvas');
                        mcv.width = mcv.height = px;
                        const initMctx = mcv.getContext('2d');
                        initMctx.drawImage(chunk.snowBase, 0, 0);
                        if (hasLowSnow && !hasNonSnow) {
                            initMctx.drawImage(chunk.snowBase, 0, 0);
                            initMctx.drawImage(chunk.snowBase, 0, 0);
                        }
                        chunk.snowMask = mcv;
                    }
                    if (chunk.snowMask && chunk.snowMask !== chunk.snowBase) {
                        mctx = chunk.snowMask.getContext('2d');
                        mctx.save();
                        mctx.setTransform(1, 0, 0, 1, 0, 0);
                        mctx.beginPath();
                        mctx.rect(brx0, bry0, brw, brh);
                        mctx.clip();
                        mctx.clearRect(brx0, bry0, brw, brh);
                        mctx.setTransform(this.scale, 0, 0, this.scale, -ox * this.scale, -oy * this.scale);
                    }
                    const subBase = [];
                    const qPadBase = _hasRealCanvas2D() ? HF_PAD_SCENE : 0;
                    const qx0 = bsx0 - qPadBase, qy0 = bsy0 - qPadBase;
                    const qx1 = bsx1 + qPadBase, qy1 = bsy1 + qPadBase;
                    for (let i = 0; i < allMembers.length; i++) {
                        const st = allMembers[i];
                        if (st.i > limitId)
                            break;
                        if (this._isSnowCarveStain(st))
                            continue;
                        const sr = this._stainSpanRadius(st);
                        if (st.x + sr < qx0 || st.x - sr > qx1 || st.y + sr < qy0 || st.y - sr > qy1)
                            continue;
                        subBase.push(st);
                    }
                    this._renderBaseMembersLayered(bctx, subBase, mctx, { x0: bsx0, y0: bsy0, x1: bsx1, y1: bsy1 });
                    bctx.restore();
                    bctx.setTransform(1, 0, 0, 1, 0, 0);
                    if (mctx) {
                        mctx.restore();
                        mctx.setTransform(1, 0, 0, 1, 0, 0);
                    }
                }
                chunk.snowBaseMaxId = limitId;
            }
            if (maxNonCarveId > chunk.snowBaseMaxId) {
                const bctx = chunk.snowBase.getContext('2d');
                let mctx = null;
                let startIdx = allMembers.length;
                while (startIdx > 0 && allMembers[startIdx - 1].i > chunk.snowBaseMaxId)
                    startIdx--;
                const tailBase = [];
                let tailHasSnow = false;
                let tx0 = Infinity, ty0 = Infinity, tx1 = -Infinity, ty1 = -Infinity;
                for (let i = startIdx; i < allMembers.length; i++) {
                    const st = allMembers[i];
                    if (st.i <= chunk.snowBaseMaxId || this._isSnowCarveStain(st))
                        continue;
                    if ((Number(st.m) !== 2 || (st.lv || 1) <= 2) && (!chunk.snowMask || chunk.snowMask === chunk.snowBase)) {
                        const mcv = document.createElement('canvas');
                        mcv.width = mcv.height = px;
                        const initMctx = mcv.getContext('2d');
                        initMctx.drawImage(chunk.snowBase, 0, 0);
                        if (hasLowSnow && !hasNonSnow) {
                            initMctx.drawImage(chunk.snowBase, 0, 0);
                            initMctx.drawImage(chunk.snowBase, 0, 0);
                        }
                        chunk.snowMask = mcv;
                    }
                    if (Number(st.m) === 2) {
                        tailHasSnow = true;
                        const sr = this._stainSpanRadius(st);
                        if (st.x - sr < tx0)
                            tx0 = st.x - sr;
                        if (st.y - sr < ty0)
                            ty0 = st.y - sr;
                        if (st.x + sr > tx1)
                            tx1 = st.x + sr;
                        if (st.y + sr > ty1)
                            ty1 = st.y + sr;
                    }
                    tailBase.push(st);
                }
                if (tailHasSnow && tx1 > tx0) {
                    const brx0 = Math.max(0, Math.floor((tx0 - ox) * this.scale) - 4);
                    const bry0 = Math.max(0, Math.floor((ty0 - oy) * this.scale) - 4);
                    const brx1 = Math.min(px, Math.ceil((tx1 - ox) * this.scale) + 4);
                    const bry1 = Math.min(px, Math.ceil((ty1 - oy) * this.scale) + 4);
                    const brw = brx1 - brx0, brh = bry1 - bry0;
                    if (brw > 0 && brh > 0) {
                        const bsx0 = ox + brx0 / this.scale, bsy0 = oy + bry0 / this.scale;
                        const bsx1 = ox + brx1 / this.scale, bsy1 = oy + bry1 / this.scale;
                        bctx.save();
                        bctx.setTransform(1, 0, 0, 1, 0, 0);
                        bctx.beginPath();
                        bctx.rect(brx0, bry0, brw, brh);
                        bctx.clip();
                        bctx.clearRect(brx0, bry0, brw, brh);
                        bctx.setTransform(this.scale, 0, 0, this.scale, -ox * this.scale, -oy * this.scale);
                        if (chunk.snowMask && chunk.snowMask !== chunk.snowBase) {
                            mctx = chunk.snowMask.getContext('2d');
                            mctx.save();
                            mctx.setTransform(1, 0, 0, 1, 0, 0);
                            mctx.beginPath();
                            mctx.rect(brx0, bry0, brw, brh);
                            mctx.clip();
                            mctx.clearRect(brx0, bry0, brw, brh);
                            mctx.setTransform(this.scale, 0, 0, this.scale, -ox * this.scale, -oy * this.scale);
                        }
                        const subBase = [];
                        const qx0 = bsx0 - HF_PAD_SCENE, qy0 = bsy0 - HF_PAD_SCENE;
                        const qx1 = bsx1 + HF_PAD_SCENE, qy1 = bsy1 + HF_PAD_SCENE;
                        for (let i = 0; i < allMembers.length; i++) {
                            const st = allMembers[i];
                            if (st.i > maxNonCarveId)
                                break;
                            if (this._isSnowCarveStain(st))
                                continue;
                            const sr = this._stainSpanRadius(st);
                            if (st.x + sr < qx0 || st.x - sr > qx1 || st.y + sr < qy0 || st.y - sr > qy1)
                                continue;
                            subBase.push(st);
                        }
                        this._renderBaseMembersLayered(bctx, subBase, mctx, { x0: bsx0, y0: bsy0, x1: bsx1, y1: bsy1 });
                        bctx.restore();
                        bctx.setTransform(1, 0, 0, 1, 0, 0);
                        if (mctx) {
                            mctx.restore();
                            mctx.setTransform(1, 0, 0, 1, 0, 0);
                        }
                    }
                }
                else {
                    bctx.setTransform(this.scale, 0, 0, this.scale, -ox * this.scale, -oy * this.scale);
                    if (chunk.snowMask && chunk.snowMask !== chunk.snowBase) {
                        mctx = chunk.snowMask.getContext('2d');
                        mctx.setTransform(this.scale, 0, 0, this.scale, -ox * this.scale, -oy * this.scale);
                    }
                    this._renderBaseMembersLayered(bctx, tailBase, mctx);
                    bctx.setTransform(1, 0, 0, 1, 0, 0);
                    if (mctx)
                        mctx.setTransform(1, 0, 0, 1, 0, 0);
                }
                chunk.snowBaseMaxId = maxNonCarveId;
            }
            chunk.snowBaseMaxId = maxNonCarveId;
            return;
        }
        // Fast path: if the chunk is already baked WITHOUT carves and contains only snow (no blood on top),
        // and `canCopyCanvas` is true (`chunk.canvas` is guaranteed intact),
        // `chunk.canvas` already holds the finished image of all drifts in the chunk — copy it in O(1)!
        if (canCopyCanvas && chunk.baked && !chunk.hasCarve && !chunk.snowBaseDirty && !hasNonSnow && maxNonCarveId <= chunk.maxId) {
            const bctx = chunk.snowBase.getContext('2d');
            bctx.setTransform(1, 0, 0, 1, 0, 0);
            bctx.clearRect(0, 0, px, px);
            bctx.drawImage(chunk.canvas, 0, 0);
            if (hasLowSnow) {
                if (!chunk.snowMask || chunk.snowMask === chunk.snowBase || chunk.snowMask.width !== px) {
                    chunk.snowMask = document.createElement('canvas');
                    chunk.snowMask.width = chunk.snowMask.height = px;
                }
                const mctx = chunk.snowMask.getContext('2d');
                mctx.setTransform(1, 0, 0, 1, 0, 0);
                mctx.clearRect(0, 0, px, px);
                // Triple GPU blit boosts translucent snow-dusting alpha (0.45..0.65) into a dense mask (0.84..0.96)
                // with 0 `_drawStain` calls so boot prints (`FOOTPRINT`) on light snow do not fade out after `destination-in`!
                mctx.drawImage(chunk.snowBase, 0, 0);
                mctx.drawImage(chunk.snowBase, 0, 0);
                mctx.drawImage(chunk.snowBase, 0, 0);
            }
            else {
                chunk.snowMask = chunk.snowBase;
            }
            chunk.snowBaseValid = true;
            chunk.snowBaseDirty = false;
            chunk.snowBaseMaxId = maxNonCarveId;
            return;
        }
        const bctx = chunk.snowBase.getContext('2d');
        bctx.setTransform(1, 0, 0, 1, 0, 0);
        bctx.clearRect(0, 0, px, px);
        bctx.setTransform(this.scale, 0, 0, this.scale, -ox * this.scale, -oy * this.scale);
        let mctx = null;
        if (needSeparateMask) {
            if (!chunk.snowMask || chunk.snowMask === chunk.snowBase || chunk.snowMask.width !== px) {
                chunk.snowMask = document.createElement('canvas');
                chunk.snowMask.width = chunk.snowMask.height = px;
            }
            mctx = chunk.snowMask.getContext('2d');
            mctx.setTransform(1, 0, 0, 1, 0, 0);
            mctx.clearRect(0, 0, px, px);
            mctx.setTransform(this.scale, 0, 0, this.scale, -ox * this.scale, -oy * this.scale);
        }
        else {
            chunk.snowMask = chunk.snowBase;
        }
        this._renderBaseMembersLayered(bctx, allMembers, mctx, { x0: ox, y0: oy, x1: ox + CHUNK, y1: oy + CHUNK });
        bctx.setTransform(1, 0, 0, 1, 0, 0);
        if (mctx)
            mctx.setTransform(1, 0, 0, 1, 0, 0);
        chunk.snowBaseValid = true;
        chunk.snowBaseDirty = false;
        chunk.snowBaseMaxId = maxNonCarveId;
    }
    /**
     * Render a chunk's stain list with pixel-perfect clipping of depressed snow footprints/trenches.
     * Supports an optional `clip = { rx0, ry0, rw, rh }` (in chunk canvas pixels) and the `chunk.snowBase` cache.
     */
    _renderMembersWithSnowCarve(ctx, px, ox, oy, members, clip = null, chunk = null, allMembers = null, key = '', canCopyCanvas = false, fastHfCarve = false, fastBlood = null, isSliced = false, fastL1 = null, extraDirtyStains = null, dirtyBasePatch = null) {
        const rx0 = clip ? clip.rx0 : 0;
        const ry0 = clip ? clip.ry0 : 0;
        const rw = clip ? clip.rw : px;
        const rh = clip ? clip.rh : px;
        let hasSnowCarve = Boolean(fastHfCarve ||
            chunk?.hasCarve ||
            chunk?.snowBaseValid ||
            (key && (this._carveMembers.get(key)?.size ?? 0) > 0));
        if (!hasSnowCarve) {
            for (let i = 0; i < members.length; i++) {
                if (this._isSnowCarveStain(members[i])) {
                    hasSnowCarve = true;
                    break;
                }
            }
        }
        // Real browser Canvas2D: unified snow carving pipeline for ALL snow tiers (lv = 1..15):
        //  - lv = 1 frost receives crisp `source-atop` boot/paw/hoof prints (no 3D berm, never on bare ground);
        //  - lv = 2..15 drifts route footprints & SMEAR trenches directly into the 3D heightfield!
        // Never fall through to the legacy 2D `snowBase`+`berm` path in real Canvas2D — otherwise L1-only chunks
        // diverge from chunks with distant L2+ snow and paint 3D berms onto flat frost.
        if (_hasRealCanvas2D() && hasSnowCarve) {
            const allCarves = fastHfCarve ? members : [];
            if (!fastHfCarve) {
                for (let i = 0; i < members.length; i++) {
                    const st = members[i];
                    if (this._isSnowCarveStain(st))
                        allCarves.push(st);
                }
            }
            const deferClear = Boolean(fastHfCarve && clip && chunk?.hfCache?.H);
            if (clip) {
                ctx.save();
                ctx.setTransform(1, 0, 0, 1, 0, 0);
                ctx.beginPath();
                ctx.rect(rx0, ry0, rw, rh);
                ctx.clip();
                if (!deferClear)
                    ctx.clearRect(rx0, ry0, rw, rh);
            }
            else {
                ctx.setTransform(1, 0, 0, 1, 0, 0);
                ctx.clearRect(0, 0, px, px);
            }
            let didDraw = true;
            try {
                ctx.setTransform(this.scale, 0, 0, this.scale, -ox * this.scale, -oy * this.scale);
                const layerBounds = clip
                    ? { x0: ox + rx0 / this.scale, y0: oy + ry0 / this.scale, x1: ox + (rx0 + rw) / this.scale, y1: oy + (ry0 + rh) / this.scale }
                    : { x0: ox, y0: oy, x1: ox + CHUNK, y1: oy + CHUNK };
                if (deferClear) {
                    const hasCachedUnderlay = Boolean(chunk?.hfUnderlayValid && chunk?.hfUnderlay);
                    const hasFastL1 = Boolean(fastL1 && fastL1.length > 0);
                    const hasFastBlood = Boolean(fastBlood && fastBlood.length > 0);
                    const drawUnderlayCb = (!hasCachedUnderlay && (hasFastL1 || hasFastBlood))
                        ? (ux0, uy0, ux1, uy1) => {
                            const prevPass = this._currentDriftPass;
                            this._currentDriftPass = null;
                            ctx.save();
                            ctx.globalCompositeOperation = 'source-over';
                            ctx.globalAlpha = 1;
                            try {
                                let subL1 = null;
                                if (hasFastL1 && fastL1) {
                                    for (let i = 0; i < fastL1.length; i++) {
                                        const s = fastL1[i];
                                        const sr = this._stainSpanRadius(s);
                                        if (s.x + sr >= ux0 - 4 && s.x - sr <= ux1 + 4 && s.y + sr >= uy0 - 4 && s.y - sr <= uy1 + 4) {
                                            if (!subL1)
                                                subL1 = [];
                                            subL1.push(s);
                                        }
                                    }
                                }
                                if (subL1 && subL1.length > 0) {
                                    const subBlood = [];
                                    if (fastBlood) {
                                        for (let i = 0; i < fastBlood.length; i++) {
                                            const b = fastBlood[i];
                                            const br = this._stainSpanRadius(b);
                                            if (b.x + br >= ux0 - 4 && b.x - br <= ux1 + 4 && b.y + br >= uy0 - 4 && b.y - br <= uy1 + 4) {
                                                subBlood.push(b);
                                            }
                                        }
                                    }
                                    const subPrints = [];
                                    for (let i = 0; i < allCarves.length; i++) {
                                        const st = allCarves[i];
                                        if (st?.t === STAIN.FOOTPRINT) {
                                            const fr = (Number(st.s) || 80) * 0.76;
                                            if (st.x + fr >= ux0 - 4 && st.x - fr <= ux1 + 4 && st.y + fr >= uy0 - 4 && st.y - fr <= uy1 + 4) {
                                                subPrints.push(st);
                                            }
                                        }
                                    }
                                    if (subPrints.length > 1)
                                        subPrints.sort((a, b) => a.i - b.i);
                                    this._renderL1BloodUnderlay(ctx, subL1, subPrints, subBlood, { x0: ux0, y0: uy0, x1: ux1, y1: uy1 }, null);
                                }
                                else if (fastBlood) {
                                    for (let i = 0; i < fastBlood.length; i++) {
                                        const b = fastBlood[i];
                                        const br = this._stainSpanRadius(b);
                                        if (b.x + br >= ux0 - 8 && b.x - br <= ux1 + 8 && b.y + br >= uy0 - 8 && b.y - br <= uy1 + 8) {
                                            this._drawStain(ctx, b);
                                        }
                                    }
                                }
                            }
                            finally {
                                ctx.restore();
                                this._currentDriftPass = prevPass;
                            }
                        }
                        : null;
                    didDraw = this._renderSnowHeightfield(ctx, [], null, layerBounds, allCarves, chunk, ox, oy, fastBlood, key, true, null, drawUnderlayCb, extraDirtyStains, null, dirtyBasePatch);
                }
                else {
                    this._renderBaseMembersLayered(ctx, members, null, layerBounds, allCarves, chunk, ox, oy, key);
                }
                if (chunk) {
                    chunk.hasCarve = allCarves.length > 0 || (key ? (this._carveMembers.get(key)?.size ?? 0) > 0 : false);
                    if (!isSliced) {
                        chunk.snowBaseDirty = false;
                        chunk.snowBaseDirtyRect = null;
                    }
                }
            }
            finally {
                if (clip)
                    ctx.restore();
            }
            return didDraw;
        }
        if (!hasSnowCarve) {
            if (chunk) {
                if (!clip)
                    chunk.hasCarve = false;
                if (!isSliced) {
                    chunk.snowBaseDirty = false;
                    chunk.snowBaseDirtyRect = null;
                }
            }
            if (clip) {
                ctx.save();
                ctx.setTransform(1, 0, 0, 1, 0, 0);
                ctx.beginPath();
                ctx.rect(rx0, ry0, rw, rh);
                ctx.clip();
                ctx.clearRect(rx0, ry0, rw, rh);
            }
            else {
                ctx.setTransform(1, 0, 0, 1, 0, 0);
                ctx.clearRect(0, 0, px, px);
            }
            ctx.setTransform(this.scale, 0, 0, this.scale, -ox * this.scale, -oy * this.scale);
            const layerBounds = clip
                ? { x0: ox + rx0 / this.scale, y0: oy + ry0 / this.scale, x1: ox + (rx0 + rw) / this.scale, y1: oy + (ry0 + rh) / this.scale }
                : { x0: ox, y0: oy, x1: ox + CHUNK, y1: oy + CHUNK };
            this._renderBaseMembersLayered(ctx, members, null, layerBounds, null, chunk, ox, oy, key);
            if (clip)
                ctx.restore();
            return true;
        }
        if (!this._scratchCarve || this._scratchCarve.width !== px) {
            this._scratchCarve = document.createElement('canvas');
            this._scratchCarve.width = this._scratchCarve.height = px;
        }
        const cctx = this._scratchCarve.getContext('2d');
        // UNIFIED pipeline via the `chunk.snowBase` / `chunk.snowMask` cache:
        // both full chunk rebakes (`clip == null`) and partial `dirtyRect` updates (`clip != null`),
        // for snow-only chunks and snow + blood chunks alike, pass through the EXACT SAME
        // compositing branch so neighboring 1024×1024 chunks never diverge in brightness or opacity across seams!
        if (chunk && allMembers) {
            this._ensureChunkSnowBase(chunk, ox, oy, allMembers, key, Boolean(clip && canCopyCanvas));
            chunk.hasCarve = true;
            if (clip) {
                ctx.save();
                ctx.setTransform(1, 0, 0, 1, 0, 0);
                ctx.beginPath();
                ctx.rect(rx0, ry0, rw, rh);
                ctx.clip();
                ctx.clearRect(rx0, ry0, rw, rh);
                cctx.save();
                cctx.setTransform(1, 0, 0, 1, 0, 0);
                cctx.beginPath();
                cctx.rect(rx0, ry0, rw, rh);
                cctx.clip();
            }
            else {
                ctx.setTransform(1, 0, 0, 1, 0, 0);
                ctx.clearRect(0, 0, px, px);
            }
            try {
                // 1. Blit the prebaked snow and base-stain layer into `drect` with a single `drawImage` call
                ctx.setTransform(1, 0, 0, 1, 0, 0);
                ctx.globalCompositeOperation = 'source-over';
                ctx.globalAlpha = 1;
                ctx.drawImage(chunk.snowBase, rx0, ry0, rw, rh, rx0, ry0, rw, rh);
                const carveList = [];
                for (let i = 0; i < members.length; i++) {
                    const st = members[i];
                    if (this._isSnowCarveStain(st))
                        carveList.push(st);
                }
                if (!carveList.length)
                    return;
                // 2. Assemble trampled rut/footprint relief pass by pass (berm → rim → lip → wall → bed) into a single buffer
                cctx.setTransform(1, 0, 0, 1, 0, 0);
                cctx.globalCompositeOperation = 'source-over';
                cctx.globalAlpha = 1;
                cctx.clearRect(rx0, ry0, rw, rh);
                cctx.setTransform(this.scale, 0, 0, this.scale, -ox * this.scale, -oy * this.scale);
                for (let i = 0; i < carveList.length; i++)
                    this._drawSnowCarvePass(cctx, carveList[i], 'berm');
                for (let i = 0; i < carveList.length; i++)
                    this._drawSnowCarvePass(cctx, carveList[i], 'rim');
                for (let i = 0; i < carveList.length; i++)
                    this._drawSnowCarvePass(cctx, carveList[i], 'lip');
                for (let i = 0; i < carveList.length; i++)
                    this._drawSnowCarvePass(cctx, carveList[i], 'wall');
                for (let i = 0; i < carveList.length; i++)
                    this._drawSnowCarvePass(cctx, carveList[i], 'bed');
                // Infuse trampled trench/prints with the same world-aligned FA snow grain so carved depressions never look plastic
                const carveTexPat = BloodAtlas.snowWorldPattern(cctx);
                if (carveTexPat) {
                    cctx.save();
                    cctx.globalCompositeOperation = 'source-atop';
                    cctx.globalAlpha = 0.42;
                    cctx.fillStyle = carveTexPat;
                    cctx.fillRect(ox + rx0 / this.scale, oy + ry0 / this.scale, rw / this.scale, rh / this.scale);
                    cctx.restore();
                }
                // 3. UNIFIED pixel-perfect compositing for ALL chunks (both pure snow and bloodied snow):
                //    clip the furrow relief against the snow alpha mask `maskCanvas` (`destination-in`), then slightly
                //    attenuate the base drift gloss (`destination-out`, alpha=0.18) and composite the rut relief
                //    on top (`source-over`, alpha=0.88). This yields a dense opaque furrow (~0.98) without dark map
                //    floor bleed-through and guarantees 100% brightness parity across chunk boundaries!
                const maskCanvas = chunk.snowMask || chunk.snowBase;
                cctx.setTransform(1, 0, 0, 1, 0, 0);
                cctx.save();
                cctx.globalAlpha = 1;
                cctx.globalCompositeOperation = 'destination-in';
                cctx.drawImage(maskCanvas, rx0, ry0, rw, rh, rx0, ry0, rw, rh);
                cctx.globalCompositeOperation = 'source-over';
                cctx.restore();
                ctx.setTransform(1, 0, 0, 1, 0, 0);
                ctx.save();
                ctx.globalAlpha = 0.18;
                ctx.globalCompositeOperation = 'destination-out';
                ctx.drawImage(this._scratchCarve, rx0, ry0, rw, rh, rx0, ry0, rw, rh);
                ctx.globalAlpha = 0.88;
                ctx.globalCompositeOperation = 'source-over';
                ctx.drawImage(this._scratchCarve, rx0, ry0, rw, rh, rx0, ry0, rw, rh);
                ctx.globalAlpha = 1;
                ctx.restore();
            }
            finally {
                if (clip) {
                    cctx.restore();
                    ctx.restore();
                }
            }
            return;
        }
        if (!this._scratchMask || this._scratchMask.width !== px) {
            this._scratchMask = document.createElement('canvas');
            this._scratchMask.width = this._scratchMask.height = px;
        }
        const mctx = this._scratchMask.getContext('2d');
        if (clip) {
            ctx.save();
            ctx.setTransform(1, 0, 0, 1, 0, 0);
            ctx.beginPath();
            ctx.rect(rx0, ry0, rw, rh);
            ctx.clip();
            ctx.clearRect(rx0, ry0, rw, rh);
            mctx.save();
            mctx.setTransform(1, 0, 0, 1, 0, 0);
            mctx.beginPath();
            mctx.rect(rx0, ry0, rw, rh);
            mctx.clip();
            cctx.save();
            cctx.setTransform(1, 0, 0, 1, 0, 0);
            cctx.beginPath();
            cctx.rect(rx0, ry0, rw, rh);
            cctx.clip();
        }
        try {
            // 1. Render non-snow stains and existing snow into the main chunk canvas,
            //    while stamping a pure snow mask into `mctx` (for pixel-perfect clipping of tracks along snow edges)
            mctx.setTransform(1, 0, 0, 1, 0, 0);
            mctx.clearRect(rx0, ry0, rw, rh);
            mctx.setTransform(this.scale, 0, 0, this.scale, -ox * this.scale, -oy * this.scale);
            ctx.setTransform(this.scale, 0, 0, this.scale, -ox * this.scale, -oy * this.scale);
            const carveList = [];
            for (let i = 0; i < members.length; i++) {
                if (this._isSnowCarveStain(members[i]))
                    carveList.push(members[i]);
            }
            const layerBounds2 = clip
                ? { x0: ox + rx0 / this.scale, y0: oy + ry0 / this.scale, x1: ox + (rx0 + rw) / this.scale, y1: oy + (ry0 + rh) / this.scale }
                : { x0: ox, y0: oy, x1: ox + CHUNK, y1: oy + CHUNK };
            this._renderBaseMembersLayered(ctx, members, mctx, layerBounds2);
            if (!carveList.length)
                return;
            // 2. Pass A: carve away the fluffy white cap of existing snow (`destination-out`) in a unified non-accumulating mask
            cctx.setTransform(1, 0, 0, 1, 0, 0);
            cctx.globalCompositeOperation = 'source-over';
            cctx.globalAlpha = 1;
            cctx.clearRect(rx0, ry0, rw, rh);
            cctx.setTransform(this.scale, 0, 0, this.scale, -ox * this.scale, -oy * this.scale);
            for (let i = 0; i < carveList.length; i++) {
                this._drawSnowCarvePass(cctx, carveList[i], 'carve');
            }
            ctx.save();
            ctx.setTransform(1, 0, 0, 1, 0, 0);
            ctx.globalCompositeOperation = 'destination-out';
            ctx.globalAlpha = 0.46;
            ctx.drawImage(this._scratchCarve, rx0, ry0, rw, rh, rx0, ry0, rw, rh);
            ctx.restore();
            // 3. Pass B: assemble trampled rut/footprint relief pass by pass (berm → rim → lip → wall → bed) with `globalAlpha = 1`
            //    so overlapping stamps merge into a monolithic trough WITHOUT alpha stacking
            cctx.setTransform(1, 0, 0, 1, 0, 0);
            cctx.globalCompositeOperation = 'source-over';
            cctx.globalAlpha = 1;
            cctx.clearRect(rx0, ry0, rw, rh);
            cctx.setTransform(this.scale, 0, 0, this.scale, -ox * this.scale, -oy * this.scale);
            for (let i = 0; i < carveList.length; i++)
                this._drawSnowCarvePass(cctx, carveList[i], 'berm');
            for (let i = 0; i < carveList.length; i++)
                this._drawSnowCarvePass(cctx, carveList[i], 'rim');
            for (let i = 0; i < carveList.length; i++)
                this._drawSnowCarvePass(cctx, carveList[i], 'lip');
            for (let i = 0; i < carveList.length; i++)
                this._drawSnowCarvePass(cctx, carveList[i], 'wall');
            for (let i = 0; i < carveList.length; i++)
                this._drawSnowCarvePass(cctx, carveList[i], 'bed');
            // 4. Pixel-perfect clipping: keep the trampled rut/footprints ONLY where snow actually exists (`mctx`)
            cctx.setTransform(1, 0, 0, 1, 0, 0);
            cctx.save();
            cctx.globalAlpha = 1;
            cctx.globalCompositeOperation = 'destination-in';
            cctx.drawImage(this._scratchMask, rx0, ry0, rw, rh, rx0, ry0, rw, rh);
            cctx.restore();
            // 5. Composite the snow-clipped rut over the chunk canvas
            ctx.setTransform(1, 0, 0, 1, 0, 0);
            ctx.save();
            ctx.globalAlpha = 0.92;
            ctx.globalCompositeOperation = 'source-over';
            ctx.drawImage(this._scratchCarve, rx0, ry0, rw, rh, rx0, ry0, rw, rh);
            ctx.restore();
        }
        finally {
            if (clip) {
                cctx.restore();
                mctx.restore();
                ctx.restore();
            }
        }
    }
    /**
     * Individual rendering pass for a depressed snow footprint/trench:
     *  - 'carve': carves away the top layer of the snowdrift (`destination-out`);
     *  - 'berm' : outer cool ambient occlusion shadow of the displaced snow berm;
     *  - 'rim'  : raised sunlit snow ridge along both edges of the trench/print;
     *  - 'lip'  : soft bevel transitioning from the white ridge into the trough;
     *  - 'wall' : deep slate-blue inner shadow on the NW wall of the trench or toes/heel;
     *  - 'bed'  : compacted floor of the trench or boot/paw/hoof print.
     */
    _drawSnowCarvePass(ctx, st, pass) {
        const rng = _scratchRng.reset(st.seed);
        const kind = st.t === STAIN.FOOTPRINT
            ? (FP_KIND_BY_SUBTYPE[st.fp] ?? 'footprint')
            : (KIND_BY_TYPE[st.t] ?? 'splat');
        const variant = rng.int(BloodAtlas.kindCount(kind));
        const size = st.s * rng.range(0.94, 1.06);
        let grow = 1;
        const fade = this._fading.get(st.i);
        if (fade && fade.grow) {
            const p = Math.min(1, Math.max(0, (simNowMs() - fade.start) / Math.max(1, fade.ms)));
            grow = 1 - Math.pow(1 - p, 3);
        }
        rng.range(0.92, 1); // preserve deterministic RNG advance for `rot`
        const rot = st.r + rng.range(-0.05, 0.05);
        const isTrench = st.t === STAIN.SMEAR;
        const isFootprint = st.t === STAIN.FOOTPRINT;
        const wideY = isTrench ? 1.08 : 1;
        // Consistent deterministic reflection (flipX, flipY) across ALL passes of a trench stamp:
        // guarantees 100% alignment of jagged snow clumps across berm → rim → lip → wall → bed
        // (disabled for footprints/paws so left/right chirality is never inverted)
        const flipX = (isTrench && (st.seed & 2)) ? -1 : 1;
        const flipY = (isTrench && (st.seed & 4)) ? -1 : 1;
        // Fresh trenches/prints (a >= 0.72) draw at alpha = 1 with seamless overlap;
        // tracks partially buried by fresh snowfall (a < 0.72) smoothly dissolve beneath the snow
        const carveAlpha = Math.min(1, (Number(st.a) || 0.75) / 0.72);
        ctx.save();
        ctx.globalAlpha = carveAlpha;
        if (pass === 'carve') {
            const img = BloodAtlas.tinted(kind, variant, st.c, 2);
            const sx = size * (isTrench ? 0.94 : 0.96);
            const sy = size * (isTrench ? 0.84 : 0.96);
            ctx.translate(st.x, st.y);
            ctx.rotate(rot);
            ctx.scale(grow * flipX, grow * wideY * flipY);
            ctx.drawImage(img, -sx / 2, -sy / 2, sx, sy);
        }
        else if (pass === 'berm') {
            const bermImg = BloodAtlas.tinted(kind, variant, '#4a6286', 2);
            const sx = size * (isTrench ? 1.09 : 1.06);
            const sy = size * (isTrench ? 1.20 : 1.06);
            const ox = size * (isTrench ? 0.022 : 0.018);
            const oy = size * (isTrench ? 0.025 : 0.020);
            ctx.translate(st.x + ox, st.y + oy);
            ctx.rotate(rot);
            ctx.scale(grow * flipX, grow * wideY * flipY);
            ctx.globalAlpha = carveAlpha * (isTrench ? 0.42 : 0.44);
            ctx.drawImage(bermImg, -sx / 2, -sy / 2, sx, sy);
        }
        else if (pass === 'rim') {
            const rimImg = BloodAtlas.tinted(kind, variant, isFootprint ? '#ffffff' : '#eef4fc', 2);
            if (isFootprint) {
                const sx = size * 1.02;
                const sy = size * 1.02;
                const d = size * 0.022;
                const offsets = [[-d, -d], [d, -d], [-d, d], [d, d]];
                ctx.globalAlpha = carveAlpha * 0.80;
                for (let k = 0; k < offsets.length; k++) {
                    ctx.save();
                    ctx.translate(st.x + offsets[k][0], st.y + offsets[k][1]);
                    ctx.rotate(rot);
                    ctx.scale(grow, grow);
                    ctx.drawImage(rimImg, -sx / 2, -sy / 2, sx, sy);
                    ctx.restore();
                }
            }
            else {
                // Raised displaced snow bank along trench edges (stronger sunlit highlight on SE outer berm)
                const sx = size * 1.06;
                const sy = size * 1.18;
                const ox = size * 0.008;
                const oy = size * 0.010;
                ctx.translate(st.x + ox, st.y + oy);
                ctx.rotate(rot);
                ctx.scale(grow * flipX, grow * wideY * flipY);
                ctx.globalAlpha = carveAlpha * 0.72;
                ctx.drawImage(rimImg, -sx / 2, -sy / 2, sx, sy);
            }
        }
        else if (pass === 'lip') {
            const lipImg = BloodAtlas.tinted(kind, variant, '#889cb8', 2);
            const sx = size * (isTrench ? 1.00 : 1.00);
            const sy = size * (isTrench ? 0.96 : 1.00);
            const ox = size * (isTrench ? 0.006 : 0.008);
            const oy = size * (isTrench ? 0.008 : 0.010);
            ctx.translate(st.x + ox, st.y + oy);
            ctx.rotate(rot);
            ctx.scale(grow * flipX, grow * wideY * flipY);
            ctx.globalAlpha = carveAlpha * (isTrench ? 0.64 : 0.84);
            ctx.drawImage(lipImg, -sx / 2, -sy / 2, sx, sy);
        }
        else if (pass === 'wall') {
            // Deep shaded NW inner wall of the physical depression (uses darkened blood hue for bloody footprints!)
            const colW = parseColor(st.c);
            const isBloodyW = _isTintedCarveColor(st.c, colW);
            const wallCol = isBloodyW ? shadeHex(st.c, -0.35) : (isFootprint ? '#546c8c' : '#5e7496');
            const wallImg = BloodAtlas.tinted(kind, variant, wallCol, isBloodyW ? 0 : 2);
            const sx = size * (isTrench ? 0.96 : 0.98);
            const sy = size * (isTrench ? 0.88 : 0.98);
            const ox = -size * (isTrench ? 0.018 : 0.014);
            const oy = -size * (isTrench ? 0.022 : 0.016);
            ctx.translate(st.x + ox, st.y + oy);
            ctx.rotate(rot);
            ctx.scale(grow * flipX, grow * wideY * flipY);
            ctx.globalAlpha = carveAlpha * (isTrench ? 0.86 : 0.94);
            ctx.drawImage(wallImg, -sx / 2, -sy / 2, sx, sy);
        }
        else if (pass === 'bed') {
            const col = parseColor(st.c);
            const isBloody = _isTintedCarveColor(st.c, col);
            const bedColor = isBloody ? st.c : (isFootprint ? '#7a92b0' : '#9eb0c8');
            const bedImg = BloodAtlas.tinted(kind, variant, bedColor, isBloody ? 0 : 2);
            const sx = size * (isTrench ? 0.92 : 0.94);
            const sy = size * (isTrench ? 0.66 : 0.94);
            const ox = size * (isTrench ? 0.016 : 0.016);
            const oy = size * (isTrench ? 0.020 : 0.018);
            ctx.translate(st.x + ox, st.y + oy);
            ctx.rotate(rot);
            ctx.scale(grow * flipX, grow * wideY * flipY);
            ctx.globalAlpha = carveAlpha * (isTrench ? 0.92 : 0.95);
            ctx.drawImage(bedImg, -sx / 2, -sy / 2, sx, sy);
        }
        ctx.restore();
    }
    /** Ensure reusable scratch canvases and typed arrays for zero-readback CPU 3D snow heightfield rendering. */
    _ensureHfBuffers(fullW, fullH, outW, outH, bodyW, bodyH, needMask, needTint, needBlood = false, needTierTint = false, bloodTotalOverride = 0) {
        if (!this._hfOutCanvas || this._hfOutCanvas.width < outW || this._hfOutCanvas.height < outH) {
            this._hfOutCanvas = document.createElement('canvas');
            this._hfOutCanvas.width = Math.max(outW, this._hfOutCanvas.width || 0);
            this._hfOutCanvas.height = Math.max(outH, this._hfOutCanvas.height || 0);
            this._hfOutImg = null;
            this._hfOutU32 = null;
        }
        if (!this._hfShadowCanvas || this._hfShadowCanvas.width < outW || this._hfShadowCanvas.height < outH) {
            this._hfShadowCanvas = document.createElement('canvas');
            this._hfShadowCanvas.width = Math.max(outW, this._hfShadowCanvas.width || 0);
            this._hfShadowCanvas.height = Math.max(outH, this._hfShadowCanvas.height || 0);
            this._hfShadowImg = null;
            this._hfShadowU32 = null;
        }
        if (bodyW > 0 && bodyH > 0 && (!this._hfBodyCanvas || this._hfBodyCanvas.width < bodyW || this._hfBodyCanvas.height < bodyH)) {
            this._hfBodyCanvas = document.createElement('canvas');
            this._hfBodyCanvas.width = Math.max(bodyW, this._hfBodyCanvas.width || 0);
            this._hfBodyCanvas.height = Math.max(bodyH, this._hfBodyCanvas.height || 0);
            this._hfBodyImg = null;
            this._hfBodyU32 = null;
        }
        if (needMask && (!this._hfMaskCanvas || this._hfMaskCanvas.width < outW || this._hfMaskCanvas.height < outH)) {
            this._hfMaskCanvas = document.createElement('canvas');
            this._hfMaskCanvas.width = Math.max(outW, this._hfMaskCanvas.width || 0);
            this._hfMaskCanvas.height = Math.max(outH, this._hfMaskCanvas.height || 0);
            this._hfMaskImg = null;
        }
        const blkW = (fullW + 7) >> 3;
        const blkH = (fullH + 7) >> 3;
        const blkTotal = blkW * blkH;
        if (!this._hfBlockMask || this._hfBlockMask.length < blkTotal) {
            this._hfBlockMask = new Uint8Array(blkTotal);
            this._hfBlockMaxH = new Float32Array(blkTotal);
            this._hfBlockMinH = new Float32Array(blkTotal);
            this._hfBlockUpMaxH = new Float32Array(blkTotal);
            this._hfChangedBlkMask = new Uint8Array(blkTotal);
            this._hfChangedBlkMaxH = new Float32Array(blkTotal);
            this._hfMeltBlkMask = new Uint8Array(blkTotal);
        }
        const total = fullW * fullH;
        if (!this._hfH || this._hfH.length < total) {
            this._hfH = new Float32Array(total);
            this._hfH2 = new Float32Array(total);
            this._hfTierAcc = new Float32Array(total);
            this._hfSnowId = new Uint32Array(total);
            this._hfTierId = new Uint32Array(total);
            this._hfMaskBuf = new Uint8Array(total);
        }
        if (needTint) {
            const outTotal = outW * outH;
            if (!this._hfTintA || this._hfTintA.length < outTotal) {
                this._hfTintR = new Float32Array(outTotal);
                this._hfTintG = new Float32Array(outTotal);
                this._hfTintB = new Float32Array(outTotal);
                this._hfTintA = new Float32Array(outTotal);
            }
        }
        if (needTierTint) {
            if (!this._hfTierTintA || this._hfTierTintA.length < total) {
                this._hfTierTintR = new Float32Array(total);
                this._hfTierTintG = new Float32Array(total);
                this._hfTierTintB = new Float32Array(total);
                this._hfTierTintA = new Float32Array(total);
            }
        }
        if (needBlood) {
            const bloodTotal = bloodTotalOverride > 0 ? bloodTotalOverride : outW * outH;
            if (!this._hfBloodCore || this._hfBloodCore.length < bloodTotal) {
                this._hfBloodR = new Float32Array(bloodTotal);
                this._hfBloodG = new Float32Array(bloodTotal);
                this._hfBloodB = new Float32Array(bloodTotal);
                this._hfBloodCore = new Float32Array(bloodTotal);
                this._hfBloodHalo = new Float32Array(bloodTotal);
                this._hfBloodDry = new Float32Array(bloodTotal);
            }
        }
    }
    /**
     * Blit a compact dirty sub-rectangle from a large CPU ImageData buffer (`bodyImg`/`shImg`/`outImg`)
     * onto `ctx` via an exact-sized CPU-backed scratch tile (~250 KB instead of 4–22 MB).
     * Using exact tile dimensions (`srcRect === imageBounds`) keeps Skia on its fast, unconstrained
     * bilinear sampler (bit-exact parity with full-bake on rotated tiles) while eliminating 25–60 ms
     * full-canvas CPU→GPU re-upload stalls!
     */
    _blitDirtySubrect(slotName, ctx, srcU32, srcData, srcStride, copyX0, copyY0, copyW, copyH, zeroBorder, dstX, dstY, dstW, dstH) {
        if (copyW <= 0 || copyH <= 0)
            return;
        const pad = zeroBorder ? 1 : 0;
        const needW = copyW + (pad << 1);
        const needH = copyH + (pad << 1);
        let slot = this[slotName];
        if (!slot || needW > slot.w || needH > slot.h) {
            const capW = Math.max(slot ? slot.w : 0, (needW + 63) & ~63);
            const capH = Math.max(slot ? slot.h : 0, (needH + 63) & ~63);
            const cv = slot ? slot.cv : document.createElement('canvas');
            cv.width = capW;
            cv.height = capH;
            const dctx = slot ? slot.ctx : cv.getContext('2d', { willReadFrequently: true });
            const img = dctx.createImageData(capW, capH);
            const u32 = img.data?.buffer
                ? new Uint32Array(img.data.buffer, img.data.byteOffset, img.data.byteLength >>> 2)
                : null;
            slot = { cv, ctx: dctx, img, u32, w: capW, h: capH };
            this[slotName] = slot;
        }
        const slotStride = slot.w;
        if (srcU32 && slot.u32) {
            const dstU32 = slot.u32;
            if (zeroBorder) {
                dstU32.fill(0, 0, needW);
                const botOff = (copyH + 1) * slotStride;
                dstU32.fill(0, botOff, botOff + needW);
                for (let r = 0; r < copyH; r++) {
                    const sOff = (copyY0 + r) * srcStride + copyX0;
                    const dOff = (r + 1) * slotStride;
                    dstU32[dOff] = 0;
                    dstU32.set(srcU32.subarray(sOff, sOff + copyW), dOff + 1);
                    dstU32[dOff + copyW + 1] = 0;
                }
            }
            else {
                for (let r = 0; r < copyH; r++) {
                    const sOff = (copyY0 + r) * srcStride + copyX0;
                    dstU32.set(srcU32.subarray(sOff, sOff + copyW), r * slotStride);
                }
            }
        }
        else {
            const dstData = slot.img.data;
            const rowBytes = copyW << 2;
            if (zeroBorder) {
                const borderBytes = needW << 2;
                dstData.fill(0, 0, borderBytes);
                const botBytes = ((copyH + 1) * slotStride) << 2;
                dstData.fill(0, botBytes, botBytes + borderBytes);
                for (let r = 0; r < copyH; r++) {
                    const sBytes = ((copyY0 + r) * srcStride + copyX0) << 2;
                    const dBytes = ((r + 1) * slotStride) << 2;
                    dstData.fill(0, dBytes, dBytes + 4);
                    dstData.set(srcData.subarray(sBytes, sBytes + rowBytes), dBytes + 4);
                    dstData.fill(0, dBytes + 4 + rowBytes, dBytes + 8 + rowBytes);
                }
            }
            else {
                for (let r = 0; r < copyH; r++) {
                    const sBytes = ((copyY0 + r) * srcStride + copyX0) << 2;
                    dstData.set(srcData.subarray(sBytes, sBytes + rowBytes), (r * slotStride) << 2);
                }
            }
        }
        slot.ctx.setTransform(1, 0, 0, 1, 0, 0);
        slot.ctx.putImageData(slot.img, 0, 0, 0, 0, needW, needH);
        if (!zeroBorder) {
            if (needW < slot.w)
                slot.ctx.clearRect(needW, 0, 1, Math.min(slot.h, needH + 1));
            if (needH < slot.h)
                slot.ctx.clearRect(0, needH, Math.min(slot.w, needW + 1), 1);
        }
        ctx.save();
        ctx.globalCompositeOperation = 'source-over';
        ctx.globalAlpha = 1;
        ctx.drawImage(slot.cv, 0, 0, needW, needH, dstX, dstY, dstW, dstH);
        ctx.restore();
    }
    /**
     * Incrementally re-rasterizes ONLY the mutated base-snow bbox `bdr` directly into `chunk.hfCache.H`
     * and updates `chunk.hfCache.finalH` via `_hfRestoreCleanFinalBox` (bit-exact with full-chunk bake),
     * returning exact changed 8x8 blocks (with `max(oldFinalMax, newFinalMax)` for SE shadow erasure).
     */
    _applyIncrementalSnowBasePatch(chunk, members, bdr, chunkKey = '') {
        const hc = chunk?.hfCache;
        const hasCarved = Boolean(hc?.carvedH && hc?.carveAcc && hc?.bermAcc && hc?.bakedCarveIds && !hc.carveDirty);
        if (!hc?.H || (!hc.finalH && !hasCarved))
            return null;
        const hfScale = 0.5;
        const invScale = 2;
        const cW = hc.w;
        const cH = hc.h;
        const mX0 = Math.max(0, Math.floor(bdr.x0 * hfScale) - hc.minGx - 1);
        const mY0 = Math.max(0, Math.floor(bdr.y0 * hfScale) - hc.minGy - 1);
        const mX1 = Math.min(cW - 1, Math.ceil(bdr.x1 * hfScale) - hc.minGx + 1);
        const mY1 = Math.min(cH - 1, Math.ceil(bdr.y1 * hfScale) - hc.minGy + 1);
        if (mX1 < mX0 || mY1 < mY0)
            return null;
        const patchW = mX1 - mX0 + 1;
        const patchH = mY1 - mY0 + 1;
        const pWorldX0 = (hc.minGx + mX0) * invScale;
        const pWorldY0 = (hc.minGy + mY0) * invScale;
        const pWorldX1 = pWorldX0 + patchW * invScale;
        const pWorldY1 = pWorldY0 + patchH * invScale;
        const byLv = [];
        let maxLv = 1;
        for (let i = 0; i < members.length; i++) {
            const st = members[i];
            if (!st || Number(st.m) !== 2 || this._isSnowCarveStain(st))
                continue;
            const lv = Math.max(1, Math.round(Number(st.lv) || 1));
            const clv = Math.min(7, lv);
            const halfR = (Number(st.s) || 80) * (clv >= 5 ? 0.68 : 0.64) + 6;
            if (st.x + halfR < pWorldX0 || st.x - halfR > pWorldX1 || st.y + halfR < pWorldY0 || st.y - halfR > pWorldY1)
                continue;
            if (st.c && st.c !== '#e8ecf2e0' && st.c !== '#dce8f6e0' && st.c !== '#c5d6eae0' && st.c !== '#ffffffe8' && st.c !== '#9aa4b4d0') {
                const col = parseColor(st.c);
                if (col && (Math.abs(col.r - col.b) > 22 || Math.abs(col.g - col.b) > 22 || col.r < 208)) {
                    if (hc.carvedH)
                        hc.carveDirty = true;
                    return null;
                }
            }
            if (clv > maxLv)
                maxLv = clv;
            let bucket = byLv[clv];
            if (!bucket) {
                bucket = [];
                byLv[clv] = bucket;
            }
            bucket.push(st);
        }
        // For carved chunks, collect only carves overlapping the extended patch window (±6 hf-texels = ±12 scene px)
        let hitCarves = null;
        if (hasCarved && chunkKey) {
            const cset = this._carveMembers.get(chunkKey);
            if (cset && cset.size > 0) {
                const cwX0 = pWorldX0 - 16, cwY0 = pWorldY0 - 16, cwX1 = pWorldX1 + 16, cwY1 = pWorldY1 + 16;
                for (const st of cset) {
                    const cr = (Number(st.s) || 80) * 0.72 + 12;
                    if (st.x + cr < cwX0 || st.x - cr > cwX1 || st.y + cr < cwY0 || st.y - cr > cwY1)
                        continue;
                    const col = parseColor(st.c);
                    if (_isTintedCarveColor(st.c, col)) {
                        hc.carveDirty = true;
                        return null;
                    }
                    if (!hitCarves)
                        hitCarves = [];
                    hitCarves.push(st);
                }
            }
        }
        const needCarveWin = Boolean(hasCarved && hitCarves && hitCarves.length > 0);
        const padHalo = needCarveWin ? 7 : 2;
        const winX0 = Math.max(0, mX0 - padHalo);
        const winY0 = Math.max(0, mY0 - padHalo);
        const winX1 = Math.min(cW - 1, mX1 + padHalo);
        const winY1 = Math.min(cH - 1, mY1 + padHalo);
        const winW = winX1 - winX0 + 1;
        const winH = winY1 - winY0 + 1;
        this._ensureHfBuffers(Math.max(patchW, winW), Math.max(patchH, winH), 4, 4, 0, 0, false, false, false, false, 0);
        const H = this._hfH;
        const H2 = this._hfH2;
        const tierAcc = this._hfTierAcc;
        const cSid = hc.snowId ?? null;
        const snowId = cSid ? this._hfSnowId : null;
        const tierId = cSid ? this._hfTierId : null;
        const maskBuf = this._hfMaskBuf;
        const patchTotal = patchW * patchH;
        H.fill(0, 0, patchTotal);
        if (snowId)
            snowId.fill(0, 0, patchTotal);
        const maps = BloodAtlas.snowSurfaceMaps();
        const { uPillow, uSastrugi, uVeil, uCrust, dHeight } = maps;
        const boxState = { snowBoxX0: patchW, snowBoxY0: patchH, snowBoxX1: -1, snowBoxY1: -1, maxPeakH: 0 };
        _hfRasterizeBaseTiers(byLv, maxLv, patchW, patchH, 0, 0, 0, pWorldX0, pWorldY0, hfScale, invScale, 0, false, false, false, this._fading, H, tierAcc, snowId, tierId, maskBuf, null, null, null, null, null, null, null, null, uPillow, uSastrugi, uVeil, boxState);
        const fPad = needCarveWin ? 3 : 1;
        const fX0 = Math.max(0, mX0 - fPad);
        const fY0 = Math.max(0, mY0 - fPad);
        const fX1 = Math.min(cW - 1, mX1 + fPad);
        const fY1 = Math.min(cH - 1, mY1 + fPad);
        const cBx0 = fX0 >> 3;
        const cBy0 = fY0 >> 3;
        const cBx1 = fX1 >> 3;
        const cBy1 = fY1 >> 3;
        const bSpanW = cBx1 - cBx0 + 1;
        const bSpanH = cBy1 - cBy0 + 1;
        const bSpanTotal = bSpanW * bSpanH;
        const oldBlkMax = new Float32Array(bSpanTotal);
        const blkDirty = new Uint8Array(bSpanTotal);
        const fH = hasCarved ? hc.carvedH : hc.finalH;
        const cHBuf = hc.H;
        let sidMutated = false;
        if (cSid && snowId && cSid instanceof Uint16Array) {
            let maxSid = 0;
            for (let i = 0; i < patchTotal; i++) {
                if (snowId[i] > maxSid)
                    maxSid = snowId[i];
            }
            if (maxSid > 65535) {
                const up = new Uint32Array(cSid.length);
                up.set(cSid);
                hc.snowId = up;
            }
        }
        const activeCSid = hc.snowId ?? null;
        for (let cby = cBy0; cby <= cBy1; cby++) {
            const y0 = Math.max(fY0, cby << 3);
            const y1 = Math.min(fY1, (cby << 3) + 7);
            const lbRow = (cby - cBy0) * bSpanW;
            for (let cbx = cBx0; cbx <= cBx1; cbx++) {
                const x0 = Math.max(fX0, cbx << 3);
                const x1 = Math.min(fX1, (cbx << 3) + 7);
                let mx = 0;
                for (let y = y0; y <= y1; y++) {
                    const rOff = y * cW;
                    for (let x = x0; x <= x1; x++) {
                        const v = fH[rOff + x];
                        if (v > mx)
                            mx = v;
                    }
                }
                oldBlkMax[lbRow + (cbx - cBx0)] = mx;
            }
        }
        let anyHChange = false;
        for (let py = 0; py < patchH; py++) {
            const cy = mY0 + py;
            const dstRow = cy * cW + mX0;
            const srcRow = py * patchW;
            const lbRow = ((cy >> 3) - cBy0) * bSpanW;
            for (let px = 0; px < patchW; px++) {
                const si = srcRow + px;
                const di = dstRow + px;
                const nh = H[si];
                const oh = cHBuf[di];
                if (Math.abs(nh - oh) > 1e-6) {
                    cHBuf[di] = nh;
                    anyHChange = true;
                    blkDirty[lbRow + (((mX0 + px) >> 3) - cBx0)] = 1;
                }
                if (activeCSid && snowId) {
                    const nid = snowId[si];
                    if (activeCSid[di] !== nid) {
                        activeCSid[di] = nid;
                        sidMutated = true;
                        blkDirty[lbRow + (((mX0 + px) >> 3) - cBx0)] = 1;
                    }
                }
            }
        }
        if (sidMutated)
            hc.blkMinSnowId = null;
        if (anyHChange) {
            if (boxState.snowBoxX1 >= boxState.snowBoxX0 && boxState.snowBoxY1 >= boxState.snowBoxY0) {
                const nsx0 = hc.minGx + mX0 + boxState.snowBoxX0;
                const nsy0 = hc.minGy + mY0 + boxState.snowBoxY0;
                const nsx1 = hc.minGx + mX0 + boxState.snowBoxX1;
                const nsy1 = hc.minGy + mY0 + boxState.snowBoxY1;
                if (nsx0 < hc.sBoxGx0)
                    hc.sBoxGx0 = nsx0;
                if (nsy0 < hc.sBoxGy0)
                    hc.sBoxGy0 = nsy0;
                if (nsx1 > hc.sBoxGx1)
                    hc.sBoxGx1 = nsx1;
                if (nsy1 > hc.sBoxGy1)
                    hc.sBoxGy1 = nsy1;
            }
            if (maxLv > hc.maxLv)
                hc.maxLv = maxLv;
            if (!needCarveWin) {
                const cleanPeak = _hfRestoreCleanFinalBox(cHBuf, cW, winX0, winY0, fH, cW, winX0, winY0, H2, winW, winH, mX0 - winX0, mY0 - winY0, mX1 - winX0, mY1 - winY0, 0, 0, winW - 1, winH - 1, (hc.minGx + winX0) * invScale, (hc.minGy + winY0) * invScale, invScale, uPillow, uSastrugi);
                if (cleanPeak > hc.maxPeakH)
                    hc.maxPeakH = cleanPeak;
            }
            else {
                // Local bit-exact carvedH update inside [mX0..mX1, mY0..mY1] ±3 texels:
                // re-rasterize ONLY `hitCarves` into `carveAcc`/`bermAcc` within [mX0..mX1, mY0..mY1],
                // smooth `carveAcc` over [winX0..winX1, winY0..winY1] (±6 halo), apply carve+berm, blur + sastrugi!
                const carveAcc = hc.carveAcc;
                const bermAcc = hc.bermAcc;
                _sfgClearRect(carveAcc, mX0, mY0, mX1, mY1);
                _sfgClearRect(bermAcc, mX0, mY0, mX1, mY1);
                const cWorldX0 = hc.minGx * invScale;
                const cWorldY0 = hc.minGy * invScale;
                const cAccTiles = carveAcc.tiles;
                const cAccTileW = carveAcc.tileW;
                const bAccTiles = bermAcc.tiles;
                const bAccTileW = bermAcc.tileW;
                for (let i = 0; i < hitCarves.length; i++) {
                    const st = hitCarves[i];
                    const rng = _scratchRng.reset(st.seed);
                    const kind = st.t === STAIN.FOOTPRINT
                        ? (FP_KIND_BY_SUBTYPE[st.fp] ?? 'footprint')
                        : (KIND_BY_TYPE[st.t] ?? 'splat');
                    const kindN = Math.max(1, BloodAtlas.kindCount(kind));
                    const variant = rng.int(kindN);
                    const size = st.s * rng.range(0.94, 1.06);
                    rng.range(0.92, 1);
                    const rot = st.r + rng.range(-0.05, 0.05);
                    const isTrench = st.t === STAIN.SMEAR;
                    const flipX = (isTrench && (st.seed & 2)) ? -1 : 1;
                    const flipY = (isTrench && (st.seed & 4)) ? -1 : 1;
                    if (!(size > 4))
                        continue;
                    const carveAlpha = Math.min(1, (Number(st.a) || 0.75) / 0.72);
                    const sil = BloodAtlas.snowSilhouetteData(kind, variant);
                    const silData = sil.data;
                    const silS = sil.size;
                    const halfSil = silS * 0.5;
                    const cosR = Math.cos(-rot);
                    const sinR = Math.sin(-rot);
                    const invXCenter = (silS / (size * (isTrench ? 1.04 : 0.96))) * flipX;
                    const invYCenter = (silS / (size * (isTrench ? 1.24 : 0.96))) * flipY;
                    const invXBerm = (silS / (size * (isTrench ? 1.24 : 1.18))) * flipX;
                    const invYBerm = (silS / (size * (isTrench ? 1.32 : 1.18))) * flipY;
                    const halfExtent = size * 0.68;
                    const px0 = Math.max(mX0, Math.floor((st.x - halfExtent - cWorldX0) * hfScale));
                    const py0 = Math.max(mY0, Math.floor((st.y - halfExtent - cWorldY0) * hfScale));
                    const px1 = Math.min(mX1, Math.ceil((st.x + halfExtent - cWorldX0) * hfScale));
                    const py1 = Math.min(mY1, Math.ceil((st.y + halfExtent - cWorldY0) * hfScale));
                    if (px1 < px0 || py1 < py0)
                        continue;
                    const inv255 = carveAlpha / 255;
                    const duxC = invScale * cosR * invXCenter;
                    const dvxC = invScale * sinR * invYCenter;
                    const duxB = invScale * cosR * invXBerm;
                    const dvxB = invScale * sinR * invYBerm;
                    const xStartW = cWorldX0 + (px0 + 0.5) * invScale - st.x;
                    const silMax = silS - 1;
                    for (let y = py0; y <= py1; y++) {
                        const dy = (cWorldY0 + (y + 0.5) * invScale) - st.y;
                        const rowOff = y * cW;
                        const rx0 = xStartW * cosR - dy * sinR;
                        const ry0 = xStartW * sinR + dy * cosR;
                        let uc = rx0 * invXCenter + halfSil;
                        let vc = ry0 * invYCenter + halfSil;
                        let ub = rx0 * invXBerm + halfSil;
                        let vb = ry0 * invYBerm + halfSil;
                        const cTileRow = (y >> 5) * cAccTileW;
                        const bTileRow = (y >> 5) * bAccTileW;
                        const yInTileOff = (y & 31) << 5;
                        let prevTx = -1;
                        let curCTile = null;
                        let curBTile = null;
                        for (let x = px0; x <= px1; x++, uc += duxC, vc += dvxC, ub += duxB, vb += dvxB) {
                            if (cHBuf[rowOff + x] <= 0.04)
                                continue;
                            const tx = x >> 5;
                            if (tx !== prevTx) {
                                prevTx = tx;
                                curCTile = cAccTiles[cTileRow + tx];
                                curBTile = bAccTiles[bTileRow + tx];
                            }
                            const tLocal = yInTileOff | (x & 31);
                            const prevV = curCTile ? curCTile[tLocal] : 0;
                            const absPrev = prevV < 0 ? -prevV : prevV;
                            if (absPrev < 1 && uc >= 0 && uc < silMax && vc >= 0 && vc < silMax) {
                                const uci = uc | 0, vci = vc | 0;
                                const sRc = vci * silS + uci;
                                const c00 = silData[sRc], c10 = silData[sRc + 1], c01 = silData[sRc + silS], c11 = silData[sRc + silS + 1];
                                if ((c00 | c10 | c01 | c11) >= 6) {
                                    const fuc = uc - uci, fvc = vc - vci;
                                    const b = (c00 + (c10 - c00) * fuc) * (1 - fvc) + (c01 + (c11 - c01) * fuc) * fvc;
                                    if (b >= 5.5) {
                                        const aC = Math.min(1, b * inv255 * (isTrench ? 1.32 : 1.18));
                                        if (aC > absPrev) {
                                            if (!curCTile) {
                                                curCTile = new Float32Array(_SFG_TILE_FLOATS);
                                                cAccTiles[cTileRow + tx] = curCTile;
                                                carveAcc.bytes += _SFG_TILE_BYTES;
                                            }
                                            curCTile[tLocal] = isTrench ? aC : -aC;
                                        }
                                    }
                                }
                            }
                            const prevB = curBTile ? curBTile[tLocal] : 0;
                            if (prevB < 1 && ub >= 0 && ub < silMax && vb >= 0 && vb < silMax) {
                                const ubi = ub | 0, vbi = vb | 0;
                                const sRb = vbi * silS + ubi;
                                const b00 = silData[sRb], b10 = silData[sRb + 1], b01 = silData[sRb + silS], b11 = silData[sRb + silS + 1];
                                if ((b00 | b10 | b01 | b11) >= 12) {
                                    const fub = ub - ubi, fvb = vb - vbi;
                                    const bb = (b00 + (b10 - b00) * fub) * (1 - fvb) + (b01 + (b11 - b01) * fub) * fvb;
                                    if (bb >= 11) {
                                        const aB = bb * inv255;
                                        if (aB > prevB) {
                                            if (!curBTile) {
                                                curBTile = new Float32Array(_SFG_TILE_FLOATS);
                                                bAccTiles[bTileRow + tx] = curBTile;
                                                bermAcc.bytes += _SFG_TILE_BYTES;
                                            }
                                            curBTile[tLocal] = aB;
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                const hasPosCarve = _sfgCopyToDense(carveAcc, tierAcc, winW, winX0, winY0, winW, winH);
                const smLx0 = 1, smLx1 = winW - 2;
                const smLy0 = 1, smLy1 = winH - 2;
                if (hasPosCarve && smLx1 >= smLx0 && smLy1 >= smLy0) {
                    for (let pass = 0; pass < 2; pass++) {
                        for (let ly = 0; ly < winH; ly++) {
                            const row = ly * winW;
                            let prev = tierAcc[row + smLx0 - 1];
                            if (prev < 0)
                                prev = 0;
                            for (let lx = smLx0; lx <= smLx1; lx++) {
                                const idx = row + lx;
                                const cur = tierAcc[idx];
                                if (cur < 0) {
                                    prev = 0;
                                    continue;
                                }
                                let nxt = tierAcc[idx + 1];
                                if (nxt < 0)
                                    nxt = 0;
                                tierAcc[idx] = prev * 0.25 + cur * 0.50 + nxt * 0.25;
                                prev = cur;
                            }
                        }
                        for (let lx = 0; lx < winW; lx++) {
                            let prev = tierAcc[(smLy0 - 1) * winW + lx];
                            if (prev < 0)
                                prev = 0;
                            for (let ly = smLy0; ly <= smLy1; ly++) {
                                const idx = ly * winW + lx;
                                const cur = tierAcc[idx];
                                if (cur < 0) {
                                    prev = 0;
                                    continue;
                                }
                                let nxt = tierAcc[idx + winW];
                                if (nxt < 0)
                                    nxt = 0;
                                tierAcc[idx] = prev * 0.25 + cur * 0.50 + nxt * 0.25;
                                prev = cur;
                            }
                        }
                    }
                }
                const hLx0 = Math.max(0, fX0 - 1 - winX0);
                const hLy0 = Math.max(0, fY0 - 1 - winY0);
                const hLx1 = Math.min(winW - 1, fX1 + 1 - winX0);
                const hLy1 = Math.min(winH - 1, fY1 + 1 - winY0);
                const wxAp0 = (hc.minGx + winX0 + hLx0 + 0.5) * invScale;
                const stepCarveWob = invScale * 0.85;
                for (let ly = hLy0; ly <= hLy1; ly++) {
                    const cy = winY0 + ly;
                    const cRow = cy * cW;
                    const wRow = ly * winW;
                    const bTileRow = (cy >> 5) * bAccTileW;
                    const bYInTile = (cy & 31) << 5;
                    let prevBTx = -1;
                    let curBTile = null;
                    const wy = cWorldY0 + (cy + 0.5) * invScale;
                    const vyWob = (Math.floor(wy * 0.85 + 1e-4) & 511) << 9;
                    let fxWob = _hfPhase512(wxAp0 * 0.85);
                    for (let lx = hLx0; lx <= hLx1; lx++, fxWob += stepCarveWob) {
                        const cx = winX0 + lx;
                        const hOld = cHBuf[cRow + cx];
                        const wi = wRow + lx;
                        if (hOld <= 0.04) {
                            H2[wi] = hOld;
                            continue;
                        }
                        const cRaw = tierAcc[wi];
                        let aC = Math.abs(cRaw);
                        const bTx = cx >> 5;
                        if (bTx !== prevBTx) {
                            prevBTx = bTx;
                            curBTile = bAccTiles[bTileRow + bTx];
                        }
                        const aB = curBTile ? curBTile[bYInTile | (cx & 31)] : 0;
                        if (aC <= 0.002 && aB <= 0.02) {
                            H2[wi] = hOld;
                            continue;
                        }
                        const kWob = vyWob | ((fxWob | 0) & 511);
                        if (cRaw > 0.02 && aC < 0.96) {
                            const wob = (uPillow[kWob] * 0.22 + uCrust[kWob] * 0.12);
                            aC = aC + wob * (1 - Math.abs(aC * 2 - 1));
                            if (aC < 0)
                                aC = 0;
                            else if (aC > 1)
                                aC = 1;
                        }
                        const isTrench = cRaw > 0;
                        const isShallowCover = hOld <= 0.72;
                        const tEff = (isTrench && isShallowCover) ? Math.min(1, aC * 1.35) : aC;
                        const tC = tEff >= 1 ? 1 : tEff * tEff * (3 - 2 * tEff);
                        let hNext = hOld;
                        if (tC > 0) {
                            const deepK = hOld <= 0.68 ? 0 : hOld >= 1.45 ? 1 : (hOld - 0.68) * (1 / 0.77);
                            const deepS = deepK * deepK * (3 - 2 * deepK);
                            const shallowFloor = isTrench ? 0 : Math.max(0.01, hOld * 0.14);
                            const deepFloor = Math.max(0.20, hOld * (isTrench ? 0.10 : 0.56));
                            const floorH = shallowFloor + (deepFloor - shallowFloor) * deepS;
                            hNext = hOld - (hOld - floorH) * tC;
                            if (isTrench && hNext > 0.18)
                                hNext += dHeight[kWob] * 0.16 * tC;
                        }
                        if (aB > 0.02 && hOld > 0.30) {
                            const invC = 1 - tC;
                            const bermEnv = invC * invC * invC;
                            if (bermEnv > 0.002)
                                hNext += Math.min(1.65, (0.24 + hOld * 0.085) * aB * bermEnv);
                        }
                        H2[wi] = hNext > 0.005 ? hNext : 0;
                    }
                }
                const bx0 = fX0 - winX0, bx1 = fX1 - winX0;
                const byTop = Math.max(hLy0, fY0 - 1 - winY0);
                const byBot = Math.min(hLy1, fY1 + 1 - winY0);
                for (let ly = byTop; ly <= byBot; ly++) {
                    const wRow = ly * winW;
                    for (let lx = bx0; lx <= bx1; lx++) {
                        const cx = winX0 + lx;
                        const wi = wRow + lx;
                        if (cx === 0 || cx === cW - 1)
                            tierAcc[wi] = H2[wi];
                        else
                            tierAcc[wi] = H2[wi - 1] * 0.20 + H2[wi] * 0.60 + H2[wi + 1] * 0.20;
                    }
                }
                let maxCarvedH = hc.maxPeakH || 0;
                const wxBl0 = (hc.minGx + fX0 + 0.5) * invScale;
                const step062 = invScale * 0.62;
                for (let cy = fY0; cy <= fY1; cy++) {
                    const ly = cy - winY0;
                    const wRow = ly * winW;
                    const cRow = cy * cW;
                    const lbRow = ((cy >> 3) - cBy0) * bSpanW;
                    const wy = cWorldY0 + (cy + 0.5) * invScale;
                    const vy = (Math.floor(wy * 0.62 + 1e-4) & 511) << 9;
                    let fx062 = _hfPhase512(wxBl0 * 0.62);
                    for (let cx = fX0; cx <= fX1; cx++, fx062 += step062) {
                        const wi = wRow + (cx - winX0);
                        let h;
                        if (cy === 0 || cy === cH - 1 || cx === 0 || cx === cW - 1) {
                            h = tierAcc[wi];
                        }
                        else {
                            h = Math.fround(tierAcc[wi - winW] * 0.20 + tierAcc[wi] * 0.60 + tierAcc[wi + winW] * 0.20);
                            if (h <= 0.02) {
                                h = 0;
                            }
                            else if (h > 0.14) {
                                const kMap = vy | ((fx062 | 0) & 511);
                                const amp = Math.min(1, (h - 0.14) * 0.55) * (0.10 + Math.min(0.42, h * 0.024));
                                const nextH = h + (uPillow[kMap] * 0.44 + uSastrugi[kMap] * 0.44) * amp;
                                h = nextH > 0.02 ? nextH : 0.02;
                            }
                        }
                        const ci = cRow + cx;
                        if (Math.abs(fH[ci] - h) > 1e-6) {
                            fH[ci] = h;
                            blkDirty[lbRow + ((cx >> 3) - cBx0)] = 1;
                        }
                        if (h > maxCarvedH)
                            maxCarvedH = h;
                    }
                }
                hc.maxPeakH = maxCarvedH;
            }
            if (!needCarveWin && (fX0 < mX0 || fX1 > mX1 || fY0 < mY0 || fY1 > mY1)) {
                for (let cby = cBy0; cby <= cBy1; cby++) {
                    const lbRow = (cby - cBy0) * bSpanW;
                    for (let cbx = cBx0; cbx <= cBx1; cbx++) {
                        const x0 = Math.max(fX0, cbx << 3), x1 = Math.min(fX1, (cbx << 3) + 7);
                        const y0 = Math.max(fY0, cby << 3), y1 = Math.min(fY1, (cby << 3) + 7);
                        if (x0 < mX0 || x1 > mX1 || y0 < mY0 || y1 > mY1)
                            blkDirty[lbRow + (cbx - cBx0)] = 1;
                    }
                }
            }
        }
        const blocks = [];
        for (let cby = cBy0; cby <= cBy1; cby++) {
            const y0 = Math.max(fY0, cby << 3);
            const y1 = Math.min(fY1, (cby << 3) + 7);
            const lbRow = (cby - cBy0) * bSpanW;
            for (let cbx = cBx0; cbx <= cBx1; cbx++) {
                const bi = lbRow + (cbx - cBx0);
                if (blkDirty[bi] === 0)
                    continue;
                const x0 = Math.max(fX0, cbx << 3);
                const x1 = Math.min(fX1, (cbx << 3) + 7);
                let peak = oldBlkMax[bi];
                for (let y = y0; y <= y1; y++) {
                    const rOff = y * cW;
                    for (let x = x0; x <= x1; x++) {
                        const v = fH[rOff + x];
                        if (v > peak)
                            peak = v;
                    }
                }
                blocks.push(hc.minGx + (cbx << 3), hc.minGy + (cby << 3), peak);
            }
        }
        const extraRect = chunk.hfExtraDirtyRect ?? null;
        chunk.hfBaseDirtyRect = null;
        chunk.hfCacheDirtyRect = null;
        chunk.hfExtraDirtyRect = null;
        chunk.snowBaseDirty = false;
        chunk.snowBaseDirtyRect = null;
        this._touchHfUse(chunk);
        return { blocks, extraRect };
    }
    /**
     * Zero-readback 100% CPU 3D Heightfield renderer for snow layers `lv = 2..7` (0.5 ft up to 5.0 ft):
     *  - Eliminates ALL Canvas2D `getImageData` GPU→CPU readback stalls (10–20× faster during brush painting & token walks!).
     *  - Renders a 1-texel world-space bleed border (`outW = innerW + 2`) and blits from `(1, 1)` so Canvas2D bilinear
     *    upscaling samples true neighboring world texels — guaranteeing 0 px seam across chunk boundaries & dirtyRects!
     *  - Restricts Gaussian blur, wind dunes, shading and 12-step raymarching strictly to the active snow+shadow bbox
     *    so empty chunk regions cost 0 ms.
     *  - Clean Forgotten Adventures winter snow palette (crisp luminous snow whites, airy sky-blue shadows, wind sastrugi,
     *    diamond crystal sparkles, powdery drifted edges) + physically absorbed capillary 3D blood-on-snow shading!
     */
    _renderSnowHeightfield(ctx, deepSnowList, mctx, bounds, carveList = null, chunk = null, chunkOx = 0, chunkOy = 0, bloodList = null, chunkKey = '', deferClear = false, afterDrawInClip = null, drawUnderlayInClip = null, extraDirtyStains = null, rotClip = null, dirtyBasePatch = null) {
        if (!bounds || !(bounds.x1 > bounds.x0) || !(bounds.y1 > bounds.y0))
            return false;
        if (!deepSnowList.length && !(deferClear && chunk?.hfCache?.H))
            return false;
        // Group stamps by discrete depth tier (lv = 1..7) and determine tightest required shadow margin
        const byLv = [];
        let maxLv = 1;
        let hasBaseTinted = false;
        let snowFading = false;
        const hasAnyFade = this._fading.size > 0;
        if (deepSnowList.length) {
            for (let i = 0; i < deepSnowList.length; i++) {
                const st = deepSnowList[i];
                if (hasAnyFade && !snowFading && this._fading.has(st.i))
                    snowFading = true;
                const lv = Math.max(1, Math.min(7, Math.round(Number(st.lv) || 1)));
                if (lv > maxLv)
                    maxLv = lv;
                let bucket = byLv[lv];
                if (!bucket) {
                    bucket = [];
                    byLv[lv] = bucket;
                }
                bucket.push(st);
                if (!hasBaseTinted) {
                    const col = parseColor(st.c);
                    if (col && (Math.abs(col.r - col.b) > 22 || Math.abs(col.g - col.b) > 22 || col.r < 208)) {
                        if (st.c !== '#e8ecf2e0' && st.c !== '#dce8f6e0' && st.c !== '#c5d6eae0' && st.c !== '#ffffffe8' && st.c !== '#9aa4b4d0') {
                            hasBaseTinted = true;
                        }
                    }
                }
            }
            if (chunk?.hfCache && !chunk.hfCacheDirtyRect) {
                const cLv = Math.max(1, Math.min(7, Math.round(Number(chunk.hfCache.maxLv) || 1)));
                if (cLv > maxLv)
                    maxLv = cLv;
            }
        }
        else if (chunk?.hfCache) {
            maxLv = Math.max(1, Math.min(7, Math.round(Number(chunk.hfCache.maxLv) || 1)));
            hasBaseTinted = Boolean(chunk.hfCache.baseTint);
        }
        let hasCarveTinted = false;
        let carveFading = false;
        if (carveList?.length) {
            for (let i = 0; i < carveList.length; i++) {
                const stc = carveList[i];
                if (hasAnyFade && !carveFading && this._fading.has(stc.i))
                    carveFading = true;
                if (!hasCarveTinted) {
                    const col = parseColor(stc?.c);
                    if (_isTintedCarveColor(stc?.c, col))
                        hasCarveTinted = true;
                }
            }
        }
        const hasTinted = hasBaseTinted || hasCarveTinted;
        // `hfScale = 0.5` (1 heightfield texel = 2 scene px): 4× sharper edges, normals, tier shelves & shadows!
        const hfScale = 0.5;
        const invScale = 2;
        const padScene = maxLv <= 2 ? 24 : maxLv === 3 ? 44 : maxLv === 4 ? 72 : maxLv === 5 ? 104 : HF_PAD_SCENE;
        const useAlbedo = BloodAtlas.hasSnowAlbedo();
        const albData = useAlbedo ? BloodAtlas.snowAlbedoData() : null;
        const albRgb = albData?.data ?? null;
        const albSize = albData?.size ?? 0;
        const albMask = albSize > 0 ? albSize - 1 : 0;
        const albShift = albSize === 1024 ? 10 : 9;
        const invAlbPeriod = albSize > 0 ? albSize / 634.88 : 0; // matches snowAlbedoPattern scale(0.62, 0.62) on 1024x1024 WebP
        const hiRes = this.scale >= 0.75;
        const hiResComposer = Boolean(hiRes && albRgb);
        const needBody = hiRes || !albRgb;
        const bodyScale = needBody ? (hiRes ? this.scale : Math.max(0.5, this.scale)) : 0;
        const isWorldChunk = Boolean(chunk && chunk.tid === undefined);
        // Snap region to global world-space heightfield grid for 0px chunk & dirtyRect seams.
        // For fractional `bodyScale` (e.g. `0.75`), align to even 0.5x texels (4 scene px) so
        // `drawX * bodyScale` and `drawW * bodyScale` hit exact integers (no 0.5px dirtyRect shift!).
        let gx0 = Math.floor(bounds.x0 * hfScale);
        let gy0 = Math.floor(bounds.y0 * hfScale);
        let gx1 = Math.ceil(bounds.x1 * hfScale);
        let gy1 = Math.ceil(bounds.y1 * hfScale);
        let hasCustomBodyRect = false;
        let bodyDrawX = 0, bodyDrawY = 0, bodyDrawW = 0, bodyDrawH = 0, bodyW = 0, bodyH = 0;
        if (needBody && Math.abs(bodyScale - Math.round(bodyScale)) > 1e-4) {
            if (Math.abs(bodyScale * 4 - Math.round(bodyScale * 4)) <= 1e-4) {
                gx0 = Math.floor(gx0 / 2) * 2;
                gy0 = Math.floor(gy0 / 2) * 2;
                gx1 = Math.ceil(gx1 / 2) * 2;
                gy1 = Math.ceil(gy1 / 2) * 2;
                if (isWorldChunk) {
                    const chunkGx0 = Math.round(chunkOx * hfScale);
                    const chunkGy0 = Math.round(chunkOy * hfScale);
                    const chunkGx1 = Math.round((chunkOx + CHUNK) * hfScale);
                    const chunkGy1 = Math.round((chunkOy + CHUNK) * hfScale);
                    if (bounds.x0 >= chunkOx - 1e-4 && bounds.x1 <= chunkOx + CHUNK + 1e-4) {
                        if (gx0 < chunkGx0)
                            gx0 = chunkGx0;
                        if (gx1 > chunkGx1)
                            gx1 = chunkGx1;
                    }
                    if (bounds.y0 >= chunkOy - 1e-4 && bounds.y1 <= chunkOy + CHUNK + 1e-4) {
                        if (gy0 < chunkGy0)
                            gy0 = chunkGy0;
                        if (gy1 > chunkGy1)
                            gy1 = chunkGy1;
                    }
                }
            }
            else {
                const originX = isWorldChunk ? chunkOx : 0;
                const originY = isWorldChunk ? chunkOy : 0;
                let cx0 = Math.floor((bounds.x0 - originX) * bodyScale);
                let cy0 = Math.floor((bounds.y0 - originY) * bodyScale);
                let cx1 = Math.ceil((bounds.x1 - originX) * bodyScale);
                let cy1 = Math.ceil((bounds.y1 - originY) * bodyScale);
                if (isWorldChunk) {
                    const maxPx = Math.round(CHUNK * bodyScale);
                    if (bounds.x0 >= chunkOx - 1e-4 && bounds.x1 <= chunkOx + CHUNK + 1e-4) {
                        if (cx0 < 0)
                            cx0 = 0;
                        if (cx1 > maxPx)
                            cx1 = maxPx;
                    }
                    if (bounds.y0 >= chunkOy - 1e-4 && bounds.y1 <= chunkOy + CHUNK + 1e-4) {
                        if (cy0 < 0)
                            cy0 = 0;
                        if (cy1 > maxPx)
                            cy1 = maxPx;
                    }
                }
                hasCustomBodyRect = true;
                bodyDrawX = originX + cx0 / bodyScale;
                bodyDrawY = originY + cy0 / bodyScale;
                bodyW = Math.max(1, cx1 - cx0);
                bodyH = Math.max(1, cy1 - cy0);
                bodyDrawW = bodyW / bodyScale;
                bodyDrawH = bodyH / bodyScale;
                gx0 = Math.min(gx0, Math.floor(bodyDrawX * hfScale));
                gy0 = Math.min(gy0, Math.floor(bodyDrawY * hfScale));
                gx1 = Math.max(gx1, Math.ceil((bodyDrawX + bodyDrawW) * hfScale));
                gy1 = Math.max(gy1, Math.ceil((bodyDrawY + bodyDrawH) * hfScale));
            }
        }
        const innerW = Math.max(1, gx1 - gx0);
        const innerH = Math.max(1, gy1 - gy0);
        // Large tile overlays (> 2560 scene px across) subdivide cleanly instead of silently dropping
        // all snow or allocating huge scratch buffers! Non-square rotated tiles (e.g. 2400×800 @ -67°)
        // whose area fits within 1280×1280 keep a single pass + `hfCache`; truly huge tiles subdivide.
        // Never pass `chunk` into subdivided tiles (otherwise each sub-tile overwrites `chunk.hfCache`
        // with a partial region, corrupting subsequent dirty-rect bakes).
        if (innerW > 1536 || innerH > 1536 || innerW * innerH > 1280 * 1280) {
            if (chunk) {
                chunk.hfCache = null;
                chunk.hfCacheDirtyRect = null;
                chunk.hfBaseDirtyRect = null;
                chunk.hfExtraDirtyRect = null;
            }
            const tr = typeof ctx?.getTransform === 'function' ? ctx.getTransform() : null;
            const isRotMat = Boolean(tr && (Math.abs(tr.b) > 1e-4 || Math.abs(tr.c) > 1e-4));
            const cvW = ctx?.canvas?.width || 0;
            const cvH = ctx?.canvas?.height || 0;
            if (isRotMat && !mctx && cvW > 0 && cvH > 0) {
                // On rotated tile overlays, world-space subdivision edges run diagonally across the canvas
                // and produce Skia AA seams (alpha = 191/255). Subdivide strictly in integer canvas-space
                // with identity `ctx.clip()` so adjacent sub-tiles abut pixel-exact with ZERO seams!
                const det = tr.a * tr.d - tr.b * tr.c;
                if (Math.abs(det) > 1e-8) {
                    const invDet = 1 / det;
                    const ia = tr.d * invDet, ib = -tr.b * invDet, ic = -tr.c * invDet, id = tr.a * invDet;
                    const ie = (tr.c * tr.f - tr.d * tr.e) * invDet;
                    const if_ = (tr.b * tr.e - tr.a * tr.f) * invDet;
                    const c00x = tr.a * bounds.x0 + tr.c * bounds.y0 + tr.e, c00y = tr.b * bounds.x0 + tr.d * bounds.y0 + tr.f;
                    const c10x = tr.a * bounds.x1 + tr.c * bounds.y0 + tr.e, c10y = tr.b * bounds.x1 + tr.d * bounds.y0 + tr.f;
                    const c01x = tr.a * bounds.x0 + tr.c * bounds.y1 + tr.e, c01y = tr.b * bounds.x0 + tr.d * bounds.y1 + tr.f;
                    const c11x = tr.a * bounds.x1 + tr.c * bounds.y1 + tr.e, c11y = tr.b * bounds.x1 + tr.d * bounds.y1 + tr.f;
                    const cMinX = Math.max(0, Math.floor(Math.min(c00x, c10x, c01x, c11x)));
                    const cMinY = Math.max(0, Math.floor(Math.min(c00y, c10y, c01y, c11y)));
                    const cMaxX = Math.min(cvW, Math.ceil(Math.max(c00x, c10x, c01x, c11x)));
                    const cMaxY = Math.min(cvH, Math.ceil(Math.max(c00y, c10y, c01y, c11y)));
                    const pxScale = Math.hypot(tr.a, tr.b) || 1;
                    const rotExpand = (Math.abs(tr.a) + Math.abs(tr.b)) / pxScale;
                    const tileC = Math.max(256, Math.min(1024, Math.floor((2048 * pxScale) / Math.max(1, rotExpand))));
                    for (let cy0 = cMinY; cy0 < cMaxY; cy0 += tileC) {
                        const cy1 = Math.min(cMaxY, cy0 + tileC);
                        for (let cx0 = cMinX; cx0 < cMaxX; cx0 += tileC) {
                            const cx1 = Math.min(cMaxX, cx0 + tileC);
                            const ex0 = cx0 - 2, ey0 = cy0 - 2, ex1 = cx1 + 2, ey1 = cy1 + 2;
                            const w00x = ia * ex0 + ic * ey0 + ie, w00y = ib * ex0 + id * ey0 + if_;
                            const w10x = ia * ex1 + ic * ey0 + ie, w10y = ib * ex1 + id * ey0 + if_;
                            const w01x = ia * ex0 + ic * ey1 + ie, w01y = ib * ex0 + id * ey1 + if_;
                            const w11x = ia * ex1 + ic * ey1 + ie, w11y = ib * ex1 + id * ey1 + if_;
                            const subX0 = Math.min(w00x, w10x, w01x, w11x);
                            const subY0 = Math.min(w00y, w10y, w01y, w11y);
                            const subX1 = Math.max(w00x, w10x, w01x, w11x);
                            const subY1 = Math.max(w00y, w10y, w01y, w11y);
                            const qx0 = subX0 - HF_PAD_SCENE, qy0 = subY0 - HF_PAD_SCENE;
                            const qx1 = subX1 + HF_PAD_SE_SCENE, qy1 = subY1 + HF_PAD_SE_SCENE;
                            const subSnow = [];
                            for (let i = 0; i < deepSnowList.length; i++) {
                                const st = deepSnowList[i];
                                const sr = this._stainSpanRadius(st);
                                if (st.x + sr >= qx0 && st.x - sr <= qx1 && st.y + sr >= qy0 && st.y - sr <= qy1)
                                    subSnow.push(st);
                            }
                            if (!subSnow.length)
                                continue;
                            let subCarve = null;
                            if (carveList?.length) {
                                subCarve = [];
                                for (let i = 0; i < carveList.length; i++) {
                                    const st = carveList[i];
                                    const sr = this._stainSpanRadius(st);
                                    if (st.x + sr >= qx0 && st.x - sr <= qx1 && st.y + sr >= qy0 && st.y - sr <= qy1)
                                        subCarve.push(st);
                                }
                            }
                            let subBlood = null;
                            if (bloodList?.length) {
                                subBlood = [];
                                for (let i = 0; i < bloodList.length; i++) {
                                    const st = bloodList[i];
                                    const sr = this._stainSpanRadius(st);
                                    if (st.x + sr >= qx0 && st.x - sr <= qx1 && st.y + sr >= qy0 && st.y - sr <= qy1)
                                        subBlood.push(st);
                                }
                            }
                            ctx.save();
                            ctx.setTransform(1, 0, 0, 1, 0, 0);
                            ctx.beginPath();
                            ctx.rect(cx0, cy0, cx1 - cx0, cy1 - cy0);
                            ctx.clip();
                            ctx.setTransform(tr.a, tr.b, tr.c, tr.d, tr.e, tr.f);
                            try {
                                this._renderSnowHeightfield(ctx, subSnow, null, { x0: subX0, y0: subY0, x1: subX1, y1: subY1 }, subCarve, null, chunkOx, chunkOy, subBlood, chunkKey, false);
                            }
                            finally {
                                ctx.restore();
                            }
                        }
                    }
                    return true;
                }
            }
            const tileScene = CHUNK;
            const tx0 = Math.floor(bounds.x0 / tileScene) * tileScene;
            const ty0 = Math.floor(bounds.y0 / tileScene) * tileScene;
            for (let ty = ty0; ty < bounds.y1; ty += tileScene) {
                const subY0 = Math.max(bounds.y0, ty);
                const subY1 = Math.min(bounds.y1, ty + tileScene);
                if (!(subY1 > subY0))
                    continue;
                for (let tx = tx0; tx < bounds.x1; tx += tileScene) {
                    const subX0 = Math.max(bounds.x0, tx);
                    const subX1 = Math.min(bounds.x1, tx + tileScene);
                    if (!(subX1 > subX0))
                        continue;
                    const qx0 = subX0 - HF_PAD_SCENE, qy0 = subY0 - HF_PAD_SCENE;
                    const qx1 = subX1 + HF_PAD_SE_SCENE, qy1 = subY1 + HF_PAD_SE_SCENE;
                    const subSnow = [];
                    for (let i = 0; i < deepSnowList.length; i++) {
                        const st = deepSnowList[i];
                        const sr = this._stainSpanRadius(st);
                        if (st.x + sr >= qx0 && st.x - sr <= qx1 && st.y + sr >= qy0 && st.y - sr <= qy1)
                            subSnow.push(st);
                    }
                    if (!subSnow.length)
                        continue;
                    let subCarve = null;
                    if (carveList?.length) {
                        subCarve = [];
                        for (let i = 0; i < carveList.length; i++) {
                            const st = carveList[i];
                            const sr = this._stainSpanRadius(st);
                            if (st.x + sr >= qx0 && st.x - sr <= qx1 && st.y + sr >= qy0 && st.y - sr <= qy1)
                                subCarve.push(st);
                        }
                    }
                    let subBlood = null;
                    if (bloodList?.length) {
                        subBlood = [];
                        for (let i = 0; i < bloodList.length; i++) {
                            const st = bloodList[i];
                            const sr = this._stainSpanRadius(st);
                            if (st.x + sr >= qx0 && st.x - sr <= qx1 && st.y + sr >= qy0 && st.y - sr <= qy1)
                                subBlood.push(st);
                        }
                    }
                    this._renderSnowHeightfield(ctx, subSnow, mctx, { x0: subX0, y0: subY0, x1: subX1, y1: subY1 }, subCarve, null, chunkOx, chunkOy, subBlood, chunkKey, false);
                }
            }
            return true;
        }
        const drawX = gx0 * invScale;
        const drawY = gy0 * invScale;
        const drawW = innerW * invScale;
        const drawH = innerH * invScale;
        const isOverlayBake = Boolean(chunk && chunk.tid !== undefined);
        const isFullChunkBake = Boolean(chunk && ((isOverlayBake && !chunk._inDirtyRect) || (!isOverlayBake && drawX === chunkOx && drawY === chunkOy && drawW === CHUNK && drawH === CHUNK)));
        // Shadows cast strictly NW -> SE (+X, +Y), while 2.5D cliff extrusion (-Y/-X) + rWide AO (10 texels) + blur
        // require SE padding >= maxExtrudeY + rWide + 6 so adjacent 1024px chunks compute bit-identical heights & normals!
        // Full world-chunk bakes always allocate max-depth padding (HF_CACHE_PAD_NW/SE) so brushing L3..L7 drifts on top
        // of an L2 chunk never shrinks or invalidates `hfCache` bounds!
        let padNW = Math.max(14, Math.ceil(padScene * hfScale) + 2);
        let padSE = 22;
        if ((isWorldChunk && isFullChunkBake) || (isOverlayBake && isFullChunkBake)) {
            padNW = HF_CACHE_PAD_NW;
            padSE = HF_CACHE_PAD_SE;
        }
        // 1-texel world bleed on every side eliminates bilinear dark hairline seams on chunk edges (x = 1024)
        const outW = innerW + 2;
        const outH = innerH + 2;
        const outOff = padNW - 1;
        const fullW = innerW + padNW + padSE;
        const fullH = innerH + padNW + padSE;
        const worldX0 = (gx0 - padNW) * invScale;
        const worldY0 = (gy0 - padNW) * invScale;
        const now = this._fading.size ? simNowMs() : 0;
        if (!hasCustomBodyRect) {
            bodyDrawX = drawX;
            bodyDrawY = drawY;
            bodyDrawW = drawW;
            bodyDrawH = drawH;
            bodyW = needBody ? Math.max(1, Math.round(drawW * bodyScale)) : 0;
            bodyH = needBody ? Math.max(1, Math.round(drawH * bodyScale)) : 0;
        }
        let activeBlood = (bloodList && bloodList.length > 0) ? bloodList : null;
        let hasBlood = Boolean(activeBlood && activeBlood.length > 0);
        const bGridW = hiResComposer ? bodyW : outW;
        const bGridH = hiResComposer ? bodyH : outH;
        const bloodGridTotal = bGridW * bGridH;
        const needTierTint = Boolean(hasBaseTinted && maxLv >= 3);
        const reqMinGx = gx0 - padNW;
        const reqMinGy = gy0 - padNW;
        const needMaskBuf = Boolean(mctx);
        const rawHfCache = (!needMaskBuf && !snowFading && chunk?.hfCache?.H && (!hasBlood || chunk?.hfCache?.snowId)) ? chunk.hfCache : null;
        const dr = chunk?.hfCacheDirtyRect ?? null;
        let dirtyOverlapsHf = false;
        if (dr && rawHfCache) {
            const worldX1 = worldX0 + fullW * invScale;
            const worldY1 = worldY0 + fullH * invScale;
            dirtyOverlapsHf = !(dr.x1 < worldX0 || dr.x0 > worldX1 || dr.y1 < worldY0 || dr.y0 > worldY1);
        }
        const hfCache = rawHfCache;
        const usedHfCache = Boolean(hfCache &&
            !dirtyOverlapsHf &&
            reqMinGx >= hfCache.minGx &&
            reqMinGy >= hfCache.minGy &&
            reqMinGx + fullW <= hfCache.minGx + hfCache.w &&
            reqMinGy + fullH <= hfCache.minGy + hfCache.h);
        if (deferClear && !usedHfCache && !deepSnowList.length)
            return false;
        const hasCacheTint = Boolean(usedHfCache && hfCache?.baseTint);
        const hasCarveCacheTint = Boolean(usedHfCache && hfCache?.carveTint);
        let hasAnyTint = Boolean(hasTinted || hasCacheTint || hasCarveCacheTint);
        this._ensureHfBuffers(fullW, fullH, outW, outH, bodyW, bodyH, needMaskBuf, hasAnyTint, Boolean(hasBlood && !deferClear), needTierTint, bloodGridTotal);
        const H = this._hfH;
        const H2 = this._hfH2;
        const tierAcc = this._hfTierAcc;
        const snowId = this._hfSnowId;
        const tierId = this._hfTierId;
        const maskBuf = this._hfMaskBuf;
        const blockMask = this._hfBlockMask;
        const blockMaxH = this._hfBlockMaxH;
        const blockMinH = this._hfBlockMinH;
        const blockUpMaxH = this._hfBlockUpMaxH;
        const changedBlkMask = this._hfChangedBlkMask;
        const changedBlkMaxH = this._hfChangedBlkMaxH;
        const blkW = (fullW + 7) >> 3;
        const blkH = (fullH + 7) >> 3;
        const blkTotal = blkW * blkH;
        const total = fullW * fullH;
        if (needMaskBuf)
            maskBuf.fill(0, 0, total);
        let tintR = hasAnyTint ? this._hfTintR : null;
        let tintG = hasAnyTint ? this._hfTintG : null;
        let tintB = hasAnyTint ? this._hfTintB : null;
        let tintA = hasAnyTint ? this._hfTintA : null;
        let tintCleared = false;
        if (hasAnyTint && tintA && !(deferClear && usedHfCache)) {
            const outTotal = outW * outH;
            tintR.fill(0, 0, outTotal);
            tintG.fill(0, 0, outTotal);
            tintB.fill(0, 0, outTotal);
            tintA.fill(0, 0, outTotal);
            tintCleared = true;
        }
        const tierTintR = needTierTint ? this._hfTierTintR : null;
        const tierTintG = needTierTint ? this._hfTierTintG : null;
        const tierTintB = needTierTint ? this._hfTierTintB : null;
        const tierTintA = needTierTint ? this._hfTierTintA : null;
        const maps = BloodAtlas.snowSurfaceMaps();
        const { uPillow, uSastrugi, uVeil, uPowder, uCrust, uGrain, uSparkle, dHeight } = maps;
        const boxState = {
            snowBoxX0: fullW,
            snowBoxY0: fullH,
            snowBoxX1: -1,
            snowBoxY1: -1,
            carveBoxX0: fullW,
            carveBoxY0: fullH,
            carveBoxX1: -1,
            carveBoxY1: -1,
            maxPeakH: 0
        };
        const maxRaySteps = maxLv <= 2 ? 4 : maxLv === 3 ? 6 : maxLv === 4 ? 8 : 12;
        const rayDxInt = _RAY_DX_INT;
        const rayDyInt = _RAY_DY_INT;
        const rayOff = _RAY_OFF;
        const rayHStep = _RAY_HSTEP;
        const rayInvPen = _RAY_INVPEN;
        const rayFade = _RAY_FADE;
        const sunSlope = 0.155;
        for (let k = 0; k < maxRaySteps; k++) {
            const ds = _RAY_DISTS_SCENE[k];
            rayDxInt[k] = Math.round(-0.694 * ds * hfScale);
            rayDyInt[k] = Math.round(-0.720 * ds * hfScale);
            rayHStep[k] = ds * sunSlope;
            rayInvPen[k] = 1 / (0.16 + ds * 0.017);
            rayFade[k] = Math.max(0.26, 1 - ds / 185);
        }
        let useFinalCache = Boolean(usedHfCache && hfCache.finalH);
        let carvesAlreadyBaked = false;
        let useDirtyBlocks = false;
        let renderH = H;
        let hStride = fullW;
        let hBaseOff = 0;
        let activeSnowId = snowId;
        let idStride = fullW;
        let idBaseOff = 0;
        let hasMeltBlood = false;
        let meltBloodList = null;
        let meltBlkMask = null;
        if (usedHfCache) {
            this._touchHfUse(chunk);
            if (hfCache.carveDirty) {
                hfCache.carveAcc = null;
                hfCache.bermAcc = null;
                hfCache.carvedH = null;
                hfCache.carveTint = null;
                hfCache.bakedCarveIds = null;
                hfCache.carveDirty = false;
            }
            const chunkCarvesSet = (chunkKey && this._carveMembers.get(chunkKey)) || null;
            const hasAnyCarvesForCache = Boolean((carveList && carveList.length > 0) || (chunkCarvesSet && chunkCarvesSet.size > 0) || hfCache.carvedH);
            // Avoid rebuilding full-chunk `carvedH` (all 100+ historical carves across 662×662) on tiny edge touches
            // or a second evicted chunk in the same flush tick: render the small `drect` locally from `hfCache.H` (~1 ms)!
            const hasWarmAcc = Boolean(hfCache.carveAcc && hfCache.bermAcc && hfCache.bakedCarveIds);
            const skipEvictedRebuild = Boolean(deferClear &&
                !hfCache.carvedH &&
                !hfCache.finalH &&
                !hasWarmAcc &&
                chunk?.hasCarve &&
                (chunkCarvesSet?.size || 0) > 16 &&
                (innerW * innerH < 120 * 120 || this._carveRebuildFlushSeq === this._flushSeq));
            const useBasePatchCarved = Boolean(dirtyBasePatch && deferClear && hfCache.carvedH && !hfCache.carveDirty && _isNativeCanvas2D());
            const canUseCarveCache = Boolean(!useBasePatchCarved && (useFinalCache || hfCache.carvedH || hfCache.H) && !carveFading && !needMaskBuf && hasAnyCarvesForCache && !skipEvictedRebuild);
            if (canUseCarveCache) {
                let justRebuiltAllCarves = false;
                if (!hfCache.carvedH || !hfCache.carveAcc || !hfCache.bermAcc || !hfCache.bakedCarveIds) {
                    const cW0 = hfCache.w;
                    const cH0 = hfCache.h;
                    const cTotal = cW0 * cH0;
                    if (!hfCache.carvedH && hasWarmAcc) {
                        // Fast (~3 ms) Tier-1a recovery: reconstruct `carvedH` directly from warm `H` + sparse `carveAcc`/`bermAcc`
                        // with ZERO carve-silhouette re-rasterization, keeping `useDirtyBlocks = true` for the new step!
                        hfCache.carvedH = new Float32Array(cTotal);
                        if (!this._hfH2 || this._hfH2.length < cTotal || !this._hfTierAcc || this._hfTierAcc.length < cTotal) {
                            this._ensureHfBuffers(Math.max(fullW, cW0), Math.max(fullH, cH0), outW, outH, bodyW, bodyH, false, false, false, false, 0);
                        }
                        _hfRebuildCarvedFromAcc(hfCache, invScale, this._hfTierAcc, this._hfH2, uPillow, uSastrugi, uVeil, uCrust, dHeight);
                        this._evictHfCaches(chunk);
                    }
                    else {
                        hfCache.carveAcc = _sfgCreate(cW0, cH0);
                        hfCache.bermAcc = _sfgCreate(cW0, cH0);
                        if (hfCache.finalH) {
                            // Transfer ownership of `finalH` into `carvedH` with 0 copies (saves 1.54 MB per chunk!)
                            hfCache.carvedH = hfCache.finalH;
                            hfCache.finalH = null;
                            useFinalCache = false;
                        }
                        else {
                            const cleanH = new Float32Array(cTotal);
                            const cWorldX0 = hfCache.minGx * invScale;
                            const cWorldY0 = hfCache.minGy * invScale;
                            if (!this._hfH2 || this._hfH2.length < cTotal || !this._hfTierAcc || this._hfTierAcc.length < cTotal) {
                                this._ensureHfBuffers(Math.max(fullW, cW0), Math.max(fullH, cH0), outW, outH, bodyW, bodyH, false, false, false, false, 0);
                            }
                            const tmpH2 = this._hfH2;
                            _hfRestoreCleanFinalBox(hfCache.H, cW0, 0, 0, cleanH, cW0, 0, 0, tmpH2, cW0, cH0, 0, 0, cW0 - 1, cH0 - 1, 0, 0, cW0 - 1, cH0 - 1, cWorldX0, cWorldY0, invScale, uPillow, uSastrugi);
                            hfCache.carvedH = cleanH;
                        }
                        hfCache.carveTint = null;
                        hfCache.bakedCarveIds = new Set();
                        // If the chunk previously had carves (e.g. after Tier-1b eviction or carveDirty invalidation),
                        // seed `carvedH` with carves already baked onto `chunk.canvas` (`st.i <= chunk.maxId` on `deferClear`)
                        // so the new step's carves still run with `trackDirty = true` (`useDirtyBlocks = true`)!
                        if (!deferClear || chunk?.hasCarve || isOverlayBake) {
                            const splitCutoff = (deferClear && chunk?.maxId > 0) ? chunk.maxId : Infinity;
                            const seedCarves = [];
                            if (chunkCarvesSet && chunkCarvesSet.size > 0) {
                                for (const st of chunkCarvesSet) {
                                    if (st.i <= splitCutoff)
                                        seedCarves.push(st);
                                }
                            }
                            else if (isOverlayBake && chunk?.stains) {
                                for (const st of chunk.stains) {
                                    if (this._isSnowCarveStain(st) && st.i <= splitCutoff)
                                        seedCarves.push(st);
                                }
                            }
                            else if (carveList?.length) {
                                for (let i = 0; i < carveList.length; i++) {
                                    if (carveList[i].i <= splitCutoff)
                                        seedCarves.push(carveList[i]);
                                }
                            }
                            if (seedCarves.length > 1)
                                seedCarves.sort((a, b) => a.i - b.i);
                            if (seedCarves.length > 0) {
                                this._carveRebuildFlushSeq = this._flushSeq;
                                _hfApplyIncrementalCarves(seedCarves, hfCache, reqMinGx, reqMinGy, fullW, fullH, blkW, blkH, hfScale, invScale, this._hfTierAcc, this._hfH2, uPillow, uSastrugi, uVeil, uCrust, dHeight, null, null);
                                if (!Number.isFinite(splitCutoff))
                                    justRebuiltAllCarves = true;
                            }
                        }
                        this._evictHfCaches(chunk);
                    }
                }
                const newCarves = [];
                const bakedIds = hfCache.bakedCarveIds;
                if (carveList?.length) {
                    for (let i = 0; i < carveList.length; i++) {
                        const st = carveList[i];
                        if (!bakedIds.has(st.i))
                            newCarves.push(st);
                    }
                }
                if (newCarves.length > 0 || (extraDirtyStains && extraDirtyStains.length > 0)) {
                    // Multi-rect `ctx.clip()` for dirty-block culling requires a native browser Canvas2D
                    // (JS FakeCanvas stubs collapse multi-rect clip paths into a single AABB).
                    const trackDirty = Boolean(deferClear && !justRebuiltAllCarves && _isNativeCanvas2D());
                    if (trackDirty) {
                        changedBlkMask.fill(0, 0, blkTotal);
                        changedBlkMaxH.fill(0, 0, blkTotal);
                    }
                    const incRes = newCarves.length > 0
                        ? _hfApplyIncrementalCarves(newCarves, hfCache, reqMinGx, reqMinGy, fullW, fullH, blkW, blkH, hfScale, invScale, tierAcc, H2, uPillow, uSastrugi, uVeil, uCrust, dHeight, trackDirty ? changedBlkMask : null, trackDirty ? changedBlkMaxH : null)
                        : { changedCount: 0, hasNewTint: false };
                    let extraMarked = 0;
                    if (trackDirty && extraDirtyStains && extraDirtyStains.length > 0) {
                        for (let i = 0; i < extraDirtyStains.length; i++) {
                            const st = extraDirtyStains[i];
                            const er = (Number(st.s) || 80) * 0.76 + 4;
                            const ebx0 = Math.max(0, Math.floor((st.x - er - worldX0) * hfScale) >> 3);
                            const eby0 = Math.max(0, Math.floor((st.y - er - worldY0) * hfScale) >> 3);
                            const ebx1 = Math.min(blkW - 1, Math.ceil((st.x + er - worldX0) * hfScale) >> 3);
                            const eby1 = Math.min(blkH - 1, Math.ceil((st.y + er - worldY0) * hfScale) >> 3);
                            for (let by = eby0; by <= eby1; by++) {
                                const rOff = by * blkW;
                                for (let bx = ebx0; bx <= ebx1; bx++) {
                                    changedBlkMask[rOff + bx] = 1;
                                    extraMarked++;
                                }
                            }
                        }
                    }
                    if (trackDirty) {
                        if (incRes.changedCount === 0 && !incRes.hasNewTint && extraMarked === 0) {
                            return false;
                        }
                        useDirtyBlocks = true;
                    }
                }
                carvesAlreadyBaked = true;
            }
            else if (dirtyBasePatch && deferClear && (useFinalCache || useBasePatchCarved) && _isNativeCanvas2D()) {
                if (useBasePatchCarved)
                    carvesAlreadyBaked = true;
                changedBlkMask.fill(0, 0, blkTotal);
                changedBlkMaxH.fill(0, 0, blkTotal);
                let marked = 0;
                const blocks = dirtyBasePatch.blocks;
                for (let i = 0; i < blocks.length; i += 3) {
                    const gx = blocks[i];
                    const gy = blocks[i + 1];
                    const peak = blocks[i + 2];
                    const lx0 = gx - reqMinGx;
                    const ly0 = gy - reqMinGy;
                    const lx1 = lx0 + 7;
                    const ly1 = ly0 + 7;
                    if (lx1 < 0 || ly1 < 0 || lx0 >= fullW || ly0 >= fullH)
                        continue;
                    const bx0 = Math.max(0, lx0 >> 3);
                    const by0 = Math.max(0, ly0 >> 3);
                    const bx1 = Math.min(blkW - 1, lx1 >> 3);
                    const by1 = Math.min(blkH - 1, ly1 >> 3);
                    for (let by = by0; by <= by1; by++) {
                        const rOff = by * blkW;
                        for (let bx = bx0; bx <= bx1; bx++) {
                            const bIdx = rOff + bx;
                            changedBlkMask[bIdx] = 1;
                            if (peak > changedBlkMaxH[bIdx])
                                changedBlkMaxH[bIdx] = peak;
                            marked++;
                        }
                    }
                }
                const exRect = dirtyBasePatch.extraRect;
                if (exRect) {
                    const ebx0 = Math.max(0, Math.floor((exRect.x0 - worldX0) * hfScale) >> 3);
                    const eby0 = Math.max(0, Math.floor((exRect.y0 - worldY0) * hfScale) >> 3);
                    const ebx1 = Math.min(blkW - 1, Math.ceil((exRect.x1 - worldX0) * hfScale) >> 3);
                    const eby1 = Math.min(blkH - 1, Math.ceil((exRect.y1 - worldY0) * hfScale) >> 3);
                    for (let by = eby0; by <= eby1; by++) {
                        const rOff = by * blkW;
                        for (let bx = ebx0; bx <= ebx1; bx++) {
                            changedBlkMask[rOff + bx] = 1;
                            marked++;
                        }
                    }
                }
                if (marked === 0)
                    return false;
                useDirtyBlocks = true;
            }
            // If `seedCarves` or `newCarves` populated `hfCache.carveTint` when `hasAnyTint` started false,
            // lazily allocate the tint scratch buffers now so bloody footprints never drop tint.
            if (!hasAnyTint && carvesAlreadyBaked && hfCache.carveTint) {
                hasAnyTint = true;
                this._ensureHfBuffers(fullW, fullH, outW, outH, bodyW, bodyH, false, true, false, false, 0);
                tintR = this._hfTintR;
                tintG = this._hfTintG;
                tintB = this._hfTintB;
                tintA = this._hfTintA;
                tintCleared = false;
            }
            // On incremental dirty-block carves with blood, build a tight conservative 8x8 H-read mask (`meltBlkMask`):
            //  - uses lazy `carvedH` block minimum (`minH * 0.80` lower bound under max 20% blood thermal melt)
            //    so flat L7 plateaus prune impossible SE/NW ray cones (~4x fewer melt/copy blocks, bit-exact!);
            //  - bit 1: conservative superset of `blockMask & 4` (changed blocks ±2 + SE shadow reach);
            //  - bit 4: conservative superset of `blockMask & 12` (bit 1 expanded ±1 halo);
            //  - bit 2: all upstream NW ray occluders & ±2 rWide AO neighbors read by bit 4 blocks.
            let copyX0 = 0, copyY0 = 0, copyX1 = fullW, copyY1 = fullH;
            if (useDirtyBlocks && hasBlood && activeBlood) {
                const mMask = this._hfMeltBlkMask;
                mMask.fill(0, 0, blkTotal);
                const cHRef = carvesAlreadyBaked ? hfCache.carvedH : (useFinalCache ? hfCache.finalH : null);
                const cWRef = hfCache.w;
                const cOffXRef = reqMinGx - hfCache.minGx;
                const cOffYRef = reqMinGy - hfCache.minGy;
                if (cHRef)
                    blockMinH.fill(-1, 0, blkTotal);
                const getMeltSafeMinH = (bx, by) => {
                    if (!cHRef)
                        return 0;
                    const idx = by * blkW + bx;
                    const cached = blockMinH[idx];
                    if (cached >= 0)
                        return cached;
                    const y0 = by << 3;
                    const y1 = y0 + 8 < fullH ? y0 + 8 : fullH;
                    const x0 = bx << 3;
                    const x1 = x0 + 8 < fullW ? x0 + 8 : fullW;
                    let mn = 1e9;
                    for (let y = y0; y < y1; y++) {
                        const row = (cOffYRef + y) * cWRef + cOffXRef;
                        for (let x = x0; x < x1; x++) {
                            const hv = cHRef[row + x];
                            if (hv < mn)
                                mn = hv;
                        }
                    }
                    const safeMin = mn < 1e8 ? mn * 0.80 : 0;
                    blockMinH[idx] = safeMin;
                    return safeMin;
                };
                let dMinBx = blkW, dMinBy = blkH, dMaxBx = -1, dMaxBy = -1;
                for (let by = 0; by < blkH; by++) {
                    const rowOff = by * blkW;
                    const yBase = by << 3;
                    for (let bx = 0; bx < blkW; bx++) {
                        const idx = rowOff + bx;
                        if (changedBlkMask[idx] === 0)
                            continue;
                        const ny0 = by > 0 ? by - 1 : 0;
                        const ny1 = by + 1 < blkH ? by + 1 : blkH - 1;
                        const nx0 = bx > 0 ? bx - 1 : 0;
                        const nx1 = bx + 1 < blkW ? bx + 1 : blkW - 1;
                        for (let ty = ny0; ty <= ny1; ty++) {
                            const tRow = ty * blkW;
                            for (let tx = nx0; tx <= nx1; tx++)
                                mMask[tRow + tx] |= 1;
                        }
                        if (bx >= 2)
                            mMask[idx - 2] |= 1;
                        if (bx + 2 < blkW)
                            mMask[idx + 2] |= 1;
                        if (by >= 2)
                            mMask[idx - (blkW << 1)] |= 1;
                        if (by + 2 < blkH)
                            mMask[idx + (blkW << 1)] |= 1;
                        const chPeak = changedBlkMaxH[idx];
                        if (chPeak > 0.05) {
                            const xBase = bx << 3;
                            for (let k = 0; k < maxRaySteps; k++) {
                                const hStep = rayHStep[k];
                                if (chPeak <= hStep * 0.85)
                                    break;
                                const dx = -rayDxInt[k];
                                const dy = -rayDyInt[k];
                                const tx0 = (xBase + dx) >> 3;
                                const tx1 = Math.min(blkW - 1, (xBase + 7 + dx) >> 3);
                                const ty0 = (yBase + dy) >> 3;
                                const ty1 = Math.min(blkH - 1, (yBase + 7 + dy) >> 3);
                                if (tx0 >= blkW || ty0 >= blkH)
                                    break;
                                for (let ty = ty0; ty <= ty1; ty++) {
                                    const tRow = ty * blkW;
                                    for (let tx = tx0; tx <= tx1; tx++) {
                                        if ((mMask[tRow + tx] & 1) !== 0)
                                            continue;
                                        if (chPeak > getMeltSafeMinH(tx, ty) + hStep - 0.02) {
                                            mMask[tRow + tx] |= 1;
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                // On rotated tile overlays, `_hfExpandRotClipBlocks` may add corner blocks inside `rotClip`
                // to form integer canvas-space strips: pre-include only blocks intersecting the rotated
                // canvas rect `[rx0..rx1, ry0..ry1]` so blood melt & copyH stay tight and bit-exact.
                if (rotClip?.clipBounds) {
                    const { cos, sin, fk, px0, py0, lx0, ly0, rx0, ry0, rx1, ry1, clipBounds: cb } = rotClip;
                    const a = cos * fk, c = sin * fk, b = -sin * fk, d = cos * fk;
                    const e = fk * (-cos * px0 - sin * py0 - lx0);
                    const f = fk * (sin * px0 - cos * py0 - ly0);
                    const padC = Math.max(3, Math.ceil(2.5 * fk));
                    const blockRadC = 4 * invScale * (Math.abs(cos) + Math.abs(sin)) * fk + 1 + padC;
                    const rbx0 = Math.max(0, (Math.floor((cb.x0 - worldX0) * hfScale) >> 3) - 1);
                    const rby0 = Math.max(0, (Math.floor((cb.y0 - worldY0) * hfScale) >> 3) - 1);
                    const rbx1 = Math.min(blkW - 1, (Math.ceil((cb.x1 - worldX0) * hfScale) >> 3) + 1);
                    const rby1 = Math.min(blkH - 1, (Math.ceil((cb.y1 - worldY0) * hfScale) >> 3) + 1);
                    for (let by = rby0; by <= rby1; by++) {
                        const tRow = by * blkW;
                        const wcy = worldY0 + ((by << 3) + 4) * invScale;
                        for (let bx = rbx0; bx <= rbx1; bx++) {
                            if ((mMask[tRow + bx] & 1) !== 0)
                                continue;
                            const wcx = worldX0 + ((bx << 3) + 4) * invScale;
                            const ccx = a * wcx + c * wcy + e;
                            const ccy = b * wcx + d * wcy + f;
                            if (ccx + blockRadC >= rx0 && ccx - blockRadC <= rx1 && ccy + blockRadC >= ry0 && ccy - blockRadC <= ry1) {
                                mMask[tRow + bx] |= 1;
                            }
                        }
                    }
                }
                // Expand bit 1 by ±1 halo -> bit 4 (superset of `blockMask & 12`)
                for (let by = 0; by < blkH; by++) {
                    const rowOff = by * blkW;
                    const sy0 = by > 0 ? by - 1 : 0;
                    const sy1 = by + 1 < blkH ? by + 1 : blkH - 1;
                    for (let bx = 0; bx < blkW; bx++) {
                        if ((mMask[rowOff + bx] & 1) === 0)
                            continue;
                        const sx0 = bx > 0 ? bx - 1 : 0;
                        const sx1 = bx + 1 < blkW ? bx + 1 : blkW - 1;
                        for (let ty = sy0; ty <= sy1; ty++) {
                            const tRow = ty * blkW;
                            for (let tx = sx0; tx <= sx1; tx++)
                                mMask[tRow + tx] |= 4;
                        }
                    }
                }
                // Expand bit 4 by ±2 (rWide=10 AO + 2x2 bilinear) + NW upstream ray steps -> bit 2
                const peakLimit = Math.max(1, hfCache.maxPeakH || 1);
                for (let by = 0; by < blkH; by++) {
                    const rowOff = by * blkW;
                    const yBase = by << 3;
                    const ny0 = by > 1 ? by - 2 : 0;
                    const ny1 = by + 2 < blkH ? by + 2 : blkH - 1;
                    for (let bx = 0; bx < blkW; bx++) {
                        if ((mMask[rowOff + bx] & 4) === 0)
                            continue;
                        const nx0 = bx > 1 ? bx - 2 : 0;
                        const nx1 = bx + 2 < blkW ? bx + 2 : blkW - 1;
                        for (let ty = ny0; ty <= ny1; ty++) {
                            const tRow = ty * blkW;
                            for (let tx = nx0; tx <= nx1; tx++)
                                mMask[tRow + tx] |= 2;
                        }
                        const xBase = bx << 3;
                        const effPeakGap = peakLimit - getMeltSafeMinH(bx, by) + 0.02;
                        for (let k = 0; k < maxRaySteps; k++) {
                            if (rayHStep[k] >= effPeakGap)
                                break;
                            const rdx = rayDxInt[k];
                            const rdy = rayDyInt[k];
                            const sx1 = Math.min(blkW - 1, (xBase + 7 + rdx) >> 3);
                            const sy1 = Math.min(blkH - 1, (yBase + 7 + rdy) >> 3);
                            if (sx1 < 0 || sy1 < 0)
                                break;
                            const sx0 = Math.max(0, (xBase + rdx) >> 3);
                            const sy0 = Math.max(0, (yBase + rdy) >> 3);
                            for (let sy = sy0; sy <= sy1; sy++) {
                                const sRow = sy * blkW;
                                for (let sx = sx0; sx <= sx1; sx++)
                                    mMask[sRow + sx] |= 2;
                            }
                        }
                    }
                }
                for (let by = 0; by < blkH; by++) {
                    const rowOff = by * blkW;
                    for (let bx = 0; bx < blkW; bx++) {
                        if (mMask[rowOff + bx] !== 0) {
                            if (bx < dMinBx)
                                dMinBx = bx;
                            if (bx > dMaxBx)
                                dMaxBx = bx;
                            if (by < dMinBy)
                                dMinBy = by;
                            if (by > dMaxBy)
                                dMaxBy = by;
                        }
                    }
                }
                if (dMaxBx >= dMinBx && dMaxBy >= dMinBy) {
                    meltBlkMask = mMask;
                    copyX0 = Math.max(0, dMinBx << 3);
                    copyY0 = Math.max(0, dMinBy << 3);
                    copyX1 = Math.min(fullW, (dMaxBx + 1) << 3);
                    copyY1 = Math.min(fullH, (dMaxBy + 1) << 3);
                    // Lazily build 8x8 per-block minimum `snowId` (~25 KB, invalidated on `_hfPatchBaseToCache`):
                    // lets us cull buried blood (`st.i < snowId` across every texel in the block) BEFORE `copyH`,
                    // `_hfApplyBloodMelt`, and `_hfStampBlood` while staying 100% bit-exact (`maxDiff = 0`).
                    let blkMinSid = null;
                    let cBlkW = 0, cBlkH = 0, cWLim = 0, cHLim = 0;
                    const sidOffX = reqMinGx - hfCache.minGx;
                    const sidOffY = reqMinGy - hfCache.minGy;
                    if (hfCache.snowId) {
                        cWLim = hfCache.w;
                        cHLim = hfCache.h;
                        cBlkW = (cWLim + 7) >> 3;
                        cBlkH = (cHLim + 7) >> 3;
                        if (!hfCache.blkMinSnowId) {
                            const bMin = new Uint32Array(cBlkW * cBlkH);
                            const sId = hfCache.snowId;
                            for (let cby = 0; cby < cBlkH; cby++) {
                                const y0 = cby << 3;
                                const y1 = Math.min(cHLim, y0 + 8);
                                const bRow = cby * cBlkW;
                                for (let cbx = 0; cbx < cBlkW; cbx++) {
                                    const x0 = cbx << 3;
                                    const x1 = Math.min(cWLim, x0 + 8);
                                    let m = 0xFFFFFFFF;
                                    for (let y = y0; y < y1 && m > 0; y++) {
                                        const r = y * cWLim;
                                        for (let x = x0; x < x1; x++) {
                                            const v = sId[r + x];
                                            if (v < m) {
                                                m = v;
                                                if (m === 0)
                                                    break;
                                            }
                                        }
                                    }
                                    bMin[bRow + cbx] = m;
                                }
                            }
                            hfCache.blkMinSnowId = bMin;
                        }
                        blkMinSid = hfCache.blkMinSnowId;
                    }
                    const stampBit = hiResComposer ? 1 : 4;
                    const keptStamp = [];
                    const keptMelt = [];
                    for (let i = 0; i < activeBlood.length; i++) {
                        const st = activeBlood[i];
                        const stId = st.i | 0;
                        const spanR = (Number(st.s) || 80) * 0.80 + 8;
                        const sbx0 = Math.max(0, Math.floor((st.x - spanR - worldX0) * hfScale) >> 3);
                        const sby0 = Math.max(0, Math.floor((st.y - spanR - worldY0) * hfScale) >> 3);
                        const sbx1 = Math.min(blkW - 1, Math.floor((st.x + spanR - worldX0) * hfScale) >> 3);
                        const sby1 = Math.min(blkH - 1, Math.floor((st.y + spanR - worldY0) * hfScale) >> 3);
                        let touchesStamp = false;
                        for (let by = sby0; by <= sby1 && !touchesStamp; by++) {
                            const rOff = by * blkW;
                            for (let bx = sbx0; bx <= sbx1; bx++) {
                                if ((mMask[rOff + bx] & stampBit) === 0)
                                    continue;
                                if (!blkMinSid) {
                                    touchesStamp = true;
                                    break;
                                }
                                const cbx0 = Math.max(0, sidOffX + (bx << 3) - 1) >> 3;
                                const cbx1 = Math.min(cWLim - 1, sidOffX + (bx << 3) + 8) >> 3;
                                const cby0 = Math.max(0, sidOffY + (by << 3) - 1) >> 3;
                                const cby1 = Math.min(cHLim - 1, sidOffY + (by << 3) + 8) >> 3;
                                for (let cby = cby0; cby <= cby1 && !touchesStamp; cby++) {
                                    const cbRow = cby * cBlkW;
                                    for (let cbx = cbx0; cbx <= cbx1; cbx++) {
                                        if (blkMinSid[cbRow + cbx] <= stId) {
                                            touchesStamp = true;
                                            break;
                                        }
                                    }
                                }
                                if (touchesStamp)
                                    break;
                            }
                        }
                        if (touchesStamp)
                            keptStamp.push(st);
                        const canMelt = st.t === STAIN.POOL || st.t === STAIN.SPLAT || st.t === STAIN.SPLASH;
                        if (canMelt) {
                            const meltR = (Number(st.s) || 80) * 1.06 * 1.10 * 0.54 + 4;
                            const mbx0 = Math.max(0, Math.floor((st.x - meltR - worldX0) * hfScale) >> 3);
                            const mby0 = Math.max(0, Math.floor((st.y - meltR - worldY0) * hfScale) >> 3);
                            const mbx1 = Math.min(blkW - 1, Math.floor((st.x + meltR - worldX0) * hfScale) >> 3);
                            const mby1 = Math.min(blkH - 1, Math.floor((st.y + meltR - worldY0) * hfScale) >> 3);
                            let touchesMelt = false;
                            for (let by = mby0; by <= mby1 && !touchesMelt; by++) {
                                const rOff = by * blkW;
                                for (let bx = mbx0; bx <= mbx1; bx++) {
                                    if (mMask[rOff + bx] === 0)
                                        continue;
                                    if (!blkMinSid) {
                                        touchesMelt = true;
                                        break;
                                    }
                                    const cbx0 = Math.max(0, sidOffX + (bx << 3) - 1) >> 3;
                                    const cbx1 = Math.min(cWLim - 1, sidOffX + (bx << 3) + 8) >> 3;
                                    const cby0 = Math.max(0, sidOffY + (by << 3) - 1) >> 3;
                                    const cby1 = Math.min(cHLim - 1, sidOffY + (by << 3) + 8) >> 3;
                                    for (let cby = cby0; cby <= cby1 && !touchesMelt; cby++) {
                                        const cbRow = cby * cBlkW;
                                        for (let cbx = cbx0; cbx <= cbx1; cbx++) {
                                            if (blkMinSid[cbRow + cbx] <= stId) {
                                                touchesMelt = true;
                                                break;
                                            }
                                        }
                                    }
                                    if (touchesMelt)
                                        break;
                                }
                            }
                            if (touchesMelt)
                                keptMelt.push(st);
                        }
                    }
                    activeBlood = keptStamp.length ? keptStamp : null;
                    hasBlood = Boolean(activeBlood);
                    if (keptMelt.length > 0) {
                        meltBloodList = keptMelt;
                        hasMeltBlood = true;
                    }
                }
            }
            else if (hasBlood && activeBlood) {
                for (let i = 0; i < activeBlood.length; i++) {
                    const t = activeBlood[i]?.t;
                    if (t === STAIN.POOL || t === STAIN.SPLAT || t === STAIN.SPLASH) {
                        hasMeltBlood = true;
                        break;
                    }
                }
                if (hasMeltBlood)
                    meltBloodList = activeBlood;
            }
            const srcH = carvesAlreadyBaked ? hfCache.carvedH : (useFinalCache ? hfCache.finalH : hfCache.H);
            const cW = hfCache.w;
            const srcOffX = reqMinGx - hfCache.minGx;
            const srcOffY = reqMinGy - hfCache.minGy;
            // Zero-copy snowId read straight from `hfCache.snowId` (saves 570 KB copy per step!)
            if ((hasBlood || hasMeltBlood) && hfCache.snowId) {
                activeSnowId = hfCache.snowId;
                idStride = cW;
                idBaseOff = srcOffY * cW + srcOffX;
            }
            // Zero-copy H read straight from `hfCache.carvedH` / `finalH` whenever no melt-capable blood or unbaked carves mutate H!
            const canZeroCopyH = Boolean((carvesAlreadyBaked || (useFinalCache && !(carveList && carveList.length))) && !hasMeltBlood);
            if (canZeroCopyH) {
                renderH = srcH;
                hStride = cW;
                hBaseOff = srcOffY * cW + srcOffX;
            }
            else if (meltBlkMask) {
                const bRow0 = copyY0 >> 3;
                const bRow1 = Math.min(blkH - 1, (copyY1 - 1) >> 3);
                const bCol0 = copyX0 >> 3;
                const bCol1 = Math.min(blkW - 1, (copyX1 - 1) >> 3);
                for (let by = bRow0; by <= bRow1; by++) {
                    const mRow = by * blkW;
                    const y0 = by << 3;
                    const y1 = Math.min(fullH, y0 + 8);
                    let bx = bCol0;
                    while (bx <= bCol1) {
                        if (meltBlkMask[mRow + bx] === 0) {
                            bx++;
                            continue;
                        }
                        const bStart = bx;
                        while (bx <= bCol1 && meltBlkMask[mRow + bx] !== 0)
                            bx++;
                        const x0 = bStart << 3;
                        const x1 = Math.min(fullW, bx << 3);
                        const span = x1 - x0;
                        for (let y = y0; y < y1; y++) {
                            const sIdx = (srcOffY + y) * cW + srcOffX + x0;
                            H.set(srcH.subarray(sIdx, sIdx + span), y * fullW + x0);
                        }
                    }
                }
            }
            else {
                const copySpan = copyX1 - copyX0;
                for (let y = copyY0; y < copyY1; y++) {
                    const sIdx = (srcOffY + y) * cW + srcOffX + copyX0;
                    H.set(srcH.subarray(sIdx, sIdx + copySpan), y * fullW + copyX0);
                }
            }
            const deferDirtyTint = Boolean(useDirtyBlocks && carvesAlreadyBaked);
            if (!deferDirtyTint && hasAnyTint && !tintCleared && tintR && tintG && tintB && tintA) {
                const outTotal = outW * outH;
                tintR.fill(0, 0, outTotal);
                tintG.fill(0, 0, outTotal);
                tintB.fill(0, 0, outTotal);
                tintA.fill(0, 0, outTotal);
                tintCleared = true;
            }
            if (!deferDirtyTint && (hasCacheTint || (carvesAlreadyBaked && hfCache.carveTint)) && tintR && tintG && tintB && tintA) {
                if (!tintCleared) {
                    const outTotal = outW * outH;
                    tintR.fill(0, 0, outTotal);
                    tintG.fill(0, 0, outTotal);
                    tintB.fill(0, 0, outTotal);
                    tintA.fill(0, 0, outTotal);
                    tintCleared = true;
                }
                if (hasCacheTint && hfCache.baseTint) {
                    const btW = hfCache.baseTintW ?? hfCache.baseOutW;
                    const btH = hfCache.baseTintH ?? hfCache.baseOutH;
                    const btOffX = (gx0 - 1) - (hfCache.baseTintMinGx ?? hfCache.baseMinGx);
                    const btOffY = (gy0 - 1) - (hfCache.baseTintMinGy ?? hfCache.baseMinGy);
                    const yStart = Math.max(0, -btOffY);
                    const yEnd = Math.min(outH, btH - btOffY);
                    const xStart = Math.max(0, -btOffX);
                    const xEnd = Math.min(outW, btW - btOffX);
                    const bt = hfCache.baseTint;
                    for (let y = yStart; y < yEnd; y++) {
                        const srcRow = (y + btOffY) * btW;
                        const dstRow = y * outW;
                        for (let x = xStart; x < xEnd; x++) {
                            const si = (srcRow + x + btOffX) << 2;
                            const ta = bt[si + 3];
                            if (ta <= 0.001)
                                continue;
                            const di = dstRow + x;
                            tintR[di] = bt[si];
                            tintG[di] = bt[si + 1];
                            tintB[di] = bt[si + 2];
                            tintA[di] = ta;
                        }
                    }
                }
                if (carvesAlreadyBaked && hfCache.carveTint) {
                    const bW = hfCache.baseOutW;
                    const bH = hfCache.baseOutH;
                    const dOffX = (gx0 - 1) - hfCache.baseMinGx;
                    const dOffY = (gy0 - 1) - hfCache.baseMinGy;
                    const yStart = Math.max(0, -dOffY);
                    const yEnd = Math.min(outH, bH - dOffY);
                    const xStart = Math.max(0, -dOffX);
                    const xEnd = Math.min(outW, bW - dOffX);
                    const ct = hfCache.carveTint;
                    const ctTiles = ct.tiles;
                    const ctTileW = ct.tileW;
                    for (let y = yStart; y < yEnd; y++) {
                        const sy = y + dOffY;
                        const tRowOff = (sy >> 5) * ctTileW;
                        const localYOff = (sy & 31) << 5;
                        const dstRow = y * outW;
                        let x = xStart;
                        while (x < xEnd) {
                            const sx = x + dOffX;
                            const tx = sx >> 5;
                            const tile = ctTiles[tRowOff + tx];
                            const xLim = Math.min(xEnd, ((tx + 1) << 5) - dOffX);
                            if (!tile) {
                                x = xLim;
                                continue;
                            }
                            for (; x < xLim; x++) {
                                const si = (localYOff | ((x + dOffX) & 31)) << 2;
                                const w = tile[si + 3];
                                if (w <= 0.001)
                                    continue;
                                const di = dstRow + x;
                                const oldA = tintA[di];
                                if (oldA <= 0.001) {
                                    tintR[di] = tile[si];
                                    tintG[di] = tile[si + 1];
                                    tintB[di] = tile[si + 2];
                                    tintA[di] = w;
                                }
                                else {
                                    const newA = oldA + w * (1 - oldA);
                                    const inv = 1 / newA;
                                    tintR[di] = (tintR[di] * oldA * (1 - w) + tile[si] * w) * inv;
                                    tintG[di] = (tintG[di] * oldA * (1 - w) + tile[si + 1] * w) * inv;
                                    tintB[di] = (tintB[di] * oldA * (1 - w) + tile[si + 2] * w) * inv;
                                    tintA[di] = newA;
                                }
                            }
                        }
                    }
                }
            }
            boxState.snowBoxX0 = Math.max(0, hfCache.sBoxGx0 - reqMinGx);
            boxState.snowBoxY0 = Math.max(0, hfCache.sBoxGy0 - reqMinGy);
            boxState.snowBoxX1 = Math.min(fullW - 1, hfCache.sBoxGx1 - reqMinGx);
            boxState.snowBoxY1 = Math.min(fullH - 1, hfCache.sBoxGy1 - reqMinGy);
            const tierCeiling = SNOW_TIER_HEIGHTS[maxLv] ? SNOW_TIER_HEIGHTS[maxLv] + 1.65 : hfCache.maxPeakH;
            boxState.maxPeakH = carvesAlreadyBaked ? hfCache.maxPeakH : Math.min(hfCache.maxPeakH, tierCeiling);
        }
        else {
            if (hasBlood && activeBlood) {
                for (let i = 0; i < activeBlood.length; i++) {
                    const t = activeBlood[i]?.t;
                    if (t === STAIN.POOL || t === STAIN.SPLAT || t === STAIN.SPLASH) {
                        hasMeltBlood = true;
                        break;
                    }
                }
                if (hasMeltBlood)
                    meltBloodList = activeBlood;
            }
            H.fill(0, 0, total);
            snowId.fill(0, 0, total);
            _hfRasterizeBaseTiers(byLv, maxLv, fullW, fullH, outW, outH, outOff, worldX0, worldY0, hfScale, invScale, now, hasTinted, needMaskBuf, needTierTint, this._fading, H, tierAcc, snowId, tierId, maskBuf, tintR, tintG, tintB, tintA, tierTintR, tierTintG, tierTintB, tierTintA, uPillow, uSastrugi, uVeil, boxState);
        }
        const saveFinalToCache = Boolean(!usedHfCache && !needMaskBuf && !snowFading && isFullChunkBake);
        const patchExistingCache = Boolean(!usedHfCache && !needMaskBuf && !snowFading && !isFullChunkBake && hfCache);
        let pX0 = 0, pY0 = 0, pX1 = -1, pY1 = -1;
        if (patchExistingCache && hfCache) {
            pX0 = Math.max(2, outOff - 2);
            pY0 = Math.max(2, outOff - 2);
            pX1 = Math.min(fullW - 3, outOff + innerW + 1);
            pY1 = Math.min(fullH - 3, outOff + innerH + 1);
            if (dr) {
                const drX0 = Math.floor(dr.x0 * hfScale) - reqMinGx - 2;
                const drY0 = Math.floor(dr.y0 * hfScale) - reqMinGy - 2;
                const drX1 = Math.ceil(dr.x1 * hfScale) - reqMinGx + 2;
                const drY1 = Math.ceil(dr.y1 * hfScale) - reqMinGy + 2;
                if (drX0 < pX0)
                    pX0 = Math.max(2, drX0);
                if (drY0 < pY0)
                    pY0 = Math.max(2, drY0);
                if (drX1 > pX1)
                    pX1 = Math.min(fullW - 3, drX1);
                if (drY1 > pY1)
                    pY1 = Math.min(fullH - 3, drY1);
            }
            pX0 = Math.max(pX0, hfCache.minGx - reqMinGx + 1);
            pY0 = Math.max(pY0, hfCache.minGy - reqMinGy + 1);
            pX1 = Math.min(pX1, hfCache.minGx + hfCache.w - 2 - reqMinGx);
            pY1 = Math.min(pY1, hfCache.minGy + hfCache.h - 2 - reqMinGy);
        }
        if (boxState.snowBoxX1 < boxState.snowBoxX0 || boxState.snowBoxY1 < boxState.snowBoxY0) {
            if (saveFinalToCache && chunk) {
                chunk.hfCache = null;
                chunk.hfCacheDirtyRect = null;
                chunk.hfBaseDirtyRect = null;
                chunk.hfExtraDirtyRect = null;
            }
            else if (patchExistingCache && hfCache && pX1 >= pX0 && pY1 >= pY0) {
                _hfPatchBaseToCache(hfCache, H, snowId, fullW, reqMinGx, reqMinGy, pX0, pY0, pX1, pY1, tintR, tintG, tintB, tintA, outW, outH, gx0 - 1, gy0 - 1, hasBaseTinted, maxLv, boxState.maxPeakH, boxState.snowBoxX0, boxState.snowBoxY0, boxState.snowBoxX1, boxState.snowBoxY1);
                _hfPatchFinalToCache(hfCache, H, H2, fullW, fullH, reqMinGx, reqMinGy, pX0, pY0, pX1, pY1, fullW, fullH, -1, -1, worldX0, worldY0, invScale, uPillow, uSastrugi, boxState.maxPeakH);
                if (dr) {
                    const reqCovX0 = Math.max(dr.x0, (hfCache.minGx + 3) * invScale);
                    const reqCovY0 = Math.max(dr.y0, (hfCache.minGy + 3) * invScale);
                    const reqCovX1 = Math.min(dr.x1, (hfCache.minGx + hfCache.w - 3) * invScale);
                    const reqCovY1 = Math.min(dr.y1, (hfCache.minGy + hfCache.h - 3) * invScale);
                    if ((reqMinGx + pX0) * invScale <= reqCovX0 && (reqMinGy + pY0) * invScale <= reqCovY0 &&
                        (reqMinGx + pX1 + 1) * invScale >= reqCovX1 && (reqMinGy + pY1 + 1) * invScale >= reqCovY1) {
                        chunk.hfCacheDirtyRect = null;
                        chunk.hfBaseDirtyRect = null;
                        chunk.hfExtraDirtyRect = null;
                    }
                }
            }
            return false;
        }
        // 1.5 Populate or incrementally patch per-chunk/overlay pre-carve heightfield cache
        if (saveFinalToCache) {
            const prevCache = chunk.hfCache;
            const cacheBuf = (prevCache?.H && prevCache.H.length === total)
                ? prevCache.H
                : new Float32Array(total);
            cacheBuf.set(H.subarray(0, total));
            const needCacheSnowId = Boolean(hasBlood ||
                (chunkKey && (this._nonSnowCounts.get(chunkKey) || 0) > 0) ||
                (isOverlayBake && bloodList && bloodList.length > 0));
            let cacheIdBuf = null;
            if (needCacheSnowId) {
                let maxSnowStainId = 0;
                for (let i = 0; i < deepSnowList.length; i++) {
                    const sid = deepSnowList[i]?.i | 0;
                    if (sid > maxSnowStainId)
                        maxSnowStainId = sid;
                }
                const use16 = maxSnowStainId <= 65535;
                if (prevCache?.snowId && prevCache.snowId.length === total && (!use16 ? (prevCache.snowId instanceof Uint32Array) : (prevCache.snowId instanceof Uint16Array))) {
                    cacheIdBuf = prevCache.snowId;
                }
                else {
                    cacheIdBuf = use16 ? new Uint16Array(total) : new Uint32Array(total);
                }
                cacheIdBuf.set(snowId.subarray(0, total));
            }
            let baseTint = null;
            let baseTintMinGx = gx0 - 1;
            let baseTintMinGy = gy0 - 1;
            let baseTintW = outW;
            let baseTintH = outH;
            if (hasBaseTinted && tintA && tintR && tintG && tintB) {
                let btX0 = outW, btY0 = outH, btX1 = -1, btY1 = -1;
                for (let y = 0; y < outH; y++) {
                    const rOff = y * outW;
                    for (let x = 0; x < outW; x++) {
                        if (tintA[rOff + x] > 0.001) {
                            if (x < btX0)
                                btX0 = x;
                            if (x > btX1)
                                btX1 = x;
                            if (y < btY0)
                                btY0 = y;
                            if (y > btY1)
                                btY1 = y;
                        }
                    }
                }
                if (btX1 >= btX0 && btY1 >= btY0) {
                    baseTintW = btX1 - btX0 + 1;
                    baseTintH = btY1 - btY0 + 1;
                    baseTintMinGx = (gx0 - 1) + btX0;
                    baseTintMinGy = (gy0 - 1) + btY0;
                    const btTotal = baseTintW * baseTintH;
                    baseTint = (prevCache?.baseTint && prevCache.baseTint.length === btTotal * 4)
                        ? prevCache.baseTint
                        : new Float32Array(btTotal * 4);
                    for (let y = 0; y < baseTintH; y++) {
                        const sRow = (btY0 + y) * outW + btX0;
                        const dRow = y * baseTintW;
                        for (let x = 0; x < baseTintW; x++) {
                            const k = sRow + x;
                            const ta = tintA[k];
                            const bi = (dRow + x) << 2;
                            if (ta <= 0.001) {
                                baseTint[bi + 3] = 0;
                            }
                            else {
                                baseTint[bi] = tintR[k];
                                baseTint[bi + 1] = tintG[k];
                                baseTint[bi + 2] = tintB[k];
                                baseTint[bi + 3] = ta;
                            }
                        }
                    }
                }
            }
            chunk.hfCache = {
                H: cacheBuf,
                snowId: cacheIdBuf,
                finalH: null,
                carvedH: null,
                carveAcc: null,
                bermAcc: null,
                carveTint: null,
                bakedCarveIds: null,
                carveDirty: false,
                baseTint,
                baseTintMinGx,
                baseTintMinGy,
                baseTintW,
                baseTintH,
                baseMinGx: gx0 - 1,
                baseMinGy: gy0 - 1,
                baseOutW: outW,
                baseOutH: outH,
                w: fullW,
                h: fullH,
                minGx: reqMinGx,
                minGy: reqMinGy,
                maxPeakH: boxState.maxPeakH,
                maxLv,
                sBoxGx0: reqMinGx + boxState.snowBoxX0,
                sBoxGy0: reqMinGy + boxState.snowBoxY0,
                sBoxGx1: reqMinGx + boxState.snowBoxX1,
                sBoxGy1: reqMinGy + boxState.snowBoxY1
            };
            chunk.hfCacheDirtyRect = null;
            chunk.hfBaseDirtyRect = null;
            chunk.hfExtraDirtyRect = null;
        }
        else if (patchExistingCache && hfCache && pX1 >= pX0 && pY1 >= pY0) {
            if (hfCache.carvedH)
                hfCache.carveDirty = true;
            _hfPatchBaseToCache(hfCache, H, snowId, fullW, reqMinGx, reqMinGy, pX0, pY0, pX1, pY1, tintR, tintG, tintB, tintA, outW, outH, gx0 - 1, gy0 - 1, hasBaseTinted, maxLv, boxState.maxPeakH, boxState.snowBoxX0, boxState.snowBoxY0, boxState.snowBoxX1, boxState.snowBoxY1);
        }
        // 1b. Physical 3D carving in heightfield (skipped when already baked into `hfCache.carvedH`)
        const canSaveCarveAcc = Boolean(saveFinalToCache && carveList?.length && !carveFading);
        const saveAccTo = canSaveCarveAcc
            ? { carveAcc: _sfgCreate(fullW, fullH), bermAcc: _sfgCreate(fullW, fullH), carveTint: null, bakedIds: new Set() }
            : null;
        if (!carvesAlreadyBaked) {
            if (carveList && carveList.length) {
                _hfApplyCarves(carveList, fullW, fullH, outW, outH, outOff, worldX0, worldY0, hfScale, invScale, reqMinGx, reqMinGy, now, hasAnyTint, useFinalCache, hfCache, this._fading, H, H2, tierAcc, tintR, tintG, tintB, tintA, uPillow, uVeil, uCrust, dHeight, boxState, saveAccTo);
            }
            // 2 & 3. 3-tap blur + wind dunes (sastrugi)
            _hfBlurAndDunes(fullW, fullH, worldX0, worldY0, invScale, reqMinGx, reqMinGy, useFinalCache, hfCache, H, H2, uPillow, uSastrugi, boxState);
        }
        if (saveFinalToCache && chunk?.hfCache) {
            if (saveAccTo) {
                // Store `carvedH` directly and omit redundant `finalH` (saves 1.54 MB per chunk!)
                chunk.hfCache.carvedH = new Float32Array(H.subarray(0, total));
                chunk.hfCache.carveAcc = saveAccTo.carveAcc;
                chunk.hfCache.bermAcc = saveAccTo.bermAcc;
                chunk.hfCache.carveTint = saveAccTo.carveTint;
                chunk.hfCache.bakedCarveIds = saveAccTo.bakedIds;
                chunk.hfCache.carveDirty = false;
                chunk.hfCache.finalH = null;
            }
            else {
                if (carveList?.length)
                    chunk.hfCache.carveDirty = true;
                const fBuf = new Float32Array(total);
                fBuf.set(H.subarray(0, total));
                if (boxState.carveBoxX1 >= boxState.carveBoxX0 && boxState.carveBoxY1 >= boxState.carveBoxY0) {
                    const cleanPeak = _hfRestoreCleanFinalBox(chunk.hfCache.H, fullW, 0, 0, fBuf, fullW, 0, 0, H2, fullW, fullH, boxState.carveBoxX0, boxState.carveBoxY0, boxState.carveBoxX1, boxState.carveBoxY1, 0, 0, fullW - 1, fullH - 1, worldX0, worldY0, invScale, uPillow, uSastrugi);
                    if (cleanPeak > boxState.maxPeakH)
                        boxState.maxPeakH = cleanPeak;
                }
                chunk.hfCache.finalH = fBuf;
            }
            if (boxState.maxPeakH > chunk.hfCache.maxPeakH)
                chunk.hfCache.maxPeakH = boxState.maxPeakH;
            this._touchHfUse(chunk);
            this._evictHfCaches(chunk);
        }
        else if (patchExistingCache && hfCache && pX1 >= pX0 && pY1 >= pY0) {
            _hfPatchFinalToCache(hfCache, H, H2, fullW, fullH, reqMinGx, reqMinGy, pX0, pY0, pX1, pY1, boxState.carveBoxX0, boxState.carveBoxY0, boxState.carveBoxX1, boxState.carveBoxY1, worldX0, worldY0, invScale, uPillow, uSastrugi, boxState.maxPeakH);
            if (dr) {
                const reqCovX0 = Math.max(dr.x0, hfCache.minGx * invScale + 4);
                const reqCovY0 = Math.max(dr.y0, hfCache.minGy * invScale + 4);
                const reqCovX1 = Math.min(dr.x1, (hfCache.minGx + hfCache.w) * invScale - 4);
                const reqCovY1 = Math.min(dr.y1, (hfCache.minGy + hfCache.h) * invScale - 4);
                if ((reqMinGx + pX0) * invScale <= reqCovX0 && (reqMinGy + pY0) * invScale <= reqCovY0 &&
                    (reqMinGx + pX1 + 1) * invScale >= reqCovX1 && (reqMinGy + pY1 + 1) * invScale >= reqCovY1) {
                    chunk.hfCacheDirtyRect = null;
                    chunk.hfBaseDirtyRect = null;
                    chunk.hfExtraDirtyRect = null;
                }
            }
            this._touchHfUse(chunk);
        }
        // 3a. Warm blood thermal melt on 0.5x H (must run BEFORE blockMask/raymarch; runs only for melt-capable pools/splats)
        if (hasMeltBlood && meltBloodList && meltBloodList.length > 0) {
            _hfApplyBloodMelt(meltBloodList, worldX0, worldY0, hfScale, invScale, fullW, fullH, boxState.snowBoxX0, boxState.snowBoxY0, boxState.snowBoxX1, boxState.snowBoxY1, now, this._age, this._fading, H, fullW, 0, activeSnowId, idStride, idBaseOff, uGrain, uCrust, meltBlkMask, blkW, blkH);
        }
        // 4. Raymarch stride offsets + 8x8 block culling mask (lazy-scanned when `useDirtyBlocks` is true!)
        for (let k = 0; k < maxRaySteps; k++) {
            rayOff[k] = rayDyInt[k] * hStride + rayDxInt[k];
        }
        const maxPeakH = boxState.maxPeakH;
        const snowBoxX0 = boxState.snowBoxX0, snowBoxY0 = boxState.snowBoxY0;
        const snowBoxX1 = boxState.snowBoxX1, snowBoxY1 = boxState.snowBoxY1;
        const shadowReachPx = Math.ceil((maxPeakH / sunSlope) * hfScale * 0.78) + 4;
        const oyMin = Math.max(0, snowBoxY0 - 2 - outOff);
        const oxMin = Math.max(0, snowBoxX0 - 2 - outOff);
        const oyMax = Math.min(outH - 1, snowBoxY1 + shadowReachPx - outOff);
        const oxMax = Math.min(outW - 1, snowBoxX1 + shadowReachPx - outOff);
        const gpuMultFallback = Boolean(useAlbedo && !albRgb);
        _hfBuildBlockMask(renderH, hStride, hBaseOff, fullW, fullH, snowBoxX0, snowBoxY0, snowBoxX1, snowBoxY1, maxRaySteps, rayDxInt, rayDyInt, rayHStep, blockMask, blockMaxH, blockMinH, blockUpMaxH, blkW, blkH, useDirtyBlocks ? changedBlkMask : null, useDirtyBlocks ? changedBlkMaxH : null, hasMeltBlood ? meltBlkMask : null);
        let rotStrips = null;
        if (rotClip && useDirtyBlocks) {
            rotStrips = _hfExpandRotClipBlocks(rotClip, renderH, hStride, hBaseOff, fullW, fullH, snowBoxX0, snowBoxY0, snowBoxX1, snowBoxY1, worldX0, worldY0, invScale, hfScale, outOff, innerW, innerH, maxRaySteps, rayDxInt, rayDyInt, rayHStep, blockMask, blockMaxH, blockMinH, blockUpMaxH, blkW, blkH, hasMeltBlood ? meltBlkMask : null);
            if (!rotStrips.length)
                return false;
        }
        // On incremental dirty-block carves with cached tint, populate tint ONLY across `(blockMask & 12)` spans;
        // if no dirty pixel actually has tint (e.g. clean step far from an old bloody footprint), clear `hasAnyTint`
        // so the fast 2-pixel unrolled composer still runs!
        if (usedHfCache && useDirtyBlocks && carvesAlreadyBaked && hasAnyTint && tintR && tintG && tintB && tintA && hfCache) {
            let wroteAnyTint = false;
            const bRow0 = Math.max(0, outOff >> 3);
            const bRow1 = Math.min(blkH - 1, (outOff + outH - 1) >> 3);
            const bCol0 = Math.max(0, outOff >> 3);
            const bCol1 = Math.min(blkW - 1, (outOff + outW - 1) >> 3);
            const bt = hasCacheTint ? hfCache.baseTint : null;
            const btW = bt ? (hfCache.baseTintW ?? hfCache.baseOutW) : 0;
            const btH = bt ? (hfCache.baseTintH ?? hfCache.baseOutH) : 0;
            const btOffX = bt ? ((gx0 - 1) - (hfCache.baseTintMinGx ?? hfCache.baseMinGx)) : 0;
            const btOffY = bt ? ((gy0 - 1) - (hfCache.baseTintMinGy ?? hfCache.baseMinGy)) : 0;
            const ct = hfCache.carveTint || null;
            const ctTiles = ct ? ct.tiles : null;
            const ctTileW = ct ? ct.tileW : 0;
            const cW = ct ? hfCache.baseOutW : 0;
            const cH = ct ? hfCache.baseOutH : 0;
            const cOffX = ct ? ((gx0 - 1) - hfCache.baseMinGx) : 0;
            const cOffY = ct ? ((gy0 - 1) - hfCache.baseMinGy) : 0;
            for (let by = bRow0; by <= bRow1; by++) {
                const rOff = by * blkW;
                const y0 = Math.max(0, (by << 3) - outOff);
                const y1 = Math.min(outH, ((by + 1) << 3) - outOff);
                if (y1 <= y0)
                    continue;
                let bx = bCol0;
                while (bx <= bCol1) {
                    if ((blockMask[rOff + bx] & 12) === 0) {
                        bx++;
                        continue;
                    }
                    const bStart = bx;
                    while (bx <= bCol1 && (blockMask[rOff + bx] & 12) !== 0)
                        bx++;
                    const x0 = Math.max(0, (bStart << 3) - outOff);
                    const x1 = Math.min(outW, (bx << 3) - outOff);
                    if (x1 <= x0)
                        continue;
                    for (let y = y0; y < y1; y++) {
                        const dstRow = y * outW;
                        tintA.fill(0, dstRow + x0, dstRow + x1);
                        if (bt) {
                            const sy = y + btOffY;
                            if (sy >= 0 && sy < btH) {
                                const srcRow = sy * btW;
                                const sxStart = Math.max(x0, -btOffX);
                                const sxEnd = Math.min(x1, btW - btOffX);
                                for (let x = sxStart; x < sxEnd; x++) {
                                    const si = (srcRow + x + btOffX) << 2;
                                    const ta = bt[si + 3];
                                    if (ta <= 0.001)
                                        continue;
                                    const di = dstRow + x;
                                    tintR[di] = bt[si];
                                    tintG[di] = bt[si + 1];
                                    tintB[di] = bt[si + 2];
                                    tintA[di] = ta;
                                    wroteAnyTint = true;
                                }
                            }
                        }
                        if (ctTiles) {
                            const sy = y + cOffY;
                            if (sy >= 0 && sy < cH) {
                                const tRowOff = (sy >> 5) * ctTileW;
                                const localYOff = (sy & 31) << 5;
                                let x = Math.max(x0, -cOffX);
                                const sxEnd = Math.min(x1, cW - cOffX);
                                while (x < sxEnd) {
                                    const sx = x + cOffX;
                                    const tx = sx >> 5;
                                    const tile = ctTiles[tRowOff + tx];
                                    const xLim = Math.min(sxEnd, ((tx + 1) << 5) - cOffX);
                                    if (!tile) {
                                        x = xLim;
                                        continue;
                                    }
                                    for (; x < xLim; x++) {
                                        const si = (localYOff | ((x + cOffX) & 31)) << 2;
                                        const w = tile[si + 3];
                                        if (w <= 0.001)
                                            continue;
                                        const di = dstRow + x;
                                        const oldA = tintA[di];
                                        if (oldA <= 0.001) {
                                            tintR[di] = tile[si];
                                            tintG[di] = tile[si + 1];
                                            tintB[di] = tile[si + 2];
                                            tintA[di] = w;
                                        }
                                        else {
                                            const newA = oldA + w * (1 - oldA);
                                            const inv = 1 / newA;
                                            tintR[di] = (tintR[di] * oldA * (1 - w) + tile[si] * w) * inv;
                                            tintG[di] = (tintG[di] * oldA * (1 - w) + tile[si + 1] * w) * inv;
                                            tintB[di] = (tintB[di] * oldA * (1 - w) + tile[si + 2] * w) * inv;
                                            tintA[di] = newA;
                                        }
                                        wroteAnyTint = true;
                                    }
                                }
                            }
                        }
                    }
                }
            }
            if (!wroteAnyTint)
                hasAnyTint = false;
        }
        // 3b. Physical 3D blood-on-snow capillary absorption — runs AFTER blockMask so `useDirtyBlocks`
        // restricts buffer clearing & stamping strictly to dirty blocks (`blockMask & dirtyMaskBit`)!
        let hasBloodPixels = false;
        let bloodR = null;
        let bloodG = null;
        let bloodB = null;
        let bloodCore = null;
        let bloodHalo = null;
        let bloodDry = null;
        if (hasBlood && activeBlood && activeBlood.length > 0) {
            const dirtyMaskBit = hiResComposer ? 4 : 12;
            let stampBloodList = activeBlood;
            if (useDirtyBlocks) {
                const hitList = [];
                for (let i = 0; i < activeBlood.length; i++) {
                    const st = activeBlood[i];
                    const spanR = (Number(st.s) || 80) * 0.80 + 8;
                    const sbx0 = Math.max(0, Math.floor((st.x - spanR - worldX0) * hfScale) >> 3);
                    const sby0 = Math.max(0, Math.floor((st.y - spanR - worldY0) * hfScale) >> 3);
                    const sbx1 = Math.min(blkW - 1, Math.floor((st.x + spanR - worldX0) * hfScale) >> 3);
                    const sby1 = Math.min(blkH - 1, Math.floor((st.y + spanR - worldY0) * hfScale) >> 3);
                    let touches = false;
                    for (let by = sby0; by <= sby1 && !touches; by++) {
                        const rOff = by * blkW;
                        for (let bx = sbx0; bx <= sbx1; bx++) {
                            if ((blockMask[rOff + bx] & dirtyMaskBit) !== 0) {
                                touches = true;
                                break;
                            }
                        }
                    }
                    if (touches)
                        hitList.push(st);
                }
                stampBloodList = hitList.length ? hitList : null;
            }
            if (stampBloodList && stampBloodList.length > 0) {
                if (!this._hfBloodCore || this._hfBloodCore.length < bloodGridTotal) {
                    this._ensureHfBuffers(fullW, fullH, outW, outH, bodyW, bodyH, false, false, true, false, bloodGridTotal);
                }
                bloodR = this._hfBloodR;
                bloodG = this._hfBloodG;
                bloodB = this._hfBloodB;
                bloodCore = this._hfBloodCore;
                bloodHalo = this._hfBloodHalo;
                bloodDry = this._hfBloodDry;
                if (bloodCore && bloodHalo && bloodR && bloodG && bloodB && bloodDry) {
                    // Only `bloodCore` and `bloodHalo` need zeroing: `bloodR/G/B/Dry` are written directly
                    // whenever `oldMax <= 0` and are only read where `bloodCore > 0.01 || bloodHalo > 0.01`!
                    if (useDirtyBlocks) {
                        const bRow0 = Math.max(0, outOff >> 3);
                        const bRow1 = Math.min(blkH - 1, (outOff + (hiResComposer ? innerH + 1 : outH - 1)) >> 3);
                        const bCol0 = Math.max(0, outOff >> 3);
                        const bCol1 = Math.min(blkW - 1, (outOff + (hiResComposer ? innerW + 1 : outW - 1)) >> 3);
                        for (let by = bRow0; by <= bRow1; by++) {
                            const rOff = by * blkW;
                            const py0 = hiResComposer
                                ? Math.max(0, Math.floor((worldY0 + (by << 3) * invScale - bodyDrawY) * bodyScale) - 1)
                                : Math.max(0, (by << 3) - outOff);
                            const py1 = hiResComposer
                                ? Math.min(bodyH, Math.ceil((worldY0 + ((by + 1) << 3) * invScale - bodyDrawY) * bodyScale) + 1)
                                : Math.min(outH, ((by + 1) << 3) - outOff);
                            if (py1 <= py0)
                                continue;
                            let bx = bCol0;
                            while (bx <= bCol1) {
                                if ((blockMask[rOff + bx] & dirtyMaskBit) === 0) {
                                    bx++;
                                    continue;
                                }
                                const bStart = bx;
                                while (bx <= bCol1 && (blockMask[rOff + bx] & dirtyMaskBit) !== 0)
                                    bx++;
                                const px0 = hiResComposer
                                    ? Math.max(0, Math.floor((worldX0 + (bStart << 3) * invScale - bodyDrawX) * bodyScale) - 1)
                                    : Math.max(0, (bStart << 3) - outOff);
                                const px1 = hiResComposer
                                    ? Math.min(bodyW, Math.ceil((worldX0 + (bx << 3) * invScale - bodyDrawX) * bodyScale) + 1)
                                    : Math.min(outW, (bx << 3) - outOff);
                                if (px1 <= px0)
                                    continue;
                                for (let py = py0; py < py1; py++) {
                                    const s0 = py * bGridW + px0;
                                    const s1 = py * bGridW + px1;
                                    bloodCore.fill(0, s0, s1);
                                    bloodHalo.fill(0, s0, s1);
                                }
                            }
                        }
                    }
                    else {
                        bloodCore.fill(0, 0, bloodGridTotal);
                        bloodHalo.fill(0, 0, bloodGridTotal);
                    }
                    hasBloodPixels = _hfStampBlood(stampBloodList, hiResComposer, bodyScale, bodyDrawX, bodyDrawY, gx0, gy0, bGridW, bGridH, worldX0, worldY0, hfScale, invScale, hStride, hBaseOff, outOff, now, this._age, this._fading, renderH, activeSnowId, idStride, idBaseOff, useDirtyBlocks ? blockMask : null, blkW, blkH, dirtyMaskBit, uGrain, uCrust, uPowder, uVeil, bloodR, bloodG, bloodB, bloodCore, bloodHalo, bloodDry);
                }
            }
        }
        // Prepare output & shadow ImageData buffers — zero ONLY dirty `(blockMask & 12)` spans when `useDirtyBlocks`!
        // Keep `willReadFrequently: true` on CPU-populated ImageData scratch canvases so `putImageData` never stalls
        // the active PIXI/WebGL GPU command queue in Chromium!
        const outCtx = this._hfOutCanvas.getContext('2d', { willReadFrequently: true });
        const outCvW = this._hfOutCanvas.width, outCvH = this._hfOutCanvas.height;
        let outImg = this._hfOutImg;
        if (!outImg || outImg.width !== outCvW || outImg.height !== outCvH) {
            outImg = outCtx.createImageData(outCvW, outCvH);
            this._hfOutImg = outImg;
            this._hfOutU32 = outImg.data?.buffer ? new Uint32Array(outImg.data.buffer, outImg.data.byteOffset, outImg.data.byteLength >>> 2) : null;
        }
        const outData = outImg.data;
        const outStride = outImg.width;
        const outU32 = this._hfOutU32;
        const outRowBytes = outW << 2;
        const shCtx = this._hfShadowCanvas.getContext('2d', { willReadFrequently: true });
        const shCvW = this._hfShadowCanvas.width, shCvH = this._hfShadowCanvas.height;
        let shImg = this._hfShadowImg;
        if (!shImg || shImg.width !== shCvW || shImg.height !== shCvH) {
            shImg = shCtx.createImageData(shCvW, shCvH);
            this._hfShadowImg = shImg;
            this._hfShadowU32 = shImg.data?.buffer ? new Uint32Array(shImg.data.buffer, shImg.data.byteOffset, shImg.data.byteLength >>> 2) : null;
        }
        const shData = shImg.data;
        const shStride = shImg.width;
        const shU32 = this._hfShadowU32;
        if (useDirtyBlocks) {
            const bRow0 = Math.max(0, outOff >> 3);
            const bRow1 = Math.min(blkH - 1, (outOff + outH - 1) >> 3);
            const bCol0 = Math.max(0, outOff >> 3);
            const bCol1 = Math.min(blkW - 1, (outOff + outW - 1) >> 3);
            for (let by = bRow0; by <= bRow1; by++) {
                const rOff = by * blkW;
                const y0 = Math.max(0, (by << 3) - outOff);
                const y1 = Math.min(outH, ((by + 1) << 3) - outOff);
                if (y1 <= y0)
                    continue;
                let bx = bCol0;
                while (bx <= bCol1) {
                    if ((blockMask[rOff + bx] & 12) === 0) {
                        bx++;
                        continue;
                    }
                    const bStart = bx;
                    while (bx <= bCol1 && (blockMask[rOff + bx] & 12) !== 0)
                        bx++;
                    const x0 = Math.max(0, (bStart << 3) - outOff);
                    const x1 = Math.min(outW, (bx << 3) - outOff);
                    if (x1 <= x0)
                        continue;
                    if (outU32 && shU32) {
                        for (let y = y0; y < y1; y++) {
                            const rsO = y * outStride;
                            outU32.fill(0, rsO + x0, rsO + x1);
                            const rsS = y * shStride;
                            shU32.fill(0, rsS + x0, rsS + x1);
                        }
                    }
                    else {
                        for (let y = y0; y < y1; y++) {
                            const rsO = y * outStride;
                            outData.fill(0, (rsO + x0) << 2, (rsO + x1) << 2);
                            const rsS = y * shStride;
                            shData.fill(0, (rsS + x0) << 2, (rsS + x1) << 2);
                        }
                    }
                }
            }
        }
        else {
            if (outU32) {
                for (let y = 0; y < outH; y++) {
                    const rs = y * outStride;
                    outU32.fill(0, rs, rs + outW);
                }
            }
            else {
                for (let y = 0; y < outH; y++) {
                    const rs = (y * outStride) << 2;
                    outData.fill(0, rs, rs + outRowBytes);
                }
            }
            if (shU32) {
                for (let y = 0; y < outH; y++) {
                    const rs = y * shStride;
                    shU32.fill(0, rs, rs + outW);
                }
            }
            else {
                for (let y = 0; y < outH; y++) {
                    const rs = (y * shStride) << 2;
                    shData.fill(0, rs, rs + outRowBytes);
                }
            }
        }
        let maskImg = null;
        let maskOut = null;
        let maskStride = 0;
        if (mctx) {
            const mkCtx = this._hfMaskCanvas.getContext('2d', { willReadFrequently: true });
            const mkCvW = this._hfMaskCanvas.width, mkCvH = this._hfMaskCanvas.height;
            maskImg = this._hfMaskImg;
            if (!maskImg || maskImg.width !== mkCvW || maskImg.height !== mkCvH) {
                maskImg = mkCtx.createImageData(mkCvW, mkCvH);
                this._hfMaskImg = maskImg;
            }
            maskOut = maskImg.data;
            maskStride = maskImg.width;
            for (let y = 0; y < outH; y++) {
                const rs = (y * maskStride) << 2;
                maskOut.fill(0, rs, rs + outRowBytes);
            }
        }
        const hasGroundShadow = (hiResComposer && !maskOut && _IS_LITTLE_ENDIAN && outU32 && shU32)
            ? _hfShadeAndRaymarchHiRes(renderH, hStride, hBaseOff, blockMask, blockUpMaxH, useDirtyBlocks, blkW, blkH, outOff, oyMin, oyMax, oxMin, oxMax, snowBoxX0 - 2, snowBoxY0 - 2, snowBoxX1 + 2, snowBoxY1 + 2, worldX0, worldY0, hfScale, invScale, maxRaySteps, rayDxInt, rayDyInt, rayOff, rayHStep, rayInvPen, rayFade, outU32, outStride, shU32, shStride, uPillow, uSastrugi, uPowder, uVeil, uCrust)
            : _hfShadeAndRaymarch(renderH, hStride, hBaseOff, blockMask, blockUpMaxH, useDirtyBlocks, blkW, blkH, outW, outH, outOff, oyMin, oyMax, oxMin, oxMax, snowBoxX0 - 2, snowBoxY0 - 2, snowBoxX1 + 2, snowBoxY1 + 2, worldX0, worldY0, hfScale, invScale, maxPeakH, maxRaySteps, rayDxInt, rayDyInt, rayOff, rayHStep, rayInvPen, rayFade, hiResComposer, gpuMultFallback, albRgb, albSize, albMask, albShift, invAlbPeriod, hasAnyTint, tintR, tintG, tintB, tintA, hasBloodPixels, bloodR, bloodG, bloodB, bloodCore, bloodHalo, bloodDry, maskOut, maskBuf, maskStride, outData, outU32, outStride, shData, shU32, shStride, uPillow, uSastrugi, uPowder, uVeil, uCrust, uGrain, uSparkle);
        // When `deferClear` is active (pure incremental snow carve), clip & clear strictly to
        // merged horizontal spans of `(blockMask & 4) !== 0` blocks so untouched canvas pixels stay intact!
        let dirtyClipApplied = false;
        let dWx0 = drawX, dWy0 = drawY, dWx1 = drawX + drawW, dWy1 = drawY + drawH;
        const blitUnderlay = (wx0, wy0, wx1, wy1) => {
            if (isWorldChunk && chunk?.hfUnderlayValid && chunk.hfUnderlay) {
                const ucv = chunk.hfUnderlay;
                const ux0 = Math.max(0, Math.floor((wx0 - chunkOx) * this.scale));
                const uy0 = Math.max(0, Math.floor((wy0 - chunkOy) * this.scale));
                const ux1 = Math.min(ucv.width, Math.ceil((wx1 - chunkOx) * this.scale));
                const uy1 = Math.min(ucv.height, Math.ceil((wy1 - chunkOy) * this.scale));
                const uw = ux1 - ux0, uh = uy1 - uy0;
                if (uw > 0 && uh > 0) {
                    ctx.save();
                    ctx.setTransform(1, 0, 0, 1, 0, 0);
                    ctx.globalCompositeOperation = 'source-over';
                    ctx.globalAlpha = 1;
                    ctx.drawImage(ucv, ux0, uy0, uw, uh, ux0, uy0, uw, uh);
                    ctx.restore();
                }
            }
            else if (drawUnderlayInClip) {
                drawUnderlayInClip(wx0, wy0, wx1, wy1);
            }
        };
        if (deferClear) {
            if (useDirtyBlocks) {
                ctx.save();
                let spanCount = 0;
                let minWx = Infinity, minWy = Infinity, maxWx = -Infinity, maxWy = -Infinity;
                const bRowStart = Math.max(0, outOff >> 3);
                const bRowEnd = Math.min(blkH - 1, (outOff + innerH + 1) >> 3);
                const bColStart = Math.max(0, outOff >> 3);
                const bColEnd = Math.min(blkW - 1, (outOff + innerW + 1) >> 3);
                if (rotClip && rotStrips) {
                    for (let by = bRowStart; by <= bRowEnd; by++) {
                        const rowOff = by * blkW;
                        const wy0 = Math.max(drawY, worldY0 + (by << 3) * invScale);
                        const wy1 = Math.min(drawY + drawH, worldY0 + ((by + 1) << 3) * invScale);
                        if (!(wy1 > wy0))
                            continue;
                        for (let bx = bColStart; bx <= bColEnd; bx++) {
                            if ((blockMask[rowOff + bx] & 4) === 0)
                                continue;
                            const wx0 = Math.max(drawX, worldX0 + (bx << 3) * invScale);
                            const wx1 = Math.min(drawX + drawW, worldX0 + ((bx + 1) << 3) * invScale);
                            if (wx1 > wx0) {
                                if (wx0 < minWx)
                                    minWx = wx0;
                                if (wy0 < minWy)
                                    minWy = wy0;
                                if (wx1 > maxWx)
                                    maxWx = wx1;
                                if (wy1 > maxWy)
                                    maxWy = wy1;
                                spanCount++;
                            }
                        }
                    }
                    if (spanCount === 0) {
                        ctx.restore();
                        return false;
                    }
                    dWx0 = minWx;
                    dWy0 = minWy;
                    dWx1 = maxWx;
                    dWy1 = maxWy;
                    let allDirtyOpaqueSnow = Boolean(hiResComposer && albRgb && !hasGroundShadow && !mctx && !afterDrawInClip &&
                        bodyDrawX === drawX && bodyDrawY === drawY);
                    if (allDirtyOpaqueSnow) {
                        const cRow0 = Math.max(0, bRowStart - 1);
                        const cRow1 = Math.min(blkH - 1, bRowEnd + 1);
                        const cCol0 = Math.max(0, bColStart - 1);
                        const cCol1 = Math.min(blkW - 1, bColEnd + 1);
                        for (let by = cRow0; by <= cRow1 && allDirtyOpaqueSnow; by++) {
                            const rowOff = by * blkW;
                            for (let bx = cCol0; bx <= cCol1; bx++) {
                                const idx = rowOff + bx;
                                if ((blockMask[idx] & 12) !== 0 && blockMinH[idx] < 0.72) {
                                    allDirtyOpaqueSnow = false;
                                    break;
                                }
                            }
                        }
                    }
                    // Clip strictly in integer canvas-space (identity transform) so rotated tile overlays
                    // have ZERO diagonal clip-edge antialiasing seams!
                    ctx.setTransform(1, 0, 0, 1, 0, 0);
                    ctx.beginPath();
                    for (let i = 0; i < rotStrips.length; i++) {
                        const stp = rotStrips[i];
                        ctx.rect(stp.x0, stp.y0, stp.x1 - stp.x0, stp.y1 - stp.y0);
                    }
                    ctx.clip();
                    if (!allDirtyOpaqueSnow) {
                        for (let i = 0; i < rotStrips.length; i++) {
                            const stp = rotStrips[i];
                            ctx.clearRect(stp.x0, stp.y0, stp.x1 - stp.x0, stp.y1 - stp.y0);
                        }
                    }
                    const { cos, sin, fk, px0, py0, lx0, ly0 } = rotClip;
                    ctx.setTransform(cos * fk, -sin * fk, sin * fk, cos * fk, fk * (-cos * px0 - sin * py0 - lx0), fk * (sin * px0 - cos * py0 - ly0));
                    if (!allDirtyOpaqueSnow) {
                        blitUnderlay(dWx0, dWy0, dWx1, dWy1);
                    }
                    dirtyClipApplied = true;
                }
                else {
                    ctx.beginPath();
                    for (let by = bRowStart; by <= bRowEnd; by++) {
                        const rowOff = by * blkW;
                        const wy0 = Math.max(drawY, worldY0 + (by << 3) * invScale);
                        const wy1 = Math.min(drawY + drawH, worldY0 + ((by + 1) << 3) * invScale);
                        if (!(wy1 > wy0))
                            continue;
                        let bx = bColStart;
                        while (bx <= bColEnd) {
                            if ((blockMask[rowOff + bx] & 4) === 0) {
                                bx++;
                                continue;
                            }
                            const spanStart = bx;
                            while (bx <= bColEnd && (blockMask[rowOff + bx] & 4) !== 0)
                                bx++;
                            const wx0 = Math.max(drawX, worldX0 + (spanStart << 3) * invScale);
                            const wx1 = Math.min(drawX + drawW, worldX0 + (bx << 3) * invScale);
                            if (wx1 > wx0) {
                                ctx.rect(wx0, wy0, wx1 - wx0, wy1 - wy0);
                                if (wx0 < minWx)
                                    minWx = wx0;
                                if (wy0 < minWy)
                                    minWy = wy0;
                                if (wx1 > maxWx)
                                    maxWx = wx1;
                                if (wy1 > maxWy)
                                    maxWy = wy1;
                                spanCount++;
                            }
                        }
                    }
                    if (spanCount === 0) {
                        ctx.restore();
                        return false;
                    }
                    dWx0 = minWx;
                    dWy0 = minWy;
                    dWx1 = maxWx;
                    dWy1 = maxWy;
                    // When every dirty + halo block (`blockMask & 12`) has `blockMinH >= 0.72` (100% opaque snow,
                    // `edgeA = 1`, `ab = 255`), `bodyCanvas` overwrites every pixel inside `ctx.clip()` with alpha=255:
                    // skipping `clearRect` + `blitUnderlay` eliminates 100+ buried blood/L1 `drawImage` calls (bit-exact!).
                    let allDirtyOpaqueSnow = Boolean(hiResComposer && albRgb && !hasGroundShadow && !mctx && !afterDrawInClip &&
                        bodyDrawX === drawX && bodyDrawY === drawY);
                    if (allDirtyOpaqueSnow) {
                        const cRow0 = Math.max(0, bRowStart - 1);
                        const cRow1 = Math.min(blkH - 1, bRowEnd + 1);
                        const cCol0 = Math.max(0, bColStart - 1);
                        const cCol1 = Math.min(blkW - 1, bColEnd + 1);
                        for (let by = cRow0; by <= cRow1 && allDirtyOpaqueSnow; by++) {
                            const rowOff = by * blkW;
                            for (let bx = cCol0; bx <= cCol1; bx++) {
                                const idx = rowOff + bx;
                                if ((blockMask[idx] & 12) !== 0 && blockMinH[idx] < 0.72) {
                                    allDirtyOpaqueSnow = false;
                                    break;
                                }
                            }
                        }
                    }
                    ctx.clip();
                    if (!allDirtyOpaqueSnow) {
                        ctx.clearRect(dWx0, dWy0, dWx1 - dWx0, dWy1 - dWy0);
                        blitUnderlay(dWx0, dWy0, dWx1, dWy1);
                    }
                    dirtyClipApplied = true;
                }
            }
            else {
                ctx.clearRect(drawX, drawY, drawW, drawH);
                blitUnderlay(drawX, drawY, drawX + drawW, drawY + drawH);
            }
        }
        // 5a. Composite smooth cast shadows onto ground FIRST
        if (hasGroundShadow) {
            shCtx.setTransform(1, 0, 0, 1, 0, 0);
            if (dirtyClipApplied) {
                const cx0 = Math.max(1, Math.floor((dWx0 - drawX) * hfScale));
                const cy0 = Math.max(1, Math.floor((dWy0 - drawY) * hfScale));
                const cx1 = Math.min(innerW + 1, Math.ceil((dWx1 - drawX) * hfScale) + 2);
                const cy1 = Math.min(innerH + 1, Math.ceil((dWy1 - drawY) * hfScale) + 2);
                if (cx1 > cx0 && cy1 > cy0) {
                    const sx0 = Math.max(0, cx0 - 1);
                    const sy0 = Math.max(0, cy0 - 1);
                    const sx1 = Math.min(outW, cx1 + 1);
                    const sy1 = Math.min(outH, cy1 + 1);
                    const copyW = sx1 - sx0, copyH = sy1 - sy0;
                    if (!rotClip && copyW * copyH <= 768 * 768) {
                        this._blitDirtySubrect('_hfDirtyAuxSlot', ctx, shU32, shData, shStride, sx0, sy0, copyW, copyH, false, drawX + (sx0 - 1) * invScale, drawY + (sy0 - 1) * invScale, copyW * invScale, copyH * invScale);
                    }
                    else {
                        shCtx.putImageData(shImg, 0, 0, sx0, sy0, copyW, copyH);
                        ctx.save();
                        ctx.globalCompositeOperation = 'source-over';
                        ctx.globalAlpha = 1;
                        if (rotClip) {
                            ctx.drawImage(this._hfShadowCanvas, 1, 1, innerW, innerH, drawX, drawY, drawW, drawH);
                        }
                        else {
                            ctx.drawImage(this._hfShadowCanvas, cx0, cy0, cx1 - cx0, cy1 - cy0, drawX + (cx0 - 1) * invScale, drawY + (cy0 - 1) * invScale, (cx1 - cx0) * invScale, (cy1 - cy0) * invScale);
                        }
                        ctx.restore();
                    }
                }
            }
            else {
                shCtx.putImageData(shImg, 0, 0, 0, 0, outW, outH);
                ctx.save();
                ctx.globalCompositeOperation = 'source-over';
                ctx.globalAlpha = 1;
                ctx.drawImage(this._hfShadowCanvas, 1, 1, innerW, innerH, drawX, drawY, drawW, drawH);
                ctx.restore();
            }
        }
        // 5b. Composite 3D snow body + FA hand-painted snow albedo
        if (hiResComposer && albRgb) {
            const bctx = this._hfBodyCanvas.getContext('2d', { willReadFrequently: true });
            const bodyCvW = this._hfBodyCanvas.width, bodyCvH = this._hfBodyCanvas.height;
            let bodyImg = this._hfBodyImg;
            if (!bodyImg || bodyImg.width !== bodyCvW || bodyImg.height !== bodyCvH) {
                bodyImg = bctx.createImageData(bodyCvW, bodyCvH);
                this._hfBodyImg = bodyImg;
                this._hfBodyU32 = bodyImg.data?.buffer ? new Uint32Array(bodyImg.data.buffer, bodyImg.data.byteOffset, bodyImg.data.byteLength >>> 2) : null;
            }
            const putH = _hfComposeHiRes(renderH, hStride, hBaseOff, blockMask, useDirtyBlocks, blkW, outData, outU32, outStride, outW, outH, outOff, bodyImg.data, this._hfBodyU32, bodyImg.width, bodyW, bodyH, bodyScale, bodyDrawX, bodyDrawY, drawX, drawY, hfScale, snowBoxX0, snowBoxY0, snowBoxX1, snowBoxY1, padNW, invScale, albRgb, albSize, albMask, albShift, invAlbPeriod, hasAnyTint, tintR, tintG, tintB, tintA, hasBloodPixels, bloodR, bloodG, bloodB, bloodCore, bloodHalo, bloodDry, uPillow, uSastrugi, uPowder, uVeil, uCrust, uGrain, uSparkle);
            if (putH > 0) {
                bctx.setTransform(1, 0, 0, 1, 0, 0);
                if (dirtyClipApplied) {
                    const sbPx0 = Math.max(0, Math.floor((drawX - bodyDrawX + (snowBoxX0 - 2 - padNW) * invScale) * bodyScale));
                    const sbPy0 = Math.max(0, Math.floor((drawY - bodyDrawY + (snowBoxY0 - 2 - padNW) * invScale) * bodyScale));
                    const sbPx1 = Math.min(bodyW, Math.ceil((drawX - bodyDrawX + (snowBoxX1 + 2 - padNW) * invScale) * bodyScale) + 1);
                    const px0 = Math.max(sbPx0, Math.floor((dWx0 - bodyDrawX) * bodyScale));
                    const py0 = Math.max(sbPy0, Math.floor((dWy0 - bodyDrawY) * bodyScale));
                    const px1 = Math.min(sbPx1, Math.ceil((dWx1 - bodyDrawX) * bodyScale));
                    const py1 = Math.min(putH, Math.ceil((dWy1 - bodyDrawY) * bodyScale));
                    if (px1 > px0 && py1 > py0) {
                        const pPutX0 = Math.max(sbPx0, px0 - 1);
                        const pPutY0 = Math.max(sbPy0, py0 - 1);
                        const pPutX1 = Math.min(sbPx1, px1 + 1);
                        const pPutY1 = Math.min(putH, py1 + 1);
                        const copyW = pPutX1 - pPutX0, copyH = pPutY1 - pPutY0;
                        if (!rotClip && copyW * copyH <= 768 * 768) {
                            // Fast path for axis-aligned chunks/overlays: blit via exact-sized scratch tile (zero 4 MB GPU upload!)
                            this._blitDirtySubrect('_hfDirtyBodySlot', ctx, this._hfBodyU32, bodyImg.data, bodyImg.width, pPutX0, pPutY0, copyW, copyH, true, bodyDrawX + (pPutX0 - 1) / bodyScale, bodyDrawY + (pPutY0 - 1) / bodyScale, (copyW + 2) / bodyScale, (copyH + 2) / bodyScale);
                        }
                        else {
                            if (rotClip) {
                                const rX0 = Math.max(0, Math.floor((dWx0 - bodyDrawX) * bodyScale) - 2);
                                const rY0 = Math.max(0, Math.floor((dWy0 - bodyDrawY) * bodyScale) - 2);
                                const rX1 = Math.min(bodyCvW, Math.ceil((dWx1 - bodyDrawX) * bodyScale) + 2);
                                const rY1 = Math.min(bodyCvH, Math.ceil((dWy1 - bodyDrawY) * bodyScale) + 2);
                                if (rX1 > rX0 && rY1 > rY0) {
                                    if (rX0 < pPutX0)
                                        bctx.clearRect(rX0, rY0, pPutX0 - rX0, rY1 - rY0);
                                    if (rX1 > pPutX1)
                                        bctx.clearRect(pPutX1, rY0, rX1 - pPutX1, rY1 - rY0);
                                    if (rY0 < pPutY0)
                                        bctx.clearRect(pPutX0, rY0, pPutX1 - pPutX0, pPutY0 - rY0);
                                    if (rY1 > pPutY1)
                                        bctx.clearRect(pPutX0, pPutY1, pPutX1 - pPutX0, rY1 - pPutY1);
                                }
                            }
                            else {
                                if (pPutY0 > 0 && pPutY0 === sbPy0)
                                    bctx.clearRect(Math.max(0, pPutX0 - 1), pPutY0 - 1, Math.min(bodyCvW, pPutX1 + 1) - Math.max(0, pPutX0 - 1), 1);
                                if (pPutY1 === putH && putH < bodyCvH)
                                    bctx.clearRect(Math.max(0, pPutX0 - 1), putH, Math.min(bodyCvW, pPutX1 + 1) - Math.max(0, pPutX0 - 1), 1);
                                if (pPutX0 > 0 && pPutX0 === sbPx0)
                                    bctx.clearRect(pPutX0 - 1, pPutY0, 1, pPutY1 - pPutY0);
                                if (pPutX1 === sbPx1 && sbPx1 < bodyCvW)
                                    bctx.clearRect(sbPx1, pPutY0, 1, pPutY1 - pPutY0);
                            }
                            bctx.putImageData(bodyImg, 0, 0, pPutX0, pPutY0, copyW, copyH);
                            ctx.save();
                            ctx.globalCompositeOperation = 'source-over';
                            ctx.globalAlpha = 1;
                            if (rotClip) {
                                ctx.drawImage(this._hfBodyCanvas, 0, 0, bodyW, putH, bodyDrawX, bodyDrawY, bodyDrawW, putH === bodyH ? bodyDrawH : putH / bodyScale);
                            }
                            else {
                                ctx.drawImage(this._hfBodyCanvas, px0, py0, px1 - px0, py1 - py0, bodyDrawX + px0 / bodyScale, bodyDrawY + py0 / bodyScale, (px1 - px0) / bodyScale, (py1 - py0) / bodyScale);
                            }
                            ctx.restore();
                        }
                    }
                }
                else {
                    bctx.putImageData(bodyImg, 0, 0, 0, 0, bodyW, putH);
                    // Clear 1px right/bottom guard border on reused scratch canvas so non-axis-aligned
                    // `drawImage` (e.g. rotated tiles) never bilinearly samples stale snow from a larger bake!
                    if (putH < bodyCvH)
                        bctx.clearRect(0, putH, Math.min(bodyCvW, bodyW + 1), 1);
                    if (bodyW < bodyCvW)
                        bctx.clearRect(bodyW, 0, 1, Math.min(bodyCvH, putH + 1));
                    ctx.save();
                    ctx.globalCompositeOperation = 'source-over';
                    ctx.globalAlpha = 1;
                    ctx.drawImage(this._hfBodyCanvas, 0, 0, bodyW, putH, bodyDrawX, bodyDrawY, bodyDrawW, putH === bodyH ? bodyDrawH : putH / bodyScale);
                    ctx.restore();
                }
            }
        }
        else {
            outCtx.setTransform(1, 0, 0, 1, 0, 0);
            if (dirtyClipApplied && albRgb) {
                const cx0 = Math.max(1, Math.floor((dWx0 - drawX) * hfScale));
                const cy0 = Math.max(1, Math.floor((dWy0 - drawY) * hfScale));
                const cx1 = Math.min(innerW + 1, Math.ceil((dWx1 - drawX) * hfScale) + 2);
                const cy1 = Math.min(innerH + 1, Math.ceil((dWy1 - drawY) * hfScale) + 2);
                if (cx1 > cx0 && cy1 > cy0) {
                    const sx0 = Math.max(0, cx0 - 1);
                    const sy0 = Math.max(0, cy0 - 1);
                    const sx1 = Math.min(outW, cx1 + 1);
                    const sy1 = Math.min(outH, cy1 + 1);
                    const copyW = sx1 - sx0, copyH = sy1 - sy0;
                    if (!rotClip && copyW * copyH <= 768 * 768) {
                        this._blitDirtySubrect('_hfDirtyBodySlot', ctx, outU32, outData, outStride, sx0, sy0, copyW, copyH, false, drawX + (sx0 - 1) * invScale, drawY + (sy0 - 1) * invScale, copyW * invScale, copyH * invScale);
                    }
                    else {
                        outCtx.putImageData(outImg, 0, 0, sx0, sy0, copyW, copyH);
                        ctx.save();
                        ctx.globalCompositeOperation = 'source-over';
                        ctx.globalAlpha = 1;
                        ctx.drawImage(this._hfOutCanvas, 1, 1, innerW, innerH, drawX, drawY, drawW, drawH);
                        ctx.restore();
                    }
                }
            }
            else {
                if (dirtyClipApplied) {
                    const sx0 = Math.max(0, Math.floor((dWx0 - drawX) * hfScale) - 1);
                    const sy0 = Math.max(0, Math.floor((dWy0 - drawY) * hfScale) - 1);
                    const sx1 = Math.min(outW, Math.ceil((dWx1 - drawX) * hfScale) + 3);
                    const sy1 = Math.min(outH, Math.ceil((dWy1 - drawY) * hfScale) + 3);
                    if (sx1 > sx0 && sy1 > sy0)
                        outCtx.putImageData(outImg, 0, 0, sx0, sy0, sx1 - sx0, sy1 - sy0);
                }
                else {
                    outCtx.putImageData(outImg, 0, 0, 0, 0, outW, outH);
                }
                if (albRgb) {
                    ctx.save();
                    ctx.globalCompositeOperation = 'source-over';
                    ctx.globalAlpha = 1;
                    ctx.drawImage(this._hfOutCanvas, 1, 1, innerW, innerH, drawX, drawY, drawW, drawH);
                    ctx.restore();
                }
                else {
                    const bctx = this._hfBodyCanvas.getContext('2d', { willReadFrequently: true });
                    const albedoPat = (bctx && useAlbedo) ? BloodAtlas.snowAlbedoPattern(bctx) : null;
                    const dstX = hasCustomBodyRect ? (drawX - bodyDrawX) * bodyScale : 0;
                    const dstY = hasCustomBodyRect ? (drawY - bodyDrawY) * bodyScale : 0;
                    const dstW = hasCustomBodyRect ? drawW * bodyScale : bodyW;
                    const dstH = hasCustomBodyRect ? drawH * bodyScale : bodyH;
                    if (bctx && albedoPat) {
                        bctx.setTransform(1, 0, 0, 1, 0, 0);
                        bctx.globalCompositeOperation = 'source-over';
                        bctx.globalAlpha = 1;
                        bctx.clearRect(0, 0, bodyW, bodyH);
                        bctx.save();
                        bctx.setTransform(bodyScale, 0, 0, bodyScale, -bodyDrawX * bodyScale, -bodyDrawY * bodyScale);
                        bctx.fillStyle = albedoPat;
                        bctx.fillRect(bodyDrawX, bodyDrawY, bodyDrawW, bodyDrawH);
                        bctx.restore();
                        bctx.globalCompositeOperation = 'multiply';
                        bctx.globalAlpha = 1;
                        bctx.drawImage(this._hfOutCanvas, 1, 1, innerW, innerH, dstX, dstY, dstW, dstH);
                        bctx.globalCompositeOperation = 'destination-in';
                        bctx.globalAlpha = 1;
                        bctx.drawImage(this._hfOutCanvas, 1, 1, innerW, innerH, dstX, dstY, dstW, dstH);
                        bctx.globalCompositeOperation = 'source-over';
                        ctx.save();
                        ctx.globalCompositeOperation = 'source-over';
                        ctx.globalAlpha = 1;
                        ctx.drawImage(this._hfBodyCanvas, 0, 0, bodyW, bodyH, bodyDrawX, bodyDrawY, bodyDrawW, bodyDrawH);
                        ctx.restore();
                    }
                    else {
                        const snowPat = bctx ? BloodAtlas.snowWorldPattern(bctx) : null;
                        if (bctx && snowPat) {
                            bctx.setTransform(1, 0, 0, 1, 0, 0);
                            bctx.globalCompositeOperation = 'source-over';
                            bctx.globalAlpha = 1;
                            bctx.clearRect(0, 0, bodyW, bodyH);
                            bctx.drawImage(this._hfOutCanvas, 1, 1, innerW, innerH, dstX, dstY, dstW, dstH);
                            bctx.save();
                            bctx.setTransform(bodyScale, 0, 0, bodyScale, -bodyDrawX * bodyScale, -bodyDrawY * bodyScale);
                            bctx.globalCompositeOperation = 'source-atop';
                            bctx.globalAlpha = 0.92;
                            bctx.fillStyle = snowPat;
                            bctx.fillRect(bodyDrawX, bodyDrawY, bodyDrawW, bodyDrawH);
                            bctx.restore();
                            ctx.save();
                            ctx.globalCompositeOperation = 'source-over';
                            ctx.globalAlpha = 1;
                            ctx.drawImage(this._hfBodyCanvas, 0, 0, bodyW, bodyH, bodyDrawX, bodyDrawY, bodyDrawW, bodyDrawH);
                            ctx.restore();
                        }
                        else {
                            ctx.save();
                            ctx.globalCompositeOperation = 'source-over';
                            ctx.globalAlpha = 1;
                            ctx.drawImage(this._hfOutCanvas, 1, 1, innerW, innerH, drawX, drawY, drawW, drawH);
                            ctx.restore();
                        }
                    }
                }
            }
        }
        if (afterDrawInClip)
            afterDrawInClip();
        if (dirtyClipApplied)
            ctx.restore();
        if (mctx && maskImg) {
            const mkCtx = this._hfMaskCanvas.getContext('2d', { willReadFrequently: true });
            mkCtx.setTransform(1, 0, 0, 1, 0, 0);
            mkCtx.putImageData(maskImg, 0, 0, 0, 0, outW, outH);
            mctx.save();
            mctx.globalCompositeOperation = 'source-over';
            mctx.globalAlpha = 1;
            mctx.drawImage(this._hfMaskCanvas, 1, 1, innerW, innerH, drawX, drawY, drawW, drawH);
            mctx.restore();
        }
        return true;
    }
    _maxFrameUploads() {
        return _isNativeCanvas2D() ? (this.scale >= 0.75 ? 1 : 2) : Infinity;
    }
    _schedulePendingUpload(nextFrame = false) {
        if (this._uploadScheduled || this._uploadRafId || this._destroyed || !this._pendingUploads.size)
            return;
        if (nextFrame && typeof requestAnimationFrame === 'function' && typeof canvas?.app?.ticker?.lastTime === 'number') {
            this._uploadRafId = requestAnimationFrame(() => {
                this._uploadRafId = 0;
                if (!this._destroyed && this._pendingUploads.size)
                    this._schedulePendingUpload(false);
            });
            return;
        }
        this._uploadScheduled = true;
        try {
            if (canvas?.app?.ticker?.addOnce) {
                canvas.app.ticker.addOnce(this._flushPendingUploadsOnce);
                return;
            }
        }
        catch { /* fallback below */ }
        setTimeout(this._flushPendingUploadsOnce, 16);
    }
    _drainPendingUploads() {
        this._uploadScheduled = false;
        if (this._destroyed || !this._pendingUploads.size)
            return;
        const now = performance.now();
        const limit = this._maxFrameUploads();
        let done = 0;
        let minWait = Infinity;
        for (const target of [...this._pendingUploads]) {
            if (!target?.tex || !target.texDirty) {
                this._pendingUploads.delete(target);
                continue;
            }
            const minMs = target._isOverlay ? OVERLAY_UPLOAD_MS : CHUNK_UPLOAD_MS;
            const elapsed = now - (target.lastUpload ?? -1e9);
            if (elapsed >= minMs) {
                if (done >= limit) {
                    minWait = 0;
                    break;
                }
                clearTimeout(target.uploadTimer);
                target.uploadTimer = null;
                this._flushTargetUpload(target);
                target.lastUpload = now;
                target.texDirty = false;
                this._pendingUploads.delete(target);
                done++;
            }
            else {
                const wait = minMs - elapsed;
                if (wait < minWait)
                    minWait = wait;
            }
        }
        if (this._pendingUploads.size) {
            if (minWait <= 0) {
                this._schedulePendingUpload(true);
            }
            else {
                setTimeout(() => this._schedulePendingUpload(false), Math.max(1, Math.ceil(minWait) + 1));
            }
        }
    }
    _recordUploadRect(target, rect) {
        if (!target)
            return;
        if (!rect) {
            target.uploadFull = true;
            target.uploadRect = null;
            return;
        }
        if (target.uploadFull)
            return;
        const cur = target.uploadRect;
        if (cur) {
            if (rect.x0 < cur.x0)
                cur.x0 = rect.x0;
            if (rect.y0 < cur.y0)
                cur.y0 = rect.y0;
            if (rect.x1 > cur.x1)
                cur.x1 = rect.x1;
            if (rect.y1 > cur.y1)
                cur.y1 = rect.y1;
        }
        else {
            target.uploadRect = { x0: rect.x0, y0: rect.y0, x1: rect.x1, y1: rect.y1 };
        }
    }
    _flushTargetUpload(target) {
        if (!target?.tex)
            return;
        const useRect = !target.uploadFull && target.uploadRect ? target.uploadRect : null;
        target.uploadFull = false;
        target.uploadRect = null;
        this._updateTex(target.tex, target.canvas, useRect);
    }
    _uploadChunkTex(chunk, throttle = false, rect = null) {
        if (!chunk?.tex)
            return;
        this._recordUploadRect(chunk, rect);
        if (!throttle) {
            clearTimeout(chunk.uploadTimer);
            chunk.uploadTimer = null;
            this._pendingUploads.delete(chunk);
            this._flushTargetUpload(chunk);
            chunk.lastUpload = performance.now();
            chunk.texDirty = false;
            this._frameUploads++;
            return;
        }
        const now = performance.now();
        const elapsed = now - (chunk.lastUpload ?? -1e9);
        if (elapsed >= CHUNK_UPLOAD_MS && this._frameUploads < this._maxFrameUploads()) {
            clearTimeout(chunk.uploadTimer);
            chunk.uploadTimer = null;
            this._pendingUploads.delete(chunk);
            this._flushTargetUpload(chunk);
            chunk.lastUpload = now;
            chunk.texDirty = false;
            this._frameUploads++;
        }
        else {
            chunk.texDirty = true;
            this._pendingUploads.add(chunk);
            if (elapsed >= CHUNK_UPLOAD_MS) {
                this._schedulePendingUpload(true);
            }
            else if (!chunk.uploadTimer) {
                chunk.uploadTimer = setTimeout(() => {
                    chunk.uploadTimer = null;
                    if (!this._destroyed && chunk.tex && chunk.texDirty) {
                        this._schedulePendingUpload();
                    }
                }, Math.max(1, CHUNK_UPLOAD_MS - elapsed + 1));
            }
        }
    }
    _uploadOverlayTex(rec, throttle = false, rect = null) {
        if (!rec?.tex)
            return;
        this._recordUploadRect(rec, rect);
        if (!throttle) {
            clearTimeout(rec.uploadTimer);
            rec.uploadTimer = null;
            this._pendingUploads.delete(rec);
            this._flushTargetUpload(rec);
            rec.lastUpload = performance.now();
            rec.texDirty = false;
            this._frameUploads++;
            return;
        }
        const now = performance.now();
        const elapsed = now - (rec.lastUpload ?? -1e9);
        if (elapsed >= OVERLAY_UPLOAD_MS && this._frameUploads < this._maxFrameUploads()) {
            clearTimeout(rec.uploadTimer);
            rec.uploadTimer = null;
            this._pendingUploads.delete(rec);
            this._flushTargetUpload(rec);
            rec.lastUpload = now;
            rec.texDirty = false;
            this._frameUploads++;
        }
        else {
            rec.texDirty = true;
            this._pendingUploads.add(rec);
            if (elapsed >= OVERLAY_UPLOAD_MS) {
                this._schedulePendingUpload(true);
            }
            else if (!rec.uploadTimer) {
                rec.uploadTimer = setTimeout(() => {
                    rec.uploadTimer = null;
                    if (!this._destroyed && rec.tex && rec.texDirty) {
                        this._schedulePendingUpload();
                    }
                }, Math.max(1, OVERLAY_UPLOAD_MS - elapsed + 1));
            }
        }
    }
    _destroyChunk(key) {
        const chunk = this.chunks.get(key);
        this.chunks.delete(key);
        if (!chunk)
            return;
        clearTimeout(chunk.uploadTimer);
        chunk.uploadTimer = null;
        this._pendingUploads.delete(chunk);
        this._releaseBaseCanvas(chunk);
        chunk.uploadRect = null;
        chunk.uploadFull = false;
        chunk.snowBase = null;
        chunk.snowMask = null;
        chunk.hfCache = null;
        chunk.hfCacheDirtyRect = null;
        chunk.hfBaseDirtyRect = null;
        chunk.hfExtraDirtyRect = null;
        chunk.hfUnderlay = null;
        chunk.hfUnderlayValid = false;
        // baseTexture: true is mandatory — without it, an orphaned GL texture
        // (1-4 MB per chunk) lingers until PIXI's texture GC collects it (~60-70 s)
        try {
            chunk.sprite.destroy({ texture: true, baseTexture: true });
        }
        catch { /* empty */ }
    }
    /* --------------------- tile overlay baking --------------------- */
    /**
     * Tile-attached blood (`st.tid`) is baked into a canvas in the tile's LOCAL
     * coordinate space, while its carrier sprite is parented directly to the tile's
     * MESH: dragging, rotating, or hiding the tile moves the blood instantaneously
     * as part of the tile. Scene → local transforms go through the mesh's pose
     * (handling rotation and scale). After baking, a `destination-in` mask from the
     * tile texture's alpha channel clips blood away from transparent pixels (pixel-perfect).
     */
    _flushOverlay(tid) {
        try {
            this.__flushOverlay(tid);
        }
        catch (e) {
            // baking must NEVER crash Foundry's ticker: skip quietly so the layer
            // rebakes on the next stroke/tick
            console.warn(`${MODULE_ID} | blood overlay bake skipped (tile=${tid})`, e);
        }
    }
    __flushOverlay(tid) {
        const rec = this._overlays.get(tid);
        if (!rec)
            return;
        if (!rec.stains.size) {
            this._destroyOverlay(tid);
            return;
        }
        // sprite may have been destroyed along with the mesh (texture cleared → removeTile)
        // — recreate it, otherwise a destroyed transform breaks baking forever
        if (rec.sprite?.destroyed) {
            rec.sprite = null;
            rec.tex = null;
        }
        const tile = rec.tile && !rec.tile.destroyed ? rec.tile : (rec.tile = this._findTile(tid));
        const mesh = tile?.mesh;
        const doc = tile?.document;
        // tile is not on the canvas yet — blood awaits its return (data in store stays alive).
        // The key was already consumed by flush — schedule a bounded self-retry so the
        // overlay catches up once the mesh appears
        if (!mesh || !Number.isFinite(doc?.x)) {
            if ((rec.missed ?? 0) < 10) {
                rec.missed = (rec.missed ?? 0) + 1;
                setTimeout(() => {
                    if (!this._destroyed && this._overlays.get(tid) === rec) {
                        this._dirty.add(this._overlayKey(tid));
                        this._requestFlush();
                    }
                }, 250);
            }
            return;
        }
        let animated = false;
        if (this._fading.size > 0) {
            for (const m of rec.stains)
                if (this._fading.has(m.i)) {
                    animated = true;
                    break;
                }
        }
        let lastId = 0;
        let hasOverlayCarve = false;
        let hasOverlaySnow = false;
        for (const m of rec.stains) {
            if (m.i > lastId)
                lastId = m.i;
            if (Number(m.m) === 2)
                hasOverlaySnow = true;
            if (this._isSnowCarveStain(m))
                hasOverlayCarve = true;
        }
        const k = this.scale;
        const pad = OVERLAY_PAD;
        // FAST PATH: no removals, animations, or 3D trenches — new non-snow blood stains are
        // APPENDED into the existing canvas (monotonic IDs preserve order) when they stay outside snow AABBs,
        // followed by MANDATORY alpha masking and texture upload (see mask comment below)
        let canFast = Boolean(rec.sprite && !rec.sprite.destroyed && !rec.needFull && !rec.dirtyRect && !animated && !hasOverlayCarve && lastId > rec.maxId);
        if (canFast && hasOverlaySnow) {
            for (const st of rec.stains) {
                if (st.i <= rec.maxId)
                    continue;
                if (Number(st.m) === 2) {
                    canFast = false;
                    break;
                }
                const br = this._stainSpanRadius(st);
                for (const s of rec.stains) {
                    if (Number(s.m) !== 2)
                        continue;
                    const sr = this._stainSpanRadius(s) + br;
                    if (Math.abs(st.x - s.x) <= sr && Math.abs(st.y - s.y) <= sr) {
                        canFast = false;
                        break;
                    }
                }
                if (!canFast)
                    break;
            }
        }
        const fast = canFast;
        // GEOMETRY. The tile mesh's local space is texture TEXELS:
        // the mesh is authored at texture dimensions and scaled to `doc.width`
        // (sprite-mesh resize), and child display objects inherit that scale. Baking
        // therefore runs in "scene pixels relative to the MESH PIVOT" (`doc.x`/`doc.y` =
        // `mesh.position`; matching `shape.center` at anchor 0.5), while the carrier sprite
        // compensates for both mesh scale and canvas bake resolution:
        //   position = l0 / meshScale,  scale = 1 / (meshScale · kk)
        const px0 = doc.x, py0 = doc.y;
        const ang = (Number(doc?.rotation) || 0) * Math.PI / 180;
        const cos = Math.cos(ang), sin = Math.sin(ang);
        const ctx = rec.ctx;
        if (fast) {
            // tail scale must match the scale used to build the canvas (`rec.k`): using `this.scale`
            // on tiles clamped by `OVERLAY_MAX_PX` produced shifted, oversized tails
            const fk = rec.k || k;
            const tail = [];
            for (const st of rec.stains)
                if (st.i > rec.maxId)
                    tail.push(st);
            // tail OUTSIDE the current canvas bbox would silently clip: force a full rebake
            // with an expanded bbox BEFORE drawing so the canvas stays consistent and no stains are clipped
            let outside = false;
            for (const st of tail) {
                const lx = cos * (st.x - px0) + sin * (st.y - py0) - rec.lx0;
                const ly = -sin * (st.x - px0) + cos * (st.y - py0) - rec.ly0;
                const r = this._stainSpanRadius(st);
                if (lx - r < 0 || ly - r < 0 || lx + r > rec.lw || ly + r > rec.lh) {
                    outside = true;
                    break;
                }
            }
            if (!outside) {
                ctx.setTransform(cos * fk, -sin * fk, sin * fk, cos * fk, fk * (-cos * px0 - sin * py0 - rec.lx0), fk * (sin * px0 - cos * py0 - rec.ly0));
                // union bbox of tail stains in canvas px — used as the mask clip region
                // (only the small TAIL is sorted; sorting all overlay members is unnecessary)
                tail.sort((a, b) => a.i - b.i);
                let mnX = Infinity, mnY = Infinity, mxX = -Infinity, mxY = -Infinity;
                for (const st of tail) {
                    try {
                        this._drawStain(ctx, st);
                        const px = (cos * (st.x - px0) + sin * (st.y - py0) - rec.lx0) * fk;
                        const py = (-sin * (st.x - px0) + cos * (st.y - py0) - rec.ly0) * fk;
                        // margin covers both footprint satellites (s·0.8+8) and elongated smears (`_stainSpanRadius`)
                        const rr = Math.max(st.s * 0.8, this._stainSpanRadius(st)) * fk + 8;
                        if (px - rr < mnX)
                            mnX = px - rr;
                        if (py - rr < mnY)
                            mnY = py - rr;
                        if (px + rr > mxX)
                            mxX = px + rr;
                        if (py + rr > mxY)
                            mxY = py + rr;
                    }
                    catch (e) {
                        console.error(`${MODULE_ID} | blood overlay stain draw failed (id=${st.i})`, e);
                    }
                }
                // masking is mandatory on the tail too: without it, appended stains float
                // over transparent tile pixels. Fully opaque textures make masking a no-op so we skip it;
                // otherwise clip `destination-in` to the tail bbox (far cheaper than a full pass per brush tick)
                if (rec.allOpaque !== true) {
                    ctx.setTransform(1, 0, 0, 1, 0, 0);
                    const cx0 = Math.max(0, Math.floor(mnX)), cy0 = Math.max(0, Math.floor(mnY));
                    const cw = Math.min(rec.canvas.width - cx0, Math.ceil(mxX) - cx0);
                    const chh = Math.min(rec.canvas.height - cy0, Math.ceil(mxY) - cy0);
                    this._maskOverlay(rec, mesh, cw > 0 && chh > 0 ? { x: cx0, y: cy0, w: cw, h: chh } : null);
                }
                ctx.setTransform(1, 0, 0, 1, 0, 0);
                if (rec.sprite.parent !== mesh)
                    mesh.addChild(rec.sprite); // mesh recreated — re-parent layer
                rec.sprite.alpha = this._computeOverlayAlpha(mesh, doc);
                // GPU texture upload is the most expensive part of tail appending: throttle it,
                // pass the tail sub-rect for WebGL2 texSubImage2D, and share the per-frame upload cap
                const tailRect = mxX > mnX && mxY > mnY ? { x0: mnX, y0: mnY, x1: mxX, y1: mxY } : null;
                this._uploadOverlayTex(rec, true, tailRect);
                rec.maxId = lastId;
                return;
            }
            rec.needFull = true; // expand bbox — fall through to full bake below
            rec.dirtyRect = null;
        }
        // LOCALIZED DIRTY-RECT BAKE for tile overlays (erasing / in-place replacements on a roof or map tile):
        // redraws ONLY the affected sub-rectangle instead of tearing down and rebaking a 2048×2048 canvas!
        if (!rec.needFull && rec.sprite && !rec.sprite.destroyed && rec.canvas && rec.dirtyRect && !animated) {
            const fk = rec.k || k;
            const dr = rec.dirtyRect;
            const w0 = mesh.width || doc?.width || 128, h0 = mesh.height || doc?.height || 128;
            const ax0 = mesh.anchor?.x ?? 0.5, ay0 = mesh.anchor?.y ?? 0.5;
            const mnx0 = -ax0 * w0 - pad, mxx0 = (1 - ax0) * w0 + pad;
            const mny0 = -ay0 * h0 - pad, mxy0 = (1 - ay0) * h0 + pad;
            let outside = false;
            if (lastId > rec.maxId) {
                for (const st of rec.stains) {
                    if (st.i <= rec.maxId)
                        continue;
                    const lx = cos * (st.x - px0) + sin * (st.y - py0) - rec.lx0;
                    const ly = -sin * (st.x - px0) + cos * (st.y - py0) - rec.ly0;
                    const r = this._stainSpanRadius(st);
                    if ((lx - r < 0 && rec.lx0 > mnx0 + 1e-4) ||
                        (ly - r < 0 && rec.ly0 > mny0 + 1e-4) ||
                        (lx + r > rec.lw && rec.lx0 + rec.lw < mxx0 - 1e-4) ||
                        (ly + r > rec.lh && rec.ly0 + rec.lh < mxy0 - 1e-4)) {
                        outside = true;
                        break;
                    }
                    const db = this._stainDirtyBounds(st);
                    let extraSE = 0;
                    if (rec.hfCache && (this._isSnowCarveStain(st) || ((Number(st.m) || 0) === 0 && (st.t === STAIN.POOL || st.t === STAIN.SPLAT || st.t === STAIN.SPLASH)))) {
                        const chLv = rec.hfCache.maxLv || 7;
                        extraSE = chLv <= 2 ? 8 : chLv <= 4 ? 36 : chLv === 5 ? 58 : chLv === 6 ? 84 : 116;
                    }
                    if (db.x0 < dr.x0)
                        dr.x0 = db.x0;
                    if (db.y0 < dr.y0)
                        dr.y0 = db.y0;
                    if (db.x1 + extraSE > dr.x1)
                        dr.x1 = db.x1 + extraSE;
                    if (db.y1 + extraSE > dr.y1)
                        dr.y1 = db.y1 + extraSE;
                }
            }
            if (!outside) {
                const cw = rec.canvas.width, ch = rec.canvas.height;
                const cornersX = [dr.x0, dr.x1, dr.x0, dr.x1];
                const cornersY = [dr.y0, dr.y0, dr.y1, dr.y1];
                let mnX = Infinity, mnY = Infinity, mxX = -Infinity, mxY = -Infinity;
                for (let ci = 0; ci < 4; ci++) {
                    const X = cornersX[ci] - px0, Y = cornersY[ci] - py0;
                    const cxp = (cos * X + sin * Y - rec.lx0) * fk;
                    const cyp = (-sin * X + cos * Y - rec.ly0) * fk;
                    if (cxp < mnX)
                        mnX = cxp;
                    if (cyp < mnY)
                        mnY = cyp;
                    if (cxp > mxX)
                        mxX = cxp;
                    if (cyp > mxY)
                        mxY = cyp;
                }
                const rx0 = Math.max(0, Math.floor(mnX) - 4);
                const ry0 = Math.max(0, Math.floor(mnY) - 4);
                const rx1 = Math.min(cw, Math.ceil(mxX) + 4);
                const ry1 = Math.min(ch, Math.ceil(mxY) + 4);
                const rw = rx1 - rx0, rh = ry1 - ry0;
                if (rw > 0 && rh > 0 && rw * rh < cw * ch * 0.72) {
                    rec.dirtyRect = null;
                    const lxA = rec.lx0 + rx0 / fk, lyA = rec.ly0 + ry0 / fk;
                    const lxB = rec.lx0 + rx1 / fk, lyB = rec.ly0 + ry1 / fk;
                    const w00x = px0 + cos * lxA - sin * lyA, w00y = py0 + sin * lxA + cos * lyA;
                    const w10x = px0 + cos * lxB - sin * lyA, w10y = py0 + sin * lxB + cos * lyA;
                    const w01x = px0 + cos * lxA - sin * lyB, w01y = py0 + sin * lxA + cos * lyB;
                    const w11x = px0 + cos * lxB - sin * lyB, w11y = py0 + sin * lxB + cos * lyB;
                    const clipBounds = {
                        x0: Math.min(w00x, w10x, w01x, w11x),
                        y0: Math.min(w00y, w10y, w01y, w11y),
                        x1: Math.max(w00x, w10x, w01x, w11x),
                        y1: Math.max(w00y, w10y, w01y, w11y)
                    };
                    const realSnow = hasOverlaySnow && _hasRealCanvas2D();
                    const qx0 = clipBounds.x0 - (realSnow ? HF_PAD_SCENE : 0);
                    const qy0 = clipBounds.y0 - (realSnow ? HF_PAD_SCENE : 0);
                    const qx1 = clipBounds.x1 + (realSnow ? HF_PAD_SE_SCENE : 0);
                    const qy1 = clipBounds.y1 + (realSnow ? HF_PAD_SE_SCENE : 0);
                    const subSorted = [];
                    for (const st of rec.stains) {
                        const sr = this._stainSpanRadius(st);
                        if (st.x + sr >= qx0 && st.x - sr <= qx1 && st.y + sr >= qy0 && st.y - sr <= qy1) {
                            subSorted.push(st);
                        }
                    }
                    if (subSorted.length > 1)
                        subSorted.sort((a, b) => a.i - b.i);
                    const octx = rec.ctx;
                    const isRotated = Math.abs(ang) >= 1e-6;
                    let overlayDidDraw = true;
                    let overlayDeferClear = false;
                    let subDeepSnow = null;
                    let subCarves = null;
                    let subBlood = null;
                    if (subSorted.length && hasOverlayCarve && _hasRealCanvas2D() && rec.hfCache?.H && !rec.hfCacheDirtyRect && !rec.hfCache.carveDirty) {
                        let subHasL1 = false, subHasUnindexedBlood = false;
                        subDeepSnow = [];
                        subCarves = [];
                        subBlood = [];
                        const hasCacheSnowId = Boolean(rec.hfCache.snowId);
                        for (let i = 0; i < subSorted.length; i++) {
                            const st = subSorted[i];
                            if (this._isSnowCarveStain(st))
                                subCarves.push(st);
                            else if (Number(st.m) !== 2) {
                                if (!hasCacheSnowId) {
                                    subHasUnindexedBlood = true;
                                    break;
                                }
                                subBlood.push(st);
                            }
                            else if ((st.lv || 1) <= 1) {
                                subHasL1 = true;
                                break;
                            }
                            else
                                subDeepSnow.push(st);
                        }
                        if (!subHasL1 && !subHasUnindexedBlood && subCarves.length > 0 && subDeepSnow.length > 0) {
                            overlayDeferClear = true;
                        }
                    }
                    octx.save();
                    octx.setTransform(1, 0, 0, 1, 0, 0);
                    octx.beginPath();
                    octx.rect(rx0, ry0, rw, rh);
                    octx.clip();
                    if (!overlayDeferClear)
                        octx.clearRect(rx0, ry0, rw, rh);
                    rec._inDirtyRect = true;
                    let overlayMaskedInClip = false;
                    try {
                        if (subSorted.length) {
                            if (overlayDeferClear && subDeepSnow && subCarves) {
                                octx.setTransform(cos * fk, -sin * fk, sin * fk, cos * fk, fk * (-cos * px0 - sin * py0 - rec.lx0), fk * (sin * px0 - cos * py0 - rec.ly0));
                                const maskCb = rec.allOpaque !== true
                                    ? () => { this._maskOverlay(rec, mesh, null); overlayMaskedInClip = true; }
                                    : null;
                                const bloodListArg = (subBlood && subBlood.length > 0) ? subBlood : null;
                                const drawUnderlayCb = bloodListArg
                                    ? (ux0, uy0, ux1, uy1) => {
                                        const prevPass = this._currentDriftPass;
                                        this._currentDriftPass = null;
                                        octx.save();
                                        octx.globalCompositeOperation = 'source-over';
                                        octx.globalAlpha = 1;
                                        try {
                                            for (let i = 0; i < bloodListArg.length; i++) {
                                                const b = bloodListArg[i];
                                                const br = this._stainSpanRadius(b);
                                                if (b.x + br >= ux0 - 8 && b.x - br <= ux1 + 8 && b.y + br >= uy0 - 8 && b.y - br <= uy1 + 8) {
                                                    this._drawStain(octx, b);
                                                }
                                            }
                                        }
                                        finally {
                                            octx.restore();
                                            this._currentDriftPass = prevPass;
                                        }
                                    }
                                    : null;
                                if (isRotated) {
                                    // Match full-bake world-AABB origin (`fullBounds`) so Skia's rotated `drawImage`
                                    // sampling matrix is bit-identical to `rebuildFrom`, while `rotClip` clips strictly
                                    // to integer canvas-space strips (zero diagonal clip-edge AA seams & O(dirty) speed!).
                                    const fc00x = px0 + cos * rec.lx0 - sin * rec.ly0, fc00y = py0 + sin * rec.lx0 + cos * rec.ly0;
                                    const fc10x = px0 + cos * (rec.lx0 + rec.lw) - sin * rec.ly0, fc10y = py0 + sin * (rec.lx0 + rec.lw) + cos * rec.ly0;
                                    const fc01x = px0 + cos * rec.lx0 - sin * (rec.ly0 + rec.lh), fc01y = py0 + sin * rec.lx0 + cos * (rec.ly0 + rec.lh);
                                    const fc11x = px0 + cos * (rec.lx0 + rec.lw) - sin * (rec.ly0 + rec.lh), fc11y = py0 + sin * (rec.lx0 + rec.lw) + cos * (rec.ly0 + rec.lh);
                                    const fullBounds = {
                                        x0: Math.min(fc00x, fc10x, fc01x, fc11x),
                                        y0: Math.min(fc00y, fc10y, fc01y, fc11y),
                                        x1: Math.max(fc00x, fc10x, fc01x, fc11x),
                                        y1: Math.max(fc00y, fc10y, fc01y, fc11y)
                                    };
                                    const rotClipArg = {
                                        cos, sin, fk, px0, py0, lx0: rec.lx0, ly0: rec.ly0,
                                        rx0, ry0, rx1, ry1, clipBounds
                                    };
                                    overlayDidDraw = this._renderSnowHeightfield(octx, subDeepSnow, null, fullBounds, subCarves, rec, fullBounds.x0, fullBounds.y0, bloodListArg, '', true, maskCb, drawUnderlayCb, null, rotClipArg);
                                }
                                else {
                                    overlayDidDraw = this._renderSnowHeightfield(octx, subDeepSnow, null, clipBounds, subCarves, rec, clipBounds.x0, clipBounds.y0, bloodListArg, '', true, maskCb, drawUnderlayCb);
                                }
                            }
                            else if (!hasOverlayCarve || _hasRealCanvas2D()) {
                                let carveList = null;
                                if (hasOverlayCarve) {
                                    carveList = [];
                                    for (let i = 0; i < subSorted.length; i++) {
                                        if (this._isSnowCarveStain(subSorted[i]))
                                            carveList.push(subSorted[i]);
                                    }
                                }
                                octx.setTransform(cos * fk, -sin * fk, sin * fk, cos * fk, fk * (-cos * px0 - sin * py0 - rec.lx0), fk * (sin * px0 - cos * py0 - rec.ly0));
                                this._renderBaseMembersLayered(octx, subSorted, null, clipBounds, carveList, rec, clipBounds.x0, clipBounds.y0);
                            }
                            else {
                                // Headless carve fallback for localized overlay redraw
                                const carveList = [];
                                const baseList = [];
                                for (let i = 0; i < subSorted.length; i++) {
                                    const st = subSorted[i];
                                    if (this._isSnowCarveStain(st))
                                        carveList.push(st);
                                    else
                                        baseList.push(st);
                                }
                                octx.setTransform(cos * fk, -sin * fk, sin * fk, cos * fk, fk * (-cos * px0 - sin * py0 - rec.lx0), fk * (sin * px0 - cos * py0 - rec.ly0));
                                this._renderBaseMembersLayered(octx, baseList, null);
                                if (carveList.length) {
                                    for (let i = 0; i < carveList.length; i++)
                                        this._drawSnowCarvePass(octx, carveList[i], 'bed');
                                }
                            }
                        }
                        else if (rec.hfCache && rec.hfCacheDirtyRect) {
                            _hfClearCacheRect(rec, clipBounds);
                        }
                    }
                    finally {
                        rec._inDirtyRect = false;
                        octx.restore();
                    }
                    if (overlayDidDraw !== false && !overlayMaskedInClip && rec.allOpaque !== true) {
                        octx.setTransform(1, 0, 0, 1, 0, 0);
                        this._maskOverlay(rec, mesh, { x: rx0, y: ry0, w: rw, h: rh });
                    }
                    octx.setTransform(1, 0, 0, 1, 0, 0);
                    if (rec.sprite.parent !== mesh)
                        mesh.addChild(rec.sprite);
                    rec.sprite.alpha = this._computeOverlayAlpha(mesh, doc);
                    if (overlayDidDraw !== false)
                        this._uploadOverlayTex(rec, true, { x0: rx0, y0: ry0, x1: rx1, y1: ry1 });
                    rec.maxId = lastId;
                    rec.missed = 0;
                    return;
                }
            }
            rec.needFull = true;
            rec.dirtyRect = null;
        }
        // full bake: canvas = LOCAL bbox of stains (scene px from mesh pivot) + margin
        // for satellite droplets and stroke growth, clamped to the texture frame ± pad
        // (beyond the frame, blood is masked out by transparency anyway).
        // Previously the ENTIRE mesh was baked: on giant tiles with blood in one corner,
        // that meant up to a 25 MB canvas and full upload on every bake event. The longest
        // side remains capped at `OVERLAY_MAX_PX` (bounding memory and upload cost)
        rec.dirtyRect = null;
        const w = mesh.width || doc?.width || 128, h = mesh.height || doc?.height || 128;
        const msx = mesh.scale?.x || 1, msy = mesh.scale?.y || 1;
        const ax = mesh.anchor?.x ?? 0.5, ay = mesh.anchor?.y ?? 0.5;
        let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity;
        for (const st of rec.stains) {
            const X = st.x - px0, Y = st.y - py0;
            const lx = cos * X + sin * Y, ly = -sin * X + cos * Y;
            const r = this._stainSpanRadius(st) + pad;
            if (lx - r < bx0)
                bx0 = lx - r;
            if (ly - r < by0)
                by0 = ly - r;
            if (lx + r > bx1)
                bx1 = lx + r;
            if (ly + r > by1)
                by1 = ly + r;
        }
        // texture frame in local coordinates ± pad — blood beyond this is invisible
        const mnx = -ax * w - pad, mxx = (1 - ax) * w + pad;
        const mny = -ay * h - pad, mxy = (1 - ay) * h + pad;
        if (bx0 < mnx)
            bx0 = mnx;
        if (by0 < mny)
            by0 = mny;
        if (bx1 > mxx)
            bx1 = mxx;
        if (by1 > mxy)
            by1 = mxy;
        if (!Number.isFinite(bx0) || !(bx1 > bx0)) {
            bx0 = mnx;
            bx1 = Math.min(mxx, mnx + 128);
        }
        if (!Number.isFinite(by0) || !(by1 > by0)) {
            by0 = mny;
            by1 = Math.min(mxy, mny + 128);
        }
        let lw = Math.ceil(bx1 - bx0), lh = Math.ceil(by1 - by0);
        let kk = Math.min(k, OVERLAY_MAX_PX / Math.max(lw, lh));
        let lx0 = bx0, ly0 = by0;
        // Reuse the existing canvas & WebGL texture when erasing shrinks the bbox inside it
        // (avoids destroying + re-allocating up to 16 MB canvas/texture on every edge erase!)
        const fitsExisting = Boolean(rec.canvas && rec.sprite && !rec.sprite.destroyed &&
            rec.k === kk &&
            bx0 >= rec.lx0 && by0 >= rec.ly0 &&
            bx1 <= rec.lx0 + rec.lw && by1 <= rec.ly0 + rec.lh &&
            (lw * lh) * 4 >= (rec.lw * rec.lh));
        if (fitsExisting) {
            lx0 = rec.lx0;
            ly0 = rec.ly0;
            lw = rec.lw;
            lh = rec.lh;
            kk = rec.k;
        }
        const needCanvas = !rec.canvas || rec.k !== kk || rec.lw !== lw || rec.lh !== lh;
        let tailHasNewBaseSnow = false;
        if (!rec.needFull && !needCanvas) {
            for (const st of rec.stains) {
                if (st.i > rec.maxId && Number(st.m) === 2 && !this._isSnowCarveStain(st)) {
                    tailHasNewBaseSnow = true;
                    break;
                }
            }
        }
        if (rec.needFull || needCanvas || tailHasNewBaseSnow)
            rec.hfCache = null;
        if (needCanvas) {
            try {
                rec.sprite?.destroy({ texture: true, baseTexture: true });
            }
            catch { /* empty */ }
            rec.sprite = null;
            rec.tex = null;
            rec.canvas = document.createElement('canvas');
            rec.canvas.width = Math.max(1, Math.round(lw * kk));
            rec.canvas.height = Math.max(1, Math.round(lh * kk));
            // On rotated snow tile overlays, CPU-backed Canvas2D avoids Chromium Skia's 22 MB full-canvas
            // CPU→GPU re-upload stalls while keeping full-bake src/dst affine matrices bit-identical to `rebuildFrom`!
            rec.ctx = (Math.abs(ang) >= 1e-6 && hasOverlaySnow)
                ? rec.canvas.getContext('2d', { willReadFrequently: true })
                : rec.canvas.getContext('2d');
        }
        const octx = rec.ctx;
        const cw = rec.canvas.width, ch = rec.canvas.height;
        octx.setTransform(1, 0, 0, 1, 0, 0);
        octx.clearRect(0, 0, cw, ch);
        const sorted = [...rec.stains].sort((a, b) => a.i - b.i);
        // Rotated world-space AABB of the overlay canvas so heightfield snow & L1 scratch masks cover exact tile bounds
        const c00x = px0 + cos * lx0 - sin * ly0, c00y = py0 + sin * lx0 + cos * ly0;
        const c10x = px0 + cos * (lx0 + lw) - sin * ly0, c10y = py0 + sin * (lx0 + lw) + cos * ly0;
        const c01x = px0 + cos * lx0 - sin * (ly0 + lh), c01y = py0 + sin * lx0 + cos * (ly0 + lh);
        const c11x = px0 + cos * (lx0 + lw) - sin * (ly0 + lh), c11y = py0 + sin * (lx0 + lw) + cos * (ly0 + lh);
        const layerBounds = {
            x0: Math.min(c00x, c10x, c01x, c11x),
            y0: Math.min(c00y, c10y, c01y, c11y),
            x1: Math.max(c00x, c10x, c01x, c11x),
            y1: Math.max(c00y, c10y, c01y, c11y)
        };
        if (!hasOverlayCarve) {
            octx.setTransform(cos * kk, -sin * kk, sin * kk, cos * kk, kk * (-cos * px0 - sin * py0 - lx0), kk * (sin * px0 - cos * py0 - ly0));
            this._renderBaseMembersLayered(octx, sorted, null, layerBounds, null, rec, layerBounds.x0, layerBounds.y0);
        }
        else if (_hasRealCanvas2D()) {
            const carveList = [];
            for (let i = 0; i < sorted.length; i++) {
                if (this._isSnowCarveStain(sorted[i]))
                    carveList.push(sorted[i]);
            }
            octx.setTransform(cos * kk, -sin * kk, sin * kk, cos * kk, kk * (-cos * px0 - sin * py0 - lx0), kk * (sin * px0 - cos * py0 - ly0));
            this._renderBaseMembersLayered(octx, sorted, null, layerBounds, carveList, rec, layerBounds.x0, layerBounds.y0);
        }
        else {
            const carveList = [];
            const baseList = [];
            let hasNonSnow = false;
            let hasLowSnow = false;
            for (let i = 0; i < sorted.length; i++) {
                const st = sorted[i];
                if (this._isSnowCarveStain(st))
                    carveList.push(st);
                else {
                    baseList.push(st);
                    if (Number(st.m) !== 2)
                        hasNonSnow = true;
                    else if ((st.lv || 1) <= 2)
                        hasLowSnow = true;
                }
            }
            const needOverlayMask = hasNonSnow || hasLowSnow;
            if (!this._scratchOverlayCarve || this._scratchOverlayCarve.width < cw || this._scratchOverlayCarve.height < ch) {
                this._scratchOverlayCarve = document.createElement('canvas');
                this._scratchOverlayCarve.width = Math.max(cw, this._scratchOverlayCarve.width || 0);
                this._scratchOverlayCarve.height = Math.max(ch, this._scratchOverlayCarve.height || 0);
            }
            const cctx = this._scratchOverlayCarve.getContext('2d');
            let mctx = null;
            if (needOverlayMask) {
                if (!this._scratchOverlayMask || this._scratchOverlayMask.width < cw || this._scratchOverlayMask.height < ch) {
                    this._scratchOverlayMask = document.createElement('canvas');
                    this._scratchOverlayMask.width = Math.max(cw, this._scratchOverlayMask.width || 0);
                    this._scratchOverlayMask.height = Math.max(ch, this._scratchOverlayMask.height || 0);
                }
                mctx = this._scratchOverlayMask.getContext('2d');
                mctx.setTransform(1, 0, 0, 1, 0, 0);
                mctx.clearRect(0, 0, cw, ch);
                mctx.setTransform(cos * kk, -sin * kk, sin * kk, cos * kk, kk * (-cos * px0 - sin * py0 - lx0), kk * (sin * px0 - cos * py0 - ly0));
            }
            octx.setTransform(cos * kk, -sin * kk, sin * kk, cos * kk, kk * (-cos * px0 - sin * py0 - lx0), kk * (sin * px0 - cos * py0 - ly0));
            this._renderBaseMembersLayered(octx, baseList, mctx);
            if (carveList.length) {
                cctx.setTransform(1, 0, 0, 1, 0, 0);
                cctx.globalCompositeOperation = 'source-over';
                cctx.globalAlpha = 1;
                cctx.clearRect(0, 0, cw, ch);
                cctx.setTransform(cos * kk, -sin * kk, sin * kk, cos * kk, kk * (-cos * px0 - sin * py0 - lx0), kk * (sin * px0 - cos * py0 - ly0));
                for (let i = 0; i < carveList.length; i++)
                    this._drawSnowCarvePass(cctx, carveList[i], 'berm');
                for (let i = 0; i < carveList.length; i++)
                    this._drawSnowCarvePass(cctx, carveList[i], 'rim');
                for (let i = 0; i < carveList.length; i++)
                    this._drawSnowCarvePass(cctx, carveList[i], 'lip');
                for (let i = 0; i < carveList.length; i++)
                    this._drawSnowCarvePass(cctx, carveList[i], 'wall');
                for (let i = 0; i < carveList.length; i++)
                    this._drawSnowCarvePass(cctx, carveList[i], 'bed');
                // Infuse trampled trench/prints on tile overlays with snow grain
                const carveTexPat = BloodAtlas.snowWorldPattern(cctx);
                if (carveTexPat) {
                    cctx.save();
                    cctx.setTransform(1, 0, 0, 1, 0, 0);
                    cctx.globalCompositeOperation = 'source-atop';
                    cctx.globalAlpha = 0.42;
                    cctx.fillStyle = carveTexPat;
                    cctx.fillRect(0, 0, cw, ch);
                    cctx.restore();
                }
                const maskCv = needOverlayMask ? this._scratchOverlayMask : rec.canvas;
                cctx.setTransform(1, 0, 0, 1, 0, 0);
                cctx.save();
                cctx.globalAlpha = 1;
                cctx.globalCompositeOperation = 'destination-in';
                cctx.drawImage(maskCv, 0, 0, cw, ch, 0, 0, cw, ch);
                cctx.globalCompositeOperation = 'source-over';
                cctx.restore();
                octx.setTransform(1, 0, 0, 1, 0, 0);
                octx.save();
                octx.globalAlpha = 0.18;
                octx.globalCompositeOperation = 'destination-out';
                octx.drawImage(this._scratchOverlayCarve, 0, 0, cw, ch, 0, 0, cw, ch);
                octx.globalAlpha = 0.88;
                octx.globalCompositeOperation = 'source-over';
                octx.drawImage(this._scratchOverlayCarve, 0, 0, cw, ch, 0, 0, cw, ch);
                octx.globalAlpha = 1;
                octx.restore();
            }
        }
        // tile texture alpha mask: wherever the tile texture is transparent, blood is erased.
        // The texture occupies the mesh's local frame [−ax·w .. (1−ax)·w] (anchor read from mesh;
        // `w` is the actual fitted width). On a fully opaque texture (JPEG map tiles), masking is a no-op
        rec.w = w;
        rec.h = h;
        rec.ax = ax;
        rec.ay = ay;
        rec.k = kk;
        rec.lx0 = lx0;
        rec.ly0 = ly0;
        rec.lw = lw;
        rec.lh = lh;
        rec.allOpaque = this._allOpaque(mesh);
        if (!rec.allOpaque)
            this._maskOverlay(rec, mesh);
        octx.setTransform(1, 0, 0, 1, 0, 0);
        if (!rec.sprite) {
            rec.tex = PIXI.Texture.from(rec.canvas);
            const OverlaySpriteCls = _getBloodOverlaySpriteClass();
            rec.sprite = new OverlaySpriteCls(rec.tex, this);
        }
        else {
            this._uploadOverlayTex(rec, _isNativeCanvas2D(), null);
        }
        // canvas in scene px from pivot → mesh texel space
        rec.sprite.position.set(lx0 / msx, ly0 / msy);
        rec.sprite.scale.set(1 / (msx * kk), 1 / (msy * kk));
        if (rec.sprite.parent !== mesh)
            mesh.addChild(rec.sprite);
        rec.sprite.alpha = this._computeOverlayAlpha(mesh, doc);
        rec.maxId = lastId;
        rec.missed = 0;
        rec.needFull = false;
    }
    /**
     * Pixel-level alpha mask of the overlay using the tile texture's alpha channel: `destination-in`
     * draw of the source image inside the mesh's local frame [−ax·w .. (1−ax)·w]. Mandatory AFTER
     * EVERY bake (both full and tail) — without it, appended stains float over transparent pixels.
     * Transient failures (unready video, broken source) do not permanently drop the mask: the layer
     * remains marked for a full rebake.
     */
    _maskOverlay(rec, mesh, clip = null) {
        const octx = rec.ctx;
        const tex = mesh?.texture;
        const src = tex?.baseTexture?.resource?.source;
        if (!octx || !src)
            return;
        // save/restore are MANDATORY: clip() narrows the drawing region and persists
        // on the context until restore() — omitting the pair permanently poisons the tile canvas
        // (including full bakes) so the tile stops accepting blood
        octx.save();
        octx.globalAlpha = 1; // alpha left over from stain drawing MUST NOT multiply
        // into `destination-in` — otherwise all blood on the tile dims out
        octx.setTransform(1, 0, 0, 1, 0, 0);
        if (clip) {
            // clip in canvas px (identity): mask only the tail stains' region
            octx.beginPath();
            octx.rect(clip.x, clip.y, clip.w, clip.h);
            octx.clip();
        }
        // source texels → canvas: canvas = kk·(S·(texel − A·orig) − l0)
        const fw = tex.width || 1, fh = tex.height || 1;
        const msx = mesh.scale?.x || 1, msy = mesh.scale?.y || 1;
        const origW = tex.orig?.width || fw, origH = tex.orig?.height || fh;
        const ax = mesh.anchor?.x ?? 0.5, ay = mesh.anchor?.y ?? 0.5;
        octx.setTransform(rec.k * msx, 0, 0, rec.k * msy, rec.k * (msx * ((tex.frame?.x ?? 0) - ax * origW) - rec.lx0), rec.k * (msy * ((tex.frame?.y ?? 0) - ay * origH) - rec.ly0));
        octx.globalCompositeOperation = 'destination-in';
        try {
            octx.drawImage(src, tex.frame?.x ?? 0, tex.frame?.y ?? 0, fw, fh, 0, 0, fw, fh);
            rec.maskFails = 0;
        }
        catch {
            // unready video / broken source: leave unmasked for this frame only, then retry full bake
            rec.maskFails = (rec.maskFails ?? 0) + 1;
            if (rec.maskFails <= 5)
                rec.needFull = true;
        }
        octx.globalCompositeOperation = 'source-over';
        octx.restore();
    }
    /**
     * Is the texture completely opaque? Checked via Foundry's 0.25-scale alpha cache:
     * the bbox covers the full dimensions AND no pixel has alpha below 250. For such
     * textures (alpha-free JPEG maps — a common case), `destination-in` is a mathematical
     * no-op so masking is skipped entirely. Missing data → false (apply mask).
     * POSITIVE verdicts are cached per texture UUID (scanning a 1 MB alpha cache takes up to
     * 654 µs and should not repeat on every full bake); negative verdicts are NOT cached
     * because alpha data may finish loading later and flip the verdict.
     */
    _allOpaque(mesh) {
        const tex = mesh?.texture;
        if (tex?.uuid && this._opaqueTex.has(tex.uuid))
            return true;
        const ok = this._scanOpaque(mesh);
        if (ok && tex?.uuid)
            this._opaqueTex.set(tex.uuid, true);
        return ok;
    }
    _scanOpaque(mesh) {
        const ad = mesh?._textureAlphaData;
        if (!ad || !ad.data || !(ad.maxX > 0) || !(ad.maxY > 0))
            return false;
        // core fields are width/height (NOT w/h): maxX/maxY are exclusive, so a fully
        // opaque texture's bbox spans the entire dimensions
        if (ad.minX !== 0 || ad.minY !== 0 || ad.maxX !== ad.width || ad.maxY !== ad.height)
            return false;
        for (let i = 0; i < ad.data.length; i++)
            if (ad.data[i] < 250)
                return false;
        return true;
    }
    /** Compute the effective tile overlay opacity synced with Foundry v14 hover-fade and occlusion state. */
    _computeOverlayAlpha(mesh, doc = mesh?.object?.document) {
        const unocc = Number.isFinite(mesh?.unoccludedAlpha)
            ? Number(mesh.unoccludedAlpha)
            : (Number.isFinite(doc?.alpha) ? Number(doc.alpha) : 1);
        const occA = Number.isFinite(mesh?.occludedAlpha)
            ? Number(mesh.occludedAlpha)
            : (Number.isFinite(doc?.occlusion?.alpha) ? Number(doc.occlusion.alpha) : 0);
        const hoverOcc = Number(mesh?._hoverFadeState?.occlusion) || 0;
        const fadeOcc = Number(mesh?._occlusionState?.fade) || 0;
        const occ = Math.max(0, Math.min(1, Math.max(hoverOcc, fadeOcc, mesh?.occluded ? 1 : 0)));
        return Math.max(0, Math.min(1, unocc + (occA - unocc) * occ));
    }
    _destroyOverlay(tid) {
        const rec = this._overlays.get(tid);
        this._overlays.delete(tid);
        if (!rec)
            return;
        clearTimeout(rec.uploadTimer);
        rec.uploadTimer = null;
        this._pendingUploads.delete(rec);
        try {
            rec.sprite?.destroy({ texture: true, baseTexture: true });
        }
        catch { /* empty */ }
        rec.sprite = null;
        rec.tex = null;
        rec.canvas = null;
        rec.ctx = null;
        rec.hfCache = null;
        rec.hfCacheDirtyRect = null;
        rec.dirtyRect = null;
        rec.uploadRect = null;
        rec.uploadFull = false;
    }
    /**
     * Upload canvas contents to the PIXI texture:
     * uses WebGL2 `gl.texSubImage2D` with `UNPACK_ROW_LENGTH`/`UNPACK_SKIP_*` when updating
     * a localized sub-rectangle (<65% area) of an already-allocated GPU texture (16–256× less
     * upload bandwidth than full `texImage2D`), falling back cleanly to `baseTexture.update()`.
     */
    _updateTex(tex, srcCanvas = null, rect = null) {
        if (rect && srcCanvas) {
            try {
                const pixiRenderer = globalThis.canvas?.app?.renderer;
                const gl = pixiRenderer?.gl;
                const baseTex = tex?.baseTexture;
                const uid = pixiRenderer?.CONTEXT_UID;
                const glTex = baseTex && uid !== undefined ? baseTex._glTextures?.[uid] : null;
                if (gl &&
                    !(typeof gl.isContextLost === 'function' && gl.isContextLost()) &&
                    gl.UNPACK_ROW_LENGTH === 0x0CF2 &&
                    typeof gl.texSubImage2D === 'function' &&
                    (baseTex.target === undefined || baseTex.target === gl.TEXTURE_2D) &&
                    glTex &&
                    glTex.texture &&
                    glTex.dirtyId === baseTex.dirtyId &&
                    glTex.width === srcCanvas.width &&
                    glTex.height === srcCanvas.height) {
                    const cw = srcCanvas.width;
                    const ch = srcCanvas.height;
                    const rx = Math.max(0, Math.floor(rect.x0));
                    const ry = Math.max(0, Math.floor(rect.y0));
                    const rw = Math.min(cw - rx, Math.ceil(rect.x1) - rx);
                    const rh = Math.min(ch - ry, Math.ceil(rect.y1) - ry);
                    if (rw > 0 && rh > 0 && rw * rh < cw * ch * 0.65) {
                        const texSys = pixiRenderer.texture;
                        if (typeof texSys?.bind === 'function') {
                            texSys.bind(baseTex, 0);
                            // PIXI v7 TextureSystem#bind skips gl.activeTexture/gl.bindTexture when
                            // boundTextures[0] === baseTex even if currentLocation !== 0 (after multi-texture batching).
                            // Always ensure TEXTURE0 is active and glTex.texture is bound so we never overwrite another unit's texture.
                            if (texSys.currentLocation !== 0) {
                                if (typeof gl.activeTexture === 'function')
                                    gl.activeTexture(gl.TEXTURE0 ?? 0x84C0);
                                texSys.currentLocation = 0;
                            }
                            gl.bindTexture(gl.TEXTURE_2D, glTex.texture);
                        }
                        else {
                            gl.bindTexture(gl.TEXTURE_2D, glTex.texture);
                        }
                        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
                        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, baseTex.alphaMode === 1);
                        gl.pixelStorei(gl.UNPACK_ROW_LENGTH, cw);
                        gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, rx);
                        gl.pixelStorei(gl.UNPACK_SKIP_ROWS, ry);
                        try {
                            gl.texSubImage2D(gl.TEXTURE_2D, 0, rx, ry, rw, rh, baseTex.format || glTex.format || gl.RGBA, glTex.type || baseTex.type || gl.UNSIGNED_BYTE, srcCanvas);
                        }
                        finally {
                            gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
                            gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
                            gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
                        }
                        if (glTex.mipmap && baseTex.mipmap !== 3)
                            gl.generateMipmap(gl.TEXTURE_2D);
                        return;
                    }
                }
            }
            catch { /* fall through to full texture upload */ }
        }
        try {
            if (tex.source?.update)
                tex.source.update();
            else
                tex.baseTexture?.update();
        }
        catch { /* empty */ }
    }
    /* ------------------------------ stain shape ------------------------------ */
    /** Render a dense alpha silhouette of a snow stain into the separate mask buffer (`snowMask` / `mctx`). */
    _drawSnowMaskStain(ctx, st) {
        if ((Number(st.m) || 0) !== 2)
            return;
        const rng = _scratchRng.reset(st.seed);
        const kind = st.t === STAIN.FOOTPRINT
            ? (FP_KIND_BY_SUBTYPE[st.fp] ?? 'footprint')
            : (KIND_BY_TYPE[st.t] ?? 'splat');
        const kindN = Math.max(1, BloodAtlas.kindCount(kind));
        const variant = rng.int(kindN);
        const col = parseColor(st.c);
        const colA = col ? (col.a ?? 1) : 1;
        const size = st.s * rng.range(0.94, 1.06);
        let alphaMul = 1, grow = 1;
        const fade = this._fading.get(st.i);
        if (fade) {
            const p = Math.min(1, Math.max(0, (simNowMs() - fade.start) / Math.max(1, fade.ms)));
            alphaMul = p;
            if (fade.grow)
                grow = 1 - Math.pow(1 - p, 3);
        }
        const baseAlpha = st.a * colA * rng.range(0.92, 1) * alphaMul;
        const rot = st.r + rng.range(-0.05, 0.05);
        const snowRot = rot;
        const lv = st.lv || 1;
        const maskScale = lv >= 5 ? 1.18 : lv === 4 ? 1.13 : lv === 3 ? 1.08 : lv === 2 ? 1.03 : 1.0;
        const maskOx = lv >= 5 ? size * 0.036 : lv === 4 ? size * 0.022 : lv === 3 ? size * 0.010 : 0;
        const maskOy = lv >= 5 ? size * 0.042 : lv === 4 ? size * 0.026 : lv === 3 ? size * 0.012 : 0;
        const mSize = size * maskScale;
        const maskImg = BloodAtlas.tinted(kind, variant, '#d8e0ec', 2);
        ctx.save();
        ctx.globalCompositeOperation = 'source-over';
        ctx.globalAlpha = Math.min(1, baseAlpha * (lv >= 3 ? 0.98 : 0.94));
        ctx.translate(st.x + maskOx, st.y + maskOy);
        ctx.rotate(snowRot);
        if (grow !== 1)
            ctx.scale(grow, grow);
        ctx.drawImage(maskImg, -mSize / 2, -mSize / 2, mSize, mSize);
        ctx.restore();
        ctx.globalAlpha = 1;
    }
    _drawStain(ctx, st) {
        // scratch RNG: identical sequence to `new Rng(seed)` without allocating
        // a new object per stain on every bake
        const rng = _scratchRng.reset(st.seed);
        const kind = st.t === STAIN.FOOTPRINT
            ? (FP_KIND_BY_SUBTYPE[st.fp] ?? 'footprint')
            : (KIND_BY_TYPE[st.t] ?? 'splat');
        const kindN = Math.max(1, BloodAtlas.kindCount(kind));
        const variant = rng.int(kindN);
        const material = Number(st.m) || 0;
        // COLOR alpha (#rrggbbaa): atlas tiles are cached by rgb (see `tinted`), while
        // color alpha is applied here — algebraically identical to pre-multiplying it into the tile
        const col = parseColor(st.c);
        const colA = col ? (col.a ?? 1) : 1;
        // aging (drying): old blood darkens and fades. `dry` is QUANTIZED (8 steps)
        // for COLOR — continuous `dry` produced a unique RGB per stain (each with its own `T`),
        // thrashing the tinted-tile LRU cache during a single dense chunk bake;
        // alpha stays continuous (does not touch the cache key)
        const dry = _dryK(this, st);
        const dryQ = Math.round(dry * 8) / 8;
        const drawColor = dryQ > 0 ? shadeHex(st.c, -0.45 * dryQ) : st.c;
        let size = st.s * rng.range(0.94, 1.06);
        if (material === 2 && !this._isSnowCarveStain(st)) {
            if (st.lv >= 5)
                size *= 1.10;
            else if (st.lv === 4)
                size *= 1.04;
        }
        // fade-in (f) and grow (g): progress-driven alpha and scale
        let alphaMul = 1, grow = 1;
        const fade = this._fading.get(st.i);
        if (fade) {
            const p = Math.min(1, Math.max(0, (simNowMs() - fade.start) / Math.max(1, fade.ms)));
            alphaMul = p;
            if (fade.grow)
                grow = 1 - Math.pow(1 - p, 3); // easeOutCubic
        }
        const stainA = st.a * colA;
        const dryFade = st.t === STAIN.FOOTPRINT ? 0.48 : 0.22;
        const baseAlpha = stainA * rng.range(0.92, 1) * alphaMul * (1 - dryFade * dry);
        const rot = st.r + rng.range(-0.05, 0.05);
        const isPureSnow = material === 2 && Boolean(!col || (col.r >= 170 &&
            Math.abs(col.r - col.b) <= 22 &&
            Math.abs(col.g - col.b) <= 22));
        const toneIdx = ((st.seed >>> 3) + (st.seed >>> 11) + variant) % 6;
        const snowTone = SNOW_TONE_FAMILIES[toneIdx];
        // Full arbitrary rotation of the snow silhouette (`st.r`): because all 3D shading offsets (ao/bank/terrace/plateau/crest)
        // are applied via `ctx.translate` IN WORLD COORDINATES BEFORE `ctx.rotate` and micro-grain is applied in world space,
        // lighting stays strictly NW→SE while stamps never repeat identical silhouettes ("caterpillar" tracks)!
        const snowRot = rot;
        const driftPass = this._currentDriftPass;
        // When writing into the separate snow mask canvas (`snowMask` / `mctx`),
        // stamp a dense single-pass snow alpha silhouette (0.94..0.98) in `source-over`
        // so boot prints (`FOOTPRINT`) retain crisp relief on both light snow (`lv<=2`) and drifts (`lv>=3`)!
        if (material === 2 && driftPass === 'mask') {
            const lv = st.lv || 1;
            const maskScale = lv >= 5 ? 1.18 : lv === 4 ? 1.13 : lv === 3 ? 1.08 : lv === 2 ? 1.03 : 1.0;
            const maskOx = lv >= 5 ? size * 0.036 : lv === 4 ? size * 0.022 : lv === 3 ? size * 0.010 : 0;
            const maskOy = lv >= 5 ? size * 0.042 : lv === 4 ? size * 0.026 : lv === 3 ? size * 0.012 : 0;
            const mSize = size * maskScale;
            const maskImg = BloodAtlas.tinted(kind, variant, '#d8e0ec', 2);
            ctx.save();
            ctx.globalCompositeOperation = 'source-over';
            ctx.globalAlpha = Math.min(1, baseAlpha * (lv >= 3 ? 0.98 : 0.94));
            ctx.translate(st.x + maskOx, st.y + maskOy);
            ctx.rotate(snowRot);
            if (grow !== 1)
                ctx.scale(grow, grow);
            ctx.drawImage(maskImg, -mSize / 2, -mSize / 2, mSize, mSize);
            ctx.restore();
            ctx.globalAlpha = 1;
            return;
        }
        if (material === 2 && st.lv >= 2) {
            const driftAlpha = alphaMul * (1 - 0.22 * dry);
            const wx = st.x + Math.sin(st.y * 0.0075 + 0.8) * 54 + Math.cos(st.x * 0.0058 - 1.2) * 38;
            const wy = st.y + Math.cos(st.x * 0.0072 - 0.5) * 54 + Math.sin(st.y * 0.0062 + 1.7) * 38;
            const uWind = (wx * 0.72 + wy * 0.69) * 0.0165 + 1.35;
            const vWind = (wx * 0.69 - wy * 0.72) * 0.0145;
            const phaseU = uWind + Math.cos(vWind * 1.05) * 1.05 + Math.sin(vWind * 0.62 + 0.9) * 0.45;
            const phi = ((phaseU / (Math.PI * 2)) % 1 + 1) % 1;
            const crossLobe = 0.5 + 0.5 * Math.cos(vWind * 0.92 + Math.sin(uWind * 0.68) * 0.70);
            let barchan = 0;
            if (phi < 0.58) {
                const tUp = phi / 0.58;
                barchan = tUp * tUp * (3 - 2 * tUp);
            }
            else if (phi < 0.82) {
                const tDown = (phi - 0.58) / 0.24;
                barchan = 1 - tDown * tDown * (3 - 2 * tDown);
            }
            const crestWave = barchan * (0.28 + 0.72 * crossLobe);
            if (st.lv === 2) {
                // Level 2 (Snow cover): calm continuous snow blanket with a soft low SE rim (holds footprints)
                if (!driftPass || driftPass === 'slope') {
                    const slopeSize = size * 0.99;
                    const slopeImg = BloodAtlas.tinted(kind, variant, isPureSnow ? snowTone.flatEdge : '#666a72', 2);
                    ctx.globalAlpha = Math.min(1, driftAlpha * 0.62);
                    ctx.save();
                    ctx.globalCompositeOperation = 'source-over';
                    ctx.translate(st.x + size * 0.036, st.y + size * 0.042);
                    ctx.rotate(snowRot);
                    if (grow !== 1)
                        ctx.scale(grow, grow);
                    ctx.drawImage(slopeImg, -slopeSize / 2, -slopeSize / 2, slopeSize, slopeSize);
                    ctx.restore();
                }
                if (!driftPass || driftPass === 'body') {
                    const bodySize = size * 0.98;
                    const flatColor = isPureSnow ? snowTone.flat : drawColor;
                    const img = BloodAtlas.tinted(kind, variant, flatColor, 2);
                    ctx.globalAlpha = Math.min(1, driftAlpha * 0.99);
                    ctx.save();
                    ctx.globalCompositeOperation = 'source-over';
                    ctx.translate(st.x - size * 0.008, st.y - size * 0.010);
                    ctx.rotate(snowRot);
                    if (grow !== 1)
                        ctx.scale(grow, grow);
                    ctx.drawImage(img, -bodySize / 2, -bodySize / 2, bodySize, bodySize);
                    ctx.restore();
                }
            }
            else if (st.lv === 3) {
                // Level 3 (Small snowdrift): 4 passes (ao → bank → plateau → crest) with unmistakable knee-high relief
                if (!driftPass || driftPass === 'ao') {
                    const aoSize = size * 1.00;
                    const aoCol = isPureSnow ? '#4a5666' : shadeHex(drawColor, -0.45);
                    const aoImg = BloodAtlas.tinted(kind, variant, aoCol, 2);
                    ctx.save();
                    ctx.globalCompositeOperation = 'source-over';
                    ctx.globalAlpha = Math.min(1, driftAlpha * 0.36);
                    ctx.translate(st.x + size * 0.085, st.y + size * 0.098);
                    ctx.rotate(snowRot);
                    if (grow !== 1)
                        ctx.scale(grow, grow);
                    ctx.drawImage(aoImg, -aoSize / 2, -aoSize / 2, aoSize, aoSize);
                    ctx.restore();
                }
                if (!driftPass || driftPass === 'bank') {
                    const bankSize = size * 0.98;
                    const bankCol = isPureSnow ? '#76869a' : shadeHex(drawColor, -0.28);
                    const bankImg = BloodAtlas.tinted(kind, variant, bankCol, 2);
                    ctx.save();
                    ctx.globalCompositeOperation = 'source-over';
                    ctx.globalAlpha = Math.min(1, driftAlpha * 0.96);
                    ctx.translate(st.x + size * 0.046, st.y + size * 0.053);
                    ctx.rotate(snowRot);
                    if (grow !== 1)
                        ctx.scale(grow, grow);
                    ctx.drawImage(bankImg, -bankSize / 2, -bankSize / 2, bankSize, bankSize);
                    ctx.restore();
                }
                if (!driftPass || driftPass === 'plateau') {
                    const plateauSize = size * 0.95;
                    const plateauCol = isPureSnow ? '#d8e0ec' : drawColor;
                    const plateauImg = BloodAtlas.tinted(kind, variant, plateauCol, 2);
                    ctx.save();
                    ctx.globalCompositeOperation = 'source-over';
                    ctx.globalAlpha = Math.min(1, driftAlpha);
                    ctx.translate(st.x - size * 0.026, st.y - size * 0.030);
                    ctx.rotate(snowRot);
                    if (grow !== 1)
                        ctx.scale(grow, grow);
                    ctx.drawImage(plateauImg, -plateauSize / 2, -plateauSize / 2, plateauSize, plateauSize);
                    ctx.restore();
                }
                if (!driftPass || driftPass === 'crest') {
                    const crestSize = size * 0.74;
                    const crestCol = isPureSnow ? '#ffffff' : shadeHex(drawColor, 0.14);
                    const crestImg = BloodAtlas.tinted(kind, variant, crestCol, 2);
                    ctx.save();
                    ctx.globalCompositeOperation = 'source-over';
                    ctx.globalAlpha = Math.min(1, driftAlpha * (0.50 + 0.30 * Math.pow(crestWave, 0.85)));
                    ctx.translate(st.x - size * 0.052, st.y - size * 0.060);
                    ctx.rotate(snowRot);
                    if (grow !== 1)
                        ctx.scale(grow, grow);
                    ctx.drawImage(crestImg, -crestSize / 2, -crestSize / 2, crestSize, crestSize);
                    ctx.restore();
                }
            }
            else if (st.lv === 4) {
                // Level 4 (High snowdrift): 5 passes (ao → bank → terrace → plateau → crest) — shoulder-high drift with deep shadow
                if (!driftPass || driftPass === 'ao') {
                    const aoSize = size * 1.02;
                    const aoCol = isPureSnow ? '#384454' : shadeHex(drawColor, -0.50);
                    const aoImg = BloodAtlas.tinted(kind, variant, aoCol, 2);
                    ctx.save();
                    ctx.globalCompositeOperation = 'source-over';
                    ctx.globalAlpha = Math.min(1, driftAlpha * 0.56);
                    ctx.translate(st.x + size * 0.145, st.y + size * 0.168);
                    ctx.rotate(snowRot);
                    if (grow !== 1)
                        ctx.scale(grow, grow);
                    ctx.drawImage(aoImg, -aoSize / 2, -aoSize / 2, aoSize, aoSize);
                    ctx.restore();
                }
                if (!driftPass || driftPass === 'bank') {
                    const bankSize = size * 0.99;
                    const bankCol = isPureSnow ? '#66768a' : shadeHex(drawColor, -0.34);
                    const bankImg = BloodAtlas.tinted(kind, variant, bankCol, 2);
                    ctx.save();
                    ctx.globalCompositeOperation = 'source-over';
                    ctx.globalAlpha = Math.min(1, driftAlpha * 0.98);
                    ctx.translate(st.x + size * 0.080, st.y + size * 0.092);
                    ctx.rotate(snowRot);
                    if (grow !== 1)
                        ctx.scale(grow, grow);
                    ctx.drawImage(bankImg, -bankSize / 2, -bankSize / 2, bankSize, bankSize);
                    ctx.restore();
                }
                if (!driftPass || driftPass === 'terrace') {
                    const terraceSize = size * 0.96;
                    const terraceCol = isPureSnow ? '#a4b2c4' : shadeHex(drawColor, -0.15);
                    const terraceImg = BloodAtlas.tinted(kind, variant, terraceCol, 2);
                    ctx.save();
                    ctx.globalCompositeOperation = 'source-over';
                    ctx.globalAlpha = Math.min(1, driftAlpha * 0.96);
                    ctx.translate(st.x + size * 0.032, st.y + size * 0.037);
                    ctx.rotate(snowRot);
                    if (grow !== 1)
                        ctx.scale(grow, grow);
                    ctx.drawImage(terraceImg, -terraceSize / 2, -terraceSize / 2, terraceSize, terraceSize);
                    ctx.restore();
                }
                if (!driftPass || driftPass === 'plateau') {
                    const plateauSize = size * 0.94;
                    const plateauCol = isPureSnow ? '#e4ebf4' : drawColor;
                    const plateauImg = BloodAtlas.tinted(kind, variant, plateauCol, 2);
                    ctx.save();
                    ctx.globalCompositeOperation = 'source-over';
                    ctx.globalAlpha = Math.min(1, driftAlpha);
                    ctx.translate(st.x - size * 0.040, st.y - size * 0.046);
                    ctx.rotate(snowRot);
                    if (grow !== 1)
                        ctx.scale(grow, grow);
                    ctx.drawImage(plateauImg, -plateauSize / 2, -plateauSize / 2, plateauSize, plateauSize);
                    ctx.restore();
                }
                if (!driftPass || driftPass === 'crest') {
                    const crestSize = size * 0.70;
                    const crestCol = isPureSnow ? '#ffffff' : shadeHex(drawColor, 0.20);
                    const crestImg = BloodAtlas.tinted(kind, variant, crestCol, 2);
                    ctx.save();
                    ctx.globalCompositeOperation = 'source-over';
                    ctx.globalAlpha = Math.min(1, driftAlpha * (0.78 + 0.22 * Math.pow(crestWave, 0.76)));
                    ctx.translate(st.x - size * 0.076, st.y - size * 0.088);
                    ctx.rotate(snowRot);
                    if (grow !== 1)
                        ctx.scale(grow, grow);
                    ctx.drawImage(crestImg, -crestSize / 2, -crestSize / 2, crestSize, crestSize);
                    ctx.restore();
                }
            }
            else {
                // Level 5 (Towering barchan drift — taller than a character):
                // base body + monumental deep shadow here, topped by an above-token 2.5D canopy in `_syncChunkHighSnow`!
                if (!driftPass || driftPass === 'ao') {
                    const aoSize = size * 1.03;
                    const aoCol = isPureSnow ? '#242e3c' : shadeHex(drawColor, -0.56);
                    const aoImg = BloodAtlas.tinted(kind, variant, aoCol, 2);
                    ctx.save();
                    ctx.globalCompositeOperation = 'source-over';
                    ctx.globalAlpha = Math.min(1, driftAlpha * 0.68);
                    ctx.translate(st.x + size * 0.205, st.y + size * 0.238);
                    ctx.rotate(snowRot);
                    if (grow !== 1)
                        ctx.scale(grow, grow);
                    ctx.drawImage(aoImg, -aoSize / 2, -aoSize / 2, aoSize, aoSize);
                    ctx.restore();
                }
                if (!driftPass || driftPass === 'bank') {
                    const bankSize = size * 1.00;
                    const bankCol = isPureSnow ? '#58687c' : shadeHex(drawColor, -0.38);
                    const bankImg = BloodAtlas.tinted(kind, variant, bankCol, 2);
                    ctx.save();
                    ctx.globalCompositeOperation = 'source-over';
                    ctx.globalAlpha = Math.min(1, driftAlpha * 0.99);
                    ctx.translate(st.x + size * 0.122, st.y + size * 0.142);
                    ctx.rotate(snowRot);
                    if (grow !== 1)
                        ctx.scale(grow, grow);
                    ctx.drawImage(bankImg, -bankSize / 2, -bankSize / 2, bankSize, bankSize);
                    ctx.restore();
                }
                if (!driftPass || driftPass === 'terrace') {
                    const terraceSize = size * 0.97;
                    const terraceCol = isPureSnow ? '#96a4b6' : shadeHex(drawColor, -0.20);
                    const terraceImg = BloodAtlas.tinted(kind, variant, terraceCol, 2);
                    ctx.save();
                    ctx.globalCompositeOperation = 'source-over';
                    ctx.globalAlpha = Math.min(1, driftAlpha * 0.98);
                    ctx.translate(st.x + size * 0.060, st.y + size * 0.070);
                    ctx.rotate(snowRot);
                    if (grow !== 1)
                        ctx.scale(grow, grow);
                    ctx.drawImage(terraceImg, -terraceSize / 2, -terraceSize / 2, terraceSize, terraceSize);
                    ctx.restore();
                }
                if (!driftPass || driftPass === 'plateau') {
                    const plateauSize = size * 0.95;
                    const plateauCol = isPureSnow ? '#eef3fa' : drawColor;
                    const plateauImg = BloodAtlas.tinted(kind, variant, plateauCol, 2);
                    ctx.save();
                    ctx.globalCompositeOperation = 'source-over';
                    ctx.globalAlpha = Math.min(1, driftAlpha);
                    ctx.translate(st.x - size * 0.044, st.y - size * 0.052);
                    ctx.rotate(snowRot);
                    if (grow !== 1)
                        ctx.scale(grow, grow);
                    ctx.drawImage(plateauImg, -plateauSize / 2, -plateauSize / 2, plateauSize, plateauSize);
                    ctx.restore();
                }
                if (!driftPass || driftPass === 'crest') {
                    const crestSize = size * 0.68;
                    const crestCol = isPureSnow ? '#ffffff' : shadeHex(drawColor, 0.22);
                    const crestImg = BloodAtlas.tinted(kind, variant, crestCol, 2);
                    ctx.save();
                    ctx.globalCompositeOperation = 'source-over';
                    ctx.globalAlpha = Math.min(1, driftAlpha * (0.90 + 0.10 * Math.pow(crestWave, 0.72)));
                    ctx.translate(st.x - size * 0.086, st.y - size * 0.100);
                    ctx.rotate(snowRot);
                    if (grow !== 1)
                        ctx.scale(grow, grow);
                    ctx.drawImage(crestImg, -crestSize / 2, -crestSize / 2, crestSize, crestSize);
                    ctx.restore();
                }
            }
        }
        else {
            // Level 1 (Light snow dusting): crisp lacy white frost with gentle ground & buried-blood peek-through
            const effectiveColor = isPureSnow ? snowTone.frost : drawColor;
            const img = BloodAtlas.tinted(kind, variant, effectiveColor, material);
            ctx.globalAlpha = material === 2 ? Math.min(0.82, baseAlpha * 0.88) : baseAlpha;
            ctx.save();
            ctx.globalCompositeOperation = 'source-over';
            ctx.translate(st.x, st.y);
            ctx.rotate(snowRot);
            if (grow !== 1)
                ctx.scale(grow, grow);
            ctx.drawImage(img, -size / 2, -size / 2, size, size);
            ctx.restore();
        }
        ctx.globalAlpha = 1; // RESET IS MANDATORY before the early return below: smears/droplets/
        // snow/mud prints get no satellites, and leaving `globalAlpha < 1` would leak into the
        // overlay's `destination-in` mask, dimming ALL blood on the tile with every bake
        // satellite droplets; droplets, smears, drips, handprints, snow (material === 2), and
        // snow/mud footprints do not get them (snow frost is already baked into the atlas mask).
        // Bloody footprints ("wet step") get 1–2 sparse droplets near the boot
        const isPrint = st.t === STAIN.FOOTPRINT;
        const nDrops = material === 2 ? 0
            : isPrint ? ((material === 0 && stainA >= 0.48) ? 1 + rng.int(2) : 0)
                : st.t === STAIN.POOL ? 2 + rng.int(4)
                    : st.t === STAIN.SPLASH ? 5 + rng.int(9)
                        : st.t === STAIN.SPLAT ? 4 + rng.int(8)
                            : 0;
        if (!nDrops)
            return;
        const dropCount = BloodAtlas.kindCount('droplet');
        ctx.globalAlpha = stainA * 0.9 * alphaMul * (1 - dryFade * dry);
        for (let i = 0; i < nDrops; i++) {
            const angle = isPrint ? st.r + rng.range(-0.9, 0.9)
                : st.t === STAIN.SPLASH
                    ? st.r + rng.range(-0.55, 0.55)
                    : rng.angle();
            const distFrac = isPrint ? rng.range(0.5, 0.72) : rng.range(0.35, 0.62);
            if (!this._sectorAllowed(st, angle, distFrac))
                continue;
            const ds = st.s * (isPrint ? rng.range(0.035, 0.075) : rng.range(0.05, 0.14)) * grow;
            const d = distFrac * st.s * grow;
            const img2 = BloodAtlas.tinted('droplet', rng.int(dropCount), drawColor, material);
            ctx.save();
            ctx.translate(st.x + Math.cos(angle) * d, st.y + Math.sin(angle) * d);
            ctx.rotate(angle);
            ctx.drawImage(img2, -ds / 2, -ds / 2, ds, ds);
            ctx.restore();
        }
        ctx.globalAlpha = 1;
    }
    /**
     * Wall profile: 16 sectors, each hex digit = allowed distance fraction
     * (`f` = unobstructed). Any droplet beyond the sector's allowed fraction is skipped.
     */
    _sectorAllowed(st, angle, distFrac) {
        if (!st.w || st.w.length < 16)
            return true;
        let a = angle % TAU;
        if (a < 0)
            a += TAU;
        const sector = Math.min(15, Math.floor((a / TAU) * 16));
        const allowed = parseInt(st.w[sector], 16) / 15;
        return distFrac <= allowed;
    }
}
