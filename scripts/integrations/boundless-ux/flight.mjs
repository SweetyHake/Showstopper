import { getBoundlessController, hasTokenPermissionLazy } from './utils.mjs';
const FLY_DEFAULT_RHO = 1.38;
const FLY_MIN_DURATION_MS = 1350;
const FLY_MAX_DURATION_MS = 3400;
const FLY_CANCEL_KEYS = new Set([
    'Escape',
    'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
    'KeyW', 'KeyA', 'KeyS', 'KeyD'
]);
function sampleBezier(a1, a2, u) {
    return (((1 - 3 * a2 + 3 * a1) * u + (3 * a2 - 6 * a1)) * u + 3 * a1) * u;
}
function sampleBezierSlope(a1, a2, u) {
    return (3 * (1 - 3 * a2 + 3 * a1) * u + 2 * (3 * a2 - 6 * a1)) * u + 3 * a1;
}
function cubicBezier(x1, y1, x2, y2, t) {
    if (t <= 0)
        return 0;
    if (t >= 1)
        return 1;
    let u = t;
    for (let i = 0; i < 6; i++) {
        const err = sampleBezier(x1, x2, u) - t;
        if (Math.abs(err) < 1e-6)
            break;
        const slope = sampleBezierSlope(x1, x2, u);
        if (Math.abs(slope) < 1e-6)
            break;
        u = Math.max(0, Math.min(1, u - err / slope));
    }
    return sampleBezier(y1, y2, u);
}
function easeCameraFlight(t) {
    return cubicBezier(0.36, 0.0, 0.22, 1.0, t);
}
/**
 * Optimal Van Wijk & Nuij (2003) zoom-and-pan trajectory in (x, y, viewWidth).
 */
export function buildFlightPath({ x0, y0, scale0, x1, y1, scale1, viewportSize, minScale, maxScale, rho = FLY_DEFAULT_RHO }) {
    const V = Math.max(256, viewportSize || 1200);
    const w0 = V / Math.max(scale0, 1e-4);
    const w1 = V / Math.max(scale1, 1e-4);
    const dx = x1 - x0;
    const dy = y1 - y0;
    const u1 = Math.hypot(dx, dy);
    const logRatio = Math.abs(Math.log(scale1 / Math.max(scale0, 1e-4)));
    if (u1 < 2 && logRatio < 0.01) {
        return { trivial: true, S: 0, sample: () => ({ x: x1, y: y1, scale: scale1 }) };
    }
    if (u1 < 1) {
        const k = w1 < w0 ? -1 : 1;
        const S = Math.abs(Math.log(w1 / w0)) / rho;
        return {
            trivial: false,
            S,
            sample(progress) {
                const s = S * progress;
                const w = w0 * Math.exp(k * rho * s);
                const scale = Math.max(minScale, Math.min(maxScale, V / w));
                return { x: x0 + dx * progress, y: y0 + dy * progress, scale };
            }
        };
    }
    const computeParams = (r) => {
        const r2 = r * r;
        const r4 = r2 * r2;
        const b0 = (w1 * w1 - w0 * w0 + r4 * u1 * u1) / (2 * w0 * r2 * u1);
        const b1 = (w1 * w1 - w0 * w0 - r4 * u1 * u1) / (2 * w1 * r2 * u1);
        const r0 = -Math.asinh(b0);
        const r1 = -Math.asinh(b1);
        const S = (r1 - r0) / r;
        return { rho: r, rho2: r2, r0, r1, S };
    };
    let p = computeParams(rho);
    const wMax = V / Math.max(minScale, 1e-4);
    if (p.r0 < 0 && p.r1 > 0 && w0 * Math.cosh(p.r0) > wMax) {
        const fittedRho = Math.max(0.35, Math.min(rho, Math.sqrt((2 * wMax) / u1)));
        p = computeParams(fittedRho);
    }
    const coshR0 = Math.cosh(p.r0);
    const sinhR0 = Math.sinh(p.r0);
    const wScale = w0 / p.rho2;
    const uEnd = wScale * (coshR0 * Math.tanh(p.r1) - sinhR0);
    return {
        trivial: false,
        S: Math.max(0.001, p.S),
        sample(progress) {
            if (progress <= 0)
                return { x: x0, y: y0, scale: scale0 };
            if (progress >= 1)
                return { x: x1, y: y1, scale: scale1 };
            const s = p.S * progress;
            const arg = p.rho * s + p.r0;
            const w = (w0 * coshR0) / Math.cosh(arg);
            const u = wScale * (coshR0 * Math.tanh(arg) - sinhR0);
            const frac = Math.abs(uEnd) > 1e-6 ? Math.max(0, Math.min(1, u / uEnd)) : progress;
            const scale = Math.max(minScale, Math.min(maxScale, V / w));
            return { x: x0 + dx * frac, y: y0 + dy * frac, scale };
        }
    };
}
/**
 * GTA 5-style 3-phase character switch trajectory (pull-up -> sky cruise -> gradual descent).
 */
export function buildGtaFlightPath({ x0, y0, scale0, x1, y1, scale1, viewportSize, minScale, maxScale }) {
    const V = Math.max(256, viewportSize || 1200);
    const dx = x1 - x0;
    const dy = y1 - y0;
    const dist = Math.hypot(dx, dy);
    const logRatio = Math.abs(Math.log(scale1 / Math.max(scale0, 1e-4)));
    if (dist < 2 && logRatio < 0.01) {
        return { trivial: true, S: 0, durationMs: 0, rawTime: true, sample: () => ({ x: x1, y: y1, scale: scale1 }) };
    }
    const safeMin = Math.max(1e-4, minScale);
    const lowScale = Math.min(scale0, scale1);
    const w0 = V / Math.max(scale0, 1e-4);
    let apexScale;
    if (dist < 480 && scale0 >= 0.42 && scale1 >= 0.42) {
        apexScale = Math.min(lowScale, Math.max(safeMin, lowScale * 0.62));
    }
    else {
        const distAltitude = (V * 0.40) / Math.max(dist, 1);
        const alreadyElevatedAndVisible = scale0 <= 0.22 && dist <= w0 * 0.75;
        let desiredApex;
        if (alreadyElevatedAndVisible) {
            desiredApex = lowScale;
        }
        else if (dist > 60) {
            const pullUpCap = scale0 > 0.22 ? Math.min(0.24, lowScale / 2.5) : lowScale;
            desiredApex = Math.min(distAltitude, pullUpCap);
        }
        else {
            desiredApex = lowScale;
        }
        const floorApex = Math.min(lowScale, Math.max(safeMin * 1.12, 0.012));
        apexScale = Math.max(floorApex, Math.min(lowScale, desiredApex));
    }
    const logS0 = Math.log(Math.max(scale0, 1e-4));
    const logS1 = Math.log(Math.max(scale1, 1e-4));
    const logApex = Math.log(Math.max(apexScale, 1e-4));
    const upSpan = Math.max(0, logS0 - logApex);
    const downSpan = Math.max(0, logS1 - logApex);
    const needUp = upSpan > 1e-4;
    const needCruise = dist > 14;
    const needDown = downSpan > 1e-4;
    const wApex = V / Math.max(apexScale, 1e-4);
    const cruiseScreens = dist / Math.max(wApex, 1);
    const wUp = needUp ? (0.58 + upSpan * 0.42) : 0;
    const wCruise = needCruise ? (0.44 + Math.min(1.4, Math.log1p(cruiseScreens) * 0.46)) : 0;
    const wDown = needDown ? (0.82 + downSpan * 0.56) : 0;
    const wSum = Math.max(0.001, wUp + wCruise + wDown);
    const fUp = wUp / wSum;
    const fDown = wDown / wSum;
    const upEnd = needUp ? Math.min(0.64, fUp * 1.18) : 0;
    const downStart = needDown ? Math.max(upEnd * 0.76, 1.0 - fDown * 1.18) : 1.0;
    const cruiseStart = needUp ? (fUp * 0.68) : 0.0;
    const cruiseEnd = needDown ? Math.max(cruiseStart + 0.14, 1.0 - fDown * 0.72) : 1.0;
    const cruiseLen = Math.max(0.05, cruiseEnd - cruiseStart);
    const downLen = Math.max(0.05, 1.0 - downStart);
    const isShortHop = dist < 480 && scale0 >= 0.42 && scale1 >= 0.42;
    const rawDuration = isShortHop
        ? Math.round(920 + dist * 0.55)
        : Math.round(1450 + upSpan * 720 + Math.log1p(cruiseScreens) * 700 + downSpan * 860);
    const durationMs = isShortHop
        ? Math.max(900, Math.min(1300, rawDuration))
        : Math.max(2400, Math.min(5400, rawDuration));
    const easePullUp = (u) => cubicBezier(0.42, 0.0, 0.36, 1.0, u);
    const easeCruise = (u) => cubicBezier(0.45, 0.0, 0.32, 1.0, u);
    const easeDescent = (u) => cubicBezier(0.38, 0.0, 0.28, 1.0, u);
    return {
        trivial: false,
        rawTime: true,
        S: upSpan + downSpan + Math.log1p(cruiseScreens),
        durationMs,
        sample(t) {
            if (t <= 0)
                return { x: x0, y: y0, scale: scale0 };
            if (t >= 1)
                return { x: x1, y: y1, scale: scale1 };
            const uUp = needUp ? easePullUp(Math.max(0, Math.min(1, t / Math.max(0.05, upEnd)))) : 1.0;
            const uDown = needDown ? easeDescent(Math.max(0, Math.min(1, (t - downStart) / downLen))) : 0.0;
            const uMove = needCruise
                ? easeCruise(Math.max(0, Math.min(1, (t - cruiseStart) / cruiseLen)))
                : 1.0;
            const logScale = logApex + (logS0 - logApex) * (1.0 - uUp) + (logS1 - logApex) * uDown;
            const scale = Math.max(minScale, Math.min(maxScale, Math.exp(logScale)));
            return {
                x: x0 + dx * uMove,
                y: y0 + dy * uMove,
                scale
            };
        }
    };
}
function canViewLevelLazy(scene, targetLevel) {
    if (!scene || !targetLevel)
        return false;
    if (scene._availableLevels && scene.availableLevels?.has) {
        return Boolean(scene.availableLevels.has(targetLevel));
    }
    const g = globalThis.game;
    const cv = globalThis.canvas;
    const isGM = Boolean(g?.user?.isGM);
    if (isGM || !scene.tokenVision) {
        if (scene.availableLevels?.has)
            return Boolean(scene.availableLevels.has(targetLevel));
        const allLevels = new Set(scene.levels?.sorted || scene.levels?.values?.() || []);
        const allowed = cv?.manager?._getAvailableLevels?.(allLevels) ?? allLevels;
        return allowed.has(targetLevel);
    }
    const baseSet = new Set();
    for (const tok of scene.tokens || []) {
        if (!tok?.level)
            continue;
        if (hasTokenPermissionLazy(tok, g?.user, 'OBSERVER')) {
            const lvl = scene.levels?.get?.(tok.level);
            if (lvl)
                baseSet.add(lvl);
        }
    }
    const allowed = cv?.manager?._getAvailableLevels?.(baseSet) ?? baseSet;
    return allowed.has(targetLevel);
}
export class BoundlessCameraFlight {
    _flight = null;
    _flightSeq = 0;
    _pendingLevelSwitch = null;
    get isFlying() {
        return Boolean(this._flight);
    }
    cancel(bumpSeq = true) {
        if (bumpSeq)
            this._flightSeq++;
        const f = this._flight;
        if (!f)
            return;
        this._flight = null;
        f.cleanup();
        f.resolve(false);
    }
    onSceneUnmount() {
        this.cancel(!this._pendingLevelSwitch);
    }
    async flyTo(target, options = {}) {
        const cv = globalThis.canvas;
        const g = globalThis.game;
        if (!target || !cv?.ready || !cv.stage)
            return false;
        if (target.hidden && !g?.user?.isGM)
            return false;
        if (!Number.isFinite(target.x) || !Number.isFinite(target.y))
            return false;
        const controller = getBoundlessController();
        const seq = ++this._flightSeq;
        const originSceneId = cv.scene?.id ?? null;
        this.cancel(false);
        const AnimCls = globalThis.foundry?.canvas?.animation?.CanvasAnimation || globalThis.CanvasAnimation;
        try {
            AnimCls?.terminateAnimation?.('canvas.animatePan');
        }
        catch { /* ignore */ }
        if (target.levelId && cv.level?.id !== target.levelId && cv.scene?.levels?.has(target.levelId)) {
            const targetLevel = cv.scene.levels.get(target.levelId);
            if (!canViewLevelLazy(cv.scene, targetLevel))
                return false;
            this._pendingLevelSwitch = { seq, sceneId: originSceneId, levelId: target.levelId };
            try {
                await cv.scene.view({ level: target.levelId });
                if (controller?._mountPromise) {
                    try {
                        await controller._mountPromise;
                    }
                    catch { /* ignore */ }
                }
            }
            catch (err) {
                console.warn('[showstopper] Boundless flight failed to switch level:', err);
                return false;
            }
            finally {
                if (this._pendingLevelSwitch?.seq === seq)
                    this._pendingLevelSwitch = null;
            }
            if (seq !== this._flightSeq || !cv?.ready || !cv.stage)
                return false;
            if (cv.scene?.id !== originSceneId || cv.level?.id !== target.levelId)
                return false;
        }
        const worldMinScale = (controller?.active ? controller._worldMinScale : null) ?? cv.dimensions?.scale?.min ?? 0.008;
        const activeMinScale = cv.dimensions?.scale?.min ?? worldMinScale;
        const maxScale = cv.dimensions?.scale?.max ?? 2.5;
        const x0 = cv.stage.pivot.x;
        const y0 = cv.stage.pivot.y;
        const scale0 = cv.stage.scale.x || 1;
        const parsedTargetScale = Number(options.scale ?? target.targetScale ?? target.scale);
        let rawTargetScale = (Number.isFinite(parsedTargetScale) && parsedTargetScale > 0)
            ? parsedTargetScale
            : (options.defaultScale ?? 0.26);
        if (options.scale === undefined && target.kind !== 'detail') {
            const dist = Math.hypot((target.x ?? 0) - x0, (target.y ?? 0) - y0);
            if (dist < 4200 && scale0 >= rawTargetScale * 0.82 && scale0 < 0.55) {
                rawTargetScale = Math.min(0.68, Math.max(scale0 * 2.4, rawTargetScale * 2.8));
            }
        }
        const clampedTargetScale = Math.max(activeMinScale, Math.min(maxScale, rawTargetScale));
        const constrained = cv._constrainView
            ? cv._constrainView({ x: target.x, y: target.y, scale: clampedTargetScale })
            : { x: target.x, y: target.y, scale: clampedTargetScale };
        const x1 = constrained.x;
        const y1 = constrained.y;
        const scale1 = constrained.scale;
        if (!Number.isFinite(x0) || !Number.isFinite(y0) ||
            !Number.isFinite(x1) || !Number.isFinite(y1) ||
            !Number.isFinite(scale0) || scale0 <= 0 ||
            !Number.isFinite(scale1) || scale1 <= 0) {
            return false;
        }
        if (options.instant) {
            cv.pan({ x: x1, y: y1, scale: scale1 });
            return true;
        }
        const [sw = 1600, sh = 1000] = cv.screenDimensions || [];
        const viewportSize = Math.hypot(sw, sh) * 0.65;
        const flightMinScale = Math.min(activeMinScale, worldMinScale);
        const rho = (Number.isFinite(options.rho) && options.rho > 0.1) ? options.rho : FLY_DEFAULT_RHO;
        const useGtaStyle = options.style === 'gta5';
        const path = useGtaStyle
            ? buildGtaFlightPath({
                x0, y0, scale0,
                x1, y1, scale1,
                viewportSize: Math.min(sw, sh),
                minScale: flightMinScale,
                maxScale
            })
            : buildFlightPath({
                x0, y0, scale0,
                x1, y1, scale1,
                viewportSize,
                minScale: flightMinScale,
                maxScale,
                rho
            });
        if (path.trivial || !Number.isFinite(path.S)) {
            cv.pan({ x: x1, y: y1, scale: scale1 });
            return true;
        }
        const duration = Number.isFinite(options.duration) && options.duration > 0
            ? options.duration
            : (useGtaStyle && (path.durationMs || 0) > 0
                ? path.durationMs
                : Math.max(FLY_MIN_DURATION_MS, Math.min(FLY_MAX_DURATION_MS, Math.round(920 + path.S * 580))));
        if (seq !== this._flightSeq)
            return false;
        this.cancel(false);
        controller?.prewarmArea?.(x1, y1, scale1);
        const ticker = cv.app?.ticker;
        const view = cv.app?.view || cv.app?.canvas;
        const relaxedScaleObj = cv.dimensions?.scale || null;
        const temporarilyRelaxedMin = Boolean(relaxedScaleObj && activeMinScale > flightMinScale);
        if (temporarilyRelaxedMin)
            relaxedScaleObj.min = flightMinScale;
        controller?.setCameraFlying?.(true);
        return new Promise((resolve) => {
            let startTime = null;
            let done = false;
            let rafId = null;
            const onUserWheel = () => this.cancel();
            const onUserPointerDown = (ev) => {
                if (ev.button === 1 || ev.button === 2)
                    this.cancel();
            };
            const onUserKeyDown = (ev) => {
                if (!FLY_CANCEL_KEYS.has(ev.code))
                    return;
                const targetEl = ev.target;
                const tag = targetEl?.tagName;
                if (tag === 'INPUT' || tag === 'TEXTAREA' || targetEl?.isContentEditable)
                    return;
                this.cancel();
            };
            const step = () => {
                if (done)
                    return;
                if (!cv?.ready || !cv.stage) {
                    finish(false);
                    return;
                }
                const now = performance.now();
                if (startTime === null)
                    startTime = now;
                const elapsed = now - startTime;
                const t = Math.max(0, Math.min(1, elapsed / duration));
                const progress = path.rawTime ? t : easeCameraFlight(t);
                try {
                    cv.pan(path.sample(progress));
                }
                catch {
                    finish(false);
                    return;
                }
                if (t >= 1) {
                    finish(true);
                }
                else if (!ticker) {
                    rafId = requestAnimationFrame(step);
                }
            };
            const cleanup = () => {
                if (done)
                    return;
                done = true;
                if (ticker)
                    ticker.remove(step);
                if (rafId !== null)
                    cancelAnimationFrame(rafId);
                view?.removeEventListener('wheel', onUserWheel, true);
                view?.removeEventListener('pointerdown', onUserPointerDown, true);
                window.removeEventListener('keydown', onUserKeyDown, true);
                if (temporarilyRelaxedMin && cv?.scene?.id === originSceneId && cv?.dimensions?.scale === relaxedScaleObj) {
                    relaxedScaleObj.min = activeMinScale;
                }
                controller?.setCameraFlying?.(false);
            };
            const finish = (completed) => {
                if (this._flight?.cleanup === cleanup)
                    this._flight = null;
                cleanup();
                resolve(completed);
            };
            this._flight = { cleanup, resolve, sceneId: originSceneId, levelId: target.levelId || cv.level?.id || null };
            view?.addEventListener('wheel', onUserWheel, { capture: true, passive: true });
            view?.addEventListener('pointerdown', onUserPointerDown, { capture: true, passive: true });
            window.addEventListener('keydown', onUserKeyDown, true);
            if (ticker)
                ticker.add(step);
            else
                rafId = requestAnimationFrame(step);
        });
    }
}
