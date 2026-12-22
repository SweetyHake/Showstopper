import { registerAPI } from "../core/runtime.mjs";
import { clamp, getTokenActorSafe } from "../core/math-utils.mjs";
import { registerBaseLightUniformsHook } from "../core/light-uniforms-hook.mjs";
import { registerLightingShaderUniformsHook, registerLightingShaderCreateHook } from "../core/lighting-shader-hook.mjs";
/* ─── Constants & Defaults ─── */
const MODULE_ID = "showstopper";
const SK = "immersiveVision";
const SPILL_PREFIX = "ss-outdoor-spill.";
const WORLD_DEFAULTS = {
    lightsEnabled: true,
    lightSoftEdge: 65,
    lightPhotometric: 65,
    visionSoftEdge: 55,
    peripheralEnabled: true,
    peripheralStart: 65,
    peripheralRange: 10,
    peripheralBlur: 0,
    peripheralDesat: 40,
    peripheralDim: 20,
    profilesEnabled: true,
    profilesAuto: true
};
const CLIENT_DEFAULTS = {
    clientEnabled: true,
    clientPeripheralScale: 100
};
const OUTDOOR_DEFAULTS = {
    preset: "off",
    direction: "surround",
    spillRadius: 10,
    intensity: 65,
    softness: 85
};
const VISION_PROFILES = {
    default: {
        id: "default",
        labelKey: "showstopper.ImmersiveVision.Profiles.Default",
        tint: [1.0, 1.0, 1.0],
        tintStrength: 0.0,
        saturation: 0.0,
        contrast: 0.0,
        brightness: 0.0,
        lowLightBoost: 0.0,
        periphBlurMul: 1.0,
        periphDesatMul: 1.0,
        periphStartOffset: 0.0
    },
    elf: {
        id: "elf",
        labelKey: "showstopper.ImmersiveVision.Profiles.Elf",
        tint: [0.88, 0.95, 1.08],
        tintStrength: 0.28,
        saturation: 0.06,
        contrast: 0.06,
        brightness: 0.03,
        lowLightBoost: 0.35,
        periphBlurMul: 0.72,
        periphDesatMul: 0.75,
        periphStartOffset: 0.08
    },
    dwarf: {
        id: "dwarf",
        labelKey: "showstopper.ImmersiveVision.Profiles.Dwarf",
        tint: [1.06, 0.96, 0.86],
        tintStrength: 0.24,
        saturation: -0.14,
        contrast: 0.14,
        brightness: 0.02,
        lowLightBoost: 0.28,
        periphBlurMul: 0.85,
        periphDesatMul: 1.05,
        periphStartOffset: 0.03
    },
    beast: {
        id: "beast",
        labelKey: "showstopper.ImmersiveVision.Profiles.Beast",
        tint: [1.08, 1.02, 0.85],
        tintStrength: 0.26,
        saturation: -0.24,
        contrast: 0.18,
        brightness: 0.04,
        lowLightBoost: 0.45,
        periphBlurMul: 1.15,
        periphDesatMul: 1.25,
        periphStartOffset: -0.05
    },
    dragon: {
        id: "dragon",
        labelKey: "showstopper.ImmersiveVision.Profiles.Dragon",
        tint: [1.14, 0.95, 0.78],
        tintStrength: 0.30,
        saturation: 0.14,
        contrast: 0.16,
        brightness: 0.05,
        lowLightBoost: 0.42,
        periphBlurMul: 0.50,
        periphDesatMul: 0.60,
        periphStartOffset: 0.14
    },
    undead: {
        id: "undead",
        labelKey: "showstopper.ImmersiveVision.Profiles.Undead",
        tint: [0.76, 0.90, 1.08],
        tintStrength: 0.42,
        saturation: -0.45,
        contrast: 0.15,
        brightness: 0.0,
        lowLightBoost: 0.40,
        periphBlurMul: 0.80,
        periphDesatMul: 1.30,
        periphStartOffset: 0.0
    },
    fey: {
        id: "fey",
        labelKey: "showstopper.ImmersiveVision.Profiles.Fey",
        tint: [0.96, 0.88, 1.14],
        tintStrength: 0.28,
        saturation: 0.18,
        contrast: 0.05,
        brightness: 0.04,
        lowLightBoost: 0.32,
        periphBlurMul: 0.78,
        periphDesatMul: 0.65,
        periphStartOffset: 0.06
    },
    none: {
        id: "none",
        labelKey: "showstopper.ImmersiveVision.Profiles.None",
        tint: [1.0, 1.0, 1.0],
        tintStrength: 0.0,
        saturation: 0.0,
        contrast: 0.0,
        brightness: 0.0,
        lowLightBoost: 0.0,
        periphBlurMul: 0.0,
        periphDesatMul: 0.0,
        periphStartOffset: 0.0
    }
};
const OUTDOOR_PRESETS = {
    off: { id: "off", labelKey: "showstopper.ImmersiveVision.Outdoor.PresetOff", color: "#ffffff", alpha: 0, luminosity: 0, brightMul: 0 },
    daylight: { id: "daylight", labelKey: "showstopper.ImmersiveVision.Outdoor.PresetDaylight", color: "#fff5df", alpha: 0.30, luminosity: 0.58, brightMul: 0.58 },
    sunset: { id: "sunset", labelKey: "showstopper.ImmersiveVision.Outdoor.PresetSunset", color: "#ff9248", alpha: 0.44, luminosity: 0.46, brightMul: 0.45 },
    moonlight: { id: "moonlight", labelKey: "showstopper.ImmersiveVision.Outdoor.PresetMoonlight", color: "#8db8ff", alpha: 0.38, luminosity: 0.26, brightMul: 0.28 },
    starlight: { id: "starlight", labelKey: "showstopper.ImmersiveVision.Outdoor.PresetStarlight", color: "#5e78c8", alpha: 0.32, luminosity: 0.14, brightMul: 0.15 },
    overcast: { id: "overcast", labelKey: "showstopper.ImmersiveVision.Outdoor.PresetOvercast", color: "#d8e4f2", alpha: 0.24, luminosity: 0.42, brightMul: 0.50 }
};
const OUTDOOR_DIRECTIONS = [
    { id: "surround", labelKey: "showstopper.ImmersiveVision.Outdoor.DirSurround" },
    { id: "top", labelKey: "showstopper.ImmersiveVision.Outdoor.DirTop" },
    { id: "bottom", labelKey: "showstopper.ImmersiveVision.Outdoor.DirBottom" },
    { id: "left", labelKey: "showstopper.ImmersiveVision.Outdoor.DirLeft" },
    { id: "right", labelKey: "showstopper.ImmersiveVision.Outdoor.DirRight" },
    { id: "top-left", labelKey: "showstopper.ImmersiveVision.Outdoor.DirTopLeft" },
    { id: "top-right", labelKey: "showstopper.ImmersiveVision.Outdoor.DirTopRight" },
    { id: "bottom-left", labelKey: "showstopper.ImmersiveVision.Outdoor.DirBottomLeft" },
    { id: "bottom-right", labelKey: "showstopper.ImmersiveVision.Outdoor.DirBottomRight" }
];
/* ─── Cached Runtime State (Zero-Alloc Reads Per Frame) ─── */
const _cfg = {
    ...WORLD_DEFAULTS,
    ...CLIENT_DEFAULTS
};
let _shadersPatched = false;
let _sourcesPatched = false;
let _postFilter = null;
let _outdoorSources = [];
let _outdoorPreviewOverride = null;
let _tokenEyePreviewTokenId = null;
let _tokenEyePreviewActive = false;
function readSetting(key, fallback) {
    try {
        return game.settings.get(MODULE_ID, `${SK}.${key}`);
    }
    catch {
        return fallback;
    }
}
function syncCache() {
    _cfg.lightsEnabled = Boolean(readSetting("lightsEnabled", WORLD_DEFAULTS.lightsEnabled));
    _cfg.lightSoftEdge = clamp(Number(readSetting("lightSoftEdge", WORLD_DEFAULTS.lightSoftEdge)), 0, 100);
    _cfg.lightPhotometric = clamp(Number(readSetting("lightPhotometric", WORLD_DEFAULTS.lightPhotometric)), 0, 100);
    _cfg.visionSoftEdge = clamp(Number(readSetting("visionSoftEdge", WORLD_DEFAULTS.visionSoftEdge)), 0, 100);
    _cfg.peripheralEnabled = Boolean(readSetting("peripheralEnabled", WORLD_DEFAULTS.peripheralEnabled));
    _cfg.peripheralStart = clamp(Number(readSetting("peripheralStart", WORLD_DEFAULTS.peripheralStart)), 30, 90);
    _cfg.peripheralRange = clamp(Number(readSetting("peripheralRange", WORLD_DEFAULTS.peripheralRange)), 3, 30);
    _cfg.peripheralBlur = clamp(Number(readSetting("peripheralBlur", WORLD_DEFAULTS.peripheralBlur)), 0, 100);
    _cfg.peripheralDesat = clamp(Number(readSetting("peripheralDesat", WORLD_DEFAULTS.peripheralDesat)), 0, 100);
    _cfg.peripheralDim = clamp(Number(readSetting("peripheralDim", WORLD_DEFAULTS.peripheralDim)), 0, 100);
    _cfg.profilesEnabled = Boolean(readSetting("profilesEnabled", WORLD_DEFAULTS.profilesEnabled));
    _cfg.profilesAuto = Boolean(readSetting("profilesAuto", WORLD_DEFAULTS.profilesAuto));
    _cfg.clientEnabled = Boolean(readSetting("clientEnabled", CLIENT_DEFAULTS.clientEnabled));
    _cfg.clientPeripheralScale = clamp(Number(readSetting("clientPeripheralScale", CLIENT_DEFAULTS.clientPeripheralScale)), 0, 150);
}
let _outdoorSpillCacheScene = null;
let _outdoorSpillCacheRaw = undefined;
let _outdoorSpillCacheVal = null;
const _resolvedLightCurveScratch = { softEdge: 0, photo: 0 };
function getSceneOutdoorSpill(scene) {
    if (_outdoorPreviewOverride)
        return _outdoorPreviewOverride;
    const s = scene ?? canvas?.scene;
    const raw = s?.flags?.[MODULE_ID]?.outdoorSpill;
    if (s === _outdoorSpillCacheScene && raw === _outdoorSpillCacheRaw && _outdoorSpillCacheVal) {
        return _outdoorSpillCacheVal;
    }
    const val = (!raw || typeof raw !== "object")
        ? { ...OUTDOOR_DEFAULTS }
        : {
            preset: (typeof raw.preset === "string" && raw.preset in OUTDOOR_PRESETS) ? raw.preset : OUTDOOR_DEFAULTS.preset,
            direction: OUTDOOR_DIRECTIONS.some(d => d.id === raw.direction) ? raw.direction : OUTDOOR_DEFAULTS.direction,
            spillRadius: clamp(Number(raw.spillRadius ?? OUTDOOR_DEFAULTS.spillRadius), 3, 25),
            intensity: clamp(Number(raw.intensity ?? OUTDOOR_DEFAULTS.intensity), 10, 100),
            softness: clamp(Number(raw.softness ?? OUTDOOR_DEFAULTS.softness), 20, 100)
        };
    _outdoorSpillCacheScene = s;
    _outdoorSpillCacheRaw = raw;
    _outdoorSpillCacheVal = val;
    return val;
}
function refreshLightingAndVision(reinitLights = false) {
    if (!canvas?.ready || !canvas.perception)
        return;
    canvas.perception.update(reinitLights
        ? { initializeLighting: true, refreshLighting: true, refreshVision: true }
        : { refreshLightSources: true, refreshLighting: true, refreshVisionSources: true, refreshVision: true });
    if (canvas.app?.renderer)
        canvas.app.render();
}
/* ─── Subsystem 1: Soft Light Edges & Photometric Falloff Shaders ─── */
function patchAdaptiveLightingShaders() {
    if (_shadersPatched)
        return;
    const ALS = foundry.canvas?.rendering?.shaders?.AdaptiveLightingShader;
    if (!ALS)
        return;
    _shadersPatched = true;
    // 1) Inject uniform declarations into AdaptiveLightingShader.FRAGMENT_UNIFORMS (inherited by ALL light/vision shaders)
    registerLightingShaderUniformsHook((base) => {
        if (base.includes("ssSoftEdge"))
            return base;
        return `${base}\n  uniform float ssSoftEdge;\n  uniform float ssPhotoStrength;\n`;
    });
    // 2) Smooth bright-to-dim transition without harsh concentric rings
    ALS.SWITCH_COLOR = `
    vec3 switchColor( in vec3 innerColor, in vec3 outerColor, in float dist ) {
      float effAtt = max(attenuation, max(ssSoftEdge, ssPhotoStrength));
      float attenuationStrength = effAtt * 0.7;
      float lowerEdge = 0.99 - attenuationStrength;
      float upperEdge = 1.01 + attenuationStrength;
      float t = smoothstep(ratio * lowerEdge, clamp(ratio * upperEdge, 0.0001, 1.0), dist);
      if ( !globalLight && (ssPhotoStrength > 0.001) ) {
        float pBlend = smoothstep(max(0.0, ratio * 0.35), min(1.0, ratio + 0.45 * (1.0 - ratio) + 0.15), dist);
        t = mix(t, pBlend, ssPhotoStrength * 0.75);
      }
      return mix(innerColor, outerColor, t);
    }`;
    // 3) Photometric inverse-square falloff + soft outer edge (strictly 0 at dist=1, vanilla when disabled)
    ALS.FALLOFF = `
    float ssVanillaFall = (attenuation != 0.0) ? smoothstep(1.0, 1.0 - attenuation, dist) : 1.0;
    if ( !globalLight && ((ssSoftEdge > 0.001) || (ssPhotoStrength > 0.001)) ) {
      float effAtt = max(attenuation, ssSoftEdge * 0.85);
      float softOuter = (effAtt > 0.001) ? smoothstep(1.0, max(0.0, 1.0 - effAtt), dist) : 1.0;
      float targetFall = softOuter;
      if ( ssPhotoStrength > 0.001 ) {
        float k = mix(0.4, 2.2, ssPhotoStrength);
        float invMax = 1.0 / (1.0 + k);
        float invSq = clamp((1.0 / (1.0 + k * dist * dist) - invMax) / (1.0 - invMax), 0.0, 1.0);
        float taper = smoothstep(1.0, 0.86, dist);
        float photo = invSq * taper;
        float coreBoost = smoothstep(min(1.0, ratio + 0.45), 0.0, dist);
        photo = mix(photo, max(photo, softOuter), 0.48 * coreBoost);
        targetFall = mix(softOuter, photo, ssPhotoStrength * 0.75);
      }
      depth *= targetFall;
    } else {
      depth *= ssVanillaFall;
    }
  `;
    // 4) Ensure every created shader instance carries 0.0 fallback for ssSoftEdge/ssPhotoStrength
    // (AbstractBaseShader.create strips unknown keys via insertKeys: false before constructing the shader).
    registerLightingShaderCreateHook((shader, defaultUniforms) => {
        const u = shader?.uniforms;
        if (u) {
            if (u.ssSoftEdge === undefined)
                u.ssSoftEdge = defaultUniforms?.ssSoftEdge ?? 0.0;
            if (u.ssPhotoStrength === undefined)
                u.ssPhotoStrength = defaultUniforms?.ssPhotoStrength ?? 0.0;
        }
    });
}
function resolveLightCurveForSource(source) {
    _resolvedLightCurveScratch.softEdge = 0;
    _resolvedLightCurveScratch.photo = 0;
    if (!_cfg.clientEnabled || !_cfg.lightsEnabled)
        return _resolvedLightCurveScratch;
    const GlobalCls = foundry.canvas?.sources?.GlobalLightSource;
    if (GlobalCls && source instanceof GlobalCls)
        return _resolvedLightCurveScratch;
    const DarknessCls = foundry.canvas?.sources?.PointDarknessSource;
    if (DarknessCls && source instanceof DarknessCls)
        return _resolvedLightCurveScratch;
    // Check per-light override flag (AmbientLightDocument or TokenDocument)
    const doc = source?.object?.document;
    const ov = doc?.flags?.[MODULE_ID]?.immersiveLight;
    if (ov && typeof ov === "object") {
        if (ov.mode === "off")
            return _resolvedLightCurveScratch;
        if (ov.mode === "custom") {
            _resolvedLightCurveScratch.softEdge = clamp(Number(ov.softEdge ?? _cfg.lightSoftEdge), 0, 100) / 100;
            _resolvedLightCurveScratch.photo = clamp(Number(ov.photometric ?? _cfg.lightPhotometric), 0, 100) / 100;
            return _resolvedLightCurveScratch;
        }
    }
    // Outdoor spill virtual sources use their own high-softness photometric tail
    if (typeof source?.sourceId === "string" && source.sourceId.startsWith(SPILL_PREFIX)) {
        const spill = getSceneOutdoorSpill();
        _resolvedLightCurveScratch.softEdge = clamp(spill.softness, 20, 100) / 100;
        _resolvedLightCurveScratch.photo = 0.55;
        return _resolvedLightCurveScratch;
    }
    _resolvedLightCurveScratch.softEdge = _cfg.lightSoftEdge / 100;
    _resolvedLightCurveScratch.photo = _cfg.lightPhotometric / 100;
    return _resolvedLightCurveScratch;
}
function patchLightAndVisionSources() {
    if (_sourcesPatched)
        return;
    _sourcesPatched = true;
    // BaseLightSource#_updateCommonUniforms (shared hook with door-lighting)
    registerBaseLightUniformsHook((source, shader) => {
        const u = shader?.uniforms;
        if (!u)
            return;
        const { softEdge, photo } = resolveLightCurveForSource(source);
        u.ssSoftEdge = softEdge;
        u.ssPhotoStrength = photo;
    });
    // PointVisionSource#_updateCommonUniforms
    if (typeof libWrapper?.register !== "function")
        return;
    const VisionCls = foundry.canvas?.sources?.PointVisionSource;
    if (VisionCls?.prototype?._updateCommonUniforms) {
        const wrapVisionUniforms = function (wrapped, shader) {
            wrapped.call(this, shader);
            const u = shader?.uniforms;
            if (!u)
                return;
            if (_cfg.clientEnabled && _cfg.visionSoftEdge > 0 && !this.isBlinded) {
                u.ssSoftEdge = _cfg.visionSoftEdge / 100;
                u.ssPhotoStrength = 0.0;
            }
            else {
                u.ssSoftEdge = 0.0;
                u.ssPhotoStrength = 0.0;
            }
        };
        libWrapper.register(MODULE_ID, "foundry.canvas.sources.PointVisionSource.prototype._updateCommonUniforms", wrapVisionUniforms, "WRAPPER");
    }
}
/* ─── Subsystem 2 & 3: Creature Vision Profiles + Peripheral Vision Filter ─── */
const _autoProfileCache = new WeakMap();
function autoDetectProfileId(token) {
    const actor = getTokenActorSafe(token, { allowBaseFallback: true });
    if (!actor)
        return "default";
    const sys = actor.system ?? {};
    const rawType = sys.details?.type?.value ?? sys.details?.type ?? "";
    const rawRace = sys.details?.race?.name ?? sys.details?.race ?? sys.details?.species?.name ?? sys.details?.species ?? "";
    const rawSubtype = sys.details?.type?.subtype ?? "";
    const cacheKey = `${rawType}|${rawRace}|${rawSubtype}`;
    const cached = _autoProfileCache.get(actor);
    if (cached && cached.key === cacheKey)
        return cached.profileId;
    const typeVal = String(rawType).toLowerCase();
    const raceRaw = String(rawRace).toLowerCase();
    const subtype = String(rawSubtype).toLowerCase();
    const combined = `${typeVal} ${raceRaw} ${subtype}`;
    let profileId = "default";
    if (typeVal === "undead" || /\b(undead|нежить|vampire|вампир|lich|лич|skeleton|скелет|zombie|зомби|ghost|призрак)\b/.test(combined)) {
        profileId = "undead";
    }
    else if (typeVal === "dragon" || /\b(dragon|дракон|dragonborn|драконорожд|kobold|кобольд|lizardfolk|ящеролюд)\b/.test(combined)) {
        profileId = "dragon";
    }
    else if (typeVal === "beast" || typeVal === "monstrosity" || /\b(tabaxi|табакси|shifter|шифтер|leonin|леонин|werewolf|оборотень|wolf|волк|cat|кошк)\b/.test(combined)) {
        profileId = "beast";
    }
    else if (/\b(dwarf|дварф|дворф|duergar|дуэргар|gnome|гном|svirfneblin|свирфнеблин)\b/.test(combined)) {
        profileId = "dwarf";
    }
    else if (typeVal === "fey" || /\b(elf|эльф|drow|дроу|eladrin|эладрин|shadar|шадар|half-elf|полуэльф|tiefling|тифлинг)\b/.test(combined)) {
        profileId = typeVal === "fey" ? "fey" : "elf";
    }
    else if (typeVal === "celestial" || typeVal === "fiend" || typeVal === "aberration") {
        profileId = "fey";
    }
    _autoProfileCache.set(actor, { key: cacheKey, profileId });
    return profileId;
}
function resolveTokenProfile(token) {
    if (!_cfg.profilesEnabled || !token)
        return VISION_PROFILES.default;
    const doc = token.document ?? token;
    const explicit = doc?.flags?.[MODULE_ID]?.visionProfile;
    if (explicit && explicit !== "auto" && explicit in VISION_PROFILES) {
        return VISION_PROFILES[explicit];
    }
    if (_cfg.profilesAuto) {
        const autoId = autoDetectProfileId(token);
        return VISION_PROFILES[autoId] ?? VISION_PROFILES.default;
    }
    return VISION_PROFILES.default;
}
const POST_FRAG = `
precision highp float;
varying vec2 vTextureCoord;
uniform sampler2D uSampler;

uniform vec2 uInputSize;
uniform vec2 uInputOffset;
uniform vec2 uUvMin;
uniform vec2 uUvMax;
uniform vec2 uTexel;

uniform int uObsCount;
uniform vec2 uObsPos[4];
uniform float uObsRadius[4];

uniform float uPeriphEnabled;
uniform float uPeriphStart;
uniform float uPeriphBlur;
uniform float uPeriphDesat;
uniform float uPeriphDim;

uniform float uProfileEnabled;
uniform vec3 uProfTint;
uniform float uProfTintStrength;
uniform float uProfSaturation;
uniform float uProfContrast;
uniform float uProfBrightness;
uniform float uProfLowLight;
uniform float uDarknessLevel;

float getLuma(vec3 c) {
  return dot(c, vec3(0.299, 0.587, 0.114));
}

vec3 sampleRingBlur(vec2 uv, float pxRadius) {
  vec2 o = uTexel * pxRadius;
  vec2 d = o * 0.70710678;
  vec3 acc = texture2D(uSampler, uv).rgb * 0.32;
  acc += texture2D(uSampler, clamp(uv + vec2( o.x,  0.0), uUvMin, uUvMax)).rgb * 0.095;
  acc += texture2D(uSampler, clamp(uv + vec2(-o.x,  0.0), uUvMin, uUvMax)).rgb * 0.095;
  acc += texture2D(uSampler, clamp(uv + vec2( 0.0,  o.y), uUvMin, uUvMax)).rgb * 0.095;
  acc += texture2D(uSampler, clamp(uv + vec2( 0.0, -o.y), uUvMin, uUvMax)).rgb * 0.095;
  acc += texture2D(uSampler, clamp(uv + vec2( d.x,  d.y), uUvMin, uUvMax)).rgb * 0.075;
  acc += texture2D(uSampler, clamp(uv + vec2(-d.x,  d.y), uUvMin, uUvMax)).rgb * 0.075;
  acc += texture2D(uSampler, clamp(uv + vec2( d.x, -d.y), uUvMin, uUvMax)).rgb * 0.075;
  acc += texture2D(uSampler, clamp(uv + vec2(-d.x, -d.y), uUvMin, uUvMax)).rgb * 0.075;
  return acc;
}

void main() {
  vec4 base = texture2D(uSampler, vTextureCoord);
  vec3 col = base.rgb;

  // 1) Peripheral Vision (smooth radial blur, desaturation & subtle dimming near outer sight edge)
  if ( uPeriphEnabled > 0.5 && uObsCount > 0 ) {
    vec2 screenPx = vTextureCoord * uInputSize + uInputOffset;
    float minNorm = 9999.0;
    for (int i = 0; i < 4; i++) {
      if (i >= uObsCount) break;
      float r = max(1.0, uObsRadius[i]);
      float nd = distance(screenPx, uObsPos[i]) / r;
      if (nd < minNorm) minNorm = nd;
    }

    float p = smoothstep(uPeriphStart, 1.06, minNorm);
    if (p > 0.001) {
      if (uPeriphBlur > 0.001) {
        float blurPx = p * mix(0.35, 1.0, p) * uPeriphBlur * 2.4;
        if (blurPx > 0.05) {
          col = sampleRingBlur(vTextureCoord, blurPx);
        }
      }
      if (uPeriphDesat > 0.001) {
        float lumP = getLuma(col);
        col = mix(col, vec3(lumP), clamp(p * uPeriphDesat, 0.0, 0.92));
      }
      if (uPeriphDim > 0.001) {
        col *= (1.0 - clamp(p * uPeriphDim * 0.45, 0.0, 0.55));
      }
    }
  }

  // 2) Creature Vision Profile (adaptive low-light boost, contrast, saturation & tint)
  if ( uProfileEnabled > 0.5 ) {
    float lum = getLuma(col);
    float darkMask = (1.0 - smoothstep(0.06, 0.65, lum)) * mix(0.30, 1.0, uDarknessLevel);

    if (uProfLowLight > 0.001) {
      float lift = uProfLowLight * darkMask;
      col += (1.0 - col) * (col * 1.35 + vec3(0.035)) * lift;
    }
    if (abs(uProfContrast) > 0.001) {
      col = (col - 0.5) * (1.0 + uProfContrast) + 0.5;
    }
    if (abs(uProfSaturation) > 0.001) {
      float lumC = getLuma(col);
      col = mix(vec3(lumC), col, max(0.0, 1.0 + uProfSaturation));
    }
    if (uProfTintStrength > 0.001) {
      float tWeight = uProfTintStrength * mix(0.40, 1.0, darkMask);
      col = mix(col, col * uProfTint, clamp(tWeight, 0.0, 0.85));
    }
    if (abs(uProfBrightness) > 0.001) {
      col *= (1.0 + uProfBrightness);
    }
    col = clamp(col, 0.0, 1.0);
  }

  gl_FragColor = vec4(col, base.a);
}
`;
const _obsTokensScratch = [];
const _obsSeenScratch = new Set();
const _obsResultScratch = {
    tokens: _obsTokensScratch,
    primaryToken: null
};
function collectActiveObservers() {
    _obsTokensScratch.length = 0;
    _obsSeenScratch.clear();
    // 1) Active Foundry visionSources (players or GM controlling token(s))
    if (canvas?.effects?.visionSources?.size) {
        for (const vs of canvas.effects.visionSources) {
            if (!vs?.active || vs.isPreview || !vs.object)
                continue;
            const tok = vs.object;
            if (tok.id && !_obsSeenScratch.has(tok.id)) {
                _obsSeenScratch.add(tok.id);
                _obsTokensScratch.push({ token: tok, vs });
            }
            if (_obsTokensScratch.length >= 4)
                break;
        }
    }
    // 2) GM Token-Eye Preview fallback (when GM toggled preview mode)
    if (!_obsTokensScratch.length && _tokenEyePreviewActive && game.user?.isGM) {
        let targetTok = canvas?.tokens?.controlled?.[0] ?? null;
        if (!targetTok && _tokenEyePreviewTokenId) {
            targetTok = canvas?.tokens?.get(_tokenEyePreviewTokenId) ?? null;
        }
        if (!targetTok && canvas?.tokens?.placeables?.length) {
            targetTok = canvas.tokens.placeables.find((t) => t.document?.sight?.enabled) ?? canvas.tokens.placeables[0];
        }
        if (targetTok) {
            _tokenEyePreviewTokenId = targetTok.id;
            _obsTokensScratch.push({ token: targetTok, vs: targetTok.vision ?? null });
        }
    }
    _obsResultScratch.primaryToken = _obsTokensScratch[0]?.token ?? null;
    return _obsResultScratch;
}
let _cachedPostObsFrame = -1;
let _cachedPostTokens = [];
let _cachedPostProfile = VISION_PROFILES.default;
function _refreshCachedPostObservers() {
    const { tokens, primaryToken } = collectActiveObservers();
    _cachedPostTokens = tokens;
    _cachedPostProfile = resolveTokenProfile(primaryToken);
    _cachedPostObsFrame = Number.isFinite(canvas?.app?.ticker?.lastTime) ? canvas.app.ticker.lastTime : -1;
}
class ImmersiveVisionPostFilter extends PIXI.Filter {
    constructor() {
        super(undefined, POST_FRAG, {
            uInputSize: new Float32Array([1, 1]),
            uInputOffset: new Float32Array([0, 0]),
            uUvMin: new Float32Array([0, 0]),
            uUvMax: new Float32Array([1, 1]),
            uTexel: new Float32Array([1 / 1024, 1 / 1024]),
            uObsCount: 0,
            uObsPos: new Float32Array(8),
            uObsRadius: new Float32Array(4),
            uPeriphEnabled: 0.0,
            uPeriphStart: 0.6,
            uPeriphBlur: 0.0,
            uPeriphDesat: 0.0,
            uPeriphDim: 0.0,
            uProfileEnabled: 0.0,
            uProfTint: new Float32Array([1, 1, 1]),
            uProfTintStrength: 0.0,
            uProfSaturation: 0.0,
            uProfContrast: 0.0,
            uProfBrightness: 0.0,
            uProfLowLight: 0.0,
            uDarknessLevel: 0.0
        });
        this.autoFit = false;
    }
    apply(filterManager, input, output, clear) {
        const u = this.uniforms;
        const screenDims = canvas?.screenDimensions;
        const screenW = screenDims?.[0] || filterManager.renderer.screen.width || 1;
        const screenH = screenDims?.[1] || filterManager.renderer.screen.height || 1;
        const inputW = input.baseTexture.width || screenW;
        const inputH = input.baseTexture.height || screenH;
        const srcFrame = filterManager.activeState?.sourceFrame;
        const offX = srcFrame?.x ?? 0;
        const offY = srcFrame?.y ?? 0;
        const frameW = srcFrame?.width ?? screenW;
        const frameH = srcFrame?.height ?? screenH;
        u.uInputSize[0] = inputW;
        u.uInputSize[1] = inputH;
        u.uInputOffset[0] = offX;
        u.uInputOffset[1] = offY;
        u.uUvMin[0] = 0.5 / inputW;
        u.uUvMin[1] = 0.5 / inputH;
        u.uUvMax[0] = Math.max(u.uUvMin[0], (frameW - 0.5) / inputW);
        u.uUvMax[1] = Math.max(u.uUvMin[1], (frameH - 0.5) / inputH);
        u.uTexel[0] = 1 / inputW;
        u.uTexel[1] = 1 / inputH;
        const curFrame = Number.isFinite(canvas?.app?.ticker?.lastTime) ? canvas.app.ticker.lastTime : -2;
        if (_cachedPostObsFrame !== curFrame && !_cachedPostTokens.length) {
            _refreshCachedPostObservers();
        }
        const tokens = _cachedPostTokens;
        const wt = canvas?.stage?.worldTransform;
        const stageScale = canvas?.stage?.scale?.x || 1;
        const gridSize = canvas?.grid?.size || 100;
        const defaultFocusPx = Math.max(gridSize * _cfg.peripheralRange, gridSize * 3);
        const profile = _cachedPostProfile;
        const clientScale = _cfg.clientPeripheralScale / 100;
        const periphActive = _cfg.clientEnabled && _cfg.peripheralEnabled && clientScale > 0.001
            && profile.id !== "none" && tokens.length > 0;
        let count = 0;
        if (periphActive && wt) {
            for (const entry of tokens) {
                if (count >= 4)
                    break;
                const tok = entry.token;
                const vs = entry.vs;
                const wx = Number.isFinite(vs?.x) ? vs.x : tok.center?.x;
                const wy = Number.isFinite(vs?.y) ? vs.y : tok.center?.y;
                if (!Number.isFinite(wx) || !Number.isFinite(wy))
                    continue;
                const sx = wx * wt.a + wy * wt.c + wt.tx;
                const sy = wx * wt.b + wy * wt.d + wt.ty;
                const maxR = Number(canvas?.dimensions?.maxR) || Infinity;
                const vsR = Number(vs?.radius) || 0;
                const hasBoundedSight = Number.isFinite(vsR) && vsR > gridSize * 1.5 && vsR < maxR * 0.85;
                const worldR = hasBoundedSight ? vsR : defaultFocusPx;
                u.uObsPos[count * 2] = sx;
                u.uObsPos[count * 2 + 1] = sy;
                u.uObsRadius[count] = Math.max(40, worldR * stageScale);
                count++;
            }
        }
        u.uObsCount = count;
        u.uPeriphEnabled = (periphActive && count > 0) ? 1.0 : 0.0;
        u.uPeriphStart = clamp((_cfg.peripheralStart / 100) + profile.periphStartOffset, 0.25, 0.94);
        u.uPeriphBlur = clamp((_cfg.peripheralBlur / 100) * clientScale * profile.periphBlurMul, 0, 1.5);
        u.uPeriphDesat = clamp((_cfg.peripheralDesat / 100) * clientScale * profile.periphDesatMul, 0, 1.2);
        u.uPeriphDim = clamp((_cfg.peripheralDim / 100) * clientScale, 0, 1.2);
        const profileHasEffect = _cfg.clientEnabled && _cfg.profilesEnabled && tokens.length > 0
            && profile.id !== "default" && profile.id !== "none";
        u.uProfileEnabled = profileHasEffect ? 1.0 : 0.0;
        u.uProfTint[0] = profile.tint[0];
        u.uProfTint[1] = profile.tint[1];
        u.uProfTint[2] = profile.tint[2];
        u.uProfTintStrength = profile.tintStrength;
        u.uProfSaturation = profile.saturation;
        u.uProfContrast = profile.contrast;
        u.uProfBrightness = profile.brightness;
        u.uProfLowLight = profile.lowLightBoost;
        u.uDarknessLevel = clamp(Number(canvas?.environment?.darknessLevel ?? 0), 0, 1);
        filterManager.applyFilter(this, input, output, clear);
    }
}
let _setEnvFilterArea = false;
function updatePostFilterState() {
    if (!_postFilter || !canvas?.environment)
        return;
    let shouldEnable = false;
    if (_cfg.clientEnabled) {
        _refreshCachedPostObservers();
        if (_cachedPostTokens.length) {
            const profile = _cachedPostProfile;
            const clientScale = _cfg.clientPeripheralScale / 100;
            const needPeriph = _cfg.peripheralEnabled && clientScale > 0.001 && profile.id !== "none"
                && (_cfg.peripheralBlur > 0 || _cfg.peripheralDesat > 0 || _cfg.peripheralDim > 0);
            const needProfile = _cfg.profilesEnabled && profile.id !== "default" && profile.id !== "none";
            shouldEnable = needPeriph || needProfile;
        }
    }
    else {
        _cachedPostTokens = [];
        _cachedPostProfile = VISION_PROFILES.default;
    }
    _postFilter.enabled = shouldEnable;
    const cur = Array.isArray(canvas.environment.filters) ? canvas.environment.filters : null;
    if (shouldEnable) {
        if (!cur || !cur.includes(_postFilter)) {
            if (canvas.app?.screen && !canvas.environment.filterArea) {
                canvas.environment.filterArea = canvas.app.screen;
                _setEnvFilterArea = true;
            }
            canvas.environment.filters = cur ? [...cur, _postFilter] : [_postFilter];
        }
    }
    else if (cur && cur.includes(_postFilter)) {
        const next = cur.filter((f) => f !== _postFilter);
        canvas.environment.filters = next.length ? next : null;
        if (_setEnvFilterArea && !next.length) {
            canvas.environment.filterArea = null;
            _setEnvFilterArea = false;
        }
    }
}
function attachPostFilter() {
    if (!canvas?.environment || !canvas?.app?.screen)
        return;
    if (!_postFilter || _postFilter.destroyed) {
        _postFilter = new ImmersiveVisionPostFilter();
    }
    if (!canvas.environment.filterArea) {
        canvas.environment.filterArea = canvas.app.screen;
        _setEnvFilterArea = true;
    }
    const cur = Array.isArray(canvas.environment.filters) ? canvas.environment.filters : [];
    if (!cur.includes(_postFilter)) {
        canvas.environment.filters = [...cur, _postFilter];
    }
    updatePostFilterState();
}
function detachPostFilter() {
    if (_postFilter && canvas?.environment && Array.isArray(canvas.environment.filters)) {
        const next = canvas.environment.filters.filter((f) => f !== _postFilter);
        canvas.environment.filters = next.length ? next : null;
        if (_setEnvFilterArea && !next.length) {
            canvas.environment.filterArea = null;
        }
    }
    _setEnvFilterArea = false;
    if (_postFilter) {
        try {
            _postFilter.destroy();
        }
        catch { }
        _postFilter = null;
    }
}
/* ─── Subsystem 4: Outdoor & Cave Light Spill ─── */
function clearOutdoorSpillSources() {
    if (canvas?.effects?.lightSources) {
        for (const [id, src] of [...canvas.effects.lightSources.entries()]) {
            if (typeof id === "string" && id.startsWith(SPILL_PREFIX)) {
                try {
                    src.remove?.();
                }
                catch { }
                canvas.effects.lightSources.delete(id);
                try {
                    src.destroy();
                }
                catch { }
            }
        }
    }
    for (const src of _outdoorSources) {
        try {
            src.remove?.();
        }
        catch { }
        try {
            src.destroy();
        }
        catch { }
    }
    _outdoorSources = [];
}
function buildSpillPlacements(rect, direction) {
    const pad = 6;
    const left = rect.x + pad;
    const right = rect.x + rect.width - pad;
    const top = rect.y + pad;
    const bottom = rect.y + rect.height - pad;
    const out = [];
    const addHorizontalEdge = (y, rotation, count) => {
        for (let i = 0; i < count; i++) {
            const t = (i + 0.5) / count;
            out.push({ x: left + (right - left) * t, y, rotation, angle: 170 });
        }
    };
    const addVerticalEdge = (x, rotation, count) => {
        for (let i = 0; i < count; i++) {
            const t = (i + 0.5) / count;
            out.push({ x, y: top + (bottom - top) * t, rotation, angle: 170 });
        }
    };
    switch (direction) {
        case "top":
            addHorizontalEdge(top, 0, 4);
            break;
        case "bottom":
            addHorizontalEdge(bottom, 180, 4);
            break;
        case "left":
            addVerticalEdge(left, 270, 4);
            break;
        case "right":
            addVerticalEdge(right, 90, 4);
            break;
        case "top-left":
            out.push({ x: left, y: top, rotation: 315, angle: 130 });
            out.push({ x: left + (right - left) * 0.25, y: top, rotation: 335, angle: 150 });
            out.push({ x: left, y: top + (bottom - top) * 0.25, rotation: 295, angle: 150 });
            break;
        case "top-right":
            out.push({ x: right, y: top, rotation: 45, angle: 130 });
            out.push({ x: left + (right - left) * 0.75, y: top, rotation: 25, angle: 150 });
            out.push({ x: right, y: top + (bottom - top) * 0.25, rotation: 65, angle: 150 });
            break;
        case "bottom-left":
            out.push({ x: left, y: bottom, rotation: 225, angle: 130 });
            out.push({ x: left + (right - left) * 0.25, y: bottom, rotation: 205, angle: 150 });
            out.push({ x: left, y: top + (bottom - top) * 0.75, rotation: 245, angle: 150 });
            break;
        case "bottom-right":
            out.push({ x: right, y: bottom, rotation: 135, angle: 130 });
            out.push({ x: left + (right - left) * 0.75, y: bottom, rotation: 155, angle: 150 });
            out.push({ x: right, y: top + (bottom - top) * 0.75, rotation: 115, angle: 150 });
            break;
        case "surround":
        default:
            addHorizontalEdge(top, 0, 2);
            addHorizontalEdge(bottom, 180, 2);
            addVerticalEdge(left, 270, 2);
            addVerticalEdge(right, 90, 2);
            break;
    }
    return out;
}
function rebuildOutdoorSpillSources() {
    clearOutdoorSpillSources();
    if (!canvas?.ready || !canvas.scene || !canvas.effects?.lightSources || !canvas.dimensions?.sceneRect)
        return;
    const cfg = getSceneOutdoorSpill(canvas.scene);
    if (!cfg.preset || cfg.preset === "off")
        return;
    const preset = OUTDOOR_PRESETS[cfg.preset];
    if (!preset)
        return;
    const LightCls = foundry.canvas?.sources?.PointLightSource;
    if (!LightCls)
        return;
    const rect = canvas.dimensions.sceneRect;
    const gridSize = canvas.dimensions.size || 100;
    const dimPx = Math.max(gridSize * 2, cfg.spillRadius * gridSize);
    const brightPx = dimPx * preset.brightMul;
    const scale = cfg.intensity / 100;
    const attenuation = clamp(cfg.softness / 100, 0.2, 1.0);
    const level = canvas.level;
    const elevation = Number.isFinite(level?.elevation?.bottom) ? level.elevation.bottom : 0;
    const placements = buildSpillPlacements(rect, cfg.direction);
    for (let i = 0; i < placements.length; i++) {
        const p = placements[i];
        const sourceId = `${SPILL_PREFIX}${i}`;
        try {
            const src = new LightCls({ object: canvas.environment, sourceId });
            src.initialize({
                x: p.x,
                y: p.y,
                elevation,
                level: level?.id,
                dim: dimPx,
                bright: brightPx,
                angle: p.angle,
                rotation: p.rotation,
                color: preset.color,
                alpha: clamp(preset.alpha * scale, 0.05, 0.85),
                luminosity: clamp(preset.luminosity * scale, 0.05, 0.9),
                attenuation,
                coloration: 1,
                walls: true,
                vision: false,
                priority: 0
            });
            if (typeof src.add === "function")
                src.add();
            else
                canvas.effects.lightSources.set(sourceId, src);
            _outdoorSources.push(src);
        }
        catch (err) {
            console.warn(`[${MODULE_ID}] Outdoor spill source ${sourceId} failed:`, err);
        }
    }
}
/* ─── GM Token-Eye Preview ─── */
function toggleTokenEyePreview(explicitToken) {
    if (!game.user?.isGM)
        return false;
    if (explicitToken) {
        _tokenEyePreviewTokenId = explicitToken.id;
        _tokenEyePreviewActive = true;
    }
    else {
        _tokenEyePreviewActive = !_tokenEyePreviewActive;
        if (_tokenEyePreviewActive) {
            const ctrl = canvas?.tokens?.controlled?.[0] ?? null;
            if (ctrl)
                _tokenEyePreviewTokenId = ctrl.id;
        }
        else {
            _tokenEyePreviewTokenId = null;
        }
    }
    updatePostFilterState();
    if (canvas?.app?.renderer)
        canvas.app.render();
    if (_tokenEyePreviewActive) {
        const { primaryToken } = collectActiveObservers();
        if (primaryToken) {
            const prof = resolveTokenProfile(primaryToken);
            const profLabel = game.i18n?.localize?.(prof.labelKey) ?? prof.id;
            ui.notifications?.info?.(game.i18n.format("showstopper.ImmersiveVision.PreviewNotifyOn", {
                name: primaryToken.name || "Token",
                profile: profLabel
            }));
        }
        else {
            _tokenEyePreviewActive = false;
            ui.notifications?.warn?.(game.i18n.localize("showstopper.ImmersiveVision.PreviewNoToken"));
        }
    }
    return _tokenEyePreviewActive;
}
/* ─── Settings Dialog (ApplicationV2) ─── */
const { HandlebarsApplicationMixin, ApplicationV2 } = foundry.applications.api;
function readExternalSetting(fullKey, fallback) {
    try {
        const val = game.settings.get(MODULE_ID, fullKey);
        if (val !== undefined)
            return val;
    }
    catch { /* fallback if subsystem is not registered yet */ }
    return fallback;
}
class ImmersiveVisionConfig extends HandlebarsApplicationMixin(ApplicationV2) {
    _savedCfg = null;
    _savedOutdoor = null;
    _committed = false;
    _activeTab = "lights";
    constructor(options = {}) {
        super(options);
        if (typeof options?.initialTab === "string" && options.initialTab) {
            this._activeTab = options.initialTab;
        }
    }
    static DEFAULT_OPTIONS = {
        id: "sst-immersive-vision-cfg",
        classes: ["showstopper-app", "effect-settings-dialog", "sst-iv-dialog"],
        tag: "form",
        form: {
            handler: ImmersiveVisionConfig._submit,
            closeOnSubmit: true
        },
        window: {
            title: "showstopper.ImmersiveVision.Title",
            icon: "fas fa-eye"
        },
        position: { width: 520 }
    };
    static PARTS = {
        form: { template: `modules/${MODULE_ID}/templates/immersive-vision-config.hbs` }
    };
    async _prepareContext() {
        syncCache();
        this._savedCfg = { ..._cfg };
        this._savedOutdoor = getSceneOutdoorSpill(canvas?.scene);
        this._committed = false;
        const isGM = Boolean(game.user?.isGM);
        const hasScene = Boolean(canvas?.scene);
        const outdoor = this._savedOutdoor;
        if (!isGM) {
            this._activeTab = "vision";
        }
        else if (this._activeTab !== "lights" && this._activeTab !== "vision" && this._activeTab !== "outdoor") {
            this._activeTab = "lights";
        }
        return {
            isGM,
            hasScene,
            activeTab: this._activeTab,
            cfg: { ..._cfg },
            doorLighting: {
                enabled: Boolean(readExternalSetting("doorLighting.enabled", true)),
                blockOpenLeaves: Boolean(readExternalSetting("doorLighting.blockOpenLeaves", false))
            },
            doorPeek: {
                enabled: Boolean(readExternalSetting("doorPeek.enabled", true)),
                requireAlt: Boolean(readExternalSetting("doorPeek.requireAlt", false))
            },
            outdoor,
            outdoorPresets: Object.values(OUTDOOR_PRESETS).map(p => ({
                id: p.id,
                label: game.i18n.localize(p.labelKey),
                selected: p.id === outdoor.preset
            })),
            outdoorDirections: OUTDOOR_DIRECTIONS.map(d => ({
                id: d.id,
                label: game.i18n.localize(d.labelKey),
                selected: d.id === outdoor.direction
            })),
            tokenEyeActive: _tokenEyePreviewActive
        };
    }
    static async _submit(_event, form, formData) {
        const d = formData.object;
        this._committed = true;
        _outdoorPreviewOverride = null;
        // Client settings (everyone): Immersive Vision client controls
        const clientEnabled = Boolean(d.clientEnabled);
        const clientPeripheralScale = clamp(Number(d.clientPeripheralScale ?? _cfg.clientPeripheralScale), 0, 150);
        await game.settings.set(MODULE_ID, `${SK}.clientEnabled`, clientEnabled);
        await game.settings.set(MODULE_ID, `${SK}.clientPeripheralScale`, clientPeripheralScale);
        const doorAltInput = form?.querySelector?.('input[name="doorPeekRequireAlt"]');
        if (doorAltInput || "doorPeekRequireAlt" in d) {
            const nextAlt = doorAltInput ? Boolean(doorAltInput.checked) : Boolean(d.doorPeekRequireAlt);
            if (nextAlt !== Boolean(readExternalSetting("doorPeek.requireAlt", false))) {
                await game.settings.set(MODULE_ID, "doorPeek.requireAlt", nextAlt);
            }
        }
        // World & scene settings (GM only)
        if (game.user?.isGM) {
            const doorInput = form?.querySelector?.('input[name="doorLightingEnabled"]');
            if (doorInput || "doorLightingEnabled" in d) {
                const nextDoor = doorInput ? Boolean(doorInput.checked) : Boolean(d.doorLightingEnabled);
                if (nextDoor !== Boolean(readExternalSetting("doorLighting.enabled", true))) {
                    await game.settings.set(MODULE_ID, "doorLighting.enabled", nextDoor);
                }
            }
            const openLeavesInput = form?.querySelector?.('input[name="doorLightingBlockOpenLeaves"]');
            if (openLeavesInput || "doorLightingBlockOpenLeaves" in d) {
                const nextOpen = openLeavesInput ? Boolean(openLeavesInput.checked) : Boolean(d.doorLightingBlockOpenLeaves);
                if (nextOpen !== Boolean(readExternalSetting("doorLighting.blockOpenLeaves", false))) {
                    await game.settings.set(MODULE_ID, "doorLighting.blockOpenLeaves", nextOpen);
                }
            }
            const doorPeekInput = form?.querySelector?.('input[name="doorPeekEnabled"]');
            if (doorPeekInput || "doorPeekEnabled" in d) {
                const nextPeek = doorPeekInput ? Boolean(doorPeekInput.checked) : Boolean(d.doorPeekEnabled);
                if (nextPeek !== Boolean(readExternalSetting("doorPeek.enabled", true))) {
                    await game.settings.set(MODULE_ID, "doorPeek.enabled", nextPeek);
                }
            }
            const worldUpdates = [
                ["lightsEnabled", Boolean(d.lightsEnabled)],
                ["lightSoftEdge", clamp(Number(d.lightSoftEdge ?? _cfg.lightSoftEdge), 0, 100)],
                ["lightPhotometric", clamp(Number(d.lightPhotometric ?? _cfg.lightPhotometric), 0, 100)],
                ["visionSoftEdge", clamp(Number(d.visionSoftEdge ?? _cfg.visionSoftEdge), 0, 100)],
                ["peripheralEnabled", Boolean(d.peripheralEnabled)],
                ["peripheralStart", clamp(Number(d.peripheralStart ?? _cfg.peripheralStart), 30, 90)],
                ["peripheralRange", clamp(Number(d.peripheralRange ?? _cfg.peripheralRange), 3, 30)],
                ["peripheralBlur", clamp(Number(d.peripheralBlur ?? _cfg.peripheralBlur), 0, 100)],
                ["peripheralDesat", clamp(Number(d.peripheralDesat ?? _cfg.peripheralDesat), 0, 100)],
                ["peripheralDim", clamp(Number(d.peripheralDim ?? _cfg.peripheralDim), 0, 100)],
                ["profilesEnabled", Boolean(d.profilesEnabled)],
                ["profilesAuto", Boolean(d.profilesAuto)]
            ];
            for (const [k, v] of worldUpdates) {
                if (readSetting(k, WORLD_DEFAULTS[k]) !== v) {
                    await game.settings.set(MODULE_ID, `${SK}.${k}`, v);
                }
            }
            if (canvas?.scene && ("outdoorPreset" in d)) {
                const nextOutdoor = {
                    preset: String(d.outdoorPreset || "off"),
                    direction: String(d.outdoorDirection || "surround"),
                    spillRadius: clamp(Number(d.outdoorSpillRadius ?? OUTDOOR_DEFAULTS.spillRadius), 3, 25),
                    intensity: clamp(Number(d.outdoorIntensity ?? OUTDOOR_DEFAULTS.intensity), 10, 100),
                    softness: clamp(Number(d.outdoorSoftness ?? OUTDOOR_DEFAULTS.softness), 20, 100)
                };
                await canvas.scene.setFlag(MODULE_ID, "outdoorSpill", nextOutdoor);
            }
        }
        syncCache();
        rebuildOutdoorSpillSources();
        updatePostFilterState();
        refreshLightingAndVision(true);
    }
    _onRender() {
        const el = this.element;
        if (!el)
            return;
        // Tab switching
        const tabBtns = el.querySelectorAll("[data-iv-tab]");
        const tabPanels = el.querySelectorAll("[data-iv-panel]");
        const scrollBody = el.querySelector(".effect-settings-body");
        const setTab = (tab) => {
            this._activeTab = tab;
            tabBtns.forEach((b) => b.classList.toggle("active", b.dataset.ivTab === tab));
            tabPanels.forEach((p) => p.classList.toggle("hidden", p.dataset.ivPanel !== tab));
            if (scrollBody)
                scrollBody.scrollTop = 0;
        };
        tabBtns.forEach((btn) => {
            btn.addEventListener("click", (ev) => {
                ev.preventDefault();
                setTab(btn.dataset.ivTab);
            });
        });
        // Sub-field dimming
        const syncDisabled = () => {
            const clientOn = Boolean(el.querySelector('input[name="clientEnabled"]')?.checked ?? true);
            const lightsOn = Boolean(el.querySelector('input[name="lightsEnabled"]')?.checked ?? _cfg.lightsEnabled);
            const periphOn = Boolean(el.querySelector('input[name="peripheralEnabled"]')?.checked ?? _cfg.peripheralEnabled);
            const profOn = Boolean(el.querySelector('input[name="profilesEnabled"]')?.checked ?? _cfg.profilesEnabled);
            const outPreset = el.querySelector('select[name="outdoorPreset"]')?.value ?? "off";
            const doorOn = Boolean(el.querySelector('input[name="doorLightingEnabled"]')?.checked ?? true);
            el.querySelectorAll('[data-sub="lights"]').forEach((r) => r.classList.toggle("is-sub-disabled", !lightsOn || !clientOn));
            el.querySelectorAll('[data-sub="periph"]').forEach((r) => r.classList.toggle("is-sub-disabled", !periphOn || !clientOn));
            el.querySelectorAll('[data-sub="profiles"]').forEach((r) => r.classList.toggle("is-sub-disabled", !profOn || !clientOn));
            el.querySelectorAll('[data-sub="outdoor"]').forEach((r) => r.classList.toggle("is-sub-disabled", outPreset === "off"));
            el.querySelectorAll('[data-sub="client"]').forEach((r) => r.classList.toggle("is-sub-disabled", !clientOn));
            el.querySelectorAll('[data-sub="door"]').forEach((r) => r.classList.toggle("is-sub-disabled", !doorOn));
        };
        const readVal = (name, def) => {
            const inp = el.querySelector(`[name="${name}"]`);
            return inp ? Number(inp.value) : def;
        };
        const readChk = (name, def) => {
            const inp = el.querySelector(`input[name="${name}"]`);
            return inp ? Boolean(inp.checked) : def;
        };
        const applyPreview = (reinitOutdoor = false) => {
            _cfg.clientEnabled = readChk("clientEnabled", _cfg.clientEnabled);
            _cfg.clientPeripheralScale = clamp(readVal("clientPeripheralScale", _cfg.clientPeripheralScale), 0, 150);
            if (game.user?.isGM) {
                _cfg.lightsEnabled = readChk("lightsEnabled", _cfg.lightsEnabled);
                _cfg.lightSoftEdge = clamp(readVal("lightSoftEdge", _cfg.lightSoftEdge), 0, 100);
                _cfg.lightPhotometric = clamp(readVal("lightPhotometric", _cfg.lightPhotometric), 0, 100);
                _cfg.visionSoftEdge = clamp(readVal("visionSoftEdge", _cfg.visionSoftEdge), 0, 100);
                _cfg.peripheralEnabled = readChk("peripheralEnabled", _cfg.peripheralEnabled);
                _cfg.peripheralStart = clamp(readVal("peripheralStart", _cfg.peripheralStart), 30, 90);
                _cfg.peripheralRange = clamp(readVal("peripheralRange", _cfg.peripheralRange), 3, 30);
                _cfg.peripheralBlur = clamp(readVal("peripheralBlur", _cfg.peripheralBlur), 0, 100);
                _cfg.peripheralDesat = clamp(readVal("peripheralDesat", _cfg.peripheralDesat), 0, 100);
                _cfg.peripheralDim = clamp(readVal("peripheralDim", _cfg.peripheralDim), 0, 100);
                _cfg.profilesEnabled = readChk("profilesEnabled", _cfg.profilesEnabled);
                _cfg.profilesAuto = readChk("profilesAuto", _cfg.profilesAuto);
                const outSel = el.querySelector('select[name="outdoorPreset"]');
                if (outSel) {
                    _outdoorPreviewOverride = {
                        preset: String(outSel.value || "off"),
                        direction: String(el.querySelector('select[name="outdoorDirection"]')?.value || "surround"),
                        spillRadius: clamp(readVal("outdoorSpillRadius", OUTDOOR_DEFAULTS.spillRadius), 3, 25),
                        intensity: clamp(readVal("outdoorIntensity", OUTDOOR_DEFAULTS.intensity), 10, 100),
                        softness: clamp(readVal("outdoorSoftness", OUTDOOR_DEFAULTS.softness), 20, 100)
                    };
                }
            }
            syncDisabled();
            if (reinitOutdoor)
                rebuildOutdoorSpillSources();
            updatePostFilterState();
            refreshLightingAndVision(reinitOutdoor);
        };
        // Sync range <-> number inputs with live preview
        el.querySelectorAll(".sst-field-pair").forEach((pair) => {
            const range = pair.querySelector('input[type="range"]');
            const num = pair.querySelector('input[type="number"]');
            if (!range || !num)
                return;
            const isOutdoor = Boolean(range.name && range.name.startsWith("outdoor"));
            range.addEventListener("input", () => {
                num.value = range.value;
                applyPreview(isOutdoor);
            });
            num.addEventListener("input", () => {
                const c = clamp(Number(num.value), Number(range.min), Number(range.max));
                range.value = String(c);
                applyPreview(isOutdoor);
            });
            num.addEventListener("change", () => {
                const c = clamp(Number(num.value), Number(range.min), Number(range.max));
                num.value = String(c);
                range.value = String(c);
                applyPreview(isOutdoor);
            });
        });
        el.querySelectorAll('input[type="checkbox"], select').forEach((inp) => {
            const isOutdoor = Boolean(inp.name && inp.name.startsWith("outdoor"));
            const isDoor = Boolean(inp.name && (inp.name.startsWith("doorLighting") || inp.name.startsWith("doorPeek")));
            inp.addEventListener("change", () => {
                if (isDoor) {
                    syncDisabled();
                    return;
                }
                applyPreview(isOutdoor);
            });
        });
        const previewBtn = el.querySelector("[data-iv-token-preview]");
        if (previewBtn) {
            previewBtn.addEventListener("click", (ev) => {
                ev.preventDefault();
                const active = toggleTokenEyePreview();
                previewBtn.classList.toggle("active", active);
            });
        }
        syncDisabled();
    }
    _onClose(options) {
        if (super._onClose)
            super._onClose(options);
        if (!this._committed && this._savedCfg) {
            Object.assign(_cfg, this._savedCfg);
            _outdoorPreviewOverride = null;
            rebuildOutdoorSpillSources();
            updatePostFilterState();
            refreshLightingAndVision(true);
        }
    }
}
/* ─── Document Config Sheet Injections (AmbientLight & Token) ─── */
function injectAmbientLightConfigFields(app, html) {
    const root = html instanceof HTMLElement ? html : html?.[0];
    if (!root || root.querySelector("[data-ss-immersive-light]"))
        return;
    const tab = root.querySelector('section[data-tab="advanced"], div[data-tab="advanced"]');
    if (!tab)
        return;
    const doc = app?.document;
    const cur = doc?.flags?.[MODULE_ID]?.immersiveLight ?? {};
    const mode = (cur.mode === "custom" || cur.mode === "off") ? cur.mode : "inherit";
    const softEdge = clamp(Number(cur.softEdge ?? _cfg.lightSoftEdge), 0, 100);
    const photometric = clamp(Number(cur.photometric ?? _cfg.lightPhotometric), 0, 100);
    const fs = document.createElement("fieldset");
    fs.setAttribute("data-ss-immersive-light", "true");
    fs.innerHTML = `
    <legend>${game.i18n.localize("showstopper.ImmersiveVision.LightOverride.Legend")}</legend>
    <div class="form-group">
      <label>${game.i18n.localize("showstopper.ImmersiveVision.LightOverride.Mode")}</label>
      <div class="form-fields">
        <select name="flags.${MODULE_ID}.immersiveLight.mode">
          <option value="inherit" ${mode === "inherit" ? "selected" : ""}>${game.i18n.localize("showstopper.ImmersiveVision.LightOverride.Inherit")}</option>
          <option value="custom" ${mode === "custom" ? "selected" : ""}>${game.i18n.localize("showstopper.ImmersiveVision.LightOverride.Custom")}</option>
          <option value="off" ${mode === "off" ? "selected" : ""}>${game.i18n.localize("showstopper.ImmersiveVision.LightOverride.Off")}</option>
        </select>
      </div>
    </div>
    <div class="form-group" data-ss-light-custom="true" ${mode !== "custom" ? 'style="display:none"' : ""}>
      <label>${game.i18n.localize("showstopper.ImmersiveVision.LightSoftEdge.Name")}</label>
      <div class="form-fields">
        <input type="range" name="flags.${MODULE_ID}.immersiveLight.softEdge" value="${softEdge}" min="0" max="100" step="5" />
        <span class="range-value">${softEdge}%</span>
      </div>
    </div>
    <div class="form-group" data-ss-light-custom="true" ${mode !== "custom" ? 'style="display:none"' : ""}>
      <label>${game.i18n.localize("showstopper.ImmersiveVision.LightPhotometric.Name")}</label>
      <div class="form-fields">
        <input type="range" name="flags.${MODULE_ID}.immersiveLight.photometric" value="${photometric}" min="0" max="100" step="5" />
        <span class="range-value">${photometric}%</span>
      </div>
    </div>
  `;
    const modeSel = fs.querySelector("select");
    const customRows = fs.querySelectorAll('[data-ss-light-custom="true"]');
    modeSel?.addEventListener("change", () => {
        const show = modeSel.value === "custom";
        customRows.forEach((r) => { r.style.display = show ? "" : "none"; });
    });
    fs.querySelectorAll('input[type="range"]').forEach((r) => {
        const span = r.nextElementSibling;
        r.addEventListener("input", () => { if (span)
            span.textContent = `${r.value}%`; });
    });
    tab.appendChild(fs);
}
function injectTokenConfigProfileField(app, html) {
    const root = html instanceof HTMLElement ? html : html?.[0];
    if (!root || root.querySelector("[data-ss-vision-profile]"))
        return;
    const tab = root.querySelector('div[data-tab="vision"], section[data-tab="vision"]');
    if (!tab)
        return;
    const doc = app?.token ?? app?.document;
    const curVal = String(doc?.flags?.[MODULE_ID]?.visionProfile ?? "auto");
    const optionsHtml = [
        `<option value="auto" ${curVal === "auto" ? "selected" : ""}>${game.i18n.localize("showstopper.ImmersiveVision.Profiles.Auto")}</option>`,
        ...Object.values(VISION_PROFILES).map(p => `<option value="${p.id}" ${curVal === p.id ? "selected" : ""}>${game.i18n.localize(p.labelKey)}</option>`)
    ].join("");
    const group = document.createElement("div");
    group.className = "form-group";
    group.setAttribute("data-ss-vision-profile", "true");
    group.innerHTML = `
    <label>${game.i18n.localize("showstopper.ImmersiveVision.TokenProfile.Name")}</label>
    <div class="form-fields">
      <select name="flags.${MODULE_ID}.visionProfile">${optionsHtml}</select>
    </div>
    <p class="hint">${game.i18n.localize("showstopper.ImmersiveVision.TokenProfile.Hint")}</p>
  `;
    tab.appendChild(group);
}
/* ─── Hooks & Public API ─── */
Hooks.once("init", () => {
    const registerWorldSetting = (key, type, def) => {
        game.settings.register(MODULE_ID, `${SK}.${key}`, {
            scope: "world",
            config: false,
            type,
            default: def,
            onChange: () => {
                syncCache();
                updatePostFilterState();
                refreshLightingAndVision(false);
            }
        });
    };
    for (const [k, def] of Object.entries(WORLD_DEFAULTS)) {
        registerWorldSetting(k, typeof def === "boolean" ? Boolean : Number, def);
    }
    game.settings.register(MODULE_ID, `${SK}.clientEnabled`, {
        scope: "client",
        config: false,
        type: Boolean,
        default: CLIENT_DEFAULTS.clientEnabled,
        onChange: () => {
            syncCache();
            updatePostFilterState();
            refreshLightingAndVision(false);
        }
    });
    game.settings.register(MODULE_ID, `${SK}.clientPeripheralScale`, {
        scope: "client",
        config: false,
        type: Number,
        default: CLIENT_DEFAULTS.clientPeripheralScale,
        onChange: () => {
            syncCache();
            updatePostFilterState();
            if (canvas?.app?.renderer)
                canvas.app.render();
        }
    });
    game.settings.registerMenu(MODULE_ID, `${SK}.menu`, {
        name: "showstopper.ImmersiveVision.MenuName",
        label: "showstopper.ImmersiveVision.MenuLabel",
        hint: "showstopper.ImmersiveVision.MenuHint",
        icon: "fas fa-eye",
        type: ImmersiveVisionConfig,
        restricted: false
    });
    syncCache();
    patchAdaptiveLightingShaders();
    patchLightAndVisionSources();
    const _lightCurveCache = { softEdge: 0, photo: 0 };
    function getActiveLightCurve() {
        if (_cfg.clientEnabled && _cfg.lightsEnabled) {
            _lightCurveCache.softEdge = _cfg.lightSoftEdge / 100;
            _lightCurveCache.photo = _cfg.lightPhotometric / 100;
        }
        else {
            _lightCurveCache.softEdge = 0;
            _lightCurveCache.photo = 0;
        }
        return _lightCurveCache;
    }
    registerAPI("immersiveVision", {
        openSettings: (tab) => new ImmersiveVisionConfig(tab ? { initialTab: tab } : {}).render(true),
        getConfig: () => ({ ..._cfg }),
        getLightCurve: getActiveLightCurve,
        getProfiles: () => Object.values(VISION_PROFILES).map(p => ({ ...p })),
        resolveTokenProfile: (token) => ({ ...resolveTokenProfile(token) }),
        getOutdoorSpill: (scene) => ({ ...getSceneOutdoorSpill(scene) }),
        toggleTokenEyePreview: (token) => toggleTokenEyePreview(token),
        refresh: () => {
            syncCache();
            rebuildOutdoorSpillSources();
            updatePostFilterState();
            refreshLightingAndVision(true);
        }
    });
});
Hooks.on("initializeLightSources", () => {
    rebuildOutdoorSpillSources();
});
Hooks.on("canvasReady", () => {
    syncCache();
    attachPostFilter();
    rebuildOutdoorSpillSources();
    if (_outdoorSources.length) {
        canvas.perception?.update({ refreshLightSources: true, refreshLighting: true, refreshVision: true });
    }
    updatePostFilterState();
});
Hooks.on("controlToken", (token, controlled) => {
    if (controlled && _tokenEyePreviewActive && token?.id) {
        _tokenEyePreviewTokenId = token.id;
    }
    updatePostFilterState();
});
let _lastPostFilterHookFrame = -1;
function updatePostFilterStateFromHook() {
    const frame = canvas?.app?.ticker?.lastTime;
    if (Number.isFinite(frame) && frame === _lastPostFilterHookFrame)
        return;
    _lastPostFilterHookFrame = Number.isFinite(frame) ? frame : -1;
    updatePostFilterState();
}
Hooks.on("visibilityRefresh", updatePostFilterStateFromHook);
Hooks.on("sightRefresh", updatePostFilterStateFromHook);
Hooks.on("lightingRefresh", updatePostFilterStateFromHook);
Hooks.on("updateScene", (scene, changed) => {
    if (scene?.id !== canvas?.scene?.id)
        return;
    if (changed?.flags?.[MODULE_ID]?.outdoorSpill !== undefined || changed?.["flags.showstopper.outdoorSpill"] !== undefined) {
        rebuildOutdoorSpillSources();
        refreshLightingAndVision(true);
    }
});
Hooks.on("updateAmbientLight", (doc, changed) => {
    if (doc?.parent?.id !== canvas?.scene?.id)
        return;
    if (changed?.flags?.[MODULE_ID]?.immersiveLight !== undefined) {
        refreshLightingAndVision(false);
    }
});
Hooks.on("updateToken", (doc, changed) => {
    if (doc?.parent?.id !== canvas?.scene?.id)
        return;
    if (changed?.flags?.[MODULE_ID]?.visionProfile !== undefined) {
        updatePostFilterState();
        if (canvas?.app?.renderer)
            canvas.app.render();
    }
});
Hooks.on("renderAmbientLightConfig", injectAmbientLightConfigFields);
Hooks.on("renderTokenConfig", injectTokenConfigProfileField);
Hooks.on("renderPrototypeTokenConfig", injectTokenConfigProfileField);
Hooks.on("canvasTearDown", () => {
    _outdoorPreviewOverride = null;
    clearOutdoorSpillSources();
    detachPostFilter();
});
export { ImmersiveVisionConfig, VISION_PROFILES, OUTDOOR_PRESETS };
