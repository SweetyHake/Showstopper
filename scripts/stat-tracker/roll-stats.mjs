const MODULE_ID = 'showstopper';
const SETTING_KEY = 'stats';
const SAVE_DELAY = 2000;
const ACTIVITY_SAVE_THROTTLE_MS = 60_000;
const DEFAULT_SESSION_IDLE_HOURS = 6;
const MAX_LOG = 100;
import { StatsRepository } from './persistence.mjs';
import { StatsApp } from './stats-app.mjs';
import { registerRawHandler, emitRaw, getCurrentSocketSenderId } from '../core/socket-manager.mjs';
const SOCKET_NS_TRACK = 'stats.track';
const PORTRAIT_STUBS = new Set([
    '',
    'icons/svg/mystery-man.svg',
    'icons/mystery-man.svg',
    'systems/dnd5e/icons/svg/actors/character.svg',
    'systems/dnd5e/icons/svg/actors/npc.svg',
    'systems/dnd5e/icons/svg/actors/vehicle.svg',
    'systems/dnd5e/icons/svg/actors/group.svg'
]);
const VIDEO_EXT_RE = /\.(webm|mp4|m4v|ogv|mov)(?:[?#].*)?$/i;
const NON_TRACKABLE_ACTOR_TYPES = new Set(['group', 'encounter', 'faction']);
const MAX_TURN_TIME_MS = 10 * 60 * 1000;
const OWNER_LEVEL = 3;
const NEGATIVE_STATUSES = new Set([
    'blinded', 'charmed', 'deafened', 'frightened', 'grappled', 'incapacitated',
    'paralyzed', 'petrified', 'poisoned', 'prone', 'restrained', 'stunned',
    'unconscious', 'exhaustion', 'burning', 'cursed', 'diseased', 'silenced',
    'slowed', 'bleeding', 'suffocating'
]);
const IGNORED_STATUSES = new Set([
    'dead', 'concentrating', 'bloodied', 'coverHalf', 'coverThreeQuarters',
    'coverTotal', 'burrowing', 'crawling', 'dodging', 'ethereal', 'flying',
    'hiding', 'hovering', 'sleeping', 'surprised', 'transformed'
]);
const MAX_KEYS = new Set([
    'best', 'maxHit', 'maxTaken', 'maxHeal', 'highestLevel',
    'bestHit', 'bestMiss', 'bestCrit', 'bestNat20', 'bestNat1',
    'bestSaveSuccess', 'bestSaveFail'
]);
const MIN_KEYS = new Set(['worst', 'minHpSurvived']);
const ADV_TARGET_STATUSES = new Set([
    'prone', 'blinded', 'restrained', 'stunned', 'paralyzed', 'unconscious'
]);
const DISADV_ATTACKER_STATUSES = new Set([
    'blinded', 'frightened', 'poisoned', 'restrained', 'prone'
]);
const CLUTCH_ADV_TTL_MS = 3000;
const TEMP_HP_GIVER_TTL_MS = 30 * 60 * 1000;
const LIVE_KEYS = new Set([
    'curHit', 'curMiss', 'curCrit', 'curNat20', 'curNat1',
    'curSaveSuccess', 'curSaveFail'
]);
const PARTY_FILTER_MODES = new Set(['auto', 'primaryParty', 'assignedOnly', 'allOwned']);
class StatsMenuLauncher extends foundry.applications.api.ApplicationV2 {
    async render(_options, _options2) {
        return RollStats.showStats();
    }
}
class RollStats {
    static _store = null;
    static _saveTimer = null;
    static _dirty = false;
    static _lastStoreSaveAt = 0;
    static _rotating = false;
    static _rollLog = [];
    // Data revision: incremented on every stats mutation (roll, rotation, reset).
    // The UI (StatsApp) caches the aggregated list and recomputes it only when
    // the revision changes, avoiding a world scan and deep _sum on every checkbox toggle.
    static _dataRev = 0;
    // Subscribers notified on data revision changes (auto-refreshes open StatsApp).
    static _dataRevSubs = new Set();
    // Incremental index of persisted/tracked actor UUIDs with statTracker flags
    // so hot reads avoid scanning every scene & token in the world.
    static _statCharIdIndex = null;
    static _repository = new StatsRepository();
    // Instance dedup: prevents counting the same Roll instance twice if a hook
    // fires repeatedly. Cross-path dedup (activity -> message) uses roll signatures.
    static _seenRolls = new WeakSet();
    static _seenSpellUses = new Set();
    static _seenActivityUses = new Set();
    static _seenInitKeys = new Set();
    static _suppressDownActors = new Map();
    static _handledDownActors = new Map();
    static _recentCalcDamage = new Map();
    static _clutchAdvContext = new Map();
    static _tempHpGivers = new Map();
    static _downedBy = new Map();
    static _deathFailsInDown = new Map();
    static _deathSuccessesInDown = new Map();
    static _combatRuntime = {
        combatId: null,
        firstBloodClaimed: false,
        turnKills: new Map(),
        damagersByTarget: new Map(),
        activeTurnActorUuid: null,
        activeTurnStartMs: 0,
        joinedCombats: new Set(),
        currentRound: null
    };
    static _TRACK_CATS = new Set([
        'attack', 'attackOutcome', 'spellCast', 'damage', 'healing',
        'undoDamage', 'undoHealing', 'concentration', 'concentrationEvent',
        'save', 'abilityCheck', 'skill', 'tool', 'deathSave',
        'initiative', 'combatTurn', 'combatMove', 'finisher',
        'action', 'condition', 'assist', 'combatJoin', 'synergy'
    ]);
    static _CROSS_ACTOR_CATS = new Set([
        'damage', 'healing', 'undoDamage', 'undoHealing', 'attackOutcome', 'condition', 'finisher',
        'synergy', 'assist'
    ]);
    static _MAX_SPELL_KEYS = 150;
    static _MAX_MAP_KEYS = 60;
    static _MAX_NEMESIS_KEYS = 5;
    static _MAX_PAIR_KEYS = 30;
    // Events queued locally while no GM is connected (see _emitTrack).
    static _emitQueue = [];
    static _EMIT_QUEUE_MAX = 200;
    // ── init / persist ──────────────────────────────
    static registerSettings() {
        game.settings.register(MODULE_ID, SETTING_KEY, {
            scope: 'world', config: false, type: Object, default: {}
        });
        game.settings.register(MODULE_ID, 'statsEnabled', {
            name: 'showstopper.Stats.StatsEnabled.Name',
            hint: 'showstopper.Stats.StatsEnabled.Hint',
            scope: 'world', config: false, type: Boolean, default: true
        });
        game.settings.register(MODULE_ID, 'statsPartyFilter', {
            name: 'showstopper.Stats.PartyFilter.Name',
            hint: 'showstopper.Stats.PartyFilter.Hint',
            scope: 'world',
            config: false,
            type: String,
            default: 'auto'
        });
        if (game.system?.id === 'dnd5e') {
            game.settings.registerMenu(MODULE_ID, 'statsMenu', {
                name: 'showstopper.Stats.Title',
                label: 'showstopper.Stats.OpenButton',
                hint: 'showstopper.Stats.MenuHint',
                icon: 'fa-solid fa-chart-column',
                type: StatsMenuLauncher,
                restricted: false
            });
        }
    }
    static getPartyFilterMode() {
        try {
            const mode = game.settings?.get?.(MODULE_ID, 'statsPartyFilter');
            if (PARTY_FILTER_MODES.has(mode))
                return mode;
        }
        catch { /* setting not registered yet */ }
        return 'auto';
    }
    static async setPartyFilterMode(mode) {
        if (!game.user?.isGM || !PARTY_FILTER_MODES.has(mode))
            return;
        await game.settings.set(MODULE_ID, 'statsPartyFilter', mode);
        this._bumpDataRev();
    }
    static getSessionIdleHours() {
        return DEFAULT_SESSION_IDLE_HOURS;
    }
    static _midiActive() {
        return game.modules?.get('midi-qol')?.active === true;
    }
    static async init() {
        this._store ??= { currentDate: this._today(), sessionStart: Date.now(), lastActivityAt: null, hottestRound: null };
        await this._load();
        this._registerHooks();
        registerRawHandler(SOCKET_NS_TRACK, (payload) => this._onSocketTrack(payload));
        console.log(`${MODULE_ID} | RollStats ready`);
    }
    static async _load() {
        this._store = (await this._repository.getSettings()) || {};
        this._rollLog = await this._repository.getLog();
        let normalized = false;
        if (!this._store.currentDate) {
            this._store.currentDate = this._today();
            normalized = true;
        }
        if (!this._store.sessionStart) {
            this._store.sessionStart = Date.now();
            normalized = true;
        }
        if (this._store.lastActivityAt === undefined) {
            this._store.lastActivityAt = null;
            normalized = true;
        }
        if (this._store.hottestRound === undefined) {
            this._store.hottestRound = null;
            normalized = true;
        }
        if (this._store.lastCombat === undefined) {
            this._store.lastCombat = null;
            normalized = true;
        }
        // Rotate on idle timeout (or persist normalized metadata) only on the aggregator GM.
        if (this._isAggregator()) {
            const rotated = await this._maybeRotateByIdle();
            if (!rotated && normalized)
                await this._saveNow();
        }
    }
    static _saveLog(force) {
        if (!game.user?.isGM)
            return;
        this._repository.setLog(this._rollLog.slice(-MAX_LOG), force);
    }
    static registerLogSetting() {
        game.settings.register(MODULE_ID, 'statsLog', {
            scope: 'world', config: false, type: Object, default: []
        });
    }
    static async newSession() {
        if (!game.user?.isGM)
            return;
        const confirmed = await foundry.applications.api.DialogV2.confirm({
            window: { title: 'showstopper.Stats.ConfirmNewSessionTitle', icon: 'fa-solid fa-circle-plus' },
            content: `<p class="ss-dialog-text">${game.i18n.localize('showstopper.Stats.ConfirmNewSessionContent')}</p>`
        });
        if (!confirmed)
            return;
        await this._rotateSession(this._today());
    }
    static async resetStats() {
        if (!game.user.isGM)
            return;
        const confirmed = await foundry.applications.api.DialogV2.confirm({
            window: { title: 'showstopper.Stats.ConfirmResetTitle', icon: 'fa-solid fa-triangle-exclamation' },
            content: `<p class="ss-dialog-text">${game.i18n.localize('showstopper.Stats.ConfirmResetContent')}</p>`
        });
        if (!confirmed)
            return;
        await this._flushFlags();
        const unsets = [];
        // unsetFlag is async: await every unset before writing fresh values so an
        // event arriving between flush and unset cannot resurrect cleared stats.
        for (const actor of this._allStatActors()) {
            unsets.push(actor.unsetFlag('showstopper', 'statTracker').catch(e => console.error('showstopper | unsetFlag error', e)));
            for (const item of actor.items) {
                unsets.push(item.unsetFlag('showstopper', 'statTracker').catch(e => console.error('showstopper | unsetFlag error', e)));
            }
        }
        await Promise.all(unsets);
        // Events arriving between flush and unset echoes rehydrated pending entries
        // from the OLD flag — clear them so the next flush won't resurrect reset stats.
        this._repository.clearPending();
        this._store.sessionStart = Date.now();
        this._store.currentDate = this._today();
        this._store.lastActivityAt = null;
        this._store.hottestRound = null;
        this._store.lastCombat = null;
        this._combatRuntime.currentRound = null;
        this._clutchAdvContext.clear();
        this._tempHpGivers.clear();
        this._downedBy.clear();
        this._deathFailsInDown.clear();
        this._deathSuccessesInDown.clear();
        this._rollLog = [];
        this._bumpDataRev();
        this._saveLog(true);
        await this._saveNow();
    }
    /** Current data revision — cache invalidation key for UI views. */
    static get dataRev() { return this._dataRev; }
    /**
     * Subscribe to data revision bumps (used for throttled re-renders of an open
     * StatsApp). Returns an unsubscribe callback.
     */
    static onDataRevChange(cb) {
        this._dataRevSubs.add(cb);
        return () => this._dataRevSubs.delete(cb);
    }
    static _indexCharId(uuid) {
        if (this._statCharIdIndex && uuid)
            this._statCharIdIndex.add(uuid);
    }
    static _invalidateCharIdIndex() {
        this._statCharIdIndex = null;
    }
    static _bumpDataRev(preserveIndex = false) {
        if (!preserveIndex)
            this._invalidateCharIdIndex();
        this._dataRev++;
        for (const cb of this._dataRevSubs) {
            try {
                cb(this._dataRev);
            }
            catch (e) {
                console.error(`${MODULE_ID} | dataRev subscriber failed:`, e);
            }
        }
    }
    /**
     * Return all actors carrying stats: linked actors in game.actors plus synthetic
     * actors of unlinked tokens across all scenes. For inactive scenes, token.actor
     * may be null (lazily instantiated) — such tokens are skipped and their stats
     * simply wait until that scene becomes active.
     */
    static _allStatActors() {
        const actors = [...(game.actors ?? [])];
        for (const scene of game.scenes ?? []) {
            for (const token of scene.tokens ?? []) {
                const actor = token.actor;
                if (actor?.isToken)
                    actors.push(actor);
            }
        }
        return actors;
    }
    static _scheduleSave() {
        this._dirty = true;
        if (this._saveTimer)
            return;
        const elapsed = Date.now() - this._lastStoreSaveAt;
        const delay = elapsed >= ACTIVITY_SAVE_THROTTLE_MS
            ? SAVE_DELAY
            : Math.max(SAVE_DELAY, ACTIVITY_SAVE_THROTTLE_MS - elapsed);
        this._saveTimer = setTimeout(() => {
            this._saveTimer = null;
            if (this._dirty)
                this._saveNow();
        }, delay);
    }
    static async _saveNow() {
        if (this._saveTimer) {
            clearTimeout(this._saveTimer);
            this._saveTimer = null;
        }
        this._dirty = false;
        this._lastStoreSaveAt = Date.now();
        await this._repository.saveSettings(this._store);
    }
    static _today() {
        const d = new Date();
        const p = n => String(n).padStart(2, '0');
        return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
    }
    static _hasSessionData() {
        if (this._rollLog?.length > 0)
            return true;
        for (const id of this._getAllCharIds()) {
            const data = this._getPeriodData(id, 'session');
            if (data && this.hasActivity(data))
                return true;
        }
        return false;
    }
    static _shouldRotateByIdle(now = Date.now()) {
        const idleHours = this.getSessionIdleHours();
        if (!Number.isFinite(idleHours) || idleHours <= 0)
            return false;
        const store = this._store;
        if (!store)
            return false;
        const thresholdMs = idleHours * 3600_000;
        const lastActivityAt = Number(store.lastActivityAt);
        if (Number.isFinite(lastActivityAt) && lastActivityAt > 0) {
            return (now - lastActivityAt) >= thresholdMs;
        }
        // Backwards compatibility for legacy worlds without lastActivityAt:
        // never rotate an empty session; if session data exists, fall back to sessionStart.
        if (!this._hasSessionData())
            return false;
        const sessionStart = Number(store.sessionStart);
        if (!Number.isFinite(sessionStart) || sessionStart <= 0)
            return false;
        return (now - sessionStart) >= thresholdMs;
    }
    static async _maybeRotateByIdle(now = Date.now()) {
        if (this._rotating || !this._isAggregator())
            return false;
        if (!this._shouldRotateByIdle(now))
            return false;
        await this._rotateSession(this._today());
        return true;
    }
    /**
     * Shared session rotation: merge session -> lifetime across all actors, then
     * clear session data and the roll log. GM-only; flushes pending flags before merging.
     */
    static async _rotateSession(today = this._today()) {
        if (!game.user?.isGM)
            return;
        if (this._rotating)
            return;
        this._rotating = true;
        try {
            const pendingEntries = this._repository.pendingActorIds()
                .map(id => this._repository.getPendingActorData(id))
                .filter(Boolean);
            await this._flushFlags();
            for (const entry of pendingEntries) {
                entry.lifetime = this._zeroLiveStreaks(this._pruneStats(this._sum(entry.lifetime, entry.session)));
                entry.session = this._freshActorData();
                this._repository.queueActorData(entry.actor, entry.session, entry.lifetime);
            }
            for (const actor of game.actors) {
                // Do not skip an actor whose event rehydrated a pending entry DURING flush:
                // rotate that pending entry directly (it still holds the pre-rotation flag)
                // so the session does not cross the boundary unrotated. For entries already
                // rotated by the first loop above, this is an idempotent no-op (session is zeroed).
                const pending = this._repository.getPendingActorData(actor.uuid);
                const flag = pending
                    ? { session: pending.session, lifetime: pending.lifetime }
                    : actor.getFlag('showstopper', 'statTracker');
                if (!flag?.session)
                    continue;
                const merged = this._zeroLiveStreaks(this._sum(this._migrate(flag.lifetime), this._migrate(flag.session)));
                this._repository.queueActorData(actor, this._freshActorData(), this._pruneStats(merged));
            }
            // Unlinked tokens store session/lifetime on token.actorData and are not in game.actors.
            for (const actor of this._allStatActors()) {
                if (!actor.isToken)
                    continue;
                const pending = this._repository.getPendingActorData(actor.uuid);
                const flag = pending
                    ? { session: pending.session, lifetime: pending.lifetime }
                    : actor.getFlag('showstopper', 'statTracker');
                if (!flag?.session)
                    continue;
                const merged = this._zeroLiveStreaks(this._sum(this._migrate(flag.lifetime), this._migrate(flag.session)));
                this._repository.queueActorData(actor, this._freshActorData(), this._pruneStats(merged));
            }
            await this._flushFlags();
            this._store.currentDate = today;
            this._store.sessionStart = Date.now();
            this._store.lastActivityAt = null;
            this._store.hottestRound = null;
            this._store.lastCombat = null;
            this._combatRuntime.currentRound = null;
            this._clutchAdvContext.clear();
            this._downedBy.clear();
            this._deathFailsInDown.clear();
            this._deathSuccessesInDown.clear();
            this._rollLog = [];
            this._bumpDataRev();
            this._saveLog(true);
            await this._saveNow();
        }
        finally {
            this._rotating = false;
        }
    }
    // ── data model ──────────────────────────────────
    static _freshActorData() {
        return {
            attacks: {
                total: 0, crits: 0, fumbles: 0, nat20: 0, nat1: 0, adv: 0, dis: 0,
                hits: 0, misses: 0, nearMisses: 0, barelyHit: 0, expandedCrits: 0,
                melee: 0, ranged: 0, weaponAttacks: 0, spellAttacks: 0
            },
            damage: {
                dealt: 0, summonDealt: 0, taken: 0, downs: 0, byType: {},
                maxHit: 0, maxHitSource: '', maxTaken: 0, overkill: 0,
                friendlyFire: 0, selfDamage: 0, mitigated: 0, hitsTaken: 0,
                dodged: 0, barelyDodged: 0, takenByType: {}
            },
            healing: {
                total: 0, received: 0, given: 0, summonGiven: 0,
                self: 0, ally: 0, revives: 0, revived: 0, overheal: 0,
                tempHpGiven: 0, tempHpReceived: 0, maxHeal: 0
            },
            spells: {
                total: 0, byName: {}, byLevel: {},
                cantrips: 0, leveled: 0, highestLevel: 0, upcasts: 0, bySchool: {}
            },
            saveSummary: { total: 0, successes: 0, failures: 0 },
            checks: { abilityCheck: { total: 0, best: 0 }, skill: {}, tool: {}, save: {} },
            deathSaves: { total: 0, successes: 0, failures: 0, critSuccess: 0, critFail: 0 },
            concentration: { total: 0, successes: 0, failures: 0, started: 0, broken: 0 },
            dice: {
                d20Sum: 0, d20Count: 0, highRolls: 0, lowRolls: 0,
                clutchSuccesses: 0, nearFails: 0,
                doubleNat20: 0, doubleNat1: 0,
                stolenCrits: 0, disadvCrits: 0,
                advTurnedMissToHit: 0, disadvTurnedHitToMiss: 0
            },
            synergy: {
                clutchAdvGiven: 0,
                clutchAdvDamage: 0,
                clutchAdvCrits: 0,
                bonusHitsGiven: 0,
                bonusSavesGiven: 0,
                disadvBlocksGiven: 0,
                tempHpAbsorbed: 0,
                tempHpSaves: 0,
                pairs: {}
            },
            drama: {
                survivedOnBrink: 0,
                minHpSurvived: null,
                survivedTwoDeathFails: 0,
                deathCritComeback: 0,
                vendettas: 0,
                nemesisBySource: {}
            },
            streaks: {
                curHit: 0, bestHit: 0,
                curMiss: 0, bestMiss: 0,
                curCrit: 0, bestCrit: 0,
                curNat20: 0, bestNat20: 0,
                curNat1: 0, bestNat1: 0,
                curSaveSuccess: 0, bestSaveSuccess: 0,
                curSaveFail: 0, bestSaveFail: 0
            },
            kills: 0,
            combat: {
                combats: 0, turns: 0, turnTimeMs: 0, distanceMoved: 0,
                finishers: 0, bossKills: 0, firstBloods: 0, multiKills: 0, assists: 0,
                initiative: { total: 0, sum: 0, best: 0, worst: null, firstCount: 0, lastCount: 0 }
            },
            actions: {
                reactions: 0, bonusActions: 0,
                consumables: 0, potions: 0, scrolls: 0, features: 0,
                shortRests: 0, longRests: 0, hitDiceRolled: 0
            },
            conditions: {
                receivedTotal: 0, received: {},
                inflictedTotal: 0, inflicted: {},
                buffsGiven: 0
            },
            nat20: 0, nat1: 0,
            advantageCount: 0, disadvantageCount: 0,
            dcSum: 0, dcCount: 0,
            summonerId: null
        };
    }
    /**
     * Normalize persisted flag data to the current schema by merging a zeroed
     * skeleton with saved values so missing fields are backfilled.
     */
    static _migrate(data) {
        return this._pruneStats(this._sum(this._freshActorData(), data && typeof data === 'object' ? data : {}));
    }
    /**
     * Cap campaign-accumulated maps so they cannot grow unbounded: keep only
     * the most-used entries when over the limit.
     */
    static _pruneStats(stats) {
        const byName = stats?.spells?.byName;
        if (byName && typeof byName === 'object') {
            const keys = Object.keys(byName);
            if (keys.length > this._MAX_SPELL_KEYS) {
                const weight = k => (byName[k]?.count || 0) + (byName[k]?.damage || 0) / 10;
                keys.sort((a, b) => weight(b) - weight(a));
                for (const k of keys.slice(this._MAX_SPELL_KEYS))
                    delete byName[k];
            }
        }
        const capNumericMap = (map) => {
            if (!map || typeof map !== 'object')
                return;
            const keys = Object.keys(map);
            if (keys.length <= this._MAX_MAP_KEYS)
                return;
            keys.sort((a, b) => (Number(map[b]) || 0) - (Number(map[a]) || 0));
            for (const k of keys.slice(this._MAX_MAP_KEYS))
                delete map[k];
        };
        capNumericMap(stats?.conditions?.received);
        capNumericMap(stats?.conditions?.inflicted);
        capNumericMap(stats?.damage?.byType);
        capNumericMap(stats?.damage?.takenByType);
        const nemesis = stats?.drama?.nemesisBySource;
        if (nemesis && typeof nemesis === 'object') {
            const keys = Object.keys(nemesis);
            if (keys.length > this._MAX_NEMESIS_KEYS) {
                const weight = (k) => {
                    const e = nemesis[k];
                    return (Number(e?.downs) || 0) * 1000
                        + (Number(e?.killedByMe) || 0) * 500
                        + (Number(e?.damage) || 0)
                        + (Number(e?.hits) || 0) * 5;
                };
                keys.sort((a, b) => weight(b) - weight(a));
                for (const k of keys.slice(this._MAX_NEMESIS_KEYS))
                    delete nemesis[k];
            }
        }
        const pairs = stats?.synergy?.pairs;
        if (pairs && typeof pairs === 'object') {
            const keys = Object.keys(pairs);
            if (keys.length > this._MAX_PAIR_KEYS) {
                const weight = (k) => {
                    const p = pairs[k];
                    return (Number(p?.revives) || 0) * 10
                        + (Number(p?.tempHpSaves) || 0) * 8
                        + (Number(p?.clutchAdv) || 0) * 5
                        + (Number(p?.disadvBlocks) || 0) * 5
                        + (Number(p?.bonusSaves) || 0) * 4
                        + (Number(p?.comboKills) || 0) * 4
                        + (Number(p?.heals) || 0) * 2
                        + (Number(p?.buffs) || 0)
                        + (Number(p?.clutchAdvDamage) || 0) / 15;
                };
                keys.sort((a, b) => weight(b) - weight(a));
                for (const k of keys.slice(this._MAX_PAIR_KEYS))
                    delete pairs[k];
            }
        }
        return stats;
    }
    /**
     * Resolve a stats key to an Actor document. Keys are UUIDs ("Actor.*" or
     * "Scene.*.Token.*" for unlinked tokens); bare IDs are also accepted for
     * legacy log entries.
     */
    static _resolveStatActor(key) {
        if (!key)
            return null;
        const byId = game.actors?.get(key);
        if (byId)
            return byId;
        try {
            const doc = fromUuidSync(key);
            if (!doc)
                return null;
            if (doc instanceof Actor)
                return doc;
            return doc.actor ?? null;
        }
        catch (e) {
            return null;
        }
    }
    /**
     * Resolve an Actor from a chat message speaker. Prefer resolving via the
     * token first: for unlinked tokens, speaker.actor points to the base actor
     * whose stats must stay separate from the token's synthetic actor.
     */
    static _resolveSpeakerActor(speaker) {
        if (speaker?.token && speaker?.scene) {
            const viaToken = this._resolveStatActor(`Scene.${speaker.scene}.Token.${speaker.token}`);
            if (viaToken)
                return viaToken;
        }
        return speaker?.actor ? this._resolveStatActor(speaker.actor) : null;
    }
    static _ensureActorData(actor) {
        const key = actor?.uuid;
        if (!key)
            return null;
        let entry = this._repository.getPendingActorData(key);
        if (!entry) {
            const flag = foundry.utils.deepClone(actor.getFlag('showstopper', 'statTracker')) || {};
            if (!flag.session || typeof flag.session !== 'object') {
                flag.session = this._freshActorData();
                flag.lifetime = this._freshActorData();
            }
            else {
                flag.session = this._migrate(flag.session);
                flag.lifetime = (flag.lifetime && typeof flag.lifetime === 'object') ? this._migrate(flag.lifetime) : this._freshActorData();
            }
            entry = { actor, session: flag.session, lifetime: flag.lifetime };
            this._repository.queueActorData(actor, flag.session, flag.lifetime);
        }
        this._indexCharId(key);
        this._scheduleFlagFlush();
        return entry;
    }
    static _getActorData(charId) {
        const pending = this._repository.getPendingActorData(charId);
        if (pending)
            return pending;
        const actor = this._resolveStatActor(charId);
        if (!actor)
            return null;
        if (actor.uuid && actor.uuid !== charId) {
            const byActorUuid = this._repository.getPendingActorData(actor.uuid);
            if (byActorUuid)
                return byActorUuid;
        }
        const flag = actor.getFlag('showstopper', 'statTracker');
        if (!flag?.session)
            return null;
        return { actor, session: flag.session, lifetime: flag.lifetime || this._freshActorData() };
    }
    static _freshPair() {
        return {
            heals: 0, revives: 0, buffs: 0,
            clutchAdv: 0, clutchAdvDamage: 0,
            bonusSaves: 0, disadvBlocks: 0,
            tempHpSaves: 0, comboKills: 0
        };
    }
    static _getD20(rolls, isAttack = false) {
        const out = {
            result: 0,
            hasNat20: false,
            hasNat1: false,
            advantage: false,
            disadvantage: false,
            hasPair: false,
            high: 0,
            low: 0,
            critThreshold: 20,
            fumbleThreshold: 1,
            doubleNat20: false,
            doubleNat1: false,
            stolenCrit: false,
            disadvCrit: false
        };
        if (!rolls?.length)
            return out;
        const roll = rolls[0];
        const actives = [];
        const pool = [];
        let modAdv = false;
        let modDis = false;
        const d20Dice = [];
        for (const d of roll?.dice || []) {
            if (d?.faces === 20)
                d20Dice.push(d);
        }
        if (!d20Dice.length && Array.isArray(roll?.terms)) {
            for (const term of roll.terms) {
                if (term?.faces === 20 && Array.isArray(term.results))
                    d20Dice.push(term);
            }
        }
        for (const d of d20Dice) {
            const mods = Array.isArray(d.modifiers) ? d.modifiers : [];
            if (mods.some(m => /^kh/i.test(String(m))))
                modAdv = true;
            if (mods.some(m => /^kl/i.test(String(m))))
                modDis = true;
            for (const r of d.results || []) {
                const val = Number(r?.result);
                if (!Number.isFinite(val))
                    continue;
                if (!r.rerolled)
                    pool.push(val);
                if (r.active !== false && !r.dropped && !r.discarded && !r.rerolled)
                    actives.push(val);
            }
        }
        out.result = actives.length ? Math.max(...actives) : (roll?.total ?? 0);
        out.hasNat20 = actives.includes(20);
        out.hasNat1 = actives.includes(1);
        const advMode = Number(roll?.options?.advantageMode ?? 0);
        const rawAdv = roll?.hasAdvantage === true || advMode === 1 || (pool.length >= 2 && modAdv);
        const rawDis = roll?.hasDisadvantage === true || advMode === -1 || (pool.length >= 2 && modDis);
        out.advantage = rawAdv && !rawDis;
        out.disadvantage = rawDis && !rawAdv;
        out.hasPair = pool.length >= 2;
        out.high = out.hasPair ? Math.max(...pool) : out.result;
        out.low = out.hasPair ? Math.min(...pool) : out.result;
        const rawCrit = isAttack ? Number(roll?.options?.criticalSuccess ?? 20) : 20;
        const rawFumble = isAttack ? Number(roll?.options?.criticalFailure ?? 1) : 1;
        out.critThreshold = Number.isFinite(rawCrit) && rawCrit >= 1 && rawCrit <= 20 ? rawCrit : 20;
        out.fumbleThreshold = Number.isFinite(rawFumble) && rawFumble >= 1 && rawFumble <= 20 ? rawFumble : 1;
        if (out.advantage && out.hasPair) {
            out.doubleNat20 = out.high === 20 && out.low === 20;
            out.doubleNat1 = out.high === 1 && out.low === 1;
        }
        if (out.disadvantage && out.hasPair) {
            out.stolenCrit = out.high >= out.critThreshold && out.low < out.critThreshold;
            out.disadvCrit = out.low >= out.critThreshold;
        }
        return out;
    }
    /**
     * Shared d20 roll counters: stats.nat20/nat1/advantageCount/disadvantageCount
     * plus dice telemetry (d20Sum/d20Count/highRolls/lowRolls/clutchSuccesses/nearFails
     * and dice karma: doubleNat20/doubleNat1/stolenCrits/disadvCrits/advTurnedMissToHit/disadvTurnedHitToMiss)
     * and nat20/nat1 streaks across ALL d20 roll categories.
     */
    static _applyD20Meta(stats, data) {
        if (data.nat20)
            stats.nat20 = (stats.nat20 || 0) + 1;
        if (data.nat1)
            stats.nat1 = (stats.nat1 || 0) + 1;
        if (data.advantage)
            stats.advantageCount = (stats.advantageCount || 0) + 1;
        if (data.disadvantage)
            stats.disadvantageCount = (stats.disadvantageCount || 0) + 1;
        stats.dice ??= this._freshActorData().dice;
        const dieVal = Number(data.dieResult);
        if (Number.isFinite(dieVal) && dieVal >= 1 && dieVal <= 20) {
            stats.dice.d20Sum = (stats.dice.d20Sum || 0) + dieVal;
            stats.dice.d20Count = (stats.dice.d20Count || 0) + 1;
            if (dieVal >= 18)
                stats.dice.highRolls = (stats.dice.highRolls || 0) + 1;
            if (dieVal <= 3)
                stats.dice.lowRolls = (stats.dice.lowRolls || 0) + 1;
        }
        if (data.clutchSuccess)
            stats.dice.clutchSuccesses = (stats.dice.clutchSuccesses || 0) + 1;
        if (data.nearFail)
            stats.dice.nearFails = (stats.dice.nearFails || 0) + 1;
        if (data.doubleNat20)
            stats.dice.doubleNat20 = (stats.dice.doubleNat20 || 0) + 1;
        if (data.doubleNat1)
            stats.dice.doubleNat1 = (stats.dice.doubleNat1 || 0) + 1;
        if (data.stolenCrit)
            stats.dice.stolenCrits = (stats.dice.stolenCrits || 0) + 1;
        if (data.disadvCrit)
            stats.dice.disadvCrits = (stats.dice.disadvCrits || 0) + 1;
        if (data.advTurnedMissToHit)
            stats.dice.advTurnedMissToHit = (stats.dice.advTurnedMissToHit || 0) + 1;
        if (data.disadvTurnedHitToMiss)
            stats.dice.disadvTurnedHitToMiss = (stats.dice.disadvTurnedHitToMiss || 0) + 1;
        stats.streaks ??= {
            curHit: 0, bestHit: 0, curMiss: 0, bestMiss: 0, curCrit: 0, bestCrit: 0,
            curNat20: 0, bestNat20: 0, curNat1: 0, bestNat1: 0,
            curSaveSuccess: 0, bestSaveSuccess: 0, curSaveFail: 0, bestSaveFail: 0
        };
        if (data.nat20) {
            stats.streaks.curNat20 = (stats.streaks.curNat20 || 0) + 1;
            if (stats.streaks.curNat20 > (stats.streaks.bestNat20 || 0))
                stats.streaks.bestNat20 = stats.streaks.curNat20;
        }
        else if (Number.isFinite(dieVal) && dieVal >= 1 && dieVal <= 20) {
            stats.streaks.curNat20 = 0;
        }
        if (data.nat1) {
            stats.streaks.curNat1 = (stats.streaks.curNat1 || 0) + 1;
            if (stats.streaks.curNat1 > (stats.streaks.bestNat1 || 0))
                stats.streaks.bestNat1 = stats.streaks.curNat1;
        }
        else if (Number.isFinite(dieVal) && dieVal >= 1 && dieVal <= 20) {
            stats.streaks.curNat1 = 0;
        }
    }
    static _applyAttackOutcome(stats, data) {
        stats.attacks ??= this._freshActorData().attacks;
        stats.streaks ??= this._freshActorData().streaks;
        stats.dice ??= this._freshActorData().dice;
        if (data.hit === true) {
            stats.attacks.hits = (stats.attacks.hits || 0) + 1;
            if (data.barelyHit)
                stats.attacks.barelyHit = (stats.attacks.barelyHit || 0) + 1;
            if (data.clutchSuccess)
                stats.dice.clutchSuccesses = (stats.dice.clutchSuccesses || 0) + 1;
            stats.streaks.curHit = (stats.streaks.curHit || 0) + 1;
            if (stats.streaks.curHit > (stats.streaks.bestHit || 0))
                stats.streaks.bestHit = stats.streaks.curHit;
            stats.streaks.curMiss = 0;
        }
        else if (data.hit === false) {
            stats.attacks.misses = (stats.attacks.misses || 0) + 1;
            if (data.nearMiss)
                stats.attacks.nearMisses = (stats.attacks.nearMisses || 0) + 1;
            if (data.nearFail)
                stats.dice.nearFails = (stats.dice.nearFails || 0) + 1;
            stats.streaks.curMiss = (stats.streaks.curMiss || 0) + 1;
            if (stats.streaks.curMiss > (stats.streaks.bestMiss || 0))
                stats.streaks.bestMiss = stats.streaks.curMiss;
            stats.streaks.curHit = 0;
        }
    }
    static _apply(stats, cat, data) {
        if (cat === 'attack') {
            stats.attacks.total++;
            if (data.crit)
                stats.attacks.crits++;
            if (data.fumble)
                stats.attacks.fumbles++;
            if (data.crit && !data.nat20)
                stats.attacks.expandedCrits = (stats.attacks.expandedCrits || 0) + 1;
            if (data.delivery === 'melee')
                stats.attacks.melee = (stats.attacks.melee || 0) + 1;
            else if (data.delivery === 'ranged')
                stats.attacks.ranged = (stats.attacks.ranged || 0) + 1;
            if (data.isSpell)
                stats.attacks.spellAttacks = (stats.attacks.spellAttacks || 0) + 1;
            else if (data.isWeapon)
                stats.attacks.weaponAttacks = (stats.attacks.weaponAttacks || 0) + 1;
            this._applyD20Meta(stats, data);
            if (data.nat20)
                stats.attacks.nat20 = (stats.attacks.nat20 || 0) + 1;
            if (data.nat1)
                stats.attacks.nat1 = (stats.attacks.nat1 || 0) + 1;
            if (data.advantage)
                stats.attacks.adv = (stats.attacks.adv || 0) + 1;
            if (data.disadvantage)
                stats.attacks.dis = (stats.attacks.dis || 0) + 1;
            stats.streaks ??= { curHit: 0, bestHit: 0, curMiss: 0, bestMiss: 0, curCrit: 0, bestCrit: 0, curNat20: 0, bestNat20: 0, curNat1: 0, bestNat1: 0, curSaveSuccess: 0, bestSaveSuccess: 0, curSaveFail: 0, bestSaveFail: 0 };
            if (data.crit) {
                stats.streaks.curCrit = (stats.streaks.curCrit || 0) + 1;
                if (stats.streaks.curCrit > (stats.streaks.bestCrit || 0))
                    stats.streaks.bestCrit = stats.streaks.curCrit;
            }
            else {
                stats.streaks.curCrit = 0;
            }
            if (typeof data.hit === 'boolean') {
                this._applyAttackOutcome(stats, data);
            }
            this._log({ ...data, cat: 'attack', entry: stats });
        }
        else if (cat === 'attackOutcome') {
            if (data.dodged) {
                stats.damage.dodged = (stats.damage.dodged || 0) + 1;
                if (data.barelyDodged)
                    stats.damage.barelyDodged = (stats.damage.barelyDodged || 0) + 1;
            }
            else if (typeof data.hit === 'boolean') {
                this._applyAttackOutcome(stats, data);
                stats.dice ??= this._freshActorData().dice;
                if (data.advTurnedMissToHit)
                    stats.dice.advTurnedMissToHit = (stats.dice.advTurnedMissToHit || 0) + 1;
                if (data.disadvTurnedHitToMiss)
                    stats.dice.disadvTurnedHitToMiss = (stats.dice.disadvTurnedHitToMiss || 0) + 1;
            }
        }
        else if (cat === 'spellCast') {
            stats.spells.total++;
            if (!stats.spells.byName[data.name])
                stats.spells.byName[data.name] = { count: 0, damage: 0 };
            stats.spells.byName[data.name].count++;
            const lvlNum = Number(data.spellLevel || 0);
            const lvl = String(lvlNum);
            if (!stats.spells.byLevel[lvl])
                stats.spells.byLevel[lvl] = 0;
            stats.spells.byLevel[lvl]++;
            if (lvlNum === 0)
                stats.spells.cantrips = (stats.spells.cantrips || 0) + 1;
            else
                stats.spells.leveled = (stats.spells.leveled || 0) + 1;
            if (lvlNum > (stats.spells.highestLevel || 0))
                stats.spells.highestLevel = lvlNum;
            if (data.upcast)
                stats.spells.upcasts = (stats.spells.upcasts || 0) + 1;
            if (data.school) {
                stats.spells.bySchool ??= {};
                stats.spells.bySchool[data.school] = (stats.spells.bySchool[data.school] || 0) + 1;
            }
        }
        else if (cat === 'damage') {
            if (data.summonerId)
                stats.summonerId = data.summonerId;
            if (data.taken) {
                stats.damage.taken = (stats.damage.taken || 0) + (data.amount || 0);
                if ((data.amount || 0) > 0) {
                    stats.damage.hitsTaken = (stats.damage.hitsTaken || 0) + 1;
                    if (data.amount > (stats.damage.maxTaken || 0))
                        stats.damage.maxTaken = data.amount;
                }
                if ((data.mitigated || 0) > 0) {
                    stats.damage.mitigated = Math.round(((stats.damage.mitigated || 0) + data.mitigated) * 10) / 10;
                }
                if (data.damageTypes) {
                    stats.damage.takenByType ??= {};
                    for (const [type, amt] of Object.entries(data.damageTypes)) {
                        stats.damage.takenByType[type] = Math.round(((stats.damage.takenByType[type] || 0) + Number(amt)) * 10) / 10;
                    }
                }
                if (data.down)
                    stats.damage.downs = (stats.damage.downs || 0) + 1;
                if (data.survivedOnBrink || (Number.isFinite(data.hpAfter) && data.hpAfter > 0) || data.nemesisName) {
                    stats.drama ??= this._freshActorData().drama;
                    if (data.survivedOnBrink)
                        stats.drama.survivedOnBrink = (stats.drama.survivedOnBrink || 0) + 1;
                    if (Number.isFinite(data.hpAfter) && data.hpAfter > 0) {
                        const curMin = stats.drama.minHpSurvived;
                        if (curMin === null || curMin === undefined || data.hpAfter < curMin) {
                            stats.drama.minHpSurvived = data.hpAfter;
                        }
                    }
                    if (data.nemesisName) {
                        stats.drama.nemesisBySource ??= {};
                        const nem = stats.drama.nemesisBySource[data.nemesisName]
                            ?? (stats.drama.nemesisBySource[data.nemesisName] = { damage: 0, hits: 0, downs: 0, killedByMe: 0 });
                        nem.damage = (nem.damage || 0) + (data.amount || 0);
                        if ((data.amount || 0) > 0)
                            nem.hits = (nem.hits || 0) + 1;
                        if (data.down)
                            nem.downs = (nem.downs || 0) + 1;
                    }
                }
            }
            else {
                stats.damage.dealt = (stats.damage.dealt || 0) + (data.amount || 0);
                if ((data.amount || 0) > (stats.damage.maxHit || 0)) {
                    stats.damage.maxHit = data.amount;
                    if (data.source)
                        stats.damage.maxHitSource = data.source;
                }
                if (data.overkill > 0)
                    stats.damage.overkill = (stats.damage.overkill || 0) + data.overkill;
                if (data.friendlyFire > 0)
                    stats.damage.friendlyFire = (stats.damage.friendlyFire || 0) + data.friendlyFire;
                if (data.selfDamage > 0)
                    stats.damage.selfDamage = (stats.damage.selfDamage || 0) + data.selfDamage;
                if (data.summonAmount > 0) {
                    stats.damage.summonDealt = (stats.damage.summonDealt || 0) + data.summonAmount;
                }
                if (data.kills)
                    stats.kills = (stats.kills || 0) + data.kills;
                if (data.vendetta || (data.kills > 0 && data.killedEnemyName)) {
                    stats.drama ??= this._freshActorData().drama;
                    if (data.vendetta)
                        stats.drama.vendettas = (stats.drama.vendettas || 0) + 1;
                    if (data.kills > 0 && data.killedEnemyName) {
                        stats.drama.nemesisBySource ??= {};
                        if (stats.drama.nemesisBySource[data.killedEnemyName] || data.vendetta) {
                            const nem = stats.drama.nemesisBySource[data.killedEnemyName]
                                ?? (stats.drama.nemesisBySource[data.killedEnemyName] = { damage: 0, hits: 0, downs: 0, killedByMe: 0 });
                            nem.killedByMe = (nem.killedByMe || 0) + data.kills;
                        }
                    }
                }
                if (data.bossKill) {
                    stats.combat ??= this._freshActorData().combat;
                    stats.combat.bossKills = (stats.combat.bossKills || 0) + data.bossKill;
                }
                if (data.firstBlood) {
                    stats.combat ??= this._freshActorData().combat;
                    stats.combat.firstBloods = (stats.combat.firstBloods || 0) + 1;
                }
                if (data.multiKill) {
                    stats.combat ??= this._freshActorData().combat;
                    stats.combat.multiKills = (stats.combat.multiKills || 0) + 1;
                }
                if (data.source && data.isSpell) {
                    stats.spells.byName[data.source] ??= { count: 0, damage: 0 };
                    stats.spells.byName[data.source].damage = (stats.spells.byName[data.source].damage || 0) + data.amount;
                    const lvl = String(data.spellLevel || 0);
                    stats.spells.byLevel[lvl] ??= 0;
                }
                if (data.damageTypes) {
                    for (const [type, amt] of Object.entries(data.damageTypes)) {
                        stats.damage.byType[type] = Math.round(((stats.damage.byType[type] || 0) + Number(amt)) * 10) / 10;
                    }
                }
            }
        }
        else if (cat === 'healing') {
            if (data.summonerId)
                stats.summonerId = data.summonerId;
            // total tracks actual HP restored (received). given tracks healer
            // attribution separately so self-heals do not double-count total.
            if (data.received) {
                stats.healing.received = (stats.healing.received || 0) + (data.amount || 0);
                stats.healing.total = (stats.healing.total || 0) + (data.amount || 0);
                if (data.revived)
                    stats.healing.revived = (stats.healing.revived || 0) + 1;
                if (data.tempHp > 0)
                    stats.healing.tempHpReceived = (stats.healing.tempHpReceived || 0) + data.tempHp;
                if (data.survivedTwoDeathFails) {
                    stats.drama ??= this._freshActorData().drama;
                    stats.drama.survivedTwoDeathFails = (stats.drama.survivedTwoDeathFails || 0) + 1;
                }
            }
            if (data.given) {
                stats.healing.given = (stats.healing.given || 0) + (data.amount || 0);
                if (data.selfHeal && (data.amount || 0) > 0)
                    stats.healing.self = (stats.healing.self || 0) + data.amount;
                if (data.allyHeal && (data.amount || 0) > 0)
                    stats.healing.ally = (stats.healing.ally || 0) + data.amount;
                if (data.revive)
                    stats.healing.revives = (stats.healing.revives || 0) + 1;
                if (data.overheal > 0)
                    stats.healing.overheal = (stats.healing.overheal || 0) + data.overheal;
                if (data.tempHp > 0)
                    stats.healing.tempHpGiven = (stats.healing.tempHpGiven || 0) + data.tempHp;
                if ((data.amount || 0) > (stats.healing.maxHeal || 0))
                    stats.healing.maxHeal = data.amount;
                if (data.partnerUuid && (data.allyHeal || data.revive)) {
                    const pair = this._ensurePartnerPair(stats, data._actorId, data.partnerUuid);
                    if (pair) {
                        if (data.allyHeal && (data.amount || 0) > 0)
                            pair.heals = (pair.heals || 0) + 1;
                        if (data.revive)
                            pair.revives = (pair.revives || 0) + 1;
                    }
                }
            }
            if (data.summonAmount > 0) {
                stats.healing.summonGiven = (stats.healing.summonGiven || 0) + data.summonAmount;
            }
        }
        else if (cat === 'undoDamage') {
            if (data.taken) {
                stats.damage.taken = Math.max(0, (stats.damage.taken || 0) - (data.amount || 0));
                if ((data.amount || 0) > 0)
                    stats.damage.hitsTaken = Math.max(0, (stats.damage.hitsTaken || 0) - 1);
                if ((data.mitigated || 0) > 0)
                    stats.damage.mitigated = Math.max(0, Math.round(((stats.damage.mitigated || 0) - data.mitigated) * 10) / 10);
                if (data.damageTypes && stats.damage?.takenByType) {
                    for (const [type, amt] of Object.entries(data.damageTypes)) {
                        const next = Math.round(Math.max(0, (stats.damage.takenByType[type] || 0) - Number(amt)) * 10) / 10;
                        if (next > 0)
                            stats.damage.takenByType[type] = next;
                        else
                            delete stats.damage.takenByType[type];
                    }
                }
                if (data.down)
                    stats.damage.downs = Math.max(0, (stats.damage.downs || 0) - 1);
            }
            else {
                stats.damage.dealt = Math.max(0, (stats.damage.dealt || 0) - (data.amount || 0));
                if (data.overkill > 0)
                    stats.damage.overkill = Math.max(0, (stats.damage.overkill || 0) - data.overkill);
                if (data.friendlyFire > 0)
                    stats.damage.friendlyFire = Math.max(0, (stats.damage.friendlyFire || 0) - data.friendlyFire);
                if (data.selfDamage > 0)
                    stats.damage.selfDamage = Math.max(0, (stats.damage.selfDamage || 0) - data.selfDamage);
                if (data.summonAmount > 0) {
                    stats.damage.summonDealt = Math.max(0, (stats.damage.summonDealt || 0) - data.summonAmount);
                }
                if (data.kills)
                    stats.kills = Math.max(0, (stats.kills || 0) - data.kills);
                if (data.bossKill && stats.combat)
                    stats.combat.bossKills = Math.max(0, (stats.combat.bossKills || 0) - data.bossKill);
                if (data.source && data.isSpell && stats.spells?.byName?.[data.source]) {
                    stats.spells.byName[data.source].damage = Math.max(0, (stats.spells.byName[data.source].damage || 0) - data.amount);
                }
                if (data.damageTypes && stats.damage?.byType) {
                    for (const [type, amt] of Object.entries(data.damageTypes)) {
                        const next = Math.round(Math.max(0, (stats.damage.byType[type] || 0) - Number(amt)) * 10) / 10;
                        if (next > 0)
                            stats.damage.byType[type] = next;
                        else
                            delete stats.damage.byType[type];
                    }
                }
            }
        }
        else if (cat === 'undoHealing') {
            if (data.received) {
                stats.healing.received = Math.max(0, (stats.healing.received || 0) - (data.amount || 0));
                stats.healing.total = Math.max(0, (stats.healing.total || 0) - (data.amount || 0));
                if (data.revived)
                    stats.healing.revived = Math.max(0, (stats.healing.revived || 0) - 1);
                if (data.tempHp > 0)
                    stats.healing.tempHpReceived = Math.max(0, (stats.healing.tempHpReceived || 0) - data.tempHp);
            }
            if (data.given) {
                stats.healing.given = Math.max(0, (stats.healing.given || 0) - (data.amount || 0));
                if (data.selfHeal)
                    stats.healing.self = Math.max(0, (stats.healing.self || 0) - (data.amount || 0));
                if (data.allyHeal)
                    stats.healing.ally = Math.max(0, (stats.healing.ally || 0) - (data.amount || 0));
                if (data.revive)
                    stats.healing.revives = Math.max(0, (stats.healing.revives || 0) - 1);
                if (data.tempHp > 0)
                    stats.healing.tempHpGiven = Math.max(0, (stats.healing.tempHpGiven || 0) - data.tempHp);
            }
            if (data.summonAmount > 0) {
                stats.healing.summonGiven = Math.max(0, (stats.healing.summonGiven || 0) - data.summonAmount);
            }
        }
        else if (cat === 'concentration') {
            stats.concentration.total++;
            if (data.success) {
                stats.concentration.successes++;
            }
            else {
                stats.concentration.failures++;
                stats.concentration.broken = (stats.concentration.broken || 0) + 1;
            }
            this._applyD20Meta(stats, data);
            this._log({ ...data, cat: 'concentration', entry: stats });
        }
        else if (cat === 'concentrationEvent') {
            if (data.started)
                stats.concentration.started = (stats.concentration.started || 0) + 1;
            if (data.broken)
                stats.concentration.broken = (stats.concentration.broken || 0) + 1;
        }
        else if (cat === 'save') {
            stats.saveSummary.total++;
            stats.streaks ??= this._freshActorData().streaks;
            if (data.success === true) {
                stats.saveSummary.successes++;
                stats.streaks.curSaveSuccess = (stats.streaks.curSaveSuccess || 0) + 1;
                if (stats.streaks.curSaveSuccess > (stats.streaks.bestSaveSuccess || 0)) {
                    stats.streaks.bestSaveSuccess = stats.streaks.curSaveSuccess;
                }
                stats.streaks.curSaveFail = 0;
            }
            else if (data.success === false) {
                stats.saveSummary.failures++;
                stats.streaks.curSaveFail = (stats.streaks.curSaveFail || 0) + 1;
                if (stats.streaks.curSaveFail > (stats.streaks.bestSaveFail || 0)) {
                    stats.streaks.bestSaveFail = stats.streaks.curSaveFail;
                }
                stats.streaks.curSaveSuccess = 0;
            }
            const abl = data.ability || 'unknown';
            if (!stats.checks)
                stats.checks = {};
            if (!stats.checks.save)
                stats.checks.save = {};
            if (!stats.checks.save[abl])
                stats.checks.save[abl] = { total: 0, successes: 0, best: 0 };
            stats.checks.save[abl].total++;
            if (data.success === true)
                stats.checks.save[abl].successes++;
            if ((data.total || 0) > stats.checks.save[abl].best)
                stats.checks.save[abl].best = data.total || 0;
            this._applyD20Meta(stats, data);
            if (data.dc) {
                stats.dcSum = (stats.dcSum || 0) + data.dc;
                stats.dcCount = (stats.dcCount || 0) + 1;
            }
            this._log({ ...data, cat: 'save', entry: stats });
        }
        else if (cat === 'abilityCheck') {
            if (!stats.checks)
                stats.checks = {};
            if (!stats.checks.abilityCheck)
                stats.checks.abilityCheck = { total: 0, best: 0 };
            stats.checks.abilityCheck.total++;
            if ((data.total || 0) > stats.checks.abilityCheck.best)
                stats.checks.abilityCheck.best = data.total || 0;
            this._applyD20Meta(stats, data);
            this._log({ ...data, cat: 'abilityCheck', entry: stats });
        }
        else if (cat === 'skill') {
            const sk = data.skill || 'unknown';
            if (!stats.checks)
                stats.checks = {};
            if (!stats.checks.skill)
                stats.checks.skill = {};
            if (!stats.checks.skill[sk])
                stats.checks.skill[sk] = { total: 0, best: 0 };
            stats.checks.skill[sk].total++;
            if ((data.total || 0) > stats.checks.skill[sk].best)
                stats.checks.skill[sk].best = data.total || 0;
            this._applyD20Meta(stats, data);
            this._log({ ...data, cat: 'skill', entry: stats });
        }
        else if (cat === 'tool') {
            const tl = data.tool || 'unknown';
            if (!stats.checks)
                stats.checks = {};
            if (!stats.checks.tool)
                stats.checks.tool = {};
            if (!stats.checks.tool[tl])
                stats.checks.tool[tl] = { total: 0, best: 0 };
            stats.checks.tool[tl].total++;
            if ((data.total || 0) > stats.checks.tool[tl].best)
                stats.checks.tool[tl].best = data.total || 0;
            this._applyD20Meta(stats, data);
            this._log({ ...data, cat: 'tool', entry: stats });
        }
        else if (cat === 'deathSave') {
            stats.deathSaves.total++;
            if (data.success)
                stats.deathSaves.successes++;
            else
                stats.deathSaves.failures++;
            if (data.nat20) {
                stats.deathSaves.critSuccess = (stats.deathSaves.critSuccess || 0) + 1;
                stats.drama ??= this._freshActorData().drama;
                stats.drama.deathCritComeback = (stats.drama.deathCritComeback || 0) + 1;
            }
            if (data.survivedTwoDeathFails) {
                stats.drama ??= this._freshActorData().drama;
                stats.drama.survivedTwoDeathFails = (stats.drama.survivedTwoDeathFails || 0) + 1;
            }
            if (data.nat1) {
                stats.deathSaves.critFail = (stats.deathSaves.critFail || 0) + 1;
            }
            this._applyD20Meta(stats, data);
            this._log({ ...data, cat: 'deathSave', entry: stats });
        }
        else if (cat === 'initiative') {
            stats.combat ??= this._freshActorData().combat;
            stats.combat.initiative ??= { total: 0, sum: 0, best: 0, worst: null, firstCount: 0, lastCount: 0 };
            const init = stats.combat.initiative;
            if (Number.isFinite(data.total)) {
                init.total = (init.total || 0) + 1;
                init.sum = Math.round(((init.sum || 0) + data.total) * 10) / 10;
                if (init.total === 1 || data.total > (init.best || 0))
                    init.best = data.total;
                if (init.worst === null || init.worst === undefined || data.total < init.worst)
                    init.worst = data.total;
            }
            if (data.first)
                init.firstCount = (init.firstCount || 0) + 1;
            if (data.last)
                init.lastCount = (init.lastCount || 0) + 1;
        }
        else if (cat === 'combatJoin') {
            stats.combat ??= this._freshActorData().combat;
            stats.combat.combats = (stats.combat.combats || 0) + 1;
        }
        else if (cat === 'combatTurn') {
            stats.combat ??= this._freshActorData().combat;
            stats.combat.turns = (stats.combat.turns || 0) + 1;
            if ((data.turnTimeMs || 0) > 0) {
                stats.combat.turnTimeMs = (stats.combat.turnTimeMs || 0) + Math.min(MAX_TURN_TIME_MS, data.turnTimeMs);
            }
        }
        else if (cat === 'combatMove') {
            if ((data.distance || 0) > 0) {
                stats.combat ??= this._freshActorData().combat;
                stats.combat.distanceMoved = Math.round(((stats.combat.distanceMoved || 0) + data.distance) * 10) / 10;
            }
        }
        else if (cat === 'finisher') {
            stats.combat ??= this._freshActorData().combat;
            stats.combat.finishers = (stats.combat.finishers || 0) + 1;
        }
        else if (cat === 'assist') {
            stats.combat ??= this._freshActorData().combat;
            stats.combat.assists = (stats.combat.assists || 0) + 1;
        }
        else if (cat === 'action') {
            stats.actions ??= this._freshActorData().actions;
            if (data.reaction)
                stats.actions.reactions = (stats.actions.reactions || 0) + 1;
            if (data.bonusAction)
                stats.actions.bonusActions = (stats.actions.bonusActions || 0) + 1;
            if (data.consumable)
                stats.actions.consumables = (stats.actions.consumables || 0) + 1;
            if (data.potion)
                stats.actions.potions = (stats.actions.potions || 0) + 1;
            if (data.scroll)
                stats.actions.scrolls = (stats.actions.scrolls || 0) + 1;
            if (data.feature)
                stats.actions.features = (stats.actions.features || 0) + 1;
            if (data.shortRest)
                stats.actions.shortRests = (stats.actions.shortRests || 0) + 1;
            if (data.longRest)
                stats.actions.longRests = (stats.actions.longRests || 0) + 1;
            if (data.hitDie)
                stats.actions.hitDiceRolled = (stats.actions.hitDiceRolled || 0) + (data.count || 1);
        }
        else if (cat === 'condition') {
            stats.conditions ??= this._freshActorData().conditions;
            if (data.buffGiven) {
                stats.conditions.buffsGiven = (stats.conditions.buffsGiven || 0) + 1;
                if (data.partnerUuid) {
                    const pair = this._ensurePartnerPair(stats, data._actorId, data.partnerUuid);
                    if (pair)
                        pair.buffs = (pair.buffs || 0) + 1;
                }
            }
            else if (data.status) {
                if (data.inflicted) {
                    stats.conditions.inflictedTotal = (stats.conditions.inflictedTotal || 0) + 1;
                    stats.conditions.inflicted ??= {};
                    stats.conditions.inflicted[data.status] = (stats.conditions.inflicted[data.status] || 0) + 1;
                }
                else {
                    stats.conditions.receivedTotal = (stats.conditions.receivedTotal || 0) + 1;
                    stats.conditions.received ??= {};
                    stats.conditions.received[data.status] = (stats.conditions.received[data.status] || 0) + 1;
                }
            }
        }
        else if (cat === 'synergy') {
            stats.synergy ??= this._freshActorData().synergy;
            const pair = data.partnerUuid ? this._ensurePartnerPair(stats, data._actorId, data.partnerUuid) : null;
            if ((data.clutchAdvGiven || 0) > 0) {
                stats.synergy.clutchAdvGiven = (stats.synergy.clutchAdvGiven || 0) + data.clutchAdvGiven;
                if (pair)
                    pair.clutchAdv = (pair.clutchAdv || 0) + data.clutchAdvGiven;
            }
            if ((data.clutchAdvDamage || 0) > 0) {
                stats.synergy.clutchAdvDamage = Math.round(((stats.synergy.clutchAdvDamage || 0) + data.clutchAdvDamage) * 10) / 10;
                if (pair)
                    pair.clutchAdvDamage = Math.round(((pair.clutchAdvDamage || 0) + data.clutchAdvDamage) * 10) / 10;
            }
            if ((data.clutchAdvCrits || 0) > 0) {
                stats.synergy.clutchAdvCrits = (stats.synergy.clutchAdvCrits || 0) + data.clutchAdvCrits;
            }
            if ((data.bonusHitsGiven || 0) > 0) {
                stats.synergy.bonusHitsGiven = (stats.synergy.bonusHitsGiven || 0) + data.bonusHitsGiven;
                if (pair)
                    pair.bonusSaves = (pair.bonusSaves || 0) + data.bonusHitsGiven;
            }
            if ((data.bonusSavesGiven || 0) > 0) {
                stats.synergy.bonusSavesGiven = (stats.synergy.bonusSavesGiven || 0) + data.bonusSavesGiven;
                if (pair)
                    pair.bonusSaves = (pair.bonusSaves || 0) + data.bonusSavesGiven;
            }
            if ((data.disadvBlocksGiven || 0) > 0) {
                stats.synergy.disadvBlocksGiven = (stats.synergy.disadvBlocksGiven || 0) + data.disadvBlocksGiven;
                if (pair)
                    pair.disadvBlocks = (pair.disadvBlocks || 0) + data.disadvBlocksGiven;
            }
            if ((data.tempHpAbsorbed || 0) > 0) {
                stats.synergy.tempHpAbsorbed = Math.round(((stats.synergy.tempHpAbsorbed || 0) + data.tempHpAbsorbed) * 10) / 10;
            }
            if ((data.tempHpSaves || 0) > 0) {
                stats.synergy.tempHpSaves = (stats.synergy.tempHpSaves || 0) + data.tempHpSaves;
                if (pair)
                    pair.tempHpSaves = (pair.tempHpSaves || 0) + data.tempHpSaves;
            }
            if ((data.pairComboKills || 0) > 0 && pair) {
                pair.comboKills = (pair.comboKills || 0) + data.pairComboKills;
            }
        }
    }
    static _log(entry) {
        this._rollLog.push({
            time: Date.now(),
            actorId: entry._actorId,
            cat: entry.cat,
            name: entry.weaponName || entry.ability || entry.skill || entry.tool || entry.name || '',
            result: entry.dieResult ?? entry.result ?? 0,
            total: Number.isFinite(entry.total) ? entry.total : null,
            nat20: !!entry.nat20,
            nat1: !!entry.nat1,
            crit: !!entry.crit,
            fumble: !!entry.fumble,
            success: entry.success,
            isSpell: !!entry.isSpell
        });
        if (this._rollLog.length > MAX_LOG) {
            this._rollLog.splice(0, this._rollLog.length - MAX_LOG);
        }
        this._saveLog();
    }
    static _isLootOrUtilityActor(actor) {
        if (!actor)
            return false;
        const flags = actor.flags || {};
        if (flags['item-piles']?.data?.enabled === true)
            return true;
        if (flags.lootsheetnpc5e)
            return true;
        if (flags['monks-enhanced-journal']?.type === 'loot')
            return true;
        const sheetClass = String(flags.core?.sheetClass ?? '').toLowerCase();
        if (/loot|merchant|itempile/.test(sheetClass))
            return true;
        return false;
    }
    static _isPolymorphedActor(actor) {
        if (!actor)
            return false;
        return Boolean(actor.isPolymorphed
            || actor.flags?.dnd5e?.isPolymorphed
            || actor.token?.flags?.dnd5e?.isPolymorphed
            || actor.token?.actorData?.flags?.dnd5e?.isPolymorphed);
    }
    static _getPolymorphOrigin(actor) {
        if (!actor)
            return null;
        const visited = new Set();
        let cur = actor;
        let origin = null;
        for (let depth = 0; depth < 5; depth++) {
            if (!cur || !this._isPolymorphedActor(cur))
                break;
            if (cur.uuid)
                visited.add(cur.uuid);
            const origRef = cur.flags?.dnd5e?.originalActor
                ?? cur.token?.flags?.dnd5e?.originalActor
                ?? cur.token?.actorData?.flags?.dnd5e?.originalActor
                ?? null;
            if (!origRef)
                break;
            const next = this._resolveStatActor(origRef);
            if (!next || !next.uuid || visited.has(next.uuid))
                break;
            origin = next;
            cur = next;
        }
        return origin;
    }
    /**
     * Collapse temporary transformed actors (Wild Shape, Polymorph, Shapechange)
     * onto their original Actor so all rolls/damage/kills belong to the real hero.
     */
    static resolveCanonicalActor(actorRef) {
        const actor = (actorRef && typeof actorRef === 'object')
            ? (actorRef.actor || actorRef.document?.actor || actorRef)
            : this._resolveStatActor(actorRef);
        if (!actor?.uuid)
            return null;
        const orig = this._getPolymorphOrigin(actor);
        return orig || actor;
    }
    /**
     * Unlinked tokens are also tracked for GM combat logs, while group/encounter/faction
     * and loot/merchant utility actors are never written with stat flags.
     */
    static _shouldTrack(actor) {
        if (!actor?.id)
            return false;
        if (NON_TRACKABLE_ACTOR_TYPES.has(actor.type))
            return false;
        if (this._isLootOrUtilityActor(actor))
            return false;
        if (actor.hasPlayerOwner)
            return true;
        if (game.user?.isGM)
            return true;
        return false;
    }
    /**
     * The GM is the sole aggregator and writer of flags and roll logs; non-GM
     * clients only forward events. When multiple GMs are online, only the
     * designated activeGM aggregates locally — secondary GMs forward too so two
     * writers never double-count events or clobber each other's flags.
     */
    static _isAggregator() {
        if (!game.user?.isGM)
            return false;
        const activeGM = game.users?.activeGM;
        return !activeGM || activeGM.id === game.user.id;
    }
    static _track(actorRef, category, data) {
        if (!game.settings.get(MODULE_ID, 'statsEnabled'))
            return;
        const actor = this.resolveCanonicalActor(actorRef);
        if (!actor?.uuid)
            return;
        if (this._isAggregator()) {
            if (this._shouldTrack(actor))
                this._trackLocal(actor, category, data);
            return;
        }
        if (NON_TRACKABLE_ACTOR_TYPES.has(actor.type) || this._isLootOrUtilityActor(actor))
            return;
        this._emitTrack(actor.uuid, category, data);
    }
    static _hasActiveGM() {
        return [...(game.users ?? [])].some(u => u.isGM && u.active);
    }
    static _emitTrack(actorId, category, data) {
        // Sockets deliver only to currently connected clients: while no GM is
        // online, buffer events locally and flush them once a GM connects.
        if (!this._hasActiveGM()) {
            this._emitQueue.push({ actorId, cat: category, data });
            if (this._emitQueue.length > this._EMIT_QUEUE_MAX) {
                this._emitQueue.splice(0, this._emitQueue.length - this._EMIT_QUEUE_MAX);
            }
            return;
        }
        try {
            const payload = { ...data };
            delete payload._actorId;
            emitRaw(SOCKET_NS_TRACK, { actorId, cat: category, data: payload });
        }
        catch (e) {
            console.error(`${MODULE_ID} | Socket emit failed:`, e);
        }
    }
    static _flushEmitQueue() {
        if (!this._emitQueue.length || !this._hasActiveGM())
            return;
        const events = this._emitQueue.splice(0, this._emitQueue.length);
        for (const { actorId, cat, data } of events) {
            try {
                emitRaw(SOCKET_NS_TRACK, { actorId, cat, data });
            }
            catch (e) {
                console.error(`${MODULE_ID} | Socket emit failed:`, e);
            }
        }
    }
    static _trackLocal(actor, category, data) {
        const entry = this._ensureActorData(actor);
        if (!entry)
            return;
        const now = Date.now();
        this._store ??= { currentDate: this._today(), sessionStart: now, lastActivityAt: null };
        if (this._store.lastActivityAt == null && !this._hasSessionData()) {
            this._store.sessionStart = now;
        }
        const data2 = { ...data, _actorId: actor.uuid };
        this._apply(entry.session, category, data2);
        if (game?.combat?.started) {
            const cb = this._ensureCombatBucket(game.combat, false);
            if (cb) {
                cb.byActor[actor.uuid] ??= this._freshActorData();
                this._apply(cb.byActor[actor.uuid], category, data2);
            }
        }
        this._updateHottestRound(actor, category, data);
        this._store.lastActivityAt = now;
        if ((category === 'attack' || category === 'damage' || category === 'undoDamage') && (data.weaponItemUuid || data.weaponBaseItem)) {
            let weaponItem = null;
            if (data.weaponItemUuid) {
                try {
                    weaponItem = fromUuidSync(data.weaponItemUuid);
                }
                catch {
                    weaponItem = null;
                }
            }
            const weaponPayload = {
                cat: category,
                crit: data.crit,
                fumble: data.fumble,
                count: data.count ?? 1,
                amount: data.amount ?? 0
            };
            if (weaponItem)
                this._updateWeaponFlag(weaponItem, weaponPayload);
            if (data.weaponBaseItem)
                this._updateActorWeaponType(actor, data.weaponBaseItem, weaponPayload);
        }
        // Data mutated — invalidate StatsApp's aggregation cache without forcing a full scene scan
        this._indexCharId(actor.uuid);
        this._bumpDataRev(true);
        // Mutated by reference — bump the pending entry revision so an in-flight
        // network flush does not delete it before the new state is persisted.
        this._repository.touchActorData(actor.uuid);
        this._scheduleFlagFlush();
        this._scheduleSave();
    }
    /**
     * Apply a tracking event received over the socket from a non-GM client.
     * The GM is the sole authoritative aggregator writing flags and roll logs,
     * ensuring NPC damage and player rolls are recorded. When multiple GMs are
     * online, only the designated activeGM applies events to prevent duplicates.
     */
    static _onSocketTrack({ actorId, cat, data } = {}) {
        if (!game.user?.isGM || typeof actorId !== 'string' || !this._TRACK_CATS.has(cat))
            return;
        const activeGM = game.users?.activeGM;
        if (activeGM && activeGM.id !== game.user.id)
            return;
        const actor = this._resolveStatActor(actorId);
        if (!actor)
            return;
        const senderId = getCurrentSocketSenderId();
        if (!senderId)
            return;
        const sender = game.users?.get?.(senderId);
        if (!sender)
            return;
        if (!sender.isGM && !actor.testUserPermission?.(sender, 'OWNER')) {
            // Non-owners may only report damage/healing/outcome attributed to a target
            // while the sender actively owns at least one combatant or token on the scene.
            if (!this._CROSS_ACTOR_CATS.has(cat))
                return;
            const hasOwnedActor = Boolean(sender.character ||
                game.combat?.combatants?.some?.((c) => c?.actor?.testUserPermission?.(sender, 'OWNER')) ||
                globalThis.canvas?.tokens?.placeables?.some?.((t) => t?.document?.testUserPermission?.(sender, 'OWNER')));
            if (!hasOwnedActor)
                return;
        }
        try {
            this._track(actor, cat, this._sanitizeTrackData(data));
        }
        catch (e) {
            console.error(`${MODULE_ID} | Socket track handler failed:`, e);
        }
    }
    /**
     * Socket payloads arrive from arbitrary clients and are validated nowhere
     * else: without numeric coercion, a string `amount` turns numeric accumulators
     * into string concatenation and permanently corrupts stored stats.
     */
    static _sanitizeTrackData(data) {
        if (!data || typeof data !== 'object')
            return {};
        const d = { ...data };
        const num = (v, min, max) => {
            const n = Number(v);
            return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : 0;
        };
        for (const k of [
            'amount', 'summonAmount', 'count', 'kills', 'dc', 'dieResult',
            'overkill', 'friendlyFire', 'selfDamage', 'mitigated', 'overheal',
            'tempHp', 'bossKill', 'turnTimeMs', 'distance',
            'clutchAdvGiven', 'clutchAdvDamage', 'clutchAdvCrits',
            'bonusHitsGiven', 'bonusSavesGiven', 'disadvBlocksGiven',
            'tempHpAbsorbed', 'tempHpSaves', 'pairComboKills', 'hpAfter'
        ]) {
            if (d[k] !== undefined)
                d[k] = num(d[k], 0, 1e9);
        }
        if (d.spellLevel !== undefined)
            d.spellLevel = num(d.spellLevel, 0, 12);
        // total can legitimately be negative due to roll modifiers.
        if (d.total !== undefined)
            d.total = num(d.total, -1e9, 1e9);
        for (const k of [
            'crit', 'fumble', 'nat20', 'nat1', 'advantage', 'disadvantage',
            'doubleNat20', 'doubleNat1', 'stolenCrit', 'disadvCrit',
            'advTurnedMissToHit', 'disadvTurnedHitToMiss',
            'taken', 'down', 'received', 'given', 'isSpell', 'isWeapon',
            'barelyHit', 'nearMiss', 'clutchSuccess', 'nearFail', 'dodged', 'barelyDodged',
            'upcast', 'firstBlood', 'multiKill', 'selfHeal', 'allyHeal', 'revive', 'revived',
            'started', 'broken', 'first', 'last', 'reaction', 'bonusAction', 'consumable',
            'potion', 'scroll', 'feature', 'shortRest', 'longRest', 'hitDie', 'inflicted', 'buffGiven',
            'survivedOnBrink', 'survivedTwoDeathFails', 'vendetta'
        ]) {
            if (d[k] !== undefined)
                d[k] = d[k] === true;
        }
        // success and hit are tri-state (true / false / undefined when target/DC is unknown).
        if (d.success !== undefined && typeof d.success !== 'boolean')
            d.success = undefined;
        if (d.hit !== undefined && typeof d.hit !== 'boolean')
            d.hit = undefined;
        for (const k of ['name', 'source', 'sourceType', 'weaponName', 'ability', 'skill', 'tool', 'weaponBaseItem', 'delivery', 'school', 'status', 'nemesisName', 'killedEnemyName']) {
            if (d[k] !== undefined && typeof d[k] !== 'string')
                d[k] = String(d[k] ?? '');
            if (typeof d[k] === 'string' && d[k].length > 100)
                d[k] = d[k].slice(0, 100);
        }
        for (const k of ['summonerId', 'weaponItemUuid', 'partnerUuid']) {
            if (d[k] !== undefined && typeof d[k] !== 'string')
                d[k] = String(d[k] ?? '');
            if (typeof d[k] === 'string' && d[k].length > 200)
                d[k] = d[k].slice(0, 200);
        }
        if (d.damageTypes && typeof d.damageTypes === 'object') {
            const dt = {};
            for (const [type, v] of Object.entries(d.damageTypes)) {
                const n = num(v, 0, 1e9);
                if (n > 0 && typeof type === 'string' && type.length <= 32)
                    dt[type] = n;
            }
            d.damageTypes = dt;
        }
        return d;
    }
    static _updateWeaponFlag(item, data) {
        if (!item)
            return;
        const key = item.uuid;
        let entry = this._repository.getPendingItem(key);
        if (!entry) {
            const saved = foundry.utils.deepClone(item.getFlag('showstopper', 'statTracker.usage'));
            entry = { item, usage: saved || { total: 0, crits: 0, fumbles: 0, damage: 0 } };
            this._repository.queueItemUsage(item, entry.usage);
        }
        if (data.cat === 'attack') {
            entry.usage.total = (entry.usage.total || 0) + (data.count ?? 1);
            if (data.crit)
                entry.usage.crits = (entry.usage.crits || 0) + 1;
            if (data.fumble)
                entry.usage.fumbles = (entry.usage.fumbles || 0) + 1;
        }
        else if (data.cat === 'damage') {
            entry.usage.damage = (entry.usage.damage || 0) + data.amount;
        }
        else if (data.cat === 'undoDamage') {
            entry.usage.damage = Math.max(0, (entry.usage.damage || 0) - data.amount);
        }
        this._repository.touchItem(item.uuid);
        this._scheduleFlagFlush();
    }
    static _updateActorWeaponType(actor, baseItem, data) {
        if (!actor || !baseItem)
            return;
        const key = `${actor.uuid}:${baseItem}`;
        let entry = this._repository.getPendingWeapon(key);
        if (!entry) {
            entry = { actor, baseItem, usage: { total: 0, crits: 0, fumbles: 0, damage: 0 } };
            this._repository.queueActorWeapon(actor, baseItem, entry.usage);
        }
        if (data.cat === 'attack') {
            entry.usage.total += (data.count ?? 1);
            if (data.crit)
                entry.usage.crits++;
            if (data.fumble)
                entry.usage.fumbles++;
        }
        else if (data.cat === 'damage') {
            entry.usage.damage = (entry.usage.damage || 0) + data.amount;
        }
        else if (data.cat === 'undoDamage') {
            entry.usage.damage = (entry.usage.damage || 0) - data.amount;
        }
        this._repository.touchWeapon(key);
        this._scheduleFlagFlush();
    }
    static _getWeaponEntries(actor) {
        if (!actor)
            return [];
        const weaponEntries = [];
        for (const item of actor.items ?? []) {
            if (item.type !== 'weapon')
                continue;
            const pending = this._repository.getPendingItem(item.uuid);
            const usage = pending?.usage ?? item.getFlag(MODULE_ID, 'statTracker.usage');
            if (!usage || (!usage.total && !usage.damage))
                continue;
            weaponEntries.push({ name: item.name, ...usage });
        }
        const actorWeapons = foundry.utils.deepClone(actor.getFlag(MODULE_ID, 'statTracker.weapons')) || {};
        for (const { baseItem, usage } of this._repository.pendingWeaponsForActor(actor.uuid)) {
            const cur = actorWeapons[baseItem] ?? (actorWeapons[baseItem] = { total: 0, crits: 0, fumbles: 0, damage: 0 });
            cur.total = Math.max(0, (cur.total || 0) + (usage.total || 0));
            cur.crits = Math.max(0, (cur.crits || 0) + (usage.crits || 0));
            cur.fumbles = Math.max(0, (cur.fumbles || 0) + (usage.fumbles || 0));
            cur.damage = Math.max(0, (cur.damage || 0) + (usage.damage || 0));
        }
        for (const [base, v] of Object.entries(actorWeapons)) {
            if (!v?.total && !v?.damage)
                continue;
            const hasItem = (actor.items ?? []).some(it => it.type === 'weapon' && it.system?.type?.baseItem === base);
            if (!hasItem) {
                let baseName = null;
                try {
                    baseName = CONFIG?.DND5E?.weaponIds?.[base] ? fromUuidSync(CONFIG.DND5E.weaponIds[base])?.name : null;
                }
                catch {
                    baseName = null;
                }
                weaponEntries.push({ name: baseName ? `[${baseName}]` : `[${base.charAt(0).toUpperCase() + base.slice(1)}]`, ...v });
            }
        }
        return weaponEntries;
    }
    static _scheduleFlagFlush() {
        this._repository.scheduleFlush();
    }
    static async _flushFlags() {
        const tasks = [this._repository.flushAll()];
        if (this._dirty && this._isAggregator()) {
            tasks.push(this._saveNow());
        }
        await Promise.all(tasks);
    }
    // ── summons resolution ──────────────────────────
    static _extractActorUuidFromOrigin(originUuid) {
        if (!originUuid || typeof originUuid !== 'string')
            return null;
        const m = originUuid.match(/^(Scene\.[^.]+\.Token\.[^.]+(?:\.Actor\.[^.]+)?|Actor\.[^.]+)/);
        return m ? m[1] : null;
    }
    static _resolveDocAndActorFromOrigin(originUuid) {
        if (!originUuid || typeof originUuid !== 'string')
            return { doc: null, actor: null, item: null };
        let doc = null;
        try {
            doc = fromUuidSync(originUuid);
        }
        catch {
            doc = null;
        }
        if (doc) {
            if (doc instanceof Actor)
                return { doc, actor: doc, item: null };
            const actor = doc.actor ?? (doc.parent instanceof Actor ? doc.parent : null);
            const item = doc.item ?? (doc.documentName === 'Item' || doc?.type === 'spell' ? doc : null);
            if (actor)
                return { doc, actor, item };
        }
        // PseudoDocument Activity UUIDs (`...Actor.<id>.Item.<itemId>.Activity.<actId>`) may not
        // resolve directly in all contexts — strip trailing `.Activity.*` to resolve the Item.
        const itemMatch = originUuid.match(/^((?:Scene\.[^.]+\.Token\.[^.]+(?:\.Actor\.[^.]+)?|Actor\.[^.]+)\.Item\.[^.]+)/);
        if (itemMatch) {
            let itemDoc = null;
            try {
                itemDoc = fromUuidSync(itemMatch[1]);
            }
            catch {
                itemDoc = null;
            }
            if (itemDoc) {
                const actor = itemDoc.actor ?? (itemDoc.parent instanceof Actor ? itemDoc.parent : null);
                if (actor)
                    return { doc: itemDoc, actor, item: itemDoc };
            }
        }
        const actorUuid = this._extractActorUuidFromOrigin(originUuid);
        const actor = actorUuid ? this._resolveStatActor(actorUuid) : null;
        return { doc, actor, item: null };
    }
    /**
     * Resolve a summoned creature's summoner Actor and originating summon spell/item.
     * Supports native dnd5e SummonActivity (`flags.dnd5e.summon`), CAT (`flags.cat.summon`),
     * Chris's Premades (`flags['chris-premades']`), Foundry Summons, Automated Evocations,
     * and Warpgate on both Actor and TokenDocument flags. Walks summon chains up to depth 5.
     */
    static _getSummonInfo(actor) {
        const resolved = actor?.actor || actor;
        if (!resolved?.uuid)
            return null;
        const getFlagScope = (a, scope) => a?.flags?.[scope]
            ?? a?.token?.flags?.[scope]
            ?? a?.token?.actorData?.flags?.[scope]
            ?? null;
        const stepParent = (cur) => {
            // 1. Native dnd5e SummonActivity: flags.dnd5e.summon.{origin, level}
            const dndSummon = getFlagScope(cur, 'dnd5e')?.summon;
            if (dndSummon && typeof dndSummon === 'object' && dndSummon.origin) {
                const { actor: parentActor, item } = this._resolveDocAndActorFromOrigin(dndSummon.origin);
                if (parentActor) {
                    return {
                        summoner: parentActor,
                        item,
                        level: dndSummon.level ?? (item?.type === 'spell' ? (item.system?.level ?? 0) : 0)
                    };
                }
            }
            // 2. Coven's Automation Toolkit (CAT): flags.cat.summon.{owner, parent, sourceDocument}
            const catSummon = getFlagScope(cur, 'cat')?.summon;
            if (catSummon && typeof catSummon === 'object') {
                const ownerRef = catSummon.owner || catSummon.parent;
                const srcInfo = catSummon.sourceDocument
                    ? this._resolveDocAndActorFromOrigin(catSummon.sourceDocument)
                    : { actor: null, item: null };
                const parentActor = (ownerRef ? this._resolveStatActor(ownerRef) : null) ?? srcInfo.actor;
                if (parentActor) {
                    const item = srcInfo.item;
                    return {
                        summoner: parentActor,
                        item,
                        level: item?.type === 'spell' ? (item.system?.level ?? 0) : 0
                    };
                }
            }
            // 3. Chris's Premades (CPR)
            const cpr = getFlagScope(cur, 'chris-premades');
            const cprUuid = cpr?.summonerUuid ?? cpr?.summons?.summonerUuid;
            if (cprUuid) {
                const parentActor = this._resolveStatActor(cprUuid);
                if (parentActor)
                    return { summoner: parentActor, item: null, level: 0 };
            }
            // 4. Foundry Summons / Automated Evocations / Warpgate
            const fsRef = getFlagScope(cur, 'foundry-summons')?.summoner;
            const fsUuid = typeof fsRef === 'string' ? fsRef : (fsRef?.uuid ?? fsRef?.actorId ?? null);
            if (fsUuid) {
                const parentActor = this._resolveStatActor(fsUuid);
                if (parentActor)
                    return { summoner: parentActor, item: null, level: 0 };
            }
            const aeRef = getFlagScope(cur, 'automated-evocations')?.summoner;
            const aeUuid = typeof aeRef === 'string' ? aeRef : (aeRef?.uuid ?? aeRef?.actorId ?? null);
            if (aeUuid) {
                const parentActor = this._resolveStatActor(aeUuid);
                if (parentActor)
                    return { summoner: parentActor, item: null, level: 0 };
            }
            const wgRef = getFlagScope(cur, 'warpgate')?.control?.actor;
            if (wgRef) {
                const parentActor = this._resolveStatActor(wgRef);
                if (parentActor)
                    return { summoner: parentActor, item: null, level: 0 };
            }
            const compRef = getFlagScope(cur, 'companion-manager')?.owner
                ?? getFlagScope(cur, 'companion-manager')?.summoner;
            if (compRef) {
                const parentActor = this._resolveStatActor(compRef);
                if (parentActor)
                    return { summoner: parentActor, item: null, level: 0 };
            }
            return null;
        };
        const visited = new Set([resolved.uuid]);
        let current = resolved;
        let rootSummoner = null;
        let summonItem = null;
        let spellLevel = 0;
        for (let depth = 0; depth < 5; depth++) {
            const next = stepParent(current);
            if (!next?.summoner?.uuid || visited.has(next.summoner.uuid))
                break;
            visited.add(next.summoner.uuid);
            rootSummoner = next.summoner;
            if (next.item) {
                summonItem = next.item;
                spellLevel = next.level ?? (next.item.type === 'spell' ? (next.item.system?.level ?? 0) : 0);
            }
            else if (!summonItem && next.level) {
                spellLevel = next.level;
            }
            current = next.summoner;
        }
        if (!rootSummoner || rootSummoner.uuid === resolved.uuid)
            return null;
        const isSpell = summonItem?.type === 'spell';
        return {
            summoner: rootSummoner,
            summonItem,
            spellName: isSpell ? (summonItem.name || null) : null,
            isSpell,
            spellLevel: isSpell ? (spellLevel || summonItem.system?.level || 0) : 0
        };
    }
    static _isSummonActor(actorOrId) {
        const actor = (actorOrId && typeof actorOrId === 'object') ? actorOrId : this._resolveStatActor(actorOrId);
        if (!actor)
            return false;
        return Boolean(this._getSummonInfo(actor));
    }
    // ── synergy, counterfactuals, hottest round & personal records ──
    static _ensurePartnerPair(stats, actorUuid, partnerUuid) {
        if (!actorUuid || !partnerUuid || actorUuid === partnerUuid)
            return null;
        if (!this.isPartyMember(actorUuid))
            return null;
        const partner = this.resolveCanonicalActor(partnerUuid);
        if (!partner?.uuid || partner.uuid === actorUuid || !this.isPartyMember(partner))
            return null;
        stats.synergy ??= this._freshActorData().synergy;
        stats.synergy.pairs ??= {};
        stats.synergy.pairs[partner.uuid] ??= this._freshPair();
        return stats.synergy.pairs[partner.uuid];
    }
    static _getActiveEffects(actor) {
        if (!actor)
            return [];
        const raw = actor.appliedEffects ?? actor.effects ?? [];
        const list = Array.isArray(raw) ? raw : [...raw];
        return list.filter(e => e && !e.disabled && !e.isSuppressed);
    }
    static _resolveEffectGiverPC(effect, recipientCanonicalUuid) {
        if (!effect?.origin)
            return null;
        const { actor } = this._resolveDocAndActorFromOrigin(effect.origin);
        if (!actor)
            return null;
        const canonical = this.resolveCanonicalActor(actor) ?? actor;
        if (!canonical?.uuid || canonical.uuid === recipientCanonicalUuid)
            return null;
        const summonInfo = this._getSummonInfo(canonical);
        const giver = (summonInfo?.summoner && summonInfo.summoner.uuid !== recipientCanonicalUuid)
            ? (this.resolveCanonicalActor(summonInfo.summoner) ?? summonInfo.summoner)
            : canonical;
        if (!giver?.uuid || giver.uuid === recipientCanonicalUuid)
            return null;
        if (!this.isPartyMember(giver))
            return null;
        return giver;
    }
    static _isTruthyChangeValue(val) {
        if (val === false || val === 0 || val === null || val === undefined)
            return false;
        const s = String(val).trim().toLowerCase();
        return s !== '' && s !== '0' && s !== 'false' && s !== 'null' && s !== 'undefined';
    }
    static _effectHasAdvantageForRoll(effect, rollKind, isTargetEffect, delivery) {
        if (isTargetEffect) {
            const statuses = effect.statuses ? [...effect.statuses] : [];
            for (const st of statuses) {
                if (st === 'prone' && delivery === 'ranged')
                    continue;
                if (ADV_TARGET_STATUSES.has(st))
                    return true;
            }
            for (const ch of effect.changes || []) {
                const key = String(ch?.key || '').trim().toLowerCase();
                if (!key || !this._isTruthyChangeValue(ch?.value))
                    continue;
                if (/(?:^|\.)grants\.advantage(?:\.(?:attack(?:\.(?:all|mwak|rwak|msak|rsak))?|all|mwak|rwak|msak|rsak))?$/i.test(key))
                    return true;
            }
            const midiGrants = effect.flags?.['midi-qol']?.grants?.advantage;
            const dndGrants = effect.flags?.dnd5e?.grants?.advantage;
            if (midiGrants || dndGrants)
                return true;
            return false;
        }
        for (const ch of effect.changes || []) {
            const key = String(ch?.key || '').trim().toLowerCase();
            if (!key || key.includes('grants.') || key.includes('disadvantage'))
                continue;
            if (/\.roll\.mode$/i.test(key)) {
                if (Number(ch?.value) > 0)
                    return true;
                continue;
            }
            if (!this._isTruthyChangeValue(ch?.value))
                continue;
            if (rollKind === 'attack' && /(?:^|\.)advantage\.(?:attack|all|mwak|rwak|msak|rsak)\b/i.test(key))
                return true;
            if (rollKind === 'save' && /(?:^|\.)advantage\.(?:ability\.save|save|all)\b/i.test(key))
                return true;
            if (rollKind === 'concentration' && /(?:^|\.)advantage\.(?:concentration|ability\.save|save|all)\b/i.test(key))
                return true;
            if (rollKind === 'deathSave' && /(?:^|\.)advantage\.(?:death|ability\.save|save|all)\b/i.test(key))
                return true;
            if (rollKind === 'check' && /(?:^|\.)advantage\.(?:ability\.check|skill|check|all)\b/i.test(key))
                return true;
        }
        const midiAdv = effect.flags?.['midi-qol']?.advantage;
        const dndAdv = effect.flags?.dnd5e?.advantage;
        if (midiAdv || dndAdv)
            return true;
        return false;
    }
    static _findAdvantageGiver(rollerActor, targetActor, rollKind, delivery) {
        const roller = this.resolveCanonicalActor(rollerActor) ?? rollerActor;
        if (!roller?.uuid)
            return null;
        if (rollKind === 'attack' && targetActor) {
            for (const eff of this._getActiveEffects(targetActor)) {
                if (!this._effectHasAdvantageForRoll(eff, rollKind, true, delivery))
                    continue;
                const giver = this._resolveEffectGiverPC(eff, roller.uuid);
                if (giver)
                    return giver;
            }
        }
        for (const eff of this._getActiveEffects(rollerActor)) {
            if (!this._effectHasAdvantageForRoll(eff, rollKind, false, delivery))
                continue;
            const giver = this._resolveEffectGiverPC(eff, roller.uuid);
            if (giver)
                return giver;
        }
        return null;
    }
    static _effectHasDisadvantageForAttack(effect, isTargetEffect) {
        if (isTargetEffect) {
            for (const ch of effect.changes || []) {
                const key = String(ch?.key || '').trim().toLowerCase();
                if (!key || !this._isTruthyChangeValue(ch?.value))
                    continue;
                if (/(?:^|\.)grants\.disadvantage(?:\.(?:attack(?:\.(?:all|mwak|rwak|msak|rsak))?|all|mwak|rwak|msak|rsak))?$/i.test(key))
                    return true;
            }
            const midiGrants = effect.flags?.['midi-qol']?.grants?.disadvantage;
            const dndGrants = effect.flags?.dnd5e?.grants?.disadvantage;
            if (midiGrants || dndGrants)
                return true;
            return false;
        }
        const statuses = effect.statuses ? [...effect.statuses] : [];
        for (const st of statuses) {
            if (DISADV_ATTACKER_STATUSES.has(st))
                return true;
        }
        for (const ch of effect.changes || []) {
            const key = String(ch?.key || '').trim().toLowerCase();
            if (!key || key.includes('grants.'))
                continue;
            if (/\.roll\.mode$/i.test(key)) {
                if (Number(ch?.value) < 0)
                    return true;
                continue;
            }
            if (!this._isTruthyChangeValue(ch?.value))
                continue;
            if (/(?:^|\.)disadvantage\.(?:attack|all|mwak|rwak|msak|rsak)\b/i.test(key))
                return true;
        }
        const midiDis = effect.flags?.['midi-qol']?.disadvantage;
        const dndDis = effect.flags?.dnd5e?.disadvantage;
        if (midiDis || dndDis)
            return true;
        return false;
    }
    static _findDisadvantageGiver(attackerActor, targetActor) {
        const canonicalTarget = this.resolveCanonicalActor(targetActor) ?? targetActor;
        if (!canonicalTarget?.uuid)
            return null;
        for (const eff of this._getActiveEffects(attackerActor)) {
            if (!this._effectHasDisadvantageForAttack(eff, false))
                continue;
            const giver = this._resolveEffectGiverPC(eff, canonicalTarget.uuid);
            if (giver)
                return giver;
        }
        for (const eff of this._getActiveEffects(targetActor)) {
            if (!this._effectHasDisadvantageForAttack(eff, true))
                continue;
            const giver = this._resolveEffectGiverPC(eff, canonicalTarget.uuid);
            if (giver)
                return giver;
        }
        return null;
    }
    static _changeMatchesBonusRollKind(keyRaw, rollKind, opts) {
        const key = String(keyRaw || '').trim().toLowerCase();
        if (!key)
            return false;
        if (key.includes('advantage') || key.includes('disadvantage'))
            return false;
        if (key.endsWith('.damage') || key.includes('.damage.') || key.endsWith('.dc') || key.includes('spelldc'))
            return false;
        if (rollKind === 'attack') {
            if (key === 'system.bonuses.all-attacks' || key === 'system.bonuses.attack' || key === 'dnd5e.bonus.attack')
                return true;
            if (/^flags\.midi-qol\.bonuses\.(?:all|attack|mwak|rwak|msak|rsak)\b/.test(key)) {
                if (key.includes('mwak') && (opts.delivery === 'ranged' || opts.isSpell))
                    return false;
                if (key.includes('rwak') && (opts.delivery === 'melee' || opts.isSpell))
                    return false;
                if (key.includes('msak') && (opts.delivery === 'ranged' || opts.isWeapon))
                    return false;
                if (key.includes('rsak') && (opts.delivery === 'melee' || opts.isWeapon))
                    return false;
                return true;
            }
            const m = key.match(/^system\.bonuses\.(mwak|rwak|msak|rsak|weapon|spell|all)\.attack$/);
            if (!m)
                return false;
            const sub = m[1];
            if (sub === 'all')
                return true;
            if (sub === 'weapon')
                return opts.isWeapon !== false && !opts.isSpell;
            if (sub === 'spell')
                return opts.isSpell === true;
            if (sub === 'mwak')
                return opts.delivery !== 'ranged' && !opts.isSpell;
            if (sub === 'rwak')
                return opts.delivery !== 'melee' && !opts.isSpell;
            if (sub === 'msak')
                return opts.delivery !== 'ranged' && !opts.isWeapon;
            if (sub === 'rsak')
                return opts.delivery !== 'melee' && !opts.isWeapon;
            return false;
        }
        if (rollKind === 'save' || rollKind === 'concentration' || rollKind === 'deathSave') {
            if (key === 'system.bonuses.abilities.save' || key === 'dnd5e.bonus.save' || key === 'flags.midi-qol.bonuses.abilities.save')
                return true;
            if (rollKind === 'concentration' && (key === 'system.attributes.concentration.bonuses.save' || key === 'dnd5e.bonus.concentration'))
                return true;
            if (rollKind === 'deathSave' && (key === 'system.attributes.death.bonuses.save' || key === 'dnd5e.bonus.death'))
                return true;
            const m = key.match(/^system\.abilities\.([a-z]{3})\.bonuses\.save$/);
            if (m && opts.ability && m[1] === String(opts.ability).toLowerCase())
                return true;
            return false;
        }
        if (rollKind === 'check') {
            if (key === 'system.bonuses.abilities.check' || key === 'system.bonuses.abilities.skill' || key === 'dnd5e.bonus.check' || key === 'flags.midi-qol.bonuses.abilities.check')
                return true;
            const am = key.match(/^system\.abilities\.([a-z]{3})\.bonuses\.check$/);
            if (am && opts.ability && am[1] === String(opts.ability).toLowerCase())
                return true;
            const sm = key.match(/^system\.skills\.([a-z]+)\.bonuses\.check$/);
            if (sm && opts.skill && sm[1] === String(opts.skill).toLowerCase())
                return true;
            return false;
        }
        return false;
    }
    static _extractBonusDicePool(roll) {
        const out = [];
        const seen = new Set();
        const pushDie = (d) => {
            if (!d || seen.has(d))
                return;
            const faces = Number(d.faces);
            if (!Number.isFinite(faces) || faces <= 1 || faces === 20)
                return;
            seen.add(d);
            const results = Array.isArray(d.results) ? d.results : [];
            const activeVals = results
                .filter(r => r && r.active !== false && !r.dropped && !r.discarded && !r.rerolled && Number.isFinite(Number(r.result)))
                .map(r => Number(r.result));
            const total = Number.isFinite(Number(d.total))
                ? Number(d.total)
                : activeVals.reduce((s, n) => s + n, 0);
            if (total > 0) {
                out.push({ faces, count: activeVals.length || Number(d.number || 1), total });
            }
        };
        if (Array.isArray(roll?.terms)) {
            for (const term of roll.terms) {
                if (term?.faces)
                    pushDie(term);
            }
        }
        if (Array.isArray(roll?.dice)) {
            for (const d of roll.dice)
                pushDie(d);
        }
        return out;
    }
    static _resolveAtPathNumber(path, giverActor) {
        if (!giverActor || !path)
            return 0;
        try {
            const rollData = typeof giverActor.getRollData === 'function' ? giverActor.getRollData() : null;
            const fromRoll = rollData ? foundry.utils.getProperty(rollData, path) : undefined;
            if (Number.isFinite(Number(fromRoll)))
                return Number(fromRoll);
            const fromSys = foundry.utils.getProperty(giverActor.system, path);
            if (Number.isFinite(Number(fromSys)))
                return Number(fromSys);
            const ablMatch = path.match(/^abilities\.([a-z]{3})\.mod$/i);
            if (ablMatch) {
                const val = Number(giverActor.system?.abilities?.[ablMatch[1].toLowerCase()]?.value);
                if (Number.isFinite(val))
                    return Math.floor((val - 10) / 2);
            }
        }
        catch {
            return 0;
        }
        return 0;
    }
    static _evaluateBonusChangeValue(rawVal, giverActor, bonusDicePool, usedDiceIdx) {
        if (rawVal === null || rawVal === undefined)
            return 0;
        const expr = String(rawVal).trim();
        if (!expr || expr.startsWith('-'))
            return 0;
        // Reject expressions with negative subterms like "-1d4" or "1d4 - 2" to avoid misattribution.
        if (/(?:^|\s)-/.test(expr))
            return 0;
        const parts = expr.split('+').map(p => p.trim()).filter(Boolean);
        let total = 0;
        for (const part of parts) {
            const dieMatch = part.match(/^(\d*)d(\d+)$/i);
            if (dieMatch) {
                const count = Number(dieMatch[1] || 1);
                const faces = Number(dieMatch[2]);
                const idx = bonusDicePool.findIndex((d, i) => !usedDiceIdx.has(i) && d.faces === faces && (d.count === count || count === 1));
                if (idx !== -1) {
                    usedDiceIdx.add(idx);
                    total += bonusDicePool[idx].total;
                }
                continue;
            }
            const atMatch = part.match(/^@([a-z0-9_.]+)$/i);
            if (atMatch) {
                const n = this._resolveAtPathNumber(atMatch[1], giverActor);
                if (Number.isFinite(n) && n > 0)
                    total += Math.min(30, n);
                continue;
            }
            if (/^\d+(?:\.\d+)?$/.test(part)) {
                const n = Number(part);
                if (Number.isFinite(n) && n > 0)
                    total += Math.min(30, n);
            }
        }
        return total;
    }
    static _findBonusGivers(rollerActor, roll, rollKind, opts = {}) {
        const roller = this.resolveCanonicalActor(rollerActor) ?? rollerActor;
        if (!roller?.uuid)
            return [];
        const bonusDicePool = this._extractBonusDicePool(roll);
        const usedDiceIdx = new Set();
        const byGiver = new Map();
        for (const eff of this._getActiveEffects(rollerActor)) {
            const giver = this._resolveEffectGiverPC(eff, roller.uuid);
            if (!giver)
                continue;
            let effBonus = 0;
            const seenKeys = new Set();
            for (const ch of eff.changes || []) {
                const mode = ch?.mode;
                // Skip MULTIPLY (1) and DOWNGRADE (3); allow ADD (2), UPGRADE (4), OVERRIDE (5), or unspecified.
                if (mode === 1 || mode === 3)
                    continue;
                const key = String(ch?.key || '').trim().toLowerCase();
                if (!key || seenKeys.has(key))
                    continue;
                if (!this._changeMatchesBonusRollKind(key, rollKind, opts))
                    continue;
                seenKeys.add(key);
                effBonus += this._evaluateBonusChangeValue(ch?.value, giver, bonusDicePool, usedDiceIdx);
            }
            if (effBonus > 0) {
                const existing = byGiver.get(giver.uuid);
                if (existing)
                    existing.bonus += effBonus;
                else
                    byGiver.set(giver.uuid, { giver, bonus: effBonus });
            }
        }
        return [...byGiver.values()];
    }
    static _evaluateRollSynergy({ actor, roll, d20Info, total, targetNumber, targetActor = null, rollKind, isHit = undefined, isAttack = false, delivery = undefined, isWeapon = false, isSpell = false, ability = undefined, skill = undefined }) {
        const out = { advTurnedMissToHit: false, disadvTurnedHitToMiss: false };
        if (!actor || !d20Info)
            return out;
        const roller = this.resolveCanonicalActor(actor) ?? actor;
        if (!roller?.uuid)
            return out;
        const hasTarget = Number.isFinite(targetNumber) && (isAttack ? Number(targetNumber) > 0 : true);
        const target = hasTarget ? Number(targetNumber) : null;
        let actualSuccess;
        if (isAttack) {
            if (typeof isHit === 'boolean')
                actualSuccess = isHit;
            else if (target !== null)
                actualSuccess = roll?.isCritical ? true : (roll?.isFumble ? false : total >= target);
        }
        else if (rollKind === 'deathSave') {
            actualSuccess = d20Info.hasNat20 ? true : (d20Info.hasNat1 ? false : (target !== null ? total >= target : undefined));
        }
        else if (target !== null) {
            actualSuccess = total >= target;
        }
        // 1. Advantage counterfactual (personal + ally causal credit)
        if (d20Info.advantage && d20Info.hasPair && d20Info.high > d20Info.low) {
            const delta = d20Info.high - d20Info.low;
            const altTotal = total - delta;
            const turnedToCrit = Boolean(isAttack
                && (Boolean(roll?.isCritical) || d20Info.high >= d20Info.critThreshold)
                && d20Info.low < d20Info.critThreshold);
            let turnedMissToHit = false;
            if (actualSuccess === true && target !== null) {
                if (isAttack) {
                    const lowCrit = d20Info.low >= d20Info.critThreshold;
                    const lowFumble = d20Info.low <= d20Info.fumbleThreshold;
                    const altHit = lowCrit ? true : (lowFumble ? false : altTotal >= target);
                    turnedMissToHit = !altHit;
                }
                else if (rollKind === 'deathSave') {
                    const altSuccess = d20Info.low >= 20 ? true : (d20Info.low <= 1 ? false : altTotal >= target);
                    turnedMissToHit = !altSuccess;
                }
                else {
                    turnedMissToHit = altTotal < target;
                }
            }
            out.advTurnedMissToHit = turnedMissToHit;
            if ((turnedMissToHit || turnedToCrit) && this.isPartyMember(roller)) {
                const giver = this._findAdvantageGiver(actor, targetActor, rollKind, delivery);
                if (giver && giver.uuid !== roller.uuid) {
                    this._track(giver, 'synergy', {
                        clutchAdvGiven: 1,
                        clutchAdvCrits: turnedToCrit ? 1 : 0,
                        partnerUuid: roller.uuid
                    });
                    if (isAttack && turnedMissToHit) {
                        this._clutchAdvContext.set(roller.uuid, {
                            giverUuid: giver.uuid,
                            targetUuid: targetActor?.uuid ?? null,
                            at: Date.now()
                        });
                    }
                }
            }
        }
        // 2. Disadvantage counterfactual (personal + enemy attack blocked by ally)
        if (d20Info.disadvantage && d20Info.hasPair && d20Info.high > d20Info.low && actualSuccess === false && target !== null) {
            const delta = d20Info.high - d20Info.low;
            const altTotal = total + delta;
            let turnedHitToMiss = false;
            if (isAttack) {
                const highCrit = d20Info.high >= d20Info.critThreshold;
                const highFumble = d20Info.high <= d20Info.fumbleThreshold;
                const altHit = highCrit ? true : (highFumble ? false : altTotal >= target);
                turnedHitToMiss = altHit;
            }
            else if (rollKind === 'deathSave') {
                const altSuccess = d20Info.high >= 20 ? true : (d20Info.high <= 1 ? false : altTotal >= target);
                turnedHitToMiss = altSuccess;
            }
            else {
                turnedHitToMiss = altTotal >= target;
            }
            out.disadvTurnedHitToMiss = turnedHitToMiss;
            if (isAttack && turnedHitToMiss && targetActor) {
                const canonicalTarget = this.resolveCanonicalActor(targetActor) ?? targetActor;
                if (canonicalTarget?.uuid && this.isPartyMember(canonicalTarget) && !this._areAllies(roller, canonicalTarget)) {
                    const giver = this._findDisadvantageGiver(actor, targetActor);
                    if (giver && giver.uuid !== canonicalTarget.uuid) {
                        this._track(giver, 'synergy', {
                            disadvBlocksGiven: 1,
                            partnerUuid: canonicalTarget.uuid
                        });
                    }
                }
            }
        }
        // 3. Flat / die bonus counterfactual (Bless, Guidance, Bardic Inspiration, Aura of Protection)
        const isAutoCritSuccess = (isAttack && Boolean(roll?.isCritical)) || (rollKind === 'deathSave' && d20Info.hasNat20);
        if (actualSuccess === true && target !== null && !isAutoCritSuccess && this.isPartyMember(roller)) {
            const bonusGivers = this._findBonusGivers(actor, roll, rollKind, { delivery, isWeapon, isSpell, ability, skill });
            for (const { giver, bonus } of bonusGivers) {
                if (bonus > 0 && (total - bonus) < target) {
                    this._track(giver, 'synergy', {
                        bonusHitsGiven: isAttack ? 1 : 0,
                        bonusSavesGiven: isAttack ? 0 : 1,
                        partnerUuid: roller.uuid
                    });
                }
            }
        }
        return out;
    }
    static _updateHottestRound(actor, category, data) {
        const combat = game.combat;
        if (!combat?.started)
            return;
        const round = Number(combat.round ?? 0);
        if (!Number.isFinite(round) || round <= 0)
            return;
        let dDmg = 0;
        let dHeal = 0;
        let dDowns = 0;
        let dKills = 0;
        let dCrits = 0;
        const isPC = this.isPartyMember(actor);
        if (category === 'damage') {
            if (data.taken) {
                dDmg = Number(data.amount || 0);
                if (data.down && isPC)
                    dDowns = 1;
            }
            else if (isPC) {
                dKills = Number(data.kills || 0);
            }
        }
        else if (category === 'healing') {
            if (data.received)
                dHeal = Number(data.amount || 0);
        }
        else if (category === 'attack') {
            if (data.crit)
                dCrits = 1;
        }
        else if (category === 'undoDamage') {
            if (data.taken) {
                dDmg = -Number(data.amount || 0);
                if (data.down && isPC)
                    dDowns = -1;
            }
            else if (isPC) {
                dKills = -Number(data.kills || 0);
            }
        }
        else if (category === 'undoHealing') {
            if (data.received)
                dHeal = -Number(data.amount || 0);
        }
        else {
            return;
        }
        if (!dDmg && !dHeal && !dDowns && !dKills && !dCrits)
            return;
        const combatId = String(combat.id || 'combat');
        const sceneName = typeof canvas !== 'undefined' ? canvas?.scene?.name : '';
        const combatName = String(combat.scene?.name || combat.name || sceneName || '').trim().slice(0, 100);
        let cr = this._combatRuntime.currentRound;
        if (!cr || cr.combatId !== combatId || cr.round !== round) {
            if (dDmg < 0 || dHeal < 0 || dDowns < 0 || dKills < 0)
                return;
            cr = {
                combatId,
                round,
                combatName,
                totalDamage: 0,
                totalHealing: 0,
                downs: 0,
                kills: 0,
                crits: 0,
                score: 0
            };
            this._combatRuntime.currentRound = cr;
        }
        else if (!cr.combatName && combatName) {
            cr.combatName = combatName;
        }
        cr.totalDamage = Math.max(0, Math.round((cr.totalDamage + dDmg) * 10) / 10);
        cr.totalHealing = Math.max(0, Math.round((cr.totalHealing + dHeal) * 10) / 10);
        cr.downs = Math.max(0, cr.downs + dDowns);
        cr.kills = Math.max(0, cr.kills + dKills);
        cr.crits = Math.max(0, cr.crits + dCrits);
        cr.score = Math.round((cr.totalDamage + cr.totalHealing * 0.8 + cr.downs * 35 + cr.kills * 25 + cr.crits * 18) * 10) / 10;
        this._store ??= { currentDate: this._today(), sessionStart: Date.now(), lastActivityAt: null, hottestRound: null, lastCombat: null };
        const prev = this._store.hottestRound;
        const isSameRound = Boolean(prev && prev.combatId === cr.combatId && prev.round === cr.round);
        if (isSameRound) {
            this._store.hottestRound = cr.score > 0 ? { ...cr } : null;
        }
        else if (cr.score > 0 && (!prev || cr.score > (Number(prev.score) || 0))) {
            this._store.hottestRound = { ...cr };
        }
        // Also track hottest round strictly within the active combat bucket for combat-scoped endings.
        const cb = this._ensureCombatBucket(combat, false);
        if (cb) {
            const prevCb = cb.hottestRound;
            const sameCbRound = Boolean(prevCb && prevCb.combatId === cr.combatId && prevCb.round === cr.round);
            if (sameCbRound) {
                cb.hottestRound = cr.score > 0 ? { ...cr } : null;
            }
            else if (cr.score > 0 && (!prevCb || cr.score > (Number(prevCb.score) || 0))) {
                cb.hottestRound = { ...cr };
            }
        }
    }
    /**
     * Ensure the active/last combat stats bucket exists for `combat`.
     * Resets the bucket when a brand-new combat starts (`reset = true` or combatId changes).
     */
    static _ensureCombatBucket(combat, reset = false) {
        if (!combat?.id)
            return null;
        this._store ??= { currentDate: this._today(), sessionStart: Date.now(), lastActivityAt: null, hottestRound: null, lastCombat: null };
        const combatId = String(combat.id);
        const sceneName = typeof canvas !== 'undefined' ? canvas?.scene?.name : '';
        const combatName = String(combat.scene?.name || combat.name || sceneName || '').trim().slice(0, 100);
        const cur = this._store.lastCombat;
        if (reset || !cur || cur.combatId !== combatId || typeof cur.byActor !== 'object') {
            this._store.lastCombat = {
                combatId,
                combatName,
                active: Boolean(combat.started ?? true),
                startedAt: Date.now(),
                endedAt: null,
                hottestRound: null,
                byActor: {}
            };
        }
        else {
            if (!cur.combatName && combatName)
                cur.combatName = combatName;
            if (combat.started)
                cur.active = true;
        }
        return this._store.lastCombat;
    }
    /**
     * Return combat-scoped highlights (hottest round of the current/most recent combat).
     */
    static getCombatHighlights() {
        const cb = this._store?.lastCombat;
        if (!cb || typeof cb !== 'object') {
            return { hottestRound: null, combatId: null, combatName: '', active: false };
        }
        const hr = cb.hottestRound;
        const hottestRound = (hr && Number(hr.score) > 0)
            ? {
                combatId: hr.combatId ?? cb.combatId ?? null,
                round: Number(hr.round) || 0,
                combatName: String(hr.combatName || cb.combatName || ''),
                totalDamage: Number(hr.totalDamage) || 0,
                totalHealing: Number(hr.totalHealing) || 0,
                downs: Number(hr.downs) || 0,
                kills: Number(hr.kills) || 0,
                crits: Number(hr.crits) || 0,
                score: Number(hr.score) || 0
            }
            : null;
        return {
            hottestRound,
            combatId: cb.combatId ?? null,
            combatName: String(cb.combatName || ''),
            active: Boolean(cb.active && game?.combat?.started && String(game.combat.id) === String(cb.combatId))
        };
    }
    static hasCombatData() {
        const byActor = this._store?.lastCombat?.byActor;
        if (!byActor || typeof byActor !== 'object')
            return false;
        return Object.values(byActor).some((st) => this.hasActivity(st));
    }
    /**
     * Return session-level combat highlights (hottest round of the session).
     */
    static getSessionHighlights() {
        const hr = this._store?.hottestRound;
        if (!hr || !(Number(hr.score) > 0))
            return { hottestRound: null };
        return {
            hottestRound: {
                combatId: hr.combatId ?? null,
                round: Number(hr.round) || 0,
                combatName: String(hr.combatName || ''),
                totalDamage: Number(hr.totalDamage) || 0,
                totalHealing: Number(hr.totalHealing) || 0,
                downs: Number(hr.downs) || 0,
                kills: Number(hr.kills) || 0,
                crits: Number(hr.crits) || 0,
                score: Number(hr.score) || 0
            }
        };
    }
    /**
     * Compare current session stats against persisted lifetime stats and return
     * all personal records broken during the current session. Returns [] on the
     * very first session (when lifetime has no recorded activity yet).
     */
    static getPersonalRecords(charId) {
        if (!charId)
            return [];
        const entry = this._getActorData(charId);
        if (!entry?.session || !entry?.lifetime)
            return [];
        if (!this.hasActivity(entry.lifetime))
            return [];
        const s = entry.session;
        const l = entry.lifetime;
        const candidates = [
            ['maxHit', Number(s.damage?.maxHit || 0), Number(l.damage?.maxHit || 0)],
            ['maxHeal', Number(s.healing?.maxHeal || 0), Number(l.healing?.maxHeal || 0)],
            ['bestHitStreak', Number(s.streaks?.bestHit || 0), Number(l.streaks?.bestHit || 0)],
            ['bestCritStreak', Number(s.streaks?.bestCrit || 0), Number(l.streaks?.bestCrit || 0)],
            ['bestNat20Streak', Number(s.streaks?.bestNat20 || 0), Number(l.streaks?.bestNat20 || 0)],
            ['maxTaken', Number(s.damage?.maxTaken || 0), Number(l.damage?.maxTaken || 0)]
        ];
        const records = [];
        for (const [key, value, prevValue] of candidates) {
            if (Number.isFinite(value) && Number.isFinite(prevValue) && prevValue > 0 && value > prevValue) {
                records.push({ key, value, prevValue });
            }
        }
        return records;
    }
    // ── dnd5e 5.x/6.x roll hooks ────────────────────
    /**
     * Rolls already recorded via dnd5e V2 hooks (activity path).
     * The message path (preCreateChatMessage) skips them within a short TTL window
     * to prevent double-counting without blocking identical roll results later in the session.
     */
    static _trackedRollSig = new Map();
    static _TRACKED_SIG_LIMIT = 5000;
    static _TRACKED_SIG_TTL = 10000;
    static _rollSig(roll, actorId = '', itemUuid = '', extra = '') {
        const results = roll?.results || roll?.dice?.flatMap(d => d.results || []) || [];
        return `${actorId}|${itemUuid}|${roll?.formula}|${roll?.total}|${results.map(r => r.result).join(',')}|${extra}`;
    }
    static _rememberRollSig(sig) {
        this._trackedRollSig.set(sig, Date.now());
        const limit = this._TRACKED_SIG_LIMIT;
        if (this._trackedRollSig.size > limit) {
            let toDelete = this._trackedRollSig.size - Math.floor(limit / 2);
            for (const key of this._trackedRollSig.keys()) {
                if (toDelete-- <= 0)
                    break;
                this._trackedRollSig.delete(key);
            }
        }
    }
    static _hasRecentRollSig(sig) {
        const ts = this._trackedRollSig.get(sig);
        if (!ts)
            return false;
        if ((Date.now() - ts) > this._TRACKED_SIG_TTL) {
            this._trackedRollSig.delete(sig);
            return false;
        }
        return true;
    }
    static _markRolls(rolls, actorId = '', itemUuid = '') {
        for (const roll of rolls) {
            this._rememberRollSig(this._rollSig(roll, actorId, itemUuid));
            if (itemUuid) {
                this._rememberRollSig(this._rollSig(roll, actorId, ''));
            }
        }
    }
    static _isRollsTracked(rolls, actorId = '', itemUuid = '') {
        return rolls.length > 0 && rolls.every(r => (this._hasRecentRollSig(this._rollSig(r, actorId, itemUuid))
            || (itemUuid ? this._hasRecentRollSig(this._rollSig(r, actorId, '')) : false)));
    }
    static _classifyAttackDelivery(activity, item) {
        const typeVal = String(activity?.attack?.type?.value
            ?? activity?.actionType
            ?? item?.system?.actionType
            ?? '').toLowerCase();
        if (typeVal === 'melee' || typeVal === 'mwak' || typeVal === 'msak')
            return 'melee';
        if (typeVal === 'ranged' || typeVal === 'rwak' || typeVal === 'rsak')
            return 'ranged';
        if (item?.type === 'weapon') {
            const wType = String(item.system?.type?.value ?? '').toLowerCase();
            if (wType.includes('m') && !wType.includes('r'))
                return 'melee';
            if (wType.includes('r'))
                return 'ranged';
        }
        return undefined;
    }
    static _evaluateAttackVsTarget(roll, total, targetAC, explicitHit) {
        if (typeof explicitHit === 'boolean') {
            const hasAC = Number.isFinite(targetAC) && Number(targetAC) > 0;
            const diff = hasAC ? total - Number(targetAC) : null;
            return {
                hit: explicitHit,
                barelyHit: explicitHit && diff !== null && diff >= 0 && diff <= 1 && !roll?.isCritical,
                nearMiss: !explicitHit && diff !== null && diff >= -2 && diff <= -1 && !roll?.isFumble,
                clutchSuccess: explicitHit && diff === 0 && !roll?.isCritical,
                nearFail: !explicitHit && diff === -1 && !roll?.isFumble
            };
        }
        if (!Number.isFinite(targetAC) || Number(targetAC) <= 0)
            return {};
        const ac = Number(targetAC);
        const isHit = roll?.isCritical ? true : (roll?.isFumble ? false : total >= ac);
        const diff = total - ac;
        return {
            hit: isHit,
            barelyHit: isHit && !roll?.isCritical && diff >= 0 && diff <= 1,
            nearMiss: !isHit && !roll?.isFumble && diff >= -2 && diff <= -1,
            clutchSuccess: isHit && !roll?.isCritical && diff === 0,
            nearFail: !isHit && !roll?.isFumble && diff === -1
        };
    }
    static _resolveSingleTargetForCoreAttack(attackerActor, message) {
        const msgTargets = message?.system?.targets;
        if (Array.isArray(msgTargets) && msgTargets.length === 1) {
            const t = msgTargets[0];
            const ac = Number(t?.ac);
            const tActor = t?.uuid ? this._resolveStatActor(t.uuid) : null;
            if (Number.isFinite(ac) && ac > 0)
                return { actor: tActor, ac };
            if (tActor) {
                const actorAC = Number(tActor.system?.attributes?.ac?.value);
                if (Number.isFinite(actorAC) && actorAC > 0)
                    return { actor: tActor, ac: actorAC };
            }
        }
        const userTargets = [...(game.user?.targets ?? [])];
        if (userTargets.length === 1) {
            const tok = userTargets[0];
            const tActor = tok?.actor ?? null;
            if (tActor && tActor.uuid !== attackerActor?.uuid) {
                const ac = Number(tActor.system?.attributes?.ac?.value);
                if (Number.isFinite(ac) && ac > 0)
                    return { actor: tActor, ac };
            }
        }
        return null;
    }
    static _onAttackRoll(rolls, data) {
        // dnd5e V2 hooks expose an Activity as data.subject.
        // Standalone sheet helper rolls arrive with subject: null and are picked up by the message path.
        const subject = data?.subject;
        const actor = subject?.actor ?? subject?.item?.actor ?? null;
        if (!actor || !rolls?.length)
            return;
        const item = subject?.item ?? null;
        const isSpell = item?.type === 'spell';
        const spellLevel = isSpell ? (item.system?.level ?? 0) : 0;
        const weaponName = item?.name;
        const isWeapon = item?.type === 'weapon';
        const weaponItemUuid = isWeapon ? item.uuid : undefined;
        const weaponBaseItem = isWeapon ? (item.system?.type?.baseItem || undefined) : undefined;
        const delivery = this._classifyAttackDelivery(subject, item);
        const coreTarget = !this._midiActive() ? this._resolveSingleTargetForCoreAttack(actor) : null;
        const fresh = rolls.filter(r => !this._seenRolls.has(r));
        for (const roll of fresh) {
            this._seenRolls.add(roll);
            const d20Info = this._getD20([roll], true);
            const total = roll.total ?? 0;
            const outcome = coreTarget
                ? this._evaluateAttackVsTarget(roll, total, coreTarget.ac)
                : {};
            const synKarma = coreTarget
                ? this._evaluateRollSynergy({
                    actor,
                    roll,
                    d20Info,
                    total,
                    targetNumber: coreTarget.ac,
                    targetActor: coreTarget.actor,
                    rollKind: 'attack',
                    isHit: outcome.hit,
                    isAttack: true,
                    delivery,
                    isWeapon,
                    isSpell
                })
                : { advTurnedMissToHit: false, disadvTurnedHitToMiss: false };
            this._track(actor, 'attack', {
                crit: !!roll.isCritical, fumble: !!roll.isFumble,
                nat20: d20Info.hasNat20, nat1: d20Info.hasNat1,
                advantage: d20Info.advantage, disadvantage: d20Info.disadvantage,
                doubleNat20: d20Info.doubleNat20, doubleNat1: d20Info.doubleNat1,
                stolenCrit: d20Info.stolenCrit, disadvCrit: d20Info.disadvCrit,
                advTurnedMissToHit: synKarma.advTurnedMissToHit,
                disadvTurnedHitToMiss: synKarma.disadvTurnedHitToMiss,
                isSpell, isWeapon, spellLevel, weaponName, delivery,
                dieResult: d20Info.result,
                total,
                weaponItemUuid,
                weaponBaseItem,
                ...outcome
            });
            if (coreTarget?.actor && outcome.hit === false) {
                this._track(coreTarget.actor, 'attackOutcome', {
                    dodged: true,
                    barelyDodged: Boolean(outcome.nearMiss)
                });
            }
        }
        // Record signatures (with and without itemUuid) so the message path skips rolls
        // already counted here even when the message omits item.uuid.
        if (fresh.length)
            this._markRolls(fresh, actor.uuid, item?.uuid);
    }
    static _onMidiAttackComplete(workflow) {
        if (!this._midiActive() || !workflow)
            return;
        const actor = workflow.actor ?? workflow.token?.actor ?? null;
        if (!actor?.uuid)
            return;
        const targets = workflow.targets?.tokens
            ? [...workflow.targets.tokens]
            : [...(workflow.targets ?? [])];
        if (!targets.length)
            return;
        const total = Number(workflow.attackTotal ?? workflow.attackRoll?.total ?? 0);
        const roll = workflow.attackRoll ?? { isCritical: workflow.isCritical === true, isFumble: workflow.isFumble === true };
        const d20Info = workflow.attackRoll ? this._getD20([workflow.attackRoll], true) : null;
        const item = workflow.item ?? null;
        const delivery = this._classifyAttackDelivery(workflow.activity ?? null, item);
        const isWeapon = item?.type === 'weapon';
        const isSpell = item?.type === 'spell';
        for (const tok of targets) {
            const tActor = tok?.actor ?? null;
            if (!tActor || tActor.uuid === actor.uuid)
                continue;
            const isHit = Boolean(workflow.hitTargets?.has?.(tok) || workflow.hitTargetsEC?.has?.(tok));
            const ac = Number(tActor.system?.attributes?.ac?.value);
            const targetAC = Number.isFinite(ac) ? ac : null;
            const outcome = this._evaluateAttackVsTarget(roll, total, targetAC, isHit);
            const synKarma = d20Info
                ? this._evaluateRollSynergy({
                    actor,
                    roll,
                    d20Info,
                    total,
                    targetNumber: targetAC,
                    targetActor: tActor,
                    rollKind: 'attack',
                    isHit,
                    isAttack: true,
                    delivery,
                    isWeapon,
                    isSpell
                })
                : { advTurnedMissToHit: false, disadvTurnedHitToMiss: false };
            this._track(actor, 'attackOutcome', {
                ...outcome,
                advTurnedMissToHit: synKarma.advTurnedMissToHit,
                disadvTurnedHitToMiss: synKarma.disadvTurnedHitToMiss
            });
            if (outcome.hit === false) {
                this._track(tActor, 'attackOutcome', {
                    dodged: true,
                    barelyDodged: Boolean(outcome.nearMiss)
                });
            }
        }
    }
    /**
     * Fallback handler for attacks without a subject (sheet buttons and inline roll
     * links where standalone V2 roll hooks fire with subject: null).
     * Supports both dnd5e 6.0 (`message.type === 'attack'`, `getAssociatedItem()`)
     * and legacy `flags.dnd5e.roll.type === 'attack'`.
     */
    static _onPreCreateChatMessage(message, options, userId) {
        if (!game.settings.get(MODULE_ID, 'statsEnabled'))
            return;
        // preCreateChatMessage fires on ALL clients. Only the authoring client records
        // the roll; everyone else receives the aggregated result via the GM.
        const authorId = message?.author?.id ?? userId;
        if (authorId && authorId !== game.user.id)
            return;
        const isAttack = message?.type === 'attack' || message?.flags?.dnd5e?.roll?.type === 'attack';
        if (!isAttack)
            return;
        const rolls = message.rolls || [];
        if (!rolls.length)
            return;
        const actor = this._resolveSpeakerActor(message.speaker) ?? message.getAssociatedActor?.() ?? null;
        if (!actor?.id)
            return;
        let item = null;
        try {
            item = message.getAssociatedItem?.() ?? null;
        }
        catch {
            item = null;
        }
        const itemUuid = item?.uuid ?? message.system?.item?.uuid ?? message.flags?.dnd5e?.item?.uuid;
        if (!item && itemUuid) {
            try {
                item = fromUuidSync(itemUuid);
            }
            catch {
                item = null;
            }
        }
        if (this._isRollsTracked(rolls, actor.uuid, itemUuid))
            return;
        const isWeapon = item?.type === 'weapon';
        const weaponItemUuid = isWeapon ? item.uuid : undefined;
        const weaponBaseItem = isWeapon ? (item.system?.type?.baseItem || undefined) : undefined;
        const delivery = this._classifyAttackDelivery(null, item);
        const coreTarget = !this._midiActive() ? this._resolveSingleTargetForCoreAttack(actor, message) : null;
        for (const roll of rolls) {
            if (this._seenRolls.has(roll))
                continue;
            const plainSig = this._rollSig(roll, actor.uuid, itemUuid);
            const fallbackSig = this._rollSig(roll, actor.uuid, '');
            if (this._hasRecentRollSig(plainSig) || this._hasRecentRollSig(fallbackSig))
                continue;
            this._seenRolls.add(roll);
            const d20Info = this._getD20([roll], true);
            const total = roll.total ?? 0;
            const outcome = coreTarget
                ? this._evaluateAttackVsTarget(roll, total, coreTarget.ac)
                : {};
            const synKarma = coreTarget
                ? this._evaluateRollSynergy({
                    actor,
                    roll,
                    d20Info,
                    total,
                    targetNumber: coreTarget.ac,
                    targetActor: coreTarget.actor,
                    rollKind: 'attack',
                    isHit: outcome.hit,
                    isAttack: true,
                    delivery,
                    isWeapon,
                    isSpell: item?.type === 'spell'
                })
                : { advTurnedMissToHit: false, disadvTurnedHitToMiss: false };
            this._track(actor, 'attack', {
                crit: !!roll.isCritical, fumble: !!roll.isFumble,
                nat20: d20Info.hasNat20, nat1: d20Info.hasNat1,
                advantage: d20Info.advantage, disadvantage: d20Info.disadvantage,
                doubleNat20: d20Info.doubleNat20, doubleNat1: d20Info.doubleNat1,
                stolenCrit: d20Info.stolenCrit, disadvCrit: d20Info.disadvCrit,
                advTurnedMissToHit: synKarma.advTurnedMissToHit,
                disadvTurnedHitToMiss: synKarma.disadvTurnedHitToMiss,
                isSpell: item?.type === 'spell',
                isWeapon,
                spellLevel: item?.type === 'spell' ? (message.system?.level ?? item.system?.level ?? 0) : 0,
                weaponName: item?.name,
                delivery,
                dieResult: d20Info.result,
                total,
                weaponItemUuid,
                weaponBaseItem,
                ...outcome
            });
            if (coreTarget?.actor && outcome.hit === false) {
                this._track(coreTarget.actor, 'attackOutcome', {
                    dodged: true,
                    barelyDodged: Boolean(outcome.nearMiss)
                });
            }
        }
    }
    static _isD20Roll(roll) {
        if (!roll)
            return false;
        if (CONFIG?.Dice?.D20Roll && roll instanceof CONFIG.Dice.D20Roll)
            return true;
        if (roll?.constructor?.name === 'D20Roll' || roll?.validD20Roll === true)
            return true;
        if (!roll?.options?.type && !roll?.options?.types?.length && roll?.dice?.length === 1 && roll.dice[0]?.faces === 20) {
            if (roll.options?.criticalSuccess !== undefined || roll.options?.target !== undefined || roll.options?.advantageMode !== undefined) {
                return true;
            }
        }
        return false;
    }
    static _extractDamageTypes(rolls) {
        const types = {};
        const healingTypes = CONFIG?.DND5E?.healingTypes ?? game.dnd5e?.config?.healingTypes ?? { healing: true, temphp: true };
        for (const roll of rolls || []) {
            if (this._isD20Roll(roll))
                continue;
            const rawTypes = roll?.options?.types?.length ? roll.options.types : (roll?.options?.type ? [roll.options.type] : null);
            const amount = roll?.total || 0;
            if (amount <= 0)
                continue;
            if (!rawTypes) {
                types.unknown = (types.unknown || 0) + amount;
                continue;
            }
            const dmgOnly = rawTypes.filter(type => type && !healingTypes[type] && type !== 'midi-none' && type !== 'none');
            if (!dmgOnly.length)
                continue;
            const per = amount / dmgOnly.length;
            for (const type of dmgOnly) {
                if (per > 0)
                    types[type] = (types[type] || 0) + per;
            }
        }
        return types;
    }
    /**
     * Resolve the attacker, item, spell level, and rolled damage types from
     * dnd5e 6.0 ChatMessage models (`system.item`, `getAssociatedItem`, `getOriginatingMessage`)
     * as well as midi-qol options (`options.midi`) and legacy dnd5e flags.
     */
    static _resolveMessageSource(origin, options) {
        let originMsg = origin ?? options?.message ?? options?.chatMessage ?? null;
        if (!originMsg && (options?.midi?.itemCardUuid || options?.midi?.workflow?.itemCardUuid)) {
            const cardUuid = options.midi.itemCardUuid ?? options.midi.workflow.itemCardUuid;
            try {
                originMsg = fromUuidSync(cardUuid);
            }
            catch {
                originMsg = null;
            }
        }
        if (!originMsg && !options?.midi?.sourceActorUuid && !options?.item)
            return null;
        let usageMsg = null;
        try {
            usageMsg = originMsg?.getOriginatingMessage?.() ?? null;
        }
        catch {
            usageMsg = null;
        }
        if (usageMsg === originMsg)
            usageMsg = null;
        let actor = null;
        if (options?.midi?.sourceActorUuid) {
            actor = this._resolveStatActor(options.midi.sourceActorUuid);
        }
        if (!actor && originMsg) {
            actor = this._resolveSpeakerActor(originMsg.speaker) ?? originMsg.getAssociatedActor?.() ?? null;
        }
        if (!actor && usageMsg) {
            actor = this._resolveSpeakerActor(usageMsg.speaker) ?? usageMsg.getAssociatedActor?.() ?? null;
        }
        let item = options?.item ?? null;
        const tryItem = (msg) => {
            if (!msg)
                return null;
            try {
                const assoc = msg.getAssociatedItem?.();
                if (assoc)
                    return assoc;
            }
            catch { /* ignore */ }
            const uuid = msg.system?.item?.uuid ?? msg.flags?.dnd5e?.item?.uuid;
            if (uuid) {
                try {
                    return fromUuidSync(uuid);
                }
                catch { /* ignore */ }
            }
            return null;
        };
        if (!item)
            item = tryItem(originMsg) ?? tryItem(usageMsg);
        let activity = null;
        try {
            activity = originMsg?.getAssociatedActivity?.() ?? usageMsg?.getAssociatedActivity?.() ?? null;
        }
        catch {
            activity = null;
        }
        const spellLevel = usageMsg?.system?.level
            ?? originMsg?.system?.level
            ?? usageMsg?.flags?.dnd5e?.use?.spellLevel
            ?? originMsg?.flags?.dnd5e?.use?.spellLevel
            ?? originMsg?.flags?.['midi-qol']?.spellLevel
            ?? usageMsg?.flags?.['midi-qol']?.spellLevel
            ?? (item?.type === 'spell' ? (item.system?.level ?? 0) : 0);
        const rolls = [...(originMsg?.rolls || [])];
        const hasDmgInOrigin = rolls.some(r => !this._isD20Roll(r));
        if (!hasDmgInOrigin && typeof originMsg?.getAssociatedRolls === 'function') {
            try {
                rolls.push(...(originMsg.getAssociatedRolls('damage') || []), ...(originMsg.getAssociatedRolls('healing') || []));
            }
            catch { /* ignore */ }
        }
        if (!rolls.length && usageMsg) {
            rolls.push(...(usageMsg.rolls || []));
            if (typeof usageMsg.getAssociatedRolls === 'function') {
                try {
                    rolls.push(...(usageMsg.getAssociatedRolls('damage') || []), ...(usageMsg.getAssociatedRolls('healing') || []));
                }
                catch { /* ignore */ }
            }
        }
        const healingTypes = CONFIG?.DND5E?.healingTypes ?? game.dnd5e?.config?.healingTypes ?? { healing: true, temphp: true };
        const hasHealRoll = rolls.some(r => {
            const rt = r?.options?.types?.length ? r.options.types : (r?.options?.type ? [r.options.type] : []);
            return rt.some(t => Boolean(healingTypes[t]));
        });
        const isHeal = originMsg?.type === 'healing'
            || originMsg?.system?.isHealing === true
            || (typeof activity?.isLike === 'function' ? activity.isLike('heal') : activity?.type === 'heal')
            || hasHealRoll;
        return {
            actor,
            item,
            activity,
            spellLevel,
            types: this._extractDamageTypes(rolls),
            isHeal,
            originMsg,
            usageMsg
        };
    }
    /** Proportionally scale rolled damage-type breakdown to match the final applied amount. */
    static _scaleDamageTypes(rolledTypes, applied) {
        const entries = Object.entries(rolledTypes || {}).filter(([, v]) => v > 0);
        const rolled = entries.reduce((s, [, v]) => s + v, 0);
        if (!entries.length || rolled <= 0 || !(applied > 0))
            return { unknown: Math.max(0, applied || 0) };
        const k = applied / rolled;
        const out = {};
        for (const [type, v] of entries)
            out[type] = Math.round(v * k * 10) / 10;
        return out;
    }
    /**
     * Detect midi-qol Undo (`#reverse` / `#all-reverse`), which invokes `dnd5e.preApplyDamage`
     * with `amount = newHP - oldHP` and restores `oldHP`/`oldTempHP` from `flags['midi-qol'].undoDamage`.
     */
    static _detectMidiUndo(targetActor, curHP, curTemp, nextHP, nextTemp, options, source) {
        if (!this._midiActive() || (!options?.midi && !options?.midiUndo))
            return null;
        if (curHP === nextHP && curTemp === nextTemp)
            return null;
        const itemCardUuid = options?.midi?.itemCardUuid ?? null;
        const candidates = [];
        const seenMsg = new Set();
        const pushMsg = (m) => {
            if (m && !seenMsg.has(m)) {
                seenMsg.add(m);
                candidates.push(m);
            }
        };
        pushMsg(source?.originMsg);
        pushMsg(source?.usageMsg);
        const allMessages = Array.isArray(game.messages?.contents)
            ? game.messages.contents
            : [...(game.messages ?? [])];
        for (let i = allMessages.length - 1; i >= Math.max(0, allMessages.length - 30); i--) {
            pushMsg(allMessages[i]);
        }
        for (const msg of candidates) {
            const rawUndo = msg?.flags?.['midi-qol']?.undoDamage ?? foundry.utils.getProperty(msg, 'flags.midi-qol.undoDamage');
            if (!rawUndo)
                continue;
            const list = Array.isArray(rawUndo) ? rawUndo : (typeof rawUndo === 'object' ? Object.values(rawUndo) : []);
            for (const entry of list) {
                if (!entry?.actorUuid)
                    continue;
                const matchesActor = entry.actorUuid === targetActor.uuid
                    || this._resolveStatActor(entry.actorUuid) === targetActor;
                if (!matchesActor)
                    continue;
                const entryCardUuid = entry.options?.midi?.itemCardUuid ?? entry.calcDamageOptions?.midi?.itemCardUuid ?? msg?.flags?.['midi-qol']?.itemCardUuid ?? null;
                if (itemCardUuid && entryCardUuid && itemCardUuid !== entryCardUuid)
                    continue;
                const oldHP = Number(entry.oldHP ?? 0);
                const newHP = Number(entry.newHP ?? 0);
                const oldTemp = Number(entry.oldTempHP ?? 0);
                const newTemp = Number(entry.newTempHP ?? 0);
                if (curHP === newHP && nextHP === oldHP && curTemp === newTemp && nextTemp === oldTemp) {
                    return { oldHP, newHP, oldTemp, newTemp };
                }
            }
        }
        if (options?.midiUndo) {
            return { oldHP: nextHP, newHP: curHP, oldTemp: nextTemp, newTemp: curTemp };
        }
        return null;
    }
    static _preCalcTotals = new Map();
    static _onPreCalculateDamage(actor, damages, options) {
        if (!actor?.uuid || !Array.isArray(damages))
            return;
        if (options?.midiUndo || options?.isUndo || options?.midi?.isUndo)
            return;
        const healingTypes = CONFIG?.DND5E?.healingTypes ?? game.dnd5e?.config?.healingTypes ?? { healing: true, temphp: true };
        const mult = Number.isFinite(options?.multiplier) ? Number(options.multiplier) : 1;
        if (mult <= 0)
            return;
        let preTotal = 0;
        for (const d of damages) {
            if (!d || d.type === 'maximum' || healingTypes[d.type] || d.type === 'midi-none' || d.type === 'none')
                continue;
            const v = Number(d.value ?? 0);
            if (v > 0)
                preTotal += v * mult;
        }
        if (preTotal > 0) {
            this._preCalcTotals.set(actor.uuid, { at: Date.now(), preTotal });
        }
    }
    static _onCalculateDamage(actor, damages, options) {
        if (!actor?.uuid || !Array.isArray(damages))
            return;
        if (options?.midiUndo || options?.isUndo || options?.midi?.isUndo)
            return;
        const healingTypes = CONFIG?.DND5E?.healingTypes ?? game.dnd5e?.config?.healingTypes ?? { healing: true, temphp: true };
        const now = Date.now();
        const pre = this._preCalcTotals.get(actor.uuid);
        this._preCalcTotals.delete(actor.uuid);
        const preTotal = (pre && (now - pre.at) < 1500) ? pre.preTotal : 0;
        const byType = {};
        let postTotal = 0;
        let hadMitigation = false;
        for (const d of damages) {
            if (!d || d.type === 'maximum' || healingTypes[d.type] || d.type === 'midi-none' || d.type === 'none')
                continue;
            if (d.active?.resistance || d.active?.immunity)
                hadMitigation = true;
            const v = Number(d.value ?? 0);
            if (v > 0) {
                const typeKey = d.type || 'unknown';
                byType[typeKey] = Math.round(((byType[typeKey] || 0) + v) * 10) / 10;
                postTotal += v;
            }
        }
        const mitigated = (hadMitigation && preTotal > postTotal)
            ? Math.round((preTotal - postTotal) * 10) / 10
            : 0;
        if (postTotal > 0 || mitigated > 0) {
            this._recentCalcDamage.set(actor.uuid, { at: now, preTotal, postTotal, mitigated, byType });
        }
    }
    static _getActorDisposition(actor) {
        const raw = actor?.token?.disposition ?? actor?.prototypeToken?.disposition;
        const n = Number(raw);
        return (n === 1 || n === -1) ? n : null;
    }
    static _areAllies(actorA, actorB) {
        if (!actorA || !actorB)
            return false;
        const a = this.resolveCanonicalActor(actorA);
        const b = this.resolveCanonicalActor(actorB);
        if (!a || !b || a.uuid === b.uuid)
            return false;
        const sumA = this._getSummonInfo(a)?.summoner ?? null;
        const sumB = this._getSummonInfo(b)?.summoner ?? null;
        const pcA = this.isPartyMember(a) || (sumA ? this.isPartyMember(sumA) : false);
        const pcB = this.isPartyMember(b) || (sumB ? this.isPartyMember(sumB) : false);
        if (pcA && pcB)
            return true;
        if (pcA !== pcB)
            return false;
        const dA = this._getActorDisposition(a);
        const dB = this._getActorDisposition(b);
        return dA !== null && dB !== null && dA === dB;
    }
    static _isBossTarget(actor) {
        if (!actor || actor.type !== 'npc')
            return false;
        const legAct = Number(actor.system?.resources?.legact?.max ?? 0);
        const legRes = Number(actor.system?.resources?.legres?.max ?? 0);
        if (legAct > 0 || legRes > 0)
            return true;
        const cr = Number(actor.system?.details?.cr ?? 0);
        if (!Number.isFinite(cr) || cr <= 0)
            return false;
        const levels = [];
        for (const a of game.actors ?? []) {
            if (this.isPartyMember(a)) {
                const lvl = Number(a.system?.details?.level ?? 0);
                if (lvl > 0)
                    levels.push(lvl);
            }
        }
        const avgLvl = levels.length ? (levels.reduce((s, n) => s + n, 0) / levels.length) : 5;
        return cr >= Math.max(5, avgLvl + 2);
    }
    static _ensureCombatRuntime(combat) {
        const c = combat ?? game.combat ?? null;
        const id = c?.id ?? null;
        if (id && this._combatRuntime.combatId !== id) {
            this._combatRuntime.combatId = id;
            this._combatRuntime.firstBloodClaimed = false;
            this._combatRuntime.turnKills.clear();
            this._combatRuntime.damagersByTarget.clear();
            this._combatRuntime.activeTurnActorUuid = null;
            this._combatRuntime.activeTurnStartMs = 0;
            this._combatRuntime.currentRound = null;
        }
        return c;
    }
    /**
     * Unified damage & healing tracker via `dnd5e.preApplyDamage` (works for both
     * core dnd5e 6.0 and all 5 midi-qol application paths, including manual apply and undo).
     * Records strictly effective HP + TempHP lost for damage (preventing overkill on corpses
     * and missed attacks) and strictly actual HP restored for healing (preventing overheal
     * and pure tempHP inflation), while attributing summon damage/kills to the summoner.
     */
    static _onPreApplyDamage(targetActor, amount, updates, options) {
        if (!targetActor?.uuid)
            return;
        const hp = targetActor.system?.attributes?.hp;
        const curHP = Number(hp?.value ?? 0);
        const curTemp = Number(hp?.temp ?? 0);
        const hasFlatHP = updates && Object.prototype.hasOwnProperty.call(updates, 'system.attributes.hp.value');
        const hasFlatTemp = updates && Object.prototype.hasOwnProperty.call(updates, 'system.attributes.hp.temp');
        const nestedHP = updates ? foundry.utils.getProperty(updates, 'system.attributes.hp.value') : undefined;
        const nestedTemp = updates ? foundry.utils.getProperty(updates, 'system.attributes.hp.temp') : undefined;
        let nextHP;
        let nextTemp;
        if (hasFlatHP || nestedHP !== undefined || hasFlatTemp || nestedTemp !== undefined) {
            nextHP = Number(hasFlatHP ? updates['system.attributes.hp.value'] : (nestedHP ?? curHP));
            nextTemp = Number(hasFlatTemp ? updates['system.attributes.hp.temp'] : (nestedTemp ?? curTemp));
        }
        else if (Number.isFinite(amount) && amount !== 0) {
            if (amount > 0) {
                const dTemp = Math.min(curTemp, amount);
                const dHP = Math.min(curHP, Math.max(0, amount - dTemp));
                nextTemp = curTemp - dTemp;
                nextHP = curHP - dHP;
            }
            else {
                const maxHP = Number(hp?.effectiveMax ?? hp?.max ?? curHP);
                nextTemp = curTemp;
                nextHP = Math.min(maxHP, curHP + Math.abs(amount));
            }
        }
        else {
            return;
        }
        if (!Number.isFinite(nextHP))
            nextHP = curHP;
        if (!Number.isFinite(nextTemp))
            nextTemp = curTemp;
        const source = this._resolveMessageSource(options?.originatingMessage ?? options?.origin ?? null, options);
        const attacker = source?.actor ?? null;
        const item = source?.item ?? null;
        const canonicalTarget = this.resolveCanonicalActor(targetActor) ?? targetActor;
        const canonicalAttacker = attacker ? (this.resolveCanonicalActor(attacker) ?? attacker) : null;
        const isPolymorphTarget = canonicalTarget.uuid !== targetActor.uuid;
        const calc = this._recentCalcDamage.get(targetActor.uuid);
        this._recentCalcDamage.delete(targetActor.uuid);
        const freshCalc = (calc && (Date.now() - calc.at) < 1500) ? calc : null;
        // Handle midi-qol Undo (`#reverse` / `#all-reverse`) so reverting damage/healing
        // rolls back recorded stats instead of logging fake healing or fake damage/downs.
        const undo = this._detectMidiUndo(targetActor, curHP, curTemp, nextHP, nextTemp, options, source);
        if (undo) {
            if (curHP > 0 && nextHP <= 0) {
                this._suppressDownActors.set(targetActor.uuid, Date.now() + 2000);
                this._suppressDownActors.set(canonicalTarget.uuid, Date.now() + 2000);
            }
            const undoneDamage = Math.max(0, undo.oldHP - undo.newHP) + Math.max(0, undo.oldTemp - undo.newTemp);
            const undoneHeal = Math.max(0, undo.newHP - undo.oldHP);
            const undoneTempGain = Math.max(0, undo.newTemp - undo.oldTemp);
            if (undoneDamage > 0) {
                const wasDown = undo.oldHP > 0 && undo.newHP <= 0 && !isPolymorphTarget;
                const scaledTypes = this._scaleDamageTypes(source?.types, undoneDamage);
                this._track(canonicalTarget, 'undoDamage', { amount: undoneDamage, taken: true, down: wasDown, damageTypes: scaledTypes });
                if (canonicalAttacker) {
                    const summonInfo = this._getSummonInfo(canonicalAttacker);
                    const isSelf = canonicalAttacker.uuid === canonicalTarget.uuid;
                    const isFriendlyFire = !isSelf && this._areAllies(canonicalAttacker, canonicalTarget);
                    const killed = (wasDown && !isSelf && !isFriendlyFire) ? 1 : 0;
                    const bossKill = (killed > 0 && this._isBossTarget(targetActor)) ? 1 : 0;
                    const isWeapon = item?.type === 'weapon';
                    this._track(canonicalAttacker, 'undoDamage', {
                        amount: undoneDamage,
                        kills: killed,
                        bossKill,
                        friendlyFire: isFriendlyFire ? undoneDamage : 0,
                        selfDamage: isSelf ? undoneDamage : 0,
                        source: item?.name,
                        sourceType: item?.type,
                        isSpell: item?.type === 'spell',
                        spellLevel: item?.type === 'spell' ? (source?.spellLevel ?? item.system?.level ?? 0) : 0,
                        damageTypes: scaledTypes,
                        weaponItemUuid: isWeapon ? item.uuid : undefined,
                        weaponBaseItem: isWeapon ? (item.system?.type?.baseItem || undefined) : undefined
                    });
                    if (summonInfo?.summoner && summonInfo.summoner.uuid !== canonicalAttacker.uuid) {
                        const sumSelf = summonInfo.summoner.uuid === canonicalTarget.uuid;
                        const sumFriendly = !sumSelf && this._areAllies(summonInfo.summoner, canonicalTarget);
                        const summonerKilled = (wasDown && !sumSelf && !sumFriendly) ? 1 : 0;
                        this._track(summonInfo.summoner, 'undoDamage', {
                            amount: undoneDamage,
                            summonAmount: undoneDamage,
                            kills: summonerKilled,
                            bossKill: (summonerKilled > 0 && this._isBossTarget(targetActor)) ? 1 : 0,
                            source: summonInfo.spellName || undefined,
                            isSpell: Boolean(summonInfo.isSpell && summonInfo.spellName),
                            damageTypes: scaledTypes
                        });
                    }
                }
            }
            else if (undoneHeal > 0 || undoneTempGain > 0) {
                const wasRevive = undo.oldHP <= 0 && undo.newHP > 0 && !isPolymorphTarget;
                this._track(canonicalTarget, 'undoHealing', {
                    amount: undoneHeal,
                    received: true,
                    revived: wasRevive,
                    tempHp: undoneTempGain
                });
                if (canonicalAttacker) {
                    const isSelf = canonicalAttacker.uuid === canonicalTarget.uuid;
                    const summonInfo = this._getSummonInfo(canonicalAttacker);
                    this._track(canonicalAttacker, 'undoHealing', {
                        amount: undoneHeal,
                        given: true,
                        selfHeal: isSelf,
                        allyHeal: !isSelf,
                        revive: wasRevive && !isSelf,
                        tempHp: undoneTempGain
                    });
                    if (summonInfo?.summoner && summonInfo.summoner.uuid !== canonicalAttacker.uuid) {
                        this._track(summonInfo.summoner, 'undoHealing', {
                            amount: undoneHeal,
                            given: true,
                            summonAmount: undoneHeal,
                            tempHp: undoneTempGain
                        });
                    }
                }
            }
            return;
        }
        const hpLost = Math.max(0, curHP - nextHP);
        const tempLost = Math.max(0, curTemp - nextTemp);
        const effectiveDamage = hpLost + tempLost;
        const actualHealed = Math.max(0, nextHP - curHP);
        const tempGained = Math.max(0, nextTemp - curTemp);
        if (effectiveDamage > 0) {
            const isDown = curHP > 0 && nextHP <= 0 && !isPolymorphTarget;
            const survivedOnBrink = !isPolymorphTarget && nextHP >= 1 && nextHP <= 3;
            const hpAfter = (!isPolymorphTarget && nextHP > 0) ? nextHP : undefined;
            if (isDown) {
                const until = Date.now() + 2000;
                this._handledDownActors.set(targetActor.uuid, until);
                this._handledDownActors.set(canonicalTarget.uuid, until);
                this._deathFailsInDown.set(canonicalTarget.uuid, 0);
                this._deathSuccessesInDown.set(canonicalTarget.uuid, 0);
            }
            const scaledTypes = (freshCalc && Object.keys(freshCalc.byType).length)
                ? this._scaleDamageTypes(freshCalc.byType, effectiveDamage)
                : this._scaleDamageTypes(source?.types, effectiveDamage);
            const mitigated = freshCalc?.mitigated || 0;
            const isSelfHit = Boolean(canonicalAttacker && canonicalAttacker.uuid === canonicalTarget.uuid);
            const isFriendlyHit = Boolean(canonicalAttacker && !isSelfHit && this._areAllies(canonicalAttacker, canonicalTarget));
            const enemyAttacker = Boolean(canonicalAttacker && !isSelfHit && !isFriendlyHit);
            const nemesisName = enemyAttacker
                ? String(canonicalAttacker.name || attacker?.name || '').trim().slice(0, 80)
                : '';
            if (isDown && enemyAttacker) {
                let downSet = this._downedBy.get(canonicalTarget.uuid);
                if (!downSet) {
                    downSet = new Set();
                    this._downedBy.set(canonicalTarget.uuid, downSet);
                }
                downSet.add(canonicalAttacker.uuid);
                if (attacker?.uuid && attacker.uuid !== canonicalAttacker.uuid)
                    downSet.add(attacker.uuid);
            }
            if (tempLost > 0) {
                const thp = this._tempHpGivers.get(canonicalTarget.uuid);
                if (thp) {
                    if ((Date.now() - thp.at) > TEMP_HP_GIVER_TTL_MS) {
                        this._tempHpGivers.delete(canonicalTarget.uuid);
                    }
                    else if (thp.giverUuid !== canonicalTarget.uuid) {
                        const absorbed = Math.min(tempLost, thp.amount > 0 ? thp.amount : tempLost);
                        thp.amount = Math.max(0, thp.amount - absorbed);
                        if (nextTemp <= 0 || thp.amount <= 0)
                            this._tempHpGivers.delete(canonicalTarget.uuid);
                        const savedFromDown = !isPolymorphTarget && curHP > 0 && nextHP > 0 && (curHP - effectiveDamage) <= 0;
                        const giverActor = this._resolveStatActor(thp.giverUuid);
                        if (giverActor && absorbed > 0) {
                            this._track(giverActor, 'synergy', {
                                tempHpAbsorbed: absorbed,
                                tempHpSaves: savedFromDown ? 1 : 0,
                                partnerUuid: canonicalTarget.uuid
                            });
                        }
                    }
                }
            }
            this._track(canonicalTarget, 'damage', {
                amount: effectiveDamage,
                taken: true,
                down: isDown,
                survivedOnBrink,
                hpAfter,
                nemesisName: nemesisName || undefined,
                mitigated,
                damageTypes: scaledTypes
            });
            if (canonicalAttacker) {
                const summonInfo = this._getSummonInfo(canonicalAttacker);
                const isSelf = isSelfHit;
                const isFriendlyFire = isFriendlyHit;
                const killed = (curHP > 0 && nextHP <= 0 && !isSelf && !isFriendlyFire && !isPolymorphTarget) ? 1 : 0;
                const bossKill = (killed > 0 && this._isBossTarget(targetActor)) ? 1 : 0;
                const rawApplied = (Number.isFinite(amount) && amount > 0) ? Number(amount) : effectiveDamage;
                const overkill = (curHP > 0 && nextHP <= 0 && rawApplied > effectiveDamage)
                    ? Math.round((rawApplied - effectiveDamage) * 10) / 10
                    : 0;
                const isWeapon = item?.type === 'weapon';
                // Credit clutch advantage damage if this attack hit ONLY thanks to an ally's advantage
                if (!isSelf && !isFriendlyFire) {
                    const advCtx = this._clutchAdvContext.get(canonicalAttacker.uuid);
                    if (advCtx) {
                        const freshAdv = (Date.now() - advCtx.at) <= CLUTCH_ADV_TTL_MS;
                        const targetMatches = !advCtx.targetUuid || advCtx.targetUuid === targetActor.uuid || advCtx.targetUuid === canonicalTarget.uuid;
                        if (!freshAdv) {
                            this._clutchAdvContext.delete(canonicalAttacker.uuid);
                        }
                        else if (targetMatches) {
                            this._clutchAdvContext.delete(canonicalAttacker.uuid);
                            const giverActor = this._resolveStatActor(advCtx.giverUuid);
                            if (giverActor && giverActor.uuid !== canonicalAttacker.uuid) {
                                this._track(giverActor, 'synergy', {
                                    clutchAdvDamage: effectiveDamage,
                                    partnerUuid: canonicalAttacker.uuid
                                });
                            }
                        }
                    }
                }
                // Vendetta check: attacker was previously downed by this exact enemy, then rose and killed them
                let vendetta = false;
                const killedEnemyName = killed > 0
                    ? String(targetActor.name || canonicalTarget.name || '').trim().slice(0, 80)
                    : '';
                if (killed > 0) {
                    const downSet = this._downedBy.get(canonicalAttacker.uuid);
                    if (downSet && (downSet.has(canonicalTarget.uuid) || downSet.has(targetActor.uuid))) {
                        vendetta = true;
                        downSet.delete(canonicalTarget.uuid);
                        downSet.delete(targetActor.uuid);
                    }
                }
                let firstBlood = false;
                let multiKill = false;
                const combat = this._ensureCombatRuntime();
                if (combat?.started && !isSelf && !isFriendlyFire) {
                    let damagers = this._combatRuntime.damagersByTarget.get(targetActor.uuid);
                    if (!damagers) {
                        damagers = new Set();
                        this._combatRuntime.damagersByTarget.set(targetActor.uuid, damagers);
                    }
                    damagers.add(canonicalAttacker.uuid);
                    if (summonInfo?.summoner)
                        damagers.add(summonInfo.summoner.uuid);
                    if (killed > 0) {
                        if (!this._combatRuntime.firstBloodClaimed) {
                            this._combatRuntime.firstBloodClaimed = true;
                            firstBlood = true;
                        }
                        const turnKey = `${combat.id}:${combat.round ?? 0}:${combat.turn ?? 0}:${canonicalAttacker.uuid}`;
                        const turnCount = (this._combatRuntime.turnKills.get(turnKey) || 0) + 1;
                        this._combatRuntime.turnKills.set(turnKey, turnCount);
                        if (turnCount === 2)
                            multiKill = true;
                        const killerPc = this.isPartyMember(canonicalAttacker)
                            ? canonicalAttacker
                            : (summonInfo?.summoner && this.isPartyMember(summonInfo.summoner) ? summonInfo.summoner : null);
                        const seenCombo = new Set();
                        for (const otherUuid of damagers) {
                            if (otherUuid === canonicalAttacker.uuid)
                                continue;
                            if (summonInfo?.summoner && otherUuid === summonInfo.summoner.uuid)
                                continue;
                            const otherActor = this._resolveStatActor(otherUuid);
                            if (otherActor) {
                                this._track(otherActor, 'assist', {});
                                const otherCanonical = this.resolveCanonicalActor(otherActor) ?? otherActor;
                                if (killerPc && otherCanonical.uuid !== killerPc.uuid && this.isPartyMember(otherCanonical) && !seenCombo.has(otherCanonical.uuid)) {
                                    seenCombo.add(otherCanonical.uuid);
                                    this._track(killerPc, 'synergy', { pairComboKills: 1, partnerUuid: otherCanonical.uuid });
                                    this._track(otherCanonical, 'synergy', { pairComboKills: 1, partnerUuid: killerPc.uuid });
                                }
                            }
                        }
                        this._combatRuntime.damagersByTarget.delete(targetActor.uuid);
                    }
                }
                this._track(canonicalAttacker, 'damage', {
                    amount: effectiveDamage,
                    kills: killed,
                    bossKill,
                    firstBlood,
                    multiKill,
                    vendetta,
                    killedEnemyName: killedEnemyName || undefined,
                    overkill,
                    friendlyFire: isFriendlyFire ? effectiveDamage : 0,
                    selfDamage: isSelf ? effectiveDamage : 0,
                    source: item?.name,
                    sourceType: item?.type,
                    isSpell: item?.type === 'spell',
                    spellLevel: item?.type === 'spell' ? (source?.spellLevel ?? item.system?.level ?? 0) : 0,
                    damageTypes: scaledTypes,
                    summonerId: summonInfo?.summoner?.uuid,
                    weaponItemUuid: isWeapon ? item.uuid : undefined,
                    weaponBaseItem: isWeapon ? (item.system?.type?.baseItem || undefined) : undefined
                });
                if (summonInfo?.summoner && summonInfo.summoner.uuid !== canonicalAttacker.uuid) {
                    const sumSelf = summonInfo.summoner.uuid === canonicalTarget.uuid;
                    const sumFriendly = !sumSelf && this._areAllies(summonInfo.summoner, canonicalTarget);
                    const summonerKilled = (curHP > 0 && nextHP <= 0 && !sumSelf && !sumFriendly && !isPolymorphTarget) ? 1 : 0;
                    this._track(summonInfo.summoner, 'damage', {
                        amount: effectiveDamage,
                        summonAmount: effectiveDamage,
                        kills: summonerKilled,
                        bossKill: (summonerKilled > 0 && this._isBossTarget(targetActor)) ? 1 : 0,
                        firstBlood,
                        killedEnemyName: summonerKilled > 0 ? (killedEnemyName || undefined) : undefined,
                        overkill,
                        source: summonInfo.spellName || undefined,
                        sourceType: summonInfo.isSpell ? 'spell' : undefined,
                        isSpell: Boolean(summonInfo.isSpell && summonInfo.spellName),
                        spellLevel: summonInfo.isSpell ? (summonInfo.spellLevel ?? 0) : 0,
                        damageTypes: scaledTypes
                    });
                }
            }
        }
        else if (freshCalc?.mitigated > 0) {
            // Complete immunity prevented all HP loss — still credit mitigated damage!
            this._track(canonicalTarget, 'damage', {
                amount: 0,
                taken: true,
                mitigated: freshCalc.mitigated
            });
        }
        else {
            const hasDamageSource = Boolean(item || Object.keys(source?.types || {}).length);
            const isInvertedDamageCard = Number(options?.multiplier) < 0 && !source?.isHeal && hasDamageSource;
            const rawHeal = (Number.isFinite(amount) && amount < 0 && !isInvertedDamageCard) ? Math.abs(Number(amount)) : 0;
            const overheal = (rawHeal > actualHealed) ? Math.round((rawHeal - actualHealed) * 10) / 10 : 0;
            const isRevive = actualHealed > 0 && curHP <= 0 && nextHP > 0 && !isPolymorphTarget;
            let survivedTwoDeathFails = false;
            if (isRevive) {
                const actorFails = Number(targetActor.system?.attributes?.death?.failure ?? canonicalTarget.system?.attributes?.death?.failure ?? 0);
                const trackedFails = this._deathFailsInDown.get(canonicalTarget.uuid) || 0;
                if (Math.max(actorFails, trackedFails) >= 2) {
                    survivedTwoDeathFails = true;
                }
                this._deathFailsInDown.delete(canonicalTarget.uuid);
                this._deathSuccessesInDown.delete(canonicalTarget.uuid);
            }
            if (actualHealed > 0 || tempGained > 0) {
                this._track(canonicalTarget, 'healing', {
                    amount: actualHealed,
                    received: true,
                    revived: isRevive,
                    survivedTwoDeathFails,
                    tempHp: tempGained
                });
            }
            if (canonicalAttacker && !isInvertedDamageCard && (actualHealed > 0 || tempGained > 0 || overheal > 0)) {
                const isSelf = canonicalAttacker.uuid === canonicalTarget.uuid;
                const summonInfo = this._getSummonInfo(canonicalAttacker);
                if (tempGained > 0) {
                    const tempDonor = (summonInfo?.summoner && summonInfo.summoner.uuid !== canonicalTarget.uuid)
                        ? summonInfo.summoner
                        : canonicalAttacker;
                    if (tempDonor.uuid === canonicalTarget.uuid) {
                        this._tempHpGivers.delete(canonicalTarget.uuid);
                    }
                    else if (this.isPartyMember(tempDonor)) {
                        this._tempHpGivers.set(canonicalTarget.uuid, {
                            giverUuid: tempDonor.uuid,
                            amount: tempGained,
                            at: Date.now()
                        });
                    }
                }
                this._track(canonicalAttacker, 'healing', {
                    amount: actualHealed,
                    given: true,
                    selfHeal: isSelf,
                    allyHeal: !isSelf,
                    revive: isRevive && !isSelf,
                    overheal,
                    tempHp: tempGained,
                    summonerId: summonInfo?.summoner?.uuid,
                    partnerUuid: !isSelf ? canonicalTarget.uuid : undefined
                });
                if (summonInfo?.summoner && summonInfo.summoner.uuid !== canonicalAttacker.uuid) {
                    const sumIsSelf = summonInfo.summoner.uuid === canonicalTarget.uuid;
                    this._track(summonInfo.summoner, 'healing', {
                        amount: actualHealed,
                        given: true,
                        summonAmount: actualHealed,
                        selfHeal: sumIsSelf,
                        allyHeal: !sumIsSelf,
                        revive: isRevive && !sumIsSelf,
                        overheal,
                        tempHp: tempGained,
                        partnerUuid: !sumIsSelf ? canonicalTarget.uuid : undefined
                    });
                }
            }
        }
    }
    static _onAbilityCheck(rolls, data) {
        const actor = data?.subject;
        if (!actor || !rolls?.length)
            return;
        const d20Info = this._getD20(rolls);
        const roll = rolls[0];
        const total = roll?.total ?? 0;
        const dc = roll?.options?.target ?? null;
        const ability = data?.ability || 'unknown';
        const synKarma = this._evaluateRollSynergy({
            actor,
            roll,
            d20Info,
            total,
            targetNumber: dc,
            rollKind: 'check',
            ability
        });
        this._track(actor, 'abilityCheck', {
            ability,
            dieResult: d20Info.result,
            total,
            clutchSuccess: dc != null && total === dc,
            nearFail: dc != null && total === dc - 1,
            nat20: d20Info.hasNat20, nat1: d20Info.hasNat1,
            advantage: d20Info.advantage, disadvantage: d20Info.disadvantage,
            doubleNat20: d20Info.doubleNat20, doubleNat1: d20Info.doubleNat1,
            stolenCrit: d20Info.stolenCrit, disadvCrit: d20Info.disadvCrit,
            advTurnedMissToHit: synKarma.advTurnedMissToHit,
            disadvTurnedHitToMiss: synKarma.disadvTurnedHitToMiss
        });
    }
    /**
     * Actors currently prompting a concentration saving throw (timestamped).
     * Marked in preRoll hooks and consumed in rollSavingThrow; on dnd5e 4.x+,
     * tracking is handled by the dedicated dnd5e.rollConcentrationV2 hook instead.
     */
    static _pendingConcentration = new Map();
    static _hasConcentrationHook() {
        return Number(String(game.system?.version || '0').split('.')[0]) >= 4;
    }
    static _onPreRollSavingThrow(config, dialog, message) {
        const key = config?.subject?.uuid ?? config?.subject?.id;
        if (!key)
            return;
        if (config?.hookNames?.includes('concentration') || config?.isConcentration) {
            this._pendingConcentration.set(key, Date.now());
        }
        else {
            this._pendingConcentration.delete(key);
        }
    }
    static _saveData(rolls, data, actor = null, rollKind = 'save') {
        const d20Info = this._getD20(rolls);
        const roll = rolls[0];
        const total = roll?.total ?? 0;
        const dc = (roll?.options?.saveDC ?? roll?.options?.target ?? null);
        const ability = data?.ability || 'unknown';
        const synKarma = actor
            ? this._evaluateRollSynergy({
                actor,
                roll,
                d20Info,
                total,
                targetNumber: dc,
                rollKind,
                ability
            })
            : { advTurnedMissToHit: false, disadvTurnedHitToMiss: false };
        return {
            ability,
            dieResult: d20Info.result,
            total,
            success: dc != null ? total >= dc : undefined,
            clutchSuccess: dc != null && total === dc,
            nearFail: dc != null && total === dc - 1,
            dc,
            nat20: d20Info.hasNat20, nat1: d20Info.hasNat1,
            advantage: d20Info.advantage, disadvantage: d20Info.disadvantage,
            doubleNat20: d20Info.doubleNat20, doubleNat1: d20Info.doubleNat1,
            stolenCrit: d20Info.stolenCrit, disadvCrit: d20Info.disadvCrit,
            advTurnedMissToHit: synKarma.advTurnedMissToHit,
            disadvTurnedHitToMiss: synKarma.disadvTurnedHitToMiss
        };
    }
    static _onSavingThrow(rolls, data) {
        const actor = data?.subject;
        if (!actor || !rolls?.length)
            return;
        const concKey = actor.uuid ?? actor.id;
        const isExplicitConc = rolls[0]?.options?.isConcentration === true || data?.isConcentration === true;
        if (isExplicitConc) {
            this._pendingConcentration.delete(concKey);
            if (this._hasConcentrationHook())
                return;
            this._track(actor, 'concentration', this._saveData(rolls, data, actor, 'concentration'));
            return;
        }
        // Only fall back to _pendingConcentration when the roll doesn't carry explicit
        // isConcentration flag (e.g. legacy dnd5e or custom hooks), so a cancelled
        // concentration dialog never swallows a subsequent regular saving throw.
        const marked = this._pendingConcentration.get(concKey);
        if (marked && rolls[0]?.options?.isConcentration === undefined) {
            this._pendingConcentration.delete(concKey);
            const isFresh = (Date.now() - marked) < 30000;
            if (isFresh && !data?.ability) {
                if (this._hasConcentrationHook())
                    return;
                this._track(actor, 'concentration', this._saveData(rolls, data, actor, 'concentration'));
                return;
            }
        }
        // Death saving throws carry no ability and are already handled by postRollDeathSave
        if (!data?.ability)
            return;
        this._track(actor, 'save', this._saveData(rolls, data, actor, 'save'));
    }
    static _onConcentrationRoll(rolls, data) {
        const actor = data?.subject;
        if (!actor || !rolls?.length)
            return;
        this._pendingConcentration.delete(actor.uuid ?? actor.id);
        const d20Info = this._getD20(rolls);
        const roll = rolls[0];
        const total = roll?.total ?? 0;
        const dc = roll?.options?.target ?? 10;
        const ability = data?.ability || actor.system?.attributes?.concentration?.ability || 'unknown';
        const synKarma = this._evaluateRollSynergy({
            actor,
            roll,
            d20Info,
            total,
            targetNumber: dc,
            rollKind: 'concentration',
            ability
        });
        this._track(actor, 'concentration', {
            ability,
            dieResult: d20Info.result,
            total,
            success: total >= dc,
            clutchSuccess: total === dc,
            nearFail: total === dc - 1,
            dc,
            nat20: d20Info.hasNat20, nat1: d20Info.hasNat1,
            advantage: d20Info.advantage, disadvantage: d20Info.disadvantage,
            doubleNat20: d20Info.doubleNat20, doubleNat1: d20Info.doubleNat1,
            stolenCrit: d20Info.stolenCrit, disadvCrit: d20Info.disadvCrit,
            advTurnedMissToHit: synKarma.advTurnedMissToHit,
            disadvTurnedHitToMiss: synKarma.disadvTurnedHitToMiss
        });
    }
    static _onBeginConcentrating(actor) {
        if (!actor?.uuid)
            return;
        this._track(actor, 'concentrationEvent', { started: true });
    }
    static _onSkillCheck(rolls, data) {
        const actor = data?.subject;
        if (!actor || !rolls?.length)
            return;
        const d20Info = this._getD20(rolls);
        const roll = rolls[0];
        const total = roll?.total ?? 0;
        const dc = roll?.options?.target ?? null;
        const key = data?.skill || data?.tool || 'unknown';
        const cat = data?.tool ? 'tool' : 'skill';
        const synKarma = this._evaluateRollSynergy({
            actor,
            roll,
            d20Info,
            total,
            targetNumber: dc,
            rollKind: 'check',
            ability: data?.ability,
            skill: cat === 'skill' ? key : undefined
        });
        this._track(actor, cat, {
            [cat === 'tool' ? 'tool' : 'skill']: key,
            dieResult: d20Info.result,
            total,
            clutchSuccess: dc != null && total === dc,
            nearFail: dc != null && total === dc - 1,
            nat20: d20Info.hasNat20, nat1: d20Info.hasNat1,
            advantage: d20Info.advantage, disadvantage: d20Info.disadvantage,
            doubleNat20: d20Info.doubleNat20, doubleNat1: d20Info.doubleNat1,
            stolenCrit: d20Info.stolenCrit, disadvCrit: d20Info.disadvCrit,
            advTurnedMissToHit: synKarma.advTurnedMissToHit,
            disadvTurnedHitToMiss: synKarma.disadvTurnedHitToMiss
        });
    }
    static _onDeathSave(rolls, data) {
        const actor = data?.subject;
        if (!actor || !rolls?.length)
            return;
        const canonical = this.resolveCanonicalActor(actor) ?? actor;
        const d20Info = this._getD20(rolls);
        const roll = rolls[0];
        const total = roll?.total ?? 0;
        const target = roll?.options?.target ?? 10;
        const success = d20Info.hasNat1
            ? false
            : d20Info.hasNat20
                ? true
                : (typeof roll?.isSuccess === 'boolean' ? roll.isSuccess : total >= target);
        const synKarma = this._evaluateRollSynergy({
            actor,
            roll,
            d20Info,
            total,
            targetNumber: target,
            rollKind: 'deathSave'
        });
        const actorFails = Number(actor.system?.attributes?.death?.failure ?? 0);
        const actorSuccs = Number(actor.system?.attributes?.death?.success ?? 0);
        let trackedFails = Math.max(actorFails, this._deathFailsInDown.get(canonical.uuid) || 0);
        let survivedTwoDeathFails = false;
        if (!success) {
            const nextFails = Math.max(actorFails, (this._deathFailsInDown.get(canonical.uuid) || 0) + (d20Info.hasNat1 ? 2 : 1));
            this._deathFailsInDown.set(canonical.uuid, nextFails);
        }
        else if (d20Info.hasNat20) {
            if (trackedFails >= 2)
                survivedTwoDeathFails = true;
            this._deathFailsInDown.delete(canonical.uuid);
            this._deathSuccessesInDown.delete(canonical.uuid);
        }
        else {
            const nextSuccs = Math.max(actorSuccs, (this._deathSuccessesInDown.get(canonical.uuid) || 0) + 1);
            this._deathSuccessesInDown.set(canonical.uuid, nextSuccs);
            if (nextSuccs >= 3) {
                if (trackedFails >= 2)
                    survivedTwoDeathFails = true;
                this._deathFailsInDown.delete(canonical.uuid);
                this._deathSuccessesInDown.delete(canonical.uuid);
            }
        }
        this._track(actor, 'deathSave', {
            dieResult: d20Info.result,
            total,
            success,
            survivedTwoDeathFails,
            clutchSuccess: !d20Info.hasNat1 && !d20Info.hasNat20 && total === target,
            nearFail: !d20Info.hasNat1 && !d20Info.hasNat20 && total === target - 1,
            nat20: d20Info.hasNat20, nat1: d20Info.hasNat1,
            advantage: d20Info.advantage, disadvantage: d20Info.disadvantage,
            doubleNat20: d20Info.doubleNat20, doubleNat1: d20Info.doubleNat1,
            stolenCrit: d20Info.stolenCrit, disadvCrit: d20Info.disadvCrit,
            advTurnedMissToHit: synKarma.advTurnedMissToHit,
            disadvTurnedHitToMiss: synKarma.disadvTurnedHitToMiss
        });
    }
    /**
     * Track spell casts and action economy via dnd5e 5.x/6.x:
     * dnd5e.postUseActivity(activity, usageConfig, results).
     */
    static _onPostUseActivity(activity, usageConfig, results) {
        const item = activity?.item;
        const actor = activity?.actor;
        if (!actor?.id || !item?.name)
            return;
        const msg = results?.message ?? (Array.isArray(results?.messages) ? results.messages[0] : null);
        const msgId = msg?.id ?? null;
        // 1. Spell cast tracking
        const isSpellUse = (item.type === 'spell' || activity?.type === 'cast')
            && !(activity?.type === 'cast' && item.type !== 'spell' && activity.cachedSpell?.type === 'spell');
        if (isSpellUse) {
            let dup = false;
            if (msgId) {
                const dedupKey = `${actor.uuid}:${item.uuid ?? item.name}:${msgId}`;
                if (this._seenSpellUses.has(dedupKey))
                    dup = true;
                else {
                    this._seenSpellUses.add(dedupKey);
                    if (this._seenSpellUses.size > 500)
                        this._seenSpellUses.clear();
                }
            }
            if (!dup) {
                const baseLevel = item.type === 'spell' ? Number(item.system?.level ?? 0) : 0;
                const spellLevel = Number(msg?.system?.level
                    ?? msg?.flags?.dnd5e?.use?.spellLevel
                    ?? baseLevel);
                const upcast = baseLevel > 0 && spellLevel > baseLevel;
                const school = typeof item.system?.school === 'string' ? item.system.school : '';
                this._track(actor, 'spellCast', {
                    name: item.name,
                    spellLevel,
                    upcast,
                    school
                });
            }
        }
        // 2. Action economy & item usage tracking (strictly by system.type / activation.type)
        const actKey = msgId ? `${actor.uuid}:${item.uuid ?? item.id}:${msgId}` : null;
        if (actKey) {
            if (this._seenActivityUses.has(actKey))
                return;
            this._seenActivityUses.add(actKey);
            if (this._seenActivityUses.size > 500)
                this._seenActivityUses.clear();
        }
        const activationType = String(activity?.activation?.type ?? item.system?.activation?.type ?? '').toLowerCase();
        const isReaction = activationType === 'reaction';
        const isBonus = activationType === 'bonus';
        const isConsumable = item.type === 'consumable';
        const consSubtype = isConsumable ? String(item.system?.type?.value ?? '').toLowerCase() : '';
        const isPotion = isConsumable && consSubtype === 'potion';
        const isScroll = isConsumable && consSubtype === 'scroll';
        const isFeature = item.type === 'feat';
        if (isReaction || isBonus || isConsumable || isFeature) {
            this._track(actor, 'action', {
                reaction: isReaction,
                bonusAction: isBonus,
                consumable: isConsumable,
                potion: isPotion,
                scroll: isScroll,
                feature: isFeature
            });
        }
    }
    // ── combat, initiative, movement, rests, conditions, finishers ──
    static _onRollInitiative(actor, combatants) {
        if (!actor?.uuid)
            return;
        const list = Array.isArray(combatants) ? combatants : [];
        const target = list.find(c => Number.isFinite(c?.initiative)) ?? list[0] ?? null;
        const total = Number(target?.initiative);
        if (!Number.isFinite(total))
            return;
        const combatId = target?.parent?.id ?? game.combat?.id ?? 'nocombat';
        const key = `${combatId}:${target?.id ?? actor.uuid}`;
        if (this._seenInitKeys.has(key))
            return;
        this._seenInitKeys.add(key);
        if (this._seenInitKeys.size > 500)
            this._seenInitKeys.clear();
        this._track(actor, 'initiative', { total });
    }
    static _onCombatStart(combat) {
        if (!this._isAggregator() || !combat?.id)
            return;
        this._ensureCombatRuntime(combat);
        const cb = this._ensureCombatBucket(combat, true);
        const combatants = [...(combat.combatants ?? [])];
        const scored = [];
        const seenJoined = new Set();
        const seenInitInCombat = new Set();
        for (const c of combatants) {
            const actor = this.resolveCanonicalActor(c?.actor);
            if (!actor?.uuid)
                continue;
            const joinKey = `${combat.id}:${actor.uuid}`;
            if (!seenJoined.has(actor.uuid) && !this._combatRuntime.joinedCombats.has(joinKey)) {
                seenJoined.add(actor.uuid);
                this._combatRuntime.joinedCombats.add(joinKey);
                this._track(actor, 'combatJoin', {});
            }
            if (Number.isFinite(c.initiative)) {
                const initVal = Number(c.initiative);
                scored.push({ actor, init: initVal });
                // Initiatives rolled while preparing combat (before `combat.started`) were recorded in
                // session/lifetime but not in the fresh `lastCombat` bucket; mirror them here without double-counting.
                if (cb && !seenInitInCombat.has(actor.uuid)) {
                    seenInitInCombat.add(actor.uuid);
                    cb.byActor[actor.uuid] ??= this._freshActorData();
                    if (!(cb.byActor[actor.uuid].combat?.initiative?.total > 0)) {
                        this._apply(cb.byActor[actor.uuid], 'initiative', { total: initVal, _actorId: actor.uuid });
                    }
                }
            }
        }
        if (scored.length >= 2) {
            const maxInit = Math.max(...scored.map(s => s.init));
            const minInit = Math.min(...scored.map(s => s.init));
            if (maxInit > minInit) {
                const firstDone = new Set();
                const lastDone = new Set();
                for (const s of scored) {
                    if (s.init === maxInit && !firstDone.has(s.actor.uuid)) {
                        firstDone.add(s.actor.uuid);
                        this._track(s.actor, 'initiative', { first: true });
                    }
                    else if (s.init === minInit && !lastDone.has(s.actor.uuid)) {
                        lastDone.add(s.actor.uuid);
                        this._track(s.actor, 'initiative', { last: true });
                    }
                }
            }
        }
        const curActor = this.resolveCanonicalActor(combat.combatant?.actor);
        this._combatRuntime.activeTurnActorUuid = curActor?.uuid ?? null;
        this._combatRuntime.activeTurnStartMs = Date.now();
    }
    static _onCombatTurnChange(combat) {
        if (!this._isAggregator() || !combat?.id)
            return;
        this._ensureCombatRuntime(combat);
        const now = Date.now();
        const prevUuid = this._combatRuntime.activeTurnActorUuid;
        const prevStart = this._combatRuntime.activeTurnStartMs;
        if (prevUuid && prevStart > 0) {
            const elapsed = Math.min(MAX_TURN_TIME_MS, Math.max(0, now - prevStart));
            const prevActor = this._resolveStatActor(prevUuid);
            if (prevActor) {
                this._track(prevActor, 'combatTurn', { turnTimeMs: elapsed });
            }
        }
        const nextActor = this.resolveCanonicalActor(combat.combatant?.actor);
        this._combatRuntime.activeTurnActorUuid = nextActor?.uuid ?? null;
        this._combatRuntime.activeTurnStartMs = now;
    }
    static _onCombatEnd(combat) {
        if (this._isAggregator() && combat?.id && this._combatRuntime.combatId === combat.id) {
            const prevUuid = this._combatRuntime.activeTurnActorUuid;
            const prevStart = this._combatRuntime.activeTurnStartMs;
            if (prevUuid && prevStart > 0) {
                const elapsed = Math.min(MAX_TURN_TIME_MS, Math.max(0, Date.now() - prevStart));
                const prevActor = this._resolveStatActor(prevUuid);
                if (prevActor)
                    this._track(prevActor, 'combatTurn', { turnTimeMs: elapsed });
            }
            this._combatRuntime.activeTurnActorUuid = null;
            this._combatRuntime.activeTurnStartMs = 0;
            this._combatRuntime.damagersByTarget.clear();
            this._combatRuntime.turnKills.clear();
            this._combatRuntime.currentRound = null;
        }
        if (this._isAggregator() && this._store?.lastCombat && (!combat?.id || String(this._store.lastCombat.combatId) === String(combat.id))) {
            this._store.lastCombat.active = false;
            this._store.lastCombat.endedAt = Date.now();
            this._scheduleSave();
        }
        this._flushFlags();
    }
    static _preTokenPos = new Map();
    static _onPreUpdateToken(tokenDoc, changes, options) {
        if (!this._isAggregator())
            return;
        if (!game.combat?.started)
            return;
        if (changes?.x === undefined && changes?.y === undefined)
            return;
        if (options?.teleport || options?.isUndo || options?.action === 'teleport')
            return;
        if (tokenDoc?.id) {
            this._preTokenPos.set(tokenDoc.id, { x: Number(tokenDoc.x ?? 0), y: Number(tokenDoc.y ?? 0) });
        }
    }
    static _onUpdateTokenMove(tokenDoc, changes, options) {
        if (!this._isAggregator())
            return;
        if (!game.combat?.started)
            return;
        if (changes?.x === undefined && changes?.y === undefined)
            return;
        if (options?.teleport || options?.isUndo || options?.action === 'teleport') {
            if (tokenDoc?.id)
                this._preTokenPos.delete(tokenDoc.id);
            return;
        }
        const prev = tokenDoc?.id ? this._preTokenPos.get(tokenDoc.id) : null;
        if (tokenDoc?.id)
            this._preTokenPos.delete(tokenDoc.id);
        if (!prev)
            return;
        const nextX = Number(tokenDoc.x ?? prev.x);
        const nextY = Number(tokenDoc.y ?? prev.y);
        const dx = nextX - prev.x;
        const dy = nextY - prev.y;
        const pxDist = Math.hypot(dx, dy);
        if (pxDist < 1)
            return;
        let gridDist = 0;
        try {
            if (typeof canvas?.grid?.measurePath === 'function') {
                const measured = canvas.grid.measurePath([prev, { x: nextX, y: nextY }]);
                gridDist = Number(measured?.distance ?? 0);
            }
        }
        catch {
            gridDist = 0;
        }
        if (!(gridDist > 0)) {
            const gridSize = Number(tokenDoc.parent?.grid?.size ?? canvas?.grid?.size ?? 100) || 100;
            const gridScale = Number(tokenDoc.parent?.grid?.distance ?? canvas?.grid?.distance ?? 5) || 5;
            gridDist = (pxDist / gridSize) * gridScale;
        }
        if (gridDist >= 0.5 && gridDist <= 500 && tokenDoc.actor) {
            this._track(tokenDoc.actor, 'combatMove', { distance: Math.round(gridDist * 10) / 10 });
        }
    }
    static _onRestCompleted(actor, result, config) {
        if (!actor?.uuid)
            return;
        const isLong = result?.longRest === true || config?.type === 'long';
        this._track(actor, 'action', {
            longRest: isLong,
            shortRest: !isLong
        });
    }
    static _onRollHitDie(rolls, data) {
        const actor = data?.subject;
        if (!actor?.uuid || !rolls?.length)
            return;
        this._track(actor, 'action', { hitDie: true, count: rolls.length });
    }
    static _onCreateActiveEffect(effect) {
        if (!this._isAggregator() || !effect)
            return;
        const targetActor = (effect.parent instanceof Actor) ? effect.parent : null;
        if (!targetActor?.uuid || effect.disabled || effect.isSuppressed)
            return;
        const rawStatuses = effect.statuses ? [...effect.statuses] : [];
        const negStatuses = rawStatuses.filter(s => NEGATIVE_STATUSES.has(s));
        const hasOnlyIgnored = rawStatuses.length > 0 && rawStatuses.every(s => IGNORED_STATUSES.has(s));
        const sourceInfo = effect.origin ? this._resolveDocAndActorFromOrigin(effect.origin) : { actor: null };
        const sourceActor = sourceInfo?.actor ? this.resolveCanonicalActor(sourceInfo.actor) : null;
        const canonicalTarget = this.resolveCanonicalActor(targetActor) ?? targetActor;
        if (negStatuses.length > 0) {
            for (const status of negStatuses) {
                this._track(canonicalTarget, 'condition', { status, inflicted: false });
                if (sourceActor && sourceActor.uuid !== canonicalTarget.uuid) {
                    this._track(sourceActor, 'condition', { status, inflicted: true });
                }
            }
        }
        else if (!hasOnlyIgnored && sourceActor && sourceActor.uuid !== canonicalTarget.uuid) {
            if (this._areAllies(sourceActor, canonicalTarget)) {
                this._track(sourceActor, 'condition', { buffGiven: true, partnerUuid: canonicalTarget.uuid });
            }
        }
    }
    /**
     * Public hook point for Showstopper finishers (`finisher-effect.mts`):
     * credits the attacker's canonical actor with `combat.finishers`.
     * Guarded by `_isAggregator()` because `finisher-effect.mts` runs on every
     * GM client after `showFinisher:*` broadcast, preventing double-counts with 2+ GMs.
     */
    static recordFinisher(attackerRef, _targetRef, _finisherId) {
        if (!this._isAggregator() || !attackerRef)
            return;
        const actor = this.resolveCanonicalActor(attackerRef);
        if (!actor?.uuid)
            return;
        this._track(actor, 'finisher', {});
    }
    // ── downs detection ───────────────────────────
    static _onPreUpdateActor(document, changes, options, userId) {
        // preUpdateActor fires on all clients — count only on the client that
        // initiated the update.
        if (userId && userId !== game.user.id)
            return;
        if (options?.midiUndo || options?.isUndo || options?.midi?.isUndo)
            return;
        const now = Date.now();
        const canonical = this.resolveCanonicalActor(document);
        // Dropping to 0 HP while polymorphed/wildshaped reverts form rather than downing the hero.
        if (canonical && document?.uuid && canonical.uuid !== document.uuid)
            return;
        if (document?.uuid) {
            const supUntil = this._suppressDownActors.get(document.uuid);
            if (supUntil) {
                this._suppressDownActors.delete(document.uuid);
                if (now < supUntil)
                    return;
            }
            const handledUntil = this._handledDownActors.get(document.uuid);
            if (handledUntil) {
                this._handledDownActors.delete(document.uuid);
                if (now < handledUntil)
                    return;
            }
        }
        const newHp = foundry.utils.getProperty(changes, 'system.attributes.hp.value');
        if (!Number.isFinite(newHp))
            return;
        const oldHp = document.system?.attributes?.hp?.value;
        if (!Number.isFinite(oldHp))
            return;
        if (oldHp > 0 && newHp <= 0) {
            if (canonical?.uuid) {
                this._deathFailsInDown.set(canonical.uuid, 0);
                this._deathSuccessesInDown.set(canonical.uuid, 0);
            }
            this._track(document, 'damage', { amount: 0, taken: true, down: true });
        }
    }
    // ── hook registration ──────────────────────────
    static _registerHooks() {
        Hooks.on('dnd5e.rollAttackV2', (r, d) => this._onAttackRoll(r, d));
        Hooks.on('midi-qol.AttackRollComplete', (wf) => this._onMidiAttackComplete(wf));
        Hooks.on('preCreateChatMessage', (m, o, u) => this._onPreCreateChatMessage(m, o, u));
        Hooks.on('dnd5e.preCalculateDamage', (a, dmgs, o) => this._onPreCalculateDamage(a, dmgs, o));
        Hooks.on('dnd5e.calculateDamage', (a, dmgs, o) => this._onCalculateDamage(a, dmgs, o));
        Hooks.on('dnd5e.preApplyDamage', (a, am, u, o) => this._onPreApplyDamage(a, am, u, o));
        Hooks.on('dnd5e.rollAbilityCheck', (r, d) => this._onAbilityCheck(r, d));
        Hooks.on('dnd5e.rollSavingThrow', (r, d) => this._onSavingThrow(r, d));
        Hooks.on('dnd5e.preRollSavingThrowV2', (c, d, m) => this._onPreRollSavingThrow(c, d, m));
        Hooks.on('dnd5e.preRollConcentrationV2', (c, d, m) => this._onPreRollSavingThrow(c, d, m));
        Hooks.on('dnd5e.rollConcentrationV2', (r, d) => this._onConcentrationRoll(r, d));
        Hooks.on('dnd5e.beginConcentrating', (a) => this._onBeginConcentrating(a));
        Hooks.on('dnd5e.rollSkillV2', (r, d) => this._onSkillCheck(r, d));
        Hooks.on('dnd5e.rollToolCheckV2', (r, d) => this._onSkillCheck(r, d));
        Hooks.on('dnd5e.postRollDeathSave', (r, d) => this._onDeathSave(r, d));
        Hooks.on('dnd5e.postUseActivity', (a, u, res) => this._onPostUseActivity(a, u, res));
        Hooks.on('dnd5e.rollInitiative', (a, c) => this._onRollInitiative(a, c));
        Hooks.on('dnd5e.restCompleted', (a, res, cfg) => this._onRestCompleted(a, res, cfg));
        Hooks.on('dnd5e.rollHitDieV2', (r, d) => this._onRollHitDie(r, d));
        Hooks.on('preUpdateActor', (d, c, o, u) => this._onPreUpdateActor(d, c, o, u));
        Hooks.on('preUpdateToken', (doc, ch, opts) => this._onPreUpdateToken(doc, ch, opts));
        Hooks.on('createActiveEffect', (eff) => this._onCreateActiveEffect(eff));
        Hooks.on('combatStart', (combat) => this._onCombatStart(combat));
        Hooks.on('combatTurn', (combat) => this._onCombatTurnChange(combat));
        Hooks.on('combatRound', (combat) => this._onCombatTurnChange(combat));
        Hooks.on('combatEnd', (combat) => this._onCombatEnd(combat));
        Hooks.on('deleteCombat', (combat) => this._onCombatEnd(combat));
        Hooks.on('canvasTearDown', () => {
            this._preTokenPos.clear();
            this._invalidateCharIdIndex();
            this._flushFlags();
        });
        Hooks.on('canvasReady', () => this._invalidateCharIdIndex());
        Hooks.on('createActor', () => this._invalidateCharIdIndex());
        Hooks.on('createToken', () => this._invalidateCharIdIndex());
        Hooks.on('deleteActor', () => this._invalidateCharIdIndex());
        Hooks.on('deleteToken', () => this._invalidateCharIdIndex());
        Hooks.on('deleteScene', () => this._invalidateCharIdIndex());
        // Periodic idle-timeout check in addition to startup: sessions idle for at
        // least 6 hours rotate automatically without resetting at midnight.
        setInterval(() => {
            if (!this._isAggregator())
                return;
            this._maybeRotateByIdle().catch(e => console.error(`${MODULE_ID} | Session rotate failed:`, e));
        }, 5 * 60 * 1000);
        if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
            document.addEventListener('visibilitychange', () => {
                if (document.hidden || !this._isAggregator())
                    return;
                this._maybeRotateByIdle().catch(e => console.error(`${MODULE_ID} | Session rotate failed:`, e));
            });
        }
        // Drain client-buffered events once a GM comes online
        // (updateUser also fires when a user's active status changes).
        Hooks.on('updateUser', () => this._flushEmitQueue());
        setInterval(() => this._flushEmitQueue(), 30000);
        // Foundry has no global 'close' hook — flush on window close via beforeunload
        // (best effort: in-flight async writes may not all finish before teardown).
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
            window.addEventListener('beforeunload', () => {
                try {
                    this._flushFlags();
                }
                catch (e) { /* ignore */ }
            });
        }
        Hooks.on('chatMessage', (message, text) => {
            const trimmed = text.trim().toLowerCase();
            if (trimmed === '/stats') {
                this.showStats();
                return false;
            }
            if (trimmed === '/stats-reset') {
                if (!game.user?.isGM)
                    return;
                this.resetStats();
                return false;
            }
        });
        Hooks.on('updateActor', (actor, changes) => {
            if (!this._isAggregator() && (foundry.utils.hasProperty(changes, 'flags.showstopper.statTracker')
                || foundry.utils.hasProperty(changes, 'flags.showstopper.statParty'))) {
                this._bumpDataRev();
            }
        });
        Hooks.on('updateToken', (tokenDoc, changes, options) => {
            this._onUpdateTokenMove(tokenDoc, changes, options);
            if (!this._isAggregator() && foundry.utils.hasProperty(changes, 'actorData.flags.showstopper.statTracker')) {
                this._bumpDataRev();
            }
        });
        Hooks.on('updateItem', (item, changes) => {
            if (!this._isAggregator() && foundry.utils.hasProperty(changes, 'flags.showstopper.statTracker')) {
                this._bumpDataRev();
            }
        });
        Hooks.on('updateSetting', (setting) => {
            if (setting?.key === `${MODULE_ID}.statsPartyFilter` || setting?.key === 'dnd5e.primaryParty') {
                this._bumpDataRev();
                return;
            }
            if (this._isAggregator())
                return;
            if (setting?.key === `${MODULE_ID}.${SETTING_KEY}`) {
                this._store = setting.value ?? { currentDate: this._today(), sessionStart: Date.now(), lastActivityAt: null };
                this._bumpDataRev();
            }
            else if (setting?.key === `${MODULE_ID}.statsLog`) {
                this._rollLog = Array.isArray(setting.value) ? setting.value : [];
                this._bumpDataRev();
            }
        });
    }
    // ── data aggregation ────────────────────────────
    static _zeroLiveStreaks(stats) {
        if (stats?.streaks && typeof stats.streaks === 'object') {
            for (const k of LIVE_KEYS) {
                if (k in stats.streaks)
                    stats.streaks[k] = 0;
            }
        }
        return stats;
    }
    static _sum(a, b) {
        if (b == null)
            return (a && typeof a === 'object') ? foundry.utils.deepClone(a) : a;
        if (a == null)
            return (b && typeof b === 'object') ? foundry.utils.deepClone(b) : b;
        if (typeof a === 'number' && typeof b === 'object' && !Array.isArray(b))
            return this._sum({ count: a }, b);
        if (typeof a === 'object' && !Array.isArray(a) && typeof b === 'number')
            return this._sum(a, { count: b });
        if (typeof a === 'number' && typeof b === 'number')
            return a + b;
        if (typeof a === 'string' && typeof b === 'string')
            return b || a;
        if (typeof a !== 'object' || typeof b !== 'object')
            return a;
        if (Array.isArray(a) || Array.isArray(b))
            return foundry.utils.deepClone(a);
        const result = {};
        const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
        for (const k of keys) {
            if (MAX_KEYS.has(k)) {
                result[k] = Math.max(Number(a[k]) || 0, Number(b[k]) || 0);
            }
            else if (MIN_KEYS.has(k)) {
                const av = typeof a[k] === 'number' && Number.isFinite(a[k]) ? a[k] : null;
                const bv = typeof b[k] === 'number' && Number.isFinite(b[k]) ? b[k] : null;
                if (av !== null && bv !== null)
                    result[k] = Math.min(av, bv);
                else
                    result[k] = av !== null ? av : bv;
            }
            else if (LIVE_KEYS.has(k)) {
                result[k] = Number(b[k]) || 0;
            }
            else if (k === 'maxHitSource') {
                const aMax = Number(a.maxHit) || 0;
                const bMax = Number(b.maxHit) || 0;
                if (bMax > aMax)
                    result[k] = b[k] || a[k] || '';
                else if (aMax > bMax)
                    result[k] = a[k] || b[k] || '';
                else
                    result[k] = b[k] || a[k] || '';
            }
            else {
                result[k] = this._sum(a[k], b[k]);
            }
        }
        return result;
    }
    static _getPeriodData(charId, period) {
        if (period === 'combat') {
            const byActor = this._store?.lastCombat?.byActor;
            if (!byActor || typeof byActor !== 'object')
                return null;
            const canonical = this.resolveCanonicalActor(charId);
            const raw = (canonical?.uuid && byActor[canonical.uuid]) ?? byActor[charId] ?? null;
            return raw ? this._migrate(raw) : null;
        }
        const data = this._getActorData(charId);
        if (!data)
            return null;
        if (period === 'session')
            return data.session;
        if (period === 'all')
            return this._sum(data.lifetime, data.session);
        return null;
    }
    static _rebuildCharIdIndex() {
        const idx = new Set();
        for (const actor of game.actors ?? []) {
            if (actor.getFlag('showstopper', 'statTracker'))
                idx.add(actor.uuid);
        }
        // Unlinked tokens store their flag in token.actorData — inspect it directly
        // without instantiating a synthetic actor, using the canonical synthetic Actor UUID
        // (`Scene.<sId>.Token.<tId>.Actor.<actorId>`) so pending and flushed keys never split.
        for (const scene of game.scenes ?? []) {
            for (const token of scene.tokens ?? []) {
                if (token.actorLink)
                    continue;
                if (token.actorData?.flags?.showstopper?.statTracker) {
                    const tokenUuid = token.uuid || `Scene.${scene.id}.Token.${token.id}`;
                    const synthUuid = token.actor?.uuid || (token.actorId ? `${tokenUuid}.Actor.${token.actorId}` : tokenUuid);
                    if (!idx.has(synthUuid) && !idx.has(tokenUuid)) {
                        idx.add(synthUuid);
                    }
                }
            }
        }
        this._statCharIdIndex = idx;
        return idx;
    }
    static _getAllCharIds() {
        const persisted = this._statCharIdIndex ?? this._rebuildCharIdIndex();
        const pending = this._repository.pendingActorIds();
        if (!pending.length)
            return [...persisted];
        const ids = new Set(pending);
        for (const id of persisted)
            ids.add(id);
        return [...ids];
    }
    static _getCharName(charId) {
        return this._resolveStatActor(charId)?.name ?? charId;
    }
    static _isAssignedUserCharacter(actor) {
        if (!actor)
            return false;
        const users = game?.users ? [...game.users] : [];
        for (const u of users) {
            if (u.isGM || !u.character)
                continue;
            const sameUuid = Boolean(u.character.uuid && actor.uuid && u.character.uuid === actor.uuid);
            const sameId = !actor.isToken && Boolean(u.character.id && actor.id && u.character.id === actor.id);
            if (sameUuid || sameId)
                return true;
        }
        return false;
    }
    static _getPrimaryPartyActor() {
        if (game?.actors?.party)
            return game.actors.party;
        try {
            const setting = game?.settings?.get?.('dnd5e', 'primaryParty');
            const ref = setting?.actor ?? setting ?? null;
            if (!ref)
                return null;
            if (typeof ref === 'string')
                return game.actors?.get?.(ref) ?? null;
            return ref;
        }
        catch {
            return null;
        }
    }
    static _getPrimaryPartyMemberIds() {
        const out = new Set();
        const party = this._getPrimaryPartyActor();
        if (!party?.system)
            return out;
        const members = party.system.members;
        if (members?.ids && typeof members.ids[Symbol.iterator] === 'function') {
            for (const id of members.ids)
                if (id)
                    out.add(String(id));
        }
        else if (members && typeof members[Symbol.iterator] === 'function') {
            for (const m of members) {
                const id = m?.actor?.id ?? m?.id ?? (typeof m === 'string' ? m : null);
                if (id)
                    out.add(String(id));
            }
        }
        if (Array.isArray(party.system.playerCharacters)) {
            for (const pc of party.system.playerCharacters) {
                if (pc?.id)
                    out.add(String(pc.id));
            }
        }
        return out;
    }
    static _isInPrimaryParty(actor) {
        if (!actor?.id || actor.isToken)
            return false;
        const ids = this._getPrimaryPartyMemberIds();
        return ids.has(String(actor.id)) || (actor.uuid ? ids.has(String(actor.uuid)) : false);
    }
    /**
     * Check whether an actor has explicit non-GM player ownership.
     * Explicitly ignores `ownership.default >= OWNER` so shared loot piles,
     * party chests, and default-OWNER NPCs never masquerade as PCs.
     */
    static _hasPlayerOwner(actor) {
        if (!actor)
            return false;
        if (this._isAssignedUserCharacter(actor))
            return true;
        const ownership = actor.ownership && typeof actor.ownership === 'object' ? actor.ownership : null;
        const defaultOwn = ownership ? Number(ownership.default ?? 0) : 0;
        const users = game?.users ? [...game.users] : [];
        const nonGMs = users.filter(u => !u.isGM);
        if (nonGMs.length > 0) {
            if (ownership) {
                for (const u of nonGMs) {
                    if (Number(ownership[u.id] ?? 0) >= OWNER_LEVEL)
                        return true;
                }
                return false;
            }
            if (typeof actor.testUserPermission === 'function') {
                if (defaultOwn >= OWNER_LEVEL)
                    return false;
                for (const u of nonGMs) {
                    if (actor.testUserPermission(u, 'OWNER'))
                        return true;
                }
                return false;
            }
            return defaultOwn < OWNER_LEVEL && Boolean(actor.hasPlayerOwner);
        }
        if (defaultOwn >= OWNER_LEVEL)
            return false;
        return Boolean(actor.hasPlayerOwner);
    }
    static hasActivity(stats) {
        if (!stats)
            return false;
        const skillTotal = Object.values(stats.checks?.skill || {}).reduce((sum, v) => sum + (v?.total || 0), 0);
        const toolTotal = Object.values(stats.checks?.tool || {}).reduce((sum, v) => sum + (v?.total || 0), 0);
        const rolls = (stats.attacks?.total || 0)
            + (stats.saveSummary?.total || 0)
            + (stats.checks?.abilityCheck?.total || 0)
            + (stats.deathSaves?.total || 0)
            + (stats.concentration?.total || 0)
            + (stats.combat?.initiative?.total || 0)
            + skillTotal
            + toolTotal;
        if (rolls > 0)
            return true;
        return (stats.damage?.dealt || 0) > 0
            || (stats.damage?.taken || 0) > 0
            || (stats.damage?.downs || 0) > 0
            || (stats.damage?.mitigated || 0) > 0
            || (stats.damage?.dodged || 0) > 0
            || (stats.healing?.given || 0) > 0
            || (stats.healing?.received || 0) > 0
            || (stats.healing?.total || 0) > 0
            || (stats.healing?.tempHpGiven || 0) > 0
            || (stats.healing?.tempHpReceived || 0) > 0
            || (stats.healing?.revives || 0) > 0
            || (stats.spells?.total || 0) > 0
            || (stats.kills || 0) > 0
            || (stats.combat?.turns || 0) > 0
            || (stats.combat?.finishers || 0) > 0
            || (stats.combat?.assists || 0) > 0
            || (stats.combat?.distanceMoved || 0) > 0
            || (stats.actions?.reactions || 0) > 0
            || (stats.actions?.bonusActions || 0) > 0
            || (stats.actions?.consumables || 0) > 0
            || (stats.actions?.features || 0) > 0
            || (stats.actions?.shortRests || 0) > 0
            || (stats.actions?.longRests || 0) > 0
            || (stats.conditions?.receivedTotal || 0) > 0
            || (stats.conditions?.inflictedTotal || 0) > 0
            || (stats.conditions?.buffsGiven || 0) > 0
            || (stats.synergy?.clutchAdvGiven || 0) > 0
            || (stats.synergy?.bonusHitsGiven || 0) > 0
            || (stats.synergy?.bonusSavesGiven || 0) > 0
            || (stats.synergy?.disadvBlocksGiven || 0) > 0
            || (stats.synergy?.tempHpAbsorbed || 0) > 0
            || (stats.synergy?.tempHpSaves || 0) > 0
            || (stats.drama?.survivedOnBrink || 0) > 0
            || (stats.drama?.survivedTwoDeathFails || 0) > 0
            || (stats.drama?.deathCritComeback || 0) > 0
            || (stats.drama?.vendettas || 0) > 0
            || (stats.dice?.doubleNat20 || 0) > 0
            || (stats.dice?.doubleNat1 || 0) > 0
            || (stats.dice?.stolenCrits || 0) > 0
            || (stats.dice?.disadvCrits || 0) > 0
            || (stats.nat20 || 0) > 0
            || (stats.nat1 || 0) > 0;
    }
    static _hasActivity(stats) {
        return this.hasActivity(stats);
    }
    static getPartyOverride(actorOrId) {
        const actor = (actorOrId && typeof actorOrId === 'object') ? actorOrId : this._resolveStatActor(actorOrId);
        if (!actor)
            return null;
        const raw = actor.getFlag?.(MODULE_ID, 'statParty') ?? actor.flags?.[MODULE_ID]?.statParty ?? null;
        return (raw === 'include' || raw === 'exclude') ? raw : null;
    }
    static async setPartyOverride(actorOrId, mode) {
        if (!game.user?.isGM)
            return false;
        const actor = (actorOrId && typeof actorOrId === 'object') ? actorOrId : this._resolveStatActor(actorOrId);
        if (!actor)
            return false;
        if (mode === 'include' || mode === 'exclude') {
            await actor.setFlag(MODULE_ID, 'statParty', mode);
        }
        else {
            await actor.unsetFlag(MODULE_ID, 'statParty');
        }
        this._bumpDataRev();
        return true;
    }
    /**
     * True when an actor belongs solely to a GM (no non-GM player owner / assigned
     * non-GM user, or assigned as a GM's character without player ownership).
     */
    static _isGMOnlyCharacter(actor) {
        if (!actor)
            return false;
        if (this._isAssignedUserCharacter(actor))
            return false;
        const users = game?.users ? [...game.users] : [];
        const nonGMs = users.filter(u => !u.isGM);
        const ownership = actor.ownership && typeof actor.ownership === 'object' ? actor.ownership : null;
        if (nonGMs.length > 0 && ownership) {
            for (const u of nonGMs) {
                if (Number(ownership[u.id] ?? 0) >= OWNER_LEVEL)
                    return false;
            }
            return true;
        }
        const assignedToGM = users.some(u => u.isGM && u.character && ((u.character.uuid && actor.uuid && u.character.uuid === actor.uuid)
            || (!actor.isToken && u.character.id && actor.id && u.character.id === actor.id)));
        if (assignedToGM)
            return true;
        if (actor.hasPlayerOwner === false)
            return true;
        return false;
    }
    /**
     * Returns true if the actor has an active (online) non-GM player owner/user,
     * OR has recorded activity in the current session. Used by party openings
     * ("Roster") so offline players who did not participate in this session are excluded.
     */
    static isOnlineOrPlayedInSession(charIdOrActor) {
        const actor = (charIdOrActor && typeof charIdOrActor === 'object')
            ? (charIdOrActor.actor || charIdOrActor)
            : this._resolveStatActor(charIdOrActor);
        const canonical = actor ? this.resolveCanonicalActor(actor) : null;
        const id = canonical?.uuid ?? (typeof charIdOrActor === 'string' ? charIdOrActor : null);
        // Explicit GM include override always passes
        if (actor && this.getPartyOverride(actor) === 'include')
            return true;
        // Played in the current session -> always included
        if (id) {
            const sessionData = this._getPeriodData(id, 'session');
            if (sessionData && this.hasActivity(sessionData))
                return true;
        }
        const users = game?.users ? [...game.users] : [];
        const nonGMs = users.filter(u => !u.isGM);
        if (!nonGMs.length)
            return true;
        if (!actor)
            return false;
        const target = canonical || actor;
        const ownership = target.ownership && typeof target.ownership === 'object' ? target.ownership : null;
        // Check if any online non-GM user has this actor assigned as character or owns it explicitly
        let hasMatchedOwner = false;
        for (const u of nonGMs) {
            const isAssigned = Boolean(u.character && ((u.character.uuid && target.uuid && u.character.uuid === target.uuid)
                || (!target.isToken && u.character.id && target.id && u.character.id === target.id)));
            const isOwner = Boolean(ownership && Number(ownership[u.id] ?? 0) >= OWNER_LEVEL);
            if (isAssigned || isOwner) {
                hasMatchedOwner = true;
                if (u.active)
                    return true;
            }
        }
        // All matched owners are offline, or no non-GM owner matched at all -> excluded
        return hasMatchedOwner ? false : false;
    }
    /**
     * Authoritative 3-tier party membership classifier used by StatsApp,
     * openings/endings (`party-titles.mjs`), and chat export privacy.
     */
    static isPartyMember(charIdOrActor) {
        const actor = (charIdOrActor && typeof charIdOrActor === 'object')
            ? (charIdOrActor.actor || charIdOrActor)
            : this._resolveStatActor(charIdOrActor);
        if (!actor)
            return false;
        const override = this.getPartyOverride(actor);
        if (override === 'exclude')
            return false;
        if (override === 'include')
            return true;
        // Hard exclusions: only persistent linked 'character' actors (no NPCs,
        // vehicles, groups, encounters, factions, unlinked tokens, polymorphs,
        // summons, loot/merchant utility actors, or GM-only characters).
        if (actor.type !== 'character')
            return false;
        if (actor.isToken)
            return false;
        if (this._isPolymorphedActor(actor))
            return false;
        if (this._isSummonActor(actor))
            return false;
        if (this._isLootOrUtilityActor(actor))
            return false;
        if (this._isGMOnlyCharacter(actor))
            return false;
        const key = typeof charIdOrActor === 'string' ? charIdOrActor : actor.uuid;
        const stats = key ? this._getActorData(key) : null;
        if (stats?.session?.summonerId || stats?.lifetime?.summonerId)
            return false;
        const mode = this.getPartyFilterMode();
        if (mode === 'primaryParty') {
            return this._isInPrimaryParty(actor);
        }
        if (mode === 'assignedOnly') {
            return this._isAssignedUserCharacter(actor);
        }
        if (mode === 'allOwned') {
            return this._hasPlayerOwner(actor);
        }
        // Default 'auto': if dnd5e Primary Party is configured with members, use it
        // (plus directly assigned user.character actors); otherwise explicit player ownership.
        const primaryIds = this._getPrimaryPartyMemberIds();
        if (primaryIds.size > 0) {
            return this._isInPrimaryParty(actor) || this._isAssignedUserCharacter(actor);
        }
        return this._hasPlayerOwner(actor);
    }
    static _isCharPC(charId) {
        return this.isPartyMember(charId);
    }
    /**
     * Return deduplicated canonical UUIDs of party members for openings/endings.
     */
    static getPartyActorIds({ period = 'session', includeZeroActivity = false, onlyActiveOrPlayedInSession = false } = {}) {
        const effectivePeriod = period === 'combat' ? 'combat' : (period === 'all' ? 'all' : 'session');
        const seen = new Set();
        const out = [];
        const consider = (rawId) => {
            const actor = this.resolveCanonicalActor(rawId);
            const id = actor?.uuid ?? rawId;
            if (!id || seen.has(id))
                return;
            if (!this.isPartyMember(actor || id))
                return;
            if (onlyActiveOrPlayedInSession && !this.isOnlineOrPlayedInSession(actor || id))
                return;
            if (!includeZeroActivity) {
                const data = this._getPeriodData(id, effectivePeriod);
                if (!data || !this.hasActivity(data))
                    return;
            }
            seen.add(id);
            out.push(id);
        };
        if (effectivePeriod === 'combat') {
            const byActor = this._store?.lastCombat?.byActor;
            if (byActor && typeof byActor === 'object') {
                for (const id of Object.keys(byActor))
                    consider(id);
            }
            if (includeZeroActivity && game?.combat?.started) {
                for (const c of game.combat.combatants ?? []) {
                    if (c?.actor?.uuid)
                        consider(c.actor.uuid);
                }
            }
            return out;
        }
        for (const id of this._getAllCharIds())
            consider(id);
        if (includeZeroActivity) {
            for (const actor of game.actors ?? []) {
                if (actor?.uuid)
                    consider(actor.uuid);
            }
        }
        return out;
    }
    /**
     * JSON-safe hero metadata derived strictly from dnd5e system fields & game.users
     * (never from name heuristics). Used by StatsApp and Plus party cut-ins.
     */
    static getActorMeta(charIdOrActor) {
        const actor = (charIdOrActor && typeof charIdOrActor === 'object')
            ? this.resolveCanonicalActor(charIdOrActor)
            : this.resolveCanonicalActor(this._resolveStatActor(charIdOrActor));
        if (!actor) {
            return { classLabel: '', level: null, species: '', playerName: '', playerColor: '', abilities: {} };
        }
        const classEntries = [];
        const classesObj = actor.classes;
        if (classesObj && typeof classesObj === 'object') {
            const iter = typeof classesObj.values === 'function' ? [...classesObj.values()] : Object.values(classesObj);
            for (const cls of iter) {
                if (cls?.name)
                    classEntries.push({ name: String(cls.name), levels: Number(cls.system?.levels ?? 0) });
            }
        }
        if (!classEntries.length && actor.items) {
            for (const it of actor.items) {
                if (it?.type === 'class' && it.name) {
                    classEntries.push({ name: String(it.name), levels: Number(it.system?.levels ?? 0) });
                }
            }
        }
        classEntries.sort((a, b) => b.levels - a.levels);
        const classLabel = classEntries
            .map(c => (c.levels > 0 ? `${c.name} ${c.levels}` : c.name))
            .join(' / ');
        const rawLevel = Number(actor.system?.details?.level);
        const sumClassLevels = classEntries.reduce((s, c) => s + (c.levels || 0), 0);
        const level = (Number.isFinite(rawLevel) && rawLevel > 0)
            ? rawLevel
            : (sumClassLevels > 0 ? sumClassLevels : null);
        const raceVal = actor.system?.details?.race;
        let species = '';
        if (raceVal && typeof raceVal === 'object' && raceVal.name)
            species = String(raceVal.name);
        else if (typeof raceVal === 'string')
            species = raceVal;
        else if (actor.items) {
            const raceItem = [...actor.items].find(i => i?.type === 'race' || i?.type === 'species');
            if (raceItem?.name)
                species = String(raceItem.name);
        }
        let playerName = '';
        let playerColor = '';
        const nonGMs = [...(game.users ?? [])].filter(u => !u.isGM);
        const assignedUser = nonGMs.find(u => u.character && ((u.character.uuid && actor.uuid && u.character.uuid === actor.uuid)
            || (!actor.isToken && u.character.id && actor.id && u.character.id === actor.id)));
        const ownerUser = assignedUser ?? nonGMs.find(u => {
            if (actor.ownership && typeof actor.ownership === 'object') {
                return Number(actor.ownership[u.id] ?? 0) >= OWNER_LEVEL;
            }
            return typeof actor.testUserPermission === 'function' && actor.testUserPermission(u, 'OWNER');
        });
        if (ownerUser) {
            playerName = String(ownerUser.name ?? '');
            playerColor = String(ownerUser.color?.css ?? ownerUser.color ?? '');
        }
        const abilities = {};
        for (const abl of ['str', 'dex', 'con', 'int', 'wis', 'cha']) {
            const val = Number(actor.system?.abilities?.[abl]?.value);
            if (Number.isFinite(val))
                abilities[abl] = val;
        }
        return { classLabel, level, species, playerName, playerColor, abilities };
    }
    /**
     * Retroactively delete all persisted and pending stats for a single actor.
     */
    static async purgeActorStats(charId) {
        if (!game.user?.isGM || !charId)
            return false;
        await this._flushFlags();
        const actor = this._resolveStatActor(charId);
        const uuid = actor?.uuid ?? charId;
        this._repository.deletePendingForActor(uuid);
        if (uuid !== charId)
            this._repository.deletePendingForActor(charId);
        if (actor) {
            const unsets = [
                actor.unsetFlag(MODULE_ID, 'statTracker').catch(e => console.error('showstopper | unsetFlag error', e))
            ];
            for (const item of actor.items ?? []) {
                if (item.getFlag?.(MODULE_ID, 'statTracker')) {
                    unsets.push(item.unsetFlag(MODULE_ID, 'statTracker').catch(e => console.error('showstopper | unsetFlag error', e)));
                }
            }
            await Promise.all(unsets);
            this._repository.deletePendingForActor(actor.uuid);
        }
        this._rollLog = this._rollLog.filter(e => e.actorId !== charId && e.actorId !== uuid);
        this._bumpDataRev();
        this._saveLog(true);
        return true;
    }
    /**
     * Retroactively purge stored stats from every non-party actor (NPCs, summons,
     * unlinked tokens, loot piles, excluded characters) while keeping party PCs intact.
     */
    static async purgeNonPartyStats() {
        if (!game.user?.isGM)
            return 0;
        await this._flushFlags();
        let purged = 0;
        const unsets = [];
        const removedIds = new Set();
        for (const actor of this._allStatActors()) {
            const hasFlag = Boolean(actor.getFlag?.(MODULE_ID, 'statTracker'));
            const hasPending = Boolean(this._repository.getPendingActorData(actor.uuid));
            if (!hasFlag && !hasPending)
                continue;
            if (this.isPartyMember(actor))
                continue;
            purged++;
            removedIds.add(actor.uuid);
            this._repository.deletePendingForActor(actor.uuid);
            unsets.push(actor.unsetFlag(MODULE_ID, 'statTracker').catch(e => console.error('showstopper | unsetFlag error', e)));
            for (const item of actor.items ?? []) {
                if (item.getFlag?.(MODULE_ID, 'statTracker')) {
                    unsets.push(item.unsetFlag(MODULE_ID, 'statTracker').catch(e => console.error('showstopper | unsetFlag error', e)));
                }
            }
        }
        for (const pendingId of this._repository.pendingActorIds()) {
            if (removedIds.has(pendingId))
                continue;
            if (!this.isPartyMember(pendingId)) {
                purged++;
                removedIds.add(pendingId);
                this._repository.deletePendingForActor(pendingId);
            }
        }
        await Promise.all(unsets);
        for (const id of removedIds)
            this._repository.deletePendingForActor(id);
        this._rollLog = this._rollLog.filter(e => !removedIds.has(e.actorId) && this.isPartyMember(e.actorId));
        this._bumpDataRev();
        this._saveLog(true);
        return purged;
    }
    static _getCharPortrait(charId) {
        const actor = this._resolveStatActor(charId);
        if (!actor)
            return '';
        const candidates = actor.isToken
            ? [
                actor.token?.ring?.subject?.texture,
                actor.token?.texture?.src,
                actor.img,
                actor.prototypeToken?.ring?.subject?.texture,
                actor.prototypeToken?.texture?.src
            ]
            : [
                actor.img,
                actor.prototypeToken?.ring?.subject?.texture,
                actor.token?.ring?.subject?.texture,
                actor.token?.texture?.src,
                actor.prototypeToken?.texture?.src
            ];
        for (const c of candidates) {
            if (typeof c !== 'string' || !c)
                continue;
            if (PORTRAIT_STUBS.has(c) || VIDEO_EXT_RE.test(c))
                continue;
            return c;
        }
        return '';
    }
    // ── helpers ─────────────────────────────────────
    static _locAbl(abl) {
        if (!abl || typeof abl !== 'string')
            return '-';
        const cfgLabel = CONFIG?.DND5E?.abilities?.[abl]?.label;
        if (cfgLabel)
            return game.i18n.localize(cfgLabel);
        const cap = abl.charAt(0).toUpperCase() + abl.slice(1);
        const key = `DND5E.Ability${cap}`;
        const loc = game.i18n.localize(key);
        return loc !== key ? loc : cap;
    }
    static _locSkill(sk) {
        if (!sk || typeof sk !== 'string')
            return '-';
        const cfgLabel = CONFIG?.DND5E?.skills?.[sk]?.label;
        if (cfgLabel)
            return game.i18n.localize(cfgLabel);
        const cap = sk.charAt(0).toUpperCase() + sk.slice(1);
        const key = `DND5E.Skill${cap}`;
        const loc = game.i18n.localize(key);
        return loc !== key ? loc : cap;
    }
    static _locTool(tool) {
        if (!tool || typeof tool !== 'string')
            return '-';
        try {
            const traitLabel = globalThis.dnd5e?.documents?.Trait?.keyLabel?.(tool, { trait: 'tool' });
            if (traitLabel)
                return traitLabel;
        }
        catch (e) { /* fallback */ }
        const cfgTool = CONFIG?.DND5E?.tools?.[tool];
        const cfgLabel = typeof cfgTool === 'string' ? cfgTool : cfgTool?.label;
        if (cfgLabel)
            return game.i18n.localize(cfgLabel);
        return tool.charAt(0).toUpperCase() + tool.slice(1);
    }
    static _locDamageType(type) {
        if (!type || type === 'unknown')
            return game.i18n.localize('showstopper.Stats.UnknownType');
        const cfg = CONFIG?.DND5E?.damageTypes?.[type] ?? CONFIG?.DND5E?.healingTypes?.[type];
        const label = typeof cfg === 'string' ? cfg : cfg?.label;
        return label ? game.i18n.localize(label) : type;
    }
    static _locSpellLevel(lvl) {
        const key = String(lvl ?? 0);
        const cfgLabel = CONFIG?.DND5E?.spellLevels?.[key];
        if (cfgLabel)
            return game.i18n.localize(cfgLabel);
        if (key === '0') {
            const cantrip = game.i18n.localize('DND5E.SpellCantrip');
            return cantrip !== 'DND5E.SpellCantrip' ? cantrip : 'Cantrip';
        }
        const levelWord = game.i18n.localize('DND5E.SpellLevel');
        return levelWord !== 'DND5E.SpellLevel' ? `${levelWord} ${key}` : key;
    }
    static _avg(sum, total) {
        return total > 0 ? (sum / total).toFixed(1) : '-';
    }
    static _pct(num, total) {
        return total > 0 ? Math.round((num / total) * 100) : 0;
    }
    static _logIcon(cat) {
        const icons = { attack: '[A]', save: '[S]', skill: '[Sk]', abilityCheck: '[Ab]', tool: '[T]', deathSave: '[D]', concentration: '[C]' };
        return icons[cat] || '[-]';
    }
    static _esc(str) {
        return String(str ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }
    // ── SVG chart renderers ─────────────────────────
    /**
     * idp is a unique per-card SVG gradient ID prefix (card ID stripped of
     * characters unsafe in HTML IDs): multiple cards with charts can be expanded
     * simultaneously, and colliding IDs would paint every bar with the first card's gradient.
     */
    static _renderDamageTypeChart(stats, idp = '') {
        const dmgTypes = Object.entries(stats.damage?.byType || {}).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
        if (!dmgTypes.length)
            return '';
        const total = dmgTypes.reduce((s, [, v]) => s + v, 0);
        if (total <= 0)
            return '';
        const hueStep = 360 / Math.max(dmgTypes.length, 1);
        let svg = `<svg class="ss-stats__chart" viewBox="0 0 280 ${dmgTypes.length * 20 + 4}">
      <defs>${dmgTypes.map((_, i) => `<linearGradient id="${idp}g${i}" x1="0" y1="0" x2="1" y2="0"><stop offset="0%" stop-color="hsl(${i * hueStep}, 65%, 50%)"/><stop offset="100%" stop-color="hsl(${i * hueStep + 20}, 60%, 40%)"/></linearGradient>`).join('')}</defs>`;
        dmgTypes.forEach(([type, val], i) => {
            const pct = Math.round((val / total) * 100);
            const w = Math.max(20, (val / total) * 260);
            const y = i * 20;
            const label = this._locDamageType(type);
            svg += `<rect class="ss-stats__cht-bar" x="0" y="${y}" width="${w}" height="14" rx="3" fill="url(#${idp}g${i})"/>
        <text class="ss-stats__cht-lbl" x="6" y="${y + 11}">${this._esc(label)}</text>
        <text class="ss-stats__cht-val" x="${Math.min(w + 4, 270)}" y="${y + 11}">${val} (${pct}${this._pctLabel()})</text>`;
        });
        svg += '</svg>';
        return svg;
    }
    static _renderSpellLevelChart(stats, idp = '') {
        const byLevel = Object.entries(stats.spells?.byLevel || {}).filter(([, v]) => v > 0).sort((a, b) => Number(a[0]) - Number(b[0]));
        if (!byLevel.length)
            return '';
        const total = byLevel.reduce((s, [, v]) => s + v, 0);
        if (total <= 0)
            return '';
        let svg = `<svg class="ss-stats__chart" viewBox="0 0 280 ${byLevel.length * 20 + 4}">
      <defs>${byLevel.map((_, i) => `<linearGradient id="${idp}sl${i}" x1="0" y1="0" x2="1" y2="0"><stop offset="0%" stop-color="hsl(${i * 40 + 200}, 60%, 50%)"/><stop offset="100%" stop-color="hsl(${i * 40 + 220}, 55%, 35%)"/></linearGradient>`).join('')}</defs>`;
        byLevel.forEach(([lvl, val], i) => {
            const pct = Math.round((val / total) * 100);
            const w = Math.max(20, (val / total) * 260);
            const y = i * 20;
            const label = this._locSpellLevel(lvl);
            const valueX = Math.min(Math.max(w + 6, 64), 270);
            svg += `<rect class="ss-stats__cht-bar" x="0" y="${y}" width="${w}" height="14" rx="3" fill="url(#${idp}sl${i})"/>
        <text class="ss-stats__cht-lbl" x="6" y="${y + 11}">${this._esc(label)}</text>
        <text class="ss-stats__cht-val" x="${valueX}" y="${y + 11}">${val} (${pct}${this._pctLabel()})</text>`;
        });
        svg += '</svg>';
        return svg;
    }
    static _pctLabel() { return game.i18n.localize('showstopper.Stats.Percent') || '%'; }
    // ── export ──────────────────────────────────────
    static _fmtNum(value) {
        const n = Number(value) || 0;
        const rounded = Math.round(n * 10) / 10;
        return new Intl.NumberFormat(game.i18n?.lang || undefined).format(rounded);
    }
    static _exportToChat(charId, period = 'session') {
        const stats = charId ? this._getPeriodData(charId, period || 'session') : null;
        if (!stats) {
            ui.notifications.warn(game.i18n.localize('showstopper.Stats.NoStatsExport'));
            return;
        }
        const t = (key, fb) => { const v = game.i18n.localize(key); return v !== key ? v : (fb || key); };
        const name = this._esc(this._getCharName(charId));
        const periodLabel = this._esc(t(period === 'all' ? 'showstopper.Stats.AllTime' : 'showstopper.Stats.Session'));
        const rows = [];
        const atk = stats.attacks || {};
        if (atk.total > 0) {
            rows.push([t('DND5E.AttackPl'), `${this._fmtNum(atk.total)} (${t('DND5E.CriticalHit')}: ${this._fmtNum(atk.crits || 0)}, ${t('showstopper.Stats.Fumbles')}: ${this._fmtNum(atk.fumbles || 0)})`]);
        }
        const dmg = stats.damage || {};
        if (dmg.dealt > 0) {
            const summonPart = (dmg.summonDealt || 0) > 0 ? ` (${t('showstopper.Stats.SummonDamage')}: ${this._fmtNum(dmg.summonDealt)})` : '';
            rows.push([t('showstopper.Stats.DamageDealt'), `${this._fmtNum(dmg.dealt)}${summonPart}`]);
        }
        if (dmg.taken > 0) {
            rows.push([t('showstopper.Stats.Taken'), `${this._fmtNum(dmg.taken)}${dmg.downs ? ` (${t('showstopper.Stats.Downs')}: ${this._fmtNum(dmg.downs)})` : ''}`]);
        }
        if (stats.kills > 0)
            rows.push([t('showstopper.Stats.Kills'), this._fmtNum(stats.kills)]);
        const heal = stats.healing || {};
        if ((heal.given || 0) > 0)
            rows.push([t('showstopper.Stats.HealingGiven'), this._fmtNum(heal.given)]);
        if ((heal.received || 0) > 0)
            rows.push([t('showstopper.Stats.HealingReceived'), this._fmtNum(heal.received)]);
        const sp = stats.spells || {};
        if (sp.total > 0)
            rows.push([t('TYPES.Item.spellPl'), this._fmtNum(sp.total)]);
        const ss = stats.saveSummary || {};
        if (ss.total > 0)
            rows.push([t('DND5E.SAVE.Title.other'), `${ss.successes}/${ss.total}`]);
        if (stats.nat20 || stats.nat1)
            rows.push([`${t('showstopper.Stats.Nat20')} / ${t('showstopper.Stats.Nat1')}`, `${stats.nat20 || 0} / ${stats.nat1 || 0}`]);
        if (!rows.length) {
            ui.notifications.warn(game.i18n.localize('showstopper.Stats.NoStatsExport'));
            return;
        }
        const listHtml = rows.map(([k, v]) => `<div class="ss-export-msg__row"><span>${this._esc(k)}</span><strong>${this._esc(v)}</strong></div>`).join('');
        const isPC = this._isCharPC(charId);
        const whisper = isPC ? [] : (ChatMessage.getWhisperRecipients?.('GM')?.map(u => u.id) ?? game.users?.filter(u => u.isGM).map(u => u.id) ?? []);
        ChatMessage.create({
            content: `<div class="ss-export-msg"><div class="ss-export-msg__head"><strong>${name}</strong><span>${periodLabel}</span></div><div class="ss-export-msg__body">${listHtml}</div></div>`,
            whisper
        });
        ui.notifications.info(game.i18n.localize('showstopper.Stats.StatsExported'));
    }
    static _exportSummaryToChat(period = 'session', pcOnly = false) {
        const ids = this._getAllCharIds();
        const entries = ids.map(id => {
            const isPC = this._isCharPC(id);
            if (pcOnly && !isPC)
                return null;
            const data = this._getPeriodData(id, period);
            if (!data || !this._hasActivity(data))
                return null;
            return {
                id,
                name: this._getCharName(id),
                isPC,
                atk: data.attacks?.total || 0,
                dmg: data.damage?.dealt || 0,
                taken: data.damage?.taken || 0,
                heal: (data.healing?.given || 0) + (data.healing?.received || 0),
                kills: data.kills || 0
            };
        }).filter(e => e && (e.atk > 0 || e.dmg > 0 || e.taken > 0 || e.heal > 0 || e.kills > 0));
        if (!entries.length) {
            ui.notifications.warn(game.i18n.localize('showstopper.Stats.NoStatsExport'));
            return;
        }
        entries.sort((a, b) => b.dmg - a.dmg || b.atk - a.atk);
        const top = entries.slice(0, 12);
        const t = (key, fb) => { const v = game.i18n.localize(key); return v !== key ? v : (fb || key); };
        const periodLabel = this._esc(t(period === 'all' ? 'showstopper.Stats.AllTime' : 'showstopper.Stats.Session'));
        const rowsHtml = top.map(e => `<tr><td>${this._esc(e.name)}</td><td class="num">${this._fmtNum(e.atk)}</td><td class="num">${this._fmtNum(e.dmg)}</td><td class="num">${this._fmtNum(e.taken)}</td></tr>`).join('');
        const hasNpc = top.some(e => !e.isPC);
        const whisper = hasNpc ? (ChatMessage.getWhisperRecipients?.('GM')?.map(u => u.id) ?? game.users?.filter(u => u.isGM).map(u => u.id) ?? []) : [];
        ChatMessage.create({
            content: `<div class="ss-export-msg"><div class="ss-export-msg__head"><strong>${this._esc(t('showstopper.Stats.Title'))}</strong><span>${periodLabel}</span></div><table class="ss-export-msg__table"><thead><tr><th>${this._esc(t('showstopper.Stats.Character'))}</th><th class="num">${this._esc(t('DND5E.AttackPl'))}</th><th class="num">${this._esc(t('showstopper.Stats.DamageDealt'))}</th><th class="num">${this._esc(t('showstopper.Stats.Taken'))}</th></tr></thead><tbody>${rowsHtml}</tbody></table></div>`,
            whisper
        });
        ui.notifications.info(game.i18n.localize('showstopper.Stats.StatsExported'));
    }
    // ── UI ─────────────────────────────────────────
    static async showStats(charId) {
        if (!game.user?.isGM) {
            this._store = game.settings.get(MODULE_ID, SETTING_KEY) ?? { currentDate: this._today(), sessionStart: Date.now(), lastActivityAt: null };
            this._rollLog = game.settings.get(MODULE_ID, 'statsLog') ?? [];
        }
        // Singleton: V2 windows do NOT register in ui.windows (which is ApplicationV1-only) —
        // look up ApplicationV2's instances registry so we don't spawn duplicate "showstopper-stats" DOM IDs.
        const existing = foundry.applications.instances.get('showstopper-stats');
        if (existing) {
            if (charId && typeof existing.selectCharacter === 'function') {
                await existing.selectCharacter(charId);
            }
            else {
                await existing.render({ force: true });
            }
            existing.bringToFront?.();
            return existing;
        }
        return new StatsApp(charId).render({ force: true });
    }
}
export { RollStats };
