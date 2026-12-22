/**
 * Shared CanvasAnimation.animate hook.
 * Allows multiple Showstopper subsystems (time-dilation, door-lighting) to share
 * a single libWrapper registration on CanvasAnimation.animate.
 */
const MODULE_ID = "showstopper";
const _middlewares = [];
let _installedTarget = null;
let _installedCls = null;
function resolveCanvasAnimationTarget() {
    const g = globalThis;
    if (typeof g.foundry?.canvas?.animation?.CanvasAnimation?.animate === "function") {
        return {
            cls: g.foundry.canvas.animation.CanvasAnimation,
            target: "foundry.canvas.animation.CanvasAnimation.animate"
        };
    }
    if (typeof g.CanvasAnimation?.animate === "function") {
        return {
            cls: g.CanvasAnimation,
            target: "CanvasAnimation.animate"
        };
    }
    return null;
}
export function ensureCanvasAnimationHook() {
    const resolved = resolveCanvasAnimationTarget();
    if (!resolved)
        return false;
    if (_installedTarget && _installedCls === resolved.cls)
        return true;
    if (typeof globalThis.libWrapper?.register !== "function")
        return false;
    globalThis.libWrapper.register(MODULE_ID, resolved.target, function (wrapped, attributes, options = {}) {
        const dispatch = (index, curAttrs, curOpts) => {
            if (index >= _middlewares.length) {
                return wrapped.call(this, curAttrs, curOpts);
            }
            return _middlewares[index](this, curAttrs, curOpts, (nextAttrs, nextOpts) => dispatch(index + 1, nextAttrs, nextOpts));
        };
        return dispatch(0, attributes, options);
    }, "WRAPPER");
    _installedTarget = resolved.target;
    _installedCls = resolved.cls;
    return true;
}
export function registerCanvasAnimationMiddleware(middleware) {
    if (!_middlewares.includes(middleware)) {
        _middlewares.push(middleware);
    }
    return ensureCanvasAnimationHook();
}
