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
// Combine unexplored/explored (uSampler) + active vision (uVisionTex) into 1/4-res mask.
// Uses 2x2 bilinear box filter (4x4 logical px footprint) to eliminate shimmer during panning.
// Strict threshold on visionTexture (0.45..0.55) clips Foundry's symmetric 4px vision blur
// so light/vision NEVER leaks through walls into unexplored areas.
const COMBINE_FRAG = `
precision highp float;
varying vec2 vUv;
uniform sampler2D uSampler;
uniform sampler2D uVisionTex;
uniform float uPersistentVision;
uniform vec2 uInputUvScale;
uniform vec2 uInputUvOffset;
uniform vec2 uInputUvMin;
uniform vec2 uInputUvMax;
uniform vec2 uMaskTexel;

float sampleOpen(vec2 muv) {
  vec2 cmuv = clamp(muv, vec2(0.0), vec2(1.0));
  vec2 iuv = clamp(cmuv * uInputUvScale + uInputUvOffset, uInputUvMin, uInputUvMax);
  float r = texture2D(uSampler, iuv).r;
  if (uPersistentVision > 0.5) return r;
  float v = texture2D(uVisionTex, cmuv).r;
  float vStrict = smoothstep(0.45, 0.55, v);
  return max(r, vStrict);
}

void main(void) {
  vec2 o = uMaskTexel;
  float s = 0.25 * (
    sampleOpen(vUv + vec2(-o.x, -o.y)) +
    sampleOpen(vUv + vec2( o.x, -o.y)) +
    sampleOpen(vUv + vec2(-o.x,  o.y)) +
    sampleOpen(vUv + vec2( o.x,  o.y))
  );
  gl_FragColor = vec4(s, s, s, 1.0);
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
  gl_FragColor = vec4(s, s, s, 1.0);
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
  gl_FragColor = vec4(sum, sum, sum, 1.0);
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
            uPersistentVision: 0,
            uInputUvScale: new Float32Array([1, 1]),
            uInputUvOffset: new Float32Array([0, 0]),
            uInputUvMin: new Float32Array([0, 0]),
            uInputUvMax: new Float32Array([1, 1]),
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
        // Zero-erosion dual-scale blend: keeps full 10ft/wall radius intact while stretching a silky
        // ~170px falloff inward. On a straight wall soft == 0.50 -> t == 0.0 (zero bleed past walls).
        float softNear = texture2D(uSoftNear, muv).r;
        float softWide = texture2D(uSoftWide, muv).r;
        float tNear = clamp((softNear - 0.50) * 2.0, 0.0, 1.0);
        float tWide = clamp((softWide - 0.49) * 1.96, 0.0, 1.0);
        // Balanced perceptual curve (~pow(t, 1.32)): soft exit from black without shrinking radius
        float t = mix(tNear, tWide, 0.65);
        float edge = t * mix(0.45, 1.0, t);
        // Multiplying by openRaw guarantees 0.000 behind thin walls, pillars, and narrow closed rooms.
        float u = openRaw * edge;

        ${pv
                ? `gl_FragColor = mix(unexplored, vec4(0.0), u);`
                : `vec4 revealed = mix(explored, vec4(0.0), v);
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
                // Step 1: Combine raw explored + wall-safe vision into 1/4-res texture
                this._ensureQuarterRTs(screenW, screenH);
                const cu = _combineShader.uniforms;
                cu.uSampler = input;
                cu.uVisionTex = this.uniforms.visionTexture || PIXI.Texture.EMPTY;
                cu.uPersistentVision = (this._persistentVision || !this.uniforms.visionTexture) ? 1.0 : 0.0;
                cu.uInputUvScale[0] = screenW / inputW;
                cu.uInputUvScale[1] = screenH / inputH;
                cu.uInputUvOffset[0] = -offX / inputW;
                cu.uInputUvOffset[1] = -offY / inputH;
                cu.uInputUvMin[0] = uvMinX;
                cu.uInputUvMin[1] = uvMinY;
                cu.uInputUvMax[0] = uvMaxX;
                cu.uInputUvMax[1] = uvMaxY;
                cu.uMaskTexel[0] = 1 / screenW;
                cu.uMaskTexel[1] = 1 / screenH;
                runQuadPass(renderer, filterManager, _combineShader, this._rtQ1);
                // Step 2: Zero-erosion Dual-Scale Soft Mask (Near on 1/4-res + Wide on 1/8-res)
                // 13-tap linear Gaussian kernel has exact sigma0 = 2.41161 texels:
                //   1/4-res (1 texel = 4 px): 1 pass sigma = 9.6464 * k; 2 passes sigma = 13.6421 * k
                //   1/8-res (1 texel = 8 px): 1 pass sigma = 19.2929 * k; 2 passes sigma = 27.2843 * k
                const bu = _blurShader.uniforms;
                const invQW = 1 / this._rtQW;
                const invQH = 1 / this._rtQH;
                const nearSigma = screenRadius * 0.20;
                const wideSigma = screenRadius * 0.65;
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
                this._ensureEighthRTs(screenW, screenH);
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
/* ─── Settings Dialog (ApplicationV2) ─── */
const { HandlebarsApplicationMixin, ApplicationV2 } = foundry.applications.api;
function readDoorLightingEnabled() {
    try {
        const val = game.settings.get(MODULE_ID, "doorLighting.enabled");
        if (typeof val === "boolean")
            return val;
    }
    catch { /* fallback if doorLighting is not registered yet */ }
    return true;
}
class SoftFogConfig extends HandlebarsApplicationMixin(ApplicationV2) {
    _savedEnabled = DEFAULTS.enabled;
    _savedRadius = DEFAULTS.radius;
    _committed = false;
    static DEFAULT_OPTIONS = {
        id: "sst-soft-fog-cfg",
        classes: ["showstopper-app", "effect-settings-dialog"],
        tag: "form",
        form: {
            handler: SoftFogConfig._submit,
            closeOnSubmit: true
        },
        window: {
            title: "showstopper.SoftFog.Title",
            icon: "fas fa-smog"
        },
        position: { width: 440 }
    };
    static PARTS = {
        form: { template: `modules/${MODULE_ID}/templates/soft-fog-config.hbs` }
    };
    async _prepareContext() {
        this._savedEnabled = Boolean(readSetting("enabled"));
        this._savedRadius = Number(readSetting("radius"));
        this._committed = false;
        return {
            enabled: this._savedEnabled,
            radius: this._savedRadius,
            isGM: Boolean(game.user?.isGM),
            doorLightingEnabled: readDoorLightingEnabled()
        };
    }
    static async _submit(_event, _form, formData) {
        const d = formData.object;
        const enabled = Boolean(d.enabled);
        const radius = Math.max(15, Math.min(200, Number(d.radius) || DEFAULTS.radius));
        this._committed = true;
        await game.settings.set(MODULE_ID, `${SK}.enabled`, enabled);
        await game.settings.set(MODULE_ID, `${SK}.radius`, radius);
        if (game.user?.isGM) {
            const doorInput = _form?.querySelector?.('input[name="doorLightingEnabled"]');
            if (doorInput || "doorLightingEnabled" in d) {
                const nextDoor = doorInput ? Boolean(doorInput.checked) : Boolean(d.doorLightingEnabled);
                if (nextDoor !== readDoorLightingEnabled()) {
                    await game.settings.set(MODULE_ID, "doorLighting.enabled", nextDoor);
                }
            }
        }
        syncCache();
        refreshCanvas();
    }
    _onRender() {
        const enabledInput = this.element.querySelector('input[name="enabled"]');
        const range = this.element.querySelector('input[type="range"][name="radius"]');
        const num = this.element.querySelector('input[type="number"]');
        const subRows = this.element.querySelectorAll('[data-fog-sub="true"]');
        const syncSubDisabled = () => {
            const on = Boolean(enabledInput?.checked);
            subRows.forEach((row) => row.classList.toggle("is-sub-disabled", !on));
        };
        const applyPreview = () => {
            if (enabledInput)
                _enabled = Boolean(enabledInput.checked);
            if (range)
                _radius = Math.max(15, Math.min(200, Number(range.value) || DEFAULTS.radius));
            syncSubDisabled();
            markFogDirty();
            refreshCanvas();
        };
        syncSubDisabled();
        enabledInput?.addEventListener("change", applyPreview);
        if (range && num) {
            range.addEventListener("input", () => {
                num.value = range.value;
                applyPreview();
            });
            num.addEventListener("input", () => {
                const c = Math.max(+range.min, Math.min(+range.max, +num.value || DEFAULTS.radius));
                range.value = String(c);
                applyPreview();
            });
            num.addEventListener("change", () => {
                const c = Math.max(+range.min, Math.min(+range.max, +num.value || DEFAULTS.radius));
                num.value = String(c);
                range.value = String(c);
                applyPreview();
            });
        }
    }
    _onClose(options) {
        if (super._onClose)
            super._onClose(options);
        if (!this._committed) {
            _enabled = this._savedEnabled;
            _radius = this._savedRadius;
            markFogDirty();
            refreshCanvas();
        }
    }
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
    game.settings.registerMenu(MODULE_ID, `${SK}.menu`, {
        name: "showstopper.SoftFog.MenuName",
        label: "showstopper.SoftFog.MenuLabel",
        hint: "showstopper.SoftFog.MenuHint",
        icon: "fas fa-smog",
        type: SoftFogConfig,
        restricted: false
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
        openSettings: () => new SoftFogConfig().render(true)
    });
});
Hooks.on("visibilityRefresh", markFogDirty);
Hooks.on("sightRefresh", markFogDirty);
Hooks.on("lightingRefresh", markFogDirty);
Hooks.on("canvasReady", markFogDirty);
Hooks.on("canvasPan", markFogDirty);
Hooks.on("canvasTearDown", () => {
    markFogDirty();
    const filter = canvas?.visibility?.filter;
    if (filter && typeof filter._destroyRTs === "function") {
        filter._destroyRTs();
    }
});
export { SoftFogConfig };
