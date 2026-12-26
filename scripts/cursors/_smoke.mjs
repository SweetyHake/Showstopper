import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dir, '..', '..');

class FakeClassList {
    set = new Set();
    add(c) { this.set.add(c); }
    remove(c) { this.set.delete(c); }
    contains(c) { return this.set.has(c); }
    toggle(c, force) {
        const next = force === undefined ? !this.set.has(c) : Boolean(force);
        if (next) this.set.add(c);
        else this.set.delete(c);
        return next;
    }
}

class FakeStyle {
    map = new Map();
    setProperty(k, v) { this.map.set(k, v); }
    removeProperty(k) { this.map.delete(k); }
    getPropertyValue(k) { return this.map.get(k) ?? ''; }
}

class FakeEl {
    constructor(tag) {
        this.tagName = String(tag).toUpperCase();
        this.className = '';
        this.innerHTML = '';
        this.textContent = '';
        this.value = '';
        this.type = '';
        this.disabled = false;
        this.open = false;
        this.classList = new FakeClassList();
        this.style = new FakeStyle();
        this.dataset = {};
        this.attributes = new Map();
        this.children = [];
        this.listeners = new Map();
    }
    setAttribute(k, v) {
        this.attributes.set(k, v);
        if (k === 'class') {
            this.className = v;
            for (const part of String(v).split(/\s+/).filter(Boolean)) this.classList.add(part);
        }
        if (k === 'value') this.value = v;
        if (k === 'disabled') this.disabled = true;
    }
    removeAttribute(k) {
        this.attributes.delete(k);
        if (k === 'disabled') this.disabled = false;
    }
    getAttribute(k) { return this.attributes.get(k) ?? null; }
    appendChild(child) {
        this.children.push(child);
        return child;
    }
    addEventListener(ev, fn) {
        const list = this.listeners.get(ev) ?? [];
        list.push(fn);
        this.listeners.set(ev, list);
    }
    async click() {
        for (const fn of this.listeners.get('click') ?? []) await fn({});
    }
    querySelectorAll(sel) {
        const out = [];
        const cls = sel.startsWith('.') ? sel.slice(1) : null;
        const walk = (n) => {
            for (const c of n.children) {
                if (cls && (c.classList.contains(cls) || String(c.className).split(/\s+/).includes(cls))) {
                    out.push(c);
                }
                walk(c);
            }
        };
        walk(this);
        return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
}

const docEl = new FakeEl('html');
const body = new FakeEl('body');
globalThis.document = {
    documentElement: docEl,
    body,
    createElement: (tag) => new FakeEl(tag)
};
const store = new Map([
    ['showstopper.cursorTheme', 'system'],
    ['showstopper.cursorOverrides', {}],
    ['showstopper.cursorScale', 1],
    ['showstopper.cursorPickerSeen', false]
]);
globalThis.game = {
    settings: {
        settings: new Map(),
        get: (mod, key) => store.get(`${mod}.${key}`),
        set: async (mod, key, val) => { store.set(`${mod}.${key}`, val); }
    },
    i18n: { has: () => true, localize: (k) => k }
};

let renderCount = 0;
globalThis.foundry = {
    applications: {
        api: {
            ApplicationV2: class FakeAppV2 {
                element = {};
                async render() { renderCount += 1; return this; }
                async close() { return this; }
            }
        }
    }
};

const hooksMap = new Map();
globalThis.Hooks = {
    on: (name, fn) => {
        const list = hooksMap.get(name) ?? [];
        list.push(fn);
        hooksMap.set(name, list);
    },
    once: (name, fn) => {
        const list = hooksMap.get(name) ?? [];
        const wrap = (...args) => fn(...args);
        list.push(wrap);
        hooksMap.set(name, list);
    },
    callAll: (name, ...args) => {
        for (const fn of hooksMap.get(name) ?? []) fn(...args);
    }
};

const themeMod = await import('./cursor-theme.mjs');
const pickerMod = await import('./cursor-picker-app.mjs');
const indexMod = await import('./index.mjs');
globalThis.showstopper = { cursors: indexMod.cursorsAPI };

// 1. Free-only baseline: only 'system' exists, picker MUST NOT auto-open or mark seen
assert.deepEqual(themeMod.CURSOR_THEME_IDS, ['system']);
assert.deepEqual(themeMod.listCursorSets().map((s) => s.id), ['system']);
assert.equal(themeMod.hasCustomCursorSets(), false);

pickerMod.maybeShowFirstRunCursorPicker();
await new Promise((r) => setTimeout(r, 700));
assert.equal(renderCount, 0, 'Free-only must not show cursor picker on first run');
assert.equal(store.get('showstopper.cursorPickerSeen'), false, 'Free-only must not mark picker as seen');

// 2. Load Showstopper Plus gauntlet cursor set registration
const plusMod = await import('../../plus/scripts/cursors/gauntlet-set.mjs');
plusMod.registerPlusCursors();

assert.deepEqual(themeMod.listCursorSets().map((s) => s.id), ['system', 'gauntlet']);
assert.equal(themeMod.hasCustomCursorSets(), true);
for (const file of ['gauntlet-default.webp', 'gauntlet-grab.webp', 'gauntlet-grabbing.webp', 'quill-text.webp']) {
    assert.equal(existsSync(path.join(rootDir, 'plus', 'assets', 'cursors', file)), true, `Missing ${file}`);
}

// 3. First-run prompt triggers once when at least 1 custom cursor exists
pickerMod.maybeShowFirstRunCursorPicker();
await new Promise((r) => setTimeout(r, 700));
assert.equal(renderCount, 1, 'Picker must auto-open once after a custom cursor is registered');

// Close without saving -> marks cursorPickerSeen=true so it never pops up again
const openWin = indexMod.cursorsAPI.openPicker();
await openWin.close();
assert.equal(store.get('showstopper.cursorPickerSeen'), true);
const prevRenders = renderCount;
pickerMod.maybeShowFirstRunCursorPicker();
await new Promise((r) => setTimeout(r, 700));
assert.equal(renderCount, prevRenders, 'Picker must not re-open after being seen');

// 4. Gauntlet unified hotspot [6,5] and clickable glow
const ptrSpec = themeMod.resolveEffectiveGlobalSlotSpec('gauntlet', 'pointer');
const ptrDownSpec = themeMod.resolveEffectiveGlobalSlotSpec('gauntlet', 'pointerDown');
assert.equal(ptrSpec?.glow, true, 'pointer must glow for clickable affordance');
assert.equal(ptrDownSpec?.glow, true, 'pointerDown must glow for clickable affordance');
assert.equal(ptrDownSpec?.pressed, true, 'pointerDown must be pressed');

await themeMod.applyGlobalCursorTheme('gauntlet', undefined, 1);
assert.equal(docEl.classList.contains(themeMod.GLOBAL_CURSOR_THEME_CLASS), true);
for (const v of ['--cursor-default', '--cursor-default-down', '--cursor-pointer', '--cursor-pointer-down', '--cursor-grab', '--cursor-grab-down']) {
    assert.ok(docEl.style.getPropertyValue(v).includes(' 6 5,'), `${v} must anchor at 6 5`);
}

// 5. Scaled system cursor via SVG (50%..150% symmetric)
assert.equal(themeMod.MIN_CURSOR_SCALE, 0.5);
assert.equal(themeMod.MAX_CURSOR_SCALE, 1.5);
await themeMod.applyGlobalCursorTheme('system', undefined, 1.25);
for (const v of themeMod.FOUNDRY_CURSOR_CSS_VARS) {
    const val = docEl.style.getPropertyValue(v);
    assert.ok(val.includes('data:image/svg+xml'));
    assert.ok(decodeURIComponent(val).includes('width="40"'));
}
await themeMod.applyGlobalCursorTheme('system', undefined, 0.5);
assert.ok(decodeURIComponent(docEl.style.getPropertyValue('--cursor-default')).includes('width="16"'));
await themeMod.applyGlobalCursorTheme('system', undefined, 1);
assert.equal(docEl.classList.contains(themeMod.GLOBAL_CURSOR_THEME_CLASS), false);

// 6. External scene slot groups + picker UI contract (no Cancel, no ticks, icon-only reset all, centered 100%)
const unsub = indexMod.cursorsAPI.registerSceneSlotGroup({
    id: 'gridventory-scene',
    titleKey: 'GRIDVENTORY.SceneCursors.GroupTitle',
    slots: [{ slot: 'pickup', labelKey: 'GRIDVENTORY.SceneCursors.SlotPickup', defaultSrc: 'modules/gridventory/assets/cursors/gauntlet-grab.webp' }]
});
const win = new pickerMod.ShowstopperCursorPickerWindow({ firstRun: false });
const root = win.buildBodyElement();
const footer = root.querySelector('.ss-cursor-picker-footer');
assert.equal(footer.children.length, 1);
assert.ok(footer.children[0].className.includes('ss-cursor-picker-apply'));
assert.equal(root.querySelector('.ss-cursor-picker-cancel'), null);
assert.equal(root.querySelector('.ss-cursor-size-ticks'), null);
const slider = root.querySelector('.ss-cursor-size-slider');
assert.equal(slider.getAttribute('min'), '50');
assert.equal(slider.getAttribute('max'), '150');
assert.equal(slider.style.getPropertyValue('--ss-slider-pct'), '50%');
const customizeHtml = root.querySelector('.ss-cursor-customize').innerHTML;
const resetAllMatch = customizeHtml.match(/<button[^>]*ss-cursor-reset-all[^>]*>[\s\S]*?<\/button>/);
assert.ok(resetAllMatch, 'Reset all button must be rendered');
assert.ok(!resetAllMatch[0].includes('<span'), 'Reset all button must be icon-only');
assert.ok(customizeHtml.includes('GRIDVENTORY.SceneCursors.GroupTitle'));
unsub();
await win.close();

// 7. Localization parity & no forbidden punctuation
const ru = JSON.parse(readFileSync(path.join(rootDir, 'lang', 'ru.json'), 'utf8'));
const en = JSON.parse(readFileSync(path.join(rootDir, 'lang', 'en.json'), 'utf8'));
const ruKeys = Object.keys(ru.showstopper.Cursors).sort();
const enKeys = Object.keys(en.showstopper.Cursors).sort();
assert.deepEqual(ruKeys, enKeys);
for (const k of ruKeys) {
    assert.ok(!/[—–:()]/.test(String(ru.showstopper.Cursors[k])), `Forbidden punctuation in ru.${k}`);
    assert.ok(!/[—–:()]/.test(String(en.showstopper.Cursors[k])), `Forbidden punctuation in en.${k}`);
}

// 8. CSSOM rewriter & PIXI cursorStyles sync
const makeRule = (selectorText, cursor, prio = '') => ({
    selectorText,
    style: {
        _cursor: cursor,
        _prio: prio,
        getPropertyValue(prop) { return prop === 'cursor' ? this._cursor : ''; },
        getPropertyPriority(prop) { return prop === 'cursor' ? this._prio : ''; },
        setProperty(prop, val, nextPrio = '') {
            if (prop === 'cursor') { this._cursor = val; this._prio = nextPrio; }
        }
    }
});
const importedRules = [
    makeRule('.item-row', 'pointer', 'important'),
    makeRule('.drag-card', 'grab'),
    makeRule('.drag-card:active', 'grabbing'),
    makeRule('.note-field', 'text'),
    makeRule('.plain-bg', 'default'),
    makeRule('.disabled', 'not-allowed'),
    makeRule('.resizer', 'ew-resize'),
    makeRule('.aim', 'crosshair'),
    makeRule('.hidden', 'none'),
    makeRule('.already-var', 'var(--cursor-pointer)'),
    makeRule('html.ss-cursor-theme-active .skip', 'pointer')
];
const fakeSheet = {
    cssRules: [
        { styleSheet: { cssRules: [{ cssRules: importedRules }] } }
    ]
};
globalThis.document.styleSheets = [fakeSheet];
const rewritten = themeMod.rewriteCursorStylesheets();
assert.equal(rewritten, 5);
assert.equal(importedRules[0].style._cursor, 'var(--cursor-pointer, pointer)');
assert.equal(importedRules[0].style._prio, 'important');
assert.equal(importedRules[1].style._cursor, 'var(--cursor-grab, grab)');
assert.equal(importedRules[2].style._cursor, 'var(--cursor-grab-down, grabbing)');
assert.equal(importedRules[3].style._cursor, 'var(--cursor-text, text)');
assert.equal(importedRules[4].style._cursor, 'var(--cursor-default, default)');
assert.equal(importedRules[5].style._cursor, 'not-allowed');
assert.equal(importedRules[6].style._cursor, 'ew-resize');
assert.equal(importedRules[7].style._cursor, 'crosshair');
assert.equal(importedRules[8].style._cursor, 'none');
assert.equal(importedRules[9].style._cursor, 'var(--cursor-pointer)');
assert.equal(importedRules[10].style._cursor, 'pointer');

// 8. PIXI cursorStyles sync: raw PIXI (non-var) AND Foundry v14 (reactive var + short-circuit setCursor)
const pixiStyles = { default: 'default', pointer: 'pointer', grab: 'grab', grabbing: 'grabbing', text: 'text' };
let setCursorCalls = [];
const fakeView = { style: { cursor: 'pointer' } };
const fakeEvents = {
    domElement: fakeView,
    cursorStyles: pixiStyles,
    currentCursor: 'pointer',
    setCursor(mode) {
        if (this.currentCursor === mode) return;
        this.currentCursor = mode;
        setCursorCalls.push(mode);
        const mapped = this.cursorStyles[mode];
        if (typeof mapped === 'string') this.domElement.style.cursor = mapped;
    }
};
globalThis.canvas = { app: { view: fakeView, renderer: { events: fakeEvents } } };
let configureCursorsCalls = 0;
globalThis.game.configureCursors = () => { configureCursorsCalls += 1; };

await themeMod.applyGlobalCursorTheme('gauntlet', undefined, 1);
assert.equal(pixiStyles.default, 'var(--cursor-default, default)');
assert.equal(pixiStyles['default-down'], 'var(--cursor-default-down, default)');
assert.equal(pixiStyles.pointer, 'var(--cursor-pointer, pointer)');
assert.equal(pixiStyles['pointer-down'], 'var(--cursor-pointer-down, pointer)');
assert.equal(pixiStyles.grab, 'var(--cursor-grab, grab)');
assert.equal(pixiStyles.grabbing, 'var(--cursor-grab-down, grabbing)');
assert.equal(pixiStyles.text, 'var(--cursor-text, text)');
assert.equal(pixiStyles['text-down'], 'var(--cursor-text-down, text)');
assert.equal(fakeView.style.cursor, 'var(--cursor-pointer, pointer)', 'Must bypass Foundry setCursor short-circuit and update #board');
assert.deepEqual(setCursorCalls, ['pointer']);

// Dynamic Item / Interactive Tile active var(--cursor-pointer, pointer) must not be stomped during background re-sync
setCursorCalls = [];
fakeEvents.currentCursor = 'default';
fakeView.style.cursor = 'var(--cursor-pointer, pointer)';
await themeMod.applyGlobalCursorTheme('gauntlet', undefined, 1.25);
assert.equal(fakeView.style.cursor, 'var(--cursor-pointer, pointer)', 'Background re-sync must not clobber active var(--cursor-pointer)');
assert.deepEqual(setCursorCalls, []);

// Return to system (100%): restores raw PIXI originals AND invokes game.configureCursors()
setCursorCalls = [];
configureCursorsCalls = 0;
fakeEvents.currentCursor = 'pointer';
fakeView.style.cursor = 'var(--cursor-pointer, pointer)';
await themeMod.applyGlobalCursorTheme('system', undefined, 1);
assert.equal(pixiStyles.default, 'default');
assert.equal(pixiStyles.pointer, 'pointer');
assert.equal(pixiStyles.grab, 'grab');
assert.equal(pixiStyles.grabbing, 'grabbing');
assert.equal(pixiStyles.text, 'text');
assert.equal('default-down' in pixiStyles, false, 'Must delete added down keys not present in originals');
assert.equal(fakeView.style.cursor, 'pointer', 'Must restore raw PIXI board cursor on return to system');
assert.equal(configureCursorsCalls, 1, 'Must call game.configureCursors() to restore Foundry native CONFIG.cursors');

// Foundry v14 reactive cursorStyles (already var(--cursor-*)): preserved intact without redundant setCursor calls
const v14Styles = {
    default: 'var(--cursor-default)',
    'default-down': 'var(--cursor-default-down)',
    pointer: 'var(--cursor-pointer)',
    'pointer-down': 'var(--cursor-pointer-down)',
    grab: 'var(--cursor-grab)',
    grabbing: 'var(--cursor-grab-down)',
    text: 'var(--cursor-text)',
    'text-down': 'var(--cursor-text-down)'
};
const v14View = { style: { cursor: 'var(--cursor-default)' } };
let v14Calls = 0;
globalThis.canvas = {
    app: {
        view: v14View,
        renderer: {
            events: {
                domElement: v14View,
                cursorStyles: v14Styles,
                currentCursor: 'default',
                setCursor(mode) {
                    if (this.currentCursor === mode) return;
                    this.currentCursor = mode;
                    v14Calls += 1;
                    this.domElement.style.cursor = this.cursorStyles[mode];
                }
            }
        }
    }
};
await themeMod.applyGlobalCursorTheme('gauntlet', undefined, 1);
assert.equal(v14Styles.default, 'var(--cursor-default)');
assert.equal(v14View.style.cursor, 'var(--cursor-default)');
assert.equal(v14Calls, 0);
await themeMod.applyGlobalCursorTheme('system', undefined, 1);
assert.equal(v14Styles.default, 'var(--cursor-default)');
assert.equal(v14View.style.cursor, 'var(--cursor-default)');

// 9. Specialized canvas cursors (crosshair, ew-resize, none, not-allowed) must never be stomped by PIXI sync
globalThis.canvas = { app: { view: fakeView, renderer: { events: fakeEvents } } };
for (const specialized of ['none', 'crosshair', 'ew-resize', 'not-allowed']) {
    setCursorCalls = [];
    fakeEvents.currentCursor = 'pointer';
    fakeView.style.cursor = specialized;
    await themeMod.applyGlobalCursorTheme('gauntlet', undefined, 1);
    assert.deepEqual(setCursorCalls, [], `syncPixiCursorStyles must preserve ${specialized}`);
    assert.equal(fakeView.style.cursor, specialized);
}
fakeView.style.cursor = '';
await themeMod.applyGlobalCursorTheme('system', undefined, 1);

// 10. Nested @layer -> @import AND dynamically inserted CSSStyleRule inside existing @layer
const lateRule = makeRule('.late-btn', 'pointer');
const lateDirectRule = makeRule('.late-direct', 'grab');
const layeredHost = { cssRules: [{ cssRules: [] }] };
globalThis.document.styleSheets = [layeredHost];
assert.equal(themeMod.rewriteCursorStylesheets(), 0);
layeredHost.cssRules[0].cssRules.push({ styleSheet: { cssRules: [lateRule] } });
assert.equal(themeMod.rewriteCursorStylesheets(), 1);
assert.equal(lateRule.style._cursor, 'var(--cursor-pointer, pointer)');
layeredHost.cssRules[0].cssRules.push(lateDirectRule);
assert.equal(themeMod.rewriteCursorStylesheets(), 1);
assert.equal(lateDirectRule.style._cursor, 'var(--cursor-grab, grab)');

// 11. cursors.css :active rules cover inline var(--cursor-*) on #board without cascading `body:active`
const cursorsCss = readFileSync(path.join(rootDir, 'styles', 'cursors.css'), 'utf8');
const cursorsCssNoComments = cursorsCss.replace(/\/\*[\s\S]*?\*\//g, '');
for (const token of ['--cursor-pointer', '--cursor-grab', '--cursor-text', '--cursor-default']) {
    assert.ok(cursorsCssNoComments.includes(`[style*="${token}" i]`), `cursors.css must match inline ${token} for :active depressed states`);
}
assert.ok(!/body\s*:active\b/.test(cursorsCssNoComments), 'cursors.css must not style body:active (triggers full-DOM Recalculate Style on click/drag)');
assert.ok(!/body:not\([^)]*\):not\([^)]*\):is\([^)]*\):active/.test(cursorsCssNoComments), 'cursors.css must not attach :active attribute matchers to body');

// 12. Performance contracts: <=64px physical cap across DPRs, no image-set on 1x, blob: URL materialization
{
    const createdCanvasSizes = [];
    let blobSeq = 0;
    const origCreateElement = globalThis.document.createElement;
    const origImage = globalThis.Image;
    const origCSS = globalThis.CSS;
    const origDpr = globalThis.devicePixelRatio;
    const origCreateObjectURL = globalThis.URL?.createObjectURL;
    const origRevokeObjectURL = globalThis.URL?.revokeObjectURL;

    globalThis.document.createElement = (tag) => {
        if (String(tag).toLowerCase() === 'canvas') {
            const c = {
                width: 0,
                height: 0,
                getContext: () => ({
                    clearRect() {},
                    save() {},
                    restore() {},
                    scale() {},
                    translate() {},
                    drawImage() {},
                    beginPath() {},
                    arc() {},
                    fill() {},
                    createRadialGradient: () => ({ addColorStop() {} })
                }),
                toDataURL() {
                    createdCanvasSizes.push(c.width);
                    return `data:image/png;base64,${Buffer.from(`px${c.width}`).toString('base64')}`;
                }
            };
            return c;
        }
        return origCreateElement(tag);
    };
    globalThis.Image = class FakeImage {
        naturalWidth = 128;
        naturalHeight = 128;
        complete = true;
        set src(v) {
            this._src = v;
            queueMicrotask(() => this.onload?.());
        }
        get src() { return this._src; }
    };
    globalThis.CSS = { supports: () => true };
    globalThis.URL.createObjectURL = () => `blob:test-cursor-${++blobSeq}`;
    globalThis.URL.revokeObjectURL = () => {};

    try {
        // 1x screen: pure url("blob:..."), no image-set, <=64px
        globalThis.devicePixelRatio = 1;
        createdCanvasSizes.length = 0;
        await themeMod.applyGlobalCursorTheme('gauntlet', undefined, 1);
        const def1x = docEl.style.getPropertyValue('--cursor-default');
        assert.ok(def1x.startsWith('url("blob:test-cursor-'), `1x cursor must use compact blob: URL, got: ${def1x}`);
        assert.ok(!def1x.includes('image-set('), '1x cursor must skip image-set() overhead');
        assert.ok(createdCanvasSizes.every((s) => s <= themeMod.MAX_PHYSICAL_CURSOR_PX), `All 1x canvases must be <=64px, got ${createdCanvasSizes}`);

        // 1.5x & 2x HiDPI screens: physical cursor stays strictly <= 64px hardware limit
        for (const dpr of [1.5, 2]) {
            globalThis.devicePixelRatio = dpr;
            createdCanvasSizes.length = 0;
            await themeMod.applyGlobalCursorTheme('gauntlet', undefined, 1.5);
            const defHi = docEl.style.getPropertyValue('--cursor-default');
            assert.ok(defHi.includes('blob:test-cursor-'), `dpr=${dpr} cursor must materialize blob: URL`);
            assert.ok(createdCanvasSizes.length > 0 && createdCanvasSizes.every((s) => s <= 64), `dpr=${dpr} physical bitmap must stay <=64px, got ${createdCanvasSizes}`);
        }
    } finally {
        globalThis.document.createElement = origCreateElement;
        globalThis.Image = origImage;
        globalThis.CSS = origCSS;
        globalThis.devicePixelRatio = origDpr;
        globalThis.URL.createObjectURL = origCreateObjectURL;
        globalThis.URL.revokeObjectURL = origRevokeObjectURL;
        themeMod._resetCursorThemeForTests();
    }
}

console.log('[smoke] showstopper Free + Plus cursors: ALL CHECKS PASSED');
