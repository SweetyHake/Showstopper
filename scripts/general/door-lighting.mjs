import { registerAPI } from "../core/runtime.mjs";
import { simNowMs } from "../core/time-dilation.mjs";
/* ─── Configuration & State ─── */
const MODULE_ID = "showstopper";
const SK = "doorLighting";
const EDGE_PREFIX = "ss-door.";
const DEFAULTS = {
    enabled: true,
    blockOpenLeaves: false
};
// Vertical doors (ascend / descend) don't displace horizontally in 2D:
// hold light closed briefly on opening, keep open until nearly shut on closing.
const VERTICAL_OPEN_THRESHOLD = 0.15;
const VERTICAL_CLOSE_THRESHOLD = 0.85;
const BOUNDS_PAD = 16;
export const PEEK_PASSABLE_THRESHOLD = 0.75;
/**
 * Effective progress threshold [0..1] at which a door is considered open / passable.
 * Respects `animation.strength`: for doors that open wider than standard (strength > 1,
 * e.g. 135 deg or 180 deg swing), reaches open state at the same physical doorway clearance.
 */
export function getDoorOpenThreshold(doc) {
    const anim = doc?.animation;
    const type = anim?.type || "swing";
    if (isVerticalDoorType(type))
        return PEEK_PASSABLE_THRESHOLD;
    const strength = Number(anim?.strength);
    if (Number.isFinite(strength) && strength > 1.0) {
        return Math.max(0.15, PEEK_PASSABLE_THRESHOLD / strength);
    }
    return PEEK_PASSABLE_THRESHOLD;
}
let _peekBridge = null;
export function registerPeekBridge(bridge) {
    _peekBridge = bridge;
}
export function isDoorLightingEnabled() {
    return _enabled;
}
let _enabled = DEFAULTS.enabled;
let _blockOpenLeaves = DEFAULTS.blockOpenLeaves;
let _patched = false;
let _tickerAttached = false;
const _records = new Map();
const _animatingIds = new Set();
function readEnabled() {
    try {
        return Boolean(game.settings.get(MODULE_ID, `${SK}.enabled`));
    }
    catch {
        return DEFAULTS.enabled;
    }
}
function readBlockOpenLeaves() {
    try {
        return Boolean(game.settings.get(MODULE_ID, `${SK}.blockOpenLeaves`));
    }
    catch {
        return DEFAULTS.blockOpenLeaves;
    }
}
function syncCache() {
    _enabled = readEnabled();
    _blockOpenLeaves = readBlockOpenLeaves();
}
/* ─── Door & Geometry Helpers ─── */
export function isAnimatedDoor(doc) {
    if (!doc?.isDoor)
        return false;
    const anim = doc.animation;
    if (!anim || !anim.type || !anim.texture)
        return false;
    return true;
}
export function hasAnyRestriction(doc) {
    if (!doc)
        return false;
    const NONE = CONST.EDGE_SENSE_TYPES.NONE;
    const light = doc.light ?? NONE;
    const darkness = doc.darkness ?? light;
    const sight = doc.sight ?? NONE;
    const sound = doc.sound ?? NONE;
    const move = doc.move ?? NONE;
    return light !== NONE || darkness !== NONE || sight !== NONE || sound !== NONE || move !== NONE;
}
function resolvePeekProgress(doc) {
    if (!doc?.id || doc.ds === CONST.WALL_DOOR_STATES?.LOCKED)
        return null;
    if (_peekBridge?.getProgress) {
        const p = _peekBridge.getProgress(doc);
        if (typeof p === "number" && Number.isFinite(p) && p > 0.005 && p < 0.995) {
            return p;
        }
        return null;
    }
    const saved = doc.getFlag?.(MODULE_ID, "doorPeek");
    if (typeof saved === "number" && Number.isFinite(saved) && saved > 0.005 && saved < 0.995) {
        return saved;
    }
    return null;
}
function resolveAnimType(anim) {
    const raw = anim?.type;
    const types = CONFIG.Wall?.animationTypes;
    if (raw && types && (raw in types))
        return raw;
    return "swing";
}
function isVerticalDoorType(type) {
    return type === "ascend" || type === "descend";
}
function getWallLevels(doc) {
    const scene = doc?.parent ?? canvas?.scene;
    if (!scene?.levels) {
        return canvas?.level?.edges ? [canvas.level] : [];
    }
    const out = [];
    for (const level of scene.levels) {
        if (!level?.edges)
            continue;
        if (typeof doc.includedInLevel === "function") {
            if (doc.includedInLevel(level))
                out.push(level);
        }
        else if (!doc.levels?.size || doc.levels.has(level.id)) {
            out.push(level);
        }
    }
    if (!out.length && canvas?.level?.edges && (!doc.levels?.size || doc.levels.has(canvas.level.id))) {
        out.push(canvas.level);
    }
    return out;
}
function leafToSegment(x, y, rotation, leafWidth, midpoint, isRight) {
    const cos = Math.cos(rotation);
    const sin = Math.sin(rotation);
    let p0x, p0y, p1x, p1y;
    if (midpoint) {
        const half = leafWidth * 0.5;
        p0x = x - half * cos;
        p0y = y - half * sin;
        p1x = x + half * cos;
        p1y = y + half * sin;
    }
    else {
        p0x = x;
        p0y = y;
        p1x = x + leafWidth * cos;
        p1y = y + leafWidth * sin;
    }
    // Keep segment orientation aligned with original A -> B wall vector for one-way walls (doc.dir)
    return isRight
        ? { ax: p1x, ay: p1y, bx: p0x, by: p0y }
        : { ax: p0x, ay: p0y, bx: p1x, by: p1y };
}
/**
 * Pure analytical open-state segments matching DoorMesh#getClosedPosition + animateSwing / animateSlide.
 * Used on initial scene load (before DoorMesh textures finish loading) and for non-rendered levels.
 */
function computeAnalyticalOpenSegments(doc, progress = 1.0) {
    if (!isAnimatedDoor(doc) || !hasAnyRestriction(doc))
        return [];
    const c = doc.c;
    if (!Array.isArray(c) || c.length < 4)
        return [];
    const [x0, y0, x1, y1] = c;
    const dx = x1 - x0;
    const dy = y1 - y0;
    const len = Math.hypot(dx, dy);
    if (len < 0.5)
        return [];
    const anim = doc.animation;
    const type = resolveAnimType(anim);
    if (isVerticalDoorType(type)) {
        return progress < VERTICAL_OPEN_THRESHOLD ? [{ ax: x0, ay: y0, bx: x1, by: y1 }] : [];
    }
    const baseStrength = Number.isFinite(Number(anim.strength)) ? Number(anim.strength) : 1.0;
    const strength = baseStrength * Math.max(0, Math.min(1, progress));
    if (strength <= 0) {
        return progress < 1 ? [{ ax: x0, ay: y0, bx: x1, by: y1 }] : [];
    }
    const typeCfg = CONFIG.Wall?.animationTypes?.[type] ?? {};
    const midpoint = Boolean(typeCfg.midpoint);
    const isDouble = Boolean(anim.double);
    const baseDir = anim.direction === -1 ? -1 : 1;
    const rayAngle = Math.atan2(dy, dx);
    const leafWidth = isDouble ? len * 0.5 : len;
    const styles = isDouble ? ["doubleL", "doubleR"] : ["single"];
    const segs = [];
    for (const style of styles) {
        const isRight = style === "doubleR";
        const dir = isRight ? -baseDir : baseDir;
        const cRot = isRight ? (rayAngle - Math.PI) : rayAngle;
        let cx, cy;
        if (midpoint) {
            const t = isDouble ? (isRight ? 0.75 : 0.25) : 0.5;
            cx = x0 + dx * t;
            cy = y0 + dy * t;
        }
        else {
            cx = isRight ? x1 : x0;
            cy = isRight ? y1 : y0;
        }
        let x = cx;
        let y = cy;
        let rot = cRot;
        if (type === "slide") {
            const m = isDouble ? (strength * 0.5) : strength;
            x = cx + (x0 - x1) * dir * m;
            y = cy + (y0 - y1) * dir * m;
        }
        else {
            rot = cRot + (Math.PI * dir * strength) / 2;
        }
        segs.push(leafToSegment(x, y, rot, leafWidth, midpoint, isRight));
    }
    return segs;
}
function getVerticalProgress(wall, rec) {
    const anims = foundry.canvas?.animation?.CanvasAnimation?.animations
        ?? (typeof CanvasAnimation !== "undefined" ? CanvasAnimation.animations : null);
    if (anims && wall?.doorMeshes?.size) {
        for (const mesh of wall.doorMeshes) {
            const anim = anims[mesh.animationId];
            if (anim && anim.duration > 0) {
                return Math.max(0, Math.min(1, anim.time / anim.duration));
            }
        }
    }
    const dur = Math.max(1, rec.animDurationMs || 750);
    return Math.max(0, Math.min(1, (simNowMs() - rec.animStartMs) / dur));
}
/**
 * Compute current door leaf segments from live DoorMesh._animatedPosition (exact sync with rendering,
 * easing, mid-flight reversals, and custom animation types). Falls back to analytical positions if meshes
 * are not yet drawn.
 */
function computeLiveSegments(doc, wall, rec, peekProgress = null) {
    if (!isAnimatedDoor(doc) || !hasAnyRestriction(doc))
        return [];
    const c = doc.c;
    if (!Array.isArray(c) || c.length < 4)
        return [];
    const [x0, y0, x1, y1] = c;
    const dx = x1 - x0;
    const dy = y1 - y0;
    const len = Math.hypot(dx, dy);
    if (len < 0.5)
        return [];
    const anim = doc.animation;
    const type = resolveAnimType(anim);
    if (isVerticalDoorType(type)) {
        if (peekProgress !== null) {
            return peekProgress < VERTICAL_OPEN_THRESHOLD ? [{ ax: x0, ay: y0, bx: x1, by: y1 }] : [];
        }
        if (!rec.animating)
            return [];
        const progress = getVerticalProgress(wall, rec);
        const shouldBlock = rec.targetOpen
            ? progress < VERTICAL_OPEN_THRESHOLD
            : progress >= VERTICAL_CLOSE_THRESHOLD;
        return shouldBlock ? [{ ax: x0, ay: y0, bx: x1, by: y1 }] : [];
    }
    const strength = Number.isFinite(Number(anim.strength)) ? Number(anim.strength) : 1.0;
    if (strength <= 0 && !rec.animating && peekProgress === null)
        return [];
    const typeCfg = CONFIG.Wall?.animationTypes?.[type] ?? {};
    const midpoint = Boolean(typeCfg.midpoint);
    const isDouble = Boolean(anim.double);
    const expectedCount = isDouble ? 2 : 1;
    const leafWidth = isDouble ? len * 0.5 : len;
    const meshes = wall?.doorMeshes?.size ? [...wall.doorMeshes] : [];
    if (meshes.length === expectedCount && meshes.every(m => m._animatedPosition && m._closedPosition)) {
        // Snap to a single gapless closed segment when essentially at the resting closed pose
        // so floating-point precision never leaks a hairline beam between double leaves on frame 0.
        let allClosed = true;
        for (const mesh of meshes) {
            const a = mesh._animatedPosition;
            const cl = mesh._closedPosition;
            if (Math.abs(a.rotation - cl.rotation) > 1e-4 || Math.hypot(a.x - cl.x, a.y - cl.y) > 0.25) {
                allClosed = false;
                break;
            }
        }
        if (allClosed) {
            return [{ ax: x0, ay: y0, bx: x1, by: y1 }];
        }
        const segs = [];
        for (const mesh of meshes) {
            const a = mesh._animatedPosition;
            const isRight = typeof mesh.animationId === "string" && mesh.animationId.endsWith(".doubleR");
            const isMid = midpoint || (mesh.anchor?.x === 0.5);
            segs.push(leafToSegment(a.x, a.y, a.rotation, leafWidth, isMid, isRight));
        }
        return segs;
    }
    if (peekProgress !== null)
        return computeAnalyticalOpenSegments(doc, peekProgress);
    return doc.isOpen ? computeAnalyticalOpenSegments(doc, 1.0) : [];
}
function usesSeparateLightCurtain(doc) {
    if (_blockOpenLeaves)
        return false;
    const type = resolveAnimType(doc?.animation);
    return type !== "slide" && !isVerticalDoorType(type);
}
/**
 * Compute door-plane light-curtain segments along the original doorway line `doc.c`.
 * Matches the exact horizontal gap between swinging/swiveling leaves (`cos(deltaRot)`)
 * so light streams smoothly through the widening/closing crack at 60 FPS without protruding
 * into the corridor and cutting off adjacent wall sconces into a black shadow triangle.
 */
function computeLightCurtainSegments(doc, wall, rec, peekProgress = null) {
    if (!isAnimatedDoor(doc) || !hasAnyRestriction(doc))
        return [];
    const NONE = CONST.EDGE_SENSE_TYPES.NONE;
    if ((doc.light ?? NONE) === NONE && (doc.darkness ?? doc.light ?? NONE) === NONE)
        return [];
    const c = doc.c;
    if (!Array.isArray(c) || c.length < 4)
        return [];
    const [x0, y0, x1, y1] = c;
    const dx = x1 - x0;
    const dy = y1 - y0;
    const len = Math.hypot(dx, dy);
    if (len < 0.5)
        return [];
    const anim = doc.animation;
    const type = resolveAnimType(anim);
    const typeCfg = CONFIG.Wall?.animationTypes?.[type] ?? {};
    const midpoint = Boolean(typeCfg.midpoint);
    const isDouble = Boolean(anim.double);
    const expectedCount = isDouble ? 2 : 1;
    const pushFracSegment = (out, frac, isMid, isRight) => {
        if (frac <= 0.015)
            return;
        let t0, t1;
        if (isMid) {
            const center = isDouble ? (isRight ? 0.75 : 0.25) : 0.5;
            const half = (isDouble ? 0.25 : 0.5) * frac;
            t0 = center - half;
            t1 = center + half;
        }
        else if (isDouble) {
            if (isRight) {
                t0 = 1 - 0.5 * frac;
                t1 = 1;
            }
            else {
                t0 = 0;
                t1 = 0.5 * frac;
            }
        }
        else {
            t0 = 0;
            t1 = frac;
        }
        out.push({
            ax: x0 + dx * t0,
            ay: y0 + dy * t0,
            bx: x0 + dx * t1,
            by: y0 + dy * t1
        });
    };
    const meshes = wall?.doorMeshes?.size ? [...wall.doorMeshes] : [];
    if (meshes.length === expectedCount && meshes.every(m => m._animatedPosition && m._closedPosition)) {
        let allClosed = true;
        for (const mesh of meshes) {
            const a = mesh._animatedPosition;
            const cl = mesh._closedPosition;
            if (Math.abs(a.rotation - cl.rotation) > 1e-4 || Math.hypot(a.x - cl.x, a.y - cl.y) > 0.25) {
                allClosed = false;
                break;
            }
        }
        if (allClosed) {
            return [{ ax: x0, ay: y0, bx: x1, by: y1 }];
        }
        const out = [];
        for (const mesh of meshes) {
            const a = mesh._animatedPosition;
            const cl = mesh._closedPosition;
            const deltaRot = Math.abs(a.rotation - cl.rotation);
            const frac = Math.max(0, Math.min(1, Math.cos(deltaRot)));
            const isRight = typeof mesh.animationId === "string" && mesh.animationId.endsWith(".doubleR");
            const isMid = midpoint || (mesh.anchor?.x === 0.5);
            pushFracSegment(out, frac, isMid, isRight);
        }
        return out;
    }
    if (peekProgress === null && !doc.isOpen)
        return [{ ax: x0, ay: y0, bx: x1, by: y1 }];
    const baseStrength = Number.isFinite(Number(anim.strength)) ? Number(anim.strength) : 1.0;
    const effProgress = peekProgress !== null ? Math.max(0, Math.min(1, peekProgress)) : 1.0;
    const openDelta = Math.abs((Math.PI * baseStrength * effProgress) / 2);
    const frac = Math.max(0, Math.min(1, Math.cos(openDelta)));
    if (frac <= 0.015)
        return [];
    const out = [];
    if (isDouble) {
        pushFracSegment(out, frac, midpoint, false);
        pushFracSegment(out, frac, midpoint, true);
    }
    else {
        pushFracSegment(out, frac, midpoint, false);
    }
    return out;
}
function computeSegmentsBounds(segs, doc) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    const addPt = (x, y) => {
        if (x < minX)
            minX = x;
        if (y < minY)
            minY = y;
        if (x > maxX)
            maxX = x;
        if (y > maxY)
            maxY = y;
    };
    for (const s of segs) {
        addPt(s.ax, s.ay);
        addPt(s.bx, s.by);
    }
    const c = doc?.c;
    if (Array.isArray(c) && c.length >= 4) {
        addPt(c[0], c[1]);
        addPt(c[2], c[3]);
    }
    if (!Number.isFinite(minX))
        return null;
    return {
        minX: minX - BOUNDS_PAD,
        minY: minY - BOUNDS_PAD,
        maxX: maxX + BOUNDS_PAD,
        maxY: maxY + BOUNDS_PAD
    };
}
function unionBounds(a, b) {
    if (!a)
        return b;
    if (!b)
        return a;
    return {
        minX: Math.min(a.minX, b.minX),
        minY: Math.min(a.minY, b.minY),
        maxX: Math.max(a.maxX, b.maxX),
        maxY: Math.max(a.maxY, b.maxY)
    };
}
function segmentsSignature(segs) {
    if (!segs.length)
        return "";
    let sig = "";
    for (let i = 0; i < segs.length; i++) {
        const s = segs[i];
        if (i > 0)
            sig += "|";
        sig += `${Math.round(s.ax * 10)},${Math.round(s.ay * 10)},${Math.round(s.bx * 10)},${Math.round(s.by * 10)}`;
    }
    return sig;
}
function createDoorEdge(doc, edgeId, seg, mask) {
    const EdgeCls = foundry.canvas?.geometry?.edges?.Edge;
    if (!EdgeCls)
        return null;
    const NONE = CONST.EDGE_SENSE_TYPES.NONE;
    const light = mask.light ? (doc.light ?? NONE) : NONE;
    const darkness = mask.light ? (doc.darkness ?? doc.light ?? NONE) : NONE;
    const sight = mask.sight ? (doc.sight ?? NONE) : NONE;
    const sound = mask.sound ? (doc.sound ?? NONE) : NONE;
    const move = mask.move ? (doc.move ?? NONE) : NONE;
    if (light === NONE && darkness === NONE && sight === NONE && sound === NONE && move === NONE) {
        return null;
    }
    const dpx = doc.parent?.dimensions?.distancePixels ?? canvas?.dimensions?.distancePixels ?? 20;
    const th = (mask.light || mask.sight || mask.sound) ? doc.threshold : null;
    const threshold = th ? {
        light: mask.light ? (th.light ?? 0) * dpx : 0,
        darkness: mask.light ? (th.darkness ?? th.light ?? 0) * dpx : 0,
        sight: mask.sight ? (th.sight ?? 0) * dpx : 0,
        sound: mask.sound ? (th.sound ?? 0) * dpx : 0,
        attenuation: Boolean(th.attenuation)
    } : null;
    return new EdgeCls({ x: seg.ax, y: seg.ay }, { x: seg.bx, y: seg.by }, {
        id: edgeId,
        object: doc,
        type: "wall",
        direction: doc.dir ?? CONST.EDGE_DIRECTIONS.BOTH,
        light,
        darkness,
        sight,
        sound,
        move,
        threshold
    });
}
function createSuppressedBaseEdge(baseEdge, keepMove) {
    const EdgeCls = foundry.canvas?.geometry?.edges?.Edge;
    if (!EdgeCls || !baseEdge)
        return null;
    const NONE = CONST.EDGE_SENSE_TYPES.NONE;
    return new EdgeCls(baseEdge.a, baseEdge.b, {
        id: baseEdge.id,
        object: baseEdge.object,
        type: baseEdge.type || "wall",
        direction: baseEdge.direction ?? CONST.EDGE_DIRECTIONS.BOTH,
        light: NONE,
        darkness: NONE,
        sight: NONE,
        sound: NONE,
        move: keepMove ? (baseEdge.move ?? NONE) : NONE,
        threshold: baseEdge.threshold ?? null,
        priority: baseEdge.priority ?? 0
    });
}
function findBaseWallEdge(level, doc) {
    const edges = level?.edges;
    if (!edges)
        return null;
    const stdId = doc.edge?.id || `wall.${doc.id}`;
    const direct = edges.get(stdId);
    if (direct)
        return direct;
    // Fallback for virtual/external wall edges (e.g., Boundless streamed doors) matching exact endpoints
    const c = doc.c;
    if (!Array.isArray(c) || c.length < 4)
        return null;
    const [x0, y0, x1, y1] = c;
    for (const edge of edges.values()) {
        if (edge.type !== "wall" || !edge.id || edge.id.startsWith(EDGE_PREFIX))
            continue;
        const matchFwd = Math.abs(edge.a.x - x0) < 0.5 && Math.abs(edge.a.y - y0) < 0.5
            && Math.abs(edge.b.x - x1) < 0.5 && Math.abs(edge.b.y - y1) < 0.5;
        const matchRev = Math.abs(edge.a.x - x1) < 0.5 && Math.abs(edge.a.y - y1) < 0.5
            && Math.abs(edge.b.x - x0) < 0.5 && Math.abs(edge.b.y - y0) < 0.5;
        if (matchFwd || matchRev)
            return edge;
    }
    return null;
}
function suppressBaseEdges(doc, rec, levels, keepMove = true) {
    const NONE = CONST.EDGE_SENSE_TYPES.NONE;
    for (const level of levels) {
        if (!level?.parent?.initializedEdges || !level.edges)
            continue;
        const existing = findBaseWallEdge(level, doc);
        if (!existing)
            continue;
        const blocksPerception = (existing.light ?? NONE) !== NONE
            || (existing.darkness ?? NONE) !== NONE
            || (existing.sight ?? NONE) !== NONE
            || (existing.sound ?? NONE) !== NONE;
        const blocksMove = (existing.move ?? NONE) !== NONE;
        const prev = rec.suppressedBase.get(level);
        // If we already replaced this level's base edge and keepMove matches and Foundry didn't overwrite it, keep it
        if (prev && prev.id === existing.id && !blocksPerception) {
            if (prev.keepMove === keepMove)
                continue;
            // Re-emit stub from saved original edge when keepMove flips (e.g. crossing passable threshold)
            const stub = createSuppressedBaseEdge(prev.origEdge, keepMove);
            if (stub) {
                level.edges.set(existing.id, stub);
                prev.keepMove = keepMove;
            }
            continue;
        }
        if (!blocksPerception && (keepMove || !blocksMove))
            continue;
        // Remember the true original edge (never overwrite with a stripped stub)
        const orig = blocksPerception ? existing : (prev?.origEdge ?? existing);
        rec.suppressedBase.set(level, { id: existing.id, origEdge: orig, keepMove });
        const stub = createSuppressedBaseEdge(orig, keepMove);
        if (stub)
            level.edges.set(existing.id, stub);
    }
}
function restoreBaseEdges(rec, shouldRestore) {
    if (!rec.suppressedBase.size)
        return;
    if (shouldRestore) {
        for (const [level, entry] of rec.suppressedBase) {
            if (!level?.parent?.initializedEdges || !level.edges)
                continue;
            // Only restore if the stub is still present and the wall is still closed
            if (level.edges.has(entry.id)) {
                const edgeToRestore = (rec.doc?.edge && rec.doc.edge.id === entry.id) ? rec.doc.edge : entry.origEdge;
                if (edgeToRestore)
                    level.edges.set(entry.id, edgeToRestore);
            }
        }
    }
    rec.suppressedBase.clear();
}
function removeLeafEdges(rec) {
    if ((!rec.edgeIds.length && !rec.lightEdgeIds.length && !rec.moveEdgeId) || !rec.levels.size) {
        rec.edgeIds = [];
        rec.lightEdgeIds = [];
        rec.moveEdgeId = null;
        rec.segs = [];
        rec.levels.clear();
        return;
    }
    for (const level of rec.levels) {
        if (!level?.edges)
            continue;
        for (const eid of rec.edgeIds)
            level.edges.delete(eid);
        for (const lid of rec.lightEdgeIds)
            level.edges.delete(lid);
        if (rec.moveEdgeId)
            level.edges.delete(rec.moveEdgeId);
    }
    rec.edgeIds = [];
    rec.lightEdgeIds = [];
    rec.moveEdgeId = null;
    rec.segs = [];
    rec.levels.clear();
}
function computeDoorSignature(leafSegs, lightSegs, blockMove, separateLight, doorwayMoveBlock = false) {
    const mode = `${blockMove ? "M" : "-"}${separateLight ? "C" : "L"}${doorwayMoveBlock ? "D" : "-"}:`;
    return separateLight
        ? `${mode}${segmentsSignature(leafSegs)}#${segmentsSignature(lightSegs)}`
        : `${mode}${segmentsSignature(leafSegs)}`;
}
function applyLeafSegments(doc, rec, levels, leafSegs, blockMove, separateLight, lightSegs, doorwayMoveBlock = false) {
    // Remove stale edges from levels this wall no longer belongs to
    const levelSet = new Set(levels);
    for (const oldLvl of rec.levels) {
        if (!levelSet.has(oldLvl) && oldLvl?.edges) {
            for (const eid of rec.edgeIds)
                oldLvl.edges.delete(eid);
            for (const lid of rec.lightEdgeIds)
                oldLvl.edges.delete(lid);
            if (rec.moveEdgeId)
                oldLvl.edges.delete(rec.moveEdgeId);
        }
    }
    const nextLeafIds = [];
    for (let i = 0; i < leafSegs.length; i++) {
        nextLeafIds.push(`${EDGE_PREFIX}${doc.id}.${i}`);
    }
    const nextLightIds = [];
    if (separateLight) {
        for (let i = 0; i < lightSegs.length; i++) {
            nextLightIds.push(`${EDGE_PREFIX}${doc.id}.L.${i}`);
        }
    }
    const nextMoveId = doorwayMoveBlock ? `${EDGE_PREFIX}${doc.id}.M` : null;
    // Delete surplus leaf, light-curtain & doorway-move IDs
    for (const oldId of rec.edgeIds) {
        if (!nextLeafIds.includes(oldId)) {
            for (const lvl of levels)
                lvl?.edges?.delete(oldId);
        }
    }
    for (const oldLid of rec.lightEdgeIds) {
        if (!nextLightIds.includes(oldLid)) {
            for (const lvl of levels)
                lvl?.edges?.delete(oldLid);
        }
    }
    if (rec.moveEdgeId && !nextMoveId) {
        for (const lvl of levels)
            lvl?.edges?.delete(rec.moveEdgeId);
    }
    const leafMask = {
        light: !separateLight,
        sight: true,
        sound: true,
        move: blockMove
    };
    const lightMask = {
        light: true,
        sight: false,
        sound: false,
        move: false
    };
    const moveMask = {
        light: false,
        sight: false,
        sound: false,
        move: true
    };
    const c = doc?.c;
    const doorwaySeg = (nextMoveId && Array.isArray(c) && c.length >= 4)
        ? { ax: c[0], ay: c[1], bx: c[2], by: c[3] }
        : null;
    const activeLevels = new Set();
    const insertedLeafIds = new Set();
    const insertedLightIds = new Set();
    let insertedMove = false;
    for (const lvl of levels) {
        if (!lvl?.parent?.initializedEdges || !lvl.edges)
            continue;
        let addedOnLevel = false;
        for (let i = 0; i < leafSegs.length; i++) {
            const edge = createDoorEdge(doc, nextLeafIds[i], leafSegs[i], leafMask);
            if (edge) {
                lvl.edges.set(nextLeafIds[i], edge);
                insertedLeafIds.add(nextLeafIds[i]);
                addedOnLevel = true;
            }
            else {
                lvl.edges.delete(nextLeafIds[i]);
            }
        }
        if (separateLight) {
            for (let i = 0; i < lightSegs.length; i++) {
                const edge = createDoorEdge(doc, nextLightIds[i], lightSegs[i], lightMask);
                if (edge) {
                    lvl.edges.set(nextLightIds[i], edge);
                    insertedLightIds.add(nextLightIds[i]);
                    addedOnLevel = true;
                }
                else {
                    lvl.edges.delete(nextLightIds[i]);
                }
            }
        }
        if (nextMoveId && doorwaySeg) {
            const edge = createDoorEdge(doc, nextMoveId, doorwaySeg, moveMask);
            if (edge) {
                lvl.edges.set(nextMoveId, edge);
                insertedMove = true;
                addedOnLevel = true;
            }
            else {
                lvl.edges.delete(nextMoveId);
            }
        }
        if (addedOnLevel)
            activeLevels.add(lvl);
    }
    rec.edgeIds = insertedLeafIds.size ? nextLeafIds.filter(id => insertedLeafIds.has(id)) : [];
    rec.lightEdgeIds = insertedLightIds.size ? nextLightIds.filter(id => insertedLightIds.has(id)) : [];
    rec.moveEdgeId = insertedMove ? nextMoveId : null;
    rec.segs = insertedLeafIds.size ? leafSegs : [];
    rec.levels = activeLevels;
    rec.lastSig = computeDoorSignature(leafSegs, separateLight ? lightSegs : [], blockMove, separateLight, doorwayMoveBlock);
}
/* ─── Targeted Perception Refresh ─── */
function circleIntersectsBounds(cx, cy, r, b) {
    if (!(r > 0))
        return false;
    if (!Number.isFinite(r))
        return true;
    const dx = cx < b.minX ? b.minX - cx : (cx > b.maxX ? cx - b.maxX : 0);
    const dy = cy < b.minY ? b.minY - cy : (cy > b.maxY ? cy - b.maxY : 0);
    return (dx * dx + dy * dy) <= (r * r);
}
function getSourceLevelId(source) {
    if (source?.level?.id)
        return source.level.id;
    if (typeof source?.data?.level === "string")
        return source.data.level;
    return null;
}
function refreshAffectedPerception(levels, dirtyBounds, doc, { includeSounds = false, immediate = false } = {}) {
    if (!canvas?.ready || !canvas.perception || !canvas.effects)
        return;
    const levelIds = new Set();
    let anyVisible = false;
    let anyView = false;
    for (const lvl of levels) {
        if (!lvl)
            continue;
        if (lvl.id)
            levelIds.add(lvl.id);
        if (lvl.isVisible)
            anyVisible = true;
        if (lvl.isView)
            anyView = true;
    }
    if (!anyVisible && !anyView)
        return;
    const NONE = CONST.EDGE_SENSE_TYPES.NONE;
    const affectsLight = doc ? ((doc.light ?? NONE) !== NONE || (doc.darkness ?? doc.light ?? NONE) !== NONE) : true;
    const affectsSight = doc ? ((doc.sight ?? NONE) !== NONE) : true;
    const affectsSound = doc ? ((doc.sound ?? NONE) !== NONE) : true;
    let needPriorityLights = false;
    let lightsUpdated = false;
    let needVision = false;
    if (affectsLight && anyVisible) {
        // Check darkness sources first (they generate priority edges)
        if (canvas.effects.darknessSources) {
            for (const ds of canvas.effects.darknessSources) {
                if (!ds?.active || ds.data?.walls === false)
                    continue;
                const srcLvl = getSourceLevelId(ds);
                if (srcLvl && levelIds.size && !levelIds.has(srcLvl))
                    continue;
                if (!dirtyBounds || circleIntersectsBounds(ds.x, ds.y, ds.radius, dirtyBounds)) {
                    needPriorityLights = true;
                    break;
                }
            }
        }
        // Re-initialize only light sources whose radius overlaps the door's bounds
        if (canvas.effects.lightSources) {
            for (const ls of canvas.effects.lightSources) {
                if (!ls?.active || ls.data?.walls === false)
                    continue;
                const r = ls.radius ?? 0;
                if (!(r > 0))
                    continue;
                const srcLvl = getSourceLevelId(ls);
                if (srcLvl && levelIds.size && !levelIds.has(srcLvl))
                    continue;
                if (dirtyBounds && !circleIntersectsBounds(ls.x, ls.y, r, dirtyBounds))
                    continue;
                if ((ls.priority ?? 0) > 0) {
                    needPriorityLights = true;
                }
                else {
                    ls.initialize();
                    lightsUpdated = true;
                }
            }
        }
    }
    if (affectsSight && anyView) {
        if (canvas.fog?.sharedExploration) {
            needVision = true;
        }
        else if (canvas.effects.visionSources?.size) {
            for (const vs of canvas.effects.visionSources) {
                if (!vs?.active || vs.data?.walls === false)
                    continue;
                const maxR = Math.max(vs.radius || 0, vs.lightRadius || 0);
                if (!dirtyBounds || circleIntersectsBounds(vs.x, vs.y, maxR, dirtyBounds)) {
                    needVision = true;
                    break;
                }
            }
        }
    }
    const flags = {};
    if (needPriorityLights) {
        flags.initializeLighting = true;
    }
    else if (lightsUpdated) {
        flags.refreshLightSources = true;
        flags.refreshLighting = true;
        flags.refreshVision = true;
    }
    if (needVision) {
        flags.initializeVision = true;
    }
    if (includeSounds && affectsSound && anyVisible) {
        flags.initializeSounds = true;
        flags.soundFadeDuration = true;
    }
    if (!Object.keys(flags).length)
        return;
    canvas.perception.update(flags);
    // When running from our post-CanvasAnimation ticker (priority LOW + 0.5, after PERCEPTION
    // already ran earlier in the frame), flush render flags synchronously so lights and door
    // meshes render in the exact same frame with zero lag.
    if (immediate && typeof canvas.perception.applyRenderFlags === "function") {
        canvas.perception.applyRenderFlags();
    }
}
/* ─── Door Lifecycle & Animation Tracking ─── */
function getOrCreateRecord(doc, wall) {
    let rec = _records.get(doc.id);
    if (!rec) {
        rec = {
            id: doc.id,
            doc,
            wall: wall ?? doc.object ?? null,
            edgeIds: [],
            lightEdgeIds: [],
            moveEdgeId: null,
            segs: [],
            levels: new Set(),
            suppressedBase: new Map(),
            bounds: null,
            animating: false,
            targetOpen: Boolean(doc.isOpen),
            animGen: 0,
            pendingMeshes: new Set(),
            animStartMs: 0,
            animDurationMs: 750,
            peekPassable: null,
            lastSnowProgress: Boolean(doc.isOpen) ? 1 : 0,
            lastSig: ""
        };
        _records.set(doc.id, rec);
    }
    else {
        rec.doc = doc;
        if (wall)
            rec.wall = wall;
        else if (doc.object)
            rec.wall = doc.object;
    }
    return rec;
}
function attachTicker() {
    if (_tickerAttached || !canvas?.app?.ticker)
        return;
    // CanvasAnimation runs at PIXI.UPDATE_PRIORITY.LOW + 1 (-24); app.render runs at LOW (-25).
    // Running at LOW + 0.5 guarantees all DoorMesh leaves have updated their _animatedPosition
    // for this frame right before we recompute edges and flush perception before rendering.
    const priority = (PIXI.UPDATE_PRIORITY?.LOW ?? -25) + 0.5;
    canvas.app.ticker.add(onTickerFrame, undefined, priority);
    _tickerAttached = true;
}
function detachTicker() {
    if (!_tickerAttached)
        return;
    try {
        canvas?.app?.ticker?.remove(onTickerFrame);
    }
    catch { }
    _tickerAttached = false;
}
function beginDoorAnimation(doc, wall, mesh, targetOpen) {
    if (!_enabled || !doc?.id || wall?.isPreview)
        return;
    if (!isAnimatedDoor(doc) || !hasAnyRestriction(doc))
        return;
    const rec = getOrCreateRecord(doc, wall);
    const levels = getWallLevels(doc);
    if (!levels.length)
        return;
    // Start a new animation generation if not animating or direction changed
    if (!rec.animating || rec.targetOpen !== targetOpen) {
        if (!rec.animating) {
            const peekStart = _peekBridge?.getProgress ? _peekBridge.getProgress(doc) : null;
            rec.lastSnowProgress = peekStart !== null && peekStart !== undefined
                ? Math.max(0, Math.min(1, peekStart))
                : (targetOpen ? 0 : 1);
        }
        rec.animGen++;
        rec.pendingMeshes.clear();
        rec.animStartMs = simNowMs();
        rec.animDurationMs = Number(doc.animation?.duration) || 750;
    }
    rec.animating = true;
    rec.targetOpen = targetOpen;
    if (mesh)
        rec.pendingMeshes.add(mesh);
    // If closing, immediately suppress the vanilla closed base edge (which Foundry creates synchronously)
    // so light doesn't snap shut before the door swings closed.
    if (!targetOpen) {
        suppressBaseEdges(doc, rec, levels);
    }
    else {
        // Opening: Foundry already set base edge to NONE; drop any stale closing suppression
        rec.suppressedBase.clear();
    }
    // Immediately sync leaf & light-curtain edges to current pose so frame 0 has zero flash (move stays unblocked while swinging)
    const sepLight = usesSeparateLightCurtain(doc);
    const segs = computeLiveSegments(doc, rec.wall, rec);
    const lightSegs = sepLight ? computeLightCurtainSegments(doc, rec.wall, rec) : [];
    const nextBounds = computeSegmentsBounds(segs, doc);
    const dirty = unionBounds(rec.bounds, nextBounds);
    applyLeafSegments(doc, rec, levels, segs, false, sepLight, lightSegs);
    rec.bounds = nextBounds;
    _animatingIds.add(rec.id);
    attachTicker();
    // Ensure perception uses the current pose on the upcoming render
    if (dirty) {
        refreshAffectedPerception(levels, dirty, doc, { includeSounds: false, immediate: false });
    }
}
function finalizeDoorAnimation(rec) {
    rec.animating = false;
    rec.pendingMeshes.clear();
    _animatingIds.delete(rec.id);
    const doc = rec.doc;
    if (doc) {
        const finalP = doc.isOpen ? 1 : 0;
        if (Math.abs(finalP - rec.lastSnowProgress) >= 0.02) {
            globalThis.showstopper?.bloodSdk?.notifyDoorProgress?.(doc, rec.lastSnowProgress, finalP, { live: true, settled: true });
            rec.lastSnowProgress = finalP;
        }
    }
    const levels = getWallLevels(doc);
    const prevBounds = rec.bounds;
    if (!_enabled || !doc || !isAnimatedDoor(doc) || !hasAnyRestriction(doc)) {
        removeLeafEdges(rec);
        restoreBaseEdges(rec, !doc?.isOpen);
        rec.bounds = null;
        rec.lastSig = "";
        _records.delete(rec.id);
        if (prevBounds) {
            refreshAffectedPerception(levels, prevBounds, doc, { includeSounds: true, immediate: false });
        }
        if (!_animatingIds.size)
            detachTicker();
        return;
    }
    if (doc.isOpen) {
        rec.suppressedBase.clear();
        const sepLight = usesSeparateLightCurtain(doc);
        const segs = computeLiveSegments(doc, rec.wall, rec);
        const lightSegs = sepLight ? computeLightCurtainSegments(doc, rec.wall, rec) : [];
        const nextBounds = computeSegmentsBounds(segs, doc);
        applyLeafSegments(doc, rec, levels, segs, true, sepLight, lightSegs);
        rec.bounds = nextBounds;
        if (!rec.edgeIds.length && !rec.lightEdgeIds.length) {
            // Vertical door fully open or no open-leaf collision needed at rest
            _records.delete(rec.id);
        }
        if ((doc.move ?? CONST.EDGE_SENSE_TYPES.NONE) !== CONST.EDGE_SENSE_TYPES.NONE && levels.some(l => l?.isView)) {
            canvas.tokens?.recalculatePlannedMovementPaths?.();
        }
        refreshAffectedPerception(levels, unionBounds(prevBounds, nextBounds), doc, {
            includeSounds: true,
            immediate: true
        });
    }
    else {
        // Fully closed: remove moving leaf edges and restore the native full-restriction wall edge
        removeLeafEdges(rec);
        restoreBaseEdges(rec, true);
        const closedBounds = computeSegmentsBounds([], doc);
        rec.bounds = null;
        rec.lastSig = "";
        _records.delete(rec.id);
        if ((doc.move ?? CONST.EDGE_SENSE_TYPES.NONE) !== CONST.EDGE_SENSE_TYPES.NONE && levels.some(l => l?.isView)) {
            canvas.tokens?.recalculatePlannedMovementPaths?.();
        }
        refreshAffectedPerception(levels, unionBounds(prevBounds, closedBounds), doc, {
            includeSounds: true,
            immediate: true
        });
    }
    if (!_animatingIds.size)
        detachTicker();
}
function onMeshAnimationSettled(mesh, gen) {
    const wallId = mesh?.object?.id;
    if (!wallId)
        return;
    const rec = _records.get(wallId);
    if (!rec || !rec.animating || rec.animGen !== gen)
        return;
    rec.pendingMeshes.delete(mesh);
    if (rec.pendingMeshes.size === 0) {
        finalizeDoorAnimation(rec);
    }
}
function onTickerFrame() {
    if (!_animatingIds.size || !canvas?.ready) {
        detachTicker();
        return;
    }
    // Batch perception across all currently animating doors on the same frame
    const affectedLevels = new Set();
    let batchBounds = null;
    let anyLight = false;
    let anySight = false;
    const NONE = CONST.EDGE_SENSE_TYPES.NONE;
    for (const id of [..._animatingIds]) {
        const rec = _records.get(id);
        if (!rec || !rec.animating) {
            _animatingIds.delete(id);
            continue;
        }
        const doc = rec.doc;
        const levels = getWallLevels(doc);
        if (!levels.length)
            continue;
        // Keep base edge suppressed while closing in case something re-initialized it mid-animation
        if (!rec.targetOpen) {
            suppressBaseEdges(doc, rec, levels);
        }
        const sepLight = usesSeparateLightCurtain(doc);
        const segs = computeLiveSegments(doc, rec.wall, rec);
        const lightSegs = sepLight ? computeLightCurtainSegments(doc, rec.wall, rec) : [];
        const sig = computeDoorSignature(segs, lightSegs, false, sepLight);
        if (sig === rec.lastSig)
            continue;
        const prevBounds = rec.bounds;
        const nextBounds = computeSegmentsBounds(segs, doc);
        applyLeafSegments(doc, rec, levels, segs, false, sepLight, lightSegs);
        rec.bounds = nextBounds;
        const animP = getVerticalProgress(rec.wall, rec);
        const curSnowP = rec.targetOpen ? animP : (1 - animP);
        if (Math.abs(curSnowP - rec.lastSnowProgress) >= 0.14) {
            globalThis.showstopper?.bloodSdk?.notifyDoorProgress?.(doc, rec.lastSnowProgress, curSnowP, { live: true, settled: false });
            rec.lastSnowProgress = curSnowP;
        }
        batchBounds = unionBounds(batchBounds, unionBounds(prevBounds, nextBounds));
        for (const lvl of levels)
            affectedLevels.add(lvl);
        if ((doc.light ?? NONE) !== NONE || (doc.darkness ?? doc.light ?? NONE) !== NONE)
            anyLight = true;
        if ((doc.sight ?? NONE) !== NONE)
            anySight = true;
    }
    if (batchBounds && affectedLevels.size) {
        refreshAffectedPerception(affectedLevels, batchBounds, {
            light: anyLight ? CONST.EDGE_SENSE_TYPES.NORMAL : NONE,
            darkness: anyLight ? CONST.EDGE_SENSE_TYPES.NORMAL : NONE,
            sight: anySight ? CONST.EDGE_SENSE_TYPES.NORMAL : NONE,
            sound: NONE
        }, { includeSounds: false, immediate: true });
    }
    if (!_animatingIds.size)
        detachTicker();
}
/**
 * Apply live edges for a partially opened ("peeked") animated door at `progress ∈ (0, 1)`.
 * Suppresses the closed base edge (keeping or clearing doorway movement depending on the
 * passable threshold) and refreshes affected lighting/vision synchronously in the same frame.
 */
export function syncDoorPeek(doc, wall, progress, { immediate = true, includeSounds = false } = {}) {
    if (!_enabled || !doc?.id || wall?.isPreview || doc.object?.isPreview)
        return;
    if (!isAnimatedDoor(doc) || !hasAnyRestriction(doc))
        return;
    if (!(progress > 0.005 && progress < 0.995)) {
        clearDoorPeek(doc, wall, { immediate, triggerPerception: true });
        return;
    }
    const levels = getWallLevels(doc);
    if (!levels.length)
        return;
    const rec = getOrCreateRecord(doc, wall);
    rec.animating = false;
    rec.pendingMeshes.clear();
    _animatingIds.delete(rec.id);
    const passable = progress >= getDoorOpenThreshold(doc);
    const prevPassable = rec.peekPassable;
    rec.peekPassable = passable;
    // Suppress native closed edge (preserving move while narrow; releasing move once passable)
    if (!doc.isOpen) {
        suppressBaseEdges(doc, rec, levels, !passable);
    }
    else {
        rec.suppressedBase.clear();
    }
    // If the door is formally OPEN (ds === 1) and being closed slowly below passable threshold,
    // place a move-only barrier across the doorway so tokens cannot squeeze through a narrow crack.
    const doorwayMoveBlock = !passable && Boolean(doc.isOpen)
        && (doc.move ?? CONST.EDGE_SENSE_TYPES.NONE) !== CONST.EDGE_SENSE_TYPES.NONE;
    const sepLight = usesSeparateLightCurtain(doc);
    const segs = computeLiveSegments(doc, rec.wall, rec, progress);
    const lightSegs = sepLight ? computeLightCurtainSegments(doc, rec.wall, rec, progress) : [];
    const sig = computeDoorSignature(segs, lightSegs, passable, sepLight, doorwayMoveBlock);
    const passableChanged = prevPassable !== null && prevPassable !== passable;
    if (sig === rec.lastSig && !passableChanged && rec.levels.size === levels.length && levels.every(l => rec.levels.has(l))) {
        return;
    }
    const prevBounds = rec.bounds;
    const nextBounds = computeSegmentsBounds(segs, doc);
    applyLeafSegments(doc, rec, levels, segs, passable, sepLight, lightSegs, doorwayMoveBlock);
    rec.bounds = nextBounds;
    if (passableChanged && (doc.move ?? CONST.EDGE_SENSE_TYPES.NONE) !== CONST.EDGE_SENSE_TYPES.NONE && levels.some(l => l?.isView)) {
        canvas.tokens?.recalculatePlannedMovementPaths?.();
    }
    refreshAffectedPerception(levels, unionBounds(prevBounds, nextBounds), doc, {
        includeSounds,
        immediate
    });
}
export function clearDoorPeek(doc, wall, { immediate = false, triggerPerception = true } = {}) {
    if (!doc?.id)
        return;
    const rec = _records.get(doc.id);
    if (rec)
        rec.peekPassable = null;
    syncDoorStatic(doc, wall ?? doc.object, { triggerPerception });
    if (immediate && typeof canvas?.perception?.applyRenderFlags === "function") {
        canvas.perception.applyRenderFlags();
    }
}
/**
 * Synchronize a single wall document in static (non-animating) state.
 */
function syncDoorStatic(doc, wall, { triggerPerception = false, deleted = false } = {}) {
    if (!doc?.id || wall?.isPreview || doc.object?.isPreview)
        return;
    const existing = _records.get(doc.id);
    // If this door is currently mid-animation and wasn't deleted, keep animation ownership
    if (!deleted && existing?.animating && _enabled && isAnimatedDoor(doc) && hasAnyRestriction(doc)) {
        existing.doc = doc;
        if (wall)
            existing.wall = wall;
        const levels = getWallLevels(doc);
        if (!existing.targetOpen) {
            suppressBaseEdges(doc, existing, levels, true);
        }
        else {
            existing.suppressedBase.clear();
        }
        const sepLight = usesSeparateLightCurtain(doc);
        const segs = computeLiveSegments(doc, existing.wall, existing);
        const lightSegs = sepLight ? computeLightCurtainSegments(doc, existing.wall, existing) : [];
        const nextBounds = computeSegmentsBounds(segs, doc);
        applyLeafSegments(doc, existing, levels, segs, false, sepLight, lightSegs, false);
        existing.bounds = nextBounds;
        return;
    }
    // Partially opened ("peeked") door at rest -> maintain live peek edges even when ds === CLOSED
    const peekProgress = (!deleted && _enabled && isAnimatedDoor(doc) && hasAnyRestriction(doc))
        ? resolvePeekProgress(doc)
        : null;
    if (peekProgress !== null) {
        const levels = getWallLevels(doc);
        if (!levels.length)
            return;
        const rec = getOrCreateRecord(doc, wall);
        const passable = peekProgress >= getDoorOpenThreshold(doc);
        rec.peekPassable = passable;
        if (!doc.isOpen) {
            suppressBaseEdges(doc, rec, levels, !passable);
        }
        else {
            rec.suppressedBase.clear();
        }
        const doorwayMoveBlock = !passable && Boolean(doc.isOpen)
            && (doc.move ?? CONST.EDGE_SENSE_TYPES.NONE) !== CONST.EDGE_SENSE_TYPES.NONE;
        const sepLight = usesSeparateLightCurtain(doc);
        const segs = computeLiveSegments(doc, rec.wall, rec, peekProgress);
        const lightSegs = sepLight ? computeLightCurtainSegments(doc, rec.wall, rec, peekProgress) : [];
        const sig = computeDoorSignature(segs, lightSegs, passable, sepLight, doorwayMoveBlock);
        if (sig === rec.lastSig && rec.levels.size === levels.length && levels.every(l => rec.levels.has(l))) {
            return;
        }
        const prevBounds = rec.bounds;
        const nextBounds = computeSegmentsBounds(segs, doc);
        applyLeafSegments(doc, rec, levels, segs, passable, sepLight, lightSegs, doorwayMoveBlock);
        rec.bounds = nextBounds;
        if (triggerPerception) {
            if ((doc.move ?? CONST.EDGE_SENSE_TYPES.NONE) !== CONST.EDGE_SENSE_TYPES.NONE && levels.some(l => l?.isView)) {
                canvas.tokens?.recalculatePlannedMovementPaths?.();
            }
            refreshAffectedPerception(levels, unionBounds(prevBounds, nextBounds), doc, {
                includeSounds: true,
                immediate: false
            });
        }
        return;
    }
    // Disabled, deleted, closed, or not an animated door -> clean up any leaf edges
    if (deleted || !_enabled || !doc.isOpen || !isAnimatedDoor(doc) || !hasAnyRestriction(doc)) {
        if (!existing)
            return;
        const prevLevels = [...existing.levels];
        const prevBounds = existing.bounds;
        existing.animating = false;
        existing.peekPassable = null;
        existing.pendingMeshes.clear();
        _animatingIds.delete(existing.id);
        removeLeafEdges(existing);
        restoreBaseEdges(existing, !deleted && !doc.isOpen);
        _records.delete(existing.id);
        if (!_animatingIds.size)
            detachTicker();
        if (triggerPerception && prevLevels.length) {
            if ((doc.move ?? CONST.EDGE_SENSE_TYPES.NONE) !== CONST.EDGE_SENSE_TYPES.NONE && prevLevels.some(l => l?.isView)) {
                canvas.tokens?.recalculatePlannedMovementPaths?.();
            }
            refreshAffectedPerception(prevLevels, prevBounds, doc, { includeSounds: true, immediate: false });
        }
        return;
    }
    // Open animated door at rest -> place static open leaf edges (sight/sound/move always; leaf light shadows optional)
    const levels = getWallLevels(doc);
    if (!levels.length)
        return;
    const rec = getOrCreateRecord(doc, wall);
    rec.peekPassable = null;
    rec.suppressedBase.clear();
    const sepLight = usesSeparateLightCurtain(doc);
    const segs = computeLiveSegments(doc, rec.wall, rec);
    const lightSegs = sepLight ? computeLightCurtainSegments(doc, rec.wall, rec) : [];
    const sig = computeDoorSignature(segs, lightSegs, true, sepLight, false);
    if (!segs.length && !lightSegs.length) {
        const prevBounds = rec.bounds;
        removeLeafEdges(rec);
        _records.delete(rec.id);
        if (triggerPerception && prevBounds) {
            refreshAffectedPerception(levels, prevBounds, doc, { includeSounds: true, immediate: false });
        }
        return;
    }
    if (sig === rec.lastSig && rec.levels.size === levels.length && levels.every(l => rec.levels.has(l))) {
        return;
    }
    const prevBounds = rec.bounds;
    const nextBounds = computeSegmentsBounds(segs, doc);
    applyLeafSegments(doc, rec, levels, segs, true, sepLight, lightSegs);
    rec.bounds = nextBounds;
    if (!rec.edgeIds.length && !rec.lightEdgeIds.length) {
        _records.delete(rec.id);
    }
    if (triggerPerception) {
        if ((doc.move ?? CONST.EDGE_SENSE_TYPES.NONE) !== CONST.EDGE_SENSE_TYPES.NONE && levels.some(l => l?.isView)) {
            canvas.tokens?.recalculatePlannedMovementPaths?.();
        }
        refreshAffectedPerception(levels, unionBounds(prevBounds, nextBounds), doc, {
            includeSounds: true,
            immediate: false
        });
    }
}
function syncSceneDoors(scene, { triggerPerception = false } = {}) {
    const targetScene = scene ?? canvas?.scene;
    if (!targetScene?.initializedEdges)
        return;
    // 1) All standard WallDocuments in scene.walls
    if (targetScene.walls) {
        for (const doc of targetScene.walls) {
            if (isAnimatedDoor(doc) || _records.has(doc.id)) {
                syncDoorStatic(doc, doc.object, { triggerPerception: false });
            }
        }
    }
    // 2) Mounted Wall placeables not in scene.walls (e.g., Boundless virtual doors)
    if (targetScene === canvas?.scene && canvas?.walls?.placeables) {
        for (const wall of canvas.walls.placeables) {
            const doc = wall?.document;
            if (!doc?.id || targetScene.walls?.has(doc.id))
                continue;
            if (isAnimatedDoor(doc) || _records.has(doc.id)) {
                syncDoorStatic(doc, wall, { triggerPerception: false });
            }
        }
    }
    if (triggerPerception && canvas?.ready) {
        canvas.perception.update({
            initializeLighting: true,
            initializeVision: true,
            initializeSounds: true
        });
    }
}
function clearAllDoors({ triggerPerception = false } = {}) {
    detachTicker();
    _animatingIds.clear();
    for (const rec of _records.values()) {
        rec.animating = false;
        rec.pendingMeshes.clear();
        removeLeafEdges(rec);
        restoreBaseEdges(rec, !rec.doc?.isOpen);
    }
    _records.clear();
    if (triggerPerception && canvas?.ready) {
        canvas.perception.update({
            initializeLighting: true,
            initializeVision: true,
            initializeSounds: true
        });
    }
}
/* ─── DoorControl Visibility Over Open Leaves ─── */
/**
 * When an open animated door leaf blocks sight to the original wall midpoint,
 * keep DoorControl visible as long as the viewer can see any part of the open door leaf itself
 * (so a token standing behind/beside an open door can always close it).
 */
function testOpenLeavesVisibility(doorControl) {
    if (!_enabled || !canvas?.visibility?.tokenVision)
        return false;
    const wall = doorControl?.wall;
    const doc = wall?.document;
    if (!doc?.id)
        return false;
    if (doc.door === CONST.WALL_DOOR_TYPES.SECRET && !game.user?.isGM)
        return false;
    const rec = _records.get(doc.id);
    const segs = rec?.segs?.length
        ? rec.segs
        : (doc.isOpen && isAnimatedDoor(doc) ? computeAnalyticalOpenSegments(doc) : null);
    if (!segs?.length)
        return false;
    const points = [];
    for (const s of segs) {
        const dx = s.bx - s.ax;
        const dy = s.by - s.ay;
        const len = Math.hypot(dx, dy);
        if (len < 0.5)
            continue;
        const nx = (-dy / len) * 3;
        const ny = (dx / len) * 3;
        // Sample near hinge, middle, and handle/tip on both sides of the leaf
        for (const t of [0.2, 0.5, 0.85]) {
            const px = s.ax + dx * t;
            const py = s.ay + dy * t;
            points.push({ x: px + nx, y: py + ny }, { x: px - nx, y: py - ny });
        }
    }
    if (!points.length)
        return false;
    return Boolean(canvas.visibility.testVisibility(points, { object: doorControl, tolerance: 0 }));
}
/* ─── Prototype Patching ─── */
function installPatches() {
    if (_patched)
        return;
    _patched = true;
    const hasLibWrapper = typeof libWrapper !== "undefined" && Boolean(game.modules?.get("lib-wrapper")?.active);
    // 1) WallDocument#initializeEdge — keep leaf edges in sync whenever Foundry rebuilds a wall edge
    const WallDocCls = foundry.documents?.WallDocument;
    if (WallDocCls?.prototype?.initializeEdge) {
        const wrapInitEdge = function (wrapped, options) {
            const res = wrapped.call(this, options);
            if (this?.id && (isAnimatedDoor(this) || _records.has(this.id))) {
                syncDoorStatic(this, this.object, {
                    triggerPerception: false,
                    deleted: Boolean(options?.deleted)
                });
            }
            return res;
        };
        if (hasLibWrapper) {
            libWrapper.register(MODULE_ID, "foundry.documents.WallDocument.prototype.initializeEdge", wrapInitEdge, "WRAPPER");
        }
        else if (!WallDocCls.prototype.initializeEdge.__showstopperDoorLighting) {
            const orig = WallDocCls.prototype.initializeEdge;
            const patched = function (options) {
                return wrapInitEdge.call(this, orig, options);
            };
            patched.__showstopperDoorLighting = true;
            WallDocCls.prototype.initializeEdge = patched;
        }
    }
    // 2) DoorMesh#initialize & DoorMesh#animate — exact live synchronization with door animations
    const DoorMeshCls = foundry.canvas?.containers?.DoorMesh;
    if (DoorMeshCls?.prototype) {
        const wrapMeshInit = function (wrapped, animation) {
            const res = wrapped.call(this, animation);
            const wall = this.object;
            const doc = wall?.document;
            if (_enabled && doc?.id && !wall?.isPreview && isAnimatedDoor(doc)) {
                _peekBridge?.onMeshInit?.(doc, wall, this);
                if (doc.isOpen || resolvePeekProgress(doc) !== null) {
                    syncDoorStatic(doc, wall, { triggerPerception: Boolean(canvas?.ready) });
                }
            }
            return res;
        };
        const wrapMeshAnimate = function (wrapped, open) {
            const wall = this.object;
            const doc = wall?.document;
            const targetOpen = Boolean(open ?? wall?.isOpen);
            let gen = -1;
            if (doc?.id && !wall?.isPreview && isAnimatedDoor(doc)) {
                if (_peekBridge?.shouldSuppressAnimate?.(doc, wall, this, targetOpen)) {
                    return Promise.resolve(false);
                }
                _peekBridge?.onMeshAnimate?.(doc, wall, this, targetOpen);
            }
            if (_enabled && doc?.id && !wall?.isPreview && isAnimatedDoor(doc) && hasAnyRestriction(doc)) {
                beginDoorAnimation(doc, wall, this, targetOpen);
                gen = _records.get(doc.id)?.animGen ?? -1;
            }
            const promise = wrapped.call(this, open);
            if (gen !== -1 && promise && typeof promise.finally === "function") {
                promise.finally(() => onMeshAnimationSettled(this, gen));
            }
            if (doc?.id && !wall?.isPreview && isAnimatedDoor(doc) && promise && typeof promise.then === "function") {
                promise.then((completed) => {
                    if (completed === false) {
                        _peekBridge?.onAnimateSkipped?.(doc, wall, this, targetOpen);
                    }
                }).catch(() => { });
            }
            return promise;
        };
        if (hasLibWrapper) {
            libWrapper.register(MODULE_ID, "foundry.canvas.containers.DoorMesh.prototype.initialize", wrapMeshInit, "WRAPPER");
            libWrapper.register(MODULE_ID, "foundry.canvas.containers.DoorMesh.prototype.animate", wrapMeshAnimate, "MIXED");
        }
        else {
            if (DoorMeshCls.prototype.initialize && !DoorMeshCls.prototype.initialize.__showstopperDoorLighting) {
                const origInit = DoorMeshCls.prototype.initialize;
                const patchedInit = function (animation) {
                    return wrapMeshInit.call(this, origInit, animation);
                };
                patchedInit.__showstopperDoorLighting = true;
                DoorMeshCls.prototype.initialize = patchedInit;
            }
            if (DoorMeshCls.prototype.animate && !DoorMeshCls.prototype.animate.__showstopperDoorLighting) {
                const origAnim = DoorMeshCls.prototype.animate;
                const patchedAnim = function (open) {
                    return wrapMeshAnimate.call(this, origAnim, open);
                };
                patchedAnim.__showstopperDoorLighting = true;
                DoorMeshCls.prototype.animate = patchedAnim;
            }
        }
    }
    // 3) DoorControl#isVisible — keep open door icon clickable whenever any open leaf is visible
    const DoorControlCls = foundry.canvas?.containers?.DoorControl;
    if (DoorControlCls?.prototype) {
        const wrapIsVisible = function (wrapped) {
            if (wrapped.call(this))
                return true;
            return testOpenLeavesVisibility(this);
        };
        if (hasLibWrapper) {
            libWrapper.register(MODULE_ID, "foundry.canvas.containers.DoorControl.prototype.isVisible", wrapIsVisible, "WRAPPER");
        }
        else {
            const desc = Object.getOwnPropertyDescriptor(DoorControlCls.prototype, "isVisible");
            if (desc?.get && !desc.get.__showstopperDoorLighting) {
                const origGet = desc.get;
                const patchedGet = function () {
                    return wrapIsVisible.call(this, origGet);
                };
                patchedGet.__showstopperDoorLighting = true;
                Object.defineProperty(DoorControlCls.prototype, "isVisible", {
                    ...desc,
                    get: patchedGet
                });
            }
        }
    }
}
/* ─── Hooks & Public API ─── */
function clearDoorAt(levelId, ax, ay, bx, by) {
    const eps = 1.5;
    const matchPt = (px, py, qx, qy) => Math.abs(px - qx) <= eps && Math.abs(py - qy) <= eps;
    const matchSeg = (c) => Array.isArray(c) && c.length >= 4 && ((matchPt(c[0], c[1], ax, ay) && matchPt(c[2], c[3], bx, by)) ||
        (matchPt(c[0], c[1], bx, by) && matchPt(c[2], c[3], ax, ay)));
    let removed = false;
    for (const [id, rec] of [..._records.entries()]) {
        if (rec.animating)
            continue;
        const recHasLvl = !levelId || [...rec.levels].some(l => l?.id === levelId)
            || (!rec.doc?.levels?.size || rec.doc.levels.has(levelId));
        if (recHasLvl && matchSeg(rec.doc?.c)) {
            removeLeafEdges(rec);
            rec.suppressedBase.clear();
            rec.bounds = null;
            rec.lastSig = "";
            _records.delete(id);
            removed = true;
        }
    }
    // Sweep orphaned ss-door.* edges on the target level whose hinge matches either door endpoint
    const targetLvl = (levelId && canvas?.scene?.levels?.get?.(levelId)) || canvas?.level;
    if (targetLvl?.edges) {
        for (const [eid, edge] of [...targetLvl.edges.entries()]) {
            if (!eid?.startsWith?.(EDGE_PREFIX))
                continue;
            const a = edge?.a;
            const b = edge?.b;
            if (!a || !b)
                continue;
            if (matchPt(a.x, a.y, ax, ay) || matchPt(a.x, a.y, bx, by) ||
                matchPt(b.x, b.y, ax, ay) || matchPt(b.x, b.y, bx, by)) {
                targetLvl.edges.delete(eid);
                removed = true;
            }
        }
    }
    return removed;
}
Hooks.once("init", () => {
    game.settings.register(MODULE_ID, `${SK}.enabled`, {
        name: "showstopper.DoorLighting.Enabled.Name",
        hint: "showstopper.DoorLighting.Enabled.Hint",
        scope: "world",
        config: false,
        type: Boolean,
        default: DEFAULTS.enabled,
        onChange: () => {
            syncCache();
            _peekBridge?.onLightingToggle?.(_enabled);
            if (_enabled) {
                syncSceneDoors(canvas?.scene, { triggerPerception: true });
            }
            else {
                clearAllDoors({ triggerPerception: true });
            }
        }
    });
    game.settings.register(MODULE_ID, `${SK}.blockOpenLeaves`, {
        name: "showstopper.DoorLighting.BlockOpenLeaves.Name",
        hint: "showstopper.DoorLighting.BlockOpenLeaves.Hint",
        scope: "world",
        config: false,
        type: Boolean,
        default: DEFAULTS.blockOpenLeaves,
        onChange: () => {
            syncCache();
            if (_enabled) {
                syncSceneDoors(canvas?.scene, { triggerPerception: true });
            }
        }
    });
    syncCache();
    installPatches();
    registerAPI("doorLighting", {
        isEnabled: () => _enabled,
        async setEnabled(value) {
            await game.settings.set(MODULE_ID, `${SK}.enabled`, Boolean(value));
        },
        isBlockOpenLeaves: () => _blockOpenLeaves,
        async setBlockOpenLeaves(value) {
            await game.settings.set(MODULE_ID, `${SK}.blockOpenLeaves`, Boolean(value));
        },
        syncAll: () => syncSceneDoors(canvas?.scene, { triggerPerception: true }),
        syncDoor: (doc) => syncDoorStatic(doc, doc?.object, { triggerPerception: true }),
        clearDoorAt
    });
});
Hooks.on("initializeEdges", (scene) => {
    if (!_enabled)
        return;
    syncSceneDoors(scene, { triggerPerception: false });
});
Hooks.on("canvasReady", () => {
    if (!_enabled)
        return;
    syncSceneDoors(canvas?.scene, { triggerPerception: false });
});
// WallDocument#_onUpdate does NOT call initializeEdge when only `animation` changes — handle it here
Hooks.on("updateWall", (doc, changed) => {
    if (!doc?.id)
        return;
    if ("animation" in changed) {
        syncDoorStatic(doc, doc.object, { triggerPerception: true });
    }
});
Hooks.on("deleteWall", (doc) => {
    if (!doc?.id)
        return;
    syncDoorStatic(doc, doc.object, { triggerPerception: true, deleted: true });
});
Hooks.on("canvasTearDown", () => {
    detachTicker();
    _animatingIds.clear();
    _records.clear();
});
