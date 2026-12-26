/**
 * Token wound overlay ("Bloodied") — native Showstopper implementation.
 *
 * Architecture:
 *   1. Pool of 20 smooth vector liquid splatter stamps (448×448, 100% crisp
 *      silhouette built on C¹-continuous quadratic surface-tension splines):
 *      large impact splashes with rounded necks and bulbous droplets,
 *      directional elongated streaks, and teardrop comet sprays.
 *   2. Eight independent splat layers (acting like 8 separate sprites) packed
 *      into three 768×768 RGB textures over opaque #000000 (alpha=1) with
 *      even stratified placement across the token silhouette.
 *   3. Single-pass HLSL/ANGLE-friendly `WoundCoatFilter` shader:
 *      sequential reveal of the 8 splats one by one with true Porter-Duff
 *      (source-over) density accumulation on overlaps and deep arterial
 *      tinting driven by the portrait's luminance relief.
 */
import { MODULE_ID } from '../config.mjs';
import { registerTokenPrepareAnimationMiddleware } from '../core/token-prepare-animation-hook.mjs';
import { hashStr, mintSeed, Rng } from './rng.mjs';
import { parseColor, toHex8, mixHex } from './colors.mjs';
import { sceneWeatherInfo } from './util.mjs';
import { hpPaths } from './vitals.mjs';
import { WARP_FLOATS, getTextureVideoElement, sampleVideoMotionWarp } from './video-motion.mjs';
const STAMP_POOL_COUNT = 20;
const STAMP_DIM = 448;
const COAT_DIM = 512;
const COAT_CACHE_LIMIT = 36;
const TRANSITION_RATE_PER_SEC = 2.5; // full 0→1 splat reveal in 400 ms
const WASH_RATE_PER_SEC = 1.4; // smooth 1→0 water wash in ~700 ms
const DEFAULT_BLOOD_OPACITY = 0.80;
const TAU = Math.PI * 2;
const PENDING_BLOOD_TTL_MS = 2500;
export const TOKEN_BLOOD_FLAG = 'tokenBlood';
export const TOKEN_BLOOD_SEED_FLAG = 'tokenBloodSeed';
export const TOKEN_BLOOD_COLOR_FLAG = 'tokenBloodColor';
/* ------------------------ wound severity curve ------------------------ */
/**
 * S-shaped wound severity curve (0..1) from missing health fraction (0..1).
 */
export function computeWoundSeverity(damageShare) {
    const raw = Number(damageShare);
    if (!(raw > 0))
        return 0;
    if (raw >= 1)
        return 1;
    const smooth = raw * raw * (3 - 2 * raw);
    const blended = 0.20 * raw + 0.80 * Math.pow(smooth, 1.15);
    return blended < 0 ? 0 : blended > 1 ? 1 : blended;
}
let _stampPool = null;
let _stageScratchCanvas = null;
const _coatTripletCache = new Map();
function createCanvas2D(w, h) {
    const cv = document.createElement('canvas');
    cv.width = w;
    cv.height = h;
    return cv;
}
function clampInStamp(v, pad = 12) {
    return Math.max(pad, Math.min(STAMP_DIM - pad, v));
}
/**
 * C¹-smooth closed contour through control-point midpoints (no sharp corners
 * or sawtooth jaggies — mimics real liquid surface tension).
 */
function traceSmoothLoop(ctx, pts) {
    const n = pts.length;
    if (n < 3)
        return;
    const mx0 = (pts[n - 1].x + pts[0].x) * 0.5;
    const my0 = (pts[n - 1].y + pts[0].y) * 0.5;
    ctx.moveTo(mx0, my0);
    for (let i = 0; i < n; i++) {
        const cur = pts[i];
        const nxt = pts[(i + 1) % n];
        ctx.quadraticCurveTo(cur.x, cur.y, (cur.x + nxt.x) * 0.5, (cur.y + nxt.y) * 0.5);
    }
    ctx.closePath();
}
/**
 * Draws a cohesive organic splash blob with rounded finger projections,
 * smooth concave bays, and bulbous droplet tips at the ends of rays.
 */
function fillLiquidSplash(ctx, rng, cx, cy, baseR, fingerCount, stretchX = 1, stretchY = 1, tilt = 0, dirBiasAngle = null, dirBiasBoost = 0) {
    const cosT = Math.cos(tilt);
    const sinT = Math.sin(tilt);
    const mapPt = (lx, ly) => ({
        x: clampInStamp(cx + (lx * stretchX) * cosT - (ly * stretchY) * sinT, 14),
        y: clampInStamp(cy + (lx * stretchX) * sinT + (ly * stretchY) * cosT, 14)
    });
    // Non-uniform angular sectors
    const sectorWeights = [];
    let weightSum = 0;
    for (let i = 0; i < fingerCount; i++) {
        const w = rng.range(0.65, 1.55);
        sectorWeights.push(w);
        weightSum += w;
    }
    const pts = [];
    const bulbs = [];
    let phi = rng.angle();
    for (let i = 0; i < fingerCount; i++) {
        const span = (sectorWeights[i] / weightSum) * TAU;
        const tipA = phi + span * rng.range(0.32, 0.68);
        const bayA = phi + span;
        let bias = 1;
        if (dirBiasAngle !== null) {
            const align = Math.cos((tipA + tilt) - dirBiasAngle);
            bias = 1 + Math.max(0, align) * dirBiasBoost;
        }
        const isLongFinger = rng.chance(0.42);
        const tipR = baseR * bias * (isLongFinger ? rng.range(1.32, 2.25) : rng.range(0.84, 1.24));
        const bayR = baseR * rng.range(0.48, 0.78);
        const shoulderHalf = span * (isLongFinger ? rng.range(0.08, 0.14) : rng.range(0.14, 0.22));
        const shoulderR = tipR * (isLongFinger ? 0.86 : 0.94);
        // Three control points around the finger tip yield a smooth rounded head in the quadratic B-spline
        pts.push(mapPt(Math.cos(tipA - shoulderHalf) * shoulderR, Math.sin(tipA - shoulderHalf) * shoulderR));
        const tipWorld = mapPt(Math.cos(tipA) * tipR, Math.sin(tipA) * tipR);
        pts.push(tipWorld);
        pts.push(mapPt(Math.cos(tipA + shoulderHalf) * shoulderR, Math.sin(tipA + shoulderHalf) * shoulderR));
        // Two control points in the concave bay yield a broad smooth U-saddle
        const bayHalf = span * 0.11;
        pts.push(mapPt(Math.cos(bayA - bayHalf) * (bayR * 1.04), Math.sin(bayA - bayHalf) * (bayR * 1.04)));
        pts.push(mapPt(Math.cos(bayA + bayHalf) * (bayR * 1.04), Math.sin(bayA + bayHalf) * (bayR * 1.04)));
        if (isLongFinger && rng.chance(0.78)) {
            bulbs.push({ x: tipWorld.x, y: tipWorld.y, r: rng.range(3.2, 8.2) });
        }
        phi += span;
    }
    ctx.beginPath();
    traceSmoothLoop(ctx, pts);
    ctx.fill();
    if (bulbs.length) {
        ctx.beginPath();
        for (const b of bulbs) {
            ctx.moveTo(b.x + b.r, b.y);
            ctx.arc(b.x, b.y, b.r, 0, TAU);
        }
        ctx.fill();
    }
}
/**
 * Detached teardrop comet droplet with a thin rounded tail and bulbous head.
 */
function fillTeardropComet(ctx, x0, y0, angle, length, tailR, headR, bend) {
    const dx = Math.cos(angle);
    const dy = Math.sin(angle);
    const nx = -dy;
    const ny = dx;
    const sx = clampInStamp(x0, 14);
    const sy = clampInStamp(y0, 14);
    const hx = clampInStamp(sx + dx * length + nx * bend * length, 16);
    const hy = clampInStamp(sy + dy * length + ny * bend * length, 16);
    const adx = hx - sx;
    const ady = hy - sy;
    const dist = Math.hypot(adx, ady);
    if (dist < headR + 1.5) {
        ctx.beginPath();
        ctx.arc(hx, hy, headR, 0, TAU);
        ctx.fill();
        return;
    }
    const dir = Math.atan2(ady, adx);
    const cx = sx + adx * 0.52 + nx * bend * length * 0.38;
    const cy = sy + ady * 0.52 + ny * bend * length * 0.38;
    ctx.beginPath();
    ctx.arc(sx, sy, tailR, dir + Math.PI * 0.5, dir - Math.PI * 0.5, false);
    ctx.quadraticCurveTo(cx + Math.cos(dir - Math.PI * 0.5) * headR * 0.56, cy + Math.sin(dir - Math.PI * 0.5) * headR * 0.56, hx + Math.cos(dir - Math.PI * 0.5) * headR, hy + Math.sin(dir - Math.PI * 0.5) * headR);
    ctx.arc(hx, hy, headR, dir - Math.PI * 0.5, dir + Math.PI * 0.5, false);
    ctx.quadraticCurveTo(cx + Math.cos(dir + Math.PI * 0.5) * headR * 0.56, cy + Math.sin(dir + Math.PI * 0.5) * headR * 0.56, sx + Math.cos(dir + Math.PI * 0.5) * tailR, sy + Math.sin(dir + Math.PI * 0.5) * tailR);
    ctx.closePath();
    ctx.fill();
}
/**
 * Measured scatter of crisp circular and teardrop satellite droplets (no noisy camo).
 */
function fillSatelliteDrops(ctx, rng, cx, cy, minDist, maxDist, count, coneCenter = 0, coneHalf = Math.PI) {
    ctx.beginPath();
    for (let i = 0; i < count; i++) {
        const phi = coneHalf >= Math.PI
            ? rng.angle()
            : coneCenter + (rng.next() * 2 - 1) * coneHalf;
        const u = Math.pow(rng.next(), 0.72);
        const dist = minDist + u * (maxDist - minDist);
        const px = cx + Math.cos(phi) * dist;
        const py = cy + Math.sin(phi) * dist;
        if (px < 12 || px > STAMP_DIM - 12 || py < 12 || py > STAMP_DIM - 12)
            continue;
        const roll = rng.next();
        let r;
        if (roll < 0.45)
            r = rng.range(1.6, 3.4);
        else if (roll < 0.82)
            r = rng.range(3.5, 6.8);
        else
            r = rng.range(6.9, 11.2) * (1 - u * 0.35);
        if (rng.chance(0.36) && r >= 2.8) {
            const stretch = rng.range(1.22, 1.72);
            ctx.moveTo(px + Math.cos(phi) * r * stretch, py + Math.sin(phi) * r * stretch);
            ctx.ellipse(px, py, r * stretch, r * 0.84, phi, 0, TAU);
        }
        else {
            ctx.moveTo(px + r, py);
            ctx.arc(px, py, r, 0, TAU);
        }
    }
    ctx.fill();
}
/** Bakes a single smooth vector blood stamp (448×448, pure white silhouette alpha=1). */
function bakeSmoothVectorStamp(index) {
    const cv = createCanvas2D(STAMP_DIM, STAMP_DIM);
    const ctx = cv.getContext('2d');
    if (!ctx)
        return cv;
    const rng = new Rng(hashStr(`ss-liquid-splat-v3:${index}`));
    const mid = STAMP_DIM * 0.5;
    ctx.fillStyle = '#ffffff';
    ctx.globalAlpha = 1;
    if (index < 9) {
        // Type 1 (0..8): large classic splat with rounded fingers and flying droplets
        const coreR = rng.range(52, 78);
        const fingers = 9 + rng.int(6);
        const cx = mid + rng.range(-16, 16);
        const cy = mid + rng.range(-16, 16);
        fillLiquidSplash(ctx, rng, cx, cy, coreR, fingers, rng.range(0.86, 1.24), rng.range(0.86, 1.20), rng.angle());
        // Asymmetric lateral lobe merged into the main body
        if (rng.chance(0.70)) {
            const sideA = rng.angle();
            const sideD = coreR * rng.range(0.45, 0.82);
            fillLiquidSplash(ctx, rng, cx + Math.cos(sideA) * sideD, cy + Math.sin(sideA) * sideD, coreR * rng.range(0.46, 0.68), 6 + rng.int(4), rng.range(0.88, 1.18), rng.range(0.88, 1.18), rng.angle());
        }
        const comets = 5 + rng.int(6);
        for (let j = 0; j < comets; j++) {
            const ang = (j / comets) * TAU + rng.range(-0.32, 0.32);
            const startD = coreR * rng.range(0.75, 1.25);
            fillTeardropComet(ctx, cx + Math.cos(ang) * startD, cy + Math.sin(ang) * startD, ang, rng.range(26, 84), rng.range(1.1, 2.8), rng.range(3.0, 6.8), rng.range(-0.15, 0.15));
        }
        fillSatelliteDrops(ctx, rng, cx, cy, coreR * 0.85, STAMP_DIM * 0.45, 42 + rng.int(26));
    }
    else if (index < 15) {
        // Type 2 (9..14): directional oblique impact splash / streak with long tongues
        const dir = rng.angle();
        const coreR = rng.range(42, 64);
        const backX = mid - Math.cos(dir) * rng.range(22, 42);
        const backY = mid - Math.sin(dir) * rng.range(22, 42);
        fillLiquidSplash(ctx, rng, backX, backY, coreR, 8 + rng.int(5), rng.range(1.25, 1.62), rng.range(0.68, 0.88), dir, dir, 0.75);
        // Fan of long comets along the impact direction
        const streaks = 6 + rng.int(5);
        for (let s = 0; s < streaks; s++) {
            const a = dir + rng.range(-0.62, 0.62);
            const d0 = coreR * rng.range(0.55, 1.15);
            fillTeardropComet(ctx, backX + Math.cos(a) * d0, backY + Math.sin(a) * d0, a, rng.range(38, 112), rng.range(1.2, 2.8), rng.range(3.2, 7.4), rng.range(-0.14, 0.14));
        }
        fillSatelliteDrops(ctx, rng, backX, backY, coreR * 0.7, STAMP_DIM * 0.46, 48 + rng.int(24), dir, 0.95);
    }
    else {
        // Type 3 (15..19): pair of expressive medium splats + constellation of large drops
        const pairAng = rng.angle();
        const sep = rng.range(46, 78);
        for (let side = -1; side <= 1; side += 2) {
            const px = mid + Math.cos(pairAng) * sep * side * rng.range(0.7, 1.1);
            const py = mid + Math.sin(pairAng) * sep * side * rng.range(0.7, 1.1);
            const r = rng.range(28, 46);
            fillLiquidSplash(ctx, rng, px, py, r, 7 + rng.int(4), rng.range(0.88, 1.25), rng.range(0.88, 1.25), rng.angle());
            const mini = 2 + rng.int(3);
            for (let m = 0; m < mini; m++) {
                const ma = rng.angle();
                fillTeardropComet(ctx, px + Math.cos(ma) * r * 0.8, py + Math.sin(ma) * r * 0.8, ma, rng.range(22, 64), rng.range(1.0, 2.2), rng.range(2.6, 5.6), rng.range(-0.14, 0.14));
            }
        }
        fillSatelliteDrops(ctx, rng, mid, mid, 16, STAMP_DIM * 0.45, 58 + rng.int(28));
    }
    return cv;
}
function ensureStampPool() {
    if (_stampPool)
        return _stampPool;
    _stampPool = [];
    for (let i = 0; i < STAMP_POOL_COUNT; i++) {
        _stampPool.push(bakeSmoothVectorStamp(i));
    }
    return _stampPool;
}
/**
 * 8 stratified zones around the subject (head/hat, shoulders, chest, arms, hem) —
 * shuffled per token seed so splats never clump onto a single spot.
 */
const BODY_ANCHORS = [
    [0.00, -0.26], // head / upper portrait
    [-0.19, -0.14], // left shoulder
    [0.19, -0.14], // right shoulder
    [-0.08, 0.00], // left chest
    [0.10, 0.03], // right chest
    [-0.22, 0.14], // left arm / flank
    [0.22, 0.14], // right arm / flank
    [0.00, 0.24] // lower torso / hem
];
function bakePackedRgbaCoatTexture(placements, stamps) {
    if (!_stageScratchCanvas || _stageScratchCanvas.width !== COAT_DIM || _stageScratchCanvas.height !== COAT_DIM) {
        _stageScratchCanvas = createCanvas2D(COAT_DIM, COAT_DIM);
    }
    const scrCtx = _stageScratchCanvas.getContext('2d', { willReadFrequently: true }) || _stageScratchCanvas.getContext('2d');
    const canUseBufferTex = Boolean(scrCtx
        && typeof scrCtx.getImageData === 'function'
        && typeof PIXI?.Texture?.fromBuffer === 'function');
    if (canUseBufferTex) {
        const pixelCount = COAT_DIM * COAT_DIM;
        const packed = new Uint8Array(pixelCount * 4);
        for (let ch = 0; ch < 4; ch++) {
            const p = placements[ch];
            if (!p)
                continue;
            scrCtx.globalCompositeOperation = 'source-over';
            scrCtx.clearRect(0, 0, COAT_DIM, COAT_DIM);
            scrCtx.save();
            scrCtx.translate(p.px, p.py);
            scrCtx.rotate(p.rot);
            scrCtx.scale(p.sc * p.mirror, p.sc);
            scrCtx.globalAlpha = 1;
            scrCtx.drawImage(stamps[p.stampIdx], -STAMP_DIM * 0.5, -STAMP_DIM * 0.5);
            scrCtx.restore();
            const src = scrCtx.getImageData(0, 0, COAT_DIM, COAT_DIM).data;
            for (let i = 0; i < src.length; i += 4) {
                const a = src[i + 3];
                if (a)
                    packed[i + ch] = a;
            }
        }
        // NO_PREMULTIPLIED_ALPHA (0) is mandatory so channel A (4th splat) never zeroes R/G/B during WebGL upload.
        // Explicit LINEAR scaleMode prevents PixiJS v7 `BaseTexture.fromBuffer` from defaulting to NEAREST (blocky splats).
        const alphaMode = PIXI.ALPHA_MODES?.NO_PREMULTIPLIED_ALPHA ?? 0;
        const scaleMode = PIXI.SCALE_MODES?.LINEAR ?? 1;
        return PIXI.Texture.fromBuffer(packed, COAT_DIM, COAT_DIM, { alphaMode, scaleMode });
    }
    // Headless / FakeCanvas test fallback (e.g. `_smoke.mjs` without `PIXI.Texture.fromBuffer`)
    const outCv = createCanvas2D(COAT_DIM, COAT_DIM);
    return PIXI.Texture.from(outCv);
}
function _destroyCoatEntry(entry) {
    if (!entry)
        return;
    try {
        entry.coat0?.destroy?.(true);
    }
    catch { /* noop */ }
    try {
        entry.coat1?.destroy?.(true);
    }
    catch { /* noop */ }
}
function _evictUnusedCoats(evictAllUnused = false) {
    if (!_coatTripletCache.size)
        return;
    for (const [key, entry] of [..._coatTripletCache.entries()]) {
        if (!evictAllUnused && _coatTripletCache.size <= COAT_CACHE_LIMIT)
            break;
        if (entry.refs > 0)
            continue;
        _coatTripletCache.delete(key);
        _destroyCoatEntry(entry);
    }
}
function releaseWoundCoatTriplet(entry) {
    if (!entry)
        return;
    entry.refs = Math.max(0, (entry.refs || 0) - 1);
    if (_coatTripletCache.size > COAT_CACHE_LIMIT) {
        _evictUnusedCoats(false);
    }
}
function acquireWoundCoatTriplet(seedKey, focusSpan = 1, retain = false) {
    const quantSpan = Math.round(Math.max(0.52, Math.min(1.0, focusSpan)) * 20) / 20;
    const cacheKey = `${String(seedKey || 'default')}@${quantSpan.toFixed(2)}`;
    const hit = _coatTripletCache.get(cacheKey);
    if (hit && hit.coat0?.valid !== false && hit.coat1?.valid !== false) {
        _coatTripletCache.delete(cacheKey);
        _coatTripletCache.set(cacheKey, hit);
        if (retain)
            hit.refs++;
        return hit;
    }
    const stamps = ensureStampPool();
    // Seed strictly by token identity (NOT focusSpan): resizing or dynamic animation
    // must keep the exact same 8 splatters pinned to their zones instead of reshuffling them.
    const rng = new Rng(hashStr(`ss-wound-triplet-v3:${String(seedKey || 'default')}`));
    // Fisher–Yates shuffle the 8 body zones so wound reveal order is unique per token
    const order = [0, 1, 2, 3, 4, 5, 6, 7];
    for (let i = order.length - 1; i > 0; i--) {
        const j = rng.int(i + 1);
        const tmp = order[i];
        order[i] = order[j];
        order[j] = tmp;
    }
    // Shuffle stamp indices without replacement so all 8 splats on a token have distinct shapes
    const stampIndices = [];
    for (let i = 0; i < STAMP_POOL_COUNT; i++)
        stampIndices.push(i);
    for (let i = stampIndices.length - 1; i > 0; i--) {
        const j = rng.int(i + 1);
        const tmp = stampIndices[i];
        stampIndices[i] = stampIndices[j];
        stampIndices[j] = tmp;
    }
    const list = [];
    for (let k = 0; k < 8; k++) {
        const [ax, ay] = BODY_ANCHORS[order[k]];
        const jx = ax + rng.range(-0.08, 0.08);
        const jy = ay + rng.range(-0.08, 0.08);
        const px = (0.5 + jx * quantSpan) * COAT_DIM;
        const py = (0.49 + jy * quantSpan) * COAT_DIM;
        const baseScale = rng.range(0.68, 1.08);
        list.push({
            stampIdx: stampIndices[k],
            px,
            py,
            rot: rng.angle(),
            sc: (COAT_DIM / STAMP_DIM) * baseScale * quantSpan,
            mirror: rng.sign()
        });
    }
    const triplet = {
        key: cacheKey,
        coat0: bakePackedRgbaCoatTexture([list[0], list[1], list[2], list[3]], stamps),
        coat1: bakePackedRgbaCoatTexture([list[4], list[5], list[6], list[7]], stamps),
        refs: retain ? 1 : 0
    };
    _coatTripletCache.set(cacheKey, triplet);
    if (_coatTripletCache.size > COAT_CACHE_LIMIT) {
        _evictUnusedCoats(false);
    }
    return triplet;
}
/** Pre-build the 20 procedural vector blood stamps so the first hit incurs zero Canvas2D stutter. */
export function warmupWoundStamps() {
    try {
        ensureStampPool();
    }
    catch { /* noop */ }
}
/**
 * Public accessor for a procedural wound map texture by seed (used by smoke tests).
 */
export function acquireWoundCoatTexture(seedKey) {
    return acquireWoundCoatTriplet(seedKey, 1).coat0;
}
/* --------------------- single-pass wound shader --------------------- */
const WOUND_COAT_FRAG = `
varying vec2 vTextureCoord;
uniform sampler2D uSampler;
uniform vec4 inputClamp;
uniform mat3 uMapMatrix;
uniform vec4 uClipRect;
uniform sampler2D uCoat0;
uniform sampler2D uCoat1;
uniform vec3 uPigment;
uniform float uCoatOpacity;
uniform float uSeverity;
uniform vec4 uWarpRect;
uniform vec2 uWarp[16];

void main() {
  vec2 mapUv = (uMapMatrix * vec3(vTextureCoord, 1.0)).xy;
  float inside = step(uClipRect.x, mapUv.x) * step(mapUv.x, uClipRect.z)
               * step(uClipRect.y, mapUv.y) * step(mapUv.y, uClipRect.w);

  // Smooth 4x4 bilinear warp mapped onto the tight character silhouette box (uWarpRect).
  // Zero for static tokens; tracks sub-pixel animated video motion with 0 extra texture taps.
  vec2 boxUv = clamp((mapUv - uWarpRect.xy) * uWarpRect.zw, 0.0, 1.0);
  float gx = clamp((boxUv.x - 0.14) * 4.1666667, 0.0, 3.0);
  float gy = clamp((boxUv.y - 0.14) * 4.1666667, 0.0, 3.0);
  float wx0 = clamp(1.0 - gx, 0.0, 1.0);
  float wx1 = max(0.0, 1.0 - abs(gx - 1.0));
  float wx2 = max(0.0, 1.0 - abs(gx - 2.0));
  float wx3 = clamp(gx - 2.0, 0.0, 1.0);
  float wy0 = clamp(1.0 - gy, 0.0, 1.0);
  float wy1 = max(0.0, 1.0 - abs(gy - 1.0));
  float wy2 = max(0.0, 1.0 - abs(gy - 2.0));
  float wy3 = clamp(gy - 2.0, 0.0, 1.0);
  vec2 wRow0 = uWarp[0]  * wx0 + uWarp[1]  * wx1 + uWarp[2]  * wx2 + uWarp[3]  * wx3;
  vec2 wRow1 = uWarp[4]  * wx0 + uWarp[5]  * wx1 + uWarp[6]  * wx2 + uWarp[7]  * wx3;
  vec2 wRow2 = uWarp[8]  * wx0 + uWarp[9]  * wx1 + uWarp[10] * wx2 + uWarp[11] * wx3;
  vec2 wRow3 = uWarp[12] * wx0 + uWarp[13] * wx1 + uWarp[14] * wx2 + uWarp[15] * wx3;
  vec2 warpShift = wRow0 * wy0 + wRow1 * wy1 + wRow2 * wy2 + wRow3 * wy3;

  vec4 portrait = texture2D(uSampler, clamp(vTextureCoord, inputClamp.xy, inputClamp.zw));
  vec2 uv = clamp(mapUv - warpShift, 0.0, 1.0);
  vec4 c0 = texture2D(uCoat0, uv);
  vec4 c1 = texture2D(uCoat1, uv);

  // Crisp anti-aliased cutoff along the token art silhouette (~0.73 threshold)
  float silhouette = smoothstep(0.65, 0.80, portrait.a) * inside;

  // Sequential reveal of all 8 independent spatters one by one (0..7)
  float scaled = uSeverity * 8.0;
  vec4 w0 = clamp(scaled - vec4(0.0, 1.0, 2.0, 3.0), 0.0, 1.0);
  vec4 w1 = clamp(scaled - vec4(4.0, 5.0, 6.0, 7.0), 0.0, 1.0);

  // Porter-Duff (source-over) compositing of 8 spatters: 100% crisp edge + overlap buildup
  vec4 a0 = c0 * w0 * uCoatOpacity;
  vec4 a1 = c1 * w1 * uCoatOpacity;

  float rem = (1.0 - a0.r) * (1.0 - a0.g) * (1.0 - a0.b) * (1.0 - a0.a)
            * (1.0 - a1.r) * (1.0 - a1.g) * (1.0 - a1.b) * (1.0 - a1.a);
  float coatAlpha = (1.0 - rem) * silhouette;

  // Arterial shading driven by portrait luminance: darker over lineart and shadows,
  // deep crimson on bright skin (without blowing out into neon orange)
  vec3 baseRgb = clamp(portrait.rgb / max(portrait.a, 0.001), 0.0, 1.0);
  float luma = dot(baseRgb, vec3(0.299, 0.587, 0.114));
  float relief = mix(0.46, 1.06, smoothstep(0.02, 0.86, luma));

  // Coagulated darkening where multiple spatters overlap
  float stackHits = dot(c0, w0) + dot(c1, w1);
  float stackShade = mix(1.0, 0.80, clamp((stackHits - 1.0) * 0.45, 0.0, 1.0));

  vec3 outRgb = clamp(uPigment * (relief * stackShade), 0.0, 1.0);
  gl_FragColor = vec4(outRgb * coatAlpha, coatAlpha);
}
`;
let _WoundCoatFilterClass = null;
function getWoundCoatFilterClass() {
    if (_WoundCoatFilterClass)
        return _WoundCoatFilterClass;
    class WoundCoatFilter extends PIXI.Filter {
        constructor(sprite, triplet) {
            let mat = null;
            try {
                mat = new PIXI.Matrix();
            }
            catch { /* smoke harness without Matrix */ }
            super(undefined, WOUND_COAT_FRAG, {
                uMapMatrix: mat,
                uClipRect: new Float32Array([0, 0, 1, 1]),
                uCoat0: triplet.coat0,
                uCoat1: triplet.coat1,
                uPigment: new Float32Array([0.66, 0.06, 0.09]),
                uCoatOpacity: DEFAULT_BLOOD_OPACITY,
                uSeverity: 0,
                uWarpRect: new Float32Array([0, 0, 1, 1]),
                uWarp: new Float32Array(WARP_FLOATS)
            });
            this.targetSprite = sprite;
            this.padding = 0;
            const res = canvas?.app?.renderer?.resolution;
            if (res)
                this.resolution = res;
        }
        apply(filterManager, input, output, clearMode, state) {
            try {
                const m = this.uniforms?.uMapMatrix;
                if (m && this.targetSprite && !this.targetSprite.destroyed
                    && typeof filterManager?.calculateSpriteMatrix === 'function') {
                    filterManager.calculateSpriteMatrix(m, this.targetSprite);
                }
            }
            catch { /* sprite already detached from stage */ }
            super.apply(filterManager, input, output, clearMode, state);
        }
        destroy() {
            this.targetSprite = null;
            super.destroy();
        }
    }
    _WoundCoatFilterClass = WoundCoatFilter;
    return _WoundCoatFilterClass;
}
/* ----------------------- child sprite on token mesh ----------------------- */
function computeTokenFocusSpan(token) {
    // Derive pop-out zoom strictly from the document's static texture scale rather than
    // live `token.mesh.width`: movement animations (walk squash/stretch, jump, fly,
    // elevation perspective) mutate `mesh.scale` and `mesh.angle` every frame and would
    // otherwise thrash the focus span and rebake coat textures mid-stride.
    const tex = token?.document?.texture;
    const sx = Math.abs(Number(tex?.scaleX) || 1);
    const sy = Math.abs(Number(tex?.scaleY) || 1);
    const docRatio = Math.max(sx, sy);
    if (docRatio > 1.12) {
        const zoomRatio = Math.min(3.0, docRatio);
        return Math.max(0.58, Math.min(1.0, 1 / Math.pow(zoomRatio, 0.58)));
    }
    return 1.0;
}
class WoundCoatSprite extends PIXI.Sprite {
    constructor(token, seedOverride) {
        super(PIXI.Texture.EMPTY);
        this.name = 'ssWoundCoat';
        this.eventMode = 'none';
        this.interactiveChildren = false;
        this.anchor.set(0.5, 0.5);
        this.tokenRef = token;
        this.currentSeverity = 0;
        this.goalSeverity = 0;
        this._activeRate = TRANSITION_RATE_PER_SEC;
        this._gOrigW = NaN;
        this._gOrigH = NaN;
        this._gAx = NaN;
        this._gAy = NaN;
        this._gRingAdj = NaN;
        this._gPadX = NaN;
        this._gPadY = NaN;
        this._gFlipX = 0;
        this._gFlipY = 0;
        this._videoEl = null;
        this._hasActiveWarp = false;
        this._lastVideoTime = -1;
        const seedId = seedOverride || getTokenBloodSeed(token);
        const span = computeTokenFocusSpan(token);
        this.activeSeedId = seedId;
        this.activeSpanKey = Math.round(span * 20);
        const triplet = acquireWoundCoatTriplet(seedId, span, true);
        this._coatEntry = triplet;
        const FilterCls = getWoundCoatFilterClass();
        this.coatFilter = new FilterCls(this, triplet);
        this.filters = [this.coatFilter];
        this._tickStep = () => this._advanceSeverity();
    }
    updatePigment(rgba) {
        const u = this.coatFilter?.uniforms;
        if (!u)
            return;
        u.uPigment[0] = Math.max(0, Math.min(1, (Number(rgba.r) || 0) / 255));
        u.uPigment[1] = Math.max(0, Math.min(1, (Number(rgba.g) || 0) / 255));
        u.uPigment[2] = Math.max(0, Math.min(1, (Number(rgba.b) || 0) / 255));
        const alpha = rgba.a !== undefined ? Number(rgba.a) : DEFAULT_BLOOD_OPACITY;
        u.uCoatOpacity = Math.max(0.15, Math.min(0.92, alpha * 0.94));
    }
    driveSeverity(goal, smoothTransition) {
        const clamped = goal < 0 ? 0 : goal > 1 ? 1 : goal;
        if (Math.abs(clamped - this.goalSeverity) <= 0.0005 && Math.abs(clamped - this.currentSeverity) <= 0.0005) {
            this._commitSeverity();
            return;
        }
        const diff = clamped - this.currentSeverity;
        this.goalSeverity = clamped;
        canvas?.app?.ticker?.remove?.(this._tickStep);
        if (smoothTransition && Math.abs(diff) > 0.004 && canvas?.app?.ticker) {
            let gradualRain = false;
            if (diff < 0 && Math.abs(diff) <= 0.16) {
                if (clamped > 0) {
                    gradualRain = true;
                }
                else {
                    try {
                        gradualRain = Boolean(sceneWeatherInfo(canvas?.scene).rain);
                    }
                    catch {
                        gradualRain = false;
                    }
                }
            }
            this._activeRate = gradualRain
                ? Math.max(0.012, Math.abs(diff) / 2.8)
                : (diff < 0 ? WASH_RATE_PER_SEC : TRANSITION_RATE_PER_SEC);
            canvas.app.ticker.add(this._tickStep);
        }
        else {
            this.currentSeverity = clamped;
            this._commitSeverity();
        }
    }
    _advanceSeverity() {
        if (this.destroyed) {
            canvas?.app?.ticker?.remove?.(this._tickStep);
            return;
        }
        const rawDms = canvas?.app?.ticker?.deltaMS;
        const dtSec = Math.min(Math.max((Number.isFinite(rawDms) ? rawDms : 16.67) / 1000, 0), 0.1);
        const diff = this.goalSeverity - this.currentSeverity;
        const rate = this._activeRate || (diff < 0 ? WASH_RATE_PER_SEC : TRANSITION_RATE_PER_SEC);
        const maxStep = rate * dtSec;
        if (Math.abs(diff) <= maxStep) {
            this.currentSeverity = this.goalSeverity;
            canvas?.app?.ticker?.remove?.(this._tickStep);
        }
        else {
            this.currentSeverity += Math.sign(diff) * maxStep;
        }
        this._commitSeverity();
    }
    _commitSeverity() {
        const active = this.currentSeverity > 0.002;
        this.visible = active && this.texture !== PIXI.Texture.EMPTY;
        if (this.coatFilter?.uniforms) {
            this.coatFilter.uniforms.uSeverity = this.currentSeverity;
        }
    }
    _updateVideoWarp(video) {
        const uniforms = this.coatFilter?.uniforms;
        const uWarp = uniforms?.uWarp;
        if (!uWarp)
            return;
        const t = Number(video.currentTime);
        if (this._hasActiveWarp && Number.isFinite(t) && t === this._lastVideoTime)
            return;
        const active = sampleVideoMotionWarp(video, uWarp, this.texture, uniforms.uWarpRect);
        if (active) {
            this._hasActiveWarp = true;
            this._lastVideoTime = Number.isFinite(t) ? t : -1;
        }
        else if (this._hasActiveWarp) {
            uWarp.fill(0);
            this._hasActiveWarp = false;
            this._lastVideoTime = -1;
        }
    }
    render(renderer) {
        const hostMesh = this.parent;
        const eraseMode = PIXI.BLEND_MODES?.ERASE;
        if (eraseMode !== undefined) {
            if (hostMesh?.blendMode === eraseMode)
                return;
            const topFilter = renderer?.filter?.defaultFilterStack?.at?.(-1);
            if (topFilter?.target === hostMesh && topFilter?.filters?.at?.(-1)?.blendMode === eraseMode) {
                return;
            }
        }
        // Catch async texture swaps (e.g. Multiple Rings replacing static art with a video subject)
        if (hostMesh?.texture && hostMesh.texture !== this.texture && hostMesh.texture.valid) {
            this.alignWithHostMesh();
            if (!this.visible)
                return;
        }
        const video = this._videoEl;
        if (video) {
            this._updateVideoWarp(video);
        }
        super.render(renderer);
    }
    alignWithHostMesh(opts) {
        const token = this.tokenRef;
        const mesh = token?.mesh;
        if (!mesh || mesh.destroyed || this.destroyed)
            return;
        if (this.parent !== mesh) {
            mesh.addChild(this);
        }
        const artTex = mesh.texture;
        if (!artTex?.valid || artTex === PIXI.Texture.EMPTY) {
            this.visible = false;
            return;
        }
        if (this.texture !== artTex) {
            this.texture = artTex;
            this._videoEl = getTextureVideoElement(artTex);
            this._lastVideoTime = -1;
            if (!this._videoEl && this._hasActiveWarp) {
                const u = this.coatFilter?.uniforms;
                u?.uWarp?.fill(0);
                if (u?.uWarpRect) {
                    u.uWarpRect[0] = 0;
                    u.uWarpRect[1] = 0;
                    u.uWarpRect[2] = 1;
                    u.uWarpRect[3] = 1;
                }
                this._hasActiveWarp = false;
            }
        }
        const span = computeTokenFocusSpan(token);
        const spanKey = Math.round(span * 20);
        const checkSeed = opts?.checkSeed !== false;
        const storedSeed = opts?.seedOverride || (checkSeed ? _readStoredBloodSeed(token) : undefined);
        const targetSeed = storedSeed || this.activeSeedId;
        if ((spanKey !== this.activeSpanKey || targetSeed !== this.activeSeedId) && this.coatFilter?.uniforms) {
            this.activeSpanKey = spanKey;
            this.activeSeedId = targetSeed;
            const prevEntry = this._coatEntry;
            const triplet = acquireWoundCoatTriplet(targetSeed, span, true);
            this._coatEntry = triplet;
            this.coatFilter.uniforms.uCoat0 = triplet.coat0;
            this.coatFilter.uniforms.uCoat1 = triplet.coat1;
            if (prevEntry)
                releaseWoundCoatTriplet(prevEntry);
        }
        const PBSS = foundry?.canvas?.rendering?.shaders?.PrimaryBaseSamplerShader;
        const ringShaderActive = Boolean(token.hasDynamicRing && (!PBSS || mesh.shader?.constructor !== PBSS));
        const ringScaleAdj = (ringShaderActive && Number(token.ring?.textureScaleAdjustment)) || 1;
        const origW = Number(artTex.orig?.width || artTex.width) || 1;
        const origH = Number(artTex.orig?.height || artTex.height) || 1;
        const ax = Number(mesh.anchor?.x ?? 0.5);
        const ay = Number(mesh.anchor?.y ?? 0.5);
        const padX = Number(mesh.paddingX) || 0;
        const padY = Number(mesh.paddingY) || 0;
        // Transition target meshes are rendered unflipped into `renderTexture` (Foundry's
        // `TextureTransitionFilter` projects that snapshot onto the live `token.mesh`, which
        // already carries any negative document `scaleX`/`scaleY`), so never double-flip them.
        let flipX = 1;
        let flipY = 1;
        if (!opts?.isTransitionTarget) {
            const texDoc = token.document?.texture ?? {};
            const meshMirX = (Number(mesh.scale?.x) || 1) < 0;
            const meshMirY = (Number(mesh.scale?.y) || 1) < 0;
            const docMirX = (Number(texDoc.scaleX) || 1) < 0;
            const docMirY = (Number(texDoc.scaleY) || 1) < 0;
            flipX = docMirX !== meshMirX ? -1 : 1;
            flipY = docMirY !== meshMirY ? -1 : 1;
        }
        if (origW !== this._gOrigW || origH !== this._gOrigH ||
            ax !== this._gAx || ay !== this._gAy ||
            ringScaleAdj !== this._gRingAdj ||
            padX !== this._gPadX || padY !== this._gPadY ||
            flipX !== this._gFlipX || flipY !== this._gFlipY) {
            this._gOrigW = origW;
            this._gOrigH = origH;
            this._gAx = ax;
            this._gAy = ay;
            this._gRingAdj = ringScaleAdj;
            this._gPadX = padX;
            this._gPadY = padY;
            this._gFlipX = flipX;
            this._gFlipY = flipY;
            const cx = (0.5 - ax) * origW;
            const cy = (0.5 - ay) * origH;
            this.position.set(cx, cy);
            this.scale.set(flipX / ringScaleAdj, flipY / ringScaleAdj);
            const spanW = origW / ringScaleAdj;
            const spanH = origH / ringScaleAdj;
            const meshL = -ax * origW - padX;
            const meshR = (1 - ax) * origW + padX;
            const meshT = -ay * origH - padY;
            const meshB = (1 - ay) * origH + padY;
            let u0 = Math.max(0, (meshL - (cx - spanW * 0.5)) / spanW);
            let u1 = Math.min(1, (meshR - (cx - spanW * 0.5)) / spanW);
            let v0 = Math.max(0, (meshT - (cy - spanH * 0.5)) / spanH);
            let v1 = Math.min(1, (meshB - (cy - spanH * 0.5)) / spanH);
            if (flipX < 0) {
                const tmp = 1 - u1;
                u1 = 1 - u0;
                u0 = tmp;
            }
            if (flipY < 0) {
                const tmp = 1 - v1;
                v1 = 1 - v0;
                v0 = tmp;
            }
            const clip = this.coatFilter?.uniforms?.uClipRect;
            if (clip) {
                clip[0] = u0;
                clip[1] = v0;
                clip[2] = u1;
                clip[3] = v1;
            }
        }
        this._commitSeverity();
    }
    destroy(options) {
        canvas?.app?.ticker?.remove?.(this._tickStep);
        this.texture = PIXI.Texture.EMPTY;
        this._videoEl = null;
        this._hasActiveWarp = false;
        this._lastVideoTime = -1;
        if (this.coatFilter) {
            try {
                this.coatFilter.destroy();
            }
            catch { /* noop */ }
            this.coatFilter = null;
        }
        if (this._coatEntry) {
            releaseWoundCoatTriplet(this._coatEntry);
            this._coatEntry = null;
        }
        this.filters = null;
        this.tokenRef = null;
        super.destroy(options);
    }
}
/* ------------------------- persistent token blood state ------------------------- */
const _activeCoats = new WeakMap();
const _pendingBlood = new Map();
const _writeSeq = new Map();
const _writeLocks = new Map();
function _normalizeHex8(color) {
    if (!color)
        return null;
    if (typeof color === 'string') {
        const parsed = parseColor(color);
        return parsed ? toHex8(parsed) : null;
    }
    if (typeof color === 'object' && Number.isFinite(Number(color.r)) && Number.isFinite(Number(color.g)) && Number.isFinite(Number(color.b))) {
        return toHex8({
            r: Number(color.r),
            g: Number(color.g),
            b: Number(color.b),
            a: Number.isFinite(Number(color.a)) ? Number(color.a) : DEFAULT_BLOOD_OPACITY
        });
    }
    return null;
}
function _clampBlood(v) {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0.001)
        return 0;
    if (n >= 1)
        return 1;
    return Math.round(n * 1000) / 1000;
}
function _resolveBloodCarrier(tokenOrDoc) {
    if (!tokenOrDoc)
        return { doc: null, actor: null, carrier: null, token: null };
    const isTokenDoc = tokenOrDoc.documentName === 'Token'
        || typeof tokenOrDoc.actorLink === 'boolean'
        || Boolean(tokenOrDoc.scene);
    const isTokenObj = !isTokenDoc && Boolean(tokenOrDoc.document && tokenOrDoc.document !== tokenOrDoc);
    const doc = isTokenObj ? tokenOrDoc.document : (isTokenDoc ? tokenOrDoc : null);
    const token = isTokenObj ? tokenOrDoc : (doc?.object ?? null);
    // Never force Foundry v14 lazy `ActorDelta` materialization (`doc.isLazyDelta`) for unlinked NPCs:
    // unlinked tokens persist blood flags directly on `doc`, so reading `token.actor` is pure wasted work (+ DAE/MidiQOL spike)!
    if (doc && !doc.actorLink && doc.isLazyDelta) {
        return { doc, actor: null, carrier: doc, token };
    }
    const actor = isTokenObj
        ? (tokenOrDoc.actor ?? doc?.actor ?? null)
        : (isTokenDoc ? (doc?.actor ?? null) : tokenOrDoc);
    // Linked tokens (e.g. player characters) persist blood on the Actor so it survives scene transitions;
    // unlinked tokens (NPC clones) store blood per TokenDocument.
    const carrier = doc ? (doc.actorLink && actor ? actor : doc) : actor;
    return { doc, actor, carrier, token };
}
function _carrierKey(carrier) {
    if (!carrier)
        return null;
    if (typeof carrier.uuid === 'string' && carrier.uuid)
        return carrier.uuid;
    if (typeof carrier.id === 'string' && carrier.id)
        return `${carrier.documentName ?? 'doc'}:${carrier.id}`;
    return null;
}
function _readFlagLevel(target) {
    if (!target)
        return undefined;
    let raw;
    try {
        if (typeof target.getFlag === 'function')
            raw = target.getFlag(MODULE_ID, TOKEN_BLOOD_FLAG);
        else
            raw = target.flags?.[MODULE_ID]?.[TOKEN_BLOOD_FLAG];
    }
    catch {
        return undefined;
    }
    const n = Number(raw);
    return Number.isFinite(n) ? _clampBlood(n) : undefined;
}
function _readFlagSeed(target) {
    if (!target)
        return undefined;
    let raw;
    try {
        if (typeof target.getFlag === 'function')
            raw = target.getFlag(MODULE_ID, TOKEN_BLOOD_SEED_FLAG);
        else
            raw = target.flags?.[MODULE_ID]?.[TOKEN_BLOOD_SEED_FLAG];
    }
    catch {
        return undefined;
    }
    if (raw === undefined || raw === null)
        return undefined;
    const s = String(raw).trim();
    return s ? s : undefined;
}
function _readFlagColor(target) {
    if (!target)
        return undefined;
    let raw;
    try {
        if (typeof target.getFlag === 'function')
            raw = target.getFlag(MODULE_ID, TOKEN_BLOOD_COLOR_FLAG);
        else
            raw = target.flags?.[MODULE_ID]?.[TOKEN_BLOOD_COLOR_FLAG];
    }
    catch {
        return undefined;
    }
    if (typeof raw !== 'string')
        return undefined;
    return _normalizeHex8(raw) ?? undefined;
}
function _inFlightPending(carrier) {
    const key = _carrierKey(carrier);
    if (!key || !_writeLocks.has(key))
        return null;
    const p = _pendingBlood.get(key);
    return (p && Date.now() - p.at < PENDING_BLOOD_TTL_MS) ? p : null;
}
/** Read the persisted blood coat color (#rrggbbaa) of a token or actor, or null if using own blood color. */
export function getTokenBloodColor(tokenOrDoc) {
    const { doc, actor, carrier } = _resolveBloodCarrier(tokenOrDoc);
    if (!carrier)
        return null;
    const inFlight = _inFlightPending(carrier);
    if (inFlight)
        return inFlight.value > 0 && !inFlight.clearColor ? inFlight.color : null;
    const primary = _readFlagColor(carrier);
    if (primary !== undefined)
        return primary;
    if (doc && carrier === actor) {
        const fallback = _readFlagColor(doc);
        if (fallback !== undefined)
            return fallback;
    }
    return null;
}
function _ownTokenHex8(tokenOrDoc) {
    try {
        const fn = globalThis.showstopper?.blood?.tokenColor;
        if (typeof fn === 'function') {
            const res = fn(tokenOrDoc);
            if (res && typeof res === 'object')
                return _normalizeHex8(res);
        }
    }
    catch { /* noop */ }
    return null;
}
function _readStoredBloodSeed(tokenOrDoc) {
    const { doc, actor, carrier } = _resolveBloodCarrier(tokenOrDoc);
    if (!carrier)
        return undefined;
    const inFlight = _inFlightPending(carrier);
    if (inFlight)
        return inFlight.value > 0 ? (inFlight.seed ?? undefined) : undefined;
    const primary = _readFlagSeed(carrier);
    if (primary !== undefined)
        return primary;
    if (doc && carrier === actor) {
        return _readFlagSeed(doc);
    }
    return undefined;
}
/**
 * Resolve the splatter pattern seed for a token or actor:
 * prefers the persisted `tokenBloodSeed` flag (so copies and scene transitions keep
 * the exact same splatter pattern until washed), falling back to the document ID.
 */
export function getTokenBloodSeed(tokenOrDoc) {
    const stored = _readStoredBloodSeed(tokenOrDoc);
    if (stored)
        return stored;
    return String((tokenOrDoc?.documentName === 'Token' ? tokenOrDoc.id : tokenOrDoc?.document?.id) ?? tokenOrDoc?.id ?? 'token');
}
/** Read the persisted blood coat level (0..1) of a token or actor (independent of current HP). */
export function getTokenBlood(tokenOrDoc) {
    const { doc, actor, carrier } = _resolveBloodCarrier(tokenOrDoc);
    if (!carrier)
        return 0;
    const inFlight = _inFlightPending(carrier);
    if (inFlight)
        return inFlight.value;
    const primary = _readFlagLevel(carrier);
    if (primary !== undefined)
        return primary;
    if (doc && carrier === actor) {
        const fallback = _readFlagLevel(doc);
        if (fallback !== undefined)
            return fallback;
    }
    return 0;
}
/**
 * Compute how much blood coat (0..1) a hit adds to the token:
 * independent of the bleeding HP threshold, scaled by damage share and damage profile.
 */
export function computeHitBloodGain(impact, dead = false, profileVol = 1) {
    const numVol = Number(profileVol);
    if (Number.isFinite(numVol) && numVol <= 0)
        return 0;
    const clampedImpact = Math.max(0, Math.min(1, Number(impact) || 0));
    const volK = Math.max(0.35, Number.isFinite(numVol) ? numVol : 1);
    const base = Math.max(0.125, clampedImpact * 1.15) * volK;
    return dead ? Math.max(base, 0.35) : base;
}
function _refreshCarrierVisuals(doc, actor, token, animate = true) {
    if (doc?.actorLink && actor && typeof actor.getActiveTokens === 'function') {
        for (const t of actor.getActiveTokens() ?? []) {
            updateTokenWoundCoat(t, { animate });
        }
        return;
    }
    const liveTok = token ?? (doc?.id ? canvas?.tokens?.get?.(doc.id) : null);
    if (liveTok)
        updateTokenWoundCoat(liveTok, { animate });
}
async function _writeBloodFlags(target, level, seed, color = null, clearColor = false) {
    if (!target)
        return;
    if (level <= 0) {
        const hasLevel = _readFlagLevel(target) !== undefined;
        const hasSeed = _readFlagSeed(target) !== undefined;
        const hasColor = _readFlagColor(target) !== undefined;
        if (!hasLevel && !hasSeed && !hasColor)
            return;
        if (typeof target.update === 'function') {
            const patch = {};
            if (hasLevel)
                patch[`flags.${MODULE_ID}.-=${TOKEN_BLOOD_FLAG}`] = null;
            if (hasSeed)
                patch[`flags.${MODULE_ID}.-=${TOKEN_BLOOD_SEED_FLAG}`] = null;
            if (hasColor)
                patch[`flags.${MODULE_ID}.-=${TOKEN_BLOOD_COLOR_FLAG}`] = null;
            await target.update(patch);
            return;
        }
        if (typeof target.unsetFlag === 'function') {
            const ops = [];
            if (hasLevel)
                ops.push(target.unsetFlag(MODULE_ID, TOKEN_BLOOD_FLAG));
            if (hasSeed)
                ops.push(target.unsetFlag(MODULE_ID, TOKEN_BLOOD_SEED_FLAG));
            if (hasColor)
                ops.push(target.unsetFlag(MODULE_ID, TOKEN_BLOOD_COLOR_FLAG));
            await Promise.all(ops);
            return;
        }
        if (target.flags?.[MODULE_ID]) {
            delete target.flags[MODULE_ID][TOKEN_BLOOD_FLAG];
            delete target.flags[MODULE_ID][TOKEN_BLOOD_SEED_FLAG];
            delete target.flags[MODULE_ID][TOKEN_BLOOD_COLOR_FLAG];
        }
        return;
    }
    const writeSeed = Boolean(seed && _readFlagSeed(target) !== seed);
    const unsetColor = Boolean(clearColor && _readFlagColor(target) !== undefined);
    const writeColor = Boolean(!clearColor && color && _readFlagColor(target) !== color);
    if (typeof target.update === 'function') {
        const patch = { [`flags.${MODULE_ID}.${TOKEN_BLOOD_FLAG}`]: level };
        if (writeSeed)
            patch[`flags.${MODULE_ID}.${TOKEN_BLOOD_SEED_FLAG}`] = seed;
        if (unsetColor)
            patch[`flags.${MODULE_ID}.-=${TOKEN_BLOOD_COLOR_FLAG}`] = null;
        else if (writeColor)
            patch[`flags.${MODULE_ID}.${TOKEN_BLOOD_COLOR_FLAG}`] = color;
        await target.update(patch);
        return;
    }
    if (typeof target.setFlag === 'function') {
        const ops = [target.setFlag(MODULE_ID, TOKEN_BLOOD_FLAG, level)];
        if (writeSeed)
            ops.push(target.setFlag(MODULE_ID, TOKEN_BLOOD_SEED_FLAG, seed));
        if (unsetColor && typeof target.unsetFlag === 'function')
            ops.push(target.unsetFlag(MODULE_ID, TOKEN_BLOOD_COLOR_FLAG));
        else if (writeColor)
            ops.push(target.setFlag(MODULE_ID, TOKEN_BLOOD_COLOR_FLAG, color));
        await Promise.all(ops);
        return;
    }
    target.flags = target.flags ?? {};
    target.flags[MODULE_ID] = {
        ...(target.flags[MODULE_ID] ?? {}),
        [TOKEN_BLOOD_FLAG]: level,
        ...(writeSeed ? { [TOKEN_BLOOD_SEED_FLAG]: seed } : {}),
        ...(writeColor ? { [TOKEN_BLOOD_COLOR_FLAG]: color } : {})
    };
    if (unsetColor)
        delete target.flags[MODULE_ID][TOKEN_BLOOD_COLOR_FLAG];
}
/** Set a token's persisted blood coat level (0..1, GM only) and optional blood color (#rrggbbaa or null to reset). */
export async function setTokenBlood(tokenOrDoc, amount, { color = undefined } = {}) {
    if (!game?.user?.isGM)
        return getTokenBlood(tokenOrDoc);
    const { doc, actor, carrier, token } = _resolveBloodCarrier(tokenOrDoc);
    if (!carrier)
        return 0;
    const clamped = _clampBlood(amount);
    const key = _carrierKey(carrier);
    const pending = key ? _pendingBlood.get(key) : null;
    const freshPending = pending && Date.now() - pending.at < PENDING_BLOOD_TTL_MS ? pending : null;
    const seed = clamped > 0
        ? (_readStoredBloodSeed(tokenOrDoc) ?? freshPending?.seed ?? String(mintSeed()))
        : null;
    const inheritedClearColor = Boolean(freshPending?.clearColor && color === undefined);
    const resetColor = color === null || inheritedClearColor;
    const explicitColor = resetColor ? null : _normalizeHex8(color);
    const nextColor = clamped > 0
        ? (resetColor ? null : (explicitColor ?? freshPending?.color ?? getTokenBloodColor(tokenOrDoc) ?? null))
        : null;
    const prevLock = key ? _writeLocks.get(key) : null;
    let seq = 0;
    let releaseLock = null;
    if (key) {
        _pendingBlood.set(key, { value: clamped, seed, color: nextColor, clearColor: resetColor, at: Date.now() });
        seq = (_writeSeq.get(key) ?? 0) + 1;
        _writeSeq.set(key, seq);
        const lockPromise = new Promise((res) => { releaseLock = res; });
        _writeLocks.set(key, lockPromise);
    }
    try {
        // Serialize concurrent writes per carrier without adding an extra microtask when idle:
        // if an older write is still in flight, wait for it and skip obsolete intermediate states.
        if (prevLock) {
            await prevLock;
            if (key && _writeSeq.get(key) !== seq)
                return _pendingBlood.get(key)?.value ?? clamped;
        }
        await _writeBloodFlags(carrier, clamped, seed, nextColor, resetColor);
        if (key && _writeSeq.get(key) !== seq)
            return _pendingBlood.get(key)?.value ?? clamped;
        if (clamped <= 0 && doc && carrier !== doc) {
            await _writeBloodFlags(doc, 0, null, null, false);
        }
    }
    catch { /* noop */ }
    finally {
        if (key && _writeSeq.get(key) === seq)
            _writeLocks.delete(key);
        releaseLock?.();
    }
    _refreshCarrierVisuals(doc, actor, token, true);
    return clamped;
}
/** Accumulate additional blood coat (0..1) on a token (GM only, coalesced against rapid hits). */
export async function addTokenBlood(tokenOrDoc, delta, { minFloor = 0, color = undefined } = {}) {
    if (!game?.user?.isGM)
        return getTokenBlood(tokenOrDoc);
    const { carrier } = _resolveBloodCarrier(tokenOrDoc);
    if (!carrier)
        return 0;
    const key = _carrierKey(carrier);
    const pending = key ? _pendingBlood.get(key) : null;
    const freshPending = pending && Date.now() - pending.at < PENDING_BLOOD_TTL_MS ? pending : null;
    const base = freshPending ? freshPending.value : getTokenBlood(tokenOrDoc);
    const add = Math.max(0, Number(delta) || 0);
    const floor = Math.max(0, Math.min(1, Number(minFloor) || 0));
    const next = _clampBlood(Math.max(base + add, floor));
    const incomingColor = _normalizeHex8(color);
    const currentColor = freshPending
        ? (freshPending.clearColor ? null : freshPending.color)
        : (getTokenBloodColor(tokenOrDoc) ?? null);
    let blendedColor;
    if (incomingColor) {
        if (base <= 0.001) {
            blendedColor = incomingColor;
        }
        else {
            const existing = currentColor ?? _ownTokenHex8(tokenOrDoc);
            if (!existing || existing === incomingColor) {
                blendedColor = incomingColor;
            }
            else {
                const effectiveAdd = Math.max(add, next - base);
                const mixWeight = Math.max(0.15, Math.min(0.85, effectiveAdd / Math.max(0.001, base + effectiveAdd)));
                blendedColor = mixHex(existing, incomingColor, mixWeight);
            }
        }
    }
    const colorChanged = Boolean(blendedColor && blendedColor !== currentColor && add >= 0.06);
    if (next <= base + 0.0005 && !colorChanged)
        return base;
    const applyColor = (colorChanged || base <= 0.001) && blendedColor;
    return setTokenBlood(tokenOrDoc, Math.max(base, next), applyColor ? { color: blendedColor } : {});
}
/** Gradually reduce persisted blood coat (0..1) on a token (GM only, coalesced with hits). */
export async function reduceTokenBlood(tokenOrDoc, delta) {
    if (!game?.user?.isGM)
        return getTokenBlood(tokenOrDoc);
    const { carrier } = _resolveBloodCarrier(tokenOrDoc);
    if (!carrier)
        return 0;
    const key = _carrierKey(carrier);
    const pending = key ? _pendingBlood.get(key) : null;
    const base = (pending && Date.now() - pending.at < PENDING_BLOOD_TTL_MS)
        ? pending.value
        : getTokenBlood(tokenOrDoc);
    if (base <= 0)
        return 0;
    const sub = Math.max(0, Number(delta) || 0);
    if (!(sub > 0))
        return base;
    const rawNext = base - sub;
    const next = rawNext <= 0.015 ? 0 : _clampBlood(rawNext);
    if (next >= base - 0.0005)
        return base;
    return setTokenBlood(tokenOrDoc, next);
}
/** Wash all persisted blood off a token (GM only). */
export async function clearTokenBlood(tokenOrDoc) {
    await setTokenBlood(tokenOrDoc, 0);
}
function _buildBloodFlagPatch(target, level, seed, resetColor = false) {
    if (level <= 0) {
        const hasLevel = _readFlagLevel(target) !== undefined;
        const hasSeed = _readFlagSeed(target) !== undefined;
        const hasColor = _readFlagColor(target) !== undefined;
        if (!hasLevel && !hasSeed && !hasColor)
            return null;
        const patch = {};
        if (hasLevel)
            patch[`flags.${MODULE_ID}.-=${TOKEN_BLOOD_FLAG}`] = null;
        if (hasSeed)
            patch[`flags.${MODULE_ID}.-=${TOKEN_BLOOD_SEED_FLAG}`] = null;
        if (hasColor)
            patch[`flags.${MODULE_ID}.-=${TOKEN_BLOOD_COLOR_FLAG}`] = null;
        return patch;
    }
    const writeSeed = Boolean(seed && _readFlagSeed(target) !== seed);
    const unsetColor = Boolean(resetColor && _readFlagColor(target) !== undefined);
    const patch = { [`flags.${MODULE_ID}.${TOKEN_BLOOD_FLAG}`]: level };
    if (writeSeed)
        patch[`flags.${MODULE_ID}.${TOKEN_BLOOD_SEED_FLAG}`] = seed;
    if (unsetColor)
        patch[`flags.${MODULE_ID}.-=${TOKEN_BLOOD_COLOR_FLAG}`] = null;
    return patch;
}
/**
 * Batched blood coat reduction for rain washout (GM only): coalesces unlinked TokenDocument
 * updates into a single `scene.updateEmbeddedDocuments('Token', ...)` and linked Actor updates
 * into `Actor.updateDocuments(...)` instead of issuing N individual document writes per tick.
 */
export async function reduceTokensBloodBatch(entries) {
    if (!game?.user?.isGM || !Array.isArray(entries) || !entries.length)
        return 0;
    const scene = globalThis.canvas?.scene;
    const canBatchTokens = typeof scene?.updateEmbeddedDocuments === 'function';
    const ActorCls = globalThis.Actor;
    const canBatchActors = typeof ActorCls?.updateDocuments === 'function';
    const tokenBatch = [];
    const actorBatch = [];
    const fallbackOps = [];
    let washed = 0;
    for (const entry of entries) {
        const tokenOrDoc = entry?.token;
        const sub = Math.max(0, Number(entry?.delta) || 0);
        if (!tokenOrDoc || !(sub > 0))
            continue;
        const { doc, actor, carrier, token } = _resolveBloodCarrier(tokenOrDoc);
        if (!carrier)
            continue;
        const key = _carrierKey(carrier);
        const pending = key ? _pendingBlood.get(key) : null;
        const freshPending = pending && Date.now() - pending.at < PENDING_BLOOD_TTL_MS ? pending : null;
        const base = freshPending ? freshPending.value : getTokenBlood(tokenOrDoc);
        if (base <= 0)
            continue;
        const rawNext = base - sub;
        const next = rawNext <= 0.015 ? 0 : _clampBlood(rawNext);
        if (next >= base - 0.0005)
            continue;
        washed++;
        const isUnlinkedToken = Boolean(doc && carrier === doc && doc.id && canBatchTokens);
        const isLinkedActor = Boolean(actor && carrier === actor && actor.id && canBatchActors && !(next <= 0 && doc && (_readFlagLevel(doc) !== undefined || _readFlagSeed(doc) !== undefined || _readFlagColor(doc) !== undefined)));
        if (!key || _writeLocks.has(key) || (!isUnlinkedToken && !isLinkedActor)) {
            fallbackOps.push(setTokenBlood(tokenOrDoc, next));
            continue;
        }
        const seed = next > 0 ? (_readStoredBloodSeed(tokenOrDoc) ?? freshPending?.seed ?? String(mintSeed())) : null;
        const resetColor = Boolean(freshPending?.clearColor);
        const patch = _buildBloodFlagPatch(carrier, next, seed, resetColor);
        if (!patch)
            continue;
        const nextColor = next > 0 ? (resetColor ? null : (freshPending?.color ?? getTokenBloodColor(tokenOrDoc) ?? null)) : null;
        const seq = (_writeSeq.get(key) ?? 0) + 1;
        let releaseLock = () => { };
        const lockPromise = new Promise((res) => { releaseLock = res; });
        _pendingBlood.set(key, { value: next, seed, color: nextColor, clearColor: resetColor && next > 0, at: Date.now() });
        _writeSeq.set(key, seq);
        _writeLocks.set(key, lockPromise);
        const item = {
            doc, actor, carrier, token, key, seq, next,
            patch: { _id: carrier.id, ...patch },
            release: releaseLock
        };
        if (isUnlinkedToken)
            tokenBatch.push(item);
        else
            actorBatch.push(item);
    }
    const runBatch = async (items, commit) => {
        if (!items.length)
            return;
        try {
            await commit(items.map(it => it.patch));
        }
        catch { /* noop */ }
        finally {
            for (const it of items) {
                if (_writeSeq.get(it.key) === it.seq)
                    _writeLocks.delete(it.key);
                it.release();
            }
        }
        for (const it of items) {
            if (_writeSeq.get(it.key) === it.seq) {
                _refreshCarrierVisuals(it.doc, it.actor, it.token, true);
            }
        }
    };
    const ops = [...fallbackOps];
    if (tokenBatch.length === 1) {
        const it = tokenBatch[0];
        const p = _pendingBlood.get(it.key);
        ops.push(runBatch(tokenBatch, () => _writeBloodFlags(it.carrier, it.next, it.next > 0 ? (p?.seed ?? null) : null, p?.color ?? null, Boolean(p?.clearColor))));
    }
    else if (tokenBatch.length > 1) {
        ops.push(runBatch(tokenBatch, (updates) => scene.updateEmbeddedDocuments('Token', updates)));
    }
    if (actorBatch.length === 1) {
        const it = actorBatch[0];
        const p = _pendingBlood.get(it.key);
        ops.push(runBatch(actorBatch, () => _writeBloodFlags(it.carrier, it.next, it.next > 0 ? (p?.seed ?? null) : null, p?.color ?? null, Boolean(p?.clearColor))));
    }
    else if (actorBatch.length > 1) {
        ops.push(runBatch(actorBatch, (updates) => ActorCls.updateDocuments(updates)));
    }
    if (ops.length)
        await Promise.allSettled(ops);
    return washed;
}
/* ------------------------- scene overlay coordinator ------------------------- */
function isOverlaySettingEnabled() {
    try {
        return (game.settings.get(MODULE_ID, 'bloodEnabled') ?? true)
            && (game.settings.get(MODULE_ID, 'bloodBloodied') ?? true);
    }
    catch {
        return true;
    }
}
function hasExternalTokenBlood() {
    try {
        if (!game.modules?.get?.('splatter')?.active)
            return false;
        if (game.settings.get('splatter', 'enableTokenBlood') === false)
            return false;
        const sub = game.settings.get('splatter', 'tokenBlood');
        if (sub && sub.enabled === false)
            return false;
        return true;
    }
    catch {
        return false;
    }
}
function resolvePigmentForToken(token) {
    const storedHex = getTokenBloodColor(token);
    if (storedHex) {
        const parsed = parseColor(storedHex);
        if (parsed)
            return parsed;
    }
    try {
        const fn = globalThis.showstopper?.blood?.tokenColor;
        if (typeof fn === 'function') {
            const res = fn(token);
            if (res && typeof res === 'object')
                return res;
        }
    }
    catch { /* noop */ }
    return { r: 168, g: 16, b: 22, a: 0.85 };
}
function updateTokenWoundCoat(token, { animate = true } = {}) {
    if (!token?.mesh || token.destroyed)
        return;
    // `bloodDisabled` ("Does Not Bleed") only prevents the creature from bleeding itself
    // in `events.mts`; external blood splashed onto a construct/skeleton from nearby kills
    // or applied via API should still render on its silhouette until washed off.
    const allowed = isOverlaySettingEnabled()
        && !token.document?.hidden
        && !hasExternalTokenBlood();
    const severity = allowed ? getTokenBlood(token) : 0;
    let coat = _activeCoats.get(token);
    if (severity <= 0 && (!coat || coat.destroyed))
        return;
    if (!coat || coat.destroyed) {
        coat = new WoundCoatSprite(token);
        _activeCoats.set(token, coat);
    }
    coat.updatePigment(resolvePigmentForToken(token));
    coat.alignWithHostMesh();
    coat.driveSeverity(severity, animate);
}
function updateAllSceneCoats() {
    if (!canvas?.ready)
        return;
    for (const token of canvas.tokens?.placeables ?? []) {
        updateTokenWoundCoat(token, { animate: false });
    }
}
/* ------------------- texture-transition blood preservation ------------------- */
function isTextureTransitionFilter(f) {
    if (!f || typeof f !== 'object')
        return false;
    const Cls = globalThis.foundry?.canvas?.rendering?.filters?.TextureTransitionFilter;
    if (typeof Cls === 'function' && f instanceof Cls)
        return true;
    return Boolean(f.uniforms && 'targetTexture' in f.uniforms && 'progress' in f.uniforms);
}
/**
 * Preserve the token's bloodied coat across Foundry v14 animated texture transitions
 * (e.g. Sweety Utilities Appearance Manager switching looks with `{ animate: true }`).
 *
 * Core `Token#_handleTransitionChanges` clones the token into a temporary `targetMesh`
 * that never passes through `drawToken`, baking an unbloodied `renderTexture` for
 * `TextureTransitionFilter` — causing blood to fade out to 0% during the swap and pop
 * back in after `redraw`. By attaching a matching `WoundCoatSprite` to `targetMesh`
 * right after `preAnimate` builds `renderTexture` and re-rendering into that exact
 * `renderTexture` (preserving Foundry's precomputed bounds), blood transitions smoothly
 * from the old silhouette onto the new silhouette without disappearing.
 */
function handleBloodiedTransitionPrepareAnimation(sourceToken, from, changes, context, options = {}, next) {
    const preList = Array.isArray(context?.preAnimate) ? context.preAnimate : null;
    const preLenBefore = preList ? preList.length : 0;
    const prevFilters = Array.isArray(sourceToken?.mesh?.filters) ? new Set(sourceToken.mesh.filters) : null;
    const attrs = next(from, changes, context, options);
    if (!preList || preList.length <= preLenBefore || !sourceToken?.mesh || sourceToken.destroyed) {
        return attrs;
    }
    const textureChanged = Boolean(changes && ('texture' in changes) && changes.texture && ('src' in changes.texture));
    const ringEnabled = Boolean(sourceToken.document?.ring?.enabled);
    const subjectChanged = Boolean(ringEnabled && changes && ('ring' in changes) && changes.ring?.subject && ('texture' in changes.ring.subject));
    if (!textureChanged && !subjectChanged)
        return attrs;
    const allowed = isOverlaySettingEnabled()
        && !sourceToken.document?.hidden
        && !hasExternalTokenBlood();
    const severity = allowed ? getTokenBlood(sourceToken) : 0;
    if (!(severity > 0.002))
        return attrs;
    const meshFilters = Array.isArray(sourceToken.mesh.filters) ? sourceToken.mesh.filters : [];
    const transitionFilter = meshFilters.find((f) => (!prevFilters || !prevFilters.has(f)) && isTextureTransitionFilter(f));
    if (!transitionFilter)
        return attrs;
    const sourceDoc = sourceToken.document;
    const docId = sourceDoc?.id;
    const sourceSeed = getTokenBloodSeed(sourceToken);
    const sourcePigment = resolvePigmentForToken(sourceToken);
    const addedPre = preList.splice(preLenBefore);
    let cancelled = false;
    let targetCoat = null;
    preList.push(async (ctx) => {
        let capturedTargetToken = null;
        // `Token.#prepareTargetToken` uses `this.document.clone()` (no `keepId`), so the
        // temporary clone has `document.id === null` while preserving `actorId`/`name`.
        const onCreateTokenMesh = (tok) => {
            if (!tok || tok === sourceToken)
                return;
            const td = tok.document;
            if (td && td.id !== null && td.id !== undefined && docId !== undefined && td.id !== docId)
                return;
            if (td && sourceDoc) {
                if (sourceDoc.actorId !== undefined && td.actorId !== sourceDoc.actorId)
                    return;
                if (sourceDoc.name !== undefined && td.name !== sourceDoc.name)
                    return;
            }
            capturedTargetToken = tok;
        };
        const hookId = typeof Hooks?.on === 'function'
            ? Hooks.on('createTokenMesh', onCreateTokenMesh)
            : null;
        try {
            await Promise.all(addedPre.map((fn) => fn(ctx)));
        }
        finally {
            if (hookId !== null && typeof Hooks?.off === 'function') {
                Hooks.off('createTokenMesh', hookId);
            }
        }
        if (cancelled || sourceToken.destroyed)
            return;
        // Re-align source coat in case `Token.#updatePadding` adjusted `sourceToken.mesh.paddingX/Y`
        try {
            _activeCoats.get(sourceToken)?.alignWithHostMesh();
        }
        catch { /* noop */ }
        const targetToken = capturedTargetToken;
        const targetMesh = targetToken?.mesh;
        const renderTexture = transitionFilter.uniforms?.targetTexture;
        const renderer = canvas?.app?.renderer;
        if (!targetToken || !targetMesh || targetMesh.destroyed || !renderTexture || renderTexture.valid === false || !renderer) {
            return;
        }
        try {
            const liveSeverity = isOverlaySettingEnabled() && !sourceToken.document?.hidden && !hasExternalTokenBlood()
                ? getTokenBlood(sourceToken)
                : 0;
            if (!(liveSeverity > 0.002))
                return;
            const coat = new WoundCoatSprite(targetToken, sourceSeed);
            if (coat.coatFilter && Number.isFinite(Number(renderTexture.resolution)) && Number(renderTexture.resolution) > 0) {
                coat.coatFilter.resolution = Number(renderTexture.resolution);
            }
            coat.updatePigment(sourcePigment);
            coat.alignWithHostMesh({ isTransitionTarget: true, seedOverride: sourceSeed });
            coat.driveSeverity(liveSeverity, false);
            if (!coat.visible) {
                coat.destroy({ children: true });
                return;
            }
            targetCoat = coat;
            // Re-render `targetMesh` (with `targetCoat` attached) into the EXISTING `renderTexture`
            // so its dimensions/framing remain byte-identical to what Foundry computed before adding
            // children; any `context.onAnimate` ring-effect re-renders will also include `targetCoat`.
            renderer.render(targetMesh, { renderTexture, clear: true });
        }
        catch {
            if (targetCoat && !targetCoat.destroyed) {
                try {
                    targetCoat.destroy({ children: true });
                }
                catch { /* noop */ }
            }
            targetCoat = null;
        }
    });
    if (Array.isArray(context?.postAnimate)) {
        context.postAnimate.push(async () => {
            cancelled = true;
            await Promise.resolve();
            if (targetCoat && !targetCoat.destroyed) {
                try {
                    targetCoat.destroy({ children: true });
                }
                catch { /* noop */ }
            }
            targetCoat = null;
            // Foundry resets `this.mesh.padding = 0` in its own `postAnimate`; re-sync `uClipRect`.
            try {
                _activeCoats.get(sourceToken)?.alignWithHostMesh();
            }
            catch { /* noop */ }
        });
    }
    return attrs;
}
export function installTransitionBloodPatch(TokenClass) {
    return registerTokenPrepareAnimationMiddleware(handleBloodiedTransitionPrepareAnimation, TokenClass);
}
/* -------------------------------- public contract -------------------------------- */
export function syncBloodiedAll() {
    updateAllSceneCoats();
}
let _bloodiedRegistered = false;
export function registerBloodiedOverlay() {
    if (_bloodiedRegistered)
        return;
    _bloodiedRegistered = true;
    installTransitionBloodPatch();
    Hooks.on('canvasReady', () => updateAllSceneCoats());
    Hooks.on('drawToken', (token) => updateTokenWoundCoat(token, { animate: false }));
    Hooks.on('refreshToken', (token) => {
        if (!token || token.isPreview)
            return;
        _activeCoats.get(token)?.alignWithHostMesh({ checkSeed: false });
    });
    Hooks.on('destroyToken', (token) => {
        const coat = _activeCoats.get(token);
        if (coat) {
            try {
                coat.destroy({ children: true });
            }
            catch { /* noop */ }
            _activeCoats.delete(token);
        }
    });
    Hooks.on('updateActor', (actor, changed) => {
        if (changed && typeof changed === 'object') {
            const relevant = changed.flags !== undefined ||
                changed.system?.attributes?.hp !== undefined ||
                changed.system?.details?.type !== undefined ||
                changed.system?.traits !== undefined ||
                changed.prototypeToken !== undefined ||
                'flags.showstopper' in changed;
            if (!relevant)
                return;
        }
        for (const token of actor?.getActiveTokens?.() ?? []) {
            updateTokenWoundCoat(token, { animate: true });
        }
    });
    Hooks.on('updateActorDelta', (delta, changed) => {
        if (changed && typeof changed === 'object') {
            const hpCur = hpPaths().cur;
            const relevant = changed.flags !== undefined ||
                changed.effects !== undefined ||
                changed.system?.attributes?.hp !== undefined ||
                (changed.system !== undefined && Boolean(hpCur && globalThis.foundry?.utils?.hasProperty?.(changed.system, hpCur))) ||
                changed.system?.details?.type !== undefined ||
                changed.system?.traits !== undefined ||
                'flags.showstopper' in changed;
            if (!relevant)
                return;
        }
        const tokObj = delta?.parent?.object ?? canvas?.tokens?.get?.(delta?.parent?.id);
        if (tokObj)
            updateTokenWoundCoat(tokObj, { animate: true });
    });
    Hooks.on('updateToken', (doc, changed) => {
        if (changed && !('flags' in changed || 'hidden' in changed || 'texture' in changed || 'ring' in changed || 'width' in changed || 'height' in changed || 'actorLink' in changed || 'delta' in changed || 'actorId' in changed)) {
            return;
        }
        const token = canvas?.tokens?.get?.(doc?.id);
        if (token)
            updateTokenWoundCoat(token, { animate: true });
    });
    Hooks.on('updateSetting', (setting) => {
        if (setting?.key === `${MODULE_ID}.bloodBloodied` || setting?.key === `${MODULE_ID}.bloodEnabled`) {
            updateAllSceneCoats();
        }
    });
    if (canvas?.ready) {
        updateAllSceneCoats();
    }
}
export function teardownBloodied() {
    _pendingBlood.clear();
    _writeSeq.clear();
    _writeLocks.clear();
    for (const token of canvas?.tokens?.placeables ?? []) {
        const coat = _activeCoats.get(token);
        if (coat) {
            try {
                coat.destroy({ children: true });
            }
            catch { /* noop */ }
            _activeCoats.delete(token);
        }
    }
    _evictUnusedCoats(true);
    _stageScratchCanvas = null;
}
