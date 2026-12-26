import { RollStats } from './roll-stats.mjs';
const MODULE_ID = 'showstopper';
const COMPACT_THRESHOLD = 1_000_000;
const DAMAGE_TYPE_COLORS = {
    acid: '#84cc16',
    bludgeoning: '#8c857b',
    cold: '#38bdf8',
    fire: '#f97316',
    force: '#e879f9',
    lightning: '#60a5fa',
    necrotic: '#a78bfa',
    piercing: '#7f93ad',
    poison: '#4ade80',
    psychic: '#f472b6',
    radiant: '#eab308',
    slashing: '#f87171',
    thunder: '#818cf8',
    unknown: '#8c857b'
};
const { ApplicationV2, HandlebarsApplicationMixin } = foundry.applications.api;
function t(key, fallback) {
    const v = game.i18n.localize(key);
    return v !== key ? v : (fallback || key);
}
function tf(key, data) {
    return game.i18n.format(key, data);
}
/**
 * Native Foundry VTT v14 Statistics ApplicationV2 window.
 */
class StatsApp extends HandlebarsApplicationMixin(ApplicationV2) {
    static DEFAULT_OPTIONS = {
        id: 'showstopper-stats',
        tag: 'div',
        classes: ['showstopper-app', 'ss-stats-app'],
        position: { width: 960, height: 640 },
        window: {
            title: 'showstopper.Stats.Title',
            icon: 'fa-solid fa-chart-column',
            resizable: true
        },
        actions: {
            // `this` === the class inside a static initializer; referencing StatsApp.#x
            // makes tsc emit a `var _a` pattern that breaks static initialization order.
            switchTab: this.#onSwitchTab,
            setPeriod: this.#onSetPeriod,
            setFilter: this.#onSetFilter,
            clearSearch: this.#onClearSearch,
            sortTable: this.#onSortTable,
            selectChar: this.#onSelectChar,
            openSheet: this.#onOpenSheet,
            exportChar: this.#onExportChar,
            exportSummary: this.#onExportSummary,
            togglePartyOverride: this.#onTogglePartyOverride,
            purgeChar: this.#onPurgeChar,
            purgeNonParty: this.#onPurgeNonParty,
            newSession: this.#onNewSession,
            resetStats: this.#onResetStats
        }
    };
    static PARTS = {
        toolbar: {
            template: `modules/${MODULE_ID}/templates/stats-toolbar.hbs`
        },
        body: {
            template: `modules/${MODULE_ID}/templates/stats-body.hbs`,
            scrollable: [
                '.ss-st-overview-scroll',
                '.ss-st-sidebar-list',
                '.ss-st-detail-scroll',
                '.ss-st-log-scroll'
            ]
        }
    };
    activeTab = 'overview';
    selectedCharId = null;
    expandedChars = new Set();
    pcOnly = false;
    period = 'session';
    searchQuery = '';
    sortKey = 'dmgDealt';
    sortDir = 'desc';
    #aggCache = null;
    #dataTimer = null;
    #searchTimer = null;
    #unsubDataRev = null;
    #renderedTab = null;
    constructor(charId, options) {
        super(options || {});
        if (charId) {
            this.selectedCharId = charId;
            this.expandedChars.add(charId);
            this.activeTab = 'characters';
        }
        this.#unsubDataRev = RollStats.onDataRevChange(() => {
            if (foundry.applications.instances.get('showstopper-stats') !== this) {
                this.#unsubDataRev?.();
                this.#unsubDataRev = null;
                return;
            }
            this.#scheduleDataRender();
        });
    }
    /** Switch to a character's detailed profile and open the Characters tab. */
    async selectCharacter(charId) {
        if (!charId)
            return;
        this.selectedCharId = charId;
        this.expandedChars.add(charId);
        this.activeTab = 'characters';
        await this.render({ force: true });
        const detail = this.element?.querySelector('.ss-st-detail-scroll');
        if (detail)
            detail.scrollTop = 0;
    }
    #scheduleDataRender() {
        if (this.#dataTimer)
            return;
        this.#dataTimer = setTimeout(() => {
            this.#dataTimer = null;
            if (foundry.applications.instances.get('showstopper-stats') !== this)
                return;
            const durationEl = this.element?.querySelector('.ss-st-duration');
            if (durationEl)
                durationEl.textContent = this.#formatSessionDuration();
            this.render({ parts: ['body'] });
        }, 500);
    }
    async close(options = {}) {
        if (this.#unsubDataRev) {
            this.#unsubDataRev();
            this.#unsubDataRev = null;
        }
        if (this.#dataTimer) {
            clearTimeout(this.#dataTimer);
            this.#dataTimer = null;
        }
        if (this.#searchTimer) {
            clearTimeout(this.#searchTimer);
            this.#searchTimer = null;
        }
        return super.close(options);
    }
    #fmtExact(value) {
        const rounded = Math.round((Number(value) || 0) * 10) / 10;
        return new Intl.NumberFormat(game.i18n?.lang || undefined).format(rounded);
    }
    #fmtStat(value) {
        const num = Number(value) || 0;
        const rounded = Math.round(num * 10) / 10;
        const exact = this.#fmtExact(rounded);
        if (Math.abs(rounded) >= COMPACT_THRESHOLD) {
            const compact = new Intl.NumberFormat(game.i18n?.lang || undefined, {
                notation: 'compact',
                maximumFractionDigits: 1
            }).format(rounded);
            return { text: compact, tip: exact, raw: rounded };
        }
        return { text: exact, tip: '', raw: rounded };
    }
    #formatSessionDuration() {
        if (this.period !== 'session')
            return '';
        const start = RollStats._store?.sessionStart || Date.now();
        const elapsed = Math.max(0, Math.floor((Date.now() - start) / 60000));
        const hours = Math.floor(elapsed / 60);
        const mins = elapsed % 60;
        const hUnit = t('showstopper.Stats.HoursShort', 'h');
        const mUnit = t('showstopper.Stats.MinutesShort', 'm');
        return hours > 0 ? `${hours}${hUnit} ${mins}${mUnit}` : `${mins}${mUnit}`;
    }
    /** Build character list for the current period, cached by data revision. */
    #buildCharList() {
        const rev = RollStats.dataRev;
        if (this.#aggCache?.rev === rev && this.#aggCache.period === this.period) {
            return this.#aggCache.list;
        }
        const list = RollStats._getAllCharIds().map(id => {
            const name = RollStats._getCharName(id);
            const isPC = RollStats._isCharPC(id);
            const portrait = RollStats._getCharPortrait(id) || 'icons/svg/mystery-man.svg';
            const data = RollStats._getPeriodData(id, this.period);
            const actor = RollStats._resolveStatActor(id);
            const summonInfo = actor ? RollStats._getSummonInfo(actor) : null;
            const summonerId = summonInfo?.summoner?.uuid ?? data?.summonerId ?? null;
            const atkTotal = data?.attacks?.total || 0;
            const crits = data?.attacks?.crits || 0;
            const dmgDealt = data?.damage?.dealt || 0;
            const summonDealt = data?.damage?.summonDealt || 0;
            const dmgTaken = data?.damage?.taken || 0;
            const healingGiven = data?.healing?.given || 0;
            const healingReceived = data?.healing?.received ?? data?.healing?.total ?? 0;
            const healing = healingGiven;
            const kills = data?.kills || 0;
            const saveTotal = data?.saveSummary?.total || 0;
            const saveSucc = data?.saveSummary?.successes || 0;
            const nat20 = data?.nat20 || 0;
            const nat1 = data?.nat1 || 0;
            const saveSortVal = saveTotal > 0 ? (saveSucc / saveTotal) + saveTotal * 0.0001 : -1;
            const luckSortVal = (nat20 > 0 || nat1 > 0) ? (nat20 * 1000 - nat1) : -100000;
            return {
                id,
                name,
                nameLower: String(name || '').toLowerCase(),
                isPC,
                summonerId,
                portrait,
                data,
                atkTotal,
                crits,
                dmgDealt,
                summonDealt,
                dmgTaken,
                healing,
                healingGiven,
                healingReceived,
                kills,
                saveTotal,
                saveSucc,
                saveSortVal,
                nat20,
                nat1,
                luckSortVal
            };
        }).filter(entry => entry.data && RollStats._hasActivity(entry.data));
        this.#aggCache = { rev, period: this.period, list };
        return list;
    }
    #filterAndSortChars(charList) {
        const q = this.searchQuery.trim().toLowerCase();
        const filtered = charList.filter(c => {
            if (this.pcOnly && !c.isPC)
                return false;
            if (q && !c.nameLower.includes(q))
                return false;
            return true;
        });
        const collator = new Intl.Collator(game.i18n?.lang || undefined, { numeric: true, sensitivity: 'base' });
        const dir = this.sortDir === 'asc' ? 1 : -1;
        filtered.sort((a, b) => {
            let cmp = 0;
            switch (this.sortKey) {
                case 'name':
                    cmp = collator.compare(a.name, b.name);
                    break;
                case 'atkTotal':
                    cmp = a.atkTotal - b.atkTotal;
                    break;
                case 'crits':
                    cmp = a.crits - b.crits;
                    break;
                case 'dmgTaken':
                    cmp = a.dmgTaken - b.dmgTaken;
                    break;
                case 'healing':
                    cmp = a.healing - b.healing;
                    break;
                case 'kills':
                    cmp = a.kills - b.kills;
                    break;
                case 'saves':
                    cmp = a.saveSortVal - b.saveSortVal;
                    break;
                case 'luck':
                    cmp = a.luckSortVal - b.luckSortVal;
                    break;
                case 'dmgDealt':
                default:
                    cmp = a.dmgDealt - b.dmgDealt;
                    break;
            }
            if (cmp !== 0)
                return cmp * dir;
            return collator.compare(a.name, b.name);
        });
        return filtered;
    }
    #buildSummaryCards(view) {
        let attacks = 0;
        let nat20 = 0;
        let nat1 = 0;
        let dmgDealt = 0;
        let kills = 0;
        let dmgTaken = 0;
        let downs = 0;
        let healing = 0;
        let healedGiven = 0;
        const viewIds = new Set(view.map(c => c.id));
        for (const c of view) {
            const d = c.data;
            if (!d)
                continue;
            // When both a summon and its summoner are present in `view` (e.g. "All" filter),
            // the summoner's dealt/kills/healing.given already include the summon's output.
            const attributedToOwnerInView = Boolean(c.summonerId && viewIds.has(c.summonerId));
            attacks += d.attacks?.total || 0;
            nat20 += d.nat20 || 0;
            nat1 += d.nat1 || 0;
            if (!attributedToOwnerInView) {
                dmgDealt += d.damage?.dealt || 0;
                kills += d.kills || 0;
                healedGiven += d.healing?.given || 0;
            }
            dmgTaken += d.damage?.taken || 0;
            downs += d.damage?.downs || 0;
            healing += d.healing?.received ?? d.healing?.total ?? 0;
        }
        const fAtk = this.#fmtStat(attacks);
        const fDealt = this.#fmtStat(dmgDealt);
        const fTaken = this.#fmtStat(dmgTaken);
        const fHeal = this.#fmtStat(healing);
        return [
            {
                tone: 'neutral',
                icon: 'fa-solid fa-crosshairs',
                label: t('DND5E.AttackPl', 'Attacks'),
                value: fAtk.text,
                tooltip: fAtk.tip,
                sub: (nat20 || nat1)
                    ? `${t('showstopper.Stats.Nat20')}: ${nat20} · ${t('showstopper.Stats.Nat1')}: ${nat1}`
                    : ''
            },
            {
                tone: 'warm',
                icon: 'fa-solid fa-bolt',
                label: t('showstopper.Stats.DamageDealt'),
                value: fDealt.text,
                tooltip: fDealt.tip,
                sub: kills > 0 ? `${t('showstopper.Stats.Kills')}: ${this.#fmtExact(kills)}` : ''
            },
            {
                tone: 'danger',
                icon: 'fa-solid fa-shield-halved',
                label: t('showstopper.Stats.Taken'),
                value: fTaken.text,
                tooltip: fTaken.tip,
                sub: downs > 0 ? `${t('showstopper.Stats.Downs')}: ${this.#fmtExact(downs)}` : ''
            },
            {
                tone: 'heal',
                icon: 'fa-solid fa-heart-pulse',
                label: t('DND5E.HEAL.Type.HealingShort', 'Healing'),
                value: fHeal.text,
                tooltip: fHeal.tip,
                sub: healedGiven > 0 ? `${t('showstopper.Stats.HealingGiven')}: ${this.#fmtStat(healedGiven).text}` : ''
            }
        ];
    }
    #buildOverviewCols() {
        const defs = [
            { key: 'name', type: 'text', alignClass: '', label: t('showstopper.Stats.Character') },
            { key: 'atkTotal', type: 'number', alignClass: 'ss-st-num', label: t('DND5E.AttackPl') },
            { key: 'crits', type: 'number', alignClass: 'ss-st-num', label: t('showstopper.Stats.Crits') },
            { key: 'dmgDealt', type: 'number', alignClass: 'ss-st-num', label: t('showstopper.Stats.DamageDealt') },
            { key: 'dmgTaken', type: 'number', alignClass: 'ss-st-num', label: t('showstopper.Stats.Taken') },
            { key: 'healing', type: 'number', alignClass: 'ss-st-num', label: t('DND5E.HEAL.Type.HealingShort') },
            { key: 'kills', type: 'number', alignClass: 'ss-st-num', label: t('showstopper.Stats.Kills') },
            { key: 'saves', type: 'number', alignClass: 'ss-st-num', label: t('DND5E.SAVE.Title.other') },
            { key: 'luck', type: 'number', alignClass: 'ss-st-num', label: t('showstopper.Stats.LuckCol', '20 / 1') }
        ];
        return defs.map((col, idx) => {
            const isSorted = this.sortKey === col.key;
            const ariaSort = isSorted ? (this.sortDir === 'asc' ? 'ascending' : 'descending') : '';
            const icon = isSorted
                ? (this.sortDir === 'asc' ? 'fa-sort-up' : 'fa-sort-down')
                : 'fa-sort';
            return { ...col, idx, ariaSort, icon };
        });
    }
    #buildOverviewRows(view) {
        return view.map(c => {
            const d = c.data || {};
            const fAtk = this.#fmtStat(c.atkTotal);
            const fCrits = this.#fmtStat(c.crits);
            const fDealt = this.#fmtStat(c.dmgDealt);
            const fTaken = this.#fmtStat(c.dmgTaken);
            const fHeal = this.#fmtStat(c.healing);
            const fKills = this.#fmtStat(c.kills);
            const downs = d.damage?.downs || 0;
            const conc = d.concentration || {};
            const saveTipParts = [];
            if (d.checks?.save) {
                for (const [abl, v] of Object.entries(d.checks.save)) {
                    if (v?.total > 0)
                        saveTipParts.push(`${RollStats._locAbl(abl)}: ${v.successes}/${v.total}`);
                }
            }
            if (conc.total > 0)
                saveTipParts.push(`${t('showstopper.Stats.Concentration')}: ${conc.successes}/${conc.total}`);
            return {
                id: c.id,
                name: c.name,
                portrait: c.portrait,
                isPC: c.isPC,
                atkRaw: c.atkTotal,
                atkFmt: fAtk.text,
                atkTip: fAtk.tip,
                critsRaw: c.crits,
                critsFmt: fCrits.text,
                hasCrits: c.crits > 0,
                critsPct: c.atkTotal > 0 ? RollStats._pct(c.crits, c.atkTotal) : 0,
                dmgDealtRaw: c.dmgDealt,
                dmgDealtFmt: fDealt.text,
                dmgDealtTip: [
                    fDealt.tip,
                    c.summonDealt > 0 ? `${t('showstopper.Stats.SummonDamage')}: ${this.#fmtExact(c.summonDealt)}` : ''
                ].filter(Boolean).join(' · '),
                dmgTakenRaw: c.dmgTaken,
                dmgTakenFmt: fTaken.text,
                dmgTakenTip: fTaken.tip,
                downs,
                downsTip: downs > 0 ? `${t('showstopper.Stats.Downs')}: ${downs}` : '',
                healingRaw: c.healing,
                healingFmt: fHeal.text,
                healingTip: [
                    fHeal.tip,
                    c.healingReceived > 0 ? `${t('showstopper.Stats.HealingReceived')}: ${this.#fmtExact(c.healingReceived)}` : ''
                ].filter(Boolean).join(' · '),
                killsRaw: c.kills,
                killsFmt: fKills.text,
                kills: c.kills,
                killsTip: fKills.tip,
                savesRaw: c.saveSortVal,
                savesDisplay: c.saveTotal > 0 ? `${c.saveSucc}/${c.saveTotal}` : '-',
                savesTip: saveTipParts.join(' · '),
                luckRaw: c.luckSortVal,
                nat20: c.nat20,
                nat1: c.nat1,
                hasLuck: c.nat20 > 0 || c.nat1 > 0
            };
        });
    }
    #buildDetailContext(charEntry) {
        if (!charEntry?.data)
            return null;
        const s = charEntry.data;
        const atk = s.attacks || {};
        const dmg = s.damage || {};
        const heal = s.healing || {};
        const ss = s.saveSummary || {};
        const ds = s.deathSaves || {};
        const conc = s.concentration || {};
        const dice = s.dice || {};
        const streaks = s.streaks || {};
        const combat = s.combat || {};
        const init = combat.initiative || {};
        const actions = s.actions || {};
        const conds = s.conditions || {};
        const syn = s.synergy || {};
        const drama = s.drama || {};
        const actor = RollStats._resolveStatActor(charEntry.id);
        const meta = RollStats.getActorMeta(charEntry.id);
        const partyOverride = RollStats.getPartyOverride(charEntry.id);
        const canOpenSheet = Boolean(actor?.sheet && actor.testUserPermission?.(game.user, CONST.DOCUMENT_OWNERSHIP_LEVELS.OBSERVER));
        const chips = [];
        if (meta.classLabel)
            chips.push(meta.classLabel);
        if (charEntry.summonerId) {
            chips.push(`${t('showstopper.Stats.Summoner')} ${RollStats._getCharName(charEntry.summonerId)}`);
        }
        if ((dice.d20Count || 0) > 0) {
            chips.push(`${t('showstopper.Stats.AvgD20')} ${RollStats._avg(dice.d20Sum || 0, dice.d20Count)}`);
        }
        const knownOutcomes = (atk.hits || 0) + (atk.misses || 0);
        if (knownOutcomes > 0) {
            chips.push(`${t('showstopper.Stats.Accuracy')} ${RollStats._pct(atk.hits || 0, knownOutcomes)}%`);
        }
        if ((s.advantageCount || 0) > 0)
            chips.push(`${t('DND5E.Advantage')} ${this.#fmtExact(s.advantageCount)}`);
        if ((s.disadvantageCount || 0) > 0)
            chips.push(`${t('DND5E.Disadvantage')} ${this.#fmtExact(s.disadvantageCount)}`);
        if ((s.dcCount || 0) > 0)
            chips.push(`${t('showstopper.Stats.AvgDC')} ${RollStats._avg(s.dcSum || 0, s.dcCount)}`);
        const fAtk = this.#fmtStat(atk.total || 0);
        const fCrits = this.#fmtStat(atk.crits || 0);
        const fFumbles = this.#fmtStat(atk.fumbles || 0);
        const fKills = this.#fmtStat(s.kills || 0);
        const fMaxHit = this.#fmtStat(dmg.maxHit || 0);
        const fDealt = this.#fmtStat(dmg.dealt || 0);
        const dealtTip = [
            fDealt.tip,
            (dmg.summonDealt || 0) > 0 ? `${t('showstopper.Stats.SummonDamage')} ${this.#fmtExact(dmg.summonDealt)}` : '',
            (dmg.overkill || 0) > 0 ? `${t('showstopper.Stats.Overkill')} ${this.#fmtExact(dmg.overkill)}` : '',
            (dmg.friendlyFire || 0) > 0 ? `${t('showstopper.Stats.FriendlyFire')} ${this.#fmtExact(dmg.friendlyFire)}` : ''
        ].filter(Boolean).join(' · ');
        const fTaken = this.#fmtStat(dmg.taken || 0);
        const takenTip = [
            fTaken.tip,
            (dmg.maxTaken || 0) > 0 ? `${t('showstopper.Stats.MaxTaken')} ${this.#fmtExact(dmg.maxTaken)}` : '',
            (dmg.mitigated || 0) > 0 ? `${t('showstopper.Stats.Mitigated')} ${this.#fmtExact(dmg.mitigated)}` : '',
            (dmg.dodged || 0) > 0 ? `${t('showstopper.Stats.Dodged')} ${this.#fmtExact(dmg.dodged)}` : ''
        ].filter(Boolean).join(' · ');
        const fHealRecv = this.#fmtStat(heal.received ?? heal.total ?? 0);
        const healRecvTip = [
            fHealRecv.tip,
            (heal.tempHpReceived || 0) > 0 ? `${t('showstopper.Stats.TempHpReceived')} ${this.#fmtExact(heal.tempHpReceived)}` : ''
        ].filter(Boolean).join(' · ');
        const fHealGiven = this.#fmtStat(heal.given || 0);
        const healGivenTip = [
            fHealGiven.tip,
            (heal.revives || 0) > 0 ? `${t('showstopper.Stats.Revives')} ${this.#fmtExact(heal.revives)}` : '',
            (heal.tempHpGiven || 0) > 0 ? `${t('showstopper.Stats.TempHpGiven')} ${this.#fmtExact(heal.tempHpGiven)}` : '',
            (heal.overheal || 0) > 0 ? `${t('showstopper.Stats.Overheal')} ${this.#fmtExact(heal.overheal)}` : ''
        ].filter(Boolean).join(' · ');
        const killsTip = [
            fKills.tip,
            (combat.bossKills || 0) > 0 ? `${t('showstopper.Stats.BossKills')} ${this.#fmtExact(combat.bossKills)}` : '',
            (combat.finishers || 0) > 0 ? `${t('showstopper.Stats.Finishers')} ${this.#fmtExact(combat.finishers)}` : '',
            (combat.assists || 0) > 0 ? `${t('showstopper.Stats.Assists')} ${this.#fmtExact(combat.assists)}` : ''
        ].filter(Boolean).join(' · ');
        const critRate = atk.total > 0 ? ` (${RollStats._pct(atk.crits || 0, atk.total)}%)` : '';
        const fumbleRate = atk.total > 0 ? ` (${RollStats._pct(atk.fumbles || 0, atk.total)}%)` : '';
        const accuracyDisplay = knownOutcomes > 0
            ? `${atk.hits || 0}/${knownOutcomes} (${RollStats._pct(atk.hits || 0, knownOutcomes)}%)`
            : '';
        const statGroups = [
            {
                title: t('showstopper.Stats.SectionCombat'),
                icon: 'fa-solid fa-crosshairs',
                metrics: [
                    { label: t('DND5E.AttackPl'), value: fAtk.text, tooltip: fAtk.tip, toneClass: '' },
                    ...(accuracyDisplay ? [{
                            label: t('showstopper.Stats.Accuracy'),
                            value: accuracyDisplay,
                            tooltip: [
                                (atk.barelyHit || 0) > 0 ? `${t('showstopper.Stats.BarelyHit')} ${atk.barelyHit}` : '',
                                (atk.nearMisses || 0) > 0 ? `${t('showstopper.Stats.NearMisses')} ${atk.nearMisses}` : ''
                            ].filter(Boolean).join(' · '),
                            toneClass: ''
                        }] : []),
                    { label: t('DND5E.CriticalHit'), value: `${fCrits.text}${critRate}`, tooltip: fCrits.tip, toneClass: (atk.crits || 0) > 0 ? 'ss-st-tone-crit' : '' },
                    { label: t('showstopper.Stats.Fumbles'), value: `${fFumbles.text}${fumbleRate}`, tooltip: fFumbles.tip, toneClass: (atk.fumbles || 0) > 0 ? 'ss-st-tone-fail' : '' },
                    { label: t('showstopper.Stats.Kills'), value: fKills.text, tooltip: killsTip, toneClass: (s.kills || 0) > 0 ? 'ss-st-tone-emph' : '' },
                    ...((dmg.maxHit || 0) > 0 ? [{
                            label: t('showstopper.Stats.MaxHit'),
                            value: fMaxHit.text,
                            tooltip: [fMaxHit.tip, dmg.maxHitSource || ''].filter(Boolean).join(' · '),
                            toneClass: 'ss-st-tone-crit'
                        }] : [])
                ]
            },
            {
                title: t('showstopper.Stats.SectionSurvival'),
                icon: 'fa-solid fa-shield-halved',
                metrics: [
                    { label: t('showstopper.Stats.DamageDealt'), value: fDealt.text, tooltip: dealtTip, toneClass: '' },
                    { label: t('showstopper.Stats.Taken'), value: fTaken.text, tooltip: takenTip, toneClass: '' },
                    { label: t('showstopper.Stats.HealingReceived'), value: fHealRecv.text, tooltip: healRecvTip, toneClass: (heal.received || 0) > 0 ? 'ss-st-tone-heal' : '' },
                    { label: t('showstopper.Stats.HealingGiven'), value: fHealGiven.text, tooltip: healGivenTip, toneClass: (heal.given || 0) > 0 ? 'ss-st-tone-heal' : '' },
                    ...((dmg.downs || 0) > 0 ? [{ label: t('showstopper.Stats.Downs'), value: this.#fmtExact(dmg.downs), tooltip: '', toneClass: 'ss-st-tone-fail' }] : [])
                ]
            },
            {
                title: t('showstopper.Stats.SectionSaves'),
                icon: 'fa-solid fa-dice-d20',
                metrics: [
                    { label: t('DND5E.SAVE.Title.other'), value: ss.total ? `${ss.successes}/${ss.total}` : '-', tooltip: '', toneClass: '' },
                    {
                        label: t('showstopper.Stats.Concentration'),
                        value: conc.total ? `${conc.successes}/${conc.total}` : '-',
                        tooltip: (conc.broken || 0) > 0 ? `${t('showstopper.Stats.ConcBroken')} ${conc.broken}` : '',
                        toneClass: ''
                    },
                    {
                        label: t('DND5E.DeathSave'),
                        value: ds.total ? `${ds.successes}/${ds.total}` : '-',
                        tooltip: ds.critSuccess || ds.critFail
                            ? [
                                ds.critSuccess ? `${t('showstopper.Stats.CritSave')} ${ds.critSuccess}` : '',
                                ds.critFail ? `${t('showstopper.Stats.CritFail')} ${ds.critFail}` : ''
                            ].filter(Boolean).join(' · ')
                            : '',
                        toneClass: ''
                    },
                    {
                        label: `${t('showstopper.Stats.Nat20')} / ${t('showstopper.Stats.Nat1')}`,
                        value: `${s.nat20 || 0} / ${s.nat1 || 0}`,
                        tooltip: [
                            (dice.d20Count || 0) > 0 ? `${t('showstopper.Stats.AvgD20')} ${RollStats._avg(dice.d20Sum || 0, dice.d20Count)}` : '',
                            (dice.clutchSuccesses || 0) > 0 ? `${t('showstopper.Stats.Clutch')} ${dice.clutchSuccesses}` : '',
                            (dice.nearFails || 0) > 0 ? `${t('showstopper.Stats.NearFails')} ${dice.nearFails}` : ''
                        ].filter(Boolean).join(' · '),
                        toneClass: (s.nat20 || 0) > 0 ? 'ss-st-tone-nat20' : ''
                    }
                ]
            }
        ];
        // Weapons breakdown (merges pending repository writes with saved flags)
        const weaponEntries = RollStats._getWeaponEntries(actor);
        weaponEntries.sort((a, b) => (b.damage || 0) - (a.damage || 0) || (b.total || 0) - (a.total || 0));
        const weapons = weaponEntries.map(w => {
            const fDmg = this.#fmtStat(w.damage || 0);
            return {
                name: w.name,
                total: this.#fmtExact(w.total || 0),
                crits: this.#fmtExact(w.crits || 0),
                damage: w.damage ? fDmg.text : '-',
                dmgTip: fDmg.tip
            };
        });
        // Spells breakdown (include spells with damage > 0 even if count === 0)
        const spells = Object.entries(s.spells?.byName || {})
            .filter(([, v]) => (v?.count || 0) > 0 || (v?.damage || 0) > 0)
            .sort((a, b) => (b[1].count || 0) - (a[1].count || 0) || (b[1].damage || 0) - (a[1].damage || 0))
            .slice(0, 12)
            .map(([name, v]) => {
            const fDmg = this.#fmtStat(v.damage || 0);
            return {
                name,
                countDisplay: v.count > 0 ? this.#fmtExact(v.count) : '-',
                dmgDisplay: v.damage > 0 ? fDmg.text : '-',
                dmgTip: fDmg.tip
            };
        });
        // Damage types bars
        const rawDmgTypes = Object.entries(dmg.byType || {})
            .filter(([, v]) => Number(v) > 0)
            .sort((a, b) => Number(b[1]) - Number(a[1]));
        const totalTypedDmg = rawDmgTypes.reduce((sum, [, v]) => sum + Number(v), 0);
        const maxTypedDmg = rawDmgTypes.length ? Number(rawDmgTypes[0][1]) : 0;
        const damageTypes = rawDmgTypes.map(([type, val]) => {
            const fVal = this.#fmtStat(Number(val));
            const pct = totalTypedDmg > 0 ? Math.round((Number(val) / totalTypedDmg) * 100) : 0;
            const barWidth = maxTypedDmg > 0 ? Math.max(4, Math.round((Number(val) / maxTypedDmg) * 100)) : 0;
            return {
                label: RollStats._locDamageType(type),
                val: fVal.text,
                valTip: fVal.tip,
                pct,
                barWidth,
                color: DAMAGE_TYPE_COLORS[type] || '#60a5fa'
            };
        });
        // Spell levels bars
        const rawSpellLevels = Object.entries(s.spells?.byLevel || {})
            .filter(([, v]) => Number(v) > 0)
            .sort((a, b) => Number(a[0]) - Number(b[0]));
        const totalLevelCasts = rawSpellLevels.reduce((sum, [, v]) => sum + Number(v), 0);
        const maxLevelCasts = rawSpellLevels.reduce((m, [, v]) => Math.max(m, Number(v)), 0);
        const spellLevels = rawSpellLevels.map(([lvl, val], idx) => {
            const pct = totalLevelCasts > 0 ? Math.round((Number(val) / totalLevelCasts) * 100) : 0;
            const barWidth = maxLevelCasts > 0 ? Math.max(4, Math.round((Number(val) / maxLevelCasts) * 100)) : 0;
            return {
                label: RollStats._locSpellLevel(lvl),
                val: this.#fmtExact(Number(val)),
                pct,
                barWidth,
                color: `hsl(${215 + idx * 18}, 75%, 60%)`
            };
        });
        // Skills, saves, tools + raw ability checks
        const skills = Object.entries(s.checks?.skill || {})
            .filter(([, v]) => (v?.total || 0) > 0)
            .sort((a, b) => b[1].total - a[1].total)
            .slice(0, 12)
            .map(([sk, v]) => ({
            label: RollStats._locSkill(sk),
            total: this.#fmtExact(v.total),
            best: v.best || '-'
        }));
        const saves = Object.entries(s.checks?.save || {})
            .filter(([, v]) => (v?.total || 0) > 0)
            .sort((a, b) => b[1].total - a[1].total)
            .map(([abl, v]) => ({
            label: RollStats._locAbl(abl),
            total: this.#fmtExact(v.total),
            successDisplay: `${v.successes || 0}/${v.total}`
        }));
        const otherChecks = [];
        for (const [tl, v] of Object.entries(s.checks?.tool || {})) {
            if ((v?.total || 0) <= 0)
                continue;
            otherChecks.push({
                label: RollStats._locTool(tl),
                total: this.#fmtExact(v.total),
                best: v.best || '-'
            });
        }
        if ((s.checks?.abilityCheck?.total || 0) > 0) {
            otherChecks.push({
                label: t('showstopper.Stats.AbilityChecks'),
                total: this.#fmtExact(s.checks.abilityCheck.total),
                best: s.checks.abilityCheck.best || '-'
            });
        }
        // Combat telemetry breakdown
        const combatFacts = [];
        if ((init.total || 0) > 0) {
            combatFacts.push({
                label: t('showstopper.Stats.Initiative'),
                value: `${RollStats._avg(init.sum || 0, init.total)} (${t('showstopper.Stats.Best')} ${this.#fmtExact(init.best || 0)})`
            });
        }
        if ((combat.turns || 0) > 0) {
            const avgSec = (combat.turnTimeMs || 0) > 0 ? Math.round((combat.turnTimeMs / combat.turns) / 1000) : 0;
            const sUnit = t('showstopper.Stats.SecondsShort', 's');
            combatFacts.push({
                label: t('showstopper.Stats.CombatTurns'),
                value: avgSec > 0 ? `${this.#fmtExact(combat.turns)} (${avgSec}${sUnit})` : this.#fmtExact(combat.turns)
            });
        }
        if ((combat.distanceMoved || 0) > 0) {
            combatFacts.push({ label: t('showstopper.Stats.DistanceMoved'), value: this.#fmtExact(combat.distanceMoved) });
        }
        if ((combat.finishers || 0) > 0) {
            combatFacts.push({ label: t('showstopper.Stats.Finishers'), value: this.#fmtExact(combat.finishers) });
        }
        if ((combat.bossKills || 0) > 0) {
            combatFacts.push({ label: t('showstopper.Stats.BossKills'), value: this.#fmtExact(combat.bossKills) });
        }
        if ((combat.firstBloods || 0) > 0) {
            combatFacts.push({ label: t('showstopper.Stats.FirstBloods'), value: this.#fmtExact(combat.firstBloods) });
        }
        if ((combat.multiKills || 0) > 0) {
            combatFacts.push({ label: t('showstopper.Stats.MultiKills'), value: this.#fmtExact(combat.multiKills) });
        }
        if ((combat.assists || 0) > 0) {
            combatFacts.push({ label: t('showstopper.Stats.Assists'), value: this.#fmtExact(combat.assists) });
        }
        if ((dmg.overkill || 0) > 0) {
            combatFacts.push({ label: t('showstopper.Stats.Overkill'), value: this.#fmtExact(dmg.overkill) });
        }
        if ((dmg.mitigated || 0) > 0) {
            combatFacts.push({ label: t('showstopper.Stats.Mitigated'), value: this.#fmtExact(dmg.mitigated) });
        }
        if ((dmg.dodged || 0) > 0) {
            combatFacts.push({ label: t('showstopper.Stats.Dodged'), value: this.#fmtExact(dmg.dodged) });
        }
        if ((dmg.friendlyFire || 0) > 0) {
            combatFacts.push({ label: t('showstopper.Stats.FriendlyFire'), value: this.#fmtExact(dmg.friendlyFire) });
        }
        if ((streaks.bestHit || 0) >= 2) {
            combatFacts.push({ label: t('showstopper.Stats.BestHitStreak'), value: this.#fmtExact(streaks.bestHit) });
        }
        if ((streaks.bestCrit || 0) >= 2) {
            combatFacts.push({ label: t('showstopper.Stats.BestCritStreak'), value: this.#fmtExact(streaks.bestCrit) });
        }
        // Conditions & actions breakdown
        const activityFacts = [];
        if ((conds.inflictedTotal || 0) > 0) {
            activityFacts.push({ label: t('showstopper.Stats.ConditionsInflicted'), value: this.#fmtExact(conds.inflictedTotal) });
        }
        if ((conds.receivedTotal || 0) > 0) {
            activityFacts.push({ label: t('showstopper.Stats.ConditionsReceived'), value: this.#fmtExact(conds.receivedTotal) });
        }
        if ((conds.buffsGiven || 0) > 0) {
            activityFacts.push({ label: t('showstopper.Stats.BuffsGiven'), value: this.#fmtExact(conds.buffsGiven) });
        }
        if ((heal.revives || 0) > 0) {
            activityFacts.push({ label: t('showstopper.Stats.Revives'), value: this.#fmtExact(heal.revives) });
        }
        if ((actions.reactions || 0) > 0) {
            activityFacts.push({ label: t('showstopper.Stats.Reactions'), value: this.#fmtExact(actions.reactions) });
        }
        if ((actions.bonusActions || 0) > 0) {
            activityFacts.push({ label: t('showstopper.Stats.BonusActions'), value: this.#fmtExact(actions.bonusActions) });
        }
        if ((actions.potions || 0) > 0) {
            activityFacts.push({ label: t('showstopper.Stats.Potions'), value: this.#fmtExact(actions.potions) });
        }
        if ((actions.scrolls || 0) > 0) {
            activityFacts.push({ label: t('showstopper.Stats.Scrolls'), value: this.#fmtExact(actions.scrolls) });
        }
        if ((actions.consumables || 0) > 0 && (actions.consumables > ((actions.potions || 0) + (actions.scrolls || 0)))) {
            activityFacts.push({ label: t('showstopper.Stats.Consumables'), value: this.#fmtExact(actions.consumables) });
        }
        if ((actions.features || 0) > 0) {
            activityFacts.push({ label: t('showstopper.Stats.Features'), value: this.#fmtExact(actions.features) });
        }
        if ((actions.shortRests || 0) > 0 || (actions.longRests || 0) > 0) {
            activityFacts.push({
                label: t('showstopper.Stats.Rests'),
                value: `${this.#fmtExact(actions.shortRests || 0)} / ${this.#fmtExact(actions.longRests || 0)}`
            });
        }
        // Team synergy, dice karma & drama breakdown (only rendered when non-empty)
        const synergyDramaFacts = [];
        if ((syn.clutchAdvGiven || 0) > 0) {
            const dmgSuffix = t('showstopper.Stats.DamageUnits', 'dmg');
            const dmgPart = (syn.clutchAdvDamage || 0) > 0 ? ` (${this.#fmtExact(syn.clutchAdvDamage)} ${dmgSuffix})` : '';
            const tip = (syn.clutchAdvCrits || 0) > 0
                ? `${t('showstopper.Stats.ClutchAdvCrits')} ${this.#fmtExact(syn.clutchAdvCrits)}`
                : '';
            synergyDramaFacts.push({
                label: t('showstopper.Stats.ClutchAdvGiven'),
                value: `${this.#fmtExact(syn.clutchAdvGiven)}${dmgPart}`,
                tooltip: tip,
                toneClass: 'ss-st-tone-emph'
            });
        }
        const totalBonusSaved = (syn.bonusHitsGiven || 0) + (syn.bonusSavesGiven || 0);
        if (totalBonusSaved > 0) {
            const tipParts = [];
            if ((syn.bonusHitsGiven || 0) > 0)
                tipParts.push(`${t('showstopper.Stats.BonusHitsGiven')} ${this.#fmtExact(syn.bonusHitsGiven)}`);
            if ((syn.bonusSavesGiven || 0) > 0)
                tipParts.push(`${t('showstopper.Stats.BonusSavesGiven')} ${this.#fmtExact(syn.bonusSavesGiven)}`);
            synergyDramaFacts.push({
                label: t('showstopper.Stats.BonusRollsSaved'),
                value: this.#fmtExact(totalBonusSaved),
                tooltip: tipParts.join(' · '),
                toneClass: 'ss-st-tone-emph'
            });
        }
        if ((syn.disadvBlocksGiven || 0) > 0) {
            synergyDramaFacts.push({
                label: t('showstopper.Stats.DisadvBlocksGiven'),
                value: this.#fmtExact(syn.disadvBlocksGiven),
                tooltip: '',
                toneClass: 'ss-st-tone-heal'
            });
        }
        if ((syn.tempHpAbsorbed || 0) > 0 || (syn.tempHpSaves || 0) > 0) {
            const tip = (syn.tempHpSaves || 0) > 0
                ? `${t('showstopper.Stats.TempHpSaves')} ${this.#fmtExact(syn.tempHpSaves)}`
                : '';
            synergyDramaFacts.push({
                label: (syn.tempHpAbsorbed || 0) > 0 ? t('showstopper.Stats.TempHpAbsorbed') : t('showstopper.Stats.TempHpSaves'),
                value: (syn.tempHpAbsorbed || 0) > 0
                    ? `${this.#fmtExact(syn.tempHpAbsorbed)} ${t('showstopper.Stats.HpShort', 'HP')}`
                    : this.#fmtExact(syn.tempHpSaves),
                tooltip: tip,
                toneClass: 'ss-st-tone-heal'
            });
        }
        if (syn.pairs && typeof syn.pairs === 'object') {
            let bestPartnerId = '';
            let bestPartnerScore = 0;
            for (const [pId, p] of Object.entries(syn.pairs)) {
                if (!p || typeof p !== 'object')
                    continue;
                const score = (Number(p.revives) || 0) * 10
                    + (Number(p.tempHpSaves) || 0) * 8
                    + (Number(p.clutchAdv) || 0) * 5
                    + (Number(p.disadvBlocks) || 0) * 5
                    + (Number(p.bonusSaves) || 0) * 4
                    + (Number(p.comboKills) || 0) * 4
                    + (Number(p.heals) || 0) * 2
                    + (Number(p.buffs) || 0)
                    + (Number(p.clutchAdvDamage) || 0) / 15;
                if (score > bestPartnerScore) {
                    bestPartnerScore = score;
                    bestPartnerId = pId;
                }
            }
            if (bestPartnerId && bestPartnerScore > 0) {
                const partnerName = RollStats._getCharName(bestPartnerId);
                synergyDramaFacts.push({
                    label: t('showstopper.Stats.TopPartner'),
                    value: partnerName,
                    tooltip: partnerName,
                    toneClass: 'ss-st-tone-emph'
                });
            }
        }
        if ((dice.doubleNat20 || 0) > 0) {
            synergyDramaFacts.push({
                label: t('showstopper.Stats.DoubleNat20'),
                value: this.#fmtExact(dice.doubleNat20),
                tooltip: '',
                toneClass: 'ss-st-tone-nat20'
            });
        }
        if ((dice.doubleNat1 || 0) > 0) {
            synergyDramaFacts.push({
                label: t('showstopper.Stats.DoubleNat1'),
                value: this.#fmtExact(dice.doubleNat1),
                tooltip: '',
                toneClass: 'ss-st-tone-fail'
            });
        }
        if ((dice.stolenCrits || 0) > 0) {
            synergyDramaFacts.push({
                label: t('showstopper.Stats.StolenCrits'),
                value: this.#fmtExact(dice.stolenCrits),
                tooltip: '',
                toneClass: 'ss-st-tone-fail'
            });
        }
        if ((dice.disadvCrits || 0) > 0) {
            synergyDramaFacts.push({
                label: t('showstopper.Stats.DisadvCrits'),
                value: this.#fmtExact(dice.disadvCrits),
                tooltip: '',
                toneClass: 'ss-st-tone-crit'
            });
        }
        if ((dice.advTurnedMissToHit || 0) > 0) {
            synergyDramaFacts.push({
                label: t('showstopper.Stats.AdvTurnedMissToHit'),
                value: this.#fmtExact(dice.advTurnedMissToHit),
                tooltip: '',
                toneClass: ''
            });
        }
        if ((dice.disadvTurnedHitToMiss || 0) > 0) {
            synergyDramaFacts.push({
                label: t('showstopper.Stats.DisadvTurnedHitToMiss'),
                value: this.#fmtExact(dice.disadvTurnedHitToMiss),
                tooltip: '',
                toneClass: ''
            });
        }
        if ((drama.survivedOnBrink || 0) > 0) {
            const minHp = Number(drama.minHpSurvived);
            const minPart = (Number.isFinite(minHp) && minHp > 0 && minHp <= 3)
                ? ` (${t('showstopper.Stats.MinHpShort')} ${minHp} ${t('showstopper.Stats.HpShort', 'HP')})`
                : '';
            synergyDramaFacts.push({
                label: t('showstopper.Stats.SurvivedOnBrink'),
                value: `${this.#fmtExact(drama.survivedOnBrink)}${minPart}`,
                tooltip: '',
                toneClass: 'ss-st-tone-crit'
            });
        }
        if ((drama.survivedTwoDeathFails || 0) > 0) {
            synergyDramaFacts.push({
                label: t('showstopper.Stats.SurvivedTwoDeathFails'),
                value: this.#fmtExact(drama.survivedTwoDeathFails),
                tooltip: '',
                toneClass: 'ss-st-tone-crit'
            });
        }
        if ((drama.deathCritComeback || 0) > 0) {
            synergyDramaFacts.push({
                label: t('showstopper.Stats.DeathCritComeback'),
                value: this.#fmtExact(drama.deathCritComeback),
                tooltip: '',
                toneClass: 'ss-st-tone-nat20'
            });
        }
        if ((drama.vendettas || 0) > 0) {
            synergyDramaFacts.push({
                label: t('showstopper.Stats.Vendettas'),
                value: this.#fmtExact(drama.vendettas),
                tooltip: '',
                toneClass: 'ss-st-tone-emph'
            });
        }
        if (drama.nemesisBySource && typeof drama.nemesisBySource === 'object') {
            let topEnemy = '';
            let topEntry = null;
            let topWeight = 0;
            for (const [enemyName, entry] of Object.entries(drama.nemesisBySource)) {
                if (!entry || typeof entry !== 'object')
                    continue;
                const w = (Number(entry.downs) || 0) * 1000
                    + (Number(entry.killedByMe) || 0) * 500
                    + (Number(entry.damage) || 0)
                    + (Number(entry.hits) || 0) * 5;
                if (w > topWeight) {
                    topWeight = w;
                    topEnemy = enemyName;
                    topEntry = entry;
                }
            }
            if (topEnemy && topEntry && topWeight > 0) {
                const dmgVal = Number(topEntry.damage || 0);
                const valText = dmgVal > 0
                    ? `${topEnemy} (${this.#fmtExact(dmgVal)} ${t('showstopper.Stats.DamageUnits', 'dmg')})`
                    : topEnemy;
                synergyDramaFacts.push({
                    label: t('showstopper.Stats.Nemesis'),
                    value: valText,
                    tooltip: valText,
                    toneClass: (topEntry.downs || 0) > 0 ? 'ss-st-tone-fail' : ''
                });
            }
        }
        if (this.period === 'session') {
            const records = RollStats.getPersonalRecords(charEntry.id);
            if (records.length > 0) {
                synergyDramaFacts.push({
                    label: t('showstopper.Stats.PersonalRecords'),
                    value: this.#fmtExact(records.length),
                    tooltip: '',
                    toneClass: 'ss-st-tone-crit'
                });
            }
        }
        const hasBreakdowns = weapons.length > 0
            || spells.length > 0
            || damageTypes.length > 0
            || spellLevels.length > 0
            || skills.length > 0
            || saves.length > 0
            || otherChecks.length > 0
            || combatFacts.length > 0
            || activityFacts.length > 0
            || synergyDramaFacts.length > 0;
        return {
            id: charEntry.id,
            name: charEntry.name,
            portrait: charEntry.portrait,
            isPC: charEntry.isPC,
            isGM: Boolean(game.user?.isGM),
            partyOverride,
            partyToggleNext: charEntry.isPC ? 'exclude' : 'include',
            partyToggleLabel: charEntry.isPC
                ? t('showstopper.Stats.ExcludeFromParty')
                : t('showstopper.Stats.IncludeInParty'),
            partyToggleIcon: charEntry.isPC ? 'fa-solid fa-user-minus' : 'fa-solid fa-user-plus',
            canOpenSheet,
            chips,
            statGroups,
            hasBreakdowns,
            weapons,
            spells,
            damageTypes,
            spellLevels,
            skills,
            saves,
            otherChecks,
            combatFacts,
            activityFacts,
            synergyDramaFacts,
            labels: {
                weapon: t('TYPES.Item.weapon', 'Weapon'),
                weapons: t('TYPES.Item.weaponPl', t('TYPES.Item.weapon', 'Weapons'))
            }
        };
    }
    #buildRollLogRows() {
        const entries = RollStats._rollLog.slice(-100).reverse();
        const q = this.searchQuery.trim().toLowerCase();
        const timeFmt = new Intl.DateTimeFormat(game.i18n?.lang || undefined, {
            hour: '2-digit',
            minute: '2-digit'
        });
        const catMeta = {
            attack: { icon: 'fa-solid fa-crosshairs', label: t('DND5E.Attack') },
            save: { icon: 'fa-solid fa-shield-halved', label: t('DND5E.SAVE.Title.one', t('DND5E.SAVE.Title.other')) },
            skill: { icon: 'fa-solid fa-compass', label: t('DND5E.Skill') },
            abilityCheck: { icon: 'fa-solid fa-chart-simple', label: t('showstopper.Stats.AbilityChecks') },
            tool: { icon: 'fa-solid fa-screwdriver-wrench', label: t('showstopper.Stats.Tools') },
            deathSave: { icon: 'fa-solid fa-skull', label: t('DND5E.DeathSave') },
            concentration: { icon: 'fa-solid fa-brain', label: t('showstopper.Stats.Concentration') }
        };
        const rows = [];
        for (const e of entries) {
            if (this.pcOnly && !RollStats._isCharPC(e.actorId))
                continue;
            const actorName = RollStats._getCharName(e.actorId);
            const portrait = RollStats._getCharPortrait(e.actorId) || 'icons/svg/mystery-man.svg';
            let rollLabel = '';
            if (e.cat === 'skill')
                rollLabel = RollStats._locSkill(e.name);
            else if (e.cat === 'save' || e.cat === 'abilityCheck')
                rollLabel = RollStats._locAbl(e.name);
            else if (e.cat === 'tool')
                rollLabel = RollStats._locTool(e.name);
            else if (e.cat === 'deathSave')
                rollLabel = t('DND5E.DeathSave');
            else if (e.cat === 'concentration')
                rollLabel = e.name ? `${t('showstopper.Stats.Concentration')} (${RollStats._locAbl(e.name)})` : t('showstopper.Stats.Concentration');
            else
                rollLabel = e.name || catMeta[e.cat]?.label || t('DND5E.Roll');
            if (q && !String(actorName).toLowerCase().includes(q) && !String(rollLabel).toLowerCase().includes(q)) {
                continue;
            }
            const badges = [];
            if (e.nat20)
                badges.push({ tone: 'nat20', label: t('showstopper.Stats.Nat20') });
            if (e.nat1)
                badges.push({ tone: 'nat1', label: t('showstopper.Stats.Nat1') });
            if (e.crit)
                badges.push({ tone: 'crit', label: t('DND5E.CriticalHit') });
            if (e.fumble)
                badges.push({ tone: 'fail', label: t('showstopper.Stats.Fumbles') });
            if (e.success === true)
                badges.push({ tone: 'success', label: t('showstopper.Stats.Success') });
            else if (e.success === false)
                badges.push({ tone: 'fail', label: t('showstopper.Stats.Fail') });
            const hasTotal = e.total !== undefined && e.total !== null;
            const totalDisplay = hasTotal ? e.total : (e.result ?? '-');
            const d20Sub = (hasTotal && e.result && e.result !== e.total) ? `d20: ${e.result}` : '';
            rows.push({
                time: e.time ? timeFmt.format(new Date(e.time)) : '',
                actorId: e.actorId,
                actorName,
                portrait,
                icon: catMeta[e.cat]?.icon || 'fa-solid fa-dice-d20',
                catLabel: catMeta[e.cat]?.label || t('DND5E.Roll'),
                rollLabel,
                totalDisplay,
                d20Sub,
                badges
            });
        }
        return rows;
    }
    async _prepareContext(options) {
        const onlyActiveTab = Boolean(this.element || options?.parts || options?.isFirstRender);
        const needOverview = !onlyActiveTab || this.activeTab === 'overview';
        const needCharacters = !onlyActiveTab || this.activeTab === 'characters';
        const needLog = !onlyActiveTab || this.activeTab === 'log';
        const logRows = needLog ? this.#buildRollLogRows() : [];
        const needChars = needOverview || needCharacters || !RollStats._rollLog.length;
        const allChars = needChars ? this.#buildCharList() : [];
        const view = (needOverview || needCharacters) ? this.#filterAndSortChars(allChars) : [];
        if (needCharacters) {
            if (view.length && (!this.selectedCharId || !view.some(c => c.id === this.selectedCharId))) {
                this.selectedCharId = view[0].id;
            }
            else if (!view.length) {
                this.selectedCharId = null;
            }
        }
        const selectedEntry = needCharacters ? (view.find(c => c.id === this.selectedCharId) || null) : null;
        const characterList = needCharacters
            ? view.map(c => {
                const dealt = this.#fmtStat(c.dmgDealt).text;
                const dmgSuffix = t('showstopper.Stats.DamageUnits', 'dmg');
                return {
                    id: c.id,
                    name: c.name,
                    portrait: c.portrait,
                    isPC: c.isPC,
                    selected: c.id === this.selectedCharId,
                    metaLine: c.dmgDealt > 0
                        ? `${dealt} ${dmgSuffix} · ${this.#fmtExact(c.atkTotal)} ${t('DND5E.AttackPl').toLowerCase()}`
                        : `${this.#fmtExact(c.atkTotal)} ${t('DND5E.AttackPl').toLowerCase()}`
                };
            })
            : [];
        const partyFilter = RollStats.getPartyFilterMode();
        const partyFilterOptions = [
            { value: 'auto', label: t('showstopper.Stats.PartyFilter.Auto'), selected: partyFilter === 'auto' },
            { value: 'primaryParty', label: t('showstopper.Stats.PartyFilter.PrimaryParty'), selected: partyFilter === 'primaryParty' },
            { value: 'assignedOnly', label: t('showstopper.Stats.PartyFilter.AssignedOnly'), selected: partyFilter === 'assignedOnly' },
            { value: 'allOwned', label: t('showstopper.Stats.PartyFilter.AllOwned'), selected: partyFilter === 'allOwned' }
        ];
        this.#renderedTab = onlyActiveTab ? this.activeTab : 'all';
        return {
            isGM: Boolean(game.user?.isGM),
            statsEnabled: Boolean(game.settings.get(MODULE_ID, 'statsEnabled')),
            partyFilterOptions,
            isSession: this.period === 'session',
            isAllTime: this.period === 'all',
            sessionDuration: this.#formatSessionDuration(),
            pcOnly: this.pcOnly,
            searchQuery: this.searchQuery,
            isTabOverview: this.activeTab === 'overview',
            isTabCharacters: this.activeTab === 'characters',
            isTabLog: this.activeTab === 'log',
            hasAnyStats: allChars.length > 0 || RollStats._rollLog.length > 0,
            summaryCards: needOverview ? this.#buildSummaryCards(view) : [],
            overviewCols: needOverview ? this.#buildOverviewCols() : [],
            overviewRows: needOverview ? this.#buildOverviewRows(view) : [],
            characterList,
            detail: needCharacters ? this.#buildDetailContext(selectedEntry) : null,
            logRows
        };
    }
    _onRender(_context, options) {
        const parts = options?.parts || [];
        if (parts.includes('toolbar') || !parts.length) {
            const searchInput = this.element?.querySelector('.ss-st-search__input');
            const clearBtn = this.element?.querySelector('.ss-st-search__clear');
            if (searchInput) {
                searchInput.addEventListener('input', () => {
                    this.searchQuery = searchInput.value || '';
                    if (clearBtn)
                        clearBtn.hidden = !this.searchQuery;
                    if (this.#searchTimer)
                        clearTimeout(this.#searchTimer);
                    this.#searchTimer = setTimeout(() => {
                        this.#searchTimer = null;
                        this.render({ parts: ['body'] });
                    }, 120);
                });
            }
            const enabledInput = this.element?.querySelector('.ss-st-enabled__input');
            if (enabledInput) {
                enabledInput.addEventListener('change', async () => {
                    if (!game.user?.isGM)
                        return;
                    await game.settings.set(MODULE_ID, 'statsEnabled', Boolean(enabledInput.checked));
                });
            }
            const partySelect = this.element?.querySelector('.ss-st-party-select');
            if (partySelect) {
                partySelect.addEventListener('change', async () => {
                    if (!game.user?.isGM)
                        return;
                    await RollStats.setPartyFilterMode(partySelect.value);
                    this.render({ force: true });
                });
            }
            const tabList = this.element?.querySelector('.ss-st-tabs');
            if (tabList) {
                tabList.addEventListener('keydown', (e) => {
                    const tabs = [...tabList.querySelectorAll('[role="tab"]')];
                    const idx = tabs.indexOf(e.target);
                    if (idx === -1)
                        return;
                    let nextIdx = -1;
                    if (e.key === 'ArrowRight')
                        nextIdx = (idx + 1) % tabs.length;
                    else if (e.key === 'ArrowLeft')
                        nextIdx = (idx - 1 + tabs.length) % tabs.length;
                    else if (e.key === 'Home')
                        nextIdx = 0;
                    else if (e.key === 'End')
                        nextIdx = tabs.length - 1;
                    if (nextIdx === -1)
                        return;
                    e.preventDefault();
                    const nextTab = tabs[nextIdx];
                    nextTab.focus();
                    this.activateTab(nextTab.dataset.tab);
                });
            }
        }
    }
    activateTab(tabId) {
        if (!tabId || tabId === this.activeTab)
            return;
        this.activeTab = tabId;
        const root = this.element;
        if (!root)
            return;
        root.querySelectorAll('.ss-st-tab[role="tab"]').forEach(btn => {
            const active = btn.dataset.tab === tabId;
            btn.classList.toggle('active', active);
            btn.setAttribute('aria-selected', String(active));
            btn.setAttribute('tabindex', active ? '0' : '-1');
        });
        root.querySelectorAll('.ss-st-panel[role="tabpanel"]').forEach(panel => {
            panel.hidden = panel.dataset.tabPanel !== tabId;
        });
        if (this.#renderedTab !== 'all' && this.#renderedTab !== tabId) {
            this.render({ parts: ['body'] });
        }
    }
    clearSearch() {
        if (this.#searchTimer) {
            clearTimeout(this.#searchTimer);
            this.#searchTimer = null;
        }
        this.searchQuery = '';
        const input = this.element?.querySelector('.ss-st-search__input');
        const clearBtn = this.element?.querySelector('.ss-st-search__clear');
        if (input) {
            input.value = '';
            input.focus();
        }
        if (clearBtn)
            clearBtn.hidden = true;
        this.render({ parts: ['body'] });
    }
    static #onSwitchTab(_event, target) {
        const tabId = target?.dataset?.tab;
        if (tabId)
            this.activateTab(tabId);
    }
    static #onSetPeriod(_event, target) {
        const period = target?.dataset?.period;
        if (!period || period === this.period)
            return;
        this.period = period;
        this.render({ force: true });
    }
    static #onSetFilter(_event, target) {
        const pcOnly = target?.dataset?.filter === 'pc';
        if (pcOnly === this.pcOnly)
            return;
        this.pcOnly = pcOnly;
        this.render({ force: true });
    }
    static #onClearSearch() {
        this.clearSearch();
    }
    static #onSortTable(_event, target) {
        const sortKey = target?.dataset?.sortKey;
        const sortType = target?.dataset?.sortType || 'number';
        const th = target?.closest('th');
        const table = th?.closest('table');
        const tbody = table?.tBodies?.[0];
        if (!sortKey || !th || !table || !tbody)
            return;
        const colIdx = th.cellIndex;
        const nextDir = this.sortKey === sortKey
            ? (this.sortDir === 'asc' ? 'desc' : 'asc')
            : (sortType === 'text' ? 'asc' : 'desc');
        this.sortKey = sortKey;
        this.sortDir = nextDir;
        table.querySelectorAll('thead th[scope="col"]').forEach(header => {
            header.removeAttribute('aria-sort');
            const icon = header.querySelector('.ss-st-sort-icon');
            if (icon)
                icon.className = 'fa-solid fa-sort ss-st-sort-icon';
        });
        th.setAttribute('aria-sort', nextDir === 'asc' ? 'ascending' : 'descending');
        const activeIcon = th.querySelector('.ss-st-sort-icon');
        if (activeIcon)
            activeIcon.className = `fa-solid ${nextDir === 'asc' ? 'fa-sort-up' : 'fa-sort-down'} ss-st-sort-icon`;
        const rows = [...tbody.rows];
        const collator = new Intl.Collator(game.i18n?.lang || undefined, { numeric: true, sensitivity: 'base' });
        const dir = nextDir === 'asc' ? 1 : -1;
        rows.sort((a, b) => {
            const av = a.cells[colIdx]?.dataset.value ?? a.cells[colIdx]?.textContent?.trim() ?? '';
            const bv = b.cells[colIdx]?.dataset.value ?? b.cells[colIdx]?.textContent?.trim() ?? '';
            if (sortType === 'number') {
                const na = Number(av);
                const nb = Number(bv);
                if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb)
                    return (na - nb) * dir;
            }
            else {
                const cmp = collator.compare(av, bv);
                if (cmp !== 0)
                    return cmp * dir;
            }
            const nameA = a.cells[0]?.dataset.value ?? '';
            const nameB = b.cells[0]?.dataset.value ?? '';
            return collator.compare(nameA, nameB);
        });
        for (const row of rows) {
            if (typeof tbody.moveBefore === 'function') {
                tbody.moveBefore(row, null);
            }
            else {
                tbody.appendChild(row);
            }
        }
        const status = this.element?.querySelector('[data-sort-status]');
        if (status) {
            const colLabel = target.querySelector('span')?.textContent?.trim() || sortKey;
            status.textContent = tf(nextDir === 'asc' ? 'showstopper.Stats.SortedAsc' : 'showstopper.Stats.SortedDesc', {
                column: colLabel
            });
        }
    }
    static #onSelectChar(_event, target) {
        const charId = target?.closest('[data-char]')?.dataset.char;
        if (!charId)
            return;
        this.selectCharacter(charId);
    }
    static #onOpenSheet(_event, target) {
        const charId = target?.closest('[data-char]')?.dataset.char || this.selectedCharId;
        if (!charId)
            return;
        const actor = RollStats._resolveStatActor(charId);
        actor?.sheet?.render({ force: true });
    }
    static #onExportChar(_event, target) {
        const charId = target?.closest('[data-char]')?.dataset.char || this.selectedCharId;
        if (charId)
            RollStats._exportToChat(charId, this.period);
    }
    static #onExportSummary() {
        RollStats._exportSummaryToChat(this.period, this.pcOnly);
    }
    static async #onTogglePartyOverride(_event, target) {
        if (!game.user?.isGM)
            return;
        const charId = target?.closest('[data-char]')?.dataset.char || this.selectedCharId;
        const nextMode = target?.dataset?.mode;
        if (!charId || (nextMode !== 'include' && nextMode !== 'exclude'))
            return;
        const current = RollStats.getPartyOverride(charId);
        const resolved = current && current !== nextMode ? null : nextMode;
        await RollStats.setPartyOverride(charId, resolved);
        this.render({ force: true });
    }
    static async #onPurgeChar(_event, target) {
        if (!game.user?.isGM)
            return;
        const charId = target?.closest('[data-char]')?.dataset.char || this.selectedCharId;
        if (!charId)
            return;
        const confirmed = await foundry.applications.api.DialogV2.confirm({
            window: { title: 'showstopper.Stats.ConfirmPurgeCharTitle', icon: 'fa-solid fa-trash-can' },
            content: `<p class="ss-dialog-text">${tf('showstopper.Stats.ConfirmPurgeCharContent', { name: RollStats._esc(RollStats._getCharName(charId)) })}</p>`
        });
        if (!confirmed)
            return;
        await RollStats.purgeActorStats(charId);
        if (this.selectedCharId === charId)
            this.selectedCharId = null;
        this.render({ force: true });
    }
    static async #onPurgeNonParty() {
        if (!game.user?.isGM)
            return;
        const confirmed = await foundry.applications.api.DialogV2.confirm({
            window: { title: 'showstopper.Stats.ConfirmPurgeNonPartyTitle', icon: 'fa-solid fa-broom' },
            content: `<p class="ss-dialog-text">${t('showstopper.Stats.ConfirmPurgeNonPartyContent')}</p>`
        });
        if (!confirmed)
            return;
        const count = await RollStats.purgeNonPartyStats();
        ui.notifications?.info?.(tf('showstopper.Stats.PurgeNonPartyDone', { count: String(count) }));
        this.render({ force: true });
    }
    static async #onNewSession() {
        await RollStats.newSession();
        this.expandedChars.clear();
        this.render({ force: true });
    }
    static async #onResetStats() {
        await RollStats.resetStats();
        this.expandedChars.clear();
        this.selectedCharId = null;
        this.render({ force: true });
    }
}
export { StatsApp };
