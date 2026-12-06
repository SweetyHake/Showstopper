#!/usr/bin/env node
/**
 * Headless smoke & edge-case test suite for `scripts/integrations/levels-3d.mjs`.
 *
 * Run: `node scripts/integrations/_levels3d-smoke.mjs`
 */

import assert from "node:assert/strict";

/* ─── Minimal Headless Globals (Foundry + Mock Three.js + Mock DOM) ─── */

const hookMap = new Map();
globalThis.Hooks = {
  events: new Proxy({}, {
    get(_target, prop) {
      return hookMap.get(String(prop)) ?? [];
    }
  }),
  on(name, fn) {
    if (!hookMap.has(name)) hookMap.set(name, []);
    hookMap.get(name).push(fn);
  },
  once(name, fn) {
    const wrap = (...args) => {
      this.off(name, wrap);
      return fn(...args);
    };
    this.on(name, wrap);
  },
  off(name, fn) {
    const list = hookMap.get(name);
    if (!list) return;
    const idx = list.indexOf(fn);
    if (idx >= 0) list.splice(idx, 1);
  },
  callAll(name, ...args) {
    const list = [...(hookMap.get(name) ?? [])];
    for (const fn of list) fn(...args);
  }
};

class MockVec3 {
  constructor(x = 0, y = 0, z = 0) {
    this.x = x; this.y = y; this.z = z;
  }
  set(x, y, z) { this.x = x; this.y = y; this.z = z; return this; }
  copy(v) { this.x = v.x; this.y = v.y; this.z = v.z; return this; }
  clone() { return new MockVec3(this.x, this.y, this.z); }
  sub(v) { this.x -= v.x; this.y -= v.y; this.z -= v.z; return this; }
  add(v) { this.x += v.x; this.y += v.y; this.z += v.z; return this; }
  addScaledVector(v, s) { this.x += v.x * s; this.y += v.y * s; this.z += v.z * s; return this; }
  divideScalar(s) { this.x /= s; this.y /= s; this.z /= s; return this; }
  length() { return Math.hypot(this.x, this.y, this.z); }
  normalize() { const l = this.length() || 1; return this.divideScalar(l); }
  distanceTo(v) { return Math.hypot(this.x - v.x, this.y - v.y, this.z - v.z); }
  lerp(v, t) {
    this.x += (v.x - this.x) * t;
    this.y += (v.y - this.y) * t;
    this.z += (v.z - this.z) * t;
    return this;
  }
  project(cam) {
    // Simple deterministic perspective-like projection along -Z relative to cam
    const dx = this.x - cam.position.x;
    const dy = this.y - cam.position.y;
    const dz = this.z - cam.position.z;
    if (cam._behindTest && dz > 0) {
      this.set(0, 0, 1.5); // behind camera -> z > 1
      return this;
    }
    this.set(dx * 0.5, dy * 0.5, 0.25);
    return this;
  }
}

class MockBox3 {
  constructor() {
    this.min = new MockVec3(Infinity, Infinity, Infinity);
    this.max = new MockVec3(-Infinity, -Infinity, -Infinity);
  }
  expandByPoint(p) {
    this.min.x = Math.min(this.min.x, p.x);
    this.min.y = Math.min(this.min.y, p.y);
    this.min.z = Math.min(this.min.z, p.z);
    this.max.x = Math.max(this.max.x, p.x);
    this.max.y = Math.max(this.max.y, p.y);
    this.max.z = Math.max(this.max.z, p.z);
    return this;
  }
  getCenter(target) {
    return target.set(
      (this.min.x + this.max.x) * 0.5,
      (this.min.y + this.max.y) * 0.5,
      (this.min.z + this.max.z) * 0.5
    );
  }
  getSize(target) {
    return target.set(
      this.max.x - this.min.x,
      this.max.y - this.min.y,
      this.max.z - this.min.z
    );
  }
}

class MockObj3D {
  constructor() {
    this.children = [];
    this.parent = null;
    this.position = new MockVec3();
    this.scale = new MockVec3(1, 1, 1);
    this.rotation = new MockVec3(0, 0, 0);
    this.userData = {};
    this.visible = true;
    this.disposed = false;
  }
  add(child) {
    child.parent = this;
    this.children.push(child);
  }
  remove(child) {
    const i = this.children.indexOf(child);
    if (i >= 0) this.children.splice(i, 1);
    if (child.parent === this) child.parent = null;
  }
  removeFromParent() {
    this.parent?.remove(this);
  }
  traverse(fn) {
    fn(this);
    for (const c of this.children) c.traverse?.(fn);
  }
}

class MockGroup extends MockObj3D {}

class MockBufferAttribute {
  constructor(array, itemSize) {
    this.array = array;
    this.itemSize = itemSize;
    this.needsUpdate = false;
  }
  setUsage() {}
  setXY(i, x, y) {
    this.array[i * 2] = x;
    this.array[i * 2 + 1] = y;
  }
}

class MockBufferGeometry {
  constructor() {
    this.attributes = { uv: new MockBufferAttribute(new Float32Array(8), 2) };
    this.drawRange = { start: 0, count: 0 };
    this.disposed = false;
  }
  setAttribute(name, attr) { this.attributes[name] = attr; }
  setDrawRange(start, count) { this.drawRange = { start, count }; }
  rotateX() { return this; }
  dispose() { this.disposed = true; }
}

class MockPlaneGeometry extends MockBufferGeometry {}

class MockMaterial {
  constructor(opts = {}) {
    Object.assign(this, opts);
    this.disposed = false;
  }
  dispose() { this.disposed = true; }
}

class MockMesh extends MockObj3D {
  constructor(geometry, material) {
    super();
    this.isMesh = true;
    this.geometry = geometry;
    this.material = material;
  }
}

class MockPoints extends MockObj3D {
  constructor(geometry, material) {
    super();
    this.geometry = geometry;
    this.material = material;
  }
}

class MockCanvasTexture {
  constructor(canvas) {
    this.image = canvas;
    this.flipY = true;
    this.disposed = false;
  }
  dispose() { this.disposed = true; }
}

const MockTHREE = {
  Vector3: MockVec3,
  Box3: MockBox3,
  Group: MockGroup,
  BufferGeometry: MockBufferGeometry,
  PlaneGeometry: MockPlaneGeometry,
  BufferAttribute: MockBufferAttribute,
  MeshBasicMaterial: MockMaterial,
  PointsMaterial: MockMaterial,
  Mesh: MockMesh,
  Points: MockPoints,
  CanvasTexture: MockCanvasTexture,
  SRGBColorSpace: "srgb",
  LinearFilter: 1006,
  DynamicDrawUsage: 35048
};

let rafQueue = [];
let rafSeq = 1;
globalThis.requestAnimationFrame = (cb) => {
  const id = rafSeq++;
  rafQueue.push({ id, cb });
  return id;
};
globalThis.cancelAnimationFrame = (id) => {
  rafQueue = rafQueue.filter((item) => item.id !== id);
};
function flushRaf(nowMs = performance.now() + 16) {
  const batch = rafQueue;
  rafQueue = [];
  for (const item of batch) item.cb(nowMs);
}

globalThis.document = {
  createElement(tag) {
    if (tag === "canvas") {
      return {
        width: 0,
        height: 0,
        getContext() {
          return {
            clearRect() {},
            drawImage() {},
            save() {},
            restore() {}
          };
        }
      };
    }
    return { style: {}, remove() {} };
  },
  getElementById() { return null; }
};

globalThis.canvas = {
  ready: true,
  scene: {
    id: "scene1",
    dimensions: { size: 100, distance: 5 },
    grid: { distance: 5 },
    levels: new Map([["lvl1", { id: "lvl1" }], ["lvl2", { id: "lvl2" }]])
  },
  level: { id: "lvl1" },
  grid: { size: 100, distance: 5 }
};

globalThis.game = {
  modules: new Map([
    ["showstopper", { active: true, api: {} }],
    ["levels-3d-preview", { active: true }]
  ]),
  Levels3DPreview: null
};

const api = await import("./levels-3d.mjs");

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`OK   ${name}`);
}

async function testAsync(name, fn) {
  await fn();
  passed++;
  console.log(`OK   ${name}`);
}

/* ─── 1. Inactive / Absent Fast-Path ─── */

test("inactive: detection & no-op guards + zero showstopperBloodChanged listeners", () => {
  assert.equal(api.is3DCanvasInstalled(), true);
  assert.equal(api.is3DCanvasActive(), false);
  assert.equal(api.is3DCanvasSceneReady(), false);
  assert.equal(api.get3DCanvasElement(), null);
  assert.equal(api.getToken3D("t1"), null);
  assert.equal(api.project3DToScreen({ x: 0, y: 0, z: 0 }), null);
  assert.equal(api.raycast3DCursor(100, 100), null);
  assert.equal(api.shake3DCamera(25, 300), false);
  assert.equal(api.save3DCameraState(), null);
  assert.equal(api.flashToken3D("t1"), false);
  assert.equal(api.spawnBloodParticles3D({ x: 100, y: 100 }), false);
  assert.equal(Hooks.events.showstopperBloodChanged.length, 0, "no 2D blood hook overhead when 3D is inactive");
});

/* ─── 2. Activate Mock Levels3DPreview ─── */

const shakeCalls = [];
const decalsCreated = [];
let decalsDisposed = 0;

class MockProjectedDecal extends MockObj3D {
  constructor(opts) {
    super();
    this.opts = opts;
    this.opacity = opts.opacity;
    this.color = {
      hex: opts.color,
      setHex(h) { this.hex = h; }
    };
    decalsCreated.push(this);
  }
  dispose() {
    this.disposed = true;
    decalsDisposed++;
    this.removeFromParent();
  }
}

const mockScene = new MockGroup();
const mockDom = {
  id: "levels3d",
  width: 1920,
  height: 1080,
  getBoundingClientRect: () => ({ left: 10, top: 20, width: 1000, height: 500 })
};

const mockL3D = {
  _active: true,
  _ready: true,
  factor: 1000,
  resolutionMulti: 1,
  THREE: MockTHREE,
  scene: mockScene,
  camera: {
    position: new MockVec3(1, 2, 3),
    fov: 45,
    _behindTest: false
  },
  controls: {
    target: new MockVec3(1, 0, 1),
    minDistance: 0.1,
    maxDistance: 20
  },
  renderer: { domElement: mockDom },
  firstPersonMode: false,
  _animateCameraTarget: {},
  tokens: {},
  interactionManager: {
    isCameraLocked: false,
    canvas2dMousePosition: { x: 450, y: 650, z: 10 },
    screen3DtoCanvas2DWithCollision({ clientX, clientY }) {
      return { x: clientX * 2, y: clientY * 3, z: 15 };
    },
    computeSightCollision(from, to) {
      return { x: from.x / 1000, y: (from.z - 3.75) * 100 / (5 * 1000), z: from.y / 1000 };
    },
    computeSightCollisionFrom3DPositions() {
      return null;
    }
  },
  vfx: {
    core: {
      shake(strength, duration, pos) {
        shakeCalls.push({ strength, duration, pos });
      }
    },
    render: {
      ProjectedDecal: MockProjectedDecal,
      capabilities: { decals: true }
    }
  },
  helpers: {
    animateCameraCalled: [],
    animateCamera(target) {
      this.animateCameraCalled.push(target);
    }
  },
  setCameraToControlledCalled: [],
  setCameraToControlled(tok) {
    this.setCameraToControlledCalled.push(tok);
  }
};

globalThis.game.Levels3DPreview = mockL3D;

/* ─── 3. Coordinates & Projection ─── */

test("coords: 2D <-> 3D exact round-trip including negative elevation & NaN", () => {
  const p3 = api.canvas2DTo3D(1250, 750, 10);
  assert.ok(Math.abs(p3.x - 1.25) < 1e-9);
  assert.ok(Math.abs(p3.y - 0.2) < 1e-9); // (10 * 100) / (5 * 1000) = 0.2
  assert.ok(Math.abs(p3.z - 0.75) < 1e-9);

  const p2 = api.pos3DToCanvas2D(p3);
  assert.ok(Math.abs(p2.x - 1250) < 1e-6);
  assert.ok(Math.abs(p2.y - 750) < 1e-6);
  assert.ok(Math.abs(p2.elevation - 10) < 1e-6);

  const neg = api.pos3DToCanvas2D(api.canvas2DTo3D(0, 0, -15));
  assert.ok(Math.abs(neg.elevation - -15) < 1e-6);

  const nanSafe = api.canvas2DTo3D(NaN, undefined, NaN);
  assert.deepEqual(nanSafe, { x: 0, y: 0, z: 0 });
});

test("projection: screen coordinates + behind-camera visibility clipping", () => {
  const front = api.project3DToScreen({ x: 1, y: 2, z: 2 });
  assert.ok(front);
  assert.equal(front.visible, true);
  assert.ok(Math.abs(front.x - 510) < 1e-6); // left(10) + 0.5 * width(1000)
  assert.ok(Math.abs(front.y - 270) < 1e-6); // top(20) + 0.5 * height(500)
  assert.ok(front.scale >= 0.45 && front.scale <= 1.6);

  mockL3D.camera._behindTest = true;
  const behind = api.project3DToScreen({ x: 1, y: 2, z: 5 });
  mockL3D.camera._behindTest = false;
  assert.equal(behind.visible, false);
});

test("raycast: screen3DtoCanvas2DWithCollision + fallback on throw", () => {
  const hit = api.raycast3DCursor(120, 80);
  assert.deepEqual(hit, { x: 240, y: 240, elevation: 15 });

  const orig = mockL3D.interactionManager.screen3DtoCanvas2DWithCollision;
  mockL3D.interactionManager.screen3DtoCanvas2DWithCollision = () => { throw new Error("boom"); };
  const fb = api.raycast3DCursor(120, 80);
  mockL3D.interactionManager.screen3DtoCanvas2DWithCollision = orig;
  assert.deepEqual(fb, { x: 450, y: 650, elevation: 10 });
});

/* ─── 4. Camera Shake, Save/Restore, Focus ─── */

test("camera: shake3DCamera clamping & ms->sec conversion", () => {
  assert.equal(api.shake3DCamera(26, 500), true);
  assert.equal(shakeCalls.length, 1);
  assert.ok(Math.abs(shakeCalls[0].strength - 1.0) < 1e-6);
  assert.ok(Math.abs(shakeCalls[0].duration - 0.5) < 1e-6);
  assert.equal(shakeCalls[0].pos, null);

  api.shake3DCamera(999, 50, { x: 500, y: 500, elevation: 5 });
  assert.equal(shakeCalls[1].strength, 1.5);
  assert.equal(shakeCalls[1].duration, 0.08);
  assert.ok(Math.abs(shakeCalls[1].pos.x - 0.5) < 1e-6);
});

await testAsync("camera: save/focus/restore respects firstPersonMode & cameraLock", async () => {
  const saved = api.save3DCameraState();
  assert.deepEqual(saved, { pos: { x: 1, y: 2, z: 3 }, target: { x: 1, y: 0, z: 1 } });

  mockL3D.firstPersonMode = true;
  assert.equal(api.save3DCameraState(), null);
  assert.equal(await api.focus3DCameraOnTokens([{ id: "t1", center: { x: 500, y: 500 } }], { durationMs: 10 }), false);
  mockL3D.firstPersonMode = false;

  const focused = await api.focus3DCameraOnTokens([
    { id: "a", center: { x: 500, y: 500 }, document: { elevation: 0 } },
    { id: "b", center: { x: 900, y: 500 }, document: { elevation: 5 } }
  ], { durationMs: 10, zoomScale: 1.5 });
  assert.equal(focused, true);
  assert.ok(mockL3D._animateCameraTarget.cameraLookat);
  assert.ok(mockL3D._animateCameraTarget.cameraPosition);

  const restored = await api.restore3DCameraState(saved, 10);
  assert.equal(restored, true);
  assert.equal(mockL3D._animateCameraTarget.cameraPosition.x, 1);
  assert.equal(mockL3D._animateCameraTarget.cameraLookat.z, 1);
});

/* ─── 5. Token3D Transform Mirroring (Rotation-Aware + Jump Lift + Reload Safety) ─── */

test("token3D: rotation-aware world lunge + jump lift + exact reset", () => {
  const model = new MockObj3D();
  model.position.set(0.1, 0.5, -0.2);
  model.scale.set(2.0, 2.0, 2.0);
  model.rotation.set(0, 0.3, 0);

  const pivot = new MockGroup();
  pivot.rotation.set(0, Math.PI / 2, 0); // rotated +90 deg around Y
  pivot.add(model);

  mockL3D.tokens.tok1 = { id: "tok1", mesh: pivot, model, _destroyed: false };

  // Lunge +100 px along world +X (0.1 in 3D world X) while pivot rotated +90 deg
  api.applyToken3DOffset("tok1", { x: 100, y: 0, scaleX: 0.2, scaleY: -0.1, angle: 15 });
  // World (+0.1, 0) in local coords of +90deg Y-rotation:
  // lx = wx*cos(90) - wz*sin(90) = 0, lz = wx*sin(90) + wz*cos(90) = +0.1
  assert.ok(Math.abs(model.position.x - 0.1) < 1e-6);
  assert.ok(Math.abs(model.position.z - (-0.2 + 0.1)) < 1e-6);
  assert.ok(Math.abs(model.scale.x - 2.4) < 1e-6);
  assert.ok(Math.abs(model.scale.y - 1.8) < 1e-6);

  // Compose concurrent vertical jump lift (200px -> +0.2 in 3D Y) without losing lunge
  api.setToken3DJumpLift("tok1", 200);
  assert.ok(Math.abs(model.position.y - 0.7) < 1e-6);
  assert.ok(Math.abs(model.position.z - (-0.1)) < 1e-6);

  // Clear jump lift, then reset mesh offset -> exact base transform restored
  api.setToken3DJumpLift("tok1", 0);
  assert.ok(Math.abs(model.position.y - 0.5) < 1e-6);
  api.resetToken3DOffset("tok1");
  assert.ok(Math.abs(model.position.x - 0.1) < 1e-6);
  assert.ok(Math.abs(model.position.y - 0.5) < 1e-6);
  assert.ok(Math.abs(model.position.z - (-0.2)) < 1e-6);
  assert.ok(Math.abs(model.scale.x - 2.0) < 1e-6);
  assert.ok(Math.abs(model.scale.y - 2.0) < 1e-6);
  assert.ok(Math.abs(model.rotation.y - 0.3) < 1e-6);

  // Model reload mid-animation must NOT subtract old delta from the brand new model
  api.applyToken3DOffset("tok1", { x: 150, y: 50 });
  const freshModel = new MockObj3D();
  freshModel.position.set(0, 0, 0);
  mockL3D.tokens.tok1.model = freshModel;
  api.applyToken3DOffset("tok1", { x: 0, y: 0 });
  assert.equal(freshModel.position.x, 0);
  assert.equal(freshModel.position.z, 0);
});

/* ─── 6. Token3D Emissive & Color Hit-Flash ─── */

test("token3D: overlapping hit-flashes preserve original base material colors", () => {
  const pbrMat = {
    emissive: { r: 0.1, g: 0.2, b: 0.3, setRGB(r, g, b) { this.r = r; this.g = g; this.b = b; } },
    emissiveIntensity: 0.5
  };
  const basicMat = {
    color: { r: 0.8, g: 0.4, b: 0.2, setRGB(r, g, b) { this.r = r; this.g = g; this.b = b; } }
  };
  const model = new MockGroup();
  model.add(new MockMesh(null, pbrMat));
  model.add(new MockMesh(null, basicMat));
  mockL3D.tokens.tokFlash = { id: "tokFlash", mesh: new MockGroup(), model, _destroyed: false };

  assert.equal(api.flashToken3D("tokFlash", { color: "#ff0000", duration: 100, intensity: 0.8 }), true);
  flushRaf(performance.now() + 20);
  assert.ok(pbrMat.emissive.r > 0.1);

  // Trigger a second flash mid-way through the first: must retain original (0.1, 0.2, 0.3) & (0.8, 0.4, 0.2)
  assert.equal(api.flashToken3D("tokFlash", { color: "#00ff00", duration: 100, intensity: 0.9 }), true);
  api.stopAllFlashes3D();
  assert.ok(Math.abs(pbrMat.emissive.r - 0.1) < 1e-6);
  assert.ok(Math.abs(pbrMat.emissive.g - 0.2) < 1e-6);
  assert.ok(Math.abs(pbrMat.emissive.b - 0.3) < 1e-6);
  assert.ok(Math.abs(pbrMat.emissiveIntensity - 0.5) < 1e-6);
  assert.ok(Math.abs(basicMat.color.r - 0.8) < 1e-6);
  assert.ok(Math.abs(basicMat.color.g - 0.4) < 1e-6);
  assert.ok(Math.abs(basicMat.color.b - 0.2) < 1e-6);
});

/* ─── 7. 3D Blood Decals (ProjectedDecal + Fallback + Level Filter + Snow Skip) ─── */

test("blood3D: ProjectedDecal sync, snow skip, level filter, incremental remove & clear", () => {
  const mockStore = {
    stains: [
      { i: 1, t: 0, x: 500, y: 600, s: 120, r: 1.2, a: 0.9, c: "#a51414ff", seed: 11, e: 0, lvl: "lvl1" },
      { i: 2, t: 3, x: 700, y: 800, s: 140, r: 0.5, a: 0.8, c: "#33aa33cc", seed: 22, e: 5, lvl: "lvl1" },
      { i: 3, t: 0, x: 500, y: 600, s: 120, r: 0, a: 0.9, c: "#e8ecf2e0", seed: 33, e: 0, m: 2, lvl: "lvl1" }, // snow -> skipped
      { i: 4, t: 0, x: 500, y: 600, s: 120, r: 0, a: 0.9, c: "#a51414ff", seed: 44, e: 10, lvl: "lvl2" } // other level -> skipped
    ]
  };
  api.registerBlood3DSource({
    getStore: () => mockStore,
    getMaskAtlas: () => ({ mask: { width: 2304, height: 3456 }, detail: { width: 2304, height: 3456 } })
  });

  assert.equal(decalsCreated.length, 2, "only 2 blood stains on active level should spawn");
  assert.equal(decalsCreated[0].opts.blending, "normal");
  assert.equal(decalsCreated[0].opts.color, 0xa51414);
  assert.ok(Math.abs(decalsCreated[0].opts.rotation - (-1.2)) < 1e-6);
  assert.equal(decalsCreated[0].opts.uvRect.length, 4);

  // Incremental remove
  mockStore.stains = mockStore.stains.filter((s) => s.i !== 1);
  Hooks.callAll("showstopperBloodChanged", { sceneId: "scene1", kind: "remove", ids: [1] });
  assert.equal(decalsDisposed, 1);

  // Live brush preview + clear
  api.previewBloodStains3D([{ i: 99, t: 0, x: 300, y: 300, s: 100, r: 0, a: 0.8, c: "#a51414ff", seed: 99, e: 0 }]);
  assert.equal(decalsCreated.length, 3);
  Hooks.callAll("showstopperBloodChanged", { sceneId: "scene1", kind: "clear" });
  assert.equal(decalsDisposed, 3);
});

test("blood3D: frame-0 quality.decals detection + pixel-mode & Low-quality fallback", () => {
  // Frame-0 before EffectsPass.refresh(): capabilities.decals is false, but quality.decals is true -> still uses ProjectedDecal
  mockL3D.vfx.render.capabilities.decals = false;
  mockL3D.vfx.core.getQuality = () => ({ decals: true });
  const beforeF0 = decalsCreated.length;
  api.registerBlood3DSource({
    getStore: () => ({
      stains: [{ i: 11, t: 0, x: 250, y: 250, s: 100, r: 0.2, a: 0.9, c: "#aa1111ff", seed: 7, e: 0, lvl: "lvl1" }]
    }),
    getMaskAtlas: () => ({ mask: { width: 2304, height: 3456 } })
  });
  assert.equal(decalsCreated.length, beforeF0 + 1, "frame-0 quality.decals should use ProjectedDecal");
  Hooks.callAll("showstopperBloodChanged", { sceneId: "scene1", kind: "clear" });

  // Low quality (both capabilities.decals and quality.decals false) -> flat quad fallback
  mockL3D.vfx.core.getQuality = () => ({ decals: false });
  const beforeLow = decalsCreated.length;
  const mockStore = {
    stains: [{ i: 10, t: 0, x: 200, y: 200, s: 100, r: 0.4, a: 0.85, c: "#991111ff", seed: 5, e: 0, lvl: "lvl1" }]
  };
  api.registerBlood3DSource({
    getStore: () => mockStore,
    getMaskAtlas: () => ({ mask: { width: 2304, height: 3456 } })
  });
  assert.equal(decalsCreated.length, beforeLow, "fallback should not construct ProjectedDecal");
  const bloodGroup = mockScene.children.find((c) => c.name === "showstopper-blood-3d");
  assert.ok(bloodGroup && bloodGroup.children.length === 1, "fallback quad should be mounted in blood group");
  assert.equal(bloodGroup.children[0].material.polygonOffset, true);
  mockL3D.vfx.render.capabilities.decals = true;
  mockL3D.vfx.core.getQuality = () => ({ decals: true });
});

/* ─── 8. 3D Ballistic Blood Particles & Full Teardown ─── */

test("particles3D: spawn, gravity step, and clean teardown on 3DCanvasToggleMode(false)", () => {
  assert.equal(api.spawnBloodParticles3D({ x: 500, y: 500, color: "#a51414ff", size: 120, count: 30, elevation: 0 }), true);
  const pts = mockScene.children.find((c) => c.name === "showstopper-blood-particles-3d");
  assert.ok(pts, "3D particle points object mounted in scene");
  assert.equal(pts.geometry.drawRange.count, 30);

  flushRaf(performance.now() + 30);
  assert.ok(pts.geometry.drawRange.count <= 30);

  // Toggling 3D mode OFF must tear down decals, particles, offsets, and flashes cleanly
  Hooks.callAll("3DCanvasToggleMode", false);
  assert.equal(mockScene.children.find((c) => c.name === "showstopper-blood-particles-3d"), undefined);
  assert.equal(mockScene.children.find((c) => c.name === "showstopper-blood-3d"), undefined);
  assert.equal(pts.geometry.disposed, true);
  assert.equal(pts.material.disposed, true);
  assert.equal(Hooks.events.showstopperBloodChanged.length, 0, "showstopperBloodChanged unbound after 3D off");
});

/* ─── 9. Regression Tests for Review Findings ─── */

test("token3D: setToken3DVisible survives Token3D.updateVisibility() frame overwrite", () => {
  const model = new MockObj3D();
  const pivot = new MockGroup();
  pivot.add(model);
  mockL3D.tokens.tokVis = {
    id: "tokVis",
    mesh: pivot,
    model,
    alwaysVisible: true,
    token: { visible: true },
    _destroyed: false
  };

  api.setToken3DVisible("tokVis", false);
  assert.equal(model.visible, false);
  assert.equal(pivot.visible, false);

  // Simulate levels-3d-preview's Token3D.updateVisibility() overwriting mesh.visible every frame
  pivot.visible = true;
  assert.equal(model.visible, false, "model.visible stays hidden even when updateVisibility flips mesh.visible");

  api.setToken3DVisible("tokVis", true);
  assert.equal(model.visible, true);
  assert.equal(pivot.visible, true);
});

test("token3D: flashToken3D preserves zero-channel RGB, HDR-flashes white standups, and ref-counts shared materials", () => {
  const redBasic = {
    color: { r: 1, g: 0, b: 0, setRGB(r, g, b) { this.r = r; this.g = g; this.b = b; } }
  };
  const zeroEmissive = {
    emissive: { r: 0, g: 0, b: 0, setRGB(r, g, b) { this.r = r; this.g = g; this.b = b; } },
    emissiveIntensity: 0
  };
  const whiteStandup = {
    color: { r: 1, g: 1, b: 1, setRGB(r, g, b) { this.r = r; this.g = g; this.b = b; } }
  };
  const sharedCoinBorder = {
    color: { r: 0.2, g: 0.3, b: 0.4, setRGB(r, g, b) { this.r = r; this.g = g; this.b = b; } }
  };

  const mA = new MockGroup();
  mA.add(new MockMesh(null, redBasic));
  mA.add(new MockMesh(null, zeroEmissive));
  mA.add(new MockMesh(null, whiteStandup));
  mA.add(new MockMesh(null, sharedCoinBorder));
  const mB = new MockGroup();
  mB.add(new MockMesh(null, sharedCoinBorder));

  mockL3D.tokens.tokMatA = { id: "tokMatA", mesh: new MockGroup(), model: mA, _destroyed: false };
  mockL3D.tokens.tokMatB = { id: "tokMatB", mesh: new MockGroup(), model: mB, _destroyed: false };

  assert.equal(api.flashToken3D("tokMatA", { color: "#ffffff", duration: 100, intensity: 0.8 }), true);
  flushRaf(performance.now() + 10);
  // White standup must brighten above 1.0 (not clamp to 1.0 no-op)
  assert.ok(whiteStandup.color.r > 1.2, `expected HDR boost > 1.2, got ${whiteStandup.color.r}`);

  // Start flashing token B while token A is mid-flash on the SAME shared material
  assert.equal(api.flashToken3D("tokMatB", { color: "#ff0000", duration: 100, intensity: 0.9 }), true);
  flushRaf(performance.now() + 15);

  api.stopAllFlashes3D();
  assert.deepEqual({ r: redBasic.color.r, g: redBasic.color.g, b: redBasic.color.b }, { r: 1, g: 0, b: 0 });
  assert.equal(zeroEmissive.emissiveIntensity, 0);
  assert.ok(Math.abs(whiteStandup.color.r - 1) < 1e-6);
  assert.ok(Math.abs(sharedCoinBorder.color.r - 0.2) < 1e-6);
  assert.ok(Math.abs(sharedCoinBorder.color.g - 0.3) < 1e-6);
  assert.ok(Math.abs(sharedCoinBorder.color.b - 0.4) < 1e-6);
});

await testAsync("camera: TacticalCamera engaged saves, focuses, and restores followId & goalDistance", async () => {
  mockL3D.tacticalCamera = {
    engaged: true,
    goal: new MockVec3(2, 0.1, 3),
    lastProbe: new MockVec3(2, 0.1, 3),
    followId: "hero1",
    goalDistance: 0.9,
    groundY: 0.1,
    limits: { min: 0.25, max: 4.5 }
  };
  mockL3D.stopCameraAnimation = () => {};

  const saved = api.save3DCameraState();
  assert.ok(saved?.tactical);
  assert.equal(saved.tactical.followId, "hero1");
  assert.equal(saved.tactical.goalDistance, 0.9);

  const focused = await api.focus3DCameraOnTokens([
    { id: "a", center: { x: 800, y: 1200 }, document: { elevation: 5 } }
  ], { durationMs: 10, zoomScale: 1.5 });
  assert.equal(focused, true);
  assert.equal(mockL3D.tacticalCamera.followId, null);
  assert.ok(Math.abs(mockL3D.tacticalCamera.goal.x - 0.8) < 1e-6);

  const restored = await api.restore3DCameraState(saved, 10);
  assert.equal(restored, true);
  assert.equal(mockL3D.tacticalCamera.followId, "hero1");
  assert.equal(mockL3D.tacticalCamera.goalDistance, 0.9);
  assert.ok(Math.abs(mockL3D.tacticalCamera.goal.x - 2) < 1e-6);
  mockL3D.tacticalCamera = null;
});

test("token3D: yields to active animateProne / TokenAnimationHandler without corrupting rest pose", () => {
  const model = new MockObj3D();
  model.position.set(0, 0.5, 0);
  mockL3D.tokens.tokProne = {
    id: "tokProne",
    mesh: new MockGroup(),
    model,
    animateProne: false,
    animationHandler: { _isAnimating: false },
    _destroyed: false
  };

  api.applyToken3DOffset("tokProne", { x: 100, y: 0 });
  assert.ok(Math.abs(model.position.x - 0.1) < 1e-6);

  // 3D Canvas starts prone lerp: Showstopper must undo its delta and suspend writes
  mockL3D.tokens.tokProne.animateProne = true;
  api.applyToken3DOffset("tokProne", { x: 150, y: 0 });
  assert.ok(Math.abs(model.position.x - 0) < 1e-6, "delta undone when animateProne becomes active");
  mockL3D.tokens.tokProne.animateProne = false;
  api.resetToken3DOffset("tokProne");
});

test("blood3D: in-place stain opacity/color update (rain-wash) & ProjectedDecal throw fallback + brush projection", () => {
  Hooks.callAll("3DCanvasToggleMode", true);
  assert.equal(Hooks.events.showstopperBloodChanged.length, 1);

  const st1 = { i: 501, t: 0, x: 400, y: 400, s: 100, r: 0, a: 0.9, c: "#a51414ff", seed: 1, e: 0, lvl: "lvl1" };
  const store = { stains: [st1] };
  const before = decalsCreated.length;
  api.registerBlood3DSource({
    getStore: () => store,
    getMaskAtlas: () => ({ mask: { width: 2304, height: 3456 } })
  });
  assert.equal(decalsCreated.length, before + 1);
  const decal = decalsCreated.at(-1);
  assert.ok(Math.abs(decal.opacity - 0.9) < 1e-6);

  // Simulate rain-wash lowering opacity & tinting in place
  st1.a = 0.35;
  st1.c = "#551111ff";
  Hooks.callAll("showstopperBloodChanged", { sceneId: "scene1", kind: "add", ids: [501] });
  assert.equal(decalsCreated.length, before + 1, "existing decal updated in-place without recreation");
  assert.ok(Math.abs(decal.opacity - 0.35) < 1e-6);
  assert.equal(decal.color.hex, 0x551111);

  // Simulate ProjectedDecal throwing (e.g. decalScene not yet attached) -> clean fallback quad
  const OrigPD = mockL3D.vfx.render.ProjectedDecal;
  mockL3D.vfx.render.ProjectedDecal = class BrokenDecal {
    constructor() { throw new Error("decalScene is null"); }
  };
  store.stains.push({ i: 502, t: 0, x: 500, y: 500, s: 100, r: 0, a: 0.8, c: "#aa0000ff", seed: 2, e: 0, lvl: "lvl1" });
  Hooks.callAll("showstopperBloodChanged", { sceneId: "scene1", kind: "add", ids: [502] });
  const bloodGroup = mockScene.children.find((c) => c.name === "showstopper-blood-3d");
  assert.equal(bloodGroup.children.length, 2, "fallback quad created when ProjectedDecal throws");
  mockL3D.vfx.render.ProjectedDecal = OrigPD;

  // Brush 3D projected diameter helper
  const diamPx = api.project3DBrushDiameterPx({ x: 1000, y: 2000, elevation: 0 }, 120);
  assert.ok(Number.isFinite(diamPx) && diamPx > 0, `expected positive projected diameter, got ${diamPx}`);

  Hooks.callAll("3DCanvasToggleMode", false);
  assert.equal(Hooks.events.showstopperBloodChanged.length, 0);
});

console.log(`\nlevels-3d smoke: ALL ${passed} TESTS PASSED`);
