/**
 * Portrait panel stats widget (bottom-left corner inside #ui-left):
 * ping · FPS · breaktime · settings gear · native AV controls host
 * (span.dvp-voice-controls — see voice-mode.mjs).
 *
 * Intervals: live FPS readout — 500ms timer polling Foundry's PIXI ticker /
 * canvas.fps (only while widget is mounted and tab is visible), AFK/native
 * states/breaktime — 2s, ping — 5s. Background intervals ALWAYS run (AFK
 * indicators and voice-state sync don't depend on the widget), while the
 * widget DOM and FPS timer exist only when showStats is enabled.
 */
import { MODULE_ID, PING_UPDATE_INTERVAL, FPS_UPDATE_INTERVAL, FPS_DISPLAY_INTERVAL, localize } from './constants.mjs';
import { PortraitModuleSettings } from './apps.mjs';
export class StatsWidget {
    /** @param {import('./panel.mjs').DiscordVoicePortraits} panel */
    constructor(panel) {
        this.panel = panel;
        this._statsInterval = null;
        this._pingInterval = null;
        this._fpsInterval = null;
        this._pinging = false;
        this._els = null;
        this._lastRendered = null;
    }
    /** Start intervals and create the widget if the setting is enabled. */
    start() {
        if (game.settings.get(MODULE_ID, "showStats")) {
            this.create();
        }
        this._statsInterval = setInterval(() => {
            if (game.settings.get(MODULE_ID, "showStats")) {
                this.update();
            }
            this.panel._updateAllAFK();
            // Native mute states arrive without hooks — resync on a timer.
            this.panel.voiceMode?.syncNativeStates();
        }, FPS_UPDATE_INTERVAL);
        this._pingInterval = setInterval(() => this._measurePing(), PING_UPDATE_INTERVAL);
        this._measurePing();
    }
    /** Stop intervals and remove the widget DOM. */
    stop() {
        this._stopFpsLoop();
        if (this._statsInterval) {
            clearInterval(this._statsInterval);
            this._statsInterval = null;
        }
        if (this._pingInterval) {
            clearInterval(this._pingInterval);
            this._pingInterval = null;
        }
        this._els = null;
        this._lastRendered = null;
        document.getElementById("dvp-stats-widget")?.remove();
    }
    /** Build the widget DOM (idempotent: removes any existing element first). */
    create() {
        this._stopFpsLoop();
        document.getElementById("dvp-stats-widget")?.remove();
        const breaktimeHtml = this.panel._isBreaktimeActive()
            ? '<span class="dvp-stat-sep">·</span><span class="dvp-stat-item dvp-stat-breaktime-item" style="pointer-events:auto;cursor:var(--cursor-pointer, pointer)"><i class="fas fa-mug-hot"></i><span class="dvp-stat-breaktime-value">--</span></span>'
            : '';
        const widget = document.createElement("div");
        widget.id = "dvp-stats-widget";
        widget.classList.add("dvp-stats-widget");
        widget.innerHTML = `
      <span class="dvp-stat-item dvp-stat-ping-item">
        <i class="fas fa-signal"></i>
        <span class="dvp-stat-ping-value">--</span>
      </span>
      <span class="dvp-stat-sep">·</span>
      <span class="dvp-stat-item dvp-stat-fps-item">
        <i class="fas fa-desktop"></i>
        <span class="dvp-stat-fps-value">--</span>
      </span>
      ${breaktimeHtml}
      <span class="dvp-stat-sep">·</span>
      <span class="dvp-stat-item dvp-stat-gear-item" style="pointer-events:auto;cursor:var(--cursor-pointer, pointer)"
            data-tooltip="showstopper.Settings.MenuButton.Hint" data-tooltip-direction="UP">
        <i class="fas fa-cog"></i>
      </span>
      <span class="dvp-stat-sep dvp-voice-controls-sep">·</span>
      <span class="dvp-stat-item dvp-voice-controls"></span>
      <span class="dvp-stat-sep dvp-request-controls-sep">·</span>
      <span class="dvp-stat-item dvp-request-controls"></span>
    `;
        // Lives inside the native left UI zone (like portraits): inherits --ui-scale
        // and coordinates; positioned absolute at bottom-left via CSS.
        const uiLeft = document.getElementById("ui-left");
        (uiLeft ?? document.body).appendChild(widget);
        const btItem = widget.querySelector(".dvp-stat-breaktime-item");
        this._els = {
            widget,
            pingEl: widget.querySelector(".dvp-stat-ping-value"),
            fpsEl: widget.querySelector(".dvp-stat-fps-value"),
            pingItem: widget.querySelector(".dvp-stat-ping-item"),
            fpsItem: widget.querySelector(".dvp-stat-fps-item"),
            btItem,
            btVal: btItem?.querySelector(".dvp-stat-breaktime-value") ?? null
        };
        this._lastRendered = {
            pingText: "", pingColor: "",
            fpsText: "", fpsColor: "",
            btText: "", btColor: ""
        };
        // Shortcut: opens the same panel settings dialog as the module settings menu.
        widget.querySelector(".dvp-stat-gear-item")?.addEventListener("click", () => {
            new PortraitModuleSettings().render(true);
        });
        if (btItem) {
            btItem.addEventListener("click", () => {
                try {
                    const paused = game.settings.get("breaktime", "paused");
                    if (game.user.isGM) {
                        if (paused)
                            game.BreakTime?.endBreak?.();
                        else
                            game.BreakTime?.startBreak?.();
                    }
                    else if (paused) {
                        game.BreakTime?.showApp?.();
                    }
                }
                catch (e) { }
            });
        }
        this._startFpsLoop();
        this.update();
    }
    /** Update ping/FPS/breaktime display values (no-op if widget is absent). */
    update() {
        const els = this._els;
        if (!els?.widget?.isConnected) {
            this._stopFpsLoop();
            return;
        }
        const last = this._lastRendered;
        const ping = game.time?.averageLatency;
        if (els.pingEl && Number.isFinite(ping)) {
            const pingText = `${ping} ${localize("showstopper.Portrait.MsShort")}`;
            const pingColor = ping < 100 ? "#43b581" : ping < 200 ? "#faa61a" : "#f04747";
            if (pingText !== last.pingText) {
                els.pingEl.textContent = pingText;
                last.pingText = pingText;
            }
            if (pingColor !== last.pingColor) {
                els.pingItem.style.color = pingColor;
                last.pingColor = pingColor;
            }
        }
        this._renderFpsValue(this._getFPS());
        if (els.btItem && els.btVal) {
            try {
                const paused = game.settings.get("breaktime", "paused");
                const btText = paused
                    ? localize("showstopper.Portrait.BreakLabel")
                    : localize("showstopper.Portrait.ActiveLabel");
                const btColor = paused ? "#f0a0a0" : "#43b581";
                if (btText !== last.btText) {
                    els.btVal.textContent = btText;
                    last.btText = btText;
                }
                if (btColor !== last.btColor) {
                    els.btItem.style.color = btColor;
                    last.btColor = btColor;
                }
            }
            catch (e) { }
        }
    }
    _renderFpsValue(fps) {
        const els = this._els;
        const last = this._lastRendered;
        if (!els?.fpsEl || !Number.isFinite(fps))
            return;
        const fpsText = `${fps}`;
        const fpsColor = fps >= 50 ? "#43b581" : fps >= 30 ? "#faa61a" : "#f04747";
        if (fpsText !== last.fpsText) {
            els.fpsEl.textContent = fpsText;
            last.fpsText = fpsText;
        }
        if (fpsColor !== last.fpsColor) {
            els.fpsItem.style.color = fpsColor;
            last.fpsColor = fpsColor;
        }
    }
    _startFpsLoop() {
        this._stopFpsLoop();
        this._fpsInterval = setInterval(() => {
            if (!this._els?.widget?.isConnected) {
                this._stopFpsLoop();
                return;
            }
            if (document.hidden)
                return;
            this._renderFpsValue(this._getFPS());
        }, FPS_DISPLAY_INTERVAL);
    }
    _stopFpsLoop() {
        if (this._fpsInterval !== null) {
            clearInterval(this._fpsInterval);
            this._fpsInterval = null;
        }
    }
    /* ── Ping & FPS ──────────────────────────────────────────────────────── */
    /** Ping probe: game.time.sync warms up averageLatency read by update(). */
    _measurePing() {
        if (this._pinging || !game.time?.sync)
            return;
        this._pinging = true;
        game.time.sync().catch(() => { }).finally(() => { this._pinging = false; });
    }
    _getFPS() {
        try {
            const tickerFps = Number(canvas?.app?.ticker?.FPS);
            if (Number.isFinite(tickerFps) && tickerFps > 0)
                return Math.round(tickerFps);
            const values = canvas.fps?.values;
            if (values?.length) {
                // Harmonic mean of per-frame rates equals exact frames / elapsedTime
                let invSum = 0;
                let count = 0;
                for (let i = 0; i < values.length; i++) {
                    const v = values[i];
                    if (v > 0 && Number.isFinite(v)) {
                        invSum += 1 / v;
                        count++;
                    }
                }
                if (count > 0 && invSum > 0)
                    return Math.round(count / invSum);
            }
            return null;
        }
        catch (e) { }
        return null;
    }
}
