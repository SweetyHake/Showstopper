// Opaque-box 5-tier E2E test suite for Showstopper & Showstopper Plus Snow System.
// Covers Tiers 1-5 across Features F1-F10 + Live Foundry VTT v14 verification rubric.
// Usage:
//   node scripts/blood/_e2e_snow.mjs .
//   node scripts/blood/_e2e_snow.mjs . --tier=1|2|3|4|5
//   node scripts/blood/_e2e_snow.mjs . --tag=BASE|M1|M2|M3
//   node scripts/blood/_e2e_snow.mjs . --json
//   node scripts/blood/_e2e_snow.mjs . --live-rubric

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/* ------------------------------ CLI parsing ------------------------------ */

const args = process.argv.slice(2);
let rootArg = '.';
let filterTier = null;
let filterTag = null;
let jsonMode = false;
let liveRubricMode = false;

for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--json') jsonMode = true;
  else if (a === '--live-rubric') liveRubricMode = true;
  else if (a.startsWith('--tier=')) filterTier = Number(a.slice(7));
  else if (a === '--tier' && args[i + 1]) filterTier = Number(args[++i]);
  else if (a.startsWith('--tag=')) filterTag = a.slice(6).toUpperCase();
  else if (a === '--tag' && args[i + 1]) filterTag = args[++i].toUpperCase();
  else if (!a.startsWith('-')) rootArg = a;
}

const rootDir = path.resolve(rootArg);
const rootUrl = pathToFileURL(rootDir).href;

/* ----------------------- Live Foundry VTT v14 Rubric ---------------------- */

export const LIVE_VERIFICATION_SPEC = Object.freeze({
  phases: [
    'Phase A: foundry_list_servers -> foundry_status (inactive GM e.g. "Gemini") -> snapshot flags + create __SS_E2E_SNOW_TMP__ scene',
    'Phase B: foundry_eval at bloodRenderScale="1" (scale=1.0), verify 0 snow-immersion, populate L1..L7 + bright lights + blood/snow + spells/door, sample 60-frame token walk FPS & chunk pixel headroom',
    'Phase C: foundry_screenshot_viewport (hide_ui=true & hide_ui=false) inspected by 5-criterion FA quality/headroom/L1..L7/interactions+blood/HUD rubric',
    'Phase D: foundry_console_logs(level="error") === 0, foundry_server_logs === 0, restore scene & bloodRenderScale, delete __SS_E2E_SNOW_TMP__, verify flagsSnapshot, foundry_disconnect'
  ],
  evalSetupScript: `
// Phase A/B: Non-destructive ephemeral setup at scale = 1.0
const origScene = canvas.scene ?? null;
window.__ssE2ESnapshot = {
  origSceneId: origScene?.id ?? null,
  sceneId: origScene?.id ?? null,
  origRenderScale: game.settings.get('showstopper', 'bloodRenderScale'),
  origWorldTime: game.time?.worldTime ?? null,
  flagsSnapshot: JSON.stringify(origScene?.flags?.showstopper ?? null)
};
const immersionInConfig = (CONFIG.statusEffects ?? []).filter(e => String(e?.id ?? e).includes('snow-immersion'));
const immersionOnTokens = (canvas.tokens?.placeables ?? []).filter(t =>
  t.actor?.effects?.some(e => e.statuses?.has?.('snow-immersion') || String(e.name || '').includes('snow-immersion'))
);
const tmpScene = await Scene.create({
  name: '__SS_E2E_SNOW_TMP__',
  width: 3000, height: 2000,
  padding: 0,
  levels: [{ name: 'Level', background: { color: '#505868' } }],
  grid: { size: 100, distance: 5, units: 'ft' },
  environment: { globalLight: { enabled: false }, darknessLevel: 0.15 }
});
await tmpScene.view();
await new Promise(r => setTimeout(r, 400));
await game.settings.set('showstopper', 'bloodRenderScale', '1');
await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
const rootApi = globalThis.showstopper ?? game.modules.get('showstopper')?.api;
const api = rootApi?.blood;
if (!api) throw new Error('Showstopper blood API unavailable on globalThis.showstopper / game.modules');
const adapter = rootApi?.bloodSdk?.getSnowAdapter?.();
const store = api.internal?.store;
const stains = [];
// L1..L7 stepped snow showcase (x = 300..2100) + footprints on L1
for (let lv = 1; lv <= 7; lv++) {
  stains.push({ t: lv === 1 ? 4 : 3, x: 300 + (lv - 1) * 300, y: 420, s: 180, a: 0.94, c: '#e8ecf2e0', m: 2, lv });
}
stains.push({ t: 5, fp: 0, x: 275, y: 420, s: 32, a: 0.90, r: 0.1, c: '#9aa4b4d0', m: 2 });
stains.push({ t: 5, fp: 0, x: 315, y: 432, s: 32, a: 0.90, r: 0.1, c: '#9aa4b4d0', m: 2 });
// Walk showcase strip across x=1024: L1 -> L2 -> L7 (straddling x=1024, y=1024) -> blood pool -> L2 -> L1
stains.push({ t: 4, x: 580, y: 1020, s: 150, a: 0.92, c: '#e8ecf2e0', m: 2, lv: 1 });
stains.push({ t: 3, x: 780, y: 1020, s: 170, a: 0.93, c: '#e8ecf2e0', m: 2, lv: 2 });
stains.push({ t: 3, x: 1020, y: 1020, s: 240, a: 0.96, c: '#e8ecf2e0', m: 2, lv: 7 });
stains.push({ t: 3, x: 1200, y: 1020, s: 140, a: 0.95, c: '#a51414ff' });
stains.push({ t: 3, x: 1370, y: 1020, s: 170, a: 0.93, c: '#e8ecf2e0', m: 2, lv: 2 });
stains.push({ t: 4, x: 1540, y: 1020, s: 150, a: 0.92, c: '#e8ecf2e0', m: 2, lv: 1 });
// Chronology showcase: fresh blood on L3, buried blood under L4, partial L1 overlap
stains.push({ t: 3, x: 500, y: 1450, s: 180, a: 0.94, c: '#e8ecf2e0', m: 2, lv: 3 });
stains.push({ t: 0, x: 500, y: 1450, s: 120, a: 0.95, c: '#a51414d8' });
stains.push({ t: 3, x: 850, y: 1450, s: 150, a: 0.95, c: '#a51414d8' });
stains.push({ t: 3, x: 850, y: 1450, s: 180, a: 0.94, c: '#e8ecf2e0', m: 2, lv: 4 });
stains.push({ t: 3, x: 1200, y: 1450, s: 180, a: 0.95, c: '#a51414d8' });
stains.push({ t: 4, x: 1255, y: 1450, s: 80, a: 0.90, c: '#e8ecf2e0', m: 2, lv: 1 });
// Spell & door showcase base snowdrifts (y = 1750): multi-stain clusters for fire & lightning craters
stains.push({ t: 3, x: 300, y: 1750, s: 160, a: 0.94, c: '#e8ecf2e0', m: 2, lv: 4 });
for (let k = 0; k < 6; k++) {
  const ang = (k * Math.PI) / 3;
  stains.push({ t: 3, x: Math.round(300 + Math.cos(ang) * 105), y: Math.round(1750 + Math.sin(ang) * 105), s: 150, a: 0.94, c: '#e8ecf2e0', m: 2, lv: 4 });
}
stains.push({ t: 3, x: 600, y: 1750, s: 180, a: 0.94, c: '#e8ecf2e0', m: 2, lv: 4 });
stains.push({ t: 3, x: 900, y: 1750, s: 150, a: 0.94, c: '#e8ecf2e0', m: 2, lv: 3 });
for (let k = 0; k < 6; k++) {
  const ang = (k * Math.PI) / 3;
  stains.push({ t: 3, x: Math.round(900 + Math.cos(ang) * 105), y: Math.round(1750 + Math.sin(ang) * 105), s: 145, a: 0.94, c: '#e8ecf2e0', m: 2, lv: 3 });
}
stains.push({ t: 3, x: 1200, y: 1750, s: 180, a: 0.94, c: '#e8ecf2e0', m: 2, lv: 4 });
stains.push({ t: 3, x: 1500, y: 1750, s: 180, a: 0.94, c: '#e8ecf2e0', m: 2, lv: 4 });
stains.push({ t: 3, x: 1835, y: 1785, s: 140, a: 0.92, c: '#e8ecf2e0', m: 2, lv: 3 });
api.addStains(stains);
// Execute Spell & Door Showcase: fire melt, cold freeze on L4, lightning melt+scorch, poison corrupt, thunder blast, swing door
api.snow.meltAt(300, 1750, 70, 1.0, { spawnSteam: false });
api.snow.freezeAt(600, 1750, 95, 0);
api.snow.meltAt(900, 1750, 48, 1.2, { spawnSteam: false });
if (adapter?.stainSnowColorAt && store) adapter.stainSnowColorAt(store, 900, 1750, 145, '#2a2a30e0', 0.62);
if (adapter?.stainSnowColorAt && store) adapter.stainSnowColorAt(store, 1200, 1750, 110, '#5c8c3ce0', 0.6, { slump: 1 });
api.snow.blastAt(1500, 1750, 110, 1.0, null, 0, { spawnBurst: false });
const [doorDoc] = await tmpScene.createEmbeddedDocuments('Wall', [
  { c: [1800, 1750, 1900, 1750], door: 1, ds: 0, animation: { type: 'swing', direction: 1, strength: 1 } }
]);
const doorSweep = api.snow.sweepDoor(doorDoc, { ds: 1 }, { prevDs: 0 });
await tmpScene.createEmbeddedDocuments('AmbientLight', [
  { x: 1050, y: 420, config: { bright: 20, dim: 30, luminosity: 0.65, color: null, alpha: 0.15 } },
  { x: 1700, y: 420, config: { bright: 20, dim: 30, luminosity: 0.60, color: '#fff2d8', alpha: 0.18 } }
]);
await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r))));
return {
  foundry: game.version,
  scale: api.stats().scale,
  renderScaleSetting: game.settings.get('showstopper', 'bloodRenderScale'),
  snowAvailable: api.snow.available,
  immersionInConfig: immersionInConfig.length,
  immersionOnTokens: immersionOnTokens.length,
  doorSweep,
  chunks: api.stats().chunks
};
`.trim(),
  evalFpsAndHeadroomScript: `
// Phase B2: Spawn ephemeral token and walk L1 -> L2 -> L7 -> blood -> L2 -> L1 across x=1024 during 60 rAF samples
const rootApi = globalThis.showstopper ?? game.modules.get('showstopper')?.api;
const api = rootApi?.blood;
if (!api) throw new Error('Showstopper blood API unavailable on globalThis.showstopper / game.modules');
const [walker] = await canvas.scene.createEmbeddedDocuments('Token', [{
  name: '__ss_e2e_walker',
  x: 490, y: 970, width: 1, height: 1,
  texture: { src: 'icons/svg/mystery-man.svg' }
}]);
const waypoints = [620, 740, 860, 980, 1100, 1220, 1340, 1460, 1580];
let wpIdx = 0;
let updating = false;
const deltas = [];
let prev = performance.now();
for (let f = 0; f < 60; f++) {
  if (!updating && wpIdx < waypoints.length && f % 6 === 3) {
    updating = true;
    const nx = waypoints[wpIdx++];
    walker.update({ x: nx, y: 970 }).finally(() => { updating = false; });
  }
  await new Promise(r => requestAnimationFrame(t => { deltas.push(t - prev); prev = t; r(); }));
}
while (updating) await new Promise(r => setTimeout(r, 16));
await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
const avgMs = deltas.reduce((a, b) => a + b, 0) / deltas.length;
const maxMs = Math.max(...deltas);
const bakeSpikesOver33ms = deltas.filter(d => d > 33.33).length;
const fps = 1000 / Math.max(0.1, avgMs);
const walkerImmersionFlags = 'snow-immersion' in (walker.flags?.showstopper ?? {});
const walkerImmersionEffects = (walker.actor?.effects ?? []).filter(e =>
  e.statuses?.has?.('snow-immersion') || String(e.name || '').includes('snow-immersion')
).length;
const renderer = api.internal?.renderer;
let maxRgb = 0;
let hasCoolShadow = false;
for (const ch of renderer?.chunks?.values?.() ?? []) {
  const ctx = ch?.canvas?.getContext?.('2d');
  if (!ctx) continue;
  const d = ctx.getImageData(0, 0, ch.canvas.width, ch.canvas.height).data;
  for (let i = 0; i < d.length; i += 16) {
    if (d[i + 3] < 200) continue;
    if (d[i] > maxRgb) maxRgb = d[i];
    if (d[i + 1] > maxRgb) maxRgb = d[i + 1];
    if (d[i + 2] > maxRgb) maxRgb = d[i + 2];
    if (d[i] - d[i + 2] < 0 && d[i + 2] - d[i] >= 8 && d[i + 3] > 220) hasCoolShadow = true;
  }
}
return {
  renderScale: game.settings.get('showstopper', 'bloodRenderScale'),
  scale: api.stats().scale,
  avgMs: +avgMs.toFixed(2),
  maxMs: +maxMs.toFixed(2),
  fps: +fps.toFixed(1),
  bakeSpikesOver33ms,
  walkerImmersionFlags,
  walkerImmersionEffects,
  maxRgb,
  hasCoolShadow
};
`.trim(),
  evalTeardownScript: `
// Phase D: Clean teardown, DB restore & flagsSnapshot verification
const snap = window.__ssE2ESnapshot;
const rootApi = globalThis.showstopper ?? game.modules.get('showstopper')?.api;
const api = rootApi?.blood;
if (canvas.scene?.name === '__SS_E2E_SNOW_TMP__') {
  api?.clear?.();
  await api?.flush?.();
}
if (snap?.origRenderScale != null) await game.settings.set('showstopper', 'bloodRenderScale', snap.origRenderScale);
if (snap?.origWorldTime != null && game.time?.worldTime !== snap.origWorldTime) {
  await game.settings.set('core', 'time', snap.origWorldTime);
}
const origId = snap?.sceneId ?? snap?.origSceneId;
if (origId) await game.scenes.get(origId)?.view();
const tmp = game.scenes.find(s => s.name === '__SS_E2E_SNOW_TMP__');
if (tmp) await tmp.delete();
const afterFlags = origId ? JSON.stringify(game.scenes.get(origId)?.flags?.showstopper ?? null) : null;
const flagsMatch = snap ? afterFlags === snap.flagsSnapshot : true;
const worldTimeMatch = snap?.origWorldTime != null ? game.time?.worldTime === snap.origWorldTime : true;
delete window.__ssE2ESnapshot;
return {
  restored: true,
  flagsMatch,
  worldTimeMatch,
  remainingTmp: game.scenes.filter(s => s.name === '__SS_E2E_SNOW_TMP__').length
};
`.trim()
});

if (liveRubricMode) {
  console.log('=== LIVE FOUNDRY VTT V14 VERIFICATION RUBRIC ===');
  for (const p of LIVE_VERIFICATION_SPEC.phases) console.log(`- ${p}`);
  console.log('\n--- foundry_eval: Setup (Phase A/B1) ---\n' + LIVE_VERIFICATION_SPEC.evalSetupScript);
  console.log('\n--- foundry_eval: FPS & Headroom (Phase B2) ---\n' + LIVE_VERIFICATION_SPEC.evalFpsAndHeadroomScript);
  console.log('\n--- foundry_eval: Teardown (Phase D) ---\n' + LIVE_VERIFICATION_SPEC.evalTeardownScript);
  process.exit(0);
}

/* ------------------ Python PIL/numpy WebP asset decoder ------------------ */

function inspectSnowWebpAsset(webpPath) {
  const py = `
import json, sys
import numpy as np
from PIL import Image
p = sys.argv[1]
im = Image.open(p)
w, h = im.size
mode = im.mode
rgba = np.asarray(im.convert("RGBA"), dtype=np.float64)
rgb = rgba[:, :, :3]
a = rgba[:, :, 3]
r, g, b = rgb[:, :, 0], rgb[:, :, 1], rgb[:, :, 2]
h_diff = np.abs(rgb[:, 0, :] - rgb[:, -1, :]).mean()
v_diff = np.abs(rgb[0, :, :] - rgb[-1, :, :]).mean()
interior_dx = np.abs(rgb[:, 1:, :] - rgb[:, :-1, :])
interior_dy = np.abs(rgb[1:, :, :] - rgb[:-1, :, :])
med_step = float(np.median(np.concatenate([interior_dx.ravel(), interior_dy.ravel()])))
lum = 0.299 * r + 0.587 * g + 0.114 * b
lap = np.abs(4.0 * lum[1:-1, 1:-1] - lum[:-2, 1:-1] - lum[2:, 1:-1] - lum[1:-1, :-2] - lum[1:-1, 2:])
out = {
  "width": int(w), "height": int(h), "mode": mode,
  "alphaMin": int(a.min()), "alphaMax": int(a.max()),
  "meanRgb": [round(float(r.mean()), 2), round(float(g.mean()), 2), round(float(b.mean()), 2)],
  "minRgb": [int(r.min()), int(g.min()), int(b.min())],
  "maxRgb": [int(r.max()), int(g.max()), int(b.max())],
  "p95Rgb": [round(float(np.percentile(r, 95)), 2), round(float(np.percentile(g, 95)), 2), round(float(np.percentile(b, 95)), 2)],
  "meanRMinusB": round(float((r - b).mean()), 2),
  "minLum": round(float(lum.min()), 2),
  "seamH": round(float(h_diff), 3),
  "seamV": round(float(v_diff), 3),
  "medianStep": round(med_step, 3),
  "laplacianMean": round(float(lap.mean()), 3),
  "nanCount": int(np.isnan(rgba).sum())
}
print(json.dumps(out))
`.trim();
  const raw = execFileSync('python', ['-c', py, webpPath], { cwd: rootDir, encoding: 'utf8', timeout: 15000 });
  return JSON.parse(raw.trim());
}

function decodeWebpRgbaBuffer(webpPath) {
  const py = `
import sys
from PIL import Image
im = Image.open(sys.argv[1]).convert("RGBA")
sys.stdout.buffer.write(im.tobytes())
`.trim();
  return execFileSync('python', ['-c', py, webpPath], { cwd: rootDir, maxBuffer: 16 * 1024 * 1024, timeout: 15000 });
}

/* -------- Real-pixel Canvas2D + DOM Element + PIXI + Foundry stubs -------- */

function parseCssHex(str) {
  if (!str || typeof str !== 'string') return { r: 255, g: 255, b: 255, a: 255 };
  const s = str.trim();
  if (s.startsWith('#')) {
    const h = s.slice(1);
    if (h.length === 3) {
      return {
        r: parseInt(h[0] + h[0], 16) || 0,
        g: parseInt(h[1] + h[1], 16) || 0,
        b: parseInt(h[2] + h[2], 16) || 0,
        a: 255
      };
    }
    if (h.length === 6 || h.length === 8) {
      return {
        r: parseInt(h.slice(0, 2), 16) || 0,
        g: parseInt(h.slice(2, 4), 16) || 0,
        b: parseInt(h.slice(4, 6), 16) || 0,
        a: h.length === 8 ? (parseInt(h.slice(6, 8), 16) || 0) : 255
      };
    }
  }
  const m = s.match(/^rgba?\(\s*([0-9.+-]+)\s*,\s*([0-9.+-]+)\s*,\s*([0-9.+-]+)(?:\s*,\s*([0-9.+-]+))?\s*\)$/i);
  if (m) {
    const r = Math.max(0, Math.min(255, Math.round(Number(m[1]) || 0)));
    const g = Math.max(0, Math.min(255, Math.round(Number(m[2]) || 0)));
    const b = Math.max(0, Math.min(255, Math.round(Number(m[3]) || 0)));
    const a = m[4] !== undefined ? Math.max(0, Math.min(255, Math.round((Number(m[4]) || 0) * 255))) : 255;
    return { r, g, b, a };
  }
  return { r: 255, g: 255, b: 255, a: 255 };
}

function evalRadialGradientAt(grd, lx, ly) {
  const stops = grd.stops;
  if (!stops.length) return { r: 0, g: 0, b: 0, a: 0 };
  const dx = grd.x1 - grd.x0;
  const dy = grd.y1 - grd.y0;
  const dr = grd.r1 - grd.r0;
  const ox = lx - grd.x0;
  const oy = ly - grd.y0;
  let t = 0;
  if (dx === 0 && dy === 0) {
    const dist = Math.hypot(ox, oy);
    t = dr === 0 ? (dist <= grd.r0 ? 0 : 1) : (dist - grd.r0) / dr;
  } else {
    const A = dx * dx + dy * dy - dr * dr;
    const B = ox * dx + oy * dy + grd.r0 * dr;
    const C = ox * ox + oy * oy - grd.r0 * grd.r0;
    if (Math.abs(A) < 1e-8) {
      t = Math.abs(B) > 1e-8 ? C / (2 * B) : 0;
    } else {
      const disc = B * B - A * C;
      if (disc < 0) t = 1;
      else {
        const sd = Math.sqrt(disc);
        const t1 = (B - sd) / A;
        const t2 = (B + sd) / A;
        const r1Ok = grd.r0 + t1 * dr >= 0;
        const r2Ok = grd.r0 + t2 * dr >= 0;
        if (r1Ok && r2Ok) t = Math.max(t1, t2);
        else if (r2Ok) t = t2;
        else if (r1Ok) t = t1;
        else t = 1;
      }
    }
  }
  if (t <= stops[0].offset) return stops[0].color;
  const last = stops[stops.length - 1];
  if (t >= last.offset) return last.color;
  for (let i = 0; i < stops.length - 1; i++) {
    const s0 = stops[i], s1 = stops[i + 1];
    if (t >= s0.offset && t <= s1.offset) {
      const span = s1.offset - s0.offset;
      const u = span > 1e-8 ? (t - s0.offset) / span : 1;
      const c0 = s0.color, c1 = s1.color;
      return {
        r: c0.r + (c1.r - c0.r) * u,
        g: c0.g + (c1.g - c0.g) * u,
        b: c0.b + (c1.b - c0.b) * u,
        a: c0.a + (c1.a - c0.a) * u
      };
    }
  }
  return last.color;
}

class FakeImageData {
  constructor(w, h, data) {
    this.width = w;
    this.height = h;
    this.data = data ?? new Uint8ClampedArray(w * h * 4);
  }
}

function ensureBuf(cv) {
  const w = Math.max(0, cv.width | 0);
  const h = Math.max(0, cv.height | 0);
  const needed = w * h * 4;
  if (!cv._pixels || cv._pixels.length !== needed) {
    cv._pixels = new Uint8ClampedArray(needed);
  }
  return cv._pixels;
}

function blendPixel(buf, idx, sr, sg, sb, saNorm, op) {
  if (saNorm <= 0 && op !== 'destination-in') return;
  const dr = buf[idx], dg = buf[idx + 1], db = buf[idx + 2], da = buf[idx + 3] / 255;
  let r = dr, g = dg, b = db, a = da;
  if (op === 'source-in') {
    const na = da * saNorm;
    r = sr; g = sg; b = sb; a = na;
  } else if (op === 'source-atop') {
    if (da <= 0) return;
    r = sr * saNorm + dr * (1 - saNorm);
    g = sg * saNorm + dg * (1 - saNorm);
    b = sb * saNorm + db * (1 - saNorm);
    a = da;
  } else if (op === 'destination-in') {
    a = da * saNorm;
  } else {
    // source-over
    const outA = saNorm + da * (1 - saNorm);
    if (outA <= 0) {
      buf[idx] = buf[idx + 1] = buf[idx + 2] = buf[idx + 3] = 0;
      return;
    }
    r = (sr * saNorm + dr * da * (1 - saNorm)) / outA;
    g = (sg * saNorm + dg * da * (1 - saNorm)) / outA;
    b = (sb * saNorm + db * da * (1 - saNorm)) / outA;
    a = outA;
  }
  buf[idx] = r < 0 ? 0 : r > 255 ? 255 : (r + 0.5) | 0;
  buf[idx + 1] = g < 0 ? 0 : g > 255 ? 255 : (g + 0.5) | 0;
  buf[idx + 2] = b < 0 ? 0 : b > 255 ? 255 : (b + 0.5) | 0;
  buf[idx + 3] = a <= 0 ? 0 : a >= 1 ? 255 : (a * 255 + 0.5) | 0;
}

function createFakeCtx2d(cv, log) {
  let state = {
    m: [1, 0, 0, 1, 0, 0],
    clip: null,
    alpha: 1,
    op: 'source-over',
    fillStyle: '#000000'
  };
  const stack = [];
  let subpaths = [];
  let curSub = null;
  let curX = 0, curY = 0;

  const xform = (x, y) => {
    const [a, b, c, d, e, f] = state.m;
    return [a * x + c * y + e, b * x + d * y + f];
  };

  const boundsFor = (x0, y0, x1, y1) => {
    const w = cv.width | 0, h = cv.height | 0;
    let minX = Math.max(0, Math.floor(x0));
    let minY = Math.max(0, Math.floor(y0));
    let maxX = Math.min(w - 1, Math.ceil(x1));
    let maxY = Math.min(h - 1, Math.ceil(y1));
    if (state.clip) {
      minX = Math.max(minX, state.clip.x0);
      minY = Math.max(minY, state.clip.y0);
      maxX = Math.min(maxX, state.clip.x1);
      maxY = Math.min(maxY, state.clip.y1);
    }
    return { minX, minY, maxX, maxY };
  };

  const ctx = {
    canvas: cv,
    get fillStyle() { return state.fillStyle; },
    set fillStyle(v) { state.fillStyle = v; },
    strokeStyle: '',
    lineWidth: 1,
    lineCap: '',
    get globalAlpha() { return state.alpha; },
    set globalAlpha(v) { state.alpha = Number.isFinite(Number(v)) ? Number(v) : 1; },
    get globalCompositeOperation() { return state.op; },
    set globalCompositeOperation(v) { state.op = v || 'source-over'; },

    save() {
      stack.push({
        m: [...state.m],
        clip: state.clip ? { ...state.clip } : null,
        alpha: state.alpha,
        op: state.op,
        fillStyle: state.fillStyle
      });
    },
    restore() {
      if (stack.length) state = stack.pop();
    },
    getTransform() {
      const [a, b, c, d, e, f] = state.m;
      return { a, b, c, d, e, f };
    },
    setTransform(a, b, c, d, e, f) {
      if (a && typeof a === 'object') {
        state.m = [a.a ?? 1, a.b ?? 0, a.c ?? 0, a.d ?? 1, a.e ?? 0, a.f ?? 0];
      } else {
        state.m = [a, b, c, d, e, f];
      }
    },
    translate(tx, ty) {
      const [a, b, c, d, e, f] = state.m;
      state.m = [a, b, c, d, a * tx + c * ty + e, b * tx + d * ty + f];
    },
    scale(sx, sy) {
      const [a, b, c, d, e, f] = state.m;
      state.m = [a * sx, b * sx, c * sy, d * sy, e, f];
    },
    rotate(rad) {
      const cos = Math.cos(rad), sin = Math.sin(rad);
      const [a, b, c, d, e, f] = state.m;
      state.m = [a * cos + c * sin, b * cos + d * sin, -a * sin + c * cos, -b * sin + d * cos, e, f];
    },
    beginPath() {
      subpaths = [];
      curSub = null;
    },
    moveTo(x, y) {
      curX = x; curY = y;
      const [px, py] = xform(x, y);
      curSub = { pts: [[px, py]], circle: null };
      subpaths.push(curSub);
    },
    lineTo(x, y) {
      curX = x; curY = y;
      if (!curSub) { ctx.moveTo(x, y); return; }
      curSub.circle = null;
      curSub.pts.push(xform(x, y));
    },
    quadraticCurveTo(cpx, cpy, x, y) {
      if (!curSub) ctx.moveTo(curX, curY);
      curSub.circle = null;
      const x0 = curX, y0 = curY;
      for (let i = 1; i <= 6; i++) {
        const t = i / 6, u = 1 - t;
        const qx = u * u * x0 + 2 * u * t * cpx + t * t * x;
        const qy = u * u * y0 + 2 * u * t * cpy + t * t * y;
        curSub.pts.push(xform(qx, qy));
      }
      curX = x; curY = y;
    },
    bezierCurveTo(cp1x, cp1y, cp2x, cp2y, x, y) {
      if (!curSub) ctx.moveTo(curX, curY);
      curSub.circle = null;
      const x0 = curX, y0 = curY;
      for (let i = 1; i <= 8; i++) {
        const t = i / 8, u = 1 - t;
        const bx = u * u * u * x0 + 3 * u * u * t * cp1x + 3 * u * t * t * cp2x + t * t * t * x;
        const by = u * u * u * y0 + 3 * u * u * t * cp1y + 3 * u * t * t * cp2y + t * t * t * y;
        curSub.pts.push(xform(bx, by));
      }
      curX = x; curY = y;
    },
    arc(cx, cy, r, a0, a1) {
      const full = Math.abs(a1 - a0) >= Math.PI * 1.99;
      if (full && Math.abs(state.m[1]) < 1e-6 && Math.abs(state.m[2]) < 1e-6 && Math.abs(Math.abs(state.m[0]) - Math.abs(state.m[3])) < 1e-3) {
        const [tx, ty] = xform(cx, cy);
        const tr = r * Math.abs(state.m[0]);
        if (curSub && curSub.pts.length <= 1) {
          curSub.circle = { x: tx, y: ty, r: tr };
        }
      }
      const steps = Math.max(8, Math.min(24, Math.ceil(r * 0.7)));
      for (let i = 0; i <= steps; i++) {
        const ang = a0 + ((a1 - a0) * i) / steps;
        const px = cx + Math.cos(ang) * r;
        const py = cy + Math.sin(ang) * r;
        if (i === 0 && !curSub) ctx.moveTo(px, py);
        else curSub.pts.push(xform(px, py));
        curX = px; curY = py;
      }
    },
    ellipse(cx, cy, rx, ry, rot = 0, a0 = 0, a1 = Math.PI * 2) {
      const cos = Math.cos(rot), sin = Math.sin(rot);
      const steps = 16;
      for (let i = 0; i <= steps; i++) {
        const ang = a0 + ((a1 - a0) * i) / steps;
        const lx = Math.cos(ang) * rx, ly = Math.sin(ang) * ry;
        const px = cx + lx * cos - ly * sin;
        const py = cy + lx * sin + ly * cos;
        if (i === 0 && !curSub) ctx.moveTo(px, py);
        else curSub.pts.push(xform(px, py));
        curX = px; curY = py;
      }
    },
    rect(x, y, w, h) {
      ctx.moveTo(x, y);
      ctx.lineTo(x + w, y);
      ctx.lineTo(x + w, y + h);
      ctx.lineTo(x, y + h);
      ctx.closePath();
    },
    closePath() {
      if (curSub && curSub.pts.length > 1) curSub.pts.push(curSub.pts[0]);
    },
    clip() {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const sp of subpaths) {
        for (const [px, py] of sp.pts) {
          if (px < x0) x0 = px;
          if (py < y0) y0 = py;
          if (px > x1) x1 = px;
          if (py > y1) y1 = py;
        }
      }
      if (!Number.isFinite(x0)) return;
      const b = boundsFor(x0, y0, x1, y1);
      state.clip = { x0: b.minX, y0: b.minY, x1: b.maxX, y1: b.maxY };
    },
    fill() {
      if (!(cv.width > 0 && cv.height > 0) || !subpaths.length) return;
      const buf = ensureBuf(cv);
      const isGrd = Boolean(state.fillStyle && typeof state.fillStyle === 'object' && state.fillStyle._isRadialGradient);
      const grd = isGrd ? state.fillStyle : null;
      const [m0, m1, m2, m3, m4, m5] = state.m;
      const invDet = isGrd ? (1 / (m0 * m3 - m1 * m2 || 1)) : 1;
      const col = (!isGrd && typeof state.fillStyle === 'string') ? parseCssHex(state.fillStyle) : { r: 224, g: 230, b: 240, a: 255 };
      const saNorm = (col.a / 255) * state.alpha;
      const w = cv.width | 0;
      const op = state.op;
      const ga = state.alpha;
      const paintPx = (px, py, idx) => {
        if (grd) {
          const wx = px + 0.5 - m4, wy = py + 0.5 - m5;
          const gc = evalRadialGradientAt(grd, (m3 * wx - m2 * wy) * invDet, (-m1 * wx + m0 * wy) * invDet);
          blendPixel(buf, idx, gc.r, gc.g, gc.b, (gc.a / 255) * ga, op);
        } else {
          blendPixel(buf, idx, col.r, col.g, col.b, saNorm, op);
        }
      };
      const polys = [];
      for (const sp of subpaths) {
        if (sp.circle) {
          const { x: cx, y: cy, r } = sp.circle;
          const r2 = r * r;
          const b = boundsFor(cx - r, cy - r, cx + r, cy + r);
          for (let py = b.minY; py <= b.maxY; py++) {
            const dy = py + 0.5 - cy;
            const dy2 = dy * dy;
            if (dy2 > r2) continue;
            const rowOff = py * w;
            for (let px = b.minX; px <= b.maxX; px++) {
              const dx = px + 0.5 - cx;
              if (dx * dx + dy2 <= r2) {
                paintPx(px, py, (rowOff + px) << 2);
              }
            }
          }
        } else if (sp.pts.length >= 3) {
          polys.push(sp.pts);
        }
      }
      if (polys.length) {
        let px0 = Infinity, py0 = Infinity, px1 = -Infinity, py1 = -Infinity;
        for (const pts of polys) {
          for (const [x, y] of pts) {
            if (x < px0) px0 = x;
            if (y < py0) py0 = y;
            if (x > px1) px1 = x;
            if (y > py1) py1 = y;
          }
        }
        const b = boundsFor(px0, py0, px1, py1);
        const xs = [];
        for (let py = b.minY; py <= b.maxY; py++) {
          const sy = py + 0.5;
          xs.length = 0;
          for (const pts of polys) {
            for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
              const [xi, yi] = pts[i], [xj, yj] = pts[j];
              if ((yi > sy) !== (yj > sy)) {
                xs.push(xi + ((sy - yi) * (xj - xi)) / (yj - yi));
              }
            }
          }
          if (xs.length < 2) continue;
          xs.sort((a, b2) => a - b2);
          const rowOff = py * w;
          for (let k = 0; k + 1 < xs.length; k += 2) {
            const xStart = Math.max(b.minX, Math.ceil(xs[k] - 0.5));
            const xEnd = Math.min(b.maxX, Math.floor(xs[k + 1] - 0.5));
            for (let px = xStart; px <= xEnd; px++) {
              paintPx(px, py, (rowOff + px) << 2);
            }
          }
        }
      }
    },
    stroke() {},
    fillRect(x, y, rw, rh) {
      if (!(cv.width > 0 && cv.height > 0)) return;
      const [ax, ay] = xform(x, y);
      const [bx, by] = xform(x + rw, y + rh);
      const b = boundsFor(Math.min(ax, bx), Math.min(ay, by), Math.max(ax, bx) - 1e-6, Math.max(ay, by) - 1e-6);
      const buf = ensureBuf(cv);
      const w = cv.width | 0;
      const pat = state.fillStyle && typeof state.fillStyle === 'object' && state.fillStyle._img ? state.fillStyle : null;
      if (pat && pat._img._pixels) {
        const pImg = pat._img;
        const pw = pImg.naturalWidth || pImg.width || 512;
        const ph = pImg.naturalHeight || pImg.height || 512;
        const pBuf = pImg._pixels;
        const [m0, m1, m2, m3, m4, m5] = state.m;
        const det = m0 * m3 - m1 * m2 || 1;
        const psx = pat._mat?.sx || 1, psy = pat._mat?.sy || 1;
        for (let py = b.minY; py <= b.maxY; py++) {
          const rowOff = py * w;
          const wy = py + 0.5 - m5;
          for (let px = b.minX; px <= b.maxX; px++) {
            const wx = px + 0.5 - m4;
            const lx = ((m3 * wx - m2 * wy) / det) / psx;
            const ly = ((-m1 * wx + m0 * wy) / det) / psy;
            const tx = ((Math.floor(lx) % pw) + pw) % pw;
            const ty = ((Math.floor(ly) % ph) + ph) % ph;
            const si = (ty * pw + tx) << 2;
            const saNorm = (pBuf[si + 3] / 255) * state.alpha;
            blendPixel(buf, (rowOff + px) << 2, pBuf[si], pBuf[si + 1], pBuf[si + 2], saNorm, state.op);
          }
        }
        return;
      }
      if (state.fillStyle && typeof state.fillStyle === 'object' && state.fillStyle._isRadialGradient) {
        const grd = state.fillStyle;
        const [m0, m1, m2, m3, m4, m5] = state.m;
        const det = m0 * m3 - m1 * m2 || 1;
        const invDet = 1 / det;
        const op = state.op;
        const ga = state.alpha;
        const needDestAlpha = op === 'source-in' || op === 'source-atop' || op === 'destination-in';
        for (let py = b.minY; py <= b.maxY; py++) {
          const rowOff = py * w;
          const wy = py + 0.5 - m5;
          for (let px = b.minX; px <= b.maxX; px++) {
            const idx = (rowOff + px) << 2;
            if (needDestAlpha && buf[idx + 3] === 0) continue;
            const wx = px + 0.5 - m4;
            const lx = (m3 * wx - m2 * wy) * invDet;
            const ly = (-m1 * wx + m0 * wy) * invDet;
            const col = evalRadialGradientAt(grd, lx, ly);
            const saNorm = (col.a / 255) * ga;
            blendPixel(buf, idx, col.r, col.g, col.b, saNorm, op);
          }
        }
        return;
      }
      const col = typeof state.fillStyle === 'string' ? parseCssHex(state.fillStyle) : { r: 224, g: 230, b: 240, a: 255 };
      const saNorm = (col.a / 255) * state.alpha;
      for (let py = b.minY; py <= b.maxY; py++) {
        const rowOff = py * w;
        for (let px = b.minX; px <= b.maxX; px++) {
          blendPixel(buf, (rowOff + px) << 2, col.r, col.g, col.b, saNorm, state.op);
        }
      }
    },
    clearRect(x, y, rw, rh) {
      if (!(cv.width > 0 && cv.height > 0) || !cv._pixels) return;
      const [ax, ay] = xform(x, y);
      const [bx, by] = xform(x + rw, y + rh);
      const b = boundsFor(Math.min(ax, bx), Math.min(ay, by), Math.max(ax, bx) - 1e-6, Math.max(ay, by) - 1e-6);
      const buf = cv._pixels;
      const w = cv.width | 0;
      for (let py = b.minY; py <= b.maxY; py++) {
        const rowOff = py * w;
        for (let px = b.minX; px <= b.maxX; px++) {
          const i = (rowOff + px) << 2;
          buf[i] = buf[i + 1] = buf[i + 2] = buf[i + 3] = 0;
        }
      }
    },
    drawImage(...a) {
      log.push(['di', state.op, a.map(v => (typeof v === 'number' ? Math.round(v * 100) / 100 : (v?._tag ?? 'c')))]);
      const src = a[0];
      if (!src || !(cv.width > 0 && cv.height > 0)) return;
      const srcW = src.naturalWidth || src.width || 0;
      const srcH = src.naturalHeight || src.height || 0;
      const srcBuf = src._pixels;
      if (!srcBuf || !srcW || !srcH) return;
      let sx = 0, sy = 0, sw = srcW, sh = srcH, dx = 0, dy = 0, dw = srcW, dh = srcH;
      if (a.length === 3) {
        dx = a[1]; dy = a[2];
      } else if (a.length === 5) {
        dx = a[1]; dy = a[2]; dw = a[3]; dh = a[4];
      } else if (a.length >= 9) {
        sx = a[1]; sy = a[2]; sw = a[3]; sh = a[4];
        dx = a[5]; dy = a[6]; dw = a[7]; dh = a[8];
      }
      if (!(sw > 0 && sh > 0 && dw > 0 && dh > 0)) return;
      const dstBuf = ensureBuf(cv);
      const dstW = cv.width | 0;
      const [m0, m1, m2, m3, m4, m5] = state.m;
      const det = m0 * m3 - m1 * m2;
      if (Math.abs(det) < 1e-8) return;
      const corners = [
        xform(dx, dy), xform(dx + dw, dy),
        xform(dx, dy + dh), xform(dx + dw, dy + dh)
      ];
      let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity;
      for (const [cx2, cy2] of corners) {
        if (cx2 < bx0) bx0 = cx2;
        if (cy2 < by0) by0 = cy2;
        if (cx2 > bx1) bx1 = cx2;
        if (cy2 > by1) by1 = cy2;
      }
      const b = boundsFor(bx0, by0, bx1, by1);
      const invDet = 1 / det;
      const ga = state.alpha;
      const op = state.op;
      for (let py = b.minY; py <= b.maxY; py++) {
        const rowOff = py * dstW;
        const wy = py + 0.5 - m5;
        for (let px = b.minX; px <= b.maxX; px++) {
          const wx = px + 0.5 - m4;
          const lx = (m3 * wx - m2 * wy) * invDet;
          const ly = (-m1 * wx + m0 * wy) * invDet;
          const u = (lx - dx) / dw;
          const v = (ly - dy) / dh;
          if (u < 0 || u >= 1 || v < 0 || v >= 1) continue;
          const sxi = Math.min(srcW - 1, Math.max(0, (sx + u * sw) | 0));
          const syi = Math.min(srcH - 1, Math.max(0, (sy + v * sh) | 0));
          const si = (syi * srcW + sxi) << 2;
          const saNorm = (srcBuf[si + 3] / 255) * ga;
          if (saNorm <= 0 && op !== 'destination-in') continue;
          blendPixel(dstBuf, (rowOff + px) << 2, srcBuf[si], srcBuf[si + 1], srcBuf[si + 2], saNorm, op);
        }
      }
    },
    createRadialGradient(x0, y0, r0, x1, y1, r1) {
      const grd = {
        _isRadialGradient: true,
        x0: Number(x0) || 0,
        y0: Number(y0) || 0,
        r0: Number(r0) || 0,
        x1: Number(x1) || 0,
        y1: Number(y1) || 0,
        r1: Number(r1) || 0,
        stops: [],
        addColorStop(offset, color) {
          const off = Math.max(0, Math.min(1, Number(offset) || 0));
          grd.stops.push({ offset: off, color: parseCssHex(color), seq: grd.stops.length });
          grd.stops.sort((a, b) => (a.offset - b.offset) || (a.seq - b.seq));
        }
      };
      return grd;
    },
    createLinearGradient: () => ({ addColorStop: () => {} }),
    createPattern: (img) => ({ _img: img, _mat: null, setTransform(mat) { this._mat = mat; } }),
    createImageData: (w, h) => new FakeImageData(w, h),
    getImageData(x, y, w, h) {
      const out = new FakeImageData(w, h);
      if (!cv._pixels) return out;
      const cw = cv.width | 0, ch = cv.height | 0;
      const src = cv._pixels;
      for (let row = 0; row < h; row++) {
        const sy = y + row;
        if (sy < 0 || sy >= ch) continue;
        for (let col = 0; col < w; col++) {
          const sx = x + col;
          if (sx < 0 || sx >= cw) continue;
          const si = (sy * cw + sx) << 2;
          const di = (row * w + col) << 2;
          out.data[di] = src[si];
          out.data[di + 1] = src[si + 1];
          out.data[di + 2] = src[si + 2];
          out.data[di + 3] = src[si + 3];
        }
      }
      return out;
    },
    putImageData(img, dx = 0, dy = 0, sx = 0, sy = 0, sw = img.width, sh = img.height) {
      if (!img?.data || !(cv.width > 0 && cv.height > 0)) return;
      const dst = ensureBuf(cv);
      const cw = cv.width | 0, ch = cv.height | 0;
      const iw = img.width | 0;
      for (let row = 0; row < sh; row++) {
        const ty = dy + row;
        const ry = sy + row;
        if (ty < 0 || ty >= ch || ry < 0 || ry >= img.height) continue;
        for (let col = 0; col < sw; col++) {
          const tx = dx + col;
          const rx = sx + col;
          if (tx < 0 || tx >= cw || rx < 0 || rx >= iw) continue;
          const si = (ry * iw + rx) << 2;
          const di = (ty * cw + tx) << 2;
          dst[di] = img.data[si];
          dst[di + 1] = img.data[si + 1];
          dst[di + 2] = img.data[si + 2];
          dst[di + 3] = img.data[si + 3];
        }
      }
    }
  };
  return ctx;
}

class FakeCanvas {
  constructor(w = 0, h = 0) {
    this.width = w;
    this.height = h;
    this._log = [];
    this._pixels = null;
    this.style = {};
    this._listeners = new Map();
    this.classList = {
      _set: new Set(),
      add: (...c) => c.forEach(x => this.classList._set.add(x)),
      remove: (...c) => c.forEach(x => this.classList._set.delete(x)),
      toggle: (c, f) => (f === undefined ? (this.classList._set.has(c) ? (this.classList._set.delete(c), false) : (this.classList._set.add(c), true)) : (f ? this.classList._set.add(c) : this.classList._set.delete(c), f)),
      contains: (c) => this.classList._set.has(c)
    };
  }
  getContext() {
    if (!this._ctx) this._ctx = createFakeCtx2d(this, this._log);
    this._ctx.canvas = this;
    return this._ctx;
  }
  addEventListener(t, fn) { (this._listeners.get(t) ?? (this._listeners.set(t, []), this._listeners.get(t))).push(fn); }
  removeEventListener(t, fn) { const l = this._listeners.get(t); if (l) { const i = l.indexOf(fn); if (i >= 0) l.splice(i, 1); } }
  toDataURL() { return 'data:image/png;base64,'; }
}

class FakeElement {
  constructor(tag = 'div') {
    this.tagName = String(tag).toUpperCase();
    this.className = '';
    this.textContent = '';
    this._innerHTML = '';
    this.id = '';
    this.type = '';
    this.value = '';
    this.min = '';
    this.max = '';
    this.step = '';
    this.disabled = false;
    this.style = {};
    this.dataset = {};
    this.attributes = new Map();
    this.children = [];
    this.parentNode = null;
    this._listeners = new Map();
    this.offsetWidth = 220;
    this.offsetHeight = 160;
    this.classList = {
      add: (...cs) => {
        const s = new Set(this.className.split(/\s+/).filter(Boolean));
        cs.forEach(c => s.add(c));
        this.className = [...s].join(' ');
      },
      remove: (...cs) => {
        const s = new Set(this.className.split(/\s+/).filter(Boolean));
        cs.forEach(c => s.delete(c));
        this.className = [...s].join(' ');
      },
      toggle: (c, force) => {
        const has = this.classList.contains(c);
        const next = force === undefined ? !has : Boolean(force);
        if (next) this.classList.add(c);
        else this.classList.remove(c);
        return next;
      },
      contains: (c) => this.className.split(/\s+/).filter(Boolean).includes(c)
    };
  }
  get innerHTML() { return this._innerHTML; }
  set innerHTML(v) { this._innerHTML = String(v ?? ''); if (!v) this.children = []; }
  get isConnected() {
    let cur = this;
    while (cur) {
      if (cur === docBody) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  setAttribute(k, v) { this.attributes.set(k, String(v)); }
  getAttribute(k) { return this.attributes.get(k) ?? null; }
  hasAttribute(k) { return this.attributes.has(k); }
  removeAttribute(k) { this.attributes.delete(k); }
  appendChild(node) {
    if (!node) return node;
    if (node.parentNode && node.parentNode !== this) node.remove();
    node.parentNode = this;
    this.children.push(node);
    return node;
  }
  append(...nodes) {
    for (const n of nodes) if (n && typeof n === 'object') this.appendChild(n);
  }
  remove() {
    if (!this.parentNode) return;
    const i = this.parentNode.children.indexOf(this);
    if (i >= 0) this.parentNode.children.splice(i, 1);
    this.parentNode = null;
  }
  addEventListener(type, fn) {
    let list = this._listeners.get(type);
    if (!list) { list = []; this._listeners.set(type, list); }
    list.push(fn);
  }
  removeEventListener(type, fn) {
    const list = this._listeners.get(type);
    if (!list) return;
    const i = list.indexOf(fn);
    if (i >= 0) list.splice(i, 1);
  }
  dispatchEvent(ev) {
    const e = ev ?? { type: 'click' };
    e.target ??= this;
    e.stopPropagation ??= () => {};
    e.preventDefault ??= () => {};
    for (const fn of [...(this._listeners.get(e.type) ?? [])]) fn(e);
    return true;
  }
  click() { this.dispatchEvent({ type: 'click', target: this }); }
  getBoundingClientRect() { return { left: 20, top: 20, width: this.offsetWidth, height: this.offsetHeight }; }
  setPointerCapture() {}
  querySelectorAll(sel) {
    const out = [];
    const walk = (n) => {
      for (const ch of n.children ?? []) {
        if (matchesSel(ch, sel)) out.push(ch);
        walk(ch);
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
  closest(sel) {
    let cur = this;
    while (cur) {
      if (matchesSel(cur, sel)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
}

function matchesSel(node, sel) {
  for (const part of sel.split(',').map(s => s.trim())) {
    if (part.startsWith('.') && node.classList?.contains(part.slice(1))) return true;
    if (part.toUpperCase() === node.tagName) return true;
    const attrM = part.match(/^\[([^=\]]+)="([^"]*)"\]$/);
    if (attrM) {
      const k = attrM[1], v = attrM[2];
      if (node.getAttribute?.(k) === v) return true;
      if (k.startsWith('data-') && node.dataset) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        if (node.dataset[camel] === v) return true;
      }
    }
  }
  return false;
}

globalThis.DOMMatrix = class FakeDOMMatrix {
  constructor() { this.sx = 1; this.sy = 1; }
  scale(sx, sy = sx) { this.sx *= sx; this.sy *= sy; return this; }
};

const docBody = new FakeElement('body');
const docListeners = new Map();
const winListeners = new Map();

globalThis.HTMLElement = FakeElement;
globalThis.document = {
  body: docBody,
  activeElement: null,
  visibilityState: 'visible',
  createElement: (tag) => (String(tag).toLowerCase() === 'canvas' ? new FakeCanvas() : new FakeElement(tag)),
  addEventListener: (t, fn) => {
    const l = docListeners.get(t) ?? []; l.push(fn); docListeners.set(t, l);
  },
  removeEventListener: (t, fn) => {
    const l = docListeners.get(t); if (l) { const i = l.indexOf(fn); if (i >= 0) l.splice(i, 1); }
  }
};
globalThis.requestAnimationFrame = (fn) => setTimeout(() => fn(performance.now()), 0);
globalThis.window = globalThis;
globalThis.innerWidth = 1920;
globalThis.innerHeight = 1080;
globalThis.addEventListener = (t, fn) => {
  const l = winListeners.get(t) ?? []; l.push(fn); winListeners.set(t, l);
};
globalThis.removeEventListener = (t, fn) => {
  const l = winListeners.get(t); if (l) { const i = l.indexOf(fn); if (i >= 0) l.splice(i, 1); }
};

class FakeRect { constructor(x, y, w, h) { this.x = x; this.y = y; this.width = w; this.height = h; } }
class FakeTexture {
  constructor() {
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
    this.x = 0; this.y = 0; this.zIndex = 0; this.name = '';
    this.position = { set: (x, y) => { this.position.x = x; this.position.y = y; }, x: 0, y: 0 };
    this.anchor = { set: (x, y) => { this.anchor.x = x; this.anchor.y = y ?? x; }, x: 0, y: 0 };
    this.scale = { set: (x, y) => { this.scale.x = x; this.scale.y = y ?? x; }, x: 1, y: 1 };
    this.tint = 0xffffff; this.blendMode = 0; this.eventMode = 'auto'; this.interactiveChildren = true;
    this.parent = null; this.width = 100; this.height = 100;
  }
  addChild(...nodes) { for (const n of nodes) { n.parent = this; this.children.push(n); } }
  removeFromParent() {
    if (this.parent) {
      const i = this.parent.children.indexOf(this);
      if (i >= 0) this.parent.children.splice(i, 1);
      this.parent = null;
    }
  }
  destroy() { this.removeFromParent(); }
  sortChildren() {}
}
class FakeSprite extends FakeObservable { constructor(tex) { super(); this.texture = tex ?? new FakeTexture(); } }
class FakeParticleContainer extends FakeObservable {
  constructor(maxSize, properties, batchSize) {
    super();
    this.maxSize = maxSize;
    this.batchSize = batchSize ?? 16384;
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
  Filter: class { constructor(v, f, u) { this.uniforms = u ?? {}; this.padding = 0; } destroy() {} },
  Program: { from: () => ({}) },
  SimplePlane: class extends FakeObservable { constructor(tex) { super(); this.texture = tex; this.shader = null; } },
  MeshMaterial: class { constructor(tex, opts = {}) { this.texture = tex; Object.assign(this, opts); } },
  BLEND_MODES: { SRC_IN: 3, ERASE: 24 },
  Graphics: class extends FakeObservable { clear() { return this; } beginFill() { return this; } drawRect() { return this; } endFill() { return this; } },
  Color: {
    shared: {
      setValue(v) { this._v = v; return this; },
      toRgbArray(arr) { if (arr) { arr[0] = 0.65; arr[1] = 0.08; arr[2] = 0.08; } return arr; }
    }
  }
};

/* ------------------ Event-Dispatching Foundry Globals ------------------ */

const hookMap = new Map();
globalThis.Hooks = {
  on(name, fn) {
    let list = hookMap.get(name);
    if (!list) { list = []; hookMap.set(name, list); }
    list.push({ fn, once: false });
    return fn;
  },
  once(name, fn) {
    let list = hookMap.get(name);
    if (!list) { list = []; hookMap.set(name, list); }
    list.push({ fn, once: true });
    return fn;
  },
  off(name, fn) {
    const list = hookMap.get(name);
    if (!list) return;
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i].fn === fn) list.splice(i, 1);
    }
  },
  callAll(name, ...params) {
    const list = hookMap.get(name);
    if (!list?.length) return true;
    for (const entry of [...list]) {
      if (entry.once) {
        const idx = list.indexOf(entry);
        if (idx >= 0) list.splice(idx, 1);
      }
      entry.fn(...params);
    }
    return true;
  }
};

class UsersCollection extends Array {
  get(id) { return this.find(u => u?.id === id) ?? null; }
}

const settingsStore = new Map([
  ['bloodEnabled', true],
  ['bloodFootprints', true],
  ['bloodRenderScale', '1'],
  ['bloodColor', '#a51414d8'],
  ['bloodCreatureColors', true],
  ['bloodBleedStatus', true],
  ['bloodBleedInterval', 6],
  ['bloodStationary', true],
  ['bloodTrail', true],
  ['bloodStepPuffs', true],
  ['bloodParticles', true],
  ['bloodDeathPool', true],
  ['bloodOnlyInCombat', false],
  ['bloodWallsBlock', false],
  ['bloodSnowAccumulation', true],
  ['bloodSnowRate', 'normal'],
  ['bloodSnowThaw', true],
  ['bloodAging', true],
  ['bloodDryHours', 12],
  ['bloodRainWash', true],
  ['bloodDamageProfiles', true],
  ['bloodBackSplash', true],
  ['bloodCastOff', true],
  ['bloodWallDrips', true],
  ['bloodBloodied', true],
  ['bloodCorpseImprints', false],
  ['bloodUseWounds', false],
  ['bloodHpPath', 'attributes.hp.value'],
  ['bloodHpMaxPath', 'attributes.hp.max'],
  ['bloodCreatureTypePath', 'details.type.value'],
  ['bloodCreatureTypeCustomPath', '']
]);

const enJson = JSON.parse(readFileSync(path.join(rootDir, 'lang/en.json'), 'utf8'));
const ruJson = JSON.parse(readFileSync(path.join(rootDir, 'lang/ru.json'), 'utf8'));

function lookupDot(obj, dotPath) {
  return String(dotPath).split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), obj);
}

let activeLocaleJson = enJson;

function makeScene(id = 'scene1', { width = 3000, height = 2000, weather = '', grid = 100 } = {}) {
  const flags = { showstopper: {} };
  const setFlagPath = (scope, k, v) => {
    flags[scope] ??= {};
    const parts = k.split('.');
    let obj = flags[scope];
    for (let i = 0; i < parts.length - 1; i++) {
      if (typeof obj[parts[i]] !== 'object' || obj[parts[i]] === null) obj[parts[i]] = {};
      obj = obj[parts[i]];
    }
    const last = parts[parts.length - 1];
    if (v === null || v === undefined) delete obj[last];
    else obj[last] = v;
  };
  return {
    id,
    weather,
    grid: { size: grid, distance: 5 },
    dimensions: { sceneX: 0, sceneY: 0, sceneWidth: width, sceneHeight: height, width, height },
    regions: [],
    levels: null,
    flags,
    getFlag: (m, k) => {
      const parts = k.split('.');
      let obj = flags[m];
      for (const p of parts) obj = obj?.[p];
      return obj;
    },
    setFlag: async (m, k, v) => setFlagPath(m, k, v),
    unsetFlag: async (m, k) => setFlagPath(m, k, null)
  };
}

let currentScene = makeScene('scene1');
const tickers = [];
const socketListeners = new Map();
globalThis.emitLog = [];
const warnLog = [];

globalThis.canvas = {
  ready: true,
  grid: { size: 100 },
  scene: currentScene,
  level: null,
  bounds: { x: 0, y: 0, width: 3000, height: 2000 },
  dimensions: { sceneX: 0, sceneY: 0, sceneWidth: 3000, sceneHeight: 2000 },
  primary: new FakeObservable(),
  tiles: { placeables: [] },
  tokens: { placeables: [], controlled: [] },
  walls: { placeables: [], quadtree: null },
  lighting: { placeables: [] },
  drawings: { active: false, interactiveChildren: true, hover: null },
  stage: Object.assign(new FakeObservable(), {
    pivot: { x: 1500, y: 1000 },
    scale: { x: 1, y: 1 },
    toLocal: (p) => ({ x: p.x, y: p.y })
  }),
  app: {
    view: new FakeCanvas(1920, 1080),
    screen: { width: 1920, height: 1080 },
    ticker: {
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

globalThis.CONFIG = {
  RegionBehavior: {
    dataModels: {},
    typeLabels: {},
    typeIcons: {},
    typeHints: {}
  },
  Token: { objectClass: { prototype: {} } },
  statusEffects: []
};

globalThis.PlaceablesLayer = class { undoHistory() { return []; } };

globalThis.foundry = {
  utils: { getProperty: (obj, p) => String(p).split('.').reduce((o, k) => o?.[k], obj) },
  canvas: { groups: { PrimaryCanvasGroup: { SORT_LAYERS: { TILES: 1 } } } },
  applications: {
    api: {
      HandlebarsApplicationMixin: (C) => C,
      ApplicationV2: class {},
      DialogV2: { confirm: async () => true }
    }
  },
  data: {
    fields: { StringField: class { constructor(o) { this.options = o; } } },
    regionBehaviors: { RegionBehaviorType: class {} }
  }
};

const showstopperModule = { id: 'showstopper', active: true, api: {} };
const gmUsers = new UsersCollection({ id: 'gm1', active: true, isGM: true }, { id: 'p1', active: true, isGM: false });

globalThis.game = {
  user: { id: 'gm1', isGM: true, targets: new Set() },
  users: gmUsers,
  system: { id: 'dnd5e' },
  time: { worldTime: 1000 },
  i18n: {
    localize: (k) => {
      const v = lookupDot(activeLocaleJson, k);
      return typeof v === 'string' ? v : k;
    }
  },
  settings: {
    register: (m, k, cfg) => {
      if (!settingsStore.has(k) && cfg && 'default' in cfg) settingsStore.set(k, cfg.default);
    },
    get: (m, k) => settingsStore.get(k),
    set: (m, k, v) => settingsStore.set(k, v)
  },
  modules: {
    get: (id) => (id === 'showstopper' ? showstopperModule : { id, active: false })
  },
  scenes: {
    get: (id) => (id === currentScene?.id ? currentScene : null)
  },
  combat: null,
  socket: {
    on: (ch, fn) => {
      const l = socketListeners.get(ch) ?? [];
      l.push(fn);
      socketListeners.set(ch, l);
    },
    emit: (ch, data) => {
      emitLog.push({ ch, ...data });
    }
  },
  audio: { play: async () => ({ node: { playbackRate: { value: 1 } } }) }
};

globalThis.ui = {
  notifications: {
    warn: (m) => warnLog.push(String(m)),
    info: () => {}
  },
  controls: { activate: () => {} }
};

/* ---------------- Dynamic Module Imports & Lifecycle Check ---------------- */

const { parseColor } = await import(`${rootUrl}/scripts/blood/colors.mjs`);
const { BloodAtlas } = await import(`${rootUrl}/scripts/blood/textures.mjs`);
const { BloodStore, STAIN, FOOTPRINT_SUBTYPE } = await import(`${rootUrl}/scripts/blood/stains.mjs`);
const { BloodRenderer } = await import(`${rootUrl}/scripts/blood/renderer.mjs`);
const { TrailEngine, resolveMoveAction } = await import(`${rootUrl}/scripts/blood/trail.mjs`);
const { BloodEventHooks } = await import(`${rootUrl}/scripts/blood/events.mjs`);
const { BloodBrush } = await import(`${rootUrl}/scripts/blood/brush.mjs`);
const { createBrushHUD } = await import(`${rootUrl}/scripts/blood/hud.mjs`);
const { wireBloodUndo, undoLastBloodOp, resetBloodUndo } = await import(`${rootUrl}/scripts/blood/undo.mjs`);
const { clearTokenBlood, getTokenBlood, setTokenBlood } = await import(`${rootUrl}/scripts/blood/bloodied.mjs`);
const { RainWashEngine } = await import(`${rootUrl}/scripts/blood/rain-wash.mjs`);
const P = await import(`${rootUrl}/scripts/blood/particles.mjs`);
const sb = await import(`${rootUrl}/scripts/blood/snow-bridge.mjs`);
const bnd = await import(`${rootUrl}/scripts/integrations/boundless.mjs`);
await import(`${rootUrl}/scripts/blood/entry.mjs`);

// Boot Free module BEFORE loading showstopper-plus snow.mjs (verifies Free-only mode cleanly)
Hooks.callAll('init');
Hooks.callAll('ready');
Hooks.callAll('canvasReady');

const freeSnowAvailableBeforePlus = globalThis.showstopper?.blood?.snow?.available;
const freeHudSample = createBrushHUD({
  getParams: () => ({ color: '#a51414d8', size: 120, density: 2, alpha: 0.85, type: 'splat', material: 0, elev: 0, eraseMatOnly: false, noWash: false, snowDepth: 0, snowSkirt: true }),
  setParams: () => {},
  getMode: () => 'paint',
  setMode: () => {},
  getCount: () => 0,
  onClear: () => {},
  onClearMaterial: () => {},
  onClose: () => {}
});
const freeHudSnowBtnDisplay = freeHudSample.element.querySelector('[data-substance="2"]')?.style?.display;
freeHudSample.destroy();

// Now load showstopper-plus snow engine (attaches adapter lazily via onSnowAdapter)
const snowMod = await import(`${rootUrl}/plus/scripts/blood/snow.mjs`);
const { SnowAccumulator, SNOW_BEHAVIOR_TYPE, isSnowWriter, registerSnowRegionBehavior } = snowMod;

/* --------------------- Test Helpers & Scenario Harness --------------------- */

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

function makeFlagBag() {
  const flags = { showstopper: {} };
  return {
    flags,
    getFlag: (m, k) => flags[m]?.[k],
    setFlag: async (m, k, v) => { (flags[m] ??= {})[k] = v; },
    unsetFlag: async (m, k) => { if (flags[m]) delete flags[m][k]; },
    update: async (patch) => {
      for (const [k, v] of Object.entries(patch)) {
        const md = k.match(/^flags\.([^.]+)\.-=(.+)$/);
        if (md) { if (flags[md[1]]) delete flags[md[1]][md[2]]; continue; }
        const ms = k.match(/^flags\.([^.]+)\.(.+)$/);
        if (ms) (flags[ms[1]] ??= {})[ms[2]] = v;
      }
    }
  };
}

function makeActor(id, { hp = 50, max = 50, type = 'humanoid', hasPlayerOwner = true } = {}) {
  const bag = makeFlagBag();
  const actor = {
    id,
    uuid: `Actor.${id}`,
    documentName: 'Actor',
    hasPlayerOwner,
    system: { attributes: { hp: { value: hp, max } }, details: { type: { value: type } } },
    effects: [],
    ...bag,
    getActiveTokens() { return canvas.tokens.placeables.filter(t => t.actor === actor); }
  };
  return actor;
}

function makeToken(id, x, y, opts = {}) {
  const { elev = 0, hidden = false, fpStyle = 'auto', actor = null, linked = true, w = 1, h = 1, level = null, movementAction = null, light = null } = opts;
  const grid = canvas.grid?.size ?? 100;
  const bag = makeFlagBag();
  if (fpStyle && fpStyle !== 'auto') bag.flags.showstopper.footprintStyle = fpStyle;
  const doc = {
    id,
    uuid: `Scene.${currentScene.id}.Token.${id}`,
    documentName: 'Token',
    scene: currentScene,
    parent: currentScene,
    actor,
    actorLink: linked,
    x: x - (w * grid) / 2,
    y: y - (h * grid) / 2,
    width: w,
    height: h,
    elevation: elev,
    hidden,
    level,
    movementAction,
    light,
    ...bag
  };
  const tok = {
    id,
    w: w * grid,
    h: h * grid,
    center: { x, y },
    visible: !hidden,
    actor,
    document: doc
  };
  doc.object = tok;
  return tok;
}

function createScenarioHarness(opts = {}) {
  const {
    width = 3000, height = 2000, weather = '', grid = 100,
    isGM = true, renderScale = '1', locale = 'en',
    withRenderer = false, withEvents = false, withAccumulator = false
  } = opts;

  activeLocaleJson = locale === 'ru' ? ruJson : enJson;
  currentScene = makeScene('scene1', { width, height, weather, grid });
  canvas.scene = currentScene;
  canvas.grid = { size: grid };
  canvas.dimensions = currentScene.dimensions;
  canvas.bounds = { x: 0, y: 0, width, height };
  canvas.level = null;
  canvas.tiles.placeables = [];
  canvas.walls.placeables = [];
  canvas.walls.quadtree = null;
  canvas.lighting.placeables = [];
  canvas.tokens.placeables = [];
  canvas.tokens.controlled = [];
  canvas.stage.pivot = { x: width / 2, y: height / 2 };
  canvas.stage.scale = { x: 1, y: 1 };
  canvas.app.screen = { width: 1920, height: 1080 };
  globalThis.Boundless = undefined;
  game.user.id = isGM ? 'gm1' : 'p1';
  game.user.isGM = isGM;
  game.user.targets = new Set();
  game.users = new UsersCollection({ id: 'gm1', active: true, isGM: true }, { id: 'p1', active: true, isGM: false });
  game.time.worldTime = 1000;
  settingsStore.set('bloodEnabled', true);
  settingsStore.set('bloodRenderScale', String(renderScale));
  settingsStore.set('bloodSnowAccumulation', true);
  settingsStore.set('bloodSnowRate', 'normal');
  settingsStore.set('bloodSnowThaw', true);
  settingsStore.set('bloodParticles', true);
  settingsStore.set('bloodStepPuffs', true);
  settingsStore.set('bloodFootprints', true);
  settingsStore.set('bloodTrail', true);
  settingsStore.set('bloodBleedStatus', true);
  settingsStore.set('bloodBloodied', true);
  settingsStore.set('bloodRainWash', true);
  settingsStore.set('bloodWallsBlock', false);
  settingsStore.set('bloodDamageProfiles', true);
  settingsStore.set('bloodBrushMaterial', 0);
  settingsStore.set('bloodBrushSnowDepth', 0);
  settingsStore.set('bloodBrushElevation', '0');
  emitLog.length = 0;
  warnLog.length = 0;
  P.stopAllBursts();
  resetBloodUndo();

  const store = new BloodStore(currentScene);
  const renderer = withRenderer ? new BloodRenderer({ scale: Number(renderScale) || 1 }) : null;
  if (renderer) store.setRenderer(renderer);
  wireBloodUndo(() => ({ store, renderer }));
  const events = withEvents ? new BloodEventHooks(() => store, () => renderer) : null;
  if (events) events.register();
  const accum = withAccumulator ? new SnowAccumulator(() => store) : null;
  if (accum) {
    accum.register();
    accum._onCanvasReady();
  }

  return {
    scene: currentScene,
    store,
    renderer,
    events,
    accum,
    advanceTime(dtSec, { drain = true } = {}) {
      game.time.worldTime += dtSec;
      Hooks.callAll('updateWorldTime', game.time.worldTime, dtSec);
      if (drain && accum) {
        let guard = 0;
        while (guard++ < 40) {
          const st = accum._state;
          const hasWork = (st?.q > 0) || (st?.thawQ > 0) || accum._regionSets().clearing.length > 0;
          accum._drain();
          if (!hasWork || (!st?.q && !st?.thawQ)) break;
        }
      }
    },
    dispose() {
      try { events?.dispose(); } catch {}
      try { accum?.dispose(); } catch {}
      try { renderer?.destroy(); } catch {}
      try { store?.destroy(); } catch {}
      resetBloodUndo();
      wireBloodUndo(null);
      P.stopAllBursts();
      globalThis.Boundless = undefined;
      activeLocaleJson = enJson;
      game.user.id = 'gm1';
      game.user.isGM = true;
    }
  };
}

let cachedWebpMetrics = null;
function getWebpMetrics() {
  if (!cachedWebpMetrics) {
    cachedWebpMetrics = inspectSnowWebpAsset(path.join(rootDir, 'plus/assets/snow/snow-albedo.webp'));
  }
  return cachedWebpMetrics;
}

let albedoImageInstalled = false;
function installRealWebpImageStub() {
  if (albedoImageInstalled && typeof globalThis.Image === 'function') return;
  const webpPath = path.join(rootDir, 'plus/assets/snow/snow-albedo.webp');
  const m = getWebpMetrics();
  const raw = decodeWebpRgbaBuffer(webpPath);
  const pixels = new Uint8ClampedArray(raw.buffer, raw.byteOffset, raw.byteLength);
  globalThis.Image = class FakeWebpImage {
    constructor() {
      this.naturalWidth = m.width;
      this.naturalHeight = m.height;
      this.width = m.width;
      this.height = m.height;
      this._pixels = pixels;
      this.onload = null;
      this.onerror = null;
    }
    set src(v) {
      this._src = v;
      if (typeof this.onload === 'function') this.onload();
    }
    get src() { return this._src; }
  };
  albedoImageInstalled = true;
}

/* --------------------- Test Registry (120 Tests T1..T4) --------------------- */

const tests = [];
function addTest(id, tier, area, tags, name, fn) {
  tests.push({ id, tier, area, tags, tag: tags[0], name, fn });
}

/* ========================= TIER 1: HAPPY PATH (52) ========================= */

// F1: Texture & FA Visual Metrics
addTest('T1-F1-01', 1, 'F1', ['M1'], 'snow-albedo.webp dimensions & format', () => {
  const m = getWebpMetrics();
  assert(m.width === 1024 && m.height === 1024, `expected 1024x1024 WebP, got ${m.width}x${m.height}`);
  assert(m.alphaMin === 255 && m.alphaMax === 255 && m.nanCount === 0, `unexpected alpha/nan: ${JSON.stringify(m)}`);
});

addTest('T1-F1-02', 1, 'F1', ['M1'], 'FA-grade cool neutral luminance & headroom', () => {
  const m = getWebpMetrics();
  assert(m.meanRgb[0] >= 200 && m.meanRgb[0] <= 228, `mean R out of [200..228]: ${m.meanRgb}`);
  assert(m.meanRgb[2] >= 210 && m.meanRgb[2] <= 232, `mean B out of [210..232]: ${m.meanRgb}`);
  assert(Math.max(...m.p95Rgb) <= 234, `p95 > 234 (insufficient headroom): ${m.p95Rgb}`);
  assert(Math.max(...m.maxRgb) <= 238, `max RGB > 238 (bright-light blowout risk): ${m.maxRgb}`);
  assert(m.meanRMinusB <= -6 && m.meanRMinusB >= -20, `expected cool tint R-B in [-20..-6], got ${m.meanRMinusB}`);
});

addTest('T1-F1-03', 1, 'F1', ['M1'], 'Toroidal seamlessness across tile wraps', () => {
  const m = getWebpMetrics();
  const limit = Math.max(2.5, m.medianStep * 3.0);
  assert(m.seamH <= limit && m.seamV <= limit, `seam discontinuity H=${m.seamH}, V=${m.seamV} (limit=${limit}, medStep=${m.medianStep})`);
});

addTest('T1-F1-04', 1, 'F1', ['M1'], 'Multi-frequency micro-grain (no soap)', () => {
  const m = getWebpMetrics();
  assert(m.laplacianMean >= 2.2, `Laplacian detail too low/soapy: ${m.laplacianMean} < 2.2`);
});

// Order-independent unloaded-albedo fallback test: isolates global Image and preloaded BloodAtlas state in try/finally
addTest('T2-F1-03', 2, 'F1', ['BASE'], 'Missing/unloaded albedo graceful fallback', async () => {
  const hadImage = Object.prototype.hasOwnProperty.call(globalThis, 'Image');
  const prevImage = globalThis.Image;
  const wasLoaded = BloodAtlas.hasSnowAlbedo();
  const savedAtlas = {
    hasSnowAlbedo: BloodAtlas.hasSnowAlbedo,
    snowAlbedoData: BloodAtlas.snowAlbedoData,
    snowAlbedoPixels: BloodAtlas.snowAlbedoPixels,
    snowAlbedoPattern: BloodAtlas.snowAlbedoPattern,
    preloadSnowAlbedo: BloodAtlas.preloadSnowAlbedo
  };
  delete globalThis.Image;
  if (wasLoaded) {
    BloodAtlas.reset();
    BloodAtlas.hasSnowAlbedo = () => false;
    BloodAtlas.snowAlbedoData = () => null;
    BloodAtlas.snowAlbedoPixels = () => null;
    BloodAtlas.snowAlbedoPattern = () => null;
    BloodAtlas.preloadSnowAlbedo = () => {};
  }
  const h = createScenarioHarness({ withRenderer: true, renderScale: '0.5' });
  try {
    const targetAtlas = wasLoaded
      ? (await import(`${rootUrl}/scripts/blood/textures.mjs?t2f103=${Date.now()}`)).BloodAtlas
      : BloodAtlas;
    targetAtlas.preloadSnowAlbedo();
    assert(targetAtlas.hasSnowAlbedo() === false, 'fresh BloodAtlas must remain unloaded without global Image');
    assert(targetAtlas.snowAlbedoData() === null, 'fresh snowAlbedoData() must be null when unloaded');
    assert(targetAtlas.snowAlbedoPixels() === null, 'fresh snowAlbedoPixels() must be null when unloaded');
    assert(BloodAtlas.hasSnowAlbedo() === false, 'expected hasSnowAlbedo() === false before preload');
    const s = h.store.createStain({ t: STAIN.POOL, x: 300, y: 300, s: 140, a: 0.9, c: '#e8ecf2e0', m: 2, lv: 3 });
    h.store.add([s], { broadcast: false });
    h.renderer.flush();
    assert(h.renderer.chunks.size >= 1, 'fallback renderer should still produce chunks without albedo');
    const ch = h.renderer.chunks.get('0|0,0');
    assert(ch?.canvas, 'expected chunk 0|0,0 canvas');
    const img = ch.canvas.getContext('2d').getImageData(100, 100, 120, 120).data;
    let opaqueSnowPx = 0;
    for (let i = 0; i < img.length; i += 4) {
      if (img[i + 3] >= 180) opaqueSnowPx++;
    }
    assert(opaqueSnowPx > 50, `fallback chunk canvas rendered too few opaque snow pixels (${opaqueSnowPx} <= 50)`);
  } finally {
    h.dispose();
    if (wasLoaded) Object.assign(BloodAtlas, savedAtlas);
    BloodAtlas.reset();
    if (hadImage) globalThis.Image = prevImage;
    else delete globalThis.Image;
  }
});

addTest('T1-F1-05', 1, 'F1', ['M1'], 'BloodAtlas.snowSurfaceMaps() & non-boosting snowAlbedoPixels()/snowAlbedoData()', () => {
  const maps = BloodAtlas.snowSurfaceMaps();
  for (const key of ['uPillow', 'uSastrugi', 'uPowder', 'uVeil', 'uSparkle', 'uCrust', 'uGrain', 'dHeight', 'dPocket', 'dClod']) {
    assert(maps[key] instanceof Float32Array && maps[key].length === 512 * 512, `missing Float32Array ${key}`);
  }
  installRealWebpImageStub();
  BloodAtlas.reset();
  let readyFired = false;
  BloodAtlas.preloadSnowAlbedo(() => { readyFired = true; });
  assert(readyFired && BloodAtlas.hasSnowAlbedo(), 'preloadSnowAlbedo failed to decode WebP image');
  const px512 = BloodAtlas.snowAlbedoPixels();
  assert(px512 instanceof Uint8Array && px512.length === 512 * 512 * 3, 'snowAlbedoPixels buffer invalid');
  let maxVal = 0;
  for (let i = 0; i < px512.length; i++) if (px512[i] > maxVal) maxVal = px512[i];
  assert(maxVal <= 238, `snowAlbedoPixels boosted highlights above 238: max=${maxVal}`);
  const full = typeof BloodAtlas.snowAlbedoData === 'function' ? BloodAtlas.snowAlbedoData() : null;
  assert(full && full.size === 1024 && full.data instanceof Uint8Array && full.data.length === 1024 * 1024 * 3,
    `expected full 1024x1024 snowAlbedoData(), got ${full ? full.size : null}`);
});

// F2: 7 Elevation Levels (L1..L7)
addTest('T1-F2-01', 1, 'F2', ['M1'], 'SNOW_LEVEL L1..L7 enum completeness', () => {
  const L = sb.SNOW_LEVEL;
  assert(L.NONE === 0 && L.LIGHT === 1 && L.MEDIUM === 2 && L.DRIFT === 3 && L.DRIFT_HIGH === 4 && L.DRIFT_DEEP === 5 && L.MAX === 7,
    `base SNOW_LEVEL keys broken: ${JSON.stringify(L)}`);
  assert(sb.MAX_SNOW_LEVEL === 7, `MAX_SNOW_LEVEL !== 7: ${sb.MAX_SNOW_LEVEL}`);
  assert(L.DRIFT_TOWERING === 6, `missing named level 6 key DRIFT_TOWERING=6 in ${JSON.stringify(L)}`);
});

addTest('T1-F2-02', 1, 'F2', ['BASE'], 'snowLevelToFeet mapping 0..7', () => {
  const got = Array.from({ length: 8 }, (_, i) => sb.snowLevelToFeet(i));
  const exp = [0, 0.2, 0.5, 1, 2, 3, 4, 5];
  assert(JSON.stringify(got) === JSON.stringify(exp), `got ${JSON.stringify(got)}, expected ${JSON.stringify(exp)}`);
});

addTest('T1-F2-03', 1, 'F2', ['BASE'], 'L1 hoarfrost & L2 0.5 ft distinct placement', () => {
  const h = createScenarioHarness({ withRenderer: true, renderScale: '1' });
  try {
    const s1 = h.store.createStain({ t: STAIN.DROPLETS, x: 250, y: 250, s: 120, a: 0.85, c: '#e8ecf2e0', m: 2, lv: 1 });
    const s2 = h.store.createStain({ t: STAIN.SPLAT, x: 700, y: 250, s: 140, a: 0.9, c: '#e8ecf2e0', m: 2, lv: 2 });
    h.store.add([s1, s2], { broadcast: false });
    h.renderer.flush();
    assert(sb.snowLevelAt(h.store, 250, 250, 0) === 1, 'expected L1 at (250,250)');
    assert(sb.snowLevelAt(h.store, 700, 250, 0) === 2, 'expected L2 at (700,250)');
    assert((h.renderer._lowSnowCounts.get('0|0,0') ?? 0) === 2, 'expected L1 & L2 tracked in _lowSnowCounts');
  } finally { h.dispose(); }
});

addTest('T1-F2-04', 1, 'F2', ['M2'], 'L3..L7 monotonic elevation, shadow reach & plateau headroom', () => {
  const h = createScenarioHarness({ withRenderer: true, renderScale: '1' });
  try {
    installRealWebpImageStub();
    BloodAtlas.preloadSnowAlbedo();
    const tierStats = [];
    for (let lv = 3; lv <= 7; lv++) {
      const sub = createScenarioHarness({ withRenderer: true, renderScale: '1' });
      try {
        const st = sub.store.createStain({ t: STAIN.POOL, x: 400, y: 400, s: 180, a: 0.95, c: '#e8ecf2e0', m: 2, lv });
        sub.store.add([st], { broadcast: false });
        sub.renderer.flush();
        const ch = sub.renderer.chunks.get('0|0,0');
        const img = ch.canvas.getContext('2d').getImageData(0, 0, 1024, 1024).data;
        let maxR = 0, maxG = 0, maxB = 0, shadowMaxY = 0, shadowPx = 0;
        for (let y = 0; y < 1024; y++) {
          for (let x = 0; x < 1024; x++) {
            const p = (y * 1024 + x) << 2;
            if (img[p + 3] < 40) continue;
            if (img[p] > maxR) maxR = img[p];
            if (img[p + 1] > maxG) maxG = img[p + 1];
            if (img[p + 2] > maxB) maxB = img[p + 2];
            if (y > 440 && img[p + 2] - img[p] > 24 && img[p] < 165) {
              shadowPx++;
              if (y > shadowMaxY) shadowMaxY = y;
            }
          }
        }
        tierStats.push({ lv, maxR, maxG, maxB, shadowMaxY, shadowPx });
      } finally { sub.dispose(); }
    }
    const peakMax = Math.max(...tierStats.map(s => Math.max(s.maxR, s.maxG, s.maxB)));
    assert(peakMax <= 232, `L3..L7 baked plateau RGB=${peakMax} exceeds <=232 Foundry lighting headroom`);
    for (let k = 1; k < tierStats.length; k++) {
      const prev = tierStats[k - 1], cur = tierStats[k];
      assert(cur.shadowMaxY >= prev.shadowMaxY,
        `L${prev.lv} -> L${cur.lv} shadow reach regressed (${prev.shadowMaxY} -> ${cur.shadowMaxY})`);
      assert(cur.shadowMaxY > prev.shadowMaxY || cur.shadowPx > prev.shadowPx,
        `L${prev.lv} -> L${cur.lv} shadow/extrusion did not increase (${JSON.stringify(prev)} vs ${JSON.stringify(cur)})`);
    }
    assert(tierStats[4].shadowMaxY > tierStats[0].shadowMaxY + 25,
      `L7 shadow reach (${tierStats[4].shadowMaxY}) should clearly exceed L3 (${tierStats[0].shadowMaxY})`);
  } finally { h.dispose(); }
});

addTest('T1-F2-05', 1, 'F2', ['M3'], 'snowLevelFromNear resolves full 1..7 scale', () => {
  const h = createScenarioHarness();
  try {
    const mkDrops = (n) => Array.from({ length: n }, (_, k) =>
      h.store.createStain({ t: STAIN.DROPLETS, x: 500 + (k % 3) * 4, y: 500 + ((k / 3) | 0) * 4, s: 100, a: 0.9, c: '#e8ecf2e0', m: 2 })
    );
    const lv1 = sb.snowLevelFromNear(mkDrops(1), 500, 500, 100, 0);
    const lv5 = sb.snowLevelFromNear(mkDrops(30), 500, 500, 100, 0);
    const lv7 = sb.snowLevelFromNear(mkDrops(60), 500, 500, 100, 0);
    assert(lv1 === 1, `expected lv1=1, got ${lv1}`);
    assert(lv5 >= 5, `expected lv5>=5, got ${lv5}`);
    assert(lv7 === 7, `expected snowLevelFromNear to reach L7 with dense snowfall, got ${lv7}`);
  } finally { h.dispose(); }
});

// F3: Walking, Footprints & Drag Trenches
addTest('T1-F3-01', 1, 'F3', ['BASE'], 'Standard walk leaves alternating footprints on L1', () => {
  const h = createScenarioHarness({ withEvents: true });
  try {
    h.store.add([
      h.store.createStain({ t: STAIN.DROPLETS, x: 250, y: 300, s: 180, a: 0.9, c: '#e8ecf2e0', m: 2, lv: 1 }),
      h.store.createStain({ t: STAIN.DROPLETS, x: 380, y: 300, s: 180, a: 0.9, c: '#e8ecf2e0', m: 2, lv: 1 }),
      h.store.createStain({ t: STAIN.DROPLETS, x: 500, y: 300, s: 180, a: 0.9, c: '#e8ecf2e0', m: 2, lv: 1 })
    ], { broadcast: false });
    const tok = makeToken('w1', 200, 300, { fpStyle: 'boot' });
    canvas.tokens.placeables.push(tok);
    Hooks.callAll('preUpdateToken', tok.document, { x: 550, y: 250 }, {});
    const prints = h.store.stains.filter(s => s.t === STAIN.FOOTPRINT && s.m === 2);
    assert(prints.length >= 4, `expected >=4 snow footprints, got ${prints.length}`);
    assert(prints.every(p => (p.fp ?? 0) === 0), 'expected boot footprint subtype 0');
  } finally { h.dispose(); }
});

addTest('T1-F3-02', 1, 'F3', ['BASE'], 'Creature footprint archetypes (paw, claw, hoof)', () => {
  const h = createScenarioHarness({ withEvents: true });
  try {
    for (let y = 300; y <= 600; y += 150) {
      for (let x = 320; x <= 560; x += 120) {
        h.store.add([h.store.createStain({ t: STAIN.DROPLETS, x, y, s: 160, a: 0.9, c: '#e8ecf2e0', m: 2, lv: 1 })], { broadcast: false });
      }
    }
    const specs = [['paw', FOOTPRINT_SUBTYPE.PAW], ['claw', FOOTPRINT_SUBTYPE.CLAW], ['hoof', FOOTPRINT_SUBTYPE.HOOF]];
    for (let idx = 0; idx < specs.length; idx++) {
      const [style, expectedFp] = specs[idx];
      const y = 300 + idx * 150;
      const tok = makeToken(`tok-${style}`, 300, y, { fpStyle: style });
      canvas.tokens.placeables.push(tok);
      const before = h.store.count;
      Hooks.callAll('preUpdateToken', tok.document, { x: 550, y: y - 50 }, {});
      const added = h.store.stains.slice(before).filter(s => s.t === STAIN.FOOTPRINT && s.m === 2);
      assert(added.length >= 2 && added.every(p => p.fp === expectedFp), `style=${style} expected fp=${expectedFp}, got ${added.map(p => p.fp)}`);
    }
  } finally { h.dispose(); }
});

addTest('T1-F3-03', 1, 'F3', ['BASE'], 'Wading through L4 drift carves 3D trench & tramples legacy drift', () => {
  const h = createScenarioHarness({ withEvents: true });
  try {
    const drift = h.store.createStain({ t: STAIN.POOL, x: 400, y: 400, s: 260, a: 0.94, c: '#e8ecf2e0', m: 2, lv: 4 });
    const legacy = h.store.createStain({ t: STAIN.POOL, x: 400, y: 800, s: 260, a: 0.94, c: '#e8ecf2e0', m: 2 });
    h.store.add([drift, legacy], { broadcast: false });
    const tok1 = makeToken('wade1', 260, 400, { fpStyle: 'boot' });
    Hooks.callAll('preUpdateToken', tok1.document, { x: 500, y: 350 }, {});
    const trenches = h.store.stains.filter(s => s.t === STAIN.SMEAR && s.m === 2);
    assert(trenches.length >= 2, `expected SMEAR trench in L4 drift, got ${trenches.length}`);
    const tok2 = makeToken('wade2', 260, 800, { fpStyle: 'boot' });
    Hooks.callAll('preUpdateToken', tok2.document, { x: 500, y: 750 }, {});
    const legAfter = h.store.stains.find(s => s.i === legacy.i);
    assert(legAfter && legAfter.a < 0.94, `expected unleveled drift alpha trampled down, got ${legAfter?.a}`);
  } finally { h.dispose(); }
});

addTest('T1-F3-04', 1, 'F3', ['BASE'], 'Crawling carves continuous snow furrow without boot prints', () => {
  const h = createScenarioHarness({ withEvents: true });
  try {
    h.store.add([h.store.createStain({ t: STAIN.POOL, x: 400, y: 400, s: 320, a: 0.94, c: '#e8ecf2e0', m: 2, lv: 3 })], { broadcast: false });
    const tok = makeToken('crawl1', 260, 400, { movementAction: 'crawl' });
    Hooks.callAll('preUpdateToken', tok.document, { x: 500, y: 350 }, { action: 'crawl' });
    const smears = h.store.stains.filter(s => s.t === STAIN.SMEAR && s.m === 2);
    const prints = h.store.stains.filter(s => s.t === STAIN.FOOTPRINT);
    assert(smears.length >= 2 && prints.length === 0, `expected continuous SMEAR furrow only, got smears=${smears.length}, prints=${prints.length}`);
  } finally { h.dispose(); }
});

addTest('T1-F3-05', 1, 'F3', ['BASE'], 'Jump & teleport dents + fly skips ground snow', () => {
  const h = createScenarioHarness({ withEvents: true });
  try {
    h.store.add([
      h.store.createStain({ t: STAIN.POOL, x: 200, y: 300, s: 220, a: 0.92, c: '#e8ecf2e0', m: 2, lv: 3 }),
      h.store.createStain({ t: STAIN.POOL, x: 500, y: 300, s: 220, a: 0.92, c: '#e8ecf2e0', m: 2, lv: 3 }),
      h.store.createStain({ t: STAIN.POOL, x: 800, y: 300, s: 220, a: 0.92, c: '#e8ecf2e0', m: 2, lv: 3 }),
      h.store.createStain({ t: STAIN.POOL, x: 200, y: 800, s: 220, a: 0.92, c: '#e8ecf2e0', m: 2, lv: 3 }),
      h.store.createStain({ t: STAIN.POOL, x: 800, y: 800, s: 220, a: 0.92, c: '#e8ecf2e0', m: 2, lv: 3 })
    ], { broadcast: false });
    const tJump = makeToken('tj', 200, 300);
    Hooks.callAll('preUpdateToken', tJump.document, { x: 750, y: 250 }, { jump: true });
    const midPrints = h.store.stains.filter(s => s.m === 2 && (s.t === STAIN.SMEAR || s.t === STAIN.FOOTPRINT) && s.x > 350 && s.x < 650 && s.y < 500);
    const endDents = h.store.stains.filter(s => s.m === 2 && s.t === STAIN.SMEAR && s.y < 500 && (s.x < 320 || s.x > 680));
    assert(midPrints.length === 0 && endDents.length >= 2, `jump should dent takeoff/landing only, mid=${midPrints.length}, ends=${endDents.length}`);

    const beforeFly = h.store.count;
    const tFly = makeToken('tf', 200, 300, { elev: 15, movementAction: 'fly' });
    Hooks.callAll('preUpdateToken', tFly.document, { x: 750, y: 250 }, { action: 'fly' });
    assert(h.store.count === beforeFly, `flying at elev=15 must not add ground tracks (${h.store.count} vs ${beforeFly})`);

    const tTp = makeToken('ttp', 200, 800);
    const beforeTp = h.store.count;
    Hooks.callAll('preUpdateToken', tTp.document, { x: 750, y: 750 }, { teleport: true });
    assert(h.store.count > beforeTp, 'teleport across snow should stamp departure/arrival dents');
  } finally { h.dispose(); }
});

addTest('T1-F3-06', 1, 'F3', ['BASE'], 'Ctrl+Z movement undo removes snow tracks', () => {
  const h = createScenarioHarness({ withEvents: true });
  try {
    h.store.add([
      h.store.createStain({ t: STAIN.DROPLETS, x: 300, y: 300, s: 180, a: 0.92, c: '#e8ecf2e0', m: 2, lv: 1 }),
      h.store.createStain({ t: STAIN.DROPLETS, x: 430, y: 300, s: 180, a: 0.92, c: '#e8ecf2e0', m: 2, lv: 1 })
    ], { broadcast: false });
    const baseCount = h.store.count;
    const tok = makeToken('tu1', 250, 300, { fpStyle: 'boot' });
    const origX = tok.document.x;
    Hooks.callAll('preUpdateToken', tok.document, { x: 450, y: 250 }, {});
    assert(h.store.count > baseCount, 'expected footprints added before undo');
    tok.document.x = 450;
    Hooks.callAll('updateToken', tok.document, { x: origX, y: 250 }, { isUndo: true });
    assert(h.store.count === baseCount, `expected undo to restore stain count ${baseCount}, got ${h.store.count}`);
  } finally { h.dispose(); }
});

// F4: Spells & Damage Reactions
addTest('T1-F4-01', 1, 'F4', ['BASE'], 'Fire / Radiant / Acid melts snow + spawns steam', () => {
  const h = createScenarioHarness({ withEvents: true });
  try {
    const actor = makeActor('fa1', { hp: 40, max: 40 });
    const tok = makeToken('ft1', 400, 400, { actor });
    const tokRad = makeToken('ft1r', 900, 400, { actor: makeActor('fa1r', { hp: 40, max: 40 }) });
    const tokAcid = makeToken('ft1a', 1400, 400, { actor: makeActor('fa1a', { hp: 40, max: 40 }) });
    canvas.tokens.placeables.push(tok, tokRad, tokAcid);
    const core = h.store.createStain({ t: STAIN.POOL, x: 400, y: 400, s: 120, a: 0.9, c: '#e8ecf2e0', m: 2, lv: 3 });
    const rim = h.store.createStain({ t: STAIN.POOL, x: 572, y: 400, s: 120, a: 0.9, c: '#e8ecf2e0', m: 2, lv: 4 });
    const radCore = h.store.createStain({ t: STAIN.POOL, x: 900, y: 400, s: 120, a: 0.9, c: '#e8ecf2e0', m: 2, lv: 3 });
    const acidCore = h.store.createStain({ t: STAIN.POOL, x: 1400, y: 400, s: 120, a: 0.9, c: '#e8ecf2e0', m: 2, lv: 3 });
    h.store.add([core, rim, radCore, acidCore], { broadcast: false });
    h.events._interactSnowOnDamage(tok, 'fire', 0.9);
    assert(!h.store.stains.some(s => s.i === core.i), 'expected inner core snow melted by fire');
    const rimAfter = h.store.stains.find(s => s.i === rim.i);
    assert(rimAfter && rimAfter.lv < 4, `expected outer rim reduced, got lv=${rimAfter?.lv}`);
    assert(P.debugStats().active > 0, 'expected steam particle burst');
    P.stopAllBursts();
    h.events._interactSnowOnDamage(tokRad, 'radiant', 0.9);
    assert(!h.store.stains.some(s => s.i === radCore.i), 'expected radiant damage to melt core snow');
    h.events._interactSnowOnDamage(tokAcid, 'acid', 0.9);
    assert(!h.store.stains.some(s => s.i === acidCore.i), 'expected acid damage to melt core snow');
  } finally { h.dispose(); }
});

addTest('T1-F4-02', 1, 'F4', ['BASE'], 'Lightning flash-melts core and scorches rim', () => {
  const h = createScenarioHarness({ withEvents: true });
  try {
    const core = h.store.createStain({ t: STAIN.POOL, x: 400, y: 400, s: 100, a: 0.9, c: '#e8ecf2e0', m: 2, lv: 3 });
    const rim = h.store.createStain({ t: STAIN.POOL, x: 485, y: 400, s: 120, a: 0.9, c: '#e8ecf2e0', m: 2, lv: 3 });
    h.store.add([core, rim], { broadcast: false });
    h.events._applyAoESnowEffect(h.store, [{ x: 400, y: 400, r: 90 }], 'lightning', 0);
    const rimAfter = h.store.stains.find(s => s.i === rim.i);
    assert(!h.store.stains.some(s => s.i === core.i), 'expected lightning core flash-melted');
    assert(rimAfter && rimAfter.c !== '#e8ecf2e0', `expected lightning rim scorched, got ${rimAfter?.c}`);
  } finally { h.dispose(); }
});

addTest('T1-F4-03', 1, 'F4', ['M3'], 'Cold freezeSnowAt coats L1..L7 snow surfaces visibly atop drift', () => {
  const h = createScenarioHarness();
  try {
    const drift = h.store.createStain({ t: STAIN.POOL, x: 500, y: 500, s: 180, a: 0.94, c: '#e8ecf2e0', m: 2, lv: 4 });
    h.store.add([drift], { broadcast: false });
    const frost = sb.freezeSnowAt(h.store, 500, 500, 100, 0);
    assert(frost && frost.m === 2, 'freezeSnowAt returned null');
    assert((frost.lv ?? 1) >= 4, `freezeSnowAt over L4 drift must carry lv >= 4 (got ${frost.lv}) so glaze renders atop drift`);
  } finally { h.dispose(); }
});

addTest('T1-F4-04', 1, 'F4', ['BASE'], 'Poison / Necrotic corrupts & slumps L4 snowdrifts', () => {
  const h = createScenarioHarness({ withEvents: true });
  try {
    const sP = h.store.createStain({ t: STAIN.POOL, x: 300, y: 300, s: 150, a: 0.92, c: '#e8ecf2e0', m: 2, lv: 4 });
    const sN = h.store.createStain({ t: STAIN.POOL, x: 800, y: 300, s: 150, a: 0.92, c: '#e8ecf2e0', m: 2, lv: 4 });
    h.store.add([sP, sN], { broadcast: false });
    h.events._applyAoESnowEffect(h.store, [{ x: 300, y: 300, r: 100 }], 'poison', 0);
    h.events._applyAoESnowEffect(h.store, [{ x: 800, y: 300, r: 100 }], 'necrotic', 0);
    const pAfter = h.store.stains.find(s => s.i === sP.i);
    const nAfter = h.store.stains.find(s => s.i === sN.i);
    assert(pAfter && pAfter.lv === 3 && pAfter.c !== '#e8ecf2e0', `poison expected lv=3 + green tint, got ${JSON.stringify(pAfter)}`);
    assert(nAfter && nAfter.lv === 3 && nAfter.c !== '#e8ecf2e0', `necrotic expected lv=3 + dark tint, got ${JSON.stringify(nAfter)}`);
  } finally { h.dispose(); }
});

addTest('T1-F4-05', 1, 'F4', ['M3'], 'Thunder / Force blastSnowAt craters drift & scatters elevated rim clods', () => {
  const h = createScenarioHarness({ withEvents: true });
  try {
    const drift = h.store.createStain({ t: STAIN.POOL, x: 500, y: 500, s: 180, a: 0.94, c: '#e8ecf2e0', m: 2, lv: 4 });
    const forceDrift = h.store.createStain({ t: STAIN.POOL, x: 1000, y: 500, s: 180, a: 0.94, c: '#e8ecf2e0', m: 2, lv: 4 });
    h.store.add([drift, forceDrift], { broadcast: false });
    const n = sb.blastSnowAt(h.store, 500, 500, 120, 1.0, null, 0, { spawnBurst: false });
    assert(n >= 1, 'blastSnowAt did not affect drift');
    h.events._applyAoESnowEffect(h.store, [{ x: 1000, y: 500, r: 120 }], 'force', 0);
    assert(!h.store.stains.some(s => s.i === forceDrift.i && s.lv >= 4), 'force AoE should blast/crater snowdrift');
    const clumps = h.store.stains.filter(s => s.m === 2 && (s.t === STAIN.SPLASH || s.t === STAIN.DROPLETS));
    assert(clumps.length >= 2 && clumps.every(c => (c.lv ?? 1) >= 2),
      `scattered blast clumps must have lv >= 2 to sit above crater rim, got ${JSON.stringify(clumps.map(c => c.lv))}`);
  } finally { h.dispose(); }
});

addTest('T1-F4-06', 1, 'F4', ['BASE'], 'AoE Template awaiting damage roll executes single snow reaction on roll', () => {
  const h = createScenarioHarness({ withEvents: true });
  try {
    const snow = h.store.createStain({ t: STAIN.POOL, x: 600, y: 600, s: 160, a: 0.94, c: '#e8ecf2e0', m: 2, lv: 4 });
    h.store.add([snow], { broadcast: false });
    const region = {
      id: 'reg-fireball',
      uuid: 'Scene.scene1.Region.reg-fireball',
      parent: h.scene,
      shapes: [{ type: 'circle', x: 600, y: 600, radius: 140 }],
      flags: { dnd5e: { item: 'Item.fireball1', activity: 'Item.fireball1.Activity.save1' } }
    };
    h.scene.regions.push(region);
    Hooks.callAll('createRegion', region);
    assert(h.store.stains.some(s => s.i === snow.i), 'placing template before damage roll must not melt snow');
    Hooks.callAll('dnd5e.rollDamageV2', [{ options: { type: 'fire' } }], {
      subject: { item: { uuid: 'Item.fireball1' }, uuid: 'Item.fireball1.Activity.save1' }
    });
    assert(!h.store.stains.some(s => s.i === snow.i), 'rolling fire damage should melt queued AoE snow');
  } finally { h.dispose(); }
});

// F5: Falls (>=10ft), Prone & Prop Dragging
addTest('T1-F5-01', 1, 'F5', ['BASE'], 'Fall >= 10 ft blasts impact crater + prone dent', () => {
  const h = createScenarioHarness({ withEvents: true });
  try {
    h.store.add([h.store.createStain({ t: STAIN.POOL, x: 500, y: 500, s: 200, a: 0.94, c: '#e8ecf2e0', m: 2, lv: 4 })], { broadcast: false });
    const tok = makeToken('fall1', 500, 500, { elev: 20 });
    Hooks.callAll('preUpdateToken', tok.document, { elevation: 0 }, {});
    const dents = h.store.stains.filter(s => s.m === 2 && s.t === STAIN.SMEAR);
    assert(dents.length >= 1, 'expected fall impact dent in snow');
  } finally { h.dispose(); }
});

addTest('T1-F5-02', 1, 'F5', ['BASE'], 'Fall < 10 ft does NOT blast impact crater', () => {
  const h = createScenarioHarness({ withEvents: true });
  try {
    h.store.add([h.store.createStain({ t: STAIN.POOL, x: 500, y: 500, s: 200, a: 0.94, c: '#e8ecf2e0', m: 2, lv: 4 })], { broadcast: false });
    const before = h.store.count;
    const tok = makeToken('fall2', 500, 500, { elev: 5 });
    Hooks.callAll('preUpdateToken', tok.document, { elevation: 0 }, {});
    assert(h.store.count === before, `5 ft step-down must not blast crater (${h.store.count} vs ${before})`);
  } finally { h.dispose(); }
});

addTest('T1-F5-03', 1, 'F5', ['BASE'], 'Flying takeoff/landing wingbeat downdraft', () => {
  const h = createScenarioHarness({ withEvents: true });
  try {
    h.store.add([h.store.createStain({ t: STAIN.POOL, x: 500, y: 500, s: 200, a: 0.94, c: '#e8ecf2e0', m: 2, lv: 3 })], { broadcast: false });
    const tok = makeToken('fly1', 500, 500, { elev: 0, movementAction: 'fly' });
    Hooks.callAll('preUpdateToken', tok.document, { elevation: 10 }, { action: 'fly' });
    const clumps = h.store.stains.filter(s => s.m === 2 && (s.t === STAIN.SPLASH || s.t === STAIN.DROPLETS));
    assert(clumps.length >= 2, 'expected wingbeat downdraft snow scatter');
  } finally { h.dispose(); }
});

addTest('T1-F5-04', 1, 'F5', ['BASE'], 'Prone ActiveEffect creates body imprint in snow', () => {
  const h = createScenarioHarness({ withEvents: true });
  try {
    h.store.add([h.store.createStain({ t: STAIN.POOL, x: 500, y: 500, s: 200, a: 0.94, c: '#e8ecf2e0', m: 2, lv: 3 })], { broadcast: false });
    const actor = makeActor('pa1');
    const tok = makeToken('pt1', 500, 500, { actor });
    canvas.tokens.placeables.push(tok);
    Hooks.callAll('createActiveEffect', { parent: actor, disabled: false, name: 'Prone', statuses: new Set(['prone']) });
    const dents = h.store.stains.filter(s => s.m === 2 && s.t === STAIN.SMEAR);
    assert(dents.length >= 1, 'expected prone body imprint');
  } finally { h.dispose(); }
});

addTest('T1-F5-05', 1, 'F5', ['BASE'], 'Dragging ground prop tile (<=600 px) plows snow', () => {
  const h = createScenarioHarness({ withEvents: true });
  try {
    h.store.add([h.store.createStain({ t: STAIN.POOL, x: 500, y: 400, s: 220, a: 0.94, c: '#e8ecf2e0', m: 2, lv: 3 })], { broadcast: false });
    const tileDoc = { id: 'cart1', x: 300, y: 300, width: 200, height: 200, elevation: 0, roof: false, occlusion: { mode: 0 } };
    Hooks.callAll('preUpdateTile', tileDoc, { x: 420 });
    const dents = h.store.stains.filter(s => s.m === 2 && s.t === STAIN.SMEAR);
    assert(dents.length >= 1, 'expected tile drag plow dent in snow');
  } finally { h.dispose(); }
});

// F6: Doors (5 Door Types)
addTest('T1-F6-01', 1, 'F6', ['BASE'], 'swing door sweeps arc & piles snow ridge', () => {
  const h = createScenarioHarness();
  try {
    h.store.add([h.store.createStain({ t: STAIN.DROPLETS, x: 350, y: 340, s: 90, a: 0.85, c: '#e8ecf2e0', m: 2, lv: 3 })], { broadcast: false });
    const res = sb.sweepDoorSnow(h.store, { id: 'dw1', door: 1, ds: 1, c: [300, 300, 400, 300], animation: { type: 'swing', direction: 1, strength: 1 } }, { ds: 1 }, { prevDs: 0 });
    assert(res.type === 'swing' && res.cleared >= 1 && res.piled === 1, `unexpected swing result: ${JSON.stringify(res)}`);
  } finally { h.dispose(); }
});

addTest('T1-F6-02', 1, 'F6', ['BASE'], 'slide door clears wall corridor & piles at slide stop', () => {
  const h = createScenarioHarness();
  try {
    h.store.add([h.store.createStain({ t: STAIN.DROPLETS, x: 350, y: 305, s: 90, a: 0.85, c: '#e8ecf2e0', m: 2, lv: 2 })], { broadcast: false });
    const res = sb.sweepDoorSnow(h.store, { id: 'dw2', door: 1, ds: 1, c: [300, 300, 400, 300], animation: { type: 'slide', direction: 1, strength: 1 } }, { ds: 1 }, { prevDs: 0 });
    assert(res.type === 'slide' && res.cleared >= 1 && res.piled === 1, `unexpected slide result: ${JSON.stringify(res)}`);
  } finally { h.dispose(); }
});

addTest('T1-F6-03', 1, 'F6', ['BASE'], 'ascend gate sheds snow on open, slams ridges on close', () => {
  const h = createScenarioHarness();
  try {
    const wall = { id: 'dw3', door: 1, ds: 1, c: [300, 300, 400, 300], animation: { type: 'ascend', direction: 1, strength: 1 } };
    const sOpen = h.store.createStain({ t: STAIN.DROPLETS, x: 350, y: 300, s: 90, a: 0.85, c: '#e8ecf2e0', m: 2, lv: 3 });
    h.store.add([sOpen], { broadcast: false });
    const rOpen = sb.sweepDoorSnow(h.store, wall, { ds: 1 }, { prevDs: 0 });
    const shedAfter = h.store.stains.find(s => s.i === sOpen.i);
    assert(rOpen.type === 'ascend' && rOpen.cleared >= 1 && shedAfter && shedAfter.a < 0.85,
      `ascend open should shed snow: ${JSON.stringify(rOpen)}, shed=${JSON.stringify(shedAfter)}`);
    h.store.add([h.store.createStain({ t: STAIN.DROPLETS, x: 350, y: 300, s: 90, a: 0.85, c: '#e8ecf2e0', m: 2, lv: 3 })], { broadcast: false });
    const rClose = sb.sweepDoorSnow(h.store, wall, { ds: 0 }, { prevDs: 1 });
    assert(rClose.piled === 2, `ascend close expected 2 slammed ridges, got ${JSON.stringify(rClose)}`);
  } finally { h.dispose(); }
});

addTest('T1-F6-04', 1, 'F6', ['BASE'], 'descend slab pulls snow seam on open, pushes ridges on close', () => {
  const h = createScenarioHarness();
  try {
    const wall = { id: 'dw4', door: 1, ds: 1, c: [300, 300, 400, 300], animation: { type: 'descend', direction: 1, strength: 1 } };
    h.store.add([h.store.createStain({ t: STAIN.DROPLETS, x: 350, y: 300, s: 90, a: 0.85, c: '#e8ecf2e0', m: 2, lv: 3 })], { broadcast: false });
    const rOpen = sb.sweepDoorSnow(h.store, wall, { ds: 1 }, { prevDs: 0 });
    h.store.add([h.store.createStain({ t: STAIN.DROPLETS, x: 350, y: 300, s: 90, a: 0.85, c: '#e8ecf2e0', m: 2, lv: 3 })], { broadcast: false });
    const rClose = sb.sweepDoorSnow(h.store, wall, { ds: 0 }, { prevDs: 1 });
    assert(rOpen.type === 'descend' && rOpen.cleared >= 1 && rClose.piled === 2, `descend open=${JSON.stringify(rOpen)}, close=${JSON.stringify(rClose)}`);
  } finally { h.dispose(); }
});

addTest('T1-F6-05', 1, 'F6', ['BASE'], 'swirl iris door clears vortex & piles 2 swirling ridges', () => {
  const h = createScenarioHarness();
  try {
    h.store.add([h.store.createStain({ t: STAIN.DROPLETS, x: 350, y: 300, s: 90, a: 0.85, c: '#e8ecf2e0', m: 2, lv: 3 })], { broadcast: false });
    const res = sb.sweepDoorSnow(h.store, { id: 'dw5', door: 1, ds: 1, c: [300, 300, 400, 300], animation: { type: 'swirl', direction: 1, strength: 1 } }, { ds: 1 }, { prevDs: 0 });
    assert(res.type === 'swirl' && res.cleared >= 1 && res.piled === 2, `unexpected swirl result: ${JSON.stringify(res)}`);
  } finally { h.dispose(); }
});

// F7: Weather Accumulation & Thaw
addTest('T1-F7-01', 1, 'F7', ['BASE'], 'Clock-driven snowfall accumulation across deck', async () => {
  const h = createScenarioHarness({ width: 1000, height: 1000, weather: 'snow', withAccumulator: true });
  try {
    h.advanceTime(6 * 3600);
    await h.accum._saveState?.();
    const snow = h.store.stains.filter(s => s.m === 2);
    assert(snow.length >= 20, `expected >=20 accumulated snow drops, got ${snow.length}`);
    const q1 = snow.some(s => s.x < 500 && s.y < 500);
    const q4 = snow.some(s => s.x >= 500 && s.y >= 500);
    assert(q1 && q4, 'expected cell deck coverage across scene quadrants');
    assert(Boolean(h.accum._state && h.accum._state.t > 1000), 'expected snow accumulator state updated');
  } finally { h.dispose(); }
});

addTest('T1-F7-02', 1, 'F7', ['BASE'], 'Blizzard rate (1.8x) & wall-drift piling', () => {
  let qNorm = 0;
  const h1 = createScenarioHarness({ width: 1000, height: 1000, weather: 'snow', withAccumulator: true });
  try {
    h1.advanceTime(600, { drain: false });
    qNorm = h1.accum.stats().queued;
  } finally { h1.dispose(); }
  const h2 = createScenarioHarness({ width: 1000, height: 1000, weather: 'blizzard', withAccumulator: true });
  try {
    h2.advanceTime(600, { drain: false });
    const qBlizz = h2.accum.stats().queued;
    assert(qBlizz > qNorm * 1.5, `blizzard queue (${qBlizz}) should exceed ~1.8x normal (${qNorm})`);
    canvas.walls.placeables = [{ document: { c: [500, 200, 500, 800], door: 0, ds: 0 } }];
    h2.advanceTime(12 * 3600);
    const nearWallDrifts = h2.store.stains.filter(s => s.m === 2 && Math.abs(s.x - 500) <= 100 && (s.lv ?? 1) >= 3);
    assert(nearWallDrifts.length >= 1, 'expected blizzard wall-adjacent snowdrifts (lv >= 3)');
  } finally { h2.dispose(); }
});

addTest('T1-F7-03', 1, 'F7', ['BASE'], 'Snowfall buries old tracks via burySnowTracksAt', () => {
  const h = createScenarioHarness();
  try {
    const fp = h.store.createStain({ t: STAIN.FOOTPRINT, x: 400, y: 400, s: 50, a: 0.7, c: '#9aa4b4d0', m: 2 });
    const rut = h.store.createStain({ t: STAIN.SMEAR, x: 420, y: 400, s: 80, a: 0.7, c: '#9aa4b4d0', m: 2 });
    h.store.add([fp, rut], { broadcast: false });
    const touched = sb.burySnowTracksAt(h.store, 410, 400, 120, 0, 2.5);
    assert(touched === 2, `expected 2 tracks buried, got ${touched}`);
    const fpAfter = h.store.stains.find(s => s.i === fp.i);
    assert(!fpAfter || fpAfter.a < 0.7, 'expected track buried/erased');
  } finally { h.dispose(); }
});

addTest('T1-F7-04', 1, 'F7', ['BASE'], 'Thaw & rain (3.0x rate) melts snow progressively', () => {
  let qThaw = 0;
  const hWarm = createScenarioHarness({ width: 1000, height: 1000, weather: 'thaw', withAccumulator: true });
  try {
    for (let i = 0; i < 30; i++) {
      hWarm.store.add([hWarm.store.createStain({ t: STAIN.POOL, x: 200 + (i % 5) * 140, y: 200 + ((i / 5) | 0) * 120, s: 120, a: 0.85, c: '#e8ecf2e0', m: 2, lv: 3 })], { broadcast: false });
    }
    hWarm.advanceTime(600, { drain: false });
    qThaw = hWarm.accum.stats().thawQueued;
  } finally { hWarm.dispose(); }
  const hRain = createScenarioHarness({ width: 1000, height: 1000, weather: 'rain', withAccumulator: true });
  try {
    for (let i = 0; i < 30; i++) {
      hRain.store.add([hRain.store.createStain({ t: STAIN.POOL, x: 200 + (i % 5) * 140, y: 200 + ((i / 5) | 0) * 120, s: 120, a: 0.85, c: '#e8ecf2e0', m: 2, lv: 3 })], { broadcast: false });
    }
    hRain.advanceTime(600, { drain: false });
    const qR = hRain.accum.stats().thawQueued;
    assert(qThaw > 0 && qR >= qThaw * 3, `expected rain thaw queue (${qR}) >= 3x warm thaw (${qThaw})`);
    hRain.advanceTime(24 * 3600);
    assert(hRain.store.snowCount(true) < 30, 'expected rain thaw sweep to melt/reduce snow');
  } finally { hRain.dispose(); }
});

addTest('T1-F7-05', 1, 'F7', ['BASE'], 'Warm light melt & clearing SnowZone region', () => {
  const h = createScenarioHarness({ width: 1000, height: 1000, weather: 'snow', withAccumulator: true });
  try {
    const sWarm = h.store.createStain({ t: STAIN.POOL, x: 200, y: 200, s: 100, a: 0.9, c: '#e8ecf2e0', m: 2, lv: 2 });
    const sClear = h.store.createStain({ t: STAIN.POOL, x: 750, y: 750, s: 100, a: 0.9, c: '#e8ecf2e0', m: 2, lv: 2 });
    const fpClear = h.store.createStain({ t: STAIN.FOOTPRINT, x: 750, y: 750, s: 45, a: 0.8, c: '#9aa4b4d0', m: 2 });
    h.store.add([sWarm, sClear, fpClear], { broadcast: false });
    Hooks.callAll('createAmbientLight', { x: 200, y: 200, elevation: 0, hidden: false, config: { color: '#ff8833', bright: 15, animation: { type: 'torch' } } });
    const warmAfter = h.store.stains.find(s => s.i === sWarm.i);
    assert(!warmAfter || (warmAfter.lv < 2 && warmAfter.a < 0.9), `warm torch AmbientLight should melt/reduce overlapping snow, got ${JSON.stringify(warmAfter)}`);
    h.scene.regions.push({
      id: 'reg-clear',
      behaviors: [{ disabled: false, type: SNOW_BEHAVIOR_TYPE, system: { mode: 'clearing' } }],
      polygonTree: { testPoint: (p) => p.x >= 600 && p.x <= 900 && p.y >= 600 && p.y <= 900 }
    });
    h.accum._onRegionsChanged();
    h.advanceTime(600);
    assert(!h.store.stains.some(s => s.i === sClear.i) && h.store.stains.some(s => s.i === fpClear.i),
      'clearing SnowZone should sweep snow cover while leaving footprints');
  } finally { h.dispose(); }
});

// F8: Boundless Integration
addTest('T1-F8-01', 1, 'F8', ['BASE'], 'boundlessSurfaceAt resolves virtual roofs & tiles', () => {
  const h = createScenarioHarness();
  try {
    globalThis.Boundless = {
      active: true,
      levelLayers: new Map([['L0', { level: { id: 'L0' }, simSectorPx: 500, simGrid: 10, spec: {} }]]),
      activeOverlays: new Map([['L0::ov1', { roofMesh: { elevation: 20, x: 400, y: 400, width: 200, height: 200, anchor: { x: 0.5, y: 0.5 } } }]]),
      activeVirtualTiles: new Map([['L0::vt1', { mesh: { elevation: 10, x: 400, y: 400, width: 200, height: 200, anchor: { x: 0.5, y: 0.5 } } }]])
    };
    assert(bnd.boundlessSurfaceAt(400, 400, 25, 'L0')?.e === 20, 'expected roof at e=20 when upTo=25');
    assert(bnd.boundlessSurfaceAt(400, 400, 15, 'L0')?.e === 10, 'expected virtual tile at e=10 when upTo=15');
  } finally { h.dispose(); }
});

addTest('T1-F8-02', 1, 'F8', ['BASE'], 'isBoundlessPointUnderCover shelters interiors', () => {
  const h = createScenarioHarness();
  try {
    globalThis.Boundless = {
      active: true,
      levelLayers: new Map([['L0', { level: { id: 'L0' }, simSectorPx: 500, simGrid: 10, spec: {} }]]),
      activeOverlays: new Map([['L0::ov1', { roofMesh: { elevation: 20, x: 500, y: 500, width: 200, height: 200, anchor: { x: 0.5, y: 0.5 } } }]])
    };
    assert(bnd.isBoundlessPointUnderCover(500, 500, 0, 'L0') === true, 'point at e=0 under roof e=20 must be sheltered');
    assert(bnd.isBoundlessPointUnderCover(500, 500, 25, 'L0') === false, 'point at e=25 above roof e=20 must not be sheltered');
  } finally { h.dispose(); }
});

addTest('T1-F8-03', 1, 'F8', ['BASE'], 'queryBoundlessWallsNear finds nearest closed virtual wall/door', () => {
  const h = createScenarioHarness();
  try {
    globalThis.Boundless = {
      active: true,
      doorStates: new Map([['L0::1_1_0', 1]]),
      levelLayers: new Map([['L0', {
        simSectorPx: 500, simGrid: 10, level: { id: 'L0' },
        spec: { sectors: { '1_1': { w: [[600, 500, 600, 700, 1, 1]], d: [[530, 500, 530, 700, 1, 0]] } } }
      }]])
    };
    const hit = bnd.queryBoundlessWallsNear(550, 600, 100, 'L0');
    assert(hit && Math.abs(hit.dist - 50) < 0.01, `expected open door skipped and closed wall at dist 50, got ${JSON.stringify(hit)}`);
  } finally { h.dispose(); }
});

addTest('T1-F8-04', 1, 'F8', ['BASE'], 'getBoundlessSnowBubble constrains mega-map snowfall', () => {
  const h = createScenarioHarness();
  try {
    globalThis.Boundless = {
      active: true,
      levelLayers: new Map([['L0', { level: { id: 'L0' }, simSectorPx: 500, simGrid: 120, spec: {} }]])
    };
    canvas.stage.pivot = { x: 12000, y: 12000 };
    const bubble = bnd.getBoundlessSnowBubble({ x0: 0, y0: 0, w: 60000, h: 60000 }, 100);
    assert(bubble.isBubble === true && bubble.w <= 4400 && bubble.h <= 4400, `invalid bubble: ${JSON.stringify(bubble)}`);
    assert(bubble.x0 <= 12000 && bubble.x0 + bubble.w >= 12000, 'bubble should cover viewport pivot');
  } finally { h.dispose(); }
});

addTest('T1-F8-05', 1, 'F8', ['BASE'], 'queryBoundlessWarmLights & resolveBoundlessDoorWallDoc', () => {
  const h = createScenarioHarness();
  try {
    globalThis.Boundless = {
      active: true,
      dynamicLights: new Map([
        ['warm', { active: true, x: 1500, y: 1000, data: { x: 1500, y: 1000, bright: 150, color: '#ff7722', animation: { type: 'torch' } } }],
        ['cold', { active: true, x: 1550, y: 1000, data: { x: 1550, y: 1000, bright: 150, color: '#4488ff', animation: { type: 'pulse' } } }]
      ]),
      levelLayers: new Map([['L0', {
        simSectorPx: 500, simGrid: 10, level: { id: 'L0' },
        spec: { sectors: { '0_0': { d: [[100, 100, 200, 100, 1, 0, 1, 'swing']] } } }
      }]])
    };
    const lights = bnd.queryBoundlessWarmLights('L0');
    assert(lights.length === 1 && lights[0].x === 1500, `expected 1 warm light, got ${JSON.stringify(lights)}`);
    const doorDoc = bnd.resolveBoundlessDoorWallDoc('L0::0_0_0');
    assert(doorDoc && doorDoc.door === 1 && doorDoc.c.length === 4, `invalid doorDoc: ${JSON.stringify(doorDoc)}`);
  } finally { h.dispose(); }
});

// F9: Blood-on-Snow (Chronology, Wicking, Splatters, Bloody Soles)
addTest('T1-F9-01', 1, 'F9', ['M3'], 'Blood on existing snow wicks without pink-wash mutation of snow st.c', () => {
  const h = createScenarioHarness();
  try {
    const l1 = h.store.createStain({ t: STAIN.POOL, x: 400, y: 400, s: 180, a: 0.94, c: '#e8ecf2e0', m: 2, lv: 1 });
    h.store.add([l1], { broadcast: false });
    const tMap = new Map();
    const res = sb.absorbBloodIntoSnow(h.store, 400, 400, 60, 0, '#a51414d8', tMap);
    if (tMap.size) sb.trampleSnowStains(h.store, tMap);
    const l1After = h.store.stains.find(s => s.i === l1.i);
    assert(res && res.sizeK > 1.0 && res.color.toLowerCase() === '#a51414d8', `expected saturated blood wicking, got ${JSON.stringify(res)}`);
    assert(l1After && l1After.c === '#e8ecf2e0', `snow stain base color must NOT be pink-washed (got ${l1After?.c})`);
  } finally { h.dispose(); }
});

addTest('T1-F9-02', 1, 'F9', ['BASE'], 'New snow over old blood (snow.i > blood.i) buries covered pixels in renderer', () => {
  const h = createScenarioHarness({ withRenderer: true, renderScale: '1' });
  try {
    const blood = h.store.createStain({ t: STAIN.POOL, x: 400, y: 400, s: 140, a: 0.95, c: '#a51414ff' });
    h.store.add([blood], { broadcast: false });
    const snow = h.store.createStain({ t: STAIN.POOL, x: 400, y: 400, s: 200, a: 0.96, c: '#e8ecf2e0', m: 2, lv: 4 });
    h.store.add([snow], { broadcast: false });
    assert(snow.i > blood.i, 'expected snow.i > blood.i');
    h.renderer.flush();
    const ch = h.renderer.chunks.get('0|0,0');
    const img = ch.canvas.getContext('2d').getImageData(395, 395, 10, 10).data;
    let avgR = 0, avgB = 0, n = 0;
    for (let i = 0; i < img.length; i += 4) {
      if (img[i + 3] > 200) { avgR += img[i]; avgB += img[i + 2]; n++; }
    }
    assert(n > 0 && (avgB / n) >= (avgR / n) - 5, `buried blood should NOT bleed red through newer L4 snow (avgR=${avgR / n}, avgB=${avgB / n})`);
  } finally { h.dispose(); }
});

addTest('T1-F9-03', 1, 'F9', ['BASE'], 'Bloody soles transfer blood onto snow footprints & wipe off', () => {
  const h = createScenarioHarness({ withEvents: true });
  try {
    h.store.add([h.store.createStain({ t: STAIN.POOL, x: 150, y: 300, s: 120, a: 0.95, c: '#9e0c14ff' })], { broadcast: false });
    for (let x = 280; x <= 780; x += 100) {
      h.store.add([h.store.createStain({ t: STAIN.DROPLETS, x, y: 300, s: 140, a: 0.92, c: '#e8ecf2e0', m: 2, lv: 1 })], { broadcast: false });
    }
    const tok = makeToken('bs1', 50, 300, { fpStyle: 'boot' });
    Hooks.callAll('preUpdateToken', tok.document, { x: 120, y: 250 }, {});
    tok.document.x = 120;
    Hooks.callAll('preUpdateToken', tok.document, { x: 800, y: 250 }, {});
    const snowPrints = h.store.stains.filter(s => s.m === 2 && s.t === STAIN.FOOTPRINT);
    const bloodyPrints = snowPrints.filter(s => { const c = parseColor(s.c); return c && c.r > c.b + 20; });
    assert(bloodyPrints.length >= 2, `expected bloody prints on snow, got ${bloodyPrints.length}`);
    assert(snowPrints.length > bloodyPrints.length, 'expected bloody soles to eventually wipe clean back to snow prints');
  } finally { h.dispose(); }
});

addTest('T1-F9-04', 1, 'F9', ['BASE'], 'Bleeding token wading through snow leaves bloody carved tracks', () => {
  const h = createScenarioHarness({ withEvents: true });
  try {
    const actor = makeActor('ba9', { hp: 5, max: 50 });
    const tok = makeToken('bt9', 260, 400, { actor });
    h.store.add([h.store.createStain({ t: STAIN.POOL, x: 400, y: 400, s: 260, a: 0.94, c: '#e8ecf2e0', m: 2, lv: 4 })], { broadcast: false });
    Hooks.callAll('preUpdateToken', tok.document, { x: 460, y: 350 }, {});
    const snowCarves = h.store.stains.filter(s => s.m === 2 && (s.t === STAIN.SMEAR || s.t === STAIN.FOOTPRINT));
    const bloodStains = h.store.stains.filter(s => (Number(s.m) || 0) === 0);
    assert(snowCarves.length >= 2 && bloodStains.length >= 1, `expected carved snow + blood trail, got carves=${snowCarves.length}, blood=${bloodStains.length}`);
  } finally { h.dispose(); }
});

addTest('T1-F9-05', 1, 'F9', ['BASE'], 'Water wash clears token blood & soles (washToken)', async () => {
  const h = createScenarioHarness({ withEvents: true });
  try {
    const actor = makeActor('wa1', { hp: 30, max: 50 });
    const tok = makeToken('wt1', 150, 300, { actor });
    await setTokenBlood(tok, 0.75);
    h.store.add([
      h.store.createStain({ t: STAIN.POOL, x: 150, y: 300, s: 120, a: 0.95, c: '#9e0c14ff' }),
      h.store.createStain({ t: STAIN.DROPLETS, x: 520, y: 300, s: 160, a: 0.92, c: '#e8ecf2e0', m: 2, lv: 1 }),
      h.store.createStain({ t: STAIN.DROPLETS, x: 640, y: 300, s: 160, a: 0.92, c: '#e8ecf2e0', m: 2, lv: 1 })
    ], { broadcast: false });
    h.events._trail.footprints(tok.document, { x: 160, y: 250 });
    assert((h.events._trail._soles.get(tok.id)?.steps ?? 0) > 0, 'expected bloody soles picked up');
    h.events.clearSoles(tok.id);
    await clearTokenBlood(tok);
    assert(getTokenBlood(tok) === 0 && !h.events._trail._soles.has(tok.id), 'washToken should reset blood coat & soles');
    const before = h.store.count;
    h.events._trail.footprints({ ...tok.document, x: 420 }, { x: 650, y: 250 });
    const newPrints = h.store.stains.slice(before).filter(s => s.t === STAIN.FOOTPRINT);
    assert(newPrints.length >= 2 && newPrints.every(p => { const c = parseColor(p.c); return c && c.b >= c.r; }),
      'post-wash snow prints must be clean snow');
  } finally { h.dispose(); }
});

// F10: snow-immersion Absence & R5 UI/L10n Hygiene
addTest('T1-F10-01', 1, 'F10', ['BASE'], 'Zero snow-immersion footprint in codebase & runtime', () => {
  const scanDirs = ['scripts', 'plus', 'templates', 'styles', 'lang'];
  const exts = new Set(['.mts', '.ts', '.mjs', '.js', '.json', '.css', '.hbs']);
  const hits = [];
  const walk = (dir) => {
    if (!existsSync(dir)) return;
    for (const ent of readdirSync(dir)) {
      if (ent === '_e2e_snow.mjs' || ent === 'dist' || ent === 'node_modules') continue;
      const p = path.join(dir, ent);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else if (exts.has(path.extname(ent))) {
        const txt = readFileSync(p, 'utf8');
        if (txt.includes('snow-immersion')) hits.push(path.relative(rootDir, p));
      }
    }
  };
  for (const d of scanDirs) walk(path.join(rootDir, d));
  assert(hits.length === 0, `snow-immersion found in files: ${hits.join(', ')}`);
  assert(!CONFIG.statusEffects.some(e => String(e?.id ?? e).includes('snow-immersion')), 'snow-immersion in CONFIG.statusEffects');
});

function flattenLocaleLeaves(obj, prefix = '', out = new Map()) {
  for (const [k, v] of Object.entries(obj)) {
    const p = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) flattenLocaleLeaves(v, p, out);
    else out.set(p, String(v));
  }
  return out;
}

addTest('T1-F10-02', 1, 'F10', ['M1'], 'lang/en.json & lang/ru.json key parity', () => {
  const enLeaves = flattenLocaleLeaves(enJson);
  const ruLeaves = flattenLocaleLeaves(ruJson);
  const missEn = [...ruLeaves.keys()].filter(k => !enLeaves.has(k));
  const missRu = [...enLeaves.keys()].filter(k => !ruLeaves.has(k));
  assert(missEn.length === 0 && missRu.length === 0, `locale key mismatch missEn=${JSON.stringify(missEn)}, missRu=${JSON.stringify(missRu)}`);
});

function scanHudForR5(hudEl) {
  const issues = [];
  const walk = (n) => {
    const label = n.getAttribute?.('aria-label') ?? '';
    const tip = n.dataset?.tooltip ?? '';
    const txt = (n.tagName === 'BUTTON' || n.classList?.contains?.('ss-blood-hud__snow-btn')) ? (n.textContent ?? '') : '';
    for (const [kind, val] of [['aria-label', label], ['tooltip', tip], ['text', txt]]) {
      if (!val) continue;
      if (/[—–:]/.test(val)) issues.push(`${kind}="${val}" (punctuation)`);
      if (/\b\d+\s*\/\s*\d+\b|\(\d+\)|\[\d+\]/.test(val)) issues.push(`${kind}="${val}" (counter)`);
    }
    for (const ch of n.children ?? []) walk(ch);
  };
  walk(hudEl);
  return issues;
}

addTest('T1-F10-03', 1, 'F10', ['M1'], 'R5 punctuation & counter ban across all en.json & ru.json UI strings', () => {
  const violations = [];
  for (const [langName, doc] of [['en', enJson], ['ru', ruJson]]) {
    for (const [k, v] of flattenLocaleLeaves(doc)) {
      if (/[—–:]/.test(v)) violations.push(`${langName}:${k}="${v}"`);
      if (/\(\d+\)|\[\d+\]/.test(v)) violations.push(`${langName}:${k}="${v}" (counter)`);
      if (k.startsWith('showstopper.blood.') && /\b\d+\s*\/\s*\d+\b|\(\{\w+\}\)|\[\{\w+\}\]/.test(v)) {
        violations.push(`${langName}:${k}="${v}" (counter)`);
      }
    }
  }
  assert(violations.length === 0, `R5 punctuation/counter violations: ${violations.slice(0, 10).join('; ')}`);
});

addTest('T1-F10-04', 1, 'F10', ['M3'], 'Brush HUD snow controls & localized depth badges (0..7) in EN & RU', () => {
  const tipsByLocale = {};
  for (const loc of ['en', 'ru']) {
    const h = createScenarioHarness({ locale: loc });
    try {
      let params = { color: '#e8ecf2e0', size: 120, density: 2, alpha: 0.85, type: 'splat', material: 2, elev: 0, eraseMatOnly: false, noWash: false, snowDepth: 0, snowSkirt: true };
      const hud = createBrushHUD({
        getParams: () => params,
        setParams: (p) => { params = { ...params, ...p }; hud.refresh(); },
        getMode: () => 'paint',
        setMode: () => {},
        getCount: () => 0,
        onClear: () => {},
        onClearMaterial: () => {},
        onClose: () => {}
      });
      const snowBtn = hud.element.querySelector('[data-substance="2"]');
      const depthBtns = hud.element.querySelectorAll('.ss-blood-hud__snow-btn');
      assert(snowBtn && snowBtn.style.display !== 'none', `${loc}: snow mode button hidden when Plus active`);
      assert(depthBtns.length === 8, `${loc}: expected 8 snow depth buttons (0..7), got ${depthBtns.length}`);
      const r5Issues = scanHudForR5(hud.element);
      assert(r5Issues.length === 0, `${loc} HUD R5 violations: ${r5Issues.slice(0, 8).join('; ')}`);
      tipsByLocale[loc] = depthBtns.map(b => b.dataset.tooltip ?? '');
      hud.destroy();
    } finally { h.dispose(); }
  }
  assert(tipsByLocale.en[0] && tipsByLocale.ru[0] && tipsByLocale.en[0] !== tipsByLocale.ru[0],
    `expected distinct EN vs RU snowDepthTip.auto tooltips (${tipsByLocale.en[0]} vs ${tipsByLocale.ru[0]})`);
  const brushSrc = readFileSync(path.join(rootDir, 'scripts/blood/brush.mts'), 'utf8');
  assert(!/ft \(L\$\{|ft · L\$\{/.test(brushSrc), 'brush.mts still hardcodes English depth badge strings instead of localized i18n keys');
});

addTest('T1-F10-05', 1, 'F10', ['BASE'], 'Public API & bloodSdk contract integrity', () => {
  const api = globalThis.showstopper?.blood;
  const sdk = globalThis.showstopper?.bloodSdk;
  assert(api && api.version === 2 && api.MATERIALS?.snow === 2, 'invalid showstopper.blood API');
  assert(api.snow?.available === true, 'expected showstopper.blood.snow.available === true');
  for (const m of ['clear', 'meltAt', 'blastAt', 'freezeAt', 'buryTracksAt', 'sweepDoor']) {
    assert(typeof api.snow[m] === 'function', `missing blood.snow.${m}`);
  }
  assert(sdk && typeof sdk.setSnowAdapter === 'function' && sdk.MAX_SNOW_LEVEL === 7, 'invalid bloodSdk contract');
});

/* ==================== TIER 2: BOUNDARY & CORNER CASES (50) ==================== */

// F1 Boundary
addTest('T2-F1-01', 2, 'F1', ['M1', 'M2'], 'Additive Foundry light headroom simulation (no #FFFFFF flat clip)', () => {
  const h = createScenarioHarness({ withRenderer: true, renderScale: '1' });
  try {
    installRealWebpImageStub();
    BloodAtlas.preloadSnowAlbedo();
    const st = h.store.createStain({ t: STAIN.POOL, x: 400, y: 400, s: 200, a: 0.95, c: '#e8ecf2e0', m: 2, lv: 6 });
    h.store.add([st], { broadcast: false });
    h.renderer.flush();
    const ch = h.renderer.chunks.get('0|0,0');
    const img = ch.canvas.getContext('2d').getImageData(320, 320, 160, 160).data;
    const litPeaks = [];
    for (let i = 0; i < img.length; i += 4) {
      if (img[i + 3] < 220) continue;
      const lr = Math.min(255, Math.round(img[i] * 1.12));
      const lg = Math.min(255, Math.round(img[i + 1] * 1.12));
      const lb = Math.min(255, Math.round(img[i + 2] * 1.12));
      litPeaks.push(Math.max(lr, lg, lb));
    }
    assert(litPeaks.length > 500, 'expected sunlit plateau pixels');
    const saturated255 = litPeaks.filter(v => v >= 255).length / litPeaks.length;
    assert(saturated255 < 0.05, `too many pixels clipped a channel to 255 under bright Foundry light (${(saturated255 * 100).toFixed(1)}%)`);
  } finally { h.dispose(); }
});

addTest('T2-F1-02', 2, 'F1', ['M1'], 'No forced 512x512 brightness blow-up in BloodAtlas', () => {
  installRealWebpImageStub();
  BloodAtlas.reset();
  BloodAtlas.preloadSnowAlbedo();
  const px = BloodAtlas.snowAlbedoPixels();
  let over244 = 0;
  for (let i = 0; i < px.length; i++) if (px[i] > 244) over244++;
  assert(over244 === 0, `snowAlbedoPixels pushed ${over244} channels into 245..255 blowout band`);
  const full = typeof BloodAtlas.snowAlbedoData === 'function' ? BloodAtlas.snowAlbedoData() : null;
  assert(full && full.size === 1024, 'expected native 1024x1024 snowAlbedoData()');
});

addTest('T2-F1-04', 2, 'F1', ['M1'], 'Extreme pixel bounds in snow-albedo.webp (all 1M pixels)', () => {
  const m = getWebpMetrics();
  assert(m.minLum >= 135, `unexpected dark holes in snow-albedo.webp: minLum=${m.minLum}`);
  assert(Math.max(...m.maxRgb) <= 238, `white-clipping pixels present: maxRgb=${m.maxRgb}`);
  assert(m.nanCount === 0, 'NaN values detected in WebP');
});

addTest('T2-F1-05', 2, 'F1', ['M2'], 'scale = 1.0 eliminates 0.5x bilinear upscaling blur', () => {
  const h = createScenarioHarness({ withRenderer: true, renderScale: '1' });
  try {
    installRealWebpImageStub();
    BloodAtlas.preloadSnowAlbedo();
    const st = h.store.createStain({ t: STAIN.POOL, x: 400, y: 400, s: 200, a: 0.95, c: '#e8ecf2e0', m: 2, lv: 4 });
    h.store.add([st], { broadcast: false });
    h.renderer.flush();
    const ch = h.renderer.chunks.get('0|0,0');
    const img = ch.canvas.getContext('2d').getImageData(340, 340, 120, 120).data;
    // Detect 2x2 identical block-upscaling: at true 1:1 scale, adjacent even/odd pixel deltas are non-zero
    let samePair = 0, totalPair = 0;
    for (let y = 0; y < 120; y += 2) {
      for (let x = 0; x < 120; x += 2) {
        const p0 = (y * 120 + x) << 2;
        const p1 = (y * 120 + x + 1) << 2;
        if (img[p0 + 3] < 220) continue;
        totalPair++;
        if (img[p0] === img[p1] && img[p0 + 1] === img[p1 + 1] && img[p0 + 2] === img[p1 + 2]) samePair++;
      }
    }
    const blockRatio = totalPair > 0 ? samePair / totalPair : 1;
    assert(blockRatio < 0.70, `heightfield shows 0.5x->1.0x upscaled blockiness at scale=1.0 (samePair=${(blockRatio * 100).toFixed(1)}%)`);
  } finally { h.dispose(); }
});

// F2 Boundary
addTest('T2-F2-01', 2, 'F2', ['BASE'], 'Out-of-range & invalid snow levels in snowLevelToFeet', () => {
  for (const bad of [0, -1, -999, NaN, undefined, null, 'bad']) {
    assert(sb.snowLevelToFeet(bad) === 0, `expected 0 for ${String(bad)}, got ${sb.snowLevelToFeet(bad)}`);
  }
  assert(sb.snowLevelToFeet(8) === 5 && sb.snowLevelToFeet(99) === 5, 'expected >=7 clamped to 5 ft');
});

addTest('T2-F2-02', 2, 'F2', ['M2'], 'L1 hoarfrost strictly rejects STAIN.SMEAR', () => {
  const h = createScenarioHarness({ withRenderer: true, renderScale: '1' });
  try {
    const l1 = h.store.createStain({ t: STAIN.POOL, x: 400, y: 400, s: 180, a: 0.9, c: '#e8ecf2e0', m: 2, lv: 1 });
    const smear = h.store.createStain({ t: STAIN.SMEAR, x: 400, y: 400, s: 90, a: 0.9, c: '#332211ff', m: 2 });
    h.store.add([l1, smear], { broadcast: false });
    let smearPassOnL1 = false;
    const origCarve = h.renderer._drawSnowCarvePass.bind(h.renderer);
    h.renderer._drawSnowCarvePass = (ctx, st, pass) => {
      if (st.i === smear.i) smearPassOnL1 = true;
      return origCarve(ctx, st, pass);
    };
    h.renderer.flush();
    assert(!smearPassOnL1, 'L1 hoarfrost must reject STAIN.SMEAR (footprints only)');
  } finally { h.dispose(); }
});

addTest('T2-F2-03', 2, 'F2', ['M2'], 'scale = 1.0 chunk boundary & L7 SE shadow reach (padSE)', () => {
  const h = createScenarioHarness({ withRenderer: true, renderScale: '1' });
  try {
    installRealWebpImageStub();
    BloodAtlas.preloadSnowAlbedo();
    // L7 NW drift at (980, 980) casts SE shadow across (1024, 1024) into chunk (1,1);
    // L7 SE drift at (1130, 1130) sits inside padSE (41 hf-texels = 82 px) so its -Y/-X cliff extrusion & rWide reach (1024, 1024)
    const drift = h.store.createStain({ t: STAIN.POOL, x: 980, y: 980, s: 180, a: 0.96, c: '#e8ecf2e0', m: 2, lv: 7 });
    const driftSE = h.store.createStain({ t: STAIN.POOL, x: 1130, y: 1130, s: 180, a: 0.96, c: '#e8ecf2e0', m: 2, lv: 7 });
    h.store.add([drift, driftSE], { broadcast: false });
    let guard = 0;
    while (h.renderer._dirty.size && guard++ < 16) h.renderer.flush();
    const ch00 = h.renderer.chunks.get('0|0,0');
    const ch10 = h.renderer.chunks.get('0|1,0');
    const ch01 = h.renderer.chunks.get('0|0,1');
    const ch11 = h.renderer.chunks.get('0|1,1');
    assert(ch00 && ch10 && ch01 && ch11, 'expected all 4 adjacent chunks around (1024, 1024)');
    const uCv = new FakeCanvas(1024, 1024);
    const uCtx = uCv.getContext('2d');
    uCtx.setTransform(1, 0, 0, 1, -512, -512);
    h.renderer._renderSnowHeightfield(uCtx, [drift, driftSE], null, { x0: 512, y0: 512, x1: 1536, y1: 1536 }, null, null, 0, 0, null);
    const edges = [
      ['0|0,0 x=1023 y=860..1023', ch00, 1023, 860, 1, 164, 1023 - 512, 860 - 512],
      ['0|1,0 x=1024 y=860..1023', ch10, 0, 860, 1, 164, 1024 - 512, 860 - 512],
      ['0|0,1 x=1023 y=1024..1183', ch01, 1023, 0, 1, 160, 1023 - 512, 1024 - 512],
      ['0|1,1 x=1024 y=1024..1183', ch11, 0, 0, 1, 160, 1024 - 512, 1024 - 512],
      ['0|0,0 y=1023 x=860..1023', ch00, 860, 1023, 164, 1, 860 - 512, 1023 - 512],
      ['0|0,1 y=1024 x=860..1023', ch01, 860, 0, 164, 1, 860 - 512, 1024 - 512],
      ['0|1,0 y=1023 x=1024..1183', ch10, 0, 1023, 160, 1, 1024 - 512, 1023 - 512],
      ['0|1,1 y=1024 x=1024..1183', ch11, 0, 0, 160, 1, 1024 - 512, 1024 - 512]
    ];
    let maxDiff = 0;
    let worstEdge = '';
    for (const [label, ch, cx, cy, w, hh, ux, uy] of edges) {
      const a = ch.canvas.getContext('2d').getImageData(cx, cy, w, hh).data;
      const b = uCtx.getImageData(ux, uy, w, hh).data;
      for (let i = 0; i < a.length; i++) {
        const d = Math.abs(a[i] - b[i]);
        if (d > maxDiff) { maxDiff = d; worstEdge = label; }
      }
    }
    assert(maxDiff === 0, `L7 chunk seam mismatch (${worstEdge}) vs unified render: maxDiff=${maxDiff}`);
    const c11Img = ch11.canvas.getContext('2d').getImageData(0, 0, 200, 200).data;
    let shadowPx = 0;
    for (let i = 0; i < c11Img.length; i += 4) {
      if (c11Img[i + 3] > 20 && c11Img[i + 2] - c11Img[i] > 20) shadowPx++;
    }
    assert(shadowPx > 100, `expected SE cast shadow pixels across (1024, 1024) in 0|1,1, got ${shadowPx}`);
  } finally { h.dispose(); }
});

addTest('T2-F2-04', 2, 'F2', ['M2'], 'L2-only chunk hfCache warmup & tinted-chunk hfCache preservation', () => {
  const h = createScenarioHarness({ withRenderer: true, renderScale: '1' });
  try {
    const sL2a = h.store.createStain({ t: STAIN.POOL, x: 300, y: 300, s: 140, a: 0.92, c: '#e8ecf2e0', m: 2, lv: 2 });
    const sL2b = h.store.createStain({ t: STAIN.POOL, x: 450, y: 300, s: 140, a: 0.92, c: '#5c8c3ce0', m: 2, lv: 2 });
    h.store.add([sL2a, sL2b], { broadcast: false });
    h.renderer.flush();
    const ch = h.renderer.chunks.get('0|0,0');
    assert(ch && ch.hfCache && !ch.hfCacheBlocked,
      `expected L2+tinted chunk to keep hfCache enabled (hfCache=${Boolean(ch?.hfCache)}, blocked=${ch?.hfCacheBlocked})`);
  } finally { h.dispose(); }
});

addTest('T2-F2-05', 2, 'F2', ['BASE'], 'Negative/out-of-range lv sanitization & elevated surface e=20 separation', () => {
  const h = createScenarioHarness({ withRenderer: true, renderScale: '1' });
  try {
    const hi = h.store.createStain({ t: STAIN.POOL, x: 200, y: 200, s: 100, m: 2, lv: 99, e: 20 });
    const lo = h.store.createStain({ t: STAIN.POOL, x: 200, y: 200, s: 100, m: 2, lv: -3, e: 0 });
    assert(hi.lv === undefined && lo.lv === undefined, 'out-of-range lv should sanitize to undefined');
    h.store.add([hi, lo], { broadcast: false });
    h.renderer.flush();
    assert(h.renderer._elevContainers.has(20) && h.renderer._elevContainers.has(0), 'expected separate elevation containers 0 and 20');
  } finally { h.dispose(); }
});

// F3 Boundary
addTest('T2-F3-01', 2, 'F3', ['BASE'], 'Hidden token leaves 0 tracks & 0 puffs', () => {
  const h = createScenarioHarness({ withEvents: true });
  try {
    h.store.add([h.store.createStain({ t: STAIN.POOL, x: 400, y: 400, s: 320, a: 0.94, c: '#e8ecf2e0', m: 2, lv: 3 })], { broadcast: false });
    const before = h.store.count;
    const tok = makeToken('hid1', 250, 400, { hidden: true });
    Hooks.callAll('preUpdateToken', tok.document, { x: 500, y: 350 }, {});
    assert(h.store.count === before && P.debugStats().active === 0, 'hidden token must emit 0 tracks and 0 puffs');
  } finally { h.dispose(); }
});

addTest('T2-F3-02', 2, 'F3', ['BASE'], 'Micro-move (< 0.5 px) & zero-delta move skipped', () => {
  const h = createScenarioHarness({ withEvents: true });
  try {
    h.store.add([h.store.createStain({ t: STAIN.POOL, x: 400, y: 400, s: 320, a: 0.94, c: '#e8ecf2e0', m: 2, lv: 2 })], { broadcast: false });
    const before = h.store.count;
    const tok = makeToken('mic1', 400, 400);
    Hooks.callAll('preUpdateToken', tok.document, { x: tok.document.x + 0.3, y: tok.document.y - 0.2 }, {});
    Hooks.callAll('preUpdateToken', tok.document, { x: tok.document.x, y: tok.document.y }, {});
    assert(h.store.count === before, 'micro/zero-delta move should not emit stains');
  } finally { h.dispose(); }
});

addTest('T2-F3-03', 2, 'F3', ['BASE'], 'Cross-elevation mismatch ignores floor snow', () => {
  const h = createScenarioHarness({ withEvents: true });
  try {
    const floorSnow = h.store.createStain({ t: STAIN.POOL, x: 400, y: 400, s: 260, a: 0.94, c: '#e8ecf2e0', m: 2, lv: 4, e: 0 });
    h.store.add([floorSnow], { broadcast: false });
    canvas.tiles.placeables = [{ document: { id: 'bridge', elevation: 15 }, bounds: { contains: () => true } }];
    const before = h.store.count;
    const tok = makeToken('br1', 300, 400, { elev: 15 });
    Hooks.callAll('preUpdateToken', tok.document, { x: 480, y: 350 }, {});
    assert(h.store.count === before && h.store.stains.find(s => s.i === floorSnow.i)?.lv === 4,
      'token walking on elevated e=15 bridge must not trample e=0 floor snow');
  } finally { h.dispose(); }
});

addTest('T2-F3-04', 2, 'F3', ['BASE'], 'footprintStyle none & slither on L1/L2', () => {
  const h = createScenarioHarness({ withEvents: true });
  try {
    h.store.add([h.store.createStain({ t: STAIN.POOL, x: 400, y: 400, s: 400, a: 0.94, c: '#e8ecf2e0', m: 2, lv: 2 })], { broadcast: false });
    const tNone = makeToken('tn', 250, 400, { fpStyle: 'none' });
    const beforeNone = h.store.count;
    Hooks.callAll('preUpdateToken', tNone.document, { x: 450, y: 350 }, {});
    assert(h.store.count === beforeNone, 'fpStyle=none must emit 0 stains');
    const tSlither = makeToken('ts', 250, 400, { fpStyle: 'slither' });
    Hooks.callAll('preUpdateToken', tSlither.document, { x: 450, y: 350 }, {});
    const added = h.store.stains.slice(beforeNone);
    assert(added.some(s => s.t === STAIN.SMEAR) && !added.some(s => s.t === STAIN.FOOTPRINT),
      'slither should emit SMEAR furrow and never FOOTPRINT');
  } finally { h.dispose(); }
});

addTest('T2-F3-05', 2, 'F3', ['BASE'], 'Cross-chunk stride at scale = 1.0', () => {
  const h = createScenarioHarness({ withRenderer: true, withEvents: true, renderScale: '1' });
  try {
    h.store.add([
      h.store.createStain({ t: STAIN.POOL, x: 960, y: 500, s: 180, a: 0.94, c: '#e8ecf2e0', m: 2, lv: 2 }),
      h.store.createStain({ t: STAIN.POOL, x: 1120, y: 500, s: 180, a: 0.94, c: '#e8ecf2e0', m: 2, lv: 2 })
    ], { broadcast: false });
    const tok = makeToken('cc1', 900, 500, { fpStyle: 'boot' });
    Hooks.callAll('preUpdateToken', tok.document, { x: 1140, y: 450 }, {});
    h.renderer.flush();
    assert(h.renderer.chunks.has('0|0,0') && h.renderer.chunks.has('0|1,0'), 'expected both chunks 0,0 and 1,0 built across x=1024');
  } finally { h.dispose(); }
});

// F4 Boundary
addTest('T2-F4-01', 2, 'F4', ['BASE'], 'Zero/negative radius & bare ground spells', () => {
  const h = createScenarioHarness();
  try {
    assert(sb.meltSnowAt(h.store, 100, 100, 0) === 0, 'melt r=0');
    assert(sb.blastSnowAt(h.store, 100, 100, -10) === 0, 'blast r=-10');
    assert(sb.stainSnowColorAt(h.store, 100, 100, 50, '#ff0000ff') === 0, 'stain bare ground');
    assert(sb.freezeSnowAt(h.store, 100, 100, 0) === null, 'freeze r=0');
  } finally { h.dispose(); }
});

addTest('T2-F4-02', 2, 'F4', ['M3'], 'freezeSnowAt on L4 drift vs bare ground', () => {
  const h = createScenarioHarness();
  try {
    const bare = sb.freezeSnowAt(h.store, 200, 200, 80, 0);
    assert(bare && (bare.lv ?? 1) === 1, 'bare ground freeze should be L1 frost');
    h.store.add([h.store.createStain({ t: STAIN.POOL, x: 600, y: 600, s: 180, a: 0.94, c: '#e8ecf2e0', m: 2, lv: 4 })], { broadcast: false });
    const overL4 = sb.freezeSnowAt(h.store, 600, 600, 80, 0);
    assert(overL4 && (overL4.lv ?? 1) >= 4, `freeze over L4 must have lv >= 4, got ${overL4?.lv}`);
  } finally { h.dispose(); }
});

addTest('T2-F4-03', 2, 'F4', ['M3'], 'Single-target lightning batches melt + scorch into 1 socket op', () => {
  const h = createScenarioHarness({ withEvents: true });
  try {
    const actor = makeActor('la1');
    const tok = makeToken('lt1', 400, 400, { actor });
    const core = h.store.createStain({ t: STAIN.POOL, x: 400, y: 400, s: 40, a: 0.9, c: '#e8ecf2e0', m: 2, lv: 3 });
    const rim = h.store.createStain({ t: STAIN.POOL, x: 520, y: 400, s: 100, a: 0.9, c: '#e8ecf2e0', m: 2, lv: 3 });
    h.store.add([core, rim], { broadcast: false });
    emitLog.length = 0;
    h.events._interactSnowOnDamage(tok, 'lightning', 0.8);
    const applyMsgs = emitLog.filter(m => m?.ns === 'blood:apply');
    const otherMsgs = emitLog.filter(m => m?.ns !== 'blood:apply');
    assert(applyMsgs.length === 1, `expected 1 batched blood:apply emit for lightning melt+scorch, got ${applyMsgs.length}`);
    assert(otherMsgs.length <= 1 && otherMsgs.every(m => m?.ns === 'blood:burst'),
      `unexpected non-apply socket emits during lightning: ${JSON.stringify(otherMsgs)}`);
    assert(Array.isArray(applyMsgs[0].remove) && applyMsgs[0].remove.includes(core.i),
      'batched blood:apply must include melted core removal');
    assert(!h.store.stains.some(s => s.i === core.i),
      'melted core stain must actually be removed from store');
    assert(!applyMsgs[0].replace?.some(s => s.i === core.i),
      'melted core stain must not survive as a replace entry');
    const scorchedRim = applyMsgs[0].replace?.find(s => s.i === rim.i);
    const rimCol = parseColor(scorchedRim?.c);
    assert(scorchedRim && rimCol && rimCol.r < 205,
      `batched blood:apply must include scorched rim replacement, got ${JSON.stringify(scorchedRim)}`);
  } finally { h.dispose(); }
});

addTest('T2-F4-04', 2, 'F4', ['BASE'], 'Non-GM API gate warns once & blocks mutation', () => {
  const h = createScenarioHarness({ isGM: false });
  try {
    const api = globalThis.showstopper.blood;
    const r1 = api.snow.meltAt(100, 100, 100);
    const r2 = api.snow.blastAt(100, 100, 100);
    const r3 = api.snow.freezeAt(100, 100, 100);
    const r4 = api.clearSnow();
    assert(r1 === 0 && r2 === 0 && r3 === null && r4 === 0, 'non-GM mutators must no-op');
    assert(warnLog.length <= 1, `warned more than once: ${warnLog.length}`);
  } finally { h.dispose(); }
});

addTest('T2-F4-05', 2, 'F4', ['BASE'], 'Multi-circle AoE no 4x melt compounding', () => {
  const h = createScenarioHarness({ withEvents: true });
  try {
    const rim = h.store.createStain({ t: STAIN.POOL, x: 642, y: 400, s: 120, a: 0.95, c: '#e8ecf2e0', m: 2, lv: 5 });
    h.store.add([rim], { broadcast: false });
    const circles = [
      { x: 400, y: 400, r: 120 }, { x: 430, y: 400, r: 120 },
      { x: 460, y: 400, r: 120 }, { x: 490, y: 400, r: 120 }
    ];
    h.events._applyAoESnowEffect(h.store, circles, 'fire', 0);
    const rimAfter = h.store.stains.find(s => s.i === rim.i);
    assert(rimAfter && rimAfter.lv >= 2, `rim should evaluate once without 4x over-melt, got ${JSON.stringify(rimAfter)}`);
  } finally { h.dispose(); }
});

// F5 Boundary
addTest('T2-F5-01', 2, 'F5', ['BASE'], 'Flying creature falling 30 ft -> 0 skips fall crater', () => {
  const h = createScenarioHarness({ withEvents: true });
  try {
    h.store.add([h.store.createStain({ t: STAIN.POOL, x: 500, y: 500, s: 200, a: 0.94, c: '#e8ecf2e0', m: 2, lv: 4 })], { broadcast: false });
    const tok = makeToken('ff1', 500, 500, { elev: 30, movementAction: 'fly' });
    Hooks.callAll('preUpdateToken', tok.document, { elevation: 0 }, { action: 'fly' });
    // Wingbeat downdraft creates SPLASH/DROPLETS, NOT a proneImprint SMEAR body dent
    const bodyDents = h.store.stains.filter(s => s.m === 2 && s.t === STAIN.SMEAR);
    assert(bodyDents.length === 0, 'flying landing must skip fall-crater proneImprint dent');
  } finally { h.dispose(); }
});

addTest('T2-F5-02', 2, 'F5', ['BASE'], 'Oversized prop tile (>600 px) & roof tile skipped', () => {
  const h = createScenarioHarness({ withEvents: true });
  try {
    h.store.add([h.store.createStain({ t: STAIN.POOL, x: 500, y: 500, s: 240, a: 0.94, c: '#e8ecf2e0', m: 2, lv: 3 })], { broadcast: false });
    const before = h.store.count;
    Hooks.callAll('preUpdateTile', { id: 'big', x: 100, y: 100, width: 800, height: 800, elevation: 0, roof: false }, { x: 250 });
    Hooks.callAll('preUpdateTile', { id: 'roof', x: 300, y: 300, width: 200, height: 200, elevation: 20, roof: true }, { x: 450 });
    assert(h.store.count === before, 'oversized and roof tiles must not plow snow');
  } finally { h.dispose(); }
});

addTest('T2-F5-03', 2, 'F5', ['BASE'], 'Micro tile drag (<20 px) skipped', () => {
  const h = createScenarioHarness({ withEvents: true });
  try {
    h.store.add([h.store.createStain({ t: STAIN.POOL, x: 400, y: 400, s: 220, a: 0.94, c: '#e8ecf2e0', m: 2, lv: 3 })], { broadcast: false });
    const before = h.store.count;
    Hooks.callAll('preUpdateTile', { id: 'tiny', x: 300, y: 300, width: 150, height: 150, elevation: 0, roof: false }, { x: 312 });
    assert(h.store.count === before, 'micro tile drag <20px should skip plowing');
  } finally { h.dispose(); }
});

addTest('T2-F5-04', 2, 'F5', ['BASE'], 'Prone AE when disabled or no snow on scene', () => {
  const h = createScenarioHarness({ withEvents: true });
  try {
    const actor = makeActor('pa2');
    const tok = makeToken('pt2', 400, 400, { actor });
    canvas.tokens.placeables.push(tok);
    Hooks.callAll('createActiveEffect', { parent: actor, disabled: false, statuses: new Set(['prone']) });
    assert(h.store.count === 0, 'prone on bare scene must create 0 stains');
    h.store.add([h.store.createStain({ t: STAIN.POOL, x: 400, y: 400, s: 200, a: 0.94, c: '#e8ecf2e0', m: 2, lv: 3 })], { broadcast: false });
    const c1 = h.store.count;
    Hooks.callAll('createActiveEffect', { parent: actor, disabled: true, statuses: new Set(['prone']) });
    assert(h.store.count === c1, 'disabled prone AE must be ignored');
  } finally { h.dispose(); }
});

addTest('T2-F5-05', 2, 'F5', ['BASE'], 'Death in snow spawns pool + bloodied coat', () => {
  const h = createScenarioHarness({ withEvents: true });
  try {
    const actor = makeActor('da5', { hp: 30, max: 30 });
    const tok = makeToken('dt5', 400, 400, { actor });
    canvas.tokens.placeables.push(tok);
    h.store.add([h.store.createStain({ t: STAIN.POOL, x: 400, y: 400, s: 200, a: 0.94, c: '#e8ecf2e0', m: 2, lv: 3 })], { broadcast: false });
    Hooks.callAll('preUpdateActor', actor);
    actor.system.attributes.hp.value = 0;
    Hooks.callAll('updateActor', actor, { system: { attributes: { hp: { value: 0 } } } });
    assert(getTokenBlood(tok) >= 0.85, `expected death bloodied >= 0.85, got ${getTokenBlood(tok)}`);
  } finally { h.dispose(); }
});

// F6 Boundary
addTest('T2-F6-01', 2, 'F6', ['BASE'], 'Door lock toggle (0 <-> 2) ignored', () => {
  const h = createScenarioHarness();
  try {
    h.store.add([h.store.createStain({ t: STAIN.DROPLETS, x: 350, y: 310, s: 90, a: 0.85, c: '#e8ecf2e0', m: 2, lv: 2 })], { broadcast: false });
    const wall = { id: 'lk1', door: 1, ds: 2, c: [300, 300, 400, 300], animation: { type: 'swing' } };
    const r1 = sb.sweepDoorSnow(h.store, wall, { ds: 2 }, { prevDs: 0 });
    const r2 = sb.sweepDoorSnow(h.store, wall, { ds: 0 }, { prevDs: 2 });
    assert(r1.cleared === 0 && r1.piled === 0 && r2.cleared === 0 && r2.piled === 0, 'lock toggle must not sweep snow');
  } finally { h.dispose(); }
});

addTest('T2-F6-02', 2, 'F6', ['BASE'], 'Non-door wall & degenerate short wall (<4 px)', () => {
  const h = createScenarioHarness();
  try {
    const r1 = sb.sweepDoorSnow(h.store, { id: 'nd', door: 0, ds: 1, c: [300, 300, 400, 300] }, { ds: 1 }, { prevDs: 0 });
    const r2 = sb.sweepDoorSnow(h.store, { id: 'sh', door: 1, ds: 1, c: [300, 300, 301, 301] }, { ds: 1 }, { prevDs: 0 });
    assert(r1.cleared === 0 && r2.cleared === 0, 'non-door and degenerate walls must return 0');
  } finally { h.dispose(); }
});

addTest('T2-F6-03', 2, 'F6', ['BASE'], 'Double swing & double slide geometry', () => {
  const h = createScenarioHarness();
  try {
    h.store.add([
      h.store.createStain({ t: STAIN.DROPLETS, x: 325, y: 325, s: 80, a: 0.85, c: '#e8ecf2e0', m: 2, lv: 3 }),
      h.store.createStain({ t: STAIN.DROPLETS, x: 395, y: 325, s: 80, a: 0.85, c: '#e8ecf2e0', m: 2, lv: 3 })
    ], { broadcast: false });
    const rs = sb.sweepDoorSnow(h.store, { id: 'ds1', door: 1, ds: 1, c: [300, 300, 420, 300], animation: { type: 'swing', double: true } }, { ds: 1 }, { prevDs: 0 });
    h.store.add([h.store.createStain({ t: STAIN.DROPLETS, x: 350, y: 305, s: 120, a: 0.85, c: '#e8ecf2e0', m: 2, lv: 3 })], { broadcast: false });
    const rl = sb.sweepDoorSnow(h.store, { id: 'ds2', door: 1, ds: 1, c: [300, 300, 420, 300], animation: { type: 'slide', double: true } }, { ds: 1 }, { prevDs: 0 });
    assert(rs.piled === 2 && rl.piled === 2, `double door expected 2 piles, got swing=${rs.piled}, slide=${rl.piled}`);
  } finally { h.dispose(); }
});

addTest('T2-F6-04', 2, 'F6', ['BASE'], 'Reversed direction (-1) & flip: true', () => {
  const h = createScenarioHarness();
  try {
    h.store.add([h.store.createStain({ t: STAIN.DROPLETS, x: 350, y: 270, s: 100, a: 0.85, c: '#e8ecf2e0', m: 2, lv: 3 })], { broadcast: false });
    const res = sb.sweepDoorSnow(h.store, { id: 'rf1', door: 1, ds: 1, c: [300, 300, 400, 300], animation: { type: 'swing', direction: -1, flip: true } }, { ds: 1 }, { prevDs: 0 });
    assert(res.cleared >= 1 && res.piled === 1, `expected reversed flipped arc cleared, got ${JSON.stringify(res)}`);
  } finally { h.dispose(); }
});

addTest('T2-F6-05', 2, 'F6', ['BASE'], 'Door sweep on bare ground & footprint preservation', () => {
  const h = createScenarioHarness();
  try {
    const fp = h.store.createStain({ t: STAIN.FOOTPRINT, x: 350, y: 310, s: 45, a: 0.8, c: '#9aa4b4d0', m: 2 });
    h.store.add([fp], { broadcast: false });
    const res = sb.sweepDoorSnow(h.store, { id: 'bg1', door: 1, ds: 1, c: [300, 300, 400, 300], animation: { type: 'swing' } }, { ds: 1 }, { prevDs: 0 });
    assert(res.cleared === 0 && h.store.stains.some(s => s.i === fp.i), 'bare/footprint-only sweep must preserve footprints');
  } finally { h.dispose(); }
});

// F7 Boundary
addTest('T2-F7-01', 2, 'F7', ['BASE'], 'Non-writer GM skips accumulation & thaw', () => {
  const h = createScenarioHarness({ width: 1000, height: 1000, weather: 'snow', withAccumulator: true });
  try {
    game.users = new UsersCollection({ id: 'gmA', active: true, isGM: true }, { id: 'gmB', active: true, isGM: true });
    game.user.id = 'gmB';
    game.user.isGM = true;
    assert(isSnowWriter() === false, 'gmB should not be snow writer when gmA is active');
    h.advanceTime(6 * 3600);
    assert(h.store.count === 0, 'non-writer GM must emit 0 snowfall');
  } finally { h.dispose(); }
});

addTest('T2-F7-02', 2, 'F7', ['BASE'], 'SnowZone priority (none > clearing > trampled)', () => {
  const h = createScenarioHarness({ width: 800, height: 800, weather: 'snow', withAccumulator: true });
  try {
    const inRect = (p) => p.x >= 200 && p.x <= 400 && p.y >= 200 && p.y <= 400;
    h.scene.regions.push(
      { id: 'r1', behaviors: [{ disabled: false, type: SNOW_BEHAVIOR_TYPE, system: { mode: 'trampled' } }], polygonTree: { testPoint: inRect } },
      { id: 'r2', behaviors: [{ disabled: false, type: SNOW_BEHAVIOR_TYPE, system: { mode: 'clearing' } }], polygonTree: { testPoint: inRect } },
      { id: 'r3', behaviors: [{ disabled: false, type: SNOW_BEHAVIOR_TYPE, system: { mode: 'none' } }], polygonTree: { testPoint: inRect } }
    );
    h.accum._onRegionsChanged();
    assert(h.accum._modeAt(300, 300) === 'none', 'expected none priority over clearing/trampled');
    h.advanceTime(8 * 3600);
    const insideNone = h.store.stains.filter(s => s.m === 2 && s.x >= 200 && s.x <= 400 && s.y >= 200 && s.y <= 400);
    assert(insideNone.length === 0, `expected 0 snow inside none zone, got ${insideNone.length}`);
  } finally { h.dispose(); }
});

addTest('T2-F7-03', 2, 'F7', ['BASE'], 'bloodSnowAccumulation = false & paused clock (dt = 0)', () => {
  const h = createScenarioHarness({ width: 800, height: 800, weather: 'blizzard', withAccumulator: true });
  try {
    settingsStore.set('bloodSnowAccumulation', false);
    h.advanceTime(4 * 3600);
    assert(h.store.count === 0, 'disabled snow accumulation should add 0 snow');
    settingsStore.set('bloodSnowAccumulation', true);
    h.advanceTime(0);
    assert(h.store.count === 0, 'dt=0 must add 0 snow');
  } finally { h.dispose(); }
});

addTest('T2-F7-04', 2, 'F7', ['BASE'], 'Cold/blue light ignored by heat melt', () => {
  const h = createScenarioHarness({ width: 800, height: 800, weather: 'snow', withAccumulator: true });
  try {
    h.store.add([h.store.createStain({ t: STAIN.POOL, x: 300, y: 300, s: 120, a: 0.9, c: '#e8ecf2e0', m: 2, lv: 3 })], { broadcast: false });
    assert(bnd.isWarmHeatLight('#4488ff', 'pulse') === false, 'cold light flagged as warm');
    Hooks.callAll('createAmbientLight', { x: 300, y: 300, elevation: 0, hidden: false, config: { color: '#4488ff', bright: 20, animation: { type: 'pulse' } } });
    assert(h.store.count === 1, 'cold blue light must not melt snow');
  } finally { h.dispose(); }
});

addTest('T2-F7-05', 2, 'F7', ['BASE'], 'Multi-day blizzard fast-forward caps cleanly at L7 & _cap()', () => {
  const h = createScenarioHarness({ width: 1000, height: 1000, weather: 'blizzard', withAccumulator: true });
  try {
    h.advanceTime(72 * 3600);
    const cap = h.accum.stats().cap;
    const snow = h.store.stains.filter(s => s.m === 2);
    assert(snow.length > 0 && snow.length <= cap * 2.5, `blizzard snow count ${snow.length} exceeded cap*2.5 (${cap * 2.5})`);
    assert(snow.every(s => (s.lv ?? 1) <= 7), 'snow level exceeded L7');
  } finally { h.dispose(); }
});

// F8 Boundary
addTest('T2-F8-01', 2, 'F8', ['BASE'], 'Graceful no-op when Boundless absent', () => {
  const h = createScenarioHarness();
  try {
    globalThis.Boundless = undefined;
    assert(bnd.isBoundlessActive() === false, 'isBoundlessActive');
    assert(bnd.boundlessSurfaceAt(100, 100) === null, 'boundlessSurfaceAt');
    assert(bnd.isBoundlessPointUnderCover(100, 100) === false, 'isBoundlessPointUnderCover');
    assert(bnd.queryBoundlessWallsNear(100, 100, 80) === null, 'queryBoundlessWallsNear');
    assert(bnd.queryBoundlessWarmLights().length === 0, 'queryBoundlessWarmLights');
    assert(bnd.resolveBoundlessDoorWallDoc('0_0_0') === null, 'resolveBoundlessDoorWallDoc');
    const b = bnd.getBoundlessSnowBubble({ x0: 0, y0: 0, w: 60000, h: 60000 }, 100);
    assert(b.isBubble === false && b.w === 60000, 'bubble passthrough');
  } finally { h.dispose(); }
});

addTest('T2-F8-02', 2, 'F8', ['M3'], 'chunkStreamer fallback when spec.sectors absent', () => {
  const h = createScenarioHarness();
  try {
    const streamedSectors = new Map([['1_1', { w: [[520, 500, 520, 700, 1, 1]], d: [], l: [[540, 600, 0, 15, '#ff8822', 0, 0, 'torch']] }]]);
    globalThis.Boundless = {
      active: true,
      levelLayers: new Map([['L0', {
        simSectorPx: 500, simGrid: 10, level: { id: 'L0' },
        spec: { overlays: [] },
        chunkStreamer: { activeSectors: streamedSectors }
      }]])
    };
    const wHit = bnd.queryBoundlessWallsNear(550, 600, 80, 'L0');
    assert(wHit && Math.abs(wHit.dist - 30) < 0.01, `expected chunkStreamer sector wall fallback when spec.sectors absent, got ${wHit}`);
  } finally { h.dispose(); }
});

addTest('T2-F8-03', 2, 'F8', ['BASE'], 'Macro LOD zoom roof shelter fallback (z <= 4)', () => {
  const h = createScenarioHarness();
  try {
    globalThis.Boundless = {
      active: true,
      activeOverlays: new Map(),
      levelLayers: new Map([['L0', {
        level: { id: 'L0' }, simSectorPx: 500, simGrid: 10,
        spec: { overlays: [{ roof: true, elevation: 20, x: 400, y: 400, w: 300, h: 300 }] }
      }]])
    };
    assert(bnd.isBoundlessPointUnderCover(500, 500, 0, 'L0') === true, 'expected spec.overlays roof fallback when activeOverlays empty');
  } finally { h.dispose(); }
});

addTest('T2-F8-04', 2, 'F8', ['BASE'], 'Snow bubble rejects out-of-range NPCs (>3600 px) & caps 4400x4400', () => {
  const h = createScenarioHarness();
  try {
    globalThis.Boundless = {
      active: true,
      levelLayers: new Map([['L0', { level: { id: 'L0' }, simSectorPx: 500, simGrid: 120, spec: {} }]])
    };
    canvas.stage.pivot = { x: 10000, y: 10000 };
    const pc = makeToken('pc', 10000, 10000, { actor: makeActor('pcA', { hasPlayerOwner: true }) });
    const npcs = Array.from({ length: 30 }, (_, i) => makeToken(`npc${i}`, 25000, 25000, { actor: makeActor(`n${i}`, { hasPlayerOwner: false }) }));
    canvas.tokens.placeables = [pc, ...npcs];
    const bubble = bnd.getBoundlessSnowBubble({ x0: 0, y0: 0, w: 60000, h: 60000 }, 100);
    assert(bubble.w <= 4400 && bubble.h <= 4400 && bubble.x0 + bubble.w < 15000, `bubble pulled to distant NPCs: ${JSON.stringify(bubble)}`);
  } finally { h.dispose(); }
});

addTest('T2-F8-05', 2, 'F8', ['BASE'], 'Multi-level Boundless key filtering (levelId::...)', () => {
  const h = createScenarioHarness();
  try {
    globalThis.Boundless = {
      active: true,
      levelLayers: new Map([
        ['lvlA', { level: { id: 'lvlA' } }],
        ['lvlB', { level: { id: 'lvlB' } }]
      ]),
      activeOverlays: new Map([
        ['lvlA::o1', { roofMesh: { elevation: 20, x: 400, y: 400, width: 200, height: 200, anchor: { x: 0.5, y: 0.5 } } }],
        ['lvlB::o1', { roofMesh: { elevation: 40, x: 400, y: 400, width: 200, height: 200, anchor: { x: 0.5, y: 0.5 } } }]
      ])
    };
    assert(bnd.boundlessSurfaceAt(400, 400, 100, 'lvlA')?.e === 20, 'lvlA query must ignore lvlB::o1');
    assert(bnd.boundlessSurfaceAt(400, 400, 100, 'lvlB')?.e === 40, 'lvlB query must return lvlB::o1');
  } finally { h.dispose(); }
});

// F9 Boundary
addTest('T2-F9-01', 2, 'F9', ['M3'], 'Snow promotion (lv++) over old blood mints fresh chronology ID', () => {
  const h = createScenarioHarness({ width: 400, height: 400, weather: 'snow', withAccumulator: true });
  try {
    const oldSnow = h.store.createStain({ t: STAIN.DROPLETS, x: 150, y: 150, s: 120, a: 0.85, c: '#e8ecf2e0', m: 2, lv: 2 });
    h.store.add([oldSnow], { broadcast: false });
    const blood = h.store.createStain({ t: STAIN.POOL, x: 150, y: 150, s: 110, a: 0.95, c: '#a51414d8' });
    h.store.add([blood], { broadcast: false });
    assert(blood.i > oldSnow.i, 'setup chronology');
    h.advanceTime(12 * 3600);
    const promoted = h.store.stains.find(s => s.m === 2 && (s.lv ?? 1) >= 3 && Math.hypot(s.x - 150, s.y - 150) < 80);
    assert(promoted && promoted.i > blood.i,
      `promoted snow covering blood must obtain fresh ID > ${blood.i} (got ${promoted?.i}) so old blood is buried`);
  } finally { h.dispose(); }
});

addTest('T2-F9-02', 2, 'F9', ['M3'], 'Repeated blood hits on L1 snow do NOT pink-wash snow', () => {
  const h = createScenarioHarness();
  try {
    const l1 = h.store.createStain({ t: STAIN.POOL, x: 400, y: 400, s: 180, a: 0.94, c: '#e8ecf2e0', m: 2, lv: 1 });
    h.store.add([l1], { broadcast: false });
    for (let k = 0; k < 5; k++) {
      const tm = new Map();
      sb.absorbBloodIntoSnow(h.store, 395 + k * 2, 400, 55, 0, '#a51414ff', tm);
      if (tm.size) sb.trampleSnowStains(h.store, tm);
    }
    const l1After = h.store.stains.find(s => s.i === l1.i);
    const col = parseColor(l1After?.c);
    assert(col && (col.r - col.b) <= 0, `L1 snow pink-washed after repeated blood hits: ${l1After?.c} (rgb=${col?.r},${col?.g},${col?.b})`);
  } finally { h.dispose(); }
});

addTest('T2-F9-03', 2, 'F9', ['M2'], 'bloodUnderFrost partial overlap on L1 keeps uncovered blood crisp', () => {
  const h = createScenarioHarness({ withRenderer: true, renderScale: '1' });
  try {
    const pool = h.store.createStain({ t: STAIN.POOL, x: 400, y: 400, s: 220, a: 0.96, c: '#a51414ff' });
    h.store.add([pool], { broadcast: false });
    const frost = h.store.createStain({ t: STAIN.DROPLETS, x: 470, y: 400, s: 65, a: 0.9, c: '#e8ecf2e0', m: 2, lv: 1 });
    h.store.add([frost], { broadcast: false });
    h.renderer.flush();
    const ch = h.renderer.chunks.get('0|0,0');
    const img = ch.canvas.getContext('2d').getImageData(360, 390, 30, 20).data; // uncovered left half of pool
    let redPx = 0, frostWashPx = 0;
    for (let i = 0; i < img.length; i += 4) {
      if (img[i + 3] < 50) continue;
      if (img[i] > 110 && img[i + 2] < 60) redPx++;
      if (img[i + 2] > 180) frostWashPx++;
    }
    assert(redPx > 20 && frostWashPx === 0, `uncovered blood half should stay crisp crimson without frost dusting (red=${redPx}, frost=${frostWashPx})`);
  } finally { h.dispose(); }
});

addTest('T2-F9-04', 2, 'F9', ['BASE'], 'Bare ground & faint snow (a < 0.25) skip snow absorption', () => {
  const h = createScenarioHarness();
  try {
    assert(sb.absorbBloodIntoSnow(h.store, 200, 200, 60, 0, '#a51414ff') === null, 'bare ground');
    h.store.add([h.store.createStain({ t: STAIN.POOL, x: 200, y: 200, s: 120, a: 0.15, c: '#e8ecf2e0', m: 2, lv: 1 })], { broadcast: false });
    assert(sb.absorbBloodIntoSnow(h.store, 200, 200, 60, 0, '#a51414ff') === null, 'faint snow a=0.15');
  } finally { h.dispose(); }
});

addTest('T2-F9-05', 2, 'F9', ['BASE'], 'Bloodied overlay & soles isolated across elevations', () => {
  const h = createScenarioHarness({ withEvents: true });
  try {
    h.store.add([h.store.createStain({ t: STAIN.POOL, x: 400, y: 400, s: 200, a: 0.95, c: '#9e0c14ff', e: 0 })], { broadcast: false });
    canvas.tiles.placeables = [{ document: { id: 'br', elevation: 15 }, bounds: { contains: () => true } }];
    const tok = makeToken('eb1', 300, 400, { elev: 15 });
    const before = h.store.count;
    Hooks.callAll('preUpdateToken', tok.document, { x: 480, y: 350 }, {});
    assert(!h.events._trail._soles.has(tok.id) && h.store.count === before, 'token on e=15 bridge must not pick up e=0 blood');
  } finally { h.dispose(); }
});

// F10 Boundary
addTest('T2-F10-01', 2, 'F10', ['BASE'], 'Non-GM HUD / Clear / Brush actions blocked', () => {
  const h = createScenarioHarness({ isGM: false });
  try {
    h.store.add([h.store.createStain({ t: STAIN.POOL, x: 300, y: 300, s: 100, m: 2, lv: 2 })], { broadcast: false });
    const api = globalThis.showstopper.blood;
    assert(api.clearSnow() === 0, 'non-GM clearSnow must return 0');
    const brush = new BloodBrush(() => h.store, () => h.renderer);
    brush.enter('paint');
    assert(brush.active === false, 'non-GM must not enter brush');
  } finally { h.dispose(); }
});

addTest('T2-F10-02', 2, 'F10', ['M1'], 'Format placeholders {material}, {feet}, {level}, {count} intact across EN/RU', () => {
  const enLeaves = flattenLocaleLeaves(enJson);
  const ruLeaves = flattenLocaleLeaves(ruJson);
  const phRe = /\{[a-zA-Z0-9_]+\}/g;
  const mismatch = [];
  for (const [k, enVal] of enLeaves) {
    const ruVal = ruLeaves.get(k) ?? '';
    const enPh = (enVal.match(phRe) ?? []).sort().join(',');
    const ruPh = (ruVal.match(phRe) ?? []).sort().join(',');
    if (enPh !== ruPh) mismatch.push(`${k}: en=[${enPh}] vs ru=[${ruPh}]`);
  }
  assert(mismatch.length === 0, `placeholder mismatch: ${mismatch.join('; ')}`);
});

addTest('T2-F10-03', 2, 'F10', ['BASE'], 'snow-immersion absent from Actor/Token flags & ActiveEffects during snow walk', () => {
  const h = createScenarioHarness({ withEvents: true });
  try {
    const actor = makeActor('niA');
    const tok = makeToken('niT', 300, 300, { actor });
    h.store.add([h.store.createStain({ t: STAIN.POOL, x: 400, y: 300, s: 300, a: 0.94, c: '#e8ecf2e0', m: 2, lv: 7 })], { broadcast: false });
    Hooks.callAll('preUpdateToken', tok.document, { x: 450, y: 250 }, {});
    assert(!('snow-immersion' in (actor.flags.showstopper ?? {})) && !('snow-immersion' in (tok.document.flags.showstopper ?? {})),
      'snow-immersion flag found on actor/token');
    assert(actor.effects.length === 0, 'snow-immersion ActiveEffect created on actor');
  } finally { h.dispose(); }
});

addTest('T2-F10-04', 2, 'F10', ['BASE'], 'BloodBrush HUD depth 0..7 clamping & mode switching', () => {
  const h = createScenarioHarness();
  try {
    const brush = new BloodBrush(() => h.store, () => h.renderer);
    brush._setParams({ material: 2, snowDepth: 99 });
    assert(brush._params().snowDepth === 7, `expected depth clamped to 7, got ${brush._params().snowDepth}`);
    brush._setParams({ snowDepth: -5 });
    assert(brush._params().snowDepth === 0, `expected depth clamped to 0, got ${brush._params().snowDepth}`);
    brush._setParams({ material: 0, color: '#a51414d8' });
    assert(brush._params().material === 0 && brush._params().color === '#a51414d8', 'switching back to blood failed');
  } finally { h.dispose(); }
});

addTest('T2-F10-05', 2, 'F10', ['BASE'], 'Package boundary contracts, dist bundle & R4 isolation integrity', () => {
  assert(existsSync(path.join(rootDir, 'dist/showstopper.mjs')) && existsSync(path.join(rootDir, 'dist/showstopper.css')),
    'missing Free dist bundles');
  assert(existsSync(path.join(rootDir, 'plus/dist/showstopper-plus.mjs')) && existsSync(path.join(rootDir, 'plus/dist/showstopper-plus.css')),
    'missing Plus dist bundles');
  const plusSnowSrc = readFileSync(path.join(rootDir, 'plus/scripts/blood/snow.mjs'), 'utf8');
  assert(!/from\s+['"]\.\.\/\.\.\//.test(plusSnowSrc), 'plus/scripts/blood/snow.mjs violates cross-package relative import boundary');
  assert(!/\/modules\/showstopper\//.test(plusSnowSrc), 'plus/scripts/blood/snow.mjs uses forbidden /modules/showstopper/ root URL');
  for (const base of ['stains', 'renderer', 'textures', 'trail', 'events', 'brush', 'hud', 'snow-bridge', 'elevation', 'entry']) {
    assert(existsSync(path.join(rootDir, `scripts/blood/${base}.mjs`)), `missing emitted scripts/blood/${base}.mjs`);
  }
  // Verify R4 forbidden unrelated files have zero snow-engine / snow-immersion cross-contamination
  const r4Files = [
    'scripts/general/door-lighting.mts',
    'scripts/general/door-lighting.mjs',
    'scripts/general/immersive-vision.mts',
    'scripts/general/immersive-vision.mjs',
    'templates/immersive-vision-config.hbs',
    'styles/effect-settings.css'
  ];
  for (const rel of r4Files) {
    const fp = path.join(rootDir, rel);
    if (!existsSync(fp)) continue;
    const txt = readFileSync(fp, 'utf8');
    assert(!/snow-immersion|bloodSnow|setSnowAdapter/.test(txt), `R4 unrelated file polluted with snow references: ${rel}`);
  }
});

/* ================== TIER 3: PAIRWISE INTERACTIONS (12) ================== */

addTest('T3-01', 3, 'F9xF2xF7', ['M3'], 'Blood + Snow Promotion + Rain Thaw re-emerges intact blood', () => {
  const h = createScenarioHarness({ width: 400, height: 400, weather: 'snow', withAccumulator: true });
  try {
    const l2 = h.store.createStain({ t: STAIN.DROPLETS, x: 150, y: 150, s: 120, a: 0.85, c: '#e8ecf2e0', m: 2, lv: 2 });
    h.store.add([l2], { broadcast: false });
    const blood = h.store.createStain({ t: STAIN.POOL, x: 150, y: 150, s: 110, a: 0.95, c: '#a51414d8' });
    h.store.add([blood], { broadcast: false });
    h.advanceTime(12 * 3600);
    const promoted = h.store.stains.find(s => s.m === 2 && (s.lv ?? 1) >= 3 && Math.hypot(s.x - 150, s.y - 150) < 80);
    assert(promoted && promoted.i > blood.i, 'promoted snow must mint fresh ID > blood.i');
    const snowBefore = h.store.snowCount(true);
    assert(snowBefore >= 1, 'expected snow before rain thaw');
    h.scene.weather = 'rain';
    Hooks.callAll('updateScene', h.scene, { weather: 'rain' });
    h.advanceTime(72 * 3600);
    assert(h.store.snowCount(true) === 0, `72h rain thaw should clear snow, remaining=${h.store.snowCount(true)}`);
    assert(h.store.stains.some(s => s.i === blood.i), 'blood pool should remain intact after snow thaws');
  } finally { h.dispose(); }
});

addTest('T3-02', 3, 'F4xF4xF2', ['M3'], 'Cold freezeSnowAt atop L4 + partial Fire meltSnowAt', () => {
  const h = createScenarioHarness();
  try {
    const drift = h.store.createStain({ t: STAIN.POOL, x: 400, y: 400, s: 180, a: 0.94, c: '#e8ecf2e0', m: 2, lv: 4 });
    h.store.add([drift], { broadcast: false });
    const glaze = sb.freezeSnowAt(h.store, 450, 400, 90, 0);
    assert(glaze && (glaze.lv ?? 1) >= 4, `glaze over L4 must have lv >= 4, got ${glaze?.lv}`);
    sb.meltSnowAt(h.store, 450, 400, 90, 1.2, { spawnSteam: false });
    assert(!h.store.stains.some(s => s.i === glaze.i), 'fire melt should melt glaze');
    // Targeted small-radius glaze melt removes glaze while leaving underlying L4 drift partially slumped
    const drift2 = h.store.createStain({ t: STAIN.POOL, x: 700, y: 400, s: 180, a: 0.94, c: '#e8ecf2e0', m: 2, lv: 4 });
    h.store.add([drift2], { broadcast: false });
    const glaze2 = sb.freezeSnowAt(h.store, 750, 400, 90, 0);
    assert(glaze2 && (glaze2.lv ?? 1) >= 4, `glaze2 over L4 must have lv >= 4, got ${glaze2?.lv}`);
    sb.meltSnowAt(h.store, 750, 400, 45, 1.2, { spawnSteam: false });
    assert(!h.store.stains.some(s => s.i === glaze2.i), 'targeted fire melt should remove glaze2');
    const d2 = h.store.stains.find(s => s.i === drift2.i);
    assert(d2 && d2.lv >= 1 && d2.lv < 4 && d2.a < 0.94,
      `targeted fire melt should partially slump underlying L4 drift2, got ${JSON.stringify(d2)}`);
  } finally { h.dispose(); }
});

addTest('T3-03', 3, 'F6xF8xF9', ['BASE'], 'Door Sweep + Boundless Virtual Wall + Bloody Footprints', () => {
  const h = createScenarioHarness({ withEvents: true, withAccumulator: true });
  try {
    globalThis.Boundless = {
      active: true,
      doorStates: new Map([['L0::0_0_0', 0]]),
      levelLayers: new Map([['L0', {
        simSectorPx: 500, simGrid: 10, level: { id: 'L0' },
        spec: { sectors: { '0_0': { d: [[300, 300, 400, 300, 1, 0, 1, 'swing']] } } }
      }]])
    };
    canvas.level = { id: 'L0' };
    h.store.add([
      h.store.createStain({ t: STAIN.POOL, x: 350, y: 200, s: 120, a: 0.95, c: '#9e0c14ff', lvl: 'L0' }),
      h.store.createStain({ t: STAIN.DROPLETS, x: 350, y: 340, s: 120, a: 0.88, c: '#e8ecf2e0', m: 2, lv: 3, lvl: 'L0' })
    ], { broadcast: false });
    Hooks.callAll('updateScene', h.scene, { flags: { boundless: { doorStates: { 'L0::0_0_0': 1 } } } });
    const piled = h.store.stains.filter(s => s.m === 2 && s.t === STAIN.SPLAT);
    assert(piled.length >= 1, 'Boundless virtual door opening should pile snow ridge');
    const tok = makeToken('bt3', 350, 200, { level: 'L0' });
    Hooks.callAll('preUpdateToken', tok.document, { x: 300, y: 360 }, {});
    const prints = h.store.stains.filter(s => s.t === STAIN.FOOTPRINT);
    assert(
      prints.length >= 2 && prints.some(p => (Number(p.m) || 0) === 0 && (() => { const c = parseColor(p.c); return c && c.r > c.b + 30; })()),
      'expected bloody footprints through swept doorway'
    );
  } finally { h.dispose(); }
});

addTest('T3-04', 3, 'F3xF2xF9', ['M2', 'M3'], 'Walking at scale=1.0 across L1/L2/L7 + blood pool across x=1024 seam', () => {
  const h = createScenarioHarness({ withRenderer: true, withEvents: true, renderScale: '1' });
  try {
    installRealWebpImageStub();
    BloodAtlas.preloadSnowAlbedo();
    h.store.add([
      h.store.createStain({ t: STAIN.POOL, x: 800, y: 500, s: 130, a: 0.95, c: '#a51414ff' }),
      h.store.createStain({ t: STAIN.POOL, x: 880, y: 500, s: 140, a: 0.9, c: '#e8ecf2e0', m: 2, lv: 1 }),
      h.store.createStain({ t: STAIN.POOL, x: 950, y: 500, s: 140, a: 0.92, c: '#e8ecf2e0', m: 2, lv: 2 }),
      h.store.createStain({ t: STAIN.POOL, x: 1020, y: 500, s: 200, a: 0.95, c: '#e8ecf2e0', m: 2, lv: 7 }),
      h.store.createStain({ t: STAIN.POOL, x: 1024, y: 500, s: 110, a: 0.95, c: '#a51414ff' })
    ], { broadcast: false });
    let guard = 0;
    while (h.renderer._dirty.size && guard++ < 16) h.renderer.flush();
    assert(h.renderer.chunks.get('0|0,0')?.hfCache && h.renderer.chunks.get('0|1,0')?.hfCache, 'expected hfCache warmed on both chunks before walk');

    const tok = makeToken('t34', 790, 500, { fpStyle: 'boot' });
    Hooks.callAll('preUpdateToken', tok.document, { x: 1120, y: 450 }, {});
    const tMap = new Map();
    for (let k = 0; k < 5; k++) {
      sb.absorbBloodIntoSnow(h.store, 1020, 500, 60, 0, '#a51414ff', tMap);
    }
    if (tMap.size) sb.trampleSnowStains(h.store, tMap);
    for (const d of h.renderer._deferred) d.due = 0;
    h.renderer._tickClock();
    h.renderer._fading.clear();
    guard = 0;
    while (h.renderer._dirty.size && guard++ < 16) h.renderer.flush();
    assert(h.renderer._deferred.length === 0, `expected all deferred walking stains activated, remaining=${h.renderer._deferred.length}`);
    assert((h.renderer._carveMembers.get('0|0,0')?.size ?? 0) > 0 && (h.renderer._carveMembers.get('0|1,0')?.size ?? 0) > 0,
      'expected _carveMembers populated on both 0|0,0 and 0|1,0');
    assert(h.renderer.chunks.has('0|0,0') && h.renderer.chunks.has('0|1,0'), 'expected both chunks across seam');
    const ch00 = h.renderer.chunks.get('0|0,0');
    const ch10 = h.renderer.chunks.get('0|1,0');

    // Check scale=1.0 non-blockiness on L7 plateau
    const imgL7 = ch00.canvas.getContext('2d').getImageData(940, 440, 80, 120).data;
    let samePair = 0, totalPair = 0;
    for (let y = 0; y < 120; y += 2) {
      for (let x = 0; x < 80; x += 2) {
        const p0 = (y * 80 + x) << 2, p1 = (y * 80 + x + 1) << 2;
        if (imgL7[p0 + 3] < 200) continue;
        totalPair++;
        if (imgL7[p0] === imgL7[p1] && imgL7[p0 + 1] === imgL7[p1 + 1] && imgL7[p0 + 2] === imgL7[p1 + 2]) samePair++;
      }
    }
    const blockRatio = totalPair > 0 ? samePair / totalPair : 1;
    assert(blockRatio < 0.70, `scale=1.0 L7 snow shows 0.5x blockiness (samePair=${(blockRatio * 100).toFixed(1)}%)`);

    // Unified-render seam oracle across wide strips on both sides of x = 1024 (all 4 RGBA channels)
    const uCv = new FakeCanvas(1024, 1024);
    const uCtx = uCv.getContext('2d');
    const allStains = [...h.store.stains].sort((a, b) => a.i - b.i);
    h.renderer._renderMembersWithSnowCarve(uCtx, 1024, 512, 0, allStains, null, null, allStains, '', false);
    const strip00 = ch00.canvas.getContext('2d').getImageData(960, 380, 64, 240).data;
    const uStrip00 = uCtx.getImageData(960 - 512, 380, 64, 240).data;
    const strip10 = ch10.canvas.getContext('2d').getImageData(0, 380, 64, 240).data;
    const uStrip10 = uCtx.getImageData(1024 - 512, 380, 64, 240).data;
    let maxDiff = 0;
    for (let i = 0; i < strip00.length; i++) maxDiff = Math.max(maxDiff, Math.abs(strip00[i] - uStrip00[i]));
    for (let i = 0; i < strip10.length; i++) maxDiff = Math.max(maxDiff, Math.abs(strip10[i] - uStrip10[i]));
    assert(maxDiff === 0, `x=1024 seam mismatch vs unified render: maxDiff=${maxDiff}`);

    // Verify blood pixels are rendered on both sides of x = 1024
    let redPx00 = 0, redPx10 = 0;
    for (let i = 0; i < strip00.length; i += 4) {
      if (strip00[i + 3] > 200 && strip00[i] > strip00[i + 2] + 30) redPx00++;
      if (strip10[i + 3] > 200 && strip10[i] > strip10[i + 2] + 30) redPx10++;
    }
    assert(redPx00 > 20 && redPx10 > 20, `expected blood pixels on both sides of x=1024 seam, got ch00=${redPx00}, ch10=${redPx10}`);

    const l7 = h.store.stains.find(s => s.x === 1020 && s.m === 2 && s.t === STAIN.POOL);
    assert(l7 && l7.c === '#e8ecf2e0', `L7 snow must stay un-pink-washed, got ${l7?.c}`);

    // Extend seam parity checks: y=1024, (1024,1024), scale=0.5 & 1.0, and small canMelt pool strictly in padNW
    for (const sc of ['1', '0.5']) {
      const h2 = createScenarioHarness({ withRenderer: true, renderScale: sc });
      try {
        installRealWebpImageStub();
        BloodAtlas.preloadSnowAlbedo();
        h2.store.add([
          h2.store.createStain({ t: STAIN.POOL, x: 1024, y: 1024, s: 240, a: 0.95, c: '#e8ecf2e0', m: 2, lv: 7 }),
          h2.store.createStain({ t: STAIN.POOL, x: 640, y: 1024, s: 180, a: 0.94, c: '#e8ecf2e0', m: 2, lv: 4 })
        ], { broadcast: false });
        let g2 = 0;
        while (h2.renderer._dirty.size && g2++ < 24) h2.renderer.flush();
        const pool = h2.store.createStain({ t: STAIN.POOL, x: 950, y: 950, s: 80, a: 0.95, c: '#a51414ff' });
        h2.store.add([pool], { broadcast: false });
        g2 = 0;
        while (h2.renderer._dirty.size && g2++ < 24) h2.renderer.flush();
        assert(h2.renderer._members.get('0|1,1')?.has(pool) === true,
          `scale=${sc}: padNW pool (950,950) s=80 must be indexed in 0|1,1 _members`);
        const scaleNum = Number(sc);
        const uPx = Math.round(1024 * scaleNum);
        const uCv2 = new FakeCanvas(uPx, uPx);
        const uCtx2 = uCv2.getContext('2d');
        const all2 = [...h2.store.stains].sort((a, b) => a.i - b.i);
        uCtx2.setTransform(scaleNum, 0, 0, scaleNum, -512 * scaleNum, -512 * scaleNum);
        h2.renderer._renderBaseMembersLayered(uCtx2, all2, null, { x0: 512, y0: 512, x1: 1536, y1: 1536 }, null, null, 512, 512);
        const halfW = Math.round(200 * scaleNum);
        const cOff0 = Math.round(824 * scaleNum);
        const uOff0 = Math.round((824 - 512) * scaleNum);
        const uOff1 = Math.round((1024 - 512) * scaleNum);
        const quads = [
          ['0|0,0', cOff0, cOff0, uOff0, uOff0],
          ['0|1,0', 0, cOff0, uOff1, uOff0],
          ['0|0,1', cOff0, 0, uOff0, uOff1],
          ['0|1,1', 0, 0, uOff1, uOff1]
        ];
        let maxD2 = 0;
        for (const [k, cx0, cy0, ux0, uy0] of quads) {
          const ch = h2.renderer.chunks.get(k);
          assert(ch, `scale=${sc}: expected chunk ${k}`);
          const dCh = ch.canvas.getContext('2d').getImageData(cx0, cy0, halfW, halfW).data;
          const dU = uCtx2.getImageData(ux0, uy0, halfW, halfW).data;
          for (let i = 0; i < dCh.length; i++) maxD2 = Math.max(maxD2, Math.abs(dCh[i] - dU[i]));
        }
        const yW = Math.round(160 * scaleNum);
        const yH = Math.round(80 * scaleNum);
        const yCh00 = h2.renderer.chunks.get('0|0,0').canvas.getContext('2d').getImageData(Math.round(560 * scaleNum), Math.round(944 * scaleNum), yW, yH).data;
        const yU00 = uCtx2.getImageData(Math.round((560 - 512) * scaleNum), Math.round((944 - 512) * scaleNum), yW, yH).data;
        const yCh01 = h2.renderer.chunks.get('0|0,1').canvas.getContext('2d').getImageData(Math.round(560 * scaleNum), 0, yW, yH).data;
        const yU01 = uCtx2.getImageData(Math.round((560 - 512) * scaleNum), uOff1, yW, yH).data;
        for (let i = 0; i < yCh00.length; i++) maxD2 = Math.max(maxD2, Math.abs(yCh00[i] - yU00[i]));
        for (let i = 0; i < yCh01.length; i++) maxD2 = Math.max(maxD2, Math.abs(yCh01[i] - yU01[i]));
        assert(maxD2 === 0, `scale=${sc}: y=1024 / (1024,1024) + padNW seam mismatch maxDiff=${maxD2}`);
      } finally { h2.dispose(); }
    }
  } finally { h.dispose(); }
});

addTest('T3-05', 3, 'F7xF3xF9', ['M3'], 'Weather snowfall burying combat splatters & tracks', () => {
  const h = createScenarioHarness({ width: 500, height: 500, weather: 'blizzard', withEvents: true, withAccumulator: true });
  try {
    h.store.add([
      h.store.createStain({ t: STAIN.DROPLETS, x: 180, y: 250, s: 140, a: 0.9, c: '#e8ecf2e0', m: 2, lv: 1 }),
      h.store.createStain({ t: STAIN.DROPLETS, x: 280, y: 250, s: 140, a: 0.9, c: '#e8ecf2e0', m: 2, lv: 1 }),
      h.store.createStain({ t: STAIN.SPLAT, x: 350, y: 250, s: 150, a: 0.92, c: '#e8ecf2e0', m: 2, lv: 2 })
    ], { broadcast: false });
    const actor = makeActor('a35', { hp: 30, max: 30 });
    const tok = makeToken('t35', 150, 250, { actor });
    canvas.tokens.placeables.push(tok);
    Hooks.callAll('preUpdateToken', tok.document, { x: 250, y: 200 }, {});
    tok.document.x = 300;
    tok.center = { x: 350, y: 250 };
    h.events.splat(tok, { impact: 0.95 });
    const oldFp = h.store.stains.filter(s => s.t === STAIN.FOOTPRINT);
    const bloodSplats = h.store.stains.filter(s => (Number(s.m) || 0) === 0);
    assert(oldFp.length >= 2, 'expected walk tracks before blizzard');
    assert(bloodSplats.length >= 1, 'expected combat blood splatters before blizzard');
    const maxBloodId = Math.max(...bloodSplats.map(s => s.i));
    h.advanceTime(24 * 3600);
    const remainingFp = h.store.stains.filter(s => oldFp.some(o => o.i === s.i));
    assert(remainingFp.length === 0 || remainingFp.every(f => f.a < 0.4), 'blizzard should bury old tracks');
    const snowOverBlood = h.store.stains.filter(s =>
      s.m === 2 && s.t !== STAIN.FOOTPRINT && s.t !== STAIN.SMEAR && Math.hypot(s.x - 350, s.y - 250) < 90
    );
    assert(snowOverBlood.length >= 1 && snowOverBlood.every(s => s.i > maxBloodId),
      `fresh blizzard snow over splatters must mint fresh ID > ${maxBloodId}, got ${JSON.stringify(snowOverBlood.map(s => ({ i: s.i, lv: s.lv })))}`);
    assert(snowOverBlood.every(s => { const c = parseColor(s.c); return c && (c.r - c.b) <= 0; }),
      'snowbank burying splatters must not be pink-washed');
  } finally { h.dispose(); }
});

addTest('T3-06', 3, 'F4xF2xF3', ['M2'], 'Poison/Necrotic corrupt + hfCache preservation + walking', () => {
  const h = createScenarioHarness({ withRenderer: true, withEvents: true, renderScale: '1' });
  try {
    const d4 = h.store.createStain({ t: STAIN.POOL, x: 400, y: 400, s: 180, a: 0.94, c: '#e8ecf2e0', m: 2, lv: 4 });
    h.store.add([d4], { broadcast: false });
    sb.stainSnowColorAt(h.store, 400, 400, 140, '#5c8c3ce0', 0.6, { slump: 1 });
    while (h.renderer._dirty.size) h.renderer.flush();
    const ch = h.renderer.chunks.get('0|0,0');
    assert(ch && !ch.hfCacheBlocked, 'tinted snow chunk must not set hfCacheBlocked=true');
    const tok = makeToken('t36', 280, 400);
    Hooks.callAll('preUpdateToken', tok.document, { x: 460, y: 350 }, {});
    for (const d of h.renderer._deferred) d.due = 0;
    h.renderer._tickClock();
    h.renderer._fading.clear();
    let guard = 0;
    while (h.renderer._dirty.size && guard++ < 16) h.renderer.flush();
    assert(h.store.stains.some(s => s.t === STAIN.SMEAR && s.m === 2), 'walking through corrupted drift should carve trench');
    assert(ch?.hfCache != null, 'expected live hfCache after walking through corrupted drift');
    const pxData = ch.canvas.getContext('2d').getImageData(340, 340, 120, 120).data;
    let greenPx = 0;
    for (let i = 0; i < pxData.length; i += 4) {
      if (pxData[i + 3] >= 100 && pxData[i + 1] > pxData[i] + 15 && pxData[i + 1] > pxData[i + 2] + 15) greenPx++;
    }
    assert(greenPx >= 500, `expected >= 500 green-tinted pixels in [340..460]x[340..460], got ${greenPx}`);
  } finally { h.dispose(); }
});

addTest('T3-07', 3, 'F5xF4xF7', ['M3'], 'Fall >= 10 ft + blood splat + rain thaw', () => {
  const h = createScenarioHarness({ width: 800, height: 800, weather: 'rain', withEvents: true, withAccumulator: true });
  try {
    const d5 = h.store.createStain({ t: STAIN.POOL, x: 400, y: 400, s: 200, a: 0.94, c: '#e8ecf2e0', m: 2, lv: 5 });
    h.store.add([d5], { broadcast: false });
    const actor = makeActor('fa37', { hp: 40, max: 40 });
    const tok = makeToken('ft37', 400, 400, { elev: 20, actor });
    canvas.tokens.placeables.push(tok);
    Hooks.callAll('preUpdateToken', tok.document, { elevation: 0 }, {});
    h.events.splat(tok, { impact: 0.8 });
    const clumps = h.store.stains.filter(s => s.m === 2 && (s.t === STAIN.SPLASH || s.t === STAIN.DROPLETS));
    assert(clumps.length >= 1 && clumps.every(c => (c.lv ?? 1) >= 2), 'impact clumps must exist and have lv >= 2');
    const snowBefore = h.store.snowCount(true);
    h.advanceTime(2 * 3600);
    assert(h.store.snowCount(true) < snowBefore, `2h rain thaw should reduce snow (${h.store.snowCount(true)} vs ${snowBefore})`);
    assert(h.store.stains.some(s => (Number(s.m) || 0) === 0), 'blood splats persist cleanly');
  } finally { h.dispose(); }
});

addTest('T3-08', 3, 'F8xF7', ['BASE'], 'Boundless Active Snow-Bubble + Warm Campfire + SnowZone=none', () => {
  const h = createScenarioHarness({ width: 50000, height: 50000, weather: 'snow', withAccumulator: true });
  try {
    globalThis.Boundless = {
      active: true,
      dynamicLights: new Map([
        ['camp', { active: true, x: 10200, y: 10200, data: { x: 10200, y: 10200, bright: 150, color: '#ff7722', animation: { type: 'torch' } } }]
      ]),
      levelLayers: new Map([['L0', {
        level: { id: 'L0' }, simSectorPx: 500, simGrid: 100,
        spec: { overlays: [{ roof: true, elevation: 20, x: 9600, y: 9600, w: 300, h: 300 }] }
      }]])
    };
    h.scene.regions.push({
      id: 'cab-zone',
      behaviors: [{ disabled: false, type: SNOW_BEHAVIOR_TYPE, system: { mode: 'none' } }],
      polygonTree: { testPoint: (p) => p.x >= 9600 && p.x <= 9900 && p.y >= 9600 && p.y <= 9900 }
    });
    h.accum._onRegionsChanged();
    canvas.stage.pivot = { x: 10000, y: 10000 };
    const pc = makeToken('pc38', 10000, 10000, { actor: makeActor('a38', { hasPlayerOwner: true }) });
    canvas.tokens.placeables = [pc];
    h.advanceTime(4 * 3600);
    const snow = h.store.stains.filter(s => s.m === 2);
    assert(snow.length >= 10 && snow.every(s => s.x >= 7600 && s.x <= 12400 && s.y >= 7600 && s.y <= 12400),
      'snow must stay inside 4400x4400 active bubble');
    const underCabin = snow.filter(s => s.x >= 9600 && s.x <= 9900 && s.y >= 9600 && s.y <= 9900);
    assert(underCabin.length === 0 && bnd.isBoundlessPointUnderCover(9750, 9750, 0, 'L0') === true,
      'Boundless roof & SnowZone=none should shelter cabin interior');
    const campSnow = h.store.createStain({ t: STAIN.POOL, x: 10200, y: 10200, s: 140, a: 0.9, c: '#e8ecf2e0', m: 2, lv: 2 });
    const ctrlSnow = h.store.createStain({ t: STAIN.POOL, x: 10600, y: 10200, s: 140, a: 0.9, c: '#e8ecf2e0', m: 2, lv: 2 });
    h.store.add([campSnow, ctrlSnow], { broadcast: false });
    canvas.lighting.placeables = [{
      document: { x: 10200, y: 10200, hidden: false, elevation: 0, config: { color: '#ff7722', bright: 20, dim: 40, animation: { type: 'flame' } } }
    }];
    h.accum._lastHeatTickAt = 0;
    h.accum._tickHeatSources();
    const campAfter = h.store.stains.find(s => s.i === campSnow.i);
    const ctrlAfter = h.store.stains.find(s => s.i === ctrlSnow.i);
    assert(!campAfter || campAfter.a < 0.85,
      `warm campfire at (10200,10200) must melt snow (< 0.85), got ${JSON.stringify(campAfter)}`);
    assert(ctrlAfter && ctrlAfter.a === 0.9,
      `control snow at (10600,10200) must stay untouched (0.9), got ${JSON.stringify(ctrlAfter)}`);
  } finally { h.dispose(); }
});

addTest('T3-09', 3, 'F5xF2xF3', ['M2'], 'Prop tile drag across L1 vs L2 snow + L1 SMEAR guard', () => {
  const h = createScenarioHarness({ withRenderer: true, withEvents: true, renderScale: '1' });
  try {
    h.store.add([
      h.store.createStain({ t: STAIN.POOL, x: 300, y: 300, s: 160, a: 0.9, c: '#e8ecf2e0', m: 2, lv: 1 }),
      h.store.createStain({ t: STAIN.POOL, x: 1400, y: 300, s: 160, a: 0.9, c: '#e8ecf2e0', m: 2, lv: 2 })
    ], { broadcast: false });
    let l1SmearLeaked = false;
    const orig = h.renderer._drawSnowCarvePass.bind(h.renderer);
    h.renderer._drawSnowCarvePass = (ctx, st, pass) => {
      if (st?.t === STAIN.SMEAR && st.x < 1024) l1SmearLeaked = true;
      return orig(ctx, st, pass);
    };
    Hooks.callAll('preUpdateTile', { id: 'cart39a', x: 200, y: 225, width: 150, height: 150, elevation: 0, roof: false }, { x: 250 });
    h.events._lastTileSnowAt = 0;
    Hooks.callAll('preUpdateTile', { id: 'cart39b', x: 1300, y: 225, width: 150, height: 150, elevation: 0, roof: false }, { x: 1350 });
    let guard = 0;
    while (h.renderer._dirty.size && guard++ < 16) h.renderer.flush();
    assert(h.store.stains.some(s => s.m === 2 && s.t === STAIN.SMEAR && s.x < 1024), 'cart drag across L1 should record SMEAR');
    assert(h.store.stains.some(s => s.m === 2 && s.t === STAIN.SMEAR && s.x >= 1024), 'cart drag across L2 should record SMEAR');
    h.renderer.refreshAll();
    guard = 0;
    while (h.renderer._dirty.size && guard++ < 16) h.renderer.flush();
    assert(!l1SmearLeaked, 'L1-only chunk 0|0,0 must not draw STAIN.SMEAR via _drawSnowCarvePass');
  } finally { h.dispose(); }
});

addTest('T3-10', 3, 'F1xF2', ['M1', 'M2'], 'Texture Albedo + Bright PointLight + L1..L7 combined headroom', () => {
  const m = getWebpMetrics();
  assert(Math.max(...m.maxRgb) <= 238, `albedo max=${m.maxRgb} > 238`);
  const h = createScenarioHarness({ withRenderer: true, renderScale: '1' });
  try {
    installRealWebpImageStub();
    BloodAtlas.preloadSnowAlbedo();
    const l7 = h.store.createStain({ t: STAIN.POOL, x: 400, y: 400, s: 180, a: 0.95, c: '#e8ecf2e0', m: 2, lv: 7 });
    h.store.add([l7], { broadcast: false });
    h.renderer.flush();
    const img = h.renderer.chunks.get('0|0,0').canvas.getContext('2d').getImageData(320, 320, 160, 160).data;
    let maxChan = 0;
    for (let i = 0; i < img.length; i += 4) if (img[i + 3] > 200) maxChan = Math.max(maxChan, img[i], img[i + 1], img[i + 2]);
    assert(maxChan > 150 && maxChan <= 232, `combined albedo+L7 peak RGB=${maxChan} outside safe headroom [150..232]`);
  } finally { h.dispose(); }
});

addTest('T3-11', 3, 'F2xF9xF10', ['M3'], 'Brush Auto +1 / Alt -1 promotion over old blood + R5 HUD', () => {
  const h = createScenarioHarness({ withRenderer: true, locale: 'ru' });
  try {
    const oldSnow = h.store.createStain({ t: STAIN.SPLAT, x: 400, y: 400, s: 140, a: 0.9, c: '#e8ecf2e0', m: 2, lv: 1 });
    h.store.add([oldSnow], { broadcast: false });
    const blood = h.store.createStain({ t: STAIN.POOL, x: 400, y: 400, s: 110, a: 0.95, c: '#a51414d8' });
    h.store.add([blood], { broadcast: false });
    const brush = new BloodBrush(() => h.store, () => h.renderer);
    brush._setParams({ material: 2, snowDepth: 0, size: 140 });
    brush._stroke = { defs: [], moved: true };
    brush._stamp(400, 400, null);
    brush._commitPending();
    const snowOverBlood = h.store.stains.filter(s => s.m === 2 && (s.lv ?? 1) >= 2 && Math.hypot(s.x - 400, s.y - 400) < 40);
    assert(snowOverBlood.length >= 1 && snowOverBlood.every(s => s.i > blood.i),
      `Auto +1 promotion of oldSnow must mint fresh ID > ${blood.i}, got ${JSON.stringify(snowOverBlood.map(s => ({ i: s.i, lv: s.lv })))}`);
    // Exercise Alt -1 lowering snow depth back down
    brush._stroke = { defs: [], moved: true };
    brush._sculptLowerSnow(400, 400, 0, 140);
    brush._commitPending();
    const stillHigh = h.store.stains.filter(s => s.m === 2 && (s.lv ?? 1) >= 2 && Math.hypot(s.x - 400, s.y - 400) < 40);
    assert(stillHigh.length === 0, `Alt -1 should lower L2 snow to L1/removed, found ${JSON.stringify(stillHigh)}`);
    // Verify R5 HUD tooltip/badge localization (0 ':', '—', '–', counters)
    let hudParams = { color: '#e8ecf2e0', size: 140, density: 2, alpha: 0.85, type: 'splat', material: 2, elev: 0, eraseMatOnly: false, noWash: false, snowDepth: 0, snowSkirt: true };
    const hud = createBrushHUD({
      getParams: () => hudParams,
      setParams: (p) => { hudParams = { ...hudParams, ...p }; hud.refresh(); },
      getMode: () => 'paint',
      setMode: () => {},
      getCount: () => 0,
      onClear: () => {},
      onClearMaterial: () => {},
      onClose: () => {}
    });
    const r5Issues = scanHudForR5(hud.element);
    hud.destroy();
    assert(r5Issues.length === 0, `R5 HUD tooltip/badge violations: ${r5Issues.join('; ')}`);
    const brushSrc = readFileSync(path.join(rootDir, 'scripts/blood/brush.mts'), 'utf8');
    assert(!/ft \(L\$\{|ft · L\$\{/.test(brushSrc), 'brush.mts depth badge not localized');
  } finally { h.dispose(); }
});

addTest('T3-12', 3, 'F10xF8', ['BASE'], 'Dual-package Free (no Plus) vs Showstopper Plus graceful mode', () => {
  assert(freeSnowAvailableBeforePlus === false, `expected blood.snow.available === false before Plus loaded, got ${freeSnowAvailableBeforePlus}`);
  assert(freeHudSnowBtnDisplay === 'none', `expected snow HUD button hidden in Free mode, got display=${freeHudSnowBtnDisplay}`);
  assert(globalThis.showstopper?.blood?.snow?.available === true, 'expected blood.snow.available === true after Plus loaded');
});

/* ==================== TIER 4: REAL-WORLD SCENARIOS (6) ==================== */

addTest('T4-01', 4, 'F1..F10', ['M1', 'M2', 'M3'], 'Alpine Blizzard Ambush & Aftermath', () => {
  const h = createScenarioHarness({ width: 1200, height: 1200, weather: 'blizzard', withRenderer: true, withEvents: true, withAccumulator: true, renderScale: '1' });
  try {
    installRealWebpImageStub();
    BloodAtlas.preloadSnowAlbedo();
    h.scene.regions.push({
      id: 'tower',
      behaviors: [{ disabled: false, type: SNOW_BEHAVIOR_TYPE, system: { mode: 'none' } }],
      polygonTree: { testPoint: (p) => p.x >= 50 && p.x <= 300 && p.y >= 50 && p.y <= 300 }
    });
    h.accum._onRegionsChanged();
    const doorWall = { id: 'cabinDoor', door: 1, ds: 0, c: [300, 150, 300, 250], animation: { type: 'swing', direction: -1, strength: 1 } };
    canvas.walls.placeables = [{ document: doorWall }];
    h.advanceTime(12 * 3600);
    assert(h.store.stains.filter(s => s.m === 2 && s.x >= 50 && s.x <= 280 && s.y >= 50 && s.y <= 280).length === 0, 'watchtower interior must stay snow-free');
    // Ensure exterior doorway snow exists so swing sweep clears & piles a ridge deterministically
    h.store.add([h.store.createStain({ t: STAIN.SPLAT, x: 345, y: 200, s: 120, a: 0.9, c: '#e8ecf2e0', m: 2, lv: 3 })], { broadcast: false });
    const doorRes = sb.sweepDoorSnow(h.store, doorWall, { ds: 1 }, { prevDs: 0 });
    assert(doorRes.cleared > 0 && doorRes.piled >= 1, `cabin swing door must clear snow & pile ridge, got ${JSON.stringify(doorRes)}`);
    // Prepare combat snowdrifts at (550, 500) and (690, 500)
    const combatSnowUnderBlood = h.store.createStain({ t: STAIN.SPLAT, x: 690, y: 500, s: 160, a: 0.94, c: '#e8ecf2e0', m: 2, lv: 2 });
    h.store.add([
      h.store.createStain({ t: STAIN.SPLAT, x: 550, y: 500, s: 160, a: 0.94, c: '#e8ecf2e0', m: 2, lv: 4 }),
      combatSnowUnderBlood
    ], { broadcast: false });
    const scout = makeToken('scout', 250, 200, { fpStyle: 'boot' });
    const wolf = makeToken('wolf', 250, 220, { fpStyle: 'paw' });
    const goblin = makeToken('goblin', 550, 500, { actor: makeActor('gobA', { hp: 30, max: 30 }) });
    canvas.tokens.placeables.push(scout, wolf, goblin);
    Hooks.callAll('preUpdateToken', scout.document, { x: 500, y: 450 }, {});
    Hooks.callAll('preUpdateToken', wolf.document, { x: 520, y: 460 }, {});
    h.events._interactSnowOnDamage(goblin, 'fire', 0.8);
    goblin.document.x = 640;
    goblin.center = { x: 690, y: 500 };
    h.events.splat(goblin, { impact: 0.9 });
    const bloodStains = h.store.stains.filter(s => (Number(s.m) || 0) === 0);
    assert(bloodStains.length >= 1, 'combat blood should be recorded');
    const maxBloodId = Math.max(...bloodStains.map(s => s.i));
    h.advanceTime(8 * 3600);
    const combatSnow = h.store.stains.filter(s =>
      s.m === 2 && s.t !== STAIN.FOOTPRINT && s.t !== STAIN.SMEAR && Math.hypot(s.x - 690, s.y - 500) < 90
    );
    const stalePromoted = combatSnow.find(s => s.i === combatSnowUnderBlood.i && (s.lv ?? 2) > 2);
    assert(!stalePromoted,
      `8h blizzard promoted combatSnowUnderBlood in-place with stale ID ${combatSnowUnderBlood.i} <= ${maxBloodId} (lv=${stalePromoted?.lv})`);
    assert(combatSnow.some(s => s.i > maxBloodId),
      `8h blizzard after combat must bury blood with fresh snowId > ${maxBloodId}, got ${JSON.stringify(combatSnow.map(s => ({ i: s.i, lv: s.lv })))}`);
    assert(combatSnow.every(s => { const c = parseColor(s.c); return c && (c.r - c.b) <= 0; }),
      'snow covering combat blood must not be pink-washed');
    const snowBeforeThaw = h.store.snowCount(true);
    h.scene.weather = 'rain';
    Hooks.callAll('updateScene', h.scene, { weather: 'rain' });
    h.advanceTime(6 * 3600);
    const snowAfterThaw = h.store.snowCount(true);
    assert(snowAfterThaw < snowBeforeThaw, `rain thaw should reduce snow count (${snowAfterThaw} < ${snowBeforeThaw})`);
    let guard = 0;
    while (h.renderer._dirty.size && guard++ < 16) h.renderer.flush();
    assert(h.renderer.chunks.size >= 1, 'chunks rendered at scale=1.0');
    let peakPlateau = 0;
    for (const ch of h.renderer.chunks.values()) {
      const img = ch.canvas.getContext('2d').getImageData(0, 0, ch.canvas.width, ch.canvas.height).data;
      for (let i = 0; i < img.length; i += 16) {
        if (img[i + 3] < 220) continue;
        peakPlateau = Math.max(peakPlateau, img[i], img[i + 1], img[i + 2]);
      }
    }
    assert(peakPlateau > 120 && peakPlateau <= 232, `baked snow plateau RGB=${peakPlateau} exceeds <=232 headroom`);
  } finally { h.dispose(); }
});

addTest('T4-02', 4, 'F2xF4xF5', ['M2', 'M3'], 'Wizard Duel Over Deep Drifts (L1..L7)', () => {
  const h = createScenarioHarness({ withRenderer: true, withEvents: true, renderScale: '1' });
  try {
    installRealWebpImageStub();
    BloodAtlas.preloadSnowAlbedo();
    const stByLv = {};
    for (let lv = 1; lv <= 7; lv++) {
      const st = h.store.createStain({ t: STAIN.POOL, x: 200 + lv * 180, y: 400, s: 170, a: 0.94, c: '#e8ecf2e0', m: 2, lv });
      stByLv[lv] = st;
      h.store.add([st], { broadcast: false });
    }
    const freeze = sb.freezeSnowAt(h.store, 200 + 4 * 180, 400, 90, 0);
    assert(freeze && (freeze.lv ?? 1) >= 4, 'Cone of Cold over L4 must sit at lv >= 4');
    emitLog.length = 0;
    const mage = makeToken('mage', 200 + 3 * 180, 400, { actor: makeActor('mageA') });
    h.events._interactSnowOnDamage(mage, 'lightning', 0.85);
    const applyMsgs = emitLog.filter(m => m?.ns === 'blood:apply');
    const otherMsgs = emitLog.filter(m => m?.ns !== 'blood:apply');
    assert(applyMsgs.length === 1, `single-target lightning should batch into 1 blood:apply emit, got ${applyMsgs.length}`);
    assert(otherMsgs.length <= 1 && otherMsgs.every(m => m?.ns === 'blood:burst'),
      `unexpected non-apply socket emits during lightning: ${JSON.stringify(otherMsgs)}`);
    const blastN = sb.blastSnowAt(h.store, 200 + 5 * 180, 400, 110, 1.0, null, 0, { spawnBurst: false });
    assert(blastN >= 1, 'Thunderwave blast failed');
    h.events._applyAoESnowEffect(h.store, [{ x: 200 + 6 * 180, y: 400, r: 100 }], 'poison', 0);
    const l6AfterPoison = h.store.stains.find(s => s.i === stByLv[6].i);
    assert(l6AfterPoison && l6AfterPoison.lv === 5 && l6AfterPoison.c !== '#e8ecf2e0',
      `poison over L6 must slump to L5 with green tint, got ${JSON.stringify(l6AfterPoison)}`);
    const fell = makeToken('fell', 200 + 7 * 180, 400, { elev: 15 });
    Hooks.callAll('preUpdateToken', fell.document, { elevation: 0 }, {});
    assert(h.store.stains.some(s => s.m === 2 && s.t === STAIN.SMEAR && Math.hypot(s.x - (200 + 7 * 180), s.y - 400) < 100),
      'fall 15 -> 0 ft onto L7 drift must carve impact SMEAR dent');
    let guard = 0;
    while (h.renderer._dirty.size && guard++ < 16) h.renderer.flush();
    assert(h.renderer.chunks.size >= 1, 'duel chunks baked');
    let peakRgb = 0;
    for (const ch of h.renderer.chunks.values()) {
      const img = ch.canvas.getContext('2d').getImageData(0, 0, ch.canvas.width, ch.canvas.height).data;
      for (let i = 0; i < img.length; i += 16) {
        if (img[i + 3] < 220) continue;
        peakRgb = Math.max(peakRgb, img[i], img[i + 1], img[i + 2]);
      }
    }
    assert(peakRgb > 120 && peakRgb <= 232, `duel snow plateau RGB=${peakRgb} exceeds <=232 headroom`);
  } finally { h.dispose(); }
});

addTest('T4-03', 4, 'F8xF7xF6', ['M3'], 'Boundless Frozen Frontier Trek', () => {
  const h = createScenarioHarness({ width: 60000, height: 60000, weather: 'snow', withEvents: true, withAccumulator: true });
  try {
    globalThis.Boundless = {
      active: true,
      doorStates: new Map([['L0::20_20_0', 0]]),
      dynamicLights: new Map([
        ['hearth', { active: true, x: 10400, y: 10200, data: { x: 10400, y: 10200, bright: 160, color: '#ff7722', animation: { type: 'torch' } } }]
      ]),
      activeOverlays: new Map([['L0::cab', { roofMesh: { elevation: 20, x: 9800, y: 10000, width: 250, height: 250, anchor: { x: 0.5, y: 0.5 } } }]]),
      levelLayers: new Map([['L0', {
        simSectorPx: 500, simGrid: 120, level: { id: 'L0' },
        spec: { overlays: [] },
        chunkStreamer: { activeSectors: new Map([['20_20', { w: [], d: [[10050, 10000, 10150, 10000, 1, 0, 1, 'swing']], l: [] }]]) }
      }]])
    };
    canvas.level = { id: 'L0' };
    canvas.stage.pivot = { x: 10000, y: 10000 };
    const pc = makeToken('bpc', 10000, 10000, { level: 'L0', actor: makeActor('bpcA', { hasPlayerOwner: true }) });
    canvas.tokens.placeables = [pc];
    h.advanceTime(6 * 3600);
    const bubble1 = bnd.getBoundlessSnowBubble({ x0: 0, y0: 0, w: 60000, h: 60000 }, 100);
    assert(bubble1.w <= 4400 && bubble1.h <= 4400, 'bubble exceeds 4400x4400');
    const snowStains = h.store.stains.filter(s => s.m === 2);
    assert(snowStains.length > 0, 'Boundless 6h snowfall must accumulate snow inside bubble');
    assert(snowStains.every(s => s.x >= bubble1.x0 && s.x <= bubble1.x0 + bubble1.w && s.y >= bubble1.y0 && s.y <= bubble1.y0 + bubble1.h),
      'all Boundless snow must stay bounded inside bubble1');
    assert(snowStains.every(s => (Number(s.e) || 0) !== 0 || !(Math.abs(s.x - 9800) <= 125 && Math.abs(s.y - 10000) <= 125)),
      'ground (e=0) under Boundless roof L0::cab must stay snow-free');
    const wallDoc = bnd.resolveBoundlessDoorWallDoc('L0::20_20_0');
    assert(wallDoc !== null, 'expected Boundless virtual door resolved from chunkStreamer');
    canvas.stage.pivot = { x: 20000, y: 20000 };
    pc.document.x = 20000 - 50;
    pc.document.y = 20000 - 50;
    pc.center = { x: 20000, y: 20000 };
    const bubble2 = bnd.getBoundlessSnowBubble({ x0: 0, y0: 0, w: 60000, h: 60000 }, 100);
    assert(bubble2.x0 > bubble1.x0 && bubble2.x0 <= 20000 && bubble2.x0 + bubble2.w >= 20000,
      `panning 10000 px should shift snow bubble cleanly, got ${JSON.stringify(bubble2)}`);
  } finally { h.dispose(); }
});

addTest('T4-04', 4, 'F9xF3', ['M3'], 'Bleeding Scout & Water Wash Recovery', async () => {
  const h = createScenarioHarness({ withEvents: true });
  try {
    const actor = makeActor('bs44', { hp: 6, max: 50 });
    const tok = makeToken('bt44', 200, 300, { actor });
    const l3 = h.store.createStain({ t: STAIN.POOL, x: 400, y: 300, s: 320, a: 0.94, c: '#e8ecf2e0', m: 2, lv: 3 });
    const l1Clean = h.store.createStain({ t: STAIN.DROPLETS, x: 1000, y: 300, s: 180, a: 0.92, c: '#e8ecf2e0', m: 2, lv: 1 });
    h.store.add([l3, l1Clean], { broadcast: false });
    Hooks.callAll('preUpdateToken', tok.document, { x: 550, y: 250 }, {});
    assert(h.store.stains.some(s => (Number(s.m) || 0) === 0), 'bleeding sprint must leave blood stains in L3 snow');
    const l3After = h.store.stains.find(s => s.i === l3.i);
    assert(l3After && l3After.c === '#e8ecf2e0', `L3 drift should not pink-wash during bleeding trek, got ${l3After?.c}`);
    h.events.clearSoles(tok.id);
    await clearTokenBlood(tok);
    actor.system.attributes.hp.value = 50;
    tok.document.x = 880;
    const beforeClean = h.store.count;
    Hooks.callAll('preUpdateToken', tok.document, { x: 1080, y: 250 }, {});
    const cleanPrints = h.store.stains.slice(beforeClean).filter(s => s.t === STAIN.FOOTPRINT);
    assert(cleanPrints.length >= 2 && cleanPrints.every(p => { const c = parseColor(p.c); return c && c.b >= c.r; }),
      'post-wash L1 footprints must be clean snow');
  } finally { h.dispose(); }
});

addTest('T4-05', 4, 'F5xF6xF2', ['BASE'], 'Multi-Elevation Fort & Prop Siege', () => {
  const h = createScenarioHarness({ withRenderer: true, withEvents: true, renderScale: '1' });
  try {
    h.store.add([
      h.store.createStain({ t: STAIN.POOL, x: 400, y: 400, s: 260, a: 0.94, c: '#e8ecf2e0', m: 2, lv: 4, e: 0 }),
      h.store.createStain({ t: STAIN.POOL, x: 900, y: 400, s: 220, a: 0.92, c: '#e8ecf2e0', m: 2, lv: 2, e: 15 })
    ], { broadcast: false });
    Hooks.callAll('preUpdateTile', { id: 'siegeCart', x: 250, y: 300, width: 200, height: 200, elevation: 0, roof: false }, { x: 420 });
    const smearsBeforeTp = new Set(h.store.stains.filter(s => s.m === 2 && s.t === STAIN.SMEAR && (Number(s.e) || 0) === 0).map(s => s.i));
    assert(smearsBeforeTp.size >= 1, 'siegeCart drag must plow e=0 snow');
    const t = makeToken('fortT', 350, 400, { elev: 0 });
    Hooks.callAll('preUpdateToken', t.document, { x: 850, y: 350, elevation: 15 }, { teleport: true });
    const midTpSmears = h.store.stains.filter(s => s.m === 2 && s.t === STAIN.SMEAR && !smearsBeforeTp.has(s.i) && Math.hypot(s.x - 600, s.y - 375) < 120);
    assert(midTpSmears.length === 0, 'teleport e=0 -> e=15 must not carve mid-path e=0 snow');
    const gate = { id: 'portcullis', door: 1, ds: 0, c: [550, 350, 550, 450], animation: { type: 'ascend', direction: 1, strength: 1 } };
    const sw = sb.sweepDoorSnow(h.store, gate, { ds: 0 }, { prevDs: 1 });
    assert(sw.piled === 2, `portcullis close expected 2 ridges, got ${sw.piled}`);
    h.renderer.flush();
    assert(h.renderer._elevContainers.has(0) && h.renderer._elevContainers.has(15), 'both elevation containers active');
  } finally { h.dispose(); }
});

addTest('T4-06', 4, 'F10xF2xF9', ['M1', 'M3'], 'GM Live Painting, Undo & R5 UI Session', async () => {
  const h = createScenarioHarness({ withRenderer: true, locale: 'ru' });
  try {
    // Verify R5 across both EN/RU and HUD depth controls 0..7 in both locales
    const enLeaves = flattenLocaleLeaves(enJson);
    const ruLeaves = flattenLocaleLeaves(ruJson);
    assert(enLeaves.size === ruLeaves.size, 'EN/RU key count mismatch');
    for (const [k, v] of [...enLeaves.entries(), ...ruLeaves.entries()]) {
      assert(!/[—–:]/.test(v), `R5 punctuation violation (${k}): ${v}`);
      assert(!/\(\d+\)|\[\d+\]/.test(v), `R5 counter violation (${k}): ${v}`);
    }
    for (const loc of ['en', 'ru']) {
      activeLocaleJson = loc === 'ru' ? ruJson : enJson;
      let hp = { color: '#e8ecf2e0', size: 120, density: 2, alpha: 0.85, type: 'splat', material: 2, elev: 0, eraseMatOnly: false, noWash: false, snowDepth: 6, snowSkirt: true };
      const hud = createBrushHUD({
        getParams: () => hp,
        setParams: (p) => { hp = { ...hp, ...p }; hud.refresh(); },
        getMode: () => 'paint',
        setMode: () => {},
        getCount: () => 0,
        onClear: () => {},
        onClearMaterial: () => {},
        onClose: () => {}
      });
      const r5 = scanHudForR5(hud.element);
      hud.destroy();
      assert(r5.length === 0, `${loc} HUD R5 violations: ${r5.join('; ')}`);
    }
    activeLocaleJson = ruJson;
    const brush = new BloodBrush(() => h.store, () => h.renderer);
    brush._setParams({ material: 2, snowDepth: 6, size: 160 });
    brush._stroke = { defs: [], moved: true };
    brush._stamp(400, 400, null);
    brush._commitPending();
    assert(h.store.snowCount(true) >= 1, 'brush painted L6 snow');
    undoLastBloodOp();
    assert(h.store.snowCount(true) === 0, 'Ctrl+Z undo restored clean scene');
    brush._stroke = { defs: [], moved: true };
    brush._stamp(400, 400, null);
    brush._commitPending();
    await h.store.flush();
    assert(h.scene.flags.showstopper.blood?.v === 2, 'v2 flag buckets persisted cleanly');
  } finally { h.dispose(); }
});

/* ==================== TIER 5: ADVERSARIAL HARDENING (6) ==================== */

addTest('T5-01', 5, 'F3xF2', ['M2', 'M3'], 'Multi-level legacy lvl-less snow + lvl-tagged neighbor carve parity (walk/drag/jump)', () => {
  const h = createScenarioHarness({ withRenderer: true, withEvents: true, renderScale: '1' });
  try {
    const lvl1 = { id: 'lvl1', elevation: { bottom: 0, top: 10 }, visibility: { levels: new Set(['lvl1']) } };
    const lvl2 = { id: 'lvl2', elevation: { bottom: 10, top: 20 }, visibility: { levels: new Set(['lvl2']) } };
    h.scene.levels = new Map([['lvl1', lvl1], ['lvl2', lvl2]]);
    canvas.level = lvl1;
    const ground = h.store.createStain({ t: STAIN.POOL, x: 300, y: 300, s: 180, a: 0.94, c: '#e8ecf2e0', m: 2, lv: 3, e: 0 });
    const neighbor = h.store.createStain({ t: STAIN.POOL, x: 350, y: 300, s: 120, a: 0.92, c: '#e8ecf2e0', m: 2, lv: 3, e: 0, lvl: 'lvl1' });
    h.store.add([ground, neighbor], { broadcast: false });
    let guard = 0;
    while (h.renderer._dirty.size && guard++ < 16) h.renderer.flush();
    const ch00 = h.renderer.chunks.get('0|0,0');
    assert(ch00, 'expected legacy chunk 0|0,0');
    const countOpaque = (ch) => {
      const d = ch.canvas.getContext('2d').getImageData(280, 280, 40, 40).data;
      let n = 0;
      for (let i = 3; i < d.length; i += 4) if (d[i] >= 200) n++;
      return n;
    };
    const beforeOpaque = countOpaque(ch00);
    assert(beforeOpaque === 1600, `expected 1600 opaque center pixels before carving, got ${beforeOpaque}`);

    const idsBefore = new Set(h.store.stains.map(s => s.i));
    const tokWalk = makeToken('t51w', 240, 285, { fpStyle: 'boot', level: 'lvl1' });
    Hooks.callAll('preUpdateToken', tokWalk.document, { x: 255, y: 235 }, {});
    const tokDrag = makeToken('t51d', 240, 302, { fpStyle: 'boot', level: 'lvl1', movementAction: 'crawl' });
    Hooks.callAll('preUpdateToken', tokDrag.document, { x: 255, y: 252 }, {});
    const tokJump = makeToken('t51j', 180, 315, { fpStyle: 'boot', level: 'lvl1' });
    Hooks.callAll('preUpdateToken', tokJump.document, { x: 250, y: 265 }, { jump: true });

    for (const d of h.renderer._deferred) d.due = 0;
    h.renderer._tickClock();
    h.renderer._fading.clear();
    guard = 0;
    while (h.renderer._dirty.size && guard++ < 16) h.renderer.flush();

    const carves = h.store.stains.filter(s => !idsBefore.has(s.i) && s.m === 2 && (s.t === STAIN.SMEAR || s.t === STAIN.FOOTPRINT));
    assert(carves.length >= 4, `expected >= 4 carves from walk/drag/jump, got ${carves.length}`);
    const badSplit = carves.filter(c => Boolean(c.lvl) && Math.hypot(c.x - 300, c.y - 300) <= 50);
    assert(badSplit.length === 0, `legacy lvl-less ground carves must have !c.lvl, got ${JSON.stringify(badSplit)}`);
    assert(!h.renderer._carveMembers.get('0|0,0|lvl1')?.size, 'expected 0 orphan carves in 0|0,0|lvl1');
    const afterOpaque = countOpaque(ch00);
    assert(afterOpaque < beforeOpaque, `expected 0|0,0 opaque pixels to drop below ${beforeOpaque}, got ${afterOpaque}`);

    // Foreign lvl2 neighbor when canvas.level === null must not contaminate lvl-less ground carves
    canvas.level = null;
    const foreign = h.store.createStain({ t: STAIN.POOL, x: 400, y: 500, s: 120, a: 0.92, c: '#e8ecf2e0', m: 2, lv: 3, e: 0, lvl: 'lvl2' });
    const legacy2 = h.store.createStain({ t: STAIN.POOL, x: 300, y: 500, s: 180, a: 0.94, c: '#e8ecf2e0', m: 2, lv: 3, e: 0 });
    h.store.add([legacy2, foreign], { broadcast: false });
    const idsBefore2 = new Set(h.store.stains.map(s => s.i));
    const tokNull = makeToken('t51n', 240, 500, { fpStyle: 'boot' });
    Hooks.callAll('preUpdateToken', tokNull.document, { x: 255, y: 450 }, {});
    const carvesNull = h.store.stains.filter(s => !idsBefore2.has(s.i) && s.m === 2 && (s.t === STAIN.SMEAR || s.t === STAIN.FOOTPRINT));
    assert(carvesNull.length >= 1 && carvesNull.every(c => !c.lvl),
      `canvas.level=null carves on lvl-less ground must stay lvl-less, got ${JSON.stringify(carvesNull)}`);
  } finally { h.dispose(); }
});

addTest('T5-02', 5, 'F7xF9', ['M3'], 'BloodStore.snowCount() cache parity across all mutation paths', async () => {
  const h = createScenarioHarness({ width: 800, height: 800, weather: 'snow', withEvents: true, withAccumulator: true });
  try {
    const assertCacheParity = (label, store = h.store) => {
      const expectNoFp = store.stains.filter(s => s.m === 2 && s.t !== STAIN.FOOTPRINT).length;
      const expectAll = store.stains.filter(s => s.m === 2).length;
      assert(store.snowCount(false) === expectNoFp, `${label}: snowCount(false)=${store.snowCount(false)} !== ${expectNoFp}`);
      assert(store.snowCount(true) === expectAll, `${label}: snowCount(true)=${store.snowCount(true)} !== ${expectAll}`);
    };
    assertCacheParity('init');
    const s1 = h.store.createStain({ t: STAIN.POOL, x: 200, y: 200, s: 140, a: 0.9, c: '#e8ecf2e0', m: 2, lv: 2 });
    const s2 = h.store.createStain({ t: STAIN.DROPLETS, x: 400, y: 400, s: 140, a: 0.9, c: '#e8ecf2e0', m: 2, lv: 1 });
    const b1 = h.store.createStain({ t: STAIN.POOL, x: 600, y: 200, s: 120, a: 0.95, c: '#a51414d8' });
    h.store.add([s1, s2, b1], { broadcast: false });
    h.store.add([s1], { broadcast: false }); // duplicate ID
    assertCacheParity('add+dup');
    h.advanceTime(1800);
    assertCacheParity('snow-1800s');
    h.advanceTime(3600);
    assertCacheParity('snow-5400s');
    const tok = makeToken('t52', 180, 200, { fpStyle: 'boot' });
    Hooks.callAll('preUpdateToken', tok.document, { x: 380, y: 350 }, {});
    assertCacheParity('footprints-walk');
    const extra = h.store.createStain({ t: STAIN.SPLAT, x: 500, y: 500, s: 100, a: 0.9, c: '#e8ecf2e0', m: 2, lv: 3 });
    h.store.applyBatch({
      add: [extra],
      replace: [
        { ...b1, m: 2, lv: 1, c: '#e8ecf2e0' },
        { ...s1, t: STAIN.FOOTPRINT }
      ],
      remove: [s2.i]
    });
    assertCacheParity('applyBatch-cross-mat-type');
    const remAdd = h.store.createStain({ t: STAIN.POOL, x: 300, y: 600, s: 110, a: 0.9, c: '#e8ecf2e0', m: 2, lv: 2 });
    h.store.applyRemote({ add: [remAdd], replace: [{ ...extra, m: 0, c: '#a51414ff' }], removeIds: [b1.i] });
    assertCacheParity('applyRemote');
    h.store.reconcile({ stains: [remAdd, { ...s1, t: STAIN.POOL }], nextId: h.store.nextId });
    assertCacheParity('reconcile');
    await h.store.flush();
    const reloaded = new BloodStore(h.scene);
    reloaded.load();
    try {
      assertCacheParity('flush+load', reloaded);
    } finally {
      reloaded.destroy();
    }
    h.scene.regions.push({
      id: 'r52-clear',
      behaviors: [{ disabled: false, type: SNOW_BEHAVIOR_TYPE, system: { mode: 'clearing' } }],
      polygonTree: { testPoint: (p) => p.x >= 0 && p.x <= 800 && p.y >= 0 && p.y <= 800 }
    });
    h.accum._onRegionsChanged();
    h.accum._clearingSweep(h.store);
    assertCacheParity('clearingSweep');
    h.scene.weather = 'rain';
    Hooks.callAll('updateScene', h.scene, { weather: 'rain' });
    h.advanceTime(7200);
    assertCacheParity('thawSweep');
    h.store.clear();
    assertCacheParity('clear');
  } finally { h.dispose(); }
});

addTest('T5-03', 5, 'F7', ['BASE', 'M3'], 'SnowZone overlapping priority (none > clearing > trampled) + levels filter', () => {
  const h = createScenarioHarness({ width: 1000, height: 1000, weather: 'snow', withAccumulator: true });
  try {
    const lvl1 = { id: 'lvl1', elevation: { bottom: 0, top: 10 }, visibility: { levels: new Set(['lvl1']) } };
    const lvl2 = { id: 'lvl2', elevation: { bottom: 10, top: 20 }, visibility: { levels: new Set(['lvl2']) } };
    h.scene.levels = new Map([['lvl1', lvl1], ['lvl2', lvl2]]);
    canvas.level = lvl1;
    const box = (x0, y0, x1, y1) => ({ testPoint: (p) => p.x >= x0 && p.x <= x1 && p.y >= y0 && p.y <= y1 });
    h.scene.regions.push(
      { id: 'z-snow', behaviors: [{ disabled: false, type: SNOW_BEHAVIOR_TYPE, system: { mode: 'snow' } }], polygonTree: box(100, 100, 900, 900) },
      { id: 'z-tramp', behaviors: [{ disabled: false, type: SNOW_BEHAVIOR_TYPE, system: { mode: 'trampled' } }], polygonTree: box(200, 200, 800, 800) },
      { id: 'z-clear', behaviors: [{ disabled: false, type: SNOW_BEHAVIOR_TYPE, system: { mode: 'clearing' } }], polygonTree: box(300, 300, 700, 700) },
      { id: 'z-none', behaviors: [{ disabled: false, type: SNOW_BEHAVIOR_TYPE, system: { mode: 'none' } }], polygonTree: box(400, 400, 550, 550) },
      { id: 'z-none-lvl2', levels: ['lvl2'], includedInLevel: (id) => id === 'lvl2', behaviors: [{ disabled: false, type: SNOW_BEHAVIOR_TYPE, system: { mode: 'none' } }], polygonTree: box(120, 120, 180, 180) }
    );
    h.accum._onRegionsChanged();
    assert(h.accum._modeAt(450, 450) === 'none', `expected none inside overlap, got ${h.accum._modeAt(450, 450)}`);
    assert(h.accum._modeAt(350, 350) === 'clearing', `expected clearing > trampled, got ${h.accum._modeAt(350, 350)}`);
    assert(h.accum._modeAt(250, 250) === 'trampled', `expected trampled, got ${h.accum._modeAt(250, 250)}`);
    assert(h.accum._modeAt(150, 150, 'lvl1') === null, `lvl2-only none zone must not block lvl1, got ${h.accum._modeAt(150, 150, 'lvl1')}`);
    assert(h.accum._modeAt(150, 150, 'lvl2') === 'none', `lvl2-only none zone must block lvl2, got ${h.accum._modeAt(150, 150, 'lvl2')}`);
    h.advanceTime(3600);
    h.accum._clearingSweep(h.store);
    const leakedNone = h.store.stains.filter(s => s.m === 2 && s.x >= 400 && s.x <= 550 && s.y >= 400 && s.y <= 550);
    assert(leakedNone.length === 0, `expected 0 snow stains inside none zone, got ${leakedNone.length}`);
    const leakedClearing = h.store.stains.filter(s => s.m === 2 && s.t !== STAIN.FOOTPRINT && s.x >= 300 && s.x <= 700 && s.y >= 300 && s.y <= 700);
    assert(leakedClearing.length === 0, `clearing must override trampled across [300..700], got ${leakedClearing.length}`);
  } finally { h.dispose(); }
});

addTest('T5-04', 5, 'F2xF9', ['M2'], '(1024, 1024) corner seam + strict padNW canMelt pool parity at scale=1 and scale=0.5', () => {
  for (const sc of ['1', '0.5']) {
    const h = createScenarioHarness({ withRenderer: true, renderScale: sc });
    try {
      installRealWebpImageStub();
      BloodAtlas.preloadSnowAlbedo();
      h.store.add([h.store.createStain({ t: STAIN.POOL, x: 1024, y: 1024, s: 240, a: 0.95, c: '#e8ecf2e0', m: 2, lv: 7 })], { broadcast: false });
      let guard = 0;
      while (h.renderer._dirty.size && guard++ < 24) h.renderer.flush();
      const pool = h.store.createStain({ t: STAIN.POOL, x: 950, y: 950, s: 80, a: 0.95, c: '#a51414ff' });
      h.store.add([pool], { broadcast: false });
      guard = 0;
      while (h.renderer._dirty.size && guard++ < 24) h.renderer.flush();
      assert(h.renderer._members.get('0|1,1')?.has(pool) === true, `scale=${sc}: 0|1,1 _members must index padNW pool`);
      const scaleNum = Number(sc);
      const uPx = Math.round(1024 * scaleNum);
      const uCv = new FakeCanvas(uPx, uPx);
      const uCtx = uCv.getContext('2d');
      const all = [...h.store.stains].sort((a, b) => a.i - b.i);
      uCtx.setTransform(scaleNum, 0, 0, scaleNum, -512 * scaleNum, -512 * scaleNum);
      h.renderer._renderBaseMembersLayered(uCtx, all, null, { x0: 512, y0: 512, x1: 1536, y1: 1536 }, null, null, 512, 512);
      const halfW = Math.round(200 * scaleNum);
      const cOff0 = Math.round(824 * scaleNum);
      const uOff0 = Math.round((824 - 512) * scaleNum);
      const uOff1 = Math.round((1024 - 512) * scaleNum);
      const quads = [
        ['0|0,0', cOff0, cOff0, uOff0, uOff0],
        ['0|1,0', 0, cOff0, uOff1, uOff0],
        ['0|0,1', cOff0, 0, uOff0, uOff1],
        ['0|1,1', 0, 0, uOff1, uOff1]
      ];
      let maxDiff = 0;
      let diffGt2 = 0;
      for (const [k, cx0, cy0, ux0, uy0] of quads) {
        const ch = h.renderer.chunks.get(k);
        assert(ch, `scale=${sc}: missing chunk ${k}`);
        const dCh = ch.canvas.getContext('2d').getImageData(cx0, cy0, halfW, halfW).data;
        const dU = uCtx.getImageData(ux0, uy0, halfW, halfW).data;
        for (let i = 0; i < dCh.length; i++) {
          const d = Math.abs(dCh[i] - dU[i]);
          if (d > maxDiff) maxDiff = d;
          if (d > 2) diffGt2++;
        }
      }
      assert(maxDiff === 0 && diffGt2 === 0, `scale=${sc}: (1024,1024)+padNW parity failed maxDiff=${maxDiff} diffGt2=${diffGt2}`);
    } finally { h.dispose(); }
  }
});

addTest('T5-05', 5, 'F4xF9xF2', ['M2', 'M3'], 'freezeSnowAt { level } vs positional levelId parity + bloodUnderFrost & L1 footprints-only', () => {
  const h = createScenarioHarness({ withRenderer: true, withEvents: true, renderScale: '1' });
  try {
    const lvl1 = { id: 'lvl1', elevation: { bottom: 0, top: 10 }, visibility: { levels: new Set(['lvl1']) } };
    const lvl2 = { id: 'lvl2', elevation: { bottom: 10, top: 20 }, visibility: { levels: new Set(['lvl2']) } };
    h.scene.levels = new Map([['lvl1', lvl1], ['lvl2', lvl2]]);
    canvas.level = lvl1;

    const gPos = sb.freezeSnowAt(h.store, 300, 300, 90, 0, 'lvl1');
    const gObj = sb.freezeSnowAt(h.store, 700, 300, 90, 0, { level: 'lvl1' });
    const gObjDefault = sb.freezeSnowAt(h.store, 900, 300, 90, 0.9, { surface: 0 });
    const gNoApply = sb.freezeSnowAt(h.store, 500, 300, 90, 0, { level: 'lvl2', apply: false });
    assert(gPos?.lvl === 'lvl1', `positional freezeSnowAt lvl mismatch: ${gPos?.lvl}`);
    assert(gObj?.lvl === 'lvl1', `{ level } freezeSnowAt lvl mismatch: ${gObj?.lvl}`);
    assert(gObjDefault?.lvl === 'lvl1', `{ surface } freezeSnowAt active level fallback mismatch: ${gObjDefault?.lvl}`);
    assert(gNoApply?.lvl === 'lvl2' && !h.store.stains.some(s => s.i === gNoApply.i), 'apply:false must return lvl2 glaze without adding');

    h.store.clear();
    h.scene.levels = null;
    canvas.level = null;
    const blood = h.store.createStain({ t: STAIN.POOL, x: 400, y: 400, s: 100, a: 0.95, c: '#a51414d8' });
    const frostCover = h.store.createStain({ t: STAIN.POOL, x: 400, y: 400, s: 180, a: 0.95, c: '#e8ecf2e0', m: 2, lv: 4 });
    const l1Strip = h.store.createStain({ t: STAIN.DROPLETS, x: 400, y: 700, s: 160, a: 0.92, c: '#e8ecf2e0', m: 2, lv: 1 });
    h.store.add([blood, frostCover, l1Strip], { broadcast: false });
    const tok = makeToken('t55', 320, 700, { fpStyle: 'boot' });
    Hooks.callAll('preUpdateToken', tok.document, { x: 420, y: 650 }, {});
    let guard = 0;
    while (h.renderer._dirty.size && guard++ < 16) h.renderer.flush();
    const ch = h.renderer.chunks.get('0|0,0');
    assert(ch, 'expected chunk 0|0,0');
    const buriedData = ch.canvas.getContext('2d').getImageData(370, 370, 60, 60).data;
    let underBloodRedPx = 0;
    for (let i = 0; i < buriedData.length; i += 4) {
      if (buriedData[i + 3] >= 120 && buriedData[i] > buriedData[i + 2] + 35) underBloodRedPx++;
    }
    assert(underBloodRedPx === 0, `snowId > blood.i must bury blood completely, got ${underBloodRedPx} red px`);
    const l1Fp = h.store.stains.filter(s => s.m === 2 && s.t === STAIN.FOOTPRINT && s.y > 600);
    const l1Smear = h.store.stains.filter(s => s.m === 2 && s.t === STAIN.SMEAR && s.y > 600);
    assert(l1Fp.length > 0 && l1Smear.length === 0, `L1 walk must yield FOOTPRINT>0 and SMEAR===0, got fp=${l1Fp.length}, smear=${l1Smear.length}`);
  } finally { h.dispose(); }
});

addTest('T5-06', 5, 'F1xF2', ['M2'], 'Multi-light saturation ceiling boundary check on baked L4..L7 snow', () => {
  const h = createScenarioHarness({ withRenderer: true, renderScale: '1' });
  try {
    installRealWebpImageStub();
    BloodAtlas.preloadSnowAlbedo();
    h.store.add([
      h.store.createStain({ t: STAIN.POOL, x: 300, y: 300, s: 180, a: 0.94, c: '#e8ecf2e0', m: 2, lv: 4 }),
      h.store.createStain({ t: STAIN.POOL, x: 700, y: 300, s: 220, a: 0.96, c: '#e8ecf2e0', m: 2, lv: 7 })
    ], { broadcast: false });
    let guard = 0;
    while (h.renderer._dirty.size && guard++ < 16) h.renderer.flush();
    const ch = h.renderer.chunks.get('0|0,0');
    assert(ch, 'expected chunk 0|0,0');
    const measureMaxRgb = (cx, cy) => {
      const d = ch.canvas.getContext('2d').getImageData(cx - 40, cy - 40, 80, 80).data;
      let peak = 0;
      for (let i = 0; i < d.length; i += 4) {
        if (d[i + 3] < 200) continue;
        peak = Math.max(peak, d[i], d[i + 1], d[i + 2]);
      }
      return peak;
    };
    const l4Peak = measureMaxRgb(300, 300);
    const l7Peak = measureMaxRgb(700, 300);
    const peak = Math.max(l4Peak, l7Peak);
    assert(peak > 180 && peak <= 226, `baked L4..L7 snow plateau peak must sit in (180..226], got L4=${l4Peak}, L7=${l7Peak}`);
    assert(peak <= 232, `baked snow plateau peak must stay within <= 232 Foundry lighting headroom, got ${peak}`);
  } finally { h.dispose(); }
});

/* --------------------------- Runner & Reporting --------------------------- */

const selected = tests.filter(t => {
  if (filterTier !== null && t.tier !== filterTier) return false;
  if (filterTag !== null && !t.tags.includes(filterTag)) return false;
  return true;
});

const results = [];
for (const t of selected) {
  try {
    await t.fn();
    results.push({ id: t.id, tier: t.tier, area: t.area, tags: t.tags, name: t.name, status: 'PASS', error: null });
  } catch (err) {
    results.push({ id: t.id, tier: t.tier, area: t.area, tags: t.tags, name: t.name, status: 'FAIL', error: err?.message ?? String(err) });
  }
}

const passed = results.filter(r => r.status === 'PASS').length;
const failed = results.filter(r => r.status === 'FAIL').length;

const byTier = {};
const byTag = {};
const byArea = {};
for (const r of results) {
  const tk = `T${r.tier}`;
  (byTier[tk] ??= { pass: 0, fail: 0 })[r.status === 'PASS' ? 'pass' : 'fail']++;
  for (const tg of r.tags) (byTag[tg] ??= { pass: 0, fail: 0 })[r.status === 'PASS' ? 'pass' : 'fail']++;
  (byArea[r.area] ??= { pass: 0, fail: 0 })[r.status === 'PASS' ? 'pass' : 'fail']++;
}

if (jsonMode) {
  console.log(JSON.stringify({
    summary: { total: results.length, passed, failed },
    byTier,
    byTag,
    byArea,
    results
  }, null, 2));
} else {
  for (const r of results) {
    const tagStr = r.tags.map(x => `[${x}]`).join('');
    if (r.status === 'PASS') console.log(`PASS ${r.id} (T${r.tier} ${r.area}) ${tagStr} ${r.name}`);
    else console.log(`FAIL ${r.id} (T${r.tier} ${r.area}) ${tagStr} ${r.name} -> ${r.error}`);
  }
  console.log(`\nSummary: ${passed}/${results.length} PASS, ${failed} FAIL`);
  console.log('By Tier:', JSON.stringify(byTier));
  console.log('By Tag :', JSON.stringify(byTag));
}

process.exit(failed > 0 ? 1 : 0);
