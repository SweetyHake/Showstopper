/**
 * Live frame-accurate synchronization between Showstopper ranged/spell/firearm
 * choreography and Automated Animations (AA) / Sequencer effects.
 *
 * Performance & deduplication invariants:
 *  - Hot cache (99% of attacks): ZERO canvas draws, ZERO `getImageData`, ZERO per-frame allocations;
 *    reads `effect.mediaCurrentTime` directly (~5 µs/frame).
 *  - Cold cache (first playback of a `.webm`): 96×12 offscreen canvas sampled at >=30ms media intervals
 *    (matching JB2A's 30fps cadence) with a global per-frame budget of 1 optical readback per rAF tick,
 *    keeping worst-case frame time < 0.8ms even on multi-projectile volleys.
 *  - Effect ownership: every adopted Sequencer `CanvasEffect` is claimed in a WeakSet (`_claimedEffects`)
 *    and source-proximity checked against `attacker` so two simultaneous shooters targeting the same
 *    token never steal or double-trigger each other's effects.
 *  - Clean teardown: `disposeAllRangedSyncSessions()` cancels all active rAF loops, hooks, and watchers
 *    on `canvasTearDown`.
 */
import { emitRaw, registerRawHandler } from "../core/socket-manager.mjs";
import { playLocalPsfx } from "../core/psfx-audio.mjs";
import { isTokenInActiveFinisher } from "../cut-ins/finishers/finisher-engine.mjs";
const STORAGE_KEY = "showstopper.aaRangedTimings.v1";
const MAX_CACHE_ENTRIES = 220;
// 96×12 = 1152 pixels (~3.3× fewer pixels than 160×24) — sub-frame spatial resolution (~1% of flight)
const PROBE_W = 96;
const PROBE_H = 12;
// JB2A ranged .webm assets are 30fps (33.3ms/frame): sampling faster than 30ms reads duplicate video frames
const COLD_SAMPLE_INTERVAL_MS = 30;
// Minimum wall interval between EffectManager.getEffects() scans when looking for new effects
const ADOPT_SCAN_INTERVAL_MS = 28;
const _timingCache = new Map();
let _cacheLoaded = false;
let _saveTimer = null;
// Global ownership guard: a single Sequencer CanvasEffect can never be claimed by two sessions/watchers
let _claimedEffects = new WeakSet();
const _activeSessions = new Set();
const _activeExtraDisposers = new Set();
// Global per-rAF optical readback budget (max 1 GPU->CPU getImageData per rendered frame across all attacks)
let _lastOpticalBudgetFrameStamp = -1;
let _opticalBudgetFrameCount = 0;
let _probeCanvas = null;
let _probeCtx = null;
// Reusable scratch object to avoid per-frame allocations during cold optical sampling
const _sampleScratch = {
    maxX: -1,
    xStart: 0,
    xTarget: 0,
    span: 8,
    targetEnergy: 0,
    totalEnergy: 0
};
function canSpendOpticalBudget(rafTimestamp) {
    if (rafTimestamp !== _lastOpticalBudgetFrameStamp) {
        _lastOpticalBudgetFrameStamp = rafTimestamp;
        _opticalBudgetFrameCount = 0;
    }
    if (_opticalBudgetFrameCount >= 1)
        return false;
    _opticalBudgetFrameCount++;
    return true;
}
function getProbeContext() {
    if (_probeCtx)
        return _probeCtx;
    if (typeof document === "undefined")
        return null;
    try {
        _probeCanvas = document.createElement("canvas");
        _probeCanvas.width = PROBE_W;
        _probeCanvas.height = PROBE_H;
        _probeCtx = _probeCanvas.getContext("2d", { willReadFrequently: true });
        return _probeCtx;
    }
    catch {
        return null;
    }
}
function normalizeFileKey(filePath) {
    if (!filePath || typeof filePath !== "string")
        return "";
    return filePath.trim().replace(/^\/+/, "");
}
function ensureCacheLoaded() {
    if (_cacheLoaded)
        return;
    _cacheLoaded = true;
    try {
        const raw = typeof localStorage !== "undefined" ? localStorage.getItem(STORAGE_KEY) : null;
        if (!raw)
            return;
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object")
            return;
        for (const [k, v] of Object.entries(parsed)) {
            const rec = v;
            if (typeof rec?.durMs === "number" &&
                typeof rec?.launchMs === "number" &&
                typeof rec?.impactMs === "number" &&
                rec.durMs > 50 &&
                rec.impactMs >= 0 &&
                rec.impactMs <= rec.durMs + 500) {
                _timingCache.set(k, {
                    durMs: Math.round(rec.durMs),
                    launchMs: Math.max(0, Math.round(rec.launchMs)),
                    impactMs: Math.max(0, Math.round(rec.impactMs)),
                    isStretched: rec.isStretched !== false,
                    measuredAt: Number(rec.measuredAt) || 0
                });
            }
        }
    }
    catch {
        /* ignore corrupt or unavailable storage */
    }
}
function schedulePersistCache() {
    if (_saveTimer || typeof localStorage === "undefined")
        return;
    _saveTimer = setTimeout(() => {
        _saveTimer = null;
        try {
            if (_timingCache.size > MAX_CACHE_ENTRIES) {
                const sorted = [..._timingCache.entries()].sort((a, b) => a[1].measuredAt - b[1].measuredAt);
                const drop = sorted.length - MAX_CACHE_ENTRIES;
                for (let i = 0; i < drop; i++)
                    _timingCache.delete(sorted[i][0]);
            }
            const obj = {};
            for (const [k, v] of _timingCache.entries())
                obj[k] = v;
            localStorage.setItem(STORAGE_KEY, JSON.stringify(obj));
        }
        catch {
            /* ignore quota / privacy-mode errors */
        }
    }, 600);
}
export function getCachedVideoTiming(filePath) {
    ensureCacheLoaded();
    const key = normalizeFileKey(filePath);
    if (!key)
        return null;
    return _timingCache.get(key) ?? null;
}
function getCachedByNormalizedKey(normalizedKey) {
    if (!normalizedKey)
        return null;
    ensureCacheLoaded();
    return _timingCache.get(normalizedKey) ?? null;
}
export function saveVideoTiming(filePath, timing) {
    ensureCacheLoaded();
    const key = normalizeFileKey(filePath);
    if (!key)
        return;
    if (!Number.isFinite(timing.durMs) || timing.durMs < 80)
        return;
    const durMs = Math.round(timing.durMs);
    const launchMs = Math.max(0, Math.min(durMs, Math.round(timing.launchMs)));
    const impactMs = Math.max(launchMs, Math.min(durMs, Math.round(timing.impactMs)));
    _timingCache.set(key, {
        durMs,
        launchMs,
        impactMs,
        isStretched: timing.isStretched,
        measuredAt: Date.now()
    });
    schedulePersistCache();
}
export function clearRangedTimingCache() {
    _timingCache.clear();
    try {
        if (typeof localStorage !== "undefined")
            localStorage.removeItem(STORAGE_KEY);
    }
    catch {
        /* ignore */
    }
}
const CUE_START_NS = "aaRangedCueStart";
const CUE_ACTION_NS = "aaRangedCueAction";
const CUE_END_NS = "aaRangedCueEnd";
let _cueSeqCounter = 0;
let _remoteExecutors = {};
let _remoteHandlersRegistered = false;
const _remoteCueSessions = new Map();
let _claimedRemoteEffects = new WeakSet();
function hasOtherActiveUsers() {
    try {
        const myId = game.user?.id;
        const users = game.users;
        if (!users)
            return false;
        for (const u of users) {
            if (u?.active && u.id !== myId)
                return true;
        }
        return false;
    }
    catch {
        return false;
    }
}
function isLocalAAEnabled() {
    try {
        if (!(game.modules?.get?.("autoanimations")?.active ?? false))
            return false;
        return game.settings.get("autoanimations", "killAllAnim") !== "off";
    }
    catch {
        return false;
    }
}
function executeRemoteCueActionLocal(action) {
    if (!action)
        return;
    try {
        switch (action.kind) {
            case "meshAnim": {
                const tok = canvas?.tokens?.get?.(action.tokenId);
                if (tok && showstopper?.meshAnim?.animate) {
                    void showstopper.meshAnim.animate(tok, action.props, { ...(action.options ?? {}), local: true });
                }
                break;
            }
            case "meshFlash": {
                const tok = canvas?.tokens?.get?.(action.tokenId);
                if (tok && showstopper?.meshAnim?.flash) {
                    showstopper.meshAnim.flash(tok, { ...(action.options ?? {}), local: true });
                }
                break;
            }
            case "meshReset": {
                if (isTokenInActiveFinisher(action.tokenId))
                    break;
                const tok = canvas?.tokens?.get?.(action.tokenId);
                if (tok && showstopper?.meshAnim?.reset) {
                    showstopper.meshAnim.reset(tok, action.duration, { local: true }).catch?.(() => { });
                }
                break;
            }
            case "shake":
                _remoteExecutors.shake?.(action.duration, action.strength);
                break;
            case "sfx":
                _remoteExecutors.sfx?.(action.payload);
                break;
            case "seqSound":
                if (action.file) {
                    playLocalPsfx(action.file, action.volume ?? 0.5, {
                        startTimeMs: action.startTimeMs,
                        maxDurationMs: action.maxDurationMs,
                        gainMult: action.gainMult,
                        fadeInMs: action.fadeInMs,
                        fadeOutMs: action.fadeOutMs,
                        tag: "attack"
                    });
                }
                break;
        }
    }
    catch {
        /* ignore isolated remote action error */
    }
}
function getActionTokenId(action) {
    if (action.kind === "meshAnim" || action.kind === "meshFlash" || action.kind === "meshReset") {
        return action.tokenId || null;
    }
    return null;
}
/**
 * Receiver-side session on every non-initiator client.
 * Holds incoming attack actions until THIS client's local Sequencer `CanvasEffect`
 * reaches the exact `mediaMs` timestamp, eliminating network/preload desync across players.
 */
class RemoteAACueSession {
    constructor(data) {
        this.cueId = String(data.cueId);
        this.sceneId = String(data.sceneId ?? "");
        this.attackerId = String(data.attackerId ?? "");
        this.targetId = String(data.targetId ?? "");
        this.posLike = {
            c1: data.attackerCenter ?? null,
            gridSize: Number(data.gridSize) || canvas?.grid?.size || 100,
            r1: Number(data.r1) || 50
        };
        this.isReverse = Boolean(data.isReverse);
        this.hasFakeSource = Boolean(data.hasFakeSource);
        this.isStretchedMenu = data.isStretchedMenu !== false;
        this.expectedRepeats = Math.max(1, Math.min(12, Number(data.expectedRepeats) || 1));
        this.bypassWait = !isLocalAAEnabled();
        this.createdAt = Date.now();
        this.endedBySender = false;
        this.disposed = false;
        this._seenIds = new Set();
        this._effectsByTarget = new Map();
        this._pending = [];
        this._rafId = null;
        this._lastScanAt = 0;
        // Snapshot pre-existing effects on all relevant targets so we only adopt fresh effects for this shot
        const allTargetIds = [this.targetId, ...(Array.isArray(data.extraTargetIds) ? data.extraTargetIds : [])];
        for (const tid of allTargetIds) {
            if (!tid)
                continue;
            for (const existing of getEffectsBySpotName(tid)) {
                if (existing?.id)
                    this._seenIds.add(existing.id);
            }
        }
        this._ttlTimer = setTimeout(() => this.dispose(true), 12000);
    }
    enqueue(msg) {
        if (this.disposed || !msg?.action)
            return;
        if (this.bypassWait) {
            executeRemoteCueActionLocal(msg.action);
            return;
        }
        const item = {
            targetId: String(msg.targetId || this.targetId),
            repeatIndex: Math.max(0, Number(msg.repeatIndex) || 0),
            mediaMs: Math.max(0, Number(msg.mediaMs) || 0),
            seq: Number(msg.seq) || 0,
            afterCue: Boolean(msg.afterCue),
            action: msg.action,
            receivedAt: Date.now()
        };
        this._pending.push(item);
        if (this._pending.length > 1) {
            this._pending.sort((a, b) => a.seq - b.seq);
        }
        this._ensureLoop();
    }
    markSenderEnded() {
        this.endedBySender = true;
        if (this._pending.length === 0) {
            this.dispose(false);
        }
    }
    dispose(flushRemaining = false) {
        if (this.disposed)
            return;
        this.disposed = true;
        _remoteCueSessions.delete(this.cueId);
        if (this._rafId != null) {
            cancelAnimationFrame(this._rafId);
            this._rafId = null;
        }
        if (this._ttlTimer) {
            clearTimeout(this._ttlTimer);
            this._ttlTimer = null;
        }
        if (flushRemaining && this._pending.length) {
            for (const item of this._pending) {
                executeRemoteCueActionLocal(item.action);
            }
        }
        this._pending.length = 0;
        this._effectsByTarget.clear();
    }
    _ensureLoop() {
        if (this._rafId != null || this.disposed)
            return;
        const tick = () => {
            if (this.disposed)
                return;
            this._step();
            if (this._pending.length === 0) {
                this._rafId = null;
                if (this.endedBySender)
                    this.dispose(false);
                return;
            }
            this._rafId = requestAnimationFrame(tick);
        };
        this._rafId = requestAnimationFrame(tick);
    }
    _adoptForTarget(targetId, neededIndex, nowMs) {
        let arr = this._effectsByTarget.get(targetId);
        if (arr && arr.length > neededIndex)
            return;
        const candidates = getEffectsBySpotName(targetId);
        if (!candidates.length)
            return;
        const srcOpts = { isReverse: this.isReverse, hasFakeSource: this.hasFakeSource };
        for (const e of candidates) {
            if (!e || e.isDestroyed || e._ended)
                continue;
            if (_claimedRemoteEffects.has(e))
                continue;
            if (e.id && this._seenIds.has(e.id))
                continue;
            const created = Number(e.actualCreationTime ?? e.creationTimestamp ?? 0);
            if (created > 0 && created < this.createdAt - 400)
                continue;
            if (this.isStretchedMenu && !e.data?.stretchTo) {
                if (nowMs - this.createdAt < 400)
                    continue;
            }
            if (!matchesAttackerSource(e, this.attackerId, this.posLike, srcOpts))
                continue;
            _claimedRemoteEffects.add(e);
            if (e.id)
                this._seenIds.add(e.id);
            if (!arr) {
                arr = [];
                this._effectsByTarget.set(targetId, arr);
            }
            arr.push(e);
            if (arr.length > neededIndex)
                break;
        }
    }
    _step() {
        const nowMs = Date.now();
        if (nowMs - this._lastScanAt >= ADOPT_SCAN_INTERVAL_MS) {
            this._lastScanAt = nowMs;
            // Adopt local CanvasEffects only for targets/repeats that have waiting actions
            for (let i = 0; i < this._pending.length; i++) {
                const p = this._pending[i];
                if (!p.afterCue)
                    this._adoptForTarget(p.targetId, p.repeatIndex, nowMs);
            }
        }
        const blockedTokens = new Set();
        let hasNonAfterPending = false;
        for (let i = 0; i < this._pending.length; i++) {
            if (!this._pending[i].afterCue) {
                hasNonAfterPending = true;
                break;
            }
        }
        const remaining = [];
        for (let i = 0; i < this._pending.length; i++) {
            const item = this._pending[i];
            const tokId = getActionTokenId(item.action);
            // Keep strict sequential order per token so settle/recover/reset never overtake recoil/knockback
            if (tokId && blockedTokens.has(tokId)) {
                remaining.push(item);
                continue;
            }
            if (item.afterCue) {
                const timedOut = (nowMs - item.receivedAt) >= 2400;
                if (!hasNonAfterPending || timedOut) {
                    executeRemoteCueActionLocal(item.action);
                }
                else {
                    if (tokId)
                        blockedTokens.add(tokId);
                    remaining.push(item);
                }
                continue;
            }
            const arr = this._effectsByTarget.get(item.targetId);
            const eff = arr ? arr[item.repeatIndex] : null;
            let readyToFire = false;
            if (eff) {
                const ended = Boolean(eff._ended || eff._isEnding || eff.isDestroyed);
                if (ended) {
                    readyToFire = true;
                }
                else if (eff.ready) {
                    const localCurMs = Math.max(0, (Number(eff.mediaCurrentTime) || 0) * 1000);
                    const durMs = Number(eff.mediaDurationMs || eff._totalDuration || 0);
                    if (localCurMs >= item.mediaMs || (durMs > 0 && item.mediaMs >= durMs - 20 && localCurMs >= durMs - 35)) {
                        readyToFire = true;
                    }
                }
            }
            // Safety fallback if local AA video fails to load / 404s / is blocked on this client
            if (!readyToFire && (nowMs - item.receivedAt) >= 2600) {
                readyToFire = true;
            }
            if (readyToFire) {
                executeRemoteCueActionLocal(item.action);
            }
            else {
                if (tokId)
                    blockedTokens.add(tokId);
                remaining.push(item);
            }
        }
        this._pending = remaining;
    }
}
const MAX_REMOTE_CUE_SESSIONS = 64;
function _isKnownCueSender(senderId) {
    return Boolean(senderId && globalThis.game?.users?.get?.(senderId));
}
export function registerRemoteCueHandlers(executors) {
    _remoteExecutors = { ..._remoteExecutors, ...executors };
    if (_remoteHandlersRegistered)
        return;
    _remoteHandlersRegistered = true;
    registerRawHandler(CUE_START_NS, (data, senderId) => {
        if (!_isKnownCueSender(senderId))
            return;
        if (!data?.cueId)
            return;
        if (data.sceneId && canvas?.scene?.id && data.sceneId !== canvas.scene.id)
            return;
        if (_remoteCueSessions.has(data.cueId))
            return;
        if (_remoteCueSessions.size >= MAX_REMOTE_CUE_SESSIONS) {
            const oldestKey = _remoteCueSessions.keys().next().value;
            if (oldestKey !== undefined) {
                const oldest = _remoteCueSessions.get(oldestKey);
                _remoteCueSessions.delete(oldestKey);
                try {
                    oldest?.dispose?.(false);
                }
                catch { /* ignore */ }
            }
        }
        _remoteCueSessions.set(data.cueId, new RemoteAACueSession(data));
    });
    registerRawHandler(CUE_ACTION_NS, (data, senderId) => {
        if (!_isKnownCueSender(senderId))
            return;
        if (!data?.cueId || !data?.action)
            return;
        if (data.sceneId && canvas?.scene?.id && data.sceneId !== canvas.scene.id)
            return;
        const session = _remoteCueSessions.get(data.cueId);
        if (!session) {
            executeRemoteCueActionLocal(data.action);
            return;
        }
        session.enqueue(data);
    });
    registerRawHandler(CUE_END_NS, (data, senderId) => {
        if (!_isKnownCueSender(senderId))
            return;
        if (!data?.cueId)
            return;
        const session = _remoteCueSessions.get(data.cueId);
        session?.markSenderEnded();
    });
}
export function disposeAllRangedSyncSessions() {
    for (const s of [..._activeSessions]) {
        try {
            s.dispose();
        }
        catch { /* ignore */ }
    }
    _activeSessions.clear();
    for (const stop of [..._activeExtraDisposers]) {
        try {
            stop();
        }
        catch { /* ignore */ }
    }
    _activeExtraDisposers.clear();
    for (const rs of [..._remoteCueSessions.values()]) {
        try {
            rs.dispose(false);
        }
        catch { /* ignore */ }
    }
    _remoteCueSessions.clear();
    _claimedEffects = new WeakSet();
    _claimedRemoteEffects = new WeakSet();
}
export function getAAGlobalDelayMs() {
    try {
        const v = Number(game.settings.get("autoanimations", "globaldelay"));
        return Number.isFinite(v) && v >= 0 ? v : 100;
    }
    catch {
        return 100;
    }
}
function buildAADbPath(video, fallbackDbSection = "range") {
    if (!video)
        return null;
    if (video.enableCustom && video.customPath)
        return String(video.customPath);
    const dbSection = video.dbSection || fallbackDbSection;
    const menuType = video.menuType;
    const animation = video.animation;
    const variant = video.variant;
    const color = video.color;
    if (!dbSection || !menuType || !animation || !variant)
        return null;
    if (!color || color === "random") {
        return `autoanimations.${dbSection}.${menuType}.${animation}.${variant}`;
    }
    return `autoanimations.${dbSection}.${menuType}.${animation}.${variant}.${color}`;
}
function resolveSequencerEntryToFile(dbPathOrFile, distancePx) {
    if (!dbPathOrFile || typeof dbPathOrFile !== "string")
        return null;
    if (/\.(webm|mp4|webp|png|jpg|jpeg|gif)(\?|$)/i.test(dbPathOrFile)) {
        return normalizeFileKey(dbPathOrFile);
    }
    try {
        if (typeof Sequencer === "undefined" || !Sequencer?.Database?.getEntry)
            return null;
        const entry = Sequencer.Database.getEntry(dbPathOrFile, { softFail: true });
        if (!entry)
            return null;
        if (typeof entry === "string")
            return normalizeFileKey(entry);
        if (typeof entry.getFileForDistance === "function") {
            const f = entry.getFileForDistance(Math.max(1, distancePx));
            if (typeof f === "string")
                return normalizeFileKey(f);
            if (Array.isArray(f) && typeof f[0] === "string")
                return normalizeFileKey(f[0]);
        }
        if (typeof entry.getFile === "function") {
            const cloned = typeof entry.clone === "function" ? entry.clone() : entry;
            const f = cloned.getFile();
            if (typeof f === "string")
                return normalizeFileKey(f);
            if (Array.isArray(f) && typeof f[0] === "string")
                return normalizeFileKey(f[0]);
            if (f && typeof f === "object") {
                const vals = Object.values(f).flat();
                const first = vals.find((x) => typeof x === "string");
                if (typeof first === "string")
                    return normalizeFileKey(first);
            }
        }
        if (typeof entry.file === "string")
            return normalizeFileKey(entry.file);
        if (Array.isArray(entry.file) && typeof entry.file[0] === "string")
            return normalizeFileKey(entry.file[0]);
    }
    catch {
        /* ignore lookup errors */
    }
    return null;
}
export function resolveExpectedAAFile(aaData, distancePx) {
    if (!aaData)
        return { filePath: null, isStretchedMenu: true };
    const menu = aaData.menu;
    if (menu === "range") {
        const dbPath = buildAADbPath(aaData.primary?.video, "range");
        return { filePath: resolveSequencerEntryToFile(dbPath, distancePx), isStretchedMenu: true };
    }
    if (menu === "melee") {
        const swType = aaData.meleeSwitch?.options?.switchType;
        if (swType === "custom" && aaData.meleeSwitch?.video) {
            const dbPath = buildAADbPath(aaData.meleeSwitch.video, "range");
            return { filePath: resolveSequencerEntryToFile(dbPath, distancePx), isStretchedMenu: true };
        }
        if (swType === "on" && aaData.primary?.video) {
            const dbPath = buildAADbPath({ ...aaData.primary.video, dbSection: "range" }, "range");
            const resolved = resolveSequencerEntryToFile(dbPath, distancePx);
            if (resolved)
                return { filePath: resolved, isStretchedMenu: true };
        }
        const dbPath = buildAADbPath(aaData.primary?.video, "melee");
        return { filePath: resolveSequencerEntryToFile(dbPath, distancePx), isStretchedMenu: false };
    }
    if (menu === "ontoken") {
        const dbPath = buildAADbPath(aaData.primary?.video, "static");
        return { filePath: resolveSequencerEntryToFile(dbPath, distancePx), isStretchedMenu: false };
    }
    if (menu === "preset" && aaData.data?.projectile) {
        const dbPath = buildAADbPath(aaData.data.projectile, "range");
        return { filePath: resolveSequencerEntryToFile(dbPath, distancePx), isStretchedMenu: true };
    }
    return { filePath: null, isStretchedMenu: true };
}
function estimateSourceWaitMs(aaData, distancePx) {
    const src = aaData?.source;
    if (!src?.enable || !src?.options?.isWait)
        return 0;
    const rate = Math.max(0.25, Math.min(4, Number(src.options.playbackRate) || 1));
    const delay = Number(src.options.delay) || 0;
    const dbPath = buildAADbPath(src.video, "static");
    const filePath = resolveSequencerEntryToFile(dbPath, distancePx);
    const cached = getCachedVideoTiming(filePath);
    const baseDur = cached ? cached.durMs / rate : (700 / rate);
    return Math.max(0, Math.round(baseDur + delay));
}
export function estimateAARangedTiming(aaData, distancePx, { isFirearm = false, isSpell = false } = {}) {
    const globalDelay = getAAGlobalDelayMs();
    const playbackRate = Math.max(0.25, Math.min(4, Number(aaData?.primary?.options?.playbackRate ??
        aaData?.data?.projectile?.options?.playbackRate ??
        aaData?.data?.options?.playbackRate) || 1));
    const repeat = Math.max(1, Math.min(12, Number(aaData?.primary?.options?.repeat) || 1));
    const repeatDelay = Math.max(0, Number(aaData?.primary?.options?.repeatDelay) || 250);
    const primaryDelayMs = !aaData?.primary?.options?.isWait
        ? Math.max(0, Number(aaData?.primary?.options?.delay) || 0)
        : 0;
    const sourceWaitMs = estimateSourceWaitMs(aaData, distancePx);
    const isReverse = Boolean(aaData?.primary?.options?.reverse);
    const { filePath, isStretchedMenu } = resolveExpectedAAFile(aaData, distancePx);
    const cached = getCachedVideoTiming(filePath);
    const fallbackLaunchMedia = isFirearm ? 40 : isSpell ? 150 : 120;
    const fallbackImpactMedia = isFirearm ? 360 : isSpell ? 650 : 620;
    const launchWallMs = Math.round((cached ? cached.launchMs : fallbackLaunchMedia) / playbackRate);
    const impactWallMs = Math.round((cached ? cached.impactMs : fallbackImpactMedia) / playbackRate);
    const leadToLaunchMs = globalDelay + sourceWaitMs + primaryDelayMs + launchWallMs;
    const leadToImpactMs = globalDelay + sourceWaitMs + primaryDelayMs + impactWallMs;
    const repeatTailMs = repeat > 1 ? (repeat - 1) * repeatDelay : 0;
    const expectedSpanMs = leadToImpactMs + repeatTailMs + 950;
    return {
        filePath,
        cached,
        playbackRate,
        repeat,
        repeatDelay,
        primaryDelayMs,
        sourceWaitMs,
        isReverse,
        isStretchedMenu,
        leadToLaunchMs,
        leadToImpactMs,
        expectedSpanMs
    };
}
/**
 * Determine which side (`+1` or `-1` along `pos.perp`) the defender should dodge
 * so they ALWAYS move away from Sequencer's actual `.missed(true)` projectile line.
 */
export function computeDodgeSideFromEffect(effect, pos) {
    try {
        const tgtPos = effect?.targetPosition;
        if (!tgtPos || !Number.isFinite(tgtPos.x) || !Number.isFinite(tgtPos.y))
            return null;
        if (!pos?.c2 || !Number.isFinite(pos.perpX) || !Number.isFinite(pos.perpY))
            return null;
        const offX = tgtPos.x - pos.c2.x;
        const offY = tgtPos.y - pos.c2.y;
        const proj = offX * pos.perpX + offY * pos.perpY;
        if (Math.abs(proj) < 4)
            return null;
        // Projectile was offset toward sign(proj) * perp -> dodge toward -sign(proj) * perp
        return proj > 0 ? -1 : 1;
    }
    catch {
        return null;
    }
}
function getDrawableMediaSource(effect) {
    try {
        const bt = effect?.sprite?.texture?.baseTexture;
        const src = bt?.resource?.source ?? bt?.source ?? null;
        if (!src)
            return null;
        if (src.tagName === "VIDEO") {
            if ((src.readyState ?? 0) < 2)
                return null;
            const w = src.videoWidth || 0;
            const h = src.videoHeight || 0;
            if (w < 8 || h < 8)
                return null;
            return { source: src, width: w, height: h };
        }
        const w = src.naturalWidth || src.width || 0;
        const h = src.naturalHeight || src.height || 0;
        if (w < 8 || h < 8)
            return null;
        return { source: src, width: w, height: h };
    }
    catch {
        return null;
    }
}
function sampleLiveFrame(effect) {
    const ctx = getProbeContext();
    if (!ctx)
        return null;
    const media = getDrawableMediaSource(effect);
    if (!media)
        return null;
    try {
        ctx.clearRect(0, 0, PROBE_W, PROBE_H);
        ctx.drawImage(media.source, 0, 0, PROBE_W, PROBE_H);
        const data = ctx.getImageData(0, 0, PROBE_W, PROBE_H).data;
        const tpl = effect.template;
        const startPx = Number(tpl?.startPoint ?? tpl?.[1]);
        const endPx = Number(tpl?.endPoint ?? tpl?.[2]);
        const hasTpl = Number.isFinite(startPx) && Number.isFinite(endPx) && startPx + endPx < media.width * 0.85;
        const xStart = hasTpl
            ? Math.max(1, Math.min(PROBE_W - 8, Math.round((startPx / media.width) * PROBE_W)))
            : Math.round(PROBE_W * 0.12);
        const xTarget = hasTpl
            ? Math.max(xStart + 6, Math.min(PROBE_W - 2, Math.round(((media.width - endPx) / media.width) * PROBE_W)))
            : Math.round(PROBE_W * 0.88);
        const span = Math.max(6, xTarget - xStart);
        const band = Math.max(2, Math.round(span * 0.05));
        const bandLo = xTarget - band;
        const bandHi = xTarget + band;
        let maxX = -1;
        let targetEnergy = 0;
        let totalEnergy = 0;
        for (let y = 0; y < PROBE_H; y++) {
            const rowOff = y * PROBE_W * 4;
            for (let x = 0; x < PROBE_W; x++) {
                const i = rowOff + (x << 2);
                const a = data[i + 3];
                if (a < 24)
                    continue;
                // Fast integer approximation of alpha-weighted luma (keeps dark/necrotic projectiles visible)
                const lum = (data[i] + data[i + 1] + data[i + 2]) * 0.0013071895; // / (3 * 255)
                const en = (a * 0.0039215686) * (0.45 + 0.55 * lum);
                totalEnergy += en;
                if (en >= 0.12 && x > maxX)
                    maxX = x;
                if (x >= bandLo && x <= bandHi)
                    targetEnergy += en;
            }
        }
        _sampleScratch.maxX = maxX;
        _sampleScratch.xStart = xStart;
        _sampleScratch.xTarget = xTarget;
        _sampleScratch.span = span;
        _sampleScratch.targetEnergy = targetEnergy;
        _sampleScratch.totalEnergy = totalEnergy;
        return _sampleScratch;
    }
    catch {
        return null;
    }
}
function getEffectsBySpotName(targetId) {
    try {
        if (typeof Sequencer === "undefined" || !Sequencer?.EffectManager?.getEffects)
            return [];
        const list = Sequencer.EffectManager.getEffects({ name: `spot ${targetId}` });
        return Array.isArray(list) ? list : [];
    }
    catch {
        return [];
    }
}
function matchesAttackerSource(e, attackerId, pos, { isReverse = false, hasFakeSource = false } = {}) {
    if (hasFakeSource)
        return true;
    // Direct document/token id check when Sequencer keeps a live reference (works for both melee and ranged)
    const srcObj = e?.source;
    const srcId = srcObj?.id ?? srcObj?.document?.id ?? null;
    if (srcId) {
        return isReverse ? true : srcId === attackerId;
    }
    if (!e?.data?.stretchTo)
        return true;
    // Spatial fallback when Sequencer cached `{x, y}` coordinates
    const sp = isReverse ? e.targetPosition : e.sourcePosition;
    if (sp && pos?.c1 && Number.isFinite(sp.x) && Number.isFinite(sp.y)) {
        const dx = sp.x - pos.c1.x;
        const dy = sp.y - pos.c1.y;
        const maxR = Math.max((pos.gridSize || 100) * 2.2, (pos.r1 || 50) * 3.0);
        return (dx * dx + dy * dy) <= maxR * maxR;
    }
    return true;
}
function isFreshCandidateEffect(e, releaseWallTime, seenIds, preferStretched, attackerId, pos, sourceOpts) {
    if (!e || e.isDestroyed || e._ended)
        return false;
    if (_claimedEffects.has(e))
        return false;
    if (e.id && seenIds.has(e.id))
        return false;
    const created = Number(e.actualCreationTime ?? e.creationTimestamp ?? 0);
    if (created > 0 && created < releaseWallTime - 300)
        return false;
    if (preferStretched && !e.data?.stretchTo)
        return false;
    return matchesAttackerSource(e, attackerId, pos, sourceOpts);
}
/**
 * Live synchronization controller for a single AA ranged / spell / firearm attack.
 */
export class AARangedSyncSession {
    constructor({ attackerId, targetId, extraTargetIds = [], pos, attackState, aaData, isFirearm = false, isSpell = false }) {
        this.attackerId = attackerId;
        this.targetId = targetId;
        this.extraTargetIds = Array.isArray(extraTargetIds) ? extraTargetIds : [];
        this.pos = pos;
        this.attackState = attackState;
        this.aaData = aaData;
        this.isFirearm = isFirearm;
        this.isSpell = isSpell;
        this.hasFakeSource = Boolean(aaData?.primary?.options?.animationSource);
        this.cueId = `${game?.user?.id ?? "u"}-${++_cueSeqCounter}`;
        this._remoteBroadcastEnabled = false;
        this._cueActionSeq = 0;
        this._overrideCue = null;
        this.estimate = estimateAARangedTiming(aaData, pos?.distance ?? 600, { isFirearm, isSpell });
        this.expectedRepeats = this.estimate.repeat;
        this.repeatDelayMs = this.estimate.repeatDelay;
        this.playbackRate = this.estimate.playbackRate;
        this.releaseWallTime = 0;
        this.animationStartAt = null;
        this.animationEnded = false;
        this.disposed = false;
        this._seenIds = new Set();
        this._primary = null;
        this._repeats = [];
        this._rafId = null;
        this._lastAdoptScanAt = 0;
        this._preStartConsumed = false;
        this._preStartHookId = null;
        this._animStartHookId = null;
        this._animEndHookId = null;
        this._launchDone = false;
        this._launchResolve = null;
        this._launchPromise = new Promise((resolve) => {
            this._launchResolve = resolve;
        });
        this._dodgeDone = false;
        this._dodgeResolve = null;
        this._dodgePromise = new Promise((resolve) => {
            this._dodgeResolve = resolve;
        });
        this._impactDone = false;
        this._impactResolve = null;
        this._impactPromise = new Promise((resolve) => {
            this._impactResolve = resolve;
        });
        this._repeatCallbacks = {};
        this._allRepeatsDone = false;
        this._allRepeatsResolve = null;
        this._allRepeatsPromise = new Promise((resolve) => {
            this._allRepeatsResolve = resolve;
        });
        _activeSessions.add(this);
    }
    /**
     * Mark the exact moment `aaTicket.release()` fires and begin watching for the
     * live Sequencer CanvasEffect on the canvas.
     */
    markReleased() {
        if (this.disposed || this.releaseWallTime > 0)
            return;
        this.releaseWallTime = Date.now();
        // Notify other connected clients so each client locks reactions to its OWN local AA CanvasEffect
        if (hasOtherActiveUsers()) {
            this._remoteBroadcastEnabled = true;
            emitRaw(CUE_START_NS, {
                cueId: this.cueId,
                sceneId: canvas?.scene?.id ?? "",
                attackerId: this.attackerId,
                targetId: this.targetId,
                extraTargetIds: this.extraTargetIds,
                attackerCenter: this.pos?.c1 ?? null,
                gridSize: this.pos?.gridSize ?? canvas?.grid?.size ?? 100,
                r1: this.pos?.r1 ?? 50,
                isReverse: this.estimate.isReverse,
                hasFakeSource: this.hasFakeSource,
                isStretchedMenu: this.estimate.isStretchedMenu,
                expectedRepeats: this.expectedRepeats
            });
        }
        // Snapshot any pre-existing effects with this spot name so we never match a stale one
        for (const existing of getEffectsBySpotName(this.targetId)) {
            if (existing?.id)
                this._seenIds.add(existing.id);
        }
        const expectedAnim = this.aaData?.primary?.video?.animation ?? null;
        const expectedCustom = this.aaData?.primary?.video?.enableCustom
            ? (this.aaData?.primary?.video?.customPath || null)
            : null;
        this._preStartHookId = Hooks.on("aa.preAnimationStart", (sanitizedData) => {
            if (this.disposed || this._preStartConsumed || !sanitizedData)
                return;
            if (Date.now() - this.releaseWallTime > 2000)
                return;
            // Guard against concurrent attacks from other tokens firing preAnimationStart simultaneously
            const sVideo = sanitizedData.primary?.video;
            if (expectedCustom && sVideo?.customPath && sVideo.customPath !== expectedCustom)
                return;
            if (!expectedCustom && expectedAnim && sVideo?.animation && sVideo.animation !== expectedAnim)
                return;
            this._preStartConsumed = true;
            const pOpts = sanitizedData.primary?.options;
            if (pOpts) {
                const rate = Number(pOpts.playbackRate);
                if (Number.isFinite(rate) && rate > 0)
                    this.playbackRate = Math.max(0.25, Math.min(4, rate));
                const rep = Number(pOpts.repeat);
                if (Number.isFinite(rep) && rep >= 1)
                    this.expectedRepeats = Math.min(12, Math.round(rep));
                const rDel = Number(pOpts.repeatDelay);
                if (Number.isFinite(rDel) && rDel >= 0)
                    this.repeatDelayMs = rDel;
            }
            const resolved = resolveSequencerEntryToFile(sanitizedData.primary?.path?.file, this.pos?.distance ?? 600);
            if (resolved && !this.estimate.filePath) {
                this.estimate.filePath = resolved;
                this.estimate.cached = getCachedByNormalizedKey(resolved);
            }
        });
        this._animStartHookId = Hooks.on("aa.animationStart", (srcToken, targets) => {
            if (this.disposed)
                return;
            const srcId = srcToken?.id ?? srcToken?.document?.id;
            if (srcId && srcId !== this.attackerId)
                return;
            if (Array.isArray(targets) && targets.length && !targets.some((t) => (t?.id ?? t?.document?.id) === this.targetId)) {
                return;
            }
            if (this.animationStartAt === null)
                this.animationStartAt = Date.now();
        });
        this._animEndHookId = Hooks.on("aa.animationEnd", (srcToken, targets) => {
            if (this.disposed)
                return;
            const srcId = srcToken?.id ?? srcToken?.document?.id;
            if (srcId && srcId !== this.attackerId)
                return;
            // Note: AA's rangedAnimation.js fires `aa.animationEnd` immediately after `aaSeq.play()`
            // because `handler.animEnd` is undefined — only `"no-target"` signals an actual early abort.
            if (targets === "no-target") {
                this.animationEnded = true;
            }
        });
        this._startLoop();
    }
    /** True once AA has launched and actions should be per-client media-synced to remote users. */
    isRemoteCueActive() {
        return this._remoteBroadcastEnabled && this._launchDone && !this.disposed;
    }
    /** Run a callback while temporarily binding remote cues to a specific repeat/extra target & mediaMs. */
    withCueOverride(override, fn) {
        const prev = this._overrideCue;
        this._overrideCue = override;
        try {
            return fn();
        }
        finally {
            this._overrideCue = prev;
        }
    }
    getLiveMediaMs(repeatIndex = 0) {
        const st = repeatIndex === 0 ? this._primary : this._repeats[repeatIndex - 1];
        const e = st?.effect;
        if (e) {
            const cur = Number(e.mediaCurrentTime);
            if (Number.isFinite(cur) && cur >= 0)
                return Math.round(cur * 1000);
            const dur = Number(e.mediaDurationMs || e._totalDuration || 0);
            if (e._ended && dur > 0)
                return Math.round(dur);
        }
        return this._impactDone
            ? (this.estimate.cached?.impactMs ?? 450)
            : (this.estimate.cached?.launchMs ?? 100);
    }
    broadcastCueAction(action, opts) {
        if (!this._remoteBroadcastEnabled)
            return;
        const ov = this._overrideCue;
        const targetId = opts?.targetId ?? ov?.targetId ?? this.targetId;
        const repeatIndex = opts?.repeatIndex ?? ov?.repeatIndex ?? 0;
        const mediaMs = opts?.mediaMs ?? ov?.mediaMs ?? this.getLiveMediaMs(repeatIndex);
        emitRaw(CUE_ACTION_NS, {
            cueId: this.cueId,
            sceneId: canvas?.scene?.id ?? "",
            targetId,
            repeatIndex,
            mediaMs: Math.max(0, Math.round(mediaMs)),
            seq: ++this._cueActionSeq,
            afterCue: Boolean(opts?.afterCue),
            action
        });
    }
    setRepeatCallbacks(cbs) {
        this._repeatCallbacks = cbs ?? {};
    }
    /** Wait until the primary AA projectile visually leaves the shooter. */
    waitForLaunch(fallbackMaxMs) {
        if (this._launchDone)
            return this._launchPromise;
        const capMs = fallbackMaxMs ?? Math.max(1200, this.estimate.leadToLaunchMs + 1400);
        return new Promise((resolve) => {
            let settled = false;
            const finish = (ev) => {
                if (settled)
                    return;
                settled = true;
                clearTimeout(timer);
                resolve(ev);
            };
            const timer = setTimeout(() => {
                this._resolveLaunch({
                    matched: Boolean(this._primary),
                    missSide: this._primary?.missSide ?? null,
                    estimatedFlightMs: Math.max(160, this.estimate.leadToImpactMs - this.estimate.leadToLaunchMs),
                    effect: this._primary?.effect ?? null
                });
            }, capMs);
            this._launchPromise.then(finish);
        });
    }
    /** Wait until the right moment to start the defender's miss-dodge (~90ms before arrival). */
    waitForMissDodge(fallbackMaxMs) {
        if (this._dodgeDone)
            return this._dodgePromise;
        const baseFlight = Math.max(400, this.estimate.leadToImpactMs - this.estimate.leadToLaunchMs);
        const liveDurCap = this._primary?.effect?.mediaDurationMs
            ? Math.round((this._primary.effect.mediaDurationMs / Math.max(0.25, this.playbackRate)) + 1200)
            : 0;
        const capMs = fallbackMaxMs ?? Math.max(1800, baseFlight + 2400, liveDurCap);
        return new Promise((resolve) => {
            let settled = false;
            const finish = (ev) => {
                if (settled)
                    return;
                settled = true;
                clearTimeout(timer);
                resolve(ev);
            };
            const timer = setTimeout(() => {
                this._resolveDodge({
                    matched: Boolean(this._primary),
                    missSide: this._primary?.missSide ?? null,
                    effect: this._primary?.effect ?? null
                });
            }, capMs);
            this._dodgePromise.then(finish);
        });
    }
    /** Wait until the primary AA projectile reaches the target. */
    waitForImpact(fallbackMaxMs) {
        if (this._impactDone)
            return this._impactPromise;
        const baseFlight = Math.max(450, this.estimate.leadToImpactMs - this.estimate.leadToLaunchMs);
        const liveDurCap = this._primary?.effect?.mediaDurationMs
            ? Math.round((this._primary.effect.mediaDurationMs / Math.max(0.25, this.playbackRate)) + 1400)
            : 0;
        const capMs = fallbackMaxMs ?? Math.max(2400, baseFlight + 3200, liveDurCap);
        return new Promise((resolve) => {
            let settled = false;
            const finish = (ev) => {
                if (settled)
                    return;
                settled = true;
                clearTimeout(timer);
                resolve(ev);
            };
            const timer = setTimeout(() => {
                this._resolveImpact({
                    matched: Boolean(this._primary),
                    missSide: this._primary?.missSide ?? null,
                    effect: this._primary?.effect ?? null
                });
            }, capMs);
            this._impactPromise.then(finish);
        });
    }
    /** Wait for any additional `repeats > 1` projectiles to complete their impacts. */
    waitForRepeats() {
        if (this.expectedRepeats <= 1 || this._allRepeatsDone)
            return Promise.resolve();
        const maxWait = Math.max(1200, (this.expectedRepeats - 1) * (this.repeatDelayMs + 900) + 1200);
        return new Promise((resolve) => {
            let settled = false;
            const finish = () => {
                if (settled)
                    return;
                settled = true;
                clearTimeout(timer);
                resolve();
            };
            const timer = setTimeout(() => {
                this._resolveAllRepeats();
            }, maxWait);
            this._allRepeatsPromise.then(finish);
        });
    }
    dispose() {
        if (this.disposed)
            return;
        this.disposed = true;
        _activeSessions.delete(this);
        if (this._remoteBroadcastEnabled) {
            emitRaw(CUE_END_NS, { cueId: this.cueId });
            this._remoteBroadcastEnabled = false;
        }
        if (this._rafId != null) {
            cancelAnimationFrame(this._rafId);
            this._rafId = null;
        }
        if (this._preStartHookId != null) {
            Hooks.off("aa.preAnimationStart", this._preStartHookId);
            this._preStartHookId = null;
        }
        if (this._animStartHookId != null) {
            Hooks.off("aa.animationStart", this._animStartHookId);
            this._animStartHookId = null;
        }
        if (this._animEndHookId != null) {
            Hooks.off("aa.animationEnd", this._animEndHookId);
            this._animEndHookId = null;
        }
        this._repeatCallbacks = {};
        // Unblock any awaiting callers cleanly
        this._resolveLaunch({
            matched: Boolean(this._primary),
            missSide: this._primary?.missSide ?? null,
            estimatedFlightMs: Math.max(160, this.estimate.leadToImpactMs - this.estimate.leadToLaunchMs),
            effect: this._primary?.effect ?? null
        });
        this._resolveDodge({
            matched: Boolean(this._primary),
            missSide: this._primary?.missSide ?? null,
            effect: this._primary?.effect ?? null
        });
        this._resolveImpact({
            matched: Boolean(this._primary),
            missSide: this._primary?.missSide ?? null,
            effect: this._primary?.effect ?? null
        });
        this._resolveAllRepeats();
    }
    _resolveLaunch(ev) {
        if (this._launchDone)
            return;
        this._launchDone = true;
        this._launchResolve?.(ev);
    }
    _resolveDodge(ev) {
        if (this._dodgeDone)
            return;
        this._dodgeDone = true;
        this._dodgeResolve?.(ev);
    }
    _resolveImpact(ev) {
        if (this._impactDone)
            return;
        this._impactDone = true;
        if (!this._dodgeDone)
            this._resolveDodge(ev);
        this._impactResolve?.(ev);
    }
    _resolveAllRepeats() {
        if (this._allRepeatsDone)
            return;
        this._allRepeatsDone = true;
        this._allRepeatsResolve?.();
    }
    _startLoop() {
        if (this._rafId != null || this.disposed)
            return;
        const tick = (rafTs) => {
            if (this.disposed)
                return;
            this._step(rafTs);
            const doneAll = this._launchDone &&
                this._impactDone &&
                (this.expectedRepeats <= 1 || this._allRepeatsDone);
            if (doneAll) {
                this._rafId = null;
                return;
            }
            this._rafId = requestAnimationFrame(tick);
        };
        this._rafId = requestAnimationFrame(tick);
    }
    _needsMoreEffects() {
        if (!this._primary)
            return true;
        return this.expectedRepeats > 1 && this._repeats.length < this.expectedRepeats - 1;
    }
    _adoptNewEffects(nowMs) {
        if (!this._needsMoreEffects())
            return;
        if (nowMs - this._lastAdoptScanAt < ADOPT_SCAN_INTERVAL_MS)
            return;
        this._lastAdoptScanAt = nowMs;
        const candidates = getEffectsBySpotName(this.targetId);
        if (!candidates.length)
            return;
        const preferStretched = this.estimate.isStretchedMenu;
        const srcOpts = { isReverse: this.estimate.isReverse, hasFakeSource: this.hasFakeSource };
        for (const e of candidates) {
            if (!isFreshCandidateEffect(e, this.releaseWallTime, this._seenIds, preferStretched, this.attackerId, this.pos, srcOpts)) {
                // Fallback: if we don't have primary yet and AA ended up playing a non-stretched ontoken effect
                if (this._primary ||
                    !preferStretched ||
                    !isFreshCandidateEffect(e, this.releaseWallTime, this._seenIds, false, this.attackerId, this.pos, srcOpts)) {
                    continue;
                }
                // Only accept non-stretched fallback if `aa.animationStart` already fired and 120ms elapsed without stretched
                if (this.animationStartAt === null || nowMs - this.animationStartAt < 120)
                    continue;
            }
            _claimedEffects.add(e);
            if (e.id)
                this._seenIds.add(e.id);
            const isPrimary = !this._primary;
            const idx = isPrimary ? 0 : this._repeats.length + 1;
            const filePath = normalizeFileKey(e._currentFilePath || this.estimate.filePath || "");
            const state = {
                effect: e,
                index: idx,
                filePath,
                cached: getCachedByNormalizedKey(filePath),
                isStretched: Boolean(e.data?.stretchTo),
                launched: false,
                dodged: false,
                impacted: false,
                measuredLaunchMs: null,
                measuredImpactMs: null,
                lastSampleCurMs: -999,
                opticalActive: false,
                opticalMissCount: 0,
                foundAtWallMs: nowMs,
                missSide: (this.attackState === "miss" || this.attackState === "closeDodge") ? computeDodgeSideFromEffect(e, this.pos) : null
            };
            if (isPrimary) {
                this._primary = state;
            }
            else if (this._repeats.length < this.expectedRepeats - 1) {
                this._repeats.push(state);
            }
            if (!this._needsMoreEffects())
                break;
        }
    }
    _stepProjectile(st, isPrimary, rafTs, nowMs) {
        // Zero-cost early exit for already-finished projectiles
        const isMissDodge = this.attackState === "miss" || this.attackState === "closeDodge";
        if (st.launched && st.impacted && (!isMissDodge || st.dodged))
            return;
        const e = st.effect;
        if (!e)
            return;
        if (!st.filePath && e._currentFilePath) {
            st.filePath = normalizeFileKey(e._currentFilePath);
            st.cached = getCachedByNormalizedKey(st.filePath);
        }
        if (isMissDodge && st.missSide === null) {
            st.missSide = computeDodgeSideFromEffect(e, this.pos);
        }
        const ended = Boolean(e._ended || e._isEnding || e.isDestroyed);
        if (!e.ready && !ended)
            return;
        const rate = Math.max(0.25, Math.min(4, Number(e.mediaPlaybackRate) || this.playbackRate || 1));
        const durMs = Math.max(0, Number(e.mediaDurationMs || e._totalDuration || 0));
        const curMs = Math.max(0, (Number(e.mediaCurrentTime) || 0) * 1000);
        const wallSinceFound = nowMs - st.foundAtWallMs;
        // Pick up cache populated by an earlier repeat of the same file (O(1) Map lookup)
        if (!st.cached && st.filePath) {
            st.cached = getCachedByNormalizedKey(st.filePath);
        }
        // 1. Hot-cache path: drive directly from Sequencer's live mediaCurrentTime (0ms draw cost)
        if (st.cached) {
            const c = st.cached;
            const isCloseDodge = this.attackState === "closeDodge";
            const dodgeLeadMedia = (this.isFirearm ? (isCloseDodge ? 95 : 55) : (isCloseDodge ? 145 : 95)) * rate;
            const dodgeTargetMs = Math.max(c.launchMs + 15, c.impactMs - dodgeLeadMedia);
            if (!st.launched && (curMs >= c.launchMs || ended)) {
                st.launched = true;
                this._emitLaunch(st, isPrimary, Math.max(80, Math.round((c.impactMs - c.launchMs) / rate)));
            }
            if (isMissDodge && !st.dodged && (curMs >= dodgeTargetMs || ended)) {
                st.dodged = true;
                if (isPrimary)
                    this._resolveDodge({ matched: true, missSide: st.missSide, effect: e });
            }
            if (!st.impacted && (curMs >= c.impactMs || ended)) {
                st.impacted = true;
                this._emitImpact(st, isPrimary);
            }
            return;
        }
        // 2. Cold-cache path: live optical tracking at 30fps cadence with global per-frame readback cap
        if (!ended) {
            if (curMs - st.lastSampleCurMs < COLD_SAMPLE_INTERVAL_MS) {
                if (st.opticalActive || st.opticalMissCount < 6)
                    return;
            }
            else {
                // Respect per-frame readback budget so concurrent cold projectiles never stack GPU stalls
                if (!canSpendOpticalBudget(rafTs))
                    return;
                st.lastSampleCurMs = curMs;
                const sm = sampleLiveFrame(e);
                if (sm) {
                    st.opticalActive = true;
                    st.opticalMissCount = 0;
                    if (st.isStretched) {
                        const isCloseDodge = this.attackState === "closeDodge";
                        const launchX = sm.xStart + Math.max(4, sm.span * 0.14);
                        const dodgeX = sm.xStart + sm.span * (isCloseDodge ? 0.62 : 0.78);
                        const impactX = sm.xTarget - Math.max(2, Math.round(sm.span * 0.05));
                        if (!st.launched && sm.maxX >= launchX) {
                            st.launched = true;
                            st.measuredLaunchMs = curMs;
                            const estFlight = durMs > 0 ? Math.max(120, Math.round((durMs * 0.42 - curMs) / rate)) : 380;
                            this._emitLaunch(st, isPrimary, estFlight);
                        }
                        if (isMissDodge && !st.dodged && sm.maxX >= dodgeX) {
                            st.dodged = true;
                            if (isPrimary)
                                this._resolveDodge({ matched: true, missSide: st.missSide, effect: e });
                        }
                        if (!st.impacted && (sm.maxX >= impactX || sm.targetEnergy >= 2.2)) {
                            if (!st.launched) {
                                st.launched = true;
                                st.measuredLaunchMs = Math.max(0, curMs - 25);
                                this._emitLaunch(st, isPrimary, 40);
                            }
                            st.impacted = true;
                            st.measuredImpactMs = curMs;
                            if (st.filePath && durMs > 80) {
                                saveVideoTiming(st.filePath, {
                                    durMs,
                                    launchMs: st.measuredLaunchMs ?? 0,
                                    impactMs: st.measuredImpactMs,
                                    isStretched: true
                                });
                                st.cached = getCachedByNormalizedKey(st.filePath);
                            }
                            this._emitImpact(st, isPrimary);
                        }
                    }
                    else {
                        // Non-stretched ontoken effect (e.g. Sacred Flame, Toll the Dead)
                        if (!st.launched) {
                            st.launched = true;
                            st.measuredLaunchMs = curMs;
                            this._emitLaunch(st, isPrimary, Math.min(400, Math.round((durMs || 800) * 0.25 / rate)));
                        }
                        const hitThreshold = durMs > 0 ? Math.min(480, durMs * 0.26) : 260;
                        if (!st.impacted && ((sm.totalEnergy >= 16 && curMs >= 80) || curMs >= hitThreshold)) {
                            st.impacted = true;
                            st.measuredImpactMs = curMs;
                            if (st.filePath && durMs > 80) {
                                saveVideoTiming(st.filePath, {
                                    durMs,
                                    launchMs: st.measuredLaunchMs ?? 0,
                                    impactMs: st.measuredImpactMs,
                                    isStretched: false
                                });
                                st.cached = getCachedByNormalizedKey(st.filePath);
                            }
                            this._emitImpact(st, isPrimary);
                        }
                    }
                    return;
                }
                st.opticalMissCount++;
                if (st.opticalActive || st.opticalMissCount < 6)
                    return;
            }
        }
        // 3. Fallback when media cannot be drawn to Canvas2D (e.g. spritesheet/WebGL-only) or effect ended
        const fallbackLaunchMs = this.isFirearm ? 35 : 110;
        const fallbackImpactMs = durMs > 120
            ? Math.round(durMs * (this.isFirearm ? 0.52 : 0.42))
            : (this.isFirearm ? 260 : 480);
        if (!st.launched && (curMs >= fallbackLaunchMs || wallSinceFound >= fallbackLaunchMs / rate + 60 || ended)) {
            st.launched = true;
            st.measuredLaunchMs = curMs;
            this._emitLaunch(st, isPrimary, Math.max(120, Math.round((fallbackImpactMs - fallbackLaunchMs) / rate)));
        }
        if (isMissDodge && !st.dodged && (curMs >= Math.max(fallbackLaunchMs + 20, fallbackImpactMs - 90 * rate) || ended)) {
            st.dodged = true;
            if (isPrimary)
                this._resolveDodge({ matched: true, missSide: st.missSide, effect: e });
        }
        if (!st.impacted && (curMs >= fallbackImpactMs || wallSinceFound >= fallbackImpactMs / rate + 220 || ended)) {
            st.impacted = true;
            st.measuredImpactMs = curMs;
            this._emitImpact(st, isPrimary);
        }
    }
    _emitLaunch(st, isPrimary, estimatedFlightMs) {
        if (isPrimary) {
            this._resolveLaunch({
                matched: true,
                missSide: st.missSide,
                estimatedFlightMs,
                effect: st.effect
            });
        }
        else {
            const mediaMs = Math.round(Math.max(0, (Number(st.effect?.mediaCurrentTime) || 0) * 1000));
            try {
                this.withCueOverride({ targetId: this.targetId, repeatIndex: st.index, mediaMs }, () => {
                    this._repeatCallbacks.onLaunch?.(st.index, st.effect);
                });
            }
            catch {
                /* ignore callback error */
            }
        }
    }
    _emitImpact(st, isPrimary) {
        if (isPrimary) {
            this._resolveImpact({
                matched: true,
                missSide: st.missSide,
                effect: st.effect
            });
        }
        else {
            const mediaMs = Math.round(Math.max(0, (Number(st.effect?.mediaCurrentTime) || 0) * 1000));
            try {
                this.withCueOverride({ targetId: this.targetId, repeatIndex: st.index, mediaMs }, () => {
                    this._repeatCallbacks.onImpact?.(st.index, st.effect, st.missSide);
                });
            }
            catch {
                /* ignore callback error */
            }
        }
        if (this.expectedRepeats > 1 &&
            this._primary?.impacted &&
            this._repeats.length >= this.expectedRepeats - 1 &&
            this._repeats.every((r) => r.impacted)) {
            this._resolveAllRepeats();
        }
    }
    _step(rafTs) {
        const nowMs = Date.now();
        this._adoptNewEffects(nowMs);
        if (this._primary) {
            this._stepProjectile(this._primary, true, rafTs, nowMs);
        }
        else if (this.animationEnded) {
            // AA aborted ("no-target") -> immediately unblock
            this._resolveLaunch({
                matched: false,
                missSide: null,
                estimatedFlightMs: Math.max(160, this.estimate.leadToImpactMs - this.estimate.leadToLaunchMs),
                effect: null
            });
            this._resolveImpact({ matched: false, missSide: null, effect: null });
            this._resolveAllRepeats();
            return;
        }
        for (let i = 0; i < this._repeats.length; i++) {
            this._stepProjectile(this._repeats[i], false, rafTs, nowMs);
        }
        // Safety bailout if repeats never spawned (e.g. AA overrode repeat to 1)
        if (this.expectedRepeats > 1 &&
            this._primary?.impacted &&
            !this._allRepeatsDone) {
            const lastSpawn = this._repeats.length
                ? this._repeats[this._repeats.length - 1].foundAtWallMs
                : this._primary.foundAtWallMs;
            if (nowMs - lastSpawn > Math.max(900, this.repeatDelayMs + 700)) {
                this._resolveAllRepeats();
            }
        }
    }
}
/**
 * Live frame-accurate synchronization controller for AA melee weapon & melee spell attacks.
 *
 * Tracks the live Sequencer `spot ${targetId}` CanvasEffect spawned by Automated Animations,
 * aligns the start of Showstopper's choreography (`waitForChoreoStart`) so `chosenFn.impactMs`
 * lands right on the weapon swing's true impact frame (regardless of globalDelay, video load
 * latency, playbackRate, or weapon animation length), and provides frame-locked triggers for
 * close-dodge slow-mo entry (`waitForCloseDodgeWindow`) and exact strike peak (`waitForImpact`).
 */
export class AAMeleeSyncSession {
    constructor({ attackerId, targetId, extraTargetIds = [], pos, attackState, aaData, isHeavy = false }) {
        this.attackerId = attackerId;
        this.targetId = targetId;
        this.extraTargetIds = Array.isArray(extraTargetIds) ? extraTargetIds : [];
        this.pos = pos;
        this.attackState = attackState;
        this.isHeavy = isHeavy;
        this.aaData = aaData;
        this.hasFakeSource = Boolean(aaData?.primary?.options?.animationSource);
        this.cueId = `${game?.user?.id ?? "u"}-m${++_cueSeqCounter}`;
        this._remoteBroadcastEnabled = false;
        this._cueActionSeq = 0;
        this._overrideCue = null;
        const globalDelay = getAAGlobalDelayMs();
        const playbackRate = Math.max(0.25, Math.min(4, Number(aaData?.primary?.options?.playbackRate ?? aaData?.data?.options?.playbackRate) || 1));
        const repeat = Math.max(1, Math.min(12, Number(aaData?.primary?.options?.repeat) || 1));
        const repeatDelay = Math.max(0, Number(aaData?.primary?.options?.repeatDelay) || 250);
        const primaryDelayMs = !aaData?.primary?.options?.isWait
            ? Math.max(0, Number(aaData?.primary?.options?.delay) || 0)
            : 0;
        const sourceWaitMs = estimateSourceWaitMs(aaData, pos?.distance ?? 150);
        const { filePath } = resolveExpectedAAFile(aaData, pos?.distance ?? 150);
        const cached = getCachedVideoTiming(filePath);
        const fallbackImpactMedia = isHeavy ? 620 : 480;
        const impactWallMs = Math.round((cached ? cached.impactMs : fallbackImpactMedia) / playbackRate);
        const leadToImpactMs = globalDelay + sourceWaitMs + primaryDelayMs + impactWallMs;
        this.estimate = {
            filePath,
            cached,
            playbackRate,
            repeat,
            repeatDelay,
            primaryDelayMs,
            sourceWaitMs,
            leadToImpactMs,
            expectedSpanMs: leadToImpactMs + (attackState === "closeDodge" ? 1600 : 1050)
        };
        this.expectedRepeats = repeat;
        this.playbackRate = playbackRate;
        this.releaseWallTime = 0;
        this.animationStartAt = null;
        this.animationEnded = false;
        this.disposed = false;
        this._seenIds = new Set();
        this._primary = null;
        this._rafId = null;
        this._lastAdoptScanAt = 0;
        this._preStartConsumed = false;
        this._preStartHookId = null;
        this._animStartHookId = null;
        this._animEndHookId = null;
        this._choreoImpactMs = 280;
        this._choreoStartDone = false;
        this._choreoStartResolve = null;
        this._choreoStartPromise = new Promise((resolve) => {
            this._choreoStartResolve = resolve;
        });
        this._dodgeDone = false;
        this._dodgeResolve = null;
        this._dodgePromise = new Promise((resolve) => {
            this._dodgeResolve = resolve;
        });
        this._impactDone = false;
        this._impactResolve = null;
        this._impactPromise = new Promise((resolve) => {
            this._impactResolve = resolve;
        });
        _activeSessions.add(this);
    }
    markReleased() {
        if (this.disposed || this.releaseWallTime > 0)
            return;
        this.releaseWallTime = Date.now();
        if (hasOtherActiveUsers()) {
            this._remoteBroadcastEnabled = true;
            emitRaw(CUE_START_NS, {
                cueId: this.cueId,
                sceneId: canvas?.scene?.id ?? "",
                attackerId: this.attackerId,
                targetId: this.targetId,
                extraTargetIds: this.extraTargetIds,
                attackerCenter: this.pos?.c1 ?? null,
                gridSize: this.pos?.gridSize ?? canvas?.grid?.size ?? 100,
                r1: this.pos?.r1 ?? 50,
                isReverse: false,
                hasFakeSource: this.hasFakeSource,
                isStretchedMenu: false,
                expectedRepeats: 1
            });
        }
        for (const existing of getEffectsBySpotName(this.targetId)) {
            if (existing?.id)
                this._seenIds.add(existing.id);
        }
        const expectedAnim = this.aaData?.primary?.video?.animation ?? null;
        const expectedCustom = this.aaData?.primary?.video?.enableCustom
            ? (this.aaData?.primary?.video?.customPath || null)
            : null;
        this._preStartHookId = Hooks.on("aa.preAnimationStart", (sanitizedData) => {
            if (this.disposed || this._preStartConsumed || !sanitizedData)
                return;
            if (Date.now() - this.releaseWallTime > 2000)
                return;
            const sVideo = sanitizedData.primary?.video;
            if (expectedCustom && sVideo?.customPath && sVideo.customPath !== expectedCustom)
                return;
            if (!expectedCustom && expectedAnim && sVideo?.animation && sVideo.animation !== expectedAnim)
                return;
            this._preStartConsumed = true;
            const pOpts = sanitizedData.primary?.options;
            if (pOpts) {
                const rate = Number(pOpts.playbackRate);
                if (Number.isFinite(rate) && rate > 0)
                    this.playbackRate = Math.max(0.25, Math.min(4, rate));
            }
            const resolved = resolveSequencerEntryToFile(sanitizedData.primary?.path?.file, this.pos?.distance ?? 150);
            if (resolved && !this.estimate.filePath) {
                this.estimate.filePath = resolved;
                this.estimate.cached = getCachedByNormalizedKey(resolved);
            }
        });
        this._animStartHookId = Hooks.on("aa.animationStart", (srcToken, targets) => {
            if (this.disposed)
                return;
            const srcId = srcToken?.id ?? srcToken?.document?.id;
            if (srcId && srcId !== this.attackerId)
                return;
            if (Array.isArray(targets) && targets.length && !targets.some((t) => (t?.id ?? t?.document?.id) === this.targetId)) {
                return;
            }
            if (this.animationStartAt === null)
                this.animationStartAt = Date.now();
        });
        this._animEndHookId = Hooks.on("aa.animationEnd", (srcToken, targets) => {
            if (this.disposed)
                return;
            const srcId = srcToken?.id ?? srcToken?.document?.id;
            if (srcId && srcId !== this.attackerId)
                return;
            if (targets === "no-target")
                this.animationEnded = true;
        });
        this._startLoop();
    }
    isRemoteCueActive() {
        return this._remoteBroadcastEnabled && this._choreoStartDone && !this.disposed;
    }
    getLiveMediaMs() {
        const e = this._primary?.effect;
        if (e) {
            const cur = Number(e.mediaCurrentTime);
            if (Number.isFinite(cur) && cur >= 0)
                return Math.round(cur * 1000);
            const dur = Number(e.mediaDurationMs || e._totalDuration || 0);
            if (e._ended && dur > 0)
                return Math.round(dur);
        }
        return this.estimate.cached?.impactMs ?? (this.isHeavy ? 620 : 480);
    }
    broadcastCueAction(action, opts) {
        if (!this._remoteBroadcastEnabled)
            return;
        const ov = this._overrideCue;
        const targetId = opts?.targetId ?? ov?.targetId ?? this.targetId;
        const repeatIndex = opts?.repeatIndex ?? ov?.repeatIndex ?? 0;
        const mediaMs = opts?.mediaMs ?? ov?.mediaMs ?? this.getLiveMediaMs();
        emitRaw(CUE_ACTION_NS, {
            cueId: this.cueId,
            sceneId: canvas?.scene?.id ?? "",
            targetId,
            repeatIndex,
            mediaMs: Math.max(0, Math.round(mediaMs)),
            seq: ++this._cueActionSeq,
            afterCue: Boolean(opts?.afterCue),
            action
        });
    }
    /**
     * Wait until the live AA melee video is ready and reaches `estImpactMs - choreoImpactMs`,
     * so Showstopper's choreography reaches its impact peak at the exact frame the AA blade lands.
     */
    waitForChoreoStart(choreoImpactMs, fallbackMaxMs) {
        this._choreoImpactMs = Math.max(0, Number(choreoImpactMs) || 0);
        if (this._choreoStartDone)
            return this._choreoStartPromise;
        const capMs = fallbackMaxMs ?? Math.max(1200, this.estimate.leadToImpactMs + 1100);
        return new Promise((resolve) => {
            let settled = false;
            const finish = (ev) => {
                if (settled)
                    return;
                settled = true;
                clearTimeout(timer);
                resolve(ev);
            };
            const timer = setTimeout(() => {
                this._resolveChoreoStart({
                    matched: Boolean(this._primary),
                    effect: this._primary?.effect ?? null,
                    estImpactMs: this.estimate.cached?.impactMs ?? (this.isHeavy ? 620 : 480)
                });
            }, capMs);
            this._choreoStartPromise.then(finish);
        });
    }
    /** Wait until right before the AA melee blade reaches the target (~115ms before impact) to enter close-dodge slow-mo. */
    waitForCloseDodgeWindow(fallbackMaxMs) {
        if (this._dodgeDone)
            return this._dodgePromise;
        const capMs = fallbackMaxMs ?? Math.max(1100, this.estimate.leadToImpactMs + 1200);
        return new Promise((resolve) => {
            let settled = false;
            const finish = (ev) => {
                if (settled)
                    return;
                settled = true;
                clearTimeout(timer);
                resolve(ev);
            };
            const timer = setTimeout(() => {
                this._resolveDodge({
                    matched: Boolean(this._primary),
                    missSide: null,
                    effect: this._primary?.effect ?? null
                });
            }, capMs);
            this._dodgePromise.then(finish);
        });
    }
    /** Wait until the AA melee strike reaches its true impact frame on the target. */
    waitForImpact(fallbackMaxMs) {
        if (this._impactDone)
            return this._impactPromise;
        const capMs = fallbackMaxMs ?? Math.max(1400, this.estimate.leadToImpactMs + 1500);
        return new Promise((resolve) => {
            let settled = false;
            const finish = (ev) => {
                if (settled)
                    return;
                settled = true;
                clearTimeout(timer);
                resolve(ev);
            };
            const timer = setTimeout(() => {
                this._resolveImpact({
                    matched: Boolean(this._primary),
                    missSide: null,
                    effect: this._primary?.effect ?? null
                });
            }, capMs);
            this._impactPromise.then(finish);
        });
    }
    dispose() {
        if (this.disposed)
            return;
        this.disposed = true;
        _activeSessions.delete(this);
        if (this._rafId != null) {
            cancelAnimationFrame(this._rafId);
            this._rafId = null;
        }
        if (this._preStartHookId != null) {
            Hooks.off("aa.preAnimationStart", this._preStartHookId);
            this._preStartHookId = null;
        }
        if (this._animStartHookId != null) {
            Hooks.off("aa.animationStart", this._animStartHookId);
            this._animStartHookId = null;
        }
        if (this._animEndHookId != null) {
            Hooks.off("aa.animationEnd", this._animEndHookId);
            this._animEndHookId = null;
        }
        if (this._remoteBroadcastEnabled) {
            this._remoteBroadcastEnabled = false;
            emitRaw(CUE_END_NS, { cueId: this.cueId, sceneId: canvas?.scene?.id ?? "" });
        }
        if (!this._choreoStartDone) {
            this._resolveChoreoStart({ matched: false, effect: null, estImpactMs: 480 });
        }
        if (!this._dodgeDone) {
            this._resolveDodge({ matched: false, missSide: null, effect: null });
        }
        if (!this._impactDone) {
            this._resolveImpact({ matched: false, missSide: null, effect: null });
        }
    }
    _resolveChoreoStart(ev) {
        if (this._choreoStartDone)
            return;
        this._choreoStartDone = true;
        this._choreoStartResolve?.(ev);
    }
    _resolveDodge(ev) {
        if (this._dodgeDone)
            return;
        this._dodgeDone = true;
        this._dodgeResolve?.(ev);
    }
    _resolveImpact(ev) {
        if (this._impactDone)
            return;
        this._impactDone = true;
        this._impactResolve?.(ev);
    }
    _startLoop() {
        if (this._rafId != null || this.disposed)
            return;
        const tick = (rafTs) => {
            if (this.disposed)
                return;
            this._step(rafTs);
            if (this._choreoStartDone && this._impactDone && (this.attackState !== "closeDodge" || this._dodgeDone)) {
                this._rafId = null;
                return;
            }
            this._rafId = requestAnimationFrame(tick);
        };
        this._rafId = requestAnimationFrame(tick);
    }
    _adoptPrimary(nowMs) {
        if (this._primary)
            return;
        if (nowMs - this._lastAdoptScanAt < ADOPT_SCAN_INTERVAL_MS)
            return;
        this._lastAdoptScanAt = nowMs;
        const candidates = getEffectsBySpotName(this.targetId);
        if (!candidates.length)
            return;
        const srcOpts = { isReverse: false, hasFakeSource: this.hasFakeSource };
        for (const e of candidates) {
            if (!isFreshCandidateEffect(e, this.releaseWallTime, this._seenIds, false, this.attackerId, this.pos, srcOpts)) {
                continue;
            }
            _claimedEffects.add(e);
            if (e.id)
                this._seenIds.add(e.id);
            const filePath = normalizeFileKey(e._currentFilePath || this.estimate.filePath || "");
            this._primary = {
                effect: e,
                index: 0,
                filePath,
                cached: getCachedByNormalizedKey(filePath),
                isStretched: Boolean(e.data?.stretchTo),
                launched: false,
                dodged: false,
                impacted: false,
                measuredLaunchMs: null,
                measuredImpactMs: null,
                lastSampleCurMs: -999,
                opticalActive: false,
                opticalMissCount: 0,
                foundAtWallMs: nowMs,
                missSide: null
            };
            break;
        }
    }
    _step(rafTs) {
        const nowMs = Date.now();
        this._adoptPrimary(nowMs);
        if (this.animationEnded && !this._primary) {
            this._resolveChoreoStart({ matched: false, effect: null, estImpactMs: 480 });
            this._resolveDodge({ matched: false, missSide: null, effect: null });
            this._resolveImpact({ matched: false, missSide: null, effect: null });
            return;
        }
        const st = this._primary;
        if (!st)
            return;
        const e = st.effect;
        if (!e)
            return;
        if (!st.filePath && e._currentFilePath) {
            st.filePath = normalizeFileKey(e._currentFilePath);
            st.cached = getCachedByNormalizedKey(st.filePath);
        }
        const ended = Boolean(e._ended || e._isEnding || e.isDestroyed);
        if (!e.ready && !ended)
            return;
        const rate = Math.max(0.25, Math.min(4, Number(e.mediaPlaybackRate) || this.playbackRate || 1));
        const durMs = Math.max(0, Number(e.mediaDurationMs || e._totalDuration || 0));
        const curMs = Math.max(0, (Number(e.mediaCurrentTime) || 0) * 1000);
        const estImpactMs = st.cached
            ? st.cached.impactMs
            : (durMs > 120 ? Math.round(durMs * (this.isHeavy ? 0.44 : 0.38)) : (this.isHeavy ? 600 : 450));
        // 1. Align choreography start so Showstopper's impact lands on AA's impact frame
        const startTargetMs = Math.max(0, estImpactMs - this._choreoImpactMs * rate);
        if (!this._choreoStartDone && (curMs >= startTargetMs || ended)) {
            this._resolveChoreoStart({ matched: true, effect: e, estImpactMs });
        }
        // 2. Hot-cache path: zero-draw direct mediaCurrentTime triggers
        if (st.cached) {
            const c = st.cached;
            const dodgeTargetMs = Math.max(20, c.impactMs - 115 * rate);
            if (this.attackState === "closeDodge" && !st.dodged && (curMs >= dodgeTargetMs || ended)) {
                st.dodged = true;
                this._resolveDodge({ matched: true, missSide: null, effect: e });
            }
            if (!st.impacted && (curMs >= c.impactMs || ended)) {
                st.impacted = true;
                this._resolveImpact({ matched: true, missSide: null, effect: e });
            }
            return;
        }
        // 3. Cold-cache path: optical scan to learn the exact blade-contact frame for this JB2A melee file
        if (!ended) {
            if (curMs - st.lastSampleCurMs < COLD_SAMPLE_INTERVAL_MS) {
                if (st.opticalActive || st.opticalMissCount < 6)
                    return;
            }
            else if (canSpendOpticalBudget(rafTs)) {
                st.lastSampleCurMs = curMs;
                const sm = sampleLiveFrame(e);
                if (sm) {
                    st.opticalActive = true;
                    st.opticalMissCount = 0;
                    if (st.measuredLaunchMs === null && sm.totalEnergy >= 1.5) {
                        st.measuredLaunchMs = curMs;
                    }
                    const dodgeX = sm.xStart + sm.span * 0.52;
                    const impactX = sm.xTarget - Math.max(2, Math.round(sm.span * 0.06));
                    if (this.attackState === "closeDodge" && !st.dodged && (sm.maxX >= dodgeX || curMs >= Math.max(20, estImpactMs - 115 * rate))) {
                        st.dodged = true;
                        this._resolveDodge({ matched: true, missSide: null, effect: e });
                    }
                    if (!st.impacted && curMs >= 90 && (sm.maxX >= impactX || sm.targetEnergy >= 2.0 || curMs >= estImpactMs)) {
                        st.impacted = true;
                        st.measuredImpactMs = curMs;
                        if (st.filePath && durMs > 80) {
                            saveVideoTiming(st.filePath, {
                                durMs,
                                launchMs: st.measuredLaunchMs ?? Math.max(0, curMs - 180),
                                impactMs: st.measuredImpactMs,
                                isStretched: false
                            });
                            st.cached = getCachedByNormalizedKey(st.filePath);
                        }
                        this._resolveImpact({ matched: true, missSide: null, effect: e });
                    }
                    return;
                }
                st.opticalMissCount++;
                if (st.opticalActive || st.opticalMissCount < 6)
                    return;
            }
        }
        // 4. Fallback when media cannot be sampled or ended early
        if (this.attackState === "closeDodge" && !st.dodged && (curMs >= Math.max(20, estImpactMs - 115 * rate) || ended)) {
            st.dodged = true;
            this._resolveDodge({ matched: true, missSide: null, effect: e });
        }
        if (!st.impacted && (curMs >= estImpactMs || ended)) {
            st.impacted = true;
            this._resolveImpact({ matched: true, missSide: null, effect: e });
        }
    }
}
/**
 * Lightweight secondary-target watcher for multi-target ranged volleys (`extraTargets`),
 * tracking AA's `"spot <extraTargetId>"` CanvasEffect created after `releaseWallTime`.
 */
export function waitForExtraTargetAAImpact({ attackerId, targetId, pos, attackState, releaseWallTime, isFirearm = false, isReverse = false, hasFakeSource = false, fallbackFlightMs = 360 }) {
    return new Promise((resolve) => {
        let done = false;
        let rafId = null;
        let tracked = null;
        let lastScanAt = 0;
        const seen = new Set();
        const maxWaitMs = Math.max(2200, fallbackFlightMs + 2600);
        const srcOpts = { isReverse, hasFakeSource };
        const finish = (matched, missSide) => {
            if (done)
                return;
            done = true;
            if (rafId != null)
                cancelAnimationFrame(rafId);
            clearTimeout(timer);
            _activeExtraDisposers.delete(forceStop);
            const rawCur = Number(tracked?.effect?.mediaCurrentTime);
            const mediaMs = Number.isFinite(rawCur) && rawCur >= 0
                ? Math.round(rawCur * 1000)
                : Math.round(tracked?.cached?.impactMs ?? fallbackFlightMs);
            resolve({ matched, missSide, mediaMs });
        };
        const forceStop = () => finish(Boolean(tracked), tracked?.missSide ?? null);
        _activeExtraDisposers.add(forceStop);
        const timer = setTimeout(forceStop, maxWaitMs);
        const tick = (rafTs) => {
            if (done)
                return;
            const nowMs = Date.now();
            if (!tracked && nowMs - lastScanAt >= ADOPT_SCAN_INTERVAL_MS) {
                lastScanAt = nowMs;
                const list = getEffectsBySpotName(targetId);
                const match = list.find((e) => isFreshCandidateEffect(e, releaseWallTime, seen, true, attackerId, pos, srcOpts))
                    ?? list.find((e) => isFreshCandidateEffect(e, releaseWallTime, seen, false, attackerId, pos, srcOpts));
                if (match) {
                    _claimedEffects.add(match);
                    if (match.id)
                        seen.add(match.id);
                    const fp = normalizeFileKey(match._currentFilePath || "");
                    tracked = {
                        effect: match,
                        index: 0,
                        filePath: fp,
                        cached: getCachedByNormalizedKey(fp),
                        isStretched: Boolean(match.data?.stretchTo),
                        launched: false,
                        dodged: false,
                        impacted: false,
                        measuredLaunchMs: null,
                        measuredImpactMs: null,
                        lastSampleCurMs: -999,
                        opticalActive: false,
                        opticalMissCount: 0,
                        foundAtWallMs: nowMs,
                        missSide: (attackState === "miss" || attackState === "closeDodge") ? computeDodgeSideFromEffect(match, pos) : null
                    };
                }
            }
            if (tracked) {
                const e = tracked.effect;
                const isMissDodge = attackState === "miss" || attackState === "closeDodge";
                if (!tracked.filePath && e._currentFilePath) {
                    tracked.filePath = normalizeFileKey(e._currentFilePath);
                    tracked.cached = getCachedByNormalizedKey(tracked.filePath);
                }
                if (isMissDodge && tracked.missSide === null) {
                    tracked.missSide = computeDodgeSideFromEffect(e, pos);
                }
                const ended = Boolean(e._ended || e._isEnding || e.isDestroyed);
                if (e.ready || ended) {
                    const rate = Math.max(0.25, Math.min(4, Number(e.mediaPlaybackRate) || 1));
                    const curMs = Math.max(0, (Number(e.mediaCurrentTime) || 0) * 1000);
                    const durMs = Math.max(0, Number(e.mediaDurationMs || e._totalDuration || 0));
                    if (!tracked.cached && tracked.filePath) {
                        tracked.cached = getCachedByNormalizedKey(tracked.filePath);
                    }
                    if (tracked.cached) {
                        const targetMs = isMissDodge
                            ? Math.max(tracked.cached.launchMs + 15, tracked.cached.impactMs - (isFirearm ? 55 : 95) * rate)
                            : tracked.cached.impactMs;
                        if (curMs >= targetMs || ended) {
                            finish(true, tracked.missSide);
                            return;
                        }
                    }
                    else if (!ended) {
                        if (curMs - tracked.lastSampleCurMs >= COLD_SAMPLE_INTERVAL_MS && canSpendOpticalBudget(rafTs)) {
                            tracked.lastSampleCurMs = curMs;
                            const sm = sampleLiveFrame(e);
                            if (sm) {
                                tracked.opticalActive = true;
                                tracked.opticalMissCount = 0;
                                if (tracked.isStretched) {
                                    const threshX = isMissDodge
                                        ? sm.xStart + sm.span * 0.78
                                        : sm.xTarget - Math.max(2, Math.round(sm.span * 0.05));
                                    if (sm.maxX >= threshX || (!isMissDodge && sm.targetEnergy >= 2.2)) {
                                        finish(true, tracked.missSide);
                                        return;
                                    }
                                }
                                else if (curMs >= (durMs ? Math.min(480, durMs * 0.26) : fallbackFlightMs)) {
                                    finish(true, tracked.missSide);
                                    return;
                                }
                            }
                            else {
                                tracked.opticalMissCount++;
                                if (!tracked.opticalActive && tracked.opticalMissCount >= 6 && curMs >= (durMs ? durMs * 0.4 : fallbackFlightMs)) {
                                    finish(true, tracked.missSide);
                                    return;
                                }
                            }
                        }
                    }
                    else if (ended) {
                        finish(true, tracked.missSide);
                        return;
                    }
                }
            }
            rafId = requestAnimationFrame(tick);
        };
        rafId = requestAnimationFrame(tick);
    });
}
