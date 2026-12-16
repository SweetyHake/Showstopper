/**
 * Shared math, easing, color-parsing, timing, and Foundry v14 safe-actor utilities.
 */
export function clamp(v, lo, hi) {
    return Number.isFinite(v) ? (v < lo ? lo : v > hi ? hi : v) : lo;
}
export function clamp01(v) {
    return v < 0 ? 0 : v > 1 ? 1 : v;
}
export function lerp(a, b, t) {
    return a + (b - a) * t;
}
/** Perlin's C²-continuous quintic S-step: zero 1st and 2nd derivatives at both endpoints of [0, 1]. */
export function smootherstep(t) {
    const x = t < 0 ? 0 : t > 1 ? 1 : t;
    return x * x * x * (x * (x * 6 - 15) + 10);
}
/** C²-continuous piecewise interpolation across keyframe pairs `[[u0, v0], [u1, v1], ...]`. */
export function evalKeyframes(u, keys) {
    if (u <= keys[0][0])
        return keys[0][1];
    const last = keys[keys.length - 1];
    if (u >= last[0])
        return last[1];
    for (let i = 0; i < keys.length - 1; i++) {
        const [u0, v0] = keys[i];
        const [u1, v1] = keys[i + 1];
        if (u >= u0 && u <= u1) {
            const span = u1 - u0;
            if (span <= 1e-6)
                return v1;
            const s = smootherstep((u - u0) / span);
            return v0 + (v1 - v0) * s;
        }
    }
    return last[1];
}
/** Monotonic real-time wall clock in milliseconds (`performance.now()` with `Date.now()` fallback). */
export function nowWallMs() {
    return typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : Date.now();
}
/** Parse a numeric or `#rgb` / `#rrggbb` hex string into a 24-bit RGB integer (`0x000000..0xffffff`), or `null`. */
export function parseColorHex(raw) {
    if (raw === null || raw === undefined || raw === false)
        return null;
    if (typeof raw === 'number' && Number.isFinite(raw))
        return raw & 0xffffff;
    if (typeof raw === 'string') {
        const clean = raw.trim().replace(/^#/, '');
        if (clean.length === 3) {
            const n = parseInt(clean[0] + clean[0] + clean[1] + clean[1] + clean[2] + clean[2], 16);
            return Number.isFinite(n) ? n : null;
        }
        if (clean.length >= 6) {
            const n = parseInt(clean.slice(0, 6), 16);
            return Number.isFinite(n) ? n : null;
        }
    }
    return null;
}
/** Parse a numeric or hex color into normalized `[r, g, b]` floats in `[0, 1]`. */
export function parseHexRgb(color) {
    const n = parseColorHex(color);
    if (n === null)
        return [1, 1, 1];
    return [
        ((n >> 16) & 0xff) / 255,
        ((n >> 8) & 0xff) / 255,
        (n & 0xff) / 255
    ];
}
/** Unified standard easing curves for tweens, time-dilation ramps, and mesh choreography. */
export const EASINGS = Object.freeze({
    linear: (t) => t,
    easeIn: (t) => t * t,
    easeOut: (t) => t * (2 - t),
    easeInOut: (t) => (t < 0.5 ? 2 * t * t : -1 + (4 - 2 * t) * t),
    easeInQuad: (t) => t * t,
    easeOutQuad: (t) => 1 - (1 - t) * (1 - t),
    easeInOutQuad: (t) => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2),
    easeInCubic: (t) => t * t * t,
    easeOutCubic: (t) => {
        const x = t - 1;
        return x * x * x + 1;
    },
    easeInOutCubic: (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2),
    easeInQuart: (t) => t * t * t * t,
    easeOutQuart: (t) => {
        const x = t - 1;
        return 1 - x * x * x * x;
    },
    easeInOutQuart: (t) => (t < 0.5 ? 8 * t * t * t * t : 1 - Math.pow(-2 * t + 2, 4) / 2),
    easeOutQuint: (t) => 1 - Math.pow(1 - t, 5),
    easeInSine: (t) => 1 - Math.cos((t * Math.PI) / 2),
    easeOutSine: (t) => Math.sin((t * Math.PI) / 2),
    easeInOutSine: (t) => -(Math.cos(Math.PI * t) - 1) / 2,
    easeOutExpo: (t) => (t >= 1 ? 1 : 1 - Math.pow(2, -10 * t)),
    easeInBack: (t) => {
        const s = 1.70158;
        return t * t * ((s + 1) * t - s);
    },
    easeOutBack: (t) => {
        const s = 1.70158;
        const x = t - 1;
        return x * x * ((s + 1) * x + s) + 1;
    }
});
/**
 * Read a token's Actor without triggering Foundry v14 lazy `ActorDelta` materialization (`doc.isLazyDelta`).
 * Touching `token.actor` while `doc.isLazyDelta` is true (e.g. inside `applyTokenStatusEffect` fired during
 * `new ActorDelta() -> prepareData()`) re-enters the `delta` getter infinitely.
 */
export function getTokenActorSafe(token, { allowBaseFallback = false } = {}) {
    const isDoc = token?.documentName === "Token";
    const doc = isDoc ? token : (token?.document ?? token);
    if (!doc)
        return null;
    if (doc.isLazyDelta) {
        if (!allowBaseFallback)
            return null;
        return doc.baseActor ?? globalThis.game?.actors?.get?.(doc.actorId) ?? null;
    }
    return (isDoc ? doc.actor : (token?.actor ?? doc.actor)) ?? null;
}
