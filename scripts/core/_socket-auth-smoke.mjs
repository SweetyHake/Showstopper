/**
 * Targeted regression harness for fail-closed 2nd-arg `senderId` socket validation,
 * ExtendedNumberField `null` HP guards, and finisher emergency recovery shim call.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const scriptsRoot = path.resolve(__dirname, '..');

// Minimal Foundry globals for module imports
const hooks = new Map();
const usersMap = new Map([
  ['gm1', { id: 'gm1', isGM: true, active: true, can: () => true }],
  ['p1', { id: 'p1', isGM: false, active: true, can: () => true }]
]);
let rawSocketListener = null;
const socketEmits = [];

globalThis.Hooks = {
  on(ev, fn) {
    if (!hooks.has(ev)) hooks.set(ev, []);
    hooks.get(ev).push(fn);
  },
  once(ev, fn) {
    if (!hooks.has(ev)) hooks.set(ev, []);
    hooks.get(ev).push(fn);
  },
  callAll(ev, ...args) {
    for (const fn of hooks.get(ev) ?? []) fn(...args);
  }
};
globalThis.game = {
  user: usersMap.get('gm1'),
  users: Object.assign(usersMap, {
    activeGM: usersMap.get('gm1'),
    some: (pred) => [...usersMap.values()].some(pred)
  }),
  modules: new Map([['showstopper', { id: 'showstopper', active: true, api: {} }]]),
  settings: {
    register() {},
    get() { return undefined; },
    set() {}
  },
  socket: {
    on(_ch, fn) { rawSocketListener = fn; },
    emit(ch, data) { socketEmits.push({ ch, data }); }
  },
  i18n: { localize: (k) => k, format: (k) => k },
  paused: false
};
globalThis.CONST = {
  WALL_DOOR_STATES: { CLOSED: 0, OPEN: 1, LOCKED: 2 },
  WALL_DOOR_TYPES: { NONE: 0, DOOR: 1, SECRET: 2 }
};
globalThis.foundry = {
  utils: {
    escapeHTML: (s) => String(s ?? ''),
    getProperty: (o, p) => p.split('.').reduce((a, k) => a?.[k], o)
  }
};
globalThis.canvas = { ready: true, scene: { id: 'scene1', walls: new Map() }, tokens: { get: () => null, placeables: [] } };
globalThis.ui = { notifications: { info() {}, warn() {}, error() {} } };

// Import socket-manager & initialize listener
const socketMod = await import('./socket-manager.mjs');
for (const fn of hooks.get('ready') ?? []) fn();
assert.equal(typeof rawSocketListener, 'function', 'socket listener attached on ready');

// 1. VignetteAPI._handleRemoteCommand: ignores spoofed payload.from, checks senderId
const { VignetteAPI } = await import('../vignette/api/VignetteAPI.mjs').catch(() => import('../vignette/api/VignetteAPI.js'));
const apiCalls = [];
const vApi = new VignetteAPI({
  getRenderer: () => ({
    setGradient() {},
    setClass() {},
    setLayerMeta() {},
    fadeTo: async (_l, v) => { apiCalls.push(v); }
  }),
  getPopup: () => ({ trigger: () => { apiCalls.push('popup'); } }),
  getStatus: () => ({ update() {}, registerStatus() {}, unregisterStatus() {}, getStatus() {}, getStatuses: () => [] }),
  getHealth: () => ({ update() {} })
});
vApi._handleRemoteCommand({ action: 'flash', hex: '#ff0000', from: 'gm1' }, 'p1');
assert.equal(apiCalls.length, 0, 'VignetteAPI rejects spoofed payload.from=gm1 from non-GM senderId=p1');
vApi._handleRemoteCommand({ action: 'flash', hex: '#ff0000', from: 'gm1' }, null);
assert.equal(apiCalls.length, 0, 'VignetteAPI rejects missing senderId');
vApi._handleRemoteCommand({ action: 'flash', hex: '#ff0000' }, 'gm1');
assert.deepEqual(apiCalls, ['popup'], 'VignetteAPI accepts authenticated GM senderId');
console.log('OK   vignette-sender-auth');

// 2. HealthLayer ExtendedNumberField null / NaN / Infinity safety
const { HealthLayer } = await import('../vignette/layers/HealthLayer.js');
const hlCalls = [];
const hl = new HealthLayer({
  getLayerOpacity: () => 0.8,
  fadeTo: (_l, v) => hlCalls.push(v),
  _layers: {}
});
for (const hp of [{ value: null, max: 10 }, { value: 5, max: null }, { value: NaN, max: 10 }, { value: 5, max: Infinity }, { value: 0, max: 10 }]) {
  hlCalls.length = 0;
  hl.update({ system: { attributes: { hp } } });
  assert.ok(hlCalls.every((v) => Number.isFinite(v) && v === 0), `HealthLayer sets 0 for hp=${JSON.stringify(hp)}`);
}
hlCalls.length = 0;
hl.update({ system: { attributes: { hp: { value: 1, max: 10 } } } });
assert.ok(hlCalls.length === 1 && Number.isFinite(hlCalls[0]) && hlCalls[0] > 0, 'HealthLayer computes finite positive intensity for low HP');
console.log('OK   health-layer-extended-number');

// 3. Static socket dispatch regression check via socket-manager
let seenSender = null;
let calls = 0;
socketMod.registerRawHandler('test:auth', (_d, s) => { calls++; seenSender = s; });
rawSocketListener({ ns: 'test:auth', from: 'gm1' }, 'p1');
assert.equal(calls, 1);
assert.equal(seenSender, 'p1', 'socket-manager passes server senderId, not payload.from');
rawSocketListener({ ns: 'test:auth', from: 'gm1' }, undefined);
assert.equal(seenSender, null, 'socket-manager passes null when server senderId missing');
console.log('OK   socket-manager-sender-forwarding');

// 4. two-way-doors rejects spoofed msg.userId=gm1 from player senderId
const doorUpdates = [];
const lockedDoorDoc = {
  id: 'door1',
  door: CONST.WALL_DOOR_TYPES.DOOR,
  ds: CONST.WALL_DOOR_STATES.LOCKED,
  animation: { type: 'swing', texture: 'door.png', direction: 1 },
  flags: { showstopper: { bidirectionalDoor: true } },
  getFlag: (s, k) => (s === 'showstopper' && k === 'bidirectionalDoor') ? true : undefined,
  update: async (patch) => { doorUpdates.push(patch); }
};
globalThis.canvas.scene.walls.set('door1', lockedDoorDoc);
globalThis.game.scenes = { get: () => globalThis.canvas.scene };
const twoWay = await import('../general/two-way-doors.mjs');
twoWay.registerTwoWayDoors();
rawSocketListener({ ns: 'two-way-door', action: 'openWithDirection', sceneId: 'scene1', wallId: 'door1', direction: -1, userId: 'gm1' }, 'p1');
await new Promise((r) => setTimeout(r, 10));
assert.equal(doorUpdates.length, 0, 'two-way-doors rejects spoofed userId=gm1 from non-GM senderId=p1 on locked door');
rawSocketListener({ ns: 'two-way-door', action: 'openWithDirection', sceneId: 'scene1', wallId: 'door1', direction: -1, userId: 'gm1' }, null);
await new Promise((r) => setTimeout(r, 10));
assert.equal(doorUpdates.length, 0, 'two-way-doors rejects missing senderId');
rawSocketListener({ ns: 'two-way-door', action: 'openWithDirection', sceneId: 'scene1', wallId: 'door1', direction: -1 }, 'gm1');
await new Promise((r) => setTimeout(r, 10));
assert.ok(doorUpdates.length >= 1, 'two-way-doors allows authenticated GM senderId');
console.log('OK   two-way-doors-sender-auth');

// 5. Verify no broken getSocket().emitRaw(...) remains in emitted JS/MJS and socket handlers check senderId
const finSrc = fs.readFileSync(path.join(scriptsRoot, 'cut-ins', 'finishers', 'finisher-effect.mjs'), 'utf8');
assert.ok(!finSrc.includes('.emitRaw('), 'finisher-effect.mjs must not call non-existent getSocket().emitRaw');
assert.ok(finSrc.includes("executeForOthers('finisher:showToken'"), 'finisher-effect.mjs uses executeForOthers for token recovery');
assert.ok(finSrc.includes('showFinisher:${this.id}'), 'finisher-effect.mjs registers showFinisher handler');
const preloadSrc = fs.readFileSync(path.join(scriptsRoot, 'utils', 'preload.mjs'), 'utf8');
assert.ok(preloadSrc.includes('isGM'), 'preload.mjs enforces GM-only senderId');
const bloodEntrySrc = fs.readFileSync(path.join(scriptsRoot, 'blood', 'entry.mjs'), 'utf8');
assert.ok(!bloodEntrySrc.includes('game.users.get(data.from)'), 'blood/entry.mjs no longer trusts spoofable data.from');
const bloodPartSrc = fs.readFileSync(path.join(scriptsRoot, 'blood', 'particles.mjs'), 'utf8');
assert.ok(!bloodPartSrc.includes('game.users.get(data.from)'), 'blood/particles.mjs no longer trusts spoofable data.from');
console.log('OK   static-socket-and-recovery-checks');

console.log('ALL SOCKET-AUTH & HARDENING SMOKE TESTS PASSED');
