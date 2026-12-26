/**
 * FinisherEffect — base class for all finishers.
 *
 * A finisher is a token-destruction animation. Contract:
 *
 *   static id          unique id ('fire-finisher', ...)
 *   static icon        FontAwesome icon class for the menu card
 *   static damageType  optional dnd5e damage type binding ('fire', ...)
 *   static sequential  true when the finisher is a reactive death animation
 *                      designed to chain cleanly after an external spell VFX
 *                      (e.g. Automated Animations / Sequencer projectile impact)
 *   static synth       procedural sound flavor key (finisher-audio.mjs)
 *   static sequencer   Sequencer/JB2A garnish: [{ file, delay, scale, ... }]
 *   static splatter    Splatter decal config: { size, color } | null
 *   static playback    { duration, camera, bars }
 *   static aftermath   'ringOnly' — token is NOT deleted: stays on the scene as
 *                      a live "ring-only" marker (subject art hidden via
 *                      `ring.subject.texture`, see `applyRingOnly`);
 *                      'frozen' — token is NOT deleted: stays as a frozen statue
 *                      with an icy tint (`texture.tint`, see `applyFrozenTint`);
 *                      'corpse' — token stays visible on the scene physically
 *                      moved, rotated, and perforated with persistent through-body
 *                      holes (`flags.showstopper.corpseDamage`) unless the user
 *                      explicitly enables `hideToken` or `removeToken`
 *   static play(ctx)   engine choreography (`ctx` = FinisherRunner)
 *
 * Execution flow: `execute()` → resolve targets → socket broadcast → `runLocal()`
 * on every client. During playback the real token is hidden and replaced by a
 * sliced double (`ctx.capture()`). Target resolution priority: explicit `tokenIds`
 * → targeted tokens → controlled tokens.
 *
 * "Token 1 executes Token 2" interaction: if a token OUTSIDE the target list is
 * controlled when triggered, it acts as the attacker (`options.attackerId`,
 * resolved once in `execute` so every client sees the exact same scene).
 * Choreographies read `ctx.attackerCenter` / `ctx.dirFromAttacker`, and melee
 * finishers open with `ctx.dashStrike()` — lunging the attacker into the victim.
 */
import { BaseEffect } from '../base-effect.mjs';
import { FinisherRunner, Ease } from './finisher-engine.mjs';
import { effectRegistry } from '../registry.mjs';
import { playFinisherSound } from './finisher-audio.mjs';
import { warmupForFinisherRun } from './finisher-warmup.mjs';
import { playSequencerEffects, splatterSplash, showstopperBlood } from './finisher-integrations.mjs';
import { isRingToken } from '../../general/token-ring.mjs';
import { getSocket } from '../../core/socket-manager.mjs';
import { MODULE_ID } from '../../config.mjs';
/** Transparent subject art: keeps the dynamic ring while hiding the portrait. */
const RING_ONLY_ART = 'modules/showstopper/assets/ring-blank.png';
/** Icy tint for a persistent frozen statue (cold): matches the final tile tint
 *  of the choreography so the handoff from clone to real token is seamless. */
export const FROZEN_TINT = '#bfe6ff';
/**
 * Normalizes `texture.tint` to a lowercase CSS hex string. In Foundry v14
 * `ColorField.initialize` returns a `foundry.utils.Color` instance (subclass of
 * `Number`), NOT a string (`common/data/fields.mjs`, `common/utils/color.mjs`) —
 * calling `.toLowerCase()` directly throws a TypeError. Always read and compare
 * through this normalizer, and always store strings in flags (`Color` objects
 * do not serialize cleanly in flags).
 */
export function textureTintCss(value) {
    const v = value ?? '#ffffff';
    if (typeof v === 'string' && v)
        return v.toLowerCase();
    try {
        const css = Color.from(v).css;
        return css ? css.toLowerCase() : '#ffffff';
    }
    catch {
        return '#ffffff';
    }
}
/** One-time base-class global registrations (invoked from `registerSocketHandler`
 *  of EVERY finisher subclass — only a single hook listener is needed). */
const finisherEffectGlobals = { deleteHookReady: false };
/** Flag storing the original `subject.texture` ('' = was null, i.e. base token art). */
const RING_ONLY_FLAG = 'flags.showstopper.ringOnlyArt';
/** Flag storing the original `texture.tint` prior to freezing. */
const FROZEN_FLAG = 'flags.showstopper.frozenTint';
/** True for aftermaths whose default is to leave the dead token visible on the canvas. */
function isVisibleCorpseAftermath(aftermath) {
    return aftermath === 'frozen' || aftermath === 'corpse';
}
/**
 * Finisher execution coordinator (per client):
 * - Primary (physical & ranged) camera-driven finishers execute exclusively one
 *   at a time (`_exclusiveTail`) so attacker lunges and camera framing never fight.
 * - Secondary / non-camera reactive finishers (`sequential = true`, e.g. Fireball AoE)
 *   and camera-free multi-target batches execute SIMULTANEOUSLY across all struck
 *   tokens (`_inFlightConcurrent`), waiting only for any active exclusive finisher.
 * - Duplicate triggers for a token that is already running or queued are deduplicated.
 */
let _exclusiveTail = Promise.resolve();
const _inFlightConcurrent = new Set();
const _activeTokenPromises = new Map();
const _seenRunIds = new Map();
const _recentAutoTokens = new Map();
const RUN_ID_TTL_MS = 15000;
const AUTO_TOKEN_DEDUP_MS = 8000;
function _pruneTimestampMap(map, ttlMs, now) {
    if (map.size <= 32)
        return;
    for (const [k, ts] of map.entries()) {
        if (now - ts > ttlMs)
            map.delete(k);
    }
}
function _resetFinisherQueues() {
    _exclusiveTail = Promise.resolve();
    _inFlightConcurrent.clear();
    _activeTokenPromises.clear();
    _seenRunIds.clear();
    _recentAutoTokens.clear();
}
export class FinisherEffect extends BaseEffect {
    static category = 'finishers';
    static enabled = true;
    static damageType = null;
    static weaponTypes = null;
    static sequential = false;
    static synth = 'generic';
    static sequencer = [];
    static splatter = null;
    static playback = { duration: 3000, camera: true, bars: false };
    /** Whether this finisher matches the resolved attacking weapon metadata. */
    static matchesWeapon(weapon) {
        if (!weapon || !Array.isArray(this.weaponTypes) || !this.weaponTypes.length)
            return false;
        const base = String(weapon.baseItem ?? '').toLowerCase();
        return Boolean(base && this.weaponTypes.some(t => String(t).toLowerCase() === base));
    }
    /** 'fire-finisher' → localization stem 'showstopper.cut-ins.finisher.fire'. */
    static get localizationKey() {
        return this.id.replace(/-finisher$/, '');
    }
    static getSettingsSchema() {
        return [
            ...super.getSettingsSchema(),
            {
                name: 'intensity',
                type: 'range',
                label: game.i18n.localize(`${MODULE_ID}.cut-ins.finisher.common.settings.intensity`),
                hint: game.i18n.localize(`${MODULE_ID}.cut-ins.finisher.common.settings.intensityHint`),
                group: 'unique',
                min: 0.5,
                max: 1.5,
                step: 0.1,
                suffix: '×',
                default: 1
            },
            {
                name: 'camera',
                type: 'checkbox',
                label: game.i18n.localize(`${MODULE_ID}.cut-ins.finisher.common.settings.camera`),
                hint: game.i18n.localize(`${MODULE_ID}.cut-ins.finisher.common.settings.cameraHint`),
                group: 'unique',
                default: this.playback?.camera !== false
            },
            {
                name: 'cinematic',
                type: 'checkbox',
                label: game.i18n.localize(`${MODULE_ID}.cut-ins.finisher.common.settings.cinematic`),
                hint: game.i18n.localize(`${MODULE_ID}.cut-ins.finisher.common.settings.cinematicHint`),
                group: 'unique',
                default: true
            },
            {
                name: 'hideToken',
                type: 'checkbox',
                label: game.i18n.localize(`${MODULE_ID}.cut-ins.finisher.common.settings.hideToken`),
                hint: game.i18n.localize(`${MODULE_ID}.cut-ins.finisher.common.settings.hideTokenHint`),
                group: 'unique',
                default: !isVisibleCorpseAftermath(this.aftermath)
            },
            {
                name: 'removeToken',
                type: 'checkbox',
                label: game.i18n.localize(`${MODULE_ID}.cut-ins.finisher.common.settings.removeToken`),
                hint: game.i18n.localize(`${MODULE_ID}.cut-ins.finisher.common.settings.removeTokenHint`),
                group: 'unique',
                default: false
            }
        ];
    }
    /** Priority order: explicit tokenIds → user targets → controlled tokens. */
    static resolveTargets(config = {}) {
        if (config.tokenIds?.length) {
            return config.tokenIds.map(id => canvas.tokens.get(id)).filter(Boolean);
        }
        const targeted = [...(game.user.targets ?? [])];
        if (targeted.length)
            return targeted;
        const controlled = [...(canvas.tokens?.controlled ?? [])];
        return controlled;
    }
    static getHint() {
        if (!this.enabled)
            return game.i18n.localize(`${MODULE_ID}.cut-ins.ui.comingSoon`);
        return '';
    }
    /**
     * Hides the token's subject image while leaving its native dynamic ring intact
     * (GM document update — persistent across all clients and reloads): overrides
     * `ring.subject.texture` with a transparent blank texture. The original path
     * is saved in `flags.showstopper.ringOnlyArt` ('' = was null, i.e. token art).
     * To restore: Token Config → Ring tab → clear Subject Texture (or copy the flag
     * back into `ring.subject.texture`). Tokens without a dynamic ring cannot become
     * ring-only markers and exit early.
     * `preview: true` — menu preview leaves the document untouched (`options.preview`).
     */
    static async applyRingOnly(token, { preview = false, hideAfter = undefined, removeAfter = undefined } = {}) {
        try {
            // Menu preview must never permanently hide or alter a live token
            if (preview)
                return;
            if (!game.user.isGM)
                return;
            const doc = token?.document;
            if (!doc || token.destroyed)
                return;
            const settings = this.getSettings?.() ?? {};
            const willRemove = removeAfter ?? (settings.removeToken === true);
            if (willRemove)
                return;
            const willHide = hideAfter ?? (settings.hideToken ?? !isVisibleCorpseAftermath(this.aftermath));
            if (willHide) {
                if (!doc.hidden)
                    await doc.update({ hidden: true });
                return;
            }
            // `corpse` aftermath keeps the real token subject art visible (never swaps to ring-blank.png)
            if (this.aftermath === 'corpse')
                return;
            if (!isRingToken(doc))
                return;
            if (doc.ring?.subject?.texture === RING_ONLY_ART)
                return; // already a ring-only marker
            const updates = { 'ring.subject.texture': RING_ONLY_ART };
            const prev = doc.flags?.showstopper?.ringOnlyArt;
            if (prev === undefined || prev === null) {
                updates[RING_ONLY_FLAG] = doc.ring?.subject?.texture ?? '';
            }
            await doc.update(updates);
        }
        catch (e) {
            console.warn(`${MODULE_ID} | ring-only/hide aftermath failed`, e);
        }
    }
    /**
     * Freezes a token into a persistent icy statue (GM document update — visible to
     * all clients and preserved across reloads): sets `texture.tint` to icy blue
     * (`#bfe6ff` — matching the final tile tint of the choreography for a seamless
     * handoff in `_dispose`). The original tint is stored in `flags.showstopper.frozenTint`.
     * To unfreeze: restore `texture.tint` from the flag and unset the flag (via toggle
     * macro or manually in Token Config → Appearance). Works on ANY token (dynamic-ring
     * or standard — `texture.tint` tints the subject art in both modes).
     * `preview: true` — menu preview leaves the document untouched (`options.preview`).
     */
    static async applyFrozenTint(token, { preview = false } = {}) {
        try {
            if (preview)
                return;
            if (!game.user.isGM)
                return;
            const doc = token?.document;
            if (!doc || token.destroyed)
                return;
            // Frozen marker is the FLAG, not the tint: comparing `texture.tint` directly
            // on a live client (`Color` instance in v14 `ColorField` / cross-client drift)
            // failed to recognize `#bfe6ff` and re-froze the token on every run
            if (doc.flags?.showstopper?.frozenTint !== undefined)
                return; // already frozen
            // Never save `FROZEN_TINT` itself as the "original" tint: tokens left in an
            // inconsistent state by an older bug (flag cleared while icy tint remained)
            // would otherwise record `#bfe6ff` as original and never thaw back to white
            const cur = textureTintCss(doc.texture?.tint);
            const saved = cur === FROZEN_TINT ? '#ffffff' : cur;
            await doc.update({
                [FROZEN_FLAG]: saved,
                'texture.tint': FROZEN_TINT
            });
        }
        catch (e) {
            console.warn(`${MODULE_ID} | frozen tint failed`, e);
        }
    }
    /** True while any finisher (or a specific token's finisher) is running or queued on this client. */
    static isRunning(tokenId = null) {
        if (tokenId)
            return _activeTokenPromises.has(tokenId);
        return _activeTokenPromises.size > 0;
    }
    /** Triggers the finisher: resolves targets and broadcasts to all clients.
     * @param {{tokenIds?: string[], options?: object}} config
     */
    static async execute(config = {}) {
        const resolvedTargets = this.resolveTargets(config);
        if (!resolvedTargets.length) {
            ui.notifications.warn(game.i18n.localize(`${MODULE_ID}.cut-ins.ui.selectToken`));
            return;
        }
        // Skip targets that already have a finisher running or queued so rapid double-clicks
        // or overlapping hooks never broadcast redundant animations on the same token.
        const targets = resolvedTargets.filter(t => !_activeTokenPromises.has(t.id));
        if (!targets.length)
            return;
        const settings = this.getSettings();
        const defaultCamera = this.playback?.camera !== false;
        // Attacker = first controlled token outside `targets`: provides directional
        // vectors (side slashes, knockback, beams). Resolved once before broadcast so
        // every client renders the exact same scene.
        const attacker = [...(canvas.tokens?.controlled ?? [])]
            .find(t => !targets.some(tg => tg.id === t.id)) ?? null;
        const options = {
            intensity: settings.intensity ?? 1,
            camera: settings.camera ?? defaultCamera,
            cinematic: settings.cinematic ?? true,
            hideAfter: settings.hideToken ?? !isVisibleCorpseAftermath(this.aftermath),
            removeAfter: settings.removeToken ?? false,
            attackerId: attacker?.id ?? null,
            ...config.options
        };
        // `removeToken` is the only irreversible menu action without confirmation:
        // prompt once on the initiating client before broadcasting; choreographies and
        // API callers can pass `options.confirmed = true` to bypass the dialog
        if (options.removeAfter && !options.confirmed) {
            const confirmed = await foundry.applications.api.DialogV2.confirm({
                window: { title: game.i18n.localize(`${MODULE_ID}.cut-ins.finisher.common.confirmRemoveTitle`) },
                content: `<p>${game.i18n.localize(`${MODULE_ID}.cut-ins.finisher.common.confirmRemoveContent`)}</p>`
            });
            if (!confirmed)
                return;
        }
        const seed = (Math.random() * 0x100000000) >>> 0;
        const runId = `${Date.now().toString(36)}-${seed.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
        getSocket().executeForEveryone(`showFinisher:${this.id}`, {
            id: this.id,
            runId,
            tokenIds: targets.map(t => t.id),
            options,
            // Deterministic choreography RNG seed: minted ONCE on the initiating client
            // and broadcast to everyone so each player's local runner produces identical
            // scatter/jitter trajectories (see `FinisherRunner._rng`)
            seed
        });
    }
    /** Preview: runs locally without socket broadcast or token deletion. */
    static async preview(config = {}) {
        const targets = this.resolveTargets(config);
        if (!targets.length) {
            ui.notifications.warn(game.i18n.localize(`${MODULE_ID}.cut-ins.ui.selectToken`));
            return;
        }
        // Preview plays the same "Token 1 executes Token 2" interaction as live combat:
        // attacker = first controlled token outside `targets`
        const settings = this.getSettings();
        const defaultCamera = this.playback?.camera !== false;
        const attacker = [...(canvas.tokens?.controlled ?? [])]
            .find(t => !targets.some(tg => tg.id === t.id)) ?? null;
        return this.runLocal({
            id: this.id,
            tokenIds: [targets[0].id],
            options: {
                intensity: settings.intensity ?? 1,
                camera: settings.camera ?? defaultCamera,
                cinematic: settings.cinematic ?? true,
                removeAfter: false,
                attackerId: attacker?.id ?? null,
                ...config.options,
                preview: true
            }
        });
    }
    /**
     * Socket handler entry point:
     * - Secondary / camera-free multi-target runs (e.g. Fireball AoE) execute simultaneously.
     * - Primary camera-driven runs serialize cleanly one after another.
     */
    static async runLocal(data = {}) {
        const now = Date.now();
        if (typeof data.runId === 'string' && data.runId) {
            const prevSeen = _seenRunIds.get(data.runId) ?? 0;
            if (now - prevSeen < RUN_ID_TTL_MS)
                return;
            _seenRunIds.set(data.runId, now);
            _pruneTimestampMap(_seenRunIds, RUN_ID_TTL_MS, now);
        }
        const seenIds = new Set();
        const tokens = (data.tokenIds ?? [])
            .map(id => canvas.tokens.get(id))
            .filter(t => {
            if (!t || t.destroyed || seenIds.has(t.id))
                return false;
            seenIds.add(t.id);
            return true;
        });
        if (!tokens.length)
            return;
        const settings = this.getSettings();
        const defaultCamera = this.playback?.camera !== false;
        const options = {
            intensity: settings.intensity ?? 1,
            camera: settings.camera ?? defaultCamera,
            cinematic: settings.cinematic ?? true,
            hideAfter: settings.hideToken ?? !isVisibleCorpseAftermath(this.aftermath),
            removeAfter: false,
            ...data.options
        };
        const wantCamera = typeof options.camera === 'boolean' ? options.camera : defaultCamera;
        const isConcurrentRun = Boolean(options.concurrent === true
            || (options.concurrent !== false && !wantCamera && (this.sequential === true || tokens.length > 1)));
        const baseSeed = Number.isFinite(data.seed) ? (data.seed >>> 0) : null;
        if (isConcurrentRun) {
            const waits = [];
            const runnable = [];
            for (const token of tokens) {
                const existing = _activeTokenPromises.get(token.id);
                if (existing) {
                    waits.push(existing.catch(() => { }));
                    continue;
                }
                if (options.auto === true && !options.preview) {
                    const tsNow = Date.now();
                    const prevAuto = _recentAutoTokens.get(token.id) ?? 0;
                    if (tsNow - prevAuto < AUTO_TOKEN_DEDUP_MS)
                        continue;
                    _recentAutoTokens.set(token.id, tsNow);
                    _pruneTimestampMap(_recentAutoTokens, AUTO_TOKEN_DEDUP_MS * 2, tsNow);
                }
                runnable.push(token);
            }
            const gate = _exclusiveTail;
            const batchSize = runnable.length;
            for (let i = 0; i < batchSize; i++) {
                const token = runnable[i];
                const tokenSeed = baseSeed !== null
                    ? (i === 0 ? baseSeed : ((baseSeed ^ Math.imul(i + 1, 0x9e3779b1)) >>> 0))
                    : null;
                const tokenOpts = batchSize > 1
                    ? { ...options, batchIndex: i, batchSize }
                    : options;
                let job;
                job = gate.catch(() => { }).then(async () => {
                    if (token.destroyed)
                        return;
                    if (tokenOpts.auto === true && !tokenOpts.preview && token.document?.hidden)
                        return;
                    await this._runFinisher(token, tokenOpts, tokenSeed);
                }).finally(() => {
                    _inFlightConcurrent.delete(job);
                    if (_activeTokenPromises.get(token.id) === job)
                        _activeTokenPromises.delete(token.id);
                });
                _inFlightConcurrent.add(job);
                _activeTokenPromises.set(token.id, job);
                waits.push(job);
            }
            await Promise.all(waits);
            return;
        }
        for (let i = 0; i < tokens.length; i++) {
            const token = tokens[i];
            // If a finisher is already running or queued for this exact token, do NOT launch
            // a second one on it — just await the in-flight run and move on.
            const existing = _activeTokenPromises.get(token.id);
            if (existing) {
                await existing.catch(() => { });
                continue;
            }
            if (options.auto === true && !options.preview) {
                const tsNow = Date.now();
                const prevAuto = _recentAutoTokens.get(token.id) ?? 0;
                if (tsNow - prevAuto < AUTO_TOKEN_DEDUP_MS)
                    continue;
                _recentAutoTokens.set(token.id, tsNow);
                _pruneTimestampMap(_recentAutoTokens, AUTO_TOKEN_DEDUP_MS * 2, tsNow);
            }
            const tokenSeed = baseSeed !== null
                ? (i === 0 ? baseSeed : ((baseSeed ^ Math.imul(i + 1, 0x9e3779b1)) >>> 0))
                : null;
            // Exclusive serialization: wait for any active exclusive OR concurrent batch before running.
            const barrier = _inFlightConcurrent.size > 0
                ? Promise.all([_exclusiveTail, ..._inFlightConcurrent]).then(() => { })
                : _exclusiveTail;
            const job = barrier.catch(() => { }).then(async () => {
                if (token.destroyed)
                    return;
                if (options.auto === true && !options.preview && token.document?.hidden)
                    return;
                await this._runFinisher(token, options, tokenSeed);
            });
            _exclusiveTail = job.catch(() => { });
            _activeTokenPromises.set(token.id, job);
            try {
                await job;
            }
            finally {
                if (_activeTokenPromises.get(token.id) === job)
                    _activeTokenPromises.delete(token.id);
            }
        }
    }
    /** Executes a single finisher on a single token. */
    static async _runFinisher(token, options, seed) {
        const useCinematic = options.cinematic !== false;
        const wantBars = Boolean(this.playback.bars || useCinematic);
        const wantCamera = typeof options.camera === 'boolean'
            ? options.camera
            : (this.playback?.camera !== false);
        const wantHideUi = typeof options.hideUi === 'boolean'
            ? options.hideUi
            : useCinematic;
        const skipLeadIn = Boolean(options.fromSequentialHit
            || (!wantCamera && this.sequential)
            || options.leadInMs === 0
            || (!useCinematic && !wantCamera && !wantHideUi));
        // Priority warm-up before camera lead-in so shaders, ring frames, blood pool, and
        // this finisher's Sequencer/audio assets are hot before choreography frame 0.
        const warmupAttacker = options.attackerId ? canvas.tokens?.get?.(options.attackerId) : null;
        warmupForFinisherRun(this, token, warmupAttacker);
        const runner = new FinisherRunner({
            effectId: this.id,
            token,
            seed,
            options: {
                ...options,
                camera: wantCamera,
                deferHide: !skipLeadIn,
                // When auto-removing, keep the token hidden across all clients so it doesn't
                // flash visible for a single frame right before deletion; if `delete()` fails,
                // the GM restores visibility and broadcasts recovery over the socket.
                // `aftermath` finishers (`ringOnly`/`frozen`) NEVER delete the token (early
                // return below) — setting `keepHidden` on them would leave the victim permanently
                // invisible because restore is suppressed and delete-failure rescue never runs
                keepHidden: options.removeAfter === true && !options.preview && this.aftermath !== 'frozen'
            }
        });
        // The constructor has already attached the ticker (and armed `_enforceHidden` unless deferred),
        // whereas `run()`'s watchdog only starts after `playLeadIn()`. Arm an outer safety watchdog
        // immediately so even a stalled lead-in can never leak bars/UI/camera or jam `_exclusiveTail`.
        let killFinalized = false;
        const outerWatchdog = setTimeout(() => {
            if (!runner._disposed) {
                console.warn(`${MODULE_ID} | Finisher ${this.id} outer watchdog: forced stop`);
                try {
                    runner.fx?.stop?.();
                }
                catch { /* noop */ }
                if (!runner._disposed)
                    runner._halt();
            }
        }, 30000);
        outerWatchdog?.unref?.();
        const finalizeKillIfNeeded = async () => {
            if (killFinalized || !options.finalizeKill || options.preview)
                return;
            killFinalized = true;
            const activeGM = game.users?.activeGM ?? null;
            const isKillAuthority = Boolean(game.user?.isGM && (!activeGM || game.user.id === activeGM.id));
            if (!isKillAuthority)
                return;
            const actor = token?.actor;
            const isProtectedPc = Boolean(actor?.type === 'character' && actor.hasPlayerOwner);
            if (!actor || isProtectedPc)
                return;
            const curHp = Number(actor.system?.attributes?.hp?.value ?? 0);
            const curTemp = Number(actor.system?.attributes?.hp?.temp ?? 0);
            const killUpdates = {};
            if (curHp > 0)
                killUpdates['system.attributes.hp.value'] = 0;
            if (curTemp > 0)
                killUpdates['system.attributes.hp.temp'] = 0;
            if (options.killTempMax !== undefined && Number.isFinite(Number(options.killTempMax))) {
                const curTempMax = Number(actor.system?._source?.attributes?.hp?.tempmax ?? actor.system?.attributes?.hp?.tempmax ?? 0);
                if (Number(options.killTempMax) !== curTempMax) {
                    killUpdates['system.attributes.hp.tempmax'] = Number(options.killTempMax);
                }
            }
            if (!Object.keys(killUpdates).length)
                return;
            try {
                await actor.update(killUpdates, {
                    skipAutoFinisher: true,
                    ssSuppressDamageNumbers: true,
                    ssSuppressBlood: true,
                    ssFinisherKill: true
                });
            }
            catch (e) {
                console.warn(`${MODULE_ID} | finisher kill HP finalization failed`, e);
            }
        };
        try {
            const cinemaAspect = 2.39;
            const cbHelper = globalThis.showstopper?.cinematicBars?.computeAspectBarHeight;
            let barHeight;
            if (typeof cbHelper === 'function') {
                barHeight = cbHelper(cinemaAspect);
            }
            else {
                const vw = Number(globalThis.window?.innerWidth);
                const vh = Number(globalThis.window?.innerHeight);
                const curAspect = (Number.isFinite(vw) && Number.isFinite(vh) && vw > 0 && vh > 0) ? (vw / vh) : (16 / 9);
                const rawPct = curAspect >= cinemaAspect ? 0 : (1 - curAspect / cinemaAspect) * 50;
                barHeight = rawPct < 0.5 ? 0 : Number(Math.max(0, Math.min(24, rawPct)).toFixed(2));
            }
            if (wantBars || useCinematic || wantHideUi) {
                runner.startCinematicAtmosphere({
                    duration: (Number(this.playback.duration) || 3000) + (skipLeadIn ? 0 : 1200),
                    barHeight,
                    bars: wantBars,
                    vignette: useCinematic,
                    hideUi: wantHideUi,
                    elevated: true,
                    aspect: cinemaAspect
                });
            }
            if (!skipLeadIn) {
                await runner.playLeadIn({
                    camera: wantCamera,
                    durationMs: typeof options.leadInMs === 'number' ? options.leadInMs : null
                });
                if (runner._stopped || token.destroyed)
                    return;
            }
            // Engage victim visuals right as action starts (no invisible gap during camera flight)
            runner.engageVictim();
            // Audio: custom sound file in settings takes precedence over synthesis.
            // `synthDelay` offsets flavor start on choreographies with `dashStrike` whose
            // t=0-aligned beats would otherwise play ahead of the visuals by the lunge
            // duration — applied ONLY when an attacker is actually present
            const isSecondaryBatchFollower = Number(options.batchIndex ?? 0) > 0;
            const soundPath = isSecondaryBatchFollower ? null : this.getSoundPath();
            if (soundPath) {
                this.playSound(this.getSoundVolume());
            }
            else if (!isSecondaryBatchFollower && this.synth && this.synth !== 'none') {
                const synthDelay = runner.attackerCenter ? (this.synthDelay ?? 0) : 0;
                if (synthDelay > 0) {
                    runner.after(synthDelay, () => playFinisherSound(this.synth, this.getSoundVolume()));
                }
                else {
                    playFinisherSound(this.synth, this.getSoundVolume());
                }
            }
            playSequencerEffects(this.sequencer, token);
            // Blood: persistent Showstopper blood decals (falls back to Splatter if disabled).
            // Spawned at impact time (delay of first Sequencer garnish), GM-only since scene
            // flags are written by the GM. `dir` = attacker center for directional splatter.
            // Preview NEVER writes decals so third-party defs with `static splatter` don't
            // mint permanent scene blood when previewed from the menu
            if (this.splatter && game.user.isGM && !options.preview) {
                const attacker = options.attackerId ? canvas.tokens.get(options.attackerId) : null;
                const dir = attacker?.center ?? null;
                const size = this.splatter.size ?? 2;
                const strikeAt = Math.max(250, this.sequencer?.[0]?.delay ?? 0);
                runner.after(strikeAt, () => {
                    try {
                        if (token.destroyed)
                            return;
                        if (token.document?.getFlag?.(MODULE_ID, 'bloodDisabled') === true
                            || token.document?.flags?.[MODULE_ID]?.bloodDisabled === true)
                            return;
                        if (!showstopperBlood(token, { size, dir })) {
                            splatterSplash(token, this.splatter);
                        }
                    }
                    catch { /* blood decals are optional */ }
                });
            }
            await runner.run(ctx => this.play(ctx));
            await finalizeKillIfNeeded();
            if (!options.preview && game.user?.isGM) {
                try {
                    const attackerTok = options.attackerId ? canvas.tokens?.get?.(options.attackerId) : null;
                    if (attackerTok) {
                        globalThis.showstopper?.Stats?.recordFinisher?.(attackerTok, token, this.id);
                    }
                }
                catch { /* stat tracking is optional */ }
            }
        }
        finally {
            clearTimeout(outerWatchdog);
            if (!runner._disposed) {
                try {
                    runner.fx?.stop?.();
                }
                catch { /* noop */ }
                if (!runner._disposed)
                    runner._halt();
            }
            if (!killFinalized && options.finalizeKill && !options.preview) {
                await finalizeKillIfNeeded();
            }
        }
        if (runner._halted)
            return;
        // `frozen` corpses remain visible on the scene as icy statues unless explicitly hidden/removed.
        if (this.aftermath === 'frozen') {
            if (options.hideAfter === true && !options.preview && !options.removeAfter && game.user.isGM && !token.destroyed && !token.document?.hidden) {
                try {
                    await token.document.update({ hidden: true });
                }
                catch { /* optional */ }
            }
            return;
        }
        // `corpse` finishers leave the real token moved, rotated, and perforated on the scene unless
        // the user explicitly opts into `hideToken: true` or `removeToken: true`.
        if (this.aftermath === 'corpse') {
            if (options.hideAfter === true && !options.preview && !options.removeAfter && game.user.isGM && !token.destroyed && !token.document?.hidden) {
                try {
                    await token.document.update({ hidden: true });
                }
                catch { /* optional */ }
            }
            if (!options.removeAfter)
                return;
        }
        // Default aftermath for non-frozen finishers: hide the token from players (`hidden: true`)
        // so it disappears cleanly from player view while remaining accessible to the GM.
        if (options.hideAfter !== false && !options.removeAfter && !options.preview && game.user.isGM && !token.destroyed) {
            if (!token.document?.hidden) {
                try {
                    await token.document.update({ hidden: true });
                }
                catch { /* optional */ }
            }
            return;
        }
        // Safeguard for sessions without an active GM client: `keepHidden` above is set on
        // ALL clients, while token deletion is performed by the GM only (block below). If the
        // GM disconnected after broadcast, nobody clears the hidden entry and the victim stays
        // invisible until F5. After 10s, if the hidden entry is still stuck (entry present with
        // zero live runners), force-show locally via the same helper as `finisher:showToken`.
        // Normal deletion removes the entry earlier via `deleteToken`, making this a no-op.
        if (runner._keepHidden && !game.user.isGM) {
            setTimeout(() => {
                try {
                    if (!token.destroyed && FinisherRunner._hiddenEntryStuck(token.id)) {
                        this._forceShowTokens([token.id]);
                    }
                }
                catch { /* noop */ }
            }, 10000);
        }
        // Preview never deletes the token (`preview()` contract: non-destructive),
        // even if a caller passed `removeAfter: true` in `config.options`
        if (options.removeAfter && !options.preview && game.user.isGM && !token.destroyed) {
            try {
                await token.document.delete();
                // Token deleted — hidden tracking entry is no longer needed
                FinisherRunner._dropHiddenEntry(token.id);
            }
            catch (e) {
                console.warn(`${MODULE_ID} | Finisher token removal failed`, e);
                // Deletion failed: restore token visibility locally and across all other clients
                runner._keepHidden = false;
                runner._restoreTokenVisuals();
                try {
                    getSocket().executeForOthers('finisher:showToken', { tokenIds: [token.id] });
                }
                catch { /* noop */ }
            }
        }
    }
    /**
     * Default choreography: attacker lunge (when present), flash + shockwave +
     * DIRECTIONAL tile scatter — blasting the body in a cone away from the attacker.
     * Used whenever a subclass or declarative definition omits a custom `play()`.
     */
    static async play(ctx) {
        const cap = ctx.capture();
        const { center, grid } = ctx;
        // "Token 1 executes Token 2" interaction: short wind-up pause when no attacker
        if (ctx.attackerCenter) {
            ctx.focusShift({ fromScale: 1.12, toScale: 1.24, focusMs: 120, holdFromMs: 40, panMs: 220, holdMs: 1200, returnMs: 480 });
            await ctx.dashStrike();
        }
        else {
            ctx.zoomCamera({ scale: 1.24, ms: 260, holdMs: 1200, returnMs: 480 });
            await ctx.wait(200);
        }
        ctx.flash({ radius: grid * 3, duration: 500, color: 0xffffff });
        ctx.shockwave({ r1: grid * 4, duration: 800, color: 0xffffff, width: 5 });
        ctx.shake({ duration: 450, strength: 12 });
        ctx.cameraPunch({
            zoom: 0.1,
            tiltDeg: 1.8 * (ctx.dirFromAttacker.x >= 0 ? 1 : -1),
            kick: 18,
            dir: ctx.dirFromAttacker,
            attackMs: 45,
            holdMs: 90,
            releaseMs: 360
        });
        if (cap) {
            const coneA = Math.atan2(ctx.dirFromAttacker.y, ctx.dirFromAttacker.x);
            cap.eachTile(t => {
                // 70% of tiles scatter in a cone away from the attacker, 30% radially:
                // reads clearly as a directional blow without looking artificially uniform
                const angle = ctx.chance(0.7)
                    ? coneA + ctx.rand(-0.55, 0.55)
                    : Math.atan2(t.hy - center.y, t.hx - center.x) + ctx.rand(-0.5, 0.5);
                const dist = ctx.rand(grid * 0.5, ctx.rand(1.2, 2.6) * grid * (ctx.attackerCenter ? 1.25 : 1));
                // Ring-safe: re-read `t.sprite` every frame — a direct tween on the initially
                // captured sprite gets dropped when dynamic-ring upgrade swaps the body sprite
                // (which previously left the ring clone frozen instead of scattering)
                const spin = ctx.rand(-2.5, 2.5);
                const sc = { k: 0 };
                ctx.tween(sc, { k: 1 }, {
                    duration: ctx.rand(700, 1200),
                    delay: ctx.rand(0, 250),
                    ease: Ease.outCubic,
                    onUpdate: () => {
                        const s = t.sprite;
                        if (!s || s.destroyed)
                            return;
                        const k = sc.k;
                        s.x = t.hx + Math.cos(angle) * dist * k;
                        s.y = t.hy + Math.sin(angle) * dist * k;
                        s.rotation = spin * k;
                        s.alpha = 1 - k;
                    }
                });
            });
        }
        ctx.particles({
            texture: 'soft', blend: 'add', count: 80,
            life: [500, 1100], size: [4, 10], shrink: 0.7,
            tint: [0xffffff, 0xfff2cc],
            spawn: p => {
                p.x = center.x + ctx.rand(-20, 20);
                p.y = center.y + ctx.rand(-20, 20);
                const a = ctx.attackerCenter
                    ? Math.atan2(ctx.dirFromAttacker.y, ctx.dirFromAttacker.x) + ctx.rand(-0.7, 0.7)
                    : ctx.rand(0, Math.PI * 2);
                const v = ctx.rand(60, 240);
                p.vx = Math.cos(a) * v;
                p.vy = Math.sin(a) * v;
                p.drag = 1.5;
            }
        }).burst(60);
        await ctx.wait(1400);
    }
    static registerSocketHandler(socket) {
        // Dispatch via `effectRegistry`: the registry supports hot-REPLACING effects
        // by id (`registerFinisher` with an existing id), whereas `socket.register` is
        // first-wins; routing through the registry ensures broadcast playback uses the
        // latest choreography instead of diverging from local menu previews
        socket.register(`showFinisher:${this.id}`, (d, senderId) => {
            if (!senderId || !game?.users?.get?.(senderId))
                return;
            return (effectRegistry.get(d?.id) ?? this).runLocal(d);
        });
        // Emergency token visibility recovery if post-finisher GM deletion fails
        // (registered by every subclass, first-wins — shared handler)
        socket.register('finisher:showToken', (d, senderId) => {
            if (!senderId || !game?.users?.get?.(senderId)?.isGM)
                return;
            return this._forceShowTokens(d?.tokenIds);
        });
        // `removeAfter` deletion replicates to ALL clients, whereas `_dropHiddenEntry`
        // was called only on the GM — leaving disposed runner refs (with token/actor graphs)
        // in `_hiddenTokens` on player clients for the rest of the session. Clean up on `deleteToken`.
        if (!finisherEffectGlobals.deleteHookReady) {
            finisherEffectGlobals.deleteHookReady = true;
            Hooks.on('deleteToken', doc => {
                const id = doc?.id ?? doc?._id;
                if (id) {
                    try {
                        FinisherRunner._dropHiddenEntry(id);
                    }
                    catch { /* noop */ }
                }
            });
            Hooks.on('canvasTearDown', () => {
                _resetFinisherQueues();
            });
        }
    }
    /** Force-restores visibility on all visual parts of the given tokens (see engine `_hideTokenVisuals`). */
    static _forceShowTokens(tokenIds = []) {
        for (const id of tokenIds) {
            const token = canvas.tokens.get(id);
            if (!token || token.destroyed)
                continue;
            // Direct recovery: clear the entire hidden entry so per-frame enforcement
            // from any live runners stands down and doesn't fight emergency unhide
            FinisherRunner._clearHiddenEntry(id);
            // The PlaceableObject itself is the MASTER switch (`_hideTokenVisuals` hides
            // it too): without restoring `token.visible`, core `_refreshVisibility` recomputes
            // `mesh.visible = false` and leaves the token stuck invisible until F5
            for (const part of [token, token.mesh, token.ring, token.border, token.bars, token.tooltip]) {
                if (!part)
                    continue;
                try {
                    part.renderable = true;
                    part.visible = true;
                }
                catch { /* noop */ }
            }
            try {
                const items = globalThis.showstopper?.dynamicItems?.manager?._displays?.get?.(id);
                if (items) {
                    for (const d of items.values()) {
                        for (const s of [d?._sprite, d?._glowSprite]) {
                            if (!s)
                                continue;
                            s.renderable = true;
                            s.visible = true;
                        }
                    }
                }
            }
            catch { /* noop */ }
        }
    }
    /** Shared finisher CSS styles (injected once by `effectRegistry`). */
    static getStyles() {
        return `
.ss-finisher-screenflash {
  position: fixed;
  inset: 0;
  z-index: 9998;
  pointer-events: none;
  opacity: 0;
}
.ss-finisher-vignette {
  position: fixed;
  inset: 0;
  z-index: 9993;
  pointer-events: none;
  opacity: 0;
  background: radial-gradient(ellipse at center, rgba(0, 0, 0, 0) 46%, rgba(0, 0, 0, 0.38) 78%, rgba(0, 0, 0, 0.88) 100%);
}
body.ss-finisher-hide-ui #interface,
body.ss-finisher-hide-ui #pause,
body.ss-finisher-hide-ui #tooltip,
body.ss-finisher-hide-ui #notifications,
body.ss-finisher-hide-ui .application,
body.ss-finisher-hide-ui #discord-voice-portraits,
body.ss-finisher-hide-ui .ss-inv-notif-container,
body.ss-finisher-hide-ui #ui-top,
body.ss-finisher-hide-ui #ui-left,
body.ss-finisher-hide-ui #ui-right,
body.ss-finisher-hide-ui #ui-bottom,
body.ss-finisher-hide-ui #sidebar,
body.ss-finisher-hide-ui #hotbar,
body.ss-finisher-hide-ui #navigation,
body.ss-finisher-hide-ui #controls,
body.ss-finisher-hide-ui #players {
  opacity: 0 !important;
  pointer-events: none !important;
  transition: opacity 340ms cubic-bezier(0.22, 1, 0.36, 1) !important;
}
body.ss-finisher-reveal-ui #interface,
body.ss-finisher-reveal-ui #pause,
body.ss-finisher-reveal-ui #tooltip,
body.ss-finisher-reveal-ui #notifications,
body.ss-finisher-reveal-ui .application,
body.ss-finisher-reveal-ui #discord-voice-portraits,
body.ss-finisher-reveal-ui .ss-inv-notif-container,
body.ss-finisher-reveal-ui #ui-top,
body.ss-finisher-reveal-ui #ui-left,
body.ss-finisher-reveal-ui #ui-right,
body.ss-finisher-reveal-ui #ui-bottom,
body.ss-finisher-reveal-ui #sidebar,
body.ss-finisher-reveal-ui #hotbar,
body.ss-finisher-reveal-ui #navigation,
body.ss-finisher-reveal-ui #controls,
body.ss-finisher-reveal-ui #players {
  transition: opacity 420ms cubic-bezier(0.22, 1, 0.36, 1) !important;
}
`;
    }
    static getPreloadAssets() {
        const assets = super.getPreloadAssets();
        return assets;
    }
}
