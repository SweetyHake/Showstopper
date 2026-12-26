import { registerAPI } from "../core/runtime.mjs";
import { clamp, nowWallMs as nowMs } from "../core/math-utils.mjs";
import { emitGM, emitRaw, getCurrentSocketSenderId, registerRawHandler } from "../core/socket-manager.mjs";
import { getTimeScale } from "../core/time-dilation.mjs";
import { PEEK_PASSABLE_THRESHOLD, clearDoorPeek, getDoorOpenThreshold, hasAnyRestriction, isAnimatedDoor, isDoorLightingEnabled, readSingleMeshLiveProgress, registerPeekBridge, syncDoorPeek } from "./door-lighting.mjs";
import { BIDI_DOOR_FLAG, applyBidirectionalDirectionOnServer, applyLocalDoorDirectionInstant, getDoorObserverSideSign, getNormalizedWallDirection, getServerWallDirection, isBidirectionalDoor, openBidirectionalDoor, registerTwoWayDoors, resolveTwoWayDoorDirection, setFlagDeletion } from "./two-way-doors.mjs";
/* ─── Configuration & Constants ─── */
const MODULE_ID = "showstopper";
const SK = "doorPeek";
const FLAG_KEY = "doorPeek";
const NET_NS = "door-peek";
const COMMIT_NS = "door-peek-commit";
const DEFAULTS = {
    enabled: true,
    requireAlt: false
};
const DEFAULT_DURATION_MS = 750;
const NORMAL_STEP = 0.10;
const FINE_STEP = 0.035;
const SNAP_EPS = 0.025;
const BOUNDARY_EPS = 0.005;
const SETTLE_EPS = 0.0015;
const VEL_SETTLE_EPS = 0.002;
const MAX_FRAME_DT = 0.05;
const SPRING_OMEGA = 9.5;
const CLICK_OMEGA = 8.0;
const HOVER_DWELL_MS = 140;
const ZOOM_GUARD_MS = 350;
const ACTIVE_SCROLL_GRACE_MS = 700;
const CENTER_SNAP_HOLD_MS = 280;
const CENTER_SNAP_EPS = 0.035;
const COMMIT_DEBOUNCE_MS = 380;
const NET_THROTTLE_MS = 40;
const CREAK_COOLDOWN_MS = 340;
const CREAK_MIN_DELTA = 0.045;
const LOCKED_TEST_COOLDOWN_MS = 700;
const RING_HOLD_MS = 750;
const RING_FADE_MS = 450;
const NATIVE_RING_HOLD_OPEN_MS = 180;
const NATIVE_RING_FADE_OPEN_MS = 320;
const NATIVE_RING_FADE_CLOSE_MS = 180;
const COLOR_PEEK = 0xd0b8a3;
const COLOR_PASSABLE = 0xff5500;
const COLOR_TRACK = 0x000000;
let _enabled = DEFAULTS.enabled;
let _requireAlt = DEFAULTS.requireAlt;
let _patched = false;
let _tickerAttached = false;
let _wheelAttachedView = null;
let _hoveredControl = null;
let _hoverEnteredAt = 0;
let _lastCanvasZoomAt = 0;
let _activeScrollWallId = null;
let _lastDoorScrollAt = 0;
let _lastLockedTestAt = 0;
let _localSeq = 0;
let _lastTickMs = 0;
const _entries = new Map();
const _nativeRings = new Map();
const _handoffMotion = new Map();
const _remoteSeq = new Map();
const _soundTimers = new Set();
const _suppressNativeAnimateIds = new Set();
const _bidiScrollStates = new Map();
const _pendingDirSwitches = new Map();
const _lastKnownDs = new Map();
const _lockedPositions = new Map();
const _justUnlockedInPlaceIds = new Set();
function readEnabled() {
    try {
        return Boolean(game.settings.get(MODULE_ID, `${SK}.enabled`));
    }
    catch {
        return DEFAULTS.enabled;
    }
}
function readRequireAlt() {
    try {
        return Boolean(game.settings.get(MODULE_ID, `${SK}.requireAlt`));
    }
    catch {
        return DEFAULTS.requireAlt;
    }
}
function syncCache() {
    _enabled = readEnabled();
    _requireAlt = readRequireAlt();
}
function isFeatureActive() {
    return Boolean(_enabled && isDoorLightingEnabled());
}
function readSavedFlag(doc) {
    if (!doc)
        return null;
    const val = doc.getFlag?.(MODULE_ID, FLAG_KEY);
    if (typeof val !== "number" || !Number.isFinite(val))
        return null;
    if (doc.ds === CONST.WALL_DOOR_STATES?.LOCKED) {
        return val > 0.005 && val <= 1 ? clamp(val, 0, 1) : null;
    }
    return (val > 0.005 && val < 0.995) ? val : null;
}
function getDoorDurationMs(doc) {
    const raw = Number(doc?.animation?.duration);
    if (!Number.isFinite(raw) || raw <= 0)
        return DEFAULT_DURATION_MS;
    return clamp(raw, 150, 10000);
}
function getDoorStepScale(doc) {
    const dur = getDoorDurationMs(doc);
    return clamp(Math.pow(DEFAULT_DURATION_MS / dur, 0.7), 0.22, 2.2);
}
function getDoorSpringOmega(doc) {
    const dur = getDoorDurationMs(doc);
    return clamp(SPRING_OMEGA * Math.pow(DEFAULT_DURATION_MS / dur, 0.75), 3.0, 24.0);
}
function getDoorClickOmega(doc) {
    const dur = getDoorDurationMs(doc);
    return clamp(CLICK_OMEGA * Math.pow(DEFAULT_DURATION_MS / dur, 0.85), 2.0, 20.0);
}
function getDoorCreakCooldownMs(doc) {
    const dur = getDoorDurationMs(doc);
    return clamp(CREAK_COOLDOWN_MS * Math.pow(dur / DEFAULT_DURATION_MS, 0.4), 240, 650);
}
function hasPositiveStrength(doc) {
    const raw = doc?.animation?.strength;
    if (raw === undefined || raw === null)
        return true;
    const s = Number(raw);
    return !Number.isFinite(s) || s > 0;
}
function getEffectiveProgress(doc) {
    if (!doc?.id || !isDoorLightingEnabled() || !isAnimatedDoor(doc))
        return null;
    if (doc.ds === CONST.WALL_DOOR_STATES?.LOCKED) {
        return readSavedFlag(doc);
    }
    const entry = _entries.get(doc.id);
    if (entry) {
        return (entry.current > 0.005 && entry.current < 0.995) ? entry.current : null;
    }
    return readSavedFlag(doc);
}
/* ─── DoorMesh Pose Interpolation ─── */
function terminateNativeDoorAnimation(mesh) {
    const animId = mesh?.animationId;
    if (!animId)
        return;
    const CA = foundry.canvas?.animation?.CanvasAnimation
        ?? (typeof CanvasAnimation !== "undefined" ? CanvasAnimation : null);
    if (!CA)
        return;
    const active = CA.animations?.[animId] ?? CA.getAnimation?.(animId);
    if (active) {
        try {
            CA.terminateAnimation(animId);
        }
        catch { /* noop */ }
    }
}
function toRgbTuple(val) {
    const ColorCls = foundry.utils?.Color;
    if (val && Array.isArray(val.rgb) && val.rgb.length >= 3) {
        return [val.rgb[0], val.rgb[1], val.rgb[2]];
    }
    if (ColorCls?.from) {
        try {
            const c = ColorCls.from(val);
            if (Array.isArray(c?.rgb) && c.rgb.length >= 3) {
                return [c.rgb[0], c.rgb[1], c.rgb[2]];
            }
        }
        catch { /* fallback below */ }
    }
    const n = Number(val) || 0xffffff;
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}
function lerpColor(fromVal, toVal, t) {
    const a = toRgbTuple(fromVal);
    const b = toRgbTuple(toVal);
    const r = clamp(a[0] + (b[0] - a[0]) * t, 0, 1);
    const g = clamp(a[1] + (b[1] - a[1]) * t, 0, 1);
    const bl = clamp(a[2] + (b[2] - a[2]) * t, 0, 1);
    const ColorCls = foundry.utils?.Color;
    if (ColorCls?.fromRGB) {
        return ColorCls.fromRGB([r, g, bl]);
    }
    return (Math.round(r * 255) << 16) | (Math.round(g * 255) << 8) | Math.round(bl * 255);
}
function applySingleMeshProgress(mesh, doc, progress) {
    if (!mesh || mesh.destroyed || !mesh._closedPosition || !mesh._animatedPosition)
        return;
    if (typeof mesh._getAnimationAttributes !== "function")
        return;
    terminateNativeDoorAnimation(mesh);
    const p = clamp(progress, 0, 1);
    let closedAttrs;
    let openAttrs;
    try {
        closedAttrs = mesh._getAnimationAttributes(false) || [];
        openAttrs = mesh._getAnimationAttributes(true) || [];
    }
    catch {
        return;
    }
    for (let i = 0; i < openAttrs.length; i++) {
        const openAttr = openAttrs[i];
        if (!openAttr?.parent || !openAttr.attribute)
            continue;
        const closedAttr = closedAttrs[i]?.attribute === openAttr.attribute
            ? closedAttrs[i]
            : closedAttrs.find((a) => a?.attribute === openAttr.attribute);
        const fromVal = closedAttr !== undefined
            ? closedAttr.to
            : foundry.utils.getProperty(mesh._closedPosition, openAttr.attribute);
        const toVal = openAttr.to;
        const isColorAttr = openAttr.attribute === "tint"
            || Boolean(toVal && typeof toVal === "object" && Array.isArray(toVal.rgb));
        const nextVal = isColorAttr
            ? lerpColor(fromVal, toVal, p)
            : (Number(fromVal) || 0) + ((Number(toVal) || 0) - (Number(fromVal) || 0)) * p;
        foundry.utils.setProperty(openAttr.parent, openAttr.attribute, nextVal);
    }
    // Descending doors keep closed elevation while moving and sink behind scene only when fully open
    if (doc?.animation?.type === "descend") {
        if (p >= 0.999) {
            const lvlBottom = Number(globalThis.canvas?.level?.elevation?.bottom ?? globalThis.canvas?.level?.elevation?.base ?? 0);
            mesh._animatedPosition.elevation = Number.isFinite(lvlBottom) ? Math.min(0, lvlBottom) : 0;
            mesh._animatedPosition.sort = Infinity;
        }
        else {
            mesh._animatedPosition.elevation = mesh._closedPosition.elevation;
            mesh._animatedPosition.sort = mesh._closedPosition.sort;
        }
    }
    try {
        mesh.refresh();
    }
    catch { /* noop */ }
}
function applyDoorMeshesProgress(wall, doc, progress) {
    if (!wall?.doorMeshes?.size)
        return;
    for (const mesh of wall.doorMeshes) {
        applySingleMeshProgress(mesh, doc, progress);
    }
}
function readLiveMeshProgress(wall) {
    const meshes = wall?.doorMeshes?.size ? [...wall.doorMeshes] : [];
    for (const mesh of meshes) {
        const p = readSingleMeshLiveProgress(mesh);
        if (p !== null)
            return p;
    }
    return null;
}
function readNativeAnimProgress(wall, targetOpen, fallback) {
    const live = readLiveMeshProgress(wall);
    if (live !== null)
        return live;
    const CA = foundry.canvas?.animation?.CanvasAnimation
        ?? (typeof CanvasAnimation !== "undefined" ? CanvasAnimation : null);
    const anims = CA?.animations;
    if (anims && wall?.doorMeshes?.size) {
        for (const mesh of wall.doorMeshes) {
            const anim = anims[mesh?.animationId];
            if (anim && anim.duration > 0) {
                const t = clamp(anim.time / anim.duration, 0, 1);
                return targetOpen ? t : (1 - t);
            }
        }
    }
    return fallback;
}
function estimateCurrentProgress(wall, doc) {
    const existing = _entries.get(doc.id);
    if (existing)
        return existing.current;
    const saved = readSavedFlag(doc);
    if (saved !== null)
        return saved;
    // If the door is mid-flight in a vanilla CanvasAnimation, read its live progress directly
    const live = readLiveMeshProgress(wall);
    if (live !== null)
        return live;
    return doc.isOpen ? 1 : 0;
}
/* ─── DoorControl Progress Ring (PIXI) ─── */
function ensureControlRing(control) {
    if (!control || control.destroyed)
        return null;
    let ring = control.__ssPeekRing;
    if (!ring || ring.destroyed) {
        ring = new PIXI.Graphics();
        ring.name = "ss-door-peek-ring";
        ring.eventMode = "none";
        ring.visible = false;
        control.__ssPeekRing = ring;
        control.addChild(ring);
    }
    else if (ring.parent !== control) {
        control.addChild(ring);
    }
    return ring;
}
function buildRoundedRectPerimeter(x, y, w, h, r) {
    const rr = Math.min(r, w * 0.5, h * 0.5);
    const mx = x + w * 0.5;
    const halfTop = Math.max(0, w * 0.5 - rr);
    const sideW = Math.max(0, w - 2 * rr);
    const sideH = Math.max(0, h - 2 * rr);
    const corner = Math.PI * 0.5 * rr;
    const segs = [
        { kind: "line", x0: mx, y0: y, x1: x + w - rr, y1: y, len: halfTop },
        { kind: "arc", cx: x + w - rr, cy: y + rr, r: rr, a0: -Math.PI * 0.5, a1: 0, len: corner },
        { kind: "line", x0: x + w, y0: y + rr, x1: x + w, y1: y + h - rr, len: sideH },
        { kind: "arc", cx: x + w - rr, cy: y + h - rr, r: rr, a0: 0, a1: Math.PI * 0.5, len: corner },
        { kind: "line", x0: x + w - rr, y0: y + h, x1: x + rr, y1: y + h, len: sideW },
        { kind: "arc", cx: x + rr, cy: y + h - rr, r: rr, a0: Math.PI * 0.5, a1: Math.PI, len: corner },
        { kind: "line", x0: x, y0: y + h - rr, x1: x, y1: y + rr, len: sideH },
        { kind: "arc", cx: x + rr, cy: y + rr, r: rr, a0: Math.PI, a1: Math.PI * 1.5, len: corner },
        { kind: "line", x0: x + rr, y0: y, x1: mx, y1: y, len: halfTop }
    ];
    const total = halfTop * 2 + sideW + sideH * 2 + corner * 4;
    return { segs, total };
}
function strokeRoundedRectProgress(g, segs, length) {
    if (length <= 0 || !segs.length)
        return;
    const first = segs[0];
    g.moveTo(first.x0, first.y0);
    let rem = length;
    for (const seg of segs) {
        if (rem <= 1e-4)
            break;
        if (seg.len <= 1e-4)
            continue;
        const t = Math.min(1, rem / seg.len);
        if (seg.kind === "line") {
            g.lineTo(seg.x0 + (seg.x1 - seg.x0) * t, seg.y0 + (seg.y1 - seg.y0) * t);
        }
        else {
            g.arc(seg.cx, seg.cy, seg.r, seg.a0, seg.a0 + (seg.a1 - seg.a0) * t);
        }
        rem -= seg.len;
    }
}
function samplePerimeterPoint(segs, dist) {
    let rem = dist;
    for (const seg of segs) {
        if (seg.len <= 1e-4)
            continue;
        if (rem <= seg.len || seg === segs[segs.length - 1]) {
            const t = clamp(rem / seg.len, 0, 1);
            if (seg.kind === "line") {
                const dx = seg.x1 - seg.x0;
                const dy = seg.y1 - seg.y0;
                const inv = 1 / Math.max(1e-4, Math.hypot(dx, dy));
                // Outward normal for clockwise traversal
                return { x: seg.x0 + dx * t, y: seg.y0 + dy * t, nx: dy * inv, ny: -dx * inv };
            }
            const ang = seg.a0 + (seg.a1 - seg.a0) * t;
            const cos = Math.cos(ang);
            const sin = Math.sin(ang);
            return { x: seg.cx + cos * seg.r, y: seg.cy + sin * seg.r, nx: cos, ny: sin };
        }
        rem -= seg.len;
    }
    return null;
}
function syncControlIconTexture(control) {
    if (!control || control.destroyed || !control.icon || typeof control._getTexture !== "function")
        return;
    try {
        const tex = control._getTexture();
        if (tex && control.icon.texture?.baseTexture !== tex.baseTexture) {
            control.icon.texture = tex;
        }
    }
    catch { /* noop */ }
}
let _cachedPerimeterScale = NaN;
let _cachedPerimeter = null;
function getDoorControlPerimeter(s) {
    if (_cachedPerimeter && _cachedPerimeterScale === s)
        return _cachedPerimeter;
    _cachedPerimeterScale = s;
    _cachedPerimeter = buildRoundedRectPerimeter(-2 * s, -2 * s, 44 * s, 44 * s, 5 * s);
    return _cachedPerimeter;
}
function drawControlRing(control, progress, highlight) {
    if (!control || control.destroyed)
        return;
    const p = clamp(progress, 0, 1);
    const isPartial = p > 0.005 && p < 0.995;
    const hi = clamp(highlight, 0, 1);
    if (!isPartial && hi <= 0.01) {
        const existing = control.__ssPeekRing;
        if (existing && !existing.destroyed) {
            if (existing.visible || existing.__ssLastRingDraw) {
                existing.clear();
                existing.visible = false;
                existing.__ssLastRingDraw = null;
                syncControlIconTexture(control);
            }
        }
        else {
            syncControlIconTexture(control);
        }
        return;
    }
    const ring = ensureControlRing(control);
    if (!ring)
        return;
    // Match native DoorControl border geometry: drawRoundedRect(-2 * s, -2 * s, 44 * s, 44 * s, 5 * s)
    const s = canvas?.dimensions?.uiScale || 1;
    const doc = control?.wall?.document;
    const ds = doc?.ds;
    const door = doc?.door;
    const openThreshold = getDoorOpenThreshold(doc);
    const passable = p >= openThreshold;
    const reverseRing = Boolean(doc && isBidirectionalDoor(doc) && getNormalizedWallDirection(doc) === -1);
    const prev = ring.__ssLastRingDraw;
    if (ring.visible &&
        prev &&
        Math.abs(prev.p - p) <= 0.0005 &&
        Math.abs(prev.hi - hi) <= 0.002 &&
        prev.s === s &&
        prev.reverseRing === reverseRing &&
        prev.openThreshold === openThreshold &&
        prev.passable === passable &&
        prev.ds === ds &&
        prev.door === door) {
        return;
    }
    if (!prev || prev.passable !== passable || prev.ds !== ds || prev.door !== door || Math.abs(prev.p - p) > 0.0005) {
        syncControlIconTexture(control);
    }
    const x = -2 * s;
    const y = -2 * s;
    const w = 44 * s;
    const h = 44 * s;
    const r = 5 * s;
    const restAlpha = isPartial ? 0.68 : 0;
    const alpha = restAlpha + (0.95 - restAlpha) * hi;
    const strokeColor = passable ? COLOR_PASSABLE : COLOR_PEEK;
    const strokeWidth = (1.6 + 0.6 * hi) * s;
    ring.clear();
    ring.visible = true;
    const targetScaleX = reverseRing ? -1 : 1;
    const targetRingX = reverseRing ? (40 * s) : 0;
    if (ring.scale.x !== targetScaleX)
        ring.scale.x = targetScaleX;
    if (Math.abs(ring.position.x - targetRingX) > 0.01)
        ring.position.x = targetRingX;
    // Native dark frame track matching DoorControl rounded square
    ring.lineStyle({ width: (strokeWidth + 1.0 * s), color: COLOR_TRACK, alpha: 0.55 * alpha });
    ring.drawRoundedRect(x, y, w, h, r);
    const { segs, total } = getDoorControlPerimeter(s);
    // Progress stroke tracing the native rounded square clockwise from top-center
    if (p > 0.005) {
        ring.lineStyle({
            width: strokeWidth,
            color: strokeColor,
            alpha,
            cap: PIXI.LINE_CAP?.ROUND ?? "round",
            join: PIXI.LINE_JOIN?.ROUND ?? "round"
        });
        strokeRoundedRectProgress(ring, segs, total * p);
    }
    // Subtle tick on the passable threshold while actively scrolling
    if (hi > 0.08) {
        const pt = samplePerimeterPoint(segs, total * openThreshold);
        if (pt) {
            const halfTick = 2.2 * s;
            ring.lineStyle({ width: 1.4 * s, color: 0xf0e6d2, alpha: 0.85 * hi, cap: PIXI.LINE_CAP?.ROUND ?? "round" });
            ring.moveTo(pt.x - pt.nx * halfTick, pt.y - pt.ny * halfTick);
            ring.lineTo(pt.x + pt.nx * halfTick, pt.y + pt.ny * halfTick);
        }
    }
    if (prev) {
        prev.p = p;
        prev.hi = hi;
        prev.s = s;
        prev.reverseRing = reverseRing;
        prev.openThreshold = openThreshold;
        prev.passable = passable;
        prev.ds = ds;
        prev.door = door;
    }
    else {
        ring.__ssLastRingDraw = { p, hi, s, reverseRing, openThreshold, passable, ds, door };
    }
}
function clearControlRing(control) {
    if (!control || control.destroyed)
        return;
    const ring = control.__ssPeekRing;
    if (ring && !ring.destroyed) {
        if (ring.visible || ring.__ssLastRingDraw) {
            ring.clear();
            ring.scale.x = 1;
            ring.position.x = 0;
            ring.visible = false;
            ring.__ssLastRingDraw = null;
        }
    }
    syncControlIconTexture(control);
}
/* ─── Localized Creak & Latch Audio ─── */
function pickDoorSoundSrc(doc, interaction) {
    const doorSound = CONFIG.Wall?.doorSounds?.[doc?.doorSound];
    let sounds = doorSound?.[interaction] ?? doorSound?.open ?? doorSound?.close;
    if (sounds && !Array.isArray(sounds))
        sounds = [sounds];
    if (!sounds?.length)
        return null;
    return sounds[Math.floor(Math.random() * sounds.length)] ?? null;
}
function playPeekAudio(wall, doc, mode, opening = true) {
    if (!wall || !doc || !canvas?.sounds?.playAtPosition)
        return;
    const interaction = mode === "close" ? "close" : (mode === "open" ? "open" : (opening ? "open" : "close"));
    const src = pickDoorSoundSrc(doc, interaction);
    if (!src)
        return;
    const radius = (wall.soundRadius || ((canvas.dimensions?.distance || 5) * 12)) * (mode === "creak" ? 0.65 : 1.0);
    const volume = mode === "creak" ? 0.28 : (mode === "close" ? 0.65 : 0.7);
    const opts = {
        volume,
        easing: true,
        walls: false,
        gmAlways: true,
        muffledEffect: { type: "lowpass", intensity: 5 }
    };
    if (mode === "creak") {
        opts.playbackOptions = { fade: 40 };
    }
    try {
        const p = canvas.sounds.playAtPosition(src, wall.center, radius, opts);
        if (mode === "creak" && p && typeof p.then === "function") {
            p.then((sound) => {
                if (!sound)
                    return;
                const tFade = setTimeout(() => {
                    _soundTimers.delete(tFade);
                    try {
                        sound.fade?.(0, { duration: 160 });
                    }
                    catch { /* noop */ }
                }, 140);
                const tStop = setTimeout(() => {
                    _soundTimers.delete(tStop);
                    try {
                        sound.stop?.();
                    }
                    catch { /* noop */ }
                }, 320);
                _soundTimers.add(tFade);
                _soundTimers.add(tStop);
            }).catch(() => { });
        }
    }
    catch { /* non-critical */ }
}
/* ─── Entry Management & Ticker ─── */
function getOrCreateEntry(wall, doc, initialProgress) {
    // Peek entry takes over ring ownership from any live native click animation
    _nativeRings.delete(doc.id);
    let entry = _entries.get(doc.id);
    if (!entry) {
        const start = initialProgress !== undefined ? clamp(initialProgress, 0, 1) : estimateCurrentProgress(wall, doc);
        entry = {
            wallId: doc.id,
            doc,
            wall,
            current: start,
            velocity: 0,
            target: start,
            omega: getDoorSpringOmega(doc),
            ringActiveUntil: 0,
            ringFadeStart: 0,
            commitTimer: null,
            netTimer: null,
            lastNetSentAt: 0,
            lastNetProgress: start,
            lastSoundAt: 0,
            lastSoundProgress: start,
            lastSnowProgress: start,
            pendingCommit: false,
            commitSoundMode: "none",
            localOrigin: false,
            settled: true,
            seq: 0
        };
        _entries.set(doc.id, entry);
    }
    else {
        entry.doc = doc;
        if (wall)
            entry.wall = wall;
    }
    return entry;
}
function clearEntryTimers(entry) {
    if (entry.commitTimer) {
        clearTimeout(entry.commitTimer);
        entry.commitTimer = null;
    }
    if (entry.netTimer) {
        clearTimeout(entry.netTimer);
        entry.netTimer = null;
    }
}
function removeEntry(wallId, { clearRing = true } = {}) {
    const entry = _entries.get(wallId);
    if (!entry)
        return;
    clearEntryTimers(entry);
    if (clearRing && !_nativeRings.has(wallId))
        clearControlRing(entry.wall?.doorControl);
    _entries.delete(wallId);
    if (!_entries.size && !_nativeRings.size)
        detachTicker();
}
function removeNativeRing(wallId, { clearRing = true } = {}) {
    const nr = _nativeRings.get(wallId);
    if (!nr)
        return;
    if (clearRing && !_entries.has(wallId))
        clearControlRing(nr.wall?.doorControl);
    _nativeRings.delete(wallId);
    if (!_entries.size && !_nativeRings.size)
        detachTicker();
}
function computeNativeRingHighlight(nr, now) {
    if (nr.active)
        return 1;
    if (nr.fadeStartAt <= 0)
        return 0;
    if (now <= nr.fadeStartAt)
        return 1;
    const elapsed = now - nr.fadeStartAt;
    if (elapsed >= nr.fadeDurationMs) {
        nr.fadeStartAt = 0;
        return 0;
    }
    return 1 - elapsed / nr.fadeDurationMs;
}
function beginNativeAnimRing(doc, wall, mesh, targetOpen) {
    if (!doc?.id || !wall || wall.destroyed || !isFeatureActive() || !isAnimatedDoor(doc)) {
        removeEntry(doc?.id, { clearRing: true });
        clearControlRing(wall?.doorControl);
        return undefined;
    }
    // Hand off smoothly from an existing peek entry without flickering the ring off
    const prevEntry = _entries.get(doc.id);
    const handoffProgress = prevEntry ? prevEntry.current : null;
    if (prevEntry) {
        removeEntry(doc.id, { clearRing: false });
    }
    let nr = _nativeRings.get(doc.id);
    if (!nr) {
        const startP = handoffProgress ?? readNativeAnimProgress(wall, targetOpen, targetOpen ? 0 : 1);
        nr = {
            wallId: doc.id,
            doc,
            wall,
            targetOpen,
            animGen: 1,
            pendingMeshes: new Set(),
            active: true,
            progress: startP,
            fadeStartAt: 0,
            fadeDurationMs: targetOpen ? NATIVE_RING_FADE_OPEN_MS : NATIVE_RING_FADE_CLOSE_MS
        };
        _nativeRings.set(doc.id, nr);
    }
    else {
        nr.doc = doc;
        nr.wall = wall;
        if (!nr.active || nr.targetOpen !== targetOpen) {
            nr.animGen++;
            nr.pendingMeshes.clear();
            nr.targetOpen = targetOpen;
            nr.active = true;
            nr.fadeStartAt = 0;
            nr.fadeDurationMs = targetOpen ? NATIVE_RING_FADE_OPEN_MS : NATIVE_RING_FADE_CLOSE_MS;
            nr.progress = handoffProgress ?? readNativeAnimProgress(wall, targetOpen, nr.progress);
        }
    }
    if (mesh)
        nr.pendingMeshes.add(mesh);
    drawControlRing(wall.doorControl, nr.progress, 1);
    attachTicker();
    return nr.animGen;
}
function settleNativeAnimRing(doc, wall, mesh, targetOpen, completed, gen) {
    const wallId = doc?.id;
    if (!wallId)
        return;
    const nr = _nativeRings.get(wallId);
    if (!nr)
        return;
    if (gen !== undefined && nr.animGen !== gen)
        return;
    if (mesh)
        nr.pendingMeshes.delete(mesh);
    if (nr.pendingMeshes.size > 0)
        return;
    if (!completed) {
        // Skipped / interrupted animation with no replacement yet: drop ring unless a peek entry owns it
        removeNativeRing(wallId, { clearRing: true });
        return;
    }
    nr.active = false;
    nr.progress = targetOpen ? 1 : 0;
    nr.fadeDurationMs = targetOpen ? NATIVE_RING_FADE_OPEN_MS : NATIVE_RING_FADE_CLOSE_MS;
    nr.fadeStartAt = nowMs() + (targetOpen ? NATIVE_RING_HOLD_OPEN_MS : 0);
    drawControlRing((wall ?? nr.wall)?.doorControl, nr.progress, 1);
    attachTicker();
}
let _attachedTicker = null;
function attachTicker() {
    if (_tickerAttached || !canvas?.app?.ticker)
        return;
    // Run right BEFORE door-lighting (LOW + 0.5) and app.render (LOW) so meshes & lighting sync in the same frame
    const priority = (PIXI.UPDATE_PRIORITY?.LOW ?? -25) + 0.8;
    _lastTickMs = nowMs();
    _attachedTicker = canvas.app.ticker;
    _attachedTicker.add(onTickerFrame, undefined, priority);
    _tickerAttached = true;
}
function detachTicker() {
    if (!_tickerAttached)
        return;
    try {
        (_attachedTicker ?? canvas?.app?.ticker)?.remove?.(onTickerFrame);
    }
    catch { /* noop */ }
    _attachedTicker = null;
    _tickerAttached = false;
}
function computeRingHighlight(entry, now) {
    if (entry.ringActiveUntil <= 0)
        return 0;
    if (now <= entry.ringActiveUntil)
        return 1;
    const elapsed = now - entry.ringActiveUntil;
    if (elapsed >= RING_FADE_MS) {
        entry.ringActiveUntil = 0;
        return 0;
    }
    return 1 - elapsed / RING_FADE_MS;
}
function onTickerFrame() {
    if ((!_entries.size && !_nativeRings.size) || !canvas?.ready) {
        detachTicker();
        return;
    }
    const now = nowMs();
    const rawDt = Math.min(MAX_FRAME_DT, Math.max(0.001, (now - _lastTickMs) / 1000));
    _lastTickMs = now;
    // Door leaf motion follows global time dilation (slow-mo / freeze / speed-up); ring UI stays real-time
    const timeScale = getTimeScale();
    const dt = rawDt * (Number.isFinite(timeScale) ? Math.max(0, timeScale) : 1);
    let anyActive = false;
    for (const [wallId, entry] of [..._entries.entries()]) {
        const doc = entry.doc;
        const wall = entry.wall ?? doc?.object;
        if (!doc || !wall || wall.destroyed || !isFeatureActive() || !isAnimatedDoor(doc)) {
            removeEntry(wallId);
            continue;
        }
        entry.wall = wall;
        const pend = _pendingDirSwitches.get(wallId);
        if (pend && entry.current <= 0.012) {
            _pendingDirSwitches.delete(wallId);
            if (pend.openClick) {
                removeEntry(wallId, { clearRing: false });
                if (!game.user?.isGM) {
                    applyLocalDoorDirectionInstant(wall, doc, pend.desiredDir);
                }
                openBidirectionalDoor(wall, doc, pend.desiredDir, pend.sound);
                anyActive = true;
                continue;
            }
            applyLocalDoorDirectionInstant(wall, doc, pend.desiredDir);
            applyBidirectionalDirectionOnServer(doc, pend.desiredDir);
            entry.velocity = Math.max(0, -entry.velocity);
            entry.target = pend.targetProgress;
            entry.omega = pend.omega;
            entry.localOrigin = true;
            entry.settled = false;
            entry.ringActiveUntil = now + RING_HOLD_MS;
            sendNetworkUpdate(entry, "none", true, pend.omega, pend.desiredDir);
        }
        const diff = entry.target - entry.current;
        const moving = Math.abs(diff) > SETTLE_EPS || Math.abs(entry.velocity) > VEL_SETTLE_EPS;
        let poseChanged = false;
        if (moving) {
            if (dt > 0) {
                // Exact analytical critically damped 2nd-order spring (C1 velocity-continuous, zero overshoot)
                const omega = entry.omega;
                const x0 = entry.current - entry.target;
                const v0 = entry.velocity;
                const decay = Math.exp(-omega * dt);
                const c2 = v0 + omega * x0;
                let nextPos = entry.target + decay * (x0 + c2 * dt);
                let nextVel = decay * (v0 - omega * c2 * dt);
                if (nextPos < 0) {
                    nextPos = 0;
                    if (nextVel < 0)
                        nextVel = 0;
                }
                else if (nextPos > 1) {
                    nextPos = 1;
                    if (nextVel > 0)
                        nextVel = 0;
                }
                entry.current = nextPos;
                entry.velocity = nextVel;
                if (Math.abs(entry.target - entry.current) <= SETTLE_EPS && Math.abs(entry.velocity) <= VEL_SETTLE_EPS) {
                    entry.current = entry.target;
                    entry.velocity = 0;
                }
                poseChanged = true;
                entry.settled = false;
            }
            anyActive = true;
            if (entry.ringActiveUntil > 0) {
                const hold = entry.target <= BOUNDARY_EPS ? 60 : NATIVE_RING_HOLD_OPEN_MS;
                entry.ringActiveUntil = Math.max(entry.ringActiveUntil, now + hold);
            }
        }
        else if (!entry.settled) {
            entry.current = entry.target;
            entry.velocity = 0;
            poseChanged = true;
            entry.settled = true;
        }
        if (poseChanged) {
            applyDoorMeshesProgress(wall, doc, entry.current);
            const snowDelta = Math.abs(entry.current - entry.lastSnowProgress);
            if (snowDelta >= 0.08 || (entry.settled && snowDelta >= 0.02)) {
                globalThis.showstopper?.bloodSdk?.notifyDoorProgress?.(doc, entry.lastSnowProgress, entry.current, { live: true, settled: entry.settled });
                entry.lastSnowProgress = entry.current;
            }
            if (hasAnyRestriction(doc)) {
                if (entry.current > 0.005 && entry.current < 0.995) {
                    syncDoorPeek(doc, wall, entry.current, { immediate: true, includeSounds: false });
                }
                else {
                    // At exact 0 or 1, hand edge state back to door-lighting (or keep sync until commit completes)
                    const atOpen = entry.current >= 0.995;
                    if (Boolean(doc.isOpen) === atOpen) {
                        clearDoorPeek(doc, wall, { immediate: true, triggerPerception: true });
                    }
                    else {
                        // Keep accurate edges while waiting for debounced ds update so light never flashes
                        syncDoorPeek(doc, wall, atOpen ? 0.994 : 0.006, { immediate: true, includeSounds: false });
                    }
                }
            }
        }
        const highlight = computeRingHighlight(entry, now);
        if (highlight > 0)
            anyActive = true;
        drawControlRing(wall.doorControl, entry.current, highlight);
        // Finalize entries that settled cleanly at 0 or 1 with no pending commit and finished ring fade
        const atBoundary = entry.current <= 0.005 || entry.current >= 0.995;
        if (entry.settled && atBoundary && !entry.pendingCommit && !entry.commitTimer && highlight <= 0) {
            const wantOpen = entry.current >= 0.995;
            if (Boolean(doc.isOpen) === wantOpen) {
                if (hasAnyRestriction(doc)) {
                    clearDoorPeek(doc, wall, { immediate: false, triggerPerception: true });
                }
                removeEntry(wallId, { clearRing: true });
            }
        }
    }
    for (const [wallId, nr] of [..._nativeRings.entries()]) {
        if (_entries.has(wallId)) {
            _nativeRings.delete(wallId);
            continue;
        }
        const doc = nr.doc;
        const wall = nr.wall ?? doc?.object;
        if (!doc || !wall || wall.destroyed || !isFeatureActive() || !isAnimatedDoor(doc)) {
            removeNativeRing(wallId, { clearRing: true });
            continue;
        }
        nr.wall = wall;
        if (nr.active) {
            nr.progress = readNativeAnimProgress(wall, nr.targetOpen, nr.progress);
            drawControlRing(wall.doorControl, nr.progress, 1);
            anyActive = true;
            continue;
        }
        const hi = computeNativeRingHighlight(nr, now);
        if (hi > 0) {
            drawControlRing(wall.doorControl, nr.progress, hi);
            anyActive = true;
        }
        else {
            removeNativeRing(wallId, { clearRing: true });
        }
    }
    if (!anyActive) {
        detachTicker();
    }
}
/* ─── Networking & Persistence ─── */
function sendNetworkUpdate(entry, soundMode, opening, omega = SPRING_OMEGA, direction) {
    const sceneId = canvas?.scene?.id;
    if (!sceneId)
        return;
    const now = nowMs();
    const dispatch = () => {
        entry.netTimer = null;
        entry.lastNetSentAt = nowMs();
        entry.lastNetProgress = entry.target;
        entry.seq = ++_localSeq;
        const payload = {
            sceneId,
            wallId: entry.wallId,
            progress: Math.round(entry.target * 1000) / 1000,
            userId: game.user?.id,
            seq: entry.seq,
            soundMode,
            opening,
            omega
        };
        if (direction === 1 || direction === -1)
            payload.direction = direction;
        emitRaw(NET_NS, payload);
    };
    if (soundMode !== "none" || (now - entry.lastNetSentAt) >= NET_THROTTLE_MS) {
        if (entry.netTimer) {
            clearTimeout(entry.netTimer);
            entry.netTimer = null;
        }
        dispatch();
    }
    else if (!entry.netTimer) {
        const delay = Math.max(8, NET_THROTTLE_MS - (now - entry.lastNetSentAt));
        entry.netTimer = setTimeout(dispatch, delay);
    }
}
function scheduleCommit(entry, delayMs = COMMIT_DEBOUNCE_MS) {
    if (!entry.localOrigin)
        return;
    entry.pendingCommit = true;
    if (entry.commitTimer)
        clearTimeout(entry.commitTimer);
    entry.commitTimer = setTimeout(() => {
        entry.commitTimer = null;
        commitEntryState(entry);
    }, delayMs);
}
async function commitEntryState(entry) {
    entry.pendingCommit = false;
    const doc = entry.doc;
    const sceneId = canvas?.scene?.id;
    if (!doc?.id || !sceneId)
        return;
    const progress = clamp(entry.target, 0, 1);
    const atClosed = progress <= BOUNDARY_EPS;
    const atOpen = progress >= (1 - BOUNDARY_EPS);
    const openThreshold = getDoorOpenThreshold(doc);
    const states = CONST.WALL_DOOR_STATES;
    // Play soft latch sound when settling fully closed by scroll
    if (atClosed && entry.commitSoundMode === "close") {
        playPeekAudio(entry.wall, doc, "close", false);
        entry.commitSoundMode = "none";
    }
    else if (atOpen && entry.commitSoundMode === "open") {
        playPeekAudio(entry.wall, doc, "open", true);
        entry.commitSoundMode = "none";
    }
    const hasActiveGM = Boolean(game.users?.some((u) => u.isGM && u.active));
    if (game.user?.isGM) {
        await applyWallCommit(sceneId, doc.id, progress, false);
        return;
    }
    if (hasActiveGM) {
        emitGM(COMMIT_NS, {
            sceneId,
            wallId: doc.id,
            progress: atClosed ? 0 : (atOpen ? 1 : Math.round(progress * 1000) / 1000),
            userId: game.user?.id
        });
        return;
    }
    // No GM online: players can still natively commit ds changes (including crossing the open threshold)
    const wantDs = progress >= openThreshold ? states.OPEN : states.CLOSED;
    if (doc.ds !== wantDs) {
        try {
            await doc.update({ ds: wantDs }, { sound: false, ssDoorPeekCommit: true });
        }
        catch { /* noop */ }
    }
}
function resolveWallDoc(sceneId, wallId) {
    const scene = (sceneId && game.scenes?.get?.(sceneId))
        ?? ((!sceneId || canvas?.scene?.id === sceneId) ? canvas?.scene : null);
    const fromScene = scene?.walls?.get?.(wallId);
    if (fromScene)
        return fromScene;
    if ((!sceneId || sceneId === canvas?.scene?.id) && canvas?.walls?.placeables) {
        const placeable = canvas.walls.placeables.find((w) => w?.id === wallId || w?.document?.id === wallId);
        if (placeable?.document)
            return placeable.document;
    }
    return null;
}
function forEachSceneWallDoc(fn) {
    const seen = new Set();
    if (canvas?.scene?.walls) {
        for (const doc of canvas.scene.walls) {
            if (!doc?.id)
                continue;
            seen.add(doc.id);
            fn(doc, doc.object);
        }
    }
    if (canvas?.walls?.placeables) {
        for (const wall of canvas.walls.placeables) {
            const doc = wall?.document;
            if (!doc?.id || seen.has(doc.id))
                continue;
            seen.add(doc.id);
            fn(doc, wall);
        }
    }
}
async function applyWallCommit(sceneId, wallId, progress, clearFlagOnly = false) {
    const doc = resolveWallDoc(sceneId, wallId);
    if (!doc || !isAnimatedDoor(doc))
        return;
    const states = CONST.WALL_DOOR_STATES;
    if (doc.ds === states.LOCKED)
        return;
    const existingFlag = doc.getFlag?.(MODULE_ID, FLAG_KEY);
    const updateData = {};
    const wantDs = progress >= getDoorOpenThreshold(doc) ? states.OPEN : states.CLOSED;
    if (clearFlagOnly) {
        if (existingFlag !== undefined) {
            setFlagDeletion(updateData, MODULE_ID, FLAG_KEY);
        }
    }
    else if (progress <= BOUNDARY_EPS) {
        if (existingFlag !== undefined)
            setFlagDeletion(updateData, MODULE_ID, FLAG_KEY);
        if (doc.ds !== states.CLOSED)
            updateData.ds = states.CLOSED;
    }
    else if (progress >= (1 - BOUNDARY_EPS)) {
        if (existingFlag !== undefined)
            setFlagDeletion(updateData, MODULE_ID, FLAG_KEY);
        if (doc.ds !== states.OPEN)
            updateData.ds = states.OPEN;
    }
    else {
        const rounded = Math.round(progress * 1000) / 1000;
        if (existingFlag !== rounded) {
            updateData[`flags.${MODULE_ID}.${FLAG_KEY}`] = rounded;
        }
        if (doc.ds !== wantDs) {
            updateData.ds = wantDs;
        }
    }
    if (!Object.keys(updateData).length)
        return;
    try {
        await doc.update(updateData, { sound: false, ssDoorPeekCommit: true });
    }
    catch (err) {
        console.warn(`${MODULE_ID} | doorPeek commit failed:`, err);
    }
}
function isPrimaryActiveGM() {
    if (!game.user?.isGM)
        return false;
    const activeGM = game.users?.activeGM;
    if (activeGM)
        return activeGM.id === game.user.id;
    return true;
}
function handleRemotePeek(data) {
    if (!data || !isFeatureActive() || !canvas?.ready)
        return;
    if (data.sceneId !== canvas.scene?.id)
        return;
    const authSenderId = getCurrentSocketSenderId();
    if (!authSenderId)
        return;
    if (authSenderId === game.user?.id)
        return;
    const doc = resolveWallDoc(data.sceneId, data.wallId);
    const wall = doc?.object ?? canvas?.walls?.placeables?.find?.((w) => w?.id === data.wallId);
    if (!doc || !wall || !isAnimatedDoor(doc))
        return;
    if (doc.ds === CONST.WALL_DOOR_STATES.LOCKED)
        return;
    const sender = game.users?.get?.(authSenderId);
    if (!sender)
        return;
    if (!sender.isGM) {
        if (game.paused)
            return;
        if (!sender.can?.("WALL_DOORS"))
            return;
        if (doc.door === CONST.WALL_DOOR_TYPES.SECRET)
            return;
    }
    const seqKey = `${data.wallId}:${authSenderId}`;
    const prevSeq = _remoteSeq.get(seqKey) ?? 0;
    if (typeof data.seq === "number" && data.seq <= prevSeq)
        return;
    if (typeof data.seq === "number")
        _remoteSeq.set(seqKey, data.seq);
    const progress = clamp(Number(data.progress) || 0, 0, 1);
    const entry = getOrCreateEntry(wall, doc);
    clearEntryTimers(entry);
    if ((data.direction === 1 || data.direction === -1) && isBidirectionalDoor(doc) && entry.current <= 0.03) {
        applyLocalDoorDirectionInstant(wall, doc, data.direction);
    }
    entry.localOrigin = false;
    entry.pendingCommit = false;
    entry.target = progress;
    entry.omega = Number(data.omega) || SPRING_OMEGA;
    entry.settled = false;
    entry.ringActiveUntil = nowMs() + RING_HOLD_MS;
    if (data.soundMode && data.soundMode !== "none") {
        playPeekAudio(wall, doc, data.soundMode, Boolean(data.opening));
    }
    attachTicker();
}
function handleGMCommit(data) {
    if (!isPrimaryActiveGM() || !data)
        return;
    const authSenderId = getCurrentSocketSenderId();
    if (!authSenderId)
        return;
    const sender = game.users?.get?.(authSenderId);
    if (!sender)
        return;
    const doc = resolveWallDoc(data.sceneId, data.wallId);
    if (!doc || !isAnimatedDoor(doc))
        return;
    if (!sender.isGM) {
        if (game.paused)
            return;
        if (!sender.can?.("WALL_DOORS"))
            return;
        if (doc.ds === CONST.WALL_DOOR_STATES.LOCKED)
            return;
        if (doc.door === CONST.WALL_DOOR_TYPES.SECRET)
            return;
    }
    applyWallCommit(data.sceneId, data.wallId, Number(data.progress) || 0, Boolean(data.clearFlagOnly));
}
/* ─── Wheel Interception & Hit Testing ─── */
function canControlDoor(control) {
    if (!control || control.destroyed || !control.visible || !control.parent)
        return false;
    if (control.eventMode === "none")
        return false;
    const wall = control.wall;
    const doc = wall?.document;
    if (!wall || wall.destroyed || wall.isPreview || !doc?.id)
        return false;
    if (!isAnimatedDoor(doc) || !hasPositiveStrength(doc))
        return false;
    if (!game.user?.can?.("WALL_DOORS"))
        return false;
    if (game.paused && !game.user?.isGM)
        return false;
    if (doc.door === CONST.WALL_DOOR_TYPES.SECRET && !game.user?.isGM)
        return false;
    return true;
}
function hitTestDoorControl(clientX, clientY) {
    const doors = canvas?.controls?.doors?.children;
    if (!doors?.length || !canvas?.stage)
        return null;
    let worldPt = null;
    if (typeof canvas.canvasCoordinatesFromClient === "function") {
        const pt = canvas.canvasCoordinatesFromClient({ x: clientX, y: clientY });
        if (pt && Number.isFinite(pt.x) && Number.isFinite(pt.y))
            worldPt = pt;
    }
    if (!worldPt) {
        const view = canvas.app?.view;
        if (!view || typeof canvas.stage.worldTransform?.applyInverse !== "function")
            return null;
        const rect = view.getBoundingClientRect();
        worldPt = canvas.stage.worldTransform.applyInverse({ x: clientX - rect.left, y: clientY - rect.top });
    }
    if (!worldPt)
        return null;
    const s = canvas.dimensions?.uiScale || 1;
    const pad = 4 * s;
    for (let i = doors.length - 1; i >= 0; i--) {
        const ctrl = doors[i];
        if (!canControlDoor(ctrl))
            continue;
        const minX = ctrl.x - 2 * s - pad;
        const minY = ctrl.y - 2 * s - pad;
        const maxX = ctrl.x + 42 * s + pad;
        const maxY = ctrl.y + 42 * s + pad;
        if (worldPt.x >= minX && worldPt.x <= maxX && worldPt.y >= minY && worldPt.y <= maxY) {
            return ctrl;
        }
    }
    return null;
}
function normalizeWheelMagnitude(event) {
    const raw = Number(event?.deltaY) || 0;
    if (!raw)
        return 0;
    const scaled = event.deltaMode === 1
        ? raw / 3
        : event.deltaMode === 2
            ? raw * 3
            : raw / 100;
    return clamp(Math.abs(scaled), 0.2, 1.5);
}
function onCanvasWheelCapture(event) {
    if (!isFeatureActive() || !canvas?.ready)
        return;
    if (event.target !== canvas.app?.view)
        return;
    const rawDeltaY = Number(event.deltaY) || 0;
    if (!rawDeltaY)
        return;
    const now = nowMs();
    // Resolve hovered door control (prefer PIXI hover tracking, fall back to world hit-test)
    let control = _hoveredControl;
    if (!canControlDoor(control)) {
        control = hitTestDoorControl(event.clientX, event.clientY);
        if (control) {
            if (_hoveredControl !== control) {
                _hoveredControl = control;
                _hoverEnteredAt = now;
            }
        }
        else {
            return;
        }
    }
    else {
        // Verify cursor is still over this control in case pointerout was missed
        const hit = hitTestDoorControl(event.clientX, event.clientY);
        if (!hit) {
            _hoveredControl = null;
            return;
        }
        if (hit !== control) {
            control = hit;
            _hoveredControl = hit;
            _hoverEnteredAt = now;
        }
    }
    const wall = control.wall;
    const doc = wall.document;
    const isContinuing = _activeScrollWallId === doc.id && (now - _lastDoorScrollAt) < ACTIVE_SCROLL_GRACE_MS;
    // Guard against accidental door opening while zooming the map or using token rotation modifiers
    if (!isContinuing) {
        if (event.ctrlKey || event.metaKey || event.shiftKey)
            return;
        if (_requireAlt) {
            if (!event.altKey)
                return;
        }
        else {
            if ((now - _lastCanvasZoomAt) < ZOOM_GUARD_MS)
                return;
            if (!event.altKey && (now - _hoverEnteredAt) < HOVER_DWELL_MS)
                return;
        }
    }
    else if (event.ctrlKey || event.metaKey || event.shiftKey) {
        return;
    }
    // Claim wheel event before SmoothCamera / vanilla canvas zoom / SmoothScroll
    event.__ssDoorPeekClaimed = true;
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation?.();
    const wheelSign = rawDeltaY < 0 ? 1 : -1; // wheel up -> pull / open more, wheel down -> push / close
    const isBidi = isBidirectionalDoor(doc);
    // Locked doors cannot be scrolled; play localized lock rattle on movement attempt
    if (doc.ds === CONST.WALL_DOOR_STATES.LOCKED) {
        const lockedP = readSavedFlag(doc) ?? 0;
        const shouldRattle = isBidi
            || (lockedP <= BOUNDARY_EPS ? wheelSign > 0 : (lockedP >= (1 - BOUNDARY_EPS) ? wheelSign < 0 : true));
        if (shouldRattle && (now - _lastLockedTestAt) >= LOCKED_TEST_COOLDOWN_MS) {
            _lastLockedTestAt = now;
            try {
                wall._playDoorSound("test");
            }
            catch { /* noop */ }
        }
        return;
    }
    _activeScrollWallId = doc.id;
    _lastDoorScrollAt = now;
    const entry = getOrCreateEntry(wall, doc);
    const useFine = !_requireAlt && Boolean(event.altKey);
    const stepScale = getDoorStepScale(doc);
    const springOmega = getDoorSpringOmega(doc);
    const step = (useFine ? FINE_STEP : NORMAL_STEP) * stepScale * normalizeWheelMagnitude(event);
    const snapEps = Math.min(SNAP_EPS, Math.max(0.008, step * 0.65));
    const prevTarget = entry.target;
    let nextTarget = prevTarget;
    let dir = wheelSign;
    let sentDirection = undefined;
    if (isBidi) {
        const sideSign = getDoorObserverSideSign(wall, event);
        const curDir = getNormalizedWallDirection(doc);
        const liveSide = curDir === sideSign ? 1 : -1;
        const liveSigned = entry.current <= 0.005 ? 0 : liveSide * entry.target;
        let st = _bidiScrollStates.get(doc.id);
        if (!st || (now - st.updatedAt) > ACTIVE_SCROLL_GRACE_MS) {
            st = { targetSigned: liveSigned, snappedAt: 0, snapWheelSign: 0, updatedAt: now };
            _bidiScrollStates.set(doc.id, st);
        }
        else {
            st.updatedAt = now;
        }
        // Center snap hold at 0 absorbs inertial ticks before crossing to opposite side
        if (Math.abs(st.targetSigned) <= 1e-4 && st.snappedAt > 0) {
            if (wheelSign === st.snapWheelSign && (now - st.snappedAt) < CENTER_SNAP_HOLD_MS) {
                entry.ringActiveUntil = now + RING_HOLD_MS;
                attachTicker();
                return;
            }
            st.snappedAt = 0;
        }
        const centerSnap = Math.max(CENTER_SNAP_EPS, step * 0.85);
        const prevSigned = st.targetSigned;
        let nextSigned = clamp(prevSigned + wheelSign * step, -1, 1);
        const crossingZero = (prevSigned > 0.005 && nextSigned <= 0) || (prevSigned < -0.005 && nextSigned >= 0);
        const closingIntoCenter = (prevSigned > 0.005 && wheelSign < 0 && nextSigned <= centerSnap)
            || (prevSigned < -0.005 && wheelSign > 0 && nextSigned >= -centerSnap);
        if (crossingZero || closingIntoCenter) {
            nextSigned = 0;
            st.targetSigned = 0;
            st.snappedAt = now;
            st.snapWheelSign = wheelSign;
            _pendingDirSwitches.delete(doc.id);
            nextTarget = 0;
            dir = -1;
        }
        else {
            if (wheelSign > 0 && nextSigned >= 1 - snapEps)
                nextSigned = 1;
            else if (wheelSign < 0 && nextSigned <= -1 + snapEps)
                nextSigned = -1;
            st.targetSigned = nextSigned;
            const nextAbs = Math.abs(nextSigned);
            const desiredDir = nextSigned >= 0 ? sideSign : (sideSign === 1 ? -1 : 1);
            if (entry.current > 0.02 && curDir !== desiredDir) {
                _pendingDirSwitches.set(doc.id, {
                    doc,
                    wall,
                    desiredDir,
                    targetProgress: nextAbs,
                    openClick: false,
                    sound: false,
                    omega: springOmega
                });
                entry.target = 0;
                entry.omega = springOmega;
                entry.localOrigin = true;
                entry.settled = false;
                entry.ringActiveUntil = now + RING_HOLD_MS;
                sendNetworkUpdate(entry, "none", false, springOmega);
                attachTicker();
                return;
            }
            _pendingDirSwitches.delete(doc.id);
            if (curDir !== desiredDir && nextAbs > 0.005) {
                applyLocalDoorDirectionInstant(wall, doc, desiredDir);
                applyBidirectionalDirectionOnServer(doc, desiredDir);
                sentDirection = desiredDir;
            }
            nextTarget = nextAbs;
            dir = nextAbs >= prevTarget ? 1 : -1;
        }
    }
    else {
        nextTarget = clamp(prevTarget + dir * step, 0, 1);
        if (dir < 0 && nextTarget <= snapEps)
            nextTarget = 0;
        else if (dir > 0 && nextTarget >= (1 - snapEps))
            nextTarget = 1;
    }
    if (Math.abs(nextTarget - prevTarget) < 1e-6) {
        if (entry.current > 0.005 && entry.current < 0.995) {
            entry.ringActiveUntil = now + RING_HOLD_MS;
            attachTicker();
        }
        else if (_entries.has(doc.id) && entry.settled && !entry.pendingCommit && !entry.commitTimer) {
            removeEntry(doc.id, { clearRing: true });
        }
        return;
    }
    entry.target = nextTarget;
    entry.omega = springOmega;
    entry.localOrigin = true;
    entry.settled = false;
    entry.ringActiveUntil = now + RING_HOLD_MS;
    let soundMode = "none";
    if (nextTarget === 0 && prevTarget > 0) {
        entry.commitSoundMode = "close";
    }
    else {
        entry.commitSoundMode = "none";
    }
    // Soft creak impulse with duration-scaled cooldown and travel threshold
    const creakCooldown = getDoorCreakCooldownMs(doc);
    const creakMinDelta = Math.min(CREAK_MIN_DELTA, Math.max(0.012, step * 0.45));
    if (Math.abs(nextTarget - prevTarget) > 1e-4 &&
        (now - entry.lastSoundAt) >= creakCooldown &&
        Math.abs(nextTarget - entry.lastSoundProgress) >= creakMinDelta &&
        nextTarget > 0 && nextTarget < 1) {
        entry.lastSoundAt = now;
        entry.lastSoundProgress = nextTarget;
        soundMode = "creak";
        playPeekAudio(wall, doc, "creak", dir > 0);
    }
    sendNetworkUpdate(entry, soundMode, dir > 0, springOmega, sentDirection);
    scheduleCommit(entry, (nextTarget === 0 || nextTarget === 1) ? 280 : COMMIT_DEBOUNCE_MS);
    attachTicker();
}
function onCanvasWheelBubble(event) {
    if (event.__ssDoorPeekClaimed)
        return;
    if (event.target !== canvas?.app?.view)
        return;
    if (!event.deltaY)
        return;
    _lastCanvasZoomAt = nowMs();
}
function attachCanvasWheelListeners() {
    const view = canvas?.app?.view;
    if (!view || _wheelAttachedView === view)
        return;
    detachCanvasWheelListeners();
    view.addEventListener("wheel", onCanvasWheelCapture, { capture: true, passive: false });
    view.addEventListener("wheel", onCanvasWheelBubble, { capture: false, passive: true });
    _wheelAttachedView = view;
}
function detachCanvasWheelListeners() {
    if (!_wheelAttachedView)
        return;
    try {
        _wheelAttachedView.removeEventListener("wheel", onCanvasWheelCapture, { capture: true });
        _wheelAttachedView.removeEventListener("wheel", onCanvasWheelBubble, { capture: false });
    }
    catch { /* noop */ }
    _wheelAttachedView = null;
}
/* ─── DoorControl Click & Hover Integration ─── */
function smoothSlideToBoundary(wall, doc, target, playSound) {
    const entry = getOrCreateEntry(wall, doc);
    const clickOmega = getDoorClickOmega(doc);
    entry.target = target;
    entry.omega = clickOmega;
    entry.localOrigin = true;
    entry.settled = false;
    entry.ringActiveUntil = nowMs() + 250;
    entry.commitSoundMode = "none";
    const soundMode = playSound ? (target === 0 ? "close" : "open") : "none";
    if (soundMode !== "none") {
        playPeekAudio(wall, doc, soundMode, target === 1);
    }
    sendNetworkUpdate(entry, soundMode, target === 1, clickOmega);
    scheduleCommit(entry, clamp(Math.round(getDoorDurationMs(doc) * 0.45), 220, 900));
    attachTicker();
}
function installPatches() {
    if (_patched)
        return;
    _patched = true;
    if (typeof libWrapper?.register !== "function")
        return;
    const DoorControlCls = foundry.canvas?.containers?.DoorControl;
    if (!DoorControlCls?.prototype)
        return;
    const wrapMouseOver = function (wrapped, event) {
        if (this.eventMode === "none") {
            if (_hoveredControl === this)
                _hoveredControl = null;
            return false;
        }
        const res = wrapped.call(this, event);
        if (res !== false) {
            if (_hoveredControl !== this) {
                _hoveredControl = this;
                _hoverEnteredAt = nowMs();
            }
        }
        return res;
    };
    const wrapMouseOut = function (wrapped, event) {
        if (_hoveredControl === this) {
            _hoveredControl = null;
        }
        return wrapped.call(this, event);
    };
    const wrapGetTexture = function (wrapped) {
        const baseTex = wrapped.call(this);
        const doc = this?.wall?.document;
        if (doc?.id && isDoorLightingEnabled() && isAnimatedDoor(doc)) {
            const icons = CONFIG.controlIcons;
            const getTex = foundry.canvas?.getTexture;
            if (doc.ds === CONST.WALL_DOOR_STATES.LOCKED) {
                if (!game.user?.isGM && icons && typeof getTex === "function") {
                    const lockedP = readSavedFlag(doc);
                    if (lockedP !== null && lockedP >= getDoorOpenThreshold(doc)) {
                        const tex = getTex(icons.doorOpen);
                        if (tex)
                            return tex;
                    }
                }
                return baseTex;
            }
            const entry = _entries.get(doc.id);
            const nr = !entry ? _nativeRings.get(doc.id) : null;
            const p = entry ? entry.current : (nr ? nr.progress : readSavedFlag(doc));
            if (p !== null && icons && typeof getTex === "function") {
                const path = p >= getDoorOpenThreshold(doc)
                    ? icons.doorOpen
                    : (doc.door === CONST.WALL_DOOR_TYPES.SECRET ? icons.doorSecret : icons.doorClosed);
                const tex = getTex(path);
                if (tex)
                    return tex;
            }
        }
        return baseTex;
    };
    const wrapDraw = async function (wrapped) {
        const res = await wrapped.call(this);
        const doc = this?.wall?.document;
        if (doc?.id && isDoorLightingEnabled() && isAnimatedDoor(doc)) {
            const p = getEffectiveProgress(doc);
            if (p !== null) {
                const entry = _entries.get(doc.id);
                const hi = entry ? computeRingHighlight(entry, nowMs()) : 0;
                drawControlRing(this, p, hi);
            }
            else {
                const nr = _nativeRings.get(doc.id);
                if (nr) {
                    drawControlRing(this, nr.progress, computeNativeRingHighlight(nr, nowMs()));
                }
                else {
                    clearControlRing(this);
                }
            }
        }
        return res;
    };
    const wrapMouseDown = function (wrapped, event) {
        if (this.eventMode === "none") {
            return false;
        }
        if (event?.button !== 0) {
            return wrapped.call(this, event);
        }
        const wall = this.wall;
        const doc = wall?.document;
        const isBidi = Boolean(doc?.id && isBidirectionalDoor(doc));
        const activePeek = isDoorLightingEnabled();
        if (!activePeek && !isBidi) {
            return wrapped.call(this, event);
        }
        if (!doc?.id || !isAnimatedDoor(doc)) {
            return wrapped.call(this, event);
        }
        if (!game.user?.can?.("WALL_DOORS"))
            return wrapped.call(this, event);
        if (game.paused && !game.user?.isGM)
            return wrapped.call(this, event);
        if (doc.ds === CONST.WALL_DOOR_STATES.LOCKED)
            return wrapped.call(this, event);
        const sound = !(game.user?.isGM && game.keyboard?.isModifierActive?.("ALT"));
        if (isBidi) {
            const pEff = activePeek ? getEffectiveProgress(doc) : null;
            const liveP = readLiveMeshProgress(wall);
            const curProgress = pEff !== null ? pEff : (liveP !== null ? liveP : (doc.isOpen ? 1 : 0));
            const openThreshold = activePeek ? getDoorOpenThreshold(doc) : 0.5;
            const isClosingNatively = !doc.isOpen && pEff === null && liveP !== null && liveP > 0.03;
            const isClosedLike = isClosingNatively || (curProgress < openThreshold);
            if (!isClosedLike) {
                _bidiScrollStates.delete(doc.id);
                _pendingDirSwitches.delete(doc.id);
                if (!activePeek)
                    return wrapped.call(this, event);
            }
            else {
                const wantToward = Boolean(event?.shiftKey || game.keyboard?.isModifierActive?.("SHIFT"));
                const desiredDir = resolveTwoWayDoorDirection(wall, wantToward, event);
                const curDir = getNormalizedWallDirection(doc);
                if (curDir !== desiredDir) {
                    event.stopPropagation();
                    if (curProgress > 0.03) {
                        if (activePeek) {
                            const entry = getOrCreateEntry(wall, doc, curProgress);
                            _pendingDirSwitches.set(doc.id, {
                                doc,
                                wall,
                                desiredDir,
                                targetProgress: 1,
                                openClick: true,
                                sound,
                                omega: getDoorClickOmega(doc)
                            });
                            entry.target = 0;
                            entry.omega = getDoorClickOmega(doc);
                            entry.localOrigin = true;
                            entry.settled = false;
                            entry.ringActiveUntil = nowMs() + 250;
                            attachTicker();
                            return true;
                        }
                        // Wait for any active native closing animation to finish smoothly before flipping direction
                        const CA = foundry.canvas?.animation?.CanvasAnimation
                            ?? (typeof CanvasAnimation !== "undefined" ? CanvasAnimation : null);
                        const activeAnims = [];
                        if (CA?.animations && wall?.doorMeshes?.size) {
                            for (const mesh of wall.doorMeshes) {
                                const anim = CA.animations[mesh?.animationId];
                                if (anim?.promise)
                                    activeAnims.push(anim.promise);
                            }
                        }
                        if (activeAnims.length) {
                            Promise.allSettled(activeAnims).then(() => {
                                if (!wall.destroyed && !doc.isOpen) {
                                    openBidirectionalDoor(wall, doc, desiredDir, sound);
                                }
                            });
                            return true;
                        }
                    }
                    if (activePeek) {
                        removeEntry(doc.id, { clearRing: false });
                    }
                    if (!game.user?.isGM) {
                        applyLocalDoorDirectionInstant(wall, doc, desiredDir);
                    }
                    return openBidirectionalDoor(wall, doc, desiredDir, sound);
                }
                if (!activePeek)
                    return wrapped.call(this, event);
            }
        }
        const p = getEffectiveProgress(doc);
        if (p === null) {
            return wrapped.call(this, event);
        }
        event.stopPropagation();
        const states = CONST.WALL_DOOR_STATES;
        // Below open threshold (considered closed) -> open fully; at/above threshold (considered open) -> close fully
        const wantOpen = p < getDoorOpenThreshold(doc);
        const wantDs = wantOpen ? states.OPEN : states.CLOSED;
        if (doc.ds === wantDs) {
            // Document already has target ds -> animate back smoothly ourselves and clear peek flag
            smoothSlideToBoundary(wall, doc, wantOpen ? 1 : 0, sound);
            return true;
        }
        // Document ds will change -> snapshot peek motion and hand off cleanly to native DoorMesh#animate
        const activeEntry = _entries.get(doc.id);
        if (activeEntry) {
            const vel = activeEntry.settled ? 0 : activeEntry.velocity;
            _handoffMotion.set(doc.id, { progress: activeEntry.current, velocity: vel, expiresAt: nowMs() + 250 });
        }
        removeEntry(doc.id, { clearRing: false });
        const hasFlag = doc.getFlag?.(MODULE_ID, FLAG_KEY) !== undefined;
        if (game.user?.isGM) {
            const data = { ds: wantDs };
            if (hasFlag)
                setFlagDeletion(data, MODULE_ID, FLAG_KEY);
            return doc.update(data, { sound });
        }
        if (hasFlag && game.users?.some((u) => u.isGM && u.active)) {
            emitGM(COMMIT_NS, {
                sceneId: canvas?.scene?.id,
                wallId: doc.id,
                progress: wantOpen ? 1 : 0,
                clearFlagOnly: true,
                userId: game.user?.id
            });
        }
        return doc.update({ ds: wantDs }, { sound });
    };
    const wrapRightDown = function (wrapped, event) {
        if (this.eventMode === "none") {
            return false;
        }
        const wall = this.wall;
        const doc = wall?.document;
        if (!game.user?.isGM || !doc?.id || !isDoorLightingEnabled() || !isAnimatedDoor(doc)) {
            return wrapped.call(this, event);
        }
        event?.stopPropagation?.();
        const states = CONST.WALL_DOOR_STATES;
        const sound = !(game.user.isGM && game.keyboard?.isModifierActive?.("ALT"));
        const hasFlag = doc.getFlag?.(MODULE_ID, FLAG_KEY) !== undefined;
        if (doc.ds === states.LOCKED) {
            const savedP = readSavedFlag(doc);
            if (savedP === null) {
                if (hasFlag) {
                    const unlockData = { ds: states.CLOSED };
                    setFlagDeletion(unlockData, MODULE_ID, FLAG_KEY);
                    return doc.update(unlockData, { sound });
                }
                return wrapped.call(this, event);
            }
            if (savedP >= (1 - BOUNDARY_EPS)) {
                const unlockData = { ds: states.OPEN };
                setFlagDeletion(unlockData, MODULE_ID, FLAG_KEY);
                return doc.update(unlockData, { sound, ssDoorLockInPlace: true });
            }
            const wantDs = savedP >= getDoorOpenThreshold(doc) ? states.OPEN : states.CLOSED;
            return doc.update({ ds: wantDs }, { sound, ssDoorLockInPlace: true });
        }
        // Lock the door in its current position (closed, mid-flight, peeked, or fully open)
        const activeEntry = _entries.get(doc.id);
        let curP;
        if (activeEntry) {
            curP = clamp(activeEntry.current, 0, 1);
        }
        else {
            const liveMeshP = readLiveMeshProgress(wall);
            if (liveMeshP !== null) {
                curP = clamp(liveMeshP, 0, 1);
            }
            else {
                const saved = readSavedFlag(doc);
                curP = saved !== null ? saved : (doc.isOpen ? 1 : 0);
            }
        }
        _pendingDirSwitches.delete(doc.id);
        _bidiScrollStates.delete(doc.id);
        if (curP <= BOUNDARY_EPS) {
            removeNativeRing(doc.id, { clearRing: true });
            removeEntry(doc.id, { clearRing: true });
            applyDoorMeshesProgress(wall, doc, 0);
            if (hasAnyRestriction(doc)) {
                clearDoorPeek(doc, wall, { immediate: true, triggerPerception: true });
            }
            const lockData = { ds: states.LOCKED };
            if (hasFlag)
                setFlagDeletion(lockData, MODULE_ID, FLAG_KEY);
            return doc.update(lockData, { sound, ssDoorLockInPlace: true });
        }
        const lockProgress = curP >= (1 - BOUNDARY_EPS) ? 1 : Math.round(curP * 1000) / 1000;
        removeNativeRing(doc.id, { clearRing: false });
        removeEntry(doc.id, { clearRing: false });
        applyDoorMeshesProgress(wall, doc, lockProgress);
        const lockData = {
            ds: states.LOCKED,
            [`flags.${MODULE_ID}.${FLAG_KEY}`]: lockProgress
        };
        if (isBidirectionalDoor(doc)) {
            const curDir = getNormalizedWallDirection(doc);
            if (curDir !== getServerWallDirection(doc)) {
                lockData["animation.direction"] = curDir;
            }
        }
        return doc.update(lockData, { sound, ssDoorLockInPlace: true });
    };
    const patchMethod = (name, wrapper, type = "WRAPPER") => {
        if (typeof DoorControlCls.prototype[name] !== "function")
            return;
        libWrapper.register(MODULE_ID, `foundry.canvas.containers.DoorControl.prototype.${name}`, wrapper, type);
    };
    patchMethod("_onMouseOver", wrapMouseOver, "WRAPPER");
    patchMethod("_onMouseOut", wrapMouseOut, "WRAPPER");
    patchMethod("_getTexture", wrapGetTexture, "WRAPPER");
    patchMethod("draw", wrapDraw, "WRAPPER");
    patchMethod("_onMouseDown", wrapMouseDown, "MIXED");
    patchMethod("_onRightDown", wrapRightDown, "MIXED");
    // Keep DoorMesh at its partial/locked pose when ds changes in place
    const WallCls = foundry.canvas?.placeables?.Wall;
    if (WallCls?.prototype?._onUpdate) {
        const wrapWallOnUpdate = function (wrapped, changed, options, userId) {
            const doc = this?.document;
            const states = CONST.WALL_DOOR_STATES;
            const prevDs = doc?.id ? _lastKnownDs.get(doc.id) : undefined;
            const prevLockedP = doc?.id ? _lockedPositions.get(doc.id) : undefined;
            const flagPatch = changed?.flags?.[MODULE_ID];
            const nextPeekFlag = flagPatch && (FLAG_KEY in flagPatch) ? flagPatch[FLAG_KEY] : undefined;
            const smartActive = Boolean(doc?.id && isDoorLightingEnabled() && isAnimatedDoor(doc));
            const savedAfter = doc ? readSavedFlag(doc) : null;
            const isThresholdPeekCommit = Boolean(doc?.id &&
                ("ds" in changed) &&
                ((typeof nextPeekFlag === "number" && nextPeekFlag > 0.005 && nextPeekFlag < 0.995) ||
                    (options?.ssDoorPeekCommit && getEffectiveProgress(doc) !== null)));
            const isLockInPlace = Boolean(smartActive &&
                ("ds" in changed) &&
                doc.ds === states.LOCKED &&
                savedAfter !== null);
            const isLockClosedFromOpen = Boolean(smartActive &&
                ("ds" in changed) &&
                doc.ds === states.LOCKED &&
                savedAfter === null &&
                prevDs === states.OPEN &&
                options?.ssDoorLockInPlace);
            const isUnlockPartialInPlace = Boolean(smartActive &&
                ("ds" in changed) &&
                doc.ds !== states.LOCKED &&
                (prevDs === states.LOCKED || prevLockedP !== undefined) &&
                savedAfter !== null);
            const isUnlockFullOpenInPlace = Boolean(smartActive &&
                ("ds" in changed) &&
                doc.ds === states.OPEN &&
                (prevDs === states.LOCKED || prevLockedP !== undefined) &&
                prevLockedP !== undefined &&
                prevLockedP >= (1 - BOUNDARY_EPS) &&
                savedAfter === null);
            const suppressAnimate = isThresholdPeekCommit || isLockInPlace || isUnlockPartialInPlace || isUnlockFullOpenInPlace;
            let overrideSound = null;
            if (options?.sound !== false) {
                if ((isLockInPlace || isLockClosedFromOpen) && prevDs === states.OPEN) {
                    overrideSound = "lock";
                }
                else if ((isUnlockPartialInPlace || isUnlockFullOpenInPlace) && doc.ds === states.OPEN) {
                    overrideSound = "unlock";
                }
            }
            if (suppressAnimate && doc?.id) {
                _suppressNativeAnimateIds.add(doc.id);
            }
            if ((isUnlockPartialInPlace || isUnlockFullOpenInPlace) && doc?.id) {
                _justUnlockedInPlaceIds.add(doc.id);
            }
            const callOptions = overrideSound ? { ...options, sound: false } : options;
            try {
                const res = wrapped.call(this, changed, callOptions, userId);
                if (isLockInPlace && savedAfter !== null) {
                    _lockedPositions.set(doc.id, savedAfter);
                    applyDoorMeshesProgress(this, doc, savedAfter);
                    if (hasAnyRestriction(doc)) {
                        syncDoorPeek(doc, this, savedAfter, { immediate: true, includeSounds: true });
                    }
                }
                else if (isUnlockPartialInPlace && savedAfter !== null) {
                    _lockedPositions.delete(doc.id);
                    applyDoorMeshesProgress(this, doc, savedAfter);
                    if (hasAnyRestriction(doc)) {
                        syncDoorPeek(doc, this, savedAfter, { immediate: true, includeSounds: true });
                    }
                }
                else if (isUnlockFullOpenInPlace) {
                    _lockedPositions.delete(doc.id);
                    if (this.doorMeshes?.size && doc.animation) {
                        for (const mesh of this.doorMeshes) {
                            try {
                                mesh.initialize(doc.animation);
                            }
                            catch { /* noop */ }
                        }
                    }
                    if (hasAnyRestriction(doc)) {
                        clearDoorPeek(doc, this, { immediate: true, triggerPerception: true });
                    }
                }
                else if ("ds" in changed && doc?.id) {
                    if (doc.ds !== states.LOCKED || savedAfter === null) {
                        _lockedPositions.delete(doc.id);
                    }
                }
                if (overrideSound) {
                    try {
                        this._playDoorSound(overrideSound);
                    }
                    catch { /* noop */ }
                }
                return res;
            }
            finally {
                if (suppressAnimate && doc?.id) {
                    _suppressNativeAnimateIds.delete(doc.id);
                }
                if (doc?.id && ("ds" in changed || !_lastKnownDs.has(doc.id))) {
                    _lastKnownDs.set(doc.id, doc.ds);
                }
            }
        };
        libWrapper.register(MODULE_ID, "foundry.canvas.placeables.Wall.prototype._onUpdate", wrapWallOnUpdate, "WRAPPER");
    }
}
/* ─── Scene Synchronization & Cleanup ─── */
function restoreScenePeekDoors() {
    forEachSceneWallDoc((doc, wall) => {
        if (!doc?.id)
            return;
        _lastKnownDs.set(doc.id, doc.ds);
        if (!isDoorLightingEnabled() || !isAnimatedDoor(doc) || !wall)
            return;
        const saved = readSavedFlag(doc);
        const isLocked = doc.ds === CONST.WALL_DOOR_STATES.LOCKED;
        if (isLocked && saved !== null) {
            _lockedPositions.set(doc.id, saved);
        }
        else if (!isLocked) {
            _lockedPositions.delete(doc.id);
        }
        if (saved === null)
            return;
        if (!isFeatureActive() && !isLocked)
            return;
        applyDoorMeshesProgress(wall, doc, saved);
        drawControlRing(wall.doorControl, saved, 0);
        if (hasAnyRestriction(doc)) {
            syncDoorPeek(doc, wall, saved, { immediate: false, includeSounds: false });
        }
    });
}
function resetAllPeekVisuals({ includeLocked = true } = {}) {
    detachTicker();
    for (const [wallId, nr] of [..._nativeRings.entries()]) {
        clearControlRing(nr.wall?.doorControl);
        _nativeRings.delete(wallId);
    }
    for (const [wallId, entry] of [..._entries.entries()]) {
        clearEntryTimers(entry);
        const doc = entry.doc;
        const wall = entry.wall ?? doc?.object;
        clearControlRing(wall?.doorControl);
        if (doc && wall && !wall.destroyed && isAnimatedDoor(doc)) {
            applyDoorMeshesProgress(wall, doc, doc.isOpen ? 1 : 0);
            if (hasAnyRestriction(doc)) {
                clearDoorPeek(doc, wall, { immediate: false, triggerPerception: true });
            }
        }
        _entries.delete(wallId);
    }
    // Also reset any saved-flag doors that had no active entry (including Boundless virtual doors)
    forEachSceneWallDoc((doc, wall) => {
        if (!isAnimatedDoor(doc) || !wall)
            return;
        if (!includeLocked && doc.ds === CONST.WALL_DOOR_STATES.LOCKED)
            return;
        if (readSavedFlag(doc) === null)
            return;
        if (includeLocked)
            _lockedPositions.delete(doc.id);
        clearControlRing(wall.doorControl);
        applyDoorMeshesProgress(wall, doc, doc.isOpen ? 1 : 0);
        if (hasAnyRestriction(doc)) {
            clearDoorPeek(doc, wall, { immediate: false, triggerPerception: true });
        }
    });
}
function clearSoundTimers() {
    for (const t of _soundTimers)
        clearTimeout(t);
    _soundTimers.clear();
}
/* ─── Lifecycle Hooks & Public API ─── */
Hooks.once("init", () => {
    game.settings.register(MODULE_ID, `${SK}.enabled`, {
        name: "showstopper.DoorPeek.Enabled.Name",
        hint: "showstopper.DoorPeek.Enabled.Hint",
        scope: "world",
        config: false,
        type: Boolean,
        default: DEFAULTS.enabled,
        onChange: () => {
            syncCache();
            if (isFeatureActive()) {
                restoreScenePeekDoors();
            }
            else {
                resetAllPeekVisuals({ includeLocked: false });
            }
        }
    });
    game.settings.register(MODULE_ID, `${SK}.requireAlt`, {
        name: "showstopper.DoorPeek.RequireAlt.Name",
        hint: "showstopper.DoorPeek.RequireAlt.Hint",
        scope: "client",
        config: false,
        type: Boolean,
        default: DEFAULTS.requireAlt,
        onChange: () => {
            syncCache();
        }
    });
    syncCache();
    installPatches();
    registerTwoWayDoors();
    registerPeekBridge({
        getProgress: (doc) => getEffectiveProgress(doc),
        getMotionState: (doc) => {
            if (!doc?.id)
                return null;
            const entry = _entries.get(doc.id);
            if (entry) {
                const velocity = entry.settled ? 0 : entry.velocity;
                return { progress: entry.current, velocity };
            }
            const handoff = _handoffMotion.get(doc.id);
            if (handoff) {
                if (nowMs() <= handoff.expiresAt) {
                    return { progress: handoff.progress, velocity: handoff.velocity };
                }
                _handoffMotion.delete(doc.id);
            }
            return null;
        },
        shouldSuppressAnimate: (doc) => _suppressNativeAnimateIds.has(doc.id),
        onMeshInit: (doc, wall, mesh) => {
            if (doc?.id && !_lastKnownDs.has(doc.id)) {
                _lastKnownDs.set(doc.id, doc.ds);
            }
            if (!isDoorLightingEnabled())
                return;
            const p = getEffectiveProgress(doc);
            if (p !== null) {
                if (doc.ds === CONST.WALL_DOOR_STATES.LOCKED) {
                    _lockedPositions.set(doc.id, p);
                }
                applySingleMeshProgress(mesh, doc, p);
                drawControlRing(wall?.doorControl, p, 0);
            }
        },
        onMeshAnimate: (doc, wall, mesh, targetOpen) => {
            return beginNativeAnimRing(doc, wall, mesh, targetOpen);
        },
        onMeshAnimateSettled: (doc, wall, mesh, targetOpen, completed, gen) => {
            settleNativeAnimRing(doc, wall, mesh, targetOpen, completed, gen);
        },
        onAnimateSkipped: (doc, wall, _mesh, targetOpen) => {
            // If a prior threshold ds commit or reload kept DoorMesh.#open out of sync with the live pose,
            // smoothly finish the slide toward the newly requested open/closed state here.
            if (!doc?.id || !wall || wall.destroyed || !isDoorLightingEnabled())
                return;
            if (doc.ds === CONST.WALL_DOOR_STATES.LOCKED)
                return;
            if (_suppressNativeAnimateIds.has(doc.id))
                return;
            if (readSavedFlag(doc) !== null)
                return;
            const goal = targetOpen ? 1 : 0;
            const cur = estimateCurrentProgress(wall, doc);
            if (Math.abs(cur - goal) <= 0.02)
                return;
            const entry = getOrCreateEntry(wall, doc, cur);
            entry.localOrigin = false;
            entry.pendingCommit = false;
            entry.target = goal;
            entry.omega = getDoorClickOmega(doc);
            entry.settled = false;
            entry.ringActiveUntil = 0;
            attachTicker();
        },
        onLightingToggle: (enabled) => {
            if (enabled) {
                restoreScenePeekDoors();
            }
            else {
                resetAllPeekVisuals({ includeLocked: true });
            }
        }
    });
    registerRawHandler(NET_NS, handleRemotePeek);
    registerRawHandler(COMMIT_NS, handleGMCommit);
    registerAPI("doorPeek", {
        PASSABLE_THRESHOLD: PEEK_PASSABLE_THRESHOLD,
        getOpenThreshold: (wallOrDoc) => getDoorOpenThreshold(wallOrDoc?.document ?? wallOrDoc),
        isEnabled: () => _enabled,
        isActive: () => isFeatureActive(),
        isRequireAlt: () => _requireAlt,
        async setEnabled(value) {
            await game.settings.set(MODULE_ID, `${SK}.enabled`, Boolean(value));
        },
        async setRequireAlt(value) {
            await game.settings.set(MODULE_ID, `${SK}.requireAlt`, Boolean(value));
        },
        getProgress(wallOrDoc) {
            const doc = wallOrDoc?.document ?? wallOrDoc;
            if (!doc)
                return 0;
            const p = getEffectiveProgress(doc);
            return p !== null ? p : (doc.isOpen ? 1 : 0);
        },
        setProgress(wallOrDoc, progress, { broadcast = true, commit = true } = {}) {
            const doc = wallOrDoc?.document ?? wallOrDoc;
            const wall = doc?.object ?? wallOrDoc;
            if (!doc?.id || !wall || !isFeatureActive() || !isAnimatedDoor(doc))
                return false;
            const target = clamp(Number(progress) || 0, 0, 1);
            const entry = getOrCreateEntry(wall, doc);
            entry.target = target;
            entry.omega = getDoorSpringOmega(doc);
            entry.localOrigin = commit;
            entry.settled = false;
            entry.ringActiveUntil = nowMs() + RING_HOLD_MS;
            if (broadcast)
                sendNetworkUpdate(entry, "none", target > entry.current, entry.omega);
            if (commit)
                scheduleCommit(entry, 250);
            attachTicker();
            return true;
        },
        isBidirectional: (wallOrDoc) => isBidirectionalDoor(wallOrDoc),
        resolveDirection: (wall, wantToward, event = null) => resolveTwoWayDoorDirection(wall, wantToward, event)
    });
});
Hooks.on("canvasReady", () => {
    attachCanvasWheelListeners();
    restoreScenePeekDoors();
});
Hooks.on("createWall", (doc) => {
    if (!doc?.id || doc.parent?.id !== canvas?.scene?.id)
        return;
    _lastKnownDs.set(doc.id, doc.ds);
});
Hooks.on("updateWall", (doc, changed, options) => {
    if (!doc?.id || !canvas?.ready || doc.parent?.id !== canvas.scene?.id)
        return;
    const wall = doc.object;
    const states = CONST.WALL_DOOR_STATES;
    const wasUnlockedInPlace = _justUnlockedInPlaceIds.delete(doc.id);
    const flagChanged = changed?.flags?.[MODULE_ID];
    const nextPeekVal = flagChanged && (FLAG_KEY in flagChanged) ? flagChanged[FLAG_KEY] : undefined;
    const isThresholdPeekCommit = Boolean(options?.ssDoorPeekCommit ||
        (typeof nextPeekVal === "number" && nextPeekVal > 0.005 && nextPeekVal < 0.995));
    if ("ds" in changed) {
        if (doc.ds === states.LOCKED) {
            _pendingDirSwitches.delete(doc.id);
            _bidiScrollStates.delete(doc.id);
            const lockedP = isDoorLightingEnabled() && isAnimatedDoor(doc) ? readSavedFlag(doc) : null;
            if (lockedP !== null && wall) {
                removeNativeRing(doc.id, { clearRing: false });
                removeEntry(doc.id, { clearRing: false });
                _lockedPositions.set(doc.id, lockedP);
                applyDoorMeshesProgress(wall, doc, lockedP);
                drawControlRing(wall.doorControl, lockedP, 0);
                if (hasAnyRestriction(doc)) {
                    syncDoorPeek(doc, wall, lockedP, { immediate: true, includeSounds: false });
                }
            }
            else {
                _lockedPositions.delete(doc.id);
                removeNativeRing(doc.id, { clearRing: true });
                removeEntry(doc.id, { clearRing: true });
                if (isPrimaryActiveGM() && doc.getFlag?.(MODULE_ID, FLAG_KEY) !== undefined) {
                    const clearPatch = {};
                    setFlagDeletion(clearPatch, MODULE_ID, FLAG_KEY);
                    doc.update(clearPatch, { sound: false, ssDoorPeekCommit: true }).catch(() => { });
                }
            }
            return;
        }
        if (wasUnlockedInPlace || options?.ssDoorLockInPlace) {
            const saved = isDoorLightingEnabled() && isAnimatedDoor(doc) ? readSavedFlag(doc) : null;
            removeNativeRing(doc.id, { clearRing: false });
            removeEntry(doc.id, { clearRing: false });
            if (saved !== null && wall) {
                drawControlRing(wall.doorControl, saved, 0);
            }
            else if (wall) {
                clearControlRing(wall.doorControl);
            }
            return;
        }
        if (!isThresholdPeekCommit) {
            // External door toggle -> drop active peek immediately
            removeEntry(doc.id, { clearRing: true });
            if (isPrimaryActiveGM() && doc.getFlag?.(MODULE_ID, FLAG_KEY) !== undefined) {
                const clearPatch = {};
                setFlagDeletion(clearPatch, MODULE_ID, FLAG_KEY);
                doc.update(clearPatch, { sound: false, ssDoorPeekCommit: true }).catch(() => { });
            }
            return;
        }
    }
    if ("animation" in changed || flagChanged?.[BIDI_DOOR_FLAG] !== undefined || changed?.flags?.["empyrea-api"]?.[BIDI_DOOR_FLAG] !== undefined) {
        const ctrl = wall?.doorControl;
        if (ctrl) {
            const entry = _entries.get(doc.id);
            const nr = _nativeRings.get(doc.id);
            const saved = readSavedFlag(doc);
            if (entry)
                drawControlRing(ctrl, entry.current, computeRingHighlight(entry, nowMs()));
            else if (nr)
                drawControlRing(ctrl, nr.progress, computeNativeRingHighlight(nr, nowMs()));
            else if (saved !== null)
                drawControlRing(ctrl, saved, 0);
        }
    }
    if (flagChanged && (FLAG_KEY in flagChanged || `-=${FLAG_KEY}` in flagChanged)) {
        const saved = readSavedFlag(doc);
        if (doc.ds === states.LOCKED) {
            if (saved !== null && isDoorLightingEnabled() && wall && isAnimatedDoor(doc)) {
                _lockedPositions.set(doc.id, saved);
                applyDoorMeshesProgress(wall, doc, saved);
                drawControlRing(wall.doorControl, saved, 0);
                if (hasAnyRestriction(doc)) {
                    syncDoorPeek(doc, wall, saved, { immediate: true, includeSounds: false });
                }
            }
            else {
                _lockedPositions.delete(doc.id);
                if (wall && isAnimatedDoor(doc)) {
                    applyDoorMeshesProgress(wall, doc, 0);
                    clearControlRing(wall.doorControl);
                    if (hasAnyRestriction(doc)) {
                        clearDoorPeek(doc, wall, { immediate: true, triggerPerception: true });
                    }
                }
            }
            return;
        }
        const existing = _entries.get(doc.id);
        // Do not snap back while local user is still actively scrolling this wall
        if (existing?.localOrigin && (existing.commitTimer || !existing.settled))
            return;
        if (saved !== null && isDoorLightingEnabled() && wall && isAnimatedDoor(doc)) {
            const entry = getOrCreateEntry(wall, doc);
            entry.localOrigin = false;
            entry.target = saved;
            entry.omega = getDoorSpringOmega(doc);
            entry.settled = false;
            attachTicker();
        }
        else if (saved === null) {
            if (existing && !existing.localOrigin) {
                const target = doc.isOpen ? 1 : 0;
                existing.target = target;
                existing.settled = false;
                attachTicker();
            }
            else if (!existing && wall) {
                clearControlRing(wall.doorControl);
            }
        }
    }
});
Hooks.on("deleteWall", (doc) => {
    if (!doc?.id)
        return;
    _lastKnownDs.delete(doc.id);
    _lockedPositions.delete(doc.id);
    _justUnlockedInPlaceIds.delete(doc.id);
    removeNativeRing(doc.id, { clearRing: false });
    removeEntry(doc.id, { clearRing: false });
});
Hooks.on("canvasTearDown", () => {
    detachCanvasWheelListeners();
    detachTicker();
    clearSoundTimers();
    for (const entry of _entries.values())
        clearEntryTimers(entry);
    _entries.clear();
    _nativeRings.clear();
    _handoffMotion.clear();
    _remoteSeq.clear();
    _suppressNativeAnimateIds.clear();
    _bidiScrollStates.clear();
    _pendingDirSwitches.clear();
    _lastKnownDs.clear();
    _lockedPositions.clear();
    _justUnlockedInPlaceIds.clear();
    _hoveredControl = null;
    _activeScrollWallId = null;
    _cachedPerimeterScale = NaN;
    _cachedPerimeter = null;
});
