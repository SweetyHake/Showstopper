var _a;
import { MODULE_ID } from '../../config.mjs';
import { resolveLocalizableText } from '../base-effect.mjs';
import { effectRegistry } from '../index.mjs';
import { EffectSettingsDialog } from './effect-settings-dialog.mjs';
const { ApplicationV2, HandlebarsApplicationMixin } = foundry.applications.api;
const FINISHER_GROUP_ORDER = ['physical', 'ranged', 'elemental', 'arcane', 'special'];
const FINISHER_GROUP_ICONS = {
    physical: 'fa-solid fa-swords',
    ranged: 'fa-solid fa-crosshairs',
    elemental: 'fa-solid fa-fire-flame-curved',
    arcane: 'fa-solid fa-wand-sparkles',
    special: 'fa-solid fa-sparkles'
};
const PHYSICAL_DAMAGE_TYPES = new Set(['slashing', 'piercing', 'bludgeoning']);
const ELEMENTAL_DAMAGE_TYPES = new Set(['fire', 'cold', 'lightning', 'thunder', 'acid', 'poison']);
const ARCANE_DAMAGE_TYPES = new Set(['force', 'radiant', 'necrotic', 'psychic']);
const MELEE_FINISHER_IDS = new Set([
    'slashing-finisher',
    'starward-finisher',
    'sword-cross-finisher',
    'sword-judgment-finisher',
    'sword-sever-finisher',
    'flurry-finisher',
    'dagger-backstab-finisher',
    'dagger-eviscerate-finisher',
    'executioner-finisher',
    'axe-behead-finisher',
    'axe-cleave-finisher',
    'piercing-finisher',
    'fall-finisher'
]);
const RANGED_FINISHER_IDS = new Set([
    'thrown-impale-finisher',
    'thrown-barrage-finisher',
    'volley-finisher',
    'bow-pierce-finisher',
    'bow-rain-finisher',
    'deadeye-finisher',
    'pistol-ricochet-finisher',
    'pistol-gunfu-finisher',
    'buckshot-finisher',
    'sniper-finisher',
    'rifle-burst-finisher'
]);
const RANGED_WEAPON_HINTS = new Set(['thrown', 'bow', 'crossbow', 'firearm', 'pistol', 'revolver', 'shotgun', 'rifle', 'musket']);
const FINISHER_GROUP_DND5E_KEYS = {
    ranged: ['DND5E.ATTACK.Weapon.Ranged'],
    special: ['DND5E.Special', 'DND5E.ITEM.Property.Special']
};
const FINISHER_TAG_DND5E_KEYS = {
    thrown: ['DND5E.ITEM.Property.Thrown'],
    fall: ['DND5E.DAMAGE.Resistance.Falling', 'DND5E.StatusFalling']
};
// Maps finisher short IDs (without `-finisher`) to shared weapon-family badge keys.
// `slashing` is included here so all 5 sword finishers display the unified "Swords" badge.
const FINISHER_WEAPON_FAMILY_TAGS = {
    slashing: 'swords',
    starward: 'swords',
    'sword-cross': 'swords',
    'sword-judgment': 'swords',
    'sword-sever': 'swords',
    flurry: 'daggers',
    'dagger-backstab': 'daggers',
    'dagger-eviscerate': 'daggers',
    executioner: 'axes',
    'axe-behead': 'axes',
    'axe-cleave': 'axes',
    'thrown-impale': 'thrown',
    'thrown-barrage': 'thrown',
    volley: 'volley',
    'bow-pierce': 'volley',
    'bow-rain': 'volley',
    deadeye: 'deadeye',
    'pistol-ricochet': 'deadeye',
    'pistol-gunfu': 'deadeye',
    buckshot: 'buckshot',
    sniper: 'sniper',
    'rifle-burst': 'sniper'
};
function localizeKey(key) {
    if (!key || !game.i18n?.has?.(key))
        return null;
    const text = game.i18n.localize(key);
    return typeof text === 'string' && text.trim() ? text.trim() : null;
}
function resolveConfigLabel(raw) {
    if (typeof raw !== 'string' || !raw.trim())
        return null;
    const trimmed = raw.trim();
    return game.i18n?.has?.(trimmed) ? game.i18n.localize(trimmed) : trimmed;
}
function resolveFinisherGroupLabel(groupId) {
    const dndKeys = FINISHER_GROUP_DND5E_KEYS[groupId];
    if (dndKeys) {
        for (const k of dndKeys) {
            const text = localizeKey(k);
            if (text)
                return text;
        }
    }
    return localizeKey(`${MODULE_ID}.cut-ins.ui.finisherGroups.${groupId}`) ?? groupId;
}
function classifyFinisherGroup(EffectClass) {
    if (typeof EffectClass?.finisherGroup === 'string' && FINISHER_GROUP_ORDER.includes(EffectClass.finisherGroup)) {
        return EffectClass.finisherGroup;
    }
    const id = String(EffectClass?.id ?? '');
    if (RANGED_FINISHER_IDS.has(id))
        return 'ranged';
    if (MELEE_FINISHER_IDS.has(id))
        return 'physical';
    const dt = typeof EffectClass?.damageType === 'string' ? EffectClass.damageType.toLowerCase() : '';
    if (dt) {
        if (globalThis.CONFIG?.DND5E?.damageTypes?.[dt]?.isPhysical === true)
            return 'physical';
        if (PHYSICAL_DAMAGE_TYPES.has(dt))
            return 'physical';
        if (ELEMENTAL_DAMAGE_TYPES.has(dt))
            return 'elemental';
        if (ARCANE_DAMAGE_TYPES.has(dt))
            return 'arcane';
    }
    if (Array.isArray(EffectClass?.weaponTypes) && EffectClass.weaponTypes.some((w) => RANGED_WEAPON_HINTS.has(String(w).toLowerCase()))) {
        return 'ranged';
    }
    const hasOwnWeaponMatcher = Boolean(EffectClass
        && Object.prototype.hasOwnProperty.call(EffectClass, 'matchesWeapon')
        && typeof EffectClass.matchesWeapon === 'function');
    const hasWeaponTypes = Array.isArray(EffectClass?.weaponTypes) && EffectClass.weaponTypes.length > 0;
    if (hasOwnWeaponMatcher || hasWeaponTypes) {
        return 'physical';
    }
    return 'special';
}
function resolveFinisherDamageBadge(EffectClass) {
    const dnd = globalThis.CONFIG?.DND5E;
    const shortId = String(EffectClass?.id ?? '').replace(/-finisher$/, '');
    const familyTag = FINISHER_WEAPON_FAMILY_TAGS[shortId];
    // Weapon-family badges take precedence for mapped weapon finishers (including slashing -> swords)
    if (familyTag) {
        if (familyTag === 'thrown') {
            const thrLabel = resolveConfigLabel(dnd?.itemProperties?.thr?.label);
            if (thrLabel)
                return thrLabel;
        }
        const dndFamilyKeys = FINISHER_TAG_DND5E_KEYS[familyTag];
        if (dndFamilyKeys) {
            for (const k of dndFamilyKeys) {
                const text = localizeKey(k);
                if (text)
                    return text;
            }
        }
        const famText = localizeKey(`${MODULE_ID}.cut-ins.ui.finisherTags.${familyTag}`);
        if (famText)
            return famText;
    }
    // Damage-type badges (all 10 elemental/arcane finishers + piercing + third-party typed finishers)
    const dt = typeof EffectClass?.damageType === 'string' ? EffectClass.damageType.toLowerCase() : '';
    if (dt) {
        const sysLabel = resolveConfigLabel(dnd?.damageTypes?.[dt]?.label);
        if (sysLabel)
            return sysLabel;
        const dndDtKey = `DND5E.DAMAGE.Type.${dt.charAt(0).toUpperCase()}${dt.slice(1)}`;
        const dndText = localizeKey(dndDtKey);
        if (dndText)
            return dndText;
        return localizeKey(`${MODULE_ID}.cut-ins.ui.finisherTags.${dt}`) ?? dt;
    }
    const dndTagKeys = FINISHER_TAG_DND5E_KEYS[shortId];
    if (dndTagKeys) {
        for (const k of dndTagKeys) {
            const text = localizeKey(k);
            if (text)
                return text;
        }
    }
    return shortId ? (localizeKey(`${MODULE_ID}.cut-ins.ui.finisherTags.${shortId}`) ?? '') : '';
}
export class CinemaMenuDialog extends HandlebarsApplicationMixin(ApplicationV2) {
    static DEFAULT_OPTIONS = {
        id: "cinema-menu-dialog",
        classes: ["showstopper-app"],
        // 520px: all four tab labels ("Introductions" .. "Finishers") fit in full —
        // at 420px long localized labels pushed the last tab out of the window
        position: { width: 520, height: 520 },
        window: {
            title: "showstopper.cut-ins.ui.menuTitle",
            icon: "fa-solid fa-film",
            resizable: false
        },
        actions: {
            // `this` === the class inside a static initializer; writing CinemaMenuDialog.#x
            // makes tsc emit a `var _a` pattern that breaks on static fields
            switchTab: this.#onSwitchTab,
            playEffect: this.#onPlayEffect,
            previewEffect: this.#onPreviewEffect,
            openSettings: this.#onOpenSettings,
            clearSearch: this.#onClearSearch
        }
    };
    static PARTS = {
        main: { template: `modules/${MODULE_ID}/templates/cinema-menu.hbs` }
    };
    // Last active tab persists across window close/reopen (in-memory, no setting)
    static #lastTab = null;
    #currentTab = _a.#lastTab ?? 'introductions';
    #searchQuery = '';
    #effectMeta = new Map();
    async _prepareContext() {
        const effects = {};
        this.#effectMeta.clear();
        for (const [category, effectClasses] of Object.entries(effectRegistry.getAll())) {
            effects[category] = effectClasses.map(EffectClass => {
                const isFinisher = category === 'finishers';
                const groupId = isFinisher ? classifyFinisherGroup(EffectClass) : null;
                const damageBadge = isFinisher ? resolveFinisherDamageBadge(EffectClass) : '';
                const groupLabel = groupId ? resolveFinisherGroupLabel(groupId) : '';
                const item = {
                    id: EffectClass.id,
                    icon: EffectClass.icon,
                    enabled: EffectClass.enabled,
                    isAvailable: EffectClass.isAvailable,
                    hasSettings: EffectClass.hasSettings,
                    name: EffectClass.getName(),
                    description: EffectClass.getDescription(),
                    hint: EffectClass.getHint(),
                    damageBadge,
                    groupId
                };
                this.#effectMeta.set(item.id, {
                    name: item.name,
                    description: item.description,
                    tag: `${damageBadge} ${groupLabel} ${EffectClass.damageType ?? ''}`.trim()
                });
                return item;
            });
        }
        const categoryDefs = effectRegistry.getCategories().filter(cat => {
            if (!cat.hideWhenEmpty)
                return true;
            return (effects[cat.id]?.length ?? 0) > 0;
        });
        if (categoryDefs.length > 0 && !categoryDefs.some(c => c.id === this.#currentTab)) {
            this.#currentTab = categoryDefs[0].id;
            _a.#lastTab = this.#currentTab;
        }
        else if (_a.#lastTab === null && (effects[this.#currentTab]?.length ?? 0) === 0) {
            const firstPopulated = categoryDefs.find(c => (effects[c.id]?.length ?? 0) > 0);
            if (firstPopulated)
                this.#currentTab = firstPopulated.id;
        }
        const tabs = categoryDefs.map(cat => {
            const i18nFallbackKey = `${MODULE_ID}.cut-ins.ui.tabs.${cat.id}`;
            const label = cat.label != null
                ? resolveLocalizableText(cat.label, cat.id)
                : (game.i18n.has(i18nFallbackKey) ? game.i18n.localize(i18nFallbackKey) : cat.id);
            return {
                id: cat.id,
                icon: cat.icon || 'fa-solid fa-film',
                label,
                active: this.#currentTab === cat.id,
                _def: cat
            };
        });
        const defaultEmptyText = game.i18n.localize(`${MODULE_ID}.cut-ins.ui.noEffects`);
        // Tab sections: category effect cards + empty-state metadata.
        // The template loops over sections, so any registered category gets a tab automatically.
        const sections = tabs.map(tab => {
            const cards = effects[tab.id] ?? [];
            const def = tab._def;
            const needsTarget = typeof def.needsTarget === 'function'
                ? Boolean(def.needsTarget())
                : Boolean(def.needsTarget);
            const targetHint = needsTarget
                ? resolveLocalizableText(def.targetHint, '')
                : '';
            const emptyText = def.emptyText != null
                ? resolveLocalizableText(def.emptyText, defaultEmptyText)
                : defaultEmptyText;
            let groups = null;
            if (tab.id === 'finishers' && cards.length > 0) {
                const byGroup = new Map();
                for (const gid of FINISHER_GROUP_ORDER)
                    byGroup.set(gid, []);
                for (const card of cards) {
                    const gid = card.groupId || 'special';
                    if (!byGroup.has(gid))
                        byGroup.set(gid, []);
                    byGroup.get(gid).push(card);
                }
                const populated = [...byGroup.entries()]
                    .filter(([, list]) => list.length > 0)
                    .map(([gid, list]) => ({
                    id: gid,
                    icon: FINISHER_GROUP_ICONS[gid] || 'fa-solid fa-skull',
                    label: resolveFinisherGroupLabel(gid),
                    cards: list
                }));
                if (populated.length > 0)
                    groups = populated;
            }
            return {
                id: tab.id,
                icon: tab.icon,
                label: tab.label,
                active: tab.active,
                cards,
                groups,
                hasGroups: Boolean(groups?.length),
                hasCards: cards.length > 0,
                emptyText,
                needsTarget,
                targetHint
            };
        });
        return {
            currentTab: this.#currentTab,
            tabs,
            sections,
            effects,
            searchPlaceholder: game.i18n.localize(`${MODULE_ID}.cut-ins.ui.searchPlaceholder`),
            searchNoResults: game.i18n.localize(`${MODULE_ID}.cut-ins.ui.searchNoResults`),
            clearSearchLabel: game.i18n.localize(`${MODULE_ID}.cut-ins.ui.clearSearch`),
            emptyText: game.i18n.localize(`${MODULE_ID}.cut-ins.ui.noEffects`),
            playLabel: game.i18n.localize(`${MODULE_ID}.cut-ins.ui.play`),
            settingsLabel: game.i18n.localize(`${MODULE_ID}.cut-ins.ui.settings`),
            previewLabel: game.i18n.localize(`${MODULE_ID}.cut-ins.ui.preview`)
        };
    }
    _onRender(context, options) {
        super._onRender(context, options);
        // Restore input value without attaching per-render listeners: typing is
        // routed by the document-level listener (see Hooks.once('ready') below).
        const input = this.element.querySelector('#ss-menu-search-input');
        if (input)
            input.value = this.#searchQuery;
        // Arrow-key tab navigation (ARIA tabs pattern)
        const tabBar = this.element.querySelector('.tab-bar');
        if (tabBar && !tabBar.dataset.arrowsBound) {
            tabBar.dataset.arrowsBound = '1';
            tabBar.addEventListener('keydown', (e) => {
                if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')
                    return;
                const btns = [...tabBar.querySelectorAll('.tab-btn')];
                const idx = btns.findIndex(b => b.dataset.tab === this.#currentTab);
                const step = e.key === 'ArrowRight' ? 1 : btns.length - 1;
                btns[(idx + step) % btns.length]?.click();
            });
        }
        this.#updateTabVisibility();
        this.#applySearch(this.#searchQuery);
    }
    /**
     * Public entry point for the document-level search listener. Attached once
     * at module ready, so search works regardless of the render lifecycle.
     * @param {string} query
     */
    _ssApplySearch(query) {
        this.#applySearch(query);
    }
    /** Public search clear helper (Escape inside field, clear X button). */
    _ssClearSearch() {
        const input = this.element?.querySelector('#ss-menu-search-input');
        if (input)
            input.value = '';
        this.#applySearch('');
        input?.focus();
    }
    // Normalize Russian yo/ye on both sides so queries match regardless of diacritics
    static #normSearch(s) {
        return (s ?? '').toLowerCase().replaceAll('ё', 'е');
    }
    #applySearch(query) {
        this.#searchQuery = query;
        const element = this.element;
        if (!element)
            return;
        const q = _a.#normSearch(query.trim());
        const counts = new Map();
        // Filter ALL tabs: when the active tab has no hits, we can show hints for
        // tabs that do have matches; hiding cards on inactive tabs is harmless
        // (the tab list itself is display:none) and survives tab switches
        element.querySelectorAll('.effect-list').forEach(list => {
            let visible = 0;
            list.querySelectorAll('.effect-card').forEach(card => {
                const id = card.dataset.effectId || card.querySelector('[data-effect-id]')?.dataset.effectId;
                const meta = this.#effectMeta.get(id);
                const hit = !q || (meta && (_a.#normSearch(meta.name).includes(q)
                    || _a.#normSearch(meta.description).includes(q)
                    || _a.#normSearch(meta.tag).includes(q)
                    || _a.#normSearch(id).includes(q)));
                card.classList.toggle('hidden', !hit);
                if (hit)
                    visible++;
            });
            list.querySelectorAll('.ss-effect-group').forEach(group => {
                const hasVisible = Boolean(group.querySelector('.effect-card:not(.hidden)'));
                group.classList.toggle('hidden', !hasVisible);
            });
            counts.set(list.dataset.tab, visible);
        });
        const visible = counts.get(this.#currentTab) ?? 0;
        const empty = element.querySelector('.search-empty');
        if (empty) {
            const showHints = q && visible === 0;
            empty.classList.toggle('hidden', !showHints);
            const tabsBox = empty.querySelector('.search-empty-tabs');
            if (tabsBox) {
                tabsBox.innerHTML = '';
                if (showHints) {
                    element.querySelectorAll('.tab-btn').forEach(btn => {
                        const count = counts.get(btn.dataset.tab) ?? 0;
                        if (!count)
                            return;
                        const b = document.createElement('button');
                        b.type = 'button';
                        b.dataset.action = 'switchTab';
                        b.dataset.tab = btn.dataset.tab;
                        const label = document.createElement('span');
                        label.textContent = btn.querySelector('span')?.textContent ?? btn.dataset.tab;
                        const num = document.createElement('span');
                        num.className = 'count';
                        num.textContent = String(count);
                        b.append(label, num);
                        tabsBox.append(b);
                    });
                }
            }
        }
        const clearBtn = element.querySelector('.ss-menu-search-clear');
        if (clearBtn)
            clearBtn.classList.toggle('hidden', !q);
        if (q && CONFIG?.debug?.showstopper) {
            console.debug(`${MODULE_ID} | Menu search "${q}" ->`, Object.fromEntries(counts));
        }
    }
    #updateTabVisibility() {
        const element = this.element;
        if (!element)
            return;
        element.querySelectorAll('.effect-list').forEach(list => {
            list.classList.toggle('active', list.dataset.tab === this.#currentTab);
        });
        element.querySelectorAll('.tab-btn').forEach(tab => {
            const active = tab.dataset.tab === this.#currentTab;
            tab.classList.toggle('active', active);
            tab.setAttribute('aria-selected', String(active));
        });
    }
    static #onClearSearch() {
        this._ssClearSearch();
    }
    static #onOpenSettings(event, target) {
        const effectId = target.dataset.effectId;
        const effect = effectRegistry.get(effectId);
        if (!effect) {
            console.warn(`${MODULE_ID} | Effect not found: ${effectId}`);
            return;
        }
        EffectSettingsDialog.show(effect);
    }
    /**
     * Shared double-click guard: disables the button with a spinner until the promise settles.
     * Without this, double-clicking Play triggered the effect twice (queueing a
     * second finisher run across all clients).
     */
    static async #runWithButton(btn, fn) {
        if (!btn || btn.disabled)
            return false;
        const originalHTML = btn.innerHTML;
        btn.disabled = true;
        btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i>';
        try {
            await fn();
            return true;
        }
        finally {
            btn.disabled = false;
            btn.innerHTML = originalHTML;
        }
    }
    static #onSwitchTab(event, target) {
        const tabId = target.dataset.tab;
        if (tabId && tabId !== this.#currentTab) {
            this.#currentTab = tabId;
            _a.#lastTab = tabId;
            this.#updateTabVisibility();
            this.#applySearch(this.#searchQuery);
            // Scroll the newly selected tab back to the top
            const area = this.element.querySelector('.content-area');
            if (area)
                area.scrollTop = 0;
        }
    }
    static async #onPreviewEffect(event, target) {
        const effectId = target.dataset.effectId;
        const effect = effectRegistry.get(effectId);
        if (!effect) {
            console.warn(`${MODULE_ID} | Effect not found: ${effectId}`);
            return;
        }
        if (!effect.isAvailable) {
            if (!effect.enabled) {
                ui.notifications.info(game.i18n.localize(`${MODULE_ID}.cut-ins.ui.comingSoon`));
            }
            else {
                ui.notifications.warn(effect.getHint());
            }
            return;
        }
        await this.constructor.#runWithButton(target, () => effect.preview ? effect.preview() : effect.execute());
    }
    static async #onPlayEffect(event, target) {
        const effectId = target.dataset.effectId;
        const effect = effectRegistry.get(effectId);
        if (!effect) {
            console.warn(`${MODULE_ID} | Effect not found: ${effectId}`);
            return;
        }
        if (!effect.isAvailable) {
            if (!effect.enabled) {
                ui.notifications.info(game.i18n.localize(`${MODULE_ID}.cut-ins.ui.comingSoon`));
            }
            else {
                ui.notifications.warn(effect.getHint());
            }
            return;
        }
        await this.constructor.#runWithButton(target, () => effect.execute());
    }
    // V2 windows are NOT registered in ui.windows (ApplicationV1 only) —
    // the ApplicationV2 registry is foundry.applications.instances
    static #existing() {
        return foundry.applications.instances.get("cinema-menu-dialog") ?? null;
    }
    static show() {
        const existing = _a.#existing();
        if (existing) {
            existing.bringToTop();
            return existing;
        }
        const dialog = new _a();
        dialog.render(true);
        return dialog;
    }
    /** Toolbar button: close if open, open if closed. */
    static toggle() {
        const existing = _a.#existing();
        if (existing)
            return existing.close();
        return _a.show();
    }
}
_a = CinemaMenuDialog;
// Document-level listener: attached once, survives any render path.
// Routes typing in the menu search field to the open menu instance.
// Do NOT duplicate with per-render listeners — otherwise search runs twice.
Hooks.once('ready', () => {
    const app = () => foundry.applications.instances?.get('cinema-menu-dialog');
    const fromSearchField = (e) => e.target?.id === 'ss-menu-search-input';
    document.addEventListener('input', (e) => {
        if (!fromSearchField(e))
            return;
        const inst = app();
        if (inst?.element)
            inst._ssApplySearch(e.target.value);
    });
    // Pressing Esc in a non-empty search field clears search FIRST and only closes
    // the window on a second Esc (capture phase intercepts before core's keybinding);
    // Enter blurs the search input
    document.addEventListener('keydown', (e) => {
        if (!fromSearchField(e))
            return;
        if (e.key === 'Escape' && e.target.value.trim()) {
            e.stopPropagation();
            e.preventDefault();
            app()?._ssClearSearch();
        }
        else if (e.key === 'Enter') {
            e.preventDefault();
            e.target.blur();
        }
    }, true);
});
