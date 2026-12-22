import { registerAPI } from "../core/runtime.mjs";
import { MODULE_ID } from "../config.mjs";
import { registerRawHandler, emitRaw } from "../core/socket-manager.mjs";
import { CanvasEffect, canvasEffects } from "../core/effect-manager.mjs";
import { EASINGS as MESH_EASING, parseHexRgb } from "../core/math-utils.mjs";
import { getTokenScaledDeltaMS } from "../core/time-dilation.mjs";
import { is3DCanvasActive, applyToken3DOffset, resetToken3DOffset, flashToken3D } from "../integrations/levels-3d.mjs";
/* ─── Easing & Offset State ─── */
function unwrapShortestAngle(deg) {
    if (!Number.isFinite(deg))
        return 0;
    let a = deg % 360;
    if (a > 180)
        a -= 360;
    else if (a <= -180)
        a += 360;
    return a;
}
let _seq = 0;
// Cumulative mesh position offset and deformation per token (all channels are deltas from 0)
const activeOffsets = new Map(); // tokenId → { x, y, scaleX, scaleY, angle }
// Last mesh position and base scale written by us. Core (Token#_refreshPosition)
// overwrites mesh.position with the true token position on actor updates (e.g. HP change)
// and on every movement frame, wiping out visual offsets. Any discrepancy between
// mesh.position and this map signals that offset tracking is stale and must be re-anchored
// rather than subtracting the old delta.
const lastWritten = new Map(); // tokenId → { x, y, baseScaleX, baseScaleY }
// Animations on the same token run strictly sequentially so tickers never overlap
// on a single mesh and shared offset state.
const tokenQueues = new Map(); // tokenId → Promise
const tokenCancelGen = new Map(); // tokenId → number (bumped on immediate duration<=0 reset)
// Tracks ONLY mesh-animator's own active tween/reset effect per token so
// `resetMeshPosition` never kills unrelated effects (e.g. an active FinisherRunner) on that token.
const activeMeshEffects = new Map(); // tokenId → CanvasEffect
function clearOffsetState(tokenId, token) {
    activeOffsets.delete(tokenId);
    lastWritten.delete(tokenId);
    if (token)
        token._ssMeshAnimOffset = null;
}
function getOffset(tokenId) {
    if (!activeOffsets.has(tokenId)) {
        activeOffsets.set(tokenId, { x: 0, y: 0, scaleX: 0, scaleY: 0, angle: 0 });
    }
    return activeOffsets.get(tokenId);
}
function isZeroOffset(offset) {
    return !offset
        || (offset.x === 0 && offset.y === 0 && offset.scaleX === 0 && offset.scaleY === 0 && offset.angle === 0);
}
function getWritten(token, tokenId, mesh, offset) {
    let written = lastWritten.get(tokenId);
    const curBaseX = token?._ssBaseScaleX ?? (mesh?.scale?.x ?? 1) / Math.max(0.15, 1 + (offset?.scaleX || 0));
    const curBaseY = token?._ssBaseScaleY ?? (mesh?.scale?.y ?? 1) / Math.max(0.15, 1 + (offset?.scaleY || 0));
    if (!written) {
        written = {
            x: mesh?.position?.x ?? 0,
            y: mesh?.position?.y ?? 0,
            baseScaleX: curBaseX,
            baseScaleY: curBaseY
        };
        lastWritten.set(tokenId, written);
    }
    else if ((offset?.scaleX || 0) === 0 && (offset?.scaleY || 0) === 0) {
        written.baseScaleX = token?._ssBaseScaleX ?? mesh?.scale?.x ?? written.baseScaleX;
        written.baseScaleY = token?._ssBaseScaleY ?? mesh?.scale?.y ?? written.baseScaleY;
    }
    return written;
}
/* ─── Deformation & Hit Flash ─── */
function applyDeformToMesh(token, mesh, written, offset) {
    const sx = 1 + (offset.scaleX || 0);
    const sy = 1 + (offset.scaleY || 0);
    const ang = offset.angle || 0;
    const js = token._ssJumpState;
    const ps = token._ssPerspState;
    if (js) {
        const perspScale = Number(token._ssPerspScale) || 1;
        if (js.baseScaleX != null && js.baseScaleY != null) {
            mesh.scale.set(js.baseScaleX * (js.scaleX ?? 1) * perspScale * Math.max(0.15, sx), js.baseScaleY * (js.scaleY ?? 1) * perspScale * Math.max(0.15, sy));
        }
        const baseAngle = token.document?.lockRotation ? 0 : (token.document?.rotation ?? 0);
        mesh.angle = baseAngle + (js.tiltAngle || 0) + ang;
    }
    else if (ps) {
        const pScale = Number(ps.scale) || 1;
        const bx = ps.baseScaleX ?? token._ssBaseScaleX ?? written.baseScaleX ?? 1;
        const by = ps.baseScaleY ?? token._ssBaseScaleY ?? written.baseScaleY ?? 1;
        mesh.scale.set(bx * pScale * Math.max(0.15, sx), by * pScale * Math.max(0.15, sy));
        const baseAngle = token.document?.lockRotation ? 0 : (token.document?.rotation ?? 0);
        mesh.angle = baseAngle + ang;
    }
    else {
        const bx = token._ssBaseScaleX ?? written.baseScaleX ?? mesh.scale.x;
        const by = token._ssBaseScaleY ?? written.baseScaleY ?? mesh.scale.y;
        mesh.scale.set(bx * Math.max(0.15, sx), by * Math.max(0.15, sy));
        const baseAngle = token.document?.lockRotation ? 0 : (token.document?.rotation ?? 0);
        mesh.angle = baseAngle + ang;
    }
}
function flashMeshLocal({ tokenId, color = "#ffffff", duration = 90, intensity = 0.72 } = {}) {
    if (!canvas?.ready)
        return;
    const token = canvas.tokens?.get(tokenId);
    const mesh = token?.mesh;
    if (!token || !mesh || mesh.destroyed)
        return;
    let effIntensity = Math.max(0, Math.min(1, Number(intensity) || 0.72));
    try {
        if (canvas?.photosensitiveMode || game?.settings?.get?.("core", "photosensitiveMode")) {
            effIntensity = Math.min(0.25, effIntensity * 0.35);
        }
    }
    catch { /* ignore */ }
    if (effIntensity <= 0.01)
        return;
    const dur = Math.max(30, Number(duration) || 90);
    if (is3DCanvasActive()) {
        flashToken3D(tokenId, { color, duration: dur, intensity: effIntensity });
    }
    const [r, g, b] = parseHexRgb(color);
    // Native Foundry v14 token ring: softly flash the rim in the impact color
    if (token.ring?.enabled && typeof token.ring.flashColor === "function") {
        try {
            const cObj = foundry?.utils?.Color?.from ? foundry.utils.Color.from(color) : color;
            token.ring.flashColor(cObj, { duration: Math.round(dur * 1.6) });
        }
        catch { /* ignore */ }
    }
    const filter = new PIXI.ColorMatrixFilter();
    const mat = [
        1, 0, 0, 0, 0,
        0, 1, 0, 0, 0,
        0, 0, 1, 0, 0,
        0, 0, 0, 1, 0
    ];
    filter.matrix = mat;
    const applyStrength = (k) => {
        const boost = 1 + k * 1.15;
        const tintMix = k * 0.38;
        const keep = boost * (1 - tintMix * 0.35);
        mat[0] = keep;
        mat[4] = r * tintMix;
        mat[6] = keep;
        mat[9] = g * tintMix;
        mat[12] = keep;
        mat[14] = b * tintMix;
    };
    applyStrength(effIntensity);
    const prev = mesh.filters;
    mesh.filters = prev?.length ? [...prev, filter] : [filter];
    let elapsedMs = 0;
    const effect = new CanvasEffect(`mesh-flash-${tokenId}-${++_seq}`, { tokenId });
    let cleaned = false;
    const cleanup = () => {
        if (cleaned)
            return;
        cleaned = true;
        if (mesh && !mesh.destroyed) {
            const next = mesh.filters?.filter((f) => f !== filter);
            mesh.filters = next?.length ? next : null;
        }
        filter.destroy?.();
    };
    const tick = () => {
        if (effect.stopped || mesh.destroyed || token.mesh !== mesh) {
            effect.complete();
            return;
        }
        elapsedMs += getTokenScaledDeltaMS(token, 16.6667);
        const t = Math.min(1, elapsedMs / dur);
        if (t >= 1) {
            effect.complete();
            return;
        }
        const decay = (1 - t) * (1 - t);
        applyStrength(effIntensity * decay);
    };
    const attachedTicker = canvas.app?.ticker;
    effect.addDisposer(() => {
        attachedTicker?.remove?.(tick);
        cleanup();
    });
    attachedTicker?.add?.(tick);
}
/* ─── Per-Token Animation Queue & Tweening ─── */
/**
 * Enqueue a task on a token's animation queue so the next task starts only after
 * the previous one finishes (or is cancelled).
 */
function enqueueTokenTask(tokenId, fn) {
    const gen = tokenCancelGen.get(tokenId) ?? 0;
    const prev = tokenQueues.get(tokenId) ?? Promise.resolve();
    const task = prev.catch(() => { }).then(() => {
        if ((tokenCancelGen.get(tokenId) ?? 0) !== gen)
            return;
        return fn();
    });
    tokenQueues.set(tokenId, task);
    // Swallow rejections on the fire-and-forget chain (raw socket handlers are not
    // awaited): a synchronous throw inside a task won't trigger an unhandled rejection,
    // while callers that explicitly await the returned promise still receive the error.
    task.catch(() => { }).finally(() => {
        if (tokenQueues.get(tokenId) === task)
            tokenQueues.delete(tokenId);
    });
    return task;
}
function enqueueMeshAnimation(data) {
    return enqueueTokenTask(data.tokenId, () => animateMeshLocal(data));
}
// Smooth resets (`duration > 0`) go through the token queue so they run after the
// preceding animation completes. Immediate resets (`duration <= 0`, e.g. emergency
// cancellation on `_halt()`/`_dispose()`) cancel active + pending queued tasks
// immediately and restore the mesh synchronously so zero tickers or offsets leak.
function enqueueMeshReset(data) {
    const dur = Number(data.duration) || 0;
    if (dur <= 0) {
        tokenCancelGen.set(data.tokenId, (tokenCancelGen.get(data.tokenId) ?? 0) + 1);
        return resetMeshPosition(data.tokenId, 0, data.options ?? {});
    }
    return enqueueTokenTask(data.tokenId, () => resetMeshPosition(data.tokenId, dur, data.options ?? {}));
}
function animateMeshLocal(data) {
    const token = canvas.tokens.get(data.tokenId);
    // Token missing (deleted mid-animation) — clean up its maps, otherwise stale
    // {x, y} entries would linger until scene change (cleanup otherwise runs only on canvasTearDown)
    if (!token?.mesh) {
        activeOffsets.delete(data.tokenId);
        lastWritten.delete(data.tokenId);
        return Promise.resolve();
    }
    const { mesh } = token;
    const props = data.props ?? {};
    const options = data.options ?? {};
    const tokenId = data.tokenId;
    const durationMs = Math.max(1, Number(options.duration) || 500);
    const ease = MESH_EASING[options.easing] || MESH_EASING.linear;
    const offset = getOffset(tokenId);
    token._ssMeshAnimOffset = offset;
    const written = getWritten(token, tokenId, mesh, offset);
    // Normalize supported cumulative deltas: x, y, scale (uniform), scaleX, scaleY, angle
    const dx = Number(props.x) || 0;
    const dy = Number(props.y) || 0;
    const uniScale = Number(props.scale) || 0;
    const dSX = (Number(props.scaleX) || 0) + uniScale;
    const dSY = (Number(props.scaleY) || 0) + uniScale;
    const dAng = Number(props.angle) || 0;
    // Optional transient mid-flight choreography channels (all zero at t=0 and t=1,
    // except spinDeg whose non-360 remainder folds cleanly into angle while full turns
    // normalize out at completion without visual snap).
    const arcX = Number(options.arcX) || 0;
    const arcY = Number(options.arcY) || 0;
    const jumpHeight = Number(options.jumpHeight) || 0;
    const jumpScale = Number(options.jumpScale) || 0;
    const peakScaleX = Number(options.peakScaleX) || 0;
    const peakScaleY = Number(options.peakScaleY) || 0;
    const peakAngle = Number(options.peakAngle) || 0;
    const spinDeg = Number(options.spinDeg) || 0;
    const hasPosProps = Boolean(dx || dy || arcX || arcY || jumpHeight);
    const hasDeformProps = Boolean(dSX || dSY || dAng || jumpScale || peakScaleX || peakScaleY || peakAngle || spinDeg);
    // done() resolves on both natural completion (complete()) and cancellation
    // (stop(): stopForToken / canvasTearDown) — awaiting callers never hang.
    const effect = new CanvasEffect(`mesh-anim-${tokenId}-${++_seq}`, { tokenId });
    activeMeshEffects.set(tokenId, effect);
    if (!hasPosProps && !hasDeformProps) {
        if (activeMeshEffects.get(tokenId) === effect)
            activeMeshEffects.delete(tokenId);
        effect.complete();
        return effect.done();
    }
    let elapsedMs = 0;
    const startCenter = token.center ?? { x: mesh.position.x - offset.x, y: mesh.position.y - offset.y };
    const baseCenterX = startCenter.x;
    const baseCenterY = startCenter.y;
    const applied = { x: 0, y: 0, scaleX: 0, scaleY: 0, angle: 0 };
    const tick = () => {
        if (effect.stopped)
            return;
        // Mesh destroyed (token deleted) or recreated by core (texture change)
        // mid-animation: nowhere to write position, and throwing inside a ticker callback
        // would repeat every frame and permanently jam the token queue (done() would never
        // resolve). Drop the animation: zero out tracked offsets — the new mesh starts clean —
        // and complete the effect.
        if (mesh.destroyed || token.mesh !== mesh) {
            offset.x = 0;
            offset.y = 0;
            offset.scaleX = 0;
            offset.scaleY = 0;
            offset.angle = 0;
            lastWritten.delete(tokenId);
            if (is3DCanvasActive())
                resetToken3DOffset(tokenId);
            effect.complete();
            return;
        }
        if (!token._ssJumpState && !token._ssPerspState && (mesh.position.x !== written.x || mesh.position.y !== written.y)) {
            const curCenter = token.center;
            const movedOnMap = Boolean(token._animation) || !curCenter
                || Math.abs(curCenter.x - baseCenterX) > 0.5
                || Math.abs(curCenter.y - baseCenterY) > 0.5;
            if (movedOnMap) {
                offset.x = 0;
                offset.y = 0;
                offset.scaleX = 0;
                offset.scaleY = 0;
                offset.angle = 0;
                applyDeformToMesh(token, mesh, written, offset);
                if (is3DCanvasActive())
                    resetToken3DOffset(tokenId);
                written.x = mesh.position.x;
                written.y = mesh.position.y;
                effect.complete();
                return;
            }
            mesh.position.x = curCenter.x + offset.x;
            mesh.position.y = curCenter.y + offset.y;
        }
        elapsedMs += getTokenScaledDeltaMS(token, 16.6667);
        const tNorm = Math.min(elapsedMs / durationMs, 1);
        const eased = tNorm >= 1 ? 1 : ease(tNorm);
        const sinT = tNorm >= 1 ? 0 : Math.sin(Math.PI * tNorm);
        const sinE = tNorm >= 1 ? 0 : Math.sin(Math.PI * Math.max(0, Math.min(1, eased)));
        const targetX = dx * eased + arcX * sinE;
        const targetY = dy * eased + arcY * sinE - jumpHeight * sinT;
        const targetSX = dSX * eased + (peakScaleX + jumpScale) * sinT;
        const targetSY = dSY * eased + (peakScaleY + jumpScale) * sinT;
        const targetAng = dAng * eased + peakAngle * sinT + spinDeg * eased;
        if (hasPosProps) {
            const diffX = targetX - applied.x;
            const diffY = targetY - applied.y;
            mesh.position.x += diffX;
            mesh.position.y += diffY;
            offset.x += diffX;
            offset.y += diffY;
            applied.x = targetX;
            applied.y = targetY;
        }
        if (hasDeformProps) {
            const diffSX = targetSX - applied.scaleX;
            const diffSY = targetSY - applied.scaleY;
            const diffAng = targetAng - applied.angle;
            offset.scaleX += diffSX;
            offset.scaleY += diffSY;
            offset.angle += diffAng;
            applied.scaleX = targetSX;
            applied.scaleY = targetSY;
            applied.angle = targetAng;
        }
        if (hasDeformProps || offset.scaleX !== 0 || offset.scaleY !== 0 || offset.angle !== 0) {
            applyDeformToMesh(token, mesh, written, offset);
        }
        if (is3DCanvasActive()) {
            applyToken3DOffset(tokenId, offset);
        }
        if (hasPosProps || (!token._ssJumpState && !token._ssPerspState)) {
            written.x = mesh.position.x;
            written.y = mesh.position.y;
        }
        if (tNorm >= 1) {
            // Strip full 360-degree spin revolutions cleanly on completion (visually identical mod 360)
            if (spinDeg !== 0) {
                const fullTurns = Math.trunc(spinDeg / 360) * 360;
                if (fullTurns !== 0)
                    offset.angle -= fullTurns;
            }
            // Snap tiny floating-point residuals near zero
            if (Math.abs(offset.scaleX) < 1e-5)
                offset.scaleX = 0;
            if (Math.abs(offset.scaleY) < 1e-5)
                offset.scaleY = 0;
            if (Math.abs(offset.angle) < 1e-4)
                offset.angle = 0;
            if (hasDeformProps)
                applyDeformToMesh(token, mesh, written, offset);
            if (is3DCanvasActive())
                applyToken3DOffset(tokenId, offset);
            effect.complete();
        }
    };
    effect.addDisposer(() => {
        canvas.app.ticker.remove(tick);
        if (activeMeshEffects.get(tokenId) === effect)
            activeMeshEffects.delete(tokenId);
    });
    canvas.app.ticker.add(tick);
    return effect.done();
}
/**
 * Smoothly return a token's mesh position and deformation to zero over `duration` ms.
 * `duration = 0` resets immediately. Returns a completion promise — the token queue
 * awaits it so subsequent tasks never start on top of a running reset tween.
 * Supports optional return choreography arcs (`easing`, `arcX`, `arcY`, `jumpHeight`,
 * `jumpScale`, `peakScaleX`, `peakScaleY`, `peakAngle`, `spinDeg`).
 */
function resetMeshPosition(tokenId, duration = 0, options = {}) {
    const token = canvas.tokens.get(tokenId);
    if (!token?.mesh) {
        activeOffsets.delete(tokenId);
        lastWritten.delete(tokenId);
        return Promise.resolve();
    }
    // Cancel only active mesh-animator tween/reset on this token (never kill unrelated FinisherRunner/flash effects)
    const prevMeshEff = activeMeshEffects.get(tokenId);
    if (prevMeshEff) {
        activeMeshEffects.delete(tokenId);
        prevMeshEff.stop();
    }
    const { mesh } = token;
    const offset = activeOffsets.get(tokenId);
    if (isZeroOffset(offset)) {
        clearOffsetState(tokenId, token);
        return Promise.resolve();
    }
    token._ssMeshAnimOffset = offset;
    const written = getWritten(token, tokenId, mesh, offset);
    if (!token._ssJumpState && !token._ssPerspState && (mesh.position.x !== written.x || mesh.position.y !== written.y)) {
        const curCenter = token.center;
        const movedOnMap = Boolean(token._animation) || !curCenter;
        if (movedOnMap) {
            offset.x = 0;
            offset.y = 0;
            offset.scaleX = 0;
            offset.scaleY = 0;
            offset.angle = 0;
            applyDeformToMesh(token, mesh, written, offset);
            clearOffsetState(tokenId, token);
            return Promise.resolve();
        }
        mesh.position.x = curCenter.x + offset.x;
        mesh.position.y = curCenter.y + offset.y;
    }
    if (duration <= 0) {
        mesh.position.x -= offset.x;
        mesh.position.y -= offset.y;
        offset.x = 0;
        offset.y = 0;
        offset.scaleX = 0;
        offset.scaleY = 0;
        offset.angle = 0;
        applyDeformToMesh(token, mesh, written, offset);
        if (is3DCanvasActive())
            resetToken3DOffset(tokenId);
        clearOffsetState(tokenId, token);
        return Promise.resolve();
    }
    const startX = offset.x;
    const startY = offset.y;
    const startSX = offset.scaleX;
    const startSY = offset.scaleY;
    const spinDeg = Number(options?.spinDeg) || 0;
    // Unwrap start angle to shortest turn toward 0 unless an explicit spin is requested
    const startAng = spinDeg === 0 ? unwrapShortestAngle(offset.angle) : offset.angle;
    const arcX = Number(options?.arcX) || 0;
    const arcY = Number(options?.arcY) || 0;
    const jumpHeight = Number(options?.jumpHeight) || 0;
    const jumpScale = Number(options?.jumpScale) || 0;
    const peakScaleX = Number(options?.peakScaleX) || 0;
    const peakScaleY = Number(options?.peakScaleY) || 0;
    const peakAngle = Number(options?.peakAngle) || 0;
    const startCenter = token.center ?? { x: mesh.position.x - offset.x, y: mesh.position.y - offset.y };
    const baseCenterX = startCenter.x;
    const baseCenterY = startCenter.y;
    let elapsedMs = 0;
    const ease = MESH_EASING[options?.easing] || MESH_EASING.easeOutCubic;
    const effect = new CanvasEffect(`mesh-reset-${tokenId}-${++_seq}`, { tokenId });
    activeMeshEffects.set(tokenId, effect);
    const tick = () => {
        if (effect.stopped)
            return;
        if (mesh.destroyed || token.mesh !== mesh) {
            offset.x = 0;
            offset.y = 0;
            offset.scaleX = 0;
            offset.scaleY = 0;
            offset.angle = 0;
            lastWritten.delete(tokenId);
            effect.complete();
            return;
        }
        if (!token._ssJumpState && !token._ssPerspState && (mesh.position.x !== written.x || mesh.position.y !== written.y)) {
            const curCenter = token.center;
            const movedOnMap = Boolean(token._animation) || !curCenter
                || Math.abs(curCenter.x - baseCenterX) > 0.5
                || Math.abs(curCenter.y - baseCenterY) > 0.5;
            if (movedOnMap) {
                offset.x = 0;
                offset.y = 0;
                offset.scaleX = 0;
                offset.scaleY = 0;
                offset.angle = 0;
                applyDeformToMesh(token, mesh, written, offset);
                written.x = mesh.position.x;
                written.y = mesh.position.y;
                effect.complete();
                return;
            }
            mesh.position.x = curCenter.x + offset.x;
            mesh.position.y = curCenter.y + offset.y;
        }
        elapsedMs += getTokenScaledDeltaMS(token, 16.6667);
        const tNorm = Math.min(elapsedMs / duration, 1);
        const eased = tNorm >= 1 ? 1 : ease(tNorm);
        const rem = 1 - eased;
        const sinT = tNorm >= 1 ? 0 : Math.sin(Math.PI * tNorm);
        const sinE = tNorm >= 1 ? 0 : Math.sin(Math.PI * Math.max(0, Math.min(1, eased)));
        const targetX = startX * rem + arcX * sinE;
        const targetY = startY * rem + arcY * sinE - jumpHeight * sinT;
        const diffX = targetX - offset.x;
        const diffY = targetY - offset.y;
        mesh.position.x += diffX;
        mesh.position.y += diffY;
        offset.x = targetX;
        offset.y = targetY;
        offset.scaleX = startSX * rem + (peakScaleX + jumpScale) * sinT;
        offset.scaleY = startSY * rem + (peakScaleY + jumpScale) * sinT;
        offset.angle = startAng * rem + peakAngle * sinT + spinDeg * eased;
        applyDeformToMesh(token, mesh, written, offset);
        if (is3DCanvasActive())
            applyToken3DOffset(tokenId, offset);
        written.x = mesh.position.x;
        written.y = mesh.position.y;
        if (tNorm >= 1) {
            mesh.position.x -= offset.x;
            mesh.position.y -= offset.y;
            offset.x = 0;
            offset.y = 0;
            offset.scaleX = 0;
            offset.scaleY = 0;
            offset.angle = 0;
            applyDeformToMesh(token, mesh, written, offset);
            if (is3DCanvasActive())
                resetToken3DOffset(tokenId);
            clearOffsetState(tokenId, token);
            effect.complete();
        }
    };
    effect.addDisposer(() => {
        canvas.app.ticker.remove(tick);
        if (activeMeshEffects.get(tokenId) === effect)
            activeMeshEffects.delete(tokenId);
    });
    canvas.app.ticker.add(tick);
    return effect.done();
}
/* ─── Socket Handlers & Public API ─── */
Hooks.on('canvasTearDown', () => {
    canvasEffects.stopAll();
    activeMeshEffects.clear();
    activeOffsets.clear();
    lastWritten.clear();
    tokenQueues.clear();
    tokenCancelGen.clear();
});
// Animations are broadcast to other clients over the raw socket channel (which does not
// echo back to the sender). Locally the animation runs directly, and its promise resolves
// upon actual completion — allowing `await` to serialize choreography phases.
function _isValidSocketSender(senderId) {
    return Boolean(senderId && globalThis.game?.users?.get?.(senderId));
}
registerRawHandler("meshAnim", (data, senderId) => {
    if (!_isValidSocketSender(senderId))
        return;
    enqueueMeshAnimation(data);
});
registerRawHandler("meshReset", (data, senderId) => {
    if (!_isValidSocketSender(senderId))
        return;
    enqueueMeshReset(data);
});
registerRawHandler("meshFlash", (data, senderId) => {
    if (!_isValidSocketSender(senderId))
        return;
    flashMeshLocal(data);
});
Hooks.once("init", () => {
    // Preserve active visual mesh offsets across core Token#_refreshPosition calls
    // (e.g. actor/resource updates during pauses between finisher choreography segments),
    // even when token-movement is disabled.
    try {
        if (typeof globalThis.libWrapper?.register === "function"
            && typeof globalThis.foundry?.canvas?.placeables?.Token?.prototype?._refreshPosition === "function") {
            globalThis.libWrapper.register(MODULE_ID, "foundry.canvas.placeables.Token.prototype._refreshPosition", function (wrapped, ...args) {
                const res = wrapped.apply(this, args);
                if (!this?.destroyed && this.mesh && !this.mesh.destroyed && !this._animation && !this._ssJumpState && !this._ssPerspState) {
                    const off = this.id ? activeOffsets.get(this.id) : null;
                    if (off && (off.x || off.y)) {
                        const c = this.center;
                        if (c) {
                            this.mesh.position.set(c.x + off.x, c.y + off.y);
                            const w = lastWritten.get(this.id);
                            if (w) {
                                w.x = this.mesh.position.x;
                                w.y = this.mesh.position.y;
                            }
                        }
                    }
                }
                return res;
            }, "WRAPPER");
        }
    }
    catch { /* libWrapper optional in Node smoke harnesses */ }
    registerAPI("meshAnim", {
        async animate(token, props, options = {}) {
            const tokenId = token?.id ?? token?.document?.id;
            if (!tokenId)
                return;
            const payload = { tokenId, props, options };
            if (!options.local)
                emitRaw("meshAnim", payload);
            return enqueueMeshAnimation(payload);
        },
        flash(token, options = {}) {
            const tokenId = token?.id ?? token?.document?.id;
            if (!tokenId)
                return;
            const payload = {
                tokenId,
                color: options.color ?? "#ffffff",
                duration: options.duration ?? 90,
                intensity: options.intensity ?? 0.72
            };
            if (!options.local)
                emitRaw("meshFlash", payload);
            flashMeshLocal(payload);
        },
        /** Reset token position and mesh deformation (`duration = 0` immediately, `> 0` smoothly).
         *  Queued per token: subsequent `animate` calls wait for the reset to complete.
         *  `local: true` skips raw broadcast (for systems that already run synchronously across clients). */
        async reset(token, duration = 0, options = {}) {
            const tokenId = token?.id ?? token?.document?.id;
            if (!tokenId)
                return;
            if (!options.local)
                emitRaw("meshReset", { tokenId, duration, options });
            return enqueueMeshReset({ tokenId, duration, options });
        },
        getOffset(token) {
            const tokenId = token?.id ?? token?.document?.id;
            const off = tokenId ? activeOffsets.get(tokenId) : null;
            return off ? { x: off.x, y: off.y, scaleX: off.scaleX, scaleY: off.scaleY, angle: off.angle } : null;
        }
    });
});
