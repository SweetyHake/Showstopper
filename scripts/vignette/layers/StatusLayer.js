import { VIGNETTE_CONFIG } from "../config/VignetteConfig.js";
export class StatusLayer {
    constructor(renderer) {
        this._renderer = renderer;
        this._override = null;
        this._activeStatusId = null;
        this._cfg = VIGNETTE_CONFIG.STATUS_VIGNETTES.map(s => ({ ...s }));
        this._animCfg = VIGNETTE_CONFIG.ANIMATION;
        this._statusCfg = VIGNETTE_CONFIG.STATUS;
        this._transitioning = false;
        this._pendingStatusDef = null;
        this._gen = 0;
        this._rebuildSorted();
    }
    _rebuildSorted() {
        this._sortedStatuses = [...this._cfg].sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100));
    }
    registerStatus(def) {
        if (!def || typeof def.id !== "string" || !def.id.trim()) {
            throw new Error("Showstopper | vignette.registerStatus: non-empty string 'id' is required");
        }
        if (!def.color || typeof def.color !== "string") {
            throw new Error(`Showstopper | vignette.registerStatus('${def.id}'): 'color' hex string is required`);
        }
        const id = def.id.trim();
        const entry = {
            id,
            color: def.color,
            priority: Number.isFinite(Number(def.priority)) ? Number(def.priority) : 50,
            size: Number.isFinite(Number(def.size)) ? Number(def.size) : undefined,
            cssClass: def.cssClass ?? null
        };
        const idx = this._cfg.findIndex(s => s.id === id);
        if (idx >= 0)
            this._cfg[idx] = entry;
        else
            this._cfg.push(entry);
        if (typeof def.styles === "string" && def.styles.trim()) {
            this._renderer.injectCustomCSS(`status:${id}`, def.styles);
        }
        this._rebuildSorted();
        if (this._activeStatusId === id) {
            this._applyStatus(entry, this._animCfg.statusFadeIn);
        }
        return { ...entry };
    }
    unregisterStatus(id) {
        if (!id)
            return false;
        const idx = this._cfg.findIndex(s => s.id === id);
        if (idx < 0)
            return false;
        this._cfg.splice(idx, 1);
        this._renderer.removeCustomCSS(`status:${id}`);
        this._rebuildSorted();
        if (this._override === id)
            this._override = null;
        if (this._activeStatusId === id)
            this._clearStatus();
        return true;
    }
    getStatus(id) {
        const found = this._cfg.find(s => s.id === id);
        return found ? { ...found } : null;
    }
    getStatuses() {
        return this._sortedStatuses.map(s => ({ ...s }));
    }
    get overridden() { return this._override !== null; }
    get activeStatusId() { return this._activeStatusId; }
    setOverride(statusIdOrDef, options = {}) {
        if (statusIdOrDef && typeof statusIdOrDef === "object" && statusIdOrDef.color) {
            const tempDef = {
                id: statusIdOrDef.id ?? "__custom_override__",
                color: statusIdOrDef.color,
                size: statusIdOrDef.size,
                cssClass: statusIdOrDef.cssClass ?? null
            };
            this._override = tempDef;
            this._applyStatus(tempDef, options.fadeIn ?? this._animCfg.statusFadeIn);
            return;
        }
        const statusDef = this._cfg.find(s => s.id === statusIdOrDef);
        if (!statusDef)
            return;
        this._override = statusIdOrDef;
        this._applyStatus(statusDef, options.fadeIn ?? this._animCfg.statusFadeIn);
    }
    clearOverride() {
        this._override = null;
    }
    async update(actor) {
        if (this._override !== null)
            return;
        if (!actor) {
            this._clearStatus();
            return;
        }
        const activeEffects = actor.statuses ?? new Set();
        const topStatus = this._sortedStatuses
            .find(s => activeEffects.has(s.id));
        if (!topStatus) {
            if (this._activeStatusId !== null)
                this._clearStatus();
            return;
        }
        if (topStatus.id === this._activeStatusId)
            return;
        this._pendingStatusDef = topStatus;
        if (this._transitioning)
            return;
        await this._processQueue();
    }
    async _processQueue() {
        this._transitioning = true;
        try {
            while (this._pendingStatusDef) {
                const def = this._pendingStatusDef;
                this._pendingStatusDef = null;
                await this._transitionTo(def);
            }
        }
        finally {
            this._transitioning = false;
        }
    }
    async _transitionTo(statusDef) {
        // Transition generation guard: calling reset() mid-fadeOut parks the coroutine
        // on the renderer's fallback timer — without checking _gen it would wake up and
        // call _applyStatus, resurrecting the OLD scene's status on the new scene.
        const gen = this._gen;
        if (this._activeStatusId !== null) {
            await this._renderer.fadeTo("status", 0, this._animCfg.statusFadeOut);
            if (gen !== this._gen)
                return;
        }
        this._applyStatus(statusDef, this._animCfg.statusFadeIn);
    }
    _applyStatus(statusDef, fadeIn) {
        this._activeStatusId = statusDef.id;
        this._renderer.setGradient("status", statusDef.color, statusDef.size ?? this._statusCfg.defaultSize);
        this._renderer.setClass("status", statusDef.cssClass);
        this._renderer.fadeTo("status", this._renderer.getLayerOpacity("status"), fadeIn);
    }
    _clearStatus() {
        this._activeStatusId = null;
        this._renderer.setClass("status", null);
        this._renderer.fadeTo("status", 0, this._animCfg.statusFadeOut);
    }
    /**
     * Immediate layer reset (canvasTearDown): the layer DOM element SURVIVES scene
     * changes, and update() short-circuits on `topStatus.id === this._activeStatusId`
     * — without clearing _activeStatusId, the same status on the new scene would not
     * reappear (the layer is faded out while still believing it is active). Also strips
     * the status cssClass and discards any queued transition from the old scene.
     */
    reset() {
        // Increment generation to invalidate parked _transitionTo coroutines (see above).
        this._gen++;
        this._activeStatusId = null;
        this._pendingStatusDef = null;
        this._renderer.setClass("status", null);
        this._renderer.fadeTo("status", 0, 0);
        // An active API override survives scene changes along with the layer —
        // re-apply its visuals (otherwise update() always returns early on
        // _override !== null, leaving the layer dark until manual clearStatusOverride()).
        if (this._override !== null) {
            const def = typeof this._override === "object"
                ? this._override
                : this._cfg.find(s => s.id === this._override);
            if (def)
                this._applyStatus(def, this._animCfg.statusFadeIn);
        }
    }
    destroy() {
        this._override = null;
        this._activeStatusId = null;
        this._pendingStatusDef = null;
        this._transitioning = false;
    }
}
