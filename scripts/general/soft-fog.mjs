import { registerAPI } from "../core/runtime.mjs";
/* ─── Configuration & State ─── */
const MODULE_ID = "showstopper";
const SK = "softFog";
const DEFAULTS = {
    enabled: true,
    radius: 100
};
let _enabled = DEFAULTS.enabled;
let _radius = DEFAULTS.radius;
let _installed = false;
let _dirtyGeneration = 1;
function markFogDirty() {
    _dirtyGeneration++;
}
function readSetting(key) {
    try {
        return game.settings.get(MODULE_ID, `${SK}.${key}`);
    }
    catch {
        return DEFAULTS[key];
    }
}
function syncCache() {
    _enabled = Boolean(readSetting("enabled"));
    const r = Number(readSetting("radius"));
    _radius = Number.isFinite(r) ? Math.max(0, Math.min(200, r)) : DEFAULTS.radius;
    markFogDirty();
}
function refreshCanvas() {
    if (!canvas?.ready)
        return;
    if (canvas.app?.renderer)
        canvas.app.render();
}
/* ─── Lightweight Offscreen Shaders (Zero-Alloc Per Frame) ─── */
const PASS_VERT = `
attribute vec2 aVertexPosition;
varying vec2 vUv;
void main(void) {
  vUv = aVertexPosition;
  gl_Position = vec4(aVertexPosition * 2.0 - 1.0, 0.0, 1.0);
}`;
// Combine unexplored/explored (uSampler + uFogTex) + active vision (uVisionTex) into 1/4-res mask.
// Uses 2x2 bilinear box filter (4x4 logical px footprint) to eliminate shimmer during panning.
// Strict threshold on visionTexture (0.45..0.55) clips Foundry's symmetric blur
// so light/vision NEVER leaks through walls into unexplored areas.
const COMBINE_FRAG = `
precision highp float;
varying vec2 vUv;
uniform sampler2D uSampler;
uniform sampler2D uVisionTex;
uniform sampler2D uFogTex;
uniform float uPersistentVision;
uniform float uHasFogTex;
uniform vec2 uExtSize;
uniform vec2 uPadPx;
uniform vec2 uScreenSize;
uniform vec2 uInputUvScale;
uniform vec2 uInputUvOffset;
uniform vec2 uInputUvMin;
uniform vec2 uInputUvMax;
uniform vec2 uScreenToFogScale;
uniform vec2 uScreenToFogOffset;
uniform vec2 uFogFrameScale;
uniform vec2 uFogFrameOffset;
uniform vec2 uMaskTexel;

float sampleOpen(vec2 extUv) {
  vec2 screenPx = extUv * uExtSize - uPadPx;
  vec2 muv = screenPx / uScreenSize;
  bool inScreen = (muv.x >= 0.0 && muv.x <= 1.0 && muv.y >= 0.0 && muv.y <= 1.0);

  // World-space explored fog mask (valid even far outside the current viewport!)
  vec2 fogNorm = screenPx * uScreenToFogScale + uScreenToFogOffset;
  bool inScene = (fogNorm.x >= 0.0 && fogNorm.x <= 1.0 && fogNorm.y >= 0.0 && fogNorm.y <= 1.0);

  float r = 0.0;
  if (inScene) {
    if (uHasFogTex > 1.5) {
      // Boundless ChunkedFog pre-rendered directly into overscanned RT (extUv space)
      r = texture2D(uFogTex, clamp(extUv, vec2(0.0), vec2(1.0))).r;
    } else if (uHasFogTex > 0.5) {
      vec2 fuv = fogNorm * uFogFrameScale + uFogFrameOffset;
      r = texture2D(uFogTex, fuv).r;
    } else {
      vec2 cmuv = clamp(muv, vec2(0.0), vec2(1.0));
      vec2 iuv = clamp(cmuv * uInputUvScale + uInputUvOffset, uInputUvMin, uInputUvMax);
      r = texture2D(uSampler, iuv).r;
    }
  }
  if (inScreen) {
    vec2 iuv = clamp(muv * uInputUvScale + uInputUvOffset, uInputUvMin, uInputUvMax);
    r = max(r, texture2D(uSampler, iuv).r);
  }

  if (uPersistentVision > 0.5) return r;

  vec2 cmuv = clamp(muv, vec2(0.0), vec2(1.0));
  float vRaw = texture2D(uVisionTex, cmuv).r;
  float vStrict = smoothstep(0.45, 0.55, vRaw);
  // Outside viewport: explored fog already contains committed vision when fog exploration is active;
  // outside scene bounds, open is strictly 0.0 so map edges always feather smoothly off-screen.
  return inScreen ? max(r, vStrict) : (inScene ? (uHasFogTex > 0.5 ? r : max(r, vStrict)) : 0.0);
}

void main(void) {
  vec2 o = uMaskTexel;
  float s = 0.25 * (
    sampleOpen(vUv + vec2(-o.x, -o.y)) +
    sampleOpen(vUv + vec2( o.x, -o.y)) +
    sampleOpen(vUv + vec2(-o.x,  o.y)) +
    sampleOpen(vUv + vec2( o.x,  o.y))
  );
  gl_FragColor = vec4(s, 0.0, 0.0, 1.0);
}`;
// Downsample 2x2 box (1/4 -> 1/8 res for wide world-space radii at high zoom)
const DOWNSAMPLE_FRAG = `
precision highp float;
varying vec2 vUv;
uniform sampler2D uSampler;
uniform vec2 uTexel;

void main(void) {
  vec2 o = uTexel * 0.5;
  float s = 0.25 * (
    texture2D(uSampler, vUv + vec2(-o.x, -o.y)).r +
    texture2D(uSampler, vUv + vec2( o.x, -o.y)).r +
    texture2D(uSampler, vUv + vec2(-o.x,  o.y)).r +
    texture2D(uSampler, vUv + vec2( o.x,  o.y)).r
  );
  gl_FragColor = vec4(s, 0.0, 0.0, 1.0);
}`;
// Exact 13-tap separable Gaussian blur implemented with 7 linear-sampled fetches (sigma = 2.4116 texels).
const BLUR_FRAG = `
precision highp float;
varying vec2 vUv;
uniform sampler2D uSampler;
uniform vec2 uStep;

void main(void) {
  float sum = texture2D(uSampler, vUv).r * 0.1610033737;
  vec2 o1 = uStep * 1.4402863507;
  vec2 o2 = uStep * 3.3635474597;
  vec2 o3 = uStep * 5.2931777789;
  sum += (texture2D(uSampler, vUv + o1).r + texture2D(uSampler, vUv - o1).r) * 0.2655372909;
  sum += (texture2D(uSampler, vUv + o2).r + texture2D(uSampler, vUv - o2).r) * 0.1231336988;
  sum += (texture2D(uSampler, vUv + o3).r + texture2D(uSampler, vUv - o3).r) * 0.0308273234;
  gl_FragColor = vec4(sum, 0.0, 0.0, 1.0);
}`;
let _copyState = null;
let _combineShader = null;
let _downsampleShader = null;
let _blurShader = null;
function ensureShaders() {
    if (!_copyState) {
        _copyState = PIXI.State.for2d();
        _copyState.blend = false;
    }
    if (!_combineShader) {
        _combineShader = PIXI.Shader.from(PASS_VERT, COMBINE_FRAG, {
            uSampler: PIXI.Texture.EMPTY,
            uVisionTex: PIXI.Texture.EMPTY,
            uFogTex: PIXI.Texture.EMPTY,
            uPersistentVision: 0,
            uHasFogTex: 0,
            uExtSize: new Float32Array([1024, 1024]),
            uPadPx: new Float32Array([0, 0]),
            uScreenSize: new Float32Array([1024, 1024]),
            uInputUvScale: new Float32Array([1, 1]),
            uInputUvOffset: new Float32Array([0, 0]),
            uInputUvMin: new Float32Array([0, 0]),
            uInputUvMax: new Float32Array([1, 1]),
            uScreenToFogScale: new Float32Array([1, 1]),
            uScreenToFogOffset: new Float32Array([0, 0]),
            uFogFrameScale: new Float32Array([1, 1]),
            uFogFrameOffset: new Float32Array([0, 0]),
            uMaskTexel: new Float32Array([1 / 1024, 1 / 1024])
        });
    }
    if (!_downsampleShader) {
        _downsampleShader = PIXI.Shader.from(PASS_VERT, DOWNSAMPLE_FRAG, {
            uSampler: PIXI.Texture.EMPTY,
            uTexel: new Float32Array([1 / 256, 1 / 256])
        });
    }
    if (!_blurShader) {
        _blurShader = PIXI.Shader.from(PASS_VERT, BLUR_FRAG, {
            uSampler: PIXI.Texture.EMPTY,
            uStep: new Float32Array([0, 0])
        });
    }
}
function createMaskRT(width, height) {
    return PIXI.RenderTexture.create({
        width,
        height,
        resolution: 1,
        scaleMode: PIXI.SCALE_MODES.LINEAR,
        wrapMode: PIXI.WRAP_MODES.CLAMP,
        mipmap: PIXI.MIPMAP_MODES.OFF
    });
}
function runQuadPass(renderer, filterManager, shader, destRT) {
    renderer.state.set(_copyState);
    renderer.renderTexture.bind(destRT);
    renderer.shader.bind(shader);
    renderer.geometry.bind(filterManager.quad);
    renderer.geometry.draw(PIXI.DRAW_MODES.TRIANGLE_STRIP);
}
/* ─── SoftFogVisibilityFilter (Extends CONFIG.Canvas.visibilityFilter) ─── */
function installVisibilityFilter() {
    if (_installed)
        return;
    const BaseFilter = CONFIG?.Canvas?.visibilityFilter;
    if (!BaseFilter)
        return;
    class SoftFogVisibilityFilter extends BaseFilter {
        _rtQ1 = null;
        _rtQ2 = null;
        _rtE1 = null;
        _rtE2 = null;
        _rtQW = 0;
        _rtQH = 0;
        _rtEW = 0;
        _rtEH = 0;
        _persistentVision = false;
        _cachedNearRT = null;
        _cachedGen = -1;
        _cachedTx = NaN;
        _cachedTy = NaN;
        _cachedScale = NaN;
        _cachedScreenW = 0;
        _cachedScreenH = 0;
        _cachedRadius = -1;
        static get defaultUniforms() {
            return {
                ...super.defaultUniforms,
                uSoftNear: PIXI.Texture.EMPTY,
                uSoftWide: PIXI.Texture.EMPTY,
                uSoftFogEnabled: 0.0,
                uMaskUvScale: new Float32Array([1, 1]),
                uMaskUvOffset: new Float32Array([0, 0]),
                uInputTexel: new Float32Array([1 / 1024, 1 / 1024]),
                uInputUvMin: new Float32Array([0, 0]),
                uInputUvMax: new Float32Array([1, 1])
            };
        }
        static _createFragmentShader(options = {}) {
            const pv = Boolean(options?.persistentVision);
            return `
      varying vec2 vTextureCoord;
      varying vec2 vMaskTextureCoord;
      varying vec2 vOverlayCoord;
      varying vec2 vOverlayTilingCoord;
      uniform sampler2D uSampler;
      uniform sampler2D primaryTexture;
      uniform sampler2D overlayTexture;
      uniform sampler2D uSoftNear;
      uniform sampler2D uSoftWide;
      uniform vec3 unexploredColor;
      uniform vec3 backgroundColor;
      uniform bool hasOverlayTexture;
      uniform float uSoftFogEnabled;
      uniform vec2 uMaskUvScale;
      uniform vec2 uMaskUvOffset;
      uniform vec2 uInputTexel;
      uniform vec2 uInputUvMin;
      uniform vec2 uInputUvMax;
      ${pv ? "" : `uniform sampler2D visionTexture;
      uniform vec3 exploredColor;`}
      ${this.CONSTANTS}
      ${this.PERCEIVED_BRIGHTNESS}

      float getClip(in vec2 uv) {
        return step(3.5,
          step(0.0, uv.x) +
          step(0.0, uv.y) +
          step(uv.x, 1.0) +
          step(uv.y, 1.0));
      }

      vec4 unPremultiply(in vec4 pix) {
        if ( !hasOverlayTexture || (pix.a == 0.0) ) return pix;
        return vec4(pix.rgb / pix.a, pix.a);
      }

      void main() {
        vec4 baseColor = texture2D(primaryTexture, vMaskTextureCoord);
        vec4 fogColor = hasOverlayTexture
                        ? texture2D(overlayTexture, vOverlayTilingCoord) * getClip(vOverlayCoord)
                        : baseColor;
        fogColor = unPremultiply(fogColor);

        ${!pv ? `float reflec = perceivedBrightness(baseColor.rgb);
        vec4 explored = vec4(min((exploredColor * reflec) + (baseColor.rgb * exploredColor), vec3(1.0)), 0.5);` : ""}
        vec4 unexplored = hasOverlayTexture
                          ? mix(vec4(unexploredColor, 1.0), vec4(fogColor.rgb * backgroundColor, 1.0), fogColor.a)
                          : vec4(unexploredColor, 1.0);

        if ( uSoftFogEnabled < 0.5 ) {
          // Vanilla Foundry path
          float r = texture2D(uSampler, vTextureCoord).r;
          ${pv
                ? `gl_FragColor = mix(unexplored, vec4(0.0), r);`
                : `float v = texture2D(visionTexture, vMaskTextureCoord).r;
               vec4 fow = mix(unexplored, explored, max(r, v));
               gl_FragColor = mix(fow, vec4(0.0), v);`}
          gl_FragColor.rgb *= gl_FragColor.a;
          return;
        }

        // Soft Fog of War path (dual-scale inward-only wall-safe feathering)
        float rRaw = texture2D(uSampler, vTextureCoord).r;

        ${pv
                ? `float openRaw = rRaw;`
                : `float v = texture2D(visionTexture, vMaskTextureCoord).r;
             float vWallSafe = smoothstep(0.45, 0.58, v);
             float openRaw = max(rRaw, vWallSafe);`}

        vec2 muv = clamp(vMaskTextureCoord, vec2(0.0), vec2(1.0));
        vec2 extUv = muv * uMaskUvScale + uMaskUvOffset;
        // Zero-erosion dual-scale blend for unexplored darkness (.r), sampled from overscanned mask
        // so off-screen fog continues feathering smoothly into the viewport.
        float softNear = texture2D(uSoftNear, extUv).r;
        float softWide = texture2D(uSoftWide, extUv).r;

        float tNear = clamp((softNear - 0.50) * 2.0, 0.0, 1.0);
        float tWide = clamp((softWide - 0.49) * 1.96, 0.0, 1.0);
        float t = mix(tNear, max(tWide, tNear * 0.75), 0.65);
        float edgeVis = t * mix(0.45, 1.0, t);
        float edgeExp = t * mix(0.68, 1.0, t);
        ${pv
                ? `float u = openRaw * edgeVis;
             gl_FragColor = mix(unexplored, vec4(0.0), u);`
                : `float u = openRaw * mix(edgeExp, edgeVis, vWallSafe);
             // Active vision <-> explored fog boundary: preserve Foundry's native ~7px AlphaBlurFilter
             // inward-only (strictly 0 below 0.48 so walls never leak and never get an 80px dark halo).
             float vSoft = smoothstep(0.48, 0.96, v);
             vec4 revealed = mix(explored, vec4(0.0), vSoft);
             gl_FragColor = mix(unexplored, revealed, u);`}
        gl_FragColor.rgb *= gl_FragColor.a;
      }`;
        }
        _configure(options) {
            if (super._configure)
                super._configure(options);
            this._persistentVision = Boolean(options?.persistentVision);
        }
        _ensureQuarterRTs(screenW, screenH) {
            const qW = Math.max(16, Math.ceil(screenW / 4));
            const qH = Math.max(16, Math.ceil(screenH / 4));
            if (this._rtQ1 && this._rtQW === qW && this._rtQH === qH)
                return;
            this._rtQ1?.destroy(true);
            this._rtQ2?.destroy(true);
            this._rtQ1 = createMaskRT(qW, qH);
            this._rtQ2 = createMaskRT(qW, qH);
            this._rtQW = qW;
            this._rtQH = qH;
        }
        _ensureEighthRTs(screenW, screenH) {
            const eW = Math.max(8, Math.ceil(screenW / 8));
            const eH = Math.max(8, Math.ceil(screenH / 8));
            if (this._rtE1 && this._rtEW === eW && this._rtEH === eH)
                return;
            this._rtE1?.destroy(true);
            this._rtE2?.destroy(true);
            this._rtE1 = createMaskRT(eW, eH);
            this._rtE2 = createMaskRT(eW, eH);
            this._rtEW = eW;
            this._rtEH = eH;
        }
        _destroyRTs() {
            this._rtQ1?.destroy(true);
            this._rtQ2?.destroy(true);
            this._rtE1?.destroy(true);
            this._rtE2?.destroy(true);
            this._rtQ1 = this._rtQ2 = this._rtE1 = this._rtE2 = null;
            this._cachedNearRT = null;
            this._cachedGen = -1;
            this._rtQW = this._rtQH = this._rtEW = this._rtEH = 0;
        }
        destroy() {
            this._destroyRTs();
            if (super.destroy)
                super.destroy();
        }
        apply(filterManager, input, output, clear) {
            if (!_enabled || _radius <= 0) {
                this.uniforms.uSoftFogEnabled = 0.0;
                return super.apply(filterManager, input, output, clear);
            }
            ensureShaders();
            this.calculateMatrix(filterManager);
            const renderer = filterManager.renderer;
            const screenDims = canvas.screenDimensions;
            const screenW = screenDims?.[0] || renderer.screen.width || 1;
            const screenH = screenDims?.[1] || renderer.screen.height || 1;
            const gridSize = canvas.grid?.size || 100;
            const wt = canvas.stage?.worldTransform;
            const tx = wt?.tx ?? 0;
            const ty = wt?.ty ?? 0;
            const stageScale = canvas.stage?.scale?.x || 1;
            const screenRadius = Math.max(4, Math.min(480, gridSize * (_radius / 100) * stageScale));
            const inputW = input.baseTexture.width || screenW;
            const inputH = input.baseTexture.height || screenH;
            const srcFrame = filterManager.activeState?.sourceFrame;
            const offX = srcFrame?.x ?? 0;
            const offY = srcFrame?.y ?? 0;
            const frameW = srcFrame?.width ?? screenW;
            const frameH = srcFrame?.height ?? screenH;
            const uvMinX = 0.5 / inputW;
            const uvMinY = 0.5 / inputH;
            const uvMaxX = Math.max(uvMinX, (frameW - 0.5) / inputW);
            const uvMaxY = Math.max(uvMinY, (frameH - 0.5) / inputH);
            const nearSigma = screenRadius * 0.20;
            const wideSigma = screenRadius * 0.65;
            // Overscan margin around all 4 viewport edges so off-screen fog/map-borders feather smoothly into view
            const padPx = Math.ceil(Math.min(400, Math.max(48, wideSigma * 2.5)) / 8) * 8;
            const extW = screenW + 2 * padPx;
            const extH = screenH + 2 * padPx;
            // Recompute offscreen soft masks ONLY when camera, viewport, radius, or visibility/fog changed.
            // Static frames reuse cached textures directly -> 0 offscreen passes (~0.00 ms GPU overhead!).
            const needRebuild = !this._cachedNearRT
                || !this._rtE1
                || this._cachedGen !== _dirtyGeneration
                || this._cachedTx !== tx
                || this._cachedTy !== ty
                || this._cachedScale !== stageScale
                || this._cachedScreenW !== screenW
                || this._cachedScreenH !== screenH
                || this._cachedRadius !== _radius
                || Boolean(canvas.masks?.vision?.renderDirty);
            if (needRebuild) {
                // Step 1: Combine world-space explored fog + wall-safe vision into overscanned 1/4-res texture
                this._ensureQuarterRTs(extW, extH);
                const cu = _combineShader.uniforms;
                cu.uSampler = input;
                cu.uVisionTex = this.uniforms.visionTexture || PIXI.Texture.EMPTY;
                cu.uPersistentVision = (this._persistentVision || !this.uniforms.visionTexture) ? 1.0 : 0.0;
                cu.uExtSize[0] = extW;
                cu.uExtSize[1] = extH;
                cu.uPadPx[0] = padPx;
                cu.uPadPx[1] = padPx;
                cu.uScreenSize[0] = screenW;
                cu.uScreenSize[1] = screenH;
                cu.uInputUvScale[0] = screenW / inputW;
                cu.uInputUvScale[1] = screenH / inputH;
                cu.uInputUvOffset[0] = -offX / inputW;
                cu.uInputUvOffset[1] = -offY / inputH;
                cu.uInputUvMin[0] = uvMinX;
                cu.uInputUvMin[1] = uvMinY;
                cu.uInputUvMax[0] = uvMaxX;
                cu.uInputUvMax[1] = uvMaxY;
                cu.uMaskTexel[0] = 1 / extW;
                cu.uMaskTexel[1] = 1 / extH;
                // Bind world-space explored fog texture directly so off-screen fog is sampled accurately.
                // On Boundless scenes where ChunkedFog hides canvas.fog.sprite, pre-render BoundlessChunkedFog
                // into _rtQ2 in overscanned coordinates so off-screen explored chunks feather smoothly too.
                const fogSprite = canvas.fog?.sprite;
                const fogTex = fogSprite?.texture;
                const hasFogTex = Boolean(canvas.fog?.fogExploration !== false
                    && fogSprite?.visible
                    && fogTex?.valid
                    && fogSprite.width > 0
                    && fogSprite.height > 0);
                const chunkedFog = (!hasFogTex && canvas.fog?.fogExploration !== false)
                    ? canvas.visibility?.explored?.children?.find((c) => c?.name === "BoundlessChunkedFog" && c.visible && c.children?.length > 0)
                    : null;
                const sceneRect = canvas.dimensions?.sceneRect;
                const refX = hasFogTex ? (fogSprite.x ?? 0) : (sceneRect?.x ?? 0);
                const refY = hasFogTex ? (fogSprite.y ?? 0) : (sceneRect?.y ?? 0);
                const refW = Math.max(1, hasFogTex ? fogSprite.width : (sceneRect?.width ?? 1));
                const refH = Math.max(1, hasFogTex ? fogSprite.height : (sceneRect?.height ?? 1));
                const invScale = 1 / (stageScale || 1);
                cu.uScreenToFogScale[0] = invScale / refW;
                cu.uScreenToFogScale[1] = invScale / refH;
                cu.uScreenToFogOffset[0] = (-tx * invScale - refX) / refW;
                cu.uScreenToFogOffset[1] = (-ty * invScale - refY) / refH;
                if (chunkedFog) {
                    const sxQ = this._rtQW / extW;
                    const syQ = this._rtQH / extH;
                    const extWorldX0 = (-padPx - tx) * invScale;
                    const extWorldY0 = (-padPx - ty) * invScale;
                    const extWorldX1 = (screenW + padPx - tx) * invScale;
                    const extWorldY1 = (screenH + padPx - ty) * invScale;
                    // Temporarily un-cull any chunk sprite overlapping the overscan margin
                    const restoredVis = [];
                    for (const ch of chunkedFog.children) {
                        if (!ch || ch.destroyed || ch.visible)
                            continue;
                        const cx0 = ch.x ?? 0;
                        const cy0 = ch.y ?? 0;
                        const cx1 = cx0 + (ch.width || 0);
                        const cy1 = cy0 + (ch.height || 0);
                        if (cx1 >= extWorldX0 && cx0 <= extWorldX1 && cy1 >= extWorldY0 && cy0 <= extWorldY1) {
                            ch.visible = true;
                            restoredVis.push(ch);
                        }
                    }
                    const mat = new PIXI.Matrix(stageScale * sxQ, 0, 0, stageScale * syQ, (tx + padPx) * sxQ, (ty + padPx) * syQ);
                    renderer.batch.flush();
                    renderer.render(chunkedFog, {
                        renderTexture: this._rtQ2,
                        clear: true,
                        transform: mat,
                        skipUpdateTransform: false
                    });
                    renderer.batch.flush();
                    for (const ch of restoredVis)
                        ch.visible = false;
                    cu.uHasFogTex = 2.0;
                    cu.uFogTex = this._rtQ2;
                    cu.uFogFrameScale[0] = 1;
                    cu.uFogFrameScale[1] = 1;
                    cu.uFogFrameOffset[0] = 0;
                    cu.uFogFrameOffset[1] = 0;
                }
                else if (hasFogTex) {
                    cu.uHasFogTex = 1.0;
                    cu.uFogTex = fogTex;
                    const btW = fogTex.baseTexture?.width || fogTex.width || 1;
                    const btH = fogTex.baseTexture?.height || fogTex.height || 1;
                    const fr = fogTex.frame;
                    cu.uFogFrameScale[0] = (fr?.width ?? btW) / btW;
                    cu.uFogFrameScale[1] = (fr?.height ?? btH) / btH;
                    cu.uFogFrameOffset[0] = (fr?.x ?? 0) / btW;
                    cu.uFogFrameOffset[1] = (fr?.y ?? 0) / btH;
                }
                else {
                    cu.uHasFogTex = 0.0;
                    cu.uFogTex = PIXI.Texture.EMPTY;
                    cu.uFogFrameScale[0] = 1;
                    cu.uFogFrameScale[1] = 1;
                    cu.uFogFrameOffset[0] = 0;
                    cu.uFogFrameOffset[1] = 0;
                }
                runQuadPass(renderer, filterManager, _combineShader, this._rtQ1);
                // Unbind _rtQ2 from uFogTex immediately before blur passes write to _rtQ2 (prevents WebGL feedback loop)
                cu.uFogTex = PIXI.Texture.EMPTY;
                // Step 2: Zero-erosion Dual-Scale Soft Mask (Near on 1/4-res + Wide on 1/8-res)
                // 13-tap linear Gaussian kernel has exact sigma0 = 2.41161 texels:
                //   1/4-res (1 texel = 4 px): 1 pass sigma = 9.6464 * k; 2 passes sigma = 13.6421 * k
                //   1/8-res (1 texel = 8 px): 1 pass sigma = 19.2929 * k; 2 passes sigma = 27.2843 * k
                const bu = _blurShader.uniforms;
                const invQW = 1 / this._rtQW;
                const invQH = 1 / this._rtQH;
                const runBlurPair = (srcA, srcB, stepX, stepY) => {
                    bu.uSampler = srcA;
                    bu.uStep[0] = stepX;
                    bu.uStep[1] = 0;
                    runQuadPass(renderer, filterManager, _blurShader, srcB);
                    bu.uSampler = srcB;
                    bu.uStep[0] = 0;
                    bu.uStep[1] = stepY;
                    runQuadPass(renderer, filterManager, _blurShader, srcA);
                };
                // 2a. Near Gaussian pass on 1/4-res (1 pass covers up to nearSigma = 24px smoothly)
                const nearRT = this._rtQ1;
                const tmpQ = this._rtQ2;
                if (nearSigma <= 24) {
                    const k1 = nearSigma / 9.64644;
                    runBlurPair(nearRT, tmpQ, k1 * invQW, k1 * invQH);
                }
                else {
                    const k1 = nearSigma / 13.64213;
                    runBlurPair(nearRT, tmpQ, k1 * invQW, k1 * invQH);
                    runBlurPair(nearRT, tmpQ, k1 * invQW, k1 * invQH);
                }
                // 2c. Wide Gaussian pass on 1/8-res (downsampled from nearRT -> exact remaining sigma)
                this._ensureEighthRTs(extW, extH);
                const du = _downsampleShader.uniforms;
                du.uSampler = nearRT;
                du.uTexel[0] = invQW;
                du.uTexel[1] = invQH;
                runQuadPass(renderer, filterManager, _downsampleShader, this._rtE1);
                const remSigma = Math.sqrt(Math.max(1, wideSigma * wideSigma - nearSigma * nearSigma));
                const invEW = 1 / this._rtEW;
                const invEH = 1 / this._rtEH;
                if (remSigma <= 52) {
                    const k8 = remSigma / 19.29288;
                    runBlurPair(this._rtE1, this._rtE2, k8 * invEW, k8 * invEH);
                }
                else if (remSigma <= 96) {
                    const k8 = remSigma / 27.28425;
                    runBlurPair(this._rtE1, this._rtE2, k8 * invEW, k8 * invEH);
                    runBlurPair(this._rtE1, this._rtE2, k8 * invEW, k8 * invEH);
                }
                else {
                    const k8 = remSigma / 33.41624; // sqrt(3) * 19.29288
                    runBlurPair(this._rtE1, this._rtE2, k8 * invEW, k8 * invEH);
                    runBlurPair(this._rtE1, this._rtE2, k8 * invEW, k8 * invEH);
                    runBlurPair(this._rtE1, this._rtE2, k8 * invEW, k8 * invEH);
                }
                this._cachedNearRT = nearRT;
                this._cachedGen = _dirtyGeneration;
                this._cachedTx = tx;
                this._cachedTy = ty;
                this._cachedScale = stageScale;
                this._cachedScreenW = screenW;
                this._cachedScreenH = screenH;
                this._cachedRadius = _radius;
            }
            // Step 3: Final composite pass (replaces vanilla 30-fetch full-res blur!)
            this.uniforms.uSoftFogEnabled = 1.0;
            this.uniforms.uSoftNear = this._cachedNearRT;
            this.uniforms.uSoftWide = this._rtE1;
            this.uniforms.uMaskUvScale[0] = screenW / extW;
            this.uniforms.uMaskUvScale[1] = screenH / extH;
            this.uniforms.uMaskUvOffset[0] = padPx / extW;
            this.uniforms.uMaskUvOffset[1] = padPx / extH;
            this.uniforms.uInputTexel[0] = 1 / inputW;
            this.uniforms.uInputTexel[1] = 1 / inputH;
            this.uniforms.uInputUvMin[0] = uvMinX;
            this.uniforms.uInputUvMin[1] = uvMinY;
            this.uniforms.uInputUvMax[0] = uvMaxX;
            this.uniforms.uInputUvMax[1] = uvMaxY;
            this.uniforms.screenDimensions = screenDims;
            filterManager.applyFilter(this, input, output, clear);
        }
    }
    CONFIG.Canvas.visibilityFilter = SoftFogVisibilityFilter;
    _installed = true;
}
/* ─── Foundry Hooks & Public API ─── */
Hooks.once("init", () => {
    game.settings.register(MODULE_ID, `${SK}.enabled`, {
        name: "showstopper.SoftFog.Enabled.Name",
        hint: "showstopper.SoftFog.Enabled.Hint",
        scope: "client",
        config: false,
        type: Boolean,
        default: DEFAULTS.enabled,
        onChange: () => {
            syncCache();
            refreshCanvas();
        }
    });
    game.settings.register(MODULE_ID, `${SK}.radius`, {
        name: "showstopper.SoftFog.Radius.Name",
        hint: "showstopper.SoftFog.Radius.Hint",
        scope: "client",
        config: false,
        type: Number,
        default: DEFAULTS.radius,
        onChange: () => {
            syncCache();
            refreshCanvas();
        }
    });
    syncCache();
    installVisibilityFilter();
    registerAPI("softFog", {
        isEnabled: () => _enabled,
        async setEnabled(value) {
            await game.settings.set(MODULE_ID, `${SK}.enabled`, Boolean(value));
            syncCache();
            refreshCanvas();
        },
        getRadius: () => _radius,
        async setRadius(value) {
            const clamped = Math.max(15, Math.min(200, Number(value) || DEFAULTS.radius));
            await game.settings.set(MODULE_ID, `${SK}.radius`, clamped);
            syncCache();
            refreshCanvas();
        },
        setPreview(enabled, radius) {
            _enabled = Boolean(enabled);
            _radius = Math.max(15, Math.min(200, Number(radius) || DEFAULTS.radius));
            markFogDirty();
            refreshCanvas();
        },
        clearPreview() {
            syncCache();
            refreshCanvas();
        },
        openSettings: () => globalThis.showstopper?.immersiveVision?.openSettings?.("fog")
    });
});
Hooks.on("visibilityRefresh", markFogDirty);
Hooks.on("sightRefresh", markFogDirty);
Hooks.on("lightingRefresh", markFogDirty);
Hooks.on("updateFogExploration", markFogDirty);
Hooks.on("drawFog", markFogDirty);
Hooks.on("canvasReady", markFogDirty);
Hooks.on("canvasPan", markFogDirty);
Hooks.on("canvasTearDown", () => {
    markFogDirty();
    const filter = canvas?.visibility?.filter;
    if (filter && typeof filter._destroyRTs === "function") {
        filter._destroyRTs();
    }
});
