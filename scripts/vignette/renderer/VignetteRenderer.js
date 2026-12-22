import { VIGNETTE_CONFIG } from "../config/VignetteConfig.js";
export class VignetteRenderer {
    constructor() {
        this._root = null;
        this._layers = {};
        this._styleEl = null;
        this._opacities = { health: 1.0, status: 1.0, popup: 1.0 };
        this._customStyles = new Map();
    }
    init() {
        this._injectStyles();
        this._createRoot();
        this._createLayer("health", VIGNETTE_CONFIG.ZINDEX.health);
        this._createLayer("status", VIGNETTE_CONFIG.ZINDEX.status);
        this._createLayer("popup", VIGNETTE_CONFIG.ZINDEX.popup);
    }
    _buildCSS() {
        return `#showstopper-vignette-root{position:fixed;inset:0;pointer-events:none;z-index:${VIGNETTE_CONFIG.ZINDEX.root}}.ss-vignette-layer{position:absolute;inset:0;opacity:0;background:transparent}.ss-vignette-layer.ss-health-pulse{animation:ss-health-pulse 4s ease-in-out infinite}.ss-status-petrified::before{content:"";position:absolute;inset:0;background-image:repeating-linear-gradient(45deg,rgba(80,60,30,0.08) 0px,rgba(80,60,30,0.08) 2px,transparent 2px,transparent 12px),repeating-linear-gradient(-45deg,rgba(60,40,10,0.06) 0px,rgba(60,40,10,0.06) 1px,transparent 1px,transparent 10px);animation:ss-petrified-pulse 6s ease-in-out infinite}.ss-status-frightened::before{content:"";position:absolute;inset:0;background-image:radial-gradient(ellipse 3px 8px at 15% 20%,rgba(120,0,180,0.15) 0%,transparent 100%),radial-gradient(ellipse 2px 6px at 80% 15%,rgba(100,0,160,0.12) 0%,transparent 100%),radial-gradient(ellipse 4px 10px at 70% 75%,rgba(120,0,180,0.15) 0%,transparent 100%),radial-gradient(ellipse 2px 7px at 25% 80%,rgba(90,0,140,0.12) 0%,transparent 100%),radial-gradient(ellipse 3px 9px at 90% 50%,rgba(110,0,170,0.13) 0%,transparent 100%),radial-gradient(ellipse 2px 5px at 5% 55%,rgba(100,0,150,0.10) 0%,transparent 100%);animation:ss-frightened-tremble 0.25s ease-in-out infinite}.ss-status-charmed::before{content:"";position:absolute;inset:0;background:radial-gradient(ellipse at 30% 35%,rgba(255,105,180,0.07) 0%,transparent 55%),radial-gradient(ellipse at 70% 65%,rgba(220,80,170,0.05) 0%,transparent 45%);animation:ss-charmed-shimmer 3s ease-in-out infinite alternate}.ss-status-poisoned::before{content:"";position:absolute;inset:0;background-image:radial-gradient(ellipse 6px 6px at 20% 30%,rgba(0,80,0,0.12) 0%,transparent 100%),radial-gradient(ellipse 4px 4px at 60% 20%,rgba(0,100,0,0.10) 0%,transparent 100%),radial-gradient(ellipse 5px 5px at 80% 60%,rgba(0,80,0,0.12) 0%,transparent 100%),radial-gradient(ellipse 3px 3px at 35% 75%,rgba(0,90,0,0.09) 0%,transparent 100%),radial-gradient(ellipse 6px 6px at 10% 65%,rgba(0,70,0,0.11) 0%,transparent 100%),radial-gradient(ellipse 4px 4px at 90% 35%,rgba(0,85,0,0.10) 0%,transparent 100%);animation:ss-poisoned-bubble 3s ease-in-out infinite}.ss-status-bleeding::before{content:"";position:absolute;inset:0;background-image:radial-gradient(ellipse 120px 80px at 50% 0%,rgba(139,0,0,0.15) 0%,transparent 100%),radial-gradient(ellipse 8px 12px at 20% 15%,rgba(139,0,0,0.20) 0%,transparent 100%),radial-gradient(ellipse 6px 10px at 80% 10%,rgba(139,0,0,0.18) 0%,transparent 100%),radial-gradient(ellipse 5px 8px at 50% 30%,rgba(139,0,0,0.15) 0%,transparent 100%),radial-gradient(ellipse 7px 14px at 35% 60%,rgba(139,0,0,0.12) 0%,transparent 100%),radial-gradient(ellipse 6px 12px at 65% 80%,rgba(139,0,0,0.10) 0%,transparent 100%);animation:ss-bleeding-drip 2s ease-in-out infinite}.ss-status-heat::before{content:"";position:absolute;inset:0;background-image:repeating-linear-gradient(90deg,transparent 0px,transparent 40px,rgba(200,80,0,0.04) 40px,rgba(200,80,0,0.04) 41px);filter:blur(1px);animation:ss-heat-shimmer 2s ease-in-out infinite}.ss-status-cold::before{content:"";position:absolute;inset:0;background-image:radial-gradient(ellipse 1px 20px at 10% 10%,rgba(123,175,196,0.12) 0%,transparent 100%),radial-gradient(ellipse 1px 15px at 30% 5%,rgba(123,175,196,0.10) 0%,transparent 100%),radial-gradient(ellipse 1px 18px at 60% 8%,rgba(123,175,196,0.12) 0%,transparent 100%),radial-gradient(ellipse 1px 22px at 85% 3%,rgba(123,175,196,0.10) 0%,transparent 100%),radial-gradient(ellipse 1px 16px at 50% 95%,rgba(123,175,196,0.11) 0%,transparent 100%),radial-gradient(ellipse 1px 19px at 15% 92%,rgba(123,175,196,0.10) 0%,transparent 100%),radial-gradient(ellipse 1px 14px at 75% 90%,rgba(123,175,196,0.12) 0%,transparent 100%);animation:ss-cold-drift 4s ease-in-out infinite alternate}.ss-status-paralyzed::before{content:"";position:absolute;inset:0;background-image:repeating-linear-gradient(0deg,transparent 0px,transparent 28px,rgba(160,90,220,0.08) 28px,rgba(160,90,220,0.08) 30px),repeating-linear-gradient(90deg,transparent 0px,transparent 28px,rgba(160,90,220,0.08) 28px,rgba(160,90,220,0.08) 30px),radial-gradient(circle 3px at 12% 22%,rgba(200,140,255,0.45) 0%,transparent 100%),radial-gradient(circle 2px at 88% 18%,rgba(200,140,255,0.40) 0%,transparent 100%),radial-gradient(circle 3px at 22% 78%,rgba(200,140,255,0.42) 0%,transparent 100%),radial-gradient(circle 2px at 78% 82%,rgba(200,140,255,0.38) 0%,transparent 100%),radial-gradient(circle 2px at 50% 8%,rgba(200,140,255,0.35) 0%,transparent 100%),radial-gradient(circle 2px at 50% 94%,rgba(200,140,255,0.35) 0%,transparent 100%);animation:ss-paralyzed-flicker 1.8s steps(2,end) infinite}@keyframes ss-paralyzed-flicker{0%,42%,58%,100%{opacity:1}45%,55%{opacity:0.55}}.ss-status-stunned::before{content:"";position:absolute;inset:0;background-image:radial-gradient(circle 2px at 20% 25%,rgba(255,230,120,0.45) 0%,transparent 100%),radial-gradient(circle 2px at 80% 30%,rgba(255,230,120,0.40) 0%,transparent 100%),radial-gradient(circle 2px at 15% 70%,rgba(255,230,120,0.42) 0%,transparent 100%),radial-gradient(circle 2px at 85% 75%,rgba(255,230,120,0.38) 0%,transparent 100%),radial-gradient(circle 2px at 50% 15%,rgba(200,170,240,0.32) 0%,transparent 100%),radial-gradient(circle 2px at 50% 85%,rgba(200,170,240,0.32) 0%,transparent 100%),radial-gradient(circle 2px at 35% 45%,rgba(255,230,120,0.30) 0%,transparent 100%),radial-gradient(circle 2px at 65% 55%,rgba(200,170,240,0.28) 0%,transparent 100%);animation:ss-stunned-spin 6s linear infinite;transform-origin:center}@keyframes ss-stunned-spin{from{transform:rotate(0deg)}to{transform:rotate(360deg)}}.ss-status-ethereal::before{content:"";position:absolute;inset:0;background-image:radial-gradient(ellipse 40% 30% at 20% 30%,rgba(120,230,220,0.18) 0%,transparent 100%),radial-gradient(ellipse 35% 25% at 80% 70%,rgba(120,230,220,0.16) 0%,transparent 100%),radial-gradient(ellipse 30% 40% at 50% 50%,rgba(180,255,245,0.10) 0%,transparent 100%);filter:blur(2px);animation:ss-ethereal-drift 5s ease-in-out infinite alternate}@keyframes ss-ethereal-drift{0%{opacity:0.55;transform:translate(-4px,-2px) scale(1.00)}50%{opacity:0.95;transform:translate(4px,3px) scale(1.04)}100%{opacity:0.60;transform:translate(-3px,2px) scale(1.00)}}.ss-status-burning::before{content:"";position:absolute;inset:0;background-image:radial-gradient(ellipse 220px 160px at 10% 95%,rgba(255,150,40,0.55) 0%,transparent 70%),radial-gradient(ellipse 200px 140px at 90% 93%,rgba(255,110,30,0.50) 0%,transparent 70%),radial-gradient(ellipse 180px 120px at 50% 100%,rgba(255,80,10,0.45) 0%,transparent 70%),radial-gradient(ellipse 120px 90px at 28% 97%,rgba(255,210,90,0.35) 0%,transparent 70%),radial-gradient(ellipse 120px 90px at 72% 98%,rgba(255,210,90,0.35) 0%,transparent 70%);filter:blur(1.5px);animation:ss-burning-flames 0.55s ease-in-out infinite alternate}.ss-status-burning::after{content:"";position:absolute;inset:0;background-image:radial-gradient(circle 4px at 15% 80%,rgba(255,220,120,0.9) 0%,transparent 70%),radial-gradient(circle 3px at 35% 70%,rgba(255,180,60,0.8) 0%,transparent 70%),radial-gradient(circle 3px at 55% 85%,rgba(255,200,80,0.85) 0%,transparent 70%),radial-gradient(circle 4px at 78% 72%,rgba(255,160,50,0.85) 0%,transparent 70%),radial-gradient(circle 3px at 92% 82%,rgba(255,220,120,0.8) 0%,transparent 70%),radial-gradient(circle 2px at 25% 60%,rgba(255,180,60,0.7) 0%,transparent 70%),radial-gradient(circle 2px at 65% 55%,rgba(255,200,80,0.7) 0%,transparent 70%),radial-gradient(circle 2px at 48% 65%,rgba(255,220,120,0.75) 0%,transparent 70%);animation:ss-burning-embers 1.8s linear infinite;filter:blur(0.5px)}@keyframes ss-burning-flames{0%{opacity:0.70;transform:translateY(0) scaleY(1.00) scaleX(1.00)}25%{opacity:0.95;transform:translateY(-6px) scaleY(1.10) scaleX(0.96)}50%{opacity:1.00;transform:translateY(-3px) scaleY(1.05) scaleX(1.04)}75%{opacity:0.85;transform:translateY(-8px) scaleY(1.14) scaleX(0.98)}100%{opacity:0.90;transform:translateY(-2px) scaleY(1.02) scaleX(1.02)}}@keyframes ss-burning-embers{0%{opacity:0;transform:translateY(0) scale(1.0)}15%{opacity:0.95;transform:translateY(-20px) scale(1.0)}50%{opacity:0.75;transform:translateY(-80px) scale(0.85)}85%{opacity:0.25;transform:translateY(-160px) scale(0.55)}100%{opacity:0;transform:translateY(-200px) scale(0.3)}}@keyframes ss-petrified-pulse{0%,100%{opacity:0.6}50%{opacity:1}}@keyframes ss-frightened-tremble{0%,100%{transform:translate(0,0)}25%{transform:translate(2px,-2px)}50%{transform:translate(-2px,1px)}75%{transform:translate(1px,2px)}}@keyframes ss-poisoned-bubble{0%,100%{opacity:0.6}50%{opacity:1}}@keyframes ss-charmed-shimmer{0%{opacity:0.3}50%{opacity:0.75}100%{opacity:0.4}}@keyframes ss-bleeding-drip{0%,100%{opacity:0.7}50%{opacity:1}}@keyframes ss-heat-shimmer{0%,100%{opacity:0.7;filter:blur(1px)}50%{opacity:1;filter:blur(2.5px)}}@keyframes ss-cold-drift{0%{background-position:0 0}100%{background-position:6px 12px}}@keyframes ss-health-pulse{0%,100%{filter:brightness(1)}50%{filter:brightness(1.35)}}`;
    }
    _injectStyles() {
        if (document.getElementById("ss-vignette-styles"))
            return;
        this._styleEl = document.createElement("style");
        this._styleEl.id = "ss-vignette-styles";
        this._styleEl.textContent = this._buildCSS();
        document.head.appendChild(this._styleEl);
    }
    _createRoot() {
        this._root = document.createElement("div");
        this._root.id = "showstopper-vignette-root";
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
        if (this._styleEl)
            this._styleEl.remove();
        for (const el of this._customStyles.values())
            el.remove();
        this._customStyles.clear();
        this._root = null;
        this._layers = {};
    }
}
