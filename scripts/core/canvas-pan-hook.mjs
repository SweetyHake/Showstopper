/**
 * Shared Canvas#animatePan hook.
 * Allows smooth-camera and boundless-ux/character-pins to compose on
 * foundry.canvas.Canvas.prototype.animatePan via a single libWrapper MIXED wrapper.
 */
const MODULE_ID = "showstopper";
const TARGET = "foundry.canvas.Canvas.prototype.animatePan";
const _entries = [];
let _installed = false;
function ensureInstalled() {
    if (_installed)
        return true;
    if (typeof globalThis.libWrapper?.register !== "function")
        return false;
    const CanvasCls = globalThis.foundry?.canvas?.Canvas;
    if (typeof CanvasCls?.prototype?.animatePan !== "function")
        return false;
    _installed = true;
    globalThis.libWrapper.register(MODULE_ID, TARGET, function (wrapped, target, options) {
        const snapshot = _entries.slice();
        const dispatch = (index, curTarget, curOpts) => {
            if (index >= snapshot.length) {
                return wrapped.call(this, curTarget, curOpts);
            }
            return snapshot[index].fn(this, curTarget, curOpts, (nTarget, nOpts) => dispatch(index + 1, nTarget, nOpts));
        };
        return dispatch(0, target, options);
    }, "MIXED");
    return true;
}
export function registerCanvasAnimatePanMiddleware(fn, priority = 0) {
    ensureInstalled();
    const existing = _entries.find((e) => e.fn === fn);
    if (!existing) {
        _entries.push({ fn, priority });
        _entries.sort((a, b) => b.priority - a.priority);
    }
    return () => {
        const idx = _entries.findIndex((e) => e.fn === fn);
        if (idx !== -1)
            _entries.splice(idx, 1);
    };
}
