import { VIGNETTE_CONFIG } from "../config/VignetteConfig.js";
export class VignetteRenderer {
    constructor() {
        this._root = null;
        this._layers = {};
        this._opacities = { health: 1.0, status: 1.0, popup: 1.0 };
        this._customStyles = new Map();
    }
    init() {
        this._createRoot();
        this._createLayer("health", VIGNETTE_CONFIG.ZINDEX.health);
        this._createLayer("status", VIGNETTE_CONFIG.ZINDEX.status);
        this._createLayer("popup", VIGNETTE_CONFIG.ZINDEX.popup);
    }
    _createRoot() {
        this._root = document.createElement("div");
        this._root.id = "showstopper-vignette-root";
        this._root.style.zIndex = String(VIGNETTE_CONFIG.ZINDEX.root);
        (document.getElementById("interface") ?? document.body).appendChild(this._root);
    }
    _createLayer(name, zIndex) {
        const el = document.createElement("div");
        el.id = `ss-vignette-${name}`;
        el.classList.add("ss-vignette-layer");
        el.style.zIndex = zIndex;
        this._root.appendChild(el);
        this._layers[name] = {
            el,
            currentColor: null,
            currentSize: 0.35,
            activeResolve: null
        };
    }
    setGradient(layerName, hex, size) {
        const layer = this._layers[layerName];
        if (!layer)
            return;
        layer.currentColor = hex;
        layer.currentSize = size;
        layer.el.style.background = this._buildGradient(hex, size);
    }
    _buildGradient(hex, size) {
        const stop = Math.round(size * 100);
        return `radial-gradient(ellipse at center, transparent ${stop}%, ${hex} 100%)`;
    }
    setClass(layerName, cssClass) {
        const layer = this._layers[layerName];
        if (!layer)
            return;
        const toRemove = [...layer.el.classList].filter(c => c.startsWith("ss-status-"));
        if (Array.isArray(layer.customClasses)) {
            for (const c of layer.customClasses)
                toRemove.push(c);
        }
        toRemove.forEach(c => layer.el.classList.remove(c));
        layer.customClasses = [];
        if (typeof cssClass === "string" && cssClass.trim()) {
            const classes = cssClass.trim().split(/\s+/).filter(Boolean);
            for (const c of classes)
                layer.el.classList.add(c);
            layer.customClasses = classes;
        }
    }
    injectCustomCSS(id, css) {
        if (!id || typeof css !== "string" || !css.trim())
            return;
        this.removeCustomCSS(id);
        if (typeof document === "undefined")
            return;
        const el = document.createElement("style");
        el.dataset.ssVignetteCss = String(id);
        el.textContent = css;
        document.head.appendChild(el);
        this._customStyles.set(String(id), el);
    }
    removeCustomCSS(id) {
        const key = String(id ?? "");
        const el = this._customStyles.get(key);
        if (el) {
            el.remove();
            this._customStyles.delete(key);
        }
    }
    /** Arbitrary per-layer metadata (e.g. apiId from VignetteAPI.show). */
    setLayerMeta(layerName, key, value) {
        const layer = this._layers[layerName];
        if (!layer)
            return;
        (layer.meta ??= {})[key] = value;
    }
    getLayerMeta(layerName, key) {
        const layer = this._layers[layerName];
        return layer?.meta?.[key] ?? null;
    }
    async fadeTo(layerName, targetOpacity, durationMs) {
        const layer = this._layers[layerName];
        if (!layer)
            return;
        if (durationMs <= 0) {
            layer.el.style.transition = 'none';
            layer.el.style.opacity = targetOpacity;
            return;
        }
        if (layer.activeResolve) {
            layer.activeResolve();
        }
        layer.el.style.transition = `opacity ${durationMs}ms ease`;
        layer.el.style.opacity = targetOpacity;
        return new Promise(resolve => {
            layer.activeResolve = resolve;
            const done = () => {
                layer.el.removeEventListener('transitionend', done);
                if (layer.activeResolve === resolve) {
                    layer.activeResolve = null;
                }
                resolve();
            };
            layer.el.addEventListener('transitionend', done, { once: true });
            setTimeout(done, durationMs + 50);
        });
    }
    getOpacity(layerName) {
        const layer = this._layers[layerName];
        if (!layer)
            return 0;
        return parseFloat(layer.el.style.opacity) || 0;
    }
    setLayerOpacity(name, value) {
        this._opacities[name] = value;
    }
    getLayerOpacity(name) {
        return this._opacities[name] ?? 1.0;
    }
    destroy() {
        if (this._root)
            this._root.remove();
        for (const el of this._customStyles.values())
            el.remove();
        this._customStyles.clear();
        this._root = null;
        this._layers = {};
    }
}
