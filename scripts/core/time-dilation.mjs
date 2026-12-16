/**
 * Global real-time Time Dilation (slow-motion / freeze / speed-up) engine for Showstopper.
 *
 * Drives all canvas animations in real time from a single authoritative controller:
 *  1. PIXI Tickers (`canvas.app.ticker`, `CanvasAnimation.ticker`, `PIXI.Ticker.shared`)
 *     via native `ticker.speed` — automatically scales `CanvasAnimation` (token movement,
 *     dynamic token rings, pan), Foundry lighting & weather shaders, `AnimatedSprite`,
 *     Showstopper damage numbers, blood particles, finishers, and third-party canvas effects.
 *  2. Live `HTMLVideoElement` textures — Sequencer effects (JB2A, Eskie, Showstopper WebM),
 *     video tiles, and video tokens have their `playbackRate` synchronized every frame
 *     (and cleanly paused/resumed below Chromium's minimum `playbackRate` threshold of 0.0625).
 *  3. Sequencer lifecycle bridge — patches `CanvasEffect.prototype` (`_setTimeout`,
 *     `_fadeOut`, `_scaleOut`, `_rotateOut`, `_calculateDuration`, `playMedia`,
 *     `_destroyDependencies`) so effect durations, fade-outs, and loop restarts run on
 *     scaled simulation time instead of wall-clock `setTimeout` and never clip early in slow-mo.
 *  4. Composable named layers (`id` + `priority`), smooth real-time ramps (even out of a
 *     `scale = 0` freeze), `snap()` acceleration bursts, `pulse()`, scaled timers (`wait`,
 *     `setTimeout`), optional 0-FBO GPU tint overlay & procedural WebAudio warp SFX, and
 *     multiplayer sync over Showstopper's native `module.showstopper` socket channel.
 */
import { MODULE_ID } from '../config.mjs';
import { registerAPI } from './runtime.mjs';
import { registerRawHandler, emitRaw } from './socket-manager.mjs';
import { registerCanvasAnimationMiddleware } from './canvas-animation-hook.mjs';
import { clamp, EASINGS, nowWallMs as nowRealMs, parseColorHex } from './math-utils.mjs';
const SOCKET_NS = 'ss:time-dilation';
const SETTING_TOGGLE_PERCENT = 'timeDilationPercent';
const SETTING_TOGGLE_SCALE_LEGACY = 'timeDilationScale';
const MIN_SCALE = 0;
const MAX_SCALE = 8;
const MIN_PERCENT = 0;
const MAX_PERCENT = 100;
const MIN_VIDEO_PLAYBACK_RATE = 0.0625;
const MAX_VIDEO_PLAYBACK_RATE = 16;
const MIN_AUDIO_PLAYBACK_RATE = 0.0625;
const MAX_AUDIO_PLAYBACK_RATE = 4;
const EPSILON = 1e-4;
const MAX_RAW_DT_MS = 100;
const PROTO_PATCHED = Symbol('showstopper.timeDilation.patched');
const EFFECT_MANAGER_PATCHED = Symbol('showstopper.timeDilation.emPatched');
const WAIT_SECTION_PATCHED = Symbol('showstopper.timeDilation.waitPatched');
const SOUND_PATCHED = Symbol('showstopper.timeDilation.soundPatched');
const AUDIO_CTX_PATCHED = Symbol('showstopper.timeDilation.audioCtxPatched');
const CANVAS_ANIM_PATCHED = Symbol('showstopper.timeDilation.canvasAnimPatched');
const CANVAS_ANIM_ENTRY_WRAPPED = Symbol('showstopper.timeDilation.canvasAnimEntryWrapped');
let _fallbackAudioCtx = null;
export const TIME_PRESETS = Object.freeze({
    NORMAL: 1.0,
    SLOW: 0.35,
    BULLET_TIME: 0.15,
    ULTRA_SLOW: 0.08,
    FREEZE: 0.0,
    FAST: 2.0
});
const VISUAL_STYLES = {
    none: { tint: 0xffffff, alpha: 0 },
    bulletTime: { tint: 0x467cd4, alpha: 0.50 },
    chrono: { tint: 0x4ca6d8, alpha: 0.42 },
    freeze: { tint: 0x6ea8e0, alpha: 0.56 }
};
function resolveEasing(easing) {
    if (typeof easing === 'function')
        return easing;
    if (typeof easing === 'string' && EASINGS[easing])
        return EASINGS[easing];
    return EASINGS.easeOutCubic;
}
function sanitizeScale(raw, fallback = 1) {
    const n = Number(raw);
    if (!Number.isFinite(n))
        return fallback;
    return clamp(n, MIN_SCALE, MAX_SCALE);
}
/**
 * Convert a slowdown percentage (`0..100`, where `1..99` slows time by `N%`,
 * `100` is a complete time stop / freeze `scale = 0`, and `0` is normal time `scale = 1`)
 * into a linear speed multiplier (`1..0`).
 */
export function percentToScale(percent, fallbackPercent = 0) {
    const n = Number(percent);
    const p = Number.isFinite(n) ? clamp(n, MIN_PERCENT, MAX_PERCENT) : clamp(fallbackPercent, MIN_PERCENT, MAX_PERCENT);
    return clamp((100 - p) / 100, 0, 1);
}
/**
 * Convert a linear speed multiplier (`scale`) into a slowdown percentage (`0..100`).
 * `scale = 0` -> `100` (time stopped), `scale = 0.25` -> `75`, `scale >= 1` -> `0`.
 */
export function scaleToPercent(scale) {
    const s = Number(scale);
    if (!Number.isFinite(s) || s >= 1)
        return 0;
    if (s <= 0)
        return 100;
    return clamp(Math.round((1 - s) * 10000) / 100, MIN_PERCENT, MAX_PERCENT);
}
/* ─── Procedural Time-Warp Audio (Zero External Assets) ─── */
function playTimeWarpSfx(kind = 'enter') {
    try {
        const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
        const gameCtx = globalThis.game?.audio?.context;
        let ctx = gameCtx && typeof gameCtx.createOscillator === 'function' ? gameCtx : null;
        if (!ctx) {
            if (!AC)
                return;
            if (!_fallbackAudioCtx || _fallbackAudioCtx.state === 'closed') {
                _fallbackAudioCtx = new AC();
            }
            ctx = _fallbackAudioCtx;
        }
        if (!ctx || typeof ctx.createOscillator !== 'function')
            return;
        if (ctx.state === 'suspended')
            void ctx.resume?.().catch?.(() => { });
        const now = ctx.currentTime;
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        const filt = ctx.createBiquadFilter();
        filt.type = 'lowpass';
        if (kind === 'enter') {
            osc.type = 'sine';
            osc.frequency.setValueAtTime(185, now);
            osc.frequency.exponentialRampToValueAtTime(30, now + 0.36);
            filt.frequency.setValueAtTime(750, now);
            filt.frequency.exponentialRampToValueAtTime(90, now + 0.38);
            gain.gain.setValueAtTime(0.001, now);
            gain.gain.linearRampToValueAtTime(0.24, now + 0.04);
            gain.gain.exponentialRampToValueAtTime(0.001, now + 0.42);
            osc.connect(filt);
            filt.connect(gain);
            gain.connect(ctx.destination);
            osc.start(now);
            osc.stop(now + 0.44);
        }
        else {
            osc.type = 'triangle';
            osc.frequency.setValueAtTime(36, now);
            osc.frequency.exponentialRampToValueAtTime(280, now + 0.22);
            filt.frequency.setValueAtTime(135, now);
            filt.frequency.exponentialRampToValueAtTime(1250, now + 0.22);
            gain.gain.setValueAtTime(0.001, now);
            gain.gain.linearRampToValueAtTime(0.22, now + 0.03);
            gain.gain.exponentialRampToValueAtTime(0.001, now + 0.26);
            osc.connect(filt);
            filt.connect(gain);
            gain.connect(ctx.destination);
            osc.start(now);
            osc.stop(now + 0.28);
        }
    }
    catch { /* audio unavailable or blocked */ }
}
const VIDEO_FULL_SCAN_INTERVAL_MS = 250;
/* ─── Core Controller ─── */
class TimeDilationController {
    constructor() {
        this._layers = new Map();
        this._scale = 1.0;
        this._targetScale = 1.0;
        this._ramp = null;
        this._virtualNowMs = 0;
        this._rawDeltaMS = 16.6667;
        this._scaledDeltaMS = 16.6667;
        this._lastTickMs = 0;
        this._tickerRunning = false;
        this._boundTick = () => this._tick();
        this._listeners = new Set();
        this._timers = new Map();
        this._effectTimers = new WeakMap();
        this._nextTimerId = 1;
        this._trackedVideos = new Set();
        this._videoStates = new WeakMap();
        this._trackedAudioNodes = new Set();
        this._audioNodeStates = new WeakMap();
        this._trackedAudioElements = new Set();
        this._audioElementStates = new WeakMap();
        this._exemptObjects = new WeakSet();
        this._ignoredTokenIds = new Set();
        this._ignoredVideoScratch = new Set();
        this._affectCamera = false;
        this._affectAudio = true;
        this._tintSprite = null;
        this._tintCurrentAlpha = 0;
        this._tintTargetColor = 0x5282cc;
        this._tintTargetAlpha = 0;
        this._pulseGen = new Map();
        this._lastControlActive = false;
        const t0 = nowRealMs();
        this._simAnchorReal = t0;
        this._simAnchorValue = t0;
        this._videoFullScanAccumMs = 0;
        this._syncedMediaInTick = false;
    }
    /**
     * Scaled simulation clock in ms: a drop-in replacement for `performance.now()` in canvas
     * animations. Integrates real time x current scale exactly (rebased on every scale change),
     * runs 1:1 with `performance.now()` while time is normal and stands still during a freeze.
     * Always advances (unlike `now()`, which only moves while the controller ticker runs).
     */
    simNow() {
        return this._simAnchorValue + (nowRealMs() - this._simAnchorReal) * this._scale;
    }
    /* ── Public Read-Only State ── */
    get scale() {
        return this._scale;
    }
    get targetScale() {
        return this._targetScale;
    }
    /** Current slowdown percentage (`0..100`, where `100` means time is completely stopped). */
    get percent() {
        return scaleToPercent(this._scale);
    }
    /** Target slowdown percentage (`0..100`, where `100` means time is completely stopped). */
    get targetPercent() {
        return scaleToPercent(this._targetScale);
    }
    get isActive() {
        return Math.abs(this._scale - 1) > EPSILON
            || Math.abs(this._targetScale - 1) > EPSILON
            || this._layers.size > 0;
    }
    get isSlowMo() {
        return this._scale < 1 - EPSILON;
    }
    get isFrozen() {
        return this._scale <= 0.001;
    }
    get affectCamera() {
        return this._affectCamera;
    }
    get affectAudio() {
        return this._affectAudio;
    }
    get rawDeltaMS() {
        return this._rawDeltaMS;
    }
    get scaledDeltaMS() {
        return this._scaledDeltaMS;
    }
    now() {
        return this._virtualNowMs;
    }
    getLayers() {
        return [...this._layers.values()].map((l) => ({
            id: l.id,
            scale: l.scale,
            percent: scaleToPercent(l.scale),
            priority: l.priority,
            affectCamera: l.affectCamera
        }));
    }
    onChange(fn) {
        if (typeof fn !== 'function')
            return () => { };
        this._listeners.add(fn);
        return () => { this._listeners.delete(fn); };
    }
    markExempt(target, exempt = true) {
        if (target === null || target === undefined)
            return;
        if (typeof target === 'string' || this._looksLikeTokenTarget(target)) {
            if (exempt)
                this.ignoreTokens(target, { local: true, broadcast: false });
            else
                this.unignoreTokens(target, { local: true, broadcast: false });
            if (typeof target !== 'object')
                return;
        }
        if (typeof target !== 'object')
            return;
        if (exempt) {
            this._exemptObjects.add(target);
            // Immediately restore if it is a tracked video element
            const video = this._extractEffectVideo(target) ?? (this._isVideoElement(target) ? target : null);
            if (video) {
                this._exemptObjects.add(video);
                this._restoreSingleVideo(video);
            }
        }
        else {
            this._exemptObjects.delete(target);
            const video = this._extractEffectVideo(target) ?? (this._isVideoElement(target) ? target : null);
            if (video)
                this._exemptObjects.delete(video);
        }
    }
    isExempt(target) {
        if (!target)
            return false;
        if (typeof target === 'object' && this._exemptObjects.has(target))
            return true;
        if (this._ignoredTokenIds.size > 0) {
            if (typeof target === 'string')
                return this.isTokenIgnored(target);
            if (typeof target === 'object') {
                if (this.isTokenIgnored(target))
                    return true;
                if (this._isSequencerEffectFromIgnoredToken(target))
                    return true;
            }
        }
        return false;
    }
    /* ── Ignored Tokens (Immune to Slow-Mo & Time Stop) ── */
    _looksLikeTokenTarget(target) {
        if (!target || typeof target !== 'object')
            return false;
        if (target.document?.documentName === 'Token' || target.documentName === 'Token')
            return true;
        if (target.documentName === 'Actor' || typeof target.getActiveTokens === 'function')
            return true;
        if (typeof target.id === 'string' && this._isCanvasTokenObject(target))
            return true;
        return false;
    }
    _isCanvasTokenObject(obj) {
        if (!obj || typeof obj !== 'object')
            return false;
        if (obj.document?.documentName === 'Token' || obj.documentName === 'Token')
            return true;
        const tokensLayer = globalThis.canvas?.tokens;
        if (!tokensLayer)
            return false;
        if (typeof obj.id === 'string' && typeof tokensLayer.get === 'function' && tokensLayer.get(obj.id) === obj) {
            return true;
        }
        if (obj.layer && obj.layer === tokensLayer)
            return true;
        if (Array.isArray(tokensLayer.placeables) && tokensLayer.placeables.includes(obj))
            return true;
        return false;
    }
    _extractSingleTokenId(raw) {
        if (!raw)
            return null;
        if (typeof raw === 'string') {
            const s = raw.trim();
            if (!s)
                return null;
            const m = /(?:^|\.)Token\.([^.]+)$/.exec(s);
            if (m)
                return m[1];
            if (s.includes('.'))
                return null;
            return s;
        }
        if (typeof raw === 'object') {
            if (raw.document?.documentName === 'Token' && typeof raw.document.id === 'string' && raw.document.id) {
                return raw.document.id;
            }
            if (raw.documentName === 'Token' && typeof raw.id === 'string' && raw.id) {
                return raw.id;
            }
            if (this._isCanvasTokenObject(raw) && typeof raw.id === 'string' && raw.id) {
                return raw.id;
            }
            if (raw.token && this._isCanvasTokenObject(raw.token) && typeof raw.token.id === 'string') {
                return raw.token.id;
            }
            if (raw.object && this._isCanvasTokenObject(raw.object) && typeof raw.object.id === 'string') {
                return raw.object.id;
            }
            if (typeof raw.id === 'string' && raw.id && !raw.documentName) {
                return raw.id;
            }
            if (typeof raw.document?.id === 'string' && raw.document.id && !raw.document.documentName) {
                return raw.document.id;
            }
        }
        return null;
    }
    _resolveTokenIds(input) {
        if (input === null || input === undefined || input === false)
            return [];
        const out = [];
        const seen = new Set();
        const pushId = (id) => {
            if (id && !seen.has(id)) {
                seen.add(id);
                out.push(id);
            }
        };
        const visit = (item) => {
            if (item === null || item === undefined || item === false)
                return;
            if (Array.isArray(item) || item instanceof Set) {
                for (const sub of item)
                    visit(sub);
                return;
            }
            if (typeof item === 'object' && (item.documentName === 'Actor' || typeof item.getActiveTokens === 'function')) {
                try {
                    const active = item.getActiveTokens(true, true);
                    if (Array.isArray(active)) {
                        for (const t of active)
                            pushId(this._extractSingleTokenId(t));
                    }
                }
                catch {
                    try {
                        const active = item.getActiveTokens?.();
                        if (Array.isArray(active)) {
                            for (const t of active)
                                pushId(this._extractSingleTokenId(t));
                        }
                    }
                    catch { /* ignore */ }
                }
                return;
            }
            pushId(this._extractSingleTokenId(item));
        };
        visit(input);
        return out;
    }
    isTokenIdIgnored(tokenId) {
        return typeof tokenId === 'string' && tokenId.length > 0 && this._ignoredTokenIds.has(tokenId);
    }
    isTokenIgnored(target) {
        if (!target)
            return false;
        if (typeof target === 'object' && this._exemptObjects.has(target))
            return true;
        if (this._ignoredTokenIds.size === 0)
            return false;
        if (typeof target === 'string') {
            if (this._ignoredTokenIds.has(target))
                return true;
            const extracted = this._extractSingleTokenId(target);
            return Boolean(extracted && this._ignoredTokenIds.has(extracted));
        }
        if (typeof target === 'object') {
            const directId = (typeof target.id === 'string' && target.id)
                ? target.id
                : (typeof target.document?.id === 'string' ? target.document.id : null);
            if (directId && target.documentName !== 'Actor' && this._ignoredTokenIds.has(directId)) {
                return true;
            }
            if (target.token?.id && this._ignoredTokenIds.has(target.token.id))
                return true;
            if (target.object?.id && this._ignoredTokenIds.has(target.object.id))
                return true;
            if (target.documentName === 'Actor' || typeof target.getActiveTokens === 'function') {
                const ids = this._resolveTokenIds(target);
                for (let i = 0; i < ids.length; i++) {
                    if (this._ignoredTokenIds.has(ids[i]))
                        return true;
                }
            }
        }
        return false;
    }
    ignoreToken(token, options = {}) {
        return this.ignoreTokens(token, options);
    }
    ignoreTokens(tokens, options = {}) {
        const ids = this._resolveTokenIds(tokens);
        let changed = false;
        for (let i = 0; i < ids.length; i++) {
            if (!this._ignoredTokenIds.has(ids[i])) {
                this._ignoredTokenIds.add(ids[i]);
                changed = true;
            }
        }
        if (ids.length > 0 && this._shouldBroadcast(options)) {
            emitRaw(SOCKET_NS, {
                senderId: globalThis.game?.user?.id ?? null,
                action: 'ignoreTokens',
                tokenIds: ids
            });
        }
        if (changed)
            this._onIgnoredTokensChanged();
        return this.getIgnoredTokenIds();
    }
    unignoreToken(token, options = {}) {
        return this.unignoreTokens(token, options);
    }
    unignoreTokens(tokens, options = {}) {
        const ids = this._resolveTokenIds(tokens);
        let changed = false;
        for (let i = 0; i < ids.length; i++) {
            if (this._ignoredTokenIds.delete(ids[i])) {
                changed = true;
            }
        }
        if (tokens && typeof tokens === 'object' && !Array.isArray(tokens) && !(tokens instanceof Set)) {
            this._exemptObjects.delete(tokens);
        }
        else if (Array.isArray(tokens) || tokens instanceof Set) {
            for (const item of tokens) {
                if (item && typeof item === 'object')
                    this._exemptObjects.delete(item);
            }
        }
        if (ids.length > 0 && this._shouldBroadcast(options)) {
            emitRaw(SOCKET_NS, {
                senderId: globalThis.game?.user?.id ?? null,
                action: 'unignoreTokens',
                tokenIds: ids
            });
        }
        if (changed)
            this._onIgnoredTokensChanged();
        return this.getIgnoredTokenIds();
    }
    toggleIgnoreToken(token, options = {}) {
        const ids = this._resolveTokenIds(token);
        if (ids.length === 0)
            return false;
        const allIgnored = ids.every((id) => this._ignoredTokenIds.has(id));
        if (allIgnored) {
            this.unignoreTokens(ids, options);
            return false;
        }
        this.ignoreTokens(ids, options);
        return true;
    }
    setIgnoredTokens(tokens, options = {}) {
        const ids = this._resolveTokenIds(tokens);
        this._ignoredTokenIds.clear();
        for (let i = 0; i < ids.length; i++) {
            this._ignoredTokenIds.add(ids[i]);
        }
        if (this._shouldBroadcast(options)) {
            emitRaw(SOCKET_NS, {
                senderId: globalThis.game?.user?.id ?? null,
                action: 'setIgnoredTokens',
                tokenIds: ids
            });
        }
        this._onIgnoredTokensChanged();
        return this.getIgnoredTokenIds();
    }
    clearIgnoredTokens(options = {}) {
        const hadAny = this._ignoredTokenIds.size > 0;
        this._ignoredTokenIds.clear();
        if (this._shouldBroadcast(options)) {
            emitRaw(SOCKET_NS, {
                senderId: globalThis.game?.user?.id ?? null,
                action: 'clearIgnoredTokens'
            });
        }
        if (hadAny)
            this._onIgnoredTokensChanged();
        return [];
    }
    getIgnoredTokenIds() {
        return [...this._ignoredTokenIds];
    }
    getIgnoredTokens() {
        if (this._ignoredTokenIds.size === 0)
            return [];
        const tokensLayer = globalThis.canvas?.tokens;
        if (!tokensLayer)
            return [];
        const result = [];
        for (const id of this._ignoredTokenIds) {
            let tok = typeof tokensLayer.get === 'function' ? tokensLayer.get(id) : null;
            if (!tok && Array.isArray(tokensLayer.placeables)) {
                tok = tokensLayer.placeables.find((t) => (t?.id ?? t?.document?.id) === id) ?? null;
            }
            if (tok)
                result.push(tok);
        }
        return result;
    }
    getTokenScale(token) {
        if (this.isTokenIgnored(token))
            return 1.0;
        return this._scale;
    }
    waitForToken(token, ms) {
        if (this.isTokenIgnored(token))
            return this.waitReal(ms);
        return this.wait(ms);
    }
    _onIgnoredTokensChanged() {
        if (Math.abs(this._scale - 1) > EPSILON) {
            this._syncAllVideos(this._scale);
        }
    }
    _isSequencerEffectFromIgnoredToken(effect) {
        if (!effect || typeof effect !== 'object' || this._ignoredTokenIds.size === 0)
            return false;
        const candidates = [effect.source, effect._source, effect.data?.source];
        for (let i = 0; i < candidates.length; i++) {
            const c = candidates[i];
            if (!c)
                continue;
            if (this.isTokenIgnored(c))
                return true;
        }
        return false;
    }
    /* ── CanvasAnimation Token Exemption Helpers ── */
    _resolveCanvasAnimationTokenId(attributes, options) {
        const ctx = options?.context;
        if (ctx && typeof ctx === 'object') {
            if (this._isCanvasTokenObject(ctx)) {
                const id = ctx.id ?? ctx.document?.id;
                if (typeof id === 'string' && id)
                    return id;
            }
            if (ctx.token && this._isCanvasTokenObject(ctx.token)) {
                const id = ctx.token.id ?? ctx.token.document?.id;
                if (typeof id === 'string' && id)
                    return id;
            }
            if (ctx.object && this._isCanvasTokenObject(ctx.object)) {
                const id = ctx.object.id ?? ctx.object.document?.id;
                if (typeof id === 'string' && id)
                    return id;
            }
        }
        const name = options?.name;
        if (typeof name === 'string') {
            const m = /^Token\.([^.]+)\./.exec(name);
            if (m)
                return m[1];
        }
        if (Array.isArray(attributes)) {
            for (let i = 0; i < attributes.length; i++) {
                const p = attributes[i]?.parent;
                if (!p || typeof p !== 'object')
                    continue;
                if (this._isCanvasTokenObject(p)) {
                    const id = p.id ?? p.document?.id;
                    if (typeof id === 'string' && id)
                        return id;
                }
                if (p.token && this._isCanvasTokenObject(p.token)) {
                    const id = p.token.id ?? p.token.document?.id;
                    if (typeof id === 'string' && id)
                        return id;
                }
                if (p.object && this._isCanvasTokenObject(p.object)) {
                    const id = p.object.id ?? p.object.document?.id;
                    if (typeof id === 'string' && id)
                        return id;
                }
            }
        }
        return null;
    }
    _isCanvasAnimationExempt(anim) {
        if (!anim || typeof anim !== 'object')
            return false;
        if (this._exemptObjects.has(anim))
            return true;
        if (anim.context && typeof anim.context === 'object' && this._exemptObjects.has(anim.context))
            return true;
        const tokId = anim.__ssTokenId;
        if (typeof tokId === 'string' && tokId.length > 0) {
            return this._ignoredTokenIds.has(tokId);
        }
        return false;
    }
    _wrapCanvasAnimationEntry(anim, associatedTokenId, CanvasAnimCls, pendingWaitCarryMs = 0) {
        if (!anim || typeof anim !== 'object' || anim[CANVAS_ANIM_ENTRY_WRAPPED])
            return;
        if (typeof anim.fn !== 'function')
            return;
        anim[CANVAS_ANIM_ENTRY_WRAPPED] = true;
        anim.__ssTokenId = associatedTokenId;
        let remainingCarryMs = pendingWaitCarryMs > 0 ? pendingWaitCarryMs : 0;
        const origFn = anim.fn;
        anim.fn = (delta) => {
            if (this.isActive && this._isCanvasAnimationExempt(anim)) {
                const tk = CanvasAnimCls?.ticker ?? globalThis.canvas?.app?.ticker;
                const fpms = Number(globalThis.PIXI?.Ticker?.targetFPMS) || 0.06;
                const maxMs = Number(tk?._maxElapsedMS) > 0 ? Number(tk._maxElapsedMS) : MAX_RAW_DT_MS;
                const rawElapsed = Number(tk?.elapsedMS);
                let unscaledMs = Number.isFinite(rawElapsed) && rawElapsed > 0
                    ? clamp(rawElapsed, 0, maxMs)
                    : this._rawDeltaMS;
                if (remainingCarryMs > 0) {
                    const alreadyApplied = Number(anim.time) || 0;
                    const missing = Math.max(0, remainingCarryMs - alreadyApplied);
                    remainingCarryMs = 0;
                    unscaledMs += missing;
                }
                return origFn(unscaledMs * fpms);
            }
            remainingCarryMs = 0;
            return origFn(delta);
        };
    }
    /* ── Scaled Timers ── */
    setTimeout(fn, ms, ownerEffect = null) {
        if (typeof fn !== 'function')
            return 0;
        const delay = Number(ms);
        if (!Number.isFinite(delay) || delay <= 0) {
            const id = this._nextTimerId++;
            const entry = { id, remainingMs: 0, fn, cancelled: false, ownerEffect };
            this._timers.set(id, entry);
            if (ownerEffect && typeof ownerEffect === 'object') {
                let set = this._effectTimers.get(ownerEffect);
                if (!set) {
                    set = new Set();
                    this._effectTimers.set(ownerEffect, set);
                }
                set.add(entry);
            }
            this._ensureTicker();
            return id;
        }
        const id = this._nextTimerId++;
        const entry = { id, remainingMs: delay, fn, cancelled: false, ownerEffect };
        this._timers.set(id, entry);
        if (ownerEffect && typeof ownerEffect === 'object') {
            let set = this._effectTimers.get(ownerEffect);
            if (!set) {
                set = new Set();
                this._effectTimers.set(ownerEffect, set);
            }
            set.add(entry);
        }
        this._ensureTicker();
        return id;
    }
    clearTimeout(id) {
        const entry = this._timers.get(id);
        if (!entry)
            return;
        entry.cancelled = true;
        this._timers.delete(id);
        if (entry.ownerEffect) {
            this._effectTimers.get(entry.ownerEffect)?.delete(entry);
        }
    }
    clearTimersForEffect(effect) {
        if (!effect || typeof effect !== 'object')
            return;
        const set = this._effectTimers.get(effect);
        if (!set)
            return;
        for (const entry of set) {
            entry.cancelled = true;
            this._timers.delete(entry.id);
        }
        set.clear();
        this._effectTimers.delete(effect);
    }
    wait(ms) {
        const delay = Number(ms);
        if (!Number.isFinite(delay) || delay <= 0)
            return Promise.resolve();
        return new Promise((resolve) => {
            this.setTimeout(() => resolve(), delay);
        });
    }
    waitReal(ms) {
        const delay = Math.max(0, Number(ms) || 0);
        if (delay <= 0)
            return Promise.resolve();
        return new Promise((resolve) => {
            globalThis.setTimeout(resolve, delay);
        });
    }
    /* ── Layer & Ramp Control ── */
    /**
     * Slow time by any percentage (`0..100`, where `1..99` slows time by `N%`,
     * `100` stops time completely `scale = 0`, and `0` restores normal `1.0x` time).
     */
    setPercent(percent, options = {}) {
        const n = Number(percent);
        const cleanScale = Number.isFinite(n) ? percentToScale(clamp(n, MIN_PERCENT, MAX_PERCENT), 0) : 1.0;
        const { percent: _ignoredPercent, ...rest } = options ?? {};
        return this.set(cleanScale, rest);
    }
    /**
     * Slow time by `1..100%` (`100` = complete time stop, `1` = 1% slower / `0.99x`).
     */
    slowDown(percent = 75, options = {}) {
        const n = Number(percent);
        const clampedPct = Number.isFinite(n) ? clamp(n, 1, 100) : 75;
        const { percent: _ignoredPercent, ...rest } = options ?? {};
        return this.set(percentToScale(clampedPct, 75), rest);
    }
    slowPercent(percent = 75, options = {}) {
        return this.slowDown(percent, options);
    }
    set(scaleOrOptions, options = {}) {
        let rawScale = scaleOrOptions;
        if (scaleOrOptions && typeof scaleOrOptions === 'object') {
            options = scaleOrOptions;
            rawScale = options.percent !== undefined
                ? percentToScale(options.percent, 0)
                : (options.scale ?? 1);
        }
        else if ((rawScale === undefined || rawScale === null) && options?.percent !== undefined) {
            rawScale = percentToScale(options.percent, 0);
        }
        const cleanScale = sanitizeScale(rawScale, 1);
        const id = String(options.id ?? 'default');
        const duration = options.duration !== undefined ? Math.max(0, Number(options.duration) || 0) : 260;
        const easingName = typeof options.easing === 'string' ? options.easing : 'easeOutCubic';
        const priority = Number.isFinite(Number(options.priority)) ? Number(options.priority) : 0;
        const affectCamera = Boolean(options.affectCamera);
        const affectAudio = options.affectAudio !== false;
        const ttl = Number(options.ttl) > 0 ? Number(options.ttl) : null;
        const styleKey = typeof options.style === 'string' && VISUAL_STYLES[options.style] ? options.style : 'none';
        const stylePreset = VISUAL_STYLES[styleKey];
        const explicitTint = parseColorHex(options.tint);
        const tint = explicitTint !== null ? explicitTint : (stylePreset.alpha > 0 ? stylePreset.tint : null);
        const tintAlpha = explicitTint !== null
            ? clamp(Number(options.tintAlpha ?? 0.42), 0, 0.9)
            : (options.tintAlpha !== undefined ? clamp(Number(options.tintAlpha), 0, 0.9) : stylePreset.alpha);
        if (this._shouldBroadcast(options)) {
            emitRaw(SOCKET_NS, {
                senderId: globalThis.game?.user?.id ?? null,
                action: 'set',
                scale: cleanScale,
                options: {
                    id,
                    duration,
                    easing: easingName,
                    priority,
                    affectCamera,
                    affectAudio,
                    ttl,
                    style: styleKey,
                    tint,
                    tintAlpha,
                    sfx: options.sfx ?? false,
                    from: options.from
                }
            });
        }
        if (options.sfx === true || options.sfx === 'enter' || options.sfx === 'exit') {
            const kind = options.sfx === 'exit' || (options.sfx === true && cleanScale >= 0.99 && this._scale < 0.99)
                ? 'exit'
                : 'enter';
            playTimeWarpSfx(kind);
        }
        return this._applyLayerLocal({
            id,
            scale: cleanScale,
            priority,
            affectCamera,
            affectAudio,
            tint,
            tintAlpha,
            expiresAt: ttl ? nowRealMs() + ttl : null
        }, {
            duration,
            easing: options.easing ?? easingName,
            from: options.from !== undefined ? sanitizeScale(options.from, this._scale) : undefined
        });
    }
    slowMo(scale = TIME_PRESETS.BULLET_TIME, options = {}) {
        return this.set(scale, options);
    }
    freeze(options = {}) {
        return this.set(0, options);
    }
    /**
     * Snap out of slow-motion with a brief acceleration peak (`peakScale`, e.g. 2.25)
     * that smoothly settles back to `target` (default 1.0) over `duration` ms.
     */
    snap(peakScale = 2.25, options = {}) {
        const peak = sanitizeScale(peakScale, 2.25);
        const target = sanitizeScale(options.target ?? 1.0, 1.0);
        const id = options.id !== undefined ? String(options.id) : 'default';
        const all = Boolean(options.all);
        const duration = options.duration !== undefined ? Math.max(0, Number(options.duration) || 0) : 360;
        const easingName = typeof options.easing === 'string' ? options.easing : 'easeOutCubic';
        if (this._shouldBroadcast(options)) {
            emitRaw(SOCKET_NS, {
                senderId: globalThis.game?.user?.id ?? null,
                action: 'snap',
                peakScale: peak,
                options: {
                    target,
                    id,
                    all,
                    duration,
                    easing: easingName,
                    sfx: options.sfx ?? false
                }
            });
        }
        if (options.sfx === true || options.sfx === 'exit') {
            playTimeWarpSfx('exit');
        }
        if (all) {
            this._layers.clear();
        }
        else {
            this._layers.delete(id);
        }
        if (Math.abs(target - 1) > EPSILON) {
            this._layers.set(id, {
                id,
                scale: target,
                priority: Number(options.priority) || 0,
                affectCamera: Boolean(options.affectCamera),
                affectAudio: options.affectAudio !== false,
                tint: null,
                tintAlpha: 0,
                expiresAt: null
            });
        }
        return this._recomputeTarget({
            duration,
            easing: options.easing ?? easingName,
            from: peak
        });
    }
    /**
     * One-shot time-dilation pulse: ramp to `to`, hold for `hold` real ms, then ramp back (or snap).
     */
    async pulse(options = {}) {
        const id = String(options.id ?? `pulse-${Date.now()}`);
        const gen = (this._pulseGen.get(id) ?? 0) + 1;
        this._pulseGen.set(id, gen);
        const resolvedTo = options.percent !== undefined
            ? percentToScale(options.percent, 85)
            : (options.to ?? options.scale ?? TIME_PRESETS.BULLET_TIME);
        const to = sanitizeScale(resolvedTo, TIME_PRESETS.BULLET_TIME);
        const enter = Math.max(0, Number(options.enter ?? 140) || 0);
        const hold = Math.max(0, Number(options.hold ?? 500) || 0);
        const exit = Math.max(0, Number(options.exit ?? 280) || 0);
        const snapPeak = options.snapPeak !== undefined ? sanitizeScale(options.snapPeak, 1.0) : null;
        const common = {
            id,
            priority: options.priority ?? 0,
            affectCamera: options.affectCamera ?? false,
            local: options.local,
            broadcast: options.broadcast
        };
        await this.set(to, {
            ...common,
            duration: enter,
            easing: options.enterEasing ?? 'easeOutCubic',
            style: options.style,
            tint: options.tint,
            tintAlpha: options.tintAlpha,
            sfx: options.sfx ? 'enter' : false
        });
        if (this._pulseGen.get(id) !== gen)
            return;
        if (hold > 0)
            await this.waitReal(hold);
        if (this._pulseGen.get(id) !== gen)
            return;
        if (snapPeak !== null && Math.abs(snapPeak - 1) > EPSILON) {
            await this.snap(snapPeak, {
                ...common,
                duration: exit,
                easing: options.exitEasing ?? 'easeOutCubic',
                sfx: options.sfx ? 'exit' : false
            });
        }
        else {
            await this.reset({
                ...common,
                duration: exit,
                easing: options.exitEasing ?? 'easeOutCubic',
                sfx: options.sfx ? 'exit' : false
            });
        }
    }
    reset(options = {}) {
        const id = options.id !== undefined ? String(options.id) : null;
        const all = Boolean(options.all) || id === null;
        const duration = options.duration !== undefined ? Math.max(0, Number(options.duration) || 0) : 260;
        const easingName = typeof options.easing === 'string' ? options.easing : 'easeOutCubic';
        if (this._shouldBroadcast(options)) {
            emitRaw(SOCKET_NS, {
                senderId: globalThis.game?.user?.id ?? null,
                action: 'reset',
                options: {
                    id,
                    all,
                    duration,
                    easing: easingName,
                    sfx: options.sfx ?? false
                }
            });
        }
        if (options.sfx === true || options.sfx === 'exit') {
            playTimeWarpSfx('exit');
        }
        if (all) {
            this._layers.clear();
            this._pulseGen.clear();
        }
        else if (id !== null) {
            this._layers.delete(id);
            this._pulseGen.delete(id);
        }
        return this._recomputeTarget({ duration, easing: options.easing ?? easingName });
    }
    clear(options = {}) {
        if (options?.clearIgnored) {
            this.clearIgnoredTokens({ local: options.local, broadcast: options.broadcast });
        }
        return this.reset({ ...options, all: true });
    }
    toggle(scale, options = {}) {
        if (scale && typeof scale === 'object') {
            options = scale;
            scale = undefined;
        }
        const id = String(options.id ?? 'gm-toggle');
        if (this._layers.has(id) || this.isActive) {
            void this.reset({
                ...options,
                id: this._layers.has(id) ? id : undefined,
                all: !this._layers.has(id)
            });
            return false;
        }
        let target;
        if (options?.percent !== undefined) {
            const p = Number(options.percent);
            target = percentToScale(Number.isFinite(p) ? clamp(p, 1, 100) : 75, 75);
        }
        else if (scale !== undefined) {
            target = sanitizeScale(scale, 0.25);
        }
        else {
            target = readToggleScaleSetting();
        }
        const { percent: _ignoredPercent, ...rest } = options ?? {};
        void this.set(target, { ...rest, id });
        return true;
    }
    togglePercent(percent, options = {}) {
        const id = String(options.id ?? 'gm-toggle');
        if (this._layers.has(id) || this.isActive) {
            void this.reset({
                ...options,
                id: this._layers.has(id) ? id : undefined,
                all: !this._layers.has(id)
            });
            return false;
        }
        const n = Number(percent);
        const pct = percent !== undefined && Number.isFinite(n)
            ? clamp(n, 1, 100)
            : readTogglePercentSetting();
        const { percent: _ignoredPercent, ...rest } = options ?? {};
        void this.set(percentToScale(pct, 75), { ...rest, id });
        return true;
    }
    /* ── Internal Layer Resolution & Tick ── */
    _shouldBroadcast(options) {
        if (options?.local === true || options?.broadcast === false)
            return false;
        const g = globalThis.game;
        if (!g?.socket)
            return false;
        // Only GMs are authorized to broadcast global time-dilation to other clients
        return Boolean(g.user?.isGM);
    }
    _isAuthorizedSender(senderId) {
        const users = globalThis.game?.users;
        if (!users)
            return true;
        if (!senderId)
            return false;
        const user = typeof users.get === 'function'
            ? users.get(senderId)
            : (Array.isArray(users) ? users.find((u) => u?.id === senderId) : null);
        return Boolean(user?.isGM);
    }
    _handleRemoteMessage(payload) {
        if (!payload || typeof payload !== 'object')
            return;
        if (!this._isAuthorizedSender(payload.senderId))
            return;
        const opts = { ...(payload.options ?? {}), local: true, broadcast: false };
        switch (payload.action) {
            case 'set':
                void this.set(payload.scale, opts);
                break;
            case 'snap':
                void this.snap(payload.peakScale, opts);
                break;
            case 'reset':
                void this.reset(opts);
                break;
            case 'ignoreTokens':
                if (Array.isArray(payload.tokenIds)) {
                    this.ignoreTokens(payload.tokenIds, { local: true, broadcast: false });
                }
                break;
            case 'unignoreTokens':
                if (Array.isArray(payload.tokenIds)) {
                    this.unignoreTokens(payload.tokenIds, { local: true, broadcast: false });
                }
                break;
            case 'setIgnoredTokens':
                if (Array.isArray(payload.tokenIds)) {
                    this.setIgnoredTokens(payload.tokenIds, { local: true, broadcast: false });
                }
                break;
            case 'clearIgnoredTokens':
                this.clearIgnoredTokens({ local: true, broadcast: false });
                break;
        }
    }
    _applyLayerLocal(layer, rampOpts) {
        if (Math.abs(layer.scale - 1) <= EPSILON && layer.tint === null && !layer.affectCamera) {
            this._layers.delete(layer.id);
        }
        else {
            this._layers.set(layer.id, layer);
        }
        return this._recomputeTarget(rampOpts);
    }
    _resolveEffectiveLayer() {
        if (this._layers.size === 0) {
            return { scale: 1.0, affectCamera: false, affectAudio: true, tint: null, tintAlpha: 0 };
        }
        let maxPriority = -Infinity;
        for (const l of this._layers.values()) {
            if (l.priority > maxPriority)
                maxPriority = l.priority;
        }
        let hasSlow = false;
        let minSlow = 1.0;
        let maxFast = 1.0;
        let affectCamera = false;
        let affectAudio = false;
        let tint = null;
        let tintAlpha = 0;
        for (const l of this._layers.values()) {
            if (l.affectCamera)
                affectCamera = true;
            if (l.affectAudio !== false)
                affectAudio = true;
            if (l.tint !== null && l.tintAlpha > tintAlpha) {
                tint = l.tint;
                tintAlpha = l.tintAlpha;
            }
            if (l.priority !== maxPriority)
                continue;
            if (l.scale < 1 - EPSILON) {
                hasSlow = true;
                if (l.scale < minSlow)
                    minSlow = l.scale;
            }
            else if (l.scale > maxFast) {
                maxFast = l.scale;
            }
        }
        return {
            scale: hasSlow ? minSlow : maxFast,
            affectCamera,
            affectAudio,
            tint,
            tintAlpha
        };
    }
    _recomputeTarget(rampOpts) {
        const eff = this._resolveEffectiveLayer();
        this._targetScale = eff.scale;
        this._affectCamera = eff.affectCamera;
        this._affectAudio = eff.affectAudio;
        if (eff.tint !== null)
            this._tintTargetColor = eff.tint;
        this._tintTargetAlpha = eff.tintAlpha;
        // Resolve any superseded ramp promises so callers never hang
        if (this._ramp) {
            const prevResolvers = this._ramp.resolvers;
            this._ramp = null;
            for (const r of prevResolvers)
                r();
        }
        const startScale = rampOpts.from !== undefined ? rampOpts.from : this._scale;
        if (rampOpts.from !== undefined) {
            this._applyScaleImmediate(startScale);
        }
        const durationMs = Math.max(0, Number(rampOpts.duration) || 0);
        this._syncControlsButton();
        if (durationMs <= 0 || Math.abs(startScale - eff.scale) <= EPSILON) {
            this._applyScaleImmediate(eff.scale);
            if (this._needsTicker())
                this._ensureTicker();
            else
                this._stopTicker();
            return Promise.resolve();
        }
        return new Promise((resolve) => {
            this._ramp = {
                from: startScale,
                to: eff.scale,
                elapsedMs: 0,
                durationMs,
                ease: resolveEasing(rampOpts.easing),
                resolvers: [resolve]
            };
            this._ensureTicker();
        });
    }
    _needsTicker() {
        return this._ramp !== null
            || this._layers.size > 0
            || Math.abs(this._scale - 1) > EPSILON
            || this._timers.size > 0
            || this._tintCurrentAlpha > 0.002
            || this._tintTargetAlpha > 0.002;
    }
    _ensureTicker() {
        if (this._tickerRunning)
            return;
        const tk = globalThis.canvas?.app?.ticker;
        if (!tk || typeof tk.add !== 'function')
            return;
        this._lastTickMs = nowRealMs();
        this._tickerRunning = true;
        const prio = globalThis.PIXI?.UPDATE_PRIORITY?.HIGH ?? 25;
        tk.add(this._boundTick, undefined, prio);
    }
    _stopTicker() {
        if (!this._tickerRunning)
            return;
        this._tickerRunning = false;
        try {
            globalThis.canvas?.app?.ticker?.remove?.(this._boundTick);
        }
        catch { /* ticker already torn down */ }
    }
    /** Step one frame (also callable directly in headless unit tests via `rawDtMs`). */
    _tick(overrideRawDtMs) {
        const now = nowRealMs();
        let rawDtMs;
        if (typeof overrideRawDtMs === 'number' && Number.isFinite(overrideRawDtMs)) {
            rawDtMs = clamp(overrideRawDtMs, 0, MAX_RAW_DT_MS);
        }
        else {
            const appTicker = globalThis.canvas?.app?.ticker;
            const tickerElapsed = Number(appTicker?.elapsedMS);
            const measured = this._lastTickMs > 0 ? (now - this._lastTickMs) : 16.6667;
            rawDtMs = clamp(Number.isFinite(tickerElapsed) && tickerElapsed > 0 ? tickerElapsed : measured, 0, MAX_RAW_DT_MS);
        }
        this._lastTickMs = now;
        this._rawDeltaMS = rawDtMs;
        this._syncedMediaInTick = false;
        if (Math.abs(this._scale - 1) > EPSILON || this._ramp) {
            this._videoFullScanAccumMs += rawDtMs;
        }
        // 1) Expire TTL layers if any
        if (this._layers.size > 0) {
            let expired = false;
            for (const [id, layer] of this._layers) {
                if (layer.expiresAt !== null && now >= layer.expiresAt) {
                    this._layers.delete(id);
                    expired = true;
                }
            }
            if (expired) {
                void this._recomputeTarget({ duration: 240, easing: 'easeOutCubic' });
            }
        }
        // 2) Advance active scale ramp on REAL (unscaled) time so scale=0 can always unfreeze
        if (this._ramp) {
            const r = this._ramp;
            r.elapsedMs += rawDtMs;
            const p = r.durationMs > 0 ? clamp(r.elapsedMs / r.durationMs, 0, 1) : 1;
            if (p >= 1) {
                this._ramp = null;
                this._applyScaleImmediate(r.to);
                for (const res of r.resolvers)
                    res();
            }
            else {
                const nextScale = r.from + (r.to - r.from) * r.ease(p);
                this._applyScaleImmediate(nextScale);
            }
        }
        // 3) Advance virtual game clock & scaled timers
        const scaledDt = rawDtMs * this._scale;
        this._scaledDeltaMS = scaledDt;
        this._virtualNowMs += scaledDt;
        if (this._timers.size > 0 && scaledDt >= 0) {
            let ready = null;
            for (const entry of this._timers.values()) {
                if (entry.cancelled) {
                    this._timers.delete(entry.id);
                    continue;
                }
                entry.remainingMs -= scaledDt;
                if (entry.remainingMs <= 0) {
                    if (!ready)
                        ready = [];
                    ready.push(entry);
                }
            }
            if (ready) {
                for (let i = 0; i < ready.length; i++) {
                    const entry = ready[i];
                    if (entry.cancelled)
                        continue;
                    this._timers.delete(entry.id);
                    if (entry.ownerEffect) {
                        this._effectTimers.get(entry.ownerEffect)?.delete(entry);
                    }
                    try {
                        entry.fn();
                    }
                    catch (err) {
                        console.error(`${MODULE_ID} | time-dilation scaled timer failed:`, err);
                    }
                }
            }
        }
        // 4) Keep live canvas videos, Sequencer effects & active audio synchronized when active
        //    (skip duplicate pass if step 2 already synced media during a ramp on this same frame)
        if (!this._syncedMediaInTick) {
            if (Math.abs(this._scale - 1) > EPSILON) {
                const doFullScan = this._videoFullScanAccumMs >= VIDEO_FULL_SCAN_INTERVAL_MS;
                if (doFullScan)
                    this._videoFullScanAccumMs = 0;
                this._syncAllVideos(this._scale, doFullScan);
                if (this._affectAudio)
                    this._syncAllAudio(this._scale);
                else if (this._trackedAudioNodes.size > 0 || this._trackedAudioElements.size > 0)
                    this._restoreAllAudio();
            }
            else {
                this._videoFullScanAccumMs = 0;
                if (this._trackedVideos.size > 0)
                    this._restoreAllVideos();
                if (this._trackedAudioNodes.size > 0 || this._trackedAudioElements.size > 0)
                    this._restoreAllAudio();
            }
        }
        // 5) Update optional 1-pass GPU tint overlay
        this._updateTintOverlay(rawDtMs);
        // 6) Auto-idle ticker when everything is back to 1.0 and no scaled timers remain
        if (!this._needsTicker()) {
            this._stopTicker();
        }
    }
    _applyScaleImmediate(nextScale) {
        const clean = sanitizeScale(nextScale, 1);
        const prev = this._scale;
        if (clean !== prev) {
            // Rebase the simulation clock so the elapsed segment is integrated with the OLD scale
            const realNow = nowRealMs();
            this._simAnchorValue += (realNow - this._simAnchorReal) * prev;
            this._simAnchorReal = realNow;
        }
        this._scale = clean;
        // Apply native PIXI.Ticker.speed to app ticker, CanvasAnimation ticker, and PIXI.Ticker.shared
        const appTicker = globalThis.canvas?.app?.ticker;
        if (appTicker && typeof appTicker.speed === 'number') {
            appTicker.speed = clean;
        }
        const animTicker = globalThis.foundry?.canvas?.animation?.CanvasAnimation?.ticker;
        if (animTicker && animTicker !== appTicker && typeof animTicker.speed === 'number') {
            animTicker.speed = clean;
        }
        const sharedTicker = globalThis.PIXI?.Ticker?.shared;
        if (sharedTicker && sharedTicker !== appTicker && typeof sharedTicker.speed === 'number') {
            sharedTicker.speed = clean;
        }
        // Immediately sync videos & audio on scale changes (full scan on first entry, when ramp finishes, or every 250ms during long ramps)
        this._syncedMediaInTick = true;
        if (Math.abs(clean - 1) > EPSILON) {
            const needFull = Math.abs(prev - 1) <= EPSILON || !this._ramp || this._videoFullScanAccumMs >= VIDEO_FULL_SCAN_INTERVAL_MS;
            if (needFull)
                this._videoFullScanAccumMs = 0;
            this._syncAllVideos(clean, needFull);
            if (this._affectAudio)
                this._syncAllAudio(clean);
            else if (this._trackedAudioNodes.size > 0 || this._trackedAudioElements.size > 0)
                this._restoreAllAudio();
        }
        else {
            this._videoFullScanAccumMs = 0;
            if (this._trackedVideos.size > 0)
                this._restoreAllVideos();
            if (this._trackedAudioNodes.size > 0 || this._trackedAudioElements.size > 0)
                this._restoreAllAudio();
        }
        if (Math.abs(clean - prev) > EPSILON && this._listeners.size > 0) {
            const nextPct = scaleToPercent(clean);
            const prevPct = scaleToPercent(prev);
            for (const fn of [...this._listeners]) {
                try {
                    fn(clean, prev, nextPct, prevPct);
                }
                catch (err) {
                    console.error(`${MODULE_ID} | time.onChange listener failed:`, err);
                }
            }
        }
    }
    /* ── Video & Sequencer Synchronization ── */
    _isVideoElement(el) {
        if (!el || typeof el !== 'object')
            return false;
        if (typeof HTMLVideoElement !== 'undefined' && el instanceof HTMLVideoElement)
            return true;
        return el.tagName === 'VIDEO' && typeof el.playbackRate === 'number';
    }
    _extractEffectVideo(effect) {
        if (!effect || typeof effect !== 'object')
            return null;
        const sp = effect.sprite;
        if (!sp)
            return null;
        if (this._isVideoElement(sp.video))
            return sp.video;
        const src = sp.texture?.baseTexture?.resource?.source;
        if (this._isVideoElement(src))
            return src;
        return null;
    }
    _applyVideoScale(video, scale, explicitBaseRate) {
        if (!video || this._exemptObjects.has(video) || this._ignoredVideoScratch.has(video))
            return;
        let st = this._videoStates.get(video);
        if (!st) {
            const inferred = Number.isFinite(explicitBaseRate) && explicitBaseRate > 0
                ? explicitBaseRate
                : (Number.isFinite(video.playbackRate) && video.playbackRate > 0 ? video.playbackRate : 1);
            st = { baseRate: inferred, pausedByUs: false };
            this._videoStates.set(video, st);
            this._trackedVideos.add(video);
        }
        else if (Number.isFinite(explicitBaseRate) && explicitBaseRate > 0) {
            st.baseRate = explicitBaseRate;
        }
        const desired = st.baseRate * scale;
        if (desired < MIN_VIDEO_PLAYBACK_RATE) {
            if (!video.paused) {
                try {
                    video.pause?.();
                }
                catch { /* ignore */ }
                st.pausedByUs = true;
            }
        }
        else {
            const clamped = clamp(desired, MIN_VIDEO_PLAYBACK_RATE, MAX_VIDEO_PLAYBACK_RATE);
            if (Math.abs(video.playbackRate - clamped) > 0.005) {
                try {
                    video.playbackRate = clamped;
                }
                catch { /* ignore */ }
            }
            if (st.pausedByUs) {
                st.pausedByUs = false;
                try {
                    const p = video.play?.();
                    if (p && typeof p.catch === 'function')
                        p.catch(() => { });
                }
                catch { /* ignore */ }
            }
        }
    }
    _restoreSingleVideo(video) {
        const st = this._videoStates.get(video);
        if (!st)
            return;
        this._videoStates.delete(video);
        this._trackedVideos.delete(video);
        try {
            const clamped = clamp(st.baseRate, MIN_VIDEO_PLAYBACK_RATE, MAX_VIDEO_PLAYBACK_RATE);
            if (Math.abs(video.playbackRate - clamped) > 0.005) {
                video.playbackRate = clamped;
            }
            if (st.pausedByUs) {
                const p = video.play?.();
                if (p && typeof p.catch === 'function')
                    p.catch(() => { });
            }
        }
        catch { /* ignore destroyed video */ }
    }
    _restoreAllVideos() {
        for (const video of this._trackedVideos) {
            this._restoreSingleVideo(video);
        }
        this._trackedVideos.clear();
    }
    _syncSequencerEffect(effect, scale = this._scale) {
        if (!effect || effect._ended || effect.destroyed)
            return;
        const exempt = this.isExempt(effect);
        const baseRate = Number(effect.__ssTimeBaseRate ?? effect.data?.playbackRate) || 1;
        effect.__ssTimeBaseRate = baseRate;
        const video = this._extractEffectVideo(effect);
        if (video) {
            if (exempt) {
                this._ignoredVideoScratch.add(video);
                this._restoreSingleVideo(video);
                return;
            }
            if (Math.abs(scale - 1) <= EPSILON) {
                this._restoreSingleVideo(video);
            }
            else {
                this._applyVideoScale(video, scale, baseRate);
            }
        }
    }
    _syncAllVideos(scale, fullScan = true) {
        this._ignoredVideoScratch.clear();
        const tokensLayer = globalThis.canvas?.tokens;
        const tokens = tokensLayer?.placeables;
        if (this._ignoredTokenIds.size > 0) {
            if (typeof tokensLayer?.get === 'function') {
                for (const tokId of this._ignoredTokenIds) {
                    const tok = tokensLayer.get(tokId);
                    const src = tok?.mesh?.texture?.baseTexture?.resource?.source;
                    if (this._isVideoElement(src)) {
                        this._ignoredVideoScratch.add(src);
                        this._restoreSingleVideo(src);
                    }
                }
            }
            else if (Array.isArray(tokens)) {
                for (let i = 0; i < tokens.length; i++) {
                    const tok = tokens[i];
                    const tokId = tok?.id ?? tok?.document?.id;
                    if (tokId && this._ignoredTokenIds.has(tokId)) {
                        const src = tok?.mesh?.texture?.baseTexture?.resource?.source;
                        if (this._isVideoElement(src)) {
                            this._ignoredVideoScratch.add(src);
                            this._restoreSingleVideo(src);
                        }
                    }
                }
            }
        }
        // 1) All live Sequencer effects (JB2A, Eskie, Showstopper WebM, etc.)
        const seqEffects = globalThis.Sequencer?.EffectManager?.effects;
        if (Array.isArray(seqEffects)) {
            for (let i = 0; i < seqEffects.length; i++) {
                this._syncSequencerEffect(seqEffects[i], scale);
            }
        }
        if (!fullScan) {
            // Fast steady-state path: update only already-discovered video elements (O(active videos) instead of O(all textures))
            for (const video of this._trackedVideos) {
                this._applyVideoScale(video, scale);
            }
            this._ignoredVideoScratch.clear();
            return;
        }
        // 2) PIXI BaseTextureCache video resources (covers scene background, tiles, tokens, FXMaster, etc.)
        const btCache = globalThis.PIXI?.utils?.BaseTextureCache;
        if (btCache && typeof btCache === 'object') {
            for (const key in btCache) {
                const src = btCache[key]?.resource?.source;
                if (this._isVideoElement(src)) {
                    this._applyVideoScale(src, scale);
                }
            }
        }
        // 3) Direct scan of live scene tiles & tokens in case a video texture isn't cached in BaseTextureCache
        const tiles = globalThis.canvas?.tiles?.placeables;
        if (Array.isArray(tiles)) {
            for (let i = 0; i < tiles.length; i++) {
                const src = tiles[i]?.mesh?.texture?.baseTexture?.resource?.source;
                if (this._isVideoElement(src))
                    this._applyVideoScale(src, scale);
            }
        }
        if (Array.isArray(tokens)) {
            for (let i = 0; i < tokens.length; i++) {
                const tok = tokens[i];
                const tokId = tok?.id ?? tok?.document?.id;
                if (tokId && this._ignoredTokenIds.has(tokId))
                    continue;
                const src = tok?.mesh?.texture?.baseTexture?.resource?.source;
                if (this._isVideoElement(src))
                    this._applyVideoScale(src, scale);
            }
        }
        this._ignoredVideoScratch.clear();
    }
    /* ── Real-Time Audio Synchronization (WebAudio BufferSource + Foundry Sound + HTMLAudio) ── */
    _isAudioElement(el) {
        if (!el || typeof el !== 'object')
            return false;
        const AudioCtor = globalThis.HTMLAudioElement;
        if (typeof AudioCtor === 'function' && el instanceof AudioCtor)
            return true;
        return el.tagName === 'AUDIO' && typeof el.playbackRate === 'number';
    }
    _isAudioBufferSourceNode(node) {
        if (!node || typeof node !== 'object')
            return false;
        const NodeCtor = globalThis.AudioBufferSourceNode;
        if (typeof NodeCtor === 'function' && node instanceof NodeCtor)
            return true;
        return Boolean(node.playbackRate && typeof node.playbackRate.value === 'number' && typeof node.start === 'function');
    }
    trackAudioNode(node) {
        if (!this._isAudioBufferSourceNode(node) || this._exemptObjects.has(node))
            return;
        if (!this._audioNodeStates.has(node)) {
            const baseRate = Number.isFinite(node.playbackRate?.value) && node.playbackRate.value > 0
                ? node.playbackRate.value
                : 1;
            const st = { baseRate, pausedByUs: false, cleanupBound: false };
            this._audioNodeStates.set(node, st);
            this._trackedAudioNodes.add(node);
            if (typeof node.addEventListener === 'function') {
                st.cleanupBound = true;
                try {
                    node.addEventListener('ended', () => {
                        this._trackedAudioNodes.delete(node);
                        this._audioNodeStates.delete(node);
                    }, { once: true });
                }
                catch { /* ignore mock nodes */ }
            }
        }
        if (this._affectAudio && Math.abs(this._scale - 1) > EPSILON) {
            this._applyAudioBufferNodeScale(node, this._scale);
        }
    }
    _applyAudioBufferNodeScale(node, scale) {
        if (!this._isAudioBufferSourceNode(node) || this._exemptObjects.has(node))
            return;
        let st = this._audioNodeStates.get(node);
        if (!st) {
            const baseRate = Number.isFinite(node.playbackRate?.value) && node.playbackRate.value > 0
                ? node.playbackRate.value
                : 1;
            st = { baseRate, pausedByUs: false, cleanupBound: false };
            this._audioNodeStates.set(node, st);
            this._trackedAudioNodes.add(node);
            if (typeof node.addEventListener === 'function') {
                st.cleanupBound = true;
                try {
                    node.addEventListener('ended', () => {
                        this._trackedAudioNodes.delete(node);
                        this._audioNodeStates.delete(node);
                    }, { once: true });
                }
                catch { /* ignore mock nodes */ }
            }
        }
        // WebAudio AudioBufferSourceNode natively supports playbackRate === 0 (true audio freeze)
        const desired = clamp(st.baseRate * scale, 0, MAX_AUDIO_PLAYBACK_RATE);
        const param = node.playbackRate;
        if (st.lastAppliedRate !== undefined &&
            Math.abs(st.lastAppliedRate - desired) <= 0.002 &&
            Math.abs(param.value - desired) <= 0.002) {
            return;
        }
        try {
            const now = node.context?.currentTime;
            if (Number.isFinite(now) && typeof param.cancelScheduledValues === 'function' && typeof param.setValueAtTime === 'function') {
                param.cancelScheduledValues(now);
                param.setValueAtTime(desired, now);
            }
            if (Math.abs(param.value - desired) > 0.002) {
                param.value = desired;
            }
            st.lastAppliedRate = desired;
        }
        catch { /* ignore stopped or detached AudioBufferSourceNode */ }
    }
    _applyAudioElementScale(el, scale) {
        if (!this._isAudioElement(el) || this._exemptObjects.has(el))
            return;
        let st = this._audioElementStates.get(el);
        if (!st) {
            const baseRate = Number.isFinite(el.playbackRate) && el.playbackRate > 0 ? el.playbackRate : 1;
            const origPreservesPitch = typeof el.preservesPitch === 'boolean' ? el.preservesPitch : true;
            st = { baseRate, pausedByUs: false, origPreservesPitch, pitchDisabled: false, cleanupBound: false };
            this._audioElementStates.set(el, st);
            this._trackedAudioElements.add(el);
            if (typeof el.addEventListener === 'function') {
                st.cleanupBound = true;
                try {
                    el.addEventListener('ended', () => {
                        this._restoreSingleAudioElement(el);
                    }, { once: true });
                }
                catch { /* ignore mock elements */ }
            }
        }
        // Disable pitch preservation once on dilation entry so slow-mo / speed-up shifts pitch naturally like cinema tape
        if (!st.pitchDisabled) {
            st.pitchDisabled = true;
            try {
                if ('preservesPitch' in el)
                    el.preservesPitch = false;
                if ('mozPreservesPitch' in el)
                    el.mozPreservesPitch = false;
                if ('webkitPreservesPitch' in el)
                    el.webkitPreservesPitch = false;
            }
            catch { /* ignore */ }
        }
        const desired = st.baseRate * scale;
        if (desired < MIN_AUDIO_PLAYBACK_RATE) {
            if (!el.paused) {
                try {
                    el.pause?.();
                }
                catch { /* ignore */ }
                st.pausedByUs = true;
            }
        }
        else {
            const clamped = clamp(desired, MIN_AUDIO_PLAYBACK_RATE, MAX_AUDIO_PLAYBACK_RATE);
            if (Math.abs(el.playbackRate - clamped) > 0.005) {
                try {
                    el.playbackRate = clamped;
                }
                catch { /* ignore */ }
            }
            if (st.pausedByUs) {
                st.pausedByUs = false;
                try {
                    const p = el.play?.();
                    if (p && typeof p.catch === 'function')
                        p.catch(() => { });
                }
                catch { /* ignore */ }
            }
        }
    }
    _restoreSingleAudioNode(node) {
        const st = this._audioNodeStates.get(node);
        if (!st)
            return;
        this._audioNodeStates.delete(node);
        this._trackedAudioNodes.delete(node);
        try {
            const clamped = clamp(st.baseRate, 0.01, MAX_AUDIO_PLAYBACK_RATE);
            const param = node.playbackRate;
            const now = node.context?.currentTime;
            if (Number.isFinite(now) && typeof param.cancelScheduledValues === 'function' && typeof param.setValueAtTime === 'function') {
                param.cancelScheduledValues(now);
                param.setValueAtTime(clamped, now);
            }
            param.value = clamped;
        }
        catch { /* ignore ended node */ }
    }
    _restoreSingleAudioElement(el) {
        const st = this._audioElementStates.get(el);
        if (!st)
            return;
        this._audioElementStates.delete(el);
        this._trackedAudioElements.delete(el);
        try {
            const clamped = clamp(st.baseRate, MIN_AUDIO_PLAYBACK_RATE, MAX_AUDIO_PLAYBACK_RATE);
            if (Math.abs(el.playbackRate - clamped) > 0.005) {
                el.playbackRate = clamped;
            }
            if (typeof st.origPreservesPitch === 'boolean') {
                if ('preservesPitch' in el)
                    el.preservesPitch = st.origPreservesPitch;
                if ('mozPreservesPitch' in el)
                    el.mozPreservesPitch = st.origPreservesPitch;
                if ('webkitPreservesPitch' in el)
                    el.webkitPreservesPitch = st.origPreservesPitch;
            }
            if (st.pausedByUs && !el.ended) {
                const p = el.play?.();
                if (p && typeof p.catch === 'function')
                    p.catch(() => { });
            }
        }
        catch { /* ignore */ }
    }
    _restoreAllAudio() {
        for (const node of this._trackedAudioNodes) {
            this._restoreSingleAudioNode(node);
        }
        this._trackedAudioNodes.clear();
        for (const el of this._trackedAudioElements) {
            this._restoreSingleAudioElement(el);
        }
        this._trackedAudioElements.clear();
    }
    _syncSoundInstance(sound, scale = this._scale) {
        if (!sound || typeof sound !== 'object' || this._exemptObjects.has(sound))
            return;
        if (sound.sourceNode && this._isAudioBufferSourceNode(sound.sourceNode)) {
            if (Math.abs(scale - 1) <= EPSILON)
                this._restoreSingleAudioNode(sound.sourceNode);
            else
                this._applyAudioBufferNodeScale(sound.sourceNode, scale);
        }
        if (sound.element && this._isAudioElement(sound.element)) {
            if (Math.abs(scale - 1) <= EPSILON)
                this._restoreSingleAudioElement(sound.element);
            else
                this._applyAudioElementScale(sound.element, scale);
        }
    }
    _syncAllAudio(scale) {
        if (!this._affectAudio)
            return;
        // 1) All active Foundry v14 Sound instances (AudioHelper.play, game.audio.play, Sequencer sounds, playlists, ambient)
        const playing = globalThis.game?.audio?.playing;
        if (playing && typeof playing.values === 'function') {
            for (const sound of playing.values()) {
                this._syncSoundInstance(sound, scale);
            }
        }
        // 2) All tracked WebAudio BufferSource nodes (covers direct WebAudio playback & Sound buffer nodes)
        for (const node of this._trackedAudioNodes) {
            this._applyAudioBufferNodeScale(node, scale);
        }
        // 3) All tracked HTMLAudioElements
        for (const el of this._trackedAudioElements) {
            if (el?.ended) {
                this._restoreSingleAudioElement(el);
            }
            else {
                this._applyAudioElementScale(el, scale);
            }
        }
    }
    /* ── Optional 1-Pass GPU Tint Overlay (0 FBO, 2 Triangles, 0 Cost When Idle) ── */
    _ensureTintSprite() {
        if (this._tintSprite && !this._tintSprite.destroyed)
            return this._tintSprite;
        const parent = globalThis.canvas?.interface ?? globalThis.canvas?.effects;
        const PIXIObj = globalThis.PIXI;
        if (!parent || !PIXIObj?.Sprite || !PIXIObj?.Texture?.WHITE)
            return null;
        const pad = 1800;
        const dims = globalThis.canvas?.dimensions ?? { width: 4000, height: 4000 };
        const sp = new PIXIObj.Sprite(PIXIObj.Texture.WHITE);
        sp.name = 'ss-time-dilation-tint';
        sp.zIndex = 5;
        sp.tint = this._tintTargetColor;
        sp.blendMode = PIXIObj.BLEND_MODES?.MULTIPLY ?? 2;
        sp.alpha = 0;
        sp.visible = false;
        sp.eventMode = 'none';
        sp.position.set(-pad, -pad);
        sp.width = (dims.width || 4000) + pad * 2;
        sp.height = (dims.height || 4000) + pad * 2;
        parent.addChild(sp);
        this._tintSprite = sp;
        return sp;
    }
    _updateTintOverlay(rawDtMs) {
        const dtSec = rawDtMs / 1000;
        const rate = this._tintTargetAlpha > this._tintCurrentAlpha ? 7.5 : 9.5;
        this._tintCurrentAlpha += (this._tintTargetAlpha - this._tintCurrentAlpha) * Math.min(1, dtSec * rate);
        if (Math.abs(this._tintTargetAlpha - this._tintCurrentAlpha) < 0.002) {
            this._tintCurrentAlpha = this._tintTargetAlpha;
        }
        if (this._tintCurrentAlpha <= 0.002) {
            if (this._tintSprite && !this._tintSprite.destroyed) {
                this._tintSprite.alpha = 0;
                this._tintSprite.visible = false;
            }
            return;
        }
        const sp = this._ensureTintSprite();
        if (!sp)
            return;
        sp.tint = this._tintTargetColor;
        sp.alpha = this._tintCurrentAlpha;
        sp.visible = true;
    }
    _destroyTintSprite() {
        if (!this._tintSprite)
            return;
        try {
            this._tintSprite.parent?.removeChild?.(this._tintSprite);
            if (!this._tintSprite.destroyed)
                this._tintSprite.destroy();
        }
        catch { /* ignore */ }
        this._tintSprite = null;
        this._tintCurrentAlpha = 0;
        this._tintTargetAlpha = 0;
    }
    _syncControlsButton() {
        const active = this.isActive;
        if (active === this._lastControlActive)
            return;
        this._lastControlActive = active;
        try {
            const ctrl = globalThis.ui?.controls;
            if (ctrl && typeof ctrl.render === 'function' && globalThis.game?.user?.isGM) {
                ctrl.render();
            }
        }
        catch { /* ignore */ }
    }
    /* ── Hard Teardown (Scene Change) ── */
    teardown() {
        if (this._ramp) {
            const resolvers = this._ramp.resolvers;
            this._ramp = null;
            for (const r of resolvers)
                r();
        }
        this._layers.clear();
        this._pulseGen.clear();
        this._ignoredTokenIds.clear();
        this._ignoredVideoScratch.clear();
        this._affectCamera = false;
        this._affectAudio = true;
        this._targetScale = 1.0;
        // Cancel all pending scaled timers
        for (const entry of this._timers.values()) {
            entry.cancelled = true;
        }
        this._timers.clear();
        this._restoreAllVideos();
        this._restoreAllAudio();
        this._destroyTintSprite();
        this._applyScaleImmediate(1.0);
        this._stopTicker();
        this._syncControlsButton();
    }
}
export const timeController = new TimeDilationController();
/* ─── Sequencer Prototype Bridge ─── */
function patchSequencerEffectPrototype(effectInstance) {
    if (!effectInstance || typeof effectInstance !== 'object')
        return;
    let proto = Object.getPrototypeOf(effectInstance);
    // Walk up to base CanvasEffect prototype (PersistentCanvasEffect inherits from CanvasEffect)
    while (proto && proto !== Object.prototype) {
        if (Object.prototype.hasOwnProperty.call(proto, '_setTimeout'))
            break;
        proto = Object.getPrototypeOf(proto);
    }
    if (!proto || proto === Object.prototype || proto[PROTO_PATCHED])
        return;
    proto[PROTO_PATCHED] = true;
    const origSetTimeout = proto._setTimeout;
    const origDestroy = proto._destroyDependencies;
    const origCalcDuration = proto._calculateDuration;
    const origPlayMedia = proto.playMedia;
    const origFadeOut = proto._fadeOut;
    const origScaleOut = proto._scaleOut;
    const origRotateOut = proto._rotateOut;
    if (typeof origSetTimeout === 'function') {
        proto._setTimeout = function patchedSetTimeout(fn, ms) {
            if (this._ended || this.destroyed)
                return null;
            if (timeController.isExempt(this)) {
                return origSetTimeout.call(this, fn, ms);
            }
            const delay = Number(ms);
            if (!Number.isFinite(delay) || delay <= 0) {
                return origSetTimeout.call(this, fn, ms);
            }
            // Run effect timers on Showstopper's scaled simulation clock so slow-mo / speed-up
            // dynamically stretches or accelerates effect lifetimes in real time without clipping.
            return timeController.setTimeout(() => {
                if (this._ended || this.destroyed)
                    return;
                fn();
            }, delay, this);
        };
    }
    if (typeof origDestroy === 'function') {
        proto._destroyDependencies = function patchedDestroyDependencies(...args) {
            timeController.clearTimersForEffect(this);
            const video = timeController._extractEffectVideo(this);
            if (video)
                timeController._restoreSingleVideo(video);
            return origDestroy.apply(this, args);
        };
    }
    if (typeof origCalcDuration === 'function') {
        proto._calculateDuration = function patchedCalcDuration(...args) {
            const res = origCalcDuration.apply(this, args);
            this.__ssTimeBaseRate = Number(this.data?.playbackRate) || 1;
            if (timeController.isActive) {
                timeController._syncSequencerEffect(this);
            }
            return res;
        };
    }
    if (typeof origPlayMedia === 'function') {
        proto.playMedia = function patchedPlayMedia(...args) {
            const res = origPlayMedia.apply(this, args);
            if (timeController.isActive) {
                timeController._syncSequencerEffect(this);
                if (res && typeof res.then === 'function') {
                    res.then(() => {
                        if (!this._ended && !this.destroyed && timeController.isActive) {
                            timeController._syncSequencerEffect(this);
                        }
                    }).catch(() => { });
                }
            }
            return res;
        };
    }
    // SequencerAnimationEngine checks `delay` using unscaled `ticker.elapsedMS` while advancing
    // animation `duration` with scaled `ticker.deltaMS`. Deferring out-animations via `_setTimeout`
    // keeps `.fadeOut()`, `.scaleOut()`, and `.rotateOut()` perfectly aligned with scaled lifetimes
    // for both normal effects (`immediate === false`) and PersistentCanvasEffect.endEffect(extraEndDuration).
    const wrapOutAnim = (origFn, dataKey) => {
        if (typeof origFn !== 'function')
            return origFn;
        return function patchedOutAnim(immediate = false) {
            if (timeController.isExempt(this)) {
                return origFn.call(this, immediate);
            }
            const isNumImmediate = typeof immediate === 'number' && Number.isFinite(immediate);
            if (immediate !== false && !isNumImmediate) {
                return origFn.call(this, immediate);
            }
            const cfg = this.data?.[dataKey];
            if (!cfg || !this.sprite)
                return 0;
            const baseDur = isNumImmediate ? immediate : (Number(this._totalDuration) || 0);
            const dur = Number(cfg.duration) || 0;
            const cfgDelay = Number(cfg.delay) || 0;
            const delay = Math.max(baseDur - dur + cfgDelay, 0);
            if (delay <= 20) {
                return origFn.call(this, immediate);
            }
            this._setTimeout(() => {
                if (this._ended || this.destroyed || !this.sprite)
                    return;
                // Pass `dur - cfgDelay` (can be negative when cfgDelay > dur) so Sequencer computes
                // `Math.max(immediate - dur + cfgDelay, 0) === 0` with zero unscaled residual delay.
                origFn.call(this, dur - cfgDelay);
            }, delay);
            return dur + delay;
        };
    };
    if (typeof origFadeOut === 'function')
        proto._fadeOut = wrapOutAnim(origFadeOut, 'fadeOut');
    if (typeof origScaleOut === 'function')
        proto._scaleOut = wrapOutAnim(origScaleOut, 'scaleOut');
    if (typeof origRotateOut === 'function')
        proto._rotateOut = wrapOutAnim(origRotateOut, 'rotateOut');
}
function patchSequencerWaitSection() {
    const SeqCtor = globalThis.Sequence;
    if (typeof SeqCtor !== 'function')
        return;
    try {
        const probe = new SeqCtor().wait(1);
        const sec = probe?.sections?.[0];
        if (!sec || typeof sec !== 'object')
            return;
        const proto = Object.getPrototypeOf(sec);
        if (!proto || proto === Object.prototype || proto[WAIT_SECTION_PATCHED])
            return;
        const origRun = proto.run;
        if (typeof origRun !== 'function')
            return;
        proto[WAIT_SECTION_PATCHED] = true;
        proto.run = async function patchedWaitRun(...args) {
            const dur = Number(this._waitDuration);
            if (!Number.isFinite(dur) || dur <= 0 || timeController.isExempt(this)) {
                return origRun.apply(this, args);
            }
            await timeController.wait(dur);
        };
    }
    catch { /* never break Sequencer initialization */ }
}
export function installAudioBridge() {
    let installed = false;
    // 1) Wrap Foundry v14 foundry.audio.Sound.prototype._play via libWrapper so every Sound starts at current timeScale immediately
    const SoundCls = globalThis.foundry?.audio?.Sound;
    if (SoundCls?.prototype && !SoundCls.prototype[SOUND_PATCHED] && typeof globalThis.libWrapper?.register === 'function') {
        if (typeof SoundCls.prototype._play === 'function') {
            SoundCls.prototype[SOUND_PATCHED] = true;
            globalThis.libWrapper.register(MODULE_ID, 'foundry.audio.Sound.prototype._play', function patchedSoundPlay(wrapped, ...args) {
                const res = wrapped.apply(this, args);
                try {
                    if (this.sourceNode && timeController._isAudioBufferSourceNode(this.sourceNode)) {
                        timeController.trackAudioNode(this.sourceNode);
                    }
                    if (timeController.isActive && timeController.affectAudio) {
                        timeController._syncSoundInstance(this, timeController.scale);
                    }
                }
                catch { /* never break Foundry audio playback */ }
                return res;
            }, 'WRAPPER');
            installed = true;
        }
    }
    // 2) Patch BaseAudioContext.prototype.createBufferSource so any WebAudio buffer sound scales in real time
    const BaseCtx = globalThis.BaseAudioContext ?? globalThis.AudioContext;
    if (BaseCtx?.prototype && !BaseCtx.prototype[AUDIO_CTX_PATCHED]) {
        const origCreate = BaseCtx.prototype.createBufferSource;
        if (typeof origCreate === 'function') {
            BaseCtx.prototype[AUDIO_CTX_PATCHED] = true;
            BaseCtx.prototype.createBufferSource = function patchedCreateBufferSource(...args) {
                const node = origCreate.apply(this, args);
                try {
                    if (node)
                        timeController.trackAudioNode(node);
                }
                catch { /* ignore */ }
                return node;
            };
            installed = true;
        }
    }
    return installed;
}
export function installSequencerBridge() {
    const em = globalThis.Sequencer?.EffectManager;
    patchSequencerWaitSection();
    if (!em)
        return false;
    // Patch immediately if any effect is already live
    if (Array.isArray(em.effects) && em.effects.length > 0) {
        patchSequencerEffectPrototype(em.effects[0]);
    }
    if (typeof em._playEffect === 'function' && !em[EFFECT_MANAGER_PATCHED] && typeof globalThis.libWrapper?.register === 'function') {
        em[EFFECT_MANAGER_PATCHED] = true;
        globalThis.libWrapper.register(MODULE_ID, 'Sequencer.EffectManager._playEffect', function patchedPlayEffect(wrapped, ...args) {
            const result = wrapped.apply(this, args);
            // `_playEffect` synchronously creates the CanvasEffect and adds it to `em.effects`
            // before awaiting `_loadFile()`, so we can patch its prototype before the first timer/media runs.
            try {
                const list = em.effects;
                if (Array.isArray(list) && list.length > 0) {
                    const newest = list[list.length - 1];
                    patchSequencerEffectPrototype(newest);
                    if (timeController.isActive) {
                        timeController._syncSequencerEffect(newest);
                    }
                }
            }
            catch { /* never break Sequencer playback */ }
            return result;
        }, 'WRAPPER');
    }
    return true;
}
/* ─── Foundry v14 CanvasAnimation Bridge (Per-Token Time Ignore) ─── */
export function installCanvasAnimationBridge() {
    const CanvasAnimCls = globalThis.foundry?.canvas?.animation?.CanvasAnimation
        ?? globalThis.CanvasAnimation;
    if (!CanvasAnimCls || typeof CanvasAnimCls.animate !== 'function')
        return false;
    // Wrap any animations already in flight before bridge installation
    if (CanvasAnimCls.animations && typeof CanvasAnimCls.animations === 'object') {
        for (const key of Reflect.ownKeys(CanvasAnimCls.animations)) {
            const existing = CanvasAnimCls.animations[key];
            if (existing && !existing[CANVAS_ANIM_ENTRY_WRAPPED]) {
                const tokId = timeController._resolveCanvasAnimationTokenId(existing.attributes, existing);
                const prevFn = existing.fn;
                timeController._wrapCanvasAnimationEntry(existing, tokId, CanvasAnimCls, 0);
                if (prevFn && existing.fn !== prevFn && CanvasAnimCls.ticker?.remove && CanvasAnimCls.ticker?.add) {
                    try {
                        CanvasAnimCls.ticker.remove(prevFn, existing.context);
                        CanvasAnimCls.ticker.add(existing.fn, existing.context);
                    }
                    catch { /* ignore */ }
                }
            }
        }
    }
    if (CanvasAnimCls[CANVAS_ANIM_PATCHED])
        return true;
    const ok = registerCanvasAnimationMiddleware((ctx, attributes, options = {}, next) => {
        const resolvedName = options?.name || Symbol('CanvasAnimation');
        const nextOptions = options?.name ? options : { ...options, name: resolvedName };
        const associatedTokenId = timeController._resolveCanvasAnimationTokenId(attributes, nextOptions);
        const hasWait = nextOptions?.wait instanceof Promise;
        const carryTime = Number(nextOptions?.time) || 0;
        const isExemptNow = timeController.isActive && ((associatedTokenId !== null && timeController.isTokenIdIgnored(associatedTokenId))
            || timeController.isExempt(nextOptions?.context));
        const tk = ctx?.ticker;
        const needSyncSpeedRestore = isExemptNow
            && !hasWait
            && carryTime > 0
            && tk && typeof tk.speed === 'number' && tk.speed !== 1;
        const savedSpeed = needSyncSpeedRestore ? tk.speed : 1;
        if (needSyncSpeedRestore)
            tk.speed = 1;
        let promise;
        try {
            promise = next(attributes, nextOptions);
        }
        finally {
            if (needSyncSpeedRestore)
                tk.speed = savedSpeed;
        }
        const anim = ctx?.animations?.[resolvedName];
        if (anim) {
            const pendingWaitCarryMs = hasWait && carryTime > 0 ? carryTime : 0;
            timeController._wrapCanvasAnimationEntry(anim, associatedTokenId, ctx ?? CanvasAnimCls, pendingWaitCarryMs);
        }
        return promise;
    });
    if (ok)
        CanvasAnimCls[CANVAS_ANIM_PATCHED] = true;
    return ok;
}
/* ─── Helpers Exported for Showstopper Subsystems ─── */
export function getTimeScale() {
    return timeController.scale;
}
export function getTimePercent() {
    return timeController.percent;
}
export function isTokenTimeIgnored(token) {
    return timeController.isTokenIgnored(token);
}
export function getTokenTimeScale(token) {
    return timeController.getTokenScale(token);
}
/**
 * Scaled simulation clock (ms). Use instead of `performance.now()` / `Date.now()` for any
 * canvas animation that computes progress from a start timestamp.
 */
export function simNowMs() {
    return timeController.simNow();
}
/**
 * Unscaled frame delta in ms (for camera responsiveness and FPS-based adaptive quality monitors
 * that should NOT be fooled by slow-motion or speed-up).
 */
export function getRawDeltaMS(fallback = 16.6667) {
    const tk = globalThis.canvas?.app?.ticker;
    const elapsed = Number(tk?.elapsedMS);
    if (Number.isFinite(elapsed) && elapsed > 0)
        return clamp(elapsed, 0, MAX_RAW_DT_MS);
    return fallback;
}
/**
 * Scaled frame delta in ms (respects global time dilation and returns 0 during freeze).
 */
export function getScaledDeltaMS(fallback = 16.6667) {
    const tk = globalThis.canvas?.app?.ticker;
    if (tk && typeof tk.deltaMS === 'number' && Number.isFinite(tk.deltaMS)) {
        return clamp(tk.deltaMS, 0, MAX_RAW_DT_MS * MAX_SCALE);
    }
    return fallback * timeController.scale;
}
/**
 * Token-aware frame delta in ms: returns unscaled `getRawDeltaMS` when `token` is in the
 * time-dilation ignore list so ignored tokens animate at full 1.0x speed even during a freeze.
 */
export function getTokenScaledDeltaMS(token, fallback = 16.6667) {
    if (timeController.isTokenIgnored(token))
        return getRawDeltaMS(fallback);
    return getScaledDeltaMS(fallback);
}
export function waitForToken(token, ms) {
    return timeController.waitForToken(token, ms);
}
/**
 * Camera frame delta in seconds: stays responsive during slow-mo/freeze unless a time layer
 * explicitly sets `affectCamera: true`.
 */
export function getCameraDeltaSec(maxFrameDt = 0.05) {
    if (timeController.affectCamera) {
        return Math.min(getScaledDeltaMS(16.6667) / 1000, maxFrameDt);
    }
    return Math.min(getRawDeltaMS(16.6667) / 1000, maxFrameDt);
}
/* ─── Settings, Controls & Public API ─── */
function readTogglePercentSetting() {
    try {
        const pct = globalThis.game?.settings?.get?.(MODULE_ID, SETTING_TOGGLE_PERCENT);
        const n = Number(pct);
        if (Number.isFinite(n))
            return clamp(n, 1, 100);
    }
    catch { /* ignore */ }
    try {
        const legacy = globalThis.game?.settings?.get?.(MODULE_ID, SETTING_TOGGLE_SCALE_LEGACY);
        const n = Number(legacy);
        if (Number.isFinite(n))
            return clamp(scaleToPercent(n) || 75, 1, 100);
    }
    catch { /* ignore */ }
    return 75;
}
function readToggleScaleSetting() {
    return percentToScale(readTogglePercentSetting(), 75);
}
export const timeAPI = {
    get scale() { return timeController.scale; },
    get targetScale() { return timeController.targetScale; },
    get percent() { return timeController.percent; },
    get targetPercent() { return timeController.targetPercent; },
    get isActive() { return timeController.isActive; },
    get isSlowMo() { return timeController.isSlowMo; },
    get isFrozen() { return timeController.isFrozen; },
    get rawDeltaMS() { return timeController.rawDeltaMS; },
    get scaledDeltaMS() { return timeController.scaledDeltaMS; },
    PRESETS: TIME_PRESETS,
    percentToScale,
    scaleToPercent,
    now: () => timeController.now(),
    simNow: () => timeController.simNow(),
    set: (scaleOrOptions, options) => timeController.set(scaleOrOptions, options),
    setPercent: (percent, options) => timeController.setPercent(percent, options),
    slowDown: (percent = 75, options) => timeController.slowDown(percent, options),
    slowPercent: (percent = 75, options) => timeController.slowPercent(percent, options),
    slowMo: (scale = TIME_PRESETS.BULLET_TIME, options) => timeController.slowMo(scale, options),
    freeze: (options) => timeController.freeze(options),
    snap: (peakScale = 2.25, options) => timeController.snap(peakScale, options),
    pulse: (options) => timeController.pulse(options),
    reset: (options) => timeController.reset(options),
    clear: (options) => timeController.clear(options),
    toggle: (scaleOrOptions, options) => timeController.toggle(scaleOrOptions, options),
    togglePercent: (percent, options) => timeController.togglePercent(percent, options),
    wait: (ms) => timeController.wait(ms),
    waitReal: (ms) => timeController.waitReal(ms),
    waitForToken: (token, ms) => timeController.waitForToken(token, ms),
    setTimeout: (fn, ms) => timeController.setTimeout(fn, ms),
    clearTimeout: (id) => timeController.clearTimeout(id),
    onChange: (fn) => timeController.onChange(fn),
    markExempt: (target, exempt = true) => timeController.markExempt(target, exempt),
    isExempt: (target) => timeController.isExempt(target),
    ignoreToken: (token, options) => timeController.ignoreToken(token, options),
    ignoreTokens: (tokens, options) => timeController.ignoreTokens(tokens, options),
    addIgnoredTokens: (tokens, options) => timeController.ignoreTokens(tokens, options),
    unignoreToken: (token, options) => timeController.unignoreToken(token, options),
    unignoreTokens: (tokens, options) => timeController.unignoreTokens(tokens, options),
    removeIgnoredTokens: (tokens, options) => timeController.unignoreTokens(tokens, options),
    toggleIgnoreToken: (token, options) => timeController.toggleIgnoreToken(token, options),
    toggleIgnoredToken: (token, options) => timeController.toggleIgnoreToken(token, options),
    setIgnoredTokens: (tokens, options) => timeController.setIgnoredTokens(tokens, options),
    clearIgnoredTokens: (options) => timeController.clearIgnoredTokens(options),
    isTokenIgnored: (token) => timeController.isTokenIgnored(token),
    isIgnored: (token) => timeController.isTokenIgnored(token),
    getIgnoredTokenIds: () => timeController.getIgnoredTokenIds(),
    getIgnoredTokens: () => timeController.getIgnoredTokens(),
    getTokenScale: (token) => timeController.getTokenScale(token),
    getLayers: () => timeController.getLayers(),
    playWarpSfx: (kind = 'enter') => playTimeWarpSfx(kind),
    installCanvasAnimationBridge,
    installSequencerBridge,
    installAudioBridge
};
registerAPI('time', timeAPI);
registerRawHandler(SOCKET_NS, (payload) => timeController._handleRemoteMessage(payload));
if (typeof Hooks !== 'undefined' && typeof Hooks.once === 'function') {
    Hooks.once('init', () => {
        installCanvasAnimationBridge();
        try {
            game.settings?.register?.(MODULE_ID, SETTING_TOGGLE_PERCENT, {
                name: 'showstopper.TimeDilation.ScaleSettingName',
                hint: 'showstopper.TimeDilation.ScaleSettingHint',
                scope: 'world',
                config: true,
                type: Number,
                range: { min: 1, max: 100, step: 1 },
                default: 75
            });
        }
        catch { /* ignore in headless tests */ }
        try {
            game.keybindings?.register?.(MODULE_ID, 'toggleTimeDilation', {
                name: 'showstopper.TimeDilation.KeybindingName',
                hint: 'showstopper.TimeDilation.KeybindingHint',
                restricted: true,
                editable: [],
                onDown: () => {
                    if (!game.user?.isGM)
                        return false;
                    timeController.togglePercent(undefined, { duration: 280, style: 'bulletTime', sfx: true });
                    return true;
                }
            });
        }
        catch { /* ignore in headless tests */ }
    });
    Hooks.once('ready', () => {
        installCanvasAnimationBridge();
        installSequencerBridge();
        installAudioBridge();
    });
    Hooks.on('canvasReady', () => {
        installCanvasAnimationBridge();
    });
    Hooks.on('sequencerEffectManagerReady', () => {
        installSequencerBridge();
    });
    Hooks.on('deleteToken', (doc) => {
        const id = doc?.id;
        if (typeof id === 'string' && id) {
            timeController._ignoredTokenIds.delete(id);
        }
    });
    Hooks.on('canvasTearDown', () => {
        timeController.teardown();
    });
}
