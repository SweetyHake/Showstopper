/**
 * Game events → blood stains. Generated ONLY on the GM client:
 * the GM creates records (positions, seeds — pure data), while the socket and
 * scene flag distribute them to other clients where shapes reproduce deterministically.
 *
 * This module is the combat/death COORDINATOR (HP deltas, death pools, hit splats
 * styled by damage type, wall drips, stationary dripping). Subsystems live in
 * their own modules (previously a single 1150-line file where adding a subsystem
 * required edits in four places):
 *   vitals.mjs     — HP/wound reading, bleeding thresholds (SYSTEM_HP_PATHS);
 *   trail.mjs      — footprints, bleeding trail, movement CTRL+Z;
 *   walls.mjs      — wall profile revalidation;
 *   tile-stick.mjs — blood sticking to tiles;
 *   util.mjs       — shared helpers (wallProfile, hexOf, worldTime...).
 *
 * Hit direction comes from midi-qol.isDamaged (workflow.token = attacker), or falls
 * back to the active combat tracker combatant without midi. On midi-qol 12+, the
 * DamageApplied hook is not emitted at all and is kept only as a legacy fallback.
 */
import { STAIN } from './stains.mjs';
import { playBurst, spawnStepPuff } from './particles.mjs';
import { mintSeed } from './rng.mjs';
import { mixHex } from './colors.mjs';
import { surfaceAt, currentLevelId } from './elevation.mjs';
import { pushBloodOp } from './undo.mjs';
import { bloodZoneModeAt } from './zones.mjs';
import { maybeCorpseImprint } from './corpse.mjs';
import { registerRawHandler, emitGM } from '../core/socket-manager.mjs';
import { SYSTEM_HP_PATHS, hpShare, deathFailsPath, hpPaths, prop, num, getHp, getHpMax, bloodEnabled, bloodDisabled, hasBleedStatus, statusBleedOn, isBleeding, isDeadDoc, PRONE_RE, isCrawlingOrDragged, resolveToken, woundDepth, isBloodlessWound, hasBloodyHit, markBloodlessWound, markBloodyHit, clearBloodlessWound, resetBloodlessWounds } from './vitals.mjs';
import { TAU, clamp, hasLazyDeltaOverrides, settingGet, elevOf, tsizeOf, worldTime, hexOf, wallProfile, wallRayHit, isSplashBlockedByWall, WALL_RADIUS_K } from './util.mjs';
import { WallProfiles } from './walls.mjs';
import { TileSticker } from './tile-stick.mjs';
import { TrailEngine, resolveMoveAction } from './trail.mjs';
import { meltSnowAt, blastSnowAt, freezeSnowAt, absorbBloodIntoSnow, stainSnowColorAt, snowLevelAt, SNOW_COLOR } from './snow-bridge.mjs';
import { addTokenBlood, clearTokenBlood, getTokenBlood, computeHitBloodGain } from './bloodied.mjs';
import { isWildCanvasActive, isWildCanvasWaterAt, isElevationAtWaterLevel } from '../integrations/wild-canvas.mjs';
import { computeJumpDurationMs, computeWalkDurationMs, getTokenMovementSetting, JUMP_LAND_T } from '../animations/token-movement.mjs';
const MELT_DAMAGE_RE = /fire|flame|flaming|burn|scorch|blaze|inferno|meteor|lava|magma|radiant|acid|огн|огонь|плам|пыла|палящ|жар|лава|магм|метеор|испепел|излучен|свет|кислот/i;
const BLAST_DAMAGE_RE = /thunder|force|bludgeon|wind|gust|cyclone|whirlwind|tornado|zephyr|гром|звук|силов|дробящ|ветер|ветр|порыв|вихр|смерч|ураган/i;
const COLD_DAMAGE_RE = /cold|frost|ice|freeze|холод|мороз|лед|лёд|стуж/i;
const LIGHTNING_DAMAGE_RE = /lightning|shock|electr|bolt|молни|электр|разряд/i;
const CORRUPT_DAMAGE_RE = /poison|necrotic|venom|blight|decay|яд|некрот|гнил|увяд/i;
const _isSnowReactiveType = (t) => MELT_DAMAGE_RE.test(t) || BLAST_DAMAGE_RE.test(t) || COLD_DAMAGE_RE.test(t) || LIGHTNING_DAMAGE_RE.test(t) || CORRUPT_DAMAGE_RE.test(t);
// backward compatibility: entry.mjs and bloodied.mjs import these from here
export { SYSTEM_HP_PATHS, hpShare };
const HIT_DELAY_MS = 300;
const COLLATERAL_DEDUPE_MS = 1200; // high-water coalescing window for attack animation + HP hit on same pair
const DRIP_TICK_MS = 2000; // periodic emission poll interval (GM)
const BLEED_STAND_MS = 3000; // "standing still" threshold for status bleeding
const WOUND_STAND_MS = 12000; // "standing long enough" threshold for deep wounds
const WOUND_DRIP_EVERY_MS = 20000; // deep-wound drip cadence (legacy semantics)
/**
 * Default comma-separated list of damage types that do NOT cause bleeding:
 * cauterizing, mental, freezing, electrical, toxic, radiant, force, and sonic hits
 * produce no blood stains, token blood coat, or bleeding trails when dealt alone.
 * Mixed hits (e.g. flaming sword: slashing + fire) still bleed because of slashing.
 */
export const DEFAULT_NO_BLOOD_TYPES = 'fire, cold, lightning, poison, psychic, radiant, force, thunder';
const IGNORED_DAMAGE_TYPES = new Set(['healing', 'temphp', 'none', 'midi-none']);
/** Cross-system aliases (PF2e, SWADE, freeform labels) → canonical D&D 5e damage type. */
const DAMAGE_TYPE_ALIASES = {
    mental: 'psychic',
    electricity: 'lightning',
    electric: 'lightning',
    shock: 'lightning',
    sonic: 'thunder',
    sound: 'thunder',
    vitality: 'radiant',
    positive: 'radiant',
    holy: 'radiant',
    spirit: 'radiant',
    frost: 'cold',
    ice: 'cold',
    heat: 'fire',
    flame: 'fire',
    burn: 'fire',
    toxic: 'poison',
    venom: 'poison',
    void: 'necrotic',
    negative: 'necrotic',
    unholy: 'necrotic'
};
let _cachedNoBloodRaw = null;
let _cachedNoBloodSet = new Set();
/** Parse a comma/whitespace-separated list of bloodless damage types into a normalized Set. */
export function parseNoBloodTypes(raw) {
    const out = new Set();
    const str = typeof raw === 'string' ? raw : '';
    for (const part of str.split(/[\s,;]+/)) {
        const low = part.trim().toLowerCase();
        if (!low || IGNORED_DAMAGE_TYPES.has(low))
            continue;
        out.add(low);
        const alias = DAMAGE_TYPE_ALIASES[low];
        if (alias)
            out.add(alias);
    }
    return out;
}
function _getNoBloodTypeSet() {
    const raw = String(settingGet('bloodNoBloodTypes', DEFAULT_NO_BLOOD_TYPES) ?? '');
    if (raw !== _cachedNoBloodRaw) {
        _cachedNoBloodRaw = raw;
        _cachedNoBloodSet = parseNoBloodTypes(raw);
    }
    return _cachedNoBloodSet;
}
/** Normalize raw damage type input (string, array, Set) into unique lowercase type identifiers. */
function _normalizeDamageTypes(input) {
    if (!input)
        return [];
    const rawList = typeof input === 'string'
        ? [input]
        : (Array.isArray(input) || input instanceof Set || typeof input[Symbol.iterator] === 'function'
            ? [...input]
            : []);
    const seen = new Set();
    const out = [];
    for (const item of rawList) {
        if (typeof item !== 'string')
            continue;
        const low = item.trim().toLowerCase();
        if (!low || IGNORED_DAMAGE_TYPES.has(low) || seen.has(low))
            continue;
        seen.add(low);
        out.push(low);
    }
    return out;
}
/** Whether a single damage type is configured as bloodless (respecting cross-system aliases). */
export function isNoBloodDamageType(type, noBloodSet = _getNoBloodTypeSet()) {
    if (!type || typeof type !== 'string' || !noBloodSet.size)
        return false;
    const low = type.trim().toLowerCase();
    if (!low)
        return false;
    if (noBloodSet.has(low))
        return true;
    const canonical = DAMAGE_TYPE_ALIASES[low];
    return Boolean(canonical && noBloodSet.has(canonical));
}
/**
 * Whether a hit carrying `types` should suppress blood entirely:
 *  - Unknown/empty types (e.g. manual HP edit) → false (blood spawns as usual).
 *  - At least one bloody type present (e.g. slashing + fire) → false (blood spawns).
 *  - Every dealt damage type is in the bloodless set (e.g. fire, or fire + radiant) → true.
 */
export function isBloodlessDamage(types, noBloodSet = _getNoBloodTypeSet()) {
    if (!noBloodSet.size)
        return false;
    const list = _normalizeDamageTypes(types);
    if (!list.length)
        return false;
    return list.every(t => isNoBloodDamageType(t, noBloodSet));
}
function _selectSnowDamageType(types) {
    if (!types?.length)
        return null;
    return types.find(t => _isSnowReactiveType(t)) ?? types[0] ?? null;
}
/**
 * Damage type profiles → blood character: bludgeoning yields slightly restrained
 * splatter, necrotic yields black withering blood, acid tints the blood; profiles
 * for fire/radiant/cold/etc. remain active if the GM removes them from bloodNoBloodTypes.
 * Blood remains an informative clue about the WEAPON, not just a generic decal.
 */
const DAMAGE_PROFILES = {
    bludgeoning: { vol: 0.85, burst: 0.8 },
    fire: { vol: 0.3, burst: 0.4, mix: ['#2a120a', 0.35] },
    radiant: { vol: 0.25, burst: 0.35, mix: ['#3a2a10', 0.4] },
    force: { vol: 0.5, burst: 0.5 },
    psychic: { vol: 0.45, burst: 0.5 },
    necrotic: { vol: 0.9, burst: 0.85, mix: ['#160b14', 0.62] },
    cold: { vol: 1.1, burst: 0.8, mix: ['#bcd8e8', 0.2] },
    poison: { vol: 0.9, burst: 0.9, mix: ['#3f7d2c', 0.28] },
    acid: { vol: 0.9, burst: 0.9, mix: ['#6fae2c', 0.24] },
    lightning: { vol: 0.85, burst: 1.1 }
};
const PROFILE_DEFAULT = { vol: 1, burst: 1 };
/** Blood character profile by damage type (unknown/none → neutral). */
function _damageProfile(type) {
    if (!type || typeof type !== 'string')
        return PROFILE_DEFAULT;
    const low = type.trim().toLowerCase();
    const canonical = DAMAGE_TYPE_ALIASES[low] ?? low;
    return DAMAGE_PROFILES[low] || DAMAGE_PROFILES[canonical] || PROFILE_DEFAULT;
}
/** Pick the blood profile for a hit that may carry multiple damage types (preferring bloody types over bloodless riders). */
function _selectBloodProfile(types) {
    const list = _normalizeDamageTypes(types);
    if (!list.length)
        return PROFILE_DEFAULT;
    const noBloodSet = _getNoBloodTypeSet();
    const bloody = list.filter(t => !isNoBloodDamageType(t, noBloodSet));
    const pool = bloody.length ? bloody : list;
    // Prefer a bloody type with an explicit visual tint (e.g. necrotic or acid) when mixed with physical damage
    const tinted = pool.find(t => _damageProfile(t).mix);
    return _damageProfile(tinted ?? pool[0]);
}
/** Blood color adjusted by damage profile (necrotic darkens, cold chills...). */
function _bloodHex(token, profile) {
    const hex = hexOf(token);
    if (!profile.mix)
        return hex;
    return mixHex(hex, profile.mix[0], profile.mix[1]);
}
/** Scene tone preset: grimdark is gorier, family is more restrained. */
function _tonePreset() {
    const t = settingGet('bloodTone', 'default');
    if (t === 'grimdark')
        return { violenceK: 2, dropletGate: 4 };
    if (t === 'family')
        return { violenceK: -2, dropletGate: 9 };
    return { violenceK: 0, dropletGate: 6 };
}
/**
 * Decorate declarative stain defs (finishers, third-party API) with surface
 * elevation/tile and wall profile — matching the auto-generation contract:
 * each stain gets e/tid of the surface beneath its point (upTo = ceiling,
 * usually the victim's elevation) and w at the canonical WALL_RADIUS_K·s radius.
 * Without this, finisher blood falls onto the floor layer (victim on a roof →
 * pool under furniture) and passes through walls. Call on the GM side: reads
 * canvas/settings; does not mint seeds.
 */
function _docLevelId(doc) {
    const cur = currentLevelId();
    if (!doc)
        return cur;
    if (typeof doc.level === 'string' && doc.level)
        return doc.level;
    if (doc.levels?.size) {
        if (cur && doc.levels.has(cur))
            return cur;
        return doc.levels.values().next().value ?? cur;
    }
    return cur;
}
export function groundStainDefs(defs, upTo = Number.POSITIVE_INFINITY, levelOrId = null) {
    if (!Array.isArray(defs))
        return defs;
    for (const d of defs) {
        if (!d || typeof d !== 'object')
            continue;
        const x = Number(d.x) || 0, y = Number(d.y) || 0;
        const targetLvl = d.lvl ?? levelOrId ?? currentLevelId();
        const surf = surfaceAt(x, y, upTo, targetLvl);
        if (d.e === undefined)
            d.e = surf.e;
        if (d.tid === undefined && surf.tid)
            d.tid = surf.tid;
        const activeLvl = surf.lvl ?? targetLvl;
        if (d.lvl === undefined && activeLvl)
            d.lvl = activeLvl;
        if (d.w === undefined)
            d.w = wallProfile({ x, y }, (Number(d.s) || 100) * WALL_RADIUS_K, activeLvl);
    }
    return defs;
}
/**
 * Impact circles derived from AoE region geometry (scene pixels): circle/ellipse —
 * exact radius, other types — circumscribed bbox circle; elongated shapes (wall of
 * fire, ray) — a chain of circles along the major axis instead of one giant circle.
 * Polygon points are in absolute scene coordinates (same convention as
 * polygonTree.testPoint); rectangle uses top-left origin (PIXI convention).
 */
function regionSnowCircles(shapes) {
    const circles = [];
    for (const sh of shapes ?? []) {
        if (!sh)
            continue;
        let cx, cy, w = 0, h = 0;
        if (sh.type === 'circle' && !Array.isArray(sh.points)) {
            const r = Number(sh.radius) || (Math.max(Number(sh.width) || 0, Number(sh.height) || 0) / 2);
            if (r > 0)
                circles.push({ x: Number(sh.x) || 0, y: Number(sh.y) || 0, r });
            continue;
        }
        if (sh.type === 'ring' && !Array.isArray(sh.points)) {
            const r = Number(sh.outerRadius) || Number(sh.radius) || Number(sh.innerRadius) || 0;
            if (r > 0)
                circles.push({ x: Number(sh.x) || 0, y: Number(sh.y) || 0, r });
            continue;
        }
        if (sh.type === 'emanation' && !Array.isArray(sh.points)) {
            const base = sh.base;
            if (base && typeof base === 'object') {
                const gridSize = Number(globalThis.canvas?.grid?.size) || 100;
                const isTok = base.type === 'token';
                const bw = isTok ? (Number(base.width) || 1) * gridSize : (Number(base.width) || 0);
                const bh = isTok ? (Number(base.height) || 1) * gridSize : (Number(base.height) || 0);
                const ax = base.anchorX !== undefined && base.anchorX !== null ? Number(base.anchorX) : (isTok ? 0.5 : 0);
                const ay = base.anchorY !== undefined && base.anchorY !== null ? Number(base.anchorY) : (isTok ? 0.5 : 0);
                const bx = (Number(base.x) || 0) + (0.5 - ax) * bw;
                const by = (Number(base.y) || 0) + (0.5 - ay) * bh;
                const r = (Number(sh.radius) || 0) + Math.max(bw, bh) * 0.5;
                if (r > 0)
                    circles.push({ x: bx, y: by, r });
            }
            else {
                const r = Number(sh.radius) || 0;
                if (r > 0)
                    circles.push({ x: Number(sh.x) || 0, y: Number(sh.y) || 0, r });
            }
            continue;
        }
        if (sh.type === 'ellipse' && !Array.isArray(sh.points)) {
            const rx = Number(sh.radiusX) || (Number(sh.width) ? Number(sh.width) / 2 : 0) || Number(sh.radius) || 0;
            const ry = Number(sh.radiusY) || (Number(sh.height) ? Number(sh.height) / 2 : 0) || Number(sh.radius) || rx;
            const r = Math.max(rx, ry);
            if (r > 0)
                circles.push({ x: Number(sh.x) || 0, y: Number(sh.y) || 0, r });
            continue;
        }
        if (sh.type === 'cone' && !Array.isArray(sh.points)) {
            const ox = Number(sh.x) || 0, oy = Number(sh.y) || 0;
            const len = Number(sh.radius) || Math.max(Number(sh.width) || 0, Number(sh.height) || 0);
            if (len <= 0)
                continue;
            if (sh.rotation !== undefined && sh.rotation !== null) {
                const rad = (Number(sh.rotation) || 0) * (Math.PI / 180);
                const halfAngle = ((Number(sh.angle) || 53.13) * 0.5) * (Math.PI / 180);
                const steps = 4;
                for (let s = 1; s <= steps; s++) {
                    const frac = s / steps;
                    const dist = len * frac * 0.82;
                    const r = Math.max(len * 0.28, dist * Math.sin(halfAngle) * 1.15);
                    circles.push({ x: ox + Math.cos(rad) * dist, y: oy + Math.sin(rad) * dist, r });
                }
            }
            else {
                circles.push({ x: ox, y: oy, r: len });
            }
            continue;
        }
        if ((sh.type === 'line' || sh.type === 'ray') && !Array.isArray(sh.points) && Number(sh.length) > 0 && !(Number(sh.height) > 0)) {
            // Foundry v14 LineShapeData: (x, y) is the ray origin, length is distance along rotation, width is thickness
            const ox = Number(sh.x) || 0, oy = Number(sh.y) || 0;
            const len = Number(sh.length) || 0;
            const thick = Number(sh.width) || Number(sh.thickness) || (Number(globalThis.canvas?.grid?.size) || 100);
            const rotRad = (Number(sh.rotation) || 0) * (Math.PI / 180);
            const dx = Math.cos(rotRad), dy = Math.sin(rotRad);
            const n = Math.min(24, Math.max(2, Math.round(len / Math.max(1, thick))));
            const r = Math.max(48, thick * 0.75);
            for (let i = 0; i < n; i++) {
                const f = (i + 0.5) / n;
                circles.push({ x: ox + dx * len * f, y: oy + dy * len * f, r });
            }
            continue;
        }
        if (Array.isArray(sh.points) && sh.points.length >= 4) {
            let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
            for (let i = 0; i + 1 < sh.points.length; i += 2) {
                const px = Number(sh.points[i]) || 0, py = Number(sh.points[i + 1]) || 0;
                if (px < minX)
                    minX = px;
                if (px > maxX)
                    maxX = px;
                if (py < minY)
                    minY = py;
                if (py > maxY)
                    maxY = py;
            }
            cx = (minX + maxX) / 2;
            cy = (minY + maxY) / 2;
            w = maxX - minX;
            h = maxY - minY;
        }
        else if (sh.type === 'rectangle' || sh.type === 'line' || sh.type === 'ray') {
            w = Number(sh.width) || Number(sh.length) || 0;
            h = Number(sh.height) || Number(sh.thickness) || 0;
            const ax = Number(sh.anchorX) || 0;
            const ay = Number(sh.anchorY) || 0;
            const ox = (0.5 - ax) * w;
            const oy = (0.5 - ay) * h;
            const rotRad = (Number(sh.rotation) || 0) * (Math.PI / 180);
            cx = (Number(sh.x) || 0) + (rotRad ? (ox * Math.cos(rotRad) - oy * Math.sin(rotRad)) : ox);
            cy = (Number(sh.y) || 0) + (rotRad ? (ox * Math.sin(rotRad) + oy * Math.cos(rotRad)) : oy);
        }
        else {
            // unknown shape type: center + declared radius as upper bound
            const r = Number(sh.radius) || (Math.max(Number(sh.width) || 0, Number(sh.height) || 0) / 2);
            if (r > 0)
                circles.push({ x: Number(sh.x) || 0, y: Number(sh.y) || 0, r });
            continue;
        }
        if (w <= 0 || h <= 0)
            continue;
        const long = Math.max(w, h), short = Math.min(w, h);
        if (long > short * 2.5) {
            const n = Math.min(24, Math.max(2, Math.round(long / Math.max(1, short))));
            const r = short * 0.75;
            const rotRad = (Number(sh.rotation) || 0) * (Math.PI / 180);
            const baseDx = w >= h ? 1 : 0, baseDy = h > w ? 1 : 0;
            const dx = rotRad ? (baseDx * Math.cos(rotRad) - baseDy * Math.sin(rotRad)) : baseDx;
            const dy = rotRad ? (baseDx * Math.sin(rotRad) + baseDy * Math.cos(rotRad)) : baseDy;
            for (let i = 0; i < n; i++) {
                const t = i / (n - 1) - 0.5;
                circles.push({ x: cx + t * long * dx, y: cy + t * long * dy, r });
            }
        }
        else {
            circles.push({ x: cx, y: cy, r: Math.min(w, h) * 0.58 });
        }
    }
    return circles;
}
/**
 * Extract all unique damage type identifiers from a DamageDescription array in dnd5e 6.0.0:
 * supports both `d.type` (string) and `d.types` (`Set<string>` or `string[]`).
 * Positive-value entries take priority (so immune 0-damage parts do not pollute the hit).
 */
function _extractDamageTypesFromList(damages) {
    if (!Array.isArray(damages) || !damages.length)
        return [];
    const candidates = [];
    const collectFrom = (onlyPositive) => {
        for (const d of damages) {
            if (!d || typeof d !== 'object')
                continue;
            if (onlyPositive && !(Number(d.value ?? d.amount ?? 1) > 0))
                continue;
            if (typeof d.type === 'string' && d.type)
                candidates.push(d.type);
            if (d.types && (d.types instanceof Set || Array.isArray(d.types) || typeof d.types[Symbol.iterator] === 'function')) {
                for (const t of d.types) {
                    if (typeof t === 'string' && t)
                        candidates.push(t);
                }
            }
        }
    };
    collectFrom(true);
    if (!candidates.length)
        collectFrom(false);
    return _normalizeDamageTypes(candidates);
}
/**
 * Extract a single representative damage type from a DamageDescription array,
 * prioritizing damage types that interact with snow (fire/radiant/acid/thunder/cold).
 */
function _extractDamageTypeFromList(damages) {
    return _selectSnowDamageType(_extractDamageTypesFromList(damages));
}
/**
 * Extract real damage type identifiers (without flavor text) from a `DamageRoll[]` array.
 */
function _extractDamageTypesFromRolls(rolls) {
    if (!Array.isArray(rolls) || !rolls.length)
        return [];
    const candidates = [];
    for (const r of rolls) {
        if (!r || typeof r !== 'object')
            continue;
        const opts = r.options ?? {};
        if (typeof opts.type === 'string' && opts.type)
            candidates.push(opts.type);
        if (opts.types && (opts.types instanceof Set || Array.isArray(opts.types) || typeof opts.types[Symbol.iterator] === 'function')) {
            for (const t of opts.types) {
                if (typeof t === 'string' && t)
                    candidates.push(t);
            }
        }
        if (typeof r.type === 'string' && r.type)
            candidates.push(r.type);
    }
    return _normalizeDamageTypes(candidates);
}
/**
 * Extract a damage type string from a `DamageRoll[]` array in dnd5e 6.0.0:
 * checks real types first, then falls back to `flavor` for snow keyword matching.
 */
function _extractDamageTypeFromRolls(rolls) {
    if (!Array.isArray(rolls) || !rolls.length)
        return null;
    const realTypes = _extractDamageTypesFromRolls(rolls);
    const snowReal = realTypes.find(t => _isSnowReactiveType(t));
    if (snowReal)
        return snowReal;
    const flavors = [];
    for (const r of rolls) {
        if (!r || typeof r !== 'object')
            continue;
        const opts = r.options ?? {};
        if (typeof opts.flavor === 'string' && opts.flavor)
            flavors.push(opts.flavor);
        if (typeof r.flavor === 'string' && r.flavor)
            flavors.push(r.flavor);
    }
    const snowFlavor = flavors.find(t => _isSnowReactiveType(t));
    return snowFlavor ?? realTypes[0] ?? flavors[0] ?? null;
}
/**
 * Internal collector for spell/ability damage types: separates structured damage type
 * identifiers (`types`) from free-form item/activity names (`names`, used only as a
 * snow-keyword fallback so names like "Fireball" never masquerade as bloody damage types).
 */
function _collectSpellDamageCandidates(docOrItem, activityOverride = null) {
    if (!docOrItem)
        return { types: [], names: [] };
    const flags = docOrItem.flags ?? {};
    const types = [];
    const names = [];
    const pushTypes = (val) => {
        if (!val)
            return;
        if (typeof val === 'string') {
            if (val)
                types.push(val);
            return;
        }
        if (val instanceof Set || Array.isArray(val) || typeof val[Symbol.iterator] === 'function') {
            for (const v of val) {
                if (typeof v === 'string' && v)
                    types.push(v);
            }
        }
    };
    const pushName = (val) => {
        if (typeof val === 'string' && val)
            names.push(val);
    };
    if (flags?.showstopper?.damageType)
        pushTypes(String(flags.showstopper.damageType));
    if (flags?.dnd5e?.damageType)
        pushTypes(String(flags.dnd5e.damageType));
    const inspectActivity = (act) => {
        if (!act || typeof act !== 'object')
            return;
        if (act.damageType)
            pushTypes(act.damageType);
        const parts = act.damage?.parts;
        if (parts) {
            const list = Array.isArray(parts) ? parts : (typeof parts.values === 'function' ? [...parts.values()] : Object.values(parts));
            for (const p of list) {
                if (!p)
                    continue;
                if (Array.isArray(p))
                    pushTypes(p[1]);
                else {
                    pushTypes(p.types);
                    pushTypes(p.type);
                }
            }
        }
        if (act.cachedSpell && typeof act.cachedSpell === 'object') {
            inspectItem(act.cachedSpell);
        }
        if (act.name)
            pushName(act.name);
    };
    const inspectItem = (it) => {
        if (!it || typeof it !== 'object')
            return;
        // Handle case where the passed object is itself a dnd5e 6.0.0 Activity (has damage.parts or item)
        if (it.damage?.parts)
            inspectActivity(it);
        const sys = it.system ?? {};
        pushTypes(sys.damage?.base?.types);
        pushTypes(sys.damage?.base?.type);
        if (Array.isArray(sys.damage?.parts)) {
            for (const p of sys.damage.parts) {
                if (Array.isArray(p))
                    pushTypes(p[1]);
                else if (p) {
                    pushTypes(p.types);
                    pushTypes(p.type);
                }
            }
        }
        const acts = sys.activities;
        if (acts) {
            const actList = typeof acts.values === 'function'
                ? [...acts.values()]
                : (Array.isArray(acts) ? acts : Object.values(acts));
            for (const a of actList)
                inspectActivity(a);
        }
        if (it.name)
            pushName(it.name);
    };
    // Safe synchronous UUID resolution (in Foundry v14, fromUuidSync with strict=true throws
    // on nested compendium documents like Compendium.pack.Item.id.Activity.actId — catch
    // selectively and fall back to the parent Item UUID when needed)
    const safeResolve = (u) => {
        if (!u || typeof u !== 'string' || typeof globalThis.fromUuidSync !== 'function')
            return null;
        try {
            const doc = globalThis.fromUuidSync(u, { strict: false });
            if (doc && typeof doc === 'object')
                return doc;
        }
        catch { /* fallback below */ }
        const actIdx = u.indexOf('.Activity.');
        if (actIdx > 0) {
            try {
                const parentDoc = globalThis.fromUuidSync(u.slice(0, actIdx), { strict: false });
                if (parentDoc && typeof parentDoc === 'object')
                    return parentDoc;
            }
            catch { /* empty */ }
        }
        return null;
    };
    const act = activityOverride
        ?? (typeof flags?.dnd5e?.activity === 'object' ? flags.dnd5e.activity : safeResolve(flags?.dnd5e?.activity))
        ?? safeResolve(flags?.dnd5e?.origin);
    if (act) {
        inspectActivity(act);
        if (act.spell?.uuid) {
            const castSpell = safeResolve(act.spell.uuid);
            if (castSpell)
                inspectItem(castSpell);
        }
    }
    const item = act?.item
        ?? (docOrItem.system ? docOrItem : null)
        ?? (typeof flags?.dnd5e?.item === 'object' ? flags.dnd5e.item : null)
        ?? safeResolve(flags?.['midi-qol']?.itemUuid)
        ?? safeResolve(flags?.dnd5e?.item)
        ?? safeResolve(flags?.dnd5e?.origin);
    if (item)
        inspectItem(item);
    if (docOrItem.name)
        pushName(docOrItem.name);
    return { types: _normalizeDamageTypes(types), names };
}
/** Structured damage type identifiers for a spell/item/activity (excludes free-form names). */
function _resolveSpellDamageTypes(docOrItem, activityOverride = null) {
    return _collectSpellDamageCandidates(docOrItem, activityOverride).types;
}
/**
 * Reliably resolve a single spell/ability damage type for snow interaction
 * (checks structured types first, then falls back to item/activity/region names).
 */
function _resolveSpellDamageType(docOrItem, activityOverride = null) {
    if (!docOrItem)
        return null;
    const flags = docOrItem.flags ?? {};
    if (flags?.showstopper?.damageType)
        return String(flags.showstopper.damageType);
    if (flags?.dnd5e?.damageType)
        return String(flags.dnd5e.damageType);
    const { types, names } = _collectSpellDamageCandidates(docOrItem, activityOverride);
    const snowType = types.find(c => _isSnowReactiveType(c));
    if (snowType)
        return snowType;
    const snowName = names.find(c => _isSnowReactiveType(c));
    if (snowName)
        return snowName;
    return types[0] ?? names[0] ?? null;
}
/* --------------------------------- context --------------------------------- */
export class BloodEventHooks {
    /** @param {() => import('./stains.mjs').BloodStore} getStore
     *  @param {() => import('./renderer.mjs').BloodRenderer} [getRenderer] */
    constructor(getStore, getRenderer = null) {
        this.getStore = getStore;
        this.getRenderer = getRenderer;
        this._oldHp = new Map();
        this._oldDeathFails = new Map(); // actor uuid → death save failures BEFORE update
        this._lastHitDir = new Map(); // tokenId → {x, y, at}
        this._lastDamageType = new Map(); // tokenId → damage type (midi workflow) for blood profile
        this._lastSnowDmgAt = new Map(); // tokenId → last snow damage reaction timestamp (dedup)
        this._lastSnowPuffMap = new Map(); // tokenId → last cosmetic attack/turn snow puff timestamp
        this._lastTileSnowAt = 0; // throttle for heavy ground tile snow plowing
        this._processedRegionIds = new Set(); // IDs of already queued AoE regions (guards against createRegion + postCreateMeasuredTemplate duplicates)
        this._pendingAoETemplates = new Map(); // key → pending AoE template awaiting damage roll
        this._aoeSeq = 0;
        this._seenDamageRollArrays = new WeakSet(); // guards against duplicate dnd5e.rollDamage + dnd5e.rollDamageV2 invocations
        this._hitTimers = new Set(); // delayed _spawnHit timers: cancelled in dispose
        this._lastPos = new Map(); // tokenId → {x, y, at} — stationarity tracking for drips
        this._lastDrip = new Map(); // tokenId → last drip timestamp (status bleed cadence)
        this._recentCollateral = new Map(); // `${srcId}|${targetId}` → {at, gain} high-water mark
        this._stationaryTimer = null; // periodic emission interval (GM)
        // subsystems: each owns its own state, hooks, and dispose
        this._trail = new TrailEngine(getStore);
        this._walls = new WallProfiles(getStore);
        this._tiles = new TileSticker(getStore, getRenderer);
    }
    register() {
        Hooks.on('preUpdateActor', (actor, _changes, options) => this._onPreUpdateActor(actor, options));
        Hooks.on('updateActor', (actor, updates, options) => this._onUpdateActor(actor, updates, options));
        Hooks.on('preUpdateToken', (doc, changes, options) => this._onPreUpdateToken(doc, changes, options));
        Hooks.on('preDeleteToken', (doc) => this._onDeleteToken(doc));
        Hooks.on('createActiveEffect', (effect) => this._onCreateActiveEffect(effect));
        Hooks.on('dnd5e.createMeasuredTemplate', (activity, regionData) => this._onPreCreateActivityTemplate(activity, regionData));
        Hooks.on('createRegion', (region) => this._onCreateRegion(region));
        Hooks.on('dnd5e.postCreateMeasuredTemplate', (activity, regionDoc) => this._onCreateRegion(regionDoc, activity));
        Hooks.on('createMeasuredTemplate', (template) => this._onCreateMeasuredTemplate(template));
        Hooks.on('preDeleteRegion', (region) => this._onDeleteAoETemplate(region));
        Hooks.on('preDeleteMeasuredTemplate', (template) => this._onDeleteAoETemplate(template));
        Hooks.on('dnd5e.postUseActivity', (activity, usageConfig, results) => this._onPostUseActivity(activity, usageConfig, results));
        Hooks.on('dnd5e.rollDamageV2', (rolls, data) => this._onRollDamage(rolls, data));
        Hooks.on('dnd5e.rollDamage', (rolls, data) => this._onRollDamage(rolls, data));
        Hooks.on('dnd5e.rollAttackV2', (rolls, data) => this._onSnowAttackSwing(data?.subject?.actor ?? data?.actor ?? null));
        Hooks.on('dnd5e.rollAttack', (rolls, data) => this._onSnowAttackSwing(data?.subject?.actor ?? data?.actor ?? null));
        Hooks.on('midi-qol.AttackRollComplete', (wf) => this._onSnowAttackSwing(wf?.actor ?? wf?.token ?? null, wf?.targets?.tokens ? [...wf.targets.tokens] : (wf?.targets ? [...wf.targets] : null)));
        Hooks.on('preUpdateTile', (doc, changes) => this._onPreUpdateTileSnow(doc, changes));
        Hooks.on('createChatMessage', (message) => this._onCreateChatMessage(message));
        Hooks.on('updateChatMessage', (message, changes) => this._onUpdateChatMessage(message, changes));
        this._registerMidiDirection();
        registerRawHandler('blood-dmg-type', (data, senderId) => {
            if (!game.user?.isGM || !senderId || !game.users?.get?.(senderId))
                return;
            if (!data?.tokenId || !Array.isArray(data.types))
                return;
            this._recordDamageTypes(data.tokenId, data.types);
        });
        this._trail.register();
        this._walls.register();
        this._tiles.register();
        if (game.user.isGM) {
            this._stationaryTimer = setInterval(() => this._stationaryDrip(), DRIP_TICK_MS);
        }
    }
    /** Tear down per-token state (canvasTearDown / scene switch). */
    dispose() {
        // pending hit timers die here: their callbacks would otherwise see the NEW store
        // (already on another scene) paired with old-scene token coordinates
        for (const tm of this._hitTimers)
            clearTimeout(tm);
        this._hitTimers.clear();
        // Stationary drip interval is DELIBERATELY left running: it lives at module
        // scope rather than scene scope and is fully self-gating (GM/enabled/store/
        // current scene tokens via getter). Previously dispose() killed it on EVERY
        // scene switch without re-arming — silently breaking drips until F5.
        this._lastPos.clear();
        this._lastDrip.clear();
        this._recentCollateral.clear();
        this._oldHp.clear();
        this._oldDeathFails.clear();
        this._lastHitDir.clear();
        this._lastDamageType.clear();
        this._lastSnowDmgAt.clear();
        this._lastSnowPuffMap.clear();
        this._processedRegionIds.clear();
        this._pendingAoETemplates.clear();
        resetBloodlessWounds();
        this._trail.dispose();
        this._walls.dispose();
        this._tiles.dispose();
    }
    _onDeleteToken(doc) {
        // per-token maps must not outlive deleted tokens (unbounded growth in long sessions)
        this._lastHitDir.delete(doc.id);
        this._lastDamageType.delete(doc.id);
        this._lastSnowDmgAt.delete(doc.id);
        this._lastSnowPuffMap?.delete?.(doc.id);
        this._lastPos.delete(doc.id);
        this._lastDrip.delete(doc.id);
        for (const key of this._recentCollateral.keys()) {
            if (key.startsWith(`${doc.id}|`) || key.endsWith(`|${doc.id}`))
                this._recentCollateral.delete(key);
        }
        clearBloodlessWound(doc, { clearBloody: true });
        this._trail.forget(doc.id);
        if (doc && !doc.actorLink && doc.isLazyDelta) {
            if (doc.uuid && doc.actorId) {
                const synthUuid = `${doc.uuid}.Actor.${doc.actorId}`;
                this._oldHp.delete(synthUuid);
                this._oldDeathFails.delete(synthUuid);
            }
        }
        else if (doc?.actor) {
            this._oldHp.delete(doc.actor.uuid); // keyed by actor uuid
            this._oldDeathFails.delete(doc.actor.uuid);
        }
    }
    /* ------------------------------ damage and death ------------------------------ */
    /** Wash blood/snow off a token's soles (used by manual wash tool/API). */
    clearSoles(tokenId) {
        this._trail.clearSoles(tokenId);
    }
    /** Manual splat on a token (scene control button, API). */
    splat(token, { impact = 0.5, dead = false, dir = null } = {}) {
        if (!game.user.isGM || !bloodEnabled())
            return;
        if (!token?.center)
            return;
        if (bloodDisabled(token))
            return; // ghosts/constructs: per-token config flag
        const clampedImpact = Math.min(1, Math.max(0.05, impact));
        this._spawnHit(token, clampedImpact, dead, dir, null);
        if (settingGet('bloodBloodied', true)) {
            addTokenBlood(token, Math.max(0.18, clampedImpact * 0.45), { minFloor: dead ? 0.85 : 0, color: hexOf(token) });
        }
    }
    _onPreUpdateActor(actor, options = {}) {
        if (options?.ssSuppressBlood) {
            if (actor?.uuid) {
                this._oldHp.delete(actor.uuid);
                this._oldDeathFails.delete(actor.uuid);
            }
            return;
        }
        if (!game.user.isGM || !bloodEnabled())
            return;
        this._oldHp.set(actor.uuid, getHp(actor));
        // previous death save failure count: pool grows only when the counter INCREASES
        // (clearing a failure or resetting on stabilization must not add blood). Path comes
        // from the system table (dnd5e/sw5e attributes.death.failure, pf2e dying.value);
        // systems without this mechanic have an empty path so the counter is skipped
        const failPath = deathFailsPath();
        this._oldDeathFails.set(actor.uuid, (failPath && num(prop(actor?.system, failPath))) ?? 0);
    }
    _onUpdateActor(actor, updates = {}, options = {}) {
        // pop cached HP BEFORE gates: an early gated exit must not leave stale
        // entries lingering until the actor's next update
        const old = this._oldHp.get(actor.uuid);
        this._oldHp.delete(actor.uuid);
        const oldFails = this._oldDeathFails.get(actor.uuid) ?? 0;
        this._oldDeathFails.delete(actor.uuid);
        if (options?.ssSuppressBlood)
            return;
        if (!game.user.isGM) {
            // on player clients, local midi hooks write to _lastHitDir/_lastDamageType,
            // while only the GM path pops them — clean up on actor update so entries
            // do not accumulate (each client has its own map)
            if (this._lastHitDir.size || this._lastDamageType.size) {
                const t = resolveToken(actor);
                if (t) {
                    this._lastHitDir.delete(t.id);
                    this._lastDamageType.delete(t.id);
                }
            }
            return;
        }
        if (!bloodEnabled())
            return;
        if (settingGet('bloodOnlyInCombat', false) && !game.combat?.started)
            return;
        if (old === undefined)
            return;
        const token = resolveToken(actor);
        if (!token?.center)
            return;
        const hp = getHp(actor), max = getHpMax(actor);
        if (hp === undefined || !max || max <= 0)
            return;
        const { wounds } = hpPaths();
        const threshold = settingGet('bloodThreshold', 50);
        const delta = wounds ? hp - old : old - hp; // >0 = got worse
        const dead = wounds ? hp >= max : hp <= 0;
        // unified pct: in HP systems it is health percentage; in wound systems (hp = wound count)
        // it is wound percentage. Previously `100*(max-hp)/max` computed HEALTH share for wounds,
        // inverting every threshold comparison
        const pct = (100 * hp) / max;
        const prevPct = (100 * old) / max;
        const wounded = wounds ? pct >= threshold : pct <= threshold;
        const prevWounded = wounds ? prevPct >= threshold : prevPct <= threshold;
        const dir = delta > 0 ? (this._popHitDirection(token.id) ?? this._combatantDirection(token)) : null;
        const dmgTypes = delta > 0 ? this._popDamageTypes(token.id) : [];
        const snowDmgType = _selectSnowDamageType(dmgTypes);
        if (delta > 0 && snowDmgType) {
            this._interactSnowOnDamage(token, snowDmgType, Math.min(1, Math.abs(delta) / max), dir);
        }
        // Slain creature collapsing into snow presses a body imprint and kicks up snow spray
        if (delta > 0 && dead && !bloodDisabled(token)) {
            const store = this.getStore();
            if (store && store.snowCount() > 0) {
                const doc = token.document;
                blastSnowAt(store, token.center.x, token.center.y, tsizeOf(doc) * 0.85, 0.72, null, elevOf(doc), {
                    proneImprint: true,
                    level: doc?.level ?? currentLevelId()
                });
            }
        }
        if (bloodDisabled(token))
            return; // ghosts/constructs never bleed at all
        const bloodless = delta > 0 && isBloodlessDamage(dmgTypes);
        const fullHealth = wounds ? hp <= 0 : hp >= max;
        if (!wounded) {
            clearBloodlessWound(token, { clearBloody: fullHealth });
        }
        if (delta > 0) {
            if (!bloodless) {
                markBloodyHit(token);
            }
            else if (!prevWounded && wounded && !hasBloodyHit(token)) {
                // Crossed the bleeding threshold purely via bloodless damage (fire/psychic/cold/etc.):
                // suppress trails, stationary drips, and death-save pool growth until a bloody hit lands.
                markBloodlessWound(token);
            }
        }
        // death saving throw failures (path from system table: dnd5e
        // attributes.death.failure, pf2e dying): a dying creature bleeds out —
        // the pool beneath it grows with each failure. Only on counter INCREASE (e.g. 2 → 3):
        // removing a failure via module or resetting on stabilization must not add blood.
        // Check `dead` (not hp<=0): for wound systems, death is hp >= max
        const failPath = deathFailsPath();
        // in `updates` the path is prefixed with `system.` (update diff object); in `actor.system` it is not
        const fails = failPath ? num(prop(updates, `system.${failPath}`)) : undefined;
        if (Number.isFinite(fails) && fails > oldFails && fails > 0 && dead && !isBloodlessWound(token) && settingGet('bloodDeathPool', true)) {
            this._deathPoolGrowth(token, fails);
        }
        // Persistent token blood coat: accumulates on bloody damage taken (independent of the
        // bleeding HP threshold) and stays on the token across healing until washed off.
        if (delta > 0 && !bloodless && settingGet('bloodBloodied', true)) {
            const hitImpact = Math.min(1, Math.abs(delta) / max);
            const hitProfile = settingGet('bloodDamageProfiles', true) ? _selectBloodProfile(dmgTypes) : PROFILE_DEFAULT;
            const gain = computeHitBloodGain(hitImpact, dead, hitProfile.vol);
            if (gain > 0)
                addTokenBlood(token, gain, { minFloor: dead ? 0.85 : 0, color: _bloodHex(token, hitProfile) });
        }
        if (delta <= 0 || !wounded || bloodless)
            return;
        let impact = Math.min(1, Math.abs(delta) / max);
        // CROSSING the bleeding threshold on this hit (was unbloodied → now bleeding)
        // gets a dramatic accent boost
        if (wounded && !prevWounded)
            impact = Math.max(impact, 0.5);
        const tm = setTimeout(() => {
            this._hitTimers.delete(tm);
            if (!bloodEnabled())
                return;
            // the scene could have changed during the delay: the store would be NEW while
            // coordinates belong to the old scene's token; stains must not migrate across scenes
            const sid = token?.document?.scene?.id;
            if (!sid || sid !== canvas.scene?.id)
                return;
            this._spawnHit(token, impact, dead, dir, dmgTypes);
        }, HIT_DELAY_MS);
        this._hitTimers.add(tm);
    }
    /**
     * Snow reaction beneath a token based on damage character:
     *  - fire/radiant/acid melt snowbanks with steam;
     *  - thunder/force/bludgeoning kick up snow spray;
     *  - cold freezes a frost patch.
     */
    _interactSnowOnDamage(token, dmgType, impact = 0.5, dir = null) {
        if (!dmgType || !token?.center || token.document?.hidden)
            return;
        const store = this.getStore();
        if (!store)
            return;
        const tokId = token.id ?? token.document?.id;
        const now = Date.now();
        if (tokId) {
            const prevAt = this._lastSnowDmgAt.get(tokId) ?? 0;
            if (now - prevAt < 250)
                return;
            this._lastSnowDmgAt.set(tokId, now);
        }
        const doc = token.document;
        const tLevel = doc?.level ?? currentLevelId();
        const tsize = tsizeOf(doc);
        const cx = token.center.x, cy = token.center.y;
        const elev = elevOf(doc);
        const t = String(dmgType);
        if (MELT_DAMAGE_RE.test(t)) {
            meltSnowAt(store, cx, cy, tsize * (0.85 + impact * 0.65), 0.65 + impact * 0.5, { surface: elev, level: tLevel });
        }
        else if (LIGHTNING_DAMAGE_RE.test(t)) {
            // Lightning flash-melts a narrow core with steam and scorches the surrounding rim in one batched update
            const batch = { remove: new Set(), replace: new Map(), add: [] };
            meltSnowAt(store, cx, cy, tsize * (0.55 + impact * 0.45), 0.75 + impact * 0.35, { surface: elev, level: tLevel, spawnSteam: true, batch });
            stainSnowColorAt(store, cx, cy, tsize * (0.95 + impact * 0.55), '#3c424ee0', 0.42, { surface: elev, level: tLevel, batch });
            this._flushSnowBatch(store, batch);
        }
        else if (BLAST_DAMAGE_RE.test(t)) {
            const blastDir = dir ? Math.atan2(cy - dir.y, cx - dir.x) : null;
            blastSnowAt(store, cx, cy, tsize * (0.8 + impact * 0.6), 0.55 + impact * 0.5, blastDir, elev, { level: tLevel });
        }
        else if (COLD_DAMAGE_RE.test(t)) {
            freezeSnowAt(store, cx, cy, tsize * (0.7 + impact * 0.45), elev, tLevel);
        }
        else if (CORRUPT_DAMAGE_RE.test(t)) {
            const isNecro = /necrotic|blight|decay|некрот|гнил|увяд/i.test(t);
            const tint = isNecro ? '#342c3ae0' : '#5c8c3ce0';
            stainSnowColorAt(store, cx, cy, tsize * (0.8 + impact * 0.5), tint, 0.52 + impact * 0.25, { surface: elev, level: tLevel, slump: 1 });
        }
    }
    /** Lightweight cosmetic snow puff on weapon swings / attacks in snow (0 DB writes, 0 FPS impact). */
    _onSnowAttackSwing(actorOrToken, targets = null) {
        if (!bloodEnabled() || !settingGet('bloodStepPuffs', true))
            return;
        const store = this.getStore();
        if (!store || store.snowCount() === 0)
            return;
        const puffOne = (tok) => {
            if (!tok?.center || tok.document?.hidden)
                return;
            const id = tok.id ?? tok.document?.id;
            const now = Date.now();
            if (id && now - (this._lastSnowPuffMap.get(id) ?? 0) < 320)
                return;
            const doc = tok.document;
            const elev = elevOf(doc);
            const tokLvl = doc?.level ?? currentLevelId();
            const lv = snowLevelAt(store, tok.center.x, tok.center.y, elev, null, tokLvl);
            if (lv < 2)
                return;
            if (id)
                this._lastSnowPuffMap.set(id, now);
            try {
                spawnStepPuff({
                    x: tok.center.x,
                    y: tok.center.y,
                    color: SNOW_COLOR,
                    material: 2,
                    seed: mintSeed(),
                    size: tsizeOf(doc) * (0.65 + Math.min(0.6, lv * 0.05)),
                    dir: Math.random() * TAU,
                    elevation: elev,
                    level: tokLvl
                });
            }
            catch { /* cosmetic only */ }
        };
        const srcTok = actorOrToken?.center ? actorOrToken : (actorOrToken ? resolveToken(actorOrToken) : null);
        if (srcTok)
            puffOne(srcTok);
        if (Array.isArray(targets)) {
            for (let i = 0; i < Math.min(4, targets.length); i++)
                puffOne(targets[i]?.object ?? targets[i]);
        }
    }
    /** Moving a ground-level prop tile (cart, boulder, crate) across snow plows a trail beneath it. */
    _onPreUpdateTileSnow(doc, changes) {
        if (!game.user?.isGM || !bloodEnabled() || !doc || !changes)
            return;
        if (changes.x === undefined && changes.y === undefined)
            return;
        const now = Date.now();
        if (now - this._lastTileSnowAt < 280)
            return;
        const store = this.getStore();
        if (!store || store.snowCount() === 0)
            return;
        // Ignore overhead roofs / occlusion tiles
        if (doc.roof || doc.occlusion?.mode > 0)
            return;
        const w = Number(doc.width) || 0;
        const h = Number(doc.height) || 0;
        if (w <= 0 || h <= 0 || Math.max(w, h) > 600)
            return;
        const nx = (changes.x ?? doc.x) + w * 0.5;
        const ny = (changes.y ?? doc.y) + h * 0.5;
        const ox = (Number(doc.x) || 0) + w * 0.5;
        const oy = (Number(doc.y) || 0) + h * 0.5;
        if (Math.hypot(nx - ox, ny - oy) < 20)
            return;
        this._lastTileSnowAt = now;
        const dir = Math.atan2(ny - oy, nx - ox);
        blastSnowAt(store, nx, ny, Math.min(220, Math.max(w, h) * 0.52), 0.7, dir, Number(doc.elevation) || 0, {
            proneImprint: true,
            level: _docLevelId(doc)
        });
    }
    /** Falling prone into snow: body imprint + flying snow clumps. */
    _onCreateActiveEffect(effect) {
        if (!game.user.isGM || !bloodEnabled() || !effect || effect.disabled)
            return;
        let isProne = PRONE_RE.test(effect.name ?? '');
        if (!isProne && effect.statuses?.size) {
            for (const s of effect.statuses)
                if (typeof s === 'string' && PRONE_RE.test(s)) {
                    isProne = true;
                    break;
                }
        }
        if (!isProne)
            return;
        const actor = effect.parent;
        const token = actor ? resolveToken(actor) : null;
        if (!token?.center || token.document?.hidden)
            return;
        if (token.document?.scene && token.document.scene.id !== canvas.scene?.id)
            return;
        const store = this.getStore();
        if (!store)
            return;
        const doc = token.document;
        blastSnowAt(store, token.center.x, token.center.y, tsizeOf(doc) * 0.85, 0.8, null, elevOf(doc), { proneImprint: true, level: doc?.level ?? currentLevelId() });
    }
    _flushSnowBatch(store, batch) {
        if (!batch || (!batch.remove.size && !batch.replace.size && !batch.add.length))
            return;
        const replaceList = batch.replace.size ? [...batch.replace.values()] : null;
        const removeList = batch.remove.size ? [...batch.remove] : null;
        const addList = batch.add.length ? batch.add : null;
        if (typeof store.applyBatch === 'function') {
            store.applyBatch({ replace: replaceList, remove: removeList, add: addList });
        }
        else {
            const allRem = [...(replaceList ? replaceList.map(s => s.i) : []), ...(removeList ?? [])];
            if (allRem.length)
                store.remove(allRem);
            const allAdd = [...(replaceList ?? []), ...(addList ?? [])];
            if (allAdd.length)
                store.add(allAdd);
        }
    }
    /** Apply an AoE spell effect (fire/thunder/cold/lightning/poison/necrotic) to impact circles in a single batched store update. */
    _applyAoESnowEffect(store, circles, dmgType, elev = null, levelId = null) {
        if (!store || !circles?.length || !dmgType)
            return 0;
        const targetLvl = levelId ?? currentLevelId();
        const isLightning = LIGHTNING_DAMAGE_RE.test(dmgType);
        const useBatch = circles.length > 1 || isLightning;
        const batch = useBatch ? { remove: new Set(), replace: new Map(), add: [] } : null;
        let affected = 0;
        if (isLightning) {
            const optsBase = { ...(elev !== null ? { surface: elev } : {}), level: targetLvl, batch };
            for (let i = 0; i < circles.length; i++) {
                const c = circles[i];
                affected += meltSnowAt(store, c.x, c.y, c.r * 0.65, 0.85, { ...optsBase, spawnSteam: i === 0 });
            }
            for (let i = 0; i < circles.length; i++) {
                const c = circles[i];
                affected += stainSnowColorAt(store, c.x, c.y, c.r, '#3c424ee0', 0.42, optsBase);
            }
        }
        else {
            for (let i = 0; i < circles.length; i++) {
                const c = circles[i];
                if (MELT_DAMAGE_RE.test(dmgType)) {
                    affected += meltSnowAt(store, c.x, c.y, c.r, 0.9, { ...(elev !== null ? { surface: elev } : {}), level: targetLvl, spawnSteam: i === 0, batch });
                }
                else if (BLAST_DAMAGE_RE.test(dmgType)) {
                    affected += blastSnowAt(store, c.x, c.y, c.r, 0.85, null, elev, { level: targetLvl, spawnBurst: i === 0, batch });
                }
                else if (COLD_DAMAGE_RE.test(dmgType)) {
                    if (freezeSnowAt(store, c.x, c.y, c.r * 0.8, elev, targetLvl, { batch }))
                        affected++;
                }
                else if (CORRUPT_DAMAGE_RE.test(dmgType)) {
                    const isNecro = /necrotic|blight|decay|некрот|гнил|увяд/i.test(dmgType);
                    affected += stainSnowColorAt(store, c.x, c.y, c.r, isNecro ? '#342c3ae0' : '#5c8c3ce0', 0.58, {
                        ...(elev !== null ? { surface: elev } : {}),
                        level: targetLvl,
                        slump: 1,
                        batch
                    });
                }
            }
        }
        this._flushSnowBatch(store, batch);
        return affected;
    }
    /**
     * Pre-creation of a spell template region in dnd5e 6.0.0 (`dnd5e.createMeasuredTemplate`):
     * runs on the caster's client BEFORE `RegionDocument.create()`, stamping the resolved
     * damage type onto `regionData.flags.showstopper.damageType` up front so the GM client is
     * guaranteed to see it in `createRegion` even when the item/activity lives in a locked compendium or sheet.
     */
    _onPreCreateActivityTemplate(activity, regionData) {
        if (!activity || !regionData || typeof regionData !== 'object')
            return;
        const dmgType = _resolveSpellDamageType(activity?.item ?? activity, activity);
        if (!dmgType)
            return;
        regionData.flags = regionData.flags ?? {};
        regionData.flags.showstopper = { ...(regionData.flags.showstopper ?? {}), damageType: String(dmgType) };
    }
    /**
     * Enqueue a placed AoE template (RegionDocument or MeasuredTemplateDocument) to await
     * its damage roll: snow inside the template area is NOT cleared during aiming/placement,
     * waiting instead for an actual damage roll (`dnd5e.rollDamageV2`, `midi-qol.DamageRollComplete`, `ChatMessage`).
     */
    _queueAoETemplate(doc, circles, elev, dmgType = null, activityOverride = null, levelId = null) {
        if (!doc || !circles?.length)
            return null;
        const flags = doc.flags ?? {};
        const docId = doc.id ?? doc._id ?? null;
        const docUuid = doc.uuid ?? null;
        const activityUuid = typeof flags?.dnd5e?.activity === 'string'
            ? flags.dnd5e.activity
            : (activityOverride?.uuid ?? flags?.dnd5e?.activity?.uuid ?? null);
        const itemUuid = typeof flags?.dnd5e?.item === 'string'
            ? flags.dnd5e.item
            : (flags?.['midi-qol']?.itemUuid ?? activityOverride?.item?.uuid ?? flags?.dnd5e?.item?.uuid ?? (activityUuid && activityUuid.includes('.Activity.') ? activityUuid.slice(0, activityUuid.indexOf('.Activity.')) : null));
        const originUuid = typeof flags?.dnd5e?.origin === 'string' ? flags.dnd5e.origin : null;
        const spellName = String(doc.name || activityOverride?.item?.name || activityOverride?.name || '').trim().toLowerCase();
        const key = docUuid || docId || `aoe-${++this._aoeSeq}`;
        const entry = {
            key,
            docId,
            docUuid,
            activityUuid,
            itemUuid,
            originUuid,
            spellName,
            circles,
            elev,
            levelId: levelId ?? _docLevelId(doc),
            dmgType,
            sceneId: doc.parent?.id ?? canvas?.scene?.id ?? null,
            at: Date.now()
        };
        this._pendingAoETemplates.set(key, entry);
        return entry;
    }
    /**
     * If a template/region is deleted BEFORE its damage roll (player cancelled the cast or repositioned the template),
     * evict it from the pending queue so the cancelled template will not melt snow later.
     */
    _onDeleteAoETemplate(doc) {
        if (!doc || !this._pendingAoETemplates.size)
            return;
        const docId = doc.id ?? doc._id ?? null;
        const docUuid = doc.uuid ?? null;
        for (const [k, entry] of this._pendingAoETemplates) {
            if ((docUuid && entry.docUuid === docUuid) || (docId && entry.docId === docId)) {
                this._pendingAoETemplates.delete(k);
            }
        }
    }
    /**
     * Spell area of effect (fireball, cone, wall of fire). In Foundry VTT v14 + dnd5e 6.0.0,
     * AoEs are placed as RegionDocuments (carrying `flags.dnd5e` / `flags.core.MeasuredTemplate` /
     * `flags['midi-qol']`). When the region is created, its geometry and 3D elevation range are
     * recorded in `_pendingAoETemplates`, while actual snow melting/blasting/freezing runs ONLY after the damage roll.
     */
    _onCreateRegion(region, activityOverride = null, { immediate = false } = {}) {
        if (!game.user.isGM || !bloodEnabled() || !region)
            return;
        if (region.parent && region.parent.id !== canvas.scene?.id)
            return;
        const regId = region.id ?? region._id;
        if (regId && !immediate) {
            if (this._processedRegionIds.has(regId))
                return;
            this._processedRegionIds.add(regId);
        }
        const store = this.getStore();
        if (!store)
            return;
        const flags = region.flags ?? {};
        // Regions hosting our own behaviors (snow/blood zones) are not spells
        const behaviors = region.behaviors ? (typeof region.behaviors.values === 'function' ? [...region.behaviors.values()] : (Array.isArray(region.behaviors) ? region.behaviors : [])) : [];
        const isShowstopperZone = behaviors.some(b => !b?.disabled && String(b?.type ?? '').startsWith('showstopper.'));
        if (isShowstopperZone && !flags?.showstopper?.damageType)
            return;
        const nameHasAoEDamage = Boolean(region.name && _isSnowReactiveType(region.name));
        // In dnd5e 6.0.0, AoE regions carry `flags.dnd5e` (`activity`, `item`, `origin`, `spellLevel`),
        // and may also carry `flags.core.MeasuredTemplate`, `flags['midi-qol']`, or `flags.showstopper.damageType`
        const isSpell = Boolean(activityOverride
            || flags?.showstopper?.damageType
            || flags?.core?.MeasuredTemplate
            || flags?.['midi-qol']?.activityTemplate
            || flags?.['midi-qol']?.itemUuid
            || flags?.dnd5e?.activity
            || flags?.dnd5e?.item
            || flags?.dnd5e?.origin
            || flags?.dnd5e?.spellLevel !== undefined
            || nameHasAoEDamage);
        if (!isSpell)
            return;
        const circles = regionSnowCircles(region.shapes);
        if (!circles.length)
            return;
        const dmgType = _resolveSpellDamageType(region, activityOverride);
        // In Foundry v14, RegionDocument.elevation has the shape `{ bottom, top }` (defaulting to `{ bottom: null, top: null }`).
        // Caution: `Number(null) === 0` in JS! Also, midi-qol assigns a 3D interval like `{ bottom: -20, top: 20 }` for
        // spherical templates (Fireball, r=20 ft), or `{ bottom: 10, top: 50 }` for a caster flying at 30 ft.
        // Pass the full vertical `{ bottom, top }` range clamped to include the ground/surface level beneath the template center,
        // or `null` when elevation bounds are unspecified (unbounded).
        const regLvl = _docLevelId(region);
        const rawB = region.elevation?.bottom;
        const rawT = region.elevation?.top;
        const hasB = rawB !== null && rawB !== undefined && rawB !== '' && Number.isFinite(Number(rawB));
        const hasT = rawT !== null && rawT !== undefined && rawT !== '' && Number.isFinite(Number(rawT));
        let elev = null;
        if (hasB || hasT) {
            const surfE = surfaceAt(circles[0].x, circles[0].y, Number.POSITIVE_INFINITY, regLvl).e;
            const bVal = hasB ? Number(rawB) : Number.NEGATIVE_INFINITY;
            const tVal = hasT ? Number(rawT) : Number.POSITIVE_INFINITY;
            elev = {
                bottom: hasB ? Math.min(bVal, surfE) : null,
                top: hasT ? Math.max(tVal, surfE) : null
            };
        }
        if (immediate) {
            if (dmgType)
                this._applyAoESnowEffect(store, circles, dmgType, elev, regLvl);
            return;
        }
        this._queueAoETemplate(region, circles, elev, dmgType, activityOverride, regLvl);
    }
    /**
     * Classic spell area template (MeasuredTemplateDocument in Foundry VTT v14 / dnd5e 6.0.0):
     * converts distance into scene pixels and queues the template to await its damage roll.
     */
    _onCreateMeasuredTemplate(template, { immediate = false } = {}) {
        if (!game.user.isGM || !bloodEnabled() || !template)
            return;
        if (template.parent && template.parent.id !== canvas.scene?.id)
            return;
        const store = this.getStore();
        if (!store)
            return;
        const dmgType = _resolveSpellDamageType(template);
        const gridSize = Number(canvas?.grid?.size) || 100;
        const gridDist = Number(canvas?.scene?.grid?.distance) || Number(canvas?.grid?.distance) || 5;
        const pxPerUnit = gridSize / Math.max(0.01, gridDist);
        const rawR = Number(template.radius) || ((Number(template.distance) || 0) * pxPerUnit);
        if (!(rawR > 0))
            return;
        const tx = Number(template.x) || 0;
        const ty = Number(template.y) || 0;
        const tType = String(template.t || template.type || 'circle').toLowerCase();
        let circles = [];
        if (tType === 'cone') {
            circles = regionSnowCircles([{
                    type: 'cone',
                    x: tx,
                    y: ty,
                    radius: rawR,
                    angle: Number(template.angle) || 53.13,
                    rotation: Number(template.direction) || 0
                }]);
        }
        else if (tType === 'ray' || tType === 'line') {
            const widthPx = ((Number(template.width) || gridDist) * pxPerUnit);
            const dirRad = (Number(template.direction) || 0) * (Math.PI / 180);
            const n = Math.min(24, Math.max(2, Math.round(rawR / Math.max(1, widthPx))));
            const r = Math.max(48, widthPx * 0.65);
            for (let i = 0; i < n; i++) {
                const f = (i + 0.5) / n;
                circles.push({ x: tx + Math.cos(dirRad) * rawR * f, y: ty + Math.sin(dirRad) * rawR * f, r });
            }
        }
        else if (tType === 'rect' || tType === 'rectangle') {
            const dirRad = (Number(template.direction) || 0) * (Math.PI / 180);
            const dx = Math.cos(dirRad) * rawR;
            const dy = Math.sin(dirRad) * rawR;
            circles.push({ x: tx + dx / 2, y: ty + dy / 2, r: Math.hypot(dx, dy) / 2 });
        }
        else {
            circles.push({ x: tx, y: ty, r: rawR });
        }
        const tmplLvl = _docLevelId(template);
        const rawElev = template.elevation;
        const hasElev = rawElev !== null && rawElev !== undefined && rawElev !== '' && Number.isFinite(Number(rawElev));
        let elev = null;
        if (hasElev) {
            const eNum = Number(rawElev);
            const surfE = surfaceAt(tx, ty, Number.POSITIVE_INFINITY, tmplLvl).e;
            elev = { bottom: Math.min(eNum, surfE), top: Math.max(eNum, surfE) };
        }
        if (immediate) {
            if (dmgType)
                this._applyAoESnowEffect(store, circles, dmgType, elev, tmplLvl);
            return;
        }
        this._queueAoETemplate(template, circles, elev, dmgType, null, tmplLvl);
    }
    /**
     * Activity/spell usage in dnd5e 6.0.0 (`dnd5e.postUseActivity`):
     *  - registers created AoE templates/regions in the pending damage-roll queue;
     *  - records damage type on targeted tokens (`game.user.targets`), WITHOUT clearing snow prior to the damage roll.
     */
    _onPostUseActivity(activity, usageConfig = {}, results = {}) {
        if (!game.user.isGM || !bloodEnabled() || !activity)
            return;
        const dmgTypes = _resolveSpellDamageTypes(activity?.item ?? activity, activity);
        const templates = Array.isArray(results?.templates) ? results.templates : [];
        for (const tmpl of templates) {
            const doc = tmpl?.document ?? tmpl;
            if (!doc)
                continue;
            if (doc.shapes)
                this._onCreateRegion(doc, activity);
            else if (doc.distance || doc.t)
                this._onCreateMeasuredTemplate(doc);
        }
        if (!dmgTypes.length)
            return;
        const targets = game?.user?.targets ? [...game.user.targets] : [];
        for (const tok of targets) {
            if (!tok?.center)
                continue;
            if (tok.id)
                this._recordDamageTypes(tok.id, dmgTypes);
        }
    }
    /**
     * Damage roll completion hook in dnd5e 6.0.0 (`dnd5e.rollDamageV2` / `dnd5e.rollDamage`).
     */
    _onRollDamage(rolls, data = {}) {
        if (!game.user?.isGM || !bloodEnabled())
            return;
        if (rolls && typeof rolls === 'object') {
            if (this._seenDamageRollArrays.has(rolls))
                return;
            this._seenDamageRollArrays.add(rolls);
        }
        const rollList = Array.isArray(rolls) ? rolls : (rolls ? [rolls] : []);
        if (!rollList.length)
            return;
        const subject = data?.subject ?? data?.activity ?? null;
        this._onDamageRolled({
            rolls: rollList,
            activity: subject,
            item: subject?.item ?? data?.item ?? null
        });
    }
    /**
     * Damage roll completion hook in midi-qol (`midi-qol.DamageRollComplete`).
     */
    _onMidiDamageRollComplete(workflow) {
        if (!game.user?.isGM || !bloodEnabled() || !workflow)
            return;
        const templateUuids = Array.isArray(workflow.templateUuids) && workflow.templateUuids.length
            ? [...workflow.templateUuids]
            : (workflow.templateUuid ? [workflow.templateUuid] : []);
        const damages = [
            ...(Array.isArray(workflow.damageDetail) ? workflow.damageDetail : []),
            ...(Array.isArray(workflow.rawDamageDetail) ? workflow.rawDamageDetail : []),
            ...(Array.isArray(workflow.otherDamageDetail) ? workflow.otherDamageDetail : []),
            ...(Array.isArray(workflow.rawOtherDamageDetail) ? workflow.rawOtherDamageDetail : []),
            ...(Array.isArray(workflow.bonusDamageDetail) ? workflow.bonusDamageDetail : []),
            ...(Array.isArray(workflow.rawBonusDamageDetail) ? workflow.rawBonusDamageDetail : [])
        ];
        const rolls = Array.isArray(workflow.damageRolls)
            ? workflow.damageRolls
            : (workflow.damageRoll ? [workflow.damageRoll] : []);
        const hitTokens = workflow.hitTargets?.tokens
            ? [...workflow.hitTargets.tokens]
            : (workflow.hitTargets?.size ? [...workflow.hitTargets] : []);
        const allTokens = workflow.targets?.tokens
            ? [...workflow.targets.tokens]
            : (workflow.targets?.size ? [...workflow.targets] : []);
        const targets = hitTokens.length ? hitTokens : (allTokens.length ? allTokens : null);
        this._onDamageRolled({
            rolls,
            damages,
            activity: workflow.activity ?? null,
            item: workflow.item ?? null,
            activityUuid: workflow.activity?.uuid ?? null,
            itemUuid: workflow.item?.uuid ?? workflow.itemUuid ?? null,
            templateUuids,
            targets
        });
    }
    /**
     * Intercept ChatMessage creation carrying a damage roll (crucial when a player rolls damage
     * while snow clearing runs on the GM client). Triggers ONLY on `damage` messages.
     */
    _onCreateChatMessage(message) {
        if (!game.user?.isGM || !bloodEnabled() || !message)
            return;
        const flags = message.flags ?? {};
        const midiFlags = flags['midi-qol'] ?? {};
        const isDnd5eDamageMsg = message.type === 'damage' || flags?.dnd5e?.roll?.type === 'damage';
        const isMidiDamageMsg = midiFlags?.type === 3
            || (Array.isArray(midiFlags?.damageDetail) && midiFlags.damageDetail.length > 0);
        if (!isDnd5eDamageMsg && !isMidiDamageMsg)
            return;
        const sys = message.system ?? {};
        const activityUuid = sys.activity?.uuid
            ?? (typeof flags?.dnd5e?.activity === 'string' ? flags.dnd5e.activity : flags?.dnd5e?.activity?.uuid)
            ?? midiFlags?.activityUuid
            ?? null;
        const itemUuid = sys.item?.uuid
            ?? (typeof flags?.dnd5e?.item === 'string' ? flags.dnd5e.item : flags?.dnd5e?.item?.uuid)
            ?? midiFlags?.itemUuid
            ?? null;
        const templateUuids = Array.isArray(midiFlags?.templateUuids) && midiFlags.templateUuids.length
            ? [...midiFlags.templateUuids]
            : (midiFlags?.templateUuid ? [midiFlags.templateUuid] : []);
        const damages = [
            ...(Array.isArray(midiFlags?.damageDetail) ? midiFlags.damageDetail : []),
            ...(Array.isArray(midiFlags?.otherDamageDetail) ? midiFlags.otherDamageDetail : []),
            ...(Array.isArray(midiFlags?.bonusDamageDetail) ? midiFlags.bonusDamageDetail : [])
        ];
        const originUuid = typeof flags?.dnd5e?.origin === 'string' ? flags.dnd5e.origin : null;
        this._onDamageRolled({
            rolls: Array.isArray(message.rolls) ? message.rolls : [],
            damages,
            activityUuid,
            itemUuid,
            originUuid,
            templateUuids,
            spellName: sys.item?.name ?? message.flavor ?? null
        });
    }
    /**
     * Intercept ChatMessage updates when midi-qol appends damage roll results
     * (`displayDamageRolls` → `flags['midi-qol'].type = 3`, `damageDetail`, `system.midi.damageRollCount`).
     */
    _onUpdateChatMessage(message, changes = {}) {
        if (!game.user?.isGM || !bloodEnabled() || !message || !changes)
            return;
        const chMidi = changes?.flags?.['midi-qol'];
        const chSysMidi = changes?.system?.midi;
        const hasDamageUpdate = Boolean(chMidi?.type === 3
            || (Array.isArray(chMidi?.damageDetail) && chMidi.damageDetail.length > 0)
            || (Array.isArray(chMidi?.otherDamageDetail) && chMidi.otherDamageDetail.length > 0)
            || (Number(chSysMidi?.damageRollCount) > 0)
            || chSysMidi?.sections?.damage
            || chSysMidi?.sections?.otherDamage);
        if (!hasDamageUpdate)
            return;
        const flags = message.flags ?? {};
        const midiFlags = { ...(flags['midi-qol'] ?? {}), ...(chMidi ?? {}) };
        const sys = message.system ?? {};
        const activityUuid = sys.activity?.uuid
            ?? (typeof flags?.dnd5e?.activity === 'string' ? flags.dnd5e.activity : flags?.dnd5e?.activity?.uuid)
            ?? midiFlags?.activityUuid
            ?? null;
        const itemUuid = sys.item?.uuid
            ?? (typeof flags?.dnd5e?.item === 'string' ? flags.dnd5e.item : flags?.dnd5e?.item?.uuid)
            ?? midiFlags?.itemUuid
            ?? null;
        const templateUuids = Array.isArray(midiFlags?.templateUuids) && midiFlags.templateUuids.length
            ? [...midiFlags.templateUuids]
            : (midiFlags?.templateUuid ? [midiFlags.templateUuid] : []);
        const damages = [
            ...(Array.isArray(midiFlags?.damageDetail) ? midiFlags.damageDetail : []),
            ...(Array.isArray(midiFlags?.otherDamageDetail) ? midiFlags.otherDamageDetail : []),
            ...(Array.isArray(midiFlags?.bonusDamageDetail) ? midiFlags.bonusDamageDetail : [])
        ];
        const originUuid = typeof flags?.dnd5e?.origin === 'string' ? flags.dnd5e.origin : null;
        this._onDamageRolled({
            rolls: Array.isArray(changes.rolls) ? changes.rolls : (Array.isArray(message.rolls) ? message.rolls : []),
            damages,
            activityUuid,
            itemUuid,
            originUuid,
            templateUuids,
            spellName: sys.item?.name ?? message.flavor ?? null
        });
    }
    /**
     * Central handler for completed damage rolls:
     *  1) finds all pending AoE templates (`_pendingAoETemplates`) matching this activity/item/template,
     *     dequeues them, and applies snow melting/blasting/freezing;
     *  2) if no pending templates exist, checks whether the scene still has an active AoE region for the same spell
     *     (e.g. recurring Wall of Fire damage on a subsequent turn) and applies the effect there;
     *  3) if the spell is single-target (no AoE template), applies the effect to the targeted tokens.
     */
    _onDamageRolled({ rolls = null, damages = null, activity = null, item = null, activityUuid = null, itemUuid = null, originUuid = null, templateUuids = null, spellName = null, targets = null } = {}) {
        if (!game.user?.isGM || !bloodEnabled())
            return 0;
        const store = this.getStore();
        if (!store)
            return 0;
        const actUuid = activityUuid ?? activity?.uuid ?? null;
        const itmUuid = itemUuid
            ?? item?.uuid
            ?? activity?.item?.uuid
            ?? (actUuid && actUuid.includes('.Activity.') ? actUuid.slice(0, actUuid.indexOf('.Activity.')) : null);
        const origUuid = originUuid ?? actUuid ?? itmUuid ?? null;
        const nameNorm = String(spellName || item?.name || activity?.item?.name || activity?.name || '').trim().toLowerCase();
        const tmplSet = new Set(Array.isArray(templateUuids) ? templateUuids.filter(Boolean) : []);
        const rollRealTypes = _extractDamageTypesFromRolls(rolls);
        const listRealTypes = _extractDamageTypesFromList(damages);
        const itemRealTypes = _resolveSpellDamageTypes(item ?? activity, activity);
        const rollDmgTypes = rollRealTypes.length
            ? rollRealTypes
            : (listRealTypes.length ? listRealTypes : itemRealTypes);
        const rollDmgType = _extractDamageTypeFromRolls(rolls)
            ?? _extractDamageTypeFromList(damages)
            ?? _resolveSpellDamageType(item ?? activity, activity)
            ?? (nameNorm ? _resolveSpellDamageType({ name: nameNorm }) : null);
        const now = Date.now();
        const curSceneId = canvas?.scene?.id ?? null;
        for (const [k, e] of this._pendingAoETemplates) {
            if (now - e.at > 600000)
                this._pendingAoETemplates.delete(k);
        }
        const matched = [];
        for (const e of this._pendingAoETemplates.values()) {
            if (e.sceneId && curSceneId && e.sceneId !== curSceneId)
                continue;
            let isMatch = false;
            if (tmplSet.size > 0) {
                if (e.docUuid && tmplSet.has(e.docUuid))
                    isMatch = true;
                else if (e.docId && [...tmplSet].some(u => u === e.docId || String(u).endsWith(`.${e.docId}`)))
                    isMatch = true;
            }
            if (!isMatch && actUuid && (e.activityUuid === actUuid || e.originUuid === actUuid))
                isMatch = true;
            if (!isMatch && itmUuid && (e.itemUuid === itmUuid || e.originUuid === itmUuid || (e.activityUuid && e.activityUuid.startsWith(`${itmUuid}.`))))
                isMatch = true;
            if (!isMatch && origUuid && (e.originUuid === origUuid || e.activityUuid === origUuid || e.itemUuid === origUuid))
                isMatch = true;
            if (!isMatch && nameNorm && e.spellName && (e.spellName === nameNorm || nameNorm.includes(e.spellName) || e.spellName.includes(nameNorm)))
                isMatch = true;
            if (isMatch)
                matched.push(e);
        }
        // If the damage roll carries no UUIDs (or a freshly placed template lacked an item UUID binding),
        // match fresh pending templates on the current scene
        if (!matched.length && this._pendingAoETemplates.size > 0) {
            for (const e of this._pendingAoETemplates.values()) {
                if (e.sceneId && curSceneId && e.sceneId !== curSceneId)
                    continue;
                if (now - e.at > 120000)
                    continue;
                const noRollIds = !actUuid && !itmUuid && !tmplSet.size && !nameNorm;
                const noEntryIds = !e.activityUuid && !e.itemUuid && !e.originUuid;
                if (noRollIds || noEntryIds) {
                    if (!rollDmgType || !e.dmgType || e.dmgType === rollDmgType
                        || (MELT_DAMAGE_RE.test(rollDmgType) && MELT_DAMAGE_RE.test(e.dmgType))
                        || (BLAST_DAMAGE_RE.test(rollDmgType) && BLAST_DAMAGE_RE.test(e.dmgType))
                        || (COLD_DAMAGE_RE.test(rollDmgType) && COLD_DAMAGE_RE.test(e.dmgType))) {
                        matched.push(e);
                    }
                }
            }
        }
        let affected = 0;
        let handledAoE = false;
        const markAoETokens = (circles, types, levelId = null) => {
            if (!circles?.length || !types.length)
                return;
            for (const tok of canvas.tokens?.placeables ?? []) {
                if (!tok?.id || !tok?.center)
                    continue;
                const tokLvl = tok.document?.level ?? currentLevelId();
                if (levelId && tokLvl && levelId !== tokLvl)
                    continue;
                const pad = tsizeOf(tok.document) * 0.35;
                if (circles.some(c => Math.hypot(tok.center.x - c.x, tok.center.y - c.y) <= (Number(c.r) || 0) + pad)) {
                    this._recordDamageTypes(tok.id, types);
                }
            }
        };
        for (const e of matched) {
            this._pendingAoETemplates.delete(e.key);
            const finalDmg = rollDmgType ?? e.dmgType;
            const finalTypes = rollDmgTypes.length ? rollDmgTypes : _normalizeDamageTypes(e.dmgType);
            if (finalTypes.length)
                markAoETokens(e.circles, finalTypes, e.levelId ?? null);
            if (finalDmg) {
                handledAoE = true;
                affected += this._applyAoESnowEffect(store, e.circles, finalDmg, e.elev, e.levelId ?? null);
            }
        }
        // If no pending templates remain, check whether the scene still has an active region for this spell (e.g. Wall of Fire)
        if (!handledAoE && (tmplSet.size > 0 || actUuid || itmUuid)) {
            const sceneRegions = canvas?.scene?.regions;
            const regList = sceneRegions
                ? (typeof sceneRegions.values === 'function' ? [...sceneRegions.values()] : (Array.isArray(sceneRegions) ? sceneRegions : []))
                : [];
            for (const reg of regList) {
                if (!reg)
                    continue;
                const rf = reg.flags ?? {};
                const rAct = typeof rf?.dnd5e?.activity === 'string' ? rf.dnd5e.activity : rf?.dnd5e?.activity?.uuid;
                const rItm = typeof rf?.dnd5e?.item === 'string' ? rf.dnd5e.item : (rf?.['midi-qol']?.itemUuid ?? rf?.dnd5e?.item?.uuid);
                const rOrig = typeof rf?.dnd5e?.origin === 'string' ? rf.dnd5e.origin : null;
                const hit = (reg.uuid && tmplSet.has(reg.uuid))
                    || (reg.id && [...tmplSet].some(u => u === reg.id || String(u).endsWith(`.${reg.id}`)))
                    || (actUuid && (rAct === actUuid || rOrig === actUuid))
                    || (itmUuid && (rItm === itmUuid || rOrig === itmUuid || (rAct && String(rAct).startsWith(`${itmUuid}.`))));
                if (!hit)
                    continue;
                const circles = regionSnowCircles(reg.shapes);
                const finalDmg = rollDmgType ?? _resolveSpellDamageType(reg, activity);
                const finalTypes = rollDmgTypes.length ? rollDmgTypes : _resolveSpellDamageTypes(reg, activity);
                if (circles.length && finalTypes.length) {
                    markAoETokens(circles, finalTypes, _docLevelId(reg));
                }
                if (circles.length && finalDmg) {
                    handledAoE = true;
                    const regLvl = _docLevelId(reg);
                    const rawB = reg.elevation?.bottom;
                    const rawT = reg.elevation?.top;
                    const hasB = rawB !== null && rawB !== undefined && rawB !== '' && Number.isFinite(Number(rawB));
                    const hasT = rawT !== null && rawT !== undefined && rawT !== '' && Number.isFinite(Number(rawT));
                    let elev = null;
                    if (hasB || hasT) {
                        const surfE = surfaceAt(circles[0].x, circles[0].y, Number.POSITIVE_INFINITY, regLvl).e;
                        elev = {
                            bottom: hasB ? Math.min(Number(rawB), surfE) : null,
                            top: hasT ? Math.max(Number(rawT), surfE) : null
                        };
                    }
                    affected += this._applyAoESnowEffect(store, circles, finalDmg, elev, regLvl);
                }
            }
        }
        // If the spell has no AoE template (single-target), record damage types on targets
        // (for ALL types including psychic/force) and interact with snow when snow-reactive
        if (!handledAoE && (rollDmgTypes.length || (rollDmgType && _isSnowReactiveType(rollDmgType)))) {
            const targetList = Array.isArray(targets) && targets.length
                ? targets
                : (game?.user?.targets ? [...game.user.targets] : []);
            const snowReactive = Boolean(rollDmgType && _isSnowReactiveType(rollDmgType));
            for (const rawTok of targetList) {
                const tok = rawTok?.object ?? rawTok;
                if (!tok?.center)
                    continue;
                if (tok.id && rollDmgTypes.length)
                    this._recordDamageTypes(tok.id, rollDmgTypes);
                if (snowReactive)
                    this._interactSnowOnDamage(tok, rollDmgType, 0.65);
            }
        }
        return affected;
    }
    /** Pool grows beneath a dying creature (failed death saving throw). */
    _deathPoolGrowth(token, fails) {
        const store = this.getStore();
        if (!store || !token?.center)
            return;
        // stealth gate: a hidden dying creature must not give away its position via a pool
        // (trails/drips already had this gate, whereas this path was missing it)
        if (token.document?.hidden)
            return;
        const doc = token.document;
        const tLevel = doc?.level ?? currentLevelId();
        const zoneMode = bloodZoneModeAt(token.center.x, token.center.y, tLevel);
        if (zoneMode === 'none')
            return; // no-blood zone
        const zoneNw = zoneMode === 'tracked' ? { nw: 1 } : {};
        const tsize = tsizeOf(doc);
        const surf = surfaceAt(token.center.x, token.center.y, elevOf(doc), tLevel);
        const activeLvl = surf.lvl ?? tLevel;
        const rawHex = hexOf(token);
        const absorbed = absorbBloodIntoSnow(store, token.center.x, token.center.y, tsize * 0.7, surf.e, rawHex, null, activeLvl);
        const poolS = tsize * (0.55 + Math.min(3, fails) * 0.18) * (absorbed ? absorbed.sizeK : 1);
        const st = store.add([store.createStain({
                t: STAIN.POOL,
                x: token.center.x, y: token.center.y,
                s: poolS,
                r: Math.random() * Math.PI * 2,
                a: 0.9,
                c: absorbed ? absorbed.color : rawHex,
                d: 500,
                f: 450,
                g: 1,
                T: worldTime(),
                ...zoneNw,
                w: wallProfile(token.center, poolS * 1.3, activeLvl), // canonical radius matching wall revalidation
                ...(surf.tid ? { e: surf.e, tid: surf.tid } : { e: surf.e }),
                ...(activeLvl ? { lvl: activeLvl } : {})
            })]);
        // push auto-blood onto the brush undo stack: CTRL+Z on a layer without native undo
        // history removes the pool (in combat, native history is usually non-empty so undo
        // bypasses us — a deliberate scope limit of this feature)
        if (st.length)
            pushBloodOp('remove', st);
        if (settingGet('bloodBloodied', true))
            addTokenBlood(token, 0.15, { color: rawHex });
    }
    _spawnHit(token, impact, dead, dir, explicitDmgType = undefined) {
        const store = this.getStore();
        if (!store)
            return;
        // stealth gate: hitting an invisible creature must not reveal its exact coordinates
        // and nature (blood color = creature type) via splats and bursts —
        // trails/drips already had this gate, whereas this path was missing it
        if (token.document?.hidden)
            return;
        const doc = token.document;
        const tLevel = doc?.level ?? currentLevelId();
        const tsize = tsizeOf(doc);
        // zone: none suppresses generation; tracked marks stains rain-proof (nw)
        const zoneMode = bloodZoneModeAt(token.center.x, token.center.y, tLevel);
        if (zoneMode === 'none')
            return;
        const zoneNw = zoneMode === 'tracked' ? { nw: 1 } : {};
        // damage types → bloodless gate & blood character (necrosis/acid/bludgeoning): types come
        // from dnd5e/midi workflow while fresh (same TTL as hit direction), otherwise fall back
        // to the neutral profile so stale damage types never stick to a token forever
        const dmgTypes = explicitDmgType !== undefined
            ? _normalizeDamageTypes(explicitDmgType)
            : this._popDamageTypes(token.id);
        const snowDmgType = _selectSnowDamageType(dmgTypes);
        if (explicitDmgType === undefined && snowDmgType) {
            this._interactSnowOnDamage(token, snowDmgType, impact, dir);
        }
        if (isBloodlessDamage(dmgTypes))
            return;
        const profile = settingGet('bloodDamageProfiles', true) ? _selectBloodProfile(dmgTypes) : PROFILE_DEFAULT;
        const rawHex = _bloodHex(token, profile);
        // tone preset: grimdark is gorier, family is more restrained
        const tone = _tonePreset();
        const violence = Math.max(1, Math.min(10, settingGet('bloodViolence', 3) + tone.violenceK));
        const scale = settingGet('bloodScale', 1);
        const cx = token.center.x, cy = token.center.y;
        // blood lands on the surface BENEATH the token: onto a tile below its elevation
        // (sticking to that elevation's layer), or onto the floor if no tile is present
        const surf = surfaceAt(cx, cy, elevOf(doc), tLevel);
        const surface = surf.e;
        const activeLvl = surf.lvl ?? tLevel;
        const lvlProp = activeLvl ? { lvl: activeLvl } : {};
        const tid = surf.tid ? { tid: surf.tid } : {};
        const absorbed = absorbBloodIntoSnow(store, cx, cy, tsize * 0.65, surface, rawHex, null, activeLvl);
        const hex = absorbed ? absorbed.color : rawHex;
        const snowSizeK = absorbed ? absorbed.sizeK : 1;
        const baseSize = tsize * (0.5 + impact * 0.8) * scale * profile.vol * snowSizeK;
        // a cauterized body barely splatters: cap splat count tightly
        const splatsCap = profile.vol < 0.6 ? 2 : 99;
        const stains = [];
        const scatter = tsize * 0.22;
        const splats = Math.min(splatsCap, 1 + Math.round((violence / 3) * (0.5 + impact)) + (dead ? 1 : 0));
        // all splats of a single hit share ONE wall profile (center + radius) —
        // the move polygon is built once instead of 2–5 times per hit (each build runs a
        // full scene wall polygon computation costing milliseconds on wall-heavy maps)
        const wSplat = wallProfile(token.center, baseSize * 1.4, activeLvl);
        // spawn schedule: synchronized with particle burst flight
        let d = 200 + Math.random() * 120;
        const wt = worldTime();
        for (let i = 0; i < splats; i++) {
            stains.push(store.createStain({
                t: STAIN.SPLAT,
                x: cx + (Math.random() - 0.5) * 2 * scatter,
                y: cy + (Math.random() - 0.5) * 2 * scatter,
                s: baseSize * (0.7 + Math.random() * 0.55),
                r: Math.random() * TAU,
                a: Math.min(0.95, 0.7 + impact * 0.25),
                c: hex,
                d: Math.round(d),
                f: 120,
                T: wt,
                ...zoneNw,
                e: surface,
                ...tid,
                ...lvlProp,
                w: wSplat
            }));
            d += 60 + Math.random() * 140;
        }
        if (dir) {
            stains.push(store.createStain({
                t: STAIN.SPLASH,
                x: cx, y: cy,
                s: baseSize * 1.5,
                r: Math.atan2(cy - dir.y, cx - dir.x),
                a: 0.9,
                c: hex,
                d: Math.round(300 + Math.random() * 120),
                f: 150,
                T: wt,
                ...zoneNw,
                e: surface,
                ...tid,
                ...lvlProp,
                w: wallProfile(token.center, baseSize * 1.9, activeLvl)
            }));
            // back-splatter: spray rebounds toward the attacker — a small cone facing them
            // right AT THE VICTIM (fixed offset from the body rather than attack distance,
            // otherwise a sniper 20 squares away would paint empty space behind the corpse)
            if (settingGet('bloodBackSplash', true)) {
                const ddx = dir.x - cx, ddy = dir.y - cy;
                const dl = Math.hypot(ddx, ddy) || 1;
                stains.push(store.createStain({
                    t: STAIN.SPLASH,
                    x: cx + (ddx / dl) * tsize * 0.18,
                    y: cy + (ddy / dl) * tsize * 0.18,
                    s: baseSize * 0.7,
                    r: Math.atan2(ddy, ddx), // toward the attacker
                    a: 0.72,
                    c: hex,
                    d: Math.round(160 + Math.random() * 100),
                    f: 120,
                    T: wt,
                    ...zoneNw,
                    e: surface,
                    ...tid,
                    ...lvlProp,
                    w: wallProfile(token.center, baseSize * 1.1, activeLvl)
                }));
            }
            // cast-off: droplet chain along the weapon SWING arc on a killing blow —
            // tracing the strike trajectory, not just the point of impact
            if (dead && settingGet('bloodCastOff', true) && profile.vol >= 0.6) {
                const swingBase = Math.atan2(cy - dir.y, cx - dir.x) + Math.PI / 2;
                const arcN = 3 + Math.round(Math.random() * 2);
                for (let i = 0; i < arcN; i++) {
                    const a = swingBase + (i / arcN) * Math.PI * (Math.random() < 0.5 ? 1 : -1);
                    const dist = tsize * (0.75 + Math.random() * 0.5);
                    stains.push(store.createStain({
                        t: STAIN.DROPLETS,
                        x: cx + Math.cos(a) * dist,
                        y: cy + Math.sin(a) * dist,
                        s: baseSize * (0.22 + Math.random() * 0.14),
                        r: a,
                        a: 0.7,
                        c: hex,
                        d: Math.round(340 + i * 60 + Math.random() * 90),
                        f: 120,
                        T: wt,
                        ...zoneNw,
                        e: surface,
                        ...tid,
                        ...lvlProp
                    }));
                }
            }
        }
        if (violence >= (tone.dropletGate ?? 6) && !dead) {
            const dropS = baseSize * 0.7;
            stains.push(store.createStain({
                t: STAIN.DROPLETS,
                x: cx + (Math.random() - 0.5) * scatter,
                y: cy + (Math.random() - 0.5) * scatter,
                s: dropS,
                r: Math.random() * TAU,
                a: 0.8,
                c: hex,
                d: Math.round(380 + Math.random() * 250),
                f: 120,
                T: wt,
                ...zoneNw,
                e: surface,
                ...tid,
                ...lvlProp,
                w: wallProfile(token.center, dropS * 1.3, activeLvl) // droplets also respect walls
            }));
        }
        if (dead && settingGet('bloodDeathPool', true)) {
            const poolS = tsize * (1.25 + Math.random() * 0.5) * scale * (profile.vol >= 1 ? 1 : 0.7);
            stains.push(store.createStain({
                t: STAIN.POOL,
                x: cx, y: cy,
                s: poolS,
                r: Math.random() * TAU,
                a: 0.95,
                c: hex,
                d: Math.round(420 + Math.random() * 220),
                f: 550,
                g: 1,
                T: wt,
                ...zoneNw,
                e: surface,
                ...tid,
                ...lvlProp,
                w: wallProfile(token.center, poolS * 1.3, activeLvl)
            }));
        }
        // wall drips: spray rays probe for the nearest wall — placing a vertical DRIP
        // right on the wall line (top-down walls are lines, so blood ON a wall renders directly along it)
        if (settingGet('bloodWallDrips', true) && profile.vol >= 0.6 && (violence >= 4 || dead)) {
            this._wallDrips(store, stains, token, { cx, cy, baseSize, dir, dead, hex, wt, zoneNw, levelId: activeLvl });
        }
        // cosmetic spray burst — played locally on each client; density scales with
        // both violence and hit impact (previously scaled only with violence)
        if (settingGet('bloodParticles', true)) {
            playBurst({
                sceneId: store.sceneId,
                x: cx, y: cy,
                dir: dir ? Math.atan2(cy - dir.y, cx - dir.x) : null,
                color: hex,
                size: baseSize,
                count: Math.round((36 + violence * 9) * (0.55 + impact * 0.9) * profile.burst),
                seed: mintSeed(),
                elevation: surface,
                level: activeLvl
            });
        }
        store.add(stains);
        // push auto-blood onto the undo stack (see _deathPoolGrowth — same scope limit)
        if (stains.length)
            pushBloodOp('remove', stains);
        // collateral splatter: nearby tokens (and melee attackers) get sprayed with the victim's blood
        if (settingGet('bloodBloodied', true) && settingGet('bloodNearbySplash', true) && profile.vol > 0) {
            this.splashNearbyTokens(token, {
                impact,
                dead,
                dir,
                color: rawHex,
                profileVol: profile.vol,
                violence,
                scale,
                level: activeLvl
            });
        }
        // corpse imprint: opt-in silhouette tile decal beneath the slain token (GM side)
        if (dead)
            maybeCorpseImprint(token);
    }
    /**
     * Collateral blood splatter onto nearby tokens when blood sprays from a wound or kill.
     * Respects strike direction (stronger along the exit spray cone and back-splash toward
     * melee attackers), distance falloff, elevation/level isolation, blood zones, and solid walls.
     * Applies the victim's blood color so killing a green-blooded monster stains bystanders green.
     */
    splashNearbyTokens(source, { impact = 0.6, dead = false, dir = null, sprayAngle = null, color = null, profileVol = 1, violence = null, scale = null, level = null, maxGain = null, dedupe = true } = {}) {
        const out = [];
        if (!game.user?.isGM || !bloodEnabled())
            return out;
        if (!settingGet('bloodBloodied', true) || !settingGet('bloodNearbySplash', true))
            return out;
        const volNum = Number(profileVol);
        if (Number.isFinite(volNum) && volNum <= 0)
            return out;
        if (!source)
            return out;
        const grid = Number(canvas?.grid?.size) || 100;
        const isToken = Boolean(source.center && source.document);
        if (isToken && (source.document?.hidden || bloodDisabled(source)))
            return out;
        const sx = isToken ? Number(source.center.x) : Number(source.x ?? source.center?.x);
        const sy = isToken ? Number(source.center.y) : Number(source.y ?? source.center?.y);
        if (!Number.isFinite(sx) || !Number.isFinite(sy))
            return out;
        const srcDoc = isToken ? source.document : null;
        const srcId = source.id ?? srcDoc?.id ?? null;
        const srcSize = isToken ? tsizeOf(srcDoc, grid) : Math.max(grid * 0.5, Number(source.size) || grid);
        const srcElev = isToken ? elevOf(srcDoc) : (Number.isFinite(Number(source.elevation)) ? Number(source.elevation) : 0);
        const normLevelId = (lv) => {
            if (typeof lv === 'string' && lv)
                return lv;
            if (lv && typeof lv === 'object' && typeof lv.id === 'string' && lv.id)
                return lv.id;
            return null;
        };
        const srcLvl = normLevelId(level) ?? (srcDoc ? _docLevelId(srcDoc) : normLevelId(source.level)) ?? currentLevelId();
        const tone = _tonePreset();
        const effViolence = clamp(Number.isFinite(Number(violence)) && violence !== null
            ? Number(violence)
            : (settingGet('bloodViolence', 3) + tone.violenceK), 1, 10);
        const effScale = clamp(Number.isFinite(Number(scale)) && scale !== null ? Number(scale) : settingGet('bloodScale', 1), 0.4, 2.5);
        const clampedImpact = clamp(Number(impact) || 0, 0.05, 1);
        if (!dead && clampedImpact < 0.25)
            return out; // light scratches do not splatter bystanders
        const effVol = Number.isFinite(volNum) ? volNum : 1;
        const splashColor = color ?? (isToken ? hexOf(source) : null);
        let hasDir = false;
        let awayAngle = 0;
        if (sprayAngle !== null && Number.isFinite(Number(sprayAngle))) {
            hasDir = true;
            awayAngle = Number(sprayAngle);
        }
        else if (dir && Number.isFinite(Number(dir.x)) && Number.isFinite(Number(dir.y))) {
            const adx = sx - Number(dir.x);
            const ady = sy - Number(dir.y);
            if (adx * adx + ady * ady > 1) {
                hasDir = true;
                awayAngle = Math.atan2(ady, adx);
            }
        }
        const unit = Math.max(grid, srcSize * 0.85);
        const violenceK = 0.84 + (effViolence - 1) * 0.05;
        const scaleK = clamp(Math.sqrt(effScale), 0.65, 1.45);
        const volSqrt = Math.sqrt(clamp(effVol, 0.2, 1.8));
        const omniReach = unit * (dead ? (0.62 + clampedImpact * 0.28) : (0.34 + clampedImpact * 0.24)) * violenceK * scaleK * volSqrt;
        const maxPossibleReach = omniReach * 1.42;
        const baseGain = (dead ? (0.13 + clampedImpact * 0.08) : (0.06 + clampedImpact * 0.06))
            * (0.85 + effViolence * 0.04)
            * clamp(effVol, 0.25, 1.3);
        const gainCap = maxGain !== null && Number.isFinite(Number(maxGain))
            ? clamp(Number(maxGain), 0.04, 0.45)
            : (dead ? 0.25 : 0.14);
        // Collateral splatter alone never drenches a bystander like a fatal self-wound (~3.3 spatters at default violence)
        const collateralCap = clamp(0.36 + effViolence * 0.02, 0.36, 0.52);
        const backSplashOn = settingGet('bloodBackSplash', true);
        const maxElevDiff = dead ? 12 : 8;
        const srcR = srcSize * 0.5;
        const now = Date.now();
        if (this._recentCollateral.size > 64) {
            for (const [k, rec] of this._recentCollateral) {
                if (now - rec.at > COLLATERAL_DEDUPE_MS * 2)
                    this._recentCollateral.delete(k);
            }
        }
        for (const other of canvas.tokens?.placeables ?? []) {
            if (!other || other === source || other.destroyed)
                continue;
            if (srcId && other.id === srcId)
                continue;
            const oDoc = other.document;
            if (!oDoc || oDoc.hidden || !other.center)
                continue;
            const otherLvl = _docLevelId(oDoc);
            if (srcLvl && otherLvl && srcLvl !== otherLvl)
                continue;
            const elevDiff = Math.abs(elevOf(oDoc) - srcElev);
            if (elevDiff > maxElevDiff)
                continue;
            const ox = Number(other.center.x);
            const oy = Number(other.center.y);
            if (!Number.isFinite(ox) || !Number.isFinite(oy))
                continue;
            const dx = ox - sx;
            const dy = oy - sy;
            const centerDist = Math.hypot(dx, dy);
            const othR = tsizeOf(oDoc, grid) * 0.5;
            const edgeDist = Math.max(0, centerDist - srcR - othR);
            if (edgeDist > maxPossibleReach)
                continue;
            let dirReachMult = 1.0;
            let dirStrength = 0.95;
            if (hasDir && centerDist > 1) {
                const ang = Math.atan2(dy, dx);
                const cosAway = Math.cos(ang - awayAngle);
                if (cosAway >= 0) {
                    const f = Math.pow(cosAway, 1.5);
                    dirReachMult = 1 + 0.40 * f;
                    dirStrength = 0.78 + 0.52 * f;
                }
                else {
                    const backAlign = -cosAway;
                    if (backSplashOn) {
                        dirReachMult = 1 + (dead ? 0.10 : 0.06) * Math.pow(backAlign, 1.6);
                        dirStrength = 0.78 + 0.22 * Math.pow(backAlign, 1.5);
                    }
                    else {
                        dirReachMult = 1 - 0.35 * backAlign;
                        dirStrength = 0.78 - 0.35 * backAlign;
                    }
                }
            }
            const effectiveReach = omniReach * dirReachMult;
            if (edgeDist > effectiveReach)
                continue;
            if (bloodZoneModeAt(ox, oy, otherLvl) === 'none')
                continue;
            if (isSplashBlockedByWall(sx, sy, ox, oy, srcLvl))
                continue;
            const normDist = clamp(edgeDist / Math.max(1, effectiveReach), 0, 1);
            const falloff = Math.pow(1 - normDist, 1.25);
            const elevFactor = elevDiff > 0 ? Math.max(0.45, 1 - elevDiff / (maxElevDiff * 1.6)) : 1;
            const rawGain = Math.min(gainCap, baseGain * dirStrength * falloff * elevFactor);
            if (rawGain < 0.04)
                continue;
            let applyGain = rawGain;
            if (dedupe && srcId && other.id) {
                const dedupeKey = `${srcId}|${other.id}`;
                const prev = this._recentCollateral.get(dedupeKey);
                if (prev && now - prev.at < COLLATERAL_DEDUPE_MS) {
                    const deltaGain = rawGain - prev.gain;
                    if (deltaGain < 0.025)
                        continue;
                    applyGain = deltaGain;
                    this._recentCollateral.set(dedupeKey, { at: now, gain: rawGain });
                }
                else {
                    this._recentCollateral.set(dedupeKey, { at: now, gain: rawGain });
                }
            }
            const curCoat = getTokenBlood(other);
            if (curCoat >= collateralCap)
                continue;
            const room = collateralCap - curCoat;
            const damp = curCoat > 0 ? clamp(0.45 + 0.55 * (room / collateralCap), 0.45, 1) : 1;
            applyGain = Math.min(applyGain * damp, room);
            if (applyGain < 0.025)
                continue;
            addTokenBlood(other, applyGain, splashColor ? { color: splashColor } : {});
            out.push({ token: other, gain: applyGain, color: typeof splashColor === 'string' ? splashColor : null });
        }
        return out;
    }
    /**
     * Wall drips: up to 3 rays from the impact center (toward the attacker / along a cone)
     * probe for the nearest wall; at each hit point a DRIP is minted — an elongated
     * vertical streak (local +Y points down, r=0).
     */
    _wallDrips(store, out, token, { cx, cy, baseSize, dir, dead, hex, wt, zoneNw = {}, levelId = null }) {
        const targetLvl = levelId ?? token?.document?.level ?? currentLevelId();
        const maxD = baseSize * 2.4;
        const angles = [];
        if (dir) {
            const back = Math.atan2(dir.y - cy, dir.x - cx); // spray flies TOWARD the attacker
            angles.push(back, back + 0.6, back - 0.6);
        }
        else {
            for (let i = 0; i < 3; i++)
                angles.push(Math.random() * TAU);
        }
        let minted = 0;
        for (const a of angles) {
            if (minted >= (dead ? 3 : 2))
                break;
            const hit = wallRayHit(cx, cy, a, maxD, targetLvl);
            if (!hit)
                continue;
            // drip starts slightly in front of the wall (2-3 px toward the victim) and runs DOWNWARD
            const surf2 = surfaceAt(hit.x, hit.y, elevOf(token.document), targetLvl);
            const activeLvl = surf2.lvl ?? targetLvl;
            out.push(store.createStain({
                t: STAIN.DRIP,
                x: hit.x - Math.cos(a) * 3,
                y: hit.y - Math.sin(a) * 3 + baseSize * 0.06,
                s: Math.max(40, baseSize * (0.5 + Math.random() * 0.3)),
                r: 0, // local +Y = down: gravity
                a: 0.85,
                c: hex,
                d: Math.round(420 + minted * 120 + Math.random() * 140),
                f: 200,
                T: wt,
                ...zoneNw,
                e: surf2.e,
                ...(surf2.tid ? { tid: surf2.tid } : {}),
                ...(activeLvl ? { lvl: activeLvl } : {})
            }));
            minted++;
        }
    }
    /* ------------------------------ movement ------------------------------ */
    _onPreUpdateToken(doc, changes, options = {}) {
        if (!game.user.isGM || !bloodEnabled())
            return;
        // hook is global: tokens may move in ANY loaded scene (automation, co-GM) —
        // footprints from another scene must not stamp onto the active canvas
        if (doc.scene && doc.scene.id !== canvas.scene?.id)
            return;
        const crossLevel = Boolean(changes.level && doc.level && changes.level !== doc.level);
        if (crossLevel) {
            this._lastPos.delete(doc.id);
            if (doc.hidden)
                return;
            this._checkWaterWash(doc, changes, options, true);
            if (resolveMoveAction(doc, changes, options) === 'teleport') {
                this._trail.snowTeleportDents(doc, changes, options);
            }
            return;
        }
        let cachedMoveAction = null;
        const getMoveAction = () => {
            if (cachedMoveAction === null)
                cachedMoveAction = resolveMoveAction(doc, changes, options);
            return cachedMoveAction;
        };
        // Vertical fall / flight takeoff & landing / in-place pivot snow reactions
        if (!doc.hidden) {
            const store = this.getStore();
            if (store && store.snowCount() > 0) {
                const grid = canvas?.grid?.size ?? 100;
                const tsize = tsizeOf(doc, grid);
                const hw = (Math.abs(doc.width ?? 1) * grid) / 2;
                const hh = (Math.abs(doc.height ?? 1) * grid) / 2;
                const cx = (changes.x ?? doc.x) + hw;
                const cy = (changes.y ?? doc.y) + hh;
                const lvlId = changes.level ?? doc.level ?? currentLevelId();
                const elev0 = elevOf(doc);
                const hasElevChange = changes.elevation !== undefined && Number.isFinite(Number(changes.elevation));
                const elev1 = hasElevChange ? Number(changes.elevation) : elev0;
                if (hasElevChange) {
                    const moveAct = getMoveAction();
                    const lazyNoEffects = Boolean(doc && !doc.actorLink && doc.isLazyDelta && !hasLazyDeltaOverrides(doc, { effectsOnly: true }));
                    const isFall = Boolean(options?.fall === true
                        || (lazyNoEffects
                            ? doc?.baseActor?.statuses?.has?.('falling')
                            : (doc?.actor?.statuses?.has?.('falling') || (typeof doc?.hasStatusEffect === 'function' && doc.hasStatusEffect('falling'))))
                        || doc?.statuses?.has?.('falling'));
                    const drop = elev0 - elev1;
                    const landSurfE = surfaceAt(cx, cy, elev1, lvlId).e;
                    // Falling from height (>= 10 ft) onto ground or elevated surface snow blasts a deep impact crater!
                    if (drop >= 10 && (isFall || moveAct !== 'fly') && Math.abs(elev1 - landSurfE) <= 0.51) {
                        blastSnowAt(store, cx, cy, tsize * Math.min(1.6, 0.85 + drop * 0.025), Math.min(1.6, 0.75 + drop * 0.03), null, elev1, {
                            proneImprint: true,
                            level: lvlId
                        });
                    }
                    else if (!isFall && moveAct === 'fly') {
                        const minElev = Math.min(elev0, elev1);
                        const maxElev = Math.max(elev0, elev1);
                        const surfE = surfaceAt(cx, cy, minElev, lvlId).e;
                        if (minElev <= surfE + 0.5 && maxElev >= surfE + 5) {
                            // Wingbeat downdraft on takeoff/landing scatters snow dust & compresses drift
                            blastSnowAt(store, cx, cy, tsize * 0.95, 0.55, null, minElev, { level: lvlId });
                        }
                    }
                }
                // In-place rotation >= 45 deg on snow raises a lightweight cosmetic snow puff (0 DB writes)
                if (changes.x === undefined && changes.y === undefined && changes.rotation !== undefined && settingGet('bloodStepPuffs', true)) {
                    const dRot = Math.abs((((Number(changes.rotation) - (Number(doc.rotation) || 0)) + 540) % 360) - 180);
                    if (dRot >= 45) {
                        const now = Date.now();
                        if (now - (this._lastSnowPuffMap.get(doc.id) ?? 0) >= 380) {
                            const lv = snowLevelAt(store, cx, cy, elev1, null, lvlId);
                            if (lv >= 2) {
                                this._lastSnowPuffMap.set(doc.id, now);
                                try {
                                    spawnStepPuff({
                                        x: cx, y: cy, color: SNOW_COLOR, material: 2, seed: mintSeed(),
                                        size: tsize * 0.75, dir: (Number(changes.rotation) || 0) * (Math.PI / 180),
                                        elevation: elev1, level: lvlId
                                    });
                                }
                                catch { /* cosmetic only */ }
                            }
                        }
                    }
                }
            }
        }
        if (changes.x === undefined && changes.y === undefined)
            return;
        if (Math.abs((changes.x ?? doc.x) - doc.x) < 0.5 && Math.abs((changes.y ?? doc.y) - doc.y) < 0.5)
            return;
        // hidden tokens leave no player-visible tracks: footprints/smears are synced
        // while puffs are client-side — an invisible creature would reveal itself out of thin air
        // (if an invisible trail is desired, the GM can paint it with the brush)
        if (doc.hidden)
            return;
        // stationary bleeding checks whether the token is standing still: record pose on every move
        this._lastPos.set(doc.id, { x: changes.x ?? doc.x, y: changes.y ?? doc.y, at: Date.now() });
        // Fast skip: clean soles + non-bleeding token cannot wash, drip, or leave footprints
        // unless there is at least one stain/snow record near the movement path.
        // Checking the store spatial index first avoids expensive resolveMoveAction() /
        // resolveSupportingSurface() lookups on every ordinary walk step across clean ground.
        const hasSoles = this._trail.hasSoles(doc.id);
        const bleeding = isBleeding(doc.object);
        if (!hasSoles && !bleeding && getTokenBlood(doc) <= 0) {
            const store = this.getStore();
            if (!store || !store.stains?.length)
                return;
            if (typeof store.queryCircle === 'function') {
                const grid = canvas?.grid?.size ?? 100;
                const tsize = tsizeOf(doc, grid);
                const hw = (Math.abs(doc.width ?? 1) * grid) / 2;
                const hh = (Math.abs(doc.height ?? 1) * grid) / 2;
                const sx0 = doc.x + hw;
                const sy0 = doc.y + hh;
                const sx1 = (changes.x ?? doc.x) + hw;
                const sy1 = (changes.y ?? doc.y) + hh;
                const dist = Math.hypot(sx1 - sx0, sy1 - sy0);
                if (dist <= 1600) {
                    const queryR = Math.max(tsize * 0.45, grid * 0.55) + (store.snowCount() > 0 ? 48 : 16);
                    const near = store.queryCircle((sx0 + sx1) * 0.5, (sy0 + sy1) * 0.5, dist * 0.5 + queryR);
                    if (!near.length)
                        return;
                }
            }
        }
        const moveAction = getMoveAction();
        this._checkWaterWash(doc, changes, options, false, moveAction);
        // a bleeding token does not need footprints: the bleeding trail already marks its path,
        // and per-step puffs made wounded movement visually noisy (smears + prints + fountains).
        // However, if a wounded creature crawls or is dragged through snow, its snow furrow still carves.
        if (!bleeding || moveAction === 'teleport' || moveAction === 'jump') {
            this._trail.footprints(doc, changes, options, { moveAction });
        }
        else if (isCrawlingOrDragged(doc)) {
            this._trail.snowDragFurrow(doc, changes, options, { moveAction });
        }
        else if ((this.getStore()?.snowCount?.() ?? 0) > 0) {
            // A wounded creature wading through snow still carves snow tracks/trenches soaked with its blood
            this._trail.footprints(doc, changes, options, { snowOnly: true, moveAction });
        }
        this._trail.bleedingTrail(doc, changes, options, { moveAction }); // bleeding trail of wounded tokens
    }
    /**
     * Wild Canvas integration: walking through (or landing in) water washes persisted
     * blood off the token and cleans its soles. Flying tokens pass dry above the surface.
     */
    _checkWaterWash(doc, changes, options = {}, crossLevel = false, moveActionOverride = null) {
        // Fast skip: if the token has neither dirty soles nor bloodied coat, water washing is a no-op
        // (avoids 5+ Wild Canvas surface probes and ~30 Foundry settings.get calls on every clean walk step).
        if (!this._trail.hasSoles(doc.id) && getTokenBlood(doc) <= 0)
            return;
        if (!isWildCanvasActive())
            return;
        const scene = doc?.scene ?? doc?.parent ?? canvas?.scene;
        if (!scene)
            return;
        const moveAction = moveActionOverride ?? resolveMoveAction(doc, changes, options);
        if (moveAction === 'fly')
            return;
        const grid = canvas?.grid?.size ?? 100;
        const tsize = tsizeOf(doc, grid);
        const hw = (Math.abs(doc.width ?? 1) * grid) / 2;
        const hh = (Math.abs(doc.height ?? 1) * grid) / 2;
        const x0 = Number(doc.x) || 0;
        const y0 = Number(doc.y) || 0;
        const x1 = changes.x !== undefined ? Number(changes.x) : x0;
        const y1 = changes.y !== undefined ? Number(changes.y) : y0;
        const cx0 = x0 + hw, cy0 = y0 + hh;
        const cx1 = x1 + hw, cy1 = y1 + hh;
        const dist = Math.hypot(cx1 - cx0, cy1 - cy0);
        const lvl0 = doc?.level ?? currentLevelId();
        const lvl1 = changes?.level ?? lvl0;
        const elev0 = elevOf(doc);
        const elev1 = Number.isFinite(Number(changes?.elevation)) ? Number(changes.elevation) : elev0;
        const scheduleWash = (delayMs) => {
            this._trail.clearSoles(doc.id);
            if (getTokenBlood(doc) <= 0)
                return;
            if (delayMs > 0) {
                const tm = setTimeout(() => {
                    this._hitTimers.delete(tm);
                    if (doc.scene && doc.scene.id !== canvas?.scene?.id)
                        return;
                    clearTokenBlood(doc);
                }, delayMs);
                this._hitTimers.add(tm);
            }
            else {
                clearTokenBlood(doc);
            }
        };
        if (moveAction === 'jump' || moveAction === 'teleport' || crossLevel) {
            if (!isElevationAtWaterLevel(elev1, scene, lvl1))
                return;
            if (!isWildCanvasWaterAt(scene, cx1, cy1, lvl1))
                return;
            let delayMs = 0;
            if (moveAction === 'jump' && options?.animate !== false && dist >= 4) {
                const jumpMs = computeJumpDurationMs(dist, grid, Number(options?.animation?.duration));
                delayMs = Math.round(jumpMs * JUMP_LAND_T);
            }
            scheduleWash(delayMs);
            return;
        }
        // Ground movement: sample along the path so even wading through a narrow stream washes the token
        const step = Math.max(grid * 0.45, tsize * 0.45);
        const n = Math.min(64, Math.max(1, Math.ceil(dist / Math.max(1, step))));
        let moveDurationMs = 0;
        if (options?.animate !== false && dist >= 1) {
            const explicit = Number(options?.animation?.duration);
            if (Number.isFinite(explicit) && explicit >= 0) {
                moveDurationMs = explicit;
            }
            else {
                try {
                    if (typeof getTokenMovementSetting === 'function' && getTokenMovementSetting('walk')) {
                        const walkMs = computeWalkDurationMs(dist, grid, undefined, { token: doc?.object ?? doc });
                        if (Number.isFinite(walkMs) && walkMs > 0)
                            moveDurationMs = Math.round(walkMs);
                    }
                }
                catch { /* fallback below */ }
                if (moveDurationMs <= 0) {
                    const speed = Number(options?.animation?.movementSpeed) || 6;
                    moveDurationMs = Math.round(((dist / grid) / Math.max(1, speed)) * 1000);
                }
            }
        }
        for (let i = 0; i <= n; i++) {
            const f = i / n;
            const px = cx0 + (cx1 - cx0) * f;
            const py = cy0 + (cy1 - cy0) * f;
            const elev = elev0 + (elev1 - elev0) * f;
            if (!isElevationAtWaterLevel(elev, scene, lvl1))
                continue;
            if (isWildCanvasWaterAt(scene, px, py, lvl1)) {
                scheduleWash(moveDurationMs > 0 ? Math.round(f * moveDurationMs) : 0);
                return;
            }
        }
    }
    /* --------------------- periodic blood emission --------------------- */
    /**
     * A bleeding token periodically emits blood while standing still:
     * status bleeding drips at its own cadence (bloodBleedInterval, after standing
     * at least BLEED_STAND_MS — moving tokens already leave a trail, so dripping while
     * moving would double-emit), while deep wounds follow legacy semantics (standing
     * WOUND_STAND_MS, droplets/small pool every WOUND_DRIP_EVERY_MS). GM-side poll
     * every DRIP_TICK_MS; writes go through the standard store pipeline.
     */
    _stationaryDrip() {
        if (!game.user.isGM || !bloodEnabled() || !settingGet('bloodStationary', true))
            return;
        if (settingGet('bloodOnlyInCombat', false) && !game.combat?.started)
            return;
        const store = this.getStore();
        if (!store)
            return;
        const now = Date.now();
        const grid = canvas.grid?.size ?? 100;
        const statusOn = statusBleedOn();
        const statusEvery = Math.max(3, Number(settingGet('bloodBleedInterval', 6)) || 6) * 1000;
        for (const token of canvas.tokens?.placeables ?? []) {
            const doc = token?.document;
            if (!doc || doc.hidden || bloodDisabled(token))
                continue;
            if (isDeadDoc(doc))
                continue; // corpses do not drip forever: their terminal state is the death pool
            const hasStatus = statusOn && hasBleedStatus(token);
            const depth = woundDepth(token);
            // barely-bloodied tokens without a bleed status do not drip — only status-bleeding or deeply wounded
            if (!hasStatus && depth < 0.5)
                continue;
            const every = hasStatus ? statusEvery : WOUND_DRIP_EVERY_MS;
            if (now - (this._lastDrip.get(doc.id) ?? 0) < every)
                continue;
            const last = this._lastPos.get(doc.id);
            if (!last || Math.abs(last.x - doc.x) > 1 || Math.abs(last.y - doc.y) > 1) {
                this._lastPos.set(doc.id, { x: doc.x, y: doc.y, at: now }); // new position — reset stationarity timer
                continue;
            }
            if (now - last.at < (hasStatus ? BLEED_STAND_MS : WOUND_STAND_MS))
                continue;
            const tLevel = doc?.level ?? currentLevelId();
            const tsize = tsizeOf(doc, grid);
            // zone: none suppresses generation; tracked marks drips rain-proof (nw)
            const zoneMode = bloodZoneModeAt(token.center.x, token.center.y, tLevel);
            if (zoneMode === 'none')
                continue;
            const surf = surfaceAt(token.center.x, token.center.y, elevOf(doc), tLevel);
            const activeLvl = surf.lvl ?? tLevel;
            const dx = token.center.x + (Math.random() - 0.5) * tsize * 0.35;
            const dy = token.center.y + (Math.random() - 0.5) * tsize * 0.35;
            const rawHex = hexOf(token);
            const absorbed = absorbBloodIntoSnow(store, dx, dy, tsize * 0.5, surf.e, rawHex, null, activeLvl);
            store.add([store.createStain({
                    t: Math.random() < 0.35 ? STAIN.POOL : STAIN.DROPLETS,
                    x: dx,
                    y: dy,
                    s: tsize * (0.16 + depth * 0.2 + Math.random() * 0.08) * (absorbed ? absorbed.sizeK : 1),
                    r: Math.random() * TAU,
                    a: Math.min(0.85, (0.4 + depth * 0.35) * (absorbed ? absorbed.alphaK : 1)),
                    c: absorbed ? absorbed.color : rawHex,
                    d: Math.round(200 + Math.random() * 400),
                    f: 400,
                    ...(Math.random() < 0.5 ? { g: 1 } : {}),
                    T: worldTime(),
                    ...(zoneMode === 'tracked' ? { nw: 1 } : {}),
                    e: surf.e,
                    ...(surf.tid ? { tid: surf.tid } : {}),
                    ...(activeLvl ? { lvl: activeLvl } : {})
                })]);
            this._lastDrip.set(doc.id, now);
            this._lastPos.set(doc.id, { x: doc.x, y: doc.y, at: now }); // next drip after another full interval
            if (settingGet('bloodBloodied', true))
                addTokenBlood(token, 0.07, { color: rawHex });
        }
    }
    /* ---------------------- hit direction (best effort) ---------------------- */
    _registerMidiDirection() {
        const record = (target, source, types = null) => {
            if (!target?.id)
                return;
            const srcObj = source?.center ? source : source?.object;
            if (srcObj?.center && target.id !== source.id) {
                this._lastHitDir.set(target.id, { x: srcObj.center.x, y: srcObj.center.y, at: Date.now() });
            }
            if (types)
                this._recordDamageTypes(target.id, types);
        };
        try {
            // built-in dnd5e 6.0.0 hooks (also work without midi-qol): pass damages array [{value, type, types: Set}]
            const onDnd5eDamage = (actor, damages, broadcast = false) => {
                if (!actor)
                    return;
                const dmgTypes = _extractDamageTypesFromList(damages);
                if (!dmgTypes.length)
                    return;
                const tok = resolveToken(actor);
                if (!tok?.id)
                    return;
                this._recordDamageTypes(tok.id, dmgTypes);
                // When a non-GM player applies damage to their own actor from a chat card, relay the
                // resolved damage types to the GM client so bloodless types suppress blood there too.
                if (broadcast && !game.user?.isGM) {
                    emitGM('blood-dmg-type', { tokenId: tok.id, types: dmgTypes });
                }
                // When fire/thunder/cold damage is dealt on the GM client, immediately interact with snow beneath the target
                // (even if the damage is absorbed by temp HP hp.temp so updateActor never changes hp.value)
                const snowDmgType = _selectSnowDamageType(dmgTypes);
                if (game.user?.isGM && bloodEnabled() && snowDmgType) {
                    this._interactSnowOnDamage(tok, snowDmgType, 0.65);
                }
            };
            Hooks.on('dnd5e.preCalculateDamage', (actor, damages) => onDnd5eDamage(actor, damages, false));
            Hooks.on('dnd5e.calculateDamage', (actor, damages) => onDnd5eDamage(actor, damages, true));
            Hooks.on('midi-qol.DamageRollComplete', (workflow) => this._onMidiDamageRollComplete(workflow));
        }
        catch { /* empty */ }
        if (!game.modules.get('midi-qol')?.active)
            return;
        // damage types from workflow: damageItem (per-target) → workflow aggregate →
        // damageList (per-target) → item damage definitions. Strictly best-effort: unknown → neutral profile
        const sniffTypes = (wf, target, damageItem = null) => {
            const diDetails = damageItem?.calculatedDamages ?? damageItem?.damageDetail;
            const fromDi = _extractDamageTypesFromList(diDetails);
            if (fromDi.length)
                return fromDi;
            const wfAll = [
                ...(Array.isArray(wf?.damageDetail) ? wf.damageDetail : []),
                ...(Array.isArray(wf?.otherDamageDetail) ? wf.otherDamageDetail : []),
                ...(Array.isArray(wf?.bonusDamageDetail) ? wf.bonusDamageDetail : [])
            ];
            const fromWf = _extractDamageTypesFromList(wfAll);
            if (fromWf.length)
                return fromWf;
            const item = target?.id ? wf?.damageList?.find?.(x => x?.tokenId === target.id || x?.targetUuid?.includes?.(target.id)) : null;
            const fromItemList = _extractDamageTypesFromList(item?.calculatedDamages ?? item?.damageDetail);
            if (fromItemList.length)
                return fromItemList;
            return _resolveSpellDamageTypes(wf?.item ?? wf?.activity, wf?.activity);
        };
        try {
            // midi-qol 12+ (14.x installed): DamageApplied is NOT emitted at all — active
            // per-target damage hooks take (token, { item, workflow, damageItem }).
            // workflow.token is the attacker; directional SPLASH and bursts are driven by these.
            Hooks.on('midi-qol.isDamaged', (token, opts = {}) => {
                const wf = opts?.workflow;
                record(token, wf?.token ?? null, sniffTypes(wf, token, opts?.damageItem ?? opts?.ditem));
            });
            // legacy fallback for older midi versions: scan hook arguments for a token pair
            Hooks.on('midi-qol.DamageApplied', (...args) => {
                const tokens = [];
                for (const a of args) {
                    if (a?.center && !a?.documentName)
                        tokens.push(a);
                }
                if (tokens.length < 2)
                    return;
                const [target, source] = tokens;
                record(target, source);
            });
        }
        catch { /* empty */ }
    }
    _recordDamageTypes(tokenId, rawTypes) {
        if (!tokenId)
            return;
        const types = _normalizeDamageTypes(rawTypes);
        if (!types.length)
            return;
        this._lastDamageType.set(tokenId, {
            types,
            type: _selectSnowDamageType(types) ?? types[0],
            at: Date.now()
        });
    }
    _popHitDirection(tokenId) {
        const d = this._lastHitDir.get(tokenId);
        if (!d)
            return null;
        this._lastHitDir.delete(tokenId);
        return Date.now() - d.at < 10000 ? d : null;
    }
    /** Fresh (≤10 s) damage type list for a token — or [] (neutral profile). */
    _popDamageTypes(tokenId) {
        const d = this._lastDamageType.get(tokenId);
        if (!d)
            return [];
        this._lastDamageType.delete(tokenId);
        if (Date.now() - d.at >= 10000)
            return [];
        if (Array.isArray(d.types) && d.types.length)
            return _normalizeDamageTypes(d.types);
        return _normalizeDamageTypes(d.type);
    }
    /** Fresh (≤10 s) single representative damage type for a token — or null. */
    _popDamageType(tokenId) {
        const types = this._popDamageTypes(tokenId);
        return _selectSnowDamageType(types);
    }
    /**
     * Hit direction WITHOUT midi: the active combatant in the tracker, provided it is not
     * the victim itself (1-on-1 melee heuristic: "whoever's turn it is dealt the blow").
     * Cheap fallback restoring directional splashes for ~90% of unautomated tables.
     */
    _combatantDirection(token) {
        try {
            const combat = game.combat;
            if (!combat?.started)
                return null;
            const cur = combat.current?.tokenId;
            if (!cur || cur === token.id)
                return null;
            const c = canvas.tokens?.get?.(cur);
            return c?.center ?? null;
        }
        catch {
            return null;
        }
    }
}
