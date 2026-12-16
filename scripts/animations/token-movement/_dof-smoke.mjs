// Regression smoke test for DoF blur fast-skip, grouped single-object blur padding,
// and _dofElevBlurCache lifecycle in token-movement.
// Run: node scripts/animations/token-movement/_dof-smoke.mjs

import assert from 'node:assert/strict';

/* ------------------------------ Foundry / PIXI stubs ------------------------------ */

const hooksMap = new Map();
globalThis.Hooks = {
  on(name, fn) {
    if (!hooksMap.has(name)) hooksMap.set(name, []);
    hooksMap.get(name).push(fn);
  },
  once(name, fn) {
    this.on(name, fn);
  },
  off(name, fn) {
    const arr = hooksMap.get(name);
    if (!arr) return;
    const idx = arr.indexOf(fn);
    if (idx >= 0) arr.splice(idx, 1);
  },
  callAll(name, ...args) {
    for (const fn of [...(hooksMap.get(name) || [])]) fn(...args);
  }
};

class MockRectangle {
  constructor(x = 0, y = 0, width = 0, height = 0) {
    this.x = x;
    this.y = y;
    this.width = width;
    this.height = height;
  }
}

class MockBlurFilter {
  constructor() {
    this.blur = 0;
    this.quality = 1;
    this.resolution = 1;
    this.repeatEdgePixels = false;
    this.padding = 0;
    this.destroyed = false;
  }
  destroy() {
    this.destroyed = true;
  }
}

globalThis.PIXI = {
  Rectangle: MockRectangle,
  BlurFilter: MockBlurFilter,
  filters: { BlurFilter: MockBlurFilter },
  Ticker: { shared: { add() {}, remove() {}, deltaMS: 16.67 } }
};

globalThis.foundry = {
  canvas: {
    placeables: { Token: class Token {} },
    groups: { PrimaryCanvasGroup: { SORT_LAYERS: { TOKENS: 700 } } }
  },
  documents: { BaseToken: class BaseToken {} },
  applications: { api: { ApplicationV2: class ApplicationV2 {} } }
};
globalThis.Token = globalThis.foundry.canvas.placeables.Token;
globalThis.TokenDocument = globalThis.foundry.documents.BaseToken;
globalThis.window = { addEventListener() {}, removeEventListener() {} };
globalThis.document = {
  createElement() {
    return { width: 32, height: 32, getContext() { return null; } };
  }
};

const settingsStore = new Map();
globalThis.game = {
  system: { id: 'dnd5e' },
  user: { id: 'gm1', isGM: true },
  users: [{ id: 'gm1', active: true, isGM: true }],
  modules: new Map([['showstopper', { id: 'showstopper', active: true, api: {} }]]),
  socket: { on() {}, emit() {} },
  settings: {
    register(mod, key, cfg) {
      if (!settingsStore.has(`${mod}.${key}`)) settingsStore.set(`${mod}.${key}`, cfg.default);
    },
    get(mod, key) { return settingsStore.get(`${mod}.${key}`); },
    set(mod, key, val) { settingsStore.set(`${mod}.${key}`, val); }
  },
  i18n: { localize: (k) => k }
};

globalThis.canvas = {
  ready: true,
  grid: { size: 100, distance: 5 },
  scene: {
    id: 'scene-dof',
    grid: { distance: 5 },
    levels: { size: 1, contents: [{ id: 'lvl0', elevation: { base: 0, bottom: 0 } }] },
    regions: []
  },
  level: { id: 'lvl0', elevation: { base: 0, bottom: 0 } },
  app: {
    renderer: { resolution: 1, screen: new MockRectangle(0, 0, 1280, 720) },
    ticker: { add() {}, remove() {}, deltaMS: 16.67 }
  },
  stage: {
    pivot: { x: 640, y: 360, set(x, y) { this.x = x; this.y = y; } },
    scale: { x: 1, y: 1, set(x, y) { this.x = x; this.y = y; } }
  },
  primary: {
    cullable: false,
    background: { name: 'Background', elevation: 0, visible: true, destroyed: false, filters: null },
    foreground: { name: 'Foreground', elevation: 0, visible: false, destroyed: false, filters: null },
    children: []
  },
  tokens: { controlled: [], placeables: [] }
};

/* ------------------------------ Load modules ------------------------------ */

const dofMod = await import('./dof-blur.mjs');
const tmMod = await import('../token-movement.mjs');

/* ------------------------------ 1. hasObjectDofBlur & detached cache ------------------------------ */
{
  const mesh = { name: 'TokenMesh', destroyed: false, filters: null, parent: null };
  assert.equal(dofMod.hasObjectDofBlur(mesh), false, 'fresh object must not report active DoF');

  dofMod.setObjectDofBlur(mesh, 1.5, false);
  assert.ok(mesh._ssDofBlurFilter, 'individual DoF filter should be created and cached');
  assert.equal(mesh._ssDofFilterAttached, true, '_ssDofFilterAttached must be true when attached');
  assert.equal(dofMod.hasObjectDofBlur(mesh), true, 'hasObjectDofBlur must be true when attached');
  assert.equal(mesh.filters?.length, 1);

  dofMod.setObjectDofBlur(mesh, 0, false);
  assert.ok(mesh._ssDofBlurFilter, 'detached DoF filter stays cached for reuse');
  assert.equal(mesh._ssDofFilterAttached, false, '_ssDofFilterAttached must be false after clearing');
  assert.equal(mesh._ssDofBlurPx, 0);
  assert.equal(mesh.filters, null);
  assert.equal(dofMod.hasObjectDofBlur(mesh), false, 'hasObjectDofBlur must be false after clearing even with cached _ssDofBlurFilter');
  console.log('OK   1. hasObjectDofBlur ignores cached detached _ssDofBlurFilter');
}

/* ------------------------------ 2. Single-object grouped DoF padding & zero-alloc ------------------------------ */
{
  const screenRect = new MockRectangle(0, 0, 1280, 720);
  const pushedAreas = [];
  const pushedAreaRefs = [];
  let flushCount = 0;
  let popCount = 0;

  const renderer = {
    screen: screenRect,
    resolution: 1,
    batch: { flush() { flushCount++; } },
    filter: {
      push(target, filters) {
        assert.equal(filters.length, 1);
        assert.ok(filters[0] instanceof MockBlurFilter);
        const a = target.filterArea;
        pushedAreaRefs.push(a);
        pushedAreas.push(a ? { x: a.x, y: a.y, width: a.width, height: a.height } : null);
      },
      pop() { popCount++; }
    }
  };

  // 2a. Interior single sprite: padded without mutating getBounds() return object
  const origBounds = new MockRectangle(200, 150, 100, 80);
  let renderCalls = 0;
  const sprite1 = {
    name: 'Tile.interior',
    visible: true,
    renderable: true,
    worldAlpha: 1,
    _ssDofBlurPx: 1.5,
    getBounds() { return origBounds; },
    render() { renderCalls++; }
  };
  const primary = { children: [sprite1] };

  dofMod.renderPrimaryChildrenWithGroupedDof(primary, renderer);
  const expectedPad = dofMod.computeDofFilterPadding(1.5);
  assert.equal(expectedPad, 7, 'padding for 1.5px blur should be ceil(1.5*3 + 2) = 7');
  assert.equal(renderCalls, 1);
  assert.equal(pushedAreas.length, 1);
  assert.deepEqual(pushedAreas[0], {
    x: 200 - expectedPad,
    y: 150 - expectedPad,
    width: 100 + expectedPad * 2,
    height: 80 + expectedPad * 2
  }, 'single object filterArea must include blur padding');
  assert.deepEqual(
    { x: origBounds.x, y: origBounds.y, width: origBounds.width, height: origBounds.height },
    { x: 200, y: 150, width: 100, height: 80 },
    'original getBounds() rectangle must NEVER be mutated'
  );
  assert.notEqual(pushedAreaRefs[0], origBounds, 'filterArea must use scratch rect, not raw bounds');
  assert.equal(popCount, 1);
  assert.equal(flushCount, 2);

  // 2b. Second frame reuses exact same scratch rect instance (0 per-frame allocations)
  dofMod.renderPrimaryChildrenWithGroupedDof(primary, renderer);
  assert.equal(pushedAreaRefs.length, 2);
  assert.strictEqual(pushedAreaRefs[1], pushedAreaRefs[0], 'scratch rect must be reused across frames without allocation');

  // 2c. Near-edge sprite clamped to viewport [0..sw, 0..sh] AFTER padding
  pushedAreas.length = 0;
  const edgeBounds = new MockRectangle(2, 3, 50, 40);
  primary.children = [{
    name: 'Tile.edge',
    visible: true,
    renderable: true,
    worldAlpha: 1,
    _ssDofBlurPx: 1.5,
    getBounds() { return edgeBounds; },
    render() {}
  }];
  dofMod.renderPrimaryChildrenWithGroupedDof(primary, renderer);
  assert.deepEqual(pushedAreas[0], {
    x: 0,
    y: 0,
    width: 2 + 50 + expectedPad,
    height: 3 + 40 + expectedPad
  }, 'near-edge padded bounds must clamp cleanly to viewport origin');

  // 2d. Barely offscreen sprite whose blur halo still overlaps viewport is NOT skipped
  pushedAreas.length = 0;
  primary.children = [{
    name: 'Tile.haloVisible',
    visible: true,
    renderable: true,
    worldAlpha: 1,
    _ssDofBlurPx: 1.5,
    getBounds() { return new MockRectangle(-54, 100, 50, 50); }, // right edge at -4, +7 pad => +3 inside viewport
    render() {}
  }];
  dofMod.renderPrimaryChildrenWithGroupedDof(primary, renderer);
  assert.equal(pushedAreas.length, 1, 'offscreen object whose blur halo enters screen must still render through FBO');
  assert.deepEqual(pushedAreas[0], { x: 0, y: 100 - expectedPad, width: 3, height: 50 + expectedPad * 2 });

  // 2e. Fully offscreen sprite (even with padding) skips FBO completely
  pushedAreas.length = 0;
  let offscreenRendered = 0;
  primary.children = [{
    name: 'Tile.farOffscreen',
    visible: true,
    renderable: true,
    worldAlpha: 1,
    _ssDofBlurPx: 1.5,
    getBounds() { return new MockRectangle(-200, 100, 50, 50); },
    render() { offscreenRendered++; }
  }];
  dofMod.renderPrimaryChildrenWithGroupedDof(primary, renderer);
  assert.equal(pushedAreas.length, 0, 'fully offscreen object outside blur padding must not allocate/push an FBO');
  assert.equal(offscreenRendered, 1);

  // 2f. Large object (>= 92% viewport) reuses screenRect directly
  pushedAreaRefs.length = 0;
  primary.children = [{
    name: 'Tile.giant',
    visible: true,
    renderable: true,
    worldAlpha: 1,
    _ssDofBlurPx: 1.5,
    getBounds() { return new MockRectangle(10, 10, 1250, 700); },
    render() {}
  }];
  dofMod.renderPrimaryChildrenWithGroupedDof(primary, renderer);
  assert.strictEqual(pushedAreaRefs[0], screenRect, 'near-fullscreen object must reuse screenRect');

  // 2g. Missing screen dimensions (sw=0, sh=0) still pads without mutating origBounds
  pushedAreas.length = 0;
  const noScreenBounds = new MockRectangle(100, 100, 40, 40);
  primary.children = [{
    name: 'Tile.noScreen',
    visible: true,
    renderable: true,
    worldAlpha: 1,
    _ssDofBlurPx: 1.5,
    getBounds() { return noScreenBounds; },
    render() {}
  }];
  dofMod.renderPrimaryChildrenWithGroupedDof(primary, { ...renderer, screen: { x: 0, y: 0, width: 0, height: 0 } });
  assert.deepEqual(pushedAreas[0], {
    x: 100 - expectedPad,
    y: 100 - expectedPad,
    width: 40 + expectedPad * 2,
    height: 40 + expectedPad * 2
  });
  assert.equal(noScreenBounds.x, 100, 'bounds not mutated when screen dimensions are 0');

  // 2h. Fullscreen layer (background) uses screenRect without calling getBounds
  pushedAreaRefs.length = 0;
  let getBoundsCalled = false;
  const bg = {
    name: 'Background',
    visible: true,
    renderable: true,
    worldAlpha: 1,
    _ssDofBlurPx: 1.5,
    getBounds() { getBoundsCalled = true; return new MockRectangle(0, 0, 10, 10); },
    render() {}
  };
  dofMod.renderPrimaryChildrenWithGroupedDof({ background: bg, children: [bg] }, renderer);
  assert.equal(getBoundsCalled, false, 'fullscreen layer must skip getBounds');
  assert.strictEqual(pushedAreaRefs[0], screenRect);

  // 2i. Downward quantization (blur=0.224 -> qBlur=0.15) still pads by max(qBlur, blur)
  pushedAreas.length = 0;
  primary.children = [{
    name: 'Tile.quantDown',
    visible: true,
    renderable: true,
    worldAlpha: 1,
    _ssDofBlurPx: 0.224,
    getBounds() { return new MockRectangle(300, 200, 40, 40); },
    render() {}
  }];
  dofMod.renderPrimaryChildrenWithGroupedDof(primary, renderer);
  const expectedQuantPad = dofMod.computeDofFilterPadding(0.224);
  assert.deepEqual(pushedAreas[0], {
    x: 300 - expectedQuantPad,
    y: 200 - expectedQuantPad,
    width: 40 + expectedQuantPad * 2,
    height: 40 + expectedQuantPad * 2
  }, 'downward blur quantization must not under-pad single-object filterArea');

  dofMod.clearAllDofFilters();
  console.log('OK   2. renderPrimaryChildrenWithGroupedDof single-object padding, clamping & zero-alloc');
}

/* ------------------------------ 3. Fast-skip after DoF detach in token-movement ------------------------------ */
{
  // Setup token & scene children that previously had individual DoF applied and then detached
  let centerReads = 0;
  const mesh = {
    destroyed: false,
    filters: null,
    parent: null,
    position: { x: 350, y: 350, set(x, y) { this.x = x; this.y = y; } },
    scale: { x: 1, y: 1, set(x, y) { this.x = x; this.y = y; } }
  };
  // Apply & detach DoF so mesh._ssDofBlurFilter stays cached while _ssDofFilterAttached === false
  dofMod.setObjectDofBlur(mesh, 1.5, false);
  dofMod.setObjectDofBlur(mesh, 0, false);
  assert.ok(mesh._ssDofBlurFilter && !mesh._ssDofFilterAttached);

  const token = {
    id: 'tok-fast',
    destroyed: false,
    isPreview: false,
    visible: true,
    controlled: false,
    w: 100,
    h: 100,
    mesh,
    document: { id: 'tok-fast', x: 300, y: 300, width: 1, height: 1, elevation: 0, _source: { elevation: 0 } },
    get center() {
      centerReads++;
      return { x: 350, y: 350 };
    }
  };

  let fgFiltersWrites = 0;
  const fg = {
    name: 'Foreground',
    elevation: 0,
    visible: false,
    destroyed: false,
    parent: null,
    _filters: null,
    get filters() { return this._filters; },
    set filters(v) { fgFiltersWrites++; this._filters = v; }
  };
  dofMod.setObjectDofBlur(fg, 1.5, false);
  dofMod.setObjectDofBlur(fg, 0, false);
  fgFiltersWrites = 0;

  let hiddenTileFiltersWrites = 0;
  const hiddenTile = {
    name: 'Tile.hidden',
    elevation: 0,
    visible: false,
    destroyed: false,
    parent: null,
    _filters: null,
    get filters() { return this._filters; },
    set filters(v) { hiddenTileFiltersWrites++; this._filters = v; }
  };
  dofMod.setObjectDofBlur(hiddenTile, 1.5, false);
  dofMod.setObjectDofBlur(hiddenTile, 0, false);
  hiddenTileFiltersWrites = 0;

  let visibleTileFiltersWrites = 0;
  const visibleTile = {
    name: 'Tile.ground',
    elevation: 0,
    visible: true,
    destroyed: false,
    parent: null,
    _filters: null,
    get filters() { return this._filters; },
    set filters(v) { visibleTileFiltersWrites++; this._filters = v; }
  };
  dofMod.setObjectDofBlur(visibleTile, 1.5, false);
  dofMod.setObjectDofBlur(visibleTile, 0, false);
  visibleTileFiltersWrites = 0;

  // Tile at different elevation (20 ft) to exercise _dofElevBlurCache
  const roofTile = {
    name: 'Tile.roof',
    elevation: 20,
    visible: true,
    destroyed: false,
    parent: null,
    filters: null
  };

  globalThis.canvas.primary.foreground = fg;
  globalThis.canvas.primary.children = [
    globalThis.canvas.primary.background,
    fg,
    hiddenTile,
    visibleTile,
    roofTile
  ];
  globalThis.canvas.tokens.placeables = [token];
  globalThis.canvas.tokens.controlled = [];

  // Run perspective sync at base elevation (observer=0, token=0)
  centerReads = 0;
  tmMod.syncElevationPerspective({ immediate: true });
  assert.equal(centerReads, 0, 'grounded idle token with cached detached _ssDofBlurFilter must hit fast-skip (0 center reads)');
  assert.equal(fgFiltersWrites, 0, 'hidden foreground with cached detached _ssDofBlurFilter must hit fast-skip');
  assert.equal(hiddenTileFiltersWrites, 0, 'hidden tile with cached detached _ssDofBlurFilter must hit fast-skip');
  assert.equal(visibleTileFiltersWrites, 0, 'ground tile with cached detached _ssDofBlurFilter must hit fast-skip');

  // Control check: when an individual filter IS actually attached, fast-skip must NOT skip and must detach it
  dofMod.setObjectDofBlur(mesh, 1.5, false);
  assert.equal(mesh._ssDofFilterAttached, true);
  centerReads = 0;
  tmMod.syncElevationPerspective({ immediate: true });
  assert.equal(mesh._ssDofFilterAttached, false, 'actively attached DoF filter on grounded token must be cleared');
  assert.equal(mesh.filters, null);
  assert.ok(centerReads > 0, 'control check: active DoF bypassed fast-skip as expected');

  // Verify subsequent frame hits fast-skip again!
  centerReads = 0;
  tmMod.syncElevationPerspective({ immediate: true });
  assert.equal(centerReads, 0, 'after active DoF is cleared, next frame must immediately hit fast-skip again');

  // Verify canvasTearDown / clearAllJumpAnimations runs cleanly and resets DoF state
  dofMod.setObjectDofBlur(roofTile, 1.8, false);
  assert.equal(dofMod.hasActiveDofObjects(), true);
  tmMod.clearAllJumpAnimations();
  assert.equal(dofMod.hasActiveDofObjects(), false, 'clearAllJumpAnimations must clear all DoF objects');
  assert.equal(roofTile._ssDofFilterAttached, false);

  console.log('OK   3. token-movement fast-skip after DoF detach + clearAllJumpAnimations');
}

console.log('ALL DOF REGRESSION TESTS PASSED');
