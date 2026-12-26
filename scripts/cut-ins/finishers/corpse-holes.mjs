/**
 * Persistent through-body bullet/arrow holes renderer for `aftermath = 'corpse'` finishers.
 *
 * Stores normalized hole geometry on `token.document.flags.showstopper.corpseDamage` and
 * attaches a lightweight PIXI v7 GLSL `CorpseHolesFilter` to `token.mesh.filters` so holes
 * carve genuine transparent cutouts through the live token (showing the Foundry map canvas
 * underneath), track rotation/drag/zoom/pan/screen-edge-clip with sub-pixel accuracy,
 * survive F5 reloads, replicate identically on all clients, and clear automatically when
 * the creature is healed back above 0 HP (or via `showstopper.finishers.clearCorpse`).
 */
import { MODULE_ID } from '../../config.mjs';
import { isRingToken, tokenTextureScale } from '../../general/token-ring.mjs';
export const MAX_CORPSE_HOLES = 16;
export const CORPSE_DAMAGE_FLAG = 'corpseDamage';
/**
 * Returns canonical world-space reference dimensions `(w, h)` for normalizing hole
 * coordinates on a token. Stable across reloads, rotations, and Dynamic Token Ring frames.
 */
export function getTokenCorpseDimensions(token) {
    const baked = _bakedStates?.get?.(token);
    if (baked && token?.mesh?.texture === baked.rt) {
        return { w: baked.origDimsW, h: baked.origDimsH };
    }
    const grid = Number(canvas?.grid?.size) || 100;
    const doc = token?.document;
    const baseW = Math.max(8, Number(token?.w)
        || ((Math.abs(Number(doc?.width) || 0)) * grid)
        || Number(token?.bounds?.width)
        || grid);
    const baseH = Math.max(8, Number(token?.h)
        || ((Math.abs(Number(doc?.height) || 0)) * grid)
        || Number(token?.bounds?.height)
        || grid);
    if (isRingToken(doc)) {
        const ts = Math.max(0.1, Number(tokenTextureScale(doc)) || 1);
        return { w: baseW * ts, h: baseH * ts };
    }
    const mw = Math.abs(Number(token?.mesh?.width) || 0);
    const mh = Math.abs(Number(token?.mesh?.height) || 0);
    if (mw >= 8 && mh >= 8) {
        return { w: mw, h: mh };
    }
    const sx = Math.abs(Number(doc?.texture?.scaleX) || 1);
    const sy = Math.abs(Number(doc?.texture?.scaleY) || 1);
    return { w: baseW * sx, h: baseH * sy };
}
function unpackRgb(colorInt, out, offset) {
    const c = Number.isFinite(colorInt) ? (colorInt >>> 0) : 0;
    out[offset] = ((c >> 16) & 255) / 255;
    out[offset + 1] = ((c >> 8) & 255) / 255;
    out[offset + 2] = (c & 255) / 255;
}
const CORPSE_HOLES_FRAG = `
precision highp float;

varying vec2 vTextureCoord;
uniform sampler2D uSampler;
uniform vec4 inputClamp;

uniform vec2 uInputSize;
uniform vec2 uInputOffset;
uniform vec2 uScreenCenter;
uniform vec4 uScreenToNorm;
uniform vec2 uAspect;

uniform vec3 uCorpseTint;
uniform int uHoleCount;
uniform vec4 uHoleGeom[${MAX_CORPSE_HOLES}];
uniform vec4 uHoleMeta[${MAX_CORPSE_HOLES}];
uniform vec3 uHoleDark[${MAX_CORPSE_HOLES}];
uniform vec3 uHoleBase[${MAX_CORPSE_HOLES}];

float seededUnit(float s) {
  float x = sin(s * 12.9898 + 78.233) * 43758.5453;
  return fract(x);
}

// 12-vertex polar jagged contour matching traceJaggedCircle() in ranged-body.mts
float jaggedRadiusScale(float angle, float jag, float seed) {
  const float TWO_PI = 6.28318530718;
  float a = mod(angle + TWO_PI, TWO_PI);
  float f = (a / TWO_PI) * 12.0;
  float i0 = floor(f);
  float i1 = mod(i0 + 1.0, 12.0);
  float t = fract(f);
  float j0 = 1.0 + (seededUnit(seed + i0 * 3.17) - 0.5) * 2.0 * jag;
  float j1 = 1.0 + (seededUnit(seed + i1 * 3.17) - 0.5) * 2.0 * jag;
  return mix(j0, j1, t);
}

void main() {
  vec4 src = texture2D(uSampler, clamp(vTextureCoord, inputClamp.xy, inputClamp.zw));
  if (src.a <= 0.001) {
    gl_FragColor = vec4(0.0);
    return;
  }

  vec3 straight = clamp((src.rgb / max(src.a, 0.001)) * uCorpseTint, 0.0, 1.0);

  if (uHoleCount <= 0) {
    gl_FragColor = vec4(straight * src.a, src.a);
    return;
  }

  vec2 screenPx = vTextureCoord * uInputSize + uInputOffset;
  vec2 ds = screenPx - uScreenCenter;
  vec2 localNorm = vec2(
    uScreenToNorm.x * ds.x + uScreenToNorm.y * ds.y,
    uScreenToNorm.z * ds.x + uScreenToNorm.w * ds.y
  );

  float minD = 9999.0;
  vec3 col = straight;

  for (int i = 0; i < ${MAX_CORPSE_HOLES}; i++) {
    if (i >= uHoleCount) break;
    vec4 geom = uHoleGeom[i];
    vec4 meta = uHoleMeta[i];
    float r = max(0.002, geom.z);
    vec2 diff = (localNorm - geom.xy) * uAspect;
    float dist = length(diff);

    // Quick reject pixels well outside scorch halo
    if (dist > r * 2.35) continue;

    // Guard atan(0.0, 0.0) which is undefined (can yield NaN on ANGLE/WebGL1)
    if (dist < 1e-5) {
      minD = 0.0;
      continue;
    }

    float ang = atan(diff.y, diff.x);
    float jag = clamp(geom.w, 0.0, 0.55);
    float scale = jaggedRadiusScale(ang, jag, meta.x);
    float d = dist / max(0.0005, r * scale);
    minD = min(minD, d);

    if (src.a > 0.04 && d >= 0.96 && d < 1.85) {
      bool isBloodless = meta.z > 0.5;
      bool hasScorch = meta.y > 0.5 || isBloodless;

      // 1) Scorch / powder-burn halo (matching Canvas2D radial gradient in carveOneHole)
      if (hasScorch) {
        float scorchMax = isBloodless ? 1.82 : 1.72;
        if (d < scorchMax) {
          float k = clamp((d - 0.96) / (scorchMax - 0.96), 0.0, 1.0);
          float w = (1.0 - k) * (1.0 - k) * (isBloodless ? 0.78 : 0.72);
          vec3 scorchCol = isBloodless ? vec3(0.09, 0.13, 0.20) : vec3(0.09, 0.04, 0.05);
          col = mix(col, scorchCol, w);
        }
      }

      // 2) Torn dark-crimson wound rim (or scorched steel dent rim when bloodDisabled)
      if (d < 1.38) {
        float outerW = (1.0 - smoothstep(1.06, 1.38, d)) * 0.92;
        vec3 outerCol = isBloodless ? vec3(0.392, 0.455, 0.545) : uHoleDark[i];
        col = mix(col, outerCol, outerW);

        float innerW = (1.0 - smoothstep(1.00, 1.16, d)) * 0.88;
        vec3 innerCol = isBloodless ? vec3(0.796, 0.835, 0.882) : uHoleBase[i];
        col = mix(col, innerCol, innerW);
      }
    }
  }

  // Carve genuine transparent cutout inside every hole
  if (minD < 0.95) {
    gl_FragColor = vec4(0.0);
    return;
  }

  float edgeAlpha = smoothstep(0.95, 1.03, minD);
  float outA = src.a * edgeAlpha;
  gl_FragColor = vec4(col * outA, outA);
}
`;
let _CorpseHolesFilterClass = null;
export function getCorpseHolesFilterClass() {
    if (_CorpseHolesFilterClass)
        return _CorpseHolesFilterClass;
    class CorpseHolesFilter extends PIXI.Filter {
        constructor(token, damage) {
            super(undefined, CORPSE_HOLES_FRAG, {
                uInputSize: new Float32Array([1, 1]),
                uInputOffset: new Float32Array([0, 0]),
                uScreenCenter: new Float32Array([0, 0]),
                uScreenToNorm: new Float32Array([1, 0, 0, 1]),
                uAspect: new Float32Array([1, 1]),
                uCorpseTint: new Float32Array([1, 1, 1]),
                uHoleCount: 0,
                uHoleGeom: new Float32Array(MAX_CORPSE_HOLES * 4),
                uHoleMeta: new Float32Array(MAX_CORPSE_HOLES * 4),
                uHoleDark: new Float32Array(MAX_CORPSE_HOLES * 3),
                uHoleBase: new Float32Array(MAX_CORPSE_HOLES * 3)
            });
            this.tokenRef = token;
            this._holeCount = 0;
            this.__ssCorpseHolesFilter = true;
            this.padding = 0;
            const res = canvas?.app?.renderer?.resolution;
            if (res)
                this.resolution = res;
            if (damage)
                this.setDamage(damage);
        }
        setDamage(damage) {
            const u = this.uniforms;
            if (!u)
                return;
            const holes = Array.isArray(damage?.holes) ? damage.holes : [];
            const count = Math.min(MAX_CORPSE_HOLES, holes.length);
            this._holeCount = count;
            u.uHoleCount = count;
            const tintInt = typeof damage?.tint === 'number' && Number.isFinite(damage.tint)
                ? damage.tint
                : 0xffffff;
            unpackRgb(tintInt, u.uCorpseTint, 0);
            for (let i = 0; i < count; i++) {
                const h = holes[i] ?? {};
                const g4 = i * 4;
                const c3 = i * 3;
                u.uHoleGeom[g4] = Number(h.nx) || 0;
                u.uHoleGeom[g4 + 1] = Number(h.ny) || 0;
                u.uHoleGeom[g4 + 2] = Math.max(0.005, Number(h.nr) || 0.05);
                u.uHoleGeom[g4 + 3] = Math.max(0, Math.min(0.55, Number(h.jaggedness ?? 0.24)));
                u.uHoleMeta[g4] = Number(h.seed) || 0;
                u.uHoleMeta[g4 + 1] = h.scorch !== false ? 1 : 0;
                u.uHoleMeta[g4 + 2] = h.bloodDisabled ? 1 : 0;
                u.uHoleMeta[g4 + 3] = 0;
                unpackRgb(h.bloodDark ?? 0x450a0a, u.uHoleDark, c3);
                unpackRgb(h.bloodBase ?? 0xb91c1c, u.uHoleBase, c3);
            }
        }
        /**
         * Computes exact filter-UV -> token-local normalized coordinate mapping every frame.
         * Prefers `mesh.worldTransform` (de-scaled by `mesh.scale`) so holes stay locked even
         * when rendering into offscreen RenderTextures with custom transforms (e.g. composite
         * baking) or mirrored `scaleX < 0`, falling back to `mesh.parent.worldTransform` +
         * `mesh.rotation`. Handles any rotation, drag, zoom, pan, camera tilt, Dynamic Token
         * Ring padding, or viewport edge clip.
         */
        apply(filterManager, input, output, clearMode, currentState) {
            const u = this.uniforms;
            const token = this.tokenRef;
            const mesh = token?.mesh;
            if (u && mesh && !mesh.destroyed && !token?.destroyed && this._holeCount > 0) {
                try {
                    const state = currentState ?? filterManager?.activeState;
                    const srcFrame = state?.sourceFrame ?? input?.filterFrame;
                    const inputW = Number(input?.baseTexture?.width || input?.width) || 1;
                    const inputH = Number(input?.baseTexture?.height || input?.height) || 1;
                    const offX = Number(srcFrame?.x) || 0;
                    const offY = Number(srcFrame?.y) || 0;
                    const dims = getTokenCorpseDimensions(token);
                    const refW = Math.max(8, dims.w);
                    const refH = Math.max(8, dims.h);
                    const minRef = Math.min(refW, refH);
                    let screenCx = 0;
                    let screenCy = 0;
                    // 2x2 matrix mapping unrotated token-local world px -> screen px:
                    // [ ma  mc ]
                    // [ mb  md ]
                    let ma = NaN;
                    let mb = NaN;
                    let mc = NaN;
                    let md = NaN;
                    // Preferred path: derive directly from `mesh.worldTransform` + `mesh.scale`
                    // so offscreen `renderer.render(mesh, { transform })` passes remain pixel-locked.
                    const meshWt = mesh.worldTransform;
                    const msx = Number(mesh.scale?.x);
                    const msy = Number(mesh.scale?.y);
                    if (meshWt
                        && Number.isFinite(meshWt.a) && Number.isFinite(meshWt.b)
                        && Number.isFinite(meshWt.c) && Number.isFinite(meshWt.d)
                        && Number.isFinite(meshWt.tx) && Number.isFinite(meshWt.ty)
                        && Number.isFinite(msx) && Math.abs(msx) > 1e-6
                        && Number.isFinite(msy) && Math.abs(msy) > 1e-6) {
                        const candMa = meshWt.a / msx;
                        const candMb = meshWt.b / msx;
                        const candMc = meshWt.c / msy;
                        const candMd = meshWt.d / msy;
                        const candDet = candMa * candMd - candMb * candMc;
                        if (Number.isFinite(candDet) && Math.abs(candDet) > 1e-8) {
                            ma = candMa;
                            mb = candMb;
                            mc = candMc;
                            md = candMd;
                            screenCx = meshWt.tx;
                            screenCy = meshWt.ty;
                        }
                    }
                    // Fallback path: compose `parentWt * R(mesh.rotation)`
                    if (!Number.isFinite(ma)) {
                        const parentWt = mesh.parent?.worldTransform
                            ?? canvas?.primary?.worldTransform
                            ?? canvas?.stage?.worldTransform;
                        const pa = Number(parentWt?.a);
                        const pb = Number(parentWt?.b);
                        const pc = Number(parentWt?.c);
                        const pd = Number(parentWt?.d);
                        const ptx = Number(parentWt?.tx) || 0;
                        const pty = Number(parentWt?.ty) || 0;
                        const pDet = pa * pd - pb * pc;
                        if (Number.isFinite(pDet) && Math.abs(pDet) > 1e-8) {
                            const cx = Number.isFinite(mesh.x) ? Number(mesh.x) : (Number(token.center?.x) || 0);
                            const cy = Number.isFinite(mesh.y) ? Number(mesh.y) : (Number(token.center?.y) || 0);
                            screenCx = pa * cx + pc * cy + ptx;
                            screenCy = pb * cx + pd * cy + pty;
                            const rot = Number(mesh.rotation) || 0;
                            const cs = Math.cos(rot);
                            const sn = Math.sin(rot);
                            ma = pa * cs + pc * sn;
                            mb = pb * cs + pd * sn;
                            mc = -pa * sn + pc * cs;
                            md = -pb * sn + pd * cs;
                        }
                    }
                    const det = ma * md - mb * mc;
                    if (Number.isFinite(det) && Math.abs(det) > 1e-8) {
                        const ia = md / det;
                        const ib = -mb / det;
                        const ic = -mc / det;
                        const id = ma / det;
                        u.uInputSize[0] = inputW;
                        u.uInputSize[1] = inputH;
                        u.uInputOffset[0] = offX;
                        u.uInputOffset[1] = offY;
                        u.uScreenCenter[0] = screenCx;
                        u.uScreenCenter[1] = screenCy;
                        // screenDelta -> unrotated tokenLocal -> normalized [-0.5, 0.5]
                        u.uScreenToNorm[0] = ia / refW;
                        u.uScreenToNorm[1] = ic / refW;
                        u.uScreenToNorm[2] = ib / refH;
                        u.uScreenToNorm[3] = id / refH;
                        u.uAspect[0] = refW / minRef;
                        u.uAspect[1] = refH / minRef;
                        u.uHoleCount = this._holeCount;
                    }
                    else {
                        u.uHoleCount = 0;
                    }
                }
                catch {
                    u.uHoleCount = 0;
                }
            }
            else if (u) {
                u.uHoleCount = 0;
            }
            if (typeof super.apply === 'function') {
                super.apply(filterManager, input, output, clearMode, currentState);
            }
        }
        destroy() {
            this.tokenRef = null;
            super.destroy();
        }
    }
    _CorpseHolesFilterClass = CorpseHolesFilter;
    return _CorpseHolesFilterClass;
}
const _activeFilters = new Map();
const _bakedStates = new Map();
const _prevActorHp = new Map();
const _clearingDocs = new WeakSet();
let _hooksRegistered = false;
function isVideoTexture(tex) {
    const src = tex?.baseTexture?.resource?.source;
    return Boolean(src && src.tagName === 'VIDEO');
}
function hasUnrelatedFilters(mesh) {
    const filters = mesh?.filters;
    if (!Array.isArray(filters) || !filters.length)
        return false;
    for (let i = 0; i < filters.length; i++) {
        const f = filters[i];
        if (f && !f.__ssCorpseHolesFilter)
            return true;
    }
    return false;
}
/**
 * Returns true when the token can be safely baked into a static RenderTexture
 * (real PIXI WebGL renderer present, static non-video loaded textures, no unrelated live filters).
 * Falls back transparently to the live `CorpseHolesFilter` for animated WebM/MP4 tokens,
 * unloaded textures, tokens with third-party live filters, or headless smoke environments.
 */
export function canBakeCorpseHoles(token) {
    const mesh = token?.mesh;
    if (!token || token.destroyed || !mesh || mesh.destroyed)
        return false;
    if (canvas && canvas.ready === false)
        return false;
    if (token.renderFlags?.has?.('refreshMesh')
        || token.renderFlags?.has?.('refreshShader')
        || token.renderFlags?.has?.('refreshSize')
        || token.renderFlags?.has?.('refreshRingVisuals'))
        return false;
    const renderer = canvas?.app?.renderer;
    if (typeof renderer?.render !== 'function')
        return false;
    if (typeof PIXI?.RenderTexture?.create !== 'function' || typeof PIXI?.Matrix !== 'function')
        return false;
    if (hasUnrelatedFilters(mesh))
        return false;
    const existingBaked = _bakedStates.get(token);
    const isCurrentlyBaked = Boolean(existingBaked && mesh.texture === existingBaked.rt);
    // Never bake a Dynamic Token Ring mesh before `_refreshShader` has switched it to the ring shader
    // (e.g. during `drawToken`, which fires BEFORE Foundry applies `renderFlags.set({ refresh: true })`).
    const ringShaderCls = globalThis.CONFIG?.Token?.ring?.shaderClass;
    if (token.hasDynamicRing && ringShaderCls && !isCurrentlyBaked && mesh.shader?.constructor !== ringShaderCls) {
        return false;
    }
    const baseTexObj = isCurrentlyBaked
        ? existingBaked.origTexture
        : mesh.texture;
    if (!baseTexObj || baseTexObj.destroyed)
        return false;
    const bt = baseTexObj.baseTexture;
    if (!bt || bt.destroyed || bt.valid === false || (bt.realWidth ?? bt.width ?? 0) <= 1)
        return false;
    if (isVideoTexture(baseTexObj))
        return false;
    const ringSubj = token.ring?.subjectTexture ?? token.ring?.subject?.texture;
    if (ringSubj) {
        if (isVideoTexture(ringSubj))
            return false;
        if (ringSubj.baseTexture?.valid === false)
            return false;
    }
    return true;
}
export function isTokenCorpseBaked(token) {
    const st = _bakedStates.get(token);
    return Boolean(st && st.rt && !st.rt.destroyed && token?.mesh?.texture === st.rt);
}
function computeBakeSignature(token, dmg, origTex, sx, sy) {
    const dims = getTokenCorpseDimensions(token);
    const doc = token.document;
    const ring = doc?.ring;
    const subjUid = token.ring?.subjectTexture?.baseTexture?.uid ?? '';
    const texUid = origTex?.baseTexture?.uid ?? origTex?.baseTexture?.resource?.url ?? '';
    return JSON.stringify([
        texUid,
        subjUid,
        Boolean(ring?.enabled),
        ring?.colors?.ring ?? null,
        ring?.colors?.background ?? null,
        ring?.effects ?? null,
        Number(ring?.subject?.scale) || 1,
        doc?.texture?.fit ?? null,
        Number(doc?.texture?.scaleX) || 1,
        Number(doc?.texture?.scaleY) || 1,
        Math.round(dims.w * 10),
        Math.round(dims.h * 10),
        Math.round(sx * 10000),
        Math.round(sy * 10000),
        dmg.tint ?? null,
        dmg.holes
    ]);
}
function removeCorpseFilterFromMesh(mesh, filter) {
    if (!mesh || mesh.destroyed || !Array.isArray(mesh.filters))
        return;
    const remaining = mesh.filters.filter((f) => f && f !== filter && !f.__ssCorpseHolesFilter);
    if (remaining.length !== mesh.filters.length) {
        mesh.filters = remaining.length ? remaining : null;
    }
}
function applyBakedToMesh(mesh, baked) {
    if (!mesh || mesh.destroyed || !baked.rt || baked.rt.destroyed)
        return;
    removeCorpseFilterFromMesh(mesh);
    const PBSS = foundry?.canvas?.rendering?.shaders?.PrimaryBaseSamplerShader;
    if (PBSS && typeof mesh.setShaderClass === 'function' && mesh.shader?.constructor !== PBSS) {
        try {
            mesh.setShaderClass(PBSS);
        }
        catch { /* noop */ }
    }
    if ('paddingX' in mesh && mesh.paddingX !== 0) {
        try {
            mesh.paddingX = 0;
        }
        catch { /* noop */ }
    }
    if ('paddingY' in mesh && mesh.paddingY !== 0) {
        try {
            mesh.paddingY = 0;
        }
        catch { /* noop */ }
    }
    if (mesh.texture !== baked.rt) {
        mesh.texture = baked.rt;
    }
    if (mesh.anchor?.set) {
        mesh.anchor.set(0.5, 0.5);
    }
    if (typeof mesh.resize === 'function') {
        mesh.resize(baked.width, baked.height, { fit: 'fill' });
    }
    else {
        if (mesh.scale?.set)
            mesh.scale.set(1, 1);
        mesh.width = baked.width;
        mesh.height = baked.height;
    }
}
function restoreBakedMesh(token, baked, requestMeshRefresh) {
    const mesh = token?.mesh ?? baked.meshRef;
    if (mesh && !mesh.destroyed) {
        if (baked.origShaderClass && typeof mesh.setShaderClass === 'function' && mesh.shader?.constructor !== baked.origShaderClass) {
            try {
                mesh.setShaderClass(baked.origShaderClass);
            }
            catch { /* noop */ }
        }
        if (mesh.texture === baked.rt && baked.origTexture && !baked.origTexture.destroyed) {
            mesh.texture = baked.origTexture;
        }
        if ('paddingX' in mesh) {
            try {
                mesh.paddingX = baked.origPaddingX;
            }
            catch { /* noop */ }
        }
        if ('paddingY' in mesh) {
            try {
                mesh.paddingY = baked.origPaddingY;
            }
            catch { /* noop */ }
        }
        if (mesh.anchor?.set) {
            mesh.anchor.set(baked.origAnchorX, baked.origAnchorY);
        }
        if (mesh.scale?.set) {
            mesh.scale.set(baked.origScaleX, baked.origScaleY);
        }
        if (requestMeshRefresh && token && !token.destroyed) {
            try {
                token.renderFlags?.set?.({ refreshMesh: true });
            }
            catch { /* noop */ }
        }
    }
    if (baked.rt && !baked.rt.destroyed) {
        try {
            baked.rt.destroy(true);
        }
        catch { /* noop */ }
    }
}
function bakeTokenCorpseHoles(token, dmg) {
    const mesh = token?.mesh;
    const renderer = canvas?.app?.renderer;
    if (!mesh || mesh.destroyed || !renderer)
        return null;
    const existing = _bakedStates.get(token);
    const isCurrentlyBaked = Boolean(existing && mesh.texture === existing.rt);
    const origTex = isCurrentlyBaked ? existing.origTexture : mesh.texture;
    const sx = isCurrentlyBaked ? existing.origScaleX : (Number(mesh.scale?.x) || 1);
    const sy = isCurrentlyBaked ? existing.origScaleY : (Number(mesh.scale?.y) || 1);
    const sig = computeBakeSignature(token, dmg, origTex, sx, sy);
    if (existing && existing.sig === sig && existing.rt && !existing.rt.destroyed && existing.meshRef === mesh) {
        applyBakedToMesh(mesh, existing);
        return existing;
    }
    // Restore clean source mesh before re-baking if an older baked state exists
    if (existing) {
        _bakedStates.delete(token);
        restoreBakedMesh(token, existing, false);
        if (typeof token._refreshMeshSizeAndScale === 'function') {
            try {
                token._refreshMeshSizeAndScale();
            }
            catch { /* noop */ }
        }
        if (token.hasDynamicRing && typeof token.ring?.configureVisuals === 'function') {
            try {
                token.ring.configureVisuals();
            }
            catch { /* noop */ }
        }
    }
    // Remove any tracked live filter while we bake cleanly
    const liveFilter = _activeFilters.get(token);
    if (liveFilter) {
        _activeFilters.delete(token);
        removeCorpseFilterFromMesh(mesh, liveFilter);
        if (!liveFilter.destroyed) {
            try {
                liveFilter.destroy();
            }
            catch { /* noop */ }
        }
    }
    const origTexture = mesh.texture;
    const origShaderClass = mesh.shader?.constructor ?? null;
    const origScaleX = Number(mesh.scale?.x) || 1;
    const origScaleY = Number(mesh.scale?.y) || 1;
    const origAnchorX = Number(mesh.anchor?.x ?? 0.5);
    const origAnchorY = Number(mesh.anchor?.y ?? 0.5);
    const origPaddingX = Math.max(0, Number(mesh.paddingX) || 0);
    const origPaddingY = Math.max(0, Number(mesh.paddingY) || 0);
    // Measure unrotated local bounds in world px (including Dynamic Token Ring pop-out)
    const dims = getTokenCorpseDimensions(token);
    let maxAbsX = dims.w * 0.55;
    let maxAbsY = dims.h * 0.55;
    const b = typeof mesh.getLocalBounds === 'function' ? mesh.getLocalBounds() : null;
    if (b && Number.isFinite(b.width) && Number.isFinite(b.height) && b.width > 0 && b.height > 0) {
        const absSx = Math.abs(origScaleX);
        const absSy = Math.abs(origScaleY);
        const xs = [Math.abs(b.x) * absSx, Math.abs(b.x + b.width) * absSx];
        const ys = [Math.abs(b.y) * absSy, Math.abs(b.y + b.height) * absSy];
        maxAbsX = Math.max(maxAbsX, xs[0], xs[1]);
        maxAbsY = Math.max(maxAbsY, ys[0], ys[1]);
    }
    const halfW = Math.min(512, Math.max(8, Math.ceil(maxAbsX) + 4));
    const halfH = Math.min(512, Math.max(8, Math.ceil(maxAbsY) + 4));
    const W = halfW * 2;
    const H = halfH * 2;
    const rendererRes = Number(renderer.resolution) || 1;
    const res = Math.max(1, Math.min(Math.max(1, rendererRes), 1024 / Math.max(1, W, H)));
    let rt = null;
    let bakeFilter = null;
    const savedVis = mesh.visible;
    const savedRend = mesh.renderable;
    const savedAlpha = mesh.alpha;
    const savedRot = mesh.rotation;
    const savedFilters = mesh.filters;
    const savedOverlayChildren = [];
    for (const ch of mesh.children ?? []) {
        if (ch?.name === 'ssWoundCoat' && ch.visible !== false) {
            savedOverlayChildren.push({ child: ch, visible: ch.visible });
        }
    }
    const mx = Number(mesh.x) || 0;
    const my = Number(mesh.y) || 0;
    const uniforms = mesh.shader?.uniforms;
    const savedOcc = uniforms ? {
        fade: uniforms.fadeOcclusion,
        radial: uniforms.radialOcclusion,
        vision: uniforms.visionOcclusion,
        surface: uniforms.surfaceOcclusion
    } : null;
    try {
        rt = PIXI.RenderTexture.create({
            width: W,
            height: H,
            resolution: res,
            scaleMode: PIXI.SCALE_MODES?.LINEAR
        });
        const FilterCls = getCorpseHolesFilterClass();
        bakeFilter = new FilterCls(token, dmg);
        bakeFilter.resolution = res;
        for (const item of savedOverlayChildren)
            item.child.visible = false;
        mesh.visible = true;
        mesh.renderable = true;
        mesh.alpha = 1;
        mesh.rotation = 0;
        mesh.filters = [bakeFilter];
        if (uniforms) {
            if ('fadeOcclusion' in uniforms)
                uniforms.fadeOcclusion = 0;
            if ('radialOcclusion' in uniforms)
                uniforms.radialOcclusion = 0;
            if ('visionOcclusion' in uniforms)
                uniforms.visionOcclusion = 0;
            if ('surfaceOcclusion' in uniforms)
                uniforms.surfaceOcclusion = 0;
        }
        const tr = new PIXI.Matrix().translate(halfW - mx, halfH - my);
        renderer.render(mesh, { renderTexture: rt, clear: true, transform: tr });
    }
    catch {
        if (rt && !rt.destroyed) {
            try {
                rt.destroy(true);
            }
            catch { /* noop */ }
        }
        rt = null;
    }
    finally {
        for (const item of savedOverlayChildren) {
            if (!item.child.destroyed)
                item.child.visible = item.visible;
        }
        mesh.visible = savedVis;
        mesh.renderable = savedRend;
        mesh.alpha = savedAlpha;
        mesh.rotation = savedRot;
        mesh.filters = savedFilters;
        if (uniforms && savedOcc) {
            if ('fadeOcclusion' in uniforms)
                uniforms.fadeOcclusion = savedOcc.fade;
            if ('radialOcclusion' in uniforms)
                uniforms.radialOcclusion = savedOcc.radial;
            if ('visionOcclusion' in uniforms)
                uniforms.visionOcclusion = savedOcc.vision;
            if ('surfaceOcclusion' in uniforms)
                uniforms.surfaceOcclusion = savedOcc.surface;
        }
        if (bakeFilter && !bakeFilter.destroyed) {
            try {
                bakeFilter.destroy();
            }
            catch { /* noop */ }
        }
    }
    if (!rt)
        return null;
    const baked = {
        rt,
        sig,
        width: W,
        height: H,
        origDimsW: dims.w,
        origDimsH: dims.h,
        origTexture,
        origShaderClass,
        origScaleX,
        origScaleY,
        origAnchorX,
        origAnchorY,
        origPaddingX,
        origPaddingY,
        meshRef: mesh
    };
    _bakedStates.set(token, baked);
    applyBakedToMesh(mesh, baked);
    return baked;
}
function readCorpseDamage(doc) {
    if (!doc)
        return null;
    const raw = doc.flags?.[MODULE_ID]?.[CORPSE_DAMAGE_FLAG]
        ?? (typeof doc.getFlag === 'function' ? doc.getFlag(MODULE_ID, CORPSE_DAMAGE_FLAG) : null);
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.holes) || raw.holes.length === 0) {
        return null;
    }
    return raw;
}
function readActorHp(actor) {
    if (!actor)
        return null;
    const v = actor.system?.attributes?.hp?.value
        ?? actor.system?.hp?.value
        ?? actor.system?.health?.value;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
}
function getNestedValue(obj, path) {
    if (!obj || typeof obj !== 'object')
        return undefined;
    if (Object.prototype.hasOwnProperty.call(obj, path))
        return obj[path];
    if (typeof foundry?.utils?.getProperty === 'function') {
        return foundry.utils.getProperty(obj, path);
    }
    let cur = obj;
    for (const part of path.split('.')) {
        if (cur == null || typeof cur !== 'object')
            return undefined;
        cur = cur[part];
    }
    return cur;
}
function readChangesHp(changes) {
    if (!changes || typeof changes !== 'object')
        return null;
    for (const path of ['system.attributes.hp.value', 'system.hp.value', 'system.health.value']) {
        const val = getNestedValue(changes, path);
        if (val !== undefined && val !== null) {
            const n = Number(val);
            if (Number.isFinite(n))
                return n;
        }
    }
    return null;
}
function actorCacheKey(actor) {
    return String(actor?.uuid ?? actor?.token?.id ?? actor?.id ?? '');
}
/**
 * Removes and destroys any baked corpse RenderTexture or live `CorpseHolesFilter`
 * from `token.mesh` (preserving unrelated filters attached by Foundry core or other modules).
 */
export function detachTokenCorpseHoles(token, requestMeshRefresh = true) {
    if (!token)
        return;
    const baked = _bakedStates.get(token);
    if (baked) {
        _bakedStates.delete(token);
        restoreBakedMesh(token, baked, requestMeshRefresh);
    }
    const filter = _activeFilters.get(token);
    _activeFilters.delete(token);
    const mesh = token.mesh;
    removeCorpseFilterFromMesh(mesh, filter);
    if (filter && !filter.destroyed) {
        try {
            filter.destroy();
        }
        catch { /* noop */ }
    }
}
/**
 * Synchronizes corpse perforation on `token.mesh` with `flags.showstopper.corpseDamage`.
 * Bakes static tokens once into a reusable `PIXI.RenderTexture` (zero per-frame FBO passes)
 * and transparently falls back to the live `CorpseHolesFilter` for animated video tokens,
 * unloaded textures, or tokens with third-party live filters.
 */
export function syncTokenCorpseHoles(token) {
    if (!token || token.destroyed) {
        if (token)
            detachTokenCorpseHoles(token);
        return null;
    }
    const dmg = readCorpseDamage(token.document);
    if (!dmg) {
        if (_activeFilters.has(token) || _bakedStates.has(token))
            detachTokenCorpseHoles(token);
        return null;
    }
    const mesh = token.mesh;
    if (!mesh || mesh.destroyed)
        return null;
    if (canBakeCorpseHoles(token)) {
        const baked = bakeTokenCorpseHoles(token, dmg);
        if (baked)
            return baked;
    }
    else if (_bakedStates.has(token)) {
        const stale = _bakedStates.get(token);
        _bakedStates.delete(token);
        restoreBakedMesh(token, stale, false);
    }
    let filter = _activeFilters.get(token);
    if (!filter || filter.destroyed) {
        const FilterCls = getCorpseHolesFilterClass();
        filter = new FilterCls(token, dmg);
        _activeFilters.set(token, filter);
    }
    else {
        filter.tokenRef = token;
        filter.setDamage(dmg);
    }
    const existing = Array.isArray(mesh.filters) ? mesh.filters : [];
    const cleaned = existing.filter((f) => f && (f === filter || !f.__ssCorpseHolesFilter));
    if (!cleaned.includes(filter)) {
        cleaned.push(filter);
        mesh.filters = cleaned;
    }
    else if (cleaned.length !== existing.length) {
        mesh.filters = cleaned;
    }
    return filter;
}
/** Syncs all tokens on the active canvas. */
export function syncAllSceneCorpseHoles() {
    const placeables = canvas?.tokens?.placeables;
    if (!Array.isArray(placeables))
        return;
    for (const token of placeables) {
        syncTokenCorpseHoles(token);
    }
}
/** Destroys every tracked corpse filter and baked texture (called on `canvasTearDown`). */
export function teardownCorpseHoles() {
    for (const [token] of [..._bakedStates.entries()]) {
        detachTokenCorpseHoles(token);
    }
    for (const [token] of [..._activeFilters.entries()]) {
        detachTokenCorpseHoles(token);
    }
    _bakedStates.clear();
    _activeFilters.clear();
    _prevActorHp.clear();
}
function resolveTokenAndDoc(tokenOrDoc) {
    if (!tokenOrDoc)
        return { token: null, doc: null };
    if (typeof tokenOrDoc === 'string') {
        const tok = canvas?.tokens?.get?.(tokenOrDoc) ?? null;
        return { token: tok, doc: tok?.document ?? null };
    }
    if (tokenOrDoc.documentName !== 'Token' && tokenOrDoc.document) {
        return { token: tokenOrDoc, doc: tokenOrDoc.document };
    }
    const tok = tokenOrDoc.object ?? canvas?.tokens?.get?.(tokenOrDoc.id) ?? null;
    return { token: tok, doc: tokenOrDoc };
}
/**
 * Restores a perforated corpse token to its clean upright state:
 * detaches `CorpseHolesFilter`, unsets `flags.showstopper.corpseDamage`, and restores
 * `origRotation` and `origLockRotation` (GM document update).
 */
export async function clearCorpse(tokenOrDoc) {
    const { token, doc } = resolveTokenAndDoc(tokenOrDoc);
    if (token)
        detachTokenCorpseHoles(token);
    if (!doc || token?.destroyed)
        return false;
    const dmg = readCorpseDamage(doc);
    if (!dmg)
        return false;
    if (!game?.user?.isGM)
        return true;
    if (typeof doc.update !== 'function')
        return false;
    if (_clearingDocs.has(doc))
        return false;
    const patch = {
        [`flags.${MODULE_ID}.-=${CORPSE_DAMAGE_FLAG}`]: null
    };
    if (typeof dmg.origRotation === 'number' && Number.isFinite(dmg.origRotation)) {
        patch.rotation = dmg.origRotation;
    }
    if (typeof dmg.origLockRotation === 'boolean') {
        patch.lockRotation = dmg.origLockRotation;
    }
    _clearingDocs.add(doc);
    try {
        await doc.update(patch, { animate: false });
        return true;
    }
    catch (e) {
        console.warn(`${MODULE_ID} | clearCorpse failed`, e);
        return false;
    }
    finally {
        _clearingDocs.delete(doc);
    }
}
function collectActorTokens(actor) {
    const out = [];
    const seen = new Set();
    const add = (t) => {
        if (t && !t.destroyed && !seen.has(t)) {
            seen.add(t);
            out.push(t);
        }
    };
    if (actor?.token) {
        add(actor.token.object ?? canvas?.tokens?.get?.(actor.token.id));
    }
    if (typeof actor?.getActiveTokens === 'function') {
        try {
            for (const t of actor.getActiveTokens(false, false) ?? [])
                add(t);
        }
        catch { /* noop */ }
    }
    for (const t of canvas?.tokens?.placeables ?? []) {
        if (t?.actor === actor || (actor?.id && t?.document?.actorId === actor.id && t?.document?.actorLink)) {
            add(t);
        }
    }
    return out;
}
/**
 * Registers Foundry lifecycle hooks for persistent corpse holes and automatic heal cleanup.
 * Idempotent — safe to invoke multiple times.
 */
export function registerCorpseHolesHooks() {
    if (_hooksRegistered || typeof Hooks?.on !== 'function')
        return;
    _hooksRegistered = true;
    Hooks.on('canvasReady', () => syncAllSceneCorpseHoles());
    // `drawToken` fires inside `PlaceableObject#draw()` BEFORE `renderFlags.set({ refresh: true })`,
    // while `token.mesh` still has default unresized scale and `PrimaryBaseSamplerShader` instead of
    // `TokenRingSamplerShader`. Only clear stale state from a previous draw here; the immediate
    // post-draw `refreshToken` performs the bake once mesh size, shader, and ring visuals are ready.
    Hooks.on('drawToken', (token) => {
        if (!token)
            return;
        if (_bakedStates.has(token) || _activeFilters.has(token)) {
            detachTokenCorpseHoles(token, false);
        }
    });
    Hooks.on('refreshToken', (token, flags) => {
        if (!token || token.destroyed)
            return;
        const dmg = readCorpseDamage(token.document);
        if (!dmg) {
            if (_activeFilters.has(token) || _bakedStates.has(token))
                detachTokenCorpseHoles(token);
            return;
        }
        const existing = _bakedStates.get(token);
        if (existing && existing.rt && !existing.rt.destroyed && existing.meshRef === token.mesh) {
            const meshChanged = !flags || Boolean(flags.refreshMesh || flags.refreshSize || flags.refreshShader || flags.refreshRingVisuals);
            const PBSS = foundry?.canvas?.rendering?.shaders?.PrimaryBaseSamplerShader;
            if (!meshChanged
                && token.mesh?.texture === existing.rt
                && (!PBSS || token.mesh?.shader?.constructor === PBSS)) {
                return;
            }
        }
        syncTokenCorpseHoles(token);
    });
    Hooks.on('updateToken', (doc, changed) => {
        if (changed && !('flags' in changed || 'texture' in changed || 'ring' in changed || 'width' in changed || 'height' in changed)) {
            return;
        }
        const token = doc?.object ?? canvas?.tokens?.get?.(doc?.id);
        if (token)
            syncTokenCorpseHoles(token);
    });
    Hooks.on('destroyToken', (token) => detachTokenCorpseHoles(token, false));
    Hooks.on('deleteToken', (doc) => {
        const token = doc?.object ?? canvas?.tokens?.get?.(doc?.id);
        if (token)
            detachTokenCorpseHoles(token, false);
    });
    Hooks.on('canvasTearDown', () => teardownCorpseHoles());
    // Automatically restore corpse tokens when a downed creature is healed above 0 HP (GM only)
    const recordPreHp = (actor) => {
        if (!game?.user?.isGM || !actor)
            return;
        const key = actorCacheKey(actor);
        if (!key)
            return;
        const hp = readActorHp(actor);
        if (hp !== null)
            _prevActorHp.set(key, hp);
    };
    const handleActorHeal = (actor, changes, fallbackTokDoc) => {
        if (!game?.user?.isGM)
            return;
        const key = actor ? actorCacheKey(actor) : '';
        const oldHp = key ? _prevActorHp.get(key) : undefined;
        if (key)
            _prevActorHp.delete(key);
        const changedHp = readChangesHp(changes);
        if (changedHp === null || changedHp <= 0)
            return;
        if (oldHp !== undefined && oldHp > 0 && changedHp <= oldHp)
            return;
        const tokens = actor ? collectActorTokens(actor) : [];
        if (fallbackTokDoc) {
            const tok = fallbackTokDoc.object ?? canvas?.tokens?.get?.(fallbackTokDoc.id);
            if (tok && !tok.destroyed && !tokens.includes(tok)) {
                tokens.push(tok);
            }
            else if (!tok && readCorpseDamage(fallbackTokDoc)) {
                void clearCorpse(fallbackTokDoc);
            }
        }
        for (const tok of tokens) {
            if (readCorpseDamage(tok.document)) {
                void clearCorpse(tok);
            }
        }
    };
    Hooks.on('preUpdateActor', (actor) => recordPreHp(actor));
    Hooks.on('updateActor', (actor, changes) => handleActorHeal(actor, changes));
    // Unlinked NPC synthetic actor updates via ActorDelta (e.g. `tokenDoc.update({ 'delta.system...': ... })`)
    Hooks.on('preUpdateActorDelta', (delta) => {
        const actor = delta?.syntheticActor ?? delta?.parent?.actor;
        recordPreHp(actor);
    });
    Hooks.on('updateActorDelta', (delta, changes) => {
        const tokDoc = delta?.parent;
        const actor = delta?.syntheticActor ?? tokDoc?.actor;
        handleActorHeal(actor, changes, tokDoc);
    });
    if (typeof canvas !== 'undefined' && canvas?.ready) {
        syncAllSceneCorpseHoles();
    }
}
