/**
 * Showstopper <-> Boundless UX Integration.
 *
 * Houses the optional cinematic & GM UX features for Boundless scenes:
 *  - Location POI pins with 3-tier decluttering, context menu, and editor
 *  - Cinematic Van Wijk & Nuij / GTA-style camera flight
 *  - Character portrait pins, off-screen edge arrows, and TAB sky-hop switch
 *  - GM Fog Brush tool driving Boundless's chunked Fog of War API
 *
 * Zero runtime cost when Boundless is not installed or inactive on the current scene.
 */
import { registerAPI } from '../../core/runtime.mjs';
import { BOUNDLESS_ID, getBoundlessController, isBoundlessMounted } from './utils.mjs';
import { BoundlessCameraFlight, buildFlightPath, buildGtaFlightPath } from './flight.mjs';
import { BoundlessPoiManager, POI_TIER_DEFAULTS, POI_ICON_META, normalizePoiKind, inferPoiIcon } from './poi.mjs';
import { BoundlessCharacterPinManager, installBoundlessCharacterSwitchPatch } from './character-pins.mjs';
import { BoundlessFogBrush } from './fog-brush.mjs';
export { BoundlessCameraFlight, buildFlightPath, buildGtaFlightPath, BoundlessPoiManager, POI_TIER_DEFAULTS, POI_ICON_META, normalizePoiKind, inferPoiIcon, BoundlessCharacterPinManager, BoundlessFogBrush };
const flight = new BoundlessCameraFlight();
const poi = new BoundlessPoiManager(flight);
const characterPins = new BoundlessCharacterPinManager(flight);
const fogBrush = new BoundlessFogBrush();
let _mountedSceneId = null;
let _mountedLevelId = null;
function refreshSceneControls() {
    const uiObj = globalThis.ui;
    if (uiObj?.controls?.rendered)
        uiObj.controls.render({ reset: true });
}
function mountAll(controller) {
    const cv = globalThis.canvas;
    const scene = cv?.scene;
    if (!scene || !controller?.active)
        return;
    const lid = cv?.level?.id ?? null;
    if (_mountedSceneId === scene.id && _mountedLevelId === lid && (poi.container || characterPins.container))
        return;
    _mountedSceneId = scene.id;
    _mountedLevelId = lid;
    poi.mount(scene, controller.manifest ?? null, { skipControlsRefresh: true });
    characterPins.mount(scene);
    refreshSceneControls();
}
function unmountAll() {
    const wasMounted = Boolean(_mountedSceneId !== null || poi.enabled || poi.placementActive || fogBrush.active);
    _mountedSceneId = null;
    _mountedLevelId = null;
    poi.unmount({ skipControlsRefresh: true });
    characterPins.unmount();
    fogBrush.unmount();
    flight.onSceneUnmount();
    if (wasMounted)
        refreshSceneControls();
}
export const boundlessUxApi = {
    flight,
    poi,
    characterPins,
    fogBrush,
    getEffectivePOIs: (scene) => poi.getEffectivePOIs(scene),
    addPOI: (spec, scene) => poi.addPOI(spec, scene),
    updatePOI: (id, patch, scene) => poi.updatePOI(id, patch, scene),
    removePOI: (id, scene) => poi.removePOI(id, scene),
    resetPOIs: (scene) => poi.resetPOIs(scene),
    flyTo: (target, opts) => poi.flyTo(target, opts),
    flyToCharacter: (id, opts) => characterPins.focusCharacter(id, opts)
};
function registerHooks() {
    const H = globalThis.Hooks;
    if (!H?.on || !H?.once)
        return;
    registerAPI('boundlessUx', boundlessUxApi);
    H.once('init', () => {
        const g = globalThis.game;
        if (!g?.settings?.get?.('core', 'noCanvas')) {
            installBoundlessCharacterSwitchPatch(characterPins, flight);
        }
    });
    H.on('boundlessMount', (controller) => {
        mountAll(controller);
    });
    H.on('boundlessUnmount', () => {
        unmountAll();
    });
    H.on('canvasReady', () => {
        const ctrl = getBoundlessController();
        if (ctrl?.active && !ctrl._mounting) {
            mountAll(ctrl);
        }
    });
    H.on('canvasTearDown', () => {
        unmountAll();
    });
    H.on('canvasPan', () => {
        if (!isBoundlessMounted())
            return;
        poi.updateViewport();
        characterPins.updateViewport();
    });
    H.on('updateScene', (scene, changes) => {
        const cv = globalThis.canvas;
        if (!isBoundlessMounted() || !scene || scene.id !== cv?.scene?.id)
            return;
        const fc = changes?.flags?.[BOUNDLESS_ID];
        const hasFc = Boolean(fc && typeof fc === 'object');
        if (changes?.fog || 'tokenVision' in (changes || {}) || (hasFc && ('chunkedFog' in fc || '-=chunkedFog' in fc))) {
            queueMicrotask(() => {
                const fm = getBoundlessController()?.fogManager;
                if (!fm?.enabled && fogBrush.active)
                    fogBrush.setActive(false);
                refreshSceneControls();
            });
        }
        if (!hasFc)
            return;
        if ('pois' in fc || '-=pois' in fc || 'showPois' in fc || '-=showPois' in fc) {
            const showPois = scene.flags?.[BOUNDLESS_ID]?.showPois !== false;
            const manifest = getBoundlessController()?.manifest ?? null;
            if (showPois && !poi.container)
                poi.mount(scene, manifest);
            else
                poi.rebuild(scene, manifest);
        }
        if ('showCharacterPins' in fc || '-=showCharacterPins' in fc) {
            const showPins = scene.flags?.[BOUNDLESS_ID]?.showCharacterPins !== false;
            if (showPins && !characterPins.container)
                characterPins.mount(scene);
            else
                characterPins.rebuild(scene);
        }
    });
    H.on('updateToken', (doc, changes) => {
        if (!isBoundlessMounted())
            return;
        characterPins.onTokenUpdated(doc, changes);
    });
    H.on('createToken', () => {
        if (isBoundlessMounted())
            characterPins.scheduleRebuild();
    });
    H.on('deleteToken', () => {
        if (isBoundlessMounted())
            characterPins.scheduleRebuild();
    });
    H.on('updateUser', (_user, changes) => {
        if (!isBoundlessMounted())
            return;
        if ('character' in changes || 'color' in changes)
            characterPins.scheduleRebuild();
    });
    H.on('updateActor', (_actor, changes) => {
        if (!isBoundlessMounted())
            return;
        if ('img' in changes || 'name' in changes || 'ownership' in changes)
            characterPins.scheduleRebuild();
    });
    H.on('deleteActor', () => {
        if (isBoundlessMounted())
            characterPins.scheduleRebuild();
    });
    let sidebarSyncTimer = null;
    H.on('collapseSidebar', () => {
        if (!isBoundlessMounted())
            return;
        characterPins._lastSidebarCheckMs = 0;
        if (sidebarSyncTimer !== null)
            clearTimeout(sidebarSyncTimer);
        sidebarSyncTimer = setTimeout(() => {
            sidebarSyncTimer = null;
            if (!isBoundlessMounted())
                return;
            characterPins._lastSidebarCheckMs = 0;
            characterPins.updateViewport();
        }, 320);
    });
    const onResizeSync = () => {
        if (!isBoundlessMounted())
            return;
        poi._layoutDirty = true;
        poi.updateViewport();
        characterPins._lastSidebarCheckMs = 0;
        characterPins.updateViewport();
    };
    globalThis.window?.addEventListener?.('resize', onResizeSync);
    H.on('canvasResize', onResizeSync);
    H.on('deactivateNotesLayer', () => {
        if (poi.placementActive)
            poi.setPlacementActive(false);
    });
    H.on('deactivateLightingLayer', () => {
        if (fogBrush.active)
            fogBrush.setActive(false);
    });
    H.on('getSceneControlButtons', (controls) => {
        const g = globalThis.game;
        const ctrl = getBoundlessController();
        const isGM = Boolean(g?.user?.isGM);
        const active = Boolean(ctrl?.active);
        const notes = controls?.notes;
        if (notes?.tools) {
            notes.tools.boundlessPoiTool = {
                name: 'boundlessPoiTool',
                order: 6.5,
                title: 'showstopper.Boundless.PoiTool',
                icon: 'fa-solid fa-map-pin',
                toggle: true,
                active: Boolean(poi.placementActive),
                visible: Boolean(isGM && active && poi.enabled),
                onChange: (_event, on) => {
                    poi.setPlacementActive(Boolean(on));
                }
            };
        }
        const lighting = controls?.lighting;
        if (lighting?.tools) {
            lighting.tools.boundlessFogBrush = {
                name: 'boundlessFogBrush',
                order: 4.5,
                title: 'showstopper.Boundless.FogBrushTool',
                icon: 'fa-solid fa-brush',
                toggle: true,
                active: Boolean(fogBrush.active),
                visible: Boolean(isGM && active && ctrl?.fogManager?.enabled),
                onChange: (_event, on) => {
                    fogBrush.setActive(Boolean(on));
                }
            };
        }
    });
}
registerHooks();
