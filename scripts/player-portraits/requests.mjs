import { MODULE_ID, localize } from './constants.mjs';
import { registerRawHandler, unregisterSocketHandler, emitAll, emitGM, emitRaw } from '../core/socket-manager.mjs';
const SOCKET_NS = "dvp-requests";
const SPOTLIGHT_MS = 3500;
const TIER_WEIGHT = { normal: 1, urgent: 2 };
export class PlayerRequestsController {
    constructor(panel) {
        this.panel = panel;
        this._queue = new Map();
        this._spotlightTimers = new Map();
        this._audioCtx = null;
        this._active = false;
        this._menuOpen = false;
        this._boundDocClick = (e) => {
            if (!this._menuOpen)
                return;
            if (e.target?.closest?.(".dvp-request-controls"))
                return;
            this._closeMenu();
        };
        this._boundKeyDown = (e) => {
            if (this._menuOpen && e.key === "Escape")
                this._closeMenu();
        };
    }
    init() {
        if (this._active)
            return;
        this._active = true;
        registerRawHandler(SOCKET_NS, (msg) => this._onSocket(msg));
        document.addEventListener("pointerdown", this._boundDocClick, { capture: true });
        document.addEventListener("keydown", this._boundKeyDown);
        this.refresh();
        if (this.isEnabled() && !game.user.isGM) {
            emitGM(SOCKET_NS, { op: "sync-req", fromUserId: game.user.id });
        }
    }
    destroy() {
        if (!this._active)
            return;
        this._active = false;
        this._menuOpen = false;
        document.removeEventListener("pointerdown", this._boundDocClick, { capture: true });
        document.removeEventListener("keydown", this._boundKeyDown);
        unregisterSocketHandler(SOCKET_NS);
        for (const timer of this._spotlightTimers.values())
            clearTimeout(timer);
        this._spotlightTimers.clear();
        this._queue.clear();
        this._clearAllDOM();
        if (this._audioCtx) {
            this._audioCtx.close?.().catch(() => { });
            this._audioCtx = null;
        }
    }
    isEnabled() {
        try {
            return game.settings.get(MODULE_ID, "requestsEnabled") === true;
        }
        catch (e) {
            return false;
        }
    }
    /** Ordered queue: urgent first, then FIFO by timestamp. */
    getQueue() {
        return Array.from(this._queue.values()).sort((a, b) => (TIER_WEIGHT[b.tier] - TIER_WEIGHT[a.tier]) || (a.ts - b.ts));
    }
    getEntry(userId = game.user.id) {
        return this._queue.get(userId) ?? null;
    }
    /* ── Public actions ──────────────────────────────────────────────────── */
    raise(tier = "normal", userId = game.user.id) {
        if (!this.isEnabled())
            return false;
        if (tier !== "normal" && tier !== "urgent")
            tier = "normal";
        if (userId !== game.user.id && !game.user.isGM)
            return false;
        emitAll(SOCKET_NS, {
            op: "set",
            userId,
            tier,
            ts: Date.now(),
            byUserId: game.user.id
        });
        return true;
    }
    toggle(tier = "normal") {
        if (!this.isEnabled())
            return false;
        const current = this._queue.get(game.user.id);
        if (current && current.tier === tier) {
            return this.cancel(game.user.id);
        }
        return this.raise(tier, game.user.id);
    }
    cancel(userId = game.user.id) {
        if (userId !== game.user.id && !game.user.isGM)
            return false;
        if (!this._queue.has(userId))
            return false;
        emitAll(SOCKET_NS, { op: "cancel", userId, byUserId: game.user.id });
        return true;
    }
    accept(userId) {
        if (!game.user.isGM || !this.isEnabled())
            return false;
        if (!this._queue.has(userId))
            return false;
        emitAll(SOCKET_NS, { op: "accept", userId, byUserId: game.user.id });
        this._maybeAnnounceChat(userId);
        return true;
    }
    popNext() {
        if (!game.user.isGM || !this.isEnabled())
            return false;
        const first = this.getQueue()[0];
        if (!first)
            return false;
        return this.accept(first.userId);
    }
    dismiss(userId) {
        if (!game.user.isGM)
            return false;
        if (!this._queue.has(userId))
            return false;
        emitAll(SOCKET_NS, { op: "dismiss", userId, byUserId: game.user.id });
        return true;
    }
    clear() {
        if (!game.user.isGM)
            return false;
        if (this._queue.size === 0)
            return false;
        emitAll(SOCKET_NS, { op: "clear", byUserId: game.user.id });
        return true;
    }
    onUserDisconnected(userId) {
        if (!this._queue.delete(userId))
            return;
        this._syncAll();
    }
    refresh() {
        if (!this.isEnabled()) {
            this._queue.clear();
            this._clearAllDOM();
            return;
        }
        this._syncAll();
    }
    /* ── Socket handling ─────────────────────────────────────────────────── */
    _onSocket(msg) {
        if (!msg || typeof msg !== "object")
            return;
        const sender = msg.byUserId ? game.users.get(msg.byUserId) : null;
        switch (msg.op) {
            case "set": {
                if (!this.isEnabled())
                    return;
                const { userId, tier, ts } = msg;
                if (!userId || (tier !== "normal" && tier !== "urgent"))
                    return;
                if (msg.byUserId && msg.byUserId !== userId && !sender?.isGM)
                    return;
                const prev = this._queue.get(userId);
                const isEscalatedOrNew = !prev || prev.tier !== tier;
                this._queue.set(userId, { userId, tier, ts: Number(ts) || Date.now() });
                this._syncAll();
                if (isEscalatedOrNew && game.user.isGM) {
                    this._playTone(tier);
                }
                break;
            }
            case "cancel": {
                const { userId } = msg;
                if (!userId)
                    return;
                if (msg.byUserId && msg.byUserId !== userId && !sender?.isGM)
                    return;
                if (this._queue.delete(userId))
                    this._syncAll();
                break;
            }
            case "accept": {
                if (!sender?.isGM)
                    return;
                const { userId } = msg;
                if (!userId)
                    return;
                this._queue.delete(userId);
                this._syncAll();
                this._triggerSpotlight(userId);
                if (userId === game.user.id || game.user.isGM) {
                    this._playTone("accept");
                }
                break;
            }
            case "dismiss": {
                if (!sender?.isGM)
                    return;
                if (msg.userId && this._queue.delete(msg.userId))
                    this._syncAll();
                break;
            }
            case "clear": {
                if (!sender?.isGM)
                    return;
                if (this._queue.size > 0) {
                    this._queue.clear();
                    this._syncAll();
                }
                break;
            }
            case "sync-req": {
                if (!game.user.isGM)
                    return;
                // Only the active GM replies to avoid duplicate bursts when multiple GMs are online.
                const activeGM = game.users.activeGM;
                if (activeGM && activeGM.id !== game.user.id)
                    return;
                if (this._queue.size === 0)
                    return;
                emitRaw(SOCKET_NS, {
                    op: "sync",
                    targetUserId: msg.fromUserId,
                    queue: this.getQueue(),
                    byUserId: game.user.id
                });
                break;
            }
            case "sync": {
                if (!this.isEnabled())
                    return;
                if (msg.targetUserId && msg.targetUserId !== game.user.id)
                    return;
                if (!sender?.isGM || !Array.isArray(msg.queue))
                    return;
                this._queue.clear();
                for (const item of msg.queue) {
                    if (item?.userId && (item.tier === "normal" || item.tier === "urgent")) {
                        this._queue.set(item.userId, {
                            userId: item.userId,
                            tier: item.tier,
                            ts: Number(item.ts) || Date.now()
                        });
                    }
                }
                this._syncAll();
                break;
            }
        }
    }
    /* ── DOM rendering: portrait badges & spotlight ──────────────────────── */
    _syncAll() {
        const ordered = this.getQueue();
        const posMap = new Map();
        ordered.forEach((entry, idx) => posMap.set(entry.userId, { entry, pos: idx + 1 }));
        for (const userId of this.panel.portraits.keys()) {
            this._renderPortraitBadge(userId, posMap.get(userId) ?? null);
        }
        this.syncControls(ordered);
    }
    /** Called by panel when a portrait element is added or rebuilt. */
    syncPortrait(userId) {
        if (!this.isEnabled())
            return;
        const ordered = this.getQueue();
        const idx = ordered.findIndex((e) => e.userId === userId);
        const info = idx >= 0 ? { entry: ordered[idx], pos: idx + 1 } : null;
        this._renderPortraitBadge(userId, info);
    }
    _renderPortraitBadge(userId, info) {
        const wrapper = this.panel.portraits.get(userId);
        if (!wrapper)
            return;
        const inner = wrapper.querySelector(".dvp-portrait-inner");
        if (!inner)
            return;
        wrapper.classList.remove("dvp-req-normal", "dvp-req-urgent");
        let badge = inner.querySelector(".dvp-request-badge");
        if (!info) {
            badge?.remove();
            return;
        }
        const { entry, pos } = info;
        const isUrgent = entry.tier === "urgent";
        wrapper.classList.add(isUrgent ? "dvp-req-urgent" : "dvp-req-normal");
        if (!badge) {
            badge = document.createElement("button");
            badge.type = "button";
            badge.className = "dvp-request-badge";
            badge.dataset.tooltipDirection = "UP";
            // Prevent portrait click/dblclick/drag handlers from firing on badge clicks.
            for (const ev of ["pointerdown", "mousedown", "dblclick"]) {
                badge.addEventListener(ev, (e) => e.stopPropagation());
            }
            badge.addEventListener("click", (e) => {
                e.preventDefault();
                e.stopPropagation();
                if (game.user.isGM)
                    this.accept(userId);
                else if (userId === game.user.id)
                    this.cancel(userId);
            });
            badge.addEventListener("contextmenu", (e) => {
                e.preventDefault();
                e.stopPropagation();
                if (game.user.isGM)
                    this.dismiss(userId);
                else if (userId === game.user.id)
                    this.cancel(userId);
            });
            inner.appendChild(badge);
        }
        badge.dataset.tier = entry.tier;
        const tierLabel = localize(isUrgent ? "showstopper.Requests.TierUrgent" : "showstopper.Requests.TierNormal");
        const actionHint = game.user.isGM
            ? localize("showstopper.Requests.GmBadgeHint")
            : (userId === game.user.id ? localize("showstopper.Requests.SelfBadgeHint") : "");
        badge.dataset.tooltip = actionHint ? `${tierLabel} · ${actionHint}` : tierLabel;
        badge.innerHTML = `<i class="fa-solid ${isUrgent ? "fa-bolt" : "fa-hand"}" inert></i><span>${pos}</span>`;
    }
    _triggerSpotlight(userId) {
        const wrapper = this.panel.portraits.get(userId);
        if (!wrapper)
            return;
        const inner = wrapper.querySelector(".dvp-portrait-inner");
        if (!inner)
            return;
        const prevTimer = this._spotlightTimers.get(userId);
        if (prevTimer)
            clearTimeout(prevTimer);
        wrapper.classList.add("dvp-req-spotlight");
        let pill = inner.querySelector(".dvp-spotlight-pill");
        if (!pill) {
            pill = document.createElement("div");
            pill.className = "dvp-spotlight-pill";
            pill.innerHTML = `<i class="fa-solid fa-bullhorn" inert></i><span>${localize("showstopper.Requests.SpotlightLabel")}</span>`;
            inner.appendChild(pill);
        }
        const timer = setTimeout(() => {
            this._spotlightTimers.delete(userId);
            const current = this.panel.portraits.get(userId);
            current?.classList.remove("dvp-req-spotlight");
            current?.querySelector(".dvp-spotlight-pill")?.remove();
        }, SPOTLIGHT_MS);
        this._spotlightTimers.set(userId, timer);
    }
    /* ── DOM rendering: compact stats-bar trigger & inline menu ──────────── */
    _closeMenu() {
        if (!this._menuOpen)
            return;
        this._menuOpen = false;
        this.syncControls();
    }
    syncControls(ordered = this.getQueue()) {
        if (!this.isEnabled()) {
            this._menuOpen = false;
            this._clearControls();
            return;
        }
        const widgetHost = document.querySelector("#dvp-stats-widget .dvp-request-controls");
        const host = this._ensureControlHost(widgetHost);
        host.innerHTML = "";
        this._renderControl(host, ordered);
    }
    _ensureControlHost(widgetHost) {
        if (widgetHost) {
            widgetHost.dataset.tooltipDirection = "UP";
            document.querySelector(".dvp-request-controls--standalone")?.remove();
            return widgetHost;
        }
        let standalone = document.querySelector(".dvp-request-controls--standalone");
        if (!standalone) {
            standalone = document.createElement("div");
            standalone.className = "dvp-request-controls dvp-request-controls--standalone";
            (document.getElementById("ui-left") ?? document.body).appendChild(standalone);
        }
        standalone.dataset.tooltipDirection = "UP";
        // Avoid overlapping the voice standalone pill when showStats is off.
        const voicePill = document.querySelector(".dvp-voice-controls--standalone");
        if (voicePill && voicePill.offsetWidth > 0) {
            standalone.style.left = `calc(var(--dvp-offset-x) + ${voicePill.offsetWidth + 6}px)`;
        }
        else {
            standalone.style.left = "";
        }
        return standalone;
    }
    _renderControl(host, ordered) {
        const myIdx = ordered.findIndex((e) => e.userId === game.user.id);
        const mine = myIdx >= 0 ? ordered[myIdx] : null;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "dvp-req-trigger";
        if (this._menuOpen)
            btn.classList.add("open");
        if (mine) {
            btn.classList.add("active");
            btn.dataset.tier = mine.tier;
        }
        btn.innerHTML = '<i class="fa-solid fa-hand" inert></i>';
        btn.dataset.tooltip = localize("showstopper.Requests.TriggerTooltip");
        btn.dataset.tooltipDirection = "UP";
        btn.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            this._menuOpen = !this._menuOpen;
            this.syncControls();
        });
        host.appendChild(btn);
        if (this._menuOpen) {
            host.appendChild(this._buildMenu(mine));
        }
    }
    _buildMenu(mine) {
        const menu = document.createElement("div");
        menu.className = "dvp-req-menu";
        const mkItem = (iconClass, label, tierClass, isActive, onClick) => {
            const item = document.createElement("button");
            item.type = "button";
            item.className = `dvp-req-menu-btn${tierClass ? ` ${tierClass}` : ""}${isActive ? " active" : ""}`;
            item.innerHTML = `<i class="fa-solid ${iconClass}" inert></i><span>${foundry.utils.escapeHTML(label)}</span>`;
            item.addEventListener("click", (e) => {
                e.preventDefault();
                e.stopPropagation();
                this._menuOpen = false;
                onClick();
            });
            return item;
        };
        menu.appendChild(mkItem("fa-hand", localize("showstopper.Requests.TierNormal"), "is-normal", mine?.tier === "normal", () => this.toggle("normal")));
        menu.appendChild(mkItem("fa-bolt", localize("showstopper.Requests.TierUrgent"), "is-urgent", mine?.tier === "urgent", () => this.toggle("urgent")));
        return menu;
    }
    _clearControls() {
        const widgetHost = document.querySelector("#dvp-stats-widget .dvp-request-controls");
        if (widgetHost)
            widgetHost.innerHTML = "";
        document.querySelector(".dvp-request-controls--standalone")?.remove();
    }
    _clearAllDOM() {
        this._clearControls();
        for (const el of this.panel.portraits.values()) {
            el.classList.remove("dvp-req-normal", "dvp-req-urgent", "dvp-req-spotlight");
            el.querySelector(".dvp-request-badge")?.remove();
            el.querySelector(".dvp-spotlight-pill")?.remove();
        }
    }
    /* ── Helpers ─────────────────────────────────────────────────────────── */
    _getDisplayName(userId) {
        const data = this.panel.userData?.get(userId);
        if (data?.character?.name)
            return data.character.name;
        const user = game.users.get(userId);
        return user?.character?.name || user?.name || userId;
    }
    _maybeAnnounceChat(userId) {
        try {
            if (!game.settings.get(MODULE_ID, "requestsChatAnnounce"))
                return;
            const name = foundry.utils.escapeHTML(this._getDisplayName(userId));
            ChatMessage.create({
                content: `<p class="ss-request-chat">${localize("showstopper.Requests.ChatAnnounce", { name })}</p>`,
                speaker: { alias: localize("showstopper.Requests.ChatSpeaker") }
            });
        }
        catch (e) { }
    }
    _playTone(kind) {
        try {
            if (!game.settings.get(MODULE_ID, "requestsSound"))
                return;
            const baseVol = Number(game.settings.get("core", "globalInterfaceVolume"));
            const gainLevel = (Number.isFinite(baseVol) ? baseVol : 0.5) * 0.18;
            if (gainLevel <= 0.001)
                return;
            const Ctor = window.AudioContext || window.webkitAudioContext;
            if (!Ctor)
                return;
            if (!this._audioCtx || this._audioCtx.state === "closed") {
                this._audioCtx = new Ctor();
            }
            const ctx = this._audioCtx;
            if (ctx.state === "suspended")
                ctx.resume().catch(() => { });
            const now = ctx.currentTime;
            const beep = (freq, start, dur, amp = gainLevel) => {
                const osc = ctx.createOscillator();
                const gain = ctx.createGain();
                osc.type = "sine";
                osc.frequency.setValueAtTime(freq, start);
                gain.gain.setValueAtTime(0.0001, start);
                gain.gain.exponentialRampToValueAtTime(amp, start + 0.012);
                gain.gain.exponentialRampToValueAtTime(0.0001, start + dur);
                osc.connect(gain);
                gain.connect(ctx.destination);
                osc.start(start);
                osc.stop(start + dur + 0.01);
            };
            if (kind === "urgent") {
                beep(660, now, 0.09, gainLevel * 1.15);
                beep(880, now + 0.1, 0.13, gainLevel * 1.2);
            }
            else if (kind === "accept") {
                beep(523.25, now, 0.08, gainLevel);
                beep(659.25, now + 0.08, 0.12, gainLevel);
            }
            else {
                beep(540, now, 0.11, gainLevel);
            }
        }
        catch (e) { }
    }
}
