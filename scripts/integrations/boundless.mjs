/**
 * Optional native integration with the Boundless module (`sh-megamap` / `boundless`).
 *
 * On massive Boundless worlds (500×500 – 6000×6000 grids), `scene.walls`,
 * `scene.lights`, and `scene.tiles` hold 0 native documents while geometry lives
 * in Boundless's streamed sector tables (`levelLayers`, `activeOverlays`,
 * `activeVirtualTiles`, `dynamicLights`, `doorStates`).
 *
 * This bridge exposes zero-allocation helpers (no-op when Boundless is absent):
 *  - `boundlessSurfaceAt` / `isBoundlessPointUnderCover`: roofs & virtual tiles
 *    catch snow/blood and shelter interiors from snow and rain;
 *  - `queryBoundlessWallsNear`: virtual walls/closed doors pile blizzard drifts
 *    along buildings without scanning 100k+ walls;
 *  - `getBoundlessSnowBubble`: Active Snow-Bubble around tokens & camera viewport
 *    so snowfall on a 6000×6000 map stays dense where players are at 0 FPS cost;
 *  - `queryBoundlessWarmLights`: streamed warm torches/campfires melt nearby snow;
 *  - `getViewportWorldRect`: fast frustum culling for chunked blood/snow sprites;
 *  - `watchBoundlessDoors`: sweeps snow when Boundless virtual doors open/close.
 */
const EPSILON = 0.51;
const ALPHA_MIN = 10 / 255;
const _ptScratch = { x: 0, y: 0 };
function _ctrl() {
    const b = globalThis.Boundless;
    return b && b.active ? b : null;
}
/** Whether Boundless is actively mounted on the current scene. */
export function isBoundlessActive() {
    const b = _ctrl();
    return Boolean(b && ((b.levelLayers && b.levelLayers.size > 0) ||
        (b.chunkStreamer?.states && b.chunkStreamer.states.size > 0)));
}
/** Current camera zoom scale (1.0 fallback in headless environments). */
export function getCameraZoomScale() {
    const s = Number(globalThis.canvas?.stage?.scale?.x);
    return Number.isFinite(s) && s > 0 ? s : 1;
}
/** Resolve the active Boundless level layer for `levelId` (defaults to `canvas.level.id`). */
export function getBoundlessLayer(levelId = null) {
    const b = _ctrl();
    if (!b)
        return null;
    const lid = levelId || globalThis.canvas?.level?.id || null;
    if (b.levelLayers?.size) {
        if (lid && b.levelLayers.has(lid))
            return b.levelLayers.get(lid);
        for (const layer of b.levelLayers.values()) {
            if (layer?.level?.isView)
                return layer;
        }
        return b.levelLayers.values().next().value ?? null;
    }
    if (b.chunkStreamer?.states?.size) {
        if (lid && b.chunkStreamer.states.has(lid))
            return b.chunkStreamer.states.get(lid)?.layer ?? null;
        for (const st of b.chunkStreamer.states.values()) {
            if (st?.layer?.level?.isView)
                return st.layer;
        }
        return b.chunkStreamer.states.values().next().value?.layer ?? null;
    }
    return null;
}
function _getBoundlessLayerDims(layer) {
    return {
        simSectorPx: Number(layer?.simSectorPx ?? layer?.spec?.simSectorPx) || 0,
        simGrid: Number(layer?.simGrid ?? layer?.spec?.simGrid) || 0
    };
}
function _hasBoundlessSectorTable(b, layer, lid) {
    return Boolean(layer?.spec?.sectors ||
        layer?.chunkStreamer?.activeSectors?.size ||
        (lid && b?.chunkStreamer?.states?.get?.(lid)?.loaded?.size) ||
        (!lid && b?.chunkStreamer?.states?.size));
}
function _getBoundlessSector(b, layer, lid, sk) {
    const direct = layer?.spec?.sectors?.[sk];
    if (direct)
        return direct;
    const activeSec = layer?.chunkStreamer?.activeSectors?.get?.(sk);
    if (activeSec)
        return activeSec;
    const states = b?.chunkStreamer?.states;
    if (!states)
        return null;
    if (lid && states.has?.(lid)) {
        const loaded = states.get(lid)?.loaded;
        if (loaded?.values) {
            for (const rec of loaded.values()) {
                const sec = rec?.data?.sectors?.[sk];
                if (sec)
                    return sec;
            }
        }
        return null;
    }
    if (!lid && states.values) {
        for (const st of states.values()) {
            const loaded = st?.loaded;
            if (!loaded?.values)
                continue;
            for (const rec of loaded.values()) {
                const sec = rec?.data?.sectors?.[sk];
                if (sec)
                    return sec;
            }
        }
    }
    return null;
}
function _getBoundlessOverlaySpec(b, layer, lid, oid) {
    const direct = layer?.spec?.overlays?.[oid];
    if (direct)
        return direct;
    const states = b?.chunkStreamer?.states;
    if (!states)
        return null;
    if (lid && states.has?.(lid)) {
        const loaded = states.get(lid)?.loaded;
        if (loaded?.values) {
            for (const rec of loaded.values()) {
                const ov = rec?.data?.overlays?.[oid];
                if (ov)
                    return ov;
            }
        }
        return null;
    }
    if (!lid && states.values) {
        for (const st of states.values()) {
            const loaded = st?.loaded;
            if (!loaded?.values)
                continue;
            for (const rec of loaded.values()) {
                const ov = rec?.data?.overlays?.[oid];
                if (ov)
                    return ov;
            }
        }
    }
    return null;
}
function _pointInOverlaySpec(x, y, ov) {
    if (!ov?.roof || ov.walls?.includes?.('anchor_'))
        return false;
    const w = Number(ov.w) || 0;
    const h = Number(ov.h) || 0;
    if (!(w > 0 && h > 0))
        return false;
    if (ov.cx != null && ov.cy != null && Number.isFinite(Number(ov.cx)) && Number.isFinite(Number(ov.cy))) {
        const dx = x - Number(ov.cx);
        const dy = y - Number(ov.cy);
        const rot = (((Number(ov.rot) || 0) % 360) + 360) % 360;
        if (rot === 0 || rot === 180) {
            return Math.abs(dx) <= w * 0.5 && Math.abs(dy) <= h * 0.5;
        }
        if (rot === 90 || rot === 270) {
            return Math.abs(dx) <= h * 0.5 && Math.abs(dy) <= w * 0.5;
        }
        const rad = -rot * (Math.PI / 180);
        const c = Math.cos(rad);
        const s = Math.sin(rad);
        const lx = dx * c - dy * s;
        const ly = dx * s + dy * c;
        return Math.abs(lx) <= w * 0.5 && Math.abs(ly) <= h * 0.5;
    }
    if (ov.x != null && ov.y != null) {
        const ox = Number(ov.x) || 0;
        const oy = Number(ov.y) || 0;
        return x >= ox && x <= ox + w && y >= oy && y <= oy + h;
    }
    return false;
}
function _roofElevation(layer, ov) {
    const raw = ov?.elevation ?? ov?.elev;
    if (raw !== null && raw !== undefined && raw !== '' && Number.isFinite(Number(raw))) {
        return Number(raw);
    }
    const top = layer?.level?.elevation?.top;
    if (top !== null && top !== undefined && top !== '' && Number.isFinite(Number(top))) {
        return Number(top);
    }
    const base = Number(layer?.level?.elevation?.base ?? layer?.level?.elevation?.bottom) || 0;
    return base + 20;
}
/** World-space viewport rectangle `{ x0, y0, x1, y1 }` with fractional margin `pad`. */
export function getViewportWorldRect(pad = 0.25) {
    const b = _ctrl();
    if (b && typeof b.getViewportWorldRect === 'function') {
        try {
            const r = b.getViewportWorldRect(pad);
            if (r && Number.isFinite(r.x0) && Number.isFinite(r.x1))
                return r;
        }
        catch { /* fallback below */ }
    }
    const cv = globalThis.canvas;
    const stage = cv?.stage;
    const screen = cv?.app?.screen;
    if (!stage || !screen)
        return null;
    const sx = Number(stage.scale?.x) || 1;
    const sy = Number(stage.scale?.y) || sx;
    const sw = Number(screen.width) || 0;
    const sh = Number(screen.height) || 0;
    if (!(sw > 0 && sh > 0 && sx > 0 && sy > 0))
        return null;
    const px = Number(stage.pivot?.x) || 0;
    const py = Number(stage.pivot?.y) || 0;
    const halfW = (sw * 0.5) / sx;
    const halfH = (sh * 0.5) / sy;
    const mx = halfW * pad;
    const my = halfH * pad;
    return {
        x0: px - halfW - mx,
        y0: py - halfH - my,
        x1: px + halfW + mx,
        y1: py + halfH + my
    };
}
function _meshContains(mesh, x, y, thresh = ALPHA_MIN) {
    if (!mesh || mesh.destroyed || mesh.visible === false)
        return false;
    try {
        if (typeof mesh.getBounds === 'function') {
            const b = mesh.bounds ?? null;
            if (b && typeof b.contains === 'function' && !b.contains(x, y))
                return false;
        }
        if (typeof mesh.containsCanvasPoint === 'function') {
            _ptScratch.x = x;
            _ptScratch.y = y;
            const hit = mesh.containsCanvasPoint(_ptScratch, thresh);
            if (hit)
                return true;
            return mesh._textureAlphaData == null && Boolean(mesh.bounds?.contains?.(x, y));
        }
        // Fallback to axis-aligned bounds from mesh position/size
        const w = Number(mesh.width) || 0;
        const h = Number(mesh.height) || 0;
        if (!(w > 0 && h > 0))
            return false;
        const ax = Number(mesh.anchor?.x ?? 0.5);
        const ay = Number(mesh.anchor?.y ?? 0.5);
        const x0 = (Number(mesh.x) || 0) - ax * w;
        const y0 = (Number(mesh.y) || 0) - ay * h;
        return x >= x0 && x <= x0 + w && y >= y0 && y <= y0 + h;
    }
    catch {
        return false;
    }
}
/**
 * Resolve topmost Boundless virtual tile or building roof surface at `(x, y)` no higher than `upTo`.
 * Returns `{ e, tid: null, lvl }` or `null` if no Boundless surface sits at this point.
 */
export function boundlessSurfaceAt(x, y, upTo = Number.POSITIVE_INFINITY, levelId = null) {
    const b = _ctrl();
    if (!b)
        return null;
    const lid = levelId || globalThis.canvas?.level?.id || null;
    let bestE = -Infinity;
    let bestLvl = lid;
    if (b.activeOverlays?.size) {
        for (const [key, ov] of b.activeOverlays) {
            if (!ov?.roofMesh || ov.retiring)
                continue;
            if (lid && typeof key === 'string' && key.includes('::') && !key.startsWith(`${lid}::`))
                continue;
            const mesh = ov.roofMesh;
            const e = Number(mesh.elevation ?? ov.spec?.elevation ?? 20) || 0;
            if (e > upTo || e <= bestE)
                continue;
            const thresh = Math.max(ALPHA_MIN, Number(mesh.textureAlphaThreshold) || 0);
            if (_meshContains(mesh, x, y, thresh)) {
                bestE = e;
                bestLvl = lid;
            }
        }
    }
    if (b.activeVirtualTiles?.size) {
        for (const [key, vt] of b.activeVirtualTiles) {
            if (!vt?.mesh)
                continue;
            if (lid && typeof key === 'string' && key.includes('::') && !key.startsWith(`${lid}::`))
                continue;
            const mesh = vt.mesh;
            const e = Number(mesh.elevation ?? vt.doc?.elevation ?? 0) || 0;
            if (e > upTo || e <= bestE)
                continue;
            const thresh = Math.max(ALPHA_MIN, Number(vt.doc?.texture?.alphaThreshold) || 0);
            if (_meshContains(mesh, x, y, thresh)) {
                bestE = e;
                bestLvl = lid;
            }
        }
    }
    if (bestE === -Infinity && typeof b.getSupportingSurfaceAt === 'function') {
        try {
            const qElev = Number.isFinite(upTo) ? upTo : 1e6;
            const surf = b.getSupportingSurfaceAt(x, y, qElev, lid);
            if (surf && Number.isFinite(Number(surf.elevation))) {
                const se = Number(surf.elevation);
                if (se <= upTo && se > bestE) {
                    bestE = se;
                    bestLvl = surf.level?.id ?? lid;
                }
            }
        }
        catch { /* fallback below */ }
    }
    if (bestE === -Infinity) {
        const layer = getBoundlessLayer(lid);
        if (layer) {
            const resolvedLid = layer.level?.id ?? lid;
            const { simSectorPx, simGrid } = _getBoundlessLayerDims(layer);
            const hasSectors = _hasBoundlessSectorTable(b, layer, resolvedLid);
            if (simSectorPx > 0 && simGrid > 0) {
                const sx = Math.max(0, Math.min(simGrid - 1, Math.floor(x / simSectorPx)));
                const sy = Math.max(0, Math.min(simGrid - 1, Math.floor(y / simSectorPx)));
                for (let dy = -1; dy <= 1; dy++) {
                    for (let dx = -1; dx <= 1; dx++) {
                        const cx = sx + dx;
                        const cy = sy + dy;
                        if (cx < 0 || cx >= simGrid || cy < 0 || cy >= simGrid)
                            continue;
                        const sec = _getBoundlessSector(b, layer, resolvedLid, `${cx}_${cy}`);
                        const oList = sec?.o;
                        if (!Array.isArray(oList) || !oList.length)
                            continue;
                        for (let i = 0; i < oList.length; i++) {
                            const ov = _getBoundlessOverlaySpec(b, layer, resolvedLid, oList[i]);
                            if (!_pointInOverlaySpec(x, y, ov))
                                continue;
                            const oe = _roofElevation(layer, ov);
                            if (oe <= upTo && oe > bestE) {
                                bestE = oe;
                                bestLvl = resolvedLid;
                            }
                        }
                    }
                }
            }
            if (!hasSectors && layer.spec?.overlays) {
                const ovSrc = layer.spec.overlays;
                const ovList = Array.isArray(ovSrc) ? ovSrc : Object.values(ovSrc);
                for (let i = 0; i < ovList.length; i++) {
                    const ov = ovList[i];
                    if (!_pointInOverlaySpec(x, y, ov))
                        continue;
                    const oe = _roofElevation(layer, ov);
                    if (oe <= upTo && oe > bestE) {
                        bestE = oe;
                        bestLvl = resolvedLid;
                    }
                }
            }
        }
    }
    return bestE > -Infinity ? { e: bestE, tid: null, lvl: bestLvl } : null;
}
/**
 * Whether `(x, y)` at elevation `elev` is sheltered by a Boundless roof overlay or overhead virtual tile.
 * Works both up close (pixel-accurate `containsCanvasPoint`) and at macro zoom (overlay spec bounds).
 */
export function isBoundlessPointUnderCover(x, y, elev = 0, levelId = null) {
    const b = _ctrl();
    if (!b)
        return false;
    const lid = levelId || globalThis.canvas?.level?.id || null;
    const e0 = Number(elev) || 0;
    if (b.activeOverlays?.size) {
        for (const [key, ov] of b.activeOverlays) {
            if (!ov?.roofMesh || ov.retiring)
                continue;
            if (lid && typeof key === 'string' && key.includes('::') && !key.startsWith(`${lid}::`))
                continue;
            const mesh = ov.roofMesh;
            const e = Number(mesh.elevation ?? ov.spec?.elevation ?? 20) || 0;
            if (e <= e0 + EPSILON)
                continue;
            const thresh = Math.max(ALPHA_MIN, Number(mesh.textureAlphaThreshold) || 0);
            if (_meshContains(mesh, x, y, thresh))
                return true;
        }
    }
    if (b.activeVirtualTiles?.size) {
        for (const [key, vt] of b.activeVirtualTiles) {
            if (!vt?.mesh)
                continue;
            if (lid && typeof key === 'string' && key.includes('::') && !key.startsWith(`${lid}::`))
                continue;
            const mesh = vt.mesh;
            const doc = vt.doc;
            if (!mesh.restrictsWeather && !mesh.restrictsLight && !doc?.restrictions?.weather && !doc?.restrictions?.light)
                continue;
            const e = Number(mesh.elevation ?? doc?.elevation ?? 0) || 0;
            if (e <= e0 + EPSILON)
                continue;
            const thresh = Math.max(ALPHA_MIN, Number(doc?.texture?.alphaThreshold) || 0);
            if (_meshContains(mesh, x, y, thresh))
                return true;
        }
    }
    // Fallback when zoomed out past overlay mount threshold (z <= 4) or for unmounted chunks: inspect overlay specs
    const layer = getBoundlessLayer(lid);
    if (layer) {
        const resolvedLid = layer.level?.id ?? lid;
        const { simSectorPx, simGrid } = _getBoundlessLayerDims(layer);
        const hasSectors = _hasBoundlessSectorTable(b, layer, resolvedLid);
        if (simSectorPx > 0 && simGrid > 0) {
            const sx = Math.max(0, Math.min(simGrid - 1, Math.floor(x / simSectorPx)));
            const sy = Math.max(0, Math.min(simGrid - 1, Math.floor(y / simSectorPx)));
            for (let dy = -1; dy <= 1; dy++) {
                for (let dx = -1; dx <= 1; dx++) {
                    const cx = sx + dx;
                    const cy = sy + dy;
                    if (cx < 0 || cx >= simGrid || cy < 0 || cy >= simGrid)
                        continue;
                    const sec = _getBoundlessSector(b, layer, resolvedLid, `${cx}_${cy}`);
                    const oList = sec?.o;
                    if (!Array.isArray(oList) || !oList.length)
                        continue;
                    for (let i = 0; i < oList.length; i++) {
                        const ov = _getBoundlessOverlaySpec(b, layer, resolvedLid, oList[i]);
                        if (!_pointInOverlaySpec(x, y, ov))
                            continue;
                        if (_roofElevation(layer, ov) > e0 + EPSILON)
                            return true;
                    }
                }
            }
        }
        if (!hasSectors && layer.spec?.overlays) {
            const ovSrc = layer.spec.overlays;
            const ovList = Array.isArray(ovSrc) ? ovSrc : Object.values(ovSrc);
            for (let i = 0; i < ovList.length; i++) {
                const ov = ovList[i];
                if (!_pointInOverlaySpec(x, y, ov))
                    continue;
                if (_roofElevation(layer, ov) > e0 + EPSILON)
                    return true;
            }
        }
    }
    return false;
}
/**
 * Find the nearest Boundless virtual wall (or closed virtual door) within `maxDist` of `(x, y)` in O(1) sector lookups.
 */
export function queryBoundlessWallsNear(x, y, maxDist, levelId = null) {
    const b = _ctrl();
    if (!b || !(maxDist > 0))
        return null;
    const layer = getBoundlessLayer(levelId);
    if (!layer)
        return null;
    const { simSectorPx, simGrid } = _getBoundlessLayerDims(layer);
    if (!(simSectorPx > 0) || !(simGrid > 0))
        return null;
    const lid = layer.level?.id || levelId || '';
    const hasSectors = _hasBoundlessSectorTable(b, layer, lid || null);
    if (!hasSectors)
        return null;
    const sx0 = Math.max(0, Math.floor((x - maxDist) / simSectorPx));
    const sy0 = Math.max(0, Math.floor((y - maxDist) / simSectorPx));
    const sx1 = Math.min(simGrid - 1, Math.floor((x + maxDist) / simSectorPx));
    const sy1 = Math.min(simGrid - 1, Math.floor((y + maxDist) / simSectorPx));
    let bestDist = maxDist;
    let best = null;
    const hasResolve = typeof b.resolveVirtualWall === 'function';
    const testSeg = (c0, c1, c2, c3) => {
        const dx = c2 - c0;
        const dy = c3 - c1;
        const len2 = dx * dx + dy * dy;
        if (len2 < 1)
            return;
        let u = ((x - c0) * dx + (y - c1) * dy) / len2;
        if (u < 0)
            u = 0;
        else if (u > 1)
            u = 1;
        const px = c0 + u * dx;
        const py = c1 + u * dy;
        const dist = Math.hypot(x - px, y - py);
        if (dist <= bestDist) {
            bestDist = dist;
            best = { dist, angle: Math.atan2(dy, dx), px, py };
        }
    };
    for (let sy = sy0; sy <= sy1; sy++) {
        for (let sx = sx0; sx <= sx1; sx++) {
            const sk = `${sx}_${sy}`;
            const sec = _getBoundlessSector(b, layer, lid || null, sk);
            if (!sec)
                continue;
            const walls = sec.w;
            if (Array.isArray(walls)) {
                for (let i = 0; i < walls.length; i++) {
                    const row = walls[i];
                    if (!row)
                        continue;
                    if (hasResolve) {
                        const seg = b.resolveVirtualWall(lid, 'w', sk, i, row);
                        if (!seg)
                            continue;
                        if (Number(seg.door) > 0) {
                            const dKey = lid ? `${lid}::${sk}_w${i}` : `${sk}_w${i}`;
                            const ds = b.doorStates?.get?.(dKey) ?? b.doorStates?.get?.(`${sk}_w${i}`) ?? Number(seg.ds ?? 0);
                            if (ds === 1)
                                continue;
                        }
                        const c = seg.c;
                        if (!c || c.length < 4)
                            continue;
                        testSeg(Number(c[0]) || 0, Number(c[1]) || 0, Number(c[2]) || 0, Number(c[3]) || 0);
                    }
                    else {
                        const c = Array.isArray(row) ? row : row.c;
                        if (!c || c.length < 4)
                            continue;
                        testSeg(Number(c[0]) || 0, Number(c[1]) || 0, Number(c[2]) || 0, Number(c[3]) || 0);
                    }
                }
            }
            const doors = sec.d;
            if (Array.isArray(doors)) {
                for (let i = 0; i < doors.length; i++) {
                    const row = doors[i];
                    if (!row)
                        continue;
                    const dKey = lid ? `${lid}::${sk}_${i}` : `${sk}_${i}`;
                    if (hasResolve) {
                        const seg = b.resolveVirtualWall(lid, 'd', sk, i, row);
                        if (!seg)
                            continue;
                        const ds = b.doorStates?.get?.(dKey) ?? b.doorStates?.get?.(`${sk}_${i}`) ?? Number(seg.ds ?? 0);
                        if (ds === 1)
                            continue;
                        const c = seg.c;
                        if (!c || c.length < 4)
                            continue;
                        testSeg(Number(c[0]) || 0, Number(c[1]) || 0, Number(c[2]) || 0, Number(c[3]) || 0);
                    }
                    else {
                        const ds = b.doorStates?.get?.(dKey) ?? b.doorStates?.get?.(`${sk}_${i}`) ?? (Array.isArray(row) ? Number(row[5] ?? 0) : Number(row.ds ?? 0));
                        if (ds === 1)
                            continue; // open door does not block blizzard drifts
                        const c = Array.isArray(row) ? row : row.c;
                        if (!c || c.length < 4)
                            continue;
                        testSeg(Number(c[0]) || 0, Number(c[1]) || 0, Number(c[2]) || 0, Number(c[3]) || 0);
                    }
                }
            }
        }
    }
    return best;
}
/**
 * Compute an Active Snow-Bubble bounding box on massive Boundless scenes (> 4096×4096 px)
 * centered around the active viewport and PC/visible tokens so snowfall stays dense where
 * gameplay happens without trying to snow-cover 600,000 × 600,000 px at once.
 */
export function getBoundlessSnowBubble(sceneBounds, grid = 100) {
    const cv = globalThis.canvas;
    const rect = cv?.dimensions?.sceneRect;
    const dims = cv?.dimensions;
    const sc = cv?.scene;
    const bounds = {
        x0: Number(sceneBounds?.x0 ?? rect?.x ?? dims?.sceneX) || 0,
        y0: Number(sceneBounds?.y0 ?? rect?.y ?? dims?.sceneY) || 0,
        w: Math.max(0, Number(sceneBounds?.w ?? rect?.width ?? dims?.sceneWidth ?? sc?.width ?? dims?.width) || 0),
        h: Math.max(0, Number(sceneBounds?.h ?? rect?.height ?? dims?.sceneHeight ?? sc?.height ?? dims?.height) || 0)
    };
    const rawGrid = Number(grid);
    const safeGrid = Math.max(1, (Number.isFinite(rawGrid) && rawGrid > 0) ? rawGrid : (Number(cv?.grid?.size) || 100));
    const area = bounds.w * bounds.h;
    if (!isBoundlessActive() || area <= 4600 * 4600) {
        return { ...bounds, isBubble: false };
    }
    const vp = getViewportWorldRect(0.35);
    const pad = Math.max(safeGrid * 14, 1400);
    let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity;
    if (vp) {
        // Clamp viewport anchor so macro zoom-out does not turn the bubble back into a 600k×600k desert
        const cx = (vp.x0 + vp.x1) * 0.5;
        const cy = (vp.y0 + vp.y1) * 0.5;
        const hw = Math.min(2400, Math.max(1200, (vp.x1 - vp.x0) * 0.5));
        const hh = Math.min(2400, Math.max(1200, (vp.y1 - vp.y0) * 0.5));
        bx0 = cx - hw;
        by0 = cy - hh;
        bx1 = cx + hw;
        by1 = cy + hh;
    }
    // Expand slightly to include nearby player/controlled tokens within 3500px of viewport center
    const tokens = globalThis.canvas?.tokens?.placeables ?? [];
    const vcx = Number.isFinite(bx0) ? (bx0 + bx1) * 0.5 : (bounds.x0 + bounds.w * 0.5);
    const vcy = Number.isFinite(by0) ? (by0 + by1) * 0.5 : (bounds.y0 + bounds.h * 0.5);
    for (let i = 0; i < tokens.length; i++) {
        const t = tokens[i];
        if (!t?.center || t.document?.hidden)
            continue;
        const isPC = (t.document?.hasPlayerOwner ?? t.actor?.hasPlayerOwner) || t.controlled;
        if (!isPC && tokens.length > 24)
            continue;
        const tx = t.center.x, ty = t.center.y;
        if (Number.isFinite(bx0) && Math.hypot(tx - vcx, ty - vcy) > 3600)
            continue;
        if (tx - pad < bx0)
            bx0 = tx - pad;
        if (ty - pad < by0)
            by0 = ty - pad;
        if (tx + pad > bx1)
            bx1 = tx + pad;
        if (ty + pad > by1)
            by1 = ty + pad;
    }
    if (!Number.isFinite(bx0)) {
        const cx = bounds.x0 + bounds.w * 0.5;
        const cy = bounds.y0 + bounds.h * 0.5;
        bx0 = cx - 1800;
        by0 = cy - 1800;
        bx1 = cx + 1800;
        by1 = cy + 1800;
    }
    // Clamp to scene bounds and cap bubble span to 4400×4400 so snow density stays lush
    const maxSpan = 4400;
    if (bx1 - bx0 > maxSpan) {
        const cx = (bx0 + bx1) * 0.5;
        bx0 = cx - maxSpan * 0.5;
        bx1 = cx + maxSpan * 0.5;
    }
    if (by1 - by0 > maxSpan) {
        const cy = (by0 + by1) * 0.5;
        by0 = cy - maxSpan * 0.5;
        by1 = cy + maxSpan * 0.5;
    }
    bx0 = Math.max(bounds.x0, Math.floor(bx0 / safeGrid) * safeGrid);
    by0 = Math.max(bounds.y0, Math.floor(by0 / safeGrid) * safeGrid);
    bx1 = Math.min(bounds.x0 + bounds.w, Math.ceil(bx1 / safeGrid) * safeGrid);
    by1 = Math.min(bounds.y0 + bounds.h, Math.ceil(by1 / safeGrid) * safeGrid);
    return {
        x0: bx0,
        y0: by0,
        w: Math.max(safeGrid * 4, bx1 - bx0),
        h: Math.max(safeGrid * 4, by1 - by0),
        isBubble: true
    };
}
/** Check whether a light color/animation represents a warm fire/heat source (campfire, torch, hearth, brazier). */
export function isWarmHeatLight(colorHex, animType) {
    const anim = String(animType || '').toLowerCase();
    if (anim === 'torch' || anim === 'flame' || anim === 'sunburst')
        return true;
    if (!colorHex)
        return false;
    let r = 0, g = 0, b = 0;
    if (typeof colorHex === 'number') {
        r = (colorHex >> 16) & 255;
        g = (colorHex >> 8) & 255;
        b = colorHex & 255;
    }
    else {
        const s = String(colorHex).replace(/^#/, '');
        if (s.length >= 6) {
            r = parseInt(s.slice(0, 2), 16) || 0;
            g = parseInt(s.slice(2, 4), 16) || 0;
            b = parseInt(s.slice(4, 6), 16) || 0;
        }
    }
    // Warm fire/amber/orange hue: red strongly dominates blue
    return r >= 180 && (r - b) >= 65 && g >= 55;
}
/**
 * Query warm heat/fire light sources inside the active viewport (Boundless streamed lights + dynamicLights).
 * Returns lightweight `{ x, y, radius, elev, lvl }` entries (max 24) for snow melting near hearths/torches.
 */
export function queryBoundlessWarmLights(levelId = null) {
    const b = _ctrl();
    if (!b)
        return [];
    const out = [];
    const grid = Number(globalThis.canvas?.grid?.size) || 100;
    const gridDist = Number(globalThis.canvas?.scene?.grid?.distance) || 5;
    const pxPerUnit = grid / Math.max(0.01, gridDist);
    const vp = getViewportWorldRect(0.2);
    const layer = getBoundlessLayer(levelId);
    let curLid = levelId || globalThis.canvas?.level?.id || layer?.level?.id || null;
    if (!curLid && layer) {
        if (b.levelLayers?.size) {
            for (const [k, l] of b.levelLayers.entries()) {
                if (l === layer) {
                    curLid = k;
                    break;
                }
            }
        }
        if (!curLid && b.chunkStreamer?.states?.size) {
            for (const [k, st] of b.chunkStreamer.states.entries()) {
                if (st?.layer === layer) {
                    curLid = k;
                    break;
                }
            }
        }
    }
    const emittedLightKeys = new Set();
    // 1) Active dynamic lights near tokens/open doors
    if (b.dynamicLights?.size) {
        for (const [dynKey, ls] of b.dynamicLights.entries()) {
            if (!ls || ls.active === false)
                continue;
            const d = ls.data ?? {};
            const dynKeyStr = typeof dynKey === 'string' ? dynKey : '';
            const sep = dynKeyStr.indexOf('::');
            const keyLid = sep >= 0 ? dynKeyStr.slice(0, sep) : null;
            const lsLid = d.level ?? ls.level ?? keyLid ?? null;
            if (curLid && lsLid && lsLid !== curLid)
                continue;
            const animType = String(d.animation?.type || '').toLowerCase();
            if (!isWarmHeatLight(d.color, animType))
                continue;
            const isFlame = animType === 'torch' || animType === 'flame' || animType === 'sunburst';
            const r = Number(d.bright) || (Number(d.dim) || 0) * 0.45;
            if (!(r > 20))
                continue;
            const heatR = isFlame ? Math.min(grid * 1.65, r * 0.42) : Math.min(grid * 0.65, r * 0.16);
            if (!(heatR >= 24))
                continue;
            const x = Number(d.x ?? ls.x) || 0;
            const y = Number(d.y ?? ls.y) || 0;
            if (vp && (x + r < vp.x0 || x - r > vp.x1 || y + r < vp.y0 || y - r > vp.y1))
                continue;
            if (dynKeyStr) {
                emittedLightKeys.add(dynKeyStr);
                if (sep < 0 && curLid)
                    emittedLightKeys.add(`${curLid}::${dynKeyStr}`);
            }
            out.push({ x, y, radius: heatR, elev: Number(d.elevation ?? ls.elevation) || 0, lvl: lsLid ?? curLid, isFlame });
            if (out.length >= 24)
                return out;
        }
    }
    // 2) Sector static lights within viewport
    if (!layer)
        return out;
    const { simSectorPx, simGrid } = _getBoundlessLayerDims(layer);
    if (!vp || !(simSectorPx > 0) || !(simGrid > 0))
        return out;
    const lid = layer.level?.id ?? curLid;
    const hasSectors = _hasBoundlessSectorTable(b, layer, lid);
    if (!hasSectors)
        return out;
    const sx0 = Math.max(0, Math.floor(vp.x0 / simSectorPx));
    const sy0 = Math.max(0, Math.floor(vp.y0 / simSectorPx));
    const sx1 = Math.min(simGrid - 1, Math.floor(vp.x1 / simSectorPx));
    const sy1 = Math.min(simGrid - 1, Math.floor(vp.y1 / simSectorPx));
    const hasResolveLight = typeof b.resolveVirtualLight === 'function';
    for (let sy = sy0; sy <= sy1 && out.length < 24; sy++) {
        for (let sx = sx0; sx <= sx1 && out.length < 24; sx++) {
            const sk = `${sx}_${sy}`;
            const sec = _getBoundlessSector(b, layer, lid, sk);
            const lights = sec?.l;
            if (!Array.isArray(lights))
                continue;
            for (let i = 0; i < lights.length && out.length < 24; i++) {
                if (emittedLightKeys.size) {
                    const localKey = `${sk}_${i}`;
                    if (emittedLightKeys.has(localKey) || (lid && emittedLightKeys.has(`${lid}::${localKey}`)))
                        continue;
                }
                const l = lights[i];
                if (!l)
                    continue;
                if (hasResolveLight) {
                    const v = b.resolveVirtualLight(lid, sk, i, l, layer.level);
                    if (!v || v.hidden)
                        continue;
                    const x = Number(v.x) || 0;
                    const y = Number(v.y) || 0;
                    if (x < vp.x0 || x > vp.x1 || y < vp.y0 || y > vp.y1)
                        continue;
                    const animType = String(v.anim || '').toLowerCase();
                    if (!isWarmHeatLight(v.color, animType))
                        continue;
                    const isFlame = animType === 'torch' || animType === 'flame' || animType === 'sunburst';
                    const r = (Number(v.bright) || 0) * pxPerUnit;
                    if (!(r > 20))
                        continue;
                    const heatR = isFlame ? Math.min(grid * 1.65, r * 0.42) : Math.min(grid * 0.65, r * 0.16);
                    if (!(heatR >= 24))
                        continue;
                    out.push({
                        x,
                        y,
                        radius: heatR,
                        elev: Number(v.elevation) || 0,
                        lvl: lid,
                        isFlame
                    });
                }
                else {
                    if (Array.isArray(l) ? l[8]?.hidden : l.hidden)
                        continue;
                    const x = Number(Array.isArray(l) ? l[0] : l.x) || 0;
                    const y = Number(Array.isArray(l) ? l[1] : l.y) || 0;
                    if (x < vp.x0 || x > vp.x1 || y < vp.y0 || y > vp.y1)
                        continue;
                    const brightUnits = Number(Array.isArray(l) ? l[3] : (l.bright ?? l.config?.bright)) || 0;
                    const color = Array.isArray(l) ? l[4] : (l.color ?? l.config?.color);
                    const anim = Array.isArray(l) ? l[6] : (l.anim ?? l.animation?.type ?? l.config?.animation?.type);
                    const animType = String(anim || '').toLowerCase();
                    if (!isWarmHeatLight(color, animType))
                        continue;
                    const isFlame = animType === 'torch' || animType === 'flame' || animType === 'sunburst';
                    const r = brightUnits * pxPerUnit;
                    if (!(r > 20))
                        continue;
                    const heatR = isFlame ? Math.min(grid * 1.65, r * 0.42) : Math.min(grid * 0.65, r * 0.16);
                    if (!(heatR >= 24))
                        continue;
                    out.push({
                        x,
                        y,
                        radius: heatR,
                        elev: Number(Array.isArray(l) ? l[7] : l.elevation) || 0,
                        lvl: lid,
                        isFlame
                    });
                }
            }
        }
    }
    return out;
}
/**
 * Resolve a Boundless virtual door spec by doorKey (`"${levelId}::${sk}_${idx}"` or `"${levelId}::${sk}_w${idx}"`)
 * into a WallDocument-compatible descriptor for `sweepDoorSnow`.
 */
export function resolveBoundlessDoorWallDoc(doorKey) {
    const b = _ctrl();
    if (!b || !doorKey)
        return null;
    let lid = null;
    let rest = String(doorKey);
    const sep = rest.indexOf('::');
    if (sep >= 0) {
        lid = rest.slice(0, sep);
        rest = rest.slice(sep + 2);
    }
    const m = /^(.+)_(w?)(\d+)$/.exec(rest);
    if (!m)
        return null;
    const sk = m[1];
    const isConvertedWall = m[2] === 'w';
    const idx = Number(m[3]);
    if (!Number.isInteger(idx) || idx < 0)
        return null;
    const layer = getBoundlessLayer(lid);
    const resolvedLid = layer?.level?.id ?? lid;
    const sec = _getBoundlessSector(b, layer, resolvedLid, sk);
    const raw = isConvertedWall ? sec?.w?.[idx] : sec?.d?.[idx];
    const kind = isConvertedWall ? 'w' : 'd';
    if (typeof b.resolveVirtualWall === 'function') {
        const seg = b.resolveVirtualWall(resolvedLid ?? '', kind, sk, idx, raw);
        if (!seg || !seg.door || !Array.isArray(seg.c) || seg.c.length < 4)
            return null;
        return {
            door: Number(seg.door) || 1,
            c: seg.c,
            animation: seg.animation ?? { type: 'swing' },
            levels: resolvedLid ? new Set([resolvedLid]) : undefined
        };
    }
    if (!raw)
        return null;
    const c = Array.isArray(raw) ? [Number(raw[0]) || 0, Number(raw[1]) || 0, Number(raw[2]) || 0, Number(raw[3]) || 0] : raw.c;
    if (!Array.isArray(c) || c.length < 4)
        return null;
    const anim = Array.isArray(raw)
        ? ((isConvertedWall ? raw[9]?.animation : raw[6]?.animation) ?? { type: 'swing' })
        : (raw.animation ?? { type: 'swing' });
    return {
        door: Array.isArray(raw) ? (isConvertedWall ? 1 : (Number(raw[4]) || 1)) : (Number(raw.door) || 1),
        c,
        animation: anim,
        levels: resolvedLid ? new Set([resolvedLid]) : undefined
    };
}
