import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const hooks = new Map();
globalThis.Hooks = {
  on(name, fn) {
    if (!hooks.has(name)) hooks.set(name, []);
    hooks.get(name).push(fn);
  },
  once() {},
  callAll(name, ...args) {
    for (const fn of hooks.get(name) || []) fn(...args);
  }
};

const {
  buildFlightPath,
  buildGtaFlightPath,
  BoundlessCameraFlight,
  BoundlessPoiManager,
  BoundlessCharacterPinManager,
  BoundlessFogBrush,
  normalizePoiKind,
  inferPoiIcon
} = await import('./index.mjs');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

// 1. Flight path math & edge cases
{
  const trivial = buildFlightPath({
    x0: 100, y0: 100, scale0: 1, x1: 100.5, y1: 100.5, scale1: 1,
    viewportSize: 1000, minScale: 0.01, maxScale: 2.5
  });
  assert.equal(trivial.trivial, true);

  const arc = buildFlightPath({
    x0: 0, y0: 0, scale0: 1, x1: 20000, y1: 10000, scale1: 0.5,
    viewportSize: 1200, minScale: 0.01, maxScale: 2.5
  });
  assert.equal(arc.trivial, false);
  const start = arc.sample(0);
  const mid = arc.sample(0.5);
  const end = arc.sample(1);
  assert.equal(start.x, 0);
  assert.equal(end.x, 20000);
  assert.ok(mid.scale < Math.min(start.scale, end.scale), 'Van Wijk arc should zoom out mid-flight');

  // Regression: GTA flight avoids frame-1 zoom jump when orbital scale0 < 0.012
  const gta = buildGtaFlightPath({
    x0: 1000, y0: 1000, scale0: 0.008, x1: 50000, y1: 50000, scale1: 0.85,
    viewportSize: 1000, minScale: 0.005, maxScale: 2.5
  });
  assert.equal(gta.trivial, false);
  const f1 = gta.sample(0.01);
  assert.ok(Math.abs(f1.scale - 0.008) < 0.005, `Frame-1 scale should not jump abruptly: ${f1.scale}`);
  assert.equal(gta.sample(1).scale, 0.85);
}

// 2. POI manager CRUD + no hardcoded 1000x1000 Russian demo POIs
{
  const flight = new BoundlessCameraFlight();
  const mgr = new BoundlessPoiManager(flight);

  assert.equal(normalizePoiKind('detail'), 'detail');
  assert.equal(normalizePoiKind('minor'), 'minor');
  assert.equal(normalizePoiKind('unknown'), 'major');
  assert.equal(inferPoiIcon({ kind: 'major' }), 'city');
  assert.equal(inferPoiIcon({ icon: 'tavern' }), 'tavern');

  const updates = [];
  const fakeScene = {
    id: 'sc1',
    width: 100000,
    height: 100000,
    flags: { boundless: {} },
    async update(patch) {
      updates.push(patch);
      if ('flags.boundless.pois' in patch) fakeScene.flags.boundless.pois = patch['flags.boundless.pois'];
      if ('flags.boundless.-=pois' in patch) delete fakeScene.flags.boundless.pois;
    }
  };
  globalThis.game = { user: { isGM: true }, i18n: { has: () => false, localize: k => k } };
  globalThis.foundry = { utils: { randomID: () => 'poi123', deepClone: (x) => JSON.parse(JSON.stringify(x)) } };

  // Empty 100000x100000 scene must NOT inject hardcoded Russian demo POIs
  assert.deepEqual(mgr.resolvePois(fakeScene, { worldCells: 1000 }), []);

  const created = await mgr.addPOI({ name: 'Keep', x: 500, y: 600, kind: 'minor', icon: 'castle' }, fakeScene);
  assert.equal(created.id, 'poi123');
  assert.equal(fakeScene.flags.boundless.pois.length, 1);

  const updated = await mgr.updatePOI('poi123', { x: null, y: 900, hidden: true }, fakeScene);
  assert.equal(updated.x, 500, 'null coord must preserve existing x');
  assert.equal(updated.y, 900);
  assert.equal(updated.hidden, true);

  assert.equal(await mgr.removePOI('poi123', fakeScene), true);
  assert.equal(fakeScene.flags.boundless.pois.length, 0);
}

// 3. CharacterPinManager target collection (respects hidden + lazy ActorDelta permissions)
{
  const flight = new BoundlessCameraFlight();
  const pins = new BoundlessCharacterPinManager(flight);
  globalThis.CONST = { DOCUMENT_OWNERSHIP_LEVELS: { NONE: 0, LIMITED: 1, OBSERVER: 2, OWNER: 3, INHERIT: -1 } };
  globalThis.foundry = { utils: { Color: { from: () => ({ valid: true, valueOf: () => 0xf5c96b }) } } };
  globalThis.canvas = { level: { id: 'lvl1' } };
  globalThis.game = {
    user: { id: 'u1', isGM: false, character: { id: 'a1' }, color: '#f5c96b' },
    users: [],
    i18n: { has: () => false, localize: k => k }
  };
  let deltaRead = false;
  const unauthClone = {
    id: 't_unauth', actorId: 'a1', actorLink: false, level: 'lvl1', hidden: false, isLazyDelta: true,
    _source: { delta: { ownership: { u1: 0 } } },
    baseActor: { id: 'a1', ownership: { u1: 3 } },
    get actor() { deltaRead = true; return null; }
  };
  const authMain = {
    id: 't_main', actorId: 'a1', actorLink: true, level: 'lvl1', hidden: false, isLazyDelta: false,
    name: 'Hero', texture: { src: 'hero.webp' },
    testUserPermission: () => true,
    actor: { id: 'a1', name: 'Hero', img: 'hero.webp' }
  };
  const scene = { tokens: new Set([unauthClone, authMain]) };
  const targets = pins._collectTrackedTargets(scene);
  assert.equal(deltaRead, false, 'Must never materialize lazy ActorDelta');
  assert.equal(targets.length, 1);
  assert.equal(targets[0].id, 't_main');
}

// 4. FogBrush delegates cleanly to Boundless.fogManager
{
  const brush = new BoundlessFogBrush();
  assert.equal(brush.fogManager, null);
  const calls = [];
  globalThis.Boundless = {
    active: true,
    fogManager: {
      enabled: true,
      applyBrushStrokes: (...args) => calls.push(['apply', args]),
      flushBrushBroadcast: () => calls.push(['flush'])
    }
  };
  assert.ok(brush.fogManager);
  brush.unmount();
  assert.equal(calls.some(c => c[0] === 'flush'), true);
}

// 5. Lifecycle hooks refresh ui.controls even when showPois=false and hide tools cleanly on boundlessUnmount
{
  let controlRenders = 0;
  let lastControls = null;
  globalThis.ui = {
    controls: {
      rendered: true,
      render() {
        controlRenders++;
        const controls = { notes: { tools: {} }, lighting: { tools: {} } };
        globalThis.Hooks.callAll('getSceneControlButtons', controls);
        lastControls = controls;
      }
    }
  };
  globalThis.game = { user: { id: 'gm1', isGM: true }, users: [], i18n: { has: () => false, localize: k => k } };
  globalThis.canvas = {
    ready: true,
    level: { id: 'lvl1' },
    scene: { id: 'scHooks', flags: { boundless: { showPois: false, showCharacterPins: false } }, tokens: new Set() }
  };
  const fakeCtrl = { active: true, _mounting: false, manifest: null, fogManager: { enabled: true } };
  globalThis.Boundless = fakeCtrl;

  globalThis.Hooks.callAll('boundlessMount', fakeCtrl);
  assert.equal(controlRenders, 1, 'boundlessMount must refresh ui.controls even when showPois is false');
  assert.equal(lastControls.notes.tools.boundlessPoiTool.visible, false);
  assert.equal(lastControls.lighting.tools.boundlessFogBrush.visible, true, 'fog brush tool must become visible on mount');

  fakeCtrl.active = false;
  fakeCtrl.fogManager.enabled = false;
  globalThis.Hooks.callAll('boundlessUnmount', fakeCtrl);
  assert.equal(controlRenders, 2, 'boundlessUnmount must refresh ui.controls');
  assert.equal(lastControls.lighting.tools.boundlessFogBrush.visible, false, 'fog brush tool must hide on unmount');
}

// 6. Localization parity and UI typography check for showstopper.Boundless
{
  const en = JSON.parse(readFileSync(path.join(ROOT, 'lang/en.json'), 'utf8')).showstopper.Boundless;
  const ru = JSON.parse(readFileSync(path.join(ROOT, 'lang/ru.json'), 'utf8')).showstopper.Boundless;
  const flatten = (obj, prefix = '') => {
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      const p = prefix ? `${prefix}.${k}` : k;
      if (v && typeof v === 'object') Object.assign(out, flatten(v, p));
      else out[p] = v;
    }
    return out;
  };
  const enFlat = flatten(en);
  const ruFlat = flatten(ru);
  assert.deepEqual(Object.keys(enFlat).sort(), Object.keys(ruFlat).sort());
  for (const [k, v] of [...Object.entries(enFlat), ...Object.entries(ruFlat)]) {
    assert.ok(!/[—–:]/.test(v), `Forbidden UI punctuation in showstopper.Boundless.${k}: ${v}`);
  }
}

console.log('boundless-ux smoke: ALL ASSERTIONS PASSED');
