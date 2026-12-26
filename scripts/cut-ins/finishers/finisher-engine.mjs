/**
 * FinisherEngine — finisher playback engine.
 *
 * One FinisherRunner is created for each finisher invocation on every client.
 * The engine gives choreographers (`play(ctx)` methods of specific finishers)
 * a unified set of primitives living on a single ticker and dying together:
 *
 *   ctx.capture()      — slice the token into a sprite grid (the token is hidden)
 *   ctx.particles()    — recipe-driven particle system
 *   ctx.shockwave()    — expanding ring
 *   ctx.flash()/glow() — radial flash / soft glow
 *   ctx.beam()         — vertical pillar of light
 *   ctx.slash()        — swept strike trail
 *   ctx.bolts()        — lightning chains
 *   ctx.screenFlash()  — fullscreen flash (DOM)
 *   ctx.shake()        — camera shake (layered cleanly into the unified camera controller)
 *   ctx.zoomCamera()   — smooth camera zoom-in and return
 *   ctx.focusShift()   — attacker -> target whip-pan / focus shift (degrades to zoomCamera without attacker)
 *   ctx.dollyCamera()  — smooth dolly-in / pull-back on an active camera session
 *   ctx.cameraPunch()  — impact punch-zoom + Dutch angle + directional kick with elastic settle
 *   ctx.vignettePulse()— brief climax darkening pulse on the dynamic cinema vignette
 *   ctx.dashStrike()   — attacker lunge toward the victim with a strike
 *                        ("token 1 finishes token 2" interaction; requires attackerId)
 *   ctx.tween()/wait()/after() — tween engine on the shared clock
 *
 * Pixi calls follow the style of the rest of the module (lineStyle/moveTo/lineTo,
 * beginFill/drawCircle) and target PIXI v7: blendMode uses numeric values from
 * PIXI.BLEND_MODES (string values appeared in v8), sub-textures use
 * new PIXI.Texture(baseTexture, frame). Lifecycle is managed via CanvasEffect
 * from core/effect-manager: canvasTearDown stops active finishers.
 */
import { CanvasEffect } from '../../core/effect-manager.mjs';
import { stopAllFinisherSounds } from './finisher-audio.mjs';
import { buildCloneBody, upgradeCloneBody, tokenTextureScale, ringScaleCorrection, isRingToken } from '../../general/token-ring.mjs';
import { MODULE_ID } from '../../config.mjs';
import { Rng } from '../../blood/rng.mjs';
import { is3DCanvasActive, shake3DCamera, save3DCameraState, restore3DCameraState, focus3DCameraOnTokens, setToken3DVisible } from '../../integrations/levels-3d.mjs';
// v7: blendMode is numeric; string 'add' is kept as a fallback for v8,
// where the BLEND_MODES enum no longer exists.
const ADD_BLEND = (typeof PIXI !== 'undefined' && PIXI.BLEND_MODES)
    ? PIXI.BLEND_MODES.ADD
    : 'add';
const NORMAL_BLEND = (typeof PIXI !== 'undefined' && PIXI.BLEND_MODES)
    ? PIXI.BLEND_MODES.NORMAL
    : 'normal';
/* ---------------------------------- timings ---------------------------------- */
const _pow = Math.pow;
export const Ease = {
    linear: p => p,
    inQuad: p => p * p,
    outQuad: p => 1 - (1 - p) * (1 - p),
    inOutQuad: p => (p < 0.5 ? 2 * p * p : 1 - _pow(-2 * p + 2, 2) / 2),
    inCubic: p => p * p * p,
    outCubic: p => 1 - _pow(1 - p, 3),
    inOutCubic: p => (p < 0.5 ? 4 * p * p * p : 1 - _pow(-2 * p + 2, 3) / 2),
    inQuart: p => _pow(p, 4),
    outQuart: p => 1 - _pow(1 - p, 4),
    outQuint: p => 1 - _pow(1 - p, 5),
    inExpo: p => (p === 0 ? 0 : _pow(2, 10 * p - 10)),
    outExpo: p => (p === 1 ? 1 : 1 - _pow(2, -10 * p)),
    inOutSine: p => -(Math.cos(Math.PI * p) - 1) / 2,
    outBack: p => 1 + 2.2 * _pow(p - 1, 3) + 1.2 * _pow(p - 1, 2),
    outElastic: p => {
        if (p === 0 || p === 1)
            return p;
        return _pow(2, -9 * p) * Math.sin((p * 10 - 0.75) * (2 * Math.PI / 3)) + 1;
    },
    outBounce: p => {
        const n = 7.5625, d = 2.75;
        if (p < 1 / d)
            return n * p * p;
        if (p < 2 / d)
            return n * (p -= 1.5 / d) * p + 0.75;
        if (p < 2.5 / d)
            return n * (p -= 2.25 / d) * p + 0.9375;
        return n * (p -= 2.625 / d) * p + 0.984375;
    }
};
export function lerpColor(a, b, t) {
    const ar = (a >> 16) & 255, ag = (a >> 8) & 255, ab = a & 255;
    const br = (b >> 16) & 255, bg = (b >> 8) & 255, bb = b & 255;
    const r = Math.round(ar + (br - ar) * t);
    const g = Math.round(ag + (bg - ag) * t);
    const bl = Math.round(ab + (bb - ab) * t);
    return (r << 16) | (g << 8) | bl;
}
/* ------------------------------ particle textures ------------------------------ */
const _texCache = new Map();
function _canvasTex(key, size, draw) {
    if (_texCache.has(key))
        return _texCache.get(key);
    const c = document.createElement('canvas');
    c.width = c.height = size;
    draw(c.getContext('2d'), size);
    const tex = PIXI.Texture.from(c);
    _texCache.set(key, tex);
    return tex;
}
/** Built-in particle shapes (white — color is applied via tint). */
export const ParticleTextures = {
    /** hard dot */
    dot: () => _canvasTex('dot', 32, (g, s) => {
        g.fillStyle = '#fff';
        g.beginPath();
        g.arc(s / 2, s / 2, s / 2, 0, Math.PI * 2);
        g.fill();
    }),
    /** soft radial gradient (embers, glow, mist) */
    soft: () => _canvasTex('soft', 64, (g, s) => {
        const grd = g.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2);
        grd.addColorStop(0, 'rgba(255,255,255,1)');
        grd.addColorStop(0.4, 'rgba(255,255,255,0.55)');
        grd.addColorStop(1, 'rgba(255,255,255,0)');
        g.fillStyle = grd;
        g.fillRect(0, 0, s, s);
    }),
    /**wispy cloud (smoke) */
    smoke: () => _canvasTex('smoke', 96, (g, s) => {
        for (let i = 0; i < 5; i++) {
            const x = s / 2 + (Math.random() - 0.5) * s * 0.4;
            const y = s / 2 + (Math.random() - 0.5) * s * 0.4;
            const r = s * (0.2 + Math.random() * 0.18);
            const grd = g.createRadialGradient(x, y, 0, x, y, r);
            grd.addColorStop(0, 'rgba(255,255,255,0.35)');
            grd.addColorStop(1, 'rgba(255,255,255,0)');
            g.fillStyle = grd;
            g.fillRect(0, 0, s, s);
        }
    }),
    /** elongated streak (sparks, droplets) — oriented vertically */
    streak: () => _canvasTex('streak', 64, (g, s) => {
        const grd = g.createLinearGradient(0, 0, 0, s);
        grd.addColorStop(0, 'rgba(255,255,255,0)');
        grd.addColorStop(0.5, 'rgba(255,255,255,1)');
        grd.addColorStop(1, 'rgba(255,255,255,0)');
        g.fillStyle = grd;
        g.fillRect(s / 2 - s * 0.06, 0, s * 0.12, s);
    }),
    /** polygon shard */
    shard: () => _canvasTex('shard', 40, (g, s) => {
        g.fillStyle = '#fff';
        g.beginPath();
        g.moveTo(s / 2, 2);
        g.lineTo(s - 4, s - 5);
        g.lineTo(s / 2, s - 12);
        g.lineTo(4, s - 5);
        g.closePath();
        g.fill();
    }),
    /** four-ray spark */
    spark: () => _canvasTex('spark', 48, (g, s) => {
        g.strokeStyle = '#fff';
        g.lineWidth = 3;
        g.lineCap = 'round';
        g.beginPath();
        g.moveTo(s / 2, 3);
        g.lineTo(s / 2, s - 3);
        g.moveTo(3, s / 2);
        g.lineTo(s - 3, s / 2);
        g.stroke();
        g.fillStyle = '#fff';
        g.beginPath();
        g.arc(s / 2, s / 2, 5, 0, Math.PI * 2);
        g.fill();
    }),
    /** square pixel (glitch) */
    pixel: () => _canvasTex('pixel', 16, (g, s) => {
        g.fillStyle = '#fff';
        g.fillRect(2, 2, s - 4, s - 4);
    }),
    /** soft glowing ring (photon halo, accretion halo) */
    ring: () => _canvasTex('ring', 128, (g, s) => {
        const grd = g.createRadialGradient(s / 2, s / 2, s * 0.24, s / 2, s / 2, s / 2);
        grd.addColorStop(0, 'rgba(255,255,255,0)');
        grd.addColorStop(0.5, 'rgba(255,255,255,0.22)');
        grd.addColorStop(0.72, 'rgba(255,255,255,0.95)');
        grd.addColorStop(0.86, 'rgba(255,255,255,0.35)');
        grd.addColorStop(1, 'rgba(255,255,255,0)');
        g.fillStyle = grd;
        g.fillRect(0, 0, s, s);
    })
};
function _resolveTexture(tex) {
    if (!tex || typeof tex === 'string')
        return ParticleTextures[tex || 'soft']();
    return tex;
}
/** Sub-texture from a frame rectangle (PIXI v7: baseTexture + frame). */
function _tileTexture(base, frame) {
    const baseTexture = base?.baseTexture ?? base;
    return new PIXI.Texture(baseTexture, frame);
}
/** Light pillar texture (horizontal gradient), cached. */
let _beamTex = null;
function _beamTexture() {
    if (_beamTex)
        return _beamTex;
    const c = document.createElement('canvas');
    c.width = 64;
    c.height = 16;
    const g2 = c.getContext('2d');
    const grd = g2.createLinearGradient(0, 0, 64, 0);
    grd.addColorStop(0, 'rgba(255,255,255,0)');
    grd.addColorStop(0.5, 'rgba(255,255,255,1)');
    grd.addColorStop(1, 'rgba(255,255,255,0)');
    g2.fillStyle = grd;
    g2.fillRect(0, 0, 64, 16);
    _beamTex = PIXI.Texture.from(c);
    return _beamTex;
}
/** Pre-builds all procedural finisher textures (ParticleTextures + beam) and returns them for optional GPU upload. */
export function warmupFinisherTextures() {
    const list = [];
    if (typeof document === 'undefined' || !globalThis.PIXI?.Texture?.from)
        return list;
    for (const fn of Object.values(ParticleTextures)) {
        try {
            const t = fn();
            if (t)
                list.push(t);
        }
        catch { /* noop */ }
    }
    try {
        const b = _beamTexture();
        if (b)
            list.push(b);
    }
    catch { /* noop */ }
    return list;
}
/* --------------------------------- particles --------------------------------- */
class ParticleSystem {
    constructor(runner, recipe) {
        this.runner = runner;
        this.recipe = recipe;
        this.texture = _resolveTexture(recipe.texture);
        this.blend = recipe.blend === 'normal' ? NORMAL_BLEND : ADD_BLEND;
        this.max = Math.max(2, Math.round((recipe.count ?? 120) * (runner.options.intensity ?? 1)));
        this.container = new PIXI.Container();
        runner.layer.addChild(this.container);
        this.pool = [];
        this.live = [];
        for (let i = 0; i < this.max; i++) {
            const s = new PIXI.Sprite(this.texture);
            s.anchor.set(0.5);
            s.visible = false;
            s.blendMode = this.blend;
            this.container.addChild(s);
            this.pool.push(s);
        }
        this.running = true;
        this.emitUntil = Number.isFinite(recipe.duration) ? runner.clock + recipe.duration : Infinity;
        this._acc = 0;
        runner._addSystem(this);
    }
    /** One-shot burst of n particles (spawn callback can be overridden per call). */
    burst(n = 10, spawn = null) {
        if (!this.running)
            return;
        const count = Math.max(1, Math.round(n * (this.runner.options.intensity ?? 1)));
        for (let i = 0; i < count; i++)
            this._spawn(spawn ?? this.recipe.spawn);
    }
    /** Stop emission; live particles finish fading out on their own. */
    stop() { this.running = false; this.emitUntil = 0; }
    _spawn(spawn) {
        const s = this.pool.pop();
        if (!s)
            return;
        const rec = this.recipe;
        // ALL spawn randomness runs through the runner's seeded stream (_rng): every client
        // gets identical particle lifetimes/sizes/angles/tints (Math.random remains only
        // in camera shake and smoke texture baking, which do not affect client sync)
        const rng = this.runner._rng;
        const p = {
            sprite: s,
            x: 0, y: 0, vx: 0, vy: 0,
            t: 0,
            life: rng.range(rec.life?.[0] ?? 600, rec.life?.[1] ?? 1200),
            size: rng.range(rec.size?.[0] ?? 4, rec.size?.[1] ?? 8),
            shrink: rec.shrink ?? 0,
            alpha: rng.range(rec.alpha?.[0] ?? 0.9, rec.alpha?.[1] ?? rec.alpha?.[0] ?? 0.9),
            fadeIn: rec.fadeIn ?? 0.1,
            fadeOut: rec.fadeOut ?? 0.5,
            rot: rec.rot ? rng.range(rec.rot[0], rec.rot[1])
                // smoke without explicit rot — identical blob copies in the same orientation
                // twinned visibly during slow drift: randomize a full turn
                : (rec.texture === 'smoke' ? rng.angle() : 0),
            spin: rng.range(rec.spin?.[0] ?? 0, rec.spin?.[1] ?? 0),
            gravity: rec.gravity ?? 0,
            drag: rec.drag ?? 0,
            phase: rng.angle(),
            tintFrom: null, tintTo: null
        };
        const tint = rec.tint;
        if (Array.isArray(tint))
            s.tint = rec.tint[rng.int(tint.length)] ?? 0xffffff;
        else if (tint && typeof tint === 'object') {
            p.tintFrom = tint.from;
            p.tintTo = tint.to;
            s.tint = tint.from;
        }
        else if (typeof tint === 'number')
            s.tint = tint;
        s.rotation = p.rot;
        s.width = s.height = p.size;
        if (typeof spawn === 'function') {
            try {
                spawn(p, this.runner);
            }
            catch (e) {
                console.error('showstopper | particle spawn failed', e);
            }
        }
        // Position and visibility are set AFTER the spawn callback: previously visible=true
        // stood before positioning, so a recycled sprite rendered for one frame at the spot
        // where it DIED (droplet flashes at old positions on every pool cycle).
        // alpha=0 also clears any one-frame tail from the PREVIOUS life (up to 5%).
        s.position.set(p.x, p.y);
        s.alpha = 0;
        s.visible = true;
        this.live.push(p);
    }
    _update(dms) {
        // continuous rate-based emission
        if (this.running && this.runner.clock < this.emitUntil && this.recipe.rate) {
            this._acc += (this.recipe.rate * (this.runner.options.intensity ?? 1)) * dms / 1000;
            while (this._acc >= 1) {
                this._acc -= 1;
                this._spawn(this.recipe.spawn);
            }
        }
        const dt = dms / 1000;
        for (let i = this.live.length - 1; i >= 0; i--) {
            const p = this.live[i];
            p.t += dms;
            const k = p.t / p.life;
            if (k >= 1 || !p.sprite) {
                p.sprite.visible = false;
                if (p.sprite)
                    this.pool.push(p.sprite);
                this.live.splice(i, 1);
                continue;
            }
            if (p.drag) {
                const f = Math.max(0, 1 - p.drag * dt);
                p.vx *= f;
                p.vy *= f;
            }
            p.vy += p.gravity * dt;
            p.x += p.vx * dt;
            p.y += p.vy * dt;
            p.rot += p.spin * dt;
            if (this.recipe.update) {
                try {
                    this.recipe.update(p, dms, this.runner);
                }
                catch { /* custom physics must not crash the ticker */ }
            }
            const s = p.sprite;
            s.position.set(p.x, p.y);
            s.rotation = p.rot;
            const sz = Math.max(0.5, p.size * (1 - p.shrink * k));
            s.width = s.height = sz;
            // alpha curve: quick fadeIn, long fadeOut
            let a = p.alpha;
            if (k < p.fadeIn)
                a *= k / p.fadeIn;
            else if (k > 1 - p.fadeOut)
                a *= Math.max(0, (1 - k) / p.fadeOut);
            s.alpha = a;
            if (p.tintTo !== null && p.tintFrom !== null)
                s.tint = lerpColor(p.tintFrom, p.tintTo, k);
        }
    }
    _destroy() {
        this.running = false;
        this.container.destroy({ children: true });
    }
    get activeCount() { return this.live.length; }
}
/* ------------------------------- token capture ------------------------------- */
/**
 * SUBJECT bounds of a dynamic-ring token / art bounds of a standard token —
 * the rectangle sliced into capture tiles:
 *  - ring token: document footprint * textureScale (in core, the subject does
 *    not grow with grid-mode mesh enlargement and does NOT grow with ring scale
 *    correction — ring.subject.scale inflates/shrinks only the ring BAND);
 *  - standard token: actually rendered mesh — mesh.width/height (local sprite
 *    properties without camera transforms; getBounds() cannot be used here);
 *    fallback — bounds * |texture.scaleX/Y| (summon art often has bounds larger
 *    than the visible artwork due to transparent margins).
 */
export function _computeSubjectRect(token, baseGrid) {
    const center = token?.center ?? {
        x: (token?.x ?? 0) + baseGrid / 2,
        y: (token?.y ?? 0) + baseGrid / 2
    };
    if (isRingToken(token?.document)) {
        const ts = tokenTextureScale(token.document);
        const w = Math.max(1, Number(token.document.width) || 1) * baseGrid * ts;
        const h = Math.max(1, Number(token.document.height) || 1) * baseGrid * ts;
        return new PIXI.Rectangle(center.x - w / 2, center.y - h / 2, w, h);
    }
    let w = 0, h = 0;
    const mesh = token?.mesh;
    if (mesh) {
        w = Math.abs(Number(mesh.width) || 0);
        h = Math.abs(Number(mesh.height) || 0);
    }
    if (!w || !h) {
        const b = token?.bounds ?? { width: baseGrid, height: baseGrid };
        const tex = token?.document?.texture ?? {};
        w = b.width * Math.abs(Number(tex.scaleX) || 1);
        h = b.height * Math.abs(Number(tex.scaleY) || 1);
    }
    return new PIXI.Rectangle(center.x - w / 2, center.y - h / 2, w, h);
}
/**
 * VISIBLE body bounds — what effects scale against (scaleK/grid, zoom,
 * Sequencer garnishes). For a dynamic-ring token this is the subject EXPANDED
 * by the ring band when ring.subject.scale < 1: core samples ring UVs
 * * correction — the band is drawn across quad * 1/correction and EXTENDS past
 * the quad (core adds mesh.padding to fit it), making the ring the visible body
 * boundary. When correction >= 1, the ring sits INSIDE the quad and the subject
 * remains the boundary. Without this adjustment, animations on tokens with a
 * "shrunk" subject only multiplied by textureScale and looked half as large as
 * the visible body at correction = 0.5.
 */
export function _computeVisualBounds(token, baseGrid) {
    const rect = _computeSubjectRect(token, baseGrid);
    if (!isRingToken(token?.document))
        return rect;
    const corr = ringScaleCorrection(token.document);
    if (corr >= 1)
        return rect;
    const w = rect.width / corr, h = rect.height / corr;
    return new PIXI.Rectangle(rect.x - (w - rect.width) / 2, rect.y - (h - rect.height) / 2, w, h);
}
/**
 * Sprite grid reproducing a token's visuals. The token is hidden for the duration
 * of the finisher while the grid lives in the runner's layer. Each tile knows its
 * "home" position and normalized texture coordinates (u/v) — handy for building
 * waves and diagonals. ghost() provides a full-size silhouette for flashes.
 */
const RING_ONLY_ART_PATH = 'modules/showstopper/assets/ring-blank.png';
/**
 * Synchronously bakes the live token mesh (including its native Foundry Dynamic
 * Token Ring, pop-out subject, mask, colors, flip, rotation, and active blood
 * overlay) into a 2x RenderTexture + 2D canvas so the ring is physically bound
 * to the token and participates in every slice, shatter, burn, glitch, and
 * scatter choreography instead of sitting frozen on the floor.
 */
export function bakeLiveTokenComposite(token, { includeNonRing = false } = {}) {
    try {
        if (!token || (!includeNonRing && token.isVisible === false))
            return null;
        if (!includeNonRing && !isRingToken(token.document))
            return null;
        const mesh = token.mesh;
        if (!mesh?.texture?.valid)
            return null;
        const renderer = globalThis.canvas?.app?.renderer;
        if (typeof renderer?.render !== 'function')
            return null;
        if (typeof PIXI?.RenderTexture?.create !== 'function' || typeof PIXI?.Matrix !== 'function')
            return null;
        const sx = Number(mesh.scale?.x) || 1;
        const sy = Number(mesh.scale?.y) || 1;
        const rot = Number(mesh.rotation) || 0;
        const cos = Math.cos(rot);
        const sin = Math.sin(rot);
        const b = typeof mesh.getLocalBounds === 'function' ? mesh.getLocalBounds() : null;
        let maxAbsX = (Number(token.w) || 100) * 0.55;
        let maxAbsY = (Number(token.h) || 100) * 0.55;
        if (b && Number.isFinite(b.width) && Number.isFinite(b.height) && b.width > 0 && b.height > 0) {
            const xs = [b.x, b.x + b.width];
            const ys = [b.y, b.y + b.height];
            for (const lx of xs) {
                for (const ly of ys) {
                    const px = lx * sx;
                    const py = ly * sy;
                    const rx = Math.abs(px * cos - py * sin);
                    const ry = Math.abs(px * sin + py * cos);
                    if (rx > maxAbsX)
                        maxAbsX = rx;
                    if (ry > maxAbsY)
                        maxAbsY = ry;
                }
            }
        }
        const halfW = Math.min(1024, Math.max(8, Math.ceil(maxAbsX) + 6));
        const halfH = Math.min(1024, Math.max(8, Math.ceil(maxAbsY) + 6));
        const W = halfW * 2;
        const H = halfH * 2;
        // Cap physical RenderTexture size at 1024px on the long side so huge/scaled tokens
        // never allocate 4096x4096 FBOs or stall the GPU on composite capture.
        const maxDim = Math.max(W, H);
        const resolution = Math.max(1, Math.min(2, 1024 / Math.max(1, maxDim)));
        const rt = PIXI.RenderTexture.create({ width: W, height: H, resolution });
        const savedVis = mesh.visible;
        const savedRend = mesh.renderable;
        const savedAlpha = mesh.alpha;
        const mx = Number(mesh.x) || 0;
        const my = Number(mesh.y) || 0;
        try {
            mesh.visible = true;
            mesh.renderable = true;
            mesh.alpha = 1;
            const tr = new PIXI.Matrix().translate(halfW - mx, halfH - my);
            renderer.render(mesh, { renderTexture: rt, clear: true, transform: tr });
        }
        finally {
            mesh.visible = savedVis;
            mesh.renderable = savedRend;
            mesh.alpha = savedAlpha;
        }
        // Helper: GPU-downscale RT before gl.readPixels so readback transfers kilobytes
        // instead of megabytes, and ONLY execute readback lazily when a choreography
        // actually needs CPU pixel access (slice / perforatable body / alpha probe).
        const extractScaled = (maxPx) => {
            try {
                if (!rt || rt.destroyed || typeof renderer.extract?.canvas !== 'function')
                    return null;
                const physW = Math.max(1, Math.round(W * resolution));
                const physH = Math.max(1, Math.round(H * resolution));
                const physMax = Math.max(physW, physH);
                if (physMax <= maxPx || !globalThis.PIXI?.Sprite) {
                    return renderer.extract.canvas(rt) ?? null;
                }
                const s = maxPx / physMax;
                const tw = Math.max(2, Math.round(physW * s));
                const th = Math.max(2, Math.round(physH * s));
                const smallRt = PIXI.RenderTexture.create({ width: tw, height: th, resolution: 1 });
                const spr = new PIXI.Sprite(rt);
                spr.width = tw;
                spr.height = th;
                try {
                    renderer.render(spr, { renderTexture: smallRt, clear: true });
                    return renderer.extract.canvas(smallRt) ?? null;
                }
                finally {
                    try {
                        spr.destroy({ texture: false, baseTexture: false });
                    }
                    catch { /* noop */ }
                    try {
                        smallRt.destroy(true);
                    }
                    catch { /* noop */ }
                }
            }
            catch {
                return null;
            }
        };
        let cachedCanvas = undefined;
        const smallCanvasCache = new Map();
        return {
            tex: rt,
            get canvas() {
                if (cachedCanvas === undefined)
                    cachedCanvas = extractScaled(768);
                return cachedCanvas;
            },
            getSmallCanvas(maxPx = 128) {
                const key = Math.max(32, Math.min(768, Math.round(maxPx)));
                if (cachedCanvas)
                    return cachedCanvas;
                if (smallCanvasCache.has(key))
                    return smallCanvasCache.get(key);
                const cv = extractScaled(key);
                smallCanvasCache.set(key, cv);
                return cv;
            },
            rect: { x: mx - halfW, y: my - halfH, width: W, height: H }
        };
    }
    catch {
        return null;
    }
}
function _bakeLiveMeshComposite(token) {
    return bakeLiveTokenComposite(token, { includeNonRing: false });
}
class TokenCapture {
    constructor(runner, { cols = null, rows = null } = {}) {
        const token = runner.token;
        const mesh = token?.mesh;
        this.runner = runner;
        this.valid = false;
        this.token = token;
        this.tiles = [];
        this.hasComposite = false;
        this._compositeRef = null;
        // scene visibility: a token invisible to this client (vision/fog) is not
        // "killed" via a clone — surrounding effects still play, without revealing the body
        if (token.isVisible === false)
            return;
        if (!mesh?.texture)
            return;
        const comp = runner._composite;
        if (comp?.tex && comp?.rect) {
            this._build(comp.tex, comp.rect, cols, rows, { preBaked: true });
            this.hasComposite = true;
            this._compositeRef = comp;
            this.container = new PIXI.Container();
            this.container.alpha = (token.document?.alpha ?? 1) * (mesh.alpha ?? 1);
            for (const t of this.tiles)
                this.container.addChild(t.sprite);
            this.ringTile = null;
            runner.layer.addChild(this.container);
            this.valid = true;
            return;
        }
        const base = mesh.texture;
        // Tiles are sliced across the ART bounds (subjectRect): for a ring token this is
        // the subject without ring-band expansion. The visible body boundary (for effect
        // scaling) is runner.visualRect; mesh.getBounds() cannot be used here (screen axes).
        const rect = runner.subjectRect;
        if (!rect)
            return;
        this._build(base, rect, cols, rows);
        this.container = new PIXI.Container();
        this.container.alpha = (token.document?.alpha ?? 1) * (mesh.alpha ?? 1);
        // Dynamic token ring — built with the same code as the drag preview
        // (shared module scripts/general/token-ring.mjs). The subject INSIDE the
        // ring body is disabled: the character body is drawn by the tiles (scattered
        // or dissolved by choreography). Otherwise a second copy of the character sits
        // beneath the tiles and "snaps back" once they scatter, leaving an untouched
        // duplicate token body throughout the animation.
        let ringTile = null;
        try {
            const ringBody = buildCloneBody(token.document, runner.baseGrid);
            if (ringBody) {
                ringBody.position.set(rect.x + rect.width / 2, rect.y + rect.height / 2);
                if (ringBody._subjectSprite) {
                    ringBody._subjectSprite.renderable = false;
                    ringBody._subjectSprite.visible = false;
                }
                this.container.addChild(ringBody);
                // size compatibility with tiles (see _makeRingTileSized)
                this._makeRingTileSized(ringBody);
                ringTile = {
                    sprite: ringBody,
                    hx: rect.x + rect.width / 2, hy: rect.y + rect.height / 2,
                    col: 0, row: 0, u: 0.5, v: 0.5
                };
                // upgrade vector placeholder to the REAL world spritesheet art
                // (same as drag preview): frames load asynchronously, then we swap the body
                (async () => {
                    try {
                        const upgraded = await upgradeCloneBody(token.document, runner.baseGrid);
                        if (!upgraded || runner._stopped)
                            return;
                        const parent = ringBody.parent;
                        if (!parent || ringBody.destroyed || this.container?.destroyed)
                            return;
                        const idx = Math.max(0, parent.children.indexOf(ringBody));
                        // The clone body lives in SCENE coordinates (the placeholder sits at
                        // rect center rather than parent (0,0) like in drag preview where the
                        // parent itself is positioned). Without copying position, the upgraded
                        // body landed at scene (0,0) and the ring "disappeared".
                        upgraded.position.set(ringBody.position.x, ringBody.position.y);
                        upgraded.visible = ringBody.visible;
                        upgraded.renderable = ringBody.renderable;
                        const targetAlpha = ringBody.alpha;
                        // swap crossfade: both bodies coexist for 150ms — placeholder fades out
                        // while real art fades in (alpha sum ~ constant, zero flicker during
                        // quiet phases); placeholder is destroyed in .then() once complete.
                        // When the ring is currently hidden (e.g. FallFinisher mid-air), swap
                        // immediately without crossfade so it never pops visible early.
                        const shouldCrossfade = targetAlpha > 0 && ringBody.visible !== false;
                        upgraded.alpha = shouldCrossfade ? 0 : targetAlpha;
                        upgraded.rotation = ringBody.rotation;
                        if (upgraded._subjectSprite) {
                            upgraded._subjectSprite.renderable = false;
                            upgraded._subjectSprite.visible = false;
                        }
                        // transfer scale RELATIVE to each body's "full" state: natural dimensions
                        // of the placeholder and real art differ, so raw copyFrom would distort ring size
                        this._makeRingTileSized(upgraded);
                        const rel = ringBody.__ringUnits
                            ? { x: ringBody.scale.x / ringBody.__ringUnits.full.sx, y: ringBody.scale.y / ringBody.__ringUnits.full.sy }
                            : { x: 1, y: 1 };
                        upgraded.scale.x = upgraded.__ringUnits.full.sx * rel.x;
                        upgraded.scale.y = upgraded.__ringUnits.full.sy * rel.y;
                        upgraded.tint = ringBody.tint;
                        parent.addChildAt(upgraded, idx);
                        if (ringTile)
                            ringTile.sprite = upgraded;
                        if (shouldCrossfade) {
                            let baseAlpha = targetAlpha;
                            let lastUpAlpha = 0;
                            this.runner.tween({ k: 0 }, { k: 1 }, {
                                duration: 150, ease: Ease.outQuad,
                                onUpdate: (_k, e) => {
                                    if (!upgraded.destroyed) {
                                        if (Math.abs(upgraded.alpha - lastUpAlpha) > 1e-4)
                                            baseAlpha = upgraded.alpha;
                                        lastUpAlpha = baseAlpha * e;
                                        upgraded.alpha = lastUpAlpha;
                                    }
                                    if (!ringBody.destroyed) {
                                        if (!upgraded.destroyed) {
                                            ringBody.position.set(upgraded.position.x, upgraded.position.y);
                                            ringBody.rotation = upgraded.rotation;
                                        }
                                        ringBody.alpha = baseAlpha * (1 - e);
                                    }
                                }
                            }).then(() => {
                                if (!upgraded.destroyed && Math.abs(upgraded.alpha - lastUpAlpha) <= 1e-4) {
                                    upgraded.alpha = baseAlpha;
                                }
                                parent.removeChild(ringBody);
                                try {
                                    ringBody.destroy({ children: true });
                                }
                                catch { /* empty */ }
                            });
                        }
                        else {
                            parent.removeChild(ringBody);
                            try {
                                ringBody.destroy({ children: true });
                            }
                            catch { /* empty */ }
                        }
                    }
                    catch { /* keep vector placeholder */ }
                })();
            }
        }
        catch { /* ring is optional */ }
        for (const t of this.tiles)
            this.container.addChild(t.sprite);
        // The ring acts as a pseudo-tile: it participates in the finisher alongside
        // the body (flies, rotates, fades, shrinks TOGETHER with tiles — size writes
        // are translated by _makeRingTileSized), while sitting UNDER the body in the
        // container. this.ringTile is exposed for fine-tuning individual choreographies.
        if (ringTile) {
            ringTile.isRing = true;
            this.tiles.push(ringTile);
            this.ringTile = ringTile;
        }
        runner.layer.addChild(this.container);
        // the token itself is hidden by the runner (_hideTokenVisuals) independently of capture
        this.valid = true;
    }
    /** Lazily extracts a CPU 2D canvas from the GPU composite RenderTexture only when needed. */
    get compositeCanvas() {
        return this._compositeRef?.canvas ?? null;
    }
    /** Fast GPU-downscaled composite canvas (e.g. 64px / 256px) for alpha probing without full readback. */
    getSmallCompositeCanvas(maxPx = 128) {
        if (!this._compositeRef)
            return null;
        if (typeof this._compositeRef.getSmallCanvas === 'function') {
            return this._compositeRef.getSmallCanvas(maxPx);
        }
        return this._compositeRef.canvas ?? null;
    }
    _build(base, rect, cols, rows, { preBaked = false } = {}) {
        const grid = this.runner.grid || 100;
        const c = cols ?? Math.min(16, Math.max(6, Math.round(rect.width / (grid * 0.16))));
        const r = rows ?? Math.min(16, Math.max(6, Math.round(rect.height / (grid * 0.16))));
        this.cols = c;
        this.rows = r;
        // token mirroring: PRE-MIRROR THE SOURCE once — reordering frames
        // (below, legacy fallback) flips only THEIR ORDER while pixels inside each
        // cell remain unflipped, reassembling a scrambled mosaic (a sword crossing
        // cell boundaries broke into offset pieces). Pre-baked live mesh composites
        // already include flip, ring, mask, and rotation.
        const flipU = preBaked ? false : (this.token.document?.texture?.scaleX ?? 1) < 0;
        const flipV = preBaked ? false : (this.token.document?.texture?.scaleY ?? 1) < 0;
        let srcBase = base;
        let fx0 = preBaked ? 0 : (base.frame?.x ?? 0);
        let fy0 = preBaked ? 0 : (base.frame?.y ?? 0);
        let srcW = preBaked ? base.width : (base.frame?.width ?? base.width);
        let srcH = preBaked ? base.height : (base.frame?.height ?? base.height);
        if (flipU || flipV) {
            try {
                const src = base.baseTexture?.resource?.source;
                const iw = src?.width ?? src?.naturalWidth ?? 0;
                const ih = src?.height ?? src?.naturalHeight ?? 0;
                // do not mirror pre-generated bases (procedural textures) — they are
                // already aligned; mirror only full-frame image sources
                if (src && iw > 0 && ih > 0 && iw === srcW && ih === srcH) {
                    const cv = document.createElement('canvas');
                    cv.width = iw;
                    cv.height = ih;
                    const g = cv.getContext('2d');
                    g.translate(flipU ? iw : 0, flipV ? ih : 0);
                    g.scale(flipU ? -1 : 1, flipV ? -1 : 1);
                    g.drawImage(src, 0, 0);
                    const bt = new PIXI.BaseTexture(cv);
                    srcBase = new PIXI.Texture(bt);
                    this._mirroredBase = bt; // destroyed in capture.destroy() (runner dispose)
                    fx0 = 0;
                    fy0 = 0;
                    srcW = iw;
                    srcH = ih;
                }
            }
            catch {
                srcBase = base; /* no pixel access — legacy fallback */
            }
        }
        const tw = rect.width / c, th = rect.height / r;
        for (let row = 0; row < r; row++) {
            for (let col = 0; col < c; col++) {
                const u0 = col / c, v0 = row / r;
                // successful pre-mirroring: normal frame order from the mirrored source;
                // legacy fallback (no pixel access): reorder frames as before
                const mirrored = srcBase !== base;
                const fu = flipU && !mirrored ? 1 - u0 - 1 / c : u0;
                const fv = flipV && !mirrored ? 1 - v0 - 1 / r : v0;
                const rx = fx0 + Math.floor(fu * srcW);
                const ry = fy0 + Math.floor(fv * srcH);
                const rw = Math.max(1, Math.min(fx0 + srcW - rx, Math.ceil(srcW / c)));
                const rh = Math.max(1, Math.min(fy0 + srcH - ry, Math.ceil(srcH / r)));
                const frame = new PIXI.Rectangle(rx, ry, rw, rh);
                let tex;
                try {
                    tex = _tileTexture(srcBase, frame);
                }
                catch {
                    tex = srcBase;
                }
                const sprite = new PIXI.Sprite(tex);
                sprite.anchor.set(0.5);
                const hx = rect.x + (col + 0.5) * tw;
                const hy = rect.y + (row + 0.5) * th;
                sprite.position.set(hx, hy);
                const padX = c > 1 ? 1.2 : 0;
                const padY = r > 1 ? 1.2 : 0;
                sprite.width = tw + padX;
                sprite.height = th + padY;
                this.tiles.push({ sprite, hx, hy, col, row, u: u0 + 1 / (2 * c), v: v0 + 1 / (2 * r) });
            }
        }
        this.rect = rect;
        this.center = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    }
    eachTile(fn) { this.tiles.forEach(fn); }
    /** Release the pre-mirrored base texture (called by runner _dispose
        AFTER layer.destroy — child tile sprites are already destroyed by then). */
    destroy() {
        try {
            this._mirroredBase?.destroy(true);
        }
        catch { /* already destroyed */ }
        this._mirroredBase = null;
    }
    /**
     * Tile-compatible size properties for the ring body. Choreographies write
     * width/height on tiles in ABSOLUTE pixels of a single grid cell (baseW/baseH) —
     * writing that directly to a full-size ring collapsed it into a speck on the
     * very first slam. Own properties override PIXI accessors and translate writes
     * into proportions of the ring's "full" size: width = tileW means "full size",
     * 0.4 * tileH means "slam to 40%". Reads are symmetric with writes (unit = one
     * grid cell), so read-then-write patterns in choreographies work without
     * distortion. Direct scale.set() calls remain valid as well, multiplying each
     * body's natural size by the same factor.
     */
    _makeRingTileSized(body) {
        try {
            const full = { sx: body.scale.x || 1, sy: body.scale.y || 1 };
            const tileW = Math.max(1e-6, this.rect.width / this.cols);
            const tileH = Math.max(1e-6, this.rect.height / this.rows);
            body.__ringUnits = { tileW, tileH, full };
            Object.defineProperty(body, 'width', {
                configurable: true,
                get: () => tileW * (body.scale.x / full.sx),
                set: v => { body.scale.x = full.sx * (v / tileW); }
            });
            Object.defineProperty(body, 'height', {
                configurable: true,
                get: () => tileH * (body.scale.y / full.sy),
                set: v => { body.scale.y = full.sy * (v / tileH); }
            });
            // PIXI.Container has no own .tint — color lives on child Sprites/Graphics.
            // Proxy .tint reads/writes with per-channel multiplication against each
            // child's base tint so tweenTileTint and direct t.sprite.tint writes tint
            // the ring alongside body tiles.
            let curTint = 0xFFFFFF;
            for (const ch of body.children ?? []) {
                if (ch && ch.__baseTint === undefined) {
                    ch.__baseTint = Number.isFinite(ch.tint) ? ch.tint : 0xFFFFFF;
                }
            }
            Object.defineProperty(body, 'tint', {
                configurable: true,
                get: () => curTint,
                set: v => {
                    const c = Number.isFinite(v) ? (v & 0xFFFFFF) : 0xFFFFFF;
                    curTint = c;
                    const r = (c >> 16) & 255, g = (c >> 8) & 255, b = c & 255;
                    for (const ch of body.children ?? []) {
                        if (!ch || ch.destroyed)
                            continue;
                        const base = Number.isFinite(ch.__baseTint) ? ch.__baseTint : 0xFFFFFF;
                        const br = Math.round(((base >> 16) & 255) * r / 255);
                        const bg = Math.round(((base >> 8) & 255) * g / 255);
                        const bb = Math.round((base & 255) * b / 255);
                        ch.tint = (br << 16) | (bg << 8) | bb;
                    }
                }
            });
        }
        catch { /* ring remains a plain container */ }
    }
    /** Tiles sorted by distance from a point (nearest first). */
    sortedByDistance(x, y) {
        return [...this.tiles].sort((a, b) => Math.hypot(a.hx - x, a.hy - y) - Math.hypot(b.hx - x, b.hy - y));
    }
    /**
     * Full-size copy of the token (for a "silhouette flash"). tint sets color,
     * 0xffffff produces a white silhouette; blend 'add' makes it additive/glowing.
     * `circular: true` bakes a soft circular alpha mask in Canvas2D so square
     * Dynamic Ring portraits never show hard rectangular corners.
     */
    ghost({ tint = 0xffffff, alpha = 0.9, blend = 'add', circular = false } = {}) {
        const mesh = this.token?.mesh;
        if (!mesh?.texture || !this.rect)
            return null;
        const td = this.token?.document?.texture ?? {};
        const flipX = (td.scaleX ?? 1) < 0;
        const flipY = (td.scaleY ?? 1) < 0;
        let useTex = mesh.texture;
        let bakedFlipped = false;
        if (circular) {
            try {
                const srcTex = mesh.texture;
                const src = srcTex?.baseTexture?.resource?.source;
                const sw = src?.naturalWidth ?? src?.videoWidth ?? src?.width ?? 0;
                const sh = src?.naturalHeight ?? src?.videoHeight ?? src?.height ?? 0;
                if (src && sw >= 4 && sh >= 4 && typeof document !== 'undefined') {
                    const fr = srcTex.frame ?? { x: 0, y: 0, width: sw, height: sh };
                    const res = Number(srcTex.baseTexture?.resolution) || 1;
                    const sx = Math.max(0, Math.min(sw - 1, (fr.x || 0) * res));
                    const sy = Math.max(0, Math.min(sh - 1, (fr.y || 0) * res));
                    const sfW = Math.max(1, Math.min(sw - sx, (fr.width || sw) * res));
                    const sfH = Math.max(1, Math.min(sh - sy, (fr.height || sh) * res));
                    const W = Math.max(32, Math.min(256, Math.round(this.rect.width * 1.5)));
                    const H = Math.max(32, Math.min(256, Math.round(this.rect.height * 1.5)));
                    const cv = document.createElement('canvas');
                    cv.width = W;
                    cv.height = H;
                    const g2 = cv.getContext('2d');
                    if (g2) {
                        g2.save();
                        g2.translate(W / 2, H / 2);
                        if (flipX || flipY)
                            g2.scale(flipX ? -1 : 1, flipY ? -1 : 1);
                        g2.drawImage(src, sx, sy, sfW, sfH, -W / 2, -H / 2, W, H);
                        g2.restore();
                        g2.globalCompositeOperation = 'destination-in';
                        const rad = Math.min(W, H) * 0.5;
                        const grd = g2.createRadialGradient(W / 2, H / 2, rad * 0.66, W / 2, H / 2, rad * 0.98);
                        grd.addColorStop(0, 'rgba(255,255,255,1)');
                        grd.addColorStop(0.75, 'rgba(255,255,255,0.72)');
                        grd.addColorStop(1, 'rgba(255,255,255,0)');
                        g2.fillStyle = grd;
                        g2.fillRect(0, 0, W, H);
                        const maskedTex = PIXI.Texture.from(cv);
                        this.runner._addCleanup(() => { try {
                            maskedTex.destroy(true);
                        }
                        catch { /* noop */ } });
                        useTex = maskedTex;
                        bakedFlipped = true;
                    }
                }
            }
            catch { /* fallback to unmasked mesh texture */ }
        }
        const gRect = (circular || this.hasComposite) ? (this.runner.subjectRect ?? this.rect) : this.rect;
        const s = new PIXI.Sprite(useTex);
        s.anchor.set(0.5);
        s.position.set(this.center.x, this.center.y);
        s.width = gRect.width;
        s.height = gRect.height;
        // mirrored art: capture tiles are flipped via flipU/flipV, whereas a sprite
        // without signed scale would face the wrong way relative to the mosaic body
        if (!bakedFlipped) {
            if (flipX)
                s.scale.x = -Math.abs(s.scale.x);
            if (flipY)
                s.scale.y = -Math.abs(s.scale.y);
        }
        s.tint = tint;
        s.alpha = alpha;
        s.blendMode = blend === 'add' ? ADD_BLEND : NORMAL_BLEND;
        this.runner.layer.addChild(s);
        this.runner._addTransient(s);
        return s;
    }
    /** Average alpha across tiles — useful to check whether everything has dissolved. */
    get averageAlpha() {
        if (!this.tiles.length)
            return 0;
        let sum = 0;
        for (const t of this.tiles)
            sum += t.sprite.alpha;
        return sum / this.tiles.length;
    }
}
/* --------------------------------- runner --------------------------------- */
let _runnerSeq = 0;
function isPhotosensitiveMode() {
    try {
        return canvas?.photosensitiveMode === true || game?.settings?.get?.('core', 'photosensitiveMode') === true;
    }
    catch {
        return false;
    }
}
/**
 * Hidden-token registry: token.id -> { parts, owners }. Only the FIRST owner
 * records the initial visibility state; overlapping runners (double-click,
 * preview on top of combat) merely attach. Otherwise the second runner would
 * record the ALREADY hidden state as the original, inverting the restore chain:
 * the token would reappear mid-animation and end up permanently hidden.
 * Visuals are restored once the LAST owner exits.
 */
const _hiddenTokens = new Map();
// Live FinisherRunner instances (used when handing off pre-existing direct shake deltas
// into the unified cinema camera controller without a 1-frame pivot snap).
const _liveRunners = new Set();
/** Returns true if the given tokenId is currently participating as victim or attacker in any live finisher. */
export function isTokenInActiveFinisher(tokenId) {
    if (!tokenId)
        return false;
    for (const r of _liveRunners) {
        if (r._disposed || r._stopped)
            continue;
        if (r.token?.id === tokenId || r.attacker?.id === tokenId)
            return true;
    }
    return false;
}
const DEG_TO_RAD = Math.PI / 180;
/**
 * Unified 60/144/240fps cinema camera controller shared across all concurrent finishers.
 *
 * Replaces raw `canvas.animatePan` calls so base pan/zoom/dolly, focus-shift whip-pans,
 * impact punch-zoom, Dutch angle (`stage.rotation`), directional impact kick, and smooth
 * trauma shake compose in a single pass with zero conflict and exact refcounted restoration.
 */
class FinisherCameraController {
    constructor() {
        this.depth = 0;
        this.saved = null;
        this.baseX = 0;
        this.baseY = 0;
        this.baseScale = 1;
        this._panTween = null;
        this._impulses = [];
        this._runnerShakes = new Map();
        this._liveTracker = null;
        this._attached = false;
        this._tickFn = (ticker) => this._onTicker(ticker);
    }
    setLiveTracker(runner, desiredScale) {
        if (!runner || runner._isSandbox || runner._stopped || runner._disposed)
            return;
        const req = Number.isFinite(desiredScale) && desiredScale > 0 ? Number(desiredScale) : 1.15;
        this._liveTracker = { runner, desiredScale: req };
        this._ensureTicker();
    }
    clearLiveTracker(runner) {
        if (!this._liveTracker)
            return;
        if (!runner || this._liveTracker.runner === runner) {
            this._liveTracker = null;
        }
    }
    get isActive() {
        return this.saved !== null;
    }
    _ensureTicker() {
        if (this._attached)
            return;
        const ticker = canvas?.app?.ticker;
        if (!ticker)
            return;
        this._attached = true;
        ticker.add(this._tickFn);
    }
    _detachTicker() {
        if (!this._attached)
            return;
        this._attached = false;
        try {
            canvas?.app?.ticker?.remove?.(this._tickFn);
        }
        catch { /* noop */ }
    }
    _cancelExternalCamera() {
        try {
            globalThis.showstopper?.smoothCamera?.cancelAll?.();
        }
        catch { /* noop */ }
        try {
            globalThis.foundry?.canvas?.animation?.CanvasAnimation?.terminateAnimation?.('canvas.animatePan');
        }
        catch { /* noop */ }
    }
    /** Capture the true pre-finisher camera on 0->1, or inherit `saved` if interrupting a return. */
    acquire() {
        const stage = canvas?.stage;
        if (!stage)
            return false;
        if (!this.saved) {
            this._cancelExternalCamera();
            let preShakeX = 0;
            let preShakeY = 0;
            for (const r of _liveRunners) {
                if (r?._shake && (r._shake.lastX !== 0 || r._shake.lastY !== 0)) {
                    preShakeX += r._shake.lastX;
                    preShakeY += r._shake.lastY;
                    this._runnerShakes.set(r, { x: r._shake.lastX, y: r._shake.lastY });
                }
            }
            const origX = (Number(stage.pivot?.x) || 0) - preShakeX;
            const origY = (Number(stage.pivot?.y) || 0) - preShakeY;
            const origS = Number(stage.scale?.x) || 1;
            const origRot = Number(stage.rotation) || 0;
            this.saved = {
                x: origX,
                y: origY,
                s: origS > 0 ? origS : 1,
                rotation: origRot,
                cam3d: is3DCanvasActive() ? save3DCameraState() : null
            };
            this.baseX = this.saved.x;
            this.baseY = this.saved.y;
            this.baseScale = this.saved.s;
        }
        else if (this._panTween?.isReturn) {
            const prev = this._panTween;
            this._panTween = null;
            prev.resolve();
        }
        this.depth++;
        this._ensureTicker();
        return true;
    }
    /** Smoothly interpolate base pan & logarithmic zoom on the unified ticker. */
    panTo({ x = this.baseX, y = this.baseY, scale = this.baseScale, duration = 400, ease = Ease.inOutCubic, isReturn = false } = {}) {
        if (!this.saved || !canvas?.stage)
            return Promise.resolve();
        this._ensureTicker();
        if (isReturn)
            this._liveTracker = null;
        if (this._panTween) {
            const prev = this._panTween;
            this._panTween = null;
            prev.resolve();
        }
        const dur = Math.max(0, Number(duration) || 0);
        const toX = Number.isFinite(x) ? x : this.baseX;
        const toY = Number.isFinite(y) ? y : this.baseY;
        const maxZ = Number(globalThis.CONFIG?.Canvas?.maxZoom) || 3;
        const minZ = Math.max(0.05, Math.min(0.25, this.saved?.s || 0.25, Number(canvas?.dimensions?.minScale) || 0.25));
        const rawS = Number.isFinite(scale) && scale > 0 ? scale : this.baseScale;
        const toS = Math.max(minZ, Math.min(maxZ, rawS));
        if (dur <= 0) {
            this.baseX = toX;
            this.baseY = toY;
            this.baseScale = toS;
            if (isReturn)
                this._finishReturn();
            else
                this._applyFrame();
            return Promise.resolve();
        }
        return new Promise(resolve => {
            this._panTween = {
                fromX: this.baseX,
                fromY: this.baseY,
                fromS: this.baseScale,
                toX,
                toY,
                toS,
                elapsed: 0,
                duration: dur,
                ease: typeof ease === 'function' ? ease : Ease.inOutCubic,
                resolve,
                isReturn
            };
        });
    }
    /** Layer a punch-zoom, Dutch-angle tilt, and directional impact kick with elastic settle. */
    addImpulse(runner, { zoom = 0.16, tiltDeg = 2.0, kick = 18, dir = { x: 1, y: 0 }, attackMs = 50, holdMs = 95, releaseMs = 360, elastic = 0.14 } = {}) {
        if (!this.saved || !canvas?.stage || isPhotosensitiveMode())
            return;
        const zoomMul = Math.max(-0.28, Math.min(0.28, Number(zoom) || 0));
        const clampedDeg = Math.max(-3.5, Math.min(3.5, Number(tiltDeg) || 0));
        const tiltRad = clampedDeg * DEG_TO_RAD;
        const dLen = Math.hypot(dir?.x ?? 0, dir?.y ?? 0) || 1;
        const dx = (dir?.x ?? 1) / dLen;
        const dy = (dir?.y ?? 0) / dLen;
        const scaleDiv = Math.max(0.5, this.baseScale || 1);
        const kickPx = Math.max(-48, Math.min(48, Number(kick) || 0)) / scaleDiv;
        this._impulses.push({
            runner,
            zoomMul,
            tiltRad,
            kickX: dx * kickPx,
            kickY: dy * kickPx,
            attackMs: Math.max(16, Number(attackMs) || 50),
            holdMs: Math.max(0, Number(holdMs) || 0),
            releaseMs: Math.max(60, Number(releaseMs) || 320),
            elastic: Math.max(0, Math.min(0.4, Number(elastic) || 0)),
            elapsed: 0
        });
        this._ensureTicker();
    }
    setRunnerShake(runner, x, y) {
        if (x === 0 && y === 0) {
            this._runnerShakes.delete(runner);
        }
        else {
            this._runnerShakes.set(runner, { x, y });
        }
        if (this.saved)
            this._applyFrame();
    }
    hasRunnerImpulses(runner) {
        for (const imp of this._impulses) {
            if (imp.runner === runner)
                return true;
        }
        return false;
    }
    clearRunner(runner, { dropImpulses = false } = {}) {
        this._runnerShakes.delete(runner);
        if (this._liveTracker?.runner === runner) {
            this._liveTracker = null;
        }
        for (let i = this._impulses.length - 1; i >= 0; i--) {
            const imp = this._impulses[i];
            if (imp.runner !== runner)
                continue;
            if (dropImpulses) {
                this._impulses.splice(i, 1);
            }
            else {
                // Release reference to disposed runner and settle any lingering tail gently
                imp.runner = null;
                if (imp.elapsed < imp.attackMs + imp.holdMs) {
                    imp.holdMs = Math.max(0, imp.elapsed - imp.attackMs);
                }
                const rem = imp.attackMs + imp.holdMs + imp.releaseMs - imp.elapsed;
                if (rem > 160) {
                    imp.releaseMs = Math.max(60, imp.elapsed - imp.attackMs - imp.holdMs + 160);
                }
            }
        }
        if (dropImpulses && this.saved && this.depth > 0) {
            this._applyFrame();
        }
    }
    async release(returnMs = 650) {
        this.depth = Math.max(0, this.depth - 1);
        if (this.depth > 0)
            return;
        const saved = this.saved;
        if (!saved || !canvas?.stage) {
            this._finishReturn();
            return;
        }
        if (is3DCanvasActive() && saved.cam3d) {
            try {
                await restore3DCameraState(saved.cam3d, returnMs);
            }
            finally {
                if (this.depth === 0 && this.saved === saved) {
                    this.saved = null;
                    this._impulses.length = 0;
                    this._runnerShakes.clear();
                    this._detachTicker();
                }
            }
            return;
        }
        await this.panTo({
            x: saved.x,
            y: saved.y,
            scale: saved.s,
            duration: Math.max(0, Number(returnMs) || 0),
            ease: Ease.inOutCubic,
            isReturn: true
        });
    }
    _finishReturn() {
        if (this.depth > 0)
            return;
        const saved = this.saved;
        if (this._panTween) {
            const tw = this._panTween;
            this._panTween = null;
            tw.resolve();
        }
        this._impulses.length = 0;
        this._runnerShakes.clear();
        this._liveTracker = null;
        for (const r of _liveRunners) {
            if (r?._shake) {
                r._shake.lastX = 0;
                r._shake.lastY = 0;
            }
        }
        if (saved && canvas?.stage && !is3DCanvasActive()) {
            this._writeStage(saved.x, saved.y, saved.s, saved.rotation);
        }
        this.saved = null;
        this._detachTicker();
    }
    resetOnTeardown() {
        this.depth = 0;
        if (this._panTween) {
            const tw = this._panTween;
            this._panTween = null;
            tw.resolve();
        }
        this._impulses.length = 0;
        this._runnerShakes.clear();
        this._liveTracker = null;
        for (const r of _liveRunners) {
            if (r?._shake) {
                r._shake.lastX = 0;
                r._shake.lastY = 0;
            }
        }
        this.saved = null;
        this._detachTicker();
    }
    _onTicker(ticker) {
        const rawVal = typeof ticker === "object" && ticker !== null && Number.isFinite(ticker.deltaMS)
            ? ticker.deltaMS
            : canvas?.app?.ticker?.deltaMS;
        const rawDms = Math.min(100, Number.isFinite(rawVal) ? rawVal : 16);
        this.step(rawDms);
    }
    /** Advance base pan/zoom and layered impulses by `rawDms` real milliseconds. */
    step(rawDms) {
        if (!this.saved || !canvas?.stage) {
            this._detachTicker();
            return;
        }
        const dms = Math.max(0, Math.min(100, Number(rawDms) || 0));
        let finishedReturn = false;
        const tracker = this._liveTracker;
        const liveFrame = (tracker
            && !is3DCanvasActive()
            && tracker.runner
            && !tracker.runner._stopped
            && !tracker.runner._disposed
            && typeof tracker.runner.computePairFrame === 'function')
            ? tracker.runner.computePairFrame(tracker.desiredScale)
            : null;
        if (tracker && !liveFrame && (!tracker.runner || tracker.runner._stopped || tracker.runner._disposed)) {
            this._liveTracker = null;
        }
        if (this._panTween) {
            const tw = this._panTween;
            if (liveFrame && !tw.isReturn) {
                const maxZ = Number(globalThis.CONFIG?.Canvas?.maxZoom) || 3;
                const minZ = Math.max(0.05, Math.min(0.25, this.saved?.s || 0.25, Number(canvas?.dimensions?.minScale) || 0.25));
                tw.toX = liveFrame.x;
                tw.toY = liveFrame.y;
                tw.toS = Math.max(minZ, Math.min(maxZ, liveFrame.scale));
            }
            tw.elapsed += dms;
            const k = tw.duration <= 0 ? 1 : Math.min(1, tw.elapsed / tw.duration);
            const e = tw.ease(k);
            this.baseX = tw.fromX + (tw.toX - tw.fromX) * e;
            this.baseY = tw.fromY + (tw.toY - tw.fromY) * e;
            if (tw.fromS > 0 && tw.toS > 0) {
                this.baseScale = tw.fromS * Math.pow(tw.toS / tw.fromS, e);
            }
            else {
                this.baseScale = tw.fromS + (tw.toS - tw.fromS) * e;
            }
            if (k >= 1) {
                this._panTween = null;
                if (tw.isReturn && this.depth === 0)
                    finishedReturn = true;
                tw.resolve();
            }
        }
        else if (liveFrame && dms > 0) {
            const dtSec = dms / 1000;
            const posAlpha = 1 - Math.exp(-8.5 * dtSec);
            this.baseX += (liveFrame.x - this.baseX) * posAlpha;
            this.baseY += (liveFrame.y - this.baseY) * posAlpha;
            const zoomRate = liveFrame.scale < this.baseScale ? 11.5 : 3.8;
            const zoomAlpha = 1 - Math.exp(-zoomRate * dtSec);
            if (this.baseScale > 0 && liveFrame.scale > 0) {
                this.baseScale = this.baseScale * Math.pow(liveFrame.scale / this.baseScale, zoomAlpha);
            }
            else {
                this.baseScale = liveFrame.scale;
            }
        }
        for (let i = this._impulses.length - 1; i >= 0; i--) {
            const imp = this._impulses[i];
            const hs = imp.runner && !imp.runner._stopped ? imp.runner._hitstop : null;
            // Let attack reach full punch/tilt immediately on impact, then hold peak across hitstop
            const stepMs = (hs && imp.elapsed >= imp.attackMs) ? dms * hs.timeScale : dms;
            imp.elapsed += stepMs;
            if (imp.elapsed >= imp.attackMs + imp.holdMs + imp.releaseMs) {
                this._impulses.splice(i, 1);
            }
        }
        if (finishedReturn) {
            this._finishReturn();
            return;
        }
        this._applyFrame();
    }
    _impulseWeight(imp) {
        const t = imp.elapsed;
        if (t <= 0)
            return 0;
        if (t < imp.attackMs)
            return Ease.outCubic(t / imp.attackMs);
        const afterAttack = t - imp.attackMs;
        if (afterAttack <= imp.holdMs)
            return 1;
        const u = Math.min(1, (afterAttack - imp.holdMs) / imp.releaseMs);
        if (u >= 1)
            return 0;
        if (imp.elastic > 0) {
            const decay = Math.pow(1 - u, 2.15);
            const wave = Math.cos(u * Math.PI * (1 + imp.elastic * 1.4));
            return decay * wave;
        }
        return 1 - Ease.inOutCubic(u);
    }
    _applyFrame() {
        if (!this.saved || !canvas?.stage || is3DCanvasActive())
            return;
        let zoomSum = 0;
        let tiltSum = 0;
        let kickX = 0;
        let kickY = 0;
        if (!isPhotosensitiveMode()) {
            for (const imp of this._impulses) {
                const w = this._impulseWeight(imp);
                zoomSum += imp.zoomMul * w;
                tiltSum += imp.tiltRad * w;
                kickX += imp.kickX * w;
                kickY += imp.kickY * w;
            }
        }
        let shakeX = 0;
        let shakeY = 0;
        const shakeCount = this._runnerShakes.size;
        for (const s of this._runnerShakes.values()) {
            shakeX += s.x;
            shakeY += s.y;
        }
        if (shakeCount > 1) {
            const norm = 1 / Math.sqrt(shakeCount);
            shakeX *= norm;
            shakeY *= norm;
        }
        const clampedZoom = Math.max(-0.24, Math.min(0.24, zoomSum));
        const clampedTilt = Math.max(-0.07, Math.min(0.07, tiltSum));
        const maxZ = Number(globalThis.CONFIG?.Canvas?.maxZoom) || 3;
        const minZ = Math.max(0.05, Math.min(0.25, this.saved.s || 0.25, Number(canvas?.dimensions?.minScale) || 0.25));
        const finalScale = Math.max(minZ, Math.min(maxZ, this.baseScale * (1 + clampedZoom)));
        const finalX = this.baseX + kickX + shakeX;
        const finalY = this.baseY + kickY + shakeY;
        const finalRot = (this.saved.rotation || 0) + clampedTilt;
        this._writeStage(finalX, finalY, finalScale, finalRot);
    }
    _writeStage(x, y, scale, rotation) {
        const stage = canvas?.stage;
        if (!stage)
            return;
        // Prevent SmoothCamera drag/wheel ticker from fighting the cinema camera if triggered mid-finisher
        try {
            const sc = globalThis.showstopper?.smoothCamera;
            sc?.cancelPan?.();
            sc?.cancelZoom?.();
        }
        catch { /* noop */ }
        if (typeof canvas?.pan === 'function') {
            try {
                canvas.pan({ x, y, scale, __sstInternal: true });
            }
            catch {
                stage.pivot?.set?.(x, y);
                stage.scale?.set?.(scale, scale);
            }
        }
        else {
            stage.pivot?.set?.(x, y);
            stage.scale?.set?.(scale, scale);
        }
        try {
            stage.rotation = rotation;
        }
        catch { /* readonly stub */ }
    }
}
/**
 * Shared cinema atmosphere controller: manages the soft dynamic edge vignette
 * (20..30% edge darkening peaking on impact) and slim letterbox bars (7..8% via
 * `showstopper.cinematicBars`) with independent refcount safety across concurrent finishers.
 */
class FinisherAtmosphereController {
    constructor() {
        this.vignetteDepth = 0;
        this.barsDepth = 0;
        this.uiDepth = 0;
        this._activeBarHeight = 0;
        this.vignetteEl = null;
        this.baseOpacity = 0.22;
        this._pulseTimer = null;
        this._removeTimer = null;
        this._uiRevealTimer = null;
    }
    get depth() {
        return Math.max(this.vignetteDepth, this.barsDepth, this.uiDepth);
    }
    _createVignetteEl() {
        if (typeof document === 'undefined' || !document?.body)
            return null;
        const el = document.createElement('div');
        el.className = 'ss-finisher-vignette';
        el.style.position = 'fixed';
        el.style.inset = '0';
        el.style.pointerEvents = 'none';
        el.style.zIndex = '9993';
        el.style.background = 'radial-gradient(ellipse at center, rgba(0, 0, 0, 0) 46%, rgba(0, 0, 0, 0.38) 78%, rgba(0, 0, 0, 0.88) 100%)';
        el.style.opacity = '0';
        el.style.visibility = 'hidden';
        el.style.transition = 'opacity 420ms cubic-bezier(0.22, 1, 0.36, 1)';
        document.body.appendChild(el);
        this.vignetteEl = el;
        return el;
    }
    warmup() {
        if (!this.vignetteEl)
            this._createVignetteEl();
        try {
            globalThis.showstopper?.cinematicBars?.warmup?.();
        }
        catch { /* noop */ }
    }
    acquire({ duration = 3000, barHeight = 12.81, bars = true, vignette = true, hideUi = false, elevated = true, aspect = null } = {}) {
        if (vignette) {
            if (this._removeTimer) {
                clearTimeout(this._removeTimer);
                this._removeTimer = null;
            }
            this.vignetteDepth++;
            if (typeof document !== 'undefined' && document?.body) {
                let el = this.vignetteEl;
                let created = false;
                if (!el) {
                    el = this._createVignetteEl();
                    created = true;
                }
                if (el) {
                    el.style.visibility = 'visible';
                    if (created) {
                        if (typeof requestAnimationFrame === 'function') {
                            requestAnimationFrame(() => {
                                if (this.vignetteDepth > 0 && this.vignetteEl === el && !this._pulseTimer) {
                                    el.style.opacity = String(this.baseOpacity);
                                }
                            });
                        }
                        else if (!this._pulseTimer) {
                            el.style.opacity = String(this.baseOpacity);
                        }
                    }
                    else if (!this._pulseTimer) {
                        el.style.transition = 'opacity 220ms ease-out';
                        el.style.opacity = String(this.baseOpacity);
                    }
                }
            }
        }
        if (bars) {
            this.barsDepth++;
            try {
                const cb = globalThis.showstopper?.cinematicBars;
                if (cb) {
                    const parsedH = Number(barHeight);
                    const reqH = Number.isFinite(parsedH) ? Math.max(0, parsedH) : 12.81;
                    const effHeight = Math.max(this._activeBarHeight, reqH);
                    this._activeBarHeight = effHeight;
                    // Generous safety timeout so bars never auto-hide mid-finisher (cold/force/soul/fall + hitstop + particle tail);
                    // normal teardown always hides promptly via `release() -> hideLocal()`.
                    const dur = Math.max(4000, (Number(duration) || 3000) + 3500);
                    const barOpts = { elevated: Boolean(elevated), aspect: aspect ?? null };
                    if (typeof cb.showLocal === 'function')
                        cb.showLocal(dur, effHeight, barOpts);
                    else
                        cb.show?.(dur, effHeight, barOpts);
                }
            }
            catch { /* cinematicBars optional */ }
        }
        if (hideUi) {
            if (this._uiRevealTimer) {
                clearTimeout(this._uiRevealTimer);
                this._uiRevealTimer = null;
            }
            this.uiDepth++;
            try {
                const cl = typeof document !== 'undefined' ? document?.body?.classList : null;
                if (cl) {
                    cl.remove('ss-finisher-reveal-ui');
                    cl.add('ss-finisher-hide-ui');
                }
            }
            catch { /* noop */ }
        }
    }
    pulseVignette(peak = 0.34, holdMs = 150, releaseMs = 420) {
        const el = this.vignetteEl;
        if (!el || this.vignetteDepth <= 0)
            return;
        if (this._pulseTimer) {
            clearTimeout(this._pulseTimer);
            this._pulseTimer = null;
        }
        const clampedPeak = Math.max(this.baseOpacity, Math.min(0.4, Number(peak) || 0.34));
        el.style.transition = 'opacity 90ms ease-out';
        el.style.opacity = String(clampedPeak);
        const delay = Math.max(60, Number(holdMs) || 150);
        const rel = Math.max(160, Number(releaseMs) || 420);
        this._pulseTimer = setTimeout(() => {
            this._pulseTimer = null;
            if (this.vignetteDepth > 0 && this.vignetteEl === el) {
                el.style.transition = `opacity ${rel}ms ease-out`;
                el.style.opacity = String(this.baseOpacity);
            }
        }, delay);
        this._pulseTimer?.unref?.();
    }
    release({ bars = true, vignette = true, hideUi = false } = {}) {
        if (bars && this.barsDepth > 0) {
            this.barsDepth--;
            if (this.barsDepth === 0) {
                this._activeBarHeight = 0;
                try {
                    globalThis.showstopper?.cinematicBars?.hideLocal?.();
                }
                catch { /* noop */ }
            }
        }
        if (hideUi && this.uiDepth > 0) {
            this.uiDepth--;
            if (this.uiDepth === 0) {
                try {
                    const cl = typeof document !== 'undefined' ? document?.body?.classList : null;
                    if (cl) {
                        cl.add('ss-finisher-reveal-ui');
                        cl.remove('ss-finisher-hide-ui');
                        if (this._uiRevealTimer)
                            clearTimeout(this._uiRevealTimer);
                        this._uiRevealTimer = setTimeout(() => {
                            this._uiRevealTimer = null;
                            if (this.uiDepth === 0) {
                                try {
                                    document?.body?.classList?.remove('ss-finisher-reveal-ui');
                                }
                                catch { /* noop */ }
                            }
                        }, 460);
                        this._uiRevealTimer?.unref?.();
                    }
                }
                catch { /* noop */ }
            }
        }
        if (vignette && this.vignetteDepth > 0) {
            this.vignetteDepth--;
            if (this.vignetteDepth === 0) {
                if (this._pulseTimer) {
                    clearTimeout(this._pulseTimer);
                    this._pulseTimer = null;
                }
                const el = this.vignetteEl;
                if (el) {
                    el.style.transition = 'opacity 420ms cubic-bezier(0.22, 1, 0.36, 1)';
                    el.style.opacity = '0';
                    if (this._removeTimer)
                        clearTimeout(this._removeTimer);
                    this._removeTimer = setTimeout(() => {
                        this._removeTimer = null;
                        if (this.vignetteDepth === 0 && this.vignetteEl === el) {
                            el.style.visibility = 'hidden';
                        }
                    }, 460);
                    this._removeTimer?.unref?.();
                }
            }
        }
    }
    resetOnTeardown() {
        const hadBars = this.barsDepth > 0;
        this.vignetteDepth = 0;
        this.barsDepth = 0;
        this.uiDepth = 0;
        this._activeBarHeight = 0;
        if (this._pulseTimer) {
            clearTimeout(this._pulseTimer);
            this._pulseTimer = null;
        }
        if (this._removeTimer) {
            clearTimeout(this._removeTimer);
            this._removeTimer = null;
        }
        if (this._uiRevealTimer) {
            clearTimeout(this._uiRevealTimer);
            this._uiRevealTimer = null;
        }
        try {
            const cl = typeof document !== 'undefined' ? document?.body?.classList : null;
            cl?.remove('ss-finisher-hide-ui', 'ss-finisher-reveal-ui');
        }
        catch { /* noop */ }
        if (hadBars) {
            try {
                globalThis.showstopper?.cinematicBars?.hideLocal?.();
            }
            catch { /* noop */ }
        }
        if (this.vignetteEl) {
            try {
                this.vignetteEl.remove();
            }
            catch { /* noop */ }
            this.vignetteEl = null;
        }
    }
}
const _cinemaCam = new FinisherCameraController();
const _cinemaAtmo = new FinisherAtmosphereController();
/** Pre-warms procedural finisher textures, cinema vignette DOM, and letterbox bars. */
export function warmupFinisherEnginePrimitives() {
    const textures = warmupFinisherTextures();
    try {
        _cinemaAtmo.warmup();
    }
    catch { /* noop */ }
    return textures;
}
try {
    Hooks?.on?.('canvasTearDown', () => {
        _cinemaCam.resetOnTeardown();
        _cinemaAtmo.resetOnTeardown();
    });
}
catch { /* Hooks unavailable during module import */ }
// One-time warnings for non-numeric `from` values in tweens (key: Class.prop).
const _tweenWarned = new Set();
// Reusable scratch array for _enforceHidden (runs every frame — zero allocations).
const _enforceScratch = [];
export class FinisherRunner {
    /** @param {{ effectId: string, token: object, options: object, seed?: number }} init */
    constructor({ effectId, token, options = {}, seed = null }) {
        this.id = `finisher-${effectId}-${++_runnerSeq}`;
        this.effectId = effectId;
        this.token = token;
        this.options = options;
        const isSandbox = options.offscreenPreview === true;
        this._isSandbox = isSandbox;
        this._ownsComposite = true;
        this._sandboxAttackerMounted = false;
        // CHOREOGRAPHY SEED: execute() mints it once and broadcasts it in the socket
        // payload so every client plays identical particle scatter/jitter/lifetimes
        // (ctx.rand/pick/chance and internal engine randomness all run through _rng).
        // Without an explicit seed (preview / direct API call), generate a local random seed.
        this.seed = Number.isFinite(seed) ? (seed >>> 0) : ((Math.random() * 0x100000000) >>> 0);
        this._rng = new Rng(this.seed);
        // Separate stream for GM-gated decal minting (ctx.gmRand):
        // the GM consumes EXTRA rolls from it (players skip those blocks), keeping
        // the shared _rng stream aligned across all clients.
        this._gmRng = new Rng((this.seed ^ 0x9e3779b9) >>> 0);
        const baseGrid = Number.isFinite(options.baseGrid) ? Number(options.baseGrid) : (canvas.grid?.size ?? 100);
        this.baseGrid = baseGrid;
        this.visualRect = options.sandboxRect ?? _computeVisualBounds(token, baseGrid);
        // ART bounds (subject without ring-band expansion) — capture tiles are sliced
        // from this rectangle: in core, correction < 1 inflates only the ring BAND while
        // the subject does not grow, so its mosaic must not stretch to the ring boundary
        this.subjectRect = options.sandboxRect ?? _computeSubjectRect(token, baseGrid);
        const vmax = Math.max(this.visualRect.width, this.visualRect.height);
        this.radius = vmax / 2;
        // GARNISH scale (grid-based primitive and choreography dimensions — flashes,
        // shockwaves, slash lines, decals) derives from the GRID footprint: art zoom
        // (texture.scale) is DIVIDED OUT. In v14 art zoom is already baked into
        // visualRect: mesh.width includes textureScale (core PrimarySpriteMesh.resize
        // folds scale * scaleX into _width), and ring subjects multiply explicitly.
        // Without dividing it out, a token with scale 2 gets peripheral effects twice
        // as large as its grid space. BODY metrics (radius, capture, ghost) remain art-sized.
        const _ts = Math.max(0.01, tokenTextureScale(token.document) || 1);
        const fmax = vmax / _ts;
        // scale factor: all grid-based choreography dimensions (primitive defaults
        // and library geometry) scale proportionally with token size
        this.scaleK = isSandbox ? 1 : Math.min(2.5, Math.max(0.8, fmax / baseGrid));
        this.grid = baseGrid * this.scaleK;
        // PURE footprint (grid cells) — dimensional base for GARNISH sizes in
        // choreographies (cut line, blood/frost decals): excludes art zoom and
        // ring band. cap.rect/subjectRect (art bounds) cannot be used here because
        // at texture.scale 2 they are twice the footprint size.
        this.fpSize = Math.max(Math.abs(Number(token.document?.width) || 1), Math.abs(Number(token.document?.height) || 1)) * baseGrid;
        this.bounds = token.bounds ?? { x: 0, y: 0, width: this.grid, height: this.grid };
        this.center = token.center ?? {
            x: this.bounds.x + this.bounds.width / 2,
            y: this.bounds.y + this.bounds.height / 2
        };
        // attacker context for directional effects (resolved during execute() so it
        // matches across all clients; falls back to a seeded random direction)
        this.attacker = options.attackerToken ?? (options.attackerId ? canvas.tokens?.get?.(options.attackerId) : null) ?? null;
        if (this.attacker === token)
            this.attacker = null;
        this.attackerCenter = this.attacker?.center ?? null;
        this._liveAttackerPos = null;
        this._liveVictimPos = null;
        if (this.attackerCenter) {
            const adx = this.center.x - this.attackerCenter.x;
            const ady = this.center.y - this.attackerCenter.y;
            const alen = Math.hypot(adx, ady) || 1;
            this.dirFromAttacker = { x: adx / alen, y: ady / alen };
        }
        else {
            const aa = this._rng.angle();
            this.dirFromAttacker = { x: Math.cos(aa), y: Math.sin(aa) };
        }
        this.clock = 0;
        this._stopped = false;
        this._halted = false;
        this._disposed = false;
        this._disposing = false;
        this._resolveStop = null;
        this._stopPromise = new Promise(resolve => { this._resolveStop = resolve; });
        this._tweens = new Set();
        this._timers = new Set();
        this._systems = new Set();
        this._transients = new Set();
        this._tickerFns = new Set();
        this._rawTickerFns = new Set();
        this._cleanups = [];
        this._domNodes = [];
        this._domTimers = new Map();
        this._shake = null;
        this._hitstop = null;
        this._timeRamp = null;
        this._impactFrame = null;
        this._cameraSaved = null;
        this._cameraClaims = 0;
        this._cameraPunchClaim = false;
        this._cameraSeq = 0;
        this._cameraReturnMs = 550;
        this._cinemaAtmoClaimed = false;
        this._cinemaAtmoFlags = null;
        this._keepHidden = !isSandbox && options.keepHidden === true;
        if (!isSandbox)
            _liveRunners.add(this);
        // tokens hidden by THIS runner (victim + attacker if lunging):
        // _hiddenTokens is the shared registry, while this per-runner map drives
        // per-frame enforcement and restoration in _dispose
        this._hiddenTokensById = new Map();
        // Bake live ringed token mesh (ring + pop-out subject + blood overlay) BEFORE hiding visuals
        // or running any choreography that calls applyRingOnly, so the ring stays bound to the token.
        if (options.sandboxComposite) {
            this._composite = options.sandboxComposite;
            this._ownsComposite = false;
        }
        else {
            this._composite = isSandbox ? null : _bakeLiveMeshComposite(token);
            this._ownsComposite = true;
        }
        if (!isSandbox && !options.deferHide) {
            this._hideTokenVisuals(token);
        }
        this.layer = new PIXI.Container();
        this.layer.sortableChildren = true;
        this.layer.zIndex = isSandbox ? 10 : 100000;
        this.uiLayer = new PIXI.Container();
        this.uiLayer.sortableChildren = true;
        this.uiLayer.zIndex = isSandbox ? 20 : 100001;
        if (isSandbox) {
            const stageParent = options.stageContainer;
            if (stageParent?.addChild) {
                stageParent.addChild(this.layer);
                stageParent.addChild(this.uiLayer);
                stageParent.sortChildren?.();
            }
            this.fx = {
                complete: () => this._dispose(),
                stop: () => this._halt(),
                done: () => this._stopPromise,
                addDisposer: () => { }
            };
            this._tickFn = null;
        }
        else {
            // Render into canvas.primary — the group subject to the scene's LIGHTING
            // PIPELINE (just like real tokens). Putting the layer in canvas.stage sat
            // ABOVE lighting: explosions glowed in darkness and ignored scene lighting.
            // Intra-group sorting matches the drag preview (panel.mjs):
            // elevation -> sortLayer -> sort -> zIndex, so the layer never sinks under tokens.
            // Respect live effective render elevation (e.g. Empyrea Maps eye-level sorting
            // where standing tokens at 0 ft render at ~3.95 ft above 1–3 ft furniture tiles)
            // and take the max of victim & attacker so neither sinks beneath props mid-finisher.
            const litGroup = canvas.primary ?? canvas.stage;
            if (litGroup?.sortDirty) {
                try {
                    litGroup.sortChildren?.();
                }
                catch { /* noop */ }
            }
            const resolveTokenRenderElev = (t) => {
                const empElev = Number(t?.mesh?._empRenderElev);
                if (Number.isFinite(empElev))
                    return empElev;
                const meshElev = Number(t?.mesh?.elevation);
                if (Number.isFinite(meshElev))
                    return meshElev;
                const docElev = Number(t?.document?.elevation);
                return Number.isFinite(docElev) ? docElev : 0;
            };
            const victimElev = resolveTokenRenderElev(token);
            const attackerElev = this.attacker ? resolveTokenRenderElev(this.attacker) : -Infinity;
            this.layer.elevation = Math.max(victimElev, attackerElev);
            this.layer.sortLayer = foundry?.canvas?.groups?.PrimaryCanvasGroup?.SORT_LAYERS?.TOKENS ?? 700;
            this.layer.sort = Number.MAX_SAFE_INTEGER;
            try {
                litGroup.addChild(this.layer);
                if ('sortDirty' in litGroup)
                    litGroup.sortDirty = true;
                litGroup.sortChildren?.();
            }
            catch {
                canvas.stage.addChild(this.layer);
            }
            // Unlit UI layer in scene coordinates (canvas.interface): fatality captions
            // neither dim to gray in dark scenes nor get occluded by aboveLighting
            // Sequencer videos, while still zooming and panning with the camera.
            const uiGroup = canvas?.interface ?? canvas.stage ?? this.layer;
            try {
                uiGroup.addChild(this.uiLayer);
                uiGroup.sortChildren?.();
            }
            catch {
                this.layer.addChild(this.uiLayer);
            }
            this.fx = new CanvasEffect(this.id, {
                tokenId: token.id,
                onStop: () => this._halt()
            });
            this.fx.addDisposer(() => this._dispose());
            this._tickFn = (ticker) => this._tick(ticker);
            canvas.app.ticker.add(this._tickFn);
        }
    }
    get stopped() { return this._stopped; }
    /** Advances an offscreen preview sandbox runner deterministically by `rawDms` ms. */
    stepSandbox(rawDms) {
        if (!this._isSandbox || this._stopped)
            return;
        this._tick({ deltaMS: rawDms });
    }
    /* ------------------------------- utilities ------------------------------- */
    rand(a, b) { return this._rng.range(a, b); }
    pick(arr) { return this._rng.pick(arr); }
    chance(p) { return this._rng.chance(p); }
    /** RNG FOR GM-GATED BLOCKS (minting blood/frost decals): players skip those
     *  blocks, so using _rng on the GM would desynchronize the shared stream across
     *  clients. Uses an independent seeded stream — see constructor. */
    gmRand(a, b) { return this._gmRng.range(a, b); }
    /* ------------------------------- timings ------------------------------- */
    /** Delay bound to the runner's clock; resolves immediately when stopped. */
    wait(ms) {
        return new Promise(resolve => {
            if (this._stopped) {
                resolve();
                return;
            }
            this._timers.add({ due: this.clock + ms, resolve, done: false });
        });
    }
    after(ms, fn) { this.wait(ms).then(() => { if (!this._stopped)
        fn(); }); }
    /**
     * Tween numeric properties of an object (x/y/alpha/rotation/width...).
     * `tint` is interpolated as an RGB color. Returns a Promise that resolves on stop.
     */
    tween(target, props, { duration = 600, delay = 0, ease = Ease.outCubic, onUpdate = null, from = null } = {}) {
        return new Promise(resolve => {
            if (this._stopped || !target) {
                resolve();
                return;
            }
            // Build property tuples ONCE: calling Object.entries per frame allocated an
            // array + tuples every tick per tween — the main source of GC jitter during
            // peak tween counts (~265 active tweens between smite acts).
            const entries = Object.entries(props).map(([k, to]) => {
                const start = from?.[k] ?? (k === 'tint' ? target.tint : target[k]);
                if (!Number.isFinite(start)) {
                    // A silent non-numeric `from` (missing property on target) would skip
                    // writing the property for the entire tween; for `tint`, lerpColor(undefined)
                    // also collapses color to black. Warn once per Class.prop.
                    const wk = `${target?.constructor?.name ?? 'obj'}.${k}`;
                    if (!_tweenWarned.has(wk)) {
                        _tweenWarned.add(wk);
                        console.warn(`showstopper | finisher tween: non-finite from for '${k}' — prop skipped`, target);
                    }
                }
                return [k, { from: start, to }];
            });
            this._tweens.add({
                target, entries, duration, ease, onUpdate,
                start: this.clock + delay,
                resolve, fired: false
            });
        });
    }
    /**
     * Ring-safe tile tint tween. Targets the LIVE t.sprite re-read every frame:
     * asynchronous ring upgrade swaps the placeholder body (t.sprite is reassigned),
     * so a direct `ctx.tween(t.sprite, { tint })` would keep writing to the dead
     * object and leave the ring out of body color phases. `from` is refreshed if
     * the sprite changes, preserving the tile's initial tint semantics.
     */
    tweenTileTint(t, toColor, { duration = 400, delay = 0, ease = Ease.inQuad, from = null } = {}) {
        const st = { spr: t.sprite, from: from ?? t.sprite?.tint };
        return this.tween(st, {}, {
            duration, delay, ease,
            onUpdate: (_k, e) => {
                if (t.sprite !== st.spr) {
                    st.spr = t.sprite;
                    st.from = from ?? t.sprite?.tint;
                }
                if (!Number.isFinite(st.from))
                    st.from = 0xFFFFFF;
                const clamped = Math.max(0, Math.min(1, e));
                if (st.spr && !st.spr.destroyed)
                    st.spr.tint = lerpColor(st.from, toColor, clamped);
            }
        });
    }
    /* ------------------------------ primitives ------------------------------ */
    /** Capture the token into a tile grid (the token stays hidden until the finisher ends). */
    capture(opts = {}) {
        if (this._stopped)
            return null;
        const cap = new TokenCapture(this, opts);
        if (cap.valid)
            (this._captures ??= []).push(cap);
        return cap.valid ? cap : null;
    }
    /** Recipe-driven particle system (see ParticleSystem). */
    particles(recipe) {
        if (this._stopped)
            return null;
        return new ParticleSystem(this, recipe);
    }
    /** Expanding shockwave ring. */
    shockwave({ x = this.center.x, y = this.center.y, r0 = this.grid * 0.2, r1 = this.grid * 3, duration = 700, color = 0xffffff, width = 4, alpha = 0.9, ease = Ease.outCubic, blend = 'add' } = {}) {
        if (this._stopped)
            return null;
        const g = new PIXI.Graphics();
        g.blendMode = blend === 'normal' ? NORMAL_BLEND : ADD_BLEND;
        this.layer.addChild(g);
        this._addTransient(g);
        const state = { r: r0, a: alpha, w: width };
        this.tween(state, { r: r1, a: 0 }, {
            duration, ease,
            onUpdate: () => {
                g.clear();
                // multi-pass stroke: soft halo beneath the main ring — a single stroke
                // read as a hairline vector circle (slash/bolts draw triple passes while
                // shockwave previously drew only one)
                g.lineStyle(state.w * 2.8, color, state.a * 0.28);
                g.drawCircle(x, y, state.r);
                g.lineStyle(state.w, color, state.a);
                g.drawCircle(x, y, state.r);
                if (blend !== 'normal') {
                    g.lineStyle(Math.max(1, state.w * 0.36), 0xffffff, state.a * 0.72);
                    g.drawCircle(x, y, state.r);
                }
            }
        }).then(() => this._removeTransient(g));
        return g;
    }
    /** Radial flash (additive). */
    flash({ x = this.center.x, y = this.center.y, radius = this.grid * 2.5, duration = 450, color = 0xffffff, peak = 0.95 } = {}) {
        if (this._stopped)
            return null;
        const effPeak = isPhotosensitiveMode() ? Math.min(0.28, peak * 0.35) : peak;
        const s = new PIXI.Sprite(ParticleTextures.soft());
        s.anchor.set(0.5);
        s.blendMode = ADD_BLEND;
        s.tint = color;
        s.position.set(x, y);
        s.alpha = 0;
        this.layer.addChild(s);
        this._addTransient(s);
        const st = { r: radius * 0.4, a: 0 };
        this.tween(st, { r: radius, a: effPeak }, {
            duration: Math.max(40, duration * 0.25), ease: Ease.outQuad,
            onUpdate: () => { s.width = s.height = st.r * 2; s.alpha = st.a; }
        }).then(() => this.tween(st, { a: 0, r: radius * 1.25 }, {
            duration: Math.max(60, duration * 0.75), ease: Ease.outCubic,
            onUpdate: () => { s.width = s.height = st.r * 2; s.alpha = st.a; }
        })).then(() => this._removeTransient(s));
        return s;
    }
    /** Sustained soft glow (aura, fire). Fades out automatically, or smoothly via .stop(). */
    glow({ x = this.center.x, y = this.center.y, radius = this.grid * 2, duration = 1500, color = 0xffffff, alpha = 0.5, fadeIn = 250, fadeOut = 600, pulse = 0 } = {}) {
        if (this._stopped)
            return null;
        const s = new PIXI.Sprite(ParticleTextures.soft());
        s.anchor.set(0.5);
        s.blendMode = ADD_BLEND;
        s.tint = color;
        s.position.set(x, y);
        s.width = s.height = radius * 2;
        s.alpha = 0;
        this.layer.addChild(s);
        this._addTransient(s);
        const st = { a: 0 };
        let alive = true;
        const stop = () => {
            if (!alive)
                return;
            alive = false;
            // smooth fade-out rather than abruptly freezing at current alpha
            this.tween(st, { a: 0 }, {
                duration: fadeOut, ease: Ease.outCubic,
                onUpdate: () => { s.alpha = st.a; }
            }).then(() => this._removeTransient(s));
        };
        (async () => {
            await this.tween(st, { a: alpha }, { duration: fadeIn, ease: Ease.outQuad,
                onUpdate: () => { s.alpha = st.a; } });
            if (!alive || this._stopped)
                return;
            s.alpha = st.a;
            if (pulse > 0) {
                const t0 = this.clock;
                while (alive && !this._stopped && this.clock - t0 < duration) {
                    s.alpha = st.a * (1 + Math.sin(this.clock / 90) * pulse);
                    await this.wait(50);
                }
            }
            else {
                await this.wait(Math.max(0, duration - fadeIn - fadeOut));
            }
            if (!alive || this._stopped)
                return;
            await this.tween(st, { a: 0 }, { duration: fadeOut, ease: Ease.outCubic,
                onUpdate: () => { s.alpha = st.a; } });
            this._removeTransient(s);
        })();
        return { sprite: s, stop };
    }
    /** Vertical pillar of light descending onto a point. */
    beam({ x = this.center.x, y = this.center.y, width = null, height = null, duration = 1400, color = 0xffffff, alpha = 0.85, fadeIn = 200, fadeOut = 500 } = {}) {
        if (this._stopped)
            return null;
        const w = width ?? this.grid * 1.6;
        const h = height ?? this.grid * 10;
        const s = new PIXI.Sprite(_beamTexture());
        s.anchor.set(0.5, 1);
        s.blendMode = ADD_BLEND;
        s.tint = color;
        s.position.set(x, y);
        s.width = w;
        s.height = h;
        s.alpha = 0;
        this.layer.addChild(s);
        this._addTransient(s);
        const st = { a: 0, w };
        (async () => {
            await this.tween(st, { a: alpha, w: w * 1.15 }, { duration: fadeIn, ease: Ease.outQuad,
                onUpdate: () => { s.alpha = st.a; s.width = st.w; } });
            await this.wait(Math.max(0, duration - fadeIn - fadeOut));
            await this.tween(st, { a: 0, w: w * 0.6 }, { duration: fadeOut, ease: Ease.inOutQuad,
                onUpdate: () => { s.alpha = st.a; s.width = st.w; } });
            this._removeTransient(s);
        })();
        return s;
    }
    /** Swept strike trail (crescent blade with tapered tips and a fading tail). */
    slash({ from, to, duration = 260, color = 0xffffff, width = 8, curvature = 0.25, blend = 'add' } = {}) {
        if (this._stopped)
            return null;
        const g = new PIXI.Graphics();
        g.blendMode = blend === 'normal' ? NORMAL_BLEND : ADD_BLEND;
        g.zIndex = 20;
        this.layer.addChild(g);
        this._addTransient(g);
        // quadratic Bezier sample points + normals for the crescent contour
        const dx = to.x - from.x, dy = to.y - from.y;
        const len = Math.hypot(dx, dy) || 1;
        const cx = (from.x + to.x) / 2 - dy / len * curvature * len;
        const cy = (from.y + to.y) / 2 + dx / len * curvature * len;
        const pts = [];
        const N = 28;
        for (let i = 0; i <= N; i++) {
            const t = i / N;
            const it = 1 - t;
            const x = it * it * from.x + 2 * it * t * cx + t * t * to.x;
            const y = it * it * from.y + 2 * it * t * cy + t * t * to.y;
            const tx = 2 * it * (cx - from.x) + 2 * t * (to.x - cx);
            const ty = 2 * it * (cy - from.y) + 2 * t * (to.y - cy);
            const tl = Math.hypot(tx, ty) || 1;
            pts.push({ x, y, nx: -ty / tl, ny: tx / tl });
        }
        const totalMs = Math.max(120, duration + 180);
        const state = { p: 0 };
        this.tween(state, { p: 1 }, {
            duration: totalMs, ease: Ease.linear,
            onUpdate: () => {
                if (g.destroyed)
                    return;
                g.clear();
                const head = Ease.outCubic(Math.min(1, state.p / 0.56));
                const tail = state.p < 0.26 ? 0 : Ease.inQuad((state.p - 0.26) / 0.74);
                const i0 = Math.max(0, Math.min(N - 1, Math.floor(tail * N)));
                const i1 = Math.max(i0 + 1, Math.min(N, Math.ceil(head * N)));
                const span = Math.max(1, i1 - i0);
                let fade = 1;
                if (state.p > 0.68) {
                    const f = Math.min(1, (state.p - 0.68) / 0.32);
                    fade = 1 - f * f * (3 - 2 * f);
                }
                if (fade <= 0.01)
                    return;
                const drawBlade = (halfW, col, alpha) => {
                    const poly = [];
                    for (let i = i0; i <= i1; i++) {
                        const u = (i - i0) / span;
                        // Taper to 0 at tip and tail + bell-shaped width profile along the arc
                        const profile = Math.pow(Math.sin(u * Math.PI), 0.75) * halfW;
                        poly.push(pts[i].x + pts[i].nx * profile, pts[i].y + pts[i].ny * profile);
                    }
                    for (let i = i1 - 1; i > i0; i--) {
                        const u = (i - i0) / span;
                        const profile = Math.pow(Math.sin(u * Math.PI), 0.75) * halfW;
                        poly.push(pts[i].x - pts[i].nx * profile, pts[i].y - pts[i].ny * profile);
                    }
                    g.lineStyle(0);
                    g.beginFill(col, alpha * fade);
                    g.drawPolygon(poly);
                    g.endFill();
                };
                drawBlade(width * 1.45, color, 0.34);
                drawBlade(width * 0.72, color, 0.82);
                drawBlade(Math.max(1.2, width * 0.28), 0xffffff, 0.96);
            }
        }).then(() => this._removeTransient(g));
        return g;
    }
    /**
     * Lightning chain: `count` strikes spaced by `interval` between `from` and `to`.
     * Redrawn every tick for live flickering rather than a static bolt.
     */
    bolts({ from, to, count = 3, interval = 170, life = 150, color = 0xd8ecff, glowColor = 0x6f8fff, width = 2.5, jag = 0.3, blend = 'add' } = {}) {
        if (this._stopped)
            return null;
        const g = new PIXI.Graphics();
        g.blendMode = blend === 'normal' ? NORMAL_BLEND : ADD_BLEND;
        g.zIndex = 20;
        this.layer.addChild(g);
        this._addTransient(g);
        const strikes = [];
        // bolt lifetime is measured in REAL ms (dms from the ticker): fixed +16/frame
        // at 144 Hz burned through `life` 2-2.4x too fast (necrotic veins,
        // fallback bolts without JB2A)
        const redraw = (dms = 16) => {
            if (this._stopped || g.destroyed)
                return;
            g.clear();
            for (const s of strikes) {
                s.t += Math.min(dms, 50);
                if (s.t > life)
                    continue;
                const k = 1 - s.t / life;
                const pts = [];
                const N = 12;
                for (let j = 0; j <= N; j++) {
                    const t = j / N;
                    const wob = Math.sin(t * Math.PI) * jag * this.grid;
                    pts.push({
                        x: from.x + (to.x - from.x) * t + Math.sin(s.seed + j * 2.7) * wob,
                        y: from.y + (to.y - from.y) * t + Math.cos(s.seed * 1.3 + j * 1.9) * wob
                    });
                }
                const draw = (w, col, a) => {
                    g.lineStyle(w, col, a * k);
                    g.moveTo(pts[0].x, pts[0].y);
                    for (let j = 1; j < pts.length; j++)
                        g.lineTo(pts[j].x, pts[j].y);
                };
                draw(width * 5, glowColor, 0.16);
                draw(width * 2, glowColor, 0.5);
                draw(width * 0.9, color, 0.9);
                draw(width * 0.35, 0xffffff, 0.95);
            }
        };
        // keep redraw on the ticker strictly until the bolts finish: unregister it
        // BEFORE destroying the Graphics — SmoothGraphics.destroy() (PIXI.Graphics in
        // Foundry v14) nulls geometry, so calling g.clear() afterward crashes the ticker
        const wrapped = this._addTickerFn(redraw);
        (async () => {
            for (let i = 0; i < count; i++) {
                if (this._stopped)
                    break;
                strikes.push({ t: 0, seed: this._rng.next() * 1000 });
                await this.wait(interval);
            }
            await this.wait(life + 120);
            this._removeTickerFn(wrapped);
            this._removeTransient(g);
        })();
        return g;
    }
    /**
     * "Fatality" caption above the token (CLEAVED / INCINERATED / ...). Without an
     * explicit `text`, looks up `finisher.<id>.caption` in i18n; skips rendering if
     * no key exists. Disabled unless `enabled === true` is passed explicitly.
     */
    caption({ text = null, color = '#ffffff', size = null, dy = null, duration = 1550, delay = 0, enabled = false } = {}) {
        if (this._stopped || enabled !== true)
            return null;
        let str = text;
        if (!str) {
            const key = `${MODULE_ID}.cut-ins.finisher.${this.effectId.replace(/-finisher$/, '')}.caption`;
            str = game.i18n?.localize?.(key) ?? '';
            if (!str || str === key)
                return null;
        }
        const fontSize = Math.max(26, Math.round(size ?? this.grid * 0.44));
        const wrap = new PIXI.Container();
        wrap.x = this.center.x;
        wrap.y = dy != null ? this.center.y + dy : this.center.y - this.radius * 1.32;
        wrap.alpha = 0;
        wrap.scale.set(0.72);
        wrap.zIndex = 100001;
        // soft dark backdrop behind the text — guarantees legibility over both
        // blinding white explosions and dark dungeon floor textures
        const back = new PIXI.Sprite(ParticleTextures.soft());
        back.anchor.set(0.5);
        back.tint = 0x06040a;
        back.alpha = 0.52;
        const t = new PIXI.Text(String(str).toUpperCase(), {
            fontFamily: '"Modesto Condensed", "Palatino Linotype", "Book Antiqua", Georgia, serif',
            fontSize,
            fontWeight: '700',
            fill: color,
            stroke: '#0a070d',
            strokeThickness: Math.max(4, Math.round(fontSize * 0.14)),
            dropShadow: true,
            dropShadowColor: color,
            dropShadowBlur: Math.max(6, Math.round(fontSize * 0.26)),
            dropShadowDistance: 0,
            dropShadowAlpha: 0.55,
            letterSpacing: Math.max(2, Math.round(fontSize * 0.08)),
            padding: Math.max(8, Math.round(fontSize * 0.3)),
            align: 'center'
        });
        t.anchor.set(0.5);
        back.width = Math.max(fontSize * 4.5, (t.width || fontSize * 4) * 1.28);
        back.height = Math.max(fontSize * 1.5, (t.height || fontSize) * 1.35);
        wrap.addChild(back);
        wrap.addChild(t);
        (this.uiLayer ?? this.layer).addChild(wrap);
        this._addTransient(wrap);
        // `duration` is the TOTAL caption display time (entry + hold + fade-out),
        // ensuring choreographies awaiting `ctx.wait(delay + duration)` never clip the fade
        const totalDur = Math.max(520, duration);
        const entryMs = Math.min(280, Math.round(totalDur * 0.22));
        const exitMs = Math.min(420, Math.round(totalDur * 0.3));
        const holdMs = Math.max(0, totalDur - entryMs - exitMs);
        (async () => {
            await this.wait(delay);
            if (this._stopped || wrap.destroyed)
                return;
            const st = { s: 0.72, a: 0 };
            const y0 = wrap.y;
            await this.tween(st, { s: 1, a: 1 }, {
                duration: entryMs, ease: Ease.outBack,
                onUpdate: () => { if (!wrap.destroyed) {
                    wrap.scale.set(st.s);
                    wrap.alpha = st.a;
                } }
            });
            if (this._stopped || wrap.destroyed)
                return;
            if (holdMs > 0) {
                await this.tween({ k: 0 }, { k: 1 }, {
                    duration: holdMs, ease: Ease.linear,
                    onUpdate: k => { if (!wrap.destroyed)
                        wrap.y = y0 - 8 * k; }
                });
            }
            if (this._stopped || wrap.destroyed)
                return;
            const y1 = wrap.y;
            await this.tween({ k: 0 }, { k: 1 }, {
                duration: exitMs, ease: Ease.inCubic,
                onUpdate: (_k, e) => {
                    if (!wrap.destroyed) {
                        wrap.alpha = 1 - e;
                        wrap.scale.set(1 + 0.06 * e);
                        wrap.y = y1 - 16 * e;
                    }
                }
            });
            this._removeTransient(wrap);
        })();
        return wrap;
    }
    /** Fullscreen flash (DOM overlay above the canvas, below UI chrome). */
    screenFlash({ color = '#ffffff', duration = 320, peak = 0.55 } = {}) {
        if (this._stopped || isPhotosensitiveMode())
            return null;
        if (Number(this.options?.batchIndex ?? 0) > 0)
            return null;
        const intScale = Math.max(0.5, Math.min(1.5, Number(this.options?.intensity) || 1));
        const effPeak = Math.min(0.85, peak * intScale);
        if (this._isSandbox) {
            if (!this.uiLayer || this.uiLayer.destroyed || !globalThis.PIXI?.Graphics)
                return null;
            const g = new PIXI.Graphics();
            let colInt = 0xffffff;
            try {
                colInt = Number.parseInt(String(color).replace('#', '').slice(0, 6), 16) || 0xffffff;
            }
            catch { /* white */ }
            g.beginFill(colInt, 1);
            g.drawRect(this.center.x - 500, this.center.y - 500, 1000, 1000);
            g.endFill();
            g.alpha = 0;
            g.zIndex = 95;
            this.uiLayer.addChild(g);
            this._addTransient(g);
            const attackMs = Math.min(45, Math.max(16, Math.round(duration * 0.14)));
            const fadeMs = Math.max(120, duration - attackMs);
            let elapsed = 0;
            const wrapped = this._addRawTickerFn((rawDms) => {
                elapsed += rawDms;
                if (g.destroyed) {
                    this._removeRawTickerFn(wrapped);
                    return;
                }
                if (elapsed <= attackMs) {
                    g.alpha = effPeak * (elapsed / attackMs);
                }
                else if (elapsed < attackMs + fadeMs) {
                    const k = (elapsed - attackMs) / fadeMs;
                    g.alpha = effPeak * (1 - Ease.outCubic(k));
                }
                else {
                    this._removeRawTickerFn(wrapped);
                    this._removeTransient(g);
                }
            });
            return g;
        }
        const div = document.createElement('div');
        div.className = 'ss-finisher-screenflash';
        div.style.background = color;
        const attackMs = Math.min(45, Math.max(16, Math.round(duration * 0.14)));
        const fadeMs = Math.max(120, duration - attackMs);
        div.style.transition = `opacity ${attackMs}ms ease-out`;
        div.style.opacity = '0';
        document.body.appendChild(div);
        this._domNodes.push(div);
        requestAnimationFrame(() => {
            if (!this._stopped)
                div.style.opacity = String(effPeak);
        });
        // Drive fade-out & DOM cleanup on REAL time (_rawTickerFns) so post-hitstop
        // slow-mo ramp-out never traps the screen in a prolonged peak-brightness flash.
        const fadeStartAt = attackMs + 20;
        const removeAt = attackMs + fadeMs + 90;
        let elapsed = 0;
        let fading = false;
        const wrapped = this._addRawTickerFn((rawDms) => {
            elapsed += rawDms;
            if (!fading && elapsed >= fadeStartAt) {
                fading = true;
                div.style.transition = `opacity ${fadeMs}ms cubic-bezier(0.22, 1, 0.36, 1)`;
                div.style.opacity = '0';
            }
            if (elapsed >= removeAt) {
                this._removeRawTickerFn(wrapped);
                this._removeDom(div);
            }
        });
        const failsafe = setTimeout(() => {
            this._removeRawTickerFn(wrapped);
            this._removeDom(div);
        }, removeAt + 1000);
        failsafe?.unref?.();
        this._domTimers.set(div, failsafe);
        return div;
    }
    /** Camera shake via stage pivot (does not conflict with concurrent animatePan). */
    shake({ duration = 500, strength = 14 } = {}) {
        if (this._stopped || isPhotosensitiveMode())
            return;
        const intScale = Math.max(0.5, Math.min(1.5, Number(this.options?.intensity) || 1));
        const effStrength = Math.max(0, (Number(strength) || 0) * intScale);
        if (!this._isSandbox && is3DCanvasActive()) {
            shake3DCamera(effStrength, duration);
        }
        const dur = Math.max(1, Number(duration) || 1);
        const prev = this._shake;
        if (effStrength <= 0) {
            if (prev) {
                this._applyShakeOffset(0, 0);
                this._shake = null;
            }
            return;
        }
        // Carry over the live quantized pivot offset when superseding an active shake
        // so overlapping shakes transition smoothly instead of snapping back to (0, 0) for 1 frame.
        const prevX = prev ? prev.lastX : 0;
        const prevY = prev ? prev.lastY : 0;
        const initAngle = prev
            ? prev.angle + Math.PI + (Math.random() - 0.5) * (Math.PI * 0.68)
            : Math.random() * Math.PI * 2;
        const initMag = 0.65 + Math.random() * 0.35;
        const sh = {
            t: 0,
            duration: dur,
            strength: effStrength,
            lastX: prevX,
            lastY: prevY,
            // Smooth interpolated trauma-shake: keyframes advance every ~32ms across opposite
            // hemispheres and interpolate with cubic smoothstep so 60/120/144/240Hz stay silky
            stepMs: 32,
            stepT: 0,
            fromX: prevX / effStrength,
            fromY: prevY / effStrength,
            toX: Math.cos(initAngle) * initMag,
            toY: Math.sin(initAngle) * initMag,
            angle: initAngle
        };
        this._shake = sh;
    }
    _applyShakeOffset(x, y) {
        const sh = this._shake;
        if (!sh)
            return;
        let sx = x;
        let sy = y;
        if (!_cinemaCam.isActive && (sx !== 0 || sy !== 0) && _liveRunners.size > 1) {
            let activeShakers = 0;
            for (const r of _liveRunners) {
                if (r && !r._stopped && r._shake && !r._hitstop)
                    activeShakers++;
            }
            if (activeShakers > 1) {
                const norm = 1 / Math.sqrt(activeShakers);
                sx *= norm;
                sy *= norm;
            }
        }
        // Snap offsets to 1/16 px (exact binary float) so repeated delta writes leave zero IEEE-754 drift
        const qx = sx === 0 ? 0 : Math.round(sx * 16) / 16;
        const qy = sy === 0 ? 0 : Math.round(sy * 16) / 16;
        if (this._isSandbox) {
            const target = this.options?.shakeTarget;
            if (target && !target.destroyed) {
                const dx = qx - sh.lastX;
                const dy = qy - sh.lastY;
                if (dx !== 0 || dy !== 0) {
                    target.x = (Number(target.x) || 0) + dx * 0.45;
                    target.y = (Number(target.y) || 0) + dy * 0.45;
                    sh.lastX = qx;
                    sh.lastY = qy;
                }
            }
            return;
        }
        if (_cinemaCam.isActive) {
            if (qx !== sh.lastX || qy !== sh.lastY) {
                sh.lastX = qx;
                sh.lastY = qy;
                _cinemaCam.setRunnerShake(this, qx, qy);
            }
            return;
        }
        const stage = canvas?.stage;
        if (!stage?.pivot)
            return;
        const dx = qx - sh.lastX;
        const dy = qy - sh.lastY;
        if (dx !== 0 || dy !== 0) {
            stage.pivot.x += dx;
            stage.pivot.y += dy;
            sh.lastX = qx;
            sh.lastY = qy;
        }
    }
    /**
     * Fighting-game hitlag / hitstop: freezes (or heavily slows via `timeScale`) the
     * runner's simulation clock, tweens, timers, particles, and camera shake for `ms`
     * real-time milliseconds while applying time-based micro-shudder to `target`
     * (defaults to `this.layer`). On release, vibration resets strictly to zero and
     * simulation time smoothly ramps back to 1.0 over `rampOut` real milliseconds
     * (silky bullet-time release instead of a harsh 1-frame snap).
     *
     * Uses a deterministic time-phase shudder (never touches `_rng`, preserving
     * cross-client seed determinism and identical cadence across 60/120/144/240Hz).
     * Respects `core.photosensitiveMode` (suppresses micro-shudder while keeping the
     * dramatic freeze beat).
     */
    hitstop(ms = 75, { timeScale = 0.03, jitter = 6, dir = null, target = null, rampOut = null } = {}) {
        const dur = Math.max(0, Number(ms) || 0);
        if (this._stopped || dur <= 0)
            return Promise.resolve();
        if (this._hitstop)
            this._finishHitstop();
        this._timeRamp = null;
        const intScale = Math.max(0.5, Math.min(1.5, Number(this.options?.intensity) || 1));
        const d = dir && Number.isFinite(dir.x) && Number.isFinite(dir.y)
            ? dir
            : (this.dirFromAttacker ?? { x: 1, y: 0 });
        const dLen = Math.hypot(d.x, d.y) || 1;
        const dx = d.x / dLen;
        const dy = d.y / dLen;
        const effJitter = isPhotosensitiveMode() ? 0 : Math.max(0, Number(jitter) || 0) * intScale;
        const effScale = Math.max(0, Math.min(1, Number(timeScale) || 0));
        const defaultRamp = dur >= 60
            ? Math.round(Math.min(220, Math.max(110, dur * 1.45)))
            : Math.round(dur * 0.9);
        const effRamp = rampOut === null || rampOut === undefined
            ? defaultRamp
            : Math.max(0, Number(rampOut) || 0);
        return new Promise(resolve => {
            if (this._stopped) {
                resolve();
                return;
            }
            this._hitstop = {
                elapsed: 0,
                duration: dur,
                timeScale: effScale,
                rampOut: effRamp,
                jitter: effJitter,
                dx,
                dy,
                px: -dy,
                py: dx,
                frame: 0,
                target: target ?? this.layer,
                lastX: 0,
                lastY: 0,
                resolve
            };
        });
    }
    _applyHitstopOffset(hs, x, y) {
        const tgt = hs?.target;
        if (!tgt || tgt.destroyed)
            return;
        try {
            // Snap offsets to 1/16 px (exact binary float) so repeated delta writes leave zero IEEE-754 drift
            const qx = x === 0 ? 0 : Math.round(x * 16) / 16;
            const qy = y === 0 ? 0 : Math.round(y * 16) / 16;
            const dx = qx - hs.lastX;
            const dy = qy - hs.lastY;
            if (dx !== 0 || dy !== 0) {
                tgt.x += dx;
                tgt.y += dy;
                hs.lastX = qx;
                hs.lastY = qy;
            }
        }
        catch { /* target may have been torn down */ }
    }
    _finishHitstop() {
        const hs = this._hitstop;
        if (!hs)
            return;
        this._hitstop = null;
        this._applyHitstopOffset(hs, 0, 0);
        if (!this._stopped && hs.rampOut > 0 && hs.timeScale < 0.98) {
            this._timeRamp = {
                elapsed: 0,
                duration: hs.rampOut,
                from: Math.max(0.18, hs.timeScale)
            };
        }
        hs.resolve();
    }
    _finishImpactFrame(entry = this._impactFrame) {
        if (!entry || entry.cleaned)
            return;
        entry.cleaned = true;
        if (this._impactFrame === entry)
            this._impactFrame = null;
        if (entry.wrapped)
            this._removeRawTickerFn(entry.wrapped);
        // Detach filter BEFORE destroying it so the sprite never holds a dangling filter ref
        if (entry.silSpr && !entry.silSpr.destroyed) {
            try {
                entry.silSpr.filters = null;
            }
            catch { /* noop */ }
        }
        if (entry.whiteFilter) {
            try {
                entry.whiteFilter.destroy?.();
            }
            catch { /* noop */ }
            entry.whiteFilter = null;
        }
        if (entry.root)
            this._removeTransient(entry.root);
    }
    /**
     * Anime / fighting-game high-contrast impact frames rendered in the unlit scene
     * `uiLayer` (above lighting & Sequencer VFX, below Foundry UI chrome). Advances on
     * real frame time (`_rawTickerFns`) so it flips crisply from bright ink-silhouette
     * to dark negative flash WHILE `hitstop()` holds the world frozen.
     *
     * Styles: `'slash'` (diagonal blade cut), `'cross'` (X-cleave), `'pierce'`
     * (through-shot / impale cone), `'smash'` (radial starburst impact).
     * Strictly suppressed when `core.photosensitiveMode` is enabled or the victim token
     * is not visible to this client (never leaks fog-of-war position/silhouette in uiLayer).
     * Uses an isolated local RNG derived from `this.seed` so it never perturbs `this._rng`.
     */
    impactFrame({ x = this.center.x, y = this.center.y, angle = Math.atan2(this.dirFromAttacker.y, this.dirFromAttacker.x), style = 'slash', duration = 80, accent = 0xffffff, darkBg = 0x05060a, lightBg = 0xf8fafc, invert = true, rays = 18, scale = 1, silhouette = true } = {}) {
        const dur = Math.max(0, Number(duration) || 0);
        if (this._stopped || dur <= 0 || isPhotosensitiveMode())
            return null;
        // Never render unlit impact frame or silhouette above fog of war for an invisible token
        if (this.token?.isVisible === false)
            return null;
        if (!this.uiLayer || this.uiLayer.destroyed)
            return null;
        // Replace any still-active impact frame cleanly instead of stacking two overlays
        if (this._impactFrame)
            this._finishImpactFrame(this._impactFrame);
        // Multi-target AoE (e.g. Fireball hitting several tokens simultaneously):
        // when another concurrent runner already owns the full-viewport backdrop, render
        // this victim's silhouette & strike motif above that shared backdrop without
        // painting a second opaque full-screen matte that would occlude earlier victims.
        let overlayOnly = false;
        if (!this._isSandbox) {
            for (const r of _liveRunners) {
                if (r !== this && !r._stopped && r._impactFrame && !r._impactFrame.cleaned && !r._impactFrame.overlayOnly) {
                    overlayOnly = true;
                    break;
                }
            }
        }
        if (overlayOnly && this.uiLayer.zIndex <= 100001) {
            this.uiLayer.zIndex = 100002;
            try {
                this.uiLayer.parent?.sortChildren?.();
            }
            catch { /* noop */ }
        }
        const root = new PIXI.Container();
        root.zIndex = 90;
        this.uiLayer.addChild(root);
        this._addTransient(root);
        const intScale = Math.max(0.5, Math.min(1.5, Number(this.options?.intensity) || 1));
        // Cover the entire visible viewport around the current camera pivot AND impact center
        // so off-center tokens (e.g. camera: false) never show clipped backdrop edges
        const stageScale = this._isSandbox ? 1 : Math.max(0.15, Math.abs(Number(canvas?.stage?.scale?.x) || 1));
        const sw = this._isSandbox ? this.grid * 6 : (canvas?.screenDimensions?.[0] ?? 1920) / stageScale;
        const sh = this._isSandbox ? this.grid * 6 : (canvas?.screenDimensions?.[1] ?? 1080) / stageScale;
        const pivX = this._isSandbox ? x : Number(canvas?.stage?.pivot?.x);
        const pivY = this._isSandbox ? y : Number(canvas?.stage?.pivot?.y);
        const viewCx = Number.isFinite(pivX) && (pivX !== 0 || pivY !== 0) ? pivX : x;
        const viewCy = Number.isFinite(pivY) && (pivX !== 0 || pivY !== 0) ? pivY : y;
        const bgHalfW = Math.max(this.grid * 6, sw * 0.78);
        const bgHalfH = Math.max(this.grid * 6, sh * 0.78);
        const bgMinX = Math.min(viewCx - bgHalfW, x - this.grid * 4);
        const bgMaxX = Math.max(viewCx + bgHalfW, x + this.grid * 4);
        const bgMinY = Math.min(viewCy - bgHalfH, y - this.grid * 4);
        const bgMaxY = Math.max(viewCy + bgHalfH, y + this.grid * 4);
        const raySpan = Math.max(this.grid * 6, Math.hypot(sw, sh) * 0.78 + Math.hypot(viewCx - x, viewCy - y));
        // Isolated seeded RNG so impact frames never perturb shared choreography `_rng`
        const lRng = new Rng(((this.seed ^ 0x517cc1b7) ^ Math.round(x * 13 + y * 29 + angle * 997)) >>> 0);
        const rayCount = Math.max(6, Math.min(36, Math.round(rays * (0.7 + intScale * 0.3))));
        const raySpecs = Array.from({ length: rayCount }, (_, i) => {
            const baseA = (i / rayCount) * Math.PI * 2 + lRng.range(-0.1, 0.1);
            return {
                a: baseA,
                rIn: this.grid * lRng.range(0.45, 1.12) * scale,
                rOut: raySpan * 1.15,
                halfAng: lRng.range(0.012, 0.036),
                isAccent: i % 4 === 0
            };
        });
        const smashSpikes = style === 'smash'
            ? Array.from({ length: 16 }, (_, i) => ({
                a: (i / 16) * Math.PI * 2 + lRng.range(-0.06, 0.06),
                r: this.grid * (i % 2 === 0 ? lRng.range(1.45, 2.05) : lRng.range(0.45, 0.72)) * scale
            }))
            : null;
        const bgGfx = new PIXI.Graphics();
        root.addChild(bgGfx);
        // Optional high-contrast victim silhouette (black on light frame, blinding white on dark frame)
        let silSpr = null;
        let silBaseX = x;
        let silBaseY = y;
        let silBaseW = 0;
        let silBaseH = 0;
        let whiteFilter = null;
        if (silhouette) {
            const comp = this._composite;
            const useComp = Boolean(comp?.tex && comp?.rect);
            const tex = useComp ? comp.tex : this.token?.mesh?.texture;
            const rect = useComp ? comp.rect : (this.subjectRect ?? this.visualRect);
            if (tex && rect) {
                silSpr = new PIXI.Sprite(tex);
                silSpr.anchor.set(0.5);
                silBaseX = rect.x + rect.width / 2;
                silBaseY = rect.y + rect.height / 2;
                silBaseW = rect.width * 1.04;
                silBaseH = rect.height * 1.04;
                silSpr.position.set(silBaseX, silBaseY);
                silSpr.width = silBaseW;
                silSpr.height = silBaseH;
                if (!useComp) {
                    const td = this.token?.document?.texture ?? {};
                    if ((td.scaleX ?? 1) < 0)
                        silSpr.scale.x = -Math.abs(silSpr.scale.x);
                    if ((td.scaleY ?? 1) < 0)
                        silSpr.scale.y = -Math.abs(silSpr.scale.y);
                    const mRot = Number(this.token?.mesh?.rotation) || 0;
                    if (mRot)
                        silSpr.rotation = mRot;
                }
                root.addChild(silSpr);
                try {
                    const CMF = PIXI.ColorMatrixFilter ?? PIXI.filters?.ColorMatrixFilter;
                    if (typeof CMF === 'function') {
                        whiteFilter = new CMF();
                        whiteFilter.matrix = [
                            0, 0, 0, 0, 1,
                            0, 0, 0, 0, 1,
                            0, 0, 0, 0, 1,
                            0, 0, 0, 1, 0
                        ];
                    }
                }
                catch {
                    whiteFilter = null;
                }
            }
        }
        const fgGfx = new PIXI.Graphics();
        root.addChild(fgGfx);
        const cosA = Math.cos(angle);
        const sinA = Math.sin(angle);
        const nx = -sinA;
        const ny = cosA;
        const drawTaperedBlade = (g, cx, cy, dx, dy, lenBack, lenFwd, halfW, col, alpha) => {
            const px = -dy, py = dx;
            g.lineStyle(0);
            g.beginFill(col, alpha);
            g.drawPolygon([
                cx - dx * lenBack, cy - dy * lenBack,
                cx + px * halfW, cy + py * halfW,
                cx + dx * lenFwd, cy + dy * lenFwd,
                cx - px * halfW, cy - py * halfW
            ]);
            g.endFill();
        };
        const syncSilOffset = () => {
            if (!silSpr || silSpr.destroyed)
                return;
            const hs = this._hitstop;
            const ox = hs ? (hs.lastX || 0) : 0;
            const oy = hs ? (hs.lastY || 0) : 0;
            silSpr.position.set(silBaseX + ox, silBaseY + oy);
        };
        const renderPhase = (darkPhase) => {
            if (bgGfx.destroyed || fgGfx.destroyed)
                return;
            const bgCol = darkPhase ? darkBg : lightBg;
            // High-opacity matte backdrop prevents ghosting against the vibrating colored layer underneath
            const bgAlpha = darkPhase
                ? Math.min(0.95, 0.84 + (intScale - 0.5) * 0.11)
                : Math.min(0.90, 0.78 + (intScale - 0.5) * 0.12);
            const inkCol = darkPhase ? lightBg : darkBg;
            const coreCol = darkPhase ? 0xffffff : darkBg;
            // Adaptive contrast for both phases:
            // - Bright phase 1: pull high-luminance accents (pale gold, steel, neon cyan/green) toward darkBg
            // - Dark phase 2: lift very dark accents (dark ichor / shadow tints) toward lightBg
            const luma = (col) => (((col >> 16) & 255) * 0.299 + ((col >> 8) & 255) * 0.587 + (col & 255) * 0.114) / 255;
            const accentLuma = luma(accent);
            const bgLuma = luma(bgCol);
            let accentCol = accent;
            if (!darkPhase && bgLuma - accentLuma < 0.42) {
                accentCol = lerpColor(accent, darkBg, 0.52);
            }
            else if (darkPhase && accentLuma - bgLuma < 0.22) {
                accentCol = lerpColor(accent, lightBg, 0.48);
            }
            // Full-viewport backdrop polygon (drawPolygon keeps compatibility with smoke FakeGraphics)
            bgGfx.clear();
            if (!overlayOnly) {
                bgGfx.lineStyle(0);
                bgGfx.beginFill(bgCol, bgAlpha);
                bgGfx.drawPolygon([
                    bgMinX, bgMinY,
                    bgMaxX, bgMinY,
                    bgMaxX, bgMaxY,
                    bgMinX, bgMaxY
                ]);
                bgGfx.endFill();
                // Radial manga speed-lines converging onto impact center
                for (const r of raySpecs) {
                    const col = r.isAccent ? accentCol : inkCol;
                    const a1 = r.a - r.halfAng;
                    const a2 = r.a + r.halfAng;
                    bgGfx.beginFill(col, r.isAccent ? 0.92 : (darkPhase ? 0.78 : 0.72));
                    bgGfx.drawPolygon([
                        x + Math.cos(r.a) * r.rIn, y + Math.sin(r.a) * r.rIn,
                        x + Math.cos(a1) * r.rOut, y + Math.sin(a1) * r.rOut,
                        x + Math.cos(a2) * r.rOut, y + Math.sin(a2) * r.rOut
                    ]);
                    bgGfx.endFill();
                }
            }
            // Victim silhouette polarity flip + subtle Sakuga squash & stretch along impact vector
            if (silSpr && !silSpr.destroyed) {
                const sgnX = silSpr.scale.x < 0 ? -1 : 1;
                const sgnY = silSpr.scale.y < 0 ? -1 : 1;
                if (darkPhase) {
                    silSpr.tint = 0xffffff;
                    silSpr.blendMode = whiteFilter ? NORMAL_BLEND : ADD_BLEND;
                    if (whiteFilter)
                        silSpr.filters = [whiteFilter];
                    silSpr.alpha = 0.98;
                    if (silBaseW > 0 && silBaseH > 0) {
                        // Compress slightly along attack axis and bulge perpendicular (classic Sakurai/sakuga pressure)
                        const c2 = cosA * cosA;
                        const s2 = sinA * sinA;
                        const sxK = 1 - 0.065 * c2 + 0.075 * s2;
                        const syK = 1 - 0.065 * s2 + 0.075 * c2;
                        silSpr.width = silBaseW * sxK;
                        silSpr.height = silBaseH * syK;
                        if (sgnX < 0)
                            silSpr.scale.x = -Math.abs(silSpr.scale.x);
                        if (sgnY < 0)
                            silSpr.scale.y = -Math.abs(silSpr.scale.y);
                    }
                }
                else {
                    if (whiteFilter)
                        silSpr.filters = null;
                    silSpr.blendMode = NORMAL_BLEND;
                    silSpr.tint = darkBg;
                    silSpr.alpha = 0.96;
                    if (silBaseW > 0 && silBaseH > 0) {
                        silSpr.width = silBaseW;
                        silSpr.height = silBaseH;
                        if (sgnX < 0)
                            silSpr.scale.x = -Math.abs(silSpr.scale.x);
                        if (sgnY < 0)
                            silSpr.scale.y = -Math.abs(silSpr.scale.y);
                    }
                }
                syncSilOffset();
            }
            // Foreground strike motif
            fgGfx.clear();
            const g = this.grid * scale;
            if (style === 'slash') {
                drawTaperedBlade(fgGfx, x, y, cosA, sinA, g * 2.4, g * 2.6, g * 0.16, accentCol, 0.92);
                drawTaperedBlade(fgGfx, x, y, cosA, sinA, g * 2.2, g * 2.4, g * 0.065, coreCol, 0.98);
                // Perpendicular impact cross-glint
                drawTaperedBlade(fgGfx, x, y, nx, ny, g * 0.65, g * 0.65, g * 0.05, inkCol, 0.9);
                fgGfx.lineStyle(Math.max(2, g * 0.032), inkCol, 0.85);
                fgGfx.drawCircle(x, y, g * 0.56);
            }
            else if (style === 'cross') {
                const a2 = angle + Math.PI / 2;
                const c2 = Math.cos(a2), s2 = Math.sin(a2);
                drawTaperedBlade(fgGfx, x, y, cosA, sinA, g * 2.3, g * 2.3, g * 0.15, accentCol, 0.92);
                drawTaperedBlade(fgGfx, x, y, c2, s2, g * 2.2, g * 2.2, g * 0.14, accentCol, 0.9);
                drawTaperedBlade(fgGfx, x, y, cosA, sinA, g * 2.1, g * 2.1, g * 0.06, coreCol, 0.98);
                drawTaperedBlade(fgGfx, x, y, c2, s2, g * 2.0, g * 2.0, g * 0.055, coreCol, 0.98);
                fgGfx.lineStyle(Math.max(2, g * 0.03), inkCol, 0.82);
                fgGfx.drawCircle(x, y, g * 0.68);
            }
            else if (style === 'pierce') {
                // High-velocity through-shot vector + widening exit cone
                drawTaperedBlade(fgGfx, x, y, cosA, sinA, g * 2.1, g * 3.1, g * 0.14, accentCol, 0.94);
                drawTaperedBlade(fgGfx, x, y, cosA, sinA, g * 1.9, g * 2.9, g * 0.055, coreCol, 0.98);
                // Exit shock cone wedge
                fgGfx.lineStyle(0);
                fgGfx.beginFill(inkCol, 0.88);
                const coneL = g * 1.55;
                const coneW = g * 0.52;
                fgGfx.drawPolygon([
                    x + cosA * g * 0.12, y + sinA * g * 0.12,
                    x + cosA * coneL + nx * coneW, y + sinA * coneL + ny * coneW,
                    x + cosA * coneL * 0.62, y + sinA * coneL * 0.62,
                    x + cosA * coneL - nx * coneW, y + sinA * coneL - ny * coneW
                ]);
                fgGfx.endFill();
                fgGfx.lineStyle(Math.max(2.2, g * 0.034), inkCol, 0.88);
                fgGfx.drawCircle(x, y, g * 0.44);
            }
            else {
                // 'smash': jagged starburst polygon + double impact ring
                if (smashSpikes) {
                    const poly = [];
                    for (const sp of smashSpikes) {
                        poly.push(x + Math.cos(sp.a) * sp.r, y + Math.sin(sp.a) * sp.r);
                    }
                    fgGfx.lineStyle(0);
                    fgGfx.beginFill(accentCol, 0.34);
                    fgGfx.drawPolygon(poly);
                    fgGfx.endFill();
                    fgGfx.lineStyle(Math.max(2.5, g * 0.04), inkCol, 0.92);
                    fgGfx.drawPolygon(poly);
                }
                fgGfx.lineStyle(Math.max(2.2, g * 0.034), coreCol, 0.92);
                fgGfx.drawCircle(x, y, g * 0.72);
                fgGfx.lineStyle(Math.max(1.4, g * 0.02), accentCol, 0.85);
                fgGfx.drawCircle(x, y, g * 1.18);
            }
        };
        const entry = { root, silSpr, whiteFilter, wrapped: null, cleaned: false, overlayOnly };
        this._impactFrame = entry;
        // Frame 1: bright page + black silhouette (if invert), then flips to dark ink + white silhouette
        let elapsed = 0;
        let curDark = !invert;
        let phase2Shown = !invert;
        renderPhase(curDark);
        const step = (rawDms) => {
            if (this._stopped || root.destroyed) {
                this._finishImpactFrame(entry);
                return;
            }
            elapsed += rawDms;
            if (invert && !curDark && elapsed >= dur * 0.38) {
                curDark = true;
                phase2Shown = true;
                renderPhase(true);
                // Even if a single hitch frame overshot `dur`, guarantee at least one rendered dark phase frame
                return;
            }
            if (elapsed >= dur && phase2Shown) {
                this._finishImpactFrame(entry);
                return;
            }
            syncSilOffset();
        };
        entry.wrapped = this._addRawTickerFn(step);
        return root;
    }
    /** Enable cinema atmosphere (soft vignette + dynamic 2.39:1 letterbox bars + optional UI fade) for this runner's lifecycle. */
    startCinematicAtmosphere({ duration = 3000, barHeight = 12.81, bars = true, vignette = true, hideUi = false, elevated = true, aspect = null } = {}) {
        if (this._isSandbox || this._stopped || this._cinemaAtmoClaimed)
            return;
        if (!bars && !vignette && !hideUi)
            return;
        this._cinemaAtmoClaimed = true;
        this._cinemaAtmoFlags = { bars: Boolean(bars), vignette: Boolean(vignette), hideUi: Boolean(hideUi) };
        _cinemaAtmo.acquire({
            duration,
            barHeight,
            bars: this._cinemaAtmoFlags.bars,
            vignette: this._cinemaAtmoFlags.vignette,
            hideUi: this._cinemaAtmoFlags.hideUi,
            elevated,
            aspect
        });
    }
    /** Hides the victim token right as choreography starts (no-op if already hidden in constructor). */
    engageVictim() {
        if (this._stopped || !this.token || this.token.destroyed)
            return;
        if (this._hiddenTokensById.has(this.token.id))
            return;
        if (!this._composite) {
            this._composite = _bakeLiveMeshComposite(this.token);
        }
        this._hideTokenVisuals(this.token);
    }
    /**
     * Smooth cinematic pre-roll before the finisher strikes:
     * gives every client (including remote players looking elsewhere on a large map)
     * time for their camera to glide onto the fight while the UI fades out and the
     * 2.39:1 letterbox bars settle cleanly into place.
     */
    _hasBrowserViewport() {
        return typeof window !== 'undefined'
            && Number.isFinite(window.innerWidth) && window.innerWidth > 0
            && Number.isFinite(window.innerHeight) && window.innerHeight > 0;
    }
    /** Update the live tracked attacker world center so the cinema camera keeps both fighters in frame. */
    setLiveAttackerPos(x, y) {
        if (Number.isFinite(x) && Number.isFinite(y)) {
            this._liveAttackerPos = { x: Number(x), y: Number(y) };
        }
    }
    /** Update the live tracked victim world center (e.g. during recoil, topple, or wall-slam slides). */
    setLiveVictimPos(x, y) {
        if (Number.isFinite(x) && Number.isFinite(y)) {
            this._liveVictimPos = { x: Number(x), y: Number(y) };
        }
    }
    /** Current world framing centers & radii for victim and (when present) attacker. */
    getLiveFramingPoints() {
        const baseGrid = Math.max(20, Number(this.baseGrid) || 100);
        const vr = Math.max(Number(this.radius) || 0, (Number(this.fpSize) || baseGrid) * 0.5);
        const vRaw = this._liveVictimPos
            ?? (this.token && !this.token.destroyed ? (this.token.center ?? this.center) : this.center);
        const victim = {
            x: Number.isFinite(vRaw?.x) ? Number(vRaw.x) : this.center.x,
            y: Number.isFinite(vRaw?.y) ? Number(vRaw.y) : this.center.y,
            r: vr
        };
        const hasAttacker = Boolean(this._liveAttackerPos || this.attacker || this.attackerCenter);
        if (!hasAttacker)
            return { victim, attacker: null };
        const atkMesh = this.attacker?.mesh;
        const meshOk = Boolean(atkMesh && !atkMesh.destroyed
            && Number.isFinite(atkMesh.x) && Number.isFinite(atkMesh.y));
        const aRaw = this._liveAttackerPos
            ?? (meshOk ? { x: Number(atkMesh.x), y: Number(atkMesh.y) } : null)
            ?? (this.attacker && !this.attacker.destroyed ? (this.attacker.center ?? this.attackerCenter) : this.attackerCenter);
        if (!aRaw || !Number.isFinite(aRaw.x) || !Number.isFinite(aRaw.y)) {
            return { victim, attacker: null };
        }
        const ar = Math.max((Number(this.attacker?.w) || baseGrid) * 0.5, (Number(this.attacker?.h) || baseGrid) * 0.5, baseGrid * 0.5);
        return { victim, attacker: { x: Number(aRaw.x), y: Number(aRaw.y), r: ar } };
    }
    /**
     * Compute a camera target `{ x, y, scale, fitScale }` that keeps the live attacker
     * and live victim fully visible inside the active viewport (respecting 2.39:1 bars
     * and zooming OUT when needed even if the user started zoomed in).
     */
    computePairFrame(desiredScale = 1.15, { padFactor = 1.15 } = {}) {
        const { victim, attacker } = this.getLiveFramingPoints();
        const baseGrid = Math.max(20, Number(this.baseGrid) || 100);
        const maxZ = Number(globalThis.CONFIG?.Canvas?.maxZoom) || 3;
        const minZ = Math.max(0.05, Math.min(0.25, _cinemaCam.saved?.s || 0.25, Number(canvas?.dimensions?.minScale) || 0.25));
        if (!this._hasBrowserViewport()) {
            const s = Math.max(minZ, Math.min(maxZ, Number(desiredScale) || 1.15));
            if (!attacker)
                return { x: victim.x, y: victim.y, scale: s, fitScale: s };
            return {
                x: (victim.x + attacker.x) * 0.5,
                y: (victim.y + attacker.y) * 0.5,
                scale: s,
                fitScale: s
            };
        }
        const vw = Number(canvas?.screenDimensions?.[0]) || window.innerWidth;
        const vh = Number(canvas?.screenDimensions?.[1]) || window.innerHeight;
        const barsActive = Boolean(this._cinemaAtmoFlags?.bars || this.options?.cinematic !== false);
        const visH = barsActive ? Math.min(vh, vw / 2.39) : vh;
        const usableW = Math.max(120, vw * 0.84);
        const usableH = Math.max(100, visH * 0.80);
        const authoredScale = Math.max(0.1, Number(desiredScale) || 1.15) * (100 / baseGrid);
        const comfortCap = Math.max(0.25, visH / Math.max(baseGrid * 5.2, (Number(this.fpSize) || baseGrid) * 3.8));
        if (attacker) {
            const vr = Math.max(victim.r, baseGrid * 0.55);
            const ar = Math.max(attacker.r, baseGrid * 0.55);
            const margin = Math.max(vr, ar, baseGrid * 0.65) * padFactor;
            const minX = Math.min(victim.x - vr, attacker.x - ar) - margin;
            const maxX = Math.max(victim.x + vr, attacker.x + ar) + margin;
            const minY = Math.min(victim.y - vr, attacker.y - ar) - margin;
            const maxY = Math.max(victim.y + vr, attacker.y + ar) + margin;
            const boxW = Math.max(baseGrid * 3.0, maxX - minX);
            const boxH = Math.max(baseGrid * 2.4, maxY - minY);
            const fitScale = Math.min(usableW / boxW, usableH / boxH);
            const scale = Math.max(minZ, Math.min(maxZ, authoredScale, comfortCap, fitScale));
            return { x: (minX + maxX) * 0.5, y: (minY + maxY) * 0.5, scale, fitScale };
        }
        const vr = Math.max(victim.r, baseGrid * 0.55);
        const margin = Math.max(vr, baseGrid * 0.65) * padFactor;
        const boxW = Math.max(baseGrid * 3.0, (vr + margin) * 2);
        const boxH = Math.max(baseGrid * 2.4, (vr + margin) * 2);
        const fitScale = Math.min(usableW / boxW, usableH / boxH);
        const scale = Math.max(minZ, Math.min(maxZ, authoredScale, comfortCap, fitScale));
        return { x: victim.x, y: victim.y, scale, fitScale };
    }
    async playLeadIn({ camera = true, durationMs = null } = {}) {
        if (this._isSandbox || this._stopped)
            return;
        const useCam = Boolean(camera && this.options.camera !== false && canvas?.stage);
        const hasBrowserView = this._hasBrowserViewport();
        const pairFrame = (useCam && hasBrowserView && !is3DCanvasActive())
            ? this.computePairFrame(1.12)
            : null;
        // Frame the fight cleanly: blend toward attacker when nearby, otherwise target center
        let focusX = pairFrame ? pairFrame.x : this.center.x;
        let focusY = pairFrame ? pairFrame.y : this.center.y;
        if (!pairFrame && this.attackerCenter) {
            const pairDist = Math.hypot(this.center.x - this.attackerCenter.x, this.center.y - this.attackerCenter.y);
            if (pairDist <= this.grid * 7.5) {
                focusX = this.attackerCenter.x * 0.42 + this.center.x * 0.58;
                focusY = this.attackerCenter.y * 0.42 + this.center.y * 0.58;
            }
        }
        let leadMs;
        if (typeof durationMs === 'number' && Number.isFinite(durationMs)) {
            leadMs = Math.max(0, Math.round(durationMs));
        }
        else if (useCam) {
            const curX = Number(canvas?.stage?.pivot?.x);
            const curY = Number(canvas?.stage?.pivot?.y);
            const distPx = (Number.isFinite(curX) && Number.isFinite(curY))
                ? Math.hypot(curX - focusX, curY - focusY)
                : 0;
            const distCells = distPx / Math.max(1, this.baseGrid);
            // 540ms baseline so UI fade (340ms) + 2.39:1 bars (480ms) finish cleanly,
            // scaling smoothly up to 1080ms when panning from across a large battlemap.
            const travelExtra = distCells > 1.2 ? Math.min(540, Math.round((distCells - 1.2) * 45)) : 0;
            leadMs = 540 + travelExtra;
        }
        else {
            leadMs = 480;
        }
        if (leadMs <= 0)
            return;
        const leadCapMs = Math.max(4000, leadMs + 3000);
        let leadTimer = null;
        const leadTimeout = new Promise(resolve => {
            leadTimer = setTimeout(resolve, leadCapMs);
            leadTimer?.unref?.();
        });
        try {
            if (useCam && this._claimPersistentCamera(480)) {
                const entryScale = pairFrame ? pairFrame.scale : this._fitCameraScale(1.06);
                if (is3DCanvasActive()) {
                    const toks = this.attacker ? [this.attacker, this.token] : [this.token];
                    await this._raceStop(Promise.race([
                        Promise.all([
                            focus3DCameraOnTokens(toks, { durationMs: leadMs, zoomScale: entryScale }).catch(() => { }),
                            this.wait(leadMs)
                        ]),
                        leadTimeout
                    ]));
                }
                else {
                    if (pairFrame)
                        _cinemaCam.setLiveTracker(this, 1.12);
                    await this._raceStop(Promise.race([
                        Promise.all([
                            _cinemaCam.panTo({
                                x: focusX,
                                y: focusY,
                                scale: entryScale,
                                duration: leadMs,
                                ease: Ease.inOutCubic
                            }).catch(() => { }),
                            this.wait(leadMs)
                        ]),
                        leadTimeout
                    ]));
                }
            }
            else {
                await this._raceStop(Promise.race([this.wait(leadMs), leadTimeout]));
            }
        }
        finally {
            if (leadTimer)
                clearTimeout(leadTimer);
        }
    }
    /** Deepen the dynamic cinema vignette briefly on climax moments (20..30% edge darkening). */
    vignettePulse({ peak = 0.34, holdMs = 150, releaseMs = 420 } = {}) {
        if (this._isSandbox || this._stopped || !this._cinemaAtmoFlags?.vignette || isPhotosensitiveMode())
            return;
        _cinemaAtmo.pulseVignette(peak, holdMs, releaseMs);
    }
    /**
     * Fit an authored 100px-grid camera scale to the live scene grid size, viewport
     * height (accounting for 2.39:1 letterbox bars), and token footprint so cameras
     * stay comfortable on 140px/200px maps, HiDPI/scaled viewports, and Large/Huge tokens.
     * In headless Node tests (no `window`), returns exact authored scales for deterministic tests.
     */
    _fitCameraScale(rawScale, { minBoost = 1 } = {}) {
        const savedS = _cinemaCam.saved?.s ?? 1;
        const req = Math.max(0.1, Number(rawScale) || 1);
        let eff = req;
        const hasBrowserView = typeof window !== 'undefined'
            && Number.isFinite(window.innerWidth) && window.innerWidth > 0
            && Number.isFinite(window.innerHeight) && window.innerHeight > 0;
        if (hasBrowserView) {
            const baseGrid = Math.max(20, Number(this.baseGrid) || 100);
            const gridNorm = 100 / baseGrid;
            eff = req * gridNorm;
            const vw = Number(canvas?.screenDimensions?.[0]) || window.innerWidth;
            const vh = Number(canvas?.screenDimensions?.[1]) || window.innerHeight;
            const barsActive = Boolean(this._cinemaAtmoFlags?.bars);
            const visH = barsActive ? Math.min(vh, vw / 2.39) : vh;
            const cellSpan = Math.max(baseGrid * 6.4, (Number(this.fpSize) || baseGrid) * 4.4);
            const viewportCap = Math.max(0.25, visH / cellSpan);
            eff = Math.min(eff, viewportCap);
        }
        if (minBoost > 1) {
            return Math.max(savedS * minBoost, eff);
        }
        return Math.max(savedS, eff);
    }
    /** Idempotently release cinema atmosphere (vignette + letterbox bars + UI reveal). */
    _releaseAtmosphere() {
        if (!this._cinemaAtmoClaimed)
            return;
        const flags = this._cinemaAtmoFlags ?? { bars: true, vignette: true };
        this._cinemaAtmoClaimed = false;
        this._cinemaAtmoFlags = null;
        _cinemaAtmo.release(flags);
    }
    /** Idempotently release all camera claims held by this runner so return pan starts promptly. */
    _releaseCamera() {
        _cinemaCam.clearLiveTracker(this);
        if (this._cameraPunchClaim) {
            this._cameraPunchClaim = false;
            try {
                _cinemaCam.release(0).catch(() => { });
            }
            catch { /* empty */ }
        }
        const rawRet = Number(this._cameraReturnMs);
        const retMs = Number.isFinite(rawRet) ? Math.min(540, Math.max(0, rawRet)) : 460;
        while (this._cameraClaims > 0) {
            this._cameraClaims--;
            try {
                _cinemaCam.release(retMs).catch(() => { });
            }
            catch { /* empty */ }
        }
    }
    /** Acquire a persistent camera claim (promoting any standalone punch claim so punch expiry cannot cut off pan/dolly). */
    _claimPersistentCamera(returnMs) {
        if (this._cameraPunchClaim) {
            this._cameraPunchClaim = false;
            this._cameraClaims = (this._cameraClaims ?? 0) + 1;
        }
        else {
            if (!_cinemaCam.acquire())
                return false;
            this._cameraClaims = (this._cameraClaims ?? 0) + 1;
        }
        if (Number.isFinite(returnMs))
            this._cameraReturnMs = Number(returnMs);
        return true;
    }
    /** Zoom camera onto the token (or explicit coordinates) and return cleanly. Respects options.camera === false. */
    async zoomCamera({ scale = 1.26, ms = 520, holdMs = 0, returnMs = 500, x = null, y = null, ease = Ease.inOutCubic } = {}) {
        if (this.options.camera === false || this._stopped)
            return;
        if (!this._claimPersistentCamera(returnMs))
            return;
        this._cameraSeq++;
        const explicitCoords = Number.isFinite(x) || Number.isFinite(y);
        const usePairFrame = this._hasBrowserViewport() && !explicitCoords;
        const pairFrame = usePairFrame ? this.computePairFrame(scale) : null;
        const targetScale = pairFrame ? pairFrame.scale : this._fitCameraScale(scale);
        const tx = pairFrame ? pairFrame.x : (Number.isFinite(x) ? Number(x) : this.center.x);
        const ty = pairFrame ? pairFrame.y : (Number.isFinite(y) ? Number(y) : this.center.y);
        if (is3DCanvasActive()) {
            const toks = (usePairFrame && this.attacker) ? [this.attacker, this.token] : [this.token];
            await focus3DCameraOnTokens(toks, { durationMs: ms, zoomScale: targetScale }).catch(() => { });
        }
        else {
            if (pairFrame)
                _cinemaCam.setLiveTracker(this, scale);
            else
                _cinemaCam.clearLiveTracker(this);
            await _cinemaCam.panTo({ x: tx, y: ty, scale: targetScale, duration: ms, ease }).catch(() => { });
        }
        if (holdMs && !this._stopped)
            await this.wait(holdMs);
        // Let peak shake settle briefly before pulling back (shake still blends smoothly during return)
        if (this._shake && !this._stopped) {
            const remain = Math.min(350, Math.max(0, this._shake.duration - this._shake.t));
            if (remain > 0)
                await this.wait(remain);
        }
        if (this._cameraClaims > 0) {
            this._cameraClaims--;
            if (this._cameraClaims === 0)
                _cinemaCam.clearLiveTracker(this);
            await _cinemaCam.release(returnMs).catch(() => { });
        }
    }
    /**
     * Attacker -> target focus shift / whip-pan choreography.
     * Opens briefly on the attacker (with lead room toward the victim), whips onto the victim,
     * holds through the kill beat, and returns cleanly. Degrades to `zoomCamera` when no
     * attacker is present or in `photosensitiveMode`.
     */
    async focusShift({ from = this.attackerCenter, to = this.center, fromScale = 1.34, toScale = 1.5, focusMs = 150, holdFromMs = 60, panMs = 220, holdMs = 2200, returnMs = 700, ease = Ease.inOutCubic } = {}) {
        if (this.options.camera === false || this._stopped)
            return;
        const targetPt = to ?? this.center;
        const dist = from ? Math.hypot(targetPt.x - from.x, targetPt.y - from.y) : 0;
        // Without a distinct attacker (or in photosensitiveMode), perform a clean single zoom onto the target
        if (!from || dist < this.grid * 0.45 || isPhotosensitiveMode()) {
            return this.zoomCamera({
                scale: toScale,
                ms: Math.max(160, Math.round(focusMs + panMs * 0.65)),
                holdMs,
                returnMs,
                x: targetPt.x,
                y: targetPt.y,
                ease
            });
        }
        if (!this._claimPersistentCamera(returnMs))
            return;
        const seq = ++this._cameraSeq;
        const sFrom = this._fitCameraScale(fromScale);
        const sTo = this._fitCameraScale(toScale);
        // Subtle lead room toward the victim so the trajectory reads immediately on arrival
        const leadX = from.x + (targetPt.x - from.x) * 0.14;
        const leadY = from.y + (targetPt.y - from.y) * 0.14;
        const hasBrowserView = this._hasBrowserViewport();
        if (is3DCanvasActive()) {
            if (hasBrowserView && this.attacker) {
                const pairFrame = this.computePairFrame(toScale);
                await focus3DCameraOnTokens([this.attacker, this.token], { durationMs: Math.max(160, focusMs + panMs), zoomScale: pairFrame.scale }).catch(() => { });
            }
            else {
                if (this.attacker) {
                    await focus3DCameraOnTokens([this.attacker], { durationMs: focusMs, zoomScale: fromScale }).catch(() => { });
                }
                if (holdFromMs > 0 && !this._stopped && this._cameraSeq === seq)
                    await this.wait(holdFromMs);
                if (!this._stopped && this._cameraSeq === seq) {
                    await focus3DCameraOnTokens([this.token], { durationMs: panMs, zoomScale: toScale }).catch(() => { });
                }
            }
        }
        else if (hasBrowserView) {
            const frameA = this.computePairFrame(fromScale);
            _cinemaCam.setLiveTracker(this, fromScale);
            await _cinemaCam.panTo({ x: frameA.x, y: frameA.y, scale: frameA.scale, duration: Math.max(120, focusMs), ease: Ease.outCubic }).catch(() => { });
            if (holdFromMs > 0 && !this._stopped && this._cameraSeq === seq)
                await this.wait(holdFromMs);
            if (!this._stopped && this._cameraSeq === seq) {
                const frameB = this.computePairFrame(toScale);
                _cinemaCam.setLiveTracker(this, toScale);
                await _cinemaCam.panTo({ x: frameB.x, y: frameB.y, scale: frameB.scale, duration: Math.max(160, panMs), ease }).catch(() => { });
            }
        }
        else {
            await _cinemaCam.panTo({ x: leadX, y: leadY, scale: sFrom, duration: focusMs, ease: Ease.outCubic }).catch(() => { });
            if (holdFromMs > 0 && !this._stopped && this._cameraSeq === seq)
                await this.wait(holdFromMs);
            // Do not clobber a newer camera move (e.g. `dollyCamera`) issued while Beat A/holdFrom was finishing
            if (!this._stopped && this._cameraSeq === seq) {
                await _cinemaCam.panTo({ x: targetPt.x, y: targetPt.y, scale: sTo, duration: panMs, ease }).catch(() => { });
            }
        }
        if (holdMs > 0 && !this._stopped)
            await this.wait(holdMs);
        if (this._shake && !this._stopped) {
            const remain = Math.min(350, Math.max(0, this._shake.duration - this._shake.t));
            if (remain > 0)
                await this.wait(remain);
        }
        if (this._cameraClaims > 0) {
            this._cameraClaims--;
            if (this._cameraClaims === 0)
                _cinemaCam.clearLiveTracker(this);
            await _cinemaCam.release(returnMs).catch(() => { });
        }
    }
    /**
     * Smooth dolly-in or sharp pull-back on the active camera session (e.g. Black Hole / Singularity
     * inward creep followed by an explosive pull-back). Acquires a session automatically if none is active.
     */
    async dollyCamera({ scale = null, x = null, y = null, ms = 600, ease = Ease.inOutSine, minBoost = 1 } = {}) {
        if (this.options.camera === false || this._stopped)
            return;
        if (!this._cameraClaims) {
            if (!this._claimPersistentCamera(this._cameraReturnMs))
                return;
        }
        this._cameraSeq++;
        const hasBrowserView = this._hasBrowserViewport();
        const isDefaultTarget = (x === null && y === null)
            || (Number.isFinite(x) && Number.isFinite(y)
                && Math.hypot(Number(x) - this.center.x, Number(y) - this.center.y) < this.baseGrid * 0.25);
        const usePairFrame = hasBrowserView && (isDefaultTarget && (Boolean(this.attacker) || (x === null && y === null)));
        if (usePairFrame) {
            const targetReq = (Number.isFinite(scale) && Number(scale) > 0) ? Number(scale) : 1.15;
            const frame = this.computePairFrame(targetReq);
            if (is3DCanvasActive()) {
                const toks = this.attacker ? [this.attacker, this.token] : [this.token];
                await focus3DCameraOnTokens(toks, { durationMs: ms, zoomScale: frame.scale }).catch(() => { });
            }
            else {
                _cinemaCam.setLiveTracker(this, targetReq);
                await _cinemaCam.panTo({ x: frame.x, y: frame.y, scale: frame.scale, duration: ms, ease }).catch(() => { });
            }
            return;
        }
        const tx = Number.isFinite(x) ? Number(x) : this.center.x;
        const ty = Number.isFinite(y) ? Number(y) : this.center.y;
        let ts = _cinemaCam.baseScale;
        if (Number.isFinite(scale) && Number(scale) > 0) {
            ts = this._fitCameraScale(Number(scale), { minBoost });
        }
        if (is3DCanvasActive()) {
            await focus3DCameraOnTokens([this.token], { durationMs: ms, zoomScale: ts }).catch(() => { });
        }
        else {
            _cinemaCam.clearLiveTracker(this);
            await _cinemaCam.panTo({ x: tx, y: ty, scale: ts, duration: ms, ease }).catch(() => { });
        }
    }
    /**
     * Impact camera punch: layered punch-zoom (+12..20% or negative snap-out), subtle Dutch angle
     * (`stage.rotation` 1.5°..2.8°), and a directional micro-kick along the strike vector with
     * elastic return. Also deepens the cinema vignette when active.
     * Respects `options.camera === false` and `core.photosensitiveMode`.
     */
    cameraPunch({ zoom = 0.16, tiltDeg = 2.0, kick = 18, dir = null, attackMs = 45, holdMs = 100, releaseMs = 380, elastic = 0.14 } = {}) {
        if (this._stopped || this._isSandbox)
            return;
        if (this._cinemaAtmoFlags?.vignette && !isPhotosensitiveMode()) {
            const peak = Math.min(0.36, 0.25 + Math.min(0.11, Math.abs(Number(zoom) || 0.16) * 0.55));
            _cinemaAtmo.pulseVignette(peak, (Number(attackMs) || 45) + (Number(holdMs) || 100), Number(releaseMs) || 380);
        }
        if (this.options.camera === false || isPhotosensitiveMode())
            return;
        if (is3DCanvasActive()) {
            const k = Math.abs(Number(kick) || 0) * 0.55;
            if (k > 0)
                shake3DCamera(k, (Number(attackMs) || 45) + (Number(releaseMs) || 340));
            return;
        }
        const intScale = Math.max(0.5, Math.min(1.5, Number(this.options?.intensity) || 1));
        const camInt = 0.75 + 0.25 * intScale;
        const effDir = dir && Number.isFinite(dir.x) && Number.isFinite(dir.y)
            ? dir
            : (this.dirFromAttacker ?? { x: 1, y: 0 });
        const needPunchClaim = !this._cameraClaims && !this._cameraPunchClaim;
        if (needPunchClaim) {
            if (!_cinemaCam.acquire())
                return;
            this._cameraPunchClaim = true;
        }
        const effAttack = Math.max(16, Number(attackMs) || 45);
        const effHold = Math.max(0, Number(holdMs) || 0);
        const effRelease = Math.max(60, Number(releaseMs) || 360);
        _cinemaCam.addImpulse(this, {
            zoom: (Number(zoom) || 0) * camInt,
            tiltDeg: (Number(tiltDeg) || 0) * camInt,
            kick: (Number(kick) || 0) * camInt,
            dir: effDir,
            attackMs: effAttack,
            holdMs: effHold,
            releaseMs: effRelease,
            elastic
        });
        if (needPunchClaim) {
            let elapsed = 0;
            const minTotal = effAttack + effHold + effRelease;
            const wrapped = this._addRawTickerFn((rawDms) => {
                if (!this._cameraPunchClaim) {
                    // Promoted to a persistent claim (zoomCamera/focusShift/dollyCamera) — stand down
                    this._removeRawTickerFn(wrapped);
                    return;
                }
                elapsed += rawDms;
                if (elapsed >= minTotal && !_cinemaCam.hasRunnerImpulses(this)) {
                    this._removeRawTickerFn(wrapped);
                    if (this._cameraPunchClaim && !this._cameraClaims) {
                        this._cameraPunchClaim = false;
                        _cinemaCam.release(0).catch(() => { });
                    }
                }
            });
        }
    }
    /** Step the unified cinema camera controller manually (for deterministic headless unit tests). */
    static _tickCamera(dms = 16) {
        _cinemaCam.step(dms);
    }
    /** Inspect unified camera & atmosphere controller state (internal / test diagnostics). */
    static _getCinemaState() {
        return {
            cameraDepth: _cinemaCam.depth,
            cameraActive: _cinemaCam.isActive,
            cameraAttached: _cinemaCam._attached,
            cameraImpulses: _cinemaCam._impulses.length,
            atmoDepth: _cinemaAtmo.depth,
            atmoBarsDepth: _cinemaAtmo.barsDepth,
            atmoVignetteDepth: _cinemaAtmo.vignetteDepth,
            atmoUiDepth: _cinemaAtmo.uiDepth,
            atmoVignette: _cinemaAtmo.vignetteEl
        };
    }
    /**
     * Universal "finisher lunge" — the attack beat for choreographies.
     * The attacker moves via the EXACT SAME CODE as a normal attack animation —
     * mesh-animator (showstopper.meshAnim.animate: real mesh, per-token queue,
     * ticking on canvas.ticker): wind-up backward -> lunge to the victim's edge ->
     * impact (flash + shake at the contact point) -> return home. No ghost sprite
     * or hiding: the actual token stays visible and moves just like during an attack.
     *
     * Movement is LOCAL (meshAnim.animate with `local: true`): the finisher is
     * already broadcast to all clients (showFinisher:<id> -> runLocal on each), so
     * every client animates its own mesh — the animator's raw broadcast would stack
     * the same displacement N times.
     *
     * Resolves at the moment of IMPACT (plus a brief hit-stop) so the choreography's
     * kill beat starts right after `await`. The return home runs without `await`
     * (the kill beat is already playing while the animator eases back); dispose
     * cleanup guarantees `reset(0)` so an interrupted lunge never leaves the token
     * displaced. Returns `false` when there is no attacker (no selected token outside
     * targets) so the choreography can play a fallback pause.
     *
     * @param {{ms?: number, duration?: number, color?: number, strength?: number}} opts
     * @returns {Promise<boolean>} whether the lunge was played
     */
    /**
     * Lightweight wall-clamping helper for `FinisherRunner.dashStrike` (Free package).
     * Stops attacker wind-up/lunge `padRadius` px before any movement-blocking wall
     * (ignoring ethereal walls and open doors). No-op when `canvas.walls` is absent.
     */
    _clampDashToWalls(from, to, padRadius) {
        if (!from || !to)
            return to;
        const dx = to.x - from.x;
        const dy = to.y - from.y;
        const dist = Math.hypot(dx, dy);
        if (!Number.isFinite(dist) || dist < 1e-3)
            return to;
        const ux = dx / dist;
        const uy = dy / dist;
        const pad = Math.max(0, Number(padRadius) || 0);
        const minCos = 0.35;
        const probePad = pad / minCos;
        const probeTo = { x: to.x + ux * probePad, y: to.y + uy * probePad };
        let bestHitDist = Infinity;
        let bestNx = -ux;
        let bestNy = -uy;
        try {
            const walls = globalThis.canvas?.walls?.placeables;
            if (Array.isArray(walls) && walls.length) {
                const lvl = globalThis.canvas?.level ?? null;
                const moveNone = globalThis.CONST?.WALL_MOVEMENT_TYPES?.NONE ?? 0;
                const doorOpen = globalThis.CONST?.WALL_DOOR_STATES?.OPEN ?? 1;
                const rdx = probeTo.x - from.x;
                const rdy = probeTo.y - from.y;
                const probeLen = dist + probePad;
                for (const w of walls) {
                    const doc = w?.document ?? w;
                    if (!doc || doc.disabled)
                        continue;
                    if (doc.move === moveNone || doc.move === 0)
                        continue;
                    if ((Number(doc.door) || 0) > 0 && Number(doc.ds) === doorOpen)
                        continue;
                    if (lvl && typeof doc.includedInLevel === 'function') {
                        try {
                            if (!doc.includedInLevel(lvl))
                                continue;
                        }
                        catch { /* ignore */ }
                    }
                    const c = doc.c;
                    if (!Array.isArray(c) || c.length < 4)
                        continue;
                    const dir = Number(doc.dir) || 0;
                    if (dir === 1 || dir === 2) {
                        const orient = (c[1] - from.y) * (c[2] - from.x) - (c[0] - from.x) * (c[3] - from.y);
                        if (dir === 1 && orient <= 0)
                            continue;
                        if (dir === 2 && orient >= 0)
                            continue;
                    }
                    const ex = c[2] - c[0];
                    const ey = c[3] - c[1];
                    const den = rdx * ey - rdy * ex;
                    if (Math.abs(den) < 1e-9)
                        continue;
                    const t = ((c[0] - from.x) * ey - (c[1] - from.y) * ex) / den;
                    const u = ((c[0] - from.x) * rdy - (c[1] - from.y) * rdx) / den;
                    if (t <= 1e-4 || t > 1 || u < 0 || u > 1)
                        continue;
                    const hd = t * probeLen;
                    if (hd < bestHitDist) {
                        bestHitDist = hd;
                        const eLen = Math.hypot(ex, ey) || 1;
                        let nx = -ey / eLen;
                        let ny = ex / eLen;
                        if (nx * (-ux) + ny * (-uy) < 0) {
                            nx = -nx;
                            ny = -ny;
                        }
                        bestNx = nx;
                        bestNy = ny;
                    }
                }
            }
        }
        catch { /* ignore */ }
        try {
            const backend = globalThis.CONFIG?.Canvas?.polygonBackends?.move;
            if (backend && typeof backend.testCollision === 'function') {
                const lvl = globalThis.canvas?.level ?? null;
                const testOpts = { type: 'move', mode: 'closest' };
                if (lvl)
                    testOpts.level = lvl;
                const hit = backend.testCollision(from, probeTo, testOpts);
                if (hit && Number.isFinite(hit.x) && Number.isFinite(hit.y)) {
                    const hd = Math.hypot(hit.x - from.x, hit.y - from.y);
                    if (hd < bestHitDist)
                        bestHitDist = hd;
                }
            }
        }
        catch { /* ignore */ }
        if (!Number.isFinite(bestHitDist))
            return to;
        const cosInc = Math.max(minCos, Math.abs(ux * bestNx + uy * bestNy));
        if (bestHitDist >= dist && (bestHitDist - dist) * cosInc >= pad - 0.5)
            return to;
        const stopDist = Math.max(0, Math.min(dist, bestHitDist - pad / cosInc));
        return { x: from.x + ux * stopDist, y: from.y + uy * stopDist };
    }
    async dashStrike({ ms = null, duration = null, color = 0xffffff, strength = 8, windupMs = 135, returnMs = 360, arc = 0, jumpHeight = null, returnHop = true, dust = true } = {}) {
        const atk = this.attacker;
        if (!atk || this._stopped || !this.attackerCenter)
            return false;
        const mesh = globalThis.showstopper?.meshAnim;
        const d = this.dirFromAttacker;
        const p = { x: -d.y, y: d.x };
        // strike standoff distance (`stand`) — measured from the victim's VISIBLE body boundary (`this.radius`)
        const rect = _computeSubjectRect(atk, this.baseGrid);
        const ar = Math.max(rect.width, rect.height) / 2;
        const from = { x: this.attackerCenter.x, y: this.attackerCenter.y };
        const wallPad = Math.max(ar * 0.55, this.grid * 0.25);
        const stand = this.radius + ar * 0.25; // strike standoff distance from the victim's center
        const rawTo = { x: this.center.x - d.x * stand, y: this.center.y - d.y * stand };
        const to = this._clampDashToWalls(from, rawTo, wallPad);
        const windupRaw = { x: from.x - d.x * this.grid * 0.2, y: from.y - d.y * this.grid * 0.2 };
        const windupTo = this._clampDashToWalls(from, windupRaw, wallPad);
        const windDx = windupTo.x - from.x;
        const windDy = windupTo.y - from.y;
        const dist = Math.hypot(to.x - from.x, to.y - from.y);
        const effWindupMs = Math.max(60, Number(windupMs) || 135);
        const dashMs = Math.max(95, Number(ms ?? duration) || Math.max(210, Math.min(400, 140 + dist * 0.1)));
        const effReturnMs = Math.max(180, Number(returnMs) || 360);
        const leanSign = d.x >= 0 ? 1 : -1;
        const hopPx = jumpHeight != null
            ? Math.max(0, Number(jumpHeight) || 0)
            : Math.min(26, Math.max(8, dist * 0.08));
        // Validate optional lateral arc midpoint against walls so curved dashes never clip walls
        let arcX = 0;
        let arcY = 0;
        const rawArc = Number(arc) || 0;
        if (Math.abs(rawArc) > 2) {
            const chordMid = { x: (from.x + to.x) * 0.5, y: (from.y + to.y) * 0.5 };
            const candMid = { x: chordMid.x + p.x * rawArc, y: chordMid.y + p.y * rawArc };
            const clampedMid = this._clampDashToWalls(chordMid, candMid, wallPad);
            arcX = clampedMid.x - chordMid.x;
            arcY = clampedMid.y - chordMid.y;
        }
        // Subtle ground launch & brake dust using supported `smoke`/`soft` textures
        const emitFootDust = (pt, backVec, count, scale = 1) => {
            if (!dust || this._stopped)
                return;
            const baseA = Math.atan2(backVec.y, backVec.x);
            this.particles({
                x: pt.x,
                y: pt.y + this.grid * 0.18,
                burst: count,
                texture: 'smoke',
                color: [0xd6d3d1, 0xa8a29e, 0xe7e5e4],
                speed: [this.grid * 0.22 * scale, this.grid * 0.72 * scale],
                angle: [baseA - 0.85, baseA + 0.85],
                drag: 0.9,
                size: [this.grid * 0.16 * scale, this.grid * 0.34 * scale],
                sizeEnd: 1.55,
                life: [220, 420],
                alpha: [0.38, 0],
                zIndex: 18
            });
        };
        // Kinematic lunge wake in the finisher layer: visually bridges the attacker's
        // wind-up and thrust to the victim even across long distances
        const wake = new PIXI.Sprite(ParticleTextures.streak());
        wake.anchor.set(0.5);
        wake.blendMode = ADD_BLEND;
        wake.tint = color;
        wake.rotation = Math.atan2(d.y, d.x) + Math.PI / 2;
        wake.width = this.grid * 0.18;
        wake.height = this.grid * 0.55;
        wake.position.set(from.x, from.y);
        wake.alpha = 0;
        this.layer.addChild(wake);
        this._addTransient(wake);
        this.tween({ k: 0 }, { k: 1 }, {
            duration: effWindupMs + dashMs, ease: Ease.linear,
            onUpdate: k => {
                if (wake.destroyed)
                    return;
                const split = effWindupMs / (effWindupMs + dashMs);
                const wPhase = k < split ? -(k / split) * 0.12 : Ease.inOutCubic((k - split) / Math.max(0.01, 1 - split));
                const clampedP = Math.max(0, wPhase);
                const sinArc = Math.sin(Math.PI * clampedP);
                wake.x = from.x + (to.x - from.x) * clampedP + arcX * sinArc;
                wake.y = from.y + (to.y - from.y) * clampedP + arcY * sinArc - hopPx * sinArc * 0.5;
                this.setLiveAttackerPos(wake.x, wake.y);
                wake.height = this.grid * (0.45 + clampedP * 1.1);
                wake.alpha = Math.sin(k * Math.PI) * 0.55;
            }
        }).then(() => this._removeTransient(wake));
        let returnSettled = false;
        if (!mesh) {
            // mesh-animator unavailable (submodule not loaded) — wait out wind-up + lunge
            // timing and still play the contact flash/shake below
            emitFootDust(from, { x: -d.x, y: -d.y }, 5, 0.9);
            await this.wait(effWindupMs + dashMs);
            if (this._stopped)
                return true;
            emitFootDust(to, d, 6, 1.0);
        }
        else {
            // An interrupted lunge must not leave the token offset: dispose runs an
            // instant reset ONLY if the smooth return did not already settle (or on halt).
            this._addCleanup(() => {
                if (!returnSettled || this._halted) {
                    try {
                        mesh.reset(atk, 0, { local: true }).catch(() => { });
                    }
                    catch { /* empty */ }
                }
            });
            const local = { local: true };
            // 1) Coiled anticipation wind-up away from the victim with crouch squash & back-lean
            await mesh.animate(atk, {
                x: windDx,
                y: windDy,
                scaleX: 0.07,
                scaleY: -0.09,
                angle: -leanSign * 6
            }, { duration: effWindupMs, easing: 'easeOutQuad', ...local });
            if (this._stopped)
                return true;
            emitFootDust(windupTo, { x: -d.x, y: -d.y }, 6, 1.0);
            // 2) Inertial accelerating lunge to the edge of the victim's visible body (wall-clamped)
            // Unwinds wind-up crouch/angle smoothly into forward stretch & lean mid-flight
            await mesh.animate(atk, {
                x: to.x - from.x - windDx,
                y: to.y - from.y - windDy,
                scaleX: -0.07,
                scaleY: 0.09,
                angle: leanSign * 6
            }, {
                duration: dashMs,
                easing: 'easeInOutCubic',
                arcX,
                arcY,
                jumpHeight: hopPx,
                jumpScale: hopPx > 4 ? 0.06 : 0,
                peakScaleX: 0.1,
                peakScaleY: -0.07,
                peakAngle: leanSign * 11,
                ...local
            });
            if (this._stopped)
                return true;
            emitFootDust(to, d, 7, 1.1);
        }
        // impact: contact point at the victim's edge; choreography kill beat follows right after
        const strike = { x: to.x + d.x * stand * 0.45, y: to.y + d.y * stand * 0.45 };
        this.flash({ x: strike.x, y: strike.y, radius: this.grid * 0.9, duration: 200, color, peak: 0.7 });
        this.shake({ duration: 180, strength });
        // brief hit-jolt on the victim: snaps strictly back home at the end of 140ms
        const caps = this._captures ?? [];
        if (caps.length) {
            const joltAmp = this.grid * 0.04;
            await this.tween({ k: 0 }, { k: 1 }, {
                duration: 140, ease: Ease.outQuad,
                onUpdate: (_k, e) => {
                    const s = Math.sin(e * Math.PI) * joltAmp;
                    for (const c of caps) {
                        for (const t of c.tiles) {
                            if (!t.sprite || t.sprite.destroyed)
                                continue;
                            t.sprite.x = t.hx + d.x * s;
                            t.sprite.y = t.hy + d.y * s;
                        }
                    }
                }
            });
            for (const c of caps) {
                for (const t of c.tiles) {
                    if (!t.sprite || t.sprite.destroyed)
                        continue;
                    t.sprite.x = t.hx;
                    t.sprite.y = t.hy;
                }
            }
        }
        else {
            await this.wait(140);
        }
        if (this._stopped)
            return true;
        // 3) Smooth inertial back-hop return home (unawaited so kill beat starts immediately
        // while the attacker hops/glides back naturally; never snaps!)
        if (mesh) {
            this._liveAttackerPos = null;
            const retHop = returnHop ? Math.min(34, Math.max(12, dist * 0.14)) : 0;
            void mesh.reset(atk, effReturnMs, {
                easing: 'easeInOutCubic',
                jumpHeight: retHop,
                jumpScale: retHop > 0 ? 0.07 : 0,
                peakAngle: -leanSign * 6,
                local: true
            }).finally(() => {
                returnSettled = true;
            }).catch(() => { });
        }
        return true;
    }
    /* --------------------------------- loop --------------------------------- */
    _raceStop(promise) {
        if (this._stopped)
            return Promise.resolve();
        return Promise.race([promise, this._stopPromise]);
    }
    /**
     * Run choreography: `await fn(this)`; fade out any remaining static token rings;
     * wait for lingering particles to burn out (up to 2.5s); and complete the CanvasEffect.
     */
    async run(fn) {
        const watchdog = setTimeout(() => {
            console.warn(`showstopper | Finisher ${this.effectId} watchdog: forced stop`);
            this.fx.stop();
        }, 25000);
        try {
            const playTask = Promise.resolve()
                .then(() => fn(this))
                .catch(e => {
                console.error(`showstopper | Finisher ${this.effectId} choreography failed`, e);
            });
            await this._raceStop(playTask);
            if (this._stopped)
                return;
            // If the ring stood as a static "arena" throughout the finisher, fade it out
            // gently at the end (on forced stop / canvas teardown, disposers destroy it anyway).
            // `ringTile.hold` — do NOT fade the ring: after the finisher the token remains
            // as a live "ring-only" marker, so the clone swaps seamlessly to the real token
            // in _dispose (visibility restore + clone destruction in one synchronous pass).
            // FADE THE ENTIRE CLONE CONTAINER, not just ringTile.sprite: once upgraded, a
            // ring's body is a CONTAINER (upgradeCloneBody), so fading the old sprite missed
            // it (already swapped/destroyed) and 183-223k pixels popped to zero in 1 frame
            // on singularity/smite.
            // `cap.hold` — choreography keeps the body VISIBLE right up until _dispose
            // (piercing: fallen corpse swaps seamlessly to the rotated real token), so the
            // generic container fade skips it.
            for (const cap of this._captures ?? []) {
                if (!cap.container || cap.container.destroyed)
                    continue;
                if (cap.hold || cap.ringTile?.hold) {
                    // IN PREVIEW MODE (menu dry-run) the real token was NOT mutated (not made
                    // ringOnly/frozen/rotated), so an instant swap in _dispose would cause a
                    // 1-frame jump back to the live portrait. Smoothly crossfade the intact
                    // silhouette over the fading clone across 360ms for a seamless handoff.
                    if (this.options?.preview && !this._stopped) {
                        const fadeFull = !!cap.hold;
                        if (fadeFull && this._composite?.tex && !this.layer.destroyed) {
                            const reform = new PIXI.Sprite(this._composite.tex);
                            reform.anchor.set(0.5);
                            reform.position.set(this._composite.rect.x + this._composite.rect.width / 2, this._composite.rect.y + this._composite.rect.height / 2);
                            reform.width = this._composite.rect.width;
                            reform.height = this._composite.rect.height;
                            reform.alpha = 0;
                            this.layer.addChild(reform);
                            this._addTransient(reform);
                            const startA = cap.container.alpha;
                            await this.tween({ k: 0 }, { k: 1 }, {
                                duration: 360, ease: Ease.inOutQuad,
                                onUpdate: (_k, e) => {
                                    if (!reform.destroyed)
                                        reform.alpha = e;
                                    if (!cap.container.destroyed)
                                        cap.container.alpha = startA * (1 - e);
                                }
                            });
                            this._removeTransient(reform);
                        }
                        else {
                            let ringReform = null;
                            if (fadeFull) {
                                try {
                                    ringReform = buildCloneBody(this.token.document, this.baseGrid);
                                    if (ringReform) {
                                        ringReform.position.set(this.center.x, this.center.y);
                                        if (ringReform._subjectSprite) {
                                            ringReform._subjectSprite.renderable = false;
                                            ringReform._subjectSprite.visible = false;
                                        }
                                        ringReform.alpha = 0;
                                        this.layer.addChild(ringReform);
                                        this._addTransient(ringReform);
                                    }
                                }
                                catch {
                                    ringReform = null;
                                }
                            }
                            const reform = cap.ghost({ tint: 0xffffff, alpha: 0, blend: 'normal' });
                            const startA = cap.container.alpha;
                            await this.tween({ k: 0 }, { k: 1 }, {
                                duration: 360, ease: Ease.inOutQuad,
                                onUpdate: (_k, e) => {
                                    if (ringReform && !ringReform.destroyed)
                                        ringReform.alpha = e;
                                    if (reform && !reform.destroyed)
                                        reform.alpha = e;
                                    if (fadeFull && !cap.container.destroyed)
                                        cap.container.alpha = startA * (1 - e);
                                }
                            });
                            if (ringReform)
                                this._removeTransient(ringReform);
                            if (reform)
                                this._removeTransient(reform);
                        }
                    }
                    continue;
                }
                // Skip empty 450ms fade when all visible renderable leaves (even inside nested containers) are gone
                const hasVisibleLeaf = (node) => {
                    if (!node || node.destroyed || node.visible === false || node.renderable === false)
                        return false;
                    if ((node.alpha ?? 1) <= 0.01)
                        return false;
                    const isLeaf = Boolean(node.texture || typeof node.clear === 'function' || typeof node.text === 'string');
                    if (isLeaf)
                        return true;
                    return (node.children ?? []).some(hasVisibleLeaf);
                };
                const hasVisibleChild = cap.container.visible !== false
                    && cap.container.alpha > 0.01
                    && (cap.container.children ?? []).some(hasVisibleLeaf);
                if (!hasVisibleChild) {
                    cap.container.alpha = 0;
                    continue;
                }
                const st = { a: cap.container.alpha };
                await this.tween(st, { a: 0 }, {
                    duration: 300, ease: Ease.outQuad,
                    onUpdate: () => { if (!cap.container.destroyed)
                        cap.container.alpha = st.a; }
                });
            }
            // Seamless aftermath handoff when the ring was baked into the token (`_composite`) and
            // destroyed together with the body: smoothly materialize the persistent ring-only marker
            // (when keeping the token on scene) or gently restore the token in preview mode before `_dispose`.
            const anyCapHeld = (this._captures ?? []).some(c => c?.hold || c?.ringTile?.hold);
            if (!this._stopped && !anyCapHeld && this._composite) {
                const isNowRingOnly = this.token?.document?.ring?.subject?.texture === RING_ONLY_ART_PATH;
                if (!this.options?.preview && !this.options?.removeAfter && this.options?.hideAfter === false && !this.token?.document?.hidden && isNowRingOnly && isRingToken(this.token?.document)) {
                    try {
                        let marker = await this._raceStop(upgradeCloneBody(this.token.document, this.baseGrid).catch(() => null));
                        if (this._stopped)
                            marker = null;
                        if (!marker && !this._stopped)
                            marker = buildCloneBody(this.token.document, this.baseGrid);
                        if (marker && !this._stopped && !this.layer.destroyed) {
                            marker.position.set(this.center.x, this.center.y);
                            if (marker._subjectSprite) {
                                marker._subjectSprite.renderable = false;
                                marker._subjectSprite.visible = false;
                            }
                            marker.alpha = 0;
                            this.layer.addChild(marker);
                            await this.tween(marker, { alpha: 1 }, { duration: 280, ease: Ease.outCubic });
                        }
                    }
                    catch { /* seamless marker fade-in optional */ }
                }
                else if (this.options?.preview && this._composite.tex && !this.layer.destroyed) {
                    try {
                        const reform = new PIXI.Sprite(this._composite.tex);
                        reform.anchor.set(0.5);
                        reform.position.set(this._composite.rect.x + this._composite.rect.width / 2, this._composite.rect.y + this._composite.rect.height / 2);
                        reform.width = this._composite.rect.width;
                        reform.height = this._composite.rect.height;
                        reform.alpha = 0;
                        this.layer.addChild(reform);
                        await this.tween(reform, { alpha: 1 }, { duration: 260, ease: Ease.inOutQuad });
                    }
                    catch { /* preview reform optional */ }
                }
            }
            // Choreography & handoff are done: release camera, letterbox bars, vignette & UI
            // immediately so the player is never trapped waiting for lingering smoke/embers to fade.
            this._releaseAtmosphere();
            this._releaseCamera();
            for (const s of this._systems) {
                try {
                    s.stop();
                }
                catch { /* noop */ }
            }
            const maxTailMs = anyCapHeld ? 240 : 650;
            const t0 = this.clock;
            while (!this._stopped && this.clock - t0 < maxTailMs) {
                const hasVisibleTransient = [...this._transients].some(t => t && !t.destroyed && t.parent && t.visible !== false && (t.alpha ?? 1) > 0.04);
                const hasLiveParticles = !anyCapHeld && [...this._systems].some(s => s.activeCount > 0);
                if (!hasVisibleTransient && !hasLiveParticles)
                    break;
                await this.wait(80);
            }
        }
        finally {
            clearTimeout(watchdog);
        }
        if (!this._stopped)
            this.fx.complete();
    }
    /* ----------------------- internal registry (shared) ----------------------- */
    _addSystem(sys) { this._systems.add(sys); }
    _addTransient(node) { this._transients.add(node); }
    _removeTransient(node) {
        this._transients.delete(node);
        if (node?.destroyed)
            return;
        try {
            node.destroy({ children: true });
        }
        catch {
            try {
                node.removeFromParent();
            }
            catch { /* empty */ }
        }
    }
    _addTickerFn(fn) {
        // Forward `dms`: bolts() runs on REAL ticker milliseconds — without passing
        // the argument, the wrapper called fn() and its default `16` burned through
        // `life` ~2.4x too fast at 144 Hz
        const wrapped = (dms) => { if (!this._stopped)
            fn(dms); };
        this._tickerFns.add(wrapped);
        return wrapped;
    }
    _removeTickerFn(wrapped) { this._tickerFns.delete(wrapped); }
    _addRawTickerFn(fn) {
        const wrapped = (rawDms) => { if (!this._stopped)
            fn(rawDms); };
        this._rawTickerFns.add(wrapped);
        return wrapped;
    }
    _removeRawTickerFn(wrapped) { this._rawTickerFns.delete(wrapped); }
    _addCleanup(fn) { this._cleanups.push(fn); }
    /* ----------------------- token hiding ----------------------- */
    /**
     * Hide visual parts of the token during the finisher: the placeable itself,
     * mesh (body), border, bars, tooltip, and orbiting dynamic item sprites.
     *
     * THE MASTER SWITCH is the PLACEABLE's `renderable`: in v14 `Token._refreshVisibility`
     * reads it (`mesh.visible = this.visible && this.renderable`), and the placeable
     * subtree (`border/bars/effects/voidMesh/detectionFilterMesh`) stops rendering —
     * including paths that bypass mesh flags (detection renders the mesh directly
     * via `mesh.render()`). NOTE: `token.ring` in v14 is not a display object (the
     * mesh renders the ring via ring UVs), but we mute it as well in case another
     * version represents it as a mesh.
     *
     * Hide ownership is tracked in the shared registry (`_hiddenTokens`): the first
     * runner records the original state, overlapping runners merely attach, and
     * visuals are restored once the LAST owner exits. Core can reset `mesh.visible`
     * when recalculating visibility, so `renderable` is muted alongside it.
     */
    _hideTokenVisuals(token = this.token) {
        if (this._isSandbox)
            return;
        const id = token?.id;
        if (!id)
            return;
        if (this._hiddenTokensById.has(id))
            return; // already hidden by this runner
        let entry = _hiddenTokens.get(id);
        // Recover original visibility from a stale entry: if pruning dead owners
        // empties the entry, its `parts` list is the ONLY record of the PRE-hidden
        // state (the token is currently hidden by a previous runner). Re-recording
        // from scratch would snapshot the hidden state as the "original", causing
        // the last runner to "restore" the token permanently hidden.
        let orphanParts = null;
        if (entry) {
            // prune disposed owners (e.g. token deleted with keepHidden — restore was
            // never called, leaving a stale claim in the registry)
            for (const r of entry.owners) {
                if (r._disposed)
                    entry.owners.delete(r);
            }
            if (!entry.owners.size) {
                orphanParts = entry.parts;
                _hiddenTokens.delete(id);
                entry = null;
            }
        }
        if (!entry) {
            const parts = orphanParts ?? [];
            const record = (obj) => {
                if (!obj)
                    return;
                parts.push({ obj, visible: obj.visible, renderable: obj.renderable });
                try {
                    obj.visible = false;
                    obj.renderable = false;
                }
                catch { /* stub object with read-only properties */ }
            };
            if (!orphanParts) {
                record(token);
                record(token?.mesh);
                record(token?.ring);
                record(token?.border);
                record(token?.bars);
                record(token?.tooltip);
                try {
                    const items = globalThis.showstopper?.dynamicItems?.manager?._displays?.get?.(id);
                    if (items) {
                        for (const d of items.values()) {
                            record(d?._sprite);
                            record(d?._glowSprite);
                        }
                    }
                }
                catch { /* dynamic items not initialized */ }
            }
            entry = { parts, owners: new Set() };
            _hiddenTokens.set(id, entry);
        }
        entry.owners.add(this);
        this._hiddenTokensById.set(id, token);
        if (is3DCanvasActive())
            setToken3DVisible(id, false);
        console.info(`showstopper | finisher ${this.effectId}: hide token ${id} (${entry.parts.length} parts)`);
    }
    /**
     * Restore visual parts of the token once the last owner leaves the registry
     * (see `_hideTokenVisuals`). Skipped while `keepHidden` is set: the token is
     * awaiting deletion; if deletion fails, the failure path clears `_keepHidden`
     * and invokes restoration explicitly — so the registry claim stays intact
     * until then. `force` bypasses `keepHidden` (restoring an attacker after a
     * lunge, since the attacker is never deleted).
     */
    _restoreTokenVisuals(token = this.token, { force = false } = {}) {
        if (this._isSandbox)
            return;
        if (this._keepHidden && !force)
            return;
        const id = token?.id;
        this._hiddenTokensById.delete(id);
        const entry = id ? _hiddenTokens.get(id) : null;
        if (!entry || !entry.owners.delete(this))
            return;
        if (entry.owners.size > 0)
            return; // another runner is still animating this token
        _hiddenTokens.delete(id);
        for (const p of entry.parts) {
            try {
                if ('renderable' in p.obj)
                    p.obj.renderable = p.renderable;
                if ('visible' in p.obj)
                    p.obj.visible = p.visible;
            }
            catch { /* empty */ }
        }
        if (is3DCanvasActive()) {
            try {
                setToken3DVisible(id, true);
            }
            catch { /* noop */ }
        }
        console.info(`showstopper | finisher ${this.effectId}: restore token ${id}`);
    }
    /**
     * Per-frame hidden enforcement: while the runner is active, core (visibility
     * refreshes, document updates, mesh recreation) and third-party modules may
     * flip `visible`/`renderable` back on — every tick we re-mute the LIVE objects
     * (`token.mesh`, etc., rather than stale references from before mesh recreation).
     * Applies to ALL tokens owned by this runner: victim and attacker. If the
     * registry entry was cleared by an emergency reveal (`_clearHiddenEntry`),
     * yield immediately and stop hiding.
     */
    _enforceHidden() {
        if (this._isSandbox || !this._hiddenTokensById.size)
            return;
        // reuse scratch array: runs EVERY frame, so per-token array literals were
        // steady GC churn
        const parts = _enforceScratch;
        for (const [id, t] of this._hiddenTokensById) {
            if (!id || !_hiddenTokens.has(id))
                continue;
            parts.length = 0;
            parts.push(t, t?.mesh, t?.ring, t?.border, t?.bars, t?.tooltip);
            for (let pi = 0; pi < parts.length; pi++) {
                const part = parts[pi];
                if (!part)
                    continue;
                try {
                    if (part.visible !== false)
                        part.visible = false;
                    if (part.renderable !== false)
                        part.renderable = false;
                }
                catch { /* empty */ }
            }
            if (is3DCanvasActive())
                setToken3DVisible(id, false);
            try {
                const items = globalThis.showstopper?.dynamicItems?.manager?._displays?.get?.(id);
                if (items) {
                    for (const d of items.values()) {
                        parts.length = 0;
                        parts.push(d?._sprite, d?._glowSprite);
                        for (let si = 0; si < parts.length; si++) {
                            const s = parts[si];
                            if (!s)
                                continue;
                            try {
                                if (s.visible !== false)
                                    s.visible = false;
                                if (s.renderable !== false)
                                    s.renderable = false;
                            }
                            catch { /* empty */ }
                        }
                    }
                }
            }
            catch { /* dynamic items not initialized */ }
        }
    }
    /**
     * Drop a hidden-token entry WITHOUT restoring visuals: used when a token has
     * been deleted (`keepHidden`) or forcibly revealed. Disposed owners are pruned;
     * live owners whose animation is still running retain the entry.
     */
    static _dropHiddenEntry(id) {
        const entry = _hiddenTokens.get(id);
        if (!entry)
            return;
        for (const r of entry.owners) {
            if (r._disposed)
                entry.owners.delete(r);
        }
        if (!entry.owners.size)
            _hiddenTokens.delete(id);
    }
    /**
     * Unconditionally clear an entry during an emergency reveal (`finisher:showToken`):
     * removes live owners too — restoration is unnecessary since visibility was just
     * forced on directly, and per-frame enforcement must stand down.
     */
    static _clearHiddenEntry(id) {
        const entry = _hiddenTokens.get(id);
        if (!entry)
            return;
        entry.owners.clear();
        _hiddenTokens.delete(id);
    }
    /**
     * Whether a hidden-token entry is orphaned: the entry still exists, but NO
     * LIVE owners remain (all runners were disposed without restoration ever firing).
     * Happens to a `keepHidden` victim when the GM client disconnects before deleting
     * the token — see the safety timeout in `FinisherEffect._runFinisher`.
     */
    static _hiddenEntryStuck(id) {
        const entry = _hiddenTokens.get(id);
        if (!entry)
            return false;
        for (const r of entry.owners)
            if (!r._disposed)
                return false; // live runner still owns it — leave alone
        return true;
    }
    _removeDom(div) {
        if (!div)
            return;
        const timer = this._domTimers?.get?.(div);
        if (timer) {
            clearTimeout(timer);
            this._domTimers.delete(div);
        }
        const i = this._domNodes.indexOf(div);
        if (i >= 0)
            this._domNodes.splice(i, 1);
        try {
            div.remove?.();
        }
        catch { /* noop */ }
    }
    _tick(ticker) {
        if (this._stopped)
            return;
        const rawDms = Math.min(100, ticker?.deltaMS ?? canvas.app.ticker.deltaMS);
        // keep hidden tokens muted throughout the animation despite external refreshes
        this._enforceHidden();
        // Active hitstop: freeze/slow simulation clock while vibrating target on a smooth time phase.
        // Updated BEFORE _rawTickerFns so impactFrame reads the live hitstop offset in the same frame.
        // After hitstop completes, _timeRamp smoothly accelerates timeScale back to 1.0 (bullet-time release).
        let dms = rawDms;
        const hs = this._hitstop;
        if (hs) {
            hs.elapsed += rawDms;
            hs.frame++;
            dms = rawDms * hs.timeScale;
            if (hs.elapsed >= hs.duration) {
                this._finishHitstop();
            }
            else if (hs.jitter > 0 && !isPhotosensitiveMode()) {
                const decay = 1 - (hs.elapsed / hs.duration) * 0.45;
                const amp = hs.jitter * decay;
                // Time-based dual-frequency vibration (30 Hz primary along strike axis, ~20 Hz perpendicular):
                // full-amplitude at 60 Hz without Nyquist beating and silky across 120 / 144 / 240 Hz displays.
                const mainWave = Math.cos(hs.elapsed * 0.1885);
                const perpWave = Math.sin(hs.elapsed * 0.125 + 0.65) * 0.45;
                this._applyHitstopOffset(hs, (hs.dx * mainWave + hs.px * perpWave) * amp, (hs.dy * mainWave + hs.py * perpWave) * amp);
            }
        }
        else if (this._timeRamp) {
            const tr = this._timeRamp;
            tr.elapsed += rawDms;
            if (tr.elapsed >= tr.duration) {
                this._timeRamp = null;
            }
            else {
                const p = tr.elapsed / tr.duration;
                dms = rawDms * (tr.from + (1 - tr.from) * Ease.inOutQuad(p));
            }
        }
        // Real-time callbacks (e.g., impact frames) advance on unscaled deltaMS even during hitstop
        if (this._rawTickerFns.size) {
            for (const fn of [...this._rawTickerFns]) {
                try {
                    fn(rawDms);
                }
                catch (e) {
                    console.error('showstopper | finisher raw ticker fn failed', e);
                }
            }
        }
        this.clock += dms;
        // timers (iterate Set directly: deleting the current/visited element is safe,
        // and resolve defers continuations to microtasks — cloning to an array every
        // frame was pure GC churn)
        for (const timer of this._timers) {
            if (!timer.done && this.clock >= timer.due) {
                timer.done = true;
                this._timers.delete(timer);
                timer.resolve();
            }
        }
        // tweens (tweens added inside `onUpdate` are visited later in this pass, where
        // `local < 0` defers them to the next tick)
        for (const tw of this._tweens) {
            if (tw.fired)
                continue;
            const local = this.clock - tw.start;
            if (local < 0)
                continue;
            const k = tw.duration <= 0 ? 1 : Math.min(1, local / tw.duration);
            const e = tw.ease(k);
            try {
                for (const [key, seg] of tw.entries) {
                    if (key === 'tint') {
                        // non-numeric from/to collapses lerpColor to black — skip writing,
                        // matching how the numeric branch skips NaN (see warning in tween())
                        if (Number.isFinite(seg.from) && Number.isFinite(seg.to)) {
                            tw.target.tint = lerpColor(seg.from, seg.to, e);
                        }
                    }
                    else {
                        const v = seg.from + (seg.to - seg.from) * e;
                        // NaN guard: a non-numeric from/to (missing property on target) must
                        // not poison a sprite coordinate with NaN — PIXI stops rendering such
                        // sprites and the token "vanishes". Simply skip applying that property.
                        if (Number.isFinite(v))
                            tw.target[key] = v;
                    }
                }
                if (tw.onUpdate)
                    tw.onUpdate(k, e);
            }
            catch (err) {
                // Tween target was destroyed mid-flight (e.g. ring placeholder swapped
                // for real art during async upgrade in TokenCapture — writing x/y on a
                // destroyed object throws). Drop the dead tween and resolve its promise
                // so it does not throw EVERY frame and stall the rest of `_tick`.
                console.debug(`showstopper | finisher tween dropped (target destroyed): ${err?.message ?? err}`);
                tw.fired = true;
                this._tweens.delete(tw);
                tw.resolve();
                continue;
            }
            if (k >= 1) {
                tw.fired = true;
                this._tweens.delete(tw);
                tw.resolve();
            }
        }
        // particles; an error in one system must not crash the ticker — same guard
        // as `_tickerFns` below (an uncaught throw would bubble into rAF and kill rendering)
        for (const sys of this._systems) {
            try {
                sys._update(dms);
            }
            catch (e) {
                console.error('showstopper | finisher particle system failed', e);
            }
        }
        // camera shake (paused cleanly during active hitstop so the frozen impact frame stays locked)
        const sh = this._shake;
        if (sh) {
            if (this._hitstop) {
                if (sh.lastX !== 0 || sh.lastY !== 0)
                    this._applyShakeOffset(0, 0);
            }
            else {
                sh.t += dms;
                if (sh.t >= sh.duration) {
                    this._applyShakeOffset(0, 0);
                    this._shake = null;
                }
                else {
                    sh.stepT += rawDms;
                    while (sh.stepT >= sh.stepMs) {
                        sh.stepT -= sh.stepMs;
                        sh.fromX = sh.toX;
                        sh.fromY = sh.toY;
                        sh.angle += Math.PI + (Math.random() - 0.5) * (Math.PI * 0.68);
                        const mag = 0.65 + Math.random() * 0.35;
                        sh.toX = Math.cos(sh.angle) * mag;
                        sh.toY = Math.sin(sh.angle) * mag;
                    }
                    const u = Math.min(1, sh.stepT / sh.stepMs);
                    const s = u * u * (3 - 2 * u);
                    const linDecay = Math.max(0, 1 - sh.t / sh.duration);
                    const decay = linDecay * linDecay;
                    const amp = sh.strength * decay;
                    this._applyShakeOffset((sh.fromX + (sh.toX - sh.fromX) * s) * amp, (sh.fromY + (sh.toY - sh.fromY) * s) * amp);
                }
            }
        }
        // custom ticker callbacks (bolts, etc.); one failure must not bring down
        // Foundry's entire ticker
        for (const fn of this._tickerFns) {
            try {
                fn(dms);
            }
            catch (e) {
                console.error('showstopper | finisher ticker fn failed', e);
            }
        }
    }
    /** Soft stop: resolve pending timers/tweens, silence active audio, restore camera/tokens, and detach ticker. */
    _halt() {
        if (this._stopped && this._disposed)
            return;
        this._stopped = true;
        this._halted = true;
        this._resolveStop?.();
        if (!this._isSandbox) {
            try {
                stopAllFinisherSounds();
            }
            catch { /* noop */ }
        }
        this._timeRamp = null;
        if (this._hitstop) {
            try {
                this._finishHitstop();
            }
            catch {
                this._hitstop = null;
            }
        }
        if (this._impactFrame) {
            try {
                this._finishImpactFrame();
            }
            catch {
                this._impactFrame = null;
            }
        }
        for (const t of this._timers) {
            t.done = true;
            try {
                t.resolve();
            }
            catch { /* noop */ }
        }
        this._timers.clear();
        for (const tw of this._tweens) {
            tw.fired = true;
            try {
                tw.resolve();
            }
            catch { /* noop */ }
        }
        this._tweens.clear();
        this._dispose();
    }
    _dispose() {
        if (this._disposed || this._disposing)
            return;
        this._disposing = true;
        this._stopped = true;
        this._resolveStop?.();
        this._timeRamp = null;
        try {
            if (this._hitstop) {
                try {
                    this._finishHitstop();
                }
                catch {
                    this._hitstop = null;
                }
            }
            if (this._impactFrame) {
                try {
                    this._finishImpactFrame();
                }
                catch {
                    this._impactFrame = null;
                }
            }
            // Resolve any pending waits/tweens (e.g. fire-and-forget focusShift/zoomCamera whose holdMs outlived play())
            for (const t of this._timers) {
                t.done = true;
                try {
                    t.resolve();
                }
                catch { /* noop */ }
            }
            this._timers.clear();
            for (const tw of this._tweens) {
                tw.fired = true;
                try {
                    tw.resolve();
                }
                catch { /* noop */ }
            }
            this._tweens.clear();
            this._rawTickerFns.clear();
            if (this._tickFn) {
                try {
                    canvas?.app?.ticker?.remove(this._tickFn);
                }
                catch { /* empty */ }
            }
            // restore all tokens hidden by this runner: victim respects keepHidden,
            // while any other token (attacker after lunge) is force-restored
            for (const [id, tk] of [...this._hiddenTokensById]) {
                try {
                    this._restoreTokenVisuals(tk, { force: id !== this.token?.id });
                }
                catch { /* noop */ }
            }
            for (const fn of this._cleanups) {
                try {
                    fn();
                }
                catch (e) {
                    console.error('showstopper | finisher cleanup failed', e);
                }
            }
            this._cleanups = [];
            for (const timer of this._domTimers.values()) {
                try {
                    clearTimeout(timer);
                }
                catch { /* noop */ }
            }
            this._domTimers.clear();
            for (const div of [...this._domNodes]) {
                try {
                    div.remove?.();
                }
                catch { /* noop */ }
            }
            this._domNodes = [];
            for (const sys of [...this._systems]) {
                try {
                    sys._destroy();
                }
                catch { /* empty */ }
            }
            this._systems.clear();
            for (const node of [...this._transients]) {
                try {
                    node.destroy({ children: true });
                }
                catch {
                    try {
                        node.removeFromParent();
                    }
                    catch { /* empty */ }
                }
            }
            this._transients.clear();
            try {
                if (this.uiLayer && !this.uiLayer.destroyed) {
                    this.uiLayer.visible = false;
                    this.uiLayer.renderable = false;
                    try {
                        this.uiLayer.parent?.removeChild?.(this.uiLayer);
                    }
                    catch { /* noop */ }
                    try {
                        this.uiLayer.removeFromParent?.();
                    }
                    catch { /* noop */ }
                    this.uiLayer.destroy({ children: true });
                }
            }
            catch { /* empty */ }
            try {
                if (this.layer && !this.layer.destroyed) {
                    this.layer.visible = false;
                    this.layer.renderable = false;
                    try {
                        this.layer.parent?.removeChild?.(this.layer);
                    }
                    catch { /* noop */ }
                    try {
                        this.layer.removeFromParent?.();
                    }
                    catch { /* noop */ }
                    this.layer.destroy({ children: true });
                }
            }
            catch { /* scene may already be torn down */ }
            // pre-mirrored capture sources (texture.scaleX/Y < 0): destroy base textures
            // after child tile sprites have been destroyed
            for (const cap of this._captures ?? []) {
                try {
                    cap.destroy?.();
                }
                catch { /* empty */ }
            }
            if (this._composite) {
                if (this._ownsComposite !== false) {
                    try {
                        this._composite.tex?.destroy?.(true);
                    }
                    catch { /* empty */ }
                }
                this._composite = null;
            }
            // clear any residual shake offset BEFORE releasing camera claims
            if (this._shake) {
                try {
                    this._applyShakeOffset(0, 0);
                }
                catch { /* noop */ }
                this._shake = null;
            }
            this._liveAttackerPos = null;
            this._liveVictimPos = null;
            if (!this._isSandbox) {
                try {
                    _cinemaCam.clearRunner(this, { dropImpulses: this._halted });
                }
                catch { /* noop */ }
                _liveRunners.delete(this);
                // release cinema atmosphere (vignette + letterbox bars) & camera via independent refcounts
                try {
                    this._releaseAtmosphere();
                }
                catch { /* noop */ }
                try {
                    this._releaseCamera();
                }
                catch { /* noop */ }
            }
        }
        finally {
            this._disposed = true;
            this._disposing = false;
        }
    }
}
