import { getBoundlessController, loc } from './utils.mjs';
const BRUSH_DEFAULT_RADIUS_PX = 600;
const BRUSH_MIN_RADIUS_PX = 100;
const BRUSH_MAX_RADIUS_PX = 4000;
/**
 * GM Fog Brush tool for Boundless chunked Fog of War.
 * Drives Boundless's public `fogManager.applyBrushStrokes` / `broadcastBrushStrokes` API.
 */
export class BoundlessFogBrush {
    active = false;
    brushRadiusPx = BRUSH_DEFAULT_RADIUS_PX;
    _dragging = false;
    _erase = false;
    _lastWorld = null;
    _preview = null;
    _cachedViewRect = null;
    _listeners = null;
    get fogManager() {
        const ctrl = getBoundlessController();
        const fm = ctrl?.fogManager;
        return fm?.enabled ? fm : null;
    }
    _refreshViewRect(view) {
        const cv = globalThis.canvas;
        const v = view ?? cv?.app?.view ?? cv?.app?.canvas;
        if (!v || typeof v.getBoundingClientRect !== 'function') {
            this._cachedViewRect = null;
            return null;
        }
        const r = v.getBoundingClientRect();
        this._cachedViewRect = { left: r.left, top: r.top };
        return this._cachedViewRect;
    }
    _clientToWorld(ev) {
        const cv = globalThis.canvas;
        const view = cv?.app?.view || cv?.app?.canvas;
        if (!view || !cv?.stage)
            return null;
        const rect = this._cachedViewRect ?? this._refreshViewRect(view);
        if (!rect)
            return null;
        const sx = ev.clientX - rect.left;
        const sy = ev.clientY - rect.top;
        return cv.stage.worldTransform.applyInverse({ x: sx, y: sy });
    }
    _redrawPreview(worldPos, erase) {
        if (!this._preview || !worldPos)
            return;
        const g = this._preview;
        const scale = globalThis.canvas?.stage?.scale?.x || 1;
        const lineW = Math.max(2, 2.5 / scale);
        const color = erase ? 0xff5a5a : 0x5ce1ff;
        g.clear();
        g.lineStyle(lineW, color, 0.92);
        g.beginFill(color, 0.14);
        g.drawCircle(worldPos.x, worldPos.y, this.brushRadiusPx);
        g.endFill();
        g.visible = true;
    }
    _refreshControlsUI() {
        const uiObj = globalThis.ui;
        if (uiObj?.controls?.rendered)
            uiObj.controls.render({ reset: true });
    }
    setActive(active) {
        const g = globalThis.game;
        const cv = globalThis.canvas;
        const fm = this.fogManager;
        const next = Boolean(active && fm && g?.user?.isGM);
        if (next === this.active)
            return;
        this.active = next;
        if (!next) {
            this._teardown();
            this._refreshControlsUI();
            return;
        }
        const view = cv?.app?.view || cv?.app?.canvas;
        const PIXI = globalThis.PIXI;
        if (!view || !cv?.controls || !PIXI) {
            this.active = false;
            return;
        }
        this._preview = new PIXI.Graphics();
        this._preview.name = 'ShowstopperBoundlessFogBrushPreview';
        this._preview.zIndex = 2000;
        this._preview.eventMode = 'none';
        this._preview.visible = false;
        cv.controls.addChild(this._preview);
        const onPointerDown = (ev) => {
            if (!this.active || !cv?.lighting?.active || ev.button !== 0)
                return;
            const mgr = this.fogManager;
            if (!mgr)
                return;
            ev.preventDefault();
            ev.stopPropagation();
            this._refreshViewRect(view);
            const pos = this._clientToWorld(ev);
            if (!pos)
                return;
            this._dragging = true;
            this._erase = Boolean(ev.shiftKey);
            this._lastWorld = pos;
            this._redrawPreview(pos, this._erase);
            mgr.brushStamp?.(pos.x, pos.y, this.brushRadiusPx, { erase: this._erase, broadcast: true });
        };
        const onPointerMove = (ev) => {
            if (!this.active || !cv?.lighting?.active)
                return;
            const pos = this._clientToWorld(ev);
            if (!pos)
                return;
            const erase = this._dragging ? this._erase : Boolean(ev.shiftKey);
            this._redrawPreview(pos, erase);
            if (!this._dragging)
                return;
            const mgr = this.fogManager;
            if (!mgr)
                return;
            const prev = this._lastWorld || pos;
            const dist = Math.hypot(pos.x - prev.x, pos.y - prev.y);
            const step = Math.max(30, this.brushRadiusPx * 0.35);
            if (dist >= step) {
                const steps = Math.min(24, Math.ceil(dist / step));
                const strokes = new Array(steps);
                const r = Math.round(this.brushRadiusPx);
                const er = this._erase ? 1 : 0;
                for (let i = 1; i <= steps; i++) {
                    const t = i / steps;
                    strokes[i - 1] = [
                        Math.round(prev.x + (pos.x - prev.x) * t),
                        Math.round(prev.y + (pos.y - prev.y) * t),
                        r,
                        er
                    ];
                }
                mgr.applyBrushStrokes?.(strokes, { markDirty: true, broadcast: true });
                this._lastWorld = pos;
            }
        };
        const onPointerUp = () => {
            if (!this._dragging)
                return;
            this._dragging = false;
            this._lastWorld = null;
            this.fogManager?.flushBrushBroadcast?.();
        };
        const onWheel = (ev) => {
            if (!this.active || !cv?.lighting?.active || !ev.altKey)
                return;
            ev.preventDefault();
            ev.stopPropagation();
            const factor = ev.deltaY > 0 ? 0.85 : 1.18;
            this.brushRadiusPx = Math.max(BRUSH_MIN_RADIUS_PX, Math.min(BRUSH_MAX_RADIUS_PX, Math.round(this.brushRadiusPx * factor)));
            const pos = this._clientToWorld(ev);
            if (pos)
                this._redrawPreview(pos, Boolean(ev.shiftKey));
        };
        const onKeyDown = (ev) => {
            if (!this.active)
                return;
            if (ev.key === 'Escape') {
                const ae = document.activeElement;
                if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.tagName === 'SELECT' || ae.isContentEditable))
                    return;
                if (document.querySelector('dialog[open], .dialog.application.open'))
                    return;
                ev.preventDefault();
                ev.stopPropagation();
                this.setActive(false);
            }
        };
        const onResize = () => {
            this._cachedViewRect = null;
        };
        this._refreshViewRect(view);
        view.addEventListener('pointerdown', onPointerDown, true);
        window.addEventListener('pointermove', onPointerMove, true);
        window.addEventListener('pointerup', onPointerUp, true);
        window.addEventListener('pointercancel', onPointerUp, true);
        window.addEventListener('blur', onPointerUp);
        view.addEventListener('wheel', onWheel, { capture: true, passive: false });
        window.addEventListener('keydown', onKeyDown, true);
        window.addEventListener('resize', onResize, { passive: true });
        this._listeners = { view, onPointerDown, onPointerMove, onPointerUp, onWheel, onKeyDown, onResize };
        this._refreshControlsUI();
        globalThis.ui?.notifications?.info?.(loc('showstopper.Boundless.FogBrushHint'));
    }
    _teardown() {
        this.fogManager?.flushBrushBroadcast?.();
        this._dragging = false;
        this._lastWorld = null;
        this._cachedViewRect = null;
        if (this._listeners) {
            const { view, onPointerDown, onPointerMove, onPointerUp, onWheel, onKeyDown, onResize } = this._listeners;
            view.removeEventListener('pointerdown', onPointerDown, true);
            window.removeEventListener('pointermove', onPointerMove, true);
            window.removeEventListener('pointerup', onPointerUp, true);
            window.removeEventListener('pointercancel', onPointerUp, true);
            window.removeEventListener('blur', onPointerUp);
            view.removeEventListener('wheel', onWheel, true);
            window.removeEventListener('keydown', onKeyDown, true);
            window.removeEventListener('resize', onResize);
            this._listeners = null;
        }
        if (this._preview) {
            try {
                this._preview.parent?.removeChild(this._preview);
            }
            catch { /* ignore */ }
            if (!this._preview.destroyed) {
                try {
                    this._preview.destroy();
                }
                catch { /* ignore */ }
            }
            this._preview = null;
        }
    }
    unmount() {
        this.active = false;
        this._teardown();
    }
}
