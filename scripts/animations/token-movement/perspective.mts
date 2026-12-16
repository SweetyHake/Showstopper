/**
 * Relative elevation perspective optics & cached scene level-elevation queries
 * for Showstopper's 2.5D token movement subsystem.
 */

import { smootherstep } from '../../core/math-utils.mjs';

export interface ElevationPerspectiveOptions {
  gridSize?: number;
  gridDistance?: number;
  tokenSize?: number;
  /** Base elevation of the currently viewed scene level (`canvas.level.elevation.base`, default `0` on single-level scenes) */
  baseElevation?: number;
  /** Lowest level elevation in the scene (reference for below-floor shrink so ground tokens do not shrink when viewing upper levels) */
  minElevation?: number;
  /** Solid surface elevation directly beneath the token (used to size/fade the ground shadow relative to roof/floor clearance) */
  surfaceElevation?: number;
  /** Whether the token is standing grounded on a solid surface (`clearance <= 0`), keeping `worldScale === 1.0` and `0` parallax */
  isGroundedOnSurface?: boolean;
  /** Whether the active observer token stands grounded on an elevated solid surface (roof/tile), keeping `cameraZoom === 1.0` while preserving DoF */
  observerGroundedOnSurface?: boolean;
  /** Airborne hover blend (`0..1`): scales additional altitude lift above the ground shadow */
  hoverBlend?: number;
  /** Current camera zoom scale (`canvas.stage.scale.x`) used to detect when the camera descends below a high-altitude token */
  cameraScale?: number;
  /** Token center position in world coordinates (for 3D radial parallax relative to the camera) */
  tokenCenter?: { x: number; y: number } | null;
  /** Camera pivot center `canvas.stage.pivot` (for 3D radial parallax relative to the background map) */
  cameraCenter?: { x: number; y: number } | null;
}

export interface ElevationPerspectiveState {
  deltaElevation: number;
  deltaCells: number;
  groundCells: number;
  worldScale: number;
  cameraZoom: number;
  perspectiveScale: number;
  perspectiveOffsetY: number;
  parallaxOffsetX: number;
  parallaxOffsetY: number;
  dofBlurPx: number;
  shadowOffsetY: number;
  shadowScaleMult: number;
  shadowAlphaMult: number;
  cameraAltitudeFt: number;
  cameraOcclusionAlpha: number;
}

let _minLevelCacheScene: any = null;
let _minLevelCacheLevelsRef: any = null;
let _minLevelCacheSize = -1;
let _minLevelCacheVersion = 0;
let _minLevelCachedVersion = -1;
let _minLevelCachedMin = 0;

/** Invalidate cached scene minimum level elevation (called on level create/update/delete or scene change). */
export function invalidateLevelElevationCache(): void {
  _minLevelCacheVersion = (_minLevelCacheVersion + 1) | 0;
  _minLevelCacheScene = null;
  _minLevelCacheLevelsRef = null;
  _minLevelCacheSize = -1;
}

/**
 * Base floor elevation of the currently viewed scene level (`canvas.level.elevation.base` in Foundry VTT v14):
 *  - `0` on standard single-level scenes and in headless unit tests;
 *  - e.g. `-20` on a Dungeon level, `20` on a Second Floor level, `40` on a Third Floor level.
 */
export function getViewedLevelBaseElevation(): number {
  const cv = (globalThis as any).canvas;
  const lvlElev = cv?.level?.elevation;
  if (lvlElev) {
    const base = Number(lvlElev.base);
    if (Number.isFinite(base)) return base;
    const bottom = Number(lvlElev.bottom);
    if (Number.isFinite(bottom)) return bottom;
  }
  const bgElev = Number(cv?.primary?.background?.elevation);
  if (Number.isFinite(bgElev)) return bgElev;
  return 0;
}

/**
 * Lowest base floor elevation across all levels in the active scene (`canvas.scene.levels`),
 * falling back to `getViewedLevelBaseElevation()` on single-level scenes / headless tests.
 * Cached per scene & level collection to avoid repeated array allocations during 60 FPS elevation animations.
 */
export function getSceneMinLevelElevation(): number {
  const cv = (globalThis as any).canvas;
  const viewedBase = getViewedLevelBaseElevation();
  const scene = cv?.scene;
  const levels = scene?.levels;
  if (!levels) return viewedBase;
  const size = typeof levels.size === 'number'
    ? levels.size
    : (Array.isArray(levels.contents) ? levels.contents.length : -1);

  if (
    _minLevelCachedVersion === _minLevelCacheVersion &&
    _minLevelCacheScene === scene &&
    _minLevelCacheLevelsRef === levels &&
    size >= 0 &&
    _minLevelCacheSize === size
  ) {
    return Number.isFinite(_minLevelCachedMin) ? Math.min(_minLevelCachedMin, viewedBase) : viewedBase;
  }

  let minElev = Infinity;
  if (Array.isArray(levels.contents)) {
    const arr = levels.contents;
    for (let i = 0; i < arr.length; i++) {
      const lvl = arr[i];
      const base = Number(lvl?.elevation?.base);
      const bottom = Number(lvl?.elevation?.bottom);
      const v = Number.isFinite(base) ? base : (Number.isFinite(bottom) ? bottom : NaN);
      if (Number.isFinite(v) && v < minElev) minElev = v;
    }
  } else if (typeof levels.values === 'function') {
    for (const lvl of levels.values()) {
      const base = Number(lvl?.elevation?.base);
      const bottom = Number(lvl?.elevation?.bottom);
      const v = Number.isFinite(base) ? base : (Number.isFinite(bottom) ? bottom : NaN);
      if (Number.isFinite(v) && v < minElev) minElev = v;
    }
  }

  _minLevelCacheScene = scene;
  _minLevelCacheLevelsRef = levels;
  _minLevelCacheSize = size;
  _minLevelCachedVersion = _minLevelCacheVersion;
  _minLevelCachedMin = minElev;

  return Number.isFinite(minElev) ? Math.min(minElev, viewedBase) : viewedBase;
}

/** C²-smooth altitude normalization (in grid cells) with zero derivative at `0`. */
function _altitudeNorm(cells: number): number {
  if (cells <= 0) return 0;
  const q = cells / 12;
  const u = (q * q * 1.12) / (0.46 + q);
  return Math.tanh(u);
}

/** Virtual camera lens altitude (in scene units / feet) at zoom `camScale` and focal altitude `obsElevFt`. */
function _computeCameraAltitudeFt(camScale: number, obsElevFt: number, gridDist: number): number {
  const clamped = Math.max(0.22, Math.min(4.0, camScale));
  const lensDistFt = (92 / Math.pow(clamped, 1.30)) * (gridDist / 5);
  return lensDistFt + Math.max(0, obsElevFt) * 0.48;
}

function _computeObserverWorldScale(obsCells: number, relObsElev: number, camAltFt: number): number {
  if (obsCells <= 0 || relObsElev <= 0) return 1;
  const highNorm = _altitudeNorm(obsCells);
  const baseScale = 1 + 0.25 * highNorm;
  const rho = Math.min(1.18, Math.max(0, relObsElev) / Math.max(1e-3, camAltFt));
  const loomGate = smootherstep(Math.min(1, obsCells / 3.2));
  const loomCurve = (rho * rho) / (0.38 + rho * rho);
  return baseScale * (1 + 0.40 * loomCurve * loomGate);
}

/** Neutral (flat 1.0x, 0 blur, 0 offset) elevation perspective state when vertical perspective is disabled. */
export function neutralElevationPerspective(tokElev: number, obsElev: number, gridDistance: number): ElevationPerspectiveState {
  const gridDist = Math.max(0.5, Number(gridDistance) || 5);
  const deltaElevation = (Number(tokElev) || 0) - (Number(obsElev) || 0);
  return {
    deltaElevation,
    deltaCells: deltaElevation / gridDist,
    groundCells: 0,
    worldScale: 1,
    cameraZoom: 1,
    perspectiveScale: 1,
    perspectiveOffsetY: 0,
    parallaxOffsetX: 0,
    parallaxOffsetY: 0,
    dofBlurPx: 0,
    shadowOffsetY: 0,
    shadowScaleMult: 1,
    shadowAlphaMult: 1,
    cameraAltitudeFt: 92,
    cameraOcclusionAlpha: 1
  };
}

/**
 * Maximum camera zoom (`canvas.stage.scale.x`) at which an airborne token at `relTokElev` above the level floor
 * stays comfortably below the near-lens bokeh (`rho <= 0.70`) and camera occlusion fade-out (`rho <= 0.80`) thresholds.
 */
export function computeMaxVisibleAirborneScale(
  relTokElev: number,
  gridDist: number = 5,
  targetRho: number = 0.68
): number {
  if (!(relTokElev > 0.05)) return 4.0;
  const gDist = Math.max(0.5, Number(gridDist) || 5);
  const groundCells = relTokElev / gDist;
  if (groundCells <= 4.0) return 4.0;
  const rhoCap = Math.max(0.45, Math.min(0.78, Number(targetRho) || 0.68));
  const neededLensDistFt = relTokElev * (1 / rhoCap - 0.48);
  if (!(neededLensDistFt > 0)) return 4.0;
  const baseLensFt = 92 * (gDist / 5);
  const rawMaxScale = Math.pow(baseLensFt / neededLensDistFt, 1 / 1.30);
  return Math.max(0.22, Math.min(4.0, rawMaxScale));
}

/**
 * Compute optically grounded 3D elevation perspective for a token and the scene.
 */
export function computeElevationPerspective(
  tokenElevation: number,
  observerElevation: number = 0,
  options: ElevationPerspectiveOptions = {}
): ElevationPerspectiveState {
  const cv = (globalThis as any).canvas;
  const g = Math.max(16, Number(options.gridSize) || cv?.grid?.size || 100);
  const tsize = Math.max(16, Number(options.tokenSize) || g);
  const sceneDist = Number(cv?.scene?.grid?.distance ?? cv?.grid?.distance) || 5;
  const gridDist = Math.max(0.5, Number(options.gridDistance) || sceneDist);

  const tokElev = Number(tokenElevation) || 0;
  const obsElev = Number(observerElevation) || 0;
  const baseElev = Number.isFinite(Number(options.baseElevation))
    ? Number(options.baseElevation)
    : getViewedLevelBaseElevation();
  const minElev = Number.isFinite(Number(options.minElevation))
    ? Number(options.minElevation)
    : Math.min(baseElev, getSceneMinLevelElevation());
  const surfElev = Number.isFinite(Number(options.surfaceElevation))
    ? Number(options.surfaceElevation)
    : baseElev;
  const relTokElev = tokElev - baseElev;
  const relObsElev = obsElev - baseElev;
  const hoverBlend = options.hoverBlend !== undefined
    ? Math.max(0, Math.min(1, Number(options.hoverBlend) || 0))
    : (relTokElev > 0 ? 1 : 0);

  const deltaElevation = tokElev - obsElev;
  const deltaCells = deltaElevation / gridDist;
  const groundCells = options.isGroundedOnSurface ? 0 : (Math.max(0, relTokElev) / gridDist);
  const belowCells = Math.max(0, minElev - tokElev) / gridDist;
  const shadowCells = options.isGroundedOnSurface ? 0 : (Math.max(0, tokElev - surfElev) / gridDist);
  const obsCells = options.observerGroundedOnSurface ? 0 : (Math.max(0, relObsElev) / gridDist);

  const rawCamScale = Number(options.cameraScale) || Number(cv?.stage?.scale?.x) || 1;
  const clampedCamScale = Math.max(0.22, Math.min(4.0, rawCamScale));
  const cameraAltitudeFt = _computeCameraAltitudeFt(clampedCamScale, relObsElev, gridDist);
  const rho = groundCells > 0 ? (Math.max(0, relTokElev) / Math.max(1e-3, cameraAltitudeFt)) : 0;

  const occHeightGate = smootherstep(Math.max(0, Math.min(1, (groundCells - 4.0) / 3.0)));
  const bokehHeightGate = smootherstep(Math.max(0, Math.min(1, (groundCells - 6.0) / 4.0)));
  let cameraOcclusionAlpha = 1;
  if (rho > 0.80 && occHeightGate > 0) {
    const tOcc = smootherstep(Math.min(1, (rho - 0.80) / (1.06 - 0.80)));
    cameraOcclusionAlpha = 1 - tOcc * occHeightGate;
  }

  const groundHighNorm = _altitudeNorm(groundCells);
  const shadowHighNorm = shadowCells === groundCells ? groundHighNorm : _altitudeNorm(shadowCells);
  const belowNorm = belowCells > 0 ? Math.tanh(belowCells / 10) : 0;
  let aboveWorldScale = 1;
  let loomCurve = 0;
  let loomGate = 0;
  if (groundCells > 0 && relTokElev > 0) {
    const baseScale = 1 + 0.25 * groundHighNorm;
    const rhoClamped = Math.min(1.18, rho);
    loomGate = smootherstep(Math.min(1, groundCells / 3.2));
    loomCurve = (rhoClamped * rhoClamped) / (0.38 + rhoClamped * rhoClamped);
    aboveWorldScale = baseScale * (1 + 0.40 * loomCurve * loomGate);
  }
  const worldScale = groundCells > 0
    ? aboveWorldScale
    : (belowCells > 0 ? (1 / (1 + 0.22 * belowNorm)) : 1);
  const shadowScaleMult = 1 - 0.48 * shadowHighNorm;
  const shadowAlphaMult = 1 - 0.54 * shadowHighNorm;

  const lowLiftNorm = groundCells > 0 ? (0.24 * Math.tanh(groundCells / 3.8)) : 0;
  const liftNorm = Math.max(groundHighNorm, lowLiftNorm);
  const liftFactor = (0.55 + 0.45 * hoverBlend) * (1 + 0.16 * loomCurve * loomGate);
  const perspectiveOffsetY = groundCells > 0
    ? (-Math.min(g * 0.60, tsize * 0.56) * liftNorm * liftFactor)
    : (belowCells > 0 ? (Math.min(g * 0.26, tsize * 0.24) * belowNorm) : 0);

  const shadowOffsetY = Math.min(g * 0.38, tsize * 0.34) * shadowHighNorm;

  const refObsCamAltFt = _computeCameraAltitudeFt(1.0, relObsElev, gridDist);
  const observerWorldScale = _computeObserverWorldScale(obsCells, relObsElev, refObsCamAltFt);
  const cameraZoom = 1 / observerWorldScale;

  const perspectiveScale = worldScale * cameraZoom;

  const effCamScale = rawCamScale * (g / 100);
  const clampedEffCamScale = Math.max(0.10, Math.min(4.0, effCamScale));
  const zoomAperture = clampedEffCamScale < 1
    ? Math.pow(clampedEffCamScale, 0.65)
    : Math.min(1.05, Math.pow(clampedEffCamScale, 0.20));
  let bgDofBlurPx = 0;
  if (deltaCells < 0) {
    const dShift = Math.max(0, -deltaCells - 4.0);
    if (dShift > 0) {
      const dq = dShift / 10;
      bgDofBlurPx = 1.10 * Math.tanh((dq * dq * 1.35) / (0.48 + dq)) * zoomAperture;
    }
  }
  let fgPlaneBlurPx = 0;
  if (deltaCells > 0) {
    const uShift = Math.max(0, deltaCells - 8.0);
    if (uShift > 0) {
      const uq = uShift / 14;
      fgPlaneBlurPx = 0.35 * Math.tanh((uq * uq * 1.0) / (0.62 + uq)) * zoomAperture;
    }
  }
  let nearLensBlurPx = 0;
  if (rho > 0.70 && bokehHeightGate > 0) {
    const tBokeh = smootherstep(Math.min(1, (rho - 0.70) / (1.05 - 0.70)));
    nearLensBlurPx = 2.2 * (tBokeh * tBokeh * 0.35 + tBokeh * 0.65) * bokehHeightGate;
  }
  const macroDofFade = effCamScale < 0.36
    ? smootherstep(Math.max(0, Math.min(1, (effCamScale - 0.14) / 0.22)))
    : 1;
  const dofBlurPx = Math.max(bgDofBlurPx, fgPlaneBlurPx + nearLensBlurPx) * macroDofFade;

  let parallaxOffsetX = 0;
  let parallaxOffsetY = 0;
  if (groundCells > 0 && options.tokenCenter && options.cameraCenter) {
    const relX = (Number(options.tokenCenter.x) || 0) - (Number(options.cameraCenter.x) || 0);
    const relY = (Number(options.tokenCenter.y) || 0) - (Number(options.cameraCenter.y) || 0);
    const relDist = Math.hypot(relX, relY);
    if (relDist > 0.5) {
      const effAirCells = groundCells + hoverBlend * 0.35;
      const parallaxAltNorm = Math.tanh(effAirCells / 8.5);
      const zoomParallaxGain = 0.85 + 0.70 * loomCurve;
      const pStrength = 0.27 * parallaxAltNorm * zoomParallaxGain;
      const maxShift = g * (0.18 + 1.02 * parallaxAltNorm);
      const rawShift = relDist * pStrength;
      const clampedShift = maxShift * Math.tanh(rawShift / Math.max(1, maxShift));
      parallaxOffsetX = (relX / relDist) * clampedShift;
      const rawPy = (relY / relDist) * clampedShift;
      if (rawPy <= 0) {
        parallaxOffsetY = rawPy;
      } else {
        const groundClearancePx = Math.max(12, tsize * 0.25 + shadowOffsetY - perspectiveOffsetY);
        const maxDownPy = groundClearancePx * 0.72;
        parallaxOffsetY = maxDownPy * Math.tanh((rawPy * 0.84) / maxDownPy);
      }
    }
  } else if (belowCells > 0 && options.tokenCenter && options.cameraCenter) {
    const relX = (Number(options.tokenCenter.x) || 0) - (Number(options.cameraCenter.x) || 0);
    const relY = (Number(options.tokenCenter.y) || 0) - (Number(options.cameraCenter.y) || 0);
    const relDist = Math.hypot(relX, relY);
    if (relDist > 0.5) {
      const depthNorm = Math.tanh(belowCells / 9.0);
      const pStrength = 0.16 * depthNorm;
      const maxShift = g * (0.12 + 0.55 * depthNorm);
      const clampedShift = maxShift * Math.tanh((relDist * pStrength) / Math.max(1, maxShift));
      parallaxOffsetX = -(relX / relDist) * clampedShift;
      parallaxOffsetY = -(relY / relDist) * clampedShift * 0.85;
    }
  }

  return {
    deltaElevation,
    deltaCells,
    groundCells,
    worldScale,
    cameraZoom,
    perspectiveScale,
    perspectiveOffsetY,
    parallaxOffsetX,
    parallaxOffsetY,
    dofBlurPx,
    shadowOffsetY,
    shadowScaleMult,
    shadowAlphaMult,
    cameraAltitudeFt,
    cameraOcclusionAlpha
  };
}
