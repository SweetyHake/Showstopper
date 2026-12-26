/**
 * Token movement and 2.5D animation system (`walk`, `crawl`, `swim`, `climb`, `burrow`, `fly` / `hover`, `jump`) for Foundry VTT v14 (`token-movement.mts`):
 *  - grounded stride (`walk`), low-profile crawling (`crawl` / `prone`), fluid swimming & water bobbing (`swim`),
 *    hand-over-hand climbing (`climb`), underground burrowing (`burrow`),
 *    clean aerodynamic flight and hovering (`fly` / `hover`), and parabolic arc jumps (`jump`);
 *  - controlled, distance-invariant movement speed scaled from the actor sheet's movement speeds (`actor.system.attributes.movement`);
 *  - ultra-responsive WASD movement without the OS 500 ms key-repeat delay or queued step overshoot after key release.
 *
 * Animation architecture & principles (Disney's 12 principles of animation):
 *  1. Jump (`movementAction: 'jump'`):
 *     - Phase 1 — Anticipation (launch crouch in place, `u ∈ [0..0.13]`): the token stays anchored at the takeoff point,
 *       elastically crouching and gathering momentum instead of immediately sliding linearly along the ground.
 *     - Phase 2 — Airborne Arc & Hang-Time (parabolic arc with apex hang-time, `u ∈ [0.13..0.84]`):
 *       explosive takeoff with vertical stretch, smooth hang-time at the apex with perspective scale growth
 *       toward the camera, and accelerated descent into the landing cell.
 *     - Phase 3 — Landing Impact & Elastic Settle (in-place impact cushion and rebound, `u ∈ [0.84..1.0]`):
 *       by `u = 0.84` the token has already touched down in the target cell and plays out an in-place shock-absorbing
 *       crouch (`landing squash` → subtle elastic `overshoot` → smooth settle back to `1.0`).
 *  2. Flight & Hover (`movementAction: 'fly' | 'hover'`):
 *     - Smooth S-curve aerodynamic acceleration and deceleration (`flightProgress`), elevated hover lift above the ground
 *       with gentle sinusoidal levitation/wingbeat modulation (`wingbeatWave`), perspective scale toward the camera
 *       (`scale ~ 1.12..1.22`), aerodynamic banking/pitch along the heading (`tiltAngle`), and a diffused ground shadow.
 *     - Continuous `Idle Hover`: while a token's movement action is `fly` / `hover`, it floats smoothly above its ground shadow
 *       with gentle sinusoidal vertical breathing and transitions seamlessly into and out of active flight without altitude pops.
 *  3. C²-continuous keyframe interpolation (`_smootherstep`):
 *     - All scale (`scaleX`, `scaleY`) and banking (`tiltAngle`) transitions are stitched with quintic polynomials
 *       ($6t^5 - 15t^4 + 10t^3$) with zero velocity or acceleration discontinuities.
 *  4. Soft radial-gradient ground shadow (`_ssJumpShadow`):
 *     - A cached radial-gradient shadow sprite glides strictly along the ground line via `flightProgress`,
 *       shrinking and softening as the token gains altitude.
 *  5. Native protection against `RenderFlags` overwrites:
 *     - Applied at the very end of `_refreshPosition`, `_refreshMeshSizeAndScale`, and `_refreshRotation` with
 *       re-entrancy guards around `super.*()` calls (fully compatible with `Token5e` and Dynamic Token Rings).
 */
import { registerAPI } from '../core/runtime.mjs';
import { emitRaw, registerRawHandler } from '../core/socket-manager.mjs';
import { getTokenTimeScale } from '../core/time-dilation.mjs';
import { smootherstep as _smootherstep, evalKeyframes as _evalKeyframes, getTokenActorSafe as _getTokenActorSafe, nowWallMs } from '../core/math-utils.mjs';
import { triggerWildCanvasSplash } from '../integrations/wild-canvas.mjs';
import { is3DCanvasActive, setToken3DJumpLift } from '../integrations/levels-3d.mjs';
import { registerTokenPrepareAnimationMiddleware } from '../core/token-prepare-animation-hook.mjs';
import { getViewedLevelBaseElevation, getSceneMinLevelElevation, invalidateLevelElevationCache, computeElevationPerspective, computeMaxVisibleAirborneScale, neutralElevationPerspective as _neutralElevationPerspective } from './token-movement/perspective.mjs';
import { DOF_BLUR_THRESHOLD, hasActiveDofObjects, hasObjectDofBlur as _hasObjectDofBlur, isFullScreenDofLayer as _isFullScreenDofLayer, renderPrimaryChildrenWithGroupedDof as _renderPrimaryChildrenWithGroupedDof, setObjectDofBlur as _setObjectDofBlur, destroyObjectDofFilter as _destroyObjectDofFilter, pruneDestroyedDofObjects, hasNonTokenSceneDof as _hasNonTokenSceneDof, clearAllDofFilters as _clearAllDofFilters } from './token-movement/dof-blur.mjs';
import { spawnBurrowDebris as _spawnBurrowDebris, destroyBurrowDebris as _destroyBurrowDebris } from './token-movement/burrow-vfx.mjs';
export { getViewedLevelBaseElevation, getSceneMinLevelElevation, computeElevationPerspective, computeMaxVisibleAirborneScale };
const MODULE_ID = 'showstopper';
const SETTING_NS = 'tokenMovement';
export const TOKEN_MOVEMENT_DEFAULTS = {
    walk: true,
    crawl: true,
    swim: true,
    climb: true,
    burrow: true,
    jump: true,
    fly: true,
    fall: true,
    vertical: true,
    verticalBlur: true,
    verticalCameraZoom: true
};
const TOKEN_MOVEMENT_SETTING_KEYS = [
    'walk', 'crawl', 'swim', 'climb', 'burrow', 'jump', 'fly', 'fall',
    'vertical', 'verticalBlur', 'verticalCameraZoom'
];
const _settingsCache = { ...TOKEN_MOVEMENT_DEFAULTS };
let _settingsRegistered = false;
function _syncSettingsCache() {
    const getSetting = globalThis.game?.settings?.get;
    if (typeof getSetting !== 'function')
        return;
    for (let i = 0; i < TOKEN_MOVEMENT_SETTING_KEYS.length; i++) {
        const k = TOKEN_MOVEMENT_SETTING_KEYS[i];
        try {
            const val = getSetting.call(globalThis.game.settings, MODULE_ID, `${SETTING_NS}.${k}`);
            if (typeof val === 'boolean')
                _settingsCache[k] = val;
        }
        catch { /* fallback to existing cache value */ }
    }
}
/** Read a single token-movement setting with O(1) cache when registered, falling back safely in headless tests. */
export function getTokenMovementSetting(key) {
    if (_settingsRegistered)
        return _settingsCache[key];
    try {
        const val = globalThis.game?.settings?.get?.(MODULE_ID, `${SETTING_NS}.${key}`);
        if (typeof val === 'boolean')
            return val;
    }
    catch { /* fallback to default in headless/unregistered contexts */ }
    return TOKEN_MOVEMENT_DEFAULTS[key];
}
/** Return the full snapshot of token-movement animation toggles. */
export function getTokenMovementSettings() {
    if (_settingsRegistered)
        return { ..._settingsCache };
    return {
        walk: getTokenMovementSetting('walk'),
        crawl: getTokenMovementSetting('crawl'),
        swim: getTokenMovementSetting('swim'),
        climb: getTokenMovementSetting('climb'),
        burrow: getTokenMovementSetting('burrow'),
        jump: getTokenMovementSetting('jump'),
        fly: getTokenMovementSetting('fly'),
        fall: getTokenMovementSetting('fall'),
        vertical: getTokenMovementSetting('vertical'),
        verticalBlur: getTokenMovementSetting('verticalBlur'),
        verticalCameraZoom: getTokenMovementSetting('verticalCameraZoom')
    };
}
const JUMP_ACTION_RE = /^(jump|leap|hop|vault|bound|прыж|прыжок)$/i;
const FLY_ACTION_RE = /^(fly|hover|flight|glide|soar|полёт|полет|парение)$/i;
const FALL_ACTION_RE = /^(fall|falling|plummet|drop|падение|падать)$/i;
const CRAWL_ACTION_RE = /^(crawl|crawling|ползание|ползти|ползком)$/i;
const SWIM_ACTION_RE = /^(swim|swimming|плавание|плыть|вплавь)$/i;
const CLIMB_ACTION_RE = /^(climb|climbing|лазание|карабкаться)$/i;
const BURROW_ACTION_RE = /^(burrow|burrowing|dig|tunnel|копание|копать|нора)$/i;
const WALK_ACTION_RE = /^(walk|run|step|stride|march|ходьба|шаг|бег)$/i;
const GROUND_DEFAULT_ACTION_RE = /^(walk|run|step|stride|march|move|ходьба|шаг|бег)$/i;
const TELEPORT_ACTION_RE = /^(blink|teleport|displace|телепорт|телепортация)$/i;
const INPUT_METHOD_RE = /^(dragging|keyboard|api|hud|config|paste|undo)$/i;
/** Check whether a movement action name represents teleportation (without calling deprecated operation getters). */
function _isTeleportActionName(raw) {
    if (!raw || typeof raw !== 'string')
        return false;
    const act = raw.trim();
    if (!act || INPUT_METHOD_RE.test(act))
        return false;
    if (TELEPORT_ACTION_RE.test(act))
        return true;
    try {
        return globalThis.CONFIG?.Token?.movement?.actions?.[act]?.teleport === true;
    }
    catch {
        return false;
    }
}
/**
 * Determine whether a Foundry v14 movement / DatabaseUpdateOperation represents teleportation
 * without reading the deprecated `DatabaseUpdateOperation#teleport` getter.
 */
function _isTeleportOperation(options, movement, docId) {
    if (movement) {
        const wpAction = movement?.passed?.waypoints?.at?.(-1)?.action;
        if (_isTeleportActionName(wpAction))
            return true;
    }
    if (!options || typeof options !== 'object')
        return false;
    const moveMap = options._movement;
    if (moveMap && typeof moveMap === 'object') {
        if (docId && moveMap[docId]) {
            if (_isTeleportActionName(moveMap[docId]?.passed?.waypoints?.at?.(-1)?.action))
                return true;
        }
        else if (moveMap.passed) {
            if (_isTeleportActionName(moveMap.passed?.waypoints?.at?.(-1)?.action))
                return true;
        }
        else {
            const moves = Object.values(moveMap);
            if (moves.length > 0 && moves.every((m) => _isTeleportActionName(m?.passed?.waypoints?.at?.(-1)?.action))) {
                return true;
            }
        }
    }
    const desc = Object.getOwnPropertyDescriptor(options, 'teleport');
    if (desc && 'value' in desc && desc.value === true)
        return true;
    return _isTeleportActionName(options.action) || _isTeleportActionName(options.movementAction);
}
/** Fraction of jump animation duration at which takeoff occurs after the anticipation crouch. */
export const JUMP_LAUNCH_T = 0.13;
/** Fraction of jump animation duration at which the token touches down at the landing point. */
export const JUMP_LAND_T = 0.84;
function _matchActionName(raw, re) {
    if (!raw || typeof raw !== 'string')
        return false;
    const s = raw.trim();
    return Boolean(s) && !INPUT_METHOD_RE.test(s) && re.test(s);
}
/** Check whether a string identifies a jump movement action. */
export function isJumpActionName(raw) { return _matchActionName(raw, JUMP_ACTION_RE); }
/** Check whether a string identifies a fly/hover movement action. */
export function isFlyActionName(raw) { return _matchActionName(raw, FLY_ACTION_RE); }
/** Check whether a string identifies a falling state or movement action (`fall` / `falling` / `plummet`). */
export function isFallActionName(raw) { return _matchActionName(raw, FALL_ACTION_RE); }
/** Check whether a string identifies a crawl movement action (`crawl`). */
export function isCrawlActionName(raw) { return _matchActionName(raw, CRAWL_ACTION_RE); }
/** Check whether a string identifies a swim movement action (`swim`). */
export function isSwimActionName(raw) { return _matchActionName(raw, SWIM_ACTION_RE); }
/** Check whether a string identifies a grounded walk/stride movement action. */
export function isWalkActionName(raw) { return _matchActionName(raw, WALK_ACTION_RE); }
/** Check whether a string identifies a deliberate climb movement action (`climb`). */
export function isClimbActionName(raw) { return _matchActionName(raw, CLIMB_ACTION_RE); }
/** Check whether a string identifies a burrow movement action (`burrow`). */
export function isBurrowActionName(raw) { return _matchActionName(raw, BURROW_ACTION_RE); }
function _asDoc(obj) {
    if (!obj)
        return null;
    return typeof obj.documentName === 'string' ? obj : (obj.document ?? obj);
}
/**
 * Whether the token currently occupies (or `positionOverride` lies inside) a Foundry v14 `changeLevel` region
 * (stairs, ladder, elevator, shaft) where level/elevation transitions are deliberate relocations rather than mid-air jumps or falls.
 */
export function isTokenInLevelChangeRegion(tokenOrDoc, positionOverride) {
    if (!tokenOrDoc)
        return false;
    try {
        const doc = tokenOrDoc.documentName === 'Token' ? tokenOrDoc : (tokenOrDoc.document ?? tokenOrDoc);
        const baseSrc = doc?._source ?? doc;
        const hasCustomPos = Boolean(positionOverride &&
            positionOverride !== baseSrc &&
            ((positionOverride.x !== undefined && positionOverride.x !== baseSrc?.x) ||
                (positionOverride.y !== undefined && positionOverride.y !== baseSrc?.y) ||
                (positionOverride.elevation !== undefined && positionOverride.elevation !== baseSrc?.elevation) ||
                (positionOverride.level !== undefined && positionOverride.level !== baseSrc?.level)));
        if (!hasCustomPos) {
            const regions = doc?.regions;
            if (regions) {
                for (const region of regions) {
                    const behaviors = region?.behaviors;
                    if (!behaviors)
                        continue;
                    for (const behavior of behaviors) {
                        if (!behavior?.disabled && behavior?.type === 'changeLevel')
                            return true;
                    }
                }
            }
        }
        const sceneRegions = doc?.parent?.regions;
        if (!sceneRegions)
            return false;
        const gridSize = Number(globalThis.canvas?.grid?.size ?? globalThis.canvas?.dimensions?.size) || 100;
        const wG = Math.abs(Number(positionOverride?.width ?? baseSrc?.width ?? doc?.width ?? 1)) || 1;
        const hG = Math.abs(Number(positionOverride?.height ?? baseSrc?.height ?? doc?.height ?? 1)) || 1;
        const cx = (Number(positionOverride?.x ?? baseSrc?.x ?? doc?.x ?? 0) || 0) + wG * gridSize * 0.5;
        const cy = (Number(positionOverride?.y ?? baseSrc?.y ?? doc?.y ?? 0) || 0) + hG * gridSize * 0.5;
        const elev = Number(positionOverride?.elevation ?? baseSrc?.elevation ?? doc?.elevation ?? 0) || 0;
        const lvl = positionOverride?.level ?? baseSrc?.level ?? doc?.level ?? null;
        for (const region of sceneRegions) {
            const behaviors = region?.behaviors;
            if (!behaviors)
                continue;
            let hasChangeLevel = false;
            for (const behavior of behaviors) {
                if (!behavior?.disabled && behavior?.type === 'changeLevel') {
                    hasChangeLevel = true;
                    break;
                }
            }
            if (!hasChangeLevel)
                continue;
            if (lvl && typeof region.includedInLevel === 'function') {
                try {
                    if (!region.includedInLevel(lvl))
                        continue;
                }
                catch { /* ignore */ }
            }
            if (typeof region.testPoint === 'function' && region.testPoint({ x: cx, y: cy, elevation: elev })) {
                return true;
            }
        }
    }
    catch { /* ignore */ }
    return false;
}
function _isNonMerchantStorageFlag(data) {
    if (!data || data.enabled !== true)
        return false;
    const storageType = String(data.type ?? '').trim().toLowerCase();
    return storageType !== 'merchant' && storageType !== 'banker';
}
function _parseFiniteAlpha(val) {
    if (val === undefined || val === null || val === '' || typeof val === 'boolean')
        return null;
    const n = Number(val);
    return Number.isFinite(n) ? n : null;
}
function _getTokenCommittedAlpha(tokenOrDoc, changed) {
    if (changed && ('alpha' in changed)) {
        const cAlpha = _parseFiniteAlpha(changed.alpha);
        if (cAlpha !== null)
            return cAlpha;
    }
    const doc = tokenOrDoc?.documentName === 'Token' ? tokenOrDoc : (tokenOrDoc?.document ?? tokenOrDoc);
    if (!doc || typeof doc !== 'object')
        return 1;
    if (doc._source && ('alpha' in doc._source)) {
        const sAlpha = _parseFiniteAlpha(doc._source.alpha);
        if (sAlpha !== null)
            return sAlpha;
    }
    if ('alpha' in doc) {
        const dAlpha = _parseFiniteAlpha(doc.alpha);
        if (dAlpha !== null)
            return dAlpha;
    }
    return 1;
}
function _resolveEffectiveStorageFlag(baseData, changedFlags, ns, key) {
    if (!changedFlags || typeof changedFlags !== 'object')
        return baseData;
    if (`-=${ns}` in changedFlags)
        return null;
    if (!(ns in changedFlags))
        return baseData;
    const nsDiff = changedFlags[ns];
    if (nsDiff === null)
        return null;
    if (!nsDiff || typeof nsDiff !== 'object')
        return baseData;
    if (`-=${key}` in nsDiff)
        return null;
    if (!(key in nsDiff))
        return baseData;
    const keyDiff = nsDiff[key];
    if (keyDiff === null)
        return null;
    if (!keyDiff || typeof keyDiff !== 'object')
        return baseData;
    const merged = { ...(baseData && typeof baseData === 'object' ? baseData : {}), ...keyDiff };
    if ('-=enabled' in keyDiff)
        merged.enabled = undefined;
    if ('-=type' in keyDiff)
        merged.type = undefined;
    return merged;
}
/**
 * Whether a token represents a non-creature storage container/pile/vault or a visually invisible overlay
 * (`committedAlpha <= 0.05`) that must never enter hover/fly/fall/swim animations or stay in `_hoveringTokens`.
 * Merchants and bankers remain animatable creatures.
 */
export function isTokenExcludedFromHover(tokenOrDoc, changed) {
    if (!tokenOrDoc)
        return false;
    const doc = tokenOrDoc?.documentName === 'Token' ? tokenOrDoc : (tokenOrDoc?.document ?? tokenOrDoc);
    if (!doc || typeof doc !== 'object')
        return false;
    if (_getTokenCommittedAlpha(doc, changed) <= 0.05)
        return true;
    const changedFlags = changed?.flags;
    const gvBase = doc.flags?.gridventory?.storage ?? doc._source?.flags?.gridventory?.storage;
    const gvStorage = _resolveEffectiveStorageFlag(gvBase, changedFlags, 'gridventory', 'storage');
    if (_isNonMerchantStorageFlag(gvStorage))
        return true;
    const ipBase = doc.flags?.['item-piles']?.data ?? doc._source?.flags?.['item-piles']?.data;
    const ipData = _resolveEffectiveStorageFlag(ipBase, changedFlags, 'item-piles', 'data');
    if (_isNonMerchantStorageFlag(ipData))
        return true;
    return false;
}
/**
 * Whether the token is currently in a falling state (`Falling` / `statusId: "falling"` or `movementAction === 'fall'`).
 * Checks:
 *  - `actor.statuses.has('falling')` (standard D&D 5e / Foundry v14 status set);
 *  - `document.hasStatusEffect('falling')` and `document.statuses.has('falling')`;
 *  - active `actor.effects` carrying the `'falling'` status;
 *  - selected movement action `document.movementAction === 'fall'` (when `elevation > 0`, on multi-level scenes, or when a fall flag is present).
 */
export function isTokenFalling(token) {
    if (!token || isTokenExcludedFromHover(token))
        return false;
    try {
        const doc = _asDoc(token);
        if (doc?.isLazyDelta) {
            // Never touch `token.actor` / `doc.actor` / `doc.hasStatusEffect` while `isLazyDelta` is true (prevents re-entrant ActorDelta construction)
            const deltaEffects = doc._source?.delta?.effects;
            if (Array.isArray(deltaEffects)) {
                for (let i = 0; i < deltaEffects.length; i++) {
                    const eff = deltaEffects[i];
                    if (!eff || eff.disabled)
                        continue;
                    const sts = eff.statuses;
                    if (eff._id === 'dnd5efalling0000' || (Array.isArray(sts) ? sts.includes('falling') : Boolean(sts?.has?.('falling')))) {
                        return true;
                    }
                }
            }
            if (doc.baseActor?.statuses?.has?.('falling'))
                return true;
        }
        else {
            const actor = token.actor ?? doc?.actor;
            if (actor?.statuses?.has?.('falling'))
                return true;
            if (doc?.statuses?.has?.('falling'))
                return true;
            if (typeof doc?.hasStatusEffect === 'function' && doc.hasStatusEffect('falling'))
                return true;
            const effects = actor?.effects;
            if (effects) {
                const iter = typeof effects.values === 'function' ? effects.values() : (Array.isArray(effects) ? effects : []);
                for (const eff of iter) {
                    if (!eff || eff.disabled || eff.isSuppressed)
                        continue;
                    if (eff.statuses?.has?.('falling') || eff._id === 'dnd5efalling0000')
                        return true;
                }
            }
        }
        const docAction = doc?.movementAction ?? doc?._source?.movementAction;
        if (isFallActionName(docAction)) {
            const srcElev = Number(doc?._source?.elevation);
            const docElev = Number(doc?.elevation ?? token?.elevation ?? 0);
            const elev = Number.isFinite(srcElev) ? srcElev : (Number.isFinite(docElev) ? docElev : 0);
            if (elev > 0 || token._ssFallingExplicit === true || (doc?.parent?.levels?.size > 1))
                return true;
        }
    }
    catch { /* ignore */ }
    return false;
}
/**
 * Whether the token currently has the `Prone` condition (`statusId: "prone"`).
 * Safe against Foundry v14 lazy `ActorDelta` materialization (`doc.isLazyDelta`).
 */
export function isTokenProne(token) {
    if (!token)
        return false;
    try {
        const doc = _asDoc(token);
        if (doc?.isLazyDelta) {
            const deltaEffects = doc._source?.delta?.effects;
            if (Array.isArray(deltaEffects)) {
                for (let i = 0; i < deltaEffects.length; i++) {
                    const eff = deltaEffects[i];
                    if (!eff || eff.disabled)
                        continue;
                    const sts = eff.statuses;
                    if (eff._id === 'dnd5eprone0000' || (Array.isArray(sts) ? sts.includes('prone') : Boolean(sts?.has?.('prone')))) {
                        return true;
                    }
                }
            }
            if (doc.baseActor?.statuses?.has?.('prone'))
                return true;
            return false;
        }
        const actor = token.actor ?? doc?.actor;
        if (actor?.statuses?.has?.('prone'))
            return true;
        if (doc?.statuses?.has?.('prone'))
            return true;
        if (typeof doc?.hasStatusEffect === 'function' && doc.hasStatusEffect('prone'))
            return true;
        const effects = actor?.effects;
        if (effects) {
            const iter = typeof effects.values === 'function' ? effects.values() : (Array.isArray(effects) ? effects : []);
            for (const eff of iter) {
                if (!eff || eff.disabled || eff.isSuppressed)
                    continue;
                if (eff.statuses?.has?.('prone') || eff._id === 'dnd5eprone0000')
                    return true;
            }
        }
    }
    catch { /* ignore */ }
    return false;
}
function _isMeterUnit(units) {
    const u = String(units || '').trim().toLowerCase();
    return u === 'm' || u.startsWith('met') || u === 'м' || u.startsWith('мет');
}
function _isFeetUnit(units) {
    const u = String(units || '').trim().toLowerCase();
    return u === 'ft' || u === 'feet' || u === 'foot' || u === 'фт' || u.startsWith('фут');
}
/**
 * Extract the token's fly speed from the actor sheet (`actor.system.attributes.movement`),
 * normalized to feet (where `1.5 m` = `5 ft`).
 */
export function getActorSheetFlySpeedFt(token) {
    if (!token)
        return 0;
    try {
        const actor = _getTokenActorSafe(token, { allowBaseFallback: true });
        const mov = actor?.system?.attributes?.movement;
        if (!mov)
            return 0;
        const speeds = mov.speeds ?? mov;
        const rawFly = Number(speeds?.fly ?? mov.fly) || 0;
        if (!(rawFly > 0))
            return 0;
        const actorUnits = String(mov.units ?? '').trim().toLowerCase();
        const sceneUnits = String(globalThis.canvas?.scene?.grid?.units ?? 'ft').trim().toLowerCase();
        const units = actorUnits || (_isMeterUnit(sceneUnits) ? 'm' : 'ft');
        if (_isMeterUnit(units)) {
            return rawFly * (5 / 1.5);
        }
        return rawFly;
    }
    catch {
        return 0;
    }
}
/**
 * Whether the token has an active fly speed `> 1` ft on its actor sheet
 * (accounting for `incapacitated`, or `prone` without `hover`, stripping the ability to stay aloft).
 */
export function hasActorSheetFlySpeed(token) {
    if (!token)
        return false;
    try {
        const actor = _getTokenActorSafe(token, { allowBaseFallback: true });
        if (!actor)
            return false;
        const mov = actor?.system?.attributes?.movement;
        const canHover = Boolean(mov?.hover);
        if (actor.statuses?.has?.('incapacitated'))
            return false;
        if (actor.statuses?.has?.('prone') && !canHover)
            return false;
        return getActorSheetFlySpeedFt(token) > 1;
    }
    catch {
        return false;
    }
}
/* --------------------- Combat & Rideable Integration Helpers --------------------- */
const RIDEABLE_MODULE_ID = 'Rideable';
let _rideableCacheVersion = 1;
const _rideableMountDocCache = new Map();
const _mountedDependentsBySupportId = new Map();
const _tokenMountedSupportId = new WeakMap();
const _syncingMountedDependents = new Set();
/** Invalidate cached Rideable rider/mount lookups (called on token/tile/flag changes and scene switches). */
function _invalidateRideableCache() {
    _rideableCacheVersion = (_rideableCacheVersion + 1) | 0;
    _rideableMountDocCache.clear();
}
/** Whether the scene/token is currently in an active started combat encounter. */
export function isTokenInActiveCombat(token) {
    const g = globalThis.game;
    const combat = g?.combat;
    if (!combat?.started)
        return false;
    const tokDoc = _asDoc(token);
    const tokSceneId = tokDoc?.parent?.id ?? token?.scene?.id ?? globalThis.canvas?.scene?.id ?? null;
    const combatSceneId = combat.scene?.id ?? combat.sceneId ?? null;
    if (combatSceneId && tokSceneId && combatSceneId !== tokSceneId)
        return false;
    return true;
}
function _isRideableModuleActive() {
    const mods = globalThis.game?.modules;
    if (!mods || typeof mods.get !== 'function')
        return true;
    return Boolean(mods.get(RIDEABLE_MODULE_ID)?.active);
}
function _getRideableApi() {
    try {
        const mod = globalThis.game?.modules?.get?.(RIDEABLE_MODULE_ID);
        return mod?.active ? (mod.api ?? null) : null;
    }
    catch {
        return null;
    }
}
function _getRideableFlags(tokenOrDoc) {
    if (!_isRideableModuleActive())
        return null;
    const doc = tokenOrDoc?.documentName === 'Token' ? tokenOrDoc : (tokenOrDoc?.document ?? tokenOrDoc);
    if (!doc)
        return null;
    return doc.flags?.[RIDEABLE_MODULE_ID] ?? doc._source?.flags?.[RIDEABLE_MODULE_ID] ?? null;
}
/** Whether the token is currently riding another token or tile via the `Rideable` module. */
export function isRideableRider(tokenOrDoc) {
    if (!tokenOrDoc || !_isRideableModuleActive())
        return false;
    const doc = _asDoc(tokenOrDoc);
    if (!doc)
        return false;
    const flags = _getRideableFlags(doc);
    if (flags && 'RidingFlag' in flags)
        return Boolean(flags.RidingFlag);
    const api = _getRideableApi();
    if (typeof api?.RideableFlags?.isRider === 'function') {
        try {
            return Boolean(api.RideableFlags.isRider(doc));
        }
        catch { /* ignore */ }
    }
    return false;
}
/** Whether the token is currently grappled (carried via Rideable's grappling feature). */
export function isRideableGrappled(tokenOrDoc) {
    const flags = _getRideableFlags(tokenOrDoc);
    return Boolean(flags?.RidingFlag && flags?.GrappledFlag);
}
/** Whether the token is currently riding its master as a familiar via Rideable. */
export function isRideableFamiliar(tokenOrDoc) {
    const flags = _getRideableFlags(tokenOrDoc);
    return Boolean(flags?.RidingFlag && flags?.FamiliarRidingFlag);
}
/** Whether the token or tile currently carries one or more Rideable riders. */
export function isRideableRidden(tokenOrDoc) {
    if (!tokenOrDoc || !_isRideableModuleActive())
        return false;
    const flags = _getRideableFlags(tokenOrDoc);
    if (Array.isArray(flags?.RidersFlag) && flags.RidersFlag.length > 0)
        return true;
    const doc = _asDoc(tokenOrDoc);
    const api = _getRideableApi();
    if (doc && typeof api?.RideableFlags?.isRidden === 'function') {
        try {
            return Boolean(api.RideableFlags.isRidden(doc));
        }
        catch { /* ignore */ }
    }
    return false;
}
/** Whether Rideable allows riders on `mountDoc` to walk independently within its boundaries (`InsideMovementFlag`). */
export function isRideableInsideMovementAllowed(mountDoc) {
    const flags = _getRideableFlags(mountDoc);
    return Boolean(flags?.InsideMovementFlag);
}
/** Resolve the direct `TokenDocument` or `TileDocument` currently ridden by `tokenOrDoc` via Rideable. */
export function getRideableMountDoc(tokenOrDoc) {
    if (!isRideableRider(tokenOrDoc))
        return null;
    const doc = tokenOrDoc?.documentName === 'Token' ? tokenOrDoc : (tokenOrDoc?.document ?? tokenOrDoc);
    if (!doc)
        return null;
    const riderId = doc.id ?? null;
    const cacheKey = riderId ? `${_rideableCacheVersion}:${doc.parent?.id ?? ''}:${riderId}` : null;
    if (cacheKey && _rideableMountDocCache.has(cacheKey)) {
        return _rideableMountDocCache.get(cacheKey) ?? null;
    }
    let mountDoc = null;
    const api = _getRideableApi();
    if (typeof api?.RideableFlags?.RiddenToken === 'function') {
        try {
            const res = api.RideableFlags.RiddenToken(doc);
            if (res)
                mountDoc = _asDoc(res);
        }
        catch { /* ignore */ }
    }
    if (!mountDoc && riderId) {
        const scene = doc.parent ?? globalThis.canvas?.scene ?? null;
        const scanCollection = (col) => {
            if (!col)
                return null;
            const list = Array.isArray(col) ? col : (Array.isArray(col.contents) ? col.contents : (typeof col.values === 'function' ? col.values() : null));
            if (!list)
                return null;
            for (const entry of list) {
                const candDoc = _asDoc(entry);
                if (!candDoc || candDoc === doc)
                    continue;
                const rList = candDoc.flags?.[RIDEABLE_MODULE_ID]?.RidersFlag ?? candDoc._source?.flags?.[RIDEABLE_MODULE_ID]?.RidersFlag;
                if (Array.isArray(rList) && rList.includes(riderId))
                    return candDoc;
            }
            return null;
        };
        mountDoc = scanCollection(scene?.tokens)
            ?? scanCollection(globalThis.canvas?.tokens?.placeables)
            ?? scanCollection(scene?.tiles)
            ?? scanCollection(globalThis.canvas?.tiles?.placeables)
            ?? null;
    }
    if (cacheKey)
        _rideableMountDocCache.set(cacheKey, mountDoc);
    return mountDoc;
}
/** Resolve the live canvas placeable (`Token` or `Tile`) currently ridden by `tokenOrDoc`. */
export function getRideableMountObject(tokenOrDoc) {
    const mountDoc = getRideableMountDoc(tokenOrDoc);
    if (!mountDoc)
        return null;
    if (mountDoc.object && !mountDoc.object.destroyed)
        return mountDoc.object;
    const cv = globalThis.canvas;
    if (mountDoc.documentName === 'Tile') {
        return cv?.tiles?.get?.(mountDoc.id) ?? null;
    }
    return cv?.tokens?.get?.(mountDoc.id) ?? null;
}
/** Walk up a nested Rideable mount chain to find the root carrier `Token` placeable (with cycle guard). */
export function getRideableRootMountObject(tokenOrDoc) {
    let cur = tokenOrDoc;
    let lastTokenMount = null;
    const visited = new Set();
    for (let depth = 0; depth < 8; depth++) {
        const curDoc = _asDoc(cur);
        if (!curDoc || visited.has(curDoc))
            break;
        visited.add(curDoc);
        const nextMountDoc = getRideableMountDoc(curDoc);
        if (!nextMountDoc || visited.has(nextMountDoc))
            break;
        if (nextMountDoc.documentName === 'Tile')
            break;
        const nextObj = nextMountDoc.object && !nextMountDoc.object.destroyed
            ? nextMountDoc.object
            : (globalThis.canvas?.tokens?.get?.(nextMountDoc.id) ?? null);
        if (!nextObj || nextObj.destroyed)
            break;
        lastTokenMount = nextObj;
        cur = nextObj;
    }
    return lastTokenMount;
}
/** Get live canvas `Token` objects currently riding `mountOrDoc`. */
export function getRideableRiderObjects(mountOrDoc) {
    const flags = _getRideableFlags(mountOrDoc);
    const riderIds = flags?.RidersFlag;
    if (!Array.isArray(riderIds) || riderIds.length === 0)
        return [];
    const tokenLayer = globalThis.canvas?.tokens;
    const res = [];
    for (let i = 0; i < riderIds.length; i++) {
        const rid = riderIds[i];
        if (!rid)
            continue;
        const tok = tokenLayer?.get?.(rid);
        if (tok && !tok.destroyed && !tok.isPreview)
            res.push(tok);
    }
    return res;
}
/** Mark a token/document as currently receiving a Rideable-driven movement update (`RidingMovement: true`). */
function _markRideableMovement(docOrToken, ttlMs = 320) {
    if (!docOrToken)
        return;
    const until = nowWallMs() + ttlMs;
    const doc = _asDoc(docOrToken);
    const tok = docOrToken.mesh !== undefined ? docOrToken : doc?.object;
    if (doc)
        doc._ssRideableMoveUntil = Math.max(Number(doc._ssRideableMoveUntil) || 0, until);
    if (tok)
        tok._ssRideableMoveUntil = Math.max(Number(tok._ssRideableMoveUntil) || 0, until);
}
/**
 * Determine whether `tokenOrDoc` is currently being carried/moved by its Rideable mount
 * (as opposed to walking freely inside an `InsideMovementFlag` deck/platform on its own).
 */
export function isCarriedByRideableMount(tokenOrDoc, options) {
    if (!tokenOrDoc)
        return false;
    const doc = _asDoc(tokenOrDoc);
    const tok = tokenOrDoc?.mesh !== undefined ? tokenOrDoc : doc?.object;
    if (!isRideableRider(doc))
        return false;
    if (options?.RidingMovement === true)
        return true;
    if (doc?._ssInRidingMove || tok?._ssInRidingMove)
        return true;
    const now = nowWallMs();
    if ((Number(doc?._ssRideableMoveUntil) || 0) >= now || (Number(tok?._ssRideableMoveUntil) || 0) >= now) {
        return true;
    }
    if (isRideableGrappled(doc) || isRideableFamiliar(doc))
        return true;
    const mountDoc = getRideableMountDoc(doc);
    if (!mountDoc)
        return false;
    if (!isRideableInsideMovementAllowed(mountDoc))
        return true;
    const mountObj = mountDoc.object ?? (globalThis.canvas?.tokens?.get?.(mountDoc.id) ?? null);
    if (mountObj?._ssActiveMoveAnim)
        return true;
    const mt = mountObj?._ssLastMoveTiming;
    if (mt && mt.durationMs > 0 && (now - mt.startedAtMs) <= Math.max(mt.durationMs + 120, 350)) {
        return true;
    }
    return false;
}
function _registerMountedDependent(token, supportId) {
    if (!token)
        return;
    const prevId = _tokenMountedSupportId.get(token) ?? null;
    if (prevId === supportId)
        return;
    if (prevId) {
        const prevSet = _mountedDependentsBySupportId.get(prevId);
        if (prevSet) {
            prevSet.delete(token);
            if (prevSet.size === 0)
                _mountedDependentsBySupportId.delete(prevId);
        }
    }
    if (supportId) {
        let nextSet = _mountedDependentsBySupportId.get(supportId);
        if (!nextSet) {
            nextSet = new Set();
            _mountedDependentsBySupportId.set(supportId, nextSet);
        }
        nextSet.add(token);
        _tokenMountedSupportId.set(token, supportId);
    }
    else {
        _tokenMountedSupportId.delete(token);
    }
}
/**
 * Determine whether `token` is currently standing/mounted on top of another `Token`
 * (either via `Rideable` mount/familiar riding or natively standing on another token's upper surface).
 */
export function getTokenStandingOnTokenInfo(token, elevOverride, { hoverBlendOverride } = {}) {
    if (!token || token.destroyed || token.isPreview)
        return null;
    const doc = _asDoc(token);
    if (!doc)
        return null;
    const computeStackDepth = (supportTok) => {
        let depth = 1;
        let cur = supportTok;
        const seen = new Set([token, supportTok]);
        while (depth < 4 && cur) {
            let nextSup = null;
            if (isRideableRider(cur) && !isRideableGrappled(cur)) {
                const mDoc = getRideableMountDoc(cur);
                if (mDoc && mDoc.documentName !== 'Tile') {
                    nextSup = mDoc.object ?? globalThis.canvas?.tokens?.get?.(mDoc.id) ?? null;
                }
            }
            if (!nextSup) {
                const sc = cur._ssSupportCache;
                if (sc && sc.sourceType === 'token' && sc.sourceId) {
                    const curE = _getTokenVisualElevation(cur);
                    if ((curE - Number(sc.floorElev)) <= 0.05) {
                        nextSup = globalThis.canvas?.tokens?.get?.(sc.sourceId) ?? null;
                    }
                }
            }
            if (!nextSup || nextSup.destroyed || seen.has(nextSup))
                break;
            seen.add(nextSup);
            depth++;
            cur = nextSup;
        }
        return depth;
    };
    // 1) Rideable mount / familiar (grappled tokens sit beside/in-grasp rather than standing on top)
    if (isRideableRider(doc) && !isRideableGrappled(doc)) {
        const mountDoc = getRideableMountDoc(doc);
        if (mountDoc && mountDoc.documentName !== 'Tile') {
            const mountTok = mountDoc.object && !mountDoc.object.destroyed
                ? mountDoc.object
                : (globalThis.canvas?.tokens?.get?.(mountDoc.id) ?? null);
            if (mountTok && !mountTok.destroyed && mountTok !== token) {
                return {
                    supportToken: mountTok,
                    supportDoc: mountDoc,
                    isRideable: true,
                    isFamiliar: isRideableFamiliar(doc),
                    mountHeightFt: getTokenVerticalHeightFt(mountTok),
                    stackDepth: computeStackDepth(mountTok)
                };
            }
        }
    }
    // 2) Native standing on another token's upper surface (`elevation === other.elevation + verticalHeight`)
    if (token._ssAirJump || token._ssFallPlunge || isTokenFalling(token))
        return null;
    const hoverBlend = hoverBlendOverride !== undefined ? hoverBlendOverride : (Number(token._ssHoverBlend) || 0);
    if (hoverBlend > 0.01)
        return null;
    const tokElev = Number.isFinite(Number(elevOverride)) ? Number(elevOverride) : _getTokenVisualElevation(token);
    const supportElev = getTokenSupportElevation(token, tokElev);
    const cache = token._ssSupportCache;
    if (cache &&
        cache.sourceType === 'token' &&
        cache.sourceId &&
        Number.isFinite(supportElev) &&
        (tokElev - supportElev) <= 0.05) {
        const supportTok = globalThis.canvas?.tokens?.get?.(cache.sourceId) ?? null;
        if (supportTok && !supportTok.destroyed && supportTok !== token) {
            return {
                supportToken: supportTok,
                supportDoc: _asDoc(supportTok),
                isRideable: false,
                isFamiliar: false,
                mountHeightFt: getTokenVerticalHeightFt(supportTok),
                stackDepth: computeStackDepth(supportTok)
            };
        }
    }
    return null;
}
let _surfaceWorldVersion = 1;
let _inSupportingSurfaceLookup = false;
const _tmpCanvasPt = { x: 0, y: 0 };
let _sceneMoveSurfacesCacheScene = null;
let _sceneMoveSurfacesCacheVer = -1;
let _sceneMoveSurfacesCacheVal = false;
function _hasSceneMoveSurfaces(scene) {
    if (!scene)
        return false;
    if (_sceneMoveSurfacesCacheScene === scene && _sceneMoveSurfacesCacheVer === _surfaceWorldVersion) {
        return _sceneMoveSurfacesCacheVal;
    }
    let has = false;
    try {
        has = Boolean(scene.getSurfaces?.({ type: 'move' })?.length > 0);
    }
    catch { /* ignore */ }
    _sceneMoveSurfacesCacheScene = scene;
    _sceneMoveSurfacesCacheVer = _surfaceWorldVersion;
    _sceneMoveSurfacesCacheVal = has;
    return has;
}
/* --------------------- Supporting Surface Resolution --------------------- */
/** Invalidate the supporting-surface cache across all tokens (on tile, region, or token changes). */
export function invalidateSupportingSurfaces() {
    _surfaceWorldVersion = (_surfaceWorldVersion + 1) | 0;
    _sceneMoveSurfacesCacheScene = null;
    _sceneMoveSurfacesCacheVer = -1;
    _lastPanDofScale = NaN;
    return _surfaceWorldVersion;
}
/**
 * Vertical height of a token in scene units (feet) used to compute its upper supporting platform (`topElevation`):
 *  - prefers an explicit `document.flags.showstopper.platformHeight` override;
 *  - defaults to `min(width, height) * gridDistance` (`5 ft` for `1x1` Medium/crate, `10 ft` for `2x2` Large, `15 ft` for `3x3` Huge, etc.).
 */
export function getTokenVerticalHeightFt(tokenOrDoc, gridDistOverride) {
    const doc = _asDoc(tokenOrDoc);
    if (!doc)
        return 0;
    const explicitH = Number(doc.flags?.showstopper?.platformHeight);
    if (Number.isFinite(explicitH) && explicitH >= 0)
        return explicitH;
    const gridDist = Number(gridDistOverride) > 0
        ? Number(gridDistOverride)
        : (Number(globalThis.canvas?.scene?.grid?.distance ?? globalThis.canvas?.dimensions?.distance) || 5);
    const wG = Math.abs(Number(doc._source?.width ?? doc.width ?? 1)) || 1;
    const hG = Math.abs(Number(doc._source?.height ?? doc.height ?? 1)) || 1;
    return Math.max(0.5, Math.min(wG, hG)) * gridDist;
}
/**
 * Pixel-perfect hit test checking whether scene point `(px, py)` lands on an opaque pixel of a `Tile`:
 * uses Foundry VTT v14's native `PrimarySpriteMesh#containsCanvasPoint(pt, alphaThreshold)`
 * (which accounts for `canvasBounds`, `rotation`, flip/scale, and `TextureLoader.getTextureAlphaData`)
 * so transparent bridge edges, floor holes, and empty alpha padding around PNGs never count as solid floor.
 */
function _tileContainsPointPixelPerfect(tile, px, py, alphaThreshold = 0.25) {
    if (!tile || tile.destroyed)
        return false;
    if (typeof tile._ssTestAlpha === 'function') {
        return Number(tile._ssTestAlpha(px, py)) >= alphaThreshold;
    }
    const mesh = tile.mesh;
    if (mesh && !mesh.destroyed && typeof mesh.containsCanvasPoint === 'function') {
        if (!mesh._texture?.valid)
            return false;
        _tmpCanvasPt.x = px;
        _tmpCanvasPt.y = py;
        try {
            return Boolean(mesh.containsCanvasPoint(_tmpCanvasPt, alphaThreshold));
        }
        catch {
            return false;
        }
    }
    return false;
}
/**
 * Check whether scene point `(px, py)` falls inside another token's (`otherTok` / `otherDoc`) logical footprint,
 * respecting its actual texture alpha mask (evaluated in unshifted `TokenDocument` coordinates, unaffected by mesh parallax or hover lift).
 */
function _tokenContainsPointPixelPerfect(otherTokOrDoc, px, py, gridSize, alphaThreshold = 0.20) {
    const otherDoc = _asDoc(otherTokOrDoc);
    const otherTok = typeof otherTokOrDoc?.documentName === 'string' ? otherDoc?.object : (otherTokOrDoc?.document ? otherTokOrDoc : otherDoc?.object);
    if (!otherDoc)
        return false;
    if (typeof otherTok?._ssTestAlpha === 'function') {
        return Number(otherTok._ssTestAlpha(px, py)) >= alphaThreshold;
    }
    if (typeof otherDoc?._ssTestAlpha === 'function') {
        return Number(otherDoc._ssTestAlpha(px, py)) >= alphaThreshold;
    }
    const ox = Number(otherDoc._source?.x ?? otherDoc.x ?? 0);
    const oy = Number(otherDoc._source?.y ?? otherDoc.y ?? 0);
    const ow = (Math.abs(Number(otherDoc._source?.width ?? otherDoc.width ?? 1)) || 1) * gridSize;
    const oh = (Math.abs(Number(otherDoc._source?.height ?? otherDoc.height ?? 1)) || 1) * gridSize;
    if (!(ow > 0 && oh > 0))
        return false;
    const ocx = ox + ow * 0.5;
    const ocy = oy + oh * 0.5;
    let dx = px - ocx;
    let dy = py - ocy;
    // Account for token rotation (unless a circular Dynamic Token Ring is active)
    const rotDeg = Number(otherDoc._source?.rotation ?? otherDoc.rotation ?? 0) || 0;
    if (rotDeg && !otherTok?.ring?.enabled) {
        const rad = (-rotDeg * Math.PI) / 180;
        const cos = Math.cos(rad);
        const sin = Math.sin(rad);
        const rx = dx * cos - dy * sin;
        const ry = dx * sin + dy * cos;
        dx = rx;
        dy = ry;
    }
    const scaleX = Number(otherDoc.texture?.scaleX ?? 1) || 1;
    const scaleY = Number(otherDoc.texture?.scaleY ?? 1) || 1;
    const effW = ow * Math.abs(scaleX);
    const effH = oh * Math.abs(scaleY);
    if (Math.abs(dx) > effW * 0.5 || Math.abs(dy) > effH * 0.5)
        return false;
    // For tokens with a Dynamic Token Ring, the supporting footprint is the ring's inscribed circle/ellipse
    if (otherTok?.ring?.enabled) {
        const nx = dx / (ow * 0.48);
        const ny = dy / (oh * 0.48);
        return (nx * nx + ny * ny) <= 1.0;
    }
    // When a valid mesh texture is available, sample its actual opacity map via `TextureLoader.getTextureAlphaData`
    const tex = otherTok?.mesh?._texture;
    const TL = globalThis.foundry?.canvas?.TextureLoader ?? globalThis.TextureLoader;
    if (tex?.valid && tex.width > 0 && tex.height > 0 && typeof TL?.getTextureAlphaData === 'function') {
        try {
            let alphaData = otherTok.mesh._textureAlphaData;
            if (!alphaData) {
                alphaData = TL.getTextureAlphaData(tex, 0.25);
                if (alphaData)
                    otherTok.mesh._textureAlphaData = alphaData;
            }
            if (alphaData?.data && alphaData.width > 0 && alphaData.height > 0) {
                let u = (dx / effW) * (scaleX < 0 ? -1 : 1) + 0.5;
                let v = (dy / effH) * (scaleY < 0 ? -1 : 1) + 0.5;
                if (u < 0 || u >= 1 || v < 0 || v >= 1)
                    return false;
                const ax = u * alphaData.width;
                const ay = v * alphaData.height;
                const { minX, minY, maxX, maxY } = alphaData;
                if (ax < minX || ax >= maxX || ay < minY || ay >= maxY)
                    return false;
                const alpha = alphaData.data[((maxX - minX) * ((ay | 0) - minY)) + ((ax | 0) - minX)] / 255;
                return alpha >= alphaThreshold;
            }
        }
        catch { /* fallback to ellipse below */ }
    }
    // Geometric fallback (inscribed token ellipse)
    const nx = dx / (ow * 0.48);
    const ny = dy / (oh * 0.48);
    return (nx * nx + ny * ny) <= 1.04;
}
// Offsets of the 9 token-sole sample points as fractions of `rCore` (`[dxFactor, dyFactor, weight]`, total weight = 10; support threshold = 5)
const SOLE_KERNEL = [
    [0, 0, 2],
    [1, 0, 1],
    [-1, 0, 1],
    [0, 1, 1],
    [0, -1, 1],
    [0.7071, 0.7071, 1],
    [-0.7071, 0.7071, 1],
    [0.7071, -0.7071, 1],
    [-0.7071, -0.7071, 1]
];
/**
 * Resolve the resting `Level` document for a given `elevation` on multi-level Foundry v14 scenes
 * (mirroring `TokenDocument5e##findRestingLevel` for custom tile/token platforms).
 */
function _resolveRestingLevelForElevation(scene, elevation, candidateLevelIds, currentLevelId) {
    const levels = scene?.levels;
    if (!levels)
        return null;
    const current = currentLevelId && typeof levels.get === 'function' ? (levels.get(currentLevelId) ?? null) : null;
    const candidates = [];
    if (candidateLevelIds && typeof levels.get === 'function') {
        for (const id of candidateLevelIds) {
            const l = levels.get(id);
            if (l)
                candidates.push(l);
        }
    }
    const allLevels = candidates.length > 0
        ? candidates
        : (Array.isArray(levels.contents) ? levels.contents : Array.from(levels.values?.() ?? []));
    let home = null;
    for (let i = 0; i < allLevels.length; i++) {
        const lvl = allLevels[i];
        const bot = Number(lvl?.elevation?.bottom);
        const top = Number(lvl?.elevation?.top);
        if (Number.isFinite(bot) && Number.isFinite(top) && elevation >= bot && elevation < top) {
            if (home)
                return current;
            home = lvl;
        }
    }
    return home ?? current;
}
/**
 * Find the highest solid supporting surface beneath a token at `positionOverride` (`<= elevation + 0.05`):
 *  1) Scene levels and `Surface` regions (`TokenDocument5e#_findSupportingSurface`, with lower-level fallback across multi-level holes/balconies);
 *  2) Floor/bridge tiles (`canvas.tiles.placeables`) via **pixel-perfect** alpha testing (`PrimarySpriteMesh#containsCanvasPoint` on PNG/WebP alpha),
 *     excluding overhead canopy/fade occlusion tiles (`occlusion.mode > 0`) on scenes that define explicit movement surfaces;
 *  3) Other tokens (`canvas.tokens.placeables`) at their upper face (`other.elevation + getTokenVerticalHeightFt(other)`).
 */
export function resolveSupportingSurface(tokenOrDoc, positionOverride, origSceneFn, { ignoreTokens = false } = {}) {
    const doc = tokenOrDoc?.documentName === 'Token' ? tokenOrDoc : (tokenOrDoc?.document ?? tokenOrDoc);
    if (!doc)
        return null;
    const baseSrc = doc._source ?? doc;
    const x = Number(positionOverride?.x ?? baseSrc?.x ?? doc.x ?? 0) || 0;
    const y = Number(positionOverride?.y ?? baseSrc?.y ?? doc.y ?? 0) || 0;
    const rawElev = positionOverride?.elevation !== undefined
        ? Number(positionOverride.elevation)
        : _readTokenRawElevation(tokenOrDoc);
    const elev = Number.isFinite(rawElev) ? rawElev : 0;
    const level = positionOverride?.level ?? baseSrc?.level ?? doc.level ?? null;
    const scene = doc.parent ?? globalThis.canvas?.scene ?? null;
    const gridSize = Number(globalThis.canvas?.grid?.size ?? globalThis.canvas?.dimensions?.size) || 100;
    const gridDist = Number(globalThis.canvas?.scene?.grid?.distance ?? globalThis.canvas?.dimensions?.distance) || 5;
    const wGrids = Math.abs(Number(positionOverride?.width ?? baseSrc?.width ?? doc.width ?? 1)) || 1;
    const hGrids = Math.abs(Number(positionOverride?.height ?? baseSrc?.height ?? doc.height ?? 1)) || 1;
    const tokW = wGrids * gridSize;
    const tokH = hGrids * gridSize;
    const cx = x + tokW * 0.5;
    const cy = y + tokH * 0.5;
    const rCore = Math.max(4, Math.min(tokW, tokH) * 0.22);
    // 1) Base scene / region floor (via original `_findSupportingSurface` with re-entrancy guard)
    let bestSurface = null;
    let bestElev = -Infinity;
    const sceneSurfaceFn = origSceneFn
        ?? (typeof doc._findSupportingSurface === 'function' ? doc._findSupportingSurface : null);
    if (typeof sceneSurfaceFn === 'function' && doc.parent && !_inSupportingSurfaceLookup) {
        _inSupportingSurfaceLookup = true;
        try {
            let baseRes = sceneSurfaceFn.call(doc, {
                position: {
                    ...baseSrc,
                    x,
                    y,
                    width: wGrids,
                    height: hGrids,
                    elevation: elev,
                    level
                }
            });
            // Fallback for multi-level scenes when a lower level's `defineSurface` region omits the upper level ID in `region.levels`
            // (or when a token drops into a shaft/pit below its current level's floor): search lower levels below `elev`
            // while clamping below each lower level's ceiling (`top - 0.01`) so ceilings (`placement: "top" | "both"`) don't act as floors.
            if (!baseRes && level && (doc.parent.levels?.size ?? 0) > 1) {
                const lvlList = Array.isArray(doc.parent.levels.contents)
                    ? doc.parent.levels.contents
                    : Array.from(doc.parent.levels.values?.() ?? []);
                let bestFallback = null;
                for (let li = 0; li < lvlList.length; li++) {
                    const candLvl = lvlList[li];
                    if (!candLvl || candLvl.id === level)
                        continue;
                    const cBot = Number(candLvl.elevation?.bottom);
                    const cTop = Number(candLvl.elevation?.top);
                    if (!Number.isFinite(cBot) || cBot > elev)
                        continue;
                    const probeElev = Number.isFinite(cTop) ? Math.min(elev, cTop - 0.01) : elev;
                    if (probeElev < cBot)
                        continue;
                    const candRes = sceneSurfaceFn.call(doc, {
                        position: {
                            ...baseSrc,
                            x,
                            y,
                            width: wGrids,
                            height: hGrids,
                            elevation: probeElev,
                            level: candLvl.id
                        }
                    });
                    if (candRes &&
                        Number.isFinite(Number(candRes.elevation)) &&
                        Number(candRes.elevation) <= elev &&
                        (!bestFallback || Number(candRes.elevation) > Number(bestFallback.elevation))) {
                        bestFallback = candRes;
                    }
                }
                if (bestFallback)
                    baseRes = bestFallback;
            }
            if (baseRes && Number.isFinite(Number(baseRes.elevation))) {
                bestElev = Number(baseRes.elevation);
                bestSurface = {
                    elevation: bestElev,
                    level: baseRes.level ?? null,
                    region: baseRes.region ?? null,
                    sourceType: 'scene',
                    sourceId: baseRes.region?.id ?? baseRes.level?.id ?? null
                };
            }
            else if (!baseRes && (doc.parent.levels?.size ?? 0) > 0 && typeof doc.parent.getSurfaces === 'function') {
                // Fallback when `defineSurface` exists only on upper floors/roofs (e.g. Kartograf exports), leaving the lowest
                // ground level with no explicit surface polygon on its `base` floor: treat its `base` as an implied ground plane.
                const lvlList = Array.isArray(doc.parent.levels.contents)
                    ? doc.parent.levels.contents
                    : Array.from(doc.parent.levels.values?.() ?? []);
                let lowestLvl = null;
                let lowestBase = Infinity;
                for (let li = 0; li < lvlList.length; li++) {
                    const candLvl = lvlList[li];
                    if (!candLvl)
                        continue;
                    const cBase = Number.isFinite(Number(candLvl.elevation?.base))
                        ? Number(candLvl.elevation.base)
                        : Number(candLvl.elevation?.bottom);
                    if (Number.isFinite(cBase) && cBase < lowestBase) {
                        lowestBase = cBase;
                        lowestLvl = candLvl;
                    }
                }
                if (lowestLvl && lowestBase <= elev + 0.05) {
                    const lvlSurfaces = doc.parent.getSurfaces({ level: lowestLvl, type: 'move' }) ?? [];
                    const hasExplicitBaseFloor = lvlSurfaces.some((s) => Number.isFinite(Number(s?.elevation)) && Number(s.elevation) <= lowestBase + 0.05);
                    if (!hasExplicitBaseFloor) {
                        bestElev = lowestBase;
                        bestSurface = {
                            elevation: lowestBase,
                            level: lowestLvl,
                            region: null,
                            sourceType: 'scene',
                            sourceId: lowestLvl.id ?? null
                        };
                    }
                }
            }
        }
        catch { /* ignore */ }
        finally {
            _inSupportingSurfaceLookup = false;
        }
    }
    else if (!doc.parent || typeof sceneSurfaceFn !== 'function') {
        if (elev >= -0.05) {
            bestElev = 0;
            bestSurface = { elevation: 0, level: null, region: null, sourceType: 'scene', sourceId: null };
        }
    }
    // Fast path: when the scene/region floor already supports the token right at `elev`,
    // neither tiles (whose 1-ft decorative props are ignored and platforms step by >=1 ft)
    // nor other tokens (height >=2.5 ft) can yield a higher supporting surface <= elev + 0.05.
    if (bestSurface && bestElev >= elev - 0.001 && !isRideableRider(doc)) {
        return bestSurface;
    }
    // On Foundry v14 scenes that author explicit movement surfaces (`defineSurface` with `move: true`),
    // overhead occlusion tiles (`occlusion.mode > 0`, e.g. `FADE` tree canopies, awnings, cranes) are visual roofs/foliage
    // rather than walkable platforms unless explicitly opted in via `flags.showstopper.surfaceMode === 'solid'` or `walkable === true`.
    const hasSceneMoveSurfaces = _hasSceneMoveSurfaces(scene);
    // 2) Tiles (`canvas.tiles.placeables`) — pixel-perfect against texture alpha (tokens cannot stand on transparent air).
    // Use the TilesLayer quadtree (`O(log N)`) when available instead of linearly scanning hundreds of scene tiles per move.
    const tileLayer = globalThis.canvas?.tiles;
    const tiles = tileLayer?.placeables;
    let tileCandidates = null;
    if (Array.isArray(tiles) && tiles.length > 0) {
        try {
            const qt = tileLayer?.quadtree;
            const RectCtor = globalThis.PIXI?.Rectangle;
            if (qt?.getObjects && RectCtor) {
                tileCandidates = qt.getObjects(new RectCtor(cx - rCore - 2, cy - rCore - 2, (rCore + 2) * 2, (rCore + 2) * 2));
            }
        }
        catch {
            tileCandidates = null;
        }
        if (!tileCandidates)
            tileCandidates = tiles;
    }
    if (tileCandidates) {
        for (const tile of tileCandidates) {
            const tileDoc = tile?.document;
            if (!tile || tile.destroyed || !tileDoc || tileDoc.hidden)
                continue;
            const surfMode = tileDoc.flags?.showstopper?.surfaceMode;
            const explicitWalkable = tileDoc.flags?.showstopper?.walkable;
            if (surfMode === 'ignore' || explicitWalkable === false)
                continue;
            if (hasSceneMoveSurfaces && surfMode !== 'solid' && explicitWalkable !== true) {
                const occ = tileDoc.occlusion;
                const occMode = occ?.modes !== undefined
                    ? (Number(occ.modes?.size) || 0)
                    : (Number(occ?.mode) || 0);
                if (occMode > 0)
                    continue;
            }
            const tileAlpha = Number(tileDoc.alpha ?? 1);
            if (surfMode !== 'solid' && !(tileAlpha >= 0.35))
                continue;
            const tileElev = Number(tileDoc._source?.elevation ?? tileDoc.elevation ?? 0);
            if (!Number.isFinite(tileElev) || tileElev > elev + 0.05 || tileElev <= bestElev + 0.001)
                continue;
            // Skip low 1-ft decorative props (chairs, rugs, clutter) unless explicitly marked solid/walkable
            if (surfMode !== 'solid' && explicitWalkable !== true) {
                const rawFloor = level?.elevation?.base ?? level?.elevation?.bottom;
                const floorElev = Number.isFinite(Number(rawFloor)) ? Number(rawFloor) : 0;
                if (tileElev > floorElev + 0.01 && tileElev <= floorElev + 1.05)
                    continue;
            }
            if (level && typeof tileDoc.includedInLevel === 'function') {
                try {
                    if (!tileDoc.includedInLevel(level))
                        continue;
                }
                catch { /* ignore */ }
            }
            // Fast `canvasBounds` AABB rejection (`PIXI.Rectangle` in Foundry v14 or `{ minX, maxX }`) before per-pixel alpha lookup
            const bounds = tile.mesh?.canvasBounds;
            if (bounds) {
                const bMinX = Number.isFinite(bounds.x) ? bounds.x : bounds.minX;
                const bMinY = Number.isFinite(bounds.y) ? bounds.y : bounds.minY;
                const bMaxX = Number.isFinite(bounds.x) && Number.isFinite(bounds.width) ? (bounds.x + bounds.width) : bounds.maxX;
                const bMaxY = Number.isFinite(bounds.y) && Number.isFinite(bounds.height) ? (bounds.y + bounds.height) : bounds.maxY;
                if (Number.isFinite(bMinX) &&
                    (cx + rCore < bMinX || cx - rCore > bMaxX || cy + rCore < bMinY || cy - rCore > bMaxY)) {
                    continue;
                }
            }
            const alphaThr = surfMode === 'solid' ? 0.05 : Math.min(0.85, 0.25 / Math.max(0.35, tileAlpha));
            let hitWeight = 0;
            let remainingWeight = 10;
            for (let k = 0; k < SOLE_KERNEL.length; k++) {
                const [kx, ky, w] = SOLE_KERNEL[k];
                if (_tileContainsPointPixelPerfect(tile, cx + kx * rCore, cy + ky * rCore, alphaThr)) {
                    hitWeight += w;
                    if (hitWeight >= 5)
                        break;
                }
                remainingWeight -= w;
                if (hitWeight + remainingWeight < 5)
                    break;
            }
            if (hitWeight >= 5) {
                bestElev = tileElev;
                const tileLvl = _resolveRestingLevelForElevation(scene, tileElev, tileDoc.levels, level) ?? bestSurface?.level ?? null;
                bestSurface = {
                    elevation: tileElev,
                    level: tileLvl,
                    region: null,
                    sourceType: 'tile',
                    sourceId: tileDoc.id ?? null,
                    isLargePlatform: true
                };
            }
        }
    }
    // 2.5) Boundless virtual roofs & virtual tiles (streamed directly into `canvas.primary` outside `canvas.tiles.placeables`)
    const boundless = globalThis.Boundless ?? globalThis.game?.modules?.get?.('boundless')?.api;
    if (boundless?.active && typeof boundless.getSupportingSurfaceAt === 'function') {
        try {
            const bSurf = boundless.getSupportingSurfaceAt(cx, cy, elev, level, rCore);
            const bElev = Number(bSurf?.elevation);
            if (bSurf && Number.isFinite(bElev) && bElev <= elev + 0.05 && bElev > bestElev + 0.001) {
                bestElev = bElev;
                const bLvl = bSurf.level
                    ?? _resolveRestingLevelForElevation(scene, bElev, level ? [level] : null, level)
                    ?? bestSurface?.level
                    ?? null;
                bestSurface = {
                    elevation: bElev,
                    level: bLvl,
                    region: null,
                    sourceType: 'tile',
                    sourceId: bSurf.sourceId ?? null,
                    isLargePlatform: bSurf.isLargePlatform !== false
                };
            }
        }
        catch { /* ignore */ }
    }
    // 2.75) Rideable mount support: a rider carried by a non-falling Rideable mount/tile is always supported
    //       even while the mount moves ahead by 1 frame, sits on custom `RidingHeight`, or uses corner/familiar offsets.
    if (isRideableRider(doc)) {
        const mountDoc = getRideableMountDoc(doc);
        if (mountDoc) {
            if (mountDoc.documentName === 'Tile') {
                if (elev > bestElev + 0.001) {
                    bestElev = elev;
                    const tileLvl = _resolveRestingLevelForElevation(scene, elev, mountDoc.levels, level) ?? bestSurface?.level ?? null;
                    bestSurface = {
                        elevation: elev,
                        level: tileLvl,
                        region: null,
                        sourceType: 'tile',
                        sourceId: mountDoc.id ?? null,
                        isLargePlatform: true,
                        isRideableMount: true
                    };
                }
                return bestSurface;
            }
            const mountTok = mountDoc.object && !mountDoc.object.destroyed
                ? mountDoc.object
                : (globalThis.canvas?.tokens?.get?.(mountDoc.id) ?? null);
            if (mountTok && !mountTok.destroyed && !isTokenFalling(mountTok)) {
                if (elev > bestElev + 0.001) {
                    bestElev = elev;
                    const mLvlId = mountDoc._source?.level ?? mountDoc.level ?? null;
                    const tokLvl = _resolveRestingLevelForElevation(scene, elev, mLvlId ? [mLvlId] : null, level)
                        ?? (mLvlId ? scene?.levels?.get?.(mLvlId) : null)
                        ?? bestSurface?.level
                        ?? null;
                    bestSurface = {
                        elevation: elev,
                        level: tokLvl,
                        region: null,
                        sourceType: 'token',
                        sourceId: mountDoc.id ?? null,
                        isLargePlatform: true,
                        isRideableMount: true
                    };
                }
                return bestSurface;
            }
        }
    }
    // 3) Other tokens (`canvas.tokens.placeables`) — support on their top surface (`other.elevation + verticalHeight`)
    const tokens = ignoreTokens ? undefined : globalThis.canvas?.tokens?.placeables;
    if (Array.isArray(tokens) && tokens.length > 0) {
        const selfId = doc.id ?? null;
        const selfArea = tokW * tokH;
        const minTestX = cx - rCore;
        const maxTestX = cx + rCore;
        const minTestY = cy - rCore;
        const maxTestY = cy + rCore;
        for (let i = 0; i < tokens.length; i++) {
            const otherTok = tokens[i];
            const otherDoc = _asDoc(otherTok);
            if (!otherDoc || otherTok?.destroyed || otherTok?.isPreview || otherDoc.hidden)
                continue;
            if (otherDoc === doc || (selfId && otherDoc.id === selfId))
                continue;
            // A Rideable mount must never treat its own riders as a supporting surface beneath itself
            if (selfId && isRideableRider(otherDoc) && getRideableMountDoc(otherDoc)?.id === selfId)
                continue;
            // Fast AABB rejection first: skips ~99.5% of tokens before status/level/alpha checks
            const ox = Number(otherDoc._source?.x ?? otherDoc.x ?? 0);
            const oy = Number(otherDoc._source?.y ?? otherDoc.y ?? 0);
            const owG = Math.abs(Number(otherDoc._source?.width ?? otherDoc.width ?? 1)) || 1;
            const ohG = Math.abs(Number(otherDoc._source?.height ?? otherDoc.height ?? 1)) || 1;
            const owPx = owG * gridSize;
            const ohPx = ohG * gridSize;
            if (maxTestX < ox || minTestX > ox + owPx || maxTestY < oy || minTestY > oy + ohPx)
                continue;
            const otherBaseElev = _readTokenRawElevation(otherTok);
            const otherVertH = getTokenVerticalHeightFt(otherTok, gridDist);
            const topElev = otherBaseElev + otherVertH;
            if (!Number.isFinite(topElev) || topElev > elev + 0.05 || topElev <= bestElev + 0.001)
                continue;
            const surfMode = otherDoc.flags?.showstopper?.surfaceMode;
            if (surfMode === 'ignore' || otherDoc.flags?.showstopper?.walkable === false)
                continue;
            const otherArea = owPx * ohPx;
            if (surfMode !== 'solid' && otherArea < selfArea * 0.49)
                continue;
            if (isTokenFalling(otherTok))
                continue;
            // Guard against mutual A <-> B support cycles
            if (selfId && otherTok?._ssSupportCache?.sourceType === 'token' && otherTok._ssSupportCache.sourceId === selfId)
                continue;
            if (level && typeof otherDoc.includedInLevel === 'function') {
                try {
                    if (!otherDoc.includedInLevel(level))
                        continue;
                }
                catch { /* ignore */ }
            }
            let hitWeight = 0;
            let remainingWeight = 10;
            for (let k = 0; k < SOLE_KERNEL.length; k++) {
                const [kx, ky, w] = SOLE_KERNEL[k];
                if (_tokenContainsPointPixelPerfect(otherTok, cx + kx * rCore, cy + ky * rCore, gridSize, 0.20)) {
                    hitWeight += w;
                    if (hitWeight >= 5)
                        break;
                }
                remainingWeight -= w;
                if (hitWeight + remainingWeight < 5)
                    break;
            }
            if (hitWeight >= 5) {
                bestElev = topElev;
                const otherLvlId = otherDoc._source?.level ?? otherDoc.level ?? null;
                const tokLvl = _resolveRestingLevelForElevation(scene, topElev, otherLvlId ? [otherLvlId] : null, level)
                    ?? (otherLvlId ? scene?.levels?.get?.(otherLvlId) : null)
                    ?? bestSurface?.level
                    ?? null;
                bestSurface = {
                    elevation: topElev,
                    level: tokLvl,
                    region: null,
                    sourceType: 'token',
                    sourceId: otherDoc.id ?? null,
                    isLargePlatform: surfMode === 'solid' || otherArea > selfArea * 1.1
                };
            }
        }
    }
    return bestSurface;
}
/**
 * Fast solid-floor elevation lookup beneath a token with O(1) per-frame caching (`token._ssSupportCache`).
 * When `forFlySuppression = true`, standing over an equal-sized ally (`1x1` beneath `1x1`) does not suppress a flyer's hover,
 * whereas tiles, scene levels, and larger tokens/platforms (`2x2+`) act as full landing surfaces.
 */
export function getTokenSupportElevation(token, elevOverride, { forFlySuppression = false, levelOverride } = {}) {
    if (!token)
        return 0;
    const doc = _asDoc(token);
    const baseSrc = doc?._source ?? doc;
    const x = Number(baseSrc?.x ?? doc?.x ?? 0) || 0;
    const y = Number(baseSrc?.y ?? doc?.y ?? 0) || 0;
    const elev = Number.isFinite(Number(elevOverride)) ? Number(elevOverride) : _readTokenRawElevation(token);
    const level = levelOverride !== undefined ? levelOverride : (baseSrc?.level ?? doc?.level ?? null);
    const cache = token._ssSupportCache;
    const cachedMaxFloor = cache
        ? Math.max(Number.isFinite(cache.floorElev) ? cache.floorElev : -Infinity, Number.isFinite(cache.sceneFloorElev) ? cache.sceneFloorElev : -Infinity)
        : -Infinity;
    if (cache &&
        cache.ver === _surfaceWorldVersion &&
        cache.level === level &&
        Math.abs(cache.x - x) < 0.5 &&
        Math.abs(cache.y - y) < 0.5 &&
        (Math.abs(cache.elev - elev) < 0.05 || (elev <= cache.elev + 0.05 && elev >= cachedMaxFloor - 0.05))) {
        if (forFlySuppression && cache.sourceType === 'token' && !cache.isLargePlatform) {
            return cache.sceneFloorElev;
        }
        return cache.floorElev;
    }
    const surf = resolveSupportingSurface(token, { x, y, elevation: elev, level });
    const floorElev = surf && Number.isFinite(Number(surf.elevation)) ? Number(surf.elevation) : -Infinity;
    let sceneFloorElev = floorElev;
    if (surf?.sourceType === 'token' && !surf.isLargePlatform) {
        // Preserve the non-token floor elevation in case a flyer hovers above an equal-sized token
        const tilesOrScene = resolveSupportingSurface(token, { x, y, elevation: elev, level }, null, { ignoreTokens: true });
        sceneFloorElev = tilesOrScene && Number.isFinite(Number(tilesOrScene.elevation))
            ? Number(tilesOrScene.elevation)
            : -Infinity;
    }
    if (typeof token === 'object') {
        token._ssSupportCache = {
            ver: _surfaceWorldVersion,
            x,
            y,
            elev,
            level,
            floorElev,
            sceneFloorElev,
            sourceType: surf?.sourceType ?? 'scene',
            sourceId: surf?.sourceId ?? null,
            isLargePlatform: Boolean(surf?.isLargePlatform)
        };
    }
    if (forFlySuppression && surf?.sourceType === 'token' && !surf.isLargePlatform) {
        return sceneFloorElev;
    }
    return floorElev;
}
/**
 * Check whether the token is supported by a solid surface at elevation `elev`
 * (at its current position or explicit `xOverride`, `yOverride`, `levelOverride` coordinates).
 * Returns `false` (airborne) if there is empty air beneath `elev` (`surface.elevation < elev - 0.05` or `surface === null`).
 */
function _isSupportedAtElevation(token, elev, xOverride, yOverride, levelOverride) {
    const e = Number(elev);
    if (!Number.isFinite(e))
        return false;
    if (xOverride === undefined && yOverride === undefined) {
        const surfElev = getTokenSupportElevation(token, e, { levelOverride });
        return Number.isFinite(surfElev) && surfElev >= e - 0.05;
    }
    const doc = _asDoc(token);
    const basePos = doc?._source ?? doc;
    const px = Number.isFinite(Number(xOverride)) ? Number(xOverride) : Number(basePos?.x ?? doc?.x ?? 0);
    const py = Number.isFinite(Number(yOverride)) ? Number(yOverride) : Number(basePos?.y ?? doc?.y ?? 0);
    const lvl = levelOverride !== undefined ? levelOverride : (basePos?.level ?? doc?.level ?? null);
    const surf = resolveSupportingSurface(token, {
        ...basePos,
        x: px,
        y: py,
        elevation: e,
        level: lvl
    });
    if (!surf)
        return false;
    const surfElev = Number(surf.elevation);
    return Number.isFinite(surfElev) && surfElev >= e - 0.05;
}
/**
 * Pure logical check for whether a token is currently in active flight/hover mode
 * (used both by visual gating and by falling/jump classifiers so disabling visual flight
 * never causes a flying creature to trigger an upward jump or ground footsteps).
 */
function _isLogicalTokenInFlyMode(token, targetElevOverride, levelOverride) {
    if (isTokenExcludedFromHover(token) || isTokenFalling(token))
        return false;
    // A rider seated on a Rideable mount (without free inside movement) rides the mount rather than hovering independently
    if (isRideableRider(token)) {
        const mountDoc = getRideableMountDoc(token);
        if (mountDoc && !isRideableInsideMovementAllowed(mountDoc))
            return false;
    }
    // Cheap flight-capability gate FIRST: avoids supporting-surface resolution for non-flying grounded tokens
    const doc = _asDoc(token);
    const docAction = String(doc?.movementAction ?? doc?._source?.movementAction ?? '').trim();
    const canFly = isFlyActionName(docAction)
        || ((!docAction || GROUND_DEFAULT_ACTION_RE.test(docAction)) && hasActorSheetFlySpeed(token));
    if (!canFly)
        return false;
    let elev = Number(targetElevOverride);
    if (!Number.isFinite(elev)) {
        const srcElev = Number(doc?._source?.elevation);
        const docElev = Number(doc?.elevation ?? token?.elevation ?? 0);
        elev = Number.isFinite(srcElev) ? srcElev : (Number.isFinite(docElev) ? docElev : 0);
    }
    const floorElev = getTokenSupportElevation(token, elev, { forFlySuppression: true, levelOverride });
    return elev > floorElev + 0.05;
}
/**
 * Whether the token is currently in active flight/hover mode (`document.movementAction === 'fly' | 'hover'`
 * or has an actor-sheet fly speed `> 1` ft)
 * AND has clearance above its supporting surface (`elevation > floorElevation`, rather than standing on a level floor/tile/platform),
 * while NOT in the `Falling` state and when Flight & Hover animations are enabled.
 */
export function isTokenInFlyMode(token, targetElevOverride, levelOverride) {
    return getTokenMovementSetting('fly') && _isLogicalTokenInFlyMode(token, targetElevOverride, levelOverride);
}
/** Whether the token carries an active `swimming` status effect (safe against lazy `ActorDelta`). */
function _hasSwimmingStatus(token) {
    if (!token)
        return false;
    try {
        const doc = _asDoc(token);
        if (doc?.isLazyDelta) {
            const deltaEffects = doc._source?.delta?.effects;
            if (Array.isArray(deltaEffects)) {
                for (let i = 0; i < deltaEffects.length; i++) {
                    const eff = deltaEffects[i];
                    if (!eff || eff.disabled)
                        continue;
                    const sts = eff.statuses;
                    if (Array.isArray(sts) ? sts.includes('swimming') : Boolean(sts?.has?.('swimming')))
                        return true;
                }
            }
            return Boolean(doc.baseActor?.statuses?.has?.('swimming'));
        }
        const actor = token.actor ?? doc?.actor;
        if (actor?.statuses?.has?.('swimming'))
            return true;
        if (doc?.statuses?.has?.('swimming'))
            return true;
        if (typeof doc?.hasStatusEffect === 'function' && doc.hasStatusEffect('swimming'))
            return true;
    }
    catch { /* ignore */ }
    return false;
}
function _isLogicalTokenInSwimMode(token) {
    if (!token || isTokenExcludedFromHover(token) || isTokenFalling(token))
        return false;
    if (isRideableRider(token)) {
        const mountDoc = getRideableMountDoc(token);
        if (mountDoc && !isRideableInsideMovementAllowed(mountDoc))
            return false;
    }
    if (_isLogicalTokenInFlyMode(token))
        return false;
    const doc = _asDoc(token);
    const docAction = String(doc?.movementAction ?? doc?._source?.movementAction ?? '').trim();
    if (isSwimActionName(docAction))
        return true;
    if (_hasSwimmingStatus(token))
        return true;
    return false;
}
/**
 * Whether the token is currently in swimming mode (`movementAction === 'swim'` or `swimming` status,
 * outside active flight/falling) and Swimming animations are enabled.
 */
export function isTokenInSwimMode(token) {
    return getTokenMovementSetting('swim') && _isLogicalTokenInSwimMode(token);
}
function _isLogicalFallSegment(token, from, changes, options = {}) {
    if (!changes || (!('x' in changes) && !('y' in changes) && !('elevation' in changes)))
        return false;
    const doc = _asDoc(token);
    if (_isTeleportOperation(options, undefined, doc?.id) || options?.jump === true || options?.fly === true)
        return false;
    const srcElev = Number(doc?._source?.elevation);
    const docElev = Number.isFinite(srcElev) ? srcElev : (Number(doc?.elevation ?? token?.elevation ?? 0) || 0);
    const fromElev = Number.isFinite(Number(from?.elevation)) ? Number(from.elevation) : docElev;
    const toElev = Number.isFinite(Number(changes?.elevation)) ? Number(changes.elevation) : docElev;
    const dElev = toElev - fromElev;
    const x0 = Number(from?.x ?? doc?.x ?? 0);
    const y0 = Number(from?.y ?? doc?.y ?? 0);
    const x1 = Number(changes.x ?? x0);
    const y1 = Number(changes.y ?? y0);
    const distXY = Math.hypot(x1 - x0, y1 - y0);
    if (distXY < 4 && Math.abs(dElev) < 0.05)
        return false;
    const optAct = typeof options?.action === 'string' ? options.action.trim() : '';
    if (options?.fall === true || Number(options?.dnd5e?.fall?.distance) > 0)
        return true;
    if (optAct && !INPUT_METHOD_RE.test(optAct) && isFallActionName(optAct))
        return true;
    return isTokenFalling(token);
}
function _isLogicalFlySegment(token, from, changes, options = {}) {
    if (!changes || (!('x' in changes) && !('y' in changes) && !('elevation' in changes)))
        return false;
    const doc = _asDoc(token);
    if (_isTeleportOperation(options, undefined, doc?.id) || options?.jump === true || options?.fall === true)
        return false;
    if (_isLogicalFallSegment(token, from, changes, options))
        return false;
    const x0 = Number(from?.x ?? doc?.x ?? 0);
    const y0 = Number(from?.y ?? doc?.y ?? 0);
    const x1 = Number(changes.x ?? x0);
    const y1 = Number(changes.y ?? y0);
    const distXY = Math.hypot(x1 - x0, y1 - y0);
    const srcElev = Number(doc?._source?.elevation);
    const docElev = Number.isFinite(srcElev) ? srcElev : (Number(doc?.elevation ?? token?.elevation ?? 0) || 0);
    const fromElev = Number.isFinite(Number(from?.elevation)) ? Number(from.elevation) : docElev;
    const toElev = Number.isFinite(Number(changes?.elevation)) ? Number(changes.elevation) : docElev;
    const dElev = toElev - fromElev;
    if (distXY < 4 && Math.abs(dElev) < 0.05)
        return false;
    // Cheap flight-capability gate FIRST: avoids expensive pixel-perfect surface lookups for grounded non-flying tokens
    let wantsFly = options?.fly === true || (dElev < -0.05 && (token?._ssHoverBlend ?? 0) > 0.05);
    if (!wantsFly) {
        const rawOptAct = typeof options?.action === 'string' ? options.action.trim() : '';
        if (rawOptAct && !INPUT_METHOD_RE.test(rawOptAct)) {
            wantsFly = isFlyActionName(rawOptAct) || (GROUND_DEFAULT_ACTION_RE.test(rawOptAct) && hasActorSheetFlySpeed(token));
        }
        else {
            const docAction = String(doc?.movementAction ?? doc?._source?.movementAction ?? '').trim();
            wantsFly = isFlyActionName(docAction) || ((!docAction || GROUND_DEFAULT_ACTION_RE.test(docAction)) && hasActorSheetFlySpeed(token));
        }
    }
    if (!wantsFly)
        return false;
    const origLvl = from?.level ?? doc?._source?.level ?? doc?.level ?? null;
    const destLvl = changes.level !== undefined ? changes.level : origLvl;
    // Verify clearance above the supporting surface at either endpoint; grounded flyers walk along the surface
    const startSurf = resolveSupportingSurface(token, { x: x0, y: y0, elevation: fromElev, level: origLvl });
    const endSurf = resolveSupportingSurface(token, { x: x1, y: y1, elevation: toElev, level: destLvl });
    const startFloor = startSurf && (startSurf.sourceType !== 'token' || startSurf.isLargePlatform)
        ? Number(startSurf.elevation)
        : (startSurf ? Number(resolveSupportingSurface(token, { x: x0, y: y0, elevation: fromElev, level: origLvl }, null, { ignoreTokens: true })?.elevation ?? -Infinity) : -Infinity);
    const endFloor = endSurf && (endSurf.sourceType !== 'token' || endSurf.isLargePlatform)
        ? Number(endSurf.elevation)
        : (endSurf ? Number(resolveSupportingSurface(token, { x: x1, y: y1, elevation: toElev, level: destLvl }, null, { ignoreTokens: true })?.elevation ?? -Infinity) : -Infinity);
    return (fromElev - startFloor) > 0.05 || (toElev - endFloor) > 0.05;
}
/**
 * Single-pass O(1) movement segment classifier (`fall > jump > fly > burrow > swim > climb > crawl > walk`),
 * replacing the mutually-recursive O(2^k) per-mode segment predicates.
 */
function _classifyMovementSegment(token, from, changes, options = {}) {
    if (!changes || (!('x' in changes) && !('y' in changes) && !('elevation' in changes)))
        return null;
    const doc = _asDoc(token);
    if (_isTeleportOperation(options, undefined, doc?.id))
        return null;
    // Rideable passenger movement: travel smoothly with the mount instead of playing own walk/fly/jump steps
    if (isCarriedByRideableMount(token, options)) {
        const hasXYRide = ('x' in changes) || ('y' in changes);
        const rx0 = Number(from?.x ?? doc?.x ?? 0);
        const ry0 = Number(from?.y ?? doc?.y ?? 0);
        const rx1 = Number(changes.x ?? rx0);
        const ry1 = Number(changes.y ?? ry0);
        const rideDistXY = hasXYRide ? Math.hypot(rx1 - rx0, ry1 - ry0) : 0;
        return rideDistXY >= 4 ? 'ride' : null;
    }
    if (_isLogicalFallSegment(token, from, changes, options))
        return 'fall';
    const hasXY = ('x' in changes) || ('y' in changes);
    const x0 = Number(from?.x ?? doc?.x ?? 0);
    const y0 = Number(from?.y ?? doc?.y ?? 0);
    const x1 = Number(changes.x ?? x0);
    const y1 = Number(changes.y ?? y0);
    const distXY = hasXY ? Math.hypot(x1 - x0, y1 - y0) : 0;
    const hasHoriz = hasXY && distXY >= 4;
    const rawOptAct = typeof options?.action === 'string' ? options.action.trim() : '';
    const explicitAct = (rawOptAct && !INPUT_METHOD_RE.test(rawOptAct)) ? rawOptAct : '';
    const docAct = String(doc?.movementAction ?? doc?._source?.movementAction ?? '').trim();
    // Check jump first (priority over fly, burrow, swim, climb, crawl, walk)
    let flyChecked = false;
    let flyResult = false;
    const checkFly = () => {
        if (!flyChecked) {
            flyChecked = true;
            flyResult = _isLogicalFlySegment(token, from, changes, options);
        }
        return flyResult;
    };
    if (hasHoriz) {
        if (options?.jump === true)
            return 'jump';
        if (options?.jump !== false && options?.fly !== true && options?.fall !== true) {
            const teleportAct = (explicitAct && TELEPORT_ACTION_RE.test(explicitAct)) || (docAct && TELEPORT_ACTION_RE.test(docAct));
            if (!teleportAct) {
                if ((explicitAct && isJumpActionName(explicitAct)) || (!explicitAct && isJumpActionName(docAct))) {
                    return 'jump';
                }
                const activeAct = explicitAct || docAct;
                const blockedForAutoJump = isClimbActionName(activeAct) ||
                    isBurrowActionName(activeAct) ||
                    isSwimActionName(activeAct) ||
                    isCrawlActionName(activeAct) ||
                    isTokenProne(token) ||
                    isTokenInLevelChangeRegion(token);
                if (!blockedForAutoJump && ('elevation' in changes)) {
                    const origLvl = from?.level ?? doc?._source?.level ?? doc?.level ?? null;
                    const destLvl = changes.level !== undefined ? changes.level : origLvl;
                    if (changes.level === undefined || destLvl === origLvl) {
                        const srcElev = Number(doc?._source?.elevation);
                        const docElev = Number.isFinite(srcElev) ? srcElev : (Number(doc?.elevation ?? token?.elevation ?? 0) || 0);
                        const fromElev = Number.isFinite(Number(from?.elevation)) ? Number(from.elevation) : docElev;
                        const toElev = Number(changes.elevation);
                        if (Number.isFinite(toElev) &&
                            (toElev - fromElev) > 0.05 &&
                            !isTokenFalling(token) &&
                            !isTokenInLevelChangeRegion(token, { x: x1, y: y1, elevation: toElev, level: destLvl }) &&
                            !checkFly() &&
                            _isSupportedAtElevation(token, fromElev, x0, y0, origLvl) &&
                            !_isSupportedAtElevation(token, toElev, x1, y1, destLvl)) {
                            return 'jump';
                        }
                    }
                }
            }
        }
    }
    if (checkFly())
        return 'fly';
    if (!hasHoriz)
        return null;
    // Reject teleport / fall actions for remaining ground-stride modes
    if (explicitAct) {
        if (TELEPORT_ACTION_RE.test(explicitAct) || isFallActionName(explicitAct))
            return null;
        try {
            if (globalThis.CONFIG?.Token?.movement?.actions?.[explicitAct]?.teleport)
                return null;
        }
        catch { /* ignore */ }
    }
    if (docAct && TELEPORT_ACTION_RE.test(docAct))
        return null;
    if (options?.jump === true || options?.fly === true || options?.fall === true)
        return null;
    const optBurrow = options?.burrow === true;
    const optSwim = options?.swim === true;
    const optClimb = options?.climb === true;
    const optCrawl = options?.crawl === true;
    if (options?.burrow !== false && !optSwim && !optClimb && !optCrawl) {
        if (optBurrow || (explicitAct ? isBurrowActionName(explicitAct) : isBurrowActionName(docAct))) {
            return 'burrow';
        }
    }
    if (options?.swim !== false && !optBurrow && !optClimb && !optCrawl) {
        if (optSwim || (explicitAct ? isSwimActionName(explicitAct) : isSwimActionName(docAct)) || (!explicitAct && _hasSwimmingStatus(token))) {
            return 'swim';
        }
    }
    if (options?.climb !== false && !optBurrow && !optSwim && !optCrawl) {
        if (optClimb || (explicitAct ? isClimbActionName(explicitAct) : isClimbActionName(docAct))) {
            return 'climb';
        }
    }
    if (options?.crawl !== false && !optBurrow && !optSwim && !optClimb) {
        if (optCrawl || (explicitAct ? isCrawlActionName(explicitAct) : isCrawlActionName(docAct)) || isTokenProne(token)) {
            return 'crawl';
        }
    }
    if (options?.walk !== false && !optBurrow && !optSwim && !optClimb && !optCrawl) {
        return 'walk';
    }
    return null;
}
/** Determine whether a `Token#animate` movement segment represents a rapid fall (`Falling` / `action: 'fall'`). */
export function isFallAnimationSegment(token, from, changes, options = {}) {
    return getTokenMovementSetting('fall') && _classifyMovementSegment(token, from, changes, options) === 'fall';
}
/** Determine whether a `Token#animate` movement segment represents a jump. */
export function isJumpAnimationSegment(token, from, changes, options = {}) {
    return getTokenMovementSetting('jump') && _classifyMovementSegment(token, from, changes, options) === 'jump';
}
/** Determine whether a `Token#animate` movement segment represents flight (`fly` / `hover`). */
export function isFlyAnimationSegment(token, from, changes, options = {}) {
    return getTokenMovementSetting('fly') && _classifyMovementSegment(token, from, changes, options) === 'fly';
}
/** Determine whether a `Token#animate` movement segment represents underground burrowing (`burrow`). */
export function isBurrowAnimationSegment(token, from, changes, options = {}) {
    return getTokenMovementSetting('burrow') && _classifyMovementSegment(token, from, changes, options) === 'burrow';
}
/** Determine whether a `Token#animate` movement segment represents hand-over-hand climbing (`climb`). */
export function isClimbAnimationSegment(token, from, changes, options = {}) {
    return getTokenMovementSetting('climb') && _classifyMovementSegment(token, from, changes, options) === 'climb';
}
/** Determine whether a `Token#animate` movement segment represents swimming (`swim` movement action or `swimming` status). */
export function isSwimAnimationSegment(token, from, changes, options = {}) {
    return getTokenMovementSetting('swim') && _classifyMovementSegment(token, from, changes, options) === 'swim';
}
/** Determine whether a `Token#animate` movement segment represents crawling (`crawl` movement action or `prone` condition). */
export function isCrawlAnimationSegment(token, from, changes, options = {}) {
    return getTokenMovementSetting('crawl') && _classifyMovementSegment(token, from, changes, options) === 'crawl';
}
/** Determine whether a `Token#animate` movement segment represents grounded walking (`walk` / surface stride). */
export function isWalkAnimationSegment(token, from, changes, options = {}) {
    return getTokenMovementSetting('walk') && _classifyMovementSegment(token, from, changes, options) === 'walk';
}
/* --------------------- Sheet-Driven Speed & Duration Scaling --------------------- */
/**
 * Standard D&D 5e reference creature speed (`30` ft, or `6` five-foot grid cells),
 * bounded by `[MIN_ACTOR_SPEED_FT, MAX_ACTOR_SPEED_FT]` (`10 ft` .. `60 ft`).
 */
export const REFERENCE_ACTOR_SPEED_FT = 30;
export const REFERENCE_ACTOR_SPEED_CELLS = 6;
export const MIN_ACTOR_SPEED_FT = 10;
export const MAX_ACTOR_SPEED_FT = 60;
const _movementSpeedConfig = {
    /** Exponent controlling how strongly sheet movement speed scales animation speed (`0` = uniform, `1` = linear). */
    sheetSpeedInfluence: 0.65
};
/**
 * Extract the token's movement speed from its actor sheet (`actor.system.attributes.movement`)
 * for the active movement mode (`walk`, `fly`, `swim`, `climb`, `burrow`, `crawl`),
 * clamped to `[10 ft .. 60 ft]` and converted to grid cells per round (where `30 ft` equals `6 cells`).
 */
export function getActorSheetMovementCells(token, actionOverride) {
    const rawAct = String(actionOverride ?? token?.document?.movementAction ?? token?.document?._source?.movementAction ?? 'walk')
        .trim()
        .toLowerCase();
    // Out of combat: use uniform 30 ft reference speed (crawling / prone moves at half reference speed).
    // In active combat: scale from the actor sheet's movement speeds (`actor.system.attributes.movement`).
    if (!isTokenInActiveCombat(token)) {
        const isCrawlOutOfCombat = isCrawlActionName(rawAct)
            || (!isFlyActionName(rawAct) && !isJumpActionName(rawAct) && !isSwimActionName(rawAct) && !isClimbActionName(rawAct) && !isBurrowActionName(rawAct) && isTokenProne(token));
        return isCrawlOutOfCombat ? (REFERENCE_ACTOR_SPEED_CELLS * 0.5) : REFERENCE_ACTOR_SPEED_CELLS;
    }
    const mov = _getTokenActorSafe(token, { allowBaseFallback: true })?.system?.attributes?.movement;
    if (!mov) {
        if (isBurrowActionName(rawAct))
            return REFERENCE_ACTOR_SPEED_CELLS * 0.55;
        if (isClimbActionName(rawAct))
            return REFERENCE_ACTOR_SPEED_CELLS * 0.6;
        if (isSwimActionName(rawAct) || (!isFlyActionName(rawAct) && !isJumpActionName(rawAct) && !isCrawlActionName(rawAct) && _hasSwimmingStatus(token))) {
            return REFERENCE_ACTOR_SPEED_CELLS * 0.75;
        }
        const isCrawlNoMov = isCrawlActionName(rawAct) || (!isFlyActionName(rawAct) && !isJumpActionName(rawAct) && isTokenProne(token));
        return isCrawlNoMov ? (REFERENCE_ACTOR_SPEED_CELLS * 0.5) : REFERENCE_ACTOR_SPEED_CELLS;
    }
    const speeds = mov.speeds ?? mov;
    let rawSpeed = 0;
    const srcElev = Number(token?.document?._source?.elevation);
    const docElev = Number(token?.document?.elevation ?? token?.elevation ?? 0);
    const curElev = Number.isFinite(srcElev) ? srcElev : (Number.isFinite(docElev) ? docElev : 0);
    const floorElev = getTokenSupportElevation(token, curElev, { forFlySuppression: true });
    const effectiveFly = FLY_ACTION_RE.test(rawAct)
        ? (curElev > floorElev + 0.05)
        : (curElev > floorElev + 0.05 && (!rawAct || GROUND_DEFAULT_ACTION_RE.test(rawAct)) && hasActorSheetFlySpeed(token));
    const effectiveBurrow = !effectiveFly && isBurrowActionName(rawAct);
    const effectiveSwim = !effectiveFly && !effectiveBurrow && (isSwimActionName(rawAct) || (!isJumpActionName(rawAct) && !isClimbActionName(rawAct) && !isCrawlActionName(rawAct) && _hasSwimmingStatus(token)));
    const effectiveClimb = !effectiveFly && !effectiveBurrow && !effectiveSwim && isClimbActionName(rawAct);
    const effectiveCrawl = !effectiveFly && !effectiveBurrow && !effectiveSwim && !effectiveClimb && (isCrawlActionName(rawAct) || (!isJumpActionName(rawAct) && isTokenProne(token)));
    if (effectiveFly) {
        rawSpeed = Number(speeds.fly ?? mov.fly) || Number(speeds.walk ?? mov.walk) || Number(mov.max) || Number(mov.speed) || 0;
    }
    else if (effectiveBurrow) {
        rawSpeed = Number(speeds.burrow ?? mov.burrow) || ((Number(speeds.walk ?? mov.walk) || Number(mov.speed) || Number(mov.max) || 0) * 0.5);
    }
    else if (effectiveSwim) {
        rawSpeed = Number(speeds.swim ?? mov.swim) || ((Number(speeds.walk ?? mov.walk) || Number(mov.speed) || Number(mov.max) || 0) * 0.5);
    }
    else if (effectiveClimb) {
        rawSpeed = Number(speeds.climb ?? mov.climb) || ((Number(speeds.walk ?? mov.walk) || Number(mov.speed) || Number(mov.max) || 0) * 0.5);
    }
    else if (effectiveCrawl) {
        rawSpeed = ((Number(speeds.walk ?? mov.walk) || Number(mov.speed) || Number(mov.max) || 0) * 0.5);
    }
    else {
        rawSpeed = Number(speeds.walk ?? mov.walk) || Number(mov.speed) || Number(mov.max) || 0;
    }
    if (!(rawSpeed > 0)) {
        if (effectiveBurrow)
            return REFERENCE_ACTOR_SPEED_CELLS * 0.55;
        if (effectiveClimb)
            return REFERENCE_ACTOR_SPEED_CELLS * 0.6;
        if (effectiveSwim)
            return REFERENCE_ACTOR_SPEED_CELLS * 0.75;
        return effectiveCrawl ? (REFERENCE_ACTOR_SPEED_CELLS * 0.5) : REFERENCE_ACTOR_SPEED_CELLS;
    }
    const sceneDist = Number(globalThis.canvas?.scene?.grid?.distance ?? globalThis.canvas?.dimensions?.distance) || 5;
    const sceneUnits = String(globalThis.canvas?.scene?.grid?.units ?? '').trim().toLowerCase();
    const isTacticalFeet = sceneDist > 0 && sceneDist <= 10 && (_isFeetUnit(sceneUnits) || (!sceneUnits && sceneDist >= 3));
    const isTacticalMeters = sceneDist > 0 && sceneDist <= 3 && _isMeterUnit(sceneUnits);
    // On large-scale / non-tactical scenes (`1 mil`, `1 mi`, `km`, `50 ft`, hex world maps, etc.),
    // disable sheet-speed scaling so tokens move at the uniform reference pace (`1.0x`).
    if (!isTacticalFeet && !isTacticalMeters) {
        return REFERENCE_ACTOR_SPEED_CELLS;
    }
    const actorUnits = String(mov.units ?? '').trim().toLowerCase();
    // Normalize actor sheet speed to feet first; if mov.units is unset, inherit the tactical scene's unit type.
    const effectiveActorUnits = actorUnits || (isTacticalMeters ? 'm' : 'ft');
    const rawSpeedFt = _isMeterUnit(effectiveActorUnits) ? rawSpeed * (5 / 1.5) : rawSpeed;
    const clampedSpeedFt = Math.max(MIN_ACTOR_SPEED_FT, Math.min(MAX_ACTOR_SPEED_FT, rawSpeedFt));
    const sceneDistFt = isTacticalMeters ? sceneDist * (5 / 1.5) : sceneDist;
    const cellsPerRound = clampedSpeedFt / sceneDistFt;
    return Math.max(1, Math.min(24, cellsPerRound));
}
/**
 * Compute the token's relative animation speed factor (`speedFactor`) from its actor sheet:
 *  - returns `1.0` for a standard `30 ft` (`6 cells`) character;
 *  - returns `~1.38..1.57` for fast creatures (`50..60 ft`, capped at `60 ft`);
 *  - returns `~0.49..0.77` for slow creatures (`10..20 ft`, floored at `10 ft`);
 *  - the `sheetSpeedInfluence = 0.65` exponent keeps animations readable across the `[10 ft .. 60 ft]` range.
 */
export function resolveTokenSpeedFactor(token, actionOverride) {
    if (!token)
        return 1.0;
    // When carried by a Rideable mount, match the root mount's movement speed factor.
    if (isCarriedByRideableMount(token)) {
        const rootMount = getRideableRootMountObject(token);
        if (rootMount && rootMount !== token) {
            const mountAct = String(rootMount.document?.movementAction ?? rootMount.document?._source?.movementAction ?? 'walk')
                .trim()
                .toLowerCase();
            return resolveTokenSpeedFactor(rootMount, mountAct);
        }
    }
    const actorCells = getActorSheetMovementCells(token, actionOverride);
    const minRatio = MIN_ACTOR_SPEED_FT / REFERENCE_ACTOR_SPEED_FT;
    const maxRatio = MAX_ACTOR_SPEED_FT / REFERENCE_ACTOR_SPEED_FT;
    const ratio = Math.max(minRatio, Math.min(maxRatio, actorCells / REFERENCE_ACTOR_SPEED_CELLS));
    const sheetFactor = Math.pow(ratio, _movementSpeedConfig.sheetSpeedInfluence);
    return Math.max(0.25, Math.min(4.0, sheetFactor));
}
/**
 * Compute token movement animation speed (in grid cells per second) for `Token#_getAnimationMovementSpeed`:
 * replaces Foundry's fixed `CONFIG.Token.movement.defaultSpeed = 6` constant with a controlled speed
 * scaled from the character's sheet movement speed.
 */
export function computeTokenAnimationSpeed(token, options = {}) {
    if (Number.isFinite(Number(options?.movementSpeed)) && Number(options.movementSpeed) > 0) {
        return Number(options.movementSpeed);
    }
    const act = typeof options?.action === 'string' ? options.action : undefined;
    const factor = resolveTokenSpeedFactor(token, act);
    return Math.max(0.6, Math.min(14, (1000 / 310) * factor));
}
/**
 * Compute jump animation duration (ms) from `distPx`, `gridSize`, and token speed:
 *  - fixed takeoff-crouch and landing-settle phases (`160 ms`) + strictly constant airborne cruise speed (`~195 ms` per cell at 30 ft),
 *    keeping mid-air travel speed consistent across any jump distance;
 *  - scaled by the character's movement speed (`token` / `speedFactor`) and the global speed multiplier.
 */
export function computeJumpDurationMs(distPx, gridSize = 100, explicitDuration, { token = null, speedFactor } = {}) {
    if (Number.isFinite(explicitDuration) && explicitDuration >= 0)
        return explicitDuration;
    const g = Math.max(20, Number(gridSize) || 100);
    const dist = Math.max(0, Number(distPx) || 0);
    if (dist < 4)
        return 0;
    const cells = dist / g;
    const factor = Number.isFinite(Number(speedFactor)) && Number(speedFactor) > 0
        ? Number(speedFactor)
        : resolveTokenSpeedFactor(token, 'jump');
    const ms = (160 + cells * 195) / factor;
    return Math.max(120, Math.min(30000, Math.round(ms)));
}
/**
 * Compute flight animation duration (ms) from `distPx`, `gridSize`, and actor-sheet fly speed:
 *  - strictly linear in distance (`320 ms` per cell at the 30-ft reference):
 *    pixel/cell velocity per second stays completely constant regardless of distance (1, 5, or 20 cells)
 *    and matches identically between mouse drag and WASD movement.
 */
export function computeFlyDurationMs(distPx, gridSize = 100, explicitDuration, { token = null, speedFactor } = {}) {
    if (Number.isFinite(explicitDuration) && explicitDuration >= 0)
        return explicitDuration;
    const g = Math.max(20, Number(gridSize) || 100);
    const dist = Math.max(0, Number(distPx) || 0);
    if (dist < 4)
        return 0;
    const cells = dist / g;
    const factor = Number.isFinite(Number(speedFactor)) && Number(speedFactor) > 0
        ? Number(speedFactor)
        : resolveTokenSpeedFactor(token, 'fly');
    const ms = (cells * 320) / factor;
    return Math.max(40, Math.min(60000, Math.round(ms)));
}
/**
 * Compute grounded walk animation duration (`walk`, ms) from `distPx`, `gridSize`,
 * and actor-sheet walk speed (`actor.system.attributes.movement`):
 *  - strictly linear in distance (`310 ms` per cell at the 30-ft reference):
 *    pixel/cell velocity per second stays completely constant regardless of distance (1, 5, or 20 cells)
 *    and matches identically between mouse drag and WASD movement.
 */
export function computeWalkDurationMs(distPx, gridSize = 100, explicitDuration, { token = null, action = 'walk', speedFactor } = {}) {
    if (Number.isFinite(explicitDuration) && explicitDuration >= 0)
        return explicitDuration;
    const g = Math.max(20, Number(gridSize) || 100);
    const dist = Math.max(0, Number(distPx) || 0);
    if (dist < 4)
        return 0;
    const cells = dist / g;
    const factor = Number.isFinite(Number(speedFactor)) && Number(speedFactor) > 0
        ? Number(speedFactor)
        : resolveTokenSpeedFactor(token, action);
    const ms = (cells * 310) / factor;
    return Math.max(40, Math.min(60000, Math.round(ms)));
}
/**
 * Compute crawling animation duration (`crawl` / `prone`, ms) from `distPx`, `gridSize`,
 * and halved actor-sheet walk speed (`actor.system.attributes.movement`):
 *  - strictly linear in distance (`~526 ms` per cell for a 30-ft reference creature):
 *    deliberate, grounded haul pace (~1.7x slower than walking) identical across mouse drag and WASD.
 */
export function computeCrawlDurationMs(distPx, gridSize = 100, explicitDuration, { token = null, speedFactor } = {}) {
    if (Number.isFinite(explicitDuration) && explicitDuration >= 0)
        return explicitDuration;
    const g = Math.max(20, Number(gridSize) || 100);
    const dist = Math.max(0, Number(distPx) || 0);
    if (dist < 4)
        return 0;
    const cells = dist / g;
    const factor = Number.isFinite(Number(speedFactor)) && Number(speedFactor) > 0
        ? Number(speedFactor)
        : resolveTokenSpeedFactor(token, 'crawl');
    const ms = (cells * 335) / factor;
    return Math.max(60, Math.min(60000, Math.round(ms)));
}
/**
 * Compute swimming animation duration (`swim`, ms) from `distPx`, `gridSize`,
 * and actor-sheet swim speed (`speeds.swim`, or halved `walk` for non-swimmers):
 *  - strictly linear in distance (`350 ms` per cell for a 30-ft swimmer, `~549 ms` for a 30-ft walker without a swim speed).
 */
export function computeSwimDurationMs(distPx, gridSize = 100, explicitDuration, { token = null, speedFactor } = {}) {
    if (Number.isFinite(explicitDuration) && explicitDuration >= 0)
        return explicitDuration;
    const g = Math.max(20, Number(gridSize) || 100);
    const dist = Math.max(0, Number(distPx) || 0);
    if (dist < 4)
        return 0;
    const cells = dist / g;
    const factor = Number.isFinite(Number(speedFactor)) && Number(speedFactor) > 0
        ? Number(speedFactor)
        : resolveTokenSpeedFactor(token, 'swim');
    const ms = (cells * 350) / factor;
    return Math.max(50, Math.min(60000, Math.round(ms)));
}
/**
 * Compute climbing animation duration (`climb`, ms) from `distPx`, `gridSize`,
 * and actor-sheet climb speed (`speeds.climb`, or halved `walk` for non-climbers):
 *  - strictly linear in distance (`345 ms` per cell for a 30-ft climber, `~541 ms` without a climb speed).
 */
export function computeClimbDurationMs(distPx, gridSize = 100, explicitDuration, { token = null, speedFactor } = {}) {
    if (Number.isFinite(explicitDuration) && explicitDuration >= 0)
        return explicitDuration;
    const g = Math.max(20, Number(gridSize) || 100);
    const dist = Math.max(0, Number(distPx) || 0);
    if (dist < 4)
        return 0;
    const cells = dist / g;
    const factor = Number.isFinite(Number(speedFactor)) && Number(speedFactor) > 0
        ? Number(speedFactor)
        : resolveTokenSpeedFactor(token, 'climb');
    const ms = (cells * 345) / factor;
    return Math.max(55, Math.min(60000, Math.round(ms)));
}
/**
 * Compute burrowing animation duration (`burrow`, ms) from `distPx`, `gridSize`,
 * and actor-sheet burrow speed (`speeds.burrow`, or halved `walk`):
 *  - strictly linear in distance (`360 ms` per cell for a 30-ft burrower, `~565 ms` without a burrow speed).
 */
export function computeBurrowDurationMs(distPx, gridSize = 100, explicitDuration, { token = null, speedFactor } = {}) {
    if (Number.isFinite(explicitDuration) && explicitDuration >= 0)
        return explicitDuration;
    const g = Math.max(20, Number(gridSize) || 100);
    const dist = Math.max(0, Number(distPx) || 0);
    if (dist < 4)
        return 0;
    const cells = dist / g;
    const factor = Number.isFinite(Number(speedFactor)) && Number(speedFactor) > 0
        ? Number(speedFactor)
        : resolveTokenSpeedFactor(token, 'burrow');
    const ms = (cells * 360) / factor;
    return Math.max(60, Math.min(60000, Math.round(ms)));
}
/**
 * Compute fall-and-impact animation duration (`Falling`, ms) from `dropElevation`
 * (in scene elevation units, typically feet) and `gridDistance` (typically 5 ft):
 *  - gravitational free-fall time scales with the square root of drop height ($\sqrt{h}$) + a heavy ground-impact and elastic settle phase (`~340 ms`);
 *  - takes `~580 ms` from 10 ft (`2 cells`), `~720 ms` from 30 ft (`6 cells`), `~860 ms` from 60 ft (`12 cells`), and `~1050 ms` from 120 ft.
 */
export function computeFallDurationMs(dropElevation = 30, gridDistance = 5, explicitDuration, { landingRoll = false } = {}) {
    if (Number.isFinite(explicitDuration) && explicitDuration >= 0)
        return explicitDuration;
    const gDist = Math.max(0.5, Number(gridDistance) || 5);
    const drop = Math.max(gDist, Math.abs(Number(dropElevation) || 0));
    const cells = Math.max(1, drop / gDist);
    const freeFallMs = 210 + Math.sqrt(cells) * 145;
    const impactSettleMs = landingRoll ? 660 : 340;
    return Math.max(480, Math.min(2400, Math.round(freeFallMs + impactSettleMs)));
}
/**
 * Fraction of `computeFallDurationMs` at which ground contact occurs:
 *  - standard fall: fixed `FALL_IMPACT_T` (`0.56`);
 *  - parkour landing roll: dynamic `freeFallMs / totalMs` (`~0.35` at 5 ft, `~0.46` at 30 ft)
 *    so free-fall stays brisk and heavy, followed by a clear touchdown (~145 ms) and a clean ~515 ms roll.
 */
export function computeFallImpactT(dropElevation = 30, gridDistance = 5, { landingRoll = false } = {}) {
    if (!landingRoll)
        return FALL_IMPACT_T;
    const gDist = Math.max(0.5, Number(gridDistance) || 5);
    const drop = Math.max(gDist, Math.abs(Number(dropElevation) || 0));
    const cells = Math.max(1, drop / gDist);
    const freeFallMs = 210 + Math.sqrt(cells) * 145;
    const totalMs = Math.max(480, Math.min(2400, Math.round(freeFallMs + 660)));
    return Math.max(0.28, Math.min(0.54, freeFallMs / totalMs));
}
/**
 * Compute in-place vertical upward jump duration (`_ssAirJump`, ms) when gaining elevation into mid-air:
 *  - from solid support (`startedGrounded = true`): crouch phase (~85 ms) + ballistic ascent + apex hang-time (~535 ms at +5 ft, ~595 ms at +10 ft);
 *  - mid-air boost (`startedGrounded = false`): brisk upward hop (~445 ms at +5 ft).
 */
export function computeAirJumpDurationMs(riseElevation = 5, gridDistance = 5, explicitDuration, { token = null, startedGrounded = true } = {}) {
    if (Number.isFinite(explicitDuration) && explicitDuration >= 0)
        return explicitDuration;
    const gDist = Math.max(0.5, Number(gridDistance) || 5);
    const rise = Math.max(gDist, Math.abs(Number(riseElevation) || 0));
    const cells = Math.max(1, rise / gDist);
    const factor = Math.max(0.5, Math.min(2.0, resolveTokenSpeedFactor(token, 'jump')));
    const baseMs = startedGrounded ? 390 : 300;
    const climbMs = Math.sqrt(cells) * 145;
    return Math.max(360, Math.min(1400, Math.round((baseMs + climbMs) / Math.pow(factor, 0.35))));
}
const MOVE_DIRECTIONS = ['up', 'down', 'left', 'right'];
const _rawHeldMoveCodes = new Set();
let _keyboardListenersInstalled = false;
let _lastMoveKeyReleaseMs = 0;
let _wasdRepeatTimer = null;
let _wasdFirstStepTimer = null;
let _lastWasdDispatchMs = 0;
let _wasdMoveManyInFlight = false;
let _wasdRecentMoveRttMs = 0;
let _wasdLastMoveRttAtMs = 0;
let _wasdPendingTapDirs = null;
let _coreMoveKeybindsPatched = false;
const DEFAULT_MOVE_KEY_CODES = new Set([
    'KeyW', 'KeyA', 'KeyS', 'KeyD',
    'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
    'Numpad1', 'Numpad2', 'Numpad3', 'Numpad4', 'Numpad6', 'Numpad7', 'Numpad8', 'Numpad9'
]);
const DEFAULT_CODE_TO_DIRS = {
    KeyW: ['up'],
    KeyA: ['left'],
    KeyS: ['down'],
    KeyD: ['right']
};
const MOVE_ACTION_MAP = [
    ['core.moveUp', ['up']],
    ['core.moveDown', ['down']],
    ['core.moveLeft', ['left']],
    ['core.moveRight', ['right']],
    ['core.moveUpLeft', ['up', 'left']],
    ['core.moveUpRight', ['up', 'right']],
    ['core.moveDownLeft', ['down', 'left']],
    ['core.moveDownRight', ['down', 'right']],
    ['core.movementUp', ['up']],
    ['core.movementDown', ['down']],
    ['core.movementLeft', ['left']],
    ['core.movementRight', ['right']]
];
const _moveKeyDirCache = new Map();
let _moveKeyDirCacheAt = 0;
let _moveKeyDirCacheBindingsRef = null;
const MOVE_KEY_CACHE_TTL_MS = 2000;
function _getConfiguredDirsForCode(code) {
    if (!code)
        return [];
    const kb = globalThis.game?.keybindings;
    const bindings = kb?.bindings ?? null;
    const now = nowWallMs();
    if (bindings !== _moveKeyDirCacheBindingsRef || (now - _moveKeyDirCacheAt) > MOVE_KEY_CACHE_TTL_MS) {
        _moveKeyDirCache.clear();
        _moveKeyDirCacheBindingsRef = bindings;
        _moveKeyDirCacheAt = now;
    }
    const cached = _moveKeyDirCache.get(code);
    if (cached !== undefined)
        return cached;
    const dirs = [];
    try {
        const actions = kb?.actions;
        for (let i = 0; i < MOVE_ACTION_MAP.length; i++) {
            const [id, mapped] = MOVE_ACTION_MAP[i];
            const list = bindings?.get?.(id) ?? actions?.get?.(id)?.editable;
            if (Array.isArray(list) && list.some((b) => b?.key === code)) {
                for (let j = 0; j < mapped.length; j++) {
                    const d = mapped[j];
                    if (!dirs.includes(d))
                        dirs.push(d);
                }
            }
        }
    }
    catch { /* ignore */ }
    const result = (dirs.length === 0 && DEFAULT_CODE_TO_DIRS[code]) ? DEFAULT_CODE_TO_DIRS[code] : dirs;
    _moveKeyDirCache.set(code, result);
    return result;
}
function _isConfiguredMoveKeyCode(code) {
    if (!code)
        return false;
    if (_getConfiguredDirsForCode(code).length > 0)
        return true;
    if (DEFAULT_MOVE_KEY_CODES.has(code))
        return true;
    return false;
}
/* --------------------- Responsive WASD Input Pump --------------------- */
/**
 * Compute the current movement direction vector `(dx, dy)` from physically held WASD keys and `game.keyboard.moveKeys`.
 */
export function getActiveMoveDirectionVector() {
    const activeDirs = new Set();
    try {
        const moveKeys = globalThis.game?.keyboard?.moveKeys;
        if (moveKeys && typeof moveKeys.size === 'number') {
            for (const dir of MOVE_DIRECTIONS) {
                if (moveKeys.has(dir))
                    activeDirs.add(dir);
            }
        }
    }
    catch { /* ignore */ }
    for (const code of _rawHeldMoveCodes) {
        for (const d of _getConfiguredDirsForCode(code))
            activeDirs.add(d);
    }
    let dx = 0;
    let dy = 0;
    if (activeDirs.has('left'))
        dx -= 1;
    if (activeDirs.has('right'))
        dx += 1;
    if (activeDirs.has('up'))
        dy -= 1;
    if (activeDirs.has('down'))
        dy += 1;
    return { dx, dy };
}
function _stopWasdRepeatPump() {
    if (_wasdRepeatTimer !== null) {
        clearInterval(_wasdRepeatTimer);
        _wasdRepeatTimer = null;
    }
    if (_wasdFirstStepTimer !== null) {
        clearTimeout(_wasdFirstStepTimer);
        _wasdFirstStepTimer = null;
    }
    _wasdPendingTapDirs = null;
}
function _hasActiveRegionFloorTransition(region) {
    const behaviors = region?.behaviors;
    if (!behaviors)
        return false;
    for (const behavior of behaviors) {
        if (behavior?.disabled)
            continue;
        const t = behavior?.type;
        if (t === 'teleportToken' || t === 'changeLevel')
            return true;
    }
    return false;
}
function _isTokenBlockedByRegionTransition(tok) {
    if (!tok)
        return false;
    try {
        const doc = _asDoc(tok);
        if (doc?.movement?.state === 'paused')
            return true;
        if (doc?.movement?.method === 'api' && (tok._ssActiveMoveAnim || tok.movementAnimationPromise)) {
            return true;
        }
        const now = nowWallMs();
        const lockUntil = Number(tok._ssRegionTransitionUntil) || 0;
        if (lockUntil > 0) {
            if (tok._ssActiveMoveAnim || tok.movementAnimationPromise || now < lockUntil)
                return true;
            tok._ssRegionTransitionUntil = 0;
        }
        const regions = doc?.regions;
        const instances = globalThis.foundry?.applications?.instances;
        if (regions && instances && typeof instances.has === 'function' && doc?.id) {
            for (const region of regions) {
                const behaviors = region?.behaviors;
                if (!behaviors)
                    continue;
                for (const behavior of behaviors) {
                    if (behavior?.disabled)
                        continue;
                    if (behavior?.type !== 'teleportToken' && behavior?.type !== 'changeLevel')
                        continue;
                    if (behavior.uuid && instances.has(`dialog-${behavior.uuid}-${doc.id}`)) {
                        return true;
                    }
                }
            }
        }
    }
    catch { /* ignore */ }
    return false;
}
/**
 * Compute adaptive segment progress threshold `readyU` at which the next held-WASD step
 * should be dispatched so it arrives and chains into `context.chain` right before `u = 1`
 * without inter-cell pauses (accounting for real server `moveMany` RTT, network latency, and token speed).
 */
function _getWasdReadyThresholdU(durMs) {
    const dur = Math.max(80, Number(durMs) || 310);
    const avgLatency = Math.max(0, Number(globalThis.game?.time?.averageLatency) || 0);
    const netRttMs = avgLatency * 2;
    const now = nowWallMs();
    if (_wasdRecentMoveRttMs > 0 && (now - _wasdLastMoveRttAtMs) > 10000) {
        _wasdRecentMoveRttMs = 0;
    }
    const effectiveRtt = Math.max(netRttMs, _wasdRecentMoveRttMs);
    const leadMs = Math.max(95, Math.min(dur * 0.85, effectiveRtt + 55));
    return Math.max(0.15, Math.min(0.75, 1 - leadMs / dur));
}
/**
 * Check whether a token is ready to accept the next WASD step:
 *  - for an explicit single tap (`isExplicitTap = true`), allow chaining/redirecting much earlier (`u >= 0.35`)
 *    so rapid key taps are never dropped;
 *  - for held-key auto-repeat (`isExplicitTap = false`), wait until no next step is already queued in `context.chain`
 *    and feed the next step at `u >= _getWasdReadyThresholdU(dur)` so it chains seamlessly at `u = 1`
 *    without pauses or queued overshoot after key release.
 */
function _isTokenReadyForNextWasdStep(tok, isExplicitTap = false) {
    if (!tok)
        return false;
    // When controlling a Rideable rider that pilots / moves its mount, gate WASD chaining on the mount's active animation.
    if (isRideableRider(tok)) {
        const rootMount = getRideableRootMountObject(tok);
        if (rootMount && rootMount !== tok && rootMount._ssActiveMoveAnim) {
            return _isTokenReadyForNextWasdStep(rootMount, isExplicitTap);
        }
    }
    if (_isTokenBlockedByRegionTransition(tok))
        return false;
    if (!isExplicitTap) {
        if (tok._preventKeyboardMovement)
            return false;
        if (tok._ssMoveHasChain)
            return false;
        if (tok._ssFallPlunge) {
            const pDur = Math.max(120, Number(tok._ssFallPlunge.durationMs) || 700);
            if (((Number(tok._ssFallPlunge.elapsed) || 0) / pDur) < 0.85)
                return false;
        }
        if (tok._ssAirJump) {
            const jDur = Math.max(120, Number(tok._ssAirJump.durationMs) || 535);
            if (((Number(tok._ssAirJump.elapsed) || 0) / jDur) < AIR_JUMP_APEX_T)
                return false;
        }
    }
    const hasTrackU = tok._ssMoveTrackU !== undefined && tok._ssMoveTrackU !== null;
    if (!tok._ssActiveMoveAnim && !hasTrackU)
        return true;
    const u = hasTrackU ? Number(tok._ssMoveTrackU) : Number(tok._ssJumpState?.u ?? 1);
    if (isExplicitTap)
        return u >= 0.35;
    const dur = Number(tok._ssMoveAnimDurMs) || 310;
    return u >= _getWasdReadyThresholdU(dur);
}
/**
 * Dispatch a single movement step for controlled tokens along the currently held WASD direction vector.
 */
function _dispatchWasdStepNow(explicitDirs, isExplicitTap = false) {
    if (_wasdMoveManyInFlight) {
        // Never fire overlapping moveMany calls before server ack updates doc.x/y (avoids Foundry v14
        // "does not match the origin" rejection); queue explicit taps to flush immediately on completion.
        if (isExplicitTap) {
            _wasdPendingTapDirs = Array.isArray(explicitDirs) && explicitDirs.length ? [...explicitDirs] : [];
        }
        return false;
    }
    try {
        const g = globalThis.game;
        const c = globalThis.canvas;
        if (!c?.ready || g?.keyboard?.hasFocus)
            return false;
        const layer = c.activeLayer;
        if (!layer || !layer.options?.keyboardMovableObjects || typeof layer.moveMany !== 'function')
            return false;
        if (c.controls?.ruler?.active || layer._draggedToken)
            return false;
        let { dx, dy } = getActiveMoveDirectionVector();
        if (!dx && !dy && Array.isArray(explicitDirs) && explicitDirs.length > 0) {
            if (explicitDirs.includes('left'))
                dx -= 1;
            if (explicitDirs.includes('right'))
                dx += 1;
            if (explicitDirs.includes('up'))
                dy -= 1;
            if (explicitDirs.includes('down'))
                dy += 1;
        }
        if (!dx && !dy)
            return false;
        const controlled = Array.isArray(layer.controlled) ? layer.controlled : [];
        if (!controlled.length)
            return false;
        const readyCheck = isExplicitTap
            ? controlled.some((t) => _isTokenReadyForNextWasdStep(t, true))
            : controlled.every((t) => _isTokenReadyForNextWasdStep(t, false));
        if (!readyCheck)
            return false;
        const now = nowWallMs();
        const grid = c?.dimensions?.size ?? c?.grid?.size ?? 100;
        const stepDist = (dx && dy) ? grid * Math.SQRT2 : grid;
        let stepDur = 0;
        for (const tok of controlled) {
            const tokAction = String(tok?.document?.movementAction ?? tok?.document?._source?.movementAction ?? 'walk').trim() || 'walk';
            const dur = isJumpActionName(tokAction)
                ? computeJumpDurationMs(stepDist, grid, undefined, { token: tok })
                : (isTokenInFlyMode(tok)
                    ? computeFlyDurationMs(stepDist, grid, undefined, { token: tok, keyboard: true })
                    : (isBurrowActionName(tokAction)
                        ? computeBurrowDurationMs(stepDist, grid, undefined, { token: tok, keyboard: true })
                        : ((isSwimActionName(tokAction) || _hasSwimmingStatus(tok))
                            ? computeSwimDurationMs(stepDist, grid, undefined, { token: tok, keyboard: true })
                            : (isClimbActionName(tokAction)
                                ? computeClimbDurationMs(stepDist, grid, undefined, { token: tok, keyboard: true })
                                : ((isCrawlActionName(tokAction) || isTokenProne(tok))
                                    ? computeCrawlDurationMs(stepDist, grid, undefined, { token: tok, keyboard: true })
                                    : computeWalkDurationMs(stepDist, grid, undefined, { token: tok, action: tokAction, keyboard: true }))))));
            if (dur > stepDur)
                stepDur = dur;
        }
        // Minimal debounce for explicit taps (55 ms), or adaptive threshold matching `_getWasdReadyThresholdU` for held auto-repeat
        const readyU = _getWasdReadyThresholdU(stepDur);
        const adaptiveMin = Math.round(stepDur * Math.max(0.15, readyU - 0.12));
        const minInterval = isExplicitTap ? 55 : Math.max(50, adaptiveMin);
        if (_lastWasdDispatchMs > 0 && (now - _lastWasdDispatchMs) < minInterval)
            return false;
        if (isExplicitTap) {
            for (const t of controlled) {
                if (t && !_isTokenBlockedByRegionTransition(t)) {
                    t._preventKeyboardMovement = false;
                }
            }
        }
        // Synchronize `game.keyboard.moveKeys` so core Foundry sees the active movement directions
        const moveKeys = g?.keyboard?.moveKeys;
        if (moveKeys && typeof moveKeys.add === 'function') {
            if (dx < 0)
                moveKeys.add('left');
            else
                moveKeys.delete?.('left');
            if (dx > 0)
                moveKeys.add('right');
            else
                moveKeys.delete?.('right');
            if (dy < 0)
                moveKeys.add('up');
            else
                moveKeys.delete?.('up');
            if (dy > 0)
                moveKeys.add('down');
            else
                moveKeys.delete?.('down');
        }
        const isShift = Boolean(g?.keyboard?.isModifierActive?.('Shift'));
        const dispatchStartMs = nowWallMs();
        _lastWasdDispatchMs = now;
        _wasdMoveManyInFlight = true;
        Promise.resolve(layer.moveMany({ dx, dy, dz: 0, rotate: isShift }))
            .catch(() => { })
            .finally(() => {
            const sampleRtt = Math.max(0, nowWallMs() - dispatchStartMs);
            if (sampleRtt >= 10 && sampleRtt <= 1200) {
                _wasdRecentMoveRttMs = _wasdRecentMoveRttMs <= 0
                    ? sampleRtt
                    : (sampleRtt > _wasdRecentMoveRttMs
                        ? Math.max(_wasdRecentMoveRttMs * 0.5 + sampleRtt * 0.5, sampleRtt * 0.85)
                        : _wasdRecentMoveRttMs * 0.7 + sampleRtt * 0.3);
                _wasdLastMoveRttAtMs = nowWallMs();
            }
            _wasdMoveManyInFlight = false;
            const queuedDirs = _wasdPendingTapDirs;
            _wasdPendingTapDirs = null;
            if (queuedDirs !== null) {
                setTimeout(() => _dispatchWasdStepNow(queuedDirs.length ? queuedDirs : undefined, true), 0);
            }
            else if (isMoveKeyHeld()) {
                setTimeout(() => _dispatchWasdStepNow(), 0);
            }
        });
        return true;
    }
    catch {
        _wasdMoveManyInFlight = false;
        return false;
    }
}
/**
 * Continuous high-responsiveness WASD hold pump (bypasses the OS 500 ms key-repeat delay
 * and avoids queuing extra steps after key release).
 */
function _tickWasdRepeatPump() {
    if (!isMoveKeyHeld()) {
        _stopWasdRepeatPump();
        return;
    }
    if (_wasdFirstStepTimer !== null)
        return;
    _dispatchWasdStepNow();
}
function _ensureWasdRepeatPump() {
    if (_wasdRepeatTimer !== null || typeof setInterval !== 'function')
        return;
    _wasdRepeatTimer = setInterval(_tickWasdRepeatPump, 20);
}
/**
 * Wrap core `core.moveUp` / `core.moveDown` / `core.moveLeft` / `core.moveRight` handlers in `game.keybindings.activeKeys`
 * to replace Foundry v14's built-in `setTimeout(..., 50)` per-keypress delay with `12 ms`
 * (wide enough to coalesce simultaneous `W+D` diagonal presses while being 4x more responsive).
 */
function _patchCoreMoveKeybindings() {
    if (_coreMoveKeybindsPatched)
        return;
    try {
        const activeKeys = globalThis.game?.keybindings?.activeKeys;
        if (!activeKeys || typeof activeKeys.values !== 'function')
            return;
        const moveActionDirs = {
            'core.moveUp': ['up'],
            'core.moveDown': ['down'],
            'core.moveLeft': ['left'],
            'core.moveRight': ['right'],
            'core.moveUpLeft': ['up', 'left'],
            'core.moveUpRight': ['up', 'right'],
            'core.moveDownLeft': ['down', 'left'],
            'core.moveDownRight': ['down', 'right']
        };
        let patchedCount = 0;
        for (const actionList of activeKeys.values()) {
            if (!Array.isArray(actionList))
                continue;
            for (const entry of actionList) {
                const dirs = moveActionDirs[entry?.action];
                if (!dirs || entry._ssFastMovePatched)
                    continue;
                const origOnDown = entry.onDown;
                const origOnUp = entry.onUp;
                entry._ssFastMovePatched = true;
                entry.onDown = (context) => {
                    const g = globalThis.game;
                    const c = globalThis.canvas;
                    if (g?.foundry?.nue?.Tour?.tourInProgress || !c?.ready) {
                        return typeof origOnDown === 'function' ? origOnDown(context) : false;
                    }
                    const layer = c.activeLayer;
                    if (!layer?.options?.keyboardMovableObjects || c.controls?.ruler?.active || layer._draggedToken) {
                        return typeof origOnDown === 'function' ? origOnDown(context) : false;
                    }
                    const moveKeys = g?.keyboard?.moveKeys;
                    if (moveKeys && typeof moveKeys.add === 'function') {
                        for (const d of dirs)
                            moveKeys.add(d);
                    }
                    // OS auto-repeat events (`context.repeat`) are driven entirely by our smooth `_tickWasdRepeatPump`
                    if (context?.repeat) {
                        _ensureWasdRepeatPump();
                        return true;
                    }
                    // Initial keypress: wait just 12 ms to coalesce diagonals (e.g. W+D) instead of core Foundry's 50 ms
                    if (_wasdFirstStepTimer === null) {
                        _wasdFirstStepTimer = setTimeout(() => {
                            _wasdFirstStepTimer = null;
                            _dispatchWasdStepNow(dirs, true);
                        }, 12);
                    }
                    _ensureWasdRepeatPump();
                    return true;
                };
                entry.onUp = (context) => {
                    const moveKeys = globalThis.game?.keyboard?.moveKeys;
                    if (moveKeys && typeof moveKeys.delete === 'function') {
                        for (const d of dirs)
                            moveKeys.delete(d);
                    }
                    return typeof origOnUp === 'function' ? origOnUp(context) : true;
                };
                patchedCount++;
            }
        }
        if (patchedCount > 0)
            _coreMoveKeybindsPatched = true;
    }
    catch { /* ignore */ }
}
function _installMoveKeyListeners() {
    _patchCoreMoveKeybindings();
    if (_keyboardListenersInstalled || typeof window === 'undefined' || typeof window.addEventListener !== 'function')
        return;
    _keyboardListenersInstalled = true;
    window.addEventListener('keydown', (ev) => {
        const tag = String(ev?.target?.tagName ?? '').toUpperCase();
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || ev?.target?.isContentEditable)
            return;
        const code = String(ev?.code ?? '');
        if (_isConfiguredMoveKeyCode(code)) {
            _patchCoreMoveKeybindings();
            const wasEmpty = _rawHeldMoveCodes.size === 0;
            _rawHeldMoveCodes.add(code);
            if (wasEmpty && !ev?.repeat && !_coreMoveKeybindsPatched) {
                _lastWasdDispatchMs = nowWallMs();
            }
            _ensureWasdRepeatPump();
        }
    }, { capture: true, passive: true });
    window.addEventListener('keyup', (ev) => {
        const code = String(ev?.code ?? '');
        if (_rawHeldMoveCodes.delete(code)) {
            const moveKeys = globalThis.game?.keyboard?.moveKeys;
            if (moveKeys && typeof moveKeys.delete === 'function') {
                for (const d of _getConfiguredDirsForCode(code))
                    moveKeys.delete(d);
            }
            if (_rawHeldMoveCodes.size === 0) {
                _lastMoveKeyReleaseMs = nowWallMs();
                _stopWasdRepeatPump();
            }
        }
    }, { capture: true, passive: true });
    window.addEventListener('blur', () => {
        if (_rawHeldMoveCodes.size > 0) {
            _rawHeldMoveCodes.clear();
            _lastMoveKeyReleaseMs = nowWallMs();
        }
        _stopWasdRepeatPump();
    }, { passive: true });
}
/**
 * Check whether the user is currently holding any movement keys (WASD / arrow keys).
 * Inspects both Foundry v14's `game.keyboard.moveKeys` and our own capture-phase `keydown`/`keyup` listeners.
 */
export function isMoveKeyHeld() {
    try {
        const moveKeys = globalThis.game?.keyboard?.moveKeys;
        if (moveKeys && typeof moveKeys.size === 'number') {
            for (const dir of MOVE_DIRECTIONS) {
                if (moveKeys.has(dir))
                    return true;
            }
        }
        const downKeys = globalThis.game?.keyboard?.downKeys;
        if (downKeys && typeof downKeys.size === 'number' && downKeys.size > 0) {
            for (const code of downKeys) {
                if (_isConfiguredMoveKeyCode(String(code)))
                    return true;
            }
        }
    }
    catch { /* ignore */ }
    return _rawHeldMoveCodes.size > 0;
}
/**
 * Check whether any movement key (WASD / arrows) is currently held down.
 * Holding any movement direction while descending into a landing turns the standard ground impact into a parkour roll.
 */
export function isLandingRollKeyHeld() {
    return isMoveKeyHeld();
}
const REMOTE_LANDING_ROLL_TTL_MS = 1500;
function _resolveLandingRollDir(token, dx = 0) {
    if (dx < -2)
        return -1;
    if (dx > 2)
        return 1;
    const vec = getActiveMoveDirectionVector();
    if (vec.dx < 0)
        return -1;
    if (vec.dx > 0)
        return 1;
    const docScaleX = Number(token?.document?.texture?.scaleX ?? token?.document?._source?.texture?.scaleX);
    if (Number.isFinite(docScaleX) && docScaleX < 0)
        return -1;
    return 1;
}
function _broadcastLandingRoll(token, rollDir) {
    try {
        const tokenId = token?.document?.id ?? token?.id;
        const sceneId = token?.scene?.id ?? globalThis.canvas?.scene?.id;
        if (!tokenId || !sceneId)
            return;
        emitRaw('tm-roll', { sceneId, tokenId, rollDir: rollDir < 0 ? -1 : 1 });
    }
    catch { /* ignore in headless / non-socket environments */ }
}
function _consumeRemoteLandingRoll(token) {
    const rec = token?._ssRemoteLandingRoll;
    if (!rec)
        return null;
    token._ssRemoteLandingRoll = null;
    const now = nowWallMs();
    if ((now - (Number(rec.at) || 0)) > REMOTE_LANDING_ROLL_TTL_MS)
        return null;
    return rec.rollDir < 0 ? -1 : 1;
}
/** Check whether a movement operation originated from keyboard input (WASD / arrow keys). */
export function isKeyboardMovement(token, options = {}) {
    if (options?.keyboard === true || /^keyboard$/i.test(String(options?.method ?? '')))
        return true;
    const docMethod = token?.document?.movement?.method ?? token?.document?._source?.movement?.method;
    if (/^keyboard$/i.test(String(docMethod ?? '')))
        return true;
    if (isMoveKeyHeld())
        return true;
    const now = nowWallMs();
    if (_lastMoveKeyReleaseMs > 0 && (now - _lastMoveKeyReleaseMs) < 180)
        return true;
    return false;
}
/**
 * Smooth calibrated progress curve `p(u)` over `u ∈ [0..1]` with boundary velocities `v0` (at `u = 0`), `v1` (at `u = 1`),
 * and path length in grid cells `cells`:
 *  - `v0 = 0, v1 = 0`: C²-smoothed trapezoidal velocity profile where ease-in and ease-out ramps
 *    span a fixed physical distance (`rampCells`, ~0.16–0.32 cells at start and end)
 *    while the main cruise segment runs at nearly constant velocity (`dp/du ≈ 1`);
 *  - `v0 = 0, v1 = 1`: C²-smooth acceleration over the exact same `rampCells` launch distance up to cruise velocity `1.0`
 *    (matching drag takeoff identically);
 *  - `v0 = 1, v1 = 1`: seamless constant-speed glide (`p(u) === u`, `paceOffset === 0`) while WASD remains held;
 *  - `v0 = 1, v1 = 0`: exact mirror C²-smooth deceleration over the last `rampCells` distance to a full stop
 *    (matching drag braking identically without a mid-cell cubic speed spike).
 */
function _accelRampProgress(u, r) {
    const vPeak = 1 + r;
    if (u <= r) {
        const t = u / r;
        const t3 = t * t * t;
        const t4 = t3 * t;
        return r * vPeak * (t3 - 0.5 * t4);
    }
    const rem = Math.max(1e-6, 1 - r);
    const s = (u - r) / rem;
    const s3 = s * s * s;
    const s4 = s3 * s;
    return 0.5 * r * vPeak + rem * (vPeak * s - r * (s3 - 0.5 * s4));
}
function _accelRampVelocity(u, r) {
    const vPeak = 1 + r;
    if (u <= r) {
        const t = u / r;
        return vPeak * (3 * t * t - 2 * t * t * t);
    }
    const rem = Math.max(1e-6, 1 - r);
    const s = (u - r) / rem;
    return vPeak - r * (3 * s * s - 2 * s * s * s);
}
function _hermiteProgress(u, v0, v1, cells = 1, rampCells = 0.28) {
    const s0 = Math.max(0, Math.min(1.6, Number(v0) || 0));
    const s1 = Math.max(0, Math.min(1.6, Number(v1) || 0));
    const c = Math.max(0.25, Number(cells) || 1);
    if (s0 < 1e-4 && s1 < 1e-4) {
        const r = Math.max(0.02, Math.min(0.32, rampCells / Math.max(0.5, c)));
        const vCruise = 1 / (1 - r);
        if (u <= r) {
            const t = u / r;
            const t3 = t * t * t;
            const t4 = t3 * t;
            return r * vCruise * (t3 - 0.5 * t4);
        }
        if (u >= 1 - r) {
            const w = (1 - u) / r;
            const w3 = w * w * w;
            const w4 = w3 * w;
            return 1 - r * vCruise * (w3 - 0.5 * w4);
        }
        return vCruise * (u - 0.5 * r);
    }
    if (Math.abs(s0 - 1) < 1e-4 && Math.abs(s1 - 1) < 1e-4) {
        return u;
    }
    if (s0 < 1e-4 && Math.abs(s1 - 1) < 1e-4) {
        const r = Math.max(0.04, Math.min(0.32, rampCells / c));
        return Math.max(0, Math.min(1, _accelRampProgress(u, r)));
    }
    if (Math.abs(s0 - 1) < 1e-4 && s1 < 1e-4) {
        const r = Math.max(0.04, Math.min(0.32, rampCells / c));
        return Math.max(0, Math.min(1, 1 - _accelRampProgress(1 - u, r)));
    }
    const u2 = u * u;
    const u3 = u2 * u;
    // h10(u)*v0 + h01(u)*1 + h11(u)*v1
    const h = (u3 - 2 * u2 + u) * s0 + (-2 * u3 + 3 * u2) + (u3 - u2) * s1;
    return Math.max(0, Math.min(1, h));
}
/** Derivative `dp/du` of the calibrated progress curve at `u ∈ [0..1]`. */
function _hermiteVelocity(u, v0, v1, cells = 1, rampCells = 0.28) {
    const s0 = Math.max(0, Math.min(1.6, Number(v0) || 0));
    const s1 = Math.max(0, Math.min(1.6, Number(v1) || 0));
    const c = Math.max(0.25, Number(cells) || 1);
    if (s0 < 1e-4 && s1 < 1e-4) {
        const r = Math.max(0.02, Math.min(0.32, rampCells / Math.max(0.5, c)));
        const vCruise = 1 / (1 - r);
        if (u <= r) {
            const t = u / r;
            return vCruise * (3 * t * t - 2 * t * t * t);
        }
        if (u >= 1 - r) {
            const w = (1 - u) / r;
            return vCruise * (3 * w * w - 2 * w * w * w);
        }
        return vCruise;
    }
    if (Math.abs(s0 - 1) < 1e-4 && Math.abs(s1 - 1) < 1e-4) {
        return 1;
    }
    if (s0 < 1e-4 && Math.abs(s1 - 1) < 1e-4) {
        const r = Math.max(0.04, Math.min(0.32, rampCells / c));
        return _accelRampVelocity(u, r);
    }
    if (Math.abs(s0 - 1) < 1e-4 && s1 < 1e-4) {
        const r = Math.max(0.04, Math.min(0.32, rampCells / c));
        return _accelRampVelocity(1 - u, r);
    }
    const u2 = u * u;
    return (3 * u2 - 4 * u + 1) * s0 + (-6 * u2 + 6 * u) + (3 * u2 - 2 * u) * s1;
}
/**
 * Physically calibrated C² posture/motion envelope over `u ∈ [0..1]`:
 * ramps in over `envCells` at segment start (`startHold -> 1`), holds steady `1.0` across multi-cell drags
 * and continuous WASD cell boundaries, and ramps out over the final `envCells` on arrival or key release.
 */
function _computeMoveEnvelope(u, startHold, endHold, cells, envCells = 0.26, releaseU = -1) {
    const c = Math.max(0.5, Number(cells) || 1);
    const span = Math.max(0.03, Math.min(0.28, envCells / c));
    if (u <= 0)
        return startHold;
    if (u >= 1)
        return releaseU >= 0 ? 0 : endHold;
    const inPart = u < span ? (startHold + (1 - startHold) * _smootherstep(u / span)) : 1;
    if (releaseU >= 0 && releaseU < 0.98 && u > releaseU) {
        const fadeStart = Math.max(releaseU, 1 - span);
        if (u <= fadeStart)
            return inPart;
        const baseAtFade = fadeStart < span
            ? (startHold + (1 - startHold) * _smootherstep(fadeStart / span))
            : 1;
        const tRel = Math.max(0, Math.min(1, (u - fadeStart) / Math.max(1e-4, 1 - fadeStart)));
        return baseAtFade * (1 - _smootherstep(tRel));
    }
    const outPart = u > (1 - span) ? (1 + (endHold - 1) * _smootherstep((u - (1 - span)) / span)) : 1;
    return Math.min(inPart, outPart);
}
/* --------------------- Frame Curves: Jump, Air-Jump, Fly, Hover, Fall & Walk --------------------- */
/**
 * Pure frame evaluator for a jump arc (`u` ∈ [0..1]).
 * Returns:
 *  - `flightProgress` — ground-line travel progress (accounting for launch crouch hold and landing lock);
 *  - `paceOffsetX`, `paceOffsetY` — correction relative to core's linearly interpolated `token.center` to anchor start/end;
 *  - `offsetX`, `offsetY` — combined mesh offset (ground pacing + parabolic jump arc);
 *  - `scaleX`, `scaleY` — C²-smooth Squash & Stretch + airborne perspective growth;
 *  - `tiltAngle` — smooth body pitch/lean;
 *  - `shadowScale`, `shadowAlpha` — ground shadow scale and opacity.
 */
export function computeJumpFrame(uRaw, { dx = 100, dy = 0, gridSize = 100, tokenSize = 100, endInAir = false, endInFalling = false } = {}) {
    const u = Math.max(0, Math.min(1, Number(uRaw) || 0));
    const g = Math.max(20, Number(gridSize) || 100);
    const tsize = Math.max(20, Number(tokenSize) || g);
    const endAirLift = endInAir && endInFalling ? Math.min(g * 0.23, tsize * 0.20) : 0;
    if (u <= 0 || u >= 1) {
        const isEnd = u >= 1;
        const endFall = isEnd && endInAir && endInFalling;
        return {
            u,
            flightProgress: isEnd ? 1 : 0,
            arcFactor: endFall ? 0.55 : 0,
            paceOffsetX: 0,
            paceOffsetY: 0,
            offsetX: 0,
            offsetY: endFall ? -endAirLift : 0,
            steadyLiftY: endFall ? -(endAirLift + tsize * 0.035) : undefined,
            steadyCenterY: endFall ? -endAirLift : undefined,
            steadyScale: endFall ? 1 : undefined,
            scaleX: endFall ? (1 - 0.056 * 0.65) : 1,
            scaleY: endFall ? (1 + 0.056) : 1,
            tiltAngle: 0,
            shadowScale: endFall ? 0.76 : 1,
            shadowAlpha: endFall ? 0.26 : 0
        };
    }
    const dist = Math.hypot(dx, dy);
    // 1) Non-linear horizontal `flightProgress` and airborne phase `w ∈ [0..1]`
    let w = 0;
    let flightProgress = 0;
    const landT = endInAir ? 0.94 : JUMP_LAND_T;
    if (u <= JUMP_LAUNCH_T) {
        // During the anticipation crouch the token stays nearly anchored at takeoff, leaning forward up to 2.5% of the path
        const p = _smootherstep(u / JUMP_LAUNCH_T);
        flightProgress = 0.025 * p;
        w = 0;
    }
    else if (u < landT) {
        // While airborne: energetic push-off, smooth glide over the apex, and arrival at the landing point
        w = (u - JUMP_LAUNCH_T) / (landT - JUMP_LAUNCH_T);
        const smoothW = _smootherstep(w);
        const impulseW = 1 - Math.pow(1 - w, 1.45);
        const airProgress = 0.58 * smoothW + 0.42 * impulseW;
        flightProgress = 0.025 + 0.975 * airProgress;
    }
    else {
        w = 1;
        flightProgress = 1;
    }
    // Offset relative to core Foundry's linearly interpolated `token.center`
    const paceDelta = flightProgress - u;
    const paceOffsetX = dx * paceDelta;
    const paceOffsetY = dy * paceDelta;
    // 2) Parabolic flight arc
    let arcFactor = 0;
    if (w > 0 && w < 1) {
        const parabola = 4 * w * (1 - w);
        const envelope = Math.sin(w * Math.PI);
        arcFactor = Math.pow(parabola, 0.82) * (0.85 + 0.15 * envelope);
    }
    const arcHeight = Math.min(Math.max(g * 0.44, tsize * 0.36, dist * 0.32), Math.max(g * 1.55, tsize * 1.25));
    const horizRatio = dist > 1 ? Math.abs(dx) / dist : 1;
    const vertRatio = dist > 1 ? Math.abs(dy) / dist : 0;
    const airHoldBlend = endInAir ? _smootherstep(Math.max(0, Math.min(1, (u - 0.52) / 0.48))) : 0;
    const arcLiftY = -arcHeight * arcFactor * (1 - vertRatio * 0.20) - endAirLift * airHoldBlend;
    const sideSign = dx >= 0 ? 1 : -1;
    const arcLiftX = -sideSign * arcHeight * 0.25 * arcFactor * (1 - horizRatio);
    const offsetX = paceOffsetX + arcLiftX;
    const offsetY = paceOffsetY + arcLiftY;
    // 3) C²-smooth Squash & Stretch + airborne altitude perspective scale
    //    (when a jump ends in mid-air `endInAir = true`, settle weightlessly at the apex instead of slamming into an invisible floor)
    const peakBoost = Math.min(0.32, Math.max(0.18, 0.15 + (dist / (g * 4.8)) * 0.15));
    const airScaleX = 1 + peakBoost;
    const airScaleY = (1 + peakBoost) * 1.04;
    const finalScaleX = endInAir && endInFalling ? (1 - 0.056 * 0.65) : 1.00;
    const finalScaleY = endInAir && endInFalling ? (1 + 0.056) : 1.00;
    const scaleX = endInAir
        ? _evalKeyframes(u, [
            [0.00, 1.00],
            [0.08, 1.13],
            [0.19, 0.91],
            [0.52, airScaleX],
            [0.82, 0.97],
            [1.00, finalScaleX]
        ])
        : _evalKeyframes(u, [
            [0.00, 1.00],
            [0.08, 1.13], // deep pre-jump crouch (squash)
            [0.19, 0.91], // upward takeoff stretch
            [0.48, airScaleX], // arc apex — closest perspective approach to camera
            [0.77, 0.93], // pre-touchdown stretch
            [0.89, 1.15], // shock-absorbing landing squash
            [0.95, 0.97], // subtle elastic rebound overshoot
            [1.00, 1.00]
        ]);
    const scaleY = endInAir
        ? _evalKeyframes(u, [
            [0.00, 1.00],
            [0.08, 0.86],
            [0.19, 1.13 + peakBoost * 0.30],
            [0.52, airScaleY],
            [0.82, 1.05],
            [1.00, finalScaleY]
        ])
        : _evalKeyframes(u, [
            [0.00, 1.00],
            [0.08, 0.86], // deep pre-jump crouch
            [0.19, 1.13 + peakBoost * 0.30], // upward takeoff stretch
            [0.48, airScaleY], // arc apex
            [0.77, 1.09 + peakBoost * 0.15], // stretch along descent trajectory
            [0.89, 0.85], // touchdown compression
            [0.95, 1.04], // elastic upward rebound
            [1.00, 1.00]
        ]);
    // 4) Smooth dynamic body pitch/lean
    const dirSign = Math.abs(dx) > 2 ? Math.sign(dx) : (dy < 0 ? 1 : -1);
    const maxTiltDeg = Math.min(11.0, Math.max(5.5, (dist / g) * 2.5));
    const tiltAngle = endInAir
        ? _evalKeyframes(u, [
            [0.00, 0],
            [0.08, -3.5 * dirSign],
            [0.26, maxTiltDeg * dirSign],
            [0.62, maxTiltDeg * 0.25 * dirSign],
            [1.00, 0]
        ])
        : _evalKeyframes(u, [
            [0.00, 0],
            [0.08, -3.5 * dirSign], // slight wind-up lean back during crouch
            [0.24, maxTiltDeg * dirSign], // forward-upward lean on takeoff
            [0.49, 0], // level out across the apex
            [0.75, -maxTiltDeg * 0.85 * dirSign], // forward pitch during descent
            [0.89, 2.8 * dirSign], // absorb forward momentum on touchdown
            [1.00, 0]
        ]);
    // 5) Ground shadow
    const shadowScale = endInAir
        ? _smootherstep(Math.max(0, (u - 0.55) / 0.45)) * ((endInFalling ? 0.76 : 1) - Math.max(0.52, 1 - 0.38 * arcFactor)) + Math.max(0.52, 1 - 0.38 * arcFactor)
        : Math.max(0.52, 1 - 0.38 * arcFactor);
    const fadeIn = _smootherstep(Math.min(1, u / 0.10));
    const fadeOut = endInAir
        ? (endInFalling ? 1 : (1 - _smootherstep(Math.max(0, (u - 0.82) / 0.18))))
        : (1 - _smootherstep(Math.max(0, (u - 0.85) / 0.15)));
    const rawShadowAlpha = 0.42 * (1 - 0.46 * arcFactor) * fadeIn * fadeOut;
    const shadowAlpha = endInAir && endInFalling
        ? rawShadowAlpha * (1 - airHoldBlend) + 0.26 * airHoldBlend
        : rawShadowAlpha;
    return {
        u,
        flightProgress,
        arcFactor,
        paceOffsetX,
        paceOffsetY,
        offsetX,
        offsetY,
        steadyLiftY: endInAir ? (paceOffsetY - endAirLift * airHoldBlend) : undefined,
        scaleX,
        scaleY,
        tiltAngle,
        shadowScale,
        shadowAlpha
    };
}
/** Fraction of vertical upward jump (`computeAirJumpFrame`) at which liftoff occurs after the crouch (`u = 0.16`). */
export const AIR_JUMP_LAUNCH_T = 0.16;
/** Fraction of vertical upward jump (`computeAirJumpFrame`) at which the jump reaches its apex (`u = 0.74`). */
export const AIR_JUMP_APEX_T = 0.74;
/**
 * Pure frame evaluator for an in-place vertical jump into mid-air (`u` ∈ [0..1]):
 *  - Phase 1 (`u ∈ [0 .. launchT]`): elastic pre-jump crouch (`squash: 1.14×0.85`, slight press into the support surface);
 *  - Phase 2 (`u ∈ [launchT .. AIR_JUMP_APEX_T]`): explosive upward launch with gravitational deceleration toward the apex ($1 - (1-t)^{2.05}$),
 *    vertical body stretch (`stretch: 0.89×1.18`), ballistic `offsetY` arc, and rising `visualElevation`;
 *  - Phase 3 (`u ∈ [AIR_JUMP_APEX_T .. 1.0]`): weightless apex `hang-time` and seamless C¹ blend
 *    into `computeFallingLoopFrame(1, 0)` (when `endInFalling = true`) or stationary elevation perspective (no fake mid-air floor slam).
 */
export function computeAirJumpFrame(uRaw, { fromElevation = 0, toElevation = 10, gridSize = 100, tokenSize = 100, gridDistance = 5, startedGrounded = true, endInFalling = false, startOffsetX = 0, startOffsetY = 0, startTilt = 0, startScaleX = 1, startScaleY = 1 } = {}) {
    const u = Math.max(0, Math.min(1, Number(uRaw) || 0));
    const g = Math.max(20, Number(gridSize) || 100);
    const tsize = Math.max(20, Number(tokenSize) || g);
    const gDist = Math.max(0.5, Number(gridDistance) || 5);
    const elev0 = Number.isFinite(Number(fromElevation)) ? Number(fromElevation) : 0;
    const elev1 = Number.isFinite(Number(toElevation)) ? Number(toElevation) : 10;
    const riseElev = Math.max(0, elev1 - elev0);
    const riseCells = Math.max(1, riseElev / gDist);
    const jumpPower = Math.max(0.88, Math.min(1.30, 0.78 + Math.sqrt(riseCells) * 0.16));
    const baseAirLift = elev1 > 0
        ? Math.min(g * 0.23, tsize * 0.20)
        : Math.min(g * 0.15, tsize * 0.13);
    const apexLiftPx = Math.max(baseAirLift * 1.48, Math.min(g * 0.48, tsize * 0.40) * jumpPower);
    const launchT = startedGrounded ? AIR_JUMP_LAUNCH_T : 0.10;
    const initOffX = Number.isFinite(Number(startOffsetX)) ? Number(startOffsetX) : 0;
    const initOffY = Number.isFinite(Number(startOffsetY)) ? Number(startOffsetY) : 0;
    const initT = Number.isFinite(Number(startTilt)) ? Number(startTilt) : 0;
    const initScX = Number.isFinite(Number(startScaleX)) && Number(startScaleX) > 0.2 ? Number(startScaleX) : 1;
    const initScY = Number.isFinite(Number(startScaleY)) && Number(startScaleY) > 0.2 ? Number(startScaleY) : 1;
    // 1) Logical `visualElevation` gain progress (gentle 0..2.5% ramp during crouch -> 1.0 at `AIR_JUMP_APEX_T`)
    let climbProgress = 0;
    if (u > 0) {
        if (u <= launchT) {
            climbProgress = 0.025 * _smootherstep(u / Math.max(1e-4, launchT));
        }
        else if (u >= AIR_JUMP_APEX_T) {
            climbProgress = 1;
        }
        else {
            const tAir = (u - launchT) / (AIR_JUMP_APEX_T - launchT);
            climbProgress = 0.025 + 0.975 * (1 - Math.pow(1 - tAir, 2.05));
        }
    }
    const visualElevation = elev0 + (elev1 - elev0) * climbProgress;
    // 2) Screen-space jump trajectory `offsetY`:
    //    Up through `u = AIR_JUMP_APEX_T (0.74)` the curve does NOT depend on `endInFalling`,
    //    so activating the `falling` status at the apex causes zero position or scale discontinuity!
    const endOffY = endInFalling ? -baseAirLift : 0;
    const endSteadyY = endInFalling ? -(baseAirLift + tsize * 0.035) : 0;
    let offsetY;
    if (u <= launchT) {
        const tCrouch = u / Math.max(1e-4, launchT);
        const crouchPulse = Math.sin(tCrouch * Math.PI);
        const crouchDipPx = (startedGrounded ? tsize * 0.068 : tsize * 0.032) * jumpPower;
        const baseStart = startedGrounded ? 0 : initOffY;
        offsetY = baseStart + crouchDipPx * crouchPulse;
    }
    else if (u <= AIR_JUMP_APEX_T) {
        const tAsc = (u - launchT) / (AIR_JUMP_APEX_T - launchT);
        const ballisticLift = 1 - Math.pow(1 - tAsc, 2.15);
        const baseStart = startedGrounded ? 0 : initOffY * (1 - _smootherstep(Math.min(1, tAsc / 0.45)));
        offsetY = baseStart * (1 - ballisticLift) - apexLiftPx * ballisticLift;
    }
    else {
        const tSettle = _smootherstep((u - AIR_JUMP_APEX_T) / (1 - AIR_JUMP_APEX_T));
        offsetY = -apexLiftPx + (endOffY - (-apexLiftPx)) * tSettle;
    }
    const initFade = startedGrounded ? 0 : (1 - _smootherstep(Math.min(1, u / 0.35)));
    const offsetX = initOffX * initFade;
    let steadyLiftY;
    if (u <= launchT) {
        steadyLiftY = startedGrounded ? 0 : initOffY;
    }
    else if (u <= AIR_JUMP_APEX_T) {
        const sAsc = _smootherstep((u - launchT) / (AIR_JUMP_APEX_T - launchT));
        const apexSteady = -(apexLiftPx * 0.92);
        const baseSt = startedGrounded ? 0 : initOffY;
        steadyLiftY = baseSt + (apexSteady - baseSt) * sAsc;
    }
    else {
        const tSettle = _smootherstep((u - AIR_JUMP_APEX_T) / (1 - AIR_JUMP_APEX_T));
        const apexSteady = -(apexLiftPx * 0.92);
        steadyLiftY = apexSteady + (endSteadyY - apexSteady) * tSettle;
    }
    // 3) Squash & Stretch: crouch -> explosive upward stretch -> apex hang-time -> smooth blend into air/falling
    const apexScaleX = 1 - 0.036;
    const apexScaleY = 1 + 0.068;
    const endScX = endInFalling ? (1 - 0.056 * 0.65) : 1.00;
    const endScY = endInFalling ? (1 + 0.056) : 1.00;
    let scaleX;
    let scaleY;
    if (u <= AIR_JUMP_APEX_T) {
        const crouchX = startedGrounded ? (1 + 0.14 * jumpPower) : Math.max(initScX, 1.07);
        const crouchY = startedGrounded ? Math.max(0.80, 1 - 0.15 * jumpPower) : Math.min(initScY, 0.92);
        const stretchX = Math.max(0.84, 1 - 0.11 * jumpPower);
        const stretchY = 1 + 0.175 * jumpPower;
        const startScX0 = startedGrounded ? 1.00 : initScX;
        const startScY0 = startedGrounded ? 1.00 : initScY;
        const crouchPeakT = launchT * 0.58;
        const stretchPeakT = launchT + (AIR_JUMP_APEX_T - launchT) * 0.24;
        scaleX = _evalKeyframes(u, [
            [0.00, startScX0],
            [crouchPeakT, crouchX],
            [stretchPeakT, stretchX],
            [AIR_JUMP_APEX_T, apexScaleX]
        ]);
        scaleY = _evalKeyframes(u, [
            [0.00, startScY0],
            [crouchPeakT, crouchY],
            [stretchPeakT, stretchY],
            [AIR_JUMP_APEX_T, apexScaleY]
        ]);
    }
    else {
        const tSettle = _smootherstep((u - AIR_JUMP_APEX_T) / (1 - AIR_JUMP_APEX_T));
        scaleX = apexScaleX + (endScX - apexScaleX) * tSettle;
        scaleY = apexScaleY + (endScY - apexScaleY) * tSettle;
    }
    // 4) Subtle body impulse on push-off and leveling at the apex
    const startTilt0 = startedGrounded ? 0 : initT;
    const tiltAngle = u <= AIR_JUMP_APEX_T
        ? _evalKeyframes(u, [
            [0.00, startTilt0],
            [launchT * 0.60, -2.8 * jumpPower],
            [launchT + (AIR_JUMP_APEX_T - launchT) * 0.28, 4.2 * jumpPower],
            [AIR_JUMP_APEX_T, 0]
        ])
        : 0;
    // 5) Ground shadow: dense beneath the crouch, shrinking and softening as the token rises
    const apexShadowScale = 0.68;
    const apexShadowAlpha = 0.24;
    let shadowScale;
    let shadowAlpha;
    if (u <= AIR_JUMP_APEX_T) {
        const liftFrac = _smootherstep(climbProgress);
        const fadeIn = startedGrounded ? _smootherstep(Math.min(1, u / 0.08)) : 1;
        shadowScale = 1 + (apexShadowScale - 1) * liftFrac;
        shadowAlpha = (0.40 + (apexShadowAlpha - 0.40) * liftFrac) * fadeIn;
    }
    else {
        const tSettle = _smootherstep((u - AIR_JUMP_APEX_T) / (1 - AIR_JUMP_APEX_T));
        const targetShScale = endInFalling ? 0.76 : 0.72;
        const staysElevated = elev1 > elev0 + 0.05;
        const targetShAlpha = endInFalling ? 0.26 : (staysElevated ? 0.22 : 0);
        shadowScale = apexShadowScale + (targetShScale - apexShadowScale) * tSettle;
        shadowAlpha = apexShadowAlpha + (targetShAlpha - apexShadowAlpha) * tSettle;
    }
    const arcFactor = Math.min(1, Math.max(0, (-offsetY) / Math.max(1, apexLiftPx)) * 0.65);
    return {
        u,
        visualElevation,
        climbProgress,
        flightProgress: climbProgress,
        arcFactor,
        paceOffsetX: 0,
        paceOffsetY: 0,
        offsetX,
        offsetY,
        steadyLiftY,
        steadyCenterY: offsetY,
        steadyScale: 1,
        scaleX,
        scaleY,
        tiltAngle,
        shadowScale,
        shadowAlpha
    };
}
/**
 * Pure frame evaluator for airborne flight (`u` ∈ [0..1]):
 *  - smooth aerodynamic acceleration, cruise glide, and deceleration (`flightProgress`) with boundary
 *    velocities `startSpeed` / `endSpeed` for continuous WASD flight;
 *  - clean glide at hover altitude (`baseHoverHeight` + gentle `soarHeight` arc)
 *    WITHOUT high-frequency stepping bob or lateral X wobble;
 *  - uniform perspective scale (`scaleX === scaleY`);
 *  - smooth aerodynamic bank/lean along the flight heading (`tiltAngle`), preserved seamlessly while WASD is held;
 *  - soft diffused ground shadow beneath the airborne token;
 *  - `startHover` / `endHover` ∈ [0..1] blending for seamless transitions between idle hover and active flight.
 */
export function computeFlyFrame(uRaw, { dx = 100, dy = 0, gridSize = 100, tokenSize = 100, startHover = 0, endHover = 0, startSpeed = 0, endSpeed = 0, startTilt, endTilt, startLiftOffset = 0, releaseU = -1, releaseProgress = 0, releaseVelocity = 1, releaseTilt } = {}) {
    const u = Math.max(0, Math.min(1, Number(uRaw) || 0));
    const g = Math.max(20, Number(gridSize) || 100);
    const tsize = Math.max(20, Number(tokenSize) || g);
    const sh = Math.max(0, Math.min(1, Number(startHover) || 0));
    const eh = Math.max(0, Math.min(1, Number(endHover) || 0));
    const v0 = Math.max(0, Math.min(1.5, Number(startSpeed) || 0));
    const v1 = Math.max(0, Math.min(1.5, Number(endSpeed) || 0));
    const initLiftOff = Number(startLiftOffset) || 0;
    const baseHoverHeight = Math.min(g * 0.28, tsize * 0.24);
    const steadyTooltipHoverLift = baseHoverHeight + tsize * 0.05;
    const dist = Math.hypot(dx, dy);
    const cells = Math.max(1, dist / g);
    const dirSign = Math.abs(dx) > 2 ? Math.sign(dx) : (dy < 0 ? 1 : -1);
    // Distance-invariant bank angle (5.8° peak, ~4.76° during cruise) regardless of flight span
    const maxBankDeg = dist >= 4 ? 5.8 : 0;
    const cruiseTilt = maxBankDeg * 0.82 * dirSign;
    const tilt0 = Number.isFinite(Number(startTilt)) ? Number(startTilt) : (v0 * cruiseTilt);
    const tilt1 = Number.isFinite(Number(endTilt)) ? Number(endTilt) : (v1 * cruiseTilt);
    const startHold = Math.min(1, v0);
    const endHold = Math.min(1, releaseU >= 0 ? 0 : v1);
    const isAloftCruise = dist >= 4 && sh >= 0.8 && eh >= 0.8;
    const airTransitionFactor = Math.max(0, 1 - Math.min(sh, eh) * 0.82);
    // Distance-invariant `soarHeight` independent of total flight `dist`
    const soarHeight = Math.min(g * 0.34, tsize * 0.30) * airTransitionFactor;
    if (u <= 0 || u >= 1) {
        const isEnd = u >= 1;
        const hEnd = isEnd ? eh : sh;
        const bEnv = isEnd ? endHold : startHold;
        const boundarySoar = isAloftCruise ? bEnv : 0;
        const extraStartLift = isEnd ? 0 : initLiftOff;
        const endTiltVal = isEnd ? (releaseU >= 0 ? 0 : tilt1) : tilt0;
        const totalLiftB = baseHoverHeight * hEnd + soarHeight * boundarySoar - extraStartLift;
        const scaleB = 1 + 0.10 * hEnd + 0.045 * boundarySoar * airTransitionFactor;
        const shScaleB = Math.max(0.48, 1 - 0.24 * hEnd - 0.10 * boundarySoar * airTransitionFactor);
        const shAlphaB = Math.max(0, (0.32 * hEnd + 0.04 * boundarySoar) * (1 - 0.16 * boundarySoar * airTransitionFactor));
        return {
            u,
            flightProgress: isEnd ? 1 : 0,
            arcFactor: Math.max(0, Math.min(1, 0.42 * hEnd + 0.32 * boundarySoar * airTransitionFactor)),
            paceOffsetX: 0,
            paceOffsetY: 0,
            offsetX: 0,
            offsetY: -totalLiftB,
            steadyLiftY: -(steadyTooltipHoverLift * hEnd + soarHeight * boundarySoar),
            steadyCenterY: -totalLiftB,
            steadyScale: scaleB,
            scaleX: scaleB,
            scaleY: scaleB,
            tiltAngle: endTiltVal,
            shadowScale: shScaleB,
            shadowAlpha: shAlphaB
        };
    }
    // Dedicated in-place vertical takeoff / altitude change / landing mode (dist < 4):
    if (dist < 4) {
        const isTakeoff = sh < 0.25 && eh >= 0.5;
        const isLanding = sh >= 0.5 && eh < 0.25;
        if (isTakeoff) {
            const liftNorm = _evalKeyframes(u, [
                [0.00, 0.00],
                [0.58, 1.18],
                [1.00, 1.00]
            ]);
            const offsetY = -baseHoverHeight * liftNorm;
            const scale = 1 + 0.10 * Math.min(1.15, Math.max(0, liftNorm));
            const airClamped = Math.max(0, liftNorm);
            const shadowScale = Math.max(0.50, 1 - 0.24 * Math.min(1.3, airClamped));
            const shadowAlpha = Math.max(0, Math.min(0.36, 0.32 * Math.min(1.1, airClamped)));
            return {
                u,
                flightProgress: _smootherstep(u),
                arcFactor: Math.min(1, airClamped * 0.50),
                paceOffsetX: 0,
                paceOffsetY: 0,
                offsetX: 0,
                offsetY,
                scaleX: scale,
                scaleY: scale,
                tiltAngle: 0,
                shadowScale,
                shadowAlpha
            };
        }
        if (isLanding) {
            const liftNorm = _evalKeyframes(u, [
                [0.00, 1.00],
                [0.88, 0.00],
                [1.00, 0.00]
            ]);
            const offsetY = -baseHoverHeight * liftNorm;
            const scale = 1 + 0.10 * Math.max(0, liftNorm);
            const airClamped = Math.max(0, liftNorm);
            const shadowScale = Math.max(0.55, 1 - 0.24 * airClamped);
            const shadowAlpha = 0.32 * airClamped;
            return {
                u,
                flightProgress: _smootherstep(u),
                arcFactor: Math.min(1, airClamped * 0.45),
                paceOffsetX: 0,
                paceOffsetY: 0,
                offsetX: 0,
                offsetY,
                scaleX: scale,
                scaleY: scale,
                tiltAngle: 0,
                shadowScale,
                shadowAlpha
            };
        }
        return computeIdleHoverFrame(eh, 0, { gridSize: g, tokenSize: tsize });
    }
    // 1) Aerodynamic horizontal progress:
    //    - point-to-point flight (`v0 = 0, v1 = 0`): gentle liftoff, brisk cruise, and smooth braking;
    //    - continuous WASD flight (`v1 = 1`): identical ramp-up on the first cell and constant glide across cell boundaries;
    //    - mid-segment WASD release (`releaseU >= 0 && u > releaseU`):
    //      smooth braking from `(releaseU, releaseProgress, releaseVelocity)` to a full stop at `u = 1`.
    let flightProgress;
    if (releaseU >= 0 && releaseU < 0.98 && u > releaseU) {
        const span = Math.max(1e-4, 1 - releaseU);
        const remP = Math.max(0, 1 - releaseProgress);
        if (remP <= 1e-4) {
            flightProgress = 1;
        }
        else {
            const t = Math.max(0, Math.min(1, (u - releaseU) / span));
            const scaledV0 = Math.max(0.15, Math.min(1.6, (releaseVelocity * span) / remP));
            flightProgress = releaseProgress + remP * _hermiteProgress(t, scaledV0, 0, Math.max(0.25, cells * remP), 0.28);
        }
    }
    else {
        flightProgress = _hermiteProgress(u, v0, v1, cells, 0.28);
    }
    const paceDelta = flightProgress - u;
    const paceOffsetX = dx * paceDelta;
    const paceOffsetY = dy * paceDelta;
    // 2) Hover altitude and clean aerodynamic glide envelope:
    const sU = _smootherstep(u);
    const sinEnv = Math.sin(u * Math.PI);
    const hoverBaseline = sh * (1 - sU) + eh * sU;
    const hoverFactor = sh > 0.05 || eh > 0.05 ? hoverBaseline : Math.pow(sinEnv, 0.55);
    // For aloft flight (`sh >= 0.8 && eh >= 0.8`), use the continuous motion envelope so drag and held WASD
    // share the exact same subtle cruise lift and scale without per-cell bobbing.
    const moveEnv = _computeMoveEnvelope(u, startHold, endHold, cells, 0.28, releaseU);
    const soarEnv = isAloftCruise ? moveEnv : (sinEnv * sinEnv);
    // Smoothly decay initial idle-hover phase offset `startLiftOffset` to zero without a startup pop
    const startLiftDecay = initLiftOff * (1 - sU);
    const totalLift = baseHoverHeight * hoverFactor + soarHeight * soarEnv - startLiftDecay;
    const arcFactor = Math.max(0, Math.min(1, 0.42 * hoverFactor + 0.32 * soarEnv * airTransitionFactor));
    const offsetX = paceOffsetX;
    const offsetY = paceOffsetY - totalLift;
    const steadyLiftY = paceOffsetY - (steadyTooltipHoverLift * hoverFactor + soarHeight * soarEnv);
    // 3) Clean uniform perspective scale (`scaleX === scaleY`, no squash-and-stretch wobble)
    const hoverBoost = 0.10 * hoverFactor;
    const soarBoost = 0.045 * soarEnv * airTransitionFactor;
    const uniformScale = 1 + hoverBoost + soarBoost;
    const scaleX = uniformScale;
    const scaleY = uniformScale;
    // 4) Smooth aerodynamic bank/lean along the flight heading:
    //    - if WASD is released mid-step (`releaseU >= 0 && u > releaseU`), smoothly return bank from `releaseTilt` to `0`;
    //    - if movement continues (`v1 > 0`), ease into `tilt1` over the same `0.35`-cell lead as drag and hold across boundaries;
    //    - for a standalone flight (`v0 = 0, v1 = 0`), lean in over the first ~0.35 cells,
    //      hold a steady cruise bank along the path, and level out smoothly on arrival.
    let tiltAngle;
    const bankLeadU = Math.min(0.45, 0.35 / cells);
    if (releaseU >= 0 && releaseU < 0.98 && u > releaseU) {
        const fadeStart = Math.max(releaseU, 1 - bankLeadU);
        const rTilt = Number.isFinite(Number(releaseTilt)) ? Number(releaseTilt) : cruiseTilt;
        if (u <= fadeStart) {
            tiltAngle = rTilt;
        }
        else {
            const tRel = Math.max(0, Math.min(1, (u - fadeStart) / Math.max(1e-4, 1 - fadeStart)));
            tiltAngle = rTilt * (1 - _smootherstep(tRel));
        }
    }
    else if (v0 > 0.05 || v1 > 0.05) {
        if (v0 < 0.2 && v1 >= 0.5) {
            // WASD launch from rest: match drag bank-in over `0.35` cells into cruise bank `tilt1`
            tiltAngle = tilt0 + (tilt1 - tilt0) * _smootherstep(Math.min(1, u / bankLeadU));
        }
        else if (v0 >= 0.5 && v1 < 0.2) {
            // Smooth braking at end of step: hold bank through cruise and level out over the final `0.35` cells like drag
            const outStart = 1 - bankLeadU;
            tiltAngle = u <= outStart
                ? tilt0
                : tilt0 * (1 - _smootherstep((u - outStart) / Math.max(1e-4, bankLeadU)));
        }
        else {
            // Continuous inter-cell cruise glide (including smooth heading transitions when turning with WASD)
            tiltAngle = tilt0 + (tilt1 - tilt0) * _smootherstep(Math.min(1, u / 0.45));
        }
    }
    else {
        const tIn = Math.min(0.26, 0.35 / cells);
        const tOut = Math.max(0.68, 1 - 0.35 / cells);
        tiltAngle = _evalKeyframes(u, [
            [0.00, tilt0],
            [tIn, maxBankDeg * dirSign],
            [Math.min(tOut - 0.02, tIn + 0.14), cruiseTilt],
            [tOut, cruiseTilt],
            [1.00, tilt1]
        ]);
    }
    // 5) Diffused ground shadow beneath the flying token
    const shadowScale = Math.max(0.48, 1 - 0.24 * hoverFactor - 0.10 * soarEnv * airTransitionFactor);
    const shadowPulse = isAloftCruise ? moveEnv : sinEnv;
    const shadowAlpha = Math.max(0, (0.32 * hoverFactor + 0.04 * shadowPulse) * (1 - 0.16 * soarEnv * airTransitionFactor));
    return {
        u,
        flightProgress,
        arcFactor,
        paceOffsetX,
        paceOffsetY,
        offsetX,
        offsetY,
        steadyLiftY,
        steadyCenterY: offsetY,
        steadyScale: scaleX,
        scaleX,
        scaleY,
        tiltAngle,
        shadowScale,
        shadowAlpha
    };
}
/**
 * Stationary `Idle Hover` frame for a token with active `movementAction: 'fly' | 'hover'`.
 * Pure, smooth vertical breathing with zero lateral X yaw or angular wobble
 * so a hovering token feels weightless and stable.
 */
export function computeIdleHoverFrame(blendRaw, phaseRad = 0, { gridSize = 100, tokenSize = 100, verticalBoost = 0 } = {}) {
    const b = _smootherstep(Math.max(0, Math.min(1, Number(blendRaw) || 0)));
    const boost = Number(verticalBoost) || 0;
    const g = Math.max(20, Number(gridSize) || 100);
    const tsize = Math.max(20, Number(tokenSize) || g);
    const bob = Math.sin(phaseRad); // [-1..1], equals 0 when phaseRad === 0
    const baseHoverHeight = Math.min(g * 0.28, tsize * 0.24);
    const totalFactor = Math.max(0, b * (1 + 0.09 * bob) + boost);
    const liftY = baseHoverHeight * totalFactor;
    // Steady lift for the `+5ft` elevation label (`steadyLiftY`): depends ONLY on `b` (takeoff/landing blend),
    // NOT on `bob` (`phaseRad`), so UI badges rise with the token without bobbing in mid-air
    const steadyLiftY = -(baseHoverHeight + tsize * 0.05) * b;
    const steadyCenterY = -(baseHoverHeight * (b + boost));
    const steadyScale = 1 + 0.10 * b + boost * 0.12;
    const uniformScale = 1 + (0.10 + 0.008 * bob) * b + boost * 0.12;
    const tiltAngle = boost * 3.5;
    const shadowScale = Math.max(0.48, 1 - (0.24 + 0.022 * bob) * b - boost * 0.16);
    const shadowAlpha = Math.max(0, Math.min(0.38, 0.32 * b * (1 - 0.07 * bob)));
    return {
        u: b,
        flightProgress: 0,
        arcFactor: Math.min(1, b * (0.45 + 0.04 * bob) + boost * 0.4),
        paceOffsetX: 0,
        paceOffsetY: 0,
        offsetX: 0,
        offsetY: -liftY,
        steadyLiftY,
        steadyCenterY,
        steadyScale,
        scaleX: uniformScale,
        scaleY: uniformScale,
        tiltAngle,
        shadowScale,
        shadowAlpha
    };
}
/**
 * Continuous free-fall loop frame (`Falling`, while the `falling` status is active on a token):
 *  - incommensurate golden-ratio harmonics (`ω₁ = 2.45`, `ω₂ = 3.96`, `ω₃ = 6.18`) prevent mechanical loop repetition;
 *  - quadrature phase offset between body bank (`tiltAngle`) and lateral drift (`swayX`) traces a natural
 *    figure-eight `falling-leaf` air-current glide rather than a rigid pendulum swing;
 *  - asymmetric air-pocket drops with soft updraft catches (`bobY`) and subtle depth scale breathing
 *    convey weightlessness and rushing upward airflow;
 *  - `steadyLiftY` stays completely independent of `phaseRad` so the clickable `falling.svg` status icon
 *    (`TokenDocument5e#plummet`) inside `token.effects` remains easy to click.
 */
export function computeFallingLoopFrame(blendRaw, phaseRad = 0, { gridSize = 100, tokenSize = 100, elevation = 30 } = {}) {
    const b = _smootherstep(Math.max(0, Math.min(1, Number(blendRaw) || 0)));
    const g = Math.max(20, Number(gridSize) || 100);
    const tsize = Math.max(20, Number(tokenSize) || g);
    const elev = Math.max(0, Number(elevation) || 0);
    // Base separation from the ground shadow (keeps the token lifted into the airstream even if Falling is toggled at 0 ft)
    const baseAirLift = elev > 0
        ? Math.min(g * 0.23, tsize * 0.20)
        : Math.min(g * 0.15, tsize * 0.13);
    // Incommensurate free-fall harmonics (starts smoothly with zero position jump at phaseRad === 0)
    const p = Number(phaseRad) || 0;
    const startEnv = p >= 0 && p < 0.35 ? _smootherstep(p / 0.35) : 1;
    // 1) Restrained body bank trying to catch balance in the airstream (~±11°)
    const bankPrimary = Math.sin(p * 2.45);
    const bankSecondary = Math.sin(p * 3.96);
    const tiltAngle = (8.2 * bankPrimary + 3.1 * bankSecondary) * b;
    // 2) Quadrature lateral slip (figure-eight / falling-leaf: lateral drift lags body bank instead of swinging like a pendulum)
    const slipLag = Math.sin(p * 2.45 - 0.82) * startEnv;
    const slipCross = Math.sin(p * 3.96 + 0.55) * startEnv;
    const swayX = tsize * (0.034 * slipLag + 0.013 * slipCross) * b;
    // 3) Soft air-pocket drops and elastic updraft catches (without harsh jitter)
    const pocketDrop = Math.sin(p * 3.10) * 0.72 + Math.sin(p * 4.90 - 0.60) * startEnv * 0.28;
    const bobY = tsize * 0.034 * pocketDrop * b;
    const liftY = baseAirLift * b + bobY;
    // Phase-independent steady lift for UI overlays (`token.effects` and `token.tooltip`)
    const steadyLiftY = -(baseAirLift + tsize * 0.035) * b;
    // 4) Subtle silhouette elongation in the rushing airflow + gentle 3D depth pulse
    const gustWave = Math.sin(p * 4.65) * 0.65 + Math.sin(p * 6.18) * 0.35;
    const depthPulse = -0.010 * pocketDrop * b;
    const baseStretch = 0.056 * b;
    const flutter = 0.015 * gustWave * b;
    const scaleX = Math.max(0.84, (1 + depthPulse) * (1 - baseStretch * 0.65 - flutter * 0.50));
    const scaleY = Math.max(0.88, (1 + depthPulse) * (1 + baseStretch + flutter));
    const shadowScale = Math.max(0.46, 1 - (0.24 + 0.024 * pocketDrop) * b);
    const shadowAlpha = Math.max(0, Math.min(0.34, 0.26 * b * (1 - 0.07 * pocketDrop)));
    return {
        u: b,
        flightProgress: 0,
        arcFactor: Math.min(1, b * 0.55),
        paceOffsetX: 0,
        paceOffsetY: 0,
        offsetX: swayX,
        offsetY: -liftY,
        steadyLiftY,
        steadyCenterY: -baseAirLift * b,
        steadyScale: 1,
        scaleX,
        scaleY,
        tiltAngle,
        shadowScale,
        shadowAlpha
    };
}
/**
 * Fraction of `computeFallPlungeFrame` duration at which the falling token slams into the ground (`u = 0.56`).
 * `[0..0.56]` runs accelerated gravitational free-fall dive, while `[0.56..1.0]` plays out
 * heavy ground `impact squash`, elastic rebound, and settle.
 */
export const FALL_IMPACT_T = 0.56;
/**
 * Pure frame evaluator for a high-speed plunge from altitude and ground impact (`u` ∈ [0..1]):
 *  - Phase 1 (`u ∈ [0 .. FALL_IMPACT_T]`): gravitational dive with power-law acceleration ($t^{2.15}$),
 *    seamless pickup of initial `startOffsetX/Y`, `startTilt`, and `startScaleX/Y` from the falling loop,
 *    progressive vertical stretch (`scaleX ~ 0.76..0.82`, `scaleY ~ 1.24..1.35`), and collapsing `visualElevation`;
 *  - Phase 2 (`u ∈ [FALL_IMPACT_T .. 1.0]`): C⁰-continuous transition at `FALL_IMPACT_T` into heavy ground impact
 *    (`scaleX ~ 1.28`, `scaleY ~ 0.72`), downward sole press, elastic `rebound hop`, and settle back to `1.0x, 0px, 0°`.
 */
export function computeFallPlungeFrame(uRaw, { fromElevation = 30, toElevation = 0, gridSize = 100, tokenSize = 100, gridDistance = 5, dx = 0, dy = 0, startOffsetX = 0, startOffsetY = 0, startTilt = 0, startScaleX = 1, startScaleY = 1, landingRoll = false, rollDir = 1 } = {}) {
    const u = Math.max(0, Math.min(1, Number(uRaw) || 0));
    const g = Math.max(20, Number(gridSize) || 100);
    const tsize = Math.max(20, Number(tokenSize) || g);
    const gDist = Math.max(0.5, Number(gridDistance) || 5);
    const elev0 = Number.isFinite(Number(fromElevation)) ? Number(fromElevation) : 30;
    const elev1 = Number.isFinite(Number(toElevation)) ? Number(toElevation) : 0;
    const dropElev = Math.max(0, elev0 - elev1);
    const dropCells = Math.max(1, dropElev / gDist);
    // Drop-severity factor scaled by height (`0.9` for 10–15 ft, up to `1.25` for 60+ ft)
    const severity = Math.max(0.82, Math.min(1.25, 0.74 + Math.sqrt(dropCells) * 0.17));
    // Extra screen-space starting dive height so even modest elevation drops read clearly
    const minScreenDropPx = Math.min(g * 1.15, tsize * (0.38 + 0.13 * Math.min(6, Math.sqrt(dropCells))));
    const initDropY = Math.min(-minScreenDropPx, Number(startOffsetY) || 0);
    const initOffX = Number.isFinite(Number(startOffsetX)) ? Number(startOffsetX) : 0;
    const initT = Number.isFinite(Number(startTilt)) ? Number(startTilt) : 0;
    const initScX = Number.isFinite(Number(startScaleX)) && Number(startScaleX) > 0.2 ? Number(startScaleX) : 1;
    const initScY = Number.isFinite(Number(startScaleY)) && Number(startScaleY) > 0.2 ? Number(startScaleY) : 1;
    // Exact terminal values at touchdown (`tFall = 1.0`, `u = impactT`) for a zero-pop C⁰ seam
    const impactT = computeFallImpactT(dropElev, gDist, { landingRoll });
    const dir = rollDir < 0 ? -1 : 1;
    const terminalStretch = (0.065 + 0.135) * severity;
    const impactEntryScaleX = Math.max(0.75, 1 - terminalStretch * 0.68);
    const impactEntryScaleY = Math.min(1.32, 1 + terminalStretch);
    const impactEntryTilt = 14 * severity * 0.35; // sin(2.5 * pi) * (1 - 0.65) === +0.35
    let fallProgress;
    let visualElevation;
    let offsetX = 0;
    let offsetY = 0;
    let steadyLiftY = 0;
    let scaleX = 1;
    let scaleY = 1;
    let tiltAngle = 0;
    let steadyScale = undefined;
    let shadowScale = 1;
    let shadowAlpha = 0;
    let arcFactor = 0;
    if (u < impactT) {
        // Phase 1: Gravitationally accelerated free-fall (same brisk gravity even when rolling on landing)
        const tFall = Math.max(0, Math.min(1, u / impactT));
        // Power-law downward acceleration (brief initial drop-off -> rapid terminal dive toward the ground)
        fallProgress = Math.pow(tFall, 2.15);
        visualElevation = elev0 + (elev1 - elev0) * fallProgress;
        const rem = 1 - fallProgress;
        const initBlend = 1 - _smootherstep(Math.min(1, tFall / 0.45));
        // Turbulent descent yaw that damps cleanly to zero right at impact (`rem -> 0`)
        const tumbleWave = Math.sin(tFall * Math.PI * 2.5) * (1 - tFall * 0.65);
        offsetX = initOffX * initBlend + tsize * 0.032 * severity * tumbleWave * rem * (1 - initBlend * 0.6);
        offsetY = initDropY * rem;
        steadyLiftY = offsetY;
        // Silhouette stretches progressively along the fall vector while blending smoothly from initial scale
        const velStretch = (0.065 + 0.135 * Math.pow(tFall, 1.35)) * severity;
        const targetScX = Math.max(0.75, 1 - velStretch * 0.68);
        const targetScY = Math.min(1.32, 1 + velStretch);
        scaleX = initScX * initBlend + targetScX * (1 - initBlend);
        scaleY = initScY * initBlend + targetScY * (1 - initBlend);
        tiltAngle = initT * (1 - _smootherstep(tFall)) + (14 * severity * tumbleWave);
        arcFactor = Math.max(0, Math.min(1, rem * 0.85));
        shadowScale = Math.max(0.40, 0.48 + 0.52 * fallProgress);
        shadowAlpha = Math.max(0.12, Math.min(0.50, 0.18 + 0.30 * fallProgress));
    }
    else if (landingRoll) {
        // Phase 2 (Parkour Landing Roll — holding any WASD direction):
        //   2a) distinct upright touchdown squash (tImp 0..0.22, ~145 ms) — lands cleanly first;
        //   2b) silky isotropic-scale 360° roll after landing (tImp 0.22..1.00, ~515 ms) with zero oval wobble or snap-back.
        fallProgress = 1;
        visualElevation = elev1;
        const tImp = Math.max(0, Math.min(1, (u - impactT) / Math.max(1e-4, 1 - impactT)));
        const spinStart = 0.22;
        const tSpin = tImp <= spinStart ? 0 : Math.max(0, Math.min(1, (tImp - spinStart) / (1 - spinStart)));
        // 2a: Upright landing squash completes strictly before rotation begins (`0..spinStart`),
        // so `scaleX === scaleY` during the entire 360° spin (no rotating-egg distortion on circular tokens!).
        const entryDecay = tImp < 0.10 ? (1 - _smootherstep(tImp / 0.10)) : 0;
        const landEnv = tImp < spinStart ? Math.sin(Math.PI * (tImp / spinStart)) : 0;
        // 2b: Isotropic compact tuck (`scaleX === scaleY ~ 0.88`) throughout the 360° roll,
        // plus a tiny upright stand-up breath once rotation is nearly finished (`tSpin > 0.84`).
        const tuckEnv = tSpin > 0 ? Math.sin(Math.PI * tSpin) : 0;
        const isoTuck = 1 - 0.11 * severity * tuckEnv;
        const standBreath = tSpin > 0.84 ? Math.sin(Math.PI * ((tSpin - 0.84) / 0.16)) : 0;
        scaleX = Math.max(0.80, isoTuck + (impactEntryScaleX - 1) * entryDecay + 0.15 * severity * landEnv - 0.025 * severity * standBreath);
        scaleY = Math.max(0.76, isoTuck + (impactEntryScaleY - 1) * entryDecay - 0.18 * severity * landEnv + 0.040 * severity * standBreath);
        // Clear downward landing press first, then a subtle low roll arc on the ground
        offsetY = tsize * severity * (0.072 * landEnv - 0.042 * tuckEnv);
        offsetX = 0;
        steadyLiftY = 0;
        steadyScale = 1;
        // Rotation: settle cleanly to 0° during touchdown (`0..spinStart`), then one silky C² 360° spin (`spinStart..1.00`)
        if (tImp <= spinStart) {
            const landSettle = _smootherstep(tImp / spinStart);
            tiltAngle = impactEntryTilt * (1 - landSettle);
        }
        else {
            tiltAngle = dir * 360 * _smootherstep(tSpin);
        }
        arcFactor = 0;
        shadowScale = 1 + 0.12 * landEnv - 0.12 * tuckEnv;
        shadowAlpha = 0.50 * (1 - _smootherstep(tSpin));
    }
    else {
        // Phase 2: Ground `impact squash`, elastic `rebound`, and settle
        fallProgress = 1;
        visualElevation = elev1;
        const tImp = Math.max(0, Math.min(1, (u - impactT) / Math.max(1e-4, 1 - impactT)));
        const maxSquashX = 1 + 0.22 * severity;
        const minSquashY = Math.max(0.70, 1 - 0.20 * severity);
        const reboundScaleX = Math.max(0.92, 1 - 0.055 * severity);
        const reboundScaleY = 1 + 0.070 * severity;
        scaleX = _evalKeyframes(tImp, [
            [0.00, impactEntryScaleX],
            [0.18, maxSquashX],
            [0.50, reboundScaleX],
            [0.78, 1 + 0.020 * severity],
            [1.00, 1.00]
        ]);
        scaleY = _evalKeyframes(tImp, [
            [0.00, impactEntryScaleY],
            [0.18, minSquashY],
            [0.50, reboundScaleY],
            [0.78, 1 - 0.016 * severity],
            [1.00, 1.00]
        ]);
        // Press center slightly toward the sole at peak squash (`tImp = 0.18`), followed by a subtle upward rebound (`tImp = 0.50`)
        const slamDownPx = tsize * 0.085 * severity;
        const reboundUpPx = -tsize * 0.052 * severity;
        offsetY = _evalKeyframes(tImp, [
            [0.00, 0],
            [0.18, slamDownPx],
            [0.50, reboundUpPx],
            [0.78, slamDownPx * 0.12],
            [1.00, 0]
        ]);
        steadyLiftY = 0;
        offsetX = 0;
        tiltAngle = _evalKeyframes(tImp, [
            [0.00, impactEntryTilt],
            [0.20, -4.4 * severity],
            [0.52, 1.9 * severity],
            [0.80, -0.6 * severity],
            [1.00, 0]
        ]);
        arcFactor = 0;
        shadowScale = _evalKeyframes(tImp, [
            [0.00, 1.00],
            [0.18, 1.18],
            [0.50, 0.94],
            [1.00, 1.00]
        ]);
        shadowAlpha = _evalKeyframes(tImp, [
            [0.00, 0.48],
            [0.20, 0.52],
            [0.65, 0.18],
            [1.00, 0.00]
        ]);
    }
    const dX = Number(dx) || 0;
    const dY = Number(dy) || 0;
    const flightProgress = fallProgress;
    const linearX = dX * u;
    const linearY = dY * u;
    const groundX = dX * flightProgress;
    const groundY = dY * flightProgress;
    const paceOffsetX = groundX - linearX;
    const paceOffsetY = groundY - linearY;
    return {
        u,
        flightProgress,
        fallProgress,
        visualElevation,
        arcFactor,
        paceOffsetX,
        paceOffsetY,
        offsetX: paceOffsetX + offsetX,
        offsetY: paceOffsetY + offsetY,
        steadyLiftY: paceOffsetY + steadyLiftY,
        steadyScale,
        scaleX,
        scaleY,
        tiltAngle,
        shadowScale,
        shadowAlpha
    };
}
/**
 * Pure frame evaluator for grounded walking (`walk`, `u` ∈ [0..1]):
 *  - lively elastic gait with per-step foot lift (`stepLift`), left/right foot alternation (`stepSign`),
 *    natural Squash & Stretch on push-off and foot plant, and subtle lateral body sway (`strideTilt`);
 *  - supports boundary velocities `startSpeed` / `endSpeed` and alternating `stepParity` (`1` or `-1`)
 *    so continuous WASD strides flow seamlessly across grid cells without per-cell stops,
 *    while releasing WASD (`releaseU >= 0` or `endSpeed = 0`) gently absorbs momentum into a soft plant crouch.
 */
export function computeWalkFrame(uRaw, { dx = 100, dy = 0, gridSize = 100, tokenSize = 100, startSpeed = 0, endSpeed = 0, stepParity = 1, stepPhaseOffset = 0, continuousPhase = false, releaseU = -1, releaseProgress = 0, releaseVelocity = 1, releaseStepPhase = -1, targetEndStepPhase = -1, startLean } = {}) {
    const u = Math.max(0, Math.min(1, Number(uRaw) || 0));
    const g = Math.max(20, Number(gridSize) || 100);
    const tsize = Math.max(20, Number(tokenSize) || g);
    const dist = Math.hypot(dx, dy);
    const v0 = Math.max(0, Math.min(1.5, Number(startSpeed) || 0));
    const v1 = Math.max(0, Math.min(1.5, Number(endSpeed) || 0));
    const parity = (Number(stepParity) || 1) >= 0 ? 1 : -1;
    const rawCells = dist / g;
    const cells = Math.max(1, rawCells);
    const endStopped = releaseU >= 0 ? 1 : (1 - Math.min(1, v1));
    const startHold = Math.min(1, v0);
    const endHold = Math.min(1, releaseU >= 0 ? 0 : v1);
    const phase0 = Math.max(0, Number(stepPhaseOffset) || 0);
    const isContinuous = Boolean(continuousPhase) || v0 > 0.05 || v1 > 0.05;
    // At true rest boundaries (`u = 0` from standstill, `u = 1` at full stop, or zero-distance), return clean neutral state.
    // For active continuous cell boundaries (`startHold > 0` at `u = 0` or `endHold > 0` at `u = 1`), fall through to the
    // unified formula so `u = 1` of cell N and `u = 0` of cell N+1 match bit-for-bit with zero discontinuity.
    if (dist < 4 || (u <= 0 && startHold <= 0.001) || (u >= 1 && endHold <= 0.001)) {
        const isEnd = u >= 1 && dist >= 4;
        let restPhase = phase0;
        if (isEnd) {
            if (!isContinuous) {
                restPhase = Math.max(1, Math.round(rawCells));
            }
            else if (targetEndStepPhase > 0) {
                restPhase = targetEndStepPhase;
            }
            else {
                const refPhase = releaseStepPhase >= 0 ? releaseStepPhase : phase0;
                const minEnd = Math.ceil(refPhase + 0.05);
                restPhase = Math.max(minEnd, Math.round(phase0 + rawCells));
            }
        }
        return {
            u,
            flightProgress: isEnd ? 1 : 0,
            arcFactor: 0,
            paceOffsetX: 0,
            paceOffsetY: 0,
            offsetX: 0,
            offsetY: 0,
            steadyLiftY: 0,
            scaleX: 1,
            scaleY: 1,
            tiltAngle: 0,
            shadowScale: 1,
            shadowAlpha: 0,
            stepPhase: restPhase,
            forwardLean: 0
        };
    }
    // Continuous physically-calibrated motion envelope:
    // identical ramp-in/ramp-out distance (`0.26` cells) for both multi-cell drag and held WASD,
    // holding steady `1.0` across WASD cell boundaries.
    const moveEnv = _computeMoveEnvelope(u, startHold, endHold, cells, 0.26, releaseU);
    const rampCells = 0.16;
    // 1) Horizontal progress:
    let flightProgress;
    if (releaseU >= 0 && releaseU < 0.98 && u > releaseU) {
        const span = Math.max(1e-4, 1 - releaseU);
        const remP = Math.max(0, 1 - releaseProgress);
        if (remP <= 1e-4) {
            flightProgress = 1;
        }
        else {
            const t = Math.max(0, Math.min(1, (u - releaseU) / span));
            const scaledV0 = Math.max(0.15, Math.min(1.6, (releaseVelocity * span) / remP));
            flightProgress = releaseProgress + remP * _hermiteProgress(t, scaledV0, 0, Math.max(0.25, cells * remP), rampCells);
        }
    }
    else {
        flightProgress = _hermiteProgress(u, v0, v1, cells, rampCells);
    }
    const paceDelta = flightProgress - u;
    const paceOffsetX = dx * paceDelta;
    const paceOffsetY = dy * paceDelta;
    // 2) Continuous distance-proportional step cadence (1 step per grid cell) matching multi-cell drag across WASD boundaries
    let stepPhase;
    if (!isContinuous) {
        const steps = Math.max(1, Math.round(rawCells));
        stepPhase = u * steps;
    }
    else if (releaseU >= 0 && releaseU < 0.98 && u > releaseU && releaseStepPhase >= 0) {
        const projectedEnd = phase0 + rawCells;
        const minEnd = Math.ceil(releaseStepPhase + 0.05);
        const endPhase = targetEndStepPhase > 0
            ? targetEndStepPhase
            : Math.max(minEnd, Math.round(projectedEnd));
        const tRel = Math.max(0, Math.min(1, (u - releaseU) / Math.max(1e-4, 1 - releaseU)));
        stepPhase = releaseStepPhase + (endPhase - releaseStepPhase) * tRel;
    }
    else if (endHold < 0.5 && releaseU < 0) {
        const projectedEnd = phase0 + rawCells;
        const minEnd = Math.ceil(phase0 + 0.15);
        const endPhase = targetEndStepPhase > 0
            ? targetEndStepPhase
            : Math.max(minEnd, Math.round(projectedEnd));
        stepPhase = phase0 + u * (endPhase - phase0);
    }
    else {
        stepPhase = phase0 + u * rawCells;
    }
    const stepIdx = Math.floor(stepPhase);
    const localU = stepPhase - stepIdx; // [0..1) within the current step
    const footSign = ((stepIdx % 2 === 0) ? 1 : -1) * parity;
    // Single-step foot-lift envelope
    const stepSin = Math.sin(localU * Math.PI);
    const stepArch = stepSin * (0.85 + 0.15 * stepSin);
    const stepHeight = Math.min(g * 0.088, tsize * 0.078);
    // Soft shock-absorbing `settle dip` on initial push-off (`v0 === 0`) and final foot plant (`v1 === 0`)
    const dipStartSpan = Math.min(0.22, 0.18 / cells);
    const dipEndSpan = Math.min(0.25, 0.20 / cells);
    const effDipEndSpan = releaseU >= 0 ? Math.min(dipEndSpan, Math.max(0.04, 1 - releaseU)) : dipEndSpan;
    const startDipEnv = (1 - Math.min(1, v0)) * Math.sin(Math.min(1, u / dipStartSpan) * Math.PI) * (u < dipStartSpan ? 1 : 0);
    const endDipEnv = endStopped * Math.sin(Math.max(0, (u - (1 - effDipEndSpan)) / effDipEndSpan) * Math.PI) * (u > (1 - effDipEndSpan) ? 1 : 0);
    const dipAmount = stepHeight * 0.16 * (startDipEnv + endDipEnv);
    const liftY = stepHeight * stepArch - dipAmount;
    const offsetX = paceOffsetX;
    const offsetY = paceOffsetY - liftY;
    const steadyLiftY = paceOffsetY;
    // 3) Elastic gait Squash & Stretch
    const contactWave = Math.cos(localU * Math.PI * 2); // +1 on ground contact, -1 at mid-step apex
    const stepSquash = (contactWave * 0.016 * moveEnv) + (startDipEnv + endDipEnv) * 0.014;
    const stepStretch = stepArch * 0.022;
    const scaleX = 1 + stepSquash - stepArch * 0.008;
    const scaleY = 1 - stepSquash * 0.90 + stepStretch;
    // 4) Dynamic body sway & forward lean (smoothly interpolates lean on WASD direction reversals)
    const dirSign = Math.abs(dx) > 2 ? Math.sign(dx) : (dy < 0 ? 1 : -1);
    const targetForwardLean = dirSign * 1.8 * moveEnv;
    const hasStartLean = startHold > 0.05 && Number.isFinite(Number(startLean));
    const forwardLean = hasStartLean
        ? (Number(startLean) + (targetForwardLean - Number(startLean)) * _smootherstep(Math.min(1, u / 0.35)))
        : targetForwardLean;
    const strideSway = footSign * 2.8 * stepSin;
    const tiltAngle = forwardLean + strideSway;
    // 5) Contact shadow beneath the walking token (steady across WASD boundaries, zero per-cell flicker)
    const shadowScale = Math.max(0.55, 1 - 0.10 * stepArch);
    const shadowAlpha = 0.22 * moveEnv * (1 - 0.25 * stepArch);
    return {
        u,
        flightProgress,
        arcFactor: stepArch * 0.22,
        paceOffsetX,
        paceOffsetY,
        offsetX,
        offsetY,
        steadyLiftY,
        scaleX,
        scaleY,
        tiltAngle,
        shadowScale,
        shadowAlpha,
        stepPhase,
        forwardLean
    };
}
/**
 * Pure frame evaluator for low-profile crawling (`crawl` movement action or `prone` condition, `u` ∈ [0..1]):
 *  - low center of gravity pressed toward the ground (`offsetY >= paceOffsetY`, `scaleY < 1 < scaleX`) with zero airborne bounce;
 *  - rhythmic brace-and-haul inchworm cadence (`surgePx`) alternating left/right shoulder rolls (`crawlRoll`) and subtle perpendicular body wiggle;
 *  - dense, widened ground contact shadow reflecting a prone/crouched silhouette;
 *  - C²-continuous cell boundaries (`startSpeed`, `endSpeed`, `stepParity`, `stepPhaseOffset`, `releaseU`) matching WASD and multi-cell drags seamlessly.
 */
export function computeCrawlFrame(uRaw, { dx = 100, dy = 0, gridSize = 100, tokenSize = 100, startSpeed = 0, endSpeed = 0, stepParity = 1, stepPhaseOffset = 0, continuousPhase = false, releaseU = -1, releaseProgress = 0, releaseVelocity = 1, releaseStepPhase = -1, targetEndStepPhase = -1, startLean } = {}) {
    const u = Math.max(0, Math.min(1, Number(uRaw) || 0));
    const g = Math.max(20, Number(gridSize) || 100);
    const tsize = Math.max(20, Number(tokenSize) || g);
    const dist = Math.hypot(dx, dy);
    const v0 = Math.max(0, Math.min(1.5, Number(startSpeed) || 0));
    const v1 = Math.max(0, Math.min(1.5, Number(endSpeed) || 0));
    const parity = (Number(stepParity) || 1) >= 0 ? 1 : -1;
    const rawCells = dist / g;
    const cells = Math.max(1, rawCells);
    const startHold = Math.min(1, v0);
    const endHold = Math.min(1, releaseU >= 0 ? 0 : v1);
    const phase0 = Math.max(0, Number(stepPhaseOffset) || 0);
    const isContinuous = Boolean(continuousPhase) || v0 > 0.05 || v1 > 0.05;
    if (dist < 4 || (u <= 0 && startHold <= 0.001) || (u >= 1 && endHold <= 0.001)) {
        const isEnd = u >= 1 && dist >= 4;
        let restPhase = phase0;
        if (isEnd) {
            if (!isContinuous) {
                restPhase = Math.max(1, Math.round(rawCells));
            }
            else if (targetEndStepPhase > 0) {
                restPhase = targetEndStepPhase;
            }
            else {
                const refPhase = releaseStepPhase >= 0 ? releaseStepPhase : phase0;
                const minEnd = Math.ceil(refPhase + 0.05);
                restPhase = Math.max(minEnd, Math.round(phase0 + rawCells));
            }
        }
        return {
            u,
            flightProgress: isEnd ? 1 : 0,
            arcFactor: 0,
            paceOffsetX: 0,
            paceOffsetY: 0,
            offsetX: 0,
            offsetY: 0,
            steadyLiftY: 0,
            steadyScale: 1,
            scaleX: 1,
            scaleY: 1,
            tiltAngle: 0,
            shadowScale: 1,
            shadowAlpha: 0,
            stepPhase: restPhase,
            forwardLean: 0
        };
    }
    const moveEnv = _computeMoveEnvelope(u, startHold, endHold, cells, 0.28, releaseU);
    const rampCells = 0.22;
    // 1) Base horizontal progress with heavy start/stop friction
    let flightProgress;
    if (releaseU >= 0 && releaseU < 0.98 && u > releaseU) {
        const span = Math.max(1e-4, 1 - releaseU);
        const remP = Math.max(0, 1 - releaseProgress);
        if (remP <= 1e-4) {
            flightProgress = 1;
        }
        else {
            const t = Math.max(0, Math.min(1, (u - releaseU) / span));
            const scaledV0 = Math.max(0.15, Math.min(1.6, (releaseVelocity * span) / remP));
            flightProgress = releaseProgress + remP * _hermiteProgress(t, scaledV0, 0, Math.max(0.25, cells * remP), rampCells);
        }
    }
    else {
        flightProgress = _hermiteProgress(u, v0, v1, cells, rampCells);
    }
    // 2) Continuous distance-proportional haul cadence (1 crawl stroke per grid cell)
    let stepPhase;
    if (!isContinuous) {
        const steps = Math.max(1, Math.round(rawCells));
        stepPhase = u * steps;
    }
    else if (releaseU >= 0 && releaseU < 0.98 && u > releaseU && releaseStepPhase >= 0) {
        const projectedEnd = phase0 + rawCells;
        const minEnd = Math.ceil(releaseStepPhase + 0.05);
        const endPhase = targetEndStepPhase > 0
            ? targetEndStepPhase
            : Math.max(minEnd, Math.round(projectedEnd));
        const tRel = Math.max(0, Math.min(1, (u - releaseU) / Math.max(1e-4, 1 - releaseU)));
        stepPhase = releaseStepPhase + (endPhase - releaseStepPhase) * tRel;
    }
    else if (endHold < 0.5 && releaseU < 0) {
        const projectedEnd = phase0 + rawCells;
        const minEnd = Math.ceil(phase0 + 0.15);
        const endPhase = targetEndStepPhase > 0
            ? targetEndStepPhase
            : Math.max(minEnd, Math.round(projectedEnd));
        stepPhase = phase0 + u * (endPhase - phase0);
    }
    else {
        stepPhase = phase0 + u * rawCells;
    }
    const stepIdx = Math.floor(stepPhase);
    const localU = stepPhase - stepIdx; // [0..1) within the current crawl stroke
    const footSign = ((stepIdx % 2 === 0) ? 1 : -1) * parity;
    // Monotonic brace-and-haul surge along the travel vector (0 at localU = 0 and 1 for seamless WASD boundaries)
    const dirX = dist > 1e-4 ? dx / dist : 1;
    const dirY = dist > 1e-4 ? dy / dist : 0;
    const perpX = -dirY;
    const perpY = dirX;
    const distFactor = Math.min(1, dist / g);
    const surgeWave = Math.sin(localU * Math.PI * 2);
    const surgePx = -Math.min(g * 0.085, tsize * 0.080) * distFactor * surgeWave * moveEnv;
    const paceDelta = flightProgress - u;
    const paceOffsetX = dx * paceDelta + dirX * surgePx;
    const paceOffsetY = dy * paceDelta + dirY * surgePx;
    // 3) Grounded low-profile press & alternating perpendicular body wiggle (zero upward bounce)
    const strokeSin = Math.sin(localU * Math.PI);
    const haulPress = -surgeWave; // -1 on reach/extension (0.25), +1 on grounded compress/settle (0.75)
    const groundPressY = (Math.min(g * 0.058, tsize * 0.052) + Math.min(g * 0.020, tsize * 0.018) * haulPress) * moveEnv;
    const wiggleAmp = Math.min(g * 0.038, tsize * 0.034);
    const wiggle = footSign * wiggleAmp * strokeSin * moveEnv;
    const offsetX = paceOffsetX + perpX * wiggle;
    const offsetY = paceOffsetY + groundPressY + perpY * wiggle * 0.55;
    const steadyLiftY = paceOffsetY;
    // 4) Low-profile volume-preserving squash & stretch
    const scaleX = 1 + (0.055 + 0.032 * haulPress) * moveEnv;
    const scaleY = 1 + (-0.072 - 0.036 * haulPress) * moveEnv;
    // 5) Heavy alternating shoulder roll + forward crawl lean
    const dirSign = Math.abs(dx) > 2 ? Math.sign(dx) : (dy < 0 ? 1 : -1);
    const targetForwardLean = dirSign * 2.5 * moveEnv;
    const hasStartLean = startHold > 0.05 && Number.isFinite(Number(startLean));
    const forwardLean = hasStartLean
        ? (Number(startLean) + (targetForwardLean - Number(startLean)) * _smootherstep(Math.min(1, u / 0.35)))
        : targetForwardLean;
    const crawlRoll = footSign * 7.6 * strokeSin * (0.80 + 0.20 * strokeSin) * moveEnv;
    const tiltAngle = forwardLean + crawlRoll;
    // 6) Dense, widened contact shadow beneath the crawling silhouette
    const shadowScale = 1 + (0.11 + 0.03 * strokeSin) * moveEnv;
    const shadowAlpha = 0.34 * moveEnv;
    return {
        u,
        flightProgress,
        arcFactor: 0,
        paceOffsetX,
        paceOffsetY,
        offsetX,
        offsetY,
        steadyLiftY,
        steadyScale: 1,
        scaleX,
        scaleY,
        tiltAngle,
        shadowScale,
        shadowAlpha,
        stepPhase,
        forwardLean
    };
}
/**
 * Stationary `Idle Swim` frame (buoyant water bobbing / treading water) while a token has `movementAction: 'swim'`
 * (or the `swimming` status) outside flight/falling.
 * Uses two incommensurate water-wave harmonics (`ω₁ = 1.65`, `ω₂ = 2.67`) with zero phase pop at `phaseRad === 0`
 * and completely steady UI overlays (`steadyLiftY === 0`, `steadyScale === 1`).
 */
export function computeIdleSwimFrame(blendRaw, phaseRad = 0, { gridSize = 100, tokenSize = 100 } = {}) {
    const b = _smootherstep(Math.max(0, Math.min(1, Number(blendRaw) || 0)));
    const g = Math.max(20, Number(gridSize) || 100);
    const tsize = Math.max(20, Number(tokenSize) || g);
    const p = Number(phaseRad) || 0;
    const startEnv = p >= 0 && p < 0.35 ? _smootherstep(p / 0.35) : 1;
    const wave1 = Math.sin(p * 1.65);
    const wave2 = Math.sin(p * 2.67);
    const driftX = Math.sin(p * 1.65 - 1.05) * startEnv;
    const rollWave = Math.sin(p * 1.65 - 0.55) * startEnv;
    const offsetX = tsize * 0.012 * driftX * b;
    const offsetY = tsize * (0.024 * wave1 + 0.008 * wave2) * b;
    const scaleX = 1 + 0.013 * wave1 * b;
    const scaleY = 1 - 0.015 * wave1 * b;
    const tiltAngle = (2.1 * rollWave + 0.75 * wave2) * b;
    const shadowScale = 1 + 0.04 * b;
    const shadowAlpha = 0.22 * b;
    return {
        u: b,
        flightProgress: 0,
        arcFactor: 0,
        paceOffsetX: 0,
        paceOffsetY: 0,
        offsetX,
        offsetY,
        steadyLiftY: 0,
        steadyCenterY: 0,
        steadyScale: 1,
        scaleX,
        scaleY,
        tiltAngle,
        shadowScale,
        shadowAlpha,
        no3DLift: true
    };
}
/**
 * Pure frame evaluator for fluid swimming (`swim`, `u` ∈ [0..1]):
 *  - smooth hydrodynamic stroke-and-glide cadence (`surgePx`) with longer water-gliding acceleration/deceleration ramps;
 *  - S-curve perpendicular undulation (`wiggle`), gentle buoyancy rise/dip (`buoyancyBob`), and streamlined body tilt (`forwardLean + swimRoll`);
 *  - seamless bit-exact transitions with `computeIdleSwimFrame` (`startSwim` / `endSwim`) and across WASD cell boundaries.
 */
export function computeSwimFrame(uRaw, { dx = 100, dy = 0, gridSize = 100, tokenSize = 100, startSwim = 0, endSwim = 0, startSpeed = 0, endSpeed = 0, stepParity = 1, stepPhaseOffset = 0, continuousPhase = false, releaseU = -1, releaseProgress = 0, releaseVelocity = 1, releaseStepPhase = -1, targetEndStepPhase = -1, startLean } = {}) {
    const u = Math.max(0, Math.min(1, Number(uRaw) || 0));
    const g = Math.max(20, Number(gridSize) || 100);
    const tsize = Math.max(20, Number(tokenSize) || g);
    const dist = Math.hypot(dx, dy);
    const sSwim = Math.max(0, Math.min(1, Number(startSwim) || 0));
    const eSwim = Math.max(0, Math.min(1, Number(endSwim) || 0));
    const v0 = Math.max(0, Math.min(1.5, Number(startSpeed) || 0));
    const v1 = Math.max(0, Math.min(1.5, Number(endSpeed) || 0));
    const parity = (Number(stepParity) || 1) >= 0 ? 1 : -1;
    const rawCells = dist / g;
    const cells = Math.max(1, rawCells);
    const startHold = Math.min(1, v0);
    const endHold = Math.min(1, releaseU >= 0 ? 0 : v1);
    const phase0 = Math.max(0, Number(stepPhaseOffset) || 0);
    const isContinuous = Boolean(continuousPhase) || v0 > 0.05 || v1 > 0.05;
    if (dist < 4 || (u <= 0 && startHold <= 0.001) || (u >= 1 && endHold <= 0.001)) {
        const isEnd = u >= 1 && dist >= 4;
        const baseSwim = isEnd ? eSwim : sSwim;
        let restPhase = phase0;
        if (isEnd) {
            if (!isContinuous) {
                restPhase = Math.max(1, Math.round(rawCells));
            }
            else if (targetEndStepPhase > 0) {
                restPhase = targetEndStepPhase;
            }
            else {
                const refPhase = releaseStepPhase >= 0 ? releaseStepPhase : phase0;
                const minEnd = Math.ceil(refPhase + 0.05);
                restPhase = Math.max(minEnd, Math.round(phase0 + rawCells));
            }
        }
        return {
            u,
            flightProgress: isEnd ? 1 : 0,
            arcFactor: 0,
            paceOffsetX: 0,
            paceOffsetY: 0,
            offsetX: 0,
            offsetY: 0,
            steadyLiftY: 0,
            steadyCenterY: 0,
            steadyScale: 1,
            scaleX: 1,
            scaleY: 1,
            tiltAngle: 0,
            shadowScale: 1 + 0.04 * baseSwim,
            shadowAlpha: 0.22 * baseSwim,
            stepPhase: restPhase,
            forwardLean: 0,
            no3DLift: true
        };
    }
    const moveEnv = _computeMoveEnvelope(u, startHold, endHold, cells, 0.30, releaseU);
    const rampCells = 0.28;
    // 1) Fluid horizontal progress with smooth water glide inertia
    let flightProgress;
    if (releaseU >= 0 && releaseU < 0.98 && u > releaseU) {
        const span = Math.max(1e-4, 1 - releaseU);
        const remP = Math.max(0, 1 - releaseProgress);
        if (remP <= 1e-4) {
            flightProgress = 1;
        }
        else {
            const t = Math.max(0, Math.min(1, (u - releaseU) / span));
            const scaledV0 = Math.max(0.15, Math.min(1.6, (releaseVelocity * span) / remP));
            flightProgress = releaseProgress + remP * _hermiteProgress(t, scaledV0, 0, Math.max(0.25, cells * remP), rampCells);
        }
    }
    else {
        flightProgress = _hermiteProgress(u, v0, v1, cells, rampCells);
    }
    // 2) Continuous distance-proportional swim-stroke cadence (1 stroke per grid cell)
    let stepPhase;
    if (!isContinuous) {
        const steps = Math.max(1, Math.round(rawCells));
        stepPhase = u * steps;
    }
    else if (releaseU >= 0 && releaseU < 0.98 && u > releaseU && releaseStepPhase >= 0) {
        const projectedEnd = phase0 + rawCells;
        const minEnd = Math.ceil(releaseStepPhase + 0.05);
        const endPhase = targetEndStepPhase > 0
            ? targetEndStepPhase
            : Math.max(minEnd, Math.round(projectedEnd));
        const tRel = Math.max(0, Math.min(1, (u - releaseU) / Math.max(1e-4, 1 - releaseU)));
        stepPhase = releaseStepPhase + (endPhase - releaseStepPhase) * tRel;
    }
    else if (endHold < 0.5 && releaseU < 0) {
        const projectedEnd = phase0 + rawCells;
        const minEnd = Math.ceil(phase0 + 0.15);
        const endPhase = targetEndStepPhase > 0
            ? targetEndStepPhase
            : Math.max(minEnd, Math.round(projectedEnd));
        stepPhase = phase0 + u * (endPhase - phase0);
    }
    else {
        stepPhase = phase0 + u * rawCells;
    }
    const stepIdx = Math.floor(stepPhase);
    const localU = stepPhase - stepIdx; // [0..1) within the current swim stroke
    const footSign = ((stepIdx % 2 === 0) ? 1 : -1) * parity;
    // Monotonic stroke-and-glide surge along the heading (0 at localU = 0 and 1 for seamless WASD boundaries)
    const dirX = dist > 1e-4 ? dx / dist : 1;
    const dirY = dist > 1e-4 ? dy / dist : 0;
    const perpX = -dirY;
    const perpY = dirX;
    const distFactor = Math.min(1, dist / g);
    const surgeWave = Math.sin(localU * Math.PI * 2);
    const surgePx = -Math.min(g * 0.068, tsize * 0.064) * distFactor * surgeWave * moveEnv;
    const paceDelta = flightProgress - u;
    const paceOffsetX = dx * paceDelta + dirX * surgePx;
    const paceOffsetY = dy * paceDelta + dirY * surgePx;
    // 3) S-curve lateral undulation + gentle buoyancy bob
    const strokeSin = Math.sin(localU * Math.PI);
    const wiggleAmp = Math.min(g * 0.044, tsize * 0.040);
    const wiggle = footSign * wiggleAmp * strokeSin * moveEnv;
    const buoyancyBob = -Math.min(g * 0.028, tsize * 0.025) * surgeWave * moveEnv;
    const offsetX = paceOffsetX + perpX * wiggle;
    const offsetY = paceOffsetY + buoyancyBob + perpY * wiggle * 0.65;
    const steadyLiftY = paceOffsetY;
    // 4) Streamlined fluid breathing
    const scaleX = 1 + (-0.024 * surgeWave + 0.018 * strokeSin) * moveEnv;
    const scaleY = 1 + (0.028 * surgeWave - 0.016 * strokeSin) * moveEnv;
    // 5) Streamlined forward dive lean + soft alternating stroke roll
    const dirSign = Math.abs(dx) > 2 ? Math.sign(dx) : (dy < 0 ? 1 : -1);
    const targetForwardLean = dirSign * 4.2 * moveEnv;
    const hasStartLean = startHold > 0.05 && Number.isFinite(Number(startLean));
    const forwardLean = hasStartLean
        ? (Number(startLean) + (targetForwardLean - Number(startLean)) * _smootherstep(Math.min(1, u / 0.35)))
        : targetForwardLean;
    const swimRoll = footSign * 4.8 * strokeSin * moveEnv;
    const tiltAngle = forwardLean + swimRoll;
    // 6) Soft submerged water shadow
    const sU = _smootherstep(u);
    const swimBase = sSwim * (1 - sU) + eSwim * sU;
    const shadowScale = 1 + 0.04 * swimBase + 0.04 * moveEnv;
    const shadowAlpha = Math.max(0.22 * swimBase, 0.27 * moveEnv);
    return {
        u,
        flightProgress,
        arcFactor: 0,
        paceOffsetX,
        paceOffsetY,
        offsetX,
        offsetY,
        steadyLiftY,
        steadyCenterY: paceOffsetY,
        steadyScale: 1,
        scaleX,
        scaleY,
        tiltAngle,
        shadowScale,
        shadowAlpha,
        stepPhase,
        forwardLean,
        no3DLift: true
    };
}
/**
 * Pure frame evaluator for hand-over-hand climbing (`climb`, `u` ∈ [0..1]):
 *  - vertical reach stretch (`scaleY > 1 > scaleX`), rhythmic grip-and-pull cadence (`surgePx`),
 *    alternating shoulder lean (`climbRoll`), and tight wall-hug shadow;
 *  - C²-continuous across WASD cell boundaries with zero bounce.
 */
export function computeClimbFrame(uRaw, { dx = 100, dy = 0, gridSize = 100, tokenSize = 100, startSpeed = 0, endSpeed = 0, stepParity = 1, stepPhaseOffset = 0, continuousPhase = false, releaseU = -1, releaseProgress = 0, releaseVelocity = 1, releaseStepPhase = -1, targetEndStepPhase = -1, startLean } = {}) {
    const u = Math.max(0, Math.min(1, Number(uRaw) || 0));
    const g = Math.max(20, Number(gridSize) || 100);
    const tsize = Math.max(20, Number(tokenSize) || g);
    const dist = Math.hypot(dx, dy);
    const v0 = Math.max(0, Math.min(1.5, Number(startSpeed) || 0));
    const v1 = Math.max(0, Math.min(1.5, Number(endSpeed) || 0));
    const parity = (Number(stepParity) || 1) >= 0 ? 1 : -1;
    const rawCells = dist / g;
    const cells = Math.max(1, rawCells);
    const startHold = Math.min(1, v0);
    const endHold = Math.min(1, releaseU >= 0 ? 0 : v1);
    const phase0 = Math.max(0, Number(stepPhaseOffset) || 0);
    const isContinuous = Boolean(continuousPhase) || v0 > 0.05 || v1 > 0.05;
    if (dist < 4 || (u <= 0 && startHold <= 0.001) || (u >= 1 && endHold <= 0.001)) {
        const isEnd = u >= 1 && dist >= 4;
        let restPhase = phase0;
        if (isEnd) {
            if (!isContinuous) {
                restPhase = Math.max(1, Math.round(rawCells));
            }
            else if (targetEndStepPhase > 0) {
                restPhase = targetEndStepPhase;
            }
            else {
                const refPhase = releaseStepPhase >= 0 ? releaseStepPhase : phase0;
                const minEnd = Math.ceil(refPhase + 0.05);
                restPhase = Math.max(minEnd, Math.round(phase0 + rawCells));
            }
        }
        return {
            u,
            flightProgress: isEnd ? 1 : 0,
            arcFactor: 0,
            paceOffsetX: 0,
            paceOffsetY: 0,
            offsetX: 0,
            offsetY: 0,
            steadyLiftY: 0,
            steadyCenterY: 0,
            steadyScale: 1,
            scaleX: 1,
            scaleY: 1,
            tiltAngle: 0,
            shadowScale: 1,
            shadowAlpha: 0,
            stepPhase: restPhase,
            forwardLean: 0,
            no3DLift: true
        };
    }
    const moveEnv = _computeMoveEnvelope(u, startHold, endHold, cells, 0.26, releaseU);
    const rampCells = 0.20;
    let flightProgress;
    if (releaseU >= 0 && releaseU < 0.98 && u > releaseU) {
        const span = Math.max(1e-4, 1 - releaseU);
        const remP = Math.max(0, 1 - releaseProgress);
        if (remP <= 1e-4) {
            flightProgress = 1;
        }
        else {
            const t = Math.max(0, Math.min(1, (u - releaseU) / span));
            const scaledV0 = Math.max(0.15, Math.min(1.6, (releaseVelocity * span) / remP));
            flightProgress = releaseProgress + remP * _hermiteProgress(t, scaledV0, 0, Math.max(0.25, cells * remP), rampCells);
        }
    }
    else {
        flightProgress = _hermiteProgress(u, v0, v1, cells, rampCells);
    }
    let stepPhase;
    if (!isContinuous) {
        const steps = Math.max(1, Math.round(rawCells));
        stepPhase = u * steps;
    }
    else if (releaseU >= 0 && releaseU < 0.98 && u > releaseU && releaseStepPhase >= 0) {
        const projectedEnd = phase0 + rawCells;
        const minEnd = Math.ceil(releaseStepPhase + 0.05);
        const endPhase = targetEndStepPhase > 0
            ? targetEndStepPhase
            : Math.max(minEnd, Math.round(projectedEnd));
        const tRel = Math.max(0, Math.min(1, (u - releaseU) / Math.max(1e-4, 1 - releaseU)));
        stepPhase = releaseStepPhase + (endPhase - releaseStepPhase) * tRel;
    }
    else if (endHold < 0.5 && releaseU < 0) {
        const projectedEnd = phase0 + rawCells;
        const minEnd = Math.ceil(phase0 + 0.15);
        const endPhase = targetEndStepPhase > 0
            ? targetEndStepPhase
            : Math.max(minEnd, Math.round(projectedEnd));
        stepPhase = phase0 + u * (endPhase - phase0);
    }
    else {
        stepPhase = phase0 + u * rawCells;
    }
    const stepIdx = Math.floor(stepPhase);
    const localU = stepPhase - stepIdx;
    const footSign = ((stepIdx % 2 === 0) ? 1 : -1) * parity;
    // Monotonic grip-and-pull surge (0 at localU = 0 and 1 for seamless WASD boundaries)
    const dirX = dist > 1e-4 ? dx / dist : 1;
    const dirY = dist > 1e-4 ? dy / dist : 0;
    const perpX = -dirY;
    const perpY = dirX;
    const distFactor = Math.min(1, dist / g);
    const reachWave = Math.sin(localU * Math.PI * 2);
    const surgePx = -Math.min(g * 0.095, tsize * 0.088) * distFactor * reachWave * moveEnv;
    const paceDelta = flightProgress - u;
    const paceOffsetX = dx * paceDelta + dirX * surgePx;
    const paceOffsetY = dy * paceDelta + dirY * surgePx;
    const strokeSin = Math.sin(localU * Math.PI);
    const wiggleAmp = Math.min(g * 0.026, tsize * 0.024);
    const wiggle = footSign * wiggleAmp * strokeSin * moveEnv;
    const pullLiftY = -Math.min(g * 0.024, tsize * 0.022) * strokeSin * moveEnv;
    const offsetX = paceOffsetX + perpX * wiggle;
    const offsetY = paceOffsetY + pullLiftY + perpY * wiggle * 0.5;
    const steadyLiftY = paceOffsetY;
    // Vertical reach stretch (narrower X, taller Y, pulsing on reach vs. tuck)
    const scaleX = 1 - (0.042 + 0.026 * reachWave) * moveEnv;
    const scaleY = 1 + (0.058 + 0.032 * reachWave) * moveEnv;
    // Alternating hand-over-hand shoulder tilt
    const dirSign = Math.abs(dx) > 2 ? Math.sign(dx) : (dy < 0 ? 1 : -1);
    const targetForwardLean = dirSign * 1.4 * moveEnv;
    const hasStartLean = startHold > 0.05 && Number.isFinite(Number(startLean));
    const forwardLean = hasStartLean
        ? (Number(startLean) + (targetForwardLean - Number(startLean)) * _smootherstep(Math.min(1, u / 0.35)))
        : targetForwardLean;
    const climbRoll = footSign * 6.4 * strokeSin * moveEnv;
    const tiltAngle = forwardLean + climbRoll;
    const shadowScale = 1 - 0.14 * moveEnv;
    const shadowAlpha = 0.20 * moveEnv;
    return {
        u,
        flightProgress,
        arcFactor: 0,
        paceOffsetX,
        paceOffsetY,
        offsetX,
        offsetY,
        steadyLiftY,
        steadyCenterY: paceOffsetY,
        steadyScale: 1,
        scaleX,
        scaleY,
        tiltAngle,
        shadowScale,
        shadowAlpha,
        stepPhase,
        forwardLean,
        no3DLift: true
    };
}
/**
 * Pure frame evaluator for grounded "bulldozer" burrowing (`burrow`, `u` ∈ [0..1]):
 *  - low, sturdy forward push with heavy monotonic excavation surges (`surgePx`), alternating shoulder heaves (`digLean`),
 *    and volume-preserving digging squash/stretch at full size and opacity (no high-frequency jitter);
 *  - brief dive crouch on surface entry, elastic emerge hop on exit, and a dark earth-mound shadow;
 *  - seamless bit-exact continuity across held WASD cells (`startSpeed`, `endSpeed`, `stepParity`, `stepPhaseOffset`, `startLean`).
 */
export function computeBurrowFrame(uRaw, { dx = 100, dy = 0, gridSize = 100, tokenSize = 100, startSpeed = 0, endSpeed = 0, stepParity = 1, stepPhaseOffset = 0, continuousPhase = false, releaseU = -1, releaseProgress = 0, releaseVelocity = 1, releaseStepPhase = -1, targetEndStepPhase = -1, startLean } = {}) {
    const u = Math.max(0, Math.min(1, Number(uRaw) || 0));
    const g = Math.max(20, Number(gridSize) || 100);
    const tsize = Math.max(20, Number(tokenSize) || g);
    const dist = Math.hypot(dx, dy);
    const v0 = Math.max(0, Math.min(1.5, Number(startSpeed) || 0));
    const v1 = Math.max(0, Math.min(1.5, Number(endSpeed) || 0));
    const parity = (Number(stepParity) || 1) >= 0 ? 1 : -1;
    const rawCells = dist / g;
    const cells = Math.max(1, rawCells);
    const startHold = Math.min(1, v0);
    const endHold = Math.min(1, releaseU >= 0 ? 0 : v1);
    const phase0 = Math.max(0, Number(stepPhaseOffset) || 0);
    const isContinuous = Boolean(continuousPhase) || v0 > 0.05 || v1 > 0.05;
    if (dist < 4 || (u <= 0 && startHold <= 0.001) || (u >= 1 && endHold <= 0.001)) {
        const isEnd = u >= 1 && dist >= 4;
        let restPhase = phase0;
        if (isEnd) {
            if (!isContinuous) {
                restPhase = Math.max(1, Math.round(rawCells));
            }
            else if (targetEndStepPhase > 0) {
                restPhase = targetEndStepPhase;
            }
            else {
                const refPhase = releaseStepPhase >= 0 ? releaseStepPhase : phase0;
                const minEnd = Math.ceil(refPhase + 0.05);
                restPhase = Math.max(minEnd, Math.round(phase0 + rawCells));
            }
        }
        return {
            u,
            flightProgress: isEnd ? 1 : 0,
            arcFactor: 0,
            paceOffsetX: 0,
            paceOffsetY: 0,
            offsetX: 0,
            offsetY: 0,
            steadyLiftY: 0,
            steadyCenterY: 0,
            steadyScale: 1,
            scaleX: 1,
            scaleY: 1,
            tiltAngle: 0,
            shadowScale: 1,
            shadowAlpha: 0,
            stepPhase: restPhase,
            forwardLean: 0,
            no3DLift: true
        };
    }
    const depthEnv = _computeMoveEnvelope(u, startHold, endHold, cells, 0.28, releaseU);
    const rampCells = 0.24;
    let flightProgress;
    if (releaseU >= 0 && releaseU < 0.98 && u > releaseU) {
        const span = Math.max(1e-4, 1 - releaseU);
        const remP = Math.max(0, 1 - releaseProgress);
        if (remP <= 1e-4) {
            flightProgress = 1;
        }
        else {
            const t = Math.max(0, Math.min(1, (u - releaseU) / span));
            const scaledV0 = Math.max(0.15, Math.min(1.6, (releaseVelocity * span) / remP));
            flightProgress = releaseProgress + remP * _hermiteProgress(t, scaledV0, 0, Math.max(0.25, cells * remP), rampCells);
        }
    }
    else {
        flightProgress = _hermiteProgress(u, v0, v1, cells, rampCells);
    }
    let stepPhase;
    if (!isContinuous) {
        const steps = Math.max(1, Math.round(rawCells));
        stepPhase = u * steps;
    }
    else if (releaseU >= 0 && releaseU < 0.98 && u > releaseU && releaseStepPhase >= 0) {
        const projectedEnd = phase0 + rawCells;
        const minEnd = Math.ceil(releaseStepPhase + 0.05);
        const endPhase = targetEndStepPhase > 0
            ? targetEndStepPhase
            : Math.max(minEnd, Math.round(projectedEnd));
        const tRel = Math.max(0, Math.min(1, (u - releaseU) / Math.max(1e-4, 1 - releaseU)));
        stepPhase = releaseStepPhase + (endPhase - releaseStepPhase) * tRel;
    }
    else if (endHold < 0.5 && releaseU < 0) {
        const projectedEnd = phase0 + rawCells;
        const minEnd = Math.ceil(phase0 + 0.15);
        const endPhase = targetEndStepPhase > 0
            ? targetEndStepPhase
            : Math.max(minEnd, Math.round(projectedEnd));
        stepPhase = phase0 + u * (endPhase - phase0);
    }
    else {
        stepPhase = phase0 + u * rawCells;
    }
    const stepIdx = Math.floor(stepPhase);
    const localU = stepPhase - stepIdx;
    const footSign = ((stepIdx % 2 === 0) ? 1 : -1) * parity;
    // Heavy monotonic bulldozer surge along travel direction (0 at localU = 0 and 1 for seamless WASD)
    const dirX = dist > 1e-4 ? dx / dist : 1;
    const dirY = dist > 1e-4 ? dy / dist : 0;
    const perpX = -dirY;
    const perpY = dirX;
    const distFactor = Math.min(1, dist / g);
    const digWave = Math.sin(localU * Math.PI * 2);
    const surgePx = -Math.min(g * 0.105, tsize * 0.095) * distFactor * digWave * depthEnv;
    const paceDelta = flightProgress - u;
    const paceOffsetX = dx * paceDelta + dirX * surgePx;
    const paceOffsetY = dy * paceDelta + dirY * surgePx;
    // Dive crouch impulse on surface entry and elastic pop-out hop on surface exit
    const diveSpan = Math.min(0.24, 0.26 / cells);
    const divePulse = (1 - startHold) * (u < diveSpan ? Math.sin((u / Math.max(1e-4, diveSpan)) * Math.PI) : 0);
    const emergeSpan = Math.min(0.26, 0.28 / cells);
    const effEmergeSpan = releaseU >= 0 ? Math.min(emergeSpan, Math.max(0.06, 1 - releaseU)) : emergeSpan;
    const emergeStart = 1 - effEmergeSpan;
    let emergeHop = 0;
    if (endHold < 0.5 && u > emergeStart) {
        const tEm = Math.max(0, Math.min(1, (u - emergeStart) / Math.max(1e-4, effEmergeSpan)));
        emergeHop = (1 - endHold) * Math.sin(tEm * Math.PI) * Math.cos(tEm * Math.PI * 0.5);
    }
    // Low grounded stance + alternating lateral scoop heave (no jitter)
    const strokeSin = Math.sin(localU * Math.PI);
    const sinkY = Math.min(g * 0.055, tsize * 0.050) * depthEnv;
    const emergeLiftY = -Math.min(g * 0.085, tsize * 0.078) * emergeHop;
    const wiggleAmp = Math.min(g * 0.026, tsize * 0.024);
    const wiggle = footSign * wiggleAmp * strokeSin * depthEnv;
    const offsetX = paceOffsetX + perpX * wiggle;
    const offsetY = paceOffsetY + sinkY + emergeLiftY + perpY * wiggle * 0.45;
    // Full-size volume-preserving digging compression & power push
    const digCompress = -digWave;
    const scaleX = 1 + (0.045 + 0.040 * digCompress) * depthEnv + 0.06 * divePulse - 0.05 * emergeHop;
    const scaleY = 1 + (-0.050 - 0.042 * digCompress) * depthEnv - 0.07 * divePulse + 0.10 * emergeHop;
    // Forward burrowing lean + alternating heavy shoulder heave
    const dirSign = Math.abs(dx) > 2 ? Math.sign(dx) : (dy < 0 ? 1 : -1);
    const targetForwardLean = dirSign * 3.8 * depthEnv;
    const hasStartLean = startHold > 0.05 && Number.isFinite(Number(startLean));
    const forwardLean = hasStartLean
        ? (Number(startLean) + (targetForwardLean - Number(startLean)) * _smootherstep(Math.min(1, u / 0.35)))
        : targetForwardLean;
    const digLean = footSign * 6.8 * strokeSin * (0.75 + 0.25 * strokeSin) * depthEnv;
    const tiltAngle = forwardLean + digLean + dirSign * 4.5 * divePulse;
    const shadowScale = 1 + 0.18 * depthEnv;
    const shadowAlpha = 0.40 * depthEnv;
    return {
        u,
        flightProgress,
        arcFactor: 0,
        paceOffsetX,
        paceOffsetY,
        offsetX,
        offsetY,
        steadyLiftY: paceOffsetY,
        steadyCenterY: paceOffsetY,
        steadyScale: 1,
        scaleX,
        scaleY,
        tiltAngle,
        shadowScale,
        shadowAlpha,
        stepPhase,
        forwardLean,
        no3DLift: true
    };
}
/* --------------------- Soft Ground Shadow & Token State Management --------------------- */
const _activeJumpTokens = new Set();
const _hoveringTokens = new Set();
const _elevAnimatingTokens = new Set();
const _perspectiveTokens = new Set();
let _hoverTickerAttached = false;
let _lastHoverTickMs = 0;
let _softShadowTex = null;
let _currentObserverElevation = 0;
let _targetObserverElevation = 0;
let _appliedAltitudeCameraZoom = 1;
let _primaryObserverToken = null;
let _observerElevationOverride = null;
const _dofElevBlurCache = new Map();
const _pacedTokenCenterScratch = { x: 0, y: 0 };
function _readTokenRawElevation(token) {
    if (!token)
        return 0;
    const srcElev = Number(token?.document?._source?.elevation);
    if (Number.isFinite(srcElev))
        return srcElev;
    const docElev = Number(token?.document?.elevation ?? token?.elevation ?? 0);
    return Number.isFinite(docElev) ? docElev : 0;
}
function _getTokenVisualElevation(token) {
    if (!token)
        return 0;
    if (Number.isFinite(token._ssJumpState?.elevation))
        return Number(token._ssJumpState.elevation);
    if (Number.isFinite(token._ssVisualElevation))
        return Number(token._ssVisualElevation);
    return _readTokenRawElevation(token);
}
function _getActiveObserverToken() {
    const controlled = globalThis.canvas?.tokens?.controlled;
    if (!Array.isArray(controlled) || controlled.length === 0)
        return null;
    return (_primaryObserverToken && !_primaryObserverToken.destroyed && controlled.includes(_primaryObserverToken))
        ? _primaryObserverToken
        : controlled[controlled.length - 1];
}
function _resolveBaseScale(token) {
    if (token?._ssJumpState?.baseScaleX != null && token?._ssJumpState?.baseScaleY != null) {
        return { x: token._ssJumpState.baseScaleX, y: token._ssJumpState.baseScaleY };
    }
    if (token?._ssPerspState?.baseScaleX != null && token?._ssPerspState?.baseScaleY != null) {
        return { x: token._ssPerspState.baseScaleX, y: token._ssPerspState.baseScaleY };
    }
    if (token?._ssBaseScaleX != null && token?._ssBaseScaleY != null) {
        return { x: token._ssBaseScaleX, y: token._ssBaseScaleY };
    }
    const sx = token?.mesh?.scale?.x ?? 1;
    const sy = token?.mesh?.scale?.y ?? 1;
    if (token) {
        token._ssBaseScaleX = sx;
        token._ssBaseScaleY = sy;
    }
    return { x: sx, y: sy };
}
/**
 * Resolve the target viewpoint altitude (`observerElevation`):
 * equals the elevation of the currently controlled token (`canvas.tokens.controlled`),
 * or the base floor elevation of the currently viewed scene level (`getViewedLevelBaseElevation()`) when none is selected.
 */
export function getTargetObserverElevation() {
    if (_observerElevationOverride !== null && Number.isFinite(_observerElevationOverride)) {
        return _observerElevationOverride;
    }
    const tok = _getActiveObserverToken();
    return tok ? _readTokenRawElevation(tok) : getViewedLevelBaseElevation();
}
/** Get the current (smoothly interpolated) observer viewpoint elevation in scene units (feet). */
export function getObserverElevation() {
    return _currentObserverElevation;
}
/** Set an explicit observer elevation override (or `null` to automatically track the controlled token). */
export function setObserverElevation(elevation, { immediate = true } = {}) {
    _observerElevationOverride = (elevation !== null && Number.isFinite(Number(elevation))) ? Number(elevation) : null;
    syncElevationPerspective({ immediate });
    return _currentObserverElevation;
}
function _getSoftShadowTexture() {
    if (_softShadowTex)
        return _softShadowTex;
    try {
        if (typeof document === 'undefined' || typeof PIXI === 'undefined')
            return null;
        const size = 128;
        const cv = document.createElement('canvas');
        cv.width = size;
        cv.height = size;
        const ctx = cv.getContext('2d');
        if (!ctx)
            return null;
        const r = size * 0.5;
        const grad = ctx.createRadialGradient(r, r, r * 0.08, r, r, r);
        grad.addColorStop(0.0, 'rgba(0, 0, 0, 0.78)');
        grad.addColorStop(0.45, 'rgba(0, 0, 0, 0.48)');
        grad.addColorStop(0.78, 'rgba(0, 0, 0, 0.14)');
        grad.addColorStop(1.0, 'rgba(0, 0, 0, 0.0)');
        ctx.fillStyle = grad;
        ctx.fillRect(0, 0, size, size);
        _softShadowTex = PIXI.Texture.from(cv);
        return _softShadowTex;
    }
    catch {
        return null;
    }
}
function _ensureJumpShadow(token) {
    if (!canvas?.primary || typeof PIXI === 'undefined')
        return null;
    let shadow = token._ssJumpShadow;
    if (shadow && !shadow.destroyed)
        return shadow;
    const grid = canvas?.grid?.size ?? 100;
    const w = Math.max(24, (token.document?.width ?? 1) * grid);
    const h = Math.max(24, (token.document?.height ?? 1) * grid);
    const tex = _getSoftShadowTexture();
    if (tex && typeof PIXI.Sprite === 'function') {
        shadow = new PIXI.Sprite(tex);
        shadow.anchor?.set?.(0.5, 0.5);
        shadow._ssBaseW = w * 0.84;
        shadow._ssBaseH = h * 0.60;
        shadow.width = shadow._ssBaseW;
        shadow.height = shadow._ssBaseH;
    }
    else {
        shadow = new PIXI.Graphics();
        const rx = w * 0.38;
        const ry = h * 0.27;
        shadow.beginFill(0x000000, 0.45);
        if (typeof shadow.drawEllipse === 'function')
            shadow.drawEllipse(0, 0, rx * 1.18, ry * 1.18);
        else
            shadow.drawRect?.(-rx * 1.18, -ry * 1.18, rx * 2.36, ry * 2.36);
        shadow.endFill();
        shadow.beginFill(0x000000, 0.65);
        if (typeof shadow.drawEllipse === 'function')
            shadow.drawEllipse(0, 0, rx * 0.82, ry * 0.82);
        else
            shadow.drawRect?.(-rx * 0.82, -ry * 0.82, rx * 1.64, ry * 1.64);
        shadow.endFill();
    }
    shadow.name = 'showstopperShadow';
    shadow.eventMode = 'none';
    shadow.interactiveChildren = false;
    try {
        const layers = foundry?.canvas?.groups?.PrimaryCanvasGroup?.SORT_LAYERS;
        if (layers)
            shadow.sortLayer = layers.TOKENS;
    }
    catch { /* fallback */ }
    shadow.elevation = getViewedLevelBaseElevation();
    shadow.sort = (token.document?.sort ?? 0) - 1;
    shadow.zIndex = (token.zIndex ?? 0) - 1;
    canvas.primary.addChild(shadow);
    token._ssJumpShadow = shadow;
    return shadow;
}
function _syncJumpShadowElevation(shadow, token, floorElev, sortOverride) {
    if (!shadow || shadow.destroyed)
        return;
    const targetElev = Number.isFinite(floorElev) ? floorElev : getViewedLevelBaseElevation();
    if (shadow.elevation !== targetElev) {
        shadow.elevation = targetElev;
        if (shadow.parent && 'sortDirty' in shadow.parent) {
            shadow.parent.sortDirty = true;
        }
    }
    const targetSort = sortOverride !== undefined && Number.isFinite(sortOverride)
        ? sortOverride
        : ((token?.document?.sort ?? 0) - 1);
    if (shadow.sort !== targetSort) {
        shadow.sort = targetSort;
        if (shadow.parent && 'sortDirty' in shadow.parent) {
            shadow.parent.sortDirty = true;
        }
    }
    shadow.zIndex = (token?.zIndex ?? 0) - 1;
}
function _hideJumpShadow(token) {
    const shadow = token?._ssJumpShadow;
    if (!shadow || shadow.destroyed)
        return;
    shadow.visible = false;
    shadow.alpha = 0;
}
function _destroyJumpShadow(token) {
    const shadow = token?._ssJumpShadow;
    if (!shadow)
        return;
    token._ssJumpShadow = null;
    try {
        if (!shadow.destroyed) {
            shadow.removeFromParent?.();
            shadow.parent?.removeChild?.(shadow);
            shadow.destroy?.();
            shadow.destroyed = true;
        }
    }
    catch { /* ignore */ }
}
function _getCameraCenter() {
    const pivot = globalThis.canvas?.stage?.pivot;
    if (pivot && Number.isFinite(pivot.x) && Number.isFinite(pivot.y)) {
        return { x: Number(pivot.x), y: Number(pivot.y) };
    }
    return null;
}
let _emptyHitAreaSingleton = null;
function _getEmptyHitArea() {
    if (_emptyHitAreaSingleton)
        return _emptyHitAreaSingleton;
    const RectCls = globalThis.PIXI?.Rectangle;
    _emptyHitAreaSingleton = RectCls
        ? new RectCls(0, 0, 0, 0)
        : { x: 0, y: 0, width: 0, height: 0, contains() { return false; } };
    return _emptyHitAreaSingleton;
}
function _setSubContainerBoxTransform(sub, x, y, scale) {
    if (!sub || sub.destroyed)
        return;
    if (sub.position?.set) {
        sub.position.set(x, y);
    }
    if (sub.x !== x)
        sub.x = x;
    if (sub.y !== y)
        sub.y = y;
    sub.scale?.set?.(scale, scale);
}
/**
 * Check whether point `(px, py)` (in `Token`-local coordinates) hits a clickable icon inside `token.effects`
 * (e.g. `dnd5e`'s native `falling.svg` icon from `Token5e#_drawEffect` -> `plummet()`),
 * preventing `PIXI.EventBoundary.hitPruneFn` from pruning clicks on status icons even on circular/hex tokens.
 */
function _effectsInteractiveIconContainsLocal(token, px, py) {
    const eff = token?.effects;
    if (!eff || eff.destroyed || eff.visible === false || (eff.alpha ?? 1) <= 0.01)
        return false;
    const kids = eff.children;
    if (!Array.isArray(kids) || kids.length === 0)
        return false;
    const ex = Number(eff.x) || 0;
    const ey = Number(eff.y) || 0;
    const esx = Number(eff.scale?.x) || 1;
    const esy = Number(eff.scale?.y) || 1;
    for (let i = 0; i < kids.length; i++) {
        const k = kids[i];
        if (!k || k.destroyed || k.visible === false)
            continue;
        if (k.eventMode !== 'static' && k.eventMode !== 'dynamic')
            continue;
        const kw = (Number(k.width) || 24) * esx;
        const kh = (Number(k.height) || 24) * esy;
        const kx = ex + (Number(k.x) || 0) * esx - (Number(k.anchor?.x) || 0) * kw;
        const ky = ey + (Number(k.y) || 0) * esy - (Number(k.anchor?.y) || 0) * kh;
        if (px >= kx - 2 && px <= kx + kw + 2 && py >= ky - 2 && py <= ky + kh + 2) {
            return true;
        }
    }
    return false;
}
function _attachEffectsAwareContains(hitShape, token) {
    if (!hitShape || hitShape._ssEffectsAwareToken === token)
        return hitShape;
    const protoContains = hitShape._ssRawContains
        ?? Object.getPrototypeOf(hitShape)?.contains
        ?? hitShape.contains;
    if (typeof protoContains !== 'function')
        return hitShape;
    hitShape._ssRawContains = protoContains;
    hitShape._ssEffectsAwareToken = token;
    hitShape.contains = function (px, py) {
        return Boolean(protoContains.call(this, px, py)) || _effectsInteractiveIconContainsLocal(token, px, py);
    };
    return hitShape;
}
/**
 * Synchronize the token's interactive PIXI `token.hitArea` (without mutating logical `token.shape`)
 * with its rendered screen offset `(localX, localY)` and elevation-perspective `boxScale`.
 */
function _syncTokenVisualHitbox(token, localX, localY, boxScale, tokenW, tokenH, occlusionAlpha) {
    if (!token || token.destroyed)
        return;
    if (occlusionAlpha <= 0.01) {
        if (token._ssOrigHitArea === undefined && !token.shape && token.hitArea) {
            token._ssOrigHitArea = token.hitArea;
        }
        token._ssHitboxOffset = null;
        const prevRect = token._ssHitboxRect;
        if (prevRect) {
            prevRect.x = localX;
            prevRect.y = localY;
            prevRect.width = 0;
            prevRect.height = 0;
            prevRect.scale = boxScale;
            prevRect.occluded = true;
        }
        else {
            token._ssHitboxRect = { x: localX, y: localY, width: 0, height: 0, scale: boxScale, occluded: true };
        }
        token._ssLastHitArea = null;
        token.hitArea = _getEmptyHitArea();
        return;
    }
    const isNeutral = Math.abs(localX) <= 0.05 && Math.abs(localY) <= 0.05 && Math.abs(boxScale - 1) <= 0.001;
    if (isNeutral) {
        token._ssHitboxOffset = null;
        token._ssHitboxRect = null;
        token._ssLastHitArea = null;
        if (token.shape) {
            token.hitArea = token.shape;
        }
        else if (token._ssOrigHitArea !== undefined) {
            token.hitArea = token._ssOrigHitArea;
            token._ssOrigHitArea = undefined;
        }
        return;
    }
    if (token._ssOrigHitArea === undefined && !token.shape && token.hitArea) {
        token._ssOrigHitArea = token.hitArea;
    }
    const scaledW = tokenW * boxScale;
    const scaledH = tokenH * boxScale;
    const prevRect = token._ssHitboxRect;
    const animMove = Boolean(token._ssActiveMoveAnim);
    const posTol = animMove ? 6 : 0.001;
    const sizeTol = animMove ? 6 : 0.001;
    const scaleTol = animMove ? 0.025 : 0.0005;
    const sameGeometry = Boolean(prevRect &&
        !prevRect.occluded &&
        token._ssLastHitArea &&
        token.hitArea === token._ssLastHitArea &&
        Math.abs(prevRect.x - localX) <= posTol &&
        Math.abs(prevRect.y - localY) <= posTol &&
        Math.abs(prevRect.width - scaledW) <= sizeTol &&
        Math.abs(prevRect.height - scaledH) <= sizeTol &&
        Math.abs(prevRect.scale - boxScale) <= scaleTol);
    const offX = localX + (scaledW - tokenW) * 0.5;
    const offY = localY + (scaledH - tokenH) * 0.5;
    if (token._ssHitboxOffset) {
        token._ssHitboxOffset.x = offX;
        token._ssHitboxOffset.y = offY;
    }
    else {
        token._ssHitboxOffset = { x: offX, y: offY };
    }
    if (sameGeometry)
        return;
    if (prevRect) {
        prevRect.x = localX;
        prevRect.y = localY;
        prevRect.width = scaledW;
        prevRect.height = scaledH;
        prevRect.scale = boxScale;
        prevRect.occluded = false;
    }
    else {
        token._ssHitboxRect = {
            x: localX,
            y: localY,
            width: scaledW,
            height: scaledH,
            scale: boxScale,
            occluded: false
        };
    }
    const baseShape = token.shape;
    if (baseShape && Array.isArray(baseShape.points)) {
        const srcPts = baseShape.points;
        let poly = token._ssHitPolygon;
        if (!poly || poly.constructor !== baseShape.constructor) {
            poly = new baseShape.constructor(new Array(srcPts.length).fill(0));
            token._ssHitPolygon = poly;
        }
        const pts = poly.points;
        pts.length = srcPts.length;
        for (let i = 0; i < srcPts.length; i += 2) {
            pts[i] = localX + srcPts[i] * boxScale;
            pts[i + 1] = localY + srcPts[i + 1] * boxScale;
        }
        poly.clearCache?.();
        token.hitArea = _attachEffectsAwareContains(poly, token);
        token._ssLastHitArea = token.hitArea;
        return;
    }
    if (baseShape && typeof baseShape.radius === 'number') {
        let circle = token._ssHitCircle;
        if (!circle || circle.constructor !== baseShape.constructor) {
            circle = new baseShape.constructor(0, 0, 1);
            token._ssHitCircle = circle;
        }
        circle.x = localX + (Number(baseShape.x) || 0) * boxScale;
        circle.y = localY + (Number(baseShape.y) || 0) * boxScale;
        circle.radius = baseShape.radius * boxScale;
        token.hitArea = _attachEffectsAwareContains(circle, token);
        token._ssLastHitArea = token.hitArea;
        return;
    }
    if (baseShape && typeof baseShape.width === 'number' && typeof baseShape.height === 'number') {
        let box = token._ssHitBox;
        if (!box || box.constructor !== baseShape.constructor) {
            box = new baseShape.constructor(0, 0, 1, 1);
            token._ssHitBox = box;
        }
        box.x = localX + (Number(baseShape.x) || 0) * boxScale;
        box.y = localY + (Number(baseShape.y) || 0) * boxScale;
        box.width = baseShape.width * boxScale;
        box.height = baseShape.height * boxScale;
        token.hitArea = _attachEffectsAwareContains(box, token);
        token._ssLastHitArea = token.hitArea;
        return;
    }
    let fb = token._ssHitFallbackRect;
    if (!fb) {
        const RectCls = globalThis.PIXI?.Rectangle;
        fb = RectCls
            ? new RectCls(0, 0, 1, 1)
            : {
                x: 0,
                y: 0,
                width: 1,
                height: 1,
                contains(px, py) {
                    return px >= this.x && px <= this.x + this.width && py >= this.y && py <= this.y + this.height;
                }
            };
        token._ssHitFallbackRect = fb;
    }
    fb.x = localX;
    fb.y = localY;
    fb.width = scaledW;
    fb.height = scaledH;
    token.hitArea = _attachEffectsAwareContains(fb, token);
    token._ssLastHitArea = token.hitArea;
}
/**
 * Get the current world-space bounds of the token's visual hitbox on the canvas (accounting for elevation, hover/fall lift,
 * 3D camera parallax, and `worldScale` elevation scaling).
 */
export function getTokenVisualBounds(token) {
    const grid = globalThis.canvas?.grid?.size ?? 100;
    const docX = Number(token?.position?.x ?? token?.document?.x) || 0;
    const docY = Number(token?.position?.y ?? token?.document?.y) || 0;
    const w = Number(token?.w) || ((Math.abs(token?.document?.width ?? 1) || 1) * grid);
    const h = Number(token?.h) || ((Math.abs(token?.document?.height ?? 1) || 1) * grid);
    const hb = token?._ssHitboxRect;
    if (!hb) {
        return {
            x: docX,
            y: docY,
            width: w,
            height: h,
            centerX: docX + w * 0.5,
            centerY: docY + h * 0.5,
            scale: 1,
            occluded: false
        };
    }
    const vx = docX + hb.x;
    const vy = docY + hb.y;
    return {
        x: vx,
        y: vy,
        width: hb.width,
        height: hb.height,
        centerX: vx + hb.width * 0.5,
        centerY: vy + hb.height * 0.5,
        scale: hb.scale,
        occluded: Boolean(hb.occluded)
    };
}
function _isTokenHiddenFromViewer(token) {
    if (!token?.document?.hidden)
        return false;
    return !Boolean(globalThis.game?.user?.isGM);
}
function _getHiddenTokenAlphaMult(token) {
    if (!token?.document?.hidden)
        return 1;
    return globalThis.game?.user?.isGM ? 0.5 : 0;
}
function _applyTokenOcclusionAlpha(token, occlusionAlpha, centerOffX = 0, centerOffY = 0, boxScale = 1) {
    if (!token || token.destroyed)
        return;
    const clamped = Math.max(0, Math.min(1, Number.isFinite(occlusionAlpha) ? occlusionAlpha : 1));
    token._ssOcclusionAlpha = clamped;
    const docAlpha = Number.isFinite(Number(token.document?.alpha)) ? Number(token.document.alpha) : 1;
    const hiddenFromViewer = _isTokenHiddenFromViewer(token);
    const hiddenAlphaMult = _getHiddenTokenAlphaMult(token);
    const mesh = token.mesh;
    if (mesh && !mesh.destroyed) {
        mesh.alpha = docAlpha * hiddenAlphaMult * clamped;
        mesh.visible = clamped > 0.01 && (token.visible ?? true) && !hiddenFromViewer;
    }
    const cv = globalThis.canvas;
    const grid = cv?.grid?.size ?? 100;
    const tokenW = Number(token.w) || ((Math.abs(token.document?.width ?? 1) || 1) * grid);
    const tokenH = Number(token.h) || ((Math.abs(token.document?.height ?? 1) || 1) * grid);
    const s = Math.max(0.1, Number.isFinite(boxScale) ? boxScale : 1);
    const localX = tokenW * 0.5 * (1 - s) + centerOffX;
    const localY = tokenH * 0.5 * (1 - s) + centerOffY;
    _syncTokenVisualHitbox(token, localX, localY, s, tokenW, tokenH, clamped);
    const subVisible = clamped > 0.01;
    const borderThickness = globalThis.CONFIG?.Canvas?.objectBorderThickness ?? 4;
    const uiScale = cv?.dimensions?.uiScale ?? 1;
    const labelMargin = borderThickness * 0.75 * uiScale;
    const centerLocalX = tokenW * 0.5 + centerOffX;
    if (token.tooltip && !token.tooltip.destroyed) {
        token.tooltip.alpha = clamped;
        const tooltipY = localY - labelMargin;
        if (token.tooltip.position?.set)
            token.tooltip.position.set(centerLocalX, tooltipY);
        if (token.tooltip.x !== centerLocalX)
            token.tooltip.x = centerLocalX;
        if (token.tooltip.y !== tooltipY)
            token.tooltip.y = tooltipY;
        if (token.levelIndicator && !token.levelIndicator.destroyed) {
            token.levelIndicator.alpha = clamped;
            token.levelIndicator.x = centerLocalX;
            token.levelIndicator.y = tooltipY - (token.tooltip.text ? (token.tooltip.height || 0) : 0);
        }
    }
    else if (token.levelIndicator && !token.levelIndicator.destroyed) {
        token.levelIndicator.alpha = clamped;
    }
    if (token.nameplate && !token.nameplate.destroyed) {
        token.nameplate.alpha = clamped;
        const nameplateY = localY + tokenH * s + labelMargin;
        if (token.nameplate.position?.set)
            token.nameplate.position.set(centerLocalX, nameplateY);
        if (token.nameplate.x !== centerLocalX)
            token.nameplate.x = centerLocalX;
        if (token.nameplate.y !== nameplateY)
            token.nameplate.y = nameplateY;
    }
    if (token.effects && !token.effects.destroyed) {
        token.effects.alpha = clamped;
        token.effects.visible = subVisible;
        _setSubContainerBoxTransform(token.effects, localX, localY, s);
    }
    if (token.border && !token.border.destroyed) {
        token.border.alpha = clamped;
        _setSubContainerBoxTransform(token.border, localX, localY, s);
    }
    if (token.bars && !token.bars.destroyed) {
        token.bars.alpha = clamped;
        _setSubContainerBoxTransform(token.bars, localX, localY, s);
    }
    if (token.targetArrows && !token.targetArrows.destroyed) {
        token.targetArrows.alpha = clamped;
        _setSubContainerBoxTransform(token.targetArrows, localX, localY, s);
    }
    if (token.targetPips && !token.targetPips.destroyed) {
        token.targetPips.alpha = clamped;
        _setSubContainerBoxTransform(token.targetPips, localX, localY, s);
    }
    const tokenHud = cv?.hud?.token;
    if (tokenHud?.rendered && tokenHud.object === token && typeof tokenHud.setPosition === 'function') {
        const lastHud = token._ssLastHudSync;
        if (!lastHud ||
            Math.abs(lastHud.x - localX) > 0.35 ||
            Math.abs(lastHud.y - localY) > 0.35 ||
            Math.abs(lastHud.s - s) > 0.003) {
            token._ssLastHudSync = { x: localX, y: localY, s };
            try {
                tokenHud.setPosition();
            }
            catch { /* ignore */ }
        }
    }
}
let _inInternalAltitudePan = false;
let _pendingFinalAltitudePanSync = false;
function _markCanvasMasksDirty(cv) {
    const masks = cv?.masks;
    if (masks) {
        if (masks.vision)
            masks.vision.renderDirty = true;
        if (masks.occlusion)
            masks.occlusion.renderDirty = true;
        if (masks.depth)
            masks.depth.renderDirty = true;
        if (masks.darknessLevel)
            masks.darknessLevel.renderDirty = true;
    }
    if (cv?.primary && 'renderDirty' in cv.primary) {
        cv.primary.renderDirty = true;
    }
}
function _flushFinalAltitudePanSync() {
    if (!_pendingFinalAltitudePanSync)
        return;
    _pendingFinalAltitudePanSync = false;
    const cv = globalThis.canvas;
    if (!canZoomZoomStage(cv))
        return;
    _markCanvasMasksDirty(cv);
    _inInternalAltitudePan = true;
    try {
        cv.pan({
            x: cv.stage.pivot.x,
            y: cv.stage.pivot.y,
            scale: Number(cv.stage.scale.x) || 1,
            __sstInternal: true
        });
    }
    catch { /* ignore */ }
    finally {
        _inInternalAltitudePan = false;
    }
}
let _airborneCameraTarget = null;
let _airborneCameraPendingToken = null;
let _airborneCameraMicrotaskQueued = false;
function _getViewportScreenSize(cv) {
    const dims = cv?.screenDimensions;
    if (Array.isArray(dims) && Number(dims[0]) > 0 && Number(dims[1]) > 0) {
        return { width: Number(dims[0]), height: Number(dims[1]) };
    }
    const screen = cv?.app?.screen ?? cv?.app?.renderer?.screen;
    if (screen && Number(screen.width) > 0 && Number(screen.height) > 0) {
        return { width: Number(screen.width), height: Number(screen.height) };
    }
    if (typeof window !== 'undefined' && window.innerWidth > 0 && window.innerHeight > 0) {
        return { width: window.innerWidth, height: window.innerHeight };
    }
    return null;
}
function _getRightSidebarOcclusionPx(viewportWidth) {
    try {
        if (typeof document === 'undefined')
            return 0;
        const sidebar = document.getElementById('sidebar');
        if (!sidebar)
            return 0;
        if (sidebar.classList?.contains('collapsed'))
            return 0;
        const rect = sidebar.getBoundingClientRect?.();
        if (!rect || !(rect.width > 0) || !(rect.height > 0))
            return 0;
        if (rect.left > viewportWidth * 0.5 && rect.width < viewportWidth * 0.45) {
            return Math.max(0, Math.min(viewportWidth * 0.4, viewportWidth - rect.left));
        }
    }
    catch { /* ignore in headless environments */ }
    return 0;
}
function _cancelExternalCameraPan(cv, cancelPanXY, cancelScale) {
    if (!cancelPanXY && !cancelScale)
        return;
    if (cancelPanXY) {
        try {
            globalThis.foundry?.canvas?.animation?.CanvasAnimation?.terminateAnimation?.('canvas.animatePan');
        }
        catch { /* ignore */ }
        if (canZoomZoomStage(cv)) {
            _inInternalAltitudePan = true;
            try {
                cv.pan({
                    x: Number(cv.stage.pivot.x) || 0,
                    y: Number(cv.stage.pivot.y) || 0,
                    scale: Number(cv.stage.scale.x) || 1
                });
            }
            catch { /* ignore */ }
            finally {
                _inInternalAltitudePan = false;
            }
        }
    }
    if (cancelScale) {
        globalThis.showstopper?.smoothCamera?.cancelZoom?.();
    }
}
/**
 * Compute whether selecting an airborne `token` requires repositioning and/or zooming out the camera
 * so that the token becomes unobstructed (`cameraOcclusionAlpha === 1`, sharp focus) and fully visible inside the viewport.
 */
export function computeAirborneCameraTarget(token, options = {}) {
    if (!token || token.destroyed || token.isPreview)
        return null;
    if (!getTokenMovementSetting('vertical'))
        return null;
    if (globalThis.Boundless?.isCameraFlying)
        return null;
    const cv = globalThis.canvas;
    if (!canZoomZoomStage(cv))
        return null;
    const tokElev = _readTokenRawElevation(token);
    const baseElev = getViewedLevelBaseElevation();
    const relTokElev = tokElev - baseElev;
    const surfElev = _resolveTokenFloorSurfaceElev(token, tokElev, baseElev);
    const clearance = tokElev - surfElev;
    const isAirborne = relTokElev > 0.05 && (clearance > 0.05 || (Number(token._ssHoverBlend) || 0) > 0.01);
    if (!isAirborne)
        return null;
    const grid = cv?.grid?.size ?? 100;
    const sceneDist = Number(cv?.scene?.grid?.distance ?? cv?.grid?.distance) || 5;
    const tokenW = Number(token.w) || ((Math.abs(token.document?.width ?? 1) || 1) * grid);
    const tokenH = Number(token.h) || ((Math.abs(token.document?.height ?? 1) || 1) * grid);
    const tokenSize = Math.max(tokenW, tokenH);
    const linearCenter = token.center ?? {
        x: (Number(token.document?.x) || 0) + tokenW * 0.5,
        y: (Number(token.document?.y) || 0) + tokenH * 0.5
    };
    const curPivot = {
        x: Number(cv.stage.pivot.x) || 0,
        y: Number(cv.stage.pivot.y) || 0
    };
    const curScale = Math.max(0.002, Number(cv.stage.scale.x) || 1);
    const zoomEnabled = getTokenMovementSetting('verticalCameraZoom');
    const bgElev = Number.isFinite(Number(cv?.primary?.background?.elevation))
        ? Number(cv.primary.background.elevation)
        : baseElev;
    const targetGroundPersp = computeElevationPerspective(bgElev, tokElev, {
        gridSize: grid,
        gridDistance: sceneDist,
        tokenSize: grid,
        hoverBlend: 0,
        baseElevation: baseElev
    });
    const desiredCamZoom = zoomEnabled ? targetGroundPersp.cameraZoom : 1;
    const prevApplied = _appliedAltitudeCameraZoom || 1;
    const projectedScale = curScale * (desiredCamZoom / prevApplied);
    const maxVisibleScale = computeMaxVisibleAirborneScale(relTokElev, sceneDist, 0.68);
    let needsZoom = projectedScale > maxVisibleScale + 0.005;
    let targetScale = needsZoom ? maxVisibleScale : projectedScale;
    if (typeof cv._constrainView === 'function') {
        try {
            const constrainedScale = Number(cv._constrainView({
                x: curPivot.x,
                y: curPivot.y,
                scale: targetScale
            })?.scale);
            if (Number.isFinite(constrainedScale) && constrainedScale > 0) {
                targetScale = constrainedScale;
            }
        }
        catch { /* ignore */ }
    }
    if (needsZoom && targetScale >= projectedScale - 0.005) {
        needsZoom = false;
    }
    const vp = (options.viewportWidth && options.viewportHeight)
        ? { width: Number(options.viewportWidth), height: Number(options.viewportHeight) }
        : _getViewportScreenSize(cv);
    const targetPersp = computeElevationPerspective(tokElev, tokElev, {
        gridSize: grid,
        gridDistance: sceneDist,
        tokenSize,
        baseElevation: baseElev,
        surfaceElevation: surfElev,
        isGroundedOnSurface: false,
        hoverBlend: 1,
        cameraScale: targetScale,
        tokenCenter: linearCenter,
        cameraCenter: curPivot
    });
    const hoverLiftY = Number.isFinite(Number(token._ssJumpState?.steadyLiftY))
        ? Number(token._ssJumpState.steadyLiftY)
        : (Number.isFinite(Number(token._ssJumpState?.offsetY))
            ? Number(token._ssJumpState.offsetY)
            : (isTokenInFlyMode(token) && getTokenMovementSetting('fly')
                ? computeIdleHoverFrame(1, 0, { gridSize: grid, tokenSize, verticalBoost: 0 }).steadyLiftY
                : 0));
    let needsPan = false;
    let targetX = curPivot.x;
    let targetY = curPivot.y;
    if (vp && vp.width > 0 && vp.height > 0) {
        const sidebarW = options.sidebarWidth !== undefined
            ? Math.max(0, Number(options.sidebarWidth) || 0)
            : _getRightSidebarOcclusionPx(vp.width);
        const visX = linearCenter.x + targetPersp.parallaxOffsetX;
        const visY = linearCenter.y + targetPersp.perspectiveOffsetY + targetPersp.parallaxOffsetY + hoverLiftY;
        const visHalfW = tokenW * 0.5 * targetPersp.worldScale;
        const visHalfH = tokenH * 0.5 * targetPersp.worldScale;
        const safeLeft = Math.min(96, vp.width * 0.07);
        const safeRight = Math.max(safeLeft + 100, vp.width - sidebarW - Math.min(72, vp.width * 0.05));
        const safeTop = Math.min(84, vp.height * 0.08);
        const safeBottom = Math.max(safeTop + 100, vp.height - Math.min(96, vp.height * 0.09));
        const sLeft = vp.width * 0.5 + (visX - visHalfW - curPivot.x) * targetScale;
        const sRight = vp.width * 0.5 + (visX + visHalfW - curPivot.x) * targetScale;
        const sTop = vp.height * 0.5 + (visY - visHalfH - curPivot.y) * targetScale;
        const sBottom = vp.height * 0.5 + (visY + visHalfH - curPivot.y) * targetScale;
        const isFullyVisible = sLeft >= safeLeft && sRight <= safeRight && sTop >= safeTop && sBottom <= safeBottom;
        if (!isFullyVisible) {
            const focusX = linearCenter.x + (sidebarW * 0.5) / Math.max(0.05, targetScale);
            const focusY = linearCenter.y + (targetPersp.perspectiveOffsetY + hoverLiftY) * 0.65;
            let rawTargetX = focusX;
            let rawTargetY = focusY;
            if (typeof cv._constrainView === 'function') {
                try {
                    const constrained = cv._constrainView({ x: rawTargetX, y: rawTargetY, scale: targetScale });
                    if (Number.isFinite(constrained?.x))
                        rawTargetX = Number(constrained.x);
                    if (Number.isFinite(constrained?.y))
                        rawTargetY = Number(constrained.y);
                }
                catch { /* ignore */ }
            }
            if (Math.hypot(rawTargetX - curPivot.x, rawTargetY - curPivot.y) >= 2) {
                needsPan = true;
                targetX = rawTargetX;
                targetY = rawTargetY;
            }
        }
    }
    return {
        needsAdjust: needsPan || needsZoom,
        needsPan,
        needsZoom,
        x: targetX,
        y: targetY,
        scale: targetScale,
        projectedScale,
        maxVisibleScale,
        desiredCamZoom
    };
}
/**
 * Ensure the camera smoothly zooms out above and/or pans to an airborne `token` so it becomes clearly visible
 * (`cameraOcclusionAlpha === 1`, sharp focus, and fully within the viewport).
 */
export function ensureAirborneTokenVisible(token, options = {}) {
    const plan = computeAirborneCameraTarget(token, options);
    if (!plan || !plan.needsAdjust) {
        if (_airborneCameraTarget && _airborneCameraTarget.token === token) {
            _airborneCameraTarget = null;
        }
        return false;
    }
    const cv = globalThis.canvas;
    if (!canZoomZoomStage(cv))
        return false;
    _cancelExternalCameraPan(cv, plan.needsPan, plan.needsZoom);
    const ticker = _getTicker();
    if (options.immediate || !ticker || typeof ticker.add !== 'function') {
        _airborneCameraTarget = null;
        const tokElev = _readTokenRawElevation(token);
        _targetObserverElevation = tokElev;
        _currentObserverElevation = tokElev;
        _appliedAltitudeCameraZoom = plan.desiredCamZoom;
        _pendingFinalAltitudePanSync = false;
        _inInternalAltitudePan = true;
        try {
            cv.pan({
                x: plan.needsPan ? plan.x : (Number(cv.stage.pivot.x) || 0),
                y: plan.needsPan ? plan.y : (Number(cv.stage.pivot.y) || 0),
                scale: plan.scale,
                __sstInternal: true
            });
        }
        catch { /* ignore */ }
        finally {
            _inInternalAltitudePan = false;
        }
        _updateSceneTokensPerspective(false);
        return true;
    }
    const desiredBaseScale = plan.needsZoom
        ? (plan.scale / Math.max(0.05, plan.desiredCamZoom))
        : null;
    _airborneCameraTarget = {
        token,
        x: plan.needsPan ? plan.x : null,
        y: plan.needsPan ? plan.y : null,
        maxScale: plan.needsZoom ? plan.scale : null,
        desiredBaseScale,
        lastPivotX: Number(cv.stage.pivot.x) || 0,
        lastPivotY: Number(cv.stage.pivot.y) || 0,
        lastScale: Number(cv.stage.scale.x) || 1,
        stalledFrames: 0
    };
    _ensureHoverTicker();
    return true;
}
function _scheduleAirborneTokenVisibility(token) {
    _airborneCameraPendingToken = token;
    if (_airborneCameraMicrotaskQueued)
        return;
    _airborneCameraMicrotaskQueued = true;
    const run = () => {
        _airborneCameraMicrotaskQueued = false;
        const pending = _airborneCameraPendingToken;
        _airborneCameraPendingToken = null;
        if (!pending || pending.destroyed)
            return;
        const activeObs = _getActiveObserverToken();
        const targetTok = activeObs ?? pending;
        if (!targetTok || targetTok.destroyed || !targetTok.controlled)
            return;
        ensureAirborneTokenVisible(targetTok);
    };
    if (typeof queueMicrotask === 'function') {
        queueMicrotask(run);
    }
    else {
        Promise.resolve().then(run);
    }
}
function _stepAirborneCameraTarget(dtSec, obsStillMoving) {
    const target = _airborneCameraTarget;
    if (!target)
        return { moved: false, stillMoving: false };
    const cv = globalThis.canvas;
    if (globalThis.Boundless?.isCameraFlying) {
        _airborneCameraTarget = null;
        return { moved: false, stillMoving: false };
    }
    if (!canZoomZoomStage(cv) || !target.token || target.token.destroyed || !target.token.controlled) {
        _airborneCameraTarget = null;
        return { moved: false, stillMoving: false };
    }
    const curX = Number(cv.stage.pivot.x) || 0;
    const curY = Number(cv.stage.pivot.y) || 0;
    const curScale = Math.max(0.002, Number(cv.stage.scale.x) || 1);
    const appliedZoom = _appliedAltitudeCameraZoom || 1;
    const factor = 1 - Math.exp(-9.5 * dtSec);
    let nextX = curX;
    let nextY = curY;
    let panDone = true;
    if (target.x !== null && target.y !== null) {
        const dx = target.x - curX;
        const dy = target.y - curY;
        const dist = Math.hypot(dx, dy);
        if (dist <= 1.2) {
            nextX = target.x;
            nextY = target.y;
        }
        else {
            nextX = curX + dx * factor;
            nextY = curY + dy * factor;
            panDone = false;
        }
    }
    let nextScale = curScale;
    let zoomDone = true;
    if (target.desiredBaseScale !== null) {
        const curBaseScale = curScale / appliedZoom;
        if (curBaseScale <= target.desiredBaseScale + 0.002) {
            nextScale = Math.min(curScale, target.desiredBaseScale * appliedZoom);
        }
        else {
            const nextBaseScale = curBaseScale + (target.desiredBaseScale - curBaseScale) * factor;
            nextScale = nextBaseScale * appliedZoom;
            zoomDone = false;
        }
    }
    const transient = !panDone || !zoomDone || obsStillMoving;
    if (transient && typeof cv._constrainView === 'function') {
        const constrained = cv._constrainView({ x: nextX, y: nextY, scale: nextScale });
        const appliedX = Number.isFinite(constrained?.x) ? Number(constrained.x) : nextX;
        const appliedY = Number.isFinite(constrained?.y) ? Number(constrained.y) : nextY;
        const appliedS = (Number.isFinite(constrained?.scale) && Number(constrained.scale) > 0)
            ? Number(constrained.scale)
            : nextScale;
        cv.stage.pivot.set(appliedX, appliedY);
        cv.stage.scale.set(appliedS, appliedS);
        if (cv.scene?._viewPosition) {
            cv.scene._viewPosition.x = appliedX;
            cv.scene._viewPosition.y = appliedY;
            cv.scene._viewPosition.scale = appliedS;
        }
        _markCanvasMasksDirty(cv);
        if (cv.hud?.rendered) {
            try {
                cv.hud.align?.();
            }
            catch { /* ignore */ }
        }
        try {
            globalThis.Boundless?.updatePyramid?.();
        }
        catch { /* ignore */ }
        _pendingFinalAltitudePanSync = true;
    }
    else {
        _pendingFinalAltitudePanSync = false;
        _inInternalAltitudePan = true;
        try {
            cv.pan({
                x: nextX,
                y: nextY,
                scale: nextScale,
                __sstInternal: true
            });
        }
        catch { /* ignore */ }
        finally {
            _inInternalAltitudePan = false;
        }
    }
    const actualX = Number(cv.stage.pivot.x) || 0;
    const actualY = Number(cv.stage.pivot.y) || 0;
    const actualScale = Number(cv.stage.scale.x) || curScale;
    const moved = Math.abs(actualX - curX) > 1e-4 ||
        Math.abs(actualY - curY) > 1e-4 ||
        Math.abs(actualScale - curScale) > 1e-5;
    target.lastPivotX = actualX;
    target.lastPivotY = actualY;
    target.lastScale = actualScale;
    if (!moved && (!panDone || !zoomDone)) {
        target.stalledFrames += 1;
        if (target.stalledFrames >= 3) {
            panDone = true;
            zoomDone = true;
        }
    }
    else {
        target.stalledFrames = 0;
    }
    if (panDone && zoomDone) {
        _airborneCameraTarget = null;
        return { moved, stillMoving: false };
    }
    return { moved, stillMoving: true };
}
function _isObserverGroundedOnSurface(observerElevation, baseElev) {
    if (observerElevation <= baseElev + 0.05)
        return false;
    let obsTok = _observerElevationOverride === null ? _getActiveObserverToken() : null;
    if (!obsTok || obsTok.destroyed || obsTok.isPreview)
        return false;
    const visited = new Set();
    let checkElev = observerElevation;
    for (let depth = 0; depth < 6 && obsTok; depth++) {
        if (visited.has(obsTok))
            break;
        visited.add(obsTok);
        if ((Number(obsTok._ssHoverBlend) || 0) > 0.01 || obsTok._ssAirJump || obsTok._ssFallPlunge)
            return false;
        const standing = getTokenStandingOnTokenInfo(obsTok, checkElev);
        if (standing?.supportToken && !standing.supportToken.destroyed) {
            obsTok = standing.supportToken;
            checkElev = _getTokenVisualElevation(obsTok);
            if (checkElev <= baseElev + 0.05)
                return true;
            continue;
        }
        const surfElev = _resolveTokenFloorSurfaceElev(obsTok, checkElev, baseElev);
        return (checkElev - surfElev) <= 0.05;
    }
    return false;
}
/**
 * Update elevation-driven camera zoom (`canvas.stage.scale`) and scene background `Depth of Field`.
 * Selecting a high-altitude token (`60..135 ft`) smoothly zooms the camera out (`cameraZoom < 1`)
 * and applies soft depth defocus to the map below (`canvas.primary.background`, tiles, and ground-level objects).
 * If the user manually zooms the camera in below the observer's altitude (`observerPersp.cameraOcclusionAlpha -> 0`),
 * ground defocus smoothly clears because the camera has descended to ground level.
 */
function _updateSceneCameraAndDepthOfField(observerElevation, applyCameraZoom = true, transientTick = false) {
    const vertEnabled = getTokenMovementSetting('vertical');
    const zoomEnabled = vertEnabled && getTokenMovementSetting('verticalCameraZoom');
    const blurEnabled = vertEnabled && getTokenMovementSetting('verticalBlur');
    const cv = globalThis.canvas;
    const grid = cv?.grid?.size ?? 100;
    const sceneDist = Number(cv?.scene?.grid?.distance ?? cv?.grid?.distance) || 5;
    const baseElev = getViewedLevelBaseElevation();
    const primary = cv?.primary;
    const bgElev = Number.isFinite(Number(primary?.background?.elevation))
        ? Number(primary.background.elevation)
        : baseElev;
    const obsGrounded = _isObserverGroundedOnSurface(observerElevation, baseElev);
    const groundPersp = computeElevationPerspective(bgElev, observerElevation, {
        gridSize: grid,
        gridDistance: sceneDist,
        tokenSize: grid,
        hoverBlend: 0,
        baseElevation: baseElev,
        observerGroundedOnSurface: obsGrounded
    });
    const observerPersp = observerElevation > baseElev + 0.05 && !obsGrounded
        ? computeElevationPerspective(observerElevation, observerElevation, {
            gridSize: grid,
            gridDistance: sceneDist,
            tokenSize: grid,
            hoverBlend: 1,
            baseElevation: baseElev
        })
        : null;
    const dofAttenuation = observerPersp ? observerPersp.cameraOcclusionAlpha : 1;
    // 1) Smooth camera zoom scaling (`canvas.stage.scale`) relative to observer altitude
    const boundlessFlying = Boolean(globalThis.Boundless?.isCameraFlying);
    if (!boundlessFlying && (applyCameraZoom || (!zoomEnabled && Math.abs((_appliedAltitudeCameraZoom || 1) - 1) > 0.0004))) {
        const desiredCamZoom = zoomEnabled ? groundPersp.cameraZoom : 1;
        if (canZoomZoomStage(cv)) {
            const prevApplied = _appliedAltitudeCameraZoom || 1;
            const ratio = desiredCamZoom / prevApplied;
            if (Math.abs(ratio - 1) > 0.0004) {
                const curScale = Number(cv.stage.scale.x) || 1;
                const nextScale = curScale * ratio;
                if (transientTick && typeof cv._constrainView === 'function') {
                    const constrained = cv._constrainView({
                        x: cv.stage.pivot.x,
                        y: cv.stage.pivot.y,
                        scale: nextScale
                    });
                    const targetScale = Number(constrained?.scale) || nextScale;
                    if (Number.isFinite(constrained?.x) && Number.isFinite(constrained?.y)) {
                        cv.stage.pivot.set(constrained.x, constrained.y);
                    }
                    cv.stage.scale.set(targetScale, targetScale);
                    if (cv.scene?._viewPosition) {
                        if (Number.isFinite(constrained?.x))
                            cv.scene._viewPosition.x = constrained.x;
                        if (Number.isFinite(constrained?.y))
                            cv.scene._viewPosition.y = constrained.y;
                        cv.scene._viewPosition.scale = targetScale;
                    }
                    _markCanvasMasksDirty(cv);
                    if (cv.hud?.rendered) {
                        try {
                            cv.hud.align?.();
                        }
                        catch { /* ignore */ }
                    }
                    try {
                        globalThis.Boundless?.updatePyramid?.();
                    }
                    catch { /* ignore */ }
                    _pendingFinalAltitudePanSync = true;
                }
                else {
                    _pendingFinalAltitudePanSync = false;
                    _inInternalAltitudePan = true;
                    try {
                        cv.pan({
                            x: cv.stage.pivot.x,
                            y: cv.stage.pivot.y,
                            scale: nextScale,
                            __sstInternal: true
                        });
                    }
                    catch { /* ignore */ }
                    finally {
                        _inInternalAltitudePan = false;
                    }
                }
                const actualScale = Number(cv.stage.scale.x) || curScale;
                const actualRatio = actualScale / curScale;
                if (Math.abs(actualRatio - 1) > 1e-5) {
                    globalThis.showstopper?.smoothCamera?.scaleGoalBy?.(actualRatio);
                }
                _appliedAltitudeCameraZoom = prevApplied * actualRatio;
            }
            else if (!transientTick && _pendingFinalAltitudePanSync) {
                _flushFinalAltitudePanSync();
            }
        }
        else {
            _appliedAltitudeCameraZoom = 1;
            if (_pendingFinalAltitudePanSync) {
                _flushFinalAltitudePanSync();
            }
        }
    }
    else if (!transientTick && _pendingFinalAltitudePanSync) {
        _flushFinalAltitudePanSync();
    }
    // 2) `Depth of Field` blur for the scene background (`canvas.primary.background`), level backgrounds/foregrounds, doors, shadows, and tiles
    if (!blurEnabled) {
        if (hasActiveDofObjects())
            _clearAllDofFilters();
        return;
    }
    if (!primary)
        return;
    const minElev = Math.min(baseElev, getSceneMinLevelElevation());
    if (primary.background && !primary.background.destroyed && primary.background.visible !== false) {
        _setObjectDofBlur(primary.background, groundPersp.dofBlurPx * dofAttenuation, true);
    }
    if (primary.foreground && !primary.foreground.destroyed && primary.foreground.visible) {
        const fgElev = Number.isFinite(Number(primary.foreground.elevation)) ? Number(primary.foreground.elevation) : baseElev;
        const fgPersp = computeElevationPerspective(fgElev, observerElevation, {
            gridSize: grid,
            gridDistance: sceneDist,
            tokenSize: grid,
            hoverBlend: 0,
            baseElevation: baseElev,
            minElevation: minElev,
            observerGroundedOnSurface: obsGrounded
        });
        _setObjectDofBlur(primary.foreground, fgPersp.dofBlurPx * dofAttenuation, true);
    }
    else if (primary.foreground && _hasObjectDofBlur(primary.foreground)) {
        _setObjectDofBlur(primary.foreground, 0, false);
    }
    const children = primary.children;
    const obsAtBase = Math.abs(observerElevation - baseElev) <= 0.05;
    const fgBlurMinElev = observerElevation + sceneDist * 8.0;
    if (Array.isArray(children)) {
        _dofElevBlurCache.clear();
        const bgEffBlur = groundPersp.deltaElevation > 0
            ? groundPersp.dofBlurPx
            : groundPersp.dofBlurPx * dofAttenuation;
        for (let i = 0; i < children.length; i++) {
            const ch = children[i];
            if (!ch || ch.destroyed || ch === primary.background || ch === primary.foreground)
                continue;
            if (ch.visible === false) {
                if (_hasObjectDofBlur(ch))
                    _setObjectDofBlur(ch, 0, false);
                continue;
            }
            const chName = ch.name;
            if (typeof chName !== 'string' || !chName)
                continue;
            if (chName.startsWith('Tile.') ||
                chName.startsWith('Level.') ||
                chName.startsWith('Door.') ||
                chName.startsWith('showstopperBlood') ||
                chName === 'showstopperShadow') {
                const chElev = Number.isFinite(Number(ch.elevation)) ? Number(ch.elevation) : baseElev;
                // Fast skip when observer sits at base elevation and this object is below the overhead DoF threshold
                if (obsAtBase && chElev <= fgBlurMinElev && !_hasObjectDofBlur(ch)) {
                    continue;
                }
                let effBlur;
                if (Math.abs(chElev - bgElev) < 0.01) {
                    effBlur = bgEffBlur;
                }
                else {
                    const cached = _dofElevBlurCache.get(chElev);
                    if (cached !== undefined) {
                        effBlur = cached;
                    }
                    else {
                        const chPersp = computeElevationPerspective(chElev, observerElevation, {
                            gridSize: grid,
                            gridDistance: sceneDist,
                            tokenSize: grid,
                            hoverBlend: 0,
                            baseElevation: baseElev,
                            minElevation: minElev,
                            observerGroundedOnSurface: obsGrounded
                        });
                        effBlur = chPersp.deltaElevation > 0
                            ? chPersp.dofBlurPx
                            : chPersp.dofBlurPx * dofAttenuation;
                        _dofElevBlurCache.set(chElev, effBlur);
                    }
                }
                _setObjectDofBlur(ch, effBlur, _isFullScreenDofLayer(ch, primary));
            }
        }
    }
    pruneDestroyedDofObjects();
}
function canZoomZoomStage(cv) {
    if (is3DCanvasActive())
        return false;
    return Boolean(cv?.stage?.scale && cv?.stage?.pivot && typeof cv?.pan === 'function');
}
/** Resolve the supporting surface elevation for `token`, clamping safely when below every scene floor. */
function _resolveTokenFloorSurfaceElev(token, tokElev, baseElev) {
    const rawFloorElev = getTokenSupportElevation(token, tokElev);
    return Number.isFinite(rawFloorElev) ? rawFloorElev : Math.min(baseElev, tokElev);
}
/** Check whether a scene is a single flat level without `defineSurface` move regions, allowing O(1) base-floor fast-paths. */
function _canAssumeBaseFloor(cv) {
    const scene = cv?.scene;
    if (!scene)
        return true;
    return (scene.levels?.size ?? 1) <= 1 && !_hasSceneMoveSurfaces(scene);
}
function _buildPerspectiveBatchCtx(cv) {
    const vertEnabled = getTokenMovementSetting('vertical');
    const blurEnabled = vertEnabled && getTokenMovementSetting('verticalBlur');
    const grid = cv?.grid?.size ?? 100;
    const sceneDist = Number(cv?.scene?.grid?.distance ?? cv?.grid?.distance) || 5;
    const baseElev = getViewedLevelBaseElevation();
    const minElev = Math.min(baseElev, getSceneMinLevelElevation());
    const hasLiveStage = canZoomZoomStage(cv);
    const liveCamCenter = hasLiveStage ? _getCameraCenter() : null;
    const observerAtBase = Math.abs(_currentObserverElevation - baseElev) <= 0.05;
    const canAssumeBaseFloor = _canAssumeBaseFloor(cv);
    const obsOccAlpha = vertEnabled && !observerAtBase && _currentObserverElevation > baseElev + 0.05
        ? computeElevationPerspective(_currentObserverElevation, _currentObserverElevation, {
            gridSize: grid,
            gridDistance: sceneDist,
            tokenSize: grid,
            hoverBlend: 1,
            baseElevation: baseElev,
            minElevation: minElev
        }).cameraOcclusionAlpha
        : 1;
    return { vertEnabled, blurEnabled, grid, sceneDist, baseElev, minElev, hasLiveStage, liveCamCenter, obsOccAlpha, observerAtBase, canAssumeBaseFloor };
}
/**
 * Compute distinct 2.5D visual cues for a token standing/mounted on top of another token
 * (both Rideable mounts/familiars and native token-on-token elevation stacking):
 *  - subtle near-camera scale lift (`1.055x..1.15x`) + upward screen lift (`-11..-22 px`);
 *  - radial 3D parallax against camera pan so depth reads instantly when panning;
 *  - crisp contact drop shadow rendered strictly ABOVE the supporting token and BELOW the upper token;
 *  - live inheritance of the supporting token's elevation perspective, hover bob, jump arc, and Rideable pacing.
 */
function _computeStandingOnTokenVisual(token, info, linearCenter, grid, sceneDist, tokenSize, liveCamCenter, isRideMoveActive) {
    const sTok = info.supportToken;
    const sDoc = info.supportDoc ?? sTok?.document;
    const tokElev = _getTokenVisualElevation(token);
    const supportElev = _getTokenVisualElevation(sTok);
    const sPerspScale = Math.max(0.4, Number(sTok?._ssPerspScale) || 1);
    const sPerspX = Number(sTok?._ssPerspOffset?.x) || 0;
    const sPerspY = Number(sTok?._ssPerspOffset?.y) || 0;
    const sOccAlpha = sTok?._ssOcclusionAlpha !== undefined ? Number(sTok._ssOcclusionAlpha) : 1;
    let inheritMotionX = 0;
    let inheritMotionY = 0;
    let inheritTilt = 0;
    const sJump = sTok?._ssJumpState;
    if (sJump) {
        const sPaceX = Number(sJump.paceOffsetX) || 0;
        const sPaceY = Number(sJump.paceOffsetY) || 0;
        const sBounceX = (Number(sJump.offsetX) || 0) - sPaceX;
        const sBounceY = (Number(sJump.offsetY) || 0) - sPaceY;
        const sTilt = Number(sJump.tiltAngle) || 0;
        const isAirOrFluid = Boolean((Number(sTok?._ssHoverBlend) || 0) > 0.01 ||
            (Number(sTok?._ssSwimBlend) || 0) > 0.01 ||
            sTok?._ssAirJump ||
            sTok?._ssFallPlunge);
        if (info.isRideable) {
            if (isRideMoveActive) {
                inheritMotionX += sPaceX;
                inheritMotionY += sPaceY;
            }
            const bounceGain = isAirOrFluid ? 1.0 : 0.90;
            const tiltGain = isAirOrFluid ? 0.55 : 0.45;
            inheritMotionX += sBounceX * bounceGain;
            inheritMotionY += sBounceY * bounceGain;
            inheritTilt = sTilt * tiltGain;
        }
        else if (!sTok?._ssActiveMoveAnim) {
            // Native non-Rideable token standing on a hovering/floating/bobbing token follows its in-place bobbing
            inheritMotionX += sBounceX;
            inheritMotionY += sBounceY;
            inheritTilt = sTilt * 0.45;
        }
    }
    const gDist = Math.max(0.5, Number(sceneDist) || 5);
    const mountCells = Math.max(0.75, Math.min(3.5, (Number(info.mountHeightFt) || gDist) / gDist));
    const stackBoost = 1 + Math.min(2, Math.max(0, info.stackDepth - 1)) * 0.42;
    const scaleBump = Math.min(0.15, (0.055 + 0.022 * Math.max(0, mountCells - 1)) * stackBoost);
    const mountedScaleMult = 1 + (info.isFamiliar ? scaleBump * 0.72 : scaleBump);
    const rawLiftBase = info.isFamiliar
        ? Math.min(grid * 0.16, tokenSize * 0.20)
        : Math.min(grid * 0.23, tokenSize * 0.22);
    const liftFactor = Math.min(1.65, (0.58 + 0.18 * Math.max(0, mountCells - 1)) * stackBoost);
    const liftY = -rawLiftBase * liftFactor;
    let extraParallaxX = 0;
    let extraParallaxY = 0;
    if (liveCamCenter) {
        const relX = (linearCenter.x + sPerspX + inheritMotionX) - liveCamCenter.x;
        const relY = (linearCenter.y + sPerspY + inheritMotionY) - liveCamCenter.y;
        const relDist = Math.hypot(relX, relY);
        if (relDist > 0.5) {
            const effCells = Math.min(3.5, mountCells * stackBoost * 0.65);
            const pStrength = 0.026 * effCells;
            const maxShift = grid * (0.055 + 0.035 * effCells);
            const clampedShift = maxShift * Math.tanh((relDist * pStrength) / Math.max(1, maxShift));
            extraParallaxX = (relX / relDist) * clampedShift;
            const rawPy = (relY / relDist) * clampedShift;
            extraParallaxY = rawPy <= 0 ? rawPy : Math.min(rawPy * 0.65, Math.abs(liftY) * 0.55);
        }
    }
    const carrierBaseOffX = sPerspX + inheritMotionX;
    const carrierBaseOffY = sPerspY + inheritMotionY;
    const tokenH = token.h ?? ((token.document?.height ?? 1) * grid);
    const shadowX = linearCenter.x + carrierBaseOffX;
    const shadowY = linearCenter.y + carrierBaseOffY + tokenH * 0.17;
    const shadowScale = Math.max(0.70, 0.86 - 0.04 * Math.max(0, mountCells - 1));
    const hiddenShadowMult = _getHiddenTokenAlphaMult(token);
    const shadowAlpha = Math.min(0.52, (0.42 + 0.035 * Math.min(2, Math.max(0, mountCells - 1)))) * hiddenShadowMult;
    // Render contact shadow strictly ABOVE the supporting token and BELOW the upper token
    const tokSort = Number(token.document?.sort ?? 0);
    const supSort = Number(sDoc?.sort ?? 0);
    const shadowElevation = Math.max(tokElev, supportElev);
    const shadowSort = tokElev > supportElev + 0.01
        ? (tokSort - 1)
        : (tokSort > supSort + 1 ? (tokSort - 1) : (supSort + Math.max(0.5, (tokSort - supSort) * 0.5)));
    return {
        finalScale: sPerspScale * mountedScaleMult,
        finalOffX: carrierBaseOffX + extraParallaxX,
        finalOffY: carrierBaseOffY + liftY + extraParallaxY,
        tiltAngle: inheritTilt,
        occAlpha: sOccAlpha,
        shadowX,
        shadowY,
        shadowScale,
        shadowAlpha,
        shadowElevation,
        shadowSort,
        carrierBaseOffX,
        carrierBaseOffY
    };
}
/**
 * Sync live visual offsets/perspective for Rideable grappled passengers (carried beside/in-grasp rather than on top).
 */
function _computeGrappledCarrierVisual(carrierTok, isRideMoveActive) {
    const sPerspScale = Math.max(0.4, Number(carrierTok?._ssPerspScale) || 1);
    const sPerspX = Number(carrierTok?._ssPerspOffset?.x) || 0;
    const sPerspY = Number(carrierTok?._ssPerspOffset?.y) || 0;
    const sOccAlpha = carrierTok?._ssOcclusionAlpha !== undefined ? Number(carrierTok._ssOcclusionAlpha) : 1;
    let offX = sPerspX;
    let offY = sPerspY;
    const sJump = carrierTok?._ssJumpState;
    if (sJump) {
        const sPaceX = Number(sJump.paceOffsetX) || 0;
        const sPaceY = Number(sJump.paceOffsetY) || 0;
        const sBounceX = (Number(sJump.offsetX) || 0) - sPaceX;
        const sBounceY = (Number(sJump.offsetY) || 0) - sPaceY;
        if (isRideMoveActive) {
            offX += sPaceX;
            offY += sPaceY;
        }
        const isAirOrFluid = Boolean((Number(carrierTok?._ssHoverBlend) || 0) > 0.01 ||
            (Number(carrierTok?._ssSwimBlend) || 0) > 0.01 ||
            carrierTok?._ssAirJump ||
            carrierTok?._ssFallPlunge);
        if (isAirOrFluid) {
            offX += sBounceX;
            offY += sBounceY;
        }
    }
    return { scale: sPerspScale, offX, offY, occAlpha: sOccAlpha };
}
/** Propagate a supporting/mount token's visual frame immediately to tokens standing or riding on it. */
function _syncMountedDependentsFor(supportToken, batchCtx) {
    const supportId = supportToken?.document?.id ?? supportToken?.id ?? null;
    if (!supportId)
        return;
    const registered = _mountedDependentsBySupportId.get(supportId);
    const riders = isRideableRidden(supportToken) ? getRideableRiderObjects(supportToken) : null;
    if ((!registered || registered.size === 0) && (!riders || riders.length === 0))
        return;
    if (_syncingMountedDependents.has(supportToken))
        return;
    _syncingMountedDependents.add(supportToken);
    try {
        const targets = new Set();
        if (registered) {
            for (const dep of registered) {
                if (dep && !dep.destroyed && !dep.isPreview && dep !== supportToken)
                    targets.add(dep);
            }
        }
        if (riders) {
            for (let i = 0; i < riders.length; i++) {
                const r = riders[i];
                if (r && !r.destroyed && !r.isPreview && r !== supportToken)
                    targets.add(r);
            }
        }
        for (const dep of targets) {
            if (_syncingMountedDependents.has(dep))
                continue;
            if (dep._ssJumpState) {
                applyJumpStateToToken(dep, batchCtx);
            }
            else {
                _applyStationaryPerspectiveToToken(dep, undefined, batchCtx);
            }
        }
    }
    finally {
        _syncingMountedDependents.delete(supportToken);
    }
}
/** Apply stationary elevation perspective to a token that does NOT currently have an active jump/fly/walk state (`!token._ssJumpState`). */
function _applyStationaryPerspectiveToToken(token, persp, batchCtx) {
    const mesh = token?.mesh;
    if (!token || token.destroyed || token.isPreview || !mesh || mesh.destroyed)
        return;
    if (_getTokenCommittedAlpha(token) <= 0.05) {
        _registerMountedDependent(token, null);
        if (token._ssPerspState || token._ssJumpShadow || _hasObjectDofBlur(mesh)) {
            _clearStationaryPerspectiveForToken(token);
        }
        return;
    }
    if (token._ssJumpState)
        return;
    const vertEnabled = batchCtx ? batchCtx.vertEnabled : getTokenMovementSetting('vertical');
    if (!vertEnabled) {
        _registerMountedDependent(token, null);
        if (token._ssPerspState || token._ssJumpShadow || _hasObjectDofBlur(mesh)) {
            _clearStationaryPerspectiveForToken(token);
        }
        return;
    }
    const cv = globalThis.canvas;
    const baseElev = batchCtx ? batchCtx.baseElev : getViewedLevelBaseElevation();
    const tokElev = _getTokenVisualElevation(token);
    const observerAtBase = batchCtx ? batchCtx.observerAtBase : (Math.abs(_currentObserverElevation - baseElev) <= 0.05);
    const canAssumeBaseFloor = batchCtx ? batchCtx.canAssumeBaseFloor : _canAssumeBaseFloor(cv);
    const standingInfo = getTokenStandingOnTokenInfo(token, tokElev);
    const rawGrappledCarrier = !standingInfo && isRideableGrappled(token) ? getRideableMountObject(token) : null;
    const grappledCarrier = rawGrappledCarrier && rawGrappledCarrier.document?.documentName !== 'Tile' && !rawGrappledCarrier.destroyed && rawGrappledCarrier !== token
        ? rawGrappledCarrier
        : null;
    _registerMountedDependent(token, standingInfo?.supportDoc?.id ?? grappledCarrier?.document?.id ?? null);
    // Safe fast-path: grounded idle token on base elevation of a flat/single-floor level while camera is at base elevation
    if (!standingInfo &&
        !grappledCarrier &&
        observerAtBase &&
        canAssumeBaseFloor &&
        Math.abs(tokElev - baseElev) <= 0.05 &&
        !persp &&
        !token._ssPerspState &&
        !token._ssJumpShadow &&
        !_hasObjectDofBlur(mesh) &&
        !(Number(token._ssHoverBlend) > 0.01) &&
        !(Number(token._ssSwimBlend) > 0.01)) {
        _syncMountedDependentsFor(token, batchCtx);
        return;
    }
    const grid = batchCtx ? batchCtx.grid : (cv?.grid?.size ?? 100);
    const sceneDist = batchCtx ? batchCtx.sceneDist : (Number(cv?.scene?.grid?.distance ?? cv?.grid?.distance) || 5);
    const wGrids = Math.abs(token.document?.width ?? 1);
    const hGrids = Math.abs(token.document?.height ?? 1);
    const tokenSize = Math.max(wGrids, hGrids) * grid;
    const surfElev = (canAssumeBaseFloor && tokElev <= baseElev + 0.05)
        ? baseElev
        : _resolveTokenFloorSurfaceElev(token, tokElev, baseElev);
    const clearance = tokElev - surfElev;
    const isGrounded = clearance <= 0.05 && (Number(token._ssHoverBlend) || 0) <= 0.01;
    const linearCenter = token.center ?? {
        x: (token.document?.x ?? 0) + ((token.w ?? 100) * 0.5),
        y: (token.document?.y ?? 0) + ((token.h ?? 100) * 0.5)
    };
    const hasLiveStage = batchCtx ? batchCtx.hasLiveStage : canZoomZoomStage(cv);
    const liveCamCenter = batchCtx ? batchCtx.liveCamCenter : (hasLiveStage ? _getCameraCenter() : null);
    const minElev = batchCtx ? batchCtx.minElev : Math.min(baseElev, getSceneMinLevelElevation());
    const p = persp ?? computeElevationPerspective(tokElev, _currentObserverElevation, {
        gridSize: grid,
        gridDistance: sceneDist,
        tokenSize,
        baseElevation: baseElev,
        minElevation: minElev,
        surfaceElevation: surfElev,
        isGroundedOnSurface: isGrounded,
        hoverBlend: clearance > 0.05 ? 1 : 0,
        tokenCenter: liveCamCenter ? linearCenter : null,
        cameraCenter: liveCamCenter
    });
    const stVis = standingInfo
        ? _computeStandingOnTokenVisual(token, standingInfo, linearCenter, grid, sceneDist, tokenSize, liveCamCenter, false)
        : null;
    const grVis = !stVis && grappledCarrier
        ? _computeGrappledCarrierVisual(grappledCarrier, false)
        : null;
    // When the scene supports live camera zoom (`canvas.pan`), scale the mesh by `worldScale`
    // (keeping grounded tokens `1.0x` aligned with map cells while `cameraZoom` scales the stage together).
    // In headless tests without `canvas.pan`, fall back to composite `perspectiveScale`.
    const effectiveMeshScale = stVis
        ? stVis.finalScale
        : (grVis ? grVis.scale : (hasLiveStage ? p.worldScale : p.perspectiveScale));
    const totalOffX = stVis
        ? stVis.finalOffX
        : (grVis ? grVis.offX : p.parallaxOffsetX);
    const totalOffY = stVis
        ? stVis.finalOffY
        : (grVis ? grVis.offY : (p.perspectiveOffsetY + p.parallaxOffsetY));
    const effectiveOccAlpha = stVis
        ? Math.min(p.cameraOcclusionAlpha, stVis.occAlpha)
        : (grVis ? Math.min(p.cameraOcclusionAlpha, grVis.occAlpha) : p.cameraOcclusionAlpha);
    const standingTilt = stVis ? stVis.tiltAngle : 0;
    const isObserverSelf = Boolean(token.controlled || token === _primaryObserverToken);
    const obsOccAlpha = batchCtx
        ? batchCtx.obsOccAlpha
        : (_currentObserverElevation > baseElev + 0.05
            ? computeElevationPerspective(_currentObserverElevation, _currentObserverElevation, {
                gridSize: grid,
                gridDistance: sceneDist,
                tokenSize,
                hoverBlend: 1,
                baseElevation: baseElev
            }).cameraOcclusionAlpha
            : 1);
    const blurEnabled = batchCtx ? batchCtx.blurEnabled : getTokenMovementSetting('verticalBlur');
    const meshBlurPx = !blurEnabled || effectiveOccAlpha <= 0.01
        ? 0
        : (isObserverSelf
            ? (effectiveOccAlpha < 0.99 ? p.dofBlurPx : 0)
            : (p.deltaElevation > 0 ? p.dofBlurPx : p.dofBlurPx * obsOccAlpha));
    _setObjectDofBlur(mesh, meshBlurPx, false);
    if (!stVis &&
        Math.abs(effectiveMeshScale - 1) <= 0.001 &&
        Math.abs(totalOffX) <= 0.05 &&
        Math.abs(totalOffY) <= 0.05 &&
        effectiveOccAlpha >= 0.999 &&
        meshBlurPx <= DOF_BLUR_THRESHOLD &&
        clearance <= 0.05) {
        if (token._ssPerspState)
            _clearStationaryPerspectiveForToken(token);
        else
            _syncMountedDependentsFor(token, batchCtx);
        return;
    }
    const { x: baseScaleX, y: baseScaleY } = _resolveBaseScale(token);
    const hasParallax = Boolean(stVis || grVis || p.groundCells > 0 || (minElev - tokElev) > 0.05);
    const ps = token._ssPerspState;
    if (ps) {
        ps.baseScaleX = baseScaleX;
        ps.baseScaleY = baseScaleY;
        ps.scale = effectiveMeshScale;
        ps.offsetX = totalOffX;
        ps.offsetY = totalOffY;
        ps.occlusionAlpha = effectiveOccAlpha;
        ps.tiltAngle = standingTilt;
        ps.hasParallax = hasParallax;
    }
    else {
        token._ssPerspState = {
            baseScaleX,
            baseScaleY,
            scale: effectiveMeshScale,
            offsetX: totalOffX,
            offsetY: totalOffY,
            occlusionAlpha: effectiveOccAlpha,
            tiltAngle: standingTilt,
            hasParallax
        };
    }
    token._ssPerspScale = effectiveMeshScale;
    if (token._ssPerspOffset) {
        token._ssPerspOffset.x = totalOffX;
        token._ssPerspOffset.y = totalOffY;
    }
    else {
        token._ssPerspOffset = { x: totalOffX, y: totalOffY };
    }
    token._ssPerspLiftY = stVis ? stVis.finalOffY : p.perspectiveOffsetY;
    _perspectiveTokens.add(token);
    const meshAnimOffX = Number(token._ssMeshAnimOffset?.x) || 0;
    const meshAnimOffY = Number(token._ssMeshAnimOffset?.y) || 0;
    const meshScaleX = Math.max(0.15, 1 + (Number(token._ssMeshAnimOffset?.scaleX) || 0));
    const meshScaleY = Math.max(0.15, 1 + (Number(token._ssMeshAnimOffset?.scaleY) || 0));
    const meshAngle = Number(token._ssMeshAnimOffset?.angle) || 0;
    mesh.position?.set?.(linearCenter.x + totalOffX + meshAnimOffX, linearCenter.y + totalOffY + meshAnimOffY);
    mesh.scale?.set?.(baseScaleX * effectiveMeshScale * meshScaleX, baseScaleY * effectiveMeshScale * meshScaleY);
    if (meshAngle !== 0 || standingTilt !== 0) {
        const baseAngle = token.document?.lockRotation ? 0 : (token.document?.rotation ?? 0);
        mesh.angle = baseAngle + standingTilt + meshAngle;
    }
    else if (ps?.tiltAngle) {
        const baseAngle = token.document?.lockRotation ? 0 : (token.document?.rotation ?? 0);
        mesh.angle = baseAngle;
    }
    _applyTokenOcclusionAlpha(token, effectiveOccAlpha, totalOffX, totalOffY, effectiveMeshScale);
    // Render contact shadow directly on the supporting token when standing/mounted on another token,
    // or render ground shadow on the floor below when elevated above support (`clearance > 0.05`).
    if (stVis) {
        const shadow = _ensureJumpShadow(token);
        if (shadow && !shadow.destroyed) {
            _syncJumpShadowElevation(shadow, token, stVis.shadowElevation, stVis.shadowSort);
            shadow.position.set(stVis.shadowX, stVis.shadowY);
            const sc = stVis.shadowScale * effectiveMeshScale;
            if (shadow._ssBaseW && shadow._ssBaseH) {
                shadow.width = shadow._ssBaseW * sc;
                shadow.height = shadow._ssBaseH * sc;
            }
            else {
                shadow.scale.set(sc, sc);
            }
            shadow.alpha = stVis.shadowAlpha;
            shadow.visible = stVis.shadowAlpha > 0.01 && (token.visible ?? true) && !_isTokenHiddenFromViewer(token);
        }
    }
    else if (clearance > 0.05) {
        const shadow = _ensureJumpShadow(token);
        if (shadow && !shadow.destroyed) {
            _syncJumpShadowElevation(shadow, token, Math.min(tokElev, surfElev));
            const tokenH = token.h ?? ((token.document?.height ?? 1) * grid);
            const groundX = linearCenter.x;
            const groundY = linearCenter.y + tokenH * 0.25 + p.shadowOffsetY;
            shadow.position.set(groundX, groundY);
            const sc = 0.72 * p.shadowScaleMult;
            if (shadow._ssBaseW && shadow._ssBaseH) {
                shadow.width = shadow._ssBaseW * sc;
                shadow.height = shadow._ssBaseH * sc;
            }
            else {
                shadow.scale.set(sc, sc);
            }
            const shadowCells = Math.max(0, clearance) / Math.max(0.5, sceneDist);
            const lowAltShadowFade = Math.min(1, Math.max(0, shadowCells / 1.5));
            const occShadowBoost = 1 + (1 - effectiveOccAlpha) * 0.45;
            const hiddenShadowMult = _getHiddenTokenAlphaMult(token);
            const shAlpha = Math.min(0.45, 0.27 * p.shadowAlphaMult * lowAltShadowFade * occShadowBoost) * hiddenShadowMult;
            shadow.alpha = shAlpha;
            shadow.visible = shAlpha > 0.01 && (token.visible ?? true) && !_isTokenHiddenFromViewer(token);
        }
    }
    else {
        _hideJumpShadow(token);
    }
    try {
        globalThis.showstopper?.dynamicItems?.manager?._updateTokenDisplayPositions?.(token);
    }
    catch { /* ignore */ }
    _syncDragPreviewFromToken(token);
    _syncMountedDependentsFor(token, batchCtx);
}
function _clearStationaryPerspectiveForToken(token) {
    if (!token)
        return;
    const prev = token._ssPerspState;
    token._ssPerspState = null;
    if (!token._ssJumpState) {
        token._ssPerspScale = undefined;
        token._ssPerspOffset = undefined;
        token._ssPerspLiftY = undefined;
    }
    _perspectiveTokens.delete(token);
    if (token.mesh)
        _setObjectDofBlur(token.mesh, 0, false);
    if (!token._ssJumpState) {
        _hideJumpShadow(token);
        _applyTokenOcclusionAlpha(token, 1, 0, 0, 1);
        token._ssOcclusionAlpha = undefined;
    }
    if (!prev || token._ssJumpState) {
        _syncMountedDependentsFor(token);
        return;
    }
    if (token.mesh && !token.mesh.destroyed) {
        const linearCenter = token.center ?? {
            x: (token.document?.x ?? 0) + ((token.w ?? 100) * 0.5),
            y: (token.document?.y ?? 0) + ((token.h ?? 100) * 0.5)
        };
        const meshAnimOffX = Number(token._ssMeshAnimOffset?.x) || 0;
        const meshAnimOffY = Number(token._ssMeshAnimOffset?.y) || 0;
        token.mesh.position?.set?.(linearCenter.x + meshAnimOffX, linearCenter.y + meshAnimOffY);
        if (prev.baseScaleX != null && prev.baseScaleY != null) {
            token.mesh.scale?.set?.(prev.baseScaleX, prev.baseScaleY);
        }
        if (prev.tiltAngle) {
            const baseAngle = token.document?.lockRotation ? 0 : (token.document?.rotation ?? 0);
            token.mesh.angle = baseAngle + (Number(token._ssMeshAnimOffset?.angle) || 0);
        }
    }
    try {
        globalThis.showstopper?.dynamicItems?.manager?._updateTokenDisplayPositions?.(token);
    }
    catch { /* ignore */ }
    _syncMountedDependentsFor(token);
}
let _lastViewedLevelId = null;
let _lastViewedLevelBase = 0;
function _syncViewedLevelIfChanged() {
    const cv = globalThis.canvas;
    const lvlId = cv?.level?.id ?? null;
    const lvlBase = getViewedLevelBaseElevation();
    if (lvlId === _lastViewedLevelId && Math.abs(lvlBase - _lastViewedLevelBase) <= 1e-4) {
        return false;
    }
    _lastViewedLevelId = lvlId;
    _lastViewedLevelBase = lvlBase;
    invalidateSupportingSurfaces();
    syncElevationPerspective();
    return true;
}
function _updateSceneTokensPerspective(applyCameraZoom = true, transientTick = false, skipCameraDof = false, skipJumpTokens) {
    if (!skipCameraDof) {
        _updateSceneCameraAndDepthOfField(_currentObserverElevation, applyCameraZoom, transientTick);
    }
    const cv = globalThis.canvas;
    const placeables = cv?.tokens?.placeables;
    const batchCtx = _buildPerspectiveBatchCtx(cv);
    if (Array.isArray(placeables)) {
        for (let i = 0; i < placeables.length; i++) {
            const tok = placeables[i];
            if (!tok || tok.destroyed || tok.isPreview || !tok.mesh || tok.mesh.destroyed)
                continue;
            if (tok._ssJumpState) {
                if (!skipJumpTokens?.has(tok)) {
                    applyJumpStateToToken(tok, batchCtx);
                }
            }
            else {
                _applyStationaryPerspectiveToToken(tok, undefined, batchCtx);
            }
        }
    }
    for (const tok of _perspectiveTokens) {
        if (!tok || tok.destroyed || tok._ssJumpState) {
            _perspectiveTokens.delete(tok);
            continue;
        }
        if (!Array.isArray(placeables) || !placeables.includes(tok)) {
            _applyStationaryPerspectiveToToken(tok, undefined, batchCtx);
        }
    }
}
let _lastPanDofScale = NaN;
let _lastPanDofObsElev = NaN;
let _lastPanDofBaseElev = NaN;
function _isTokenNearViewport(token, pivotX, pivotY, halfW, halfH, grid) {
    const wGrids = Math.abs(token.document?.width ?? 1);
    const hGrids = Math.abs(token.document?.height ?? 1);
    const tokenSize = Math.max(wGrids, hGrids) * grid;
    const tx = Number(token.x ?? token.document?.x ?? 0) + tokenSize * 0.5;
    const ty = Number(token.y ?? token.document?.y ?? 0) + tokenSize * 0.5;
    const margin = tokenSize * 3 + 300;
    return Math.abs(tx - pivotX) <= halfW + margin && Math.abs(ty - pivotY) <= halfH + margin;
}
/** On camera pan/zoom (`canvasPan`), refresh 3D looming (`worldScale`), bokeh, altitude fade (`cameraOcclusionAlpha`), and 3D parallax. */
function _onCanvasPanPerspective() {
    if (_inInternalAltitudePan)
        return;
    const cv = globalThis.canvas;
    // Zero-work fast path on flat scenes with no elevated/hovering/jumping tokens or active DoF
    if (!_airborneCameraTarget &&
        _hoveringTokens.size === 0 &&
        _activeJumpTokens.size === 0 &&
        _perspectiveTokens.size === 0 &&
        (cv?.level?.id ?? null) === _lastViewedLevelId &&
        Math.abs(_currentObserverElevation - _lastViewedLevelBase) <= 0.05 &&
        !_hasNonTokenSceneDof()) {
        return;
    }
    if (_syncViewedLevelIfChanged())
        return;
    const curScaleNow = Number(cv?.stage?.scale?.x);
    if (_airborneCameraTarget) {
        const curPx = Number(cv?.stage?.pivot?.x);
        const curPy = Number(cv?.stage?.pivot?.y);
        const curSc = curScaleNow;
        if (_airborneCameraTarget.x !== null &&
            Number.isFinite(curPx) && Number.isFinite(curPy) &&
            Math.hypot(curPx - _airborneCameraTarget.lastPivotX, curPy - _airborneCameraTarget.lastPivotY) > 1.5) {
            _airborneCameraTarget.x = null;
            _airborneCameraTarget.y = null;
        }
        if (_airborneCameraTarget.desiredBaseScale !== null &&
            Number.isFinite(curSc) &&
            Math.abs(curSc - _airborneCameraTarget.lastScale) > 0.003) {
            _airborneCameraTarget.desiredBaseScale = null;
            _airborneCameraTarget.maxScale = null;
        }
        if (_airborneCameraTarget.x === null && _airborneCameraTarget.desiredBaseScale === null) {
            _airborneCameraTarget = null;
        }
    }
    const baseElevNow = getViewedLevelBaseElevation();
    let isPanOnlyElevated = false;
    if (Math.abs(_currentObserverElevation - baseElevNow) > 0.05 || _hasNonTokenSceneDof()) {
        const panOnly = Number.isFinite(curScaleNow) &&
            Number.isFinite(_lastPanDofScale) &&
            Math.abs(curScaleNow - _lastPanDofScale) <= 1e-4 &&
            Math.abs(_currentObserverElevation - _lastPanDofObsElev) <= 1e-4 &&
            Math.abs(baseElevNow - _lastPanDofBaseElev) <= 1e-4;
        if (!panOnly) {
            _lastPanDofScale = curScaleNow;
            _lastPanDofObsElev = _currentObserverElevation;
            _lastPanDofBaseElev = baseElevNow;
            _updateSceneTokensPerspective(false, false, false);
            return;
        }
        isPanOnlyElevated = true;
    }
    if (_hoveringTokens.size === 0 && _activeJumpTokens.size === 0 && _perspectiveTokens.size === 0) {
        return;
    }
    const panBatchCtx = _buildPerspectiveBatchCtx(cv);
    const viewPivot = cv?.stage?.pivot;
    const viewScale = Math.max(0.05, Number(curScaleNow) || 1);
    const viewScreenW = Number(cv?.app?.screen?.width);
    const viewScreenH = Number(cv?.app?.screen?.height);
    const hasViewBounds = Number.isFinite(viewPivot?.x) &&
        Number.isFinite(viewPivot?.y) &&
        Number.isFinite(viewScreenW) &&
        viewScreenW > 0 &&
        Number.isFinite(viewScreenH) &&
        viewScreenH > 0;
    const halfW = hasViewBounds ? (viewScreenW * 0.5) / viewScale : 0;
    const halfH = hasViewBounds ? (viewScreenH * 0.5) / viewScale : 0;
    const panGrid = panBatchCtx.grid;
    for (const tok of _hoveringTokens) {
        if (!tok || tok.destroyed || !tok._ssJumpState)
            continue;
        if (hasViewBounds && !tok.controlled && tok !== _primaryObserverToken && !_isTokenNearViewport(tok, viewPivot.x, viewPivot.y, halfW, halfH, panGrid)) {
            continue;
        }
        applyJumpStateToToken(tok, panBatchCtx);
    }
    for (const tok of _activeJumpTokens) {
        if (!tok || tok.destroyed || !tok._ssJumpState || _hoveringTokens.has(tok))
            continue;
        if (hasViewBounds && !tok.controlled && tok !== _primaryObserverToken && !_isTokenNearViewport(tok, viewPivot.x, viewPivot.y, halfW, halfH, panGrid)) {
            continue;
        }
        applyJumpStateToToken(tok, panBatchCtx);
    }
    for (const tok of _perspectiveTokens) {
        if (!tok || tok.destroyed || tok._ssJumpState)
            continue;
        // On pure pan without zoom/elevation change, skip ground tokens that carry only static DoF blur (0 parallax).
        if (isPanOnlyElevated && tok._ssPerspState && !tok._ssPerspState.hasParallax)
            continue;
        if (hasViewBounds && !tok.controlled && tok !== _primaryObserverToken && !_isTokenNearViewport(tok, viewPivot.x, viewPivot.y, halfW, halfH, panGrid)) {
            continue;
        }
        _applyStationaryPerspectiveToToken(tok, undefined, panBatchCtx);
    }
}
/**
 * Synchronize relative elevation perspective across all tokens and the scene relative to the currently controlled token.
 * Selecting an elevated token (e.g. `60 ft`) or changing elevation smoothly zooms the camera out and updates scene Depth of Field.
 */
export function syncElevationPerspective({ immediate = false } = {}) {
    _targetObserverElevation = getTargetObserverElevation();
    const ticker = _getTicker();
    if (immediate || !ticker || typeof ticker.add !== 'function') {
        for (const tok of Array.from(_elevAnimatingTokens)) {
            if (tok && !tok.destroyed) {
                const raw = _readTokenRawElevation(tok);
                tok._ssVisualElevation = raw;
                tok._ssTargetElevation = raw;
            }
        }
        _elevAnimatingTokens.clear();
        _currentObserverElevation = _targetObserverElevation;
        _updateSceneTokensPerspective(true);
        return;
    }
    if (Math.abs(_targetObserverElevation - _currentObserverElevation) > 0.01 || _elevAnimatingTokens.size > 0) {
        _ensureHoverTicker();
    }
    else {
        _currentObserverElevation = _targetObserverElevation;
        _updateSceneTokensPerspective(true);
    }
}
/** Apply the token's active jump/flight state and elevation perspective to `token.mesh` and its ground shadow. */
export function applyJumpStateToToken(token, batchCtx) {
    const state = token?._ssJumpState;
    const mesh = token?.mesh;
    if (!state || !mesh || mesh.destroyed)
        return;
    if (token._ssPerspState) {
        token._ssPerspState = null;
        _perspectiveTokens.delete(token);
    }
    const cv = globalThis.canvas;
    const tokElev = _getTokenVisualElevation(token);
    const linearCenter = token.center ?? {
        x: (token.document?.x ?? 0) + ((token.w ?? 100) * 0.5),
        y: (token.document?.y ?? 0) + ((token.h ?? 100) * 0.5)
    };
    const hasLiveStage = batchCtx ? batchCtx.hasLiveStage : canZoomZoomStage(cv);
    const liveCamCenter = batchCtx ? batchCtx.liveCamCenter : (hasLiveStage ? _getCameraCenter() : null);
    const camScaleNow = hasLiveStage ? (Number(cv?.stage?.scale?.x) || 1) : 1;
    const camXNow = liveCamCenter ? liveCamCenter.x : NaN;
    const camYNow = liveCamCenter ? liveCamCenter.y : NaN;
    const vertEnabled = batchCtx ? batchCtx.vertEnabled : getTokenMovementSetting('vertical');
    const blurEnabled = batchCtx ? batchCtx.blurEnabled : (vertEnabled && getTokenMovementSetting('verticalBlur'));
    const meshAnimOffX = Number(token._ssMeshAnimOffset?.x) || 0;
    const meshAnimOffY = Number(token._ssMeshAnimOffset?.y) || 0;
    const meshScaleX = Math.max(0.15, 1 + (Number(token._ssMeshAnimOffset?.scaleX) || 0));
    const meshScaleY = Math.max(0.15, 1 + (Number(token._ssMeshAnimOffset?.scaleY) || 0));
    const meshAngle = Number(token._ssMeshAnimOffset?.angle) || 0;
    const baseAngle = token.document?.lockRotation ? 0 : (token.document?.rotation ?? 0);
    const isObserverSelf = Boolean(token.controlled || token === _primaryObserverToken);
    // Deduplicate repeated calls in the same frame (e.g. `onAnimate` followed by core `_refreshPosition` / `_refreshState` / `_refreshNameplate`):
    // when neither the jump state nor camera/elevation/position/meshAnim/surface changed, restore any mesh transform overwritten by core and skip full recomputation.
    const prevApplied = token._ssLastAppliedJump;
    if (prevApplied &&
        prevApplied.stateRef === state &&
        prevApplied.meshRef === mesh &&
        prevApplied.surfVer === _surfaceWorldVersion &&
        prevApplied.vertEnabled === vertEnabled &&
        prevApplied.blurEnabled === blurEnabled &&
        prevApplied.hoverBlend === (token._ssHoverBlend ?? -1) &&
        prevApplied.tokElev === tokElev &&
        prevApplied.obsElev === _currentObserverElevation &&
        prevApplied.isObserverSelf === isObserverSelf &&
        prevApplied.linX === linearCenter.x &&
        prevApplied.linY === linearCenter.y &&
        prevApplied.camScale === camScaleNow &&
        (prevApplied.camX === camXNow || (Number.isNaN(prevApplied.camX) && Number.isNaN(camXNow))) &&
        (prevApplied.camY === camYNow || (Number.isNaN(prevApplied.camY) && Number.isNaN(camYNow))) &&
        prevApplied.baseScaleX === state.baseScaleX &&
        prevApplied.baseScaleY === state.baseScaleY &&
        prevApplied.meshAnimOffX === meshAnimOffX &&
        prevApplied.meshAnimOffY === meshAnimOffY &&
        prevApplied.meshScaleX === meshScaleX &&
        prevApplied.meshScaleY === meshScaleY &&
        prevApplied.meshAngle === meshAngle &&
        prevApplied.baseAngle === baseAngle &&
        prevApplied.tokenVisible === (token.visible ?? true) &&
        prevApplied.docHidden === Boolean(token.document?.hidden) &&
        prevApplied.docW === (token.document?.width ?? 1) &&
        prevApplied.docH === (token.document?.height ?? 1) &&
        !token._preview &&
        !prevApplied.hasMountedDep &&
        !prevApplied.isMountedOnSupport &&
        !isRideableRider(token.document) &&
        !isRideableGrappled(token)) {
        if (mesh.position.x !== prevApplied.meshX || mesh.position.y !== prevApplied.meshY) {
            mesh.position.set(prevApplied.meshX, prevApplied.meshY);
        }
        if (prevApplied.hasScale && (mesh.scale.x !== prevApplied.meshSX || mesh.scale.y !== prevApplied.meshSY)) {
            mesh.scale.set(prevApplied.meshSX, prevApplied.meshSY);
        }
        if (mesh.angle !== prevApplied.finalAngle) {
            mesh.angle = prevApplied.finalAngle;
        }
        _applyTokenOcclusionAlpha(token, prevApplied.occAlpha, prevApplied.steadyOffX, prevApplied.steadyOffY, prevApplied.steadyBoxScale);
        return;
    }
    const grid = batchCtx ? batchCtx.grid : (cv?.grid?.size ?? 100);
    const sceneDist = batchCtx ? batchCtx.sceneDist : (Number(cv?.scene?.grid?.distance ?? cv?.grid?.distance) || 5);
    const wGrids = Math.abs(token.document?.width ?? 1);
    const hGrids = Math.abs(token.document?.height ?? 1);
    const tokenSize = Math.max(wGrids, hGrids) * grid;
    const baseElev = batchCtx ? batchCtx.baseElev : getViewedLevelBaseElevation();
    const minElev = batchCtx ? batchCtx.minElev : Math.min(baseElev, getSceneMinLevelElevation());
    const canAssumeBase = batchCtx ? batchCtx.canAssumeBaseFloor : _canAssumeBaseFloor(cv);
    const surfElev = (canAssumeBase && tokElev <= baseElev + 0.05)
        ? baseElev
        : _resolveTokenFloorSurfaceElev(token, tokElev, baseElev);
    const clearance = tokElev - surfElev;
    const hoverBlend = token._ssHoverBlend !== undefined ? Number(token._ssHoverBlend) : (clearance > 0.05 ? 1 : 0);
    const isGrounded = clearance <= 0.05 && hoverBlend <= 0.01 && !token._ssAirJump && !token._ssFallPlunge;
    let pacedTokenCenter = null;
    if (liveCamCenter) {
        _pacedTokenCenterScratch.x = linearCenter.x + (state.paceOffsetX || 0);
        _pacedTokenCenterScratch.y = linearCenter.y + (state.paceOffsetY || 0);
        pacedTokenCenter = _pacedTokenCenterScratch;
    }
    const persp = vertEnabled
        ? computeElevationPerspective(tokElev, _currentObserverElevation, {
            gridSize: grid,
            gridDistance: sceneDist,
            tokenSize,
            baseElevation: baseElev,
            minElevation: minElev,
            surfaceElevation: surfElev,
            isGroundedOnSurface: isGrounded,
            hoverBlend,
            tokenCenter: pacedTokenCenter,
            cameraCenter: liveCamCenter
        })
        : _neutralElevationPerspective(tokElev, _currentObserverElevation, sceneDist);
    const standingInfo = (canAssumeBase && tokElev <= baseElev + 0.05 && !isRideableRider(token.document))
        ? null
        : getTokenStandingOnTokenInfo(token, tokElev, { hoverBlendOverride: hoverBlend });
    const rawGrappledCarrier = !standingInfo && isRideableGrappled(token) ? getRideableMountObject(token) : null;
    const grappledCarrier = rawGrappledCarrier && rawGrappledCarrier.document?.documentName !== 'Tile' && !rawGrappledCarrier.destroyed && rawGrappledCarrier !== token
        ? rawGrappledCarrier
        : null;
    _registerMountedDependent(token, standingInfo?.supportDoc?.id ?? grappledCarrier?.document?.id ?? null);
    const isRideActive = Boolean(token._ssRideMoveActive);
    const stVis = vertEnabled && standingInfo
        ? _computeStandingOnTokenVisual(token, standingInfo, linearCenter, grid, sceneDist, tokenSize, liveCamCenter, isRideActive)
        : null;
    const grVis = !stVis && grappledCarrier
        ? _computeGrappledCarrierVisual(grappledCarrier, isRideActive)
        : null;
    // When vertical display is disabled, Rideable passengers still follow their mount's live bounce/pacing without 2.5D scale/lift
    let rideOnlyOffX = 0;
    let rideOnlyOffY = 0;
    let rideOnlyTilt = 0;
    if (!stVis && standingInfo?.isRideable && standingInfo.supportToken?._ssJumpState) {
        const sJump = standingInfo.supportToken._ssJumpState;
        const sPaceX = Number(sJump.paceOffsetX) || 0;
        const sPaceY = Number(sJump.paceOffsetY) || 0;
        const sBounceX = (Number(sJump.offsetX) || 0) - sPaceX;
        const sBounceY = (Number(sJump.offsetY) || 0) - sPaceY;
        rideOnlyOffX = (isRideActive ? sPaceX : 0) + sBounceX * 0.90;
        rideOnlyOffY = (isRideActive ? sPaceY : 0) + sBounceY * 0.90;
        rideOnlyTilt = (Number(sJump.tiltAngle) || 0) * 0.45;
    }
    const effectivePerspScale = stVis
        ? stVis.finalScale
        : (grVis ? grVis.scale : (hasLiveStage ? persp.worldScale : persp.perspectiveScale));
    const effectiveOccAlpha = stVis
        ? Math.min(persp.cameraOcclusionAlpha, stVis.occAlpha)
        : (grVis ? Math.min(persp.cameraOcclusionAlpha, grVis.occAlpha) : persp.cameraOcclusionAlpha);
    const obsOccAlpha = batchCtx
        ? batchCtx.obsOccAlpha
        : (vertEnabled && _currentObserverElevation > baseElev + 0.05
            ? computeElevationPerspective(_currentObserverElevation, _currentObserverElevation, {
                gridSize: grid,
                gridDistance: sceneDist,
                tokenSize,
                hoverBlend: 1,
                baseElevation: baseElev,
                minElevation: minElev
            }).cameraOcclusionAlpha
            : 1);
    const meshBlurPx = !blurEnabled || effectiveOccAlpha <= 0.01
        ? 0
        : (isObserverSelf
            ? (effectiveOccAlpha < 0.99 ? persp.dofBlurPx : 0)
            : (persp.deltaElevation > 0 ? persp.dofBlurPx : persp.dofBlurPx * obsOccAlpha));
    _setObjectDofBlur(mesh, meshBlurPx, false);
    // 1) Position: `token.center` is core's linear center; `offsetX/Y` combines non-linear pacing, arc/hover lift, altitude lift, and 3D parallax
    const basePerspOffX = stVis
        ? stVis.finalOffX
        : (grVis ? grVis.offX : (persp.parallaxOffsetX + rideOnlyOffX));
    const basePerspOffY = stVis
        ? stVis.finalOffY
        : (grVis ? grVis.offY : (persp.perspectiveOffsetY + persp.parallaxOffsetY + rideOnlyOffY));
    token._ssPerspScale = effectivePerspScale;
    if (token._ssPerspOffset) {
        token._ssPerspOffset.x = basePerspOffX;
        token._ssPerspOffset.y = basePerspOffY;
    }
    else {
        token._ssPerspOffset = {
            x: basePerspOffX,
            y: basePerspOffY
        };
    }
    token._ssPerspLiftY = stVis ? stVis.finalOffY : persp.perspectiveOffsetY;
    const totalOffX = (state.offsetX || 0) + basePerspOffX;
    const totalOffY = (state.offsetY || 0) + basePerspOffY;
    const finalMeshX = linearCenter.x + totalOffX + meshAnimOffX;
    const finalMeshY = linearCenter.y + totalOffY + meshAnimOffY;
    mesh.position.set(finalMeshX, finalMeshY);
    // 2) Scale: multiply base mesh scale by `scaleX/scaleY`, elevation scale, and combat deformation
    const hasScale = state.baseScaleX != null && state.baseScaleY != null;
    const finalMeshSX = hasScale ? (state.baseScaleX * (state.scaleX ?? 1) * effectivePerspScale * meshScaleX) : 1;
    const finalMeshSY = hasScale ? (state.baseScaleY * (state.scaleY ?? 1) * effectivePerspScale * meshScaleY) : 1;
    if (hasScale) {
        mesh.scale.set(finalMeshSX, finalMeshSY);
    }
    // 3) Rotation: add `tiltAngle`, saddle/mount tilt, and combat tilt to the token's base rotation
    const extraTilt = stVis ? stVis.tiltAngle : rideOnlyTilt;
    const finalAngle = baseAngle + (state.tiltAngle || 0) + extraTilt + meshAngle;
    mesh.angle = finalAngle;
    // 4) Interactive `token.hitArea`, `border`, resource `bars`, status `effects` (`falling.svg`),
    //    elevation `tooltip`, and `nameplate` track the steady center and scale without high-frequency step jitter
    const steadyCenterOffX = (state.paceOffsetX || 0) + basePerspOffX;
    const rawSteadyCenterY = state.steadyCenterY !== undefined
        ? state.steadyCenterY
        : (state.steadyLiftY !== undefined ? state.steadyLiftY : (state.offsetY || 0));
    const steadyCenterOffY = rawSteadyCenterY + basePerspOffY;
    const steadyStateScale = state.steadyScale !== undefined
        ? state.steadyScale
        : (((state.scaleX ?? 1) + (state.scaleY ?? 1)) * 0.5);
    const steadyBoxScale = steadyStateScale * effectivePerspScale;
    _applyTokenOcclusionAlpha(token, effectiveOccAlpha, steadyCenterOffX, steadyCenterOffY, steadyBoxScale);
    const supportId = token?.document?.id ?? token?.id ?? null;
    const hasMountedDep = Boolean((supportId && (_mountedDependentsBySupportId.get(supportId)?.size ?? 0) > 0) ||
        isRideableRidden(token));
    const isMountedOnSupport = Boolean(standingInfo || grappledCarrier);
    if (prevApplied) {
        prevApplied.stateRef = state;
        prevApplied.meshRef = mesh;
        prevApplied.surfVer = _surfaceWorldVersion;
        prevApplied.vertEnabled = vertEnabled;
        prevApplied.blurEnabled = blurEnabled;
        prevApplied.hoverBlend = token._ssHoverBlend ?? -1;
        prevApplied.tokElev = tokElev;
        prevApplied.obsElev = _currentObserverElevation;
        prevApplied.isObserverSelf = isObserverSelf;
        prevApplied.linX = linearCenter.x;
        prevApplied.linY = linearCenter.y;
        prevApplied.camScale = camScaleNow;
        prevApplied.camX = camXNow;
        prevApplied.camY = camYNow;
        prevApplied.baseScaleX = state.baseScaleX;
        prevApplied.baseScaleY = state.baseScaleY;
        prevApplied.meshAnimOffX = meshAnimOffX;
        prevApplied.meshAnimOffY = meshAnimOffY;
        prevApplied.meshScaleX = meshScaleX;
        prevApplied.meshScaleY = meshScaleY;
        prevApplied.meshAngle = meshAngle;
        prevApplied.baseAngle = baseAngle;
        prevApplied.tokenVisible = token.visible ?? true;
        prevApplied.docHidden = Boolean(token.document?.hidden);
        prevApplied.docW = token.document?.width ?? 1;
        prevApplied.docH = token.document?.height ?? 1;
        prevApplied.meshX = finalMeshX;
        prevApplied.meshY = finalMeshY;
        prevApplied.hasScale = hasScale;
        prevApplied.meshSX = finalMeshSX;
        prevApplied.meshSY = finalMeshSY;
        prevApplied.finalAngle = finalAngle;
        prevApplied.occAlpha = effectiveOccAlpha;
        prevApplied.steadyOffX = steadyCenterOffX;
        prevApplied.steadyOffY = steadyCenterOffY;
        prevApplied.steadyBoxScale = steadyBoxScale;
        prevApplied.hasMountedDep = hasMountedDep;
        prevApplied.isMountedOnSupport = isMountedOnSupport;
    }
    else {
        token._ssLastAppliedJump = {
            stateRef: state,
            meshRef: mesh,
            surfVer: _surfaceWorldVersion,
            vertEnabled,
            blurEnabled,
            hoverBlend: token._ssHoverBlend ?? -1,
            tokElev,
            obsElev: _currentObserverElevation,
            isObserverSelf,
            linX: linearCenter.x,
            linY: linearCenter.y,
            camScale: camScaleNow,
            camX: camXNow,
            camY: camYNow,
            baseScaleX: state.baseScaleX,
            baseScaleY: state.baseScaleY,
            meshAnimOffX,
            meshAnimOffY,
            meshScaleX,
            meshScaleY,
            meshAngle,
            baseAngle,
            tokenVisible: token.visible ?? true,
            docHidden: Boolean(token.document?.hidden),
            docW: token.document?.width ?? 1,
            docH: token.document?.height ?? 1,
            meshX: finalMeshX,
            meshY: finalMeshY,
            hasScale,
            meshSX: finalMeshSX,
            meshSY: finalMeshSY,
            finalAngle,
            occAlpha: effectiveOccAlpha,
            steadyOffX: steadyCenterOffX,
            steadyOffY: steadyCenterOffY,
            steadyBoxScale,
            hasMountedDep,
            isMountedOnSupport
        };
    }
    // 5) Ground shadow tracks the supporting floor line (`surfElev`) or the supporting token's upper surface
    const shadow = _ensureJumpShadow(token);
    if (shadow && !shadow.destroyed) {
        if (stVis) {
            _syncJumpShadowElevation(shadow, token, stVis.shadowElevation, stVis.shadowSort);
            shadow.position.set(stVis.shadowX + (state.paceOffsetX || 0), stVis.shadowY + (state.paceOffsetY || 0));
            const sc = stVis.shadowScale * (state.shadowScale ?? 1) * effectivePerspScale;
            if (shadow._ssBaseW && shadow._ssBaseH) {
                shadow.width = shadow._ssBaseW * sc;
                shadow.height = shadow._ssBaseH * sc;
            }
            else {
                shadow.scale.set(sc, sc);
            }
            const shAlpha = Math.max(stVis.shadowAlpha, (state.shadowAlpha ?? 0) * _getHiddenTokenAlphaMult(token));
            shadow.alpha = Math.min(0.54, shAlpha);
            shadow.visible = shadow.alpha > 0.01 && (token.visible ?? true) && !_isTokenHiddenFromViewer(token);
        }
        else {
            _syncJumpShadowElevation(shadow, token, Math.min(tokElev, surfElev));
            const tokenH = token.h ?? ((token.document?.height ?? 1) * grid);
            const groundX = linearCenter.x + (state.paceOffsetX || 0);
            const groundY = linearCenter.y + (state.paceOffsetY || 0) + tokenH * 0.25 + persp.shadowOffsetY;
            shadow.position.set(groundX, groundY);
            const sc = (state.shadowScale ?? 1) * persp.shadowScaleMult;
            if (shadow._ssBaseW && shadow._ssBaseH) {
                shadow.width = shadow._ssBaseW * sc;
                shadow.height = shadow._ssBaseH * sc;
            }
            else {
                shadow.scale.set(sc, sc);
            }
            const occShadowBoost = 1 + (1 - effectiveOccAlpha) * 0.45;
            const hiddenShadowMult = _getHiddenTokenAlphaMult(token);
            const shAlpha = Math.min(0.48, (state.shadowAlpha ?? 0) * persp.shadowAlphaMult * occShadowBoost) * hiddenShadowMult;
            shadow.alpha = shAlpha;
            shadow.visible = shAlpha > 0.01 && (token.visible ?? true) && !_isTokenHiddenFromViewer(token);
        }
    }
    try {
        globalThis.showstopper?.dynamicItems?.manager?._updateTokenDisplayPositions?.(token);
    }
    catch { /* ignore */ }
    if (is3DCanvasActive() && token.id) {
        // Mirror vertical parabolic jump/hop lift (upward = negative 2D offsetY relative to paceOffsetY) onto Token3D
        const liftPx = state.no3DLift ? 0 : Math.max(0, (Number(state.paceOffsetY) || 0) - (Number(state.offsetY) || 0));
        setToken3DJumpLift(token.id, liftPx);
    }
    _syncDragPreviewFromToken(token);
    _syncMountedDependentsFor(token, batchCtx);
}
/**
 * Synchronize the live drag preview clone (`token._preview`, spawned by Foundry v14 on left-button drag)
 * so dragging an elevated, falling, or hovering token preserves its perspective and live animation under the cursor.
 */
function _syncDragPreviewFromToken(token) {
    const state = token?._ssJumpState;
    const perspState = token?._ssPerspState;
    const preview = token?._preview;
    const pMesh = preview?.mesh;
    if ((!state && !perspState) || !preview || !preview.isPreview || preview.destroyed || !pMesh || pMesh.destroyed)
        return;
    preview._ssPreviewSourceToken = token;
    if (preview._ssPreviewBaseScaleX == null || preview._ssPreviewBaseScaleY == null) {
        preview._ssPreviewBaseScaleX = state?.baseScaleX ?? perspState?.baseScaleX ?? pMesh.scale?.x ?? 1;
        preview._ssPreviewBaseScaleY = state?.baseScaleY ?? perspState?.baseScaleY ?? pMesh.scale?.y ?? 1;
    }
    const cv = globalThis.canvas;
    const grid = cv?.grid?.size ?? 100;
    const sceneDist = Number(cv?.scene?.grid?.distance ?? cv?.grid?.distance) || 5;
    const wGrids = Math.abs(preview.document?.width ?? token.document?.width ?? 1);
    const hGrids = Math.abs(preview.document?.height ?? token.document?.height ?? 1);
    const tokenSize = Math.max(wGrids, hGrids) * grid;
    const tokElev = _getTokenVisualElevation(token);
    const baseElev = getViewedLevelBaseElevation();
    const surfElev = _resolveTokenFloorSurfaceElev(token, tokElev, baseElev);
    const clearance = tokElev - surfElev;
    const hoverBlend = token._ssHoverBlend !== undefined ? Number(token._ssHoverBlend) : (clearance > 0.05 ? 1 : 0);
    const isGrounded = clearance <= 0.05 && hoverBlend <= 0.01 && !token._ssAirJump && !token._ssFallPlunge;
    const pCenter = preview.center ?? {
        x: (preview.document?.x ?? 0) + ((preview.w ?? 100) * 0.5),
        y: (preview.document?.y ?? 0) + ((preview.h ?? 100) * 0.5)
    };
    const hasLiveStage = canZoomZoomStage(cv);
    const liveCamCenter = hasLiveStage ? _getCameraCenter() : null;
    const vertEnabled = getTokenMovementSetting('vertical');
    const persp = vertEnabled
        ? computeElevationPerspective(tokElev, _currentObserverElevation, {
            gridSize: grid,
            gridDistance: sceneDist,
            tokenSize,
            baseElevation: baseElev,
            surfaceElevation: surfElev,
            isGroundedOnSurface: isGrounded,
            hoverBlend,
            tokenCenter: liveCamCenter ? pCenter : null,
            cameraCenter: liveCamCenter
        })
        : _neutralElevationPerspective(tokElev, _currentObserverElevation, sceneDist);
    // Preserve `standingOnToken` visual lift/scale on live drag preview so dragging a mounted/stacked token never snaps flat
    const standingPreviewInfo = getTokenStandingOnTokenInfo(token, tokElev, { hoverBlendOverride: hoverBlend });
    const stPreviewVis = vertEnabled && standingPreviewInfo
        ? _computeStandingOnTokenVisual(token, standingPreviewInfo, pCenter, grid, sceneDist, tokenSize, liveCamCenter, false)
        : null;
    const effectivePerspScale = stPreviewVis
        ? stPreviewVis.finalScale
        : (hasLiveStage ? persp.worldScale : persp.perspectiveScale);
    const offX = (state?.offsetX || 0) + (stPreviewVis ? stPreviewVis.finalOffX : persp.parallaxOffsetX);
    const offY = (state?.offsetY || 0) + (stPreviewVis ? stPreviewVis.finalOffY : (persp.perspectiveOffsetY + persp.parallaxOffsetY));
    pMesh.position?.set?.(pCenter.x + offX, pCenter.y + offY);
    pMesh.scale?.set?.(preview._ssPreviewBaseScaleX * (state?.scaleX ?? 1) * effectivePerspScale, preview._ssPreviewBaseScaleY * (state?.scaleY ?? 1) * effectivePerspScale);
    const baseAngle = preview.document?.lockRotation ? 0 : (preview.document?.rotation ?? 0);
    pMesh.angle = baseAngle + (state?.tiltAngle || 0) + (stPreviewVis ? stPreviewVis.tiltAngle : 0);
    if (preview.border && !preview.border.destroyed) {
        const pw = Number(preview.w) || wGrids * grid;
        const ph = Number(preview.h) || hGrids * grid;
        const steadyScale = (state?.steadyScale ?? 1) * effectivePerspScale;
        const steadyY = (state?.steadyCenterY ?? state?.offsetY ?? 0) + (stPreviewVis ? stPreviewVis.finalOffY : (persp.perspectiveOffsetY + persp.parallaxOffsetY));
        const steadyX = (state?.paceOffsetX || 0) + (stPreviewVis ? stPreviewVis.finalOffX : persp.parallaxOffsetX);
        _setSubContainerBoxTransform(preview.border, pw * 0.5 * (1 - steadyScale) + steadyX, ph * 0.5 * (1 - steadyScale) + steadyY, steadyScale);
    }
}
/**
 * Reset a token's jump/flight state and restore its mesh to baseline transforms without rebuilding `DynamicTokenRing` / `PrimaryCanvasGroup`.
 * Keeps the shadow sprite pooled on the token (`visible = false`), destroying it only when `destroyShadow = true`
 * (token `_onDelete` or scene `canvasTearDown`).
 */
export function clearJumpStateForToken(token, { destroyShadow = false } = {}) {
    if (!token)
        return;
    const prevState = token._ssJumpState;
    const hadState = Boolean(prevState || token._ssJumpShadow || token._ssPerspState);
    token._ssJumpState = null;
    token._ssLastAppliedJump = null;
    token._ssActiveMoveAnim = false;
    token._ssRideMoveActive = false;
    token._ssMoveTrackU = undefined;
    token._ssMoveAnimDurMs = undefined;
    token._ssMoveHasChain = false;
    token._ssFallPlunge = null;
    token._ssAirJump = null;
    token._ssWasFalling = false;
    token._ssHoverBlend = 0;
    token._ssHoverTarget = 0;
    token._ssSwimBlend = 0;
    token._ssSwimTarget = 0;
    token._ssSwimDecel = null;
    token._ssSwimHoldUntil = 0;
    token._ssFallMix = undefined;
    token._ssFallAnticipate = null;
    token._ssLastElevation = _readTokenRawElevation(token);
    token._ssLastLevel = token.document?._source?.level ?? token.document?.level ?? undefined;
    token._ssPrevAnimElevation = undefined;
    token._ssVisualElevation = undefined;
    token._ssTargetElevation = undefined;
    token._ssFlyCruiseSpeed = 0;
    token._ssFlyTilt = 0;
    token._ssFlyDecel = null;
    token._ssFlyHoldUntil = 0;
    token._ssWalkCruiseSpeed = 0;
    token._ssWalkStepPhase = 0;
    token._ssWalkLean = 0;
    token._ssWalkLastEndMs = 0;
    token._ssWalkMode = undefined;
    token._ssWalkSettle = null;
    if (token._ssWalkHoldTimer) {
        clearTimeout(token._ssWalkHoldTimer);
        token._ssWalkHoldTimer = null;
    }
    if (destroyShadow) {
        _registerMountedDependent(token, null);
        token._ssPerspState = null;
        token._ssLandedPlungeElev = undefined;
        _perspectiveTokens.delete(token);
        if (token.mesh)
            _destroyObjectDofFilter(token.mesh);
        _destroyJumpShadow(token);
    }
    else {
        _hideJumpShadow(token);
    }
    _activeJumpTokens.delete(token);
    _hoveringTokens.delete(token);
    _elevAnimatingTokens.delete(token);
    token._ssPerspScale = undefined;
    token._ssPerspOffset = undefined;
    token._ssPerspLiftY = undefined;
    _applyTokenOcclusionAlpha(token, 1, 0, 0, 1);
    token._ssOcclusionAlpha = undefined;
    if (is3DCanvasActive() && token.id) {
        setToken3DJumpLift(token.id, 0);
    }
    if (hadState && token.mesh && !token.mesh.destroyed) {
        const linearCenter = token.center ?? {
            x: (token.document?.x ?? 0) + ((token.w ?? 100) * 0.5),
            y: (token.document?.y ?? 0) + ((token.h ?? 100) * 0.5)
        };
        const meshAnimOffX = Number(token._ssMeshAnimOffset?.x) || 0;
        const meshAnimOffY = Number(token._ssMeshAnimOffset?.y) || 0;
        token.mesh.position?.set?.(linearCenter.x + meshAnimOffX, linearCenter.y + meshAnimOffY);
        const restoreX = prevState?.baseScaleX ?? token._ssPerspState?.baseScaleX ?? token._ssBaseScaleX;
        const restoreY = prevState?.baseScaleY ?? token._ssPerspState?.baseScaleY ?? token._ssBaseScaleY;
        if (restoreX != null && restoreY != null) {
            token.mesh.scale?.set?.(restoreX, restoreY);
        }
        const baseAngle = token.document?.lockRotation ? 0 : (token.document?.rotation ?? 0);
        token.mesh.angle = baseAngle;
    }
    if (!destroyShadow) {
        _applyStationaryPerspectiveToToken(token);
    }
    else {
        _syncMountedDependentsFor(token);
    }
    if (hadState) {
        try {
            globalThis.showstopper?.dynamicItems?.manager?._updateTokenDisplayPositions?.(token);
        }
        catch { /* ignore */ }
    }
}
/* --------------------- Continuous `Idle Hover` & Vertical Ticker (`fly` / `fall` / `airJump`) --------------------- */
function _getTicker() {
    return globalThis.canvas?.app?.ticker ?? globalThis.PIXI?.Ticker?.shared ?? null;
}
function _tokenPhaseOffset(token) {
    const id = String(token?.document?.id ?? token?.id ?? '');
    let h = 0;
    for (let i = 0; i < id.length; i++)
        h = ((h << 5) - h + id.charCodeAt(i)) | 0;
    return (Math.abs(h) % 628) * 0.01;
}
function _stepElevationValue(current, target, dtSec, gridDist = 5) {
    const unitScale = Math.max(0.1, (Number(gridDist) || 5) / 5);
    const eps = 0.2 * unitScale;
    const diff = target - current;
    if (Math.abs(diff) <= eps) {
        return { value: target, moving: false };
    }
    const step = diff * Math.min(1, dtSec * 11.5) + (diff > 0 ? 1 : -1) * Math.min(Math.abs(diff), dtSec * 18.0 * unitScale);
    if (Math.abs(step) >= Math.abs(diff) || Math.abs(target - (current + step)) <= eps) {
        return { value: target, moving: false };
    }
    return { value: current + step, moving: true };
}
/** Cross-fade duration (s) between `Idle Hover` and the `Falling` loop when a token switches between flight and free fall mid-air. */
const AIR_LOOP_MIX_SEC = 0.45;
/** How long (ms) a movement-action toggle may anticipate the `falling` ActiveEffect round-trip before the status is authoritative again. */
const FALL_ANTICIPATION_MS = 1500;
/** Linear blend of two frame states (numeric fields only; fields present in a single frame are taken as is). */
function _lerpJumpFrame(a, b, t) {
    const out = { ...a };
    for (const key of Object.keys(b)) {
        const bv = b[key];
        if (typeof bv !== 'number')
            continue;
        const av = a[key];
        out[key] = typeof av === 'number' ? av + (bv - av) * t : bv;
    }
    return out;
}
/** Phase speed of the shared air loop clock (`Idle Hover` 2.35 rad/s, `Falling` 1.90 rad/s), blended by the cross-fade. */
function _airLoopPhaseRate(mix) {
    return 2.35 + (1.90 - 2.35) * Math.max(0, Math.min(1, Number(mix) || 0));
}
/**
 * Step the `Idle Hover` (`0`) ↔ `Falling` (`1`) cross-fade (`token._ssFallMix`) toward `target`.
 * Snaps when the air loop is entered from the ground (`snap`) or has no prior mix state.
 */
function _stepAirLoopMix(token, target, dtSec, snap) {
    const cur = Number(token._ssFallMix);
    if (snap || !Number.isFinite(cur)) {
        token._ssFallMix = target;
        return target;
    }
    const rate = dtSec / AIR_LOOP_MIX_SEC;
    const next = cur < target ? Math.min(target, cur + rate) : Math.max(target, cur - rate);
    token._ssFallMix = next;
    return next;
}
/**
 * Air loop frame for an airborne token: `Idle Hover` and the `Falling` loop share `blend` and the phase clock,
 * and are cross-faded by `token._ssFallMix` so toggling flight mid-air never pops the token's pose.
 */
function _computeAirLoopFrame(token, blend, phase, gridSize, tokenSize) {
    const mix = Math.max(0, Math.min(1, Number(token?._ssFallMix) || 0));
    if (mix <= 0.001)
        return computeIdleHoverFrame(blend, phase, { gridSize, tokenSize, verticalBoost: 0 });
    const fall = computeFallingLoopFrame(blend, phase, { gridSize, tokenSize, elevation: _getTokenVisualElevation(token) });
    if (mix >= 0.999)
        return fall;
    const hover = computeIdleHoverFrame(blend, phase, { gridSize, tokenSize, verticalBoost: 0 });
    return _lerpJumpFrame(hover, fall, _smootherstep(mix));
}
/**
 * Pending visual falling state after an in-place movement-action toggle (`fly` ↔ ground), used until the
 * `falling` ActiveEffect round-trip lands. Returns `null` once the status is authoritative again.
 */
function _getFallAnticipation(token) {
    const pending = token?._ssFallAnticipate;
    if (!pending)
        return null;
    const now = nowWallMs();
    if (now > Number(pending.until) || isTokenFalling(token) === Boolean(pending.falling)) {
        token._ssFallAnticipate = null;
        return null;
    }
    return Boolean(pending.falling);
}
const _tickAppliedJumpTokens = new Set();
function _assignJumpState(token, frame, baseScaleX, baseScaleY, elevation) {
    if (elevation !== undefined)
        frame.elevation = elevation;
    frame.baseScaleX = baseScaleX;
    frame.baseScaleY = baseScaleY;
    token._ssJumpState = frame;
}
function _tickHoverTokens() {
    const now = nowWallMs();
    // Clamp timestep `dtSec <= 0.025` (25 ms) so a heavy synchronous `updateToken` frame in Foundry v14
    // (`initializeSources` + `canvas.perception` vision/lighting rebuild) never jumps `vf.u` ahead by 5–6 frames.
    const rawElapsedMs = _lastHoverTickMs ? (now - _lastHoverTickMs) : 16.67;
    const effectiveElapsedMs = rawElapsedMs < 2.0 ? 16.67 : rawElapsedMs;
    const realDtSec = Math.min(0.025, Math.max(0.004, effectiveElapsedMs * 0.001));
    // Token visuals (altitude glide, hover bob, jumps, falls) follow per-token time dilation
    // (`getTokenTimeScale(token)` is 1.0 for ignored tokens even during a 100% time stop);
    // the observer/camera pass below keeps `realDtSec` so the view stays responsive in slow-mo.
    _lastHoverTickMs = now;
    const cvTick = globalThis.canvas;
    const grid = cvTick?.grid?.size ?? 100;
    const sceneDistTick = Number(cvTick?.scene?.grid?.distance ?? cvTick?.grid?.distance) || 5;
    // 1) Smoothly interpolate visual elevation across all tokens changing altitude (`_elevAnimatingTokens`),
    //    covering both `'fly'` and `'walk'` movement modes
    let elevBatchCtx;
    for (const token of _elevAnimatingTokens) {
        if (!token || token.destroyed || token.isPreview || !token.mesh || token.mesh.destroyed) {
            _elevAnimatingTokens.delete(token);
            continue;
        }
        if (isTokenExcludedFromHover(token)) {
            _clearExcludedTokenHoverState(token);
            continue;
        }
        if (token._ssFallPlunge || token._ssAirJump) {
            _elevAnimatingTokens.delete(token);
            continue;
        }
        const rawElev = _readTokenRawElevation(token);
        token._ssTargetElevation = rawElev;
        if (Number.isFinite(token._ssVisualElevation)) {
            const tokDtSec = realDtSec * getTokenTimeScale(token);
            const stepped = _stepElevationValue(Number(token._ssVisualElevation), rawElev, tokDtSec, sceneDistTick);
            token._ssVisualElevation = stepped.value;
            if (!stepped.moving)
                _elevAnimatingTokens.delete(token);
        }
        else {
            token._ssVisualElevation = rawElev;
            _elevAnimatingTokens.delete(token);
        }
        if (!token._ssJumpState && !_hoveringTokens.has(token)) {
            if (!elevBatchCtx)
                elevBatchCtx = _buildPerspectiveBatchCtx(cvTick);
            _applyStationaryPerspectiveToToken(token, undefined, elevBatchCtx);
        }
    }
    // 2) Smoothly interpolate viewpoint altitude (`_currentObserverElevation -> _targetObserverElevation`).
    //    When the controlled token itself is actively animating its elevation (`obsTok._ssVisualElevation`),
    //    lock camera altitude to its instantaneous elevation frame-for-frame so `deltaElevation === 0` with zero lag.
    _targetObserverElevation = getTargetObserverElevation();
    const obsTok = _observerElevationOverride === null ? _getActiveObserverToken() : null;
    let obsChangedThisTick = false;
    let obsStillMoving = false;
    if (obsTok &&
        Number.isFinite(obsTok._ssVisualElevation) &&
        (_elevAnimatingTokens.has(obsTok) || Boolean(obsTok._ssFallPlunge) || Boolean(obsTok._ssAirJump))) {
        if (Math.abs(_currentObserverElevation - obsTok._ssVisualElevation) > 0.001) {
            _currentObserverElevation = Number(obsTok._ssVisualElevation);
            obsChangedThisTick = true;
        }
        obsStillMoving = true;
    }
    else {
        const steppedObs = _stepElevationValue(_currentObserverElevation, _targetObserverElevation, realDtSec, sceneDistTick);
        if (steppedObs.value !== _currentObserverElevation) {
            _currentObserverElevation = steppedObs.value;
            obsChangedThisTick = true;
        }
        obsStillMoving = steppedObs.moving;
    }
    _tickAppliedJumpTokens.clear();
    const hoverBatchCtx = _hoveringTokens.size > 0 ? _buildPerspectiveBatchCtx(cvTick) : undefined;
    const obsElevAtLoopStart = _currentObserverElevation;
    const viewPivot = cvTick?.stage?.pivot;
    const viewScale = Math.max(0.05, Number(cvTick?.stage?.scale?.x) || 1);
    const viewScreenW = Number(cvTick?.app?.screen?.width);
    const viewScreenH = Number(cvTick?.app?.screen?.height);
    const hasHoverViewBounds = Number.isFinite(viewPivot?.x) &&
        Number.isFinite(viewPivot?.y) &&
        Number.isFinite(viewScreenW) &&
        viewScreenW > 0 &&
        Number.isFinite(viewScreenH) &&
        viewScreenH > 0;
    const hoverHalfW = hasHoverViewBounds ? (viewScreenW * 0.5) / viewScale : 0;
    const hoverHalfH = hasHoverViewBounds ? (viewScreenH * 0.5) / viewScale : 0;
    for (const token of _hoveringTokens) {
        if (!token || token.destroyed || token.isPreview || !token.mesh || token.mesh.destroyed) {
            _hoveringTokens.delete(token);
            continue;
        }
        if (isTokenExcludedFromHover(token)) {
            _clearExcludedTokenHoverState(token);
            continue;
        }
        const rawElev = _readTokenRawElevation(token);
        token._ssTargetElevation = rawElev;
        if (!_elevAnimatingTokens.has(token) && !token._ssFallPlunge && !token._ssAirJump) {
            token._ssVisualElevation = rawElev;
        }
        // While active horizontal `jump` or `fly` movement is running, `onAnimate` drives the frames;
        // however, falling (`_ssFallPlunge` and `isTokenFalling`) and vertical jumps (`_ssAirJump`) are ALWAYS clocked by `_tickHoverTokens` via real `dtSec`!
        if (token._ssActiveMoveAnim && !token._ssFallPlunge && !token._ssAirJump && !isTokenFalling(token))
            continue;
        const dtSec = realDtSec * getTokenTimeScale(token);
        const wGrids = Math.abs(token.document?.width ?? 1);
        const hGrids = Math.abs(token.document?.height ?? 1);
        const tokenSize = Math.max(wGrids, hGrids) * grid;
        const { x: baseScaleX, y: baseScaleY } = _resolveBaseScale(token);
        // 2a) High-speed gravitational plunge and ground impact (`_ssFallPlunge`, including clicking `Falling` / `plummet()`)
        const plunge = token._ssFallPlunge;
        if (plunge && !getTokenMovementSetting('fall')) {
            token._ssFallPlunge = null;
            const savedElev = rawElev;
            clearJumpStateForToken(token);
            token._ssLastElevation = savedElev;
            token._ssVisualElevation = savedElev;
            token._ssTargetElevation = savedElev;
            continue;
        }
        if (plunge) {
            plunge.elapsed = (Number(plunge.elapsed) || 0) + dtSec * 1000;
            let durMs = Math.max(120, Number(plunge.durationMs) || 700);
            let u = Math.max(0, Math.min(1, plunge.elapsed / durMs));
            // Parkour roll latch: holding `W` before ground impact (`u < FALL_IMPACT_T`) switches
            // Phase 2 seamlessly into a 360° landing roll while preserving exact free-fall progress `tFall`.
            if (!plunge.landingRoll &&
                plunge.allowMidAirRollLatch !== false &&
                u < FALL_IMPACT_T &&
                token.controlled &&
                isLandingRollKeyHeld()) {
                const tFall = u / FALL_IMPACT_T;
                const dropSpan = plunge.fromElevation - plunge.toElevation;
                plunge.landingRoll = true;
                plunge.rollDir = _resolveLandingRollDir(token, plunge.dx);
                const nextDur = computeFallDurationMs(dropSpan, plunge.gridDistance, undefined, { landingRoll: true });
                const nextImpactT = computeFallImpactT(dropSpan, plunge.gridDistance, { landingRoll: true });
                plunge.durationMs = nextDur;
                plunge.elapsed = tFall * nextImpactT * nextDur;
                durMs = nextDur;
                u = Math.max(0, Math.min(1, plunge.elapsed / durMs));
                _broadcastLandingRoll(token, plunge.rollDir);
            }
            const frame = computeFallPlungeFrame(u, {
                fromElevation: plunge.fromElevation,
                toElevation: plunge.toElevation,
                gridSize: grid,
                tokenSize,
                gridDistance: plunge.gridDistance,
                startOffsetX: plunge.startOffsetX,
                startOffsetY: plunge.startOffsetY,
                startTilt: plunge.startTilt,
                startScaleX: plunge.startScaleX,
                startScaleY: plunge.startScaleY,
                landingRoll: Boolean(plunge.landingRoll),
                rollDir: plunge.rollDir ?? 1
            });
            token._ssVisualElevation = frame.visualElevation;
            token._ssHoverBlend = Math.max(0, 1 - frame.fallProgress);
            if (!plunge._splashFired && (frame.fallProgress >= 0.98 || u >= 1)) {
                plunge._splashFired = true;
                if (typeof plunge._onImpactHandoff === 'function') {
                    const handoff = plunge._onImpactHandoff;
                    plunge._onImpactHandoff = null;
                    token._ssFallPlunge = null;
                    token._ssVisualElevation = rawElev;
                    clearJumpStateForToken(token);
                    token._ssLastElevation = rawElev;
                    token._ssTargetElevation = rawElev;
                    if (!isTokenFalling(token))
                        token._ssLandedPlungeElev = undefined;
                    try {
                        handoff(token);
                    }
                    catch { /* noop */ }
                    continue;
                }
                triggerWildCanvasSplash(token, {
                    elevation: plunge.toElevation,
                    phase: 'land',
                    scale: plunge.landingRoll ? 0.85 : 1.25
                });
            }
            if (plunge.landingRoll && !plunge._rollDustFired && frame.fallProgress >= 0.99) {
                const rollImpactT = computeFallImpactT(plunge.fromElevation - plunge.toElevation, plunge.gridDistance, { landingRoll: true });
                const tRoll = (u - rollImpactT) / Math.max(1e-4, 1 - rollImpactT);
                if (tRoll >= 0.45 && tRoll < 0.88) {
                    plunge._rollDustFired = true;
                    triggerWildCanvasSplash(token, {
                        elevation: plunge.toElevation,
                        phase: 'land',
                        scale: 0.55
                    });
                }
            }
            if (token === obsTok) {
                if (Math.abs(_currentObserverElevation - frame.visualElevation) > 1e-7) {
                    _currentObserverElevation = frame.visualElevation;
                    obsChangedThisTick = true;
                }
                obsStillMoving = u < 1;
            }
            if (u >= 1) {
                token._ssFallPlunge = null;
                token._ssVisualElevation = rawElev;
                const landedAtSupport = _isLandedPlungeSuppressed(token, rawElev);
                const stillFalling = !landedAtSupport && isTokenFalling(token) && !_isTokenHiddenFromViewer(token);
                const stillFlying = !stillFalling && isTokenInFlyMode(token) && !_isTokenHiddenFromViewer(token);
                if (stillFalling || stillFlying) {
                    token._ssHoverBlend = 1;
                    token._ssHoverTarget = 1;
                    token._ssWasFalling = stillFalling;
                    token._ssFallMix = stillFalling ? 1 : 0;
                }
                else {
                    const savedElev = rawElev;
                    const keepSuppressed = landedAtSupport && isTokenFalling(token);
                    clearJumpStateForToken(token);
                    token._ssLastElevation = savedElev;
                    token._ssVisualElevation = savedElev;
                    token._ssTargetElevation = savedElev;
                    if (!keepSuppressed && !isTokenFalling(token)) {
                        token._ssLandedPlungeElev = undefined;
                    }
                    continue;
                }
            }
            else {
                _assignJumpState(token, frame, baseScaleX, baseScaleY, frame.visualElevation);
                _activeJumpTokens.add(token);
                applyJumpStateToToken(token, _currentObserverElevation === obsElevAtLoopStart ? hoverBatchCtx : undefined);
                _tickAppliedJumpTokens.add(token);
                continue;
            }
        }
        // 2a-up) In-place vertical jump into mid-air (`_ssAirJump`) when elevation increases into unsupported air:
        const airJump = token._ssAirJump;
        if (airJump && !getTokenMovementSetting('jump')) {
            token._ssAirJump = null;
            const savedElev = rawElev;
            clearJumpStateForToken(token);
            token._ssLastElevation = savedElev;
            token._ssVisualElevation = savedElev;
            token._ssTargetElevation = savedElev;
            continue;
        }
        if (airJump) {
            airJump.elapsed = (Number(airJump.elapsed) || 0) + dtSec * 1000;
            const durMs = Math.max(120, Number(airJump.durationMs) || 535);
            const u = Math.max(0, Math.min(1, airJump.elapsed / durMs));
            const fallingNowForJump = isTokenFalling(token) && !_isTokenHiddenFromViewer(token);
            const frame = computeAirJumpFrame(u, {
                fromElevation: airJump.fromElevation,
                toElevation: airJump.toElevation,
                gridSize: grid,
                tokenSize,
                gridDistance: airJump.gridDistance,
                startedGrounded: airJump.startedGrounded,
                endInFalling: fallingNowForJump,
                startOffsetX: airJump.startOffsetX,
                startOffsetY: airJump.startOffsetY,
                startTilt: airJump.startTilt,
                startScaleX: airJump.startScaleX,
                startScaleY: airJump.startScaleY
            });
            token._ssVisualElevation = frame.visualElevation;
            token._ssHoverBlend = frame.climbProgress;
            if (!airJump._splashFired && u >= AIR_JUMP_LAUNCH_T) {
                airJump._splashFired = true;
                triggerWildCanvasSplash(token, {
                    elevation: airJump.fromElevation,
                    phase: 'takeoff'
                });
            }
            if (token === obsTok) {
                if (Math.abs(_currentObserverElevation - frame.visualElevation) > 1e-7) {
                    _currentObserverElevation = frame.visualElevation;
                    obsChangedThisTick = true;
                }
                obsStillMoving = u < 1;
            }
            if (u >= 1) {
                token._ssAirJump = null;
                token._ssVisualElevation = rawElev;
                const stillFalling = isTokenFalling(token) && !_isTokenHiddenFromViewer(token);
                const stillFlying = !stillFalling && isTokenInFlyMode(token) && !_isTokenHiddenFromViewer(token);
                if (stillFalling) {
                    token._ssHoverBlend = 1;
                    token._ssHoverTarget = 1;
                    token._ssHoverPhase = 0;
                    token._ssWasFalling = true;
                    token._ssFallMix = 1;
                    const nextFallFrame = computeFallingLoopFrame(1, 0, {
                        gridSize: grid,
                        tokenSize,
                        elevation: rawElev
                    });
                    _assignJumpState(token, nextFallFrame, baseScaleX, baseScaleY);
                    _activeJumpTokens.add(token);
                    applyJumpStateToToken(token, _currentObserverElevation === obsElevAtLoopStart ? hoverBatchCtx : undefined);
                    _tickAppliedJumpTokens.add(token);
                    continue;
                }
                else if (stillFlying) {
                    token._ssHoverBlend = 1;
                    token._ssHoverTarget = 1;
                    token._ssHoverPhase = 0;
                    token._ssWasFalling = false;
                    token._ssFallMix = 0;
                }
                else {
                    const savedElev = rawElev;
                    clearJumpStateForToken(token);
                    token._ssLastElevation = savedElev;
                    token._ssVisualElevation = savedElev;
                    token._ssTargetElevation = savedElev;
                    continue;
                }
            }
            else {
                _assignJumpState(token, frame, baseScaleX, baseScaleY, frame.visualElevation);
                _activeJumpTokens.add(token);
                applyJumpStateToToken(token, _currentObserverElevation === obsElevAtLoopStart ? hoverBatchCtx : undefined);
                _tickAppliedJumpTokens.add(token);
                continue;
            }
        }
        // 2b) Continuous free-fall animation while the `Falling` status (`statusId: "falling"`) is active
        //     (or while an in-place `fly` ↔ ground action toggle still awaits its `falling` ActiveEffect round-trip)
        const landedSuppressFall = _isLandedPlungeSuppressed(token, rawElev);
        if (landedSuppressFall && !isTokenFalling(token)) {
            token._ssLandedPlungeElev = undefined;
        }
        const anticipatedFall = _getFallAnticipation(token);
        const logicalFallingNow = anticipatedFall ?? isTokenFalling(token);
        const isFallingNow = !landedSuppressFall && getTokenMovementSetting('fall') && logicalFallingNow && !_isTokenHiddenFromViewer(token);
        if (isFallingNow) {
            token._ssWasFalling = true;
            token._ssHoverTarget = 1;
            let blend = Number(token._ssHoverBlend) || 0;
            // Mid-air `Idle Hover` -> `Falling` cross-fades; a fall started from the ground snaps straight into the loop
            const mix = _stepAirLoopMix(token, 1, dtSec, blend <= 0.001);
            if (token._ssHoverPhase == null)
                token._ssHoverPhase = _tokenPhaseOffset(token);
            token._ssHoverPhase = (token._ssHoverPhase + dtSec * _airLoopPhaseRate(mix)) % (Math.PI * 200);
            const rate = dtSec / 0.22;
            if (blend < 1)
                blend = Math.min(1, blend + rate);
            token._ssHoverBlend = blend;
            token._ssFlyDecel = null;
            // Skip per-frame idle falling visual math for steady-state off-screen tokens
            if (hasHoverViewBounds &&
                blend >= 0.999 &&
                mix >= 0.999 &&
                !token.controlled &&
                token !== obsTok &&
                token._ssJumpState &&
                !_isTokenNearViewport(token, viewPivot.x, viewPivot.y, hoverHalfW, hoverHalfH, grid)) {
                continue;
            }
            const fallFrame = _computeAirLoopFrame(token, blend, token._ssHoverPhase, grid, tokenSize);
            _assignJumpState(token, fallFrame, baseScaleX, baseScaleY);
            _activeJumpTokens.add(token);
            applyJumpStateToToken(token, _currentObserverElevation === obsElevAtLoopStart ? hoverBatchCtx : undefined);
            _tickAppliedJumpTokens.add(token);
            continue;
        }
        token._ssWasFalling = false;
        // IMPORTANT: Do NOT check `token.visible` in `wantFly`!
        // In Foundry VTT v14, `PlaceableObject#draw()` temporarily sets `this.visible = false` BEFORE `Hooks.callAll("drawToken")`
        // and across `await this._draw()`. Checking `token.visible` would trigger a bogus landing on every mid-air token redraw!
        // A pending `fly` selection (`anticipatedFall === false`) keeps the token aloft while `falling` is still being removed.
        const wantFly = anticipatedFall === false
            ? (getTokenMovementSetting('fly') && !_isTokenHiddenFromViewer(token))
            : (isTokenInFlyMode(token) && !_isTokenHiddenFromViewer(token));
        const wantSwim = !wantFly && isTokenInSwimMode(token) && !_isTokenHiddenFromViewer(token);
        if (wantFly) {
            token._ssSwimBlend = 0;
            token._ssSwimTarget = 0;
            token._ssSwimDecel = null;
            token._ssSwimHoldUntil = 0;
        }
        const walkSettle = token._ssWalkSettle;
        if (walkSettle && !wantFly && !wantSwim) {
            walkSettle.elapsed = (Number(walkSettle.elapsed) || 0) + dtSec;
            const durSec = Math.max(0.05, Number(walkSettle.duration) || 0.14);
            const tSettle = Math.min(1, walkSettle.elapsed / durSec);
            const decay = 1 - _smootherstep(tSettle);
            if (tSettle >= 1 || !walkSettle.startState) {
                token._ssWalkSettle = null;
                const savedElev = token._ssLastElevation;
                clearJumpStateForToken(token);
                token._ssLastElevation = savedElev;
                continue;
            }
            const st = walkSettle.startState;
            const settledFrame = {
                u: 1,
                flightProgress: 1,
                arcFactor: (Number(st.arcFactor) || 0) * decay,
                paceOffsetX: (Number(st.paceOffsetX) || 0) * decay,
                paceOffsetY: (Number(st.paceOffsetY) || 0) * decay,
                offsetX: (Number(st.offsetX) || 0) * decay,
                offsetY: (Number(st.offsetY) || 0) * decay,
                steadyLiftY: (Number(st.steadyLiftY) || 0) * decay,
                steadyScale: 1,
                scaleX: 1 + ((Number(st.scaleX) || 1) - 1) * decay,
                scaleY: 1 + ((Number(st.scaleY) || 1) - 1) * decay,
                tiltAngle: (Number(st.tiltAngle) || 0) * decay,
                shadowScale: 1 + ((Number(st.shadowScale) || 1) - 1) * decay,
                shadowAlpha: (Number(st.shadowAlpha) || 0) * decay,
                no3DLift: Boolean(st.no3DLift)
            };
            _assignJumpState(token, settledFrame, baseScaleX, baseScaleY, rawElev);
            _activeJumpTokens.add(token);
            applyJumpStateToToken(token, _currentObserverElevation === obsElevAtLoopStart ? hoverBatchCtx : undefined);
            _tickAppliedJumpTokens.add(token);
            continue;
        }
        if (walkSettle && (wantFly || wantSwim)) {
            token._ssWalkSettle = null;
        }
        // 2c) Continuous `Idle Swim` water bobbing when in swimming mode (`movementAction: 'swim'` or `swimming` status)
        //     and not hovering/falling in mid-air
        const curHoverBlend = Number(token._ssHoverBlend) || 0;
        const curSwimBlend = Number(token._ssSwimBlend) || 0;
        if (!wantFly && curHoverBlend <= 0.001 && (wantSwim || curSwimBlend > 0.001)) {
            if (wantSwim && token._ssSwimHoldUntil && now < Number(token._ssSwimHoldUntil)) {
                continue;
            }
            token._ssSwimHoldUntil = 0;
            const sTarget = wantSwim ? 1 : 0;
            token._ssSwimTarget = sTarget;
            let sBlend = curSwimBlend;
            if (token._ssSwimPhase == null)
                token._ssSwimPhase = _tokenPhaseOffset(token);
            token._ssSwimPhase = (token._ssSwimPhase + dtSec) % (Math.PI * 200);
            const sRate = dtSec / (sTarget > sBlend ? 0.36 : 0.32);
            if (sBlend < sTarget)
                sBlend = Math.min(sTarget, sBlend + sRate);
            else if (sBlend > sTarget)
                sBlend = Math.max(sTarget, sBlend - sRate);
            token._ssSwimBlend = sBlend;
            if (sBlend <= 0.001 && sTarget === 0) {
                const savedElev = token._ssLastElevation;
                clearJumpStateForToken(token);
                token._ssLastElevation = savedElev;
                continue;
            }
            // Skip per-frame idle swim visual math for steady-state off-screen tokens (preserving completion when sTarget === 0)
            if (hasHoverViewBounds &&
                sBlend >= 0.999 &&
                sTarget === 1 &&
                !token._ssSwimDecel &&
                !token.controlled &&
                token !== obsTok &&
                token._ssJumpState &&
                !_isTokenNearViewport(token, viewPivot.x, viewPivot.y, hoverHalfW, hoverHalfH, grid)) {
                continue;
            }
            const swimFrame = computeIdleSwimFrame(sBlend, token._ssSwimPhase, { gridSize: grid, tokenSize });
            const sDecel = token._ssSwimDecel;
            if (sDecel && sDecel.duration > 0) {
                sDecel.elapsed = (Number(sDecel.elapsed) || 0) + dtSec;
                const tDecel = Math.min(1, sDecel.elapsed / sDecel.duration);
                const decay = 1 - _smootherstep(tDecel);
                swimFrame.offsetX = (swimFrame.offsetX || 0) + (sDecel.offsetX || 0) * decay;
                swimFrame.offsetY = (swimFrame.offsetY || 0) + (sDecel.offsetY || 0) * decay;
                swimFrame.tiltAngle = (swimFrame.tiltAngle || 0) + (sDecel.tilt || 0) * decay;
                swimFrame.scaleX = (swimFrame.scaleX || 1) + ((sDecel.scaleX || 1) - 1) * decay;
                swimFrame.scaleY = (swimFrame.scaleY || 1) + ((sDecel.scaleY || 1) - 1) * decay;
                if (tDecel >= 1)
                    token._ssSwimDecel = null;
            }
            _assignJumpState(token, swimFrame, baseScaleX, baseScaleY);
            _activeJumpTokens.add(token);
            applyJumpStateToToken(token, _currentObserverElevation === obsElevAtLoopStart ? hoverBatchCtx : undefined);
            _tickAppliedJumpTokens.add(token);
            continue;
        }
        if (wantFly && token._ssFlyHoldUntil && now < Number(token._ssFlyHoldUntil)) {
            continue;
        }
        token._ssFlyHoldUntil = 0;
        const target = wantFly ? 1 : 0;
        token._ssHoverTarget = target;
        let blend = Number(token._ssHoverBlend) || 0;
        // Mid-air `Falling` -> `Idle Hover` cross-fades; a takeoff from the ground snaps straight into hover
        const mix = _stepAirLoopMix(token, 0, dtSec, blend <= 0.001);
        if (token._ssHoverPhase == null)
            token._ssHoverPhase = _tokenPhaseOffset(token);
        token._ssHoverPhase = (token._ssHoverPhase + dtSec * _airLoopPhaseRate(mix)) % (Math.PI * 200);
        const rate = dtSec / (target > blend ? 0.44 : 0.38);
        if (blend < target)
            blend = Math.min(target, blend + rate);
        else if (blend > target)
            blend = Math.max(target, blend - rate);
        token._ssHoverBlend = blend;
        if (blend <= 0.001 && target === 0) {
            const savedElev = token._ssLastElevation;
            clearJumpStateForToken(token);
            token._ssLastElevation = savedElev;
            continue;
        }
        // Skip per-frame idle hover math & perspective updates for steady-state off-screen tokens
        if (hasHoverViewBounds &&
            blend >= 0.999 &&
            target === 1 &&
            !token._ssFlyDecel &&
            !token.controlled &&
            token !== obsTok &&
            token._ssJumpState) {
            const tx = Number(token.x ?? token.document?.x ?? 0) + tokenSize * 0.5;
            const ty = Number(token.y ?? token.document?.y ?? 0) + tokenSize * 0.5;
            const margin = tokenSize * 3 + 300;
            if (Math.abs(tx - viewPivot.x) > hoverHalfW + margin || Math.abs(ty - viewPivot.y) > hoverHalfH + margin) {
                continue;
            }
        }
        const frame = _computeAirLoopFrame(token, blend, token._ssHoverPhase, grid, tokenSize);
        // When WASD flight ends right after key release, smoothly finish inertial braking and bank recovery
        const decel = token._ssFlyDecel;
        if (decel && decel.duration > 0) {
            decel.elapsed = (Number(decel.elapsed) || 0) + dtSec;
            const tDecel = Math.min(1, decel.elapsed / decel.duration);
            const decay = 1 - _smootherstep(tDecel);
            frame.paceOffsetX = (decel.offsetX || 0) * decay;
            frame.paceOffsetY = (decel.offsetY || 0) * decay;
            frame.offsetX = (frame.offsetX || 0) + frame.paceOffsetX;
            frame.offsetY = (frame.offsetY || 0) + frame.paceOffsetY;
            frame.steadyLiftY = (frame.steadyLiftY || 0) + frame.paceOffsetY;
            frame.tiltAngle = (frame.tiltAngle || 0) + (decel.tilt || 0) * decay;
            token._ssFlyTilt = frame.tiltAngle;
            token._ssFlyCruiseSpeed = (decel.speed || 0) * decay;
            if (tDecel >= 1) {
                token._ssFlyDecel = null;
                token._ssFlyTilt = 0;
                token._ssFlyCruiseSpeed = 0;
            }
        }
        _assignJumpState(token, frame, baseScaleX, baseScaleY);
        _activeJumpTokens.add(token);
        applyJumpStateToToken(token, _currentObserverElevation === obsElevAtLoopStart ? hoverBatchCtx : undefined);
        _tickAppliedJumpTokens.add(token);
    }
    const stageScaleBefore = Number(cvTick?.stage?.scale?.x) || 1;
    const stagePivotXBefore = Number(cvTick?.stage?.pivot?.x) || 0;
    const stagePivotYBefore = Number(cvTick?.stage?.pivot?.y) || 0;
    const hasAirborneCamBefore = Boolean(_airborneCameraTarget);
    if (obsChangedThisTick) {
        _updateSceneCameraAndDepthOfField(_currentObserverElevation, true, obsStillMoving || hasAirborneCamBefore);
    }
    const camStep = _stepAirborneCameraTarget(realDtSec, obsStillMoving);
    const anyCamStillMoving = obsStillMoving || camStep.stillMoving;
    if (obsChangedThisTick || camStep.moved) {
        const stageChanged = camStep.moved
            || Math.abs((Number(cvTick?.stage?.scale?.x) || 1) - stageScaleBefore) > 1e-5
            || Math.abs((Number(cvTick?.stage?.pivot?.x) || 0) - stagePivotXBefore) > 0.05
            || Math.abs((Number(cvTick?.stage?.pivot?.y) || 0) - stagePivotYBefore) > 0.05;
        // Skip re-applying tokens that already ran `applyJumpStateToToken` this tick under identical camera & observer elevation
        const skipTokens = (!stageChanged && _currentObserverElevation === obsElevAtLoopStart) ? _tickAppliedJumpTokens : null;
        _updateSceneTokensPerspective(false, anyCamStillMoving, obsChangedThisTick && !camStep.moved, skipTokens);
    }
    else if (!anyCamStillMoving && _pendingFinalAltitudePanSync) {
        _flushFinalAltitudePanSync();
    }
    _tickAppliedJumpTokens.clear();
    if (!_hoveringTokens.size && !_elevAnimatingTokens.size && !anyCamStillMoving)
        _stopHoverTicker();
}
let _attachedTickerInstance = null;
function _ensureHoverTicker() {
    const ticker = _getTicker();
    if (!ticker || typeof ticker.add !== 'function')
        return;
    if (_hoverTickerAttached && _attachedTickerInstance === ticker)
        return;
    if (_attachedTickerInstance && _attachedTickerInstance !== ticker) {
        try {
            _attachedTickerInstance.remove?.(_tickHoverTokens);
        }
        catch { /* ignore */ }
    }
    _lastHoverTickMs = nowWallMs();
    ticker.add(_tickHoverTokens);
    _attachedTickerInstance = ticker;
    _hoverTickerAttached = true;
}
function _stopHoverTicker() {
    if (!_hoverTickerAttached && !_attachedTickerInstance)
        return;
    const ticker = _attachedTickerInstance ?? _getTicker();
    try {
        ticker?.remove?.(_tickHoverTokens);
    }
    catch { /* ignore */ }
    _attachedTickerInstance = null;
    _hoverTickerAttached = false;
    _lastHoverTickMs = 0;
}
/**
 * Prevent a landed fall plunge from bouncing back into the continuous falling loop
 * while `dnd5e`'s delayed `deleteActiveEffect('falling')` is still pending on the actor.
 */
function _isLandedPlungeSuppressed(token, elev, supported) {
    const landedElev = token?._ssLandedPlungeElev;
    if (!Number.isFinite(landedElev))
        return false;
    if (Math.abs(elev - Number(landedElev)) > 0.05)
        return false;
    return supported !== undefined ? supported : _isSupportedAtElevation(token, elev);
}
/**
 * Synchronize a token's `Idle Hover`, `Falling`, vertical air-jump (`_ssAirJump`), and takeoff/landing state.
 * Takeoff (`blend: 0 -> 1`) plays ONLY when lifting off from support (`prevElev <= 0` -> `curElev > 0`),
 * and landing (`blend: 1 -> 0`) plays ONLY when touching down (`curElev <= 0`) or leaving `fly` mode.
 * When a non-flying token gains elevation into unsupported air (`!hasLandingSurface`),
 * triggers a ballistic upward air-jump (`_ssAirJump`).
 * While `Falling` (`isTokenFalling(token)`) is active, enters the continuous falling loop,
 * and upon reaching a solid surface (`_isSupportedAtElevation`) or calling `plummet()`, plays the dive-and-impact (`_ssFallPlunge`).
 * Stepwise descent via `Q` (`core.descend`) while still over open air (`!hasLandingSurface`) does NOT trigger a premature landing.
 */
function _clearExcludedTokenHoverState(token, curElev, curLevel, changed) {
    if (!token)
        return;
    const elev = Number.isFinite(Number(curElev)) ? Number(curElev) : _readTokenRawElevation(token);
    const lvl = curLevel !== undefined ? curLevel : (token.document?._source?.level ?? token.document?.level ?? null);
    const isInvisibleOverlay = _getTokenCommittedAlpha(token, changed) <= 0.05;
    const hasMotionState = Boolean(_hoveringTokens.has(token) ||
        _activeJumpTokens.has(token) ||
        _elevAnimatingTokens.has(token) ||
        token._ssJumpState ||
        token._ssFallPlunge ||
        token._ssAirJump ||
        token._ssWalkSettle ||
        token._ssWalkHoldTimer ||
        token._ssWasFalling ||
        token._ssFallAnticipate ||
        (Number(token._ssHoverBlend) || 0) > 0 ||
        (Number(token._ssHoverTarget) || 0) > 0 ||
        (Number(token._ssSwimBlend) || 0) > 0 ||
        (Number(token._ssSwimTarget) || 0) > 0);
    if (hasMotionState) {
        clearJumpStateForToken(token, { destroyShadow: isInvisibleOverlay });
    }
    else if (isInvisibleOverlay && (token._ssPerspState || token._ssJumpShadow || (token.mesh && _hasObjectDofBlur(token.mesh)))) {
        _clearStationaryPerspectiveForToken(token);
        _destroyJumpShadow(token);
    }
    token._ssLastElevation = elev;
    token._ssLastLevel = lvl;
    token._ssVisualElevation = elev;
    token._ssTargetElevation = elev;
    token._ssPrevAnimElevation = undefined;
    if (!_hoveringTokens.size && !_elevAnimatingTokens.size && !_airborneCameraTarget) {
        if (Math.abs(_currentObserverElevation - _targetObserverElevation) <= 0.001) {
            _stopHoverTicker();
        }
    }
}
export function syncTokenFlyHover(token, changed, options) {
    if (!token || token.destroyed || token.isPreview || !token.mesh || token.mesh.destroyed)
        return false;
    if (isTokenExcludedFromHover(token, changed)) {
        const curElev = _readTokenRawElevation(token);
        const curLevel = token.document?._source?.level ?? token.document?.level ?? null;
        _clearExcludedTokenHoverState(token, curElev, curLevel, changed);
        return false;
    }
    const curElev = _readTokenRawElevation(token);
    const curLevel = token.document?._source?.level ?? token.document?.level ?? null;
    const hadLastElev = Number.isFinite(token._ssLastElevation);
    const prevElev = Number.isFinite(token._ssPrevAnimElevation)
        ? token._ssPrevAnimElevation
        : (hadLastElev ? token._ssLastElevation : curElev);
    const prevLevel = token._ssLastLevel !== undefined ? token._ssLastLevel : curLevel;
    const levelChanged = Boolean(changed && ('level' in changed) && changed.level !== prevLevel);
    const ticker = _getTicker();
    const hasTicker = Boolean(ticker && typeof ticker.add === 'function');
    const fallAnimEnabled = getTokenMovementSetting('fall');
    const jumpAnimEnabled = getTokenMovementSetting('jump');
    const isFallingLogical = isTokenFalling(token) && !_isTokenHiddenFromViewer(token);
    const wasFalling = Boolean(token._ssWasFalling);
    const dndFallDist = Number(options?.dnd5e?.fall?.distance) || 0;
    const isExplicitFallOpt = options?.fall === true || dndFallDist > 0 || isFallActionName(options?.action);
    const elevDrop = Math.max(0, prevElev - curElev);
    const elevGain = Math.max(0, curElev - prevElev);
    let _landingSurfaceResolved = false;
    let _landingSurfaceVal = false;
    const getHasLandingSurface = () => {
        if (!_landingSurfaceResolved) {
            _landingSurfaceVal = _isSupportedAtElevation(token, curElev, undefined, undefined, curLevel);
            _landingSurfaceResolved = true;
        }
        return _landingSurfaceVal;
    };
    const activePlungeAtTarget = Boolean(token._ssFallPlunge &&
        Math.abs((Number(token._ssFallPlunge.toElevation) || 0) - curElev) <= 0.05);
    if (Number.isFinite(token._ssLandedPlungeElev)) {
        if (!getHasLandingSurface() ||
            Math.abs(curElev - Number(token._ssLandedPlungeElev)) > 0.05 ||
            elevGain > 0.5 ||
            (!activePlungeAtTarget && elevDrop > 0.5)) {
            token._ssLandedPlungeElev = undefined;
        }
    }
    const suppressStaleFalling = Number.isFinite(token._ssLandedPlungeElev)
        ? _isLandedPlungeSuppressed(token, curElev, getHasLandingSurface())
        : false;
    const justClearedLandedFalling = suppressStaleFalling && !isFallingLogical;
    if (justClearedLandedFalling) {
        token._ssLandedPlungeElev = undefined;
    }
    const effectiveFallingLogical = isFallingLogical && !suppressStaleFalling;
    const isFallingNow = fallAnimEnabled && effectiveFallingLogical;
    // Clear `_ssPrevAnimElevation` and update `_ssLastElevation` / `_ssLastLevel` when processing an actual state update
    if (!changed || ('elevation' in changed) || !hadLastElev) {
        token._ssPrevAnimElevation = undefined;
        token._ssLastElevation = curElev;
    }
    if (!changed || ('level' in changed) || token._ssLastLevel === undefined) {
        token._ssLastLevel = curLevel;
    }
    const isRideableMountCarried = isRideableRider(token);
    const rideableMountDoc = isRideableMountCarried ? getRideableMountDoc(token) : null;
    const rideableMountObj = rideableMountDoc && rideableMountDoc.documentName !== 'Tile'
        ? (rideableMountDoc.object ?? globalThis.canvas?.tokens?.get?.(rideableMountDoc.id) ?? null)
        : null;
    const rideableMountSafe = Boolean(isRideableMountCarried &&
        rideableMountDoc &&
        (rideableMountDoc.documentName === 'Tile' || (rideableMountObj && !rideableMountObj.destroyed && !isTokenFalling(rideableMountObj) && !rideableMountObj._ssFallPlunge)));
    if (rideableMountSafe) {
        if (token._ssFallPlunge)
            token._ssFallPlunge = null;
        if (token._ssAirJump)
            token._ssAirJump = null;
    }
    // 1) Check whether to trigger a gravitational plunge and ground impact (`_ssFallPlunge`):
    //    - explicit fall invocation via `plummet()` / `options.dnd5e.fall.distance` / `action: 'fall'`;
    //    - falling token descending ALL THE WAY onto a solid surface (`hasLandingSurface === true` — never fires on mid-air `Q` steps!);
    //    - `Falling` status removed while already resting on a solid surface (`hasLandingSurface && wasFalling && !isFallingNow`).
    //    Suppressed while carried by a non-falling Rideable mount (height changes belong to the mount's RidingHeight sync).
    const shouldStartPlunge = !rideableMountSafe && fallAnimEnabled && !token._ssFallPlunge && hasTicker && ((isExplicitFallOpt && (elevDrop > 0.5 || dndFallDist > 0)) ||
        ((elevDrop > 0.5 && (isFallingNow || wasFalling)) && getHasLandingSurface()) ||
        (!token._ssActiveMoveAnim && !justClearedLandedFalling && wasFalling && !isFallingNow && getHasLandingSurface() && !_isLogicalTokenInFlyMode(token)));
    if (shouldStartPlunge) {
        token._ssActiveMoveAnim = false;
        const grid = globalThis.canvas?.grid?.size ?? 100;
        const wGrids = Math.abs(token.document?.width ?? 1);
        const hGrids = Math.abs(token.document?.height ?? 1);
        const tokenSize = Math.max(wGrids, hGrids) * grid;
        const gridDistance = Number(globalThis.canvas?.scene?.grid?.distance ?? globalThis.canvas?.dimensions?.distance) || 5;
        const fromElevation = dndFallDist > 0
            ? Math.max(prevElev, curElev + dndFallDist)
            : (elevDrop > 0.5
                ? prevElev
                : (Number.isFinite(token._ssVisualElevation)
                    ? Math.max(curElev + gridDistance, Number(token._ssVisualElevation))
                    : (curElev + gridDistance * 2)));
        const toElevation = curElev;
        const remoteRollDir = _consumeRemoteLandingRoll(token);
        const localRollHeld = Boolean(token.controlled && isLandingRollKeyHeld());
        const explicitRoll = options?.landingRoll;
        const landingRoll = explicitRoll === true
            ? true
            : (explicitRoll === false ? false : (remoteRollDir !== null || localRollHeld));
        let plungeDx = 0;
        let plungeDy = 0;
        if (changed && ('x' in changed || 'y' in changed)) {
            const movEntry = options?._movement?.[token.document?.id];
            if (movEntry?.origin && movEntry?.destination) {
                plungeDx = (Number(movEntry.destination.x) || 0) - (Number(movEntry.origin.x) || 0);
                plungeDy = (Number(movEntry.destination.y) || 0) - (Number(movEntry.origin.y) || 0);
            }
            else {
                const curX = Number(token.x ?? token.document?.x ?? 0);
                const curY = Number(token.y ?? token.document?.y ?? 0);
                plungeDx = ('x' in changed) ? (Number(changed.x) - curX) : 0;
                plungeDy = ('y' in changed) ? (Number(changed.y) - curY) : 0;
            }
        }
        const rollDir = Number.isFinite(Number(options?.rollDir)) && Number(options?.rollDir) !== 0
            ? (Number(options.rollDir) < 0 ? -1 : 1)
            : (remoteRollDir !== null ? remoteRollDir : _resolveLandingRollDir(token, plungeDx));
        const durationMs = computeFallDurationMs(fromElevation - toElevation, gridDistance, undefined, { landingRoll });
        const startOffsetX = Number(token._ssJumpState?.offsetX) || 0;
        const startOffsetY = Number(token._ssJumpState?.offsetY) || 0;
        const startTilt = Number(token._ssJumpState?.tiltAngle) || 0;
        const startScaleX = Number(token._ssJumpState?.scaleX) || 1;
        const startScaleY = Number(token._ssJumpState?.scaleY) || 1;
        token._ssFallPlunge = {
            elapsed: 0,
            durationMs,
            fromElevation,
            toElevation,
            gridSize: grid,
            tokenSize,
            gridDistance,
            dx: plungeDx,
            dy: plungeDy,
            startOffsetX,
            startOffsetY,
            startTilt,
            startScaleX,
            startScaleY,
            landingRoll,
            rollDir,
            allowMidAirRollLatch: explicitRoll !== false
        };
        if (landingRoll && localRollHeld && remoteRollDir === null) {
            _broadcastLandingRoll(token, rollDir);
        }
        token._ssAirJump = null;
        token._ssWasFalling = isFallingNow;
        if (isExplicitFallOpt || getHasLandingSurface()) {
            token._ssLandedPlungeElev = toElevation;
        }
        token._ssVisualElevation = fromElevation;
        token._ssTargetElevation = toElevation;
        token._ssFlyDecel = null;
        _elevAnimatingTokens.delete(token);
        const { x: baseScaleX, y: baseScaleY } = _resolveBaseScale(token);
        const initFrame = computeFallPlungeFrame(0, token._ssFallPlunge);
        token._ssJumpState = {
            ...initFrame,
            elevation: initFrame.visualElevation,
            baseScaleX,
            baseScaleY
        };
        _activeJumpTokens.add(token);
        _hoveringTokens.add(token);
        applyJumpStateToToken(token);
        if (_hoverTickerAttached)
            _lastHoverTickMs = nowWallMs();
        _ensureHoverTicker();
        return true;
    }
    // If `_ssFallPlunge` is already running (e.g. `deleteActiveEffect` fires right after `plummet()`),
    // let it finish its ground impact (`u = 1`) uninterrupted unless a new upward elevation step occurs.
    if (token._ssFallPlunge && !fallAnimEnabled) {
        token._ssFallPlunge = null;
    }
    if (token._ssFallPlunge && hasTicker) {
        if (changed && ('elevation' in changed) && elevGain > 0.5) {
            token._ssFallPlunge = null;
        }
        else {
            token._ssWasFalling = isFallingNow;
            _hoveringTokens.add(token);
            _ensureHoverTicker();
            return true;
        }
    }
    // 1b) Vertical upward jump into mid-air (`_ssAirJump`):
    //     triggers ONLY when jumping up off solid support (`wasSupportedAtOrigin`) while NOT already falling (`!isFallingLogical && !wasFalling`),
    //     leaving the token unsupported in mid-air (`!hasLandingSurface`) outside normal flight mode (`!logicalFlyAtTarget`), `climb`, or `changeLevel` regions.
    let _logicalFlyResolved = false;
    let _logicalFlyVal = false;
    const getLogicalFlyAtTarget = () => {
        if (!_logicalFlyResolved) {
            _logicalFlyVal = _isLogicalTokenInFlyMode(token, curElev, curLevel) && !_isTokenHiddenFromViewer(token);
            _logicalFlyResolved = true;
        }
        return _logicalFlyVal;
    };
    let wasSupportedAtOrigin = false;
    let shouldStartAirJump = false;
    if (elevGain > 0.5 &&
        !rideableMountSafe &&
        options?.RidingMovement !== true &&
        jumpAnimEnabled &&
        !token._ssActiveMoveAnim &&
        hasTicker &&
        !isFallingLogical &&
        !wasFalling &&
        options?.animate !== false &&
        options?.jump !== false) {
        const optActStr = typeof options?.action === 'string' ? options.action.trim() : '';
        const docActStr = String(token.document?.movementAction ?? token.document?._source?.movementAction ?? '').trim();
        const isTeleportOpt = _isTeleportOperation(options, undefined, token.document?.id) || Boolean(optActStr && TELEPORT_ACTION_RE.test(optActStr));
        const isClimbOrStairs = options?.jump !== true && (levelChanged ||
            isClimbActionName(optActStr || docActStr) ||
            isBurrowActionName(optActStr || docActStr) ||
            isSwimActionName(optActStr || docActStr) ||
            isCrawlActionName(optActStr || docActStr) ||
            isTokenProne(token) ||
            isTokenInLevelChangeRegion(token));
        const hasActiveGroundedJump = Boolean(token._ssAirJump?.startedGrounded) &&
            (Number(token._ssAirJump?.elapsed) || 0) < (Number(token._ssAirJump?.durationMs) || 500) * AIR_JUMP_APEX_T;
        const hasSameAirJumpTarget = Boolean(token._ssAirJump &&
            (!changed || !('elevation' in changed) || Math.abs((Number(token._ssAirJump.toElevation) || 0) - curElev) <= 0.05));
        let isHorizontalAnimatedStep = false;
        if (changed && ('x' in changed || 'y' in changed) && options?.animate !== false) {
            const movEntry = options?._movement?.[token.document?.id];
            let distXY = 0;
            if (movEntry?.origin && movEntry?.destination) {
                distXY = Math.hypot((Number(movEntry.destination.x) || 0) - (Number(movEntry.origin.x) || 0), (Number(movEntry.destination.y) || 0) - (Number(movEntry.origin.y) || 0));
            }
            else {
                const curPosX = Number(token.x ?? token.document?.x ?? 0);
                const curPosY = Number(token.y ?? token.document?.y ?? 0);
                const tgtPosX = ('x' in changed) ? Number(changed.x) : curPosX;
                const tgtPosY = ('y' in changed) ? Number(changed.y) : curPosY;
                distXY = Math.hypot(tgtPosX - curPosX, tgtPosY - curPosY);
                if (distXY < 4 && (token._animation || token.movementAnimationPromise)) {
                    distXY = 4;
                }
            }
            if (distXY >= 4)
                isHorizontalAnimatedStep = true;
        }
        if (!hasSameAirJumpTarget &&
            !isHorizontalAnimatedStep &&
            !_isTokenHiddenFromViewer(token) &&
            !isTeleportOpt &&
            !isExplicitFallOpt &&
            !isClimbOrStairs &&
            !getHasLandingSurface() &&
            !getLogicalFlyAtTarget()) {
            wasSupportedAtOrigin = _isSupportedAtElevation(token, prevElev, undefined, undefined, prevLevel);
            shouldStartAirJump = Boolean(options?.jump === true || wasSupportedAtOrigin || hasActiveGroundedJump);
        }
    }
    if (shouldStartAirJump) {
        const grid = globalThis.canvas?.grid?.size ?? 100;
        const wGrids = Math.abs(token.document?.width ?? 1);
        const hGrids = Math.abs(token.document?.height ?? 1);
        const tokenSize = Math.max(wGrids, hGrids) * grid;
        const gridDistance = Number(globalThis.canvas?.scene?.grid?.distance ?? globalThis.canvas?.dimensions?.distance) || 5;
        const startedGrounded = !token._ssAirJump && !((token._ssHoverBlend ?? 0) > 0.1) && wasSupportedAtOrigin;
        const fromElevation = Number.isFinite(token._ssVisualElevation) ? Number(token._ssVisualElevation) : prevElev;
        const toElevation = curElev;
        const durationMs = computeAirJumpDurationMs(Math.max(gridDistance, toElevation - fromElevation), gridDistance, undefined, {
            token,
            startedGrounded
        });
        const startOffsetX = Number(token._ssJumpState?.offsetX) || 0;
        const startOffsetY = Number(token._ssJumpState?.offsetY) || 0;
        const startTilt = Number(token._ssJumpState?.tiltAngle) || 0;
        const startScaleX = Number(token._ssJumpState?.scaleX) || 1;
        const startScaleY = Number(token._ssJumpState?.scaleY) || 1;
        token._ssAirJump = {
            elapsed: 0,
            durationMs,
            fromElevation,
            toElevation,
            gridSize: grid,
            tokenSize,
            gridDistance,
            startedGrounded,
            startOffsetX,
            startOffsetY,
            startTilt,
            startScaleX,
            startScaleY
        };
        token._ssWasFalling = isFallingNow;
        token._ssVisualElevation = fromElevation;
        token._ssTargetElevation = toElevation;
        token._ssFlyDecel = null;
        _elevAnimatingTokens.delete(token);
        const { x: baseScaleX, y: baseScaleY } = _resolveBaseScale(token);
        const initFrame = computeAirJumpFrame(0, { ...token._ssAirJump, endInFalling: isFallingNow });
        token._ssJumpState = {
            ...initFrame,
            elevation: initFrame.visualElevation,
            baseScaleX,
            baseScaleY
        };
        _activeJumpTokens.add(token);
        _hoveringTokens.add(token);
        applyJumpStateToToken(token);
        if (_hoverTickerAttached)
            _lastHoverTickMs = nowWallMs();
        _ensureHoverTicker();
        return true;
    }
    // Once `_ssAirJump` is running, do not abort it when `falling` or `drawToken` arrives at the apex
    // (cancel on a new explicit elevation change while falling/descending, landing on support, or entering flight mode).
    if (token._ssAirJump && !jumpAnimEnabled) {
        token._ssAirJump = null;
    }
    if (token._ssAirJump && hasTicker) {
        if (changed && ('elevation' in changed) && (elevDrop > 0.5 || getHasLandingSurface() || getLogicalFlyAtTarget() || isFallingLogical)) {
            token._ssAirJump = null;
        }
        else {
            token._ssWasFalling = isFallingNow;
            if (token._ssJumpState) {
                const { x: baseScaleX, y: baseScaleY } = _resolveBaseScale(token);
                token._ssJumpState.baseScaleX = baseScaleX;
                token._ssJumpState.baseScaleY = baseScaleY;
                applyJumpStateToToken(token);
            }
            _hoveringTokens.add(token);
            _ensureHoverTicker();
            return true;
        }
    }
    if (getTokenMovementSetting('vertical') && changed && ('elevation' in changed) && hasTicker && Number.isFinite(prevElev) && Math.abs(curElev - prevElev) > 0.05) {
        token._ssVisualElevation = Number.isFinite(token._ssVisualElevation) ? token._ssVisualElevation : prevElev;
        token._ssTargetElevation = curElev;
        _elevAnimatingTokens.add(token);
        _ensureHoverTicker();
    }
    else {
        _elevAnimatingTokens.delete(token);
        if (!getTokenMovementSetting('vertical') || !_elevAnimatingTokens.has(token) || !Number.isFinite(token._ssVisualElevation)) {
            token._ssVisualElevation = curElev;
            token._ssTargetElevation = curElev;
        }
        else {
            token._ssTargetElevation = curElev;
        }
    }
    // 2) When the `Falling` status (`statusId: "falling"`) is active, engage the continuous falling loop
    //    IMMEDIATELY as soon as the effect appears (even if the token is finishing a `walk` step off another token or ledge!)
    if (effectiveFallingLogical && !fallAnimEnabled) {
        token._ssWasFalling = false;
        if (_hoveringTokens.has(token) || token._ssJumpState) {
            const savedElev = token._ssLastElevation;
            clearJumpStateForToken(token);
            token._ssLastElevation = savedElev;
        }
        else {
            _applyStationaryPerspectiveToToken(token);
        }
        return false;
    }
    if (isFallingNow) {
        token._ssWasFalling = true;
        const prevBlend = Number(token._ssHoverBlend) || 0;
        // Entering from the ground snaps into the falling pose; leaving `Idle Hover` mid-air cross-fades in `_tickHoverTokens`
        if (prevBlend <= 0.001 || !Number.isFinite(token._ssFallMix)) {
            token._ssFallMix = (prevBlend <= 0.001 || wasFalling) ? 1 : 0;
        }
        if (token._ssActiveMoveAnim && hasTicker) {
            // Take over immediately from any grounded walk step as soon as the Falling effect appears
            token._ssActiveMoveAnim = false;
            if (prevBlend <= 0.001) {
                token._ssHoverBlend = 0.35;
                if (token._ssHoverPhase == null)
                    token._ssHoverPhase = 0;
                if (_hoverTickerAttached)
                    _lastHoverTickMs = nowWallMs();
            }
        }
        else if (!token._ssActiveMoveAnim) {
            const landed = getHasLandingSurface();
            if (!landed && !hadLastElev && !changed) {
                token._ssHoverBlend = 1;
            }
            else if (prevBlend <= 0.001) {
                token._ssHoverBlend = !landed ? 0.35 : 0.25;
                if (token._ssHoverPhase == null)
                    token._ssHoverPhase = 0;
                if (_hoverTickerAttached)
                    _lastHoverTickMs = nowWallMs();
            }
        }
        token._ssHoverTarget = 1;
        _hoveringTokens.add(token);
        _ensureHoverTicker();
        if (!token._ssActiveMoveAnim && (token._ssHoverBlend ?? 0) > 0) {
            const grid = globalThis.canvas?.grid?.size ?? 100;
            const wGrids = Math.abs(token.document?.width ?? 1);
            const hGrids = Math.abs(token.document?.height ?? 1);
            const tokenSize = Math.max(wGrids, hGrids) * grid;
            const { x: baseScaleX, y: baseScaleY } = _resolveBaseScale(token);
            if (token._ssHoverPhase == null)
                token._ssHoverPhase = _tokenPhaseOffset(token);
            const frame = _computeAirLoopFrame(token, token._ssHoverBlend, token._ssHoverPhase, grid, tokenSize);
            token._ssJumpState = {
                ...frame,
                baseScaleX,
                baseScaleY
            };
            _activeJumpTokens.add(token);
            applyJumpStateToToken(token);
        }
        return true;
    }
    token._ssWasFalling = false;
    // IMPORTANT: Do NOT check `token.visible` in `inFly`!
    // During `PlaceableObject#draw()`, Foundry v14 sets `this.visible = false` before firing `drawToken`
    // and restores `this.visible = wasVisible` only after `drawToken` returns.
    const inFly = isTokenInFlyMode(token, curElev, curLevel) && !_isTokenHiddenFromViewer(token);
    const shouldUpdateClearance = !changed || ('elevation' in changed) || ('level' in (changed ?? {})) || ('x' in (changed ?? {})) || ('y' in (changed ?? {})) || !hadLastElev;
    let curClearance = 0;
    let prevClearance = 0;
    if (inFly) {
        const rawSupportElev = getTokenSupportElevation(token, curElev, { forFlySuppression: true, levelOverride: curLevel });
        const curSupportElev = Number.isFinite(rawSupportElev) ? rawSupportElev : (curElev - 100);
        curClearance = curElev - curSupportElev;
        prevClearance = Number.isFinite(token._ssLastClearance)
            ? Number(token._ssLastClearance)
            : (prevElev - curSupportElev);
        if (shouldUpdateClearance)
            token._ssLastClearance = curClearance;
    }
    else if (shouldUpdateClearance) {
        const sceneLevels = globalThis.canvas?.scene?.levels;
        const defaultBottom = Number(globalThis.canvas?.level?.elevation?.bottom ?? 0) || 0;
        const levelBot = Number((curLevel && sceneLevels?.get?.(curLevel)?.elevation?.bottom) ?? defaultBottom) || 0;
        if (curElev <= levelBot + 0.05) {
            token._ssLastClearance = 0;
        }
        else {
            const rawSupportElev = getTokenSupportElevation(token, curElev, { forFlySuppression: true, levelOverride: curLevel });
            const curSupportElev = Number.isFinite(rawSupportElev) ? rawSupportElev : (curElev - 100);
            token._ssLastClearance = curElev - curSupportElev;
        }
    }
    if (inFly) {
        const prevBlend = Number(token._ssHoverBlend) || 0;
        if (!token._ssActiveMoveAnim) {
            // If the token was already above support (`prevClearance > 0.05`) and remains above support (`curClearance > 0.05`),
            // or this is the initial scene draw (`!changed && !hadLastElev`) of an already airborne token:
            // skip the takeoff animation — keep `blend = 1` unless a smooth floor takeoff is already in progress.
            if (prevClearance > 0.05 && curClearance > 0.05 && (!hadLastElev || prevBlend <= 0.001 || prevBlend >= 0.99)) {
                token._ssHoverBlend = 1;
            }
            else if (prevClearance <= 0.05 && curClearance > 0.05 && prevBlend <= 0.001) {
                // True liftoff from floor/tile/platform (`clearance: 0 -> >0`): ramp `blend: 0 -> 1` smoothly in `_tickHoverTokens`
                if (token._ssHoverPhase == null)
                    token._ssHoverPhase = 0;
                if (_hoverTickerAttached)
                    _lastHoverTickMs = nowWallMs();
            }
        }
        token._ssHoverTarget = 1;
        _hoveringTokens.add(token);
        _ensureHoverTicker();
        // When `drawToken` fires after `PlaceableObject#draw()` recreates `token.mesh`,
        // immediately refresh the new mesh's base scale and re-apply hover so it never drops to the floor for 1 frame
        if (!token._ssActiveMoveAnim && (token._ssHoverBlend ?? 0) > 0) {
            const grid = globalThis.canvas?.grid?.size ?? 100;
            const wGrids = Math.abs(token.document?.width ?? 1);
            const hGrids = Math.abs(token.document?.height ?? 1);
            const tokenSize = Math.max(wGrids, hGrids) * grid;
            const { x: baseScaleX, y: baseScaleY } = _resolveBaseScale(token);
            if (token._ssHoverPhase == null)
                token._ssHoverPhase = _tokenPhaseOffset(token);
            // Keep a running `Falling` -> `Idle Hover` cross-fade; a fresh takeoff starts from pure hover
            if (prevBlend <= 0.001 || !Number.isFinite(token._ssFallMix))
                token._ssFallMix = 0;
            const frame = _computeAirLoopFrame(token, token._ssHoverBlend, token._ssHoverPhase, grid, tokenSize);
            token._ssJumpState = {
                ...frame,
                baseScaleX,
                baseScaleY
            };
            _activeJumpTokens.add(token);
            applyJumpStateToToken(token);
        }
        return true;
    }
    const inSwim = !inFly && isTokenInSwimMode(token) && !_isTokenHiddenFromViewer(token);
    if (inSwim) {
        token._ssHoverTarget = 0;
        token._ssSwimTarget = 1;
        const prevSwimBlend = Number(token._ssSwimBlend) || 0;
        if (!token._ssActiveMoveAnim && !changed && !hadLastElev && prevSwimBlend <= 0.001) {
            token._ssSwimBlend = 1;
        }
        if (token._ssSwimPhase == null)
            token._ssSwimPhase = _tokenPhaseOffset(token);
        if (hasTicker) {
            if (_hoverTickerAttached)
                _lastHoverTickMs = nowWallMs();
            _hoveringTokens.add(token);
            _ensureHoverTicker();
        }
        if (!token._ssActiveMoveAnim && (token._ssSwimBlend ?? 0) > 0 && (token._ssHoverBlend ?? 0) <= 0.001) {
            const grid = globalThis.canvas?.grid?.size ?? 100;
            const wGrids = Math.abs(token.document?.width ?? 1);
            const hGrids = Math.abs(token.document?.height ?? 1);
            const tokenSize = Math.max(wGrids, hGrids) * grid;
            const { x: baseScaleX, y: baseScaleY } = _resolveBaseScale(token);
            const frame = computeIdleSwimFrame(token._ssSwimBlend, token._ssSwimPhase, { gridSize: grid, tokenSize });
            token._ssJumpState = {
                ...frame,
                baseScaleX,
                baseScaleY
            };
            _activeJumpTokens.add(token);
            applyJumpStateToToken(token);
        }
        return true;
    }
    if (_hoveringTokens.has(token) || (token._ssHoverBlend ?? 0) > 0 || (token._ssSwimBlend ?? 0) > 0) {
        token._ssHoverTarget = 0;
        token._ssSwimTarget = 0;
        if (hasTicker) {
            if (_hoverTickerAttached)
                _lastHoverTickMs = nowWallMs();
            _hoveringTokens.add(token);
            _ensureHoverTicker();
        }
        else {
            const savedElev = token._ssLastElevation;
            clearJumpStateForToken(token);
            token._ssLastElevation = savedElev;
        }
    }
    else if (!token._ssJumpState) {
        _applyStationaryPerspectiveToToken(token);
    }
    return false;
}
/** Tear down all active jumps, hover loops, and elevation perspective states (on `canvasTearDown`). */
export function clearAllJumpAnimations() {
    _stopHoverTicker();
    _destroyBurrowDebris();
    const baseElev = getViewedLevelBaseElevation();
    _currentObserverElevation = baseElev;
    _targetObserverElevation = baseElev;
    _appliedAltitudeCameraZoom = 1;
    _pendingFinalAltitudePanSync = false;
    _airborneCameraTarget = null;
    _airborneCameraPendingToken = null;
    _primaryObserverToken = null;
    _observerElevationOverride = null;
    _clearAllDofFilters();
    _dofElevBlurCache.clear();
    _elevAnimatingTokens.clear();
    for (const token of Array.from(_hoveringTokens)) {
        clearJumpStateForToken(token, { destroyShadow: true });
    }
    _hoveringTokens.clear();
    for (const token of Array.from(_activeJumpTokens)) {
        clearJumpStateForToken(token, { destroyShadow: true });
    }
    _activeJumpTokens.clear();
    for (const token of Array.from(_perspectiveTokens)) {
        _clearStationaryPerspectiveForToken(token);
    }
    _perspectiveTokens.clear();
}
/**
 * Attach jump (`jump`), flight (`fly` / `hover`), burrow (`burrow`), swim (`swim`),
 * climb (`climb`), crawl (`crawl` / `prone`), or walk (`walk`) lifecycle hooks onto `Token#_prepareAnimation`'s `context`.
 */
export function attachJumpAnimationToContext(token, from, changes, context, options = {}) {
    if (!token || token.isPreview || !context || context._ssJumpAttached)
        return false;
    if (isTokenExcludedFromHover(token, changes)) {
        _clearExcludedTokenHoverState(token, undefined, undefined, changes);
        return false;
    }
    const hasActivePlunge = Boolean(token._ssFallPlunge);
    const segKind = hasActivePlunge ? 'fall' : _classifyMovementSegment(token, from, changes, options);
    const isFall = hasActivePlunge || (segKind === 'fall' && getTokenMovementSetting('fall'));
    const isRide = !isFall && segKind === 'ride';
    const isJump = !isFall && !isRide && segKind === 'jump' && getTokenMovementSetting('jump');
    const isFly = !isFall && !isRide && !isJump && segKind === 'fly' && getTokenMovementSetting('fly');
    const isBurrow = !isFall && !isRide && !isJump && !isFly && segKind === 'burrow' && getTokenMovementSetting('burrow');
    const isSwim = !isFall && !isRide && !isJump && !isFly && !isBurrow && segKind === 'swim' && getTokenMovementSetting('swim');
    const isClimb = !isFall && !isRide && !isJump && !isFly && !isBurrow && !isSwim && segKind === 'climb' && getTokenMovementSetting('climb');
    const isCrawl = !isFall && !isRide && !isJump && !isFly && !isBurrow && !isSwim && !isClimb && segKind === 'crawl' && getTokenMovementSetting('crawl');
    const isWalk = !isFall && !isRide && !isJump && !isFly && !isBurrow && !isSwim && !isClimb && !isCrawl && segKind === 'walk' && getTokenMovementSetting('walk');
    if (!isFall && !isRide && !isJump && !isFly && !isBurrow && !isSwim && !isClimb && !isCrawl && !isWalk)
        return false;
    const x0 = Number(from?.x ?? token.document?.x ?? 0);
    const y0 = Number(from?.y ?? token.document?.y ?? 0);
    const x1 = Number(changes.x ?? x0);
    const y1 = Number(changes.y ?? y0);
    const dx = x1 - x0;
    const dy = y1 - y0;
    const distXY = Math.hypot(dx, dy);
    // For purely vertical in-place elevation changes (`distXY < 4`),
    // takeoff (`0 -> >0`), landing (`>0 -> 0`), and vertical falls are driven exclusively by `syncTokenFlyHover` (`_tickHoverTokens`).
    if (distXY < 4)
        return false;
    const grid = canvas?.grid?.size ?? 100;
    const gridDistance = Number(globalThis.canvas?.scene?.grid?.distance ?? globalThis.canvas?.dimensions?.distance) || 5;
    const wGrids = Math.abs(changes.width ?? from?.width ?? token.document?.width ?? 1);
    const hGrids = Math.abs(changes.height ?? from?.height ?? token.document?.height ?? 1);
    const tokenSize = Math.max(wGrids, hGrids) * grid;
    const docElev = _readTokenRawElevation(token);
    const fromElev = Number.isFinite(Number(from?.elevation)) ? Number(from.elevation) : docElev;
    const toElev = Number.isFinite(Number(changes?.elevation))
        ? Number(changes.elevation)
        : (Number.isFinite(Number(context?.to?.elevation)) ? Number(context.to.elevation) : docElev);
    const origLevel = from?.level ?? token.document?._source?.level ?? token.document?.level ?? null;
    const destLevel = changes?.level !== undefined ? changes.level : origLevel;
    const isExplicitFallMove = options?.fall === true || Number(options?.dnd5e?.fall?.distance) > 0 || isFallActionName(options?.action);
    const isFallPlunge = isFall && ((isExplicitFallMove && (fromElev - toElev > 0.5 || Number(options?.dnd5e?.fall?.distance) > 0)) ||
        ((fromElev - toElev > 0.5) && _isSupportedAtElevation(token, toElev, x1, y1, destLevel)));
    const hasLiveTicker = Boolean(_getTicker()?.add);
    // Record active mount timing so Rideable passengers triggered in the same update match arrival frame-for-frame
    if (!isRide && isRideableRidden(token)) {
        const durMs = Number(context?.duration) || Number(token._ssLastMoveTiming?.durationMs) || 0;
        if (durMs > 0) {
            token._ssLastMoveTiming = { durationMs: durMs, startedAtMs: nowWallMs(), distPx: distXY, segKind };
        }
    }
    // Rideable passenger travel (`segKind === 'ride'`): follow the mount smoothly without own walk/jump/fly footsteps,
    // inheriting live mount pacing, bounce, tilt, perspective, and contact shadow through `applyJumpStateToToken`.
    if (isRide) {
        context._ssJumpAttached = true;
        if (token._ssWalkHoldTimer) {
            clearTimeout(token._ssWalkHoldTimer);
            token._ssWalkHoldTimer = null;
        }
        token._ssWalkSettle = null;
        token._ssFlyDecel = null;
        token._ssSwimDecel = null;
        token._ssFallPlunge = null;
        token._ssAirJump = null;
        token._ssActiveMoveAnim = true;
        token._ssRideMoveActive = true;
        token._ssMoveTrackU = 0;
        token._ssMoveAnimDurMs = Number(context?.duration) || undefined;
        token._ssMoveHasChain = Array.isArray(context.chain) && context.chain.length > 0;
        const { x: rideBaseX, y: rideBaseY } = _resolveBaseScale(token);
        const neutralRideFrame = {
            u: 0,
            flightProgress: 0,
            arcFactor: 0,
            paceOffsetX: 0,
            paceOffsetY: 0,
            offsetX: 0,
            offsetY: 0,
            scaleX: 1,
            scaleY: 1,
            tiltAngle: 0,
            shadowScale: 1,
            shadowAlpha: 0,
            steadyCenterY: 0,
            steadyScale: 1
        };
        if (token.mesh && !token.mesh.destroyed) {
            _assignJumpState(token, neutralRideFrame, rideBaseX, rideBaseY, fromElev);
            _activeJumpTokens.add(token);
            applyJumpStateToToken(token);
        }
        context.onAnimate ??= [];
        context.postAnimate ??= [];
        context.onAnimate.push((ctx) => {
            if (!token.mesh || token.mesh.destroyed)
                return;
            const dur = Number(ctx?.duration ?? context.duration) || 1;
            const elapsed = Number(ctx?.time ?? context.time) || 0;
            const u = Math.max(0, Math.min(1, elapsed / dur));
            token._ssMoveTrackU = u;
            token._ssMoveAnimDurMs = dur;
            token._ssMoveHasChain = Array.isArray(context.chain) && context.chain.length > 0;
            const curElev = fromElev + (toElev - fromElev) * u;
            if (token._ssJumpState) {
                token._ssJumpState.u = u;
                token._ssJumpState.flightProgress = u;
                token._ssJumpState.elevation = curElev;
            }
            else {
                const { x: bx, y: by } = _resolveBaseScale(token);
                _assignJumpState(token, neutralRideFrame, bx, by, curElev);
            }
            applyJumpStateToToken(token);
        });
        context.postAnimate.push(() => {
            token._ssActiveMoveAnim = false;
            token._ssRideMoveActive = false;
            token._ssMoveTrackU = undefined;
            token._ssMoveAnimDurMs = undefined;
            token._ssMoveHasChain = false;
            clearJumpStateForToken(token);
            token._ssLastElevation = toElev;
        });
        return true;
    }
    // Complete isolation of falling animations (`Falling` and `_ssFallPlunge`) from WASD and mouse drag:
    // horizontal movement updates only token `(x, y)` coordinates, while fall phase, cadence, scale, and bank
    // run continuously in `_tickHoverTokens` on real `dtSec` with zero WASD speedups, long-drag slowdowns, or resets!
    if (isFall && hasLiveTicker) {
        context._ssJumpAttached = true;
        if (isFallPlunge && !token._ssFallPlunge) {
            token._ssPrevAnimElevation = fromElev;
            syncTokenFlyHover(token, { ...changes, elevation: toElev }, options);
        }
        else if (token._ssFallPlunge) {
            token._ssPrevAnimElevation = undefined;
            if (distXY >= 4 && !token._ssFallPlunge.dx && !token._ssFallPlunge.dy) {
                token._ssFallPlunge.dx = dx;
                token._ssFallPlunge.dy = dy;
            }
        }
        else if (!token._ssFallPlunge && isTokenFalling(token)) {
            if (Math.abs(fromElev - toElev) > 0.05) {
                token._ssPrevAnimElevation = fromElev;
                syncTokenFlyHover(token, { elevation: toElev }, options);
            }
            else {
                syncTokenFlyHover(token);
            }
        }
        token._ssMoveTrackU = 0;
        context.onAnimate ??= [];
        context.postAnimate ??= [];
        context.onAnimate.push((ctx) => {
            if (!token.mesh || token.mesh.destroyed)
                return;
            const dur = Number(ctx?.duration ?? context.duration) || 1;
            const elapsed = Number(ctx?.time ?? context.time) || 0;
            token._ssMoveTrackU = Math.max(0, Math.min(1, elapsed / dur));
            if (token._ssJumpState)
                applyJumpStateToToken(token);
        });
        context.postAnimate.push(() => {
            token._ssMoveTrackU = undefined;
            if (!token._ssFallPlunge) {
                token._ssVisualElevation = toElev;
                token._ssTargetElevation = toElev;
            }
            if (token._ssJumpState)
                applyJumpStateToToken(token);
        });
        return true;
    }
    context._ssJumpAttached = true;
    if (token._ssWalkHoldTimer) {
        clearTimeout(token._ssWalkHoldTimer);
        token._ssWalkHoldTimer = null;
    }
    token._ssWalkSettle = null;
    token._ssFlyHoldUntil = 0;
    token._ssSwimHoldUntil = 0;
    token._ssSwimDecel = null;
    token._ssActiveMoveAnim = true;
    token._ssMoveTrackU = 0;
    token._ssMoveAnimDurMs = Number(context?.duration) || undefined;
    token._ssMoveHasChain = Array.isArray(context.chain) && context.chain.length > 0;
    token._ssFallPlunge = null;
    token._ssAirJump = null;
    const jumpEndsInAir = isJump && !_isSupportedAtElevation(token, toElev, x1, y1, destLevel);
    const isUpwardJump = isJump && (toElev - fromElev) > 0.05;
    const fallStartOffsetX = Number(token._ssJumpState?.offsetX) || 0;
    const fallStartOffsetY = Number(token._ssJumpState?.offsetY) || 0;
    const fallStartTilt = Number(token._ssJumpState?.tiltAngle) || 0;
    const fallStartScaleX = Number(token._ssJumpState?.scaleX) || 1;
    const fallStartScaleY = Number(token._ssJumpState?.scaleY) || 1;
    const fallBasePhase = Number(token._ssHoverPhase) || 0;
    const fallLandingRoll = isFallPlunge && (options?.landingRoll === true ||
        (options?.landingRoll !== false && Boolean(token.controlled && isLandingRollKeyHeld())));
    const fallRollDir = _resolveLandingRollDir(token, dx);
    let startHover = 0;
    let startLiftOffset = 0;
    let startSpeed = 0;
    let startTilt = 0;
    let stepParity = 1;
    let stepPhaseOffset = 0;
    let startLean = undefined;
    const isGroundStride = isWalk || isCrawl || isClimb || isSwim || isBurrow;
    const strideMode = isBurrow
        ? 'burrow'
        : (isSwim ? 'swim' : (isClimb ? 'climb' : (isCrawl ? 'crawl' : 'walk')));
    const isKbMove = (isFly || isGroundStride) && isKeyboardMovement(token, options);
    const nowStartMs = nowWallMs();
    const prevEndAgeMs = token._ssWalkLastEndMs ? Math.max(0, nowStartMs - Number(token._ssWalkLastEndMs)) : Infinity;
    const strideRampCells = isSwim ? 0.28 : (isBurrow ? 0.24 : (isCrawl ? 0.22 : (isClimb ? 0.20 : 0.16)));
    const startSwim = isSwim ? Math.max(0, Math.min(1, Number(token._ssSwimBlend) || (isTokenInSwimMode(token) ? 1 : 0))) : 0;
    const flyMaxBankDeg = distXY >= 4 ? 5.8 : 0;
    if (isFly) {
        const prevBlend = Number(token._ssHoverBlend);
        startHover = (Number.isFinite(prevBlend) && prevBlend > 0)
            ? Math.min(1, prevBlend)
            : (!_isSupportedAtElevation(token, fromElev, x0, y0, origLevel) ? 1 : 0);
        const prevCruise = Number(token._ssFlyCruiseSpeed) || 0;
        const prevTilt = Number(token._ssFlyTilt ?? token._ssJumpState?.tiltAngle) || 0;
        startSpeed = (isKbMove || prevCruise > 0.05) ? Math.max(0, Math.min(1, prevCruise)) : 0;
        startTilt = prevTilt;
        // Only apply idle-hover vertical phase offset when launching from stationary hover (`startSpeed <= 0.05`);
        // chained / continuous WASD flight segments already start from the exact aloft cruise altitude.
        if (startSpeed <= 0.05 && startHover > 0.05) {
            const baseHoverHeight = Math.min(grid * 0.28, tokenSize * 0.24);
            const liveOffsetY = Number(token._ssJumpState?.offsetY);
            if (Number.isFinite(liveOffsetY)) {
                startLiftOffset = Math.max(-baseHoverHeight * 0.35, Math.min(baseHoverHeight * 0.35, liveOffsetY - (-baseHoverHeight * startHover)));
            }
        }
        token._ssFlyDecel = null;
    }
    else if (isGroundStride) {
        const prevWalkCruise = Number(token._ssWalkCruiseSpeed) || 0;
        const sameMode = !token._ssWalkMode || token._ssWalkMode === strideMode;
        const isFreshContinuation = sameMode && prevWalkCruise > 0.05 && (prevEndAgeMs <= 240 || isKbMove);
        if (isFreshContinuation) {
            // Preserve step parity & continuous phase seamlessly across WASD / chained waypoint boundaries
            stepParity = (token._ssWalkStepParity === -1) ? -1 : 1;
            startSpeed = Math.max(0, Math.min(1, prevWalkCruise));
            stepPhaseOffset = Math.max(0, Number(token._ssWalkStepPhase) || 0);
            if (Number.isFinite(Number(token._ssWalkLean))) {
                startLean = Number(token._ssWalkLean);
            }
        }
        else {
            stepParity = (token._ssWalkStepParity === -1) ? -1 : 1;
            token._ssWalkStepParity = -stepParity;
            startSpeed = 0;
            stepPhaseOffset = 0;
            startLean = undefined;
        }
        token._ssWalkMode = strideMode;
    }
    let releaseU = -1;
    let releaseProgress = 0;
    let releaseVelocity = 1;
    let releaseTilt = 0;
    let releaseStepPhase = -1;
    let targetEndStepPhase = -1;
    let lastProgress = 0;
    let lastVel = startSpeed;
    let lastTilt = startTilt;
    let lastStepPhase = stepPhaseOffset;
    let lastWalkLean = startLean ?? 0;
    const initHasChain = Array.isArray(context.chain) && context.chain.length > 0;
    let sawChainedNext = initHasChain;
    let wasContinual = initHasChain || (isKbMove && (isMoveKeyHeld() || _wasdMoveManyInFlight));
    let isWalkContinuous = isGroundStride && (startSpeed > 0.05 || wasContinual);
    const { x: initBaseX, y: initBaseY } = _resolveBaseScale(token);
    // Initialize the starting frame synchronously (without pushing onto `context.preAnimate`,
    // avoiding an extra async `wait = Promise.all(...)` microtask inside `CanvasAnimation.animate`)
    const strideFrameFn = isBurrow
        ? computeBurrowFrame
        : (isClimb ? computeClimbFrame : (isCrawl ? computeCrawlFrame : computeWalkFrame));
    if (token.mesh && !token.mesh.destroyed) {
        const initEndHover = isFly && isTokenInFlyMode(token, toElev, destLevel) ? 1 : 0;
        const initEndSwim = isSwim && isTokenInSwimMode(token) ? 1 : 0;
        const initEndSpeed = wasContinual ? 1 : 0;
        const initFrame = isFall
            ? (isFallPlunge
                ? computeFallPlungeFrame(0, {
                    fromElevation: fromElev,
                    toElevation: toElev,
                    gridSize: grid,
                    tokenSize,
                    gridDistance,
                    dx,
                    dy,
                    startOffsetX: fallStartOffsetX,
                    startOffsetY: fallStartOffsetY,
                    startTilt: fallStartTilt,
                    startScaleX: fallStartScaleX,
                    startScaleY: fallStartScaleY,
                    landingRoll: fallLandingRoll,
                    rollDir: fallRollDir
                })
                : computeFallingLoopFrame(Number(token._ssHoverBlend) || 1, fallBasePhase, { gridSize: grid, tokenSize, elevation: fromElev }))
            : (isFly
                ? computeFlyFrame(0, {
                    dx,
                    dy,
                    gridSize: grid,
                    tokenSize,
                    startHover,
                    endHover: initEndHover,
                    startSpeed,
                    endSpeed: initEndSpeed,
                    startTilt,
                    startLiftOffset
                })
                : (isSwim
                    ? computeSwimFrame(0, {
                        dx,
                        dy,
                        gridSize: grid,
                        tokenSize,
                        startSwim,
                        endSwim: initEndSwim,
                        startSpeed,
                        endSpeed: initEndSpeed,
                        stepParity,
                        stepPhaseOffset,
                        continuousPhase: isWalkContinuous,
                        startLean
                    })
                    : (isGroundStride
                        ? strideFrameFn(0, {
                            dx,
                            dy,
                            gridSize: grid,
                            tokenSize,
                            startSpeed,
                            endSpeed: initEndSpeed,
                            stepParity,
                            stepPhaseOffset,
                            continuousPhase: isWalkContinuous,
                            startLean
                        })
                        : computeJumpFrame(0, {
                            dx,
                            dy,
                            gridSize: grid,
                            tokenSize,
                            endInAir: jumpEndsInAir,
                            endInFalling: jumpEndsInAir && isTokenFalling(token)
                        }))));
        _assignJumpState(token, initFrame, initBaseX, initBaseY, fromElev);
        _activeJumpTokens.add(token);
    }
    context.preAnimate ??= [];
    context.onAnimate ??= [];
    context.postAnimate ??= [];
    let handedOffToFalling = false;
    let cachedEndFlyVer = -1;
    let cachedEndFlyFalling = false;
    let cachedEndFlyVal = false;
    const resolveEndFlyMode = () => {
        const falling = isTokenFalling(token);
        if (cachedEndFlyVer !== _surfaceWorldVersion || cachedEndFlyFalling !== falling) {
            cachedEndFlyVer = _surfaceWorldVersion;
            cachedEndFlyFalling = falling;
            cachedEndFlyVal = isTokenInFlyMode(token, toElev, destLevel);
        }
        return cachedEndFlyVal;
    };
    const fromCenterX = x0 + wGrids * grid * 0.5;
    const fromCenterY = y0 + hGrids * grid * 0.5;
    const toCenterX = x1 + wGrids * grid * 0.5;
    const toCenterY = y1 + hGrids * grid * 0.5;
    let takeoffSplashFired = false;
    let landSplashFired = false;
    let burrowNextDebrisPhase = Math.floor(stepPhaseOffset) + 0.35;
    const burrowDirX = distXY > 1 ? dx / distXY : 1;
    const burrowDirY = distXY > 1 ? dy / distXY : 0;
    if (isBurrow && startSpeed <= 0.05) {
        _spawnBurrowDebris(token, {
            x: fromCenterX,
            y: fromCenterY,
            dirX: burrowDirX,
            dirY: burrowDirY,
            tokenSize,
            elevation: fromElev,
            mode: 'dive',
            sideSign: stepParity
        });
    }
    context.onAnimate.push((ctx) => {
        if (!token.mesh || token.mesh.destroyed)
            return;
        const dur = Number(ctx?.duration ?? context.duration) || 1;
        const elapsed = Number(ctx?.time ?? context.time) || 0;
        const u = Math.max(0, Math.min(1, elapsed / dur));
        const hasChain = Array.isArray(context.chain) && context.chain.length > 0;
        if (hasChain)
            sawChainedNext = true;
        token._ssMoveTrackU = u;
        token._ssMoveAnimDurMs = dur;
        token._ssMoveHasChain = hasChain;
        // Frame-accurate WASD step dispatch: fire the next step on the exact render frame `u` crosses
        // `_getWasdReadyThresholdU(dur)` instead of waiting up to 20 ms for the interval pump.
        if (token.controlled &&
            isMoveKeyHeld() &&
            !hasChain &&
            !_wasdMoveManyInFlight &&
            !token._preventKeyboardMovement &&
            u >= _getWasdReadyThresholdU(dur)) {
            _dispatchWasdStepNow();
        }
        // If the `Falling` effect appears mid-step (`walk` / `fly` / horizontal `jump`) as the token steps off another token, tile, or ledge,
        // hand off immediately to `_tickHoverTokens` without waiting for step completion or resetting in `postAnimate`
        // (for an UPWARD jump `isUpwardJump`, let the jump arc reach its apex first!).
        if (!isFall && !isUpwardJump && hasLiveTicker && (handedOffToFalling || Boolean(token._ssFallPlunge) || isTokenFalling(token))) {
            handedOffToFalling = true;
            token._ssActiveMoveAnim = false;
            token._ssMoveTrackU = u;
            if (!_hoveringTokens.has(token) || (token._ssHoverBlend ?? 0) <= 0.001) {
                syncTokenFlyHover(token);
            }
            if (token._ssJumpState)
                applyJumpStateToToken(token);
            return;
        }
        token._ssActiveMoveAnim = true;
        const endHover = isFly && hasLiveTicker && resolveEndFlyMode() ? 1 : 0;
        let frame;
        const segCells = Math.max(1, distXY / grid);
        if (isFall) {
            if (isFallPlunge) {
                frame = computeFallPlungeFrame(u, {
                    fromElevation: fromElev,
                    toElevation: toElev,
                    gridSize: grid,
                    tokenSize,
                    gridDistance,
                    dx,
                    dy,
                    startOffsetX: fallStartOffsetX,
                    startOffsetY: fallStartOffsetY,
                    startTilt: fallStartTilt,
                    startScaleX: fallStartScaleX,
                    startScaleY: fallStartScaleY,
                    landingRoll: fallLandingRoll,
                    rollDir: fallRollDir
                });
            }
            else {
                const phase = fallBasePhase + (elapsed * 0.001) * 1.90;
                token._ssHoverPhase = phase;
                frame = computeFallingLoopFrame(Number(token._ssHoverBlend) || 1, phase, { gridSize: grid, tokenSize, elevation: toElev });
                frame.flightProgress = u;
            }
        }
        else if (isFly) {
            const continualNow = hasChain || (isKbMove && (isMoveKeyHeld() || _wasdMoveManyInFlight));
            if (continualNow) {
                wasContinual = true;
                releaseU = -1;
            }
            else if (wasContinual && releaseU < 0) {
                // User released WASD mid-flight:
                // if enough room remains in the current segment (`u < 0.72`), brake smoothly within this segment;
                // if released near the end of the cell (`u >= 0.72`), carry cruise speed into `postAnimate`
                // where the inertial `_ssFlyDecel` cushion brings the token to a smooth stop.
                wasContinual = false;
                if (u < 0.72) {
                    const dirSign = Math.abs(dx) > 2 ? Math.sign(dx) : (dy < 0 ? 1 : -1);
                    releaseU = u;
                    releaseProgress = lastProgress > 0 ? lastProgress : _hermiteProgress(u, startSpeed, 1, segCells, 0.28);
                    releaseVelocity = Math.max(0.25, lastVel);
                    releaseTilt = Math.abs(lastTilt) > 0.1 ? lastTilt : (flyMaxBankDeg * 0.82 * dirSign);
                }
            }
            const endSpeed = (continualNow || (isKbMove && releaseU < 0 && lastVel > 0.35 && u >= 0.72)) ? 1 : 0;
            const curVel = releaseU >= 0
                ? (releaseVelocity * (1 - _smootherstep(Math.min(1, (u - releaseU) / Math.max(1e-4, 1 - releaseU)))))
                : _hermiteVelocity(u, startSpeed, endSpeed, segCells, 0.28);
            frame = computeFlyFrame(u, {
                dx,
                dy,
                gridSize: grid,
                tokenSize,
                startHover,
                endHover,
                startSpeed,
                endSpeed,
                startTilt,
                startLiftOffset,
                releaseU,
                releaseProgress,
                releaseVelocity,
                releaseTilt
            });
            lastProgress = frame.flightProgress;
            lastVel = curVel;
            lastTilt = frame.tiltAngle;
            token._ssFlyCruiseSpeed = continualNow ? Math.max(0.35, Math.min(1, curVel)) : Math.max(0, curVel);
            token._ssFlyTilt = frame.tiltAngle;
        }
        else if (isGroundStride) {
            const continualNow = hasChain || (isKbMove && (isMoveKeyHeld() || _wasdMoveManyInFlight));
            if (continualNow) {
                wasContinual = true;
                isWalkContinuous = true;
                releaseU = -1;
                releaseStepPhase = -1;
                targetEndStepPhase = -1;
            }
            else if (wasContinual && releaseU < 0) {
                wasContinual = false;
                if (u < 0.96) {
                    releaseU = u;
                    releaseProgress = lastProgress > 0 ? lastProgress : _hermiteProgress(u, startSpeed, 1, segCells, strideRampCells);
                    releaseVelocity = Math.max(0.25, lastVel);
                    releaseStepPhase = lastStepPhase;
                    const projectedEnd = stepPhaseOffset + (distXY / grid);
                    targetEndStepPhase = Math.max(Math.ceil(releaseStepPhase + 0.05), Math.round(projectedEnd));
                }
            }
            const endSpeed = (continualNow || (releaseU < 0 && lastVel > 0.35 && u >= 0.96)) ? 1 : 0;
            const curVel = releaseU >= 0
                ? (releaseVelocity * (1 - _smootherstep(Math.min(1, (u - releaseU) / Math.max(1e-4, 1 - releaseU)))))
                : _hermiteVelocity(u, startSpeed, endSpeed, segCells, strideRampCells);
            const endSwimNow = isSwim && isTokenInSwimMode(token) && Boolean(_getTicker()?.add) ? 1 : 0;
            frame = isSwim
                ? computeSwimFrame(u, {
                    dx,
                    dy,
                    gridSize: grid,
                    tokenSize,
                    startSwim,
                    endSwim: endSwimNow,
                    startSpeed,
                    endSpeed,
                    stepParity,
                    stepPhaseOffset,
                    continuousPhase: isWalkContinuous,
                    releaseU,
                    releaseProgress,
                    releaseVelocity,
                    releaseStepPhase,
                    targetEndStepPhase,
                    startLean
                })
                : strideFrameFn(u, {
                    dx,
                    dy,
                    gridSize: grid,
                    tokenSize,
                    startSpeed,
                    endSpeed,
                    stepParity,
                    stepPhaseOffset,
                    continuousPhase: isWalkContinuous,
                    releaseU,
                    releaseProgress,
                    releaseVelocity,
                    releaseStepPhase,
                    targetEndStepPhase,
                    startLean
                });
            lastProgress = frame.flightProgress;
            lastVel = curVel;
            if (Number.isFinite(Number(frame.stepPhase)))
                lastStepPhase = Number(frame.stepPhase);
            if (Number.isFinite(Number(frame.forwardLean)))
                lastWalkLean = Number(frame.forwardLean);
            token._ssWalkCruiseSpeed = continualNow ? Math.max(0.35, Math.min(1, curVel)) : 0;
            token._ssWalkMode = strideMode;
            if (isBurrow && lastStepPhase >= burrowNextDebrisPhase) {
                const strokeIdx = Math.floor(lastStepPhase);
                const sideSign = ((strokeIdx % 2 === 0) ? 1 : -1) * stepParity;
                burrowNextDebrisPhase += 0.5;
                const curCenter = token.center ?? {
                    x: fromCenterX + dx * u,
                    y: fromCenterY + dy * u
                };
                _spawnBurrowDebris(token, {
                    x: curCenter.x + (frame.paceOffsetX || 0),
                    y: curCenter.y + (frame.paceOffsetY || 0),
                    dirX: burrowDirX,
                    dirY: burrowDirY,
                    tokenSize,
                    elevation: fromElev + (toElev - fromElev) * frame.flightProgress,
                    mode: 'stroke',
                    sideSign
                });
            }
        }
        else {
            frame = computeJumpFrame(u, {
                dx,
                dy,
                gridSize: grid,
                tokenSize,
                endInAir: jumpEndsInAir,
                endInFalling: jumpEndsInAir && (isTokenFalling(token) || !resolveEndFlyMode())
            });
            if (!takeoffSplashFired && u >= JUMP_LAUNCH_T) {
                takeoffSplashFired = true;
                triggerWildCanvasSplash(token, {
                    x: fromCenterX,
                    y: fromCenterY,
                    elevation: fromElev,
                    level: origLevel,
                    phase: 'takeoff'
                });
            }
            if (!landSplashFired && !jumpEndsInAir && u >= JUMP_LAND_T) {
                landSplashFired = true;
                triggerWildCanvasSplash(token, {
                    x: toCenterX,
                    y: toCenterY,
                    elevation: toElev,
                    level: destLevel,
                    phase: 'land'
                });
            }
        }
        const prevBaseX = token._ssJumpState?.baseScaleX ?? initBaseX;
        const prevBaseY = token._ssJumpState?.baseScaleY ?? initBaseY;
        const liveElev = fromElev + (toElev - fromElev) * frame.flightProgress;
        token._ssVisualElevation = liveElev;
        _assignJumpState(token, frame, prevBaseX, prevBaseY, liveElev);
        _activeJumpTokens.add(token);
        applyJumpStateToToken(token);
    });
    context.postAnimate.push(() => {
        token._ssActiveMoveAnim = false;
        token._ssMoveTrackU = undefined;
        token._ssMoveAnimDurMs = undefined;
        token._ssMoveHasChain = false;
        if (!token._ssFallPlunge) {
            token._ssVisualElevation = toElev;
            token._ssTargetElevation = toElev;
        }
        if (handedOffToFalling || token._ssFallPlunge) {
            token._ssLastElevation = toElev;
            if (!token._ssFallPlunge && isTokenFalling(token)) {
                syncTokenFlyHover(token);
            }
            if (token._ssJumpState)
                applyJumpStateToToken(token);
            return;
        }
        if (isJump && !jumpEndsInAir && !landSplashFired) {
            landSplashFired = true;
            triggerWildCanvasSplash(token, {
                x: toCenterX,
                y: toCenterY,
                elevation: toElev,
                level: destLevel,
                phase: 'land'
            });
        }
        // Foundry v14 calls `context.chain.shift()` BEFORE invoking `context.postAnimate` on a chained transition,
        // so combine live `context.chain.length > 0` with `sawChainedNext` observed during `onAnimate`.
        const hasNextChained = (Array.isArray(context.chain) && context.chain.length > 0) || sawChainedNext;
        const stillContinuing = (isFly || isGroundStride) && (hasNextChained || (isKbMove && (isMoveKeyHeld() || _wasdMoveManyInFlight)));
        if (isBurrow && !stillContinuing) {
            _spawnBurrowDebris(token, {
                x: toCenterX,
                y: toCenterY,
                dirX: burrowDirX,
                dirY: burrowDirY,
                tokenSize,
                elevation: toElev,
                mode: 'emerge',
                sideSign: stepParity
            });
        }
        const ticker = _getTicker();
        const keepFalling = isTokenFalling(token) && Boolean(ticker && typeof ticker.add === 'function');
        const keepHovering = !keepFalling && isTokenInFlyMode(token, toElev, destLevel) && Boolean(ticker && typeof ticker.add === 'function');
        const keepSwimming = !keepFalling && !keepHovering && isTokenInSwimMode(token) && Boolean(ticker && typeof ticker.add === 'function');
        if (keepFalling) {
            token._ssHoverBlend = 1;
            token._ssHoverTarget = 1;
            if (jumpEndsInAir)
                token._ssHoverPhase = 0;
            token._ssLastElevation = toElev;
            token._ssWasFalling = true;
            syncTokenFlyHover(token);
        }
        else if (keepHovering) {
            token._ssHoverBlend = 1;
            token._ssHoverTarget = 1;
            token._ssLastElevation = toElev;
            // Anchor hover phase at `0` (`Math.sin(0) === 0`) so transitioning from horizontal flight
            // into `Idle Hover` produces zero altitude discontinuity (`offsetY === -baseHoverHeight`)
            token._ssHoverPhase = 0;
            if (stillContinuing) {
                token._ssFlyCruiseSpeed = Math.max(0.5, Math.min(1, lastVel || 1));
                token._ssFlyTilt = lastTilt;
                token._ssFlyDecel = null;
            }
            else if (isKbMove && releaseU < 0 && (lastVel > 0.25 || Math.abs(lastTilt) > 0.4)) {
                // WASD was released late in the step (u >= 0.72): engage soft `_ssFlyDecel` inertial coast and bank return to 0
                const dirX = distXY > 1 ? dx / distXY : 0;
                const dirY = distXY > 1 ? dy / distXY : 0;
                const cushionDist = Math.min(grid * 0.14, distXY * 0.14) * Math.min(1, lastVel);
                token._ssFlyDecel = {
                    elapsed: 0,
                    duration: 0.24,
                    offsetX: -dirX * cushionDist,
                    offsetY: -dirY * cushionDist,
                    tilt: lastTilt,
                    speed: lastVel
                };
            }
            else {
                token._ssFlyCruiseSpeed = 0;
                token._ssFlyTilt = 0;
                token._ssFlyDecel = null;
            }
            if (stillContinuing && isFly) {
                // Preserve exact cruise altitude, scale, and bank across chained/held flight cells without dipping to idle hover
                const holdFlyFrame = computeFlyFrame(1, {
                    dx,
                    dy,
                    gridSize: grid,
                    tokenSize,
                    startHover,
                    endHover: 1,
                    startSpeed,
                    endSpeed: 1,
                    startTilt,
                    endTilt: lastTilt
                });
                const prevBaseX = token._ssJumpState?.baseScaleX ?? initBaseX;
                const prevBaseY = token._ssJumpState?.baseScaleY ?? initBaseY;
                _assignJumpState(token, holdFlyFrame, prevBaseX, prevBaseY, toElev);
                applyJumpStateToToken(token);
                const nowFlyEnd = nowWallMs();
                token._ssFlyHoldUntil = nowFlyEnd + 85;
                if (token._ssWalkHoldTimer)
                    clearTimeout(token._ssWalkHoldTimer);
                token._ssWalkHoldTimer = setTimeout(() => {
                    token._ssWalkHoldTimer = null;
                    token._ssFlyHoldUntil = 0;
                    if (!token.destroyed && !token._ssActiveMoveAnim) {
                        token._ssFlyDecel = {
                            elapsed: 0,
                            duration: 0.22,
                            offsetX: 0,
                            offsetY: 0,
                            tilt: Number(token._ssFlyTilt) || 0,
                            speed: Number(token._ssFlyCruiseSpeed) || 0
                        };
                        syncTokenFlyHover(token);
                    }
                }, 85);
            }
            else {
                const endFrame = computeIdleHoverFrame(1, token._ssHoverPhase, { gridSize: grid, tokenSize, verticalBoost: 0 });
                if (token._ssFlyDecel) {
                    endFrame.paceOffsetX = token._ssFlyDecel.offsetX;
                    endFrame.paceOffsetY = token._ssFlyDecel.offsetY;
                    endFrame.offsetX = (endFrame.offsetX || 0) + endFrame.paceOffsetX;
                    endFrame.offsetY = (endFrame.offsetY || 0) + endFrame.paceOffsetY;
                    endFrame.steadyLiftY = (endFrame.steadyLiftY || 0) + endFrame.paceOffsetY;
                    endFrame.tiltAngle = token._ssFlyDecel.tilt;
                }
                const prevBaseX = token._ssJumpState?.baseScaleX ?? initBaseX;
                const prevBaseY = token._ssJumpState?.baseScaleY ?? initBaseY;
                _assignJumpState(token, endFrame, prevBaseX, prevBaseY, toElev);
                applyJumpStateToToken(token);
                syncTokenFlyHover(token);
            }
        }
        else if (keepSwimming) {
            const nowEndMs = nowWallMs();
            token._ssSwimBlend = 1;
            token._ssSwimTarget = 1;
            token._ssLastElevation = toElev;
            token._ssSwimPhase = 0;
            if (isSwim && stillContinuing && token.mesh && !token.mesh.destroyed) {
                const holdFrame = computeSwimFrame(1, {
                    dx,
                    dy,
                    gridSize: grid,
                    tokenSize,
                    startSwim,
                    endSwim: 1,
                    startSpeed,
                    endSpeed: 1,
                    stepParity,
                    stepPhaseOffset,
                    continuousPhase: true,
                    startLean
                });
                const prevBaseX = token._ssJumpState?.baseScaleX ?? initBaseX;
                const prevBaseY = token._ssJumpState?.baseScaleY ?? initBaseY;
                token._ssJumpState = {
                    ...holdFrame,
                    elevation: toElev,
                    baseScaleX: prevBaseX,
                    baseScaleY: prevBaseY
                };
                applyJumpStateToToken(token);
                token._ssWalkStepParity = stepParity;
                token._ssWalkStepPhase = Number.isFinite(Number(holdFrame.stepPhase)) ? Number(holdFrame.stepPhase) : lastStepPhase;
                token._ssWalkCruiseSpeed = Math.max(0.5, Math.min(1, lastVel || 1));
                token._ssWalkLean = Number.isFinite(Number(holdFrame.forwardLean)) ? Number(holdFrame.forwardLean) : lastWalkLean;
                token._ssWalkMode = 'swim';
                token._ssWalkLastEndMs = nowEndMs;
                token._ssSwimHoldUntil = nowEndMs + 85;
                if (token._ssWalkHoldTimer)
                    clearTimeout(token._ssWalkHoldTimer);
                token._ssWalkHoldTimer = setTimeout(() => {
                    token._ssWalkHoldTimer = null;
                    token._ssSwimHoldUntil = 0;
                    if (!token.destroyed && !token._ssActiveMoveAnim) {
                        const st = token._ssJumpState;
                        token._ssWalkCruiseSpeed = 0;
                        token._ssWalkStepPhase = 0;
                        token._ssWalkLean = 0;
                        token._ssWalkLastEndMs = 0;
                        token._ssWalkMode = undefined;
                        if (st) {
                            token._ssSwimDecel = {
                                elapsed: 0,
                                duration: 0.24,
                                offsetX: Number(st.offsetX) || 0,
                                offsetY: Number(st.offsetY) || 0,
                                tilt: Number(st.tiltAngle) || 0,
                                scaleX: Number(st.scaleX) || 1,
                                scaleY: Number(st.scaleY) || 1
                            };
                        }
                        syncTokenFlyHover(token);
                    }
                }, 85);
            }
            else {
                token._ssWalkCruiseSpeed = 0;
                token._ssWalkStepPhase = 0;
                token._ssWalkLean = 0;
                token._ssWalkLastEndMs = 0;
                token._ssWalkMode = undefined;
                token._ssSwimDecel = null;
                const endFrame = computeIdleSwimFrame(1, token._ssSwimPhase, { gridSize: grid, tokenSize });
                const prevBaseX = token._ssJumpState?.baseScaleX ?? initBaseX;
                const prevBaseY = token._ssJumpState?.baseScaleY ?? initBaseY;
                _assignJumpState(token, endFrame, prevBaseX, prevBaseY, toElev);
                applyJumpStateToToken(token);
                syncTokenFlyHover(token);
            }
        }
        else {
            const nowEndMs = nowWallMs();
            if (isGroundStride && stillContinuing && token.mesh && !token.mesh.destroyed) {
                // Hold the exact continuous walk/crawl/swim frame across cell boundaries,
                // carrying over `stepPhase`, `stepParity`, `cruiseSpeed`, and `forwardLean` with zero reset flicker.
                const holdFrame = isSwim
                    ? computeSwimFrame(1, {
                        dx,
                        dy,
                        gridSize: grid,
                        tokenSize,
                        startSwim,
                        endSwim: 0,
                        startSpeed,
                        endSpeed: 1,
                        stepParity,
                        stepPhaseOffset,
                        continuousPhase: true,
                        startLean
                    })
                    : strideFrameFn(1, {
                        dx,
                        dy,
                        gridSize: grid,
                        tokenSize,
                        startSpeed,
                        endSpeed: 1,
                        stepParity,
                        stepPhaseOffset,
                        continuousPhase: true,
                        startLean
                    });
                const prevBaseX = token._ssJumpState?.baseScaleX ?? initBaseX;
                const prevBaseY = token._ssJumpState?.baseScaleY ?? initBaseY;
                token._ssJumpState = {
                    ...holdFrame,
                    elevation: toElev,
                    baseScaleX: prevBaseX,
                    baseScaleY: prevBaseY
                };
                applyJumpStateToToken(token);
                token._ssLastElevation = toElev;
                token._ssWalkStepParity = stepParity;
                token._ssWalkStepPhase = Number.isFinite(Number(holdFrame.stepPhase)) ? Number(holdFrame.stepPhase) : lastStepPhase;
                token._ssWalkCruiseSpeed = Math.max(0.5, Math.min(1, lastVel || 1));
                token._ssWalkLean = Number.isFinite(Number(holdFrame.forwardLean)) ? Number(holdFrame.forwardLean) : lastWalkLean;
                token._ssWalkMode = strideMode;
                token._ssWalkLastEndMs = nowEndMs;
                if (token._ssWalkHoldTimer)
                    clearTimeout(token._ssWalkHoldTimer);
                token._ssWalkHoldTimer = setTimeout(() => {
                    token._ssWalkHoldTimer = null;
                    if (!token.destroyed && !token._ssActiveMoveAnim) {
                        if (isTokenExcludedFromHover(token)) {
                            _clearExcludedTokenHoverState(token);
                            return;
                        }
                        if (isBurrow) {
                            const endCenter = token.center ?? { x: toCenterX, y: toCenterY };
                            _spawnBurrowDebris(token, {
                                x: endCenter.x,
                                y: endCenter.y,
                                dirX: burrowDirX,
                                dirY: burrowDirY,
                                tokenSize,
                                elevation: toElev,
                                mode: 'emerge',
                                sideSign: stepParity
                            });
                        }
                        token._ssWalkCruiseSpeed = 0;
                        token._ssWalkStepPhase = 0;
                        token._ssWalkLean = 0;
                        token._ssWalkLastEndMs = 0;
                        token._ssWalkMode = undefined;
                        if (token._ssJumpState && _getTicker()?.add) {
                            token._ssWalkSettle = {
                                elapsed: 0,
                                duration: isBurrow ? 0.22 : (isCrawl ? 0.18 : 0.14),
                                startState: { ...token._ssJumpState }
                            };
                            _hoveringTokens.add(token);
                            _ensureHoverTicker();
                        }
                        else {
                            clearJumpStateForToken(token);
                        }
                    }
                }, 85);
            }
            else {
                if (isBurrow) {
                    _spawnBurrowDebris(token, {
                        x: toCenterX,
                        y: toCenterY,
                        dirX: burrowDirX,
                        dirY: burrowDirY,
                        tokenSize,
                        elevation: toElev,
                        mode: 'emerge',
                        sideSign: stepParity
                    });
                }
                const savedWalkParity = token._ssWalkStepParity;
                clearJumpStateForToken(token);
                token._ssLastElevation = toElev;
                token._ssWalkStepParity = savedWalkParity;
            }
        }
    });
    return true;
}
/* --------------------- Token Prototype Patching (Foundry v14) --------------------- */
const _patchedPrototypes = new WeakSet();
const _wrappedProtoMethods = new WeakMap();
function _registerLibWrapperMethod(proto, target, method, fn, type) {
    if (!proto || typeof proto[method] !== 'function')
        return false;
    const lw = globalThis.libWrapper;
    if (typeof lw?.register !== 'function')
        return false;
    let set = _wrappedProtoMethods.get(proto);
    if (!set) {
        set = new Set();
        _wrappedProtoMethods.set(proto, set);
    }
    if (set.has(method))
        return false;
    set.add(method);
    lw.register(MODULE_ID, target, fn, type);
    return true;
}
function _resolveTokenMethodTarget(method, tokenClassOverride) {
    const g = globalThis;
    const cfgCls = g.CONFIG?.Token?.objectClass;
    const baseCls = g.foundry?.canvas?.placeables?.Token;
    if (tokenClassOverride) {
        if (cfgCls === tokenClassOverride && typeof cfgCls?.prototype?.[method] === 'function') {
            return { proto: cfgCls.prototype, target: `CONFIG.Token.objectClass.prototype.${method}` };
        }
        if (baseCls === tokenClassOverride && typeof baseCls?.prototype?.[method] === 'function') {
            return { proto: baseCls.prototype, target: `foundry.canvas.placeables.Token.prototype.${method}` };
        }
    }
    if (cfgCls?.prototype &&
        Object.prototype.hasOwnProperty.call(cfgCls.prototype, method) &&
        typeof cfgCls.prototype[method] === 'function') {
        return { proto: cfgCls.prototype, target: `CONFIG.Token.objectClass.prototype.${method}` };
    }
    if (baseCls?.prototype && typeof baseCls.prototype[method] === 'function') {
        return { proto: baseCls.prototype, target: `foundry.canvas.placeables.Token.prototype.${method}` };
    }
    if (cfgCls?.prototype && typeof cfgCls.prototype[method] === 'function') {
        return { proto: cfgCls.prototype, target: `CONFIG.Token.objectClass.prototype.${method}` };
    }
    return null;
}
function _tokenMovementPrepareAnimationMiddleware(token, from, changes, context, options = {}, next) {
    let prevAnimSetForCall = false;
    if (changes && ('elevation' in changes) && from && Number.isFinite(Number(from.elevation))) {
        const fromElevNum = Number(from.elevation);
        const toElevNum = Number(changes.elevation);
        const alreadyHandledBySync = Number.isFinite(toElevNum) && ((token._ssFallPlunge && Math.abs((Number(token._ssFallPlunge.toElevation) || 0) - toElevNum) <= 0.05) ||
            (token._ssAirJump && Math.abs((Number(token._ssAirJump.toElevation) || 0) - toElevNum) <= 0.05) ||
            (Number.isFinite(token._ssLastElevation) && Math.abs(Number(token._ssLastElevation) - toElevNum) <= 0.05 && Math.abs(fromElevNum - toElevNum) > 0.05));
        if (!alreadyHandledBySync) {
            token._ssPrevAnimElevation = fromElevNum;
            prevAnimSetForCall = true;
        }
    }
    const attrs = next(from, changes, context, options);
    const attached = attachJumpAnimationToContext(token, from, changes, context, options);
    if (attached && prevAnimSetForCall) {
        token._ssPrevAnimElevation = undefined;
        if (changes && ('elevation' in changes) && Number.isFinite(Number(changes.elevation))) {
            token._ssLastElevation = Number(changes.elevation);
        }
    }
    // Strip per-frame `this.#animationData.elevation` interpolation out of `CanvasAnimation`:
    // in Foundry VTT v14 (`token.mjs` line 2640: `recur(changes, this.#animationData)`),
    // the `elevation` entry in `attrs` has `a.parent === this.#animationData` (a private `Token` field),
    // NOT `this.document`! Interpolating `a.parent.elevation` at 60 FPS causes `_onAnimationUpdate`
    // to set `refreshElevation: true` every frame, which in `Token5e` (`dnd5e.mjs` line 82276)
    // cascades into:
    //  - `_refreshTooltip()`: `new PIXI.TextStyle` allocation, CPU `PreciseText` rasterization, and GPU texture upload;
    //  - `_refreshMesh()` -> `_refreshMeshSizeAndScale()`: `this.ring.configureSize()` and `this.mesh.resize()`;
    //  - `this.initializeSources()` + `canvas.perception.update()`: full 3D light, vision, and occlusion polygon rebuilds.
    // Snap `a.parent.elevation = a.to` and `a.from = a.to` immediately for EVERY segment touching `elevation`
    // so `this.#animationData.elevation` updates once and `CanvasAnimation.animate` (`a.delta === 0`)
    // skips per-frame `elevation` interpolation altogether.
    if (Array.isArray(attrs)) {
        let hasNonZeroAttr = false;
        for (let i = 0; i < attrs.length; i++) {
            const a = attrs[i];
            if (!a)
                continue;
            if (a.attribute === 'elevation' && a.parent) {
                a.parent.elevation = a.to;
                a.from = a.to;
            }
            else if (a.from !== a.to) {
                hasNonZeroAttr = true;
            }
        }
        if (attached && !hasNonZeroAttr) {
            token._ssElevProgress = 0;
            attrs.push({ attribute: '_ssElevProgress', parent: token, from: 0, to: 1 });
        }
    }
    return attrs;
}
export function installJumpAnimationPatch(TokenClass) {
    _installMoveKeyListeners();
    let patchedAny = false;
    const wrapTokenMethod = (method, fn, type) => {
        const resolved = _resolveTokenMethodTarget(method, TokenClass);
        if (!resolved)
            return;
        if (_registerLibWrapperMethod(resolved.proto, resolved.target, method, fn, type)) {
            patchedAny = true;
        }
    };
    // 1) Controlled token movement speed (`_getAnimationMovementSpeed` and `_getAnimationDuration`),
    //    scaled from the character's sheet movement speed (`actor.system.attributes.movement`) and global setting
    wrapTokenMethod('_getAnimationMovementSpeed', function (wrapped, options = {}) {
        const baseSpeed = wrapped.call(this, options);
        if (isCarriedByRideableMount(this, options)) {
            const rootMount = getRideableRootMountObject(this);
            if (rootMount && rootMount !== this) {
                return computeTokenAnimationSpeed(rootMount, options);
            }
            return computeTokenAnimationSpeed(this, options);
        }
        if (!getTokenMovementSetting('walk') && !getTokenMovementSetting('crawl') && !getTokenMovementSetting('swim') && !getTokenMovementSetting('climb') && !getTokenMovementSetting('burrow') && !_isLogicalTokenInFlyMode(this)) {
            return baseSpeed;
        }
        return computeTokenAnimationSpeed(this, options);
    }, 'WRAPPER');
    wrapTokenMethod('_getAnimationDuration', function (wrapped, from, to, options = {}) {
        const baseDuration = wrapped.call(this, from, to, options);
        if (options?.duration !== undefined)
            return options.duration;
        const dx0 = (to?.x ?? from?.x ?? 0) - (from?.x ?? 0);
        const dy0 = (to?.y ?? from?.y ?? 0) - (from?.y ?? 0);
        const distXY0 = Math.hypot(dx0, dy0);
        // For any purely vertical in-place elevation change (`distXY < 4`: takeoff / climb / drop to 0),
        // return `0` so Foundry v14 does NOT run a per-frame `CanvasAnimation` on `#animationData.elevation`
        // (which in `Token5e` triggers per-frame `_refreshTooltip` + `PreciseText` rasterization,
        // `_refreshMeshSizeAndScale`, `initializeSources`, and `canvas.perception.update`),
        // letting our lightweight 60 FPS `_tickHoverTokens` ticker drive the visual transition instead.
        if (distXY0 < 4 && to && ('elevation' in to) && Boolean(_getTicker()?.add))
            return 0;
        const segKind = _classifyMovementSegment(this, from, to, options);
        if (!segKind)
            return baseDuration;
        const grid = globalThis.canvas?.dimensions?.size ?? globalThis.canvas?.grid?.size ?? 100;
        if (segKind === 'ride') {
            const rootMount = getRideableRootMountObject(this);
            if (rootMount && rootMount !== this) {
                const mt = rootMount._ssLastMoveTiming;
                const now = nowWallMs();
                if (mt && mt.durationMs > 0 && (now - mt.startedAtMs) <= Math.max(mt.durationMs + 150, 450)) {
                    if (rootMount._ssActiveMoveAnim && rootMount._ssMoveTrackU !== undefined && Number(rootMount._ssMoveTrackU) < 0.95) {
                        return Math.max(40, Math.min(60000, Math.round(mt.durationMs * (1 - Number(rootMount._ssMoveTrackU)))));
                    }
                    const remMs = Math.round(mt.durationMs - (now - mt.startedAtMs));
                    if (remMs >= 40)
                        return Math.min(60000, remMs);
                }
                return distXY0 >= 4
                    ? computeWalkDurationMs(distXY0, grid, undefined, { token: rootMount })
                    : baseDuration;
            }
            return distXY0 >= 4
                ? computeWalkDurationMs(distXY0, grid, undefined, { token: this })
                : baseDuration;
        }
        if (!getTokenMovementSetting(segKind))
            return baseDuration;
        const fromElev = Number(from?.elevation ?? 0) || 0;
        const toElev = Number(to?.elevation ?? fromElev) || 0;
        let computedDur = null;
        switch (segKind) {
            case 'fall': {
                if (distXY0 < 4 && Boolean(_getTicker()?.add))
                    return 0;
                const gridDistance = Number(globalThis.canvas?.scene?.grid?.distance ?? globalThis.canvas?.dimensions?.distance) || 5;
                const dropElev = Math.max(0, fromElev - toElev);
                if (dropElev > 0.5) {
                    const activePlunge = this._ssFallPlunge;
                    if (activePlunge && Math.abs((Number(activePlunge.toElevation) || 0) - toElev) <= 0.05) {
                        computedDur = Math.max(120, Math.round((Number(activePlunge.durationMs) || 0) - (Number(activePlunge.elapsed) || 0)));
                    }
                    else {
                        const rollHeld = options?.landingRoll === true ||
                            (options?.landingRoll !== false && Boolean(this.controlled && isLandingRollKeyHeld()));
                        computedDur = computeFallDurationMs(dropElev, gridDistance, undefined, { landingRoll: rollHeld });
                    }
                }
                else {
                    computedDur = computeWalkDurationMs(distXY0, grid, undefined, { keyboard: isKeyboardMovement(this, options), token: this });
                }
                break;
            }
            case 'jump': {
                const riseElev = Math.max(0, toElev - fromElev);
                const gridDist = Number(globalThis.canvas?.scene?.grid?.distance ?? globalThis.canvas?.dimensions?.distance) || 5;
                const distPixels = globalThis.canvas?.dimensions?.distancePixels ?? (grid / gridDist);
                const effectiveDist = riseElev > gridDist
                    ? Math.hypot(distXY0, (riseElev - gridDist) * distPixels * 0.45)
                    : distXY0;
                computedDur = computeJumpDurationMs(effectiveDist, grid, undefined, { token: this });
                break;
            }
            case 'fly': {
                if (distXY0 < 4 && Boolean(_getTicker()?.add))
                    return 0;
                const dElev = Math.abs(toElev - fromElev);
                const distPixels = globalThis.canvas?.dimensions?.distancePixels ?? (grid / 5);
                const effectiveDist = distXY0 >= 4
                    ? Math.hypot(distXY0, dElev * distPixels * 0.5)
                    : Math.max(grid * 1.6, dElev * distPixels);
                computedDur = computeFlyDurationMs(effectiveDist, grid, undefined, { keyboard: isKeyboardMovement(this, options), token: this });
                break;
            }
            case 'burrow':
                if (distXY0 >= 4)
                    computedDur = computeBurrowDurationMs(distXY0, grid, undefined, { keyboard: isKeyboardMovement(this, options), token: this });
                break;
            case 'swim':
                if (distXY0 >= 4)
                    computedDur = computeSwimDurationMs(distXY0, grid, undefined, { keyboard: isKeyboardMovement(this, options), token: this });
                break;
            case 'climb':
                if (distXY0 >= 4)
                    computedDur = computeClimbDurationMs(distXY0, grid, undefined, { keyboard: isKeyboardMovement(this, options), token: this });
                break;
            case 'crawl':
                if (distXY0 >= 4)
                    computedDur = computeCrawlDurationMs(distXY0, grid, undefined, { keyboard: isKeyboardMovement(this, options), token: this });
                break;
            case 'walk': {
                if (distXY0 >= 4) {
                    const act = typeof options?.action === 'string' ? options.action : undefined;
                    computedDur = computeWalkDurationMs(distXY0, grid, undefined, { keyboard: isKeyboardMovement(this, options), token: this, action: act });
                }
                break;
            }
        }
        const finalDur = computedDur !== null ? computedDur : baseDuration;
        if (finalDur > 0 && isRideableRidden(this)) {
            this._ssLastMoveTiming = { durationMs: finalDur, startedAtMs: nowWallMs(), distPx: distXY0, segKind };
        }
        return finalDur;
    }, 'WRAPPER');
    // 2) Prepare animation attributes and per-frame hooks inside `_prepareAnimation` (shared hook with bloodied)
    if (registerTokenPrepareAnimationMiddleware(_tokenMovementPrepareAnimationMiddleware, TokenClass)) {
        patchedAny = true;
    }
    // 3) Re-apply jump arc, scale, bank, and elevation perspective after `_refreshPosition`, `_refreshElevation`, `_refreshMeshSizeAndScale`, and `_refreshRotation`
    wrapTokenMethod('_refreshPosition', function (wrapped, ...args) {
        if (this.destroyed || !this.transform || !this.mesh || this.mesh.destroyed || !this.mesh.transform) {
            try {
                return wrapped.apply(this, args);
            }
            catch {
                return;
            }
        }
        const outer = !this._ssInRefreshPos;
        this._ssInRefreshPos = true;
        try {
            const res = wrapped.apply(this, args);
            if (outer && !this.destroyed && this.mesh && !this.mesh.destroyed && this.mesh.transform) {
                const previewSrc = this.isPreview ? (this._ssPreviewSourceToken ?? this._original) : null;
                if (previewSrc && (previewSrc._ssJumpState || previewSrc._ssPerspState)) {
                    _syncDragPreviewFromToken(previewSrc);
                }
                else if (this._ssJumpState) {
                    applyJumpStateToToken(this);
                }
                else if (this._ssPerspState) {
                    _applyStationaryPerspectiveToToken(this);
                }
                else if (this._ssMeshAnimOffset
                    && (this._ssMeshAnimOffset.x || this._ssMeshAnimOffset.y)
                    && !this._animation) {
                    const c = this.center;
                    if (c) {
                        this.mesh.position.set(c.x + this._ssMeshAnimOffset.x, c.y + this._ssMeshAnimOffset.y);
                    }
                }
            }
            return res;
        }
        finally {
            if (outer)
                this._ssInRefreshPos = false;
        }
    }, 'WRAPPER');
    wrapTokenMethod('_refreshElevation', function (wrapped, ...args) {
        if (this.destroyed || !this.mesh || this.mesh.destroyed) {
            try {
                return wrapped.apply(this, args);
            }
            catch {
                return;
            }
        }
        const outer = !this._ssInRefreshElev;
        this._ssInRefreshElev = true;
        try {
            const res = wrapped.apply(this, args);
            if (outer && !this.destroyed && this.mesh && !this.mesh.destroyed) {
                if (this._ssJumpState)
                    applyJumpStateToToken(this);
                else if (this._ssPerspState)
                    _applyStationaryPerspectiveToToken(this);
            }
            return res;
        }
        finally {
            if (outer)
                this._ssInRefreshElev = false;
        }
    }, 'WRAPPER');
    wrapTokenMethod('_refreshSize', function (wrapped, ...args) {
        if (this.destroyed || !this.transform) {
            try {
                return wrapped.apply(this, args);
            }
            catch {
                return;
            }
        }
        const outer = !this._ssInRefreshSize;
        this._ssInRefreshSize = true;
        try {
            const res = wrapped.apply(this, args);
            if (outer && !this.destroyed && this.mesh && !this.mesh.destroyed) {
                if (this._ssJumpState)
                    applyJumpStateToToken(this);
                else if (this._ssPerspState)
                    _applyStationaryPerspectiveToToken(this);
            }
            return res;
        }
        finally {
            if (outer)
                this._ssInRefreshSize = false;
        }
    }, 'WRAPPER');
    wrapTokenMethod('_refreshTooltip', function (wrapped, ...args) {
        if (this.destroyed || !this.transform) {
            try {
                return wrapped.apply(this, args);
            }
            catch {
                return;
            }
        }
        const outer = !this._ssInRefreshTooltip;
        this._ssInRefreshTooltip = true;
        try {
            const res = wrapped.apply(this, args);
            if (outer && !this.destroyed && this.mesh && !this.mesh.destroyed) {
                if (this._ssJumpState)
                    applyJumpStateToToken(this);
                else if (this._ssPerspState)
                    _applyStationaryPerspectiveToToken(this);
            }
            return res;
        }
        finally {
            if (outer)
                this._ssInRefreshTooltip = false;
        }
    }, 'WRAPPER');
    wrapTokenMethod('_refreshMeshSizeAndScale', function (wrapped, ...args) {
        if (this.destroyed || !this.mesh || this.mesh.destroyed || !this.mesh.transform) {
            try {
                return wrapped.apply(this, args);
            }
            catch {
                return;
            }
        }
        const outer = !this._ssInRefreshMesh;
        this._ssInRefreshMesh = true;
        try {
            const preBaseX = this._ssJumpState?.baseScaleX ?? this._ssPerspState?.baseScaleX;
            const preBaseY = this._ssJumpState?.baseScaleY ?? this._ssPerspState?.baseScaleY;
            if (outer && this.mesh && preBaseX != null && preBaseY != null) {
                this.mesh.scale.set(preBaseX, preBaseY);
            }
            const res = wrapped.apply(this, args);
            if (outer && this.mesh && !this.mesh.destroyed && this.mesh.transform) {
                this._ssBaseScaleX = this.mesh.scale.x;
                this._ssBaseScaleY = this.mesh.scale.y;
                if (this._ssJumpState) {
                    this._ssJumpState.baseScaleX = this.mesh.scale.x;
                    this._ssJumpState.baseScaleY = this.mesh.scale.y;
                    applyJumpStateToToken(this);
                }
                else if (this._ssPerspState) {
                    this._ssPerspState.baseScaleX = this.mesh.scale.x;
                    this._ssPerspState.baseScaleY = this.mesh.scale.y;
                    _applyStationaryPerspectiveToToken(this);
                }
                else if (this._ssMeshAnimOffset && (this._ssMeshAnimOffset.scaleX || this._ssMeshAnimOffset.scaleY)) {
                    const msx = Math.max(0.15, 1 + (Number(this._ssMeshAnimOffset.scaleX) || 0));
                    const msy = Math.max(0.15, 1 + (Number(this._ssMeshAnimOffset.scaleY) || 0));
                    this.mesh.scale.set(this.mesh.scale.x * msx, this.mesh.scale.y * msy);
                }
            }
            return res;
        }
        finally {
            if (outer)
                this._ssInRefreshMesh = false;
        }
    }, 'WRAPPER');
    wrapTokenMethod('_refreshRotation', function (wrapped, ...args) {
        if (this.destroyed || !this.mesh || this.mesh.destroyed || !this.mesh.transform) {
            try {
                return wrapped.apply(this, args);
            }
            catch {
                return;
            }
        }
        const outer = !this._ssInRefreshRot;
        this._ssInRefreshRot = true;
        try {
            const res = wrapped.apply(this, args);
            if (outer && this.mesh && !this.mesh.destroyed && this.mesh.transform) {
                if (this._ssJumpState) {
                    const baseAngle = this.document?.lockRotation ? 0 : (this.document?.rotation ?? 0);
                    this.mesh.angle = baseAngle + (this._ssJumpState.tiltAngle || 0) + (Number(this._ssMeshAnimOffset?.angle) || 0);
                }
                else if (this._ssPerspState?.tiltAngle || this._ssMeshAnimOffset?.angle) {
                    const baseAngle = this.document?.lockRotation ? 0 : (this.document?.rotation ?? 0);
                    this.mesh.angle = baseAngle + (Number(this._ssPerspState?.tiltAngle) || 0) + (Number(this._ssMeshAnimOffset?.angle) || 0);
                }
            }
            return res;
        }
        finally {
            if (outer)
                this._ssInRefreshRot = false;
        }
    }, 'WRAPPER');
    // `_refreshVisibility` runs on every token every movement frame (via `restrictVisibility`):
    // it only touches `mesh.visible`/`mesh.alpha`, so avoid re-running the full 200-line
    // `applyJumpStateToToken` / `_applyStationaryPerspectiveToToken` unless occluded/faded.
    wrapTokenMethod('_refreshVisibility', function (wrapped, ...args) {
        const res = wrapped.apply(this, args);
        if (!this.isPreview && (this._ssJumpState || this._ssPerspState)) {
            const occ = this._ssOcclusionAlpha;
            if (occ !== undefined && occ < 0.999) {
                const mesh = this.mesh;
                if (mesh && !mesh.destroyed) {
                    const docAlpha = Number.isFinite(Number(this.document?.alpha)) ? Number(this.document.alpha) : 1;
                    const hiddenFromViewer = _isTokenHiddenFromViewer(this);
                    const hiddenAlphaMult = _getHiddenTokenAlphaMult(this);
                    mesh.alpha = docAlpha * hiddenAlphaMult * occ;
                    mesh.visible = occ > 0.01 && (this.visible ?? true) && !hiddenFromViewer;
                }
            }
        }
        return res;
    }, 'WRAPPER');
    for (const refreshMethod of ['_refreshState', '_refreshShape', '_refreshNameplate']) {
        wrapTokenMethod(refreshMethod, function (wrapped, ...args) {
            const res = wrapped.apply(this, args);
            if (this.isPreview)
                return res;
            if (this._ssJumpState)
                applyJumpStateToToken(this);
            else if (this._ssPerspState)
                _applyStationaryPerspectiveToToken(this);
            return res;
        }, 'WRAPPER');
    }
    wrapTokenMethod('_overlapsSelection', function (wrapped, rectangle, ...rest) {
        const hb = this._ssHitboxRect;
        if (hb?.occluded) {
            wrapped.call(this, rectangle, ...rest);
            return false;
        }
        if (hb && rectangle && typeof rectangle.x === 'number') {
            const RectCls = rectangle.constructor ?? globalThis.PIXI?.Rectangle;
            if (typeof RectCls === 'function') {
                const posX = Number(this.position?.x ?? this.document?.x) || 0;
                const posY = Number(this.position?.y ?? this.document?.y) || 0;
                const sc = Math.max(0.1, Number(hb.scale) || 1);
                const invRect = new RectCls(posX + (rectangle.x - posX - hb.x) / sc, posY + (rectangle.y - posY - hb.y) / sc, rectangle.width / sc, rectangle.height / sc);
                return wrapped.call(this, invRect, ...rest);
            }
        }
        return wrapped.call(this, rectangle, ...rest);
    }, 'WRAPPER');
    wrapTokenMethod('_getDragOrigin', function (wrapped, ...args) {
        const pt = wrapped.apply(this, args);
        const off = this._ssHitboxOffset;
        if (pt && off && (off.x || off.y)) {
            return {
                ...pt,
                x: (Number(pt.x) || 0) + (Number(off.x) || 0),
                y: (Number(pt.y) || 0) + (Number(off.y) || 0)
            };
        }
        return pt;
    }, 'WRAPPER');
    wrapTokenMethod('_onDelete', function (wrapped, ...args) {
        clearJumpStateForToken(this, { destroyShadow: true });
        return wrapped.apply(this, args);
    }, 'WRAPPER');
    // Patch `TokenHUD` / `BasePlaceableHUD` positioning so the right-click HUD aligns cleanly around the token's visual hitbox
    const hudCandidates = [
        { proto: globalThis.CONFIG?.Token?.hudClass?.prototype, path: 'CONFIG.Token.hudClass.prototype' },
        { proto: globalThis.foundry?.applications?.hud?.TokenHUD?.prototype, path: 'foundry.applications.hud.TokenHUD.prototype' },
        { proto: globalThis.foundry?.applications?.hud?.BasePlaceableHUD?.prototype, path: 'foundry.applications.hud.BasePlaceableHUD.prototype' }
    ];
    for (const { proto: hudProto, path: hudPath } of hudCandidates) {
        if (!hudProto || _patchedPrototypes.has(hudProto))
            continue;
        if (!Object.prototype.hasOwnProperty.call(hudProto, '_updatePosition'))
            continue;
        if (typeof hudProto._updatePosition !== 'function')
            continue;
        const ok = _registerLibWrapperMethod(hudProto, `${hudPath}._updatePosition`, '_updatePosition', function (wrapped, position, ...rest) {
            const updated = wrapped.call(this, position, ...rest);
            const tok = this.object;
            const hb = tok?._ssHitboxRect;
            if (updated && hb && !hb.occluded && tok?.document) {
                const uiS = globalThis.canvas?.dimensions?.uiScale || 1;
                updated.left = (Number(tok.document.x) || 0) + hb.x;
                updated.top = (Number(tok.document.y) || 0) + hb.y;
                updated.width = hb.width / uiS;
                updated.height = hb.height / uiS;
            }
            return updated;
        }, 'WRAPPER');
        if (ok) {
            _patchedPrototypes.add(hudProto);
            patchedAny = true;
        }
        break;
    }
    // 4) Wrap `TokenDocument5e.prototype._isFalling`, `updateFalling`, `_findSupportingSurface`, `_onUpdateMovement`, `_onUpdate`, and `move`
    const gAny = globalThis;
    let dndDocProto = null;
    let dndDocPath = null;
    if (gAny.dnd5e?.documents?.TokenDocument5e?.prototype && typeof gAny.dnd5e.documents.TokenDocument5e.prototype._isFalling === 'function') {
        dndDocProto = gAny.dnd5e.documents.TokenDocument5e.prototype;
        dndDocPath = 'dnd5e.documents.TokenDocument5e.prototype';
    }
    else if (gAny.CONFIG?.Token?.documentClass?.prototype && typeof gAny.CONFIG.Token.documentClass.prototype._isFalling === 'function') {
        dndDocProto = gAny.CONFIG.Token.documentClass.prototype;
        dndDocPath = 'CONFIG.Token.documentClass.prototype';
    }
    if (dndDocProto && dndDocPath && !_patchedPrototypes.has(dndDocProto)) {
        _patchedPrototypes.add(dndDocProto);
        _registerLibWrapperMethod(dndDocProto, `${dndDocPath}._findSupportingSurface`, '_findSupportingSurface', function (wrapped, opts = {}) {
            if (_inSupportingSurfaceLookup || !this.parent)
                return wrapped.call(this, opts);
            return resolveSupportingSurface(this, opts?.position, wrapped);
        }, 'WRAPPER');
        _registerLibWrapperMethod(dndDocProto, `${dndDocPath}._isFalling`, '_isFalling', function (wrapped, ...args) {
            const baseFalling = wrapped.apply(this, args);
            const posArg = args[0]?.position;
            if (isTokenInLevelChangeRegion(this, posArg)) {
                return false;
            }
            // A rider carried by a non-falling Rideable mount/tile never enters `Falling` while mounted
            if (isRideableRider(this)) {
                const mountDoc = getRideableMountDoc(this);
                if (mountDoc) {
                    if (mountDoc.documentName === 'Tile')
                        return false;
                    const mountTok = mountDoc.object && !mountDoc.object.destroyed
                        ? mountDoc.object
                        : (globalThis.canvas?.tokens?.get?.(mountDoc.id) ?? null);
                    if (mountTok && !mountTok.destroyed && !isTokenFalling(mountTok))
                        return false;
                }
            }
            const act = String(this.movementAction ?? this._source?.movementAction ?? '').trim();
            const canHover = Boolean(this.actor?.system?.attributes?.movement?.hover);
            const canFlyByAction = isFlyActionName(act) && (!this.actor?.statuses?.has?.('prone') || canHover) && !this.actor?.statuses?.has?.('incapacitated');
            const canFlyBySheet = (!act || GROUND_DEFAULT_ACTION_RE.test(act)) && hasActorSheetFlySpeed(this);
            if ((canFlyByAction || canFlyBySheet) && !this.actor?.statuses?.has?.('falling')) {
                return false;
            }
            // A nominal sheet fly speed <= 1 ft (insufficient for true flight > 1 ft) without `hover` or active `fly` mode
            // does not grant flight — check solid surface support beneath the token just like a grounded creature
            const sheetFlyFt = getActorSheetFlySpeedFt(this);
            if (sheetFlyFt > 0 && sheetFlyFt <= 1 && !canHover && !isFlyActionName(act)) {
                const ciFalling = Boolean(globalThis.foundry?.utils?.getProperty?.(this.actor, 'system.traits.ci.value')?.has?.('falling'));
                if (!ciFalling && typeof this._findSupportingSurface === 'function') {
                    const pos = posArg ?? this._source;
                    const surface = this._findSupportingSurface({ position: pos });
                    return Boolean(surface && surface.elevation < pos.elevation);
                }
            }
            return baseFalling;
        }, 'WRAPPER');
        _registerLibWrapperMethod(dndDocProto, `${dndDocPath}.updateFalling`, 'updateFalling', function (wrapped, movement, ...rest) {
            // When `Falling` is ALREADY active on a token, purely horizontal WASD or mouse-drag movement
            // (without changing `elevation` or `level`) must NOT clear `Falling` inside `dnd5e.updateFalling`
            // (including falls at `elevation = 0` or on creatures with a fly speed), while still running all `MidiQOL` / `Regions` hooks.
            if (this.actor?.statuses?.has?.('falling') && movement?.origin && movement?.destination) {
                const origElev = Number(movement.origin.elevation ?? this.elevation ?? 0);
                const destElev = Number(movement.destination.elevation ?? this.elevation ?? 0);
                const origLevel = movement.origin.level ?? this._source?.level;
                const destLevel = movement.destination.level ?? this._source?.level;
                const isExplicitFall = movement?.passed?.waypoints?.some?.((wp) => wp?.action === 'fall');
                if (!isExplicitFall && Math.abs(destElev - origElev) < 0.05 && origLevel === destLevel) {
                    // Exception: if an unsupported mid-air falling token steps horizontally onto a solid floor/tile/balcony at its elevation
                    // (across any negative, zero, or positive level), allow native `updateFalling` to clear the `Falling` status!
                    const origSurfElev = resolveSupportingSurface(this, movement.origin)?.elevation ?? -Infinity;
                    const destSurfElev = resolveSupportingSurface(this, movement.destination)?.elevation ?? -Infinity;
                    const wasSupportedAtOrig = origSurfElev >= origElev - 0.05;
                    const isSupportedAtDest = destSurfElev >= destElev - 0.05;
                    const landedOnSolidFloor = !wasSupportedAtOrig && isSupportedAtDest;
                    if (!landedOnSolidFloor) {
                        return Promise.resolve();
                    }
                }
            }
            return wrapped.call(this, movement, ...rest);
        }, 'MIXED');
        const parentDocProto = Object.getPrototypeOf(dndDocProto);
        _registerLibWrapperMethod(dndDocProto, `${dndDocPath}._onUpdateMovement`, '_onUpdateMovement', async function (wrapped, movement, operation, user) {
            const act = String(this.movementAction ?? this._source?.movementAction ?? '').trim();
            const canHover = Boolean(this.actor?.system?.attributes?.movement?.hover);
            const canFlyByAction = isFlyActionName(act) && (!this.actor?.statuses?.has?.('prone') || canHover) && !this.actor?.statuses?.has?.('incapacitated');
            const canFlyBySheet = (!act || GROUND_DEFAULT_ACTION_RE.test(act)) && hasActorSheetFlySpeed(this);
            if ((canFlyByAction || canFlyBySheet) &&
                !this.actor?.statuses?.has?.('falling') &&
                !operation?.dnd5e?.fall?.distance) {
                if (typeof parentDocProto?._onUpdateMovement === 'function') {
                    return parentDocProto._onUpdateMovement.call(this, movement, operation, user);
                }
                return;
            }
            const fallDistOpt = Number(operation?.dnd5e?.fall?.distance) || 0;
            const origFallElev = Number(movement?.origin?.elevation ?? 0) || 0;
            const destFallElev = Number(movement?.destination?.elevation ?? origFallElev) || 0;
            const hasLocalTokenObj = Boolean(this.object && !this.object.destroyed && _getTicker()?.add);
            const isLandingFromFall = getTokenMovementSetting('fall') && (fallDistOpt > 0 ||
                (hasLocalTokenObj &&
                    (Boolean(this.object?._ssFallPlunge) ||
                        ((origFallElev - destFallElev) > 0.5 &&
                            isTokenFalling(this.object ?? this) &&
                            _isSupportedAtElevation(this.object ?? this, destFallElev, movement?.destination?.x, movement?.destination?.y, movement?.destination?.level)))) ||
                (!hasLocalTokenObj &&
                    (origFallElev - destFallElev) > 0.5 &&
                    Boolean(this.actor?.statuses?.has?.('falling')) &&
                    destFallElev <= (Number(this.parent?.levels?.get?.(movement?.destination?.level)?.elevation?.bottom) || 0) + 0.05));
            if (isLandingFromFall && !_isTeleportOperation(operation, movement, this.id)) {
                await Promise.resolve();
                if (hasLocalTokenObj) {
                    if (!this.object?._ssFallPlunge) {
                        await new Promise((r) => setTimeout(r, 24));
                    }
                    const pl = this.object?._ssFallPlunge;
                    if (pl) {
                        const totalWaitMs = Math.max(0, Math.round((Number(pl.durationMs) || 0) - (Number(pl.elapsed) || 0))) + 32;
                        if (totalWaitMs > 16) {
                            await new Promise((r) => setTimeout(r, totalWaitMs));
                        }
                        const extraDeadline = (nowWallMs()) + 180;
                        while (this.object &&
                            !this.object.destroyed &&
                            this.object._ssFallPlunge &&
                            (nowWallMs()) < extraDeadline) {
                            await new Promise((r) => setTimeout(r, 20));
                        }
                    }
                }
                else {
                    const gridDist = Number(this.parent?.grid?.distance ?? globalThis.canvas?.scene?.grid?.distance ?? 5) || 5;
                    const effFallDist = fallDistOpt > 0 ? fallDistOpt : Math.max(gridDist, origFallElev - destFallElev);
                    const fallbackWaitMs = Math.max(0, Math.round(computeFallDurationMs(effFallDist, gridDist))) + 32;
                    if (fallbackWaitMs > 16) {
                        await new Promise((r) => setTimeout(r, fallbackWaitMs));
                    }
                }
                return wrapped.call(this, movement, operation, user);
            }
            // Wait for the token's visual step/movement animation to finish (`movement.animation.ended` / `movementAnimationPromise`)
            // so the `Falling` status (`falling.svg`) and falling loop engage right as the token steps off support into empty air,
            // rather than snapping on at `t = 0 ms` mid-stride across a roof, bridge, or supporting token
            // (including when the designated GM client has the token off-screen and skips local animation).
            if (operation?.animate !== false && !_isTeleportOperation(operation, movement, this.id)) {
                const tMoveStart = nowWallMs();
                await Promise.resolve();
                const segProm = movement?.animation?.ended;
                const objProm = this.object && !this.object.destroyed ? this.object.movementAnimationPromise : null;
                if (segProm && typeof segProm.then === 'function') {
                    try {
                        await segProm;
                    }
                    catch { /* ignore */ }
                }
                if (objProm && objProm !== segProm && typeof objProm.then === 'function') {
                    try {
                        await objProm;
                    }
                    catch { /* ignore */ }
                }
                // When the token performs an upward air-jump (`_ssAirJump`, e.g. pressing `E`),
                // wait until the arc reaches its apex (`AIR_JUMP_APEX_T`) so `Falling` engages right at the peak of the jump!
                while (this.object && !this.object.destroyed && this.object._ssAirJump) {
                    const aj = this.object._ssAirJump;
                    const remApexMs = Math.round((Number(aj.durationMs) || 0) * AIR_JUMP_APEX_T - (Number(aj.elapsed) || 0));
                    if (remApexMs <= 16)
                        break;
                    await new Promise((r) => setTimeout(r, remApexMs));
                }
                if (movement?.origin &&
                    movement?.destination &&
                    !movement?.passed?.waypoints?.some?.((wp) => wp?.action === 'fall' || wp?.action === 'blink')) {
                    const dx = (Number(movement.destination.x) || 0) - (Number(movement.origin.x) || 0);
                    const dy = (Number(movement.destination.y) || 0) - (Number(movement.origin.y) || 0);
                    const distPx = Math.hypot(dx, dy);
                    const origElev = Number(movement.origin.elevation ?? 0) || 0;
                    const destElev = Number(movement.destination.elevation ?? origElev) || 0;
                    const riseElev = Math.max(0, destElev - origElev);
                    const elapsedMs = (nowWallMs()) - tMoveStart;
                    const lastWpAct = movement?.passed?.waypoints?.at?.(-1)?.action;
                    const isBurrowOffscreen = getTokenMovementSetting('burrow') && (isBurrowActionName(lastWpAct) ||
                        (!lastWpAct && isBurrowActionName(this.movementAction)));
                    const isSwimOffscreen = !isBurrowOffscreen && getTokenMovementSetting('swim') && (isSwimActionName(lastWpAct) ||
                        (!lastWpAct && isSwimActionName(this.movementAction)) ||
                        _hasSwimmingStatus(this.object ?? this));
                    const isClimbOffscreen = !isBurrowOffscreen && !isSwimOffscreen && getTokenMovementSetting('climb') && (isClimbActionName(lastWpAct) ||
                        (!lastWpAct && isClimbActionName(this.movementAction)));
                    const isCrawlOffscreen = !isBurrowOffscreen && !isSwimOffscreen && !isClimbOffscreen && getTokenMovementSetting('crawl') && (isCrawlActionName(lastWpAct) ||
                        (!lastWpAct && isCrawlActionName(this.movementAction)) ||
                        isTokenProne(this.object ?? this));
                    if ((getTokenMovementSetting('walk') || isBurrowOffscreen || isSwimOffscreen || isClimbOffscreen || isCrawlOffscreen) && distPx > 2 && elapsedMs < 40) {
                        const grid = globalThis.canvas?.dimensions?.size ?? globalThis.canvas?.grid?.size ?? 100;
                        const expectedMs = isBurrowOffscreen
                            ? computeBurrowDurationMs(distPx, grid, undefined, { token: this.object ?? this })
                            : (isSwimOffscreen
                                ? computeSwimDurationMs(distPx, grid, undefined, { token: this.object ?? this })
                                : (isClimbOffscreen
                                    ? computeClimbDurationMs(distPx, grid, undefined, { token: this.object ?? this })
                                    : (isCrawlOffscreen
                                        ? computeCrawlDurationMs(distPx, grid, undefined, { token: this.object ?? this })
                                        : computeWalkDurationMs(distPx, grid, undefined, { token: this.object ?? this }))));
                        const remainMs = Math.round(expectedMs - elapsedMs);
                        if (remainMs > 24) {
                            await new Promise((r) => setTimeout(r, remainMs));
                        }
                    }
                    else if (getTokenMovementSetting('jump') &&
                        distPx <= 2 &&
                        riseElev > 0.5 &&
                        elapsedMs < 40 &&
                        !isTokenFalling(this.object ?? this) &&
                        !_isLogicalTokenInFlyMode(this.object ?? this, destElev, movement.destination.level) &&
                        (movement.origin.level ?? null) === (movement.destination.level ?? null) &&
                        !isClimbActionName(movement?.passed?.waypoints?.at?.(-1)?.action) &&
                        !isTokenInLevelChangeRegion(this) &&
                        _isSupportedAtElevation(this.object ?? this, origElev, movement.origin.x, movement.origin.y, movement.origin.level) &&
                        !_isSupportedAtElevation(this.object ?? this, destElev, movement.destination.x, movement.destination.y, movement.destination.level)) {
                        const gridDist = Number(globalThis.canvas?.scene?.grid?.distance ?? globalThis.canvas?.dimensions?.distance) || 5;
                        const expectedApexMs = Math.round(computeAirJumpDurationMs(riseElev, gridDist, undefined, { token: this.object ?? this }) * AIR_JUMP_APEX_T);
                        const remainMs = Math.round(expectedApexMs - elapsedMs);
                        if (remainMs > 24) {
                            await new Promise((r) => setTimeout(r, remainMs));
                        }
                    }
                }
            }
            return wrapped.call(this, movement, operation, user);
        }, 'MIXED');
        // Synchronize native `plummet()` and `playLandingVfx` (dust burst + screen shake + fall damage roll)
        // with the actual ground-impact instant (`FALL_IMPACT_T * durationMs`) of the `_ssFallPlunge` dive
        // so landing VFX never fire prematurely at `t = 0 ms` before the token finishes falling.
        const baseTokenDocProto = gAny.foundry?.documents?.TokenDocument?.prototype;
        if (Object.prototype.hasOwnProperty.call(dndDocProto, '_onUpdate') &&
            typeof dndDocProto._onUpdate === 'function' &&
            parentDocProto &&
            typeof parentDocProto._onUpdate === 'function' &&
            parentDocProto === baseTokenDocProto) {
            _registerLibWrapperMethod(baseTokenDocProto, 'foundry.documents.TokenDocument.prototype._onUpdate', '_onUpdate', function (wrapped, ...pArgs) {
                if (this._ssOnlyLandingVfx)
                    return;
                return wrapped.apply(this, pArgs);
            }, 'MIXED');
            _registerLibWrapperMethod(dndDocProto, `${dndDocPath}._onUpdate`, '_onUpdate', function (wrapped, changed, options, userId) {
                if (this._ssOnlyLandingVfx) {
                    return wrapped.call(this, changed, options, userId);
                }
                const fallDist = Number(options?.dnd5e?.fall?.distance) || 0;
                const ticker = _getTicker();
                if (fallDist > 0 && ticker && typeof ticker.add === 'function') {
                    parentDocProto._onUpdate.call(this, changed, options, userId);
                    if (this.object && !this.object.destroyed && !this.object._ssFallPlunge) {
                        syncTokenFlyHover(this.object, changed, options);
                    }
                    const plunge = this.object?._ssFallPlunge;
                    const gridDist = Number(globalThis.canvas?.scene?.grid?.distance ?? globalThis.canvas?.dimensions?.distance) || 5;
                    const fallbackDurMs = getTokenMovementSetting('fall') ? computeFallDurationMs(fallDist, gridDist) : 0;
                    const effDurMs = plunge ? (Number(plunge.durationMs) || fallbackDurMs) : fallbackDurMs;
                    const impactT = computeFallImpactT(fallDist, gridDist, { landingRoll: Boolean(plunge?.landingRoll) });
                    const impactDelayMs = effDurMs > 0 ? Math.max(0, Math.round(effDurMs * impactT)) : 0;
                    const runLandingVfx = () => {
                        if (!this.parent || this.object?.destroyed)
                            return;
                        this._ssOnlyLandingVfx = true;
                        try {
                            this._onUpdate({}, { dnd5e: { fall: { distance: fallDist } } }, userId);
                        }
                        finally {
                            this._ssOnlyLandingVfx = false;
                        }
                    };
                    if (impactDelayMs > 16) {
                        setTimeout(runLandingVfx, impactDelayMs);
                    }
                    else {
                        runLandingVfx();
                    }
                    return;
                }
                return wrapped.call(this, changed, options, userId);
            }, 'MIXED');
        }
        _registerLibWrapperMethod(dndDocProto, `${dndDocPath}.move`, 'move', async function (wrapped, waypoints, options) {
            const isRidingOpt = options?.RidingMovement === true;
            if (isRidingOpt) {
                this._ssInRidingMove = true;
                if (this.object)
                    this.object._ssInRidingMove = true;
                _markRideableMovement(this);
            }
            let res;
            try {
                res = await wrapped.call(this, waypoints, options);
            }
            finally {
                if (isRidingOpt) {
                    this._ssInRidingMove = false;
                    if (this.object)
                        this.object._ssInRidingMove = false;
                }
            }
            const fallDist = Number(options?.dnd5e?.fall?.distance) || 0;
            if (fallDist > 0 && options?.animate === false) {
                const plunge = this.object?._ssFallPlunge;
                const totalDelayMs = plunge
                    ? Math.max(0, Math.round((Number(plunge.durationMs) || 0) - (Number(plunge.elapsed) || 0)))
                    : 0;
                if (totalDelayMs > 16) {
                    await new Promise((r) => setTimeout(r, totalDelayMs));
                }
            }
            return res;
        }, 'WRAPPER');
        patchedAny = true;
    }
    // 4b) Allow players (not just GMs) to click the native `dnd5e` falling icon (`falling.svg`) on tokens they own
    //     to trigger `this.document.plummet()`, matching native GM interaction (`pointerover` orange tint + click).
    const tokObjProto = globalThis.CONFIG?.Token?.objectClass?.prototype;
    if (tokObjProto &&
        typeof tokObjProto._drawEffect === 'function' &&
        !tokObjProto._ssPlayerFallingPatched) {
        const wrapDrawEffect = async function (wrapped, src, tint, ...rest) {
            const icon = await wrapped.call(this, src, tint, ...rest);
            const user = globalThis.game?.user;
            const dnd5eGlobal = globalThis.dnd5e;
            const fallingImg = globalThis.CONFIG?.statusEffects?.falling?.img;
            if (!icon || !src || !fallingImg || src !== fallingImg)
                return icon;
            if (dnd5eGlobal?.settings?.disableFalling)
                return icon;
            // GMs already receive the native `Token5e#_drawEffect` click handler; only wire non-GM owners here.
            if (user?.isGM)
                return icon;
            const doc = this.document;
            const actor = doc?.actor ?? this.actor;
            const canPlummet = Boolean(doc?.canUserModify?.(user, 'update')) &&
                Boolean(actor?.canUserModify?.(user, 'update'));
            if (!canPlummet)
                return icon;
            icon.eventMode = 'static';
            icon.cursor = 'pointer';
            const baseTint = icon.tint;
            icon.on('pointerdown', (event) => {
                if (event?.button !== undefined && event.button !== 0)
                    return;
                event?.stopPropagation?.();
                if (globalThis.game?.paused && !globalThis.game?.user?.isGM) {
                    globalThis.ui?.notifications?.warn?.('GAME.PausedWarning', { localize: true });
                    return;
                }
                if (this._ssPlummetInFlight)
                    return;
                this._ssPlummetInFlight = true;
                Promise.resolve(this.document?.plummet?.())
                    .catch(() => { })
                    .finally(() => {
                    this._ssPlummetInFlight = false;
                });
            });
            icon.on('pointerover', () => {
                icon.tint = 0xFF9500;
            });
            icon.on('pointerout', () => {
                icon.tint = baseTint;
            });
            return icon;
        };
        if (_registerLibWrapperMethod(tokObjProto, 'CONFIG.Token.objectClass.prototype._drawEffect', '_drawEffect', wrapDrawEffect, 'WRAPPER')) {
            tokObjProto._ssPlayerFallingPatched = true;
            patchedAny = true;
        }
    }
    // 5) Wrap `TokenLayer.prototype.moveMany` and `TokenLayer.prototype._prepareKeyboardMovementUpdates`
    const layerProto = globalThis.foundry?.canvas?.layers?.TokenLayer?.prototype;
    if (layerProto && typeof layerProto.moveMany === 'function' && !_patchedPrototypes.has(layerProto)) {
        const wrapMoveMany = function (wrapped, ...args) {
            _lastWasdDispatchMs = nowWallMs();
            return wrapped.apply(this, args);
        };
        const wrapPrepKbMove = function (wrapped, objects, dx, dy, dz, ...rest) {
            const restores = [];
            if (Array.isArray(objects) && !globalThis.canvas?.grid?.isGridless && (dx || dy)) {
                for (const obj of objects) {
                    const doc = obj?.document;
                    const src = doc?._source;
                    if (!doc || !src || typeof doc.getSnappedPosition !== 'function')
                        continue;
                    const snapped = doc.getSnappedPosition({
                        x: src.x,
                        y: src.y,
                        elevation: src.elevation,
                        width: src.width,
                        height: src.height,
                        shape: src.shape
                    });
                    if (snapped && Number.isFinite(snapped.x) && Number.isFinite(snapped.y)) {
                        const gridSz = globalThis.canvas?.dimensions?.size ?? globalThis.canvas?.grid?.size ?? 100;
                        // Temporarily snap `doc._source` only during synchronous `_getShiftedPosition` so WASD steps straight
                        // into the neighbor cell, then immediately restore `doc._source` so `#preUpdateMovement` preserves
                        // the true movement origin and region boundary crossings.
                        if ((src.x !== snapped.x || src.y !== snapped.y) &&
                            Math.abs(src.x - snapped.x) < gridSz * 0.45 &&
                            Math.abs(src.y - snapped.y) < gridSz * 0.45) {
                            restores.push({ src, x: src.x, y: src.y });
                            src.x = snapped.x;
                            src.y = snapped.y;
                        }
                    }
                }
            }
            let result;
            try {
                result = wrapped.call(this, objects, dx, dy, dz, ...rest);
            }
            finally {
                for (let i = 0; i < restores.length; i++) {
                    const r = restores[i];
                    r.src.x = r.x;
                    r.src.y = r.y;
                }
            }
            // Keyboard descend (`Q`, `dz < 0`): land on intermediate solid supporting surfaces between current elevation
            // and the next grid step (matching `dnd5e` falling / `resolveSupportingSurface`), while skipping low 1 ft
            // decorative tiles above the level floor so tokens do not snag on small floor clutter.
            // Keyboard ascend (`E`, `dz > 0`) always keeps pure grid stepping.
            if (dz < 0 && Array.isArray(objects) && Array.isArray(result)) {
                const movementMap = result[1]?.movement;
                if (movementMap && typeof movementMap === 'object') {
                    for (let i = 0; i < objects.length; i++) {
                        const obj = objects[i];
                        const doc = obj?.document;
                        const wp = doc ? movementMap[obj.id]?.waypoints?.[0] : null;
                        if (!doc || !wp || !Number.isFinite(Number(wp.elevation)))
                            continue;
                        const curElev = _readTokenRawElevation(obj);
                        const targetElev = Number(wp.elevation);
                        if (!Number.isFinite(curElev) || !(targetElev < curElev - 0.05))
                            continue;
                        const baseSrc = doc._source ?? doc;
                        const curLevel = wp.level ?? baseSrc.level ?? doc.level ?? null;
                        const scene = doc.parent ?? globalThis.canvas?.scene ?? null;
                        const surf = resolveSupportingSurface(obj, {
                            x: wp.x,
                            y: wp.y,
                            elevation: curElev - 0.06,
                            level: curLevel
                        });
                        if (!surf || !Number.isFinite(Number(surf.elevation)))
                            continue;
                        let landElev = Number(surf.elevation);
                        if (!(landElev > targetElev + 0.05 && landElev < curElev - 0.05))
                            continue;
                        const refLevel = surf.level ?? (curLevel ? scene?.levels?.get?.(curLevel) : null);
                        const rawFloor = refLevel?.elevation?.base ?? refLevel?.elevation?.bottom;
                        const floorElev = Number.isFinite(Number(rawFloor)) ? Number(rawFloor) : 0;
                        // Skip low decorative clutter tiles (~1 ft / ~0.3 m) above the level floor unless explicitly marked walkable/solid
                        const clutterMaxElev = 1.05 * ((Number(scene?.grid?.distance) || 5) / 5);
                        if (surf.sourceType === 'tile' && landElev > floorElev + 0.01 && landElev <= floorElev + clutterMaxElev) {
                            const tileDoc = surf.sourceId ? scene?.tiles?.get?.(surf.sourceId) : null;
                            const explicitSolid = tileDoc?.flags?.showstopper?.walkable === true ||
                                tileDoc?.flags?.showstopper?.surfaceMode === 'solid';
                            if (!explicitSolid) {
                                if (floorElev > targetElev + 0.05 && floorElev < curElev - 0.05) {
                                    landElev = floorElev;
                                }
                                else {
                                    continue;
                                }
                            }
                        }
                        wp.elevation = landElev;
                        if (surf.level?.id && surf.level.id !== curLevel && scene?.levels?.has?.(surf.level.id)) {
                            wp.level = surf.level.id;
                        }
                        if (globalThis.canvas?.grid?.isGridless) {
                            wp.snapped = false;
                        }
                        else if (typeof doc.getSnappedPosition === 'function') {
                            const snapped = doc.getSnappedPosition(wp);
                            wp.snapped =
                                wp.x === Math.round(snapped.x) &&
                                    wp.y === Math.round(snapped.y) &&
                                    (typeof wp.elevation.almostEqual === 'function'
                                        ? wp.elevation.almostEqual(snapped.elevation)
                                        : Math.abs(wp.elevation - snapped.elevation) < 1e-8);
                        }
                    }
                }
            }
            return result;
        };
        if (_registerLibWrapperMethod(layerProto, 'foundry.canvas.layers.TokenLayer.prototype.moveMany', 'moveMany', wrapMoveMany, 'WRAPPER')) {
            _patchedPrototypes.add(layerProto);
            _registerLibWrapperMethod(layerProto, 'foundry.canvas.layers.TokenLayer.prototype._prepareKeyboardMovementUpdates', '_prepareKeyboardMovementUpdates', wrapPrepKbMove, 'WRAPPER');
            patchedAny = true;
        }
    }
    // 6) Wrap `PrimaryCanvasGroup.prototype.renderAdvanced` & `render` to batch consecutive DoF-blurred children
    //    into 1-3 shared layer passes instead of running a separate full-screen BlurFilter per tile/door.
    const primaryGroupProto = globalThis.foundry?.canvas?.groups?.PrimaryCanvasGroup?.prototype;
    if (primaryGroupProto && typeof primaryGroupProto.renderAdvanced === 'function' && !_patchedPrototypes.has(primaryGroupProto)) {
        const ok = _registerLibWrapperMethod(primaryGroupProto, 'foundry.canvas.groups.PrimaryCanvasGroup.prototype.renderAdvanced', 'renderAdvanced', function (wrapped, renderer) {
            const activePrimary = globalThis.canvas?.primary;
            if (this !== activePrimary || !hasActiveDofObjects() || this.cullable) {
                return wrapped.call(this, renderer);
            }
            const filters = this.filters;
            const mask = this._mask;
            if (filters) {
                this._enabledFilters || (this._enabledFilters = []);
                this._enabledFilters.length = 0;
                for (let h = 0; h < filters.length; h++) {
                    if (filters[h]?.enabled)
                        this._enabledFilters.push(filters[h]);
                }
            }
            const maskNone = globalThis.PIXI?.MASK_TYPES?.NONE ?? 0;
            const hasEnabledFilters = Boolean(filters && this._enabledFilters?.length);
            const hasActiveMask = Boolean(mask && (!mask.isMaskData || (mask.enabled && (mask.autoDetect || mask.type !== maskNone))));
            const needFlush = hasEnabledFilters || hasActiveMask;
            if (needFlush)
                renderer.batch.flush();
            if (hasEnabledFilters)
                renderer.filter.push(this, this._enabledFilters);
            if (hasActiveMask)
                renderer.mask.push(this, mask);
            this._render(renderer);
            _renderPrimaryChildrenWithGroupedDof(this, renderer);
            if (needFlush)
                renderer.batch.flush();
            if (hasActiveMask)
                renderer.mask.pop(this);
            if (hasEnabledFilters)
                renderer.filter.pop();
        }, 'MIXED');
        if (ok) {
            _patchedPrototypes.add(primaryGroupProto);
            primaryGroupProto._ssGroupedDofPatched = true;
            _registerLibWrapperMethod(primaryGroupProto, 'foundry.canvas.groups.PrimaryCanvasGroup.prototype.render', 'render', function (wrapped, renderer) {
                const activePrimary = globalThis.canvas?.primary;
                if (this === activePrimary &&
                    hasActiveDofObjects() &&
                    !this.cullable &&
                    this.visible &&
                    this.worldAlpha > 0 &&
                    this.renderable &&
                    !this._mask &&
                    !(this.filters && this.filters.length)) {
                    return this.renderAdvanced(renderer);
                }
                return wrapped.call(this, renderer);
            }, 'MIXED');
            patchedAny = true;
        }
    }
    // 7) Cap `dnd5e.landingDust` VFXEffect particle count to prevent 2,500–10,000 synchronous particle freeze at impact
    const vfxProto = globalThis.foundry?.canvas?.vfx?.VFXEffect?.prototype;
    if (vfxProto && typeof vfxProto.play === 'function' && !_patchedPrototypes.has(vfxProto)) {
        const ok = _registerLibWrapperMethod(vfxProto, 'foundry.canvas.vfx.VFXEffect.prototype.play', 'play', function (wrapped, ...vfxArgs) {
            try {
                const dustCount = Number(this?.components?.dust?.count) || 0;
                if (this?.name === 'dnd5e.landingDust' && dustCount > 220 && typeof this.updateSource === 'function') {
                    const cappedCount = Math.min(220, Math.max(90, Math.round(dustCount * 0.05)));
                    this.updateSource({
                        'components.dust.count': cappedCount,
                        'components.dust.scale': { min: 0.14, max: 0.24 }
                    });
                }
            }
            catch { /* ignore */ }
            return wrapped.apply(this, vfxArgs);
        }, 'WRAPPER');
        if (ok) {
            _patchedPrototypes.add(vfxProto);
            patchedAny = true;
        }
    }
    return patchedAny;
}
function _resolveTokensForSyncTarget(target) {
    if (!target)
        return [];
    const directTokenObj = target.object
        ?? target.token?.object
        ?? (target.documentName === 'ActorDelta' ? target.parent?.object : null)
        ?? (target.mesh ? target : null);
    if (directTokenObj && !directTokenObj.destroyed) {
        return [directTokenObj];
    }
    const placeables = globalThis.canvas?.tokens?.placeables;
    if (!Array.isArray(placeables))
        return [];
    const targetActor = target.actor ?? (target.documentName === 'Actor' ? target : target.parent);
    if (!targetActor)
        return [];
    const targetActorId = targetActor.id;
    const matched = [];
    for (const tok of placeables) {
        if (!tok || tok.destroyed)
            continue;
        const doc = tok.document;
        // Skip non-matching unlinked tokens without materializing their lazy `ActorDelta`
        if (doc?.isLazyDelta) {
            if (targetActorId && doc.actorId === targetActorId)
                matched.push(tok);
            continue;
        }
        if (tok.actor === targetActor || (targetActorId && tok.actor?.id === targetActorId)) {
            matched.push(tok);
        }
    }
    return matched;
}
function _syncActorOrTokenFallingState(target) {
    try {
        for (const tok of _resolveTokensForSyncTarget(target)) {
            syncTokenFlyHover(tok);
        }
    }
    catch { /* ignore */ }
}
const _pendingStatusSyncTokens = new Set();
let _statusSyncMicrotaskScheduled = false;
function _deferStatusEffectSync(token) {
    if (!token || token.destroyed)
        return;
    _pendingStatusSyncTokens.add(token);
    if (_statusSyncMicrotaskScheduled)
        return;
    _statusSyncMicrotaskScheduled = true;
    const flush = () => {
        _statusSyncMicrotaskScheduled = false;
        const batch = Array.from(_pendingStatusSyncTokens);
        _pendingStatusSyncTokens.clear();
        for (const tok of batch) {
            if (tok && !tok.destroyed) {
                try {
                    syncTokenFlyHover(tok);
                }
                catch { /* ignore */ }
            }
        }
    };
    if (typeof queueMicrotask === 'function')
        queueMicrotask(flush);
    else
        Promise.resolve().then(flush);
}
/**
 * Re-evaluate `falling` when a token toggles its movement action in place (`fly` ↔ ground action):
 *  - selecting `fly` / `hover` mid-air catches a falling creature (status removed, unless `prone` without hover or `incapacitated`);
 *  - dropping back to a ground action over open air without a sheet fly speed starts the fall (status applied via `_isFalling`).
 * Every client anticipates the new state right away (`token._ssFallAnticipate`) so `Idle Hover` and the `Falling` loop
 * cross-fade in real time instead of waiting for the ActiveEffect round-trip; only the designated user writes the status.
 */
function _onTokenMovementActionChanged(token) {
    try {
        const doc = token?.document;
        if (!doc || token.destroyed || token.isPreview || doc.hidden)
            return;
        if (isTokenExcludedFromHover(token)) {
            _clearExcludedTokenHoverState(token);
            return;
        }
        if (globalThis.dnd5e?.settings?.disableFalling)
            return;
        if (token._ssFallPlunge || token._ssAirJump)
            return;
        const actor = _getTokenActorSafe(token) ?? token.actor ?? doc.actor;
        if (!actor || typeof actor.toggleStatusEffect !== 'function')
            return;
        const statuses = actor.statuses;
        const hasFall = Boolean(statuses?.has?.('falling'));
        const act = String(doc.movementAction ?? doc._source?.movementAction ?? '').trim();
        const canHover = Boolean(actor.system?.attributes?.movement?.hover);
        const canFlyByAction = isFlyActionName(act) && (!statuses?.has?.('prone') || canHover) && !statuses?.has?.('incapacitated');
        let shouldFall = hasFall;
        if (hasFall && canFlyByAction) {
            shouldFall = false;
        }
        else if (!hasFall && !canFlyByAction && typeof doc._isFalling === 'function' && !isTokenInLevelChangeRegion(token)) {
            shouldFall = Boolean(doc._isFalling());
        }
        if (shouldFall === hasFall)
            return;
        const now = nowWallMs();
        token._ssFallAnticipate = { falling: shouldFall, until: now + FALL_ANTICIPATION_MS };
        _hoveringTokens.add(token);
        _ensureHoverTicker();
        const g = globalThis.game;
        const canUpdate = Boolean(g?.user?.isActiveGM
            || (typeof g?.user?.isDesignated === 'function'
                ? g.user.isDesignated((u) => u.active && actor.canUserModify?.(u, 'update'))
                : g?.user?.isGM));
        if (canUpdate) {
            Promise.resolve(actor.toggleStatusEffect('falling', { active: shouldFall })).catch(() => { });
        }
    }
    catch { /* ignore */ }
}
let _pendingSupportReevalTimer = null;
let _pendingMovedTokenId = undefined;
/* --------------------- Foundry Lifecycle & Document Hooks --------------------- */
/**
 * Re-evaluate solid support beneath all elevated tokens (`elevation > 0`) whenever a tile or another token
 * moves, resizes, hides, or is deleted from underneath them.
 */
function _scheduleSupportReeval(movedTokenId) {
    if (movedTokenId == null) {
        invalidateSupportingSurfaces();
    }
    if (movedTokenId !== undefined) {
        // When triggered by a tile/region (`null`), re-check every token; when triggered by a token, skip only that token itself
        _pendingMovedTokenId = _pendingMovedTokenId === null ? null : (movedTokenId ?? null);
    }
    else {
        _pendingMovedTokenId = null;
    }
    if (_pendingSupportReevalTimer !== null)
        return;
    _pendingSupportReevalTimer = setTimeout(() => {
        const skipId = _pendingMovedTokenId;
        _pendingSupportReevalTimer = null;
        _pendingMovedTokenId = undefined;
        try {
            const placeables = globalThis.canvas?.tokens?.placeables;
            if (!Array.isArray(placeables))
                return;
            const g = globalThis.game;
            const disableFalling = Boolean(globalThis.dnd5e?.settings?.disableFalling);
            const sceneLevels = globalThis.canvas?.scene?.levels;
            const defaultBottom = Number(globalThis.canvas?.level?.elevation?.bottom ?? 0) || 0;
            for (const tok of placeables) {
                if (!tok || tok.destroyed || tok.isPreview)
                    continue;
                if (isTokenExcludedFromHover(tok)) {
                    _clearExcludedTokenHoverState(tok);
                    continue;
                }
                const doc = tok.document;
                const actor = _getTokenActorSafe(tok);
                const elev = Number(doc?.elevation ?? 0);
                const levelBottom = Number((doc?.level && sceneLevels?.get?.(doc.level)?.elevation?.bottom) ?? defaultBottom) || 0;
                const hasFall = Boolean(actor?.statuses?.has?.('falling'));
                // Fast-path: skip grounded idle tokens on floor elevation so large scenes with 100+ NPCs never stall on O(N²) support scans
                if (elev <= levelBottom &&
                    !hasFall &&
                    !tok._ssWasFalling &&
                    !tok._ssAirJump &&
                    !tok._ssFallPlunge &&
                    !tok._ssHoverBlend &&
                    !tok._ssHoverTarget &&
                    !tok._ssPerspState &&
                    !isRideableRider(tok) &&
                    !(Number(tok._ssLastElevation) > levelBottom) &&
                    doc?.movementAction !== 'fly' &&
                    doc?.movementAction !== 'hover') {
                    continue;
                }
                const activeActor = actor ?? (tok.actor ?? doc?.actor);
                if (doc &&
                    activeActor &&
                    !disableFalling &&
                    (!skipId || doc.id !== skipId || (!tok._animation && !tok.movementAnimationPromise)) &&
                    !tok._ssActiveMoveAnim &&
                    !tok._ssAirJump &&
                    !tok._ssFallPlunge &&
                    typeof doc._isFalling === 'function') {
                    const canUpdate = Boolean(g?.user?.isActiveGM
                        || (typeof g?.user?.isDesignated === 'function'
                            ? g.user.isDesignated((u) => u.active && activeActor.canUserModify?.(u, 'update'))
                            : g?.user?.isGM));
                    if (canUpdate) {
                        const shouldFall = !isTokenInLevelChangeRegion(tok) && Boolean(doc._isFalling());
                        const curHasFall = Boolean(activeActor.statuses?.has?.('falling'));
                        if (shouldFall !== curHasFall) {
                            activeActor.toggleStatusEffect?.('falling', { active: shouldFall });
                        }
                    }
                }
                if (!tok._ssActiveMoveAnim && !tok._ssFallPlunge && !tok._ssAirJump) {
                    syncTokenFlyHover(tok);
                }
            }
        }
        catch { /* ignore */ }
    }, 35);
}
/** Reconcile live tokens, DoF blur, and altitude camera zoom after any setting changes. */
export function refreshTokenMovementSettings() {
    if (_settingsRegistered)
        _syncSettingsCache();
    const cfg = getTokenMovementSettings();
    if (!cfg.vertical || !cfg.verticalBlur) {
        _clearAllDofFilters();
    }
    if (!cfg.vertical) {
        _elevAnimatingTokens.clear();
        for (const tok of Array.from(_perspectiveTokens)) {
            _clearStationaryPerspectiveForToken(tok);
        }
    }
    const placeables = globalThis.canvas?.tokens?.placeables;
    if (Array.isArray(placeables)) {
        for (const tok of placeables) {
            if (!tok || tok.destroyed || tok.isPreview)
                continue;
            if (!cfg.jump && tok._ssAirJump) {
                tok._ssAirJump = null;
                clearJumpStateForToken(tok);
            }
            if (!cfg.fall && (tok._ssFallPlunge || tok._ssWasFalling)) {
                tok._ssFallPlunge = null;
                tok._ssWasFalling = false;
                clearJumpStateForToken(tok);
            }
            if (!cfg.fly && !tok._ssActiveMoveAnim && (_hoveringTokens.has(tok) || (tok._ssHoverBlend ?? 0) > 0) && !isTokenFalling(tok) && !isTokenInSwimMode(tok)) {
                clearJumpStateForToken(tok);
                _hoveringTokens.delete(tok);
            }
            if (!cfg.swim && !tok._ssActiveMoveAnim && ((tok._ssSwimBlend ?? 0) > 0 || (tok._ssSwimTarget ?? 0) > 0)) {
                clearJumpStateForToken(tok);
                _hoveringTokens.delete(tok);
            }
            syncTokenFlyHover(tok);
        }
    }
    syncElevationPerspective({ immediate: true });
}
const _appApi = globalThis.foundry?.applications?.api;
const _BaseSettingsApp = (_appApi && typeof _appApi.HandlebarsApplicationMixin === 'function' && _appApi.ApplicationV2)
    ? _appApi.HandlebarsApplicationMixin(_appApi.ApplicationV2)
    : class {
    };
/** Client-scoped settings dialog for token movement animations and vertical display options. */
class TokenMovementSettingsApp extends _BaseSettingsApp {
    static DEFAULT_OPTIONS = {
        id: 'ss-token-movement-settings',
        classes: ['showstopper-app', 'effect-settings-dialog'],
        tag: 'form',
        form: {
            handler: TokenMovementSettingsApp._onSubmitForm,
            closeOnSubmit: true
        },
        window: {
            title: `${MODULE_ID}.tokenMovement.ConfigTitle`,
            icon: 'fas fa-person-running'
        },
        position: {
            width: 460
        }
    };
    static PARTS = {
        form: {
            template: `modules/${MODULE_ID}/templates/token-movement-config.hbs`
        }
    };
    async _prepareContext() {
        return getTokenMovementSettings();
    }
    _onRender(context, options) {
        super._onRender?.(context, options);
        const root = this.element;
        const syncGroup = (parentName, selector) => {
            const parentBox = root?.querySelector?.(`input[name="${parentName}"]`);
            if (!parentBox)
                return;
            const sync = () => {
                const enabled = Boolean(parentBox.checked);
                const subRows = root.querySelectorAll?.(selector);
                if (!subRows)
                    return;
                for (let i = 0; i < subRows.length; i++) {
                    subRows[i]?.classList?.toggle?.('is-sub-disabled', !enabled);
                }
            };
            sync();
            parentBox.addEventListener?.('change', sync);
        };
        syncGroup('vertical', '[data-vertical-sub="true"]');
    }
    static async _onSubmitForm(_event, form, formData) {
        const raw = formData?.object ?? {};
        const keys = [
            'walk', 'crawl', 'swim', 'climb', 'burrow', 'jump', 'fly', 'fall',
            'vertical', 'verticalBlur', 'verticalCameraZoom'
        ];
        const gSettings = globalThis.game?.settings;
        for (const k of keys) {
            const domInput = form?.querySelector?.(`input[name="${k}"]`);
            const nextVal = domInput && typeof domInput.checked === 'boolean'
                ? Boolean(domInput.checked)
                : Boolean(raw[k]);
            await gSettings?.set?.(MODULE_ID, `${SETTING_NS}.${k}`, nextVal);
        }
        refreshTokenMovementSettings();
    }
}
if (typeof Hooks !== 'undefined') {
    Hooks.once('init', () => {
        const gSettings = globalThis.game?.settings;
        if (typeof gSettings?.register === 'function') {
            for (const k of TOKEN_MOVEMENT_SETTING_KEYS) {
                gSettings.register(MODULE_ID, `${SETTING_NS}.${k}`, {
                    scope: 'client',
                    config: false,
                    type: Boolean,
                    default: TOKEN_MOVEMENT_DEFAULTS[k],
                    onChange: (val) => {
                        _settingsCache[k] = Boolean(val);
                        refreshTokenMovementSettings();
                    }
                });
            }
            _syncSettingsCache();
            _settingsRegistered = true;
        }
        if (typeof gSettings?.registerMenu === 'function') {
            gSettings.registerMenu(MODULE_ID, `${SETTING_NS}.menu`, {
                name: `${MODULE_ID}.tokenMovement.MenuName`,
                label: `${MODULE_ID}.tokenMovement.MenuLabel`,
                hint: `${MODULE_ID}.tokenMovement.MenuHint`,
                icon: 'fas fa-person-running',
                type: TokenMovementSettingsApp,
                restricted: false
            });
        }
        installJumpAnimationPatch();
        const apiPayload = {
            isJumpActionName,
            isFlyActionName,
            isFallActionName,
            isBurrowActionName,
            isSwimActionName,
            isCrawlActionName,
            isWalkActionName,
            isClimbActionName,
            isTokenInLevelChangeRegion,
            getViewedLevelBaseElevation,
            getSceneMinLevelElevation,
            getActorSheetFlySpeedFt,
            hasActorSheetFlySpeed,
            getTokenVerticalHeightFt,
            resolveSupportingSurface,
            getTokenSupportElevation,
            invalidateSupportingSurfaces,
            isTokenFalling,
            isTokenProne,
            isTokenInFlyMode,
            isTokenInSwimMode,
            isFallAnimationSegment,
            isJumpAnimationSegment,
            isFlyAnimationSegment,
            isBurrowAnimationSegment,
            isSwimAnimationSegment,
            isClimbAnimationSegment,
            isCrawlAnimationSegment,
            isWalkAnimationSegment,
            isMoveKeyHeld,
            getActiveMoveDirectionVector,
            isKeyboardMovement,
            isTokenInActiveCombat,
            isRideableRider,
            isRideableGrappled,
            isRideableFamiliar,
            isRideableRidden,
            getRideableMountDoc,
            getRideableMountObject,
            getRideableRootMountObject,
            getRideableRiderObjects,
            isCarriedByRideableMount,
            getTokenStandingOnTokenInfo,
            getActorSheetMovementCells,
            resolveTokenSpeedFactor,
            computeTokenAnimationSpeed,
            computeJumpDurationMs,
            computeFlyDurationMs,
            computeBurrowDurationMs,
            computeSwimDurationMs,
            computeClimbDurationMs,
            computeCrawlDurationMs,
            computeWalkDurationMs,
            computeFallDurationMs,
            computeAirJumpDurationMs,
            computeJumpFrame,
            computeAirJumpFrame,
            computeFlyFrame,
            computeBurrowFrame,
            computeSwimFrame,
            computeIdleSwimFrame,
            computeClimbFrame,
            computeCrawlFrame,
            computeWalkFrame,
            computeIdleHoverFrame,
            computeFallingLoopFrame,
            computeFallPlungeFrame,
            computeElevationPerspective,
            computeMaxVisibleAirborneScale,
            computeAirborneCameraTarget,
            ensureAirborneTokenVisible,
            getTokenVisualBounds,
            getObserverElevation,
            getTargetObserverElevation,
            setObserverElevation,
            syncElevationPerspective,
            syncTokenFlyHover,
            getTokenMovementSetting,
            getTokenMovementSettings,
            refreshTokenMovementSettings,
            clearJumpStateForToken,
            clearAllJumpAnimations
        };
        registerAPI('tokenMovement', apiPayload);
        registerAPI('jumpAnimation', apiPayload);
    });
    Hooks.once('setup', () => {
        installJumpAnimationPatch();
    });
    Hooks.once('ready', () => {
        installJumpAnimationPatch();
        _patchCoreMoveKeybindings();
        try {
            registerRawHandler('tm-roll', (payload, senderId) => {
                if (!payload || typeof payload !== 'object')
                    return;
                const sender = senderId ? globalThis.game?.users?.get?.(senderId) : null;
                if (!sender)
                    return;
                const sc = globalThis.canvas?.scene;
                if (!sc || (payload.sceneId && payload.sceneId !== sc.id))
                    return;
                const tok = globalThis.canvas?.tokens?.get?.(payload.tokenId);
                if (!tok || tok.destroyed)
                    return;
                if (!sender.isGM && !tok.document?.testUserPermission?.(sender, 'OWNER'))
                    return;
                const dir = Number(payload.rollDir) < 0 ? -1 : 1;
                const pl = tok._ssFallPlunge;
                if (pl && !pl.landingRoll) {
                    const curDur = Math.max(120, Number(pl.durationMs) || 700);
                    const u = Math.max(0, Math.min(1, (Number(pl.elapsed) || 0) / curDur));
                    if (u < FALL_IMPACT_T + 0.12) {
                        const tFall = Math.min(1, u / FALL_IMPACT_T);
                        const dropSpan = pl.fromElevation - pl.toElevation;
                        pl.landingRoll = true;
                        pl.rollDir = dir;
                        const nextDur = computeFallDurationMs(dropSpan, pl.gridDistance, undefined, { landingRoll: true });
                        const nextImpactT = computeFallImpactT(dropSpan, pl.gridDistance, { landingRoll: true });
                        pl.durationMs = nextDur;
                        pl.elapsed = tFall * nextImpactT * nextDur;
                    }
                }
                else {
                    tok._ssRemoteLandingRoll = {
                        rollDir: dir,
                        at: nowWallMs()
                    };
                }
            });
        }
        catch { /* ignore */ }
    });
    Hooks.on('canvasReady', () => {
        invalidateSupportingSurfaces();
        invalidateLevelElevationCache();
        _invalidateRideableCache();
        _mountedDependentsBySupportId.clear();
        _moveKeyDirCache.clear();
        installJumpAnimationPatch();
        _patchCoreMoveKeybindings();
        _getSoftShadowTexture();
        _lastViewedLevelId = globalThis.canvas?.level?.id ?? null;
        _lastViewedLevelBase = getViewedLevelBaseElevation();
        _targetObserverElevation = getTargetObserverElevation();
        _currentObserverElevation = _targetObserverElevation;
        const placeables = globalThis.canvas?.tokens?.placeables;
        if (Array.isArray(placeables)) {
            for (const tok of placeables)
                syncTokenFlyHover(tok);
        }
        syncElevationPerspective({ immediate: true });
    });
    Hooks.on('drawToken', (token) => {
        if (token && !token.isPreview && token.mesh && !token.mesh.destroyed) {
            if (!token._ssJumpState && !token._ssPerspState) {
                token._ssBaseScaleX = token.mesh.scale?.x ?? 1;
                token._ssBaseScaleY = token.mesh.scale?.y ?? 1;
            }
            else {
                const base = _resolveBaseScale(token);
                if (token._ssJumpState) {
                    token._ssJumpState.baseScaleX = base.x;
                    token._ssJumpState.baseScaleY = base.y;
                }
                if (token._ssPerspState) {
                    token._ssPerspState.baseScaleX = base.x;
                    token._ssPerspState.baseScaleY = base.y;
                }
            }
        }
        syncTokenFlyHover(token);
    });
    let _controlTokenSyncQueued = false;
    let _lastControlledToken = null;
    Hooks.on('controlToken', (token, controlled) => {
        if (controlled && token && !token.destroyed) {
            _primaryObserverToken = token;
            _lastControlledToken = token;
        }
        else {
            if (_primaryObserverToken === token && !controlled) {
                _primaryObserverToken = null;
            }
            if (_lastControlledToken === token && !controlled) {
                _lastControlledToken = null;
            }
            if (_airborneCameraTarget && _airborneCameraTarget.token === token) {
                _airborneCameraTarget = null;
            }
        }
        if (_controlTokenSyncQueued)
            return;
        _controlTokenSyncQueued = true;
        const flush = () => {
            _controlTokenSyncQueued = false;
            const controlledList = globalThis.canvas?.tokens?.controlled;
            if (Array.isArray(controlledList) && controlledList.length === 1) {
                const only = controlledList[0];
                if (only && !only.destroyed) {
                    _primaryObserverToken = only;
                    _scheduleAirborneTokenVisibility(only);
                }
            }
            else if (!controlledList && _lastControlledToken && !_lastControlledToken.destroyed) {
                _scheduleAirborneTokenVisibility(_lastControlledToken);
            }
            syncElevationPerspective();
        };
        if (typeof queueMicrotask === 'function')
            queueMicrotask(flush);
        else
            Promise.resolve().then(flush);
    });
    Hooks.on('createToken', () => {
        _invalidateRideableCache();
        _scheduleSupportReeval(null);
    });
    Hooks.on('preUpdateToken', (doc, changed, options) => {
        if (options?.RidingMovement === true) {
            _markRideableMovement(doc);
        }
        if (changed?.flags?.[RIDEABLE_MODULE_ID] !== undefined) {
            _invalidateRideableCache();
        }
    });
    Hooks.on('updateToken', (doc, changed, options) => {
        const rideableChanged = Boolean(changed?.flags?.[RIDEABLE_MODULE_ID] !== undefined);
        const sortChanged = Boolean(changed && ('sort' in changed));
        if (options?.RidingMovement === true) {
            _markRideableMovement(doc);
        }
        if (rideableChanged) {
            _invalidateRideableCache();
            invalidateSupportingSurfaces();
        }
        const geomChanged = Boolean(changed && ('x' in changed || 'y' in changed || 'elevation' in changed || 'level' in changed || 'width' in changed || 'height' in changed || 'hidden' in changed || 'rotation' in changed));
        const token = doc?.object;
        if (geomChanged) {
            if (token && typeof token === 'object')
                token._ssSupportCache = null;
            const baseElev = getViewedLevelBaseElevation();
            const depSet = _mountedDependentsBySupportId.get(doc?.id);
            const placeables = globalThis.canvas?.tokens?.placeables;
            if (Array.isArray(placeables) && placeables.length > 1) {
                const grid = Number(globalThis.canvas?.grid?.size ?? globalThis.canvas?.dimensions?.size) || 100;
                const docX = Number(doc?._source?.x ?? doc?.x ?? 0);
                const docY = Number(doc?._source?.y ?? doc?.y ?? 0);
                const docW = (Math.abs(Number(doc?._source?.width ?? doc?.width ?? 1)) || 1) * grid;
                const docH = (Math.abs(Number(doc?._source?.height ?? doc?.height ?? 1)) || 1) * grid;
                const pad = grid;
                const minX = docX - pad;
                const maxX = docX + docW + pad;
                const minY = docY - pad;
                const maxY = docY + docH + pad;
                const docElev = Number(doc?.elevation) || 0;
                for (let i = 0; i < placeables.length; i++) {
                    const p = placeables[i];
                    if (!p || p === token || p.destroyed || !p._ssSupportCache)
                        continue;
                    const pId = p.document?.id ?? p.id;
                    if ((depSet && pId && depSet.has(pId)) ||
                        (p._ssSupportCache.sourceType === 'token' && p._ssSupportCache.sourceId === doc?.id)) {
                        p._ssSupportCache = null;
                        continue;
                    }
                    const pElev = Number(p.document?.elevation) || 0;
                    if (Math.abs(pElev - baseElev) <= 0.05 || pElev < docElev - 0.05)
                        continue;
                    const px = Number(p.document?._source?.x ?? p.document?.x ?? p.x ?? 0);
                    const py = Number(p.document?._source?.y ?? p.document?.y ?? p.y ?? 0);
                    const pw = (Math.abs(Number(p.document?._source?.width ?? p.document?.width ?? 1)) || 1) * grid;
                    const ph = (Math.abs(Number(p.document?._source?.height ?? p.document?.height ?? 1)) || 1) * grid;
                    if (px + pw >= minX && px <= maxX && py + ph >= minY && py <= maxY) {
                        p._ssSupportCache = null;
                    }
                }
            }
        }
        if (token?.controlled) {
            const now = nowWallMs();
            if (changed && 'level' in changed) {
                _rawHeldMoveCodes.clear();
                globalThis.game?.keyboard?.moveKeys?.clear?.();
                _stopWasdRepeatPump();
                token._ssRegionTransitionUntil = Math.max(Number(token._ssRegionTransitionUntil) || 0, now + 250);
            }
            else {
                const priorIds = options?._priorRegions?.[doc?.id];
                const mov = options?._movement?.[doc?.id];
                const waypoints = mov?.passed?.waypoints;
                const lastAction = waypoints?.at?.(-1)?.action;
                if (Array.isArray(priorIds) && Array.isArray(waypoints) && waypoints.length > 0 && lastAction !== 'displace' && doc?.regions) {
                    let enteredTransitionRegion = false;
                    for (const reg of doc.regions) {
                        if (reg?.id && !priorIds.includes(reg.id) && _hasActiveRegionFloorTransition(reg)) {
                            enteredTransitionRegion = true;
                            break;
                        }
                    }
                    if (enteredTransitionRegion) {
                        const grid = globalThis.canvas?.dimensions?.size ?? globalThis.canvas?.grid?.size ?? 100;
                        const fallbackStepDur = isTokenInFlyMode(token)
                            ? computeFlyDurationMs(grid, grid, undefined, { token, keyboard: true })
                            : (isBurrowActionName(lastAction ?? doc?.movementAction)
                                ? computeBurrowDurationMs(grid, grid, undefined, { token, keyboard: true })
                                : ((isSwimActionName(lastAction ?? doc?.movementAction) || _hasSwimmingStatus(token))
                                    ? computeSwimDurationMs(grid, grid, undefined, { token, keyboard: true })
                                    : (isClimbActionName(lastAction ?? doc?.movementAction)
                                        ? computeClimbDurationMs(grid, grid, undefined, { token, keyboard: true })
                                        : ((isCrawlActionName(lastAction ?? doc?.movementAction) || isTokenProne(token))
                                            ? computeCrawlDurationMs(grid, grid, undefined, { token, keyboard: true })
                                            : computeWalkDurationMs(grid, grid, undefined, { token, keyboard: true })))));
                        const animDur = Math.max(Number(mov?.animation?.duration) || 0, fallbackStepDur, 240);
                        token._ssRegionTransitionUntil = Math.max(Number(token._ssRegionTransitionUntil) || 0, now + animDur + 320);
                        _stopWasdRepeatPump();
                    }
                }
            }
        }
        if (token && changed && ('movementAction' in changed))
            _onTokenMovementActionChanged(token);
        if (token)
            syncTokenFlyHover(token, changed, options);
        if (rideableChanged || sortChanged || (changed && ('elevation' in changed || 'level' in changed))) {
            syncElevationPerspective();
            if (token && !token.destroyed && token.controlled && _getActiveObserverToken() === token && changed && ('elevation' in changed || 'level' in changed)) {
                _scheduleAirborneTokenVisibility(token);
            }
        }
        if (geomChanged || rideableChanged) {
            _scheduleSupportReeval(rideableChanged ? null : (doc?.id ?? null));
        }
    });
    Hooks.on('deleteToken', () => {
        _invalidateRideableCache();
        _scheduleSupportReeval(null);
    });
    Hooks.on('createTile', () => {
        _invalidateRideableCache();
        _scheduleSupportReeval(null);
    });
    Hooks.on('updateTile', () => {
        _invalidateRideableCache();
        _scheduleSupportReeval(null);
    });
    Hooks.on('deleteTile', () => {
        _invalidateRideableCache();
        _scheduleSupportReeval(null);
    });
    Hooks.on('drawTile', () => {
        invalidateSupportingSurfaces();
    });
    Hooks.on('createRegion', () => {
        _scheduleSupportReeval(null);
    });
    Hooks.on('updateRegion', () => {
        _scheduleSupportReeval(null);
    });
    Hooks.on('deleteRegion', () => {
        _scheduleSupportReeval(null);
    });
    Hooks.on('createLevel', () => {
        invalidateLevelElevationCache();
        _scheduleSupportReeval(null);
        syncElevationPerspective();
    });
    Hooks.on('updateLevel', () => {
        invalidateLevelElevationCache();
        _scheduleSupportReeval(null);
        syncElevationPerspective();
    });
    Hooks.on('deleteLevel', () => {
        invalidateLevelElevationCache();
        _scheduleSupportReeval(null);
        syncElevationPerspective();
    });
    Hooks.on('applyTokenStatusEffect', (token, statusId, active) => {
        if (!token || token.destroyed)
            return;
        if (statusId === 'falling' && active !== false && !token._ssFallPlunge) {
            token._ssLandedPlungeElev = undefined;
        }
        // During Foundry v14 lazy `ActorDelta` construction (`doc.isLazyDelta === true`), `prepareData()` fires
        // `applyTokenStatusEffect` BEFORE `Object.defineProperty(doc, 'delta', { value })` replaces the lazy getter.
        // Synchronously reading `token.actor` inside this hook would re-enter `new ActorDelta()` infinitely.
        if (token.document?.isLazyDelta) {
            _deferStatusEffectSync(token);
            return;
        }
        syncTokenFlyHover(token);
    });
    Hooks.on('createActiveEffect', (effect) => {
        const isFallingEffect = Boolean(effect?.statuses?.has?.('falling') || effect?._id === 'dnd5efalling0000');
        if (isFallingEffect) {
            for (const tok of _resolveTokensForSyncTarget(effect?.parent)) {
                if (!tok._ssFallPlunge)
                    tok._ssLandedPlungeElev = undefined;
            }
        }
        _syncActorOrTokenFallingState(effect?.parent);
    });
    Hooks.on('deleteActiveEffect', (effect) => {
        _syncActorOrTokenFallingState(effect?.parent);
    });
    Hooks.on('updateActiveEffect', (effect) => {
        _syncActorOrTokenFallingState(effect?.parent);
    });
    Hooks.on('updateActorDelta', (delta) => {
        _syncActorOrTokenFallingState(delta);
    });
    Hooks.on('updateActor', (actor, changed) => {
        if (changed?.system?.attributes?.movement) {
            _syncActorOrTokenFallingState(actor);
        }
    });
    Hooks.on('sightRefresh', () => {
        _syncViewedLevelIfChanged();
    });
    Hooks.on('canvasPan', () => {
        _onCanvasPanPerspective();
    });
    Hooks.on('canvasTearDown', () => {
        invalidateSupportingSurfaces();
        invalidateLevelElevationCache();
        _invalidateRideableCache();
        _mountedDependentsBySupportId.clear();
        if (_pendingSupportReevalTimer) {
            clearTimeout(_pendingSupportReevalTimer);
            _pendingSupportReevalTimer = null;
        }
        _pendingMovedTokenId = undefined;
        _lastViewedLevelId = null;
        _lastViewedLevelBase = 0;
        clearAllJumpAnimations();
    });
}
