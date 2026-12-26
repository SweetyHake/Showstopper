// Finisher smoke test outside Foundry: PIXI/canvas/game stubs with
// frame-by-frame ticker stepping. Catches choreography runtime errors.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/* ------------------------------ stubs ------------------------------ */

function fakeCtx2d() {
  const stub = () => {};
  const ctx = {
    fillStyle: '', strokeStyle: '', lineWidth: 1, lineCap: '',
    globalCompositeOperation: 'source-over',
    _ops: [],
    fillRect: stub, beginPath: stub, arc: stub, stroke: stub,
    fill() { ctx._ops.push({ op: 'fill', gco: ctx.globalCompositeOperation }); },
    moveTo: stub, lineTo: stub, closePath: stub,
    save: stub, restore: stub, clip: stub, translate: stub, scale: stub,
    drawImage: stub,
    createRadialGradient: () => ({ addColorStop: stub }),
    createLinearGradient: () => ({ addColorStop: stub })
  };
  return ctx;
}

class FakeRect { constructor(x, y, w, h) { this.x = x; this.y = y; this.width = w; this.height = h; } }

class FakeTexture {
  constructor(a, b) {
    if (a && typeof a === 'object' && 'source' in a) { this.source = a.source; this.frame = a.frame; }
    else { this.source = a ?? {}; this.frame = b ?? new FakeRect(0, 0, 100, 100); }
    this.width = this.frame?.width ?? 100;
    this.height = this.frame?.height ?? 100;
    this.valid = true;
    // Only attach baseTexture when constructed from an actual canvas/source (e.g. PIXI.Texture.from(cv)).
    if (a && typeof a === 'object' && !('source' in a)) {
      this.baseTexture = {
        resolution: 1,
        resource: { source: a },
        _updates: 0,
        update() { this._updates++; }
      };
    }
  }
  destroy() { this.destroyed = true; }
  static from(src) { return new FakeTexture(src); }
}

class FakeObservable {
  constructor() {
    this.children = [];
    this.alpha = 1; this.visible = true; this.renderable = true; this.rotation = 0;
    this._x = 0; this._y = 0; this.zIndex = 0;
    // Like PIXI DisplayObject: destroy() nulls out transform so writing x/y
    // throws — the smoke test must catch this class of bug (a tween on a
    // destroyed target previously hung silently and crashed the runner ticker every frame)
    this.transform = { position: { x: 0, y: 0 } };
    this.position = {
      set: (x, y) => { this.position.x = x; this.position.y = y; },
      x: 0, y: 0
    };
    this.scale = { set: (x, y) => { this.scale.x = x; this.scale.y = y; }, x: 1, y: 1 };
    this.anchor = { set: (x, y) => { this.anchor.x = x; this.anchor.y = y; }, x: 0, y: 0 };
    this.pivot = { x: 0, y: 0, set(x, y) { this.x = x; this.y = y; } };
    this.parent = null;
    this.width = 100; this.height = 100;
    this.tint = 0xffffff;
    this.blendMode = 'normal';
    this.sortableChildren = false;
  }
  get x() { return this._x; }
  set x(v) {
    if (this.transform === null) throw new TypeError("Cannot read properties of null (reading 'position')");
    this._x = v;
  }
  get y() { return this._y; }
  set y(v) {
    if (this.transform === null) throw new TypeError("Cannot read properties of null (reading 'position')");
    this._y = v;
  }
  addChild(...nodes) { for (const n of nodes) { n.parent = this; this.children.push(n); } }
  addChildAt(node, index) {
    node.parent = this;
    this.children.splice(Math.max(0, Math.min(this.children.length, index)), 0, node);
  }
  removeFromParent() { if (this.parent) { const i = this.parent.children.indexOf(this); if (i >= 0) this.parent.children.splice(i, 1); this.parent = null; } }
  destroy() {
    this.removeFromParent();
    for (const c of [...this.children]) c.destroy?.();
    this.children = [];
    this.transform = null;
    // Like PIXI: the engine checks .destroyed in several branches (bolts,
    // ring tile, choreography tiles) — without this flag the stub exercised live paths
    this.destroyed = true;
  }
  sortChildren() {}
  getBounds() { return new FakeRect(-50, -50, 100, 100); }
}

class FakeSprite extends FakeObservable {
  constructor(tex) { super(); this.texture = tex ?? new FakeTexture(); }
}
class FakeGraphics extends FakeObservable {
  constructor() { super(); this._ops = 0; }
  clear() { this._ops = 0; }
  lineStyle() { this._ops++; }
  beginFill() { this._ops++; }
  endFill() {}
  moveTo() {}
  lineTo() {}
  drawCircle() {}
  drawEllipse() { this._ops++; }
  drawPolygon() { this._ops++; }
}

globalThis.PIXI = {
  Texture: FakeTexture,
  TextureSource: class FakeTextureSource {},
  Rectangle: FakeRect,
  Container: FakeObservable,
  Sprite: FakeSprite,
  Graphics: FakeGraphics,
  // Ice/multi-effect frozen-overlay filter: uniforms + destroy suffice
  Filter: class FakeFilter {
    constructor(vertexSrc, fragSrc, uniforms) {
      this.fragSrc = fragSrc;
      this.uniforms = uniforms ?? {};
    }
    destroy() { this.destroyed = true; }
  },
  // "Fatality" captions: anchored text sprite
  Text: class FakeText extends FakeSprite {
    constructor(text, style) { super(); this.text = String(text ?? ''); this.style = style ?? {}; }
  }
};

// Procedural pixel textures in the engine call document.createElement('canvas')
const fakeDocument = {
  createElement: (tag) => {
    if (tag !== 'canvas') return { style: {}, classList: { add: stub, remove: stub }, remove: stub, appendChild: stub };
    return { width: 0, height: 0, getContext: () => fakeCtx2d() };
  },
  getElementById: () => null,
  querySelector: () => null,
  body: { appendChild: stub, removeChild: stub }
};
function stub() {}
globalThis.document = fakeDocument;
globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);

/* ------------------------------ canvas ------------------------------ */

const tickers = [];
const tokenMeshTexture = new FakeTexture();

function makeToken(id) {
  const mesh = new FakeSprite(tokenMeshTexture);
  mesh.texture.source = {}; // not a TextureSource → exercises PIXI v7 sub-texture path
  const t = {
    id,
    destroyed: false,
    visible: true,
    mesh,
    document: { alpha: 1, hidden: false, texture: { scaleX: 1, scaleY: 1 }, delete: async () => { t.destroyed = true; } },
    bounds: new FakeRect(500, 500, 200, 200),
    center: { x: 600, y: 600 }
  };
  return t;
}
const token = makeToken('tok1');
const attackerTok = makeToken('tok2');
attackerTok.bounds = new FakeRect(900, 500, 200, 200);
attackerTok.center = { x: 1000, y: 600 };

const tokensById = { [token.id]: token, [attackerTok.id]: attackerTok };

globalThis.canvas = {
  grid: { size: 100 },
  tokens: { get: (id) => tokensById[id] ?? null },
  primary: null,
  stage: Object.assign(new FakeObservable(), {
    pivot: { x: 0, y: 0, set(x, y) { this.x = x; this.y = y; } },
    scale: { x: 1, y: 1, set(x, y) { this.x = x; this.y = y; } }
  }),
  animatePan: async () => {},
  app: {
    ticker: {
      add: (fn) => tickers.push(fn),
      remove: (fn) => { const i = tickers.indexOf(fn); if (i >= 0) tickers.splice(i, 1); },
      deltaMS: 16
    }
  }
};

// WebAudio stub: no-op methods so synthesis does not throw outside a browser
const param = () => ({
  value: 0,
  setValueAtTime: () => {}, linearRampToValueAtTime: () => {},
  exponentialRampToValueAtTime: () => {}, cancelScheduledValues: () => {}
});
class FakeAudioParamNode {
  constructor() { this.gain = param(); this.frequency = param(); this.Q = param(); this.buffer = null; this.curve = null; this.type = ''; this.loop = false; }
  connect() {} start() {} stop() {}
}
globalThis.AudioContext = class FakeAudioContext {
  constructor() {
    this.currentTime = 0; this.sampleRate = 44100; this.state = 'running';
    this.destination = {};
  }
  resume() {}
  createGain() { return new FakeAudioParamNode(); }
  createOscillator() { return new FakeAudioParamNode(); }
  createBufferSource() { return new FakeAudioParamNode(); }
  createBiquadFilter() { return new FakeAudioParamNode(); }
  createConvolver() { return new FakeAudioParamNode(); }
  createWaveShaper() { return new FakeAudioParamNode(); }
  createBuffer(ch, len) { return { getChannelData: () => new Float32Array(len), length: len }; }
};

/* ------------------------------ game/Hooks ------------------------------ */

const strings = new Map([
  ['showstopper.cut-ins.ui.selectToken', 'Select a token'],
  ['showstopper.cut-ins.ui.comingSoon', 'soon']
]);
// "Fatality" caption localization keys: smoke also exercises the caption() path
for (const key of [
  'slashing', 'starward', 'sword-cross', 'sword-judgment', 'sword-sever',
  'flurry', 'dagger-backstab', 'dagger-eviscerate',
  'executioner', 'axe-behead', 'axe-cleave',
  'piercing', 'fall',
  'thrown-impale', 'thrown-barrage',
  'volley', 'bow-pierce', 'bow-rain',
  'deadeye', 'pistol-ricochet', 'pistol-gunfu',
  'buckshot', 'sniper', 'rifle-burst',
  'fire', 'cold', 'lightning', 'thunder', 'acid', 'poison',
  'force', 'smite', 'soul', 'singularity',
  'blackhole', 'glitch'
]) {
  strings.set(`showstopper.cut-ins.finisher.${key}.caption`, 'FINISHED');
}
globalThis.game = {
  user: { isGM: true, targets: new Set([token]) },
  i18n: { localize: (k) => strings.get(k) ?? k, format: (k) => strings.get(k) ?? k },
  settings: {
    get: () => ({}),
    set: async () => {}
  },
  modules: { get: () => ({ active: false }) }
};
const hookListeners = new Map();
globalThis.Hooks = {
  on: (name, fn) => {
    if (!hookListeners.has(name)) hookListeners.set(name, []);
    hookListeners.get(name).push(fn);
    return fn;
  },
  once: stub,
  off: (name, fn) => {
    const arr = hookListeners.get(name);
    if (!arr) return;
    const idx = arr.indexOf(fn);
    if (idx >= 0) arr.splice(idx, 1);
  },
  call: (name, ...args) => {
    for (const fn of [...(hookListeners.get(name) ?? [])]) {
      if (fn(...args) === false) return false;
    }
    return true;
  },
  callAll: (name, ...args) => {
    for (const fn of [...(hookListeners.get(name) ?? [])]) fn(...args);
  }
};
globalThis.foundry = {
  utils: { randomID: () => Math.random().toString(16).slice(2), deepClone: (o) => JSON.parse(JSON.stringify(o)) },
  applications: {
    instances: new Map(),
    api: {
      ApplicationV2: class FakeAppV2 {},
      HandlebarsApplicationMixin: (cls) => cls
    }
  }
};
globalThis.ui = {
  notifications: { warn: stub, info: stub, error: stub },
  controls: {
    rendered: true,
    renderCalls: 0,
    render() { this.renderCalls++; }
  }
};
globalThis.window = globalThis.window ?? globalThis;

/* ------------------------------ run ------------------------------ */

const rootDir = path.resolve(process.argv[2] ?? '.');
const root = pathToFileURL(rootDir).href;
const hasPlus = process.env.SS_SKIP_PLUS !== '1' && existsSync(path.join(rootDir, 'plus/scripts/plus-bundle.mjs'));
// Full load path matching main.mjs: cut-ins/index registers all categories
const mod = await import(`${root}/scripts/cut-ins/index.mjs`);
const { effectRegistry } = await import(`${root}/scripts/cut-ins/registry.mjs`);
await import(`${root}/scripts/main.mjs`);

// 1) Verify standalone base module (Free): 4 built-in categories, 0 concrete effects,
//    and toolbar button hidden until at least one effect is registered.
{
  const builtinCats = effectRegistry.getCategories().map(c => c.id);
  const freeIntros = effectRegistry.getByCategory('introductions').length;
  const freeOpenings = effectRegistry.getByCategory('openings').length;
  const freeEndings = effectRegistry.getByCategory('endings').length;
  const freeFinishers = effectRegistry.getByCategory('finishers').length;
  console.log(`free standalone: categories=[${builtinCats.join(',')}] intros=${freeIntros} openings=${freeOpenings} endings=${freeEndings} finishers=${freeFinishers}`);
  if (builtinCats.join(',') !== 'introductions,openings,endings,finishers') {
    console.error('FAIL: unexpected built-in categories:', builtinCats);
    process.exit(1);
  }
  if (freeIntros !== 0 || freeOpenings !== 0 || freeEndings !== 0 || freeFinishers !== 0 || effectRegistry.hasEffects()) {
    console.error('FAIL: Free standalone module must ship 0 bundled effects');
    process.exit(1);
  }

  // Toolbar visibility gate: hidden when 0 effects, shown once >=1 effect is registered, hidden again on last unregister
  const collectControls = () => {
    const controls = { tokens: { tools: {} } };
    globalThis.Hooks.callAll('getSceneControlButtons', controls);
    return controls.tokens.tools;
  };
  if ('cinematic-menu' in collectControls()) {
    console.error('FAIL: cinematic-menu button should NOT be shown when 0 effects are registered');
    process.exit(1);
  }
  globalThis.ui.controls.renderCalls = 0;
  mod.registerOpening({ id: 'smoke-toolbar-probe', name: 'Toolbar Probe', async render() {} });
  await Promise.resolve();
  if (!('cinematic-menu' in collectControls()) || globalThis.ui.controls.renderCalls < 1) {
    console.error('FAIL: cinematic-menu button did not appear / refresh controls after registering first effect');
    process.exit(1);
  }
  mod.unregisterEffect('smoke-toolbar-probe');
  await Promise.resolve();
  if ('cinematic-menu' in collectControls() || effectRegistry.hasEffects()) {
    console.error('FAIL: cinematic-menu button did not hide after unregistering last effect');
    process.exit(1);
  }
  console.log('OK   toolbar-visibility      hidden when empty, shown on registration, hidden when emptied');
}

// 2) Load showstopper-plus extension on top of base showstopper (when present locally),
//    or register a synthetic test finisher in standalone CI mode so engine regressions run.
let syntheticFinisherRegistered = false;
if (hasPlus) {
  const plusMod = await import(`${root}/plus/scripts/plus-bundle.mjs`);
  plusMod.registerPlusContent();
  const allIntros = effectRegistry.getByCategory('introductions').length;
  const allOpenings = effectRegistry.getByCategory('openings').length;
  const allEndings = effectRegistry.getByCategory('endings').length;
  const allFinishers = effectRegistry.getByCategory('finishers').length;
  console.log(`with showstopper-plus: intros=${allIntros} openings=${allOpenings} endings=${allEndings} finishers=${allFinishers}`);
  if (allIntros !== 11 || allOpenings !== 3 || allEndings !== 6 || allFinishers !== 36) {
    console.error('FAIL: unexpected Plus effect counts');
    process.exit(1);
  }
} else {
  mod.registerFinisher({
    id: 'ci-synthetic-finisher',
    name: 'CI Synthetic Finisher',
    damageType: 'force',
    async play(ctx) {
      if (ctx.attacker) await ctx.dashStrike({ ms: 20 });
      const cap = ctx.capture();
      const r = ctx.rand(0.2, 0.8);
      ctx.pick([1, 2, 3]);
      ctx.chance(0.5);
      for (const t of cap.tiles) {
        if (!t.isRing) ctx.tween(t.sprite, { alpha: 0 }, { ms: 20 + r * 10 });
      }
      await ctx.wait(40);
    }
  });
  syntheticFinisherRegistered = true;
}

const expectedFinishers = hasPlus ? 36 : 1;
const classes = effectRegistry.getByCategory('finishers');
console.log('finishers:', classes.length);
if (classes.length < expectedFinishers) { console.error(`FAIL: expected ${expectedFinishers}`); process.exit(1); }

let failures = 0;

// Background frame pump: the ticker must spin concurrently with choreography,
// just like rAF in a browser (runner timers/tweens live on the ticker)
let pumpPaused = false;
const pump = setInterval(() => {
  if (pumpPaused) return;
  for (const fn of [...tickers]) fn({ deltaMS: 16 });
}, 2);

for (const cls of classes) {
  // Reset token
  token.destroyed = false;
  token.visible = true;
  tickers.length = 0;

  const t0 = Date.now();
  try {
    await cls.runLocal({ id: cls.id, tokenIds: [token.id], options: { intensity: 1, camera: false, removeAfter: false, preview: true } });
    // Let trailing async continuations settle
    for (let i = 0; i < 30 && tickers.length; i++) {
      await new Promise(r => setTimeout(r, 2));
    }
    const ms = Date.now() - t0;
    // Token must be fully restored: both mesh (visible+renderable) and token object
    const meshOk = token.mesh.visible === true && token.mesh.renderable === true;
    const okVisible = (meshOk && token.visible === true) || token.destroyed;
    console.log(`OK   ${cls.id.padEnd(24)} ${String(ms).padStart(5)}ms  tickerLeft=${tickers.length} visible=${token.visible} mesh=${token.mesh.visible}/${token.mesh.renderable}`);
    if (!okVisible) { console.error(`     token left hidden!`); failures++; }
    if (tickers.length) { console.error(`     ticker not removed!`); failures++; }
  } catch (e) {
    failures++;
    console.error(`FAIL ${cls.id}:`, e.message, '\n', e.stack?.split('\n').slice(0, 4).join('\n'));
  }
}

/* REGRESSION for overlapping runs: two concurrent runLocal calls on the same token.
   Previously the second runner recorded the ALREADY-hidden token as its initial state,
   inverting the restore chain and leaving the token hidden at the end.
   Now runLocal serializes per token, so the token is visible after both runs finish. */
{
  const cls = classes[0];
  token.destroyed = false;
  token.visible = true;
  token.mesh.visible = true;
  token.mesh.renderable = true;
  tickers.length = 0;
  try {
    await Promise.all([
      cls.runLocal({ id: cls.id, tokenIds: [token.id], options: { intensity: 1, camera: false, removeAfter: false, preview: true } }),
      cls.runLocal({ id: cls.id, tokenIds: [token.id], options: { intensity: 1, camera: false, removeAfter: false, preview: true } })
    ]);
    for (let i = 0; i < 30 && tickers.length; i++) {
      await new Promise(r => setTimeout(r, 2));
    }
    const meshOk = token.mesh.visible === true && token.mesh.renderable === true;
    if (!meshOk || token.visible !== true) {
      failures++;
      console.error(`FAIL concurrent-overlap: token left hidden (visible=${token.visible} mesh=${token.mesh.visible}/${token.mesh.renderable})`);
    } else {
      console.log('OK   concurrent-overlap      token restored after two overlapping runs');
    }
    if (tickers.length) { console.error('     ticker not removed!'); failures++; }
  } catch (e) {
    failures++;
    console.error('FAIL concurrent-overlap:', e.message, '\n', e.stack?.split('\n').slice(0, 4).join('\n'));
  }
}

/* REGRESSION for enforced hiding: an external system (core visibility refresh,
   document update) flips visible back on mid-animation — the runner must
   re-hide it on the next frame and restore visibility once finished. */
{
  const cls = classes[0];
  token.destroyed = false;
  token.visible = true;
  token.mesh.visible = true;
  token.mesh.renderable = true;
  tickers.length = 0;
  try {
    const job = cls.runLocal({ id: cls.id, tokenIds: [token.id], options: { intensity: 1, camera: false, removeAfter: false, preview: true } });
    let hidden = false;
    for (let i = 0; i < 500 && !hidden; i++) {
      await new Promise(r => setTimeout(r, 2));
      hidden = token.mesh.visible === false && token.mesh.renderable === false;
    }
    if (!hidden) throw new Error('runner did not hide the token');
    // An external system re-shows the token mid-animation
    token.mesh.visible = true;
    token.mesh.renderable = true;
    await new Promise(r => setTimeout(r, 10)); // 1–2 ticker frames
    const enforced = token.mesh.visible === false && token.mesh.renderable === false;
    await job;
    for (let i = 0; i < 30 && tickers.length; i++) await new Promise(r => setTimeout(r, 2));
    const restored = token.mesh.visible === true && token.mesh.renderable === true && token.visible === true;
    if (!enforced) { failures++; console.error('FAIL enforce-hidden: external re-show was not re-hidden mid-run'); }
    else if (!restored) { failures++; console.error('FAIL enforce-hidden: token left hidden after animation'); }
    else console.log('OK   enforce-hidden           external re-show re-hidden mid-run, restored after');
    if (tickers.length) { console.error('     ticker not removed!'); failures++; }
  } catch (e) {
    failures++;
    console.error('FAIL enforce-hidden:', e.message, '\n', e.stack?.split('\n').slice(0, 4).join('\n'));
  }
}

/* REGRESSION for "token 1 finishes token 2" interaction: with attackerId, choreography
   plays a dashStrike lunge (attacker mesh via mesh-animator; smoke stub lacks
   showstopper.meshAnim so it hits the beat fallback) — the attacker is NOT hidden during
   the dash and MUST remain on the map (visible + mesh.visible/renderable)
   at the end of the finisher alongside the victim. */
{
  const cls = classes[0]; // slashing — opens with dashStrike when an attacker is provided
  token.destroyed = false;
  token.visible = true;
  token.mesh.visible = true;
  token.mesh.renderable = true;
  attackerTok.destroyed = false;
  attackerTok.visible = true;
  attackerTok.mesh.visible = true;
  attackerTok.mesh.renderable = true;
  tickers.length = 0;
  try {
    await cls.runLocal({
      id: cls.id, tokenIds: [token.id],
      options: { intensity: 1, camera: false, removeAfter: false, attackerId: attackerTok.id, preview: true }
    });
    for (let i = 0; i < 30 && tickers.length; i++) {
      await new Promise(r => setTimeout(r, 2));
    }
    const victimOk = token.visible === true && token.mesh.visible === true && token.mesh.renderable === true;
    const atkOk = attackerTok.visible === true && attackerTok.mesh.visible === true && attackerTok.mesh.renderable === true;
    if (!victimOk || !atkOk) {
      failures++;
      console.error(`FAIL attacker-dash: victim(v=${token.visible} m=${token.mesh.visible}/${token.mesh.renderable}) attacker(v=${attackerTok.visible} m=${attackerTok.mesh.visible}/${attackerTok.mesh.renderable})`);
    } else {
      console.log('OK   attacker-dash            victim and attacker both restored');
    }
    if (tickers.length) { console.error('     ticker not removed!'); failures++; }
  } catch (e) {
    failures++;
    console.error('FAIL attacker-dash:', e.message, '\n', e.stack?.split('\n').slice(0, 4).join('\n'));
  }
}

/* Weapon-specific finisher matching checks across all 8 weapon families (36 finishers) */
if (hasPlus) {
  try {
    const { getThrownWeaponKind } = await import(`${root}/plus/scripts/cut-ins/finishers/weapon-match.mjs`);
    const api = globalThis.showstopper?.finishers;

    const SWORD_POOL = ['slashing-finisher', 'starward-finisher', 'sword-cross-finisher', 'sword-judgment-finisher', 'sword-sever-finisher'];
    const FAST_BLADE_POOL = ['flurry-finisher', 'dagger-backstab-finisher', 'dagger-eviscerate-finisher'];
    const AXE_POOL = ['executioner-finisher', 'axe-behead-finisher', 'axe-cleave-finisher'];
    const THROWN_POOL = ['thrown-impale-finisher', 'thrown-barrage-finisher'];
    const BOW_POOL = ['volley-finisher', 'bow-pierce-finisher', 'bow-rain-finisher'];
    const PISTOL_POOL = ['deadeye-finisher', 'pistol-ricochet-finisher', 'pistol-gunfu-finisher'];
    const SHOTGUN_POOL = ['buckshot-finisher'];
    const RIFLE_POOL = ['sniper-finisher', 'rifle-burst-finisher'];

    const assertExactPool = (label, weapon, expected) => {
      const actual = (api?.getByWeapon?.(weapon) ?? []).map(f => f.id);
      const aSorted = [...actual].sort().join(',');
      const eSorted = [...expected].sort().join(',');
      if (aSorted !== eSorted) {
        throw new Error(`${label} pool mismatch: expected [${eSorted}], got [${aSorted}]`);
      }
    };

    // 5 swords: 1H, versatile, finesse, and 2H swords all match the 5-sword pool
    for (const [label, w] of [
      ['shortsword', { baseItem: 'shortsword', props: ['fin', 'lgt'] }],
      ['longsword', { baseItem: 'longsword', props: ['ver'] }],
      ['rapier', { baseItem: 'rapier', props: ['fin'] }],
      ['scimitar', { baseItem: 'scimitar', props: ['fin', 'lgt'] }],
      ['katana', { baseItem: 'katana', props: ['fin', 'ver'] }],
      ['greatsword', { baseItem: 'greatsword', props: ['hvy', 'two'] }],
      ['claymore', { baseItem: 'claymore', props: ['hvy', 'two'] }]
    ]) {
      assertExactPool(label, w, SWORD_POOL);
    }

    // 3 fast blades: daggers & generic finesse/light melee (non-sword, non-axe, non-thrown)
    for (const [label, w] of [
      ['dagger', { baseItem: 'dagger', props: ['fin', 'lgt', 'thr'] }],
      ['kukri', { baseItem: 'kukri', props: ['fin', 'lgt'] }],
      ['finesseTag', { baseItem: '', typeValue: 'martialM', props: ['fin'] }],
      ['lightTag', { baseItem: '', typeValue: 'simpleM', props: ['lgt'] }]
    ]) {
      assertExactPool(label, w, FAST_BLADE_POOL);
    }

    // 3 axes: battleaxe, greataxe, melee handaxe, halberd
    for (const [label, w] of [
      ['battleaxe', { baseItem: 'battleaxe', typeValue: 'martialM', props: ['ver'] }],
      ['greataxe', { baseItem: 'greataxe', props: ['two', 'hvy'] }],
      ['handaxe', { baseItem: 'handaxe', props: ['lgt', 'thr'] }],
      ['halberd', { baseItem: 'halberd', props: ['hvy', 'rch', 'two'] }]
    ]) {
      assertExactPool(label, w, AXE_POOL);
    }

    // Heavy non-sword non-axe two-handed melee -> executioner-finisher
    assertExactPool('twoHandTag', { baseItem: '', typeValue: 'martialM', props: ['two'] }, ['executioner-finisher']);
    assertExactPool('heavyTag', { baseItem: '', typeValue: 'martialM', props: ['hvy'] }, ['executioner-finisher']);

    // Generic piercing melee (spear) & plain bludgeoning (mace)
    assertExactPool('meleeSpear', { baseItem: 'spear', typeValue: 'simpleM', props: ['thr', 'ver'] }, ['piercing-finisher']);
    assertExactPool('mace', { baseItem: 'mace', typeValue: 'simpleM', props: [] }, []);

    // 2 thrown: thrown attackMode overrides melee predicates; inherently thrown weapons always match thrown
    for (const [label, w, expectedKind] of [
      ['thrownHandaxe', { baseItem: 'handaxe', props: ['lgt', 'thr'], attackMode: 'thrown' }, 'axe'],
      ['thrownDagger', { baseItem: 'dagger', props: ['fin', 'lgt', 'thr'], attackMode: 'thrown' }, 'dagger'],
      ['thrownSpear', { baseItem: 'spear', props: ['thr', 'ver'], attackMode: 'thrown' }, 'spear'],
      ['javelin', { baseItem: 'javelin', props: ['thr'] }, 'javelin'],
      ['dart', { baseItem: 'dart', typeValue: 'simpleR', props: ['fin', 'thr'] }, 'dart'],
      ['thrownTrident', { baseItem: 'trident', props: ['thr', 'ver'], isThrown: true }, 'trident'],
      ['thrownHammer', { baseItem: 'lighthammer', props: ['lgt', 'thr'], attackMode: 'thrown' }, 'hammer'],
      ['shuriken', { baseItem: 'shuriken', props: ['thr'] }, 'shuriken']
    ]) {
      assertExactPool(label, w, THROWN_POOL);
      const kind = getThrownWeaponKind(w);
      if (kind !== expectedKind) {
        throw new Error(`getThrownWeaponKind(${label}) expected '${expectedKind}', got '${kind}'`);
      }
    }

    // 3 bows/crossbows
    for (const [label, w] of [
      ['longbow', { baseItem: 'longbow', typeValue: 'martialR', props: ['amm', 'hvy', 'two'] }],
      ['heavycrossbow', { baseItem: 'heavycrossbow', typeValue: 'martialR', props: ['amm', 'hvy', 'lod', 'two'] }],
      ['bowTag', { baseItem: '', typeValue: 'martialR', props: ['amm', 'two'] }]
    ]) {
      assertExactPool(label, w, BOW_POOL);
    }

    // 3 pistols
    for (const [label, w] of [
      ['pistol', { baseItem: 'pistol', typeValue: 'martialR', props: ['amm', 'lod', 'fir'] }],
      ['revolver', { baseItem: 'revolver', typeValue: 'martialR', props: ['amm', 'rel'] }],
      ['pistolTag', { baseItem: '', typeValue: 'martialR', props: ['fir', 'amm'] }]
    ]) {
      assertExactPool(label, w, PISTOL_POOL);
    }

    // 1 shotgun
    for (const [label, w] of [
      ['shotgun', { baseItem: 'shotgun', typeValue: 'martialR', props: ['amm', 'two', 'fir'] }],
      ['blunderbuss', { baseItem: 'blunderbuss', typeValue: 'martialR', props: ['amm', 'two'] }],
      ['scatterTag', { baseItem: '', typeValue: 'martialR', props: ['fir', 'sct', 'two'] }]
    ]) {
      assertExactPool(label, w, SHOTGUN_POOL);
    }

    // 2 rifles
    for (const [label, w] of [
      ['huntingRifle', { baseItem: 'huntingRifle', typeValue: 'martialR', props: ['amm', 'two', 'fir'] }],
      ['musket', { baseItem: 'musket', typeValue: 'martialR', props: ['amm', 'lod', 'two'] }],
      ['rifleTag', { baseItem: '', typeValue: 'martialR', props: ['fir', 'two'] }]
    ]) {
      assertExactPool(label, w, RIFLE_POOL);
    }

    console.log('OK   weapon-matching          all 8 weapon families & thrown kinds match cleanly by D&D 5e tags');

    // Massive fall-damage instant-death check (`curHP + maxHP`, respecting temp HP & dnd5e falling markers)
    const { isInstantFallKill, damagesHaveFalling, rollsHaveFalling, FALL_FINISHER_ID } = await import(`${root}/plus/scripts/animations/auto-finisher.mjs`);
    if (FALL_FINISHER_ID !== 'fall-finisher' || !classes.some(c => c.id === 'fall-finisher')) {
      throw new Error('fall-finisher not registered');
    }
    if (!isInstantFallKill(15, 20, 0, 35)) throw new Error('expected instant fall kill at exact curHP + maxHP (35)');
    if (!isInstantFallKill(15, 20, 5, 40)) throw new Error('expected instant fall kill with temp HP (40 - 5 >= 35)');
    if (isInstantFallKill(15, 20, 5, 39)) throw new Error('temp HP should absorb damage below instant-death threshold');
    if (isInstantFallKill(15, 20, 0, 34)) throw new Error('damage below curHP + maxHP must NOT trigger instant fall kill');
    if (isInstantFallKill(0, 20, 0, 40)) throw new Error('already-0-HP actor must NOT re-trigger instant fall kill');
    if (!damagesHaveFalling([{ type: 'bludgeoning', value: 42, properties: new Set(['falling']) }])) {
      throw new Error('damagesHaveFalling failed on Set(["falling"])');
    }
    if (damagesHaveFalling([{ type: 'bludgeoning', value: 42, properties: new Set(['mgc']) }])) {
      throw new Error('damagesHaveFalling false positive on non-falling damage');
    }
    if (!rollsHaveFalling([{ options: { properties: ['falling'], type: 'bludgeoning' } }])) {
      throw new Error('rollsHaveFalling failed on falling roll');
    }
    console.log('OK   fall-instant-death       massive fall damage (curHP + maxHP) detection verified');
  } catch (e) {
    failures++;
    console.error('FAIL weapon-matching:', e.message);
  }
}

/* REGRESSION for CHOREOGRAPHY SEED: execute() mints a seed and broadcasts it in
   the showFinisher payload — the runner seeds _rng (blood/rng Rng), so two runs
   with the SAME seed produce an identical sequence of ctx.rand/chance/pick calls
   (giving all players pixel-identical scatter). Different seeds diverge. */
{
  const { FinisherRunner } = await import(`${root}/scripts/cut-ins/finishers/finisher-engine.mjs`);
  const seqs = [];
  let cur = null;
  const orig = {
    rand: FinisherRunner.prototype.rand,
    chance: FinisherRunner.prototype.chance,
    pick: FinisherRunner.prototype.pick
  };
  try {
    FinisherRunner.prototype.rand = function (a, b) { const v = orig.rand.call(this, a, b); cur.push(v); return v; };
    FinisherRunner.prototype.chance = function (p2) { const v = orig.chance.call(this, p2); cur.push(v); return v; };
    FinisherRunner.prototype.pick = function (a) { const v = orig.pick.call(this, a); cur.push(v); return v; };
    const cls0 = classes.find(c => c.id === 'slashing-finisher') ?? classes[0];
    for (const seed of [4242, 4242, 99]) {
      cur = []; seqs.push(cur);
      token.destroyed = false; token.visible = true;
      token.mesh.visible = true; token.mesh.renderable = true;
      await cls0.runLocal({
        id: cls0.id, tokenIds: [token.id], seed,
        options: { intensity: 1, camera: false, removeAfter: false, preview: true }
      });
      for (let i = 0; i < 30 && tickers.length; i++) await new Promise(r => setTimeout(r, 2));
    }
  } finally {
    Object.assign(FinisherRunner.prototype, orig);
  }
  token.destroyed = false; token.visible = true;
  token.mesh.visible = true; token.mesh.renderable = true;
  const same = JSON.stringify(seqs[0]) === JSON.stringify(seqs[1]);
  const diff = JSON.stringify(seqs[0]) !== JSON.stringify(seqs[2]);
  if (!seqs[0].length || !same || !diff) {
    failures++;
    console.error(`FAIL seed-determinism: draws=${seqs.map(s => s.length).join('/')} same=${same} diff=${diff}`);
  } else {
    console.log(`OK   seed-determinism       ${seqs[0].length} draws: same seed identical, other seed differs`);
  }
}

if (syntheticFinisherRegistered) {
  mod.unregisterFinisher('ci-synthetic-finisher');
}

// 7) Public Extension API: declarative intros/openings/endings/finishers + custom categories + playActorIntro
{
  try {
    const api = mod.buildCutInsAPI();
    const events = [];

    // Custom category tab sorted between openings (20) and endings (30)
    api.registerCategory({
      id: 'transitions',
      label: 'Transitions',
      icon: 'fa-solid fa-hourglass-half',
      order: 25,
      hideWhenEmpty: true
    });
    const cats = api.getCategories().map(c => c.id);
    const openIdx = cats.indexOf('openings');
    const transIdx = cats.indexOf('transitions');
    const endIdx = cats.indexOf('endings');
    if (!(openIdx >= 0 && openIdx < transIdx && transIdx < endIdx)) {
      throw new Error(`custom category order wrong: ${cats.join(', ')}`);
    }

    // Declarative intro effect with settings, prepare, render, and playActorIntro
    api.registerIntro({
      id: 'ext-test-intro',
      name: 'Extension Intro',
      description: 'Test declarative intro',
      order: -10,
      settings: [
        { name: 'accent', type: 'color', label: 'Accent', default: '#123456' }
      ],
      async prepare({ actor, settings }) {
        return { tag: `${actor.name}:${settings.accent}` };
      },
      async render(payload, ctx) {
        const ok = await ctx.wait(5);
        events.push(`intro:${payload.tag}:ok=${ok}`);
      }
    });

    const introsOrder = api.getByCategory('introductions').map(e => e.id);
    if (introsOrder[0] !== 'ext-test-intro') {
      throw new Error(`order=-10 intro did not sort first: ${introsOrder[0]}`);
    }

    const fakeActor = {
      id: 'actor-ext-1',
      name: 'Lord Soth',
      img: 'soth.webp',
      type: 'npc',
      system: { details: { biography: { value: '<em>Death Knight</em> Dark champion.' }, cr: 17 } },
      getFlag: (scope, key) => (scope === 'showstopper' && key === 'introEffectId' ? 'ext-test-intro' : null)
    };

    await api.playActorIntro(fakeActor, { localOnly: true });
    if (!events.includes('intro:Lord Soth:#123456:ok=true')) {
      throw new Error(`playActorIntro did not run ext-test-intro: ${JSON.stringify(events)}`);
    }

    // Declarative opening: abort when prepare() === null, and run normally otherwise
    api.registerOpening({
      id: 'ext-test-opening',
      name: 'Act Card',
      async prepare({ options }) {
        if (options.cancel) return null;
        return { act: options.act ?? 'ACT I' };
      },
      async render(payload) {
        events.push(`opening:${payload.act}`);
      }
    });
    const cancelledRes = await api.play('ext-test-opening', { cancel: true, localOnly: true });
    if (cancelledRes !== null || events.some(e => e.startsWith('opening:'))) {
      throw new Error('cancelled prepare() should abort render()');
    }
    await api.play('ext-test-opening', { act: 'ACT IV', localOnly: true });
    if (!events.includes('opening:ACT IV')) {
      throw new Error(`opening did not receive prepared payload: ${JSON.stringify(events)}`);
    }

    // Declarative finisher via generic register()
    const finCls = api.register({
      id: 'ext-test-finisher',
      category: 'finishers',
      name: 'Radiant Burst',
      damageType: 'radiant',
      settings: [{ name: 'beamCount', type: 'number', label: 'Beams', default: 7 }]
    });
    if (finCls.getName() !== 'Radiant Burst' || finCls.getDefaultSettings().beamCount !== 7) {
      throw new Error('declarative finisher metadata/settings mismatch');
    }

    // Clean up registry
    if (!api.unregister('ext-test-intro') || !api.unregister('ext-test-opening') || !api.unregister('ext-test-finisher')) {
      throw new Error('unregister returned false');
    }
    if (!api.unregisterCategory('transitions') || api.unregisterCategory('introductions')) {
      throw new Error('category unregister guard failed (builtin must be protected)');
    }

    console.log('OK   extension-api          declarative intros/openings/finishers + custom categories + playActorIntro');
  } catch (e) {
    failures++;
    console.error('FAIL extension-api:', e.message);
  }
}

// 8) Regressions for audit fixes: photosensitiveMode, empty-fade skip, bloodDisabled/color helpers,
//    natural/unarmed exclusion, elemental auto-match priority, unique icons, and piercing lockRotation
{
  try {
    const { FinisherRunner, Ease } = await import(`${root}/scripts/cut-ins/finishers/finisher-engine.mjs`);
    const { sequencerShake } = await import(`${root}/scripts/cut-ins/finishers/finisher-integrations.mjs`);

    // 8a. photosensitiveMode suppresses screenFlash, shake, and sequencerShake
    globalThis.canvas.photosensitiveMode = true;
    try {
      const r = new FinisherRunner({ effectId: 'photo-test', token, options: { intensity: 1, camera: false } });
      try {
        const sf = r.screenFlash({ color: '#ffffff', duration: 200, peak: 0.6 });
        if (sf !== null) throw new Error('screenFlash must return null in photosensitiveMode');
        r.shake({ duration: 200, strength: 25 });
        if (r._shake) throw new Error('shake must be suppressed in photosensitiveMode');
      } finally {
        r._halt();
      }
      if (sequencerShake({ duration: 200, strength: 20 }) !== false) {
        throw new Error('sequencerShake must return false in photosensitiveMode');
      }
    } finally {
      globalThis.canvas.photosensitiveMode = false;
    }

    // 8b. Empty 450ms fade skip when all capture sprites already have alpha <= 0.01
    //     (both direct children AND sprites wrapped inside nested PIXI.Containers)
    {
      const r = new FinisherRunner({ effectId: 'fade-skip-test', token, options: { intensity: 1, camera: false } });
      await r.run(async ctx => {
        const cap = ctx.capture({ cols: 2, rows: 2 });
        const wrap = new PIXI.Container();
        cap?.eachTile(t => {
          if (t.sprite) {
            t.sprite.alpha = 0;
            wrap.addChild(t.sprite);
          }
        });
        cap?.container.addChild(wrap);
      });
      if (r.clock >= 300) {
        throw new Error(`expected empty nested-container fade to be skipped (<300ms), got clock=${r.clock}ms`);
      }
    }

    // 8b2. TokenCapture.ghost({ circular: true }) Canvas2D radial mask + HiDPI resolution + no double-flip
    {
      const ops = [];
      const origCreate = globalThis.document.createElement;
      const origScaleX = token.document.texture.scaleX;
      const origBT = token.mesh.texture.baseTexture;
      const origFrame = token.mesh.texture.frame;
      try {
        token.document.texture.scaleX = -1;
        token.mesh.texture.baseTexture = {
          resolution: 2,
          resource: { source: { naturalWidth: 200, naturalHeight: 200, width: 200, height: 200 } }
        };
        token.mesh.texture.frame = new FakeRect(10, 20, 80, 80);
        globalThis.document.createElement = (tag) => {
          if (tag !== 'canvas') return origCreate(tag);
          const cv = {
            width: 0,
            height: 0,
            getContext: () => ({
              ...fakeCtx2d(),
              set globalCompositeOperation(v) { ops.push(['gco', v]); },
              scale(x, y) { ops.push(['scale', x, y]); },
              drawImage(...args) { ops.push(['drawImage', ...args.slice(1)]); },
              createRadialGradient(...args) { ops.push(['radial', ...args]); return { addColorStop: stub }; }
            })
          };
          return cv;
        };
        const r = new FinisherRunner({ effectId: 'ghost-mask-test', token, options: { intensity: 1, camera: false } });
        let ghostSprite = null;
        await r.run(async ctx => {
          const cap = ctx.capture({ cols: 2, rows: 2 });
          ghostSprite = cap?.ghost({ tint: 0xbbeeff, alpha: 0.8, circular: true });
          cap?.eachTile(t => { if (t.sprite) t.sprite.alpha = 0; });
        });
        if (!ghostSprite) throw new Error('circular ghost returned null');
        if (ghostSprite.scale.x < 0) throw new Error('circular ghost double-flipped scale.x after Canvas2D flip');
        const drawOp = ops.find(o => o[0] === 'drawImage');
        if (!drawOp || drawOp[1] !== 20 || drawOp[2] !== 40 || drawOp[3] !== 160 || drawOp[4] !== 160) {
          throw new Error(`circular ghost did not scale frame by baseTexture.resolution: ${JSON.stringify(drawOp)}`);
        }
        if (!ops.some(o => o[0] === 'gco' && o[1] === 'destination-in')) {
          throw new Error('circular ghost did not apply destination-in radial mask');
        }
        if (!ghostSprite.texture?.destroyed) {
          throw new Error('circular ghost masked texture was not destroyed on cleanup');
        }
      } finally {
        globalThis.document.createElement = origCreate;
        token.document.texture.scaleX = origScaleX;
        token.mesh.texture.baseTexture = origBT;
        token.mesh.texture.frame = origFrame;
      }
    }

    if (hasPlus) {
      // 8c. Unique icons across all 36 built-in Plus finishers
      const icons = new Map();
      for (const cls of classes) {
        if (icons.has(cls.icon)) {
          throw new Error(`duplicate finisher icon '${cls.icon}' on ${icons.get(cls.icon)} and ${cls.id}`);
        }
        icons.set(cls.icon, cls.id);
      }
      if (icons.size !== 36) {
        throw new Error(`expected 36 unique finisher icons, got ${icons.size}`);
      }

      // 8d. bloodDisabled & non-red blood helpers
      const {
        isBloodDisabled,
        resolveTokenBloodPalette,
        bloodParticleTints,
        jb2aBloodSplash,
        jb2aBloodImpact
      } = await import(`${root}/plus/scripts/cut-ins/finishers/helpers.mjs`);

      const bloodlessTok = {
        document: {
          flags: { showstopper: { bloodDisabled: true } },
          getFlag: (ns, k) => (ns === 'showstopper' && k === 'bloodDisabled' ? true : undefined)
        }
      };
      if (!isBloodDisabled(bloodlessTok)) throw new Error('isBloodDisabled did not detect bloodDisabled=true');
      const palOff = resolveTokenBloodPalette(bloodlessTok);
      if (!palOff.disabled) throw new Error('palette.disabled should be true');
      if (jb2aBloodSplash(palOff, { at: { x: 0, y: 0 } }) !== null) {
        throw new Error('jb2aBloodSplash must return null when bloodDisabled');
      }
      const impOff = jb2aBloodImpact(palOff, { at: { x: 0, y: 0 } });
      if (impOff.file.includes('dark_red')) {
        throw new Error(`jb2aBloodImpact leaked red clip when bloodDisabled: ${impOff.file}`);
      }
      const tintsOff = bloodParticleTints(palOff);
      if (tintsOff.includes(palOff.base)) {
        throw new Error('bloodParticleTints must not emit blood.base when bloodDisabled');
      }

      // Non-red blood (e.g. green ooze) uses grey splash + hex6 tint
      const origBlood = globalThis.showstopper.blood;
      try {
        globalThis.showstopper.blood = { tokenColor: () => ({ r: 40, g: 210, b: 60, a: 0.9 }) };
        const greenPal = resolveTokenBloodPalette({ document: {} });
        if (greenPal.isRed || greenPal.hex6 !== '#28d23c') {
          throw new Error(`green blood palette mismatch: ${JSON.stringify(greenPal)}`);
        }
        const greenSplash = jb2aBloodSplash(greenPal, { side: true });
        if (!greenSplash || greenSplash.file !== 'jb2a.liquid.splash_side.grey' || greenSplash.tint !== '#28d23c') {
          throw new Error(`non-red JB2A splash mismatch: ${JSON.stringify(greenSplash)}`);
        }
      } finally {
        globalThis.showstopper.blood = origBlood;
      }

      // 8e. Natural/unarmed/improvised attacks must NOT match blade-based FlurryFinisher
      const { isOneHandedOrDualMelee } = await import(`${root}/plus/scripts/cut-ins/finishers/weapon-match.mjs`);
      for (const nonBlade of [
        { typeValue: 'natural', name: 'Claw' },
        { typeValue: 'unarmed', name: 'Unarmed Strike' },
        { typeValue: 'improv', name: 'Broken Bottle' }
      ]) {
        if (isOneHandedOrDualMelee(nonBlade)) {
          throw new Error(`non-blade weapon matched flurry: ${JSON.stringify(nonBlade)}`);
        }
      }

      // 8f. Strict weapon priority over elemental/magical damage overlays, anti-repeat randomized
      //     pool selection, and 1-to-1 sequential magic finisher mapping for all 10 non-physical types.
      const { _pickAutoFinisherId, rankFinishersForDamage } = await import(`${root}/plus/scripts/animations/auto-finisher.mjs`);
      const swordSet = new Set(['slashing-finisher', 'starward-finisher', 'sword-cross-finisher', 'sword-judgment-finisher', 'sword-sever-finisher']);
      const fastBladeSet = new Set(['flurry-finisher', 'dagger-backstab-finisher', 'dagger-eviscerate-finisher']);
      const axeSet = new Set(['executioner-finisher', 'axe-behead-finisher', 'axe-cleave-finisher']);
      const thrownSet = new Set(['thrown-impale-finisher', 'thrown-barrage-finisher']);
      const bowSet = new Set(['volley-finisher', 'bow-pierce-finisher', 'bow-rain-finisher']);
      const pistolSet = new Set(['deadeye-finisher', 'pistol-ricochet-finisher', 'pistol-gunfu-finisher']);
      const rifleSet = new Set(['sniper-finisher', 'rifle-burst-finisher']);

      const pistolCtx = { baseItem: 'pistol', props: ['fir', 'amm', 'lod'] };
      const firePistol = _pickAutoFinisherId(['fire'], pistolCtx);
      const firePiercingPistol = _pickAutoFinisherId(['fire', 'piercing'], { baseItem: 'pistol', props: ['fir', 'amm'] });
      const fireShotgun = _pickAutoFinisherId(['fire'], { baseItem: 'shotgun', props: ['fir', 'sct'] });
      const lightningRifle = _pickAutoFinisherId(['lightning'], { baseItem: 'rifle', props: ['fir', 'two'] });
      const frostBow = _pickAutoFinisherId(['cold', 'piercing'], { baseItem: 'longbow', props: ['amm', 'two'] });
      const flameLongsword = _pickAutoFinisherId(['fire', 'slashing'], { baseItem: 'longsword', props: ['ver'] });
      const smiteGreatsword = _pickAutoFinisherId(['radiant', 'slashing'], { baseItem: 'greatsword', props: ['two', 'hvy'] });
      const fireBattleaxe = _pickAutoFinisherId(['fire', 'slashing'], { baseItem: 'battleaxe', props: ['ver'] });
      const poisonDagger = _pickAutoFinisherId(['poison', 'piercing'], { baseItem: 'dagger', props: ['fin', 'lgt', 'thr'] });
      const fireThrownAxe = _pickAutoFinisherId(['fire', 'slashing'], { baseItem: 'handaxe', props: ['lgt', 'thr'], attackMode: 'thrown' });
      const poisonDart = _pickAutoFinisherId(['poison', 'piercing'], { baseItem: 'dart', typeValue: 'simpleR', props: ['fin', 'thr'] });
      const fireSpear = _pickAutoFinisherId(['fire', 'piercing'], { baseItem: 'spear', props: ['thr', 'ver'] });
      const clawSlash = _pickAutoFinisherId(['slashing'], { typeValue: 'natural', damageTypes: ['slashing'] });

      if (!pistolSet.has(firePistol)) throw new Error(`Fire pistol expected pistol pool, got ${firePistol}`);
      if (!pistolSet.has(firePiercingPistol)) throw new Error(`Fire+piercing pistol expected pistol pool, got ${firePiercingPistol}`);
      if (fireShotgun !== 'buckshot-finisher') throw new Error(`Fire shotgun expected buckshot-finisher, got ${fireShotgun}`);
      if (!rifleSet.has(lightningRifle)) throw new Error(`Lightning rifle expected rifle pool, got ${lightningRifle}`);
      if (!bowSet.has(frostBow)) throw new Error(`Frost bow expected bow pool, got ${frostBow}`);
      if (!swordSet.has(flameLongsword)) throw new Error(`Flame Tongue expected sword pool, got ${flameLongsword}`);
      if (!swordSet.has(smiteGreatsword)) throw new Error(`Divine Smite greatsword expected sword pool, got ${smiteGreatsword}`);
      if (!axeSet.has(fireBattleaxe)) throw new Error(`Fire battleaxe expected axe pool, got ${fireBattleaxe}`);
      if (!fastBladeSet.has(poisonDagger)) throw new Error(`Poison dagger expected fast-blade pool, got ${poisonDagger}`);
      if (!thrownSet.has(fireThrownAxe)) throw new Error(`Fire thrown handaxe expected thrown pool, got ${fireThrownAxe}`);
      if (!thrownSet.has(poisonDart)) throw new Error(`Poison dart expected thrown pool, got ${poisonDart}`);
      if (fireSpear !== 'piercing-finisher') throw new Error(`Fire melee spear expected piercing-finisher, got ${fireSpear}`);
      if (clawSlash !== 'slashing-finisher') throw new Error(`Natural claw expected slashing-finisher, got ${clawSlash}`);

      // Randomized anti-repeat selection across multi-finisher pools
      for (const [label, dmg, w, pool] of [
        ['pistol', ['fire'], pistolCtx, pistolSet],
        ['sword', ['slashing'], { baseItem: 'longsword', props: ['ver'] }, swordSet],
        ['thrown', ['piercing'], { baseItem: 'javelin', props: ['thr'] }, thrownSet]
      ]) {
        let prev = null;
        const seen = new Set();
        for (let i = 0; i < 10; i++) {
          const picked = _pickAutoFinisherId(dmg, w);
          if (!pool.has(picked)) throw new Error(`anti-repeat ${label} leaked outside pool: ${picked}`);
          if (picked === prev) throw new Error(`anti-repeat ${label} repeated '${picked}' consecutively`);
          prev = picked;
          seen.add(picked);
        }
        if (seen.size < 2) throw new Error(`anti-repeat ${label} did not vary across 10 picks`);
      }

      // All 10 non-physical damage types map 1-to-1 to their sequential=true magic finisher
      const MAGIC_MAP = {
        fire: 'fire-finisher',
        cold: 'cold-finisher',
        lightning: 'lightning-finisher',
        thunder: 'thunder-finisher',
        acid: 'acid-finisher',
        poison: 'poison-finisher',
        force: 'force-finisher',
        radiant: 'smite-finisher',
        necrotic: 'soul-finisher',
        psychic: 'singularity-finisher'
      };
      for (const [dt, expectedId] of Object.entries(MAGIC_MAP)) {
        const picked = _pickAutoFinisherId([dt], null);
        if (picked !== expectedId) {
          throw new Error(`Magic damage '${dt}' expected '${expectedId}', got '${picked}'`);
        }
        const cls = classes.find(c => c.id === expectedId);
        if (!cls || cls.sequential !== true) {
          throw new Error(`Magic finisher '${expectedId}' must have static sequential === true`);
        }
      }
      const magicIdSet = new Set(Object.values(MAGIC_MAP));
      for (const cls of classes) {
        if (!magicIdSet.has(cls.id) && cls.sequential === true) {
          throw new Error(`Non-magic finisher '${cls.id}' must NOT set sequential === true`);
        }
      }

      const pistolRank = rankFinishersForDamage(['fire'], { baseItem: 'pistol', props: ['fir', 'amm'] });
      if (!pistolRank.recommendedIds.slice(0, 3).every(id => pistolSet.has(id))) {
        throw new Error(`Ranking for fire pistol expected all 3 pistol finishers first, got ${pistolRank.recommendedIds.slice(0, 4).join(',')}`);
      }
      const flameRank = rankFinishersForDamage(['fire', 'slashing'], { baseItem: 'longsword', props: ['ver'] });
      if (!flameRank.recommendedIds.slice(0, 5).every(id => swordSet.has(id))) {
        throw new Error(`Ranking for Flame Tongue expected all 5 sword finishers first, got ${flameRank.recommendedIds.slice(0, 6).join(',')}`);
      }

      // 8f-bis. Auto-finisher picker candidate pools, prompt user routing, and all 36 Canvas2D preview scenes.
      const { collectAutoFinisherCandidates, resolvePromptUserId } = await import(`${root}/plus/scripts/animations/auto-finisher.mjs`);
      const poolChecks = [
        ['swords', ['slashing'], { baseItem: 'longsword', props: ['ver'] }, 5],
        ['daggers', ['piercing'], { baseItem: 'dagger', props: ['fin', 'lgt', 'thr'] }, 3],
        ['axes', ['slashing'], { baseItem: 'battleaxe', props: ['ver'] }, 3],
        ['bows', ['piercing'], { baseItem: 'longbow', props: ['amm', 'two'] }, 3],
        ['pistols', ['piercing'], { baseItem: 'pistol', props: ['fir', 'amm'] }, 3],
        ['rifles', ['piercing'], { baseItem: 'rifle', props: ['fir', 'two'] }, 2],
        ['thrown', ['piercing'], { baseItem: 'javelin', props: ['thr'] }, 2],
        ['shotgun', ['piercing'], { baseItem: 'shotgun', props: ['fir', 'sct'] }, 1],
        ['fire', ['fire'], null, 1]
      ];
      for (const [label, dmg, w, expectedLen] of poolChecks) {
        const list = collectAutoFinisherCandidates(dmg, w);
        if (list.length !== expectedLen) {
          throw new Error(`collectAutoFinisherCandidates(${label}) expected ${expectedLen}, got ${list.length}: ${list.join(',')}`);
        }
      }

      const prevUsers = globalThis.game.users;
      try {
        const gmUser = { id: 'gm1', isGM: true, active: true };
        const p1 = { id: 'p1', isGM: false, active: true, character: { id: 'heroA' } };
        const p2 = { id: 'p2', isGM: false, active: true, character: { id: 'heroB' } };
        const pOffline = { id: 'p3', isGM: false, active: false, character: { id: 'heroA' } };
        const mockUsers = [gmUser, p1, p2, pOffline];
        mockUsers.activeGM = gmUser;
        globalThis.game.users = mockUsers;

        const heroActor = {
          id: 'heroA',
          testUserPermission: (u, lvl) => lvl === 'OWNER' && (u.id === 'p1' || u.id === 'p2' || u.id === 'p3')
        };
        if (resolvePromptUserId({ actor: heroActor }, heroActor, 'p2') !== 'p2') {
          throw new Error('resolvePromptUserId should prefer initiating active non-GM owner');
        }
        if (resolvePromptUserId({ actor: heroActor }, heroActor, 'gm1') !== 'p1') {
          throw new Error('resolvePromptUserId should prefer active owner whose character matches attacker');
        }
        const npcActor = { id: 'npc1', testUserPermission: () => false };
        if (resolvePromptUserId({ actor: npcActor }, npcActor, 'p2') !== 'gm1') {
          throw new Error('resolvePromptUserId should fall back to activeGM for NPC attackers');
        }
        const offlineActor = {
          id: 'heroOffline',
          testUserPermission: (u, lvl) => lvl === 'OWNER' && u.id === 'p3'
        };
        if (resolvePromptUserId({ actor: offlineActor }, offlineActor, null) !== 'gm1') {
          throw new Error('resolvePromptUserId should fall back to activeGM when owner is offline');
        }
      } finally {
        globalThis.game.users = prevUsers;
      }

      const { FINISHER_CLIP_WINDOWS, getFinisherClipWindow } = await import(`${root}/plus/scripts/animations/finisher-preview-renderer.mjs`);
      for (const cls of classes) {
        if (!FINISHER_CLIP_WINDOWS[cls.id]) {
          throw new Error(`Missing FINISHER_CLIP_WINDOWS entry for registered finisher '${cls.id}'`);
        }
        const w = getFinisherClipWindow(cls.id);
        if (!(w.endMs > w.startMs && w.speed > 0)) {
          throw new Error(`Invalid clip window for '${cls.id}': ${JSON.stringify(w)}`);
        }
      }
      const fallbackWin = getFinisherClipWindow('custom-third-party-finisher');
      if (!(fallbackWin.endMs > fallbackWin.startMs && fallbackWin.speed > 0)) {
        throw new Error(`Invalid fallback clip window: ${JSON.stringify(fallbackWin)}`);
      }

      // Run real FinisherRunner in offscreenPreview sandbox mode for representative finishers
      const sandboxIds = ['slashing-finisher', 'deadeye-finisher', 'pistol-ricochet-finisher', 'sniper-finisher', 'fire-finisher'];
      const origStageX = canvas.stage.pivot.x;
      const origStageY = canvas.stage.pivot.y;
      const origVis = token.visible;
      const origMeshVis = token.mesh.visible;
      for (const sid of sandboxIds) {
        const cls = classes.find((c) => c.id === sid);
        if (!cls) throw new Error(`Sandbox test missing finisher '${sid}'`);
        const stageContainer = new PIXI.Container();
        const vicProxy = {
          _ssSandbox: true,
          id: `sb-vic-${sid}`,
          name: 'Dummy',
          actor: token.actor,
          document: { ...token.document, update: async () => {}, delete: async () => {} },
          center: { x: 236, y: 174 },
          bounds: { x: 186, y: 124, width: 100, height: 100 },
          w: 100,
          h: 100,
          visible: true,
          renderable: true,
          isVisible: true,
          destroyed: false,
          mesh: token.mesh
        };
        const atkProxy = {
          _ssSandbox: true,
          id: `sb-atk-${sid}`,
          name: 'Hero',
          actor: attackerTok.actor,
          document: { ...attackerTok.document, update: async () => {}, delete: async () => {} },
          center: { x: 116, y: 196 },
          bounds: { x: 66, y: 146, width: 100, height: 100 },
          w: 100,
          h: 100,
          visible: true,
          renderable: true,
          isVisible: true,
          destroyed: false,
          mesh: attackerTok.mesh
        };
        const runner = new FinisherRunner({
          effectId: sid,
          token: vicProxy,
          seed: 1337,
          options: {
            offscreenPreview: true,
            preview: true,
            camera: false,
            cinematic: false,
            bars: false,
            hideUi: false,
            removeAfter: false,
            hideAfter: false,
            baseGrid: 100,
            stageContainer,
            shakeTarget: stageContainer,
            sandboxRect: vicProxy.bounds,
            attackerToken: sid === 'fire-finisher' ? null : atkProxy
          }
        });
        const silentCls = Object.create(cls);
        silentCls.getSoundVolume = () => 0;
        silentCls.getSoundPath = () => null;
        silentCls.applyRingOnly = async () => {};
        silentCls.applyFrozenTint = async () => {};
        const playP = Promise.resolve().then(() => cls.play.call(silentCls, runner)).catch(() => {});
        await Promise.resolve();
        for (let step = 0; step < 30; step++) {
          runner.stepSandbox(35);
          if (step % 5 === 0) await Promise.resolve();
        }
        runner._halt();
        await playP;
        if (runner._timers.size !== 0 || runner._tweens.size !== 0 || runner._transients.size !== 0) {
          throw new Error(`Sandbox '${sid}' leaked state after _halt(): timers=${runner._timers.size} tweens=${runner._tweens.size} transients=${runner._transients.size}`);
        }
        if (token.visible !== origVis || token.mesh.visible !== origMeshVis) {
          throw new Error(`Sandbox '${sid}' hid live scene token`);
        }
        if (canvas.stage.pivot.x !== origStageX || canvas.stage.pivot.y !== origStageY) {
          throw new Error(`Sandbox '${sid}' mutated canvas.stage.pivot`);
        }
      }

      // 8f-ter. Pre-damage / post-reaction interception for native applyDamage and midi-qol callDamageHooksAndMacros
      {
        const {
          _interceptActorApplyDamage,
          _interceptMidiDamageHooks,
          _setPickerRequesterForTest,
          isPlayerOwnedTarget
        } = await import(`${root}/plus/scripts/animations/auto-finisher.mjs`);

        const prevFinishers = globalThis.showstopper.finishers;
        const prevSdk = globalThis.showstopper.sdk;
        const prevUsers = globalThis.game.users;
        const prevUser = globalThis.game.user;
        const prevMidi = globalThis.MidiQOL;
        const prevModulesGet = globalThis.game.modules?.get;
        const prevTokensGet = canvas.tokens.get;
        const prevTokensPlaceables = canvas.tokens.placeables;
        const prevScene = canvas.scene;
        const prevFromUuidSync = globalThis.fromUuidSync;
        const prevConfig = globalThis.CONFIG;
        const prevAttackSdk = globalThis.showstopper.attackSdk;
        const prevHooksListeners = globalThis.Hooks?._listeners;

        const playCalls = [];
        const slashCls = { id: 'slashing-finisher', enabled: true, isAvailable: true, damageType: 'slashing', finisherGroup: 'physical', getName: () => 'Slashing' };
        const fireCls = { id: 'fire-finisher', enabled: true, isAvailable: true, damageType: 'fire', finisherGroup: 'elemental', sequential: true, getName: () => 'Fire' };
        const fakeApi = {
          get: (id) => (id === 'slashing-finisher' ? slashCls : id === 'fire-finisher' ? fireCls : null),
          getAll: () => [slashCls, fireCls],
          getByDamageType: (dt) => [slashCls, fireCls].filter((c) => c.damageType === dt),
          getByWeapon: () => [],
          isRunning: () => false,
          play: async (id, targets, opts) => { playCalls.push({ id, targetIds: targets.map((t) => t.id), opts }); }
        };
        const fakeSettings = { enabled: true, autoFinisher: true, autoFinisherMode: 'always', autoFinisherPicker: true };
        const mockAtkSdk = {
          isDnd5e: () => true,
          getAnimSettings: () => fakeSettings,
          shouldPlayAnimation: () => true,
          resolveAutoFinisherMode: () => 'always',
          waitAttackQueue: async () => {},
          setAutoFinisherAvailable: () => {}
        };
        const gmUser = { id: 'gm-pre', isGM: true, active: true };
        const mockUsers = [gmUser];
        mockUsers.activeGM = gmUser;

        const makeNpc = (id, hpVal) => {
          const actor = {
            id: `act-${id}`,
            uuid: `Actor.act-${id}`,
            type: 'npc',
            hasPlayerOwner: false,
            system: { attributes: { hp: { value: hpVal, max: 20, temp: 0, tempmax: 0, damage: 20 - hpVal } }, _source: { attributes: { hp: { tempmax: 0 } } } },
            getActiveTokens: () => [tok],
            calculateDamage: (dmgs) => {
              const list = Array.isArray(dmgs) ? dmgs.map((d) => ({ ...d })) : [];
              list.amount = list.reduce((s, d) => s + (Number(d?.value) || 0), 0);
              list.temp = 0;
              list.tempMax = 0;
              return list;
            }
          };
          actor.system._source = { attributes: { hp: { tempmax: 0 } } };
          const tok = {
            id,
            uuid: `Scene.s1.Token.${id}`,
            actor,
            destroyed: false,
            visible: true,
            document: { id, uuid: `Scene.s1.Token.${id}`, hidden: false, disposition: -1, actor },
            center: { x: 200, y: 200 }
          };
          tok.document.object = tok;
          return { actor, tok };
        };

        const mockMap = new Map();
        try {
          globalThis.showstopper.finishers = fakeApi;
          globalThis.showstopper.attackSdk = mockAtkSdk;
          if (globalThis.showstopper.sdk) globalThis.showstopper.sdk.attack = mockAtkSdk;
          globalThis.game.user = gmUser;
          globalThis.game.users = mockUsers;
          globalThis.MidiQOL = { configSettings: () => ({ autoApplyDamage: 'yesCard' }) };
          if (globalThis.game.modules) {
            globalThis.game.modules.get = (id) => (id === 'midi-qol' ? { active: true } : prevModulesGet?.call(globalThis.game.modules, id));
          }
          canvas.scene = { id: 's1', grid: { distance: 5 } };
          globalThis.CONFIG = prevConfig ?? { DND5E: { healingTypes: {} } };
          canvas.tokens.get = (id) => mockMap.get(id) ?? null;
          globalThis.fromUuidSync = (u) => {
            for (const t of mockMap.values()) {
              if (t.uuid === u) return t.document;
              if (t.actor?.uuid === u) return t.actor;
            }
            return prevFromUuidSync ? prevFromUuidSync(u) : null;
          };

          // Case 1: Native applyDamage — pick finisher
          {
            playCalls.length = 0;
            mockMap.clear();
            const { actor, tok } = makeNpc('pre-pick-1', 8);
            mockMap.set(tok.id, tok);
            canvas.tokens.placeables = [tok];
            let wrappedCalls = 0;
            let hpDuringPicker = null;
            let pickerCalls = 0;
            _setPickerRequesterForTest(async () => {
              pickerCalls++;
              hpDuringPicker = actor.system.attributes.hp.value;
              return 'slashing-finisher';
            });
            const ret = await _interceptActorApplyDamage.call(
              actor,
              async () => { wrappedCalls++; return actor; },
              [{ value: 10, type: 'slashing' }],
              {}
            );
            if (pickerCalls !== 1 || hpDuringPicker !== 8) {
              throw new Error(`8f-ter case1 expected picker once at hp=8, got calls=${pickerCalls} hp=${hpDuringPicker}`);
            }
            if (wrappedCalls !== 0 || ret !== actor) {
              throw new Error(`8f-ter case1 expected wrapped skipped, got wrappedCalls=${wrappedCalls}`);
            }
            if (playCalls.length !== 1 || playCalls[0].id !== 'slashing-finisher' || playCalls[0].opts?.finalizeKill !== true) {
              throw new Error(`8f-ter case1 unexpected playCalls: ${JSON.stringify(playCalls)}`);
            }
          }

          // Case 2: Native applyDamage — cancel/timeout (null)
          {
            playCalls.length = 0;
            mockMap.clear();
            const { actor, tok } = makeNpc('pre-cancel-2', 8);
            mockMap.set(tok.id, tok);
            canvas.tokens.placeables = [tok];
            let wrappedOpts = null;
            _setPickerRequesterForTest(async () => null);
            await _interceptActorApplyDamage.call(
              actor,
              async (_dmgs, opts) => { wrappedOpts = opts; return actor; },
              [{ value: 10, type: 'slashing' }],
              { customFlag: 42 }
            );
            if (playCalls.length !== 0) {
              throw new Error(`8f-ter case2 cancel should not play finisher: ${JSON.stringify(playCalls)}`);
            }
            if (!wrappedOpts || wrappedOpts.skipAutoFinisher !== true || wrappedOpts.customFlag !== 42) {
              throw new Error(`8f-ter case2 expected wrapped called with skipAutoFinisher:true, got ${JSON.stringify(wrappedOpts)}`);
            }
          }

          // Case 3: Native applyDamage — non-lethal
          {
            playCalls.length = 0;
            mockMap.clear();
            const { actor, tok } = makeNpc('pre-nonlethal-3', 20);
            mockMap.set(tok.id, tok);
            canvas.tokens.placeables = [tok];
            let pickerCalls = 0;
            let wrappedCalls = 0;
            _setPickerRequesterForTest(async () => { pickerCalls++; return 'slashing-finisher'; });
            await _interceptActorApplyDamage.call(
              actor,
              async () => { wrappedCalls++; return actor; },
              [{ value: 10, type: 'slashing' }],
              {}
            );
            if (pickerCalls !== 0 || wrappedCalls !== 1 || playCalls.length !== 0) {
              throw new Error(`8f-ter case3 non-lethal failed: picker=${pickerCalls} wrapped=${wrappedCalls} play=${playCalls.length}`);
            }
          }

          // Case 4: Midi-QOL reaction saves target (e.g. Death Ward sets newHP=1)
          {
            playCalls.length = 0;
            mockMap.clear();
            const { tok } = makeNpc('pre-midi-save-4', 8);
            mockMap.set(tok.id, tok);
            canvas.tokens.placeables = [tok];
            let pickerCalls = 0;
            _setPickerRequesterForTest(async () => { pickerCalls++; return 'fire-finisher'; });
            const dItem = {
              wasHit: true,
              oldHP: 8,
              newHP: 0,
              hpDamage: 8,
              targetUuid: tok.uuid,
              calculatedDamages: [{ type: 'fire', value: 10 }],
              options: {}
            };
            const wf = {
              user: gmUser,
              targets: { documents: [tok.document] },
              damageList: [dItem],
              item: { type: 'spell' }
            };
            await _interceptMidiDamageHooks.call(
              wf,
              async (di) => { di.newHP = 1; di.hpDamage = 7; },
              dItem,
              tok.document
            );
            if (pickerCalls !== 0 || dItem.options.ssFinisherDeferred) {
              throw new Error(`8f-ter case4 reaction-saved target triggered picker: picker=${pickerCalls} deferred=${dItem.options.ssFinisherDeferred}`);
            }
          }

          // Case 5: Midi-QOL AoE 2 lethal targets (pick + cancel + preApplyDamage returns false)
          {
            playCalls.length = 0;
            mockMap.clear();
            const n1 = makeNpc('pre-midi-aoe-5a', 8);
            const n2 = makeNpc('pre-midi-aoe-5b', 6);
            mockMap.set(n1.tok.id, n1.tok);
            mockMap.set(n2.tok.id, n2.tok);
            canvas.tokens.placeables = [n1.tok, n2.tok];
            let pickerCalls = 0;
            let lastPickedTokenIds = [];
            _setPickerRequesterForTest(async (p) => {
              pickerCalls++;
              lastPickedTokenIds = p.targetTokenIds;
              return 'fire-finisher';
            });
            const d1 = { wasHit: true, oldHP: 8, newHP: 0, hpDamage: 8, targetUuid: n1.tok.uuid, calculatedDamages: [{ type: 'fire', value: 12 }], options: {} };
            const d2 = { wasHit: true, oldHP: 6, newHP: 0, hpDamage: 6, targetUuid: n2.tok.uuid, calculatedDamages: [{ type: 'fire', value: 12 }], options: {} };
            const wf = {
              user: gmUser,
              targets: { documents: [n1.tok.document, n2.tok.document] },
              damageList: [d1],
              item: { type: 'spell' }
            };
            await _interceptMidiDamageHooks.call(wf, async () => {}, d1, n1.tok.document);
            if (pickerCalls !== 0) {
              throw new Error(`8f-ter case5a should wait for last AoE target, got pickerCalls=${pickerCalls}`);
            }
            wf.damageList.push(d2);
            await _interceptMidiDamageHooks.call(wf, async () => {}, d2, n2.tok.document);
            if (pickerCalls !== 1 || lastPickedTokenIds.length !== 2) {
              throw new Error(`8f-ter case5a expected 1 grouped prompt for 2 targets, got calls=${pickerCalls} ids=${lastPickedTokenIds.join(',')}`);
            }
            if (!d1.options.ssFinisherDeferred || !d2.options.ssFinisherDeferred || !d1.options.skipAutoFinisher || !d2.options.skipAutoFinisher) {
              throw new Error(`8f-ter case5a missing defer/skip flags: d1=${JSON.stringify(d1.options)} d2=${JSON.stringify(d2.options)}`);
            }
            if (playCalls.length !== 1 || playCalls[0].id !== 'fire-finisher' || playCalls[0].targetIds.length !== 2 || playCalls[0].opts?.finalizeKill !== true) {
              throw new Error(`8f-ter case5a unexpected playCalls: ${JSON.stringify(playCalls)}`);
            }
            const preApplyResult = globalThis.Hooks.call('dnd5e.preApplyDamage', n1.actor, 12, { 'system.attributes.hp.value': 0 }, d1.options);
            if (preApplyResult !== false) {
              throw new Error(`8f-ter case5a dnd5e.preApplyDamage should return false for ssFinisherDeferred, got ${preApplyResult}`);
            }

            // Cancel sub-case
            playCalls.length = 0;
            const n3 = makeNpc('pre-midi-aoe-5c', 8);
            const n4 = makeNpc('pre-midi-aoe-5d', 6);
            mockMap.set(n3.tok.id, n3.tok);
            mockMap.set(n4.tok.id, n4.tok);
            _setPickerRequesterForTest(async () => null);
            const d3 = { wasHit: true, oldHP: 8, newHP: 0, hpDamage: 8, targetUuid: n3.tok.uuid, calculatedDamages: [{ type: 'fire', value: 12 }], options: {} };
            const d4 = { wasHit: true, oldHP: 6, newHP: 0, hpDamage: 6, targetUuid: n4.tok.uuid, calculatedDamages: [{ type: 'fire', value: 12 }], options: {} };
            const wfCancel = {
              user: gmUser,
              targets: { documents: [n3.tok.document, n4.tok.document] },
              damageList: [d3, d4],
              item: { type: 'spell' }
            };
            await _interceptMidiDamageHooks.call(wfCancel, async () => {}, d4, n4.tok.document);
            if (d3.options.ssFinisherDeferred || d4.options.ssFinisherDeferred || !d3.options.skipAutoFinisher || !d4.options.skipAutoFinisher || playCalls.length !== 0) {
              throw new Error(`8f-ter case5b cancel failed: d3=${JSON.stringify(d3.options)} d4=${JSON.stringify(d4.options)} play=${playCalls.length}`);
            }
          }

          // Case 6: isPlayerOwnedTarget — hostile NPC with default:3 ownership stays eligible
          {
            const prevU = globalThis.game.users;
            try {
              const p1 = { id: 'p1', isGM: false, active: true };
              globalThis.game.users = [gmUser, p1];
              const hostileShared = { type: 'npc', hasPlayerOwner: true, ownership: { default: 3 } };
              const hostileTok = { document: { disposition: -1 } };
              if (isPlayerOwnedTarget(hostileShared, hostileTok) !== false) {
                throw new Error('8f-ter case6 hostile NPC with default:3 must remain eligible');
              }
              const pcActor = { type: 'character', hasPlayerOwner: true, ownership: { default: 0, p1: 3 } };
              if (isPlayerOwnedTarget(pcActor, { document: { disposition: 1 } }) !== true) {
                throw new Error('8f-ter case6 player character must be protected');
              }
              const companionNpc = { type: 'npc', hasPlayerOwner: true, ownership: { default: 0, p1: 3 } };
              if (isPlayerOwnedTarget(companionNpc, { document: { disposition: 1 } }) !== true) {
                throw new Error('8f-ter case6 friendly NPC with explicit player owner must be protected');
              }
            } finally {
              globalThis.game.users = prevU;
            }
          }
        } finally {
          _setPickerRequesterForTest(null);
          globalThis.showstopper.finishers = prevFinishers;
          globalThis.showstopper.attackSdk = prevAttackSdk;
          if (globalThis.showstopper.sdk && prevSdk) globalThis.showstopper.sdk = prevSdk;
          globalThis.game.users = prevUsers;
          globalThis.game.user = prevUser;
          globalThis.MidiQOL = prevMidi;
          if (globalThis.game.modules && prevModulesGet) globalThis.game.modules.get = prevModulesGet;
          canvas.scene = prevScene;
          globalThis.CONFIG = prevConfig;
          globalThis.fromUuidSync = prevFromUuidSync;
          canvas.tokens.get = prevTokensGet;
          canvas.tokens.placeables = prevTokensPlaceables;
          if (prevHooksListeners && globalThis.Hooks) globalThis.Hooks._listeners = prevHooksListeners;
        }
      }

      // 8g. PiercingFinisher: lockRotation=true must NOT write doc.rotation, and meshAnim queue stays balanced (zero drift)
      const piercingCls = classes.find(c => c.id === 'piercing-finisher');
      let rotWriteAttempted = false;
      const origLock = token.document.lockRotation;
      const origUpdate = token.document.update;
      const origMeshAnim = globalThis.showstopper.meshAnim;
      const meshLog = [];
      try {
        token.document.lockRotation = true;
        token.document.update = async (patch) => {
          if (patch && 'rotation' in patch) rotWriteAttempted = true;
        };
        let offX = 0, offY = 0;
        globalThis.showstopper.meshAnim = {
          animate: async (tok, props) => {
            offX += props.x ?? 0;
            offY += props.y ?? 0;
            meshLog.push({ op: 'animate', tok: tok.id, dx: props.x ?? 0, dy: props.y ?? 0 });
          },
          reset: async (tok, dur) => {
            offX = 0; offY = 0;
            meshLog.push({ op: 'reset', tok: tok.id, dur });
          }
        };
        await piercingCls.runLocal({
          id: piercingCls.id,
          tokenIds: [token.id],
          seed: 777,
          options: { intensity: 1, camera: false, removeAfter: false, preview: false, attackerId: attackerTok.id }
        });
        for (let i = 0; i < 30 && tickers.length; i++) await new Promise(r => setTimeout(r, 2));
        if (rotWriteAttempted) {
          throw new Error('piercing-finisher attempted doc.rotation update when lockRotation=true');
        }
        const animCalls = meshLog.filter(m => m.op === 'animate').length;
        const lastOp = meshLog[meshLog.length - 1];
        if (animCalls < 12 || lastOp?.op !== 'reset' || offX !== 0 || offY !== 0) {
          throw new Error(`piercing meshAnim queue invalid: animCalls=${animCalls}, lastOp=${JSON.stringify(lastOp)}, off=(${offX},${offY})`);
        }
      } finally {
        token.document.lockRotation = origLock;
        token.document.update = origUpdate;
        globalThis.showstopper.meshAnim = origMeshAnim;
      }

      // 8h. Canvas2D baking paths: ThunderFinisher 16 tight-bbox shards + BuckshotFinisher 3-chunk slice
      {
        const bakedSizes = [];
        const origCreate = globalThis.document.createElement;
        const origBT = token.mesh.texture.baseTexture;
        const origFrame = token.mesh.texture.frame;
        try {
          token.mesh.texture.baseTexture = {
            resolution: 1,
            resource: { source: { naturalWidth: 256, naturalHeight: 256, width: 256, height: 256 } }
          };
          token.mesh.texture.frame = new FakeRect(0, 0, 256, 256);
          globalThis.document.createElement = (tag) => {
            if (tag !== 'canvas') return origCreate(tag);
            const cv = { width: 0, height: 0, getContext: () => fakeCtx2d() };
            bakedSizes.push(cv);
            return cv;
          };
          const thunderCls = classes.find(c => c.id === 'thunder-finisher');
          const tThunder0 = Date.now();
          await thunderCls.runLocal({
            id: thunderCls.id,
            tokenIds: [token.id],
            seed: 42,
            options: { intensity: 1, camera: false, removeAfter: false, preview: true }
          });
          const thunderElapsed = Date.now() - tThunder0;
          if (thunderElapsed > 4500) {
            throw new Error(`thunder-finisher with prebaked shards stalled (likely leaked shardGroup transient): ${thunderElapsed}ms`);
          }
          for (let i = 0; i < 30 && tickers.length; i++) await new Promise(r => setTimeout(r, 2));
          const shardCanvases = bakedSizes.filter(c => c.width > 0 && c.height > 0);
          if (shardCanvases.length < 12) {
            throw new Error(`thunder tight-bbox baking expected >=12 shard canvases, got ${shardCanvases.length}`);
          }
          // Every tight-bbox shard canvas must be strictly smaller in area than a full 200*Q x 200*Q canvas
          const fullMaxArea = 256 * 256;
          if (!shardCanvases.some(c => c.width * c.height < fullMaxArea * 0.5)) {
            throw new Error(`thunder shards were not cropped to tight bounding boxes: ${JSON.stringify(shardCanvases.slice(0, 4))}`);
          }

          bakedSizes.length = 0;
          const swordCrossCls = classes.find(c => c.id === 'sword-cross-finisher');
          await swordCrossCls.runLocal({
            id: swordCrossCls.id,
            tokenIds: [token.id],
            seed: 42,
            options: { intensity: 1, camera: false, removeAfter: false, preview: true }
          });
          for (let i = 0; i < 30 && tickers.length; i++) await new Promise(r => setTimeout(r, 2));
          const quadCanvases = bakedSizes.filter(c => c.width > 0 && c.height > 0);
          if (quadCanvases.length < 4) {
            throw new Error(`sword-cross 4-quadrant baking expected >=4 canvases, got ${quadCanvases.length}`);
          }

          // Buckshot now uses intact perforatable Canvas2D body with a massive destination-out crater + rim pellets
          bakedSizes.length = 0;
          const buckshotOps = [];
          const origCreate2 = globalThis.document.createElement;
          globalThis.document.createElement = (tag) => {
            if (tag !== 'canvas') return origCreate(tag);
            const c2 = fakeCtx2d();
            const origFill = c2.fill;
            c2.fill = () => { origFill(); buckshotOps.push(c2.globalCompositeOperation); };
            const cv = { width: 0, height: 0, getContext: () => c2 };
            bakedSizes.push(cv);
            return cv;
          };
          try {
            const buckshotCls = classes.find(c => c.id === 'buckshot-finisher');
            await buckshotCls.runLocal({
              id: buckshotCls.id,
              tokenIds: [token.id],
              seed: 42,
              options: { intensity: 1, camera: false, removeAfter: false, preview: true }
            });
            for (let i = 0; i < 30 && tickers.length; i++) await new Promise(r => setTimeout(r, 2));
            const destOutCount = buckshotOps.filter(g => g === 'destination-out').length;
            if (destOutCount < 6) {
              throw new Error(`buckshot crater + pellets expected >=6 destination-out cutouts, got ${destOutCount}`);
            }
          } finally {
            globalThis.document.createElement = origCreate2;
          }
        } finally {
          globalThis.document.createElement = origCreate;
          token.mesh.texture.baseTexture = origBT;
          token.mesh.texture.frame = origFrame;
        }
      }
    }

    // 8i. Default hideToken aftermath: hides token from players instead of leaving ring-blank.png
    if (hasPlus) {
      const slashCls = globalThis.showstopper.finishers.get('slashing-finisher');
      const coldCls = globalThis.showstopper.finishers.get('cold-finisher');
      const slashHideDef = slashCls.getSettingsSchema().find(s => s.name === 'hideToken')?.default;
      const coldHideDef = coldCls.getSettingsSchema().find(s => s.name === 'hideToken')?.default;
      if (slashHideDef !== true || coldHideDef !== false) {
        throw new Error(`hideToken defaults mismatch: slash=${slashHideDef}, cold=${coldHideDef}`);
      }
      const updates = [];
      const fakeTok = {
        destroyed: false,
        document: {
          hidden: false,
          ring: { enabled: true, subject: { texture: 'art.webp' } },
          flags: {},
          update: async (u) => { updates.push(u); }
        }
      };
      const origRingCfg = globalThis.CONFIG?.Token?.ring;
      try {
        globalThis.CONFIG = globalThis.CONFIG ?? {};
        globalThis.CONFIG.Token = globalThis.CONFIG.Token ?? {};
        globalThis.CONFIG.Token.ring = { spritesheet: 'mock.json' };
        await slashCls.applyRingOnly(fakeTok, { preview: false });
        await slashCls.applyRingOnly(fakeTok, { preview: false, hideAfter: false });
      } finally {
        if (globalThis.CONFIG?.Token) globalThis.CONFIG.Token.ring = origRingCfg;
      }
      if (updates[0]?.hidden !== true || updates[0]?.['ring.subject.texture']) {
        throw new Error(`expected hidden:true by default, got ${JSON.stringify(updates[0])}`);
      }
      if (updates[1]?.['ring.subject.texture'] !== 'modules/showstopper/assets/ring-blank.png') {
        throw new Error(`expected ringOnly fallback when hideAfter=false, got ${JSON.stringify(updates[1])}`);
      }
    }

    // 8j. Hitstop & Impact Frame engine contracts: clock freeze, zero-drift jitter reset,
    //     halt cleanup, raw-time phase flip, RNG isolation, photosensitiveMode suppression,
    //     and piercing hideAfter=true vs hideAfter=false aftermath
    {
      const r = new FinisherRunner({ effectId: 'hitstop-test', token, seed: 1337, options: { intensity: 1, camera: false } });
      canvas.app.ticker.remove(r._tickFn); // manual deterministic stepping
      try {
        const rngBefore = r._rng.state;
        // Zero / negative hitstop resolves immediately without arming state
        await r.hitstop(0);
        await r.hitstop(-20);
        if (r._hitstop) throw new Error('zero/negative hitstop should not arm _hitstop');

        const clock0 = r.clock;
        let hsResolved = false;
        const hsPromise = r.hitstop(80, { timeScale: 0, jitter: 8, dir: { x: 1, y: 0 } }).then(() => { hsResolved = true; });
        const impNode = r.impactFrame({ style: 'slash', duration: 80, accent: 0xfef08a, invert: true });
        if (!impNode || impNode.parent !== r.uiLayer) {
          throw new Error('impactFrame did not mount root container in uiLayer');
        }
        // RNG must remain completely untouched by hitstop + impactFrame
        if (r._rng.state !== rngBefore) {
          throw new Error('hitstop/impactFrame mutated shared choreography _rng');
        }

        // Step 2 frames (32ms < 80ms): clock frozen at clock0, jitter displaced layer, impactFrame alive
        r._tick({ deltaMS: 16 });
        r._tick({ deltaMS: 16 });
        if (r.clock !== clock0) throw new Error(`expected clock frozen at ${clock0}, got ${r.clock}`);
        if (r.layer.x === 0 && r.layer.y === 0) throw new Error('hitstop did not apply micro-shudder offset');
        if (impNode.destroyed) throw new Error('impactFrame destroyed prematurely at 32ms');

        // Step past 44% threshold (48ms) and past 80ms end (96ms total)
        r._tick({ deltaMS: 16 });
        r._tick({ deltaMS: 16 });
        r._tick({ deltaMS: 16 });
        await hsPromise;
        if (!hsResolved) throw new Error('hitstop did not resolve after 80ms');
        if (r.layer.x !== 0 || r.layer.y !== 0) {
          throw new Error(`hitstop left residual layer offset (${r.layer.x}, ${r.layer.y})`);
        }
        if (!impNode.destroyed || r._rawTickerFns.size !== 0) {
          throw new Error(`impactFrame leaked node/rawTicker after completion (destroyed=${impNode.destroyed}, rawFns=${r._rawTickerFns.size})`);
        }

        // All 4 impactFrame styles (with & without silhouette) render cleanly
        for (const st of ['slash', 'cross', 'pierce', 'smash']) {
          const n = r.impactFrame({ style: st, duration: 32, silhouette: st !== 'smash' });
          if (!n) throw new Error(`impactFrame style=${st} returned null`);
          r._tick({ deltaMS: 16 });
          r._tick({ deltaMS: 20 });
          if (!n.destroyed) throw new Error(`impactFrame style=${st} did not self-clean`);
        }

        // Halt mid-hitstop must resolve pending promise and zero out layer offset
        let haltResolved = false;
        const haltP = r.hitstop(200, { timeScale: 0, jitter: 10, dir: { x: 0, y: 1 } }).then(() => { haltResolved = true; });
        r._tick({ deltaMS: 16 });
        if (r.layer.y === 0) throw new Error('expected non-zero y shudder before halt');
        r._halt();
        await haltP;
        if (!haltResolved || r.layer.x !== 0 || r.layer.y !== 0) {
          throw new Error(`halt mid-hitstop failed cleanup (resolved=${haltResolved}, pos=${r.layer.x},${r.layer.y})`);
        }
      } finally {
        if (!r._disposed) r._halt();
      }

      // 8j-2. ColorMatrixFilter lifecycle, silhouette hitstop sync, shake pause during hitstop,
      //       overlap replacement, low-FPS phase-2 guarantee, and fog-of-war visibility guard
      const origCMF = globalThis.PIXI.ColorMatrixFilter;
      const createdFilters = [];
      globalThis.PIXI.ColorMatrixFilter = class FakeColorMatrixFilter {
        constructor() {
          this.matrix = null;
          this.destroyed = false;
          createdFilters.push(this);
        }
        destroy() { this.destroyed = true; }
      };
      const origPivotX = canvas.stage.pivot.x;
      const origPivotY = canvas.stage.pivot.y;
      const r2 = new FinisherRunner({ effectId: 'hitstop-cmf', token, seed: 2026, options: { intensity: 1, camera: false } });
      canvas.app.ticker.remove(r2._tickFn);
      try {
        canvas.stage.pivot.x = 0;
        canvas.stage.pivot.y = 0;
        r2.shake({ duration: 400, strength: 25 });
        const hs2 = r2.hitstop(80, { timeScale: 0, jitter: 8, dir: { x: 1, y: 0 } });
        const n1 = r2.impactFrame({ style: 'slash', duration: 80, darkBg: 0x05060a, invert: true });
        if (!n1) throw new Error('impactFrame with CMF returned null');
        const sil = n1.children.find(c => c instanceof FakeSprite);
        if (!sil) throw new Error('impactFrame did not create silhouette sprite');
        if (sil.filters != null || sil.tint !== 0x05060a) {
          throw new Error(`phase 1 silhouette state mismatch: filters=${sil.filters}, tint=${sil.tint}`);
        }
        if (createdFilters.length !== 1 || createdFilters[0].matrix?.length !== 20) {
          throw new Error(`expected 1 ColorMatrixFilter with 20-element matrix, got ${createdFilters.length}`);
        }
        const silX0 = sil.position.x;

        // Tick 1 & 2 (32ms): camera shake must stay paused at pivot (0,0), silhouette tracks hitstop jitter
        r2._tick({ deltaMS: 16 });
        if (canvas.stage.pivot.x !== 0 || canvas.stage.pivot.y !== 0) {
          throw new Error(`shake leaked during hitstop: pivot=(${canvas.stage.pivot.x},${canvas.stage.pivot.y})`);
        }
        if (sil.position.x === silX0) {
          throw new Error('impactFrame silhouette did not track live hitstop micro-shudder');
        }
        r2._tick({ deltaMS: 16 });

        // Tick 3 (48ms >= 35.2ms): flips to dark phase -> ColorMatrixFilter attached & tint white
        r2._tick({ deltaMS: 16 });
        if (!Array.isArray(sil.filters) || sil.filters[0] !== createdFilters[0] || sil.tint !== 0xffffff) {
          throw new Error(`phase 2 silhouette did not activate ColorMatrixFilter (tint=${sil.tint})`);
        }

        // Complete hitstop + impactFrame (ticks 4 & 5 -> 80ms)
        r2._tick({ deltaMS: 16 });
        r2._tick({ deltaMS: 16 });
        await hs2;
        if (sil.filters !== null || !createdFilters[0].destroyed || !n1.destroyed || r2._rawTickerFns.size !== 0) {
          throw new Error('impactFrame CMF cleanup failed on completion');
        }

        // Low-FPS single hitch frame (90ms > 70ms dur): phase 2 must still render for 1 frame before cleanup
        const nLag = r2.impactFrame({ style: 'pierce', duration: 70, invert: true });
        r2._tick({ deltaMS: 90 });
        if (nLag.destroyed) {
          throw new Error('low-FPS hitch skipped impactFrame phase 2 completely');
        }
        r2._tick({ deltaMS: 16 });
        if (!nLag.destroyed || r2._rawTickerFns.size !== 0) {
          throw new Error('low-FPS impactFrame did not clean up after rendering phase 2');
        }

        // Overlapping impactFrame must replace & destroy the previous one cleanly
        const fCountBefore = createdFilters.length;
        const nA = r2.impactFrame({ style: 'slash', duration: 100 });
        const nB = r2.impactFrame({ style: 'cross', duration: 100 });
        if (!nA.destroyed || nB.destroyed || !createdFilters[fCountBefore]?.destroyed || r2._rawTickerFns.size !== 1) {
          throw new Error('overlapping impactFrame did not cleanly replace previous instance');
        }

        // Halt mid-impactFrame must detach filter and destroy it cleanly
        const fB = createdFilters[fCountBefore + 1];
        r2._halt();
        if (!nB.destroyed || !fB?.destroyed || r2._rawTickerFns.size !== 0) {
          throw new Error('halt mid-impactFrame leaked filter or rawTicker');
        }
      } finally {
        if (!r2._disposed) r2._halt();
        canvas.stage.pivot.x = origPivotX;
        canvas.stage.pivot.y = origPivotY;
        globalThis.PIXI.ColorMatrixFilter = origCMF;
      }

      // Fog-of-war / invisible token must NOT render unlit impactFrame in uiLayer
      {
        const origVis = token.isVisible;
        token.isVisible = false;
        const rInv = new FinisherRunner({ effectId: 'hitstop-invis', token, options: { intensity: 1, camera: false } });
        canvas.app.ticker.remove(rInv._tickFn);
        try {
          if (rInv.impactFrame({ style: 'slash', duration: 80 }) !== null) {
            throw new Error('impactFrame must return null for invisible (fog-of-war) tokens');
          }
        } finally {
          if (!rInv._disposed) rInv._halt();
          token.isVisible = origVis;
        }
      }

      // photosensitiveMode suppresses impactFrame and hitstop micro-shudder
      globalThis.canvas.photosensitiveMode = true;
      const rp = new FinisherRunner({ effectId: 'hitstop-photo', token, options: { intensity: 1, camera: false } });
      canvas.app.ticker.remove(rp._tickFn);
      try {
        if (rp.impactFrame({ style: 'slash', duration: 80 }) !== null) {
          throw new Error('impactFrame must return null in photosensitiveMode');
        }
        const pHs = rp.hitstop(32, { timeScale: 0, jitter: 12 });
        rp._tick({ deltaMS: 16 });
        if (rp.layer.x !== 0 || rp.layer.y !== 0) {
          throw new Error('hitstop must suppress micro-shudder in photosensitiveMode');
        }
        rp._tick({ deltaMS: 20 });
        await pHs;
      } finally {
        if (!rp._disposed) rp._halt();
        globalThis.canvas.photosensitiveMode = false;
      }

      // PiercingFinisher with default hideAfter=true hides token instead of mutating rotation
      if (hasPlus) {
        const piercingCls = classes.find(c => c.id === 'piercing-finisher');
        const origLock = token.document.lockRotation;
        const origUpdate = token.document.update;
        const origHidden = token.document.hidden;
        const patches = [];
        try {
          token.document.lockRotation = false;
          token.document.hidden = false;
          token.document.update = async (u) => {
            patches.push(u);
            if (u && 'hidden' in u) token.document.hidden = u.hidden;
          };
          await piercingCls.runLocal({
            id: piercingCls.id,
            tokenIds: [token.id],
            seed: 5150,
            options: { intensity: 1, camera: false, removeAfter: false, preview: false, hideAfter: true }
          });
          for (let i = 0; i < 30 && tickers.length; i++) await new Promise(res => setTimeout(res, 2));
          if (!patches.some(p => p?.hidden === true)) {
            throw new Error(`piercing-finisher with hideAfter=true did not hide token: ${JSON.stringify(patches)}`);
          }
          if (patches.some(p => p && 'rotation' in p)) {
            throw new Error(`piercing-finisher with hideAfter=true should not mutate rotation: ${JSON.stringify(patches)}`);
          }

          // PiercingFinisher with removeAfter=true must dissolve corpse (never leave cap.hold=true)
          const rRem = new FinisherRunner({
            effectId: 'piercing-remove-check',
            token,
            seed: 5151,
            options: { intensity: 1, camera: false, removeAfter: true, preview: false, hideAfter: false }
          });
          try {
            await piercingCls.play(rRem);
            if ((rRem._captures ?? []).some(c => c?.hold === true)) {
              throw new Error('piercing-finisher set cap.hold=true when removeAfter=true');
            }
          } finally {
            if (!rRem._disposed) rRem._halt();
          }
        } finally {
          token.document.lockRotation = origLock;
          token.document.update = origUpdate;
          token.document.hidden = origHidden;
        }
      }
      // 8k. Smoothness package contracts: hitstop slow-mo ramp-out, refresh-rate-independent
      //     time-based micro-shudder, interpolated trauma shake, impactFrame bright-phase contrast,
      //     and pre-baked deferred body pieces (`prepareClippedBodyPieces`).
      {
        // 8k-1. Slow-mo ramp-out after hitstop + rampOut:0 opt-out + halt cleanup
        const rRamp = new FinisherRunner({ effectId: 'ramp-test', token, seed: 4242, options: { intensity: 1, camera: false } });
        canvas.app.ticker.remove(rRamp._tickFn);
        try {
          const p1 = rRamp.hitstop(80, { timeScale: 0, jitter: 0, rampOut: 160 });
          for (let i = 0; i < 5; i++) rRamp._tick({ deltaMS: 16 });
          await p1;
          if (!rRamp._timeRamp) throw new Error('expected _timeRamp armed after hitstop release');
          const c0 = rRamp.clock;
          rRamp._tick({ deltaMS: 20 });
          const step1 = rRamp.clock - c0;
          if (!(step1 > 0 && step1 < 12)) {
            throw new Error(`expected slow-mo first ramp step (<12ms for 20ms raw), got ${step1}`);
          }
          // Step past 160ms rampOut -> full speed restored & _timeRamp cleared
          for (let i = 0; i < 8; i++) rRamp._tick({ deltaMS: 20 });
          if (rRamp._timeRamp !== null) throw new Error('_timeRamp did not clear after rampOut duration');
          const cFull = rRamp.clock;
          rRamp._tick({ deltaMS: 20 });
          if (Math.abs((rRamp.clock - cFull) - 20) > 1e-6) {
            throw new Error(`expected full 20ms step after rampOut, got ${rRamp.clock - cFull}`);
          }

          // Explicit rampOut: 0 disables ramp-out
          const p0 = rRamp.hitstop(32, { timeScale: 0, jitter: 0, rampOut: 0 });
          rRamp._tick({ deltaMS: 16 });
          rRamp._tick({ deltaMS: 16 });
          await p0;
          if (rRamp._timeRamp !== null) throw new Error('rampOut: 0 should not arm _timeRamp');

          // Halt clears active _timeRamp
          const p2 = rRamp.hitstop(32, { timeScale: 0, jitter: 0, rampOut: 200 });
          rRamp._tick({ deltaMS: 32 });
          await p2;
          if (!rRamp._timeRamp) throw new Error('expected _timeRamp armed before halt');
          rRamp._halt();
          if (rRamp._timeRamp !== null) throw new Error('_halt did not clear _timeRamp');
        } finally {
          if (!rRamp._disposed) rRamp._halt();
        }

        // 8k-2. Refresh-rate-independent hitstop micro-shudder (60Hz vs 120Hz produce identical offset at same elapsed ms)
        const r60 = new FinisherRunner({ effectId: 'hz-60', token, seed: 10, options: { intensity: 1, camera: false } });
        const r120 = new FinisherRunner({ effectId: 'hz-120', token, seed: 10, options: { intensity: 1, camera: false } });
        canvas.app.ticker.remove(r60._tickFn);
        canvas.app.ticker.remove(r120._tickFn);
        try {
          r60.hitstop(100, { timeScale: 0, jitter: 8, dir: { x: 1, y: 0 } });
          r120.hitstop(100, { timeScale: 0, jitter: 8, dir: { x: 1, y: 0 } });
          r60._tick({ deltaMS: 16 });
          r120._tick({ deltaMS: 8 });
          r120._tick({ deltaMS: 8 });
          if (r60.layer.x !== r120.layer.x || r60.layer.y !== r120.layer.y) {
            throw new Error(`hitstop shudder drifted between 60Hz (${r60.layer.x},${r60.layer.y}) and 120Hz (${r120.layer.x},${r120.layer.y})`);
          }
          r60._tick({ deltaMS: 16 });
          r120._tick({ deltaMS: 8 });
          r120._tick({ deltaMS: 8 });
          if (r60.layer.x !== r120.layer.x || r60.layer.y !== r120.layer.y) {
            throw new Error(`hitstop shudder drifted at 32ms between 60Hz and 120Hz`);
          }
        } finally {
          if (!r60._disposed) r60._halt();
          if (!r120._disposed) r120._halt();
        }

        // 8k-3. Interpolated trauma shake settles back to exact (0,0), supersedes seamlessly
        //       without snapping to (0,0), and is not cut short by mid-shake hitstop
        const origPx = canvas.stage.pivot.x;
        const origPy = canvas.stage.pivot.y;
        const rSh = new FinisherRunner({ effectId: 'shake-test', token, seed: 77, options: { intensity: 1, camera: false } });
        canvas.app.ticker.remove(rSh._tickFn);
        try {
          canvas.stage.pivot.x = 0;
          canvas.stage.pivot.y = 0;
          rSh.shake({ duration: 160, strength: 20 });
          rSh._tick({ deltaMS: 16 });
          if (canvas.stage.pivot.x === 0 && canvas.stage.pivot.y === 0) {
            throw new Error('interpolated shake produced zero displacement on active tick');
          }
          const midX = canvas.stage.pivot.x;
          const midY = canvas.stage.pivot.y;
          // Superseding an active shake must carry over pivot offset rather than snapping to (0,0)
          rSh.shake({ duration: 160, strength: 18 });
          if (canvas.stage.pivot.x !== midX || canvas.stage.pivot.y !== midY) {
            throw new Error(`superseding shake snapped pivot from (${midX},${midY}) to (${canvas.stage.pivot.x},${canvas.stage.pivot.y})`);
          }
          // Mid-shake hitstop with non-zero timeScale must not cause premature timer kill
          const hsMid = rSh.hitstop(100, { timeScale: 0.5, jitter: 0, rampOut: 0 });
          for (let i = 0; i < 7; i++) rSh._tick({ deltaMS: 16 });
          await hsMid;
          if (!rSh._shake) throw new Error('shake was prematurely killed during hitstop');
          for (let i = 0; i < 12; i++) rSh._tick({ deltaMS: 16 });
          if (rSh._shake !== null || canvas.stage.pivot.x !== 0 || canvas.stage.pivot.y !== 0) {
            throw new Error(`shake did not self-clean back to (0,0): shake=${Boolean(rSh._shake)}, pivot=(${canvas.stage.pivot.x},${canvas.stage.pivot.y})`);
          }
        } finally {
          if (!rSh._disposed) rSh._halt();
          canvas.stage.pivot.x = origPx;
          canvas.stage.pivot.y = origPy;
        }

        // 8k-4. impactFrame adaptive contrast on BOTH phases (pale gold/cyan/green on lightBg + dark accent on darkBg)
        {
          const fillColors = [];
          const origBeginFill = FakeGraphics.prototype.beginFill;
          FakeGraphics.prototype.beginFill = function (col, a) {
            fillColors.push(col);
            return origBeginFill.call(this, col, a);
          };
          const rImp = new FinisherRunner({ effectId: 'imp-contrast', token, seed: 88, options: { intensity: 1, camera: false } });
          canvas.app.ticker.remove(rImp._tickFn);
          try {
            for (const [acc, lightBg] of [[0xfef08a, 0xf8fafc], [0x38bdf8, 0xf0f9ff], [0x39d97a, 0xe6fff0]]) {
              fillColors.length = 0;
              rImp.impactFrame({ style: 'slash', duration: 100, accent: acc, darkBg: 0x05060a, lightBg, invert: true });
              if (fillColors.includes(acc)) {
                throw new Error(`impactFrame bright phase leaked low-contrast accent 0x${acc.toString(16)} against lightBg`);
              }
              fillColors.length = 0;
              rImp._tick({ deltaMS: 50 }); // flip to dark phase (>= 38ms)
              if (!fillColors.includes(acc)) {
                throw new Error(`impactFrame dark phase did not render original bright accent 0x${acc.toString(16)}`);
              }
              rImp._tick({ deltaMS: 60 });
            }
            // Very dark accent on darkBg must be lifted on dark phase 2
            fillColors.length = 0;
            rImp.impactFrame({ style: 'slash', duration: 100, accent: 0x111827, darkBg: 0x05060a, lightBg: 0xf8fafc, invert: true });
            fillColors.length = 0;
            rImp._tick({ deltaMS: 50 });
            if (fillColors.includes(0x111827)) {
              throw new Error('impactFrame dark phase leaked un-lifted dark accent 0x111827 against darkBg');
            }
          } finally {
            FakeGraphics.prototype.beginFill = origBeginFill;
            if (!rImp._disposed) rImp._halt();
          }
        }

        // 8k-6. screenFlash advances fade-out on REAL time (never trapped at peak during slow-mo _timeRamp)
        {
          const rSf = new FinisherRunner({ effectId: 'sf-ramp-test', token, seed: 101, options: { intensity: 1, camera: false } });
          canvas.app.ticker.remove(rSf._tickFn);
          try {
            const pHs = rSf.hitstop(100, { timeScale: 0, jitter: 0, rampOut: 220 });
            for (let i = 0; i < 7; i++) rSf._tick({ deltaMS: 16 });
            await pHs;
            const div = rSf.screenFlash({ color: '#ffffff', duration: 160, peak: 0.4 });
            if (!div) throw new Error('screenFlash returned null');
            // Advance 64ms real time (sim clock only moves ~12ms under slow-mo rampOut,
            // yet attackMs + 20 = 42ms real time has passed -> opacity must already be fading to '0')
            for (let i = 0; i < 4; i++) rSf._tick({ deltaMS: 16 });
            if (div.style.opacity !== '0') {
              throw new Error(`screenFlash stalled at peak during slow-mo rampOut (opacity=${div.style.opacity})`);
            }
            // Advance past removeAt (~272ms real time) -> DOM node self-removed & raw ticker cleaned
            for (let i = 0; i < 16; i++) rSf._tick({ deltaMS: 16 });
            if (rSf._domNodes.length !== 0 || rSf._rawTickerFns.size !== 0) {
              throw new Error(`screenFlash leaked DOM/rawTicker (dom=${rSf._domNodes.length}, raw=${rSf._rawTickerFns.size})`);
            }
          } finally {
            if (!rSf._disposed) rSf._halt();
          }
        }

        // 8k-7. tweenTileTint honors its ease function (Ease.inQuad at k=0.5 -> e=0.25, not linear 0.5)
        {
          const rTint = new FinisherRunner({ effectId: 'tint-ease-test', token, seed: 102, options: { intensity: 1, camera: false } });
          canvas.app.ticker.remove(rTint._tickFn);
          try {
            const fakeTile = { sprite: { tint: 0x000000, destroyed: false } };
            const pTint = rTint.tweenTileTint(fakeTile, 0xffffff, { duration: 100, ease: Ease.inQuad, from: 0x000000 });
            rTint._tick({ deltaMS: 50 }); // k = 0.5 -> Ease.inQuad(0.5) = 0.25 -> ~64 per channel
            const rChan = (fakeTile.sprite.tint >> 16) & 255;
            if (Math.abs(rChan - 64) > 2) {
              throw new Error(`tweenTileTint ignored Ease.inQuad at k=0.5: expected red~64, got ${rChan}`);
            }
            rTint._tick({ deltaMS: 50 });
            await pTint;
            if (fakeTile.sprite.tint !== 0xffffff) {
              throw new Error(`tweenTileTint did not reach target color: got 0x${fakeTile.sprite.tint.toString(16)}`);
            }
          } finally {
            if (!rTint._disposed) rTint._halt();
          }
        }

        // 8k-8. 60 Hz hitstop shudder avoids Nyquist beat null at ~116ms
        {
          const rBeat = new FinisherRunner({ effectId: 'hz60-beat', token, seed: 103, options: { intensity: 1, camera: false } });
          canvas.app.ticker.remove(rBeat._tickFn);
          try {
            rBeat.hitstop(150, { timeScale: 0, jitter: 8, dir: { x: 1, y: 0 } });
            for (let i = 0; i < 7; i++) rBeat._tick({ deltaMS: 16.6667 }); // ~116.67ms
            if (Math.abs(rBeat.layer.x) < 2.5) {
              throw new Error(`60 Hz hitstop shudder nulled out at 116.7ms (x=${rBeat.layer.x})`);
            }
          } finally {
            if (!rBeat._disposed) rBeat._halt();
          }
        }

        // 8k-5. prepareClippedBodyPieces defers visibility swap until reveal() and is idempotent
        if (hasPlus) {
          const { prepareClippedBodyPieces } = await import(`${root}/plus/scripts/cut-ins/finishers/helpers.mjs`);
          const origCreate = globalThis.document.createElement;
          const origBT = token.mesh.texture.baseTexture;
          const origFrame = token.mesh.texture.frame;
          const rPre = new FinisherRunner({ effectId: 'prebake-test', token, seed: 99, options: { intensity: 1, camera: false } });
          canvas.app.ticker.remove(rPre._tickFn);
          try {
            token.mesh.texture.baseTexture = {
              resolution: 1,
              resource: { source: { naturalWidth: 128, naturalHeight: 128, width: 128, height: 128 } }
            };
            token.mesh.texture.frame = new FakeRect(0, 0, 128, 128);
            globalThis.document.createElement = (tag) => (tag === 'canvas' ? { width: 0, height: 0, getContext: () => fakeCtx2d() } : origCreate(tag));
            const cap = rPre.capture({ cols: 2, rows: 2 });
            const prep = prepareClippedBodyPieces(rPre, cap, [
              { cog: { x: -10, y: 0 }, clip: () => {}, tileMatch: () => true },
              { cog: { x: 10, y: 0 }, clip: () => {}, tileMatch: () => false }
            ]);
            if (prep.pieces.length !== 2) throw new Error(`expected 2 prebaked pieces, got ${prep.pieces.length}`);
            if (prep.pieces.some(p => p.holder.visible !== false)) {
              throw new Error('prebaked pieces must stay hidden before reveal()');
            }
            if (cap.tiles.some(t => !t.isRing && t.sprite.visible !== true)) {
              throw new Error('body tiles must remain visible before reveal()');
            }
            const rev1 = prep.reveal();
            const rev2 = prep.reveal();
            if (rev1 !== rev2 || rev1.some(p => p.holder.visible !== true)) {
              throw new Error('reveal() did not show prebaked pieces idempotently');
            }
            if (cap.tiles.some(t => !t.isRing && t.sprite.visible !== false)) {
              throw new Error('reveal() did not hide body tiles');
            }
          } finally {
            if (!rPre._disposed) rPre._halt();
            globalThis.document.createElement = origCreate;
            token.mesh.texture.baseTexture = origBT;
            token.mesh.texture.frame = origFrame;
          }
        }
      }
    }

    // 8l. Unified cinema camera controller (zoom + shake compose cleanly, focusShift attacker->target,
    //     cameraPunch +zoom/Dutch-angle/kick, dolly-in/pull-back, refcount overlap, photosensitiveMode,
    //     options.camera===false, and cinema atmosphere vignette + 7.5% letterbox + settings schema)
    {
      const { FinisherEffect } = await import(`${root}/scripts/cut-ins/finishers/finisher-effect.mjs`);
      const schema = FinisherEffect.getSettingsSchema();
      const cinField = schema.find(f => f.name === 'cinematic');
      if (!cinField || cinField.type !== 'checkbox' || cinField.default !== true) {
        throw new Error(`FinisherEffect missing default-true cinematic checkbox setting: ${JSON.stringify(cinField)}`);
      }

      const origPx = canvas.stage.pivot.x;
      const origPy = canvas.stage.pivot.y;
      const origSx = canvas.stage.scale.x;
      const origSy = canvas.stage.scale.y;
      const origRot = canvas.stage.rotation;
      const origBars = globalThis.showstopper?.cinematicBars;
      pumpPaused = true;
      try {
        const stepBoth = (runners, dms = 16, n = 1) => {
          for (let i = 0; i < n; i++) {
            for (const rn of runners) rn._tick({ deltaMS: dms });
            FinisherRunner._tickCamera(dms);
          }
        };

        // 8l-1. zoomCamera + shake compose simultaneously and return to exact origin with 0 drift
        canvas.stage.pivot.set(200, 150);
        canvas.stage.scale.set(1, 1);
        canvas.stage.rotation = 0;
        const r1 = new FinisherRunner({ effectId: 'cam-compose', token, seed: 301, options: { intensity: 1, camera: true } });
        canvas.app.ticker.remove(r1._tickFn);
        try {
          const zP = r1.zoomCamera({ scale: 1.5, ms: 160, holdMs: 160, returnMs: 160 });
          r1.shake({ duration: 240, strength: 16 });
          stepBoth([r1], 16, 5); // 80ms mid-pan + active shake
          if (canvas.stage.scale.x <= 1.08) {
            throw new Error(`zoomCamera did not advance scale mid-pan (scale=${canvas.stage.scale.x})`);
          }
          if (r1._shake === null) {
            throw new Error('shake stopped prematurely during concurrent zoomCamera');
          }
          // Step through pan + hold + return (total ~480ms + shake tail)
          for (let i = 0; i < 45; i++) {
            stepBoth([r1], 16, 1);
            await Promise.resolve();
          }
          await zP;
          const st1 = FinisherRunner._getCinemaState();
          if (st1.cameraActive || st1.cameraAttached || st1.cameraDepth !== 0) {
            throw new Error(`camera did not fully detach after return: ${JSON.stringify(st1)}`);
          }
          if (canvas.stage.pivot.x !== 200 || canvas.stage.pivot.y !== 150 || canvas.stage.scale.x !== 1 || canvas.stage.rotation !== 0) {
            throw new Error(`camera return drifted: pivot=(${canvas.stage.pivot.x},${canvas.stage.pivot.y}) scale=${canvas.stage.scale.x} rot=${canvas.stage.rotation}`);
          }
        } finally {
          if (!r1._disposed) r1._halt();
          FinisherRunner._tickCamera(1000);
        }

        // 8l-2. focusShift attacker -> target whip-pan, plus no-attacker fallback
        canvas.stage.pivot.set(200, 150);
        canvas.stage.scale.set(1, 1);
        canvas.stage.rotation = 0;
        const rFs = new FinisherRunner({
          effectId: 'cam-focus', token, seed: 302,
          options: { intensity: 1, camera: true, attackerId: attackerTok.id }
        });
        canvas.app.ticker.remove(rFs._tickFn);
        try {
          const fsP = rFs.focusShift({ fromScale: 1.34, toScale: 1.5, focusMs: 80, holdFromMs: 48, panMs: 96, holdMs: 64, returnMs: 80 });
          stepBoth([rFs], 16, 5); // 80ms: should be focused near attacker (x=1000 with lead toward 600 -> ~944)
          await Promise.resolve();
          if (canvas.stage.pivot.x < 850) {
            throw new Error(`focusShift Beat A did not pan toward attacker (x=${canvas.stage.pivot.x}, expected >850)`);
          }
          // Advance holdFromMs (48) + panMs (96) = 144ms
          for (let i = 0; i < 10; i++) {
            stepBoth([rFs], 16, 1);
            await Promise.resolve();
          }
          if (Math.abs(canvas.stage.pivot.x - token.center.x) > 12 || Math.abs(canvas.stage.scale.x - 1.5) > 0.05) {
            throw new Error(`focusShift Beat B did not arrive at victim (x=${canvas.stage.pivot.x}, scale=${canvas.stage.scale.x})`);
          }
          // Finish hold + return
          for (let i = 0; i < 14; i++) {
            stepBoth([rFs], 16, 1);
            await Promise.resolve();
          }
          await fsP;
          if (canvas.stage.pivot.x !== 200 || canvas.stage.pivot.y !== 150 || canvas.stage.scale.x !== 1) {
            throw new Error(`focusShift return mismatch: (${canvas.stage.pivot.x},${canvas.stage.pivot.y},s=${canvas.stage.scale.x})`);
          }
        } finally {
          if (!rFs._disposed) rFs._halt();
          FinisherRunner._tickCamera(1000);
        }

        // 8l-3. cameraPunch (+zoom, Dutch angle stage.rotation, directional kick, elastic settle)
        //       + dollyCamera (dolly-in -> sharp pull-back)
        canvas.stage.pivot.set(200, 150);
        canvas.stage.scale.set(1, 1);
        canvas.stage.rotation = 0;
        const rP = new FinisherRunner({ effectId: 'cam-punch', token, seed: 303, options: { intensity: 1, camera: true } });
        canvas.app.ticker.remove(rP._tickFn);
        try {
          const zP2 = rP.zoomCamera({ scale: 1.5, ms: 64, holdMs: 1200, returnMs: 64 });
          for (let i = 0; i < 5; i++) { stepBoth([rP], 16, 1); await Promise.resolve(); }
          rP.cameraPunch({ zoom: 0.18, tiltDeg: 2.4, kick: 24, dir: { x: 1, y: 0 }, attackMs: 48, holdMs: 80, releaseMs: 240 });
          stepBoth([rP], 16, 3); // 48ms peak!
          if (canvas.stage.scale.x <= 1.7) {
            throw new Error(`cameraPunch did not boost zoom on peak (scale=${canvas.stage.scale.x})`);
          }
          if (canvas.stage.rotation <= 0.03) {
            throw new Error(`cameraPunch did not apply Dutch angle tilt (rot=${canvas.stage.rotation})`);
          }
          if (canvas.stage.pivot.x <= token.center.x + 8) {
            throw new Error(`cameraPunch did not apply directional kick (pivot.x=${canvas.stage.pivot.x})`);
          }
          // Let impulse settle completely (hold 80 + release 240 = 320ms -> 22 ticks)
          stepBoth([rP], 16, 22);
          if (canvas.stage.rotation !== 0) {
            throw new Error(`cameraPunch did not settle rotation back to 0 (rot=${canvas.stage.rotation})`);
          }

          // dolly-in (1.5 -> 1.74) then sharp pull-back (1.74 -> 1.34)
          const dIn = rP.dollyCamera({ scale: 1.74, x: token.center.x, y: token.center.y, ms: 96, ease: Ease.inOutSine });
          for (let i = 0; i < 7; i++) { stepBoth([rP], 16, 1); await Promise.resolve(); }
          await dIn;
          if (Math.abs(canvas.stage.scale.x - 1.74) > 0.03) {
            throw new Error(`dollyCamera dolly-in missed target 1.74 (scale=${canvas.stage.scale.x})`);
          }
          const dOut = rP.dollyCamera({ scale: 1.34, x: token.center.x, y: token.center.y, ms: 64, ease: Ease.outCubic });
          for (let i = 0; i < 5; i++) { stepBoth([rP], 16, 1); await Promise.resolve(); }
          await dOut;
          if (Math.abs(canvas.stage.scale.x - 1.34) > 0.03) {
            throw new Error(`dollyCamera pull-back missed target 1.34 (scale=${canvas.stage.scale.x})`);
          }

          rP._halt();
          for (let i = 0; i < 10; i++) { FinisherRunner._tickCamera(16); await Promise.resolve(); }
          await zP2;
          if (canvas.stage.pivot.x !== 200 || canvas.stage.scale.x !== 1 || canvas.stage.rotation !== 0) {
            throw new Error(`halt return after punch/dolly drifted: x=${canvas.stage.pivot.x} s=${canvas.stage.scale.x} r=${canvas.stage.rotation}`);
          }
        } finally {
          if (!rP._disposed) rP._halt();
          Hooks.callAll('canvasTearDown');
        }

        // 8l-4. photosensitiveMode suppresses cameraPunch tilt/zoom/kick; options.camera===false skips camera completely
        canvas.stage.pivot.set(200, 150);
        canvas.stage.scale.set(1, 1);
        canvas.stage.rotation = 0;
        globalThis.canvas.photosensitiveMode = true;
        const rPhotoCam = new FinisherRunner({ effectId: 'cam-photo', token, seed: 304, options: { intensity: 1, camera: true } });
        canvas.app.ticker.remove(rPhotoCam._tickFn);
        try {
          rPhotoCam.cameraPunch({ zoom: 0.2, tiltDeg: 2.8, kick: 30 });
          stepBoth([rPhotoCam], 16, 3);
          if (canvas.stage.rotation !== 0 || FinisherRunner._getCinemaState().cameraImpulses !== 0) {
            throw new Error('photosensitiveMode did not suppress cameraPunch');
          }
        } finally {
          if (!rPhotoCam._disposed) rPhotoCam._halt();
          globalThis.canvas.photosensitiveMode = false;
          Hooks.callAll('canvasTearDown');
        }

        const rCamOff = new FinisherRunner({ effectId: 'cam-off', token, seed: 305, options: { intensity: 1, camera: false } });
        canvas.app.ticker.remove(rCamOff._tickFn);
        try {
          await rCamOff.zoomCamera({ scale: 1.6, ms: 64, holdMs: 64, returnMs: 64 });
          await rCamOff.focusShift({ toScale: 1.6, focusMs: 64, panMs: 64 });
          await rCamOff.dollyCamera({ scale: 1.8, ms: 64 });
          rCamOff.cameraPunch({ zoom: 0.2, tiltDeg: 2.5, kick: 24 });
          if (FinisherRunner._getCinemaState().cameraActive || canvas.stage.scale.x !== 1 || canvas.stage.rotation !== 0) {
            throw new Error('options.camera===false must leave camera untouched');
          }
        } finally {
          if (!rCamOff._disposed) rCamOff._halt();
        }

        // 8l-5. Refcount across overlapping camera runners: origin preserved until last runner exits
        canvas.stage.pivot.set(100, 120);
        canvas.stage.scale.set(1, 1);
        canvas.stage.rotation = 0;
        const rA = new FinisherRunner({ effectId: 'cam-ref-a', token, seed: 306, options: { intensity: 1, camera: true } });
        const rB = new FinisherRunner({ effectId: 'cam-ref-b', token: attackerTok, seed: 307, options: { intensity: 1, camera: true } });
        canvas.app.ticker.remove(rA._tickFn);
        canvas.app.ticker.remove(rB._tickFn);
        try {
          const pA = rA.zoomCamera({ scale: 1.5, ms: 64, holdMs: 600, returnMs: 64 });
          stepBoth([rA, rB], 16, 4);
          const pB = rB.zoomCamera({ scale: 1.6, ms: 64, holdMs: 600, returnMs: 64 });
          stepBoth([rA, rB], 16, 4);
          if (FinisherRunner._getCinemaState().cameraDepth !== 2) {
            throw new Error(`expected cameraDepth=2, got ${FinisherRunner._getCinemaState().cameraDepth}`);
          }
          rA._halt();
          await pA;
          stepBoth([rB], 16, 4);
          if (FinisherRunner._getCinemaState().cameraDepth !== 1 || !FinisherRunner._getCinemaState().cameraActive) {
            throw new Error('first runner exit released camera while second runner was still active');
          }
          rB._halt();
          for (let i = 0; i < 8; i++) { FinisherRunner._tickCamera(16); await Promise.resolve(); }
          await pB;
          if (FinisherRunner._getCinemaState().cameraActive || canvas.stage.pivot.x !== 100 || canvas.stage.pivot.y !== 120 || canvas.stage.scale.x !== 1) {
            throw new Error(`refcount return did not restore original (100,120,1): (${canvas.stage.pivot.x},${canvas.stage.pivot.y},${canvas.stage.scale.x})`);
          }
        } finally {
          if (!rA._disposed) rA._halt();
          if (!rB._disposed) rB._halt();
          Hooks.callAll('canvasTearDown');
        }

        // 8l-6. Cinema atmosphere: dynamic vignette + 7.5% letterbox bars + refcount + cinematic:false opt-out
        const barCalls = [];
        globalThis.showstopper = globalThis.showstopper ?? {};
        globalThis.showstopper.cinematicBars = {
          showLocal: (dur, h) => barCalls.push({ op: 'show', dur, h }),
          hideLocal: () => barCalls.push({ op: 'hide' })
        };
        const rAtmo1 = new FinisherRunner({ effectId: 'atmo-1', token, seed: 308, options: { intensity: 1, camera: false, cinematic: true } });
        const rAtmo2 = new FinisherRunner({ effectId: 'atmo-2', token: attackerTok, seed: 309, options: { intensity: 1, camera: false, cinematic: true } });
        canvas.app.ticker.remove(rAtmo1._tickFn);
        canvas.app.ticker.remove(rAtmo2._tickFn);
        try {
          rAtmo1.startCinematicAtmosphere({ duration: 3000, barHeight: 7.5, bars: true, vignette: true });
          const stA1 = FinisherRunner._getCinemaState();
          if (stA1.atmoDepth !== 1 || !stA1.atmoVignette) {
            throw new Error('startCinematicAtmosphere did not mount dynamic vignette');
          }
          if (barCalls.length !== 1 || barCalls[0].op !== 'show' || barCalls[0].h !== 7.5) {
            throw new Error(`expected 7.5% letterbox showLocal call, got ${JSON.stringify(barCalls)}`);
          }
          rAtmo1.vignettePulse({ peak: 0.34, holdMs: 80, releaseMs: 200 });
          if (stA1.atmoVignette.style.opacity !== '0.34') {
            throw new Error(`vignettePulse did not deepen vignette opacity to 0.34 (got ${stA1.atmoVignette.style.opacity})`);
          }
          rAtmo2.startCinematicAtmosphere({ duration: 3000, barHeight: 7.5, bars: true, vignette: true });
          rAtmo1._halt();
          if (barCalls.some(c => c.op === 'hide') || FinisherRunner._getCinemaState().atmoDepth !== 1) {
            throw new Error('first runner exit hid letterbox bars while second runner was active');
          }
          rAtmo2._halt();
          if (!barCalls.some(c => c.op === 'hide') || FinisherRunner._getCinemaState().atmoDepth !== 0) {
            throw new Error('last runner exit did not hide letterbox bars');
          }
          if (stA1.atmoVignette.style.opacity !== '0') {
            throw new Error(`vignette did not fade to 0 on release (opacity=${stA1.atmoVignette.style.opacity})`);
          }
          Hooks.callAll('canvasTearDown');
          if (FinisherRunner._getCinemaState().atmoVignette !== null) {
            throw new Error('canvasTearDown did not immediately remove vignette node');
          }
        } finally {
          if (!rAtmo1._disposed) rAtmo1._halt();
          if (!rAtmo2._disposed) rAtmo2._halt();
          Hooks.callAll('canvasTearDown');
        }

        // 8l-8. Standalone cameraPunch promoted cleanly by dollyCamera / zoomCamera (no premature release(0))
        canvas.stage.pivot.set(200, 150);
        canvas.stage.scale.set(1, 1);
        canvas.stage.rotation = 0;
        const rProm = new FinisherRunner({ effectId: 'cam-promote', token, seed: 310, options: { intensity: 1, camera: true } });
        canvas.app.ticker.remove(rProm._tickFn);
        try {
          rProm.cameraPunch({ zoom: 0.15, tiltDeg: 2.0, kick: 12, attackMs: 32, holdMs: 32, releaseMs: 64 });
          stepBoth([rProm], 16, 2); // 32ms
          const dP = rProm.dollyCamera({ scale: 1.7, x: token.center.x, y: token.center.y, ms: 320, ease: Ease.linear });
          // Step past punch total (128ms) while dollyCamera is still mid-flight (160ms of 320ms)
          for (let i = 0; i < 10; i++) { stepBoth([rProm], 16, 1); await Promise.resolve(); }
          const stMid = FinisherRunner._getCinemaState();
          if (!stMid.cameraActive || stMid.cameraDepth !== 1 || canvas.stage.scale.x < 1.25) {
            throw new Error(`punch expiry clobbered dollyCamera: state=${JSON.stringify(stMid)} scale=${canvas.stage.scale.x}`);
          }
          for (let i = 0; i < 12; i++) { stepBoth([rProm], 16, 1); await Promise.resolve(); }
          await dP;
          if (Math.abs(canvas.stage.scale.x - 1.7) > 0.03) {
            throw new Error(`promoted dollyCamera did not reach 1.7 (scale=${canvas.stage.scale.x})`);
          }
          rProm._halt();
          // Must return smoothly over returnMs (default 550ms), NOT snap immediately on 1 tick
          FinisherRunner._tickCamera(16);
          if (!FinisherRunner._getCinemaState().cameraActive || canvas.stage.scale.x <= 1.05) {
            throw new Error(`promoted camera snapped instantly instead of smooth return (scale=${canvas.stage.scale.x})`);
          }
          for (let i = 0; i < 45; i++) { FinisherRunner._tickCamera(16); await Promise.resolve(); }
          if (FinisherRunner._getCinemaState().cameraActive || canvas.stage.scale.x !== 1) {
            throw new Error(`promoted camera failed smooth return (scale=${canvas.stage.scale.x})`);
          }
        } finally {
          if (!rProm._disposed) rProm._halt();
          Hooks.callAll('canvasTearDown');
        }

        // 8l-9. focusShift Beat A/holdFrom superseded by dollyCamera: delayed Beat B must NOT overwrite dollyCamera
        canvas.stage.pivot.set(200, 150);
        canvas.stage.scale.set(1, 1);
        canvas.stage.rotation = 0;
        const rRace = new FinisherRunner({
          effectId: 'cam-race', token, seed: 311,
          options: { intensity: 1, camera: true, attackerId: attackerTok.id }
        });
        canvas.app.ticker.remove(rRace._tickFn);
        try {
          const fsRace = rRace.focusShift({ fromScale: 1.32, toScale: 1.44, focusMs: 64, holdFromMs: 48, panMs: 128, holdMs: 200, returnMs: 64 });
          stepBoth([rRace], 16, 5); // 80ms: Beat A finished, currently in holdFromMs
          await Promise.resolve();
          const dRace = rRace.dollyCamera({ scale: 1.78, x: token.center.x, y: token.center.y, ms: 160, ease: Ease.linear });
          // Advance past holdFromMs + dolly ms; Beat B must NOT pull scale back to 1.44
          for (let i = 0; i < 12; i++) { stepBoth([rRace], 16, 1); await Promise.resolve(); }
          await dRace;
          if (Math.abs(canvas.stage.scale.x - 1.78) > 0.04) {
            throw new Error(`focusShift Beat B overwrote newer dollyCamera (scale=${canvas.stage.scale.x}, expected ~1.78)`);
          }
          rRace._halt();
          await fsRace;
        } finally {
          if (!rRace._disposed) rRace._halt();
          Hooks.callAll('canvasTearDown');
        }

        // 8l-10. cameraPunch holds full peak across a long hitstop and releases cleanly after hitstop ends
        canvas.stage.pivot.set(200, 150);
        canvas.stage.scale.set(1, 1);
        canvas.stage.rotation = 0;
        const rHsP = new FinisherRunner({ effectId: 'cam-hs-punch', token, seed: 312, options: { intensity: 1, camera: true } });
        canvas.app.ticker.remove(rHsP._tickFn);
        try {
          rHsP.cameraPunch({ zoom: 0.18, tiltDeg: 2.4, kick: 20, dir: { x: 1, y: 0 }, attackMs: 32, holdMs: 40, releaseMs: 120 });
          const hsP = rHsP.hitstop(240, { timeScale: 0.02, jitter: 0 });
          // Step 192ms inside the 240ms hitstop (longer than attack+hold+release = 192ms without hitstop-freeze!)
          stepBoth([rHsP], 16, 12);
          if (canvas.stage.scale.x < 1.16 || canvas.stage.rotation < 0.035) {
            throw new Error(`cameraPunch decayed prematurely during active hitstop (scale=${canvas.stage.scale.x}, rot=${canvas.stage.rotation})`);
          }
          // Finish hitstop (remaining ~64ms) then let punch release (~160ms)
          stepBoth([rHsP], 16, 5);
          await hsP;
          stepBoth([rHsP], 16, 14);
          if (canvas.stage.rotation !== 0 || FinisherRunner._getCinemaState().cameraImpulses !== 0) {
            throw new Error(`cameraPunch did not release after hitstop ended (rot=${canvas.stage.rotation})`);
          }
        } finally {
          if (!rHsP._disposed) rHsP._halt();
          Hooks.callAll('canvasTearDown');
        }

        // 8l-11. Real canvas.pan branch (__sstInternal: true), SmoothCamera cancellation, and low saved.s (< 0.25)
        const prevPanFn = canvas.pan;
        const prevSmooth = globalThis.showstopper?.smoothCamera;
        const panCalls = [];
        let smoothCancels = 0;
        canvas.pan = (opts) => {
          panCalls.push({ ...opts });
          if (Number.isFinite(opts?.x) && Number.isFinite(opts?.y)) canvas.stage.pivot.set(opts.x, opts.y);
          if (Number.isFinite(opts?.scale)) canvas.stage.scale.set(opts.scale, opts.scale);
        };
        globalThis.showstopper = globalThis.showstopper ?? {};
        globalThis.showstopper.smoothCamera = {
          cancelPan: () => { smoothCancels++; },
          cancelZoom: () => { smoothCancels++; },
          cancelAll: () => { smoothCancels++; }
        };
        canvas.stage.pivot.set(400, 300);
        canvas.stage.scale.set(0.18, 0.18);
        canvas.stage.rotation = 0;
        const rPan = new FinisherRunner({ effectId: 'cam-pan-low', token, seed: 313, options: { intensity: 1, camera: true } });
        canvas.app.ticker.remove(rPan._tickFn);
        try {
          const zLow = rPan.zoomCamera({ scale: 1.2, ms: 64, holdMs: 32, returnMs: 64 });
          for (let i = 0; i < 12; i++) { stepBoth([rPan], 16, 1); await Promise.resolve(); }
          await zLow;
          if (!panCalls.length || !panCalls.every(c => c.__sstInternal === true)) {
            throw new Error(`canvas.pan not called with __sstInternal:true (${JSON.stringify(panCalls.slice(0, 3))})`);
          }
          if (smoothCancels < 2) {
            throw new Error(`SmoothCamera cancelPan/cancelZoom not invoked during camera frames (${smoothCancels})`);
          }
          // Check mid-return scale went below 0.25 smoothly (not clamped at 0.25 until snap)
          const subQuarter = panCalls.some(c => c.scale < 0.24 && c.scale > 0.18);
          if (!subQuarter || Math.abs(canvas.stage.scale.x - 0.18) > 1e-6) {
            throw new Error(`low saved.s (0.18) was clamped at 0.25 or drifted (final=${canvas.stage.scale.x}, subQuarter=${subQuarter})`);
          }
        } finally {
          if (!rPan._disposed) rPan._halt();
          canvas.pan = prevPanFn;
          if (globalThis.showstopper) globalThis.showstopper.smoothCamera = prevSmooth;
          Hooks.callAll('canvasTearDown');
        }

        // 8l-12. Independent atmosphere refcount (bars-only vs vignette-only + max barHeight + safety duration)
        barCalls.length = 0;
        const rBarsOnly = new FinisherRunner({ effectId: 'atmo-bars', token, seed: 314, options: { intensity: 1, camera: false } });
        const rVigOnly = new FinisherRunner({ effectId: 'atmo-vig', token: attackerTok, seed: 315, options: { intensity: 1, camera: false } });
        canvas.app.ticker.remove(rBarsOnly._tickFn);
        canvas.app.ticker.remove(rVigOnly._tickFn);
        try {
          rBarsOnly.startCinematicAtmosphere({ duration: 2300, barHeight: 12, bars: true, vignette: false });
          rVigOnly.startCinematicAtmosphere({ duration: 3000, barHeight: 7.5, bars: false, vignette: true });
          const stInd = FinisherRunner._getCinemaState();
          if (stInd.atmoBarsDepth !== 1 || stInd.atmoVignetteDepth !== 1) {
            throw new Error(`independent atmosphere depths wrong: ${JSON.stringify(stInd)}`);
          }
          if (barCalls.length !== 1 || barCalls[0].dur < 5800 || barCalls[0].h !== 12) {
            throw new Error(`expected safety duration >= 5800ms & h=12, got ${JSON.stringify(barCalls)}`);
          }
          // Exiting bars-only runner must hide bars immediately while keeping vignette alive for rVigOnly
          rBarsOnly._halt();
          const stAfterBars = FinisherRunner._getCinemaState();
          if (stAfterBars.atmoBarsDepth !== 0 || stAfterBars.atmoVignetteDepth !== 1 || !barCalls.some(c => c.op === 'hide')) {
            throw new Error(`bars-only release failed independent teardown: ${JSON.stringify(stAfterBars)} ${JSON.stringify(barCalls)}`);
          }
          rVigOnly._halt();
          if (FinisherRunner._getCinemaState().atmoVignetteDepth !== 0) {
            throw new Error('vignette-only release did not drop vignetteDepth to 0');
          }
        } finally {
          if (!rBarsOnly._disposed) rBarsOnly._halt();
          if (!rVigOnly._disposed) rVigOnly._halt();
          Hooks.callAll('canvasTearDown');
        }

        // 8l-13. Normal completion (fx.complete -> _dispose) resolves pending fire-and-forget focusShift & _halt drops impulses
        canvas.stage.pivot.set(200, 150);
        canvas.stage.scale.set(1, 1);
        canvas.stage.rotation = 0;
        const rNorm = new FinisherRunner({ effectId: 'cam-norm-done', token, seed: 316, options: { intensity: 1, camera: true } });
        canvas.app.ticker.remove(rNorm._tickFn);
        try {
          let fsResolved = false;
          const fsLong = rNorm.focusShift({ toScale: 1.5, focusMs: 32, panMs: 32, holdMs: 9000, returnMs: 48 }).then(() => { fsResolved = true; });
          stepBoth([rNorm], 16, 4);
          // Simulate normal fx.complete() -> _dispose() while focusShift is still in holdMs=9000
          rNorm._dispose();
          for (let i = 0; i < 6; i++) { FinisherRunner._tickCamera(16); await Promise.resolve(); }
          await fsLong;
          if (!fsResolved) throw new Error('pending focusShift did not resolve on normal _dispose()');
        } finally {
          if (!rNorm._disposed) rNorm._halt();
          Hooks.callAll('canvasTearDown');
        }

        // 8l-14. Live two-subject pair framing & continuous tracking (zooms out past saved.s to keep both inside 2.39:1 bars)
        {
          const prevWindow = globalThis.window;
          const prevScreenDims = canvas.screenDimensions;
          const pairAtk = {
            ...attackerTok,
            id: 'pair-atk',
            w: 100,
            h: 100,
            center: { x: 850, y: 850 },
            bounds: new FakeRect(800, 800, 100, 100),
            mesh: new FakeSprite(tokenMeshTexture)
          };
          pairAtk.mesh.x = 850;
          pairAtk.mesh.y = 850;
          const pairVic = {
            ...token,
            id: 'pair-vic',
            w: 100,
            h: 100,
            center: { x: 1026, y: 1325 },
            bounds: new FakeRect(976, 1275, 100, 100)
          };
          const prevGet = canvas.tokens.get;
          globalThis.window = { innerWidth: 1600, innerHeight: 1000 };
          canvas.screenDimensions = [1600, 1000];
          canvas.tokens.get = (id) => (id === 'pair-atk' ? pairAtk : id === 'pair-vic' ? pairVic : prevGet(id));
          canvas.stage.pivot.set(1026, 1325);
          canvas.stage.scale.set(1.4, 1.4);
          canvas.stage.rotation = 0;
          const rPair = new FinisherRunner({
            effectId: 'cam-pair-track',
            token: pairVic,
            seed: 317,
            options: { intensity: 1, camera: true, cinematic: true, attackerId: 'pair-atk', attackerToken: pairAtk }
          });
          canvas.app.ticker.remove(rPair._tickFn);
          const visH = Math.min(1000, 1600 / 2.39);
          const barPx = (1000 - visH) * 0.5;
          const inVisible = (pt, px, py, s) => {
            const sx = 800 + (pt.x - px) * s;
            const sy = 500 + (pt.y - py) * s;
            return sx >= 0 && sx <= 1600 && sy >= barPx && sy <= 1000 - barPx;
          };
          try {
            const fsPair = rPair.focusShift({ fromScale: 1.34, toScale: 1.5, focusMs: 80, holdFromMs: 40, panMs: 120, holdMs: 400, returnMs: 80 });
            for (let i = 0; i < 20; i++) { stepBoth([rPair], 16, 1); await Promise.resolve(); }
            if (!(canvas.stage.scale.x < 1.0)) {
              throw new Error(`8l-14 camera did not zoom out from 1.4 to frame pair (scale=${canvas.stage.scale.x})`);
            }
            if (!inVisible({ x: 850, y: 850 }, canvas.stage.pivot.x, canvas.stage.pivot.y, canvas.stage.scale.x)
              || !inVisible({ x: 1026, y: 1325 }, canvas.stage.pivot.x, canvas.stage.pivot.y, canvas.stage.scale.x)) {
              throw new Error(`8l-14 initial pair not inside 2.39:1 viewport: pivot=(${canvas.stage.pivot.x},${canvas.stage.pivot.y}) scale=${canvas.stage.scale.x}`);
            }
            const beforeScale = canvas.stage.scale.x;
            rPair.setLiveAttackerPos(600, 700);
            rPair.setLiveVictimPos(1300, 1550);
            for (let i = 0; i < 30; i++) { stepBoth([rPair], 16, 1); await Promise.resolve(); }
            if (!(canvas.stage.scale.x < beforeScale)) {
              throw new Error(`8l-14 tracker did not zoom out for wider live positions (before=${beforeScale}, after=${canvas.stage.scale.x})`);
            }
            if (!inVisible({ x: 600, y: 700 }, canvas.stage.pivot.x, canvas.stage.pivot.y, canvas.stage.scale.x)
              || !inVisible({ x: 1300, y: 1550 }, canvas.stage.pivot.x, canvas.stage.pivot.y, canvas.stage.scale.x)) {
              throw new Error(`8l-14 moved pair not inside 2.39:1 viewport: pivot=(${canvas.stage.pivot.x},${canvas.stage.pivot.y}) scale=${canvas.stage.scale.x}`);
            }
            rPair._halt();
            for (let i = 0; i < 60; i++) { FinisherRunner._tickCamera(16); await Promise.resolve(); }
            await fsPair;
            if (Math.abs(canvas.stage.pivot.x - 1026) > 1e-4 || Math.abs(canvas.stage.pivot.y - 1325) > 1e-4 || Math.abs(canvas.stage.scale.x - 1.4) > 1e-4 || canvas.stage.rotation !== 0) {
              throw new Error(`8l-14 return drifted: pivot=(${canvas.stage.pivot.x},${canvas.stage.pivot.y}) scale=${canvas.stage.scale.x} rot=${canvas.stage.rotation}`);
            }
          } finally {
            if (!rPair._disposed) rPair._halt();
            canvas.tokens.get = prevGet;
            canvas.screenDimensions = prevScreenDims;
            globalThis.window = prevWindow;
            Hooks.callAll('canvasTearDown');
          }
        }

        // 8l-15. Explicit-coordinate zoomCamera/dollyCamera clear playLeadIn live pair tracker (sniper scope alignment)
        {
          const prevWindow = globalThis.window;
          const prevScreenDims = canvas.screenDimensions;
          const pairAtk = {
            ...attackerTok,
            id: 'scope-atk',
            w: 100,
            h: 100,
            center: { x: 850, y: 850 },
            bounds: new FakeRect(800, 800, 100, 100),
            mesh: new FakeSprite(tokenMeshTexture)
          };
          pairAtk.mesh.x = 850;
          pairAtk.mesh.y = 850;
          const pairVic = {
            ...token,
            id: 'scope-vic',
            w: 100,
            h: 100,
            center: { x: 1026, y: 1325 },
            bounds: new FakeRect(976, 1275, 100, 100)
          };
          const prevGet = canvas.tokens.get;
          globalThis.window = { innerWidth: 1600, innerHeight: 1000 };
          canvas.screenDimensions = [1600, 1000];
          canvas.tokens.get = (id) => (id === 'scope-atk' ? pairAtk : id === 'scope-vic' ? pairVic : prevGet(id));
          canvas.stage.pivot.set(1026, 1325);
          canvas.stage.scale.set(1.4, 1.4);
          canvas.stage.rotation = 0;
          const rScope = new FinisherRunner({
            effectId: 'cam-scope-clear',
            token: pairVic,
            seed: 318,
            options: { intensity: 1, camera: true, cinematic: true, attackerId: 'scope-atk', attackerToken: pairAtk }
          });
          canvas.app.ticker.remove(rScope._tickFn);
          const visH = Math.min(1000, 1600 / 2.39);
          const barPx = (1000 - visH) * 0.5;
          const inVisible = (pt, px, py, s) => {
            const sx = 800 + (pt.x - px) * s;
            const sy = 500 + (pt.y - py) * s;
            return sx >= 0 && sx <= 1600 && sy >= barPx && sy <= 1000 - barPx;
          };
          try {
            const leadP = rScope.playLeadIn({ camera: true, durationMs: 80 });
            for (let i = 0; i < 8; i++) { stepBoth([rScope], 16, 1); await Promise.resolve(); }
            await leadP;
            if (Math.hypot(canvas.stage.pivot.x - pairVic.center.x, canvas.stage.pivot.y - pairVic.center.y) < 50) {
              throw new Error(`8l-15 playLeadIn did not move pivot toward pair midpoint: (${canvas.stage.pivot.x},${canvas.stage.pivot.y})`);
            }

            const zcP = rScope.zoomCamera({
              scale: 1.2,
              x: pairVic.center.x,
              y: pairVic.center.y,
              ms: 120,
              holdMs: 200,
              returnMs: 80,
              ease: Ease.outCubic
            });
            for (let i = 0; i < 16; i++) { stepBoth([rScope], 16, 1); await Promise.resolve(); }
            if (Math.abs(canvas.stage.pivot.x - pairVic.center.x) > 1 || Math.abs(canvas.stage.pivot.y - pairVic.center.y) > 1) {
              throw new Error(`8l-15 zoomCamera explicit target pulled off victim: pivot=(${canvas.stage.pivot.x},${canvas.stage.pivot.y}) expected=(${pairVic.center.x},${pairVic.center.y})`);
            }

            const dAtkP = rScope.dollyCamera({ x: pairAtk.center.x, y: pairAtk.center.y, scale: 1.14, ms: 60 });
            for (let i = 0; i < 10; i++) { stepBoth([rScope], 16, 1); await Promise.resolve(); }
            await dAtkP;
            if (Math.abs(canvas.stage.pivot.x - pairAtk.center.x) > 1 || Math.abs(canvas.stage.pivot.y - pairAtk.center.y) > 1) {
              throw new Error(`8l-15 dollyCamera explicit attacker target drifted: pivot=(${canvas.stage.pivot.x},${canvas.stage.pivot.y}) expected=(${pairAtk.center.x},${pairAtk.center.y})`);
            }

            const dPairP = rScope.dollyCamera({ x: pairVic.center.x, y: pairVic.center.y, scale: 1.24, ms: 120 });
            for (let i = 0; i < 16; i++) { stepBoth([rScope], 16, 1); await Promise.resolve(); }
            await dPairP;
            if (!inVisible(pairAtk.center, canvas.stage.pivot.x, canvas.stage.pivot.y, canvas.stage.scale.x)
              || !inVisible(pairVic.center, canvas.stage.pivot.x, canvas.stage.pivot.y, canvas.stage.scale.x)) {
              throw new Error(`8l-15 pair dollyCamera did not re-enable pair framing: pivot=(${canvas.stage.pivot.x},${canvas.stage.pivot.y}) scale=${canvas.stage.scale.x}`);
            }

            rScope._halt();
            for (let i = 0; i < 60; i++) { FinisherRunner._tickCamera(16); await Promise.resolve(); }
            await zcP;
            if (Math.abs(canvas.stage.pivot.x - 1026) > 1e-4 || Math.abs(canvas.stage.pivot.y - 1325) > 1e-4 || Math.abs(canvas.stage.scale.x - 1.4) > 1e-4 || canvas.stage.rotation !== 0) {
              throw new Error(`8l-15 return drifted: pivot=(${canvas.stage.pivot.x},${canvas.stage.pivot.y}) scale=${canvas.stage.scale.x} rot=${canvas.stage.rotation}`);
            }
          } finally {
            if (!rScope._disposed) rScope._halt();
            canvas.tokens.get = prevGet;
            canvas.screenDimensions = prevScreenDims;
            globalThis.window = prevWindow;
            Hooks.callAll('canvasTearDown');
          }
        }
      } finally {
        pumpPaused = false;
        if (globalThis.showstopper) globalThis.showstopper.cinematicBars = origBars;
        canvas.stage.pivot.set(origPx, origPy);
        canvas.stage.scale.set(origSx, origSy);
        canvas.stage.rotation = origRot;
        tickers.length = 0;
      }

      // 8l-7. End-to-end live camera:true + attackerId run on real Plus finishers (or synthetic)
      //       verifying full camera restore and 0 leaked tickers
      {
        const sampleIds = hasPlus
          ? ['sniper-finisher', 'blackhole-finisher', 'singularity-finisher']
          : [classes[0].id];
        const origPx2 = canvas.stage.pivot.x;
        const origPy2 = canvas.stage.pivot.y;
        const origSx2 = canvas.stage.scale.x;
        const origRot2 = canvas.stage.rotation;
        const barEvents = [];
        const prevBars = globalThis.showstopper?.cinematicBars;
        globalThis.showstopper = globalThis.showstopper ?? {};
        globalThis.showstopper.cinematicBars = {
          showLocal: (dur, h, opts) => barEvents.push({ op: 'show', dur, h, opts }),
          hideLocal: () => barEvents.push({ op: 'hide' })
        };
        try {
          canvas.stage.pivot.set(300, 250);
          canvas.stage.scale.set(1, 1);
          canvas.stage.rotation = 0;
          for (const fid of sampleIds) {
            const cls = classes.find(c => c.id === fid);
            if (!cls) continue;
            token.destroyed = false; token.visible = true;
            token.mesh.visible = true; token.mesh.renderable = true;
            barEvents.length = 0;
            await cls.runLocal({
              id: cls.id,
              tokenIds: [token.id],
              seed: 707,
              options: { intensity: 1, camera: true, cinematic: true, attackerId: attackerTok.id, removeAfter: false, preview: true }
            });
            // Wait for smooth camera returnMs (~820ms simulated at 16ms/2ms = ~110ms wall)
            for (let i = 0; i < 160 && (tickers.length || FinisherRunner._getCinemaState().cameraActive); i++) {
              await new Promise(res => setTimeout(res, 5));
            }
            const st = FinisherRunner._getCinemaState();
            if (st.cameraActive || st.cameraAttached || tickers.length !== 0) {
              throw new Error(`${fid} camera:true leaked state/ticker: ${JSON.stringify(st)} tickers=${tickers.length}`);
            }
            if (canvas.stage.pivot.x !== 300 || canvas.stage.pivot.y !== 250 || canvas.stage.scale.x !== 1 || canvas.stage.rotation !== 0) {
              throw new Error(`${fid} camera:true drifted on return: (${canvas.stage.pivot.x},${canvas.stage.pivot.y},s=${canvas.stage.scale.x},r=${canvas.stage.rotation})`);
            }
            if (!barEvents.some(e => e.op === 'show' && Math.abs(e.h - 12.81) < 0.05 && e.opts?.elevated === true) || !barEvents.some(e => e.op === 'hide')) {
              throw new Error(`${fid} cinematic:true did not toggle dynamic 2.39:1 elevated letterbox bars: ${JSON.stringify(barEvents)}`);
            }
          }
          // Verify cinematic:false suppresses letterbox bars in runLocal
          barEvents.length = 0;
          const clsFirst = classes.find(c => c.id === sampleIds[0]) ?? classes[0];
          await clsFirst.runLocal({
            id: clsFirst.id,
            tokenIds: [token.id],
            seed: 708,
            options: { intensity: 1, camera: false, cinematic: false, removeAfter: false, preview: true }
          });
          if (barEvents.length !== 0) {
            throw new Error(`cinematic:false still triggered letterbox bars: ${JSON.stringify(barEvents)}`);
          }
        } finally {
          Hooks.callAll('canvasTearDown');
          if (globalThis.showstopper) globalThis.showstopper.cinematicBars = prevBars;
          canvas.stage.pivot.set(origPx2, origPy2);
          canvas.stage.scale.set(origSx2, origSx2);
          canvas.stage.rotation = origRot2;
          tickers.length = 0;
        }
      }
      // 8m. Global concurrency guard: two finishers NEVER run simultaneously (same token is
      //     deduplicated to 1 run; different tokens are serialized strictly one after another;
      //     duplicate runId and rapid repeat auto-triggers on the same token are dropped).
      {
        const { FinisherEffect } = await import(`${root}/scripts/cut-ins/finishers/finisher-effect.mjs`);
        let activeNow = 0;
        let maxConcurrent = 0;
        let totalRuns = 0;
        class ConcurrencyProbeFinisher extends FinisherEffect {
          static id = 'concurrency-probe-finisher';
          static synth = 'none';
          static playback = { duration: 400, camera: false, bars: false };
          static async play(ctx) {
            activeNow++;
            totalRuns++;
            if (activeNow > maxConcurrent) maxConcurrent = activeNow;
            try {
              await ctx.wait(80);
            } finally {
              activeNow--;
            }
          }
        }
        try {
          Hooks.callAll('canvasTearDown');
          // 1) Duplicate concurrent triggers on the SAME token -> deduplicated to 1 run
          await Promise.all([
            ConcurrencyProbeFinisher.runLocal({ id: 'concurrency-probe-finisher', tokenIds: [token.id], options: { camera: false, cinematic: false, preview: true } }),
            ConcurrencyProbeFinisher.runLocal({ id: 'concurrency-probe-finisher', tokenIds: [token.id], options: { camera: false, cinematic: false, preview: true } })
          ]);
          if (totalRuns !== 1 || maxConcurrent !== 1) {
            throw new Error(`same-token concurrent runs were not deduplicated: runs=${totalRuns}, maxConcurrent=${maxConcurrent}`);
          }

          // 2) Concurrent triggers on TWO DIFFERENT tokens -> serialized strictly (maxConcurrent === 1)
          totalRuns = 0;
          maxConcurrent = 0;
          await Promise.all([
            ConcurrencyProbeFinisher.runLocal({ id: 'concurrency-probe-finisher', tokenIds: [token.id], options: { camera: false, cinematic: false, preview: true } }),
            ConcurrencyProbeFinisher.runLocal({ id: 'concurrency-probe-finisher', tokenIds: [attackerTok.id], options: { camera: false, cinematic: false, preview: true } })
          ]);
          if (totalRuns !== 2 || maxConcurrent !== 1) {
            throw new Error(`cross-token concurrent runs overlapped: runs=${totalRuns}, maxConcurrent=${maxConcurrent}`);
          }

          // 3) Duplicate runId ignored
          totalRuns = 0;
          await ConcurrencyProbeFinisher.runLocal({ id: 'concurrency-probe-finisher', runId: 'dup-run-1', tokenIds: [token.id], options: { camera: false, cinematic: false, preview: true } });
          await ConcurrencyProbeFinisher.runLocal({ id: 'concurrency-probe-finisher', runId: 'dup-run-1', tokenIds: [token.id], options: { camera: false, cinematic: false, preview: true } });
          if (totalRuns !== 1) {
            throw new Error(`duplicate runId was not skipped: runs=${totalRuns}`);
          }

          // 4) Rapid sequential auto-finisher triggers on same token -> second dropped by AUTO_TOKEN_DEDUP_MS
          totalRuns = 0;
          token.document.hidden = false;
          await ConcurrencyProbeFinisher.runLocal({ id: 'concurrency-probe-finisher', tokenIds: [token.id], options: { camera: false, cinematic: false, hideAfter: false, auto: true } });
          await ConcurrencyProbeFinisher.runLocal({ id: 'concurrency-probe-finisher', tokenIds: [token.id], options: { camera: false, cinematic: false, hideAfter: false, auto: true } });
          if (totalRuns !== 1) {
            throw new Error(`repeat auto-finisher on same token was not deduplicated: runs=${totalRuns}`);
          }
        } finally {
          Hooks.callAll('canvasTearDown');
        }
      }
      // 8n. Audio-sync regressions: _halt() silences synth + local PSFX voices,
      //     event-driven fallback fires on beat() when PSFX is absent, sequential
      //     magic finishers suppress t=0 entryImpact echo on auto-chain, narrowed
      //     PSFX keys are used, and simultaneous climax layers stay <= 1.25.
      {
        const { playFinisherSound, playFinisherBeat, getActiveSynthVoiceCount, stopAllFinisherSounds } =
          await import(`${root}/scripts/cut-ins/finishers/finisher-audio.mjs`);
        const { FinisherRunner } = await import(`${root}/scripts/cut-ins/finishers/finisher-engine.mjs`);
        const psfxAudio = await import(`${root}/scripts/core/psfx-audio.mjs`);

        // 1) FinisherRunner._halt() must call stopAllFinisherSounds() and clear synth voices
        stopAllFinisherSounds();
        playFinisherSound('fire', 0.6);
        if (getActiveSynthVoiceCount() < 1) {
          throw new Error('expected active synth voice before _halt()');
        }
        const haltRunner = new FinisherRunner({
          effectId: 'audio-halt-test',
          token,
          seed: 1,
          options: { camera: false, cinematic: false }
        });
        haltRunner._halt();
        if (getActiveSynthVoiceCount() !== 0) {
          throw new Error(`FinisherRunner._halt() leaked synth voices: ${getActiveSynthVoiceCount()}`);
        }
        if (psfxAudio.getActiveLocalPsfxCount('finisher') !== 0) {
          throw new Error(`FinisherRunner._halt() leaked local PSFX voices: ${psfxAudio.getActiveLocalPsfxCount('finisher')}`);
        }

        // 2) Event-driven playFinisherBeat registers a cancellable synth voice
        playFinisherBeat('impactSlash', 0.6);
        if (getActiveSynthVoiceCount() < 1) {
          throw new Error('playFinisherBeat did not register an active voice');
        }
        stopAllFinisherSounds();
        if (getActiveSynthVoiceCount() !== 0) {
          throw new Error('stopAllFinisherSounds did not clear playFinisherBeat voices');
        }

        if (hasPlus) {
          const helpers = await import(`${root}/plus/scripts/cut-ins/finishers/helpers.mjs`);
          const { PSFX, createFinisherAudio } = helpers;

          // 3) Narrowed PSFX keys check (verified branches in Free + Patreon)
          const narrowedChecks = [
            ['SWOOSH_LIGHT', PSFX.SWOOSH_LIGHT[0], 'psfx.weapon-swooshes.light.v1.group06'],
            ['SWOOSH_HEAVY', PSFX.SWOOSH_HEAVY[0], 'psfx.weapon-swooshes.heavy.v1.group06'],
            ['FIREBALL', PSFX.FIREBALL[0], 'psfx.3rd-level-spells.fireball.v1.001.explosion'],
            ['CALL_LIGHTNING', PSFX.CALL_LIGHTNING[0], 'psfx.3rd-level-spells.call-lightning.v1.secondary'],
            ['DIVINE_SMITE', PSFX.DIVINE_SMITE[0], 'psfx.class-features.divine-smite.v1.001.target'],
            ['MISTY_STEP', PSFX.MISTY_STEP[0], 'psfx.2nd-level-spells.misty-step.v1.intro.generic'],
            ['LONGBOW', PSFX.LONGBOW[0], 'psfx.ranged-weapons.longbow.v1.05ft'],
            ['ACID_SPLASH', PSFX.ACID_SPLASH[0], 'psfx.cantrips.acid-splash.v1.05ft'],
            ['POISON_SPRAY', PSFX.POISON_SPRAY, 'psfx.cantrips.poison-spray.v1']
          ];
          for (const [name, actual, expected] of narrowedChecks) {
            if (actual !== expected) {
              throw new Error(`PSFX.${name} must prefer '${expected}', got '${actual}'`);
            }
          }

          // 4) Event-driven fallback without Sequencer/PSFX: startFallback() does not fire monolithic synth; beat() does
          const fakeCls = { getSoundPath: () => '', getSoundVolume: () => 0.8 };
          stopAllFinisherSounds();
          const noPsfxAudio = createFinisherAudio(fakeCls, PSFX.SWOOSH_LIGHT, 'slash', 0.8);
          if (noPsfxAudio.psfxAvailable) throw new Error('psfxAvailable must be false without Sequencer');
          noPsfxAudio.startFallback();
          if (getActiveSynthVoiceCount() !== 0) {
            throw new Error('startFallback() must defer to event-driven audio.beat() when probePath is set');
          }
          noPsfxAudio.beat(PSFX.IMPACT_SLASH, 0.7);
          if (getActiveSynthVoiceCount() < 1) {
            throw new Error('audio.beat() must trigger procedural one-shot beat when PSFX is absent');
          }
          stopAllFinisherSounds();

          // 5) Sequential magic echo suppression & 3-layer climax gain cap (<= 1.25) with mock Sequencer
          const prevSeq = globalThis.Sequencer;
          const prevSeqCls = globalThis.Sequence;
          const seqPlayed = [];
          const mockEntries = new Set([
            'psfx.impacts.magicaleffects.fire',
            'psfx.3rd-level-spells.fireball.v1.001.explosion',
            'psfx.weapon-swooshes.fire.v1',
            'psfx.cantrips.acid-splash.v1.05ft',
            'psfx.cantrips.poison-spray.v1',
            'psfx.ranged-weapons.longbow.v1.05ft',
            'psfx.impacts.slashing.v1',
            'psfx.impacts.bludgeoning.v1'
          ]);
          try {
            globalThis.Sequencer = { Database: { entryExists: (p) => mockEntries.has(p) } };
            globalThis.Sequence = class MockSeq {
              sound() {
                const rec = { file: null, volume: 0 };
                const b = {
                  file: (f) => { rec.file = f; return b; },
                  volume: (v) => { rec.volume = v; return b; },
                  startTime: () => b,
                  duration: () => b,
                  locally: () => b,
                  play: () => { seqPlayed.push(rec); return Promise.resolve(); }
                };
                return b;
              }
            };

            // Acid & Poison PSFX now enabled
            const acidAudio = createFinisherAudio(fakeCls, PSFX.ACID_SPLASH, 'acid', 0.88, { options: {} });
            const poisonAudio = createFinisherAudio(fakeCls, PSFX.POISON_SPRAY, 'poison', 0.88, { options: {} });
            if (!acidAudio.psfxAvailable || !poisonAudio.psfxAvailable) {
              throw new Error('acid and poison finishers must enable PSFX when acid-splash/poison-spray exist');
            }

            // Menu preview (no skipEntryImpactSfx) plays entryImpact; sequential auto-chain skips it
            seqPlayed.length = 0;
            const previewFire = createFinisherAudio(fakeCls, PSFX.IMPACT_FIRE, 'fire', 0.82, { options: { preview: true } });
            previewFire.beat(PSFX.IMPACT_FIRE, 0.84, { entryImpact: true });
            previewFire.beat(PSFX.FIREBALL, 0.62, { entryLayer: true });
            if (!seqPlayed.some((r) => r.file === 'psfx.impacts.magicaleffects.fire')) {
              throw new Error('menu preview must still play t=0 entryImpact PSFX');
            }

            seqPlayed.length = 0;
            const chainFire = createFinisherAudio(fakeCls, PSFX.IMPACT_FIRE, 'fire', 0.82, {
              options: { fromSequentialHit: true, skipEntryImpactSfx: true }
            });
            chainFire.beat(PSFX.IMPACT_FIRE, 0.84, { entryImpact: true });
            chainFire.beat(PSFX.FIREBALL, 0.62, { entryLayer: true });
            if (seqPlayed.some((r) => r.file === 'psfx.impacts.magicaleffects.fire')) {
              throw new Error('sequential auto-chain must skip redundant t=0 entryImpact PSFX');
            }
            if (!seqPlayed.some((r) => r.file === 'psfx.3rd-level-spells.fireball.v1.001.explosion')) {
              throw new Error('sequential auto-chain should still play softened secondary entryLayer');
            }

            // Climax 3-layer gain budget cap (sum of requested gains in 40ms window <= 1.25)
            seqPlayed.length = 0;
            const climaxCls = { getSoundPath: () => '', getSoundVolume: () => 1.0 };
            const climaxAudio = createFinisherAudio(climaxCls, PSFX.LONGBOW, 'bow', 0.86);
            climaxAudio.beat(PSFX.LONGBOW, 0.9);
            climaxAudio.beat(PSFX.IMPACT_SLASH, 0.9);
            climaxAudio.beat(PSFX.IMPACT_BLUNT, 0.9);
            const rawSum = seqPlayed.reduce((acc, r) => acc + r.volume, 0);
            if (rawSum > 1.26) {
              throw new Error(`3-layer climax sum exceeded 1.25 cap: got ${rawSum.toFixed(3)}`);
            }
          } finally {
            globalThis.Sequencer = prevSeq;
            globalThis.Sequence = prevSeqCls;
          }
        }
      }

      // 8o. Ranged-body (perforatable Canvas2D holes + pinned projectiles) & world-physics
      //     (wall-clamped movement, safe gun-kata paths, real wall/tile raycast ricochets).
      {
        const { FinisherRunner } = await import(`${root}/scripts/cut-ins/finishers/finisher-engine.mjs`);
        const prevWalls = canvas.walls;
        const prevTiles = canvas.tiles;
        const prevConfig = globalThis.CONFIG;
        const prevConst = globalThis.CONST;

        try {
          globalThis.CONST = {
            ...(prevConst ?? {}),
            WALL_MOVEMENT_TYPES: { NONE: 0, NORMAL: 20 },
            WALL_DOOR_STATES: { CLOSED: 0, OPEN: 1, LOCKED: 2 }
          };

          // Free FinisherRunner._clampDashToWalls stops before solid walls and ignores open doors / ethereal walls
          const dashRunner = new FinisherRunner({
            effectId: 'dash-wall-test',
            token,
            seed: 42,
            options: { camera: false, cinematic: false }
          });
          canvas.walls = {
            placeables: [
              { id: 'w-solid', document: { id: 'w-solid', c: [300, 0, 300, 600], move: 20, door: 0, ds: 0 } },
              { id: 'w-open', document: { id: 'w-open', c: [200, 0, 200, 600], move: 20, door: 1, ds: 1 } },
              { id: 'w-none', document: { id: 'w-none', c: [250, 0, 250, 600], move: 0, door: 0, ds: 0 } }
            ]
          };
          const clampedDash = dashRunner._clampDashToWalls({ x: 100, y: 300 }, { x: 450, y: 300 }, 30);
          if (clampedDash.x > 271 || clampedDash.x < 260) {
            throw new Error(`dashStrike wall clamp failed: expected x ~270 before wall at x=300, got x=${clampedDash.x}`);
          }
          dashRunner._halt();

          if (hasPlus) {
            const worldPhys = await import(`${root}/plus/scripts/cut-ins/finishers/world-physics.mjs`);
            const rangedBody = await import(`${root}/plus/scripts/cut-ins/finishers/ranged-body.mjs`);

            // 1) createPerforatableBody: punchHole uses destination-out + updates texture,
            //    pinProjectile attaches inside bodyContainer, cleanup destroys texture cleanly.
            const perfRunner = new FinisherRunner({
              effectId: 'perforatable-body-test',
              token,
              seed: 7,
              options: { camera: false, cinematic: false }
            });
            const perfCap = perfRunner.capture({ cols: 6, rows: 6 });
            const body = rangedBody.createPerforatableBody(perfRunner, perfCap);
            if (!body.bodyContainer || !body.ctx2d || !body.texture) {
              throw new Error('createPerforatableBody did not initialize Canvas2D texture and bodyContainer');
            }
            const beforeUpdates = body.texture.baseTexture._updates;
            body.punchHole(8, -6, 14, { smoke: false });
            const hasDestOut = body.ctx2d._ops.some((o) => o.op === 'fill' && o.gco === 'destination-out');
            if (!hasDestOut) {
              throw new Error('punchHole did not carve a destination-out cutout on Canvas2D');
            }
            if (body.texture.baseTexture._updates <= beforeUpdates) {
              throw new Error('punchHole did not call texture.baseTexture.update()');
            }
            if (perfRunner._transients.has(body.bodyContainer)) {
              throw new Error('createPerforatableBody leaked bodyContainer into _transients (causes 2.5s post-finisher hang)');
            }
            const pinNode = new PIXI.Graphics();
            perfRunner._addTransient(pinNode);
            body.pinProjectile(pinNode, 5, 5, 0.4, { quiver: false });
            if (pinNode.parent !== body.bodyContainer || !body.bodyContainer.children.includes(pinNode)) {
              throw new Error('pinProjectile did not attach projectile node inside bodyContainer');
            }
            if (perfRunner._transients.has(pinNode)) {
              throw new Error('pinProjectile left pinned node in _transients (causes post-finisher hang)');
            }
            const texRef = body.texture;
            perfRunner._halt();
            if (!texRef.destroyed) {
              throw new Error('createPerforatableBody cleanup did not destroy offscreen PIXI.Texture');
            }

            // 2) clampMovementToWalls & findSafeAttackerPath: stops before wall, never crosses wall,
            //    keeps gun-kata steps strictly on the open side of a wall.
            canvas.walls = {
              placeables: [
                { id: 'w-vert', document: { id: 'w-vert', c: [500, 100, 500, 900], move: 20, door: 0, ds: 0 } }
              ]
            };
            canvas.tiles = { placeables: [] };

            const cl = worldPhys.clampMovementToWalls({ x: 350, y: 500 }, { x: 650, y: 500 }, 28);
            if (!cl.hitWall) throw new Error('clampMovementToWalls must set hitWall: true when wall blocks move');
            if (cl.x >= 500 || cl.x > 473) {
              throw new Error(`clampMovementToWalls crossed or did not respect padRadius before x=500 wall: got x=${cl.x}`);
            }
            if (!cl.normal || cl.normal.x >= -0.9) {
              throw new Error(`clampMovementToWalls returned wrong wall normal: ${JSON.stringify(cl.normal)}`);
            }

            // Target is at (440, 500) just left of the vertical wall at x=500; attacker starts at (320, 500).
            // Desired gun-kata steps try to orbit behind x=500 (on the wrong side of the wall!).
            const atkStart = { x: 320, y: 500 };
            const tgtPos = { x: 440, y: 500 };
            const desiredGunfu = [
              { x: 560, y: 460 },
              { x: 560, y: 560 },
              { x: 380, y: 390 },
              { x: 540, y: 500 }
            ];
            const safePath = worldPhys.findSafeAttackerPath(atkStart, tgtPos, desiredGunfu, 26);
            if (safePath.length !== desiredGunfu.length) {
              throw new Error(`findSafeAttackerPath length mismatch: got ${safePath.length}`);
            }
            let prev = atkStart;
            for (let i = 0; i < safePath.length; i++) {
              const step = safePath[i];
              if (step.x >= 500) {
                throw new Error(`findSafeAttackerPath placed step ${i} across wall x=500: (${step.x}, ${step.y})`);
              }
              if (worldPhys.hasWallBetween(prev, step)) {
                throw new Error(`findSafeAttackerPath step ${i} transition crossed a wall`);
              }
              if (worldPhys.hasWallBetween(step, tgtPos)) {
                throw new Error(`findSafeAttackerPath step ${i} lost line-of-sight to target`);
              }
              prev = step;
            }

            // 3) findRealRicochetPoints:
            //    (a) real wall segment bounce with valid surface normal
            canvas.walls = {
              placeables: [
                { id: 'w-north', document: { id: 'w-north', c: [100, 200, 900, 200], move: 20, door: 0, ds: 0 } }
              ]
            };
            canvas.tiles = { placeables: [] };
            const wallBounces = worldPhys.findRealRicochetPoints({ x: 300, y: 400 }, { x: 700, y: 400 }, 2, () => 0.4, 100);
            if (!wallBounces.length || wallBounces[0].kind !== 'wall') {
              throw new Error(`findRealRicochetPoints did not bounce off real wall: ${JSON.stringify(wallBounces)}`);
            }
            if (Math.abs(wallBounces[0].y - 200) > 1 || wallBounces[0].ny < 0.9) {
              throw new Error(`findRealRicochetPoints wall bounce geometry/normal wrong: ${JSON.stringify(wallBounces[0])}`);
            }

            //    (b) unblocked tile edge bounce
            canvas.walls = { placeables: [] };
            canvas.tiles = {
              placeables: [
                { id: 't-pillar', visible: true, document: { id: 't-pillar', x: 440, y: 180, width: 120, height: 80, rotation: 0, hidden: false, roof: false, elevation: 0 } }
              ]
            };
            const tileBounces = worldPhys.findRealRicochetPoints({ x: 300, y: 420 }, { x: 700, y: 420 }, 1, () => 0.3, 100);
            if (!tileBounces.length || tileBounces[0].kind !== 'tile' || tileBounces[0].surfaceId !== 't-pillar') {
              throw new Error(`findRealRicochetPoints did not bounce off unblocked tile edge: ${JSON.stringify(tileBounces)}`);
            }

            //    (c) rejects a tile blocked behind a wall (wall sits between tile and duel, with open-door/one-way? No: solid wall blocks tile, so tile MUST NOT be chosen!)
            canvas.walls = {
              placeables: [
                { id: 'w-blocker', document: { id: 'w-blocker', c: [100, 300, 900, 300], move: 20, door: 0, ds: 0 } }
              ]
            };
            canvas.tiles = {
              placeables: [
                { id: 't-hidden-behind-wall', visible: true, document: { id: 't-hidden-behind-wall', x: 440, y: 120, width: 120, height: 80, rotation: 0, hidden: false, roof: false, elevation: 0 } }
              ]
            };
            const blockedTest = worldPhys.findRealRicochetPoints({ x: 300, y: 460 }, { x: 700, y: 460 }, 3, () => 0.5, 100);
            if (blockedTest.some((b) => b.surfaceId === 't-hidden-behind-wall')) {
              throw new Error(`findRealRicochetPoints selected a tile blocked behind a wall: ${JSON.stringify(blockedTest)}`);
            }
            if (!blockedTest.some((b) => b.kind === 'wall' && b.surfaceId === 'w-blocker')) {
              throw new Error(`findRealRicochetPoints should bounce off the nearer blocking wall instead: ${JSON.stringify(blockedTest)}`);
            }

            //    (d) empty open field -> falls back cleanly to kind: 'ground'
            canvas.walls = { placeables: [] };
            canvas.tiles = { placeables: [] };
            const groundBounces = worldPhys.findRealRicochetPoints({ x: 300, y: 460 }, { x: 700, y: 460 }, 3, () => 0.5, 100);
            if (groundBounces.length !== 3 || !groundBounces.every((b) => b.kind === 'ground')) {
              throw new Error(`findRealRicochetPoints empty-field fallback must return kind='ground': ${JSON.stringify(groundBounces)}`);
            }

            //    (e) grazing-incidence wall clamp: diagonal move approaching x=500 wall must keep full pad clearance
            canvas.walls = {
              placeables: [
                { id: 'w-grazing', document: { id: 'w-grazing', c: [500, 0, 500, 900], move: 20, door: 0, ds: 0 } }
              ]
            };
            canvas.tiles = { placeables: [] };
            const grazingCl = worldPhys.clampMovementToWalls({ x: 400, y: 300 }, { x: 485, y: 500 }, 30);
            if (!grazingCl.hitWall || grazingCl.x > 471) {
              throw new Error(`grazing clampMovementToWalls clipped into wall x=500 with pad=30: ${JSON.stringify(grazingCl)}`);
            }

            //    (f) 2-surface chained ricochet: corner walls with an obstacle blocking direct S1->target
            //        must NEVER return a broken single-hop that shoots through a wall, and must emit valid chain legs.
            canvas.walls = {
              placeables: [
                { id: 'w-north', document: { id: 'w-north', c: [100, 150, 850, 150], move: 20, door: 0, ds: 0 } },
                { id: 'w-east', document: { id: 'w-east', c: [850, 150, 850, 750], move: 20, door: 0, ds: 0 } },
                { id: 'w-mid', document: { id: 'w-mid', c: [480, 320, 480, 620], move: 20, door: 0, ds: 0 } }
              ]
            };
            const cornerAtk = { x: 300, y: 460 };
            const cornerTgt = { x: 660, y: 460 };
            const cornerBounces = worldPhys.findRealRicochetPoints(cornerAtk, cornerTgt, 4, () => 0.4, 100);
            if (!cornerBounces.length || cornerBounces.every((b) => b.kind === 'ground')) {
              throw new Error(`expected real wall ricochets in walled corner, got ${JSON.stringify(cornerBounces)}`);
            }
            if (!cornerBounces.some((b) => Array.isArray(b.chain) && b.chain.length === 2)) {
              throw new Error(`expected at least one 2-surface chained ricochet in walled corner, got ${JSON.stringify(cornerBounces)}`);
            }
            for (const b of cornerBounces) {
              const hops = b.chain?.length ? b.chain : [b];
              let prevPt = cornerAtk;
              for (const hop of hops) {
                const probe = { x: hop.x + hop.nx * 3.5, y: hop.y + hop.ny * 3.5 };
                const ignoreIds = [hop.surfaceId].filter(Boolean);
                if (worldPhys.hasWallBetween(prevPt, probe, ignoreIds.length ? { ignoreWallIds: ignoreIds } : undefined)) {
                  throw new Error(`ricochet leg crossed a wall: ${JSON.stringify({ prevPt, hop })}`);
                }
                prevPt = probe;
              }
              const lastHop = hops[hops.length - 1];
              const lastIgnore = lastHop.surfaceId ? { ignoreWallId: lastHop.surfaceId } : undefined;
              if (worldPhys.hasWallBetween(prevPt, cornerTgt, lastIgnore)) {
                throw new Error(`ricochet final leg to target crossed a wall: ${JSON.stringify(b)}`);
              }
            }

            //    (g) toppleAndSlide wall slump against a BOTTOM wall (normal = (0, -1)) must NOT clip into wall
            const tcx = token.center.x;
            const tcy = token.center.y;
            const southWallY = tcy + 90;
            canvas.walls = {
              placeables: [
                { id: 'w-south', document: { id: 'w-south', c: [tcx - 400, southWallY, tcx + 400, southWallY], move: 20, door: 0, ds: 0 } }
              ]
            };
            const slumpRunner = new FinisherRunner({
              effectId: 'wall-slump-test',
              token,
              seed: 11,
              options: { camera: false, cinematic: false }
            });
            const slumpCap = slumpRunner.capture({ cols: 4, rows: 4 });
            const slumpBody = rangedBody.createPerforatableBody(slumpRunner, slumpCap);
            const slumpRes = await slumpBody.toppleAndSlide({
              dir: { x: 0, y: 1 },
              dist: 220,
              duration: 480,
              padRadius: 34,
              poolOnLand: false
            });
            if (!slumpRes.hitWall || slumpRes.endPos.y > southWallY - 26 || slumpBody.bodyContainer.position.y > southWallY - 26) {
              throw new Error(`toppleAndSlide slumped into bottom wall y=${southWallY}: res=${JSON.stringify(slumpRes)}, spriteY=${slumpBody.bodyContainer.position.y}`);
            }
            slumpRunner._halt();

            //    (h) axe-cleave & axe-behead cumulative meshAnim deltas stay strictly on the open side of a wall
            //        attackerTok sits at (1000, 600) attacking LEFT toward token at (600, 600); wall stands behind victim at x=490.
            const behindWallX = tcx - 110;
            canvas.walls = {
              placeables: [
                { id: 'w-behind-victim', document: { id: 'w-behind-victim', c: [behindWallX, tcy - 400, behindWallX, tcy + 400], move: 20, door: 0, ds: 0 } }
              ]
            };
            const prevMeshAnim = globalThis.showstopper.meshAnim;
            const axeOffsets = new Map();
            let axeMinWorldX = Infinity;
            const atkStartX = attackerTok.center.x;
            try {
              globalThis.showstopper.meshAnim = {
                animate: async (tok, props) => {
                  const off = axeOffsets.get(tok.id) ?? { x: 0, y: 0 };
                  off.x += Number(props?.x) || 0;
                  off.y += Number(props?.y) || 0;
                  axeOffsets.set(tok.id, off);
                  const wx = (tok.center?.x ?? 0) + off.x;
                  if (wx < axeMinWorldX) axeMinWorldX = wx;
                },
                reset: async (tok) => {
                  axeOffsets.set(tok.id, { x: 0, y: 0 });
                }
              };
              for (const fid of ['axe-cleave-finisher', 'axe-behead-finisher']) {
                axeOffsets.clear();
                axeMinWorldX = Infinity;
                const cls = classes.find((c) => c.id === fid);
                await cls.runLocal({
                  id: fid,
                  tokenIds: [token.id],
                  seed: 42,
                  options: { intensity: 1, camera: false, removeAfter: false, preview: true, attackerId: attackerTok.id }
                });
                for (let i = 0; i < 30 && tickers.length; i++) await new Promise((r) => setTimeout(r, 2));
                if (!Number.isFinite(axeMinWorldX) || axeMinWorldX >= atkStartX) {
                  throw new Error(`${fid} did not animate attacker mesh toward target (minWorldX=${axeMinWorldX}, startX=${atkStartX})`);
                }
                if (axeMinWorldX <= behindWallX || axeMinWorldX < tcx) {
                  throw new Error(`${fid} accumulated meshAnim delta overshot victim/wall x=${behindWallX}: minWorldX=${axeMinWorldX}`);
                }
              }
            } finally {
              globalThis.showstopper.meshAnim = prevMeshAnim;
            }
          }
        } finally {
          canvas.walls = prevWalls;
          canvas.tiles = prevTiles;
          globalThis.CONFIG = prevConfig;
          globalThis.CONST = prevConst;
        }
      }
    }

    // 8n. Corpse aftermath, persistent through-body holes filter, seamless physical knockback/rotation,
    //     strict wall/sceneRect clamping, stronger wall-collision shake, preview immutability, and heal cleanup.
    {
      const corpseMod = await import(`${root}/scripts/cut-ins/finishers/corpse-holes.mjs`);
      const { syncTokenCorpseHoles, clearCorpse } = corpseMod;

      // (a) Core corpse-holes.mts: attaches/removes CorpseHolesFilter cleanly without clobbering
      //     unrelated filters, computes exact rotated/zoomed UV->local matrix, and clearCorpse restores state.
      {
        const existingFilter = { name: 'unrelated-filter' };
        const clearPatches = [];
        const corpseTok = makeToken('tok-corpse-filter');
        corpseTok.w = 100;
        corpseTok.h = 100;
        corpseTok.center = { x: 300, y: 400 };
        corpseTok.mesh.x = 300;
        corpseTok.mesh.y = 400;
        corpseTok.mesh.width = 100;
        corpseTok.mesh.height = 100;
        corpseTok.mesh.rotation = Math.PI / 2; // 90 deg CW
        corpseTok.mesh.parent = { worldTransform: { a: 2, b: 0, c: 0, d: 2, tx: -100, ty: -50 } };
        corpseTok.mesh.filters = [existingFilter];
        corpseTok.document = {
          id: 'tok-corpse-filter',
          x: 250,
          y: 350,
          width: 1,
          height: 1,
          rotation: 90,
          lockRotation: false,
          hidden: false,
          alpha: 1,
          texture: { scaleX: 1, scaleY: 1 },
          flags: {
            showstopper: {
              corpseDamage: {
                holes: [
                  { nx: 0.2, ny: 0.0, nr: 0.12, jaggedness: 0.25, seed: 17.5, scorch: true, bloodDisabled: false, bloodDark: 0x450a0a, bloodBase: 0xb91c1c }
                ],
                origRotation: 15,
                origLockRotation: true,
                tint: 0xd0c0c0
              }
            }
          },
          update: async (patch, opts) => {
            clearPatches.push({ patch, opts });
            if (patch && 'flags.showstopper.-=corpseDamage' in patch) {
              delete corpseTok.document.flags.showstopper.corpseDamage;
            }
            if (patch && 'rotation' in patch) corpseTok.document.rotation = patch.rotation;
            if (patch && 'lockRotation' in patch) corpseTok.document.lockRotation = patch.lockRotation;
          }
        };

        const attached = syncTokenCorpseHoles(corpseTok);
        if (!attached || !Array.isArray(corpseTok.mesh.filters) || corpseTok.mesh.filters.length !== 2) {
          throw new Error(`corpse-holes did not attach filter while preserving existing filters: ${corpseTok.mesh.filters?.length}`);
        }
        if (corpseTok.mesh.filters[0] !== existingFilter || corpseTok.mesh.filters[1] !== attached) {
          throw new Error('corpse-holes clobbered unrelated filter on token.mesh.filters');
        }

        // Verify matrix math in apply(): hole at local (+20, 0) -> rotated 90 deg CW -> world (300, 420) -> screen (500, 790)
        // With sourceFrame (400, 650), inputSize (256, 256) -> vTextureCoord = ((500-400)/256, (790-650)/256)
        attached.apply(
          { activeState: { sourceFrame: { x: 400, y: 650, width: 200, height: 200 } } },
          { baseTexture: { width: 256, height: 256 }, width: 256, height: 256 },
          {},
          false
        );
        const u = attached.uniforms;
        const uvX = (500 - 400) / 256;
        const uvY = (790 - 650) / 256;
        const screenX = uvX * u.uInputSize[0] + u.uInputOffset[0];
        const screenY = uvY * u.uInputSize[1] + u.uInputOffset[1];
        const dsX = screenX - u.uScreenCenter[0];
        const dsY = screenY - u.uScreenCenter[1];
        const localNx = u.uScreenToNorm[0] * dsX + u.uScreenToNorm[1] * dsY;
        const localNy = u.uScreenToNorm[2] * dsX + u.uScreenToNorm[3] * dsY;
        if (Math.abs(localNx - 0.2) > 1e-4 || Math.abs(localNy - 0.0) > 1e-4) {
          throw new Error(`CorpseHolesFilter matrix math wrong under 90deg+2x zoom: expected (0.2, 0), got (${localNx}, ${localNy})`);
        }

        // Unsetting flag detaches filter cleanly and keeps unrelated filter
        const savedFlag = corpseTok.document.flags.showstopper.corpseDamage;
        delete corpseTok.document.flags.showstopper.corpseDamage;
        syncTokenCorpseHoles(corpseTok);
        if (!attached.destroyed || corpseTok.mesh.filters.length !== 1 || corpseTok.mesh.filters[0] !== existingFilter) {
          throw new Error('corpse-holes did not detach and destroy filter when corpseDamage flag was unset');
        }

        // Re-attach and verify clearCorpse() API restores origRotation & origLockRotation
        corpseTok.document.flags.showstopper.corpseDamage = savedFlag;
        const reAttached = syncTokenCorpseHoles(corpseTok);
        if (!reAttached || corpseTok.mesh.filters.length !== 2) {
          throw new Error('corpse-holes failed to re-attach filter');
        }
        await globalThis.showstopper.finishers.clearCorpse(corpseTok);
        if (!reAttached.destroyed || corpseTok.mesh.filters.length !== 1) {
          throw new Error('clearCorpse did not detach CorpseHolesFilter');
        }
        const cp = clearPatches.at(-1);
        if (!cp || cp.patch.rotation !== 15 || cp.patch.lockRotation !== true || cp.patch['flags.showstopper.-=corpseDamage'] !== null) {
          throw new Error(`clearCorpse did not restore origRotation/origLockRotation & unset flag: ${JSON.stringify(cp)}`);
        }

        // Auto heal cleanup: preUpdateActor (0 HP) -> updateActor (12 HP) clears corpse automatically
        corpseTok.document.flags.showstopper.corpseDamage = savedFlag;
        corpseTok.document.rotation = 90;
        corpseTok.document.lockRotation = false;
        syncTokenCorpseHoles(corpseTok);
        const healActor = {
          id: 'actor-heal-corpse',
          uuid: 'Actor.actor-heal-corpse',
          system: { attributes: { hp: { value: 0 } } },
          getActiveTokens: () => [corpseTok]
        };
        const patchesBeforeHeal = clearPatches.length;
        // Updating non-HP field must NOT clear corpse
        Hooks.callAll('preUpdateActor', healActor);
        Hooks.callAll('updateActor', healActor, { name: 'Renamed' });
        await new Promise(r => setTimeout(r, 5));
        if (clearPatches.length !== patchesBeforeHeal) {
          throw new Error('non-HP updateActor erroneously cleared corpseDamage');
        }
        // Healing from 0 -> 12 HP MUST clear corpse and restore origRotation/origLockRotation
        Hooks.callAll('preUpdateActor', healActor);
        healActor.system.attributes.hp.value = 12;
        Hooks.callAll('updateActor', healActor, { system: { attributes: { hp: { value: 12 } } } });
        await new Promise(r => setTimeout(r, 10));
        if (clearPatches.length !== patchesBeforeHeal + 1) {
          throw new Error('healing actor from 0 -> 12 HP did not trigger clearCorpse');
        }
        if (corpseTok.document.rotation !== 15 || corpseTok.document.lockRotation !== true) {
          throw new Error(`heal cleanup did not restore origRotation/origLockRotation: rot=${corpseTok.document.rotation}, lock=${corpseTok.document.lockRotation}`);
        }
        // Calling clearCorpse directly on already-clean token stays safe AND must not emit a redundant doc.update
        const patchesBeforeCleanClear = clearPatches.length;
        const cleanResult = await clearCorpse(corpseTok);
        if (cleanResult !== false || clearPatches.length !== patchesBeforeCleanClear) {
          throw new Error(`clearCorpse on clean token should be a no-op, got result=${cleanResult}, deltaPatches=${clearPatches.length - patchesBeforeCleanClear}`);
        }

        // Verify preferred `mesh.worldTransform` + mirrored `scaleX < 0` + custom offscreen RenderTexture transform
        {
          corpseTok.document.flags.showstopper.corpseDamage = savedFlag;
          const wtFilter = syncTokenCorpseHoles(corpseTok);
          // Token rotated 90deg CW, mirrored scaleX=-0.5, scaleY=0.5, rendered into RenderTexture centered at (120, 130)
          // worldTransform = T(120,130) * R(90deg) * S(-0.5, 0.5) => a=0, b=-0.5, c=-0.5, d=0, tx=120, ty=130
          corpseTok.mesh.scale = { x: -0.5, y: 0.5 };
          corpseTok.mesh.worldTransform = { a: 0, b: -0.5, c: -0.5, d: 0, tx: 120, ty: 130 };
          // Deliberately set stale parent.worldTransform to ensure mesh.worldTransform wins during offscreen baking
          corpseTok.mesh.parent = { worldTransform: { a: 9, b: 0, c: 0, d: 9, tx: 9999, ty: 9999 } };
          wtFilter.apply(
            { activeState: { sourceFrame: { x: 20, y: 30, width: 200, height: 200 } } },
            { baseTexture: { width: 256, height: 256 }, width: 256, height: 256 },
            {},
            false
          );
          const u2 = wtFilter.uniforms;
          // Local (+20, 0) rotated 90deg CW in RT space => (120, 150) => UV = ((120-20)/256, (150-30)/256)
          const uvX2 = (120 - 20) / 256;
          const uvY2 = (150 - 30) / 256;
          const sx2 = uvX2 * u2.uInputSize[0] + u2.uInputOffset[0];
          const sy2 = uvY2 * u2.uInputSize[1] + u2.uInputOffset[1];
          const dsX2 = sx2 - u2.uScreenCenter[0];
          const dsY2 = sy2 - u2.uScreenCenter[1];
          const lnx2 = u2.uScreenToNorm[0] * dsX2 + u2.uScreenToNorm[1] * dsY2;
          const lny2 = u2.uScreenToNorm[2] * dsX2 + u2.uScreenToNorm[3] * dsY2;
          if (Math.abs(lnx2 - 0.2) > 1e-4 || Math.abs(lny2 - 0.0) > 1e-4) {
            throw new Error(`CorpseHolesFilter worldTransform+mirrored math wrong: expected (0.2, 0), got (${lnx2}, ${lny2})`);
          }
          delete corpseTok.mesh.worldTransform;
        }

        // Verify unlinked NPC healing via `preUpdateActorDelta` / `updateActorDelta` clears corpseDamage once
        {
          const deltaPatches = [];
          const unlinkedTok = makeToken('tok-corpse-delta');
          unlinkedTok.document = {
            id: 'tok-corpse-delta',
            rotation: 120,
            lockRotation: false,
            flags: { showstopper: { corpseDamage: { ...savedFlag } } },
            update: async (patch) => {
              deltaPatches.push(patch);
              if ('flags.showstopper.-=corpseDamage' in patch) delete unlinkedTok.document.flags.showstopper.corpseDamage;
              if ('rotation' in patch) unlinkedTok.document.rotation = patch.rotation;
              if ('lockRotation' in patch) unlinkedTok.document.lockRotation = patch.lockRotation;
            }
          };
          const synthActor = {
            id: 'synth-npc',
            uuid: 'Scene.s1.Token.tok-corpse-delta.Actor.synth-npc',
            system: { attributes: { hp: { value: 0 } } },
            token: { id: 'tok-corpse-delta', object: unlinkedTok }
          };
          const fakeDelta = { parent: unlinkedTok.document, syntheticActor: synthActor };
          unlinkedTok.document.object = unlinkedTok;
          Hooks.callAll('preUpdateActorDelta', fakeDelta);
          synthActor.system.attributes.hp.value = 9;
          Hooks.callAll('updateActorDelta', fakeDelta, { system: { attributes: { hp: { value: 9 } } } });
          await new Promise(r => setTimeout(r, 10));
          if (deltaPatches.length !== 1 || unlinkedTok.document.rotation !== 15 || unlinkedTok.document.lockRotation !== true) {
            throw new Error(`updateActorDelta heal cleanup failed: patches=${deltaPatches.length}, rot=${unlinkedTok.document.rotation}`);
          }
        }

        // Verify static corpse texture baking (zero per-frame FBO passes) + cache reuse + re-bake + clean restore
        {
          const { isTokenCorpseBaked, detachTokenCorpseHoles } = corpseMod;
          const prevApp = globalThis.canvas.app;
          const prevRt = globalThis.PIXI.RenderTexture;
          const prevMat = globalThis.PIXI.Matrix;
          const prevSm = globalThis.PIXI.SCALE_MODES;
          const prevFoundry = globalThis.foundry;
          let renderCalls = 0;
          const createdRts = [];
          try {
            class PrimaryBaseSamplerShader {}
            class TopRingSamplerShader {}
            globalThis.foundry = {
              ...(prevFoundry || {}),
              canvas: {
                ...(prevFoundry?.canvas || {}),
                rendering: {
                  ...(prevFoundry?.canvas?.rendering || {}),
                  shaders: { PrimaryBaseSamplerShader }
                }
              }
            };
            globalThis.PIXI.SCALE_MODES = { LINEAR: 1 };
            globalThis.PIXI.Matrix = class { translate() { return this; } };
            globalThis.PIXI.RenderTexture = {
              create(opts) {
                const rt = { width: opts.width, height: opts.height, destroyed: false, destroy() { this.destroyed = true; } };
                createdRts.push(rt);
                return rt;
              }
            };
            globalThis.canvas.app = {
              renderer: {
                resolution: 2,
                render() { renderCalls++; }
              }
            };

            const origTex = { destroyed: false, baseTexture: { uid: 42, valid: true, realWidth: 512, realHeight: 512, resource: { source: { tagName: 'IMG' } } } };
            const bakeTok = makeToken('tok-corpse-bake');
            bakeTok.w = 140;
            bakeTok.h = 140;
            bakeTok.mesh.texture = origTex;
            bakeTok.mesh.shader = new TopRingSamplerShader();
            bakeTok.mesh.setShaderClass = (cls) => { bakeTok.mesh.shader = new cls(); };
            bakeTok.mesh.scale = { x: 0.25, y: 0.25, set(x, y) { this.x = x; this.y = y; } };
            bakeTok.mesh.anchor = { x: 0.5, y: 0.5, set(x, y) { this.x = x; this.y = y; } };
            bakeTok.mesh.filters = null;
            bakeTok.renderFlags = { set() {} };
            bakeTok.document = {
              id: 'tok-corpse-bake',
              width: 1,
              height: 1,
              texture: { scaleX: 1, scaleY: 1 },
              flags: { showstopper: { corpseDamage: { ...savedFlag, holes: [...savedFlag.holes] } } }
            };

            const baked1 = syncTokenCorpseHoles(bakeTok);
            if (!baked1 || !isTokenCorpseBaked(bakeTok) || renderCalls !== 1 || bakeTok.mesh.filters?.length) {
              throw new Error(`static corpse baking failed: baked=${isTokenCorpseBaked(bakeTok)}, renderCalls=${renderCalls}, filters=${bakeTok.mesh.filters?.length}`);
            }
            if (!(bakeTok.mesh.shader instanceof PrimaryBaseSamplerShader)) {
              throw new Error('baked corpse mesh did not switch shader to PrimaryBaseSamplerShader');
            }

            // Re-syncing unchanged corpse reuses baked RenderTexture without re-rendering
            syncTokenCorpseHoles(bakeTok);
            if (renderCalls !== 1) {
              throw new Error(`unchanged corpse re-baked unnecessarily: renderCalls=${renderCalls}`);
            }

            // Adding a new hole triggers re-bake and destroys old RT
            bakeTok.document.flags.showstopper.corpseDamage = {
              ...savedFlag,
              holes: [...savedFlag.holes, { ...savedFlag.holes[0], nx: -0.1, ny: 0.15 }]
            };
            syncTokenCorpseHoles(bakeTok);
            if (renderCalls !== 2 || !createdRts[0].destroyed || !isTokenCorpseBaked(bakeTok)) {
              throw new Error(`corpse re-bake on new hole failed: renderCalls=${renderCalls}, oldDestroyed=${createdRts[0].destroyed}`);
            }

            // Detaching restores original texture, shader, scale, and destroys active RT
            detachTokenCorpseHoles(bakeTok);
            if (isTokenCorpseBaked(bakeTok) || bakeTok.mesh.texture !== origTex || !(bakeTok.mesh.shader instanceof TopRingSamplerShader) || !createdRts[1].destroyed) {
              throw new Error('detachTokenCorpseHoles did not cleanly restore original mesh state and destroy baked RT');
            }

            // Drag preview + drawToken sequencing regression test:
            // `drawToken` fires BEFORE `_refreshShader` switches a Dynamic Ring token to TokenRingSamplerShader.
            // Must NOT bake during `drawToken`, MUST bake cleanly on first `refreshToken` (clearing paddingX/Y),
            // MUST skip re-bake on subsequent `refreshPosition` drags, and MUST destroy preview RT on `destroyToken`.
            const prevConfig = globalThis.CONFIG;
            try {
              globalThis.CONFIG = {
                ...(prevConfig || {}),
                Token: {
                  ...(prevConfig?.Token || {}),
                  ring: { ...(prevConfig?.Token?.ring || {}), shaderClass: TopRingSamplerShader }
                }
              };
              const dragPreview = makeToken('tok-corpse-drag-preview');
              dragPreview.isPreview = true;
              dragPreview._previewType = 'dragging';
              dragPreview.hasDynamicRing = true;
              dragPreview.w = 140;
              dragPreview.h = 140;
              dragPreview.mesh.texture = origTex;
              dragPreview.mesh.shader = new PrimaryBaseSamplerShader(); // pre-refreshShader state during drawToken
              dragPreview.mesh.setShaderClass = (cls) => { dragPreview.mesh.shader = new cls(); };
              dragPreview.mesh.scale = { x: 1, y: 1, set(x, y) { this.x = x; this.y = y; } };
              dragPreview.mesh.anchor = { x: 0.5, y: 0.5, set(x, y) { this.x = x; this.y = y; } };
              dragPreview.mesh.paddingX = 64;
              dragPreview.mesh.paddingY = 32;
              dragPreview.mesh.filters = null;
              dragPreview.renderFlags = { has: () => false, set() {} };
              dragPreview.document = {
                id: 'tok-corpse-drag-preview',
                width: 1,
                height: 1,
                ring: { enabled: true, subject: { scale: 1.2 }, colors: {} },
                texture: { scaleX: 1, scaleY: 1, fit: 'contain' },
                flags: { showstopper: { corpseDamage: { ...savedFlag, holes: [...savedFlag.holes] } } }
              };

              const callsBeforeDrag = renderCalls;
              Hooks.callAll('drawToken', dragPreview);
              if (isTokenCorpseBaked(dragPreview) || dragPreview.mesh.texture !== origTex || renderCalls !== callsBeforeDrag) {
                throw new Error('drawToken prematurely baked uninitialized drag preview mesh');
              }

              // Direct sync before `_refreshShader` must also refuse to bake a Dynamic Ring token
              syncTokenCorpseHoles(dragPreview);
              if (isTokenCorpseBaked(dragPreview) || dragPreview.mesh.texture !== origTex || renderCalls !== callsBeforeDrag) {
                throw new Error('syncTokenCorpseHoles baked Dynamic Ring mesh before TokenRingSamplerShader was applied');
              }

              // Foundry applies refresh flags (switches to TokenRingSamplerShader + resizes) then fires refreshToken
              dragPreview.mesh.setShaderClass(TopRingSamplerShader);
              dragPreview.mesh.scale.set(0.25, 0.25);
              Hooks.callAll('refreshToken', dragPreview, { refreshMesh: true, refreshShader: true, refreshSize: true, refreshPosition: true });
              if (!isTokenCorpseBaked(dragPreview) || renderCalls !== callsBeforeDrag + 1) {
                throw new Error(`drag preview did not bake cleanly on refreshToken: baked=${isTokenCorpseBaked(dragPreview)}, calls=${renderCalls - callsBeforeDrag}`);
              }
              if (!(dragPreview.mesh.shader instanceof PrimaryBaseSamplerShader) || dragPreview.mesh.paddingX !== 0 || dragPreview.mesh.paddingY !== 0) {
                throw new Error(`drag preview baked mesh state invalid: paddingX=${dragPreview.mesh.paddingX}, paddingY=${dragPreview.mesh.paddingY}`);
              }

              // Moving drag preview fires refreshPosition only — must be a zero-cost no-op
              Hooks.callAll('refreshToken', dragPreview, { refreshPosition: true, refreshRuler: true });
              if (renderCalls !== callsBeforeDrag + 1) {
                throw new Error('drag preview re-baked unnecessarily on refreshPosition');
              }

              // Dropping/cancelling drag destroys preview clone — must free RT and restore padding/texture
              const previewRt = createdRts.at(-1);
              Hooks.callAll('destroyToken', dragPreview);
              if (isTokenCorpseBaked(dragPreview) || !previewRt?.destroyed || dragPreview.mesh.paddingX !== 64 || dragPreview.mesh.paddingY !== 32) {
                throw new Error('destroyToken did not clean up baked drag preview state and RT');
              }
            } finally {
              globalThis.CONFIG = prevConfig;
            }
          } finally {
            globalThis.canvas.app = prevApp;
            globalThis.PIXI.RenderTexture = prevRt;
            globalThis.PIXI.Matrix = prevMat;
            globalThis.PIXI.SCALE_MODES = prevSm;
            globalThis.foundry = prevFoundry;
          }
        }
      }

      // (b) Plus ranged finishers: all 11 declare aftermath === 'corpse' and default hideToken === false,
      //     toppleAndSlide physically moves/rotates/perforates token with wall clamp + shake,
      //     and preview: true NEVER mutates token.document.
      if (hasPlus) {
        const RANGED_CORPSE_IDS = [
          'volley-finisher',
          'bow-pierce-finisher',
          'bow-rain-finisher',
          'thrown-impale-finisher',
          'thrown-barrage-finisher',
          'deadeye-finisher',
          'pistol-ricochet-finisher',
          'pistol-gunfu-finisher',
          'buckshot-finisher',
          'sniper-finisher',
          'rifle-burst-finisher'
        ];
        for (const fid of RANGED_CORPSE_IDS) {
          const cls = globalThis.showstopper.finishers.get(fid);
          if (!cls) throw new Error(`missing ranged finisher ${fid}`);
          if (cls.aftermath !== 'corpse') {
            throw new Error(`${fid} expected aftermath === 'corpse', got ${cls.aftermath}`);
          }
          const hideDef = cls.getSettingsSchema().find((s) => s.name === 'hideToken')?.default;
          if (hideDef !== false) {
            throw new Error(`${fid} expected default hideToken === false, got ${hideDef}`);
          }
        }

        const worldPhys = await import(`${root}/plus/scripts/cut-ins/finishers/world-physics.mjs`);
        const rangedBody = await import(`${root}/plus/scripts/cut-ins/finishers/ranged-body.mjs`);
        const prevWalls2 = canvas.walls;
        const prevDims = canvas.dimensions;
        try {
          const wallX = 720;
          canvas.walls = {
            placeables: [
              { id: 'w-corpse-east', document: { id: 'w-corpse-east', c: [wallX, 100, wallX, 1100], move: 20, door: 0, ds: 0 } }
            ]
          };
          canvas.dimensions = { sceneRect: { x: 0, y: 0, width: 1200, height: 1200 } };

          const combatUpdates = [];
          const combatTok = makeToken('tok-corpse-combat');
          combatTok.w = 100;
          combatTok.h = 100;
          combatTok.bounds = new FakeRect(550, 550, 100, 100);
          combatTok.center = { x: 600, y: 600 };
          combatTok.mesh.x = 600;
          combatTok.mesh.y = 600;
          combatTok.mesh.width = 100;
          combatTok.mesh.height = 100;
          combatTok.mesh.rotation = 0;
          combatTok.document = {
            id: 'tok-corpse-combat',
            x: 550,
            y: 550,
            width: 1,
            height: 1,
            rotation: 20,
            lockRotation: true,
            hidden: false,
            alpha: 1,
            texture: { scaleX: 1, scaleY: 1 },
            flags: {},
            update: async (patch, opts) => {
              combatUpdates.push({ patch, opts });
              if (patch && 'x' in patch) combatTok.document.x = patch.x;
              if (patch && 'y' in patch) combatTok.document.y = patch.y;
              if (patch && 'rotation' in patch) combatTok.document.rotation = patch.rotation;
              if (patch && 'lockRotation' in patch) combatTok.document.lockRotation = patch.lockRotation;
              if (patch && 'flags.showstopper.corpseDamage' in patch) {
                combatTok.document.flags.showstopper = {
                  ...(combatTok.document.flags.showstopper ?? {}),
                  corpseDamage: patch['flags.showstopper.corpseDamage']
                };
              }
            }
          };

          // 1) Non-preview combat knockback into wall at x=720:
          //    must clamp with full half-footprint (50px), NEVER cross wallX, trigger strong shake,
          //    keep bodyContainer.alpha === 1, scale === (1,1), cap.hold === true, and commit doc.update({ animate: false }).
          const cRunner = new FinisherRunner({
            effectId: 'corpse-wall-test',
            token: combatTok,
            seed: 77,
            options: { camera: false, cinematic: false, preview: false, hideAfter: false, removeAfter: false }
          });
          const shakes = [];
          const origShake = cRunner.shake.bind(cRunner);
          cRunner.shake = (opts) => { shakes.push(opts); return origShake(opts); };
          const cCap = cRunner.capture({ cols: 4, rows: 4 });
          const cBody = rangedBody.createPerforatableBody(cRunner, cCap);
          cBody.punchHole(4, -6, 18, { smoke: false, pelletCount: 6 });

          // Recoil into adjacent wall must also trigger crisp micro-shake
          const recoilShakesBefore = shakes.length;
          await cBody.recoil(160, 0, 0.1, 48);
          if (shakes.length <= recoilShakesBefore) {
            throw new Error('recoil() into a wall did not trigger micro-shake');
          }

          const shakesBeforeTopple = shakes.length;
          const res = await cBody.toppleAndSlide({
            dir: { x: 1, y: 0 },
            dist: 240,
            duration: 500,
            poolOnLand: false
          });
          if (!res.hitWall) {
            throw new Error('toppleAndSlide did not report hitWall when knocking token into x=720 wall');
          }
          const toppleShakes = shakes.slice(shakesBeforeTopple);
          if (!toppleShakes.some((s) => (s?.strength ?? 0) >= 16 && (s?.duration ?? 0) >= 240)) {
            throw new Error(`wall-slam toppleAndSlide expected strong shake (>=16 strength, >=240ms), got ${JSON.stringify(toppleShakes)}`);
          }
          if (cBody.bodyContainer.alpha !== 1) {
            throw new Error(`persistCorpse expected bodyContainer.alpha === 1 for seamless handoff, got ${cBody.bodyContainer.alpha}`);
          }
          if (Math.abs(cBody.bodyContainer.scale.x - 1) > 1e-4 || Math.abs(cBody.bodyContainer.scale.y - 1) > 1e-4) {
            throw new Error(`persistCorpse expected bodyContainer.scale (1,1), got (${cBody.bodyContainer.scale.x}, ${cBody.bodyContainer.scale.y})`);
          }
          if (cCap.hold !== true) {
            throw new Error('persistCorpse did not set cap.hold = true to prevent generic fade before _dispose');
          }
          if (combatUpdates.length !== 1) {
            throw new Error(`persistCorpse expected 1 doc.update call, got ${combatUpdates.length}`);
          }
          const upd = combatUpdates[0];
          if (upd.opts?.animate !== false) {
            throw new Error(`persistCorpse doc.update must pass { animate: false }, got ${JSON.stringify(upd.opts)}`);
          }
          const finalRightEdge = upd.patch.x + combatTok.w;
          const finalCenter = { x: upd.patch.x + combatTok.w * 0.5, y: upd.patch.y + combatTok.h * 0.5 };
          if (finalRightEdge > wallX + 1 || worldPhys.hasWallBetween({ x: 600, y: 600 }, finalCenter)) {
            throw new Error(`moved corpse token crossed/clipped wall x=${wallX}: x=${upd.patch.x}, rightEdge=${finalRightEdge}`);
          }
          if (upd.patch.lockRotation !== false || typeof upd.patch.rotation !== 'number') {
            throw new Error(`persistCorpse must set lockRotation:false & numeric rotation, got ${JSON.stringify(upd.patch)}`);
          }
          const dmgFlag = upd.patch['flags.showstopper.corpseDamage'];
          if (!dmgFlag || !Array.isArray(dmgFlag.holes) || dmgFlag.holes.length !== 7) {
            throw new Error(`persistCorpse expected 7 recorded holes (1 crater + 6 pellets), got ${dmgFlag?.holes?.length}`);
          }
          if (dmgFlag.origRotation !== 20 || dmgFlag.origLockRotation !== true) {
            throw new Error(`persistCorpse did not preserve origRotation/origLockRotation: ${JSON.stringify(dmgFlag)}`);
          }
          cRunner._halt();

          // 2) preview: true must NEVER call token.document.update
          const previewUpdates = [];
          const prevTok = makeToken('tok-corpse-preview');
          prevTok.w = 100;
          prevTok.h = 100;
          prevTok.bounds = new FakeRect(550, 550, 100, 100);
          prevTok.center = { x: 600, y: 600 };
          prevTok.document = {
            id: 'tok-corpse-preview',
            x: 550,
            y: 550,
            width: 1,
            height: 1,
            rotation: 0,
            lockRotation: true,
            hidden: false,
            alpha: 1,
            texture: { scaleX: 1, scaleY: 1 },
            flags: {},
            update: async (patch, opts) => { previewUpdates.push({ patch, opts }); }
          };
          const pRunner = new FinisherRunner({
            effectId: 'corpse-preview-test',
            token: prevTok,
            seed: 88,
            options: { camera: false, cinematic: false, preview: true, hideAfter: false, removeAfter: false }
          });
          const pCap = pRunner.capture({ cols: 4, rows: 4 });
          const pBody = rangedBody.createPerforatableBody(pRunner, pCap);
          pBody.punchHole(0, 0, 14, { smoke: false });
          await pBody.toppleAndSlide({ dir: { x: 1, y: 0 }, dist: 140, duration: 480, poolOnLand: false });
          pRunner._halt();
          if (previewUpdates.length !== 0) {
            throw new Error(`preview: true mutated token.document: ${JSON.stringify(previewUpdates)}`);
          }

          // 3) Rotated non-ring token (`origMeshRotRad = 90deg`): bodyContainer must start at rotation=0
          //    so world-axis punchHole(20, 0) un-rotates into canonical mesh local (nx=0, ny=-0.2),
          //    and final doc.rotation includes origMeshRotRad + delta (not dropping initial 90deg).
          {
            canvas.walls = { placeables: [] };
            const rotUpdates = [];
            const rotTok = makeToken('tok-corpse-rot90');
            rotTok.w = 100;
            rotTok.h = 100;
            rotTok.bounds = new FakeRect(550, 550, 100, 100);
            rotTok.center = { x: 600, y: 600 };
            rotTok.mesh.x = 600;
            rotTok.mesh.y = 600;
            rotTok.mesh.width = 100;
            rotTok.mesh.height = 100;
            rotTok.mesh.rotation = Math.PI / 2; // 90deg CW initial orientation
            rotTok.document = {
              id: 'tok-corpse-rot90',
              x: 550,
              y: 550,
              width: 1,
              height: 1,
              rotation: 90,
              lockRotation: false,
              hidden: false,
              alpha: 1,
              texture: { scaleX: 1, scaleY: 1 },
              flags: {
                showstopper: {
                  corpseDamage: {
                    holes: [{ nx: -0.1, ny: 0.1, nr: 0.08, jaggedness: 0.2, seed: 5, scorch: true, bloodDisabled: false, bloodDark: 0x450a0a, bloodBase: 0xb91c1c }],
                    origRotation: 45,
                    origLockRotation: true
                  }
                }
              },
              update: async (patch, opts) => { rotUpdates.push({ patch, opts }); }
            };
            const rRunner = new FinisherRunner({
              effectId: 'corpse-rot90-test',
              token: rotTok,
              seed: 91,
              options: { camera: false, cinematic: false, preview: false, hideAfter: false, removeAfter: false }
            });
            const rCap = rRunner.capture({ cols: 4, rows: 4 });
            const rBody = rangedBody.createPerforatableBody(rRunner, rCap);
            if (Math.abs(rBody.bodyContainer.rotation) > 1e-6) {
              throw new Error(`rotated non-ring bodyContainer must start at rotation=0, got ${rBody.bodyContainer.rotation}`);
            }
            rBody.punchHole(20, 0, 10, { smoke: false, clampToOpaque: false });
            await rBody.toppleAndSlide({ dir: { x: 1, y: 0 }, dist: 40, duration: 480, tiltSign: 1, tiltDeg: 90, poolOnLand: false });
            rRunner._halt();
            if (rotUpdates.length !== 1) throw new Error(`rot90 expected 1 doc.update, got ${rotUpdates.length}`);
            const ru = rotUpdates[0].patch;
            // Starting at 90deg + 90deg CW topple => 180deg
            if (ru.rotation !== 180) {
              throw new Error(`rot90 expected final rotation 180 (90 + 90), got ${ru.rotation}`);
            }
            const rFlag = ru['flags.showstopper.corpseDamage'];
            // New hole (world +20, 0) un-rotated by -90deg => (nx=0, ny=-0.2); plus 1 preserved previous hole => 2 total
            if (!rFlag || rFlag.holes.length !== 2) {
              throw new Error(`re-finisher expected 2 merged holes (1 new + 1 existing), got ${rFlag?.holes?.length}`);
            }
            if (Math.abs(rFlag.holes[0].nx - 0) > 1e-3 || Math.abs(rFlag.holes[0].ny - (-0.2)) > 1e-3) {
              throw new Error(`rot90 hole un-rotation wrong: expected (0, -0.2), got (${rFlag.holes[0].nx}, ${rFlag.holes[0].ny})`);
            }
            if (rFlag.origRotation !== 45 || rFlag.origLockRotation !== true) {
              throw new Error(`re-finisher overwrote original origRotation/origLockRotation: ${JSON.stringify(rFlag)}`);
            }
          }

          // 4) Parallel wall endcap / corner guard: horizontal wall y=620 from x=670..900 misses token center y=600,
          //    but token footprint [cx±50, cy±50] would slice right through it — MUST clamp before x=670 & trigger shake!
          {
            canvas.walls = {
              placeables: [
                { id: 'w-parallel-endcap', document: { id: 'w-parallel-endcap', c: [670, 620, 900, 620], move: 20, door: 0, ds: 0 } }
              ]
            };
            const cornerUpdates = [];
            const cornerTok = makeToken('tok-corpse-corner');
            cornerTok.w = 100;
            cornerTok.h = 100;
            cornerTok.bounds = new FakeRect(550, 550, 100, 100);
            cornerTok.center = { x: 600, y: 600 };
            cornerTok.mesh.x = 600;
            cornerTok.mesh.y = 600;
            cornerTok.mesh.width = 100;
            cornerTok.mesh.height = 100;
            cornerTok.document = {
              id: 'tok-corpse-corner',
              x: 550,
              y: 550,
              width: 1,
              height: 1,
              rotation: 0,
              lockRotation: false,
              hidden: false,
              alpha: 1,
              texture: { scaleX: 1, scaleY: 1 },
              flags: {},
              update: async (patch) => { cornerUpdates.push(patch); }
            };
            const coRunner = new FinisherRunner({
              effectId: 'corpse-corner-test',
              token: cornerTok,
              seed: 92,
              options: { camera: false, cinematic: false, preview: false, hideAfter: false, removeAfter: false }
            });
            const coShakes = [];
            const origCoShake = coRunner.shake.bind(coRunner);
            coRunner.shake = (opts) => { coShakes.push(opts); return origCoShake(opts); };
            const coCap = coRunner.capture({ cols: 4, rows: 4 });
            const coBody = rangedBody.createPerforatableBody(coRunner, coCap);
            coBody.punchHole(0, 0, 12, { smoke: false });
            const coRes = await coBody.toppleAndSlide({ dir: { x: 1, y: 0 }, dist: 220, duration: 480, poolOnLand: false });
            coRunner._halt();
            if (!coRes.hitWall) {
              throw new Error('parallel wall endcap failed to register hitWall for full token footprint');
            }
            if (!coShakes.some((s) => (s?.strength ?? 0) >= 15.5)) {
              throw new Error(`parallel wall endcap hit did not trigger wall-slam shake: ${JSON.stringify(coShakes)}`);
            }
            const cu = cornerUpdates[0];
            if (!cu || cu.x + cornerTok.w > 672) {
              throw new Error(`token footprint sliced past parallel wall endcap at x=670: x=${cu?.x}, right=${cu?.x + cornerTok.w}`);
            }
          }

          // 5) Non-GM client handoff: must NOT call doc.update and must wait for replicated updateToken hook
          {
            canvas.walls = { placeables: [] };
            const prevIsGM = game.user.isGM;
            game.user.isGM = false;
            try {
              let gmUpdateCalled = false;
              const playerTok = makeToken('tok-corpse-player');
              playerTok.w = 100;
              playerTok.h = 100;
              playerTok.bounds = new FakeRect(550, 550, 100, 100);
              playerTok.center = { x: 600, y: 600 };
              playerTok.document = {
                id: 'tok-corpse-player',
                x: 550,
                y: 550,
                width: 1,
                height: 1,
                rotation: 0,
                lockRotation: true,
                hidden: false,
                alpha: 1,
                texture: { scaleX: 1, scaleY: 1 },
                flags: {},
                update: async () => { gmUpdateCalled = true; }
              };
              const plRunner = new FinisherRunner({
                effectId: 'corpse-player-test',
                token: playerTok,
                seed: 93,
                options: { camera: false, cinematic: false, preview: false, hideAfter: false, removeAfter: false }
              });
              const plCap = plRunner.capture({ cols: 4, rows: 4 });
              const plBody = rangedBody.createPerforatableBody(plRunner, plCap);
              plBody.punchHole(0, 0, 10, { smoke: false });
              const listenersBefore = (hookListeners.get('updateToken') ?? []).length;
              // Simulate GM packet arriving mid-handoff
              setTimeout(() => {
                playerTok.document.flags.showstopper = {
                  corpseDamage: { holes: [{ nx: 0, ny: 0, nr: 0.1, jaggedness: 0.2, seed: 1, scorch: true, bloodDisabled: false, bloodDark: 0x450a0a, bloodBase: 0xb91c1c }] }
                };
                Hooks.callAll('updateToken', playerTok.document, { flags: { showstopper: { corpseDamage: playerTok.document.flags.showstopper.corpseDamage } } });
              }, 30);
              await plBody.toppleAndSlide({ dir: { x: 1, y: 0 }, dist: 60, duration: 480, poolOnLand: false });
              plRunner._halt();
              if (gmUpdateCalled) throw new Error('non-GM client erroneously called token.document.update');
              const listenersAfter = (hookListeners.get('updateToken') ?? []).length;
              if (listenersAfter !== listenersBefore) {
                throw new Error(`non-GM handoff leaked updateToken listener: before=${listenersBefore}, after=${listenersAfter}`);
              }
            } finally {
              game.user.isGM = prevIsGM;
            }
          }
        } finally {
          canvas.walls = prevWalls2;
          canvas.dimensions = prevDims;
        }
      }
    }

    // 8q. AoE simultaneous secondary finishers (Fireball multi-kill) & disabled camera panning on all secondary finishers
      if (hasPlus) {
        const { isSecondaryFinisher } = await import(`${root}/plus/scripts/animations/auto-finisher.mjs`);
        const SECONDARY_IDS = new Set([
          'fire-finisher', 'cold-finisher', 'lightning-finisher', 'thunder-finisher',
          'acid-finisher', 'poison-finisher', 'force-finisher', 'smite-finisher',
          'soul-finisher', 'singularity-finisher'
        ]);
        const SPECIAL_IDS = new Set(['blackhole-finisher', 'glitch-finisher']);

        for (const cls of classes) {
          const camDefault = cls.getSettingsSchema().find((f) => f.name === 'camera')?.default;
          if (SECONDARY_IDS.has(cls.id)) {
            if (cls.playback?.camera !== false || camDefault !== false) {
              throw new Error(`Secondary finisher '${cls.id}' must disable default camera panning (playback.camera=${cls.playback?.camera}, schemaDefault=${camDefault})`);
            }
            if (!isSecondaryFinisher(cls, null)) {
              throw new Error(`isSecondaryFinisher('${cls.id}') expected true`);
            }
          } else if (!SPECIAL_IDS.has(cls.id)) {
            if (cls.playback?.camera === false || camDefault !== true) {
              throw new Error(`Primary physical/ranged finisher '${cls.id}' must keep default camera enabled`);
            }
            if (isSecondaryFinisher(cls, null)) {
              throw new Error(`isSecondaryFinisher('${cls.id}') expected false for physical/ranged finisher`);
            }
          }
        }

        // Fireball killing 3 tokens simultaneously: single multi-target runLocal executes all 3 concurrently
        // with ZERO camera panning/zooming.
        const g1 = makeToken('aoe-gob-1');
        const g2 = makeToken('aoe-gob-2');
        const g3 = makeToken('aoe-gob-3');
        g2.center = { x: 760, y: 600 };
        g3.center = { x: 920, y: 600 };
        tokensById[g1.id] = g1;
        tokensById[g2.id] = g2;
        tokensById[g3.id] = g3;

        const origPx3 = canvas.stage.pivot.x;
        const origPy3 = canvas.stage.pivot.y;
        const origSx3 = canvas.stage.scale.x;
        const fireCls = classes.find((c) => c.id === 'fire-finisher');
        const lightCls = classes.find((c) => c.id === 'lightning-finisher');
        const origFirePlay = fireCls.play;
        let simulNow = 0;
        let maxSimul = 0;
        let sawCamActive = false;

        try {
          Hooks.callAll('canvasTearDown');
          canvas.stage.pivot.set(222, 333);
          canvas.stage.scale.set(1, 1);

          fireCls.play = async function (ctx) {
            simulNow++;
            if (simulNow > maxSimul) maxSimul = simulNow;
            if (FinisherRunner._getCinemaState().cameraActive) sawCamActive = true;
            try {
              return await origFirePlay.call(this, ctx);
            } finally {
              if (FinisherRunner._getCinemaState().cameraActive) sawCamActive = true;
              simulNow--;
            }
          };

          // Do NOT pass `camera` in options — verify FireFinisher's own default keeps camera completely off!
          await fireCls.runLocal({
            id: fireCls.id,
            tokenIds: [g1.id, g2.id, g3.id],
            seed: 9001,
            options: { intensity: 1, cinematic: false, removeAfter: false, preview: true, fromSequentialHit: true, skipEntryImpactSfx: true }
          });
          for (let i = 0; i < 40 && tickers.length; i++) {
            await new Promise((r) => setTimeout(r, 2));
          }

          if (maxSimul !== 3) {
            throw new Error(`Fireball AoE on 3 tokens expected simultaneous execution (maxSimul=3), got maxSimul=${maxSimul}`);
          }
          if (sawCamActive || FinisherRunner._getCinemaState().cameraActive || canvas.stage.scale.x !== 1) {
            throw new Error(`Fireball secondary finisher panned/zoomed camera (sawCamActive=${sawCamActive}, scale=${canvas.stage.scale.x})`);
          }
          for (const gt of [g1, g2, g3]) {
            if (!gt.visible || !gt.mesh.visible || !gt.mesh.renderable) {
              throw new Error(`Fireball AoE victim ${gt.id} was not restored after concurrent run`);
            }
          }

          // Cross-element secondary AoE (FireFinisher + LightningFinisher simultaneously on different tokens)
          let crossActive = 0;
          let crossMax = 0;
          const origLightPlay = lightCls.play;
          fireCls.play = async function (ctx) {
            crossActive++;
            if (crossActive > crossMax) crossMax = crossActive;
            try { return await origFirePlay.call(this, ctx); }
            finally { crossActive--; }
          };
          lightCls.play = async function (ctx) {
            crossActive++;
            if (crossActive > crossMax) crossMax = crossActive;
            try { return await origLightPlay.call(this, ctx); }
            finally { crossActive--; }
          };
          try {
            await Promise.all([
              fireCls.runLocal({ id: fireCls.id, tokenIds: [g1.id], seed: 11, options: { cinematic: false, preview: true } }),
              lightCls.runLocal({ id: lightCls.id, tokenIds: [g2.id], seed: 22, options: { cinematic: false, preview: true } })
            ]);
            for (let i = 0; i < 40 && tickers.length; i++) await new Promise((r) => setTimeout(r, 2));
            if (crossMax !== 2) {
              throw new Error(`Concurrent secondary finishers (fire + lightning) serialized instead of overlapping: crossMax=${crossMax}`);
            }
          } finally {
            lightCls.play = origLightPlay;
          }
        } finally {
          fireCls.play = origFirePlay;
          delete tokensById[g1.id];
          delete tokensById[g2.id];
          delete tokensById[g3.id];
          canvas.stage.pivot.set(origPx3, origPy3);
          canvas.stage.scale.set(origSx3, origSx3);
          Hooks.callAll('canvasTearDown');
        }

        // 8r. Smart auto-finisher gates (final enemy, dangerous creature, critical kill) & modes
        const {
          resolveAutoFinisherMode,
          parseNumericCR,
          hasBossMechanics,
          getPartyAverageLevel,
          isDangerousCreature,
          isFinalCombatEnemy,
          detectCriticalRoll,
          shouldTriggerAutoFinisher
        } = await import(`${root}/plus/scripts/animations/auto-finisher.mjs`);

        if (resolveAutoFinisherMode({ autoFinisherMode: 'off' }) !== 'off') throw new Error('mode off failed');
        if (resolveAutoFinisherMode({ autoFinisherMode: 'smart' }) !== 'smart') throw new Error('mode smart failed');
        if (resolveAutoFinisherMode({ autoFinisherMode: 'always' }) !== 'always') throw new Error('mode always failed');
        if (resolveAutoFinisherMode({ autoFinisherMode: 'auto' }) !== 'smart') throw new Error('legacy auto mode should map to smart');
        if (resolveAutoFinisherMode({ autoFinisher: false }) !== 'off') throw new Error('legacy false should map to off');

        if (parseNumericCR('1/4') !== 0.25 || parseNumericCR('1/2') !== 0.5 || parseNumericCR(5) !== 5 || parseNumericCR(null) !== null) {
          throw new Error('parseNumericCR mismatch');
        }

        const weakMob = { type: 'npc', hasPlayerOwner: false, system: { details: { cr: '1/4' }, attributes: { hp: { value: 0 } }, resources: { lair: { value: false, initiative: 0 } } } };
        const cr5Mob = { type: 'npc', hasPlayerOwner: false, system: { details: { cr: 5 }, attributes: { hp: { value: 0 } }, resources: {} } };
        const legBoss = { type: 'npc', hasPlayerOwner: false, system: { details: { cr: 2 }, attributes: { hp: { value: 0 } }, resources: { legact: { max: 3 } } } };
        const lairBoss = { type: 'npc', hasPlayerOwner: false, system: { details: { cr: 3 }, attributes: { hp: { value: 0 } }, resources: { lair: { initiative: 20 } } } };

        if (hasBossMechanics(weakMob) || !hasBossMechanics(legBoss) || !hasBossMechanics(lairBoss)) {
          throw new Error('hasBossMechanics mismatch');
        }
        if (isDangerousCreature(weakMob, { partyLevel: 5 })) throw new Error('CR 1/4 should not be dangerous for lvl 5 party');
        if (!isDangerousCreature(cr5Mob, { partyLevel: 5 })) throw new Error('CR 5 should be dangerous for lvl 5 party');
        if (isDangerousCreature(cr5Mob, { partyLevel: 8 })) throw new Error('CR 5 should not be dangerous for lvl 8 party');
        if (!isDangerousCreature(legBoss, { partyLevel: 8 })) throw new Error('legendary boss must be dangerous regardless of CR');
        if (!isDangerousCreature(cr5Mob, { partyLevel: null })) throw new Error('CR 5 fallback threshold should mark dangerous when party level unknown');
        if (isDangerousCreature(weakMob, { partyLevel: null })) throw new Error('CR 1/4 should not pass fallback threshold');

        const pc1 = { id: 'pc1', uuid: 'Actor.pc1', type: 'character', hasPlayerOwner: true, classes: { f: { system: { levels: 4 } } }, system: { details: { level: 4 } } };
        const pc2 = { id: 'pc2', uuid: 'Actor.pc2', type: 'character', hasPlayerOwner: true, classes: { w: { system: { levels: 6 } } }, system: { details: { level: 6 } } };
        const mockCombat = {
          started: true,
          combatants: [
            { tokenId: 't-pc1', hidden: false, isDefeated: false, actor: pc1, token: { id: 't-pc1', disposition: 1, hidden: false } },
            { tokenId: 't-pc2', hidden: false, isDefeated: false, actor: pc2, token: { id: 't-pc2', disposition: 1, hidden: false } },
            { tokenId: 't-e1', hidden: false, isDefeated: false, actor: weakMob, token: { id: 't-e1', disposition: -1, hidden: false } },
            { tokenId: 't-e2', hidden: false, isDefeated: false, actor: { ...weakMob, system: { ...weakMob.system, attributes: { hp: { value: 7 } } } }, token: { id: 't-e2', disposition: -1, hidden: false } },
            { tokenId: 't-hidden', hidden: true, isDefeated: false, actor: { ...weakMob, system: { ...weakMob.system, attributes: { hp: { value: 20 } } } }, token: { id: 't-hidden', disposition: -1, hidden: true } }
          ]
        };
        if (getPartyAverageLevel(mockCombat, [], []) !== 5) throw new Error('getPartyAverageLevel combat average mismatch');

        const tokE1 = { id: 't-e1', actor: weakMob, document: { id: 't-e1', disposition: -1 } };
        const tokE2 = { id: 't-e2', actor: weakMob, document: { id: 't-e2', disposition: -1 } };
        if (isFinalCombatEnemy(tokE1, new Set(['t-e1']), mockCombat)) {
          throw new Error('t-e1 must not be final enemy while t-e2 is alive');
        }
        // Simultaneous AoE killing both visible enemies (hidden ambush enemy does not block)
        if (!isFinalCombatEnemy(tokE1, new Set(['t-e1', 't-e2']), mockCombat)) {
          throw new Error('simultaneous kill of all visible enemies must count as final enemy');
        }
        if (isFinalCombatEnemy(tokE1, new Set(['t-e1', 't-e2']), { started: false, combatants: mockCombat.combatants })) {
          throw new Error('non-started combat must not count as final enemy');
        }

        // Critical roll detection
        if (!detectCriticalRoll({ isCritical: true })) throw new Error('explicit isCritical roll failed');
        if (!detectCriticalRoll({ dice: [{ faces: 20, results: [{ result: 20, active: true }] }] })) throw new Error('nat 20 attack roll failed');
        if (!detectCriticalRoll({ options: { criticalSuccess: 19 }, dice: [{ faces: 20, results: [{ result: 19, active: true }] }] })) throw new Error('expanded crit threshold 19 failed');
        if (detectCriticalRoll({ options: { type: 'fire' }, dice: [{ faces: 20, results: [{ result: 20, active: true }] }] })) throw new Error('damage roll d20 without isCritical flag must not false-positive');

        // Gate combinations
        const gFiltered = shouldTriggerAutoFinisher({ mode: 'smart', targetToken: tokE1, isCritical: false, killedTokenIds: new Set(['t-e1']), combat: mockCombat, partyLevel: 5 });
        if (gFiltered.allowed || gFiltered.reason !== 'filtered') throw new Error(`expected filtered for normal mob, got ${JSON.stringify(gFiltered)}`);
        const gCrit = shouldTriggerAutoFinisher({ mode: 'smart', targetToken: tokE1, isCritical: true, killedTokenIds: new Set(['t-e1']), combat: mockCombat, partyLevel: 5 });
        if (!gCrit.allowed || gCrit.reason !== 'critical') throw new Error(`expected critical pass, got ${JSON.stringify(gCrit)}`);
        const gFinal = shouldTriggerAutoFinisher({ mode: 'smart', targetToken: tokE2, isCritical: false, killedTokenIds: new Set(['t-e1', 't-e2']), combat: mockCombat, partyLevel: 5 });
        if (!gFinal.allowed || gFinal.reason !== 'final-enemy') throw new Error(`expected final-enemy pass, got ${JSON.stringify(gFinal)}`);
        const gBoss = shouldTriggerAutoFinisher({ mode: 'smart', targetToken: { id: 't-boss', actor: legBoss, document: { disposition: -1 } }, isCritical: false, killedTokenIds: new Set(['t-boss']), combat: mockCombat, partyLevel: 5 });
        if (!gBoss.allowed || gBoss.reason !== 'dangerous') throw new Error(`expected dangerous pass, got ${JSON.stringify(gBoss)}`);
        const gAlways = shouldTriggerAutoFinisher({ mode: 'always', targetToken: tokE1, isCritical: false, killedTokenIds: new Set(['t-e1']), combat: mockCombat, partyLevel: 5 });
        if (!gAlways.allowed || gAlways.reason !== 'always') throw new Error(`expected always pass, got ${JSON.stringify(gAlways)}`);
        const gOff = shouldTriggerAutoFinisher({ mode: 'off', targetToken: tokE1, isCritical: true, killedTokenIds: new Set(['t-e1', 't-e2']), combat: mockCombat, partyLevel: 5 });
        if (gOff.allowed || gOff.reason !== 'off') throw new Error(`expected off block, got ${JSON.stringify(gOff)}`);
      }

      // Regression: Finisher warmup API & zero-stall lazy compositeCanvas readback
      {
        const wu = globalThis.showstopper?.finishers;
        if (typeof wu?.warmup !== 'function' || typeof wu?.registerWarmup !== 'function' || typeof wu?.warmupStatus !== 'function') {
          throw new Error('finishers warmup API missing on showstopper.finishers');
        }
        const st = wu.warmupStatus();
        if (!st || typeof st.jb2aRegistered !== 'number' || typeof st.psfxRegistered !== 'number') {
          throw new Error('warmupStatus returned invalid diagnostics');
        }
        if (hasPlus && (st.jb2aRegistered < 50 || st.psfxRegistered < 40)) {
          throw new Error(`expected full Plus JB2A/PSFX warmup registration, got jb2a=${st.jb2aRegistered}, psfx=${st.psfxRegistered}`);
        }

        // Verify _bakeLiveMeshComposite does NOT invoke gl.readPixels (extract.canvas) eagerly at runner construction
        let extractCalls = 0;
        const origApp = globalThis.canvas.app;
        const origRT = globalThis.PIXI.RenderTexture;
        const origMatrix = globalThis.PIXI.Matrix;
        const origRing = globalThis.CONFIG?.Token?.ring?.spritesheet;
        try {
          globalThis.CONFIG = globalThis.CONFIG || {};
          globalThis.CONFIG.Token = globalThis.CONFIG.Token || {};
          globalThis.CONFIG.Token.ring = { ...(globalThis.CONFIG.Token.ring || {}), spritesheet: 'mock-ring.json' };
          globalThis.PIXI.Matrix = class FakeMatrix { translate() { return this; } };
          globalThis.PIXI.RenderTexture = {
            create({ width, height, resolution = 1 }) {
              return { width, height, resolution, destroyed: false, baseTexture: { resolution }, destroy() { this.destroyed = true; } };
            }
          };
          globalThis.canvas.app = {
            ...origApp,
            renderer: {
              render() {},
              extract: {
                canvas() {
                  extractCalls++;
                  return { width: 64, height: 64, getContext: () => fakeCtx2d() };
                }
              }
            }
          };
          const lazyTok = makeToken('lazy-comp-1', 200, 200);
          lazyTok.document.ring = { enabled: true };
          lazyTok.mesh.texture.valid = true;
          const lazyRunner = new FinisherRunner({ effectId: 'lazy-test', token: lazyTok, options: { camera: false } });
          const lazyCap = lazyRunner.capture({ cols: 4, rows: 4 });
          if (extractCalls !== 0) {
            throw new Error(`eager extract.canvas called ${extractCalls} time(s) during construction/capture`);
          }
          if (!lazyCap.hasComposite) throw new Error('TokenCapture.hasComposite must be true when composite baked');
          // Accessing ghost() must NOT trigger readback either
          lazyCap.ghost();
          if (extractCalls !== 0) {
            throw new Error(`ghost() triggered eager extract.canvas (${extractCalls})`);
          }
          // Accessing getSmallCompositeCanvas(64) or compositeCanvas triggers lazy readback once & caches it
          const small = lazyCap.getSmallCompositeCanvas(64);
          if (!small || extractCalls !== 1) {
            throw new Error(`getSmallCompositeCanvas expected 1 extract call, got ${extractCalls}`);
          }
          lazyCap.getSmallCompositeCanvas(64);
          if (extractCalls !== 1) {
            throw new Error(`getSmallCompositeCanvas did not cache result (calls=${extractCalls})`);
          }
          lazyRunner.fx.stop();
        } finally {
          globalThis.canvas.app = origApp;
          globalThis.PIXI.RenderTexture = origRT;
          globalThis.PIXI.Matrix = origMatrix;
          if (globalThis.CONFIG?.Token?.ring) globalThis.CONFIG.Token.ring.spritesheet = origRing;
        }
      }

      // 8q. Regression: stalled external Promise inside run() must unblock immediately on fx.stop(),
      // and a throwing cleanup/DOM removal in _dispose() must still detach and destroy layer & uiLayer.
      {
        const stallTok = makeToken('stall-tok-1', 260, 260);
        const stallRunner = new FinisherRunner({ effectId: 'stall-test', token: stallTok, options: { camera: false } });
        stallRunner._domNodes.push({ remove() { throw new Error('boom-dom'); } });
        let runResolved = false;
        const runP = stallRunner.run(async () => {
          await new Promise(() => {}); // intentionally never resolves
        }).then(() => { runResolved = true; });
        await new Promise((r) => setTimeout(r, 15));
        stallRunner.fx.stop();
        await Promise.race([runP, new Promise((r) => setTimeout(r, 120))]);
        if (!runResolved) {
          throw new Error('FinisherRunner.run did not unblock on fx.stop() when choreography stalled');
        }
        if (!stallRunner._disposed || !stallRunner.layer.destroyed || stallRunner.layer.parent) {
          throw new Error('FinisherRunner._dispose leaked layer after throwing DOM cleanup');
        }
        if (stallRunner.uiLayer && (!stallRunner.uiLayer.destroyed || stallRunner.uiLayer.parent)) {
          throw new Error('FinisherRunner._dispose leaked uiLayer after throwing DOM cleanup');
        }
      }

    console.log('OK   audit-regressions      photosensitiveMode, empty-fade/nested, circular-ghost, bloodDisabled/color, weapon-priority, icons, piercing-queue/lockRotation, Canvas2D baking, hideToken, hitstop/impactFrame/smoothness, cinema-camera/atmosphere, concurrency-guard, audio-sync, ranged-body/world-physics, corpse-aftermath/holes, aoe-simultaneous-secondary, warmup/lazy-composite, stall-dispose-isolation');
  } catch (e) {
    failures++;
    console.error('FAIL audit-regressions:', e.message);
  }
}

clearInterval(pump);
setTimeout(() => {
  console.log(failures ? `\n${failures} FAILURES` : '\nALL PASS');
  process.exit(failures ? 1 : 0);
}, 100);
