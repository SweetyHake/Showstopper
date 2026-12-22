#!/usr/bin/env node
/**
 * Unit & integration smoke suite for Showstopper Global Time Dilation (`scripts/core/time-dilation.mjs`).
 *
 * Covers:
 *  1. Smooth real-time ramps (slow-mo, speed-up, snap peak -> settle to 1.0)
 *  2. Full freeze (`scale = 0`) and guaranteed unfreeze via unscaled ramp clock
 *  3. Composable named layers (`id` + `priority`) & isolated reset vs full clear
 *  4. Scaled simulation timers (`setTimeout`, `wait`) under dynamic `scale(t)` curves
 *  5. Sequencer CanvasEffect bridge (`_setTimeout`, `_fadeOut` delay deferral,
 *     `_calculateDuration`, `playMedia`, `_destroyDependencies`, `playbackRate` & <0.0625 pause/resume)
 *  6. `markExempt` isolation for exempt Sequencer effects & videos
 *  7. Network sync over native `module.showstopper` socket & hard reset on `canvasTearDown`
 *  8. Edge cases: NaN/negative/huge scale clamping, `duration: 0`, `onChange` unsubscribe, `getCameraDeltaSec`
 */

import assert from 'node:assert/strict';

/* ── Minimal Foundry + PIXI + Sequencer Mocks ── */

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


const hooks = new Map();
globalThis.Hooks = {
  on(ev, fn) {
    if (!hooks.has(ev)) hooks.set(ev, []);
    hooks.get(ev).push(fn);
  },
  once(ev, fn) {
    const wrap = (...a) => {
      const list = hooks.get(ev);
      if (list) {
        const i = list.indexOf(wrap);
        if (i >= 0) list.splice(i, 1);
      }
      return fn(...a);
    };
    this.on(ev, wrap);
  },
  callAll(ev, ...args) {
    for (const fn of [...(hooks.get(ev) ?? [])]) fn(...args);
  }
};

const socketEmits = [];
const socketListeners = new Map();
const settingsStore = new Map();
let controlsRenderCount = 0;

globalThis.game = {
  user: { id: 'gm1', isGM: true },
  users: [
    { id: 'gm1', isGM: true, active: true },
    { id: 'player1', isGM: false, active: true }
  ],
  modules: new Map([['showstopper', { id: 'showstopper', api: null }]]),
  socket: {
    on(ch, fn) { socketListeners.set(ch, fn); },
    emit(ch, payload) { socketEmits.push({ ch, payload }); }
  },
  settings: {
    register(_mod, key, def) { settingsStore.set(key, def.default); },
    get(_mod, key) { return settingsStore.get(key); }
  },
  keybindings: {
    register() {}
  }
};

globalThis.ui = {
  controls: { render() { controlsRenderCount++; } }
};

function makeTicker() {
  const listeners = new Set();
  return {
    speed: 1,
    elapsedMS: 16,
    deltaMS: 16,
    deltaTime: 1,
    add(fn) { listeners.add(fn); },
    remove(fn) { listeners.delete(fn); },
    get count() { return listeners.size; },
    step(rawMs = 16) {
      this.elapsedMS = rawMs;
      this.deltaMS = rawMs * this.speed;
      this.deltaTime = this.deltaMS * 0.06;
      for (const fn of [...listeners]) fn(this.deltaTime);
    }
  };
}

const appTicker = makeTicker();
const sharedTicker = makeTicker();

globalThis.PIXI = {
  UPDATE_PRIORITY: { HIGH: 25, NORMAL: 0, LOW: -25 },
  BLEND_MODES: { NORMAL: 0, ADD: 1, MULTIPLY: 2 },
  Ticker: { shared: sharedTicker, targetFPMS: 0.06 },
  Texture: { WHITE: {} },
  Sprite: class MockSprite {
    constructor() {
      this.position = { set(x, y) { this.x = x; this.y = y; } };
      this.alpha = 1;
      this.visible = true;
      this.destroyed = false;
    }
    destroy() { this.destroyed = true; }
  },
  utils: { BaseTextureCache: {} }
};

const stageChildren = [];
globalThis.canvas = {
  app: { ticker: appTicker },
  dimensions: { width: 4000, height: 4000 },
  interface: {
    addChild(c) { c.parent = this; stageChildren.push(c); },
    removeChild(c) { const i = stageChildren.indexOf(c); if (i >= 0) stageChildren.splice(i, 1); c.parent = null; }
  },
  tiles: { placeables: [] },
  tokens: { placeables: [] }
};

// Mock Foundry v14 CanvasAnimation faithful to foundry.mjs (static animations, async microtask ticker.add, time*ticker.speed)
class MockFoundryCanvasAnimation {
  static STATES = Object.freeze({ FAILED: -2, TERMINATED: -1, WAITING: 0, RUNNING: 1, COMPLETED: 2 });
  static animations = {};
  static get ticker() { return appTicker; }

  static terminateAnimation(name) {
    this.animations[name]?.resolve(false);
  }

  static #animateFrame(elapsedMS, animation) {
    animation.time += elapsedMS;
    const complete = animation.time >= animation.duration;
    const pt = complete ? 1 : (animation.duration > 0 ? animation.time / animation.duration : 1);
    const pa = animation.easing ? animation.easing(pt) : pt;
    for (const a of animation.attributes) {
      a.done = a.delta * pa;
      a.parent[a.attribute] = pa === 1 ? a.to : (a.from + a.done);
    }
    if (animation.ontick) animation.ontick(elapsedMS, animation);
    if (complete) animation.resolve(true);
  }

  static animate(attributes, { context = {}, name, time = 0, duration = 1000, easing, ontick, priority, wait } = {}) {
    if (name) this.terminateAnimation(name);
    name ||= Symbol('CanvasAnimation');
    attributes = attributes.map((a) => {
      a.from = a.from ?? a.parent[a.attribute];
      a.delta = a.to - a.from;
      a.done = 0;
      return a;
    });
    const animation = {
      attributes, context, duration, easing, name, ontick, time: 0, wait,
      state: MockFoundryCanvasAnimation.STATES.WAITING
    };
    animation.fn = (delta) => {
      MockFoundryCanvasAnimation.#animateFrame(delta / PIXI.Ticker.targetFPMS, animation);
    };
    const promise = new Promise(async (resolve, reject) => {
      animation.resolve = (completed) => {
        if (animation.state === 0 || animation.state === 1) {
          animation.state = completed ? 2 : -1;
          resolve(completed);
        }
      };
      animation.reject = (err) => {
        if (animation.state === 0 || animation.state === 1) {
          animation.state = -2;
          reject(err);
        }
      };
      try {
        if (wait instanceof Promise) await wait;
        if (animation.state === 0) {
          animation.state = 1;
          MockFoundryCanvasAnimation.#animateFrame(time * this.ticker.speed, animation);
          if (animation.state === 1) {
            await Promise.resolve();
            if (animation.state === 1) {
              this.ticker.add(animation.fn, context, priority);
            }
          }
        }
      } catch (err) {
        animation.reject(err);
      }
    }).finally(() => {
      this.ticker.remove(animation.fn, context);
      if (this.animations[name] === animation) delete this.animations[name];
    });
    animation.promise = promise;
    this.animations[name] = animation;
    return promise;
  }
}

globalThis.foundry = {
  canvas: {
    animation: {
      CanvasAnimation: MockFoundryCanvasAnimation
    }
  }
};

// Mock HTMLVideoElement & Sequencer CanvasEffect
class MockVideo {
  constructor(rate = 1) {
    this.tagName = 'VIDEO';
    this.playbackRate = rate;
    this.paused = false;
    this.playCalls = 0;
    this.pauseCalls = 0;
  }
  play() { this.paused = false; this.playCalls++; return Promise.resolve(); }
  pause() { this.paused = true; this.pauseCalls++; }
}

const seqEffects = [];
class MockCanvasEffect {
  constructor(data = {}) {
    this.id = `eff-${seqEffects.length + 1}`;
    this.data = { playbackRate: 1, ...data };
    this._totalDuration = data.duration ?? 1000;
    this._ended = false;
    this.destroyed = false;
    this._timeouts = new Set();
    this.fadeOutTriggered = [];
    this.video = new MockVideo(this.data.playbackRate);
    this.sprite = { video: this.video, playbackRate: this.data.playbackRate };
  }
  _setTimeout(fn, ms) {
    const id = setTimeout(fn, ms);
    this._timeouts.add(id);
    return id;
  }
  _destroyDependencies() {
    this._ended = true;
    for (const id of this._timeouts) clearTimeout(id);
    this._timeouts.clear();
  }
  _calculateDuration() {
    const r = this.data.playbackRate || 1;
    this.sprite.playbackRate = r;
    this.video.playbackRate = r;
  }
  async playMedia() {
    await this.video.play();
  }
  _fadeOut(immediate = false) {
    this.fadeOutTriggered.push({ immediate, at: timeAPI.now() });
    return (this.data.fadeOut?.duration ?? 0);
  }
  _scaleOut(immediate = false) { return immediate ? 0 : 0; }
  _rotateOut(immediate = false) { return immediate ? 0 : 0; }
}

globalThis.Sequencer = {
  EffectManager: {
    effects: seqEffects,
    async _playEffect(data) {
      const eff = new MockCanvasEffect(data);
      seqEffects.push(eff);
      return eff;
    }
  }
};

class MockWaitSection {
  constructor(ms) { this._waitDuration = ms; }
  async run() { throw new Error('unpatched WaitSection.run should not execute'); }
}
globalThis.Sequence = class MockSequence {
  constructor() { this.sections = []; }
  wait(ms = 1) { this.sections.push(new MockWaitSection(ms)); return this; }
};

let audioCtxCreatedCount = 0;
globalThis.AudioContext = class MockAudioContext {
  constructor() {
    audioCtxCreatedCount++;
    this.state = 'running';
    this.currentTime = 0;
    this.destination = {};
  }
  createOscillator() {
    return {
      type: 'sine',
      frequency: { setValueAtTime() {}, exponentialRampToValueAtTime() {} },
      connect() {}, start() {}, stop() {}
    };
  }
  createGain() {
    return {
      gain: { setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} },
      connect() {}
    };
  }
  createBiquadFilter() {
    return {
      type: 'lowpass',
      frequency: { setValueAtTime() {}, exponentialRampToValueAtTime() {} },
      connect() {}
    };
  }
};

// Import compiled module
const {
  timeAPI,
  timeController,
  percentToScale,
  scaleToPercent,
  getTimeScale,
  getTimePercent,
  getTokenTimeScale,
  getTokenScaledDeltaMS,
  isTokenTimeIgnored,
  getRawDeltaMS,
  getScaledDeltaMS,
  getCameraDeltaSec,
  installCanvasAnimationBridge,
  installSequencerBridge
} = await import('./time-dilation.mjs');

Hooks.callAll('init');
Hooks.callAll('ready');

function assertNear(actual, expected, eps, msg) {
  assert.ok(Math.abs(actual - expected) <= eps, `${msg}: expected ~${expected}, got ${actual}`);
}

/* ── Test 1: Public API registration & defaults ── */
assert.equal(globalThis.showstopper.time, timeAPI, 'registered on globalThis.showstopper.time');
assert.equal(game.modules.get('showstopper').api.time, timeAPI, 'registered on module.api.time');
assert.equal(timeAPI.scale, 1);
assert.equal(timeAPI.isActive, false);
assert.equal(appTicker.speed, 1);
assert.equal(sharedTicker.speed, 1);
console.log('OK   api-registration');

/* ── Test 2: Smooth real-time ramp + PIXI ticker sync ── */
const rampDone = timeAPI.set(0.2, { duration: 200, easing: 'linear', local: true });
for (let i = 0; i < 5; i++) appTicker.step(20); // 100ms elapsed -> halfway (0.6)
assertNear(timeAPI.scale, 0.6, 0.02, 'halfway ramp');
assertNear(appTicker.speed, 0.6, 0.02, 'appTicker.speed synced');
assertNear(sharedTicker.speed, 0.6, 0.02, 'sharedTicker.speed synced');
for (let i = 0; i < 5; i++) appTicker.step(20); // 200ms elapsed -> 0.2
await rampDone;
assertNear(timeAPI.scale, 0.2, 1e-4, 'ramp settled at 0.2');
assert.equal(timeAPI.isSlowMo, true);
assert.equal(getTimeScale(), 0.2);
console.log('OK   smooth-ramp-and-tickers');

/* ── Test 3: Full freeze (scale = 0) & guaranteed unfreeze ── */
await timeAPI.freeze({ duration: 0, local: true });
assert.equal(timeAPI.scale, 0);
assert.equal(timeAPI.isFrozen, true);
assert.equal(appTicker.speed, 0);
// Camera stays responsive during freeze when affectCamera is false!
appTicker.step(20);
assert.equal(appTicker.deltaMS, 0, 'ticker deltaMS is 0 during freeze');
assert.equal(getScaledDeltaMS(), 0, 'getScaledDeltaMS is 0 during freeze');
assertNear(getRawDeltaMS(), 20, 0.01, 'getRawDeltaMS still reports real frame ms');
assertNear(getCameraDeltaSec(), 0.02, 0.001, 'camera delta stays responsive during freeze');

// Now smoothly unfreeze out of scale=0!
const unfreezeProm = timeAPI.reset({ duration: 100, easing: 'linear', local: true });
for (let i = 0; i < 5; i++) appTicker.step(20);
await unfreezeProm;
assertNear(timeAPI.scale, 1.0, 1e-4, 'unfroze smoothly back to 1.0');
assert.equal(timeAPI.isActive, false);
assert.equal(appTicker.count, 0, 'controller auto-idled ticker when back to 1.0');
console.log('OK   freeze-and-unfreeze');

/* ── Test 4: Layered priorities & isolated reset ── */
await timeAPI.set(0.4, { id: 'ambient', priority: 0, duration: 0, local: true });
await timeAPI.set(0.1, { id: 'ult', priority: 5, duration: 0, local: true });
assertNear(timeAPI.scale, 0.1, 1e-4, 'higher priority layer wins');
await timeAPI.reset({ id: 'ult', duration: 0, local: true });
assertNear(timeAPI.scale, 0.4, 1e-4, 'resetting higher layer falls back to lower layer');
await timeAPI.set(0.2, { id: 'ambient2', priority: 0, duration: 0, local: true });
assertNear(timeAPI.scale, 0.2, 1e-4, 'equal priority slow-mo picks minimum scale');
await timeAPI.clear({ duration: 0, local: true });
assertNear(timeAPI.scale, 1.0, 1e-4, 'clear removes all layers');
console.log('OK   layers-and-priorities');

/* ── Test 5: Snap acceleration burst (2.4 -> 1.0) ── */
await timeAPI.set(0.12, { id: 'bt', duration: 0, local: true });
const snapProm = timeAPI.snap(2.4, { id: 'bt', duration: 200, easing: 'linear', local: true });
assertNear(timeAPI.scale, 2.4, 1e-4, 'snap jumps immediately to peak');
for (let i = 0; i < 5; i++) appTicker.step(20); // 100ms -> 1.7
assertNear(timeAPI.scale, 1.7, 0.02, 'snap mid-settle');
for (let i = 0; i < 5; i++) appTicker.step(20); // 200ms -> 1.0
await snapProm;
assertNear(timeAPI.scale, 1.0, 1e-4, 'snap settles cleanly to 1.0');
console.log('OK   snap-acceleration');

/* ── Test 6: Scaled timers under dynamic time curve ── */
await timeAPI.set(0.25, { duration: 0, local: true });
let fired = false;
timeAPI.setTimeout(() => { fired = true; }, 100); // 100 game ms = 400 real ms at 0.25x
for (let i = 0; i < 10; i++) appTicker.step(20); // 200 real ms = 50 game ms
assert.equal(fired, false, 'scaled timer must not fire at 50 game ms');
await timeAPI.set(2.0, { duration: 0, local: true }); // speed up to 2x! remaining 50 game ms = 25 real ms
appTicker.step(10); // +20 game ms (70)
assert.equal(fired, false, 'scaled timer still pending at 70 game ms');
appTicker.step(20); // +40 game ms (110 >= 100)
assert.equal(fired, true, 'scaled timer fires immediately once integral reaches 100 game ms');
await timeAPI.clear({ duration: 0, local: true });
console.log('OK   scaled-timers-integral');

/* ── Test 7: Sequencer bridge (video playbackRate, pause on freeze, scaled _setTimeout, deferred _fadeOut) ── */
assert.equal(installSequencerBridge(), true);
await timeAPI.set(0.2, { duration: 0, local: true });

const eff = await Sequencer.EffectManager._playEffect({
  playbackRate: 1.5,
  duration: 500,
  fadeOut: { duration: 100, delay: 0 }
});
eff._calculateDuration();
await eff.playMedia();
assertNear(eff.video.playbackRate, 0.3, 0.01, 'video playbackRate = base(1.5) * scale(0.2)');

let ended = false;
eff._setTimeout(() => { ended = true; }, 500);
eff._fadeOut(); // delay = 500 - 100 = 400 game ms

// Advance 1000 real ms at 0.2x = 200 game ms -> neither fadeOut (400) nor end (500) should have fired
for (let i = 0; i < 50; i++) appTicker.step(20);
assert.equal(ended, false, 'Sequencer effect does not end early in slow-mo');
assert.equal(eff.fadeOutTriggered.length, 0, 'Sequencer fadeOut does not fire early in slow-mo');

// Freeze time -> video pauses cleanly
await timeAPI.freeze({ duration: 0, local: true });
assert.equal(eff.video.paused, true, 'video pauses below 0.0625 rate');

// Accelerate to 1.0x -> video resumes at original baseRate (1.5) and remaining timers finish accurately
await timeAPI.clear({ duration: 0, local: true });
assert.equal(eff.video.paused, false, 'video resumes on return to 1.0');
assertNear(eff.video.playbackRate, 1.5, 0.01, 'video restores base playbackRate 1.5');

// Remaining game ms: 200ms until fadeOut (400), 300ms until end (500)
for (let i = 0; i < 11; i++) appTicker.step(20); // +220ms -> 420 game ms
assert.equal(eff.fadeOutTriggered.length, 1, 'deferred fadeOut fires right at 400 game ms');
assert.equal(ended, false, 'end timeout still pending at 420 game ms');
for (let i = 0; i < 5; i++) appTicker.step(20); // +100ms -> 520 game ms
assert.equal(ended, true, 'end timeout fires at 500 game ms');

// Exempt effect stays at 1.0x even in slow-mo
const exemptEff = await Sequencer.EffectManager._playEffect({ playbackRate: 1.0, duration: 400 });
timeAPI.markExempt(exemptEff, true);
await timeAPI.set(0.15, { duration: 0, local: true });
exemptEff._calculateDuration();
assertNear(exemptEff.video.playbackRate, 1.0, 0.01, 'exempt effect keeps 1.0x playbackRate');

// _destroyDependencies cancels pending scaled timers
let leakFired = false;
const eff2 = await Sequencer.EffectManager._playEffect({ duration: 200 });
eff2._setTimeout(() => { leakFired = true; }, 100);
eff2._destroyDependencies();
for (let i = 0; i < 40; i++) appTicker.step(20);
assert.equal(leakFired, false, 'destroyed Sequencer effect cancels its scaled timers');

// wrapOutAnim edge cases: positive cfgDelay > duration AND numeric immediate (PersistentCanvasEffect.endEffect)
await timeAPI.set(0.25, { duration: 0, local: true });
const effPosDelay = await Sequencer.EffectManager._playEffect({
  duration: 600,
  fadeOut: { duration: 100, delay: 200 } // delay = 600 - 100 + 200 = 700, dur - cfgDelay = -100 -> 0 residual
});
effPosDelay._fadeOut();
for (let i = 0; i < 100; i++) appTicker.step(20); // 2000 real ms * 0.25 = 500 game ms (< 700)
assert.equal(effPosDelay.fadeOutTriggered.length, 0, 'positive-delay fadeOut waits on scaled clock');
for (let i = 0; i < 45; i++) appTicker.step(20); // +225 game ms -> 725 >= 700
assert.equal(effPosDelay.fadeOutTriggered.length, 1, 'positive-delay fadeOut triggers at 700 game ms');
assert.equal(effPosDelay.fadeOutTriggered[0].immediate, -100, 'passes dur - cfgDelay (-100) so Sequencer residual delay is 0');

const effPersist = await Sequencer.EffectManager._playEffect({
  duration: 1000,
  fadeOut: { duration: 100, delay: 0 }
});
effPersist._fadeOut(400); // numeric extraEndDuration = 400 -> delay = 300 game ms
for (let i = 0; i < 40; i++) appTicker.step(20); // 200 game ms (< 300)
assert.equal(effPersist.fadeOutTriggered.length, 0, 'PersistentCanvasEffect extraEndDuration fadeOut waits on scaled clock');
for (let i = 0; i < 25; i++) appTicker.step(20); // +125 -> 325 >= 300
assert.equal(effPersist.fadeOutTriggered.length, 1, 'PersistentCanvasEffect extraEndDuration fadeOut fires at 300 game ms');

// WaitSection scaled run
let waitResolved = false;
const waitSec = new Sequence().wait(100).sections[0];
const waitProm = waitSec.run().then(() => { waitResolved = true; });
for (let i = 0; i < 15; i++) appTicker.step(20); // 300 real ms * 0.25 = 75 game ms
await Promise.resolve();
assert.equal(waitResolved, false, 'Sequence.wait(100) does not resolve early at 75 game ms');
for (let i = 0; i < 10; i++) appTicker.step(20); // +50 game ms -> 125 >= 100
await waitProm;
assert.equal(waitResolved, true, 'Sequence.wait(100) resolves on scaled clock');
await timeAPI.clear({ duration: 0, local: true });
console.log('OK   sequencer-bridge-full');

/* ── Test 8: Network broadcast, GM auth, AudioContext reuse, canvasTearDown, SceneControls ── */
socketEmits.length = 0;
await timeAPI.set(0.3, { duration: 0, broadcast: true });
assert.equal(socketEmits.length, 1, 'broadcast emits on module.showstopper');
assert.equal(socketEmits[0].payload.ns, 'ss:time-dilation');
assert.equal(socketEmits[0].payload.senderId, 'gm1');
assert.equal(socketEmits[0].payload.scale, 0.3);

// Non-GM remote message (and spoofed payload.senderId) must be rejected!
const rawListener = socketListeners.get('module.showstopper');
rawListener({ ns: 'ss:time-dilation', senderId: 'player1', action: 'reset', options: { all: true, duration: 0 } }, 'player1');
assertNear(timeAPI.scale, 0.3, 1e-4, 'remote socket message from non-GM is ignored');
rawListener({ ns: 'ss:time-dilation', senderId: 'gm1', action: 'reset', options: { all: true, duration: 0 } }, 'player1');
assertNear(timeAPI.scale, 0.3, 1e-4, 'spoofed payload.senderId=gm1 from player1 is ignored');
rawListener({ ns: 'ss:time-dilation', action: 'reset', options: { all: true, duration: 0 } });
assertNear(timeAPI.scale, 0.3, 1e-4, 'remote socket message without senderId is ignored');

// Non-GM local caller cannot broadcast even with broadcast: true
game.user = { id: 'player1', isGM: false };
socketEmits.length = 0;
await timeAPI.set(0.5, { duration: 0, broadcast: true });
assert.equal(socketEmits.length, 0, 'non-GM cannot emit broadcast socket message');
game.user = { id: 'gm1', isGM: true };

// Authorized GM remote reset restores 1.0 (authenticated via 2nd socket arg)
rawListener({ ns: 'ss:time-dilation', senderId: 'gm1', action: 'reset', options: { all: true, duration: 0 } }, 'gm1');
assertNear(timeAPI.scale, 1.0, 1e-4, 'remote socket reset from GM restores 1.0');

// AudioContext reuse (no leak across multiple SFX invocations)
timeAPI.playWarpSfx('enter');
timeAPI.playWarpSfx('exit');
timeAPI.playWarpSfx('enter');
assert.equal(audioCtxCreatedCount, 1, 'fallback AudioContext is cached and reused without leaking');

// Edge cases: NaN, negative, huge scale, onChange unsubscribe, canvasTearDown
const seen = [];
const unsub = timeAPI.onChange((s) => seen.push(s));
await timeAPI.set(NaN, { duration: 0, local: true });
assert.equal(timeAPI.scale, 1.0, 'NaN falls back safely to 1.0');
await timeAPI.set(-5, { duration: 0, local: true });
assert.equal(timeAPI.scale, 0, 'negative clamps to 0');
await timeAPI.set(999, { duration: 0, local: true });
assert.equal(timeAPI.scale, 8, 'huge scale clamps to MAX_SCALE (8)');
unsub();
const countBefore = seen.length;
await timeAPI.set(0.5, { duration: 0, local: true });
assert.equal(seen.length, countBefore, 'unsubscribed listener is not called');

// canvasTearDown hard-resets everything
Hooks.callAll('canvasTearDown');
assert.equal(timeAPI.scale, 1.0, 'canvasTearDown resets scale to 1.0');
assert.equal(appTicker.speed, 1.0, 'canvasTearDown resets ticker.speed to 1.0');
assert.equal(timeAPI.isActive, false, 'canvasTearDown clears active state');

// Scene controls: time-dilation toolbar button is intentionally not registered
const controls = { tokens: { tools: {} } };
Hooks.callAll('getSceneControlButtons', controls);
assert.equal('ss-time-dilation' in controls.tokens.tools, false, 'GM toolbar button is not registered');
Hooks.callAll('canvasTearDown');
console.log('OK   network-teardown-edge-cases');

/* ── Test 9: Real-time Audio Bridge (WebAudio AudioBufferSourceNode, HTMLAudioElement, Foundry Sound._play) ── */
const mockPlaying = new Map();
game.audio = { playing: mockPlaying };

class MockAudioBufferSourceNode {
  constructor() {
    this.context = { currentTime: 1.5 };
    this.playbackRate = {
      value: 1,
      cancelScheduledValues() {},
      setValueAtTime(v) { this.value = v; }
    };
    this._listeners = new Map();
  }
  start() {}
  addEventListener(ev, fn) { this._listeners.set(ev, fn); }
  emitEnded() { this._listeners.get('ended')?.(); }
}

class MockHTMLAudioElement {
  constructor() {
    this.tagName = 'AUDIO';
    this.playbackRate = 1;
    this.preservesPitch = true;
    this.paused = false;
    this.ended = false;
    this._listeners = new Map();
  }
  pause() { this.paused = true; }
  play() { this.paused = false; return Promise.resolve(); }
  addEventListener(ev, fn) { this._listeners.set(ev, fn); }
}

class MockFoundrySound {
  constructor(srcNode, el = null) {
    this.sourceNode = srcNode;
    this.element = el;
  }
  _play() {
    mockPlaying.set(this, this);
  }
}

globalThis.foundry = globalThis.foundry ?? {};
globalThis.foundry.audio = { Sound: MockFoundrySound };
assert.equal(timeAPI.installAudioBridge(), true, 'installAudioBridge patches foundry.audio.Sound');

const bufNode = new MockAudioBufferSourceNode();
const htmlEl = new MockHTMLAudioElement();
const sndBuf = new MockFoundrySound(bufNode, null);
const sndEl = new MockFoundrySound(null, htmlEl);
sndBuf._play();
sndEl._play();

// Slow-mo scales both WebAudio buffer node and HTMLAudioElement + disables pitch preservation
await timeAPI.set(0.22, { duration: 0, local: true });
assertNear(bufNode.playbackRate.value, 0.22, 0.005, 'WebAudio buffer node slows to 0.22x');
assertNear(htmlEl.playbackRate, 0.22, 0.005, 'HTMLAudioElement slows to 0.22x');
assert.equal(htmlEl.preservesPitch, false, 'HTMLAudioElement disables pitch preservation in slow-mo');

// Newly started sound while already in slow-mo immediately inherits current scale!
const lateBuf = new MockAudioBufferSourceNode();
const lateSnd = new MockFoundrySound(lateBuf, null);
lateSnd._play();
assertNear(lateBuf.playbackRate.value, 0.22, 0.005, 'sound started mid-slow-mo immediately plays at 0.22x');

// Full freeze (0x): AudioBufferSourceNode drops to 0, HTMLAudioElement pauses cleanly
await timeAPI.freeze({ duration: 0, local: true });
assertNear(bufNode.playbackRate.value, 0, 1e-4, 'WebAudio buffer node freezes to 0x');
assert.equal(htmlEl.paused, true, 'HTMLAudioElement pauses on freeze');

// Snap acceleration (1.8x -> 1.0x): audio speeds up then settles back to 1.0x
const snapAudioProm = timeAPI.snap(1.8, { duration: 100, easing: 'linear', local: true });
assertNear(bufNode.playbackRate.value, 1.8, 0.005, 'WebAudio buffer node accelerates to 1.8x on snap');
assertNear(htmlEl.playbackRate, 1.8, 0.005, 'HTMLAudioElement accelerates to 1.8x on snap');
assert.equal(htmlEl.paused, false, 'HTMLAudioElement resumes on snap');
for (let i = 0; i < 5; i++) appTicker.step(20);
await snapAudioProm;
assertNear(bufNode.playbackRate.value, 1.0, 0.005, 'WebAudio buffer node restores 1.0x');
assertNear(htmlEl.playbackRate, 1.0, 0.005, 'HTMLAudioElement restores 1.0x');
assert.equal(htmlEl.preservesPitch, true, 'HTMLAudioElement restores preservesPitch');

// Exempt audio & affectAudio: false
const exemptBuf = new MockAudioBufferSourceNode();
timeAPI.markExempt(exemptBuf, true);
const exemptSnd = new MockFoundrySound(exemptBuf, null);
exemptSnd._play();
await timeAPI.set(0.25, { duration: 0, local: true });
assertNear(exemptBuf.playbackRate.value, 1.0, 0.005, 'exempt audio node stays at 1.0x');
await timeAPI.clear({ duration: 0, local: true });
await timeAPI.set(0.25, { duration: 0, affectAudio: false, local: true });
assertNear(bufNode.playbackRate.value, 1.0, 0.005, 'affectAudio: false leaves audio at 1.0x');
await timeAPI.clear({ duration: 0, local: true });
mockPlaying.clear();
console.log('OK   audio-bridge-realtime');

/* ── Test 10: Arbitrary Slowdown Percentage (1..100%, 100% = full time stop) ── */
assertNear(percentToScale(0), 1.0, 1e-6, '0% -> 1.0x');
assertNear(percentToScale(1), 0.99, 1e-6, '1% -> 0.99x');
assertNear(percentToScale(50), 0.50, 1e-6, '50% -> 0.50x');
assertNear(percentToScale(75), 0.25, 1e-6, '75% -> 0.25x');
assertNear(percentToScale(99), 0.01, 1e-6, '99% -> 0.01x');
assertNear(percentToScale(100), 0.0, 1e-6, '100% -> 0.0x (complete stop)');
assert.equal(scaleToPercent(1.0), 0);
assert.equal(scaleToPercent(0.99), 1);
assert.equal(scaleToPercent(0.25), 75);
assert.equal(scaleToPercent(0.0), 100);
assert.equal(scaleToPercent(2.0), 0);

const pctEvents = [];
const unsubPct = timeAPI.onChange((scale, prevScale, pct, prevPct) => {
  pctEvents.push({ scale, prevScale, pct, prevPct });
});

for (const pct of [1, 17, 42.5, 75, 99, 100]) {
  await timeAPI.setPercent(pct, { duration: 0, local: true });
  assertNear(timeAPI.percent, pct, 0.01, `setPercent(${pct}) -> time.percent`);
  assertNear(getTimePercent(), pct, 0.01, `getTimePercent() matches ${pct}`);
  assertNear(timeAPI.scale, (100 - pct) / 100, 1e-5, `setPercent(${pct}) -> scale`);
}
assert.equal(timeAPI.isFrozen, true, '100% slowdown is full time stop (isFrozen === true)');
assert.equal(appTicker.speed, 0, '100% slowdown sets ticker.speed = 0');
assert.equal(timeAPI.getLayers()[0].percent, 100, 'layer reports percent = 100');
assert.equal(pctEvents.at(-1).pct, 100, 'onChange receives percent argument');

// setPercent(0) restores normal time
await timeAPI.setPercent(0, { duration: 0, local: true });
assert.equal(timeAPI.percent, 0);
assert.equal(timeAPI.scale, 1.0);
assert.equal(timeAPI.isActive, false);

// slowDown clamps into [1..100], options.percent works on set / toggle / togglePercent
await timeAPI.slowDown(0, { duration: 0, local: true });
assert.equal(timeAPI.percent, 1, 'slowDown clamps <1 up to 1%');
await timeAPI.slowDown(150, { duration: 0, local: true });
assert.equal(timeAPI.percent, 100, 'slowDown clamps >100 down to 100%');
await timeAPI.clear({ duration: 0, local: true });

await timeAPI.set({ percent: 65, duration: 0, local: true });
assertNear(timeAPI.percent, 65, 0.01, 'set({ percent: 65 })');
await timeAPI.clear({ duration: 0, local: true });

assert.equal(timeAPI.togglePercent(100, { duration: 0, local: true }), true, 'togglePercent(100) activates stop');
assert.equal(timeAPI.isFrozen, true);
assert.equal(timeAPI.togglePercent(100, { duration: 0, local: true }), false, 'togglePercent(100) deactivates stop');
assert.equal(timeAPI.isActive, false);
unsubPct();
console.log('OK   percentage-1-to-100');

/* ── Test 11: Ignored Tokens Move Normally Through Slow-Mo & 100% Time Stop ── */
assert.equal(installCanvasAnimationBridge(), true, 'CanvasAnimation bridge installed');

const tokFrozenVideo = new MockVideo(1.0);
const tokHeroVideo = new MockVideo(1.0);
PIXI.utils.BaseTextureCache['frozen-vid'] = { resource: { source: tokFrozenVideo } };
PIXI.utils.BaseTextureCache['hero-vid'] = { resource: { source: tokHeroVideo } };

const tokFrozen = {
  id: 'tokFrozen1',
  x: 0,
  y: 0,
  document: { id: 'tokFrozen1', documentName: 'Token' },
  mesh: { texture: { baseTexture: { resource: { source: tokFrozenVideo } } } }
};
const tokHero = {
  id: 'tokHero1',
  x: 0,
  y: 0,
  document: { id: 'tokHero1', documentName: 'Token' },
  mesh: { texture: { baseTexture: { resource: { source: tokHeroVideo } } } }
};
canvas.tokens = {
  placeables: [tokFrozen, tokHero],
  get(id) { return this.placeables.find((t) => t.id === id) ?? null; }
};

// Ignore tokHero via Scene.Token UUID and verify socket sync from GM
socketEmits.length = 0;
timeAPI.ignoreToken('Scene.scene1.Token.tokHero1');
assert.equal(timeAPI.isTokenIgnored(tokHero), true, 'tokHero recognized as ignored');
assert.equal(timeAPI.isTokenIgnored(tokHero.document), true, 'TokenDocument recognized as ignored');
assert.equal(timeAPI.isTokenIgnored('tokHero1'), true, 'tokenId string recognized as ignored');
assert.equal(timeAPI.isTokenIgnored(tokFrozen), false, 'tokFrozen is not ignored');
assert.equal(isTokenTimeIgnored(tokHero), true);
assert.equal(timeAPI.getIgnoredTokens().length, 1);
assert.equal(timeAPI.getIgnoredTokens()[0], tokHero);
assert.equal(socketEmits.length, 1, 'GM ignoreToken broadcasts over socket');
assert.equal(socketEmits[0].payload.action, 'ignoreTokens');
assert.deepEqual(socketEmits[0].payload.tokenIds, ['tokHero1']);

// Stop time at 100% (scale = 0)!
await timeAPI.setPercent(100, { duration: 0, local: true });
assert.equal(timeAPI.scale, 0);
assert.equal(getTokenTimeScale(tokFrozen), 0, 'frozen token scale is 0');
assert.equal(getTokenTimeScale(tokHero), 1, 'ignored token scale stays 1.0 during 100% stop');

// Video texture check: frozen token video paused, ignored token video keeps playing at 1.0x!
assert.equal(tokFrozenVideo.paused, true, 'non-ignored video token pauses on 100% time stop');
assert.equal(tokHeroVideo.paused, false, 'ignored video token keeps playing during 100% time stop');
assertNear(tokHeroVideo.playbackRate, 1.0, 0.01, 'ignored video token stays at 1.0x');

// Sequencer effect attached to ignored token runs exempt at 1.0x
const heroSlashEff = await Sequencer.EffectManager._playEffect({
  source: tokHero,
  playbackRate: 1.25,
  duration: 300
});
heroSlashEff._calculateDuration();
await heroSlashEff.playMedia();
assert.equal(heroSlashEff.video.paused, false, 'Sequencer effect sourced from ignored token does not pause');
assertNear(heroSlashEff.video.playbackRate, 1.25, 0.01, 'Sequencer effect from ignored token keeps base playbackRate');

// Dispatch simultaneous Foundry Token#animate movements during 100% time stop!
let frozenMoveDone = false;
let heroMoveDone = false;
const frozenMoveProm = MockFoundryCanvasAnimation.animate(
  [{ parent: tokFrozen, attribute: 'x', to: 100 }],
  { name: 'Token.tokFrozen1.animateMovement', context: tokFrozen, duration: 200 }
).then((ok) => { frozenMoveDone = ok; });

const heroMoveProm = MockFoundryCanvasAnimation.animate(
  [{ parent: tokHero, attribute: 'x', to: 100 }],
  { name: 'Token.tokHero1.animateMovement', context: tokHero, duration: 200 }
).then((ok) => { heroMoveDone = ok; });

// Let CanvasAnimation's internal microtask (`await Promise.resolve()`) register ticker callbacks
await Promise.resolve();
await Promise.resolve();

// Step 10 frames x 20ms = 200 real ms while time is 100% stopped
for (let i = 0; i < 10; i++) appTicker.step(20);
await heroMoveProm;

assertNear(tokHero.x, 100, 1e-4, 'ignored token moved full 100px during 100% time stop');
assert.equal(heroMoveDone, true, 'ignored token movement promise resolved cleanly during 100% time stop');
assert.equal(tokFrozen.x, 0, 'non-ignored token stayed completely frozen at x = 0');
assert.equal(frozenMoveDone, false, 'non-ignored token movement promise still suspended');
assertNear(getTokenScaledDeltaMS(tokHero), 20, 0.01, 'getTokenScaledDeltaMS returns unscaled 20ms for ignored token');
assert.equal(getTokenScaledDeltaMS(tokFrozen), 0, 'getTokenScaledDeltaMS returns 0ms for frozen token');

// Dynamically adding a frozen mid-move token to ignore list immediately lets it move!
timeAPI.ignoreToken(tokFrozen, { local: true });
assert.equal(tokFrozenVideo.paused, false, 'adding token to ignore mid-freeze immediately resumes its video');
for (let i = 0; i < 5; i++) appTicker.step(20); // 100ms -> halfway (x = 50)
assertNear(tokFrozen.x, 50, 1e-3, 'dynamically ignored token immediately resumes moving to 50px');

// Dynamically removing it from ignore mid-move freezes it right in place!
timeAPI.unignoreToken(tokFrozen, { local: true });
assert.equal(tokFrozenVideo.paused, true, 'removing token from ignore mid-freeze pauses its video again');
for (let i = 0; i < 5; i++) appTicker.step(20);
assertNear(tokFrozen.x, 50, 1e-3, 'unignored token freezes immediately at 50px');

// Unfreeze time -> tokFrozen finishes remaining 50px in 100ms
await timeAPI.setPercent(0, { duration: 0, local: true });
for (let i = 0; i < 5; i++) appTicker.step(20);
await frozenMoveProm;
assertNear(tokFrozen.x, 100, 1e-4, 'frozen token completes remaining path once time resumes');

// Test 80% slow-mo (0.2x) speed ratio + WASD chain time carry-over
tokFrozen.x = 0;
tokHero.x = 0;
await timeAPI.setPercent(80, { duration: 0, local: true }); // scale = 0.2
const slowProm = MockFoundryCanvasAnimation.animate(
  [{ parent: tokFrozen, attribute: 'x', to: 100 }],
  { name: 'Token.tokFrozen1.animateMovement', context: tokFrozen, duration: 200 }
);
// Hero carries 40ms WASD chain remainder (`time: 40`) -> needs only 160ms more
const heroChainProm = MockFoundryCanvasAnimation.animate(
  [{ parent: tokHero, attribute: 'x', to: 100 }],
  { name: 'Token.tokHero1.animateMovement', context: tokHero, time: 40, duration: 200 }
);
await Promise.resolve();
await Promise.resolve();
assertNear(tokHero.x, 20, 1e-3, 'ignored token preserves full 40ms WASD chain carry-over (20% of 200ms)');
for (let i = 0; i < 8; i++) appTicker.step(20); // 160 real ms: hero finishes 100, slowed token advances 32ms -> 16px
await heroChainProm;
assertNear(tokHero.x, 100, 1e-3, 'ignored token finishes in 160 real ms at 80% slow-mo');
assertNear(tokFrozen.x, 16, 1e-3, '80%-slowed token moved only 16px (0.2x) in same 160 real ms');
MockFoundryCanvasAnimation.terminateAnimation('Token.tokFrozen1.animateMovement');
await slowProm;

// Actor resolution, toggleIgnoreToken, remote socket security, deleteToken & canvasTearDown cleanup
const mockActor = {
  documentName: 'Actor',
  getActiveTokens() { return [tokFrozen]; }
};
timeAPI.clearIgnoredTokens({ local: true });
assert.equal(timeAPI.getIgnoredTokenIds().length, 0);
timeAPI.ignoreTokens(mockActor, { local: true });
assert.equal(timeAPI.isTokenIgnored(tokFrozen), true, 'Actor resolves active scene tokens into ignore list');
assert.equal(timeAPI.toggleIgnoreToken(tokFrozen, { local: true }), false, 'toggleIgnoreToken removes already-ignored token');
assert.equal(timeAPI.toggleIgnoreToken(tokFrozen, { local: true }), true, 'toggleIgnoreToken adds non-ignored token');

// Non-GM remote socket attempt to modify ignore list must be rejected
rawListener({ ns: 'ss:time-dilation', senderId: 'player1', action: 'clearIgnoredTokens' }, 'player1');
assert.equal(timeAPI.isTokenIgnored(tokFrozen), true, 'non-GM cannot clear ignored tokens via socket');
rawListener({ ns: 'ss:time-dilation', senderId: 'gm1', action: 'clearIgnoredTokens' }, 'player1');
assert.equal(timeAPI.isTokenIgnored(tokFrozen), true, 'spoofed gm1 clearIgnoredTokens from player1 is rejected');
// GM remote socket setIgnoredTokens succeeds
rawListener({ ns: 'ss:time-dilation', senderId: 'gm1', action: 'setIgnoredTokens', tokenIds: ['tokHero1'] }, 'gm1');
assert.deepEqual(timeAPI.getIgnoredTokenIds(), ['tokHero1'], 'GM remote setIgnoredTokens updates client ignore list');

// deleteToken removes deleted token ID
Hooks.callAll('deleteToken', { id: 'tokHero1' });
assert.equal(timeAPI.getIgnoredTokenIds().length, 0, 'deleteToken cleans up ignored token ID');

// canvasTearDown clears ignore list and resets time
timeAPI.ignoreToken(tokFrozen, { local: true });
Hooks.callAll('canvasTearDown');
assert.equal(timeAPI.getIgnoredTokenIds().length, 0, 'canvasTearDown clears ignored tokens');
delete PIXI.utils.BaseTextureCache['frozen-vid'];
delete PIXI.utils.BaseTextureCache['hero-vid'];
console.log('OK   ignored-tokens-full');
console.log('ALL TIME-DILATION SMOKE TESTS PASSED');
