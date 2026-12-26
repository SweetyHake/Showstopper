import { BOUNDLESS_ID, getBoundlessController, smoothstep, escapeHtml, loc, getLiveStageTransform, isTextureUsable, resolveFoundryRoute, hasTokenPermissionLazy } from './utils.mjs';
import { registerCanvasAnimatePanMiddleware } from '../../core/canvas-pan-hook.mjs';
const CHAR_PIN_FADE_START = 0.38;
const CHAR_PIN_FADE_FULL = 0.20;
const FOCUS_TARGET_SCALE = 0.85;
const GTA_MIN_WORLD_DIST_PX = 1800;
const GTA_SCREEN_DIAG_MULT = 1.15;
const GTA_MACRO_SCALE_THRESHOLD = 0.45;
const MAX_GM_FALLBACK_PCS = 6;
let _lastCharPinViewportFrame = -1;
function isDefaultAvatar(src) {
    if (!src)
        return true;
    return /mystery-man\.svg$/i.test(src);
}
function resolvePortraitSrc(tokenDoc, actor) {
    const actorImg = actor?.img || tokenDoc?.baseActor?.img;
    const ringSubject = tokenDoc?.ring?.enabled
        ? (tokenDoc?._source?.ring?.subject?.texture || tokenDoc?.ring?.subject?.texture)
        : null;
    const tokImg = ringSubject || tokenDoc?.texture?.src;
    if (actorImg && !isDefaultAvatar(actorImg))
        return actorImg;
    if (tokImg && !isDefaultAvatar(tokImg))
        return tokImg;
    return actorImg || tokImg || 'icons/svg/mystery-man.svg';
}
function loadImageElement(src) {
    return new Promise((resolve, reject) => {
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.onload = () => resolve(img);
        img.onerror = (err) => reject(err);
        img.src = resolveFoundryRoute(src);
    });
}
async function bakeCircularAvatarTexture(src, sizePx = 128) {
    const f = globalThis.foundry;
    const PIXI = globalThis.PIXI;
    let source = null;
    try {
        source = await loadImageElement(src);
    }
    catch {
        const tex = await f?.canvas?.loadTexture?.(src)?.catch?.(() => null);
        source = tex?.baseTexture?.resource?.source || null;
    }
    if (!source || !PIXI)
        return null;
    const iw = source.naturalWidth || source.videoWidth || source.width || 0;
    const ih = source.naturalHeight || source.videoHeight || source.height || 0;
    if (iw <= 0 || ih <= 0)
        return null;
    const c = document.createElement('canvas');
    c.width = sizePx;
    c.height = sizePx;
    const ctx = c.getContext('2d');
    if (!ctx)
        return null;
    ctx.save();
    ctx.beginPath();
    ctx.arc(sizePx * 0.5, sizePx * 0.5, sizePx * 0.5 - 1, 0, Math.PI * 2);
    ctx.closePath();
    ctx.clip();
    ctx.fillStyle = '#14110d';
    ctx.fillRect(0, 0, sizePx, sizePx);
    let sx = 0, sy = 0, sw = iw, sh = ih;
    if (ih > iw * 1.12) {
        sw = iw;
        sh = iw;
        sy = Math.max(0, (ih - sh) * 0.16);
    }
    else if (iw > ih * 1.12) {
        sh = ih;
        sw = ih;
        sx = Math.max(0, (iw - sw) * 0.5);
    }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source, sx, sy, sw, sh, 0, 0, sizePx, sizePx);
    ctx.restore();
    return PIXI.Texture.from(c);
}
function getTokenWorldCenter(tokenDoc) {
    const cv = globalThis.canvas;
    const obj = tokenDoc?._object;
    if (obj && !obj.destroyed && obj.center && Number.isFinite(obj.center.x) && Number.isFinite(obj.center.y)) {
        return { x: obj.center.x, y: obj.center.y };
    }
    try {
        const pt = tokenDoc?.getCenterPoint?.();
        if (pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
            return { x: pt.x, y: pt.y };
        }
    }
    catch { /* ignore */ }
    const gridSize = cv?.grid?.size || tokenDoc?.parent?.grid?.size || 100;
    const w = (Number(tokenDoc?.width) || 1) * gridSize;
    const h = (Number(tokenDoc?.height) || 1) * gridSize;
    return {
        x: (Number(tokenDoc?.x) || 0) + w * 0.5,
        y: (Number(tokenDoc?.y) || 0) + h * 0.5
    };
}
function shouldUseGtaSwitch(tokenDoc, curScale = null) {
    const cv = globalThis.canvas;
    if (!tokenDoc || !cv?.stage)
        return false;
    if (tokenDoc.level && cv.level?.id && tokenDoc.level !== cv.level.id)
        return true;
    const scale0 = curScale ?? (cv.stage.scale?.x || 1);
    if (scale0 < GTA_MACRO_SCALE_THRESHOLD)
        return true;
    const pos = getTokenWorldCenter(tokenDoc);
    const pivot = cv.stage.pivot;
    const dist = Math.hypot(pos.x - (pivot?.x || 0), pos.y - (pivot?.y || 0));
    const [sw = window.innerWidth || 1600, sh = window.innerHeight || 900] = cv.screenDimensions || [];
    const screenDiagWorld = Math.hypot(sw, sh) / Math.max(scale0, 1e-4);
    return dist >= Math.max(GTA_MIN_WORLD_DIST_PX, screenDiagWorld * GTA_SCREEN_DIAG_MULT);
}
function formatWorldDistance(dx, dy) {
    const cv = globalThis.canvas;
    const distPx = Math.hypot(dx, dy);
    const gridSize = cv?.grid?.size || cv?.scene?.grid?.size || 100;
    const gridDist = cv?.grid?.distance || cv?.scene?.grid?.distance || 5;
    const units = cv?.grid?.units || cv?.scene?.grid?.units || '';
    const val = Math.round((distPx / Math.max(1, gridSize)) * gridDist);
    if (val >= 10000)
        return `${(val / 1000).toFixed(1)}k${units ? ' ' + units : ''}`;
    return `${val}${units ? ' ' + units : ''}`;
}
export class BoundlessCharacterPinManager {
    flight;
    container = null;
    edgeLayerEl = null;
    entries = [];
    enabled = true;
    _ticker = null;
    _tickerFn = null;
    _tickerAdded = false;
    _pulsePhase = 0;
    _lastSidebarCheckMs = 0;
    _lastWinW = 0;
    _lastWinH = 0;
    _cachedLeftInset = 116;
    _cachedRightInset = 44;
    _rebuildQueued = false;
    _vpQueued = false;
    _avatarTexCache = new Map();
    _avatarTexOwned = [];
    _lastTacticalScale = FOCUS_TARGET_SCALE;
    _mountGen = 0;
    constructor(flight) {
        this.flight = flight;
    }
    mount(scene) {
        const cv = globalThis.canvas;
        const PIXI = globalThis.PIXI;
        this.unmount();
        this._lastSidebarCheckMs = 0;
        const cfg = scene?.flags?.[BOUNDLESS_ID] || {};
        this.enabled = cfg.showCharacterPins !== false;
        if (!this.enabled || !cv?.controls || !PIXI)
            return;
        this.container = new PIXI.Container();
        this.container.zIndex = 670;
        this.container.sortableChildren = true;
        this.container.eventMode = 'passive';
        this.container.interactiveChildren = true;
        cv.controls.addChild(this.container);
        document.getElementById('ss-bl-char-edge-layer')?.remove();
        const edgeEl = document.createElement('div');
        edgeEl.id = 'ss-bl-char-edge-layer';
        edgeEl.className = 'ss-bl-char-edge-layer';
        document.body.appendChild(edgeEl);
        this.edgeLayerEl = edgeEl;
        this._tickerFn = (delta) => this._stepPulse(delta);
        this._ticker = cv.app?.ticker || null;
        this._tickerAdded = false;
        this.rebuild(scene);
        this.updateViewport();
    }
    _setTickerActive(active) {
        const shouldRun = Boolean(active && this.enabled && this._tickerFn && this._ticker);
        if (shouldRun === this._tickerAdded)
            return;
        if (shouldRun) {
            this._ticker.add?.(this._tickerFn);
            this._tickerAdded = true;
        }
        else {
            this._ticker.remove?.(this._tickerFn);
            this._tickerAdded = false;
        }
    }
    scheduleRebuild() {
        if (!this.enabled || !getBoundlessController()?.active || this._rebuildQueued)
            return;
        this._rebuildQueued = true;
        queueMicrotask(() => {
            this._rebuildQueued = false;
            const cv = globalThis.canvas;
            if (!this.enabled || !getBoundlessController()?.active || !cv?.scene)
                return;
            this.rebuild(cv.scene);
        });
    }
    _scheduleViewportUpdate() {
        if (!this.enabled || !getBoundlessController()?.active || this._vpQueued)
            return;
        this._vpQueued = true;
        queueMicrotask(() => {
            this._vpQueued = false;
            if (this.enabled && getBoundlessController()?.active)
                this.updateViewport();
        });
    }
    _collectTrackedTargets(scene) {
        const g = globalThis.game;
        const cv = globalThis.canvas;
        const f = globalThis.foundry;
        if (!scene?.tokens?.size)
            return [];
        const tokens = Array.from(scene.tokens);
        const usersList = Array.from(g?.users || []);
        const viewedLevelId = cv?.level?.id || null;
        const isGM = Boolean(g?.user?.isGM);
        const results = [];
        const seenTokenIds = new Set();
        const bestTokenByActorId = new Map();
        const tokenScore = (tok) => (tok.actorLink ? 2 : 0) + (viewedLevelId && tok.level === viewedLevelId ? 1 : 0);
        for (let i = 0; i < tokens.length; i++) {
            const tok = tokens[i];
            if (!tok?.actorId)
                continue;
            if (!isGM) {
                if (tok.hidden)
                    continue;
                if (!hasTokenPermissionLazy(tok, g?.user, 'OBSERVER'))
                    continue;
            }
            const prev = bestTokenByActorId.get(tok.actorId);
            if (!prev || tokenScore(tok) > tokenScore(prev)) {
                bestTokenByActorId.set(tok.actorId, tok);
            }
        }
        const pushEntry = (tokenDoc, user, isSelf) => {
            if (!tokenDoc || seenTokenIds.has(tokenDoc.id))
                return;
            seenTokenIds.add(tokenDoc.id);
            const actor = (!tokenDoc.isLazyDelta && tokenDoc.actor) ? tokenDoc.actor : (tokenDoc.baseActor || null);
            const rawColor = user?.color?.css || (typeof user?.color === 'string' ? user.color : null) || (isSelf ? '#f5c96b' : '#58d5ff');
            const parsedColor = f?.utils?.Color?.from?.(rawColor);
            results.push({
                id: tokenDoc.id,
                tokenDoc,
                actor,
                user,
                isSelf,
                name: tokenDoc.name || actor?.name || loc('showstopper.Boundless.CharFallbackName', 'Character'),
                colorCss: rawColor,
                colorHex: parsedColor?.valid ? parsedColor.valueOf() : (isSelf ? 0xf5c96b : 0x58d5ff),
                portraitSrc: resolvePortraitSrc(tokenDoc, actor)
            });
        };
        if (g?.user?.character) {
            const tok = bestTokenByActorId.get(g.user.character.id);
            if (tok)
                pushEntry(tok, g.user, true);
        }
        if (!isGM && results.length === 0) {
            let ownFallback = null;
            for (let i = 0; i < tokens.length; i++) {
                const tok = tokens[i];
                if (tok.hidden)
                    continue;
                if (!hasTokenPermissionLazy(tok, g?.user, 'OWNER'))
                    continue;
                if (viewedLevelId && tok.level === viewedLevelId) {
                    ownFallback = tok;
                    break;
                }
                if (!ownFallback)
                    ownFallback = tok;
            }
            if (ownFallback)
                pushEntry(ownFallback, g.user, true);
        }
        if (isGM) {
            for (let i = 0; i < usersList.length; i++) {
                const u = usersList[i];
                if (!u?.character || u.id === g?.user?.id)
                    continue;
                const tok = bestTokenByActorId.get(u.character.id);
                if (tok)
                    pushEntry(tok, u, false);
            }
            if (results.length === 0) {
                let count = 0;
                for (let i = 0; i < tokens.length; i++) {
                    const tok = tokens[i];
                    const base = tok.baseActor;
                    const isPc = tok.actorLink || base?.type === 'character' || base?.hasPlayerOwner;
                    if (!isPc)
                        continue;
                    let ownerUser = g?.user;
                    for (let j = 0; j < usersList.length; j++) {
                        const u = usersList[j];
                        if (!u.isGM && hasTokenPermissionLazy(tok, u, 'OWNER')) {
                            ownerUser = u;
                            break;
                        }
                    }
                    pushEntry(tok, ownerUser, count === 0);
                    if (++count >= MAX_GM_FALLBACK_PCS)
                        break;
                }
            }
        }
        return results;
    }
    rebuild(scene = globalThis.canvas?.scene) {
        const cv = globalThis.canvas;
        if (!this.container || !this.edgeLayerEl)
            return;
        const cfg = scene?.flags?.[BOUNDLESS_ID] || {};
        this.enabled = cfg.showCharacterPins !== false;
        if (!this.enabled) {
            if (this._tickerFn) {
                (this._ticker || cv?.app?.ticker)?.remove?.(this._tickerFn);
                this._tickerAdded = false;
            }
            for (const e of this.entries) {
                e.root?.parent?.removeChild(e.root);
                e.root?.destroy?.({ children: true });
                e.edgeEl?.remove();
            }
            this.entries = [];
            this.container.visible = false;
            this.edgeLayerEl.style.display = 'none';
            return;
        }
        this.edgeLayerEl.style.display = '';
        const targets = this._collectTrackedTargets(scene);
        if (targets.length === this.entries.length) {
            let identical = true;
            for (let i = 0; i < targets.length; i++) {
                const t = targets[i], e = this.entries[i];
                if (e.id !== t.id || e.name !== t.name || e.colorCss !== t.colorCss || e.portraitSrc !== t.portraitSrc || e.isSelf !== t.isSelf) {
                    identical = false;
                    break;
                }
            }
            if (identical) {
                for (let i = 0; i < targets.length; i++) {
                    this.entries[i].tokenDoc = targets[i].tokenDoc;
                    this.entries[i].actor = targets[i].actor;
                    this.entries[i].user = targets[i].user;
                }
                this.updateViewport();
                return;
            }
        }
        for (const e of this.entries) {
            e.root?.parent?.removeChild(e.root);
            e.root?.destroy?.({ children: true });
            e.edgeEl?.remove();
        }
        this.entries = [];
        for (const target of targets)
            this._createEntry(target);
        this.updateViewport();
    }
    _createEntry(target) {
        const PIXI = globalThis.PIXI;
        const cv = globalThis.canvas;
        const { tokenDoc, isSelf, colorHex, colorCss, name, portraitSrc } = target;
        const radius = isSelf ? 20 : 17;
        const circleY = -(radius + 11);
        const root = new PIXI.Container();
        const pos = getTokenWorldCenter(tokenDoc);
        root.position.set(pos.x, pos.y);
        root.eventMode = 'static';
        root.cursor = 'pointer';
        root.zIndex = isSelf ? 30 : 15;
        const pulseRing = new PIXI.Graphics();
        pulseRing.lineStyle(2, colorHex, 0.75);
        pulseRing.drawCircle(0, 0, radius + 3);
        pulseRing.position.set(0, circleY);
        const frameG = new PIXI.Graphics();
        const drawFrame = (hover) => {
            frameG.clear();
            frameG.beginFill(0x000000, 0.55);
            frameG.drawCircle(0, circleY + 2.5, radius + 3.5);
            frameG.endFill();
            frameG.beginFill(colorHex, hover ? 1.0 : 0.94);
            frameG.drawPolygon([-7, circleY + radius - 2, 7, circleY + radius - 2, 0, -1]);
            frameG.endFill();
            frameG.beginFill(0xffffff, 0.95);
            frameG.drawCircle(0, 0, 2.5);
            frameG.endFill();
            frameG.beginFill(0x14110d, 0.98);
            frameG.drawCircle(0, circleY, radius);
            frameG.endFill();
            frameG.lineStyle(hover ? 3.5 : 2.8, colorHex, 1.0);
            frameG.drawCircle(0, circleY, radius + 0.5);
            if (isSelf) {
                frameG.lineStyle(1, 0xffffff, hover ? 0.65 : 0.35);
                frameG.drawCircle(0, circleY, radius - 2.2);
            }
        };
        drawFrame(false);
        const sprite = new PIXI.Sprite(PIXI.Texture.EMPTY);
        sprite.anchor.set(0.5, 0.5);
        sprite.position.set(0, circleY);
        const diam = (radius - 1.5) * 2;
        sprite.width = diam;
        sprite.height = diam;
        this._getCircularAvatarTexture(portraitSrc).then((tex) => {
            if (!isTextureUsable(tex) || sprite.destroyed)
                return;
            sprite.texture = tex;
            sprite.width = diam;
            sprite.height = diam;
        }).catch(() => { });
        const namePill = new PIXI.Container();
        const label = new PIXI.Text(name, new PIXI.TextStyle({
            fontFamily: 'Signika, sans-serif',
            fontSize: isSelf ? 12.5 : 11.5,
            fontWeight: '700',
            fill: '#fff8eb',
            dropShadow: true,
            dropShadowColor: '#000000',
            dropShadowBlur: 2,
            dropShadowDistance: 1
        }));
        label.resolution = Math.min(2, globalThis.window?.devicePixelRatio || 2);
        label.anchor.set(0.5, 0.5);
        const pw = Math.max(36, label.width + 14);
        const ph = label.height + 6;
        const py = circleY - radius - ph * 0.5 - 6;
        const pillG = new PIXI.Graphics();
        pillG.lineStyle(1.2, colorHex, 0.9);
        pillG.beginFill(0x110e0b, 0.88);
        pillG.drawRoundedRect(-pw * 0.5, py - ph * 0.5, pw, ph, 5);
        pillG.endFill();
        label.position.set(0, py);
        namePill.addChild(pillG, label);
        namePill.visible = isSelf;
        root.addChild(pulseRing, frameG, sprite, namePill);
        root.hitArea = new PIXI.Rectangle(-(radius + 8), circleY - radius - 8, (radius + 8) * 2, radius * 2 + 24);
        const edgeEl = document.createElement('button');
        edgeEl.type = 'button';
        edgeEl.className = `ss-bl-char-edge${isSelf ? ' is-self' : ''}`;
        edgeEl.style.setProperty('--ss-bl-char-color', colorCss);
        edgeEl.style.display = 'none';
        edgeEl.innerHTML = `
      <span class="ss-bl-char-edge-arrow"></span>
      <span class="ss-bl-char-edge-ring">
        <img class="ss-bl-char-edge-img" src="${escapeHtml(resolveFoundryRoute(portraitSrc))}" alt="${escapeHtml(name)}" draggable="false">
      </span>
      <span class="ss-bl-char-edge-level-badge" style="display:none;"><i class="fa-solid fa-layer-group"></i></span>
      <span class="ss-bl-char-edge-tip">
        <span class="ss-bl-char-edge-name">${escapeHtml(name)}</span>
        <span class="ss-bl-char-edge-sub"></span>
      </span>
    `;
        const arrowEl = edgeEl.querySelector('.ss-bl-char-edge-arrow');
        const levelBadgeEl = edgeEl.querySelector('.ss-bl-char-edge-level-badge');
        const subEl = edgeEl.querySelector('.ss-bl-char-edge-sub');
        const entry = {
            ...target, root, pulseRing, frameG, drawFrame, namePill,
            edgeEl, arrowEl, levelBadgeEl, subEl, radius, hovered: false, worldVisible: false
        };
        root.on('pointerover', () => {
            if (!this.container || root.destroyed)
                return;
            entry.hovered = true;
            drawFrame(true);
            namePill.visible = true;
            root.alpha = 1;
            root.zIndex = 600;
            this.container.sortDirty = true;
            this._applyPinScale(entry, cv.stage?.scale?.x || 1);
        });
        root.on('pointerout', () => {
            if (!this.container || root.destroyed)
                return;
            entry.hovered = false;
            drawFrame(false);
            namePill.visible = isSelf;
            root.zIndex = isSelf ? 30 : 15;
            this.container.sortDirty = true;
            const stageScale = cv.stage?.scale?.x || 1;
            root.alpha = smoothstep(CHAR_PIN_FADE_START, CHAR_PIN_FADE_FULL, stageScale);
            this._applyPinScale(entry, stageScale);
        });
        root.on('pointerdown', (ev) => {
            if (ev.button !== 0)
                return;
            ev.stopPropagation();
            Promise.resolve(this.focusEntry(entry, { instant: Boolean(ev.shiftKey) })).catch(() => { });
        });
        edgeEl.addEventListener('click', (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            Promise.resolve(this.focusEntry(entry, { instant: Boolean(ev.shiftKey) })).catch(() => { });
        });
        this.container.addChild(root);
        this.edgeLayerEl.appendChild(edgeEl);
        this.entries.push(entry);
    }
    _getCircularAvatarTexture(src) {
        if (!src)
            return Promise.resolve(null);
        const gen = this._mountGen;
        if (this._avatarTexCache.has(src)) {
            return this._avatarTexCache.get(src).then((cachedTex) => {
                if (!cachedTex)
                    return null;
                if (isTextureUsable(cachedTex))
                    return cachedTex;
                if (gen !== this._mountGen)
                    return null;
                this._avatarTexCache.delete(src);
                return this._getCircularAvatarTexture(src);
            });
        }
        const promise = bakeCircularAvatarTexture(src, 128).then((tex) => {
            if (gen !== this._mountGen) {
                if (tex)
                    try {
                        tex.destroy(true);
                    }
                    catch { /* ignore */ }
                return null;
            }
            if (tex)
                this._avatarTexOwned.push(tex);
            else
                this._avatarTexCache.delete(src);
            return tex;
        }).catch(() => {
            if (gen === this._mountGen)
                this._avatarTexCache.delete(src);
            return null;
        });
        this._avatarTexCache.set(src, promise);
        return promise;
    }
    _applyPinScale(entry, stageScale) {
        const inv = 1 / Math.max(stageScale, 0.0005);
        entry.root.scale.set(inv * (entry.hovered ? 1.12 : 1.0));
    }
    _stepPulse(delta) {
        if (!this.enabled || !this.entries.length)
            return;
        let anyVisible = false;
        let anyMoved = false;
        for (const e of this.entries) {
            if (e.worldVisible)
                anyVisible = true;
            const pos = getTokenWorldCenter(e.tokenDoc);
            if (e._lastPosX !== undefined && (Math.abs(pos.x - e._lastPosX) > 0.5 || Math.abs(pos.y - e._lastPosY) > 0.5)) {
                anyMoved = true;
            }
            e._lastPosX = pos.x;
            e._lastPosY = pos.y;
        }
        if (anyMoved) {
            const frame = globalThis.canvas?.app?.ticker?.lastTime ?? -1;
            if (frame !== _lastCharPinViewportFrame)
                this.updateViewport();
        }
        if (!this.container?.visible || !anyVisible) {
            this._setTickerActive(false);
            return;
        }
        const clampedDelta = Math.min(Math.max(0, Number(delta) || 1), 5);
        this._pulsePhase = (this._pulsePhase + clampedDelta * 0.032) % (Math.PI * 2);
        const wave = (Math.sin(this._pulsePhase) + 1) * 0.5;
        const ringScale = 1.0 + wave * 0.24;
        const ringAlpha = 0.55 * (1 - wave * 0.82);
        for (const e of this.entries) {
            if (!e.worldVisible)
                continue;
            e.pulseRing.scale.set(ringScale);
            e.pulseRing.alpha = ringAlpha;
            const lx = e._lastPosX ?? 0;
            const ly = e._lastPosY ?? 0;
            if (e.root.position.x !== lx || e.root.position.y !== ly)
                e.root.position.set(lx, ly);
        }
    }
    _getSafeScreenBounds() {
        const swNow = window.innerWidth || 1280;
        const shNow = window.innerHeight || 720;
        // Recompute UI insets only on mount or when invalidated by resize/canvasResize/collapseSidebar.
        if (this._lastSidebarCheckMs === 0 || this._lastWinW !== swNow || this._lastWinH !== shNow) {
            this._lastSidebarCheckMs = 1;
            this._lastWinW = swNow;
            this._lastWinH = shNow;
            const leftCol = document.getElementById('ui-left-column-1') || document.getElementById('scene-controls');
            const lcRect = leftCol?.getBoundingClientRect?.();
            this._cachedLeftInset = (lcRect && lcRect.right > 20) ? Math.round(lcRect.right + 34) : 116;
            const sidebar = document.getElementById('sidebar');
            const sbContent = document.getElementById('sidebar-content');
            const sbExpanded = Boolean(sbContent?.classList?.contains?.('expanded'));
            const sbRect = (sbExpanded ? sbContent : sidebar)?.getBoundingClientRect?.();
            if (sbExpanded && sbRect && sbRect.width > 0) {
                this._cachedRightInset = Math.round(Math.max(sbRect.width, swNow - sbRect.left) + 34);
            }
            else {
                const tabsRect = document.getElementById('sidebar-tabs')?.getBoundingClientRect?.() || sbRect;
                const collapsedW = (tabsRect && tabsRect.width > 0) ? Math.max(tabsRect.width, swNow - tabsRect.left) : 42;
                this._cachedRightInset = Math.round(Math.min(140, collapsedW) + 34);
            }
        }
        const sw = window.innerWidth || 1280;
        const sh = window.innerHeight || 720;
        const left = Math.min(Math.max(44, this._cachedLeftInset), Math.max(44, sw - 220));
        const right = Math.max(left + 80, sw - this._cachedRightInset);
        return { left, right, top: 66, bottom: Math.max(160, sh - 92), sw, sh };
    }
    _setEdgeDom(entry, opts) {
        if (entry._lastDisplay !== opts.display) {
            entry._lastDisplay = opts.display;
            entry.edgeEl.style.display = opts.display ?? '';
        }
        if (opts.display === 'none')
            return;
        if (opts.transform !== undefined && entry._lastTransform !== opts.transform) {
            entry._lastTransform = opts.transform;
            entry.edgeEl.style.transform = opts.transform;
        }
        if (opts.tipClass !== undefined && entry._lastTipClass !== opts.tipClass) {
            if (entry._lastTipClass)
                entry.edgeEl.classList.remove(entry._lastTipClass);
            if (opts.tipClass)
                entry.edgeEl.classList.add(opts.tipClass);
            entry._lastTipClass = opts.tipClass;
        }
        if (opts.arrowDisplay !== undefined && entry._lastArrowDisplay !== opts.arrowDisplay) {
            entry._lastArrowDisplay = opts.arrowDisplay;
            entry.arrowEl.style.display = opts.arrowDisplay;
        }
        if (opts.arrowTransform !== undefined && entry._lastArrowTransform !== opts.arrowTransform) {
            entry._lastArrowTransform = opts.arrowTransform;
            entry.arrowEl.style.transform = opts.arrowTransform;
        }
        if (opts.badgeDisplay !== undefined && entry._lastBadgeDisplay !== opts.badgeDisplay) {
            entry._lastBadgeDisplay = opts.badgeDisplay;
            entry.levelBadgeEl.style.display = opts.badgeDisplay;
        }
        if (opts.subText !== undefined && entry._lastSubText !== opts.subText) {
            entry._lastSubText = opts.subText;
            entry.subEl.textContent = opts.subText;
        }
    }
    updateViewport() {
        const cv = globalThis.canvas;
        if (!this.enabled || !this.entries.length || !cv?.stage)
            return;
        _lastCharPinViewportFrame = cv.app?.ticker?.lastTime ?? -1;
        const stageScale = cv.stage.scale?.x || 1;
        const viewedLevelId = cv.level?.id || null;
        const pivot = cv.stage.pivot;
        const worldAlpha = smoothstep(CHAR_PIN_FADE_START, CHAR_PIN_FADE_FULL, stageScale);
        const safe = this._getSafeScreenBounds();
        const [sw = safe.sw, sh = safe.sh] = cv.screenDimensions || [];
        const wt = getLiveStageTransform(stageScale, pivot?.x || 0, pivot?.y || 0, sw, sh);
        const cx = (safe.left + safe.right) * 0.5;
        const cy = (safe.top + safe.bottom) * 0.5;
        const halfW = Math.max(40, (safe.right - safe.left) * 0.5);
        const halfH = Math.max(40, (safe.bottom - safe.top) * 0.5);
        let anyWorldVisible = false;
        const placedEdges = [];
        let otherLevelCount = 0;
        const resetPinHover = (entry) => {
            if (!entry.hovered)
                return;
            entry.hovered = false;
            entry.drawFrame?.(false);
            if (entry.namePill)
                entry.namePill.visible = Boolean(entry.isSelf);
            entry.root.zIndex = entry.isSelf ? 20 : 10;
        };
        for (const entry of this.entries) {
            const doc = entry.tokenDoc;
            if (!doc || !doc.parent) {
                entry.root.visible = false;
                entry.worldVisible = false;
                resetPinHover(entry);
                this._setEdgeDom(entry, { display: 'none' });
                continue;
            }
            const pos = getTokenWorldCenter(doc);
            entry.root.position.set(pos.x, pos.y);
            const isOtherLevel = Boolean(doc.level && viewedLevelId && doc.level !== viewedLevelId);
            if (isOtherLevel) {
                entry.root.visible = false;
                entry.worldVisible = false;
                resetPinHover(entry);
                const levelObj = cv.scene?.levels?.get?.(doc.level);
                const levelName = levelObj?.name || loc('showstopper.Boundless.CharOtherLevel', 'Other Level');
                const ex = Math.min(safe.right - 8, safe.left + 8 + otherLevelCount * 56);
                const ey = safe.bottom - 6;
                otherLevelCount++;
                placedEdges.push({ x: ex, y: ey });
                this._setEdgeDom(entry, {
                    display: '',
                    transform: `translate3d(${Math.round(ex)}px, ${Math.round(ey)}px, 0) translate(-50%, -50%)`,
                    tipClass: 'tip-right',
                    arrowDisplay: 'none',
                    badgeDisplay: '',
                    subText: levelName
                });
                continue;
            }
            const sx = wt.a * pos.x + wt.tx;
            const sy = wt.d * pos.y + wt.ty;
            const inView = sx >= safe.left - 24 && sx <= safe.right + 24 && sy >= safe.top - 24 && sy <= safe.bottom + 24;
            if (inView) {
                this._setEdgeDom(entry, { display: 'none' });
                if (worldAlpha > 0.01) {
                    entry.root.visible = true;
                    entry.worldVisible = true;
                    entry.root.alpha = entry.hovered ? 1 : worldAlpha;
                    this._applyPinScale(entry, stageScale);
                    anyWorldVisible = true;
                }
                else {
                    entry.root.visible = false;
                    entry.worldVisible = false;
                    resetPinHover(entry);
                }
            }
            else {
                entry.root.visible = false;
                entry.worldVisible = false;
                resetPinHover(entry);
                const dx = sx - cx;
                const dy = sy - cy;
                const angle = Math.atan2(dy, dx);
                const scaleEdge = Math.min(halfW / (Math.abs(dx) || 1e-4), halfH / (Math.abs(dy) || 1e-4));
                let ex = cx + dx * scaleEdge;
                let ey = cy + dy * scaleEdge;
                const collides = (px, py) => placedEdges.some(p => Math.hypot(px - p.x, py - p.y) < 54);
                if (collides(ex, ey)) {
                    const onHorizontalEdge = Math.abs(ey - safe.top) < 6 || Math.abs(ey - safe.bottom) < 6;
                    for (let step = 1; step <= 8; step++) {
                        const delta = step * 56;
                        const cands = onHorizontalEdge
                            ? [{ x: Math.min(safe.right, ex + delta), y: ey }, { x: Math.max(safe.left, ex - delta), y: ey }]
                            : [{ x: ex, y: Math.min(safe.bottom, ey + delta) }, { x: ex, y: Math.max(safe.top, ey - delta) }];
                        let placed = false;
                        for (const c of cands) {
                            if (!collides(c.x, c.y)) {
                                ex = c.x;
                                ey = c.y;
                                placed = true;
                                break;
                            }
                        }
                        if (placed)
                            break;
                    }
                }
                placedEdges.push({ x: ex, y: ey });
                let tipClass = '';
                if (ex > cx + halfW * 0.55)
                    tipClass = 'tip-left';
                else if (ex < cx - halfW * 0.55)
                    tipClass = 'tip-right';
                else if (ey < cy)
                    tipClass = 'tip-bottom';
                const qAngle = (Math.round(angle * 50) / 50).toFixed(2);
                const nowMs = performance.now();
                let nextSubText = entry._lastSubText;
                if (!nextSubText || !entry._lastSubTextMs || (nowMs - entry._lastSubTextMs) >= 140) {
                    entry._lastSubTextMs = nowMs;
                    nextSubText = formatWorldDistance(pos.x - (pivot?.x || 0), pos.y - (pivot?.y || 0));
                }
                this._setEdgeDom(entry, {
                    display: '',
                    transform: `translate3d(${Math.round(ex)}px, ${Math.round(ey)}px, 0) translate(-50%, -50%)`,
                    tipClass,
                    arrowDisplay: '',
                    arrowTransform: `rotate(${qAngle}rad)`,
                    badgeDisplay: 'none',
                    subText: nextSubText
                });
            }
        }
        if (this.container)
            this.container.visible = anyWorldVisible;
        this._setTickerActive(anyWorldVisible);
    }
    onTokenUpdated(doc, changes) {
        const cv = globalThis.canvas;
        if (!this.enabled || !doc || !changes || typeof changes !== 'object' || doc.parent?.id !== cv?.scene?.id)
            return;
        const entry = this.entries.find(e => e.id === doc.id);
        if (!entry) {
            if ('actorId' in changes || 'actorLink' in changes || 'hidden' in changes || 'delta' in changes || 'level' in changes) {
                this.scheduleRebuild();
            }
            return;
        }
        if ('texture' in changes || 'ring' in changes || 'name' in changes || 'hidden' in changes || 'actorId' in changes || 'actorLink' in changes || 'delta' in changes || 'level' in changes) {
            this.scheduleRebuild();
            return;
        }
        if ('x' in changes || 'y' in changes || 'width' in changes || 'height' in changes) {
            this._scheduleViewportUpdate();
        }
    }
    rememberTacticalScale() {
        const cv = globalThis.canvas;
        if (!cv?.stage || getBoundlessController()?.isCameraFlying)
            return;
        const cur = cv.stage.scale?.x || 0;
        if (cur >= 0.55 && cur <= 1.5)
            this._lastTacticalScale = cur;
        else if (cur < 0.55)
            this._lastTacticalScale = FOCUS_TARGET_SCALE;
    }
    async focusEntry(entry, { instant = false, scale = FOCUS_TARGET_SCALE, style = null } = {}) {
        const cv = globalThis.canvas;
        const ctrl = getBoundlessController();
        const doc = entry?.tokenDoc;
        if (!doc || !cv?.ready)
            return false;
        const pos = getTokenWorldCenter(doc);
        const resolvedStyle = style ?? (shouldUseGtaSwitch(doc) ? 'gta5' : undefined);
        const completed = await this.flight.flyTo({ x: pos.x, y: pos.y, levelId: doc.level || null, targetScale: scale }, { instant, scale, style: resolvedStyle });
        if (!cv?.ready)
            return Boolean(completed);
        if (completed && doc.parent?.id === cv.scene?.id) {
            try {
                ctrl?.tokenStreamer?.scheduleSync?.(ctrl.getViewportWorldRect(0.28), true);
                let tokObj = doc._object || cv.tokens?.get?.(doc.id);
                if ((!tokObj || tokObj.destroyed) && ctrl?.tokenStreamer?.enabled && (!doc.level || doc.level === cv.level?.id)) {
                    tokObj = await ctrl.tokenStreamer.materializeDoc(doc);
                }
                if (cv?.ready && doc.parent?.id === cv.scene?.id && tokObj && !tokObj.destroyed && tokObj.isOwner && (!doc.level || doc.level === cv.level?.id)) {
                    tokObj.control({ releaseOthers: true });
                }
            }
            catch { /* ignore */ }
        }
        this.updateViewport();
        return Boolean(completed);
    }
    async focusTokenObject(tokenObj, { instant = false, scale = null, style = 'gta5' } = {}) {
        const cv = globalThis.canvas;
        const doc = tokenObj?.documentName === 'Token' ? tokenObj : (tokenObj?.document || tokenObj);
        if (!doc || !cv?.ready)
            return false;
        const pos = getTokenWorldCenter(doc);
        const landingScale = (Number.isFinite(scale) && scale > 0)
            ? scale
            : Math.max(0.65, Math.min(1.25, this._lastTacticalScale || FOCUS_TARGET_SCALE));
        const completed = await this.flight.flyTo({ x: pos.x, y: pos.y, levelId: doc.level || null, targetScale: landingScale }, { instant, scale: landingScale, style });
        if (cv?.ready)
            this.updateViewport();
        return Boolean(completed);
    }
    async focusCharacter(userOrActorId = null, options = {}) {
        const cv = globalThis.canvas;
        if (!this.entries.length && cv?.scene)
            this.rebuild(cv.scene);
        let entry = null;
        if (!userOrActorId) {
            entry = this.entries.find(e => e.isSelf) || this.entries[0] || null;
        }
        else {
            const lower = String(userOrActorId).toLowerCase();
            entry = this.entries.find(e => e.id === userOrActorId || e.actor?.id === userOrActorId || e.user?.id === userOrActorId || e.name?.toLowerCase() === lower) || null;
        }
        return entry ? this.focusEntry(entry, options) : false;
    }
    unmount() {
        this._mountGen++;
        this.enabled = false;
        this._rebuildQueued = false;
        this._vpQueued = false;
        const cv = globalThis.canvas;
        if (this._tickerFn) {
            (this._ticker || cv?.app?.ticker)?.remove?.(this._tickerFn);
            this._tickerFn = null;
        }
        this._ticker = null;
        this._tickerAdded = false;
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
        if (this.edgeLayerEl) {
            this.edgeLayerEl.remove();
            this.edgeLayerEl = null;
        }
        for (const tex of this._avatarTexOwned) {
            try {
                tex.destroy(true);
            }
            catch { /* ignore */ }
        }
        this._avatarTexOwned = [];
        this._avatarTexCache.clear();
        this.entries = [];
    }
}
let characterSwitchPatchInstalled = false;
export function installBoundlessCharacterSwitchPatch(charPins, flight) {
    if (characterSwitchPatchInstalled)
        return;
    const f = globalThis.foundry;
    const cfg = globalThis.CONFIG;
    const TokenLayerCls = f?.canvas?.layers?.TokenLayer ?? cfg?.Token?.layerClass;
    if (!TokenLayerCls?.prototype?.cycleTokens)
        return;
    const wrapCycleTokens = function (wrapped, forwards = true, reset = false) {
        const cv = globalThis.canvas;
        const ctrl = getBoundlessController();
        if (!ctrl?.active || !cv?.ready) {
            return wrapped.call(this, forwards, reset);
        }
        charPins.rememberTacticalScale();
        let panSuppressed = false;
        let capturedPanArgs = null;
        const unregisterPanIntercept = registerCanvasAnimatePanMiddleware((_cv, target, options) => {
            panSuppressed = true;
            capturedPanArgs = [target, options];
            return Promise.resolve(false);
        }, 100);
        let next = null;
        try {
            next = wrapped.call(this, forwards, reset);
        }
        finally {
            unregisterPanIntercept();
        }
        const targetToken = next || (panSuppressed ? this.controlled?.[0] : null);
        if (targetToken) {
            const doc = targetToken.document || targetToken;
            if (shouldUseGtaSwitch(doc)) {
                Promise.resolve(charPins.focusTokenObject(targetToken)).catch(() => { });
            }
            else {
                flight.cancel();
                if (capturedPanArgs)
                    cv.animatePan(capturedPanArgs[0], capturedPanArgs[1]);
                else if (targetToken.center)
                    cv.animatePan({ x: targetToken.center.x, y: targetToken.center.y });
            }
            return next || targetToken;
        }
        if (!charPins.entries.length && cv.scene)
            charPins.rebuild(cv.scene);
        const fallbackEntry = charPins.entries.find(e => e.isSelf) || charPins.entries[0] || null;
        if (fallbackEntry) {
            Promise.resolve(charPins.focusEntry(fallbackEntry)).catch(() => { });
            return fallbackEntry.tokenDoc?._object || fallbackEntry.tokenDoc || true;
        }
        return next;
    };
    if (typeof globalThis.libWrapper?.register !== 'function')
        return;
    const target = f?.canvas?.layers?.TokenLayer === TokenLayerCls
        ? 'foundry.canvas.layers.TokenLayer.prototype.cycleTokens'
        : 'CONFIG.Token.layerClass.prototype.cycleTokens';
    globalThis.libWrapper.register('showstopper', target, wrapCycleTokens, 'WRAPPER');
    characterSwitchPatchInstalled = true;
}
