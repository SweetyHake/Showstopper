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
function readItemRarities(item) {
    if (!item || isUnidentifiedForUser(item))
        return [];
    const found = new Set();
    const rawSet = item.system?.rarities;
    if (rawSet && (rawSet instanceof Set || Array.isArray(rawSet) || typeof rawSet[Symbol.iterator] === "function")) {
        for (const entry of rawSet) {
            const k = normalizeRarityKey(entry);
            if (k)
                found.add(k);
        }
    }
    if (!found.size) {
        const raw = item.system?.rarity
            ?? item.system?.traits?.rarity
            ?? item.rarity
            ?? null;
        const k = normalizeRarityKey(raw);
        if (k)
            found.add(k);
    }
    if (!found.size)
        return [];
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
class InventoryNotificationFeed {
    static DISPLAY_MS = 4000;
    static MAX_VISIBLE = 10;
    /** Changes to the same item within this window are netted (splits and stack merges cancel out). */
    static SETTLE_MS = 450;
    constructor() {
        this._snapshots = new Map();
        this._pending = new Map();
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
    captureActor(actor) {
        if (!actor?.id)
            return;
        const snap = new Map();
        for (const item of actor.items ?? []) {
            if (!isTrackableItem(item))
                continue;
            snap.set(item.id, {
                name: readItemDisplayName(item),
                img: readItemDisplayImg(item),
                quantity: readItemQuantity(item),
                rarities: readItemRarities(item)
            });
        }
        this._snapshots.set(actor.id, snap);
    }
    /** Snapshot entry for an item, capturing the whole actor first if it was never tracked. */
    _setSnapshot(actor, item, quantity) {
        let snap = this._snapshots.get(actor.id);
        if (!snap) {
            this.captureActor(actor);
            snap = this._snapshots.get(actor.id);
        }
        snap?.set(item.id, {
            name: readItemDisplayName(item),
            img: readItemDisplayImg(item),
            quantity,
            rarities: readItemRarities(item)
        });
    }
    /**
     * Accumulate a quantity change per item name and show only the net result once things settle.
     * Splitting 3 torches into 3 stacks, merging stacks or moving between containers nets to zero and stays silent.
     */
    _queueDelta(item, delta) {
        if (!Number.isFinite(delta) || delta === 0)
            return;
        const name = readItemDisplayName(item);
        const key = name.replace(/\s*\[[^\]]*\]/g, "").trim();
        let entry = this._pending.get(key);
        if (!entry) {
            entry = { name, img: readItemDisplayImg(item), rarities: readItemRarities(item), delta: 0, timer: 0 };
            this._pending.set(key, entry);
        }
        entry.delta += delta;
        clearTimeout(entry.timer);
        entry.timer = window.setTimeout(() => this._flushDelta(key), InventoryNotificationFeed.SETTLE_MS);
    }
    _flushDelta(key) {
        const entry = this._pending.get(key);
        this._pending.delete(key);
        if (!entry || entry.delta === 0 || !isNotificationsOn())
            return;
        this.pushToast({
            action: entry.delta > 0 ? "gained" : "lost",
            name: entry.name,
            img: entry.img,
            quantity: Math.abs(entry.delta),
            rarities: entry.rarities
        });
    }
    onCreateItem(item) {
        if (!isNotificationsOn())
            return;
        const actor = this._assignedActor();
        if (!actor || item?.parent?.id !== actor.id || !isTrackableItem(item))
            return;
        const qty = Math.max(0, readItemQuantity(item));
        this._setSnapshot(actor, item, qty);
        this._queueDelta(item, qty);
    }
    onDeleteItem(item) {
        if (!isNotificationsOn())
            return;
        const actor = this._assignedActor();
        if (!actor || item?.parent?.id !== actor.id || !isTrackableItem(item))
            return;
        const snap = this._snapshots.get(actor.id);
        const prevQty = snap?.get(item.id)?.quantity;
        const qty = typeof prevQty === "number" ? prevQty : readItemQuantity(item);
        snap?.delete(item.id);
        if (qty > 0)
            this._queueDelta(item, -qty);
    }
    onUpdateItem(item, changes) {
        if (!isNotificationsOn())
            return;
        const actor = this._assignedActor();
        if (!actor || item?.parent?.id !== actor.id || !isTrackableItem(item))
            return;
        const nextQty = changes?.system?.quantity;
        if (nextQty === undefined)
            return;
        const prevMap = this._snapshots.get(actor.id);
        if (!prevMap) {
            this.captureActor(actor);
            return;
        }
        const oldQty = prevMap.get(item.id)?.quantity ?? 0;
        const next = Number(nextQty);
        if (!Number.isFinite(next))
            return;
        this._setSnapshot(actor, item, next);
        this._queueDelta(item, next - oldQty);
    }
    pushToast({ action, name, img, quantity, rarities }) {
        if (!isNotificationsOn())
            return;
        const cleanName = name.replace(/\s*\[[^\]]*\]/g, "").trim();
        const container = this._ensureContainer();
        // Coalesce repeated notifications for the same item and direction
        const active = Array.from(container.querySelectorAll(".inventory-notification:not(.fade-out)"));
        const match = active.find(el => el.dataset.itemName === cleanName && el.dataset.action === action);
        if (match) {
            const qtyNode = match.querySelector(".item-quantity");
            if (qtyNode) {
                const cur = parseInt(String(qtyNode.textContent || "").replace(/^[+-]/, ""), 10) || 0;
                qtyNode.textContent = `${action === "gained" ? "+" : "-"}${cur + quantity}`;
            }
            this._armDismiss(match);
            return;
        }
        if (active.length >= InventoryNotificationFeed.MAX_VISIBLE) {
            this._dismissToast(active[0]);
        }
        const toast = document.createElement("div");
        toast.className = "inventory-notification";
        toast.dataset.itemName = cleanName;
        toast.dataset.action = action;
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
        actionEl.textContent = action === "gained"
            ? locFallback(LS("action.gained"), "Получено")
            : locFallback(LS("action.lost"), "Утеряно");
        const nameEl = document.createElement("span");
        nameEl.className = "item-name";
        nameEl.textContent = cleanName;
        if (multi)
            applyRarityStyle(nameEl, rarities);
        info.append(actionEl, nameEl);
        const qtyEl = document.createElement("span");
        qtyEl.className = "item-quantity";
        qtyEl.textContent = `${action === "gained" ? "+" : "-"}${quantity}`;
        toast.append(icon, info, qtyEl);
        container.appendChild(toast);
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
        el.classList.add("fade-out");
        setTimeout(() => { el.remove(); }, 300);
    }
    clearAll() {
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
function highlightActorSheet(root, actor) {
    if (!isColorizeOn() || !root || !actor?.items)
        return;
    const rows = root.querySelectorAll("[data-item-id]");
    for (const row of rows) {
        const id = row.dataset.itemId;
        if (!id)
            continue;
        const item = actor.items.get(id);
        if (!isTrackableItem(item))
            continue;
        const rarities = readItemRarities(item);
        const title = row.querySelector(ACTOR_ROW_TITLE_SELECTOR);
        if (title)
            applyRarityStyle(title, rarities);
    }
}
function highlightItemSheet(root, item) {
    if (!isColorizeOn() || !root || !item)
        return;
    if (!isTrackableItem(item))
        return;
    const rarities = readItemRarities(item);
    const title = root.querySelector(ITEM_SHEET_TITLE_SELECTOR);
    if (title)
        applyRarityStyle(title, rarities);
}
class TooltipRarityObserver {
    constructor() {
        this._observer = null;
        this._activeUuid = null;
        this._requestSeq = 0;
    }
    attach() {
        this.detach();
        const tipEl = game.tooltip?.element ?? document.getElementById("tooltip");
        if (!tipEl)
            return;
        this._observer = new MutationObserver(() => this._onMutate(tipEl));
        this._observer.observe(tipEl, { childList: true, subtree: true });
    }
    detach() {
        this._observer?.disconnect();
        this._observer = null;
        this._activeUuid = null;
    }
    _onMutate(tipEl) {
        if (!isTooltipColorizeOn())
            return;
        if (!tipEl.childElementCount) {
            this._activeUuid = null;
            return;
        }
        const loader = tipEl.querySelector("section.loading[data-uuid], .loading[data-uuid]");
        if (loader?.dataset.uuid) {
            this._activeUuid = loader.dataset.uuid;
            return;
        }
        const targets = tipEl.querySelectorAll(".name-stacked .title, .effects-element .conditions-list .condition .name-stacked .title, .item-summary h4");
        if (!targets.length)
            return;
        // Fallback for synchronous tooltips without a loading section: check only direct root
        // wrapper and never match nested @Embed / @UUID links inside the item description.
        if (!this._activeUuid) {
            const rootWithUuid = tipEl.querySelector(":scope > [data-uuid]:not(.content-embed):not(.content-link)");
            if (rootWithUuid?.dataset.uuid) {
                this._activeUuid = rootWithUuid.dataset.uuid;
            }
        }
        if (!this._activeUuid)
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
            for (const el of targets) {
                if (el.isConnected)
                    applyRarityStyle(el, rarities);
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
function handleRenderedSheet(app, el) {
    if (!isSupportedSystem())
        return;
    const root = el instanceof HTMLElement ? el : el?.[0];
    if (!root)
        return;
    const doc = app?.document ?? app?.actor ?? app?.item ?? app?.object;
    if (doc?.documentName === "Actor")
        highlightActorSheet(root, doc);
    else if (doc?.documentName === "Item")
        highlightItemSheet(root, doc);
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
            const action = (opts.action ?? itemOrPayload.action) === "lost" ? "lost" : "gained";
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
    Hooks.on("createItem", (item) => _feed.onCreateItem(item));
    Hooks.on("deleteItem", (item) => _feed.onDeleteItem(item));
    Hooks.on("updateItem", (item, changes) => _feed.onUpdateItem(item, changes));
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
