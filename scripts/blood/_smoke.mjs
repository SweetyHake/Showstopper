// Blood system smoke test outside Foundry: PIXI/canvas/game stubs.
// Verifies determinism (two renderers produce identical draw calls),
// store behavior (add/cap/diff sync), colors, and RNG.
// Run: node scripts/blood/_smoke.mjs .
import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/* ------------------------------ stubs ------------------------------ */

// Minimal libWrapper mock for Node smoke tests (resolves dotted globalThis paths, supports methods, getters, and unregister)
{
  let _nextLwId = 1;
  const _lwEntries = new Map();
  globalThis.libWrapper = {
    register(_pkg, target, fn, _type = 'MIXED') {
      const parts = String(target).split('.');
      const prop = parts.pop();
      let obj = globalThis;
      for (const p of parts) {
        obj = obj?.[p];
        if (!obj) throw new Error(`libWrapper mock: target not found: ${target}`);
      }
      const desc = Object.getOwnPropertyDescriptor(obj, prop);
      const id = _nextLwId++;
      if (desc && typeof desc.get === 'function') {
        const origGet = desc.get;
        Object.defineProperty(obj, prop, {
          ...desc,
          configurable: true,
          get() { return fn.call(this, origGet); }
        });
        _lwEntries.set(id, () => Object.defineProperty(obj, prop, desc));
      } else {
        const orig = obj[prop];
        const hadOwn = Object.prototype.hasOwnProperty.call(obj, prop);
        obj[prop] = function (...args) {
          return fn.call(this, orig, ...args);
        };
        _lwEntries.set(id, () => {
          if (hadOwn) obj[prop] = orig;
          else delete obj[prop];
        });
      }
      return id;
    },
    unregister(_pkg, id) {
      const restore = _lwEntries.get(id);
      if (restore) {
        restore();
        _lwEntries.delete(id);
      }
    }
  };
}


// 2D context that logs every drawImage call (for determinism checks)
function fakeCtx2d(log) {
  const grad = { addColorStop: () => {} };
  const s = () => {};
  return {
    canvas: null,
    fillStyle: '', strokeStyle: '', lineWidth: 1, lineCap: '', globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    fillRect: s, beginPath: s, arc: s, fill: s, stroke: s, rect: s, clip: s,
    moveTo: s, lineTo: s, closePath: s, quadraticCurveTo: s, bezierCurveTo: s,
    ellipse: s, drawImage: (...a) => log.push(['di', a.map(v => (typeof v === 'number' ? Math.round(v * 100) / 100 : (v?._tag ?? 'c')))]),
    save: s, restore: s, translate: s, rotate: s, scale: s, setTransform: s, clearRect: s,
    createRadialGradient: () => grad, createLinearGradient: () => grad,
    getImageData: (x, y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
    putImageData: s
  };
}

const drawLogs = new Map(); // canvas → []

class FakeCanvas {
  constructor(w = 0, h = 0) {
    this.width = w; this.height = h;
    this._log = [];
    drawLogs.set(this, this._log);
    this.style = {};
  }
  getContext() {
    if (!this._ctx) this._ctx = fakeCtx2d(this._log);
    this._ctx.canvas = this;
    return this._ctx;
  }
}

class FakeRect { constructor(x, y, w, h) { this.x = x; this.y = y; this.width = w; this.height = h; } }

class FakeTexture {
  constructor(a, b) {
    this.source = { update: () => { this._updated = (this._updated ?? 0) + 1; } };
    this.frame = new FakeRect(0, 0, 100, 100);
    this.width = 100; this.height = 100;
  }
  static from() { return new FakeTexture(); }
}

class FakeObservable {
  constructor() {
    this.children = [];
    this.alpha = 1; this.visible = true; this.rotation = 0;
    this.x = 0; this.y = 0; this.zIndex = 0;
    this.name = '';
    this.position = { set: (x, y) => { this.position.x = x; this.position.y = y; }, x: 0, y: 0 };
    this.anchor = { set: (x, y) => { this.anchor.x = x; this.anchor.y = y ?? x; }, x: 0, y: 0 };
    this.scale = { set: (x, y) => { this.scale.x = x; this.scale.y = y ?? x; }, x: 1, y: 1 };
    this.tint = 0xffffff;
    this.blendMode = 0;
    this.eventMode = 'auto';
    this.interactiveChildren = true;
    this.parent = null;
    this.width = 100; this.height = 100;
  }
  addChild(...nodes) { for (const n of nodes) { n.parent = this; this.children.push(n); } }
  removeFromParent() { if (this.parent) { const i = this.parent.children.indexOf(this); if (i >= 0) this.parent.children.splice(i, 1); this.parent = null; } }
  destroy() { this.removeFromParent(); }
  sortChildren() {}
}

class FakeSprite extends FakeObservable {
  constructor(tex) { super(); this.texture = tex ?? new FakeTexture(); }
}

class FakeParticleContainer extends FakeObservable {
  constructor(maxSize, properties, batchSize) {
    super();
    this.maxSize = maxSize;
    this.batchSize = batchSize ?? 16384;
    // Regression: a falsy batchSize in real PIXI hangs rendering
    // (`for (i = 0; i < n; i += batchSize)` → i += 0). Catch it in smoke.
    if (!this.batchSize) throw new Error('ParticleContainer: falsy batchSize hangs real PIXI');
  }
}

globalThis.PIXI = {
  Texture: FakeTexture,
  Rectangle: FakeRect,
  Container: FakeObservable,
  ParticleContainer: FakeParticleContainer,
  Sprite: FakeSprite,
  Polygon: class { constructor(pts) { this.points = pts; } contains() { return true; } },
  // Stub surface for bloodied.mjs (WoundCoatFilter overlay):
  // Filter/Program/SimplePlane mask + SRC_IN, Graphics clip, Color
  Filter: class { constructor(v, f, u) { this.uniforms = u ?? {}; this.padding = 0; } destroy() {} },
  Program: { from: () => ({}) },
  SimplePlane: class extends FakeObservable {
    constructor(tex) { super(); this.texture = tex; this.shader = null; }
  },
  MeshMaterial: class { constructor(tex, opts = {}) { this.texture = tex; Object.assign(this, opts); } },
  BLEND_MODES: { SRC_IN: 3, ERASE: 24 },
  Graphics: class extends FakeObservable {
    clear() { return this; }
    beginFill() { return this; }
    drawRect() { return this; }
    endFill() { return this; }
  },
  Color: {
    shared: {
      setValue(v) { this._v = v; return this; },
      toRgbArray(arr) { if (arr) { arr[0] = 0.65; arr[1] = 0.08; arr[2] = 0.08; } return arr; }
    }
  }
};

globalThis.document = {
  createElement: (tag) => new FakeCanvas(),
  body: { appendChild: () => {}, removeChild: () => {} }
};
globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);

/* ------------------------------ canvas/game ------------------------------ */

const tickers = [];
globalThis.canvas = {
  ready: true,
  grid: { size: 100 },
  scene: { id: 'scene1' },
  primary: new FakeObservable(),
  tiles: { placeables: [] },  // surface tiles (populated in elevation tests)
  tokens: { placeables: [], controlled: [] },
  stage: Object.assign(new FakeObservable(), {
    pivot: { x: 0, y: 0 },
    scale: { x: 1, y: 1 },
    toLocal: (p) => ({ x: p.x, y: p.y })
  }),
  app: {
    view: new FakeCanvas(800, 600),
    ticker: {
      // addOnce must fire ONCE and remove itself — a persistent listener in
      // the stub masked render flush starvation (fade stopped repainting in
      // real Foundry while tests missed it)
      addOnce: (fn) => {
        const wrapped = () => {
          const i = tickers.indexOf(wrapped);
          if (i >= 0) tickers.splice(i, 1);
          fn();
        };
        tickers.push(wrapped);
      },
      add: (fn) => tickers.push(fn),
      remove: (fn) => { const i = tickers.indexOf(fn); if (i >= 0) tickers.splice(i, 1); },
      deltaMS: 16
    }
  }
};
globalThis.foundry = {
  utils: { getProperty: (obj, path) => path.split('.').reduce((o, k) => o?.[k], obj) },
  canvas: { groups: { PrimaryCanvasGroup: { SORT_LAYERS: { TILES: 1 } } } },
  // Stubs for importing settings-app.mjs (the ApplicationV2 class is defined at
  // module load — without these, import fails before any test runs)
  applications: { api: { HandlebarsApplicationMixin: (C) => C, ApplicationV2: class {} } }
};

const settingsStore = new Map([
  ['bloodEnabled', true],
  ['bloodFootprints', true],
  ['bloodRenderScale', '0.5'],
  ['bloodColor', '#a51414d8'],
  ['bloodCreatureColors', true],
  ['bloodBleedStatus', true],
  ['bloodBleedInterval', 6],
  ['bloodStationary', true],
  ['bloodTrail', true],
  ['bloodSnowAccumulation', true],
  ['bloodSnowRate', 'normal'],
  ['bloodHpPath', 'attributes.hp.value'],
  ['bloodHpMaxPath', 'attributes.hp.max'],
  ['bloodUseWounds', false],
  ['bloodCreatureTypePath', 'details.type.value'],
  ['bloodCreatureTypeCustomPath', '']
]);

const strings = new Map();
strings.set('showstopper.blood.settings.save', 'Сохранить');

// Realistic scene flags: setFlag writes nested dot-paths (blood.b0, ...)
const scene1Flags = { showstopper: {} };
const _setFlagPath = (k, v) => {
  const parts = k.split('.');
  let obj = scene1Flags.showstopper;
  for (let i = 0; i < parts.length - 1; i++) {
    if (typeof obj[parts[i]] !== 'object' || obj[parts[i]] === null) obj[parts[i]] = {};
    obj = obj[parts[i]];
  }
  const last = parts[parts.length - 1];
  if (v === null || v === undefined) delete obj[last];
  else obj[last] = v;
};

globalThis.game = {
  user: { isGM: true },
  system: { id: 'dnd5e' },
  time: { worldTime: 0 },
  i18n: { localize: (k) => strings.get(k) ?? k },
  settings: {
    get: (m, k) => settingsStore.get(k),
    set: (m, k, v) => settingsStore.set(k, v)
  },
  modules: { get: () => ({ active: false }) },
  scenes: { get: (id) => (id === 'scene1' ? { id, flags: scene1Flags, setFlag: async (m, k, v) => _setFlagPath(k, v) } : null) },
  combat: null
};
globalThis.Hooks = { on: () => {}, once: () => {}, off: () => {} };
globalThis.emitLog = [];
globalThis.emitAll = null; // unused placeholder (socket-manager is stubbed via game.socket below)
// stains.mjs imports socket-manager: stub game.socket
globalThis.game.socket = { emit: (ch, data) => emitLog.push(data) };
globalThis.window = globalThis.window ?? globalThis;
globalThis.ui = { notifications: { warn: () => {}, info: () => {} }, controls: null };

/* ------------------------------ run ------------------------------ */

const rootDir = path.resolve(process.argv[2] ?? '.');
const root = pathToFileURL(rootDir).href;
const hasPlus = process.env.SS_SKIP_PLUS !== '1' && existsSync(path.join(rootDir, 'plus/scripts/blood/snow.mjs'));
let failures = 0;
const check = (ok, name) => {
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}`);
  if (!ok) failures++;
};

const { Rng, hashStr } = await import(`${root}/scripts/blood/rng.mjs`);
const { parseColor, toHex8 } = await import(`${root}/scripts/blood/colors.mjs`);
const { BloodAtlas } = await import(`${root}/scripts/blood/textures.mjs`);
const { BloodStore, STAIN } = await import(`${root}/scripts/blood/stains.mjs`);
const { BloodRenderer } = await import(`${root}/scripts/blood/renderer.mjs`);

// 1. RNG determinism
{
  const a = [], b = [];
  const r1 = new Rng(12345), r2 = new Rng(12345);
  for (let i = 0; i < 100; i++) { a.push(r1.next()); b.push(r2.next()); }
  check(JSON.stringify(a) === JSON.stringify(b), 'rng: одинаковые последовательности');
  check(hashStr('splat-0') === hashStr('splat-0') && hashStr('a') !== hashStr('b'), 'rng: hash стабильен');
}

// 2. Colors
{
  const c = parseColor('#a51414d8');
  check(c && c.r === 0xa5 && c.g === 0x14 && c.b === 0x14 && Math.abs(c.a - 0xd8 / 255) < 1e-9, 'colors: hex8 разбор');
  check(toHex8(c) === '#a51414d8', 'colors: toHex8');
  check(parseColor('0xa51414').r === 0xa5, 'colors: 0x-префикс');
}

// 2b. Materials (m): serialized only for snow (m=2), omitted for blood (m=0), separate atlas tiles
{
  const store = new BloodStore(game.scenes.get('scene1'));
  const withM = store.createStain({ x: 1, y: 1, s: 10, m: 2 });
  check(withM.m === 2, 'stain: материал m=2 (снег) сохранён');
  const noM = store.createStain({ x: 1, y: 1, s: 10 });
  check(!('m' in noM), 'stain: у крови m не пишется');
  // Any material other than 2 (snow) normalizes to blood (m field omitted)
  check(!('m' in store.createStain({ x: 1, y: 1, s: 10, m: 1 })), 'stain: m=1 нормализуется в кровь');
  check(!('m' in store.createStain({ x: 1, y: 1, s: 10, m: 3 })), 'stain: m=3 нормализуется в кровь');
  check(!('m' in store.createStain({ x: 1, y: 1, s: 10, m: 7 })), 'stain: m=7 нормализуется в кровь');
  check(!('m' in store.createStain({ x: 1, y: 1, s: 10, m: 0.5 })), 'stain: дробный m не пишется');
  const t1 = BloodAtlas.tinted('splat', 0, '#a51414d8', 0);
  const t1again = BloodAtlas.tinted('splat', 0, '#a51414d8', 0);
  const t3 = BloodAtlas.tinted('splat', 0, '#a51414d8', 2);
  check(t1 === t1again && t1 !== t3, 'atlas: материал даёт отдельные кэш-плашки (кровь vs снег)');

  // Sanitizer fields: strict #rgb[a] color format, finite coordinates,
  // clamped d/f, finite T (age) >= 0, nw = no-wash flag
  check(store.createStain({ x: 1, y: 1, s: 10, c: '#' + 'x'.repeat(500) }).c === '#a51414d8', 'stain: мусорный цвет → дефолт');
  check(store.createStain({ x: 1, y: 1, s: 10, c: '#a51414d8' + '0'.repeat(100) }).c.length === 9, 'stain: длинный цвет обрезан до 9');
  const inf = store.createStain({ x: Infinity, y: NaN, s: 10 });
  check(Number.isFinite(inf.x) && Number.isFinite(inf.y), 'stain: Infinity/NaN координаты → 0');
  check(store.createStain({ x: 1, y: 1, s: 10, d: 1e15 }).d === 60000, 'stain: d клампится в 60000');
  check(!('T' in store.createStain({ x: 1, y: 1, s: 10, T: -5 })), 'stain: отрицательный T не пишется');
  check(store.createStain({ x: 1, y: 1, s: 10, T: 12345.6 }).T === 12346, 'stain: T округляется и пишется');
  check(store.createStain({ x: 1, y: 1, s: 10, nw: 1 }).nw === 1, 'stain: nw пишется');
  // Default seed is deterministic from id (a remote op without seed yields the
  // SAME shape on every client instead of per-client random variants)
  const sA = store.createStain({ i: 42, x: 1, y: 1, s: 10 });
  const sB = store.createStain({ i: 42, x: 1, y: 1, s: 10 });
  check(sA.seed === sB.seed, 'stain: seed без явного — детерминирован от id');
}

// 3. Atlas: error-free generation and layout
{
  const { mask, detail } = BloodAtlas.ensure();
  check(mask instanceof FakeCanvas && detail instanceof FakeCanvas, 'atlas: построен');
  check(BloodAtlas.kindCount('splat') === 12 && BloodAtlas.kindCount('droplet') === 6, 'atlas: количество вариантов');
  // New kinds (APPEND-ONLY): existing indices did not shift
  check(BloodAtlas.kindCount('drip') === 3 && BloodAtlas.kindCount('handprint') === 2, 'atlas: drip/handprint добавлены в конец');
  check(BloodAtlas.indexOf('drip', 0) > BloodAtlas.indexOf('footprint', 3), 'atlas: порядок видов APPEND-ONLY');
  const t1 = BloodAtlas.tinted('splat', 3, '#a51414d8');
  const t2 = BloodAtlas.tinted('splat', 3, '#a51414d8');
  check(t1 === t2, 'atlas: кэш тонировки');
  const t3 = BloodAtlas.tinted('pool', 0, '#44ff00ff');
  check(t3 !== t1, 'atlas: разные ключи — разные плашки');

  // MASK SELECTION for snow (SNOW_KINDS): the determinism log below records
  // untagged sources as 'c' and missed the "snow drawn with blood mask"
  // regression — tag the mask canvases and count tile bodies by first drawImage source
  BloodAtlas.tinted('splat', 6, '#123456ff', 2); // builds snow atlas (untagged yet)
  const masks = BloodAtlas.maskCanvases();
  check(masks.blood instanceof FakeCanvas && masks.snow instanceof FakeCanvas, 'atlas: обе маски построены');
  masks.blood._tag = 'blood-mask';
  masks.snow._tag = 'snow-mask';
  const bodiesFrom = (tag) => [...drawLogs.values()]
    .reduce((n, l) => n + l.filter(e => e[0] === 'di' && e[1][0] === tag).length, 0);
  const snowBefore = bodiesFrom('snow-mask');
  BloodAtlas.tinted('splat', 7, '#123456ff', 2);
  check(bodiesFrom('snow-mask') > snowBefore, 'atlas: снег тонтируется по СНЕЖНОЙ маске');
  const fpBase = bodiesFrom('snow-mask');
  BloodAtlas.tinted('footprint', 3, '#123456ff', 2);
  check(bodiesFrom('snow-mask') === fpBase, 'atlas: снежный ОТПЕЧАТОК — по общей маске');
  const bloodBefore = bodiesFrom('blood-mask');
  BloodAtlas.tinted('splat', 8, '#123456ff', 0);
  check(bodiesFrom('blood-mask') > bloodBefore, 'atlas: кровь — по КРОВЯНОЙ маске');
}

// 4. Render determinism: two renderers, identical stain sets → identical draw logs
{
  const makeStains = (store) => {
    const list = [];
    for (let i = 0; i < 40; i++) {
      list.push(store.createStain({
        t: [STAIN.SPLAT, STAIN.SPLASH, STAIN.SMEAR, STAIN.POOL, STAIN.DROPLETS][i % 5],
        x: (i * 137.5) % 3000, y: (i * 91.25) % 2000,
        s: 80 + (i % 7) * 40, r: i * 0.3, a: 0.85,
        c: i % 3 === 0 ? '#a51414d8' : '#b527d5d5',
        seed: 1000 + i * 7919,
        ...(i % 4 === 0 ? { w: 'f' + 'a'.repeat(15) } : {})
      }));
    }
    return list;
  };
  const store1 = new BloodStore(game.scenes.get('scene1'));
  const store2 = new BloodStore(game.scenes.get('scene1'));
  const r1 = new BloodRenderer({ scale: 0.5 });
  r1.rebuildFrom(makeStains(store1));
  r1.flush();
  // COLD second client: atlas and tint cache rebuilt from scratch
  BloodAtlas.reset();
  const r2 = new BloodRenderer({ scale: 0.5 });
  r2.rebuildFrom(makeStains(store2));
  r2.flush();
  const log1 = r1.chunks.get('0|0,0')?.canvas._log ?? [];
  const log2 = r2.chunks.get('0|0,0')?.canvas._log ?? [];
  check(log1.length > 10, `renderer: чанк 0,0 заполнен (${log1.length} draw)`);
  check(JSON.stringify(log1) === JSON.stringify(log2), 'renderer: ДЕТЕРМИНИРОВАННЫЙ вывод двух рендереров');
  check(r1.stats.stains === 40, 'renderer: счётчик пятен');
}

// 5. Store: add, socket ops, cap, reconcile
{
  const scene = game.scenes.get('scene1');
  const store = new BloodStore(scene);
  const renderer = new BloodRenderer({ scale: 0.5 });
  store.setRenderer(renderer);

  const s1 = store.add([store.createStain({ x: 10, y: 10, s: 100 })]);
  check(s1.length === 1 && store.count === 1, 'store: добавление');
  check(emitLog.at(-1)?.add?.length === 1 && emitLog.at(-1)?.ns === 'blood:apply', 'store: сокет-оп эмитится');

  // Remote apply idempotence
  store.applyRemote({ add: s1, remove: [] });
  check(store.count === 1, 'store: applyRemote идемпотентен');

  // Uncapped: everything added stays
  const batch = [];
  for (let i = 0; i < 10; i++) batch.push(store.createStain({ x: i * 10, y: 0, s: 50 }));
  store.add(batch);
  check(store.count === 11, `store: без лимита добавляется всё (${store.count})`);

  // reconcile: remote state is a different stain set
  const survived = store.stains.map(s => ({ ...s }));
  const remote = { v: 1, nextId: 999, stains: [survived[0] ?? null, { i: 900, t: 0, x: 1, y: 1, s: 10, r: 0, a: 1, c: '#ff0000ff', seed: 5 }].filter(Boolean) };
  store.reconcile(remote);
  check(store.count === 2 && store.stains.some(s => s.i === 900), 'store: reconcile приводит к удалённому множеству');
  check(store.nextId === 999, 'store: nextId из флага');

  // clear
  store.clear();
  check(store.count === 0 && renderer.stains.length === 0, 'store: полная очистка');
}

// 6. Persistence v2: flag buckets, legacy v1 migration
{
  const scene = game.scenes.get('scene1');
  const store = new BloodStore(scene);
  store.add([store.createStain({ x: 1, y: 2, s: 3 })], { broadcast: false });
  await store.flush();
  await new Promise(r => setTimeout(r, 5));
  const B = scene1Flags.showstopper.blood;
  check(B && B.v === 2 && B.b0 && B.b0.stains.length === 1,
    'store: flush пишет бакет флага (v2, blood.b0)');

  // Legacy v1 migration: array is read, moved into buckets, and removed
  scene1Flags.showstopper.blood = {
    v: 1, nextId: 7,
    stains: [{ i: 5, t: 0, x: 9, y: 9, s: 10, r: 0, a: 0.8, c: '#ff0000ff', seed: 3 }]
  };
  const store2 = new BloodStore(scene);
  store2.load();
  check(store2.count === 1 && store2.stains[0].i === 5 && store2.nextId === 7, 'store: легаси v1 загружается');
  await store2.flush();
  await new Promise(r => setTimeout(r, 5));
  const B2 = scene1Flags.showstopper.blood;
  check(B2.v === 2 && B2.b0.stains.length === 1 && !('stains' in B2),
    'store: миграция v1→v2 — бакет записан, легаси-массив удалён');
  const store3 = new BloodStore(scene);
  store3.load();
  check(store3.count === 1 && store3.stains[0].i === 5 && store3.nextId === 7, 'store: перезагрузка из v2-бакетов');
}

// 7. Deferred appearance (d) and fade-in (f)
{
  const store = new BloodStore(game.scenes.get('scene1'));
  const renderer = new BloodRenderer({ scale: 0.5 });
  store.setRenderer(renderer);
  store.add([store.createStain({ x: 50, y: 50, s: 100, d: 40, f: 600 })], { broadcast: false });
  check(renderer.stains.length === 0, 'defer: пятно с d скрыто до срока');
  await new Promise(r => setTimeout(r, 80));
  for (const fn of [...tickers]) fn({ deltaMS: 16 });
  renderer.flush();
  check(renderer.stains.length === 1, 'defer: пятно активировалось по сроку');
  check(renderer._fading.size === 1, 'fade: fade-in идёт');

  // A mid-fade frame MUST be repainted by the ticker (flush scheduled via addOnce),
  // rather than drawn once at low alpha with a sudden jump at the end
  await new Promise(r => setTimeout(r, 40));
  const logMid = () => renderer.chunks.get('0|0,0')?.canvas._log.length ?? 0;
  const before = logMid();
  for (const fn of [...tickers]) fn({ deltaMS: 16 }); // tick: touch + schedule flush
  for (const fn of [...tickers]) fn({ deltaMS: 16 }); // queue: execute flush
  check(logMid() > before, 'fade: mid-fade перекрашивается без ручного flush');

  await new Promise(r => setTimeout(r, 700));
  for (const fn of [...tickers]) fn({ deltaMS: 16 });
  renderer.flush();
  check(renderer._fading.size === 0, 'fade: затухание завершено');

  // rebuild — existing blood appears immediately: NEITHER d NOR f is replayed
  const store2 = new BloodStore(game.scenes.get('scene1'));
  const r2 = new BloodRenderer({ scale: 0.5 });
  store2.setRenderer(r2);
  r2.rebuildFrom([store2.createStain({ x: 5, y: 5, s: 50, d: 999, f: 100 })]);
  check(r2.stains.length === 1, 'rebuild: старая кровь с d рисуется сразу');
  check(r2._fading.size === 0, 'rebuild: старая кровь НЕ переигрывает fade-in');
}

// 8. Particles: spawn determinism, physics, pool, full lifecycle
{
  const P = await import(`${root}/scripts/blood/particles.mjs`);
  P.initBloodParticles();
  // Only particle containers (maxSize is set by the ParticleContainer stub) —
  // canvas.primary also holds stain-renderer chunk sprites from tests above
  const spritesFlat = () => canvas.primary.children
    .filter(c => c.maxSize != null)
    .flatMap(c => c.children);
  const snap = () => spritesFlat()
    .filter(s => s.visible)
    .map(s => [Math.round(s.x), Math.round(s.y), Math.round(s.rotation * 100)])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);

  // Determinism: same seed → same scatter, different seed → different scatter
  P.spawnBurstLocal({ x: 500, y: 500, seed: 777, size: 100, count: 60 });
  const snapA = snap();
  P.stopAllBursts();
  P.spawnBurstLocal({ x: 500, y: 500, seed: 777, size: 100, count: 60 });
  const snapA2 = snap();
  check(snapA.length > 10 && JSON.stringify(snapA) === JSON.stringify(snapA2), 'particles: спавн детерминирован по seed');
  P.stopAllBursts();
  P.spawnBurstLocal({ x: 500, y: 500, seed: 778, size: 100, count: 60 });
  check(JSON.stringify(snapA) !== JSON.stringify(snap()), 'particles: другой seed — другой разлёт');

  // Physics: ticker advances sprites, active == visible invariant holds
  for (const fn of [...tickers]) fn({ deltaMS: 16 });
  const st2 = P.debugStats();
  const vis = spritesFlat().filter(s => s.visible).length;
  check(vis === st2.active && st2.active > 0, `particles: инвариант активных/видимых (${st2.active} vs ${vis})`);

  // Pool saturation: never overflows, slots are reclaimed once all particles expire
  P.stopAllBursts();
  for (let i = 0; i < 260; i++) P.spawnBurstLocal({ x: i, y: i, seed: i + 1, count: 160, size: 100 });
  const full = P.debugStats();
  check(full.active <= full.capacity, `particles: пул не переполнился (${full.active}/${full.capacity})`);
  check(full.active === full.capacity, `particles: пул заполнен до ёмкости (${full.active})`);
  for (let i = 0; i < 130; i++) for (const fn of [...tickers]) fn({ deltaMS: 16 });
  check(P.debugStats().active === 0, 'particles: все частицы умерли, пул освобождён');
  P.spawnBurstLocal({ x: 0, y: 0, seed: 42, count: 50 });
  check(P.debugStats().active > 0, 'particles: спавн после полного цикла работает');
  P.stopAllBursts();
  check(spritesFlat().every(s => !s.visible), 'particles: stopAllBursts гасит слой');
}

// 9. Footprint atlas + token footprint interactions
{
  check(BloodAtlas.kindCount('footprint') === 4, 'atlas: footprint — 4 варианта');
  const fp = BloodAtlas.tinted('footprint', 1, '#a51414d8', 0);
  check(fp && BloodAtlas.tinted('footprint', 1, '#a51414d8', 0) === fp
    && BloodAtlas.tinted('footprint', 1, '#a51414d8', 2) !== fp, 'atlas: footprint тонтируется по материалам');

  const { BloodEventHooks } = await import(`${root}/scripts/blood/events.mjs`);
  const store = new BloodStore(game.scenes.get('scene1'));
  const hooks = new BloodEventHooks(() => store);

  // Walking through a blood pool: footprint on every step, alternating left/right
  store.add([store.createStain({ x: 650, y: 500, s: 300, a: 0.9, c: '#a51414d8' })], { broadcast: false });
  hooks._trail.footprints({ id: 't1', x: 500, y: 500, width: 1, height: 1 }, { x: 700, y: 500 });
  const prints1 = store.stains.filter(s => s.t === STAIN.FOOTPRINT);
  check(prints1.length === 4, `footprints: 4 шага через пятно (${prints1.length})`);
  check(prints1.every(p => !('m' in p) && Math.abs(p.r) <= 0.21),
    'footprints: кровавые (без m), носок вдоль движения');
  check(prints1.every(p => p.a >= 0.55) && prints1[0].c !== '#a51414d8',
    'footprints: свежие плотные и темнее пятна (читаемы на крови)');
  const vSide = (s) => { const v = new Rng(s).int(4); return (v === 0 || v === 2); };
  check(vSide(prints1[0].seed) !== vSide(prints1[1].seed), 'footprints: лево/право чередуются');
  check((hooks._trail._soles.get('t1')?.steps ?? 0) > 0, 'footprints: подошвы набрали крови');

  // Clean ground: bright first print, progressively fading until the soles wear clean
  const before = store.count;
  hooks._trail.footprints({ id: 't1', x: 900, y: 500, width: 1, height: 1 }, { x: 1000, y: 500 });
  const fresh2 = store.stains.slice(before).filter(s => s.t === STAIN.FOOTPRINT);
  check(fresh2.length === 2 && fresh2[0].a >= 0.75 && fresh2[0].a > fresh2[1].a,
    `footprints: по чистой земле — яркий старт и затухание (${fresh2.map(p => p.a.toFixed(2)).join(' → ')})`);
  check(fresh2[0].c === '#a51414d8' && Number.isFinite(fresh2[0].T),
    'footprints: на чистой земле — чистый цвет крови и штамп времени T');
  hooks._trail.footprints({ id: 't1', x: 1100, y: 500, width: 1, height: 1 }, { x: 1200, y: 500 });
  hooks._trail.footprints({ id: 't1', x: 1300, y: 500, width: 1, height: 1 }, { x: 1400, y: 500 });
  hooks._trail.footprints({ id: 't1', x: 1500, y: 500, width: 1, height: 1 }, { x: 1600, y: 500 });
  hooks._trail.footprints({ id: 't1', x: 1900, y: 500, width: 1, height: 1 }, { x: 2000, y: 500 });
  const trailAll = store.stains.slice(before).filter(s => s.t === STAIN.FOOTPRINT);
  const vOf = (s) => new Rng(s).int(4);
  check(vOf(fresh2[0].seed) < 2 && vOf(trailAll[trailAll.length - 1].seed) >= 2,
    `footprints: свежие берут влажные варианты 0/1 (${vOf(fresh2[0].seed)}), хвост — сухие 2/3 (${vOf(trailAll[trailAll.length - 1].seed)})`);
  check(trailAll[trailAll.length - 1].a < 0.25 && !hooks._trail._soles.has('t1'),
    `footprints: подошвы вытопчаны в слабый след (${trailAll[trailAll.length - 1].a.toFixed(2)})`);
  const before2 = store.count;
  hooks._trail.footprints({ id: 't1', x: 1700, y: 500, width: 1, height: 1 }, { x: 1800, y: 500 });
  check(store.count === before2, 'footprints: с чистых подошв следов нет');

  // Clean soles must not pick up blood from afar or from sparse satellite droplets before entering the pool
  store.clear({ broadcast: false });
  hooks._trail.forget('pre-step-tok');
  store.add([
    store.createStain({ t: STAIN.SPLAT, x: 720, y: 550, s: 90, a: 0.95, c: '#a51414d8' }),
    store.createStain({ t: STAIN.DROPLETS, x: 655, y: 550, s: 45, a: 0.85, c: '#a51414d8' }),
    store.createStain({ t: STAIN.SPLASH, x: 612, y: 550, s: 48, a: 0.9, c: '#a51414d8' })
  ], { broadcast: false });
  const preCount = store.count;
  hooks._trail.footprints({ id: 'pre-step-tok', x: 500, y: 500, width: 1, height: 1 }, { x: 580, y: 500 });
  check(store.count === preCount && !hooks._trail._soles.has('pre-step-tok'),
    'footprints: до входа в лужу (и по редким брызгам DROPLETS) следов нет');
  hooks._trail.footprints({ id: 'pre-step-tok', x: 580, y: 500, width: 1, height: 1 }, { x: 780, y: 500 });
  const poolWalkPrints = store.stains.slice(preCount).filter(s => s.t === STAIN.FOOTPRINT);
  check(poolWalkPrints.length > 0 && poolWalkPrints.every(p => p.x >= 690 && (Number(p.d) || 0) > 0),
    `footprints: при проходе через лужу следы начинаются только в крови с задержкой d (${poolWalkPrints.length} шт.)`);

  // Spatial index stays consistent across all mutations
  const st2 = new BloodStore(game.scenes.get('scene1'));
  const a1 = st2.add([st2.createStain({ x: 0, y: 0, s: 100 })], { broadcast: false });
  st2.add([st2.createStain({ x: 600, y: 600, s: 50 })], { broadcast: false });
  check(st2.queryCircle(10, 10, 60).length === 1, 'index: находит пятно в круге');
  check(st2.queryCircle(10000, 10000, 60).length === 0, 'index: пусто вдали от пятен');
  st2.remove([a1[0].i], { broadcast: false });
  check(st2.queryCircle(10, 10, 60).length === 0, 'index: удалённое не находит');
  st2.add([st2.createStain({ x: 0, y: 0, s: 100 })], { broadcast: false });
  check(st2.queryCircle(10, 10, 60).length === 1, 'index: добавленное в индексе');
  st2.reconcile({ v: 1, nextId: 50, stains: [{ i: 77, t: 0, x: 300, y: 300, s: 80, r: 0, a: 0.9, c: '#ff0000ff', seed: 3 }] });
  check(st2.queryCircle(300, 300, 40).length === 1 && st2.queryCircle(10, 10, 60).length === 0,
    'index: reconcile перестраивает индекс');
  st2.clear({ broadcast: false });
  check(st2.queryCircle(300, 300, 40).length === 0, 'index: clear чистит индекс');
}

// 10. Dust puff: fresh footprint spawns particles, rebuild does not, hit splat does not
{
  const P2 = await import(`${root}/scripts/blood/particles.mjs`);
  P2.stopAllBursts();
  const store = new BloodStore(game.scenes.get('scene1'));
  const r1 = new BloodRenderer({ scale: 0.5 });
  r1.addStains([store.createStain({
    t: STAIN.FOOTPRINT, x: 100, y: 100, s: 40, r: 0.3, a: 0.6, c: '#a51414d8', seed: 99, m: 2
  })]);
  check(P2.debugStats().active > 0, `particles: свежий след поднимает пафф (${P2.debugStats().active})`);
  P2.stopAllBursts();
  // Bloody footprint: main print + wet satellite spatters
  r1.addStains([store.createStain({
    t: STAIN.FOOTPRINT, x: 150, y: 150, s: 40, r: 0, a: 0.8, c: '#a51414d8', seed: 105
  })]);
  r1.flush();
  const logLen = r1.chunks.get('0|0,0')?.canvas._log.length ?? 0;
  check(logLen >= 3, `opt: кровавый след со спутниками-брызгами (draw-операций: ${logLen})`);
  P2.stopAllBursts();
  r1.addStains([store.createStain({ t: STAIN.SPLAT, x: 100, y: 100, s: 40, a: 0.6, seed: 100 })]);
  check(P2.debugStats().active === 0, 'particles: пятно удара паффа не даёт');
  const r2 = new BloodRenderer({ scale: 0.5 });
  r2.rebuildFrom([store.createStain({
    t: STAIN.FOOTPRINT, x: 200, y: 200, s: 40, r: 0, a: 0.6, c: '#5c4326cc', seed: 101, m: 2
  })]);
  check(P2.debugStats().active === 0, 'particles: rebuild (старые следы) молчит');
}

// 11. Optimizations: O(1) dedup, chunk member index, flush budget
{
  const store = new BloodStore(game.scenes.get('scene1'));
  const r = new BloodRenderer({ scale: 0.5 });
  store.setRenderer(r);

  // Store and renderer dedup without O(N) scans
  const st = store.createStain({ x: 500, y: 500, s: 100 });
  store.add([st], { broadcast: false });
  store.add([st], { broadcast: false });
  store.applyRemote({ add: [st] });
  check(store.count === 1 && r.stains.length === 1, 'opt: дедуп стора и рендера');
  check((r._members.get('0|0,0')?.size ?? 0) === 1 && r._ids.has(st.i), 'opt: пятно в индексе членов чанка');
  r.removeStains([st.i]);
  check((r._members.get('0|0,0')?.size ?? 0) === 0 && !r._ids.has(st.i), 'opt: удаление чистит индекс');

  // Budget: 12 distant chunks — flush processes a batch, remainder drains over subsequent frames
  for (let i = 0; i < 12; i++) {
    r.addStains([store.createStain({ x: i * 1024 + 512, y: 512, s: 50, seed: 1000 + i })], { defer: false });
  }
  check(r._dirty.size === 12, `opt: 12 чанков грязных (${r._dirty.size})`);
  r.flush();
  check(r._dirty.size === 12 - 8, `opt: бюджет флеша 8/кадр (осталось ${r._dirty.size})`);
  r.flush();
  r.flush();
  check(r._dirty.size === 0 && r.chunks.size === 12, 'opt: остаток добирается за следующие кадры');
}

// 12. Incremental bake: tail append matches a cold full redraw
{
  const store = new BloodStore(game.scenes.get('scene1'));
  const list = [];
  for (let i = 0; i < 15; i++) {
    list.push(store.createStain({
      t: [0, 1, 2, 3, 4][i % 5], x: 300 + (i % 3) * 400, y: 300, s: 60 + (i % 4) * 20,
      r: i * 0.4, a: 0.8, c: '#a51414d8', seed: 5000 + i * 131
    }));
  }
  // Renderer A: three batches with flushes in between — exercises fast tail append;
  // Renderer B: all at once via cold full bake. Pixel output
  // (per-chunk draw operation sequence) must match.
  const ra = new BloodRenderer({ scale: 0.5 });
  for (let b = 0; b < 3; b++) {
    ra.addStains(list.slice(b * 5, b * 5 + 5), { defer: false });
    ra.flush();
  }
  const rb = new BloodRenderer({ scale: 0.5 });
  rb.addStains(list, { defer: false });
  rb.flush();
  const keys = [...ra.chunks.keys()];
  let same = keys.length > 0 && keys.length === rb.chunks.size;
  for (const key of keys) {
    const la = ra.chunks.get(key)?.canvas._log ?? [];
    const lb = rb.chunks.get(key)?.canvas._log ?? [];
    if (JSON.stringify(la) !== JSON.stringify(lb)) { same = false; break; }
  }
  check(same, `opt: дорисовка хвоста = холодному бейку (${keys.length} чанков)`);
  check([...ra.chunks.values()].every(c => c.maxId > 0), 'opt: maxId чанка ведётся');
  check(ra._fullRedraw.size === 0, 'opt: fullRedraw погашен полным бейком');
}

// 13. Elevations: e field, elevation containers, surfaceElevationAt, footprint filter
{
  const { surfaceElevationAt } = await import(`${root}/scripts/blood/elevation.mjs`);
  const store = new BloodStore(game.scenes.get('scene1'));
  const r = new BloodRenderer({ scale: 0.5 });
  store.setRenderer(r);

  // e is sanitized: non-zero is stored, zero is omitted (backward compatibility)
  const s0 = store.createStain({ x: 100, y: 100, s: 50 });
  const s10 = store.createStain({ x: 100, y: 100, s: 50, e: 10 });
  const s99 = store.createStain({ x: 100, y: 100, s: 50, e: 99999 });
  check(!('e' in s0) && s10.e === 10 && s99.e === 1000, 'elevation: e в записи (ноль опущен, клэмп)');

  store.add([s0, s10], { broadcast: false });
  r.flush();
  check(!!r._elevContainers.get(0) && !!r._elevContainers.get(10),
    'elevation: контейнеры высот 0 и 10 созданы');
  check(!!r.chunks.get('0|0,0') && !!r.chunks.get('10|0,0'),
    'elevation: чанки на своих высотах (ключ e|cx,cy)');
  check(r.chunks.get('0|0,0').sprite.parent === r._elevContainers.get(0)
    && r.chunks.get('10|0,0').sprite.parent === r._elevContainers.get(10),
    'elevation: спрайты в СВОИХ контейнерах');
  r.removeStains([s10.i]);
  r.flush();
  check(!r._elevContainers.has(10) && !!r._elevContainers.get(0),
    'elevation: опустевший слой снесён, занятый жив');

  // surfaceElevationAt: tile at 10 catches blood from elevation 20, not from 5; outside tile → floor
  const roofTile = {
    document: { elevation: 10 },
    bounds: { contains: (x, y) => x > 1300 && x < 1700 && y > 300 && y < 700 }
  };
  canvas.tiles.placeables = [roofTile];
  try {
    check(surfaceElevationAt(1500, 500, 20) === 10, 'elevation: рисуешь с 20 — ловит тайл на 10');
    check(surfaceElevationAt(1500, 500, 5) === 0, 'elevation: тайл выше потолка не ловит — пол');
    check(surfaceElevationAt(100, 100, 20) === 0, 'elevation: мимо тайла — пол');

    // Footprints respect surfaces: floor blood does not stain a roof token and vice versa
    const { BloodEventHooks } = await import(`${root}/scripts/blood/events.mjs`);
    const st2 = new BloodStore(game.scenes.get('scene1'));
    st2.add([
      st2.createStain({ x: 500, y: 500, s: 300, a: 0.9 }),            // blood on floor
      st2.createStain({ x: 1500, y: 500, s: 300, a: 0.9, e: 10 })     // blood on roof
    ], { broadcast: false });
    const hooks = new BloodEventHooks(() => st2);

    hooks._trail.footprints({ id: 'f1', x: 400, y: 500, width: 1, height: 1, elevation: 0 }, { x: 620, y: 500 });
    const floorPrints = st2.stains.filter(s => s.t === STAIN.FOOTPRINT && !('e' in s));
    check(floorPrints.length === 4, `elevation: следы по крови пола (${floorPrints.length})`);

    hooks._trail.footprints({ id: 'f2', x: 1400, y: 500, width: 1, height: 1, elevation: 0 }, { x: 1620, y: 500 });
    check(!st2.stains.some(s => s.t === STAIN.FOOTPRINT && (Number(s.e) || 0) !== 0 && s.x > 1300),
      'elevation: токен на полу НЕ пачкается о кровь на крыше');

    hooks._trail.footprints({ id: 'f3', x: 1400, y: 500, width: 1, height: 1, elevation: 10 }, { x: 1620, y: 500 });
    const roofPrints = st2.stains.filter(s => s.t === STAIN.FOOTPRINT && s.e === 10);
    check(roofPrints.length >= 3 && roofPrints.every(p => p.e === 10),
      `elevation: токен на крыше печатает ПО крыше (e=10, ${roofPrints.length} шт.)`);
  } finally {
    canvas.tiles.placeables = [];
  }
}

// 14. Tile attachment: tid, blood follows moved tile, deleted with tile + CTRL+Z restore
{
  const { surfaceAt } = await import(`${root}/scripts/blood/elevation.mjs`);
  const { BloodEventHooks } = await import(`${root}/scripts/blood/events.mjs`);
  const store = new BloodStore(game.scenes.get('scene1'));
  const hooks = new BloodEventHooks(() => store);

  // tid is sanitized: string is stored, missing or non-string is omitted
  const withTid = store.createStain({ x: 10, y: 10, s: 50, e: 10, tid: 'tileAbc' });
  check(withTid.tid === 'tileAbc', 'tile: tid пишется');
  check(!('tid' in store.createStain({ x: 10, y: 10, s: 50 })), 'tile: без тайла tid нет');
  check(!store.createStain({ x: 10, y: 10, s: 50, tid: 42 }).tid, 'tile: не-строка отброшена');

  const roof = { document: { elevation: 10, id: 'tileRoof' }, bounds: { contains: (x, y) => x > 0 && x < 100 && y > 0 && y < 100 } };
  const low = { document: { elevation: 4, id: 'tileLow' }, bounds: { contains: (x, y) => x > 0 && x < 100 && y > 0 && y < 100 } };
  canvas.tiles.placeables = [roof, low];
  try {
    const surf = surfaceAt(50, 50, 20);
    check(surf.e === 10 && surf.tid === 'tileRoof', 'tile: surfaceAt отдаёт {e, tid} верхней поверхности');

    const mv = store.createStain({ x: 50, y: 50, s: 60, e: 10, tid: 'tileRoof' });
    const other = store.createStain({ x: 50, y: 50, s: 60, e: 10, tid: 'tileOther' });
    const floor = store.createStain({ x: 50, y: 50, s: 60 });
    store.add([mv, other, floor], { broadcast: false });

    // Tile dragged: its blood moves with it (same ids), other tiles and floor stay put
    hooks._tiles._moves.set('tileRoof', { dx: 30, dy: -20, de: 0 });
    hooks._tiles.flush();
    const moved = store.stains.find(s => s.i === mv.i);
    check(moved && moved.x === 80 && moved.y === 30 && moved.e === 10 && moved.tid === 'tileRoof',
      `tile: кровь следует за перемещённым тайлом (${moved && moved.x},${moved && moved.y})`);
    check(store.stains.find(s => s.i === other.i).x === 50
      && store.stains.find(s => s.i === floor.i).x === 50,
      'tile: чужие пятна и пол не сдвигаются');

    // Tile deleted: its blood is removed WITH it (does not fall through) and goes
    // into the stash; createTile with the same id (native CTRL+Z, keepId) restores stains
    hooks._tiles.dropTileBlood('tileRoof');
    check(!store.stains.some(s => s.i === mv.i) && store.stains.some(s => s.i === other.i),
      'tile: удаление тайла снимает только его кровь');
    const stashed = hooks._tiles._stash.get('tileRoof');
    check(stashed?.length === 1 && stashed[0].i === mv.i && stashed[0].tid === 'tileRoof',
      'tile: снятое лежит в стэше с tid');
    store.add(hooks._tiles._stash.get('tileRoof')); // createTile hook body
    hooks._tiles._stash.delete('tileRoof');
    const back = store.stains.find(s => s.i === mv.i);
    check(back && back.x === 80 && back.y === 30 && back.tid === 'tileRoof',
      'tile: CTRL+Z тайла возвращает пятна на место');

    // Render routing + BAKE: tid stain lives in the tile OVERLAY (not in
    // chunks); fake mesh exercises full cycle — attach, GPU texture upload,
    // and tail append with re-upload
    const r = new BloodRenderer({ scale: 0.5 });
    store.setRenderer(r);
    const mesh = Object.assign(new FakeObservable(), {
      anchor: { x: 0.5, y: 0.5 }, width: 400, height: 400,
      texture: Object.assign(new FakeTexture(), { frame: new FakeRect(0, 0, 100, 100) })
    });
    const roofDoc = { id: 'tileRoof', x: 200, y: 200, elevation: 10, width: 400, height: 400, alpha: 1, texture: { alphaThreshold: 0 } };
    const roofTile = { document: roofDoc, mesh, center: { x: 200, y: 200 }, bounds: { contains: () => true } };
    canvas.tiles.placeables = [roofTile];
    const tidStain = store.createStain({ x: 60, y: 60, s: 40, e: 10, tid: 'tileRoof' });
    store.add([tidStain], { broadcast: false });
    const rec = r._overlays.get('tileRoof');
    check(r._members.size === 0 && rec?.stains.size === 1,
      'tile: tid-пятно в оверлее тайла, не в чанках');
    r.flush();
    check(rec.sprite && rec.sprite.parent === mesh && rec.sprite.alpha === 1,
      'tile: оверлей выпечен, прикреплён к мешу, альфа тайла наследована');
    check(rec.maxId === tidStain.i && rec.needFull === false && rec.w === 400,
      'tile: геометрия выпечки из меша, maxId ведётся');
    // Fast path: tail append MUST re-upload the texture to the GPU
    // (regression: tail drew into canvas without updating the texture —
    // blood stayed invisible until a full rebake)
    const t2 = store.createStain({ x: 90, y: 90, s: 30, e: 10, tid: 'tileRoof' });
    store.add([t2], { broadcast: false });
    r.flush();
    check(rec.maxId === t2.i && !rec.needFull && (rec.tex._updated ?? 0) >= 1,
      `tile: быстрый путь — хвост дорисован и текстура перезалита (${rec.tex._updated ?? 0})`);
    // P0 regression: a smear (no satellites) left globalAlpha < 1, causing the
    // destination-in mask to dim ALL tile blood on every flush
    const t3 = store.createStain({ t: STAIN.SMEAR, x: 80, y: 80, s: 30, a: 0.4, e: 10, tid: 'tileRoof' });
    store.remove([t2.i], { broadcast: false });
    store.add([t3], { broadcast: false });
    r.flush();
    check(rec.ctx.globalAlpha === 1,
      `tile: после выпечки globalAlpha = 1 (утечка альфы в маску) (${rec.ctx.globalAlpha})`);
    check(rec.needFull === false, 'tile: быстрый путь после мазка — без полной перепечки');
    store.remove([tidStain.i, t2.i, t3.i], { broadcast: false });
    r.flush();
    check(!r._overlays.has('tileRoof'), 'tile: пустой оверлей снесён');
  } finally {
    canvas.tiles.placeables = [];
  }
}

// 14b. Native CTRL+Z for trails: movement records an op, undo matching original coords removes stains
{
  const { BloodEventHooks } = await import(`${root}/scripts/blood/events.mjs`);
  const st3 = new BloodStore(game.scenes.get('scene1'));
  const hooks3 = new BloodEventHooks(() => st3);
  const pool = st3.createStain({ x: 500, y: 500, s: 120, a: 0.8 });
  st3.add([pool], { broadcast: false });

  // Step through stain: footprints minted, op records origin (doc.x/y before move)
  const doc = { id: 'w1', x: 400, y: 500, width: 1, height: 1, elevation: 0 };
  hooks3._trail.footprints(doc, { x: 620, y: 500 });
  const minted = st3.stains.filter(s => s.t === STAIN.FOOTPRINT);
  check(minted.length > 0 && hooks3._trail._trailOps.get('w1')?.length === 1,
    `trail: ход запомнил оп (${minted.length} отпечатков)`);
  const op = hooks3._trail._trailOps.get('w1')[0];
  check(op.x === 400 && op.y === 500 && op.ids.length === minted.length,
    'trail: оп несёт исходную позицию и id отпечатков');

  // Undo of a DIFFERENT move (unrelated coordinates): nothing is removed
  hooks3._trail._onUpdateTokenUndo({ id: 'w1', scene: null }, { x: 0, y: 0 }, { isUndo: true });
  check(st3.stains.some(s => s.i === minted[0].i), 'trail: чужой откат мимо опа — пятна целы');
  // Not an undo (regular move): ignored as well
  hooks3._trail._onUpdateTokenUndo({ id: 'w1', scene: null }, { x: 400, y: 500 }, {});
  check(st3.stains.some(s => s.i === minted[0].i), 'trail: без isUndo хук молчит');
  // Native CTRL+Z of that move: changes carry the ORIGINAL coordinates
  hooks3._trail._onUpdateTokenUndo({ id: 'w1', scene: null }, { x: 400, y: 500 }, { isUndo: true });
  check(!st3.stains.some(s => op.ids.includes(s.i)), 'trail: CTRL+Z движения снял его отпечатки');
  check(!hooks3._trail._trailOps.has('w1'), 'trail: оп израсходован');
  // Moving across clean ground creates no op: stack is empty, undo is a no-op
  hooks3._trail.footprints({ id: 'w1', x: 2000, y: 2000, width: 1, height: 1, elevation: 0 }, { x: 2400, y: 2000 });
  hooks3._trail._onUpdateTokenUndo({ id: 'w1', scene: null }, { x: 2000, y: 2000 }, { isUndo: true });
  check(st3.count === 1 + minted.length - op.ids.length, 'trail: ход по чистому месту не ломает откат');
}

// 14c. Brush undo stack (undo.mjs): push/undo against the store
{
  const undoMod = await import(`${root}/scripts/blood/undo.mjs`);
  const st4 = new BloodStore(game.scenes.get('scene1'));
  undoMod.wireBloodUndo(() => ({ store: st4 }));
  const a = st4.createStain({ x: 10, y: 10, s: 50 });
  const b = st4.createStain({ x: 30, y: 10, s: 50 });
  st4.add([a, b], { broadcast: false });
  // Brush stroke: undo removes added stains
  undoMod.pushBloodOp('add', [a, b]);
  undoMod.undoLastBloodOp();
  check(st4.count === 0, 'brush-undo: CTRL+Z снял мазок');
  // Eraser stroke: undo restores the exact same records
  undoMod.pushBloodOp('remove', [a, b]);
  undoMod.undoLastBloodOp();
  check(st4.count === 2 && st4.stains.some(s => s.i === a.i) && st4.stains.some(s => s.i === b.i),
    'brush-undo: CTRL+Z вернул стёртое (те же id)');
  // Scene change resets the undo stack
  undoMod.pushBloodOp('add', [a]);
  undoMod.resetBloodUndo();
  undoMod.undoLastBloodOp();
  check(st4.count === 2, 'brush-undo: reset (смена сцены) опустошает стэк');
}
{
  const { BloodEventHooks } = await import(`${root}/scripts/blood/events.mjs`);

  // _maxS: giant stain raises cell-scan reach; removal + rebuild reset it
  const st1 = new BloodStore(game.scenes.get('scene1'));
  const big = st1.createStain({ x: 100, y: 100, s: 8192 });
  st1.add([big], { broadcast: false });
  check(st1._maxS === 8192, 'perf: _maxS вырос до гиганта');
  st1.remove([big.i], { broadcast: false });
  st1.reconcile({ v: 1, nextId: 50, stains: [{ i: 49, t: 0, x: 300, y: 300, s: 80, r: 0, a: 0.9, c: '#ff0000ff', seed: 3 }] });
  check(st1._maxS === 80, 'perf: _maxS пересчитан перестройкой — храповика нет');

  // Empty store: _footprints exits BEFORE stepping (avoids 24× surfaceAt + queryCircle)
  const st2 = new BloodStore(game.scenes.get('scene1'));
  const hooks2 = new BloodEventHooks(() => st2);
  hooks2._trail.footprints({ id: 'e1', x: 0, y: 0, width: 1, height: 1 }, { x: 500, y: 0 });
  check(!hooks2._trail._footSide.has('e1') && st2.count === 0, 'perf: чистая земля — ранний выход без шагов');

  // Atlas tiles: RGB key deduplicates colors that differ only in alpha (alpha is applied via globalAlpha)
  check(BloodAtlas.tinted('splat', 2, '#a51414d8', 0) === BloodAtlas.tinted('splat', 2, '#a51414ff', 0),
    'perf: плашка одна на rgb — альфа цвета не плодит кэш');

  // Overlay: canvas is sized to the stain bbox rather than the full mesh (blood in the corner of a huge tile)
  const r3 = new BloodRenderer({ scale: 0.5 });
  const st3 = new BloodStore(game.scenes.get('scene1'));
  st3.setRenderer(r3);
  const mesh3 = Object.assign(new FakeObservable(), {
    anchor: { x: 0.5, y: 0.5 }, width: 4000, height: 4000,
    texture: Object.assign(new FakeTexture(), { frame: new FakeRect(0, 0, 100, 100) })
  });
  const bigTileDoc = { id: 'tileBig', x: 2000, y: 2000, elevation: 0, width: 4000, height: 4000, alpha: 1, texture: { alphaThreshold: 0 } };
  canvas.tiles.placeables = [{ document: bigTileDoc, mesh: mesh3, center: { x: 2000, y: 2000 }, bounds: { contains: () => true } }];
  try {
    st3.add([st3.createStain({ x: 2050, y: 2050, s: 60, e: 0, tid: 'tileBig' })], { broadcast: false });
    r3.flush();
    const rec3 = r3._overlays.get('tileBig');
    check(rec3 && rec3.lw < 4000 && rec3.lh < 4000,
      `perf: оверлей печёт bbox пятен, а не весь меш (${rec3?.lw}×${rec3?.lh} из 4000)`);
    // Tail OUTSIDE bbox forces a full rebake with an expanded bbox without dropping stains
    const far = st3.createStain({ x: 2600, y: 2600, s: 60, e: 0, tid: 'tileBig' });
    st3.add([far], { broadcast: false });
    r3.flush();
    check(rec3.maxId === far.i && rec3.needFull === false && rec3.lw > 500,
      `perf: хвост за bbox расширил канвас полной перепечкой (${rec3.lw})`);
  } finally {
    canvas.tiles.placeables = [];
  }
}

// 16. Gates and mechanics: hidden/flying/corpses, skipping footprints on bleeders,
// puff freshness, wound depth, stationary drip, per-token toggle
{
  const { BloodEventHooks } = await import(`${root}/scripts/blood/events.mjs`);
  const P3 = await import(`${root}/scripts/blood/particles.mjs`);
  P3.stopAllBursts();

  const mkDoc = (id, over = {}) => ({
    id, x: 400, y: 500, width: 1, height: 1, elevation: 0, hidden: false,
    scene: { id: 'scene1' },
    actor: { system: { attributes: { hp: { value: 5, max: 100 } } } },
    ...over
  });
  const mkPlaceable = (doc) => ({ id: doc.id, document: doc, center: { x: doc.x + 50, y: doc.y + 50 }, actor: doc.actor });
  const store = new BloodStore(game.scenes.get('scene1'));
  const hooks = new BloodEventHooks(() => store);
  store.add([store.createStain({ x: 500, y: 500, s: 300, a: 0.9, c: '#a51414d8' })], { broadcast: false });

  // HIDDEN token: neither footprints nor trail (invisible creatures do not give themselves away)
  const before = store.count;
  const hiddenDoc = mkDoc('h1', { hidden: true });
  hiddenDoc.object = mkPlaceable(hiddenDoc);
  hooks._onPreUpdateToken(hiddenDoc, { x: 700, y: 500 });
  check(store.count === before, 'gates: скрытый токен не оставляет ни следа, ни мазков');

  // BLEEDING token: footprints are skipped (visual noise), bleeding trail is written instead
  const woundedDoc = mkDoc('w1');
  woundedDoc.object = mkPlaceable(woundedDoc);
  hooks._onPreUpdateToken(woundedDoc, { x: 700, y: 500 });
  const afterW = store.stains.slice(before);
  check(!afterW.some(s => s.t === STAIN.FOOTPRINT) && afterW.some(s => s.t === STAIN.SMEAR || s.t === STAIN.DROPLETS),
    'gates: кровоточащему — трейл вместо отпечатков');

  // WOUND DEPTH: a deep wound leaves denser/darker stains than a light wound
  const lightDoc = mkDoc('w2', { actor: { system: { attributes: { hp: { value: 45, max: 100 } } } } });
  lightDoc.object = mkPlaceable(lightDoc);
  const c1 = store.count;
  hooks._trail.bleedingTrail(lightDoc, { x: 1000, y: 500 });
  const lightTrail = store.stains.slice(c1);
  const deepBase = store.count;
  hooks._trail._lastTrail.delete('w1');
  hooks._trail.bleedingTrail(woundedDoc, { x: 1400, y: 500 });
  const deepTrail = store.stains.slice(deepBase);
  check(lightTrail.length >= 1 && deepTrail.length > lightTrail.length,
    `gates: глубокая рана гуще лёгкой (${deepTrail.length} vs ${lightTrail.length})`);
  check(deepTrail.every(s => s.a >= lightTrail[0].a - 0.31) && deepTrail[0].a > lightTrail[0].a,
    'gates: глубокая рана темнее/плотнее лёгкой');

  // CORPSE does not "step": dragging it only paints smears
  const deadDoc = mkDoc('d1', { actor: { system: { attributes: { hp: { value: 0, max: 100 } } } } });
  const c2 = store.count;
  hooks._trail.footprints(deadDoc, { x: 900, y: 500 });
  check(store.stains.slice(c2).every(s => s.t !== STAIN.FOOTPRINT), 'gates: труп не оставляет отпечатков');

  // FLYING token does not leave footprints on the surface below
  const flyDoc = mkDoc('f1', { elevation: 20 });
  const c3 = store.count;
  hooks._trail.footprints(flyDoc, { x: 700, y: 500 });
  check(store.stains.slice(c3).every(s => s.t !== STAIN.FOOTPRINT), 'gates: летящий не топчет пол под собой');

  // PUFF — only on FRESH footprints (worn-off soles with a <= 0.5 do not kick up dust)
  const rp = new BloodRenderer({ scale: 0.5 });
  rp.addStains([store.createStain({ t: STAIN.FOOTPRINT, x: 3000, y: 3000, s: 40, a: 0.4, seed: 71 })]);
  check(P3.debugStats().active === 0, 'gates: затухающий износ подошв паффа не даёт');
  rp.addStains([store.createStain({ t: STAIN.FOOTPRINT, x: 3100, y: 3100, s: 40, a: 0.6, seed: 72 })]);
  check(P3.debugStats().active > 0, 'gates: свежий отпечаток поднимает пафф');
  P3.stopAllBursts();

  // STATIONARY drip: deeply wounded STANDING token drips a stain underneath
  const standDoc = mkDoc('s1', { x: 800, y: 800 });
  const standTok = mkPlaceable(standDoc);
  canvas.tokens.placeables = [standTok];
  try {
    const c4 = store.count;
    hooks._stationaryDrip();
    check(store.count === c4, 'stationary: без истории позиции — только фиксация, без капли');
    hooks._lastPos.set('s1', { x: 800, y: 800, at: Date.now() - 30000 });
    hooks._stationaryDrip();
    const drips = store.stains.slice(c4);
    check(drips.length === 1 && (drips[0].t === STAIN.POOL || drips[0].t === STAIN.DROPLETS) && Number(drips[0].f) > 0,
      'stationary: стоячий раненый накапал под себя');
    // MOVING token does not drip: changing position resets the stationary timer
    hooks._lastPos.set('s1', { x: 900, y: 900, at: Date.now() - 30000 }); // position changed (token moved)
    const c5 = store.count;
    hooks._stationaryDrip();
    check(store.count === c5, 'stationary: сменил позу — снова ждать');
    // LIGHTLY wounded token does not drip
    const lightStand = mkDoc('s2', { x: 1200, y: 1200, actor: { system: { attributes: { hp: { value: 45, max: 100 } } } } });
    canvas.tokens.placeables = [mkPlaceable(lightStand)];
    hooks._lastPos.set('s2', { x: 1200, y: 1200, at: Date.now() - 30000 });
    const c6 = store.count;
    hooks._stationaryDrip();
    check(store.count === c6, 'stationary: «на пороге» не капает');
  } finally {
    canvas.tokens.placeables = [];
  }

  // PER-TOKEN toggle: bloodDisabled flag suppresses manual splat
  const noBloodDoc = mkDoc('n1');
  const noBloodTok = mkPlaceable(noBloodDoc);
  noBloodDoc.getFlag = (scope, key) => (key === 'bloodDisabled' ? true : undefined);
  const c7 = store.count;
  hooks.splat(noBloodTok, { impact: 0.5 });
  check(store.count === c7, 'gates: флаг bloodDisabled глушит всплеск');
  const plainTok = mkPlaceable(mkDoc('n2'));
  hooks._hitTimers.clear(); // delayed spawn must not leak into subsequent tests
  setTimeout(() => {
    hooks.splat(plainTok, { impact: 0.5 });
    hooks._hitTimers.clear();
  }, 0);
}

// 16b. Bleeding via STATUS EFFECT: full HP + "bleed" effect → trail and
// periodic drips; bloodBleedStatus toggle disables this source
{
  const { BloodEventHooks } = await import(`${root}/scripts/blood/events.mjs`);
  const store = new BloodStore(game.scenes.get('scene1'));
  const hooks = new BloodEventHooks(() => store);

  const mkBleeder = (id, name = 'Bleeding', statuses = ['bleed']) => {
    const doc = {
      id, x: 400, y: 500, width: 1, height: 1, elevation: 0, hidden: false,
      scene: { id: 'scene1' },
      // FULL HP: threshold bleeding is ruled out, only the status effect applies
      actor: {
        system: { attributes: { hp: { value: 100, max: 100 } } },
        effects: [{ name, disabled: false, statuses: new Set(statuses) }]
      }
    };
    doc.object = { id, document: doc, center: { x: doc.x + 50, y: doc.y + 50 }, actor: doc.actor };
    return doc;
  };

  // Trail at full HP: status marks the token as bleeding
  const b1 = mkBleeder('b1');
  hooks._onPreUpdateToken(b1, { x: 900, y: 500 });
  const trail = store.stains.filter(s => s.t === STAIN.SMEAR || s.t === STAIN.DROPLETS);
  check(trail.length >= 1, 'bleed: статус на полном HP красит трейл');

  // Footprints are SKIPPED for status bleeders (just like threshold bleeders):
  // place blood along the path — footprints would appear otherwise, yet only the trail is written
  store.add([store.createStain({ x: 650, y: 550, s: 300, a: 0.9, c: '#a51414d8' })], { broadcast: false });
  hooks._trail._lastTrail.clear();
  const beforeFp = store.count;
  hooks._onPreUpdateToken(b1, { x: 900, y: 500 });
  const sliceFp = store.stains.slice(beforeFp);
  check(sliceFp.every(s => s.t !== STAIN.FOOTPRINT),
    'bleed: статусному не нужны отпечатки — только трейл');
  check(sliceFp.some(s => s.t === STAIN.SMEAR || s.t === STAIN.DROPLETS),
    'bleed: трейл пишется поверх пятна');

  // Drip: stationary >= 3s → drips; bloodBleedInterval (6s) enforces cooldown
  canvas.tokens.placeables = [b1.object];
  try {
    hooks._lastPos.set('b1', { x: 400, y: 500, at: Date.now() - 5000 });
    const c1 = store.count;
    hooks._stationaryDrip();
    check(store.count === c1 + 1, 'bleed: стоячий статусный закапал (интервал 6с истёк)');
    const c2 = store.count;
    hooks._stationaryDrip(); // immediate second call — cooldown has not elapsed yet
    check(store.count === c2, 'bleed: капля не чаще интервала');
    hooks._lastPos.set('b1', { x: 400, y: 500, at: Date.now() - 10000 });
    hooks._lastDrip.set('b1', Date.now() - 7000);
    hooks._stationaryDrip();
    check(store.count === c2 + 1, 'bleed: следующий интервал — новая капля');
  } finally {
    canvas.tokens.placeables = [];
  }

  // Status toggle: trail stops appearing (HP threshold is not crossed)
  settingsStore.set('bloodBleedStatus', false);
  const b2 = mkBleeder('b2');
  hooks._onPreUpdateToken(b2, { x: 900, y: 500 });
  const c3 = store.count;
  hooks._trail.bleedingTrail(b2, { x: 1400, y: 500 });
  check(store.count === c3, 'bleed: bloodBleedStatus=false глушит статусный источник');
  settingsStore.set('bloodBleedStatus', true);
}

// 17. Snow (`showstopper-plus`): first verify pure Free without the snow adapter,
//     then load `plus/scripts/blood/snow.mjs` and test the full snow engine
{
  const { hasSnowAdapter } = await import(`${root}/scripts/blood/snow-bridge.mjs`);
  const { BloodBrush: FreeBrush } = await import(`${root}/scripts/blood/brush.mjs`);
  check(hasSnowAdapter() === false, 'free-standalone: до загрузки showstopper-plus адаптер снега отсутствует');
  const fb = new FreeBrush(() => null, () => null);
  fb._setParams({ material: 2 });
  check(fb._params().material === 0, 'free-standalone: без showstopper-plus кисть принудительно работает в режиме крови (material=0)');
}

if (hasPlus) {
  const { hasSnowAdapter } = await import(`${root}/scripts/blood/snow-bridge.mjs`);
  const { SnowAccumulator, SNOW_BEHAVIOR_TYPE } = await import(`${root}/plus/scripts/blood/snow.mjs`);
  check(hasSnowAdapter() === true, 'plus-snow: после загрузки plus/scripts/blood/snow.mjs адаптер снега активен');
  const store = new BloodStore(game.scenes.get('scene1'));
  const flags = {};
  const region = (mode, test) => ({
    behaviors: [{ type: SNOW_BEHAVIOR_TYPE, disabled: false, system: { mode } }],
    polygonTree: { testPoint: test }
  });
  const savedScene = canvas.scene;
  canvas.scene = {
    id: 'scene1', weather: 'snow', width: 1000, height: 1000,
    regions: [region('none', () => true)], // entire map covered by a "no snow" region
    getFlag: (m, k) => flags[k],
    setFlag: async (m, k, v) => { flags[k] = v; }
  };
  const snow = new SnowAccumulator(() => store);
  try {
    // First tick only records the baseline timestamp (elapsed 0); no snow falls
    game.time.worldTime = 36000;
    snow._onWorldTime(36000);
    snow._drain();
    check(store.count === 0, 'snow: первый тик ставит базу, без снега');

    // One hour of snowfall: q accumulates (normal: 1000 droplets / 24h → ~41), but the
    // whole map is a "no snow" region: quota is consumed and no stains are added
    snow._onWorldTime(36000 + 3600);
    snow._drain();
    check(store.count === 0 && snow._state.q === 0,
      'snow: регион «без снега» поглощает осадки (квота израсходована)');

    // Clear regions: one hour of snowfall scatters small snow DROPLETS (m=2)
    canvas.scene.regions = [];
    snow._regionsCache = null;
    snow._onWorldTime(36000 + 7200);
    snow._drain();
    const patches = store.stains.filter(s => s.m === 2);
    check(patches.length >= 40 && patches.length <= 44,
      `snow: час снегопада насыпал пачку мелких снежных точек (${patches.length})`);
    check(patches.every(p => p.t === STAIN.DROPLETS && p.c === '#e8ecf2e0' && p.a >= 0.3 && p.m === 2),
      'snow: пятно — снежные капли (DROPLETS) со случайным офсетом в пределах клетки и подборной альфой');

    // Blizzard: rate ×1.8 (1000/24 * 1.8 = 75/h); trampled region produces fainter snow
    canvas.scene.regions = [region('trampled', () => true)];
    snow._regionsCache = null;
    canvas.scene.weather = 'blizzard';
    snow._onWorldTime(36000 + 10800);
    check(snow._state.q >= 74, `snow: метель ускоряет наметание (q=${snow._state.q})`);
    snow._drain();
    const trampled = store.stains.filter(s => s.m === 2 && !patches.includes(s));
    check(trampled.length >= 1 && trampled.every(p => p.a < 0.55),
      'snow: «протоптано» — снег бледнее обычного');

    // Density cap: 1000 droplets (2..8 droplet stamps across each of the 100 grid cells)
    canvas.scene.regions = [];
    snow._regionsCache = null;
    settingsStore.set('bloodSnowRate', 'fast'); // 1000/12 per hour (×1.8 in blizzard)
    snow._onWorldTime(36000 + 10800 + 12 * 3600);
    for (let k = 0; k < 5; k++) snow._drain();
    let total = store.stains.filter(s => s.m === 2).length;
    check(total === 1000, `snow: кап плотности 1000 достигнут ровно (${total})`);
    const allSnowAtCap = store.stains.filter(s => s.m === 2);
    const q1 = allSnowAtCap.some(s => s.x < 500 && s.y < 500);
    const q2 = allSnowAtCap.some(s => s.x >= 500 && s.y < 500);
    const q3 = allSnowAtCap.some(s => s.x < 500 && s.y >= 500);
    const q4 = allSnowAtCap.some(s => s.x >= 500 && s.y >= 500);
    check(q1 && q2 && q3 && q4,
      'snow: капли снега распределены по всей карте (покрыты все 4 квадранта сцены)');
    const maxIdBeforeCapDrain = Math.max(...store.stains.map(s => s.i));
    snow._onWorldTime(36000 + 10800 + 13 * 3600);
    snow._drain();
    total = store.stains.filter(s => s.m === 2).length;
    const maxIdAfterCapDrain = Math.max(...store.stains.map(s => s.i));
    check(total > 1000 && snow._state.q === 0 && maxIdAfterCapDrain > maxIdBeforeCapDrain,
      `snow: полный кап не замораживает снегопад и не удаляет старый снег (total=${total})`);

    // Clearing: a clearing region sweeps snow patches away (leaving footprints intact)
    const foot = store.createStain({ t: STAIN.FOOTPRINT, x: 500, y: 500, s: 40, a: 0.6, m: 2, seed: 777 });
    store.add([foot], { broadcast: false });
    canvas.scene.regions = [region('clearing', (p) => p.x >= 0)];
    snow._regionsCache = null;
    snow._drain();
    const snowLeft = store.stains.filter(s => s.m === 2 && s.t !== STAIN.FOOTPRINT);
    check(snowLeft.length === 0, 'snow: «уборка» смела все снежные пятна региона');
    check(store.stains.some(s => s.t === STAIN.FOOTPRINT),
      'snow: отпечатки уборка не трогает');

    // Initial calendar jump with explicit dt on a fresh scene is NOT lost
    canvas.scene.regions = [];
    snow._regionsCache = null;
    snow._state = null;
    canvas.scene.weather = 'light-snow'; // extended snow weather recognition
    settingsStore.set('bloodSnowRate', 'normal');
    game.time.worldTime = 100000;
    snow._onWorldTime(100000, 3600); // +1 hour on the very first tick
    check(snow._state.q >= 2, `snow: первый тик с dt=3600 начислил снег без потери (q=${snow._state.q})`);
    snow._drain();

    // Calendar thaw and rain (bloodSnowThaw): snow melts 4× faster in rain
    const beforeThaw = store.stains.filter(s => s.m === 2).length;
    check(beforeThaw >= 2, `snow-thaw: перед оттепелью лежит снег (${beforeThaw})`);
    canvas.scene.weather = 'rain';
    snow._onWorldTime(100000 + 4 * 3600, 4 * 3600); // 4 hours of rain
    check((snow._state.thawQ ?? 0) > 0, `snow-thaw: дождь начислил очередь таяния (thawQ=${snow._state.thawQ})`);
    snow._drain();
    const afterRain = store.stains.filter(s => s.m === 2).length;
    check(afterRain === 0, `snow-thaw: ливень растопил весь снег (осталось ${afterRain})`);

    // Wall snowdrifts during a blizzard: patches near walls are larger and denser
    const savedWalls = canvas.walls;
    canvas.walls = { placeables: [{ document: { id: 'w-drift', c: [500, 100, 500, 900], door: 0, ds: 0 } }] };
    canvas.scene.weather = 'blizzard';
    snow._onWorldTime(100000 + 10 * 3600, 6 * 3600);
    snow._drain();
    const blizzardStains = store.stains.filter(s => s.m === 2 && s.t === STAIN.DROPLETS);
    const nearWallDrifts = blizzardStains.filter(s => Math.abs(s.x - 500) <= 95);
    check(nearWallDrifts.length >= 1 && nearWallDrifts.some(s => s.s > 90 && s.a >= 0.6),
      `snow-drift: метель наметает крупные сугробы у стен (у стены: ${nearWallDrifts.length})`);
    canvas.walls = savedWalls;

    // Calendaria integration: scene.weather is empty (''), weather lives in CALENDARIA.managers.WeatherManager
    store.clear({ broadcast: false });
    canvas.scene.weather = '';
    snow._state = null;
    snow._firstSeeded = false;
    let calWeather = {
      id: 'snow',
      label: 'Snow',
      precipitation: { type: 'snow', intensity: 0.5 },
      wind: { speed: 1 },
      hudEffect: 'snow',
      fxPreset: 'snow'
    };
    globalThis.CALENDARIA = {
      managers: { WeatherManager: { getCurrentWeather: () => calWeather } },
      api: { getCurrentWeather: () => calWeather }
    };
    try {
      // 1) Small step in Calendaria (+1 minute = 60 s) on an empty scene seeds initial snow specks
      game.time.worldTime = 200000;
      snow._onWorldTime(200000, 60);
      snow._drain();
      check(store.stains.filter(s => s.m === 2).length >= 1,
        'snow-calendaria: малый шаг (+1 мин) при снеге в Calendaria сразу сеет первые мелкие капли снега');

      // 2) Fast-forward +2 hours in a Calendaria blizzard (intensity 0.9, wind 5)
      calWeather = {
        id: 'blizzard',
        label: 'Blizzard',
        precipitation: { type: 'snow', intensity: 0.9 },
        wind: { speed: 5 },
        hudEffect: 'snow-heavy',
        fxPreset: 'blizzard'
      };
      snow._onWorldTime(200000 + 2 * 3600, 2 * 3600);
      snow._drain();
      check(store.stains.filter(s => s.m === 2).length >= 10 && snow.stats().blizzard === true,
        `snow-calendaria: метель в Calendaria распознана и намела снег (${store.stains.filter(s => s.m === 2).length})`);

      // 3) Async weather transition on +1 day advance: updateWorldTime fires while weather is still clear,
      //    then calendaria.weatherChange switches to snow afterward
      store.clear({ broadcast: false });
      snow._state = null;
      snow._lastKnownWeather = null;
      snow._lastSeedAt = 0;
      calWeather = { id: 'clear', precipitation: { type: null, intensity: 0 }, wind: { speed: 0 } };
      snow._onWorldTime(300000, 86400); // full-day jump while weather is still clear
      check(snow._state.q === 0, 'snow-calendaria: до прихода хука погоды очередь пуста');
      calWeather = { id: 'snow', precipitation: { type: 'snow', intensity: 0.6 }, wind: { speed: 2 } };
      snow._onExternalWeatherChange(); // calendaria.weatherChange hook arrives next
      snow._drain();
      check(store.stains.filter(s => s.m === 2).length > 5,
        `snow-calendaria: асинхронный calendaria.weatherChange начислил снег за скачок суток (${store.stains.filter(s => s.m === 2).length})`);

      // 4) Synchronous period change in Calendaria BEFORE our updateWorldTime handler:
      //    it was snowing, the user advanced time across a period boundary (Calendaria synchronously
      //    switched weather to clear) — the elapsed interval still accumulates snow rather than thawing!
      store.clear({ broadcast: false });
      snow._state = { t: 400000, frac: 0, q: 0, thawFrac: 0, thawQ: 0 };
      calWeather = { id: 'snow', precipitation: { type: 'snow', intensity: 0.6 }, wind: { speed: 2 } };
      snow._onExternalWeatherChange(); // recorded active snowfall
      calWeather = { id: 'clear', precipitation: { type: null, intensity: 0 }, wind: { speed: 0 } }; // Calendaria switched period synchronously
      snow._onWorldTime(400000 + 4 * 3600, 4 * 3600);
      snow._drain();
      check(store.stains.filter(s => s.m === 2).length >= 5,
        `snow-calendaria: переход из снежного периода в ясный начисляет снег за прошедшие часы (${store.stains.filter(s => s.m === 2).length})`);

      // 5) Under normal clear weather in Calendaria, existing snow does NOT vanish on time advance,
      //    and if FXMaster snow particles (particleEffects) are active on the scene, advancing time adds new snow!
      const countBeforeClearAdvance = store.stains.filter(s => s.m === 2).length;
      snow._onWorldTime(400000 + 10 * 3600, 6 * 3600);
      snow._drain();
      check(store.stains.filter(s => s.m === 2).length === countBeforeClearAdvance,
        'snow-calendaria: обычная ясная погода (clear) НЕ удаляет существующий снег на карте');

      canvas.scene.flags = { fxmaster: { particleEffects: { core_snow: { type: 'snow', enabled: true } } } };
      snow._onWorldTime(400000 + 12 * 3600, 2 * 3600);
      snow._drain();
      check(store.stains.filter(s => s.m === 2).length > countBeforeClearAdvance,
        `snow-fxmaster: активные частицы снега FXMaster (particleEffects) насыпают новый снег даже при clear в Calendaria (${store.stains.filter(s => s.m === 2).length})`);
      delete canvas.scene.flags;
    } finally {
      delete globalThis.CALENDARIA;
    }
  } finally {
    snow.dispose();
    canvas.scene = savedScene;
    settingsStore.set('bloodSnowRate', 'normal');
  }
}

// 17b. Snow interactions: doors (all 5 animation types), fire/thunder/cold, prone fall,
//      drift trampling, drag furrow, crimson snow, and 3 snow depth levels
if (hasPlus) {
  const {
    meltSnowAt, blastSnowAt, freezeSnowAt, sweepDoorSnow, SNOW_COLOR, SNOW_LEVEL, snowLevelAt
  } = await import(`${root}/plus/scripts/blood/snow.mjs`);
  const { BloodEventHooks } = await import(`${root}/scripts/blood/events.mjs`);
  const store = new BloodStore(game.scenes.get('scene1'));
  const hooks = new BloodEventHooks(() => store);

  // 0) 3 snow levels in a cell as droplets accumulate (1: light dusting, 2: medium cover, 3: volumetric drift)
  {
    store.clear({ broadcast: false });
    // Level 1 (light dusting — 3 droplets in cell): leaves boot prints (FOOTPRINT) without a body trench (SMEAR)
    for (let i = 0; i < 3; i++) {
      store.add([store.createStain({
        t: STAIN.DROPLETS, x: 580 + i * 10, y: 500, s: 55, a: 0.85, c: SNOW_COLOR, m: 2, lv: SNOW_LEVEL.LIGHT
      })], { broadcast: false });
    }
    check(snowLevelAt(store, 600, 500, 0) === SNOW_LEVEL.LIGHT,
      'snow-level-1: 3 капли в клетке = уровень 1 (Мелкий снег)');
    hooks._trail.footprints({ id: 'lv1-walker', x: 500, y: 450, width: 1, height: 1, elevation: 0 }, { x: 700, y: 450 });
    check(store.stains.some(s => s.t === STAIN.FOOTPRINT && s.m === 2) && store.stains.filter(s => s.t === STAIN.SMEAR).length === 0,
      'snow-level-1: по пороше (уровень 1) остаются следы ног (FOOTPRINT) без траншеи телом');

    // Level 2 (medium snow — 8 droplets in cell): covers most of the cell, leaves footprints
    for (let i = 0; i < 5; i++) {
      store.add([store.createStain({
        t: STAIN.DROPLETS, x: 575 + i * 12, y: 490 + (i % 2) * 20, s: 58, a: 0.85, c: SNOW_COLOR, m: 2, lv: SNOW_LEVEL.MEDIUM
      })], { broadcast: false });
    }
    check(snowLevelAt(store, 600, 500, 0) === SNOW_LEVEL.MEDIUM,
      'snow-level-2: 8 капель в клетке = уровень 2 (Небольшой снег)');
    hooks._trail.footprints({ id: 'lv2-walker', x: 500, y: 450, width: 1, height: 1, elevation: 0 }, { x: 700, y: 450 });
    check(store.stains.some(s => s.t === STAIN.SMEAR && s.m === 2),
      'snow-level-2: начиная со 2-го уровня высоты (lv=2) остаются физические продавливания (SMEAR)');

    // Even with heavy regular snowfall in a cell (16 lv=2 droplets without any lv=3 drift),
    // it remains level 2 (medium snow) and leaves physical depressions (SMEAR)
    for (let i = 0; i < 8; i++) {
      store.add([store.createStain({
        t: STAIN.DROPLETS, x: 565 + i * 10, y: 505, s: 58, a: 0.85, c: SNOW_COLOR, m: 2, lv: SNOW_LEVEL.MEDIUM
      })], { broadcast: false });
    }
    check(snowLevelAt(store, 600, 500, 0) === SNOW_LEVEL.MEDIUM,
      'snow-level-2: плотный обычный снегопад (16 капель lv=2) не считается сугробом');
    hooks._trail.footprints({ id: 'lv2-dense-walker', x: 500, y: 450, width: 1, height: 1, elevation: 0 }, { x: 700, y: 450 });
    check(store.stains.filter(s => s.t === STAIN.SMEAR).length >= 2,
      'snow-level-2: по снегу 2-го уровня остаются физические продавливания (SMEAR)');

    // Level 3 (waist-deep drift — 14+ lv=3 droplets in cell): volumetric rendering + wide body trench (not footprints!)
    store.clear({ broadcast: false });
    hooks._trail.forget('lv3-walker');
    for (let i = 0; i < 14; i++) {
      store.add([store.createStain({
        t: STAIN.DROPLETS,
        x: 560 + (i % 5) * 20,
        y: 465 + Math.floor(i / 5) * 25,
        s: 62,
        a: 0.88,
        c: SNOW_COLOR,
        m: 2,
        lv: SNOW_LEVEL.DRIFT
      })], { broadcast: false });
    }
    check(snowLevelAt(store, 600, 500, 0) === SNOW_LEVEL.DRIFT,
      'snow-level-3: 14 капель в клетке = уровень 3 (Сугроб)');
    const rDrift = new BloodRenderer({ scale: 0.5 });
    rDrift.addStains([store.stains[0]], { defer: false });
    rDrift.flush();
    const driftDraws = rDrift.chunks.get('0|0,0')?.canvas._log.length ?? 0;
    check(driftDraws === 4, `snow-level-3: сугроб (lv=3) рисуется объёмно в 4 слоя (тень + склон + плато + гребень, draws=${driftDraws})`);

    hooks._trail.footprints({ id: 'lv3-walker', x: 500, y: 450, width: 1, height: 1, elevation: 0 }, { x: 700, y: 450 });
    const bodyTrailStains = store.stains.filter(s => s.m === 2 && s.t === STAIN.SMEAR);
    const trenchOnly = bodyTrailStains.filter(s => s.lv !== SNOW_LEVEL.DRIFT);
    const footStainsInDrift = store.stains.filter(s => s.t === STAIN.FOOTPRINT);
    check(bodyTrailStains.length >= 2 && footStainsInDrift.length === 0 && trenchOnly.length === bodyTrailStains.length && trenchOnly.every(s => s.s >= 125),
      `snow-level-3: в глубоком сугробе остаётся широкий полноценный трейл от тела персонажа без создания новых сугробов вокруг (SMEAR=${bodyTrailStains.length}, s>=${trenchOnly[0]?.s})`);
    // Walking over the same trampled trench again does NOT stack duplicate stamps on top
    const beforeRepeat = store.stains.filter(s => s.m === 2 && s.t === STAIN.SMEAR).length;
    hooks._trail.footprints({ id: 'lv3-walker', x: 500, y: 450, width: 1, height: 1, elevation: 0 }, { x: 700, y: 450 });
    const afterRepeat = store.stains.filter(s => s.m === 2 && s.t === STAIN.SMEAR).length;
    check(afterRepeat === beforeRepeat,
      `snow-no-stack: повторный проход по протоптанному сугробу не наслаивает дубликаты траншеи (${beforeRepeat} -> ${afterRepeat})`);

    // Stepping out of snow onto bare ground does NOT track snowy footprints onto the dry floor
    store.clear({ broadcast: false });
    hooks._trail.forget('snow-exit-walker');
    for (let i = 0; i < 8; i++) {
      store.add([store.createStain({
        t: STAIN.DROPLETS, x: 520 + (i % 4) * 15, y: 485 + Math.floor(i / 4) * 20, s: 55, a: 0.85, c: SNOW_COLOR, m: 2, lv: SNOW_LEVEL.MEDIUM
      })], { broadcast: false });
    }
    hooks._trail.footprints({ id: 'snow-exit-walker', x: 500, y: 450, width: 1, height: 1, elevation: 0 }, { x: 900, y: 450 });
    const printsFarFromSnow = store.stains.filter(s => s.t === STAIN.FOOTPRINT && s.x > 640);
    check(printsFarFromSnow.length === 0,
      `snow-pixel-perfect: снежные следы не появляются там, где снега не было (вне пятна снега: ${printsFarFromSnow.length})`);
    store.clear({ broadcast: false });

    // Smart synchronization of snow trampling with token movement:
    //  - both short steps (2 cells) and long moves (6 cells) apply progressive delay d > 0 along the path;
    //  - teleportation (teleport: true / animate: false / movement.method === 'teleport') skips trampling completely
    store.add([
      store.createStain({ t: STAIN.SPLAT, x: 550, y: 550, s: 150, a: 0.72, c: SNOW_COLOR, m: 2, lv: 3 }),
      store.createStain({ t: STAIN.SPLAT, x: 650, y: 550, s: 150, a: 0.72, c: SNOW_COLOR, m: 2, lv: 3 }),
      store.createStain({ t: STAIN.SPLAT, x: 750, y: 550, s: 150, a: 0.72, c: SNOW_COLOR, m: 2, lv: 3 })
    ], { broadcast: false });
    hooks._trail.footprints(
      { id: 'smart-near', x: 500, y: 500, width: 1, height: 1, elevation: 0, actor: { system: { attributes: { hp: { value: 50, max: 50 } } } } },
      { x: 700, y: 500 }
    );
    const nearTrenches = store.stains.filter(s => s.m === 2 && s.t === STAIN.SMEAR && s.c !== SNOW_COLOR);
    check(nearTrenches.length >= 2 && nearTrenches.every(s => Number(s.d) > 0) && nearTrenches[nearTrenches.length - 1].d > nearTrenches[0].d,
      `snow-smart-move: при обычном шаге (2 клетки) протаптывание идёт прогрессивно вслед за токеном (d=${nearTrenches.map(s => s.d).join('→')} мс)`);
    store.clear({ broadcast: false });

    for (let gx = 550; gx <= 1150; gx += 100) {
      store.add([store.createStain({ t: STAIN.SPLAT, x: gx, y: 550, s: 150, a: 0.72, c: SNOW_COLOR, m: 2, lv: 3 })], { broadcast: false });
    }
    hooks._trail.footprints(
      { id: 'smart-far', x: 500, y: 500, width: 1, height: 1, elevation: 0, actor: { system: { attributes: { hp: { value: 50, max: 50 } } } } },
      { x: 1150, y: 500 }
    );
    const farTrenches = store.stains.filter(s => s.m === 2 && s.t === STAIN.SMEAR && s.c !== SNOW_COLOR);
    check(farTrenches.length >= 4 && farTrenches.every(s => Number(s.d) > 0) && farTrenches[farTrenches.length - 1].d > farTrenches[0].d,
      `snow-smart-move: при далёком перемещении (6.5 клеток) протаптывание также идёт прогрессивно вслед за токеном (штампов: ${farTrenches.length}, d=${farTrenches[0]?.d}..${farTrenches[farTrenches.length - 1]?.d} мс)`);
    store.clear({ broadcast: false });

    const tpDrift = store.createStain({ t: STAIN.SPLAT, x: 650, y: 550, s: 150, a: 0.72, c: SNOW_COLOR, m: 2, lv: 3 });
    store.add([tpDrift], { broadcast: false });
    hooks._trail.footprints(
      { id: 'smart-tp', x: 500, y: 500, width: 1, height: 1, elevation: 0, actor: { system: { attributes: { hp: { value: 50, max: 50 } } } } },
      { x: 800, y: 500 },
      { teleport: true }
    );
    hooks._trail.footprints(
      { id: 'smart-tp2', x: 500, y: 500, width: 1, height: 1, elevation: 0, actor: { system: { attributes: { hp: { value: 50, max: 50 } } } } },
      { x: 800, y: 500 },
      { animate: false }
    );
    const tpTrenches = store.stains.filter(s => s.m === 2 && s.t === STAIN.SMEAR && s.c !== SNOW_COLOR);
    const tpDriftAfter = store.stains.find(s => s.i === tpDrift.i);
    check(tpTrenches.length === 0 && tpDriftAfter && tpDriftAfter.a === 0.72 && tpDriftAfter.s === 150,
      'snow-teleport: при телепорте токена протаптывание и следы полностью отсутствуют');
    store.clear({ broadcast: false });
  }

  // 1) Melting from fire/radiant/acid + spell template
  store.add([
    store.createStain({ t: STAIN.SPLAT, x: 400, y: 400, s: 120, a: 0.75, c: SNOW_COLOR, m: 2 }),
    store.createStain({ t: STAIN.SPLAT, x: 420, y: 410, s: 90, a: 0.45, c: SNOW_COLOR, m: 2 })
  ], { broadcast: false });
  const melted = meltSnowAt(store, 400, 400, 140, 1.2);
  check(melted === 2 && store.stains.filter(s => s.m === 2).length === 0,
    `snow-melt: огонь в эпицентре растопил сугробы (${melted})`);

  // dnd5e 4.x+ AoE region (Fireball): waits for a damage roll on placement, then melts snow strictly inside the radius
  store.add([
    store.createStain({ t: STAIN.SPLAT, x: 600, y: 600, s: 110, a: 0.7, c: SNOW_COLOR, m: 2 }),
    store.createStain({ t: STAIN.SPLAT, x: 980, y: 980, s: 110, a: 0.7, c: SNOW_COLOR, m: 2 })
  ], { broadcast: false });
  hooks._onCreateRegion({
    shapes: [{ type: 'circle', x: 600, y: 600, radius: 150 }],
    flags: { showstopper: { damageType: 'fire' } }
  });
  check(store.stains.filter(s => s.m === 2).length === 2,
    'snow-melt: до броска урона размещение AoE-региона снег не стирает');
  hooks._onRollDamage([{ options: { type: 'fire' } }]);
  const afterRegion = store.stains.filter(s => s.m === 2);
  check(afterRegion.length === 1 && afterRegion.every(s => s.x > 900),
    `snow-melt: после броска урона огненный AoE-регион растопил снег в радиусе, вне круга не тронул (${afterRegion.length})`);
  // Region without spell flags (trigger zone / manual markup) leaves snow untouched even after a damage roll
  hooks._onCreateRegion({ shapes: [{ type: 'circle', x: 980, y: 980, radius: 150 }] });
  hooks._onRollDamage([{ options: { type: 'fire' } }]);
  check(store.stains.some(s => s.m === 2),
    'snow-melt: регион без заклинательных флагов снег не трогает');
  // Real dnd5e 6.x path: flags.core.MeasuredTemplate + itemUuid (item name resolution) + damage roll
  const prevFromUuid = globalThis.fromUuidSync;
  globalThis.fromUuidSync = (uuid) => (uuid === 'Item.fireball' ? { name: 'Fireball' } : null);
  hooks._onCreateRegion({
    shapes: [{ type: 'circle', x: 980, y: 980, radius: 150 }],
    flags: { core: { MeasuredTemplate: true }, 'midi-qol': { itemUuid: 'Item.fireball' } }
  });
  hooks._onRollDamage([{ options: { type: 'fire' } }], { subject: { item: { uuid: 'Item.fireball', name: 'Fireball' } } });
  check(store.stains.filter(s => s.m === 2).length === 0,
    'snow-melt: регион фаербола dnd5e 6.x (MeasuredTemplate-флаг + itemUuid) растопил снег после броска урона');
  globalThis.fromUuidSync = prevFromUuid;
  // Elongated wall of fire (rect) melts a strip after the damage roll via a chain of circles along the major axis
  store.clear({ broadcast: false });
  store.add([
    store.createStain({ t: STAIN.SPLAT, x: 300, y: 300, s: 100, a: 0.8, c: SNOW_COLOR, m: 2 }),
    store.createStain({ t: STAIN.SPLAT, x: 700, y: 300, s: 100, a: 0.8, c: SNOW_COLOR, m: 2 })
  ], { broadcast: false });
  hooks._onCreateRegion({
    shapes: [{ type: 'rectangle', x: 100, y: 275, width: 1000, height: 50 }],
    flags: { showstopper: { damageType: 'fire' } }
  });
  hooks._onRollDamage([{ options: { type: 'fire' } }]);
  const afterWall = store.stains.filter(s => s.m === 2);
  check(afterWall.length === 2 && afterWall.every(s => s.a < 0.8 && s.s < 100),
    `snow-melt: стена огня (rect) опаляет полосу цепочкой кругов — снег проседает (a=${afterWall.map(s => s.a).join('/')})`);

  // 2) Shockwave (thunder/bludgeoning) and prone fall + cold frost
  store.add([store.createStain({ t: STAIN.SPLAT, x: 800, y: 800, s: 130, a: 0.8, c: SNOW_COLOR, m: 2 })], { broadcast: false });
  const blasted = blastSnowAt(store, 800, 800, 120, 1.0, 0, 0, { proneImprint: true });
  const afterBlast = store.stains.filter(s => s.m === 2);
  check(blasted === 1 && afterBlast.some(s => s.t === STAIN.SMEAR) && afterBlast.some(s => s.t === STAIN.SPLASH),
    'snow-blast: ударная волна/падение оставляет вмятину SMEAR и разбрасывает SPLASH');

  const frost = freezeSnowAt(store, 300, 300, 100, 0);
  check(frost && frost.m === 2 && store.stains.some(s => s.i === frost.i),
    'snow-freeze: урон холодом намораживает инеевое пятно');

  // Falling prone via ActiveEffect
  store.clear({ broadcast: false });
  store.add([store.createStain({ t: STAIN.SPLAT, x: 550, y: 550, s: 130, a: 0.75, c: SNOW_COLOR, m: 2 })], { broadcast: false });
  const proneActor = { id: 'act-prone', uuid: 'Actor.prone', system: { attributes: { hp: { value: 20, max: 40 } } } };
  const proneTok = {
    id: 'tok-prone', center: { x: 550, y: 550 }, actor: proneActor,
    document: { id: 'tok-prone', x: 500, y: 500, width: 1, height: 1, elevation: 0, actor: proneActor, scene: canvas.scene }
  };
  proneActor.getActiveTokens = () => [proneTok];
  hooks._onCreateActiveEffect({ name: 'Prone', statuses: new Set(['prone']), parent: proneActor });
  check(store.stains.some(s => s.m === 2 && s.t === STAIN.SMEAR),
    'snow-prone: получение статуса prone в снегу отпечатывает вмятину и разбрасывает снег');

  // 4) Trampling snowdrifts while walking (dynamic footpaths)
  store.clear({ broadcast: false });
  const drift = store.createStain({ t: STAIN.SPLAT, x: 600, y: 500, s: 180, a: 0.6, c: SNOW_COLOR, m: 2 });
  store.add([drift], { broadcast: false });
  const walkDoc = { id: 'walker', x: 500, y: 450, width: 1, height: 1, elevation: 0, actor: { system: { attributes: { hp: { value: 50, max: 50 } } } } };
  hooks._trail.footprints(walkDoc, { x: 700, y: 450 });
  const driftAfter1 = store.stains.find(s => s.i === drift.i);
  check(driftAfter1 && driftAfter1.a < 0.6 && driftAfter1.s < 180,
    `snow-trample: проход по сугробу уменьшил его альфу (${driftAfter1?.a}) и размер (${driftAfter1?.s})`);
  // Repeated passes trample the drift all the way down to bare ground
  for (let k = 0; k < 5; k++) {
    hooks._trail.footprints({ ...walkDoc, x: 500 }, { x: 700, y: 450 });
  }
  check(!store.stains.some(s => s.i === drift.i),
    'snow-trample: многократный проход вытоптал сугроб до чистой земли');

  // 5) Drag furrow (prone / corpse dragged through snow)
  store.clear({ broadcast: false });
  store.add([store.createStain({ t: STAIN.SPLAT, x: 600, y: 500, s: 220, a: 0.75, c: SNOW_COLOR, m: 2 })], { broadcast: false });
  const dragDoc = {
    id: 'dragged', x: 500, y: 450, width: 1, height: 1, elevation: 0,
    actor: { statuses: new Set(['prone']), system: { attributes: { hp: { value: 30, max: 50 } } } }
  };
  hooks._trail.footprints(dragDoc, { x: 750, y: 450 });
  const furrows = store.stains.filter(s => s.m === 2 && s.t === STAIN.SMEAR);
  const footPrintsOnDrag = store.stains.filter(s => s.t === STAIN.FOOTPRINT);
  check(furrows.length >= 1 && footPrintsOnDrag.length === 0,
    `snow-furrow: ползущий/волочимый оставляет широкую борозду SMEAR (${furrows.length}) без отпечатков подошв`);

  // 6) Blood soaking into snow ("Crimson snow")
  store.clear({ broadcast: false });
  const snowPatch = store.createStain({ t: STAIN.SPLAT, x: 600, y: 500, s: 220, a: 0.8, c: SNOW_COLOR, m: 2 });
  store.add([snowPatch], { broadcast: false });
  const bleedActor = { id: 'ba1', system: { attributes: { hp: { value: 10, max: 100 } } } };
  const bleedDoc = {
    id: 'bt1', x: 500, y: 450, width: 1, height: 1, elevation: 0, actor: bleedActor
  };
  bleedDoc.object = { id: 'bt1', center: { x: 550, y: 500 }, document: bleedDoc, actor: bleedActor };
  hooks._trail.bleedingTrail(bleedDoc, { x: 750, y: 450 });
  const snowAfterBleed = store.stains.find(s => s.i === snowPatch.i);
  const bloodOnSnow = store.stains.filter(s => !s.m);
  check(bloodOnSnow.length >= 1 && snowAfterBleed && snowAfterBleed.c === SNOW_COLOR,
    `blood-on-snow: кровь легла на снег без розового окрашивания сугроба (${snowAfterBleed?.c})`);

  // 8) Door snow sweeping — ALL 5 door animation types (swing, slide, ascend, descend, swirl) + double
  for (const animType of ['swing', 'slide', 'ascend', 'descend', 'swirl']) {
    store.clear({ broadcast: false });
    store.add([
      store.createStain({ t: STAIN.SPLAT, x: 540, y: 520, s: 90, a: 0.75, c: SNOW_COLOR, m: 2 }),
      store.createStain({ t: STAIN.SPLAT, x: 560, y: 490, s: 90, a: 0.75, c: SNOW_COLOR, m: 2 })
    ], { broadcast: false });
    const doorDoc = {
      id: `door-${animType}`,
      c: [500, 500, 600, 500],
      door: 1,
      ds: 1,
      animation: { type: animType, direction: 1, double: animType === 'swing', strength: 1 }
    };
    const res = sweepDoorSnow(store, doorDoc, { ds: animType === 'ascend' ? 0 : 1 }, { prevDs: animType === 'ascend' ? 1 : 0 });
    check(res.cleared >= 1 && res.piled >= 1 && res.type === animType,
      `door-snow [${animType}]: дверь расчистила снег (cleared=${res.cleared}, piled=${res.piled})`);
  }
  // Locking/unlocking a closed door (0 ↔ 2) does not move the leaf or disturb snow
  store.clear({ broadcast: false });
  store.add([store.createStain({ t: STAIN.SPLAT, x: 550, y: 500, s: 90, a: 0.75, c: SNOW_COLOR, m: 2 })], { broadcast: false });
  const lockRes = sweepDoorSnow(store, { id: 'door-lock', c: [500, 500, 600, 500], door: 1, ds: 2 }, { ds: 0 }, { prevDs: 2 });
  check(lockRes.cleared === 0 && store.count === 1,
    'door-snow: снятие замка (2→0) не двигает створку и не сметает снег');

  hooks.dispose();
}

// Fade in a DENSE chunk: two-layer bake — each step draws the active layer, not the whole chunk
{
  const store = new BloodStore(game.scenes.get('scene1'));
  const r = new BloodRenderer({ scale: 0.5 });
  const many = [];
  for (let i = 0; i < 60; i++) {
    many.push(store.createStain({ x: 100 + (i % 8) * 40, y: 100 + ((i / 8) | 0) * 40, s: 60, seed: 500 + i, c: '#a51414d8' }));
  }
  r.addStains(many, { defer: false });
  r.flush();
  const chunk = r.chunks.get('0|0,0');
  const staticLen = chunk.canvas._log.length;
  check(staticLen > 60, `fade2: плотный чанк запечён (${staticLen} draw)`);
  r.addStains([store.createStain({ x: 150, y: 150, s: 60, f: 900, seed: 999, c: '#a51414d8' })]);
  await new Promise(res => setTimeout(res, 30));
  for (const fn of [...tickers]) fn({ deltaMS: 16 });
  for (const fn of [...tickers]) fn({ deltaMS: 16 });
  r.flush();
  check(chunk.base != null, 'fade2: база двухслойной выпечки построена');
  const duringFade = chunk.canvas._log.length - staticLen;
  // Each repaint = base blit + ONE stain with satellites (<= 13); a full bake
  // would draw 61 per step; 3 repaints × 13 = 39 is the tight upper bound
  check(duringFade > 0 && duringFade <= 39,
    `fade2: шаг fade рисует активный слой, а не все 61 пятно (${duringFade})`);
  await new Promise(res => setTimeout(res, 1000));
  for (const fn of [...tickers]) fn({ deltaMS: 16 });
  r.flush();
  check(r._fading.size === 0 && chunk.base === null, 'fade2: fade завершён — база сброшена, финал запечён полным бейком');
}

// 18. Settings window ↔ registered keys: every section field must resolve its
//     matching blood<Field> setting (unprefixed keys once crashed _prepareContext)
//     + token blood color priority
{
  const registered = new Set();
  const savedRegister = game.settings.register;
  game.settings.register = (m, k) => registered.add(k);
  const initHooks = [];
  const savedOnce = Hooks.once;
  Hooks.once = (h, fn) => { if (h === 'init') initHooks.push(fn); };
  try {
    await import(`${root}/scripts/blood/entry.mjs`);
    for (const fn of initHooks) fn(); // init: register settings + snow region behavior
    const { BLOOD_SETTING_SECTIONS } = await import(`${root}/scripts/blood/settings-app.mjs`);
    const missing = [];
    for (const sec of BLOOD_SETTING_SECTIONS) {
      for (const f of sec.fields) {
        const key = `blood${f.key[0].toUpperCase()}${f.key.slice(1)}`;
        if (!registered.has(key)) missing.push(key);
      }
    }
    check(missing.length === 0,
      `settings: все поля окна находят свои настройки (${missing.length ? 'нет: ' + missing.join(', ') : 'ок'})`);
  } finally {
    Hooks.once = savedOnce;
    game.settings.register = savedRegister;
  }

  const TC = await import(`${root}/scripts/blood/token-color.mjs`);
  // Brush/HUD: baseline check that the module IMPORTS and exports its contract
  // (DOM instantiation requires a live document — out of scope for smoke)
  {
    const BR = await import(`${root}/scripts/blood/brush.mjs`);
    const HUD = await import(`${root}/scripts/blood/hud.mjs`);
    const ELV = await import(`${root}/scripts/blood/elevation.mjs`);
    check(typeof BR.BloodBrush === 'function' && typeof HUD.createBrushHUD === 'function',
      'brush: модуль кисти и HUD импортируются, контракт на месте');

    // Held-LMB pointer lifecycle + UI press guard + non-opaque tile overlay mask order
    const hStore = new BloodStore(game.scenes.get('scene1'));
    const hRend = new BloodRenderer({ scale: 0.5 });
    const view = canvas.app.view;
    const savedGetRect = view.getBoundingClientRect;
    const savedSetCap = view.setPointerCapture;
    const savedRelCap = view.releasePointerCapture;
    const savedActiveEl = document.activeElement;
    view.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 600 });
    view.setPointerCapture = () => {};
    view.releasePointerCapture = () => {};
    document.activeElement = document.body;

    const holdBrush = new BR.BloodBrush(() => hStore, () => hRend);
    holdBrush.active = true;
    holdBrush.mode = 'paint';
    settingsStore.set('bloodBrushMaterial', 0);
    settingsStore.set('bloodBrushSize', 120);
    settingsStore.set('bloodBrushDensity', 2);
    settingsStore.set('bloodBrushAlpha', 0.9);
    try {
      const ev = (x, y, extra = {}) => ({
        button: 0,
        pointerId: 7,
        pointerType: 'mouse',
        buttons: 1,
        clientX: x,
        clientY: y,
        shiftKey: false,
        altKey: false,
        target: view,
        preventDefault() {},
        stopPropagation() {},
        ...extra
      });
      holdBrush._onPointerDown(ev(100, 100));
      const startDefs = holdBrush._stroke?.defs?.length ?? 0;
      const firstHasNoDelay = startDefs > 0 && holdBrush._stroke.defs[0].d === undefined;

      holdBrush._onPointerMove(ev(160, 100));
      holdBrush._onPointerMove(ev(220, 100));
      const midDefs = holdBrush._stroke?.defs?.length ?? 0;

      // Secondary pointer (e.g. palm touch / pen / stray HID) must NOT kill held LMB stroke
      holdBrush._onPointerMove(ev(230, 100, { pointerId: 99, buttons: 0 }));
      holdBrush._onPointerCancel(ev(230, 100, { pointerId: 99, buttons: 0 }));
      const survivedStray = holdBrush._stroke?.pointerId === 7;

      // Transient blur / endStroke while LMB remains held over canvas resumes seamlessly on next move
      holdBrush._endStroke();
      const committedBeforeResume = hStore.count;
      holdBrush._onPointerMove(ev(280, 100));
      holdBrush._onPointerMove(ev(340, 100));
      const resumedDefs = holdBrush._stroke?.defs?.length ?? 0;
      holdBrush._onPointerUp(ev(340, 100, { buttons: 0 }));

      // Press initiated on UI control must NOT hijack subsequent pointermove onto canvas
      holdBrush._onPointerDown(ev(50, 50, { target: { closest: () => null } }));
      holdBrush._onPointerMove(ev(380, 100));
      const uiDidNotPaint = holdBrush._stroke === null;
      holdBrush._onPointerUp(ev(380, 100, { buttons: 0 }));

      check(
        firstHasNoDelay && midDefs > startDefs && survivedStray &&
        committedBeforeResume === midDefs && resumedDefs > 0 && uiDidNotPaint,
        `brush-hold: зажатая ЛКМ непрерывно рисует без задержки d (${startDefs}→${midDefs}), игнорирует чужой pointerId, авто-возобновляется после срыва (+${resumedDefs}) и не цепляет перетаскивание с HUD`
      );

      // Hover passthrough during active & resumed brush strokes + cursor class + drawings hover suppression
      const viewClasses = new Set();
      const savedClassList = view.classList;
      const savedDrawings = canvas.drawings;
      const savedMouseMgr = canvas.currentMouseManager;
      let cancelCount = 0;
      view.classList = {
        toggle: (cls, force) => {
          const next = force !== undefined ? Boolean(force) : !viewClasses.has(cls);
          if (next) viewClasses.add(cls);
          else viewClasses.delete(cls);
          return next;
        },
        contains: (cls) => viewClasses.has(cls)
      };
      canvas.drawings = { active: true, interactiveChildren: true, hover: { id: 'drw1' } };
      canvas.currentMouseManager = { cancel: () => { cancelCount++; } };
      try {
        holdBrush._applyCursor(true);
        holdBrush._setCanvasHoverPassthrough(true);
        const classAdded = view.classList.contains('ss-blood-brush-active');
        const drawingsSuppressed = canvas.drawings.interactiveChildren === false && canvas.drawings.hover === null;

        const docSeen = { down: 0, moveActive: 0, moveResume: 0 };
        const dispatch = (handler, e, kind) => {
          let stopped = false;
          const wrapped = { ...e, preventDefault() {}, stopPropagation() { stopped = true; } };
          handler.call(holdBrush, wrapped);
          if (!stopped) docSeen[kind]++;
          return stopped;
        };

        const downStopped = dispatch(holdBrush._onPointerDown, ev(120, 120), 'down');
        const moveActiveStopped = dispatch(holdBrush._onPointerMove, ev(190, 120), 'moveActive');
        // Force seamless-continuation path while mouse button stays held
        holdBrush._endStroke();
        const moveResumeStopped = dispatch(holdBrush._onPointerMove, ev(260, 120), 'moveResume');
        holdBrush._onPointerUp(ev(260, 120, { buttons: 0 }));

        holdBrush._setCanvasHoverPassthrough(false);
        holdBrush._applyCursor(false);
        const classRemoved = !view.classList.contains('ss-blood-brush-active');
        const drawingsRestored = canvas.drawings.interactiveChildren === true;

        check(
          downStopped && docSeen.down === 0 &&
          !moveActiveStopped && docSeen.moveActive === 1 &&
          !moveResumeStopped && docSeen.moveResume === 1 &&
          cancelCount >= 2 &&
          classAdded && classRemoved &&
          drawingsSuppressed && drawingsRestored,
          `brush-hover-passthrough: pointerdown на #board перехватывается, но pointermove при активном мазке (doc=${docSeen.moveActive}) и авто-возобновлении (doc=${docSeen.moveResume}) свободно доходят до PIXI, drawings.hover подавляется и класс курсора переключается`
        );
      } finally {
        view.classList = savedClassList;
        canvas.drawings = savedDrawings;
        canvas.currentMouseManager = savedMouseMgr;
      }
    } finally {
      holdBrush.active = false;
      holdBrush.mode = null;
      view.getBoundingClientRect = savedGetRect;
      view.setPointerCapture = savedSetCap;
      view.releasePointerCapture = savedRelCap;
      document.activeElement = savedActiveEl;
      hRend.destroy();
    }

    // Non-opaque tile overlay + surfaceAt visibility guard
    const savedTiles = canvas.tiles.placeables;
    const oStore = new BloodStore(game.scenes.get('scene1'));
    const oRend = new BloodRenderer({ scale: 0.5 });
    const hiddenTile = {
      visible: false,
      document: { id: 'hiddenTile', hidden: false, x: 200, y: 200, width: 300, height: 300, elevation: 10 },
      mesh: { visible: false, containsCanvasPoint: () => true }
    };
    const alphaData = new Uint8Array(10000).fill(255);
    alphaData[0] = 0; // non-opaque -> _allOpaque(mesh) === false
    const alphaTile = {
      visible: true,
      document: { id: 'alphaTile', hidden: false, x: 400, y: 400, width: 900, height: 900, elevation: 0, rotation: 0 },
      mesh: Object.assign(new FakeObservable(), {
        width: 900, height: 900,
        scale: { x: 1, y: 1 },
        anchor: { x: 0.5, y: 0.5 },
        texture: { uuid: 'tex-non-opaque', width: 200, height: 200, orig: { width: 200, height: 200 }, frame: { x: 0, y: 0 }, baseTexture: { resource: { source: { _tag: 'alphaSrc' } } } },
        _textureAlphaData: { minX: 0, minY: 0, maxX: 100, maxY: 100, width: 100, height: 100, data: alphaData }
      })
    };
    canvas.tiles.placeables = [hiddenTile, alphaTile];
    const maskCalls = [];
    const origMask = oRend._maskOverlay.bind(oRend);
    oRend._maskOverlay = (rec, mesh, clip) => {
      maskCalls.push({ k: rec.k, lx0: rec.lx0, ly0: rec.ly0, lw: rec.lw, lh: rec.lh });
      return origMask(rec, mesh, clip);
    };
    try {
      canvas.tiles.placeables = [hiddenTile];
      const hiddenSurf = ELV.surfaceAt(250, 250, 20);
      canvas.tiles.placeables = [hiddenTile, alphaTile];
      oRend.addStains([oStore.createStain({ t: STAIN.SPLAT, x: 220, y: 220, s: 80, a: 0.9, c: '#a51414d8', tid: 'alphaTile' })], { defer: false });
      oRend.flush();
      oRend.addStains([oStore.createStain({ t: STAIN.SMEAR, x: 640, y: 640, s: 80, a: 0.9, c: '#a51414d8', tid: 'alphaTile' })], { defer: false });
      oRend.flush();
      check(
        hiddenSurf.tid === null &&
        maskCalls.length === 2 &&
        maskCalls[0].k > 0 &&
        maskCalls[1].k > 0 &&
        maskCalls[1].lw > maskCalls[0].lw,
        `overlay-mask: скрытый тайл игнорируется surfaceAt, а _maskOverlay получает актуальные rec.k/lx0/lw на первом (${maskCalls[0]?.lw}px, k=${maskCalls[0]?.k}) и расширенном (${maskCalls[1]?.lw}px, k=${maskCalls[1]?.k}) ребейках`
      );
    } finally {
      canvas.tiles.placeables = savedTiles;
      oRend.destroy();
    }

    // Roof hover-fade / occlusion synchronization on tile overlay sprites (rec.sprite)
    const savedProtoUpdate = PIXI.Sprite.prototype.updateTransform;
    const savedProtoRender = PIXI.Sprite.prototype._render;
    let overlayRenderCalls = 0;
    PIXI.Sprite.prototype.updateTransform = function () {
      this.worldAlpha = this.alpha * (this.parent?.worldAlpha ?? 1);
    };
    PIXI.Sprite.prototype._render = function () {
      overlayRenderCalls++;
    };
    const fRend = new BloodRenderer({ scale: 0.5 });
    const fStore = new BloodStore(game.scenes.get('scene1'));
    try {
      const roofMesh = Object.assign(new FakeObservable(), {
        width: 400, height: 400,
        worldAlpha: 1,
        unoccludedAlpha: 1,
        occludedAlpha: 0,
        _hoverFadeState: { occlusion: 0 },
        _occlusionState: { fade: 0 },
        scale: { x: 1, y: 1 },
        anchor: { x: 0.5, y: 0.5 },
        texture: { uuid: 'tex-roof-opaque', width: 200, height: 200, orig: { width: 200, height: 200 }, frame: { x: 0, y: 0 }, baseTexture: { resource: { source: { _tag: 'roofSrc' } } } },
        _textureAlphaData: { minX: 0, minY: 0, maxX: 100, maxY: 100, width: 100, height: 100, data: new Uint8Array(10000).fill(255) }
      });
      const roofTile = {
        visible: true,
        document: { id: 'roofFadeTile', hidden: false, x: 200, y: 200, width: 400, height: 400, elevation: 10, alpha: 1, occlusion: { alpha: 0 } },
        mesh: roofMesh
      };
      canvas.tiles.placeables = [roofTile];
      fRend.addStains([fStore.createStain({ t: STAIN.SPLAT, x: 200, y: 200, s: 80, a: 0.9, c: '#a51414d8', e: 10, tid: 'roofFadeTile' })], { defer: false });
      fRend.flush();
      const rec = fRend._overlays.get('roofFadeTile');
      const spr = rec?.sprite;

      spr.updateTransform();
      spr._render();
      const alphaAt0 = spr.alpha;

      roofMesh._hoverFadeState.occlusion = 0.5;
      spr.updateTransform();
      spr._render();
      const alphaAtHalf = spr.alpha;

      roofMesh._hoverFadeState.occlusion = 1;
      spr.updateTransform();
      spr._render();
      const alphaAtFull = spr.alpha;
      const callsAfterFull = overlayRenderCalls;

      // Fade back in from full occlusion: updateTransform MUST lift worldAlpha above 0 again
      roofMesh._hoverFadeState.occlusion = 0.25;
      spr.updateTransform();
      const worldAlphaBack = spr.worldAlpha;
      spr._render();

      check(
        Math.abs(alphaAt0 - 1) < 1e-6 &&
        Math.abs(alphaAtHalf - 0.5) < 1e-6 &&
        alphaAtFull === 0 &&
        callsAfterFull === 2 &&
        Math.abs(worldAlphaBack - 0.75) < 1e-6 &&
        overlayRenderCalls === 3,
        `overlay-hover-fade: альфа оверлея синхронизирована со скрытием крыши (${alphaAt0} -> ${alphaAtHalf} -> ${alphaAtFull}, обратный возврат=${worldAlphaBack}, вызовов _render=${overlayRenderCalls})`
      );
    } finally {
      canvas.tiles.placeables = savedTiles;
      if (savedProtoUpdate === undefined) delete PIXI.Sprite.prototype.updateTransform;
      else PIXI.Sprite.prototype.updateTransform = savedProtoUpdate;
      if (savedProtoRender === undefined) delete PIXI.Sprite.prototype._render;
      else PIXI.Sprite.prototype._render = savedProtoRender;
      fRend.destroy();
    }
  }
  if (hasPlus) {
    const BR = await import(`${root}/scripts/blood/brush.mjs`);
    const { SNOW_LEVEL, snowLevelAt } = await import(`${root}/plus/scripts/blood/snow.mjs`);

    // Unified snow brush: any subtype automatically coerces to 'splat', and each
    // new LMB press over existing snow raises the depth level by +1 (1 -> 2 -> 3 -> 4 -> 5)
    const bStore = new BloodStore(game.scenes.get('scene1'));
    const bRend = new BloodRenderer({ scale: 0.5 });
    const brush = new BR.BloodBrush(() => bStore, () => bRend);
    brush._setParams({ material: 2, type: 'pool', size: 120, density: 2, alpha: 0.85, color: '#e8ecf2e0' });
    check(brush._params().type === 'splat',
      'brush-snow: при выборе снега тип кисти автоматически устанавливается в единую кисть снега (splat)');
    brush._setParams({ type: 'droplet' });
    check(brush._params().type === 'splat',
      'brush-snow: для снега действует единая кисть без разделения на подтипы');

    // Stepwise snow buildup across LMB presses with the unified brush: 1st stroke -> lv=1, 2nd -> lv=2, 3rd -> lv=3
    brush._stroke = { lx: 300, ly: 300, travel: 0, defs: [], lastE: null, moved: false };
    brush._stamp(300, 300, null);
    brush._stamp(300, 300, null);
    bStore.add(brush._stroke.defs, { broadcast: false });
    const lvStroke1 = snowLevelAt(bStore, 300, 300, 0);
    brush._stroke = { lx: 300, ly: 300, travel: 0, defs: [], lastE: null, moved: false };
    brush._stamp(300, 300, null);
    bStore.add(brush._stroke.defs, { broadcast: false });
    const lvStroke2 = snowLevelAt(bStore, 300, 300, 0);
    brush._stroke = { lx: 300, ly: 300, travel: 0, defs: [], lastE: null, moved: false };
    brush._stamp(300, 300, null);
    bStore.add(brush._stroke.defs, { broadcast: false });
    const lvStroke3 = snowLevelAt(bStore, 300, 300, 0);
    check(
      lvStroke1 === SNOW_LEVEL.LIGHT &&
      lvStroke2 === SNOW_LEVEL.MEDIUM &&
      lvStroke3 === SNOW_LEVEL.DRIFT,
      `brush-snow: единая кисть снега по зажатиям ЛКМ последовательно создаёт уровни lv=${lvStroke1} (LIGHT) → lv=${lvStroke2} (MEDIUM) → lv=${lvStroke3} (DRIFT)`
    );

    // 2b) Unified Blood Brush: normalizes legacy subtypes, adaptive stationary splat + directional drag smears,
    //     permanent flag (noWash), and spot/selective eraser
    bStore.clear({ broadcast: false });
    brush._setParams({ material: 0, type: 'footprint' });
    check(brush._params().type === 'splat',
      'brush-blood: устаревший тип footprint нормализуется в единую кисть (splat)');
    brush._setParams({ type: 'handprint' });
    check(brush._params().type === 'splat',
      'brush-blood: устаревший тип handprint нормализуется в единую кисть (splat)');

    brush._setParams({ material: 0, size: 100, density: 3, alpha: 0.85, color: '#a51414d8', noWash: true });
    brush._stroke = { lx: 200, ly: 200, travel: 0, defs: [], lastE: null, moved: false, stepIndex: 0 };
    brush._stamp(200, 200, null);
    bStore.add(brush._stroke.defs, { broadcast: false });
    check(
      brush._stroke.defs.length === 3 &&
      brush._stroke.defs[0].t === STAIN.SPLAT &&
      brush._stroke.defs[0].nw === 1 &&
      typeof brush._stroke.defs[0].T === 'number' &&
      !brush._stroke.defs.some(d => d.t === STAIN.FOOTPRINT || d.t === STAIN.HANDPRINT),
      'brush-blood: одиночный клик (size=100, density=3) создаёт SPLAT + сателлиты с nw=1 и меткой времени T без следов рук/ног'
    );

    brush._setParams({ noWash: false });
    brush._stroke = { lx: 300, ly: 300, travel: 0, defs: [], lastE: null, moved: true, stepIndex: 0 };
    brush._stamp(300, 300, Math.PI / 4);
    brush._stamp(340, 340, Math.PI / 4);
    brush._stamp(380, 380, Math.PI / 4);
    bStore.add(brush._stroke.defs, { broadcast: false });
    check(
      brush._stroke.defs.some(d => d.t === STAIN.SMEAR) &&
      brush._stroke.defs.some(d => d.t === STAIN.SPLAT) &&
      brush._stroke.defs.some(d => d.t === STAIN.DROPLETS || d.t === STAIN.SPLASH) &&
      !brush._stroke.defs.some(d => d.t === STAIN.FOOTPRINT || d.t === STAIN.HANDPRINT),
      'brush-blood: мазок (drag) комбинирует SMEAR + SPLAT + сателлиты вдоль направления без отпечатков ладоней и шагов'
    );

    // Material-selective eraser (eraseMatOnly / Shift) and single click (force: true):
    // both snow (m=2) and blood (m=0) overlap at (750, 750) — erase ONLY blood
    const snowStain = bStore.createStain({ t: STAIN.POOL, x: 750, y: 750, s: 120, r: 0, a: 0.65, c: '#e8ecf2e0', m: 2, e: 15 });
    const bloodOverSnow = bStore.createStain({ t: STAIN.SPLAT, x: 750, y: 750, s: 90, r: 0, a: 0.85, c: '#a51414d8', e: 15 });
    bStore.add([snowStain, bloodOverSnow], { broadcast: false });
    brush._setParams({ material: 0, size: 120, elev: 0, eraseMatOnly: true });
    brush._erase(750, 750, { force: true });
    brush._flushEraseRemovals();
    const remainAt750 = bStore.queryCircle(750, 750, 50);
    check(
      remainAt750.length === 1 && remainAt750[0].m === 2,
      'brush-trail: селективный ластик (eraseMatOnly + одиночный клик force=true) стёр кровь, не задев снег под ней'
    );
    brush._setParams({ eraseMatOnly: false });

    // Selective material clear (clearMaterialSilent): removes only snow (m=2), keeping blood (m=0)
    const countBeforeClearMat = bStore.count;
    const removedSnowCount = brush.clearMaterialSilent(2);
    check(
      removedSnowCount === 1 && bStore.count === countBeforeClearMat - 1 && !bStore.stains.some(s => s.m === 2),
      'brush-trail: clearMaterialSilent(2) очищает со сцены только выбранное вещество, не трогая остальные'
    );

    // 3) Scalability stress test (10k+ stains, giant s=4000 stain, applyBatch, and Dirty-Rect partial bake)
    const pStore = new BloodStore(game.scenes.get('scene1'));
    const pRend = new BloodRenderer({ scale: 0.5 });
    pStore.setRenderer(pRend);
    const bulk = [];
    for (let k = 0; k < 5000; k++) {
      bulk.push(pStore.createStain({
        t: STAIN.DROPLETS,
        x: (k % 100) * 80,
        y: Math.floor(k / 100) * 80,
        s: 80,
        a: 0.85,
        c: '#e8ecf2e0',
        m: 2,
        lv: 3
      }));
    }
    const giant = pStore.createStain({ t: STAIN.POOL, x: 5000, y: 5000, s: 4000, a: 0.9, c: '#a51414d8', m: 0 });
    bulk.push(giant);
    pStore.add(bulk, { broadcast: false, persist: false });
    pRend.flush();
    // Finish baking initial chunks
    while (pRend._dirty.size) pRend.flush();
    check(pStore.snowCount(false) === 5000, 'perf: живой O(1) счётчик snowCount точен на 5000 снежных пятнах');
    const hitGiant = pStore.queryCircle(5900, 5000, 50);
    check(hitGiant.some(s => s.i === giant.i), 'perf: крупное пятно (s=4000 > FAST_MAX_S) находится на краю через мульти-ячеечный индекс');

    // Progressive trampling (d > 0) via applyBatch MUST NOT dirty chunks on frame 0
    const s0 = bulk[0];
    pStore.applyBatch({
      replace: [{ ...s0, a: 0.5, s: 65, lv: 2, d: 200 }],
      add: [pStore.createStain({ t: STAIN.SMEAR, x: s0.x, y: s0.y, s: 120, a: 0.78, c: '#9aa4b4d0', m: 2, d: 200 })]
    }, { broadcast: false, persist: false });
    check(pRend._dirty.size === 0, 'perf: отложенное протаптывание (d > 0) через applyBatch не вызывает холостой ре-бейк чанков на 0-м кадре');

    // Walking through drifts (lv=3, adding a SMEAR trench without mutating the drift) reuses chunk.snowBase
    // and performs 0 _drawStain calls on the drifts themselves!
    let driftDrawCalls = 0;
    const origDraw = pRend._drawStain.bind(pRend);
    pRend._drawStain = (ctx, st) => { driftDrawCalls++; return origDraw(ctx, st); };
    pStore.add([pStore.createStain({ t: STAIN.SMEAR, x: bulk[2].x, y: bulk[2].y, s: 120, a: 0.78, c: '#9aa4b4d0', m: 2 })], { broadcast: false, persist: false });
    pRend.flush();
    pStore.add([pStore.createStain({ t: STAIN.SMEAR, x: bulk[3].x, y: bulk[3].y, s: 120, a: 0.78, c: '#9aa4b4d0', m: 2 })], { broadcast: false, persist: false });
    pRend.flush();
    check(driftDrawCalls === 0,
      `perf: кэш chunk.snowBase позволяет протаптывать сугробы за 0 вызовов _drawStain (вызовов: ${driftDrawCalls})`);

    // Immediate local indentation mutating a stain (lv=1/2) in an already baked dense chunk uses Dirty-Rect
    let drawCalls = 0;
    pRend._drawStain = (ctx, st) => { drawCalls++; return origDraw(ctx, st); };
    const chunk0Key = '0|0,0';
    const chunk0Total = pRend._membersSorted(chunk0Key).length;
    pStore.applyBatch({
      replace: [{ ...bulk[1], a: 0.5, s: 65, lv: 2 }],
      add: [pStore.createStain({ t: STAIN.FOOTPRINT, x: bulk[1].x, y: bulk[1].y, s: 46, a: 0.75, c: '#9aa4b4d0', m: 2 })]
    }, { broadcast: false, persist: false });
    pRend.flush();
    pRend._drawStain = origDraw;
    check(drawCalls > 0 && drawCalls < chunk0Total * 0.5,
      `perf: Dirty-Rect частичный бейк перерисовал только локальную окрестность шага (${drawCalls} вызовов вместо ${chunk0Total * 2})`);

    // refreshAging check: hourly time advance rebakes ONLY the blood-containing chunk (giant),
    // leaving pure snow chunks (5000 snow stains) completely untouched!
    pRend.refreshAging();
    const dirtyFromAging = pRend._dirty.size;
    check(dirtyFromAging > 0 && dirtyFromAging < pRend.chunks.size && !pRend._dirty.has('0|0,0'),
      `perf: refreshAging при перемотке времени пачкает только чанки с кровью (${dirtyFromAging} вместо ${pRend.chunks.size}), не трогая снежные чанки`);

    // Guard against synchronous GM socket self-echo (applyRemote ignores ops where ops.from === game.user.id)
    const prevUserId = game.user.id;
    game.user.id = 'gm-1';
    const countBeforeSelfEcho = pStore.count;
    pStore.applyRemote({
      from: 'gm-1',
      sceneId: pStore.sceneId,
      remove: [bulk[10].i],
      add: [pStore.createStain({ t: STAIN.SPLAT, x: 10, y: 10, s: 50 })]
    });
    game.user.id = prevUserId;
    check(pStore.count === countBeforeSelfEcho && pStore.stains.some(s => s.i === bulk[10].i),
      'perf: applyRemote игнорирует собственное эхо сокета отправителя (from === game.user.id)');
    pRend.destroy();

    // 4) Regression for inter-chunk seam (Bug #1) and transient snow pop (Bug #2):
    //    the upper chunk (0|0,0: snow + blood) and lower chunk (0|0,1: snow only) must use
    //    an identical trench compositing pipeline (destination-out 0.18 + source-over 0.88),
    //    and adding a non-trench stain into a trenched chunk must not erase existing snow!
    const sStore = new BloodStore(game.scenes.get('scene1'));
    const sRend = new BloodRenderer({ scale: 0.5 });
    sStore.setRenderer(sRend);
    sStore.add([
      // Chunk 0|0,0: snowdrift + blood droplet
      sStore.createStain({ t: STAIN.SPLAT, x: 500, y: 800, s: 300, a: 0.9, c: '#e8ecf2e0', m: 2, lv: 3 }),
      sStore.createStain({ t: STAIN.DROPLETS, x: 850, y: 800, s: 45, a: 0.85, c: '#a51414d8', m: 0 }),
      // Chunk 0|0,1: snowdrift only (no blood)
      sStore.createStain({ t: STAIN.SPLAT, x: 500, y: 1200, s: 300, a: 0.9, c: '#e8ecf2e0', m: 2, lv: 3 }),
    ], { broadcast: false, persist: false });
    sRend.flush();
    // Carve a snow trench across the boundary between both chunks
    const cTop = sRend.chunks.get('0|0,0');
    const cBot = sRend.chunks.get('0|0,1');
    const opsTop = [];
    const opsBot = [];
    const origDrawImgTop = cTop.ctx.drawImage.bind(cTop.ctx);
    const origDrawImgBot = cBot.ctx.drawImage.bind(cBot.ctx);
    cTop.ctx.drawImage = function (...args) {
      opsTop.push(`${this.globalCompositeOperation}:${Number(this.globalAlpha).toFixed(2)}`);
      return origDrawImgTop(...args);
    };
    cBot.ctx.drawImage = function (...args) {
      opsBot.push(`${this.globalCompositeOperation}:${Number(this.globalAlpha).toFixed(2)}`);
      return origDrawImgBot(...args);
    };
    const trenchTop = sStore.createStain({ t: STAIN.SMEAR, x: 500, y: 940, s: 150, a: 0.78, c: '#9aa4b4d0', m: 2, lv: 2 });
    const trenchBot = sStore.createStain({ t: STAIN.SMEAR, x: 500, y: 1100, s: 150, a: 0.78, c: '#9aa4b4d0', m: 2, lv: 2 });
    sStore.add([trenchTop, trenchBot], { broadcast: false, persist: false });
    sRend.flush();
    check(opsTop.join(',') === opsBot.join(',') && opsTop.includes('source-over:0.88'),
      `snow-seam: верхний чанк (с кровью) и нижний чанк (чистый снег) используют идентичный композитинг (${opsTop.join(' → ')})`);
    check(sRend._stainSpanRadius(trenchTop) >= 150 * 1.22 + 16,
      'snow-pop: радиус охвата снежной траншеи покрывает её широкие 1.38× валики');

    // Adding a droplet far from the trench inside a trenched chunk MUST NOT skip blitting snowBase
    opsBot.length = 0;
    sStore.add([
      sStore.createStain({ t: STAIN.DROPLETS, x: 200, y: 1800, s: 40, a: 0.85, c: '#e8ecf2e0', m: 2, lv: 1 })
    ], { broadcast: false, persist: false });
    sRend.flush();
    check(opsBot.length >= 1 && opsBot[0] === 'source-over:1.00',
      'snow-pop: добавление обычного пятна в чанк с траншеей сохраняет snowBase в drect');
    sRend.destroy();

    // 8. Verify 4 snow features:
    //  (1) Snowfall amount scales with elapsed time (30 min -> light dusting, multiple days -> entire map blanketed immediately)
    //  (2) Multiple snowdrift height tiers (lv=3, lv=4, lv=5) with progressive 3/4/5-layer rendering
    //  (3) Gradual burial of old trampled paths under fresh snow (from both brush strokes and snowfall)
    //  (4) Melting snow with fire spells in Foundry VTT v14 + dnd5e 6.0.0 (Region, MeasuredTemplate, dnd5e.preCalculateDamage with Set, dnd5e.postUseActivity)
    const {
      SnowAccumulator: SnowAcc2, SNOW_LEVEL: SL2, SNOW_COLOR: SC2, SNOW_SHADOW_COLOR: SSC2,
      snowLevelAt: sLvAt2, meltSnowAt: melt2, burySnowTracksAt: bury2
    } = await import(`${root}/plus/scripts/blood/snow.mjs`);
    const { BloodBrush: Brush2 } = await import(`${root}/scripts/blood/brush.mjs`);
    const { BloodEventHooks: Hooks2 } = await import(`${root}/scripts/blood/events.mjs`);

    // (1) Snowfall scaling with elapsed time (30 min vs multiple days)
    {
      const savedSc = canvas.scene;
      const tScene = game.scenes.get('scene1');
      tScene.weather = 'snow';
      tScene.width = 1000;
      tScene.height = 1000;
      canvas.scene = tScene;
      const tStore = new BloodStore(tScene);
      const tSnow = new SnowAcc2(() => tStore);
      try {
        tSnow._state = { t: 1000, frac: 0, q: 0, thawFrac: 0, thawQ: 0 };
        tSnow._onWorldTime(1000 + 1800, 1800); // +30 minutes
        tSnow._drain();
        const snow30m = tStore.stains.filter(s => s.m === 2);
        const count30m = snow30m.length;
        const maxLv30m = snow30m.reduce((m, s) => Math.max(m, s.lv || 1), 0);
        const q30_1 = snow30m.some(p => p.x < 500 && p.y < 500);
        const q30_2 = snow30m.some(p => p.x >= 500 && p.y < 500);
        const q30_3 = snow30m.some(p => p.x < 500 && p.y >= 500);
        const q30_4 = snow30m.some(p => p.x >= 500 && p.y >= 500);
        check(count30m >= 1 && count30m <= 45 && maxLv30m === SL2.LIGHT && q30_1 && q30_2 && q30_3 && q30_4,
          `snow-time-scale: перемотка на 30 минут равномерно сеет мелкую порошу по всем 4 квадрантам (пятен=${count30m}, maxLv=${maxLv30m})`);

        // Time-advance additivity: 6 × 30 min === 3 × 1 hour (identical flake count, cell coverage, and level distribution)
        tStore.clear({ broadcast: false, persist: false });
        tSnow._state = { t: 10000, frac: 0, q: 0, thawFrac: 0, thawQ: 0 };
        for (let step = 1; step <= 6; step++) {
          tSnow._onWorldTime(10000 + step * 1800, 1800);
          tSnow._drain();
        }
        const snow30x6 = tStore.stains.filter(s => s.m === 2);
        const cells30x6 = new Set(snow30x6.map(s => `${Math.min(9, Math.floor(s.x / 100))},${Math.min(9, Math.floor(s.y / 100))}`)).size;
        const lv2Count30x6 = snow30x6.filter(s => s.lv === SL2.MEDIUM).length;

        tStore.clear({ broadcast: false, persist: false });
        tSnow._state = { t: 20000, frac: 0, q: 0, thawFrac: 0, thawQ: 0 };
        for (let step = 1; step <= 3; step++) {
          tSnow._onWorldTime(20000 + step * 3600, 3600);
          tSnow._drain();
        }
        const snow1hx3 = tStore.stains.filter(s => s.m === 2);
        const cells1hx3 = new Set(snow1hx3.map(s => `${Math.min(9, Math.floor(s.x / 100))},${Math.min(9, Math.floor(s.y / 100))}`)).size;
        const lv2Count1hx3 = snow1hx3.filter(s => s.lv === SL2.MEDIUM).length;
        check(
          snow30x6.length === snow1hx3.length &&
          cells30x6 === cells1hx3 &&
          lv2Count30x6 === lv2Count1hx3,
          `snow-time-linear: 6×30 мин и 3×1 ч дают идентичный результат (пятен=${snow30x6.length}/${snow1hx3.length}, клеток=${cells30x6}/${cells1hx3}, lv2=${lv2Count30x6}/${lv2Count1hx3})`
        );

        // Short live step (+2 min) enables smooth fade-in (f=380) and staggered delay (d>0)
        tStore.clear({ broadcast: false, persist: false });
        tSnow._lastSeedAt = 0;
        tSnow._state = { t: 2000, frac: 0, q: 0, thawFrac: 0, thawQ: 0 };
        tSnow._onWorldTime(2000 + 120, 120); // +2 minutes
        tSnow._drain();
        const snow2m = tStore.stains.filter(s => s.m === 2);
        check(snow2m.length >= 2 && snow2m.every(s => s.f === 380) && snow2m.some(s => (s.d || 0) > 0),
          `snow-smooth-fade: малый тик времени плавно проявляет снежинки с f=380 и каскадной задержкой d (пятен=${snow2m.length})`);

        tStore.clear({ broadcast: false, persist: false });
        tSnow._state = { t: 5000, frac: 0, q: 0, thawFrac: 0, thawQ: 0 };
        tSnow._onWorldTime(5000 + 3 * 86400, 3 * 86400); // +3 days
        tSnow._drain(); // First tick is capped at MAX_DRAIN_PER_TICK (<= 800) to avoid multi-second freezes
        const firstTick3d = tStore.stains.filter(s => s.m === 2).length;
        let drainGuard = 0;
        while (tSnow._state.q > 0 && drainGuard++ < 50) tSnow._drain();
        const snow3d = tStore.stains.filter(s => s.m === 2);
        const count3d = snow3d.length;
        const hasHighDrifts = snow3d.some(s => (s.lv || 1) >= SL2.DRIFT_HIGH);
        const coveredCells3d = new Set(snow3d.map(s => `${Math.min(9, Math.floor(s.x / 100))},${Math.min(9, Math.floor(s.y / 100))}`));
        check(firstTick3d <= 800 && count3d >= 180 && tSnow._state.q === 0 && hasHighDrifts && coveredCells3d.size === 100,
          `snow-time-scale: перемотка на 3 дня покрывает 100% клеток карты (${coveredCells3d.size}/100) с лимитом тика <=800 (${firstTick3d}) и формирует высокие сугробы (пятен=${count3d}, q=${tSnow._state.q}, highDrifts=${hasHighDrifts})`);

        // Power-of-Two-Choices: when cleared/melted cells exist, new snow preferentially fills them
        tStore.clear({ broadcast: false, persist: false });
        const prefill = [];
        for (let r = 0; r < 10; r++) {
          for (let c = 0; c < 5; c++) { // left half of the map is already densely covered (12 droplets per cell)
            for (let k = 0; k < 12; k++) {
              prefill.push(tStore.createStain({ t: STAIN.DROPLETS, x: c * 100 + 50, y: r * 100 + 50, s: 80, a: 0.8, c: SC2, m: 2, lv: SL2.DRIFT }));
            }
          }
        }
        tStore.add(prefill, { broadcast: false, persist: false });
        tSnow._cellDeck = [];
        tSnow._state = { t: 9000, frac: 0, q: 40, thawFrac: 0, thawQ: 0, lastElapsed: 1800 };
        tSnow._drain();
        const rightHalfDrops = tStore.stains.filter(s => s.x >= 500).length;
        check(tStore.stains.length === prefill.length + 40 && rightHalfDrops >= 26,
          `snow-power-of-two: свежий снег приоритетно заполняет расчищенную половину карты (${rightHalfDrops}/40 в пустой половине)`);
      } finally {
        tSnow.dispose();
        canvas.scene = savedSc;
      }
    }

    // (2) Multiple snowdrift height levels (lv=3 low, lv=4 high, lv=5 deep)
    {
      const dStore = new BloodStore(game.scenes.get('scene1'));
      const dRend = new BloodRenderer({ scale: 0.5 });
      const st2 = dStore.createStain({ t: STAIN.DROPLETS, x: 100, y: 200, s: 120, a: 0.85, c: SC2, m: 2, lv: SL2.MEDIUM });
      const st3 = dStore.createStain({ t: STAIN.DROPLETS, x: 200, y: 200, s: 120, a: 0.85, c: SC2, m: 2, lv: SL2.DRIFT });
      const st4 = dStore.createStain({ t: STAIN.DROPLETS, x: 500, y: 200, s: 120, a: 0.85, c: SC2, m: 2, lv: SL2.DRIFT_HIGH });
      const st5 = dStore.createStain({ t: STAIN.DROPLETS, x: 800, y: 200, s: 120, a: 0.85, c: SC2, m: 2, lv: SL2.DRIFT_DEEP });

      dRend.addStains([st2], { defer: false });
      dRend.flush();
      const draws2 = dRend.chunks.get('0|0,0')?.canvas._log.length ?? 0;

      dRend.rebuildFrom([st3]);
      dRend.flush();
      const draws3 = dRend.chunks.get('0|0,0')?.canvas._log.length ?? 0;

      dRend.rebuildFrom([st4]);
      dRend.flush();
      const draws4 = dRend.chunks.get('0|0,0')?.canvas._log.length ?? 0;

      dRend.rebuildFrom([st5]);
      dRend.flush();
      const draws5 = dRend.chunks.get('0|0,0')?.canvas._log.length ?? 0;

      check(draws2 === 2 && draws3 === 4 && draws4 === 5 && draws5 === 5 && dRend._stainSpanRadius(st5) > dRend._stainSpanRadius(st4) && dRend._stainSpanRadius(st4) > dRend._stainSpanRadius(st3) && dRend._stainSpanRadius(st3) > dRend._stainSpanRadius(st2),
        `snow-drift-levels: уровни высоты снега lv=2/3/4/5 визуально выше и объёмнее друг друга (слоёв рендера: ${draws2}/${draws3}/${draws4}/${draws5})`);

      const tintedLog = [];
      const origTinted = BloodAtlas.tinted.bind(BloodAtlas);
      BloodAtlas.tinted = (k, v, c, m) => {
        tintedLog.push({ k, v, c, m });
        return origTinted(k, v, c, m);
      };
      try {
        // All layers of a single STAIN.DROPLETS drift must use the same atlas variant
        // so shadow droplets never detach from white caps and leave dark spots
        tintedLog.length = 0;
        dRend.rebuildFrom([st5]);
        dRend.flush();
        const uniqueVariants5 = new Set(tintedLog.map(x => x.v));
        check(uniqueVariants5.size === 1 && tintedLog.length === 5,
          `snow-drift-aligned-droplets: все 5 слоёв высокого сугроба STAIN.DROPLETS (lv=5) используют один вариант атласа (uniqueVariants=${uniqueVariants5.size}, layers=${tintedLog.length})`);

        // Multi-tier elevation-pass rendering:
        //  1) Within a single tier (e.g. two overlapping lv=3 drifts), ALL ao (#3e4856) passes draw first,
        //     then ALL bank (#7c8a9c), then ALL plateau (#d8e0ec) — inner slopes never slice into a neighbor's white plateau!
        //  2) When incrementally adding light dusting (lv=1) next to a drift (lv=3), the local dirtyRect
        //     rebakes dusting UNDER the drift (Tier 0 -> Tier 1), preserving the exact same tier order as rebuildFrom!
        const st3b = dStore.createStain({ t: STAIN.DROPLETS, x: 240, y: 200, s: 120, a: 0.85, c: SC2, m: 2, lv: SL2.DRIFT });
        tintedLog.length = 0;
        dRend.rebuildFrom([st3, st3b]);
        dRend.flush();
        const pairColors = tintedLog.map(x => x.c).join('|');
        const expectedPairColors = '#4a5666|#4a5666|#76869a|#76869a|#d8e0ec|#d8e0ec|#ffffff|#ffffff';

        const stFlat = dStore.createStain({ t: STAIN.DROPLETS, x: 150, y: 200, s: 110, a: 0.55, c: SC2, m: 2, lv: SL2.LIGHT });
        dRend.clear();
        dRend.addStains([st3, st4], { defer: false });
        dRend.flush();
        dRend.addStains([st5], { defer: false });
        dRend.flush();
        tintedLog.length = 0;
        dRend.addStains([stFlat], { defer: false });
        dRend.flush();
        const incDirtySeq = tintedLog.map(x => `${x.v}:${x.c}`).join('|');

        tintedLog.length = 0;
        dRend.rebuildFrom([st3, st4, st5, stFlat]);
        dRend.flush();
        const fullSeq = tintedLog.map(x => `${x.v}:${x.c}`).join('|');
        check(
          pairColors === expectedPairColors &&
          fullSeq.startsWith(incDirtySeq) &&
          tintedLog.length === 15,
          `snow-drift-seamless-incremental: глобальные проходы яруса (${pairColors}) и локальный dirtyRect при допечке пороши под сугроб дают 100% бесшовный топографический порядок (${tintedLog.length} слоёв)`
        );

        // Walking through a drift leaves a dense organic trench (wall #7c8ea8, bed #b4c2d4) without isolated dark dents
        const deepWalkStore = new BloodStore(game.scenes.get('scene1'));
        const deepHooks = new Hooks2(() => deepWalkStore);
        for (let k = 0; k < 14; k++) {
          deepWalkStore.add([deepWalkStore.createStain({
            t: STAIN.DROPLETS, x: 500 + (k % 4) * 35, y: 450 + Math.floor(k / 4) * 20, s: 100, a: 0.85, c: SC2, m: 2, lv: SL2.DRIFT_DEEP, e: 0
          })], { broadcast: false, persist: false });
        }
        deepHooks._trail.footprints({ id: 'lv5-walker', x: 450, y: 450, width: 1, height: 1, elevation: 0 }, { x: 650, y: 450 });
        const deepTrenches = deepWalkStore.stains.filter(s => s.m === 2 && s.t === STAIN.SMEAR);
        tintedLog.length = 0;
        const wallTestCv = new FakeCanvas(256, 256);
        const wallTestCtx = wallTestCv.getContext('2d');
        dRend._drawSnowCarvePass(wallTestCtx, deepTrenches[0], 'wall');
        const deepWallCol = tintedLog[0]?.c;
        dRend._drawSnowCarvePass(wallTestCtx, deepTrenches[0], 'bed');
        const deepBedCol = tintedLog[1]?.c;
        check(deepTrenches.length >= 6 && deepWallCol === '#5e7496' && deepBedCol === '#9eb0c8',
          `snow-deep-trench: проход по сугробу оставляет плотную органичную траншею без отдельных вмятин (stamps=${deepTrenches.length}, wall=${deepWallCol}, bed=${deepBedCol})`);
      } finally {
        BloodAtlas.tinted = origTinted;
      }

      // 3D trench and footprint relief on a tile overlay (roof/bridge with tid)
      const savedTiles = canvas.tiles.placeables;
      canvas.tiles.placeables = [{
        document: { id: 'snowBridge', x: 200, y: 200, width: 400, height: 400, elevation: 10, rotation: 0, alpha: 1 },
        mesh: Object.assign(new FakeObservable(), {
          width: 400, height: 400,
          scale: { x: 1, y: 1 },
          anchor: { x: 0.5, y: 0.5 },
          texture: { uuid: 'tex-bridge', width: 400, height: 400, orig: { width: 400, height: 400 }, frame: { x: 0, y: 0 }, baseTexture: { resource: { source: { _tag: 'bridgeSrc' } } } },
          _textureAlphaData: { minX: 0, minY: 0, maxX: 100, maxY: 100, width: 100, height: 100, data: new Uint8Array(10000).fill(255) }
        })
      }];
      try {
        const ovDrift = dStore.createStain({ t: STAIN.SPLAT, x: 200, y: 200, s: 130, a: 0.85, c: SC2, m: 2, lv: SL2.DRIFT, e: 10, tid: 'snowBridge' });
        const ovTrench = dStore.createStain({ t: STAIN.SMEAR, x: 200, y: 200, s: 120, a: 0.78, c: SSC2, m: 2, lv: 2, e: 10, tid: 'snowBridge' });
        dRend.rebuildFrom([ovDrift, ovTrench]);
        dRend.flush();
        const ovCarveDraws = dRend._scratchOverlayCarve?._log?.length ?? 0;
        check(ovCarveDraws >= 4 && dRend._overlays.get('snowBridge')?.sprite != null,
          `snow-tile-carve: 3D-траншея на тайле (tid) выпекается через послойный рельеф rim→wall→bed с маской снега (draws=${ovCarveDraws})`);
      } finally {
        canvas.tiles.placeables = savedTiles;
      }

      // Ice glaze and raised 3D rim along the outer edge of a fire-melted crater (meltSnowAt)
      const { meltSnowAt: melt2 } = await import(`${root}/plus/scripts/blood/snow.mjs`);
      const mStore = new BloodStore(game.scenes.get('scene1'));
      const rimStain = mStore.createStain({ t: STAIN.SPLAT, x: 690, y: 500, s: 120, a: 0.85, c: SC2, m: 2, lv: SL2.DRIFT_HIGH, e: 0 });
      mStore.add([rimStain], { broadcast: false, persist: false });
      melt2(mStore, 500, 500, 160, 0.8, { spawnSteam: false, surface: 0 });
      const meltedRim = mStore.stains[0];
      check(meltedRim && meltedRim.lv === SL2.DRIFT && meltedRim.c !== SC2 && meltedRim.x > 690,
        `snow-melt-rim: внешняя кромка оплавленного сугроба сохраняет 3D-валик (lv=${meltedRim?.lv}), получает ледяной глянец (${meltedRim?.c}) и отступает от эпицентра (x=${meltedRim?.x})`);

      // Building up snow height with the unified brush (1 -> 2 -> 3 -> 4 -> 5): a single LMB press (_stroke) paints exactly one level;
      // raising to the next level requires releasing LMB and clicking again over existing snow
      const bStore = new BloodStore(game.scenes.get('scene1'));
      const bBrush = new Brush2(() => bStore, () => dRend);
      settingsStore.set('bloodBrushMaterial', 2);
      settingsStore.set('bloodBrushType', 'splat');
      settingsStore.set('bloodBrushDensity', 3);
      settingsStore.set('bloodBrushSize', 110);
      const clickLevels = [];
      for (let click = 0; click < 5; click++) {
        bBrush._stroke = { lx: 400, ly: 400, travel: 0, defs: [], lastE: 0, moved: false };
        bBrush._stamp(400, 400, 0);
        bBrush._stamp(400, 400, 0); // holding LMB in place does not raise the level within the same stroke
        bStore.add(bBrush._stroke.defs, { broadcast: false, persist: false });
        clickLevels.push(bBrush._stroke.defs[bBrush._stroke.defs.length - 1].lv);
      }
      check(
        clickLevels.join(',') === '1,2,3,4,5',
        `snow-drift-levels: зажатия ЛКМ единой кистью последовательно проходят уровни lv=${clickLevels.join(' → ')}`
      );

      // A continuous brush stroke with 30px spacing maintains a single level across the entire stroke,
      // and each subsequent pass on top raises the level by +1 (1 -> 2 -> 3 -> 4 -> 5)
      bStore.clear({ broadcast: false, persist: false });
      const strokeLevels = [];
      for (let pass = 0; pass < 5; pass++) {
        bBrush._stroke = { lx: 200, ly: 200, travel: 0, defs: [], lastE: 0, moved: true };
        bBrush._stamp(200, 200, 0);
        bBrush._stamp(230, 200, 0);
        bBrush._stamp(260, 200, 0);
        bStore.add(bBrush._stroke.defs, { broadcast: false, persist: false });
        const expectedLv = pass + 1;
        if (bBrush._stroke.defs.every(d => d.lv === expectedLv)) strokeLevels.push(expectedLv);
      }
      check(
        strokeLevels.join(',') === '1,2,3,4,5',
        `snow-brush-stroke-levels: 5 последовательных мазков проходят уровни ${strokeLevels.join(' → ')}`
      );

      // Increasing snow brush size (size=260 and size=560) expands coverage area via an ensemble of wide domes,
      // without stretching individual stamp scale past the fast spatial index limit (s <= 230 <= FAST_MAX_S=256)
      bStore.clear({ broadcast: false, persist: false });
      settingsStore.set('bloodBrushSize', 260);
      bBrush._stroke = { lx: 500, ly: 500, travel: 0, defs: [], lastE: 0, moved: false };
      bBrush._stamp(500, 500, 0);
      const bigBrushDefs = bBrush._stroke.defs;
      const maxStainS = Math.max(...bigBrushDefs.map(d => d.s));
      const maxSpreadR = Math.max(...bigBrushDefs.map(d => Math.hypot(d.x - 500, d.y - 500)));
      check(bigBrushDefs.length >= 3 && maxStainS <= 230 && maxSpreadR >= 45,
        `snow-brush-area-scale: при size=260 кисть заполняет круг широкими куполами без кучной мелочи и без растяжения текстуры (count=${bigBrushDefs.length}, maxS=${Math.round(maxStainS)}, spreadR=${Math.round(maxSpreadR)})`);

      // Giant drift (size=560, direct level V Dune + Smooth skirt): lays down a soft outer skirt lv=1..2 and a monolithic core lv=5
      bStore.clear({ broadcast: false, persist: false });
      settingsStore.set('bloodBrushSize', 560);
      settingsStore.set('bloodBrushSnowDepth', 5);
      settingsStore.set('bloodBrushSnowSkirt', true);
      bBrush._stroke = { lx: 500, ly: 500, travel: 0, defs: [], lastE: 0, moved: false };
      bBrush._stamp(500, 500, 0);
      const giantDefs = bBrush._stroke.defs;
      const giantMaxS = Math.max(...giantDefs.map(d => d.s));
      const giantSpreadR = Math.max(...giantDefs.map(d => Math.hypot(d.x - 500, d.y - 500)));
      const hasApron1 = giantDefs.some(d => d.lv === SL2.LIGHT);
      const hasApron2 = giantDefs.some(d => d.lv === SL2.MEDIUM);
      const hasCore5 = giantDefs.some(d => d.lv === SL2.DRIFT_DEEP);
      check(
        giantDefs.length >= 12 && giantMaxS <= 360 && giantSpreadR >= 180 && hasApron1 && hasApron2 && hasCore5,
        `snow-brush-giant-drift: гигантская кисть (size=560, lv=5 + откос) строит монолитный бархан с юбкой lv=1..2 и ядром lv=5 (count=${giantDefs.length}, maxS=${Math.round(giantMaxS)}, spreadR=${Math.round(giantSpreadR)})`
      );
      settingsStore.set('bloodBrushSnowDepth', 0);
      settingsStore.set('bloodBrushSnowSkirt', true);

      // Alt + LMB (altLower): smoothly shaves snow by exactly -1 level per stroke (3 → 2 → 1 → removed) and supports CTRL+Z
      const { wireBloodUndo: wireUndoSnow, undoLastBloodOp: undoSnowOp } = await import('./undo.mjs');
      wireUndoSnow(() => ({ store: bStore, renderer: dRend }));
      bStore.clear({ broadcast: false, persist: false });
      settingsStore.set('bloodBrushSize', 160);
      settingsStore.set('bloodBrushSnowDepth', 3);
      settingsStore.set('bloodBrushSnowSkirt', false);
      bBrush._stroke = { lx: 500, ly: 500, travel: 0, defs: [], lastE: 0, moved: false };
      bBrush._stamp(500, 500, 0);
      bBrush._commitPending();
      const afterPaintLv = Math.max(0, ...bStore.stains.map(s => s.lv || 0));
      const demoteSteps = [];
      for (let step = 0; step < 3; step++) {
        bBrush._stroke = { lx: 500, ly: 500, travel: 0, defs: [], lastE: 0, moved: false, altLower: true };
        bBrush._stamp(500, 500, 0);
        bBrush._stamp(500, 500, 0); // repeating inside the same stroke does not shave a second time
        bBrush._commitPending();
        demoteSteps.push(bStore.stains.length ? Math.max(...bStore.stains.map(s => s.lv || 0)) : 0);
      }
      undoSnowOp(); // undo the last shave step (0 → 1)
      const afterUndoLv = bStore.stains.length ? Math.max(...bStore.stains.map(s => s.lv || 0)) : 0;
      check(
        afterPaintLv === 3 && demoteSteps.join(',') === '2,1,0' && afterUndoLv === 1,
        `snow-brush-alt-lower-undo: Alt+ЛКМ срезает уровни по одному (3 → ${demoteSteps.join(' → ')}), а CTRL+Z возвращает уровень (${afterUndoLv})`
      );
      settingsStore.set('bloodBrushSnowDepth', 0);
      settingsStore.set('bloodBrushSnowSkirt', true);

      // World-space seamless snow grain pattern (BloodAtlas.snowWorldPattern): unstretched 512x512 tile
      const patProbe = BloodAtlas.snowWorldPattern({
        createPattern: (tile, rep) => ({ tile, rep, setTransform: () => {} })
      });
      check(
        patProbe && patProbe.rep === 'repeat' && patProbe.tile?.width === 512 && patProbe.tile?.height === 512,
        `snow-world-pattern: мировой тайл кристаллического зерна снега 512x512 инициализируется для бесшовного 1:1 наложения`
      );

      // On level 1 (light frost), walking leaves individual boot prints (FOOTPRINT) without carving a trench (SMEAR);
      // starting from level 2 (MEDIUM+), walking carves physical snow depressions (SMEAR)!
      bStore.clear({ broadcast: false, persist: false });
      settingsStore.set('bloodBrushSize', 260);
      bBrush._stroke = { lx: 500, ly: 500, travel: 0, defs: [], lastE: 0, moved: false };
      bBrush._stamp(500, 500, 0);
      bStore.add(bBrush._stroke.defs, { broadcast: false, persist: false });
      const frostMaxLv = Math.max(...bStore.stains.map(d => d.lv || 1));
      const dropletHooks = new Hooks2(() => bStore);
      dropletHooks._trail.footprints({ id: 'droplet-walker', x: 380, y: 450, width: 1, height: 1, elevation: 0 }, { x: 620, y: 450 });
      const dropletPrints = bStore.stains.filter(s => s.m === 2 && s.t === STAIN.FOOTPRINT);
      const dropletTrenches = bStore.stains.filter(s => s.m === 2 && s.t === STAIN.SMEAR);
      // Now add level 2 snow on top and walk again -> physical depressions (SMEAR) appear!
      bBrush._stroke = { lx: 500, ly: 500, travel: 0, defs: [], lastE: 0, moved: false };
      bBrush._stamp(500, 500, 0);
      bStore.add(bBrush._stroke.defs, { broadcast: false, persist: false });
      const lv2Max = Math.max(...bStore.stains.map(d => d.lv || 1));
      dropletHooks._trail.footprints({ id: 'droplet-walker-lv2', x: 380, y: 500, width: 1, height: 1, elevation: 0 }, { x: 620, y: 500 });
      const lv2Trenches = bStore.stains.filter(s => s.m === 2 && s.t === STAIN.SMEAR);
      check(frostMaxLv === SL2.LIGHT && dropletPrints.length >= 2 && dropletTrenches.length === 0 && lv2Max === SL2.MEDIUM && lv2Trenches.length >= 2,
        `snow-brush-droplet-footprints: на lv=1 только следы ног (${dropletPrints.length}) без траншеи (${dropletTrenches.length}), с lv=2 физические продавливания (${lv2Trenches.length})`);
      settingsStore.set('bloodBrushSize', 110);

      // Snow SPLAT (m=2) does not draw tiny liquid-blood satellite droplets (nDrops=0)
      const splatSt3 = dStore.createStain({ t: STAIN.SPLAT, x: 300, y: 300, s: 120, a: 0.85, c: SC2, m: 2, lv: SL2.DRIFT });
      dRend.rebuildFrom([splatSt3]);
      dRend.flush();
      const splatDraws3 = dRend.chunks.get('0|0,0')?.canvas._log.length ?? 0;
      check(splatDraws3 === 4, `snow-splat-no-beads: снежный SPLAT (lv=3) рисует ровно 4 слоя купола без мелких жидких брызг (${splatDraws3})`);

      // Exiting deep/medium snow (lv >= 2) into light frost (lv = 1): blends for 1 boundary step, then places footprints (FOOTPRINT)
      const transStore = new BloodStore(game.scenes.get('scene1'));
      const transHooks = new Hooks2(() => transStore);
      transStore.add([
        transStore.createStain({ t: STAIN.SPLAT, x: 140, y: 500, s: 140, a: 0.85, c: SC2, m: 2, lv: SL2.MEDIUM, e: 0 }),
        transStore.createStain({ t: STAIN.DROPLETS, x: 260, y: 500, s: 120, a: 0.85, c: SC2, m: 2, lv: SL2.LIGHT, e: 0 }),
        transStore.createStain({ t: STAIN.DROPLETS, x: 360, y: 500, s: 120, a: 0.85, c: SC2, m: 2, lv: SL2.LIGHT, e: 0 }),
        transStore.createStain({ t: STAIN.DROPLETS, x: 460, y: 500, s: 120, a: 0.85, c: SC2, m: 2, lv: SL2.LIGHT, e: 0 })
      ], { broadcast: false, persist: false });
      transHooks._trail.footprints({ id: 'trans-walker', x: 80, y: 450, width: 1, height: 1, elevation: 0 }, { x: 460, y: 450 });
      const transEarlyTrenches = transStore.stains.filter(s => s.m === 2 && s.t === STAIN.SMEAR && s.x <= 240);
      const transPrints = transStore.stains.filter(s => s.m === 2 && s.t === STAIN.FOOTPRINT && s.x >= 280);
      const transLateTrenches = transStore.stains.filter(s => s.m === 2 && s.t === STAIN.SMEAR && s.x >= 320);
      check(transEarlyTrenches.length >= 1 && transPrints.length >= 2 && transLateTrenches.length === 0,
        `snow-level-transition: при выходе из снега lv>=2 в иней lv=1 продавливания (${transEarlyTrenches.length}) сменяются следами ног (prints=${transPrints.length}, lateTrenches=${transLateTrenches.length})`);
      dRend.destroy();
    }

    // (3) Gradually burying old trodden paths under fresh snow (via brush and snowfall)
    {
      const rStore = new BloodStore(game.scenes.get('scene1'));
      const rRend = new BloodRenderer({ scale: 0.5 });
      rStore.setRenderer(rRend);
      const trench = rStore.createStain({ t: STAIN.SMEAR, x: 500, y: 500, s: 140, a: 0.78, c: SSC2, m: 2, e: 0 });
      const print = rStore.createStain({ t: STAIN.FOOTPRINT, x: 520, y: 500, s: 45, a: 0.78, c: SSC2, m: 2, e: 0 });
      rStore.add([trench, print], { broadcast: false, persist: false });

      // 1st snowfall/brush pass: the path fades and narrows, but remains visible
      bury2(rStore, 500, 500, 120, 0, 0.85);
      const trenchMid = rStore.stains.find(s => s.i === trench.i);
      check(trenchMid && trenchMid.a < 0.78 && trenchMid.s < 140,
        `snow-bury-tracks: первый слой нового снега частично засыпает протоптанную дорогу (a: 0.78 -> ${trenchMid?.a}, s: 140 -> ${trenchMid?.s})`);

      // Painting over the old path with the brush gradually buries it completely
      const rBrush = new Brush2(() => rStore, () => rRend);
      settingsStore.set('bloodBrushMaterial', 2);
      settingsStore.set('bloodBrushType', 'splat');
      settingsStore.set('bloodBrushSize', 120);
      rBrush._stroke = { lx: 500, ly: 500, travel: 0, defs: [], lastE: 0, moved: false };
      rBrush._stamp(500, 500, 0);
      rBrush._stamp(500, 500, 0);
      const remainingTracks = rStore.stains.filter(s => s.i === trench.i || s.i === print.i);
      check(remainingTracks.length === 0,
        `snow-bury-tracks: новый снег полностью засыпал и стёр старую протоптанную дорогу (осталось следов: ${remainingTracks.length})`);

      // Snow on a roof (e=20) MUST NOT bury footprints on the floor (e=0) underneath that roof
      rStore.clear({ broadcast: false, persist: false });
      const floorPrint = rStore.createStain({ t: STAIN.FOOTPRINT, x: 150, y: 150, s: 45, a: 0.78, c: SSC2, m: 2, e: 0 });
      const roofPrint = rStore.createStain({ t: STAIN.FOOTPRINT, x: 150, y: 150, s: 45, a: 0.78, c: SSC2, m: 2, e: 20, tid: 'roofBury' });
      rStore.add([floorPrint, roofPrint], { broadcast: false, persist: false });
      const savedScBury = canvas.scene;
      canvas.scene = { id: 'scene1', weather: 'snow', width: 200, height: 200, getFlag: () => null, setFlag: async () => {} };
      canvas.tiles.placeables = [{
        document: { id: 'roofBury', x: 0, y: 0, width: 300, height: 300, elevation: 20, alpha: 1, texture: { alphaThreshold: 0 } },
        mesh: { containsCanvasPoint: () => true, _textureAlphaData: { data: [255] } },
        bounds: { contains: () => true }
      }];
      const roofSnow = new SnowAcc2(() => rStore);
      try {
        roofSnow._state = { t: 1000, frac: 0, q: 20, thawFrac: 0, thawQ: 0, lastElapsed: 3600 };
        roofSnow._drain();
        const floorAfter = rStore.stains.find(s => s.i === floorPrint.i);
        const roofAfter = rStore.stains.find(s => s.i === roofPrint.i);
        check(floorAfter && floorAfter.a === 0.78 && floorAfter.s === 45 && (!roofAfter || roofAfter.a < 0.78),
          'snow-bury-tracks: снег на крыше (e=20) засыпает следы на крыше, не трогая следы на полу (e=0) под ней');
      } finally {
        roofSnow.dispose();
        canvas.tiles.placeables = [];
        canvas.scene = savedScBury;
      }
      rRend.destroy();
    }

    // (4) Melting snow with fire spells in Foundry VTT v14 + dnd5e 6.0.0
    {
      const fStore = new BloodStore(game.scenes.get('scene1'));
      const fHooks = new Hooks2(() => fStore);

      // 4a. Large AoE Fireball in dnd5e 6.0.0 (flags.dnd5e.activity with DamageData.types = Set(['fire']), WITHOUT flags.core.MeasuredTemplate):
      //     clears snow at the epicenter, near the circle rim (dist=160 for radius=200), and trodden trenches!
      fStore.add([
        fStore.createStain({ t: STAIN.SPLAT, x: 500, y: 500, s: 140, a: 0.85, c: SC2, m: 2, lv: SL2.DRIFT_DEEP }),
        fStore.createStain({ t: STAIN.SPLAT, x: 660, y: 500, s: 120, a: 0.85, c: SC2, m: 2, lv: SL2.DRIFT }),
        fStore.createStain({ t: STAIN.SMEAR, x: 580, y: 500, s: 140, a: 0.78, c: SSC2, m: 2 }),
        fStore.createStain({ t: STAIN.SPLAT, x: 950, y: 500, s: 120, a: 0.85, c: SC2, m: 2, lv: SL2.DRIFT })
      ], { broadcast: false, persist: false });

      const prevUuid = globalThis.fromUuidSync;
      globalThis.fromUuidSync = (uuid) => {
        if (uuid === 'Actor.wiz.Item.fb.Activity.cast') {
          return {
            name: 'Cast',
            damage: { parts: [{ types: new Set(['fire']) }] },
            item: { name: 'Огненный шар', system: {} }
          };
        }
        return null;
      };
      fHooks._onCreateRegion({
        shapes: [{ type: 'circle', x: 500, y: 500, radius: 200 }],
        flags: { dnd5e: { activity: 'Actor.wiz.Item.fb.Activity.cast', spellLevel: 3 } }
      });
      globalThis.fromUuidSync = prevUuid;
      const beforeRollFb = fStore.stains.filter(s => s.m === 2).length;
      fHooks._onRollDamage([{ options: { type: 'fire' } }], { subject: { uuid: 'Actor.wiz.Item.fb.Activity.cast' } });
      const remAfterFb = fStore.stains.filter(s => s.m === 2);
      check(beforeRollFb === 4 && remAfterFb.length === 1 && remAfterFb[0].x === 950,
        `snow-fire-v14: AoE-регион dnd5e 6.0.0 ждёт броска урона (до броска=${beforeRollFb}) и после броска удаляет снег и траншеи в радиусе 200px (осталось вне круга: ${remAfterFb.length})`);

      // 4b. MeasuredTemplateDocument (createMeasuredTemplate) for a cone of fire ("Burning Hands")
      //     + verifying trigger on 'damage' ChatMessage creation (as rolled by a player)
      fStore.clear({ broadcast: false, persist: false });
      fStore.add([
        fStore.createStain({ t: STAIN.SPLAT, x: 600, y: 500, s: 110, a: 0.85, c: SC2, m: 2, lv: SL2.DRIFT })
      ], { broadcast: false, persist: false });
      fHooks._onCreateMeasuredTemplate({
        t: 'cone',
        x: 500,
        y: 500,
        distance: 15, // 15 ft = 300 px
        direction: 0,
        angle: 53.13,
        name: 'Огненные ладони',
        flags: { dnd5e: { spellLevel: 1, item: 'Actor.wiz.Item.bh' } }
      });
      const beforeConeRoll = fStore.stains.filter(s => s.m === 2).length;
      // Spell usage card (type: 'use') MUST NOT clear snow
      fHooks._onCreateChatMessage({ type: 'use', system: { item: { uuid: 'Actor.wiz.Item.bh', name: 'Огненные ладони' } } });
      const afterUseCard = fStore.stains.filter(s => s.m === 2).length;
      // Damage roll message (type: 'damage') melts snow
      fHooks._onCreateChatMessage({
        type: 'damage',
        rolls: [{ options: { type: 'fire' } }],
        system: { item: { uuid: 'Actor.wiz.Item.bh', name: 'Огненные ладони' } }
      });
      check(beforeConeRoll === 1 && afterUseCard === 1 && fStore.stains.filter(s => s.m === 2).length === 0,
        'snow-fire-v14: шаблон MeasuredTemplate (конус «Огненные ладони») не стирает снег на карточке use, а растапливает после сообщения броска урона (type="damage")');

      // 4c. Targeted fire damage in dnd5e 6.0.0 (`types: new Set(['fire'])`) melts snow under the target even when absorbed by temporary HP
      fStore.add([
        fStore.createStain({ t: STAIN.SPLAT, x: 550, y: 550, s: 110, a: 0.85, c: SC2, m: 2, lv: SL2.DRIFT })
      ], { broadcast: false, persist: false });
      const fireTargetActor = { id: 'act-ft', uuid: 'Actor.ft', system: { attributes: { hp: { value: 30, max: 30, temp: 15 } } } };
      const fireTargetTok = {
        id: 'tok-ft', center: { x: 550, y: 550 }, actor: fireTargetActor,
        document: { id: 'tok-ft', x: 500, y: 500, width: 1, height: 1, elevation: 0, actor: fireTargetActor, scene: canvas.scene }
      };
      fireTargetActor.getActiveTokens = () => [fireTargetTok];
      fHooks._interactSnowOnDamage(fireTargetTok, 'fire', 0.8);
      check(fStore.stains.filter(s => s.m === 2).length === 0,
        'snow-fire-v14: направленное огненное заклинание растопило снег под целью');

      // 4d. midi-qol 3D Fireball sphere regression (`elevation: { bottom: -20, top: 20 }`):
      //     previously `Number(region.elevation?.bottom)` yielded `-20` and `elevationMatches(0, -20)` returned `false`,
      //     preventing ground snow (e=0) from melting at all! Also verifies firing strictly on `midi-qol.DamageRollComplete`.
      fStore.clear({ broadcast: false, persist: false });
      fStore.add([
        fStore.createStain({ t: STAIN.SPLAT, x: 500, y: 500, s: 150, a: 0.9, c: SC2, m: 2, lv: SL2.DRIFT_DEEP, e: 0 }),
        fStore.createStain({ t: STAIN.SPLAT, x: 720, y: 500, s: 160, a: 0.9, c: SC2, m: 2, lv: SL2.DRIFT_HIGH, e: 0 }), // edge: dist=220 <= 200 + 160*0.18
        fStore.createStain({ t: STAIN.SPLAT, x: 500, y: 500, s: 120, a: 0.85, c: SC2, m: 2, lv: SL2.DRIFT, e: 10 }),     // balcony within [-20..20]
        fStore.createStain({ t: STAIN.SPLAT, x: 500, y: 500, s: 120, a: 0.85, c: SC2, m: 2, lv: SL2.DRIFT, e: 35 })      // roof above sphere (>20)
      ], { broadcast: false, persist: false });
      fHooks._onCreateRegion({
        id: 'reg-midi-fb-ground',
        uuid: 'Scene.scene1.Region.reg-midi-fb-ground',
        name: 'Огненный шар',
        elevation: { bottom: -20, top: 20, topInclusive: true },
        shapes: [{ type: 'circle', x: 500, y: 500, radius: 200 }],
        flags: {
          dnd5e: { spellLevel: 3 },
          'midi-qol': { activityTemplate: true }
        }
      });
      const countBeforeMidiRoll = fStore.stains.filter(s => s.m === 2).length;
      fHooks._onMidiDamageRollComplete({
        templateUuids: ['Scene.scene1.Region.reg-midi-fb-ground'],
        damageDetail: [{ value: 28, type: 'fire' }]
      });
      const remMidiFb = fStore.stains.filter(s => s.m === 2);
      check(countBeforeMidiRoll === 4 && remMidiFb.length === 1 && remMidiFb[0].e === 35,
        `snow-fire-midi-3d: Огненный шар с 3D-высотой midi-qol {bottom:-20, top:20} ждёт броска (до=${countBeforeMidiRoll}) и после DamageRollComplete растопил снег на земле (e=0), краевой сугроб и балкон (e=10), не тронув крышу (e=35, осталось=${remMidiFb.length})`);

      // 4e. Fireball cast by a flying caster at 30 ft elevation (`midi-qol` sets `{ bottom: 10, top: 50 }`):
      //     template is placed on the ground (surfE=0), and after updateChatMessage with `flags['midi-qol'].damageDetail`, ground snow (e=0) melts!
      fStore.clear({ broadcast: false, persist: false });
      fStore.add([
        fStore.createStain({ t: STAIN.SPLAT, x: 500, y: 500, s: 140, a: 0.85, c: SC2, m: 2, lv: SL2.DRIFT_DEEP, e: 0 })
      ], { broadcast: false, persist: false });
      fHooks._onCreateRegion({
        id: 'reg-midi-fb-flying',
        uuid: 'Scene.scene1.Region.reg-midi-fb-flying',
        name: 'Fireball',
        elevation: { bottom: 10, top: 50 },
        shapes: [{ type: 'circle', x: 500, y: 500, radius: 200 }],
        flags: { 'midi-qol': { activityTemplate: true } }
      });
      const beforeFlyingCardUpdate = fStore.stains.filter(s => s.m === 2).length;
      fHooks._onUpdateChatMessage(
        { flags: { 'midi-qol': { templateUuids: ['Scene.scene1.Region.reg-midi-fb-flying'] } }, system: {} },
        { flags: { 'midi-qol': { type: 3, damageDetail: [{ value: 24, type: 'fire' }] } } }
      );
      check(beforeFlyingCardUpdate === 1 && fStore.stains.filter(s => s.m === 2).length === 0,
        'snow-fire-flying-caster: Огненный шар от летающего кастера ({bottom:10, top:50}) растапливает снег на земле (e=0) после обновления карточки броском урона');

      // 4f. Default Foundry v14 RegionDocument with `{ bottom: null, top: null }` + cancellation check (deleting region before damage roll)
      fStore.clear({ broadcast: false, persist: false });
      fStore.add([
        fStore.createStain({ t: STAIN.SPLAT, x: 500, y: 500, s: 120, a: 0.85, c: SC2, m: 2, lv: SL2.DRIFT, e: 0 }),
        fStore.createStain({ t: STAIN.SPLAT, x: 500, y: 500, s: 120, a: 0.85, c: SC2, m: 2, lv: SL2.DRIFT, e: 15 })
      ], { broadcast: false, persist: false });
      const cancelledReg = {
        id: 'reg-cancelled',
        name: 'Огненный шар',
        elevation: { bottom: null, top: null },
        shapes: [{ type: 'circle', x: 500, y: 500, radius: 200 }],
        flags: { dnd5e: { spellLevel: 3 } }
      };
      fHooks._onCreateRegion(cancelledReg);
      fHooks._onDeleteAoETemplate(cancelledReg); // cancelled/deleted template before damage roll
      fHooks._onRollDamage([{ options: { type: 'fire' } }]);
      const afterCancelledRoll = fStore.stains.filter(s => s.m === 2).length;

      fHooks._onCreateRegion({
        id: 'reg-unbounded-null',
        name: 'Огненный шар',
        elevation: { bottom: null, top: null },
        shapes: [{ type: 'circle', x: 500, y: 500, radius: 200 }],
        flags: { dnd5e: { spellLevel: 3 } }
      });
      fHooks._onRollDamage([{ options: { type: 'fire' } }]);
      check(afterCancelledRoll === 2 && fStore.stains.filter(s => s.m === 2).length === 0,
        'snow-fire-unbounded: удалённый до броска шаблон снег не трогает, а активный с {bottom:null, top:null} после броска растапливает снег на всех высотах (e=0 и e=15)');

      // 4g. Resilience against `fromUuidSync` throwing on embedded compendium Activity UUIDs +
      //     support for Foundry v14 `LineShapeData` (`length` + `width`) and `EmanationShapeData` (`base: { type: 'token', ... }`)
      fStore.clear({ broadcast: false, persist: false });
      fStore.add([
        fStore.createStain({ t: STAIN.SPLAT, x: 650, y: 500, s: 100, a: 0.85, c: SC2, m: 2, lv: SL2.DRIFT }), // along line ray (500,500)->(900,500)
        fStore.createStain({ t: STAIN.SPLAT, x: 200, y: 200, s: 100, a: 0.85, c: SC2, m: 2, lv: SL2.DRIFT })  // at emanation center (200,200)
      ], { broadcast: false, persist: false });
      const prevUuid2 = globalThis.fromUuidSync;
      globalThis.fromUuidSync = (uuid, opts) => {
        if (uuid.includes('.Activity.') && (!opts || opts.strict !== false)) {
          throw new Error('Compendium embedded UUID not supported in strict fromUuidSync');
        }
        if (uuid === 'Compendium.dnd5e.spells24.Item.agn') {
          return { name: "Aganazzar's Scorcher", system: { damage: { base: { types: new Set(['fire']) } } } };
        }
        return null;
      };
      fHooks._onCreateRegion({
        id: 'reg-v14-line-emanation',
        elevation: { bottom: null, top: null },
        shapes: [
          { type: 'line', x: 500, y: 500, length: 400, width: 100, rotation: 0 },
          { type: 'emanation', radius: 150, base: { type: 'token', x: 200, y: 200, width: 1, height: 1, anchorX: 0.5, anchorY: 0.5 } }
        ],
        flags: { dnd5e: { activity: 'Compendium.dnd5e.spells24.Item.agn.Activity.cast' } }
      });
      globalThis.fromUuidSync = prevUuid2;
      fHooks._onRollDamage([{ options: { type: 'fire' } }], { subject: { uuid: 'Compendium.dnd5e.spells24.Item.agn.Activity.cast' } });
      check(fStore.stains.filter(s => s.m === 2).length === 0,
        'snow-fire-v14-shapes: LineShapeData (length/width), EmanationShapeData (base) и fallback Compendium Activity UUID полностью растопили снег после броска урона');
    }

    // (5) Token movementActions: teleport and jump on snow
    {
      const mStore = new BloodStore(game.scenes.get('scene1'));
      const mHooks = new Hooks2(() => mStore);

      // 5a. Teleport: snow dents appear ONLY where the token stood (550,550) and where it landed (950,550),
      //     leaving the midpoint (750,550) completely untouched
      for (let gx = 550; gx <= 950; gx += 100) {
        mStore.add([
          mStore.createStain({ t: STAIN.SPLAT, x: gx, y: 550, s: 150, a: 0.82, c: SC2, m: 2, lv: SL2.DRIFT })
        ], { broadcast: false, persist: false });
      }
      mHooks._trail.footprints(
        { id: 'tp-snow', x: 500, y: 500, width: 1, height: 1, elevation: 0, movementAction: 'teleport', actor: { system: { attributes: { hp: { value: 50, max: 50 } } } } },
        { x: 900, y: 500 }
      );
      const tpDents = mStore.stains.filter(s => s.m === 2 && s.t === STAIN.SMEAR && s.c !== SC2);
      const hasStartDent = tpDents.some(s => Math.abs(s.x - 550) <= 5);
      const hasEndDent = tpDents.some(s => Math.abs(s.x - 950) <= 5);
      const hasMidDent = tpDents.some(s => s.x > 600 && s.x < 900);
      check(tpDents.length === 2 && hasStartDent && hasEndDent && !hasMidDent,
        `snow-movement-teleport: при телепорте вмятины созданы только в точке старта (550) и финиша (950), середина не тронута (dents=${tpDents.map(s => s.x).join(',')})`);

      // 5b. Jump (movementAction === 'jump'): dents at takeoff origin (550) + push-off slightly forward (>550),
      //     plus landing center (950) + approach skid (<950), with an untouched air gap in the middle (660..840)
      mStore.clear({ broadcast: false, persist: false });
      for (let gx = 550; gx <= 950; gx += 100) {
        mStore.add([
          mStore.createStain({ t: STAIN.SPLAT, x: gx, y: 550, s: 150, a: 0.82, c: SC2, m: 2, lv: SL2.DRIFT })
        ], { broadcast: false, persist: false });
      }
      mHooks._trail.footprints(
        { id: 'jump-snow', x: 500, y: 500, width: 1, height: 1, elevation: 0, movementAction: 'jump', actor: { system: { attributes: { hp: { value: 50, max: 50 } } } } },
        { x: 900, y: 500 }
      );
      const jumpDents = mStore.stains.filter(s => s.m === 2 && s.t === STAIN.SMEAR && s.c !== SC2);
      const hasTakeoffOrigin = jumpDents.some(s => Math.abs(s.x - 550) <= 5);
      const hasTakeoffPush = jumpDents.some(s => s.x > 565 && s.x <= 610);
      const hasLandingSkid = jumpDents.some(s => s.x >= 890 && s.x < 935);
      const hasLandingCenter = jumpDents.some(s => Math.abs(s.x - 950) <= 5);
      const hasAirGap = !jumpDents.some(s => s.x > 620 && s.x < 880);
      check(jumpDents.length === 4 && hasTakeoffOrigin && hasTakeoffPush && hasLandingSkid && hasLandingCenter && hasAirGap,
        `snow-movement-jump: при прыжке созданы вмятины отталкивания (550 + вперёд) и приземления (со стороны прилёта + 950) с разрывом в воздухе (${jumpDents.map(s => s.x).join(',')})`);

      // 5c. Real Foundry VTT v14 drag/keyboard payload (`options.method = 'dragging'`,
      //     `options._movement[id].method = 'dragging'`, `options._movement[id].passed.waypoints = [{action: 'blink'}]`):
      //     `method: 'dragging'` MUST NOT shadow `wp.action` or `doc.movementAction`!
      mStore.clear({ broadcast: false, persist: false });
      for (let gx = 550; gx <= 950; gx += 100) {
        mStore.add([
          mStore.createStain({ t: STAIN.SPLAT, x: gx, y: 550, s: 150, a: 0.82, c: SC2, m: 2, lv: SL2.DRIFT })
        ], { broadcast: false, persist: false });
      }
      const v14BlinkDoc = {
        id: 'tp-v14-drag', x: 500, y: 500, width: 1, height: 1, elevation: 0,
        movementAction: 'blink',
        scene: canvas.scene,
        actor: { system: { attributes: { hp: { value: 50, max: 50 } } } }
      };
      mHooks._onPreUpdateToken(
        v14BlinkDoc,
        { x: 900, y: 500, _movementHistory: [{ x: 500, y: 500, action: 'walk' }, { x: 900, y: 500, action: 'blink', teleport: true }] },
        {
          method: 'dragging',
          movement: { 'tp-v14-drag': { method: 'dragging', waypoints: [{ x: 500, y: 500, action: 'walk' }, { x: 900, y: 500, action: 'blink' }] } },
          _movement: { 'tp-v14-drag': { method: 'dragging', passed: { waypoints: [{ x: 500, y: 500, action: 'walk' }, { x: 900, y: 500, action: 'blink', teleport: true }] } } }
        }
      );
      const v14BlinkDents = mStore.stains.filter(s => s.m === 2 && s.t === STAIN.SMEAR && s.c !== SC2);
      check(v14BlinkDents.length === 2 && !v14BlinkDents.some(s => s.x > 600 && s.x < 900),
        `snow-movement-v14-drag-blink: реальный payload Foundry v14 с method='dragging' корректно распознаёт blink/teleport (${v14BlinkDents.map(s => s.x).join(',')})`);

      // 5d. Real Foundry VTT v14 keyboard/drag jump payload (`method: 'keyboard'`, `doc.movementAction = 'jump'`)
      mStore.clear({ broadcast: false, persist: false });
      for (let gx = 550; gx <= 950; gx += 100) {
        mStore.add([
          mStore.createStain({ t: STAIN.SPLAT, x: gx, y: 550, s: 150, a: 0.82, c: SC2, m: 2, lv: SL2.DRIFT })
        ], { broadcast: false, persist: false });
      }
      const v14JumpDoc = {
        id: 'jump-v14-kbd', x: 500, y: 500, width: 1, height: 1, elevation: 0,
        movementAction: 'jump',
        scene: canvas.scene,
        actor: { system: { attributes: { hp: { value: 50, max: 50 } } } }
      };
      mHooks._onPreUpdateToken(
        v14JumpDoc,
        { x: 900, y: 500 },
        {
          method: 'keyboard',
          movement: { 'jump-v14-kbd': { method: 'keyboard', waypoints: [{ x: 900, y: 500, action: 'jump' }] } },
          _movement: { 'jump-v14-kbd': { method: 'keyboard', passed: { waypoints: [{ x: 900, y: 500, action: 'jump' }] } } }
        }
      );
      const v14JumpDents = mStore.stains.filter(s => s.m === 2 && s.t === STAIN.SMEAR && s.c !== SC2);
      check(v14JumpDents.length === 4 && !v14JumpDents.some(s => s.x > 620 && s.x < 880),
        `snow-movement-v14-kbd-jump: реальный payload Foundry v14 с method='keyboard' корректно распознаёт jump (${v14JumpDents.map(s => s.x).join(',')})`);

      // 5e. 2.5D token movement animation (token-movement.mjs): jump, fly, walk, parabolic arc, Squash & Stretch,
      //     non-linear horizontal pacing (crouch and landing holds), ground shadow, and RenderFlags
      const JA = await import(`${root}/scripts/animations/token-movement.mjs`);
      const fCrouch = JA.computeJumpFrame(0.08, { dx: 300, dy: 0, gridSize: 100, tokenSize: 100 });
      const fApex = JA.computeJumpFrame(0.48, { dx: 300, dy: 0, gridSize: 100, tokenSize: 100 });
      const fLand = JA.computeJumpFrame(0.89, { dx: 300, dy: 0, gridSize: 100, tokenSize: 100 });
      const fRebound = JA.computeJumpFrame(0.95, { dx: 300, dy: 0, gridSize: 100, tokenSize: 100 });
      check(
        fCrouch.scaleX > 1.10 && fCrouch.scaleY < 0.90 && fCrouch.flightProgress < 0.025 &&
        fApex.offsetY < -85 && fApex.scaleX > 1.20 && fApex.shadowScale < 0.68 &&
        fLand.scaleX > 1.10 && fLand.scaleY < 0.90 && fLand.flightProgress === 1 &&
        fRebound.scaleY > 1.01 && fRebound.flightProgress === 1,
        `jump-anim: C2-гладкие фазы приседа на месте (${fCrouch.scaleX.toFixed(2)}×${fCrouch.scaleY.toFixed(2)}, prog=${fCrouch.flightProgress.toFixed(3)}), зенита (offsetY=${Math.round(fApex.offsetY)}, scale=${fApex.scaleX.toFixed(2)}), амортизации посадки (${fLand.scaleX.toFixed(2)}×${fLand.scaleY.toFixed(2)}) и отскока (${fRebound.scaleY.toFixed(2)}) корректны`
      );

      class FakeTokenClass {
        constructor() {
          this.document = { id: 'jt1', x: 100, y: 200, width: 1, height: 1, elevation: 0, rotation: 0, lockRotation: false, movementAction: 'jump' };
          this.w = 100;
          this.h = 100;
          this.visible = true;
          this.transform = {};
          this.mesh = {
            destroyed: false,
            transform: {},
            position: { x: 150, y: 250, set(nx, ny) { this.x = nx; this.y = ny; } },
            scale: { x: 0.8, y: 0.8, set(sx, sy) { this.x = sx; this.y = sy; } },
            angle: 0
          };
          this.renderFlags = { set() {} };
        }
        get center() { return { x: this.document.x + 50, y: this.document.y + 50 }; }
        _getAnimationDuration(from, to) { return 1000; }
        _prepareAnimation(from, changes, context, options) { return []; }
        _refreshPosition() { this.mesh.position.set(this.center.x, this.center.y); }
        _refreshMeshSizeAndScale() { this.mesh.scale.set(0.8, 0.8); }
        _refreshRotation() { this.mesh.angle = this.document.rotation; }
        _onDelete() {}
      }
      globalThis.CONFIG = globalThis.CONFIG || {};
      globalThis.CONFIG.Token = { ...(globalThis.CONFIG.Token || {}), objectClass: FakeTokenClass };
      JA.installJumpAnimationPatch(FakeTokenClass);
      const fakeTok = new FakeTokenClass();
      const jumpDur = fakeTok._getAnimationDuration({ x: 100, y: 200 }, { x: 400, y: 200 }, { action: 'jump' });
      const walkDur = fakeTok._getAnimationDuration({ x: 100, y: 200 }, { x: 400, y: 200 }, { action: 'walk' });
      const walkKb3Dur = fakeTok._getAnimationDuration({ x: 100, y: 200 }, { x: 400, y: 200 }, { action: 'walk', method: 'keyboard' });
      check(jumpDur >= 430 && jumpDur < 800 && walkDur !== jumpDur && walkDur === walkKb3Dur && walkDur === 930,
        `jump-anim: длительность прыжка (${jumpDur} мс) считается отдельно от обычной ходьбы (${walkDur} мс, мышь === WASD)`);

      const animCtx = { duration: jumpDur, time: 0, preAnimate: [], onAnimate: [], postAnimate: [] };
      fakeTok._prepareAnimation({ x: 100, y: 200, width: 1, height: 1 }, { x: 400, y: 200 }, animCtx, { action: 'jump' });
      for (const fn of animCtx.preAnimate) fn(animCtx);
      animCtx.time = jumpDur * 0.5;
      fakeTok.document.x = 250;
      for (const fn of animCtx.onAnimate) fn(animCtx);
      // Verify that standard _refreshPosition and _refreshMeshSizeAndScale DO NOT reset the mid-air arc and scale
      fakeTok._refreshPosition();
      fakeTok._refreshMeshSizeAndScale();
      const midY = fakeTok.mesh.position.y;
      const midScaleX = fakeTok.mesh.scale.x;
      const hasShadowMid = Boolean(fakeTok._ssJumpShadow && !fakeTok._ssJumpShadow.destroyed);
      animCtx.time = jumpDur;
      fakeTok.document.x = 400;
      for (const fn of animCtx.postAnimate) fn(animCtx);
      check(
        midY < 250 - 70 && midScaleX > 0.8 * 1.15 && hasShadowMid &&
        fakeTok.mesh.position.x === 450 && fakeTok.mesh.position.y === 250 &&
        Math.abs(fakeTok.mesh.scale.x - 0.8) < 1e-6 && !fakeTok._ssJumpState &&
        fakeTok._ssJumpShadow && !fakeTok._ssJumpShadow.visible,
        `jump-anim: в зените меш поднят по дуге (y=${Math.round(midY)} < 250, scale=${midScaleX.toFixed(2)}) с тенью, а по завершении чисто возвращён в (450, 250, scale=0.8) со скрытой пулированной тенью`
      );

      // 5f. 2.5D token flight animation (movementAction === 'fly' / 'hover' when elevation > 0):
      //     - at 0 ft elevation (elevation === 0), flight DOES NOT activate (token walks on the ground);
      //     - at elevation > 0, soaring flight activates with wing bobbing, bank tilt, and ground shadow, leaving no snow tracks.
      mStore.clear({ broadcast: false, persist: false });
      for (let gx = 550; gx <= 950; gx += 100) {
        mStore.add([
          mStore.createStain({ t: STAIN.SPLAT, x: gx, y: 550, s: 150, a: 0.82, c: SC2, m: 2, lv: SL2.DRIFT })
        ], { broadcast: false, persist: false });
      }
      mHooks._onPreUpdateToken(
        { id: 'fly-snow', x: 500, y: 500, width: 1, height: 1, elevation: 10, movementAction: 'fly', scene: canvas.scene, actor: { system: { attributes: { hp: { value: 50, max: 50 } } } } },
        { x: 900, y: 500 },
        { method: 'dragging', _movement: { 'fly-snow': { method: 'dragging', passed: { waypoints: [{ x: 900, y: 500, action: 'fly' }] } } } }
      );
      const flySnowDents = mStore.stains.filter(s => s.m === 2 && s.c !== SC2);
      check(flySnowDents.length === 0,
        `snow-movement-fly: летящий токен выше земли (elevation=10, movementAction='fly') не оставляет следов на снегу (${flySnowDents.length})`);

      const fFlyMid = JA.computeFlyFrame(0.5, { dx: 300, dy: 0, gridSize: 100, tokenSize: 100, startHover: 1, endHover: 1 });
      const fHover = JA.computeIdleHoverFrame(1.0, Math.PI * 0.5, { gridSize: 100, tokenSize: 100 });
      const fHoverPhase2 = JA.computeIdleHoverFrame(1.0, Math.PI * 1.35, { gridSize: 100, tokenSize: 100 });
      check(
        fFlyMid.offsetY < -28 && fFlyMid.offsetY > -50 && fFlyMid.scaleX > 1.09 && fFlyMid.tiltAngle > 3.5 && fFlyMid.shadowScale < 0.78 &&
        fHover.offsetY < -24 && fHover.scaleX > 1.09 && fHover.shadowAlpha > 0.20 &&
        fHover. steadyLiftY === -29 && fHoverPhase2.steadyLiftY === fHover.steadyLiftY && fHoverPhase2.offsetY !== fHover.offsetY,
        `fly-anim: кадр крейсерского полёта (offsetY=${Math.round(fFlyMid.offsetY)}, scale=${fFlyMid.scaleX.toFixed(2)}, tilt=${fFlyMid.tiltAngle.toFixed(1)}°) и парения на месте (offsetY=${Math.round(fHover.offsetY)}, steadyTooltipY=${fHover.steadyLiftY}) корректны`
      );

      // At 0 ft elevation (elevation === 0), flight MUST NOT trigger even when movementAction === 'fly'
      fakeTok.document.x = 100;
      fakeTok.document.y = 200;
      fakeTok.document.elevation = 0;
      fakeTok.document.movementAction = 'fly';
      const groundFlyDur = fakeTok._getAnimationDuration({ x: 100, y: 200, elevation: 0 }, { x: 400, y: 200 }, { action: 'fly' });
      const groundFlySeg = JA.isFlyAnimationSegment(fakeTok, { x: 100, y: 200, elevation: 0 }, { x: 400, y: 200 }, { action: 'fly' });
      check(groundFlyDur === walkDur && !groundFlySeg && !JA.isTokenInFlyMode(fakeTok),
        `fly-anim: на высоте 0 футов (elevation=0) анимация полёта отключена (dur=${groundFlyDur}, seg=${groundFlySeg})`);

      // At elevation > 0 ft (elevation = 10), flight operates normally
      fakeTok.document.elevation = 10;
      const flyDur = fakeTok._getAnimationDuration({ x: 100, y: 200, elevation: 10 }, { x: 400, y: 200 }, { action: 'fly' });
      const flyCtx = { duration: flyDur, time: 0, preAnimate: [], onAnimate: [], postAnimate: [] };
      fakeTok._prepareAnimation({ x: 100, y: 200, width: 1, height: 1, elevation: 10 }, { x: 400, y: 200 }, flyCtx, { action: 'fly' });
      for (const fn of flyCtx.preAnimate) fn(flyCtx);
      flyCtx.time = flyDur * 0.5;
      fakeTok.document.x = 250;
      for (const fn of flyCtx.onAnimate) fn(flyCtx);
      fakeTok._refreshPosition();
      fakeTok._refreshMeshSizeAndScale();
      fakeTok._refreshRotation();
      const flyMidY = fakeTok.mesh.position.y;
      const flyMidScale = fakeTok.mesh.scale.x;
      const flyMidAngle = fakeTok.mesh.angle;
      flyCtx.time = flyDur;
      fakeTok.document.x = 400;
      for (const fn of flyCtx.postAnimate) fn(flyCtx);
      const hoverAfterFlyY = fakeTok.mesh.position.y;
      fakeTok.document.elevation = 0;
      JA.clearJumpStateForToken(fakeTok);
      check(
        flyDur >= 420 && flyDur <= 1000 &&
        flyMidY < 250 - 28 && flyMidScale > 0.8 * 1.08 && flyMidAngle > 3 &&
        hoverAfterFlyY < 250 - 20 &&
        fakeTok.mesh.position.x === 450 && fakeTok.mesh.position.y === 250,
        `fly-anim: при elevation=10 меш парит над землёй (y=${Math.round(flyMidY)} < 250, scale=${flyMidScale.toFixed(2)}, angle=${flyMidAngle.toFixed(1)}°), после прилёта остаётся в парении (y=${Math.round(hoverAfterFlyY)}) и чисто сбрасывается в (450, 250)`
      );

      // Verify absence of "walking/bobbing" artifacts in flight and smart WASD deceleration on key release:
      // 1) Vertical flight (dx=0, dy=200) has zero lateral X jerk (`offsetX === 0`),
      //    and `scaleX === scaleY` (no anti-phase squash-and-stretch).
      const fVertFly = JA.computeFlyFrame(0.35, { dx: 0, dy: 200, gridSize: 100, tokenSize: 100, startHover: 1, endHover: 1 });
      // 2) Continuous WASD cruise (`startSpeed=1, endSpeed=1`) maintains constant speed (`paceOffsetX === 0`),
      //    steady altitude (`offsetY === -24` throughout the step), and bank tilt does not reset to 0 at cell boundaries (`u=1`).
      const fWasdCruiseMid = JA.computeFlyFrame(0.5, { dx: 100, dy: 0, gridSize: 100, tokenSize: 100, startHover: 1, endHover: 1, startSpeed: 1, endSpeed: 1 });
      const fWasdCruiseEnd = JA.computeFlyFrame(1.0, { dx: 100, dy: 0, gridSize: 100, tokenSize: 100, startHover: 1, endHover: 1, startSpeed: 1, endSpeed: 1 });
      // 3) WASD chain simulation: 'right' key held -> step 1 accelerates and preserves speed/tilt across the seam ->
      //    key released during step 2 -> smooth deceleration engages and bank tilt returns to 0°.
      globalThis.game = globalThis.game || {};
      globalThis.game.keyboard = { moveKeys: new Set(['right']) };
      fakeTok.document.x = 100;
      fakeTok.document.y = 200;
      fakeTok.document.elevation = 10;
      fakeTok.document._source = { elevation: 10, movementAction: 'fly' };
      fakeTok._ssHoverBlend = 1;
      const kbDur = fakeTok._getAnimationDuration({ x: 100, y: 200, elevation: 10 }, { x: 200, y: 200 }, { action: 'fly', method: 'keyboard' });
      const kbCtx1 = { duration: kbDur, time: 0, preAnimate: [], onAnimate: [], postAnimate: [], chain: [{}] };
      fakeTok._prepareAnimation({ x: 100, y: 200, width: 1, height: 1, elevation: 10 }, { x: 200, y: 200 }, kbCtx1, { action: 'fly', method: 'keyboard' });
      kbCtx1.time = kbDur * 0.9;
      fakeTok.document.x = 190;
      for (const fn of kbCtx1.onAnimate) fn(kbCtx1);
      for (const fn of kbCtx1.postAnimate) fn(kbCtx1);
      const speedAfterHeldStep = fakeTok._ssFlyCruiseSpeed;
      const tiltAfterHeldStep = fakeTok._ssFlyTilt;
      // Step 2: halfway through the step (u = 0.4), the user releases the WASD key
      const kbCtx2 = { duration: kbDur, time: 0, preAnimate: [], onAnimate: [], postAnimate: [], chain: [] };
      fakeTok._prepareAnimation({ x: 200, y: 200, width: 1, height: 1, elevation: 10 }, { x: 300, y: 200 }, kbCtx2, { action: 'fly', method: 'keyboard' });
      kbCtx2.time = kbDur * 0.3;
      fakeTok.document.x = 230;
      for (const fn of kbCtx2.onAnimate) fn(kbCtx2);
      // Release key at u = 0.45
      globalThis.game.keyboard.moveKeys.clear();
      kbCtx2.time = kbDur * 0.45;
      fakeTok.document.x = 245;
      for (const fn of kbCtx2.onAnimate) fn(kbCtx2);
      const tiltAtRelease = fakeTok._ssJumpState.tiltAngle;
      kbCtx2.time = kbDur * 0.85;
      fakeTok.document.x = 285;
      for (const fn of kbCtx2.onAnimate) fn(kbCtx2);
      const tiltDuringDecel = fakeTok._ssJumpState.tiltAngle;
      const paceDuringDecel = fakeTok._ssJumpState.paceOffsetX;
      kbCtx2.time = kbDur;
      fakeTok.document.x = 300;
      for (const fn of kbCtx2.postAnimate) fn(kbCtx2);
      const speedAfterRelease = fakeTok._ssFlyCruiseSpeed;
      JA.clearJumpStateForToken(fakeTok);
      check(
        fVertFly.offsetX === 0 && fVertFly.scaleX === fVertFly.scaleY &&
        Math.abs(fWasdCruiseMid.paceOffsetX) < 1e-4 &&
        Math.abs(fWasdCruiseMid.offsetY - fWasdCruiseEnd.offsetY) < 1e-4 && fWasdCruiseMid.offsetY <= -24 &&
        fWasdCruiseEnd.tiltAngle > 3 &&
        kbDur >= 280 && kbDur <= 360 &&
        speedAfterHeldStep === 1 && tiltAfterHeldStep > 3 &&
        tiltDuringDecel < tiltAtRelease && tiltDuringDecel > 0 && paceDuringDecel > 0 &&
        speedAfterRelease === 0,
        `fly-wasd-smart-decel: чистый полёт без шагания (vertOffsetX=${fVertFly.offsetX}, cruisePace=${fWasdCruiseMid.paceOffsetX}), при зажатом WASD скорость сохраняется (speed=${speedAfterHeldStep}, tilt=${tiltAfterHeldStep.toFixed(1)}°), а при отпускании срабатывает плавное замедление (tilt ${tiltAtRelease.toFixed(1)}° -> ${tiltDuringDecel.toFixed(1)}° -> 0°, pace=+${paceDuringDecel.toFixed(1)}px)`
      );

      // Verify walk animation (`walk`):
      //  - lively bounce on each step (`offsetY < -7`), springy Squash & Stretch (`scaleY > scaleX` at step apex),
      //    foot-to-foot body sway (`tiltAngle` flips sign as `stepParity: 1 -> -1` alternates);
      //  - teleport (`action: 'blink'` or `teleport: true`) does not trigger walk animation.
      const fWalkStep1 = JA.computeWalkFrame(0.5, { dx: 100, dy: 0, gridSize: 100, tokenSize: 100, stepParity: 1 });
      const fWalkStep2 = JA.computeWalkFrame(0.5, { dx: 100, dy: 0, gridSize: 100, tokenSize: 100, stepParity: -1 });
      const walkSegOk = JA.isWalkAnimationSegment(fakeTok, { x: 100, y: 200, elevation: 0 }, { x: 300, y: 200 }, { action: 'walk' });
      const blinkWalkSeg = JA.isWalkAnimationSegment(fakeTok, { x: 100, y: 200, elevation: 0 }, { x: 300, y: 200 }, { action: 'blink', teleport: true });
      fakeTok.document.x = 100;
      fakeTok.document.y = 200;
      fakeTok.document.elevation = 0;
      fakeTok.document.movementAction = 'walk';
      fakeTok.document._source = { elevation: 0, movementAction: 'walk' };
      const walkCtx = { duration: 400, time: 0, preAnimate: [], onAnimate: [], postAnimate: [] };
      fakeTok._prepareAnimation({ x: 100, y: 200, width: 1, height: 1, elevation: 0 }, { x: 200, y: 200 }, walkCtx, { action: 'walk' });
      walkCtx.time = 200;
      fakeTok.document.x = 150;
      for (const fn of walkCtx.onAnimate) fn(walkCtx);
      const walkMidY = fakeTok.mesh.position.y;
      const walkMidAngle = fakeTok.mesh.angle;
      walkCtx.time = 400;
      fakeTok.document.x = 200;
      for (const fn of walkCtx.postAnimate) fn(walkCtx);
      const walkEndY = fakeTok.mesh.position.y;
      const walkEndAngle = fakeTok.mesh.angle;
      check(
        walkSegOk && !blinkWalkSeg &&
        fWalkStep1.offsetY < -7 && fWalkStep1.scaleY > fWalkStep1.scaleX &&
        fWalkStep1.tiltAngle > 2 && fWalkStep2.tiltAngle < -0.5 &&
        walkMidY < 250 - 7 && Math.abs(walkMidAngle) > 2 &&
        walkEndY === 250 && walkEndAngle === 0,
        `walk-anim: живая походка (liftY=${fWalkStep1.offsetY.toFixed(1)}px, sway=${fWalkStep1.tiltAngle.toFixed(1)}° / ${fWalkStep2.tiltAngle.toFixed(1)}°), меш подпрыгивает на шаге (y=${Math.round(walkMidY)} < 250) и возвращается в (y=${walkEndY}, angle=${walkEndAngle}°)`
      );

      // Verify crawl animation (`crawl` movementAction or `prone` condition):
      //  - low center of gravity pressed downward (`offsetY > 0`, `scaleX > 1 > scaleY`), alternating shoulder roll (`stepParity`),
      //    dense widened ground shadow (`shadowScale > 1.05`, `shadowAlpha > 0.25`), slower duration than walking;
      //  - monotonic forward travel (no backward slide), seamless WASD boundary handoff, and lazy-delta safe `isTokenProne`.
      const fCrawlStep1 = JA.computeCrawlFrame(0.5, { dx: 100, dy: 0, gridSize: 100, tokenSize: 100, stepParity: 1 });
      const fCrawlStep2 = JA.computeCrawlFrame(0.5, { dx: 100, dy: 0, gridSize: 100, tokenSize: 100, stepParity: -1 });
      const crawlByAction = JA.isCrawlAnimationSegment(fakeTok, { x: 100, y: 200, elevation: 0 }, { x: 300, y: 200 }, { action: 'crawl' });
      const crawlWalkExcl = !JA.isWalkAnimationSegment(fakeTok, { x: 100, y: 200, elevation: 0 }, { x: 300, y: 200 }, { action: 'crawl' });
      const crawlBlinkExcl = !JA.isCrawlAnimationSegment(fakeTok, { x: 100, y: 200, elevation: 0 }, { x: 300, y: 200 }, { action: 'blink', teleport: true });
      const proneTok = {
        document: { x: 100, y: 200, elevation: 0, movementAction: 'walk', _source: { elevation: 0, movementAction: 'walk' } },
        actor: { statuses: new Set(['prone']), system: { attributes: { movement: { walk: 30, units: 'ft' } } } }
      };
      let lazyActorTouched = false;
      const lazyProneTok = {
        document: {
          isLazyDelta: true,
          movementAction: 'walk',
          _source: { elevation: 0, movementAction: 'walk', delta: { effects: [{ _id: 'dnd5eprone0000', disabled: false, statuses: ['prone'] }] } },
          get actor() { lazyActorTouched = true; return null; }
        },
        get actor() { lazyActorTouched = true; return null; }
      };
      const crawlByProne = JA.isTokenProne(proneTok) && JA.isCrawlAnimationSegment(proneTok, { x: 100, y: 200, elevation: 0 }, { x: 200, y: 200 }, { action: 'walk' });
      const lazyProneOk = JA.isTokenProne(lazyProneTok) && !lazyActorTouched;
      const crawlDur1 = JA.computeCrawlDurationMs(100, 100, undefined, { token: proneTok });
      const walkRefDur1 = JA.computeWalkDurationMs(100, 100, undefined, { token: { document: { movementAction: 'walk' }, actor: { system: { attributes: { movement: { walk: 30, units: 'ft' } } } } } });
      // Monotonic forward travel check over 1 cell
      let crawlMonotonic = true;
      let prevCrawlX = -Infinity;
      for (let i = 0; i <= 40; i++) {
        const u = i / 40;
        const fr = JA.computeCrawlFrame(u, { dx: 100, dy: 0, gridSize: 100, tokenSize: 100 });
        const curX = 100 * u + fr.paceOffsetX;
        if (curX < prevCrawlX - 1e-4) { crawlMonotonic = false; break; }
        prevCrawlX = curX;
      }
      // Seamless WASD cell-boundary continuity (`u = 1` of cell 1 vs `u = 0` of cell 2)
      const cBoundaryEnd = JA.computeCrawlFrame(1, { dx: 100, dy: 0, gridSize: 100, tokenSize: 100, startSpeed: 0, endSpeed: 1, stepParity: 1, stepPhaseOffset: 0, continuousPhase: true });
      const cBoundaryNext = JA.computeCrawlFrame(0, { dx: 100, dy: 0, gridSize: 100, tokenSize: 100, startSpeed: 1, endSpeed: 1, stepParity: 1, stepPhaseOffset: cBoundaryEnd.stepPhase, continuousPhase: true, startLean: cBoundaryEnd.forwardLean });
      const crawlSeamless =
        Math.abs(cBoundaryEnd.offsetX - cBoundaryNext.offsetX) < 1e-4 &&
        Math.abs(cBoundaryEnd.offsetY - cBoundaryNext.offsetY) < 1e-4 &&
        Math.abs(cBoundaryEnd.scaleX - cBoundaryNext.scaleX) < 1e-4 &&
        Math.abs(cBoundaryEnd.scaleY - cBoundaryNext.scaleY) < 1e-4 &&
        Math.abs(cBoundaryEnd.tiltAngle - cBoundaryNext.tiltAngle) < 1e-4;
      // Full `_prepareAnimation` -> `onAnimate` -> `postAnimate` cycle on `fakeTok`
      fakeTok.document.x = 100;
      fakeTok.document.y = 200;
      fakeTok.document.elevation = 0;
      fakeTok.document.movementAction = 'crawl';
      fakeTok.document._source = { elevation: 0, movementAction: 'crawl' };
      const crawlCtx = { duration: 520, time: 0, preAnimate: [], onAnimate: [], postAnimate: [] };
      const crawlBaseScaleX = fakeTok.mesh.scale.x;
      const crawlBaseScaleY = fakeTok.mesh.scale.y;
      fakeTok._prepareAnimation({ x: 100, y: 200, width: 1, height: 1, elevation: 0 }, { x: 200, y: 200 }, crawlCtx, { action: 'crawl' });
      crawlCtx.time = 260;
      fakeTok.document.x = 150;
      for (const fn of crawlCtx.onAnimate) fn(crawlCtx);
      const crawlMidY = fakeTok.mesh.position.y;
      const crawlMidScaleX = fakeTok.mesh.scale.x;
      const crawlMidScaleY = fakeTok.mesh.scale.y;
      const crawlMidAngle = fakeTok.mesh.angle;
      crawlCtx.time = 520;
      fakeTok.document.x = 200;
      for (const fn of crawlCtx.postAnimate) fn(crawlCtx);
      const crawlEndY = fakeTok.mesh.position.y;
      const crawlEndAngle = fakeTok.mesh.angle;
      fakeTok.document.movementAction = 'walk';
      fakeTok.document._source = { elevation: 0, movementAction: 'walk' };
      check(
        crawlByAction && crawlWalkExcl && crawlBlinkExcl && crawlByProne && lazyProneOk &&
        crawlDur1 > walkRefDur1 * 1.4 && crawlMonotonic && crawlSeamless &&
        fCrawlStep1.offsetY > 3 && fCrawlStep1.scaleX > 1.03 && fCrawlStep1.scaleY < 0.96 &&
        fCrawlStep1.shadowScale > 1.08 && fCrawlStep1.shadowAlpha > 0.25 &&
        fCrawlStep1.tiltAngle > 6 && fCrawlStep2.tiltAngle < -3 &&
        crawlMidY > 250 + 3 && crawlMidScaleX > crawlBaseScaleX * 1.03 && crawlMidScaleY < crawlBaseScaleY * 0.96 && Math.abs(crawlMidAngle) > 4 &&
        crawlEndY === 250 && crawlEndAngle === 0,
        `crawl-anim: приземистое ползание (pressY=+${fCrawlStep1.offsetY.toFixed(1)}px, scale=${fCrawlStep1.scaleX.toFixed(3)}x${fCrawlStep1.scaleY.toFixed(3)}, roll=${fCrawlStep1.tiltAngle.toFixed(1)}°/${fCrawlStep2.tiltAngle.toFixed(1)}°, dur=${crawlDur1}мс > walk ${walkRefDur1}мс, prone=${crawlByProne}, lazy=${lazyProneOk}, mono=${crawlMonotonic}, seamless=${crawlSeamless})`
      );

      // Verify swim animation (`swim` movementAction or `swimming` status):
      //  - fluid stroke-and-glide cadence with alternating S-curve undulation (`stepParity`), streamlined forward tilt,
      //    monotonic forward travel, bit-exact handoff to `computeIdleSwimFrame` (`startSwim`/`endSwim`), and WASD continuity;
      //  - innate swimmer (`swim: 30`) moves faster than a non-swimmer (`walk: 30`, halved to 15 ft).
      const fSwimStep1 = JA.computeSwimFrame(0.5, { dx: 100, dy: 0, gridSize: 100, tokenSize: 100, startSwim: 1, endSwim: 1, stepParity: 1 });
      const fSwimStep2 = JA.computeSwimFrame(0.5, { dx: 100, dy: 0, gridSize: 100, tokenSize: 100, startSwim: 1, endSwim: 1, stepParity: -1 });
      const fSwimIdle0 = JA.computeIdleSwimFrame(1, 0, { gridSize: 100, tokenSize: 100 });
      const fSwimIdleWave = JA.computeIdleSwimFrame(1, 1.0, { gridSize: 100, tokenSize: 100 });
      const fSwimEnd = JA.computeSwimFrame(1, { dx: 100, dy: 0, gridSize: 100, tokenSize: 100, startSwim: 1, endSwim: 1 });
      const swimIdleSeam =
        Math.abs(fSwimEnd.offsetX - fSwimIdle0.offsetX) < 1e-4 &&
        Math.abs(fSwimEnd.offsetY - fSwimIdle0.offsetY) < 1e-4 &&
        Math.abs(fSwimEnd.tiltAngle - fSwimIdle0.tiltAngle) < 1e-4 &&
        Math.abs(fSwimEnd.shadowAlpha - fSwimIdle0.shadowAlpha) < 1e-4 &&
        Math.abs(fSwimEnd.shadowScale - fSwimIdle0.shadowScale) < 1e-4;
      const swimByAction = JA.isSwimAnimationSegment(fakeTok, { x: 100, y: 200, elevation: 0 }, { x: 300, y: 200 }, { action: 'swim' });
      const swimWalkExcl = !JA.isWalkAnimationSegment(fakeTok, { x: 100, y: 200, elevation: 0 }, { x: 300, y: 200 }, { action: 'swim' });
      const swimCrawlExcl = !JA.isCrawlAnimationSegment(proneTok, { x: 100, y: 200, elevation: 0 }, { x: 300, y: 200 }, { action: 'swim' });
      const swimBlinkExcl = !JA.isSwimAnimationSegment(fakeTok, { x: 100, y: 200, elevation: 0 }, { x: 300, y: 200 }, { action: 'blink', teleport: true });
      const prevCombatForSpeedTests = globalThis.game.combat;
      globalThis.game.combat = { started: true, scene: globalThis.canvas.scene };
      const innateSwimmerTok = { document: { movementAction: 'swim' }, actor: { system: { attributes: { movement: { walk: 30, swim: 30, units: 'ft' } } } } };
      const landSwimmerTok = { document: { movementAction: 'swim' }, actor: { system: { attributes: { movement: { walk: 30, units: 'ft' } } } } };
      const swimDurInnate = JA.computeSwimDurationMs(100, 100, undefined, { token: innateSwimmerTok });
      const swimDurLand = JA.computeSwimDurationMs(100, 100, undefined, { token: landSwimmerTok });
      let swimMonotonic = true;
      let prevSwimX = -Infinity;
      for (let i = 0; i <= 40; i++) {
        const u = i / 40;
        const fr = JA.computeSwimFrame(u, { dx: 100, dy: 0, gridSize: 100, tokenSize: 100, startSwim: 1, endSwim: 1 });
        const curX = 100 * u + fr.paceOffsetX;
        if (curX < prevSwimX - 1e-4) { swimMonotonic = false; break; }
        prevSwimX = curX;
      }
      const sBoundaryEnd = JA.computeSwimFrame(1, { dx: 100, dy: 0, gridSize: 100, tokenSize: 100, startSwim: 1, endSwim: 1, startSpeed: 0, endSpeed: 1, stepParity: 1, stepPhaseOffset: 0, continuousPhase: true });
      const sBoundaryNext = JA.computeSwimFrame(0, { dx: 100, dy: 0, gridSize: 100, tokenSize: 100, startSwim: 1, endSwim: 1, startSpeed: 1, endSpeed: 1, stepParity: 1, stepPhaseOffset: sBoundaryEnd.stepPhase, continuousPhase: true, startLean: sBoundaryEnd.forwardLean });
      const swimSeamless =
        Math.abs(sBoundaryEnd.offsetX - sBoundaryNext.offsetX) < 1e-4 &&
        Math.abs(sBoundaryEnd.offsetY - sBoundaryNext.offsetY) < 1e-4 &&
        Math.abs(sBoundaryEnd.scaleX - sBoundaryNext.scaleX) < 1e-4 &&
        Math.abs(sBoundaryEnd.scaleY - sBoundaryNext.scaleY) < 1e-4 &&
        Math.abs(sBoundaryEnd.tiltAngle - sBoundaryNext.tiltAngle) < 1e-4;
      fakeTok.document.x = 100;
      fakeTok.document.y = 200;
      fakeTok.document.elevation = 0;
      fakeTok.document.movementAction = 'swim';
      fakeTok.document._source = { elevation: 0, movementAction: 'swim' };
      const swimModeOn = JA.isTokenInSwimMode(fakeTok);
      const swimCtx = { duration: 420, time: 0, preAnimate: [], onAnimate: [], postAnimate: [] };
      fakeTok._prepareAnimation({ x: 100, y: 200, width: 1, height: 1, elevation: 0 }, { x: 200, y: 200 }, swimCtx, { action: 'swim' });
      swimCtx.time = 210;
      fakeTok.document.x = 150;
      for (const fn of swimCtx.onAnimate) fn(swimCtx);
      const swimMidAngle = fakeTok.mesh.angle;
      const swimMidY = fakeTok.mesh.position.y;
      swimCtx.time = 420;
      fakeTok.document.x = 200;
      for (const fn of swimCtx.postAnimate) fn(swimCtx);
      JA.clearJumpStateForToken(fakeTok);
      fakeTok.document.movementAction = 'walk';
      fakeTok.document._source = { elevation: 0, movementAction: 'walk' };
      check(
        swimByAction && swimWalkExcl && swimCrawlExcl && swimBlinkExcl && swimModeOn &&
        swimDurInnate < swimDurLand && swimMonotonic && swimSeamless && swimIdleSeam &&
        fSwimStep1.no3DLift === true && fSwimIdle0.no3DLift === true &&
        fSwimStep1.tiltAngle > 7 && fSwimStep2.tiltAngle < 1 &&
        Math.abs(fSwimStep1.offsetY - fSwimStep2.offsetY) > 3 &&
        Math.abs(fSwimIdleWave.offsetY) > 1 && Math.abs(fSwimIdleWave.tiltAngle) > 0.5 &&
        fSwimIdleWave.steadyLiftY === 0 && fSwimIdleWave.steadyScale === 1 &&
        Math.abs(swimMidAngle) > 4 && Math.abs(swimMidY - 250) > 1,
        `swim-anim: плавные гребки (roll=${fSwimStep1.tiltAngle.toFixed(1)}°/${fSwimStep2.tiltAngle.toFixed(1)}°, idleBob=${fSwimIdleWave.offsetY.toFixed(1)}px/${fSwimIdleWave.tiltAngle.toFixed(1)}°, dur=${swimDurInnate}мс < ${swimDurLand}мс, mono=${swimMonotonic}, seamless=${swimSeamless}, idleSeam=${swimIdleSeam})`
      );

      // Verify climb animation (`climb`): vertical reach stretch, alternating hand pulls, monotonic travel, seamless WASD boundaries
      const fClimbReach = JA.computeClimbFrame(0.25, { dx: 0, dy: -100, gridSize: 100, tokenSize: 100, stepParity: 1 });
      const fClimbStep1 = JA.computeClimbFrame(0.5, { dx: 0, dy: -100, gridSize: 100, tokenSize: 100, stepParity: 1 });
      const fClimbStep2 = JA.computeClimbFrame(0.5, { dx: 0, dy: -100, gridSize: 100, tokenSize: 100, stepParity: -1 });
      const climbByAction = JA.isClimbAnimationSegment(fakeTok, { x: 100, y: 200, elevation: 0 }, { x: 100, y: 100 }, { action: 'climb' });
      const climbWalkExcl = !JA.isWalkAnimationSegment(fakeTok, { x: 100, y: 200, elevation: 0 }, { x: 100, y: 100 }, { action: 'climb' });
      const climbInnateTok = { document: { movementAction: 'climb' }, actor: { system: { attributes: { movement: { walk: 30, climb: 30, units: 'ft' } } } } };
      const climbLandTok = { document: { movementAction: 'climb' }, actor: { system: { attributes: { movement: { walk: 30, units: 'ft' } } } } };
      const climbDurInnate = JA.computeClimbDurationMs(100, 100, undefined, { token: climbInnateTok });
      const climbDurLand = JA.computeClimbDurationMs(100, 100, undefined, { token: climbLandTok });
      let climbMonotonic = true;
      let prevClimbY = Infinity;
      for (let i = 0; i <= 40; i++) {
        const u = i / 40;
        const fr = JA.computeClimbFrame(u, { dx: 0, dy: -100, gridSize: 100, tokenSize: 100 });
        const curY = -100 * u + fr.paceOffsetY;
        if (curY > prevClimbY + 1e-4) { climbMonotonic = false; break; }
        prevClimbY = curY;
      }
      const clBoundEnd = JA.computeClimbFrame(1, { dx: 0, dy: -100, gridSize: 100, tokenSize: 100, startSpeed: 0, endSpeed: 1, stepParity: 1, stepPhaseOffset: 0, continuousPhase: true });
      const clBoundNext = JA.computeClimbFrame(0, { dx: 0, dy: -100, gridSize: 100, tokenSize: 100, startSpeed: 1, endSpeed: 1, stepParity: 1, stepPhaseOffset: clBoundEnd.stepPhase, continuousPhase: true, startLean: clBoundEnd.forwardLean });
      const climbSeamless =
        Math.abs(clBoundEnd.offsetX - clBoundNext.offsetX) < 1e-4 &&
        Math.abs(clBoundEnd.offsetY - clBoundNext.offsetY) < 1e-4 &&
        Math.abs(clBoundEnd.scaleX - clBoundNext.scaleX) < 1e-4 &&
        Math.abs(clBoundEnd.scaleY - clBoundNext.scaleY) < 1e-4 &&
        Math.abs(clBoundEnd.tiltAngle - clBoundNext.tiltAngle) < 1e-4;
      check(
        climbByAction && climbWalkExcl && climbDurInnate < climbDurLand && climbMonotonic && climbSeamless &&
        fClimbReach.scaleY > 1.05 && fClimbReach.scaleX < 0.96 &&
        fClimbStep1.tiltAngle > 5 && fClimbStep2.tiltAngle < -3 &&
        fClimbStep1.no3DLift === true,
        `climb-anim: карабканье (reach=${fClimbReach.scaleX.toFixed(3)}x${fClimbReach.scaleY.toFixed(3)}, roll=${fClimbStep1.tiltAngle.toFixed(1)}°/${fClimbStep2.tiltAngle.toFixed(1)}°, dur=${climbDurInnate}мс < ${climbDurLand}мс, mono=${climbMonotonic}, seamless=${climbSeamless})`
      );

      // Verify burrow animation (`burrow`): full-size opaque "bulldozer" burrowing (monotonic excavation surges, alternating shoulder heave, earth shadow, no jitter), seamless WASD
      const fBurrowMid = JA.computeBurrowFrame(0.5, { dx: 100, dy: 0, gridSize: 100, tokenSize: 100, stepParity: 1 });
      const fBurrowAlt = JA.computeBurrowFrame(0.5, { dx: 100, dy: 0, gridSize: 100, tokenSize: 100, stepParity: -1 });
      const fBurrowEnd = JA.computeBurrowFrame(1.0, { dx: 200, dy: 0, gridSize: 100, tokenSize: 100 });
      const burrowByAction = JA.isBurrowAnimationSegment(fakeTok, { x: 100, y: 200, elevation: 0 }, { x: 300, y: 200 }, { action: 'burrow' });
      const burrowWalkExcl = !JA.isWalkAnimationSegment(fakeTok, { x: 100, y: 200, elevation: 0 }, { x: 300, y: 200 }, { action: 'burrow' });
      const burrowInnateTok = { document: { movementAction: 'burrow' }, actor: { system: { attributes: { movement: { walk: 30, burrow: 30, units: 'ft' } } } } };
      const burrowLandTok = { document: { movementAction: 'burrow' }, actor: { system: { attributes: { movement: { walk: 30, units: 'ft' } } } } };
      const burrowDurInnate = JA.computeBurrowDurationMs(100, 100, undefined, { token: burrowInnateTok });
      const burrowDurLand = JA.computeBurrowDurationMs(100, 100, undefined, { token: burrowLandTok });
      let burrowMonotonic = true;
      let prevBurrowX = -Infinity;
      for (let i = 0; i <= 40; i++) {
        const u = i / 40;
        const fr = JA.computeBurrowFrame(u, { dx: 100, dy: 0, gridSize: 100, tokenSize: 100 });
        const curX = 100 * u + fr.paceOffsetX;
        if (curX < prevBurrowX - 1e-4) { burrowMonotonic = false; break; }
        prevBurrowX = curX;
      }
      const bBoundEnd = JA.computeBurrowFrame(1, { dx: 100, dy: 0, gridSize: 100, tokenSize: 100, startSpeed: 0, endSpeed: 1, stepParity: 1, stepPhaseOffset: 0, continuousPhase: true });
      const bBoundNext = JA.computeBurrowFrame(0, { dx: 100, dy: 0, gridSize: 100, tokenSize: 100, startSpeed: 1, endSpeed: 1, stepParity: 1, stepPhaseOffset: bBoundEnd.stepPhase, continuousPhase: true, startLean: bBoundEnd.forwardLean });
      const burrowSeamless =
        Math.abs(bBoundEnd.offsetX - bBoundNext.offsetX) < 1e-4 &&
        Math.abs(bBoundEnd.offsetY - bBoundNext.offsetY) < 1e-4 &&
        Math.abs(bBoundEnd.scaleX - bBoundNext.scaleX) < 1e-4 &&
        Math.abs(bBoundEnd.scaleY - bBoundNext.scaleY) < 1e-4 &&
        Math.abs(bBoundEnd.tiltAngle - bBoundNext.tiltAngle) < 1e-4;
      fakeTok.document.x = 100;
      fakeTok.document.y = 200;
      fakeTok.document.elevation = 0;
      fakeTok.document.movementAction = 'burrow';
      fakeTok.document._source = { elevation: 0, movementAction: 'burrow' };
      const burrowCtx = { duration: 560, time: 0, preAnimate: [], onAnimate: [], postAnimate: [] };
      fakeTok._prepareAnimation({ x: 100, y: 200, width: 1, height: 1, elevation: 0 }, { x: 300, y: 200 }, burrowCtx, { action: 'burrow' });
      burrowCtx.time = 280;
      fakeTok.document.x = 200;
      for (const fn of burrowCtx.onAnimate) fn(burrowCtx);
      const burrowMeshAlphaMid = fakeTok.mesh.alpha;
      burrowCtx.time = 560;
      fakeTok.document.x = 300;
      for (const fn of burrowCtx.postAnimate) fn(burrowCtx);
      const burrowMeshAlphaEnd = fakeTok.mesh.alpha;
      fakeTok.document.movementAction = 'walk';
      fakeTok.document._source = { elevation: 0, movementAction: 'walk' };
      check(
        burrowByAction && burrowWalkExcl && burrowDurInnate < burrowDurLand && burrowMonotonic && burrowSeamless &&
        fBurrowMid.scaleX > 1.02 && fBurrowMid.scaleY > 0.90 && fBurrowMid.scaleY < 0.98 &&
        fBurrowMid.offsetY > 3 && fBurrowMid.shadowAlpha > 0.35 &&
        fBurrowMid.tiltAngle > 8 && fBurrowAlt.tiltAngle < -1 &&
        fBurrowEnd.offsetY === 0 && burrowMeshAlphaMid === 1 && burrowMeshAlphaEnd === 1,
        `burrow-anim: бульдозерное рытьё в полный размер (alpha=${burrowMeshAlphaMid}, scale=${fBurrowMid.scaleX.toFixed(3)}x${fBurrowMid.scaleY.toFixed(3)}, roll=${fBurrowMid.tiltAngle.toFixed(1)}°/${fBurrowAlt.tiltAngle.toFixed(1)}°, dur=${burrowDurInnate}мс < ${burrowDurLand}мс, mono=${burrowMonotonic}, seamless=${burrowSeamless})`
      );

      // Verify character-sheet-relative movement speed scaling (`actor.system.attributes.movement`):
      //  - a 50 ft / 60 ft creature traverses distance faster than the 30 ft baseline, while a 15 ft creature is slower.
      const slowTok = { document: { movementAction: 'walk' }, actor: { system: { attributes: { movement: { walk: 15, units: 'ft' } } } } };
      const normTok = { document: { movementAction: 'walk' }, actor: { system: { attributes: { movement: { walk: 30, units: 'ft' } } } } };
      const fastTok = { document: { movementAction: 'walk' }, actor: { system: { attributes: { movement: { walk: 60, units: 'ft' } } } } };
      // Out of combat: all tokens move at uniform 30 ft baseline regardless of sheet speed
      globalThis.game.combat = null;
      const oocDurSlow = JA.computeWalkDurationMs(300, 100, undefined, { token: slowTok });
      const oocDurNorm = JA.computeWalkDurationMs(300, 100, undefined, { token: normTok });
      const oocDurFast = JA.computeWalkDurationMs(300, 100, undefined, { token: fastTok });
      check(
        !JA.isTokenInActiveCombat(fastTok) && oocDurSlow === oocDurNorm && oocDurFast === oocDurNorm && oocDurNorm === 930,
        `token-speed-out-of-combat: вне боя базовая 30 ft для всех (15ft=${oocDurSlow}мс === 30ft=${oocDurNorm}мс === 60ft=${oocDurFast}мс)`
      );
      // In combat: scale from actor sheet movement speeds as before
      globalThis.game.combat = { started: true, scene: globalThis.canvas.scene };
      const durSlow = JA.computeWalkDurationMs(300, 100, undefined, { token: slowTok });
      const durNorm = JA.computeWalkDurationMs(300, 100, undefined, { token: normTok });
      const durNormKb = JA.computeWalkDurationMs(300, 100, undefined, { token: normTok, keyboard: true });
      const durFast = JA.computeWalkDurationMs(300, 100, undefined, { token: fastTok });
      const flyDrag1 = JA.computeFlyDurationMs(100, 100, undefined, { token: normTok, keyboard: false });
      const flyKb1 = JA.computeFlyDurationMs(100, 100, undefined, { token: normTok, keyboard: true });
      const animSpeedSlow = JA.computeTokenAnimationSpeed(slowTok, { action: 'walk' });
      const animSpeedFast = JA.computeTokenAnimationSpeed(fastTok, { action: 'walk' });

      // Calibrate distance-invariant speed across 1, 3, 6, and 12 cells:
      //  - duration is strictly proportional to distance (`dur / dist === const`);
      //  - mid-drag instantaneous speed over a long move (e.g. 10 cells) DOES NOT spike to 1.77x (unlike a global S-curve),
      //    staying at a steady cruise rate (`~1.02..1.05x`) identical to a short move;
      //  - walk step cadence is exactly 1 step per grid cell at any distance (no `Math.min(8, ...)` cap).
      const wDur1 = JA.computeWalkDurationMs(100, 100, undefined, { token: normTok });
      const wDur3 = JA.computeWalkDurationMs(300, 100, undefined, { token: normTok });
      const wDur6 = JA.computeWalkDurationMs(600, 100, undefined, { token: normTok });
      const wDur12 = JA.computeWalkDurationMs(1200, 100, undefined, { token: normTok });
      const fDur1 = JA.computeFlyDurationMs(100, 100, undefined, { token: normTok });
      const fDur6 = JA.computeFlyDurationMs(600, 100, undefined, { token: normTok });
      const fDur12 = JA.computeFlyDurationMs(1200, 100, undefined, { token: normTok });
      // Check instantaneous cruise speed at the midpoint of 10-cell and 2-cell walks (px/ms):
      const w10Dur = JA.computeWalkDurationMs(1000, 100, undefined, { token: normTok });
      const w2Dur = JA.computeWalkDurationMs(200, 100, undefined, { token: normTok });
      const w10A = JA.computeWalkFrame(0.49, { dx: 1000, dy: 0, gridSize: 100, tokenSize: 100 });
      const w10B = JA.computeWalkFrame(0.51, { dx: 1000, dy: 0, gridSize: 100, tokenSize: 100 });
      const w2A = JA.computeWalkFrame(0.49, { dx: 200, dy: 0, gridSize: 100, tokenSize: 100 });
      const w2B = JA.computeWalkFrame(0.51, { dx: 200, dy: 0, gridSize: 100, tokenSize: 100 });
      const vMidWalk10 = ((w10B.flightProgress - w10A.flightProgress) * 1000) / (0.02 * w10Dur);
      const vMidWalk2 = ((w2B.flightProgress - w2A.flightProgress) * 200) / (0.02 * w2Dur);
      const vAvgWalk = 100 / wDur1;
      // Check first WASD step responsiveness (`startSpeed = 0, endSpeed = 1`):
      // smooth C² ramp starts moving immediately (`u = 0.05`) and reaches active stride by `u = 0.15`
      const wasdFirstStepEarly = JA.computeWalkFrame(0.05, { dx: 100, dy: 0, gridSize: 100, tokenSize: 100, startSpeed: 0, endSpeed: 1 });
      const wasdFirstStepRamp = JA.computeWalkFrame(0.15, { dx: 100, dy: 0, gridSize: 100, tokenSize: 100, startSpeed: 0, endSpeed: 1 });
      globalThis.game.keyboard.moveKeys = new Set(['right', 'up']);
      const dirVec = JA.getActiveMoveDirectionVector();
      globalThis.game.keyboard.moveKeys.clear();
      check(
        durNorm === durNormKb && flyDrag1 === flyKb1 &&
        durFast < durNorm && durNorm < durSlow &&
        animSpeedFast > animSpeedSlow * 1.8 &&
        wDur3 === wDur1 * 3 && wDur6 === wDur1 * 6 && wDur12 === wDur1 * 12 &&
        fDur6 === fDur1 * 6 && fDur12 === fDur1 * 12 &&
        Math.abs(vMidWalk10 - vAvgWalk) / vAvgWalk < 0.04 &&
        Math.abs(vMidWalk2 - vMidWalk10) / vAvgWalk < 0.08 &&
        wasdFirstStepEarly.flightProgress > 0.003 && wasdFirstStepRamp.flightProgress > 0.05 &&
        dirVec.dx === 1 && dirVec.dy === -1,
        `token-speed-sheet: скорость стабильна на любой дистанции (1кл=${wDur1}мс, 6кл=${wDur6}мс, 12кл=${wDur12}мс, vMid10=${vMidWalk10.toFixed(3)}px/мс ≈ vAvg=${vAvgWalk.toFixed(3)}px/мс), перетаскивание === WASD и масштабируется от листа (60ft=${durFast}мс < 30ft=${durNorm}мс < 15ft=${durSlow}мс)`
      );

      // Verify speed bounds (10 ft min .. 60 ft max) and non-tactical world-map grid units (`1 mil`, `1 mi`, `1.5 m`):
      const crawlMinTok = { document: { movementAction: 'walk' }, actor: { system: { attributes: { movement: { walk: 5, units: 'ft' } } } } };
      const tenFtTok = { document: { movementAction: 'walk' }, actor: { system: { attributes: { movement: { walk: 10, units: 'ft' } } } } };
      const hyperTok = { document: { movementAction: 'walk' }, actor: { system: { attributes: { movement: { walk: 120, units: 'ft' } } } } };
      const noUnitTok = { document: { movementAction: 'walk' }, actor: { system: { attributes: { movement: { walk: 30 } } } } };
      const metricTok = { document: { movementAction: 'walk' }, actor: { system: { attributes: { movement: { walk: 9, units: 'м' } } } } };
      const prevSceneGrid = globalThis.canvas.scene.grid;
      try {
        globalThis.canvas.scene.grid = { distance: 5, units: 'ft' };
        const dur5ft = JA.computeWalkDurationMs(300, 100, undefined, { token: crawlMinTok });
        const dur10ft = JA.computeWalkDurationMs(300, 100, undefined, { token: tenFtTok });
        const dur120ft = JA.computeWalkDurationMs(300, 100, undefined, { token: hyperTok });

        globalThis.canvas.scene.grid = { distance: 1, units: 'mil' };
        const milDurNorm = JA.computeWalkDurationMs(100, 100, undefined, { token: normTok });
        const milDurFast = JA.computeWalkDurationMs(100, 100, undefined, { token: fastTok });
        const milDurSlow = JA.computeWalkDurationMs(100, 100, undefined, { token: tenFtTok });
        const milDurNoUnit = JA.computeWalkDurationMs(100, 100, undefined, { token: noUnitTok });
        const milDurMetric = JA.computeWalkDurationMs(100, 100, undefined, { token: metricTok });
        const milSpeedFast = JA.computeTokenAnimationSpeed(fastTok, { action: 'walk' });

        globalThis.canvas.scene.grid = { distance: 50, units: 'ft' };
        const largeFtDurFast = JA.computeWalkDurationMs(100, 100, undefined, { token: fastTok });

        globalThis.canvas.scene.grid = { distance: 1.5, units: 'м' };
        const mDurMetric = JA.computeWalkDurationMs(100, 100, undefined, { token: metricTok });
        const mDurFeet = JA.computeWalkDurationMs(100, 100, undefined, { token: normTok });

        check(
          dur5ft === dur10ft && dur120ft === durFast &&
          milDurNorm === wDur1 && milDurFast === wDur1 && milDurSlow === wDur1 &&
          milDurNoUnit === wDur1 && milDurMetric === wDur1 && largeFtDurFast === wDur1 &&
          Math.abs(milSpeedFast - (1000 / 310)) < 1e-6 &&
          mDurMetric === wDur1 && mDurFeet === wDur1,
          `token-speed-bounds-and-mil: пороги [10..60 ft] работают на тактической карте (5ft=${dur5ft}мс===10ft=${dur10ft}мс, 120ft=${dur120ft}мс===60ft=${durFast}мс), а на 1 mil и 50 ft масштабирование отключено (60ft=${milDurFast}мс===10ft=${milDurSlow}мс===${wDur1}мс)`
        );
      } finally {
        globalThis.game.combat = prevCombatForSpeedTests;
        if (prevSceneGrid === undefined) delete globalThis.canvas.scene.grid;
        else globalThis.canvas.scene.grid = prevSceneGrid;
      }

      // Vertical takeoff in place on elevation increase (0 -> 5 ft, dx=0, dy=0)
      // and no spurious landing/takeoff during redraws (`token.visible = false` in `PlaceableObject#draw`)
      // or when climbing further while already airborne (`5 -> 10` ft):
      fakeTok.document.x = 100;
      fakeTok.document.y = 200;
      fakeTok.document.elevation = 0;
      fakeTok.document.movementAction = 'fly';
      fakeTok.document._source = { elevation: 0, movementAction: 'fly' };
      JA.syncTokenFlyHover(fakeTok);
      fakeTok.document.elevation = 5;
      fakeTok.document._source = { elevation: 5, movementAction: 'fly' };
      const takeoffSeg = JA.isFlyAnimationSegment(fakeTok, { x: 100, y: 200, elevation: 0 }, { elevation: 5 }, { action: 'fly' });
      const takeoffDur = fakeTok._getAnimationDuration({ x: 100, y: 200, elevation: 0 }, { x: 100, y: 200, elevation: 5 }, { action: 'fly' });
      JA.syncTokenFlyHover(fakeTok, { elevation: 5 });
      const targetAtTakeoff = fakeTok._ssHoverTarget;
      const blendStartTakeoff = fakeTok._ssHoverBlend;
      // Set hover blend at 5 ft to 1.0 and emulate PlaceableObject#draw() setting `this.visible = false` before drawToken
      fakeTok._ssHoverBlend = 1;
      fakeTok.visible = false;
      JA.syncTokenFlyHover(fakeTok);
      fakeTok.visible = true;
      const blendAfterDraw = fakeTok._ssHoverBlend;
      const targetAfterDraw = fakeTok._ssHoverTarget;
      // Climbing from 5 ft to 10 ft: neither landing nor re-takeoff triggers (blend stays 1, target stays 1)
      fakeTok.document.elevation = 10;
      fakeTok.document._source = { elevation: 10, movementAction: 'fly' };
      JA.syncTokenFlyHover(fakeTok, { elevation: 10 });
      const blendAt10ft = fakeTok._ssHoverBlend;
      const targetAt10ft = fakeTok._ssHoverTarget;
      JA.clearJumpStateForToken(fakeTok, { destroyShadow: true });
      check(
        takeoffSeg && takeoffDur === 0 &&
        targetAtTakeoff === 1 && blendStartTakeoff === 0 &&
        blendAfterDraw === 1 && targetAfterDraw === 1 &&
        blendAt10ft === 1 && targetAt10ft === 1 && !fakeTok._ssJumpShadow,
        `fly-takeoff: взлёт 0->5 фт плавный (target=${targetAtTakeoff}, startBlend=${blendStartTakeoff}), перерисовка drawToken с visible=false не сбрасывает полёт (blend=${blendAfterDraw}), а при подъёме 5->10 фт приземление/взлёт не проигрываются (blend=${blendAt10ft}, target=${targetAt10ft})`
      );

      // Smart relative elevation perspective for scene and tokens (`computeElevationPerspective` + `syncElevationPerspective`):
      //  1) Ground-level view (`observer = 0 ft`) looking up at a flying token at `60 ft`:
      //     token appears larger (`worldScale > 1.25`, `perspectiveScale > 1.25`), hovers much higher (`perspectiveOffsetY < -35px`),
      //     exhibits 3D parallax relative to camera center, and casts a smaller, softer ground shadow (`shadowScaleMult < 0.70`, `shadowAlphaMult < 0.65`).
      //  2) High-altitude view (`observer = 60 ft`) looking down at the scene and ground tokens (`0 ft`):
      //     scene camera zooms out (`cameraZoom < 0.80`), shrinking map and ground tokens in sync (`perspectiveScale < 0.80`),
      //     scene background and lower objects receive Depth-of-Field blur (`dofBlurPx > 3.0`),
      //     while the 60 ft token itself stays sharp (`dofBlurPx === 0`) at normal screen scale (`perspectiveScale === 1.0`).
      const p10ftFromGround = JA.computeElevationPerspective(10, 0, { gridSize: 100, gridDistance: 5, tokenSize: 100, hoverBlend: 1 });
      const p10ftParallax = JA.computeElevationPerspective(10, 0, {
        gridSize: 100, gridDistance: 5, tokenSize: 100, hoverBlend: 1,
        tokenCenter: { x: 700, y: 200 }, cameraCenter: { x: 300, y: 200 }
      });
      const pGroundFrom10ft = JA.computeElevationPerspective(0, 10, { gridSize: 100, gridDistance: 5, tokenSize: 100, hoverBlend: 0 });
      const pGroundFrom20ft = JA.computeElevationPerspective(0, 20, { gridSize: 100, gridDistance: 5, tokenSize: 100, hoverBlend: 0 });
      const pGroundFrom30ft = JA.computeElevationPerspective(0, 30, { gridSize: 100, gridDistance: 5, tokenSize: 100, hoverBlend: 0 });
      const pHighZoomOut = JA.computeElevationPerspective(60, 0, { gridSize: 100, gridDistance: 5, tokenSize: 100, hoverBlend: 1, cameraScale: 0.6 });
      const pHighZoomMid = JA.computeElevationPerspective(60, 0, { gridSize: 100, gridDistance: 5, tokenSize: 100, hoverBlend: 1, cameraScale: 1.0 });
      const pHighZoomNear = JA.computeElevationPerspective(60, 0, { gridSize: 100, gridDistance: 5, tokenSize: 100, hoverBlend: 1, cameraScale: 1.28 });
      const pHighZoomIn = JA.computeElevationPerspective(60, 0, { gridSize: 100, gridDistance: 5, tokenSize: 100, hoverBlend: 1, cameraScale: 1.6 });
      const pHighFromGround = JA.computeElevationPerspective(60, 0, {
        gridSize: 100, gridDistance: 5, tokenSize: 100, hoverBlend: 1,
        tokenCenter: { x: 600, y: 200 }, cameraCenter: { x: 300, y: 200 }
      });
      const pHighParallaxNorthCam = JA.computeElevationPerspective(60, 0, {
        gridSize: 100, gridDistance: 5, tokenSize: 100, hoverBlend: 1,
        tokenCenter: { x: 300, y: 500 }, cameraCenter: { x: 300, y: 200 }
      });
      const pGroundFromHigh = JA.computeElevationPerspective(0, 60, { gridSize: 100, gridDistance: 5, tokenSize: 100, hoverBlend: 0 });
      const pGroundFromHighZoomOut = JA.computeElevationPerspective(0, 60, { gridSize: 100, gridDistance: 5, tokenSize: 100, hoverBlend: 0, cameraScale: 0.45 });
      const pGroundFromHighMacro = JA.computeElevationPerspective(0, 60, { gridSize: 100, gridDistance: 5, tokenSize: 100, hoverBlend: 0, cameraScale: 0.22 });
      const pHighSelf = JA.computeElevationPerspective(60, 60, { gridSize: 100, gridDistance: 5, tokenSize: 100, hoverBlend: 1 });
      const highTok = new FakeTokenClass();
      highTok.document.id = 'high-60';
      highTok.document.elevation = 60;
      highTok.document._source = { elevation: 60, movementAction: 'fly' };
      highTok.document.movementAction = 'fly';
      highTok._ssHoverBlend = 1;
      const groundTok = new FakeTokenClass();
      groundTok.document.id = 'ground-0';
      groundTok.document.elevation = 0;
      groundTok.document._source = { elevation: 0, movementAction: 'walk' };
      groundTok.document.movementAction = 'walk';
      const prevPlaceables = canvas.tokens?.placeables;
      const prevControlled = canvas.tokens?.controlled;
      canvas.tokens.placeables = [highTok, groundTok];
      canvas.tokens.controlled = [groundTok];
      JA.syncTokenFlyHover(highTok);
      JA.syncElevationPerspective({ immediate: true });
      const highScaleFromGround = highTok.mesh.scale.x;
      const highYFromGround = highTok.mesh.position.y;
      const groundScaleNormal = groundTok.mesh.scale.x;
      // Switch viewpoint to the token at 60 ft elevation
      canvas.tokens.controlled = [highTok];
      JA.syncElevationPerspective({ immediate: true });
      const highScaleWhenSelected = highTok.mesh.scale.x;
      const groundScaleFrom60ft = groundTok.mesh.scale.x;
      // Restore viewpoint back to ground level
      canvas.tokens.controlled = [];
      JA.syncElevationPerspective({ immediate: true });
      const groundScaleRestored = groundTok.mesh.scale.x;
      JA.clearJumpStateForToken(highTok, { destroyShadow: true });

      // Verify smooth per-frame `_ssVisualElevation` interpolation for a `'walk'`-mode token (`25 -> 60 ft`)
      // and synchronization with `observerElevation` without stalling at an intermediate elevation
      const walkHighTok = new FakeTokenClass();
      walkHighTok.document.id = 'walk-high';
      walkHighTok.document.elevation = 25;
      walkHighTok.document._source = { elevation: 25, movementAction: 'walk' };
      walkHighTok.document.movementAction = 'walk';
      walkHighTok.controlled = true;
      const tickFns = [];
      const prevTicker = canvas.app?.ticker;
      if (!canvas.app) canvas.app = {};
      canvas.app.ticker = {
        add(fn) { if (!tickFns.includes(fn)) tickFns.push(fn); },
        remove(fn) { const i = tickFns.indexOf(fn); if (i >= 0) tickFns.splice(i, 1); }
      };
      canvas.tokens.placeables = [walkHighTok, groundTok];
      canvas.tokens.controlled = [walkHighTok];
      JA.syncTokenFlyHover(walkHighTok);
      JA.syncElevationPerspective({ immediate: true });
      walkHighTok.document.elevation = 60;
      walkHighTok.document._source = { elevation: 60, movementAction: 'walk' };
      JA.syncTokenFlyHover(walkHighTok, { elevation: 60 });
      JA.syncElevationPerspective();
      const visStart = walkHighTok._ssVisualElevation;
      for (let i = 0; i < 3; i++) {
        for (const fn of [...tickFns]) fn();
      }
      const visMid = walkHighTok._ssVisualElevation;
      const obsMid = JA.getObserverElevation();
      for (let i = 0; i < 65; i++) {
        for (const fn of [...tickFns]) fn();
      }
      const visEnd = walkHighTok._ssVisualElevation;
      const obsEnd = JA.getObserverElevation();
      const tickerStoppedCleanly = tickFns.length === 0;
      canvas.app.ticker = prevTicker;
      JA.clearJumpStateForToken(walkHighTok, { destroyShadow: true });
      JA.clearJumpStateForToken(highTok, { destroyShadow: true });
      JA.clearJumpStateForToken(groundTok, { destroyShadow: true });
      canvas.tokens.placeables = prevPlaceables;
      canvas.tokens.controlled = prevControlled;
      check(
        p10ftFromGround.worldScale > 1.01 && p10ftFromGround.worldScale < 1.04 &&
        pGroundFrom10ft.dofBlurPx === 0 && pGroundFrom20ft.dofBlurPx === 0 && pGroundFrom30ft.dofBlurPx < 0.22 &&
        pHighZoomOut.worldScale < pHighZoomMid.worldScale && pHighZoomMid.worldScale < pHighZoomNear.worldScale &&
        pHighZoomOut.dofBlurPx < 0.25 && pHighZoomNear.dofBlurPx > 1.2 &&
        pHighZoomOut.cameraOcclusionAlpha === 1 && pHighZoomNear.cameraOcclusionAlpha > 0.2 && pHighZoomNear.cameraOcclusionAlpha < 0.9 && pHighZoomIn.cameraOcclusionAlpha === 0 &&
        pHighFromGround.worldScale > 1.25 && pHighFromGround.perspectiveScale > 1.25 && pHighFromGround.perspectiveOffsetY < -35 &&
        p10ftParallax.parallaxOffsetX > 15 && pHighFromGround.parallaxOffsetX > p10ftParallax.parallaxOffsetX && pHighParallaxNorthCam.parallaxOffsetY > 30 &&
        pHighFromGround.shadowScaleMult < 0.70 && pHighFromGround.shadowAlphaMult < 0.66 &&
        pGroundFromHigh.cameraZoom < 0.80 && pGroundFromHigh.perspectiveScale < 0.80 && pGroundFromHigh.dofBlurPx > 0.35 && pGroundFromHigh.dofBlurPx < 0.75 &&
        pGroundFromHighZoomOut.dofBlurPx < pGroundFromHigh.dofBlurPx * 0.65 && pGroundFromHighMacro.dofBlurPx < 0.15 &&
        Math.abs(pHighSelf.perspectiveScale - 1) < 1e-6 && pHighSelf.dofBlurPx === 0 && pHighSelf.shadowOffsetY > 20 &&
        highScaleFromGround > 0.8 * 1.35 && highYFromGround < 250 - 60 &&
        Math.abs(groundScaleNormal - 0.8) < 1e-6 &&
        highScaleWhenSelected < highScaleFromGround && Math.abs(highScaleWhenSelected - 0.8 * 1.10) < 0.02 &&
        groundScaleFrom60ft < 0.8 * 0.80 &&
        Math.abs(groundScaleRestored - 0.8) < 1e-6 &&
        visStart === 25 && visMid > 25 && visMid < 60 && Math.abs(visMid - obsMid) < 1e-6 &&
        visEnd === 60 && obsEnd === 60 && tickerStoppedCleanly,
        `elevation-perspective: чистый резкий старт 10..30 фт (scale10=${p10ftFromGround.worldScale.toFixed(3)}, blur20=${pGroundFrom20ft.dofBlurPx.toFixed(2)}px, blur30=${pGroundFrom30ft.dofBlurPx.toFixed(2)}px), 3D-объём при зуме к 60 фт (ws=${pHighZoomOut.worldScale.toFixed(2)}->${pHighZoomMid.worldScale.toFixed(2)}->${pHighZoomNear.worldScale.toFixed(2)}, bokeh=${pHighZoomNear.dofBlurPx.toFixed(2)}px, alpha=${pHighZoomOut.cameraOcclusionAlpha}->${pHighZoomNear.cameraOcclusionAlpha.toFixed(2)}->${pHighZoomIn.cameraOcclusionAlpha}), ощутимый 360°-параллакс (dx10=+${p10ftParallax.parallaxOffsetX.toFixed(1)}, dx60=+${pHighFromGround.parallaxOffsetX.toFixed(1)}, dy60=+${pHighParallaxNorthCam.parallaxOffsetY.toFixed(1)}) и взгляд с 60 фт (camZoom=${pGroundFromHigh.cameraZoom.toFixed(2)}, dofBlur=${pGroundFromHigh.dofBlurPx.toFixed(2)}px)`
      );

      // Verify suppression of per-frame private `#animationData.elevation` interpolation in Foundry v14
      // and suppression of spurious `ActiveEffect("falling")` in dnd5e 6.0.0 (`TokenDocument5e.prototype._isFalling`) when `movementAction === 'fly'`
      const privAnimData = { x: 100, y: 200, elevation: 0 };
      class FakeTokenV14ElevClass extends FakeTokenClass {
        _prepareAnimation(from, changes) {
          return [{ attribute: 'elevation', parent: privAnimData, from: from.elevation ?? 0, to: changes.elevation ?? 10 }];
        }
      }
      class FakeTokenDoc5e {
        constructor() {
          this.elevation = 10;
          this.movementAction = 'fly';
          this.actor = { statuses: new Set(), system: { attributes: { movement: { speeds: { fly: 0 } } } } };
        }
        _isFalling() {
          const canFly = this.actor?.system?.attributes?.movement?.speeds?.fly
            && !this.actor.statuses.has('prone') && !this.actor.statuses.has('incapacitated');
          return !canFly && this.elevation > 0;
        }
      }
      globalThis.CONFIG = globalThis.CONFIG || {};
      globalThis.CONFIG.Token = { ...(globalThis.CONFIG.Token || {}), objectClass: FakeTokenV14ElevClass, documentClass: FakeTokenDoc5e };
      JA.installJumpAnimationPatch(FakeTokenV14ElevClass);
      const tokV14 = new FakeTokenV14ElevClass();
      const elevAttrs = tokV14._prepareAnimation({ x: 100, y: 200, elevation: 0 }, { elevation: 10 }, {}, { action: 'walk' });
      const doc5e = new FakeTokenDoc5e();
      const fallingWhenFlying = doc5e._isFalling();
      doc5e.movementAction = 'walk';
      const fallingWhenWalking = doc5e._isFalling();
      check(
        privAnimData.elevation === 10 && elevAttrs[0].from === 10 && elevAttrs[0].to === 10 &&
        fallingWhenFlying === false && fallingWhenWalking === true,
        `fly-v14-dnd5e-no-freeze: #animationData.elevation мгновенно ставится в a.to (${privAnimData.elevation}, delta=0), а dnd5e _isFalling при movementAction='fly' не спамит ActiveEffect falling (fly=${fallingWhenFlying}, walk=${fallingWhenWalking})`
      );

      // 5f-fall. Falling animation (`Falling` / `statusId: "falling"` / `plummet()`):
      //  - `isTokenFalling` detects `actor.statuses.has('falling')`, `document.hasStatusEffect('falling')`, and `movementAction === 'fall'`,
      //    and forces `isTokenInFlyMode(token) === false`;
      //  - `computeFallingLoopFrame` produces turbulent mid-air sway (`tiltAngle`, `offsetX`, `scaleY > scaleX`),
      //    keeping a stationary `steadyLiftY` so the clickable `falling.svg` status icon stays steady;
      //  - `computeFallPlungeFrame` accelerates along a gravity parabola during the dive (`u < 0.56`, `scaleY > 1.15 > scaleX`),
      //    squashes the token on ground impact (`u ~ 0.64`, `scaleX > 1.22`, `scaleY < 0.80`), and settles to `1.0x, 0px, 0°` at `u = 1`;
      //  - `syncTokenFlyHover` starts the continuous falling loop when the `falling` status appears and triggers `_ssFallPlunge` on `plummet()` (`60 -> 0 ft`).
      const fallLoop0 = JA.computeFallingLoopFrame(1, 0, { gridSize: 100, tokenSize: 100, elevation: 60 });
      const fallLoopMid = JA.computeFallingLoopFrame(1, 0.5, { gridSize: 100, tokenSize: 100, elevation: 60 });
      const plungeStart = JA.computeFallPlungeFrame(0, { fromElevation: 60, toElevation: 0, gridSize: 100, tokenSize: 100 });
      const plungeAir = JA.computeFallPlungeFrame(0.45, { fromElevation: 60, toElevation: 0, gridSize: 100, tokenSize: 100 });
      const plungePreImp = JA.computeFallPlungeFrame(0.5599, { fromElevation: 60, toElevation: 0, gridSize: 100, tokenSize: 100 });
      const plungePostImp = JA.computeFallPlungeFrame(0.5601, { fromElevation: 60, toElevation: 0, gridSize: 100, tokenSize: 100 });
      const plungeImpact = JA.computeFallPlungeFrame(0.64, { fromElevation: 60, toElevation: 0, gridSize: 100, tokenSize: 100 });
      const plungeEnd = JA.computeFallPlungeFrame(1.0, { fromElevation: 60, toElevation: 0, gridSize: 100, tokenSize: 100 });
      const impactSeamContinuous = Math.abs(plungePreImp.tiltAngle - plungePostImp.tiltAngle) < 0.2 &&
        Math.abs(plungePreImp.scaleX - plungePostImp.scaleX) < 0.01 &&
        Math.abs(plungePreImp.scaleY - plungePostImp.scaleY) < 0.01;
      const fallTok = new FakeTokenClass();
      fallTok.document.id = 'fall-tok';
      fallTok.document.elevation = 60;
      fallTok.document._source = { elevation: 60, movementAction: 'fly' };
      fallTok.document.movementAction = 'fly';
      fallTok.actor = { statuses: new Set(['falling']) };
      // Live drag-preview clone under the cursor while dragging a falling token
      const dragPreviewClone = {
        isPreview: true,
        destroyed: false,
        w: 100,
        h: 100,
        document: { x: 400, y: 250, width: 1, height: 1, rotation: 0, lockRotation: false },
        get center() { return { x: this.document.x + 50, y: this.document.y + 50 }; },
        mesh: {
          destroyed: false,
          position: { x: 450, y: 300, set(nx, ny) { this.x = nx; this.y = ny; } },
          scale: { x: 1, y: 1, set(sx, sy) { this.x = sx; this.y = sy; } },
          angle: 0
        }
      };
      fallTok._preview = dragPreviewClone;
      const detectedFalling = JA.isTokenFalling(fallTok);
      const flySuppressedWhenFalling = JA.isTokenInFlyMode(fallTok) === false;
      const fallTickFns = [];
      const prevFallTicker = canvas.app?.ticker;
      if (!canvas.app) canvas.app = {};
      canvas.app.ticker = {
        add(fn) { if (!fallTickFns.includes(fn)) fallTickFns.push(fn); },
        remove(fn) { const i = fallTickFns.indexOf(fn); if (i >= 0) fallTickFns.splice(i, 1); }
      };
      const syncedFallingLoop = JA.syncTokenFlyHover(fallTok);
      for (let i = 0; i < 6; i++) {
        for (const fn of [...fallTickFns]) fn();
      }
      const inFallingLoopScaleY = fallTok._ssJumpState?.scaleY ?? 1;
      const dragPreviewSynced = Math.abs(dragPreviewClone.mesh.angle - fallTok.mesh.angle) < 1e-4 &&
        dragPreviewClone.mesh.position.y < 300 - 15;
      // Verify that neither WASD (1 cell) nor mouse dragging (8 cells) disturbs `_ssHoverPhase` or enables `_ssActiveMoveAnim`
      const phaseBeforeWasd = fallTok._ssHoverPhase;
      const wasdCtx = { duration: 310, time: 0, onAnimate: [], postAnimate: [] };
      JA.attachJumpAnimationToContext(fallTok, { x: 100, y: 200, elevation: 60 }, { x: 200 }, wasdCtx, { method: 'keyboard', action: 'walk' });
      for (const t of [80, 160, 250, 310]) {
        wasdCtx.time = t;
        for (const fn of wasdCtx.onAnimate) fn(wasdCtx);
      }
      for (const fn of wasdCtx.postAnimate) fn();
      const wasdDidNotDisturbPhase = Math.abs(fallTok._ssHoverPhase - phaseBeforeWasd) < 1e-6 && !fallTok._ssActiveMoveAnim;
      const dragCtx = { duration: 2480, time: 0, onAnimate: [], postAnimate: [] };
      JA.attachJumpAnimationToContext(fallTok, { x: 200, y: 200, elevation: 60 }, { x: 1000 }, dragCtx, { method: 'dragging', action: 'walk' });
      for (const t of [400, 1200, 2000, 2480]) {
        dragCtx.time = t;
        for (const fn of dragCtx.onAnimate) fn(dragCtx);
      }
      for (const fn of dragCtx.postAnimate) fn();
      const dragDidNotDisturbPhase = Math.abs(fallTok._ssHoverPhase - phaseBeforeWasd) < 1e-6 && !fallTok._ssActiveMoveAnim;
      fallTok._preview = null;

      // Verify step-down elevation adjustments via Q (`60 -> 55` ft and `55 -> 10` ft with supporting floor at `0` ft):
      // while empty air remains underneath (still falling), the landing plunge `_ssFallPlunge` MUST NOT start!
      fallTok.document.parent = {};
      fallTok.document._findSupportingSurface = ({ position }) => ({ elevation: 0, level: null, region: null });
      fallTok.document.elevation = 55;
      fallTok.document._source = { elevation: 55, movementAction: 'walk' };
      fallTok.document.movementAction = 'walk';
      JA.syncTokenFlyHover(fallTok, { elevation: 55 }, {});
      const qStepInAirNoPlunge = !fallTok._ssFallPlunge && JA.isTokenFalling(fallTok);
      for (let i = 0; i < 8; i++) {
        for (const fn of [...fallTickFns]) fn();
      }
      // Simulate clicking the falling icon (`TokenDocument5e#plummet()`: dropping elevation `55 -> 0` with `{ animate: false, dnd5e: { fall: { distance: 55 } } }`)
      fallTok.document.elevation = 0;
      fallTok.document._source = { elevation: 0, movementAction: 'fall' };
      fallTok.actor.statuses.delete('falling');
      JA.syncTokenFlyHover(fallTok, { elevation: 0 }, { action: 'fall', dnd5e: { fall: { distance: 55 } } });
      const plungeStarted = Boolean(fallTok._ssFallPlunge) && fallTok._ssVisualElevation === 55;
      // Verify that pressing WASD mid-plunge (`_ssFallPlunge`) DOES NOT reset `_ssFallPlunge` to null
      const midPlungeWasdCtx = { duration: 310, time: 0, onAnimate: [], postAnimate: [] };
      JA.attachJumpAnimationToContext(fallTok, { x: 200, y: 200, elevation: 0 }, { x: 300 }, midPlungeWasdCtx, { method: 'keyboard', action: 'walk' });
      const plungeSurvivedWasdAndDrag = Boolean(fallTok._ssFallPlunge) && !fallTok._ssActiveMoveAnim;
      for (const fn of midPlungeWasdCtx.postAnimate) fn();
      // Verify that a subsequent `deleteActiveEffect` hook (`syncTokenFlyHover(fallTok)`) does not abort an active `_ssFallPlunge`
      JA.syncTokenFlyHover(fallTok);
      const plungeSurvivedStatusDelete = Boolean(fallTok._ssFallPlunge);
      for (let i = 0; i < 280; i++) {
        for (const fn of [...fallTickFns]) fn();
      }
      const plungeCompletedCleanly = !fallTok._ssFallPlunge && !fallTok._ssJumpState && fallTok._ssLastElevation === 0 && fallTickFns.length === 0;

      // 5f-roll. Parkour landing roll when holding W (`KeyW` / `core.moveUp`) while descending into a landing:
      //  - C⁰-continuous seam at `FALL_IMPACT_T` (`0.56`), compact tuck (`scaleX/Y < 0.92`), full 360° roll (`tiltAngle`),
      //    and clean settle (`1.0x, 0px, 360° ≡ 0°`) at `u = 1`;
      //  - Holding `KeyW` in `game.keyboard.downKeys` on a controlled token activates `landingRoll: true` in `syncTokenFlyHover`
      //    (both at plunge start and via mid-air latch before `FALL_IMPACT_T`).
      const rollImpactT = JA.computeFallImpactT(30, 5, { landingRoll: true });
      const rollPre = JA.computeFallPlungeFrame(rollImpactT - 0.0001, { fromElevation: 30, toElevation: 0, landingRoll: true, rollDir: 1 });
      const rollPost = JA.computeFallPlungeFrame(rollImpactT + 0.0001, { fromElevation: 30, toElevation: 0, landingRoll: true, rollDir: 1 });
      const rollLand = JA.computeFallPlungeFrame(rollImpactT + (1 - rollImpactT) * 0.12, { fromElevation: 30, toElevation: 0, landingRoll: true, rollDir: 1 });
      const rollMid = JA.computeFallPlungeFrame(rollImpactT + (1 - rollImpactT) * 0.61, { fromElevation: 30, toElevation: 0, landingRoll: true, rollDir: 1 });
      const rollEnd = JA.computeFallPlungeFrame(1.0, { fromElevation: 30, toElevation: 0, landingRoll: true, rollDir: 1 });
      const rollNegEnd = JA.computeFallPlungeFrame(1.0, { fromElevation: 30, toElevation: 0, landingRoll: true, rollDir: -1 });
      const rollSeamOk = Math.abs(rollPre.tiltAngle - rollPost.tiltAngle) < 0.5 &&
        Math.abs(rollPre.scaleX - rollPost.scaleX) < 0.01 &&
        Math.abs(rollPre.scaleY - rollPost.scaleY) < 0.01 &&
        Math.abs(rollLand.tiltAngle) < 3 && rollLand.scaleY < 0.90 &&
        Math.abs(rollMid.scaleX - rollMid.scaleY) < 1e-6;
      const rollDurPlain = JA.computeFallDurationMs(30, 5);
      const rollDurWithW = JA.computeFallDurationMs(30, 5, undefined, { landingRoll: true });

      const prevKb = game.keyboard;
      try {
        game.keyboard = { downKeys: new Set(['KeyW']), moveKeys: new Set(['up']) };
        fallTok.controlled = true;
        fallTok.document.elevation = 20;
        fallTok.document._source = { elevation: 20, movementAction: 'walk', texture: { scaleX: 1 } };
        fallTok.actor.statuses.add('falling');
        JA.syncTokenFlyHover(fallTok, { elevation: 20 }, {});
        fallTok.document.elevation = 0;
        fallTok.document._source = { elevation: 0, movementAction: 'walk', texture: { scaleX: 1 } };
        JA.syncTokenFlyHover(fallTok, { elevation: 0 }, {});
        const rollStartedFromHeldW = Boolean(fallTok._ssFallPlunge?.landingRoll === true && fallTok._ssFallPlunge?.rollDir === 1);
        fallTok._ssFallPlunge = null;
        JA.clearJumpStateForToken(fallTok);

        // Left (`A`) and Right (`D`) directions also trigger landing roll with matching spin sign (-1 / +1)
        game.keyboard = { downKeys: new Set(['KeyA']), moveKeys: new Set(['left']) };
        fallTok.document.elevation = 20;
        fallTok.document._source = { elevation: 20, movementAction: 'walk', texture: { scaleX: 1 } };
        fallTok.actor.statuses.add('falling');
        JA.syncTokenFlyHover(fallTok, { elevation: 20 }, {});
        fallTok.document.elevation = 0;
        fallTok.document._source = { elevation: 0, movementAction: 'walk', texture: { scaleX: 1 } };
        JA.syncTokenFlyHover(fallTok, { elevation: 0 }, {});
        const rollStartedFromHeldA = Boolean(fallTok._ssFallPlunge?.landingRoll === true && fallTok._ssFallPlunge?.rollDir === -1);
        fallTok._ssFallPlunge = null;
        JA.clearJumpStateForToken(fallTok);

        game.keyboard = { downKeys: new Set(['KeyD']), moveKeys: new Set(['right']) };
        fallTok.document.elevation = 20;
        fallTok.document._source = { elevation: 20, movementAction: 'walk', texture: { scaleX: -1 } };
        fallTok.actor.statuses.add('falling');
        JA.syncTokenFlyHover(fallTok, { elevation: 20 }, {});
        fallTok.document.elevation = 0;
        fallTok.document._source = { elevation: 0, movementAction: 'walk', texture: { scaleX: -1 } };
        JA.syncTokenFlyHover(fallTok, { elevation: 0 }, {});
        const rollStartedFromHeldD = Boolean(fallTok._ssFallPlunge?.landingRoll === true && fallTok._ssFallPlunge?.rollDir === 1);
        fallTok._ssFallPlunge = null;
        JA.clearJumpStateForToken(fallTok);

        // Mid-air W latch: start without W, press W during free-fall (`u < FALL_IMPACT_T`) -> latches seamlessly
        game.keyboard = { downKeys: new Set(), moveKeys: new Set() };
        fallTok.document.elevation = 20;
        fallTok.document.texture = { scaleX: -1 };
        fallTok.document._source = { elevation: 20, movementAction: 'walk', texture: { scaleX: -1 } };
        fallTok.actor.statuses.add('falling');
        JA.syncTokenFlyHover(fallTok, { elevation: 20 }, {});
        fallTok.document.elevation = 0;
        fallTok.document._source = { elevation: 0, movementAction: 'walk', texture: { scaleX: -1 } };
        JA.syncTokenFlyHover(fallTok, { elevation: 0 }, {});
        const initiallyNoRoll = fallTok._ssFallPlunge?.landingRoll === false;
        game.keyboard = { downKeys: new Set(['KeyW']), moveKeys: new Set(['up']) };
        for (const fn of [...fallTickFns]) fn();
        const latchedMidAir = Boolean(fallTok._ssFallPlunge?.landingRoll === true && fallTok._ssFallPlunge?.rollDir === -1);
        fallTok._ssFallPlunge = null;
        JA.clearJumpStateForToken(fallTok);
        fallTok.document.texture = { scaleX: 1 };
        fallTok.controlled = false;

        check(
          rollSeamOk &&
          rollMid.tiltAngle > 150 && rollMid.tiltAngle < 270 &&
          rollMid.scaleX < 0.96 && rollMid.scaleY < 0.96 &&
          rollMid.steadyScale === 1 &&
          Math.abs(rollEnd.tiltAngle - 360) < 1e-4 &&
          Math.abs(rollNegEnd.tiltAngle + 360) < 1e-4 &&
          Math.abs(rollEnd.scaleX - 1) < 1e-4 &&
          Math.abs(rollEnd.scaleY - 1) < 1e-4 &&
          Math.abs(rollEnd.offsetX) < 1e-4 &&
          Math.abs(rollEnd.offsetY) < 1e-4 &&
          rollDurWithW > rollDurPlain &&
          rollStartedFromHeldW &&
          rollStartedFromHeldA &&
          rollStartedFromHeldD &&
          initiallyNoRoll &&
          latchedMidAir,
          `fall-landing-roll: seam=${rollSeamOk}, midTilt=${rollMid.tiltAngle.toFixed(1)}, endTilt=${rollEnd.tiltAngle.toFixed(1)}/${rollNegEnd.tiltAngle.toFixed(1)}, dur=${rollDurPlain}->${rollDurWithW}, heldWAD=${rollStartedFromHeldW}/${rollStartedFromHeldA}/${rollStartedFromHeldD}, midLatch=${initiallyNoRoll}->${latchedMidAir}`
        );
      } finally {
        game.keyboard = prevKb;
      }

      // 5f-nodup. Regression: no double-trigger on chained W+Q landing roll, W+E horizontal+upward jump, or in-place E air-jump
      const prevKbNoDup = game.keyboard;
      try {
        // (1) Chained W+Q: updateToken starts plunge #1, then delayed attachJumpAnimationToContext + extra W step + deleteAE must NOT start plunge #2
        game.keyboard = { downKeys: new Set(['KeyW']), moveKeys: new Set(['up']) };
        fallTok.controlled = true;
        fallTok.x = 200;
        fallTok.y = 200;
        fallTok.document.x = 200;
        fallTok.document.y = 200;
        fallTok.document.elevation = 5;
        fallTok.document._source = { x: 200, y: 200, elevation: 5, movementAction: 'walk', texture: { scaleX: 1 } };
        fallTok.actor.statuses.add('falling');
        JA.syncTokenFlyHover(fallTok, { elevation: 5 }, {});
        fallTok.document.y = 100;
        fallTok.document.elevation = 0;
        fallTok.document._source = { x: 200, y: 100, elevation: 0, movementAction: 'walk', texture: { scaleX: 1 } };
        JA.syncTokenFlyHover(fallTok, { y: 100, elevation: 0 }, {});
        const wqFirstPlunge = fallTok._ssFallPlunge;
        const wqStartedRoll = Boolean(wqFirstPlunge?.landingRoll === true);
        // Simulate delayed chained segment calling attachJumpAnimationToContext while plunge #1 is already running
        const wqChainCtx = { duration: 790, time: 0, onAnimate: [], postAnimate: [] };
        JA.attachJumpAnimationToContext(fallTok, { x: 200, y: 200, elevation: 5 }, { y: 100, elevation: 0 }, wqChainCtx, { action: 'walk' });
        const wqSamePlunge = fallTok._ssFallPlunge === wqFirstPlunge && fallTok._ssPrevAnimElevation === undefined;
        // Simulate extra horizontal W step update while plunge #1 is mid-roll
        fallTok.document.y = 0;
        fallTok.document._source = { x: 200, y: 0, elevation: 0, movementAction: 'walk', texture: { scaleX: 1 } };
        JA.syncTokenFlyHover(fallTok, { y: 0 }, {});
        const wqKeptLandedElev = fallTok._ssLandedPlungeElev === 0;
        // Finish plunge #1 and then remove `falling` status
        for (let i = 0; i < 280; i++) {
          for (const fn of [...fallTickFns]) fn();
        }
        const wqFinishedNoLoop = !fallTok._ssFallPlunge && !fallTok._ssJumpState;
        fallTok.actor.statuses.delete('falling');
        JA.syncTokenFlyHover(fallTok);
        const wqNoSecondPlunge = !fallTok._ssFallPlunge;

        // (2) Chained W+E: horizontal+upward updateToken must NOT trigger in-place `_ssAirJump` before `attachJumpAnimationToContext`
        fallTok.x = 200;
        fallTok.y = 200;
        fallTok.document.x = 200;
        fallTok.document.y = 200;
        fallTok.document.elevation = 0;
        fallTok.document._source = { x: 200, y: 200, elevation: 0, movementAction: 'walk', texture: { scaleX: 1 } };
        JA.clearJumpStateForToken(fallTok);
        JA.syncTokenFlyHover(fallTok, { elevation: 0 }, {});
        fallTok.document.y = 100;
        fallTok.document.elevation = 5;
        fallTok.document._source = { x: 200, y: 100, elevation: 5, movementAction: 'walk', texture: { scaleX: 1 } };
        JA.syncTokenFlyHover(fallTok, { y: 100, elevation: 5 }, {});
        const weNoPrematureAirJump = !fallTok._ssAirJump;
        const weCtx = { duration: 355, time: 0, onAnimate: [], postAnimate: [] };
        const weAttached = JA.attachJumpAnimationToContext(fallTok, { x: 200, y: 200, elevation: 0 }, { y: 100, elevation: 5 }, weCtx, { action: 'walk' });
        for (const fn of weCtx.postAnimate) fn();
        JA.syncTokenFlyHover(fallTok);
        const weNoPostAirJump = !fallTok._ssAirJump;

        // (3) In-place E (0 -> 5): background sync / duplicate same-target update must NOT reset `_ssAirJump`,
        //     while a true second E step (5 -> 10) still extends the jump cleanly.
        game.keyboard = { downKeys: new Set(), moveKeys: new Set() };
        fallTok.x = 200;
        fallTok.y = 200;
        fallTok.document.x = 200;
        fallTok.document.y = 200;
        fallTok.document.elevation = 0;
        fallTok.document._source = { x: 200, y: 200, elevation: 0, movementAction: 'walk', texture: { scaleX: 1 } };
        JA.clearJumpStateForToken(fallTok);
        JA.syncTokenFlyHover(fallTok, { elevation: 0 }, {});
        fallTok.document.elevation = 5;
        fallTok.document._source = { x: 200, y: 200, elevation: 5, movementAction: 'walk', texture: { scaleX: 1 } };
        JA.syncTokenFlyHover(fallTok, { elevation: 5 }, {});
        const eFirstAirJump = fallTok._ssAirJump;
        for (let i = 0; i < 6; i++) {
          for (const fn of [...fallTickFns]) fn();
        }
        const elapsedBeforeDup = Number(fallTok._ssAirJump?.elapsed) || 0;
        JA.syncTokenFlyHover(fallTok);
        JA.syncTokenFlyHover(fallTok, { elevation: 5 }, {});
        const eNoResetOnDup = fallTok._ssAirJump === eFirstAirJump && (Number(fallTok._ssAirJump?.elapsed) || 0) >= elapsedBeforeDup && elapsedBeforeDup > 0;
        fallTok.document.elevation = 10;
        fallTok.document._source = { x: 200, y: 200, elevation: 10, movementAction: 'walk', texture: { scaleX: 1 } };
        JA.syncTokenFlyHover(fallTok, { elevation: 10 }, {});
        const eSecondStepExtended = Boolean(fallTok._ssAirJump && fallTok._ssAirJump.toElevation === 10);
        JA.clearJumpStateForToken(fallTok);
        fallTok.controlled = false;

        check(
          wqStartedRoll && wqSamePlunge && wqKeptLandedElev && wqFinishedNoLoop && wqNoSecondPlunge &&
          weNoPrematureAirJump && weAttached && weNoPostAirJump &&
          eNoResetOnDup && eSecondStepExtended,
          `fall-and-airjump-no-double-trigger: wq=${wqStartedRoll}/${wqSamePlunge}/${wqKeptLandedElev}/${wqFinishedNoLoop}/${wqNoSecondPlunge}, we=${weNoPrematureAirJump}/${weAttached}/${weNoPostAirJump}, e=${eNoResetOnDup}/${eSecondStepExtended}`
        );
      } finally {
        game.keyboard = prevKbNoDup;
      }

      // Regression: lowering a falling token's elevation to 0 ft while `falling` status removal
      // is still deferred until plunge end must NOT bounce back into the falling loop or trigger
      // a second plunge when `deleteActiveEffect('falling')` arrives afterwards.
      fallTok.document.elevation = 20;
      fallTok.document._source = { elevation: 20, movementAction: 'walk' };
      fallTok.document.movementAction = 'walk';
      fallTok.actor.statuses.add('falling');
      JA.syncTokenFlyHover(fallTok, { elevation: 20 }, {});
      for (let i = 0; i < 8; i++) {
        for (const fn of [...fallTickFns]) fn();
      }
      const inLoopBeforeDrop = Boolean(fallTok._ssWasFalling);
      fallTok.document.elevation = 0;
      fallTok.document._source = { elevation: 0, movementAction: 'walk' };
      JA.syncTokenFlyHover(fallTok, { elevation: 0 }, {});
      const plunge1Started = fallTok._ssFallPlunge?.fromElevation === 20 && fallTok._ssFallPlunge?.toElevation === 0;
      for (let i = 0; i < 280; i++) {
        for (const fn of [...fallTickFns]) fn();
      }
      const landedGroundedWhileFallingPending = !fallTok._ssFallPlunge && !fallTok._ssWasFalling && !fallTok._ssJumpState && fallTickFns.length === 0;
      fallTok.actor.statuses.delete('falling');
      JA.syncTokenFlyHover(fallTok);
      const noSecondPlungeOnStatusDelete = !fallTok._ssFallPlunge && !fallTok._ssJumpState && fallTickFns.length === 0;
      const noDuplicatePlungeOnDelayedDelete = inLoopBeforeDrop && plunge1Started && landedGroundedWhileFallingPending && noSecondPlungeOnStatusDelete;

      // Verify automatic flight activation when actor sheet fly speed > 1 ft (even with `movementAction === 'walk'`)
      const sheetFlyTok = new FakeTokenClass();
      sheetFlyTok.document.elevation = 15;
      sheetFlyTok.document._source = { elevation: 15, movementAction: 'walk' };
      sheetFlyTok.document.movementAction = 'walk';
      sheetFlyTok.actor = { statuses: new Set(), system: { attributes: { movement: { speeds: { walk: 30, fly: 30 }, units: 'ft' } } } };
      const sheetFlyActive = JA.hasActorSheetFlySpeed(sheetFlyTok)
        && JA.isTokenInFlyMode(sheetFlyTok)
        && JA.isFlyAnimationSegment(sheetFlyTok, { x: 100, y: 100, elevation: 15 }, { x: 200 }, { method: 'keyboard', action: 'walk' });
      sheetFlyTok.actor.system.attributes.movement.speeds.fly = 1; // <= 1 ft DOES NOT enable flight
      const sheetFlyThresholdRespected = !JA.hasActorSheetFlySpeed(sheetFlyTok) && !JA.isTokenInFlyMode(sheetFlyTok);

      canvas.app.ticker = prevFallTicker;
      JA.clearJumpStateForToken(fallTok, { destroyShadow: true });
      check(
        detectedFalling && flySuppressedWhenFalling &&
        sheetFlyActive && sheetFlyThresholdRespected &&
        qStepInAirNoPlunge &&
        fallLoop0.steadyLiftY === fallLoopMid.steadyLiftY &&
        Math.abs(fallLoopMid.tiltAngle) > 8 && Math.abs(fallLoopMid.tiltAngle) < 12.5 && fallLoopMid.scaleY > fallLoopMid.scaleX &&
        impactSeamContinuous &&
        plungeStart.visualElevation === 60 && plungeAir.visualElevation < 40 && plungeAir.visualElevation > 0 &&
        plungeAir.scaleY > 1.15 && plungeAir.scaleX < 0.90 &&
        plungeImpact.visualElevation === 0 && plungeImpact.scaleX > 1.22 && plungeImpact.scaleY < 0.80 && plungeImpact.offsetY > 5 &&
        plungeEnd.scaleX === 1 && plungeEnd.scaleY === 1 && plungeEnd.offsetY === 0 && plungeEnd.tiltAngle === 0 &&
        syncedFallingLoop && inFallingLoopScaleY > 1.03 && inFallingLoopScaleY < 1.09 &&
        dragPreviewSynced && wasdDidNotDisturbPhase && dragDidNotDisturbPhase && plungeSurvivedWasdAndDrag &&
        plungeStarted && plungeSurvivedStatusDelete && plungeCompletedCleanly && noDuplicatePlungeOnDelayedDelete,
        `falling-anim: статус Falling ослаблен и изолирован от WASD/drag/Q-в-воздухе (tilt=${fallLoopMid.tiltAngle.toFixed(1)}°, scaleY=${fallLoopMid.scaleY.toFixed(2)}, sheetFly>1ft=ok), а приземление ведёт пике (stretch=${plungeAir.scaleY.toFixed(2)}x) и удар (squash=${plungeImpact.scaleX.toFixed(2)}x/${plungeImpact.scaleY.toFixed(2)}x)`
      );

      // 5f-floor. Floor detection system: pixel-perfect tiles (no walking on transparent air pixels) + standing on other tokens
      const prevTiles = canvas.tiles;
      const prevFloorPlaceables = canvas.tokens.placeables;
      // 300x300 tile at 20 ft elevation: opaque bridge plank runs ONLY along y ∈ [125..175]; the rest of the PNG bounds is transparent air (alpha = 0)
      const bridgeTile = {
        destroyed: false,
        document: { id: 'bridge-tile-20', x: 0, y: 0, width: 300, height: 300, elevation: 20, alpha: 1, hidden: false, _source: { elevation: 20 } },
        mesh: {
          destroyed: false,
          _texture: { valid: true, width: 300, height: 300 },
          canvasBounds: { minX: 0, minY: 0, maxX: 300, maxY: 300, contains(px, py) { return px >= 0 && px <= 300 && py >= 0 && py <= 300; } },
          containsCanvasPoint(pt, thr = 0.25) {
            const alpha = (pt.x >= 0 && pt.x <= 300 && pt.y >= 125 && pt.y <= 175) ? 1.0 : 0.0;
            return alpha >= thr;
          }
        }
      };
      // Large 2x2 mount token (200x200) at 0 ft elevation (top surface `topElevation = 10` ft) at (400, 100)
      const mountTok = new FakeTokenClass();
      mountTok.document.id = 'mount-2x2';
      mountTok.document.x = 400;
      mountTok.document.y = 100;
      mountTok.document.width = 2;
      mountTok.document.height = 2;
      mountTok.document.elevation = 0;
      mountTok.document._source = { x: 400, y: 100, width: 2, height: 2, elevation: 0, movementAction: 'walk' };

      const walkerOnBridge = new FakeTokenClass();
      walkerOnBridge.document.id = 'walker-bridge';
      walkerOnBridge.document.x = 100;
      walkerOnBridge.document.y = 100; // center (150, 150) — right on the opaque bridge plank!
      walkerOnBridge.document.width = 1;
      walkerOnBridge.document.height = 1;
      walkerOnBridge.document.elevation = 20;
      walkerOnBridge.document.movementAction = 'walk';
      walkerOnBridge.document._source = { x: 100, y: 100, width: 1, height: 1, elevation: 20, movementAction: 'walk' };
      walkerOnBridge.actor = { statuses: new Set(), system: { attributes: { movement: { speeds: { walk: 30, fly: 30 }, units: 'ft' } } } };

      canvas.tiles = { placeables: [bridgeTile] };
      canvas.tokens.placeables = [mountTok, walkerOnBridge];
      JA.invalidateSupportingSurfaces();

      const surfOnOpaquePlank = JA.resolveSupportingSurface(walkerOnBridge);
      const groundedOnBridge = surfOnOpaquePlank?.elevation === 20
        && surfOnOpaquePlank?.sourceType === 'tile'
        && JA.isTokenInFlyMode(walkerOnBridge) === false
        && JA.isFlyAnimationSegment(walkerOnBridge, { x: 50, y: 100, elevation: 20 }, { x: 150, y: 100, elevation: 20 }, { method: 'keyboard', action: 'walk' }) === false
        && JA.isWalkAnimationSegment(walkerOnBridge, { x: 50, y: 100, elevation: 20 }, { x: 150, y: 100, elevation: 20 }, { method: 'keyboard', action: 'walk' }) === true;

      // Step into the transparent area of the SAME tile (x=100, y=10 -> center 150, 60, inside the 300x300 bounds, but alpha=0!):
      // floor drops out to 0 ft (no walking on thin air!), and a fly-capable creature transitions into flight
      const surfInTransparentAir = JA.resolveSupportingSurface(walkerOnBridge, { x: 100, y: 10, elevation: 20 });
      const noWalkingOnTransparentTile = surfInTransparentAir?.elevation === 0 && surfInTransparentAir?.sourceType === 'scene';
      const fliesWhenSteppingOffPlank = JA.isFlyAnimationSegment(
        walkerOnBridge,
        { x: 100, y: 100, elevation: 20 },
        { x: 100, y: 10, elevation: 20 },
        { method: 'keyboard', action: 'walk' }
      ) === true;

      // Standing atop the 2x2 mount token (x=450, y=150 -> center 500, 200 inside mount 400..600 x 100..300) at 10 ft elevation
      walkerOnBridge.document.x = 450;
      walkerOnBridge.document.y = 150;
      walkerOnBridge.document.elevation = 10;
      walkerOnBridge.document._source = { x: 450, y: 150, width: 1, height: 1, elevation: 10, movementAction: 'walk' };
      JA.invalidateSupportingSurfaces();
      const surfOnMount = JA.resolveSupportingSurface(walkerOnBridge);
      const supportedOnMountToken = surfOnMount?.elevation === 10
        && surfOnMount?.sourceType === 'token'
        && JA.isTokenInFlyMode(walkerOnBridge) === false;

      // Verify a walking token stepping off another token into empty air: the `falling` effect arrives mid-`walk` step,
      // and the falling animation MUST engage immediately without being cleared in `postAnimate` (no second step needed!)
      const stepOffFns = [];
      canvas.app.ticker = {
        add(fn) { if (!stepOffFns.includes(fn)) stepOffFns.push(fn); },
        remove(fn) { const i = stepOffFns.indexOf(fn); if (i >= 0) stepOffFns.splice(i, 1); }
      };
      walkerOnBridge.actor.system.attributes.movement.speeds.fly = 0;
      const stepOffCtx = { duration: 310, time: 0, onAnimate: [], postAnimate: [] };
      JA.attachJumpAnimationToContext(
        walkerOnBridge,
        { x: 450, y: 150, elevation: 10 },
        { x: 650, y: 150, elevation: 10 },
        stepOffCtx,
        { method: 'keyboard', action: 'walk' }
      );
      stepOffCtx.time = 40;
      for (const fn of stepOffCtx.onAnimate) fn(stepOffCtx);
      // Mid-step (40 ms), dnd5e creates ActiveEffect 'falling' -> triggers syncTokenFlyHover
      walkerOnBridge.document.x = 650;
      walkerOnBridge.document._source = { x: 650, y: 150, width: 1, height: 1, elevation: 10, movementAction: 'walk' };
      walkerOnBridge.actor.statuses.add('falling');
      JA.syncTokenFlyHover(walkerOnBridge);
      for (const t of [120, 220, 310]) {
        stepOffCtx.time = t;
        for (const fn of [...stepOffFns]) fn();
        for (const fn of stepOffCtx.onAnimate) fn(stepOffCtx);
      }
      for (const fn of stepOffCtx.postAnimate) fn();
      const fallingImmediateAfterStepOff = Boolean(walkerOnBridge._ssJumpState)
        && (walkerOnBridge._ssHoverBlend ?? 0) > 0.3
        && stepOffFns.length > 0;
      JA.clearJumpStateForToken(walkerOnBridge, { destroyShadow: true });
      canvas.app.ticker = prevFallTicker;

      canvas.tiles = prevTiles;
      canvas.tokens.placeables = prevFloorPlaceables;
      JA.invalidateSupportingSurfaces();
      check(
        groundedOnBridge && noWalkingOnTransparentTile && fliesWhenSteppingOffPlank && supportedOnMountToken && fallingImmediateAfterStepOff,
        `floor-detect: pixel-perfect тайл держит на непрозрачной балке (${surfOnOpaquePlank?.elevation}ft), сбрасывает на прозрачных пикселях PNG (${surfInTransparentAir?.elevation}ft), держит на токене 2x2 (${surfOnMount?.elevation}ft) и сразу включает падение при сходе`
      );

      // 5f-hitbox. Synchronizing interactive hitbox (`token.hitArea`), border (`border`), bars (`bars`),
      //            nameplate (`nameplate`), `_getDragOrigin`, and selection marquee (`_overlapsSelection`) with elevation perspective and flight:
      class FakePoly {
        constructor(pts) { this.points = [...pts]; }
        clearCache() {}
        contains(px, py) {
          const xs = [this.points[0], this.points[2], this.points[4], this.points[6]];
          const ys = [this.points[1], this.points[3], this.points[5], this.points[7]];
          return px >= Math.min(...xs) && px <= Math.max(...xs) && py >= Math.min(...ys) && py <= Math.max(...ys);
        }
      }
      class FakeRect {
        constructor(x, y, width, height) { this.x = x; this.y = y; this.width = width; this.height = height; }
      }
      class FakeHitboxTokenClass extends FakeTokenClass {
        constructor() {
          super();
          this.position = { x: 100, y: 200 };
          this.shape = new FakePoly([0, 0, 100, 0, 100, 100, 0, 100]);
          this.hitArea = this.shape;
          const makeBoxSub = () => ({
            destroyed: false, x: 0, y: 0, alpha: 1, visible: true,
            position: { x: 0, y: 0, set(nx, ny) { this.x = nx; this.y = ny; } },
            scale: { x: 1, y: 1, set(sx, sy) { this.x = sx; this.y = sy; } }
          });
          this.border = makeBoxSub();
          this.bars = makeBoxSub();
          this.effects = makeBoxSub();
          this.nameplate = makeBoxSub();
          this.tooltip = makeBoxSub();
        }
        _refreshShape() {
          this.shape = new FakePoly([0, 0, 100, 0, 100, 100, 0, 100]);
          this.hitArea = this.shape;
        }
        _getDragOrigin() {
          return { x: this.document.x + 50, y: this.document.y + 50 };
        }
        _overlapsSelection(rect) {
          const lx = rect.x - this.position.x;
          const ly = rect.y - this.position.y;
          return lx < 100 && lx + rect.width > 0 && ly < 100 && ly + rect.height > 0;
        }
      }
      globalThis.CONFIG = globalThis.CONFIG || {};
      globalThis.CONFIG.Token = { ...(globalThis.CONFIG.Token || {}), objectClass: FakeHitboxTokenClass };
      JA.installJumpAnimationPatch(FakeHitboxTokenClass);
      const hbTok = new FakeHitboxTokenClass();
      hbTok.document.x = 100;
      hbTok.document.y = 200;
      hbTok.document.elevation = 60;
      hbTok.document.movementAction = 'fly';
      hbTok.document._source = { x: 100, y: 200, width: 1, height: 1, elevation: 60, movementAction: 'fly' };
      hbTok._ssHoverBlend = 1;
      JA.syncTokenFlyHover(hbTok);
      hbTok._refreshShape();
      const vBounds = JA.getTokenVisualBounds(hbTok);
      const meshCenterLocalX = hbTok.mesh.position.x - hbTok.document.x;
      const meshCenterLocalY = hbTok.mesh.position.y - hbTok.document.y;
      const hitAtVisualCenter = hbTok.hitArea.contains(meshCenterLocalX, meshCenterLocalY);
      const hitAtOldBottomGround = hbTok.hitArea.contains(50, 96);
      const logicalShapeIntact = hbTok.shape.points[0] === 0 && hbTok.shape.points[4] === 100 && hbTok.shape.points[5] === 100;
      const borderScaledAndShifted = Math.abs(hbTok.border.scale.x - vBounds.scale) < 1e-4 &&
        Math.abs((hbTok.document.x + hbTok.border.x) - vBounds.x) < 0.1 &&
        Math.abs((hbTok.document.y + hbTok.border.y) - vBounds.y) < 0.1;
      const barsSynced = Math.abs(hbTok.bars.x - hbTok.border.x) < 1e-4 && Math.abs(hbTok.bars.y - hbTok.border.y) < 1e-4;
      const dragOrig = hbTok._getDragOrigin();
      const dragOriginMatchesVisual = Math.abs(dragOrig.x - vBounds.centerX) < 0.5 && Math.abs(dragOrig.y - vBounds.centerY) < 0.5;
      const boxSelectHitsVisual = hbTok._overlapsSelection(new FakeRect(vBounds.centerX - 10, vBounds.centerY - 10, 20, 20));
      const boxSelectMissesEmptyGround = !hbTok._overlapsSelection(new FakeRect(140, 292, 20, 12));
      hbTok.document.elevation = 0;
      hbTok.document._source.elevation = 0;
      JA.clearJumpStateForToken(hbTok, { destroyShadow: true });
      const hitRestoredOnClear = hbTok.hitArea === hbTok.shape && hbTok.border.x === 0 && hbTok.border.y === 0 && hbTok.border.scale.x === 1;
      check(
        hitAtVisualCenter && !hitAtOldBottomGround && logicalShapeIntact &&
        borderScaledAndShifted && barsSynced && dragOriginMatchesVisual &&
        boxSelectHitsVisual && boxSelectMissesEmptyGround && hitRestoredOnClear,
        `visual-hitbox-sync: хитбокс и UI следуют за токеном на 60ft (scale=${vBounds.scale.toFixed(2)}, dy=${Math.round(vBounds.centerY - 250)}px, hitVisual=${hitAtVisualCenter}, hitOldGround=${hitAtOldBottomGround}, dragOriginY=${Math.round(dragOrig.y)}) и чисто сбрасываются`
      );

      // 5f-fall-sync. Synchronizing `falling` status onset with `movementAnimationPromise` completion
      //               and delaying `plummet()` landing (`playLandingVfx` + `move`) until ground impact (`FALL_IMPACT_T`):
      let parentUpdates = 0;
      let landingVfxCalls = 0;
      let fallingApplied = false;
      class FakeParentTokenDoc {
        _onUpdate(changed, options, userId) {
          parentUpdates++;
          if (Number(options?.dnd5e?.fall?.distance) > 0 && this.object) {
            this.object._ssFallPlunge = { durationMs: 80 };
          }
        }
        async _onUpdateMovement() {}
        async move(waypoints, options) {
          this._onUpdate({ elevation: 0 }, options, 'u1');
          return true;
        }
      }
      class FakeDndTokenDoc extends FakeParentTokenDoc {
        constructor(obj) {
          super();
          this.parent = { id: 'scene-1' };
          this.object = obj;
          this.movementAction = 'walk';
          this._source = { x: 0, y: 0, elevation: 10, movementAction: 'walk' };
          this.actor = { statuses: new Set(), system: { attributes: { movement: { speeds: { walk: 30, fly: 0 } } } } };
        }
        _isFalling() { return true; }
        async _onUpdateMovement() {
          fallingApplied = true;
          this.actor.statuses.add('falling');
        }
        _onUpdate(changed, options, userId) {
          super._onUpdate(changed, options, userId);
          if (options?.dnd5e?.fall?.distance) landingVfxCalls++;
        }
      }
      const prevDndGlobal = globalThis.dnd5e;
      const syncTickerFns = [];
      canvas.app.ticker = {
        add(fn) { syncTickerFns.push(fn); },
        remove() {}
      };
      const prevBaseTokenDoc = globalThis.foundry?.documents?.TokenDocument;
      globalThis.foundry = globalThis.foundry || {};
      globalThis.foundry.documents = { ...(globalThis.foundry.documents || {}), TokenDocument: FakeParentTokenDoc };
      globalThis.dnd5e = { documents: { TokenDocument5e: FakeDndTokenDoc } };
      try {
        JA.installJumpAnimationPatch(FakeHitboxTokenClass);
        let resolveWalkAnim;
        const fakeTokObj = { destroyed: false, movementAnimationPromise: Promise.resolve() };
        const fakeDndDoc = new FakeDndTokenDoc(fakeTokObj);
        // Emulate Foundry v14 order: `#onUpdateMovement` starts BEFORE `super._onUpdate`, which assigns the new `movementAnimationPromise`
        const moveHookProm = fakeDndDoc._onUpdateMovement({ origin: { elevation: 10 }, destination: { elevation: 10 } }, { animate: true }, {});
        fakeTokObj.movementAnimationPromise = new Promise((r) => { resolveWalkAnim = r; });
        await new Promise((r) => setTimeout(r, 15));
        const notPrematureMidWalk = fallingApplied === false;
        resolveWalkAnim();
        await moveHookProm;
        const appliedRightAfterWalk = fallingApplied === true && fakeDndDoc.actor.statuses.has('falling');

        // Emulate `plummet()`: `move(wp, { animate: false, dnd5e: { fall: { distance: 20 } } })` (80ms * 0.56 = 45ms)
        const tPlummet0 = performance.now();
        const plummetMoveProm = fakeDndDoc.move({ action: 'fall', elevation: 0 }, { animate: false, dnd5e: { fall: { distance: 20 } } });
        const parentRanImmediately = parentUpdates === 1 && landingVfxCalls === 0;
        await plummetMoveProm;
        const plummetElapsed = performance.now() - tPlummet0;
        await new Promise((r) => setTimeout(r, 10));
        const landingSyncedToImpact = landingVfxCalls === 1 && parentUpdates === 1 && plummetElapsed >= 35;
        check(
          notPrematureMidWalk && appliedRightAfterWalk && parentRanImmediately && landingSyncedToImpact,
          `fall-timing-sync: статус falling ждёт конца шага (midWalk=${!notPrematureMidWalk}, afterWalk=${appliedRightAfterWalk}), а приземление plummet синхронизировано с ударом (${Math.round(plummetElapsed)}мс, vfx=${landingVfxCalls}, parent=${parentUpdates})`
        );
      } finally {
        globalThis.dnd5e = prevDndGlobal;
        canvas.app.ticker = prevFallTicker;
      }

      // 5f-air-jump. Jump animation when gaining elevation into unsupported mid-air:
      //              - vertical climb in place (`0 -> 10 ft` into empty air) starts `_ssAirJump` with crouch, stretch, and apex hang;
      //              - horizontal step climbing into empty air (`(100,100,0) -> (200,100,10)` in `walk` mode) automatically enables `isJumpAnimationSegment`;
      //              - climbing onto solid support (`Animated Armor` / tile at `10 ft`) or normal flight (`fly`) DOES NOT trigger air jump;
      //              - at the apex (`AIR_JUMP_APEX_T`) and at the end (`u = 1`), the handoff into `computeFallingLoopFrame(1, 0)` is completely seamless!
      const ajCrouch = JA.computeAirJumpFrame(0.08, { fromElevation: 0, toElevation: 15, gridSize: 100, tokenSize: 100 });
      const ajStretch = JA.computeAirJumpFrame(0.30, { fromElevation: 0, toElevation: 15, gridSize: 100, tokenSize: 100 });
      const ajApexNoFall = JA.computeAirJumpFrame(JA.AIR_JUMP_APEX_T, { fromElevation: 0, toElevation: 15, gridSize: 100, tokenSize: 100, endInFalling: false });
      const ajApexFall = JA.computeAirJumpFrame(JA.AIR_JUMP_APEX_T, { fromElevation: 0, toElevation: 15, gridSize: 100, tokenSize: 100, endInFalling: true });
      const ajEndFall = JA.computeAirJumpFrame(1.0, { fromElevation: 0, toElevation: 15, gridSize: 100, tokenSize: 100, endInFalling: true });
      const fallLoopStart = JA.computeFallingLoopFrame(1, 0, { gridSize: 100, tokenSize: 100, elevation: 15 });
      const ajMathOk = ajCrouch.scaleX > 1.10 && ajCrouch.scaleY < 0.88 && ajCrouch.offsetY > 2 &&
        ajStretch.scaleX < 0.94 && ajStretch.scaleY > 1.12 && ajStretch.offsetY < -15 &&
        ajApexFall.visualElevation === 15 && ajApexFall.offsetY < -35 &&
        Math.abs(ajApexNoFall.offsetY - ajApexFall.offsetY) < 1e-6 &&
        Math.abs(ajEndFall.offsetY - fallLoopStart.offsetY) < 1e-4 &&
        Math.abs(ajEndFall.scaleX - fallLoopStart.scaleX) < 1e-4 &&
        Math.abs(ajEndFall.scaleY - fallLoopStart.scaleY) < 1e-4;

      const ajFns = [];
      canvas.app.ticker = {
        add(fn) { if (!ajFns.includes(fn)) ajFns.push(fn); },
        remove(fn) { const idx = ajFns.indexOf(fn); if (idx >= 0) ajFns.splice(idx, 1); }
      };
      try {
        canvas.tiles = { placeables: [bridgeTile] }; // opaque plank at y=150, elevation=20
        canvas.tokens.placeables = [mountTok]; // 2x2 token at 400..600 x 100..300, top cap elevation=10
        JA.invalidateSupportingSurfaces();

        const jumper = new FakeTokenClass();
        jumper.document.id = 'air-jumper';
        jumper.document.x = 100;
        jumper.document.y = 10; // transparent air (supported only at 0 ft)
        jumper.document.elevation = 0;
        jumper.document.movementAction = 'walk';
        jumper.document._source = { x: 100, y: 10, width: 1, height: 1, elevation: 0, movementAction: 'walk' };
        jumper.actor = { statuses: new Set(), system: { attributes: { movement: { speeds: { walk: 30, fly: 0 } } } } };
        JA.syncTokenFlyHover(jumper);

        // 1) Vertical climb 0 -> 10 ft into empty air -> starts `_ssAirJump`
        jumper.document.elevation = 10;
        jumper.document._source.elevation = 10;
        JA.syncTokenFlyHover(jumper, { elevation: 10 });
        const startedAirJumpInAir = Boolean(jumper._ssAirJump && jumper._ssAirJump.toElevation === 10);
        JA.clearJumpStateForToken(jumper, { destroyShadow: true });

        // 2) Climb 0 -> 10 ft directly onto the 2x2 mount (x=450, y=150 -> supported at 10 ft!) -> NOT airborne, `_ssAirJump` DOES NOT start
        jumper.document.x = 450;
        jumper.document.y = 150;
        jumper.document.elevation = 0;
        jumper.document._source = { x: 450, y: 150, width: 1, height: 1, elevation: 0, movementAction: 'walk' };
        JA.invalidateSupportingSurfaces();
        JA.syncTokenFlyHover(jumper);
        jumper.document.elevation = 10;
        jumper.document._source.elevation = 10;
        JA.syncTokenFlyHover(jumper, { elevation: 10 });
        const noAirJumpOnSolidMount = !jumper._ssAirJump;
        JA.clearJumpStateForToken(jumper, { destroyShadow: true });

        // 3) Horizontal move with elevation gain: into air -> jump (`true`), onto platform -> walk (`false`), with fly speed -> fly (`false`)
        jumper.document.x = 100;
        jumper.document.y = 10;
        jumper.document.elevation = 10;
        jumper.document._source = { x: 100, y: 10, width: 1, height: 1, elevation: 10, movementAction: 'walk' };
        const horizAirJumpSeg = JA.isJumpAnimationSegment(
          jumper,
          { x: 100, y: 10, elevation: 0 },
          { x: 200, y: 10, elevation: 10 },
          { action: 'walk' }
        );
        const horizOntoMountJumpSeg = JA.isJumpAnimationSegment(
          jumper,
          { x: 300, y: 150, elevation: 0 },
          { x: 450, y: 150, elevation: 10 },
          { action: 'walk' }
        );
        jumper.actor.system.attributes.movement.speeds.fly = 30;
        const horizFlyNotJumpSeg = !JA.isJumpAnimationSegment(
          jumper,
          { x: 100, y: 10, elevation: 0 },
          { x: 200, y: 10, elevation: 10 },
          { action: 'walk' }
        );

        // 4) If the token is ALREADY in `Falling` (on the ground `0 -> 10 ft` or in mid-air `10 -> 15 ft`),
        //    raising elevation NEVER plays `_ssAirJump` or `isJumpAnimationSegment` — it stays in continuous `Falling`!
        jumper.actor.system.attributes.movement.speeds.fly = 0;
        jumper.actor.statuses.add('falling');
        jumper.document.x = 100;
        jumper.document.y = 10;
        jumper.document.elevation = 0;
        jumper.document._source = { x: 100, y: 10, width: 1, height: 1, elevation: 0, movementAction: 'walk' };
        JA.syncTokenFlyHover(jumper);
        jumper.document.elevation = 10;
        jumper.document._source.elevation = 10;
        JA.syncTokenFlyHover(jumper, { elevation: 10 });
        const noAirJumpWhenAlreadyFallingFromGround = !jumper._ssAirJump && Boolean(jumper._ssJumpState);
        jumper.document.elevation = 15;
        jumper.document._source.elevation = 15;
        JA.syncTokenFlyHover(jumper, { elevation: 15 });
        const noAirJumpWhenAlreadyFallingInAir = !jumper._ssAirJump &&
          !JA.isJumpAnimationSegment(
            jumper,
            { x: 100, y: 10, elevation: 0 },
            { x: 200, y: 10, elevation: 10 },
            { action: 'walk' }
          ) &&
          JA.isFallAnimationSegment(
            jumper,
            { x: 100, y: 10, elevation: 0 },
            { x: 200, y: 10, elevation: 10 },
            { action: 'walk' }
          );
        JA.clearJumpStateForToken(jumper, { destroyShadow: true });

        check(
          ajMathOk && startedAirJumpInAir && noAirJumpOnSolidMount && horizAirJumpSeg && !horizOntoMountJumpSeg &&
          horizFlyNotJumpSeg && noAirJumpWhenAlreadyFallingFromGround && noAirJumpWhenAlreadyFallingInAir,
          `air-jump-on-elev-up: прыжок при повышении высоты в воздух (crouch=${ajCrouch.scaleX.toFixed(2)}×${ajCrouch.scaleY.toFixed(2)}, stretch=${ajStretch.scaleY.toFixed(2)}, vertAir=${startedAirJumpInAir}, onMount=${!noAirJumpOnSolidMount}, horizAir=${horizAirJumpSeg}, noJumpIfFalling=${noAirJumpWhenAlreadyFallingFromGround && noAirJumpWhenAlreadyFallingInAir})`
        );
      } finally {
        canvas.tiles = prevTiles;
        canvas.tokens.placeables = prevFloorPlaceables;
        canvas.app.ticker = prevFallTicker;
        JA.invalidateSupportingSurfaces();
      }

      // 5f-levels. Multi-level Foundry VTT v14 scenes (`Scene#levels`, negative Dungeon `-20..0`, upper floors `20..40`, `40..50`,
      //            overhead canopy occlusion tiles, `changeLevel` stairs/ladders, dynamic `shadow.elevation`, and level-relative perspective):
      const prevCanvasLevel = canvas.level;
      const prevSceneRef = canvas.scene;
      const lvlFns = [];
      canvas.app.ticker = {
        add(fn) { if (!lvlFns.includes(fn)) lvlFns.push(fn); },
        remove(fn) { const idx = lvlFns.indexOf(fn); if (idx >= 0) lvlFns.splice(idx, 1); }
      };
      try {
        const lvlDungeon = { id: 'dungeon', elevation: { bottom: -20, top: 0, base: -20 } };
        const lvlFirst = { id: 'first', elevation: { bottom: 0, top: 20, base: 0 } };
        const lvlSecond = { id: 'second', elevation: { bottom: 20, top: 40, base: 20 } };
        const lvlThird = { id: 'third', elevation: { bottom: 40, top: 50, base: 40 } };
        const lvlMap = new Map([
          ['dungeon', lvlDungeon],
          ['first', lvlFirst],
          ['second', lvlSecond],
          ['third', lvlThird]
        ]);
        lvlMap.contents = [lvlDungeon, lvlFirst, lvlSecond, lvlThird];
        const mockMultiScene = {
          id: 'multi-keep',
          grid: { distance: 5, size: 100 },
          levels: lvlMap,
          getSurfaces({ type } = {}) {
            return type === 'move' ? [{ elevation: 0 }, { elevation: 20 }, { elevation: 40 }] : [];
          }
        };
        const mockOrigFindSurface = function ({ position } = {}) {
          const pos = position ?? this._source ?? this;
          const px = Number(pos.x) || 0;
          const elev = Number(pos.elevation) || 0;
          const lvl = pos.level;
          // At x >= 500 upper floors have a courtyard/balcony opening; `first` forgot to list `'third'` in `region.levels`
          if (lvl === 'third' && px < 500 && elev >= 40) return { elevation: 40, level: lvlThird, region: { id: 'reg-3' } };
          if (lvl === 'second' && px < 500 && elev >= 20) return { elevation: 20, level: lvlSecond, region: { id: 'reg-2' } };
          if ((lvl === 'first' || lvl === 'second') && elev >= 0) return { elevation: 0, level: lvlFirst, region: { id: 'reg-1' } };
          if (lvl === 'dungeon') {
            // Ceiling at 0 (`top`), floor at -20 (`bottom`)
            if (elev >= 0) return { elevation: 0, level: lvlDungeon, region: null };
            if (elev >= -20) return { elevation: -20, level: lvlDungeon, region: { id: 'reg-0' } };
          }
          return null;
        };

        const canopyFadeTile = {
          destroyed: false,
          document: {
            id: 'tree-canopy-40',
            x: 0,
            y: 0,
            width: 400,
            height: 400,
            elevation: 40,
            alpha: 1,
            hidden: false,
            occlusion: { mode: 1, modes: new Set([1]) },
            levels: new Set(['first', 'second', 'third']),
            includedInLevel(l) { return this.levels.has(l); }
          },
          mesh: {
            destroyed: false,
            _texture: { valid: true },
            canvasBounds: { x: 0, y: 0, width: 400, height: 400 },
            containsCanvasPoint() { return true; }
          }
        };
        const propBridgeTile = {
          destroyed: false,
          document: {
            id: 'plank-15',
            x: 0,
            y: 0,
            width: 200,
            height: 200,
            elevation: 15,
            alpha: 1,
            hidden: false,
            occlusion: { mode: 0, modes: new Set() },
            levels: new Set(['first']),
            includedInLevel(l) { return this.levels.has(l); }
          },
          mesh: {
            destroyed: false,
            _texture: { valid: true },
            canvasBounds: { x: 0, y: 0, width: 200, height: 200 },
            containsCanvasPoint(pt) { return pt.x >= 0 && pt.x <= 200 && pt.y >= 0 && pt.y <= 200; }
          }
        };

        canvas.scene = mockMultiScene;
        canvas.tiles = { placeables: [canopyFadeTile, propBridgeTile] };
        canvas.tokens.placeables = [];
        canvas.tokens.controlled = [];
        JA.invalidateSupportingSurfaces();

        const makeLvlTok = (id, x, y, elev, levelId, flyFt = 0) => {
          const t = new FakeTokenClass();
          t.document.id = id;
          t.document.parent = mockMultiScene;
          t.document.x = x;
          t.document.y = y;
          t.document.elevation = elev;
          t.document.level = levelId;
          t.document.movementAction = 'walk';
          t.document.regions = new Set();
          t.document._source = { x, y, width: 1, height: 1, elevation: elev, level: levelId, movementAction: 'walk' };
          t.document._findSupportingSurface = mockOrigFindSurface;
          t.actor = { statuses: new Set(), system: { attributes: { movement: { speeds: { walk: 30, fly: flyFt }, units: 'ft' } } } };
          return t;
        };

        // 1) Overhead `FADE` tree canopy at 40 ft is NOT a floor, while normal `occlusion.mode = 0` plank tile at 15 ft IS a floor
        const courtyardTok = makeLvlTok('keep-yard', 250, 250, 40, 'first', 0);
        const surfUnderCanopy = JA.resolveSupportingSurface(courtyardTok, { x: 250, y: 250, elevation: 40, level: 'first' }, mockOrigFindSurface);
        const surfOnPlank = JA.resolveSupportingSurface(courtyardTok, { x: 100, y: 100, elevation: 15, level: 'first' }, mockOrigFindSurface);
        // Stepping off Third Floor roof (`x = 600`) falls back across lower levels to First Floor (`0 ft`, NOT `null` and NOT dungeon `-20`)
        const surfBalconyDrop = JA.resolveSupportingSurface(courtyardTok, { x: 600, y: 250, elevation: 40, level: 'third' }, mockOrigFindSurface);
        const canopyAndFallbackOk = surfUnderCanopy?.sourceType === 'scene' && surfUnderCanopy?.elevation === 0 &&
          surfOnPlank?.sourceType === 'tile' && surfOnPlank?.elevation === 15 && surfOnPlank?.level?.id === 'first' &&
          surfBalconyDrop?.elevation === 0 && surfBalconyDrop?.level?.id === 'first';

        // 2) Negative level (`Dungeon`, base = `-20`): flyer grounded at `-20`, flies at `-10`, non-flyer `-20 -> -10` air-jumps with `shadow.elevation === -20`
        canvas.level = lvlDungeon;
        JA.invalidateSupportingSurfaces();
        const dungeonBat = makeLvlTok('dung-bat', 100, 100, -20, 'dungeon', 30);
        const batGroundedAtMinus20 = JA.isTokenInFlyMode(dungeonBat) === false;
        const batFliesToMinus10 = JA.isFlyAnimationSegment(
          dungeonBat,
          { x: 100, y: 100, elevation: -20, level: 'dungeon' },
          { x: 200, y: 100, elevation: -10, level: 'dungeon' },
          { action: 'walk' }
        );
        dungeonBat.document.elevation = -10;
        dungeonBat.document._source.elevation = -10;
        JA.syncTokenFlyHover(dungeonBat, { elevation: -10 });
        const batHoveringAtMinus10 = JA.isTokenInFlyMode(dungeonBat) === true &&
          dungeonBat._ssJumpShadow?.elevation === -20;
        JA.clearJumpStateForToken(dungeonBat, { destroyShadow: true });

        const dungeonWalker = makeLvlTok('dung-walk', 100, 100, -20, 'dungeon', 0);
        JA.syncTokenFlyHover(dungeonWalker);
        dungeonWalker.document.elevation = -10;
        dungeonWalker.document._source.elevation = -10;
        JA.syncTokenFlyHover(dungeonWalker, { elevation: -10 });
        const dungeonAirJumpOk = Boolean(dungeonWalker._ssAirJump && dungeonWalker._ssAirJump.toElevation === -10) &&
          dungeonWalker._ssJumpShadow?.elevation === -20;
        JA.clearJumpStateForToken(dungeonWalker, { destroyShadow: true });

        // 3) Upper levels (`Third Floor 40`, `Second Floor 20`): observer defaults to `40`, grounded token doesn't fade on zoom-in,
        //    flyer at `70` casts shadow on `40`, and `changeLevel` stairs / `climb` / level changes don't trigger false air-jumps
        canvas.level = lvlThird;
        canvas.tokens.controlled = [];
        JA.invalidateSupportingSurfaces();
        JA.syncElevationPerspective({ immediate: true });
        const obsDefaultThird = JA.getTargetObserverElevation() === 40;

        const roofGuard = makeLvlTok('roof-guard', 100, 100, 40, 'third', 0);
        canvas.tokens.placeables = [roofGuard];
        JA.syncTokenFlyHover(roofGuard);
        const perspGroundedZoomIn = JA.computeElevationPerspective(40, 40, {
          gridSize: 100,
          gridDistance: 5,
          tokenSize: 100,
          baseElevation: 40,
          surfaceElevation: 40,
          isGroundedOnSurface: true,
          cameraScale: 2.5
        });
        const roofGroundedNeutral = perspGroundedZoomIn.worldScale === 1 &&
          perspGroundedZoomIn.cameraZoom === 1 &&
          perspGroundedZoomIn.cameraOcclusionAlpha === 1 &&
          !roofGuard._ssJumpShadow?.visible;

        // Ground-level token (`0 ft`) viewed from an upper level (`40 ft`) must NOT shrink below `1.0x`
        // because shrink is anchored to the lowest scene level (`-20 ft`), while `-30 ft` (below min level) DOES shrink.
        const perspGroundFromThird = JA.computeElevationPerspective(0, 40, {
          gridSize: 100, gridDistance: 5, tokenSize: 100, baseElevation: 40, surfaceElevation: 0, isGroundedOnSurface: true
        });
        const perspBelowMinLevel = JA.computeElevationPerspective(-30, 40, {
          gridSize: 100, gridDistance: 5, tokenSize: 100, baseElevation: 40, surfaceElevation: -30, isGroundedOnSurface: true
        });
        const shrinkAnchoredToMinLevel = perspGroundFromThird.worldScale === 1 && perspBelowMinLevel.worldScale < 0.96;

        const roofDragon = makeLvlTok('roof-dragon', 200, 100, 70, 'third', 60);
        JA.syncTokenFlyHover(roofDragon);
        const dragonShadowOnRoof40 = roofDragon._ssJumpShadow?.elevation === 40;
        JA.clearJumpStateForToken(roofDragon, { destroyShadow: true });

        canvas.level = lvlSecond;
        JA.invalidateSupportingSurfaces();
        const stairWalker = makeLvlTok('stair-walker', 600, 250, 20, 'second', 0);
        // Simulate standing over a stairwell opening (`x = 600`, where `surfElev === 0`) inside a `changeLevel` region
        stairWalker.document.regions.add({ behaviors: [{ type: 'changeLevel', disabled: false }] });
        JA.syncTokenFlyHover(stairWalker);
        stairWalker.document.elevation = 30;
        stairWalker.document._source.elevation = 30;
        JA.syncTokenFlyHover(stairWalker, { elevation: 30 });
        const noAirJumpInChangeLevel = !stairWalker._ssAirJump &&
          !JA.isJumpAnimationSegment(
            stairWalker,
            { x: 600, y: 250, elevation: 20, level: 'second' },
            { x: 600, y: 350, elevation: 30, level: 'second' },
            { action: 'walk' }
          );
        stairWalker.document.regions.clear();
        const noAirJumpOnCrossLevel = !JA.isJumpAnimationSegment(
          stairWalker,
          { x: 100, y: 100, elevation: 20, level: 'second' },
          { x: 200, y: 100, elevation: 40, level: 'third' },
          { action: 'walk' }
        ) && !JA.isJumpAnimationSegment(
          stairWalker,
          { x: 600, y: 250, elevation: 20, level: 'second' },
          { x: 600, y: 350, elevation: 30, level: 'second' },
          { action: 'climb' }
        );
        JA.clearJumpStateForToken(stairWalker, { destroyShadow: true });
        JA.clearJumpStateForToken(roofGuard, { destroyShadow: true });

        check(
          canopyAndFallbackOk && batGroundedAtMinus20 && batFliesToMinus10 && batHoveringAtMinus10 &&
          dungeonAirJumpOk && obsDefaultThird && roofGroundedNeutral && shrinkAnchoredToMinLevel && dragonShadowOnRoof40 &&
          noAirJumpInChangeLevel && noAirJumpOnCrossLevel,
          `multi-level-v14: крыши/кроны отсечены (canopy=${surfUnderCanopy?.elevation}, plank=${surfOnPlank?.elevation}, drop=${surfBalconyDrop?.elevation}), подземелье -20..-10 (fly=${batHoveringAtMinus10}, jump=${dungeonAirJumpOk}), 3-й этаж +40 (obs=${obsDefaultThird ? 40 : -1}, occAlpha=${perspGroundedZoomIn.cameraOcclusionAlpha}, shadowElev=${dragonShadowOnRoof40 ? 40 : -1}) и защита лестниц changeLevel=${noAirJumpInChangeLevel}`
        );
      } finally {
        canvas.level = prevCanvasLevel;
        canvas.scene = prevSceneRef;
        canvas.tiles = prevTiles;
        canvas.tokens.placeables = prevFloorPlaceables;
        canvas.tokens.controlled = [];
        canvas.app.ticker = prevFallTicker;
        JA.invalidateSupportingSurfaces();
        JA.syncElevationPerspective({ immediate: true });
      }

      // 5g. Interop between flight/jump animation (`jump-animation.mjs`) and dynamic item display (`dynamic-items/manager.mjs`):
      //     item follows flight lift (`offsetY`), bank tilt (`tiltAngle`), and perspective scale (`scaleX/scaleY`),
      //     light source during stationary Idle Hover keeps a steady world position (0 ClockwiseSweepPolygon recomputations),
      //     and stationary hovering does not spam spurious trails.
      await import(`${root}/scripts/core/socket-manager.mjs`);
      const { tokenItemDisplay } = await import(`${root}/plus/scripts/animations/dynamic-items/manager.mjs`);
      const { ItemDisplay } = await import(`${root}/plus/scripts/animations/dynamic-items/item-display.mjs`);
      const flyItemTok = {
        id: 'fly-item-tok',
        x: 100,
        y: 200,
        w: 100,
        h: 100,
        visible: true,
        document: { id: 'fly-item-tok', x: 100, y: 200, width: 1, height: 1, elevation: 10, rotation: 0, lockRotation: false, movementAction: 'fly' },
        get center() { return { x: this.x + 50, y: this.y + 50 }; },
        mesh: {
          destroyed: false,
          position: { x: 150, y: 250, set(nx, ny) { this.x = nx; this.y = ny; } },
          scale: { x: 1, y: 1, set(sx, sy) { this.x = sx; this.y = sy; } },
          angle: 0
        }
      };
      const itemCfg = {
        enabled: true,
        anchorSide: 'center',
        offsetX: 0.4,
        offsetY: 0,
        scale: 1,
        rotation: -15,
        flipX: false,
        flipY: false,
        autoMirror: true,
        rotateWithToken: true,
        autoSize: true,
        trailEnabled: true,
        trailType: 'afterimage',
        trailSpeedThreshold: 10
      };
      const disp = new ItemDisplay(null, { src: 'sword.webp', naturalWidth: 64, naturalHeight: 64 }, itemCfg, 'item-1');
      disp._appearProgress = 1;
      disp._sprite = {
        destroyed: false,
        visible: true,
        alpha: 1,
        tint: 0xffffff,
        texture: { valid: true, width: 64, height: 64, baseTexture: { valid: true, width: 64, height: 64 } },
        position: { x: 0, y: 0, set(nx, ny) { this.x = nx; this.y = ny; } },
        scale: { x: 1, y: 1, set(sx, sy) { this.x = sx; this.y = sy; } },
        rotation: 0,
        zIndex: 1
      };
      const wpGround = tokenItemDisplay._getCurrentWorldPosition(flyItemTok, disp);
      // Apply flight frame to token: upward lift (offsetY = -36), scale 1.15, bank tilt +8°
      flyItemTok._ssActiveMoveAnim = true;
      flyItemTok._ssJumpState = {
        u: 0.5,
        flightProgress: 0.5,
        arcFactor: 0.5,
        paceOffsetX: 12,
        paceOffsetY: 0,
        offsetX: 12,
        offsetY: -36,
        scaleX: 1.15,
        scaleY: 1.15,
        tiltAngle: 8,
        shadowScale: 0.72,
        shadowAlpha: 0.28,
        baseScaleX: 1,
        baseScaleY: 1
      };
      JA.applyJumpStateToToken(flyItemTok);
      const wpAir = tokenItemDisplay._getCurrentWorldPosition(flyItemTok, disp);
      tokenItemDisplay.renderer.updateDisplayPosition(flyItemTok, disp, wpAir);
      const airScaleX = disp._sprite.scale.x;
      const airRotDeg = disp._sprite.rotation * 180 / Math.PI;
      // During stationary Idle Hover (`_ssActiveMoveAnim = false`), light world position `_getLightWorldPosition`
      // ignores sinusoidal `offsetY/scaleX/tiltAngle` bobbing, and trail spawning (`_updateTrailSpawn`) is suppressed:
      flyItemTok._ssActiveMoveAnim = false;
      flyItemTok._ssJumpState = {
        ...JA.computeIdleHoverFrame(1.0, 0.5, { gridSize: 100, tokenSize: 100 }),
        baseScaleX: 1,
        baseScaleY: 1
      };
      const lightPosPhase1 = tokenItemDisplay._getLightWorldPosition(flyItemTok, disp);
      flyItemTok._ssJumpState = {
        ...JA.computeIdleHoverFrame(1.0, 2.1, { gridSize: 100, tokenSize: 100 }),
        baseScaleX: 1,
        baseScaleY: 1
      };
      const lightPosPhase2 = tokenItemDisplay._getLightWorldPosition(flyItemTok, disp);
      let trailSpawnedOnHover = 0;
      const origSpawn = tokenItemDisplay.trail.spawn;
      tokenItemDisplay.trail.spawn = () => { trailSpawnedOnHover++; };
      tokenItemDisplay._updateTrailSpawn(disp, flyItemTok, tokenItemDisplay._getCurrentWorldPosition(flyItemTok, disp), 0.016);
      tokenItemDisplay._updateTrailSpawn(disp, flyItemTok, { x: wpAir.x + 80, y: wpAir.y - 40 }, 0.016);
      tokenItemDisplay.trail.spawn = origSpawn;
      check(
        wpGround.x === 190 && wpGround.y === 250 &&
        wpAir.y < 250 - 25 && wpAir.x > 190 &&
        Math.abs(airScaleX - (50 / 64) * 1.15 * (flyItemTok._ssPerspScale || 1)) < 1e-4 &&
        Math.abs(airRotDeg - (-15 + 8)) < 1e-4 &&
        lightPosPhase1.x === lightPosPhase2.x && lightPosPhase1.y === lightPosPhase2.y &&
        trailSpawnedOnHover === 0,
        `fly-dynamic-item: предмет следует за высотой полёта (y=${Math.round(wpAir.y)} vs 250), масштабом (scaleX=${airScaleX.toFixed(3)}) и креном (rot=${airRotDeg.toFixed(1)}°), а в парении свет стационарен и шлейф не спамится`
      );

      // 5h. Flexible Token Movement Settings (`walk`, `crawl`, `swim`, `climb`, `burrow`, `jump`, `fly`, `fall`, `vertical`, `verticalBlur`, `verticalCameraZoom`)
      const tmKeys = ['walk', 'crawl', 'swim', 'climb', 'burrow', 'jump', 'fly', 'fall', 'vertical', 'verticalBlur', 'verticalCameraZoom'];
      const setTm = (k, v) => settingsStore.set(`tokenMovement.${k}`, v);
      for (const k of tmKeys) setTm(k, true);
      const prevStageScale = { x: canvas.stage.scale.x, y: canvas.stage.scale.y };
      const prevStagePan = canvas.pan;
      const prevBg = canvas.primary.background;
      const prevTokensPlaceables = canvas.tokens.placeables;
      const prevTokensControlled = canvas.tokens.controlled;
      const prevPixiBlur = globalThis.PIXI.BlurFilter;
      globalThis.PIXI.BlurFilter = class FakeBlurFilter {
        constructor() { this.blur = 0; this.quality = 2; this.resolution = 1; this.enabled = true; }
        destroy() {}
      };
      try {
        const gTok = {
          id: 'cfg-ground',
          x: 100,
          y: 100,
          w: 100,
          h: 100,
          visible: true,
          document: { id: 'cfg-ground', x: 100, y: 100, width: 1, height: 1, elevation: 0, movementAction: 'walk' },
          get center() { return { x: this.x + 50, y: this.y + 50 }; },
          mesh: {
            destroyed: false,
            position: { x: 150, y: 150, set(nx, ny) { this.x = nx; this.y = ny; } },
            scale: { x: 1, y: 1, set(sx, sy) { this.x = sx; this.y = sy; } },
            angle: 0,
            filters: []
          }
        };
        const highWalkTok = {
          id: 'cfg-high-walk',
          x: 400,
          y: 100,
          w: 100,
          h: 100,
          visible: true,
          document: { id: 'cfg-high-walk', x: 400, y: 100, width: 1, height: 1, elevation: 30, movementAction: 'walk' },
          get center() { return { x: this.x + 50, y: this.y + 50 }; },
          mesh: {
            destroyed: false,
            position: { x: 450, y: 150, set(nx, ny) { this.x = nx; this.y = ny; } },
            scale: { x: 1, y: 1, set(sx, sy) { this.x = sx; this.y = sy; } },
            angle: 0,
            filters: []
          }
        };
        const fTok = {
          id: 'cfg-fly',
          x: 200,
          y: 200,
          w: 100,
          h: 100,
          visible: true,
          controlled: true,
          actor: { system: { attributes: { movement: { fly: 30 } } } },
          document: { id: 'cfg-fly', x: 200, y: 200, width: 1, height: 1, elevation: 60, movementAction: 'fly' },
          get center() { return { x: this.x + 50, y: this.y + 50 }; },
          mesh: {
            destroyed: false,
            position: { x: 250, y: 250, set(nx, ny) { this.x = nx; this.y = ny; } },
            scale: { x: 1, y: 1, set(sx, sy) { this.x = sx; this.y = sy; } },
            angle: 0,
            filters: []
          }
        };
        const fallTok = {
          id: 'cfg-fall',
          x: 300,
          y: 300,
          w: 100,
          h: 100,
          visible: true,
          actor: { statuses: new Set(['falling']) },
          document: { id: 'cfg-fall', x: 300, y: 300, width: 1, height: 1, elevation: 30, movementAction: 'walk' },
          get center() { return { x: this.x + 50, y: this.y + 50 }; },
          mesh: {
            destroyed: false,
            position: { x: 350, y: 350, set(nx, ny) { this.x = nx; this.y = ny; } },
            scale: { x: 1, y: 1, set(sx, sy) { this.x = sx; this.y = sy; } },
            angle: 0,
            filters: []
          }
        };

        // 1) walk=false disables grounded walk without blocking jump
        setTm('walk', false);
        const walkOffOk = !JA.isWalkAnimationSegment(gTok, { x: 100, y: 100 }, { x: 200, y: 100 }, { action: 'walk' }) &&
          !JA.attachJumpAnimationToContext(gTok, { x: 100, y: 100 }, { x: 200, y: 100 }, { to: {} }, { action: 'walk' }) &&
          JA.isJumpAnimationSegment(gTok, { x: 100, y: 100 }, { x: 200, y: 100 }, { action: 'jump' });
        setTm('walk', true);

        // 2) jump=false disables jump & air-jump and does NOT convert a jump action into a grounded walk
        setTm('jump', false);
        gTok._ssLastElevation = 0;
        const fakeTicker = { add: () => {}, remove: () => {} };
        const savedTick = canvas.app.ticker;
        canvas.app.ticker = fakeTicker;
        gTok.document.elevation = 20;
        const airJumpBlocked = !JA.syncTokenFlyHover(gTok, { elevation: 20 }, { animate: true });
        gTok.document.elevation = 0;
        canvas.app.ticker = savedTick;
        const jumpOffOk = !JA.isJumpAnimationSegment(gTok, { x: 100, y: 100 }, { x: 200, y: 100 }, { action: 'jump' }) &&
          !JA.isWalkAnimationSegment(gTok, { x: 100, y: 100 }, { x: 200, y: 100 }, { action: 'jump' }) &&
          airJumpBlocked && !gTok._ssAirJump;
        setTm('jump', true);

        // 3) fly=false disables fly/hover visuals AND does NOT trigger false air-jump or walk on an airborne flying token
        setTm('fly', false);
        const flyOffOk = !JA.isTokenInFlyMode(fTok) &&
          !JA.isFlyAnimationSegment(fTok, { x: 200, y: 200, elevation: 60 }, { x: 300, y: 200, elevation: 60 }, { action: 'fly' }) &&
          !JA.isJumpAnimationSegment(fTok, { x: 200, y: 200, elevation: 0 }, { x: 300, y: 200, elevation: 20 }, { action: 'fly' }) &&
          !JA.isWalkAnimationSegment(fTok, { x: 200, y: 200, elevation: 60 }, { x: 300, y: 200, elevation: 60 }, { action: 'fly' });
        setTm('fly', true);

        // 4) fall=false disables falling segment & falling loop
        setTm('fall', false);
        const fallOffOk = !JA.isFallAnimationSegment(fallTok, { x: 300, y: 300, elevation: 30 }, { x: 400, y: 300, elevation: 0 }, { fall: true }) &&
          !JA.syncTokenFlyHover(fallTok, { elevation: 20 }, {});
        setTm('fall', true);

        // 4b) crawl=false disables crawling without falling back to bouncy walking
        setTm('crawl', false);
        const crawlOffOk = !JA.isCrawlAnimationSegment(gTok, { x: 100, y: 100, elevation: 0 }, { x: 200, y: 100, elevation: 0 }, { action: 'crawl' }) &&
          !JA.isWalkAnimationSegment(gTok, { x: 100, y: 100, elevation: 0 }, { x: 200, y: 100, elevation: 0 }, { action: 'crawl' });
        setTm('crawl', true);

        // 4c) swim=false disables swimming & idle swim without falling back to walking or crawling
        const prevActG = gTok.document.movementAction;
        gTok.document.movementAction = 'swim';
        setTm('swim', false);
        const swimOffOk = !JA.isTokenInSwimMode(gTok) &&
          !JA.isSwimAnimationSegment(gTok, { x: 100, y: 100, elevation: 0 }, { x: 200, y: 100, elevation: 0 }, { action: 'swim' }) &&
          !JA.isWalkAnimationSegment(gTok, { x: 100, y: 100, elevation: 0 }, { x: 200, y: 100, elevation: 0 }, { action: 'swim' }) &&
          !JA.isCrawlAnimationSegment(gTok, { x: 100, y: 100, elevation: 0 }, { x: 200, y: 100, elevation: 0 }, { action: 'swim' });
        setTm('swim', true);
        gTok.document.movementAction = prevActG;

        // 4d) climb=false and burrow=false disable their respective segments without falling back to walking
        setTm('climb', false);
        const climbOffOk = !JA.isClimbAnimationSegment(gTok, { x: 100, y: 100, elevation: 0 }, { x: 100, y: 200, elevation: 0 }, { action: 'climb' }) &&
          !JA.isWalkAnimationSegment(gTok, { x: 100, y: 100, elevation: 0 }, { x: 100, y: 200, elevation: 0 }, { action: 'climb' });
        setTm('climb', true);

        setTm('burrow', false);
        const burrowOffOk = !JA.isBurrowAnimationSegment(gTok, { x: 100, y: 100, elevation: 0 }, { x: 200, y: 100, elevation: 0 }, { action: 'burrow' }) &&
          !JA.isWalkAnimationSegment(gTok, { x: 100, y: 100, elevation: 0 }, { x: 200, y: 100, elevation: 0 }, { action: 'burrow' });
        setTm('burrow', true);

        // 5) Vertical display toggles: vertical, verticalBlur, verticalCameraZoom
        const bgMock = { destroyed: false, visible: true, elevation: 0, filters: [], _ssDofBlurPx: 0 };
        canvas.primary.background = bgMock;
        canvas.stage.scale.x = 1;
        canvas.stage.scale.y = 1;
        canvas.pan = ({ scale }) => {
          if (Number.isFinite(scale)) {
            canvas.stage.scale.x = scale;
            canvas.stage.scale.y = scale;
          }
        };
        canvas.tokens.placeables = [gTok, highWalkTok, fTok];
        canvas.tokens.controlled = [fTok];

        JA.refreshTokenMovementSettings();
        const zoomOnDefault = canvas.stage.scale.x < 0.95;
        const blurOnDefault = (bgMock._ssDofBlurPx || 0) > 0.1 && Boolean(bgMock._ssDofBlurFilter);
        const perspOnDefault = Boolean(highWalkTok._ssPerspState) && (highWalkTok._ssPerspScale || 1) > 1.05;
        const gBlurOnDefault = (gTok.mesh._ssDofBlurPx || 0) > 0.1;

        // Disable only verticalBlur -> blur clears to 0 (filter removed from obj.filters), camera zoom stays zoomed out, elevated perspective stays active
        setTm('verticalBlur', false);
        JA.refreshTokenMovementSettings();
        const blurClearedOnly = (bgMock._ssDofBlurPx || 0) === 0 && (gTok.mesh._ssDofBlurPx || 0) === 0 &&
          (!bgMock.filters || bgMock.filters.length === 0) && (bgMock._ssDofBlurFilter?.blur || 0) === 0 &&
          (!gTok.mesh.filters || gTok.mesh.filters.length === 0) &&
          canvas.stage.scale.x < 0.95 && Boolean(highWalkTok._ssPerspState);

        // Disable verticalCameraZoom -> stage scale restores back to 1.0 immediately, elevated perspective stays active
        setTm('verticalCameraZoom', false);
        JA.refreshTokenMovementSettings();
        const zoomClearedOnly = Math.abs(canvas.stage.scale.x - 1) < 1e-4 && Boolean(highWalkTok._ssPerspState);

        // Re-enable blur+zoom, then disable master vertical -> clears perspective, blur, AND camera zoom
        setTm('verticalBlur', true);
        setTm('verticalCameraZoom', true);
        JA.refreshTokenMovementSettings();
        const reEnabledOk = canvas.stage.scale.x < 0.95 && (gTok.mesh._ssDofBlurPx || 0) > 0.1 && Boolean(highWalkTok._ssPerspState);

        setTm('vertical', false);
        JA.refreshTokenMovementSettings();
        const masterVertOffOk = Math.abs(canvas.stage.scale.x - 1) < 1e-4 &&
          (bgMock._ssDofBlurPx || 0) === 0 && (gTok.mesh._ssDofBlurPx || 0) === 0 &&
          !highWalkTok._ssPerspState;

        JA.clearJumpStateForToken(gTok, { destroyShadow: true });
        JA.clearJumpStateForToken(highWalkTok, { destroyShadow: true });
        JA.clearJumpStateForToken(fTok, { destroyShadow: true });
        JA.clearJumpStateForToken(fallTok, { destroyShadow: true });

        check(
          walkOffOk && crawlOffOk && swimOffOk && climbOffOk && burrowOffOk && jumpOffOk && flyOffOk && fallOffOk &&
          zoomOnDefault && blurOnDefault && perspOnDefault && gBlurOnDefault &&
          blurClearedOnly && zoomClearedOnly && reEnabledOk && masterVertOffOk,
          `token-movement-settings: walkOff=${walkOffOk}, crawlOff=${crawlOffOk}, swimOff=${swimOffOk}, climbOff=${climbOffOk}, burrowOff=${burrowOffOk}, jumpOff=${jumpOffOk}, flyOff=${flyOffOk}, fallOff=${fallOffOk}, def=(${zoomOnDefault},${blurOnDefault},${perspOnDefault},${gBlurOnDefault}), vertBlurOff=${blurClearedOnly}, camZoomOff=${zoomClearedOnly}, reEnable=${reEnabledOk}, vertMasterOff=${masterVertOffOk}`
        );
      } finally {
        globalThis.PIXI.BlurFilter = prevPixiBlur;
        for (const k of tmKeys) settingsStore.delete(`tokenMovement.${k}`);
        canvas.stage.scale.x = prevStageScale.x;
        canvas.stage.scale.y = prevStageScale.y;
        canvas.pan = prevStagePan;
        canvas.primary.background = prevBg;
        canvas.tokens.placeables = prevTokensPlaceables;
        canvas.tokens.controlled = prevTokensControlled;
        JA.clearAllJumpAnimations();
        JA.refreshTokenMovementSettings();
      }

      // 5i. Auto-positioning camera when selecting an airborne token (`computeMaxVisibleAirborneScale` / `computeAirborneCameraTarget` / `ensureAirborneTokenVisible`)
      {
      const prevStageScale = { x: canvas.stage.scale.x, y: canvas.stage.scale.y };
      const prevStagePivot = { x: canvas.stage.pivot.x, y: canvas.stage.pivot.y };
      const prevStagePan = canvas.pan;
      const prevScreenDims = canvas.screenDimensions;
      const prevTicker = canvas.app?.ticker;
      const prevPlaceables = canvas.tokens.placeables;
      const prevControlled = canvas.tokens.controlled;
      try {
        canvas.screenDimensions = [1280, 720];
        canvas.pan = ({ x, y, scale }) => {
          if (Number.isFinite(x)) canvas.stage.pivot.x = x;
          if (Number.isFinite(y)) canvas.stage.pivot.y = y;
          if (Number.isFinite(scale)) {
            canvas.stage.scale.x = scale;
            canvas.stage.scale.y = scale;
          }
        };
        const tickFns = [];
        if (!canvas.app) canvas.app = {};
        canvas.app.ticker = {
          add(fn) { if (!tickFns.includes(fn)) tickFns.push(fn); },
          remove(fn) { const i = tickFns.indexOf(fn); if (i >= 0) tickFns.splice(i, 1); }
        };

        const makeTok = (id, x, y, elev, action = 'fly') => {
          const t = new FakeTokenClass();
          t.document.id = id;
          t.document.x = x;
          t.document.y = y;
          t.document.width = 1;
          t.document.height = 1;
          t.document.elevation = elev;
          t.document.movementAction = action;
          t.document._source = { x, y, elevation: elev, movementAction: action };
          t.position = { x, y };
          t.w = 100;
          t.h = 100;
          t._ssHoverBlend = elev > 0 ? 1 : 0;
          t.controlled = false;
          return t;
        };

        const air60 = makeTok('air-60', 600, 400, 60, 'fly');
        const air150 = makeTok('air-150', 600, 400, 150, 'fly');
        const airFar = makeTok('air-far', 1800, 1100, 60, 'fly');
        const groundFar = makeTok('ground-far', 1800, 1100, 0, 'walk');
        canvas.tokens.placeables = [air60, air150, airFar, groundFar];

        // 1) Max visible airborne scale formula keeps cameraOcclusionAlpha === 1 & near-lens bokeh === 0
        const max15 = JA.computeMaxVisibleAirborneScale(15, 5);
        const max60 = JA.computeMaxVisibleAirborneScale(60, 5);
        const max150 = JA.computeMaxVisibleAirborneScale(150, 5);
        const p60AtMax = JA.computeElevationPerspective(60, 60, { gridSize: 100, gridDistance: 5, tokenSize: 100, hoverBlend: 1, cameraScale: max60 });
        const p150AtMax = JA.computeElevationPerspective(150, 150, { gridSize: 100, gridDistance: 5, tokenSize: 100, hoverBlend: 1, cameraScale: max150 });
        const maxScaleOk = max15 === 4.0 && max60 > 1.25 && max60 < 1.55 && max150 < 0.78 &&
          p60AtMax.cameraOcclusionAlpha === 1 && p60AtMax.dofBlurPx === 0 &&
          p150AtMax.cameraOcclusionAlpha === 1 && p150AtMax.dofBlurPx === 0;

        // 2) Zoomed-in below a 60 ft token (occluded at scale 2.5): selecting it smoothly zooms out until visible without moving X/Y
        JA.clearAllJumpAnimations();
        canvas.stage.pivot.x = 650;
        canvas.stage.pivot.y = 450;
        canvas.stage.scale.x = 2.5;
        canvas.stage.scale.y = 2.5;
        air60.controlled = true;
        canvas.tokens.controlled = [air60];
        const planZoomOnly = JA.computeAirborneCameraTarget(air60);
        JA.syncElevationPerspective();
        const startedZoom = JA.ensureAirborneTokenVisible(air60);
        for (let i = 0; i < 80; i++) {
          for (const fn of [...tickFns]) fn();
        }
        const p60AfterZoom = JA.computeElevationPerspective(60, JA.getObserverElevation(), {
          gridSize: 100, gridDistance: 5, tokenSize: 100, hoverBlend: 1, cameraScale: canvas.stage.scale.x
        });
        const zoomOutOk = Boolean(planZoomOnly?.needsZoom && !planZoomOnly?.needsPan && startedZoom) &&
          canvas.stage.scale.x <= max60 + 0.02 &&
          p60AfterZoom.cameraOcclusionAlpha === 1 &&
          p60AfterZoom.dofBlurPx === 0 &&
          Math.abs(canvas.stage.pivot.x - 650) < 1 &&
          tickFns.length === 0;

        // 3) Off-screen airborne token: camera smoothly pans so visual token is centered inside viewport
        JA.clearAllJumpAnimations();
        air60.controlled = false;
        airFar.controlled = true;
        canvas.tokens.controlled = [airFar];
        canvas.stage.pivot.x = 200;
        canvas.stage.pivot.y = 200;
        canvas.stage.scale.x = 1.0;
        canvas.stage.scale.y = 1.0;
        const planOffscreen = JA.computeAirborneCameraTarget(airFar);
        JA.syncElevationPerspective();
        const startedPan = JA.ensureAirborneTokenVisible(airFar);
        for (let i = 0; i < 80; i++) {
          for (const fn of [...tickFns]) fn();
        }
        const panOffscreenOk = Boolean(planOffscreen?.needsPan && startedPan) &&
          Math.abs(canvas.stage.pivot.x - airFar.center.x) < 15 &&
          Math.abs(canvas.stage.pivot.y - airFar.center.y) < 90 &&
          tickFns.length === 0;

        // 4) Already-visible airborne token inside safe viewport: camera does not move
        const planAlreadyVis = JA.computeAirborneCameraTarget(airFar);
        const alreadyVisOk = Boolean(planAlreadyVis && !planAlreadyVis.needsAdjust && !planAlreadyVis.needsPan && !planAlreadyVis.needsZoom);

        // 5) Grounded off-screen token: computeAirborneCameraTarget returns null (no interference)
        const groundNullOk = JA.computeAirborneCameraTarget(groundFar) === null;

        // 6) Very high token (150 ft) with verticalCameraZoom=false & scale=1.2 -> still zooms out to become visible
        JA.clearAllJumpAnimations();
        airFar.controlled = false;
        air150.controlled = true;
        canvas.tokens.controlled = [air150];
        canvas.stage.pivot.x = 650;
        canvas.stage.pivot.y = 450;
        canvas.stage.scale.x = 1.2;
        canvas.stage.scale.y = 1.2;
        settingsStore.set('tokenMovement.verticalCameraZoom', false);
        const adjusted150 = JA.ensureAirborneTokenVisible(air150, { immediate: true });
        const p150After = JA.computeElevationPerspective(150, JA.getObserverElevation(), {
          gridSize: 100, gridDistance: 5, tokenSize: 100, hoverBlend: 1, cameraScale: canvas.stage.scale.x
        });
        settingsStore.delete('tokenMovement.verticalCameraZoom');
        const highNoAutoZoomOk = adjusted150 && canvas.stage.scale.x <= max150 + 0.02 && p150After.cameraOcclusionAlpha === 1;

        check(
          maxScaleOk && zoomOutOk && panOffscreenOk && alreadyVisOk && groundNullOk && highNoAutoZoomOk,
          `airborne-select-camera-visible: maxScale=(60:${max60.toFixed(2)},150:${max150.toFixed(2)}), zoomOut=${zoomOutOk}(s=${canvas.stage.scale.x.toFixed(2)}), panOff=${panOffscreenOk}, alreadyVis=${alreadyVisOk}, groundNull=${groundNullOk}, highNoAutoZoom=${highNoAutoZoomOk}`
        );
      } finally {
        canvas.stage.scale.x = prevStageScale.x;
        canvas.stage.scale.y = prevStageScale.y;
        canvas.stage.pivot.x = prevStagePivot.x;
        canvas.stage.pivot.y = prevStagePivot.y;
        canvas.pan = prevStagePan;
        canvas.screenDimensions = prevScreenDims;
        if (canvas.app) canvas.app.ticker = prevTicker;
        canvas.tokens.placeables = prevPlaceables;
        canvas.tokens.controlled = prevControlled;
        JA.clearAllJumpAnimations();
      }
      }

      // 5i-plus. Elevation volume polish regressions:
      //   - lower-viewport token never overlaps its own ground shadow;
      //   - shadowOffsetY stays anchored to token clearance regardless of observerElevation;
      //   - negative depth (`belowCells > 0`) applies inward parallax + downward offset;
      //   - `observerGroundedOnSurface` preserves `cameraZoom === 1` while keeping DoF on lower floors;
      //   - hidden elevated tokens stay visible at 0.5 alpha for GM and hidden for players;
      //   - `HitboxSystem._getJumpTransform` scales by `_ssPerspScale`.
      {
        const p20Lower = JA.computeElevationPerspective(20, 0, {
          gridSize: 100, gridDistance: 5, tokenSize: 100, hoverBlend: 1,
          tokenCenter: { x: 300, y: 700 }, cameraCenter: { x: 300, y: 300 }
        });
        const tokY20 = p20Lower.perspectiveOffsetY + p20Lower.parallaxOffsetY;
        const shY20 = 25 + p20Lower.shadowOffsetY;
        const aboveShadowInLowerViewport = tokY20 < shY20 - 8;

        const p60Obs0 = JA.computeElevationPerspective(60, 0, { gridSize: 100, gridDistance: 5, tokenSize: 100, hoverBlend: 1 });
        const p60Obs60 = JA.computeElevationPerspective(60, 60, { gridSize: 100, gridDistance: 5, tokenSize: 100, hoverBlend: 1 });
        const shadowStableAcrossFocus = Math.abs(p60Obs0.shadowOffsetY - p60Obs60.shadowOffsetY) < 1e-6 && p60Obs0.shadowOffsetY > 20;

        const pBelowDepth = JA.computeElevationPerspective(-25, 0, {
          gridSize: 100, gridDistance: 5, tokenSize: 100, baseElevation: 0, minElevation: 0,
          tokenCenter: { x: 600, y: 400 }, cameraCenter: { x: 300, y: 200 }
        });
        const negativeDepthParallaxOk = pBelowDepth.worldScale < 0.95 &&
          pBelowDepth.perspectiveOffsetY > 4 &&
          pBelowDepth.parallaxOffsetX < -5 &&
          pBelowDepth.parallaxOffsetY < -3;

        const pGroundFromRoof = JA.computeElevationPerspective(0, 40, {
          gridSize: 100, gridDistance: 5, tokenSize: 100, baseElevation: 0, observerGroundedOnSurface: true
        });
        const roofObserverNoShrinkOk = pGroundFromRoof.cameraZoom === 1 && pGroundFromRoof.dofBlurPx > 0.25;

        const prevIsGM = game.user.isGM;
        const prevPlaceablesH = canvas.tokens.placeables;
        const prevControlledH = canvas.tokens.controlled;
        const hidAir = new FakeTokenClass();
        hidAir.document.id = 'hid-air';
        hidAir.document.elevation = 30;
        hidAir.document.hidden = true;
        hidAir.document.alpha = 1;
        hidAir.document._source = { elevation: 30, movementAction: 'walk', hidden: true };
        hidAir.visible = true;
        canvas.tokens.placeables = [hidAir];
        canvas.tokens.controlled = [];
        game.user.isGM = true;
        JA.syncTokenFlyHover(hidAir);
        JA.syncElevationPerspective({ immediate: true });
        const gmSeesHiddenOk = hidAir.mesh.visible === true && Math.abs(hidAir.mesh.alpha - 0.5) < 0.02 &&
          hidAir._ssJumpShadow?.name === 'showstopperShadow' && hidAir._ssJumpShadow?.visible === true;
        game.user.isGM = false;
        JA.syncElevationPerspective({ immediate: true });
        const playerHidesHiddenOk = hidAir.mesh.visible === false && hidAir._ssJumpShadow?.visible === false;
        game.user.isGM = prevIsGM;
        JA.clearJumpStateForToken(hidAir, { destroyShadow: true });
        canvas.tokens.placeables = prevPlaceablesH;
        canvas.tokens.controlled = prevControlledH;

        const { HitboxSystem } = await import(`${root}/plus/scripts/animations/dynamic-items/hitbox.mjs`);
        const hbSys = new HitboxSystem();
        const jt = hbSys._getJumpTransform({ _ssJumpState: { scaleX: 1.1, scaleY: 1.1, tiltAngle: 5 }, _ssPerspScale: 1.3 });
        const hitboxPerspOk = Math.abs(jt.scaleX - 1.43) < 1e-4 && Math.abs(jt.scaleY - 1.43) < 1e-4;

        check(
          aboveShadowInLowerViewport && shadowStableAcrossFocus && negativeDepthParallaxOk &&
          roofObserverNoShrinkOk && gmSeesHiddenOk && playerHidesHiddenOk && hitboxPerspOk,
          `elevation-volume-polish: lowerShadowGap=${(shY20 - tokY20).toFixed(1)}px, shadowStable=${shadowStableAcrossFocus}, negDepth=(sx:${pBelowDepth.worldScale.toFixed(2)},px:${pBelowDepth.parallaxOffsetX.toFixed(1)}), roofZoom=${pGroundFromRoof.cameraZoom}, gmHidden=${gmSeesHiddenOk}/${playerHidesHiddenOk}, hitboxPersp=${hitboxPerspOk}`
        );
      }

      // 5j. SmoothCamera active-token tracking (`smooth-camera.mjs`)
      {
      const capturedScHooks = new Map();
      const prevHooksOn = globalThis.Hooks.on;
      globalThis.Hooks.on = (name, fn) => {
        if (!capturedScHooks.has(name)) capturedScHooks.set(name, []);
        capturedScHooks.get(name).push(fn);
        return prevHooksOn?.(name, fn);
      };
      const fireScHook = (name, ...args) => {
        for (const fn of (capturedScHooks.get(name) || [])) fn(...args);
      };
      const SC = await import('../general/smooth-camera.mjs');
      globalThis.Hooks.on = prevHooksOn;
      const ctrl = SC.smoothCameraController;
      const prevStageScale = { x: canvas.stage.scale.x, y: canvas.stage.scale.y };
      const prevStagePivot = { x: canvas.stage.pivot.x, y: canvas.stage.pivot.y };
      const prevPan = canvas.pan;
      const prevAnimPan = canvas.animatePan;
      const prevCanvasProto = Object.getPrototypeOf(canvas);
      const prevFoundryCanvasCls = globalThis.foundry?.canvas?.Canvas;
      const prevTicker = canvas.app?.ticker;
      const prevControlled = canvas.tokens.controlled;
      try {
        const tickEntries = [];
        if (!canvas.app) canvas.app = {};
        canvas.app.ticker = {
          deltaMS: 16.67,
          add(fn, _ctx, priority = 0) {
            if (!tickEntries.some((e) => e.fn === fn)) tickEntries.push({ fn, priority });
          },
          remove(fn) {
            const idx = tickEntries.findIndex((e) => e.fn === fn);
            if (idx >= 0) tickEntries.splice(idx, 1);
          }
        };
        let timedOrigCalls = 0;
        class FakeFoundryCanvas {
          pan({ x, y, scale } = {}) {
            if (Number.isFinite(x)) this.stage.pivot.x = x;
            if (Number.isFinite(y)) this.stage.pivot.y = y;
            if (Number.isFinite(scale)) {
              this.stage.scale.x = scale;
              this.stage.scale.y = scale;
            }
          }
          async animatePan(t) {
            timedOrigCalls++;
            if (Number.isFinite(t?.x)) this.stage.pivot.x = t.x;
            if (Number.isFinite(t?.y)) this.stage.pivot.y = t.y;
            return true;
          }
          _onMouseWheel() {}
          _onDragRightStart() {}
          _onDragRightMove() {}
          _onDragRightDrop() {}
          _onDragRightCancel() {}
        }
        globalThis.foundry = globalThis.foundry || {};
        globalThis.foundry.canvas = { ...(globalThis.foundry.canvas || {}), Canvas: FakeFoundryCanvas };
        delete canvas.pan;
        delete canvas.animatePan;
        Object.setPrototypeOf(canvas, FakeFoundryCanvas.prototype);
        settingsStore.set('smoothCamera.enabled', true);
        settingsStore.set('smoothCamera.followToken', true);
        settingsStore.set('smoothCamera.followSpeed', 8);
        settingsStore.set('smoothCamera.panSpeed', 6);
        settingsStore.set('smoothCamera.zoomSpeed', 5);

        ctrl.resetForCanvasInit();
        ctrl.attach();

        const hero = new FakeTokenClass();
        hero.document.id = 'sc-hero';
        hero.document.x = 200;
        hero.document.y = 300;
        hero.document.width = 1;
        hero.document.height = 1;
        hero.document.object = hero;
        hero.x = 200;
        hero.y = 300;
        hero.w = 100;
        hero.h = 100;
        hero.visible = true;
        hero.controlled = true;
        canvas.tokens.controlled = [hero];
        canvas.stage.pivot.x = 150;
        canvas.stage.pivot.y = 350;
        canvas.stage.scale.x = 1;
        canvas.stage.scale.y = 1;

        // 1) Token starts moving to x=600 (center 650, 350) with step bounce offsetY=-14 (which camera MUST ignore) & paceOffsetX=+20
        hero._ssActiveMoveAnim = true;
        hero._ssJumpState = { paceOffsetX: 20, paceOffsetY: 0, offsetY: -14 };
        hero.document.x = 600;
        fireScHook('updateToken', hero.document, { x: 600 }, {});
        const priorityOk = tickEntries.length === 1 && tickEntries[0].priority === ((globalThis.PIXI?.UPDATE_PRIORITY?.LOW ?? -25) + 0.5);
        const followingStarted = ctrl.isFollowing;

        // Advance token halfway (center.x = 450, + paceOffsetX 20 = 470; delta = +320px from pivot 150):
        // verify 2nd-order inertia eases softly from rest (`frame1Step < 6px` instead of a 40px 1st-order jolt) and accelerates (`frame2Step > frame1Step`)
        hero.x = 400;
        for (const e of [...tickEntries]) e.fn();
        const afterFrame1X = canvas.stage.pivot.x;
        const frame1Step = afterFrame1X - 150;
        for (const e of [...tickEntries]) e.fn();
        const afterFrame2X = canvas.stage.pivot.x;
        const frame2Step = afterFrame2X - afterFrame1X;
        for (let i = 0; i < 8; i++) {
          for (const e of [...tickEntries]) e.fn();
        }
        const midPivotX = canvas.stage.pivot.x;
        const midPivotY = canvas.stage.pivot.y;
        const softInertiaStart = frame1Step > 0.1 && frame1Step < 6 && frame2Step > frame1Step * 1.4;
        const noStepBounceLeak = Math.abs(midPivotY - 350) < 0.05 && midPivotX > 220 && midPivotX < 470;

        // 2) Concurrent wheel zoom + redundant core Foundry edge-pan near the followed token must NOT cancel zoom or follow
        ctrl._goalScale = 1.4;
        const edgePanProm = canvas.animatePan({ x: 650, y: 350 });
        const survivedCoreEdgePan = ctrl.isFollowing && ctrl.activeScaleGoal === 1.4;

        // 3) Token arrives at x=600 and stops -> camera glides smoothly to exact rest (650, 350) with zero overshoot and detaches ticker
        hero.x = 600;
        hero._ssJumpState = null;
        hero._ssActiveMoveAnim = false;
        let maxObservedX = canvas.stage.pivot.x;
        for (let i = 0; i < 120; i++) {
          for (const e of [...tickEntries]) e.fn();
          if (canvas.stage.pivot.x > maxObservedX) maxObservedX = canvas.stage.pivot.x;
        }
        await edgePanProm;
        const settledAtHero = Math.abs(canvas.stage.pivot.x - 650) < 0.6 && Math.abs(canvas.stage.pivot.y - 350) < 0.6 && maxObservedX <= 650.5;
        const idleDetached = tickEntries.length === 0 && !ctrl.isFollowing;

        // 3b) Bare right-click without moving mouse (opening TokenHUD) must NOT trigger manual immunity
        canvas._onDragRightStart({ global: { x: 500, y: 400 } });
        canvas._onDragRightDrop({});
        const bareRmbNoImmunity = !ctrl.isManuallyImmune;

        // 3c) Left-button token drag-and-drop (`_onDragLeftMove` edge-pan + `_onDragLeftDrop` before `finally` clears `_preview`/`_draggedToken`/`ruler`):
        //     edge-pan must glide smoothly without granting manual immunity, and dropping the dragged token must start inertial follow!
        const prevControls = canvas.controls;
        canvas.tokens._draggedToken = hero;
        hero._preview = { isPreview: true };
        canvas.controls = { ruler: { active: true } };
        canvas.pan({ x: 700, y: 350 }); // Foundry native edge-pan during LMB token drag
        const edgePanNoImmunity = !ctrl.isManuallyImmune && Boolean(ctrl._goalPos) && ctrl._goalPos.x === 700;
        // `updateToken` fires inside `_onDragLeftDrop` BEFORE `finally` clears `_preview`, `_draggedToken`, and `ruler.active`
        hero._ssActiveMoveAnim = true;
        hero.document.x = 850;
        fireScHook('updateToken', hero.document, { x: 850 }, { _movement: {} }, 'u1');
        const lmbDropStartedFollow = ctrl.isFollowing;
        // Now Foundry's `finally` block cleans up drag preview state
        canvas.tokens._draggedToken = null;
        hero._preview = null;
        canvas.controls = prevControls;
        hero.x = 850;
        hero._ssActiveMoveAnim = false;
        for (let i = 0; i < 120; i++) {
          for (const e of [...tickEntries]) e.fn();
        }
        const lmbDropSettled = Math.abs(canvas.stage.pivot.x - 900) < 0.6;

        // 4) Right-click manual drag immediately cancels token follow, projects kinetic flick inertia on release, AND grants multi-second immunity
        hero._ssActiveMoveAnim = true;
        hero.document.x = 950;
        fireScHook('updateToken', hero.document, { x: 950 }, {});
        const followBeforeDrag = ctrl.isFollowing;
        const pivotBeforeRmb = canvas.stage.pivot.x;
        canvas._onDragRightStart({ global: { x: 500, y: 400 } });
        canvas._onDragRightMove({ global: { x: 420, y: 400 } }); // drag left by 80px -> worldGoal shifts +80px
        const goalBeforeRelease = ctrl._goalPos?.x ?? pivotBeforeRmb;
        const yieldedToDrag = followBeforeDrag && !ctrl.isFollowing;
        canvas._onDragRightDrop({});
        const goalAfterFlick = ctrl._goalPos?.x ?? goalBeforeRelease;
        const rmbFlickInertiaOk = goalAfterFlick > goalBeforeRelease + 5;
        const immuneAfterDrag = ctrl.isManuallyImmune;
        fireScHook('updateToken', hero.document, { x: 980 }, {});
        const blockedDuringImmunity = !ctrl.isFollowing;
        ctrl.clearManualImmunity();
        ctrl.cancelAll();

        // 5) Timed attack choreography (`__sstTimed: true`) overrides token follow cleanly
        hero._ssActiveMoveAnim = true;
        fireScHook('updateToken', hero.document, { x: 1000 }, {});
        await canvas.animatePan({ x: 1200, y: 800, __sstTimed: true });
        const yieldedToCinema = !ctrl.isFollowing && timedOrigCalls === 1 && canvas.stage.pivot.x === 1200;
        ctrl.clearManualImmunity();

        // 6) `followToken = false` setting disables token follow on updateToken
        settingsStore.set('smoothCamera.followToken', false);
        fireScHook('updateToken', hero.document, { x: 1100 }, {});
        const disabledFollowOk = !ctrl.isFollowing;
        hero._ssActiveMoveAnim = false;

        check(
          priorityOk && followingStarted && softInertiaStart && noStepBounceLeak && survivedCoreEdgePan &&
          settledAtHero && idleDetached && bareRmbNoImmunity &&
          edgePanNoImmunity && lmbDropStartedFollow && lmbDropSettled &&
          yieldedToDrag && rmbFlickInertiaOk && immuneAfterDrag && blockedDuringImmunity &&
          yieldedToCinema && disabledFollowOk,
          `smooth-camera-follow: prio=${priorityOk}, inertia=(f1:${frame1Step.toFixed(2)}px->f2:${frame2Step.toFixed(2)}px,ok=${softInertiaStart}), lmbDrag=(edge:${edgePanNoImmunity},follow:${lmbDropStartedFollow},settle:${lmbDropSettled}), rmbFlick=${rmbFlickInertiaOk}, dragImmunity=(${immuneAfterDrag}/${blockedDuringImmunity}), cinemaYield=${yieldedToCinema}, offSetting=${disabledFollowOk}`
        );
      } finally {
        ctrl.detach();
        settingsStore.delete('smoothCamera.enabled');
        settingsStore.delete('smoothCamera.followToken');
        settingsStore.delete('smoothCamera.followSpeed');
        settingsStore.delete('smoothCamera.panSpeed');
        settingsStore.delete('smoothCamera.zoomSpeed');
        canvas.stage.scale.x = prevStageScale.x;
        canvas.stage.scale.y = prevStageScale.y;
        canvas.stage.pivot.x = prevStagePivot.x;
        canvas.stage.pivot.y = prevStagePivot.y;
        Object.setPrototypeOf(canvas, prevCanvasProto);
        if (globalThis.foundry?.canvas) globalThis.foundry.canvas.Canvas = prevFoundryCanvasCls;
        canvas.pan = prevPan;
        canvas.animatePan = prevAnimPan;
        if (canvas.app) canvas.app.ticker = prevTicker;
        canvas.tokens.controlled = prevControlled;
      }
      }
    }
  }
  const asHex = (p) => `#${[p.r, p.g, p.b].map(v => Math.round(v).toString(16).padStart(2, '0')).join('')}`;
  check(asHex(TC.tokenBloodColor({ document: { flags: { showstopper: { bloodColor: '#00ff00d0' } } } })) === '#00ff00',
    'tokenColor: наш флаг приоритетен');
  check(asHex(TC.tokenBloodColor({ document: { flags: { splatter: { bloodColor: '#ff0000d0' } } } })) === '#ff0000',
    'tokenColor: легаси-флаг Splatter читается как источник');
  check(asHex(TC.tokenBloodColor({ document: {}, actor: { system: { details: { type: { value: 'undead' } } } } })) === '#3d0b0f',
    'tokenColor: встроенная палитра по типу существа');
  check(asHex(TC.tokenBloodColor({ document: {} })) === '#a51414',
    'tokenColor: мировой дефолт');

  // --- Footprint styles (boot / paw / claw / hoof / slither / none) ---
  check(
    BloodAtlas.kindCount('pawprint') === 4 &&
    BloodAtlas.kindCount('clawprint') === 4 &&
    BloodAtlas.kindCount('hoofprint') === 4,
    'footprint-atlas: pawprint, clawprint, hoofprint имеют по 4 варианта в атласе'
  );
  check(
    TC.resolveTokenFootprintStyle({ document: { name: 'Зимний волк' }, actor: { system: { details: { type: { value: 'beast' } } } } }) === 'paw' &&
    TC.resolveTokenFootprintStyle({ document: { name: 'Adult Red Dragon' }, actor: { system: { details: { type: { value: 'dragon' } } } } }) === 'claw' &&
    TC.resolveTokenFootprintStyle({ document: { name: 'Боевой конь' }, actor: { system: { details: { type: { value: 'beast' } } } } }) === 'hoof' &&
    TC.resolveTokenFootprintStyle({ document: { name: 'Студенистый куб' }, actor: { system: { details: { type: { value: 'ooze' } } } } }) === 'slither' &&
    TC.resolveTokenFootprintStyle({ document: { name: 'Призрак' }, actor: { system: { details: { type: { value: 'undead' } } } } }) === 'none' &&
    TC.resolveTokenFootprintStyle({ document: { name: 'Стражник' }, actor: { system: { details: { type: { value: 'humanoid' } } } } }) === 'boot' &&
    TC.resolveTokenFootprintStyle({ document: { name: 'Стражник', flags: { showstopper: { footprintStyle: 'paw' } } }, actor: { system: { details: { type: { value: 'humanoid' } } } } }) === 'paw',
    'footprint-auto: автоопределение лап/когтей/копыт/волока/призраков + приоритет ручного флага footprintStyle'
  );
  {
    const Vitals = await import(`${root}/scripts/blood/vitals.mjs`);
    const Bloodied = await import(`${root}/scripts/blood/bloodied.mjs`);
    const makeMidiDoc = (id, name, actor) => {
      const doc = {
        id,
        name,
        documentName: 'Token',
        actor,
        flags: {},
        getFlag(scope, key) { return this.flags?.[scope]?.[key]; },
      };
      Object.defineProperty(doc, 'document', {
        get() { throw new Error('midi-qol deprecation: accessed .document on TokenDocument'); },
        enumerable: false,
      });
      return doc;
    };
    const midiWithActor = makeMidiDoc('midi-wolf', 'Зимний волк', {
      name: 'Зимний волк',
      statuses: new Set(),
      effects: [],
      system: { details: { type: { value: 'beast' } }, attributes: { hp: { value: 5, max: 20 } } },
    });
    const midiActorless = makeMidiDoc('midi-empty', 'Пустой токен', null);
    let midiOk = true;
    let midiErr = null;
    try {
      midiOk =
        TC.resolveTokenFootprintStyle(midiWithActor) === 'paw' &&
        TC.resolveTokenFootprintStyle(midiActorless) === 'boot' &&
        Boolean(TC.tokenBloodColor(midiWithActor)) &&
        Boolean(TC.tokenBloodColor(midiActorless)) &&
        Vitals.isCrawlingOrDragged(midiWithActor) === false &&
        Vitals.isCrawlingOrDragged(midiActorless) === false &&
        Vitals.bloodDisabled(midiWithActor) === false &&
        Vitals.bloodDisabled(midiActorless) === false &&
        Vitals.isDeadDoc(midiWithActor) === false &&
        Vitals.isDeadDoc(midiActorless) === false &&
        Vitals.isWounded(midiWithActor) === true &&
        Vitals.isWounded(midiActorless) === false &&
        Vitals.woundDepth(midiWithActor) > 0 &&
        Vitals.woundDepth(midiActorless) === 0 &&
        Vitals.hpShare(midiWithActor) === 0.75 &&
        Vitals.hpShare(midiActorless) === null &&
        Vitals.hasBleedStatus(midiWithActor) === false &&
        Vitals.hasBleedStatus(midiActorless) === false &&
        Bloodied.getTokenBloodSeed(midiWithActor) === 'midi-wolf' &&
        Bloodied.getTokenBloodSeed(midiActorless) === 'midi-empty';
    } catch (e) {
      midiOk = false;
      midiErr = e;
    }
    check(midiOk, `midi-doc-guard: TokenDocument с бросающим геттером .document (с актёром и без) не триггерит deprecation${midiErr ? `: ${midiErr.message}` : ''}`);
  }
  {
    const { TrailEngine } = await import(`${root}/scripts/blood/trail.mjs`);
    const runWalk = (style, id) => {
      const st = new BloodStore(game.scenes.get('scene1'));
      st.add([st.createStain({ x: 650, y: 500, s: 300, a: 0.9, c: '#a51414d8' })], { broadcast: false });
      const tr = new TrailEngine(() => st);
      tr.footprints({
        id, x: 500, y: 500, width: 1, height: 1,
        flags: { showstopper: { footprintStyle: style } }
      }, { x: 750, y: 500 });
      return st.stains.slice(1);
    };
    const pawStains = runWalk('paw', 'wolf-1');
    const clawStains = runWalk('claw', 'drake-1');
    const hoofStains = runWalk('hoof', 'horse-1');
    const slitherStains = runWalk('slither', 'ooze-1');
    const noneStains = runWalk('none', 'ghost-1');
    check(
      pawStains.some(s => s.t === STAIN.FOOTPRINT && s.fp === 1) &&
      clawStains.some(s => s.t === STAIN.FOOTPRINT && s.fp === 2) &&
      hoofStains.some(s => s.t === STAIN.FOOTPRINT && s.fp === 3) &&
      slitherStains.length > 0 && slitherStains.every(s => s.t === STAIN.SMEAR) &&
      noneStains.length === 0,
      'footprint-trail: TrailEngine.footprints эмитит fp=1 (paw), fp=2 (claw), fp=3 (hoof), SMEAR (slither) и 0 пятен (none)'
    );
  }
  {
    const BL = await import(`${root}/scripts/blood/bloodied.mjs`);
    check(
      BL.computeWoundSeverity(0) === 0 &&
      BL.computeWoundSeverity(-0.5) === 0 &&
      BL.computeWoundSeverity(1) === 1 &&
      BL.computeWoundSeverity(1.5) === 1 &&
      BL.computeWoundSeverity(0.25) < BL.computeWoundSeverity(0.5) &&
      BL.computeWoundSeverity(0.5) < BL.computeWoundSeverity(0.85),
      'bloodied: computeWoundSeverity монотонна и зажата в 0..1'
    );
    const coatA = BL.acquireWoundCoatTexture('tok-seed-alpha');
    const coatA2 = BL.acquireWoundCoatTexture('tok-seed-alpha');
    const coatB = BL.acquireWoundCoatTexture('tok-seed-beta');
    check(
      Boolean(coatA) && coatA === coatA2 && coatA !== coatB,
      'bloodied: acquireWoundCoatTexture строит процедурную карту и кэширует по seed'
    );
  }
  // --- Multi-level (Foundry v14 native Levels) ---
  {
    const ELEV = await import(`${root}/scripts/blood/elevation.mjs`);
    const PART = await import(`${root}/scripts/blood/particles.mjs`);
    const ZONES = await import(`${root}/scripts/blood/zones.mjs`);
    const { BloodEventHooks } = await import(`${root}/scripts/blood/events.mjs`);
    const scene = canvas.scene ?? game.scenes.get('scene1');
    const prevLevels = scene.levels;
    const prevCanvasLevel = canvas.level;
    const prevPrimaryBg = canvas.primary.background;
    const prevRegions = scene.regions;
    const prevTiles = canvas.tiles.placeables;
    try {
      const lvlB = { id: 'lvlB', elevation: { bottom: -20, top: 0 }, background: { src: 'b.webp' }, visibility: { levels: new Set() } };
      const lvl1 = { id: 'lvl1', elevation: { bottom: 0, top: 20 }, background: { src: 'f1.webp' }, visibility: { levels: new Set() } };
      const lvl2 = { id: 'lvl2', elevation: { bottom: 20, top: 40 }, background: { src: 'f2.webp' }, visibility: { levels: new Set(['lvl1']) } };
      scene.levels = new Map([['lvlB', lvlB], ['lvl1', lvl1], ['lvl2', lvl2]]);
      canvas.level = lvl2;

      // Hole in floor 2 at (400..500, 400..500): background alpha drops blood through to visible lvl1
      canvas.primary.background = {
        _textureAlphaData: new Uint8Array(4),
        containsCanvasPoint: (pt) => !(pt.x >= 400 && pt.x <= 500 && pt.y >= 400 && pt.y <= 500)
      };

      const sUpper = ELEV.surfaceAt(100, 100, Infinity, 'lvl2');
      const sBasement = ELEV.surfaceAt(100, 100, Infinity, 'lvlB');
      const sHole = ELEV.surfaceAt(450, 450, Infinity, 'lvl2');
      check(
        sUpper.e === 20 && sUpper.lvl === 'lvl2' &&
        sBasement.e === -20 && sBasement.lvl === 'lvlB' &&
        sHole.e === 0 && sHole.lvl === 'lvl1',
        `multi-level-blood: surfaceAt уважает этажи и дыры (f2=${sUpper.e}/${sUpper.lvl}, b=${sBasement.e}/${sBasement.lvl}, hole=${sHole.e}/${sHole.lvl})`
      );

      // Renderer visibility & per-level containers
      const stLvl = new BloodStore(scene);
      const rLvl = new BloodRenderer({ scale: 0.5 });
      stLvl.setRenderer(rLvl);
      const stOnL2 = stLvl.createStain({ x: 120, y: 120, s: 80, e: 20, lvl: 'lvl2' });
      const stOnL1 = stLvl.createStain({ x: 120, y: 120, s: 80, e: 0, lvl: 'lvl1' });
      const stOnLB = stLvl.createStain({ x: 120, y: 120, s: 80, e: -20, lvl: 'lvlB' });
      stLvl.add([stOnL2, stOnL1, stOnLB], { broadcast: false });
      rLvl.flush();
      const c2 = rLvl._elevContainers.get('20|lvl2');
      const c1 = rLvl._elevContainers.get('0|lvl1');
      const cB = rLvl._elevContainers.get('-20|lvlB');
      check(
        Boolean(c2) && c2.elevation === 20 &&
        Boolean(c1) && c1.elevation === 0 &&
        !cB &&
        rLvl.stains.length === 2,
        `multi-level-blood: рендер рисует видимые lvl2/lvl1 и скрывает lvlB (visible=${rLvl.stains.length})`
      );
      rLvl.destroy();

      // Trail on floor 2, isolation from foreign level at same elevation, and cross-level move skip
      const hooks = new BloodEventHooks(() => stLvl);
      stLvl.clear({ broadcast: false });
      const puddleL2 = stLvl.createStain({ x: 250, y: 200, s: 250, a: 0.9, e: 20, lvl: 'lvl2' });
      const puddleOther = stLvl.createStain({ x: 250, y: 600, s: 250, a: 0.9, e: 20, lvl: 'lvlOther' });
      stLvl.add([puddleL2, puddleOther], { broadcast: false });
      hooks._trail.footprints({ id: 'ml-t1', x: 100, y: 200, width: 1, height: 1, elevation: 20, level: 'lvl2' }, { x: 400, y: 200 });
      const printsL2 = stLvl.stains.filter(s => s.t === STAIN.FOOTPRINT && s.lvl === 'lvl2' && s.e === 20);
      hooks._trail.footprints({ id: 'ml-t2', x: 100, y: 600, width: 1, height: 1, elevation: 20, level: 'lvl2' }, { x: 400, y: 600 });
      const printsForeign = stLvl.stains.filter(s => s.t === STAIN.FOOTPRINT && s.y > 500);
      hooks._trail.footprints({ id: 'ml-t3', x: 100, y: 200, width: 1, height: 1, elevation: 20, level: 'lvl2' }, { x: 400, y: 200, level: 'lvl1' });
      const printsBeforeCross = stLvl.stains.filter(s => s.t === STAIN.FOOTPRINT).length;
      check(
        printsL2.length >= 2 && printsForeign.length === 0 && printsBeforeCross === printsL2.length,
        `multi-level-blood: следы на 2 этаже, изоляция чужих уровней и пропуск межэтажного перехода (L2=${printsL2.length}, foreign=${printsForeign.length})`
      );

      // Particles: skip invisible lvlB, raise container elevation for lvl2
      PART.stopAllBursts();
      PART.spawnBurstLocal({ x: 200, y: 200, count: 10, seed: 7, level: 'lvlB', elevation: -20 });
      const afterInvisible = PART.debugStats().active;
      PART.spawnBurstLocal({ x: 200, y: 200, count: 10, seed: 8, level: 'lvl2', elevation: 20 });
      const afterL2 = PART.debugStats().active;
      check(
        afterInvisible === 0 && afterL2 === 10,
        `multi-level-blood: частицы пропускают невидимый уровень lvlB и спавнятся на lvl2 (${afterInvisible} -> ${afterL2})`
      );
      PART.stopAllBursts();

      // Zones: includedInLevel isolates bloodZone 'none' on lvl1 from lvl2
      scene.regions = [
        {
          behaviors: [{ disabled: false, type: ZONES.BLOOD_ZONE_TYPE, system: { mode: 'none' } }],
          polygonTree: { testPoint: () => true },
          includedInLevel: (id) => id === 'lvl1'
        }
      ];
      const z1 = ZONES.bloodZoneModeAt(150, 150, 'lvl1');
      const z2 = ZONES.bloodZoneModeAt(150, 150, 'lvl2');
      check(
        z1 === 'none' && z2 === null,
        `multi-level-blood: bloodZoneModeAt изолирует уровни (lvl1=${z1}, lvl2=${z2})`
      );
    } finally {
      scene.levels = prevLevels;
      canvas.level = prevCanvasLevel;
      canvas.primary.background = prevPrimaryBg;
      scene.regions = prevRegions;
      canvas.tiles.placeables = prevTiles;
    }
  }
  // --- Persistent token blood + Wild Canvas water wash & jump splash ---
  {
    const BL = await import(`${root}/scripts/blood/bloodied.mjs`);
    const WC = await import(`${root}/scripts/integrations/wild-canvas.mjs`);
    const TM = await import(`${root}/scripts/animations/token-movement.mjs`);
    const { BloodEventHooks } = await import(`${root}/scripts/blood/events.mjs`);

    const scene = canvas.scene ?? game.scenes.get('scene1');
    const prevRegions = scene.regions;
    const prevAudio = game.audio;
    const prevModules = game.modules;
    const prevCanvasTokens = canvas.tokens.placeables;

    const makeFlagStore = () => {
      const bag = {};
      return {
        flags: bag,
        getFlag(scope, key) { return bag[scope]?.[key]; },
        async setFlag(scope, key, val) { bag[scope] = { ...(bag[scope] ?? {}), [key]: val }; },
        async unsetFlag(scope, key) { if (bag[scope]) delete bag[scope][key]; }
      };
    };

    try {
      const storeWc = new BloodStore(scene);
      const hooks = new BloodEventHooks(() => storeWc);

      // 1) Persistent token blood: accumulates on light damage above HP threshold & survives full heal
      const linkedActor = {
        id: 'act-linked-1',
        uuid: 'Actor.act-linked-1',
        documentName: 'Actor',
        system: { attributes: { hp: { value: 100, max: 100 } } },
        ...makeFlagStore(),
        getActiveTokens() { return [linkedToken]; }
      };
      const linkedDoc = {
        id: 'tok-linked-1',
        uuid: 'Scene.s1.Token.tok-linked-1',
        documentName: 'Token',
        scene,
        parent: scene,
        actor: linkedActor,
        actorLink: true,
        x: 50,
        y: 200,
        width: 1,
        height: 1,
        elevation: 0,
        hidden: false,
        ...makeFlagStore()
      };
      const linkedToken = {
        id: 'tok-linked-1',
        w: 100,
        h: 100,
        center: { x: 100, y: 250 },
        visible: true,
        actor: linkedActor,
        document: linkedDoc
      };
      linkedDoc.object = linkedToken;

      const unlinkedActor = {
        id: 'act-unlinked-1',
        uuid: 'Actor.act-unlinked-1',
        documentName: 'Actor',
        system: { attributes: { hp: { value: 100, max: 100 } } },
        ...makeFlagStore(),
        getActiveTokens() { return [unlinkedToken]; }
      };
      const unlinkedDoc = {
        id: 'tok-unlinked-1',
        uuid: 'Scene.s1.Token.tok-unlinked-1',
        documentName: 'Token',
        scene,
        parent: scene,
        actor: unlinkedActor,
        actorLink: false,
        x: 50,
        y: 200,
        width: 1,
        height: 1,
        elevation: 0,
        hidden: false,
        ...makeFlagStore()
      };
      const unlinkedToken = {
        id: 'tok-unlinked-1',
        w: 100,
        h: 100,
        center: { x: 100, y: 250 },
        visible: true,
        actor: unlinkedActor,
        document: unlinkedDoc
      };
      unlinkedDoc.object = unlinkedToken;
      canvas.tokens.placeables = [linkedToken, unlinkedToken];

      // Hit 1: 100 -> 85 HP (above 50% bloodThreshold, still adds blood on token!)
      hooks._onPreUpdateActor(linkedActor);
      linkedActor.system.attributes.hp.value = 85;
      hooks._onUpdateActor(linkedActor, {});
      const afterHit1 = BL.getTokenBlood(linkedToken);

      // Hit 2: 85 -> 60 HP (accumulates more blood on the Actor carrier)
      hooks._onPreUpdateActor(linkedActor);
      linkedActor.system.attributes.hp.value = 60;
      hooks._onUpdateActor(linkedActor, {});
      const afterHit2 = BL.getTokenBlood(linkedToken);

      // Full heal: 60 -> 100 HP — blood MUST persist!
      hooks._onPreUpdateActor(linkedActor);
      linkedActor.system.attributes.hp.value = 100;
      hooks._onUpdateActor(linkedActor, {});
      const afterHeal = BL.getTokenBlood(linkedToken);

      // Unlinked token stores blood on TokenDocument, not on shared Actor
      await BL.addTokenBlood(unlinkedToken, 0.4);
      const seedAfterHit1 = linkedActor.getFlag('showstopper', 'tokenBloodSeed');
      const unlinkedSeed = unlinkedDoc.getFlag('showstopper', 'tokenBloodSeed');
      // Cloning an unlinked token (new ID, copied flags) preserves the exact same splatter seed
      const clonedFlags = makeFlagStore();
      clonedFlags.flags.showstopper = { ...(unlinkedDoc.flags.showstopper ?? {}) };
      const clonedToken = {
        id: 'tok-unlinked-copy',
        document: { id: 'tok-unlinked-copy', documentName: 'Token', actorLink: false, actor: unlinkedActor, ...clonedFlags }
      };
      const clonedSeed = BL.getTokenBloodSeed(clonedToken);
      // Washing clears the seed; a fresh hit afterwards mints a new seed
      await BL.clearTokenBlood(unlinkedToken);
      const seedAfterWash = unlinkedDoc.getFlag('showstopper', 'tokenBloodSeed');
      await BL.addTokenBlood(unlinkedToken, 0.4);
      const freshSeedAfterRehit = unlinkedDoc.getFlag('showstopper', 'tokenBloodSeed');
      check(
        afterHit1 > 0 &&
        afterHit2 > afterHit1 &&
        afterHeal === afterHit2 &&
        linkedActor.getFlag('showstopper', 'tokenBlood') === afterHit2 &&
        unlinkedDoc.getFlag('showstopper', 'tokenBlood') === 0.4 &&
        unlinkedActor.getFlag('showstopper', 'tokenBlood') === undefined &&
        Boolean(seedAfterHit1) &&
        Boolean(unlinkedSeed) &&
        clonedSeed === unlinkedSeed &&
        seedAfterWash === undefined &&
        Boolean(freshSeedAfterRehit),
        `persistent-blood: копится вне порога ХП (${afterHit1} -> ${afterHit2}), сохраняется после хила (${afterHeal}), linked→Actor / unlinked→Token, сид сохраняется при копировании (${unlinkedSeed} === ${clonedSeed}) и сбрасывается при смывке`
      );

      // 2) Wild Canvas integration: water at x in [200..400], bridge `cut` at y in [500..600]
      const splashes = [];
      const playedSounds = [];
      game.audio = {
        environment: {},
        play: async (src, opts) => { playedSounds.push({ src, opts }); return { node: { playbackRate: { value: 1 } } }; }
      };
      const blmMock = {
        id: 'burn-living-map',
        active: true,
        api: {
          surfaceUnder: (_sc, p) => (p.x >= 200 && p.x <= 400 ? 'water' : null),
          splash: (tok, info) => splashes.push({ id: tok.id, ...info })
        }
      };
      game.modules = {
        get: (id) => (id === 'burn-living-map' ? blmMock : prevModules.get(id))
      };
      scene.regions = [
        {
          flags: { 'burn-living-map': { effect: 'cut' } },
          polygonTree: { testPoint: (p) => p.x >= 200 && p.x <= 400 && p.y >= 500 && p.y <= 600 }
        }
      ];

      // Flying over water must NOT wash the token
      linkedDoc.x = 50; linkedDoc.y = 200; linkedDoc.elevation = 10;
      hooks._onPreUpdateToken(linkedDoc, { x: 450, y: 200, elevation: 10 }, { animation: { duration: 0 }, action: 'fly' });
      const afterFly = BL.getTokenBlood(linkedToken);

      // Walking across a `cut` bridge over water must NOT wash the token
      linkedDoc.x = 50; linkedDoc.y = 500; linkedDoc.elevation = 0;
      hooks._onPreUpdateToken(linkedDoc, { x: 450, y: 500 }, { animation: { duration: 0 }, action: 'walk' });
      const afterBridge = BL.getTokenBlood(linkedToken);

      // Jumping OVER water from dry bank to dry bank must NOT wash the token
      linkedDoc.x = 50; linkedDoc.y = 200; linkedDoc.elevation = 0;
      hooks._onPreUpdateToken(linkedDoc, { x: 450, y: 200 }, { animation: { duration: 0 }, jump: true });
      const afterJumpOver = BL.getTokenBlood(linkedToken);

      // Wading through water washes the token clean + clears bloody soles
      hooks._trail._soles.set(linkedDoc.id, { m: 0, c: '#a51414d8', steps: 5, total: 5 });
      hooks._onPreUpdateToken(linkedDoc, { x: 450, y: 200 }, { animation: { duration: 0 }, action: 'walk' });
      const afterWade = BL.getTokenBlood(linkedToken);
      const solesCleared = !hooks._trail._soles.has(linkedDoc.id);

      // Jumping INTO water washes the token clean
      await BL.setTokenBlood(unlinkedToken, 0.6);
      unlinkedDoc.x = 50; unlinkedDoc.y = 200; unlinkedDoc.elevation = 0;
      hooks._onPreUpdateToken(unlinkedDoc, { x: 250, y: 200 }, { animation: { duration: 0 }, jump: true });
      const afterJumpInto = BL.getTokenBlood(unlinkedToken);

      check(
        afterFly === afterHeal &&
        afterBridge === afterHeal &&
        afterJumpOver === afterHeal &&
        afterWade === 0 &&
        solesCleared &&
        afterJumpInto === 0,
        `wild-canvas-wash: полёт(${afterFly})/мост(${afterBridge})/перепрыг(${afterJumpOver}) сохраняют кровь, вода(${afterWade}) и прыжок в воду(${afterJumpInto}) очищают`
      );

      // 3) Wild Canvas jump splash trigger
      const drySplash = WC.triggerWildCanvasSplash(linkedToken, { x: 80, y: 250, elevation: 0, phase: 'land' });
      const bridgeSplash = WC.triggerWildCanvasSplash(linkedToken, { x: 300, y: 550, elevation: 0, phase: 'land' });
      const highSplash = WC.triggerWildCanvasSplash(linkedToken, { x: 300, y: 250, elevation: 10, phase: 'land' });
      const waterSplash = WC.triggerWildCanvasSplash(linkedToken, { x: 300, y: 250, elevation: 0, phase: 'land' });

      // End-to-end jump animation context landing in water triggers Wild Canvas splash at JUMP_LAND_T
      const splashCountBeforeAnim = splashes.length;
      const jumpAnimTok = {
        id: 'tok-jump-anim',
        w: 100,
        h: 100,
        visible: true,
        center: { x: 100, y: 250 },
        mesh: { position: { set() {} }, scale: { x: 1, y: 1, set() {} }, angle: 0 },
        document: { id: 'tok-jump-anim', parent: scene, x: 50, y: 200, width: 1, height: 1, elevation: 0, hidden: false, movementAction: 'jump' }
      };
      const animCtx = { duration: 500, time: 0 };
      const attached = TM.attachJumpAnimationToContext(
        jumpAnimTok,
        { x: 50, y: 200, elevation: 0 },
        { x: 250, y: 200, elevation: 0 },
        animCtx,
        { jump: true }
      );
      if (attached && Array.isArray(animCtx.onAnimate)) {
        animCtx.time = 250; // mid-air (u = 0.5 < JUMP_LAND_T): no landing splash yet
        for (const fn of animCtx.onAnimate) fn(animCtx);
        const midAirCount = splashes.length;
        animCtx.time = 430; // touchdown (u = 0.86 >= JUMP_LAND_T): landing splash fires!
        for (const fn of animCtx.onAnimate) fn(animCtx);
        const landCount = splashes.length;
        check(
          !drySplash && !bridgeSplash && !highSplash && waterSplash &&
          midAirCount === splashCountBeforeAnim &&
          landCount === splashCountBeforeAnim + 1 &&
          splashes.at(-1)?.phase === 'land' &&
          playedSounds.some(s => String(s.src).includes('water_entry.wav')),
          `wild-canvas-jump-splash: суша/мост/высота=false, вода=true, прыжок триггерит всплеск ровно на приземлении (${midAirCount} -> ${landCount})`
        );
      } else {
        check(false, 'wild-canvas-jump-splash: attachJumpAnimationToContext не прицепился к прыжку');
      }

      hooks.dispose();
    } finally {
      scene.regions = prevRegions;
      game.audio = prevAudio;
      game.modules = prevModules;
      canvas.tokens.placeables = prevCanvasTokens;
    }
  }

  // --- Gradual rain washout for floor stains and tokens ---
  {
    const { RainWashEngine } = await import(`${root}/scripts/blood/rain-wash.mjs`);
    const { getTokenBlood, setTokenBlood, TOKEN_BLOOD_FLAG, TOKEN_BLOOD_SEED_FLAG } = await import(`${root}/scripts/blood/bloodied.mjs`);
    const { sceneWeatherInfo } = await import(`${root}/scripts/blood/util.mjs`);

    const prevScene = canvas.scene;
    const prevTiles = canvas.tiles.placeables;
    const prevTokens = canvas.tokens.placeables;
    const prevUsers = game.users;
    const prevWeather = canvas.scene?.weather;
    const prevRainWashSetting = settingsStore.get('bloodRainWash');
    const prevAgingSetting = settingsStore.get('bloodAging');
    const prevPrimaryFg = canvas.primary.foreground;

    try {
      game.users = [
        { id: 'gm1', active: true, isGM: true },
        { id: 'p1', active: true, isGM: false }
      ];
      game.user.id = 'gm1';
      game.user.isGM = true;
      settingsStore.set('bloodEnabled', true);
      settingsStore.set('bloodRainWash', true);
      settingsStore.set('bloodAging', false);

      const mkFlagHolder = (id) => {
        const flags = { showstopper: {} };
        return {
          id,
          flags,
          getFlag: (m, k) => flags[m]?.[k],
          async setFlag(m, k, v) { (flags[m] ??= {})[k] = v; },
          async unsetFlag(m, k) { if (flags[m]) delete flags[m][k]; },
          async update(patch) {
            for (const [path, val] of Object.entries(patch)) {
              const mDel = path.match(/^flags\.([^.]+)\.-=(.+)$/);
              if (mDel) { if (flags[mDel[1]]) delete flags[mDel[1]][mDel[2]]; continue; }
              const mSet = path.match(/^flags\.([^.]+)\.(.+)$/);
              if (mSet) { (flags[mSet[1]] ??= {})[mSet[2]] = val; }
            }
          }
        };
      };

      const makeTok = (id, x, y, elev = 0, { linked = false } = {}) => {
        const docBase = mkFlagHolder(id);
        const actor = linked ? Object.assign(mkFlagHolder(`actor-${id}`), {
          uuid: `Actor.actor-${id}`,
          documentName: 'Actor',
          getActiveTokens: () => [tok]
        }) : null;
        const doc = Object.assign(docBase, {
          uuid: `Scene.scene1.Token.${id}`,
          documentName: 'Token',
          actorLink: linked,
          actorId: actor?.id ?? null,
          actor,
          scene: canvas.scene,
          x: x - 50,
          y: y - 50,
          width: 1,
          height: 1,
          elevation: elev,
          hidden: false
        });
        const tok = {
          id,
          document: doc,
          actor,
          center: { x, y },
          destroyed: false,
          mesh: null
        };
        doc.object = tok;
        return tok;
      };

      // Roof tile covering x:[400..600], y:[0..200] at elevation 10 with a transparent hole at (550, 100)
      const roofTile = {
        visible: true,
        bounds: { contains: (x, y) => x >= 400 && x <= 600 && y >= 0 && y <= 200 },
        document: { id: 'roof1', elevation: 10, hidden: false, restrictions: { weather: true }, texture: { alphaThreshold: 0.25 } },
        mesh: {
          visible: true,
          _textureAlphaData: true,
          containsCanvasPoint: (pt) => !(pt.x >= 530 && pt.x <= 570 && pt.y >= 80 && pt.y <= 120)
        }
      };
      canvas.tiles.placeables = [roofTile];

      // Interior snowZone (mode: 'none') covering x:[700..900], y:[0..200]
      const shelterRegion = {
        id: 'reg-shelter',
        behaviors: [{ disabled: false, type: 'showstopper.snowZone', system: { mode: 'none' } }],
        polygonTree: { testPoint: (p) => p.x >= 700 && p.x <= 900 && p.y >= 0 && p.y <= 200 }
      };

      const rainScene = {
        id: 'scene1',
        weather: 'rain',
        regions: [shelterRegion],
        flags: scene1Flags,
        getFlag: (m, k) => scene1Flags[m]?.[k],
        setFlag: async (m, k, v) => _setFlagPath(k, v)
      };
      canvas.scene = rainScene;

      const store = new BloodStore(rainScene);
      const stExposedPrint = store.createStain({ t: STAIN.FOOTPRINT, x: 100, y: 100, s: 40, a: 0.65 });
      const stExposedSplat = store.createStain({ t: STAIN.SPLAT, x: 150, y: 100, s: 80, a: 0.85, f: 400, g: 1 });
      const stExposedPool  = store.createStain({ t: STAIN.POOL, x: 200, y: 100, s: 120, a: 0.85 });
      const stNoWash       = store.createStain({ t: STAIN.SPLAT, x: 250, y: 100, s: 80, a: 0.85, nw: 1 });
      const stSnow         = store.createStain({ t: STAIN.SPLAT, x: 300, y: 100, s: 80, a: 0.85, m: 2 });
      const stUnderRoof    = store.createStain({ t: STAIN.SPLAT, x: 450, y: 100, s: 80, a: 0.85, e: 0 });
      const stUnderHole    = store.createStain({ t: STAIN.SPLAT, x: 550, y: 100, s: 80, a: 0.85, e: 0 });
      const stOnRoof       = store.createStain({ t: STAIN.SPLAT, x: 450, y: 100, s: 80, a: 0.85, e: 10, tid: 'roof1' });
      const stInShelter    = store.createStain({ t: STAIN.SPLAT, x: 800, y: 100, s: 80, a: 0.85, e: 0 });
      store.add([
        stExposedPrint, stExposedSplat, stExposedPool,
        stNoWash, stSnow, stUnderRoof, stUnderHole, stOnRoof, stInShelter
      ], { broadcast: false, persist: false });

      const tokOpen    = makeTok('tok-open', 100, 100, 0, { linked: true });
      const tokRoof    = makeTok('tok-roof', 450, 100, 10);
      const tokCovered = makeTok('tok-cov', 450, 100, 0);
      const tokShelter = makeTok('tok-shlt', 800, 100, 0);
      canvas.tokens.placeables = [tokOpen, tokRoof, tokCovered, tokShelter];

      await setTokenBlood(tokOpen, 0.8);
      await setTokenBlood(tokRoof, 0.8);
      await setTokenBlood(tokCovered, 0.8);
      await setTokenBlood(tokShelter, 0.8);

      const washedSoles = [];
      const engine = new RainWashEngine(() => store, { onTokenWashed: (id) => washedSoles.push(id) });

      // 1) Single 3s real-time tick under normal rain
      const r1 = await engine.step({ dtRealSec: 3 });
      const byId = (id) => store.stains.find(s => s.i === id);
      const printA1 = byId(stExposedPrint.i)?.a;
      const splatA1 = byId(stExposedSplat.i)?.a;
      const poolA1  = byId(stExposedPool.i)?.a;
      const splatNoFade = byId(stExposedSplat.i)?.f === undefined && byId(stExposedSplat.i)?.g === undefined;

      check(
        r1.stainsReplaced === 5 &&
        r1.stainsRemoved === 0 &&
        r1.tokensWashed === 2 &&
        splatNoFade &&
        (0.65 - printA1) > (0.85 - splatA1) &&
        (0.85 - splatA1) > (0.85 - poolA1) &&
        byId(stNoWash.i)?.a === 0.85 &&
        byId(stSnow.i)?.a === 0.85 &&
        byId(stUnderRoof.i)?.a === 0.85 &&
        byId(stUnderHole.i)?.a < 0.85 &&
        byId(stOnRoof.i)?.a < 0.85 &&
        byId(stInShelter.i)?.a === 0.85,
        `rain-wash-floor: отпечатки(${printA1}) тают быстрее клякс(${splatA1}) и луж(${poolA1}), дыра/крыша моются, под крышей/в укрытии/nw/снег целы`
      );

      check(
        getTokenBlood(tokOpen) < 0.8 &&
        getTokenBlood(tokRoof) < 0.8 &&
        getTokenBlood(tokCovered) === 0.8 &&
        getTokenBlood(tokShelter) === 0.8 &&
        washedSoles.includes('tok-open') &&
        washedSoles.includes('tok-roof') &&
        !washedSoles.includes('tok-cov') &&
        !washedSoles.includes('tok-shlt'),
        `rain-wash-tokens: открытый(${getTokenBlood(tokOpen)}) и на крыше(${getTokenBlood(tokRoof)}) смываются + чистят подошвы, под крышей(${getTokenBlood(tokCovered)}) и в укрытии(${getTokenBlood(tokShelter)}) сухие`
      );

      // 2) Storm washes faster than normal rain
      rainScene.weather = 'rainStorm';
      const stormInfo = sceneWeatherInfo(rainScene);
      const beforeStormSplat = byId(stExposedSplat.i).a;
      const beforeStormTok = getTokenBlood(tokOpen);
      await engine.step({ dtRealSec: 3 });
      const stormSplatDrop = beforeStormSplat - byId(stExposedSplat.i).a;
      const stormTokDrop = beforeStormTok - getTokenBlood(tokOpen);
      const normalSplatDrop = 0.85 - splatA1;
      check(
        stormInfo.rain && stormInfo.storm && stormSplatDrop > normalSplatDrop * 1.4 && stormTokDrop > 0.06,
        `rain-wash-storm: гроза смывает быстрее обычного дождя (пол -${stormSplatDrop.toFixed(3)} vs -${normalSplatDrop.toFixed(3)}, токен -${stormTokDrop.toFixed(3)})`
      );

      // 3) Disabled setting or clear weather does nothing
      settingsStore.set('bloodRainWash', false);
      const aDisabledBefore = byId(stExposedSplat.i).a;
      const tDisabledBefore = getTokenBlood(tokOpen);
      await engine.step({ dtRealSec: 10 });
      const untouchedWhenOff = byId(stExposedSplat.i).a === aDisabledBefore && getTokenBlood(tokOpen) === tDisabledBefore;
      settingsStore.set('bloodRainWash', true);
      rainScene.weather = '';
      await engine.step({ dtRealSec: 10 });
      const untouchedWhenClear = byId(stExposedSplat.i).a === aDisabledBefore && getTokenBlood(tokOpen) === tDisabledBefore;
      check(untouchedWhenOff && untouchedWhenClear, 'rain-wash-gates: при отключённой настройке или ясной погоде кровь не смывается');

      // 4) World-time jump (2 hours of rain) completely washes away all exposed stains & tokens while sheltered survive
      rainScene.weather = 'rain';
      await engine.step({ dtWorldSec: 7200 });
      check(
        !byId(stExposedPrint.i) &&
        !byId(stExposedSplat.i) &&
        !byId(stExposedPool.i) &&
        !byId(stUnderHole.i) &&
        !byId(stOnRoof.i) &&
        byId(stNoWash.i)?.a === 0.85 &&
        byId(stSnow.i)?.a === 0.85 &&
        byId(stUnderRoof.i)?.a === 0.85 &&
        byId(stInShelter.i)?.a === 0.85 &&
        getTokenBlood(tokOpen) === 0 &&
        tokOpen.actor.getFlag('showstopper', TOKEN_BLOOD_SEED_FLAG) === undefined &&
        getTokenBlood(tokRoof) === 0 &&
        getTokenBlood(tokCovered) === 0.8 &&
        getTokenBlood(tokShelter) === 0.8,
        'rain-wash-complete: 2 игровых часа дождя полностью смывают открытую кровь с пола и токенов, не трогая укрытую и nw/снег'
      );

      // 5) Local FXMaster rain region washes ONLY stains/tokens inside that region
      rainScene.weather = '';
      const fxRainRegion = {
        id: 'reg-fx-rain',
        behaviors: [{ disabled: false, type: 'fxmaster.particleEffectsRegion', system: { rain_enabled: true } }],
        polygonTree: { testPoint: (p) => p.x >= 0 && p.x <= 200 && p.y >= 400 && p.y <= 600 }
      };
      rainScene.regions = [fxRainRegion];
      engine.resetScene();
      const stInFx = store.createStain({ t: STAIN.SPLAT, x: 100, y: 500, s: 80, a: 0.85 });
      const stOutFx = store.createStain({ t: STAIN.SPLAT, x: 350, y: 500, s: 80, a: 0.85 });
      store.add([stInFx, stOutFx], { broadcast: false, persist: false });
      const fxInfo = sceneWeatherInfo(rainScene);
      await engine.step({ dtRealSec: 6 });
      check(
        fxInfo.rain && fxInfo.regionalRain &&
        byId(stInFx.i)?.a < 0.85 &&
        byId(stOutFx.i)?.a === 0.85,
        `rain-wash-fxmaster-region: локальный регион дождя смывает только внутри (${byId(stInFx.i)?.a}) и не трогает снаружи (${byId(stOutFx.i)?.a})`
      );

      // 6) Core Foundry `suppressWeather` and FXMaster `suppressSceneParticles` regions shelter floor & token blood
      rainScene.weather = 'rain';
      const suppressRegion = {
        id: 'reg-suppress-weather',
        behaviors: [{ disabled: false, type: 'suppressWeather' }],
        polygonTree: { testPoint: (p) => p.x >= 0 && p.x <= 200 && p.y >= 700 && p.y <= 900 }
      };
      const fxSuppressRegion = {
        id: 'reg-fx-suppress',
        behaviors: [{ disabled: false, type: 'fxmaster.suppressSceneParticles' }],
        polygonTree: { testPoint: (p) => p.x >= 250 && p.x <= 450 && p.y >= 700 && p.y <= 900 }
      };
      const disabledSuppressRegion = {
        id: 'reg-suppress-off',
        behaviors: [{ disabled: true, type: 'suppressWeather' }],
        polygonTree: { testPoint: (p) => p.x >= 500 && p.x <= 700 && p.y >= 700 && p.y <= 900 }
      };
      rainScene.regions = [suppressRegion, fxSuppressRegion, disabledSuppressRegion];
      engine.resetScene();
      const stSup = store.createStain({ t: STAIN.SPLAT, x: 100, y: 800, s: 80, a: 0.85 });
      const stFxSup = store.createStain({ t: STAIN.SPLAT, x: 350, y: 800, s: 80, a: 0.85 });
      const stSupOff = store.createStain({ t: STAIN.SPLAT, x: 600, y: 800, s: 80, a: 0.85 });
      const stOutsideSup = store.createStain({ t: STAIN.SPLAT, x: 850, y: 800, s: 80, a: 0.85 });
      store.add([stSup, stFxSup, stSupOff, stOutsideSup], { broadcast: false, persist: false });
      const tokSup = makeTok('rw-sup', 100, 800, 0);
      await setTokenBlood(tokSup, 0.8);
      canvas.tokens.placeables = [tokSup];
      await engine.step({ dtWorldSec: 3600 });
      check(
        byId(stSup.i)?.a === 0.85 &&
        getTokenBlood(tokSup) === 0.8 &&
        byId(stFxSup.i)?.a === 0.85 &&
        !byId(stSupOff.i) &&
        !byId(stOutsideSup.i),
        `rain-wash-suppress-weather: suppressWeather(${byId(stSup.i)?.a}, tok=${getTokenBlood(tokSup)}) и fxmaster.suppressSceneParticles(${byId(stFxSup.i)?.a}) защищают от дождя, disabled(${byId(stSupOff.i)?.a ?? 'removed'}) и улица(${byId(stOutsideSup.i)?.a ?? 'removed'}) смыты`
      );

      // 7) FXMaster v14 scene effects: levels, darkness activation, density scaling, lightning storm, non-rain exclusions
      rainScene.weather = '';
      rainScene.regions = [];
      rainScene.levels = new Map([['lvlGround', { id: 'lvlGround' }], ['lvlRoof', { id: 'lvlRoof' }]]);
      rainScene.environment = { darknessLevel: 0.2 };
      // 7a) Level-scoped FXMaster rain (only on lvlRoof) + darkness window mismatch
      rainScene.flags = {
        fxmaster: {
          effects: {
            core_rain: {
              type: 'rain',
              options: {
                density: 0.4,
                levels: ['lvlRoof'],
                darknessActivationEnabled: true,
                darknessActivationRange: { min: 0.6, max: 1.0 }
              }
            }
          }
        }
      };
      engine.resetScene();
      const fxDayInt = engine.rainIntensityAt(100, 100, 0, { levelId: 'lvlRoof' }); // darkness 0.2 outside [0.6..1.0] -> 0
      rainScene.environment.darknessLevel = 0.8;
      const fxNightGround = engine.rainIntensityAt(100, 100, 0, { levelId: 'lvlGround' }); // wrong level -> 0
      const fxNightRoof = engine.rainIntensityAt(100, 100, 0, { levelId: 'lvlRoof' });     // matches level & darkness -> ~1.01

      // 7b) Density scaling (drizzle vs downpour) and lightning filter storm upgrade
      rainScene.flags = {
        fxmaster: {
          effects: { apiPreset_drizzle_p0: { type: 'rain', options: { density: 0.04 } } }
        }
      };
      const fxDrizzle = engine.rainIntensityAt(100, 100, 0, { levelId: 'lvlGround' });
      rainScene.flags = {
        fxmaster: {
          effects: { core_rain: { type: 'rain', options: { density: 0.35 } } },
          filters: { core_lightning: { type: 'lightning', options: {} } }
        }
      };
      const fxLightningStorm = engine.rainIntensityAt(100, 100, 0, { levelId: 'lvlGround' });

      // 7c) Non-rain FXMaster effects (sandstorm, duststorm, meteor-shower, blood-rain) must NOT wash blood
      rainScene.flags = {
        fxmaster: {
          effects: {
            core_sandstorm: { type: 'sandstorm', options: { density: 0.8 } },
            apiPreset_meteor_shower_p0: { type: 'meteor-shower', options: { density: 0.6 } },
            'apiPreset_blood-rain_p0': { type: 'rain', options: { density: 0.5, tint: { apply: true, value: '#ff0000' } } }
          },
          filters: {
            core_duststorm: { type: 'duststorm', options: {} }
          }
        }
      };
      const fxNonRain = engine.rainIntensityAt(100, 100, 0, { levelId: 'lvlGround' });

      // 7d) FXMaster region rain + lightning filter behavior -> storm multiplier inside region only
      rainScene.flags = { fxmaster: { effects: {} } };
      rainScene.regions = [{
        id: 'reg-fx-storm',
        behaviors: [
          { disabled: false, type: 'fxmaster.particleEffectsRegion', system: { rain_enabled: true, rain_density: 0.4 } },
          { disabled: false, type: 'fxmaster.filterEffectsRegion', system: { lightning_enabled: true } }
        ],
        polygonTree: { testPoint: (p) => p.x >= 0 && p.x <= 200 && p.y >= 0 && p.y <= 200 }
      }];
      engine.resetScene();
      const fxRegStormIn = engine.rainIntensityAt(50, 50, 0, { levelId: 'lvlGround' });
      const fxRegStormOut = engine.rainIntensityAt(500, 500, 0, { levelId: 'lvlGround' });

      check(
        fxDayInt === 0 &&
        fxNightGround === 0 &&
        fxNightRoof >= 0.95 && fxNightRoof <= 1.1 &&
        fxDrizzle > 0 && fxDrizzle < 0.65 &&
        fxLightningStorm === 1.65 &&
        fxNonRain === 0 &&
        fxRegStormIn === 1.65 &&
        fxRegStormOut === 0,
        `rain-wash-fxmaster-v14: day=${fxDayInt}, ground=${fxNightGround}, roof=${fxNightRoof}, drizzle=${fxDrizzle}, lightning=${fxLightningStorm}, nonRain=${fxNonRain}, regStorm=${fxRegStormIn}/${fxRegStormOut}`
      );

      engine.dispose();
    } finally {
      canvas.scene = prevScene;
      if (canvas.scene) canvas.scene.weather = prevWeather;
      canvas.tiles.placeables = prevTiles;
      canvas.tokens.placeables = prevTokens;
      canvas.primary.foreground = prevPrimaryFg;
      game.users = prevUsers;
      settingsStore.set('bloodRainWash', prevRainWashSetting);
      settingsStore.set('bloodAging', prevAgingSetting);
    }
  }

  // 34. 7-layer snow (L1 frost, L2 0.5 ft, L3..L7 = 1..5 ft) + stainSnowColorAt + Boundless integration helpers
  {
    const sb = await import(`${root}/scripts/blood/snow-bridge.mjs`);
    const bnd = await import(`${root}/scripts/integrations/boundless.mjs`);
    const store7 = new BloodStore(game.scenes.get('scene1'));
    const st7 = store7.createStain({ t: STAIN.SPLAT, x: 500, y: 500, s: 140, a: 0.9, c: '#e8ecf2e0', m: 2, lv: 7 });
    const stOut = store7.createStain({ t: STAIN.SPLAT, x: 900, y: 500, s: 140, a: 0.9, c: '#e8ecf2e0', m: 2, lv: 5 });
    const stBad = store7.createStain({ t: STAIN.SPLAT, x: 100, y: 100, s: 100, a: 0.9, c: '#e8ecf2e0', m: 2, lv: 42 });
    check(
      sb.MAX_SNOW_LEVEL === 7 &&
      st7.lv === 7 &&
      stOut.lv === 5 &&
      stBad.lv === undefined &&
      sb.snowLevelToFeet(2) === 0.5 &&
      sb.snowLevelToFeet(3) === 1 &&
      sb.snowLevelToFeet(7) === 5,
      `snow-7-layers: 7 слоёв до 5 футов валидны (lv7=${st7.lv}, lv5=${stOut.lv}, bad=${stBad.lv}, ft7=${sb.snowLevelToFeet(7)})`
    );

    if (hasPlus) {
    store7.add([st7, stOut], { broadcast: false, persist: false });
    const tintedN = sb.stainSnowColorAt(store7, 500, 500, 150, '#5c8c3ce0', 0.8);
    const st7After = store7.stains.find(s => s.i === st7.i);
    const stOutAfter = store7.stains.find(s => s.i === stOut.i);
    check(
      tintedN === 1 && st7After?.c !== '#e8ecf2e0' && stOutAfter?.c === '#e8ecf2e0',
      `snow-stain-color: stainSnowColorAt окрасил снег в радиусе (${st7After?.c}), не тронув внешний (${stOutAfter?.c})`
    );

    // 34b. 2.5D crown hit-testing for tall lv=7 drifts (step/melt/blast/stain/teleport) + blast clump stain guard + L2 slump preservation
    {
      const { TrailEngine } = await import(`${root}/scripts/blood/trail.mjs`);
      const stCrown = new BloodStore(game.scenes.get('scene1'));
      stCrown.add([stCrown.createStain({ t: STAIN.SPLAT, x: 500, y: 500, s: 120, a: 0.95, c: '#e8ecf2e0', m: 2, lv: 7 })], { broadcast: false, persist: false });
      const lvCrown = sb.snowLevelAt(stCrown, 490, 415, 0);
      const lvBare = sb.snowLevelAt(stCrown, 500, 610, 0);

      const stMelt = new BloodStore(game.scenes.get('scene1'));
      stMelt.add([stMelt.createStain({ t: STAIN.SPLAT, x: 500, y: 500, s: 120, a: 0.95, c: '#e8ecf2e0', m: 2, lv: 7 })], { broadcast: false, persist: false });
      const meltedC = sb.meltSnowAt(stMelt, 490, 415, 45, 1.0, { surface: 0, spawnSteam: false });

      const stTp = new BloodStore(game.scenes.get('scene1'));
      const trTp = new TrailEngine(() => stTp);
      stTp.add([stTp.createStain({ t: STAIN.SPLAT, x: 500, y: 500, s: 120, a: 0.95, c: '#e8ecf2e0', m: 2, lv: 7 })], { broadcast: false, persist: false });
      trTp.snowTeleportDents({ id: 'tp-crown', x: 100, y: 100, width: 1, height: 1, elevation: 0 }, { x: 440, y: 365 }, { teleport: true });
      const tpDents = stTp.stains.filter(s => s.t === STAIN.SMEAR).length;

      check(
        lvCrown === 7 && lvBare === 0 && meltedC === 1 && tpDents >= 1,
        `snow-2.5d-crown: северная крона L7 ловится на lv/melt/teleport (lv=${lvCrown}, bare=${lvBare}, melt=${meltedC}, tp=${tpDents})`
      );

      // Staining L2 snow with slump=1 keeps it at L2 (3D heightfield), while L4 slumps to L3; blast clumps & legacy white SMEAR never become carve trenches
      const stGuard = new BloodStore(game.scenes.get('scene1'));
      const rGuard = new BloodRenderer({ scale: 0.5 });
      const sL2 = stGuard.createStain({ t: STAIN.SPLAT, x: 400, y: 400, s: 140, a: 0.9, c: '#e8ecf2e0', m: 2, lv: 2 });
      const sL4 = stGuard.createStain({ t: STAIN.SPLAT, x: 420, y: 400, s: 140, a: 0.9, c: '#e8ecf2e0', m: 2, lv: 4 });
      const sLegacy = stGuard.createStain({ t: STAIN.SMEAR, x: 410, y: 410, s: 90, a: 0.7, c: '#e8ecf2e0', m: 2 });
      const sCarve = stGuard.createStain({ t: STAIN.SMEAR, x: 405, y: 405, s: 100, a: 0.85, c: '#9aa4b4d0', m: 2 });
      stGuard.add([sL2, sL4, sLegacy, sCarve], { broadcast: false, persist: false });
      sb.stainSnowColorAt(stGuard, 405, 405, 160, '#342c3ae0', 0.7, { surface: 0, slump: 1 });
      const l2After = stGuard.stains.find(s => s.i === sL2.i);
      const l4After = stGuard.stains.find(s => s.i === sL4.i);
      const legAfter = stGuard.stains.find(s => s.i === sLegacy.i);
      const carveAfter = stGuard.stains.find(s => s.i === sCarve.i);
      check(
        l2After?.lv === 2 && l2After.c !== '#e8ecf2e0' &&
        l4After?.lv === 3 &&
        legAfter && !rGuard._isSnowCarveStain(legAfter) &&
        carveAfter?.c === '#9aa4b4d0',
        `snow-stain-guards: L2 сохранён (${l2After?.lv}), L4 просел (${l4After?.lv}), legacy-SMEAR не стал carve (t=${legAfter?.t}), траншея не перекрасилась (${carveAfter?.c})`
      );

      // Multi-level v14 isolation for snowLevelAt
      const prevLvl = canvas.level;
      try {
        const stLvl = new BloodStore(game.scenes.get('scene1'));
        stLvl.add([
          stLvl.createStain({ t: STAIN.SPLAT, x: 300, y: 300, s: 130, a: 0.92, c: '#e8ecf2e0', m: 2, lv: 6, lvl: 'lvlA' }),
          stLvl.createStain({ t: STAIN.SPLAT, x: 300, y: 300, s: 130, a: 0.92, c: '#e8ecf2e0', m: 2, lv: 2, lvl: 'lvlB' })
        ], { broadcast: false, persist: false });
        canvas.level = { id: 'lvlA', elevation: { bottom: 0, top: 10 } };
        const lvA = sb.snowLevelAt(stLvl, 300, 300, 0);
        canvas.level = { id: 'lvlB', elevation: { bottom: 0, top: 10 } };
        const lvB = sb.snowLevelAt(stLvl, 300, 300, 0);
        check(
          lvA === 6 && lvB === 2,
          `snow-multilevel: snowLevelAt изолирован по уровням v14 (lvlA=${lvA}, lvlB=${lvB})`
        );
      } finally {
        canvas.level = prevLvl;
      }

      // Door snow pile + trample / melt rim / absorbBloodIntoSnow / blastSnowAt carve guards
      const stDoorG = new BloodStore(game.scenes.get('scene1'));
      const dSnow = stDoorG.createStain({ t: STAIN.SPLAT, x: 340, y: 340, s: 120, a: 0.9, c: '#e8ecf2e0', m: 2, lv: 4 });
      stDoorG.add([dSnow], { broadcast: false, persist: false });
      const swG = sb.sweepDoorSnow(stDoorG, { id: 'wDoorG', door: 1, ds: 1, c: [300, 300, 400, 300], animation: { type: 'swing', direction: 1, strength: 1 } }, { ds: 1 }, { prevDs: 0 });
      const doorPileG = stDoorG.stains.find(s => s.i !== dSnow.i && s.m === 2);
      const tMapG = new Map([[doorPileG.i, { stain: doorPileG, hits: 1, tintColor: '#a51414e0' }]]);
      sb.trampleSnowStains(stDoorG, tMapG);
      const pileAfterTrample = stDoorG.stains.find(s => s.i === doorPileG.i);

      const stMeltG = new BloodStore(game.scenes.get('scene1'));
      const legacyPile = stMeltG.createStain({ t: STAIN.SMEAR, x: 378, y: 360, s: 80, a: 0.68, c: '#e8ecf2e0', m: 2 });
      stMeltG.add([legacyPile], { broadcast: false, persist: false });
      sb.meltSnowAt(stMeltG, 300, 360, 60, 0.85, { spawnSteam: false });
      const pileAfterMelt = stMeltG.stains.find(s => s.i === legacyPile.i);

      const stCarveOnly = new BloodStore(game.scenes.get('scene1'));
      stCarveOnly.add([stCarveOnly.createStain({ t: STAIN.SMEAR, x: 300, y: 300, s: 100, a: 0.85, c: '#9aa4b4d0', m: 2 })], { broadcast: false, persist: false });
      const absCarve = sb.absorbBloodIntoSnow(stCarveOnly, 300, 300, 60, 0, '#a51414e0', new Map());
      const blastCarve = sb.blastSnowAt(stCarveOnly, 300, 300, 70, 0.8, null, 0, { proneImprint: true, spawnBurst: false });

      check(
        swG.piled === 1 && doorPileG?.lv === 3 &&
        pileAfterTrample && !rGuard._isSnowCarveStain(pileAfterTrample) &&
        pileAfterMelt && !rGuard._isSnowCarveStain(pileAfterMelt) &&
        absCarve === null && blastCarve === 0 && stCarveOnly.stains.length === 1,
        `snow-door-carve-guards: валик lv=${doorPileG?.lv}, не carve после trample/melt, absorb/blast игнорируют голую траншею`
      );
    }
    }

    const prevBoundless = globalThis.Boundless;
    try {
      globalThis.Boundless = {
        active: true,
        activeLevel: 'L0',
        doorStates: new Map(),
        levelLayers: new Map([['L0', {
          simSectorPx: 500,
          simGrid: 10,
          level: { id: 'L0' },
          spec: {
            sectors: { '1_1': { w: [[520, 500, 520, 700, 1, 1]], d: [] } }
          }
        }]])
      };
      const wallNear = bnd.queryBoundlessWallsNear(550, 600, 80, 'L0');
      const bubble = bnd.getBoundlessSnowBubble({ x0: 0, y0: 0, w: 60000, h: 60000 }, 100);
      const warmTorch = bnd.isWarmHeatLight('#ff9838', 'torch');
      const coldGlow = bnd.isWarmHeatLight('#4488ff', 'pulse');
      check(
        wallNear != null && Math.abs(wallNear.dist - 30) < 0.01 &&
        bubble.w <= 4400 && bubble.h <= 4400 &&
        warmTorch === true && coldGlow === false,
        `snow-boundless-integration: стена dist=${wallNear?.dist}, bubble=${bubble.w}x${bubble.h}, warm=${warmTorch}, cold=${coldGlow}`
      );
    } finally {
      globalThis.Boundless = prevBoundless;
    }

    // 35d. BloodAtlas.bloodSilhouetteData cache + reset (Free + Plus)
    {
      const sil1 = BloodAtlas.bloodSilhouetteData('splat', 0);
      const sil2 = BloodAtlas.bloodSilhouetteData('splat', 0);
      BloodAtlas.reset();
      const sil3 = BloodAtlas.bloodSilhouetteData('splat', 0);
      check(
        sil1.size === 128 && sil1.data instanceof Uint8Array && sil1.data.length === 128 * 128 &&
        sil1 === sil2 && sil3 !== sil1,
        `blood-silhouette-atlas-cache: силуэт 128x128 (len=${sil1.data.length}) кэшируется и очищается при reset()`
      );
    }

    // 35. Blood-on-snow visual & gameplay contracts:
    //     a) absorbBloodIntoSnow + trampleSnowStains tintOnly preserves snowdrift size/alpha/level and hits 2.5D L7 crown
    //     b) bloody soles persist across multiple steps into L1 frost and L4 drifts without shrinking/pink-washing the drift
    //     c) bleeding token moving through snow carves snow tracks via snowOnly footprints while leaving bare ground untouched
    if (hasPlus) {
      const { TrailEngine } = await import(`${root}/scripts/blood/trail.mjs`);
      const { BloodEventHooks } = await import(`${root}/scripts/blood/events.mjs`);

      // 35a. absorbBloodIntoSnow preserves capillary wicking multipliers & hits 2.5D L7 crown without pink-washing base snow
      const stAbs = new BloodStore(game.scenes.get('scene1'));
      const drift7 = stAbs.createStain({ t: STAIN.POOL, x: 500, y: 500, s: 180, a: 0.94, c: '#e8ecf2e0', m: 2, lv: 7 });
      stAbs.add([drift7], { broadcast: false, persist: false });
      const tMap = new Map();
      const absRes = sb.absorbBloodIntoSnow(stAbs, 490, 415, 60, 0, '#9e0c14ff', tMap);
      sb.trampleSnowStains(stAbs, tMap);
      const after7 = stAbs.stains.find(s => s.i === drift7.i);
      check(
        absRes != null &&
        absRes.sizeK > 1 &&
        tMap.size === 0 &&
        after7?.lv === 7 && after7?.s === 180 && after7?.a === 0.94 &&
        after7?.c === '#e8ecf2e0',
        `snow-blood-absorb-no-pinkwash: L7 крона впитала кровь (${absRes?.color}, sizeK=${absRes?.sizeK}), базовый снег остался белым (lv=${after7?.lv}, s=${after7?.s}, a=${after7?.a}, c=${after7?.c})`
      );

      // 35b. Bloody soles walking into L1 frost & L4 snowdrift
      const stSoles = new BloodStore(game.scenes.get('scene1'));
      const trSoles = new TrailEngine(() => stSoles);
      const pool = stSoles.createStain({ t: STAIN.POOL, x: 150, y: 300, s: 120, a: 0.95, c: '#9e0c14ff' });
      const l1 = stSoles.createStain({ t: STAIN.POOL, x: 350, y: 300, s: 180, a: 0.92, c: '#e8ecf2e0', m: 2, lv: 1 });
      const l4 = stSoles.createStain({ t: STAIN.POOL, x: 580, y: 300, s: 200, a: 0.92, c: '#e8ecf2e0', m: 2, lv: 4 });
      stSoles.add([pool, l1, l4], { broadcast: false, persist: false });
      // Step 1: pick up blood on bare ground
      trSoles.footprints({ id: 'tok-sole-snow', x: 50, y: 250, width: 1, height: 1, elevation: 0 }, { x: 160, y: 250 }, {});
      // Step 2: walk from blood across L1 frost into L4 snowdrift
      trSoles.footprints({ id: 'tok-sole-snow', x: 160, y: 250, width: 1, height: 1, elevation: 0 }, { x: 600, y: 250 }, {});
      const bloodySnowCarves = stSoles.stains.filter(s =>
        s.m === 2 && (s.t === STAIN.FOOTPRINT || s.t === STAIN.SMEAR) &&
        s.c && s.c !== '#9aa4b4d0' && s.c !== '#7d92aeb8' && s.c !== '#e8ecf2e0'
      );
      const l4AfterWalk = stSoles.stains.find(s => s.i === l4.i);
      check(
        bloodySnowCarves.length >= 3 &&
        l4AfterWalk?.lv === 4 && l4AfterWalk?.s === 200 && l4AfterWalk?.c === '#e8ecf2e0',
        `snow-bloody-soles-trail: кровавые подошвы оставили ${bloodySnowCarves.length} затухающих кровавых следов/траншей в снегу без порчи L4 (lv=${l4AfterWalk?.lv}, s=${l4AfterWalk?.s})`
      );

      // 35c. Bleeding token moving through snow carves tracks via snowOnly without adding footprints on bare ground
      const stBleed = new BloodStore(game.scenes.get('scene1'));
      const hkBleed = new BloodEventHooks(() => stBleed);
      const bSnow = stBleed.createStain({ t: STAIN.POOL, x: 400, y: 400, s: 240, a: 0.94, c: '#e8ecf2e0', m: 2, lv: 4 });
      stBleed.add([bSnow], { broadcast: false, persist: false });
      const bleedActor35 = { id: 'ba35', type: 'npc', system: { attributes: { hp: { value: 5, max: 50 } } } };
      const bleedDoc = {
        id: 'tok-bleed-snow',
        x: 250, y: 350, width: 1, height: 1, elevation: 0,
        scene: game.scenes.get('scene1'),
        actor: bleedActor35
      };
      bleedDoc.object = { id: 'tok-bleed-snow', center: { x: 300, y: 400 }, actor: bleedActor35, document: bleedDoc };
      hkBleed._onPreUpdateToken(bleedDoc, { x: 460, y: 350 }, {});
      const snowCarvesFromBleed = stBleed.stains.filter(s => s.m === 2 && (s.t === STAIN.SMEAR || s.t === STAIN.FOOTPRINT));
      const bloodDropsFromBleed = stBleed.stains.filter(s => (Number(s.m) || 0) === 0);

      // Move bleeding token far away on bare ground: snowOnly footprints must emit 0 footprints there
      const bareBefore = stBleed.stains.filter(s => s.t === STAIN.FOOTPRINT).length;
      hkBleed._trail.footprints({ id: 'tok-bleed-bare', x: 1800, y: 1800, width: 1, height: 1, elevation: 0 }, { x: 2100, y: 1800 }, {}, { snowOnly: true });
      const bareAfter = stBleed.stains.filter(s => s.t === STAIN.FOOTPRINT).length;
      check(
        snowCarvesFromBleed.length >= 2 && bloodDropsFromBleed.length >= 1 && bareAfter === bareBefore,
        `snow-bleeding-token-carve: кровоточащий токен в L4 оставил траншею (${snowCarvesFromBleed.length}) и кровь (${bloodDropsFromBleed.length}), а snowOnly на голой земле=0`
      );

      // 35e. Repeated combat blood hits on a leveled L5 snowdrift must NOT pink-wash the drift or mutate/replace it
      const stMulti = new BloodStore(game.scenes.get('scene1'));
      const drift5 = stMulti.createStain({ t: STAIN.POOL, x: 600, y: 600, s: 185, a: 0.94, c: '#e8ecf2e0', m: 2, lv: 5 });
      stMulti.add([drift5], { broadcast: false, persist: false });
      let replaceCalls = 0;
      for (let h = 0; h < 10; h++) {
        const tm = new Map();
        const res = sb.absorbBloodIntoSnow(stMulti, 595 + h * 3, 600, 55, 0, '#9e0c14ff', tm);
        if (tm.size > 0) {
          replaceCalls += tm.size;
          sb.trampleSnowStains(stMulti, tm);
        }
        if (h === 0) check(res != null, 'snow-blood-multihit: 1-й удар впитывается');
      }
      const after10 = stMulti.stains.find(s => s.i === drift5.i);
      const c10 = parseColor(after10?.c);
      check(
        replaceCalls === 0 &&
        after10?.lv === 5 && after10?.s === 185 && after10?.a === 0.94 &&
        after10?.c === '#e8ecf2e0' &&
        c10 && Math.abs(c10.r - c10.b) <= 16 && c10.r >= 210,
        `snow-blood-multihit-no-pinkwash: 10 ударов по L5 дали replace=${replaceCalls} (0 сбросов hfCache) и сохранили чистый белый цвет (${after10?.c}, rgb=${c10?.r},${c10?.g},${c10?.b})`
      );
    }

    // 36. M3 Snow Interactions, Spells, Chronology, Sweeps & Brush L10n
    if (hasPlus) {
      const { SNOW_LEVEL, SnowAccumulator, SNOW_BEHAVIOR_TYPE, SNOW_COLOR } = await import(`${root}/plus/scripts/blood/snow.mjs`);
      const { BloodEventHooks } = await import(`${root}/scripts/blood/events.mjs`);
      const { BloodBrush } = await import(`${root}/scripts/blood/brush.mjs`);
      const { undoLastBloodOp } = await import(`${root}/scripts/blood/undo.mjs`);

      // 36a. DRIFT_TOWERING & snowLevelFromNear up to L7
      const scoreDrops6 = Array.from({ length: 36 }, () => ({ m: 2, t: STAIN.DROPLETS, x: 300, y: 300, s: 70, a: 0.85, c: SNOW_COLOR }));
      const scoreDrops7 = Array.from({ length: 44 }, () => ({ m: 2, t: STAIN.DROPLETS, x: 300, y: 300, s: 70, a: 0.85, c: SNOW_COLOR }));
      const lvScore6 = sb.snowLevelFromNear(scoreDrops6, 300, 300, 100, 0);
      const lvScore7 = sb.snowLevelFromNear(scoreDrops7, 300, 300, 100, 0);
      check(
        sb.SNOW_LEVEL.DRIFT_TOWERING === 6 &&
        SNOW_LEVEL.DRIFT_TOWERING === 6 &&
        sb.SNOW_LEVEL_FEET[6] === 4 &&
        lvScore6 === 6 &&
        lvScore7 === 7,
        `snow-m3-levels: DRIFT_TOWERING=${SNOW_LEVEL.DRIFT_TOWERING}, feet[6]=${sb.SNOW_LEVEL_FEET[6]}, byScore L6=${lvScore6}, L7=${lvScore7}`
      );

      // 36b. freezeSnowAt over L5 snow (glaze + blood freeze) + bare ground (L1) + unbounded roof (elev=null)
      const stFreeze = new BloodStore(game.scenes.get('scene1'));
      const snowL5 = stFreeze.createStain({ t: STAIN.SPLAT, x: 400, y: 400, s: 160, a: 0.92, c: SNOW_COLOR, m: 2, lv: 5 });
      const wetBlood = stFreeze.createStain({ t: STAIN.POOL, x: 410, y: 405, s: 80, a: 0.9, c: '#a51414d8', f: 300, g: 1, T: 1200 });
      stFreeze.add([snowL5, wetBlood], { broadcast: false, persist: false });
      const frostOver5 = sb.freezeSnowAt(stFreeze, 400, 400, 90, 0);
      const glazedSnow5 = stFreeze.stains.find(s => s.i === snowL5.i);
      const frozenBlood = stFreeze.stains.find(s => s.i === wetBlood.i);
      const frostBare = sb.freezeSnowAt(stFreeze, 1200, 1200, 70, 0);
      const roofSnow = stFreeze.createStain({ t: STAIN.SPLAT, x: 800, y: 800, s: 140, a: 0.9, c: SNOW_COLOR, m: 2, lv: 4, e: 10 });
      stFreeze.add([roofSnow], { broadcast: false, persist: false });
      const frostRoof = sb.freezeSnowAt(stFreeze, 800, 800, 80, null);
      check(
        frostOver5?.lv === 5 &&
        frostOver5?.i > wetBlood.i &&
        glazedSnow5?.lv === 5 && glazedSnow5?.c !== SNOW_COLOR &&
        frozenBlood && frozenBlood.c !== '#a51414d8' && frozenBlood.T === undefined && frozenBlood.f === undefined && frozenBlood.g === undefined &&
        frostBare?.lv === 1 &&
        frostRoof?.lv === 4 && frostRoof?.e === 10,
        `snow-m3-freeze: L5 glaze lv=${frostOver5?.lv}, frozenBlood=${frozenBlood?.c}, bare=${frostBare?.lv}, roof(null)=lv${frostRoof?.lv}@e${frostRoof?.e}`
      );

      // 36c. blastSnowAt clumps lv >= 2, unbounded AoE blast/cold on roof, and falling status crater (>= 10 ft)
      const stBlast = new BloodStore(game.scenes.get('scene1'));
      const driftBlast = stBlast.createStain({ t: STAIN.SPLAT, x: 500, y: 500, s: 150, a: 0.92, c: SNOW_COLOR, m: 2, lv: 5 });
      const roofBlast = stBlast.createStain({ t: STAIN.SPLAT, x: 950, y: 950, s: 150, a: 0.92, c: SNOW_COLOR, m: 2, lv: 4, e: 10 });
      stBlast.add([driftBlast, roofBlast], { broadcast: false, persist: false });
      sb.blastSnowAt(stBlast, 500, 500, 80, 1.0, null, 0, { spawnBurst: false });
      const clumps = stBlast.stains.filter(s => s.m === 2 && (s.t === STAIN.SPLASH || s.t === STAIN.DROPLETS));
      const hkBlast = new BloodEventHooks(() => stBlast);
      const aoeRoofRes = hkBlast._applyAoESnowEffect(stBlast, [{ x: 950, y: 950, r: 90 }], 'force', null, null);
      const fallRoofSnow = stBlast.createStain({ t: STAIN.SPLAT, x: 1450, y: 1450, s: 150, a: 0.92, c: SNOW_COLOR, m: 2, lv: 3, e: 0 });
      stBlast.add([fallRoofSnow], { broadcast: false, persist: false });
      const fallDoc = {
        id: 'fall-tok',
        x: 1400, y: 1400, width: 1, height: 1, elevation: 25,
        scene: game.scenes.get('scene1'),
        actor: { statuses: new Set(['falling']) }
      };
      hkBlast._onPreUpdateToken(fallDoc, { elevation: 0 }, { fall: true });
      const fallCrater = stBlast.stains.find(s => s.m === 2 && s.t === STAIN.SMEAR && Math.hypot(s.x - 1450, s.y - 1450) < 40);
      check(
        clumps.length >= 2 && clumps.every(c => (c.lv ?? 1) >= SNOW_LEVEL.MEDIUM) &&
        aoeRoofRes >= 1 &&
        Boolean(fallCrater),
        `snow-m3-blast-fall: clumps=${clumps.length}(minLv=${Math.min(...clumps.map(c => c.lv ?? 1))}), roofAoE=${aoeRoofRes}, fallCrater=${Boolean(fallCrater)}`
      );

      // 36d. Single-target lightning single applyBatch + multi-circle lightning rim preservation
      const stLight = new BloodStore(game.scenes.get('scene1'));
      const lRim = stLight.createStain({ t: STAIN.SPLAT, x: 514, y: 400, s: 120, a: 0.85, c: SNOW_COLOR, m: 2, lv: 5 });
      stLight.add([lRim], { broadcast: false, persist: false });
      const hkLight = new BloodEventHooks(() => stLight);
      emitLog.length = 0;
      const lightTok = { id: 'lt-1', center: { x: 400, y: 400 }, document: { id: 'lt-1', width: 1, height: 1, elevation: 0 } };
      hkLight._interactSnowOnDamage(lightTok, 'lightning', 0.6);
      const lightPackets = emitLog.filter(p => p && p.ns === 'blood:apply').length;
      const rimAfterSingle = stLight.stains.find(s => s.i === lRim.i);

      const stLine = new BloodStore(game.scenes.get('scene1'));
      const lineRim = stLine.createStain({ t: STAIN.SPLAT, x: 684, y: 600, s: 120, a: 0.8, c: SNOW_COLOR, m: 2, lv: 4 });
      stLine.add([lineRim], { broadcast: false, persist: false });
      hkLight._applyAoESnowEffect(stLine, [
        { x: 500, y: 600, r: 80 },
        { x: 600, y: 600, r: 80 }
      ], 'lightning', 0, null);
      const lineRimAfter = stLine.stains.find(s => s.i === lineRim.i);
      check(
        lightPackets === 1 &&
        rimAfterSingle && rimAfterSingle.c !== SNOW_COLOR &&
        lineRimAfter && lineRimAfter.lv < 4 && lineRimAfter.c !== SNOW_COLOR,
        `snow-m3-lightning: singlePackets=${lightPackets}, singleRim=${rimAfterSingle?.c}, multiRimLv=${lineRimAfter?.lv}(${lineRimAfter?.c})`
      );

      // 36e. Promoted snow chronology in SnowAccumulator._drain (DROPLETS, SPLAT, POOL + straddling elev) AND BloodBrush + CTRL+Z undo
      const stChrono = new BloodStore(game.scenes.get('scene1'));
      const oldSnow = stChrono.createStain({ t: STAIN.DROPLETS, x: 50, y: 50, s: 95, a: 0.82, c: SNOW_COLOR, m: 2, lv: 1 });
      const oldSplatSnow = stChrono.createStain({ t: STAIN.SPLAT, x: 48, y: 52, s: 110, a: 0.88, c: SNOW_COLOR, m: 2, lv: 2 });
      const oldPoolSnow = stChrono.createStain({ t: STAIN.POOL, x: 52, y: 48, s: 120, a: 0.90, c: SNOW_COLOR, m: 2, lv: 2 });
      const newerBlood = stChrono.createStain({ t: STAIN.POOL, x: 50, y: 50, s: 90, a: 0.92, c: '#a51414d8' });
      stChrono.add([oldSnow, oldSplatSnow, oldPoolSnow, newerBlood], { broadcast: false, persist: false });
      const accChrono = new SnowAccumulator(() => stChrono);
      const prevWeatherChrono = canvas.scene.weather;
      const prevTimeChrono = game.time.worldTime;
      try {
        canvas.scene.weather = 'snow';
        accChrono._state = { t: 0, frac: 0, q: 16, thawFrac: 0, thawQ: 0, lastElapsed: 3600 };
        accChrono._cellDeck = [0, 0];
        accChrono._cellDeckKey = '0,0,2000,2000,20,20';
        accChrono._drain();
        accChrono._cellDeck = [0];
        accChrono._drain();
      } finally {
        canvas.scene.weather = prevWeatherChrono;
        game.time.worldTime = prevTimeChrono;
        accChrono.dispose();
      }
      const oldSnowInStore = stChrono.stains.find(s => s.i === oldSnow.i);
      const oldSplatInStore = stChrono.stains.find(s => s.i === oldSplatSnow.i);
      const oldPoolInStore = stChrono.stains.find(s => s.i === oldPoolSnow.i);
      const promotedInDrain = stChrono.stains.filter(s => s.m === 2 && (s.lv ?? 1) >= 3 && Math.hypot(s.x - 50, s.y - 50) < 10);
      check(
        !oldSnowInStore && !oldSplatInStore && !oldPoolInStore &&
        promotedInDrain.length >= 3 && promotedInDrain.every(s => s.i > newerBlood.i),
        `snow-m3-drain-chrono: oldSnow/Splat/Pool retired, promoted(${promotedInDrain.map(s => `${s.i}:lv${s.lv}`).join(',')}) > blood(${newerBlood.i})`
      );

      // Straddling roof-edge cell: ground L1 drop (e=0) must NOT be promoted to roof cellMaxLv (e=20)
      const stStraddle = new BloodStore(game.scenes.get('scene1'));
      const groundDrop = stStraddle.createStain({ t: STAIN.DROPLETS, x: 25, y: 50, s: 80, a: 0.85, c: SNOW_COLOR, m: 2, lv: 1, e: 0 });
      const roofDrops = Array.from({ length: 10 }, (_, k) =>
        stStraddle.createStain({ t: STAIN.DROPLETS, x: 75 + (k % 2) * 5, y: 40 + k * 2, s: 80, a: 0.85, c: SNOW_COLOR, m: 2, lv: 4, e: 20, tid: 'straddleRoof' })
      );
      stStraddle.add([groundDrop, ...roofDrops], { broadcast: false, persist: false });
      const prevTilesStraddle = canvas.tiles.placeables;
      const accStraddle = new SnowAccumulator(() => stStraddle);
      try {
        canvas.tiles.placeables = [{
          document: { id: 'straddleRoof', x: 50, y: 0, width: 100, height: 100, elevation: 20, alpha: 1, texture: { alphaThreshold: 0 } },
          bounds: { contains: (px, py) => px >= 50 && px <= 150 && py >= 0 && py <= 100 }
        }];
        canvas.scene.weather = 'blizzard';
        accStraddle._state = { t: 0, frac: 0, q: 16, thawFrac: 0, thawQ: 0, lastElapsed: 3600 };
        accStraddle._cellDeck = [0];
        accStraddle._cellDeckKey = '0,0,2000,2000,20,20';
        accStraddle._drain();
      } finally {
        canvas.tiles.placeables = prevTilesStraddle;
        canvas.scene.weather = prevWeatherChrono;
        game.time.worldTime = prevTimeChrono;
        accStraddle.dispose();
      }
      const groundSnowAfter = stStraddle.stains.filter(s => s.m === 2 && Math.abs((s.e ?? 0) - 0) < 0.5);
      check(
        groundSnowAfter.length >= 1 && groundSnowAfter.every(s => (s.lv ?? 1) === 1),
        `snow-m3-drain-straddle: ground snow stayed at lv=1 (got ${JSON.stringify(groundSnowAfter.map(s => ({ lv: s.lv, e: s.e })))})`
      );

      // Straddling cell cross-elevation order regression (dIdx=0 on non-center elev, dIdx=1 on cellCheckSurfE):
      // center surface with 1 existing + 1 new drop (total 2 < 3) must stay at lv=1 in both roof-center and ground-center orientations
      const runStraddleCrossElev = (roofRect, existingOpts) => {
        const stCross = new BloodStore(game.scenes.get('scene1'));
        stCross.add([stCross.createStain({
          t: STAIN.DROPLETS, x: 50, y: 50, s: 80, a: 0.85, c: SNOW_COLOR, m: 2, lv: 1, ...existingOpts
        })], { broadcast: false, persist: false });
        const prevTilesCross = canvas.tiles.placeables;
        const prevRandCross = Math.random;
        const accCross = new SnowAccumulator(() => stCross);
        try {
          Math.random = () => 0.5;
          canvas.tiles.placeables = [{
            document: { id: 'crossRoof', ...roofRect, elevation: 20, alpha: 1, texture: { alphaThreshold: 0 } },
            bounds: {
              contains: (px, py) =>
                px >= roofRect.x && px <= roofRect.x + roofRect.width &&
                py >= roofRect.y && py <= roofRect.y + roofRect.height
            }
          }];
          canvas.scene.weather = 'snow';
          accCross._state = { t: 0, frac: 0, q: 2, thawFrac: 0, thawQ: 0, lastElapsed: 3600 };
          accCross._cellDeck = [0];
          accCross._cellDeckKey = '0,0,2000,2000,20,20';
          accCross._drain();
        } finally {
          Math.random = prevRandCross;
          canvas.tiles.placeables = prevTilesCross;
          canvas.scene.weather = prevWeatherChrono;
          game.time.worldTime = prevTimeChrono;
          accCross.dispose();
        }
        const roofSt = stCross.stains.filter(s => s.m === 2 && Math.abs((s.e ?? 0) - 20) < 0.5);
        const groundSt = stCross.stains.filter(s => s.m === 2 && Math.abs((s.e ?? 0) - 0) < 0.5);
        return { roofSt, groundSt };
      };
      const crossRoofCenter = runStraddleCrossElev({ x: 0, y: 25, width: 100, height: 75 }, { e: 20, tid: 'crossRoof' });
      const crossGroundCenter = runStraddleCrossElev({ x: 0, y: 0, width: 100, height: 35 }, { e: 0 });
      check(
        crossRoofCenter.groundSt.length === 1 &&
        crossRoofCenter.roofSt.length === 2 &&
        crossRoofCenter.roofSt.every(s => (s.lv ?? 1) === 1) &&
        crossRoofCenter.groundSt.every(s => (s.lv ?? 1) === 1) &&
        crossGroundCenter.roofSt.length === 1 &&
        crossGroundCenter.groundSt.length === 2 &&
        crossGroundCenter.groundSt.every(s => (s.lv ?? 1) === 1) &&
        crossGroundCenter.roofSt.every(s => (s.lv ?? 1) === 1),
        `snow-m3-drain-straddle-cross-elev: roofCenter(r=${crossRoofCenter.roofSt.map(s => s.lv)}, g=${crossRoofCenter.groundSt.map(s => s.lv)}), groundCenter(g=${crossGroundCenter.groundSt.map(s => s.lv)}, r=${crossGroundCenter.roofSt.map(s => s.lv)})`
      );

      // P1F: multi-visit same-batch _drain() on straddling 100x100 cell must not inflate cellCheckSurfE via cross-elev drops
      {
        const stRevisitF = new BloodStore(game.scenes.get('scene1'));
        stRevisitF.add([stRevisitF.createStain({
          t: STAIN.DROPLETS, x: 50, y: 50, s: 80, a: 0.85, c: SNOW_COLOR, m: 2, lv: 1, e: 20, tid: 'roofA'
        })], { broadcast: false, persist: false });
        const prevTilesF = canvas.tiles.placeables;
        const prevRandF = Math.random;
        const prevWF = canvas.scene.width;
        const prevHF = canvas.scene.height;
        const accF = new SnowAccumulator(() => stRevisitF);
        try {
          let randCalls = 0;
          Math.random = () => (++randCalls >= 16 ? 0.99 : 0.5);
          canvas.scene.width = 100;
          canvas.scene.height = 100;
          canvas.tiles.placeables = [
            {
              document: { id: 'roofA', x: 40, y: 40, width: 20, height: 20, elevation: 20, alpha: 1, texture: { alphaThreshold: 0 } },
              bounds: { contains: (px, py) => px >= 40 && px <= 60 && py >= 40 && py <= 60 }
            },
            {
              document: { id: 'roofB', x: 10, y: 68, width: 55, height: 15, elevation: 20, alpha: 1, texture: { alphaThreshold: 0 } },
              bounds: { contains: (px, py) => px >= 10 && px <= 65 && py >= 68 && py <= 83 }
            }
          ];
          canvas.scene.weather = 'snow';
          accF._state = { t: 0, frac: 0, q: 4, thawFrac: 0, thawQ: 0, lastElapsed: 86400 };
          accF._drain();
        } finally {
          Math.random = prevRandF;
          canvas.scene.width = prevWF;
          canvas.scene.height = prevHF;
          canvas.tiles.placeables = prevTilesF;
          canvas.scene.weather = prevWeatherChrono;
          game.time.worldTime = prevTimeChrono;
          accF.dispose();
        }
        const roofF = stRevisitF.stains.filter(s => s.m === 2 && Math.abs((s.e ?? 0) - 20) < 0.5);
        const groundF = stRevisitF.stains.filter(s => s.m === 2 && Math.abs((s.e ?? 0) - 0) < 0.5);
        check(
          roofF.length === 2 && roofF.every(s => (s.lv ?? 1) === 1) &&
          groundF.length === 3 && groundF.every(s => (s.lv ?? 1) === 2),
          `revisit-same-cell-no-cross-elev-inflation: roofCount=${roofF.length} roofLvs=${JSON.stringify(roofF.map(s => s.lv))}, groundCount=${groundF.length} groundLvs=${JSON.stringify(groundF.map(s => s.lv))}`
        );
      }

      // P1G: multi-visit same-batch _drain() must not double-count retired/promoted nearCell stains
      {
        const stRevisitG = new BloodStore(game.scenes.get('scene1'));
        stRevisitG.add([
          stRevisitG.createStain({ t: STAIN.DROPLETS, x: 20, y: 20, s: 80, a: 0.85, c: SNOW_COLOR, m: 2, lv: 1, e: 0 }),
          stRevisitG.createStain({ t: STAIN.DROPLETS, x: 30, y: 30, s: 80, a: 0.85, c: SNOW_COLOR, m: 2, lv: 1, e: 0 })
        ], { broadcast: false, persist: false });
        const prevTilesG = canvas.tiles.placeables;
        const prevRandG = Math.random;
        const prevWG = canvas.scene.width;
        const prevHG = canvas.scene.height;
        const accG = new SnowAccumulator(() => stRevisitG);
        try {
          Math.random = () => 0.99;
          canvas.scene.width = 100;
          canvas.scene.height = 100;
          canvas.tiles.placeables = [{
            document: { id: 'roofCenterG', x: 45, y: 45, width: 10, height: 10, elevation: 20, alpha: 1, texture: { alphaThreshold: 0 } },
            bounds: { contains: (px, py) => px >= 45 && px <= 55 && py >= 45 && py <= 55 }
          }];
          canvas.scene.weather = 'snow';
          accG._state = { t: 0, frac: 0, q: 2, thawFrac: 0, thawQ: 0, lastElapsed: 86400 };
          accG._drain();
        } finally {
          Math.random = prevRandG;
          canvas.scene.width = prevWG;
          canvas.scene.height = prevHG;
          canvas.tiles.placeables = prevTilesG;
          canvas.scene.weather = prevWeatherChrono;
          game.time.worldTime = prevTimeChrono;
          accG.dispose();
        }
        const groundG = stRevisitG.stains.filter(s => s.m === 2 && Math.abs((s.e ?? 0) - 0) < 0.5);
        check(
          groundG.length === 4 && groundG.every(s => (s.lv ?? 1) === 2),
          `revisit-noncenter-no-double-count-promoted: groundCount=${groundG.length}, groundLvs=${JSON.stringify(groundG.map(s => s.lv))}`
        );

        // Center-surface revisit after Visit 1 promotion must preserve promoted count/lv (no undercount)
        const stRevisitCenter = new BloodStore(game.scenes.get('scene1'));
        stRevisitCenter.add([
          stRevisitCenter.createStain({ t: STAIN.DROPLETS, x: 20, y: 20, s: 80, a: 0.85, c: SNOW_COLOR, m: 2, lv: 1, e: 0 }),
          stRevisitCenter.createStain({ t: STAIN.DROPLETS, x: 30, y: 30, s: 80, a: 0.85, c: SNOW_COLOR, m: 2, lv: 1, e: 0 })
        ], { broadcast: false, persist: false });
        const accC = new SnowAccumulator(() => stRevisitCenter);
        try {
          Math.random = () => 0.5;
          canvas.scene.width = 100;
          canvas.scene.height = 100;
          canvas.tiles.placeables = [];
          canvas.scene.weather = 'snow';
          accC._state = { t: 0, frac: 0, q: 2, thawFrac: 0, thawQ: 0, lastElapsed: 86400 };
          accC._drain();
        } finally {
          Math.random = prevRandG;
          canvas.scene.width = prevWG;
          canvas.scene.height = prevHG;
          canvas.tiles.placeables = prevTilesG;
          canvas.scene.weather = prevWeatherChrono;
          game.time.worldTime = prevTimeChrono;
          accC.dispose();
        }
        const groundC = stRevisitCenter.stains.filter(s => s.m === 2 && Math.abs((s.e ?? 0) - 0) < 0.5);
        check(
          groundC.length === 4 && groundC.every(s => (s.lv ?? 1) === 2),
          `revisit-center-promoted-no-undercount: groundCount=${groundC.length}, groundLvs=${JSON.stringify(groundC.map(s => s.lv))}`
        );
      }

      // BloodBrush promotion + CTRL+Z undo
      const { wireBloodUndo, resetBloodUndo } = await import(`${root}/scripts/blood/undo.mjs`);
      const stBrushChr = new BloodStore(game.scenes.get('scene1'));
      const rBrushChr = new BloodRenderer({ scale: 0.5 });
      wireBloodUndo(() => ({ store: stBrushChr, renderer: rBrushChr }));
      resetBloodUndo();
      const bOldSnow = stBrushChr.createStain({ t: STAIN.DROPLETS, x: 300, y: 300, s: 110, a: 0.85, c: SNOW_COLOR, m: 2, lv: 1 });
      const bNewBlood = stBrushChr.createStain({ t: STAIN.POOL, x: 300, y: 300, s: 90, a: 0.92, c: '#a51414d8' });
      stBrushChr.add([bOldSnow, bNewBlood], { broadcast: false, persist: false });
      const brChr = new BloodBrush(() => stBrushChr, () => rBrushChr);
      brChr._setParams({ material: 2, size: 120, density: 1, snowDepth: 0, snowSkirt: false });
      brChr._stroke = { lx: 300, ly: 300, travel: 0, defs: [], lastE: null, moved: false };
      brChr._stamp(300, 300, null);
      brChr._endStroke();
      const bOldAfter = stBrushChr.stains.find(s => s.i === bOldSnow.i);
      const bPromoted = stBrushChr.stains.filter(s => s.m === 2 && (s.lv ?? 1) >= 2);
      const promotedOverBlood = bPromoted.length >= 1 && bPromoted.every(s => s.i > bNewBlood.i);
      undoLastBloodOp();
      const bRestored = stBrushChr.stains.find(s => s.i === bOldSnow.i);
      const bPromotedAfterUndo = stBrushChr.stains.filter(s => s.m === 2 && (s.lv ?? 1) >= 2);
      check(
        !bOldAfter && promotedOverBlood &&
        bRestored?.lv === 1 && bPromotedAfterUndo.length === 0,
        `snow-m3-brush-chrono-undo: oldSnow(${bOldSnow.i})->promoted>${bNewBlood.i}, CTRL+Z restored lv=${bRestored?.lv}`
      );

      // 36f. _thawSweep priority & _clearingSweep behavior (empty fast-exit, mock bounds fallback, footprints preserved)
      const stSweep = new BloodStore(game.scenes.get('scene1'));
      const accSweep = new SnowAccumulator(() => stSweep);
      const emptyThaw = accSweep._thawSweep(stSweep, { thawQ: 10, thawFrac: 0 });
      const sThick = stSweep.createStain({ t: STAIN.SPLAT, x: 100, y: 100, s: 100, a: 0.9, c: SNOW_COLOR, m: 2, lv: 3 });
      const sThin = stSweep.createStain({ t: STAIN.DROPLETS, x: 120, y: 100, s: 60, a: 0.3, c: SNOW_COLOR, m: 2, lv: 1 });
      const sFp = stSweep.createStain({ t: STAIN.FOOTPRINT, x: 130, y: 100, s: 45, a: 0.7, c: '#9aa4b4d0', m: 2 });
      stSweep.add([sThick, sThin, sFp], { broadcast: false, persist: false });
      const thawSt = { thawQ: 2, thawFrac: 0 };
      const thawCnt = accSweep._thawSweep(stSweep, thawSt);
      const hasFpAfterThaw = stSweep.stains.some(s => s.i === sFp.i);
      const hasThinAfterThaw = stSweep.stains.some(s => s.i === sThin.i);
      const hasThickAfterThaw = stSweep.stains.some(s => s.i === sThick.i);

      const prevRegionsSweep = canvas.scene.regions;
      try {
        canvas.scene.regions = [{
          behaviors: [{ disabled: false, type: SNOW_BEHAVIOR_TYPE, system: { mode: 'clearing' } }],
          polygonTree: { testPoint: (p) => p.x >= 50 && p.x <= 250 && p.y >= 50 && p.y <= 250 }
        }];
        accSweep._regionsCache = null;
        const sFp2 = stSweep.createStain({ t: STAIN.FOOTPRINT, x: 130, y: 100, s: 45, a: 0.7, c: '#9aa4b4d0', m: 2 });
        stSweep.add([sFp2], { broadcast: false, persist: false });
        const clearedCnt = accSweep._clearingSweep(stSweep);
        const fpPreserved = stSweep.stains.some(s => s.i === sFp2.i);
        const thickCleared = !stSweep.stains.some(s => s.i === sThick.i);
        check(
          emptyThaw === 0 && thawCnt === 2 &&
          !hasFpAfterThaw && !hasThinAfterThaw && hasThickAfterThaw &&
          clearedCnt === 1 && fpPreserved && thickCleared,
          `snow-m3-sweeps: thaw(empty=${emptyThaw}, cnt=${thawCnt}, thickLeft=${hasThickAfterThaw}), clearing(cnt=${clearedCnt}, fpKept=${fpPreserved})`
        );
      } finally {
        canvas.scene.regions = prevRegionsSweep;
        accSweep.dispose();
      }

      // 36g. BloodBrush L10n badge formatting (depthBadgeFmt, depthBadgeFrostFmt, elevBadgeFmt, sizeBadgeFmt)
      const prevI18nEntries = [
        ['showstopper.blood.hud.depthBadgeFmt', strings.get('showstopper.blood.hud.depthBadgeFmt')],
        ['showstopper.blood.hud.depthBadgeFrostFmt', strings.get('showstopper.blood.hud.depthBadgeFrostFmt')],
        ['showstopper.blood.hud.elevBadgeFmt', strings.get('showstopper.blood.hud.elevBadgeFmt')],
        ['showstopper.blood.hud.sizeBadgeFmt', strings.get('showstopper.blood.hud.sizeBadgeFmt')],
        ['showstopper.blood.hud.snowDepth.auto', strings.get('showstopper.blood.hud.snowDepth.auto')]
      ];
      try {
        strings.set('showstopper.blood.hud.depthBadgeFmt', '{feet} фт (L{level})');
        strings.set('showstopper.blood.hud.depthBadgeFrostFmt', 'Иней (L{level})');
        strings.set('showstopper.blood.hud.elevBadgeFmt', 'В {value}');
        strings.set('showstopper.blood.hud.sizeBadgeFmt', 'Р {value}');
        strings.set('showstopper.blood.hud.snowDepth.auto', '+1');
        const stL10n = new BloodStore(game.scenes.get('scene1'));
        const brL10n = new BloodBrush(() => stL10n, () => new BloodRenderer({ scale: 0.5 }));
        const badgeText = [];
        brL10n._elevTag = {
          textContent: '',
          classList: { add: () => badgeText.push(brL10n._elevTag.textContent), remove: () => {} }
        };
        brL10n._flashElevTag(5);
        brL10n._flashSizeTag(160);
        const frostLbl = brL10n._formatDepthBadge(1);
        const deepLbl = brL10n._formatDepthBadge(6);
        strings.delete('showstopper.blood.hud.depthBadgeFmt');
        strings.delete('showstopper.blood.hud.depthBadgeFrostFmt');
        const neutralFrost = brL10n._formatDepthBadge(1);
        const neutralDeep = brL10n._formatDepthBadge(6);
        check(
          badgeText[0] === 'В 5' &&
          badgeText[1] === 'Р 160' &&
          frostLbl === 'Иней (L1)' &&
          deepLbl === '4 фт (L6)' &&
          neutralFrost === 'L1' &&
          neutralDeep === '4 (L6)',
          `snow-m3-brush-l10n: elev="${badgeText[0]}", size="${badgeText[1]}", L1="${frostLbl}", L6="${deepLbl}", neutral=("${neutralFrost}", "${neutralDeep}")`
        );
      } finally {
        for (const [k, v] of prevI18nEntries) {
          if (v === undefined) strings.delete(k);
          else strings.set(k, v);
        }
      }

      // 36h. Multi-stamp burySnowTracksAt + CTRL+Z restores original alpha (not half-buried intermediate)
      {
        const { wireBloodUndo, resetBloodUndo } = await import(`${root}/scripts/blood/undo.mjs`);
        const stBuryUndo = new BloodStore(game.scenes.get('scene1'));
        const rBuryUndo = new BloodRenderer({ scale: 0.5 });
        wireBloodUndo(() => ({ store: stBuryUndo, renderer: rBuryUndo }));
        resetBloodUndo();
        const origTrench = stBuryUndo.createStain({ t: STAIN.SMEAR, x: 400, y: 400, s: 80, a: 0.65, c: '#9aa4b4d0', m: 2, lv: 2 });
        stBuryUndo.add([origTrench], { broadcast: false, persist: false });
        const brBury = new BloodBrush(() => stBuryUndo, () => rBuryUndo);
        brBury._setParams({ material: 2, size: 120, density: 1, snowDepth: 2, snowSkirt: false });
        brBury._stroke = { lx: 400, ly: 400, travel: 0, defs: [], lastE: null, moved: true };
        brBury._stamp(400, 400, null);
        const midTrench = stBuryUndo.stains.find(s => s.i === origTrench.i);
        brBury._stamp(400, 400, null);
        const afterSecondStamp = stBuryUndo.stains.find(s => s.i === origTrench.i);
        brBury._endStroke();
        undoLastBloodOp();
        const afterUndoTrench = stBuryUndo.stains.find(s => s.i === origTrench.i);
        check(
          midTrench && midTrench.a < 0.65 &&
          !afterSecondStamp &&
          afterUndoTrench && Math.abs(afterUndoTrench.a - 0.65) < 1e-6,
          `snow-m3-brush-bury-undo: midA=${midTrench?.a}, removed=${!afterSecondStamp}, restoredA=${afterUndoTrench?.a}`
        );
      }

      // 36i. Wingbeat downdraft on takeoff/landing from elevated snowy roof (e=20, levelBase=0)
      {
        const stWing = new BloodStore(game.scenes.get('scene1'));
        const roofSnowWing = stWing.createStain({ t: STAIN.SPLAT, x: 750, y: 750, s: 140, a: 0.92, c: SNOW_COLOR, m: 2, lv: 4, e: 20, tid: 'wingRoof' });
        stWing.add([roofSnowWing], { broadcast: false, persist: false });
        const prevTilesWing = canvas.tiles.placeables;
        try {
          canvas.tiles.placeables = [{
            document: { id: 'wingRoof', x: 600, y: 600, width: 300, height: 300, elevation: 20, alpha: 1, texture: { alphaThreshold: 0 } },
            bounds: { contains: (px, py) => px >= 600 && px <= 900 && py >= 600 && py <= 900 }
          }];
          const hkWing = new BloodEventHooks(() => stWing);
          const flyDoc = { id: 'fly-roof', x: 700, y: 700, width: 1, height: 1, elevation: 20, movementAction: 'fly', scene: game.scenes.get('scene1') };
          hkWing._onPreUpdateToken(flyDoc, { elevation: 26 }, { action: 'fly' });
          const wingClumps = stWing.stains.filter(s => s.m === 2 && (s.t === STAIN.SPLASH || s.t === STAIN.DROPLETS) && Math.abs((s.e ?? 0) - 20) < 0.5);
          check(
            wingClumps.length >= 1,
            `snow-m3-wingbeat-elevated-roof: wingClumps=${wingClumps.length} at e=20`
          );
        } finally {
          canvas.tiles.placeables = prevTilesWing;
        }
      }
    }
  }
}

// 37. Boundless integration upgrades & legacy immersion negative guard (Free + Plus)
{
  const bnd = await import(`${root}/scripts/integrations/boundless.mjs`);
  const prevBoundless = globalThis.Boundless;
  const prevTokensPlaceables = canvas.tokens.placeables;
  const prevScreen = canvas.app.screen;
  const prevPivot = { ...canvas.stage.pivot };
  try {
    canvas.app.screen = { width: 1920, height: 1080 };
    canvas.stage.pivot = { x: 600, y: 600 };
      const ovSpecRotated = { cx: 1000, cy: 1000, w: 200, h: 100, rot: 45, roof: true, walls: [], elevation: 20 };
      const chunkLoaded = new Map([['0_0', {
        data: {
          overlays: { ov_rot: ovSpecRotated },
          sectors: {
            '1_1': {
              o: ['ov_rot'],
              w: [[500, 500, 500, 700, 20, 20, 20, 20, 0, { animation: { type: 'slide' } }]],
              d: [[600, 600, 700, 600, 1, 0, { animation: { type: 'swirl', double: true } }]],
              l: [[550, 550, 20, 10, '#ff8833', 0.8, 'torch', 12, { hidden: false }]]
            }
          }
        }
      }]]);
      globalThis.Boundless = {
        active: true,
        doorStates: new Map(),
        chunkStreamer: {
          states: new Map([['L0', {
            layer: { simSectorPx: 500, simGrid: 10, level: { id: 'L0' }, spec: { simSectorPx: 500, simGrid: 10 } },
            loaded: chunkLoaded
          }]])
        },
        resolveVirtualWall: (lid, kind, sk, idx, raw) => {
          if (kind === 'w' && idx === 0) {
            return { c: [raw[0], raw[1], raw[2], raw[3]], door: 1, ds: 0, animation: raw[9]?.animation };
          }
          if (kind === 'd' && idx === 0) {
            return { c: [raw[0], raw[1], raw[2], raw[3]], door: raw[4], ds: raw[5], animation: raw[6]?.animation };
          }
          return null;
        }
      };
      canvas.tokens.placeables = [{
        center: { x: 1000, y: 1000 },
        controlled: false,
        document: { hidden: false, hasPlayerOwner: true },
        get actor() { throw new Error('must not touch actor.hasPlayerOwner when document.hasPlayerOwner is defined'); }
      }];
      const underRotCover = bnd.isBoundlessPointUnderCover(1000, 1000, 0, 'L0');
      const surfRotRoof = bnd.boundlessSurfaceAt(1000, 1000, Number.POSITIVE_INFINITY, 'L0');
      const warmLights = bnd.queryBoundlessWarmLights('L0');
      const doorDocD = bnd.resolveBoundlessDoorWallDoc('L0::1_1_0');
      const doorDocW = bnd.resolveBoundlessDoorWallDoc('L0::1_1_w0');
      const wallHit = bnd.queryBoundlessWallsNear(525, 600, 80, 'L0');
      const bubble = bnd.getBoundlessSnowBubble({ x0: 0, y0: 0, w: 60000, h: 60000 }, 100);
      check(
        bnd.isBoundlessActive() === true &&
        underRotCover === true &&
        surfRotRoof?.e === 20 &&
        warmLights.length === 1 && warmLights[0].elev === 12 &&
        doorDocD?.animation?.type === 'swirl' &&
        doorDocW?.door === 1 && doorDocW?.animation?.type === 'slide' &&
        wallHit != null && Math.abs(wallHit.dist - 25) < 0.01 &&
        bubble.isBubble === true,
        `boundless-m3: active=true, rotCover=${underRotCover}, roofE=${surfRotRoof?.e}, lightElev=${warmLights[0]?.elev}, door=${doorDocD?.animation?.type}, wDoor=${doorDocW?.animation?.type}, wallDist=${wallHit?.dist}`
      );

      // 37b. layer.chunkStreamer.activeSectors fallback, dynamicLights level-filter+dedup, and open-field 0 overlay scan
      let overlayGetterCalls = 0;
      const openFieldOv = {
        x: 5000, y: 5000, w: 300, h: 300, elevation: 20,
        get roof() { overlayGetterCalls++; return true; }
      };
      globalThis.Boundless = {
        active: true,
        doorStates: new Map([['L0::1_1_0', 0]]),
        dynamicLights: new Map([
          ['lvlB::0_0_0', { active: true, x: 500, y: 500, data: { level: 'lvlB', x: 500, y: 500, bright: 150, color: '#ff8822', animation: { type: 'torch' }, elevation: 26 } }],
          ['L0::1_1_0', { active: true, x: 550, y: 550, data: { level: 'L0', x: 550, y: 550, bright: 150, color: '#ff8822', animation: { type: 'torch' }, elevation: 12 } }]
        ]),
        levelLayers: new Map([['L0', {
          simSectorPx: 500, simGrid: 10, level: { id: 'L0' },
          spec: { overlays: [openFieldOv] },
          chunkStreamer: {
            activeSectors: new Map([
              ['1_1', {
                o: [],
                w: [[520, 500, 520, 700, 1, 1]],
                d: [[600, 600, 700, 600, 1, 0, { animation: { type: 'swing' } }]],
                l: [[550, 550, 20, 10, '#ff8833', 0.8, 'torch', 12, { hidden: false }]]
              }]
            ])
          }
        }]])
      };
      const activeSecWall = bnd.queryBoundlessWallsNear(550, 600, 80, 'L0');
      const activeSecDoor = bnd.resolveBoundlessDoorWallDoc('L0::1_1_0');
      const dedupWarm = bnd.queryBoundlessWarmLights('L0');
      const prevLevelNullTest = canvas.level;
      let nullLevelWarm = [];
      let nullLevelNoLidWarm = [];
      try {
        canvas.level = null;
        nullLevelWarm = bnd.queryBoundlessWarmLights(null);
        const layerL0 = globalThis.Boundless.levelLayers.get('L0');
        const prevLayerLevel = layerL0.level;
        layerL0.level = null;
        nullLevelNoLidWarm = bnd.queryBoundlessWarmLights(null);
        layerL0.level = prevLayerLevel;
      } finally {
        canvas.level = prevLevelNullTest;
      }

      globalThis.Boundless = {
        active: true,
        levelLayers: new Map([['L0', {
          simSectorPx: 500, simGrid: 20, level: { id: 'L0' },
          spec: {
            sectors: { '2_2': { w: [], d: [], l: [], o: [] } },
            overlays: { ovFar: openFieldOv }
          }
        }]])
      };
      const openSurf = bnd.boundlessSurfaceAt(1200, 1200, Number.POSITIVE_INFINITY, 'L0');
      const openCover = bnd.isBoundlessPointUnderCover(1200, 1200, 0, 'L0');
      check(
        activeSecWall != null && Math.abs(activeSecWall.dist - 30) < 0.01 &&
        activeSecDoor?.animation?.type === 'swing' &&
        dedupWarm.length === 1 && dedupWarm[0].elev === 12 && dedupWarm[0].lvl === 'L0' &&
        nullLevelWarm.length === 1 && nullLevelWarm[0].elev === 12 && nullLevelWarm[0].lvl === 'L0' &&
        nullLevelNoLidWarm.length === 1 && nullLevelNoLidWarm[0].elev === 12 && nullLevelNoLidWarm[0].lvl === 'L0' &&
        openSurf === null && openCover === false && overlayGetterCalls === 0,
        `boundless-m3-fixes: activeSecWall=${activeSecWall?.dist}, activeSecDoor=${Boolean(activeSecDoor)}, warmCount=${dedupWarm.length}, nullLevelWarm=${nullLevelWarm.length}/${nullLevelNoLidWarm.length}, overlayScans=${overlayGetterCalls}`
      );
    } finally {
      globalThis.Boundless = prevBoundless;
      canvas.tokens.placeables = prevTokensPlaceables;
      canvas.app.screen = prevScreen;
      canvas.stage.pivot = prevPivot;
    }

    // Negative guard: legacy immersion marker must not appear in production modules
    const { readFileSync } = await import('node:fs');
    const prodFiles = [
      'scripts/blood/events.mts',
      'scripts/blood/trail.mts',
      'scripts/blood/brush.mts',
      'scripts/blood/hud.mts',
      'scripts/blood/snow-bridge.mts',
      'scripts/integrations/boundless.mts',
      ...(hasPlus ? ['plus/scripts/blood/snow.mjs'] : [])
    ];
    const bannedImmersionTag = ['snow', 'immersion'].join('-');
    const immersionHits = prodFiles.filter(rel => readFileSync(path.join(rootDir, rel), 'utf8').includes(bannedImmersionTag));
    check(
      immersionHits.length === 0,
      `legacy-immersion-absent: 0 совпадений в продакшн-файлах (hits=${immersionHits.length})`
    );

    // Brush cursor ring tracks camera zoom via canvasPan and pointermove (shows real world size)
    {
      const { BloodBrush: ZoomBrush } = await import(`${root}/scripts/blood/brush.mjs`);
      const prevHooksOn = Hooks.on;
      const prevHooksOff = Hooks.off;
      const prevScaleX = canvas.stage.scale.x;
      const prevSize = settingsStore.get('bloodBrushSize');
      const prevWinAdd = window.addEventListener;
      const prevWinRem = window.removeEventListener;
      const prevDocAdd = document.addEventListener;
      const prevDocRem = document.removeEventListener;
      const prevViewAdd = canvas.app.view.addEventListener;
      const prevViewRem = canvas.app.view.removeEventListener;
      const panHooks = new Set();
      Hooks.on = (ev, fn) => { if (ev === 'canvasPan') panHooks.add(fn); };
      Hooks.off = (ev, fn) => { if (ev === 'canvasPan') panHooks.delete(fn); };
      window.addEventListener = () => {};
      window.removeEventListener = () => {};
      document.addEventListener = () => {};
      document.removeEventListener = () => {};
      canvas.app.view.addEventListener = () => {};
      canvas.app.view.removeEventListener = () => {};
      try {
        settingsStore.set('bloodBrushSize', 120);
        canvas.stage.scale.x = 1;
        const zb = new ZoomBrush(() => null, () => null);
        zb.active = true;
        zb._ring = { style: {}, classList: { toggle: () => {} }, remove: () => {} };
        zb._installListeners();
        zb._updateRingSize();
        const at1x = zb._ring.style.width;
        check(panHooks.size === 1 && at1x === '120px', `brush-ring-zoom: старт 1x → ${at1x}`);

        canvas.stage.scale.x = 0.5;
        for (const fn of panHooks) fn();
        check(zb._ring.style.width === '60px' && zb._ring.style.height === '60px',
          `brush-ring-zoom: отдаление 0.5x через canvasPan → ${zb._ring.style.width}`);

        canvas.stage.scale.x = 2;
        for (const fn of panHooks) fn();
        check(zb._ring.style.width === '240px' && zb._ring.style.height === '240px',
          `brush-ring-zoom: приближение 2x через canvasPan → ${zb._ring.style.width}`);

        // Direct scale mutation without canvasPan still syncs on pointer move
        canvas.stage.scale.x = 1.5;
        zb._moveRing({ clientX: 300, clientY: 200 });
        check(zb._ring.style.width === '180px' && zb._ring.style.left === '300px' && zb._ring.style.top === '200px',
          `brush-ring-zoom: sync при движении курсора 1.5x → ${zb._ring.style.width} @ (${zb._ring.style.left}, ${zb._ring.style.top})`);

        zb._removeListeners();
        zb._destroyRing();
        check(panHooks.size === 0, 'brush-ring-zoom: canvasPan отписывается при выходе');
      } finally {
        Hooks.on = prevHooksOn;
        Hooks.off = prevHooksOff;
        canvas.stage.scale.x = prevScaleX;
        settingsStore.set('bloodBrushSize', prevSize);
        window.addEventListener = prevWinAdd;
        window.removeEventListener = prevWinRem;
        document.addEventListener = prevDocAdd;
        document.removeEventListener = prevDocRem;
        canvas.app.view.addEventListener = prevViewAdd;
        canvas.app.view.removeEventListener = prevViewRem;
      }
    }

    // Zero-lag erase optimizations: delta-only brush erase, O(M) batch _sorted compaction,
    // no-op flush skip on already-removed IDs, and localized dirtyRect / canvas reuse on tile overlays
    {
      const { BloodBrush: EraseBrush } = await import(`${root}/scripts/blood/brush.mjs`);
      const eStore = new BloodStore(game.scenes.get('scene1'));
      const eRend = new BloodRenderer({ scale: 0.5 });
      eStore.setRenderer(eRend);

      // (a) Delta-only brush erase: re-sweeping the same spot must make 0 removeStains calls
      const sA = eStore.createStain({ x: 100, y: 100, s: 60 });
      const sB = eStore.createStain({ x: 110, y: 100, s: 60 });
      const sC = eStore.createStain({ x: 260, y: 100, s: 60 });
      eStore.add([sA, sB, sC], { broadcast: false, persist: false });
      eRend.flush();
      const rmCalls = [];
      const origRm = eRend.removeStains.bind(eRend);
      eRend.removeStains = (ids, opts) => {
        rmCalls.push([...ids]);
        return origRm(ids, opts);
      };
      const eb = new EraseBrush(() => eStore, () => eRend);
      eb.active = true;
      eb.mode = 'erase';
      settingsStore.set('bloodBrushSize', 120);
      eb._erase(105, 100, { force: true });
      eb._erase(105, 100, { force: true }); // same spot: already in _eraseIds -> 0 calls
      eb._erase(260, 100, { force: true }); // new spot: only sC, NOT [sA, sB, sC]
      check(
        rmCalls.length === 2 && rmCalls[0].length === 2 && rmCalls[1].length === 1 && rmCalls[1][0] === sC.i,
        `erase-perf: кисть шлёт только дельту freshIds (${JSON.stringify(rmCalls)})`
      );
      eRend.removeStains = origRm;
      eRend.flush();
      // Flushing erase removals to store must not re-schedule renderer flush for already-removed IDs
      eRend._flushScheduled = false;
      eb._flushEraseRemovals();
      check(
        eStore.count === 0 && eRend._flushScheduled === false,
        'erase-perf: _flushEraseRemovals не планирует повторный flush для уже стёртых ID'
      );

      // (b) Mass removeStains (1500 of 3000 in one chunk): batch _sorted compaction + zero _replacedHold churn
      const bulk = [];
      for (let i = 0; i < 3000; i++) {
        bulk.push(eStore.createStain({ x: 100 + (i % 40) * 18, y: 100 + Math.floor(i / 40) * 10, s: 40 }));
      }
      eStore.add(bulk, { broadcast: false, persist: false });
      eRend.flush();
      const killHalf = bulk.filter((_, idx) => idx % 2 === 0).map(s => s.i);
      const tBulk0 = performance.now();
      eStore.remove(killHalf, { broadcast: false, persist: false });
      const bulkMs = performance.now() - tBulk0;
      const sortedAfter = eRend._sorted.get('0|0,0') ?? [];
      let strictlySorted = sortedAfter.length === 1500;
      for (let i = 1; i < sortedAfter.length && strictlySorted; i++) {
        if (sortedAfter[i].i <= sortedAfter[i - 1].i) strictlySorted = false;
      }
      check(
        strictlySorted && eRend._replacedHold.size === 0 && bulkMs < 200,
        `erase-perf: массовое удаление 1500/3000 — batch _sorted OK (${sortedAfter.length}), hold=0, ${bulkMs.toFixed(1)} ms`
      );
      eRend.destroy();

      // (c) Tile overlay erase: localized dirtyRect redraw reuses canvas/sprite & clips _maskOverlay
      const savedTiles = canvas.tiles.placeables;
      const ovStore = new BloodStore(game.scenes.get('scene1'));
      const ovRend = new BloodRenderer({ scale: 0.5 });
      ovStore.setRenderer(ovRend);
      const ovMesh = new FakeObservable();
      ovMesh.width = 1200; ovMesh.height = 1200;
      ovMesh.anchor = { x: 0.5, y: 0.5 };
      ovMesh.scale = { x: 1, y: 1 };
      ovMesh.texture = { uuid: 'erase-ov-tex', width: 1200, height: 1200, orig: { width: 1200, height: 1200 }, frame: { x: 0, y: 0 }, baseTexture: { resource: { source: new FakeCanvas(1200, 1200) } } };
      const ovTile = {
        visible: true,
        document: { id: 'eraseOvTile', hidden: false, x: 600, y: 600, width: 1200, height: 1200, elevation: 10, alpha: 1 },
        mesh: ovMesh,
        bounds: { contains: (x, y) => x >= 0 && x <= 1200 && y >= 0 && y <= 1200 }
      };
      const maskClips = [];
      const origOvMask = ovRend._maskOverlay.bind(ovRend);
      ovRend._maskOverlay = (rec, mesh, clip) => {
        maskClips.push(clip);
        return origOvMask(rec, mesh, clip);
      };
      try {
        canvas.tiles.placeables = [ovTile];
        const o1 = ovStore.createStain({ x: 120, y: 120, s: 60, e: 10, tid: 'eraseOvTile' });
        const o2 = ovStore.createStain({ x: 1080, y: 1080, s: 60, e: 10, tid: 'eraseOvTile' });
        ovStore.add([o1, o2], { broadcast: false, persist: false });
        ovRend.flush();
        const recBefore = ovRend._overlays.get('eraseOvTile');
        const cvBefore = recBefore?.canvas;
        const sprBefore = recBefore?.sprite;
        ovStore.remove([o1.i], { broadcast: false, persist: false });
        ovRend.flush();
        const recAfter = ovRend._overlays.get('eraseOvTile');
        check(
          recAfter === recBefore && recAfter.canvas === cvBefore && recAfter.sprite === sprBefore &&
          maskClips.length === 2 && maskClips[0] == null && maskClips[1] != null && maskClips[1].w < cvBefore.width,
          `erase-perf: оверлей тайла стирается через localized dirtyRect без пересоздания canvas/sprite (clip=${JSON.stringify(maskClips[1])})`
        );
      } finally {
        canvas.tiles.placeables = savedTiles;
        ovRend.destroy();
      }
    }

    // Frustum culling at macro zoom-out on Boundless: blood & snow chunks stay visible at zoom < 0.11
    // and small chunk sets (<= 4) recover renderable state when panned back into view
    {
      const cRend = new BloodRenderer({ scale: 0.5 });
      const prevBoundless = globalThis.Boundless;
      const prevScaleX = canvas.stage.scale.x;
      const prevScaleY = canvas.stage.scale.y;
      try {
        for (let i = 0; i < 6; i++) {
          cRend.chunks.set(`0|${i},0`, { sprite: { position: { x: i * 1024, y: 0 }, renderable: true } });
        }
        canvas.stage.scale.x = 0.05;
        canvas.stage.scale.y = 0.05;
        globalThis.Boundless = {
          active: true,
          levelLayers: new Map([['L0', {}]]),
          getViewportWorldRect: () => ({ x0: 0, y0: 0, x1: 3500, y1: 3500 })
        };
        cRend._cullChunks();
        const inView = [0, 1, 2, 3].every(i => cRend.chunks.get(`0|${i},0`).sprite.renderable === true);
        const outView = [4, 5].every(i => cRend.chunks.get(`0|${i},0`).sprite.renderable === false);
        check(
          inView && outView,
          `chunk-cull-macro-zoom: на Boundless при zoom=0.05 чанки в кадре видны (in=${inView}, out=${outView})`
        );

        // Shrink to <= 4 chunks and pan back to chunk 4..5: renderable must restore to true
        for (let i = 0; i < 4; i++) cRend.chunks.delete(`0|${i},0`);
        globalThis.Boundless.getViewportWorldRect = () => ({ x0: 4000, y0: 0, x1: 7000, y1: 2000 });
        cRend._cullChunks();
        const recovered = [4, 5].every(i => cRend.chunks.get(`0|${i},0`).sprite.renderable === true);
        check(
          recovered,
          `chunk-cull-small-set: при <= 4 чанках возврат в кадр восстанавливает renderable=true (${recovered})`
        );
      } finally {
        globalThis.Boundless = prevBoundless;
        canvas.stage.scale.x = prevScaleX;
        canvas.stage.scale.y = prevScaleY;
        cRend.destroy();
      }
    }

    // DoF macro fade is normalized by gridSize (screen px per cell), not raw stage scale
    {
      const { computeElevationPerspective } = await import(`${root}/scripts/animations/token-movement.mjs`);
      const dof200Mid = computeElevationPerspective(0, 60, { gridSize: 200, gridDistance: 5, tokenSize: 200, hoverBlend: 0, cameraScale: 0.15 });
      const dof200Far = computeElevationPerspective(0, 60, { gridSize: 200, gridDistance: 5, tokenSize: 200, hoverBlend: 0, cameraScale: 0.05 });
      const dof100Far = computeElevationPerspective(0, 60, { gridSize: 100, gridDistance: 5, tokenSize: 100, hoverBlend: 0, cameraScale: 0.10 });
      check(
        dof200Mid.dofBlurPx > 0.22 && dof200Mid.dofBlurPx < 0.5 && dof200Far.dofBlurPx === 0 && dof100Far.dofBlurPx === 0,
        `dof-macro-ppi: 200PPI@0.15=${dof200Mid.dofBlurPx.toFixed(2)}, 200PPI@0.05=${dof200Far.dofBlurPx.toFixed(2)}, 100PPI@0.10=${dof100Far.dofBlurPx.toFixed(2)}`
      );
    }

    // Bloodless damage types: fire/cold/lightning/poison/psychic/radiant/force/thunder suppress
    // hit splats, death pools, token blood coat, and blood trails/drips while mixed bloody hits
    // (e.g. flaming sword slashing+fire) still bleed.
    {
      const {
        BloodEventHooks,
        DEFAULT_NO_BLOOD_TYPES,
        isBloodlessDamage,
        parseNoBloodTypes
      } = await import(`${root}/scripts/blood/events.mjs`);
      const { isBleeding, woundDepth, resetBloodlessWounds } = await import(`${root}/scripts/blood/vitals.mjs`);
      const { getTokenBlood, clearTokenBlood, computeHitBloodGain } = await import(`${root}/scripts/blood/bloodied.mjs`);

      const defaultNoBlood = ['fire', 'cold', 'lightning', 'poison', 'psychic', 'radiant', 'force', 'thunder'];
      const defaultBloody = ['slashing', 'piercing', 'bludgeoning', 'acid', 'necrotic'];
      const pf2eBloodless = ['mental', 'electricity', 'sonic', 'vitality', 'positive', 'frost', 'heat'];

      check(
        defaultNoBlood.every(t => isBloodlessDamage(t)) &&
        defaultBloody.every(t => !isBloodlessDamage(t)) &&
        pf2eBloodless.every(t => isBloodlessDamage(t)) &&
        !isBloodlessDamage('void'),
        'bloodless-types: дефолтный список (8 D&D + PF2e алиасы) и 5 кровных типов классифицируются корректно'
      );

      check(
        !isBloodlessDamage(['slashing', 'fire']) &&
        !isBloodlessDamage(['piercing', 'poison']) &&
        !isBloodlessDamage(['fire', 'acid']) &&
        isBloodlessDamage(['fire', 'radiant']) &&
        !isBloodlessDamage([]) &&
        !isBloodlessDamage(null) &&
        computeHitBloodGain(0.8, true, 0) === 0,
        'bloodless-mixed: смешанный урон с физикой/кислотой/некротикой кровит, чисто стихийный блокируется, unknown кровит'
      );

      check(
        parseNoBloodTypes('fire, necrotic').has('necrotic') &&
        !isBloodlessDamage('fire', parseNoBloodTypes('')),
        'bloodless-custom: парсер кастомного списка и пустого списка работает корректно'
      );

      const scene = canvas.scene ?? game.scenes.get('scene1');
      const prevNoBlood = settingsStore.get('bloodNoBloodTypes');
      const prevBloodied = settingsStore.get('bloodBloodied');
      const prevTokens = canvas.tokens.placeables;
      const storeBl = new BloodStore(scene);
      const hooksBl = new BloodEventHooks(() => storeBl);
      try {
        settingsStore.set('bloodNoBloodTypes', DEFAULT_NO_BLOOD_TYPES);
        settingsStore.set('bloodBloodied', true);
        resetBloodlessWounds();

        const bag = {};
        const actor = {
          id: 'act-bl-1',
          uuid: 'Actor.act-bl-1',
          documentName: 'Actor',
          system: { attributes: { hp: { value: 100, max: 100 }, death: { failure: 0 } } },
          flags: bag,
          getFlag(s, k) { return bag[s]?.[k]; },
          async setFlag(s, k, v) { bag[s] = { ...(bag[s] ?? {}), [k]: v }; },
          async unsetFlag(s, k) { if (bag[s]) delete bag[s][k]; },
          getActiveTokens() { return [token]; }
        };
        const doc = {
          id: 'tok-bl-1',
          uuid: 'Scene.s1.Token.tok-bl-1',
          documentName: 'Token',
          scene,
          parent: scene,
          actor,
          actorLink: true,
          x: 200,
          y: 200,
          width: 1,
          height: 1,
          elevation: 0,
          hidden: false,
          flags: bag,
          getFlag(s, k) { return bag[s]?.[k]; }
        };
        const token = {
          id: 'tok-bl-1',
          w: 100,
          h: 100,
          center: { x: 250, y: 250 },
          visible: true,
          actor,
          document: doc
        };
        doc.object = token;
        canvas.tokens.placeables = [token];

        // 1) Pure fire hit crossing below threshold: no blood coat, no hit timer/stains, no bleeding trail/depth
        hooksBl._onPreUpdateActor(actor);
        hooksBl._recordDamageTypes(token.id, ['fire']);
        actor.system.attributes.hp.value = 20;
        hooksBl._onUpdateActor(actor, { system: { attributes: { hp: { value: 20 } } } });
        check(
          hooksBl._hitTimers.size === 0 &&
          storeBl.stains.length === 0 &&
          getTokenBlood(token) === 0 &&
          !isBleeding(token) &&
          woundDepth(token) === 0,
          `bloodless-fire-hit: огонь 100->20 не даёт брызг/крови на токене/следа (timers=${hooksBl._hitTimers.size}, stains=${storeBl.stains.length}, coat=${getTokenBlood(token)}, bleed=${isBleeding(token)})`
        );

        // 2) Direct _spawnHit with psychic produces zero stains
        hooksBl._spawnHit(token, 0.9, true, null, 'psychic');
        check(
          storeBl.stains.length === 0,
          `bloodless-spawn-psychic: _spawnHit с psychic не создаёт пятен (stains=${storeBl.stains.length})`
        );

        // 3) Killing blow with cold + death save failure while bloodless: no death pool
        hooksBl._onPreUpdateActor(actor);
        hooksBl._recordDamageTypes(token.id, ['cold']);
        actor.system.attributes.hp.value = 0;
        hooksBl._onUpdateActor(actor, { system: { attributes: { hp: { value: 0 } } } });
        hooksBl._onPreUpdateActor(actor);
        actor.system.attributes.death.failure = 1;
        hooksBl._onUpdateActor(actor, { system: { attributes: { death: { failure: 1 } } } });
        check(
          hooksBl._hitTimers.size === 0 && storeBl.stains.length === 0 && getTokenBlood(token) === 0,
          `bloodless-death-cold: смерть от холода и провал спасброска от смерти не создают лужу крови (stains=${storeBl.stains.length}, coat=${getTokenBlood(token)})`
        );

        // 4) Flaming sword (slashing + fire) DOES produce blood coat, stains, and enables bleeding
        actor.system.attributes.hp.value = 100;
        actor.system.attributes.death.failure = 0;
        hooksBl._onPreUpdateActor(actor);
        hooksBl._onUpdateActor(actor, { system: { attributes: { hp: { value: 100 } } } }); // full heal resets
        hooksBl._onPreUpdateActor(actor);
        hooksBl._recordDamageTypes(token.id, ['fire', 'slashing']);
        actor.system.attributes.hp.value = 30;
        hooksBl._onUpdateActor(actor, { system: { attributes: { hp: { value: 30 } } } });
        const hadTimer = hooksBl._hitTimers.size > 0;
        hooksBl._spawnHit(token, 0.7, false, null, ['fire', 'slashing']);
        check(
          hadTimer && storeBl.stains.length > 0 && getTokenBlood(token) > 0 && isBleeding(token),
          `bloodless-flaming-sword: slashing+fire пускает кровь и пачкает токен (timer=${hadTimer}, stains=${storeBl.stains.length}, coat=${getTokenBlood(token).toFixed(2)}, bleed=${isBleeding(token)})`
        );

        // 5) Manual splat ignores stale bloodless damage type on token
        storeBl.clear();
        hooksBl._recordDamageTypes(token.id, ['fire']);
        hooksBl.splat(token, { impact: 0.6 });
        check(
          storeBl.stains.length > 0,
          `bloodless-manual-splat: ручной splat работает даже сразу после огненного урона (stains=${storeBl.stains.length})`
        );

        // 6) Clearing bloodNoBloodTypes restores blood for fire
        storeBl.clear();
        await clearTokenBlood(token);
        settingsStore.set('bloodNoBloodTypes', '');
        hooksBl._spawnHit(token, 0.6, false, null, 'fire');
        check(
          storeBl.stains.length > 0,
          `bloodless-empty-setting: пустая настройка bloodNoBloodTypes разрешает кровь от огня (stains=${storeBl.stains.length})`
        );
      } finally {
        hooksBl.dispose();
        canvas.tokens.placeables = prevTokens;
        if (prevNoBlood === undefined) settingsStore.delete('bloodNoBloodTypes');
        else settingsStore.set('bloodNoBloodTypes', prevNoBlood);
        if (prevBloodied === undefined) settingsStore.delete('bloodBloodied');
        else settingsStore.set('bloodBloodied', prevBloodied);
      }
    }

    // --- Collateral blood splash onto nearby tokens ---
    {
      const { BloodEventHooks, DEFAULT_NO_BLOOD_TYPES } = await import(`${root}/scripts/blood/events.mjs`);
      const { getTokenBlood, getTokenBloodColor, clearTokenBlood, TOKEN_BLOOD_COLOR_FLAG, TOKEN_BLOOD_SEED_FLAG } = await import(`${root}/scripts/blood/bloodied.mjs`);
      const { parseColor } = await import(`${root}/scripts/blood/colors.mjs`);

      const scene = canvas.scene ?? game.scenes.get('scene1');
      const prevTokens = canvas.tokens.placeables;
      const prevWallsObj = canvas.walls;
      const prevRegions = scene.regions;
      const prevNearby = settingsStore.get('bloodNearbySplash');
      const prevBloodied = settingsStore.get('bloodBloodied');
      const prevBackSplash = settingsStore.get('bloodBackSplash');
      const prevWallsBlock = settingsStore.get('bloodWallsBlock');
      const prevNoBlood = settingsStore.get('bloodNoBloodTypes');
      const prevViolence = settingsStore.get('bloodViolence');

      const makeTok = (id, cx, cy, { linked = false, elev = 0, level = 'lvl1', hidden = false, bloodColor = null, bloodDisabled = false } = {}) => {
        const actorBag = {};
        const docBag = {};
        if (bloodColor) docBag.showstopper = { ...(docBag.showstopper ?? {}), bloodColor };
        if (bloodDisabled) docBag.showstopper = { ...(docBag.showstopper ?? {}), bloodDisabled: true };
        const actor = {
          id: `act-${id}`,
          uuid: `Actor.act-${id}`,
          documentName: 'Actor',
          system: { attributes: { hp: { value: 40, max: 40 } } },
          flags: actorBag,
          getFlag(s, k) { return actorBag[s]?.[k]; },
          async setFlag(s, k, v) { actorBag[s] = { ...(actorBag[s] ?? {}), [k]: v }; },
          async unsetFlag(s, k) { if (actorBag[s]) delete actorBag[s][k]; },
          getActiveTokens() { return [tok]; }
        };
        const doc = {
          id,
          uuid: `Scene.s1.Token.${id}`,
          documentName: 'Token',
          scene,
          parent: scene,
          actor,
          actorLink: linked,
          x: cx - 50,
          y: cy - 50,
          width: 1,
          height: 1,
          elevation: elev,
          level,
          hidden,
          flags: docBag,
          getFlag(s, k) { return docBag[s]?.[k]; },
          async setFlag(s, k, v) { docBag[s] = { ...(docBag[s] ?? {}), [k]: v }; },
          async unsetFlag(s, k) { if (docBag[s]) delete docBag[s][k]; }
        };
        const tok = {
          id,
          w: 100,
          h: 100,
          center: { x: cx, y: cy },
          visible: !hidden,
          actor,
          document: doc
        };
        doc.object = tok;
        return tok;
      };

      const storeCol = new BloodStore(scene);
      const hooksCol = new BloodEventHooks(() => storeCol);
      try {
        settingsStore.set('bloodNearbySplash', true);
        settingsStore.set('bloodBloodied', true);
        settingsStore.set('bloodBackSplash', true);
        settingsStore.set('bloodWallsBlock', true);
        settingsStore.set('bloodNoBloodTypes', DEFAULT_NO_BLOOD_TYPES);
        settingsStore.set('bloodViolence', 3);
        canvas.walls = { placeables: [] };
        scene.regions = [];

        // Victim at (500, 500), attacker at (400, 500) -> spray flies toward +X (600, 500)
        const victim = makeTok('col-victim', 500, 500, { bloodColor: '#a81016d9' });
        const attacker = makeTok('col-attacker', 400, 500, { linked: true });
        const behind = makeTok('col-behind', 600, 500);
        const side = makeTok('col-side', 500, 620);
        const farAway = makeTok('col-far', 1000, 500);
        const flying = makeTok('col-fly', 560, 500, { elev: 20 });
        const otherLvl = makeTok('col-lvl2', 560, 500, { level: 'lvl2' });
        const hiddenTok = makeTok('col-hidden', 560, 500, { hidden: true });
        const golem = makeTok('col-golem', 500, 400, { bloodDisabled: true });

        canvas.tokens.placeables = [victim, attacker, behind, side, farAway, flying, otherLvl, hiddenTok, golem];

        // 1) Killing blow splashes nearby tokens with directionality, back-splash, golem staining, and isolation
        hooksCol._spawnHit(victim, 0.7, true, attacker.center, ['slashing']);
        const bBehind = getTokenBlood(behind);
        const bAttacker = getTokenBlood(attacker);
        const bSide = getTokenBlood(side);
        const bGolem = getTokenBlood(golem);
        const bFar = getTokenBlood(farAway);
        const bFly = getTokenBlood(flying);
        const bLvl2 = getTokenBlood(otherLvl);
        const bHidden = getTokenBlood(hiddenTok);
        check(
          bBehind > 0.15 &&
          bBehind <= 0.26 &&
          bAttacker > 0.10 &&
          bAttacker <= 0.22 &&
          bSide > 0 &&
          bBehind > bSide &&
          bGolem > 0 &&
          bGolem <= 0.20 &&
          getTokenBloodColor(golem) === '#a81016d9' &&
          bFar === 0 &&
          bFly === 0 &&
          bLvl2 === 0 &&
          bHidden === 0,
          `collateral-kill: за спиной(${bBehind.toFixed(2)}) > сбоку(${bSide.toFixed(2)}), атакующий(${bAttacker.toFixed(2)}), голем(${bGolem.toFixed(2)}), умеренно и без перелива; дальний/полёт/этаж/скрытый чисты`
        );

        // 2) Foreign blood color (green fey) + color mixing with subsequent red kill + wash reset
        const feyVictim = makeTok('col-fey', 500, 500, { bloodColor: '#88db38d6' });
        const warrior = makeTok('col-warrior', 600, 500, { linked: true });
        canvas.tokens.placeables = [feyVictim, warrior];
        hooksCol._spawnHit(feyVictim, 0.6, true, null, ['slashing']);
        const afterFeyLevel = getTokenBlood(warrior);
        const afterFeyColor = getTokenBloodColor(warrior);
        const feyRgb = parseColor(afterFeyColor);

        const humanVictim = makeTok('col-human', 500, 500, { bloodColor: '#a81016d9' });
        canvas.tokens.placeables = [humanVictim, warrior];
        hooksCol._spawnHit(humanVictim, 0.6, true, null, ['slashing']);
        const afterMixLevel = getTokenBlood(warrior);
        const afterMixColor = getTokenBloodColor(warrior);
        const mixRgb = parseColor(afterMixColor);

        await clearTokenBlood(warrior);
        const afterWashLevel = getTokenBlood(warrior);
        const afterWashColor = getTokenBloodColor(warrior);
        const afterWashSeed = warrior.actor.getFlag('showstopper', TOKEN_BLOOD_SEED_FLAG);
        const afterWashColorFlag = warrior.actor.getFlag('showstopper', TOKEN_BLOOD_COLOR_FLAG);
        check(
          afterFeyLevel > 0 &&
          afterFeyColor === '#88db38d6' &&
          feyRgb.g > feyRgb.r &&
          afterMixLevel > afterFeyLevel &&
          afterMixColor !== afterFeyColor &&
          mixRgb.r > feyRgb.r &&
          mixRgb.g < feyRgb.g &&
          afterWashLevel === 0 &&
          afterWashColor === null &&
          afterWashSeed === undefined &&
          afterWashColorFlag === undefined,
          `collateral-color: зелёный(${afterFeyColor}) -> смешанный(${afterMixColor}), смывка чистит всё (level=${afterWashLevel}, color=${afterWashColor})`
        );

        // 3) Walls & doors block splash; open doors and non-blocking walls let spray pass
        const wVictim = makeTok('col-w-v', 500, 500, { bloodColor: '#a81016d9' });
        const behindWall = makeTok('col-w-wall', 600, 500);
        const behindClosedDoor = makeTok('col-w-cdoor', 400, 500);
        const behindOpenDoor = makeTok('col-w-odoor', 500, 600);
        const behindCurtain = makeTok('col-w-curtain', 500, 400);
        canvas.tokens.placeables = [wVictim, behindWall, behindClosedDoor, behindOpenDoor, behindCurtain];
        canvas.walls.placeables = [
          { document: { c: [550, 450, 550, 550], move: 20, door: 0, ds: 0 } },
          { document: { c: [450, 450, 450, 550], move: 20, door: 1, ds: 0 } },
          { document: { c: [450, 550, 550, 550], move: 20, door: 1, ds: 1 } },
          { document: { c: [450, 450, 550, 450], move: 0, door: 0, ds: 0 } }
        ];
        hooksCol._spawnHit(wVictim, 0.8, true, null, ['slashing']);
        check(
          getTokenBlood(behindWall) === 0 &&
          getTokenBlood(behindClosedDoor) === 0 &&
          getTokenBlood(behindOpenDoor) > 0 &&
          getTokenBlood(behindCurtain) > 0,
          `collateral-walls: стена(${getTokenBlood(behindWall)}) и закрытая дверь(${getTokenBlood(behindClosedDoor)}) блокируют, открытая дверь(${getTokenBlood(behindOpenDoor).toFixed(2)}) и нематериальная стена(${getTokenBlood(behindCurtain).toFixed(2)}) пропускают`
        );
        canvas.walls.placeables = [];

        // 4) Bloodless damage (fire) does NOT splash nearby tokens
        const fireVictim = makeTok('col-fire-v', 500, 500);
        const fireBystander = makeTok('col-fire-b', 580, 500);
        canvas.tokens.placeables = [fireVictim, fireBystander];
        hooksCol._spawnHit(fireVictim, 1.0, true, null, ['fire']);
        check(
          getTokenBlood(fireBystander) === 0,
          `collateral-bloodless: убийство огнём не пачкает стоящего рядом (${getTokenBlood(fireBystander)})`
        );

        // 5) High-water dedupe + restraint cap across repeated nearby kills
        const ddVictim = makeTok('col-dd-v', 500, 500);
        const ddBystander = makeTok('col-dd-b', 600, 500);
        canvas.tokens.placeables = [ddVictim, ddBystander];
        hooksCol.splashNearbyTokens(ddVictim, { impact: 0.15, dead: false, sprayAngle: 0 }); // light scratch: ignored
        const afterScratch = getTokenBlood(ddBystander);
        hooksCol.splashNearbyTokens(ddVictim, { impact: 0.4, dead: false, sprayAngle: 0, maxGain: 0.10 });
        const afterAnim = getTokenBlood(ddBystander);
        hooksCol.splashNearbyTokens(ddVictim, { impact: 0.8, dead: true, sprayAngle: 0 });
        const afterKill = getTokenBlood(ddBystander);
        hooksCol.splashNearbyTokens(ddVictim, { impact: 0.8, dead: true, sprayAngle: 0 });
        const afterDup = getTokenBlood(ddBystander);
        // Six sequential kills around the same bystander must never drench them past collateralCap (~0.42 at violence=3)
        for (let k = 0; k < 6; k++) {
          const kv = makeTok(`col-cap-v-${k}`, 500, 500);
          canvas.tokens.placeables = [kv, ddBystander];
          hooksCol.splashNearbyTokens(kv, { impact: 1.0, dead: true, sprayAngle: 0, dedupe: false });
        }
        const afterMassacre = getTokenBlood(ddBystander);
        check(
          afterScratch === 0 &&
          afterAnim > 0 &&
          afterAnim <= 0.11 &&
          afterKill > afterAnim &&
          afterKill <= 0.26 &&
          afterDup === afterKill &&
          afterMassacre <= 0.43 &&
          afterMassacre > afterKill,
          `collateral-dedupe-and-cap: царапина(${afterScratch}), анимация(${afterAnim.toFixed(2)}) -> убийство(${afterKill.toFixed(2)}), повтор(${afterDup.toFixed(2)}), 6 убийств упёрлись в потолок(${afterMassacre.toFixed(2)})`
        );

        // 6) Setting bloodNearbySplash=false disables collateral splatter
        settingsStore.set('bloodNearbySplash', false);
        const offVictim = makeTok('col-off-v', 500, 500);
        const offBystander = makeTok('col-off-b', 580, 500);
        canvas.tokens.placeables = [offVictim, offBystander];
        hooksCol._spawnHit(offVictim, 0.9, true, null, ['slashing']);
        check(
          getTokenBlood(offBystander) === 0,
          `collateral-toggle: bloodNearbySplash=false отключает брызги на соседей (${getTokenBlood(offBystander)})`
        );

        // 7) Victim with bloodDisabled=true does NOT splash bystanders via splat OR direct splashNearbyTokens
        settingsStore.set('bloodNearbySplash', true);
        const skelVictim = makeTok('col-skel-v', 500, 500, { bloodDisabled: true });
        const skelBystander = makeTok('col-skel-b', 580, 500);
        canvas.tokens.placeables = [skelVictim, skelBystander];
        hooksCol.splat(skelVictim, { impact: 0.9, dead: true });
        const directRes = hooksCol.splashNearbyTokens(skelVictim, { impact: 1.0, dead: true });
        check(
          getTokenBlood(skelBystander) === 0 && directRes.length === 0,
          `collateral-disabled-victim: жертва с bloodDisabled не забрызгивает соседей ни через splat, ни напрямую (${getTokenBlood(skelBystander)}, res=${directRes.length})`
        );

        // 8) Construct/skeleton (bloodDisabled=true) wearing splashed foreign blood IS washed clean by rain
        {
          const { RainWashEngine } = await import(`${root}/scripts/blood/rain-wash.mjs`);
          const { getTokenBlood: gtb } = await import(`${root}/scripts/blood/bloodied.mjs`);
          const bloodVictim = makeTok('col-rw-v', 500, 500, { bloodColor: '#a81016d9' });
          const stainedGolem = makeTok('col-rw-golem', 580, 500, { bloodDisabled: true });
          canvas.tokens.placeables = [bloodVictim, stainedGolem];
          hooksCol._spawnHit(bloodVictim, 0.9, true, null, ['slashing']);
          const beforeRain = gtb(stainedGolem);
          const rw = new RainWashEngine(() => storeCol);
          await rw.step({ dtWorldSec: 3600, weather: { rain: true, storm: false, regionalRain: false } });
          const afterRain = gtb(stainedGolem);
          rw.dispose();
          check(
            beforeRain > 0 && afterRain === 0 && getTokenBloodColor(stainedGolem) === null,
            `collateral-rain-wash-golem: чужая кровь на големе с bloodDisabled смывается дождём (${beforeRain.toFixed(2)} -> ${afterRain}, color=${getTokenBloodColor(stainedGolem)})`
          );
        }

        // 9) One-way wall blocks spray from blocked side and passes from open side; Level object matches string doc.level
        {
          const owSrc = makeTok('col-ow-src', 500, 500, { level: 'lvl1', bloodColor: '#a81016d9' });
          const owEast = makeTok('col-ow-east', 600, 500, { level: 'lvl1' });
          const owWest = makeTok('col-ow-west', 400, 500, { level: 'lvl1' });
          const owOtherLvl = makeTok('col-ow-lvl2', 500, 600, { level: 'lvl2' });
          canvas.tokens.placeables = [owSrc, owEast, owWest, owOtherLvl];
          // Wall going down (550,450)->(550,550): origin (500,500) has orient=(450-500)*(550-500)-(550-500)*(550-500)=-5000 < 0 (RIGHT side)
          // dir=2 (RIGHT) blocks origin on RIGHT side (blocks spray to east); dir=1 (LEFT) allows origin on RIGHT side!
          canvas.walls.placeables = [
            { document: { c: [550, 450, 550, 550], move: 20, door: 0, ds: 0, dir: 2, level: 'lvl1' } },
            // Wall going down (450,450)->(450,550): origin (500,500) has orient=(450-500)*(450-500)-(450-500)*(550-500)=+5000 > 0 (LEFT side)
            // dir=2 (RIGHT) lets origin on LEFT side spray west!
            { document: { c: [450, 450, 450, 550], move: 20, door: 0, ds: 0, dir: 2, level: 'lvl1' } }
          ];
          hooksCol.splashNearbyTokens(owSrc, { impact: 0.9, dead: true, level: { id: 'lvl1' }, dedupe: false });
          check(
            getTokenBlood(owEast) === 0 && getTokenBlood(owWest) > 0 && getTokenBlood(owOtherLvl) === 0,
            `collateral-one-way-and-level-obj: односторонняя стена блокирует с закрытой стороны(${getTokenBlood(owEast)}) и пропускает с открытой(${getTokenBlood(owWest).toFixed(2)}), объект Level изолирует lvl2(${getTokenBlood(owOtherLvl)})`
          );
          canvas.walls.placeables = [];

          // Native Foundry v14 polygonBackends.move.testCollision path
          globalThis.CONFIG = globalThis.CONFIG || {};
          const prevBackends = CONFIG.Canvas?.polygonBackends;
          const nativeSrc = makeTok('col-nat-src', 500, 500, { level: 'lvl1' });
          const nativeBlocked = makeTok('col-nat-blk', 600, 500, { level: 'lvl1' });
          const nativeOpen = makeTok('col-nat-open', 400, 500, { level: 'lvl1' });
          canvas.tokens.placeables = [nativeSrc, nativeBlocked, nativeOpen];
          let nativeCalls = 0;
          CONFIG.Canvas = CONFIG.Canvas ?? {};
          CONFIG.Canvas.polygonBackends = {
            ...(prevBackends ?? {}),
            move: {
              testCollision(a, b, opts) {
                nativeCalls++;
                return opts?.type === 'move' && opts?.mode === 'any' && b.x > a.x;
              }
            }
          };
          try {
            hooksCol.splashNearbyTokens(nativeSrc, { impact: 0.9, dead: true, dedupe: false });
            check(
              nativeCalls >= 2 && getTokenBlood(nativeBlocked) === 0 && getTokenBlood(nativeOpen) > 0,
              `collateral-native-collision: polygonBackends.move.testCollision вызван(${nativeCalls}), заблокированный чист(${getTokenBlood(nativeBlocked)}), открытый забрызган(${getTokenBlood(nativeOpen).toFixed(2)})`
            );
          } finally {
            CONFIG.Canvas.polygonBackends = prevBackends;
          }
        }

        // 10) Concurrent async writes serialize cleanly + setTokenBlood(tok, lvl, { color: null }) resets coat color
        {
          const { setTokenBlood, addTokenBlood } = await import(`${root}/scripts/blood/bloodied.mjs`);
          const raceTok = makeTok('col-race', 500, 500);
          let callIdx = 0;
          raceTok.document.update = async (patch) => {
            const delay = callIdx++ === 0 ? 35 : 5;
            await new Promise((r) => setTimeout(r, delay));
            raceTok.document.flags.showstopper = raceTok.document.flags.showstopper ?? {};
            for (const [k, v] of Object.entries(patch)) {
              const mDel = k.match(/^flags\.showstopper\.-=(.+)$/);
              if (mDel) { delete raceTok.document.flags.showstopper[mDel[1]]; continue; }
              const mSet = k.match(/^flags\.showstopper\.(.+)$/);
              if (mSet) raceTok.document.flags.showstopper[mSet[1]] = v;
            }
          };
          const p1 = addTokenBlood(raceTok, 0.35, { color: '#88db38d6' });
          const p2 = addTokenBlood(raceTok, 0.35, { color: '#a81016d9' });
          await Promise.all([p1, p2]);
          const mixedLvl = getTokenBlood(raceTok);
          const mixedCol = getTokenBloodColor(raceTok);

          // Explicit color: null clears tokenBloodColor while keeping coat level
          await setTokenBlood(raceTok, 0.5, { color: null });
          const afterResetLvl = getTokenBlood(raceTok);
          const afterResetCol = getTokenBloodColor(raceTok);

          // Clear immediately after an in-flight add must not leave stale blood behind
          callIdx = 0;
          const pAdd = addTokenBlood(raceTok, 0.4, { color: '#88db38d6' });
          const pClr = clearTokenBlood(raceTok);
          await Promise.all([pAdd, pClr]);
          const afterRaceClearLvl = getTokenBlood(raceTok);
          const afterRaceClearCol = getTokenBloodColor(raceTok);

          check(
            mixedLvl >= 0.69 &&
            mixedCol !== '#88db38d6' &&
            mixedCol !== '#a81016d9' &&
            mixedCol !== null &&
            afterResetLvl === 0.5 &&
            afterResetCol === null &&
            afterRaceClearLvl === 0 &&
            afterRaceClearCol === null,
            `collateral-concurrent-and-reset: параллельные записи слились(${mixedLvl.toFixed(2)}, ${mixedCol}), color:null сбросил цвет(${afterResetLvl}, ${afterResetCol}), clear после in-flight add очистил(${afterRaceClearLvl}, ${afterRaceClearCol})`
          );
        }
      } finally {
        hooksCol.dispose();
        canvas.tokens.placeables = prevTokens;
        canvas.walls = prevWallsObj;
        scene.regions = prevRegions;
        if (prevNearby === undefined) settingsStore.delete('bloodNearbySplash');
        else settingsStore.set('bloodNearbySplash', prevNearby);
        if (prevBloodied === undefined) settingsStore.delete('bloodBloodied');
        else settingsStore.set('bloodBloodied', prevBloodied);
        if (prevBackSplash === undefined) settingsStore.delete('bloodBackSplash');
        else settingsStore.set('bloodBackSplash', prevBackSplash);
        if (prevWallsBlock === undefined) settingsStore.delete('bloodWallsBlock');
        else settingsStore.set('bloodWallsBlock', prevWallsBlock);
        if (prevNoBlood === undefined) settingsStore.delete('bloodNoBloodTypes');
        else settingsStore.set('bloodNoBloodTypes', prevNoBlood);
        if (prevViolence === undefined) settingsStore.delete('bloodViolence');
        else settingsStore.set('bloodViolence', prevViolence);
      }
    }

    // Brush eraser washes blood off tokens (+ clears soles + CTRL+Z undo, respects snow-only eraseMatOnly)
    {
      const { BloodBrush: TokEraseBrush } = await import(`${root}/scripts/blood/brush.mjs`);
      const { getTokenBlood, getTokenBloodColor, setTokenBlood } = await import(`${root}/scripts/blood/bloodied.mjs`);
      const { wireBloodUndo, undoLastBloodOp, resetBloodUndo } = await import(`${root}/scripts/blood/undo.mjs`);
      const prevTokens = canvas.tokens.placeables;
      const prevSize = settingsStore.get('bloodBrushSize');
      const prevMat = settingsStore.get('bloodBrushMaterial');
      const prevEraseMat = settingsStore.get('bloodBrushEraseMat');
      const teStore = new BloodStore(game.scenes.get('scene1'));
      const teRend = new BloodRenderer({ scale: 0.5 });
      teStore.setRenderer(teRend);
      wireBloodUndo(() => ({ store: teStore, renderer: teRend }));
      resetBloodUndo();
      try {
        const mkTok = (id, x, y) => {
          const flags = {};
          const doc = {
            id, x, y, width: 1, height: 1, elevation: 0, actorLink: false, hidden: false,
            flags,
            getFlag(mod, key) { return flags[mod]?.[key]; },
            async setFlag(mod, key, val) { (flags[mod] ??= {})[key] = val; },
            async unsetFlag(mod, key) { if (flags[mod]) delete flags[mod][key]; }
          };
          return { id, x, y, w: 100, h: 100, center: { x: x + 50, y: y + 50 }, document: doc };
        };
        const tokHit = mkTok('eraseTokHit', 200, 200);
        const tokFar = mkTok('eraseTokFar', 900, 900);
        await setTokenBlood(tokHit, 0.75, { color: '#33aa44d8' });
        await setTokenBlood(tokFar, 0.60, { color: '#a81016d9' });
        canvas.tokens.placeables = [tokHit, tokFar];

        const washedSoles = [];
        const tb = new TokEraseBrush(() => teStore, () => teRend, {
          onTokenWashed: (id) => washedSoles.push(id)
        });
        tb.active = true;
        tb.mode = 'erase';
        settingsStore.set('bloodBrushSize', 120);

        // Snow-only erase mode must NOT wash blood off tokens (Plus snow adapter only; Free clamps material=2 -> 0)
        let keptOnSnowOnly = 0.75;
        if (hasPlus) {
          settingsStore.set('bloodBrushMaterial', 2);
          settingsStore.set('bloodBrushEraseMat', true);
          tb._erase(250, 250, { force: true });
          await new Promise(r => setTimeout(r, 15));
          keptOnSnowOnly = getTokenBlood(tokHit);
        }

        // Standard erase washes tokHit + clears soles, leaves tokFar untouched
        settingsStore.set('bloodBrushMaterial', 0);
        settingsStore.set('bloodBrushEraseMat', false);
        tb._erase(250, 250, { force: true });
        tb._flushEraseRemovals();
        await new Promise(r => setTimeout(r, 15));
        const hitAfterErase = getTokenBlood(tokHit);
        const farAfterErase = getTokenBlood(tokFar);

        // CTRL+Z restores both level and custom blood color on the token
        undoLastBloodOp();
        await new Promise(r => setTimeout(r, 15));
        const hitAfterUndo = getTokenBlood(tokHit);
        const colAfterUndo = getTokenBloodColor(tokHit);

        check(
          keptOnSnowOnly === 0.75 &&
          hitAfterErase === 0 &&
          farAfterErase === 0.60 &&
          washedSoles.includes('eraseTokHit') &&
          !washedSoles.includes('eraseTokFar') &&
          hitAfterUndo === 0.75 &&
          colAfterUndo === '#33aa44d8',
          `brush-erase-token-blood: snowOnly=${keptOnSnowOnly}, erased=${hitAfterErase}, far=${farAfterErase}, soles=${JSON.stringify(washedSoles)}, undo=${hitAfterUndo}/${colAfterUndo}`
        );
      } finally {
        resetBloodUndo();
        teRend.destroy();
        canvas.tokens.placeables = prevTokens;
        if (prevSize === undefined) settingsStore.delete('bloodBrushSize');
        else settingsStore.set('bloodBrushSize', prevSize);
        if (prevMat === undefined) settingsStore.delete('bloodBrushMaterial');
        else settingsStore.set('bloodBrushMaterial', prevMat);
        if (prevEraseMat === undefined) settingsStore.delete('bloodBrushEraseMat');
        else settingsStore.set('bloodBrushEraseMat', prevEraseMat);
      }
    }

    // 14) Animated texture transition (e.g. SUtils Appearance Manager) preserves bloodied coat on targetMesh
    {
      const { installTransitionBloodPatch, setTokenBlood } = await import(`${root}/scripts/blood/bloodied.mjs`);
      const prevRenderer = canvas.app.renderer;
      const prevHooks = globalThis.Hooks;
      const hookMap = new Map();
      let nextHookId = 1;
      globalThis.Hooks = {
        on(name, fn) {
          const id = nextHookId++;
          if (!hookMap.has(name)) hookMap.set(name, new Map());
          hookMap.get(name).set(id, fn);
          return id;
        },
        once(name, fn) { return this.on(name, fn); },
        off(name, id) { hookMap.get(name)?.delete(id); },
        call(name, ...args) { for (const fn of [...(hookMap.get(name)?.values() ?? [])]) fn(...args); }
      };
      const renderedTargets = [];
      canvas.app.renderer = {
        ...(prevRenderer ?? {}),
        resolution: 2,
        render(obj, opts) {
          const coat = obj?.children?.find?.(c => c.name === 'ssWoundCoat') ?? null;
          renderedTargets.push({
            rt: opts?.renderTexture,
            clear: opts?.clear,
            coatVisible: coat?.visible ?? false,
            coatSev: coat?.currentSeverity ?? 0,
            coatScaleX: coat?.scale?.x ?? 0,
            coatFilterRes: coat?.coatFilter?.resolution ?? 0,
            coat
          });
        }
      };

      const makeMesh = (tex) => {
        const m = new FakeObservable();
        m.texture = tex;
        m.anchor = { x: 0, y: 0 };
        m.scale = { x: 1, y: 1 };
        m.paddingX = 0;
        m.paddingY = 0;
        m.filters = [];
        m.destroyed = false;
        m.destroy = () => { m.destroyed = true; m.children = []; };
        return m;
      };

      class FakeTransitionToken {
        constructor(doc, mesh) {
          this.document = doc;
          this.mesh = mesh;
          this.destroyed = false;
          this.hasDynamicRing = Boolean(doc.ring?.enabled);
          this.ring = this.hasDynamicRing ? { textureScaleAdjustment: 1 } : null;
        }
        _prepareAnimation(from, changes, context) {
          const filter = { uniforms: { targetTexture: null, progress: 0 }, enabled: false };
          this.mesh.filters.unshift(filter);
          const targetTex = new FakeTexture();
          targetTex.valid = true;
          targetTex.width = 512;
          targetTex.height = 512;
          targetTex.orig = { width: 512, height: 512 };
          const rt = { valid: true, width: 512, height: 512, resolution: 1 };
          let targetMesh = null;
          context.preAnimate.push(async () => {
            // Core `this.document.clone()` produces a preview clone with `id: null`
            const cloneDoc = { ...this.document, id: null };
            const cloneTok = new FakeTransitionToken(cloneDoc, null);
            Hooks.call('createTokenMesh', cloneTok, {});
            targetMesh = makeMesh(targetTex);
            cloneTok.mesh = targetMesh;
            filter.uniforms.targetTexture = rt;
            filter.enabled = true;
          });
          context.postAnimate.push(async () => {
            await Promise.resolve();
            targetMesh?.destroy();
          });
          return [{ attribute: 'progress', parent: filter.uniforms, to: 1 }];
        }
      }

      try {
        globalThis.CONFIG = globalThis.CONFIG || {};
        globalThis.CONFIG.Token = { ...(globalThis.CONFIG.Token || {}), objectClass: FakeTransitionToken };
        installTransitionBloodPatch(FakeTransitionToken);
        const flags = {};
        const doc = {
          id: 'transTok1',
          actorId: 'actorManneo',
          name: 'Manneo',
          actorLink: false,
          hidden: false,
          texture: { src: 'old.webp', scaleX: -1, scaleY: 1 },
          ring: { enabled: true, subject: { texture: 'old-subj.webp' } },
          flags,
          getFlag(mod, key) { return flags[mod]?.[key]; },
          async setFlag(mod, key, val) { (flags[mod] ??= {})[key] = val; },
          async unsetFlag(mod, key) { if (flags[mod]) delete flags[mod][key]; }
        };
        const srcTex = new FakeTexture();
        srcTex.valid = true;
        srcTex.width = 512;
        srcTex.height = 512;
        srcTex.orig = { width: 512, height: 512 };
        const srcMesh = makeMesh(srcTex);
        srcMesh.scale = { x: -1, y: 1 };
        const tok = new FakeTransitionToken(doc, srcMesh);
        await setTokenBlood(tok, 0.55);

        const ctx = { preAnimate: [], postAnimate: [], onAnimate: [] };
        tok._prepareAnimation(
          {},
          { texture: { src: 'new.webp' }, ring: { subject: { texture: 'new-subj.webp' } } },
          ctx,
          {}
        );
        await Promise.all(ctx.preAnimate.map(fn => fn(ctx)));
        const snap = renderedTargets[0];
        // Complete transition → postAnimate cleans up temporary targetCoat (detaches filter + clears tokenRef)
        await Promise.all(ctx.postAnimate.map(fn => fn(ctx)));
        const cleanedUp = Boolean(snap?.coat && snap.coat.coatFilter === null && snap.coat.tokenRef === null);

        // Cancelled before preAnimate resolves → must not render or leak a coat
        renderedTargets.length = 0;
        const ctxCancel = { preAnimate: [], postAnimate: [], onAnimate: [] };
        tok._prepareAnimation(
          {},
          { texture: { src: 'new2.webp' }, ring: { subject: { texture: 'new2-subj.webp' } } },
          ctxCancel,
          {}
        );
        ctxCancel.postAnimate.forEach(fn => fn(ctxCancel));
        await Promise.all(ctxCancel.preAnimate.map(fn => fn(ctxCancel)));

        check(
          Boolean(snap) &&
          snap.clear === true &&
          snap.coatVisible === true &&
          Math.abs(snap.coatSev - 0.55) < 0.001 &&
          snap.coatScaleX === 1 &&
          snap.coatFilterRes === 1 &&
          cleanedUp === true &&
          (hookMap.get('createTokenMesh')?.size ?? 0) === 0 &&
          renderedTargets.length === 0,
          `transition-blood-coat: vis=${snap?.coatVisible}, sev=${snap?.coatSev}, sx=${snap?.coatScaleX}, res=${snap?.coatFilterRes}, cleaned=${cleanedUp}, hooksLeft=${hookMap.get('createTokenMesh')?.size ?? 0}, cancelledRenders=${renderedTargets.length}`
        );
      } finally {
        canvas.app.renderer = prevRenderer;
        globalThis.Hooks = prevHooks;
      }
    }

    // 15) Video motion warp solver + cyclic track interpolation (zero-FPS-cost 4x4 pyramidal LK)
    {
      const VM = await import(`${root}/scripts/blood/video-motion.mjs`);
      VM.clearVideoMotionCache();

      const DIM = 128;
      const smoothEdge = (dist, halfW = 1.5) => Math.max(0, Math.min(1, 0.5 - dist / (2 * halfW)));
      const paintFigure = (dxTop, dyTop, dxBot, dyBot) => {
        const luma = new Uint8Array(DIM * DIM);
        const alpha = new Uint8Array(DIM * DIM);
        for (let y = 0; y < DIM; y++) {
          const rowT = Math.max(0, Math.min(1, (y - 16) / 96));
          const sx = dxTop + (dxBot - dxTop) * rowT;
          const sy = dyTop + (dyBot - dyTop) * rowT;
          for (let x = 0; x < DIM; x++) {
            const ox = x - sx;
            const oy = y - sy;
            // Anti-aliased head circle at (64, 28) r=16 + torso ellipse at (64, 78) rx=28 ry=34
            const dHead = Math.hypot(ox - 64, oy - 28) - 16;
            const dTorso = (Math.hypot((ox - 64) / 28, (oy - 78) / 34) - 1) * 30;
            const aCov = Math.max(smoothEdge(dHead, 1.4), smoothEdge(dTorso, 1.4));
            if (aCov > 0.01) {
              const i = y * DIM + x;
              alpha[i] = Math.round(aCov * 255);
              const stripe = Math.sin(ox * 0.35) * 45 + Math.cos(oy * 0.30) * 45;
              luma[i] = Math.max(20, Math.min(240, Math.round(130 + stripe)));
            }
          }
        }
        return { luma, alpha };
      };

      const ref = paintFigure(0, 0, 0, 0);
      const refModel = VM.buildLkReferenceModel(ref.luma, ref.alpha, DIM);

      // Sub-pixel subtle breathing (+0.65, -0.85) px — old 48x48 SAD crushed this to 0
      const subtle = paintFigure(0.65, -0.85, 0.65, -0.85);
      const warpSubtle = VM.solveLkGridWarp(refModel, subtle.luma, subtle.alpha, 1, 1);
      const subDx = warpSubtle[5 * 2] * DIM;
      const subDy = warpSubtle[5 * 2 + 1] * DIM;
      check(
        Math.abs(subDx - 0.65) < 0.25 && Math.abs(subDy - (-0.85)) < 0.25,
        `video-motion sub-pixel breathing: got (${subDx.toFixed(2)}, ${subDy.toFixed(2)}) px, expected (0.65, -0.85)`
      );

      // Larger rigid translation (+6, -4) px solved via 2-level pyramid
      const shifted = paintFigure(6, -4, 6, -4);
      const tSolve0 = performance.now();
      const warpRigid = VM.solveLkGridWarp(refModel, shifted.luma, shifted.alpha, 1, 1);
      const solveMs = performance.now() - tSolve0;
      const midDx = warpRigid[5 * 2] * DIM;
      const midDy = warpRigid[5 * 2 + 1] * DIM;
      check(
        Math.abs(midDx - 6) < 0.85 && Math.abs(midDy - (-4)) < 0.85,
        `video-motion rigid shift: got (${midDx.toFixed(2)}, ${midDy.toFixed(2)}) px, expected (6, -4), solve=${solveMs.toFixed(2)}ms`
      );

      // Non-rigid sway: head leans right +5 px while lower hips stay fixed
      const swayed = paintFigure(5, 0, 0, 0);
      const warpSway = VM.solveLkGridWarp(refModel, swayed.luma, swayed.alpha, 1, 1);
      const headDx = ((warpSway[1 * 2] + warpSway[2 * 2]) * 0.5) * DIM;
      const hipDx = ((warpSway[13 * 2] + warpSway[14 * 2]) * 0.5) * DIM;
      check(
        headDx > hipDx + 2.0 && headDx > 2.8 && Math.abs(hipDx) < 1.6,
        `video-motion head sway vs fixed hips: headDx=${headDx.toFixed(2)}px, hipDx=${hipDx.toFixed(2)}px`
      );

      // Pre-baked cyclic track registration + wrap-around interpolation + hot-path throughput
      const f0 = new Float32Array(VM.WARP_FLOATS).fill(0);
      const f1 = new Float32Array(VM.WARP_FLOATS);
      f1[2] = 0.08;
      const okReg = VM.registerVideoMotionTrack('modules/test/idle.webm', {
        duration: 2.0,
        uvBox: [0.2, 0.15, 0.8, 0.75],
        frames: [f0, f1]
      });
      const fakeVideo = { tagName: 'VIDEO', currentSrc: 'modules/test/idle.webm', duration: 2.0, currentTime: 0.5, readyState: 4, videoWidth: 1024, videoHeight: 1024 };
      const out = new Float32Array(VM.WARP_FLOATS);
      const outRect = new Float32Array(4);
      const okSampleMid = VM.sampleVideoMotionWarp(fakeVideo, out, null, outRect);
      const midHead = out[2];
      fakeVideo.currentTime = 1.5;
      VM.sampleVideoMotionWarp(fakeVideo, out, null, outRect);
      const wrapHead = out[2];

      const tHot0 = performance.now();
      for (let i = 0; i < 10000; i++) {
        fakeVideo.currentTime = (i % 200) * 0.01;
        VM.sampleVideoMotionWarp(fakeVideo, out, null, outRect);
      }
      const hotMs = performance.now() - tHot0;

      const stats = VM.getVideoMotionStats();
      check(
        okReg && okSampleMid && Math.abs(outRect[0] - 0.2) < 0.001 && Math.abs(midHead - 0.04) < 0.001 && Math.abs(wrapHead - 0.04) < 0.001 && stats.complete === 1 && hotMs < 150,
        `video-motion cyclic track: reg=${okReg}, rect0=${outRect[0].toFixed(2)}, mid=${midHead.toFixed(4)}, wrap=${wrapHead.toFixed(4)}, complete=${stats.complete}, 10k=${hotMs.toFixed(2)}ms`
      );
      VM.clearVideoMotionCache();
    }

    // 16) Performance optimizations regression suite (idle particles, WebGL2 texSubImage2D,
    //     base canvas pool, wallProfile quadtree+cache, lazy ActorDelta, atomic flush, batched rain wash, LRU tint cache)
    {
      // 16a) Particles: idle containers hidden/non-renderable after warmup and after expiry
      const P = await import(`${root}/scripts/blood/particles.mjs`);
      P.stopAllBursts();
      P.warmupBloodParticles(32);
      const getPCs = () => canvas.primary.children.filter(c => c.maxSize != null);
      const afterWarmupHidden = getPCs().length >= 1 && getPCs().every(c => c.visible === false && c.renderable === false);
      P.spawnBurstLocal({ x: 100, y: 100, seed: 515, count: 24, size: 80 });
      const pcsActive = getPCs();
      const activeOnlyFirst = pcsActive[0]?.visible === true && pcsActive[0]?.renderable === true
        && (pcsActive.length < 2 || (pcsActive[1].visible === false && pcsActive[1].renderable === false));
      for (let i = 0; i < 120; i++) for (const fn of [...tickers]) fn({ deltaMS: 16 });
      const afterExpiryHidden = P.debugStats().active === 0 && getPCs().every(c => c.visible === false && c.renderable === false);
      check(
        afterWarmupHidden && activeOnlyFirst && afterExpiryHidden,
        `perf-particles-idle: warmupHidden=${afterWarmupHidden}, activeOnlyFirst=${activeOnlyFirst}, expiryHidden=${afterExpiryHidden}`
      );
      P.stopAllBursts();

      // 16b) WebGL2 gl.texSubImage2D sub-rect upload + finally state reset + error & large-rect fallback
      {
        const prevRenderer = canvas.app.renderer;
        const rSub = new BloodRenderer({ scale: 0.5 });
        try {
          const glStore = new Map();
          const subCalls = [];
          let mipCalls = 0;
          let throwNext = false;
          const glMock = {
            TEXTURE_2D: 0x0DE1,
            RGBA: 0x1908,
            UNSIGNED_BYTE: 0x1401,
            UNPACK_FLIP_Y_WEBGL: 0x9240,
            UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
            UNPACK_ROW_LENGTH: 0x0CF2,
            UNPACK_SKIP_PIXELS: 0x0CF4,
            UNPACK_SKIP_ROWS: 0x0CF3,
            bindTexture() {},
            pixelStorei(k, v) { glStore.set(k, v); },
            texSubImage2D(...args) {
              if (throwNext) { throwNext = false; throw new Error('gl boom'); }
              subCalls.push({
                args: args.slice(0, 8),
                rowLen: glStore.get(0x0CF2),
                skipX: glStore.get(0x0CF4),
                skipY: glStore.get(0x0CF3),
                pma: glStore.get(0x9241)
              });
            },
            generateMipmap() { mipCalls++; }
          };
          canvas.app.renderer = {
            CONTEXT_UID: 7,
            gl: glMock,
            texture: { bind() {} }
          };
          let fullUpdates = 0;
          const fakeBase = {
            dirtyId: 3,
            alphaMode: 1,
            _glTextures: { 7: { texture: {}, dirtyId: 3, width: 512, height: 512, format: 0x1908, type: 0x1401, mipmap: true } },
            update() { fullUpdates++; }
          };
          const fakeTex = { baseTexture: fakeBase };
          const fakeCv = new FakeCanvas(512, 512);

          // Localized rect (<65% area) → WebGL2 texSubImage2D + mipmap + UNPACK reset to 0
          rSub._updateTex(fakeTex, fakeCv, { x0: 100, y0: 120, x1: 220, y1: 260 });
          const c0 = subCalls[0];
          const resetOk1 = glStore.get(0x0CF2) === 0 && glStore.get(0x0CF4) === 0 && glStore.get(0x0CF3) === 0;

          // Oversized rect (>=65% area) → full update fallback
          rSub._updateTex(fakeTex, fakeCv, { x0: 0, y0: 0, x1: 500, y1: 500 });

          // Error during texSubImage2D → UNPACK still reset in finally + full update fallback
          throwNext = true;
          rSub._updateTex(fakeTex, fakeCv, { x0: 10, y0: 10, x1: 60, y1: 60 });
          const resetOk2 = glStore.get(0x0CF2) === 0 && glStore.get(0x0CF4) === 0 && glStore.get(0x0CF3) === 0;

          check(
            subCalls.length === 1 &&
            c0.args[2] === 100 && c0.args[3] === 120 && c0.args[4] === 120 && c0.args[5] === 140 &&
            c0.rowLen === 512 && c0.skipX === 100 && c0.skipY === 120 && c0.pma === true &&
            mipCalls === 1 &&
            resetOk1 && resetOk2 &&
            fullUpdates === 2,
            `perf-texSubImage2D: subCalls=${subCalls.length}, mip=${mipCalls}, reset=${resetOk1}/${resetOk2}, fallbacks=${fullUpdates}`
          );
        } finally {
          rSub.destroy();
          canvas.app.renderer = prevRenderer;
        }
      }

      // 16c) Renderer base canvas pool + O(1) _chunkFading cleanup
      {
        const rPool = new BloodRenderer({ scale: 0.5 });
        const stPool = new BloodStore(game.scenes.get('scene1'));
        stPool.setRenderer(rPool);
        stPool.add([stPool.createStain({ x: 500, y: 500, s: 60, f: 40 })], { broadcast: false });
        rPool.flush();
        const ch = rPool.chunks.get('0|0,0');
        const firstBase = ch?.base;
        const hadChunkFade = (rPool._chunkFading.get('0|0,0')?.size ?? 0) === 1;
        await new Promise(r => setTimeout(r, 60));
        for (const fn of [...tickers]) fn({ deltaMS: 16 });
        rPool.flush();
        const pooledAfter1 = rPool._baseCanvasPool.length === 1 && rPool._chunkFading.size === 0;
        stPool.add([stPool.createStain({ x: 520, y: 520, s: 60, f: 40 })], { broadcast: false });
        rPool.flush();
        const reusedBase = Boolean(firstBase && ch?.base === firstBase && rPool._baseCanvasPool.length === 0);
        await new Promise(r => setTimeout(r, 60));
        for (const fn of [...tickers]) fn({ deltaMS: 16 });
        rPool.flush();
        check(
          Boolean(firstBase) && hadChunkFade && pooledAfter1 && reusedBase && rPool._chunkFading.size === 0 && rPool._baseCanvasPool.length === 1,
          `perf-fade-pool: hadFade=${hadChunkFade}, pooled=${pooledAfter1}, reused=${reusedBase}`
        );
        rPool.destroy();
      }

      // 16d) wallProfile quadtree pre-filter + polygon cache + wallRayHit quadtree
      {
        const { wallProfile, wallRayHit } = await import(`${root}/scripts/blood/util.mjs`);
        const prevWalls = canvas.walls;
        const prevConfig = globalThis.CONFIG;
        try {
          let polyCreates = 0;
          let qtCalls = 0;
          const wallNear = { document: { c: [150, 50, 150, 250], move: 20, door: 0, ds: 0, disabled: false } };
          canvas.walls = {
            placeables: [wallNear],
            quadtree: {
              getObjects(rect) {
                qtCalls++;
                const hitX = rect.x <= 150 && rect.x + rect.width >= 150;
                const hitY = rect.y <= 250 && rect.y + rect.height >= 50;
                return hitX && hitY ? new Set([wallNear]) : new Set();
              }
            }
          };
          globalThis.CONFIG = {
            ...(prevConfig || {}),
            Canvas: {
              ...(prevConfig?.Canvas || {}),
              polygonBackends: {
                move: {
                  create() {
                    polyCreates++;
                    return { points: [0, 0, 150, 0, 150, 300, 0, 300] };
                  }
                }
              }
            }
          };
          // Far from any wall: quadtree rejects immediately with 0 polygon builds
          const farW = wallProfile({ x: 1000, y: 1000 }, 120);
          const createsAfterFar = polyCreates;
          // Near wall: 5 calls at same center build polygon ONLY ONCE (cache hit)
          for (let k = 0; k < 5; k++) wallProfile({ x: 100, y: 150 }, 100 + k * 5);
          const createsAfter5 = polyCreates;
          // wallRayHit uses quadtree and finds exact hit at x=150
          const rayHit = wallRayHit(100, 150, 0, 120);
          check(
            farW === undefined && createsAfterFar === 0 && createsAfter5 === 1 && qtCalls >= 6 && rayHit && Math.abs(rayHit.x - 150) < 0.01,
            `perf-wall-quadtree-cache: far=${farW}, createsFar=${createsAfterFar}, creates5=${createsAfter5}, qtCalls=${qtCalls}, rayX=${rayHit?.x}`
          );
        } finally {
          canvas.walls = prevWalls;
          globalThis.CONFIG = prevConfig;
        }
      }

      // 16e) Lazy ActorDelta guard: vitals & token-color never touch doc.actor when isLazyDelta === true
      {
        const V = await import(`${root}/scripts/blood/vitals.mjs`);
        const TC = await import(`${root}/scripts/blood/token-color.mjs`);
        let actorMaterialized = 0;
        const baseDragon = {
          system: { attributes: { hp: { value: 200, max: 200 } }, details: { type: { value: 'dragon' } } },
          effects: []
        };
        const lazyDoc = {
          id: 'lazyNpc1',
          documentName: 'Token',
          name: 'Red Dragon',
          actorLink: false,
          isLazyDelta: true,
          baseActor: baseDragon,
          flags: {},
          get actor() {
            actorMaterialized++;
            return baseDragon;
          }
        };
        const lazyTok = { id: 'lazyNpc1', document: lazyDoc };
        const dead = V.isDeadDoc(lazyDoc);
        const bleed = V.isBleeding(lazyTok);
        const depth = V.woundDepth(lazyTok);
        const col = TC.tokenBloodColor(lazyTok);
        const style = TC.resolveTokenFootprintStyle(lazyTok);
        check(
          actorMaterialized === 0 && !dead && !bleed && depth === 0 && col?.r === 0x94 && style === 'claw',
          `perf-lazy-delta: materialized=${actorMaterialized}, style=${style}, r=${col?.r}`
        );
      }

      // 16f) Atomic Scene.update() in BloodStore.flush() + incremental reconcile()
      {
        const updates = [];
        const mockFlags = { showstopper: {} };
        const atomicScene = {
          id: 'atomicScene',
          flags: mockFlags,
          async update(patch) { updates.push(patch); }
        };
        const prevGet = game.scenes.get;
        game.scenes.get = (id) => (id === 'atomicScene' ? atomicScene : prevGet(id));
        try {
          const stA = new BloodStore(atomicScene);
          stA.add([
            stA.createStain({ i: 1, x: 10, y: 10, s: 50 }),
            stA.createStain({ i: 2005, x: 20, y: 20, s: 50 })
          ], { broadcast: false, persist: false });
          await stA.flush();
          const p0 = updates[0] ?? {};
          const oneCall = updates.length === 1
            && Array.isArray(p0['flags.showstopper.blood.b0']?.stains)
            && Array.isArray(p0['flags.showstopper.blood.b1']?.stains)
            && p0['flags.showstopper.blood.nextId'] === 2006
            && p0['flags.showstopper.blood.v'] === 2;

          // Incremental reconcile on >64 stains: modifies 1, removes 1, adds 1, preserves 1 young stain
          const seedList = [];
          for (let i = 1; i <= 100; i++) seedList.push(stA.createStain({ i, x: i * 10, y: 50, s: 40 }));
          const stInc = new BloodStore(atomicScene);
          stInc.add(seedList, { broadcast: false, persist: false });
          // Add young stain id=500 (above flag watermark 101)
          stInc.add([stInc.createStain({ i: 500, x: 999, y: 999, s: 40 })], { broadcast: false, persist: false });
          const remoteStains = seedList
            .filter(s => s.i !== 10) // remove id=10
            .map(s => (s.i === 20 ? { ...s, a: 0.42 } : { ...s })); // change id=20
          remoteStains.push(stInc.createStain({ i: 101, x: 1234, y: 50, s: 40 })); // add id=101
          stInc.reconcile({ v: 2, nextId: 102, stains: remoteStains });
          const incOk = stInc.count === 101
            && !stInc._ids.has(10)
            && stInc._ids.has(101)
            && stInc._ids.has(500)
            && stInc.stains[stInc._idxById.get(20)]?.a === 0.42
            && stInc.queryCircle(1234, 50, 20).some(s => s.i === 101);
          check(
            oneCall && incOk,
            `perf-store-atomic-reconcile: updateCalls=${updates.length}, incOk=${incOk}, count=${stInc.count}`
          );
        } finally {
          game.scenes.get = prevGet;
        }
      }

      // 16g) Batched rain wash: N unlinked tokens -> 1 scene.updateEmbeddedDocuments('Token', ...)
      {
        const { reduceTokensBloodBatch, setTokenBlood, getTokenBlood } = await import(`${root}/scripts/blood/bloodied.mjs`);
        const prevScene = canvas.scene;
        const batchCalls = [];
        try {
          const mkUnlinked = (id) => {
            const flags = {};
            const doc = {
              id, documentName: 'Token', actorLink: false, hidden: false,
              flags,
              getFlag(m, k) { return flags[m]?.[k]; },
              async setFlag(m, k, v) { (flags[m] ??= {})[k] = v; },
              async unsetFlag(m, k) { if (flags[m]) delete flags[m][k]; }
            };
            return { id, document: doc };
          };
          const toks = [mkUnlinked('rwB1'), mkUnlinked('rwB2'), mkUnlinked('rwB3')];
          for (const t of toks) await setTokenBlood(t, 0.6);
          const tokMap = new Map(toks.map(t => [t.id, t.document]));
          canvas.scene = {
            id: 'scene1',
            async updateEmbeddedDocuments(type, patches) {
              batchCalls.push({ type, patches });
              for (const p of patches) {
                const d = tokMap.get(p._id);
                if (!d) continue;
                for (const [k, v] of Object.entries(p)) {
                  if (k === 'flags.showstopper.tokenBlood') d.flags.showstopper.tokenBlood = v;
                }
              }
            }
          };
          const nWashed = await reduceTokensBloodBatch(toks.map(t => ({ token: t, delta: 0.2 })));
          const allLowered = toks.every(t => Math.abs(getTokenBlood(t) - 0.4) < 0.01);
          check(
            nWashed === 3 && batchCalls.length === 1 && batchCalls[0].type === 'Token' && batchCalls[0].patches.length === 3 && allLowered,
            `perf-rain-batch: washed=${nWashed}, calls=${batchCalls.length}, patches=${batchCalls[0]?.patches?.length}, allLowered=${allLowered}`
          );
        } finally {
          canvas.scene = prevScene;
        }
      }

      // 16h) BloodAtlas true LRU tint cache: hot entry survives eviction
      {
        BloodAtlas.reset();
        const hot = BloodAtlas.tinted('splat', 0, '#aa1111ff', 0);
        const cold = BloodAtlas.tinted('splat', 1, '#aa1111ff', 0);
        // Touch `hot` again so it moves to the MRU end ahead of `cold`
        const hotAgain = BloodAtlas.tinted('splat', 0, '#aa1111ff', 0);
        // Fill past TINT_CACHE_MAX (128) cap with distinct colors
        for (let i = 0; i < 140; i++) {
          const hex = `#${(0x100000 + i).toString(16).padStart(6, '0')}ff`;
          BloodAtlas.tinted('splat', 2, hex, 0);
        }
        // `cold` was evicted (new canvas), whereas if we re-touch `hot` right before cap overflow:
        BloodAtlas.reset();
        const hot2 = BloodAtlas.tinted('splat', 0, '#bb2222ff', 0);
        for (let i = 0; i < 120; i++) {
          const hex = `#${(0x200000 + i).toString(16).padStart(6, '0')}ff`;
          BloodAtlas.tinted('splat', 2, hex, 0);
        }
        // Promote `hot2` right before pushing 20 more entries (past 128 cap)
        const promoted = BloodAtlas.tinted('splat', 0, '#bb2222ff', 0);
        for (let i = 120; i < 140; i++) {
          const hex = `#${(0x200000 + i).toString(16).padStart(6, '0')}ff`;
          BloodAtlas.tinted('splat', 2, hex, 0);
        }
        const survived = BloodAtlas.tinted('splat', 0, '#bb2222ff', 0);
        const evictedCold = BloodAtlas.tinted('splat', 1, '#aa1111ff', 0);
        check(
          hot === hotAgain && hot2 === promoted && hot2 === survived && evictedCold !== cold,
          `perf-atlas-lru: hotSurvived=${hot2 === survived}, coldEvicted=${evictedCold !== cold}`
        );
      }

      // 16i) WebGL2 texSubImage2D: must switch activeTexture to TEXTURE0 when PIXI TextureSystem.currentLocation !== 0
      //      and read format from baseTexture.format (GLTexture has no .format in PIXI 7.4.3)
      {
        const prevRenderer = canvas.app.renderer;
        const rUnit = new BloodRenderer({ scale: 0.5 });
        try {
          let activeUnit = 0x84C3; // TEXTURE3 (stale from multi-texture batching)
          let boundOnUnit = new Map([[0x84C0, 'bloodTex'], [0x84C3, 'otherMapTileTex']]);
          let uploadedToTex = null;
          let uploadedFormat = null;
          const glMock = {
            TEXTURE0: 0x84C0,
            TEXTURE_2D: 0x0DE1,
            RGBA: 0x1908,
            UNSIGNED_BYTE: 0x1401,
            UNPACK_FLIP_Y_WEBGL: 0x9240,
            UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
            UNPACK_ROW_LENGTH: 0x0CF2,
            UNPACK_SKIP_PIXELS: 0x0CF4,
            UNPACK_SKIP_ROWS: 0x0CF3,
            activeTexture(unit) { activeUnit = unit; },
            bindTexture(_target, tex) { boundOnUnit.set(activeUnit, tex); },
            pixelStorei() {},
            texSubImage2D(_t, _l, _x, _y, _w, _h, fmt) {
              uploadedToTex = boundOnUnit.get(activeUnit);
              uploadedFormat = fmt;
            },
            generateMipmap() {}
          };
          const fakeBase = {
            dirtyId: 1,
            alphaMode: 1,
            format: 0x1908,
            target: 0x0DE1,
            mipmap: 1,
            _glTextures: { 9: { texture: 'bloodTex', dirtyId: 1, width: 512, height: 512, type: 0x1401, mipmap: true } },
            update() {}
          };
          const texSys = {
            currentLocation: 3,
            boundTextures: [fakeBase],
            // Mimic real PIXI 7.4.3 TextureSystem#bind: no-op when boundTextures[0] === baseTex && dirtyId matches
            bind(bt, loc = 0) {
              if (this.boundTextures[loc] !== bt) {
                if (this.currentLocation !== loc) {
                  this.currentLocation = loc;
                  glMock.activeTexture(0x84C0 + loc);
                }
                glMock.bindTexture(0x0DE1, bt._glTextures[9].texture);
                this.boundTextures[loc] = bt;
              }
            }
          };
          canvas.app.renderer = { CONTEXT_UID: 9, gl: glMock, texture: texSys };
          rUnit._updateTex({ baseTexture: fakeBase }, new FakeCanvas(512, 512), { x0: 10, y0: 10, x1: 60, y1: 60 });
          check(
            uploadedToTex === 'bloodTex' && activeUnit === 0x84C0 && texSys.currentLocation === 0 && uploadedFormat === 0x1908,
            `perf-texSubImage2D-unit: target=${uploadedToTex}, activeUnit=${activeUnit.toString(16)}, curLoc=${texSys.currentLocation}`
          );
        } finally {
          rUnit.destroy();
          canvas.app.renderer = prevRenderer;
        }
      }

      // 16j) Client setting cache invalidation via `clientSettingChanged` (Foundry v14 scope:"client")
      {
        const { settingGet, invalidateSettingCache } = await import(`${root}/scripts/blood/util.mjs`);
        const prevWin = globalThis.window;
        const prevReady = game.ready;
        const prevHooks = globalThis.Hooks;
        const prevSize = game.settings.get('showstopper', 'bloodBrushSize');
        const hookHandlers = new Map();
        try {
          globalThis.Hooks = {
            on(ev, fn) {
              let list = hookHandlers.get(ev);
              if (!list) { list = []; hookHandlers.set(ev, list); }
              list.push(fn);
            },
            once() {},
            off() {},
            callAll(ev, ...args) {
              for (const fn of hookHandlers.get(ev) ?? []) fn(...args);
            }
          };
          globalThis.window = globalThis;
          game.ready = true;
          invalidateSettingCache();
          game.settings.set('showstopper', 'bloodBrushSize', 120);
          const v1 = settingGet('bloodBrushSize', 60);
          // Simulate Foundry v14 ClientSettings#setClient (updates storage + fires clientSettingChanged, NOT updateSetting)
          game.settings.set('showstopper', 'bloodBrushSize', 240);
          const subscribedClientHook = (hookHandlers.get('clientSettingChanged')?.length ?? 0) > 0;
          Hooks.callAll('clientSettingChanged', 'showstopper.bloodBrushSize', 240, {});
          const v2 = settingGet('bloodBrushSize', 60);
          // Also verify invalidateSettingCache drops cached value immediately without hook
          game.settings.set('showstopper', 'bloodBrushSize', 300);
          invalidateSettingCache('bloodBrushSize');
          const v3 = settingGet('bloodBrushSize', 60);
          check(
            subscribedClientHook && v1 === 120 && v2 === 240 && v3 === 300,
            `perf-client-setting-cache: hook=${subscribedClientHook}, v1=${v1}, v2=${v2}, v3=${v3}`
          );
        } finally {
          invalidateSettingCache();
          game.settings.set('showstopper', 'bloodBrushSize', prevSize);
          game.ready = prevReady;
          globalThis.Hooks = prevHooks;
          if (prevWin === undefined) delete globalThis.window;
          else globalThis.window = prevWin;
        }
      }

      // 16k) Lazy ActorDelta WITH persisted overrides (after F5 reload): must NOT return healthy baseActor
      {
        const { isWounded, hpShare } = await import(`${root}/scripts/blood/vitals.mjs`);
        let matUntouched = 0;
        let matDamaged = 0;
        const baseNpc = {
          id: 'baseGoblin',
          name: 'Goblin',
          system: { attributes: { hp: { value: 10, max: 10 } } },
          effects: []
        };
        const damagedSynth = {
          id: 'baseGoblin',
          name: 'Goblin',
          system: { attributes: { hp: { value: 2, max: 10 } } },
          effects: []
        };
        const untouchedDoc = {
          id: 'tokUntouched',
          documentName: 'Token',
          actorLink: false,
          actorId: 'baseGoblin',
          isLazyDelta: true,
          baseActor: baseNpc,
          _source: { delta: null },
          get actor() { matUntouched++; return baseNpc; }
        };
        const damagedDoc = {
          id: 'tokDamagedF5',
          documentName: 'Token',
          actorLink: false,
          actorId: 'baseGoblin',
          isLazyDelta: true,
          baseActor: baseNpc,
          _source: { delta: { system: { attributes: { hp: { value: 2 } } } } },
          get actor() { matDamaged++; return damagedSynth; }
        };
        const uWound = isWounded(untouchedDoc);
        const dWound = isWounded(damagedDoc);
        const dShare = hpShare(damagedDoc);
        check(
          matUntouched === 0 && !uWound && matDamaged > 0 && dWound && Math.abs((dShare ?? 0) - 0.8) < 0.01,
          `perf-lazy-delta-overrides: matUntouched=${matUntouched}, dWound=${dWound}, dShare=${dShare}`
        );
      }

      // 16l) Two-layer fade: gapTail static stain + mid-fade static erase must not vanish or leave ghosts
      {
        const rGap = new BloodRenderer({ scale: 0.5 });
        const stGap = new BloodStore(game.scenes.get('scene1'));
        stGap.setRenderer(rGap);
        // Bake initial static stain id=1 at (120, 120)
        const s1 = stGap.createStain({ i: 1, x: 120, y: 120, s: 50 });
        stGap.add([s1], { broadcast: false, persist: false });
        rGap.flush();
        const ch = rGap.chunks.get('0|0,0');
        // Track drawImage calls to chunk.canvas to verify gapTail bbox is copied from chunk.base
        const origDrawImg = ch.ctx.drawImage.bind(ch.ctx);
        const drawnRects = [];
        ch.ctx.drawImage = function (...args) {
          if (args[0] === ch.base && args.length >= 9) {
            drawnRects.push({ x0: args[5], y0: args[6], x1: args[5] + args[7], y1: args[6] + args[8] });
          } else if (args[0] === ch.base) {
            drawnRects.push({ x0: 0, y0: 0, x1: ch.px, y1: ch.px });
          }
          return origDrawImg(...args);
        };
        // Same batch: static gapTail id=2 at (180, 180) + fading id=3 at (880, 880)
        const s2 = stGap.createStain({ i: 2, x: 180, y: 180, s: 50 });
        const s3 = stGap.createStain({ i: 3, x: 880, y: 880, s: 50, f: 80 });
        stGap.add([s2, s3], { broadcast: false, persist: false });
        rGap.flush();
        // s2 is at canvas px (90, 90); verify copied rect covers (90, 90)
        const gapCovered = drawnRects.some(r => r.x0 <= 90 && r.y0 <= 90 && r.x1 >= 90 && r.y1 >= 90);
        // Now erase static stain id=1 (< baseMinFade=3) mid-fade: must invalidate chunk.base (_fullRedraw)
        stGap.remove([1], { broadcast: false, persist: false });
        const baseInvalidated = ch.base === null && rGap._fullRedraw.has('0|0,0');
        rGap.flush();
        check(
          gapCovered && baseInvalidated,
          `perf-fade-gap-and-erase: gapCovered=${gapCovered}, baseInvalidated=${baseInvalidated}`
        );
        rGap.destroy();
      }

      // 16m) wallProfile cache must NOT reuse polygon across a thin wall within 1px
      {
        const { wallProfile } = await import(`${root}/scripts/blood/util.mjs`);
        const prevWalls = canvas.walls;
        const prevConfig = globalThis.CONFIG;
        const prevPoly = PIXI.Polygon;
        try {
          // Real rectangular containment so wallProfile computes actual blocked sectors (not stub's constant true)
          PIXI.Polygon = class {
            constructor(pts) {
              this.points = pts;
              this.minX = Math.min(pts[0], pts[2], pts[4], pts[6]);
              this.maxX = Math.max(pts[0], pts[2], pts[4], pts[6]);
              this.minY = Math.min(pts[1], pts[3], pts[5], pts[7]);
              this.maxY = Math.max(pts[1], pts[3], pts[5], pts[7]);
            }
            contains(x, y) { return x >= this.minX && x <= this.maxX && y >= this.minY && y <= this.maxY; }
          };
          let polyCreates = 0;
          const thinWall = { document: { c: [150, 0, 150, 300], move: 20, door: 0, ds: 0, disabled: false } };
          canvas.walls = {
            placeables: [thinWall],
            quadtree: { getObjects() { return new Set([thinWall]); } }
          };
          globalThis.CONFIG = {
            ...(prevConfig || {}),
            Canvas: {
              ...(prevConfig?.Canvas || {}),
              polygonBackends: {
                move: {
                  create(origin) {
                    polyCreates++;
                    return origin.x < 150
                      ? { points: [0, 0, 150, 0, 150, 300, 0, 300] }
                      : { points: [150, 0, 300, 0, 300, 300, 150, 300] };
                  }
                }
              }
            }
          };
          // Both round to 150|150| yet straddle opposite sides of wall x=150
          const wLeft = wallProfile({ x: 149.6, y: 150 }, 80);
          const wRight = wallProfile({ x: 150.4, y: 150 }, 80);
          // Same exact point hits cache
          const wRight2 = wallProfile({ x: 150.4, y: 150 }, 80);
          check(
            polyCreates === 2 && wLeft !== wRight && wRight === wRight2 && Boolean(wLeft) && Boolean(wRight),
            `perf-wall-cross-side: creates=${polyCreates}, left=${wLeft}, right=${wRight}`
          );
        } finally {
          PIXI.Polygon = prevPoly;
          canvas.walls = prevWalls;
          globalThis.CONFIG = prevConfig;
        }
      }

      // 16n) _cullChunks VRAM LRU: offscreen chunk must NOT dispose on first pan out, only after >45s hidden
      {
        const rVram = new BloodRenderer({ scale: 0.5 });
        const prevBounds = canvas.bounds;
        const prevStage = canvas.stage;
        const prevScreen = canvas.app.screen;
        try {
          canvas.stage = { worldTransform: { a: 1, d: 1, tx: 0, ty: 0 } };
          canvas.app.screen = { width: 1000, height: 1000 };
          let disposed = 0;
          for (let i = 0; i < 42; i++) {
            const key = `0|${i},0`;
            rVram.chunks.set(key, {
              sprite: { position: { x: i * 1024, y: 0 }, renderable: true },
              baked: true,
              texDirty: false,
              tex: { baseTexture: { _glTextures: { 1: {} }, dispose() { disposed++; this._glTextures = {}; } } },
              _hiddenSince: null,
              uploadRect: null,
              uploadFull: false
            });
          }
          // First cull: offscreen chunks start their hidden timer, 0 disposed immediately
          rVram._cullChunks();
          const dispImmediate = disposed;
          // Backdate hidden timer by 50s on one offscreen chunk -> now it disposes
          rVram.chunks.get('0|10,0')._hiddenSince = performance.now() - 50000;
          rVram._cullChunks();
          const dispAfterIdle = disposed;
          check(
            dispImmediate === 0 && dispAfterIdle === 1,
            `perf-vram-lru: immediate=${dispImmediate}, afterIdle=${dispAfterIdle}`
          );
        } finally {
          rVram.destroy();
          canvas.bounds = prevBounds;
          canvas.stage = prevStage;
          canvas.app.screen = prevScreen;
        }
      }
    }
}

setTimeout(() => {
  console.log(failures ? `\n${failures} FAILURES` : '\nALL PASS');
  process.exit(failures ? 1 : 0);
}, 50);
