import { getSocket, registerSocketHandler } from "../core/socket-manager.mjs";
import { registerAPI } from "../core/runtime.mjs";
/* ─── State & Styles ─── */
const DEFAULT_CINEMA_ASPECT = 2.39;
let cinematicTimeout = null;
let cinematicHideAt = 0;
let activeTargetAspect = null;
let resizeBound = false;
/**
 * Computes per-bar viewport height percentage so the visible frame matches `targetAspect`
 * (default 2.39:1 Anamorphic CinemaScope):
 *  - 16:9  (1920x1080, 1280x720) -> 12.81% per bar
 *  - 16:10 (1920x1200)           -> 16.53% per bar
 *  - 2.39:1+ ultrawide           ->  0.00% (no double-letterboxing)
 */
export function computeAspectBarHeight(targetAspect = DEFAULT_CINEMA_ASPECT) {
    const aspect = Number(targetAspect);
    const tgt = Number.isFinite(aspect) && aspect > 1 ? aspect : DEFAULT_CINEMA_ASPECT;
    const w = Number(globalThis.window?.innerWidth);
    const h = Number(globalThis.window?.innerHeight);
    const curAspect = (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0)
        ? (w / h)
        : (16 / 9);
    if (curAspect >= tgt)
        return 0;
    const pct = (1 - curAspect / tgt) * 50;
    return pct < 0.5 ? 0 : Number(Math.max(0, Math.min(24, pct)).toFixed(2));
}
const barsStyle = `
  .sweety-cinematic-bars {
    position: fixed;
    left: 0;
    width: 100%;
    height: 0;
    background: #000000;
    z-index: 50;
    pointer-events: none;
    transition: height 0.48s cubic-bezier(0.22, 1, 0.36, 1);
  }
  .sweety-cinematic-bars.top { top: 0; }
  .sweety-cinematic-bars.bottom { bottom: 0; }
  .sweety-cinematic-bars.elevated { z-index: 9999; }
  .sweety-cinematic-bars.active { height: var(--bar-height, 12.81%); }
`;
function onWindowResize() {
    if (activeTargetAspect == null)
        return;
    const top = document.getElementById("sweety-bar-top");
    const bottom = document.getElementById("sweety-bar-bottom");
    if (!top || !bottom || !top.classList.contains("active"))
        return;
    const pct = computeAspectBarHeight(activeTargetAspect);
    top.style.setProperty("--bar-height", `${pct}%`);
    bottom.style.setProperty("--bar-height", `${pct}%`);
}
function injectStyles() {
    if (!document.getElementById("sweety-cinematic-styles")) {
        const style = document.createElement("style");
        style.id = "sweety-cinematic-styles";
        style.textContent = barsStyle;
        document.head.appendChild(style);
    }
    if (!resizeBound && typeof window !== "undefined" && typeof window.addEventListener === "function") {
        resizeBound = true;
        window.addEventListener("resize", onWindowResize, { passive: true });
    }
}
/* ─── DOM Lifecycle ─── */
function ensureBars() {
    injectStyles();
    let container = document.getElementById("sweety-cinematic-container");
    if (!container) {
        container = document.createElement("div");
        container.id = "sweety-cinematic-container";
        for (const pos of ["top", "bottom"]) {
            const bar = document.createElement("div");
            bar.className = `sweety-cinematic-bars ${pos}`;
            bar.id = `sweety-bar-${pos}`;
            container.appendChild(bar);
        }
        document.body.appendChild(container);
    }
    return {
        top: document.getElementById("sweety-bar-top"),
        bottom: document.getElementById("sweety-bar-bottom")
    };
}
function hideBarsLocal() {
    if (cinematicTimeout) {
        clearTimeout(cinematicTimeout);
        cinematicTimeout = null;
    }
    cinematicHideAt = 0;
    activeTargetAspect = null;
    const top = document.getElementById("sweety-bar-top");
    const bottom = document.getElementById("sweety-bar-bottom");
    top?.classList.remove("active");
    bottom?.classList.remove("active");
}
function showBarsLocal({ duration = 2000, barHeight = null, fadeOutDuration = 480, elevated = false, aspect = null } = {}) {
    const bars = ensureBars();
    const useAspect = Number.isFinite(Number(aspect)) && Number(aspect) > 1
        ? Number(aspect)
        : (barHeight == null ? DEFAULT_CINEMA_ASPECT : null);
    activeTargetAspect = useAspect;
    const resolvedHeight = useAspect != null
        ? computeAspectBarHeight(useAspect)
        : Math.max(0, Math.min(24, Number(barHeight) || 0));
    bars.top.classList.toggle("elevated", Boolean(elevated));
    bars.bottom.classList.toggle("elevated", Boolean(elevated));
    bars.top.style.setProperty("--bar-height", `${resolvedHeight}%`);
    bars.bottom.style.setProperty("--bar-height", `${resolvedHeight}%`);
    if (resolvedHeight > 0.05) {
        bars.top.classList.add("active");
        bars.bottom.classList.add("active");
    }
    else {
        bars.top.classList.remove("active");
        bars.bottom.classList.remove("active");
    }
    const delay = Math.max(0, Number(duration || 0) - Number(fadeOutDuration || 0));
    const nextHideAt = performance.now() + delay;
    // Do not shorten an already-running letterbox display started by a longer concurrent attack.
    if (cinematicTimeout && nextHideAt <= cinematicHideAt)
        return;
    if (cinematicTimeout) {
        clearTimeout(cinematicTimeout);
        cinematicTimeout = null;
    }
    cinematicHideAt = nextHideAt;
    cinematicTimeout = setTimeout(() => {
        bars.top.classList.remove("active");
        bars.bottom.classList.remove("active");
        activeTargetAspect = null;
        cinematicTimeout = null;
        cinematicHideAt = 0;
    }, delay);
}
/* ─── Socket Handlers & Public API ─── */
function isKnownSocketSender(senderId) {
    return Boolean(senderId && globalThis.game?.users?.get?.(senderId));
}
registerSocketHandler("showCinematicBars", (data, senderId) => {
    if (!isKnownSocketSender(senderId))
        return;
    showBarsLocal(data);
});
registerSocketHandler("hideCinematicBars", (_data, senderId) => {
    if (!isKnownSocketSender(senderId))
        return;
    hideBarsLocal();
});
Hooks.on("canvasTearDown", hideBarsLocal);
Hooks.once("init", () => {
    registerAPI("cinematicBars", {
        computeAspectBarHeight,
        warmup() {
            try {
                if (typeof document !== "undefined" && document.body)
                    ensureBars();
            }
            catch { /* noop */ }
        },
        showLocal(duration = 2000, barHeight = null, opts = {}) {
            showBarsLocal({ duration, barHeight, elevated: Boolean(opts?.elevated), aspect: opts?.aspect ?? null });
        },
        hideLocal() {
            hideBarsLocal();
        },
        async show(duration = 2000, barHeight = null, opts = {}) {
            const payload = { duration, barHeight, elevated: Boolean(opts?.elevated), aspect: opts?.aspect ?? null };
            const socket = getSocket();
            if (!socket) {
                showBarsLocal(payload);
                return;
            }
            return socket.executeForEveryone("showCinematicBars", payload);
        },
        async hide() {
            const socket = getSocket();
            if (!socket) {
                hideBarsLocal();
                return;
            }
            return socket.executeForEveryone("hideCinematicBars", {});
        }
    });
});
