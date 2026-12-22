/**
 * Close-dodge ("on the razor's edge") slow-motion cinematic layer & JB2A Sequencer VFX.
 *
 * Triggered when an attack misses by 1–2 below target AC and the defender has no shield
 * (physical shield or active Shield spell). Orchestrates:
 *  - Multiplayer-synced local time-dilation layers (`timeController.set` -> `snap` / `reset`)
 *    so any rolling client (player or GM) can trigger combat slow-mo safely without
 *    mutating GM-only global slow-mo permissions or clobbering active manual slow-mo.
 *  - Optional JB2A VFX via Sequencer (`Sequencer.Database.entryExists`-guarded, synced
 *    natively across clients by Sequencer and slowed automatically by time-dilation):
 *      * Reflex shimmer & air-ring puff on dodge start (`jb2a.shimmer`, `jb2a.smoke.puff.ring`)
 *      * Melee wind-shear lines (`jb2a.wind_lines`, `jb2a.smoke.puff.side`)
 *      * Ranged / firearm air gust & shockwave (`jb2a.gust_of_wind`, `jb2a.soundwave`)
 *  - Seamless integration with Automated Animations (AA): AA's own JB2A strikes &
 *    projectiles slow down mid-flight in lockstep with the dodge and snap back on exit.
 */
import { getSocket, registerSocketHandler } from "../core/socket-manager.mjs";
import { timeController } from "../core/time-dilation.mjs";
const CLOSE_DODGE_TIME_HANDLER = "attackCloseDodgeTime";
const JB2A_REFLEX_SHIMMER = [
    "jb2a.shimmer.01.blue",
    "jb2a.glint.blue.few"
];
const JB2A_STEP_PUFF = [
    "jb2a.smoke.puff.ring.01.white",
    "jb2a.smoke.puff.ring.02.white",
    "jb2a.smoke.puff.side.02.white",
    "jb2a.smoke.puff.side.grey"
];
const JB2A_LANDING_PUFF = [
    "jb2a.smoke.puff.ring.02.white",
    "jb2a.smoke.puff.ring.01.white",
    "jb2a.smoke.puff.side.grey"
];
const JB2A_MELEE_WIND = [
    "jb2a.wind_lines.01.01",
    "jb2a.wind_lines.01.02",
    "jb2a.wind_lines.01"
];
const JB2A_MELEE_WAKE = [
    "jb2a.smoke.puff.side.02.white",
    "jb2a.smoke.puff.side.grey"
];
const JB2A_RANGED_GUST = [
    "jb2a.gust_of_wind.veryfast",
    "jb2a.wind_lines.01.01",
    "jb2a.wind_lines.01"
];
const JB2A_RANGED_SHOCKWAVE = [
    "jb2a.soundwave.01.blue",
    "jb2a.soundwave.02.blue",
    "jb2a.impact.010.blue"
];
let _seq = 0;
const _activeLayerIds = new Set();
let _handlersRegistered = false;
function isPhotosensitiveMode() {
    try {
        return Boolean(globalThis.canvas?.photosensitiveMode
            || globalThis.game?.settings?.get?.("core", "photosensitiveMode"));
    }
    catch {
        return false;
    }
}
function hasLiveTicker() {
    return typeof requestAnimationFrame === "function"
        && Boolean(globalThis.canvas?.app?.ticker);
}
function resolveFirstJb2a(candidates) {
    const Seq = globalThis.Sequencer;
    if (typeof globalThis.Sequence === "undefined" || !Seq?.Database?.entryExists) {
        return null;
    }
    for (const path of candidates) {
        try {
            if (Seq.Database.entryExists(path))
                return path;
        }
        catch {
            /* ignore malformed db query */
        }
    }
    return null;
}
/**
 * Simulation-clock wait that respects global time dilation inside Foundry (and runs on
 * real wall-clock time when `token` is in the time-dilation ignore list) and falls
 * back cleanly to wall-clock setTimeout inside headless Node smoke tests.
 */
export function simWait(ms, token) {
    const delay = Math.max(0, Number(ms) || 0);
    if (delay <= 0)
        return Promise.resolve();
    if (hasLiveTicker()) {
        if (token !== undefined && token !== null) {
            return timeController.waitForToken(token, delay);
        }
        return timeController.wait(delay);
    }
    return new Promise((resolve) => setTimeout(resolve, delay));
}
/* -------------------------------------------------------------------------- */
/* Multiplayer-Synced Local Time-Dilation Layer                               */
/* -------------------------------------------------------------------------- */
function handleCloseDodgeTimeLocal(data) {
    if (!data || typeof data !== "object")
        return;
    if (data.sceneId && globalThis.canvas?.scene?.id && data.sceneId !== globalThis.canvas.scene.id)
        return;
    const id = String(data.id ?? "attack-close-dodge");
    const action = data.action;
    const live = hasLiveTicker();
    if (action === "enter") {
        const scale = Math.max(0.08, Math.min(0.6, Number(data.scale) || 0.20));
        const duration = live ? Math.max(0, Number(data.duration) || 85) : 0;
        const ttl = Math.max(600, Math.min(5000, Number(data.ttl) || 2600));
        const tint = Number.isFinite(Number(data.tint)) ? Number(data.tint) : 0x3a7bd5;
        let tintAlpha = Math.max(0, Math.min(0.55, Number(data.tintAlpha ?? 0.34)));
        if (isPhotosensitiveMode()) {
            tintAlpha = Math.min(0.16, tintAlpha * 0.45);
        }
        _activeLayerIds.add(id);
        void timeController.set(scale, {
            id,
            priority: 4,
            duration,
            easing: "easeOutCubic",
            tint,
            tintAlpha,
            ttl,
            sfx: data.sfx === false ? false : "enter",
            local: true,
            broadcast: false
        });
        return;
    }
    if (action === "snap") {
        _activeLayerIds.delete(id);
        const duration = live ? Math.max(0, Number(data.duration) || 230) : 0;
        const peakScale = Math.max(1.1, Math.min(2.4, Number(data.peakScale) || 1.78));
        // Never snap-accelerate out of a manual GM slow-mo layer that was already active
        const hasOtherLayers = timeController.getLayers().some((l) => l.id !== id);
        if (hasOtherLayers) {
            void timeController.reset({
                id,
                duration: live ? Math.min(180, duration) : 0,
                easing: "easeOutCubic",
                sfx: false,
                local: true,
                broadcast: false
            });
        }
        else {
            void timeController.snap(peakScale, {
                id,
                duration,
                easing: "easeOutCubic",
                sfx: data.sfx === false ? false : "exit",
                local: true,
                broadcast: false
            });
        }
        return;
    }
    if (action === "reset") {
        _activeLayerIds.delete(id);
        const duration = live ? Math.max(0, Number(data.duration) || 160) : 0;
        void timeController.reset({
            id,
            duration,
            easing: "easeOutCubic",
            sfx: false,
            local: true,
            broadcast: false
        });
    }
}
export function createCloseDodgeSession() {
    const uid = globalThis.game?.user?.id ?? "local";
    const id = `attack-close-dodge-${uid}-${++_seq}`;
    let entered = false;
    let released = false;
    let sessionSceneId = null;
    return {
        id,
        enter(opts = {}) {
            if (entered)
                return;
            entered = true;
            released = false;
            sessionSceneId = globalThis.canvas?.scene?.id ?? null;
            getSocket().executeForEveryone(CLOSE_DODGE_TIME_HANDLER, {
                action: "enter",
                id,
                sceneId: sessionSceneId,
                scale: opts.scale ?? 0.20,
                duration: opts.duration ?? 85,
                tint: opts.tint ?? 0x3a7bd5,
                tintAlpha: opts.tintAlpha ?? 0.34,
                ttl: opts.ttl ?? 2600,
                sfx: opts.sfx !== false
            });
        },
        snap(opts = {}) {
            if (!entered || released)
                return;
            released = true;
            getSocket().executeForEveryone(CLOSE_DODGE_TIME_HANDLER, {
                action: "snap",
                id,
                sceneId: sessionSceneId,
                peakScale: opts.peakScale ?? 1.78,
                duration: opts.duration ?? 230,
                sfx: opts.sfx !== false
            });
        },
        cleanup(duration = 160) {
            if (!entered || released)
                return;
            released = true;
            getSocket().executeForEveryone(CLOSE_DODGE_TIME_HANDLER, {
                action: "reset",
                id,
                sceneId: sessionSceneId,
                duration
            });
        }
    };
}
export function resetAllCloseDodgeLayers() {
    for (const id of [..._activeLayerIds]) {
        void timeController.reset({
            id,
            duration: 0,
            local: true,
            broadcast: false
        });
    }
    _activeLayerIds.clear();
}
/* -------------------------------------------------------------------------- */
/* Pure JB2A Sequencer VFX (Auto-Synced Across Clients & Time-Dilation Aware) */
/* -------------------------------------------------------------------------- */
export function playCloseDodgeReflexVFX(_token2, pos, _side, _opts = {}) {
    if (!pos?.c2)
        return;
    const shimmerPath = resolveFirstJb2a(JB2A_REFLEX_SHIMMER);
    const puffPath = resolveFirstJb2a(JB2A_STEP_PUFF);
    if (!shimmerPath && !puffPath)
        return;
    const sizeCells = Math.min(3.0, Math.max(1.15, (Number(pos.tgtFootprintCells) || 1) * 1.25));
    const seq = new globalThis.Sequence({ softFail: true });
    if (puffPath) {
        const puff = seq.effect()
            .file(puffPath)
            .atLocation(pos.c2)
            .anchor({ x: 0.5, y: 0.5 })
            .size(sizeCells * 1.05, { gridUnits: true })
            .opacity(0.68)
            .randomRotation();
        if (typeof puff.belowTokens === "function")
            puff.belowTokens(true);
    }
    if (shimmerPath) {
        seq.effect()
            .file(shimmerPath)
            .atLocation(pos.c2)
            .anchor({ x: 0.5, y: 0.5 })
            .size(sizeCells * 1.12, { gridUnits: true })
            .opacity(isPhotosensitiveMode() ? 0.35 : 0.78)
            .blendMode("ADD");
    }
    void seq.play();
}
export function playCloseDodgeGrazeVFX(_token2, pos, side, opts = {}) {
    if (!pos?.c2)
        return;
    const mode = opts.mode ?? "melee";
    const r2 = Math.max(30, Number(pos.r2) || (Number(pos.gridSize) || 100) * 0.5);
    const sizeCells = Math.min(3.2, Math.max(1.2, (Number(pos.tgtFootprintCells) || 1) * 1.32));
    const grazePt = {
        x: pos.c2.x - pos.perpX * r2 * 0.28 * side,
        y: pos.c2.y - pos.perpY * r2 * 0.28 * side
    };
    const aimPt = {
        x: grazePt.x + pos.dX * 160,
        y: grazePt.y + pos.dY * 160
    };
    if (mode === "melee") {
        const windPath = resolveFirstJb2a(JB2A_MELEE_WIND);
        const wakePath = resolveFirstJb2a(JB2A_MELEE_WAKE);
        if (!windPath && !wakePath)
            return;
        const seq = new globalThis.Sequence({ softFail: true });
        if (windPath) {
            seq.effect()
                .file(windPath)
                .atLocation(grazePt)
                .anchor({ x: 0.5, y: 0.5 })
                .rotateTowards(aimPt)
                .mirrorY(side < 0)
                .size(sizeCells * 1.4, { gridUnits: true })
                .opacity(0.84)
                .blendMode("ADD");
        }
        if (wakePath) {
            seq.effect()
                .file(wakePath)
                .atLocation(grazePt)
                .anchor({ x: 0.35, y: 0.5 })
                .rotateTowards(aimPt)
                .size(sizeCells * 1.05, { gridUnits: true })
                .opacity(0.55);
        }
        void seq.play();
        return;
    }
    // Ranged / spell / firearm near-miss air shear & shockwave via JB2A
    const gustPath = resolveFirstJb2a(JB2A_RANGED_GUST);
    const wavePath = resolveFirstJb2a(JB2A_RANGED_SHOCKWAVE);
    if (!gustPath && !wavePath)
        return;
    const seq = new globalThis.Sequence({ softFail: true });
    if (gustPath) {
        const startPt = {
            x: grazePt.x - pos.dX * r2 * 1.35,
            y: grazePt.y - pos.dY * r2 * 1.35
        };
        const endPt = {
            x: grazePt.x + pos.dX * r2 * 1.75,
            y: grazePt.y + pos.dY * r2 * 1.75
        };
        const eff = seq.effect()
            .file(gustPath)
            .atLocation(startPt)
            .opacity(0.76)
            .blendMode("ADD");
        if (gustPath.includes("gust_of_wind")) {
            eff.stretchTo(endPt);
        }
        else {
            eff.anchor({ x: 0.5, y: 0.5 }).rotateTowards(aimPt).size(sizeCells * 1.45, { gridUnits: true });
        }
    }
    if (wavePath) {
        seq.effect()
            .file(wavePath)
            .atLocation(grazePt)
            .anchor({ x: 0.5, y: 0.5 })
            .size(sizeCells * (mode === "firearm" ? 1.35 : 1.18), { gridUnits: true })
            .opacity(isPhotosensitiveMode() ? 0.35 : 0.72)
            .blendMode("ADD");
    }
    void seq.play();
}
export function playCloseDodgeLandingDust(pos, scaleMult = 0.7) {
    if (!pos?.c2)
        return;
    const puffPath = resolveFirstJb2a(JB2A_LANDING_PUFF);
    if (!puffPath)
        return;
    const sizeCells = Math.min(2.6, Math.max(1.0, (Number(pos.tgtFootprintCells) || 1) * 1.15)) * scaleMult;
    const seq = new globalThis.Sequence({ softFail: true });
    const eff = seq.effect()
        .file(puffPath)
        .atLocation(pos.c2)
        .anchor({ x: 0.5, y: 0.5 })
        .size(sizeCells, { gridUnits: true })
        .opacity(0.62)
        .randomRotation();
    if (typeof eff.belowTokens === "function")
        eff.belowTokens(true);
    void seq.play();
}
export function registerCloseDodgeHandlers() {
    if (_handlersRegistered)
        return;
    _handlersRegistered = true;
    registerSocketHandler(CLOSE_DODGE_TIME_HANDLER, (data, senderId) => {
        if (!senderId || !globalThis.game?.users?.get?.(senderId))
            return;
        handleCloseDodgeTimeLocal(data);
    });
}
