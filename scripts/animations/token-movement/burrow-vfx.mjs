/**
 * Pooled earth clods & dust particle VFX for underground `burrow` token movement.
 * Respects global & per-token time dilation (`getRawDeltaMS` / `isTokenTimeIgnored`).
 */
import { getRawDeltaMS, isTokenTimeIgnored } from '../../core/time-dilation.mjs';
import { getViewedLevelBaseElevation } from './perspective.mjs';
const BURROW_PARTICLE_CAP = 120;
const BURROW_CLOD_TINTS = [0x6b4c35, 0x543a27, 0x7d5d43, 0x463122, 0x8a6f55];
const BURROW_DUST_TINTS = [0x9a846c, 0x867058, 0x76624d];
let _burrowVfxLayer = null;
let _burrowClodTex = null;
let _burrowDustTex = null;
let _burrowTickerAttached = false;
let _burrowAttachedTicker = null;
const _burrowParticles = [];
const _burrowSpritePool = [];
function _getTicker() {
    return globalThis.canvas?.app?.ticker ?? globalThis.PIXI?.Ticker?.shared ?? null;
}
function _ensureBurrowTextures() {
    if (_burrowClodTex && _burrowDustTex)
        return true;
    if (typeof document === 'undefined' || typeof PIXI === 'undefined' || typeof PIXI.Texture?.from !== 'function')
        return false;
    try {
        if (!_burrowClodTex) {
            const s = 24;
            const cv = document.createElement('canvas');
            cv.width = s;
            cv.height = s;
            const ctx = cv.getContext?.('2d');
            if (!ctx)
                return false;
            ctx.beginPath();
            ctx.moveTo(6, 4);
            ctx.lineTo(17, 3);
            ctx.lineTo(21, 10);
            ctx.lineTo(18, 19);
            ctx.lineTo(9, 21);
            ctx.lineTo(3, 14);
            ctx.closePath();
            const g = ctx.createLinearGradient(4, 3, 20, 21);
            g.addColorStop(0.0, 'rgba(255, 255, 255, 1.0)');
            g.addColorStop(0.55, 'rgba(218, 212, 204, 1.0)');
            g.addColorStop(1.0, 'rgba(130, 122, 114, 1.0)');
            ctx.fillStyle = g;
            ctx.fill();
            _burrowClodTex = PIXI.Texture.from(cv);
        }
        if (!_burrowDustTex) {
            const s = 48;
            const cv = document.createElement('canvas');
            cv.width = s;
            cv.height = s;
            const ctx = cv.getContext?.('2d');
            if (!ctx)
                return false;
            const r = s * 0.5;
            const grad = ctx.createRadialGradient(r, r, r * 0.1, r, r, r);
            grad.addColorStop(0.0, 'rgba(255, 255, 255, 0.72)');
            grad.addColorStop(0.5, 'rgba(245, 240, 232, 0.36)');
            grad.addColorStop(1.0, 'rgba(240, 234, 224, 0.0)');
            ctx.fillStyle = grad;
            ctx.fillRect(0, 0, s, s);
            _burrowDustTex = PIXI.Texture.from(cv);
        }
        return Boolean(_burrowClodTex && _burrowDustTex);
    }
    catch {
        return false;
    }
}
function _ensureBurrowLayer(elevation) {
    const cv = globalThis.canvas;
    const P = globalThis.PIXI;
    if (!cv?.primary || !P?.Container || !P?.Sprite)
        return false;
    if (!_ensureBurrowTextures())
        return false;
    const elev = Number.isFinite(elevation) ? elevation : getViewedLevelBaseElevation();
    if (!_burrowVfxLayer || _burrowVfxLayer.destroyed || _burrowVfxLayer.parent !== cv.primary) {
        _burrowVfxLayer = new P.Container();
        _burrowVfxLayer.name = 'showstopper.burrowDebris';
        _burrowVfxLayer.eventMode = 'none';
        _burrowVfxLayer.interactiveChildren = false;
        try {
            const layers = globalThis.foundry?.canvas?.groups?.PrimaryCanvasGroup?.SORT_LAYERS;
            _burrowVfxLayer.sortLayer = layers ? layers.TOKENS + 1 : 800;
        }
        catch {
            _burrowVfxLayer.sortLayer = 800;
        }
        _burrowVfxLayer.elevation = elev;
        _burrowVfxLayer.sort = 9999;
        cv.primary.addChild(_burrowVfxLayer);
        cv.primary.sortDirty = true;
    }
    else if (_burrowVfxLayer.elevation !== elev) {
        _burrowVfxLayer.elevation = elev;
        cv.primary.sortDirty = true;
    }
    return true;
}
function _tickBurrowParticles() {
    const ticker = _getTicker();
    if (!ticker || !_burrowParticles.length) {
        if (_burrowTickerAttached) {
            try {
                (_burrowAttachedTicker ?? ticker)?.remove?.(_tickBurrowParticles);
            }
            catch { /* ignore */ }
            _burrowTickerAttached = false;
            _burrowAttachedTicker = null;
        }
        return;
    }
    const scaledDtSec = Math.min(0.05, Math.max(0, (Number(ticker.deltaMS) || 0) * 0.001));
    const rawDtSec = Math.min(0.05, Math.max(0, getRawDeltaMS(16.67) * 0.001));
    for (let i = _burrowParticles.length - 1; i >= 0; i--) {
        const p = _burrowParticles[i];
        const dtSec = p.tokenId && isTokenTimeIgnored(p.tokenId) ? rawDtSec : scaledDtSec;
        if (dtSec <= 0)
            continue;
        p.age += dtSec;
        if (p.age >= p.life || !p.sprite || p.sprite.destroyed) {
            // Swap-remove from active array: O(1) without shifting
            const last = _burrowParticles.length - 1;
            if (i !== last)
                _burrowParticles[i] = _burrowParticles[last];
            _burrowParticles.pop();
            if (p.sprite) {
                p.sprite.parent?.removeChild?.(p.sprite);
                if (!p.sprite.destroyed)
                    _burrowSpritePool.push(p.sprite);
            }
            continue;
        }
        const t = p.age / p.life;
        if (p.kind === 'clod') {
            const drag = Math.exp(-3.2 * dtSec);
            p.vx *= drag;
            p.vy *= drag;
            p.x += p.vx * dtSec;
            p.y += p.vy * dtSec;
            p.vz -= p.grav * dtSec;
            p.z = Math.max(0, p.z + p.vz * dtSec);
            if (p.z === 0 && p.vz < 0) {
                p.vz *= -0.25;
                p.vx *= 0.55;
                p.vy *= 0.55;
            }
            p.sprite.position.set(p.x, p.y - p.z);
            p.sprite.rotation += p.rotSpeed * dtSec;
            const sc = p.baseScale * (1 - 0.35 * t * t);
            p.sprite.scale.set(sc, sc);
            p.sprite.alpha = p.peakAlpha * (t < 0.12 ? (t / 0.12) : (t > 0.65 ? (1 - (t - 0.65) / 0.35) : 1));
        }
        else {
            const drag = Math.exp(-4.0 * dtSec);
            p.vx *= drag;
            p.vy *= drag;
            p.x += p.vx * dtSec;
            p.y += p.vy * dtSec;
            p.sprite.position.set(p.x, p.y);
            p.sprite.rotation += p.rotSpeed * dtSec;
            const sc = p.baseScale * (0.65 + 1.15 * Math.sqrt(t));
            p.sprite.scale.set(sc, sc);
            const fadeIn = t < 0.18 ? (t / 0.18) : 1;
            const fadeOut = 1 - t * t;
            p.sprite.alpha = p.peakAlpha * fadeIn * fadeOut;
        }
    }
    if (!_burrowParticles.length && _burrowTickerAttached) {
        try {
            ticker.remove?.(_tickBurrowParticles);
        }
        catch { /* ignore */ }
        _burrowTickerAttached = false;
    }
}
export function spawnBurrowDebris(token, { x, y, dirX = 1, dirY = 0, tokenSize = 100, elevation = 0, mode = 'stroke', sideSign = 1 }) {
    if (!token || token.destroyed || token.visible === false || token.document?.hidden)
        return;
    if (!_ensureBurrowLayer(elevation))
        return;
    const P = globalThis.PIXI;
    const ticker = _getTicker();
    if (!ticker?.add)
        return;
    const tsize = Math.max(24, Number(tokenSize) || 100);
    const scaleRef = tsize / 100;
    const backAngle = Math.atan2(-dirY, -dirX);
    const clodCount = mode === 'emerge' ? 6 : (mode === 'dive' ? 5 : 4);
    const dustCount = mode === 'emerge' ? 3 : (mode === 'dive' ? 2 : 2);
    const tokId = token?.id ?? token?.document?.id ?? null;
    for (let i = 0; i < clodCount; i++) {
        if (_burrowParticles.length >= BURROW_PARTICLE_CAP)
            break;
        const s = _burrowSpritePool.pop() ?? new P.Sprite();
        s.texture = _burrowClodTex;
        s.anchor?.set?.(0.5, 0.5);
        s.blendMode = P.BLEND_MODES?.NORMAL ?? 0;
        s.tint = BURROW_CLOD_TINTS[(Math.random() * BURROW_CLOD_TINTS.length) | 0];
        s.visible = true;
        _burrowVfxLayer.addChild(s);
        const isRadial = mode === 'emerge';
        const spread = isRadial
            ? ((i / clodCount) * Math.PI * 2 + (Math.random() - 0.5) * 0.55)
            : (backAngle + sideSign * (0.45 + Math.random() * 0.75) * (i % 2 === 0 ? 1 : -0.65) + (Math.random() - 0.5) * 0.55);
        const speed = (mode === 'emerge' ? (75 + Math.random() * 85) : (55 + Math.random() * 75)) * scaleRef;
        const startR = tsize * (0.14 + Math.random() * 0.16);
        const px = x + Math.cos(spread) * startR;
        const py = y + Math.sin(spread) * startR + tsize * 0.18;
        const baseScale = (0.34 + Math.random() * 0.34) * scaleRef;
        s.position.set(px, py);
        s.scale.set(baseScale, baseScale);
        s.rotation = Math.random() * Math.PI * 2;
        s.alpha = 0;
        _burrowParticles.push({
            kind: 'clod',
            tokenId: tokId,
            sprite: s,
            age: 0,
            life: 0.36 + Math.random() * 0.22,
            x: px,
            y: py,
            vx: Math.cos(spread) * speed,
            vy: Math.sin(spread) * speed,
            z: 2 * scaleRef,
            vz: (mode === 'emerge' ? (120 + Math.random() * 75) : (85 + Math.random() * 65)) * scaleRef,
            grav: 440 * scaleRef,
            rotSpeed: (Math.random() - 0.5) * 14,
            baseScale,
            peakAlpha: 0.88 + Math.random() * 0.12
        });
    }
    for (let i = 0; i < dustCount; i++) {
        if (_burrowParticles.length >= BURROW_PARTICLE_CAP)
            break;
        const s = _burrowSpritePool.pop() ?? new P.Sprite();
        s.texture = _burrowDustTex;
        s.anchor?.set?.(0.5, 0.5);
        s.blendMode = P.BLEND_MODES?.NORMAL ?? 0;
        s.tint = BURROW_DUST_TINTS[(Math.random() * BURROW_DUST_TINTS.length) | 0];
        s.visible = true;
        _burrowVfxLayer.addChild(s);
        const ang = mode === 'emerge'
            ? (Math.random() * Math.PI * 2)
            : (backAngle + (Math.random() - 0.5) * 1.4);
        const speed = (28 + Math.random() * 35) * scaleRef;
        const px = x + Math.cos(ang) * tsize * 0.16;
        const py = y + Math.sin(ang) * tsize * 0.14 + tsize * 0.20;
        const baseScale = (0.55 + Math.random() * 0.38) * scaleRef;
        s.position.set(px, py);
        s.scale.set(baseScale * 0.65, baseScale * 0.65);
        s.rotation = Math.random() * Math.PI * 2;
        s.alpha = 0;
        _burrowParticles.push({
            kind: 'dust',
            tokenId: tokId,
            sprite: s,
            age: 0,
            life: 0.44 + Math.random() * 0.24,
            x: px,
            y: py,
            vx: Math.cos(ang) * speed,
            vy: Math.sin(ang) * speed,
            z: 0,
            vz: 0,
            grav: 0,
            rotSpeed: (Math.random() - 0.5) * 2.2,
            baseScale,
            peakAlpha: 0.42 + Math.random() * 0.16
        });
    }
    if (!_burrowTickerAttached && _burrowParticles.length > 0) {
        ticker.add(_tickBurrowParticles);
        _burrowTickerAttached = true;
        _burrowAttachedTicker = ticker;
    }
}
export function destroyBurrowDebris() {
    if (_burrowTickerAttached) {
        try {
            (_burrowAttachedTicker ?? _getTicker())?.remove?.(_tickBurrowParticles);
        }
        catch { /* ignore */ }
        _burrowTickerAttached = false;
        _burrowAttachedTicker = null;
    }
    for (let i = 0; i < _burrowParticles.length; i++) {
        try {
            _burrowParticles[i].sprite?.destroy?.();
        }
        catch { /* ignore */ }
    }
    _burrowParticles.length = 0;
    for (let i = 0; i < _burrowSpritePool.length; i++) {
        try {
            _burrowSpritePool[i]?.destroy?.();
        }
        catch { /* ignore */ }
    }
    _burrowSpritePool.length = 0;
    if (_burrowVfxLayer && !_burrowVfxLayer.destroyed) {
        try {
            _burrowVfxLayer.destroy({ children: true });
        }
        catch { /* ignore */ }
    }
    _burrowVfxLayer = null;
}
