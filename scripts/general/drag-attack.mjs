/**
 * Drag-to-Attack for Foundry VTT v14 (Showstopper Free).
 *
 * Dragging a single token onto an enemy token enters interactive targeting:
 *  - Ranged weapons (or melee weapons already within reach): completely hides
 *    the movement silhouette (`clonedToken` + its primary `mesh`) and ruler,
 *    draws a curved targeting arc from the attacker to the target, and attacks
 *    from place on drop without moving the token.
 *  - Melee weapons when out of reach: picks the nearest unobstructed free cell
 *    within weapon reach (biased toward the cursor side), routes Foundry v14's
 *    native pathfinder + silhouette + movement ruler to that cell, shows the
 *    computed travel distance, and on drop moves the token along the path
 *    before automatically triggering the melee attack upon arrival.
 *  - Scrolling the mouse wheel while locked onto a target cycles between all
 *    equipped weapons plus Unarmed Strike (blocking canvas zoom and rotation).
 *  - Keyboard (WASD / arrow) movement is completely untouched.
 */
import { registerAPI } from "../core/runtime.mjs";
import { clamp } from "../core/math-utils.mjs";
import { classifyItemAttack, isDnd5e } from "../animations/attack.mjs";
const MODULE_ID = "showstopper";
const SK = "dragAttack";
/**
 * Resolve the effective attack option for a given distance from the attack anchor.
 * Hybrid melee+thrown weapons (dagger, spear, handaxe, javelin, trident, light hammer)
 * keep a single wheel entry and switch automatically between melee (when within reach)
 * and thrown (when beyond melee reach).
 */
function resolveEffectiveOption(option, distFromAnchor) {
    if (!option.canThrow || !option.isMelee)
        return option;
    if (distFromAnchor <= option.normalRange + 0.05) {
        return {
            ...option,
            isMelee: true,
            isThrown: false,
            delivery: option.delivery === "msak" ? "msak" : "mwak",
            attackMode: option.meleeMode ?? option.attackMode ?? null
        };
    }
    const normal = option.thrownNormalRange ?? option.normalRange;
    const long = option.thrownLongRange ?? normal;
    return {
        ...option,
        activity: option.thrownActivity ?? option.activity,
        isMelee: false,
        isThrown: true,
        delivery: "rwak",
        attackMode: option.thrownMode ?? "thrown",
        normalRange: normal,
        longRange: long
    };
}
const _state = {
    active: false,
    attacker: null,
    attacks: [],
    target: null,
    selectedIndex: 0,
    manualSelected: false,
    directDistance: 0,
    displayDistance: 0,
    rangeStatus: "in-range",
    needsMove: false,
    moveDest: null,
    lastAppliedDestKey: "",
    lastWaypointsSig: "",
    pathBlocked: false,
    pathSearching: false,
    lastCursorPos: null,
    hiddenClonedToken: null,
    hiddenRuler: null,
    appliedLeanX: 0,
    appliedLeanY: 0,
    appliedLeanRot: 0,
    currentLeanX: 0,
    currentLeanY: 0,
    currentLeanRot: 0,
    lastTickMs: 0,
    wheelListener: null,
    keyListener: null,
    tickerFn: null,
    pixiContainer: null,
    pixiGraphics: null,
    hudEl: null,
    hudRenderKey: "",
    hudWidth: 0,
    hudHeight: 0,
    meleePlanCacheKey: "",
    meleePlanCache: null,
    switchAnimTimer: null
};
/** Remember last manually chosen weapon per actor/token for session ergonomics. */
const _lastChoiceByActor = new Map();
/** Optional external attack providers for non-dnd5e systems or custom extensions. */
const _externalProviders = new Set();
let _enabled = true;
let _combatOnly = false;
let _patchesInstalled = false;
const DEFAULT_ICON = "icons/svg/sword.svg";
const UNARMED_ICON = "icons/skills/melee/unarmed-punch-fist.webp";
const UNARMED_IDENTIFIERS = new Set(["unarmed-strike", "unarmedstrike", "unarmed"]);
/* ─── Settings & Feature Guard ─── */
function syncSettingsCache() {
    try {
        _enabled = Boolean(game.settings.get(MODULE_ID, `${SK}.enabled`));
    }
    catch {
        _enabled = true;
    }
    try {
        _combatOnly = Boolean(game.settings.get(MODULE_ID, `${SK}.combatOnly`));
    }
    catch {
        _combatOnly = false;
    }
}
function isFeatureEnabled() {
    if (!_enabled)
        return false;
    if (!canvas?.ready)
        return false;
    if (_combatOnly && !game.combat?.started)
        return false;
    return true;
}
function getActorKey(token) {
    return String(token?.actor?.uuid ?? token?.actor?.id ?? token?.document?.uuid ?? token?.id ?? "");
}
function localize(key, fallback = "") {
    const full = `${MODULE_ID}.${SK}.${key}`;
    const val = game.i18n?.localize?.(full);
    return val && val !== full ? val : fallback;
}
function localizeDnd5e(dndKey, fallbackKey, fallbackText) {
    const val = game.i18n?.localize?.(dndKey);
    if (val && val !== dndKey)
        return val;
    return localize(fallbackKey, fallbackText);
}
/**
 * Strip bracketed metadata tags like `[+1]` or `[Thrown]` from displayed item names.
 */
function cleanItemName(rawName) {
    const cleaned = String(rawName ?? "")
        .replace(/\s*\[[^\]]*\]\s*/g, " ")
        .replace(/\s{2,}/g, " ")
        .trim();
    return cleaned || localize("fallbackWeapon", "Weapon");
}
function formatUnitLabel(units) {
    const u = String(units || "").trim().toLowerCase();
    if (!u)
        return "";
    const localized = game.i18n?.localize?.(`DND5E.Dist${u.charAt(0).toUpperCase()}${u.slice(1)}Abbr`);
    if (localized && !localized.startsWith("DND5E."))
        return localized;
    if (u === "ft" || u === "feet")
        return localize("units.ft", "ft");
    if (u === "m" || u === "meter" || u === "meters")
        return localize("units.m", "m");
    return units;
}
/* ─── Distance & Range Helpers ─── */
function normalizeUnit(u) {
    const raw = String(u ?? "").trim().toLowerCase();
    if (raw === "feet" || raw === "foot" || raw === "фт" || raw === "фт.")
        return "ft";
    if (raw === "meter" || raw === "meters" || raw === "metre" || raw === "metres" || raw === "м" || raw === "м.")
        return "m";
    if (raw === "mile" || raw === "miles" || raw === "mi")
        return "mi";
    if (raw === "km" || raw === "kilometer" || raw === "kilometers")
        return "km";
    return raw;
}
function convertDistance(value, fromRaw, toRaw) {
    if (!Number.isFinite(value) || value <= 0)
        return 0;
    const from = normalizeUnit(fromRaw);
    const to = normalizeUnit(toRaw);
    if (!from || !to || from === to)
        return value;
    // Standard D&D 5e grid equivalence: 5 ft === 1.5 m
    if (from === "ft" && to === "m")
        return (value / 5) * 1.5;
    if (from === "m" && to === "ft")
        return (value / 1.5) * 5;
    if (from === "mi" && to === "ft")
        return value * 5280;
    if (from === "ft" && to === "mi")
        return value / 5280;
    if (from === "km" && to === "m")
        return value * 1000;
    if (from === "m" && to === "km")
        return value / 1000;
    if (from === "km" && to === "ft")
        return ((value * 1000) / 1.5) * 5;
    if (from === "mi" && to === "m")
        return ((value * 5280) / 5) * 1.5;
    return value;
}
function formatDistanceValue(val) {
    if (!Number.isFinite(val))
        return "0";
    const rounded = Math.round(val * 10) / 10;
    return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}
function getSceneGridUnits() {
    return String(canvas?.scene?.grid?.units ?? "ft").trim() || "ft";
}
function getTokenSourceRect(token) {
    const doc = token?.document;
    const src = doc?._source ?? doc ?? {};
    const gridSize = Number(canvas?.grid?.size) || 100;
    const x = Number.isFinite(Number(src.x)) ? Number(src.x) : Number(token?.x ?? 0);
    const y = Number.isFinite(Number(src.y)) ? Number(src.y) : Number(token?.y ?? 0);
    const w = Number.isFinite(Number(token?.w)) && token.w > 0
        ? Number(token.w)
        : (Number(doc?.width) || 1) * gridSize;
    const h = Number.isFinite(Number(token?.h)) && token.h > 0
        ? Number(token.h)
        : (Number(doc?.height) || 1) * gridSize;
    const elevation = Number(doc?.elevation ?? src.elevation ?? 0) || 0;
    return { x, y, w, h, elevation };
}
function getTokenSourceCenter(token) {
    const r = getTokenSourceRect(token);
    return { x: r.x + r.w * 0.5, y: r.y + r.h * 0.5 };
}
/**
 * Edge-to-edge distance between two token footprints in scene grid units,
 * accounting for multi-cell sizes (2x2, 3x3, ...) and elevation.
 */
function measureRectDistance(a, b) {
    const grid = canvas?.grid;
    const gridSize = Number(grid?.size) || 100;
    const gridDist = Number(grid?.distance) || 5;
    const dz = Math.abs(a.elevation - b.elevation);
    if (grid?.isSquare && typeof grid.measurePath === "function") {
        const aCols = Math.max(1, Math.round(a.w / gridSize));
        const aRows = Math.max(1, Math.round(a.h / gridSize));
        const bCols = Math.max(1, Math.round(b.w / gridSize));
        const bRows = Math.max(1, Math.round(b.h / gridSize));
        const aMinX = a.x + gridSize * 0.5;
        const aMaxX = a.x + (aCols - 0.5) * gridSize;
        const aMinY = a.y + gridSize * 0.5;
        const aMaxY = a.y + (aRows - 0.5) * gridSize;
        const bMinX = b.x + gridSize * 0.5;
        const bMaxX = b.x + (bCols - 0.5) * gridSize;
        const bMinY = b.y + gridSize * 0.5;
        const bMaxY = b.y + (bRows - 0.5) * gridSize;
        const ax = clamp((bMinX + bMaxX) * 0.5, aMinX, aMaxX);
        const ay = clamp((bMinY + bMaxY) * 0.5, aMinY, aMaxY);
        const bx = clamp(ax, bMinX, bMaxX);
        const by = clamp(ay, bMinY, bMaxY);
        const snapCenter = (v, origin, count) => {
            const idx = clamp(Math.floor((v - origin) / gridSize), 0, count - 1);
            return origin + (idx + 0.5) * gridSize;
        };
        const p1 = {
            x: snapCenter(ax, a.x, aCols),
            y: snapCenter(ay, a.y, aRows),
            elevation: a.elevation
        };
        const p2 = {
            x: snapCenter(bx, b.x, bCols),
            y: snapCenter(by, b.y, bRows),
            elevation: b.elevation
        };
        try {
            const res = grid.measurePath([p1, p2]);
            if (Number.isFinite(res?.distance)) {
                return Math.max(0, Number(res.distance));
            }
        }
        catch {
            /* fallback below */
        }
    }
    const dxPx = Math.max(0, Math.abs((a.x + a.w * 0.5) - (b.x + b.w * 0.5)) - (a.w + b.w) * 0.5);
    const dyPx = Math.max(0, Math.abs((a.y + a.h * 0.5) - (b.y + b.h * 0.5)) - (a.h + b.h) * 0.5);
    const horiz = (Math.hypot(dxPx, dyPx) / gridSize) * gridDist;
    return Math.max(horiz, dz);
}
function measureTokenDistance(attacker, target) {
    return measureRectDistance(getTokenSourceRect(attacker), getTokenSourceRect(target));
}
function measureFoundPathDistance(foundPath) {
    if (!Array.isArray(foundPath) || foundPath.length < 2)
        return 0;
    try {
        const res = canvas?.grid?.measurePath?.(foundPath);
        if (Number.isFinite(res?.distance))
            return Math.max(0, Number(res.distance));
    }
    catch { /* fallback below */ }
    const gridSize = Number(canvas?.grid?.size) || 100;
    const gridDist = Number(canvas?.grid?.distance) || 5;
    let total = 0;
    for (let i = 1; i < foundPath.length; i++) {
        const a = foundPath[i - 1];
        const b = foundPath[i];
        if (!a || !b)
            continue;
        total += (Math.hypot((b.x ?? 0) - (a.x ?? 0), (b.y ?? 0) - (a.y ?? 0)) / gridSize) * gridDist;
    }
    return total;
}
function getActorMoveSpeed(attacker, sceneUnits) {
    const mv = attacker?.actor?.system?.attributes?.movement;
    if (!mv)
        return 0;
    const mvUnits = String(mv.units || sceneUnits || "ft");
    const action = String(attacker?.document?.movementAction ?? "walk").toLowerCase();
    const candidates = [mv[action], mv.walk, mv.fly, mv.swim, mv.climb];
    let raw = 0;
    for (const c of candidates) {
        const num = Number(c);
        if (Number.isFinite(num) && num > 0) {
            raw = num;
            break;
        }
    }
    if (!(raw > 0))
        return 0;
    return convertDistance(raw, mvUnits, sceneUnits);
}
function resolveOptionRange(item, activity, delivery, sceneUnits, isThrown = false) {
    const actRange = activity?.range ?? null;
    const itemRange = item?.system?.range ?? null;
    const isMelee = delivery === "mwak" || delivery === "msak";
    const rawUnits = String((actRange?.override ? actRange?.units : null)
        || actRange?.units
        || itemRange?.units
        || sceneUnits
        || "ft");
    const normScene = normalizeUnit(sceneUnits);
    const isMetric = normalizeUnit(rawUnits) === "m";
    const baseReachRaw = isMetric ? 1.5 : 5;
    const unitSuffix = formatUnitLabel(sceneUnits);
    if (isMelee) {
        let rawReach = Number((actRange?.override && Number(actRange?.value) > 0 ? actRange.value : null)
            ?? actRange?.reach
            ?? itemRange?.reach
            ?? 0);
        if (!(rawReach > 0)) {
            const hasReachProp = Boolean(item?.system?.properties?.has?.("rch"));
            rawReach = hasReachProp ? baseReachRaw * 2 : baseReachRaw;
        }
        const normalRange = convertDistance(rawReach, rawUnits, normScene || rawUnits);
        const label = unitSuffix
            ? `${formatDistanceValue(normalRange)} ${unitSuffix}`
            : formatDistanceValue(normalRange);
        return { normalRange, longRange: normalRange, rangeLabel: label };
    }
    let rawNormal = Number((actRange?.override ? actRange?.value : null)
        ?? actRange?.value
        ?? itemRange?.value
        ?? 0);
    let rawLong = Number((actRange?.override ? actRange?.long : null)
        ?? actRange?.long
        ?? itemRange?.long
        ?? 0);
    if (!(rawNormal > 0)) {
        rawNormal = isThrown ? (isMetric ? 6 : 20) : (isMetric ? 9 : 30);
        if (isThrown && !(rawLong > 0)) {
            rawLong = isMetric ? 18 : 60;
        }
    }
    const normalRange = convertDistance(rawNormal, rawUnits, normScene || rawUnits);
    const longRange = rawLong > rawNormal
        ? convertDistance(rawLong, rawUnits, normScene || rawUnits)
        : normalRange;
    const distText = longRange > normalRange
        ? `${formatDistanceValue(normalRange)}/${formatDistanceValue(longRange)}`
        : formatDistanceValue(normalRange);
    const rangeLabel = unitSuffix ? `${distText} ${unitSuffix}` : distText;
    return { normalRange, longRange, rangeLabel };
}
function evaluateRangedStatus(distance, option) {
    if (!option)
        return "out-of-range";
    const eps = 0.05;
    if (distance <= option.normalRange + eps)
        return "in-range";
    if (option.longRange > option.normalRange && distance <= option.longRange + eps)
        return "long-range";
    return "out-of-range";
}
function evaluateApproachStatus(pathDistance, moveSpeed, blocked) {
    if (blocked)
        return "out-of-range";
    if (!(moveSpeed > 0))
        return "in-range";
    const eps = 0.05;
    if (pathDistance <= moveSpeed + eps)
        return "in-range";
    if (pathDistance <= moveSpeed * 2 + eps)
        return "long-range";
    return "out-of-range";
}
/* ─── Equipped Weapons + Unarmed Strike Collection ─── */
function getAttackActivities(item) {
    const activities = item?.system?.activities;
    if (!activities)
        return [];
    const list = typeof activities.values === "function"
        ? [...activities.values()]
        : (Array.isArray(activities) ? activities : []);
    return list.filter((act) => act?.type === "attack" && act?.canUse !== false);
}
function isUnarmedItem(item, attackActs) {
    if (!item)
        return false;
    const ident = String(item.system?.identifier ?? "").trim().toLowerCase();
    if (ident && UNARMED_IDENTIFIERS.has(ident))
        return true;
    if (item.system?.type?.value === "natural")
        return true;
    for (const act of attackActs) {
        if (act?.attack?.type?.classification === "unarmed")
            return true;
    }
    return false;
}
function resolveActivityDelivery(item, activity) {
    const attackType = activity?.attack?.type?.value
        ?? activity?.actionType
        ?? item?.system?.actionType
        ?? null;
    const classification = activity?.attack?.type?.classification ?? null;
    const delivery = classifyItemAttack(item, attackType, classification);
    if (delivery === "mwak" || delivery === "rwak" || delivery === "msak" || delivery === "rsak") {
        return delivery;
    }
    return null;
}
function buildOptionName(item) {
    return cleanItemName(item?.name);
}
function hasThrownCapability(item) {
    if (!item)
        return false;
    if (item.system?.properties?.has?.("thr"))
        return true;
    const modes = item.system?.attackModes;
    if (Array.isArray(modes) && modes.some((m) => String(m?.value ?? "").startsWith("thrown"))) {
        return true;
    }
    return false;
}
function resolveDefaultAttackModes(item) {
    const modes = Array.isArray(item?.system?.attackModes) ? item.system.attackModes : [];
    let meleeMode = null;
    let thrownMode = null;
    for (const m of modes) {
        const val = String(m?.value ?? "");
        if (!val)
            continue;
        if (val === "thrown") {
            thrownMode = val;
        }
        else if (!thrownMode && val.startsWith("thrown")) {
            thrownMode = val;
        }
        else if (!meleeMode && val !== "ranged" && !val.startsWith("thrown")) {
            meleeMode = val;
        }
    }
    if (!thrownMode && hasThrownCapability(item)) {
        thrownMode = "thrown";
    }
    return { meleeMode, thrownMode };
}
function collectDnd5eEquippedAttacks(attacker) {
    const actor = attacker?.actor;
    if (!actor?.items)
        return [];
    const sceneUnits = getSceneGridUnits();
    const isNpc = actor.type === "npc";
    const allItems = [...actor.items].sort((a, b) => (Number(a?.sort) || 0) - (Number(b?.sort) || 0));
    const equippedWeapons = allItems.filter((it) => it?.type === "weapon" && it?.system?.equipped === true);
    const primaryItems = [];
    const trailingUnarmed = [];
    for (const it of allItems) {
        if (!it)
            continue;
        const attackActs = getAttackActivities(it);
        const unarmed = isUnarmedItem(it, attackActs);
        if (!isNpc) {
            if (it.type === "weapon" && it.system?.equipped === true) {
                primaryItems.push(it);
            }
            else if (unarmed && (it.type === "weapon" || it.type === "feat")) {
                trailingUnarmed.push(it);
            }
        }
        else {
            if (it.type === "weapon") {
                if (it.system?.equipped === true || equippedWeapons.length === 0) {
                    primaryItems.push(it);
                }
                else if (unarmed) {
                    trailingUnarmed.push(it);
                }
            }
            else if (it.type === "feat" && attackActs.length > 0) {
                if (unarmed)
                    trailingUnarmed.push(it);
                else
                    primaryItems.push(it);
            }
        }
    }
    const orderedItems = [...primaryItems, ...trailingUnarmed];
    const rawOptions = [];
    let hasUnarmed = false;
    for (const item of orderedItems) {
        const attackActs = getAttackActivities(item);
        const unarmed = isUnarmedItem(item, attackActs);
        if (unarmed)
            hasUnarmed = true;
        const img = String(item?.img || DEFAULT_ICON);
        const equipped = item?.system?.equipped === true;
        const canThrow = hasThrownCapability(item);
        const { meleeMode, thrownMode } = resolveDefaultAttackModes(item);
        const baseName = buildOptionName(item);
        const priority = (equipped ? 4 : 0)
            + (item?.type === "weapon" ? 2 : 0)
            + (attackActs.length > 0 ? 1 : 0);
        if (attackActs.length > 0) {
            // Collapse hybrid melee+thrown weapons into a single wheel entry so mode switches
            // automatically by distance (melee up close, thrown at range).
            const meleeAct = attackActs.find((act) => {
                const d = resolveActivityDelivery(item, act);
                return d === "mwak" || d === "msak";
            }) ?? null;
            const rangedAct = attackActs.find((act) => {
                const d = resolveActivityDelivery(item, act);
                return d === "rwak" || d === "rsak";
            }) ?? null;
            if (canThrow && meleeAct) {
                const delivery = resolveActivityDelivery(item, meleeAct) ?? "mwak";
                const meleeRange = resolveOptionRange(item, meleeAct, delivery, sceneUnits, false);
                const thrownRange = resolveOptionRange(item, rangedAct ?? meleeAct, "rwak", sceneUnits, true);
                const iconSrc = String(meleeAct?.img && !String(meleeAct.img).includes("activity/attack.svg") ? meleeAct.img : img);
                rawOptions.push({
                    priority,
                    opt: {
                        id: `${item.id}::${meleeAct.id ?? delivery}`,
                        item,
                        activity: meleeAct,
                        thrownActivity: rangedAct,
                        name: baseName,
                        img: iconSrc,
                        delivery,
                        isMelee: true,
                        isThrown: false,
                        canThrow: true,
                        isUnarmed: unarmed,
                        attackMode: meleeMode,
                        meleeMode,
                        thrownMode: thrownMode ?? "thrown",
                        normalRange: meleeRange.normalRange,
                        longRange: meleeRange.longRange,
                        thrownNormalRange: thrownRange.normalRange,
                        thrownLongRange: thrownRange.longRange,
                        units: sceneUnits,
                        rangeLabel: meleeRange.rangeLabel,
                        equipped
                    }
                });
            }
            else {
                // Keep one primary attack entry per delivery mode on a single item
                // (avoids duplicate entries when an NPC weapon/feat carries multiple attack activities).
                const seenDeliveries = new Set();
                for (const act of attackActs) {
                    const delivery = resolveActivityDelivery(item, act);
                    if (!delivery || seenDeliveries.has(delivery))
                        continue;
                    seenDeliveries.add(delivery);
                    const isMelee = delivery === "mwak" || delivery === "msak";
                    const isPureThrown = !isMelee && canThrow;
                    const { normalRange, longRange, rangeLabel } = resolveOptionRange(item, act, delivery, sceneUnits, isPureThrown);
                    const iconSrc = String(act?.img && !String(act.img).includes("activity/attack.svg") ? act.img : img);
                    rawOptions.push({
                        priority,
                        opt: {
                            id: `${item.id}::${act.id ?? delivery}`,
                            item,
                            activity: act,
                            name: baseName,
                            img: iconSrc,
                            delivery,
                            isMelee,
                            isThrown: isPureThrown,
                            canThrow: false,
                            isUnarmed: unarmed,
                            attackMode: isPureThrown ? (thrownMode ?? "thrown") : null,
                            normalRange,
                            longRange,
                            units: sceneUnits,
                            rangeLabel,
                            equipped
                        }
                    });
                }
            }
        }
        else {
            const delivery = resolveActivityDelivery(item, null);
            if (!delivery)
                continue;
            const isMelee = delivery === "mwak" || delivery === "msak";
            const isPureThrown = !isMelee && canThrow;
            const isHybridThrown = isMelee && canThrow;
            const { normalRange, longRange, rangeLabel } = resolveOptionRange(item, null, delivery, sceneUnits, isPureThrown);
            const thrownRange = isHybridThrown ? resolveOptionRange(item, null, "rwak", sceneUnits, true) : null;
            rawOptions.push({
                priority,
                opt: {
                    id: String(item.id),
                    item,
                    activity: null,
                    name: baseName,
                    img,
                    delivery,
                    isMelee,
                    isThrown: isPureThrown,
                    canThrow: isHybridThrown,
                    isUnarmed: unarmed,
                    attackMode: isHybridThrown ? meleeMode : (isPureThrown ? (thrownMode ?? "thrown") : null),
                    meleeMode: isHybridThrown ? meleeMode : null,
                    thrownMode: isHybridThrown ? (thrownMode ?? "thrown") : null,
                    normalRange,
                    longRange,
                    thrownNormalRange: thrownRange?.normalRange,
                    thrownLongRange: thrownRange?.longRange,
                    units: sceneUnits,
                    rangeLabel,
                    equipped
                }
            });
        }
    }
    // Deduplicate identical weapons across items (e.g., NPC statblocks with both a weapon item
    // and a matching feat action, or dual-wielded identical weapons), keeping the highest-priority entry.
    const dedupIndexByKey = new Map();
    const deduped = [];
    for (const entry of rawOptions) {
        const key = `${entry.opt.name.toLowerCase()}|${entry.opt.delivery}|${entry.opt.canThrow ? 1 : 0}`;
        const existingIdx = dedupIndexByKey.get(key);
        if (existingIdx === undefined) {
            dedupIndexByKey.set(key, deduped.length);
            deduped.push(entry);
        }
        else if (entry.priority > deduped[existingIdx].priority) {
            deduped[existingIdx] = entry;
        }
    }
    const options = deduped.map((e) => e.opt);
    // Always offer Unarmed Strike for characters even if they do not carry an explicit
    // Unarmed Strike item on their sheet.
    if (!isNpc && !hasUnarmed) {
        const reachInScene = convertDistance(5, "ft", sceneUnits);
        const unitSuffix = formatUnitLabel(sceneUnits);
        const unarmedName = localize("unarmedStrike", "Unarmed Strike");
        options.push({
            id: "__ss_unarmed__",
            item: null,
            activity: null,
            name: unarmedName,
            img: UNARMED_ICON,
            delivery: "mwak",
            isMelee: true,
            isUnarmed: true,
            normalRange: reachInScene,
            longRange: reachInScene,
            units: sceneUnits,
            rangeLabel: unitSuffix ? `${formatDistanceValue(reachInScene)} ${unitSuffix}` : formatDistanceValue(reachInScene),
            equipped: false,
            execute: async ({ attacker: atk, event: ev }) => {
                await invokeSyntheticUnarmedStrike(atk?.actor, unarmedName, ev);
            }
        });
    }
    return options;
}
async function invokeSyntheticUnarmedStrike(actor, name, nativeEvent) {
    if (!actor)
        return;
    const ItemCls = CONFIG?.Item?.documentClass ?? Item?.implementation;
    if (typeof ItemCls !== "function")
        return;
    const actId = foundry?.utils?.randomID?.() ?? "unarmedAttack001";
    const tempItem = new ItemCls({
        name,
        type: "weapon",
        img: UNARMED_ICON,
        system: {
            identifier: "unarmed-strike",
            type: { value: "natural" },
            proficient: 1,
            equipped: true,
            range: { reach: 5, units: "ft" },
            damage: {
                base: {
                    number: null,
                    denomination: null,
                    bonus: "1",
                    types: ["bludgeoning"]
                }
            },
            activities: {
                [actId]: {
                    _id: actId,
                    type: "attack",
                    attack: {
                        type: { value: "melee", classification: "unarmed" }
                    },
                    damage: { includeBase: true }
                }
            }
        }
    }, { parent: actor });
    tempItem.prepareData?.();
    const act = tempItem.system?.activities?.get?.(actId)
        ?? getAttackActivities(tempItem)[0]
        ?? null;
    const midiOn = Boolean(game.modules?.get?.("midi-qol")?.active);
    if (midiOn && act && typeof act.use === "function") {
        await act.use({ event: nativeEvent });
        return;
    }
    if (act && typeof act.rollAttack === "function") {
        await act.rollAttack({ event: nativeEvent });
        return;
    }
    if (typeof tempItem.use === "function") {
        await tempItem.use({ event: nativeEvent });
    }
}
function collectActorAttacks(attacker) {
    for (const provider of _externalProviders) {
        try {
            const provided = provider(attacker);
            if (Array.isArray(provided) && provided.length > 0)
                return provided;
        }
        catch (err) {
            console.warn(`${MODULE_ID} | dragAttack provider failed:`, err);
        }
    }
    if (isDnd5e()) {
        return collectDnd5eEquippedAttacks(attacker);
    }
    return [];
}
function pickBestAttackIndex(attacker, attacks, directDist) {
    if (!attacks.length)
        return 0;
    const effective = attacks.map((a) => resolveEffectiveOption(a, directDist));
    const actorKey = getActorKey(attacker);
    const rememberedId = actorKey ? _lastChoiceByActor.get(actorKey) : null;
    const rememberedIdx = rememberedId ? attacks.findIndex((a) => a.id === rememberedId) : -1;
    if (rememberedIdx >= 0) {
        const rem = effective[rememberedIdx];
        if (rem.isMelee && directDist <= rem.normalRange + 0.05)
            return rememberedIdx;
        if (!rem.isMelee && evaluateRangedStatus(directDist, rem) === "in-range")
            return rememberedIdx;
        if (attacks[rememberedIdx].canThrow)
            return rememberedIdx;
    }
    // Adjacent: prefer an equipped melee weapon (over ranged or unarmed).
    const equippedMeleeInReach = effective.findIndex((a) => a.isMelee && a.equipped && !a.isUnarmed && directDist <= a.normalRange + 0.05);
    if (equippedMeleeInReach >= 0)
        return equippedMeleeInReach;
    const anyMeleeInReach = effective.findIndex((a) => a.isMelee && directDist <= a.normalRange + 0.05);
    if (anyMeleeInReach >= 0)
        return anyMeleeInReach;
    // Far away: prefer ranged / thrown in normal range, then long range, then any thrown, then melee approach.
    const inRangeRanged = effective.findIndex((a) => !a.isMelee && evaluateRangedStatus(directDist, a) === "in-range");
    if (inRangeRanged >= 0)
        return inRangeRanged;
    const anyLongRanged = effective.findIndex((a) => !a.isMelee && evaluateRangedStatus(directDist, a) === "long-range");
    if (anyLongRanged >= 0)
        return anyLongRanged;
    const anyThrown = effective.findIndex((a) => Boolean(a.isThrown));
    if (anyThrown >= 0)
        return anyThrown;
    const equippedMelee = effective.findIndex((a) => a.isMelee && a.equipped && !a.isUnarmed);
    if (equippedMelee >= 0)
        return equippedMelee;
    return rememberedIdx >= 0 ? rememberedIdx : 0;
}
/* ─── Melee Approach Cell Finder ─── */
function rectsOverlap(a, b) {
    const pad = 2;
    return a.x + pad < b.x + b.w
        && a.x + a.w - pad > b.x
        && a.y + pad < b.y + b.h
        && a.y + a.h - pad > b.y;
}
function isTokenBlockingCell(tok, attacker, target, aLevel, aElev) {
    if (!tok || tok === attacker || tok === target || tok.destroyed)
        return false;
    if (tok.document?.hidden)
        return false;
    if (tok.visible === false && !game.user?.isGM)
        return false;
    if (isTokenDead(tok) || isNonCombatUtilityToken(tok))
        return false;
    if (aLevel !== undefined && tok.document?.level !== undefined && tok.document.level !== aLevel)
        return false;
    const tElev = Number(tok.document?.elevation ?? 0) || 0;
    if (Math.abs(tElev - aElev) > 4)
        return false;
    return true;
}
function hasWallBetween(p1, p2) {
    try {
        const backend = CONFIG?.Canvas?.polygonBackends?.move;
        if (backend && typeof backend.testCollision === "function") {
            return Boolean(backend.testCollision(p1, p2, { type: "move", mode: "any" }));
        }
    }
    catch { /* ignore */ }
    return false;
}
function getWaypointsSignature(ctx) {
    const wps = ctx?.waypoints;
    if (!Array.isArray(wps) || !wps.length)
        return "0";
    const last = wps[wps.length - 1];
    return `${wps.length}:${Math.round(Number(last?.x ?? 0))},${Math.round(Number(last?.y ?? 0))},${Math.round(Number(last?.elevation ?? 0))}`;
}
/**
 * Returns the attacker's effective anchor footprint: the last Ctrl waypoint
 * when the player has placed path steps, or the attacker's current source rect.
 */
function getAnchorRect(attacker, ctx) {
    const base = getTokenSourceRect(attacker);
    const wps = ctx?.waypoints;
    if (Array.isArray(wps) && wps.length > 0) {
        const last = wps[wps.length - 1];
        if (last && Number.isFinite(Number(last.x)) && Number.isFinite(Number(last.y))) {
            return {
                rect: {
                    x: Number(last.x),
                    y: Number(last.y),
                    w: base.w,
                    h: base.h,
                    elevation: Number.isFinite(Number(last.elevation)) ? Number(last.elevation) : base.elevation
                },
                hasWaypoints: true,
                lastWaypoint: last
            };
        }
    }
    return { rect: base, hasWaypoints: false, lastWaypoint: null };
}
/**
 * Current elevation of the active drag operation (updated natively by Foundry v14
 * via Q/E keybindings or Ctrl+Wheel through `Token#_changeDragElevation`).
 */
function getDragElevation(attacker, ctx) {
    const destElev = Number(ctx?.destination?.elevation);
    if (Number.isFinite(destElev))
        return destElev;
    const cloneElev = Number(ctx?.clonedToken?.document?.elevation);
    if (Number.isFinite(cloneElev))
        return cloneElev;
    return Number(attacker?.document?.elevation ?? attacker?.document?._source?.elevation ?? 0) || 0;
}
/**
 * Find the best unobstructed free cell within `option.normalRange` of `target`
 * for `attacker` to walk/fly to from `anchorRect` before executing a melee strike.
 */
function findMeleeApproachPosition(attacker, target, option, cursorPos, anchorRectOverride = null, approachElevation = null) {
    const grid = canvas?.grid;
    const gridSize = Number(grid?.size) || 100;
    const gridDist = Number(grid?.distance) || 5;
    const aRect = anchorRectOverride ?? getTokenSourceRect(attacker);
    const tRect = getTokenSourceRect(target);
    const targetElev = approachElevation !== null && Number.isFinite(approachElevation)
        ? approachElevation
        : aRect.elevation;
    const aCenter = { x: aRect.x + aRect.w * 0.5, y: aRect.y + aRect.h * 0.5 };
    const tCenter = { x: tRect.x + tRect.w * 0.5, y: tRect.y + tRect.h * 0.5 };
    const aLevel = attacker.document?.level;
    const blockers = [];
    const placeables = canvas?.tokens?.placeables ?? [];
    for (let i = 0; i < placeables.length; i++) {
        const tok = placeables[i];
        if (isTokenBlockingCell(tok, attacker, target, aLevel, targetElev)) {
            blockers.push(getTokenSourceRect(tok));
        }
    }
    const sceneRect = canvas?.dimensions?.sceneRect ?? canvas?.dimensions?.rect ?? null;
    const reachCells = Math.max(1, Math.min(4, Math.ceil((option.normalRange + 0.05) / gridDist)));
    const aCols = Math.max(1, Math.round(aRect.w / gridSize));
    const aRows = Math.max(1, Math.round(aRect.h / gridSize));
    const tCols = Math.max(1, Math.round(tRect.w / gridSize));
    const tRows = Math.max(1, Math.round(tRect.h / gridSize));
    const tCol0 = Math.round(tRect.x / gridSize);
    const tRow0 = Math.round(tRect.y / gridSize);
    const minCol = tCol0 - aCols - reachCells + 1;
    const maxCol = tCol0 + tCols + reachCells - 1;
    const minRow = tRow0 - aRows - reachCells + 1;
    const maxRow = tRow0 + tRows + reachCells - 1;
    let best = null;
    let bestScore = Infinity;
    if (grid?.isSquare) {
        for (let col = minCol; col <= maxCol; col++) {
            for (let row = minRow; row <= maxRow; row++) {
                const cx = col * gridSize;
                const cy = row * gridSize;
                const candRect = { x: cx, y: cy, w: aRect.w, h: aRect.h, elevation: targetElev };
                if (rectsOverlap(candRect, tRect))
                    continue;
                if (sceneRect) {
                    if (cx < sceneRect.x - 1 || cy < sceneRect.y - 1
                        || cx + aRect.w > sceneRect.x + sceneRect.width + 1
                        || cy + aRect.h > sceneRect.y + sceneRect.height + 1) {
                        continue;
                    }
                }
                const reachDist = measureRectDistance(candRect, tRect);
                if (reachDist > option.normalRange + 0.05)
                    continue;
                let blockedByToken = false;
                for (let i = 0; i < blockers.length; i++) {
                    if (rectsOverlap(candRect, blockers[i])) {
                        blockedByToken = true;
                        break;
                    }
                }
                if (blockedByToken)
                    continue;
                const candCenter = { x: cx + aRect.w * 0.5, y: cy + aRect.h * 0.5 };
                if (hasWallBetween(candCenter, tCenter))
                    continue;
                // Score: primarily shortest run from attacker, with a gentle bias toward the cursor side
                // so dragging onto the left/right/back of an enemy lets the player pick the approach angle.
                const distFromAttacker = Math.hypot(candCenter.x - aCenter.x, candCenter.y - aCenter.y);
                const cursorBias = cursorPos
                    ? Math.hypot(candCenter.x - cursorPos.x, candCenter.y - cursorPos.y) * 0.28
                    : 0;
                const score = distFromAttacker + cursorBias;
                if (score < bestScore) {
                    bestScore = score;
                    best = {
                        x: cx,
                        y: cy,
                        center: candCenter,
                        key: `${col},${row}`
                    };
                }
            }
        }
        return best;
    }
    // Fallback for hex / gridless scenes: sample 16 angles around the target perimeter.
    const standOffPx = (Math.max(tRect.w, tRect.h) + Math.max(aRect.w, aRect.h)) * 0.5
        + Math.max(0, (option.normalRange / gridDist - 1) * gridSize * 0.8);
    const steps = 16;
    for (let i = 0; i < steps; i++) {
        const ang = (i / steps) * Math.PI * 2;
        const rawCenterX = tCenter.x + Math.cos(ang) * standOffPx;
        const rawCenterY = tCenter.y + Math.sin(ang) * standOffPx;
        const rawTopLeft = { x: rawCenterX - aRect.w * 0.5, y: rawCenterY - aRect.h * 0.5 };
        const snapped = (!grid?.isGridless && typeof attacker.document?.getSnappedPosition === "function")
            ? attacker.document.getSnappedPosition(rawTopLeft)
            : rawTopLeft;
        const candRect = { x: snapped.x, y: snapped.y, w: aRect.w, h: aRect.h, elevation: targetElev };
        if (rectsOverlap(candRect, tRect))
            continue;
        if (measureRectDistance(candRect, tRect) > option.normalRange + 0.05)
            continue;
        let blockedByToken = false;
        for (let j = 0; j < blockers.length; j++) {
            if (rectsOverlap(candRect, blockers[j])) {
                blockedByToken = true;
                break;
            }
        }
        if (blockedByToken)
            continue;
        const candCenter = { x: snapped.x + aRect.w * 0.5, y: snapped.y + aRect.h * 0.5 };
        if (hasWallBetween(candCenter, tCenter))
            continue;
        const distFromAttacker = Math.hypot(candCenter.x - aCenter.x, candCenter.y - aCenter.y);
        const cursorBias = cursorPos
            ? Math.hypot(candCenter.x - cursorPos.x, candCenter.y - cursorPos.y) * 0.28
            : 0;
        const score = distFromAttacker + cursorBias;
        if (score < bestScore) {
            bestScore = score;
            best = {
                x: snapped.x,
                y: snapped.y,
                center: candCenter,
                key: `${Math.round(snapped.x)},${Math.round(snapped.y)}`
            };
        }
    }
    return best;
}
/* ─── Target Detection & Filtering ─── */
function isTokenDead(token) {
    if (!token)
        return true;
    if (token.combatant?.isDefeated === true)
        return true;
    const doc = token.document;
    if (typeof doc?.hasStatusEffect === "function" && doc.hasStatusEffect("dead")) {
        return true;
    }
    // Avoid materializing lazy ActorDelta on unlinked Foundry v14 NPC tokens during drag hover scans.
    if (doc?.isLazyDelta) {
        return Boolean(doc.baseActor?.statuses?.has?.("dead"));
    }
    const actorStatuses = token.actor?.statuses;
    if (actorStatuses?.has?.("dead"))
        return true;
    return false;
}
function isNonCombatUtilityToken(token) {
    const doc = token?.document;
    if (doc?.flags?.["item-piles"]?.data?.enabled)
        return true;
    if (doc?.isLazyDelta) {
        if (doc._source?.delta?.flags?.["item-piles"]?.data?.enabled)
            return true;
        if (doc.baseActor?.flags?.["item-piles"]?.data?.enabled)
            return true;
        return false;
    }
    if (token?.actor?.flags?.["item-piles"]?.data?.enabled) {
        return true;
    }
    return false;
}
function isHostilePair(attacker, candidate) {
    const disp = CONST?.TOKEN_DISPOSITIONS ?? { SECRET: -2, HOSTILE: -1, NEUTRAL: 0, FRIENDLY: 1 };
    const aDisp = Number(attacker?.document?.disposition ?? disp.NEUTRAL);
    const tDisp = Number(candidate?.document?.disposition ?? disp.NEUTRAL);
    // Never trigger drag-attack onto same-faction tokens (prevents misclicks moving through allies
    // and lets the GM freely rearrange groups of monsters).
    if (aDisp === disp.FRIENDLY && tDisp === disp.FRIENDLY)
        return false;
    if (aDisp === disp.HOSTILE && tDisp === disp.HOSTILE)
        return false;
    return true;
}
function findAttackTargetAt(attacker, canvasPos, dragElevation) {
    if (!attacker || !canvasPos || !Number.isFinite(canvasPos.x) || !Number.isFinite(canvasPos.y)) {
        return null;
    }
    const placeables = canvas?.tokens?.placeables;
    if (!Array.isArray(placeables) || !placeables.length)
        return null;
    const aLevel = attacker.document?.level;
    const candidates = [];
    const cx = canvasPos.x;
    const cy = canvasPos.y;
    for (let i = 0; i < placeables.length; i++) {
        const tok = placeables[i];
        if (!tok || tok === attacker || tok.id === attacker.id || tok.destroyed)
            continue;
        // Cheap cursor AABB gate FIRST before touching visibility, elevation, or actor metadata.
        const tx = Number(tok.x ?? 0);
        const ty = Number(tok.y ?? 0);
        const tw = Number(tok.w ?? 0);
        const th = Number(tok.h ?? 0);
        if (tw <= 0 || th <= 0 || cx < tx || cx > tx + tw || cy < ty || cy > ty + th)
            continue;
        if (tok.visible === false)
            continue;
        if (tok.document?.hidden)
            continue;
        if (aLevel !== undefined && tok.document?.level !== undefined && tok.document.level !== aLevel)
            continue;
        // Require matching elevation (players can press Q/E during drag to match flying/elevated targets
        // or pass freely above/below enemies at a different height).
        const tElev = Number(tok.document?.elevation ?? 0) || 0;
        if (Math.abs(tElev - dragElevation) > 0.05)
            continue;
        if (!isHostilePair(attacker, tok))
            continue;
        if (isTokenDead(tok))
            continue;
        if (isNonCombatUtilityToken(tok))
            continue;
        candidates.push(tok);
    }
    if (!candidates.length)
        return null;
    if (candidates.length === 1)
        return candidates[0];
    candidates.sort((a, b) => (Number(b.document?.sort ?? 0) || 0) - (Number(a.document?.sort ?? 0) || 0));
    return candidates[0];
}
/* ─── Attacker Mesh Lean (Reversible Delta) ─── */
function resetAttackerLean(attacker) {
    const mesh = attacker?.mesh;
    if (mesh && !mesh.destroyed) {
        if (_state.appliedLeanX !== 0)
            mesh.x -= _state.appliedLeanX;
        if (_state.appliedLeanY !== 0)
            mesh.y -= _state.appliedLeanY;
        if (_state.appliedLeanRot !== 0)
            mesh.rotation -= _state.appliedLeanRot;
    }
    _state.appliedLeanX = 0;
    _state.appliedLeanY = 0;
    _state.appliedLeanRot = 0;
    _state.currentLeanX = 0;
    _state.currentLeanY = 0;
    _state.currentLeanRot = 0;
}
function updateAttackerLean(attacker, target, dtSec) {
    const mesh = attacker?.mesh;
    if (!mesh || mesh.destroyed)
        return;
    let goalX = 0;
    let goalY = 0;
    let goalRot = 0;
    // Only lean the stationary attacker when attacking from place (no movement committed).
    if (target && !target.destroyed && !_state.needsMove) {
        const aCenter = getTokenSourceCenter(attacker);
        const tCenter = target.center ?? getTokenSourceCenter(target);
        const dx = tCenter.x - aCenter.x;
        const dy = tCenter.y - aCenter.y;
        const len = Math.hypot(dx, dy);
        if (len > 1) {
            const gridSize = Number(canvas?.grid?.size) || 100;
            const pull = Math.min(gridSize * 0.11, 13);
            goalX = (dx / len) * pull;
            goalY = (dy / len) * pull;
            goalRot = clamp((dx / len) * 0.09, -0.09, 0.09);
        }
    }
    const alpha = 1 - Math.exp(-16 * Math.min(0.05, Math.max(0.001, dtSec)));
    const nextX = _state.currentLeanX + (goalX - _state.currentLeanX) * alpha;
    const nextY = _state.currentLeanY + (goalY - _state.currentLeanY) * alpha;
    const nextRot = _state.currentLeanRot + (goalRot - _state.currentLeanRot) * alpha;
    mesh.x += nextX - _state.appliedLeanX;
    mesh.y += nextY - _state.appliedLeanY;
    mesh.rotation += nextRot - _state.appliedLeanRot;
    _state.currentLeanX = nextX;
    _state.currentLeanY = nextY;
    _state.currentLeanRot = nextRot;
    _state.appliedLeanX = nextX;
    _state.appliedLeanY = nextY;
    _state.appliedLeanRot = nextRot;
}
/* ─── Native Silhouette & Ruler Visibility ─── */
function hideCloneObject(clone) {
    if (!clone || clone.destroyed)
        return;
    clone.visible = false;
    clone.renderable = false;
    // In Foundry v14, the token artwork lives on `clone.mesh` inside `canvas.primary`
    // (separate from `clone`'s container in `canvas.tokens.preview`), so both must be hidden.
    if (clone.mesh && !clone.mesh.destroyed) {
        clone.mesh.visible = false;
        clone.mesh.renderable = false;
    }
}
function showCloneObject(clone) {
    if (!clone || clone.destroyed)
        return;
    clone.visible = true;
    clone.renderable = true;
    if (clone.mesh && !clone.mesh.destroyed) {
        clone.mesh.visible = true;
        clone.mesh.renderable = true;
    }
    clone.renderFlags?.set?.({ refreshVisibility: true, refreshState: true });
}
function suppressNativeDragVisuals(attacker, context) {
    if (context?.search?.cancel) {
        try {
            context.search.cancel();
        }
        catch { /* ignore */ }
    }
    const clone = context?.clonedToken ?? null;
    if (clone && !clone.destroyed) {
        hideCloneObject(clone);
        _state.hiddenClonedToken = clone;
    }
    const ruler = attacker?.ruler ?? null;
    if (ruler && !ruler.destroyed) {
        ruler.visible = false;
        _state.hiddenRuler = ruler;
    }
}
function restoreNativeDragVisuals(attacker, resetLean = true) {
    if (_state.hiddenClonedToken && !_state.hiddenClonedToken.destroyed) {
        showCloneObject(_state.hiddenClonedToken);
    }
    _state.hiddenClonedToken = null;
    if (_state.hiddenRuler && !_state.hiddenRuler.destroyed) {
        _state.hiddenRuler.visible = Boolean(_state.hiddenRuler.isVisible);
    }
    _state.hiddenRuler = null;
    if (resetLean && attacker && !attacker.destroyed) {
        resetAttackerLean(attacker);
    }
}
/* ─── PIXI Targeting Arc & Reticle (Foundry v14 + dnd5e 2024 Styling) ─── */
function getStatusPalette(status) {
    if (status === "in-range") {
        // Antique dnd5e gold with crisp dark outline (high contrast on bright sand and dark dungeons alike)
        return { fill: 0xd8ba7e, stroke: 0x16110e, highlight: 0xf7ecd2, tint: 0xb89652 };
    }
    if (status === "long-range") {
        // Burnished amber for long range / dash distance
        return { fill: 0xd99036, stroke: 0x16110e, highlight: 0xfce4be, tint: 0xa86418 };
    }
    // Heraldic dnd5e crimson for out of range / blocked path
    return { fill: 0xc93b3b, stroke: 0x16110e, highlight: 0xf7c6c6, tint: 0x7d1e1e };
}
function ensurePixiOverlay() {
    if (_state.pixiContainer && !_state.pixiContainer.destroyed)
        return;
    const parent = canvas?.interface ?? canvas?.controls;
    if (!parent)
        return;
    const container = new PIXI.Container();
    container.eventMode = "none";
    container.zIndex = 9999;
    container.sortableChildren = false;
    const gfx = new PIXI.Graphics();
    gfx.eventMode = "none";
    container.addChild(gfx);
    parent.addChild(container);
    _state.pixiContainer = container;
    _state.pixiGraphics = gfx;
}
function destroyPixiOverlay() {
    if (_state.pixiContainer && !_state.pixiContainer.destroyed) {
        _state.pixiContainer.parent?.removeChild?.(_state.pixiContainer);
        _state.pixiContainer.destroy({ children: true });
    }
    _state.pixiContainer = null;
    _state.pixiGraphics = null;
}
function quadPoint(p0x, p0y, cx, cy, p1x, p1y, t) {
    const mt = 1 - t;
    return {
        x: mt * mt * p0x + 2 * mt * t * cx + t * t * p1x,
        y: mt * mt * p0y + 2 * mt * t * cy + t * t * p1y
    };
}
function quadTangent(p0x, p0y, cx, cy, p1x, p1y, t) {
    return {
        x: 2 * (1 - t) * (cx - p0x) + 2 * t * (p1x - cx),
        y: 2 * (1 - t) * (cy - p0y) + 2 * t * (p1y - cy)
    };
}
function drawDiamond(gfx, cx, cy, radius, fill, stroke, strokeWidth, alpha = 1) {
    gfx.lineStyle({ width: strokeWidth, color: stroke, alpha: alpha * 0.95, join: PIXI.LINE_JOIN.MITER });
    gfx.beginFill(fill, alpha);
    gfx.moveTo(cx, cy - radius);
    gfx.lineTo(cx + radius, cy);
    gfx.lineTo(cx, cy + radius);
    gfx.lineTo(cx - radius, cy);
    gfx.closePath();
    gfx.endFill();
}
function drawTargetingOverlay(nowSec) {
    const gfx = _state.pixiGraphics;
    if (!gfx || gfx.destroyed)
        return;
    gfx.clear();
    const attacker = _state.attacker;
    const target = _state.target;
    if (!attacker || !target || attacker.destroyed || target.destroyed)
        return;
    // When moving (melee approach or Ctrl waypoints), draw the targeting arc from the
    // landing silhouette to the target; when attacking from place, draw from the token itself.
    const useMoveOrigin = _state.needsMove && _state.moveDest && !_state.pathBlocked;
    const originCenter = useMoveOrigin
        ? _state.moveDest.center
        : getTokenSourceCenter(attacker);
    const tCenter = target.center ?? getTokenSourceCenter(target);
    const gridSize = Number(canvas?.grid?.size) || 100;
    const scaleRef = Math.max(0.55, Math.min(2.2, gridSize / 100));
    const uiScale = Number(canvas?.dimensions?.uiScale) || scaleRef;
    const targetRadius = Math.max(target.w || gridSize, target.h || gridSize) * 0.54;
    const originRadius = Math.max(attacker.w || gridSize, attacker.h || gridSize) * 0.34;
    const dx = tCenter.x - originCenter.x;
    const dy = tCenter.y - originCenter.y;
    const distPx = Math.hypot(dx, dy);
    const palette = getStatusPalette(_state.rangeStatus);
    const isOut = _state.rangeStatus === "out-of-range";
    const strokeW = Math.max(1.5, 2 * uiScale);
    // 1) Native FVTT + dnd5e filigree target marker around the target token
    const breathe = Math.sin(nowSec * 3.4) * (2.2 * scaleRef);
    const rRing = targetRadius;
    // Soft tinted ground wash
    gfx.lineStyle(0);
    gfx.beginFill(palette.tint, isOut ? 0.08 : 0.09);
    gfx.drawCircle(tCenter.x, tCenter.y, rRing * 0.94);
    gfx.endFill();
    // Crisp double-edged gold/status ring (dark outline + clean metallic ring)
    gfx.lineStyle(strokeW * 2.5, palette.stroke, 0.78);
    gfx.drawCircle(tCenter.x, tCenter.y, rRing);
    gfx.lineStyle(strokeW * 1.15, palette.fill, isOut ? 0.85 : 0.96);
    gfx.drawCircle(tCenter.x, tCenter.y, rRing);
    // Subtle inner filigree hairline
    gfx.lineStyle(Math.max(1, 1.1 * scaleRef), palette.highlight, isOut ? 0.28 : 0.42);
    gfx.drawCircle(tCenter.x, tCenter.y, rRing - 3.5 * scaleRef);
    // 4 cardinal dnd5e diamond pips on the ring (N / E / S / W)
    const pipR = 3.6 * scaleRef;
    for (let i = 0; i < 4; i++) {
        const ang = i * (Math.PI * 0.5);
        const px = tCenter.x + Math.cos(ang) * rRing;
        const py = tCenter.y + Math.sin(ang) * rRing;
        drawDiamond(gfx, px, py, pipR, palette.highlight, palette.stroke, strokeW * 0.85, isOut ? 0.85 : 0.98);
    }
    // 4 Foundry-style corner target chevrons on the diagonals (45° / 135° / 225° / 315°)
    // gently breathing inward toward the target (matching Token#_drawTargetArrows aesthetic)
    const chevDist = rRing + 5.5 * scaleRef + breathe;
    const chevLen = 11.5 * scaleRef;
    const chevHalfW = 7.2 * scaleRef;
    for (let i = 0; i < 4; i++) {
        const ang = Math.PI * 0.25 + i * (Math.PI * 0.5);
        const ux = Math.cos(ang);
        const uy = Math.sin(ang);
        const px = -uy;
        const py = ux;
        // Tip points inward toward tCenter
        const tipX = tCenter.x + ux * chevDist;
        const tipY = tCenter.y + uy * chevDist;
        const leftX = tipX + ux * chevLen + px * chevHalfW;
        const leftY = tipY + uy * chevLen + py * chevHalfW;
        const backX = tipX + ux * (chevLen * 0.58);
        const backY = tipY + uy * (chevLen * 0.58);
        const rightX = tipX + ux * chevLen - px * chevHalfW;
        const rightY = tipY + uy * chevLen - py * chevHalfW;
        gfx.lineStyle({ width: strokeW, color: palette.stroke, alpha: 0.95, join: PIXI.LINE_JOIN.BEVEL });
        gfx.beginFill(palette.fill, isOut ? 0.88 : 0.98);
        gfx.moveTo(tipX, tipY);
        gfx.lineTo(leftX, leftY);
        gfx.lineTo(backX, backY);
        gfx.lineTo(rightX, rightY);
        gfx.closePath();
        gfx.endFill();
    }
    // 2) Crisp FVTT-ruler-inspired curved dashed targeting line
    if (distPx > 8) {
        const ux = dx / distPx;
        const uy = dy / distPx;
        const startOffset = Math.min(originRadius, distPx * 0.25);
        const endOffset = Math.min(rRing + 4 * scaleRef, distPx * 0.45);
        const p0x = originCenter.x + ux * startOffset;
        const p0y = originCenter.y + uy * startOffset;
        const p1x = tCenter.x - ux * endOffset;
        const p1y = tCenter.y - uy * endOffset;
        const segDist = Math.hypot(p1x - p0x, p1y - p0y);
        if (segDist > 4) {
            const midX = (p0x + p1x) * 0.5;
            const midY = (p0y + p1y) * 0.5;
            const activeOpt = _state.attacks[_state.selectedIndex];
            const effOpt = activeOpt ? resolveEffectiveOption(activeOpt, _state.directDistance) : null;
            const bow = (useMoveOrigin && effOpt?.isMelee)
                ? clamp(segDist * 0.14, 6 * scaleRef, 20 * scaleRef)
                : clamp(segDist * 0.2, 14 * scaleRef, 84 * scaleRef);
            const cx = midX;
            const cy = midY - bow;
            // Subtle guide thread underneath so the trajectory stays readable between dashes
            gfx.lineStyle({ width: 2.2 * scaleRef, color: palette.stroke, alpha: 0.32, cap: PIXI.LINE_CAP.ROUND });
            gfx.moveTo(p0x, p0y);
            gfx.quadraticCurveTo(cx, cy, p1x, p1y);
            // Clean outlined dashes flowing calmly toward the target (native Foundry ruler crispness)
            const dashCount = Math.max(3, Math.min(24, Math.round(segDist / (26 * scaleRef))));
            const flowSpeed = isOut ? 0.35 : 0.85;
            const phase = (nowSec * flowSpeed) % 1;
            const dashRatio = isOut ? 0.42 : 0.52;
            for (let i = 0; i < dashCount; i++) {
                const t0 = (i + phase) / dashCount;
                const t1 = Math.min(0.95, t0 + dashRatio / dashCount);
                if (t0 >= 0.94 || t1 <= t0 + 0.005)
                    continue;
                const aPt = quadPoint(p0x, p0y, cx, cy, p1x, p1y, Math.max(0.01, t0));
                const bPt = quadPoint(p0x, p0y, cx, cy, p1x, p1y, t1);
                const edgeFade = Math.min(1, t0 * 5, (0.96 - t0) * 6);
                const alpha = (isOut ? 0.78 : 0.96) * clamp(edgeFade, 0.25, 1);
                // Crisp dark casing (Foundry ruler style)
                gfx.lineStyle({ width: 6.4 * scaleRef, color: palette.stroke, alpha: alpha * 0.92, cap: PIXI.LINE_CAP.ROUND });
                gfx.moveTo(aPt.x, aPt.y);
                gfx.lineTo(bPt.x, bPt.y);
                // Solid metallic/status dash fill
                gfx.lineStyle({ width: 3.4 * scaleRef, color: palette.fill, alpha, cap: PIXI.LINE_CAP.ROUND });
                gfx.moveTo(aPt.x, aPt.y);
                gfx.lineTo(bPt.x, bPt.y);
                // Subtle inner highlight
                gfx.lineStyle({ width: 1.1 * scaleRef, color: palette.highlight, alpha: alpha * 0.7, cap: PIXI.LINE_CAP.ROUND });
                gfx.moveTo(aPt.x, aPt.y);
                gfx.lineTo(bPt.x, bPt.y);
            }
            // Origin anchor diamond (dnd5e waypoint motif)
            drawDiamond(gfx, p0x, p0y, 5.2 * scaleRef, palette.fill, palette.stroke, strokeW, 0.96);
            drawDiamond(gfx, p0x, p0y, 2.2 * scaleRef, palette.highlight, palette.highlight, 0, 0.95);
            // Heraldic arrowhead aligned with curve tangent at the target ring
            const tan = quadTangent(p0x, p0y, cx, cy, p1x, p1y, 0.98);
            const tLen = Math.hypot(tan.x, tan.y) || 1;
            const tx = tan.x / tLen;
            const ty = tan.y / tLen;
            const px = -ty;
            const py = tx;
            const headLen = 17 * scaleRef;
            const headWidth = 9.5 * scaleRef;
            const tipX = p1x + tx * (4 * scaleRef);
            const tipY = p1y + ty * (4 * scaleRef);
            const leftX = tipX - tx * headLen + px * headWidth;
            const leftY = tipY - ty * headLen + py * headWidth;
            const notchX = tipX - tx * (headLen * 0.66);
            const notchY = tipY - ty * (headLen * 0.66);
            const rightX = tipX - tx * headLen - px * headWidth;
            const rightY = tipY - ty * headLen - py * headWidth;
            gfx.lineStyle({ width: strokeW, color: palette.stroke, alpha: 0.96, join: PIXI.LINE_JOIN.BEVEL });
            gfx.beginFill(palette.fill, isOut ? 0.88 : 0.98);
            gfx.moveTo(tipX, tipY);
            gfx.lineTo(leftX, leftY);
            gfx.lineTo(notchX, notchY);
            gfx.lineTo(rightX, rightY);
            gfx.closePath();
            gfx.endFill();
            // Inner arrowhead highlight spine
            gfx.lineStyle({ width: Math.max(1, 1.3 * scaleRef), color: palette.highlight, alpha: 0.85, cap: PIXI.LINE_CAP.ROUND });
            gfx.moveTo(tipX - tx * (3 * scaleRef), tipY - ty * (3 * scaleRef));
            gfx.lineTo(notchX + tx * (1.5 * scaleRef), notchY + ty * (1.5 * scaleRef));
        }
    }
}
/* ─── Compact Weapon HUD Badge ─── */
function escapeHtml(str) {
    return String(str ?? "")
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll("\"", "&quot;");
}
function ensureHudElement() {
    if (_state.hudEl && document.body.contains(_state.hudEl))
        return _state.hudEl;
    const el = document.createElement("div");
    el.className = "ss-drag-attack-hud";
    el.setAttribute("aria-hidden", "true");
    document.body.appendChild(el);
    _state.hudEl = el;
    _state.hudRenderKey = "";
    return el;
}
function removeHudElement() {
    if (_state.switchAnimTimer) {
        clearTimeout(_state.switchAnimTimer);
        _state.switchAnimTimer = null;
    }
    _state.hudEl?.remove();
    _state.hudEl = null;
    _state.hudRenderKey = "";
    _state.hudWidth = 0;
    _state.hudHeight = 0;
}
function renderHudContent(triggerSwitchAnim = false) {
    const rawOption = _state.attacks[_state.selectedIndex] ?? null;
    if (!rawOption || !_state.target) {
        removeHudElement();
        return;
    }
    const option = resolveEffectiveOption(rawOption, _state.directDistance);
    const el = ensureHudElement();
    const unitSuffix = formatUnitLabel(option.units);
    const distText = unitSuffix
        ? `${formatDistanceValue(_state.displayDistance)} ${unitSuffix}`
        : formatDistanceValue(_state.displayDistance);
    // Primary mode badge always displays official dnd5e attack terminology
    // (Melee / Ranged / Thrown localized via DND5E.* keys).
    let modeTag;
    if (option.isThrown) {
        modeTag = localizeDnd5e("DND5E.ATTACK.Mode.Thrown", "mode.thrown", "Thrown");
    }
    else if (option.isMelee) {
        modeTag = localizeDnd5e("DND5E.ATTACK.Type.Melee", "mode.melee", "Melee");
    }
    else {
        modeTag = localizeDnd5e("DND5E.ATTACK.Mode.Ranged", "mode.ranged", "Ranged");
    }
    // Secondary warning/condition chip only when relevant (Long Range / Out of Range / Dash / No Path).
    let statusChip = "";
    if (_state.needsMove && _state.pathBlocked) {
        statusChip = localize("status.noPath", "No path");
    }
    else if (_state.needsMove && option.isMelee) {
        if (_state.rangeStatus === "long-range") {
            statusChip = localize("status.dash", "Dash");
        }
        else if (_state.rangeStatus === "out-of-range") {
            statusChip = localize("status.tooFar", "Too far");
        }
    }
    else if (_state.rangeStatus === "long-range") {
        statusChip = localizeDnd5e("DND5E.RangeLong", "status.longRange", "Long Range");
    }
    else if (_state.rangeStatus === "out-of-range") {
        statusChip = localize("status.outOfRange", "Out of range");
    }
    const renderKey = [
        option.id,
        option.name,
        option.img,
        option.isMelee ? "m" : (option.isThrown ? "t" : "r"),
        _state.rangeStatus,
        distText,
        modeTag,
        statusChip,
        _state.selectedIndex,
        _state.attacks.length
    ].join("|");
    if (renderKey !== _state.hudRenderKey) {
        _state.hudRenderKey = renderKey;
        _state.hudWidth = 0;
        _state.hudHeight = 0;
        el.dataset.rangeStatus = _state.rangeStatus;
        let dotsHtml = "";
        if (_state.attacks.length > 1) {
            const dots = _state.attacks
                .map((_, idx) => `<span class="ss-drag-attack-dot${idx === _state.selectedIndex ? " is-active" : ""}"></span>`)
                .join("");
            dotsHtml = `<div class="ss-drag-attack-dots">${dots}</div>`;
        }
        const statusHtml = statusChip
            ? `<span class="ss-drag-attack-status">${escapeHtml(statusChip)}</span>`
            : "";
        el.innerHTML = `
      <div class="ss-drag-attack-card">
        <div class="ss-drag-attack-icon-wrap">
          <img class="ss-drag-attack-icon" src="${escapeHtml(option.img)}" alt="" />
        </div>
        <div class="ss-drag-attack-meta">
          <div class="ss-drag-attack-name">${escapeHtml(option.name)}</div>
          <div class="ss-drag-attack-sub">
            <span class="ss-drag-attack-dist">${escapeHtml(distText)}</span>
            <span class="ss-drag-attack-tag">${escapeHtml(modeTag)}</span>
            ${statusHtml}
          </div>
        </div>
      </div>
      ${dotsHtml}
    `;
    }
    if (triggerSwitchAnim) {
        el.classList.remove("is-switching");
        void el.offsetWidth;
        el.classList.add("is-switching");
        if (_state.switchAnimTimer)
            clearTimeout(_state.switchAnimTimer);
        _state.switchAnimTimer = setTimeout(() => {
            _state.hudEl?.classList.remove("is-switching");
            _state.switchAnimTimer = null;
        }, 160);
    }
}
function positionHudElement() {
    const el = _state.hudEl;
    const target = _state.target;
    if (!el || !target || target.destroyed || !canvas?.stage)
        return;
    const tCenter = target.center ?? getTokenSourceCenter(target);
    const topY = (Number(target.y ?? tCenter.y) || tCenter.y) - 10;
    let clientX = 0;
    let clientY = 0;
    if (typeof canvas.clientCoordinatesFromCanvas === "function") {
        const pt = canvas.clientCoordinatesFromCanvas({ x: tCenter.x, y: topY });
        clientX = pt.x;
        clientY = pt.y;
    }
    else {
        const canvasEl = canvas.app?.canvas ?? canvas.app?.view;
        if (!canvasEl)
            return;
        const rect = canvasEl.getBoundingClientRect();
        const wt = canvas.stage.worldTransform;
        clientX = rect.left + tCenter.x * wt.a + topY * wt.c + wt.tx;
        clientY = rect.top + tCenter.x * wt.b + topY * wt.d + wt.ty;
    }
    const pad = 12;
    let w = _state.hudWidth;
    let h = _state.hudHeight;
    if (w <= 0 || h <= 0) {
        w = el.offsetWidth || 190;
        h = el.offsetHeight || 52;
        _state.hudWidth = w;
        _state.hudHeight = h;
    }
    const halfW = w * 0.5;
    const clampedX = clamp(clientX, pad + halfW, window.innerWidth - pad - halfW);
    let placedY = clientY - h - 10;
    if (placedY < pad) {
        const bottomY = (Number(target.y ?? tCenter.y) || tCenter.y) + (Number(target.h ?? 100) || 100) + 12;
        if (typeof canvas.clientCoordinatesFromCanvas === "function") {
            placedY = canvas.clientCoordinatesFromCanvas({ x: tCenter.x, y: bottomY }).y;
        }
        else {
            placedY = clientY + 80;
        }
        placedY = clamp(placedY, pad, window.innerHeight - pad - h);
    }
    el.style.transform = `translate3d(${Math.round(clampedX - halfW)}px, ${Math.round(placedY)}px, 0)`;
}
/* ─── Approach & Mode Evaluation ─── */
function getActiveDragContext(attacker) {
    const contexts = attacker?.mouseInteractionManager?.interactionData?.contexts;
    if (!contexts || typeof contexts !== "object")
        return null;
    return contexts[attacker?.document?.id] ?? null;
}
function syncMovePathMetrics(attacker, target, option, ctx) {
    if (!_state.needsMove)
        return;
    const aRect = getTokenSourceRect(attacker);
    const tRect = getTokenSourceRect(target);
    const moveSpeed = getActorMoveSpeed(attacker, option.units);
    if (!_state.moveDest) {
        _state.pathBlocked = true;
        _state.pathSearching = false;
        _state.displayDistance = _state.directDistance;
        _state.rangeStatus = "out-of-range";
        return;
    }
    const foundPath = ctx?.foundPath;
    const searching = Boolean(ctx?.searching);
    _state.pathSearching = searching;
    if (Array.isArray(foundPath) && foundPath.length >= 2) {
        const pathDist = measureFoundPathDistance(foundPath);
        const lastWp = foundPath[foundPath.length - 1];
        const lastRect = {
            x: Number(lastWp?.x ?? _state.moveDest.x),
            y: Number(lastWp?.y ?? _state.moveDest.y),
            w: aRect.w,
            h: aRect.h,
            elevation: Number(lastWp?.elevation ?? aRect.elevation) || 0
        };
        if (option.isMelee) {
            const endToTarget = measureRectDistance(lastRect, tRect);
            const blocked = !searching && endToTarget > option.normalRange + 0.05;
            _state.pathBlocked = blocked;
            _state.displayDistance = pathDist !== null ? pathDist : _state.directDistance;
            _state.rangeStatus = evaluateApproachStatus(_state.displayDistance, moveSpeed, blocked);
        }
        else {
            // Ranged attack from the final Ctrl waypoint: check that the path actually reached `moveDest`,
            // and report the shooting distance from that vantage point (while Foundry's ruler shows travel distance).
            const endErrPx = Math.hypot(lastRect.x - _state.moveDest.x, lastRect.y - _state.moveDest.y);
            const gridSize = Number(canvas?.grid?.size) || 100;
            const blocked = !searching && endErrPx > gridSize * 0.6;
            const shotDist = measureRectDistance(lastRect, tRect);
            _state.pathBlocked = blocked;
            _state.displayDistance = shotDist;
            _state.rangeStatus = blocked ? "out-of-range" : evaluateRangedStatus(shotDist, option);
        }
    }
    else if (!searching && Array.isArray(foundPath) && foundPath.length <= 1) {
        _state.pathBlocked = true;
        _state.displayDistance = _state.directDistance;
        _state.rangeStatus = "out-of-range";
    }
    else {
        // Path still computing: provide immediate distance estimate without flickering to 0.
        const destRect = {
            x: _state.moveDest.x,
            y: _state.moveDest.y,
            w: aRect.w,
            h: aRect.h,
            elevation: aRect.elevation
        };
        _state.pathBlocked = false;
        if (option.isMelee) {
            _state.displayDistance = measureRectDistance(aRect, destRect);
            _state.rangeStatus = evaluateApproachStatus(_state.displayDistance, moveSpeed, false);
        }
        else {
            const shotDist = measureRectDistance(destRect, tRect);
            _state.displayDistance = shotDist;
            _state.rangeStatus = evaluateRangedStatus(shotDist, option);
        }
    }
}
/**
 * Apply either:
 *  - "attack from place" (ranged without waypoints, or melee already in reach without waypoints)
 *    -> hide silhouette & ruler completely;
 *  - "move + attack" (melee approach, or any weapon after Ctrl waypoints)
 *    -> route v14 pathfinder + silhouette + ruler through all waypoints to the strike/vantage cell.
 */
function applySelectedWeaponMode(attacker, target, ctx, triggerSwitchAnim = false) {
    const rawOption = _state.attacks[_state.selectedIndex] ?? null;
    if (!rawOption || !attacker || !target)
        return;
    const { rect: anchorRect, hasWaypoints, lastWaypoint } = getAnchorRect(attacker, ctx);
    const dragElev = getDragElevation(attacker, ctx);
    const tRect = getTokenSourceRect(target);
    const distFromAnchor = measureRectDistance(anchorRect, tRect);
    _state.directDistance = distFromAnchor;
    _state.lastWaypointsSig = getWaypointsSignature(ctx);
    const option = resolveEffectiveOption(rawOption, distFromAnchor);
    const needsMove = hasWaypoints || (option.isMelee && distFromAnchor > option.normalRange + 0.05);
    _state.needsMove = needsMove;
    if (!needsMove) {
        // Ranged without waypoints OR melee already in reach without waypoints: stay put.
        _state.moveDest = null;
        _state.lastAppliedDestKey = "";
        _state.pathBlocked = false;
        _state.pathSearching = false;
        _state.displayDistance = distFromAnchor;
        _state.rangeStatus = evaluateRangedStatus(distFromAnchor, option);
        suppressNativeDragVisuals(attacker, ctx);
    }
    else {
        let plan = null;
        let snapDest = true;
        if (!option.isMelee || distFromAnchor <= option.normalRange + 0.05) {
            // Stop at the last Ctrl waypoint (vantage point for ranged, or already-in-reach melee spot).
            plan = {
                x: anchorRect.x,
                y: anchorRect.y,
                center: { x: anchorRect.x + anchorRect.w * 0.5, y: anchorRect.y + anchorRect.h * 0.5 },
                key: `wp:${_state.lastWaypointsSig}@${Math.round(dragElev * 10)}`
            };
            snapDest = lastWaypoint?.snapped !== false;
        }
        else {
            // Melee weapon out of reach from anchor (either token start or last Ctrl waypoint):
            // find the best free reach cell at `dragElev` relative to the anchor and cursor side.
            const qx = _state.lastCursorPos ? Math.round(_state.lastCursorPos.x / 16) : 0;
            const qy = _state.lastCursorPos ? Math.round(_state.lastCursorPos.y / 16) : 0;
            const cacheKey = `${attacker.id}|${target.id}|${option.id}|${option.normalRange}|${Math.round(anchorRect.x)},${Math.round(anchorRect.y)}|${Math.round(dragElev * 10)}|${qx},${qy}`;
            let meleePlan;
            if (_state.meleePlanCacheKey === cacheKey) {
                meleePlan = _state.meleePlanCache;
            }
            else {
                meleePlan = findMeleeApproachPosition(attacker, target, option, _state.lastCursorPos, anchorRect, dragElev);
                _state.meleePlanCacheKey = cacheKey;
                _state.meleePlanCache = meleePlan;
            }
            if (meleePlan) {
                plan = {
                    ...meleePlan,
                    key: `${_state.lastWaypointsSig}|${meleePlan.key}@${Math.round(dragElev * 10)}`
                };
            }
        }
        _state.moveDest = plan;
        if (!plan) {
            _state.lastAppliedDestKey = "";
            _state.pathBlocked = true;
            _state.pathSearching = false;
            _state.displayDistance = distFromAnchor;
            _state.rangeStatus = "out-of-range";
            suppressNativeDragVisuals(attacker, ctx);
        }
        else {
            resetAttackerLean(attacker);
            restoreNativeDragVisuals(attacker, false);
            if (_state.lastAppliedDestKey !== plan.key) {
                _state.lastAppliedDestKey = plan.key;
                try {
                    attacker._updateDragDestination?.(plan.center, { snap: snapDest });
                }
                catch (err) {
                    console.warn(`${MODULE_ID} | dragAttack _updateDragDestination failed:`, err);
                }
            }
            syncMovePathMetrics(attacker, target, option, ctx);
            if (_state.pathBlocked) {
                suppressNativeDragVisuals(attacker, ctx);
            }
        }
    }
    ensurePixiOverlay();
    renderHudContent(triggerSwitchAnim);
    drawTargetingOverlay(performance.now() * 0.001);
    positionHudElement();
}
/* ─── Ticker & Wheel Handlers ─── */
function startTicker() {
    if (_state.tickerFn)
        return;
    const ticker = canvas?.app?.ticker;
    if (!ticker)
        return;
    _state.lastTickMs = performance.now();
    const fn = () => {
        if (!_state.active || !_state.target || !_state.attacker)
            return;
        const nowMs = performance.now();
        const dtSec = Math.max(0.001, (nowMs - _state.lastTickMs) * 0.001);
        _state.lastTickMs = nowMs;
        const rawOption = _state.attacks[_state.selectedIndex] ?? null;
        const option = rawOption ? resolveEffectiveOption(rawOption, _state.directDistance) : null;
        const ctx = getActiveDragContext(_state.attacker);
        // React immediately if the player added (Ctrl+Click) or removed (Right-Click) waypoints while hovered.
        const wpSig = getWaypointsSignature(ctx);
        if (wpSig !== _state.lastWaypointsSig && option) {
            _state.lastAppliedDestKey = "";
            applySelectedWeaponMode(_state.attacker, _state.target, ctx, false);
        }
        else if (_state.needsMove && option) {
            // Keep distance/blocked status live as v14's async pathfinder resolves `context.foundPath`.
            const prevBlocked = _state.pathBlocked;
            syncMovePathMetrics(_state.attacker, _state.target, option, ctx);
            if (_state.pathBlocked && !prevBlocked) {
                suppressNativeDragVisuals(_state.attacker, ctx);
            }
            else if (!_state.pathBlocked && prevBlocked && _state.moveDest) {
                restoreNativeDragVisuals(_state.attacker, false);
            }
            renderHudContent(false);
        }
        // Keep native silhouette & ruler strictly hidden when attacking from place or path is blocked.
        if (!_state.needsMove || _state.pathBlocked) {
            if (_state.hiddenClonedToken && !_state.hiddenClonedToken.destroyed) {
                hideCloneObject(_state.hiddenClonedToken);
            }
            else if (ctx?.clonedToken && !ctx.clonedToken.destroyed) {
                hideCloneObject(ctx.clonedToken);
                _state.hiddenClonedToken = ctx.clonedToken;
            }
            if (_state.hiddenRuler && !_state.hiddenRuler.destroyed) {
                _state.hiddenRuler.visible = false;
            }
            else if (_state.attacker.ruler && !_state.attacker.ruler.destroyed) {
                _state.attacker.ruler.visible = false;
                _state.hiddenRuler = _state.attacker.ruler;
            }
        }
        updateAttackerLean(_state.attacker, _state.target, dtSec);
        drawTargetingOverlay(nowMs * 0.001);
        positionHudElement();
    };
    _state.tickerFn = fn;
    ticker.add(fn);
}
function stopTicker() {
    if (_state.tickerFn) {
        canvas?.app?.ticker?.remove?.(_state.tickerFn);
        _state.tickerFn = null;
    }
}
function cycleSelectedWeapon(step) {
    const count = _state.attacks.length;
    if (count <= 1 || !_state.active || !_state.target || !_state.attacker)
        return;
    _state.selectedIndex = (_state.selectedIndex + step + count) % count;
    _state.manualSelected = true;
    const chosen = _state.attacks[_state.selectedIndex];
    const actorKey = getActorKey(_state.attacker);
    if (actorKey && chosen) {
        _lastChoiceByActor.set(actorKey, chosen.id);
    }
    // Reset cached destination key so switching between weapons recalculates cleanly.
    _state.lastAppliedDestKey = "";
    const ctx = getActiveDragContext(_state.attacker);
    applySelectedWeaponMode(_state.attacker, _state.target, ctx, true);
}
function installWheelListener() {
    if (_state.wheelListener)
        return;
    const onWheel = (e) => {
        if (!_state.active || !_state.target)
            return;
        // Allow Ctrl+Wheel to still adjust drag elevation natively in Foundry v14.
        if (e?.ctrlKey || e?.metaKey)
            return;
        // Block canvas zoom (and Shift token rotation) whenever locked onto an enemy target.
        e.preventDefault();
        e.stopImmediatePropagation();
        const rawDelta = Math.abs(Number(e.deltaY) || 0) >= Math.abs(Number(e.deltaX) || 0)
            ? Number(e.deltaY) || 0
            : Number(e.deltaX) || 0;
        if (rawDelta === 0)
            return;
        cycleSelectedWeapon(rawDelta > 0 ? 1 : -1);
    };
    _state.wheelListener = onWheel;
    window.addEventListener("wheel", onWheel, { capture: true, passive: false });
}
function removeWheelListener() {
    if (_state.wheelListener) {
        window.removeEventListener("wheel", _state.wheelListener, { capture: true });
        _state.wheelListener = null;
    }
}
function installKeyListener() {
    if (_state.keyListener)
        return;
    const onKeyDown = (e) => {
        if (!_state.active || !_state.target)
            return;
        const code = e?.code;
        if (code !== "KeyA" && code !== "KeyD")
            return;
        // Ignore when typing in an input (safety guard) or when modifier keys are held.
        if (e.ctrlKey || e.metaKey || e.altKey)
            return;
        e.preventDefault();
        e.stopImmediatePropagation();
        if (e.repeat)
            return;
        cycleSelectedWeapon(code === "KeyD" ? 1 : -1);
    };
    _state.keyListener = onKeyDown;
    window.addEventListener("keydown", onKeyDown, { capture: true });
}
function removeKeyListener() {
    if (_state.keyListener) {
        window.removeEventListener("keydown", _state.keyListener, { capture: true });
        _state.keyListener = null;
    }
}
/* ─── Lock / Unlock Target & Full Cleanup ─── */
function lockTarget(attacker, target, context, cursorPos) {
    const targetChanged = _state.target !== target;
    _state.target = target;
    _state.lastCursorPos = cursorPos ? { x: cursorPos.x, y: cursorPos.y } : null;
    const { rect: anchorRect } = getAnchorRect(attacker, context);
    const tRect = getTokenSourceRect(target);
    _state.directDistance = measureRectDistance(anchorRect, tRect);
    if (targetChanged) {
        _state.manualSelected = false;
        _state.lastAppliedDestKey = "";
        _state.selectedIndex = pickBestAttackIndex(attacker, _state.attacks, _state.directDistance);
    }
    applySelectedWeaponMode(attacker, target, context, false);
    startTicker();
}
function unlockTarget(attacker) {
    if (!_state.target && !_state.pixiContainer && !_state.hudEl)
        return;
    _state.target = null;
    _state.manualSelected = false;
    _state.needsMove = false;
    _state.moveDest = null;
    _state.lastAppliedDestKey = "";
    _state.lastWaypointsSig = "";
    _state.meleePlanCacheKey = "";
    _state.meleePlanCache = null;
    _state.pathBlocked = false;
    _state.pathSearching = false;
    stopTicker();
    destroyPixiOverlay();
    removeHudElement();
    restoreNativeDragVisuals(attacker, true);
}
function cleanupDragState(restoreVisuals = true) {
    const prevAttacker = _state.attacker;
    stopTicker();
    removeWheelListener();
    removeKeyListener();
    destroyPixiOverlay();
    removeHudElement();
    if (restoreVisuals) {
        restoreNativeDragVisuals(prevAttacker, true);
    }
    else {
        _state.hiddenClonedToken = null;
        _state.hiddenRuler = null;
        if (prevAttacker && !prevAttacker.destroyed) {
            resetAttackerLean(prevAttacker);
        }
    }
    _state.active = false;
    _state.attacker = null;
    _state.attacks = [];
    _state.target = null;
    _state.selectedIndex = 0;
    _state.manualSelected = false;
    _state.directDistance = 0;
    _state.displayDistance = 0;
    _state.rangeStatus = "in-range";
    _state.needsMove = false;
    _state.moveDest = null;
    _state.lastAppliedDestKey = "";
    _state.lastWaypointsSig = "";
    _state.meleePlanCacheKey = "";
    _state.meleePlanCache = null;
    _state.pathBlocked = false;
    _state.pathSearching = false;
    _state.lastCursorPos = null;
}
/* ─── Execute Native Attack (Immediate or After Approach Arrival) ─── */
async function executeDragAttack(attacker, target, option, nativeEvent) {
    if (!attacker || !target || attacker.destroyed || target.destroyed || !option)
        return;
    try {
        const currentTargets = game.user?.targets;
        const alreadyOnlyTarget = currentTargets?.size === 1 && currentTargets.has(target);
        if (!alreadyOnlyTarget && typeof target.setTarget === "function") {
            target.setTarget(true, {
                user: game.user,
                releaseOthers: true,
                groupSelection: false
            });
        }
    }
    catch (err) {
        console.warn(`${MODULE_ID} | dragAttack setTarget failed:`, err);
    }
    const actorKey = getActorKey(attacker);
    if (actorKey) {
        _lastChoiceByActor.set(actorKey, option.id);
    }
    try {
        if (typeof option.execute === "function") {
            await option.execute({ attacker, target, event: nativeEvent });
            return;
        }
        // For hybrid melee/thrown weapons, pre-select dnd5e v6's remembered attackMode flag
        // so `AttackActivity#_triggerSubsequentActions -> rollAttack` and midi-qol both default
        // to `"thrown"` or melee mode automatically without forcing the user to switch it manually.
        if (option.attackMode && option.item && option.activity?.id && typeof option.item.setFlag === "function") {
            try {
                const flagKey = `last.${option.activity.id}.attackMode`;
                if (option.item.getFlag?.("dnd5e", flagKey) !== option.attackMode) {
                    await option.item.setFlag("dnd5e", flagKey, option.attackMode);
                }
            }
            catch (err) {
                console.warn(`${MODULE_ID} | dragAttack setFlag attackMode failed:`, err);
            }
        }
        const useConfig = { event: nativeEvent };
        if (option.attackMode) {
            useConfig.attackMode = option.attackMode;
        }
        if (option.activity && typeof option.activity.use === "function") {
            await option.activity.use(useConfig);
            return;
        }
        if (option.item && typeof option.item.use === "function") {
            await option.item.use(useConfig);
        }
    }
    catch (err) {
        console.warn(`${MODULE_ID} | dragAttack invoke failed:`, err);
    }
}
/**
 * Wait for the committed drag movement to finish animating, confirm the token
 * reached melee range of `target`, and then trigger the attack.
 */
function waitForApproachAndAttack(attacker, target, option, nativeEvent) {
    const startRect = getTokenSourceRect(attacker);
    let settled = false;
    let hookId = null;
    let safetyTimer = null;
    const finish = async (didMove) => {
        if (settled)
            return;
        settled = true;
        if (hookId !== null) {
            Hooks.off("updateToken", hookId);
            hookId = null;
        }
        if (safetyTimer) {
            clearTimeout(safetyTimer);
            safetyTimer = null;
        }
        if (!attacker || !target || attacker.destroyed || target.destroyed)
            return;
        if (didMove) {
            try {
                const animPromise = attacker.movementAnimationPromise;
                if (animPromise) {
                    await Promise.race([
                        animPromise.catch(() => { }),
                        new Promise((r) => setTimeout(r, 4500))
                    ]);
                }
            }
            catch { /* ignore */ }
        }
        if (attacker.destroyed || target.destroyed)
            return;
        if (option.isMelee) {
            const finalDist = measureTokenDistance(attacker, target);
            if (finalDist <= option.normalRange + 0.05) {
                await executeDragAttack(attacker, target, option, nativeEvent);
            }
        }
        else if (didMove) {
            await executeDragAttack(attacker, target, option, nativeEvent);
        }
    };
    hookId = Hooks.on("updateToken", (doc, changes) => {
        if (doc?.id !== attacker?.document?.id)
            return;
        if (!("x" in changes) && !("y" in changes) && !("elevation" in changes))
            return;
        // Allow Token#_onUpdate a brief tick to attach `movementAnimationPromise`.
        setTimeout(() => { void finish(true); }, 30);
    });
    // Fallback in case the movement update was blocked or resolved synchronously.
    safetyTimer = setTimeout(() => {
        const cur = getTokenSourceRect(attacker);
        const moved = Math.hypot(cur.x - startRect.x, cur.y - startRect.y) > 2;
        void finish(moved);
    }, 900);
}
/* ─── libWrapper Registration on Token.prototype ─── */
function resolveTokenMethodTarget(method) {
    const cfgCls = CONFIG?.Token?.objectClass;
    const baseCls = foundry?.canvas?.placeables?.Token;
    if (cfgCls?.prototype
        && Object.prototype.hasOwnProperty.call(cfgCls.prototype, method)
        && typeof cfgCls.prototype[method] === "function") {
        return `CONFIG.Token.objectClass.prototype.${method}`;
    }
    if (baseCls?.prototype && typeof baseCls.prototype[method] === "function") {
        return `foundry.canvas.placeables.Token.prototype.${method}`;
    }
    if (cfgCls?.prototype && typeof cfgCls.prototype[method] === "function") {
        return `CONFIG.Token.objectClass.prototype.${method}`;
    }
    return null;
}
function getSingleDragContext(token, event) {
    const contexts = event?.interactionData?.contexts
        ?? token?.mouseInteractionManager?.interactionData?.contexts;
    if (!contexts || typeof contexts !== "object")
        return null;
    const ids = Object.keys(contexts);
    if (ids.length !== 1)
        return null;
    return contexts[token?.document?.id] ?? null;
}
function refreshTargetAfterElevationChange(attacker) {
    if (!_state.active || _state.attacker !== attacker)
        return;
    const ctx = getActiveDragContext(attacker);
    if (!ctx)
        return;
    const cursorPos = _state.lastCursorPos;
    const dragElev = getDragElevation(attacker, ctx);
    const target = (isFeatureEnabled() && cursorPos)
        ? findAttackTargetAt(attacker, cursorPos, dragElev)
        : null;
    if (target) {
        _state.lastAppliedDestKey = "";
        lockTarget(attacker, target, ctx, cursorPos);
        return;
    }
    if (_state.target) {
        unlockTarget(attacker);
        if (cursorPos && typeof attacker._updateDragDestination === "function") {
            try {
                const shift = Boolean(game.keyboard?.isModifierActive?.("SHIFT"));
                attacker._updateDragDestination(cursorPos, { snap: !shift });
            }
            catch { /* ignore */ }
        }
    }
}
function installPatches() {
    if (_patchesInstalled)
        return;
    if (typeof libWrapper?.register !== "function") {
        console.warn(`${MODULE_ID} | dragAttack requires libWrapper.`);
        return;
    }
    const initTarget = resolveTokenMethodTarget("_initializeDragLeft");
    const moveTarget = resolveTokenMethodTarget("_onDragLeftMove");
    const dropTarget = resolveTokenMethodTarget("_onDragLeftDrop");
    const finalizeTarget = resolveTokenMethodTarget("_finalizeDragLeft");
    const elevTarget = resolveTokenMethodTarget("_changeDragElevation");
    if (!initTarget || !moveTarget || !dropTarget || !finalizeTarget) {
        console.warn(`${MODULE_ID} | dragAttack could not resolve Token drag methods.`);
        return;
    }
    libWrapper.register(MODULE_ID, initTarget, function (wrapped, event) {
        const res = wrapped.call(this, event);
        cleanupDragState();
        if (!isFeatureEnabled())
            return res;
        const ctx = getSingleDragContext(this, event);
        if (!ctx)
            return res;
        if (!this.isOwner && !game.user?.isGM)
            return res;
        const attacks = collectActorAttacks(this);
        if (!attacks.length)
            return res;
        _state.active = true;
        _state.attacker = this;
        _state.attacks = attacks;
        installWheelListener();
        installKeyListener();
        return res;
    }, "WRAPPER");
    libWrapper.register(MODULE_ID, moveTarget, function (wrapped, event) {
        if (!_state.active || _state.attacker !== this) {
            return wrapped.call(this, event);
        }
        const ctx = getSingleDragContext(this, event);
        const dest = event?.interactionData?.destination ?? null;
        if (dest && Number.isFinite(dest.x) && Number.isFinite(dest.y)) {
            _state.lastCursorPos = { x: dest.x, y: dest.y };
        }
        const dragElev = getDragElevation(this, ctx);
        const target = isFeatureEnabled()
            ? findAttackTargetAt(this, dest, dragElev)
            : null;
        if (target) {
            lockTarget(this, target, ctx, dest);
            try {
                canvas?._onDragCanvasPan?.(event);
            }
            catch { /* ignore */ }
            return;
        }
        if (_state.target) {
            unlockTarget(this);
        }
        return wrapped.call(this, event);
    }, "MIXED");
    libWrapper.register(MODULE_ID, dropTarget, function (wrapped, event) {
        // Respect Foundry v14's Ctrl-waypoint workflow: releasing LMB while holding Ctrl
        // keeps the drag open to place steps instead of committing a drop or attack.
        if (!event?.interactionData?.dropped && typeof this._shouldPreventDragLeftDrop === "function") {
            if (this._shouldPreventDragLeftDrop(event)) {
                return wrapped.call(this, event);
            }
        }
        if (_state.active && _state.attacker === this && _state.target) {
            const attacker = this;
            const target = _state.target;
            const rawOption = _state.attacks[_state.selectedIndex] ?? null;
            const option = rawOption ? resolveEffectiveOption(rawOption, _state.directDistance) : null;
            const needsMove = _state.needsMove;
            const moveDest = _state.moveDest;
            const pathBlocked = _state.pathBlocked;
            const nativeEvent = event?.nativeEvent ?? event ?? null;
            const ctx = getSingleDragContext(this, event);
            if (option && needsMove) {
                if (!moveDest || pathBlocked) {
                    // Suppress token movement while still chaining `wrapped` (clean WRAPPER compliance
                    // with libWrapper and modules like Baileywiki Mass Edit).
                    if (ctx) {
                        ctx.foundPath = ctx.origin ? [ctx.origin] : [];
                        ctx.waypoints = [];
                    }
                    cleanupDragState(true);
                    ui.notifications?.warn?.(localize("status.noPathWarn", "No unobstructed path to reach the target."));
                    return wrapped.call(this, event);
                }
                // Commit Foundry's native movement through all Ctrl waypoints to the strike/vantage cell,
                // then automatically trigger the attack upon arrival.
                cleanupDragState(false);
                const dropResult = wrapped.call(this, event);
                waitForApproachAndAttack(attacker, target, option, nativeEvent);
                return dropResult;
            }
            // Attack from current position (ranged/thrown or melee already within reach, no waypoints):
            // collapse `foundPath` so core performs a zero-update no-op while keeping the libWrapper
            // chain 100% intact for other modules.
            if (ctx) {
                ctx.foundPath = ctx.origin ? [ctx.origin] : [];
                ctx.waypoints = [];
            }
            cleanupDragState(true);
            const dropResult = wrapped.call(this, event);
            if (option) {
                setTimeout(() => {
                    void executeDragAttack(attacker, target, option, nativeEvent);
                }, 0);
            }
            return dropResult;
        }
        cleanupDragState(true);
        return wrapped.call(this, event);
    }, "WRAPPER");
    libWrapper.register(MODULE_ID, finalizeTarget, function (wrapped, event) {
        if (_state.attacker === this || _state.active) {
            cleanupDragState(true);
        }
        return wrapped.call(this, event);
    }, "WRAPPER");
    if (elevTarget) {
        libWrapper.register(MODULE_ID, elevTarget, function (wrapped, ...args) {
            const res = wrapped.call(this, ...args);
            if (_state.active && _state.attacker === this) {
                refreshTargetAfterElevationChange(this);
            }
            return res;
        }, "WRAPPER");
    }
    _patchesInstalled = true;
}
/* ─── Lifecycle Hooks & Public API ─── */
Hooks.once("init", () => {
    game.settings.register(MODULE_ID, `${SK}.enabled`, {
        name: `${MODULE_ID}.${SK}.enabled.name`,
        hint: `${MODULE_ID}.${SK}.enabled.hint`,
        scope: "client",
        config: true,
        type: Boolean,
        default: true,
        onChange: () => {
            syncSettingsCache();
            if (!_enabled)
                cleanupDragState(true);
        }
    });
    game.settings.register(MODULE_ID, `${SK}.combatOnly`, {
        name: `${MODULE_ID}.${SK}.combatOnly.name`,
        hint: `${MODULE_ID}.${SK}.combatOnly.hint`,
        scope: "client",
        config: true,
        type: Boolean,
        default: false,
        onChange: () => {
            syncSettingsCache();
            if (!isFeatureEnabled())
                cleanupDragState(true);
        }
    });
    syncSettingsCache();
    installPatches();
    registerAPI("dragAttack", {
        isEnabled: () => isFeatureEnabled(),
        isActive: () => Boolean(_state.active && _state.target),
        getState: () => ({
            active: _state.active,
            attacker: _state.attacker,
            target: _state.target,
            attacks: [..._state.attacks],
            selectedIndex: _state.selectedIndex,
            directDistance: _state.directDistance,
            displayDistance: _state.displayDistance,
            needsMove: _state.needsMove,
            moveDest: _state.moveDest,
            pathBlocked: _state.pathBlocked,
            rangeStatus: _state.rangeStatus
        }),
        registerProvider(fn) {
            if (typeof fn === "function")
                _externalProviders.add(fn);
        },
        unregisterProvider(fn) {
            _externalProviders.delete(fn);
        }
    });
});
Hooks.on("canvasTearDown", () => {
    cleanupDragState(true);
});
Hooks.on("deleteToken", (doc) => {
    if (_state.target && (_state.target.id === doc?.id || _state.target.document === doc)) {
        unlockTarget(_state.attacker);
    }
    if (_state.attacker && (_state.attacker.id === doc?.id || _state.attacker.document === doc)) {
        cleanupDragState(true);
    }
});
