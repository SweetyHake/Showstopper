import { escapeHtml } from '../cut-ins/utils/overlay-utils.mjs';
import {
    applyGlobalCursorTheme,
    CURSOR_SCALE_STEP,
    getStoredCursorOverrides,
    getStoredCursorScale,
    getStoredCursorTheme,
    hasCustomCursorSets,
    isCursorPickerSeen,
    isGlobalCursorSlot,
    listCursorSets,
    listSceneSlotGroups,
    markCursorPickerSeen,
    MAX_CURSOR_SCALE,
    MIN_CURSOR_SCALE,
    normalizeCursorScale,
    normalizeCursorThemeId,
    onCursorStateChanged,
    resolveEffectiveGlobalSlotSpec,
    resolveSceneSlotSpec,
    setRuntimeCursorOverrides,
    setRuntimeCursorScale,
    setStoredCursorOverrides,
    setStoredCursorScale,
    setStoredCursorTheme,
    type AnyCursorSlot,
    type CursorIconOverridesMap,
    type CursorSetDefinition,
    type CursorThemeId,
    type GlobalCursorSlot
} from './cursor-theme.mjs';

const BaseApplicationV2: any =
    typeof foundry !== 'undefined' && foundry?.applications?.api?.ApplicationV2
        ? foundry.applications.api.ApplicationV2
        : class FallbackApplicationV2 {
              element: any = {};
              async render() {
                  return this;
              }
              async close() {
                  return this;
              }
          };

function loc(keyOrText: string): string {
    if (!keyOrText) return '';
    try {
        if (game?.i18n?.has?.(keyOrText)) {
            return game.i18n.localize?.(keyOrText) ?? keyOrText;
        }
        if (keyOrText.startsWith('showstopper.') || keyOrText.startsWith('GRIDVENTORY.')) {
            return game?.i18n?.localize?.(keyOrText) ?? keyOrText;
        }
        return keyOrText;
    } catch {
        return keyOrText;
    }
}

function resolveActiveThemeClass(): 'theme-light' | 'theme-dark' {
    try {
        const body = typeof document !== 'undefined' ? document.body : null;
        if (body?.classList?.contains?.('theme-light')) return 'theme-light';
        const root = typeof document !== 'undefined' ? document.documentElement : null;
        if (root?.getAttribute?.('data-theme') === 'light') return 'theme-light';
    } catch {
        // Default dark
    }
    return 'theme-dark';
}

function openImageFilePicker(current: string, onSelect: (path: string) => void): void {
    const Picker = foundry?.applications?.apps?.FilePicker?.implementation;
    if (!Picker) return;
    const fp = new Picker({
        type: 'image',
        current,
        callback: (path: string) => {
            if (path) onSelect(path);
        }
    });
    if (typeof fp.browse === 'function') void fp.browse();
    else void fp.render?.(true);
}

const CONFIGURABLE_UI_SLOTS: ReadonlyArray<{ slot: GlobalCursorSlot; labelKey: string; faIcon: string }> = [
    { slot: 'default', labelKey: 'showstopper.Cursors.SlotDefault', faIcon: 'fa-arrow-pointer' },
    { slot: 'pointer', labelKey: 'showstopper.Cursors.SlotPointer', faIcon: 'fa-hand-pointer' },
    { slot: 'grab', labelKey: 'showstopper.Cursors.SlotGrab', faIcon: 'fa-hand' },
    { slot: 'grabDown', labelKey: 'showstopper.Cursors.SlotGrabDown', faIcon: 'fa-hand-fist' },
    { slot: 'text', labelKey: 'showstopper.Cursors.SlotText', faIcon: 'fa-i-cursor' }
];

export interface OpenCursorPickerOptions {
    firstRun?: boolean;
}

let activePickerInstance: ShowstopperCursorPickerWindow | null = null;
let firstRunTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Interactive ApplicationV2 picker for choosing the global Foundry VTT cursor set,
 * scaling cursor size (including standard OS cursor), and customizing any UI or
 * externally registered scene cursor icon.
 */
export class ShowstopperCursorPickerWindow extends BaseApplicationV2 {
    static DEFAULT_OPTIONS = {
        id: 'showstopper-cursor-picker',
        classes: ['showstopper-app', 'ss-cursor-picker-app'],
        window: {
            title: 'showstopper.Cursors.Title',
            icon: 'fa-solid fa-arrow-pointer',
            resizable: false,
            minimizable: false
        },
        position: {
            width: 640,
            height: 'auto'
        }
    };

    declare firstRun: boolean;
    declare initialTheme: CursorThemeId;
    declare initialOverrides: CursorIconOverridesMap;
    declare initialScale: number;
    declare selectedTheme: CursorThemeId;
    declare draftOverrides: CursorIconOverridesMap;
    declare draftScale: number;
    declare customizeOpen: boolean;
    declare committed: boolean;
    declare unsubscribeState: (() => void) | null;
    declare lastSetSignature: string;
    declare scaleApplyTimer: ReturnType<typeof setTimeout> | null;

    constructor(options?: Record<string, unknown>) {
        super(options);
        this.firstRun = Boolean(options?.firstRun);
        this.initialTheme = getStoredCursorTheme();
        this.initialOverrides = getStoredCursorOverrides();
        this.initialScale = getStoredCursorScale();
        this.selectedTheme = this.initialTheme;
        this.draftOverrides = { ...this.initialOverrides };
        this.draftScale = this.initialScale;
        this.customizeOpen = false;
        this.committed = false;
        this.scaleApplyTimer = null;
        this.lastSetSignature = this.computeStructureSignature();
        activePickerInstance = this;
        this.unsubscribeState = onCursorStateChanged(() => {
            const nextSig = this.computeStructureSignature();
            if (nextSig === this.lastSetSignature) return;
            this.lastSetSignature = nextSig;
            if (this.element?.isConnected) {
                const content = this.element.querySelector?.('.window-content');
                if (content) this._replaceHTML(this.buildBodyElement(), content);
            }
        });
    }

    computeStructureSignature(): string {
        const sets = listCursorSets().map((s) => s.id).join(',');
        const groups = listSceneSlotGroups()
            .map((g) => `${g.id}:${g.slots.map((s) => s.slot).join('.')}`)
            .join(',');
        return `${sets}|${groups}`;
    }

    async _prepareContext(): Promise<Record<string, unknown>> {
        return {};
    }

    async _renderHTML(): Promise<HTMLElement> {
        return this.buildBodyElement();
    }

    _replaceHTML(result: HTMLElement, content: HTMLElement): void {
        if (typeof content.replaceChildren === 'function') {
            content.replaceChildren(result);
        } else {
            content.innerHTML = '';
            content.appendChild?.(result);
        }
        const themeClass = resolveActiveThemeClass();
        if (this.element?.classList) {
            this.element.classList.toggle('theme-light', themeClass === 'theme-light');
            this.element.classList.toggle('theme-dark', themeClass === 'theme-dark');
        }
    }

    resolveEffectiveSlotSrc(slot: AnyCursorSlot, defaultSrc?: string | null): string | null {
        if (isGlobalCursorSlot(slot)) {
            return resolveEffectiveGlobalSlotSpec(this.selectedTheme, slot, this.draftOverrides)?.src ?? null;
        }
        const custom = resolveSceneSlotSpec(slot, this.selectedTheme, this.draftOverrides);
        return custom?.src ?? defaultSrc ?? null;
    }

    renderSlotRowHtml(slot: AnyCursorSlot, labelKey: string, faIcon: string, defaultSrc?: string | null): string {
        const src = this.resolveEffectiveSlotSrc(slot, defaultSrc);
        const hasOverride = Object.prototype.hasOwnProperty.call(this.draftOverrides, slot);
        const chooseTip = loc('showstopper.Cursors.ChooseIcon');
        const resetTip = loc('showstopper.Cursors.ResetSlot');
        const thumb = src
            ? `<img src="${escapeHtml(src)}" alt="" draggable="false" />`
            : `<i class="fa-solid ${escapeHtml(faIcon)}" inert></i>`;
        return `
            <div class="ss-cursor-slot-row${hasOverride ? ' is-overridden' : ''}" data-slot="${escapeHtml(slot)}">
                <div class="ss-cursor-slot-thumb">${thumb}</div>
                <span class="ss-cursor-slot-label">${escapeHtml(loc(labelKey))}</span>
                <div class="ss-cursor-slot-actions">
                    <button type="button" class="ss-btn ss-btn-icon ss-cursor-slot-pick" data-slot="${escapeHtml(slot)}" data-tooltip="${escapeHtml(chooseTip)}" aria-label="${escapeHtml(chooseTip)}">
                        <i class="fa-solid fa-folder-open" inert></i>
                    </button>
                    <button type="button" class="ss-btn ss-btn-icon ss-cursor-slot-reset" data-slot="${escapeHtml(slot)}" data-tooltip="${escapeHtml(resetTip)}" aria-label="${escapeHtml(resetTip)}" ${hasOverride ? '' : 'disabled'}>
                        <i class="fa-solid fa-rotate-left" inert></i>
                    </button>
                </div>
            </div>
        `;
    }

    renderPresetStripHtml(set: CursorSetDefinition): string {
        const isPureSystem = set.id === 'system' && Object.keys(set.cursors).length === 0;
        if (isPureSystem) {
            return `<div class="ss-cursor-card-strip is-system" aria-hidden="true">
                <i class="fa-solid fa-arrow-pointer" inert></i>
                <i class="fa-solid fa-hand" inert></i>
                <i class="fa-solid fa-hand-fist" inert></i>
                <i class="fa-solid fa-i-cursor" inert></i>
            </div>`;
        }
        const icons: Array<{ src: string | null; fa: string }> = [
            { src: set.cursors.default?.src ?? null, fa: 'fa-arrow-pointer' },
            { src: set.cursors.grab?.src ?? null, fa: 'fa-hand' },
            { src: set.cursors.grabDown?.src ?? null, fa: 'fa-hand-fist' },
            { src: set.cursors.text?.src ?? null, fa: 'fa-i-cursor' }
        ];
        return `<div class="ss-cursor-card-strip" aria-hidden="true">${icons
            .map((ic) =>
                ic.src
                    ? `<img src="${escapeHtml(ic.src)}" alt="" draggable="false" />`
                    : `<i class="fa-solid ${ic.fa}" inert></i>`
            )
            .join('')}</div>`;
    }

    renderCustomizeBodyHtml(): string {
        const uiHtml = `
            <div class="ss-cursor-customize-group-title">${escapeHtml(loc('showstopper.Cursors.GroupInterface'))}</div>
            <div class="ss-cursor-slots-grid">
                ${CONFIGURABLE_UI_SLOTS.map((s) => this.renderSlotRowHtml(s.slot, s.labelKey, s.faIcon)).join('')}
            </div>
        `;
        const externalGroups = listSceneSlotGroups()
            .map(
                (group) => `
                    <div class="ss-cursor-customize-group-title">${escapeHtml(loc(group.titleKey))}</div>
                    <div class="ss-cursor-slots-grid">
                        ${group.slots
                            .map((s) => this.renderSlotRowHtml(s.slot, s.labelKey, s.faIcon || 'fa-arrow-pointer', s.defaultSrc))
                            .join('')}
                    </div>
                `
            )
            .join('');
        return uiHtml + externalGroups;
    }

    buildSizeControlElement(): HTMLElement {
        const minPct = Math.round(MIN_CURSOR_SCALE * 100);
        const maxPct = Math.round(MAX_CURSOR_SCALE * 100);
        const stepPct = Math.round(CURSOR_SCALE_STEP * 100);
        const labelText = loc('showstopper.Cursors.SizeLabel');
        const resetTip = loc('showstopper.Cursors.SizeReset');

        const wrap = document.createElement('div');
        wrap.className = 'ss-cursor-size-control';

        const header = document.createElement('div');
        header.className = 'ss-cursor-size-header';

        const title = document.createElement('div');
        title.className = 'ss-cursor-size-title';
        title.innerHTML = `<i class="fa-solid fa-up-right-and-down-left-from-center" inert></i><span>${escapeHtml(labelText)}</span>`;

        const meta = document.createElement('div');
        meta.className = 'ss-cursor-size-meta';

        const valueBadge = document.createElement('span');
        valueBadge.className = 'ss-cursor-size-value';

        const resetBtn = document.createElement('button');
        resetBtn.type = 'button';
        resetBtn.className = 'ss-btn ss-btn-icon ss-cursor-size-reset';
        resetBtn.setAttribute('data-tooltip', resetTip);
        resetBtn.setAttribute('aria-label', resetTip);
        resetBtn.innerHTML = `<i class="fa-solid fa-rotate-left" inert></i>`;

        meta.appendChild(valueBadge);
        meta.appendChild(resetBtn);
        header.appendChild(title);
        header.appendChild(meta);

        const trackRow = document.createElement('div');
        trackRow.className = 'ss-cursor-size-track-row';

        const minIcon = document.createElement('i');
        minIcon.className = 'fa-solid fa-arrow-pointer ss-cursor-size-edge is-min';
        minIcon.setAttribute('inert', '');

        const slider = document.createElement('input');
        slider.type = 'range';
        slider.className = 'ss-cursor-size-slider';
        slider.setAttribute('min', String(minPct));
        slider.setAttribute('max', String(maxPct));
        slider.setAttribute('step', String(stepPct));
        slider.setAttribute('aria-label', labelText);

        const maxIcon = document.createElement('i');
        maxIcon.className = 'fa-solid fa-arrow-pointer ss-cursor-size-edge is-max';
        maxIcon.setAttribute('inert', '');

        trackRow.appendChild(minIcon);
        trackRow.appendChild(slider);
        trackRow.appendChild(maxIcon);

        const syncUi = (scale: number) => {
            const pct = Math.round(scale * 100);
            const span = Math.max(1, maxPct - minPct);
            const fillPct = Math.min(100, Math.max(0, ((pct - minPct) / span) * 100));
            slider.value = String(pct);
            slider.setAttribute('value', String(pct));
            slider.style?.setProperty?.('--ss-slider-pct', `${fillPct}%`);
            valueBadge.textContent = `${pct}%`;
            resetBtn.disabled = pct === 100;
            if (pct === 100) resetBtn.setAttribute('disabled', '');
            else resetBtn.removeAttribute?.('disabled');
        };

        const updateScale = (nextScale: number, immediate: boolean) => {
            const normalized = normalizeCursorScale(nextScale);
            this.draftScale = normalized;
            syncUi(normalized);
            if (this.scaleApplyTimer !== null) {
                clearTimeout(this.scaleApplyTimer);
                this.scaleApplyTimer = null;
            }
            if (immediate) {
                void applyGlobalCursorTheme(this.selectedTheme, this.draftOverrides, normalized);
            } else {
                this.scaleApplyTimer = setTimeout(() => {
                    this.scaleApplyTimer = null;
                    void applyGlobalCursorTheme(this.selectedTheme, this.draftOverrides, this.draftScale);
                }, 120);
            }
        };

        slider.addEventListener('input', () => {
            const rawPct = Number(slider.value);
            if (Number.isFinite(rawPct)) updateScale(rawPct / 100, false);
        });
        slider.addEventListener('change', () => {
            const rawPct = Number(slider.value);
            if (Number.isFinite(rawPct)) updateScale(rawPct / 100, true);
        });
        resetBtn.addEventListener('click', () => {
            updateScale(1, true);
        });

        syncUi(this.draftScale);

        wrap.appendChild(header);
        wrap.appendChild(trackRow);
        return wrap;
    }

    buildBodyElement(): HTMLElement {
        const root = document.createElement('div');
        root.className = 'ss-cursor-picker';

        const sets = listCursorSets();
        const cardsWrap = document.createElement('div');
        cardsWrap.className = 'ss-cursor-picker-cards';
        cardsWrap.setAttribute('role', 'radiogroup');
        cardsWrap.setAttribute('aria-label', loc('showstopper.Cursors.Title'));

        for (const set of sets) {
            const card = document.createElement('button');
            card.type = 'button';
            const isSelected = this.selectedTheme === set.id;
            card.className = `ss-cursor-card${isSelected ? ' is-selected' : ''}`;
            card.dataset.themeId = set.id;
            card.setAttribute('role', 'radio');
            card.setAttribute('aria-checked', isSelected ? 'true' : 'false');

            const heroHtml = set.preview
                ? `<img class="ss-cursor-card-hero" src="${escapeHtml(set.preview)}" alt="" draggable="false" />`
                : `<i class="fa-solid fa-arrow-pointer ss-cursor-card-hero-icon" inert></i>`;

            card.innerHTML = `
                <div class="ss-cursor-card-preview">${heroHtml}</div>
                <div class="ss-cursor-card-title">${escapeHtml(loc(set.name))}</div>
                ${set.description ? `<div class="ss-cursor-card-desc">${escapeHtml(loc(set.description))}</div>` : ''}
                ${this.renderPresetStripHtml(set)}
            `;

            card.addEventListener('click', () => {
                this.selectTheme(set.id, root);
            });
            cardsWrap.appendChild(card);
        }

        root.appendChild(cardsWrap);
        root.appendChild(this.buildSizeControlElement());

        const customize = document.createElement('details');
        customize.className = 'ss-cursor-customize';
        if (this.customizeOpen || Object.keys(this.draftOverrides).length > 0) {
            customize.open = true;
            customize.setAttribute('open', '');
        }
        const hasAnyOverride = Object.keys(this.draftOverrides).length > 0;
        const resetAllTip = loc('showstopper.Cursors.ResetAllIcons');
        customize.innerHTML = `
            <summary class="ss-cursor-customize-summary">
                <i class="fa-solid fa-chevron-right ss-cursor-customize-chevron" inert></i>
                <span>${escapeHtml(loc('showstopper.Cursors.CustomizeTitle'))}</span>
                <button type="button" class="ss-btn ss-btn-icon ss-cursor-reset-all" data-tooltip="${escapeHtml(resetAllTip)}" aria-label="${escapeHtml(resetAllTip)}" ${hasAnyOverride ? '' : 'disabled'}>
                    <i class="fa-solid fa-rotate-left" inert></i>
                </button>
            </summary>
            <div class="ss-cursor-customize-body">
                ${this.renderCustomizeBodyHtml()}
            </div>
        `;
        customize.querySelector?.('.ss-cursor-reset-all')?.addEventListener?.('click', (ev: any) => {
            ev?.preventDefault?.();
            ev?.stopPropagation?.();
            this.draftOverrides = {};
            this.customizeOpen = true;
            this.refreshCustomizeInPlace(root);
            void applyGlobalCursorTheme(this.selectedTheme, this.draftOverrides, this.draftScale);
        });
        customize.addEventListener?.('toggle', () => {
            this.customizeOpen = Boolean(customize.open);
        });
        this.bindCustomizeEvents(customize, root);
        root.appendChild(customize);

        const footer = document.createElement('div');
        footer.className = 'ss-cursor-picker-footer';

        const applyBtn = document.createElement('button');
        applyBtn.type = 'button';
        applyBtn.className = 'ss-btn ss-btn-primary ss-cursor-picker-apply';
        applyBtn.innerHTML = `<i class="fa-solid fa-check" inert></i><span>${escapeHtml(loc('showstopper.Cursors.Apply'))}</span>`;
        applyBtn.addEventListener('click', async () => {
            await this.commitState(this.selectedTheme, this.draftOverrides);
        });

        footer.appendChild(applyBtn);
        root.appendChild(footer);
        return root;
    }

    bindCustomizeEvents(container: HTMLElement, root: HTMLElement): void {
        container.querySelectorAll?.('.ss-cursor-slot-pick')?.forEach?.((btn: any) => {
            btn.addEventListener('click', () => {
                const slot = btn.dataset?.slot as AnyCursorSlot | undefined;
                if (!slot) return;
                const defaultSrc = this.findDefaultSrcForSlot(slot);
                const current = this.resolveEffectiveSlotSrc(slot, defaultSrc) ?? '';
                openImageFilePicker(current, (path) => {
                    this.draftOverrides = { ...this.draftOverrides, [slot]: path };
                    this.customizeOpen = true;
                    this.refreshCustomizeInPlace(root);
                    void applyGlobalCursorTheme(this.selectedTheme, this.draftOverrides, this.draftScale);
                });
            });
        });

        container.querySelectorAll?.('.ss-cursor-slot-reset')?.forEach?.((btn: any) => {
            btn.addEventListener('click', () => {
                const slot = btn.dataset?.slot as AnyCursorSlot | undefined;
                if (!slot) return;
                const next = { ...this.draftOverrides };
                delete next[slot];
                this.draftOverrides = next;
                this.customizeOpen = true;
                this.refreshCustomizeInPlace(root);
                void applyGlobalCursorTheme(this.selectedTheme, this.draftOverrides, this.draftScale);
            });
        });
    }

    findDefaultSrcForSlot(slot: string): string | null {
        for (const group of listSceneSlotGroups()) {
            const match = group.slots.find((s) => s.slot === slot);
            if (match?.defaultSrc) return match.defaultSrc;
        }
        return null;
    }

    refreshCustomizeInPlace(root: HTMLElement): void {
        const customize = root.querySelector?.('.ss-cursor-customize');
        if (!customize) return;
        const body = customize.querySelector?.('.ss-cursor-customize-body');
        if (!body) return;
        const hasAnyOverride = Object.keys(this.draftOverrides).length > 0;
        const resetAllBtn = customize.querySelector?.('.ss-cursor-reset-all');
        if (resetAllBtn) {
            resetAllBtn.disabled = !hasAnyOverride;
            if (hasAnyOverride) resetAllBtn.removeAttribute?.('disabled');
            else resetAllBtn.setAttribute?.('disabled', '');
        }
        body.innerHTML = this.renderCustomizeBodyHtml();
        this.bindCustomizeEvents(customize, root);
    }

    selectTheme(themeId: CursorThemeId, root: HTMLElement): void {
        this.selectedTheme = normalizeCursorThemeId(themeId);
        root.querySelectorAll?.('.ss-cursor-card')?.forEach?.((el: any) => {
            const active = el.dataset?.themeId === this.selectedTheme;
            el.classList?.toggle?.('is-selected', active);
            el.setAttribute?.('aria-checked', active ? 'true' : 'false');
        });
        this.refreshCustomizeInPlace(root);
        void applyGlobalCursorTheme(this.selectedTheme, this.draftOverrides, this.draftScale);
    }

    async commitState(themeId: CursorThemeId, overrides: CursorIconOverridesMap): Promise<void> {
        if (this.scaleApplyTimer !== null) {
            clearTimeout(this.scaleApplyTimer);
            this.scaleApplyTimer = null;
        }
        this.committed = true;
        this.selectedTheme = normalizeCursorThemeId(themeId);
        this.draftOverrides = { ...overrides };
        this.draftScale = normalizeCursorScale(this.draftScale);
        setRuntimeCursorOverrides(this.draftOverrides);
        setRuntimeCursorScale(this.draftScale);
        await applyGlobalCursorTheme(this.selectedTheme, this.draftOverrides, this.draftScale);
        await setStoredCursorTheme(this.selectedTheme);
        await setStoredCursorOverrides(this.draftOverrides);
        await setStoredCursorScale(this.draftScale);
        await markCursorPickerSeen();
        await this.close();
    }

    async close(options?: Record<string, unknown>): Promise<unknown> {
        if (this.scaleApplyTimer !== null) {
            clearTimeout(this.scaleApplyTimer);
            this.scaleApplyTimer = null;
        }
        this.unsubscribeState?.();
        this.unsubscribeState = null;
        if (!this.committed) {
            setRuntimeCursorOverrides(this.initialOverrides);
            setRuntimeCursorScale(this.initialScale);
            await applyGlobalCursorTheme(this.initialTheme, this.initialOverrides, this.initialScale);
            if (this.firstRun) {
                await markCursorPickerSeen();
            }
        }
        if (activePickerInstance === this) {
            activePickerInstance = null;
        }
        return super.close(options);
    }
}

export function openCursorPickerWindow(opts?: OpenCursorPickerOptions): ShowstopperCursorPickerWindow {
    if (activePickerInstance) {
        void activePickerInstance.render({ force: true, focus: true });
        return activePickerInstance;
    }
    const win = new ShowstopperCursorPickerWindow({ firstRun: Boolean(opts?.firstRun) });
    void win.render({ force: true, focus: true });
    return win;
}

/**
 * Show the cursor picker prompt ONCE, and ONLY when at least one custom cursor set
 * (other than the built-in `system` cursor) has been registered.
 */
export function maybeShowFirstRunCursorPicker(): void {
    if (typeof document === 'undefined') return;
    if (isCursorPickerSeen()) return;
    if (!hasCustomCursorSets()) return;
    if (firstRunTimer !== null) return;
    firstRunTimer = setTimeout(() => {
        firstRunTimer = null;
        if (isCursorPickerSeen() || !hasCustomCursorSets()) return;
        openCursorPickerWindow({ firstRun: true });
    }, 600);
}

export function _resetCursorPickerForTests(): void {
    if (firstRunTimer !== null) {
        clearTimeout(firstRunTimer);
        firstRunTimer = null;
    }
    activePickerInstance = null;
}
