import { MODULE_ID } from '../config.mjs';
import {
    applyGlobalCursorTheme,
    CURSOR_SETTINGS,
    DEFAULT_CURSOR_SCALE,
    getActiveCursorScale,
    getActiveCursorThemeId,
    getCursorIconOverrides,
    getCursorSet,
    getStoredCursorOverrides,
    getStoredCursorScale,
    getStoredCursorTheme,
    hasCustomCursorSets,
    listCursorSets,
    listSceneSlotGroups,
    normalizeCursorIconSpec,
    normalizeCursorOverridesMap,
    normalizeCursorScale,
    normalizeCursorThemeId,
    onCursorStateChanged,
    preloadGlobalCursorThemes,
    registerCursorSet,
    registerSceneSlotGroup,
    resolveSceneSlotSpec,
    rewriteCursorStylesheets,
    setOnCustomSetRegisteredHook,
    setRuntimeCursorOverrides,
    setRuntimeCursorScale,
    setStoredCursorOverrides,
    setStoredCursorScale,
    setStoredCursorTheme,
    syncPixiCursorStyles,
    unregisterCursorSet,
    unregisterSceneSlotGroup,
    type CursorIconOverridesMap,
    type CursorIconSpec,
    type CursorThemeId
} from './cursor-theme.mjs';
import { maybeShowFirstRunCursorPicker, openCursorPickerWindow, ShowstopperCursorPickerWindow } from './cursor-picker-app.mjs';

let _registered = false;
let _readyBooted = false;

export function registerCursors(): void {
    if (_registered) return;
    const gSettings = globalThis.game?.settings;
    if (typeof gSettings?.register !== 'function') return;
    _registered = true;

    const ensure = (key: string, data: Record<string, unknown>) => {
        const fullKey = `${MODULE_ID}.${key}`;
        if (!gSettings.settings?.has?.(fullKey)) {
            gSettings.register(MODULE_ID, key, data);
        }
    };

    if (typeof gSettings.registerMenu === 'function') {
        gSettings.registerMenu(MODULE_ID, 'cursorPicker', {
            name: 'showstopper.Cursors.MenuName',
            label: 'showstopper.Cursors.MenuLabel',
            hint: 'showstopper.Cursors.MenuHint',
            icon: 'fa-solid fa-arrow-pointer',
            type: ShowstopperCursorPickerWindow,
            restricted: false
        });
    }

    ensure(CURSOR_SETTINGS.THEME, {
        name: 'showstopper.Cursors.MenuName',
        scope: 'client',
        config: false,
        type: String,
        default: 'system',
        onChange: (value: unknown) => {
            void applyGlobalCursorTheme(normalizeCursorThemeId(value));
        }
    });

    ensure(CURSOR_SETTINGS.OVERRIDES, {
        name: 'Cursor Icon Overrides',
        scope: 'client',
        config: false,
        type: Object,
        default: {},
        onChange: (value: unknown) => {
            const normalized = normalizeCursorOverridesMap(value);
            setRuntimeCursorOverrides(normalized);
            void applyGlobalCursorTheme(getStoredCursorTheme(), normalized);
        }
    });

    ensure(CURSOR_SETTINGS.SCALE, {
        name: 'Cursor Size Scale',
        scope: 'client',
        config: false,
        type: Number,
        default: DEFAULT_CURSOR_SCALE,
        onChange: (value: unknown) => {
            const normalized = setRuntimeCursorScale(normalizeCursorScale(value));
            void applyGlobalCursorTheme(getStoredCursorTheme(), undefined, normalized);
        }
    });

    ensure(CURSOR_SETTINGS.PICKER_SEEN, {
        name: 'Cursor Picker Seen',
        scope: 'client',
        config: false,
        type: Boolean,
        default: false
    });
}

async function applyAndMaybePersistOverrides(
    next: CursorIconOverridesMap,
    persist?: boolean
): Promise<CursorIconOverridesMap> {
    const clean = normalizeCursorOverridesMap(next);
    setRuntimeCursorOverrides(clean);
    await applyGlobalCursorTheme(getActiveCursorThemeId(), clean);
    if (persist) await setStoredCursorOverrides(clean);
    return { ...clean };
}

export const cursorsAPI = {
    registerSet: registerCursorSet,
    unregisterSet: unregisterCursorSet,
    getSet: getCursorSet,
    listSets: listCursorSets,
    hasCustomSets: hasCustomCursorSets,
    getActiveSet: getActiveCursorThemeId,
    setActiveSet: async (id: CursorThemeId | string, opts?: { persist?: boolean }) => {
        const normalized = normalizeCursorThemeId(id);
        await applyGlobalCursorTheme(normalized);
        if (opts?.persist) await setStoredCursorTheme(normalized);
        return normalized;
    },
    getScale: getActiveCursorScale,
    setScale: async (scale: number, opts?: { persist?: boolean }) => {
        const normalized = normalizeCursorScale(scale);
        setRuntimeCursorScale(normalized);
        await applyGlobalCursorTheme(getActiveCursorThemeId(), undefined, normalized);
        if (opts?.persist) await setStoredCursorScale(normalized);
        return normalized;
    },
    getOverrides: getCursorIconOverrides,
    setOverride: async (slot: string, spec: CursorIconSpec | null, opts?: { persist?: boolean }) => {
        const cleanSlot = String(slot ?? '').trim();
        if (!cleanSlot) return getCursorIconOverrides();
        const next: CursorIconOverridesMap = { ...getCursorIconOverrides() };
        if (spec === null) {
            next[cleanSlot] = null;
        } else {
            const normalized = normalizeCursorIconSpec(spec);
            if (!normalized) delete next[cleanSlot];
            else next[cleanSlot] = normalized;
        }
        return applyAndMaybePersistOverrides(next, opts?.persist);
    },
    setOverrides: async (patch: CursorIconOverridesMap, opts?: { persist?: boolean; replace?: boolean }) => {
        const cleanPatch = normalizeCursorOverridesMap(patch);
        const next: CursorIconOverridesMap = opts?.replace
            ? cleanPatch
            : { ...getCursorIconOverrides(), ...cleanPatch };
        return applyAndMaybePersistOverrides(next, opts?.persist);
    },
    clearOverride: async (slot: string, opts?: { persist?: boolean }) => {
        const next: CursorIconOverridesMap = { ...getCursorIconOverrides() };
        delete next[String(slot ?? '').trim()];
        return applyAndMaybePersistOverrides(next, opts?.persist);
    },
    clearAllOverrides: async (opts?: { persist?: boolean }) => applyAndMaybePersistOverrides({}, opts?.persist),
    registerSceneSlotGroup,
    unregisterSceneSlotGroup,
    listSceneSlotGroups,
    resolveSceneSlot: resolveSceneSlotSpec,
    onStateChanged: onCursorStateChanged,
    openPicker: openCursorPickerWindow,
    refresh: async () => {
        const storedOverrides = getStoredCursorOverrides();
        const storedScale = getStoredCursorScale();
        setRuntimeCursorOverrides(storedOverrides);
        setRuntimeCursorScale(storedScale);
        await applyGlobalCursorTheme(getStoredCursorTheme(), storedOverrides, storedScale);
    }
};

export function initCursorsReady(): void {
    if (_readyBooted) return;
    _readyBooted = true;
    registerCursors();
    setOnCustomSetRegisteredHook(() => {
        if (_readyBooted) maybeShowFirstRunCursorPicker();
    });
    const storedOverrides = getStoredCursorOverrides();
    const storedScale = getStoredCursorScale();
    setRuntimeCursorOverrides(storedOverrides);
    setRuntimeCursorScale(storedScale);
    Hooks.callAll?.('showstopper.registerCursorSets', cursorsAPI);
    preloadGlobalCursorThemes();
    void applyGlobalCursorTheme(getStoredCursorTheme(), storedOverrides, storedScale);
    Hooks.on?.('canvasReady', () => {
        rewriteCursorStylesheets();
        syncPixiCursorStyles();
    });
    maybeShowFirstRunCursorPicker();
}
