import { MODULE_ID, FALLBACK_IMAGE, isRealImage } from './constants.mjs';
import { getActorDisplayName, getActorDisplayPortrait } from '../cut-ins/utils/actor-intro-data.mjs';
import { ensureCutInFonts } from '../cut-ins/utils/overlay-utils.mjs';
import { isAnimatedImage } from '../utils/image-utils.mjs';
const SLICE_CACHE_MAX = 64;
const _eyeSliceCache = new Map();
const URGENT_HOLD_MS = 1480;
const URGENT_OUT_MS = 280;
function clamp01(v) {
    return v < 0 ? 0 : (v > 1 ? 1 : v);
}
function prefersReducedMotion() {
    try {
        return Boolean(globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
    }
    catch {
        return false;
    }
}
/**
 * Locates the character's head & eye line on the Introduction portrait and bakes
 * a crisp high-resolution eye-level panoramic slice (1500x360) for the Persona 5
 * critical cut-in strip.
 */
function resolveEyeCutinSlice(src) {
    const fallback = {
        src: src || FALLBACK_IMAGE,
        isBakedSlice: false,
        cxPct: 50,
        cyPct: 19,
        zoom: 2.7
    };
    if (!src || typeof Image === 'undefined' || typeof document === 'undefined') {
        return Promise.resolve(fallback);
    }
    if (src.toLowerCase().endsWith('.svg'))
        return Promise.resolve(fallback);
    const cached = _eyeSliceCache.get(src);
    if (cached)
        return cached;
    const job = (async () => {
        try {
            if (await isAnimatedImage(src))
                return fallback;
        }
        catch {
            /* static */
        }
        return await new Promise((resolve) => {
            const img = new Image();
            img.crossOrigin = 'anonymous';
            img.onload = () => {
                try {
                    const nw = img.naturalWidth;
                    const nh = img.naturalHeight;
                    if (!nw || !nh) {
                        resolve(fallback);
                        return;
                    }
                    const probeMax = 512;
                    const ps = Math.min(1, probeMax / Math.max(nw, nh));
                    const pw = Math.max(1, Math.round(nw * ps));
                    const ph = Math.max(1, Math.round(nh * ps));
                    const probe = document.createElement('canvas');
                    probe.width = pw;
                    probe.height = ph;
                    const pctx = probe.getContext('2d');
                    if (!pctx) {
                        resolve(fallback);
                        return;
                    }
                    pctx.drawImage(img, 0, 0, pw, ph);
                    const d = pctx.getImageData(0, 0, pw, ph).data;
                    let hasAlpha = false;
                    for (let i = 3; i < d.length; i += 16) {
                        if (d[i] < 240) {
                            hasAlpha = true;
                            break;
                        }
                    }
                    let eyeXNorm = 0.5;
                    let eyeYNorm = 0.19;
                    let headWNorm = 0.30;
                    if (hasAlpha) {
                        let sumX = 0;
                        let cntX = 0;
                        let bodyY0 = ph;
                        let bodyY1 = 0;
                        for (let y = 0; y < ph; y += 2) {
                            const row = y * pw * 4;
                            for (let x = 0; x < pw; x += 2) {
                                if (d[row + x * 4 + 3] > 40) {
                                    if (y < bodyY0)
                                        bodyY0 = y;
                                    if (y > bodyY1)
                                        bodyY1 = y;
                                    if (y > ph * 0.24 && y < ph * 0.66) {
                                        sumX += x;
                                        cntX++;
                                    }
                                }
                            }
                        }
                        const torsoCX = cntX > 0 ? sumX / cntX : pw * 0.5;
                        const bodyH = Math.max(1, bodyY1 - bodyY0);
                        const scanMaxY = Math.min(ph, Math.round(bodyY0 + bodyH * 0.36));
                        let headTopY = -1;
                        const headRuns = [];
                        for (let y = bodyY0; y < scanMaxY; y++) {
                            const row = y * pw * 4;
                            const runs = [];
                            let inRun = false;
                            let r0 = 0;
                            for (let x = 0; x < pw; x++) {
                                const op = d[row + x * 4 + 3] > 64;
                                if (op && !inRun) {
                                    inRun = true;
                                    r0 = x;
                                }
                                else if (!op && inRun) {
                                    inRun = false;
                                    if (x - r0 >= pw * 0.035)
                                        runs.push([r0, x - 1]);
                                }
                            }
                            if (inRun && pw - r0 >= pw * 0.035)
                                runs.push([r0, pw - 1]);
                            const central = runs
                                .filter(([a, b]) => {
                                const mid = (a + b) * 0.5;
                                return Math.abs(mid - torsoCX) < pw * 0.23 && (b - a) < pw * 0.58;
                            })
                                .sort((u, v) => Math.abs((u[0] + u[1]) * 0.5 - torsoCX) -
                                Math.abs((v[0] + v[1]) * 0.5 - torsoCX));
                            if (central.length > 0) {
                                const best = central[0];
                                if (headTopY < 0 && best[1] - best[0] >= pw * 0.048)
                                    headTopY = y;
                                if (headTopY >= 0) {
                                    headRuns.push({ y, x0: best[0], x1: best[1], w: best[1] - best[0] });
                                }
                            }
                        }
                        if (headTopY >= 0 && headRuns.length > 6) {
                            const templeMinY = headTopY + Math.max(3, Math.round(bodyH * 0.028));
                            const templeMaxY = headTopY + Math.max(12, Math.round(bodyH * 0.112));
                            let templeRuns = headRuns.filter(r => r.y >= templeMinY && r.y <= templeMaxY);
                            if (templeRuns.length < 4) {
                                templeRuns = headRuns.slice(1, Math.max(5, Math.floor(headRuns.length * 0.38)));
                            }
                            const seedW = templeRuns[Math.min(3, templeRuns.length - 1)]?.w || pw * 0.18;
                            const cleanFace = [];
                            let refW = seedW;
                            for (const r of templeRuns) {
                                if (cleanFace.length >= 4 && r.w > refW * 1.28)
                                    break;
                                cleanFace.push(r);
                                if (r.w > refW * 0.85 && r.w <= refW * 1.22) {
                                    refW = refW * 0.7 + r.w * 0.3;
                                }
                            }
                            const usedRuns = cleanFace.length >= 3 ? cleanFace : templeRuns;
                            const sortedW = usedRuns.map(r => r.w).sort((a, b) => a - b);
                            const trueHeadW = sortedW[Math.floor(sortedW.length * 0.55)] || pw * 0.19;
                            const avgCX = usedRuns.reduce((acc, r) => acc + (r.x0 + r.x1) * 0.5, 0) /
                                Math.max(1, usedRuns.length);
                            const eyeY = headTopY + trueHeadW * 0.61;
                            eyeXNorm = clamp01(avgCX / pw);
                            eyeYNorm = clamp01(eyeY / ph);
                            headWNorm = Math.max(0.11, Math.min(0.52, trueHeadW / pw));
                        }
                    }
                    else {
                        const aspect = nw / nh;
                        eyeXNorm = 0.5;
                        eyeYNorm = aspect < 0.85 ? 0.21 : 0.24;
                        headWNorm = aspect < 0.85 ? 0.32 : 0.27;
                    }
                    const outW = 1500;
                    const outH = 360;
                    const headPxX = headWNorm * nw;
                    const cropH = Math.max(56, Math.min(nh, headPxX * 1.42));
                    const cropW = cropH * (outW / outH);
                    const targetEyeU = 0.45;
                    const targetEyeV = 0.50;
                    const srcX = eyeXNorm * nw - cropW * targetEyeU;
                    const srcY = eyeYNorm * nh - cropH * targetEyeV;
                    const out = document.createElement('canvas');
                    out.width = outW;
                    out.height = outH;
                    const octx = out.getContext('2d');
                    if (!octx) {
                        resolve(fallback);
                        return;
                    }
                    octx.imageSmoothingEnabled = true;
                    octx.imageSmoothingQuality = 'high';
                    const scaleToOut = outH / cropH;
                    const dx = -srcX * scaleToOut;
                    const dy = -srcY * scaleToOut;
                    octx.drawImage(img, 0, 0, nw, nh, dx, dy, nw * scaleToOut, nh * scaleToOut);
                    resolve({
                        src: out.toDataURL('image/webp', 0.93),
                        isBakedSlice: true,
                        cxPct: +(eyeXNorm * 100).toFixed(1),
                        cyPct: +(eyeYNorm * 100).toFixed(1),
                        zoom: 1
                    });
                }
                catch {
                    resolve(fallback);
                }
            };
            img.onerror = () => resolve(fallback);
            img.src = src;
        });
    })();
    if (_eyeSliceCache.size >= SLICE_CACHE_MAX) {
        const oldest = _eyeSliceCache.keys().next().value;
        if (oldest !== undefined)
            _eyeSliceCache.delete(oldest);
    }
    _eyeSliceCache.set(src, job);
    return job;
}
/* ── Multi-layer Nano Banana 3 Persona 5 Cut-in Assets ─────────────────── */
const P5_ASSET_FILES = {
    crimsonBg: 'p5-crimson-bg.webp',
    jawTop: 'p5-jaw-top.webp',
    jawBot: 'p5-jaw-bot.webp',
    windowMask: 'p5-window-mask.webp',
    brushGlyph: 'p5-brush-glyph.webp',
    nametag: 'p5-nametag.webp'
};
const REQUEST_SFX_FILES = {
    normal: 'sfx-normal.mp3',
    urgent: 'sfx-urgent.mp3'
};
const P5_ASSET_REV = '2';
let _p5AssetsPreloaded = false;
function p5AssetUrl(file) {
    const rel = `modules/showstopper/assets/requests/${file}?v=${P5_ASSET_REV}`;
    try {
        if (globalThis.foundry?.utils?.getRoute)
            return foundry.utils.getRoute(rel);
    }
    catch {
        /* fallback */
    }
    return rel;
}
export function playRequestSfx(kind) {
    try {
        if (!game.settings?.get?.(MODULE_ID, 'requestsSound'))
            return;
        const rawVol = Number(game.settings?.get?.('core', 'globalInterfaceVolume'));
        const baseVol = Number.isFinite(rawVol) ? rawVol : 0.6;
        if (baseVol <= 0.001)
            return;
        // Compensate natural peak difference (sfx-urgent peak ~0.23, sfx-normal bell peak ~0.46)
        const volume = kind === 'urgent'
            ? Math.min(1, baseVol * 1.15)
            : Math.min(1, baseVol * 0.55);
        const src = p5AssetUrl(REQUEST_SFX_FILES[kind]);
        const helper = globalThis.foundry?.audio?.AudioHelper ?? globalThis.AudioHelper;
        if (helper?.play) {
            helper.play({ src, volume, autoplay: true, loop: false }, false);
        }
        else if (typeof Audio !== 'undefined') {
            const a = new Audio(src);
            a.volume = volume;
            a.play().catch(() => { });
        }
    }
    catch {
        /* ignore audio errors */
    }
}
function preloadP5Assets() {
    if (_p5AssetsPreloaded)
        return;
    _p5AssetsPreloaded = true;
    if (typeof Image !== 'undefined') {
        for (const file of Object.values(P5_ASSET_FILES)) {
            const img = new Image();
            img.src = p5AssetUrl(file);
        }
    }
    try {
        const helper = globalThis.foundry?.audio?.AudioHelper ?? globalThis.AudioHelper;
        for (const file of Object.values(REQUEST_SFX_FILES)) {
            helper?.preloadSound?.(p5AssetUrl(file));
        }
    }
    catch {
        /* optional preload */
    }
}
export class RequestCutinsController {
    constructor(panel) {
        this.panel = panel;
        this._urgentOverlay = null;
        this._urgentHoldTimer = 0;
        this._urgentOutTimer = 0;
        this._urgentSeq = 0;
        this._destroyed = false;
        preloadP5Assets();
    }
    destroy() {
        this._destroyed = true;
        this.clearAll();
    }
    clearAll() {
        this._clearUrgentImmediate();
    }
    async play(tier, userId) {
        if (this._destroyed || !userId || tier !== 'urgent')
            return;
        ensureCutInFonts('russo');
        const urgentData = await this._resolveUrgentEyeIdentity(userId);
        if (this._destroyed)
            return;
        this._playUrgentP5Cutin(urgentData);
    }
    async _resolveUrgentEyeIdentity(userId) {
        const user = game.users?.get?.(userId) ?? null;
        const actor = user?.character ?? null;
        if (actor) {
            const token = this.panel?._getTokenForActor?.(actor.id) ?? null;
            const tokenDoc = token?.document ?? null;
            const displayName = getActorDisplayName(actor, tokenDoc) || user?.name || userId;
            const rawPortrait = getActorDisplayPortrait(actor, tokenDoc) || FALLBACK_IMAGE;
            const slice = await resolveEyeCutinSlice(rawPortrait);
            return { displayName, slice };
        }
        const userData = this.panel?.userData?.get?.(userId);
        const resolved = userData ? this.panel?._resolveDisplay?.(userData) : null;
        const displayName = resolved?.displayName || user?.name || userId;
        const rawPortrait = resolved?.displayImage ||
            (isRealImage(user?.avatar) ? user.avatar : null) ||
            FALLBACK_IMAGE;
        const slice = await resolveEyeCutinSlice(rawPortrait);
        return { displayName, slice };
    }
    _clearUrgentImmediate() {
        clearTimeout(this._urgentHoldTimer);
        clearTimeout(this._urgentOutTimer);
        this._urgentHoldTimer = 0;
        this._urgentOutTimer = 0;
        this._urgentOverlay?.remove();
        this._urgentOverlay = null;
    }
    _playUrgentP5Cutin(data) {
        ensureCutInFonts('russo');
        const seq = ++this._urgentSeq;
        this._clearUrgentImmediate();
        const overlay = document.createElement('div');
        overlay.className = 'dvp-req-p5-overlay';
        overlay.setAttribute('role', 'status');
        overlay.setAttribute('aria-live', 'assertive');
        const safeSrc = foundry.utils.escapeHTML(data.slice.src);
        const safeName = foundry.utils.escapeHTML(data.displayName);
        const fallbackStyle = data.slice.isBakedSlice
            ? ''
            : `object-fit: cover; object-position: ${data.slice.cxPct}% ${data.slice.cyPct}%; scale: ${data.slice.zoom};`;
        const bgUrl = foundry.utils.escapeHTML(p5AssetUrl(P5_ASSET_FILES.crimsonBg));
        const topJawUrl = foundry.utils.escapeHTML(p5AssetUrl(P5_ASSET_FILES.jawTop));
        const botJawUrl = foundry.utils.escapeHTML(p5AssetUrl(P5_ASSET_FILES.jawBot));
        const maskUrl = foundry.utils.escapeHTML(p5AssetUrl(P5_ASSET_FILES.windowMask));
        const glyphUrl = foundry.utils.escapeHTML(p5AssetUrl(P5_ASSET_FILES.brushGlyph));
        const tagUrl = foundry.utils.escapeHTML(p5AssetUrl(P5_ASSET_FILES.nametag));
        overlay.innerHTML = `
      <div class="dvp-req-p5-flash"></div>
      <div class="dvp-req-p5-slash-track">
        <div class="dvp-req-p5-band">
          <div class="dvp-req-p5-crack"></div>

          <div class="dvp-req-p5-window"
               style="-webkit-mask-image: url('${maskUrl}'); mask-image: url('${maskUrl}');">
            <img class="dvp-req-p5-crimson-img" src="${bgUrl}" alt="" aria-hidden="true">
            <div class="dvp-req-p5-speed"></div>
            <div class="dvp-req-p5-eye-pan">
              <img class="dvp-req-p5-eye-img${data.slice.isBakedSlice ? ' is-baked' : ''}"
                   src="${safeSrc}" alt="${safeName}" style="${foundry.utils.escapeHTML(fallbackStyle)}"
                   onerror="this.style.visibility='hidden'">
            </div>
          </div>

          <img class="dvp-req-p5-jaw dvp-req-p5-jaw--top" src="${topJawUrl}" alt="" aria-hidden="true">
          <img class="dvp-req-p5-jaw dvp-req-p5-jaw--bot" src="${botJawUrl}" alt="" aria-hidden="true">

          <div class="dvp-req-p5-nametag">
            <img class="dvp-req-p5-nametag-bg" src="${tagUrl}" alt="" aria-hidden="true">
            <span class="dvp-req-p5-nametag-text">${safeName}</span>
          </div>

          <img class="dvp-req-p5-glyph-img" src="${glyphUrl}" alt="" aria-hidden="true">
        </div>
      </div>
    `;
        document.body.appendChild(overlay);
        this._urgentOverlay = overlay;
        playRequestSfx('urgent');
        const effectiveOut = prefersReducedMotion() ? 80 : URGENT_OUT_MS;
        this._urgentHoldTimer = setTimeout(() => {
            if (this._urgentSeq !== seq || !this._urgentOverlay)
                return;
            this._urgentOverlay.classList.add('is-closing');
            this._urgentOutTimer = setTimeout(() => {
                if (this._urgentSeq !== seq)
                    return;
                this._clearUrgentImmediate();
            }, effectiveOut);
        }, URGENT_HOLD_MS);
    }
}
