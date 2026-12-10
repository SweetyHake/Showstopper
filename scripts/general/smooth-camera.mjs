/**
 * Smooth Camera subsystem for Showstopper (Foundry VTT v14+).
 *
 * Uses a single unified PIXI.Ticker controller (`SmoothCameraController`) that
 * smoothly interpolates canvas panning (exponential damping) and cursor-anchored
 * zooming (logarithmic damping) simultaneously without interrupting one another.
 */
import { registerAPI } from "../core/runtime.mjs";
import { getCameraDeltaSec } from "../core/time-dilation.mjs";
import { is3DCanvasActive } from "../integrations/levels-3d.mjs";
const MODULE_ID = "showstopper";
const SETTING_NS = "smoothCamera";
const DEFAULTS = Object.freeze({
    enabled: true,
    followToken: true,
    panSpeed: 5,
    zoomSpeed: 4,
    followSpeed: 4
});
const SETTING_TYPES = {
    enabled: Boolean,
    followToken: Boolean,
    panSpeed: Number,
    zoomSpeed: Number,
    followSpeed: Number
};
const PATCH_ORIG = Symbol("showstopper.smoothCamera.orig");
const POS_EPSILON = 0.5;
const VEL_EPSILON = 2.0;
const LOG_SCALE_EPSILON = 0.002;
const MAX_FRAME_DT = 0.05;
const MANUAL_CAMERA_IMMUNITY_MS = 2500;
function nowWallMs() {
    return typeof performance !== "undefined" && typeof performance.now === "function"
        ? performance.now()
        : Date.now();
}
function readSetting(key) {
    try {
        const val = game.settings.get(MODULE_ID, `${SETTING_NS}.${key}`);
        if (val !== undefined)
            return val;
    }
    catch { /* fallback before init / headless tests */ }
    return DEFAULTS[key];
}
function unwrapOriginal(fn) {
    let cur = fn;
    const seen = new Set();
    while (cur && typeof cur === "function" && cur[PATCH_ORIG] && !seen.has(cur)) {
        seen.add(cur);
        cur = cur[PATCH_ORIG];
    }
    return cur;
}
function resolveClientToWorld(clientX, clientY) {
    if (!canvas?.stage)
        return null;
    if (typeof canvas.canvasCoordinatesFromClient === "function") {
        const pt = canvas.canvasCoordinatesFromClient({ x: clientX, y: clientY });
        if (pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
            return { x: pt.x, y: pt.y };
        }
    }
    const view = canvas.app?.view;
    if (!view || typeof canvas.stage.worldTransform?.applyInverse !== "function")
        return null;
    const rect = view.getBoundingClientRect();
    const inv = canvas.stage.worldTransform.applyInverse({
        x: clientX - rect.left,
        y: clientY - rect.top
    });
    return inv && Number.isFinite(inv.x) && Number.isFinite(inv.y) ? { x: inv.x, y: inv.y } : null;
}
function normalizeWheelNotches(event) {
    const raw = Number.isFinite(event?.delta) ? Number(event.delta) : (Number(event?.deltaY) || 0);
    if (!raw)
        return 0;
    const scaled = event.deltaMode === 1
        ? raw / 3
        : event.deltaMode === 2
            ? raw * 3
            : raw / 100;
    const mag = Math.min(1.0, Math.max(0.05, Math.abs(scaled)));
    return Math.sign(scaled) * mag;
}
class SmoothCameraController {
    constructor() {
        this._attached = false;
        this._running = false;
        this._applyingPan = false;
        this._goalPos = null;
        this._goalScale = null;
        this._zoomAnchor = null;
        this._dragging = false;
        this._dragMoved = false;
        this._lastDragScreen = null;
        this._dragVelX = 0;
        this._dragVelY = 0;
        this._lastDragMoveMs = 0;
        this._followTokens = new Set();
        this._followGraceFrames = 0;
        this._usingFollowSpeed = false;
        this._velX = 0;
        this._velY = 0;
        this._manualImmuneUntil = 0;
        this._panResolvers = [];
        this._origPan = null;
        this._origAnimatePan = null;
        this._origWheel = null;
        this._origDragStart = null;
        this._origDragMove = null;
        this._origDragDrop = null;
        this._origDragCancel = null;
        this._onWindowEndDrag = null;
        this._boundTick = () => this._tick();
    }
    get activeScaleGoal() {
        return this._goalScale;
    }
    get isFollowing() {
        return this._followTokens.size > 0;
    }
    /** Whether token-follow is temporarily suppressed because the user recently moved the camera manually. */
    get isManuallyImmune() {
        return this._dragging || nowWallMs() < this._manualImmuneUntil;
    }
    /** Suppress automatic token-follow for `durationMs` (default 2.5 s) after manual camera movement. */
    grantManualImmunity(durationMs = MANUAL_CAMERA_IMMUNITY_MS) {
        const dur = Math.max(0, Number(durationMs) || 0);
        if (dur <= 0) {
            this._manualImmuneUntil = 0;
            return;
        }
        this._manualImmuneUntil = Math.max(this._manualImmuneUntil, nowWallMs() + dur);
    }
    clearManualImmunity() {
        this._manualImmuneUntil = 0;
    }
    /**Check whether a token is actively executing a movement animation or held-WASD stride. */
    static isTokenActivelyMoving(tok) {
        if (!tok || tok.destroyed)
            return false;
        if (tok._ssActiveMoveAnim || tok._animation || tok.movementAnimationPromise)
            return true;
        if (tok._ssMoveTrackU !== undefined && tok._ssMoveTrackU !== null)
            return true;
        if (tok._ssFallPlunge || tok._ssAirJump)
            return true;
        if (tok.controlled && Boolean(showstopper?.tokenMovement?.isMoveKeyHeld?.()))
            return true;
        return false;
    }
    /** Compute a token's smooth visual center on the canvas without high-frequency step bob/wiggle or camera parallax feedback. */
    static resolveTokenSmoothCenter(tok) {
        if (!tok || tok.destroyed)
            return null;
        const grid = Number(canvas?.grid?.size ?? canvas?.dimensions?.size) || 100;
        const w = Number(tok.w) || ((Math.abs(Number(tok.document?.width ?? 1)) || 1) * grid);
        const h = Number(tok.h) || ((Math.abs(Number(tok.document?.height ?? 1)) || 1) * grid);
        const baseCenter = tok.center;
        const cx = Number.isFinite(baseCenter?.x)
            ? Number(baseCenter.x)
            : ((Number(tok.x ?? tok.document?.x) || 0) + w * 0.5);
        const cy = Number.isFinite(baseCenter?.y)
            ? Number(baseCenter.y)
            : ((Number(tok.y ?? tok.document?.y) || 0) + h * 0.5);
        if (!Number.isFinite(cx) || !Number.isFinite(cy))
            return null;
        const js = tok._ssJumpState;
        const paceX = Number(js?.paceOffsetX) || 0;
        const paceY = Number(js?.paceOffsetY) || 0;
        // Include steady airborne hover lift (free of sinusoidal bob and free of camera-dependent parallax)
        const hoverBlend = Number(tok._ssHoverBlend) || 0;
        const steadyLiftY = (hoverBlend > 0.02 && Number.isFinite(Number(js?.steadyLiftY)))
            ? ((Number(js.steadyLiftY) - paceY) * 0.55)
            : 0;
        return {
            x: cx + paceX,
            y: cy + paceY + steadyLiftY
        };
    }
    /** Whether the user is currently left-dragging a placeable or ruler on the canvas (e.g. token drag edge-pan). */
    _isObjectLeftDragActive() {
        if (this._dragging)
            return false;
        return Boolean(canvas?.tokens?._draggedToken ||
            canvas?.controls?.ruler?.active ||
            (canvas?.tokens?.preview?.children?.length ?? 0) > 0 ||
            canvas?.mouseInteractionManager?.isDragging);
    }
    /** Begin smoothly tracking an actively moving controlled token (or group of controlled tokens). */
    startFollowingToken(tok) {
        if (!readSetting("enabled") || !readSetting("followToken"))
            return false;
        if (is3DCanvasActive() || !canvas?.stage || !canvas?.app?.ticker)
            return false;
        if (globalThis.Boundless?.isCameraFlying)
            return false;
        if (this.isManuallyImmune)
            return false;
        // Yield to active timed cinematic camera sweeps (e.g. attack camera choreography)
        try {
            if (foundry?.canvas?.animation?.CanvasAnimation?.getAnimation?.("canvas.animatePan"))
                return false;
        }
        catch { /* ignore */ }
        // NOTE: Do NOT reject on `tok._preview`, `canvas.tokens._draggedToken`, or `canvas.controls.ruler.active` here!
        // In Foundry VTT v14, `Token#_onDragLeftDrop` commits `updateToken` BEFORE its `finally` block clears `_preview`,
        // `_draggedToken`, and the ruler — rejecting them here would silently block token-follow on every mouse drag-drop!
        const candidates = [];
        if (tok && !tok.destroyed && !tok.isPreview && tok.visible !== false) {
            candidates.push(tok);
        }
        else if (Array.isArray(canvas.tokens?.controlled)) {
            for (const c of canvas.tokens.controlled) {
                if (c && !c.destroyed && !c.isPreview && c.visible !== false)
                    candidates.push(c);
            }
        }
        if (!candidates.length)
            return false;
        const wasAlreadyFollowing = this._followTokens.size > 0 || this._usingFollowSpeed;
        for (const c of candidates) {
            this._followTokens.add(c);
        }
        if (!this._followTokens.size)
            return false;
        // Start from zero velocity when initiating a fresh follow so the camera accelerates smoothly from rest
        if (!wasAlreadyFollowing) {
            this._velX = 0;
            this._velY = 0;
        }
        // Allow 5 frames of grace so `_onDragLeftDrop`'s `finally` cleanup and `CanvasAnimation` startup complete cleanly
        this._followGraceFrames = Math.max(this._followGraceFrames, 5);
        this._usingFollowSpeed = true;
        // Keep zoom centered on the followed token rather than a stale off-center mouse anchor
        if (this._goalScale !== null)
            this._zoomAnchor = null;
        this._ensureTicker();
        return true;
    }
    stopFollow() {
        this._followTokens.clear();
        this._followGraceFrames = 0;
    }
    onTokenControlChanged(tok, controlled) {
        if (!tok)
            return;
        if (!controlled) {
            this._followTokens.delete(tok);
            return;
        }
        if (SmoothCameraController.isTokenActivelyMoving(tok)) {
            this.startFollowingToken(tok);
        }
    }
    /** Adjust an in-flight zoom target proportionally (used by elevation perspective camera zoom). */
    scaleGoalBy(ratio) {
        if (this._goalScale == null || !Number.isFinite(ratio) || !(ratio > 0))
            return;
        const raw = this._goalScale * ratio;
        const constrained = canvas?._constrainView?.({ scale: raw })?.scale ?? raw;
        if (Number.isFinite(constrained) && constrained > 0) {
            this._goalScale = constrained;
        }
    }
    cancelPan() {
        this.stopFollow();
        this._usingFollowSpeed = false;
        this._velX = 0;
        this._velY = 0;
        this._dragVelX = 0;
        this._dragVelY = 0;
        this._goalPos = null;
        this._dragging = false;
        this._dragMoved = false;
        this._lastDragScreen = null;
        this._flushPanResolvers();
        this._stopTickerIfIdle();
    }
    cancelZoom() {
        this._goalScale = null;
        this._zoomAnchor = null;
        this._stopTickerIfIdle();
    }
    cancelAll() {
        this.stopFollow();
        this._usingFollowSpeed = false;
        this._velX = 0;
        this._velY = 0;
        this._dragVelX = 0;
        this._dragVelY = 0;
        this._goalPos = null;
        this._goalScale = null;
        this._zoomAnchor = null;
        this._dragging = false;
        this._dragMoved = false;
        this._lastDragScreen = null;
        this._flushPanResolvers();
        this._stopTicker();
        try {
            foundry.canvas?.animation?.CanvasAnimation?.terminateAnimation?.("canvas.animatePan");
        }
        catch { /* non-critical */ }
    }
    /** Reset internal state on scene change before attaching to the new Canvas instance. */
    resetForCanvasInit() {
        this.cancelAll();
        this._manualImmuneUntil = 0;
        this._detachWindowListeners();
        this._origPan = null;
        this._origAnimatePan = null;
        this._origWheel = null;
        this._origDragStart = null;
        this._origDragMove = null;
        this._origDragDrop = null;
        this._origDragCancel = null;
        this._attached = false;
    }
    attach() {
        if (this._attached || !canvas)
            return;
        this._attached = true;
        this._hadOwnPan = Object.prototype.hasOwnProperty.call(canvas, "pan");
        this._hadOwnAnimatePan = Object.prototype.hasOwnProperty.call(canvas, "animatePan");
        const origPan = unwrapOriginal(canvas.pan);
        const origAnimatePan = unwrapOriginal(canvas.animatePan);
        const origWheel = unwrapOriginal(canvas._onMouseWheel);
        const origDragStart = unwrapOriginal(canvas._onDragRightStart);
        const origDragMove = unwrapOriginal(canvas._onDragRightMove);
        const origDragDrop = unwrapOriginal(canvas._onDragRightDrop);
        const origDragCancel = unwrapOriginal(canvas._onDragRightCancel);
        this._origPan = origPan.bind(canvas);
        this._origAnimatePan = origAnimatePan.bind(canvas);
        this._origWheel = origWheel;
        this._origDragStart = origDragStart;
        this._origDragMove = origDragMove;
        this._origDragDrop = origDragDrop;
        this._origDragCancel = origDragCancel;
        const self = this;
        const panWrapper = function (opts) {
            return self._handlePan(this, opts);
        };
        panWrapper[PATCH_ORIG] = origPan;
        canvas.pan = panWrapper;
        const animatePanWrapper = function (target, options = {}) {
            return self._handleAnimatePan(target, options);
        };
        animatePanWrapper[PATCH_ORIG] = origAnimatePan;
        canvas.animatePan = animatePanWrapper;
        const wheelWrapper = function (event) {
            return self._handleWheel(this, event);
        };
        wheelWrapper[PATCH_ORIG] = origWheel;
        canvas._onMouseWheel = wheelWrapper;
        const dragStartWrapper = function (event) {
            return self._handleDragStart(this, event);
        };
        dragStartWrapper[PATCH_ORIG] = origDragStart;
        canvas._onDragRightStart = dragStartWrapper;
        const dragMoveWrapper = function (event) {
            return self._handleDragMove(this, event);
        };
        dragMoveWrapper[PATCH_ORIG] = origDragMove;
        canvas._onDragRightMove = dragMoveWrapper;
        const dragDropWrapper = function (event) {
            self._endDrag();
            return origDragDrop?.call(this, event);
        };
        dragDropWrapper[PATCH_ORIG] = origDragDrop;
        canvas._onDragRightDrop = dragDropWrapper;
        const dragCancelWrapper = function (event) {
            self._endDrag();
            return origDragCancel?.call(this, event);
        };
        dragCancelWrapper[PATCH_ORIG] = origDragCancel;
        canvas._onDragRightCancel = dragCancelWrapper;
        this._attachWindowListeners();
    }
    detach() {
        if (!this._attached)
            return;
        this.cancelAll();
        this._detachWindowListeners();
        if (canvas) {
            if (this._origPan) {
                if (this._hadOwnPan)
                    canvas.pan = unwrapOriginal(canvas.pan);
                else
                    delete canvas.pan;
            }
            if (this._origAnimatePan) {
                if (this._hadOwnAnimatePan)
                    canvas.animatePan = unwrapOriginal(canvas.animatePan);
                else
                    delete canvas.animatePan;
            }
            if (this._origWheel)
                canvas._onMouseWheel = this._origWheel;
            if (this._origDragStart)
                canvas._onDragRightStart = this._origDragStart;
            if (this._origDragMove)
                canvas._onDragRightMove = this._origDragMove;
            if (this._origDragDrop)
                canvas._onDragRightDrop = this._origDragDrop;
            if (this._origDragCancel)
                canvas._onDragRightCancel = this._origDragCancel;
        }
        this._origPan = null;
        this._origAnimatePan = null;
        this._origWheel = null;
        this._origDragStart = null;
        this._origDragMove = null;
        this._origDragDrop = null;
        this._origDragCancel = null;
        this._attached = false;
    }
    /* ─── Internal Lifecycle Helpers ─── */
    _attachWindowListeners() {
        this._detachWindowListeners();
        this._onWindowEndDrag = () => this._endDrag();
        window?.addEventListener?.("pointerup", this._onWindowEndDrag);
        window?.addEventListener?.("blur", this._onWindowEndDrag);
    }
    _detachWindowListeners() {
        if (!this._onWindowEndDrag)
            return;
        window?.removeEventListener?.("pointerup", this._onWindowEndDrag);
        window?.removeEventListener?.("blur", this._onWindowEndDrag);
        this._onWindowEndDrag = null;
    }
    _endDrag() {
        if (this._dragMoved) {
            // Kinetic flick glide: if the user releases right-drag while the mouse was still in motion (< 90 ms since last move),
            // project a subtle inertial coast along the release velocity so camera dragging glides smoothly instead of stopping dead.
            const idleMs = nowWallMs() - this._lastDragMoveMs;
            if (idleMs >= 0 && idleMs < 90 && this._goalPos && canvas?.stage) {
                const freshness = 1 - idleMs / 90;
                const throwSec = 0.16 * freshness;
                let throwX = this._dragVelX * throwSec;
                let throwY = this._dragVelY * throwSec;
                const scale = Math.max(0.05, Number(canvas.stage.scale.x) || 1);
                const maxThrowWorld = 850 / scale;
                const throwDist = Math.hypot(throwX, throwY);
                if (throwDist > maxThrowWorld) {
                    const k = maxThrowWorld / throwDist;
                    throwX *= k;
                    throwY *= k;
                }
                if (throwDist > 2) {
                    const nextGoal = canvas._constrainView?.({
                        x: this._goalPos.x + throwX,
                        y: this._goalPos.y + throwY,
                        scale: this._goalScale ?? scale
                    });
                    this._goalPos = {
                        x: Number.isFinite(nextGoal?.x) ? nextGoal.x : (this._goalPos.x + throwX),
                        y: Number.isFinite(nextGoal?.y) ? nextGoal.y : (this._goalPos.y + throwY)
                    };
                    this._ensureTicker();
                }
            }
            this.grantManualImmunity();
        }
        this._dragging = false;
        this._dragMoved = false;
        this._dragVelX = 0;
        this._dragVelY = 0;
        this._lastDragScreen = null;
    }
    _ensureTicker() {
        if (this._running || !canvas?.app?.ticker)
            return;
        this._running = true;
        // Run right after CanvasAnimation (LOW + 1 = -24) and before app.render (LOW = -25) for zero-frame token-follow lag
        const priority = (globalThis.PIXI?.UPDATE_PRIORITY?.LOW ?? -25) + 0.5;
        canvas.app.ticker.add(this._boundTick, undefined, priority);
    }
    _stopTicker() {
        if (!this._running)
            return;
        this._running = false;
        try {
            canvas?.app?.ticker?.remove?.(this._boundTick);
        }
        catch { /* noop */ }
    }
    _stopTickerIfIdle() {
        if (this._goalPos === null && this._goalScale === null && this._followTokens.size === 0) {
            this._stopTicker();
        }
    }
    _flushPanResolvers() {
        if (!this._panResolvers.length)
            return;
        const list = this._panResolvers;
        this._panResolvers = [];
        for (const resolve of list) {
            try {
                resolve();
            }
            catch { /* noop */ }
        }
    }
    _invokeRawPan(opts) {
        this._applyingPan = true;
        try {
            return this._origPan(opts);
        }
        finally {
            this._applyingPan = false;
        }
    }
    /* ─── Canvas Handler Wrappers ─── */
    _handlePan(ctx, opts) {
        if (is3DCanvasActive()) {
            return this._origPan.call(ctx, opts);
        }
        const isInternal = this._applyingPan || Boolean(opts?.__sstInternal);
        let cleanOpts = opts;
        if (opts && typeof opts === "object" && "__sstInternal" in opts) {
            cleanOpts = { ...opts };
            delete cleanOpts.__sstInternal;
        }
        if (isInternal) {
            return this._origPan.call(ctx, cleanOpts);
        }
        // Preserve active right-click drag target if an external system shifts the pivot
        if (this._dragging && this._goalPos && canvas?.stage) {
            const prevX = canvas.stage.pivot.x;
            const prevY = canvas.stage.pivot.y;
            const res = this._origPan.call(ctx, cleanOpts);
            this._goalPos.x += canvas.stage.pivot.x - prevX;
            this._goalPos.y += canvas.stage.pivot.y - prevY;
            if (cleanOpts?.scale !== undefined) {
                this.cancelZoom();
            }
            return res;
        }
        // Smooth out native Foundry edge-pan while left-dragging a token/ruler without triggering manual-away immunity
        if (readSetting("enabled") &&
            this._isObjectLeftDragActive() &&
            cleanOpts &&
            cleanOpts.scale === undefined &&
            (cleanOpts.x !== undefined || cleanOpts.y !== undefined) &&
            canvas?.stage) {
            this.stopFollow();
            this._usingFollowSpeed = false;
            const curScale = Number(canvas.stage.scale.x) || 1;
            const rawX = Number.isFinite(cleanOpts.x) ? Number(cleanOpts.x) : Number(canvas.stage.pivot.x);
            const rawY = Number.isFinite(cleanOpts.y) ? Number(cleanOpts.y) : Number(canvas.stage.pivot.y);
            const constrained = canvas._constrainView?.({ x: rawX, y: rawY, scale: this._goalScale ?? curScale });
            this._goalPos = {
                x: Number.isFinite(constrained?.x) ? Number(constrained.x) : rawX,
                y: Number.isFinite(constrained?.y) ? Number(constrained.y) : rawY
            };
            this._ensureTicker();
            return;
        }
        // External non-drag pan overrides any active smooth pan/zoom/follow target
        const prevPivotX = Number(canvas?.stage?.pivot?.x);
        const prevPivotY = Number(canvas?.stage?.pivot?.y);
        this.stopFollow();
        this._usingFollowSpeed = false;
        this._velX = 0;
        this._velY = 0;
        this._goalPos = null;
        if (cleanOpts?.scale !== undefined || (cleanOpts?.x !== undefined && this._zoomAnchor)) {
            this._goalScale = null;
            this._zoomAnchor = null;
        }
        this._flushPanResolvers();
        this._stopTickerIfIdle();
        const res = this._origPan.call(ctx, cleanOpts);
        const nextPivotX = Number(canvas?.stage?.pivot?.x);
        const nextPivotY = Number(canvas?.stage?.pivot?.y);
        if ((cleanOpts?.x !== undefined || cleanOpts?.y !== undefined) &&
            Number.isFinite(prevPivotX) && Number.isFinite(prevPivotY) &&
            Number.isFinite(nextPivotX) && Number.isFinite(nextPivotY) &&
            Math.hypot(nextPivotX - prevPivotX, nextPivotY - prevPivotY) > 2) {
            this.grantManualImmunity();
        }
        return res;
    }
    _handleDragStart(ctx, event) {
        if (is3DCanvasActive() || !canvas?.app || !canvas?.stage || !readSetting("enabled")) {
            return this._origDragStart?.call(ctx, event);
        }
        // A bare right-click (e.g. opening TokenHUD without moving the mouse) must NOT grant immunity yet
        this._dragging = true;
        this._dragMoved = false;
        this._dragVelX = 0;
        this._dragVelY = 0;
        this._lastDragMoveMs = nowWallMs();
        const gx = Number(event?.global?.x ?? event?.globalX);
        const gy = Number(event?.global?.y ?? event?.globalY);
        this._lastDragScreen = Number.isFinite(gx) && Number.isFinite(gy) ? { x: gx, y: gy } : null;
        return this._origDragStart?.call(ctx, event);
    }
    _handleDragMove(ctx, event) {
        if (is3DCanvasActive() || !canvas?.app || !canvas?.stage || !readSetting("enabled")) {
            return this._origDragMove?.call(ctx, event);
        }
        const gx = Number(event?.global?.x ?? event?.globalX);
        const gy = Number(event?.global?.y ?? event?.globalY);
        if (!Number.isFinite(gx) || !Number.isFinite(gy))
            return;
        if (!this._dragging || !this._lastDragScreen) {
            this._dragging = true;
            this._dragMoved = false;
            this._dragVelX = 0;
            this._dragVelY = 0;
            this._lastDragMoveMs = nowWallMs();
            this._lastDragScreen = { x: gx, y: gy };
            return;
        }
        const screenDx = gx - this._lastDragScreen.x;
        const screenDy = gy - this._lastDragScreen.y;
        this._lastDragScreen = { x: gx, y: gy };
        if (screenDx === 0 && screenDy === 0)
            return;
        this._dragMoved = true;
        this.stopFollow();
        this._usingFollowSpeed = false;
        this._velX = 0;
        this._velY = 0;
        this.grantManualImmunity();
        const scale = Number(canvas.stage.scale.x) || 1;
        if (!(scale > 0))
            return;
        const dragMod = Number(globalThis.CONFIG?.Canvas?.dragSpeedModifier) || 1;
        const worldDx = (screenDx * dragMod) / scale;
        const worldDy = (screenDy * dragMod) / scale;
        const now = nowWallMs();
        const dtMove = Math.max(0.004, Math.min(0.08, (now - (this._lastDragMoveMs || now)) * 0.001));
        this._lastDragMoveMs = now;
        const instVx = -worldDx / dtMove;
        const instVy = -worldDy / dtMove;
        this._dragVelX = this._dragVelX * 0.55 + instVx * 0.45;
        this._dragVelY = this._dragVelY * 0.55 + instVy * 0.45;
        try {
            foundry.canvas?.animation?.CanvasAnimation?.terminateAnimation?.("canvas.animatePan");
        }
        catch { /* noop */ }
        this._flushPanResolvers();
        const baseX = this._goalPos ? this._goalPos.x : canvas.stage.pivot.x;
        const baseY = this._goalPos ? this._goalPos.y : canvas.stage.pivot.y;
        const nextGoal = canvas._constrainView?.({
            x: baseX - worldDx,
            y: baseY - worldDy,
            scale: this._goalScale ?? scale
        });
        this._goalPos = {
            x: Number.isFinite(nextGoal?.x) ? nextGoal.x : (baseX - worldDx),
            y: Number.isFinite(nextGoal?.y) ? nextGoal.y : (baseY - worldDy)
        };
        // Match core Foundry drag behavior by resetting token tab cycling
        if (canvas.tokens)
            canvas.tokens._tabIndex = null;
        this._ensureTicker();
    }
    _handleWheel(ctx, event) {
        if (is3DCanvasActive() || !canvas?.app || !canvas?.stage || !readSetting("enabled")) {
            return this._origWheel?.call(ctx, event);
        }
        const notches = normalizeWheelNotches(event);
        if (!notches)
            return;
        const anchor = resolveClientToWorld(event.clientX, event.clientY);
        if (!anchor)
            return;
        try {
            foundry.canvas?.animation?.CanvasAnimation?.terminateAnimation?.("canvas.animatePan");
        }
        catch { /* noop */ }
        const baseScale = this._goalScale ?? (Number(canvas.stage.scale.x) || 1);
        const factor = Math.pow(1.05, -notches);
        const rawScale = baseScale * factor;
        const constrained = canvas._constrainView?.({ scale: rawScale })?.scale ?? rawScale;
        if (!Number.isFinite(constrained) || !(constrained > 0))
            return;
        this._goalScale = constrained;
        this._zoomAnchor = this._followTokens.size > 0 ? null : anchor;
        this._ensureTicker();
    }
    /** Check whether a native Foundry `animatePan` target corresponds to an already-followed moving token (e.g. core edge-pan). */
    _matchesFollowedTokenTarget(target) {
        if (!this._followTokens.size || !target)
            return false;
        const tx = target.x !== undefined ? Number(target.x) : Number(canvas?.stage?.pivot?.x);
        const ty = target.y !== undefined ? Number(target.y) : Number(canvas?.stage?.pivot?.y);
        if (!Number.isFinite(tx) || !Number.isFinite(ty))
            return false;
        const grid = Number(canvas?.grid?.size ?? canvas?.dimensions?.size) || 100;
        const maxDist = grid * 2.75;
        for (const tok of this._followTokens) {
            if (!tok || tok.destroyed)
                continue;
            const live = SmoothCameraController.resolveTokenSmoothCenter(tok);
            if (live && Math.hypot(tx - live.x, ty - live.y) <= maxDist)
                return true;
            const w = Number(tok.w) || ((Math.abs(Number(tok.document?.width ?? 1)) || 1) * grid);
            const h = Number(tok.h) || ((Math.abs(Number(tok.document?.height ?? 1)) || 1) * grid);
            const docX = Number(tok.document?.x ?? tok.document?._source?.x);
            const docY = Number(tok.document?.y ?? tok.document?._source?.y);
            if (Number.isFinite(docX) && Number.isFinite(docY)) {
                if (Math.hypot(tx - (docX + w * 0.5), ty - (docY + h * 0.5)) <= maxDist)
                    return true;
            }
        }
        return false;
    }
    /** Check whether a pan target sits near any currently controlled token (so Tab-switching to your hero doesn't trigger manual-away immunity). */
    _isNearAnyControlledToken(tx, ty) {
        const controlled = canvas?.tokens?.controlled;
        if (!Array.isArray(controlled) || !controlled.length)
            return false;
        const grid = Number(canvas?.grid?.size ?? canvas?.dimensions?.size) || 100;
        const maxDist = grid * 2.5;
        for (const tok of controlled) {
            if (!tok || tok.destroyed)
                continue;
            const pt = SmoothCameraController.resolveTokenSmoothCenter(tok);
            if (pt && Math.hypot(tx - pt.x, ty - pt.y) <= maxDist)
                return true;
        }
        return false;
    }
    _handleAnimatePan(target, options = {}) {
        if (is3DCanvasActive()) {
            this.cancelAll();
            // Invoke the prototype method rather than `_origAnimatePan` so `levels-3d-preview`'s
            // libWrapper MIXED wrapper on `Canvas.prototype.animatePan` is never shadowed.
            const protoPan = foundry?.canvas?.Canvas?.prototype?.animatePan;
            if (typeof protoPan === "function" && protoPan !== canvas?.animatePan) {
                return protoPan.call(canvas, target, options);
            }
            return this._origAnimatePan(target, options);
        }
        if (!readSetting("enabled") || !canvas?.app || !canvas?.stage) {
            return this._origAnimatePan(target, options);
        }
        // Exact-duration choreographies (e.g. attack camera sweeps) bypass exponential damping
        if (target?.__sstTimed) {
            const cleanTarget = { ...target };
            delete cleanTarget.__sstTimed;
            this.cancelAll();
            return this._origAnimatePan(cleanTarget, options);
        }
        const hasX = target && target.x !== undefined;
        const hasY = target && target.y !== undefined;
        const hasScale = target && target.scale !== undefined;
        if ((hasX && !Number.isFinite(target.x)) || (hasY && !Number.isFinite(target.y))
            || (hasScale && (!Number.isFinite(target.scale) || !(target.scale > 0)))) {
            return this._origAnimatePan(target, options);
        }
        // Absorb redundant native Foundry edge-pans targeting the token we are already smoothly following
        if (!hasScale && (hasX || hasY) && readSetting("followToken") && this._matchesFollowedTokenTarget(target)) {
            return new Promise((resolve) => {
                this._panResolvers.push(() => resolve(true));
                this._ensureTicker();
            });
        }
        if (hasScale) {
            this.cancelAll();
        }
        else {
            this.cancelPan();
            this._zoomAnchor = null;
            try {
                foundry.canvas?.animation?.CanvasAnimation?.terminateAnimation?.("canvas.animatePan");
            }
            catch { /* non-critical */ }
        }
        const constrained = canvas._constrainView?.({
            x: hasX ? target.x : canvas.stage.pivot.x,
            y: hasY ? target.y : canvas.stage.pivot.y,
            scale: hasScale ? target.scale : (this._goalScale ?? canvas.stage.scale.x)
        });
        if (hasX || hasY) {
            const gx = Number.isFinite(constrained?.x) ? constrained.x : (hasX ? target.x : canvas.stage.pivot.x);
            const gy = Number.isFinite(constrained?.y) ? constrained.y : (hasY ? target.y : canvas.stage.pivot.y);
            this._goalPos = { x: gx, y: gy };
            // Looking away at another spot (e.g. ping / remote portrait) grants manual immunity so follow doesn't snap back immediately
            if (!this._isNearAnyControlledToken(gx, gy)) {
                this.grantManualImmunity();
            }
        }
        if (hasScale) {
            const s = Number.isFinite(constrained?.scale) ? constrained.scale : target.scale;
            if (s > 0)
                this._goalScale = s;
            this._zoomAnchor = null;
        }
        if (this._goalPos === null && this._goalScale === null) {
            return Promise.resolve(true);
        }
        return new Promise((resolve) => {
            this._panResolvers.push(() => resolve(true));
            this._ensureTicker();
        });
    }
    /* ─── Unified Frame Step ─── */
    _stepFollowTarget(curScale) {
        if (!this._followTokens.size)
            return;
        const inGrace = this._followGraceFrames > 0;
        if (!readSetting("followToken") || this.isManuallyImmune) {
            this.stopFollow();
            return;
        }
        // Only yield to a NEW mid-flight left-drag/ruler started after the drop's initial grace frames
        if (!inGrace && (canvas?.controls?.ruler?.active || canvas?.tokens?._draggedToken)) {
            this.stopFollow();
            return;
        }
        const hasControlled = Array.isArray(canvas?.tokens?.controlled) && canvas.tokens.controlled.length > 0;
        let sumX = 0;
        let sumY = 0;
        let count = 0;
        let anyMoving = false;
        for (const tok of Array.from(this._followTokens)) {
            if (!tok || tok.destroyed || tok.isPreview || tok.visible === false || (!inGrace && tok._preview)) {
                this._followTokens.delete(tok);
                continue;
            }
            if (hasControlled && !tok.controlled) {
                this._followTokens.delete(tok);
                continue;
            }
            const pt = SmoothCameraController.resolveTokenSmoothCenter(tok);
            if (!pt) {
                this._followTokens.delete(tok);
                continue;
            }
            sumX += pt.x;
            sumY += pt.y;
            count++;
            if (SmoothCameraController.isTokenActivelyMoving(tok)) {
                anyMoving = true;
            }
        }
        if (this._followGraceFrames > 0) {
            this._followGraceFrames--;
            if (count > 0)
                anyMoving = true;
        }
        if (count === 0) {
            this.stopFollow();
            return;
        }
        const rawX = sumX / count;
        const rawY = sumY / count;
        const effScale = this._goalScale ?? curScale;
        const constrained = canvas?._constrainView?.({ x: rawX, y: rawY, scale: effScale });
        this._goalPos = {
            x: Number.isFinite(constrained?.x) ? Number(constrained.x) : rawX,
            y: Number.isFinite(constrained?.y) ? Number(constrained.y) : rawY
        };
        this._usingFollowSpeed = true;
        // Once every tracked token finishes moving, release active tracking so exponential damping settles to rest cleanly
        if (!anyMoving) {
            this.stopFollow();
        }
    }
    _tick() {
        if (!canvas?.stage || !canvas?.app?.ticker) {
            this.cancelAll();
            return;
        }
        if (globalThis.Boundless?.isCameraFlying) {
            this.cancelAll();
            return;
        }
        const dt = getCameraDeltaSec(MAX_FRAME_DT);
        const curX = Number(canvas.stage.pivot.x);
        const curY = Number(canvas.stage.pivot.y);
        const curScale = Number(canvas.stage.scale.x);
        if (!Number.isFinite(curX) || !Number.isFinite(curY) || !Number.isFinite(curScale) || !(curScale > 0)) {
            this.cancelAll();
            return;
        }
        if (this._followTokens.size > 0) {
            this._stepFollowTarget(curScale);
        }
        let nextX = curX;
        let nextY = curY;
        let nextScale;
        let changed = false;
        // 1) Logarithmic zoom damping (simultaneous with panning)
        if (this._goalScale !== null) {
            const targetScale = this._goalScale;
            if (!Number.isFinite(targetScale) || !(targetScale > 0)) {
                this._goalScale = null;
                this._zoomAnchor = null;
            }
            else {
                const logRatio = Math.log(targetScale / curScale);
                const zSpeed = Math.max(0.1, Number(readSetting("zoomSpeed")) || DEFAULTS.zoomSpeed);
                const zBlend = 1 - Math.exp(-zSpeed * dt);
                const zoomDone = Math.abs(logRatio) < LOG_SCALE_EPSILON;
                const stepScale = zoomDone ? targetScale : curScale * Math.exp(logRatio * zBlend);
                nextScale = stepScale;
                changed = true;
                // Cursor-anchored zoom: keep `_zoomAnchor` stationary under the pointer and shift active pan goal by the same delta
                if (this._zoomAnchor && this._followTokens.size === 0) {
                    const shiftFactor = 1 - curScale / stepScale;
                    const shiftX = (this._zoomAnchor.x - curX) * shiftFactor;
                    const shiftY = (this._zoomAnchor.y - curY) * shiftFactor;
                    nextX += shiftX;
                    nextY += shiftY;
                    if (this._goalPos) {
                        this._goalPos.x += shiftX;
                        this._goalPos.y += shiftY;
                    }
                }
                if (zoomDone) {
                    this._goalScale = null;
                    this._zoomAnchor = null;
                }
            }
        }
        // 2) Pan & inertial token-follow damping:
        //    - Active token-follow (`_usingFollowSpeed`) runs a 2nd-order critically-damped spring (`x'' + 2ω x' + ω²(x - g) = 0`)
        //      with continuous velocity `(_velX, _velY)` so the camera eases smoothly out of rest (`v = 0`) without an instant frame-1 jolt,
        //      carves smooth C¹ arcs around corners, and glides gently to a stop with zero overshoot;
        //    - Direct right-click dragging & programmatic pans keep crisp 1st-order exponential response.
        if (this._goalPos !== null) {
            const goalX = this._goalPos.x;
            const goalY = this._goalPos.y;
            const dx = goalX - nextX;
            const dy = goalY - nextY;
            if (!Number.isFinite(dx) || !Number.isFinite(dy)) {
                this._goalPos = null;
                this._usingFollowSpeed = false;
                this._velX = 0;
                this._velY = 0;
            }
            else if (this._usingFollowSpeed && !this._dragging) {
                const fSpeed = Math.max(0.25, Number(readSetting("followSpeed")) || DEFAULTS.followSpeed);
                const omega = fSpeed * 0.95;
                const activelyTracking = this._followTokens.size > 0;
                const dist = Math.hypot(dx, dy);
                const speed = Math.hypot(this._velX, this._velY);
                const panDone = !activelyTracking && dist < POS_EPSILON && speed < VEL_EPSILON;
                if (panDone) {
                    nextX = goalX;
                    nextY = goalY;
                    this._goalPos = null;
                    this._usingFollowSpeed = false;
                    this._velX = 0;
                    this._velY = 0;
                    changed = true;
                }
                else if (dist > 0.01 || speed > 0.1) {
                    const d0X = nextX - goalX;
                    const d0Y = nextY - goalY;
                    const exp = Math.exp(-omega * dt);
                    const tempX = (this._velX + omega * d0X) * dt;
                    const tempY = (this._velY + omega * d0Y) * dt;
                    nextX = goalX + (d0X + tempX) * exp;
                    nextY = goalY + (d0Y + tempY) * exp;
                    this._velX = (this._velX - omega * tempX) * exp;
                    this._velY = (this._velY - omega * tempY) * exp;
                    changed = true;
                }
            }
            else {
                const pSpeed = Math.max(0.1, Number(readSetting("panSpeed")) || DEFAULTS.panSpeed);
                const pBlend = 1 - Math.exp(-pSpeed * dt);
                const panDone = !this._dragging && Math.abs(dx) < POS_EPSILON && Math.abs(dy) < POS_EPSILON;
                if (panDone) {
                    nextX = goalX;
                    nextY = goalY;
                    this._goalPos = null;
                    this._velX = 0;
                    this._velY = 0;
                }
                else if (Math.abs(dx) > 0.01 || Math.abs(dy) > 0.01) {
                    nextX += dx * pBlend;
                    nextY += dy * pBlend;
                    changed = true;
                }
                if (panDone)
                    changed = true;
            }
        }
        if (changed) {
            const panOpts = { x: nextX, y: nextY };
            if (nextScale !== undefined)
                panOpts.scale = nextScale;
            this._invokeRawPan(panOpts);
        }
        if (this._goalPos === null && this._goalScale === null && this._followTokens.size === 0) {
            this._flushPanResolvers();
            this._stopTicker();
        }
    }
}
const _controller = new SmoothCameraController();
function killPan() {
    _controller.cancelPan();
}
function killZoom() {
    _controller.cancelZoom();
}
/* ─── Settings Dialog (ApplicationV2) ─── */
const _appApi = foundry?.applications?.api;
const _BaseSmoothCameraApp = (_appApi && typeof _appApi.HandlebarsApplicationMixin === "function" && _appApi.ApplicationV2)
    ? _appApi.HandlebarsApplicationMixin(_appApi.ApplicationV2)
    : class {
    };
class SmoothCameraConfig extends _BaseSmoothCameraApp {
    static DEFAULT_OPTIONS = {
        id: "sst-smooth-camera-cfg",
        classes: ["showstopper-app", "effect-settings-dialog"],
        tag: "form",
        form: {
            handler: SmoothCameraConfig._submit,
            closeOnSubmit: true
        },
        window: {
            title: "showstopper.SmoothCamera.Title",
            icon: "fas fa-video"
        },
        position: { width: 420 }
    };
    static PARTS = {
        form: { template: `modules/${MODULE_ID}/templates/smooth-camera-config.hbs` }
    };
    async _prepareContext() {
        return {
            enabled: readSetting("enabled"),
            followToken: readSetting("followToken"),
            panSpeed: readSetting("panSpeed"),
            zoomSpeed: readSetting("zoomSpeed"),
            followSpeed: readSetting("followSpeed")
        };
    }
    static async _submit(_event, _form, formData) {
        const data = formData.object;
        for (const key of Object.keys(SETTING_TYPES)) {
            if (SETTING_TYPES[key] === Boolean && !(key in data))
                data[key] = false;
        }
        for (const [key, value] of Object.entries(data)) {
            if (key in DEFAULTS) {
                await game.settings.set(MODULE_ID, `${SETTING_NS}.${key}`, value);
            }
        }
        if (!readSetting("followToken"))
            _controller.stopFollow();
        if (readSetting("enabled"))
            _controller.attach();
        else
            _controller.detach();
    }
    _onRender() {
        const root = this.element;
        root?.querySelectorAll?.(".sst-field-pair").forEach((group) => {
            const range = group.querySelector('input[type="range"]');
            const num = group.querySelector('input[type="number"]');
            if (!range || !num)
                return;
            range.addEventListener("input", () => { num.value = range.value; });
            num.addEventListener("input", () => {
                const clamped = Math.max(+range.min, Math.min(+range.max, +num.value));
                range.value = clamped;
            });
            num.addEventListener("change", () => {
                const clamped = Math.max(+range.min, Math.min(+range.max, +num.value));
                num.value = clamped;
                range.value = clamped;
            });
        });
        const followBox = root?.querySelector?.('input[name="followToken"]');
        if (followBox) {
            const syncFollowSub = () => {
                const on = Boolean(followBox.checked);
                const rows = root.querySelectorAll?.('[data-follow-sub="true"]');
                if (!rows)
                    return;
                for (let i = 0; i < rows.length; i++) {
                    rows[i]?.classList?.toggle?.("is-sub-disabled", !on);
                }
            };
            syncFollowSub();
            followBox.addEventListener?.("change", syncFollowSub);
        }
    }
}
/* ─── Foundry Lifecycle Hooks ─── */
if (typeof Hooks !== "undefined") {
    Hooks.once("init", () => {
        for (const [key, defaultVal] of Object.entries(DEFAULTS)) {
            game.settings.register(MODULE_ID, `${SETTING_NS}.${key}`, {
                scope: "client",
                config: false,
                type: SETTING_TYPES[key],
                default: defaultVal,
                name: `showstopper.SmoothCamera.${key[0].toUpperCase() + key.slice(1)}.Name`,
                hint: `showstopper.SmoothCamera.${key[0].toUpperCase() + key.slice(1)}.Hint`,
                onChange: () => {
                    if (!readSetting("followToken"))
                        _controller.stopFollow();
                    if (readSetting("enabled"))
                        _controller.attach();
                    else
                        _controller.detach();
                }
            });
        }
        game.settings.registerMenu(MODULE_ID, `${SETTING_NS}.menu`, {
            name: "showstopper.SmoothCamera.Title",
            label: "showstopper.SmoothCamera.Label",
            hint: "showstopper.SmoothCamera.MenuHint",
            icon: "fas fa-video",
            type: SmoothCameraConfig,
            restricted: false
        });
        registerAPI("smoothCamera", {
            isEnabled: () => Boolean(readSetting("enabled")),
            isFollowEnabled: () => Boolean(readSetting("enabled") && readSetting("followToken")),
            isFollowing: () => _controller.isFollowing,
            isManuallyImmune: () => _controller.isManuallyImmune,
            grantManualImmunity: (ms) => _controller.grantManualImmunity(ms),
            clearManualImmunity: () => _controller.clearManualImmunity(),
            followToken: (tok) => _controller.startFollowingToken(tok),
            stopFollow: () => _controller.stopFollow(),
            cancelPan: () => _controller.cancelPan(),
            cancelZoom: () => _controller.cancelZoom(),
            cancelAll: () => _controller.cancelAll(),
            scaleGoalBy: (ratio) => _controller.scaleGoalBy(ratio)
        });
    });
    Hooks.on("canvasInit", () => {
        _controller.resetForCanvasInit();
        if (readSetting("enabled"))
            _controller.attach();
    });
    Hooks.on("canvasReady", () => {
        if (readSetting("enabled"))
            _controller.attach();
    });
    Hooks.on("controlToken", (token, controlled) => {
        _controller.onTokenControlChanged(token, Boolean(controlled));
    });
    Hooks.on("updateToken", (doc, changed, options, userId) => {
        if (!changed || (!("x" in changed) && !("y" in changed)))
            return;
        if (!readSetting("enabled") || !readSetting("followToken"))
            return;
        if (options?.animate === false && !options?._movement)
            return;
        const tok = doc?.object;
        if (!tok || tok.destroyed || tok.isPreview || tok.visible === false)
            return;
        if (doc?.hidden && !game?.user?.isGM)
            return;
        const controlledList = canvas?.tokens?.controlled;
        const hasControlled = Array.isArray(controlledList) && controlledList.length > 0;
        const initiatedBySelf = Boolean(userId && game?.user?.id && userId === game.user.id);
        const isActiveForUser = Boolean(tok.controlled ||
            (!hasControlled && initiatedBySelf && tok.isOwner !== false) ||
            (!hasControlled && !game?.user?.isGM && game?.user?.character?.id && doc?.actorId === game.user.character.id));
        if (!isActiveForUser)
            return;
        _controller.startFollowingToken(tok);
    });
    Hooks.on("canvasTearDown", () => {
        _controller.cancelAll();
    });
    Hooks.on("3DCanvasToggleMode", (active) => {
        if (active)
            _controller.cancelAll();
    });
}
export { SmoothCameraConfig, SmoothCameraController, _controller as smoothCameraController, killPan, killZoom };
