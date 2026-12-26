import { registerAPI } from "../core/runtime.mjs";
import { nowWallMs } from "../core/math-utils.mjs";
import { simNowMs } from "../core/time-dilation.mjs";
import { registerBaseLightUniformsHook } from "../core/light-uniforms-hook.mjs";
import { registerCanvasAnimationMiddleware } from "../core/canvas-animation-hook.mjs";
import { registerLightingShaderUniformsHook, registerLightingShaderCreateHook } from "../core/lighting-shader-hook.mjs";
/* ─── Configuration & State ─── */
const MODULE_ID = "showstopper";
const SK = "doorLighting";
const EDGE_PREFIX = "ss-door.";
const DEFAULTS = {
    enabled: true,
    blockOpenLeaves: false
};
// Vertical doors (ascend / descend) modulate light via AdaptiveLightingShader
// and smoothly vary sight depth behind the doorway via per-observer barriers.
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
let _verticalShaderPatched = false;
let _tickerAttached = false;
let _edgesInitVersion = 0;
// Throttle heavy perception rebuilds (initializeVision / initializeLighting / applyRenderFlags)
// inside the 60+ FPS animation ticker to ~25 Hz (40 ms real wall-clock) with a guaranteed
// immediate final flush in `finalizeDoorAnimation`.
const TICKER_PERCEPTION_INTERVAL_MS = 40;
const LIGHT_LAYER_KEYS = ["illumination", "coloration", "background"];
const LEAF_SAMPLE_TS = [0.15, 0.5, 0.85];
let _lastTickPerceptionMs = 0;
let _pendingTickBounds = null;
const _pendingTickLevels = new Set();
let _pendingTickLight = false;
let _pendingTickSight = false;
const _records = new Map();
const _animatingIds = new Set();
const _verticalFades = new Map();
const _touchedLightSources = new Set();
// Reusable scratch collections for hot loops (zero per-frame Set/Array churn)
const _activeFadeLightsScratch = new Set();
const _tickAnimatingIdsScratch = [];
const _refreshLevelIdsScratch = new Set();
const _animatedLightsScratch = [];
const _vDoorCreatedScratch = [];
const _doorVisBoundsScratch = { minX: 0, minY: 0, maxX: 0, maxY: 0 };
const _doorVisPointsScratch = [];
const _doorVisPointPool = Array.from({ length: 12 }, () => ({ x: 0, y: 0 }));
const VERTICAL_DOOR_FALLOFF_GLSL = `
    if ( !globalLight && (ssVDoorP.x > 0.0001) ) {
      vec2 ssVPos = vUvs * 2.0 - 1.0;
      // Slot 0
      {
        vec2 ssA = ssVDoor0.xy;
        vec2 ssD = ssVDoor0.zw - ssA;
        float ssDen = ssVPos.x * ssD.y - ssVPos.y * ssD.x;
        if ( abs(ssDen) > 1e-5 ) {
          float ssT = (ssA.x * ssD.y - ssA.y * ssD.x) / ssDen;
          float ssU = (ssA.x * ssVPos.y - ssA.y * ssVPos.x) / ssDen;
          if ( ssT > 0.0 && ssT < 1.0 && ssU >= -0.004 && ssU <= 1.004 ) {
            float ssOp = clamp(ssVDoorP.x - 1.0, 0.0, 1.0);
            float ssBeyond = (1.0 - ssT) * dist;
            float ssEase = ssOp * ssOp * (3.0 - 2.0 * ssOp);
            float ssFac;
            if ( ssVDoorMode.x > 0.5 ) {
              float ssReach = mix(0.10, 1.45, ssOp);
              float ssWave = 1.0 - smoothstep(ssReach * 0.22, ssReach, ssBeyond);
              ssFac = mix(ssEase * mix(0.32, 1.0, ssWave), 1.0, smoothstep(0.88, 1.0, ssOp));
            } else {
              float ssReach = mix(0.03, 1.45, ssOp);
              float ssWave = 1.0 - smoothstep(ssReach * 0.32, ssReach, ssBeyond);
              ssFac = mix(ssWave * smoothstep(0.0, 0.50, ssOp), 1.0, smoothstep(0.88, 1.0, ssOp));
            }
            depth *= ssFac;
          }
        }
      }
      // Slot 1
      if ( ssVDoorP.y > 0.0001 ) {
        vec2 ssA = ssVDoor1.xy;
        vec2 ssD = ssVDoor1.zw - ssA;
        float ssDen = ssVPos.x * ssD.y - ssVPos.y * ssD.x;
        if ( abs(ssDen) > 1e-5 ) {
          float ssT = (ssA.x * ssD.y - ssA.y * ssD.x) / ssDen;
          float ssU = (ssA.x * ssVPos.y - ssA.y * ssVPos.x) / ssDen;
          if ( ssT > 0.0 && ssT < 1.0 && ssU >= -0.004 && ssU <= 1.004 ) {
            float ssOp = clamp(ssVDoorP.y - 1.0, 0.0, 1.0);
            float ssBeyond = (1.0 - ssT) * dist;
            float ssEase = ssOp * ssOp * (3.0 - 2.0 * ssOp);
            float ssFac;
            if ( ssVDoorMode.y > 0.5 ) {
              float ssReach = mix(0.10, 1.45, ssOp);
              float ssWave = 1.0 - smoothstep(ssReach * 0.22, ssReach, ssBeyond);
              ssFac = mix(ssEase * mix(0.32, 1.0, ssWave), 1.0, smoothstep(0.88, 1.0, ssOp));
            } else {
              float ssReach = mix(0.03, 1.45, ssOp);
              float ssWave = 1.0 - smoothstep(ssReach * 0.32, ssReach, ssBeyond);
              ssFac = mix(ssWave * smoothstep(0.0, 0.50, ssOp), 1.0, smoothstep(0.88, 1.0, ssOp));
            }
            depth *= ssFac;
          }
        }
      }
    }
`;
function isVerticalLightDoor(doc) {
    if (!doc || !isAnimatedDoor(doc))
        return false;
    if (!isVerticalDoorType(resolveAnimType(doc.animation)))
        return false;
    const NONE = CONST.EDGE_SENSE_TYPES.NONE;
    return (doc.light ?? NONE) !== NONE || (doc.darkness ?? doc.light ?? NONE) !== NONE;
}
function isVerticalSightDoor(doc) {
    if (!doc || !isAnimatedDoor(doc))
        return false;
    if (!isVerticalDoorType(resolveAnimType(doc.animation)))
        return false;
    const NONE = CONST.EDGE_SENSE_TYPES.NONE;
    return (doc.sight ?? NONE) !== NONE;
}
function isVerticalVisualDoor(doc) {
    return isVerticalLightDoor(doc) || isVerticalSightDoor(doc);
}
/**
 * Inject per-observer virtual sight barriers behind partially open / animating vertical doors
 * so sight distance (LOS, Fog of War, token visibility) smoothly shrinks toward 0 as the door
 * closes and smoothly expands to full scene range as it opens.
 */
function injectVerticalSightBarriers(polygon) {
    if (!_enabled || !_verticalFades.size)
        return;
    if (polygon?.config?.type !== "sight")
        return;
    const origin = polygon.origin;
    if (!origin || !Number.isFinite(origin.x) || !Number.isFinite(origin.y))
        return;
    const EdgeCls = foundry.canvas?.geometry?.edges?.Edge;
    if (!EdgeCls)
        return;
    const levelId = polygon.level?.id;
    const maxR = Number(polygon.config?.radius) || canvas?.dimensions?.maxR || 4000;
    const grid = canvas?.dimensions?.size || 100;
    const NONE = CONST.EDGE_SENSE_TYPES.NONE;
    const BOTH = CONST.EDGE_DIRECTIONS.BOTH;
    const LEFT = CONST.EDGE_DIRECTIONS.LEFT;
    const RIGHT = CONST.EDGE_DIRECTIONS.RIGHT;
    const empApi = globalThis.game?.modules?.get?.("empyrea-api")?.api;
    const checkWallHeight = Boolean(empApi &&
        typeof empApi.getWallHeight === "function" &&
        typeof empApi.passesWall === "function" &&
        Number.isFinite(origin.elevation));
    for (const vf of _verticalFades.values()) {
        if (!vf.hasSight)
            continue;
        if (vf.openP <= 0.005 || vf.openP >= 0.995)
            continue;
        if (levelId && vf.levelIds.size && !vf.levelIds.has(levelId))
            continue;
        if (checkWallHeight) {
            const wh = empApi.getWallHeight(vf.doc);
            if (wh && empApi.passesWall(wh, origin.elevation, 0))
                continue;
        }
        const dx = vf.x1 - vf.x0;
        const dy = vf.y1 - vf.y0;
        const len = Math.hypot(dx, dy);
        if (len < 0.5)
            continue;
        const orient = foundry.utils.orient2dFast({ x: vf.x0, y: vf.y0 }, { x: vf.x1, y: vf.y1 }, origin);
        if (orient === 0)
            continue;
        const wallDir = vf.doc?.dir ?? BOTH;
        if (wallDir !== BOTH) {
            const side = orient < 0 ? LEFT : RIGHT;
            if (side !== wallDir)
                continue;
        }
        const invLen = 1 / len;
        let nx = -dy * invLen;
        let ny = dx * invLen;
        const signedPerp = (origin.x - vf.x0) * nx + (origin.y - vf.y0) * ny;
        const dPerp = Math.abs(signedPerp);
        if (dPerp < 2)
            continue;
        // Point normal N away from the observer (into the space behind the doorway)
        if (signedPerp > 0) {
            nx = -nx;
            ny = -ny;
        }
        // 2.5D perspective-inspired sight cone depth behind the vertical doorway:
        // forms a true circular arc centered on the observer's eyes (like a vision cone/sector)
        // whose radius shrinks smoothly back to the doorway as openP -> 0.
        const dRef = Math.max(grid * 2.2, Math.min(grid * 6.0, dPerp * 0.9 + grid * 1.4));
        const p = clampUnit(vf.openP);
        const ratio = (p * (0.45 + 0.55 * p)) / Math.max(0.03, Math.pow(1 - p, 1.25));
        const reach = dRef * ratio;
        // Closest point on the doorway segment to the observer -> baseline cone radius
        const projT = clampUnit(((origin.x - vf.x0) * dx + (origin.y - vf.y0) * dy) / (len * len));
        const nearX = vf.x0 + dx * projT;
        const nearY = vf.y0 + dy * projT;
        const dNearest = Math.hypot(nearX - origin.x, nearY - origin.y);
        const coneRadius = dNearest + reach;
        if (coneRadius >= maxR)
            continue;
        const pad = 0.75 * invLen;
        const ax = vf.x0 - dx * pad;
        const ay = vf.y0 - dy * pad;
        const bx = vf.x1 + dx * pad;
        const by = vf.y1 + dy * pad;
        const angA = Math.atan2(ay - origin.y, ax - origin.x);
        const angB = Math.atan2(by - origin.y, bx - origin.x);
        let deltaAng = angB - angA;
        while (deltaAng > Math.PI)
            deltaAng -= Math.PI * 2;
        while (deltaAng < -Math.PI)
            deltaAng += Math.PI * 2;
        const absAng = Math.abs(deltaAng);
        if (absAng < 1e-4)
            continue;
        // Adaptive arc tessellation so wide close-up cones stay silky smooth
        const segCount = reach < 6 ? 2 : Math.max(6, Math.min(18, Math.ceil(absAng / 0.08)));
        const sdx = bx - ax;
        const sdy = by - ay;
        const pts = [];
        for (let i = 0; i <= segCount; i++) {
            const ang = angA + deltaAng * (i / segCount);
            const ux = Math.cos(ang);
            const uy = Math.sin(ang);
            // Intersect ray (origin + r * u) with doorway line (a + s * sd) to clamp behind doorway
            const denom = ux * sdy - uy * sdx;
            let rDoor = dNearest;
            if (Math.abs(denom) > 1e-6) {
                const rHit = ((ax - origin.x) * sdy - (ay - origin.y) * sdx) / denom;
                if (Number.isFinite(rHit) && rHit > 0)
                    rDoor = rHit;
            }
            const rFinal = Math.min(maxR, Math.max(rDoor + 0.5, coneRadius));
            pts.push({
                x: Math.round(origin.x + ux * rFinal),
                y: Math.round(origin.y + uy * rFinal)
            });
        }
        const sightType = vf.doc?.sight ?? CONST.EDGE_SENSE_TYPES.NORMAL;
        _vDoorCreatedScratch.length = 0;
        for (let i = 0; i < pts.length - 1; i++) {
            const p0 = pts[i];
            const p1 = pts[i + 1];
            if (Math.hypot(p1.x - p0.x, p1.y - p0.y) < 1)
                continue;
            if (foundry.utils.orient2dFast(origin, p0, p1) === 0)
                continue;
            const vEdge = new EdgeCls(p0, p1, {
                id: `ss-vdoor-sight.${vf.doorId}.${i}`,
                object: vf.doc,
                type: "wall",
                direction: BOTH,
                light: NONE,
                darkness: NONE,
                sight: sightType,
                sound: NONE,
                move: NONE
            });
            for (const other of polygon.edges) {
                if (vEdge.bounds.overlaps(other.bounds)) {
                    vEdge.recordIntersections(other, levelId);
                }
            }
            _vDoorCreatedScratch.push(vEdge);
        }
        for (let i = 0; i < _vDoorCreatedScratch.length; i++) {
            polygon.edges.add(_vDoorCreatedScratch[i]);
        }
        _vDoorCreatedScratch.length = 0;
    }
}
function ensureVerticalDoorUniforms(shader) {
    const u = shader?.uniforms;
    if (!u)
        return null;
    let added = false;
    if (!u.ssVDoor0) {
        u.ssVDoor0 = new Float32Array(4);
        added = true;
    }
    if (!u.ssVDoor1) {
        u.ssVDoor1 = new Float32Array(4);
        added = true;
    }
    if (!u.ssVDoorP) {
        u.ssVDoorP = new Float32Array(2);
        added = true;
    }
    if (!u.ssVDoorMode) {
        u.ssVDoorMode = new Float32Array(2);
        added = true;
    }
    // If PIXI already compiled syncUniforms before these keys existed, force recompilation.
    if (added && shader.uniformGroup?.syncUniforms) {
        shader.uniformGroup.syncUniforms = {};
    }
    return u;
}
function applyVerticalDoorUniformsToShader(source, shader) {
    const u = ensureVerticalDoorUniforms(shader);
    if (!u)
        return;
    if (!_verticalFades.size || !source?.active || source.data?.walls === false) {
        u.ssVDoorP[0] = 0;
        u.ssVDoorP[1] = 0;
        return;
    }
    const r = Number(source.radius) || 0;
    if (!(r > 0) || !Number.isFinite(r)) {
        u.ssVDoorP[0] = 0;
        u.ssVDoorP[1] = 0;
        return;
    }
    const lx = Number(source.x) || 0;
    const ly = Number(source.y) || 0;
    const srcLvl = getSourceLevelId(source);
    const invR = 1 / r;
    const srcElev = Number(source.elevation ?? source.data?.elevation);
    const empApi = globalThis.game?.modules?.get?.("empyrea-api")?.api;
    const checkWallHeight = Boolean(empApi &&
        typeof empApi.getWallHeight === "function" &&
        typeof empApi.passesWall === "function" &&
        Number.isFinite(srcElev));
    let vf0 = null;
    let d0 = Infinity;
    let vf1 = null;
    let d1 = Infinity;
    for (const vf of _verticalFades.values()) {
        if (!vf.hasLight)
            continue;
        if (srcLvl && vf.levelIds.size && !vf.levelIds.has(srcLvl))
            continue;
        if (!circleIntersectsBounds(lx, ly, r, vf.bounds))
            continue;
        if (checkWallHeight) {
            const wh = empApi.getWallHeight(vf.doc);
            if (wh && empApi.passesWall(wh, srcElev, 0))
                continue;
        }
        const mx = (vf.x0 + vf.x1) * 0.5;
        const my = (vf.y0 + vf.y1) * 0.5;
        const distSq = (mx - lx) * (mx - lx) + (my - ly) * (my - ly);
        if (distSq < d0) {
            vf1 = vf0;
            d1 = d0;
            vf0 = vf;
            d0 = distSq;
        }
        else if (distSq < d1) {
            vf1 = vf;
            d1 = distSq;
        }
    }
    let slot = 0;
    if (vf0) {
        u.ssVDoor0[0] = (vf0.x0 - lx) * invR;
        u.ssVDoor0[1] = (vf0.y0 - ly) * invR;
        u.ssVDoor0[2] = (vf0.x1 - lx) * invR;
        u.ssVDoor0[3] = (vf0.y1 - ly) * invR;
        u.ssVDoorP[0] = 1.0 + Math.max(0, Math.min(1, vf0.openP));
        u.ssVDoorMode[0] = vf0.isDescend ? 1.0 : 0.0;
        slot = 1;
    }
    if (vf1) {
        u.ssVDoor1[0] = (vf1.x0 - lx) * invR;
        u.ssVDoor1[1] = (vf1.y0 - ly) * invR;
        u.ssVDoor1[2] = (vf1.x1 - lx) * invR;
        u.ssVDoor1[3] = (vf1.y1 - ly) * invR;
        u.ssVDoorP[1] = 1.0 + Math.max(0, Math.min(1, vf1.openP));
        u.ssVDoorMode[1] = vf1.isDescend ? 1.0 : 0.0;
        slot = 2;
    }
    for (let i = slot; i < 2; i++) {
        u.ssVDoorP[i] = 0;
        u.ssVDoorMode[i] = 0;
    }
}
function syncVerticalFadeOnLightSource(source) {
    if (!source?.layers)
        return;
    for (let i = 0; i < LIGHT_LAYER_KEYS.length; i++) {
        const shader = source.layers[LIGHT_LAYER_KEYS[i]]?.mesh?.shader;
        if (shader)
            applyVerticalDoorUniformsToShader(source, shader);
    }
}
function syncAllVerticalFadeUniforms() {
    if (!canvas?.ready || !canvas.effects?.lightSources)
        return;
    if (!_verticalFades.size) {
        if (_touchedLightSources.size) {
            for (const ls of _touchedLightSources) {
                syncVerticalFadeOnLightSource(ls);
            }
            _touchedLightSources.clear();
        }
        return;
    }
    _activeFadeLightsScratch.clear();
    for (const ls of canvas.effects.lightSources) {
        if (!ls?.active || ls.data?.walls === false)
            continue;
        const r = Number(ls.radius) || 0;
        if (!(r > 0) || !Number.isFinite(r))
            continue;
        let affected = false;
        const srcLvl = getSourceLevelId(ls);
        for (const vf of _verticalFades.values()) {
            if (!vf.hasLight)
                continue;
            if (srcLvl && vf.levelIds.size && !vf.levelIds.has(srcLvl))
                continue;
            if (circleIntersectsBounds(ls.x, ls.y, r, vf.bounds)) {
                affected = true;
                break;
            }
        }
        if (affected) {
            _activeFadeLightsScratch.add(ls);
            _touchedLightSources.add(ls);
            syncVerticalFadeOnLightSource(ls);
        }
    }
    // Clear uniforms on any light source no longer affected
    for (const ls of _touchedLightSources) {
        if (!_activeFadeLightsScratch.has(ls)) {
            syncVerticalFadeOnLightSource(ls);
            _touchedLightSources.delete(ls);
        }
    }
    _activeFadeLightsScratch.clear();
}
function destroyVerticalFade(doorId) {
    if (!_verticalFades.delete(doorId))
        return;
    syncAllVerticalFadeUniforms();
}
function destroyAllVerticalFades() {
    if (!_verticalFades.size && !_touchedLightSources.size)
        return;
    _verticalFades.clear();
    syncAllVerticalFadeUniforms();
    _touchedLightSources.clear();
}
function updateVerticalFade(rec, levels, openP, { syncUniforms = true } = {}) {
    const doc = rec.doc;
    const hasLight = isVerticalLightDoor(doc);
    const hasSight = isVerticalSightDoor(doc);
    if (!hasLight && !hasSight)
        return false;
    const c = doc.c;
    if (!Array.isArray(c) || c.length < 4)
        return false;
    const bounds = computeSegmentsBounds([], doc);
    if (!bounds)
        return false;
    const clamped = Math.max(0, Math.min(1, openP));
    let vf = _verticalFades.get(rec.id);
    let sightChanged = false;
    if (!vf) {
        const levelIds = new Set();
        for (const lvl of levels) {
            if (lvl?.id)
                levelIds.add(lvl.id);
        }
        vf = {
            doorId: rec.id,
            doc,
            x0: c[0],
            y0: c[1],
            x1: c[2],
            y1: c[3],
            openP: clamped,
            lastSightOpenP: clamped,
            hasLight,
            hasSight,
            isDescend: resolveAnimType(doc.animation) === "descend",
            bounds,
            levelIds
        };
        _verticalFades.set(rec.id, vf);
        sightChanged = hasSight;
    }
    else {
        vf.doc = doc;
        vf.x0 = c[0];
        vf.y0 = c[1];
        vf.x1 = c[2];
        vf.y1 = c[3];
        vf.openP = clamped;
        vf.hasLight = hasLight;
        vf.hasSight = hasSight;
        vf.isDescend = resolveAnimType(doc.animation) === "descend";
        vf.bounds = bounds;
        vf.levelIds.clear();
        for (const lvl of levels) {
            if (lvl?.id)
                vf.levelIds.add(lvl.id);
        }
        if (hasSight && Math.abs(clamped - vf.lastSightOpenP) >= 0.008) {
            vf.lastSightOpenP = clamped;
            sightChanged = true;
        }
    }
    if (hasLight && syncUniforms)
        syncAllVerticalFadeUniforms();
    return sightChanged;
}
function installVerticalDoorShaderPatch() {
    if (_verticalShaderPatched)
        return;
    const ALS = foundry.canvas?.rendering?.shaders?.AdaptiveLightingShader;
    if (!ALS)
        return;
    _verticalShaderPatched = true;
    // 1) Inject uniform declarations into AdaptiveLightingShader.FRAGMENT_UNIFORMS
    registerLightingShaderUniformsHook((base) => {
        if (base.includes("ssVDoorP"))
            return base;
        return `${base}\n  uniform vec4 ssVDoor0;\n  uniform vec4 ssVDoor1;\n  uniform vec2 ssVDoorP;\n  uniform vec2 ssVDoorMode;\n`;
    });
    // 2) Append vertical-door ray modulation onto ALS.FALLOFF (preserving immersive-vision & vanilla falloff)
    const currentFalloff = String(ALS.FALLOFF ?? "");
    if (!currentFalloff.includes("ssVDoorP")) {
        ALS.FALLOFF = `${currentFalloff}\n${VERTICAL_DOOR_FALLOFF_GLSL}`;
    }
    // 3) Attach zeroed default uniforms directly onto every created AdaptiveLightingShader instance.
    // AbstractBaseShader.create uses mergeObject(..., { insertKeys: false }), so keys passed in before
    // create() are stripped; attaching them on the returned shader ensures PIXI compiles syncUniforms with them.
    registerLightingShaderCreateHook((shader) => {
        ensureVerticalDoorUniforms(shader);
    });
    // 4) Feed active vertical-door uniforms whenever BaseLightSource refreshes its shaders
    registerBaseLightUniformsHook(applyVerticalDoorUniformsToShader);
}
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
    if (!doc?.id)
        return null;
    const isLocked = doc.ds === CONST.WALL_DOOR_STATES?.LOCKED;
    if (_peekBridge?.getProgress) {
        const p = _peekBridge.getProgress(doc);
        if (typeof p === "number" && Number.isFinite(p) && p > 0.005 && (isLocked ? p <= 1 : p < 0.995)) {
            return p;
        }
        return null;
    }
    const saved = doc.getFlag?.(MODULE_ID, "doorPeek");
    if (typeof saved === "number" && Number.isFinite(saved) && saved > 0.005 && (isLocked ? saved <= 1 : saved < 0.995)) {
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
        return progress <= 0.005 ? [{ ax: x0, ay: y0, bx: x1, by: y1 }] : [];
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
const _activeAnimMeta = new WeakMap();
const _meshAnimateGen = new WeakMap();
const _pendingAnimOverrides = new Map();
function clampUnit(v) {
    return v <= 0 ? 0 : (v >= 1 ? 1 : v);
}
export function readSingleMeshLiveProgress(mesh) {
    if (!mesh || mesh.destroyed || !mesh._animatedPosition || !mesh._closedPosition)
        return null;
    if (typeof mesh._getAnimationAttributes !== "function")
        return null;
    try {
        const closedAttrs = mesh._getAnimationAttributes(false) || [];
        const openAttrs = mesh._getAnimationAttributes(true) || [];
        for (let i = 0; i < openAttrs.length; i++) {
            const o = openAttrs[i];
            if (!o?.parent || !o.attribute || o.attribute === "tint")
                continue;
            const c = closedAttrs[i]?.attribute === o.attribute
                ? closedAttrs[i]
                : closedAttrs.find((a) => a?.attribute === o.attribute);
            const fromVal = Number(c?.to);
            const toVal = Number(o.to);
            const span = toVal - fromVal;
            if (!Number.isFinite(span) || Math.abs(span) < 1e-4)
                continue;
            const curVal = Number(foundry.utils.getProperty(o.parent, o.attribute));
            if (!Number.isFinite(curVal))
                continue;
            return clampUnit((curVal - fromVal) / span);
        }
    }
    catch { /* noop */ }
    return null;
}
function getCurrentDoorMotion(doc, wall, mesh, fallbackP) {
    const fromPeek = _peekBridge?.getMotionState?.(doc, wall, mesh);
    if (fromPeek && Number.isFinite(fromPeek.progress)) {
        return {
            progress: clampUnit(fromPeek.progress),
            velocity: Number.isFinite(fromPeek.velocity) ? fromPeek.velocity : 0
        };
    }
    const CA = foundry.canvas?.animation?.CanvasAnimation
        ?? (typeof CanvasAnimation !== "undefined" ? CanvasAnimation : null);
    const animId = mesh?.animationId;
    const activeAnim = animId ? CA?.animations?.[animId] : null;
    const meta = mesh ? _activeAnimMeta.get(mesh) : null;
    const liveP = readSingleMeshLiveProgress(mesh);
    if (activeAnim && activeAnim.duration > 0) {
        const u = clampUnit((Number(activeAnim.time) || 0) / activeAnim.duration);
        const easingFn = typeof activeAnim.easing === "function"
            ? activeAnim.easing
            : (meta?.easing ?? CA?.easeInOutCosine ?? ((t) => t));
        const fromP = meta && meta.animId === animId ? meta.fromP : (doc?.isOpen ? 0 : 1);
        const toP = meta && meta.animId === animId ? meta.toP : (doc?.isOpen ? 1 : 0);
        const durSec = Math.max(0.05, activeAnim.duration / 1000);
        const eps = 1e-4;
        const u0 = Math.max(0, u - eps);
        const u1 = Math.min(1, u + eps);
        const dpdu = (easingFn(u1) - easingFn(u0)) / Math.max(1e-6, u1 - u0);
        const velocity = ((toP - fromP) * dpdu) / durSec;
        const progress = liveP ?? clampUnit(fromP + (toP - fromP) * easingFn(u));
        return {
            progress,
            velocity: Number.isFinite(velocity) ? velocity : 0
        };
    }
    return { progress: liveP ?? fallbackP, velocity: 0 };
}
/** Magnitude of the inertial overshoot for f(u) = 3u^2 - 2u^3 - k*u*(1-u)^2 on [0, 1]. */
function hermiteReverseOvershoot(k) {
    const d = 27 * (k + 2) * (k + 2);
    return (k * k * (4 * k + 9)) / d;
}
/**
 * Compute proportional duration and velocity-continuous cubic Hermite easing
 * when reversing or resuming a door mid-flight. Returns null for standard
 * stationary boundary-to-boundary toggles so native Foundry easing runs untouched.
 */
function buildInertialDoorAnim(doc, fromP, toP, v0) {
    const span = toP - fromP;
    const dist = Math.abs(span);
    if (dist <= 1e-4)
        return null;
    const hasVelocity = Math.abs(v0) > 0.05;
    const isMidFlight = dist < 0.995;
    if (!isMidFlight && !hasVelocity)
        return null;
    const baseDurSec = Math.max(0.15, Math.min(10, (Number(doc?.animation?.duration) || 750) / 1000));
    const vPeak = (Math.PI * 0.5) / baseDurSec; // peak velocity of native easeInOutCosine
    // Proportional travel time for the remaining distance + smooth turnaround budget when opposing v0
    const travelSec = baseDurSec * Math.pow(dist, 0.72);
    const opposing = v0 * span < 0;
    const speedRatio = Math.min(1.5, Math.abs(v0) / Math.max(0.1, vPeak));
    const turnSec = opposing
        ? baseDurSec * 0.22 * speedRatio
        : -baseDurSec * 0.08 * speedRatio;
    const minDurSec = Math.max(0.16, baseDurSec * 0.20);
    const maxDurSec = baseDurSec * 1.05;
    const durationSec = Math.max(minDurSec, Math.min(maxDurSec, travelSec + turnSec));
    // Initial normalized slope s = (v0 * durationSec) / span
    let s = (v0 * durationSec) / span;
    if (s < 0) {
        // Reversing: cap inertial coasting so the door feels weighted without ever crossing [0, 1]
        let k = Math.min(3.0, -s);
        const margin = v0 > 0 ? (1 - fromP) : fromP;
        const maxOvershootP = Math.min(0.065, Math.max(0, margin) * 0.85);
        if (maxOvershootP <= 1e-4) {
            k = 0;
        }
        else if (hermiteReverseOvershoot(k) * dist > maxOvershootP) {
            let lo = 0;
            let hi = k;
            for (let i = 0; i < 12; i++) {
                const mid = (lo + hi) * 0.5;
                if (hermiteReverseOvershoot(mid) * dist > maxOvershootP)
                    hi = mid;
                else
                    lo = mid;
            }
            k = lo;
        }
        s = -k;
    }
    else if (s > 2.8) {
        // Same-direction resume: keep easing(u) <= 1 so the leaf never overshoots its target stop
        s = 2.8;
    }
    const slope = s;
    const easing = (u) => {
        const t = u <= 0 ? 0 : (u >= 1 ? 1 : u);
        const t2 = t * t;
        const t3 = t2 * t;
        return (3 * t2 - 2 * t3) + slope * (t3 - 2 * t2 + t);
    };
    return { durationMs: Math.round(durationSec * 1000), easing };
}
function doorCanvasAnimationMiddleware(ctx, attributes, options = {}, next) {
    const name = typeof options?.name === "string" ? options.name : null;
    const ov = name ? _pendingAnimOverrides.get(name) : undefined;
    if (ov) {
        _pendingAnimOverrides.delete(name);
        if (Date.now() <= ov.expiresAt) {
            const nextOptions = ov.durationMs !== null && ov.easing !== null
                ? { ...options, duration: ov.durationMs, easing: ov.easing }
                : options;
            const finalDurSec = Math.max(0.05, (Number(nextOptions?.duration) || 750) / 1000);
            const finalEasing = typeof nextOptions?.easing === "function"
                ? nextOptions.easing
                : (ctx?.easeInOutCosine ?? ((t) => t));
            _activeAnimMeta.set(ov.mesh, {
                fromP: ov.fromP,
                toP: ov.toP,
                durationSec: finalDurSec,
                easing: finalEasing,
                animId: name
            });
            return next(attributes, nextOptions);
        }
    }
    return next(attributes, options);
}
function installDoorCanvasAnimationPatch() {
    registerCanvasAnimationMiddleware(doorCanvasAnimationMiddleware);
}
function getVerticalProgress(wall, rec) {
    const anims = foundry.canvas?.animation?.CanvasAnimation?.animations
        ?? (typeof CanvasAnimation !== "undefined" ? CanvasAnimation.animations : null);
    if (anims && wall?.doorMeshes?.size) {
        for (const mesh of wall.doorMeshes) {
            const anim = anims[mesh.animationId];
            if (anim && anim.duration > 0) {
                const u = Math.max(0, Math.min(1, anim.time / anim.duration));
                const eased = typeof anim.easing === "function" ? anim.easing(u) : u;
                return Number.isFinite(eased) ? eased : u;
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
        // Open the doorway line during intermediate vertical poses (0.005..0.995) so light
        // modulates smoothly via AdaptiveLightingShader and sight depth smoothly scales via
        // per-observer barriers in ClockwiseSweepPolygon#_identifyEdges.
        if (peekProgress !== null) {
            return peekProgress <= 0.005 ? [{ ax: x0, ay: y0, bx: x1, by: y1 }] : [];
        }
        if (!rec.animating)
            return [];
        const animP = getVerticalProgress(wall, rec);
        const targetVal = rec.targetOpen ? 1 : 0;
        const openP = clampUnit(rec.animStartOpenP + (targetVal - rec.animStartOpenP) * animP);
        return openP <= 0.005 ? [{ ax: x0, ay: y0, bx: x1, by: y1 }] : [];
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
    const type = resolveAnimType(doc?.animation);
    if (isVerticalDoorType(type)) {
        const NONE = CONST.EDGE_SENSE_TYPES.NONE;
        return (doc?.light ?? NONE) !== NONE || (doc?.darkness ?? doc?.light ?? NONE) !== NONE;
    }
    if (_blockOpenLeaves)
        return false;
    return type !== "slide";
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
    if (isVerticalDoorType(type)) {
        // Open native light edge during intermediate vertical animation / peek so Foundry's own
        // native lighting shaders (torch flicker, ssSoftEdge, ssPhotoStrength, coloration, background)
        // spill through the doorway and get smoothly modulated by ssVDoor uniforms in AdaptiveLightingShader!
        if (peekProgress !== null) {
            return peekProgress <= 0.005 ? [{ ax: x0, ay: y0, bx: x1, by: y1 }] : [];
        }
        if (rec.animating) {
            return [];
        }
        return doc.isOpen ? [] : [{ ax: x0, ay: y0, bx: x1, by: y1 }];
    }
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
function findBaseWallEdge(level, doc, rec) {
    const edges = level?.edges;
    if (!edges)
        return null;
    // 1) O(1) standard WallDocument edge lookup first (always fresh even if edge was recreated mid-scene)
    const stdId = doc.edge?.id || `wall.${doc.id}`;
    const direct = edges.get(stdId);
    if (direct) {
        if (rec) {
            if (rec.baseEdgeVer !== _edgesInitVersion) {
                rec.baseEdgeIds.clear();
                rec.baseEdgeVer = _edgesInitVersion;
            }
            rec.baseEdgeIds.set(level, direct.id);
        }
        return direct;
    }
    // 2) O(1) cached virtual/external edge ID (or negative cache) per initializeEdges generation
    if (rec) {
        if (rec.baseEdgeVer !== _edgesInitVersion) {
            rec.baseEdgeIds.clear();
            rec.baseEdgeVer = _edgesInitVersion;
        }
        else if (rec.baseEdgeIds.has(level)) {
            const cachedId = rec.baseEdgeIds.get(level);
            if (cachedId === null)
                return null;
            if (cachedId) {
                const hit = edges.get(cachedId);
                if (hit)
                    return hit;
            }
        }
    }
    // 3) Fallback for virtual/external wall edges (e.g., Boundless streamed doors) matching exact endpoints
    const c = doc.c;
    if (!Array.isArray(c) || c.length < 4) {
        rec?.baseEdgeIds.set(level, null);
        return null;
    }
    const [x0, y0, x1, y1] = c;
    for (const edge of edges.values()) {
        if (edge.type !== "wall" || !edge.id || edge.id.startsWith(EDGE_PREFIX))
            continue;
        const matchFwd = Math.abs(edge.a.x - x0) < 0.5 && Math.abs(edge.a.y - y0) < 0.5
            && Math.abs(edge.b.x - x1) < 0.5 && Math.abs(edge.b.y - y1) < 0.5;
        const matchRev = Math.abs(edge.a.x - x1) < 0.5 && Math.abs(edge.a.y - y1) < 0.5
            && Math.abs(edge.b.x - x0) < 0.5 && Math.abs(edge.b.y - y0) < 0.5;
        if (matchFwd || matchRev) {
            rec?.baseEdgeIds.set(level, edge.id);
            return edge;
        }
    }
    rec?.baseEdgeIds.set(level, null);
    return null;
}
function suppressBaseEdges(doc, rec, levels, keepMove = true) {
    const NONE = CONST.EDGE_SENSE_TYPES.NONE;
    for (const level of levels) {
        if (!level?.parent?.initializedEdges || !level.edges)
            continue;
        const existing = findBaseWallEdge(level, doc, rec);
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
function invalidateSourceShape(source) {
    if (!source)
        return;
    source.shape = undefined;
}
function invalidateAllEffectSourceShapes() {
    if (!canvas?.effects)
        return;
    for (const ds of canvas.effects.darknessSources ?? []) {
        if (ds?.active)
            invalidateSourceShape(ds);
    }
    for (const ls of canvas.effects.lightSources ?? []) {
        if (ls?.active)
            invalidateSourceShape(ls);
    }
    for (const vs of canvas.effects.visionSources ?? []) {
        if (vs?.active)
            invalidateSourceShape(vs);
    }
}
function rectOverlapsBounds(rect, b) {
    if (!rect)
        return false;
    const minX = Number.isFinite(rect.x) ? rect.x : rect.minX;
    const minY = Number.isFinite(rect.y) ? rect.y : rect.minY;
    const maxX = Number.isFinite(rect.x) && Number.isFinite(rect.width)
        ? (rect.x + rect.width)
        : (Number.isFinite(rect.right) ? rect.right : rect.maxX);
    const maxY = Number.isFinite(rect.y) && Number.isFinite(rect.height)
        ? (rect.y + rect.height)
        : (Number.isFinite(rect.bottom) ? rect.bottom : rect.maxY);
    if (!Number.isFinite(minX) || !Number.isFinite(minY) || !Number.isFinite(maxX) || !Number.isFinite(maxY)) {
        return true;
    }
    return !(maxX < b.minX || minX > b.maxX || maxY < b.minY || minY > b.maxY);
}
/**
 * Accurate overlap test between a VisionSource and a padded door AABB:
 * prefers the actual computed LOS polygon AABB (`vs.los.bounds`) over `vs.los.config.radius`
 * (which defaults to `canvas.dimensions.maxR` — the entire map diagonal).
 */
function visionSourceOverlapsBounds(vs, b) {
    const losBounds = vs?.los?.bounds;
    if (losBounds) {
        return rectOverlapsBounds(losBounds, b);
    }
    const rSight = Number(vs?.radius) || 0;
    const rLight = Number(vs?.lightRadius) || 0;
    const maxR = Math.max(rSight, rLight);
    if (maxR > 0) {
        return circleIntersectsBounds(vs.x ?? 0, vs.y ?? 0, maxR, b);
    }
    // Unlimited sight whose LOS polygon has not been computed yet: conservatively treat as overlapping.
    return true;
}
function refreshAffectedPerception(levels, dirtyBounds, doc, { includeSounds = false, immediate = false } = {}) {
    if (!canvas?.ready || !canvas.perception || !canvas.effects)
        return;
    _refreshLevelIdsScratch.clear();
    let anyVisible = false;
    let anyView = false;
    for (const lvl of levels) {
        if (!lvl)
            continue;
        if (lvl.id)
            _refreshLevelIdsScratch.add(lvl.id);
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
    _animatedLightsScratch.length = 0;
    if (affectsLight && anyVisible) {
        // Check darkness sources first (they generate priority edges)
        if (canvas.effects.darknessSources) {
            for (const ds of canvas.effects.darknessSources) {
                if (!ds?.active || ds.data?.walls === false)
                    continue;
                const srcLvl = getSourceLevelId(ds);
                if (srcLvl && _refreshLevelIdsScratch.size && !_refreshLevelIdsScratch.has(srcLvl))
                    continue;
                if (!dirtyBounds || circleIntersectsBounds(ds.x, ds.y, ds.radius, dirtyBounds)) {
                    invalidateSourceShape(ds);
                    needPriorityLights = true;
                    if (ds.data?.animation?.type && typeof ds.animate === "function") {
                        _animatedLightsScratch.push(ds);
                    }
                }
            }
        }
        // Re-initialize only light sources whose radius overlaps the door's bounds.
        // Foundry v14 PointEffectSourceMixin#initialize() skips _createShapes() when data is empty
        // unless source.shape is cleared first.
        if (canvas.effects.lightSources) {
            for (const ls of canvas.effects.lightSources) {
                if (!ls?.active || ls.data?.walls === false)
                    continue;
                const r = ls.radius ?? 0;
                if (!(r > 0))
                    continue;
                const srcLvl = getSourceLevelId(ls);
                if (srcLvl && _refreshLevelIdsScratch.size && !_refreshLevelIdsScratch.has(srcLvl))
                    continue;
                if (dirtyBounds && !circleIntersectsBounds(ls.x, ls.y, r, dirtyBounds))
                    continue;
                invalidateSourceShape(ls);
                if (ls.data?.animation?.type && typeof ls.animate === "function") {
                    _animatedLightsScratch.push(ls);
                }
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
        if (canvas.effects.visionSources?.size) {
            for (const vs of canvas.effects.visionSources) {
                if (!vs?.active || vs.data?.walls === false)
                    continue;
                const srcLvl = getSourceLevelId(vs);
                if (srcLvl && _refreshLevelIdsScratch.size && !_refreshLevelIdsScratch.has(srcLvl))
                    continue;
                if (!dirtyBounds || visionSourceOverlapsBounds(vs, dirtyBounds)) {
                    invalidateSourceShape(vs);
                    needVision = true;
                }
            }
        }
        if (!needVision && canvas.fog?.sharedExploration) {
            needVision = true;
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
    if (!Object.keys(flags).length) {
        _animatedLightsScratch.length = 0;
        return;
    }
    canvas.perception.update(flags);
    // When running from our post-CanvasAnimation ticker (priority LOW + 0.5, after PERCEPTION
    // already ran earlier in the frame), flush render flags synchronously so lights and door
    // meshes render in the exact same frame with zero lag.
    if (immediate && typeof canvas.perception.applyRenderFlags === "function") {
        canvas.perception.applyRenderFlags();
        // ls.refresh() resets animated shader uniforms (e.g. torch `ratio`) back to static base values.
        // Since onTickerFrame runs after #animateSources, immediately resync uniforms with dt=0 so lighting never jitters.
        for (let i = 0; i < _animatedLightsScratch.length; i++) {
            const src = _animatedLightsScratch[i];
            try {
                if (src.active)
                    src.animate(0);
            }
            catch { }
        }
    }
    _animatedLightsScratch.length = 0;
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
            baseEdgeIds: new Map(),
            baseEdgeVer: _edgesInitVersion,
            bounds: null,
            animating: false,
            targetOpen: Boolean(doc.isOpen),
            animGen: 0,
            pendingMeshes: new Set(),
            animStartMs: 0,
            animDurationMs: 750,
            animStartOpenP: Boolean(doc.isOpen) ? 1 : 0,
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
function clearPendingTickPerception() {
    _pendingTickBounds = null;
    _pendingTickLevels.clear();
    _pendingTickLight = false;
    _pendingTickSight = false;
    _lastTickPerceptionMs = 0;
}
function detachTicker() {
    if (!_tickerAttached)
        return;
    try {
        canvas?.app?.ticker?.remove(onTickerFrame);
    }
    catch { }
    _tickerAttached = false;
    clearPendingTickPerception();
}
function beginDoorAnimation(doc, wall, mesh, targetOpen, initialProgress, overrideDurationMs) {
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
        if (typeof initialProgress === "number" && Number.isFinite(initialProgress)) {
            const startP = clampUnit(initialProgress);
            rec.animStartOpenP = startP;
            if (!rec.animating)
                rec.lastSnowProgress = startP;
        }
        else if (!rec.animating) {
            const peekStart = _peekBridge?.getProgress ? _peekBridge.getProgress(doc) : null;
            const startP = peekStart !== null && peekStart !== undefined
                ? Math.max(0, Math.min(1, peekStart))
                : (targetOpen ? 0 : 1);
            rec.animStartOpenP = startP;
            rec.lastSnowProgress = startP;
        }
        else {
            const existingFade = _verticalFades.get(rec.id);
            rec.animStartOpenP = existingFade ? existingFade.openP : (targetOpen ? 0 : 1);
        }
        rec.animGen++;
        rec.pendingMeshes.clear();
        rec.animStartMs = simNowMs();
        rec.animDurationMs = overrideDurationMs ?? (Number(doc.animation?.duration) || 750);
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
    // Activate vertical-door light fade & gradual sight barrier BEFORE perception refresh
    if (isVerticalVisualDoor(doc)) {
        updateVerticalFade(rec, levels, rec.animStartOpenP);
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
    // Fold any un-flushed throttled tick bounds into the final perception refresh so no light
    // overlapped on an intermediate throttled frame is ever left stale at settlement.
    const prevBounds = unionBounds(rec.bounds, _pendingTickBounds);
    if (!_animatingIds.size)
        clearPendingTickPerception();
    // Drop vertical fade/sight barrier BEFORE final perception refresh so settled vision uses exact open/closed state
    destroyVerticalFade(rec.id);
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
    if (resolvePeekProgress(doc) !== null) {
        syncDoorStatic(doc, rec.wall, { triggerPerception: true });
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
    // Batch perception across all currently animating doors and throttle heavy rebuilds to ~25 Hz
    const NONE = CONST.EDGE_SENSE_TYPES.NONE;
    let anyVertLightUpdated = false;
    _tickAnimatingIdsScratch.length = 0;
    for (const id of _animatingIds)
        _tickAnimatingIdsScratch.push(id);
    for (let i = 0; i < _tickAnimatingIdsScratch.length; i++) {
        const id = _tickAnimatingIdsScratch[i];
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
        // Update smooth vertical light-fade shader & gradual sight barrier every frame (batched uniform sync after loop)
        let vertSightChanged = false;
        if (isVerticalVisualDoor(doc)) {
            const animP = getVerticalProgress(rec.wall, rec);
            const targetVal = rec.targetOpen ? 1 : 0;
            const openP = clampUnit(rec.animStartOpenP + (targetVal - rec.animStartOpenP) * animP);
            vertSightChanged = updateVerticalFade(rec, levels, openP, { syncUniforms: false });
            if (isVerticalLightDoor(doc))
                anyVertLightUpdated = true;
        }
        const sepLight = usesSeparateLightCurtain(doc);
        const segs = computeLiveSegments(doc, rec.wall, rec);
        const lightSegs = sepLight ? computeLightCurtainSegments(doc, rec.wall, rec) : [];
        const sig = computeDoorSignature(segs, lightSegs, false, sepLight);
        if (sig === rec.lastSig) {
            if (vertSightChanged) {
                const doorBounds = rec.bounds ?? computeSegmentsBounds([], doc);
                _pendingTickBounds = unionBounds(_pendingTickBounds, doorBounds);
                for (let li = 0; li < levels.length; li++)
                    _pendingTickLevels.add(levels[li]);
                _pendingTickSight = true;
            }
            continue;
        }
        const prevBounds = rec.bounds;
        const nextBounds = computeSegmentsBounds(segs, doc);
        applyLeafSegments(doc, rec, levels, segs, false, sepLight, lightSegs);
        rec.bounds = nextBounds;
        const animP = getVerticalProgress(rec.wall, rec);
        const snowTarget = rec.targetOpen ? 1 : 0;
        const curSnowP = clampUnit(rec.animStartOpenP + (snowTarget - rec.animStartOpenP) * animP);
        if (Math.abs(curSnowP - rec.lastSnowProgress) >= 0.14) {
            globalThis.showstopper?.bloodSdk?.notifyDoorProgress?.(doc, rec.lastSnowProgress, curSnowP, { live: true, settled: false });
            rec.lastSnowProgress = curSnowP;
        }
        _pendingTickBounds = unionBounds(_pendingTickBounds, unionBounds(prevBounds, nextBounds));
        for (let li = 0; li < levels.length; li++)
            _pendingTickLevels.add(levels[li]);
        if ((doc.light ?? NONE) !== NONE || (doc.darkness ?? doc.light ?? NONE) !== NONE)
            _pendingTickLight = true;
        if ((doc.sight ?? NONE) !== NONE)
            _pendingTickSight = true;
    }
    _tickAnimatingIdsScratch.length = 0;
    if (anyVertLightUpdated) {
        syncAllVerticalFadeUniforms();
    }
    if (_pendingTickBounds && _pendingTickLevels.size) {
        const now = nowWallMs();
        if (_lastTickPerceptionMs === 0 || (now - _lastTickPerceptionMs) >= TICKER_PERCEPTION_INTERVAL_MS) {
            _lastTickPerceptionMs = now;
            refreshAffectedPerception(_pendingTickLevels, _pendingTickBounds, {
                light: _pendingTickLight ? CONST.EDGE_SENSE_TYPES.NORMAL : NONE,
                darkness: _pendingTickLight ? CONST.EDGE_SENSE_TYPES.NORMAL : NONE,
                sight: _pendingTickSight ? CONST.EDGE_SENSE_TYPES.NORMAL : NONE,
                sound: NONE
            }, { includeSounds: false, immediate: true });
            _pendingTickBounds = null;
            _pendingTickLevels.clear();
            _pendingTickLight = false;
            _pendingTickSight = false;
        }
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
    const isLockedFullOpen = doc.ds === CONST.WALL_DOOR_STATES?.LOCKED && progress >= 0.995;
    if (!(progress > 0.005 && (isLockedFullOpen || progress < 0.995))) {
        clearDoorPeek(doc, wall, { immediate, triggerPerception: true });
        return;
    }
    const levels = getWallLevels(doc);
    if (!levels.length)
        return;
    const rec = getOrCreateRecord(doc, wall);
    let flushedPendingBounds = null;
    if (rec.animating) {
        flushedPendingBounds = _pendingTickBounds;
        rec.animating = false;
        rec.animGen++;
    }
    rec.pendingMeshes.clear();
    _animatingIds.delete(rec.id);
    if (!_animatingIds.size)
        detachTicker();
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
    // Smoothly update vertical door light fade & sight barrier on every peek scroll step
    let vertSightChanged = false;
    if (isVerticalVisualDoor(doc)) {
        if (progress >= 0.995) {
            if (_verticalFades.has(rec.id)) {
                destroyVerticalFade(rec.id);
                vertSightChanged = isVerticalSightDoor(doc);
            }
        }
        else {
            vertSightChanged = updateVerticalFade(rec, levels, progress);
        }
    }
    if (sig === rec.lastSig && !passableChanged && rec.levels.size === levels.length && levels.every(l => rec.levels.has(l))) {
        if (vertSightChanged || flushedPendingBounds) {
            const doorBounds = unionBounds(rec.bounds ?? computeSegmentsBounds([], doc), flushedPendingBounds);
            const NONE = CONST.EDGE_SENSE_TYPES.NONE;
            refreshAffectedPerception(levels, doorBounds, flushedPendingBounds ? doc : { sight: doc.sight ?? NONE, light: NONE, darkness: NONE, sound: NONE }, { includeSounds: false, immediate });
        }
        return;
    }
    const prevBounds = unionBounds(rec.bounds, flushedPendingBounds);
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
    const lockedInPlace = !deleted && doc.ds === CONST.WALL_DOOR_STATES?.LOCKED && resolvePeekProgress(doc) !== null;
    let flushedPendingBounds = null;
    if (lockedInPlace && existing?.animating) {
        flushedPendingBounds = _pendingTickBounds;
        existing.animating = false;
        existing.animGen++;
        existing.pendingMeshes.clear();
        _animatingIds.delete(existing.id);
        if (!_animatingIds.size)
            detachTicker();
    }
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
        let vertSightChanged = false;
        if (isVerticalVisualDoor(doc)) {
            if (peekProgress >= 0.995) {
                if (_verticalFades.has(rec.id)) {
                    destroyVerticalFade(rec.id);
                    vertSightChanged = isVerticalSightDoor(doc);
                }
            }
            else {
                vertSightChanged = updateVerticalFade(rec, levels, peekProgress);
            }
        }
        const sepLight = usesSeparateLightCurtain(doc);
        const segs = computeLiveSegments(doc, rec.wall, rec, peekProgress);
        const lightSegs = sepLight ? computeLightCurtainSegments(doc, rec.wall, rec, peekProgress) : [];
        const sig = computeDoorSignature(segs, lightSegs, passable, sepLight, doorwayMoveBlock);
        if (sig === rec.lastSig && rec.levels.size === levels.length && levels.every(l => rec.levels.has(l))) {
            if (triggerPerception && (vertSightChanged || flushedPendingBounds)) {
                const doorBounds = unionBounds(rec.bounds ?? computeSegmentsBounds([], doc), flushedPendingBounds);
                const NONE = CONST.EDGE_SENSE_TYPES.NONE;
                refreshAffectedPerception(levels, doorBounds, flushedPendingBounds ? doc : { sight: doc.sight ?? NONE, light: NONE, darkness: NONE, sound: NONE }, { includeSounds: false, immediate: false });
            }
            return;
        }
        const prevBounds = unionBounds(rec.bounds, flushedPendingBounds);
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
        destroyVerticalFade(doc.id);
        if (!existing)
            return;
        const prevLevels = [...new Set([...existing.levels, ...existing.suppressedBase.keys()])];
        const prevBounds = unionBounds(existing.bounds, _pendingTickBounds);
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
    destroyVerticalFade(doc.id);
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
        invalidateAllEffectSourceShapes();
        canvas.perception.update({
            initializeLighting: true,
            initializeVision: true,
            initializeSounds: true
        });
    }
}
function clearAllDoors({ triggerPerception = false } = {}) {
    detachTicker();
    destroyAllVerticalFades();
    _animatingIds.clear();
    for (const rec of _records.values()) {
        rec.animating = false;
        rec.pendingMeshes.clear();
        removeLeafEdges(rec);
        restoreBaseEdges(rec, !rec.doc?.isOpen);
    }
    _records.clear();
    if (triggerPerception && canvas?.ready) {
        invalidateAllEffectSourceShapes();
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
    const peekP = (!rec?.segs?.length && !doc.isOpen && isAnimatedDoor(doc)) ? resolvePeekProgress(doc) : null;
    const segs = rec?.segs?.length
        ? rec.segs
        : (doc.isOpen && isAnimatedDoor(doc)
            ? computeAnalyticalOpenSegments(doc)
            : (peekP !== null ? computeAnalyticalOpenSegments(doc, peekP) : null));
    if (!segs?.length)
        return false;
    // Cheap vision-source AABB/level cull using actual `vs.los.bounds` (instead of `los.config.radius` === `maxR`)
    // before populating sample points and calling `testVisibility`.
    const visionSources = canvas?.effects?.visionSources;
    if (visionSources && visionSources.size > 0) {
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (let i = 0; i < segs.length; i++) {
            const s = segs[i];
            if (s.ax < minX)
                minX = s.ax;
            if (s.ay < minY)
                minY = s.ay;
            if (s.ax > maxX)
                maxX = s.ax;
            if (s.ay > maxY)
                maxY = s.ay;
            if (s.bx < minX)
                minX = s.bx;
            if (s.by < minY)
                minY = s.by;
            if (s.bx > maxX)
                maxX = s.bx;
            if (s.by > maxY)
                maxY = s.by;
        }
        _doorVisBoundsScratch.minX = minX - BOUNDS_PAD;
        _doorVisBoundsScratch.minY = minY - BOUNDS_PAD;
        _doorVisBoundsScratch.maxX = maxX + BOUNDS_PAD;
        _doorVisBoundsScratch.maxY = maxY + BOUNDS_PAD;
        const doorLevels = doc.levels;
        let anyInRange = false;
        for (const vs of visionSources) {
            if ((!vs?.active && !vs?.hasActiveLayer) || vs.isBlinded)
                continue;
            const vsLevelId = getSourceLevelId(vs);
            if (doorLevels?.size && vsLevelId && typeof doorLevels.has === "function" && !doorLevels.has(vsLevelId)) {
                continue;
            }
            if (visionSourceOverlapsBounds(vs, _doorVisBoundsScratch)) {
                anyInRange = true;
                break;
            }
        }
        if (!anyInRange)
            return false;
    }
    _doorVisPointsScratch.length = 0;
    let ptIdx = 0;
    for (let i = 0; i < segs.length; i++) {
        const s = segs[i];
        const dx = s.bx - s.ax;
        const dy = s.by - s.ay;
        const len = Math.hypot(dx, dy);
        if (len < 0.5)
            continue;
        const nx = (-dy / len) * 4;
        const ny = (dx / len) * 4;
        // Sample near hinge, middle, and handle/tip on both sides of the leaf
        for (let ti = 0; ti < LEAF_SAMPLE_TS.length; ti++) {
            const t = LEAF_SAMPLE_TS[ti];
            const px = s.ax + dx * t;
            const py = s.ay + dy * t;
            let pA = _doorVisPointPool[ptIdx++];
            if (!pA) {
                pA = { x: 0, y: 0 };
                _doorVisPointPool.push(pA);
            }
            pA.x = px + nx;
            pA.y = py + ny;
            _doorVisPointsScratch.push(pA);
            let pB = _doorVisPointPool[ptIdx++];
            if (!pB) {
                pB = { x: 0, y: 0 };
                _doorVisPointPool.push(pB);
            }
            pB.x = px - nx;
            pB.y = py - ny;
            _doorVisPointsScratch.push(pB);
        }
    }
    if (!_doorVisPointsScratch.length)
        return false;
    const visible = Boolean(canvas.visibility.testVisibility(_doorVisPointsScratch, { object: doorControl, tolerance: 0 }));
    _doorVisPointsScratch.length = 0;
    return visible;
}
/* ─── Prototype Patching ─── */
function installPatches() {
    if (_patched)
        return;
    _patched = true;
    installDoorCanvasAnimationPatch();
    if (typeof libWrapper?.register !== "function")
        return;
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
        libWrapper.register(MODULE_ID, "foundry.documents.WallDocument.prototype.initializeEdge", wrapInitEdge, "WRAPPER");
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
            const myMeshGen = (_meshAnimateGen.get(this) ?? 0) + 1;
            _meshAnimateGen.set(this, myMeshGen);
            let gen = -1;
            let peekAnimGen;
            let motionP;
            let overrideDurationMs = null;
            if (doc?.id && !wall?.isPreview && isAnimatedDoor(doc)) {
                if (_peekBridge?.shouldSuppressAnimate?.(doc, wall, this, targetOpen)) {
                    return Promise.resolve(false);
                }
                // Capture live position & velocity BEFORE DoorMesh#animate terminates the current CanvasAnimation
                if (_enabled && typeof this.animationId === "string" && this.animationId) {
                    const targetP = targetOpen ? 1 : 0;
                    const motion = getCurrentDoorMotion(doc, wall, this, targetOpen ? 0 : 1);
                    motionP = motion.progress;
                    const inertial = buildInertialDoorAnim(doc, motion.progress, targetP, motion.velocity);
                    overrideDurationMs = inertial ? inertial.durationMs : null;
                    _pendingAnimOverrides.set(this.animationId, {
                        mesh: this,
                        fromP: motion.progress,
                        toP: targetP,
                        durationMs: inertial ? inertial.durationMs : null,
                        easing: inertial ? inertial.easing : null,
                        expiresAt: Date.now() + 2000
                    });
                }
                const maybeGen = _peekBridge?.onMeshAnimate?.(doc, wall, this, targetOpen);
                if (typeof maybeGen === "number")
                    peekAnimGen = maybeGen;
            }
            if (_enabled && doc?.id && !wall?.isPreview && isAnimatedDoor(doc) && hasAnyRestriction(doc)) {
                beginDoorAnimation(doc, wall, this, targetOpen, motionP, overrideDurationMs);
                gen = _records.get(doc.id)?.animGen ?? -1;
            }
            const promise = wrapped.call(this, open);
            if (gen !== -1 && promise && typeof promise.finally === "function") {
                promise.finally(() => onMeshAnimationSettled(this, gen));
            }
            if (doc?.id && !wall?.isPreview && isAnimatedDoor(doc) && promise && typeof promise.then === "function") {
                promise.then((completed) => {
                    _peekBridge?.onMeshAnimateSettled?.(doc, wall, this, targetOpen, Boolean(completed), peekAnimGen);
                    // Only treat completed===false as a skipped animation when no newer animate() replaced this one.
                    if (completed === false && _meshAnimateGen.get(this) === myMeshGen) {
                        _peekBridge?.onAnimateSkipped?.(doc, wall, this, targetOpen);
                    }
                }).catch(() => {
                    _peekBridge?.onMeshAnimateSettled?.(doc, wall, this, targetOpen, false, peekAnimGen);
                });
            }
            return promise;
        };
        libWrapper.register(MODULE_ID, "foundry.canvas.containers.DoorMesh.prototype.initialize", wrapMeshInit, "WRAPPER");
        libWrapper.register(MODULE_ID, "foundry.canvas.containers.DoorMesh.prototype.animate", wrapMeshAnimate, "MIXED");
    }
    // 3) DoorControl#isVisible — keep open door icon clickable whenever any open leaf is visible
    const DoorControlCls = foundry.canvas?.containers?.DoorControl;
    if (DoorControlCls?.prototype) {
        const wrapIsVisible = function (wrapped) {
            if (wrapped.call(this))
                return true;
            return testOpenLeavesVisibility(this);
        };
        libWrapper.register(MODULE_ID, "foundry.canvas.containers.DoorControl.prototype.isVisible", wrapIsVisible, "WRAPPER");
    }
    // 4) ClockwiseSweepPolygon#_identifyEdges — per-observer gradual sight depth behind vertical doors
    const SweepCls = foundry.canvas?.geometry?.ClockwiseSweepPolygon;
    if (SweepCls?.prototype?._identifyEdges) {
        const wrapIdentifyEdges = function (wrapped) {
            const res = wrapped.call(this);
            injectVerticalSightBarriers(this);
            return res;
        };
        libWrapper.register(MODULE_ID, "foundry.canvas.geometry.ClockwiseSweepPolygon.prototype._identifyEdges", wrapIdentifyEdges, "WRAPPER");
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
            destroyVerticalFade(id);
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
    _edgesInitVersion = (_edgesInitVersion + 1) | 0;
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
Hooks.once("setup", () => {
    installVerticalDoorShaderPatch();
});
Hooks.on("lightingRefresh", () => {
    syncAllVerticalFadeUniforms();
});
Hooks.on("canvasTearDown", () => {
    _edgesInitVersion = (_edgesInitVersion + 1) | 0;
    detachTicker();
    clearPendingTickPerception();
    destroyAllVerticalFades();
    _pendingAnimOverrides.clear();
    _animatingIds.clear();
    _records.clear();
    _activeFadeLightsScratch.clear();
    _tickAnimatingIdsScratch.length = 0;
    _refreshLevelIdsScratch.clear();
    _animatedLightsScratch.length = 0;
    _vDoorCreatedScratch.length = 0;
    _doorVisPointsScratch.length = 0;
});
