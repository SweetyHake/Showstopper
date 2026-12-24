/**
 * Zero-FPS-cost 4×4 Pyramidal Lucas-Kanade motion-warp tracker for animated video tokens.
 *
 * Why integer block-matching on a full 48×48 frame isn't enough:
 *   Pop-out 2x/3x video subjects (e.g. Multiple Rings 1024×1024 `.webm`) occupy only ~50% of the
 *   canvas, and subtle idle breathing / torso sway is 8–25 px in source space (< 0.8 px at 48×48).
 *
 * Architecture:
 *   1. Tight Silhouette Crop (`uWarpRect`): on the reference frame we detect the opaque subject
 *      bounding box (+12% margin) and rasterize ONLY that subject box into a 128×128 buffer
 *      (~3.5–4.5 source px per sample pixel, 5.5× finer effective resolution) so all 16 nodes of
 *      the 4×4 anatomical grid land squarely on the character's head, shoulders, arms, chest, and hips.
 *   2. 2-Level Pyramidal Inverse-Compositional Lucas-Kanade (`64×64` coarse → `128×128` fine):
 *      precomputes spatial gradients (`Ix, Iy` on both premultiplied luminance and alpha silhouette)
 *      and inverted 2×2 Structure Tensors ONCE on the reference frame. Subsequent frames solve
 *      sub-pixel Newton-Gauss steps (~0.02 sample-px precision = ~0.08 px at 1024×1024) in ~0.18 ms.
 *   3. One-Loop Cyclic Cache per Video URL: during the first playback loop (~2–5s), a global
 *      scene-wide budget allows at most 1 frame sample per tick to populate a 20 Hz cyclic table.
 *      Once the loop closes, pixel/gradient buffers are freed and runtime cost drops to ZERO
 *      canvas calls forever (~0.0004 ms/frame for 32 float lerps).
 */
import { clamp as _clamp, nowWallMs } from '../core/math-utils.mjs';
export const WARP_GRID_COLS = 4;
export const WARP_GRID_ROWS = 4;
export const WARP_NODE_COUNT = WARP_GRID_COLS * WARP_GRID_ROWS; // 16
export const WARP_FLOATS = WARP_NODE_COUNT * 2; // 32
/** Canonical node centers inside the normalized tight subject box `[0..1]²` (uniform step = 0.24). */
export const WARP_BOX_POS = [0.14, 0.38, 0.62, 0.86];
const FINE_DIM = 128;
const FINE_PIXELS = FINE_DIM * FINE_DIM;
const COARSE_DIM = 64;
const COARSE_PIXELS = COARSE_DIM * COARSE_DIM;
const COARSE_RADIUS = 7;
const FINE_RADIUS = 11;
const MAX_PATCH_POINTS_COARSE = 144;
const MAX_PATCH_POINTS_FINE = 196;
const MAX_NODE_SHIFT_UV = 0.22;
const MAX_TRACK_CACHE = 64;
const LOOP_SAMPLE_HZ = 20;
const MIN_LOOP_BINS = 20;
const MAX_LOOP_BINS = 128;
const MIN_LOOP_DURATION_S = 0.2;
const MAX_LOOP_DURATION_S = 30.0;
const GLOBAL_SAMPLE_COOLDOWN_MS = 14; // <= 1 readback per rendered frame across the whole scene
const STREAM_SAMPLE_INTERVAL_MS = 66;
/* ------------------------ reusable scratch buffers ------------------------ */
let _probeCtx = null;
const _blurTmpSig = new Float32Array(FINE_PIXELS);
const _blurTmpAlp = new Float32Array(FINE_PIXELS);
const _curFineSig = new Float32Array(FINE_PIXELS);
const _curFineAlp = new Float32Array(FINE_PIXELS);
const _curCoarseSig = new Float32Array(COARSE_PIXELS);
const _curCoarseAlp = new Float32Array(COARSE_PIXELS);
const _nodeDx = new Float32Array(WARP_NODE_COUNT);
const _nodeDy = new Float32Array(WARP_NODE_COUNT);
const _nodeConf = new Float32Array(WARP_NODE_COUNT);
const _smoothDx = new Float32Array(WARP_NODE_COUNT);
const _smoothDy = new Float32Array(WARP_NODE_COUNT);
const _tmpWarp = new Float32Array(WARP_FLOATS);
let _lastGlobalSampleMs = -1e9;
/**
 * Extract the underlying `HTMLVideoElement` from a PIXI texture if it is backed by video.
 * Returns `null` immediately for static images (PNG/WebP/JPEG).
 */
export function getTextureVideoElement(texture) {
    const src = texture?.baseTexture?.resource?.source;
    if (!src || typeof src !== 'object')
        return null;
    if (src.tagName === 'VIDEO' || (typeof src.videoWidth === 'number' && typeof src.currentTime === 'number')) {
        return src;
    }
    return null;
}
function _resolveVideoKey(video, texture) {
    const raw = video?.currentSrc || video?.src || texture?.baseTexture?.resource?.url || '';
    if (typeof raw !== 'string')
        return null;
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : null;
}
function _ensureProbeCtx() {
    if (_probeCtx)
        return _probeCtx;
    if (typeof document === 'undefined' || typeof document.createElement !== 'function')
        return null;
    try {
        const cv = document.createElement('canvas');
        cv.width = FINE_DIM;
        cv.height = FINE_DIM;
        _probeCtx = cv.getContext('2d', { willReadFrequently: true }) || cv.getContext('2d');
        return _probeCtx;
    }
    catch {
        return null;
    }
}
/** Separable [1, 2, 1]/4 smoothing pass for noise-free spatial derivatives + 2×2 coarse pyramid. */
function _buildSignalPyramid(rawLuma, rawAlpha, dim, outFineSig, outFineAlp, outCoarseSig, outCoarseAlp) {
    const n = dim * dim;
    let transCount = 0;
    let solidCount = 0;
    let mass = 0;
    let cxSum = 0;
    let cySum = 0;
    // Convert to premultiplied luma [0..1] & alpha [0..1] into horizontal blur scratch
    for (let y = 0; y < dim; y++) {
        const row = y * dim;
        for (let x = 0; x < dim; x++) {
            const i = row + x;
            const aByte = rawAlpha[i];
            if (aByte < 24)
                transCount++;
            else if (aByte > 110) {
                solidCount++;
                mass += aByte;
                cxSum += x * aByte;
                cySum += y * aByte;
            }
        }
    }
    // Horizontal [1, 2, 1]/4
    for (let y = 0; y < dim; y++) {
        const row = y * dim;
        for (let x = 0; x < dim; x++) {
            const xm = x > 0 ? x - 1 : 0;
            const xp = x < dim - 1 ? x + 1 : dim - 1;
            const im = row + xm;
            const ic = row + x;
            const ip = row + xp;
            const am = rawAlpha[im] * (1 / 255);
            const ac = rawAlpha[ic] * (1 / 255);
            const ap = rawAlpha[ip] * (1 / 255);
            const sm = (rawLuma[im] * (1 / 255)) * am;
            const sc = (rawLuma[ic] * (1 / 255)) * ac;
            const sp = (rawLuma[ip] * (1 / 255)) * ap;
            _blurTmpSig[ic] = (sm + sc * 2 + sp) * 0.25;
            _blurTmpAlp[ic] = (am + ac * 2 + ap) * 0.25;
        }
    }
    // Vertical [1, 2, 1]/4 -> outFine
    for (let y = 0; y < dim; y++) {
        const ym = y > 0 ? y - 1 : 0;
        const yp = y < dim - 1 ? y + 1 : dim - 1;
        const rm = ym * dim;
        const rc = y * dim;
        const rp = yp * dim;
        for (let x = 0; x < dim; x++) {
            const ic = rc + x;
            outFineSig[ic] = (_blurTmpSig[rm + x] + _blurTmpSig[ic] * 2 + _blurTmpSig[rp + x]) * 0.25;
            outFineAlp[ic] = (_blurTmpAlp[rm + x] + _blurTmpAlp[ic] * 2 + _blurTmpAlp[rp + x]) * 0.25;
        }
    }
    // 2×2 box downsample -> outCoarse
    const cDim = dim >> 1;
    for (let cy = 0; cy < cDim; cy++) {
        const r0 = (cy * 2) * dim;
        const r1 = r0 + dim;
        const cRow = cy * cDim;
        for (let cx = 0; cx < cDim; cx++) {
            const x0 = cx * 2;
            const ci = cRow + cx;
            outCoarseSig[ci] = (outFineSig[r0 + x0] + outFineSig[r0 + x0 + 1] + outFineSig[r1 + x0] + outFineSig[r1 + x0 + 1]) * 0.25;
            outCoarseAlp[ci] = (outFineAlp[r0 + x0] + outFineAlp[r0 + x0 + 1] + outFineAlp[r1 + x0] + outFineAlp[r1 + x0 + 1]) * 0.25;
        }
    }
    const hasSilhouette = transCount > n * 0.06 && solidCount > 24;
    return {
        hasSilhouette,
        cx: mass > 0 ? cxSum / mass : dim * 0.5,
        cy: mass > 0 ? cySum / mass : dim * 0.5,
        alphaMass: mass
    };
}
function _buildLevelPatch(sig, alp, dim, cx, cy, radius, maxPoints) {
    // Collect candidate pixels with non-trivial gradient & solid body weight (rejects faint smoke)
    const cand = [];
    let solidPixels = 0;
    const x0 = Math.max(1, Math.round(cx) - radius);
    const x1 = Math.min(dim - 2, Math.round(cx) + radius);
    const y0 = Math.max(1, Math.round(cy) - radius);
    const y1 = Math.min(dim - 2, Math.round(cy) + radius);
    const invR = 1 / Math.max(1, radius);
    for (let y = y0; y <= y1; y++) {
        const row = y * dim;
        const wy = (y - cy) * invR;
        for (let x = x0; x <= x1; x++) {
            const wx = (x - cx) * invR;
            const r2 = wx * wx + wy * wy;
            if (r2 > 1.15)
                continue;
            const i = row + x;
            const a0 = alp[i];
            // Require either solid body (>0.35) or a strong silhouette edge adjacent to solid body
            const maxNeighborA = Math.max(a0, alp[i - 1], alp[i + 1], alp[i - dim], alp[i + dim]);
            if (maxNeighborA < 0.38)
                continue;
            if (a0 > 0.42)
                solidPixels++;
            const ixS = 0.5 * (sig[i + 1] - sig[i - 1]);
            const iyS = 0.5 * (sig[i + dim] - sig[i - dim]);
            const ixA = 0.5 * (alp[i + 1] - alp[i - 1]);
            const iyA = 0.5 * (alp[i + dim] - alp[i - dim]);
            const gradEnergy = ixS * ixS + iyS * iyS + (ixA * ixA + iyA * iyA) * 1.35;
            if (gradEnergy < 1e-5)
                continue;
            // Quadratic opacity weight suppresses wispy semi-transparent smoke particles
            const opacityWeight = maxNeighborA * maxNeighborA;
            const gauss = Math.exp(-1.4 * r2) * opacityWeight;
            cand.push({
                x, y,
                w: gauss,
                s0: sig[i],
                a0,
                ixS, iyS,
                ixA: ixA * 1.15,
                iyA: iyA * 1.15,
                score: gradEnergy * gauss
            });
        }
    }
    if (solidPixels < 6 || cand.length < 8) {
        return {
            count: 0,
            px: new Float32Array(0), py: new Float32Array(0),
            s0: new Float32Array(0), a0: new Float32Array(0),
            wixS: new Float32Array(0), wiyS: new Float32Array(0),
            wixA: new Float32Array(0), wiyA: new Float32Array(0),
            gxx: 0, gxy: 0, gyy: 0,
            valid: false,
            confidence: 0
        };
    }
    if (cand.length > maxPoints) {
        cand.sort((a, b) => b.score - a.score);
        cand.length = maxPoints;
    }
    const count = cand.length;
    const px = new Float32Array(count);
    const py = new Float32Array(count);
    const s0 = new Float32Array(count);
    const a0 = new Float32Array(count);
    const wixS = new Float32Array(count);
    const wiyS = new Float32Array(count);
    const wixA = new Float32Array(count);
    const wiyA = new Float32Array(count);
    let gxx = 0;
    let gxy = 0;
    let gyy = 0;
    for (let k = 0; k < count; k++) {
        const c = cand[k];
        px[k] = c.x;
        py[k] = c.y;
        s0[k] = c.s0;
        a0[k] = c.a0;
        const wxS = c.w * c.ixS;
        const wyS = c.w * c.iyS;
        const wxA = c.w * c.ixA;
        const wyA = c.w * c.iyA;
        wixS[k] = wxS;
        wiyS[k] = wyS;
        wixA[k] = wxA;
        wiyA[k] = wyA;
        gxx += wxS * c.ixS + wxA * c.ixA;
        gxy += wxS * c.iyS + wxA * c.iyA;
        gyy += wyS * c.iyS + wyA * c.iyA;
    }
    const trace = gxx + gyy;
    const det = gxx * gyy - gxy * gxy;
    // Minimum eigenvalue check (Shi-Tomasi corner/aperture quality)
    const disc = Math.sqrt(Math.max(0, trace * trace * 0.25 - det));
    const minEig = trace * 0.5 - disc;
    const valid = det > 1e-6 && trace > 1e-3;
    const confidence = valid ? _clamp(minEig * 18, 0.18, 1.0) : 0;
    return {
        count,
        px, py, s0, a0, wixS, wiyS, wixA, wiyA,
        gxx, gxy, gyy,
        valid,
        confidence
    };
}
/** Build a reusable reference model from `dim × dim` luma/alpha buffers. */
export function buildLkReferenceModel(refLuma, refAlpha, dim = FINE_DIM) {
    const cDim = dim >> 1;
    const fineSig = new Float32Array(dim * dim);
    const fineAlp = new Float32Array(dim * dim);
    const coarseSig = new Float32Array(cDim * cDim);
    const coarseAlp = new Float32Array(cDim * cDim);
    const meta = _buildSignalPyramid(refLuma, refAlpha, dim, fineSig, fineAlp, coarseSig, coarseAlp);
    const cRadius = Math.max(4, Math.round((COARSE_RADIUS * dim) / FINE_DIM));
    const fRadius = Math.max(6, Math.round((FINE_RADIUS * dim) / FINE_DIM));
    const coarsePatches = [];
    const finePatches = [];
    for (let row = 0; row < WARP_GRID_ROWS; row++) {
        const nv = WARP_BOX_POS[row];
        for (let col = 0; col < WARP_GRID_COLS; col++) {
            const nu = WARP_BOX_POS[col];
            coarsePatches.push(_buildLevelPatch(coarseSig, coarseAlp, cDim, nu * cDim, nv * cDim, cRadius, MAX_PATCH_POINTS_COARSE));
            finePatches.push(_buildLevelPatch(fineSig, fineAlp, dim, nu * dim, nv * dim, fRadius, MAX_PATCH_POINTS_FINE));
        }
    }
    return {
        dim,
        coarseDim: cDim,
        hasSilhouette: meta.hasSilhouette,
        refCx: meta.cx,
        refCy: meta.cy,
        coarsePatches,
        finePatches
    };
}
function _solvePatchIter(patch, curSig, curAlp, dim, initDx, initDy, priorDx, priorDy, iters, damp, priorStiffness, maxDisplacement) {
    if (!patch.valid || patch.count === 0)
        return [priorDx, priorDy];
    let dx = initDx;
    let dy = initDy;
    const maxLim = dim - 1.002;
    const count = patch.count;
    const px = patch.px;
    const py = patch.py;
    const s0 = patch.s0;
    const a0 = patch.a0;
    const wixS = patch.wixS;
    const wiyS = patch.wiyS;
    const wixA = patch.wixA;
    const wiyA = patch.wiyA;
    const dxx = patch.gxx + damp + priorStiffness;
    const dyy = patch.gyy + damp + priorStiffness;
    const dxy = patch.gxy;
    const det = dxx * dyy - dxy * dxy;
    if (!(det > 1e-8))
        return [priorDx, priorDy];
    const invDet = 1 / det;
    for (let it = 0; it < iters; it++) {
        let bx = priorStiffness * (dx - priorDx);
        let by = priorStiffness * (dy - priorDy);
        for (let k = 0; k < count; k++) {
            let sx = px[k] + dx;
            let sy = py[k] + dy;
            if (sx < 0)
                sx = 0;
            else if (sx > maxLim)
                sx = maxLim;
            if (sy < 0)
                sy = 0;
            else if (sy > maxLim)
                sy = maxLim;
            const ix = sx | 0;
            const iy = sy | 0;
            const fx = sx - ix;
            const fy = sy - iy;
            const omx = 1 - fx;
            const omy = 1 - fy;
            const i00 = iy * dim + ix;
            const i01 = i00 + dim;
            const s1 = (curSig[i00] * omx + curSig[i00 + 1] * fx) * omy
                + (curSig[i01] * omx + curSig[i01 + 1] * fx) * fy;
            const a1 = (curAlp[i00] * omx + curAlp[i00 + 1] * fx) * omy
                + (curAlp[i01] * omx + curAlp[i01 + 1] * fx) * fy;
            const dtS = s1 - s0[k];
            const dtA = a1 - a0[k];
            bx += wixS[k] * dtS + wixA[k] * dtA;
            by += wiyS[k] * dtS + wiyA[k] * dtA;
        }
        const stepX = -(dyy * bx - dxy * by) * invDet;
        const stepY = -(-dxy * bx + dxx * by) * invDet;
        dx = _clamp(dx + stepX, -maxDisplacement, maxDisplacement);
        dy = _clamp(dy + stepY, -maxDisplacement, maxDisplacement);
        if (Math.abs(stepX) < 0.008 && Math.abs(stepY) < 0.008)
            break;
    }
    return [dx, dy];
}
/**
 * Solve 4×4 UV displacements against a precomputed `LkReferenceModel` and scale by `(boxSpanU, boxSpanV)`
 * into full-texture UV shifts (`outWarp`, 32 floats). Zero heap allocations on the hot path when using
 * default `FINE_DIM = 128`.
 */
export function solveLkGridWarp(model, curLuma, curAlpha, boxSpanU = 1, boxSpanV = 1, outWarp = new Float32Array(WARP_FLOATS)) {
    const dim = model.dim;
    const cDim = model.coarseDim;
    const fSig = dim === FINE_DIM ? _curFineSig : new Float32Array(dim * dim);
    const fAlp = dim === FINE_DIM ? _curFineAlp : new Float32Array(dim * dim);
    const cSig = cDim === COARSE_DIM ? _curCoarseSig : new Float32Array(cDim * cDim);
    const cAlp = cDim === COARSE_DIM ? _curCoarseAlp : new Float32Array(cDim * cDim);
    const curMeta = _buildSignalPyramid(curLuma, curAlpha, dim, fSig, fAlp, cSig, cAlp);
    if (curMeta.alphaMass <= 0 && model.hasSilhouette) {
        outWarp.fill(0);
        return outWarp;
    }
    const maxFineDisp = dim * 0.20;
    const maxCoarseDisp = cDim * 0.20;
    let globalInitFineX = 0;
    let globalInitFineY = 0;
    if (model.hasSilhouette) {
        globalInitFineX = _clamp(curMeta.cx - model.refCx, -maxFineDisp, maxFineDisp);
        globalInitFineY = _clamp(curMeta.cy - model.refCy, -maxFineDisp, maxFineDisp);
    }
    const globalInitCoarseX = globalInitFineX * 0.5;
    const globalInitCoarseY = globalInitFineY * 0.5;
    for (let k = 0; k < WARP_NODE_COUNT; k++) {
        const cp = model.coarsePatches[k];
        const fp = model.finePatches[k];
        if (!cp.valid && !fp.valid) {
            _nodeDx[k] = globalInitFineX;
            _nodeDy[k] = globalInitFineY;
            _nodeConf[k] = 0;
            continue;
        }
        const [cdx, cdy] = _solvePatchIter(cp, cSig, cAlp, cDim, globalInitCoarseX, globalInitCoarseY, globalInitCoarseX, globalInitCoarseY, 4, 0.012, 0.004, maxCoarseDisp);
        const seedFineX = cdx * 2;
        const seedFineY = cdy * 2;
        const [fdx, fdy] = _solvePatchIter(fp, fSig, fAlp, dim, seedFineX, seedFineY, seedFineX, seedFineY, 4, 0.015, 0.008, maxFineDisp);
        _nodeDx[k] = fdx;
        _nodeDy[k] = fdy;
        _nodeConf[k] = Math.max(cp.confidence * 0.7, fp.confidence);
    }
    // Confidence-weighted spatial regularization: high-confidence body nodes preserve ~92% of their
    // exact local motion while empty/low-contrast corners smoothly inherit from solid neighbors.
    for (let row = 0; row < WARP_GRID_ROWS; row++) {
        for (let col = 0; col < WARP_GRID_COLS; col++) {
            const k = row * WARP_GRID_COLS + col;
            let sumX = 0;
            let sumY = 0;
            let sumW = 0;
            if (col > 0) {
                const nk = k - 1;
                const w = _nodeConf[nk] > 0 ? _nodeConf[nk] : 0.05;
                sumX += _nodeDx[nk] * w;
                sumY += _nodeDy[nk] * w;
                sumW += w;
            }
            if (col < WARP_GRID_COLS - 1) {
                const nk = k + 1;
                const w = _nodeConf[nk] > 0 ? _nodeConf[nk] : 0.05;
                sumX += _nodeDx[nk] * w;
                sumY += _nodeDy[nk] * w;
                sumW += w;
            }
            if (row > 0) {
                const nk = k - WARP_GRID_COLS;
                const w = _nodeConf[nk] > 0 ? _nodeConf[nk] : 0.05;
                sumX += _nodeDx[nk] * w;
                sumY += _nodeDy[nk] * w;
                sumW += w;
            }
            if (row < WARP_GRID_ROWS - 1) {
                const nk = k + WARP_GRID_COLS;
                const w = _nodeConf[nk] > 0 ? _nodeConf[nk] : 0.05;
                sumX += _nodeDx[nk] * w;
                sumY += _nodeDy[nk] * w;
                sumW += w;
            }
            const avgX = sumW > 0 ? sumX / sumW : globalInitFineX;
            const avgY = sumW > 0 ? sumY / sumW : globalInitFineY;
            const conf = _nodeConf[k];
            if (conf <= 0.01) {
                _smoothDx[k] = avgX;
                _smoothDy[k] = avgY;
            }
            else {
                const selfW = 0.65 + 0.28 * conf; // 0.70 .. 0.93
                _smoothDx[k] = _nodeDx[k] * selfW + avgX * (1 - selfW);
                _smoothDy[k] = _nodeDy[k] * selfW + avgY * (1 - selfW);
            }
        }
    }
    const scaleU = boxSpanU / dim;
    const scaleV = boxSpanV / dim;
    for (let k = 0; k < WARP_NODE_COUNT; k++) {
        outWarp[k * 2] = _clamp(_smoothDx[k] * scaleU, -MAX_NODE_SHIFT_UV, MAX_NODE_SHIFT_UV);
        outWarp[k * 2 + 1] = _clamp(_smoothDy[k] * scaleV, -MAX_NODE_SHIFT_UV, MAX_NODE_SHIFT_UV);
    }
    return outWarp;
}
/**
 * Convenience pure solver for one-off buffer pairs (used by smoke tests).
 */
export function estimateGridWarp(refLuma, refAlpha, curLuma, curAlpha, dim = FINE_DIM, outWarp = new Float32Array(WARP_FLOATS)) {
    const model = buildLkReferenceModel(refLuma, refAlpha, dim);
    return solveLkGridWarp(model, curLuma, curAlpha, 1, 1, outWarp);
}
/* --------------------- video frame capture & tight BBox --------------------- */
const _rawLumaScratch = new Uint8Array(FINE_PIXELS);
const _rawAlphaScratch = new Uint8Array(FINE_PIXELS);
function _detectTightSubjectUvBox(video) {
    if (!video || Number(video.readyState) < 2)
        return 'not-ready';
    const vw = Number(video.videoWidth) || 0;
    const vh = Number(video.videoHeight) || 0;
    if (vw <= 1 || vh <= 1)
        return 'not-ready';
    const ctx = _ensureProbeCtx();
    if (!ctx)
        return 'tainted';
    try {
        ctx.clearRect(0, 0, FINE_DIM, FINE_DIM);
        ctx.drawImage(video, 0, 0, FINE_DIM, FINE_DIM);
        const data = ctx.getImageData(0, 0, FINE_DIM, FINE_DIM).data;
        let minX = FINE_DIM;
        let minY = FINE_DIM;
        let maxX = -1;
        let maxY = -1;
        let transCount = 0;
        for (let y = 0; y < FINE_DIM; y++) {
            const row = y * FINE_DIM;
            for (let x = 0; x < FINE_DIM; x++) {
                // Threshold 88/255 (~35%) hugs the solid character silhouette and ignores faint ambient smoke
                const a = data[(row + x) * 4 + 3];
                if (a < 24)
                    transCount++;
                if (a >= 88) {
                    if (x < minX)
                        minX = x;
                    if (x > maxX)
                        maxX = x;
                    if (y < minY)
                        minY = y;
                    if (y > maxY)
                        maxY = y;
                }
            }
        }
        // Opaque video or empty frame -> full [0, 0, 1, 1] box
        if (maxX <= minX + 4 || maxY <= minY + 4 || transCount < FINE_PIXELS * 0.05) {
            return [0, 0, 1, 1];
        }
        const padX = Math.max(5, Math.round((maxX - minX) * 0.14));
        const padY = Math.max(5, Math.round((maxY - minY) * 0.14));
        const u0 = _clamp((minX - padX) / FINE_DIM, 0, 0.85);
        const v0 = _clamp((minY - padY) / FINE_DIM, 0, 0.85);
        const u1 = _clamp((maxX + padX) / FINE_DIM, u0 + 0.15, 1);
        const v1 = _clamp((maxY + padY) / FINE_DIM, v0 + 0.15, 1);
        return [u0, v0, u1, v1];
    }
    catch {
        return 'tainted';
    }
}
function _captureCroppedVideoFrame(video, uvBox, outLuma, outAlpha) {
    if (!video || Number(video.readyState) < 2)
        return 'not-ready';
    const vw = Number(video.videoWidth) || 0;
    const vh = Number(video.videoHeight) || 0;
    if (vw <= 1 || vh <= 1)
        return 'not-ready';
    const ctx = _ensureProbeCtx();
    if (!ctx)
        return 'tainted';
    const sx = uvBox[0] * vw;
    const sy = uvBox[1] * vh;
    const sw = Math.max(1, (uvBox[2] - uvBox[0]) * vw);
    const sh = Math.max(1, (uvBox[3] - uvBox[1]) * vh);
    try {
        ctx.clearRect(0, 0, FINE_DIM, FINE_DIM);
        ctx.drawImage(video, sx, sy, sw, sh, 0, 0, FINE_DIM, FINE_DIM);
        const data = ctx.getImageData(0, 0, FINE_DIM, FINE_DIM).data;
        for (let i = 0, p = 0; i < FINE_PIXELS; i++, p += 4) {
            outLuma[i] = ((data[p] * 77 + data[p + 1] * 150 + data[p + 2] * 29) >> 8);
            outAlpha[i] = data[p + 3];
        }
        return 'ok';
    }
    catch {
        return 'tainted';
    }
}
const _urlTrackCache = new Map();
const _videoTrackMap = new WeakMap();
function _setTrackUvBox(track, box) {
    track.uvBox = box;
    const invW = 1 / Math.max(1e-3, box[2] - box[0]);
    const invH = 1 / Math.max(1e-3, box[3] - box[1]);
    track.shaderRect[0] = box[0];
    track.shaderRect[1] = box[1];
    track.shaderRect[2] = invW;
    track.shaderRect[3] = invH;
}
function _createTrack(key) {
    return {
        key,
        uvBox: [0, 0, 1, 1],
        shaderRect: new Float32Array([0, 0, 1, 1]),
        duration: 0,
        binCount: 0,
        bins: null,
        filled: null,
        filledCount: 0,
        complete: false,
        streaming: false,
        tainted: false,
        uvBoxReady: false,
        firstSampleMs: 0,
        lastSampleMs: 0,
        lastBinIdx: -1,
        stallPolls: 0,
        refModel: null,
        liveWarp: new Float32Array(WARP_FLOATS)
    };
}
function _getOrCreateTrack(video, texture) {
    const urlKey = _resolveVideoKey(video, texture);
    if (urlKey) {
        const hit = _urlTrackCache.get(urlKey);
        if (hit) {
            _urlTrackCache.delete(urlKey);
            _urlTrackCache.set(urlKey, hit);
            return hit;
        }
        const created = _createTrack(urlKey);
        _urlTrackCache.set(urlKey, created);
        while (_urlTrackCache.size > MAX_TRACK_CACHE) {
            const oldest = _urlTrackCache.keys().next().value;
            if (oldest === undefined)
                break;
            _urlTrackCache.delete(oldest);
        }
        return created;
    }
    let local = _videoTrackMap.get(video);
    if (!local) {
        local = _createTrack('anonymous-video');
        _videoTrackMap.set(video, local);
    }
    return local;
}
function _initTrackBins(track, duration) {
    if (track.bins || track.streaming)
        return;
    if (Number.isFinite(duration) && duration >= MIN_LOOP_DURATION_S && duration <= MAX_LOOP_DURATION_S) {
        const binCount = _clamp(Math.round(duration * LOOP_SAMPLE_HZ), MIN_LOOP_BINS, MAX_LOOP_BINS);
        track.duration = duration;
        track.binCount = binCount;
        track.bins = new Float32Array(binCount * WARP_FLOATS);
        track.filled = new Uint8Array(binCount);
        track.filledCount = 0;
    }
    else {
        track.duration = Number.isFinite(duration) ? duration : 0;
        track.streaming = true;
    }
}
function _finalizeTrack(track) {
    const bins = track.bins;
    const filled = track.filled;
    const n = track.binCount;
    if (!bins || !filled || n < 2 || track.filledCount <= 0) {
        track.complete = true;
        track.refModel = null;
        return;
    }
    // 1. Fill any skipped bins via cyclic linear interpolation
    if (track.filledCount < n) {
        for (let i = 0; i < n; i++) {
            if (filled[i])
                continue;
            let prev = -1;
            let prevDist = 0;
            for (let d = 1; d < n; d++) {
                const idx = (i - d + n) % n;
                if (filled[idx]) {
                    prev = idx;
                    prevDist = d;
                    break;
                }
            }
            let next = -1;
            let nextDist = 0;
            for (let d = 1; d < n; d++) {
                const idx = (i + d) % n;
                if (filled[idx]) {
                    next = idx;
                    nextDist = d;
                    break;
                }
            }
            const dst = i * WARP_FLOATS;
            if (prev >= 0 && next >= 0 && prev !== next) {
                const t = prevDist / (prevDist + nextDist);
                const pOff = prev * WARP_FLOATS;
                const nOff = next * WARP_FLOATS;
                for (let f = 0; f < WARP_FLOATS; f++) {
                    bins[dst + f] = bins[pOff + f] + (bins[nOff + f] - bins[pOff + f]) * t;
                }
            }
            else if (prev >= 0) {
                const pOff = prev * WARP_FLOATS;
                for (let f = 0; f < WARP_FLOATS; f++)
                    bins[dst + f] = bins[pOff + f];
            }
            filled[i] = 1;
        }
        track.filledCount = n;
    }
    // 2. Sharp cyclic [0.15, 0.70, 0.15] filter removes frame-sampling jitter while preserving peak amplitude
    const smoothed = new Float32Array(bins.length);
    for (let i = 0; i < n; i++) {
        const prevOff = ((i - 1 + n) % n) * WARP_FLOATS;
        const curOff = i * WARP_FLOATS;
        const nextOff = ((i + 1) % n) * WARP_FLOATS;
        for (let f = 0; f < WARP_FLOATS; f++) {
            smoothed[curOff + f] = bins[prevOff + f] * 0.15 + bins[curOff + f] * 0.70 + bins[nextOff + f] * 0.15;
        }
    }
    track.bins = smoothed;
    track.complete = true;
    // Free reference patch tensors — zero canvas work will ever happen again for this video URL
    track.refModel = null;
}
function _readInterpolatedBin(track, timeSec, outWarp) {
    const bins = track.bins;
    const filled = track.filled;
    const n = track.binCount;
    const dur = track.duration;
    if (!bins || !filled || n < 2 || !(dur > 0)) {
        outWarp.set(track.liveWarp);
        return;
    }
    let phase = (timeSec % dur) / dur;
    if (phase < 0)
        phase += 1;
    const pos = phase * n;
    const i0 = Math.floor(pos) % n;
    const i1 = (i0 + 1) % n;
    const frac = pos - Math.floor(pos);
    if (track.complete || (filled[i0] && filled[i1])) {
        const o0 = i0 * WARP_FLOATS;
        const o1 = i1 * WARP_FLOATS;
        for (let f = 0; f < WARP_FLOATS; f++) {
            outWarp[f] = bins[o0 + f] + (bins[o1 + f] - bins[o0 + f]) * frac;
        }
        return;
    }
    // During initial warm-up, interpolate smoothly between the nearest known neighboring bins
    if (filled[i0]) {
        const o0 = i0 * WARP_FLOATS;
        for (let f = 0; f < WARP_FLOATS; f++)
            outWarp[f] = bins[o0 + f];
        return;
    }
    if (filled[i1]) {
        const o1 = i1 * WARP_FLOATS;
        for (let f = 0; f < WARP_FLOATS; f++)
            outWarp[f] = bins[o1 + f];
        return;
    }
    outWarp.set(track.liveWarp);
}
/**
 * Sample (and lazily warm up) the 4×4 motion warp + tight subject box for a live video element.
 * Writes 32 floats into `outWarp` and 4 floats `[u0, v0, invW, invH]` into `outRect` (if provided).
 * Returns `true` if active motion data is available.
 */
export function sampleVideoMotionWarp(video, outWarp, texture, outRect) {
    if (!video || !outWarp || outWarp.length < WARP_FLOATS)
        return false;
    const track = _getOrCreateTrack(video, texture);
    if (track.tainted) {
        outWarp.fill(0);
        if (outRect && outRect.length >= 4) {
            outRect[0] = 0;
            outRect[1] = 0;
            outRect[2] = 1;
            outRect[3] = 1;
        }
        return false;
    }
    const dur = Number(video.duration);
    const t = Number(video.currentTime) || 0;
    // Fast path: warm-up complete (or pre-baked track registered) -> 0 canvas work, pure float lerp (~0.0004 ms)
    if (track.complete && track.bins) {
        if (outRect && outRect.length >= 4)
            outRect.set(track.shaderRect);
        _readInterpolatedBin(track, t, outWarp);
        return true;
    }
    if (Number(video.readyState) < 2) {
        outWarp.fill(0);
        return false;
    }
    if (!track.bins && !track.streaming) {
        _initTrackBins(track, dur);
    }
    const now = nowWallMs();
    // Loop-cached mode (standard animated tokens: 0.2s .. 30s)
    if (!track.streaming && track.bins && track.filled && track.duration > 0) {
        let phase = (t % track.duration) / track.duration;
        if (phase < 0)
            phase += 1;
        const binIdx = Math.floor(phase * track.binCount) % track.binCount;
        if (!track.filled[binIdx] && (now - _lastGlobalSampleMs) >= GLOBAL_SAMPLE_COOLDOWN_MS) {
            _lastGlobalSampleMs = now;
            if (!track.uvBoxReady) {
                // Split tight-box probe and LK reference capture across two frames so we never issue
                // two synchronous drawImage+getImageData readbacks inside the same PIXI render frame.
                const boxRes = _detectTightSubjectUvBox(video);
                if (boxRes === 'tainted') {
                    track.tainted = true;
                    outWarp.fill(0);
                    return false;
                }
                if (boxRes !== 'not-ready') {
                    _setTrackUvBox(track, boxRes);
                    track.uvBoxReady = true;
                }
            }
            else if (!track.refModel) {
                const cap = _captureCroppedVideoFrame(video, track.uvBox, _rawLumaScratch, _rawAlphaScratch);
                if (cap === 'tainted') {
                    track.tainted = true;
                    outWarp.fill(0);
                    return false;
                }
                if (cap === 'ok') {
                    track.refModel = buildLkReferenceModel(_rawLumaScratch, _rawAlphaScratch, FINE_DIM);
                    track.firstSampleMs = now;
                    track.lastSampleMs = now;
                    const off = binIdx * WARP_FLOATS;
                    track.bins.fill(0, off, off + WARP_FLOATS);
                    track.filled[binIdx] = 1;
                    track.filledCount = 1;
                    track.liveWarp.fill(0);
                }
            }
            else {
                const cap = _captureCroppedVideoFrame(video, track.uvBox, _rawLumaScratch, _rawAlphaScratch);
                if (cap === 'tainted') {
                    track.tainted = true;
                    track.refModel = null;
                    outWarp.fill(0);
                    return false;
                }
                if (cap === 'ok') {
                    const spanU = track.uvBox[2] - track.uvBox[0];
                    const spanV = track.uvBox[3] - track.uvBox[1];
                    solveLkGridWarp(track.refModel, _rawLumaScratch, _rawAlphaScratch, spanU, spanV, _tmpWarp);
                    const off = binIdx * WARP_FLOATS;
                    track.bins.set(_tmpWarp, off);
                    track.filled[binIdx] = 1;
                    track.filledCount++;
                    track.lastSampleMs = now;
                    track.stallPolls = 0;
                    for (let f = 0; f < WARP_FLOATS; f++) {
                        track.liveWarp[f] += (_tmpWarp[f] - track.liveWarp[f]) * 0.65;
                    }
                    if (track.filledCount >= track.binCount) {
                        _finalizeTrack(track);
                    }
                }
            }
        }
        else if (track.filledCount > 0 && binIdx !== track.lastBinIdx) {
            track.lastBinIdx = binIdx;
            const elapsedS = (now - track.firstSampleMs) * 0.001;
            const fillRatio = track.filledCount / track.binCount;
            if (fillRatio >= 0.75 && elapsedS >= track.duration * 1.35) {
                track.stallPolls++;
                if (track.stallPolls >= 6) {
                    _finalizeTrack(track);
                }
            }
        }
        if (outRect && outRect.length >= 4)
            outRect.set(track.shaderRect);
        _readInterpolatedBin(track, t, outWarp);
        return true;
    }
    // Streaming fallback (>30s or non-finite duration)
    if ((now - track.lastSampleMs) >= STREAM_SAMPLE_INTERVAL_MS && (now - _lastGlobalSampleMs) >= GLOBAL_SAMPLE_COOLDOWN_MS) {
        _lastGlobalSampleMs = now;
        if (!track.uvBoxReady) {
            const boxRes = _detectTightSubjectUvBox(video);
            if (boxRes === 'tainted') {
                track.tainted = true;
                outWarp.fill(0);
                return false;
            }
            if (boxRes !== 'not-ready') {
                _setTrackUvBox(track, boxRes);
                track.uvBoxReady = true;
            }
        }
        else if (!track.refModel) {
            const cap = _captureCroppedVideoFrame(video, track.uvBox, _rawLumaScratch, _rawAlphaScratch);
            if (cap === 'tainted') {
                track.tainted = true;
                outWarp.fill(0);
                return false;
            }
            if (cap === 'ok') {
                track.refModel = buildLkReferenceModel(_rawLumaScratch, _rawAlphaScratch, FINE_DIM);
                track.firstSampleMs = now;
                track.lastSampleMs = now;
            }
        }
        else {
            const cap = _captureCroppedVideoFrame(video, track.uvBox, _rawLumaScratch, _rawAlphaScratch);
            if (cap === 'tainted') {
                track.tainted = true;
                track.refModel = null;
                outWarp.fill(0);
                return false;
            }
            if (cap === 'ok') {
                const spanU = track.uvBox[2] - track.uvBox[0];
                const spanV = track.uvBox[3] - track.uvBox[1];
                solveLkGridWarp(track.refModel, _rawLumaScratch, _rawAlphaScratch, spanU, spanV, _tmpWarp);
                track.lastSampleMs = now;
                for (let f = 0; f < WARP_FLOATS; f++) {
                    track.liveWarp[f] += (_tmpWarp[f] - track.liveWarp[f]) * 0.45;
                }
            }
        }
    }
    if (outRect && outRect.length >= 4)
        outRect.set(track.shaderRect);
    outWarp.set(track.liveWarp);
    return true;
}
/**
 * Register an optional pre-baked 4×4 motion warp track for a video URL.
 * `frames` is an array of 32-element UV shift arrays (16 `[dx, dy]` pairs matching `WARP_BOX_POS × WARP_BOX_POS`
 * inside `uvBox` `[u0, v0, u1, v1]`, defaulting to `[0, 0, 1, 1]`).
 */
export function registerVideoMotionTrack(videoUrl, { duration, frames, uvBox = [0, 0, 1, 1] }) {
    const key = String(videoUrl || '').trim();
    const dur = Number(duration);
    if (!key || !(dur > 0) || !frames)
        return false;
    let flat;
    let binCount;
    if (frames instanceof Float32Array) {
        if (frames.length < WARP_FLOATS * 2 || frames.length % WARP_FLOATS !== 0)
            return false;
        binCount = frames.length / WARP_FLOATS;
        flat = new Float32Array(frames);
    }
    else if (Array.isArray(frames) && frames.length >= 2) {
        binCount = frames.length;
        flat = new Float32Array(binCount * WARP_FLOATS);
        for (let i = 0; i < binCount; i++) {
            const row = frames[i];
            if (!row || row.length < WARP_FLOATS)
                return false;
            const off = i * WARP_FLOATS;
            for (let f = 0; f < WARP_FLOATS; f++) {
                flat[off + f] = _clamp(Number(row[f]) || 0, -MAX_NODE_SHIFT_UV, MAX_NODE_SHIFT_UV);
            }
        }
    }
    else {
        return false;
    }
    const track = _createTrack(key);
    if (Array.isArray(uvBox) && uvBox.length === 4) {
        _setTrackUvBox(track, [
            _clamp(Number(uvBox[0]) || 0, 0, 0.9),
            _clamp(Number(uvBox[1]) || 0, 0, 0.9),
            _clamp(Number(uvBox[2]) || 1, 0.1, 1),
            _clamp(Number(uvBox[3]) || 1, 0.1, 1)
        ]);
    }
    track.duration = dur;
    track.binCount = binCount;
    track.bins = flat;
    track.filled = new Uint8Array(binCount).fill(1);
    track.filledCount = binCount;
    track.complete = true;
    _urlTrackCache.set(key, track);
    while (_urlTrackCache.size > MAX_TRACK_CACHE) {
        const oldest = _urlTrackCache.keys().next().value;
        if (oldest === undefined)
            break;
        _urlTrackCache.delete(oldest);
    }
    return true;
}
/** Diagnostic snapshot of cached video motion tracks. */
export function getVideoMotionStats() {
    let complete = 0;
    let warming = 0;
    let tainted = 0;
    for (const t of _urlTrackCache.values()) {
        if (t.tainted)
            tainted++;
        else if (t.complete)
            complete++;
        else
            warming++;
    }
    return { cached: _urlTrackCache.size, complete, warming, tainted };
}
/** Clear all cached video motion tracks (used in tests / diagnostics). */
export function clearVideoMotionCache() {
    _urlTrackCache.clear();
    _lastGlobalSampleMs = -1e9;
}
