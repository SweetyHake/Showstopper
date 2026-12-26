/**
 * Smooth UI & Scroll subsystem for Showstopper (Foundry VTT v14+).
 *
 * 1. Global Smooth Wheel Scroll (`SmoothScrollController`):
 *    Framerate-independent, C1-continuous critically-damped spring on `requestAnimationFrame`
 *    with instant reversal and adaptive rapid-flick responsiveness across all Foundry UI
 *    containers (sidebar, chat, actor/item sheets, journals, compendiums, dialogs).
 * 2. Smooth Chat & Combat Auto-Scroll:
 *    Routes `ChatLog#scrollBottom` (new messages & jump-to-bottom) and
 *    `CombatTracker#scrollToTurn` through `SmoothScrollController`.
 * 3. Smooth Window Dragging (144/240+ Hz):
 *    Lifts Foundry's hardcoded 60 FPS throttle in `Draggable#_onDragMouseMove` and glides
 *    windows smoothly to the pointer with tight spring micro-inertia.
 * 4. Smooth Folders, Windows, HUD, Context Menus & Tooltips:
 *    Web Animations API expand/collapse for directory & compendium folders plus
 *    GPU-composited transitions (`body.ss-smooth-windows`) for floating windows,
 *    Token HUD, context menus, and tooltips.
 */
import { registerAPI } from "../core/runtime.mjs";
import { clamp, nowWallMs as nowMs } from "../core/math-utils.mjs";
const MODULE_ID = "showstopper";
const SETTING_NS = "smoothScroll";
const DEFAULTS = Object.freeze({
    enabled: true,
    speed: 6,
    stepMultiplier: 1.25,
    smoothAutoScroll: true,
    smoothWindowDrag: true,
    smoothWindows: true,
    smoothFolders: true
});
const SETTING_TYPES = {
    enabled: Boolean,
    speed: Number,
    stepMultiplier: Number,
    smoothAutoScroll: Boolean,
    smoothWindowDrag: Boolean,
    smoothWindows: Boolean,
    smoothFolders: Boolean
};
const LIMITS = Object.freeze({
    speed: { min: 1, max: 20 },
    stepMultiplier: { min: 0.5, max: 3.0 }
});
const EXCLUDED_SELECTOR = "canvas, #board, [data-smooth-scroll='false'], .no-smooth-scroll";
const FAST_NON_SCROLL_TAGS = new Set([
    "CANVAS", "IMG", "SVG", "PATH", "I", "A", "BUTTON", "INPUT", "LABEL",
    "SELECT", "OPTION", "VIDEO", "AUDIO", "BR", "HR", "SPAN", "STRONG",
    "EM", "B", "SMALL", "CODE", "TR", "TH", "TD", "THEAD", "TBODY"
]);
const WHEEL_CACHE_TTL_MS = 150;
const SCROLL_EPSILON = 0.4;
const VELOCITY_EPSILON = 10.0;
const EXTERNAL_DRIFT_EPSILON = 4.0;
const MAX_FRAME_DT = 0.05;
const LINE_HEIGHT_PX = 33.33;
const WINDOW_DRAG_OMEGA = 38;
const WINDOW_DRAG_EPSILON = 0.25;
const WINDOW_DRAG_VEL_EPSILON = 12;
const NAV_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "]);
let _previewOverride = null;
const _folderAnims = new WeakMap();
function readSetting(key) {
    if (_previewOverride && key in _previewOverride && _previewOverride[key] !== undefined) {
        return _previewOverride[key];
    }
    try {
        const val = game.settings.get(MODULE_ID, `${SETTING_NS}.${key}`);
        if (val !== undefined)
            return val;
    }
    catch { /* fallback before init / headless tests */ }
    return DEFAULTS[key];
}
function readStoredSetting(key) {
    try {
        const val = game.settings.get(MODULE_ID, `${SETTING_NS}.${key}`);
        if (val !== undefined)
            return val;
    }
    catch { /* fallback before init */ }
    return DEFAULTS[key];
}
function resolveElement(node) {
    if (!node)
        return null;
    if (node.nodeType === 1)
        return node;
    if (node.nodeType === 3)
        return node.parentElement ?? null;
    return null;
}
function getParentAcrossShadow(el) {
    if (!el)
        return null;
    if (el.parentElement)
        return el.parentElement;
    const parentNode = el.parentNode;
    if (parentNode && parentNode.nodeType === 11 && parentNode.host) {
        return parentNode.host;
    }
    return null;
}
function isDocumentRoot(el) {
    if (!el)
        return true;
    if (typeof document !== "undefined") {
        if (el === document.body || el === document.documentElement)
            return true;
    }
    const tag = String(el.tagName || "").toUpperCase();
    return tag === "BODY" || tag === "HTML";
}
function isScrollableOverflow(overflowY) {
    return overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay";
}
function hasVerticalScrollSnap(style) {
    const snap = String(style?.scrollSnapType ?? "");
    if (!snap || snap === "none")
        return false;
    return /\b(y|block|both)\b/.test(snap);
}
function getScrollBounds(el, style) {
    const span = Math.max(0, (Number(el.scrollHeight) || 0) - (Number(el.clientHeight) || 0));
    const computed = style ?? getComputedStyle(el);
    const display = String(computed?.display ?? "");
    const isColumnReverse = display.includes("flex") && computed?.flexDirection === "column-reverse";
    if (isColumnReverse) {
        return { min: -span, max: 0, span, isColumnReverse: true };
    }
    return { min: 0, max: span, span, isColumnReverse: false };
}
function normalizeWheelDeltaY(event, targetEl) {
    const raw = Number(event?.deltaY) || 0;
    if (!raw)
        return 0;
    if (event.deltaMode === 1)
        return raw * LINE_HEIGHT_PX;
    if (event.deltaMode === 2)
        return raw * Math.max(100, (Number(targetEl?.clientHeight) || 300) * 0.85);
    return raw;
}
function applyScrollTop(el, value, useInstantScrollTo) {
    if (useInstantScrollTo && typeof el.scrollTo === "function") {
        el.scrollTo({ top: value, behavior: "instant" });
    }
    else {
        el.scrollTop = value;
    }
}
class SmoothScrollController {
    constructor() {
        this._attached = false;
        this._rafId = null;
        this._lastTime = 0;
        this._states = new Map();
        this._sbDrag = null;
        this._wheelCache = null;
        this._boundWheel = (event) => this._handleWheel(event);
        this._boundPointerDown = (event) => this._handlePointerDown(event);
        this._boundKeyDown = (event) => this._handleKeyDown(event);
        this._boundVisibility = () => {
            if (document?.hidden)
                this.cancelAll();
        };
        this._boundBlur = () => this.cancelAll();
        this._boundTick = (now) => this._tick(now);
    }
    attach() {
        if (this._attached || typeof window === "undefined")
            return;
        this._attached = true;
        // Bubble phase lets canvas zoom and custom module wheel widgets claim events via preventDefault() first
        window.addEventListener("wheel", this._boundWheel, { passive: false, capture: false });
        window.addEventListener("pointerdown", this._boundPointerDown, { passive: false, capture: true });
        window.addEventListener("touchstart", this._boundPointerDown, { passive: true, capture: true });
        window.addEventListener("keydown", this._boundKeyDown, { passive: true, capture: true });
        window.addEventListener("blur", this._boundBlur);
        document?.addEventListener?.("visibilitychange", this._boundVisibility);
    }
    detach() {
        if (!this._attached)
            return;
        this.cancelAll();
        if (typeof window !== "undefined") {
            window.removeEventListener("wheel", this._boundWheel, { capture: false });
            window.removeEventListener("pointerdown", this._boundPointerDown, { capture: true });
            window.removeEventListener("touchstart", this._boundPointerDown, { capture: true });
            window.removeEventListener("keydown", this._boundKeyDown, { capture: true });
            window.removeEventListener("blur", this._boundBlur);
        }
        document?.removeEventListener?.("visibilitychange", this._boundVisibility);
        this._attached = false;
    }
    _endScrollbarDrag() {
        const d = this._sbDrag;
        if (!d)
            return;
        this._sbDrag = null;
        if (typeof window !== "undefined") {
            window.removeEventListener("pointermove", d.onMove, { capture: true });
            window.removeEventListener("pointerup", d.onUp, { capture: true });
            window.removeEventListener("pointercancel", d.onUp, { capture: true });
        }
        document?.body?.classList?.remove?.("ss-scrollbar-dragging");
    }
    cancelElement(el) {
        if (this._sbDrag?.el === el)
            this._endScrollbarDrag();
        if (this._wheelCache?.el === el)
            this._wheelCache = null;
        this._states.delete(el);
        if (this._states.size === 0)
            this._stopLoop();
    }
    cancelAll() {
        this._endScrollbarDrag();
        this._wheelCache = null;
        this._states.clear();
        this._stopLoop();
    }
    _scrollToKnown(node, targetTop, bounds, useInstantScrollTo, { force = false, responsiveness = 1.0 } = {}) {
        if (bounds.span <= 1)
            return;
        const clamped = clamp(targetTop, bounds.min, bounds.max);
        if (!force && !readSetting("enabled")) {
            this.cancelElement(node);
            applyScrollTop(node, clamped, useInstantScrollTo);
            return;
        }
        const existing = this._states.get(node);
        const cur = existing ? existing.current : (Number(node.scrollTop) || 0);
        const delta = clamped - cur;
        if (Math.abs(delta) <= SCROLL_EPSILON) {
            this.cancelElement(node);
            applyScrollTop(node, clamped, useInstantScrollTo);
            return;
        }
        const resp = Math.max(1.0, Number(responsiveness) || 1.0);
        const omega = this._getOmega() * resp;
        if (existing) {
            existing.target = clamped;
            existing.responsiveness = Math.max(existing.responsiveness, resp);
            existing.isColumnReverse = bounds.isColumnReverse;
            existing.useInstantScrollTo = useInstantScrollTo;
            if (existing.velocity !== 0 && Math.sign(existing.velocity) !== Math.sign(delta)) {
                existing.velocity = delta * omega * 0.45;
            }
        }
        else {
            this._states.set(node, {
                current: cur,
                target: clamped,
                velocity: delta * omega * 0.45,
                responsiveness: resp,
                lastWheelTime: nowMs(),
                lastApplied: Number(node.scrollTop) || 0,
                lastScrollHeight: bounds.span + (Number(node.clientHeight) || 0),
                isColumnReverse: bounds.isColumnReverse,
                useInstantScrollTo
            });
        }
        this._ensureLoop();
    }
    /** Programmatically scroll any UI container smoothly to a target scrollTop. */
    scrollTo(el, targetTop, { force = false, responsiveness = 1.0 } = {}) {
        const node = resolveElement(el);
        if (!node || isDocumentRoot(node) || !Number.isFinite(targetTop))
            return;
        const style = getComputedStyle(node);
        const bounds = getScrollBounds(node, style);
        this._scrollToKnown(node, targetTop, bounds, style?.scrollBehavior === "smooth", { force, responsiveness });
    }
    /* ─── Internal Helpers ─── */
    _getOmega() {
        const speed = clamp(Number(readSetting("speed")) || DEFAULTS.speed, LIMITS.speed.min, LIMITS.speed.max);
        return speed * 2.2;
    }
    _ensureLoop() {
        if (this._rafId !== null)
            return;
        this._lastTime = nowMs();
        this._rafId = requestAnimationFrame(this._boundTick);
    }
    _stopLoop() {
        if (this._rafId !== null) {
            cancelAnimationFrame(this._rafId);
            this._rafId = null;
        }
        this._lastTime = 0;
    }
    _findScrollableTarget(startEl, deltaY) {
        const now = nowMs();
        const dir = deltaY < 0 ? -1 : 1;
        const cached = this._wheelCache;
        if (cached
            && cached.target === startEl
            && cached.dir === dir
            && (now - cached.at) <= WHEEL_CACHE_TTL_MS
            && cached.el?.isConnected) {
            const active = this._states.get(cached.el);
            const base = active ? active.target : (Number(cached.el.scrollTop) || 0);
            const canMove = dir < 0 ? base > cached.bounds.min + 0.5 : base < cached.bounds.max - 0.5;
            if (canMove) {
                return { el: cached.el, style: cached.style, bounds: cached.bounds };
            }
        }
        let cur = startEl;
        while (cur && cur.nodeType === 1 && !isDocumentRoot(cur)) {
            if (cur.matches?.(EXCLUDED_SELECTOR))
                return null;
            // Single-row native <select> elements do not scroll internally
            const isClosedSelect = cur.tagName === "SELECT" && !cur.multiple && !(Number(cur.size) > 1);
            if (!isClosedSelect) {
                const style = getComputedStyle(cur);
                if (isScrollableOverflow(style?.overflowY) && !hasVerticalScrollSnap(style)) {
                    const bounds = getScrollBounds(cur, style);
                    if (bounds.span > 1) {
                        const active = this._states.get(cur);
                        const base = active ? active.target : (Number(cur.scrollTop) || 0);
                        const canMoveUp = deltaY < 0 && base > bounds.min + 0.5;
                        const canMoveDown = deltaY > 0 && base < bounds.max - 0.5;
                        if (canMoveUp || canMoveDown) {
                            this._wheelCache = { target: startEl, dir, el: cur, style, bounds, at: now };
                            return { el: cur, style, bounds };
                        }
                    }
                }
            }
            cur = getParentAcrossShadow(cur);
        }
        this._wheelCache = null;
        return null;
    }
    /**
     * Reconcile external `scrollTop` changes.
     * Returns `false` if an external caller (e.g. instant jump or scrollbar drag)
     * took over and this animation should be cancelled; returns `true` to keep animating.
     */
    _reconcileExternalShift(el, state) {
        const actualTop = Number(el.scrollTop) || 0;
        const drift = actualTop - state.lastApplied;
        if (Math.abs(drift) <= EXTERNAL_DRIFT_EPSILON) {
            state.lastScrollHeight = Number(el.scrollHeight) || state.lastScrollHeight;
            return true;
        }
        // Preserve upward scroll momentum when Foundry's ChatLog prepends an older message batch
        // and shifts `scrollTop` forward by the prepended height.
        const nextHeight = Number(el.scrollHeight) || 0;
        const heightDelta = nextHeight - state.lastScrollHeight;
        if (!state.isColumnReverse
            && heightDelta > 0
            && drift > 0
            && Math.abs(drift - heightDelta) <= Math.max(32, heightDelta * 0.25)) {
            state.current += drift;
            state.target += drift;
            state.lastApplied = actualTop;
            state.lastScrollHeight = nextHeight;
            return true;
        }
        return false;
    }
    /* ─── Event Handlers ─── */
    _handleWheel(event) {
        if (!readSetting("enabled"))
            return;
        if (event.defaultPrevented)
            return;
        if (event.ctrlKey || event.metaKey || event.shiftKey)
            return;
        const rawY = Number(event.deltaY) || 0;
        const rawX = Number(event.deltaX) || 0;
        if (!rawY || Math.abs(rawX) > Math.abs(rawY))
            return;
        const rawTarget = (typeof event.composedPath === "function" ? event.composedPath()[0] : null) ?? event.target;
        const target = resolveElement(rawTarget);
        if (!target || isDocumentRoot(target))
            return;
        // Never intercept canvas zoom or explicitly opted-out widgets
        if (target.closest?.(EXCLUDED_SELECTOR))
            return;
        // Do not hijack focused numeric/range inputs where mouse wheel adjusts the value
        if (document?.activeElement === target
            && target.tagName === "INPUT"
            && (target.type === "number" || target.type === "range")) {
            return;
        }
        const found = this._findScrollableTarget(target, rawY);
        if (!found)
            return;
        const mult = clamp(Number(readSetting("stepMultiplier")) || DEFAULTS.stepMultiplier, LIMITS.stepMultiplier.min, LIMITS.stepMultiplier.max);
        const deltaPx = normalizeWheelDeltaY(event, found.el) * mult;
        if (!Number.isFinite(deltaPx) || deltaPx === 0)
            return;
        event.preventDefault();
        const { el, style, bounds } = found;
        const useInstantScrollTo = style?.scrollBehavior === "smooth";
        const omega = this._getOmega();
        let state = this._states.get(el);
        if (state) {
            if (!this._reconcileExternalShift(el, state)) {
                this._states.delete(el);
                state = undefined;
            }
        }
        const now = nowMs();
        if (state) {
            const wheelDt = now - state.lastWheelTime;
            state.lastWheelTime = now;
            const remaining = state.target - state.current;
            const reversed = (remaining !== 0 && Math.sign(remaining) !== Math.sign(deltaPx))
                || (state.velocity !== 0 && Math.sign(state.velocity) !== Math.sign(deltaPx));
            if (reversed) {
                // Drop opposing backlog & velocity immediately so rapid up/down flicks track the wheel with zero lag
                state.target = clamp(state.current + deltaPx, bounds.min, bounds.max);
                state.responsiveness = wheelDt < 220 ? 1.5 : 1.25;
                const effOmega = omega * state.responsiveness;
                const newDelta = state.target - state.current;
                state.velocity = newDelta * effOmega * 0.45;
            }
            else {
                // Pure target accumulation keeps same-direction scrolling C1-smooth while tightening response on rapid flicks
                state.target = clamp(state.target + deltaPx, bounds.min, bounds.max);
                if (wheelDt < 90) {
                    state.responsiveness = Math.min(1.45, state.responsiveness + 0.12);
                }
            }
            state.isColumnReverse = bounds.isColumnReverse;
            state.useInstantScrollTo = useInstantScrollTo;
        }
        else {
            const cur = Number(el.scrollTop) || 0;
            const targetTop = clamp(cur + deltaPx, bounds.min, bounds.max);
            const initialDelta = targetTop - cur;
            if (Math.abs(initialDelta) <= SCROLL_EPSILON)
                return;
            this._states.set(el, {
                current: cur,
                target: targetTop,
                velocity: initialDelta * omega * 0.45,
                responsiveness: 1.0,
                lastWheelTime: now,
                lastApplied: cur,
                lastScrollHeight: Number(el.scrollHeight) || 0,
                isColumnReverse: bounds.isColumnReverse,
                useInstantScrollTo
            });
        }
        this._ensureLoop();
    }
    _tryStartScrollbarDrag(event, target) {
        if (!readSetting("enabled"))
            return false;
        if (event.type !== "pointerdown" || event.button !== 0 || event.defaultPrevented)
            return false;
        if (!target || target.nodeType !== 1 || isDocumentRoot(target))
            return false;
        // Fast-path rejection: native scrollbars only appear on container elements, never on leaf controls/icons/canvas
        if (FAST_NON_SCROLL_TAGS.has(String(target.tagName || "").toUpperCase()))
            return false;
        if (target.childElementCount === 0 && target.tagName !== "TEXTAREA" && !target.textContent)
            return false;
        if (target.closest?.(EXCLUDED_SELECTOR))
            return false;
        const style = getComputedStyle(target);
        if (!isScrollableOverflow(style?.overflowY) || hasVerticalScrollSnap(style))
            return false;
        const bounds = getScrollBounds(target, style);
        if (bounds.span <= 1)
            return false;
        const borderLeft = parseFloat(style?.borderLeftWidth) || 0;
        const borderRight = parseFloat(style?.borderRightWidth) || 0;
        const scrollbarWidth = (Number(target.offsetWidth) || 0) - (Number(target.clientWidth) || 0) - borderLeft - borderRight;
        if (scrollbarWidth < 4)
            return false;
        const rect = target.getBoundingClientRect?.();
        if (!rect)
            return false;
        const trackTop = rect.top + (Number(target.clientTop) || 0);
        const trackHeight = Number(target.clientHeight) || 0;
        if (event.clientY < trackTop || event.clientY > trackTop + trackHeight)
            return false;
        const isRtl = style?.direction === "rtl";
        const onScrollbar = isRtl
            ? (event.clientX >= rect.left + borderLeft && event.clientX <= rect.left + borderLeft + scrollbarWidth + 2)
            : (event.clientX >= rect.left + (Number(target.clientLeft) || 0) + target.clientWidth - 1 && event.clientX <= rect.right - borderRight + 1);
        if (!onScrollbar)
            return false;
        this._endScrollbarDrag();
        event.preventDefault();
        const scrollH = Number(target.scrollHeight) || 1;
        const thumbHeight = Math.max(24, (trackHeight / scrollH) * trackHeight);
        const scrollableTrack = Math.max(1, trackHeight - thumbHeight);
        const active = this._states.get(target);
        const curTop = active ? active.current : (Number(target.scrollTop) || 0);
        const norm = clamp((curTop - bounds.min) / bounds.span, 0, 1);
        const thumbTop = trackTop + norm * scrollableTrack;
        const hitThumb = event.clientY >= thumbTop - 4 && event.clientY <= thumbTop + thumbHeight + 4;
        const grabOffset = hitThumb ? (event.clientY - thumbTop) : (thumbHeight * 0.5);
        const session = {
            el: target,
            trackTop,
            scrollableTrack,
            grabOffset,
            min: bounds.min,
            max: bounds.max,
            span: bounds.span,
            isColumnReverse: bounds.isColumnReverse,
            useInstantScrollTo: style?.scrollBehavior === "smooth",
            onMove: () => { },
            onUp: () => { }
        };
        const cachedBounds = {
            min: session.min,
            max: session.max,
            span: session.span,
            isColumnReverse: session.isColumnReverse
        };
        const scrollToPointer = (clientY) => {
            if (!target.isConnected) {
                this._endScrollbarDrag();
                return;
            }
            const t = clamp((clientY - session.trackTop - session.grabOffset) / session.scrollableTrack, 0, 1);
            this._scrollToKnown(target, session.min + t * session.span, cachedBounds, session.useInstantScrollTo, {
                force: true,
                responsiveness: 2.0
            });
        };
        session.onMove = (ev) => {
            ev.preventDefault();
            scrollToPointer(ev.clientY);
        };
        session.onUp = () => {
            this._endScrollbarDrag();
        };
        this._sbDrag = session;
        document?.body?.classList?.add?.("ss-scrollbar-dragging");
        window.addEventListener("pointermove", session.onMove, { passive: false, capture: true });
        window.addEventListener("pointerup", session.onUp, { capture: true });
        window.addEventListener("pointercancel", session.onUp, { capture: true });
        // If user clicked the empty scrollbar track, immediately glide to that spot
        if (!hitThumb) {
            scrollToPointer(event.clientY);
        }
        return true;
    }
    _handlePointerDown(event) {
        this._wheelCache = null;
        const target = resolveElement(event?.target);
        if (!target)
            return;
        if (this._tryStartScrollbarDrag(event, target))
            return;
        if (this._states.size === 0)
            return;
        for (const el of Array.from(this._states.keys())) {
            if (el === target || el.contains?.(target)) {
                this._states.delete(el);
            }
        }
        if (this._states.size === 0)
            this._stopLoop();
    }
    _handleKeyDown(event) {
        this._wheelCache = null;
        if (this._states.size === 0)
            return;
        if (!NAV_KEYS.has(event?.key))
            return;
        const target = resolveElement(event?.target);
        if (!target) {
            this.cancelAll();
            return;
        }
        for (const el of Array.from(this._states.keys())) {
            if (el === target || el.contains?.(target) || target.contains?.(el)) {
                this._states.delete(el);
            }
        }
        if (this._states.size === 0)
            this._stopLoop();
    }
    /* ─── Unified rAF Step (C1-Continuous Spring, Zero Read-After-Write Layout Thrashing) ─── */
    _tick(now) {
        if (this._states.size === 0) {
            this._stopLoop();
            return;
        }
        const rawDt = this._lastTime > 0 ? (now - this._lastTime) / 1000 : (1 / 144);
        const dt = rawDt > 0 ? Math.min(Math.max(rawDt, 0.0005), MAX_FRAME_DT) : (1 / 144);
        this._lastTime = now;
        const baseOmega = this._getOmega();
        const relaxFactor = Math.exp(-4.5 * dt);
        const pendingWrites = this._pendingWritesScratch ?? (this._pendingWritesScratch = []);
        pendingWrites.length = 0;
        // Phase 1: batch all DOM reads & physics updates before any writes (prevents forced reflow)
        // Deleting the current key during Map iteration is spec-legal — zero array allocation per frame.
        for (const [el, state] of this._states) {
            if (!el?.isConnected) {
                this._states.delete(el);
                continue;
            }
            if (!this._reconcileExternalShift(el, state)) {
                this._states.delete(el);
                continue;
            }
            const scrollH = Number(el.scrollHeight) || 0;
            const clientH = Number(el.clientHeight) || 0;
            const span = Math.max(0, scrollH - clientH);
            const min = state.isColumnReverse ? -span : 0;
            const max = state.isColumnReverse ? 0 : span;
            state.target = clamp(state.target, min, max);
            state.current = clamp(state.current, min, max);
            // Gently relax temporary rapid-scroll boost back toward 1.0 as the wheel settles
            if (state.responsiveness > 1.0) {
                state.responsiveness = 1.0 + (state.responsiveness - 1.0) * relaxFactor;
            }
            const omega = baseOmega * state.responsiveness;
            const exp = Math.exp(-omega * dt);
            // Exact analytical integration of x'' + 2*omega*x' + omega^2*(x - target) = 0
            const diff = state.current - state.target;
            const temp = (state.velocity + omega * diff) * dt;
            state.velocity = (state.velocity - omega * temp) * exp;
            let next = state.target + (diff + temp) * exp;
            if (next <= min) {
                next = min;
                if (state.velocity < 0)
                    state.velocity = 0;
            }
            else if (next >= max) {
                next = max;
                if (state.velocity > 0)
                    state.velocity = 0;
            }
            state.current = next;
            const remaining = state.target - state.current;
            if (Math.abs(remaining) <= SCROLL_EPSILON && Math.abs(state.velocity) <= VELOCITY_EPSILON) {
                pendingWrites.push({ el, value: state.target, instant: state.useInstantScrollTo });
                this._states.delete(el);
                continue;
            }
            state.lastApplied = state.current;
            state.lastScrollHeight = scrollH;
            pendingWrites.push({ el, value: state.current, instant: state.useInstantScrollTo });
        }
        // Phase 2: batch all DOM writes with zero subsequent reads in the same frame
        for (const w of pendingWrites) {
            applyScrollTop(w.el, w.value, w.instant);
        }
        if (this._states.size > 0) {
            this._rafId = requestAnimationFrame(this._boundTick);
        }
        else {
            this._rafId = null;
            this._lastTime = 0;
        }
    }
}
const _controller = new SmoothScrollController();
/* ─── Part 1: Smooth Chat & Combat Tracker Auto-Scroll ─── */
const _wrappedSmoothProtos = new WeakMap();
function markSmoothWrapped(proto, method) {
    let set = _wrappedSmoothProtos.get(proto);
    if (!set) {
        set = new Set();
        _wrappedSmoothProtos.set(proto, set);
    }
    if (set.has(method))
        return false;
    set.add(method);
    return true;
}
function registerSmoothMethod(Cls, targetPath, method, wrapper, type, requireOwn = false) {
    const proto = Cls?.prototype;
    if (!proto || typeof proto[method] !== "function")
        return;
    if (requireOwn && !Object.prototype.hasOwnProperty.call(proto, method))
        return;
    if (typeof libWrapper?.register !== "function")
        return;
    if (!markSmoothWrapped(proto, method))
        return;
    libWrapper.register(MODULE_ID, `${targetPath}.prototype.${method}`, wrapper, type);
}
function patchChatLogScrollBottom(Cls, targetPath = "foundry.applications.sidebar.tabs.ChatLog") {
    registerSmoothMethod(Cls, targetPath, "scrollBottom", async function (wrapped, { popout = false, waitImages = false, scrollOptions = {} } = {}) {
        if (!readSetting("smoothAutoScroll")) {
            return wrapped.call(this, { popout, waitImages, scrollOptions });
        }
        if (!this.rendered)
            return;
        const scroll = this.element?.querySelector?.(".chat-scroll");
        if (!scroll)
            return wrapped.call(this, { popout, waitImages, scrollOptions });
        if (waitImages && typeof this.constructor?.waitForImages === "function") {
            await this.constructor.waitForImages(scroll);
        }
        if (!scroll.isConnected)
            return;
        const maxScroll = Math.max(0, (Number(scroll.scrollHeight) || 0) - (Number(scroll.clientHeight) || 0));
        const isFirstInit = scroll.dataset?.ssChatInit !== "1";
        if (scroll.dataset)
            scroll.dataset.ssChatInit = "1";
        if (isFirstInit || scrollOptions?.behavior === "instant" || Math.abs(maxScroll - scroll.scrollTop) <= 2) {
            _controller.cancelElement(scroll);
            scroll.scrollTop = 0x7fffffbf;
        }
        else {
            _controller.scrollTo(scroll, maxScroll, { force: true });
        }
        if (popout)
            this.popout?.scrollBottom?.({ waitImages, scrollOptions });
    }, "MIXED");
}
function patchCombatTrackerScroll(Cls, targetPath = "foundry.applications.sidebar.tabs.CombatTracker") {
    registerSmoothMethod(Cls, targetPath, "scrollToTurn", function (wrapped) {
        if (!readSetting("smoothAutoScroll")) {
            return wrapped.call(this);
        }
        const active = this.element?.querySelector?.(".active");
        if (!active)
            return;
        const list = active.closest?.(".combat-tracker") ?? this.element?.querySelector?.(".combat-tracker");
        if (!list || (list.scrollHeight - list.clientHeight) <= 1) {
            return wrapped.call(this);
        }
        const listRect = list.getBoundingClientRect();
        const itemRect = active.getBoundingClientRect();
        const itemTopInContent = (itemRect.top - listRect.top) + (Number(list.scrollTop) || 0);
        const idealTop = itemTopInContent - (list.clientHeight - itemRect.height) * 0.5;
        _controller.scrollTo(list, idealTop, { force: true });
    }, "MIXED");
}
class SmoothWindowDragController {
    constructor() {
        this._attached = false;
        this._sessions = new Map();
        this._boundPointerDown = (event) => this._handlePointerDown(event);
    }
    attach() {
        if (this._attached || typeof window === "undefined")
            return;
        this._attached = true;
        window.addEventListener("pointerdown", this._boundPointerDown, { capture: true });
    }
    detach() {
        if (!this._attached)
            return;
        for (const el of Array.from(this._sessions.keys())) {
            this._finishSession(el, true);
        }
        if (typeof window !== "undefined") {
            window.removeEventListener("pointerdown", this._boundPointerDown, { capture: true });
        }
        this._attached = false;
    }
    _resolveApp(el) {
        if (!el)
            return null;
        if (el.id && foundry?.applications?.instances?.get) {
            const app = foundry.applications.instances.get(el.id);
            if (app)
                return app;
        }
        const appId = el.dataset?.appid;
        if (appId !== undefined && globalThis.ui?.windows?.[appId]) {
            return globalThis.ui.windows[appId];
        }
        return null;
    }
    _finishSession(el, commitPosition) {
        const s = this._sessions.get(el);
        if (!s)
            return;
        if (s.rafId !== null) {
            cancelAnimationFrame(s.rafId);
            s.rafId = null;
        }
        window.removeEventListener("pointermove", s.onMove, { capture: true });
        window.removeEventListener("pointerup", s.onUp, { capture: true });
        window.removeEventListener("pointercancel", s.onUp, { capture: true });
        window.removeEventListener("blur", s.onUp);
        this._sessions.delete(el);
        el.classList?.remove?.("ss-window-dragging");
        if (el.style) {
            el.style.transform = s.origTransform;
        }
        if (commitPosition && s.moved && s.app?.rendered && typeof s.app.setPosition === "function") {
            const finalLeft = Math.round(s.startLeft + s.curOffX);
            const finalTop = Math.round(s.startTop + s.curOffY);
            if (el.style) {
                el.style.left = `${finalLeft}px`;
                el.style.top = `${finalTop}px`;
            }
            s.app.setPosition({ left: finalLeft, top: finalTop });
        }
    }
    _handlePointerDown(event) {
        if (!readSetting("smoothWindowDrag"))
            return;
        if (event.button !== 0 || event.defaultPrevented)
            return;
        const target = resolveElement(event.target);
        if (!target)
            return;
        const header = target.closest?.(".window-header");
        if (!header)
            return;
        // Never hijack header buttons, links, inputs, or interactive controls
        if (target.closest?.(".header-control, button, a, input, select, textarea, [data-action]"))
            return;
        const el = header.closest?.(".application, .window-app");
        if (!el || el.classList?.contains?.("minimizing") || el.classList?.contains?.("maximizing"))
            return;
        const app = this._resolveApp(el);
        if (!app || !app.rendered || typeof app.setPosition !== "function")
            return;
        // Skip non-positioned apps or primary detached browser popup apps
        if (app.options?.window && app.options.window.positioned === false)
            return;
        if (app.window?.windowId && app.window.windowId === app.id)
            return;
        // If the window was still gliding from a previous release, commit its current visual position seamlessly
        if (this._sessions.has(el)) {
            this._finishSession(el, true);
        }
        // Stop ApplicationV2's built-in forced-reflow drag handler; keep bringToFront + dblclick intact
        event.stopPropagation();
        if (typeof app.bringToFront === "function")
            app.bringToFront();
        else if (typeof app.bringToTop === "function")
            app.bringToTop();
        const rect = el.getBoundingClientRect();
        const posLeft = Number(app.position?.left);
        const posTop = Number(app.position?.top);
        const startLeft = Number.isFinite(posLeft) ? posLeft : rect.left;
        const startTop = Number.isFinite(posTop) ? posTop : rect.top;
        const docEl = el.ownerDocument?.documentElement ?? document?.documentElement;
        const vw = Number(docEl?.clientWidth) || window.innerWidth || 1920;
        const vh = Number(docEl?.clientHeight) || window.innerHeight || 1080;
        const maxLeft = Math.max(vw - rect.width, 0);
        const maxTop = Math.max(vh - rect.height, 0);
        const origTransform = el.style?.transform ?? "";
        const baseTransformSuffix = origTransform ? ` ${origTransform}` : "";
        const session = {
            app,
            el,
            dragging: true,
            moved: false,
            startClientX: event.clientX,
            startClientY: event.clientY,
            startLeft,
            startTop,
            minOffX: -startLeft,
            maxOffX: maxLeft - startLeft,
            minOffY: -startTop,
            maxOffY: maxTop - startTop,
            curOffX: 0,
            curOffY: 0,
            velX: 0,
            velY: 0,
            targetOffX: 0,
            targetOffY: 0,
            lastIntX: 0,
            lastIntY: 0,
            origTransform,
            baseTransformSuffix,
            rafId: null,
            lastTime: nowMs(),
            onMove: () => { },
            onUp: () => { }
        };
        const tick = (now) => {
            if (this._sessions.get(el) !== session || !el.isConnected || !app.rendered) {
                this._finishSession(el, false);
                return;
            }
            const rawDt = (now - session.lastTime) / 1000;
            const dt = rawDt > 0 ? Math.min(Math.max(rawDt, 0.0005), MAX_FRAME_DT) : (1 / 144);
            session.lastTime = now;
            // Exact C1-continuous critically-damped spring on both axes (zero overshoot, silky at 144/240Hz)
            const exp = Math.exp(-WINDOW_DRAG_OMEGA * dt);
            const diffX = session.curOffX - session.targetOffX;
            const tempX = (session.velX + WINDOW_DRAG_OMEGA * diffX) * dt;
            session.velX = (session.velX - WINDOW_DRAG_OMEGA * tempX) * exp;
            session.curOffX = clamp(session.targetOffX + (diffX + tempX) * exp, session.minOffX, session.maxOffX);
            const diffY = session.curOffY - session.targetOffY;
            const tempY = (session.velY + WINDOW_DRAG_OMEGA * diffY) * dt;
            session.velY = (session.velY - WINDOW_DRAG_OMEGA * tempY) * exp;
            session.curOffY = clamp(session.targetOffY + (diffY + tempY) * exp, session.minOffY, session.maxOffY);
            const remX = session.targetOffX - session.curOffX;
            const remY = session.targetOffY - session.curOffY;
            if (!session.dragging
                && Math.abs(remX) <= WINDOW_DRAG_EPSILON
                && Math.abs(remY) <= WINDOW_DRAG_EPSILON
                && Math.abs(session.velX) <= WINDOW_DRAG_VEL_EPSILON
                && Math.abs(session.velY) <= WINDOW_DRAG_VEL_EPSILON) {
                session.curOffX = session.targetOffX;
                session.curOffY = session.targetOffY;
                this._finishSession(el, true);
                return;
            }
            // Integer-pixel GPU translate3d: zero main-thread layout reflow AND crisp pixel-aligned text
            const intX = Math.round(session.curOffX);
            const intY = Math.round(session.curOffY);
            if (intX !== session.lastIntX || intY !== session.lastIntY) {
                el.style.transform = `translate3d(${intX}px, ${intY}px, 0)${session.baseTransformSuffix}`;
                session.lastIntX = intX;
                session.lastIntY = intY;
            }
            session.rafId = requestAnimationFrame(tick);
        };
        session.onMove = (ev) => {
            const dx = ev.clientX - session.startClientX;
            const dy = ev.clientY - session.startClientY;
            if (!session.moved) {
                if (Math.abs(dx) < 2 && Math.abs(dy) < 2)
                    return;
                session.moved = true;
                el.classList?.add?.("ss-window-dragging");
            }
            ev.preventDefault();
            session.targetOffX = clamp(dx, session.minOffX, session.maxOffX);
            session.targetOffY = clamp(dy, session.minOffY, session.maxOffY);
            if (session.rafId === null) {
                session.lastTime = nowMs();
                session.rafId = requestAnimationFrame(tick);
            }
        };
        session.onUp = () => {
            window.removeEventListener("pointermove", session.onMove, { capture: true });
            window.removeEventListener("pointerup", session.onUp, { capture: true });
            window.removeEventListener("pointercancel", session.onUp, { capture: true });
            window.removeEventListener("blur", session.onUp);
            session.dragging = false;
            if (!session.moved || session.rafId === null) {
                this._finishSession(el, session.moved);
            }
        };
        this._sessions.set(el, session);
        window.addEventListener("pointermove", session.onMove, { capture: true });
        window.addEventListener("pointerup", session.onUp, { capture: true });
        window.addEventListener("pointercancel", session.onUp, { capture: true });
        window.addEventListener("blur", session.onUp);
    }
}
const _windowDragController = new SmoothWindowDragController();
function resolveDraggableEl(app) {
    const el = app?.element;
    if (!el)
        return null;
    return el.style ? el : (el[0]?.style ? el[0] : null);
}
function commitWindowDrag(draggable, d, commit) {
    if (d.rafId !== null) {
        cancelAnimationFrame(d.rafId);
        d.rafId = null;
    }
    d.active = false;
    if (draggable._ssDrag === d)
        draggable._ssDrag = null;
    const el = d.el;
    if (el) {
        el.classList?.remove?.("ss-window-dragging");
        if (el.style)
            el.style.transform = d.origTransform;
    }
    if (commit && d.moved && draggable.app?.rendered && typeof draggable.app.setPosition === "function") {
        const finalLeft = Math.round(d.curLeft);
        const finalTop = Math.round(d.curTop);
        if (el?.style) {
            el.style.left = `${finalLeft}px`;
            el.style.top = `${finalTop}px`;
        }
        draggable.app.setPosition({ left: finalLeft, top: finalTop });
    }
}
function stopWindowDrag(draggable, commit = false) {
    const d = draggable?._ssDrag;
    if (!d)
        return;
    commitWindowDrag(draggable, d, commit);
}
function patchDraggable(Cls, targetPath = "foundry.applications.ux.Draggable") {
    registerSmoothMethod(Cls, targetPath, "_onDragMouseDown", function (wrapped, event) {
        stopWindowDrag(this, true);
        const res = wrapped.call(this, event);
        if (!readSetting("smoothWindowDrag"))
            return res;
        const left = Number(this.position?.left);
        const top = Number(this.position?.top);
        if (!Number.isFinite(left) || !Number.isFinite(top))
            return res;
        const rawEl = this.element ?? this.app?.element;
        const el = rawEl ? (rawEl.style ? rawEl : (rawEl[0]?.style ? rawEl[0] : null)) : resolveDraggableEl(this.app);
        let minLeft = -Infinity;
        let maxLeft = Infinity;
        let minTop = -Infinity;
        let maxTop = Infinity;
        let origTransform = "";
        let baseTransformSuffix = "";
        if (el) {
            const rect = el.getBoundingClientRect?.();
            const docEl = el.ownerDocument?.documentElement ?? document?.documentElement;
            const vw = Number(docEl?.clientWidth) || window.innerWidth || 1920;
            const vh = Number(docEl?.clientHeight) || window.innerHeight || 1080;
            if (rect) {
                minLeft = Math.min(0, left);
                maxLeft = Math.max(vw - rect.width, 0, left);
                minTop = Math.min(0, top);
                maxTop = Math.max(vh - rect.height, 0, top);
            }
            origTransform = el.style?.transform ?? "";
            const computedTransform = origTransform
                ? origTransform
                : (typeof getComputedStyle === "function" ? (getComputedStyle(el)?.transform ?? "") : "");
            baseTransformSuffix = computedTransform && computedTransform !== "none" ? ` ${computedTransform}` : "";
        }
        this._ssDrag = {
            active: true,
            el,
            startLeft: left,
            startTop: top,
            minLeft,
            maxLeft,
            minTop,
            maxTop,
            curLeft: left,
            curTop: top,
            targetLeft: left,
            targetTop: top,
            lastIntX: 0,
            lastIntY: 0,
            origTransform,
            baseTransformSuffix,
            moved: false,
            rafId: null,
            lastTime: nowMs()
        };
        return res;
    }, "WRAPPER");
    registerSmoothMethod(Cls, targetPath, "_onDragMouseMove", function (wrapped, event) {
        const d = this._ssDrag;
        if (!readSetting("smoothWindowDrag") || !d || !this.app?.setPosition) {
            return wrapped.call(this, event);
        }
        event.preventDefault();
        const rawLeft = this.position.left + (event.clientX - this._initial.x);
        const rawTop = this.position.top + (event.clientY - this._initial.y);
        d.targetLeft = Number.isFinite(d.maxLeft) ? clamp(rawLeft, d.minLeft, d.maxLeft) : rawLeft;
        d.targetTop = Number.isFinite(d.maxTop) ? clamp(rawTop, d.minTop, d.maxTop) : rawTop;
        if (!d.moved) {
            d.moved = true;
            d.el?.classList?.add?.("ss-window-dragging");
        }
        if (d.rafId === null) {
            d.lastTime = nowMs();
            const tick = (now) => {
                if (this._ssDrag !== d || !this.app?.rendered) {
                    commitWindowDrag(this, d, false);
                    return;
                }
                const rawDt = (now - d.lastTime) / 1000;
                const dt = rawDt > 0 ? Math.min(Math.max(rawDt, 0.0005), MAX_FRAME_DT) : (1 / 144);
                d.lastTime = now;
                const blend = 1 - Math.exp(-WINDOW_DRAG_OMEGA * 0.75 * dt);
                const dx = d.targetLeft - d.curLeft;
                const dy = d.targetTop - d.curTop;
                if (!d.active && Math.abs(dx) <= WINDOW_DRAG_EPSILON && Math.abs(dy) <= WINDOW_DRAG_EPSILON) {
                    d.curLeft = d.targetLeft;
                    d.curTop = d.targetTop;
                    commitWindowDrag(this, d, true);
                    return;
                }
                d.curLeft += dx * blend;
                d.curTop += dy * blend;
                if (d.el?.style) {
                    const intX = Math.round(d.curLeft - d.startLeft);
                    const intY = Math.round(d.curTop - d.startTop);
                    if (intX !== d.lastIntX || intY !== d.lastIntY) {
                        d.el.style.transform = `translate3d(${intX}px, ${intY}px, 0)${d.baseTransformSuffix}`;
                        d.lastIntX = intX;
                        d.lastIntY = intY;
                    }
                }
                else {
                    this.app.setPosition({ left: d.curLeft, top: d.curTop });
                }
                d.rafId = requestAnimationFrame(tick);
            };
            d.rafId = requestAnimationFrame(tick);
        }
    }, "MIXED");
    registerSmoothMethod(Cls, targetPath, "_onDragMouseUp", function (wrapped, event) {
        const res = wrapped.call(this, event);
        const d = this._ssDrag;
        if (d) {
            d.active = false;
            if (d.rafId === null) {
                commitWindowDrag(this, d, d.moved);
            }
        }
        return res;
    }, "WRAPPER");
}
/* ─── Part 2B: Smooth Directory & Compendium Folder Expand / Collapse ─── */
const FOLDER_ANIM_MAX_CHILDREN = 40;
function patchFolderToggle(Cls, targetPath = "foundry.applications.sidebar.DocumentDirectory", requireOwn = false) {
    registerSmoothMethod(Cls, targetPath, "_onToggleFolder", function (wrapped, event, target) {
        if (!readSetting("smoothFolders") || _reducedMotionCached || typeof target?.closest !== "function") {
            return wrapped.call(this, event, target);
        }
        const folder = target.closest(".directory-item");
        const sub = folder?.querySelector?.(":scope > .subdirectory");
        const childCount = sub?.children?.length ?? 0;
        if (!folder || !sub || typeof sub.animate !== "function" || !childCount || childCount > FOLDER_ANIM_MAX_CHILDREN) {
            return wrapped.call(this, event, target);
        }
        const wasExpanded = folder.classList.contains("expanded");
        const prevAnim = _folderAnims.get(sub);
        const currentH = (prevAnim || wasExpanded) ? sub.getBoundingClientRect().height : 0;
        if (prevAnim) {
            prevAnim.cancel();
            _folderAnims.delete(sub);
        }
        const res = wrapped.call(this, event, target);
        const isNowExpanded = folder.classList.contains("expanded");
        if (isNowExpanded === wasExpanded)
            return res;
        if (isNowExpanded) {
            sub.style.display = "";
            sub.style.overflow = "hidden";
            const endH = sub.scrollHeight;
            if (endH <= 0) {
                sub.style.overflow = "";
                return res;
            }
            const startH = Math.min(currentH, endH);
            const anim = sub.animate([
                { height: `${startH}px`, opacity: startH > 0 ? 0.65 : 0 },
                { height: `${endH}px`, opacity: 1 }
            ], { duration: 200, easing: "cubic-bezier(0.22, 1, 0.36, 1)" });
            _folderAnims.set(sub, anim);
            const cleanup = () => {
                if (_folderAnims.get(sub) === anim) {
                    _folderAnims.delete(sub);
                    sub.style.overflow = "";
                    sub.style.display = "";
                }
            };
            anim.onfinish = cleanup;
            anim.oncancel = cleanup;
        }
        else {
            const startH = currentH > 0 ? currentH : sub.scrollHeight;
            if (startH <= 0)
                return res;
            sub.style.display = "block";
            sub.style.overflow = "hidden";
            const anim = sub.animate([
                { height: `${startH}px`, opacity: 1 },
                { height: "0px", opacity: 0 }
            ], { duration: 170, easing: "cubic-bezier(0.22, 1, 0.36, 1)" });
            _folderAnims.set(sub, anim);
            const cleanup = () => {
                if (_folderAnims.get(sub) === anim) {
                    _folderAnims.delete(sub);
                    sub.style.display = "";
                    sub.style.overflow = "";
                }
            };
            anim.onfinish = cleanup;
            anim.oncancel = cleanup;
        }
        return res;
    }, "WRAPPER", requireOwn);
}
function installUiPatches() {
    try {
        patchChatLogScrollBottom(foundry?.applications?.sidebar?.tabs?.ChatLog, "foundry.applications.sidebar.tabs.ChatLog");
        if (CONFIG?.ui?.chat && CONFIG.ui.chat !== foundry?.applications?.sidebar?.tabs?.ChatLog) {
            patchChatLogScrollBottom(CONFIG.ui.chat, "CONFIG.ui.chat");
        }
        patchCombatTrackerScroll(foundry?.applications?.sidebar?.tabs?.CombatTracker, "foundry.applications.sidebar.tabs.CombatTracker");
        if (CONFIG?.ui?.combat && CONFIG.ui.combat !== foundry?.applications?.sidebar?.tabs?.CombatTracker) {
            patchCombatTrackerScroll(CONFIG.ui.combat, "CONFIG.ui.combat");
        }
        patchDraggable(foundry?.applications?.ux?.Draggable, "foundry.applications.ux.Draggable");
        if (CONFIG?.ux?.Draggable && CONFIG.ux.Draggable !== foundry?.applications?.ux?.Draggable) {
            patchDraggable(CONFIG.ux.Draggable, "CONFIG.ux.Draggable");
        }
        patchFolderToggle(foundry?.applications?.sidebar?.DocumentDirectory, "foundry.applications.sidebar.DocumentDirectory", false);
        patchFolderToggle(foundry?.applications?.sidebar?.apps?.Compendium, "foundry.applications.sidebar.apps.Compendium", true);
    }
    catch (err) {
        console.warn("showstopper | smooth-scroll UI patch failed:", err);
    }
}
function syncBodyClasses() {
    document?.body?.classList?.toggle?.("ss-smooth-windows", Boolean(readSetting("smoothWindows")));
}
function syncAttachedState() {
    if (readSetting("enabled"))
        _controller.attach();
    else
        _controller.detach();
    if (readSetting("smoothWindowDrag"))
        _windowDragController.attach();
    else
        _windowDragController.detach();
    syncBodyClasses();
}
/* ─── Settings Dialog (ApplicationV2) ─── */
const { HandlebarsApplicationMixin, ApplicationV2 } = foundry.applications.api;
class SmoothScrollConfig extends HandlebarsApplicationMixin(ApplicationV2) {
    constructor(options = {}) {
        super(options);
        this._activeTab = typeof options?.initialTab === "string" ? options.initialTab : "scroll";
    }
    static DEFAULT_OPTIONS = {
        id: "sst-smooth-scroll-cfg",
        classes: ["showstopper-app", "effect-settings-dialog", "sst-iv-dialog"],
        tag: "form",
        form: {
            handler: SmoothScrollConfig._submit,
            closeOnSubmit: true
        },
        window: {
            title: "showstopper.SmoothScroll.Title",
            icon: "fas fa-arrows-up-down"
        },
        position: { width: 460 }
    };
    static PARTS = {
        form: { template: `modules/${MODULE_ID}/templates/smooth-scroll-config.hbs` }
    };
    async _prepareContext() {
        this._committed = false;
        return {
            activeTab: this._activeTab,
            enabled: readStoredSetting("enabled"),
            speed: clamp(Number(readStoredSetting("speed")) || DEFAULTS.speed, LIMITS.speed.min, LIMITS.speed.max),
            stepMultiplier: clamp(Number(readStoredSetting("stepMultiplier")) || DEFAULTS.stepMultiplier, LIMITS.stepMultiplier.min, LIMITS.stepMultiplier.max),
            smoothAutoScroll: readStoredSetting("smoothAutoScroll"),
            smoothWindowDrag: readStoredSetting("smoothWindowDrag"),
            smoothWindows: readStoredSetting("smoothWindows"),
            smoothFolders: readStoredSetting("smoothFolders")
        };
    }
    static async _submit(_event, _form, formData) {
        this._committed = true;
        _previewOverride = null;
        const data = formData.object;
        for (const key of Object.keys(SETTING_TYPES)) {
            if (SETTING_TYPES[key] === Boolean && !(key in data))
                data[key] = false;
        }
        if ("speed" in data) {
            data.speed = clamp(Number(data.speed) || DEFAULTS.speed, LIMITS.speed.min, LIMITS.speed.max);
        }
        if ("stepMultiplier" in data) {
            data.stepMultiplier = clamp(Number(data.stepMultiplier) || DEFAULTS.stepMultiplier, LIMITS.stepMultiplier.min, LIMITS.stepMultiplier.max);
        }
        for (const [key, value] of Object.entries(data)) {
            if (key in DEFAULTS) {
                await game.settings.set(MODULE_ID, `${SETTING_NS}.${key}`, value);
            }
        }
        syncAttachedState();
    }
    _onRender() {
        const el = this.element;
        if (!el)
            return;
        const tabBtns = el.querySelectorAll("[data-iv-tab]");
        const tabPanels = el.querySelectorAll("[data-iv-panel]");
        const scrollBody = el.querySelector(".effect-settings-body");
        const setTab = (tab) => {
            this._activeTab = tab;
            tabBtns.forEach((b) => b.classList.toggle("active", b.dataset.ivTab === tab));
            tabPanels.forEach((p) => p.classList.toggle("hidden", p.dataset.ivPanel !== tab));
            if (scrollBody)
                scrollBody.scrollTop = 0;
        };
        tabBtns.forEach((btn) => {
            btn.addEventListener("click", (ev) => {
                ev.preventDefault();
                setTab(btn.dataset.ivTab);
            });
        });
        const readChk = (name, def) => {
            const inp = el.querySelector(`input[name="${name}"]`);
            return inp ? Boolean(inp.checked) : def;
        };
        const speedRange = el.querySelector('input[type="range"][name="speed"]');
        const stepRange = el.querySelector('input[type="range"][name="stepMultiplier"]');
        const subRows = el.querySelectorAll('[data-scroll-sub="true"]');
        const syncPreview = () => {
            const enabled = readChk("enabled", DEFAULTS.enabled);
            const speed = clamp(Number(speedRange?.value) || DEFAULTS.speed, LIMITS.speed.min, LIMITS.speed.max);
            const stepMultiplier = clamp(Number(stepRange?.value) || DEFAULTS.stepMultiplier, LIMITS.stepMultiplier.min, LIMITS.stepMultiplier.max);
            _previewOverride = {
                enabled,
                speed,
                stepMultiplier,
                smoothAutoScroll: readChk("smoothAutoScroll", DEFAULTS.smoothAutoScroll),
                smoothWindowDrag: readChk("smoothWindowDrag", DEFAULTS.smoothWindowDrag),
                smoothWindows: readChk("smoothWindows", DEFAULTS.smoothWindows),
                smoothFolders: readChk("smoothFolders", DEFAULTS.smoothFolders)
            };
            subRows.forEach((row) => {
                row.classList.toggle("is-sub-disabled", !enabled);
                const numInput = row.querySelector('input[type="number"]:not([name])');
                if (numInput)
                    numInput.disabled = !enabled;
            });
            syncAttachedState();
        };
        syncPreview();
        el.querySelectorAll('input[type="checkbox"]').forEach((chk) => {
            chk.addEventListener("change", syncPreview);
        });
        el.querySelectorAll(".sst-field-pair").forEach((group) => {
            const range = group.querySelector('input[type="range"]');
            const num = group.querySelector('input[type="number"]');
            if (!range || !num)
                return;
            range.addEventListener("input", () => {
                num.value = range.value;
                syncPreview();
            });
            num.addEventListener("input", () => {
                const clamped = clamp(+num.value || +range.value, +range.min, +range.max);
                range.value = String(clamped);
                syncPreview();
            });
            num.addEventListener("change", () => {
                const clamped = clamp(+num.value || +range.value, +range.min, +range.max);
                num.value = String(clamped);
                range.value = String(clamped);
                syncPreview();
            });
        });
    }
    _onClose(options) {
        if (super._onClose)
            super._onClose(options);
        if (!this._committed) {
            _previewOverride = null;
            syncAttachedState();
        }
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
            name: `showstopper.SmoothScroll.${key[0].toUpperCase() + key.slice(1)}.Name`,
            hint: `showstopper.SmoothScroll.${key[0].toUpperCase() + key.slice(1)}.Hint`,
            onChange: () => syncAttachedState()
        });
    }
    game.settings.registerMenu(MODULE_ID, `${SETTING_NS}.menu`, {
        name: "showstopper.SmoothScroll.Title",
        label: "showstopper.SmoothScroll.Label",
        hint: "showstopper.SmoothScroll.MenuHint",
        icon: "fas fa-arrows-up-down",
        type: SmoothScrollConfig,
        restricted: false
    });
    registerAPI("smoothScroll", {
        isEnabled: () => Boolean(readSetting("enabled")),
        cancelAll: () => _controller.cancelAll(),
        scrollTo: (el, targetTop) => _controller.scrollTo(el, targetTop),
        openSettings: (tab) => new SmoothScrollConfig(tab ? { initialTab: tab } : {}).render(true)
    });
});
Hooks.once("ready", () => {
    installUiPatches();
    syncAttachedState();
});
let _reducedMotionMql = null;
let _reducedMotionCached = false;
if (typeof matchMedia === "function") {
    _reducedMotionMql = matchMedia("(prefers-reduced-motion: reduce)");
    _reducedMotionCached = Boolean(_reducedMotionMql?.matches);
    _reducedMotionMql?.addEventListener?.("change", (ev) => {
        _reducedMotionCached = Boolean(ev.matches);
    });
}
// One-shot window entrance animation on true first render only (never replays on drag or maximize)
Hooks.on("renderApplicationV2", (_app, el, _context, options) => {
    if (!options?.isFirstRender || _reducedMotionCached || !readSetting("smoothWindows"))
        return;
    if (!el || typeof el.animate !== "function")
        return;
    if (!el.querySelector?.(":scope > .window-header"))
        return;
    el.animate([
        { opacity: 0, transform: "translate3d(0, 6px, 0) scale(0.97)" },
        { opacity: 1, transform: "translate3d(0, 0, 0) scale(1)" }
    ], { duration: 170, easing: "cubic-bezier(0.22, 1, 0.36, 1)" });
});
export { SmoothScrollConfig, SmoothScrollController, SmoothWindowDragController, patchChatLogScrollBottom, patchCombatTrackerScroll, patchDraggable, patchFolderToggle };
