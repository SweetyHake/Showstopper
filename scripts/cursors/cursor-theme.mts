import { MODULE_ID } from '../config.mjs';

export type BuiltInCursorThemeId = 'system';
export type CursorThemeId = BuiltInCursorThemeId | (string & {});

/** Standard OS cursor is the only built-in preset in Showstopper Free; custom sets register via API. */
export const CURSOR_THEME_IDS: readonly BuiltInCursorThemeId[] = ['system'];
export const GLOBAL_CURSOR_THEME_CLASS = 'ss-cursor-theme-active';

export const CURSOR_SETTINGS = {
    THEME: 'cursorTheme',
    OVERRIDES: 'cursorOverrides',
    SCALE: 'cursorScale',
    PICKER_SEEN: 'cursorPickerSeen'
} as const;

export const GLOBAL_CURSOR_SLOTS = [
    'default',
    'defaultDown',
    'pointer',
    'pointerDown',
    'grab',
    'grabDown',
    'text',
    'textDown'
] as const;

export type GlobalCursorSlot = (typeof GLOBAL_CURSOR_SLOTS)[number];
export type AnyCursorSlot = string;

export const FOUNDRY_CURSOR_CSS_VARS = [
    '--cursor-default',
    '--cursor-default-down',
    '--cursor-pointer',
    '--cursor-pointer-down',
    '--cursor-grab',
    '--cursor-grab-down',
    '--cursor-text',
    '--cursor-text-down'
] as const;

export type FoundryCursorCssVar = (typeof FOUNDRY_CURSOR_CSS_VARS)[number];

const GLOBAL_SLOT_TO_CSS_VAR: Readonly<Record<GlobalCursorSlot, FoundryCursorCssVar>> = {
    default: '--cursor-default',
    defaultDown: '--cursor-default-down',
    pointer: '--cursor-pointer',
    pointerDown: '--cursor-pointer-down',
    grab: '--cursor-grab',
    grabDown: '--cursor-grab-down',
    text: '--cursor-text',
    textDown: '--cursor-text-down'
};

/**
 * Base logical size is 44px with 4px padding on all sides (36px inner art),
 * leaving clean room for the golden clickable-hover aura without edge clipping.
 */
export const DEFAULT_LOGICAL_CURSOR_SIZE = 44;
export const DEFAULT_SYSTEM_CURSOR_SIZE = 32;
export const MAX_LOGICAL_CURSOR_SIZE = 64;
/** Windows WDDM hardware cursor plane limit (exceeding 64px forces software cursor compositing). */
export const MAX_PHYSICAL_CURSOR_PX = 64;
export const DEFAULT_CURSOR_SCALE = 1;
export const MIN_CURSOR_SCALE = 0.5;
export const MAX_CURSOR_SCALE = 1.5;
export const CURSOR_SCALE_STEP = 0.05;

const GLOBAL_SLOT_DEFAULT_HOTSPOTS: Readonly<Record<GlobalCursorSlot, readonly [number, number]>> = {
    default: [6, 5],
    defaultDown: [6, 5],
    pointer: [6, 5],
    pointerDown: [6, 5],
    grab: [18, 18],
    grabDown: [20, 20],
    text: [22, 22],
    textDown: [22, 22]
};

const GLOBAL_SLOT_NATIVE_FALLBACK: Readonly<Record<GlobalCursorSlot, string>> = {
    default: 'default',
    defaultDown: 'default',
    pointer: 'pointer',
    pointerDown: 'pointer',
    grab: 'grab',
    grabDown: 'grabbing',
    text: 'text',
    textDown: 'text'
};

export interface CursorIconConfig {
    src: string;
    hotspot?: readonly [number, number];
    size?: number;
    glow?: boolean;
    pressed?: boolean;
    shadow?: boolean;
    showPointerTip?: boolean;
}

export type CursorIconSpec = string | CursorIconConfig;
export type CursorIconOverridesMap = Record<string, CursorIconSpec | null | undefined>;

export interface CursorSetRegistration {
    id: string;
    name: string;
    description?: string;
    order?: number;
    preview?: string;
    cursors?: Partial<Record<GlobalCursorSlot, CursorIconSpec | null>>;
    sceneCursors?: Record<string, CursorIconSpec | null | undefined>;
}

export interface CursorSetDefinition {
    id: string;
    builtIn: boolean;
    name: string;
    description: string;
    order: number;
    preview: string | null;
    cursors: Partial<Record<GlobalCursorSlot, CursorIconConfig | null>>;
    sceneCursors: Record<string, CursorIconConfig | null>;
}

export interface SceneSlotDefinition {
    slot: string;
    labelKey: string;
    faIcon?: string;
    defaultSrc?: string | null;
}

export interface SceneSlotGroupRegistration {
    id: string;
    titleKey: string;
    slots: SceneSlotDefinition[];
}

export interface CursorThemePresetMeta {
    id: BuiltInCursorThemeId;
    titleKey: string;
    descKey: string;
}

const BUILT_IN_ID_SET = new Set<string>(CURSOR_THEME_IDS);
const GLOBAL_SLOT_SET = new Set<string>(GLOBAL_CURSOR_SLOTS);

export const CURSOR_THEME_PRESETS: Readonly<Record<BuiltInCursorThemeId, CursorThemePresetMeta>> = {
    system: {
        id: 'system',
        titleKey: 'showstopper.Cursors.ThemeSystem',
        descKey: 'showstopper.Cursors.ThemeSystemDesc'
    }
};

export function isGlobalCursorSlot(slot: string): slot is GlobalCursorSlot {
    return GLOBAL_SLOT_SET.has(slot);
}

function normalizeHotspot(raw: unknown): readonly [number, number] | undefined {
    if (!Array.isArray(raw) || raw.length < 2) return undefined;
    const x = Number(raw[0]);
    const y = Number(raw[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return undefined;
    return [Math.max(0, Math.round(x)), Math.max(0, Math.round(y))];
}

export function normalizeCursorIconSpec(raw: unknown): CursorIconConfig | null {
    if (raw === null || raw === undefined) return null;
    if (typeof raw === 'string') {
        const trimmed = raw.trim();
        return trimmed ? { src: trimmed } : null;
    }
    if (typeof raw === 'object') {
        const obj = raw as Record<string, unknown>;
        const src = typeof obj.src === 'string' ? obj.src.trim() : '';
        if (!src) return null;
        const out: CursorIconConfig = { src };
        const hs = normalizeHotspot(obj.hotspot);
        if (hs) out.hotspot = hs;
        if (typeof obj.size === 'number' && Number.isFinite(obj.size)) {
            out.size = Math.min(MAX_LOGICAL_CURSOR_SIZE, Math.max(16, Math.round(obj.size)));
        }
        if (typeof obj.glow === 'boolean') out.glow = obj.glow;
        if (typeof obj.pressed === 'boolean') out.pressed = obj.pressed;
        if (typeof obj.shadow === 'boolean') out.shadow = obj.shadow;
        if (typeof obj.showPointerTip === 'boolean') out.showPointerTip = obj.showPointerTip;
        return out;
    }
    return null;
}

export function normalizeCursorOverridesMap(raw: unknown): CursorIconOverridesMap {
    const out: CursorIconOverridesMap = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    for (const [rawKey, val] of Object.entries(raw as Record<string, unknown>)) {
        const key = rawKey.trim();
        if (!key) continue;
        if (val === null) {
            out[key] = null;
            continue;
        }
        const spec = normalizeCursorIconSpec(val);
        if (spec) out[key] = spec;
    }
    return out;
}

export function normalizeCursorScale(raw: unknown): number {
    const num = Number(raw);
    if (!Number.isFinite(num)) return DEFAULT_CURSOR_SCALE;
    const clamped = Math.min(MAX_CURSOR_SCALE, Math.max(MIN_CURSOR_SCALE, num));
    return Math.round(clamped * 100) / 100;
}

function buildBuiltInDefinitions(): Map<string, CursorSetDefinition> {
    const map = new Map<string, CursorSetDefinition>();
    const meta = CURSOR_THEME_PRESETS.system;
    map.set('system', {
        id: 'system',
        builtIn: true,
        name: meta.titleKey,
        description: meta.descKey,
        order: 0,
        preview: null,
        cursors: {},
        sceneCursors: {}
    });
    return map;
}

let cursorRegistry = buildBuiltInDefinitions();
let sceneSlotGroups = new Map<string, SceneSlotGroupRegistration>();
let registrySeq = 100;
const stateListeners = new Set<() => void>();
let onCustomSetRegisteredHook: (() => void) | null = null;

const imageCache = new Map<string, HTMLImageElement>();
const imagePending = new Map<string, Promise<HTMLImageElement | null>>();
const renderedSlotCache = new Map<string, string>();
const dataUrlToBlobUrl = new Map<string, string>();
const SESSION_SLOT_CACHE_KEY = 'showstopper.cursorSlots.v2';
const SESSION_SLOT_CACHE_LIMIT = 16;
let sessionCacheHydrated = false;
let cachedImageSetSyntax: 'standard' | 'webkit' | 'none' | null = null;
let activeThemeId: CursorThemeId = 'system';
let activeOverrides: CursorIconOverridesMap = {};
let activeCursorScale = DEFAULT_CURSOR_SCALE;
let applySeq = 0;

function getDevicePixelRatio(): number {
    const raw = Number((globalThis as any).devicePixelRatio);
    if (!Number.isFinite(raw) || raw <= 0) return 1;
    return Math.min(2, Math.max(1, raw));
}

function canUseBlobUrls(): boolean {
    const urlApi = (globalThis as any).URL;
    return (
        typeof (globalThis as any).Blob === 'function' &&
        typeof (globalThis as any).atob === 'function' &&
        typeof urlApi?.createObjectURL === 'function'
    );
}

/**
 * Convert a base64 PNG data URL into a short, cached `blob:` URL (~55 bytes vs ~25 KB)
 * so CSS custom property resolution and Chromium cursor cache lookups avoid reparsing
 * massive inline base64 strings on hover/drag style recalculations.
 */
function toCursorResourceUrl(dataUrl: string): string {
    const prefix = 'data:image/png;base64,';
    if (!dataUrl.startsWith(prefix) || !canUseBlobUrls()) return dataUrl;
    const cached = dataUrlToBlobUrl.get(dataUrl);
    if (cached) return cached;
    try {
        const bin = (globalThis as any).atob(dataUrl.slice(prefix.length));
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        const blob = new (globalThis as any).Blob([bytes], { type: 'image/png' });
        const blobUrl = (globalThis as any).URL.createObjectURL(blob);
        if (typeof blobUrl === 'string' && blobUrl.startsWith('blob:')) {
            dataUrlToBlobUrl.set(dataUrl, blobUrl);
            return blobUrl;
        }
    } catch {
        // Fall back to data URL if Blob creation is unavailable
    }
    return dataUrl;
}

function materializeCursorCss(css: string): string {
    if (!css.includes('data:image/png;base64,') || !canUseBlobUrls()) return css;
    return css.replace(/data:image\/png;base64,[A-Za-z0-9+/=]+/g, (match) => toCursorResourceUrl(match));
}

function revokeAllCursorBlobUrls(): void {
    const revoke = (globalThis as any).URL?.revokeObjectURL;
    if (typeof revoke === 'function') {
        for (const blobUrl of dataUrlToBlobUrl.values()) {
            try {
                revoke(blobUrl);
            } catch {
                // Non-fatal
            }
        }
    }
    dataUrlToBlobUrl.clear();
}

function canCompositeCursorsInDom(): boolean {
    if (typeof Image === 'undefined' || typeof document === 'undefined') return false;
    if (typeof document.createElement !== 'function') return false;
    try {
        const c = document.createElement('canvas');
        return Boolean(c && typeof c.getContext === 'function' && typeof c.toDataURL === 'function');
    } catch {
        return false;
    }
}

function hydrateSessionSlotCache(): void {
    if (sessionCacheHydrated) return;
    sessionCacheHydrated = true;
    try {
        const storage = (globalThis as any).sessionStorage;
        if (!storage || typeof storage.getItem !== 'function') return;
        const raw = storage.getItem(SESSION_SLOT_CACHE_KEY);
        if (!raw) return;
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
        for (const [k, v] of Object.entries(parsed)) {
            if (typeof k === 'string' && typeof v === 'string' && v.includes('data:image/png')) {
                renderedSlotCache.set(k, v);
            }
        }
    } catch {
        // Ignore unavailable or corrupted sessionStorage
    }
}

function persistSessionSlotCache(): void {
    try {
        const storage = (globalThis as any).sessionStorage;
        if (!storage || typeof storage.setItem !== 'function') return;
        const entries = Array.from(renderedSlotCache.entries())
            .filter(([, v]) => typeof v === 'string' && v.includes('data:image/png'))
            .slice(-SESSION_SLOT_CACHE_LIMIT);
        storage.setItem(SESSION_SLOT_CACHE_KEY, JSON.stringify(Object.fromEntries(entries)));
    } catch {
        // Ignore quota / privacy mode errors
    }
}

function notifyStateChanged(): void {
    for (const fn of stateListeners) {
        try {
            fn();
        } catch {
            // Non-fatal
        }
    }
}

export function setOnCustomSetRegisteredHook(fn: (() => void) | null): void {
    onCustomSetRegisteredHook = fn;
}

export function onCursorStateChanged(listener: () => void): () => void {
    stateListeners.add(listener);
    return () => {
        stateListeners.delete(listener);
    };
}

export function hasCustomCursorSets(): boolean {
    for (const id of cursorRegistry.keys()) {
        if (id !== 'system') return true;
    }
    return false;
}

export function registerSceneSlotGroup(reg: SceneSlotGroupRegistration): () => void {
    const id = String(reg?.id ?? '').trim();
    if (!id) throw new Error('Scene slot group id must be a non-empty string');
    const cleanSlots: SceneSlotDefinition[] = Array.isArray(reg.slots)
        ? reg.slots
            .map((s) => ({
                slot: String(s?.slot ?? '').trim(),
                labelKey: String(s?.labelKey ?? s?.slot ?? '').trim(),
                faIcon: typeof s?.faIcon === 'string' && s.faIcon.trim() ? s.faIcon.trim() : 'fa-arrow-pointer',
                defaultSrc: typeof s?.defaultSrc === 'string' && s.defaultSrc.trim() ? s.defaultSrc.trim() : null
            }))
            .filter((s) => Boolean(s.slot))
        : [];
    sceneSlotGroups.set(id, {
        id,
        titleKey: String(reg.titleKey ?? id).trim() || id,
        slots: cleanSlots
    });
    notifyStateChanged();
    return () => {
        unregisterSceneSlotGroup(id);
    };
}

export function unregisterSceneSlotGroup(id: string): boolean {
    const cleanId = String(id ?? '').trim();
    if (!cleanId || !sceneSlotGroups.delete(cleanId)) return false;
    notifyStateChanged();
    return true;
}

export function listSceneSlotGroups(): SceneSlotGroupRegistration[] {
    return Array.from(sceneSlotGroups.values());
}

export function registerCursorSet(reg: CursorSetRegistration): CursorSetDefinition {
    const id = String(reg?.id ?? '').trim();
    if (!id) throw new Error('Cursor set id must be a non-empty string');
    if (id === 'system') throw new Error('Cannot overwrite built-in "system" cursor set');

    const cursors: Partial<Record<GlobalCursorSlot, CursorIconConfig | null>> = {};
    if (reg.cursors && typeof reg.cursors === 'object') {
        for (const slot of GLOBAL_CURSOR_SLOTS) {
            if (!(slot in reg.cursors)) continue;
            const val = reg.cursors[slot];
            if (val === null) cursors[slot] = null;
            else {
                const spec = normalizeCursorIconSpec(val);
                if (spec) cursors[slot] = spec;
            }
        }
    }

    const sceneCursors: Record<string, CursorIconConfig | null> = {};
    if (reg.sceneCursors && typeof reg.sceneCursors === 'object') {
        for (const [rawSlot, val] of Object.entries(reg.sceneCursors)) {
            const slot = rawSlot.trim();
            if (!slot) continue;
            if (val === null) sceneCursors[slot] = null;
            else {
                const spec = normalizeCursorIconSpec(val);
                if (spec) sceneCursors[slot] = spec;
            }
        }
    }

    const order = typeof reg.order === 'number' && Number.isFinite(reg.order) ? reg.order : registrySeq++;
    const preview =
        (typeof reg.preview === 'string' && reg.preview.trim()) ||
        cursors.default?.src ||
        Object.values(cursors).find((c) => Boolean(c?.src))?.src ||
        Object.values(sceneCursors).find((c) => Boolean(c?.src))?.src ||
        null;

    const def: CursorSetDefinition = {
        id,
        builtIn: BUILT_IN_ID_SET.has(id),
        name: String(reg.name ?? id).trim() || id,
        description: String(reg.description ?? '').trim(),
        order,
        preview,
        cursors,
        sceneCursors
    };

    cursorRegistry.set(id, def);
    renderedSlotCache.clear();

    // If user previously chose this set and it registered after ready, apply it automatically
    const storedTheme = getStoredCursorTheme();
    if (activeThemeId === id || (activeThemeId === 'system' && storedTheme === id)) {
        void applyGlobalCursorTheme(id);
    } else {
        notifyStateChanged();
    }

    try {
        onCustomSetRegisteredHook?.();
    } catch {
        // Non-fatal
    }
    return def;
}

export function unregisterCursorSet(id: string): boolean {
    const cleanId = String(id ?? '').trim();
    if (!cleanId || BUILT_IN_ID_SET.has(cleanId)) return false;
    if (!cursorRegistry.delete(cleanId)) return false;
    renderedSlotCache.clear();
    if (activeThemeId === cleanId) {
        void applyGlobalCursorTheme('system');
    } else {
        notifyStateChanged();
    }
    return true;
}

export function getCursorSet(id: string): CursorSetDefinition | null {
    return cursorRegistry.get(String(id ?? '').trim()) ?? null;
}

export function listCursorSets(): CursorSetDefinition[] {
    return Array.from(cursorRegistry.values()).sort((a, b) => a.order - b.order);
}

export function normalizeCursorThemeId(raw: unknown): CursorThemeId {
    if (typeof raw === 'string') {
        const trimmed = raw.trim();
        if (trimmed && cursorRegistry.has(trimmed)) return trimmed as CursorThemeId;
    }
    return 'system';
}

export function getActiveCursorThemeId(): CursorThemeId {
    return activeThemeId;
}

export function getCursorIconOverrides(): CursorIconOverridesMap {
    return { ...activeOverrides };
}

export function getActiveCursorScale(): number {
    return activeCursorScale;
}

export function setRuntimeCursorScale(scale: number): number {
    const normalized = normalizeCursorScale(scale);
    activeCursorScale = normalized;
    notifyStateChanged();
    return normalized;
}

export function setRuntimeCursorOverrides(overrides: CursorIconOverridesMap | null | undefined): void {
    activeOverrides = normalizeCursorOverridesMap(overrides ?? {});
    notifyStateChanged();
}

export function getStoredCursorTheme(): CursorThemeId {
    try {
        return normalizeCursorThemeId(game?.settings?.get?.(MODULE_ID, CURSOR_SETTINGS.THEME));
    } catch {
        return 'system';
    }
}

export async function setStoredCursorTheme(theme: CursorThemeId): Promise<void> {
    try {
        await game?.settings?.set?.(MODULE_ID, CURSOR_SETTINGS.THEME, normalizeCursorThemeId(theme));
    } catch {
        // Non-fatal in headless environments
    }
}

export function getStoredCursorOverrides(): CursorIconOverridesMap {
    try {
        return normalizeCursorOverridesMap(game?.settings?.get?.(MODULE_ID, CURSOR_SETTINGS.OVERRIDES));
    } catch {
        return {};
    }
}

export async function setStoredCursorOverrides(overrides: CursorIconOverridesMap): Promise<void> {
    try {
        await game?.settings?.set?.(MODULE_ID, CURSOR_SETTINGS.OVERRIDES, normalizeCursorOverridesMap(overrides));
    } catch {
        // Non-fatal in headless environments
    }
}

export function getStoredCursorScale(): number {
    try {
        return normalizeCursorScale(game?.settings?.get?.(MODULE_ID, CURSOR_SETTINGS.SCALE));
    } catch {
        return DEFAULT_CURSOR_SCALE;
    }
}

export async function setStoredCursorScale(scale: number): Promise<void> {
    try {
        await game?.settings?.set?.(MODULE_ID, CURSOR_SETTINGS.SCALE, normalizeCursorScale(scale));
    } catch {
        // Non-fatal in headless environments
    }
}

export function isCursorPickerSeen(): boolean {
    try {
        return Boolean(game?.settings?.get?.(MODULE_ID, CURSOR_SETTINGS.PICKER_SEEN));
    } catch {
        return true;
    }
}

export async function markCursorPickerSeen(): Promise<void> {
    try {
        await game?.settings?.set?.(MODULE_ID, CURSOR_SETTINGS.PICKER_SEEN, true);
    } catch {
        // Non-fatal
    }
}

function getExplicitSlotSpec(
    set: CursorSetDefinition | null,
    slot: GlobalCursorSlot,
    overrides: CursorIconOverridesMap
): CursorIconConfig | null | undefined {
    if (Object.prototype.hasOwnProperty.call(overrides, slot)) {
        const ov = overrides[slot];
        if (ov === null) return null;
        return normalizeCursorIconSpec(ov);
    }
    if (set && Object.prototype.hasOwnProperty.call(set.cursors, slot)) {
        const val = set.cursors[slot];
        if (val === null) return null;
        return val ?? undefined;
    }
    return undefined;
}

/**
 * Resolve the effective rendering spec for a global Foundry cursor slot,
 * applying per-icon overrides on top of the selected set and deriving
 * clickable (`glow`) and pressed states automatically.
 */
export function resolveEffectiveGlobalSlotSpec(
    themeId: CursorThemeId,
    slot: GlobalCursorSlot,
    overrides: CursorIconOverridesMap = activeOverrides
): CursorIconConfig | null {
    const set = cursorRegistry.get(normalizeCursorThemeId(themeId)) ?? null;
    const direct = getExplicitSlotSpec(set, slot, overrides);
    if (direct !== undefined) {
        if (!direct) return null;
        return {
            ...direct,
            hotspot: direct.hotspot ?? GLOBAL_SLOT_DEFAULT_HOTSPOTS[slot]
        };
    }

    if (slot === 'defaultDown') {
        const base = resolveEffectiveGlobalSlotSpec(themeId, 'default', overrides);
        return base ? { ...base, pressed: base.pressed ?? true } : null;
    }
    if (slot === 'pointer') {
        const base = resolveEffectiveGlobalSlotSpec(themeId, 'default', overrides);
        return base ? { ...base, glow: base.glow ?? true } : null;
    }
    if (slot === 'pointerDown') {
        const base =
            resolveEffectiveGlobalSlotSpec(themeId, 'pointer', overrides) ??
            resolveEffectiveGlobalSlotSpec(themeId, 'default', overrides);
        return base ? { ...base, glow: base.glow ?? true, pressed: base.pressed ?? true } : null;
    }
    if (slot === 'textDown') {
        const base = resolveEffectiveGlobalSlotSpec(themeId, 'text', overrides);
        return base ? { ...base, glow: base.glow ?? true } : null;
    }

    return null;
}

/** Resolve an effective custom scene cursor override, or `null` to keep the owner module default. */
export function resolveSceneSlotSpec(
    slot: string,
    themeId: CursorThemeId = activeThemeId,
    overrides: CursorIconOverridesMap = activeOverrides
): CursorIconConfig | null {
    const cleanSlot = String(slot ?? '').trim();
    if (!cleanSlot) return null;
    if (Object.prototype.hasOwnProperty.call(overrides, cleanSlot)) {
        const ov = overrides[cleanSlot];
        if (ov === null) return null;
        return normalizeCursorIconSpec(ov);
    }
    const set = cursorRegistry.get(normalizeCursorThemeId(themeId)) ?? null;
    const setSpec = set?.sceneCursors?.[cleanSlot];
    return setSpec ?? null;
}

function resolveScaledMetrics(
    slot: GlobalCursorSlot,
    spec: CursorIconConfig,
    scale: number
): { logicalSize: number; hiPx: number; ratio: number; hotspot: readonly [number, number] } {
    const dpr = getDevicePixelRatio();
    const maxLogicalForDpr = Math.max(16, Math.floor(MAX_PHYSICAL_CURSOR_PX / dpr));
    const maxLogical = Math.min(MAX_LOGICAL_CURSOR_SIZE, maxLogicalForDpr);
    const baseSize = Math.max(1, spec.size ?? DEFAULT_LOGICAL_CURSOR_SIZE);
    const logicalSize = Math.min(maxLogical, Math.max(16, Math.round(baseSize * scale)));
    const hiTarget = dpr > 1.05 ? Math.min(MAX_PHYSICAL_CURSOR_PX, Math.round(logicalSize * dpr)) : logicalSize;
    const hiPx = hiTarget > logicalSize + 2 ? hiTarget : logicalSize;
    const ratio = logicalSize / baseSize;
    const baseHs = spec.hotspot ?? GLOBAL_SLOT_DEFAULT_HOTSPOTS[slot];
    const hx = Math.min(logicalSize - 1, Math.max(0, Math.round(baseHs[0] * ratio)));
    const hy = Math.min(logicalSize - 1, Math.max(0, Math.round(baseHs[1] * ratio)));
    return { logicalSize, hiPx, ratio, hotspot: [hx, hy] };
}

function detectImageSetSyntax(): 'standard' | 'webkit' | 'none' {
    if (cachedImageSetSyntax !== null) return cachedImageSetSyntax;
    const cssGlobal = (globalThis as any).CSS;
    if (typeof cssGlobal?.supports === 'function') {
        try {
            if (
                cssGlobal.supports(
                    'cursor',
                    'image-set(url("data:image/png;base64,AA==") 1x, url("data:image/png;base64,AA==") 1.5x) 1 1, default'
                )
            ) {
                cachedImageSetSyntax = 'standard';
                return cachedImageSetSyntax;
            }
            if (
                cssGlobal.supports(
                    'cursor',
                    '-webkit-image-set(url("data:image/png;base64,AA==") 1x, url("data:image/png;base64,AA==") 1.5x) 1 1, default'
                )
            ) {
                cachedImageSetSyntax = 'webkit';
                return cachedImageSetSyntax;
            }
        } catch {
            // Fall through to plain url()
        }
    }
    cachedImageSetSyntax = 'none';
    return cachedImageSetSyntax;
}

function buildCursorCssValue(
    url1x: string,
    urlHi: string | null,
    hiScale: number | null,
    hotspot: readonly [number, number],
    fallback: string
): string {
    const [hx, hy] = hotspot;
    if (urlHi && hiScale && hiScale > 1.05) {
        const syntax = detectImageSetSyntax();
        if (syntax === 'standard') {
            return `image-set(url("${url1x}") 1x, url("${urlHi}") ${hiScale}x) ${hx} ${hy}, ${fallback}`;
        }
        if (syntax === 'webkit') {
            return `-webkit-image-set(url("${url1x}") 1x, url("${urlHi}") ${hiScale}x) ${hx} ${hy}, ${fallback}`;
        }
    }
    return `url("${url1x}") ${hx} ${hy}, ${fallback}`;
}

function renderAssetToDataUrl(
    img: HTMLImageElement,
    pxSize: number,
    spec: CursorIconConfig,
    basePad: number,
    logicalSize: number,
    hotspot: readonly [number, number]
): string | null {
    if (typeof document === 'undefined' || typeof document.createElement !== 'function') return null;
    const canvasEl = document.createElement('canvas');
    if (!canvasEl || typeof canvasEl.getContext !== 'function' || typeof canvasEl.toDataURL !== 'function') return null;

    const clampedPx = Math.min(MAX_PHYSICAL_CURSOR_PX, Math.max(16, Math.round(pxSize)));
    const drawScale = clampedPx / logicalSize;
    canvasEl.width = clampedPx;
    canvasEl.height = clampedPx;
    const ctx = canvasEl.getContext('2d');
    if (!ctx) return null;

    const sizeRatio = logicalSize / DEFAULT_LOGICAL_CURSOR_SIZE;
    const pad = Math.max(2, Math.round(basePad * sizeRatio));
    const [hx, hy] = hotspot;

    try {
        ctx.clearRect?.(0, 0, clampedPx, clampedPx);
        ctx.save();
        ctx.scale(drawScale, drawScale);

        const maxBox = logicalSize - pad * 2;
        const natW = Math.max(1, Number(img.naturalWidth) || maxBox);
        const natH = Math.max(1, Number(img.naturalHeight) || maxBox);
        const fit = Math.min(maxBox / natW, maxBox / natH);
        const drawW = natW * fit;
        const drawH = natH * fit;

        // Scale pressed state around the exact hotspot so the pointer tip never shifts on click
        if (spec.pressed) {
            ctx.translate(hx, hy);
            ctx.scale(0.95, 0.95);
            ctx.translate(-hx, -hy);
        }

        if (spec.glow) {
            // Double golden aura for unmistakable clickable affordance (no black shadow suppressing it)
            ctx.save();
            ctx.shadowColor = 'rgba(255, 175, 25, 1.0)';
            ctx.shadowBlur = 6.0 * sizeRatio;
            ctx.shadowOffsetX = 0;
            ctx.shadowOffsetY = 0;
            ctx.drawImage(img, pad, pad, drawW, drawH);
            ctx.restore();

            ctx.save();
            ctx.shadowColor = 'rgba(255, 238, 145, 0.95)';
            ctx.shadowBlur = 2.8 * sizeRatio;
            ctx.shadowOffsetX = 0;
            ctx.shadowOffsetY = 0;
            ctx.drawImage(img, pad, pad, drawW, drawH);
            ctx.restore();

            ctx.save();
            if ('filter' in ctx) {
                ctx.filter = 'brightness(1.22) saturate(1.25) contrast(1.06)';
            }
            ctx.drawImage(img, pad, pad, drawW, drawH);
            ctx.restore();

            // Subtle golden spark at the pointer tip for instant hover feedback without shifting hotspot
            if (typeof ctx.createRadialGradient === 'function') {
                const sparkX = hx + 1.5 * sizeRatio;
                const sparkY = hy + 1.5 * sizeRatio;
                const sparkR = 6.0 * sizeRatio;
                const grad = ctx.createRadialGradient(sparkX, sparkY, 0, sparkX, sparkY, sparkR);
                grad.addColorStop(0, 'rgba(255, 252, 220, 0.9)');
                grad.addColorStop(0.45, 'rgba(255, 195, 60, 0.45)');
                grad.addColorStop(1, 'rgba(255, 160, 0, 0)');
                ctx.save();
                ctx.fillStyle = grad;
                ctx.beginPath();
                ctx.arc(sparkX, sparkY, sparkR, 0, Math.PI * 2);
                ctx.fill();
                ctx.restore();
            }
        } else {
            ctx.save();
            if (spec.shadow !== false) {
                ctx.shadowColor = 'rgba(0, 0, 0, 0.85)';
                ctx.shadowBlur = 2.0 * sizeRatio;
                ctx.shadowOffsetX = 0;
                ctx.shadowOffsetY = 1.2 * sizeRatio;
            }
            ctx.drawImage(img, pad, pad, drawW, drawH);
            ctx.restore();
        }

        ctx.restore();
        const dataUrl = canvasEl.toDataURL('image/png');
        return typeof dataUrl === 'string' && dataUrl.startsWith('data:image/png') ? dataUrl : null;
    } catch {
        return null;
    }
}

function loadImage(src: string): Promise<HTMLImageElement | null> {
    const cached = imageCache.get(src);
    if (cached) return Promise.resolve(cached);
    const inflight = imagePending.get(src);
    if (inflight) return inflight;
    if (typeof Image === 'undefined') return Promise.resolve(null);

    const promise = new Promise<HTMLImageElement | null>((resolve) => {
        const img = new Image();
        img.decoding = 'async';
        img.onload = () => {
            imagePending.delete(src);
            if (img.naturalWidth > 0) {
                imageCache.set(src, img);
                resolve(img);
            } else {
                resolve(null);
            }
        };
        img.onerror = () => {
            imagePending.delete(src);
            resolve(null);
        };
        img.src = src;
        if (img.complete && img.naturalWidth > 0) {
            imagePending.delete(src);
            imageCache.set(src, img);
            resolve(img);
        }
    });
    imagePending.set(src, promise);
    return promise;
}

function buildRawSlotCss(slot: GlobalCursorSlot, spec: CursorIconConfig, cursorScale: number): string {
    const { hotspot: [hx, hy] } = resolveScaledMetrics(slot, spec, cursorScale);
    return `url("${spec.src}") ${hx} ${hy}, ${GLOBAL_SLOT_NATIVE_FALLBACK[slot]}`;
}

function buildSlotCacheKey(slot: GlobalCursorSlot, spec: CursorIconConfig, cursorScale: number): string {
    const { logicalSize, hiPx, hotspot } = resolveScaledMetrics(slot, spec, cursorScale);
    return `${slot}|${spec.src}|${hotspot[0]},${hotspot[1]}|${logicalSize}|${hiPx}|${spec.glow ? 1 : 0}|${spec.pressed ? 1 : 0}|${spec.shadow === false ? 0 : 1}`;
}

async function resolveCompositedSlotCss(
    slot: GlobalCursorSlot,
    spec: CursorIconConfig,
    cursorScale: number
): Promise<{ css: string; newlyCached: boolean }> {
    const key = buildSlotCacheKey(slot, spec, cursorScale);
    const cached = renderedSlotCache.get(key);
    if (cached) return { css: cached, newlyCached: false };

    const img = await loadImage(spec.src);
    if (!img) {
        return {
            css: canCompositeCursorsInDom()
                ? GLOBAL_SLOT_NATIVE_FALLBACK[slot]
                : buildRawSlotCss(slot, spec, cursorScale),
            newlyCached: false
        };
    }

    const basePad = 4;
    const { logicalSize, hiPx, hotspot } = resolveScaledMetrics(slot, spec, cursorScale);
    const fallback = GLOBAL_SLOT_NATIVE_FALLBACK[slot];
    const url1x = renderAssetToDataUrl(img, logicalSize, spec, basePad, logicalSize, hotspot);
    if (!url1x) {
        return {
            css: canCompositeCursorsInDom()
                ? fallback
                : buildRawSlotCss(slot, spec, cursorScale),
            newlyCached: false
        };
    }
    const syntax = hiPx > logicalSize ? detectImageSetSyntax() : 'none';
    const urlHi = syntax !== 'none' ? renderAssetToDataUrl(img, hiPx, spec, basePad, logicalSize, hotspot) : null;
    const hiScale = urlHi ? Number((hiPx / logicalSize).toFixed(3)) : null;
    const css = buildCursorCssValue(url1x, urlHi, hiScale, hotspot, fallback);
    renderedSlotCache.set(key, css);
    return { css, newlyCached: true };
}

function buildScaledSystemSlotCss(slot: GlobalCursorSlot, cursorScale: number): string {
    const px = Math.min(MAX_LOGICAL_CURSOR_SIZE, Math.max(16, Math.round(DEFAULT_SYSTEM_CURSOR_SIZE * cursorScale)));
    const ratio = px / DEFAULT_SYSTEM_CURSOR_SIZE;
    const pressed = slot === 'defaultDown' || slot === 'pointerDown';
    let body = '';
    let baseHs: readonly [number, number] = [2, 2];

    if (slot === 'default' || slot === 'defaultDown') {
        baseHs = [2, 2];
        const tx = pressed ? ' transform="translate(0.7 0.7)"' : '';
        body = `<path${tx} d="M2 2 L2 21.5 L6.7 17 L10.3 25 L13.1 23.7 L9.5 15.8 L16 15.8 Z" fill="#ffffff" stroke="#111111" stroke-width="1.5" stroke-linejoin="round"/>`;
    } else if (slot === 'pointer' || slot === 'pointerDown') {
        baseHs = [9, 2];
        const tx = pressed ? ' transform="translate(0.6 0.6)"' : '';
        body = `<path${tx} d="M9 2 C7.9 2 7 2.9 7 4 L7 15.2 L4.8 13.3 C3.9 12.5 2.5 12.6 1.8 13.6 C1.2 14.5 1.5 15.8 2.4 16.5 L8.6 22.8 C9.8 24 11.4 24.6 13.1 24.6 L16.2 24.6 C19.3 24.6 21.5 22.2 21.5 19 L21.5 11.8 C21.5 10.6 20.6 9.8 19.5 9.8 C18.8 9.8 18.2 10.1 17.8 10.6 C17.5 9.6 16.6 8.9 15.5 8.9 C14.8 8.9 14.1 9.2 13.7 9.7 C13.4 8.7 12.5 8 11.4 8 C11.2 8 11.1 8 11 8.1 L11 4 C11 2.9 10.1 2 9 2 Z" fill="#ffffff" stroke="#111111" stroke-width="1.5" stroke-linejoin="round"/>`;
    } else if (slot === 'grab') {
        baseHs = [14, 14];
        body = `<path d="M12.5 5 C11.5 5 10.7 5.8 10.7 6.8 L10.7 12.6 L10.7 4.2 C10.7 3.2 11.5 2.4 12.5 2.4 C13.5 2.4 14.3 3.2 14.3 4.2 L14.3 12 L14.3 3.4 C14.3 2.4 15.1 1.6 16.1 1.6 C17.1 1.6 17.9 2.4 17.9 3.4 L17.9 12.2 L17.9 5.5 C17.9 4.5 18.7 3.7 19.7 3.7 C20.7 3.7 21.5 4.5 21.5 5.5 L21.5 15.4 C21.5 20.2 18.6 23.6 14.3 23.6 C11.7 23.6 9.5 22.3 8 20.1 L4.3 14.7 C3.7 13.8 4 12.5 5 11.9 C5.9 11.4 7.1 11.7 7.7 12.6 L9.3 15 L9.3 7.3 C9.3 6.3 10.1 5.5 10.7 5.5" fill="#ffffff" stroke="#111111" stroke-width="1.45" stroke-linejoin="round" stroke-linecap="round"/>`;
    } else if (slot === 'grabDown') {
        baseHs = [14, 15];
        body = `<path d="M9.6 12.5 C9.6 10.8 11 9.6 12.6 9.6 C13.3 9.6 13.9 9.8 14.4 10.2 C14.8 9.6 15.5 9.2 16.4 9.2 C17.3 9.2 18.1 9.6 18.6 10.3 C19.1 9.8 19.8 9.6 20.6 9.6 C22 9.6 23.1 10.7 23.1 12.2 L23.1 17.2 C23.1 21.1 20.2 24 16.2 24 L13.4 24 C10.4 24 8 21.9 7.2 19.1 L6 15.3 C5.6 14.1 6.3 12.9 7.5 12.6 C8.4 12.4 9.2 12.7 9.6 13.3 Z" fill="#ffffff" stroke="#111111" stroke-width="1.45" stroke-linejoin="round"/>`;
    } else {
        baseHs = [16, 16];
        body = `<path d="M12 5 L20 5 M16 5 L16 27 M12 27 L20 27" fill="none" stroke="#ffffff" stroke-width="3.6" stroke-linecap="round"/><path d="M12 5 L20 5 M16 5 L16 27 M12 27 L20 27" fill="none" stroke="#111111" stroke-width="1.6" stroke-linecap="round"/>`;
    }

    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}" viewBox="0 0 32 32">${body}</svg>`;
    const hx = Math.min(px - 1, Math.max(0, Math.round(baseHs[0] * ratio)));
    const hy = Math.min(px - 1, Math.max(0, Math.round(baseHs[1] * ratio)));
    return `url("data:image/svg+xml,${encodeURIComponent(svg)}") ${hx} ${hy}, ${GLOBAL_SLOT_NATIVE_FALLBACK[slot]}`;
}

const CSS_CURSOR_KEYWORD_MAP: Readonly<Record<string, string>> = {
    default: 'var(--cursor-default, default)',
    pointer: 'var(--cursor-pointer, pointer)',
    grab: 'var(--cursor-grab, grab)',
    grabbing: 'var(--cursor-grab-down, grabbing)',
    text: 'var(--cursor-text, text)'
};

const PIXI_CURSOR_KEYS: ReadonlyArray<{ pixiKey: string; slot: GlobalCursorSlot; cssVar: string }> = [
    { pixiKey: 'default', slot: 'default', cssVar: 'var(--cursor-default, default)' },
    { pixiKey: 'default-down', slot: 'defaultDown', cssVar: 'var(--cursor-default-down, default)' },
    { pixiKey: 'pointer', slot: 'pointer', cssVar: 'var(--cursor-pointer, pointer)' },
    { pixiKey: 'pointer-down', slot: 'pointerDown', cssVar: 'var(--cursor-pointer-down, pointer)' },
    { pixiKey: 'grab', slot: 'grab', cssVar: 'var(--cursor-grab, grab)' },
    { pixiKey: 'grabbing', slot: 'grabDown', cssVar: 'var(--cursor-grab-down, grabbing)' },
    { pixiKey: 'text', slot: 'text', cssVar: 'var(--cursor-text, text)' },
    { pixiKey: 'text-down', slot: 'textDown', cssVar: 'var(--cursor-text-down, text)' }
];

const rewrittenSheetsCache = new WeakMap<object, number>();
const pixiCursorBackupMap = new WeakMap<object, Map<string, { existed: boolean; value: unknown }>>();
let lastAppliedSlotCss: Map<GlobalCursorSlot, string> | null = null;
let stylesheetObserver: { observe: (target: any, opts: any) => void } | null = null;
let headObserverAttached = false;
let bodyObserverAttached = false;
let windowLoadListenerAttached = false;
let stylesheetsRewrittenOnce = false;
let stylesheetRewriteTimer: ReturnType<typeof setTimeout> | null = null;

function shouldSkipCursorSelector(selector: string): boolean {
    if (!selector) return false;
    return selector.includes('ss-cursor-theme-active') || selector.includes('gv-wow-cursor');
}

function rewriteRuleList(rules: any, visited: WeakSet<object>): number {
    if (!rules || typeof rules.length !== 'number') return 0;
    let changed = 0;
    for (let i = 0; i < rules.length; i++) {
        const rule = rules[i];
        if (!rule) continue;
        // Follow @import rules (Foundry v14 loads module CSS via @import inside inline <style>)
        if (rule.styleSheet && typeof rule.styleSheet === 'object') {
            changed += rewriteSingleSheet(rule.styleSheet, visited);
        }
        if (rule.cssRules && typeof rule.cssRules.length === 'number') {
            changed += rewriteRuleList(rule.cssRules, visited);
            rewrittenSheetsCache.set(rule, rule.cssRules.length);
        }
        const style = rule.style;
        if (!style || typeof style.getPropertyValue !== 'function' || typeof style.setProperty !== 'function') {
            continue;
        }
        const rawCursor = String(style.getPropertyValue('cursor') ?? '').trim().toLowerCase();
        if (!rawCursor) continue;
        if (rawCursor.includes('var(') || rawCursor.includes('url(') || rawCursor.includes('image-set(')) {
            continue;
        }
        const mapped = CSS_CURSOR_KEYWORD_MAP[rawCursor];
        if (!mapped) continue;
        if (typeof rule.selectorText === 'string' && shouldSkipCursorSelector(rule.selectorText)) {
            continue;
        }
        try {
            const prio = typeof style.getPropertyPriority === 'function' ? style.getPropertyPriority('cursor') : '';
            style.setProperty('cursor', mapped, prio || '');
            changed += 1;
        } catch {
            // Read-only rule
        }
    }
    return changed;
}

function rewriteImportedSubSheets(rules: any, visited: WeakSet<object>): number {
    if (!rules || typeof rules.length !== 'number') return 0;
    let changed = 0;
    for (let i = 0; i < rules.length; i++) {
        const rule = rules[i];
        if (!rule) continue;
        if (rule.styleSheet && typeof rule.styleSheet === 'object') {
            changed += rewriteSingleSheet(rule.styleSheet, visited);
        }
        if (rule.cssRules && typeof rule.cssRules.length === 'number') {
            const prevGroupCount = rewrittenSheetsCache.get(rule);
            if (prevGroupCount !== rule.cssRules.length) {
                changed += rewriteRuleList(rule.cssRules, visited);
                rewrittenSheetsCache.set(rule, rule.cssRules.length);
            } else {
                changed += rewriteImportedSubSheets(rule.cssRules, visited);
            }
        }
    }
    return changed;
}

function rewriteSingleSheet(sheet: any, visited: WeakSet<object>): number {
    if (!sheet || typeof sheet !== 'object' || visited.has(sheet)) return 0;
    visited.add(sheet);
    let rules: any;
    try {
        rules = sheet.cssRules;
    } catch {
        // Cross-origin stylesheet (e.g. Google Fonts)
        return 0;
    }
    if (!rules || typeof rules.length !== 'number') return 0;

    // Even when top-level rule count matches, still inspect @import sub-sheets in case they finished loading
    const prevCount = rewrittenSheetsCache.get(sheet);
    let changed = 0;
    if (prevCount === rules.length) {
        return rewriteImportedSubSheets(rules, visited);
    }

    changed += rewriteRuleList(rules, visited);
    rewrittenSheetsCache.set(sheet, rules.length);
    return changed;
}

/**
 * Rewrite literal `cursor: default|pointer|grab|grabbing|text` declarations across
 * loaded stylesheets (including Foundry v14 `@import` and `@layer` rules) to route
 * through `--cursor-*` variables without touching resize/not-allowed/none/crosshair.
 */
export function rewriteCursorStylesheets(): number {
    if (typeof document === 'undefined') return 0;
    const visited = new WeakSet<object>();
    let changed = 0;
    const sheets = document.styleSheets;
    if (sheets && typeof sheets.length === 'number') {
        for (let i = 0; i < sheets.length; i++) {
            changed += rewriteSingleSheet(sheets[i], visited);
        }
    }
    const adopted = document.adoptedStyleSheets;
    if (adopted && typeof adopted.length === 'number') {
        for (let i = 0; i < adopted.length; i++) {
            changed += rewriteSingleSheet(adopted[i], visited);
        }
    }
    return changed;
}

function scheduleStylesheetRewrite(): void {
    if (stylesheetRewriteTimer !== null) return;
    stylesheetRewriteTimer = setTimeout(() => {
        stylesheetRewriteTimer = null;
        rewriteCursorStylesheets();
    }, 60);
}

function ensureStylesheetObserver(): void {
    if (typeof document === 'undefined' || typeof (globalThis as any).MutationObserver !== 'function') {
        return;
    }
    try {
        if (!stylesheetObserver) {
            const ObserverCtor = (globalThis as any).MutationObserver;
            stylesheetObserver = new ObserverCtor((mutations: any[]) => {
                let needRewrite = false;
                for (const m of mutations) {
                    for (const node of m.addedNodes ?? []) {
                        const tag = String(node?.tagName ?? '').toUpperCase();
                        if (tag === 'STYLE') {
                            needRewrite = true;
                        } else if (tag === 'LINK' && String(node?.rel ?? '').toLowerCase() === 'stylesheet') {
                            needRewrite = true;
                            node.addEventListener?.('load', () => scheduleStylesheetRewrite(), { once: true });
                        }
                    }
                }
                if (needRewrite) scheduleStylesheetRewrite();
            });
        }
        if (!headObserverAttached && document.head) {
            stylesheetObserver!.observe(document.head, { childList: true });
            headObserverAttached = true;
        }
        if (!bodyObserverAttached && document.body) {
            stylesheetObserver!.observe(document.body, { childList: true });
            bodyObserverAttached = true;
        }
        if (!windowLoadListenerAttached && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
            windowLoadListenerAttached = true;
            window.addEventListener('load', () => scheduleStylesheetRewrite(), { once: true });
        }
    } catch {
        // Non-fatal
    }
}

const SPECIALIZED_CANVAS_CURSORS = new Set([
    'none',
    'crosshair',
    'not-allowed',
    'wait',
    'progress',
    'help',
    'cell',
    'copy',
    'alias',
    'move',
    'zoom-in',
    'zoom-out'
]);

function isSpecializedCanvasCursor(raw: string): boolean {
    const val = raw.trim().toLowerCase();
    if (!val) return false;
    return SPECIALIZED_CANVAS_CURSORS.has(val) || val.endsWith('-resize');
}

function forceReapplyPixiCursor(events: any, mode: string): void {
    if (typeof events.setCursor !== 'function') return;
    try {
        // Foundry v14's overridden EventSystem.setCursor short-circuits when
        // `this.currentCursor === mode`, so clear currentCursor first to force
        // an actual DOM update when the mapped cursor style changed.
        events.currentCursor = null;
        events.setCursor(mode);
    } catch {
        // Non-fatal
    }
}

/**
 * Sync PIXI's `canvas.app.renderer.events.cursorStyles` so canvas hover interactions
 * (tokens, walls, doors, controls) route through Foundry's reactive `--cursor-*` CSS
 * variables without overriding explicit specialized canvas cursors (blood/snow brush
 * `none`, tile slicer `crosshair`, resize handles) or active `var(--cursor-*)` writes.
 */
export function syncPixiCursorStyles(): void {
    const events = (globalThis as any).canvas?.app?.renderer?.events;
    const styles = events?.cursorStyles;
    if (!styles || typeof styles !== 'object') return;

    let originals = pixiCursorBackupMap.get(styles);
    if (!originals) {
        originals = new Map();
        for (const { pixiKey } of PIXI_CURSOR_KEYS) {
            const existed = Object.prototype.hasOwnProperty.call(styles, pixiKey);
            originals.set(pixiKey, { existed, value: existed ? styles[pixiKey] : undefined });
        }
        pixiCursorBackupMap.set(styles, originals);
    }

    const view = (globalThis as any).canvas?.app?.view ?? events.domElement;
    const viewCursor = String(view?.style?.cursor ?? '').trim();
    const viewCursorLower = viewCursor.toLowerCase();
    const keepSpecializedCursor = isSpecializedCanvasCursor(viewCursorLower);
    const currentMode = typeof events.currentCursor === 'string' ? events.currentCursor : '';

    if (!lastAppliedSlotCss) {
        for (const { pixiKey } of PIXI_CURSOR_KEYS) {
            const orig = originals.get(pixiKey);
            if (!orig) continue;
            if (orig.existed) styles[pixiKey] = orig.value;
            else delete styles[pixiKey];
        }
        if (!keepSpecializedCursor && currentMode && originals.has(currentMode)) {
            const orig = originals.get(currentMode);
            const origStr = typeof orig?.value === 'string' ? orig.value.trim() : '';
            const isReactiveVar = origStr.toLowerCase().includes('var(--cursor-');
            const viewIsReactiveVar = viewCursorLower.includes('var(--cursor-');
            if ((origStr && !isReactiveVar && viewCursor !== origStr) || (!viewIsReactiveVar && viewCursorLower.includes('url('))) {
                forceReapplyPixiCursor(events, currentMode);
            }
        }
        return;
    }

    for (const { pixiKey, cssVar } of PIXI_CURSOR_KEYS) {
        const existing = typeof styles[pixiKey] === 'string' ? styles[pixiKey].trim().toLowerCase() : '';
        if (!existing.includes('var(--cursor-')) {
            styles[pixiKey] = cssVar;
        }
    }
    if (
        !keepSpecializedCursor &&
        !viewCursorLower.includes('var(--cursor-') &&
        currentMode &&
        PIXI_CURSOR_KEYS.some((k) => k.pixiKey === currentMode)
    ) {
        forceReapplyPixiCursor(events, currentMode);
    }
}

function getTargetRoot(): HTMLElement | null {
    if (typeof document === 'undefined') return null;
    return document.documentElement ?? document.body ?? null;
}

function clearRootCursorTheme(root: HTMLElement): void {
    root.classList?.remove?.(GLOBAL_CURSOR_THEME_CLASS);
    for (const varName of FOUNDRY_CURSOR_CSS_VARS) {
        root.style?.removeProperty?.(varName);
    }
    try {
        (globalThis as any).game?.configureCursors?.();
    } catch {
        // Non-fatal
    }
}

/**
 * Apply a global Foundry VTT cursor theme, optional per-icon overrides, and scale immediately.
 * Updates all 8 native Foundry `--cursor-*` CSS variables (also driving PIXI canvas cursorStyles).
 */
export async function applyGlobalCursorTheme(
    rawThemeId: CursorThemeId | string,
    overridesOverride?: CursorIconOverridesMap,
    scaleOverride?: number
): Promise<void> {
    const prevThemeId = activeThemeId;
    const prevOverrides = activeOverrides;
    const themeId = normalizeCursorThemeId(rawThemeId);
    const overrides = overridesOverride ? normalizeCursorOverridesMap(overridesOverride) : activeOverrides;
    if (overridesOverride) activeOverrides = overrides;
    const cursorScale = typeof scaleOverride === 'number' ? normalizeCursorScale(scaleOverride) : activeCursorScale;
    if (typeof scaleOverride === 'number') activeCursorScale = cursorScale;
    activeThemeId = themeId;
    const seq = ++applySeq;
    const sameOverrides = overrides === prevOverrides
        || JSON.stringify(overrides) === JSON.stringify(prevOverrides);
    const isScaleOnlyUpdate = stylesheetsRewrittenOnce && themeId === prevThemeId && sameOverrides;

    notifyStateChanged();

    const root = getTargetRoot();
    if (!root) return;

    const specs = new Map<GlobalCursorSlot, CursorIconConfig | null>();
    let anyCustom = false;
    for (const slot of GLOBAL_CURSOR_SLOTS) {
        const spec = resolveEffectiveGlobalSlotSpec(themeId, slot, overrides);
        specs.set(slot, spec);
        if (spec) anyCustom = true;
    }

    const isScaledSystem = themeId === 'system' && Math.abs(cursorScale - DEFAULT_CURSOR_SCALE) > 1e-6;

    if (!anyCustom && !isScaledSystem) {
        lastAppliedSlotCss = null;
        clearRootCursorTheme(root);
        syncPixiCursorStyles();
        return;
    }

    ensureStylesheetObserver();
    if (!isScaleOnlyUpdate) {
        rewriteCursorStylesheets();
        stylesheetsRewrittenOnce = true;
    }
    hydrateSessionSlotCache();

    const canComposite = canCompositeCursorsInDom();
    const immediateMap = new Map<GlobalCursorSlot, string>();
    root.classList?.add?.(GLOBAL_CURSOR_THEME_CLASS);
    for (const slot of GLOBAL_CURSOR_SLOTS) {
        const varName = GLOBAL_SLOT_TO_CSS_VAR[slot];
        const spec = specs.get(slot);
        let cssVal: string;
        if (!spec) {
            cssVal = isScaledSystem ? buildScaledSystemSlotCss(slot, cursorScale) : GLOBAL_SLOT_NATIVE_FALLBACK[slot];
        } else {
            const cached = renderedSlotCache.get(buildSlotCacheKey(slot, spec, cursorScale));
            // Never apply raw full-resolution asset URLs (e.g. 128x128px) in the browser before
            // canvas downscaling completes, or Chromium displays a giant cursor on F5 reload.
            cssVal = cached ?? (canComposite ? GLOBAL_SLOT_NATIVE_FALLBACK[slot] : buildRawSlotCss(slot, spec, cursorScale));
        }
        const appliedVal = materializeCursorCss(cssVal);
        immediateMap.set(slot, appliedVal);
        root.style?.setProperty?.(varName, appliedVal);
    }
    lastAppliedSlotCss = immediateMap;
    syncPixiCursorStyles();

    let anyNewlyCached = false;
    const entries = await Promise.all(
        GLOBAL_CURSOR_SLOTS.map(async (slot) => {
            const spec = specs.get(slot);
            if (!spec) {
                return [
                    slot,
                    isScaledSystem ? buildScaledSystemSlotCss(slot, cursorScale) : GLOBAL_SLOT_NATIVE_FALLBACK[slot]
                ] as const;
            }
            const res = await resolveCompositedSlotCss(slot, spec, cursorScale);
            if (res.newlyCached) anyNewlyCached = true;
            return [slot, res.css] as const;
        })
    );

    if (anyNewlyCached) persistSessionSlotCache();

    if (seq !== applySeq || activeThemeId !== themeId) return;
    const currentRoot = getTargetRoot();
    if (!currentRoot) return;
    const finalMap = new Map<GlobalCursorSlot, string>();
    currentRoot.classList?.add?.(GLOBAL_CURSOR_THEME_CLASS);
    for (const [slot, val] of entries) {
        const appliedVal = materializeCursorCss(val);
        finalMap.set(slot, appliedVal);
        currentRoot.style?.setProperty?.(GLOBAL_SLOT_TO_CSS_VAR[slot], appliedVal);
    }
    lastAppliedSlotCss = finalMap;
    syncPixiCursorStyles();
}

/** Preload all registered cursor theme assets in the background so switching is instant. */
export function preloadGlobalCursorThemes(): void {
    if (typeof Image === 'undefined') return;
    for (const set of listCursorSets()) {
        for (const spec of Object.values(set.cursors)) {
            if (spec?.src) void loadImage(spec.src);
        }
        for (const spec of Object.values(set.sceneCursors)) {
            if (spec?.src) void loadImage(spec.src);
        }
    }
}

/** @internal Test helper to reset registry, groups, overrides, scale, and caches. */
export function _resetCursorThemeForTests(): void {
    applySeq += 1;
    activeThemeId = 'system';
    activeOverrides = {};
    activeCursorScale = DEFAULT_CURSOR_SCALE;
    cursorRegistry = buildBuiltInDefinitions();
    sceneSlotGroups = new Map();
    registrySeq = 100;
    onCustomSetRegisteredHook = null;
    imageCache.clear();
    imagePending.clear();
    renderedSlotCache.clear();
    revokeAllCursorBlobUrls();
    cachedImageSetSyntax = null;
    lastAppliedSlotCss = null;
    stylesheetsRewrittenOnce = false;
    syncPixiCursorStyles();
    notifyStateChanged();
    const root = getTargetRoot();
    if (root) clearRootCursorTheme(root);
}
