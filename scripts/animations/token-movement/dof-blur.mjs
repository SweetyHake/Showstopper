/**
 * Grouped Depth-of-Field blur manager for `PrimaryCanvasGroup` and elevated tokens.
 *
 * Batches consecutive blurred scene children (background, tiles, doors, blood, shadows)
 * into minimal pooled GPU FBO passes, clamps per-object filter bounds to the viewport,
 * and uses adaptive blur quality & capped resolution to maintain high FPS during
 * vertical ascents, jumps, and camera zooms.
 */
export const DOF_BLUR_THRESHOLD = 0.22;
const _dofFilteredObjects = new Set();
const _cachedIndividualDofObjects = new Set();
const _dofBlurFilterPool = [];
const _dofFilterTuple = [null];
let _clampedBoundsRect = null;
const _dofProxyTarget = {
    filterArea: null,
    getBounds() { return this.filterArea; }
};
export function hasActiveDofObjects() {
    return _dofFilteredObjects.size > 0;
}
/** Check whether a display object currently carries an active or attached DoF blur (ignoring cached detached filters). */
export function hasObjectDofBlur(obj) {
    return Boolean(obj && (obj._ssDofFilterAttached || obj._ssSetFilterArea || Number(obj._ssDofBlurPx) > 0));
}
/** Compute screen-space blur padding (px) needed around a tight single-object `filterArea` so Gaussian blur never clips. */
export function computeDofFilterPadding(blurPx) {
    const b = Number(blurPx);
    if (!(b > 0))
        return 0;
    return Math.ceil(b * 3 + 2);
}
function _resolveDofFilterResolution(nativeRes) {
    const r = Number(nativeRes) || 1;
    // Preserve 1:1 sharpness on 1x displays so gentle low-radius blur does not introduce downsampling haze,
    // while capping HiDPI displays at 1.0 to keep FBO fill cost low.
    return Math.min(1.0, Math.max(0.5, r));
}
function _resolveDofQuality(blurPx) {
    // 1-pass separable 5-tap blur covers the entire DoF range (bg <= 1.42px, near-lens <= 2.67px)
    // without a sharpness step-jump on a mid-range quality switch, halving GPU passes.
    return blurPx > 3.0 ? 2 : 1;
}
export function isFullScreenDofLayer(obj, primary) {
    if (!obj)
        return false;
    if (obj === primary?.background || obj === primary?.foreground)
        return true;
    const name = obj.name;
    return typeof name === 'string' && name.startsWith('Level.');
}
function _isEmptyPassthroughContainer(obj) {
    if (!obj)
        return true;
    if (obj.texture || obj._texture || obj.geometry || obj._geometry)
        return false;
    return Array.isArray(obj.children) && obj.children.length === 0;
}
function _canUseGroupedPrimaryDof(obj) {
    const primary = globalThis.canvas?.primary;
    if (!primary || obj?.parent !== primary || primary.cullable)
        return false;
    const proto = Object.getPrototypeOf(primary);
    return Boolean(proto?._ssGroupedDofPatched && typeof primary.render === 'function');
}
function _clearIndividualDofFilter(obj, destroyFilter = false) {
    const existing = obj._ssDofBlurFilter;
    if (existing) {
        if (existing.blur !== 0)
            existing.blur = 0;
        if (Array.isArray(obj.filters) && obj.filters.includes(existing)) {
            const next = obj.filters.filter((f) => f !== existing);
            obj.filters = next.length > 0 ? next : null;
        }
        if (destroyFilter) {
            try {
                existing.destroy?.();
            }
            catch { /* ignore */ }
            obj._ssDofBlurFilter = null;
            _cachedIndividualDofObjects.delete(obj);
        }
    }
    obj._ssDofFilterAttached = false;
    if (obj._ssSetFilterArea) {
        obj.filterArea = null;
        obj._ssSetFilterArea = false;
    }
}
function _getPooledDofBlurFilter(poolIdx, blurPx, nativeRes) {
    const BlurCls = globalThis.PIXI?.BlurFilter ?? globalThis.PIXI?.filters?.BlurFilter;
    if (!BlurCls)
        return null;
    let filter = _dofBlurFilterPool[poolIdx];
    const targetQuality = _resolveDofQuality(blurPx);
    if (!filter) {
        try {
            filter = new BlurCls();
            filter.quality = targetQuality;
            filter.repeatEdgePixels = true;
            _dofBlurFilterPool[poolIdx] = filter;
        }
        catch {
            return null;
        }
    }
    const targetRes = _resolveDofFilterResolution(nativeRes);
    if (filter.resolution !== targetRes)
        filter.resolution = targetRes;
    if (filter.quality !== targetQuality)
        filter.quality = targetQuality;
    if (filter.repeatEdgePixels !== true)
        filter.repeatEdgePixels = true;
    if (Math.abs((Number(filter.blur) || 0) - blurPx) > 0.02) {
        filter.blur = blurPx;
    }
    return filter;
}
function _setClampedRect(x, y, w, h) {
    const RectCls = globalThis.PIXI?.Rectangle;
    if (!_clampedBoundsRect) {
        _clampedBoundsRect = RectCls
            ? new RectCls(x, y, w, h)
            : { x, y, width: w, height: h };
    }
    else {
        _clampedBoundsRect.x = x;
        _clampedBoundsRect.y = y;
        _clampedBoundsRect.width = w;
        _clampedBoundsRect.height = h;
    }
    return _clampedBoundsRect;
}
function _clampBoundsToScreen(bounds, screenRect, sw, sh, pad = 0) {
    const p = pad > 0 ? pad : 0;
    const bx0 = bounds.x - p;
    const by0 = bounds.y - p;
    const bx1 = bounds.x + bounds.width + p;
    const by1 = bounds.y + bounds.height + p;
    if (sw > 0 && sh > 0) {
        const x0 = Math.max(0, bx0);
        const y0 = Math.max(0, by0);
        const x1 = Math.min(sw, bx1);
        const y1 = Math.min(sh, by1);
        const w = x1 - x0;
        const h = y1 - y0;
        if (!(w > 0 && h > 0))
            return null;
        // Large objects covering most of the screen just reuse `screenRect` directly
        if (w >= sw * 0.92 && h >= sh * 0.92)
            return screenRect;
        return _setClampedRect(x0, y0, w, h);
    }
    if (p === 0)
        return bounds;
    return _setClampedRect(bx0, by0, bx1 - bx0, by1 - by0);
}
export function renderPrimaryChildrenWithGroupedDof(primary, renderer) {
    const children = primary.children;
    const len = children.length;
    const screenRect = renderer?.screen;
    const nativeRes = Number(renderer?.resolution) || 1;
    const sw = Number(screenRect?.width) || 0;
    const sh = Number(screenRect?.height) || 0;
    let poolIdx = 0;
    let i = 0;
    while (i < len) {
        const ch = children[i];
        if (!ch || !ch.visible || !ch.renderable || ch.worldAlpha <= 0) {
            i++;
            continue;
        }
        const blur = Number(ch._ssDofBlurPx) || 0;
        if (blur <= DOF_BLUR_THRESHOLD) {
            ch.render(renderer);
            i++;
            continue;
        }
        // Coarser 0.15 px quantization + 0.12 px grouping tolerance merges nearby depth planes into 1 FBO pass
        const qBlur = Math.round(blur / 0.15) * 0.15;
        let visibleCount = 1;
        let j = i + 1;
        while (j < len) {
            const nch = children[j];
            if (!nch || !nch.visible || !nch.renderable || nch.worldAlpha <= 0 || _isEmptyPassthroughContainer(nch)) {
                j++;
                continue;
            }
            const nb = Number(nch._ssDofBlurPx) || 0;
            if (nb <= DOF_BLUR_THRESHOLD || Math.abs(nb - blur) > 0.12)
                break;
            visibleCount++;
            j++;
        }
        let filterArea = screenRect;
        let offscreenSingle = false;
        if (visibleCount === 1 && !isFullScreenDofLayer(ch, primary) && typeof ch.getBounds === 'function') {
            const bounds = ch.getBounds(true);
            if (bounds && bounds.width > 0 && bounds.height > 0) {
                // PIXI 7 `FilterSystem.push` uses `target.filterArea` directly without applying `filter.padding`
                // (and `repeatEdgePixels = true` sets `BlurFilter.padding = 0`), so expand into a scratch rect before clamping.
                const pad = Math.max(computeDofFilterPadding(Math.max(qBlur, blur)), Number(_dofBlurFilterPool[poolIdx]?.padding) || 0);
                const clamped = _clampBoundsToScreen(bounds, screenRect, sw, sh, pad);
                if (clamped === null) {
                    offscreenSingle = true;
                }
                else {
                    filterArea = clamped;
                }
            }
        }
        const filter = (!offscreenSingle && filterArea)
            ? _getPooledDofBlurFilter(poolIdx++, qBlur, nativeRes)
            : null;
        if (!filter) {
            for (let k = i; k < j; k++) {
                const child = children[k];
                if (child && child.visible && child.renderable && child.worldAlpha > 0) {
                    child.render(renderer);
                }
            }
            i = j;
            continue;
        }
        _dofProxyTarget.filterArea = filterArea;
        _dofFilterTuple[0] = filter;
        renderer.batch.flush();
        renderer.filter.push(_dofProxyTarget, _dofFilterTuple);
        try {
            for (let k = i; k < j; k++) {
                const child = children[k];
                if (child && child.visible && child.renderable && child.worldAlpha > 0) {
                    child.render(renderer);
                }
            }
        }
        finally {
            renderer.batch.flush();
            renderer.filter.pop();
            _dofFilterTuple[0] = null;
            _dofProxyTarget.filterArea = null;
        }
        i = j;
    }
}
export function setObjectDofBlur(obj, blurPx, useScreenFilterArea = false) {
    if (!obj)
        return;
    if (obj.destroyed) {
        _dofFilteredObjects.delete(obj);
        _cachedIndividualDofObjects.delete(obj);
        if (obj._ssDofBlurFilter) {
            try {
                obj._ssDofBlurFilter.destroy?.();
            }
            catch { /* ignore */ }
            obj._ssDofBlurFilter = null;
        }
        return;
    }
    const BlurCls = globalThis.PIXI?.BlurFilter ?? globalThis.PIXI?.filters?.BlurFilter;
    if (blurPx <= DOF_BLUR_THRESHOLD || !BlurCls) {
        if (obj._ssDofBlurPx || obj._ssDofFilterAttached || obj._ssSetFilterArea) {
            obj._ssDofBlurPx = 0;
            _clearIndividualDofFilter(obj);
        }
        _dofFilteredObjects.delete(obj);
        return;
    }
    obj._ssDofBlurPx = blurPx;
    _dofFilteredObjects.add(obj);
    if (_canUseGroupedPrimaryDof(obj)) {
        if (obj._ssDofFilterAttached || obj._ssSetFilterArea) {
            _clearIndividualDofFilter(obj);
        }
        return;
    }
    const nativeRes = Number(globalThis.canvas?.app?.renderer?.resolution) || 1;
    const targetRes = _resolveDofFilterResolution(nativeRes);
    const targetQuality = _resolveDofQuality(blurPx);
    let filter = obj._ssDofBlurFilter;
    if (!filter) {
        try {
            filter = new BlurCls();
            filter.quality = targetQuality;
            filter.resolution = targetRes;
            filter.repeatEdgePixels = true;
            obj._ssDofBlurFilter = filter;
            _cachedIndividualDofObjects.add(obj);
        }
        catch {
            return;
        }
    }
    else {
        _cachedIndividualDofObjects.add(obj);
        if (filter.resolution !== targetRes)
            filter.resolution = targetRes;
        if (filter.quality !== targetQuality)
            filter.quality = targetQuality;
        if (filter.repeatEdgePixels !== true)
            filter.repeatEdgePixels = true;
    }
    if (Math.abs((Number(filter.blur) || 0) - blurPx) > 0.02) {
        filter.blur = blurPx;
    }
    if (!Array.isArray(obj.filters)) {
        obj.filters = [filter];
    }
    else if (!obj.filters.includes(filter)) {
        obj.filters = [...obj.filters, filter];
    }
    obj._ssDofFilterAttached = true;
    if (useScreenFilterArea) {
        const screenRect = globalThis.canvas?.app?.renderer?.screen;
        if (screenRect && !obj.filterArea) {
            obj.filterArea = screenRect;
            obj._ssSetFilterArea = true;
        }
    }
}
/** Detach and permanently destroy any cached individual DoF BlurFilter on `obj` (e.g. token delete). */
export function destroyObjectDofFilter(obj) {
    if (!obj)
        return;
    _dofFilteredObjects.delete(obj);
    _cachedIndividualDofObjects.delete(obj);
    if (obj.destroyed) {
        if (obj._ssDofBlurFilter) {
            try {
                obj._ssDofBlurFilter.destroy?.();
            }
            catch { /* ignore */ }
            obj._ssDofBlurFilter = null;
        }
        obj._ssDofBlurPx = 0;
        obj._ssDofFilterAttached = false;
        obj._ssSetFilterArea = false;
        return;
    }
    obj._ssDofBlurPx = 0;
    _clearIndividualDofFilter(obj, true);
}
export function pruneDestroyedDofObjects() {
    if (_dofFilteredObjects.size > 0) {
        for (const obj of _dofFilteredObjects) {
            if (!obj || obj.destroyed || obj.parent === null) {
                if (obj && !obj.destroyed)
                    _clearIndividualDofFilter(obj, true);
                else if (obj?._ssDofBlurFilter) {
                    try {
                        obj._ssDofBlurFilter.destroy?.();
                    }
                    catch { /* ignore */ }
                    obj._ssDofBlurFilter = null;
                }
                _dofFilteredObjects.delete(obj);
                _cachedIndividualDofObjects.delete(obj);
            }
        }
    }
    if (_cachedIndividualDofObjects.size > 0) {
        for (const obj of _cachedIndividualDofObjects) {
            if (!obj || obj.destroyed) {
                if (obj?._ssDofBlurFilter) {
                    try {
                        obj._ssDofBlurFilter.destroy?.();
                    }
                    catch { /* ignore */ }
                    obj._ssDofBlurFilter = null;
                }
                _cachedIndividualDofObjects.delete(obj);
            }
        }
    }
}
/** Check whether any non-token scene object (background, foreground, level, tile, door) currently carries DoF blur. */
export function hasNonTokenSceneDof() {
    if (_dofFilteredObjects.size === 0)
        return false;
    for (const obj of _dofFilteredObjects) {
        if (!obj || obj.destroyed || obj.parent === null) {
            if (obj && !obj.destroyed)
                _clearIndividualDofFilter(obj, true);
            _dofFilteredObjects.delete(obj);
            continue;
        }
        const docName = obj.object?.document?.documentName;
        if (docName !== 'Token')
            return true;
    }
    return false;
}
export function clearAllDofFilters() {
    for (const obj of _dofFilteredObjects) {
        setObjectDofBlur(obj, 0, false);
        if (obj && !obj.destroyed && obj._ssDofBlurFilter) {
            try {
                obj._ssDofBlurFilter.destroy?.();
            }
            catch { /* ignore */ }
            obj._ssDofBlurFilter = null;
        }
    }
    _dofFilteredObjects.clear();
    for (const obj of _cachedIndividualDofObjects) {
        if (!obj)
            continue;
        if (!obj.destroyed) {
            obj._ssDofBlurPx = 0;
            _clearIndividualDofFilter(obj, true);
        }
        else if (obj._ssDofBlurFilter) {
            try {
                obj._ssDofBlurFilter.destroy?.();
            }
            catch { /* ignore */ }
            obj._ssDofBlurFilter = null;
        }
    }
    _cachedIndividualDofObjects.clear();
    for (let i = 0; i < _dofBlurFilterPool.length; i++) {
        try {
            _dofBlurFilterPool[i]?.destroy?.();
        }
        catch { /* ignore */ }
    }
    _dofBlurFilterPool.length = 0;
    _dofFilterTuple[0] = null;
    _dofProxyTarget.filterArea = null;
    _clampedBoundsRect = null;
}
