/**
 * Optional native integration with TheRipper93's 3D Canvas (`levels-3d-preview` v9+ / Foundry v14).
 *
 * Bridges Showstopper's 2D PIXI-driven subsystems into 3D Canvas cleanly when 3D mode is active,
 * while remaining a zero-overhead no-op when `levels-3d-preview` is absent or inactive (including
 * headless Node smoke harnesses):
 *
 *  1. Detection & coordinate/projection helpers (`is3DCanvasActive`, `canvas2DTo3D`,
 *     `pos3DToCanvas2D`, `project3DToScreen`, `raycast3DCursor`, `getToken3D`).
 *  2. 3D Camera control (`shake3DCamera`, `save3DCameraState`, `restore3DCameraState`,
 *     `focus3DCameraOnTokens`, `pan3DCameraToToken`) — bridges attack camera sweeps,
 *     finisher zooms, portrait panel pan, and combat/finisher/fall screen shakes.
 *  3. 3D Token animation & hit-flash mirroring (`applyToken3DOffset`, `setToken3DJumpLift`,
 *     `resetToken3DOffset`, `flashToken3D`, `setToken3DVisible`) — mirrors Showstopper's
 *     mesh-animator lunges/recoils/dodges/flashes, jump parabolic arcs, and finisher hiding
 *     directly onto `Token3D.model` without clobbering `Token3D.setPosition()` or prone states.
 *  4. 3D Blood decals & 3D ballistic blood spray particles (`registerBlood3DSource`,
 *     `syncBlood3DFromStore`, `previewBloodStains3D`, `spawnBloodParticles3D`) — projects
 *     Showstopper's procedural micro-grain blood atlas onto 3D floors/terrain (via 3D Canvas's
 *     instanced `ProjectedDecal` with automatic 3D Fog of War masking, or flat quad fallback)
 *     and launches pooled 3D ballistic blood droplets on hits and bloody footsteps.
 */
import { registerAPI } from "../core/runtime.mjs";
import { getTimeScale, simNowMs } from "../core/time-dilation.mjs";
export const LEVELS_3D_ID = "levels-3d-preview";
const BLOOD_COLS = 6;
const BLOOD_ROWS = 9;
const BLOOD_CELL_PX = 192; // downscaled from 384px for crisp 1152×1728 3D atlas texture
const MAX_3D_BLOOD_DECALS = 1200;
const MAX_3D_PARTICLES = 1500;
const DEFAULT_FACTOR = 1000;
const TAU = Math.PI * 2;
const BLOOD_KIND_BY_TYPE = ["splat", "splash", "smear", "pool", "droplet", "footprint", "drip", "handprint"];
const BLOOD_FP_SUBTYPES = ["footprint", "pawprint", "clawprint", "hoofprint"];
const BLOOD_LAYOUT = {
    splat: { base: 0, count: 12 },
    splash: { base: 12, count: 4 },
    smear: { base: 16, count: 5 },
    pool: { base: 21, count: 4 },
    droplet: { base: 25, count: 6 },
    footprint: { base: 31, count: 4 },
    drip: { base: 35, count: 3 },
    handprint: { base: 38, count: 2 },
    pawprint: { base: 40, count: 4 },
    clawprint: { base: 44, count: 4 },
    hoofprint: { base: 48, count: 4 }
};
/* ─── Detection & Core Accessors ─── */
/** Whether the `levels-3d-preview` module is installed and enabled in the world. */
export function is3DCanvasInstalled() {
    try {
        return Boolean(globalThis.game?.modules?.get?.(LEVELS_3D_ID)?.active);
    }
    catch {
        return false;
    }
}
/** Return the active `game.Levels3DPreview` singleton, or `null` if unavailable. */
export function get3DPreview() {
    try {
        return globalThis.game?.Levels3DPreview ?? null;
    }
    catch {
        return null;
    }
}
/** Whether 3D Canvas mode is currently toggled ON. */
export function is3DCanvasActive() {
    const L = get3DPreview();
    return Boolean(L && L._active === true);
}
/** Whether 3D Canvas is active AND its Three.js scene/camera/renderer are ready. */
export function is3DCanvasSceneReady() {
    const L = get3DPreview();
    return Boolean(L && L._active === true && L._ready === true && L.scene && L.camera && L.THREE);
}
/** Return the 3D WebGL `<canvas id="levels3d">` element when 3D mode is active. */
export function get3DCanvasElement() {
    const L = get3DPreview();
    if (!L?._active)
        return null;
    return L.renderer?.domElement
        ?? (typeof document !== "undefined" && typeof document.getElementById === "function" ? document.getElementById("levels3d") : null)
        ?? null;
}
/** Return the live `Token3D` instance for a Foundry Token, TokenDocument, or token ID. */
export function getToken3D(tokenOrId) {
    const L = get3DPreview();
    if (!L?._active || !L.tokens)
        return null;
    const id = typeof tokenOrId === "string"
        ? tokenOrId
        : (tokenOrId?.id ?? tokenOrId?.document?.id ?? null);
    if (!id)
        return null;
    const t3d = L.tokens[id];
    if (!t3d || t3d._destroyed || !t3d.mesh)
        return null;
    return t3d;
}
/** Scale factor converting 2D Foundry pixels to Three.js world units (`levels-3d-preview` default: 1000). */
export function get3DFactor() {
    const f = Number(get3DPreview()?.factor);
    return Number.isFinite(f) && f > 0 ? f : DEFAULT_FACTOR;
}
function getSceneGridMetrics() {
    const cv = globalThis.canvas;
    const dims = cv?.scene?.dimensions ?? cv?.dimensions;
    const size = Number(dims?.size ?? cv?.grid?.size) || 100;
    const distance = Number(dims?.distance ?? cv?.scene?.grid?.distance ?? cv?.grid?.distance) || 5;
    return {
        size: size > 0 ? size : 100,
        distance: distance > 0 ? distance : 5
    };
}
/* ─── Coordinate Conversion & Screen Projection ─── */
/** Convert 2D Foundry canvas coordinates `(x, y, elevation)` to 3D Canvas world coordinates `{ x, y, z }`. */
export function canvas2DTo3D(x, y, elevation = 0) {
    const f = get3DFactor();
    const { size, distance } = getSceneGridMetrics();
    const nx = Number(x) || 0;
    const ny = Number(y) || 0;
    const ne = Number(elevation) || 0;
    return {
        x: nx / f,
        y: (ne * size) / (distance * f),
        z: ny / f
    };
}
/** Convert 3D Canvas world coordinates `{ x, y, z }` back to 2D Foundry coordinates `{ x, y, elevation }`. */
export function pos3DToCanvas2D(pos) {
    const f = get3DFactor();
    const { size, distance } = getSceneGridMetrics();
    const px = Number(pos?.x) || 0;
    const py = Number(pos?.y) || 0;
    const pz = Number(pos?.z) || 0;
    return {
        x: px * f,
        y: pz * f,
        elevation: ((py * f) / size) * distance
    };
}
/**
 * Project a 3D world position `{ x, y, z }` into CSS viewport coordinates `{ x, y, z, visible, dist, scale }`.
 * Matches `levels-3d-preview/scripts/helpers/coords3d.js` while handling behind-camera clipping (`z > 1`)
 * and viewport rect offsets cleanly for `position: fixed` overlays.
 */
export function project3DToScreen(pos) {
    const L = get3DPreview();
    if (!L?._active || !L.camera || !L.THREE)
        return null;
    const dom = L.renderer?.domElement;
    if (!dom)
        return null;
    const THREE = L.THREE;
    const v = new THREE.Vector3(Number(pos.x) || 0, Number(pos.y) || 0, Number(pos.z) || 0);
    const dist = L.camera.position.distanceTo(v);
    v.project(L.camera);
    const visible = Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z) && v.z >= -1 && v.z <= 1;
    const rect = typeof dom.getBoundingClientRect === "function" ? dom.getBoundingClientRect() : null;
    const w = rect && rect.width > 0
        ? rect.width
        : ((Number(dom.width) || 1) / (Number(L.resolutionMulti) || 1));
    const h = rect && rect.height > 0
        ? rect.height
        : ((Number(dom.height) || 1) / (Number(L.resolutionMulti) || 1));
    const left = rect ? rect.left : 0;
    const top = rect ? rect.top : 0;
    const sx = left + (v.x * 0.5 + 0.5) * w;
    const sy = top + (-v.y * 0.5 + 0.5) * h;
    const { size } = getSceneGridMetrics();
    const gridNorm = Math.max(0.25, size / 100);
    const scale = dist > 1e-4 ? Math.max(0.45, Math.min(1.6, 1.35 / (dist / gridNorm))) : 1;
    return { x: sx, y: sy, z: v.z, visible, dist, scale };
}
/**
 * Project a 2D Foundry pixel diameter (`sizePx`) at a 3D surface position into screen pixels
 * (used by Blood Brush to scale its cursor ring to match 3D camera distance and FOV).
 */
export function project3DBrushDiameterPx(world2D, sizePx) {
    if (!world2D || !Number.isFinite(world2D.x) || !Number.isFinite(world2D.y))
        return null;
    const L = get3DPreview();
    if (!L?._active || !L.camera || !L.THREE)
        return null;
    const radius3d = Math.max(0.005, (Number(sizePx) || 100) * 0.5 / get3DFactor());
    const center3d = canvas2DTo3D(world2D.x, world2D.y, Number(world2D.elevation) || 0);
    const p0 = project3DToScreen(center3d);
    if (!p0 || !p0.visible)
        return null;
    // Offset along camera's right vector (or world +X fallback) so perspective foreshortening is accurate at any yaw
    let rx = 1;
    let ry = 0;
    let rz = 0;
    try {
        const right = new L.THREE.Vector3(1, 0, 0);
        if (L.camera.quaternion && typeof right.applyQuaternion === "function") {
            right.applyQuaternion(L.camera.quaternion);
            right.y = 0;
            const len = right.length();
            if (len > 1e-4) {
                rx = right.x / len;
                rz = right.z / len;
            }
        }
    }
    catch { /* fallback to +X */ }
    const p1 = project3DToScreen({
        x: center3d.x + rx * radius3d,
        y: center3d.y + ry * radius3d,
        z: center3d.z + rz * radius3d
    });
    if (!p1 || !p1.visible)
        return null;
    const pxRadius = Math.hypot(p1.x - p0.x, p1.y - p0.y);
    return Number.isFinite(pxRadius) && pxRadius > 0 ? pxRadius * 2 : null;
}
/**
 * Resolve 2D Foundry scene coordinates `(x, y, elevation)` under a client pointer position `(clientX, clientY)`
 * by raycasting through 3D Canvas's `InteractionManager`.
 */
export function raycast3DCursor(clientX, clientY) {
    const L = get3DPreview();
    if (!L?._active || !L.interactionManager)
        return null;
    const im = L.interactionManager;
    try {
        if (Number.isFinite(clientX) &&
            Number.isFinite(clientY) &&
            typeof im.screen3DtoCanvas2DWithCollision === "function") {
            const hit = im.screen3DtoCanvas2DWithCollision({ clientX, clientY });
            if (hit && Number.isFinite(hit.x) && Number.isFinite(hit.y)) {
                const elev = Number.isFinite(hit.z) ? Number(hit.z) : (Number(hit.elevation) || 0);
                return { x: Number(hit.x), y: Number(hit.y), elevation: elev };
            }
        }
    }
    catch { /* fall back to cached mouse position */ }
    const cached = im.canvas2dMousePosition;
    if (cached && Number.isFinite(cached.x) && Number.isFinite(cached.y)) {
        const elev = Number.isFinite(cached.elevation)
            ? Number(cached.elevation)
            : (Number.isFinite(cached.z) ? Number(cached.z) : 0);
        return { x: Number(cached.x), y: Number(cached.y), elevation: elev };
    }
    return null;
}
/* ─── 3D Camera Integration (Shake, Save/Restore, Focus, Pan) ─── */
/**
 * Trigger 3D Canvas's native `vfx.core.shake` from Showstopper's 2D pixel strength & duration.
 * Returns `true` if dispatched to 3D Canvas, `false` otherwise.
 */
export function shake3DCamera(strengthPx = 20, durationMs = 500, world2DPos) {
    const L = get3DPreview();
    if (!L?._active)
        return false;
    const shakeFn = L.vfx?.core?.shake ?? L.vfx?.core?.cameraShake?.shake?.bind(L.vfx.core.cameraShake);
    if (typeof shakeFn !== "function")
        return false;
    const strength3d = Math.max(0.12, Math.min(1.5, (Number(strengthPx) || 20) / 26));
    const durationSec = Math.max(0.08, (Number(durationMs) || 500) / 1000);
    let pos3d = null;
    if (world2DPos && Number.isFinite(world2DPos.x) && Number.isFinite(world2DPos.y) && L.THREE) {
        const p = canvas2DTo3D(world2DPos.x, world2DPos.y, world2DPos.elevation ?? 0);
        pos3d = new L.THREE.Vector3(p.x, p.y, p.z);
    }
    try {
        shakeFn(strength3d, durationSec, pos3d);
        return true;
    }
    catch {
        return false;
    }
}
/** Snapshot the current 3D camera position & OrbitControls target (including TacticalCamera state) for later restoration. */
export function save3DCameraState() {
    const L = get3DPreview();
    if (!L?._active || !L.camera || !L.controls?.target)
        return null;
    if (L.firstPersonMode || L.interactionManager?.isCameraLocked)
        return null;
    const p = L.camera.position;
    const t = L.controls.target;
    if (!Number.isFinite(p?.x) || !Number.isFinite(t?.x))
        return null;
    let tactical = null;
    const tc = L.tacticalCamera;
    if (tc?.engaged && tc.goal && Number.isFinite(tc.goal.x)) {
        tactical = {
            goal: { x: tc.goal.x, y: tc.goal.y, z: tc.goal.z },
            followId: tc.followId ?? null,
            goalDistance: Number.isFinite(Number(tc.goalDistance)) ? Number(tc.goalDistance) : 1,
            groundY: Number.isFinite(Number(tc.groundY)) ? Number(tc.groundY) : tc.goal.y
        };
    }
    return {
        pos: { x: p.x, y: p.y, z: p.z },
        target: { x: t.x, y: t.y, z: t.z },
        ...(tactical ? { tactical } : {})
    };
}
function durationToLerpSpeed(durationMs) {
    const ms = Math.max(120, Number(durationMs) || 600);
    // 3D Canvas lerps `pos.lerp(target, speed)` per frame (~60fps). Calibrate so 95% converges within `durationMs`.
    const frames = Math.max(4, ms / 16.67);
    const speed = 1 - Math.pow(0.04, 1 / frames);
    return Math.max(0.025, Math.min(0.35, speed));
}
function waitMs(ms) {
    return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}
/** Smoothly restore a previously saved 3D camera state (supports both Free Orbit and TacticalCamera). */
export async function restore3DCameraState(saved, durationMs = 600) {
    if (!saved)
        return false;
    const L = get3DPreview();
    if (!L?._active || !L.THREE)
        return false;
    if (L.firstPersonMode || L.interactionManager?.isCameraLocked)
        return false;
    const tc = L.tacticalCamera;
    if (saved.tactical && tc?.engaged && tc.goal) {
        tc.goal.set(saved.tactical.goal.x, saved.tactical.goal.y, saved.tactical.goal.z);
        tc.groundY = saved.tactical.groundY;
        tc.lastProbe?.copy?.(tc.goal);
        tc.goalDistance = saved.tactical.goalDistance;
        tc.followId = saved.tactical.followId;
        L.stopCameraAnimation?.();
        await waitMs(Math.min(1200, Math.max(120, Number(durationMs) || 600)));
        return true;
    }
    if (!L._animateCameraTarget)
        return false;
    const THREE = L.THREE;
    L._animateCameraTarget.cameraPosition = new THREE.Vector3(saved.pos.x, saved.pos.y, saved.pos.z);
    L._animateCameraTarget.cameraLookat = new THREE.Vector3(saved.target.x, saved.target.y, saved.target.z);
    L._animateCameraTarget.currentLookat = undefined;
    L._animateCameraTarget.speed = durationToLerpSpeed(durationMs);
    await waitMs(Math.min(1200, Math.max(120, Number(durationMs) || 600)));
    return true;
}
/**
 * Smoothly frame one or more Foundry tokens in 3D Canvas while preserving the user's current
 * camera viewing direction (azimuth & pitch) and avoiding wall/ceiling clipping.
 */
export async function focus3DCameraOnTokens(tokens, { durationMs = 800, zoomScale = 1.0 } = {}) {
    const L = get3DPreview();
    if (!L?._active || !L.camera || !L.controls?.target || !L.THREE)
        return false;
    if (L.firstPersonMode || L.interactionManager?.isCameraLocked)
        return false;
    if (!Array.isArray(tokens) || !tokens.length)
        return false;
    const THREE = L.THREE;
    const pts = [];
    let maxTokenSize = 0.08;
    for (const tok of tokens) {
        if (!tok)
            continue;
        const t3d = getToken3D(tok);
        if (t3d) {
            const mid = t3d.mid ?? t3d.mesh?.position;
            if (mid)
                pts.push(new THREE.Vector3(mid.x, mid.y, mid.z));
            maxTokenSize = Math.max(maxTokenSize, Number(t3d.w) || 0, Number(t3d.h) || 0, Number(t3d.d) || 0);
        }
        else if (tok.center) {
            const p = canvas2DTo3D(tok.center.x, tok.center.y, Number(tok.document?.elevation) || 0);
            pts.push(new THREE.Vector3(p.x, p.y, p.z));
        }
    }
    if (!pts.length)
        return false;
    const box = new THREE.Box3();
    for (const p of pts)
        box.expandByPoint(p);
    const center = box.getCenter(new THREE.Vector3());
    const span = box.getSize(new THREE.Vector3());
    const radius = Math.max(maxTokenSize * 1.15, span.length() * 0.55);
    const curDir = L.camera.position.clone().sub(L.controls.target);
    const curDist = curDir.length();
    if (curDist < 1e-4) {
        curDir.set(0.6, 0.8, 0.6).normalize();
    }
    else {
        curDir.divideScalar(curDist);
    }
    // Ensure camera stays slightly elevated above the horizon for a clear framing angle
    if (curDir.y < 0.22) {
        curDir.y = 0.35;
        curDir.normalize();
    }
    const fovRad = ((Number(L.camera.fov) || 45) * Math.PI) / 180;
    const fitDist = (radius / Math.max(0.15, Math.sin(fovRad * 0.5))) * 1.65;
    const zMul = Math.max(0.5, Math.min(3.0, Number(zoomScale) || 1));
    const minDist = Math.max(0.18, (Number(L.controls.minDistance) || 0.1) * 1.8);
    const maxDist = Math.min(18, (Number(L.controls.maxDistance) || 20) * 0.85);
    const desiredDist = Math.max(minDist, Math.min(maxDist, fitDist / zMul));
    const tc = L.tacticalCamera;
    if (tc?.engaged && tc.goal) {
        tc.followId = null;
        tc.goal.set(center.x, center.y, center.z);
        tc.groundY = center.y;
        tc.lastProbe?.copy?.(center);
        const lim = tc.limits;
        const clampedDist = lim
            ? Math.max(Number(lim.min) || minDist, Math.min(Number(lim.max) || maxDist, desiredDist))
            : desiredDist;
        tc.goalDistance = clampedDist;
        L.stopCameraAnimation?.();
        await waitMs(Math.min(1200, Math.max(120, Number(durationMs) || 800)));
        return true;
    }
    let camPos = center.clone().addScaledVector(curDir, desiredDist);
    try {
        const collision = L.interactionManager?.computeSightCollisionFrom3DPositions?.(center, camPos);
        if (collision && camPos.y < (L.BuildPanel?._clipHeight ?? Infinity)) {
            const colPt = new THREE.Vector3(collision.x, collision.y, collision.z);
            colPt.lerp(center, 0.12);
            if (colPt.distanceTo(center) >= minDist * 0.65) {
                camPos = colPt;
            }
        }
    }
    catch { /* collision query optional */ }
    L._animateCameraTarget.cameraPosition = camPos;
    L._animateCameraTarget.cameraLookat = center;
    L._animateCameraTarget.currentLookat = undefined;
    L._animateCameraTarget.speed = durationToLerpSpeed(durationMs);
    await waitMs(Math.min(1200, Math.max(120, Number(durationMs) || 800)));
    return true;
}
/** Focus the 3D camera onto a single token (used by Portrait Panel click-to-pan and explicit pan calls). */
export function pan3DCameraToToken(token) {
    const L = get3DPreview();
    if (!L?._active || !token)
        return false;
    if (typeof L.setCameraToControlled === "function") {
        try {
            L.setCameraToControlled(token);
            return true;
        }
        catch { /* fallback below */ }
    }
    if (typeof L.helpers?.animateCamera === "function") {
        try {
            L.helpers.animateCamera(token);
            return true;
        }
        catch { /* noop */ }
    }
    return false;
}
/** Delegate a Foundry `canvas.animatePan` call through `levels-3d-preview`'s camera when 3D mode is active. */
export function forwardAnimatePanTo3D(target) {
    const L = get3DPreview();
    if (!L?._active || !target || typeof target !== "object")
        return false;
    if (L.firstPersonMode || L.interactionManager?.isCameraLocked)
        return false;
    const cv = globalThis.canvas;
    if (cv?.regions?._placementContext)
        return false;
    const x = Number(target.x);
    const y = Number(target.y);
    const dest = target.dest;
    const tok = (Number.isFinite(x) && Number.isFinite(y))
        ? cv?.tokens?.placeables?.find?.((t) => t?.center && Math.abs(t.center.x - x) < 1 && Math.abs(t.center.y - y) < 1)
        : null;
    if (tok || (dest && dest.documentName === "Token")) {
        return pan3DCameraToToken(tok ?? dest);
    }
    const tile = (Number.isFinite(x) && Number.isFinite(y))
        ? cv?.tiles?.placeables?.find?.((t) => t?.center && Math.abs(t.center.x - x) < 1 && Math.abs(t.center.y - y) < 1)
        : null;
    if ((tile || (dest && dest.documentName === "Tile")) && typeof L.helpers?.animateCamera === "function") {
        L.helpers.animateCamera(tile ?? dest);
        return true;
    }
    if (Number.isFinite(x) && Number.isFinite(y) && typeof L.helpers?.animateCamera === "function") {
        L.helpers.animateCamera({ x, y });
        return true;
    }
    return false;
}
/* ─── 3D Token Transform, Jump Arc & Hit-Flash Mirroring ─── */
const _token3DOffsets = new Map();
const _hiddenTokens3D = new Map();
const _activeFlashes = new Map();
const _flashMatBaselines = new WeakMap();
let _flashRafId = null;
function _undoToken3DDelta(rec) {
    const model = rec.modelRef;
    if (!model)
        return;
    try {
        if (model.position) {
            model.position.x -= rec.dxLocal;
            model.position.y -= rec.dyLocal;
            model.position.z -= rec.dzLocal;
        }
        if (model.scale) {
            if (rec.mulX && rec.mulX !== 1)
                model.scale.x /= rec.mulX;
            if (rec.mulY && rec.mulY !== 1)
                model.scale.y /= rec.mulY;
            if (rec.mulZ && rec.mulZ !== 1)
                model.scale.z /= rec.mulZ;
        }
        if (model.rotation && rec.dRotY) {
            model.rotation.y -= rec.dRotY;
        }
    }
    catch { /* model already disposed */ }
    rec.dxLocal = 0;
    rec.dyLocal = 0;
    rec.dzLocal = 0;
    rec.mulX = 1;
    rec.mulY = 1;
    rec.mulZ = 1;
    rec.dRotY = 0;
}
function _applyToken3DRecord(tokenId, rec) {
    const t3d = getToken3D(tokenId);
    const model = t3d?.model;
    if (!t3d || !model) {
        _token3DOffsets.delete(tokenId);
        return;
    }
    if (rec.modelRef && rec.modelRef !== model) {
        // Token3D reloaded its 3D model — discard old applied deltas without touching the new model
        rec.dxLocal = 0;
        rec.dyLocal = 0;
        rec.dzLocal = 0;
        rec.mulX = 1;
        rec.mulY = 1;
        rec.mulZ = 1;
        rec.dRotY = 0;
    }
    else if (rec.modelRef === model) {
        _undoToken3DDelta(rec);
    }
    rec.modelRef = model;
    // Yield cleanly when 3D Canvas's own prone lerp or TokenAnimationHandler is actively animating `model`
    // so neither system bakes the other's mid-lerp delta into the rest pose.
    if (t3d.animateProne || t3d.animationHandler?._isAnimating) {
        return;
    }
    const isZero = Math.abs(rec.meshX) < 1e-4 &&
        Math.abs(rec.meshY) < 1e-4 &&
        Math.abs(rec.jumpLiftPx) < 1e-4 &&
        Math.abs(rec.meshScaleX) < 1e-4 &&
        Math.abs(rec.meshScaleY) < 1e-4 &&
        Math.abs(rec.meshAngle) < 1e-4;
    if (isZero) {
        _token3DOffsets.delete(tokenId);
        return;
    }
    const f = get3DFactor();
    const wx = rec.meshX / f;
    const wz = rec.meshY / f;
    const wy = Math.max(0, rec.jumpLiftPx) / f;
    // Transform world-space (wx, wz) into `token3d.mesh`'s local space (inverse Y-rotation)
    const ry = Number(t3d.mesh?.rotation?.y) || 0;
    const cos = Math.cos(ry);
    const sin = Math.sin(ry);
    const dxLocal = wx * cos - wz * sin;
    const dzLocal = wx * sin + wz * cos;
    const dyLocal = wy;
    const mulX = Math.max(0.25, Math.min(2.5, 1 + rec.meshScaleX));
    const mulY = Math.max(0.25, Math.min(2.5, 1 + rec.meshScaleY));
    const mulZ = mulX;
    const dRotY = -(rec.meshAngle * Math.PI) / 180;
    if (model.position) {
        model.position.x += dxLocal;
        model.position.y += dyLocal;
        model.position.z += dzLocal;
    }
    if (model.scale) {
        model.scale.x *= mulX;
        model.scale.y *= mulY;
        model.scale.z *= mulZ;
    }
    if (model.rotation && dRotY) {
        model.rotation.y += dRotY;
    }
    rec.dxLocal = dxLocal;
    rec.dyLocal = dyLocal;
    rec.dzLocal = dzLocal;
    rec.mulX = mulX;
    rec.mulY = mulY;
    rec.mulZ = mulZ;
    rec.dRotY = dRotY;
}
function _getOrCreateToken3DRecord(tokenId) {
    let rec = _token3DOffsets.get(tokenId);
    if (!rec) {
        rec = {
            modelRef: null,
            dxLocal: 0,
            dyLocal: 0,
            dzLocal: 0,
            mulX: 1,
            mulY: 1,
            mulZ: 1,
            dRotY: 0,
            meshX: 0,
            meshY: 0,
            meshScaleX: 0,
            meshScaleY: 0,
            meshAngle: 0,
            jumpLiftPx: 0
        };
        _token3DOffsets.set(tokenId, rec);
    }
    return rec;
}
/**
 * Mirror Showstopper's `mesh-animator` cumulative offset `{ x, y, scaleX, scaleY, angle }`
 * onto `Token3D.model` while preserving any active jump arc lift and `Token3D.setPosition()`.
 */
export function applyToken3DOffset(tokenId, offset) {
    if (!tokenId || !is3DCanvasActive())
        return;
    const rec = _getOrCreateToken3DRecord(tokenId);
    rec.meshX = Number(offset?.x) || 0;
    rec.meshY = Number(offset?.y) || 0;
    rec.meshScaleX = Number(offset?.scaleX) || 0;
    rec.meshScaleY = Number(offset?.scaleY) || 0;
    rec.meshAngle = Number(offset?.angle) || 0;
    _applyToken3DRecord(tokenId, rec);
}
/**
 * Mirror a vertical parabolic jump/hop lift (in 2D scene pixels) onto `Token3D.model.position.y`.
 */
export function setToken3DJumpLift(tokenId, liftPx) {
    if (!tokenId || !is3DCanvasActive())
        return;
    const lift = Math.max(0, Number(liftPx) || 0);
    if (lift < 1e-4 && !_token3DOffsets.has(tokenId))
        return;
    const rec = _getOrCreateToken3DRecord(tokenId);
    rec.jumpLiftPx = lift;
    _applyToken3DRecord(tokenId, rec);
}
/** Immediately reset all Showstopper transform offsets on a 3D token model. */
export function resetToken3DOffset(tokenId) {
    const rec = _token3DOffsets.get(tokenId);
    if (!rec)
        return;
    _undoToken3DDelta(rec);
    _token3DOffsets.delete(tokenId);
}
/** Reset all Showstopper transform offsets across every 3D token. */
export function resetAllToken3DOffsets() {
    for (const rec of _token3DOffsets.values()) {
        _undoToken3DDelta(rec);
    }
    _token3DOffsets.clear();
}
/**
 * Explicitly hide or restore a 3D token (used by Finishers when hiding the victim).
 * Hides `t3d.model.visible` in addition to `t3d.mesh.visible` because `Token3D.updateVisibility()`
 * unconditionally overwrites `t3d.mesh.visible` every animation frame from `alwaysVisible || token.visible`,
 * whereas `t3d.model.visible` is never overwritten by the render loop.
 */
export function setToken3DVisible(tokenId, visible) {
    if (!tokenId)
        return;
    const t3d = getToken3D(tokenId);
    if (!visible) {
        if (!t3d)
            return;
        const prev = _hiddenTokens3D.get(tokenId);
        if (t3d.model && (!prev || prev.modelRef !== t3d.model)) {
            _hiddenTokens3D.set(tokenId, {
                modelRef: t3d.model,
                origModelVisible: t3d.model.visible !== false
            });
        }
        try {
            if (t3d.model)
                t3d.model.visible = false;
            if (t3d.mesh)
                t3d.mesh.visible = false;
        }
        catch { /* ignore */ }
        return;
    }
    const saved = _hiddenTokens3D.get(tokenId);
    _hiddenTokens3D.delete(tokenId);
    if (saved?.modelRef) {
        try {
            saved.modelRef.visible = saved.origModelVisible;
        }
        catch { /* ignore */ }
    }
    if (!t3d)
        return;
    try {
        if (t3d.model && (!saved || t3d.model !== saved.modelRef)) {
            t3d.model.visible = true;
        }
        if (t3d.mesh) {
            t3d.mesh.visible = Boolean(t3d.alwaysVisible || t3d.token?.visible !== false || t3d.token?.hasPreview);
        }
    }
    catch { /* ignore */ }
}
/** Restore any 3D token models hidden via `setToken3DVisible(id, false)`. */
export function restoreAllHiddenTokens3D() {
    for (const [tokenId, saved] of [..._hiddenTokens3D]) {
        _hiddenTokens3D.delete(tokenId);
        try {
            if (saved.modelRef)
                saved.modelRef.visible = saved.origModelVisible;
            const t3d = getToken3D(tokenId);
            if (t3d?.mesh) {
                t3d.mesh.visible = Boolean(t3d.alwaysVisible || t3d.token?.visible !== false || t3d.token?.hasPreview);
            }
        }
        catch { /* ignore */ }
    }
}
function parseHexRgb01(color) {
    if (typeof color === "number" && Number.isFinite(color)) {
        return [((color >> 16) & 255) / 255, ((color >> 8) & 255) / 255, (color & 255) / 255];
    }
    if (typeof color === "string") {
        const clean = color.trim().replace(/^#/, "");
        if (clean.length === 3) {
            return [
                parseInt(clean[0] + clean[0], 16) / 255,
                parseInt(clean[1] + clean[1], 16) / 255,
                parseInt(clean[2] + clean[2], 16) / 255
            ];
        }
        if (clean.length >= 6) {
            const n = parseInt(clean.slice(0, 6), 16);
            if (Number.isFinite(n)) {
                return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
            }
        }
    }
    return [1, 1, 1];
}
function _restoreFlashEntry(flash) {
    for (const e of flash.entries) {
        const base = _flashMatBaselines.get(e.mat);
        if (base) {
            base.count = Math.max(0, base.count - 1);
            if (base.count > 0)
                continue; // another token is still flashing this shared material
            _flashMatBaselines.delete(e.mat);
        }
        try {
            if (e.kind === "emissive" && e.mat?.emissive) {
                e.mat.emissive.setRGB(e.r, e.g, e.b);
                e.mat.emissiveIntensity = e.emissiveIntensity;
            }
            else if (e.kind === "color" && e.mat?.color) {
                e.mat.color.setRGB(e.r, e.g, e.b);
            }
        }
        catch { /* material disposed */ }
    }
}
function _tickFlashes3D() {
    _flashRafId = null;
    if (!_activeFlashes.size || !is3DCanvasActive()) {
        stopAllFlashes3D();
        return;
    }
    const now = simNowMs();
    for (const [tokenId, flash] of [..._activeFlashes]) {
        const t3d = getToken3D(tokenId);
        if (!t3d || t3d.model !== flash.modelRef) {
            _restoreFlashEntry(flash);
            _activeFlashes.delete(tokenId);
            continue;
        }
        const u = Math.min(1, (now - flash.startMs) / flash.durationMs);
        if (u >= 1) {
            _restoreFlashEntry(flash);
            _activeFlashes.delete(tokenId);
            continue;
        }
        const k = flash.intensity * (1 - u) * (1 - u);
        const basicBoost = 1 + k * 1.4;
        for (const e of flash.entries) {
            try {
                if (e.kind === "emissive" && e.mat?.emissive) {
                    e.mat.emissive.setRGB(e.r + (flash.colorR - e.r) * k, e.g + (flash.colorG - e.g) * k, e.b + (flash.colorB - e.b) * k);
                    e.mat.emissiveIntensity = Math.max(e.emissiveIntensity, k * 1.45);
                }
                else if (e.kind === "color" && e.mat?.color) {
                    // Allow HDR overbright (> 1.0) so white hit-flashes visibly illuminate white MeshBasicMaterial standup tokens
                    e.mat.color.setRGB((e.r + (flash.colorR - e.r) * k * 0.8) * basicBoost, (e.g + (flash.colorG - e.g) * k * 0.8) * basicBoost, (e.b + (flash.colorB - e.b) * k * 0.8) * basicBoost);
                }
            }
            catch { /* ignore */ }
        }
    }
    if (_activeFlashes.size && typeof requestAnimationFrame === "function") {
        _flashRafId = requestAnimationFrame(_tickFlashes3D);
    }
}
/**
 * Play a brief emissive/tint hit-flash on a 3D token model (mirrors `mesh-animator.mts` `flashMeshLocal`).
 */
export function flashToken3D(tokenId, { color = "#ffffff", duration = 90, intensity = 0.72 } = {}) {
    if (!tokenId || !is3DCanvasActive())
        return false;
    const t3d = getToken3D(tokenId);
    if (!t3d?.model)
        return false;
    const existing = _activeFlashes.get(tokenId);
    let entries;
    if (existing && existing.modelRef === t3d.model) {
        // Reuse original captured material colors so overlapping flashes never bake flash tint into base
        entries = existing.entries;
    }
    else {
        if (existing)
            _restoreFlashEntry(existing);
        entries = [];
        const seen = new Set();
        t3d.model.traverse?.((child) => {
            if (!child?.isMesh || !child.material)
                return;
            const mats = Array.isArray(child.material) ? child.material : [child.material];
            for (const m of mats) {
                if (!m || seen.has(m))
                    continue;
                seen.add(m);
                const shared = _flashMatBaselines.get(m);
                if (shared) {
                    shared.count++;
                    entries.push({
                        mat: m,
                        kind: shared.kind,
                        r: shared.r,
                        g: shared.g,
                        b: shared.b,
                        emissiveIntensity: shared.emissiveIntensity
                    });
                    continue;
                }
                if (m.emissive && typeof m.emissive.setRGB === "function") {
                    const r = Number.isFinite(Number(m.emissive.r)) ? Number(m.emissive.r) : 0;
                    const g = Number.isFinite(Number(m.emissive.g)) ? Number(m.emissive.g) : 0;
                    const b = Number.isFinite(Number(m.emissive.b)) ? Number(m.emissive.b) : 0;
                    const emissiveIntensity = Number.isFinite(Number(m.emissiveIntensity)) ? Number(m.emissiveIntensity) : 1;
                    _flashMatBaselines.set(m, { kind: "emissive", r, g, b, emissiveIntensity, count: 1 });
                    entries.push({ mat: m, kind: "emissive", r, g, b, emissiveIntensity });
                }
                else if (m.color && typeof m.color.setRGB === "function") {
                    const r = Number.isFinite(Number(m.color.r)) ? Number(m.color.r) : 1;
                    const g = Number.isFinite(Number(m.color.g)) ? Number(m.color.g) : 1;
                    const b = Number.isFinite(Number(m.color.b)) ? Number(m.color.b) : 1;
                    _flashMatBaselines.set(m, { kind: "color", r, g, b, emissiveIntensity: 0, count: 1 });
                    entries.push({ mat: m, kind: "color", r, g, b, emissiveIntensity: 0 });
                }
            }
        });
    }
    if (!entries.length)
        return false;
    const [colorR, colorG, colorB] = parseHexRgb01(color);
    const effIntensity = Math.max(0.05, Math.min(1, Number(intensity) || 0.72));
    const durationMs = Math.max(40, Number(duration) || 90);
    _activeFlashes.set(tokenId, {
        tokenId,
        modelRef: t3d.model,
        entries,
        colorR,
        colorG,
        colorB,
        intensity: effIntensity,
        startMs: simNowMs(),
        durationMs
    });
    if (_flashRafId === null && typeof requestAnimationFrame === "function") {
        _flashRafId = requestAnimationFrame(_tickFlashes3D);
    }
    return true;
}
export function stopAllFlashes3D() {
    if (_flashRafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(_flashRafId);
    }
    _flashRafId = null;
    for (const flash of _activeFlashes.values()) {
        _restoreFlashEntry(flash);
    }
    _activeFlashes.clear();
}
let _bloodSource = null;
let _bloodGroup = null;
let _bloodAtlasCanvas = null;
let _bloodAtlasTex = null;
let _bloodFallbackGeo = null;
const _bloodDecals = new Map(); // stainId -> ProjectedDecal | THREE.Mesh
const _bloodPreviewDecals = [];
let _bloodLayerSeq = 0;
/** Register Showstopper's blood store & procedural atlas callbacks (called from `blood/entry.mts`). */
export function registerBlood3DSource(source) {
    _bloodSource = source;
    if (is3DCanvasActive()) {
        _bindBloodChangeHook();
    }
    if (is3DCanvasSceneReady()) {
        syncBlood3DFromStore();
    }
}
function _parseStainHex(hex) {
    const m = /^#?([0-9a-f]{6})([0-9a-f]{2})?/i.exec(String(hex || "").trim());
    if (!m)
        return { hexInt: 0xa51414, alpha: 0.85 };
    return {
        hexInt: parseInt(m[1], 16),
        alpha: m[2] ? parseInt(m[2], 16) / 255 : 1
    };
}
function _stainAtlasCellIndex(st) {
    const kind = st.t === 5
        ? (BLOOD_FP_SUBTYPES[st.fp] ?? "footprint")
        : (BLOOD_KIND_BY_TYPE[st.t] ?? "splat");
    const entry = BLOOD_LAYOUT[kind] ?? BLOOD_LAYOUT.splat;
    const seed = (Number(st.seed) || Number(st.i) || 1) >>> 0;
    // Lightweight deterministic hash matching variant spread
    let h = (seed ^ 0x9e3779b9) >>> 0;
    h = Math.imul(h ^ (h >>> 16), 0x85ebca6b) >>> 0;
    h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
    h = (h ^ (h >>> 16)) >>> 0;
    return entry.base + (h % entry.count);
}
function _stainUvRect(st) {
    const idx = _stainAtlasCellIndex(st);
    const col = idx % BLOOD_COLS;
    const row = Math.floor(idx / BLOOD_COLS);
    const uw = 1 / BLOOD_COLS;
    const vh = 1 / BLOOD_ROWS;
    // Tiny 1-texel inset prevents mipmap/bilinear bleed across neighboring atlas cells
    const padU = 1 / (BLOOD_COLS * BLOOD_CELL_PX);
    const padV = 1 / (BLOOD_ROWS * BLOOD_CELL_PX);
    return [col * uw + padU, row * vh + padV, uw - padU * 2, vh - padV * 2];
}
function _ensureBloodAtlasTexture(THREE) {
    if (_bloodAtlasTex)
        return _bloodAtlasTex;
    if (!_bloodSource || typeof document === "undefined")
        return null;
    const atlases = _bloodSource.getMaskAtlas?.();
    if (!atlases?.mask)
        return null;
    const w = BLOOD_COLS * BLOOD_CELL_PX;
    const h = BLOOD_ROWS * BLOOD_CELL_PX;
    const cv = document.createElement("canvas");
    cv.width = w;
    cv.height = h;
    const ctx = cv.getContext("2d");
    if (!ctx)
        return null;
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(atlases.mask, 0, 0, atlases.mask.width, atlases.mask.height, 0, 0, w, h);
    if (atlases.detail) {
        ctx.save();
        ctx.globalCompositeOperation = "source-atop";
        ctx.globalAlpha = 0.32;
        ctx.drawImage(atlases.detail, 0, 0, atlases.detail.width, atlases.detail.height, 0, 0, w, h);
        ctx.restore();
    }
    _bloodAtlasCanvas = cv;
    const tex = new THREE.CanvasTexture(cv);
    // Keep top-left origin matching Canvas2D so `(local.xz + 0.5)` maps directly without vertical inversion
    tex.flipY = false;
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.generateMipmaps = false;
    tex.minFilter = THREE.LinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.needsUpdate = true;
    _bloodAtlasTex = tex;
    return tex;
}
function _ensureBloodGroup(L) {
    if (_bloodGroup && _bloodGroup.parent === L.scene)
        return _bloodGroup;
    _disposeBloodGroup();
    const group = new L.THREE.Group();
    group.name = "showstopper-blood-3d";
    group.userData.ignoreHover = true;
    group.userData.noIntersect = true;
    L.scene.add(group);
    _bloodGroup = group;
    return group;
}
function _disposeBloodHandle(handle) {
    if (!handle)
        return;
    try {
        if (typeof handle.dispose === "function") {
            handle.dispose();
        }
        else {
            handle.removeFromParent?.();
            handle.geometry?.dispose?.();
            if (handle.material) {
                if (Array.isArray(handle.material))
                    handle.material.forEach((m) => m?.dispose?.());
                else
                    handle.material.dispose?.();
            }
        }
    }
    catch { /* ignore */ }
}
function _disposeBloodGroup() {
    for (const h of _bloodDecals.values())
        _disposeBloodHandle(h);
    _bloodDecals.clear();
    for (const h of _bloodPreviewDecals)
        _disposeBloodHandle(h);
    _bloodPreviewDecals.length = 0;
    if (_bloodGroup) {
        try {
            _bloodGroup.removeFromParent?.();
        }
        catch { /* ignore */ }
        _bloodGroup = null;
    }
    if (_bloodFallbackGeo) {
        try {
            _bloodFallbackGeo.dispose?.();
        }
        catch { /* ignore */ }
        _bloodFallbackGeo = null;
    }
    _bloodLayerSeq = 0;
}
function _isStainOnViewedLevel(st) {
    if (!st?.lvl)
        return true;
    const cv = globalThis.canvas;
    const curLvl = cv?.level?.id;
    if (!curLvl || !cv?.scene?.levels || cv.scene.levels.size <= 1)
        return true;
    return String(st.lvl) === String(curLvl);
}
function _resolveBloodSurface3DY(L, st, fallbackY, cache) {
    const im = L.interactionManager;
    if (typeof im?.computeSightCollision !== "function")
        return fallbackY;
    const { distance } = getSceneGridMetrics();
    const sx = Number(st.x) || 0;
    const sy = Number(st.y) || 0;
    const baseElev = Number.isFinite(Number(st.e)) ? Number(st.e) : 0;
    const cacheKey = cache ? `${Math.round(sx / 8)},${Math.round(sy / 8)},${Math.round(baseElev * 10)}` : "";
    if (cache && cache.has(cacheKey))
        return cache.get(cacheKey);
    let resolved = fallbackY;
    try {
        const hit = im.computeSightCollision({ x: sx, y: sy, z: baseElev + distance * 0.75 }, { x: sx, y: sy, z: baseElev - distance * 0.75 }, "move");
        if (hit && Number.isFinite(hit.y))
            resolved = Number(hit.y);
    }
    catch { /* fallback to document elevation */ }
    if (cache)
        cache.set(cacheKey, resolved);
    return resolved;
}
function _updateBloodDecalVisual(handle, st) {
    if (!handle)
        return;
    const { hexInt, alpha: colorAlpha } = _parseStainHex(st.c);
    const opacity = Math.max(0.05, Math.min(1, (Number(st.a) || 0.85) * colorAlpha));
    try {
        if (handle.material && typeof handle.material === "object") {
            if (handle.material.opacity !== opacity)
                handle.material.opacity = opacity;
            if (typeof handle.material.color?.setHex === "function")
                handle.material.color.setHex(hexInt);
        }
        else {
            if ("opacity" in handle && handle.opacity !== opacity)
                handle.opacity = opacity;
            if (typeof handle.color?.setHex === "function")
                handle.color.setHex(hexInt);
        }
    }
    catch { /* ignore */ }
}
function _createBloodDecal3D(L, group, tex, st, immediate = false, surfaceCache) {
    const THREE = L.THREE;
    const f = get3DFactor();
    const { size: gridPx } = getSceneGridMetrics();
    const size3d = Math.max(0.02, (Number(st.s) || 80) / f);
    const pos = canvas2DTo3D(Number(st.x) || 0, Number(st.y) || 0, Number(st.e) || 0);
    const y3d = _resolveBloodSurface3DY(L, st, pos.y, surfaceCache);
    const { hexInt, alpha: colorAlpha } = _parseStainHex(st.c);
    const opacity = Math.max(0.05, Math.min(1, (Number(st.a) || 0.85) * colorAlpha));
    const rotY = -(Number(st.r) || 0);
    const uvRect = _stainUvRect(st);
    const ProjectedDecal = L.vfx?.render?.ProjectedDecal;
    const caps = L.vfx?.render?.capabilities;
    const quality = L.vfx?.core?.getQuality?.();
    const pixelBlocked = Boolean(globalThis.canvas?.scene?.getFlag?.(LEVELS_3D_ID, "pixel"));
    const canProject = Boolean(ProjectedDecal &&
        caps &&
        caps.enabled !== false &&
        !caps.failed &&
        !pixelBlocked &&
        (caps.decals || quality?.decals));
    if (canProject) {
        try {
            // Keep projection box thin vertically + full angleFade so blood hugs ground relief
            // without bleeding vertical red streaks onto standing 3D tokens or adjacent walls.
            const depth = Math.max(0.032, Math.min(0.09, (gridPx / f) * 0.30));
            const fadeIn = immediate ? 0 : Math.min(0.6, Math.max(0, (Number(st.f) || 140) / 1000));
            const decal = new ProjectedDecal({
                position: new THREE.Vector3(pos.x, y3d, pos.z),
                size: size3d,
                depth,
                rotation: rotY,
                color: hexInt,
                opacity,
                blending: "normal",
                texture: tex,
                uvRect,
                pattern: "texture",
                fade: 0.45,
                angleFade: 1.0,
                life: Infinity,
                fadeIn
            });
            group.add(decal);
            return decal;
        }
        catch {
            // EffectsPass may not have attached decalScene yet or WebGL decal pool threw — fall back to flat quad
        }
    }
    // Fallback when 3D Canvas depth decals are disabled (e.g. Low quality / pixel mode):
    // lightweight textured quad floating 3mm above the floor surface
    const geo = new THREE.PlaneGeometry(1, 1);
    geo.rotateX(-Math.PI / 2);
    const uv = geo.attributes.uv;
    const [u0, v0, uw, vh] = uvRect;
    // PlaneGeometry UV after rotateX(-PI/2): (0,1)->top-left, (1,1)->top-right, (0,0)->bot-left, (1,0)->bot-right
    uv.setXY(0, u0, v0);
    uv.setXY(1, u0 + uw, v0);
    uv.setXY(2, u0, v0 + vh);
    uv.setXY(3, u0 + uw, v0 + vh);
    uv.needsUpdate = true;
    const mat = new THREE.MeshBasicMaterial({
        map: tex,
        color: hexInt,
        transparent: true,
        opacity,
        depthWrite: false,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -2
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.set(pos.x, y3d + 0.002 + ((_bloodLayerSeq++ % 64) * 0.00004), pos.z);
    mesh.scale.set(size3d, 1, size3d);
    mesh.rotation.y = rotY;
    mesh.renderOrder = 4;
    mesh.raycast = () => { };
    mesh.userData.ignoreHover = true;
    mesh.userData.noIntersect = true;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    group.add(mesh);
    return mesh;
}
/**
 * Rebuild or incrementally synchronize all 3D blood decals from `BloodStore`.
 * Skips snow stains (`m === 2`) because 3D Canvas renders its own volumetric 3D snow system.
 */
export function syncBlood3DFromStore(opts = {}) {
    const L = get3DPreview();
    if (!is3DCanvasSceneReady() || !_bloodSource)
        return;
    const store = _bloodSource.getStore?.();
    if (!store || !Array.isArray(store.stains)) {
        _disposeBloodGroup();
        return;
    }
    // Clear live brush previews whenever store mutates (they are now committed stains)
    if (_bloodPreviewDecals.length) {
        for (const h of _bloodPreviewDecals)
            _disposeBloodHandle(h);
        _bloodPreviewDecals.length = 0;
    }
    if (opts.kind === "clear") {
        _disposeBloodGroup();
        if (!store.stains.length)
            return;
    }
    if (opts.kind === "remove" && Array.isArray(opts.ids)) {
        for (const id of opts.ids) {
            const h = _bloodDecals.get(id);
            if (h) {
                _disposeBloodHandle(h);
                _bloodDecals.delete(id);
            }
        }
        return;
    }
    const tex = _ensureBloodAtlasTexture(L.THREE);
    if (!tex)
        return;
    const group = _ensureBloodGroup(L);
    // Filter to blood stains visible on the current level, capped at the most recent MAX_3D_BLOOD_DECALS
    const bloodStains = [];
    for (let i = 0; i < store.stains.length; i++) {
        const st = store.stains[i];
        if (!st || (Number(st.m) || 0) !== 0)
            continue;
        if (!_isStainOnViewedLevel(st))
            continue;
        bloodStains.push(st);
    }
    const start = bloodStains.length > MAX_3D_BLOOD_DECALS ? bloodStains.length - MAX_3D_BLOOD_DECALS : 0;
    const wantedIds = new Set();
    const surfaceCache = new Map();
    for (let i = start; i < bloodStains.length; i++) {
        const st = bloodStains[i];
        wantedIds.add(st.i);
        const existing = _bloodDecals.get(st.i);
        if (!existing) {
            const handle = _createBloodDecal3D(L, group, tex, st, Boolean(opts.immediate), surfaceCache);
            if (handle)
                _bloodDecals.set(st.i, handle);
        }
        else {
            // Reflect in-place alpha/color changes (e.g. rain-wash fading or flag reconciliation)
            _updateBloodDecalVisual(existing, st);
        }
    }
    for (const [id, handle] of [..._bloodDecals]) {
        if (!wantedIds.has(id)) {
            _disposeBloodHandle(handle);
            _bloodDecals.delete(id);
        }
    }
}
/** Preview live Blood Brush stroke stains in 3D before `pointerup` commits them to `BloodStore`. */
export function previewBloodStains3D(defs) {
    if (!Array.isArray(defs) || !defs.length || !is3DCanvasSceneReady() || !_bloodSource)
        return;
    const L = get3DPreview();
    const tex = _ensureBloodAtlasTexture(L.THREE);
    if (!tex)
        return;
    const group = _ensureBloodGroup(L);
    for (const st of defs) {
        if (!st || (Number(st.m) || 0) !== 0)
            continue;
        if (_bloodPreviewDecals.length >= 240)
            break;
        const h = _createBloodDecal3D(L, group, tex, st, true);
        if (h)
            _bloodPreviewDecals.push(h);
    }
}
/* ─── Pooled 3D Ballistic Blood Particles ─── */
let _pPoints = null;
let _pGeo = null;
let _pMat = null;
let _pPositions = null;
let _pColors = null;
let _pVelX = null;
let _pVelY = null;
let _pVelZ = null;
let _pAge = null;
let _pLife = null;
let _pGrav = null;
let _pFloorY = null;
let _pCount = 0;
let _pRafId = null;
let _pLastMs = 0;
let _pDropTex = null;
function _ensureParticleDropTexture(THREE) {
    if (_pDropTex)
        return _pDropTex;
    if (typeof document === "undefined" || typeof THREE?.CanvasTexture !== "function")
        return null;
    const cv = document.createElement("canvas");
    cv.width = 32;
    cv.height = 32;
    const ctx = cv.getContext("2d");
    if (!ctx || typeof ctx.createRadialGradient !== "function")
        return null;
    const g = ctx.createRadialGradient(16, 16, 2, 16, 16, 15);
    g.addColorStop(0, "rgba(255,255,255,1)");
    g.addColorStop(0.65, "rgba(255,255,255,0.95)");
    g.addColorStop(0.88, "rgba(255,255,255,0.35)");
    g.addColorStop(1, "rgba(255,255,255,0)");
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 32, 32);
    const tex = new THREE.CanvasTexture(cv);
    tex.needsUpdate = true;
    _pDropTex = tex;
    return tex;
}
function _ensureParticles3D(L) {
    if (_pPoints && _pPoints.parent === L.scene)
        return true;
    stopBloodParticles3D();
    const THREE = L.THREE;
    if (!THREE)
        return false;
    _pPositions = new Float32Array(MAX_3D_PARTICLES * 3);
    _pColors = new Float32Array(MAX_3D_PARTICLES * 3);
    _pVelX = new Float32Array(MAX_3D_PARTICLES);
    _pVelY = new Float32Array(MAX_3D_PARTICLES);
    _pVelZ = new Float32Array(MAX_3D_PARTICLES);
    _pAge = new Float32Array(MAX_3D_PARTICLES);
    _pLife = new Float32Array(MAX_3D_PARTICLES);
    _pGrav = new Float32Array(MAX_3D_PARTICLES);
    _pFloorY = new Float32Array(MAX_3D_PARTICLES);
    _pCount = 0;
    _pGeo = new THREE.BufferGeometry();
    const posAttr = new THREE.BufferAttribute(_pPositions, 3);
    const colAttr = new THREE.BufferAttribute(_pColors, 3);
    if (typeof posAttr.setUsage === "function" && THREE.DynamicDrawUsage !== undefined) {
        posAttr.setUsage(THREE.DynamicDrawUsage);
        colAttr.setUsage(THREE.DynamicDrawUsage);
    }
    _pGeo.setAttribute("position", posAttr);
    _pGeo.setAttribute("color", colAttr);
    _pGeo.setDrawRange(0, 0);
    const { size: gridPx } = getSceneGridMetrics();
    const f = get3DFactor();
    const dropTex = _ensureParticleDropTexture(THREE);
    _pMat = new THREE.PointsMaterial({
        size: Math.max(0.005, (gridPx / f) * 0.068),
        ...(dropTex ? { map: dropTex, alphaTest: 0.05 } : {}),
        vertexColors: true,
        transparent: true,
        opacity: 0.92,
        depthWrite: false,
        sizeAttenuation: true
    });
    _pPoints = new THREE.Points(_pGeo, _pMat);
    _pPoints.name = "showstopper-blood-particles-3d";
    _pPoints.frustumCulled = false;
    _pPoints.raycast = () => { };
    _pPoints.userData.ignoreHover = true;
    _pPoints.userData.noIntersect = true;
    L.scene.add(_pPoints);
    return true;
}
function _tickBloodParticles3D(nowMs) {
    _pRafId = null;
    if (!_pCount || !is3DCanvasSceneReady() || !_pPoints || !_pPositions || !_pColors || !_pVelX || !_pVelY || !_pVelZ || !_pAge || !_pLife || !_pGrav || !_pFloorY) {
        if (_pGeo)
            _pGeo.setDrawRange(0, 0);
        return;
    }
    const rawDt = _pLastMs > 0 ? Math.min(0.05, Math.max(0.001, (nowMs - _pLastMs) / 1000)) : 0.016;
    _pLastMs = nowMs;
    const dt = rawDt * getTimeScale();
    const drag = Math.max(0, 1 - 1.6 * dt);
    let i = 0;
    while (i < _pCount) {
        _pAge[i] += dt;
        if (_pAge[i] >= _pLife[i]) {
            const last = --_pCount;
            if (i < last) {
                const i3 = i * 3;
                const l3 = last * 3;
                _pPositions[i3] = _pPositions[l3];
                _pPositions[i3 + 1] = _pPositions[l3 + 1];
                _pPositions[i3 + 2] = _pPositions[l3 + 2];
                _pColors[i3] = _pColors[l3];
                _pColors[i3 + 1] = _pColors[l3 + 1];
                _pColors[i3 + 2] = _pColors[l3 + 2];
                _pVelX[i] = _pVelX[last];
                _pVelY[i] = _pVelY[last];
                _pVelZ[i] = _pVelZ[last];
                _pAge[i] = _pAge[last];
                _pLife[i] = _pLife[last];
                _pGrav[i] = _pGrav[last];
                _pFloorY[i] = _pFloorY[last];
            }
            continue;
        }
        const i3 = i * 3;
        _pVelY[i] -= _pGrav[i] * dt;
        _pVelX[i] *= drag;
        _pVelZ[i] *= drag;
        _pPositions[i3] += _pVelX[i] * dt;
        _pPositions[i3 + 1] += _pVelY[i] * dt;
        _pPositions[i3 + 2] += _pVelZ[i] * dt;
        if (_pPositions[i3 + 1] < _pFloorY[i]) {
            _pPositions[i3 + 1] = _pFloorY[i];
            _pVelX[i] *= 0.25;
            _pVelY[i] = 0;
            _pVelZ[i] *= 0.25;
        }
        i++;
    }
    _pGeo.attributes.position.needsUpdate = true;
    _pGeo.attributes.color.needsUpdate = true;
    _pGeo.setDrawRange(0, _pCount);
    if (_pCount > 0 && typeof requestAnimationFrame === "function") {
        _pRafId = requestAnimationFrame(_tickBloodParticles3D);
    }
    else {
        _pLastMs = 0;
    }
}
/**
 * Spawn a 3D ballistic blood spray burst inside `levels-3d-preview`'s Three.js scene.
 */
export function spawnBloodParticles3D(payload = {}) {
    if (!is3DCanvasSceneReady())
        return false;
    const L = get3DPreview();
    if (!_ensureParticles3D(L))
        return false;
    if (!_pPositions || !_pColors || !_pVelX || !_pVelY || !_pVelZ || !_pAge || !_pLife || !_pGrav || !_pFloorY)
        return false;
    const f = get3DFactor();
    const { size: gridPx } = getSceneGridMetrics();
    const elev = Number.isFinite(Number(payload.elevation)) ? Number(payload.elevation) : 0;
    const base3d = canvas2DTo3D(Number(payload.x) || 0, Number(payload.y) || 0, elev);
    const floorY = _resolveBloodSurface3DY(L, { x: payload.x, y: payload.y, e: elev }, base3d.y);
    const size3d = Math.min(2.0, Math.max(0.03, (Number(payload.size) || 100) / f));
    const originY = floorY + (payload.isStepPuff ? size3d * 0.08 : Math.max(size3d * 0.45, (gridPx / f) * 0.4));
    const { hexInt } = _parseStainHex(payload.color);
    // Convert sRGB stain hex into linear space for Three.js vertex colors so drops stay deep arterial red instead of neon pink
    const r = Math.pow(((hexInt >> 16) & 255) / 255, 2.2);
    const g = Math.pow(((hexInt >> 8) & 255) / 255, 2.2);
    const b = Math.pow((hexInt & 255) / 255, 2.2);
    const rawCount = payload.isStepPuff ? 14 : Math.max(12, Math.min(90, Math.round(Number(payload.count) || 48)));
    const hasDir = payload.dir != null && Number.isFinite(Number(payload.dir));
    const baseDir = hasDir ? Number(payload.dir) : 0;
    for (let k = 0; k < rawCount; k++) {
        if (_pCount >= MAX_3D_PARTICLES)
            break;
        const idx = _pCount++;
        const i3 = idx * 3;
        const a = hasDir ? baseDir + (Math.random() - 0.5) * 1.4 : Math.random() * TAU;
        const horizSpeed = size3d * (payload.isStepPuff ? (0.9 + Math.random() * 1.4) : (1.8 + Math.random() * 3.8));
        const vertSpeed = size3d * (payload.isStepPuff ? (0.8 + Math.random() * 1.1) : (1.5 + Math.random() * 2.8));
        _pPositions[i3] = base3d.x + (Math.random() - 0.5) * size3d * 0.25;
        _pPositions[i3 + 1] = originY + (Math.random() - 0.5) * size3d * 0.2;
        _pPositions[i3 + 2] = base3d.z + (Math.random() - 0.5) * size3d * 0.25;
        const shade = 0.72 + Math.random() * 0.38;
        _pColors[i3] = Math.min(1, r * shade);
        _pColors[i3 + 1] = Math.min(1, g * shade);
        _pColors[i3 + 2] = Math.min(1, b * shade);
        _pVelX[idx] = Math.cos(a) * horizSpeed;
        _pVelY[idx] = vertSpeed;
        _pVelZ[idx] = Math.sin(a) * horizSpeed;
        _pAge[idx] = 0;
        _pLife[idx] = payload.isStepPuff ? (0.28 + Math.random() * 0.28) : (0.38 + Math.random() * 0.52);
        _pGrav[idx] = size3d * 9.5;
        _pFloorY[idx] = floorY + 0.004;
    }
    _pGeo.attributes.position.needsUpdate = true;
    _pGeo.attributes.color.needsUpdate = true;
    _pGeo.setDrawRange(0, _pCount);
    if (_pRafId === null && typeof requestAnimationFrame === "function") {
        _pLastMs = performance.now();
        _pRafId = requestAnimationFrame(_tickBloodParticles3D);
    }
    return true;
}
export function stopBloodParticles3D() {
    if (_pRafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(_pRafId);
    }
    _pRafId = null;
    _pLastMs = 0;
    _pCount = 0;
    if (_pPoints) {
        try {
            _pPoints.removeFromParent?.();
        }
        catch { /* ignore */ }
        _pPoints = null;
    }
    if (_pGeo) {
        try {
            _pGeo.dispose?.();
        }
        catch { /* ignore */ }
        _pGeo = null;
    }
    if (_pMat) {
        try {
            _pMat.dispose?.();
        }
        catch { /* ignore */ }
        _pMat = null;
    }
    _pPositions = null;
    _pColors = null;
    _pVelX = null;
    _pVelY = null;
    _pVelZ = null;
    _pAge = null;
    _pLife = null;
    _pGrav = null;
    _pFloorY = null;
}
/* ─── Teardown & Lifecycle Hooks ─── */
export function teardown3DIntegration({ disposeAtlas = false } = {}) {
    _unbindBloodChangeHook();
    resetAllToken3DOffsets();
    restoreAllHiddenTokens3D();
    stopAllFlashes3D();
    _disposeBloodGroup();
    stopBloodParticles3D();
    if (disposeAtlas && _bloodAtlasTex) {
        try {
            _bloodAtlasTex.dispose?.();
        }
        catch { /* ignore */ }
        _bloodAtlasTex = null;
        _bloodAtlasCanvas = null;
    }
    if (disposeAtlas && _pDropTex) {
        try {
            _pDropTex.dispose?.();
        }
        catch { /* ignore */ }
        _pDropTex = null;
    }
}
let _hooksRegistered = false;
let _bloodChangeBound = false;
function _onShowstopperBloodChanged(ev) {
    if (!is3DCanvasSceneReady())
        return;
    if (ev?.sceneId && globalThis.canvas?.scene?.id && ev.sceneId !== globalThis.canvas.scene.id)
        return;
    syncBlood3DFromStore({ kind: ev?.kind, ids: ev?.ids ?? null, immediate: false });
}
/**
 * Bind `showstopperBloodChanged` ONLY while 3D Canvas is active so 2D-only users preserve
 * `BloodStore._bloodChanged`'s zero-allocation fast-path when `Hooks.events.showstopperBloodChanged` is empty.
 */
function _bindBloodChangeHook() {
    if (_bloodChangeBound)
        return;
    const H = globalThis.Hooks;
    if (typeof H?.on !== "function")
        return;
    _bloodChangeBound = true;
    H.on("showstopperBloodChanged", _onShowstopperBloodChanged);
}
function _unbindBloodChangeHook() {
    if (!_bloodChangeBound)
        return;
    const H = globalThis.Hooks;
    _bloodChangeBound = false;
    try {
        H?.off?.("showstopperBloodChanged", _onShowstopperBloodChanged);
    }
    catch { /* ignore */ }
}
function _bindLifecycleHooks() {
    if (_hooksRegistered)
        return;
    const H = globalThis.Hooks;
    if (typeof H?.on !== "function")
        return;
    _hooksRegistered = true;
    H.once("init", () => {
        registerAPI("levels3d", {
            isInstalled: is3DCanvasInstalled,
            isActive: is3DCanvasActive,
            isSceneReady: is3DCanvasSceneReady,
            getPreview: get3DPreview,
            getToken3D,
            canvas2DTo3D,
            pos3DToCanvas2D,
            project3DToScreen,
            projectBrushDiameter: project3DBrushDiameterPx,
            raycast3DCursor,
            shakeCamera: shake3DCamera,
            saveCamera: save3DCameraState,
            restoreCamera: restore3DCameraState,
            focusTokens: focus3DCameraOnTokens,
            panToToken: pan3DCameraToToken,
            forwardAnimatePan: forwardAnimatePanTo3D,
            syncBlood: () => syncBlood3DFromStore({ immediate: true }),
            spawnBloodParticles: spawnBloodParticles3D
        });
    });
    H.on("3DCanvasToggleMode", (active) => {
        if (active) {
            _bindBloodChangeHook();
        }
        else {
            teardown3DIntegration({ disposeAtlas: true });
        }
    });
    H.on("3DCanvasSceneReady", () => {
        // Scene (or level inside 3D Canvas) finished building: sync existing blood stains into 3D
        _bindBloodChangeHook();
        _disposeBloodGroup();
        stopBloodParticles3D();
        resetAllToken3DOffsets();
        restoreAllHiddenTokens3D();
        stopAllFlashes3D();
        syncBlood3DFromStore({ immediate: true });
    });
    H.on("canvasTearDown", () => {
        teardown3DIntegration({ disposeAtlas: true });
    });
}
_bindLifecycleHooks();
