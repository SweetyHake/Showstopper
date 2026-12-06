/**
 * Smooth Camera subsystem for Showstopper (Foundry VTT v14+).
 *
 * Uses a single unified PIXI.Ticker controller (`SmoothCameraController`) that
 * smoothly interpolates canvas panning (exponential damping) and cursor-anchored
 * zooming (logarithmic damping) simultaneously without interrupting one another.
 */
import { registerAPI } from "../core/runtime.mjs";
import { is3DCanvasActive } from "../integrations/levels-3d.mjs";
const MODULE_ID = "showstopper";
const SETTING_NS = "smoothCamera";
const DEFAULTS = Object.freeze({
    enabled: true,
    panSpeed: 5,
    zoomSpeed: 4
});
const SETTING_TYPES = {
    enabled: Boolean,
    panSpeed: Number,
    zoomSpeed: Number
};
const PATCH_ORIG = Symbol("showstopper.smoothCamera.orig");
const POS_EPSILON = 0.5;
const LOG_SCALE_EPSILON = 0.002;
const MAX_FRAME_DT = 0.05;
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
        this._lastDragScreen = null;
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
        this._goalPos = null;
        this._dragging = false;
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
        this._goalPos = null;
        this._goalScale = null;
        this._zoomAnchor = null;
        this._dragging = false;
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
        window.addEventListener("pointerup", this._onWindowEndDrag);
        window.addEventListener("blur", this._onWindowEndDrag);
    }
    _detachWindowListeners() {
        if (!this._onWindowEndDrag)
            return;
        window.removeEventListener("pointerup", this._onWindowEndDrag);
        window.removeEventListener("blur", this._onWindowEndDrag);
        this._onWindowEndDrag = null;
    }
    _endDrag() {
        this._dragging = false;
        this._lastDragScreen = null;
    }
    _ensureTicker() {
        if (this._running || !canvas?.app?.ticker)
            return;
        this._running = true;
        canvas.app.ticker.add(this._boundTick);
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
        if (this._goalPos === null && this._goalScale === null) {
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
        // External non-drag pan overrides any active smooth pan/zoom target
        this._goalPos = null;
        if (cleanOpts?.scale !== undefined || (cleanOpts?.x !== undefined && this._zoomAnchor)) {
            this._goalScale = null;
            this._zoomAnchor = null;
        }
        this._flushPanResolvers();
        this._stopTickerIfIdle();
        return this._origPan.call(ctx, cleanOpts);
    }
    _handleDragStart(ctx, event) {
        if (is3DCanvasActive() || !canvas?.app || !canvas?.stage || !readSetting("enabled")) {
            return this._origDragStart?.call(ctx, event);
        }
        this._dragging = true;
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
            this._lastDragScreen = { x: gx, y: gy };
            return;
        }
        const screenDx = gx - this._lastDragScreen.x;
        const screenDy = gy - this._lastDragScreen.y;
        this._lastDragScreen = { x: gx, y: gy };
        if (screenDx === 0 && screenDy === 0)
            return;
        const scale = Number(canvas.stage.scale.x) || 1;
        if (!(scale > 0))
            return;
        const dragMod = Number(globalThis.CONFIG?.Canvas?.dragSpeedModifier) || 1;
        const worldDx = (screenDx * dragMod) / scale;
        const worldDy = (screenDy * dragMod) / scale;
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
        this._zoomAnchor = anchor;
        this._ensureTicker();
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
        this.cancelAll();
        const constrained = canvas._constrainView?.({
            x: hasX ? target.x : canvas.stage.pivot.x,
            y: hasY ? target.y : canvas.stage.pivot.y,
            scale: hasScale ? target.scale : canvas.stage.scale.x
        });
        if (hasX || hasY) {
            this._goalPos = {
                x: Number.isFinite(constrained?.x) ? constrained.x : (hasX ? target.x : canvas.stage.pivot.x),
                y: Number.isFinite(constrained?.y) ? constrained.y : (hasY ? target.y : canvas.stage.pivot.y)
            };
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
    _tick() {
        if (!canvas?.stage || !canvas?.app?.ticker) {
            this.cancelAll();
            return;
        }
        const dt = Math.min((Number(canvas.app.ticker.deltaMS) || 16.666) / 1000, MAX_FRAME_DT);
        const curX = Number(canvas.stage.pivot.x);
        const curY = Number(canvas.stage.pivot.y);
        const curScale = Number(canvas.stage.scale.x);
        if (!Number.isFinite(curX) || !Number.isFinite(curY) || !Number.isFinite(curScale) || !(curScale > 0)) {
            this.cancelAll();
            return;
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
                if (this._zoomAnchor) {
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
        // 2) Exponential pan damping
        if (this._goalPos !== null) {
            const dx = this._goalPos.x - nextX;
            const dy = this._goalPos.y - nextY;
            if (!Number.isFinite(dx) || !Number.isFinite(dy)) {
                this._goalPos = null;
            }
            else {
                const pSpeed = Math.max(0.1, Number(readSetting("panSpeed")) || DEFAULTS.panSpeed);
                const pBlend = 1 - Math.exp(-pSpeed * dt);
                const panDone = !this._dragging && Math.abs(dx) < POS_EPSILON && Math.abs(dy) < POS_EPSILON;
                if (panDone) {
                    nextX = this._goalPos.x;
                    nextY = this._goalPos.y;
                    this._goalPos = null;
                }
                else {
                    nextX += dx * pBlend;
                    nextY += dy * pBlend;
                }
                changed = true;
            }
        }
        if (changed) {
            const panOpts = { x: nextX, y: nextY };
            if (nextScale !== undefined)
                panOpts.scale = nextScale;
            this._invokeRawPan(panOpts);
        }
        if (this._goalPos === null && this._goalScale === null) {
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
const { HandlebarsApplicationMixin, ApplicationV2 } = foundry.applications.api;
class SmoothCameraConfig extends HandlebarsApplicationMixin(ApplicationV2) {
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
            panSpeed: readSetting("panSpeed"),
            zoomSpeed: readSetting("zoomSpeed")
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
        if (readSetting("enabled"))
            _controller.attach();
        else
            _controller.detach();
    }
    _onRender() {
        this.element.querySelectorAll(".sst-field-pair").forEach((group) => {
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
    }
}
/* ─── Foundry Lifecycle Hooks ─── */
Hooks.once("init", () => {
    for (const [key, defaultVal] of Object.entries(DEFAULTS)) {
        game.settings.register(MODULE_ID, `${SETTING_NS}.${key}`, {
            scope: "client",
            config: false,
            type: SETTING_TYPES[key],
            default: defaultVal,
            name: `showstopper.SmoothCamera.${key[0].toUpperCase() + key.slice(1)}.Name`,
            hint: `showstopper.SmoothCamera.${key[0].toUpperCase() + key.slice(1)}.Hint`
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
Hooks.once("canvasReady", () => {
    if (readSetting("enabled"))
        _controller.attach();
});
Hooks.on("canvasTearDown", () => {
    _controller.cancelAll();
});
Hooks.on("3DCanvasToggleMode", (active) => {
    if (active)
        _controller.cancelAll();
});
export { SmoothCameraConfig, SmoothCameraController, killPan, killZoom };
