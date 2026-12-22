import { MODULE_ID, FALLBACK_IMAGE, isRealImage, localize } from './constants.mjs';
import { registerRawHandler, unregisterSocketHandler, emitAll, emitGM, emitRaw, getCurrentSocketSenderId } from '../core/socket-manager.mjs';
import { getActorDisplayName, getActorDisplayPortrait } from '../cut-ins/utils/actor-intro-data.mjs';
import { RequestCutinsController, playRequestSfx } from './request-cutins.mjs';
const SOCKET_NS = "dvp-requests";
const SPOTLIGHT_OUT_MS = 320;
const TIER_WEIGHT = { normal: 1, urgent: 2 };
const CHAT_STATUS_KEYS = {
    pending: "showstopper.Requests.StatusPending",
    speaking: "showstopper.Requests.StatusSpeaking",
    released: "showstopper.Requests.StatusReleased",
    dismissed: "showstopper.Requests.StatusDismissed",
    cancelled: "showstopper.Requests.StatusCancelled",
    superseded: "showstopper.Requests.StatusSuperseded",
    expired: "showstopper.Requests.StatusExpired"
};
export class PlayerRequestsController {
    constructor(panel) {
        this.panel = panel;
        this._queue = new Map();
        this._floorUserId = null;
        this._floorReqTs = null;
        this._floorOutTimer = null;
        this._chatRenderHookId = null;
        this._active = false;
        this.cutins = new RequestCutinsController(panel);
    }
    init() {
        if (this._active)
            return;
        this._active = true;
        registerRawHandler(SOCKET_NS, (msg) => this._onSocket(msg));
        this._chatRenderHookId = Hooks.on("renderChatMessageHTML", (message, html) => {
            this._onRenderChatMessage(message, html);
        });
        this.refresh();
        if (this.isEnabled() && !game.user.isGM) {
            emitGM(SOCKET_NS, { op: "sync-req", fromUserId: game.user.id });
        }
    }
    destroy() {
        if (!this._active)
            return;
        this._active = false;
        unregisterSocketHandler(SOCKET_NS);
        if (this._chatRenderHookId != null) {
            Hooks.off("renderChatMessageHTML", this._chatRenderHookId);
            this._chatRenderHookId = null;
        }
        clearTimeout(this._floorOutTimer);
        this._floorOutTimer = null;
        this._floorUserId = null;
        this._floorReqTs = null;
        this._queue.clear();
        this.cutins?.destroy();
        this._clearAllDOM();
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
        const entry = this._queue.get(userId);
        if (!entry)
            return false;
        emitAll(SOCKET_NS, { op: "accept", userId, reqTs: entry.ts, byUserId: game.user.id });
        this._maybeAnnounceChat(userId, entry.ts);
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
    /** Current floor holder (spotlighted speaker) or null. */
    getFloor() {
        return this._floorUserId;
    }
    /** Ends the floor. Allowed for the GM or the speaker themselves. */
    release(userId = this._floorUserId) {
        if (!userId || this._floorUserId !== userId)
            return false;
        if (userId !== game.user.id && !game.user.isGM)
            return false;
        emitAll(SOCKET_NS, { op: "release", userId, byUserId: game.user.id });
        return true;
    }
    onUserDisconnected(userId) {
        if (this._floorUserId === userId) {
            this._persistCardStatus({ userId, reqTs: this._floorReqTs, kind: "any", status: "released", matchStatus: "accepted" });
            this._endFloor(userId);
        }
        const prev = this._queue.get(userId);
        if (!this._queue.delete(userId))
            return;
        this._persistCardStatus({ userId, reqTs: prev?.ts, kind: "request", status: "cancelled" });
        this._syncAll();
    }
    previewCutin(tier = "urgent", userId = game.user.id) {
        const ts = Date.now();
        if (tier === "urgent") {
            this.cutins?.play("urgent", userId);
            this._whisperRequestToGM(userId, "urgent", ts, { preview: true });
        }
        else {
            this._whisperRequestToGM(userId, "normal", ts, { preview: true });
            if (game.user.isGM)
                playRequestSfx("normal");
        }
        return true;
    }
    refresh() {
        if (!this.isEnabled()) {
            this._queue.clear();
            clearTimeout(this._floorOutTimer);
            this._floorOutTimer = null;
            this._floorUserId = null;
            this._floorReqTs = null;
            this.cutins?.clearAll();
            this._clearAllDOM();
            this._syncChatCards();
            return;
        }
        this._syncAll();
    }
    /* ── Socket handling ─────────────────────────────────────────────────── */
    _onSocket(msg) {
        if (!msg || typeof msg !== "object")
            return;
        const authSenderId = getCurrentSocketSenderId();
        const sender = authSenderId ? game.users.get(authSenderId) : null;
        if (!authSenderId || !sender)
            return;
        switch (msg.op) {
            case "set": {
                if (!this.isEnabled())
                    return;
                const { userId, tier, ts } = msg;
                if (!userId || !game.users.has(userId) || (tier !== "normal" && tier !== "urgent"))
                    return;
                if (authSenderId !== userId && !sender.isGM)
                    return;
                const prev = this._queue.get(userId);
                const isEscalatedOrNew = !prev || prev.tier !== tier;
                const entry = { userId, tier, ts: Number(ts) || Date.now() };
                this._queue.set(userId, entry);
                this._syncAll();
                if (isEscalatedOrNew) {
                    if (prev && prev.ts !== entry.ts) {
                        this._persistCardStatus({ userId, reqTs: prev.ts, kind: "request", status: "superseded" });
                    }
                    if (authSenderId === game.user.id) {
                        this._whisperRequestToGM(userId, tier, entry.ts);
                    }
                    if (tier === "urgent") {
                        this.cutins?.play("urgent", userId);
                    }
                    else if (game.user.isGM) {
                        playRequestSfx("normal");
                    }
                }
                break;
            }
            case "cancel": {
                const { userId } = msg;
                if (!userId)
                    return;
                if (authSenderId !== userId && !sender.isGM)
                    return;
                const prev = this._queue.get(userId);
                if (this._queue.delete(userId)) {
                    this._persistCardStatus({ userId, reqTs: prev?.ts, kind: "request", status: "cancelled" });
                    this._syncAll();
                }
                break;
            }
            case "accept": {
                if (!sender?.isGM)
                    return;
                const { userId } = msg;
                if (!userId)
                    return;
                const prev = this._queue.get(userId);
                const reqTs = Number(msg.reqTs) || prev?.ts || null;
                if (this._floorUserId && this._floorUserId !== userId) {
                    this._persistCardStatus({
                        userId: this._floorUserId,
                        reqTs: this._floorReqTs,
                        kind: "any",
                        status: "released",
                        matchStatus: "accepted"
                    });
                }
                this._queue.delete(userId);
                this._persistCardStatus({ userId, reqTs, kind: "request", status: "accepted" });
                this._grantFloor(userId, { reqTs });
                this._syncAll();
                break;
            }
            case "release": {
                const { userId } = msg;
                if (!userId)
                    return;
                if (authSenderId !== userId && !sender.isGM)
                    return;
                const prevTs = this._floorUserId === userId ? this._floorReqTs : null;
                this._persistCardStatus({ userId, reqTs: prevTs, kind: "any", status: "released", matchStatus: "accepted" });
                this._endFloor(userId);
                break;
            }
            case "dismiss": {
                if (!sender?.isGM)
                    return;
                const prev = msg.userId ? this._queue.get(msg.userId) : null;
                if (msg.userId && this._queue.delete(msg.userId)) {
                    this._persistCardStatus({ userId: msg.userId, reqTs: prev?.ts, kind: "request", status: "dismissed" });
                    this._syncAll();
                }
                break;
            }
            case "clear": {
                if (!sender?.isGM)
                    return;
                this.cutins?.clearAll();
                if (this._queue.size > 0) {
                    for (const entry of this._queue.values()) {
                        this._persistCardStatus({ userId: entry.userId, reqTs: entry.ts, kind: "request", status: "dismissed" });
                    }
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
                if (this._queue.size === 0 && !this._floorUserId)
                    return;
                emitRaw(SOCKET_NS, {
                    op: "sync",
                    targetUserId: msg.fromUserId,
                    queue: this.getQueue(),
                    floor: this._floorUserId,
                    floorReqTs: this._floorReqTs,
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
                if (msg.floor && game.users.get(msg.floor)) {
                    this._grantFloor(msg.floor, { quiet: true, reqTs: Number(msg.floorReqTs) || null });
                }
                else if (this._floorUserId) {
                    this._endFloor(this._floorUserId);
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
        this._syncChatCards();
    }
    /** Called by panel when a portrait element is added or rebuilt. */
    syncPortrait(userId) {
        if (!this.isEnabled())
            return;
        const ordered = this.getQueue();
        const idx = ordered.findIndex((e) => e.userId === userId);
        const info = idx >= 0 ? { entry: ordered[idx], pos: idx + 1 } : null;
        this._renderPortraitBadge(userId, info);
        if (this._floorUserId === userId)
            this._renderSpotlight(userId, { quiet: true });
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
            badge.innerHTML = '<span class="dvp-req-hand"><i inert></i></span><span class="dvp-req-pos"></span>';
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
        // Replay the raise animation only for a new request or a tier change, never on plain re-syncs.
        if (badge.dataset.tier !== entry.tier) {
            const icon = badge.querySelector(".dvp-req-hand i");
            if (icon)
                icon.className = `fa-solid ${isUrgent ? "fa-exclamation" : "fa-hand"}`;
            badge.classList.remove("is-raising");
            void badge.offsetWidth;
            badge.classList.add("is-raising");
        }
        badge.dataset.tier = entry.tier;
        const posEl = badge.querySelector(".dvp-req-pos");
        if (posEl)
            posEl.textContent = String(pos);
        const tierLabel = localize(isUrgent ? "showstopper.Requests.TierUrgent" : "showstopper.Requests.TierNormal");
        const actionHint = game.user.isGM
            ? localize("showstopper.Requests.GmBadgeHint")
            : (userId === game.user.id ? localize("showstopper.Requests.SelfBadgeHint") : "");
        badge.dataset.tooltip = actionHint ? `${tierLabel} · ${actionHint}` : tierLabel;
    }
    /* ── Floor (spotlight): held until the GM or the speaker releases it ────── */
    _grantFloor(userId, { quiet = false, reqTs = null } = {}) {
        clearTimeout(this._floorOutTimer);
        this._floorOutTimer = null;
        // Only one speaker at a time: drop any other spotlight, including one still fading out.
        for (const [id, el] of this.panel.portraits) {
            if (id !== userId && el.classList.contains("dvp-req-spotlight"))
                this._clearSpotlightDOM(id);
        }
        this._floorUserId = userId;
        this._floorReqTs = reqTs;
        this._renderSpotlight(userId, { quiet });
        this._syncChatCards();
    }
    _endFloor(userId) {
        if (!userId || this._floorUserId !== userId)
            return;
        this._floorUserId = null;
        this._floorReqTs = null;
        const wrapper = this.panel.portraits.get(userId);
        if (!wrapper) {
            this._updatePanelSpotlight();
            this._syncChatCards();
            return;
        }
        wrapper.classList.add("dvp-req-spotlight-out");
        this._updatePanelSpotlight();
        this._syncChatCards();
        clearTimeout(this._floorOutTimer);
        this._floorOutTimer = setTimeout(() => {
            this._floorOutTimer = null;
            if (this._floorUserId === userId)
                return;
            this._clearSpotlightDOM(userId);
        }, SPOTLIGHT_OUT_MS);
    }
    _renderSpotlight(userId, { quiet = false } = {}) {
        const wrapper = this.panel.portraits.get(userId);
        if (!wrapper)
            return;
        const inner = wrapper.querySelector(".dvp-portrait-inner");
        if (!inner)
            return;
        wrapper.classList.remove("dvp-req-spotlight-out");
        wrapper.classList.add("dvp-req-spotlight");
        // A fresh grant replays the wave and pill entrance; quiet re-renders (sync, portrait rebuild) keep them still.
        if (!quiet) {
            inner.querySelector(".dvp-spotlight-wave")?.remove();
            const wave = document.createElement("div");
            wave.className = "dvp-spotlight-wave";
            inner.appendChild(wave);
        }
        let pill = inner.querySelector(".dvp-spotlight-pill");
        if (!pill || !quiet) {
            pill?.remove();
            pill = this._buildSpotlightPill(userId);
            inner.appendChild(pill);
        }
        this._updatePanelSpotlight();
    }
    _buildSpotlightPill(userId) {
        const canRelease = game.user.isGM || userId === game.user.id;
        const pill = document.createElement(canRelease ? "button" : "div");
        pill.className = `dvp-spotlight-pill${canRelease ? " is-releasable" : ""}`;
        pill.innerHTML = `<i class="fa-solid fa-bullhorn dvp-spot-icon" inert></i>${canRelease ? '<i class="fa-solid fa-xmark dvp-spot-close" inert></i>' : ""}<span>${localize("showstopper.Requests.SpotlightLabel")}</span>`;
        if (!canRelease)
            return pill;
        pill.type = "button";
        pill.dataset.tooltip = localize("showstopper.Requests.SpotlightReleaseHint");
        pill.dataset.tooltipDirection = "UP";
        // Prevent portrait click/dblclick/drag/context handlers from firing on pill clicks.
        for (const ev of ["pointerdown", "mousedown", "dblclick", "contextmenu"]) {
            pill.addEventListener(ev, (e) => {
                e.stopPropagation();
                if (ev === "contextmenu")
                    e.preventDefault();
            });
        }
        pill.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            this.release(userId);
        });
        return pill;
    }
    _clearSpotlightDOM(userId) {
        const el = this.panel.portraits.get(userId);
        el?.classList.remove("dvp-req-spotlight", "dvp-req-spotlight-out");
        el?.querySelector(".dvp-spotlight-pill")?.remove();
        el?.querySelector(".dvp-spotlight-wave")?.remove();
        this._updatePanelSpotlight();
    }
    /** Dims the rest of the panel while someone holds the floor. */
    _updatePanelSpotlight() {
        const wrappers = Array.from(this.panel.portraits.values());
        const container = wrappers.find((w) => w?.parentElement)?.parentElement;
        if (!container)
            return;
        const active = wrappers.some((w) => w.classList.contains("dvp-req-spotlight") && !w.classList.contains("dvp-req-spotlight-out"));
        container.classList.toggle("dvp-has-spotlight", active);
    }
    /* ── DOM rendering: compact stats-bar trigger & hover menu ───────────── */
    syncControls(ordered = this.getQueue()) {
        if (!this.isEnabled()) {
            this._clearControls();
            return;
        }
        const widgetHost = document.querySelector("#dvp-stats-widget .dvp-request-controls");
        const host = this._ensureControlHost(widgetHost);
        host.innerHTML = "";
        this._renderControl(host, ordered);
    }
    _ensureControlHost(widgetHost) {
        const host = this._resolveControlHost(widgetHost);
        // Menu opens on hover via CSS; after a pick it stays hidden until the pointer leaves the host.
        if (!host.dataset.reqHoverBound) {
            host.dataset.reqHoverBound = "1";
            host.addEventListener("pointerleave", () => host.classList.remove("dvp-req-suppress"));
        }
        return host;
    }
    _resolveControlHost(widgetHost) {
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
        btn.setAttribute("aria-haspopup", "menu");
        btn.setAttribute("aria-label", localize("showstopper.Requests.TriggerTooltip"));
        if (mine) {
            btn.classList.add("active");
            btn.dataset.tier = mine.tier;
        }
        btn.innerHTML = '<i class="fa-solid fa-hand" inert></i>';
        // Types are picked from the hover menu; a click on the hand itself only withdraws an active request.
        btn.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (!mine)
                return;
            host.classList.add("dvp-req-suppress");
            this.cancel(game.user.id);
        });
        host.appendChild(btn);
        host.appendChild(this._buildMenu(host, mine));
    }
    _buildMenu(host, mine) {
        const menu = document.createElement("div");
        menu.className = "dvp-req-menu";
        menu.setAttribute("role", "menu");
        const mkItem = (tier, iconClass, label, hint) => {
            const isActive = mine?.tier === tier;
            const item = document.createElement("button");
            item.type = "button";
            item.setAttribute("role", "menuitem");
            item.className = `dvp-req-menu-btn is-${tier}${isActive ? " active" : ""}`;
            const subtitle = isActive ? localize("showstopper.Requests.HintCancel") : hint;
            item.setAttribute("aria-label", `${label}. ${subtitle}`);
            item.dataset.tooltip = `${label} · ${subtitle}`;
            item.dataset.tooltipDirection = "UP";
            item.innerHTML = `<i class="fa-solid ${iconClass} dvp-req-menu-icon" inert></i>${isActive ? '<i class="fa-solid fa-xmark dvp-req-menu-close" inert></i>' : ""}`;
            item.addEventListener("click", (e) => {
                e.preventDefault();
                e.stopPropagation();
                host.classList.add("dvp-req-suppress");
                item.blur();
                game.tooltip?.deactivate?.();
                this.toggle(tier);
            });
            return item;
        };
        menu.appendChild(mkItem("normal", "fa-hand", localize("showstopper.Requests.TierNormal"), localize("showstopper.Requests.HintNormal")));
        menu.appendChild(mkItem("urgent", "fa-exclamation", localize("showstopper.Requests.TierUrgent"), localize("showstopper.Requests.HintUrgent")));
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
            el.classList.remove("dvp-req-normal", "dvp-req-urgent", "dvp-req-spotlight", "dvp-req-spotlight-out");
            el.querySelector(".dvp-request-badge")?.remove();
            el.querySelector(".dvp-spotlight-pill")?.remove();
            el.querySelector(".dvp-spotlight-wave")?.remove();
            el.parentElement?.classList.remove("dvp-has-spotlight");
        }
    }
    /* ── Helpers & Chat Cards ────────────────────────────────────────────── */
    _getDisplayName(userId) {
        const user = game.users.get(userId);
        const actor = user?.character ?? null;
        if (actor) {
            const tokenDoc = this.panel?._getTokenForActor?.(actor.id)?.document ?? null;
            const introName = getActorDisplayName(actor, tokenDoc);
            if (introName)
                return introName;
        }
        const data = this.panel.userData?.get(userId);
        if (data?.character?.name)
            return data.character.name;
        return actor?.name || user?.name || userId;
    }
    _getUserIdentity(userId) {
        const user = game.users.get(userId);
        const actor = user?.character ?? null;
        const displayName = this._getDisplayName(userId);
        const userName = user?.name || "";
        const subName = userName && userName !== displayName ? userName : "";
        let portrait = "";
        const userData = this.panel?.userData?.get?.(userId);
        if (userData) {
            const resolved = this.panel?._resolveDisplay?.(userData);
            if (isRealImage(resolved?.idleImage))
                portrait = resolved.idleImage;
            else if (isRealImage(resolved?.displayImage))
                portrait = resolved.displayImage;
        }
        if (!portrait && actor) {
            const tokenDoc = this.panel?._getTokenForActor?.(actor.id)?.document ?? null;
            const actorArt = getActorDisplayPortrait(actor, tokenDoc);
            if (isRealImage(actorArt))
                portrait = actorArt;
        }
        if (!portrait && isRealImage(user?.avatar))
            portrait = user.avatar;
        if (!portrait)
            portrait = FALLBACK_IMAGE;
        return { user, actor, displayName, subName, portrait };
    }
    _buildChatCardHTML({ kind, userId, tier, ts, status, preview = false }) {
        const { displayName, subName, portrait } = this._getUserIdentity(userId);
        const safeName = foundry.utils.escapeHTML(displayName);
        const safeSub = subName ? foundry.utils.escapeHTML(subName) : "";
        const safePortrait = foundry.utils.escapeHTML(portrait);
        const isAnnounce = kind === "announce";
        const isUrgent = !isAnnounce && tier === "urgent";
        const titleKey = isAnnounce
            ? "showstopper.Requests.CardTitleAnnounce"
            : (isUrgent ? "showstopper.Requests.CardTitleUrgent" : "showstopper.Requests.CardTitleNormal");
        const iconClass = isAnnounce
            ? "fa-bullhorn"
            : (isUrgent ? "fa-exclamation" : "fa-hand");
        const statusKey = CHAT_STATUS_KEYS[status === "accepted" ? "speaking" : status] ?? CHAT_STATUS_KEYS.pending;
        const cardClasses = [
            "ss-req-card",
            isAnnounce ? "ss-req-card--announce is-speaking" : (isUrgent ? "is-urgent" : "is-normal")
        ].join(" ");
        return `<div class="${cardClasses}" data-ss-req-card="${kind}" data-req-user="${foundry.utils.escapeHTML(userId)}" data-req-tier="${tier}" data-req-ts="${ts}" data-req-status="${status}"${preview ? ' data-req-preview="1"' : ""}>
  <div class="ss-req-card__head">
    <span class="ss-req-card__tier"><i class="fa-solid ${iconClass}" aria-hidden="true"></i><span>${localize(titleKey)}</span></span>
    <span class="ss-req-card__status">${localize(statusKey)}</span>
  </div>
  <div class="ss-req-card__body">
    <img class="ss-req-card__avatar" src="${safePortrait}" alt="${safeName}" onerror="this.style.visibility='hidden'">
    <div class="ss-req-card__meta">
      <div class="ss-req-card__name">${safeName}</div>
      ${safeSub ? `<div class="ss-req-card__sub">${safeSub}</div>` : ""}
    </div>
  </div>
  <div class="ss-req-card__actions" hidden></div>
</div>`;
    }
    _whisperRequestToGM(userId, tier = "normal", ts = Date.now(), { preview = false } = {}) {
        try {
            const gmIds = ChatMessage.getWhisperRecipients("GM").map((u) => u.id);
            if (!gmIds.length)
                return;
            const meta = {
                kind: "request",
                userId,
                tier,
                ts,
                status: "pending",
                preview
            };
            ChatMessage.create({
                content: this._buildChatCardHTML(meta),
                whisper: gmIds,
                speaker: { alias: localize("showstopper.Requests.ChatSpeaker") },
                flags: { [MODULE_ID]: { request: meta } }
            });
        }
        catch (e) { }
    }
    _maybeAnnounceChat(userId, reqTs = Date.now()) {
        try {
            if (!game.settings.get(MODULE_ID, "requestsChatAnnounce"))
                return;
            const meta = {
                kind: "announce",
                userId,
                tier: "normal",
                ts: reqTs,
                status: "accepted"
            };
            ChatMessage.create({
                content: this._buildChatCardHTML(meta),
                speaker: { alias: localize("showstopper.Requests.ChatSpeaker") },
                flags: { [MODULE_ID]: { request: meta } }
            });
        }
        catch (e) { }
    }
    _onRenderChatMessage(message, html) {
        if (!html)
            return;
        const card = html.querySelector?.(".ss-req-card");
        if (!card)
            return;
        this._hydrateChatCard(card, message);
    }
    _syncChatCards() {
        const cards = document.querySelectorAll(".ss-req-card");
        for (const card of cards) {
            const messageId = card.closest?.("[data-message-id]")?.dataset?.messageId;
            const message = messageId ? game.messages?.get?.(messageId) : null;
            this._hydrateChatCard(card, message);
        }
    }
    _readCardMeta(card, message) {
        const flagReq = message?.flags?.[MODULE_ID]?.request;
        const userId = flagReq?.userId || card.dataset?.reqUser;
        if (!userId)
            return null;
        const kind = (flagReq?.kind || card.dataset?.ssReqCard) === "announce" ? "announce" : "request";
        const tier = (flagReq?.tier || card.dataset?.reqTier) === "urgent" ? "urgent" : "normal";
        const ts = Number(flagReq?.ts ?? card.dataset?.reqTs) || 0;
        const status = (flagReq?.status || card.dataset?.reqStatus || "pending");
        const preview = Boolean(flagReq?.preview || card.dataset?.reqPreview === "1");
        return { kind, userId, tier, ts, status, preview };
    }
    _resolveEffectiveCardStatus(meta, card) {
        if (meta.preview) {
            const localStatus = (card.dataset?.reqLocalStatus || meta.status);
            if (localStatus === "accepted")
                return "speaking";
            return (localStatus in CHAT_STATUS_KEYS ? localStatus : "pending");
        }
        const isSpeakingNow = this._floorUserId === meta.userId && (!meta.ts || !this._floorReqTs || this._floorReqTs === meta.ts);
        if (meta.kind === "announce") {
            return isSpeakingNow ? "speaking" : "released";
        }
        const liveEntry = this._queue.get(meta.userId);
        if (liveEntry && (!meta.ts || liveEntry.ts === meta.ts)) {
            return "pending";
        }
        if (isSpeakingNow) {
            return "speaking";
        }
        if (meta.status === "accepted") {
            return "released";
        }
        if (meta.status && meta.status !== "pending" && meta.status in CHAT_STATUS_KEYS) {
            return meta.status;
        }
        return "expired";
    }
    _hydrateChatCard(card, message) {
        const meta = this._readCardMeta(card, message);
        if (!meta)
            return;
        const status = this._resolveEffectiveCardStatus(meta, card);
        const isResolved = status !== "pending" && status !== "speaking";
        card.dataset.reqEffectiveStatus = status;
        card.classList.toggle("is-urgent", meta.kind === "request" && meta.tier === "urgent");
        card.classList.toggle("is-normal", meta.kind === "request" && meta.tier !== "urgent");
        card.classList.toggle("is-speaking", status === "speaking");
        card.classList.toggle("is-resolved", isResolved);
        card.classList.toggle("is-released", status === "released");
        const statusEl = card.querySelector(".ss-req-card__status");
        if (statusEl)
            statusEl.textContent = localize(CHAT_STATUS_KEYS[status]);
        const actionsEl = card.querySelector(".ss-req-card__actions");
        if (actionsEl) {
            const isGM = Boolean(game.user?.isGM);
            const isOwner = meta.userId === game.user?.id;
            const stateKey = `${status}:${isGM ? 1 : 0}:${isOwner ? 1 : 0}`;
            if (actionsEl.dataset.stateKey !== stateKey) {
                actionsEl.dataset.stateKey = stateKey;
                if (status === "pending" && isGM) {
                    actionsEl.innerHTML =
                        `<button type="button" class="ss-req-btn ss-req-btn--primary" data-req-action="accept"><i class="fa-solid fa-bullhorn" inert></i><span>${localize("showstopper.Requests.ActionGrant")}</span></button>` +
                            `<button type="button" class="ss-req-btn ss-req-btn--danger" data-req-action="dismiss"><i class="fa-solid fa-xmark" inert></i><span>${localize("showstopper.Requests.ActionDismiss")}</span></button>`;
                    actionsEl.hidden = false;
                }
                else if (status === "pending" && !isGM && isOwner) {
                    actionsEl.innerHTML =
                        `<button type="button" class="ss-req-btn ss-req-btn--danger ss-req-btn--full" data-req-action="cancel"><i class="fa-solid fa-xmark" inert></i><span>${localize("showstopper.Requests.ActionCancel")}</span></button>`;
                    actionsEl.hidden = false;
                }
                else if (status === "speaking" && (isGM || isOwner)) {
                    actionsEl.innerHTML =
                        `<button type="button" class="ss-req-btn ss-req-btn--secondary" data-req-action="release"><i class="fa-solid fa-check" inert></i><span>${localize("showstopper.Requests.ActionRelease")}</span></button>`;
                    actionsEl.hidden = false;
                }
                else {
                    actionsEl.innerHTML = "";
                    actionsEl.hidden = true;
                }
            }
        }
        if (!card.dataset.ssReqBound) {
            card.dataset.ssReqBound = "1";
            card.addEventListener("click", (e) => {
                const btn = e.target?.closest?.("button[data-req-action]");
                if (!btn)
                    return;
                e.preventDefault();
                e.stopPropagation();
                const action = btn.dataset.reqAction;
                const msgId = card.closest?.("[data-message-id]")?.dataset?.messageId;
                const msg = msgId ? game.messages?.get?.(msgId) : null;
                const current = this._readCardMeta(card, msg);
                if (!current)
                    return;
                if (current.preview) {
                    const nextMap = { accept: "speaking", dismiss: "dismissed", cancel: "cancelled", release: "released" };
                    if (nextMap[action]) {
                        card.dataset.reqLocalStatus = nextMap[action];
                        this._hydrateChatCard(card, msg);
                    }
                    return;
                }
                if (action === "accept")
                    this.accept(current.userId);
                else if (action === "dismiss")
                    this.dismiss(current.userId);
                else if (action === "cancel")
                    this.cancel(current.userId);
                else if (action === "release")
                    this.release(current.userId);
            });
        }
    }
    _persistCardStatus({ userId, reqTs, kind = "request", status, matchStatus = "pending" }) {
        if (!userId || !game.user?.isGM)
            return;
        const activeGM = game.users?.activeGM;
        if (activeGM && activeGM.id !== game.user.id)
            return;
        const list = game.messages?.contents;
        if (!Array.isArray(list) || !list.length)
            return;
        const start = Math.max(0, list.length - 60);
        for (let i = list.length - 1; i >= start; i--) {
            const msg = list[i];
            const req = msg?.flags?.[MODULE_ID]?.request;
            if (!req || req.preview || req.userId !== userId)
                continue;
            if (kind !== "any" && req.kind !== kind)
                continue;
            if (reqTs && req.ts && req.ts !== reqTs)
                continue;
            if (req.status !== matchStatus)
                continue;
            try {
                msg.update({ [`flags.${MODULE_ID}.request.status`]: status });
            }
            catch (e) { }
        }
    }
}
