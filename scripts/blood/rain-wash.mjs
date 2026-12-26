/**
 * Gradual rain washout for ground blood stains and token bloodied overlays.
 *
 * Driven by TWO clocks (single authoritative active GM writer via `isBloodZoneWriter`):
 *   1. Real-time live timer (`LIVE_TICK_MS = 3000` ms) while rain/storm is active on
 *      the scene: exposed stains gradually fade in alpha (`st.a`) until removed below
 *      `REMOVE_ALPHA`, and exposed tokens gradually shed their `tokenBlood` coat
 *      (with smooth ~2.8s shader interpolation on every client).
 *   2. World clock (`updateWorldTime`): advancing in-game time (rests, calendar jumps)
 *      washes blood proportionally so skipping an hour of rain clears exposed blood.
 *
 * Shelter rules (rain only washes exposed blood):
 *   - Stains with `nw: 1` (brush "No wash" or Blood Zone `tracked`) never wash away.
 *   - Points beneath opaque overhead tiles or the scene/level foreground roof layer
 *     (`isPointUnderCover`) are sheltered; blood/tokens ON a roof remain exposed.
 *   - Interiors marked with a Foundry core `suppressWeather` region, FXMaster
 *     `fxmaster.suppressSceneParticles` region, or `showstopper.snowZone` (`mode: 'none'`)
 *     region are sheltered from precipitation (both ground stains and tokens).
 *   - When rain comes solely from local FXMaster rain regions (`weather.regionalRain`),
 *     washout applies only inside those rain regions.
 */
import { MODULE_ID } from '../config.mjs';
import { STAIN } from './stains.mjs';
import { isPointUnderCover, currentLevelId, elevationMatches } from './elevation.mjs';
import { bloodZoneModeAt, isBloodZoneWriter } from './zones.mjs';
import { getTokenBlood, reduceTokenBlood, reduceTokensBloodBatch } from './bloodied.mjs';
import { clamp, elevOf, settingGet, worldTime, sceneWeatherInfo, inspectFxMasterRegionWeather } from './util.mjs';
const LIVE_TICK_MS = 3000;
const RAIN_PERSIST_DEBOUNCE_MS = 18000; // coalesce continuous rain wash flag writes to ~18s (flushed immediately on rain stop / teardown)
const CLEAR_WEATHER_RECHECK_MS = 12000; // throttle full weather polls when sky is clear (hooks still invalidate immediately)
const LIVE_MAX_DT_SEC = 10; // cap real-time step after tab sleep / lag spike
const LIVE_FLOOR_ALPHA_PER_SEC = 0.011; // ~70s for a standard 0.85 splat in normal rain
const LIVE_TOKEN_PER_SEC = 0.015; // ~67s for a full 1.0 token blood coat in normal rain
const WORLD_FLOOR_WASH_SEC = 3600; // 1 in-game hour to wash standard floor blood
const WORLD_TOKEN_WASH_SEC = 1800; // 30 in-game minutes to wash a token completely
const WORLD_MIN_STEP_SEC = 180; // accumulate small worldTime ticks before mutating
const STORM_MULT = 1.65; // heavy storm / downpour washes faster
const REMOVE_ALPHA = 0.08; // stains fading below this alpha are removed
const MAX_LIVE_BATCH = 240; // round-robin stain cap per live tick for steady FPS
const MAX_BATCH_SCALE = 4; // cap step scaling on huge scenes
const MAX_STEP_ALPHA = 0.22; // keep live visual fading gradual even under scaling
const SNOW_ZONE_TYPE = `${MODULE_ID}.snowZone`;
const SUPPRESS_WEATHER_TYPE = 'suppressWeather';
const FXMASTER_SUPPRESS_PARTICLES_TYPE = 'fxmaster.suppressSceneParticles';
const REGION_HOOKS = [
    'createRegion', 'updateRegion', 'deleteRegion',
    'createRegionBehavior', 'updateRegionBehavior', 'deleteRegionBehavior',
    'canvasReady'
];
function _rainWashEnabled() {
    return Boolean(settingGet('bloodEnabled', true) && settingGet('bloodRainWash', true));
}
/** Relative wash speed by stain kind: thin prints/droplets fade first, deep pools last. */
function _stainKindSpeed(st) {
    switch (st.t) {
        case STAIN.FOOTPRINT:
        case STAIN.DROPLETS:
        case STAIN.DRIP:
        case STAIN.HANDPRINT:
            return 1.35;
        case STAIN.POOL:
            return 0.60;
        default:
            return 1.0;
    }
}
/** Dried blood resists rain slightly more than fresh blood (0.65..1.0). */
function _stainDryResistance(st, ageCtx) {
    if (!ageCtx.on || ageCtx.hours <= 0 || !Number.isFinite(st.T))
        return 1;
    const dt = ageCtx.wt - st.T;
    if (dt <= 0)
        return 1;
    const dry = Math.min(1, dt / (ageCtx.hours * 3600));
    return 1 - 0.35 * dry;
}
function _regionMatchesPoint(entry, x, y, elev, levelId) {
    const reg = entry.region;
    if (levelId && typeof reg?.includedInLevel === 'function' && !reg.includedInLevel(levelId)) {
        return false;
    }
    const re = reg?.elevation;
    if (re && (re.bottom != null || re.top != null)) {
        if (!elevationMatches(elev, re))
            return false;
    }
    if (entry.tree?.testPoint)
        return Boolean(entry.tree.testPoint({ x, y }));
    if (typeof reg?.testPoint === 'function')
        return Boolean(reg.testPoint({ x, y, elevation: elev }));
    return false;
}
export class RainWashEngine {
    constructor(getStore, { onTokenWashed = null } = {}) {
        this.getStore = getStore;
        this.onTokenWashed = onTokenWashed;
        this._timer = null;
        this._hooks = [];
        this._lastLiveAt = 0;
        this._worldBudgetSec = 0;
        this._cursor = 0;
        this._washingTokens = false;
        this._regionCache = null;
        this._regionCacheScene = null;
        this._regionCacheRegions = null;
        this._weatherCache = null;
    }
    register() {
        this.dispose();
        this._lastLiveAt = Date.now();
        this._timer = setInterval(() => this._onLiveTick(), LIVE_TICK_MS);
        const on = (event, fn) => {
            Hooks.on(event, fn);
            this._hooks.push([event, fn]);
        };
        on('updateWorldTime', (_wt, dt) => this.onWorldTime(dt));
        on('updateScene', (scene, changes) => {
            if (!canvas?.scene || scene?.id !== canvas.scene.id)
                return;
            if (changes && ('weather' in changes || changes.flags?.fxmaster || 'environment' in changes)) {
                this._onWeatherChanged();
            }
        });
        on('updateSetting', (setting) => {
            const key = String(setting?.key ?? '');
            if (key === 'fxmaster.enable' || key === 'fxmaster.disableAll') {
                this._onWeatherChanged();
            }
        });
        on('calendaria.weatherChange', () => this._onWeatherChanged());
        on('calendaria.weatherPeriodChange', () => this._onWeatherChanged());
        for (const h of REGION_HOOKS) {
            on(h, () => this._invalidateRegions());
        }
    }
    dispose() {
        if (this._timer != null) {
            clearInterval(this._timer);
            this._timer = null;
        }
        for (const [ev, fn] of this._hooks) {
            try {
                Hooks.off(ev, fn);
            }
            catch { /* noop */ }
        }
        this._hooks = [];
        this.resetScene();
    }
    /** Reset per-scene state and region cache on scene teardown / switch. */
    resetScene() {
        this._worldBudgetSec = 0;
        this._cursor = 0;
        this._washingTokens = false;
        this._lastLiveAt = Date.now();
        this._invalidateRegions();
    }
    _invalidateRegions() {
        this._regionCache = null;
        this._regionCacheScene = null;
        this._regionCacheRegions = null;
        this._weatherCache = null;
    }
    _onWeatherChanged() {
        const wasRaining = Boolean(this._weatherCache?.info?.rain);
        this._invalidateRegions();
        const w = sceneWeatherInfo(canvas?.scene);
        this._weatherCache = canvas?.scene ? { scene: canvas.scene, info: w, at: Date.now() } : null;
        if (!w.rain) {
            this._worldBudgetSec = 0;
            this._lastLiveAt = Date.now();
            if (wasRaining) {
                try {
                    this.getStore?.()?.flush?.();
                }
                catch { /* noop */ }
            }
        }
    }
    /** Cached shelter (`suppressWeather`, `fxmaster.suppressSceneParticles`, `snowZone: none`) and FXMaster local rain regions for the active scene. */
    _regionSets() {
        const sc = canvas?.scene ?? null;
        const regs = sc?.regions ?? null;
        if (this._regionCache && this._regionCacheScene === sc && this._regionCacheRegions === regs) {
            return this._regionCache;
        }
        const shelters = [];
        const rainRegions = [];
        for (const region of regs ?? []) {
            try {
                const tree = region?.polygonTree ?? null;
                if (!tree?.testPoint && typeof region?.testPoint !== 'function')
                    continue;
                let isShelter = false;
                for (const b of region.behaviors ?? []) {
                    if (!b || b.disabled)
                        continue;
                    if (b.type === SUPPRESS_WEATHER_TYPE
                        || b.type === FXMASTER_SUPPRESS_PARTICLES_TYPE
                        || (b.type === SNOW_ZONE_TYPE && b.system?.mode === 'none')) {
                        isShelter = true;
                    }
                }
                const fxRegion = inspectFxMasterRegionWeather(region, sc);
                if (isShelter)
                    shelters.push({ tree, region });
                if (fxRegion.rain && fxRegion.mult > 0) {
                    rainRegions.push({ tree, region, storm: fxRegion.storm, mult: fxRegion.mult });
                }
            }
            catch { /* malformed region must not break rain washout */ }
        }
        this._regionCache = { shelters, rainRegions };
        this._regionCacheScene = sc;
        this._regionCacheRegions = regs;
        return this._regionCache;
    }
    /**
     * Rain intensity multiplier at `(x, y, elev)`: returns `0` if sheltered/dry,
     * `1` for normal rain, or `STORM_MULT` for heavy rain / storm.
     */
    rainIntensityAt(x, y, elev = 0, { ignoreTileId = null, levelId = null, weather = null } = {}) {
        const w = weather ?? sceneWeatherInfo(canvas?.scene);
        if (!w?.rain)
            return 0;
        const lvl = levelId ?? currentLevelId();
        const sets = this._regionSets();
        let mult = 0;
        const layers = Array.isArray(w.rainLayers) ? w.rainLayers : null;
        if (layers && layers.length) {
            for (const layer of layers) {
                if (!layer || !(layer.mult > 0))
                    continue;
                if (layer.levels && (!lvl || !layer.levels.includes(lvl)))
                    continue;
                if (layer.mult > mult)
                    mult = layer.mult;
            }
        }
        else if (!w.regionalRain) {
            mult = w.storm ? STORM_MULT : 1;
        }
        for (const entry of sets.rainRegions) {
            if (_regionMatchesPoint(entry, x, y, elev, lvl)) {
                const regMult = Number(entry.mult) || (entry.storm ? STORM_MULT : 1);
                if (regMult > mult)
                    mult = regMult;
            }
        }
        if (!(mult > 0))
            return 0;
        for (const entry of sets.shelters) {
            if (_regionMatchesPoint(entry, x, y, elev, lvl))
                return 0;
        }
        if (isPointUnderCover(x, y, elev, { ignoreTileId, levelId: lvl }))
            return 0;
        return mult;
    }
    _onLiveTick() {
        const now = Date.now();
        const prev = this._lastLiveAt || now;
        this._lastLiveAt = now;
        if (!canvas?.ready || !canvas?.scene)
            return;
        if (!isBloodZoneWriter() || !_rainWashEnabled())
            return;
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden')
            return;
        const cached = this._weatherCache;
        let weather;
        if (cached && cached.scene === canvas.scene && !cached.info?.rain && (now - cached.at) < CLEAR_WEATHER_RECHECK_MS) {
            return;
        }
        weather = sceneWeatherInfo(canvas.scene);
        this._weatherCache = { scene: canvas.scene, info: weather, at: now };
        if (!weather.rain)
            return;
        const dtSec = clamp((now - prev) / 1000, 0.5, LIVE_MAX_DT_SEC);
        void this.step({ dtRealSec: dtSec, weather });
    }
    onWorldTime(dt) {
        if (!canvas?.ready || !canvas?.scene)
            return;
        if (!isBloodZoneWriter() || !_rainWashEnabled())
            return;
        const delta = Number(dt) || 0;
        if (delta <= 0)
            return;
        const weather = sceneWeatherInfo(canvas.scene);
        if (!weather.rain) {
            this._worldBudgetSec = 0;
            return;
        }
        this._worldBudgetSec += delta;
        if (this._worldBudgetSec < WORLD_MIN_STEP_SEC)
            return;
        const consume = this._worldBudgetSec;
        this._worldBudgetSec = 0;
        void this.step({ dtWorldSec: consume, weather });
    }
    /**
     * Perform a single washout pass over floor stains and tokens.
     * Exposed for deterministic testing and macro control.
     */
    async step({ dtRealSec = 0, dtWorldSec = 0, weather = null } = {}) {
        const out = { stainsReplaced: 0, stainsRemoved: 0, tokensWashed: 0 };
        if (!_rainWashEnabled() || !canvas?.scene)
            return out;
        const w = weather ?? sceneWeatherInfo(canvas.scene);
        if (!w.rain)
            return out;
        const realFloor = Math.max(0, Number(dtRealSec) || 0) * LIVE_FLOOR_ALPHA_PER_SEC;
        const worldFloor = (Math.max(0, Number(dtWorldSec) || 0) / WORLD_FLOOR_WASH_SEC) * 0.85;
        const baseFloorDelta = realFloor + worldFloor;
        const realToken = Math.max(0, Number(dtRealSec) || 0) * LIVE_TOKEN_PER_SEC;
        const worldToken = Math.max(0, Number(dtWorldSec) || 0) / WORLD_TOKEN_WASH_SEC;
        const baseTokenDelta = realToken + worldToken;
        const fullSweep = dtWorldSec > 0;
        if (baseFloorDelta > 0) {
            const floorRes = this._washFloorStains(baseFloorDelta, w, { fullSweep });
            out.stainsReplaced = floorRes.replaced;
            out.stainsRemoved = floorRes.removed;
        }
        if (baseTokenDelta > 0) {
            out.tokensWashed = await this._washTokens(baseTokenDelta, w);
        }
        return out;
    }
    _washFloorStains(baseAlphaDelta, weather, { fullSweep = false } = {}) {
        const store = this.getStore?.();
        if (!store?.stains?.length)
            return { replaced: 0, removed: 0 };
        const bloodStains = [];
        for (let i = 0; i < store.stains.length; i++) {
            const st = store.stains[i];
            if (!st || (Number(st.m) || 0) !== 0 || st.nw)
                continue;
            bloodStains.push(st);
        }
        if (!bloodStains.length)
            return { replaced: 0, removed: 0 };
        let candidates = bloodStains;
        let batchScale = 1;
        if (!fullSweep && bloodStains.length > MAX_LIVE_BATCH) {
            const total = bloodStains.length;
            const start = this._cursor % total;
            candidates = [];
            for (let k = 0; k < MAX_LIVE_BATCH; k++) {
                candidates.push(bloodStains[(start + k) % total]);
            }
            this._cursor = (start + MAX_LIVE_BATCH) % total;
            batchScale = Math.min(MAX_BATCH_SCALE, total / MAX_LIVE_BATCH);
        }
        const ageCtx = {
            on: Boolean(settingGet('bloodAging', true)),
            hours: Number(settingGet('bloodDryHours', 12)) || 0,
            wt: worldTime()
        };
        const toReplace = [];
        const toRemove = [];
        for (let i = 0; i < candidates.length; i++) {
            const st = candidates[i];
            if (bloodZoneModeAt(st.x, st.y, st.lvl ?? null) === 'tracked')
                continue;
            const intensity = this.rainIntensityAt(st.x, st.y, Number(st.e) || 0, {
                ignoreTileId: st.tid ?? null,
                levelId: st.lvl ?? null,
                weather
            });
            if (!(intensity > 0))
                continue;
            const curA = Number(st.a) || 0.85;
            const speed = _stainKindSpeed(st) * _stainDryResistance(st, ageCtx) * intensity;
            let deltaA = baseAlphaDelta * batchScale * speed;
            if (!fullSweep)
                deltaA = Math.min(deltaA, MAX_STEP_ALPHA);
            if (!(deltaA > 0))
                continue;
            const nextA = Math.round((curA - deltaA) * 1000) / 1000;
            if (nextA < REMOVE_ALPHA) {
                toRemove.push(st.i);
            }
            else if (nextA < curA - 0.0005) {
                const { d: _d, f: _f, g: _g, ...rest } = st;
                toReplace.push({ ...rest, a: nextA });
            }
        }
        if (toReplace.length || toRemove.length) {
            if (typeof store.applyBatch === 'function') {
                store.applyBatch({
                    replace: toReplace.length ? toReplace : null,
                    remove: toRemove.length ? toRemove : null
                }, !fullSweep ? { persistDelayMs: RAIN_PERSIST_DEBOUNCE_MS, persistCoalesce: true } : {});
            }
            else {
                const remIds = [...toReplace.map(s => s.i), ...toRemove];
                if (remIds.length)
                    store.remove(remIds);
                if (toReplace.length)
                    store.add(toReplace);
            }
        }
        return { replaced: toReplace.length, removed: toRemove.length };
    }
    async _washTokens(baseTokenDelta, weather) {
        if (this._washingTokens)
            return 0;
        const placeables = canvas?.tokens?.placeables;
        if (!placeables?.length)
            return 0;
        this._washingTokens = true;
        let washed = 0;
        try {
            const grid = canvas?.grid?.size ?? 100;
            const seenCarriers = new Set();
            const batch = [];
            for (const token of placeables) {
                const doc = token?.document;
                // Do NOT skip `bloodDisabled` tokens: constructs/skeletons can wear external blood
                // splashed from nearby kills, and rain must still wash that blood off them.
                if (!doc || doc.hidden || token.destroyed)
                    continue;
                const cx = Number.isFinite(token.center?.x)
                    ? token.center.x
                    : (Number(doc.x) || 0) + ((Number(doc.width) || 1) * grid) * 0.5;
                const cy = Number.isFinite(token.center?.y)
                    ? token.center.y
                    : (Number(doc.y) || 0) + ((Number(doc.height) || 1) * grid) * 0.5;
                const elev = elevOf(doc);
                const lvl = doc.level ?? currentLevelId();
                const intensity = this.rainIntensityAt(cx, cy, elev, { levelId: lvl, weather });
                if (!(intensity > 0))
                    continue;
                if (doc.id && typeof this.onTokenWashed === 'function') {
                    try {
                        this.onTokenWashed(doc.id);
                    }
                    catch { /* noop */ }
                }
                const curBlood = getTokenBlood(token);
                if (curBlood <= 0)
                    continue;
                const carrierKey = doc.actorLink && doc.actorId
                    ? `actor:${doc.actorId}`
                    : `token:${doc.id}`;
                if (seenCarriers.has(carrierKey))
                    continue;
                seenCarriers.add(carrierKey);
                const delta = baseTokenDelta * intensity;
                if (!(delta > 0))
                    continue;
                batch.push({ token, delta });
            }
            if (batch.length) {
                washed = await reduceTokensBloodBatch(batch);
            }
        }
        finally {
            this._washingTokens = false;
        }
        return washed;
    }
}
