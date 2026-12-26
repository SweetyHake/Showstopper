/**
 * Showstopper Inventory+ (Foundry VTT v14+, dnd5e / pf2e):
 *  - Floating notifications when the player's assigned actor gains or loses items;
 *  - Rarity color highlights (including multi-rarity gradients from dnd5e 6.1 `system.rarities`)
 *    for item names in actor/item sheets and hover tooltips;
 *  - Subtle dark icon backdrop gradient for item portraits.
 */
import { registerAPI } from "../core/runtime.mjs";
const MODULE_ID = "showstopper";
const SETTING_ENABLED = "inventoryNotificationsEnabled";
const SETTING_NS = "inventoryNotifications";
const BACKDROP_STYLE_ID = "ss-inventory-backdrop-style";
const CONTAINER_ID = "inventory-notifications-container";
const SUPPORTED_SYSTEMS = new Set(["dnd5e", "pf2e"]);
const LS = (key) => `${MODULE_ID}.InventoryNotifications.${key}`;
function isPf2e() {
    return game.system?.id === "pf2e";
}
function isSupportedSystem() {
    return SUPPORTED_SYSTEMS.has(game.system?.id);
}
function locFallback(key, fallback) {
    try {
        if (game.i18n?.has?.(key))
            return game.i18n.localize(key);
    }
    catch { /* fallback before i18n ready */ }
    return fallback;
}
const ALL_RARITY_KEYS = ["common", "uncommon", "rare", "veryRare", "legendary", "artifact", "unique"];
const DND5E_RARITY_KEYS = ["common", "uncommon", "rare", "veryRare", "legendary", "artifact"];
const PF2E_RARITY_KEYS = ["common", "uncommon", "rare", "unique"];
function activeRarityKeys() {
    return isPf2e() ? PF2E_RARITY_KEYS : DND5E_RARITY_KEYS;
}
const DEFAULT_RARITY_PALETTE = Object.freeze({
    common: "#d6d3cd",
    uncommon: "#2ecc71",
    rare: "#3b9eff",
    veryRare: "#a855f7",
    legendary: "#f59e0b",
    artifact: "#ef4444",
    unique: "#a855f7"
});
const FALLBACK_RARITY_LABELS = Object.freeze({
    common: "Обычный",
    uncommon: "Необычный",
    rare: "Редкий",
    veryRare: "Очень редкий",
    legendary: "Легендарный",
    artifact: "Артефакт",
    unique: "Уникальный"
});
const EXCLUDED_DND5E_TYPES = new Set([
    "spell",
    "feat",
    "feature",
    "class",
    "subclass",
    "background",
    "race",
    "species"
]);
const PF2E_PHYSICAL_TYPES = new Set([
    "weapon",
    "armor",
    "shield",
    "equipment",
    "consumable",
    "treasure",
    "backpack",
    "ammo",
    "kit",
    "book"
]);
const HEX6_RE = /^#?[0-9a-fA-F]{6}$/;
function readSetting(subkey, fallback) {
    try {
        const v = game.settings.get(MODULE_ID, `${SETTING_NS}.${subkey}`);
        return (v ?? fallback);
    }
    catch {
        return fallback;
    }
}
function isNotificationsOn() {
    try {
        return Boolean(game.settings.get(MODULE_ID, SETTING_ENABLED));
    }
    catch {
        return true;
    }
}
function isColorizeOn() {
    return Boolean(readSetting("colorizeEnabled", true));
}
function isTooltipColorizeOn() {
    return Boolean(readSetting("colorizeTooltipEnabled", true));
}
function isBackdropOn() {
    return Boolean(readSetting("backgroundGradientEnabled", true));
}
function normalizeRarityKey(raw) {
    if (typeof raw !== "string" || !raw.trim())
        return null;
    const compact = raw.trim().toLowerCase().replace(/[\s_-]+/g, "");
    if (compact === "veryrare")
        return "veryRare";
    if (ALL_RARITY_KEYS.includes(compact))
        return compact;
    return null;
}
function isTrackableItem(item) {
    if (!item)
        return false;
    if (isPf2e()) {
        if (typeof item.isOfType === "function")
            return Boolean(item.isOfType("physical"));
        return PF2E_PHYSICAL_TYPES.has(String(item.type ?? "").toLowerCase());
    }
    const type = String(item.type ?? "").toLowerCase();
    return !EXCLUDED_DND5E_TYPES.has(type);
}
function isUnidentifiedForUser(item) {
    if (game.user?.isGM)
        return false;
    if (isPf2e()) {
        if (item?.isIdentified === false)
            return true;
        return item?.system?.identification?.status === "unidentified";
    }
    return item?.system?.identified === false;
}
/**
 * Read item rarity keys in canonical ascending order:
 *  - dnd5e 6.1+: `system.rarities` (Set<string> / string[]), supporting multi-rarity items
 *  - dnd5e <= 6.0 / pf2e: single `system.rarity` or `system.traits.rarity`
 */
const EMPTY_RARITIES = [];
const SINGLE_RARITY_CACHE = Object.create(null);
function singleRarity(key) {
    return SINGLE_RARITY_CACHE[key] ?? (SINGLE_RARITY_CACHE[key] = [key]);
}
function readItemRarities(item) {
    if (!item || isUnidentifiedForUser(item))
        return EMPTY_RARITIES;
    const sys = item.system;
    const rawSet = sys?.rarities;
    const rawSingle = sys?.rarity ?? sys?.traits?.rarity ?? item.rarity ?? null;
    if (!rawSet && !rawSingle)
        return EMPTY_RARITIES;
    // Fast path: empty/absent multi-rarity set -> normalize single rarity with zero Set/Array allocation
    const setEmpty = !rawSet ||
        (rawSet instanceof Set && rawSet.size === 0) ||
        (Array.isArray(rawSet) && rawSet.length === 0);
    if (setEmpty) {
        if (!rawSingle)
            return EMPTY_RARITIES;
        const k = normalizeRarityKey(rawSingle);
        return k ? singleRarity(k) : EMPTY_RARITIES;
    }
    const found = new Set();
    if (rawSet instanceof Set || Array.isArray(rawSet) || typeof rawSet[Symbol.iterator] === "function") {
        for (const entry of rawSet) {
            const k = normalizeRarityKey(entry);
            if (k)
                found.add(k);
        }
    }
    if (!found.size && rawSingle) {
        const k = normalizeRarityKey(rawSingle);
        if (k)
            found.add(k);
    }
    if (!found.size)
        return EMPTY_RARITIES;
    if (found.size === 1)
        return singleRarity(found.values().next().value);
    const order = activeRarityKeys();
    return [...found].sort((a, b) => {
        const ia = order.indexOf(a);
        const ib = order.indexOf(b);
        return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    });
}
function readItemDisplayName(item) {
    if (isUnidentifiedForUser(item)) {
        const unid = item?.system?.identification?.unidentified?.name;
        if (typeof unid === "string" && unid.trim())
            return unid;
    }
    return String(item?.name ?? "");
}
function readItemDisplayImg(item) {
    if (isUnidentifiedForUser(item)) {
        const unidImg = item?.system?.identification?.unidentified?.img;
        if (typeof unidImg === "string" && unidImg.trim())
            return unidImg;
    }
    return String(item?.img ?? "");
}
function readItemQuantity(item) {
    const raw = item?.system?.quantity ?? item?.quantity;
    const q = Number(raw);
    return Number.isFinite(q) ? q : 1;
}
function isContainerItem(item) {
    const type = String(item?.type ?? "").toLowerCase();
    return isPf2e() ? type === "backpack" : type === "container";
}
function readItemContainerId(item) {
    const raw = isPf2e()
        ? (item?.system?.containerId ?? item?.container?.id ?? null)
        : (item?.system?.container ?? null);
    return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}
let _paletteCache = null;
function getPalette() {
    if (!_paletteCache) {
        const map = {};
        for (const key of ALL_RARITY_KEYS) {
            const saved = readSetting(`color.${key}`, "");
            map[key] = typeof saved === "string" && HEX6_RE.test(saved.trim())
                ? (saved.trim().startsWith("#") ? saved.trim() : `#${saved.trim()}`)
                : DEFAULT_RARITY_PALETTE[key];
        }
        _paletteCache = map;
    }
    return _paletteCache;
}
function invalidatePalette() {
    _paletteCache = null;
}
function resolveDisplayColor(key) {
    const color = getPalette()[key];
    if (key === "common" && color.toLowerCase() === DEFAULT_RARITY_PALETTE.common.toLowerCase()) {
        return "var(--color-text-primary)";
    }
    return color;
}
function buildRarityGradient(rarities, angleDeg = 90) {
    const palette = getPalette();
    const colors = rarities.map(k => palette[k]);
    return `linear-gradient(${angleDeg}deg, ${colors.join(", ")})`;
}
function clearRarityStyle(el) {
    if (!el || !el.dataset?.ssRaritySig)
        return;
    el.style.color = "";
    el.style.removeProperty("--ss-rarity-gradient");
    el.style.removeProperty("--ss-rarity-caret");
    el.classList.remove("ss-rarity-gradient-text", "ss-rarity-gradient-input");
    delete el.dataset.ssRaritySig;
}
function applyRarityStyle(el, rarities) {
    if (!el)
        return;
    if (!rarities.length) {
        clearRarityStyle(el);
        return;
    }
    const palette = getPalette();
    const colors = rarities.map(k => (rarities.length === 1 ? resolveDisplayColor(k) : palette[k]));
    const sig = `${rarities.join(",")}|${colors.join(",")}`;
    if (el.dataset.ssRaritySig === sig)
        return;
    if (rarities.length === 1) {
        el.style.removeProperty("--ss-rarity-gradient");
        el.style.removeProperty("--ss-rarity-caret");
        el.classList.remove("ss-rarity-gradient-text", "ss-rarity-gradient-input");
        el.style.color = colors[0];
    }
    else {
        const grad = buildRarityGradient(rarities, 90);
        el.style.color = "";
        el.style.setProperty("--ss-rarity-gradient", grad);
        el.style.setProperty("--ss-rarity-caret", colors[0]);
        const isInput = String(el.tagName || "").toUpperCase() === "INPUT";
        el.classList.toggle("ss-rarity-gradient-input", isInput);
        el.classList.toggle("ss-rarity-gradient-text", !isInput);
    }
    el.dataset.ssRaritySig = sig;
}
function syncIconBackdropStyle() {
    const existing = document.getElementById(BACKDROP_STYLE_ID);
    if (!isBackdropOn()) {
        existing?.remove();
        return;
    }
    if (existing)
        return;
    const style = document.createElement("style");
    style.id = BACKDROP_STYLE_ID;
    style.textContent = [
        ".item-image.gold-icon,",
        "img.document-image,",
        ".pf2e.sheet .inventory-list .item-image,",
        ".pf2e.sheet.item .sheet-header img {",
        "  background: linear-gradient(180deg, #3a373d 0%, #242228 100%);",
        "}"
    ].join("\n");
    document.head.appendChild(style);
}
const GAIN_ACTIONS = new Set(["gained", "bought"]);
const LOSS_ACTIONS = new Set(["lost", "sold", "dropped", "given", "stored"]);
const FALLBACK_ACTION_LABELS = Object.freeze({
    gained: "Получено",
    lost: "Утеряно",
    bought: "Куплено",
    sold: "Продано",
    dropped: "Выброшено",
    given: "Передано",
    stored: "Убрано"
});
function isGainAction(action) {
    return GAIN_ACTIONS.has(action);
}
function isValidInventoryAction(value) {
    return typeof value === "string" && value in FALLBACK_ACTION_LABELS;
}
function getActorSnapshotKey(actor) {
    return String(actor?.uuid || actor?.id || "");
}
function isAssignedActorItem(actor, item) {
    const parent = item?.parent;
    if (!actor || !parent)
        return false;
    if (parent === actor)
        return true;
    if (Boolean(parent.isToken) !== Boolean(actor.isToken))
        return false;
    if (actor.uuid && parent.uuid)
        return parent.uuid === actor.uuid;
    return parent.id === actor.id;
}
function isSuppressedOperation(options) {
    return Boolean(options?.showstopper?.silent || options?.showstopperSuppress);
}
class InventoryNotificationFeed {
    static DISPLAY_MS = 4000;
    static MAX_VISIBLE = 10;
    /** Short batching window to coalesce multi-item pickups/splits without perceptible delay. */
    static SETTLE_MS = 120;
    static ACTION_HINT_TAIL_MS = 350;
    /** Window to suppress nested item toasts when their parent container is created or deleted. */
    static CONTAINER_EVENT_TTL_MS = 300;
    constructor() {
        this._snapshots = new Map();
        this._pending = new Map();
        this._activeToasts = new Map();
        this._suppressedActors = new Map();
        this._actionHints = new Map();
        this._recentContainers = new Map();
        this._hintSeq = 0;
        this._initialized = false;
    }
    init() {
        if (this._initialized)
            return;
        this._initialized = true;
        this._ensureContainer();
        syncIconBackdropStyle();
        const actor = this._assignedActor();
        if (actor)
            this.captureActor(actor);
    }
    _assignedActor() {
        return game.user?.character ?? null;
    }
    _ensureContainer() {
        let el = document.getElementById(CONTAINER_ID);
        if (!el) {
            el = document.createElement("div");
            el.id = CONTAINER_ID;
            (document.getElementById("interface") ?? document.body).appendChild(el);
        }
        return el;
    }
    _resolveSuppressKey(actorOrId) {
        if (!actorOrId)
            return "*";
        if (typeof actorOrId === "string")
            return actorOrId;
        return getActorSnapshotKey(actorOrId) || "*";
    }
    isActorSuppressed(actor) {
        if ((this._suppressedActors.get("*") ?? 0) > 0)
            return true;
        if (!actor)
            return false;
        const key = getActorSnapshotKey(actor);
        if (key && (this._suppressedActors.get(key) ?? 0) > 0)
            return true;
        if (actor.id && actor.id !== key && (this._suppressedActors.get(actor.id) ?? 0) > 0)
            return true;
        return false;
    }
    suppress(actorOrId, fn) {
        const key = this._resolveSuppressKey(actorOrId);
        this._suppressedActors.set(key, (this._suppressedActors.get(key) ?? 0) + 1);
        const release = () => {
            const next = (this._suppressedActors.get(key) ?? 1) - 1;
            if (next <= 0)
                this._suppressedActors.delete(key);
            else
                this._suppressedActors.set(key, next);
        };
        try {
            const res = fn();
            if (res && typeof res.then === "function") {
                return res.finally(release);
            }
            release();
            return res;
        }
        catch (err) {
            release();
            throw err;
        }
    }
    setActionHint(actorOrId, action, ttlMs = 1500) {
        if (!isValidInventoryAction(action))
            return;
        const key = this._resolveSuppressKey(actorOrId);
        const token = ++this._hintSeq;
        this._actionHints.set(key, { action, expiresAt: Date.now() + Math.max(50, ttlMs), token });
    }
    withAction(actorOrId, action, fn) {
        if (!isValidInventoryAction(action))
            return fn();
        const key = this._resolveSuppressKey(actorOrId);
        const token = ++this._hintSeq;
        const prev = this._actionHints.get(key);
        this._actionHints.set(key, { action, expiresAt: Number.POSITIVE_INFINITY, token });
        const release = () => {
            const cur = this._actionHints.get(key);
            if (cur && cur.token === token) {
                if (prev && prev.expiresAt > Date.now()) {
                    this._actionHints.set(key, prev);
                }
                else {
                    cur.expiresAt = Date.now() + InventoryNotificationFeed.ACTION_HINT_TAIL_MS;
                }
            }
        };
        try {
            const res = fn();
            if (res && typeof res.then === "function") {
                return res.finally(release);
            }
            release();
            return res;
        }
        catch (err) {
            release();
            throw err;
        }
    }
    _resolveActionHint(actor, delta) {
        if (!this._actionHints.size)
            return null;
        const now = Date.now();
        const wantGain = delta > 0;
        const keys = [getActorSnapshotKey(actor), actor?.id, "*"];
        for (const key of keys) {
            if (!key)
                continue;
            const entry = this._actionHints.get(key);
            if (!entry)
                continue;
            if (entry.expiresAt < now) {
                this._actionHints.delete(key);
                continue;
            }
            if (wantGain ? GAIN_ACTIONS.has(entry.action) : LOSS_ACTIONS.has(entry.action)) {
                return entry.action;
            }
        }
        return null;
    }
    captureActor(actor) {
        const actorKey = getActorSnapshotKey(actor);
        if (!actorKey)
            return;
        const snap = new Map();
        for (const item of actor.items ?? []) {
            if (!isTrackableItem(item))
                continue;
            snap.set(item.id, {
                name: readItemDisplayName(item),
                img: readItemDisplayImg(item),
                quantity: readItemQuantity(item),
                rarities: readItemRarities(item),
                containerId: readItemContainerId(item)
            });
        }
        this._snapshots.set(actorKey, snap);
    }
    /** Snapshot entry for an item, capturing the whole actor first if it was never tracked. */
    _setSnapshot(actor, item, quantity) {
        const actorKey = getActorSnapshotKey(actor);
        if (!actorKey)
            return;
        let snap = this._snapshots.get(actorKey);
        if (!snap) {
            this.captureActor(actor);
            snap = this._snapshots.get(actorKey);
        }
        snap?.set(item.id, {
            name: readItemDisplayName(item),
            img: readItemDisplayImg(item),
            quantity,
            rarities: readItemRarities(item),
            containerId: readItemContainerId(item)
        });
    }
    _recordContainerEvent(actor, item, sign, containerId) {
        const actorKey = getActorSnapshotKey(actor);
        if (!actorKey || !item?.id)
            return;
        const now = Date.now();
        if (this._recentContainers.size > 32) {
            for (const [k, rec] of this._recentContainers.entries()) {
                if (rec.expiresAt < now)
                    this._recentContainers.delete(k);
            }
        }
        this._recentContainers.set(`${actorKey}|${item.id}`, {
            sign,
            containerId,
            expiresAt: now + InventoryNotificationFeed.CONTAINER_EVENT_TTL_MS
        });
    }
    _isInsideRecentContainer(actor, containerId, sign) {
        if (!containerId || !this._recentContainers.size)
            return false;
        const actorKey = getActorSnapshotKey(actor);
        if (!actorKey)
            return false;
        const snap = this._snapshots.get(actorKey);
        const now = Date.now();
        const visited = new Set();
        let cur = containerId;
        for (let depth = 0; depth < 12 && cur && !visited.has(cur); depth++) {
            visited.add(cur);
            const mapKey = `${actorKey}|${cur}`;
            const rec = this._recentContainers.get(mapKey);
            if (rec) {
                if (rec.expiresAt < now) {
                    this._recentContainers.delete(mapKey);
                }
                else if (rec.sign === sign) {
                    return true;
                }
                else {
                    cur = rec.containerId;
                    continue;
                }
            }
            const liveParent = actor?.items?.get?.(cur);
            cur = (liveParent ? readItemContainerId(liveParent) : null) ?? snap?.get(cur)?.containerId ?? null;
        }
        return false;
    }
    /**
     * Accumulate a quantity change per item identity and show only the net result once things settle.
     * Multi-stack pickups coalesce into one toast, while any uncaught split/merge nets to zero.
     */
    _queueDelta(actor, item, delta, explicitAction, containerId) {
        if (!Number.isFinite(delta) || delta === 0)
            return;
        const name = readItemDisplayName(item);
        const cleanName = name.replace(/\s*\[[^\]]*\]/g, "").trim();
        const img = readItemDisplayImg(item);
        const rarities = readItemRarities(item);
        const hinted = explicitAction ?? this._resolveActionHint(actor, delta);
        const key = `${cleanName}|${img}|${rarities.join(",")}|${hinted ?? ""}`;
        let entry = this._pending.get(key);
        if (!entry) {
            entry = { actor, name, cleanName, img, rarities, delta: 0, action: hinted ?? null, contributions: [], timer: 0 };
            this._pending.set(key, entry);
        }
        else if (hinted && !entry.action) {
            entry.action = hinted;
        }
        entry.delta += delta;
        entry.contributions.push({
            itemId: String(item?.id ?? ""),
            containerId: containerId !== undefined ? containerId : readItemContainerId(item),
            delta
        });
        clearTimeout(entry.timer);
        if (entry.delta === 0) {
            this._pending.delete(key);
            return;
        }
        entry.timer = window.setTimeout(() => this._flushDelta(key), InventoryNotificationFeed.SETTLE_MS);
    }
    _flushDelta(key) {
        const entry = this._pending.get(key);
        this._pending.delete(key);
        if (!entry || entry.delta === 0 || !isNotificationsOn())
            return;
        let effectiveDelta = 0;
        for (const c of entry.contributions) {
            if (c.delta === 0)
                continue;
            const sign = c.delta > 0 ? 1 : -1;
            const liveItem = sign > 0 && c.itemId ? entry.actor?.items?.get?.(c.itemId) : null;
            const cid = (liveItem ? readItemContainerId(liveItem) : null) ?? c.containerId;
            if (this._isInsideRecentContainer(entry.actor, cid, sign))
                continue;
            effectiveDelta += c.delta;
        }
        if (effectiveDelta === 0)
            return;
        const defaultAction = effectiveDelta > 0 ? "gained" : "lost";
        const resolvedAction = entry.action && (effectiveDelta > 0 ? GAIN_ACTIONS.has(entry.action) : LOSS_ACTIONS.has(entry.action))
            ? entry.action
            : defaultAction;
        this.pushToast({
            action: resolvedAction,
            name: entry.name,
            img: entry.img,
            quantity: Math.abs(effectiveDelta),
            rarities: entry.rarities
        });
    }
    onCreateItem(item, options) {
        const actor = this._assignedActor();
        if (!actor || !isAssignedActorItem(actor, item) || !isTrackableItem(item))
            return;
        const qty = Math.max(0, readItemQuantity(item));
        const containerId = readItemContainerId(item);
        this._setSnapshot(actor, item, qty);
        if (!isNotificationsOn() || isSuppressedOperation(options) || this.isActorSuppressed(actor))
            return;
        if (isContainerItem(item) && qty > 0) {
            this._recordContainerEvent(actor, item, 1, containerId);
        }
        const optAction = isValidInventoryAction(options?.showstopper?.action) ? options.showstopper.action : null;
        this._queueDelta(actor, item, qty, optAction, containerId);
    }
    onDeleteItem(item, options) {
        const actor = this._assignedActor();
        if (!actor || !isAssignedActorItem(actor, item) || !isTrackableItem(item))
            return;
        const snap = this._snapshots.get(getActorSnapshotKey(actor));
        const prevSnap = snap?.get(item.id);
        const prevQty = prevSnap?.quantity;
        const qty = typeof prevQty === "number" ? prevQty : readItemQuantity(item);
        const containerId = readItemContainerId(item) ?? prevSnap?.containerId ?? null;
        snap?.delete(item.id);
        if (!isNotificationsOn() || isSuppressedOperation(options) || this.isActorSuppressed(actor))
            return;
        if (isContainerItem(item) && qty > 0) {
            this._recordContainerEvent(actor, item, -1, containerId);
        }
        const optAction = isValidInventoryAction(options?.showstopper?.action) ? options.showstopper.action : null;
        if (qty > 0)
            this._queueDelta(actor, item, -qty, optAction, containerId);
    }
    onUpdateItem(item, changes, options) {
        const containerChanged = changes?.system !== undefined &&
            ("container" in changes.system || "containerId" in changes.system);
        const nextQty = changes?.system?.quantity;
        if (nextQty === undefined && !containerChanged)
            return;
        const actor = this._assignedActor();
        if (!actor || !isAssignedActorItem(actor, item) || !isTrackableItem(item))
            return;
        const actorKey = getActorSnapshotKey(actor);
        const prevMap = this._snapshots.get(actorKey);
        if (!prevMap) {
            this.captureActor(actor);
            return;
        }
        if (containerChanged) {
            const nextCid = readItemContainerId(item);
            const prev = prevMap.get(item.id);
            if (prev)
                prev.containerId = nextCid;
            for (const entry of this._pending.values()) {
                for (const c of entry.contributions) {
                    if (c.itemId === item.id)
                        c.containerId = nextCid;
                }
            }
            if (nextQty === undefined)
                return;
        }
        const oldQty = prevMap.get(item.id)?.quantity ?? 0;
        const next = Number(nextQty);
        if (!Number.isFinite(next))
            return;
        this._setSnapshot(actor, item, next);
        if (!isNotificationsOn() || isSuppressedOperation(options) || this.isActorSuppressed(actor))
            return;
        const optAction = isValidInventoryAction(options?.showstopper?.action) ? options.showstopper.action : null;
        this._queueDelta(actor, item, next - oldQty, optAction, readItemContainerId(item));
    }
    pushToast({ action, name, img, quantity, rarities }) {
        if (!isNotificationsOn())
            return;
        const cleanName = name.replace(/\s*\[[^\]]*\]/g, "").trim();
        const container = this._ensureContainer();
        const sign = isGainAction(action) ? "+" : "-";
        const toastKey = `${action}|${cleanName}`;
        // O(1) coalescing of repeated notifications for the same item and action
        const existing = this._activeToasts.get(toastKey);
        if (existing && existing.isConnected && !existing.classList.contains("fade-out")) {
            const qtyNode = existing._ssQtyNode ?? existing.querySelector(".item-quantity");
            if (qtyNode) {
                const cur = Number(existing._ssQty) || parseInt(String(qtyNode.textContent || "").replace(/^[+-]/, ""), 10) || 0;
                const nextTotal = cur + quantity;
                existing._ssQty = nextTotal;
                qtyNode.textContent = `${sign}${nextTotal}`;
            }
            this._armDismiss(existing);
            return;
        }
        if (this._activeToasts.size >= InventoryNotificationFeed.MAX_VISIBLE) {
            const oldest = this._activeToasts.values().next().value;
            if (oldest)
                this._dismissToast(oldest);
        }
        const toast = document.createElement("div");
        toast.className = "inventory-notification";
        toast.dataset.itemName = cleanName;
        toast.dataset.action = action;
        toast._ssToastKey = toastKey;
        toast._ssQty = quantity;
        const palette = getPalette();
        const multi = rarities.length > 1;
        const primaryHex = rarities.length ? palette[rarities[rarities.length - 1]] : null;
        if (multi) {
            toast.classList.add("is-multi-rarity");
            toast.style.setProperty("--ss-rarity-gradient", buildRarityGradient(rarities, 135));
            if (primaryHex)
                toast.style.setProperty("--rarity-color", primaryHex);
        }
        else if (primaryHex) {
            toast.style.borderColor = primaryHex;
            toast.style.setProperty("--rarity-color", primaryHex);
        }
        const icon = document.createElement("img");
        icon.className = "item-icon";
        icon.src = img || "icons/svg/item-bag.svg";
        icon.alt = cleanName;
        if (!multi && primaryHex)
            icon.style.borderColor = primaryHex;
        const info = document.createElement("div");
        info.className = "item-info";
        const actionEl = document.createElement("span");
        actionEl.className = "item-action";
        actionEl.textContent = locFallback(LS(`action.${action}`), FALLBACK_ACTION_LABELS[action]);
        const nameEl = document.createElement("span");
        nameEl.className = "item-name";
        nameEl.textContent = cleanName;
        if (multi)
            applyRarityStyle(nameEl, rarities);
        info.append(actionEl, nameEl);
        const qtyEl = document.createElement("span");
        qtyEl.className = "item-quantity";
        qtyEl.textContent = `${sign}${quantity}`;
        toast._ssQtyNode = qtyEl;
        toast.append(icon, info, qtyEl);
        container.appendChild(toast);
        this._activeToasts.set(toastKey, toast);
        this._armDismiss(toast);
    }
    _armDismiss(el) {
        if (el._ssDismissTimer)
            clearTimeout(el._ssDismissTimer);
        el.classList.remove("fade-out");
        el._ssDismissTimer = setTimeout(() => this._dismissToast(el), InventoryNotificationFeed.DISPLAY_MS);
    }
    _dismissToast(el) {
        if (!el || el.classList.contains("fade-out"))
            return;
        if (el._ssToastKey && this._activeToasts.get(el._ssToastKey) === el) {
            this._activeToasts.delete(el._ssToastKey);
        }
        el.classList.add("fade-out");
        setTimeout(() => { el.remove(); }, 300);
    }
    clearAll() {
        for (const entry of this._pending.values()) {
            clearTimeout(entry.timer);
        }
        this._pending.clear();
        this._activeToasts.clear();
        this._recentContainers.clear();
        const container = document.getElementById(CONTAINER_ID);
        if (!container)
            return;
        for (const el of Array.from(container.querySelectorAll(".inventory-notification"))) {
            if (el._ssDismissTimer)
                clearTimeout(el._ssDismissTimer);
            el.remove?.();
        }
    }
}
const _feed = new InventoryNotificationFeed();
/* ─── Rarity Highlighting (Sheets & Hover Tooltips) ─── */
const ACTOR_ROW_TITLE_SELECTOR = [
    ".item-name h4 a",
    ".item-name a.name",
    ".name-stacked .title",
    ".item-name .name",
    ".item-name h4",
    ".item-name h3",
    ".item-name"
].join(", ");
const ITEM_SHEET_TITLE_SELECTOR = [
    ".document-name",
    ".sheet-header h1 input[name='name']",
    ".sheet-header input[name='name']"
].join(", ");
function findActorRowTitle(row) {
    // Fast single-selector hit for dnd5e 6.x sheets before falling back to the 7-branch selector
    return row.querySelector(".name-stacked .title") ?? row.querySelector(ACTOR_ROW_TITLE_SELECTOR);
}
function highlightActorSheet(root, actor) {
    if (!isColorizeOn() || !root || !actor?.items)
        return;
    const palette = getPalette();
    const skipDefaultCommon = palette.common.toLowerCase() === DEFAULT_RARITY_PALETTE.common.toLowerCase();
    const rows = root.querySelectorAll("[data-item-id]:not(.gv-item-tile):not(.gv-slot-item)");
    for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        const id = row.dataset.itemId;
        if (!id)
            continue;
        const item = actor.items.get(id);
        if (!isTrackableItem(item))
            continue;
        const rarities = readItemRarities(item);
        const isDefaultCommonOnly = skipDefaultCommon && rarities.length === 1 && rarities[0] === "common";
        if (!rarities.length || isDefaultCommonOnly) {
            if (row.dataset.ssHasRarity === "1") {
                const title = findActorRowTitle(row);
                if (title)
                    clearRarityStyle(title);
                delete row.dataset.ssHasRarity;
            }
            continue;
        }
        const title = findActorRowTitle(row);
        if (title) {
            applyRarityStyle(title, rarities);
            row.dataset.ssHasRarity = "1";
        }
    }
}
function highlightItemSheet(root, item) {
    if (!isColorizeOn() || !root || !item)
        return;
    if (!isTrackableItem(item))
        return;
    const rarities = readItemRarities(item);
    const title = root.querySelector(ITEM_SHEET_TITLE_SELECTOR)
        ?? (root.matches?.(".sheet-header") ? root.querySelector("h1 input[name='name'], input[name='name']") : null);
    if (title)
        applyRarityStyle(title, rarities);
}
class TooltipRarityObserver {
    constructor() {
        this._observer = null;
        this._activeUuid = null;
        this._requestSeq = 0;
        this._applying = false;
    }
    attach() {
        this.detach();
        const tipEl = game.tooltip?.element ?? document.getElementById("tooltip");
        if (!tipEl)
            return;
        this._observer = new MutationObserver((mutations) => this._onMutate(tipEl, mutations));
        this._observer.observe(tipEl, { childList: true, subtree: true });
    }
    detach() {
        this._observer?.disconnect();
        this._observer = null;
        this._activeUuid = null;
        this._applying = false;
    }
    _onMutate(tipEl, mutations) {
        if (this._applying || !isTooltipColorizeOn())
            return;
        if (!tipEl.childElementCount) {
            this._activeUuid = null;
            return;
        }
        if (Array.isArray(mutations) && mutations.length) {
            let hasAddedElement = false;
            for (let i = 0; i < mutations.length && !hasAddedElement; i++) {
                const added = mutations[i]?.addedNodes;
                if (!added)
                    continue;
                for (let j = 0; j < added.length; j++) {
                    if (added[j]?.nodeType === 1) {
                        hasAddedElement = true;
                        break;
                    }
                }
            }
            if (!hasAddedElement)
                return;
        }
        const isRichTooltip = Boolean(this._activeUuid)
            || tipEl.classList?.contains?.("dnd5e-tooltip")
            || Boolean(tipEl.firstElementChild?.dataset?.uuid)
            || Boolean(tipEl.firstElementChild?.classList?.contains?.("loading"));
        if (!isRichTooltip)
            return;
        const loader = tipEl.querySelector("section.loading[data-uuid], .loading[data-uuid]");
        if (loader?.dataset.uuid) {
            this._activeUuid = loader.dataset.uuid;
            return;
        }
        // Fallback for synchronous tooltips without a loading section: check only direct root
        // wrapper and never match nested @Embed / @UUID links inside the item description.
        if (!this._activeUuid) {
            const rootWithUuid = tipEl.querySelector(":scope > [data-uuid]:not(.content-embed):not(.content-link)");
            if (rootWithUuid?.dataset.uuid) {
                this._activeUuid = rootWithUuid.dataset.uuid;
            }
            else {
                return;
            }
        }
        const targets = tipEl.querySelectorAll(".name-stacked .title, .effects-element .conditions-list .condition .name-stacked .title, .item-summary h4");
        if (!targets.length)
            return;
        const uuid = this._activeUuid;
        this._activeUuid = null;
        const seq = ++this._requestSeq;
        fromUuid(uuid).then((doc) => {
            if (seq !== this._requestSeq || !tipEl.isConnected)
                return;
            if (!isTrackableItem(doc))
                return;
            const rarities = readItemRarities(doc);
            if (!rarities.length)
                return;
            this._applying = true;
            try {
                for (const el of targets) {
                    if (el.isConnected)
                        applyRarityStyle(el, rarities);
                }
            }
            finally {
                this._applying = false;
            }
        }).catch(() => { });
    }
}
const _tooltipObserver = new TooltipRarityObserver();
/* ─── Settings Dialog (ApplicationV2) ─── */
const { HandlebarsApplicationMixin, ApplicationV2 } = foundry.applications.api;
class InventoryNotificationsConfig extends HandlebarsApplicationMixin(ApplicationV2) {
    static DEFAULT_OPTIONS = {
        id: "sst-inventory-notifications-cfg",
        classes: ["showstopper-app", "effect-settings-dialog"],
        tag: "form",
        form: { handler: InventoryNotificationsConfig._submit, closeOnSubmit: true },
        window: { title: "showstopper.InventoryNotifications.ConfigTitle", icon: "fas fa-box-open" },
        position: { width: 520 }
    };
    static PARTS = {
        form: { template: `modules/${MODULE_ID}/templates/inventory-notifications-config.hbs` }
    };
    async _prepareContext() {
        const palette = getPalette();
        const rarities = activeRarityKeys().map(key => ({
            key,
            label: locFallback(LS(`rarity.${key}`), FALLBACK_RARITY_LABELS[key]),
            color: palette[key],
            default: DEFAULT_RARITY_PALETTE[key]
        }));
        return {
            notificationsEnabled: isNotificationsOn(),
            colorizeEnabled: isColorizeOn(),
            colorizeTooltipEnabled: isTooltipColorizeOn(),
            backgroundGradientEnabled: isBackdropOn(),
            rarities
        };
    }
    static async _submit(_event, _form, formData) {
        const data = formData.object;
        await game.settings.set(MODULE_ID, SETTING_ENABLED, Boolean(data.notificationsEnabled));
        await game.settings.set(MODULE_ID, `${SETTING_NS}.colorizeEnabled`, Boolean(data.colorizeEnabled));
        await game.settings.set(MODULE_ID, `${SETTING_NS}.colorizeTooltipEnabled`, Boolean(data.colorizeTooltipEnabled));
        await game.settings.set(MODULE_ID, `${SETTING_NS}.backgroundGradientEnabled`, Boolean(data.backgroundGradientEnabled));
        for (const key of activeRarityKeys()) {
            const field = `color.${key}`;
            if (!(field in data))
                continue;
            const raw = String(data[field] ?? "").trim();
            const normalized = HEX6_RE.test(raw)
                ? (raw.startsWith("#") ? raw : `#${raw}`)
                : DEFAULT_RARITY_PALETTE[key];
            await game.settings.set(MODULE_ID, `${SETTING_NS}.${field}`, normalized);
        }
    }
    _onRender() {
        this.element.querySelectorAll(".sst-color-pair").forEach((group) => {
            const picker = group.querySelector('input[type="color"]');
            const text = group.querySelector('input[type="text"]');
            const resetBtn = group.querySelector('[data-action="reset-color"]');
            if (!picker || !text)
                return;
            picker.addEventListener("input", () => { text.value = picker.value; });
            text.addEventListener("input", () => {
                const val = text.value.trim();
                if (HEX6_RE.test(val)) {
                    picker.value = val.startsWith("#") ? val : `#${val}`;
                }
            });
            resetBtn?.addEventListener("click", (ev) => {
                ev.preventDefault();
                const def = resetBtn.dataset.default;
                if (def) {
                    picker.value = def;
                    text.value = def;
                }
            });
        });
    }
}
/* ─── Foundry Lifecycle Hooks ─── */
function registerInventorySettings() {
    game.settings.register(MODULE_ID, SETTING_ENABLED, {
        name: LS("SettingName"),
        hint: LS("SettingHint"),
        scope: "client",
        config: false,
        type: Boolean,
        default: true
    });
    game.settings.register(MODULE_ID, `${SETTING_NS}.colorizeEnabled`, {
        scope: "client", config: false, type: Boolean, default: true
    });
    game.settings.register(MODULE_ID, `${SETTING_NS}.colorizeTooltipEnabled`, {
        scope: "client", config: false, type: Boolean, default: true
    });
    game.settings.register(MODULE_ID, `${SETTING_NS}.backgroundGradientEnabled`, {
        scope: "client", config: false, type: Boolean, default: true
    });
    for (const key of ALL_RARITY_KEYS) {
        game.settings.register(MODULE_ID, `${SETTING_NS}.color.${key}`, {
            scope: "client",
            config: false,
            type: String,
            default: DEFAULT_RARITY_PALETTE[key]
        });
    }
    game.settings.registerMenu(MODULE_ID, `${SETTING_NS}.menu`, {
        name: LS("MenuName"),
        label: LS("MenuLabel"),
        hint: LS("MenuHint"),
        icon: "fas fa-box-open",
        type: InventoryNotificationsConfig,
        restricted: false
    });
}
function handleRenderedSheet(app, el, _context, options) {
    if (!isSupportedSystem() || !isColorizeOn())
        return;
    const doc = app?.document ?? app?.actor ?? app?.item ?? app?.object;
    const docName = doc?.documentName;
    if (docName !== "Actor" && docName !== "Item")
        return;
    const root = el instanceof HTMLElement ? el : el?.[0];
    if (!root)
        return;
    if (root.classList.contains("gridventory-pile-app") ||
        root.classList.contains("gridventory-merchant-app") ||
        root.classList.contains("gridventory-container-app") ||
        root.classList.contains("gridventory-coin-editor-app")) {
        return;
    }
    if (docName === "Item") {
        highlightItemSheet(root, doc);
        return;
    }
    const parts = Array.isArray(options?.parts) && options.parts.length > 0 && !options?.isFirstRender
        ? options.parts
        : null;
    if (parts) {
        const partRoots = [];
        for (const partId of parts) {
            if (typeof partId !== "string")
                continue;
            const partEl = root.querySelector(`[data-application-part="${partId}"]`);
            if (partEl)
                partRoots.push(partEl);
        }
        if (partRoots.length) {
            for (const partRoot of partRoots) {
                highlightActorSheet(partRoot, doc);
            }
            return;
        }
    }
    highlightActorSheet(root, doc);
}
Hooks.once("init", () => {
    if (!isSupportedSystem())
        return;
    registerInventorySettings();
    registerAPI("inventoryNotifications", {
        isEnabled: () => isNotificationsOn(),
        notify(itemOrPayload, opts = {}) {
            if (!itemOrPayload)
                return;
            if (!opts.force && !isNotificationsOn())
                return;
            const isDoc = typeof itemOrPayload === "object" && ("documentName" in itemOrPayload || "system" in itemOrPayload);
            const rawAction = opts.action ?? itemOrPayload.action;
            const action = isValidInventoryAction(rawAction) ? rawAction : "gained";
            const name = isDoc ? readItemDisplayName(itemOrPayload) : String(itemOrPayload.name ?? "");
            if (!name)
                return;
            const img = isDoc ? readItemDisplayImg(itemOrPayload) : String(itemOrPayload.img ?? "");
            const quantity = Math.max(1, Number(opts.quantity ?? (isDoc ? readItemQuantity(itemOrPayload) : itemOrPayload.quantity)) || 1);
            let rarities;
            if (isDoc) {
                rarities = readItemRarities(itemOrPayload);
            }
            else {
                const rawList = Array.isArray(itemOrPayload.rarities)
                    ? itemOrPayload.rarities
                    : (itemOrPayload.rarity ? [itemOrPayload.rarity] : []);
                rarities = rawList.map(normalizeRarityKey).filter((k) => Boolean(k));
            }
            _feed.init();
            _feed.pushToast({ action, name, img, quantity, rarities });
        },
        clear: () => _feed.clearAll(),
        suppress: (actorOrId, fn) => _feed.suppress(actorOrId, fn),
        isSuppressed: (actor) => _feed.isActorSuppressed(actor),
        withAction: (actorOrId, action, fn) => _feed.withAction(actorOrId, action, fn),
        setActionHint: (actorOrId, action, ttlMs) => _feed.setActionHint(actorOrId, action, ttlMs),
        syncActor: (actor) => _feed.captureActor(actor),
        getPalette: () => ({ ...getPalette() }),
        getItemRarities: (item) => readItemRarities(item),
        openSettings: () => new InventoryNotificationsConfig().render(true)
    });
});
Hooks.once("ready", () => {
    if (!isSupportedSystem())
        return;
    _feed.init();
    _tooltipObserver.attach();
    Hooks.on("updateSetting", (setting) => {
        if (setting?.key?.startsWith(`${MODULE_ID}.${SETTING_NS}.color.`)) {
            invalidatePalette();
        }
        if (setting?.key === `${MODULE_ID}.${SETTING_NS}.backgroundGradientEnabled`) {
            syncIconBackdropStyle();
        }
    });
    Hooks.on("createItem", (item, options) => _feed.onCreateItem(item, options));
    Hooks.on("deleteItem", (item, options) => _feed.onDeleteItem(item, options));
    Hooks.on("updateItem", (item, changes, options) => _feed.onUpdateItem(item, changes, options));
    Hooks.on("updateUser", (user, changes) => {
        if (user?.id === game.user?.id && changes?.character !== undefined) {
            const actor = _feed._assignedActor();
            if (actor)
                _feed.captureActor(actor);
        }
    });
    // Support both ApplicationV2 (dnd5e / modern pf2e) and ApplicationV1 sheets (pf2e)
    Hooks.on("renderApplicationV2", handleRenderedSheet);
    Hooks.on("renderActorSheet", handleRenderedSheet);
    Hooks.on("renderItemSheet", handleRenderedSheet);
});
