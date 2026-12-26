import { BOUNDLESS_ID, getBoundlessController, smoothstep, escapeHtml, loc, getLiveStageTransform } from './utils.mjs';
export const POI_TIER_DEFAULTS = Object.freeze({
    major: {
        minScale: 0,
        fadeInEnd: 0,
        fadeOutStart: 0.115,
        maxScale: 0.175,
        defaultTargetScale: 0.085
    },
    minor: {
        minScale: 0.025,
        fadeInEnd: 0.055,
        fadeOutStart: 0.30,
        maxScale: 0.44,
        defaultTargetScale: 0.26
    },
    detail: {
        minScale: 0.070,
        fadeInEnd: 0.125,
        fadeOutStart: 0.56,
        maxScale: 0.74,
        defaultTargetScale: 0.68
    }
});
export function normalizePoiKind(kind) {
    if (kind === 'detail')
        return 'detail';
    if (kind === 'minor')
        return 'minor';
    return 'major';
}
function computePoiTierAlpha(poi, stageScale) {
    const tierKey = normalizePoiKind(poi?.kind);
    const def = POI_TIER_DEFAULTS[tierKey];
    const minS = Number.isFinite(poi?.minScale) ? poi.minScale : def.minScale;
    const maxS = Number.isFinite(poi?.maxScale) ? poi.maxScale : def.maxScale;
    const fadeInEnd = Number.isFinite(poi?.minScale)
        ? (minS > 0 ? minS * 1.85 : 0)
        : def.fadeInEnd;
    const fadeOutStart = Number.isFinite(poi?.maxScale)
        ? maxS * 0.72
        : def.fadeOutStart;
    const aIn = minS > 0 ? smoothstep(minS, Math.max(minS + 0.005, fadeInEnd), stageScale) : 1.0;
    const aOut = maxS > 0 ? smoothstep(maxS, Math.min(maxS - 0.005, fadeOutStart), stageScale) : 1.0;
    return aIn * aOut;
}
export const POI_ICON_META = Object.freeze({
    city: { labelKey: 'showstopper.Boundless.PoiIcons.City', fa: 'fa-chess-rook', defaultColor: '#f5c96b' },
    village: { labelKey: 'showstopper.Boundless.PoiIcons.Village', fa: 'fa-house-chimney', defaultColor: '#e6c37a' },
    castle: { labelKey: 'showstopper.Boundless.PoiIcons.Castle', fa: 'fa-fort-awesome', defaultColor: '#f0a85a' },
    tavern: { labelKey: 'showstopper.Boundless.PoiIcons.Tavern', fa: 'fa-beer-mug-empty', defaultColor: '#ffae66' },
    dungeon: { labelKey: 'showstopper.Boundless.PoiIcons.Dungeon', fa: 'fa-dungeon', defaultColor: '#c49bff' },
    camp: { labelKey: 'showstopper.Boundless.PoiIcons.Camp', fa: 'fa-campground', defaultColor: '#ff8c78' },
    port: { labelKey: 'showstopper.Boundless.PoiIcons.Port', fa: 'fa-anchor', defaultColor: '#8ad4f5' },
    nature: { labelKey: 'showstopper.Boundless.PoiIcons.Nature', fa: 'fa-tree', defaultColor: '#8fe0a8' },
    bridge: { labelKey: 'showstopper.Boundless.PoiIcons.Bridge', fa: 'fa-bridge', defaultColor: '#9cd4ff' },
    landmark: { labelKey: 'showstopper.Boundless.PoiIcons.Landmark', fa: 'fa-compass', defaultColor: '#ffd275' },
    pin: { labelKey: 'showstopper.Boundless.PoiIcons.Pin', fa: 'fa-location-dot', defaultColor: '#f5c96b' }
});
export function inferPoiIcon(poi) {
    if (poi?.icon && POI_ICON_META[poi.icon])
        return poi.icon;
    return poi?.kind === 'major' ? 'city' : 'pin';
}
function drawPoiGlyph(g, iconKey, r, color) {
    g.lineStyle(0);
    g.beginFill(color, 1);
    switch (iconKey) {
        case 'city': {
            g.drawRect(-r * 0.28, -r * 0.65, r * 0.56, r * 1.35);
            g.drawPolygon([-r * 0.32, -r * 0.65, 0, -r * 1.05, r * 0.32, -r * 0.65]);
            g.drawRect(-r * 0.82, -r * 0.25, r * 0.44, r * 0.95);
            g.drawPolygon([-r * 0.86, -r * 0.25, -r * 0.6, -r * 0.6, -r * 0.34, -r * 0.25]);
            g.drawRect(r * 0.38, -r * 0.25, r * 0.44, r * 0.95);
            g.drawPolygon([r * 0.34, -r * 0.25, r * 0.6, -r * 0.6, r * 0.86, -r * 0.25]);
            break;
        }
        case 'village': {
            g.drawPolygon([0, -r * 0.92, r * 0.88, -r * 0.08, -r * 0.88, -r * 0.08]);
            g.drawRect(-r * 0.62, -r * 0.1, r * 1.24, r * 0.82);
            g.endFill();
            g.beginFill(0x130f0b, 0.95);
            g.drawRect(-r * 0.18, r * 0.18, r * 0.36, r * 0.54);
            break;
        }
        case 'castle': {
            g.drawRect(-r * 0.72, -r * 0.42, r * 1.44, r * 1.14);
            g.drawRect(-r * 0.78, -r * 0.82, r * 0.38, r * 0.42);
            g.drawRect(-r * 0.19, -r * 0.82, r * 0.38, r * 0.42);
            g.drawRect(r * 0.4, -r * 0.82, r * 0.38, r * 0.42);
            g.endFill();
            g.beginFill(0x130f0b, 0.95);
            g.drawRoundedRect(-r * 0.24, r * 0.08, r * 0.48, r * 0.66, r * 0.22);
            break;
        }
        case 'tavern': {
            g.drawRoundedRect(-r * 0.56, -r * 0.55, r * 0.92, r * 1.24, r * 0.15);
            g.drawCircle(-r * 0.34, -r * 0.62, r * 0.26);
            g.drawCircle(0, -r * 0.7, r * 0.28);
            g.drawCircle(r * 0.26, -r * 0.6, r * 0.22);
            g.endFill();
            g.lineStyle(r * 0.24, color, 1);
            g.drawRoundedRect(r * 0.28, -r * 0.32, r * 0.44, r * 0.68, r * 0.2);
            return;
        }
        case 'dungeon': {
            g.drawRoundedRect(-r * 0.78, -r * 0.82, r * 1.56, r * 1.54, r * 0.74);
            g.endFill();
            g.beginFill(0x130f0b, 0.95);
            g.drawRoundedRect(-r * 0.42, -r * 0.36, r * 0.84, r * 1.12, r * 0.4);
            g.endFill();
            g.beginFill(color, 0.9);
            g.drawPolygon([0, -r * 0.22, r * 0.16, r * 0.04, 0, r * 0.3, -r * 0.16, r * 0.04]);
            break;
        }
        case 'camp': {
            g.drawPolygon([0, -r * 0.82, r * 0.88, r * 0.72, -r * 0.88, r * 0.72]);
            g.endFill();
            g.beginFill(0x130f0b, 0.95);
            g.drawPolygon([0, r * 0.02, r * 0.34, r * 0.74, -r * 0.34, r * 0.74]);
            g.endFill();
            g.lineStyle(r * 0.18, color, 1);
            g.moveTo(-r * 0.22, -r * 0.96);
            g.lineTo(r * 0.16, -r * 0.58);
            g.moveTo(r * 0.22, -r * 0.96);
            g.lineTo(-r * 0.16, -r * 0.58);
            return;
        }
        case 'port': {
            g.endFill();
            g.lineStyle(r * 0.22, color, 1);
            g.drawCircle(0, -r * 0.64, r * 0.22);
            g.moveTo(0, -r * 0.42);
            g.lineTo(0, r * 0.68);
            g.moveTo(-r * 0.46, -r * 0.16);
            g.lineTo(r * 0.46, -r * 0.16);
            const a0 = 0.18 * Math.PI;
            g.moveTo(r * 0.62 * Math.cos(a0), r * 0.12 + r * 0.62 * Math.sin(a0));
            g.arc(0, r * 0.12, r * 0.62, a0, 0.82 * Math.PI);
            return;
        }
        case 'nature': {
            g.drawPolygon([0, -r * 0.96, r * 0.56, -r * 0.24, -r * 0.56, -r * 0.24]);
            g.drawPolygon([0, -r * 0.5, r * 0.78, r * 0.38, -r * 0.78, r * 0.38]);
            g.drawRect(-r * 0.16, r * 0.36, r * 0.32, r * 0.46);
            break;
        }
        case 'bridge': {
            g.drawRect(-r * 0.88, -r * 0.38, r * 1.76, r * 0.98);
            g.drawRect(-r * 0.92, -r * 0.58, r * 1.84, r * 0.22);
            g.endFill();
            g.beginFill(0x130f0b, 0.95);
            g.drawCircle(0, r * 0.64, r * 0.56);
            break;
        }
        case 'landmark': {
            g.drawPolygon([
                0, -r * 0.96, r * 0.24, -r * 0.24, r * 0.96, 0, r * 0.24, r * 0.24,
                0, r * 0.96, -r * 0.24, r * 0.24, -r * 0.96, 0, -r * 0.24, -r * 0.24
            ]);
            break;
        }
        default: {
            g.drawPolygon([0, -r * 0.86, r * 0.66, 0, 0, r * 0.86, -r * 0.66, 0]);
            g.endFill();
            g.beginFill(0x130f0b, 0.85);
            g.drawCircle(0, 0, r * 0.22);
            break;
        }
    }
    g.endFill();
}
function rectsOverlap(a, b, pad = 0) {
    return !(a.x1 + pad < b.x0 - pad ||
        a.x0 - pad > b.x1 + pad ||
        a.y1 + pad < b.y0 - pad ||
        a.y0 - pad > b.y1 + pad);
}
function toFiniteCoord(v) {
    return (v !== null && v !== undefined && v !== '' && typeof v !== 'boolean' && Number.isFinite(Number(v)))
        ? Number(v)
        : NaN;
}
export class BoundlessPoiManager {
    flight;
    container = null;
    pins = [];
    enabled = false;
    placementActive = false;
    lastScale = -1;
    _lastLayoutScale = -1;
    lastPivotX = NaN;
    lastPivotY = NaN;
    _layoutDirty = true;
    _dragState = null;
    _contextMenuEl = null;
    _contextMenuDismiss = null;
    _contextMenuKey = null;
    _placementHintEl = null;
    _placementListeners = null;
    _poiDialogOpen = false;
    _lastOnScreenH1 = 0;
    _lastOnScreenH2 = 0;
    _lastOnScreenCount = 0;
    _pinUidSeq = 0;
    constructor(flight) {
        this.flight = flight;
    }
    resolvePois(scene, manifest = null) {
        const cfg = scene?.flags?.[BOUNDLESS_ID] || {};
        if (Array.isArray(cfg.pois))
            return cfg.pois;
        if (Array.isArray(manifest?.pois) && manifest.pois.length > 0)
            return manifest.pois;
        return [];
    }
    getEffectivePOIs(scene = globalThis.canvas?.scene) {
        if (!scene)
            return [];
        const ctrl = getBoundlessController();
        const cv = globalThis.canvas;
        const mUrl = scene.flags?.[BOUNDLESS_ID]?.manifestUrl;
        const manifest = scene.id === cv?.scene?.id
            ? ctrl?.manifest
            : (mUrl ? (ctrl?.manifestCache?.get?.(mUrl) ?? null) : null);
        const resolved = this.resolvePois(scene, manifest);
        const deepClone = globalThis.foundry?.utils?.deepClone;
        return typeof deepClone === 'function' ? deepClone(resolved || []) : JSON.parse(JSON.stringify(resolved || []));
    }
    async addPOI(poiSpec = {}, scene = globalThis.canvas?.scene) {
        const g = globalThis.game;
        const f = globalThis.foundry;
        if (!scene || !g?.user?.isGM)
            return null;
        const spec = poiSpec && typeof poiSpec === 'object' ? poiSpec : {};
        const existing = this.getEffectivePOIs(scene);
        const kind = normalizePoiKind(spec.kind);
        const dims = scene.getDimensions?.();
        const defaultCx = (dims?.sceneX ?? 0) + (dims?.sceneWidth ?? scene.width ?? 10000) * 0.5;
        const defaultCy = (dims?.sceneY ?? 0) + (dims?.sceneHeight ?? scene.height ?? 10000) * 0.5;
        const rawX = toFiniteCoord(spec.x);
        const rawY = toFiniteCoord(spec.y);
        const entry = {
            id: spec.id || f?.utils?.randomID?.() || `poi_${Date.now().toString(36)}`,
            name: spec.name || loc('showstopper.Boundless.PoiDefaultName', 'New Location'),
            subtitle: spec.subtitle || '',
            x: Math.round(Number.isFinite(rawX) ? rawX : defaultCx),
            y: Math.round(Number.isFinite(rawY) ? rawY : defaultCy),
            levelId: spec.levelId || null,
            targetScale: Number(spec.targetScale ?? spec.scale) || POI_TIER_DEFAULTS[kind].defaultTargetScale,
            color: spec.color || '#f5c96b',
            kind,
            icon: spec.icon || '',
            journalUuid: spec.journalUuid || '',
            hidden: Boolean(spec.hidden)
        };
        existing.push(entry);
        await scene.update({ [`flags.${BOUNDLESS_ID}.pois`]: existing });
        return entry;
    }
    async updatePOI(poiId, patch, scene = globalThis.canvas?.scene) {
        const g = globalThis.game;
        if (!scene || !poiId || !patch || typeof patch !== 'object' || !g?.user?.isGM)
            return null;
        const existing = this.getEffectivePOIs(scene);
        const idx = existing.findIndex((p) => p.id === poiId);
        if (idx < 0)
            return null;
        const updated = { ...existing[idx], ...patch, id: poiId };
        if ('x' in patch) {
            const nx = toFiniteCoord(patch.x);
            updated.x = Number.isFinite(nx) ? Math.round(nx) : existing[idx].x;
        }
        if ('y' in patch) {
            const ny = toFiniteCoord(patch.y);
            updated.y = Number.isFinite(ny) ? Math.round(ny) : existing[idx].y;
        }
        if ('targetScale' in patch) {
            updated.targetScale = Number(patch.targetScale) || 0.45;
            delete updated.scale;
        }
        existing[idx] = updated;
        await scene.update({ [`flags.${BOUNDLESS_ID}.pois`]: existing });
        return updated;
    }
    async removePOI(poiId, scene = globalThis.canvas?.scene) {
        const g = globalThis.game;
        if (!scene || !poiId || !g?.user?.isGM)
            return false;
        const existing = this.getEffectivePOIs(scene).filter((p) => p.id !== poiId);
        await scene.update({ [`flags.${BOUNDLESS_ID}.pois`]: existing });
        return true;
    }
    async resetPOIs(scene = globalThis.canvas?.scene) {
        const g = globalThis.game;
        if (!scene || !g?.user?.isGM)
            return false;
        await scene.update({ [`flags.${BOUNDLESS_ID}.-=pois`]: null });
        return true;
    }
    async flyTo(target, options = {}) {
        const cv = globalThis.canvas;
        const g = globalThis.game;
        const ctrl = getBoundlessController();
        if (!ctrl?.active || ctrl._mounting || !cv?.ready)
            return false;
        let poi = target;
        if (typeof target === 'string') {
            const needle = target.trim().toLowerCase();
            const isGM = Boolean(g?.user?.isGM);
            const all = this.resolvePois(cv.scene, ctrl.manifest).filter((p) => isGM || !p?.hidden);
            poi = all.find((p) => p.id === target || p.name?.toLowerCase() === needle)
                || all.find((p) => p.name?.toLowerCase().includes(needle));
        }
        if (!poi || (poi.hidden && !g?.user?.isGM))
            return false;
        const tierKey = normalizePoiKind(poi.kind);
        return this.flight.flyTo(poi, {
            ...options,
            defaultScale: POI_TIER_DEFAULTS[tierKey].defaultTargetScale
        });
    }
    mount(scene, manifest = null, { skipControlsRefresh = false } = {}) {
        const cv = globalThis.canvas;
        const PIXI = globalThis.PIXI;
        const uiObj = globalThis.ui;
        const prevEnabled = this.enabled;
        const wasPlacementActive = this.placementActive;
        this.unmount({ skipControlsRefresh: true });
        const cfg = scene?.flags?.[BOUNDLESS_ID] || {};
        this.enabled = Boolean(cfg.showPois !== false && cv?.controls && PIXI);
        if (!this.enabled) {
            if (!skipControlsRefresh && (prevEnabled !== this.enabled || wasPlacementActive) && uiObj?.controls?.rendered) {
                uiObj.controls.render({ reset: true });
            }
            return;
        }
        this.container = new PIXI.Container();
        this.container.zIndex = 650;
        this.container.sortableChildren = true;
        this.container.eventMode = 'passive';
        this.container.interactiveChildren = true;
        cv.controls.addChild(this.container);
        this.rebuild(scene, manifest);
        this.updateViewport();
        if (!skipControlsRefresh && (prevEnabled !== this.enabled || wasPlacementActive) && uiObj?.controls?.rendered) {
            uiObj.controls.render({ reset: true });
        }
    }
    rebuild(scene = globalThis.canvas?.scene, manifest = null) {
        const cv = globalThis.canvas;
        const g = globalThis.game;
        const uiObj = globalThis.ui;
        this._closeContextMenu();
        this._cancelDrag();
        if (!this.container)
            return;
        for (const p of this.pins) {
            p.root.parent?.removeChild(p.root);
            p.root.destroy({ children: true });
        }
        this.pins = [];
        const cfg = scene?.flags?.[BOUNDLESS_ID] || {};
        const prevEnabled = this.enabled;
        const wasPlacementActive = this.placementActive;
        this.enabled = cfg.showPois !== false;
        if (!this.enabled) {
            this.setPlacementActive(false, { skipUpdate: true });
            this.container.visible = false;
            if ((prevEnabled !== this.enabled || wasPlacementActive) && uiObj?.controls?.rendered) {
                uiObj.controls.render({ reset: true });
            }
            return;
        }
        if (prevEnabled !== this.enabled && uiObj?.controls?.rendered) {
            uiObj.controls.render({ reset: true });
        }
        const activeManifest = manifest ?? getBoundlessController()?.manifest;
        const viewedLevelId = cv?.level?.id;
        const pois = this.resolvePois(scene, activeManifest);
        for (let i = 0; i < pois.length; i++) {
            const poi = pois[i];
            if (!poi || !Number.isFinite(poi.x) || !Number.isFinite(poi.y))
                continue;
            if (poi.hidden && !g?.user?.isGM)
                continue;
            if (poi.levelId && viewedLevelId && poi.levelId !== viewedLevelId && !cv.level?.visibility?.levels?.has(poi.levelId)) {
                continue;
            }
            this.pins.push(this._createPin(poi, i));
        }
        this._layoutDirty = true;
        this.lastScale = -1;
        this._lastLayoutScale = -1;
        this.updateViewport();
    }
    _createPin(poi, orderIndex = 0) {
        const PIXI = globalThis.PIXI;
        const cv = globalThis.canvas;
        const g = globalThis.game;
        const f = globalThis.foundry;
        const tier = normalizePoiKind(poi.kind);
        const isMajor = tier === 'major';
        const isDetail = tier === 'detail';
        const iconKey = inferPoiIcon(poi);
        const baseColorStr = poi.hidden ? '#b87aff' : (poi.color || POI_ICON_META[iconKey]?.defaultColor || '#f5c96b');
        const parsedColor = f?.utils?.Color?.from?.(baseColorStr);
        const accentHex = parsedColor?.valid ? parsedColor.valueOf() : 0xf5c96b;
        const hasJournal = Boolean(poi.journalUuid);
        const hasSubtitle = Boolean(poi.subtitle);
        const root = new PIXI.Container();
        root.position.set(poi.x, poi.y);
        root.eventMode = 'static';
        root.cursor = 'pointer';
        const medalGroup = new PIXI.Container();
        const medalR = isMajor ? 13.5 : (isDetail ? 9.2 : 11);
        const medalY = -(medalR + (isDetail ? 7 : 9));
        const medalG = new PIXI.Graphics();
        const glyphG = new PIXI.Graphics();
        glyphG.position.set(0, medalY);
        medalGroup.addChild(medalG, glyphG);
        const drawMedal = (hover) => {
            medalG.clear();
            if (hover) {
                medalG.beginFill(accentHex, 0.22);
                medalG.drawCircle(0, medalY, medalR + 6);
                medalG.endFill();
            }
            medalG.beginFill(0x000000, 0.52);
            medalG.drawCircle(0, medalY + 2, medalR + 2.5);
            medalG.endFill();
            medalG.lineStyle(1.6, accentHex, hover ? 1.0 : 0.78);
            medalG.moveTo(0, -4);
            medalG.lineTo(0, medalY + medalR);
            medalG.lineStyle(1.5, accentHex, hover ? 1.0 : 0.9);
            medalG.beginFill(hover ? accentHex : 0x14100c, 0.95);
            medalG.drawPolygon([0, -5, 4.5, 0, 0, 5, -4.5, 0]);
            medalG.endFill();
            medalG.lineStyle(hover ? 2.2 : 1.5, accentHex, hover ? 1.0 : 0.9);
            medalG.beginFill(hover ? 0x1d1711 : 0x130f0b, 0.94);
            medalG.drawCircle(0, medalY, medalR);
            medalG.endFill();
            if (isMajor) {
                medalG.lineStyle(0.8, accentHex, hover ? 0.55 : 0.35);
                medalG.drawCircle(0, medalY, medalR - 2.6);
            }
            glyphG.clear();
            drawPoiGlyph(glyphG, iconKey, medalR * 0.55, hover ? 0xfff6e0 : accentHex);
        };
        drawMedal(false);
        const pillGroup = new PIXI.Container();
        const textResolution = Math.min(2, globalThis.window?.devicePixelRatio || 2);
        const label = new PIXI.Text(poi.name || '', new PIXI.TextStyle({
            fontFamily: 'Signika, Palatino Linotype, serif',
            fontSize: isMajor ? 14.5 : (isDetail ? 11.5 : 12.5),
            fontWeight: isMajor ? '700' : (isDetail ? '500' : '600'),
            fill: poi.hidden ? '#e8d2ff' : (isDetail ? '#efe3cc' : '#faf0dc'),
            dropShadow: true,
            dropShadowColor: '#000000',
            dropShadowBlur: 3,
            dropShadowDistance: 1,
            letterSpacing: isMajor ? 0.5 : (isDetail ? 0.15 : 0.25)
        }));
        label.resolution = textResolution;
        label.anchor.set(0.5, 0.5);
        let subLabel = null;
        if (hasSubtitle) {
            subLabel = new PIXI.Text(poi.subtitle, new PIXI.TextStyle({
                fontFamily: 'Signika, sans-serif',
                fontSize: 10.5,
                fontWeight: '400',
                fill: '#cfc4b2',
                dropShadow: true,
                dropShadowColor: '#000000',
                dropShadowBlur: 2,
                dropShadowDistance: 1
            }));
            subLabel.resolution = textResolution;
            subLabel.anchor.set(0.5, 0.5);
        }
        const padX = isMajor ? 14 : (isDetail ? 9 : 11);
        const padY = isMajor ? 5.5 : (isDetail ? 3 : 4);
        const badgeExtraRight = (hasJournal ? 12 : 0) + (poi.hidden ? 12 : 0);
        const contentW = Math.max(label.width, subLabel ? subLabel.width : 0) + badgeExtraRight;
        const contentH = label.height + (subLabel ? subLabel.height + 1 : 0);
        const boxW = Math.max(52, contentW + padX * 2);
        const boxH = contentH + padY * 2;
        const pillY = medalY - medalR - boxH * 0.5 - 6;
        const pillBg = new PIXI.Graphics();
        const drawPill = (hover) => {
            pillBg.clear();
            pillBg.beginFill(0x000000, 0.45);
            pillBg.drawRoundedRect(-boxW * 0.5, pillY - boxH * 0.5 + 2.5, boxW, boxH, 7);
            pillBg.endFill();
            pillBg.lineStyle(hover ? 2 : 1.25, accentHex, hover ? 1.0 : 0.8);
            pillBg.beginFill(hover ? 0x19140f : 0x100d0a, hover ? 0.94 : 0.84);
            pillBg.drawRoundedRect(-boxW * 0.5, pillY - boxH * 0.5, boxW, boxH, 7);
            pillBg.endFill();
            pillBg.lineStyle(0.8, 0xffffff, hover ? 0.16 : 0.08);
            pillBg.moveTo(-boxW * 0.5 + 8, pillY - boxH * 0.5 + 1.5);
            pillBg.lineTo(boxW * 0.5 - 8, pillY - boxH * 0.5 + 1.5);
            if (isMajor) {
                pillBg.lineStyle(0);
                pillBg.beginFill(accentHex, hover ? 1.0 : 0.88);
                const sx = boxW * 0.5;
                pillBg.drawPolygon([-sx, pillY - 3, -sx + 3, pillY, -sx, pillY + 3, -sx - 3, pillY]);
                pillBg.drawPolygon([sx, pillY - 3, sx + 3, pillY, sx, pillY + 3, sx - 3, pillY]);
                pillBg.endFill();
            }
            let iconCursorX = boxW * 0.5 - 10;
            if (hasJournal) {
                pillBg.lineStyle(1, accentHex, 0.9);
                pillBg.beginFill(accentHex, 0.25);
                pillBg.drawRoundedRect(iconCursorX - 4, pillY - 4.5, 8, 9, 1.5);
                pillBg.endFill();
                iconCursorX -= 12;
            }
            if (poi.hidden) {
                pillBg.lineStyle(1.2, 0xd9b3ff, 0.9);
                pillBg.drawCircle(iconCursorX, pillY, 3.5);
                pillBg.moveTo(iconCursorX - 4.5, pillY + 4.5);
                pillBg.lineTo(iconCursorX + 4.5, pillY - 4.5);
            }
        };
        drawPill(false);
        const textOffsetX = -badgeExtraRight * 0.4;
        if (subLabel) {
            label.position.set(textOffsetX, pillY - subLabel.height * 0.5 - 0.5);
            subLabel.position.set(textOffsetX, pillY + label.height * 0.5 + 0.5);
            pillGroup.addChild(pillBg, label, subLabel);
        }
        else {
            label.position.set(textOffsetX, pillY);
            pillGroup.addChild(pillBg, label);
        }
        root.addChild(medalGroup, pillGroup);
        const fullTopY = pillY - boxH * 0.5;
        const hitFull = new PIXI.Rectangle(-boxW * 0.5 - 5, fullTopY - 4, boxW + 10, (4 - fullTopY) + 8);
        const hitCompact = new PIXI.Rectangle(-(medalR + 6), medalY - medalR - 6, (medalR + 6) * 2, (4 - (medalY - medalR)) + 10);
        root.hitArea = hitFull;
        const entry = {
            poi, tier, orderIndex, iconKey, root, medalGroup, pillGroup, drawMedal, drawPill,
            hitFull, hitCompact, boxW, boxH, pillY, medalR, medalY, fullTopY,
            hovered: false, dragging: false, isMajor, isDetail, mode: 'full'
        };
        root.on('pointerover', () => {
            if (!this.container || root.destroyed)
                return;
            entry.hovered = true;
            drawMedal(true);
            drawPill(true);
            pillGroup.visible = true;
            root.alpha = 1;
            root.hitArea = hitFull;
            root.zIndex = 500;
            this.container.sortDirty = true;
            this._applyPinTransform(entry, cv.stage?.scale?.x || 1);
        });
        root.on('pointerout', () => {
            if (!this.container || root.destroyed)
                return;
            entry.hovered = false;
            if (entry.dragging)
                return;
            drawMedal(false);
            drawPill(false);
            if (entry.mode === 'compact') {
                pillGroup.visible = false;
                root.hitArea = hitCompact;
            }
            root.zIndex = isMajor ? 30 : (isDetail ? 10 : 20);
            if (this.container)
                this.container.sortDirty = true;
            this._applyPinTransform(entry, cv.stage?.scale?.x || 1);
            this._layoutDirty = true;
            this.updateViewport();
        });
        root.on('pointerdown', (ev) => {
            if (ev.button === 2) {
                ev.stopPropagation();
                ev.preventDefault?.();
                ev.originalEvent?.preventDefault?.();
                this._openContextMenu(entry, ev);
                return;
            }
            if (ev.button !== 0)
                return;
            ev.stopPropagation();
            this._closeContextMenu();
            if (ev.shiftKey && poi.journalUuid) {
                this._openLinkedJournal(poi.journalUuid);
                return;
            }
            const canDrag = g?.user?.isGM && (ev.altKey || this.placementActive);
            if (canDrag) {
                this._startPinDrag(entry, ev);
            }
            else {
                Promise.resolve(this.flyTo(poi)).catch(() => { });
            }
        });
        root.on('rightdown', (ev) => { ev.stopPropagation(); ev.preventDefault?.(); });
        root.on('rightup', (ev) => { ev.stopPropagation(); ev.preventDefault?.(); });
        root.zIndex = isMajor ? 30 : (isDetail ? 10 : 20);
        this.container.addChild(root);
        return entry;
    }
    async _openLinkedJournal(uuid) {
        if (!uuid)
            return;
        const g = globalThis.game;
        const fromUuidFn = globalThis.fromUuid;
        try {
            const doc = await fromUuidFn?.(uuid);
            if (!doc)
                return;
            if (doc.testUserPermission && !doc.testUserPermission(g.user, 'OBSERVER') && !g.user.isGM) {
                globalThis.ui?.notifications?.warn?.(loc('showstopper.Boundless.PoiJournalNoAccess'));
                return;
            }
            doc.sheet?.render?.(true);
        }
        catch (err) {
            console.warn('[showstopper] Failed to open linked POI journal:', err);
        }
    }
    _startPinDrag(entry, ev) {
        this._cancelDrag();
        const cv = globalThis.canvas;
        const PIXI = globalThis.PIXI;
        const startPointerId = ev.pointerId ?? ev.data?.pointerId;
        const startClientX = ev.clientX ?? ev.global?.x ?? 0;
        const startClientY = ev.clientY ?? ev.global?.y ?? 0;
        const origX = entry.poi.x;
        const origY = entry.poi.y;
        const getRestoredZIndex = () => (entry.hovered ? 500 : (entry.isMajor ? 30 : (entry.isDetail ? 10 : 20)));
        let moved = false;
        let cachedViewRect = null;
        const onDragResize = () => {
            cachedViewRect = null;
        };
        const toWorld = (clientX, clientY) => {
            const view = cv.app?.view || cv.app?.canvas;
            if (!view || !cv?.stage)
                return null;
            if (!cachedViewRect) {
                const r = view.getBoundingClientRect();
                cachedViewRect = { left: r.left, top: r.top };
            }
            const pt = cv.stage.toLocal(new PIXI.Point(clientX - cachedViewRect.left, clientY - cachedViewRect.top));
            return (pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)) ? pt : null;
        };
        const onMove = (moveEv) => {
            if (startPointerId !== undefined && moveEv.pointerId !== undefined && moveEv.pointerId !== startPointerId)
                return;
            if (moveEv.buttons !== undefined && (moveEv.buttons & 1) === 0) {
                onCancel();
                return;
            }
            const dist = Math.hypot(moveEv.clientX - startClientX, moveEv.clientY - startClientY);
            if (!moved && dist < 5)
                return;
            if (!moved) {
                moved = true;
                entry.dragging = true;
                entry.root.zIndex = 600;
                if (this.container)
                    this.container.sortDirty = true;
            }
            const pt = toWorld(moveEv.clientX, moveEv.clientY);
            if (pt)
                entry.root.position.set(pt.x, pt.y);
        };
        const onUp = async (upEv) => {
            if (startPointerId !== undefined && upEv.pointerId !== undefined && upEv.pointerId !== startPointerId)
                return;
            if (upEv.button !== 0)
                return;
            if (!moved) {
                cleanup(false, false);
                if (!this.placementActive)
                    Promise.resolve(this.flyTo(entry.poi)).catch(() => { });
                return;
            }
            const pt = toWorld(upEv.clientX, upEv.clientY);
            const nx = Math.round(pt ? pt.x : (Number.isFinite(entry.root.position?.x) ? entry.root.position.x : origX));
            const ny = Math.round(pt ? pt.y : (Number.isFinite(entry.root.position?.y) ? entry.root.position.y : origY));
            if (!Number.isFinite(nx) || !Number.isFinite(ny)) {
                cleanup(false, true);
                return;
            }
            entry.root.position.set(nx, ny);
            cleanup(false, false);
            try {
                const updated = await this.updatePOI(entry.poi.id, { x: nx, y: ny });
                if (!updated && !entry.root.destroyed) {
                    entry.root.position.set(origX, origY);
                    this._layoutDirty = true;
                    this.updateViewport();
                }
            }
            catch {
                if (!entry.root.destroyed) {
                    entry.root.position.set(origX, origY);
                    this._layoutDirty = true;
                    this.updateViewport();
                }
            }
        };
        const onCancel = (cancelEv) => {
            if (cancelEv?.pointerId !== undefined && startPointerId !== undefined && cancelEv.pointerId !== startPointerId)
                return;
            cleanup(false, true);
        };
        const cleanup = (skipUpdate = false, revert = false) => {
            entry.dragging = false;
            if (!entry.root.destroyed) {
                if (revert)
                    entry.root.position.set(origX, origY);
                if (!entry.hovered) {
                    entry.drawMedal?.(false);
                    entry.drawPill?.(false);
                    if (entry.mode === 'compact') {
                        if (entry.pillGroup)
                            entry.pillGroup.visible = false;
                        entry.root.hitArea = entry.hitCompact;
                    }
                }
                entry.root.zIndex = getRestoredZIndex();
                if (this.container)
                    this.container.sortDirty = true;
            }
            window.removeEventListener('pointermove', onMove, true);
            window.removeEventListener('pointerup', onUp, true);
            window.removeEventListener('pointercancel', onCancel, true);
            window.removeEventListener('blur', onCancel);
            window.removeEventListener('resize', onDragResize);
            if (this._dragState?.cleanup === cleanup)
                this._dragState = null;
            this._layoutDirty = true;
            if (!skipUpdate)
                this.updateViewport();
        };
        this._dragState = { entry, cleanup };
        window.addEventListener('pointermove', onMove, true);
        window.addEventListener('pointerup', onUp, true);
        window.addEventListener('pointercancel', onCancel, true);
        window.addEventListener('blur', onCancel);
        window.addEventListener('resize', onDragResize, { passive: true });
    }
    _cancelDrag(skipUpdate = false) {
        if (this._dragState) {
            this._dragState.cleanup(skipUpdate, true);
            this._dragState = null;
        }
    }
    _closeContextMenu() {
        if (this._contextMenuEl) {
            this._contextMenuEl.remove();
            this._contextMenuEl = null;
        }
        if (this._contextMenuDismiss) {
            window.removeEventListener('pointerdown', this._contextMenuDismiss, true);
            window.removeEventListener('wheel', this._contextMenuDismiss, true);
            if (this._contextMenuKey)
                window.removeEventListener('keydown', this._contextMenuKey, true);
            this._contextMenuDismiss = null;
            this._contextMenuKey = null;
        }
    }
    _openContextMenu(entry, ev) {
        this._closeContextMenu();
        const g = globalThis.game;
        const cv = globalThis.canvas;
        const poi = entry.poi;
        const isGM = Boolean(g?.user?.isGM);
        const items = [];
        items.push({
            id: 'fly',
            icon: 'fa-crosshairs',
            label: loc('showstopper.Boundless.PoiFly', 'Fly To'),
            run: () => Promise.resolve(this.flyTo(poi)).catch(() => { })
        });
        if (poi.journalUuid) {
            items.push({
                id: 'journal',
                icon: 'fa-book-open',
                label: loc('showstopper.Boundless.PoiOpenJournal', 'Open Journal'),
                run: () => Promise.resolve(this._openLinkedJournal(poi.journalUuid)).catch(() => { })
            });
        }
        if (isGM) {
            items.push({ divider: true });
            items.push({
                id: 'edit',
                icon: 'fa-pen-to-square',
                label: loc('showstopper.Boundless.PoiEdit', 'Edit'),
                run: () => Promise.resolve(this.openEditorDialog(cv.scene, poi)).catch(() => { })
            });
            items.push({
                id: 'toggleHidden',
                icon: poi.hidden ? 'fa-eye' : 'fa-eye-slash',
                label: poi.hidden
                    ? loc('showstopper.Boundless.PoiShowPlayers', 'Reveal to Players')
                    : loc('showstopper.Boundless.PoiHidePlayers', 'Hide from Players'),
                run: () => Promise.resolve(this.updatePOI(poi.id, { hidden: !poi.hidden })).catch(() => { })
            });
            items.push({
                id: 'delete',
                icon: 'fa-trash',
                danger: true,
                label: loc('showstopper.Boundless.PoiDelete', 'Delete'),
                run: () => Promise.resolve(this.removePOI(poi.id)).catch(() => { })
            });
        }
        const menu = document.createElement('div');
        menu.className = 'ss-bl-poi-menu';
        menu.innerHTML = `
      <div class="ss-bl-poi-menu-header">${escapeHtml(poi.name || '')}</div>
      ${items.map(it => it.divider
            ? `<div class="ss-bl-poi-menu-divider"></div>`
            : `<button type="button" class="ss-bl-poi-menu-item${it.danger ? ' is-danger' : ''}" data-act="${escapeHtml(it.id)}">
             <i class="fa-solid ${escapeHtml(it.icon)}"></i>
             <span>${escapeHtml(it.label)}</span>
           </button>`).join('')}
    `;
        document.body.appendChild(menu);
        const clientX = ev.clientX ?? ev.data?.originalEvent?.clientX ?? (window.innerWidth * 0.5);
        const clientY = ev.clientY ?? ev.data?.originalEvent?.clientY ?? (window.innerHeight * 0.5);
        const rect = menu.getBoundingClientRect();
        menu.style.left = `${Math.max(8, Math.min(window.innerWidth - rect.width - 8, clientX + 4))}px`;
        menu.style.top = `${Math.max(8, Math.min(window.innerHeight - rect.height - 8, clientY + 4))}px`;
        menu.addEventListener('click', (clickEv) => {
            const btn = clickEv.target?.closest?.('button[data-act]');
            if (!btn)
                return;
            clickEv.stopPropagation();
            const item = items.find(i => i.id === btn.dataset.act);
            this._closeContextMenu();
            item?.run?.();
        });
        this._contextMenuEl = menu;
        this._contextMenuDismiss = (downEv) => {
            if (menu.contains(downEv.target))
                return;
            this._closeContextMenu();
        };
        this._contextMenuKey = (keyEv) => {
            if (keyEv.code === 'Escape') {
                keyEv.preventDefault();
                keyEv.stopPropagation();
                this._closeContextMenu();
            }
        };
        setTimeout(() => {
            if (this._contextMenuEl !== menu)
                return;
            window.addEventListener('pointerdown', this._contextMenuDismiss, true);
            window.addEventListener('wheel', this._contextMenuDismiss, true);
            window.addEventListener('keydown', this._contextMenuKey, true);
        }, 0);
    }
    async openEditorDialog(scene, initial = {}) {
        const g = globalThis.game;
        const cv = globalThis.canvas;
        const f = globalThis.foundry;
        if (!scene || !g?.user?.isGM)
            return null;
        const DialogV2 = f?.applications?.api?.DialogV2;
        if (!DialogV2)
            return null;
        const isEdit = Boolean(initial.id);
        const currentScale = cv?.ready && cv.scene?.id === scene?.id
            ? Math.max(0.15, Math.min(1.5, Number(cv.stage.scale.x.toFixed(2))))
            : 0.45;
        const defaultIcon = inferPoiIcon(initial);
        const defaultKind = normalizePoiKind(initial.kind || (isEdit ? 'major' : 'minor'));
        const rawDefaultColor = initial.color || POI_ICON_META[defaultIcon]?.defaultColor || '#f5c96b';
        const parsedDefaultColor = f?.utils?.Color?.from?.(rawDefaultColor);
        const defaultColor = parsedDefaultColor?.valid ? parsedDefaultColor.css : '#f5c96b';
        const tierDef = POI_TIER_DEFAULTS[defaultKind];
        const defaultScale = Number(initial.targetScale ?? initial.scale ?? (isEdit ? currentScale : tierDef.defaultTargetScale)) || tierDef.defaultTargetScale;
        const iconOptions = Object.entries(POI_ICON_META).map(([key, meta]) => {
            const sel = key === defaultIcon ? 'selected' : '';
            return `<option value="${escapeHtml(key)}" ${sel}>${escapeHtml(loc(meta.labelKey, key))}</option>`;
        }).join('');
        const journalsList = Array.from(g.journal || []);
        const hasInitialJournalInWorld = Boolean(initial.journalUuid && journalsList.some(j => j.uuid === initial.journalUuid));
        const extraJournalOption = (initial.journalUuid && !hasInitialJournalInWorld)
            ? [`<option value="${escapeHtml(initial.journalUuid)}" selected>${escapeHtml(initial.journalUuid)}</option>`]
            : [];
        const journalOptions = [
            `<option value="">${escapeHtml(loc('showstopper.Boundless.PoiJournalNone', 'None'))}</option>`,
            ...extraJournalOption,
            ...journalsList.map(j => {
                const sel = j.uuid === initial.journalUuid ? 'selected' : '';
                return `<option value="${escapeHtml(j.uuid)}" ${sel}>${escapeHtml(j.name)}</option>`;
            })
        ].join('');
        const content = `
      <div class="ss-bl-poi-dialog">
        <div class="form-group">
          <label>${escapeHtml(loc('showstopper.Boundless.PoiNamePrompt', 'Location Name'))}</label>
          <div class="form-fields">
            <input type="text" name="name" value="${escapeHtml(initial.name || loc('showstopper.Boundless.PoiDefaultName', 'New Location'))}" autofocus>
          </div>
        </div>
        <div class="form-group">
          <label>${escapeHtml(loc('showstopper.Boundless.PoiSubtitle', 'Subtitle'))}</label>
          <div class="form-fields">
            <input type="text" name="subtitle" value="${escapeHtml(initial.subtitle || '')}" placeholder="${escapeHtml(loc('showstopper.Boundless.PoiSubtitlePlaceholder', 'Optional'))}">
          </div>
        </div>
        <div class="form-group">
          <label>${escapeHtml(loc('showstopper.Boundless.PoiCategory', 'Icon and Zoom Tier'))}</label>
          <div class="form-fields">
            <select name="icon">${iconOptions}</select>
            <select name="kind">
              <option value="major" ${defaultKind === 'major' ? 'selected' : ''}>${escapeHtml(loc('showstopper.Boundless.PoiKindMajor', 'Region / Capital (Macro)'))}</option>
              <option value="minor" ${defaultKind === 'minor' ? 'selected' : ''}>${escapeHtml(loc('showstopper.Boundless.PoiKindMinor', 'Location / District (Mid Zoom)'))}</option>
              <option value="detail" ${defaultKind === 'detail' ? 'selected' : ''}>${escapeHtml(loc('showstopper.Boundless.PoiKindDetail', 'Building / Spot (Close-Up)'))}</option>
            </select>
          </div>
        </div>
        <div class="form-group">
          <label>${escapeHtml(loc('showstopper.Boundless.PoiColorScale', 'Accent Color and Landing Scale'))}</label>
          <div class="form-fields">
            <input type="color" name="color" value="${escapeHtml(defaultColor)}">
            <input type="number" name="targetScale" value="${escapeHtml(defaultScale)}" min="0.02" max="2.5" step="0.001">
            <button type="button" class="ss-bl-use-cur-scale" title="${escapeHtml(loc('showstopper.Boundless.PoiUseCurrentScale', 'Use current camera scale'))}">
              <i class="fa-solid fa-magnifying-glass"></i>
            </button>
          </div>
        </div>
        <div class="form-group">
          <label>${escapeHtml(loc('showstopper.Boundless.PoiJournal', 'Linked Journal'))}</label>
          <div class="form-fields">
            <select name="journalUuid">${journalOptions}</select>
          </div>
        </div>
        <div class="form-group">
          <label>${escapeHtml(loc('showstopper.Boundless.PoiHidden', 'Hidden (GM only)'))}</label>
          <div class="form-fields">
            <input type="checkbox" name="hidden" ${initial.hidden ? 'checked' : ''}>
          </div>
        </div>
      </div>
    `;
        const title = isEdit
            ? loc('showstopper.Boundless.PoiEditTitle', 'Edit Location Pin')
            : loc('showstopper.Boundless.PoiAddHere', 'Add Location Pin');
        const res = await DialogV2.prompt({
            window: { title },
            content,
            render: (_event, dialog) => {
                const el = dialog?.element || dialog;
                const scaleBtn = el?.querySelector?.('.ss-bl-use-cur-scale');
                const scaleInput = el?.querySelector?.('input[name="targetScale"]');
                const kindSelect = el?.querySelector?.('select[name="kind"]');
                let scaleManuallyEdited = isEdit;
                scaleInput?.addEventListener('input', () => { scaleManuallyEdited = true; });
                kindSelect?.addEventListener('change', () => {
                    if (scaleManuallyEdited || !scaleInput)
                        return;
                    const k = normalizePoiKind(kindSelect.value);
                    scaleInput.value = String(POI_TIER_DEFAULTS[k].defaultTargetScale);
                });
                scaleBtn?.addEventListener('click', (ev) => {
                    ev.preventDefault();
                    if (cv?.ready && scaleInput) {
                        scaleManuallyEdited = true;
                        scaleInput.value = String(Math.max(0.02, Math.min(2.5, Number(cv.stage.scale.x.toFixed(3)))));
                    }
                });
            },
            ok: {
                label: isEdit ? loc('showstopper.Boundless.PoiSave', 'Save') : loc('showstopper.Boundless.PoiCreate', 'Create'),
                callback: (_event, button) => {
                    const els = button.form.elements;
                    const kind = normalizePoiKind(els.kind?.value);
                    const fallbackScale = POI_TIER_DEFAULTS[kind].defaultTargetScale;
                    return {
                        name: els.name?.value?.trim() || loc('showstopper.Boundless.PoiDefaultName', 'New Location'),
                        subtitle: els.subtitle?.value?.trim() || '',
                        icon: els.icon?.value || 'pin',
                        kind,
                        color: els.color?.value || defaultColor,
                        targetScale: Math.max(0.02, Math.min(2.5, Number(els.targetScale?.value) || fallbackScale)),
                        journalUuid: els.journalUuid?.value || '',
                        hidden: Boolean(els.hidden?.checked)
                    };
                }
            },
            rejectClose: false
        });
        if (!res || (g.scenes && !g.scenes.has(scene.id)))
            return null;
        if (isEdit) {
            await this.updatePOI(initial.id, res, scene);
            return { ...initial, ...res };
        }
        const dims = (cv?.ready && cv.scene?.id === scene.id) ? null : scene.getDimensions?.();
        const pivot = (cv?.ready && cv.scene?.id === scene.id)
            ? cv.stage.pivot
            : {
                x: (dims?.sceneX ?? 0) + (dims?.sceneWidth ?? scene.width ?? 10000) * 0.5,
                y: (dims?.sceneY ?? 0) + (dims?.sceneHeight ?? scene.height ?? 10000) * 0.5
            };
        return this.addPOI({
            ...res,
            x: Number.isFinite(initial.x) ? Math.round(initial.x) : Math.round(pivot.x),
            y: Number.isFinite(initial.y) ? Math.round(initial.y) : Math.round(pivot.y),
            levelId: initial.levelId ?? (cv?.scene?.id === scene.id ? cv.level?.id : null)
        }, scene);
    }
    setPlacementActive(active, { skipUpdate = false } = {}) {
        const g = globalThis.game;
        const cv = globalThis.canvas;
        const PIXI = globalThis.PIXI;
        const ctrl = getBoundlessController();
        const next = Boolean(active && g?.user?.isGM && ctrl?.active);
        if (next === this.placementActive)
            return;
        this.placementActive = next;
        const view = cv?.app?.view || cv?.app?.canvas || null;
        if (next) {
            if (view)
                view.style.cursor = 'crosshair';
            this._showPlacementHint(true);
            const onPointerDown = (ev) => {
                if (!this.placementActive || ev.button !== 0)
                    return;
                if (!cv?.ready || !cv.stage || ev.target !== view || this._poiDialogOpen)
                    return;
                if (this._contextMenuEl) {
                    ev.preventDefault();
                    ev.stopPropagation();
                    this._closeContextMenu();
                    return;
                }
                const rect = view.getBoundingClientRect();
                const sx = ev.clientX - rect.left;
                const sy = ev.clientY - rect.top;
                const worldPt = cv.stage.toLocal(new PIXI.Point(sx, sy));
                if (!Number.isFinite(worldPt?.x) || !Number.isFinite(worldPt?.y))
                    return;
                const stageScale = cv.stage.scale?.x || 1;
                const pivot = cv.stage.pivot;
                const [sw = window.innerWidth, sh = window.innerHeight] = cv.screenDimensions || [];
                const wt = getLiveStageTransform(stageScale, pivot?.x || 0, pivot?.y || 0, sw, sh);
                for (const p of this.pins) {
                    if (!p.root?.visible)
                        continue;
                    const pinX = Number.isFinite(p.root.position?.x) ? p.root.position.x : p.poi.x;
                    const pinY = Number.isFinite(p.root.position?.y) ? p.root.position.y : p.poi.y;
                    const px = wt.a * pinX + wt.tx;
                    const py = wt.d * pinY + wt.ty;
                    const hb = p.root.hitArea;
                    const boost = p.dragging ? 1.12 : (p.hovered ? 1.07 : 1.0);
                    if (hb && sx >= px + hb.x * boost && sx <= px + (hb.x + hb.width) * boost && sy >= py + hb.y * boost && sy <= py + (hb.y + hb.height) * boost) {
                        return;
                    }
                }
                ev.preventDefault();
                ev.stopPropagation();
                this._poiDialogOpen = true;
                Promise.resolve(this.openEditorDialog(cv.scene, {
                    x: Math.round(worldPt.x),
                    y: Math.round(worldPt.y),
                    levelId: cv.level?.id || null
                })).catch(() => { }).finally(() => {
                    this._poiDialogOpen = false;
                });
            };
            const onKeyDown = (ev) => {
                if (ev.code === 'Escape' && this.placementActive) {
                    if (this._contextMenuEl) {
                        ev.preventDefault();
                        ev.stopPropagation();
                        this._closeContextMenu();
                        return;
                    }
                    const target = ev.target;
                    const tag = target?.tagName;
                    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable ||
                        target?.closest?.('dialog') || document.querySelector('dialog[open]'))
                        return;
                    ev.preventDefault();
                    ev.stopPropagation();
                    this.setPlacementActive(false);
                    const uiObj = globalThis.ui;
                    if (uiObj?.controls?.rendered)
                        uiObj.controls.render({ reset: true });
                }
            };
            window.addEventListener('pointerdown', onPointerDown, true);
            window.addEventListener('keydown', onKeyDown, true);
            this._placementListeners = { onPointerDown, onKeyDown, view };
        }
        else {
            if (this._placementListeners) {
                window.removeEventListener('pointerdown', this._placementListeners.onPointerDown, true);
                window.removeEventListener('keydown', this._placementListeners.onKeyDown, true);
                if (this._placementListeners.view && this._placementListeners.view.style.cursor === 'crosshair') {
                    this._placementListeners.view.style.cursor = '';
                }
                this._placementListeners = null;
            }
            this._showPlacementHint(false);
        }
        this._layoutDirty = true;
        if (!skipUpdate)
            this.updateViewport();
    }
    _showPlacementHint(show) {
        if (!show) {
            this._placementHintEl?.remove();
            this._placementHintEl = null;
            return;
        }
        if (this._placementHintEl)
            return;
        const el = document.createElement('div');
        el.className = 'ss-bl-tool-hint';
        el.innerHTML = `<i class="fa-solid fa-map-pin"></i><span>${escapeHtml(loc('showstopper.Boundless.PoiToolHint'))}</span>`;
        document.body.appendChild(el);
        this._placementHintEl = el;
    }
    _applyPinTransform(entry, stageScale) {
        const inv = 1 / Math.max(stageScale, 0.0005);
        const boost = entry.dragging ? 1.12 : (entry.hovered ? 1.07 : 1.0);
        entry.root.scale.set(inv * boost);
    }
    updateViewport(_vp = null, overrideScale = null) {
        const cv = globalThis.canvas;
        if (!this.container || !this.enabled || !cv?.stage || !this.pins.length)
            return;
        const stageScale = overrideScale ?? (cv.stage.scale?.x || 1);
        const pivot = cv.stage.pivot;
        const px = pivot?.x || 0;
        const py = pivot?.y || 0;
        const prevScale = this._lastLayoutScale;
        const wasLayoutDirty = Boolean(this._layoutDirty);
        if (!wasLayoutDirty &&
            Math.abs(stageScale - prevScale) < 0.00005 &&
            Math.abs(px - this.lastPivotX) < 1 &&
            Math.abs(py - this.lastPivotY) < 1) {
            return;
        }
        const isPurePan = !wasLayoutDirty && Math.abs(stageScale - prevScale) < 0.00005;
        this.lastScale = stageScale;
        this.lastPivotX = px;
        this.lastPivotY = py;
        this._layoutDirty = false;
        const [sw = window.innerWidth, sh = window.innerHeight] = cv.screenDimensions || [];
        const wt = getLiveStageTransform(stageScale, px, py, sw, sh);
        const onScreen = [];
        for (let i = 0; i < this.pins.length; i++) {
            const entry = this.pins[i];
            const poi = entry.poi;
            const pinX = Number.isFinite(entry.root?.position?.x) ? entry.root.position.x : poi.x;
            const pinY = Number.isFinite(entry.root?.position?.y) ? entry.root.position.y : poi.y;
            const sx = wt.a * pinX + wt.tx;
            const sy = wt.d * pinY + wt.ty;
            if (!entry.dragging && (sx < -240 || sx > sw + 240 || sy < -180 || sy > sh + 180)) {
                entry.root.visible = false;
                if (entry.hovered) {
                    entry.hovered = false;
                    entry.drawMedal?.(false);
                    entry.drawPill?.(false);
                    entry.root.zIndex = entry.isMajor ? 30 : (entry.isDetail ? 10 : 20);
                    this.container.sortDirty = true;
                }
                continue;
            }
            let a = this.placementActive ? 0.96 : computePoiTierAlpha(poi, stageScale);
            if (poi.hidden)
                a *= 0.85;
            if (a <= 0.01 && !entry.hovered && !entry.dragging) {
                entry.root.visible = false;
                continue;
            }
            onScreen.push({ entry, sx, sy, alpha: Math.max(0.05, a) });
        }
        if (onScreen.length === 0) {
            this._lastOnScreenH1 = 0;
            this._lastOnScreenCount = 0;
            this._lastLayoutScale = stageScale;
            this.container.visible = false;
            return;
        }
        this.container.visible = true;
        let onH1 = 2166136261 >>> 0;
        let onH2 = 0;
        for (let i = 0; i < onScreen.length; i++) {
            const ent = onScreen[i].entry;
            let uid = ent._uid;
            if (!uid) {
                uid = ++this._pinUidSeq;
                ent._uid = uid;
            }
            onH1 = Math.imul(onH1 ^ uid, 16777619) >>> 0;
            onH2 = ((onH2 << 5) - onH2 + uid + 1) | 0;
        }
        if (isPurePan && onScreen.length === this._lastOnScreenCount && onH1 === this._lastOnScreenH1 && onH2 === this._lastOnScreenH2) {
            return;
        }
        this._lastLayoutScale = stageScale;
        this._lastOnScreenCount = onScreen.length;
        this._lastOnScreenH1 = onH1;
        this._lastOnScreenH2 = onH2;
        const tierWeight = (e) => (e.isMajor ? 3 : (e.isDetail ? 1 : 2));
        onScreen.sort((a, b) => {
            const pa = (a.entry.dragging ? 8 : 0) + (a.entry.hovered ? 4 : 0);
            const pb = (b.entry.dragging ? 8 : 0) + (b.entry.hovered ? 4 : 0);
            if (pa !== pb)
                return pb - pa;
            if (stageScale > 0.10 && Math.abs(b.alpha - a.alpha) > 0.18)
                return b.alpha - a.alpha;
            const twDiff = tierWeight(b.entry) - tierWeight(a.entry);
            if (twDiff !== 0)
                return twDiff;
            return a.entry.orderIndex - b.entry.orderIndex;
        });
        const CELL = 96;
        const fullGrid = new Map();
        const medalGrid = new Map();
        const insertGrid = (grid, r) => {
            const cx0 = Math.floor(r.x0 / CELL), cy0 = Math.floor(r.y0 / CELL);
            const cx1 = Math.floor(r.x1 / CELL), cy1 = Math.floor(r.y1 / CELL);
            for (let cy = cy0; cy <= cy1; cy++) {
                for (let cx = cx0; cx <= cx1; cx++) {
                    const gk = ((cx + 32768) << 16) ^ (cy + 32768);
                    let arr = grid.get(gk);
                    if (!arr) {
                        arr = [];
                        grid.set(gk, arr);
                    }
                    arr.push(r);
                }
            }
        };
        const overlapsGrid = (grid, r, pad) => {
            if (grid.size === 0)
                return false;
            const cx0 = Math.floor((r.x0 - pad) / CELL), cy0 = Math.floor((r.y0 - pad) / CELL);
            const cx1 = Math.floor((r.x1 + pad) / CELL), cy1 = Math.floor((r.y1 + pad) / CELL);
            for (let cy = cy0; cy <= cy1; cy++) {
                for (let cx = cx0; cx <= cx1; cx++) {
                    const arr = grid.get(((cx + 32768) << 16) ^ (cy + 32768));
                    if (!arr)
                        continue;
                    for (let i = 0; i < arr.length; i++) {
                        if (rectsOverlap(r, arr[i], pad))
                            return true;
                    }
                }
            }
            return false;
        };
        for (let idx = 0; idx < onScreen.length; idx++) {
            const { entry, sx, sy, alpha } = onScreen[idx];
            const fullRect = { x0: sx - entry.boxW * 0.5, y0: sy + entry.fullTopY, x1: sx + entry.boxW * 0.5, y1: sy + 6 };
            const medalRect = { x0: sx - entry.medalR, y0: sy + entry.medalY - entry.medalR, x1: sx + entry.medalR, y1: sy + 6 };
            if (entry.hovered || entry.dragging) {
                entry.mode = 'full';
                entry.root.visible = true;
                entry.root.alpha = 1;
                entry.pillGroup.visible = true;
                entry.root.hitArea = entry.hitFull;
                this._applyPinTransform(entry, stageScale);
                insertGrid(fullGrid, fullRect);
                insertGrid(medalGrid, medalRect);
                continue;
            }
            if (!overlapsGrid(fullGrid, fullRect, 6) && !overlapsGrid(medalGrid, fullRect, 3)) {
                entry.mode = 'full';
                entry.root.visible = true;
                entry.root.alpha = alpha;
                entry.pillGroup.visible = true;
                entry.root.hitArea = entry.hitFull;
                this._applyPinTransform(entry, stageScale);
                insertGrid(fullGrid, fullRect);
                insertGrid(medalGrid, medalRect);
                continue;
            }
            if (!overlapsGrid(medalGrid, medalRect, 4) || this.placementActive) {
                entry.mode = 'compact';
                entry.root.visible = true;
                entry.root.alpha = alpha * 0.92;
                entry.pillGroup.visible = false;
                entry.root.hitArea = entry.hitCompact;
                this._applyPinTransform(entry, stageScale);
                insertGrid(medalGrid, medalRect);
                continue;
            }
            entry.mode = 'hidden';
            entry.root.visible = false;
        }
    }
    unmount({ skipControlsRefresh = false } = {}) {
        const uiObj = globalThis.ui;
        const shouldRefreshControls = !skipControlsRefresh && (this.enabled || this.placementActive);
        this.enabled = false;
        this.setPlacementActive(false, { skipUpdate: true });
        this._closeContextMenu();
        this._cancelDrag(true);
        if (this.container) {
            try {
                this.container.parent?.removeChild(this.container);
            }
            catch { /* ignore */ }
            if (!this.container.destroyed) {
                try {
                    this.container.destroy({ children: true });
                }
                catch { /* ignore */ }
            }
            this.container = null;
        }
        this.pins = [];
        this.lastScale = -1;
        this._lastLayoutScale = -1;
        this.lastPivotX = NaN;
        this.lastPivotY = NaN;
        this._layoutDirty = true;
        if (shouldRefreshControls && uiObj?.controls?.rendered) {
            uiObj.controls.render({ reset: true });
        }
    }
}
