/**
 * Shared Token#_prepareAnimation hook.
 * Allows token-movement and bloodied overlay to share a single libWrapper
 * registration on the active Token prototype without conflicting.
 */
const MODULE_ID = "showstopper";
const _middlewares = [];
const _wrappedProtos = new WeakSet();
const _activeContexts = new WeakSet();
function resolveTarget(tokenClassOverride) {
    const g = globalThis;
    const cfgCls = g.CONFIG?.Token?.objectClass;
    const baseCls = g.foundry?.canvas?.placeables?.Token;
    if (tokenClassOverride) {
        if (cfgCls === tokenClassOverride && typeof cfgCls?.prototype?._prepareAnimation === "function") {
            return { proto: cfgCls.prototype, target: "CONFIG.Token.objectClass.prototype._prepareAnimation" };
        }
        if (baseCls === tokenClassOverride && typeof baseCls?.prototype?._prepareAnimation === "function") {
            return { proto: baseCls.prototype, target: "foundry.canvas.placeables.Token.prototype._prepareAnimation" };
        }
    }
    if (cfgCls?.prototype &&
        Object.prototype.hasOwnProperty.call(cfgCls.prototype, "_prepareAnimation") &&
        typeof cfgCls.prototype._prepareAnimation === "function") {
        return { proto: cfgCls.prototype, target: "CONFIG.Token.objectClass.prototype._prepareAnimation" };
    }
    if (baseCls?.prototype && typeof baseCls.prototype._prepareAnimation === "function") {
        return { proto: baseCls.prototype, target: "foundry.canvas.placeables.Token.prototype._prepareAnimation" };
    }
    if (cfgCls?.prototype && typeof cfgCls.prototype._prepareAnimation === "function") {
        return { proto: cfgCls.prototype, target: "CONFIG.Token.objectClass.prototype._prepareAnimation" };
    }
    return null;
}
export function ensureTokenPrepareAnimationHook(tokenClassOverride) {
    const resolved = resolveTarget(tokenClassOverride);
    if (!resolved)
        return false;
    if (_wrappedProtos.has(resolved.proto))
        return true;
    if (typeof globalThis.libWrapper?.register !== "function")
        return false;
    _wrappedProtos.add(resolved.proto);
    globalThis.libWrapper.register(MODULE_ID, resolved.target, function (wrapped, from, changes, context, options = {}) {
        if (context && typeof context === "object" && _activeContexts.has(context)) {
            return wrapped.call(this, from, changes, context, options);
        }
        if (context && typeof context === "object")
            _activeContexts.add(context);
        try {
            const dispatch = (index, curFrom, curChanges, curCtx, curOpts) => {
                if (index >= _middlewares.length) {
                    return wrapped.call(this, curFrom, curChanges, curCtx, curOpts);
                }
                return _middlewares[index](this, curFrom, curChanges, curCtx, curOpts, (nFrom, nChanges, nCtx, nOpts) => dispatch(index + 1, nFrom, nChanges, nCtx, nOpts));
            };
            return dispatch(0, from, changes, context, options);
        }
        finally {
            if (context && typeof context === "object")
                _activeContexts.delete(context);
        }
    }, "WRAPPER");
    return true;
}
export function registerTokenPrepareAnimationMiddleware(middleware, tokenClassOverride) {
    if (!_middlewares.includes(middleware)) {
        _middlewares.push(middleware);
    }
    return ensureTokenPrepareAnimationHook(tokenClassOverride);
}
