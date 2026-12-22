import { emitRaw, getCurrentSocketSenderId } from "../../core/socket-manager.mjs";
export const VIGNETTE_SOCKET_NS = "vignette:cmd";
export class VignetteAPI {
    constructor(manager = null) {
        this._manager = manager;
        this._presets = new Map();
        this._pendingStatuses = new Map();
    }
    /** Attach live VignetteManager once ready, flushing any statuses/presets registered during init. */
    _attachManager(manager) {
        this._manager = manager;
        if (!manager)
            return;
        for (const def of this._pendingStatuses.values()) {
            manager.getStatus().registerStatus(def);
        }
        this._pendingStatuses.clear();
        for (const [id, def] of this._presets.entries()) {
            if (typeof def.styles === "string" && def.styles.trim()) {
                manager.getRenderer().injectCustomCSS(`preset:${id}`, def.styles);
            }
        }
        manager._refreshWatchedActor?.();
    }
    _shouldDispatchRemote(options) {
        if (!options?.broadcast)
            return false;
        if (!globalThis.game?.user?.isGM) {
            console.warn("Showstopper | vignette: broadcast is GM-only");
            return false;
        }
        return true;
    }
    _matchesLocalTarget(options) {
        const users = options?.users;
        if (!Array.isArray(users) || !users.length)
            return true;
        const uid = globalThis.game?.user?.id;
        return Boolean(uid && users.includes(uid));
    }
    _handleRemoteCommand(payload, senderId = null) {
        if (!payload || typeof payload !== "object")
            return;
        const authSenderId = senderId ?? getCurrentSocketSenderId();
        if (!authSenderId || !globalThis.game?.users?.get?.(authSenderId)?.isGM)
            return;
        if (!this._matchesLocalTarget(payload.options))
            return;
        const localOpts = { ...(payload.options ?? {}), broadcast: false };
        switch (payload.action) {
            case "flash":
                this.flash(payload.hex, localOpts);
                break;
            case "show":
                this.show(payload.hex, localOpts);
                break;
            case "hide":
                this.hide(localOpts);
                break;
            case "preset":
                this.playPreset(payload.id, localOpts);
                break;
        }
    }
    async flash(hex, options = {}) {
        if (!this._isValidHex(hex)) {
            console.warn("Showstopper | vignette.flash: недопустимый hex цвет:", hex);
            return;
        }
        if (this._shouldDispatchRemote(options)) {
            const cleanOpts = { ...options, broadcast: false };
            emitRaw(VIGNETTE_SOCKET_NS, { action: "flash", hex, options: cleanOpts, from: globalThis.game?.user?.id });
            if (!this._matchesLocalTarget(options))
                return;
        }
        if (!this._manager)
            return;
        return this._manager.getPopup().trigger(hex, options);
    }
    async show(hex, options = {}) {
        if (!this._isValidHex(hex)) {
            console.warn("Showstopper | vignette.show: недопустимый hex цвет:", hex);
            return;
        }
        if (this._shouldDispatchRemote(options)) {
            const cleanOpts = { ...options, broadcast: false };
            emitRaw(VIGNETTE_SOCKET_NS, { action: "show", hex, options: cleanOpts, from: globalThis.game?.user?.id });
            if (!this._matchesLocalTarget(options))
                return;
        }
        if (!this._manager)
            return;
        const layer = options.layer ?? "popup";
        const intensity = options.intensity ?? 0.7;
        const size = options.size ?? 0.35;
        const fadeIn = options.fadeIn ?? 500;
        const id = options.id ?? null;
        const renderer = this._manager.getRenderer();
        renderer.setGradient(layer, hex, size);
        renderer.setClass(layer, options.cssClass ?? null);
        if (id)
            renderer.setLayerMeta(layer, "apiId", id);
        return renderer.fadeTo(layer, intensity, fadeIn);
    }
    async hide(options = {}) {
        if (this._shouldDispatchRemote(options)) {
            const cleanOpts = { ...options, broadcast: false };
            emitRaw(VIGNETTE_SOCKET_NS, { action: "hide", options: cleanOpts, from: globalThis.game?.user?.id });
            if (!this._matchesLocalTarget(options))
                return;
        }
        if (!this._manager)
            return;
        const layer = options.layer ?? "popup";
        const fadeOut = options.fadeOut ?? 500;
        const renderer = this._manager.getRenderer();
        await renderer.fadeTo(layer, 0, fadeOut);
        renderer.setClass(layer, null);
    }
    /** Register or update a status vignette (works both before and after `ready`). */
    registerStatus(def) {
        if (!def || typeof def.id !== "string" || !def.id.trim()) {
            throw new Error("Showstopper | vignette.registerStatus: non-empty string 'id' is required");
        }
        if (!this._isValidHex(def.color)) {
            throw new Error(`Showstopper | vignette.registerStatus('${def.id}'): valid hex 'color' is required`);
        }
        if (!this._manager) {
            const entry = { ...def, id: def.id.trim() };
            this._pendingStatuses.set(entry.id, entry);
            return { ...entry };
        }
        const res = this._manager.getStatus().registerStatus(def);
        this._manager.getStatus().update(this._manager.watchedActor);
        return res;
    }
    /** Remove a registered status vignette by id. */
    unregisterStatus(id) {
        if (!id)
            return false;
        if (!this._manager)
            return this._pendingStatuses.delete(id);
        const ok = this._manager.getStatus().unregisterStatus(id);
        if (ok)
            this._manager.getStatus().update(this._manager.watchedActor);
        return ok;
    }
    getStatus(id) {
        if (!this._manager) {
            const pending = this._pendingStatuses.get(id);
            return pending ? { ...pending } : null;
        }
        return this._manager.getStatus().getStatus(id);
    }
    getStatuses() {
        if (!this._manager) {
            return [...this._pendingStatuses.values()].map(s => ({ ...s }));
        }
        return this._manager.getStatus().getStatuses();
    }
    /** Register a named vignette preset (`mode: 'flash' | 'show'`). */
    registerPreset(idOrDef, defMaybe) {
        const def = typeof idOrDef === "string"
            ? { ...(defMaybe ?? {}), id: idOrDef }
            : { ...(idOrDef ?? {}) };
        if (!def.id || typeof def.id !== "string" || !def.id.trim()) {
            throw new Error("Showstopper | vignette.registerPreset: non-empty string 'id' is required");
        }
        if (!this._isValidHex(def.color)) {
            throw new Error(`Showstopper | vignette.registerPreset('${def.id}'): valid hex 'color' is required`);
        }
        const id = def.id.trim();
        const entry = {
            id,
            mode: def.mode === "show" ? "show" : "flash",
            color: def.color,
            intensity: def.intensity,
            size: def.size,
            duration: def.duration,
            fadeIn: def.fadeIn,
            fadeOut: def.fadeOut,
            layer: def.layer,
            cssClass: def.cssClass ?? null,
            styles: def.styles ?? null
        };
        this._presets.set(id, entry);
        if (this._manager && typeof entry.styles === "string" && entry.styles.trim()) {
            this._manager.getRenderer().injectCustomCSS(`preset:${id}`, entry.styles);
        }
        return { ...entry };
    }
    unregisterPreset(id) {
        if (!id || !this._presets.has(id))
            return false;
        this._presets.delete(id);
        this._manager?.getRenderer()?.removeCustomCSS(`preset:${id}`);
        return true;
    }
    getPreset(id) {
        const p = this._presets.get(id);
        return p ? { ...p } : null;
    }
    getPresets() {
        return [...this._presets.values()].map(p => ({ ...p }));
    }
    /** Trigger a registered vignette preset (with optional overrides and `broadcast: true`). */
    async playPreset(id, overrides = {}) {
        const preset = this._presets.get(id);
        if (!preset) {
            console.warn(`Showstopper | vignette.playPreset: preset '${id}' is not registered`);
            return;
        }
        if (this._shouldDispatchRemote(overrides)) {
            const cleanOpts = { ...overrides, broadcast: false };
            emitRaw(VIGNETTE_SOCKET_NS, { action: "preset", id, options: cleanOpts, from: globalThis.game?.user?.id });
            if (!this._matchesLocalTarget(overrides))
                return;
        }
        const merged = { ...preset, ...overrides, broadcast: false };
        const hex = merged.color;
        if (merged.mode === "show") {
            return this.show(hex, merged);
        }
        return this.flash(hex, merged);
    }
    setStatusOverride(statusIdOrDef, options = {}) {
        this._manager?.getStatus().setOverride(statusIdOrDef, options);
    }
    clearStatusOverride() {
        if (!this._manager)
            return;
        this._manager.getStatus().clearOverride();
        this._manager.getStatus().update(this._manager.watchedActor);
    }
    setHealthOverride(ratio, options = {}) {
        this._manager?.getHealth().setOverride(ratio, options);
    }
    clearHealthOverride() {
        if (!this._manager)
            return;
        this._manager.getHealth().clearOverride();
        this._manager.getHealth().update(this._manager.watchedActor);
    }
    refresh() {
        this._manager?._refreshWatchedActor?.();
    }
    pause() {
        this._manager?.pause();
    }
    resume() {
        this._manager?.resume();
    }
    getState() {
        return this._manager ? this._manager.getState() : { paused: false, watchedActor: null, ready: false };
    }
    _isValidHex(hex) {
        return typeof hex === "string" && /^#([0-9A-Fa-f]{3}|[0-9A-Fa-f]{6}|[0-9A-Fa-f]{8})$/.test(hex);
    }
}
