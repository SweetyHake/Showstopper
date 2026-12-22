// Stat tracker smoke test outside Foundry: verifies attacks, AoE damage,
// healing (overheal/tempHP/midi-undo), summon attribution (dnd5e/CAT/CPR),
// death saves, unlinked token key dedup, weapon flags, and StatsApp aggregation.
// Run: node scripts/stat-tracker/_smoke.mjs

import assert from 'node:assert/strict';

/* ------------------------------ Foundry stubs ------------------------------ */

function getProperty(obj, path) {
  if (!obj || !path) return undefined;
  return path.split('.').reduce((acc, k) => (acc == null ? undefined : acc[k]), obj);
}

function setProperty(obj, path, value) {
  const parts = path.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const p = parts[i];
    if (cur[p] == null || typeof cur[p] !== 'object') cur[p] = {};
    cur = cur[p];
  }
  cur[parts[parts.length - 1]] = value;
  return true;
}

function hasProperty(obj, path) {
  return getProperty(obj, path) !== undefined;
}

function deepClone(val) {
  if (val == null || typeof val !== 'object') return val;
  return structuredClone(val);
}

const hooksMap = new Map();
globalThis.Hooks = {
  on(name, fn) {
    if (!hooksMap.has(name)) hooksMap.set(name, []);
    hooksMap.get(name).push(fn);
  },
  once(name, fn) {
    this.on(name, fn);
  },
  call(name, ...args) {
    for (const fn of hooksMap.get(name) || []) {
      if (fn(...args) === false) return false;
    }
    return true;
  }
};

globalThis.window = { addEventListener() {} };
globalThis.CONST = { DOCUMENT_OWNERSHIP_LEVELS: { OBSERVER: 2 } };

class D20Roll {
  constructor({ total = 15, result = 10, results = null, modifiers = [], terms = null, isCritical = false, isFumble = false, hasAdvantage = false, hasDisadvantage = false, options = {}, formula = '1d20 + 5' } = {}) {
    this.total = total;
    this.formula = formula;
    this.isCritical = isCritical;
    this.isFumble = isFumble;
    this.hasAdvantage = hasAdvantage;
    this.hasDisadvantage = hasDisadvantage;
    this.options = options;
    this.validD20Roll = true;
    const d20Die = {
      faces: 20,
      modifiers,
      results: Array.isArray(results) ? results : [{ result, active: true }]
    };
    this.dice = [d20Die];
    if (Array.isArray(terms)) {
      this.terms = [d20Die, ...terms];
      for (const t of terms) {
        if (t?.faces) this.dice.push(t);
      }
    }
  }
}

class DamageRoll {
  constructor({ total = 10, type = 'slashing', types = null, formula = '2d6 + 3' } = {}) {
    this.total = total;
    this.formula = formula;
    this.options = types ? { types } : (type ? { type } : {});
    this.dice = [{ faces: 6, results: [{ result: 4, active: true }] }];
  }
}

globalThis.CONFIG = {
  Dice: { D20Roll, DamageRoll },
  DND5E: {
    healingTypes: { healing: { label: 'Healing' }, temphp: { label: 'Temp HP' } },
    damageTypes: {
      slashing: { label: 'Slashing' },
      piercing: { label: 'Piercing' },
      fire: { label: 'Fire' }
    },
    abilities: { con: { label: 'Constitution' }, dex: { label: 'Dexterity' } },
    skills: { prc: { label: 'Perception' } },
    spellLevels: { 0: 'Cantrip', 3: '3rd Level', 4: '4th Level' }
  }
};

const uuidRegistry = new Map();

class FakeItem {
  constructor({ id, uuid, name, type = 'weapon', level = 0, baseItem = '', actor = null }) {
    this.id = id;
    this.uuid = uuid;
    this.documentName = 'Item';
    this.name = name;
    this.type = type;
    this.actor = actor;
    this.parent = actor;
    this.flags = {};
    this.system = { level, type: { baseItem } };
    uuidRegistry.set(uuid, this);
  }
  getFlag(scope, key) { return getProperty(this.flags?.[scope], key); }
  async setFlag(scope, key, val) {
    this.flags[scope] ??= {};
    setProperty(this.flags[scope], key, deepClone(val));
    return this;
  }
  async unsetFlag(scope, key) {
    if (this.flags?.[scope]) delete this.flags[scope][key];
    return this;
  }
}

class Actor {
  constructor({ id, uuid, name, type = 'character', hp = 30, maxHp = 30, temp = 0, hasPlayerOwner = true, isToken = false, token = null, flags = {} }) {
    this.id = id;
    this.uuid = uuid || `Actor.${id}`;
    this.name = name;
    this.type = type;
    this.hasPlayerOwner = hasPlayerOwner;
    this.isToken = isToken;
    this.token = token;
    this.flags = deepClone(flags);
    this.items = [];
    this.effects = [];
    this.img = 'portraits/hero.webp';
    this.sheet = { render() {} };
    this.system = {
      attributes: {
        hp: { value: hp, max: maxHp, effectiveMax: maxHp, temp },
        concentration: { ability: 'con' }
      }
    };
    uuidRegistry.set(this.uuid, this);
  }
  addItem(opts) {
    const item = new FakeItem({ ...opts, uuid: opts.uuid || `${this.uuid}.Item.${opts.id}`, actor: this });
    this.items.push(item);
    return item;
  }
  testUserPermission() { return true; }
  getFlag(scope, key) {
    if (this.isToken && this.token) {
      return getProperty(this.token.actorData?.flags?.[scope], key) ?? getProperty(this.flags?.[scope], key);
    }
    return getProperty(this.flags?.[scope], key);
  }
  async setFlag(scope, key, val) {
    const cloned = deepClone(val);
    if (this.isToken && this.token) {
      this.token.actorData.flags[scope] ??= {};
      setProperty(this.token.actorData.flags[scope], key, cloned);
    } else {
      this.flags[scope] ??= {};
      setProperty(this.flags[scope], key, cloned);
    }
    return this;
  }
  async unsetFlag(scope, key) {
    if (this.isToken && this.token?.actorData?.flags?.[scope]) {
      delete this.token.actorData.flags[scope][key];
    }
    if (this.flags?.[scope]) delete this.flags[scope][key];
    return this;
  }
}

globalThis.Actor = Actor;
globalThis.fromUuidSync = (uuid) => uuidRegistry.get(uuid) ?? null;

class FakeApplicationV2 {
  constructor() { this.element = null; }
  async render() { return this; }
  async close() {}
}

const appInstances = new Map();
globalThis.foundry = {
  utils: { getProperty, setProperty, hasProperty, deepClone },
  applications: {
    instances: appInstances,
    api: {
      ApplicationV2: FakeApplicationV2,
      HandlebarsApplicationMixin: (Base) => class extends Base {},
      DialogV2: { confirm: async () => true }
    }
  }
};

const settingsStore = new Map([
  ['showstopper.stats', {}],
  ['showstopper.statsEnabled', true],
  ['showstopper.statsPartyFilter', 'auto'],
  ['showstopper.statsLog', []]
]);

const actorsMap = new Map();
actorsMap[Symbol.iterator] = function* () { yield* this.values(); };

const messagesList = [];
let midiActive = false;

globalThis.ChatMessage = {
  create: async (msg) => { messagesList.push(msg); return msg; },
  getWhisperRecipients: () => [{ id: 'gm1' }]
};

globalThis.ui = { notifications: { info() {}, warn() {} } };

globalThis.game = {
  user: { id: 'gm1', isGM: true, active: true },
  users: Object.assign([{ id: 'gm1', isGM: true, active: true }], {
    activeGM: { id: 'gm1', isGM: true, active: true }
  }),
  system: { id: 'dnd5e', version: '6.0.6' },
  dnd5e: { config: CONFIG.DND5E },
  modules: {
    get(id) {
      if (id === 'midi-qol') return { active: midiActive };
      return undefined;
    }
  },
  settings: {
    register() {},
    registerMenu() {},
    get(scope, key) { return settingsStore.get(`${scope}.${key}`); },
    async set(scope, key, val) { settingsStore.set(`${scope}.${key}`, deepClone(val)); return val; }
  },
  i18n: {
    lang: 'ru',
    localize: (k) => k,
    format: (k, d) => `${k}:${JSON.stringify(d)}`
  },
  actors: {
    get: (id) => actorsMap.get(id),
    [Symbol.iterator]: function* () { yield* actorsMap.values(); }
  },
  scenes: [],
  messages: { contents: messagesList, [Symbol.iterator]: function* () { yield* messagesList; } },
  socket: { on() {}, emit() {} }
};

/* ------------------------------ Load modules ------------------------------ */

const { RollStats } = await import('./roll-stats.mjs');
const { StatsApp } = await import('./stats-app.mjs');
await RollStats.init();

/* ------------------------------ Fixtures ------------------------------ */

function makeLinkedActor(id, name, opts = {}) {
  const a = new Actor({ id, name, ...opts });
  actorsMap.set(id, a);
  return a;
}

function makeUnlinkedToken(sceneId, tokenId, baseActorId, name, opts = {}) {
  const tokenDoc = {
    id: tokenId,
    uuid: `Scene.${sceneId}.Token.${tokenId}`,
    actorId: baseActorId,
    actorLink: false,
    actorData: { flags: deepClone(opts.actorDataFlags || {}) },
    flags: deepClone(opts.tokenFlags || {}),
    texture: { src: 'tokens/goblin.webp' },
    actor: null
  };
  const synth = new Actor({
    id: baseActorId,
    uuid: `${tokenDoc.uuid}.Actor.${baseActorId}`,
    name,
    type: 'npc',
    hasPlayerOwner: false,
    isToken: true,
    token: tokenDoc,
    ...opts
  });
  tokenDoc.actor = synth;
  uuidRegistry.set(tokenDoc.uuid, tokenDoc);
  let scene = game.scenes.find(s => s.id === sceneId);
  if (!scene) {
    scene = { id: sceneId, tokens: [] };
    game.scenes.push(scene);
  }
  scene.tokens.push(tokenDoc);
  return { tokenDoc, actor: synth };
}

function applyHpUpdate(actor, updates) {
  const oldHp = actor.system.attributes.hp.value;
  const newHp = updates['system.attributes.hp.value'];
  if (newHp !== undefined) {
    RollStats._onPreUpdateActor(actor, { system: { attributes: { hp: { value: newHp } } } }, {}, 'gm1');
    actor.system.attributes.hp.value = newHp;
  }
  if (updates['system.attributes.hp.temp'] !== undefined) {
    actor.system.attributes.hp.temp = updates['system.attributes.hp.temp'];
  }
  return oldHp;
}

/* ------------------------------ 1. Weapon Attacks & Kills ------------------------------ */

const fighter = makeLinkedActor('fighter1', 'Fighter', { hp: 40, maxHp: 40 });
const greatsword = fighter.addItem({ id: 'gs1', name: 'Greatsword', type: 'weapon', baseItem: 'greatsword' });

const { actor: goblin1 } = makeUnlinkedToken('sc1', 'tokGob1', 'baseGob', 'Goblin 1', { hp: 20, maxHp: 20, temp: 5 });

// 1a. Activity attack roll + dnd5e 6.0 attack message (must deduplicate to 1 attack)
const atkRoll1 = new D20Roll({ total: 25, result: 20, isCritical: true });
RollStats._onAttackRoll([atkRoll1], { subject: { actor: fighter, item: greatsword } });
RollStats._onPreCreateChatMessage({
  id: null,
  type: 'attack',
  author: { id: 'gm1' },
  speaker: { actor: fighter.id },
  system: { item: { uuid: greatsword.uuid } },
  getAssociatedItem: () => greatsword,
  rolls: [new D20Roll({ total: 25, result: 20, isCritical: true })]
}, {}, 'gm1');

assert.equal(RollStats._getPeriodData(fighter.uuid, 'session').attacks.total, 1, 'Activity + preCreate attack must dedup to 1');
assert.equal(RollStats._getPeriodData(fighter.uuid, 'session').attacks.crits, 1, 'Crit recorded');

// 1b. Two identical standalone attacks via preCreateChatMessage (message.id === null) must BOTH count
RollStats._onPreCreateChatMessage({
  id: null,
  type: 'attack',
  author: { id: 'gm1' },
  speaker: { actor: fighter.id },
  system: { item: { uuid: greatsword.uuid } },
  getAssociatedItem: () => greatsword,
  rolls: [new D20Roll({ total: 14, result: 9 })]
}, {}, 'gm1');
RollStats._onPreCreateChatMessage({
  id: null,
  type: 'attack',
  author: { id: 'gm1' },
  speaker: { actor: fighter.id },
  system: { item: { uuid: greatsword.uuid } },
  getAssociatedItem: () => greatsword,
  rolls: [new D20Roll({ total: 14, result: 9 })]
}, {}, 'gm1');
assert.equal(RollStats._getPeriodData(fighter.uuid, 'session').attacks.total, 3, 'Two identical standalone attacks must not collapse on null id');

// 1c. Damage application in dnd5e 6.0 (no legacy flags.dnd5e.item.uuid; 5 tempHP + 7 HP = 12)
const dmgMsg1 = {
  type: 'damage',
  speaker: { actor: fighter.id },
  system: { item: { uuid: greatsword.uuid } },
  getAssociatedItem: () => greatsword,
  rolls: [new DamageRoll({ total: 12, type: 'slashing' })]
};
const upd1 = { 'system.attributes.hp.temp': 0, 'system.attributes.hp.value': 13 };
RollStats._onPreApplyDamage(goblin1, 12, upd1, { originatingMessage: dmgMsg1 });
applyHpUpdate(goblin1, upd1);

assert.equal(RollStats._getPeriodData(fighter.uuid, 'session').damage.dealt, 12, 'Hit damage includes tempHP + HP lost');
assert.equal(RollStats._getPeriodData(goblin1.uuid, 'session').damage.taken, 12, 'Goblin taken matches dealt');

// Immediate weapon stats BEFORE 5s debounce flush
const preFlushWeapons = RollStats._getWeaponEntries(fighter);
assert.equal(preFlushWeapons.length, 1);
assert.equal(preFlushWeapons[0].total, 3);
assert.equal(preFlushWeapons[0].damage, 12, 'Weapon damage available immediately from pending repository');

// 1d. Lethal blow with overkill (40 raw damage into 13 remaining HP -> 13 effective damage + 1 kill)
const updKill = { 'system.attributes.hp.temp': 0, 'system.attributes.hp.value': 0 };
RollStats._onPreApplyDamage(goblin1, 40, updKill, { originatingMessage: dmgMsg1 });
applyHpUpdate(goblin1, updKill);

assert.equal(RollStats._getPeriodData(fighter.uuid, 'session').damage.dealt, 25, 'Overkill clamped to remaining 13 HP');
assert.equal(RollStats._getPeriodData(fighter.uuid, 'session').kills, 1, 'Kill counted in core dnd5e');

// Hitting already dead corpse (0 HP -> 0 HP) adds 0 damage and 0 kills
RollStats._onPreApplyDamage(goblin1, 20, { 'system.attributes.hp.temp': 0, 'system.attributes.hp.value': 0 }, { originatingMessage: dmgMsg1 });
assert.equal(RollStats._getPeriodData(fighter.uuid, 'session').damage.dealt, 25, 'Corpse hit ignored');
assert.equal(RollStats._getPeriodData(fighter.uuid, 'session').kills, 1, 'Corpse kill ignored');

// Unlinked token key deduplication across flush + subsequent mutation
await RollStats._flushFlags();
RollStats._track(goblin1, 'save', { ability: 'dex', total: 10, dieResult: 8 });
const gobIds = RollStats._getAllCharIds().filter(id => id.includes('tokGob1'));
assert.equal(gobIds.length, 1, 'Unlinked token must have exactly one canonical stat key');

/* ------------------------------ 2. AoE Damage & Upcast ------------------------------ */

const wizard = makeLinkedActor('wizard1', 'Wizard', { hp: 28, maxHp: 28 });
const fireball = wizard.addItem({ id: 'fb1', name: 'Fireball', type: 'spell', level: 3 });

const usageCard = {
  id: 'msgFbUsage',
  type: 'usage',
  speaker: { actor: wizard.id },
  system: { level: 4, item: { uuid: fireball.uuid } },
  getAssociatedItem: () => fireball,
  rolls: [new D20Roll({ total: 18, result: 12 })], // e.g. merged card d20 roll must NOT pollute types.unknown
  getAssociatedRolls: (kind) => (kind === 'damage' ? [new DamageRoll({ total: 28, type: 'fire' })] : [])
};

RollStats._onPostUseActivity({ item: fireball, actor: wizard, type: 'save' }, {}, { message: usageCard });
assert.equal(RollStats._getPeriodData(wizard.uuid, 'session').spells.byLevel['4'], 1, 'Upcast 4th-level slot recorded');

const { actor: orc1 } = makeUnlinkedToken('sc1', 'tokOrc1', 'baseOrc', 'Orc 1', { hp: 30, maxHp: 30 });
const { actor: orc2 } = makeUnlinkedToken('sc1', 'tokOrc2', 'baseOrc', 'Orc 2', { hp: 30, maxHp: 30 });
const { actor: fireElem } = makeUnlinkedToken('sc1', 'tokElem', 'baseElem', 'Fire Elemental', { hp: 40, maxHp: 40 });
const { actor: kobold } = makeUnlinkedToken('sc1', 'tokKob', 'baseKob', 'Kobold', { hp: 6, maxHp: 6 });

// Failed save (28), half save (14), immune (0), lethal clamp (6 + kill)
RollStats._onPreApplyDamage(orc1, 28, { 'system.attributes.hp.value': 2, 'system.attributes.hp.temp': 0 }, { origin: usageCard });
applyHpUpdate(orc1, { 'system.attributes.hp.value': 2, 'system.attributes.hp.temp': 0 });

RollStats._onPreApplyDamage(orc2, 14, { 'system.attributes.hp.value': 16, 'system.attributes.hp.temp': 0 }, { origin: usageCard });
applyHpUpdate(orc2, { 'system.attributes.hp.value': 16, 'system.attributes.hp.temp': 0 });

RollStats._onPreApplyDamage(fireElem, 0, { 'system.attributes.hp.value': 40, 'system.attributes.hp.temp': 0 }, { origin: usageCard });

RollStats._onPreApplyDamage(kobold, 28, { 'system.attributes.hp.value': 0, 'system.attributes.hp.temp': 0 }, { origin: usageCard });
applyHpUpdate(kobold, { 'system.attributes.hp.value': 0, 'system.attributes.hp.temp': 0 });

const wizStats = RollStats._getPeriodData(wizard.uuid, 'session');
assert.equal(wizStats.damage.dealt, 48, 'AoE total dealt = 28 + 14 + 0 + 6');
assert.equal(wizStats.damage.byType.fire, 48, 'AoE fire damage matches dealt without D20Roll unknown pollution');
assert.equal(wizStats.damage.byType.unknown, undefined, 'No unknown damage from D20Roll');
assert.equal(wizStats.spells.byName['Fireball'].damage, 48, 'Spell damage attributed to Fireball');
assert.equal(wizStats.kills, 1, 'AoE kill counted');

/* ------------------------------ 3. Healing & Midi-QOL Undo ------------------------------ */

const cleric = makeLinkedActor('cleric1', 'Cleric', { hp: 35, maxHp: 35 });
const cureWounds = cleric.addItem({ id: 'cw1', name: 'Cure Wounds', type: 'spell', level: 1 });
const healCard = {
  id: 'msgHeal1',
  uuid: 'ChatMessage.msgHeal1',
  type: 'damage',
  speaker: { actor: cleric.id },
  system: { item: { uuid: cureWounds.uuid } },
  getAssociatedItem: () => cureWounds,
  getAssociatedActivity: () => ({ type: 'heal' }),
  rolls: [new DamageRoll({ total: 25, type: 'healing' })]
};
uuidRegistry.set(healCard.uuid, healCard);

// 3a. Fighter at 38/40 healed for raw -25 -> actual healed must be strictly 2!
fighter.system.attributes.hp.value = 38;
RollStats._onPreApplyDamage(fighter, -25, { 'system.attributes.hp.value': 40, 'system.attributes.hp.temp': 0 }, { originatingMessage: healCard });
applyHpUpdate(fighter, { 'system.attributes.hp.value': 40, 'system.attributes.hp.temp': 0 });

assert.equal(RollStats._getPeriodData(fighter.uuid, 'session').healing.received, 2, 'Overheal clamped to 2 actual HP');
assert.equal(RollStats._getPeriodData(cleric.uuid, 'session').healing.given, 2, 'Healer given clamped to 2 actual HP');

// 3b. Heal at full HP (40/40) -> 0
RollStats._onPreApplyDamage(fighter, -15, { 'system.attributes.hp.value': 40, 'system.attributes.hp.temp': 0 }, { originatingMessage: healCard });
assert.equal(RollStats._getPeriodData(cleric.uuid, 'session').healing.given, 2, 'Full HP overheal adds 0');

// 3c. Pure TempHP grant (40/40, temp 0 -> 10) -> 0 healing
RollStats._onPreApplyDamage(fighter, 0, { 'system.attributes.hp.value': 40, 'system.attributes.hp.temp': 10 }, { originatingMessage: healCard });
applyHpUpdate(fighter, { 'system.attributes.hp.value': 40, 'system.attributes.hp.temp': 10 });
assert.equal(RollStats._getPeriodData(fighter.uuid, 'session').healing.received, 2, 'TempHP grant is not healing');

// 3d. Manual multiplier -1 on a weapon damage card must NOT credit attacker with healing.given
orc1.system.attributes.hp.value = 10;
RollStats._onPreApplyDamage(orc1, -5, { 'system.attributes.hp.value': 15, 'system.attributes.hp.temp': 0 }, { originatingMessage: dmgMsg1, multiplier: -1 });
applyHpUpdate(orc1, { 'system.attributes.hp.value': 15, 'system.attributes.hp.temp': 0 });
assert.equal(RollStats._getPeriodData(fighter.uuid, 'session').healing.given, 0, 'Negative multiplier on weapon card does not make attacker a healer');

// 3e. Midi-QOL Undo of damage and Undo of 0->8 healing (no fake healing, no fake down)
midiActive = true;
const midiUndoCard = {
  id: 'midiDmgCard',
  flags: {
    'midi-qol': {
      itemCardUuid: 'ChatMessage.fbCard',
      undoDamage: [{
        actorUuid: orc2.uuid,
        oldHP: 30,
        newHP: 16,
        oldTempHP: 0,
        newTempHP: 0,
        calcDamageOptions: { midi: { sourceActorUuid: wizard.uuid, itemCardUuid: 'ChatMessage.fbCard' } }
      }]
    }
  }
};
messagesList.push(midiUndoCard);

// Revert orc2 from 16 back to 30
RollStats._onPreApplyDamage(
  orc2,
  16 - 30,
  { 'system.attributes.hp.value': 30, 'system.attributes.hp.temp': 0 },
  { origin: usageCard, midi: { sourceActorUuid: wizard.uuid, itemCardUuid: 'ChatMessage.fbCard' } }
);
applyHpUpdate(orc2, { 'system.attributes.hp.value': 30, 'system.attributes.hp.temp': 0 });

assert.equal(RollStats._getPeriodData(orc2.uuid, 'session').healing.received, 0, 'Midi Undo of damage must NOT log healing');
assert.equal(RollStats._getPeriodData(orc2.uuid, 'session').damage.taken, 0, 'Midi Undo rolled back orc2 taken damage');
assert.equal(RollStats._getPeriodData(wizard.uuid, 'session').damage.dealt, 34, 'Midi Undo rolled back wizard dealt damage (48 - 14 = 34)');

// Heal downed fighter 0 -> 8, then Midi Undo 8 -> 0 (must not trigger fake down)
fighter.system.attributes.hp.value = 0;
fighter.system.attributes.hp.temp = 0;
const downsBefore = RollStats._getPeriodData(fighter.uuid, 'session').damage.downs;
RollStats._onPreApplyDamage(
  fighter,
  -8,
  { 'system.attributes.hp.value': 8, 'system.attributes.hp.temp': 0 },
  { origin: healCard, midi: { sourceActorUuid: cleric.uuid, itemCardUuid: healCard.uuid } }
);
applyHpUpdate(fighter, { 'system.attributes.hp.value': 8, 'system.attributes.hp.temp': 0 });
assert.equal(RollStats._getPeriodData(cleric.uuid, 'session').healing.given, 10, 'Cleric healing given = 2 + 8');

messagesList.push({
  id: 'midiHealUndoCard',
  flags: {
    'midi-qol': {
      itemCardUuid: healCard.uuid,
      undoDamage: [{
        actorUuid: fighter.uuid,
        oldHP: 0,
        newHP: 8,
        oldTempHP: 0,
        newTempHP: 0,
        calcDamageOptions: { midi: { sourceActorUuid: cleric.uuid, itemCardUuid: healCard.uuid } }
      }]
    }
  }
});

RollStats._onPreApplyDamage(
  fighter,
  8,
  { 'system.attributes.hp.value': 0, 'system.attributes.hp.temp': 0 },
  { origin: healCard, midi: { sourceActorUuid: cleric.uuid, itemCardUuid: healCard.uuid } }
);
applyHpUpdate(fighter, { 'system.attributes.hp.value': 0, 'system.attributes.hp.temp': 0 });

assert.equal(RollStats._getPeriodData(cleric.uuid, 'session').healing.given, 2, 'Midi Undo rolled back cleric healing given');
assert.equal(RollStats._getPeriodData(fighter.uuid, 'session').damage.downs, downsBefore, 'Midi Undo of 0->8 heal did NOT add a fake down');
midiActive = false;

/* ------------------------------ 4. Summoned Creatures ------------------------------ */

const druid = makeLinkedActor('druid1', 'Druid', { hp: 32, maxHp: 32 });
const conjureAnimals = druid.addItem({ id: 'ca1', name: 'Conjure Animals', type: 'spell', level: 3 });
const animateDead = druid.addItem({ id: 'ad1', name: 'Animate Dead', type: 'spell', level: 3 });

// 4a. Native dnd5e summon (with player ownership = true, must still NOT be treated as PC)
const { actor: wolf } = makeUnlinkedToken('sc1', 'tokWolf', 'baseWolf', 'Dire Wolf (Summon)', {
  hp: 37,
  maxHp: 37,
  hasPlayerOwner: true,
  actorDataFlags: {
    dnd5e: { summon: { origin: `${conjureAnimals.uuid}.Activity.sum1`, level: 3 } }
  }
});

assert.equal(RollStats._isCharPC(wolf.uuid), false, 'Summon with player ownership must NOT be classified as PC');

const wolfBiteMsg = {
  type: 'damage',
  speaker: { scene: 'sc1', token: 'tokWolf', actor: 'baseWolf' },
  rolls: [new DamageRoll({ total: 15, type: 'piercing' })]
};
orc1.system.attributes.hp.value = 11;
RollStats._onPreApplyDamage(orc1, 15, { 'system.attributes.hp.value': 0, 'system.attributes.hp.temp': 0 }, { originatingMessage: wolfBiteMsg });
applyHpUpdate(orc1, { 'system.attributes.hp.value': 0, 'system.attributes.hp.temp': 0 });

// 4b. CAT summon (temporary actor deleted afterwards)
const catSkeleton = new Actor({
  id: 'tempSkel',
  name: 'Skeleton (CAT)',
  type: 'npc',
  hasPlayerOwner: true,
  flags: {
    cat: { summon: { owner: druid.uuid, sourceDocument: animateDead.uuid } }
  }
});
actorsMap.set(catSkeleton.id, catSkeleton);
const skelMsg = {
  type: 'damage',
  speaker: { actor: catSkeleton.id },
  rolls: [new DamageRoll({ total: 7, type: 'piercing' })]
};
RollStats._onPreApplyDamage(fireElem, 7, { 'system.attributes.hp.value': 33, 'system.attributes.hp.temp': 0 }, { originatingMessage: skelMsg });
applyHpUpdate(fireElem, { 'system.attributes.hp.value': 33, 'system.attributes.hp.temp': 0 });

// Delete CAT temporary summon actor — Druid keeps all attributed stats!
actorsMap.delete(catSkeleton.id);
uuidRegistry.delete(catSkeleton.uuid);

// 4c. CPR healing spirit summon (token flag)
const { actor: healSpirit } = makeUnlinkedToken('sc1', 'tokSpirit', 'baseSpirit', 'Healing Spirit', {
  hp: 10,
  maxHp: 10,
  hasPlayerOwner: true,
  tokenFlags: { 'chris-premades': { summonerUuid: druid.uuid } }
});
const spiritHealMsg = {
  type: 'damage',
  speaker: { scene: 'sc1', token: 'tokSpirit', actor: 'baseSpirit' },
  getAssociatedActivity: () => ({ type: 'heal' }),
  rolls: [new DamageRoll({ total: 9, type: 'healing' })]
};
fighter.system.attributes.hp.value = 10;
RollStats._onPreApplyDamage(fighter, -9, { 'system.attributes.hp.value': 19, 'system.attributes.hp.temp': 0 }, { originatingMessage: spiritHealMsg });
applyHpUpdate(fighter, { 'system.attributes.hp.value': 19, 'system.attributes.hp.temp': 0 });

const druidStats = RollStats._getPeriodData(druid.uuid, 'session');
assert.equal(druidStats.damage.dealt, 18, 'Druid dealt includes Wolf (11) + CAT Skeleton (7)');
assert.equal(druidStats.damage.summonDealt, 18, 'Druid summonDealt tracks summon portion');
assert.equal(druidStats.kills, 1, 'Wolf kill credited to Druid');
assert.equal(druidStats.spells.byName['Conjure Animals'].damage, 11, 'Wolf damage credited to Conjure Animals');
assert.equal(druidStats.spells.byName['Animate Dead'].damage, 7, 'Skeleton damage credited to Animate Dead');
assert.equal(druidStats.healing.given, 9, 'Healing Spirit heal credited to Druid');
assert.equal(druidStats.healing.summonGiven, 9, 'Druid summonGiven tracks summon healing');

/* ------------------------------ 5. Death Saves, Zero Total & StatsApp UI ------------------------------ */

// Nat 1 death save with +9 bonus (total 10 >= 10) MUST still be a failure!
RollStats._onDeathSave([new D20Roll({ total: 10, result: 1, options: { target: 10 } })], { subject: fighter });
const fDs = RollStats._getPeriodData(fighter.uuid, 'session').deathSaves;
assert.equal(fDs.failures, 1, 'Nat 1 death save with +9 bonus must fail');
assert.equal(fDs.successes, 0, 'Nat 1 death save must not succeed');
assert.equal(fDs.critFail, 1, 'Nat 1 death save increments critFail');

// Skill check with total === 0 (d20 = 2, modifier -2) must display 0 in log, not 2
RollStats._onSkillCheck([new D20Roll({ total: 0, result: 2 })], { subject: fighter, skill: 'prc' });

const app = new StatsApp();
app.pcOnly = false;
const ctxAll = await app._prepareContext();

// Cleric overview row must show healingGiven (2) in Healing column, even though cleric received 0 healing!
const clericRow = ctxAll.overviewRows.find(r => r.id === cleric.uuid);
assert.equal(clericRow.healingRaw, 2, 'Overview Healing column shows healing.given for healer');

// Druid overview row shows summon damage tooltip
const druidRow = ctxAll.overviewRows.find(r => r.id === druid.uuid);
assert.ok(druidRow.dmgDealtTip.includes('18'), 'Druid damage tooltip shows summon damage');

// KPI summary card under "All" filter must NOT double-count Wolf's 11 damage & 1 kill alongside Druid
// Expected total dealt across all actors: Fighter (25) + Wizard (34) + Druid (18, includes Wolf 11 + deleted Skel 7) = 77
assert.equal(ctxAll.summaryCards[1].value, '77', 'KPI Damage Dealt does not double-count summon when summoner is in view');
assert.ok(ctxAll.summaryCards[1].sub.includes('3'), 'KPI Kills = Fighter(1) + Wizard(1) + Druid(1) = 3 without Wolf double-count');

// Zero-total roll log check
const zeroLogRow = ctxAll.logRows[0];
assert.equal(zeroLogRow.totalDisplay, 0, 'Roll with total === 0 displays 0 instead of falling back to die result');
assert.equal(zeroLogRow.d20Sub, 'd20: 2', 'd20 subtitle shown when total is 0 and die was 2');

/* ------------------------------ 6. Unassigned GM characters & inactive session PCs ------------------------------ */

// Character sheet owned only by GM (hasPlayerOwner: false) MUST NOT be classified as PC
const gmNpcChar = makeLinkedActor('gmChar1', 'GM Ally (Character Sheet)', { type: 'character', hasPlayerOwner: false });
assert.equal(RollStats._isCharPC(gmNpcChar.uuid), false, 'Unassigned character actor (GM only) must NOT be classified as PC');

// Verify explicit non-GM user ownership check when players exist in game.users
const origUsers = game.users;
const aliceHero = makeLinkedActor('aliceHero', 'Alice PC', { type: 'character', hasPlayerOwner: true });
const unassignedHero = makeLinkedActor('unassignedHero', 'Unassigned GM PC', { type: 'character', hasPlayerOwner: false });
aliceHero.testUserPermission = (u, lvl) => lvl === 'OWNER' && u.id === 'player1';
unassignedHero.testUserPermission = () => false;
game.users = [
  { id: 'gm1', isGM: true, active: true, character: null },
  { id: 'player1', isGM: false, active: true, character: aliceHero }
];
assert.equal(RollStats._isCharPC(aliceHero.uuid), true, 'Character assigned to non-GM player IS classified as PC');
assert.equal(RollStats._isCharPC(unassignedHero.uuid), false, 'Unassigned character with non-GM users present is NOT classified as PC');

// Synthetic unlinked token sharing `.id` with a PC must NOT match via bare id when not owned
const aliceClone = new Actor({
  id: aliceHero.id,
  uuid: 'Scene.s1.Token.clone1.Actor.aliceHero',
  name: 'Alice Illusion',
  type: 'character',
  hasPlayerOwner: false,
  isToken: true
});
aliceClone.testUserPermission = () => false;
assert.equal(RollStats._hasPlayerOwner(aliceClone), false, 'Unlinked synthetic token sharing PC id must NOT inherit PC ownership via bare id');

game.users = origUsers;

// Inactive PC with lifetime history but ZERO activity in current session must NOT appear in session list
const benchHero = makeLinkedActor('bench1', 'Benched Hero', { type: 'character', hasPlayerOwner: true });
await benchHero.setFlag('showstopper', 'statTracker', {
  session: RollStats._freshActorData(),
  lifetime: { ...RollStats._freshActorData(), attacks: { total: 12, crits: 1, fumbles: 0, nat20: 1, nat1: 0, adv: 0, dis: 0 }, damage: { dealt: 95, summonDealt: 0, taken: 30, downs: 0, byType: { slashing: 95 } } }
});
RollStats._bumpDataRev();

const appSession = new StatsApp();
appSession.pcOnly = true;
appSession.period = 'session';
const ctxSessionPC = await appSession._prepareContext();
assert.equal(ctxSessionPC.overviewRows.some(r => r.id === benchHero.uuid), false, 'Inactive hero with 0 rolls in session must NOT appear in session PC list');
assert.equal(ctxSessionPC.overviewRows.some(r => r.id === gmNpcChar.uuid), false, 'Unassigned GM character must NOT appear in PC list');
assert.equal(ctxSessionPC.overviewRows.some(r => r.id === fighter.uuid), true, 'Active hero appears in session PC list');

const appAllTime = new StatsApp();
appAllTime.pcOnly = true;
appAllTime.period = 'all';
const ctxAllTimePC = await appAllTime._prepareContext();
assert.equal(ctxAllTimePC.overviewRows.some(r => r.id === benchHero.uuid), true, 'Benched hero with lifetime stats DOES appear in all-time PC list');

/* ------------------------------ 7. 3-Tier Anti-Junk Filtering & Polymorph ------------------------------ */

const prevUsers7 = game.users;
const playerA = { id: 'playerA', name: 'Alice', color: '#ff8800', isGM: false, active: true, character: fighter };
const playerB = { id: 'playerB', name: 'Bob', color: '#38bdf8', isGM: false, active: true, character: wizard };
game.users = Object.assign([
  { id: 'gm1', name: 'GM', isGM: true, active: true, character: null },
  playerA,
  playerB
], { activeGM: { id: 'gm1', isGM: true, active: true } });

// 7a. Non-character types with explicit player OWNER must NEVER be classified as party members
for (const badType of ['npc', 'vehicle', 'group', 'encounter', 'faction']) {
  const badActor = makeLinkedActor(`bad_${badType}`, `Bad ${badType}`, { type: badType, hasPlayerOwner: true });
  badActor.ownership = { default: 0, playerA: 3 };
  assert.equal(RollStats.isPartyMember(badActor), false, `type=${badType} with player OWNER must NOT be party member`);
}
// group/encounter/faction must not even be tracked
const encActor = makeLinkedActor('enc1', 'Encounter Sheet', { type: 'encounter', hasPlayerOwner: true });
RollStats._track(encActor, 'attack', { total: 15, dieResult: 10 });
assert.equal(RollStats._getPeriodData(encActor.uuid, 'session'), null, 'encounter actor must not accumulate stats');

// 7b. Loot / Item Piles actor (even type=character + player OWNER) must be excluded & untracked
const lootChest = makeLinkedActor('loot1', 'Party Chest', {
  type: 'character',
  hasPlayerOwner: true,
  flags: { 'item-piles': { data: { enabled: true } } }
});
lootChest.ownership = { default: 3, playerA: 3 };
assert.equal(RollStats.isPartyMember(lootChest), false, 'item-piles loot actor must NOT be party member');
RollStats._track(lootChest, 'attack', { total: 10, dieResult: 5 });
assert.equal(RollStats._getPeriodData(lootChest.uuid, 'session'), null, 'item-piles actor must not be tracked');

// 7c. Default OWNER (ownership.default = 3) without explicit per-user OWNER must NOT be party member
const sharedMule = makeLinkedActor('mule1', 'Shared Mule', { type: 'character', hasPlayerOwner: true });
sharedMule.ownership = { default: 3 };
assert.equal(RollStats.isPartyMember(sharedMule), false, 'ownership.default=3 alone must NOT make actor a party member');

// 7d. Unlinked synthetic token of type=character with player OWNER must NOT be party member
const { actor: echoClone } = makeUnlinkedToken('sc1', 'tokEcho', 'fighter1', 'Echo Clone', {
  type: 'character',
  hasPlayerOwner: true
});
echoClone.ownership = { default: 0, playerA: 3 };
assert.equal(RollStats.isPartyMember(echoClone), false, 'Unlinked synthetic character token must NOT be party member');

// 7e. Polymorph / Wild Shape transparently redirects ALL stats to originalActor and does NOT down original
const bearForm = makeLinkedActor('bearForm1', 'Brown Bear (Druid)', {
  type: 'npc',
  hp: 34,
  maxHp: 34,
  hasPlayerOwner: true,
  flags: { dnd5e: { isPolymorphed: true, originalActor: druid.id } }
});
bearForm.ownership = { default: 0, playerA: 3 };
assert.equal(RollStats.isPartyMember(bearForm), false, 'Polymorphed temp actor must NOT be party member');
assert.equal(RollStats.resolveCanonicalActor(bearForm).uuid, druid.uuid, 'Polymorphed actor resolves to originalActor');

const druidAtkBefore = RollStats._getPeriodData(druid.uuid, 'session').attacks.total;
const druidDealtBefore = RollStats._getPeriodData(druid.uuid, 'session').damage.dealt;
const druidDownsBefore = RollStats._getPeriodData(druid.uuid, 'session').damage.downs;
RollStats._onAttackRoll([new D20Roll({ total: 19, result: 14 })], { subject: { actor: bearForm, item: null, actionType: 'mwak' } });
assert.equal(RollStats._getPeriodData(druid.uuid, 'session').attacks.total, druidAtkBefore + 1, 'Wild Shape attack credited to Druid');
assert.equal(RollStats._getPeriodData(bearForm.uuid, 'session'), null, 'Temp bear actor stores zero separate stats');

const bearHitMsg = { speaker: { actor: bearForm.id }, rolls: [new DamageRoll({ total: 11, type: 'slashing' })] };
const { actor: band1 } = makeUnlinkedToken('sc1', 'tokBand1', 'baseBand', 'Bandit', { hp: 20, maxHp: 20 });
RollStats._onPreApplyDamage(band1, 11, { 'system.attributes.hp.value': 9, 'system.attributes.hp.temp': 0 }, { originatingMessage: bearHitMsg });
assert.equal(RollStats._getPeriodData(druid.uuid, 'session').damage.dealt, druidDealtBefore + 11, 'Wild Shape damage credited to Druid');

// Dropping bear form to 0 HP must NOT count as a down on Druid
RollStats._onPreApplyDamage(bearForm, 40, { 'system.attributes.hp.value': 0, 'system.attributes.hp.temp': 0 }, {});
applyHpUpdate(bearForm, { 'system.attributes.hp.value': 0 });
assert.equal(RollStats._getPeriodData(druid.uuid, 'session').damage.downs, druidDownsBefore, 'Dropping Wild Shape form to 0 HP must NOT count as PC down');

// 7f. Primary Party filter & explicit per-actor overrides
const backupPC = makeLinkedActor('backup1', 'Retired PC', { type: 'character', hasPlayerOwner: true });
backupPC.ownership = { default: 0, playerA: 3 };
game.actors.party = {
  id: 'party1',
  system: { members: { ids: new Set([fighter.id, wizard.id, cleric.id, druid.id]) } }
};
assert.equal(RollStats.isPartyMember(fighter), true, 'Primary Party member passes in auto mode');
assert.equal(RollStats.isPartyMember(backupPC), false, 'Non-party owned character excluded when Primary Party is configured');

// Explicit include on an NPC companion & explicit exclude on a PC
const sidekick = makeLinkedActor('sidekick1', 'Droop', { type: 'npc', hasPlayerOwner: false });
await RollStats.setPartyOverride(sidekick, 'include');
assert.equal(RollStats.isPartyMember(sidekick), true, 'Explicit include override admits NPC sidekick');
await RollStats.setPartyOverride(cleric, 'exclude');
assert.equal(RollStats.isPartyMember(cleric), false, 'Explicit exclude override removes PC from party');
await RollStats.setPartyOverride(cleric, null);
await RollStats.setPartyOverride(sidekick, null);
assert.equal(RollStats.isPartyMember(cleric), true, 'Clearing exclude restores PC');

// 7g. Portrait resolver (skips stubs & videos, supports ring.subject.texture) + Actor Meta
const videoHero = makeLinkedActor('vidHero', 'Video Hero', { type: 'character', hasPlayerOwner: true });
videoHero.img = 'icons/svg/mystery-man.svg';
videoHero.prototypeToken = {
  texture: { src: 'tokens/animated.webm' },
  ring: { subject: { texture: 'portraits/ring-art.webp' } }
};
assert.equal(RollStats._getCharPortrait(videoHero.uuid), 'portraits/ring-art.webp', 'Portrait skips stub & video, uses ring.subject.texture');
videoHero.prototypeToken.ring.subject.texture = 'icons/svg/mystery-man.svg';
assert.equal(RollStats._getCharPortrait(videoHero.uuid), '', 'Portrait returns empty string when only stubs/videos exist');

fighter.classes = { fighter: { name: 'Fighter', system: { levels: 5 } } };
fighter.system.details = { level: 5, race: { name: 'Human' } };
fighter.system.abilities = { str: { value: 18 }, dex: { value: 14 }, con: { value: 16 }, int: { value: 10 }, wis: { value: 12 }, cha: { value: 10 } };
const fMeta = RollStats.getActorMeta(fighter.uuid);
assert.equal(fMeta.classLabel, 'Fighter 5');
assert.equal(fMeta.level, 5);
assert.equal(fMeta.species, 'Human');
assert.equal(fMeta.playerName, 'Alice');
assert.equal(fMeta.abilities.str, 18);

/* ------------------------------ 8. Extended v2 Metrics & Bug Fixes ------------------------------ */

const rogue = makeLinkedActor('rogue1', 'Rogue', { hp: 30, maxHp: 30, hasPlayerOwner: true });
rogue.ownership = { default: 0, playerB: 3 };
game.actors.party.system.members.ids.add(rogue.id);
const dagger = rogue.addItem({ id: 'dag1', name: 'Dagger', type: 'weapon', baseItem: 'dagger' });
dagger.system.actionType = 'mwak';

// 8a. Dedup bug fix: _onAttackRoll with item.uuid + preCreateChatMessage WITHOUT itemUuid must still dedup!
const dupRoll = new D20Roll({ total: 21, result: 19, isCritical: true }); // expanded crit (19, not nat20)!
RollStats._onAttackRoll([dupRoll], { subject: { actor: rogue, item: dagger, attack: { type: { value: 'melee' } } } });
RollStats._onPreCreateChatMessage({
  id: 'msgDup1',
  type: 'attack',
  author: { id: 'gm1' },
  speaker: { actor: rogue.id },
  rolls: [new D20Roll({ total: 21, result: 19, isCritical: true })]
}, {}, 'gm1');
const rStats = RollStats._getPeriodData(rogue.uuid, 'session');
assert.equal(rStats.attacks.total, 1, 'Attack dedup works even when message lacks itemUuid');
assert.equal(rStats.attacks.expandedCrits, 1, 'Expanded crit (19 on crit range) tracked separately from nat20');
assert.equal(rStats.attacks.melee, 1, 'Melee delivery tracked');
assert.equal(rStats.attacks.weaponAttacks, 1, 'Weapon attack tracked');
assert.equal(rStats.dice.d20Sum, 19, 'd20Sum tracked');
assert.equal(rStats.dice.d20Count, 1, 'd20Count tracked');
assert.equal(rStats.dice.highRolls, 1, 'highRolls (>=18) tracked');

// 8b. Concentration cancel bug fix: cancelled concentration dialog must NOT swallow next regular save!
RollStats._onPreRollSavingThrow({ subject: rogue, hookNames: ['concentration', 'SavingThrow'] }, {}, {});
RollStats._onSavingThrow([new D20Roll({ total: 15, result: 12, options: { target: 15 } })], { subject: rogue, ability: 'dex' });
assert.equal(rStats.saveSummary.total, 1, 'Regular save after cancelled concentration prompt is NOT swallowed');
assert.equal(rStats.saveSummary.successes, 1, 'Regular save success tracked');
assert.equal(rStats.dice.clutchSuccesses, 1, 'Exact DC match increments clutchSuccesses');
assert.equal(rStats.streaks.bestSaveSuccess, 1, 'Save success streak tracked');

// 8c. Midi-QOL AttackRollComplete outcomes (hit/miss/nearMiss/barelyHit + defender dodged/barelyDodged + streaks)
midiActive = true;
const { actor: boss } = makeUnlinkedToken('sc1', 'tokBoss', 'baseBoss', 'Dragon Boss', { hp: 100, maxHp: 100 });
boss.system.attributes.ac = { value: 18 };
boss.system.resources = { legact: { max: 3 }, legres: { max: 3 } };
const bossTok = { id: 'tokBoss', actor: boss };
// 2 hits in a row (first exactly AC 18 -> barelyHit + clutchSuccess)
RollStats._onMidiAttackComplete({ actor: rogue, targets: [bossTok], hitTargets: new Set([bossTok]), attackTotal: 18, isCritical: false });
RollStats._onMidiAttackComplete({ actor: rogue, targets: [bossTok], hitTargets: new Set([bossTok]), attackTotal: 22, isCritical: false });
// 1 miss by 1 (17 vs AC 18 -> nearMiss + nearFail + defender dodged + barelyDodged)
RollStats._onMidiAttackComplete({ actor: rogue, targets: [bossTok], hitTargets: new Set(), attackTotal: 17, isCritical: false });
assert.equal(rStats.attacks.hits, 2);
assert.equal(rStats.attacks.misses, 1);
assert.equal(rStats.attacks.barelyHit, 1);
assert.equal(rStats.attacks.nearMisses, 1);
assert.equal(rStats.streaks.bestHit, 2);
assert.equal(rStats.streaks.curHit, 0);
assert.equal(rStats.streaks.bestMiss, 1);
assert.equal(RollStats._getPeriodData(boss.uuid, 'session').damage.dodged, 1, 'Defender dodged tracked');
assert.equal(RollStats._getPeriodData(boss.uuid, 'session').damage.barelyDodged, 1, 'Defender barelyDodged tracked');
midiActive = false;

// 8d. Combat lifecycle: initiative, combatStart (first/last), turns & turnTime, movement, assists, firstBlood, bossKill, multiKill, finishers
const combat = {
  id: 'cmb1',
  started: true,
  round: 1,
  turn: 0,
  combatants: [
    { id: 'cRogue', actor: rogue, initiative: 22, parent: { id: 'cmb1' } },
    { id: 'cFighter', actor: fighter, initiative: 12, parent: { id: 'cmb1' } },
    { id: 'cBoss', actor: boss, initiative: 5, parent: { id: 'cmb1' } }
  ],
  combatant: { id: 'cRogue', actor: rogue }
};
game.combat = combat;
RollStats._onRollInitiative(rogue, [combat.combatants[0]]);
RollStats._onRollInitiative(fighter, [combat.combatants[1]]);
RollStats._onCombatStart(combat);
assert.equal(rStats.combat.initiative.best, 22);
assert.equal(rStats.combat.initiative.worst, 22);
assert.equal(rStats.combat.initiative.firstCount, 1, 'Highest initiative gets firstCount');
assert.equal(RollStats._getPeriodData(boss.uuid, 'session').combat.initiative.lastCount, 1, 'Lowest initiative gets lastCount');
assert.equal(rStats.combat.combats, 1);

// Turn change -> credits rogue with 1 turn
RollStats._combatRuntime.activeTurnStartMs = Date.now() - 5000;
combat.combatant = combat.combatants[1];
RollStats._onCombatTurnChange(combat);
assert.equal(rStats.combat.turns, 1);
assert.ok(rStats.combat.turnTimeMs >= 4000, 'Turn time tracked');

// In-combat movement (300px on 100px=5ft grid -> 15ft; teleport ignored)
const moveTokDoc = { id: 'tokRogue', x: 100, y: 100, actor: rogue, parent: { grid: { size: 100, distance: 5 } } };
RollStats._onPreUpdateToken(moveTokDoc, { x: 400 }, {});
moveTokDoc.x = 400;
RollStats._onUpdateTokenMove(moveTokDoc, { x: 400 }, {});
RollStats._onPreUpdateToken(moveTokDoc, { x: 1000 }, { teleport: true });
moveTokDoc.x = 1000;
RollStats._onUpdateTokenMove(moveTokDoc, { x: 1000 }, { teleport: true });
assert.equal(rStats.combat.distanceMoved, 15, 'In-combat movement measured; teleport ignored');

// 8e. calculateDamage mitigation + maxHit + overkill + bossKill + firstBlood + assist + friendlyFire
const rogueDmgCard = { speaker: { actor: rogue.id }, getAssociatedItem: () => dagger, rolls: [new DamageRoll({ total: 40, type: 'piercing' })] };
const fighterDmgCard = { speaker: { actor: fighter.id }, getAssociatedItem: () => greatsword, rolls: [new DamageRoll({ total: 120, type: 'slashing' })] };
// Fighter damages boss first (40 pre -> 20 post via resistance -> 20 mitigated on boss!)
RollStats._onPreCalculateDamage(boss, [{ value: 40, type: 'slashing' }], { multiplier: 1 });
RollStats._onCalculateDamage(boss, [{ value: 20, type: 'slashing', active: { resistance: true } }], { multiplier: 1 });
RollStats._onPreApplyDamage(boss, 20, { 'system.attributes.hp.value': 80, 'system.attributes.hp.temp': 0 }, { originatingMessage: fighterDmgCard });
boss.system.attributes.hp.value = 80;
assert.equal(RollStats._getPeriodData(boss.uuid, 'session').damage.mitigated, 20, 'Mitigated damage tracked from calculateDamage');

// Rogue finishes boss from 80 HP with 105 raw damage -> 80 effective, 25 overkill, bossKill=1, firstBlood=1, Fighter gets assist=1!
RollStats._onPreApplyDamage(boss, 105, { 'system.attributes.hp.value': 0, 'system.attributes.hp.temp': 0 }, { originatingMessage: rogueDmgCard });
boss.system.attributes.hp.value = 0;
assert.equal(rStats.damage.maxHit, 80);
assert.equal(rStats.damage.maxHitSource, 'Dagger');
assert.equal(rStats.damage.overkill, 25);
assert.equal(rStats.combat.bossKills, 1);
assert.equal(rStats.combat.firstBloods, 1);
assert.equal(RollStats._getPeriodData(fighter.uuid, 'session').combat.assists, 1, 'Fighter credited with assist on boss kill');

// Finisher tracking (including secondary-GM guard so 2+ GMs never double-count)
RollStats.recordFinisher(rogue, boss, 'dagger-backstab');
const origUser = game.user;
game.user = { id: 'gm2', isGM: true, active: true }; // not activeGM ('gm1')
RollStats.recordFinisher(rogue, boss, 'dagger-backstab');
game.user = origUser;
assert.equal(rStats.combat.finishers, 1, 'Finisher execution recorded once even with secondary GM');

// Friendly fire (wizard damages rogue for 10)
const ffMsg = { speaker: { actor: wizard.id }, getAssociatedItem: () => fireball, rolls: [new DamageRoll({ total: 10, type: 'fire' })] };
RollStats._onPreApplyDamage(rogue, 10, { 'system.attributes.hp.value': 20, 'system.attributes.hp.temp': 0 }, { originatingMessage: ffMsg });
rogue.system.attributes.hp.value = 20;
assert.equal(RollStats._getPeriodData(wizard.uuid, 'session').damage.friendlyFire, 10, 'Friendly fire tracked');

// 8f. Healing depth: revive from 0 HP + tempHP + overheal
rogue.system.attributes.hp.value = 0;
RollStats._onPreApplyDamage(rogue, -15, { 'system.attributes.hp.value': 15, 'system.attributes.hp.temp': 0 }, { originatingMessage: healCard });
rogue.system.attributes.hp.value = 15;
assert.equal(RollStats._getPeriodData(cleric.uuid, 'session').healing.revives, 1, 'Healer revive tracked');
assert.equal(RollStats._getPeriodData(cleric.uuid, 'session').healing.ally, 17, 'Ally healing tracked (2 on Fighter + 15 on Rogue)');
assert.equal(rStats.healing.revived, 1, 'Target revived count tracked');
assert.equal(RollStats._getPeriodData(fighter.uuid, 'session').healing.tempHpReceived, 10, 'TempHP received tracked from earlier test');
assert.equal(RollStats._getPeriodData(cleric.uuid, 'session').healing.tempHpGiven, 10, 'TempHP given tracked from earlier test');

// 8g. Spells school/upcast/cantrip + actions (reaction, potion, rest, hitDie) + conditions & buffs
const shieldSpell = wizard.addItem({ id: 'sh1', name: 'Shield', type: 'spell', level: 1 });
shieldSpell.system.school = 'abj';
RollStats._onPostUseActivity({ item: shieldSpell, actor: wizard, type: 'utility', activation: { type: 'reaction' } }, {}, { message: { id: 'mSh1', system: { level: 2 } } });
const potion = rogue.addItem({ id: 'pot1', name: 'Potion of Healing', type: 'consumable' });
potion.system.type = { value: 'potion' };
RollStats._onPostUseActivity({ item: potion, actor: rogue, type: 'heal', activation: { type: 'bonus' } }, {}, { message: { id: 'mPot1' } });
RollStats._onRestCompleted(rogue, { longRest: false }, { type: 'short' });
RollStats._onRollHitDie([new DamageRoll({ total: 6 })], { subject: rogue });
const wStatsNow = RollStats._getPeriodData(wizard.uuid, 'session');
assert.equal(wStatsNow.spells.upcasts, 2, 'Spell upcasts tracked (Fireball 3->4 + Shield 1->2)');
assert.equal(wStatsNow.spells.bySchool.abj, 1, 'Spell school tracked');
assert.equal(wStatsNow.actions.reactions, 1, 'Reaction tracked');
assert.equal(rStats.actions.bonusActions, 1, 'Bonus action tracked');
assert.equal(rStats.actions.potions, 1, 'Potion tracked by system.type.value');
assert.equal(rStats.actions.shortRests, 1, 'Short rest tracked');
assert.equal(rStats.actions.hitDiceRolled, 1, 'Hit die tracked');

RollStats._onCreateActiveEffect({ parent: boss, disabled: false, statuses: new Set(['stunned']), origin: rogue.uuid });
RollStats._onCreateActiveEffect({ parent: fighter, disabled: false, statuses: new Set(), origin: cleric.uuid });
assert.equal(rStats.conditions.inflictedTotal, 1, 'Inflicted condition tracked');
assert.equal(rStats.conditions.inflicted.stunned, 1);
assert.equal(RollStats._getPeriodData(boss.uuid, 'session').conditions.receivedTotal, 1, 'Received condition tracked');
assert.equal(RollStats._getPeriodData(cleric.uuid, 'session').conditions.buffsGiven, 1, 'Ally buff tracked');

// 8h. _sum() MAX_KEYS / MIN_KEYS / LIVE_KEYS / maxHitSource & session rotation
const mergedTest = RollStats._sum(
  {
    damage: { dealt: 50, maxHit: 30, maxHitSource: 'Sword' },
    streaks: { curHit: 3, bestHit: 4 },
    combat: { initiative: { total: 1, sum: 18, best: 18, worst: 18, firstCount: 1, lastCount: 0 } }
  },
  {
    damage: { dealt: 40, maxHit: 25, maxHitSource: 'Dagger' },
    streaks: { curHit: 2, bestHit: 2 },
    combat: { initiative: { total: 1, sum: 7, best: 7, worst: 7, firstCount: 0, lastCount: 1 } }
  }
);
assert.equal(mergedTest.damage.dealt, 90, 'Summed field adds');
assert.equal(mergedTest.damage.maxHit, 30, 'MAX_KEYS takes Math.max');
assert.equal(mergedTest.damage.maxHitSource, 'Sword', 'maxHitSource follows higher maxHit');
assert.equal(mergedTest.streaks.bestHit, 4, 'bestHit takes Math.max');
assert.equal(mergedTest.streaks.curHit, 2, 'LIVE_KEYS takes session value, does NOT sum');
assert.equal(mergedTest.combat.initiative.worst, 7, 'MIN_KEYS takes Math.min');

// 8i. Retroactive purgeNonPartyStats removes NPCs/boss/goblins/summons while keeping party PCs intact
const purgedCount = await RollStats.purgeNonPartyStats();
assert.ok(purgedCount >= 1, 'purgeNonPartyStats removed non-party actors');
assert.equal(RollStats._getPeriodData(boss.uuid, 'session'), null, 'Boss stats purged');
assert.ok(RollStats._getPeriodData(rogue.uuid, 'session')?.damage.maxHit === 80, 'Party PC Rogue stats preserved after purge');
const partyIds = RollStats.getPartyActorIds({ period: 'session' });
assert.ok(partyIds.includes(rogue.uuid) && partyIds.includes(fighter.uuid), 'getPartyActorIds includes active PCs');
assert.equal(partyIds.includes(boss.uuid), false, 'getPartyActorIds excludes NPCs');

// 8j. StatsApp context includes new combatFacts, activityFacts & partyFilterOptions
const appV2 = new StatsApp(rogue.uuid);
appV2.pcOnly = true;
const ctxV2 = await appV2._prepareContext();
assert.ok(ctxV2.partyFilterOptions.length === 4, 'StatsApp exposes 4 party filter options');
assert.ok(ctxV2.detail.combatFacts.length > 0, 'StatsApp detail includes combatFacts');
assert.ok(ctxV2.detail.activityFacts.length > 0, 'StatsApp detail includes activityFacts');
await appV2.close();

// 8k. Session rotation merges lifetime with MAX/MIN and zeroes LIVE streaks + clears session
await RollStats._rotateSession('2099-01-01');
const rogueSessionAfter = RollStats._getPeriodData(rogue.uuid, 'session');
const rogueAllAfter = RollStats._getPeriodData(rogue.uuid, 'all');
assert.equal(rogueSessionAfter.damage.dealt, 0, 'Session reset after rotation');
assert.equal(rogueAllAfter.damage.maxHit, 80, 'Lifetime preserves maxHit after rotation');
assert.equal(rogueAllAfter.damage.maxHitSource, 'Dagger', 'Lifetime preserves maxHitSource after rotation');
assert.equal(rogueAllAfter.streaks.bestHit, 2, 'Lifetime preserves bestHit after rotation');
assert.equal(rogueAllAfter.streaks.curMiss, 0, 'Lifetime zeroes live streaks on rotation');
assert.equal(rogueAllAfter.combat.initiative.worst, 22, 'Lifetime preserves worst initiative');

// 8l. Single-actor purgeActorStats
await RollStats.purgeActorStats(rogue.uuid);
assert.equal(RollStats._getPeriodData(rogue.uuid, 'all'), null, 'purgeActorStats wipes single actor completely');

/* ------------------------------ 9. Session Idle Auto-Reset (No Midnight Reset) ------------------------------ */

const HOUR_MS = 3600_000;
const idleHero = makeLinkedActor('idleHero1', 'Idle Hero', { hp: 30, maxHp: 30 });
const idleSword = idleHero.addItem({ id: 'idleSw1', name: 'Longsword', type: 'weapon', baseItem: 'longsword' });

// 9a. Fresh/empty session after rotation does NOT trigger unnecessary rotation even when sessionStart is old
await RollStats._rotateSession('2026-01-01');
assert.equal(RollStats._store.lastActivityAt, null, 'Rotation clears lastActivityAt to null');
RollStats._store.currentDate = '2026-01-01';
RollStats._store.sessionStart = Date.now() - 48 * HOUR_MS;
assert.equal(RollStats._shouldRotateByIdle(), false, 'Empty session does not rotate even if sessionStart is 48h old');
assert.equal(await RollStats._maybeRotateByIdle(), false, 'Empty session skips idle rotation');

// 9b. Track activity -> updates lastActivityAt; crossing midnight (yesterday currentDate) with fresh activity MUST NOT rotate
assert.equal(RollStats.getSessionIdleHours(), 6, 'Idle auto-reset is fixed at 6 hours');
RollStats._onAttackRoll([new D20Roll({ total: 19, result: 14 })], { subject: { actor: idleHero, item: idleSword } });
await RollStats._flushFlags();
assert.ok(Number.isFinite(RollStats._store.lastActivityAt) && RollStats._store.lastActivityAt > 0, 'Tracking real activity sets lastActivityAt');
assert.equal(settingsStore.get('showstopper.stats').lastActivityAt, RollStats._store.lastActivityAt, '_flushFlags persists dirty lastActivityAt');

const nowMs = Date.now();
RollStats._store.currentDate = '2000-01-01'; // yesterday / past date (midnight crossed)
RollStats._store.lastActivityAt = nowMs - 30 * 60_000; // active 30m ago
await RollStats._saveNow();
assert.equal(RollStats._shouldRotateByIdle(nowMs), false, 'Crossing midnight with fresh activity does NOT trigger idle reset');
await RollStats._load();
assert.equal(RollStats._getPeriodData(idleHero.uuid, 'session').attacks.total, 1, 'Session stats survive midnight reload while active');
assert.equal(RollStats._store.currentDate, '2000-01-01', 'Midnight reload without idle does not rotate session');

// 9c. Idle below 6h (5h) does NOT rotate
RollStats._store.lastActivityAt = nowMs - 5 * HOUR_MS;
await RollStats._saveNow();
assert.equal(RollStats._shouldRotateByIdle(nowMs), false, 'Idle below 6h (5h) does not trigger rotation');
await RollStats._load();
assert.equal(RollStats._getPeriodData(idleHero.uuid, 'session').attacks.total, 1, 'Session preserved after 5h idle');

// 9d. Idle >= 6h rotates session into lifetime and resets lastActivityAt to null
RollStats._store.lastActivityAt = nowMs - 6 * HOUR_MS;
await RollStats._saveNow();
assert.equal(RollStats._shouldRotateByIdle(nowMs), true, 'Idle >= 6h triggers rotation');
assert.equal(await RollStats._maybeRotateByIdle(nowMs), true, '_maybeRotateByIdle performs rotation');
assert.equal(RollStats._getPeriodData(idleHero.uuid, 'session').attacks.total, 0, 'Session attacks cleared after idle rotation');
assert.equal(RollStats._getPeriodData(idleHero.uuid, 'all').attacks.total, 1, 'Lifetime attacks preserve rotated session');
assert.equal(RollStats._store.lastActivityAt, null, 'lastActivityAt reset to null after idle rotation');
assert.equal(RollStats._store.currentDate, RollStats._today(), 'currentDate refreshed after idle rotation');
assert.equal(RollStats._shouldRotateByIdle(nowMs + 24 * HOUR_MS), false, 'Fresh empty session after rotation does not re-rotate');

// 9e. Legacy world without lastActivityAt falls back to sessionStart ONLY when session has data
RollStats._onAttackRoll([new D20Roll({ total: 17, result: 12 })], { subject: { actor: idleHero, item: idleSword } });
await RollStats._flushFlags();
delete RollStats._store.lastActivityAt;
RollStats._store.sessionStart = nowMs - 10 * HOUR_MS;
await RollStats._saveNow();
assert.equal(RollStats._shouldRotateByIdle(nowMs), true, 'Legacy session with data and old sessionStart rotates');
await RollStats._load();
assert.equal(RollStats._getPeriodData(idleHero.uuid, 'session').attacks.total, 0, 'Legacy session rotated on _load');
assert.equal(RollStats._getPeriodData(idleHero.uuid, 'all').attacks.total, 2, 'Legacy session merged into lifetime');
assert.equal(RollStats._store.lastActivityAt, null, 'Legacy rotation leaves lastActivityAt null');

// 9f. Manual _rotateSession() still works
RollStats._onAttackRoll([new D20Roll({ total: 21, result: 16 })], { subject: { actor: idleHero, item: idleSword } });
await RollStats._flushFlags();
assert.equal(RollStats._getPeriodData(idleHero.uuid, 'session').attacks.total, 1);
await RollStats._rotateSession('2099-02-02');
assert.equal(RollStats._getPeriodData(idleHero.uuid, 'session').attacks.total, 0, 'Manual _rotateSession resets session');
assert.equal(RollStats._getPeriodData(idleHero.uuid, 'all').attacks.total, 3, 'Manual _rotateSession merges into lifetime');
assert.equal(RollStats._store.lastActivityAt, null, 'Manual _rotateSession clears lastActivityAt');
assert.equal(RollStats._store.currentDate, '2099-02-02', 'Manual _rotateSession updates currentDate');

// 9g. Concurrent _maybeRotateByIdle calls are guarded by _rotating
RollStats._onAttackRoll([new D20Roll({ total: 15, result: 10 })], { subject: { actor: idleHero, item: idleSword } });
await RollStats._flushFlags();
RollStats._store.lastActivityAt = Date.now() - 7 * HOUR_MS;
const [rot1, rot2] = await Promise.all([RollStats._maybeRotateByIdle(), RollStats._maybeRotateByIdle()]);
assert.equal(Number(rot1) + Number(rot2), 1, 'Concurrent idle rotation guarded by _rotating runs exactly once');
assert.equal(RollStats._getPeriodData(idleHero.uuid, 'all').attacks.total, 4, 'No duplicate merge on concurrent rotation');

/* ------------------------------ 10. Schema v3: Synergy, Dice Karma, Drama, Hottest Round & Personal Records ------------------------------ */

// Clean slate for section 10
await RollStats._rotateSession('2026-12-08');
const synFighter = makeLinkedActor('synF1', 'Aegis', { hp: 30, maxHp: 30 });
const synWizard = makeLinkedActor('synW1', 'Lyra', { hp: 24, maxHp: 24 });
const synCleric = makeLinkedActor('synC1', 'Sera', { hp: 28, maxHp: 28 });
const synPaladin = makeLinkedActor('synP1', 'Garrick', { hp: 36, maxHp: 36 });
const synBard = makeLinkedActor('synB1', 'Milo', { hp: 22, maxHp: 22 });
synFighter.system.attributes.ac = { value: 18 };
synFighter.system.attributes.death = { success: 0, failure: 0 };
synPaladin.system.abilities = { cha: { value: 18, mod: 4 } };

const synOrc = makeLinkedActor('synOrc1', 'Orc Raider', { type: 'npc', hp: 50, maxHp: 50, hasPlayerOwner: false });
synOrc.system.attributes.ac = { value: 16 };
synOrc.prototypeToken = { disposition: -1 };
const synWarlord = makeLinkedActor('synWar1', 'Iron Warlord', { type: 'npc', hp: 60, maxHp: 60, hasPlayerOwner: false });
synWarlord.system.attributes.ac = { value: 16 };
synWarlord.prototypeToken = { disposition: -1 };

const synSword = synFighter.addItem({ id: 'synSw1', name: 'Longsword', type: 'weapon', baseItem: 'longsword' });
synSword.system.actionType = 'mwak';
const synAxe = synOrc.addItem({ id: 'synAx1', name: 'Greataxe', type: 'weapon', baseItem: 'greataxe' });
synAxe.system.actionType = 'mwak';
const synWarBlade = synWarlord.addItem({ id: 'synWb1', name: 'Warblade', type: 'weapon', baseItem: 'greatsword' });
const synFirebolt = synWizard.addItem({ id: 'synFb1', name: 'Fire Bolt', type: 'spell', level: 0 });
const synHealSpell = synCleric.addItem({ id: 'synHl1', name: 'Cure Wounds', type: 'spell', level: 1 });
const synAidSpell = synCleric.addItem({ id: 'synTh1', name: 'Heroism', type: 'spell', level: 1 });

// Put all 5 heroes in primary party so isPartyMember is unambiguous
game.actors.party = {
  id: 'partySyn',
  system: { members: { ids: new Set([synFighter.id, synWizard.id, synCleric.id, synPaladin.id, synBard.id]) } }
};

// Active combat for Round 1 -> Round 2 hottestRound + comboKills
game.combat = {
  id: 'synCombat1',
  name: 'Siege of Ironkeep',
  started: true,
  round: 1,
  turn: 0,
  scene: { name: 'Ironkeep Gate' },
  combatants: []
};

// 10a. Clutch Advantage (2d20kh + ActiveEffect.origin prone on Orc) + clutchAdvDamage + clutchAdvCrits
synOrc.effects.push({
  disabled: false,
  isSuppressed: false,
  origin: synWizard.uuid,
  statuses: new Set(['prone']),
  changes: [],
  flags: {}
});
game.user.targets = new Set([{ actor: synOrc }]);

// Roll 2d20kh: [13, 6] + 5 = 18 vs AC 16 (low=6 -> 11 < 16 => clutch adv hit!)
RollStats._onAttackRoll(
  [new D20Roll({
    total: 18,
    hasAdvantage: true,
    modifiers: ['kh'],
    results: [{ result: 13, active: true }, { result: 6, active: false, dropped: true }]
  })],
  { subject: { actor: synFighter, item: synSword, attack: { type: { value: 'melee' } } } }
);
const fSyn = RollStats._getPeriodData(synFighter.uuid, 'session');
const wSyn = RollStats._getPeriodData(synWizard.uuid, 'session');
assert.equal(fSyn.dice.advTurnedMissToHit, 1, 'Advantage turned miss to hit counted on attacker');
assert.equal(wSyn.synergy.clutchAdvGiven, 1, 'Wizard credited with clutchAdvGiven from prone origin');
assert.equal(wSyn.synergy.pairs[synFighter.uuid]?.clutchAdv, 1, 'Wizard->Fighter pair clutchAdv incremented');
assert.equal(wSyn.synergy.pairs[synOrc.uuid], undefined, 'NPC never leaks into synergy.pairs');

// Apply damage within 3s TTL -> credits clutchAdvDamage to Wizard
const fAtkMsg = { speaker: { actor: synFighter.id }, getAssociatedItem: () => synSword, rolls: [new DamageRoll({ total: 22, type: 'slashing' })] };
RollStats._onPreApplyDamage(synOrc, 22, { 'system.attributes.hp.value': 28, 'system.attributes.hp.temp': 0 }, { originatingMessage: fAtkMsg });
synOrc.system.attributes.hp.value = 28;
assert.equal(wSyn.synergy.clutchAdvDamage, 22, 'Wizard credited with clutchAdvDamage via 3s context');
assert.equal(wSyn.synergy.pairs[synFighter.uuid]?.clutchAdvDamage, 22, 'Wizard->Fighter pair clutchAdvDamage incremented');

// Advantage crit where low would still hit (20 vs 12 + 5 = 25 vs AC 16; low=12 -> 17 >= 16)
RollStats._onAttackRoll(
  [new D20Roll({
    total: 25,
    isCritical: true,
    hasAdvantage: true,
    modifiers: ['kh'],
    results: [{ result: 20, active: true }, { result: 12, active: false, dropped: true }]
  })],
  { subject: { actor: synFighter, item: synSword, attack: { type: { value: 'melee' } } } }
);
assert.equal(wSyn.synergy.clutchAdvGiven, 2, 'Wizard credited with clutchAdvGiven for advantage-only crit');
assert.equal(wSyn.synergy.clutchAdvCrits, 1, 'Wizard credited with clutchAdvCrits');
// Damage from this hit must NOT inflate clutchAdvDamage because low would have hit without advantage
RollStats._onPreApplyDamage(synOrc, 10, { 'system.attributes.hp.value': 18, 'system.attributes.hp.temp': 0 }, { originatingMessage: fAtkMsg });
synOrc.system.attributes.hp.value = 18;
assert.equal(wSyn.synergy.clutchAdvDamage, 22, 'clutchAdvDamage not inflated when low roll would already hit');
synOrc.effects = [];

// 10b. Bonus-saved hits (Bless 1d4 in roll.terms) & saves (Paladin Aura @abilities.cha.mod) + zero false positives
synFighter.effects.push(
  {
    disabled: false,
    origin: synCleric.uuid,
    statuses: new Set(),
    changes: [
      { key: 'system.bonuses.mwak.attack', value: '1d4', mode: 2 },
      { key: 'system.bonuses.abilities.save', value: '1d4', mode: 2 }
    ]
  },
  {
    disabled: false,
    origin: synPaladin.uuid,
    statuses: new Set(),
    changes: [{ key: 'system.bonuses.abilities.save', value: '@abilities.cha.mod', mode: 2 }]
  },
  {
    disabled: false,
    origin: synBard.uuid,
    statuses: new Set(),
    changes: [{ key: 'system.bonuses.abilities.save', value: '1d8', mode: 2 }]
  }
);

// Fighter hits AC 16 with total=17 including Bless 1d4=3 (17 - 3 = 14 < 16 => bonus hit!)
RollStats._onAttackRoll(
  [new D20Roll({
    total: 17,
    result: 9,
    terms: [{ faces: 4, number: 1, total: 3, results: [{ result: 3, active: true }] }]
  })],
  { subject: { actor: synFighter, item: synSword, attack: { type: { value: 'mwak' } } } }
);
const cSyn = RollStats._getPeriodData(synCleric.uuid, 'session');
assert.equal(cSyn.synergy.bonusHitsGiven, 1, 'Cleric Bless credited with bonusHitsGiven');
assert.equal(cSyn.synergy.pairs[synFighter.uuid]?.bonusSaves, 1, 'Cleric->Fighter pair bonusSaves incremented');

// Fighter hits AC 16 with total=21 including Bless 1d4=3 (21 - 3 = 18 >= 16 => NO false positive!)
RollStats._onAttackRoll(
  [new D20Roll({
    total: 21,
    result: 13,
    terms: [{ faces: 4, number: 1, total: 3, results: [{ result: 3, active: true }] }]
  })],
  { subject: { actor: synFighter, item: synSword, attack: { type: { value: 'mwak' } } } }
);
assert.equal(cSyn.synergy.bonusHitsGiven, 1, 'Bless does NOT trigger false positive when roll would hit without bonus');

// Fighter passes WIS save DC 15 with total=16 thanks to Paladin Aura (+4 from @abilities.cha.mod); NO d8/d4 rolled!
RollStats._onSavingThrow(
  [new D20Roll({ total: 16, result: 11, options: { target: 15 } })],
  { subject: synFighter, ability: 'wis' }
);
const pSyn = RollStats._getPeriodData(synPaladin.uuid, 'session');
assert.equal(pSyn.synergy.bonusSavesGiven, 1, 'Paladin Aura (@abilities.cha.mod) credited with bonusSavesGiven');
assert.equal(pSyn.synergy.pairs[synFighter.uuid]?.bonusSaves, 1, 'Paladin->Fighter pair bonusSaves incremented');
assert.equal(cSyn.synergy.bonusSavesGiven, 0, 'Bless die (1d4) does NOT trigger when no d4 is in roll.terms');
assert.equal(RollStats._getPeriodData(synBard.uuid, 'session'), null, 'Bardic Inspiration (1d8) does NOT trigger when no d8 is rolled');
synFighter.effects = [];

// 10c. Disadvantage blocks (2d20kl enemy attack on PC Y blocked by PC X)
synOrc.effects.push({
  disabled: false,
  origin: synWizard.uuid,
  statuses: new Set(['blinded']),
  changes: []
});
game.user.targets = new Set([{ actor: synFighter }]);
// Orc attacks Fighter (AC 18) with disadv [16, 8], total=13 (with high=16 -> 13+8 = 21 >= 18!)
RollStats._onAttackRoll(
  [new D20Roll({
    total: 13,
    hasDisadvantage: true,
    modifiers: ['kl'],
    results: [{ result: 16, active: false, dropped: true }, { result: 8, active: true }]
  })],
  { subject: { actor: synOrc, item: synAxe } }
);
assert.equal(RollStats._getPeriodData(synOrc.uuid, 'session').dice.disadvTurnedHitToMiss, 1, 'Orc disadvTurnedHitToMiss recorded');
assert.equal(wSyn.synergy.disadvBlocksGiven, 1, 'Wizard credited with disadvBlocksGiven via blinded origin');
assert.equal(wSyn.synergy.pairs[synFighter.uuid]?.disadvBlocks, 1, 'Wizard->Fighter pair disadvBlocks incremented');
synOrc.effects = [];

// Target-side grants.disadvantage from Cleric
synFighter.effects.push({
  disabled: false,
  origin: synCleric.uuid,
  statuses: new Set(),
  changes: [{ key: 'flags.midi-qol.grants.disadvantage.attack.all', value: '1', mode: 2 }]
});
RollStats._onAttackRoll(
  [new D20Roll({
    total: 14,
    hasDisadvantage: true,
    modifiers: ['kl'],
    results: [{ result: 17, active: false, dropped: true }, { result: 9, active: true }]
  })],
  { subject: { actor: synOrc, item: synAxe } }
);
assert.equal(cSyn.synergy.disadvBlocksGiven, 1, 'Cleric credited with disadvBlocksGiven via target grants.disadvantage');
synFighter.effects = [];
game.user.targets = new Set();

// 10d. Temp HP absorbed & Temp HP saves
synFighter.system.attributes.hp.value = 8;
synFighter.system.attributes.hp.temp = 0;
const thpMsg = { speaker: { actor: synCleric.id }, getAssociatedItem: () => synAidSpell, rolls: [] };
RollStats._onPreApplyDamage(synFighter, 0, { 'system.attributes.hp.value': 8, 'system.attributes.hp.temp': 10 }, { originatingMessage: thpMsg });
synFighter.system.attributes.hp.temp = 10;

// Orc hits Fighter for 12 damage: 10 temp lost + 2 HP lost -> nextHP=6 > 0, without temp 8-12=-4 <= 0 => tempHpSave!
const orcDmgMsg = { speaker: { actor: synOrc.id }, getAssociatedItem: () => synAxe, rolls: [new DamageRoll({ total: 12, type: 'slashing' })] };
RollStats._onPreApplyDamage(synFighter, 12, { 'system.attributes.hp.value': 6, 'system.attributes.hp.temp': 0 }, { originatingMessage: orcDmgMsg });
synFighter.system.attributes.hp.value = 6;
synFighter.system.attributes.hp.temp = 0;
assert.equal(cSyn.synergy.tempHpAbsorbed, 10, 'Cleric credited with 10 tempHpAbsorbed');
assert.equal(cSyn.synergy.tempHpSaves, 1, 'Cleric credited with 1 tempHpSave (prevented drop to 0 HP)');
assert.equal(cSyn.synergy.pairs[synFighter.uuid]?.tempHpSaves, 1, 'Cleric->Fighter pair tempHpSaves incremented');

// 10e. Pairs: buffs, heals, revives, comboKills
RollStats._onCreateActiveEffect({ parent: synFighter, disabled: false, statuses: new Set(), origin: synWizard.uuid });
assert.equal(wSyn.synergy.pairs[synFighter.uuid]?.buffs, 1, 'Wizard->Fighter pair buffs incremented');

// Wizard finishes off Orc (damaged earlier by Fighter in this combat) -> comboKills for both PCs!
const wKillMsg = { speaker: { actor: synWizard.id }, getAssociatedItem: () => synFirebolt, rolls: [new DamageRoll({ total: 18, type: 'fire' })] };
RollStats._onPreApplyDamage(synOrc, 18, { 'system.attributes.hp.value': 0, 'system.attributes.hp.temp': 0 }, { originatingMessage: wKillMsg });
synOrc.system.attributes.hp.value = 0;
assert.equal(wSyn.synergy.pairs[synFighter.uuid]?.comboKills, 1, 'Wizard->Fighter pair comboKills incremented');
assert.equal(fSyn.synergy.pairs[synWizard.uuid]?.comboKills, 1, 'Fighter->Wizard pair comboKills incremented');

// 10f. Dice Karma: doubleNat20, doubleNat1, stolenCrits, disadvCrits
RollStats._onAbilityCheck(
  [new D20Roll({ total: 22, hasAdvantage: true, modifiers: ['kh'], results: [{ result: 20, active: true }, { result: 20, active: false, dropped: true }] })],
  { subject: synFighter, ability: 'str' }
);
RollStats._onAbilityCheck(
  [new D20Roll({ total: 3, hasAdvantage: true, modifiers: ['kh'], results: [{ result: 1, active: true }, { result: 1, active: false, dropped: true }] })],
  { subject: synFighter, ability: 'str' }
);
RollStats._onAbilityCheck(
  [new D20Roll({ total: 9, hasDisadvantage: true, modifiers: ['kl'], results: [{ result: 20, active: false, dropped: true }, { result: 7, active: true }] })],
  { subject: synFighter, ability: 'str' }
);
RollStats._onAbilityCheck(
  [new D20Roll({ total: 22, hasDisadvantage: true, modifiers: ['kl'], results: [{ result: 20, active: false, dropped: true }, { result: 20, active: true }] })],
  { subject: synFighter, ability: 'str' }
);
assert.equal(fSyn.dice.doubleNat20, 1, 'doubleNat20 tracked');
assert.equal(fSyn.dice.doubleNat1, 1, 'doubleNat1 tracked');
assert.equal(fSyn.dice.stolenCrits, 1, 'stolenCrits tracked');
assert.equal(fSyn.dice.disadvCrits, 1, 'disadvCrits tracked');

// 10g. Drama: survivedOnBrink, minHpSurvived, survivedTwoDeathFails, deathCritComeback, vendettas, nemesisBySource + prune top-5
game.combat.round = 2; // Move to Round 2 for hottestRound testing!
const warDmgMsg = { speaker: { actor: synWarlord.id }, getAssociatedItem: () => synWarBlade, rolls: [new DamageRoll({ total: 4, type: 'slashing' })] };
// Fighter at 6 HP takes 4 -> 2 HP (survivedOnBrink, minHpSurvived = 2)
RollStats._onPreApplyDamage(synFighter, 4, { 'system.attributes.hp.value': 2, 'system.attributes.hp.temp': 0 }, { originatingMessage: warDmgMsg });
synFighter.system.attributes.hp.value = 2;
assert.equal(fSyn.drama.survivedOnBrink, 1, 'survivedOnBrink triggered at 2 HP');
assert.equal(fSyn.drama.minHpSurvived, 2, 'minHpSurvived recorded as 2');

// Fighter takes 1 -> 1 HP (survivedOnBrink = 2, minHpSurvived = 1)
RollStats._onPreApplyDamage(synFighter, 1, { 'system.attributes.hp.value': 1, 'system.attributes.hp.temp': 0 }, { originatingMessage: warDmgMsg });
synFighter.system.attributes.hp.value = 1;
assert.equal(fSyn.drama.survivedOnBrink, 2, 'survivedOnBrink incremented at 1 HP');
assert.equal(fSyn.drama.minHpSurvived, 1, 'minHpSurvived updated to 1');

// Warlord downs Fighter (1 -> 0 HP)
const warDownMsg = { speaker: { actor: synWarlord.id }, getAssociatedItem: () => synWarBlade, rolls: [new DamageRoll({ total: 20, type: 'slashing' })] };
RollStats._onPreApplyDamage(synFighter, 20, { 'system.attributes.hp.value': 0, 'system.attributes.hp.temp': 0 }, { originatingMessage: warDownMsg });
synFighter.system.attributes.hp.value = 0;
assert.equal(fSyn.drama.nemesisBySource['Iron Warlord']?.downs, 1, 'Nemesis downs tracked');
assert.equal(fSyn.drama.nemesisBySource['Iron Warlord']?.hits, 3, 'Nemesis hits tracked');

// Fighter fails 2 death saves, then Cleric heals Fighter from 0 HP -> survivedTwoDeathFails + pair heals/revives!
RollStats._onDeathSave([new D20Roll({ total: 5, result: 5, options: { target: 10 } })], { subject: synFighter });
RollStats._onDeathSave([new D20Roll({ total: 4, result: 4, options: { target: 10 } })], { subject: synFighter });
const cHealMsg = { speaker: { actor: synCleric.id }, getAssociatedItem: () => synHealSpell, rolls: [new DamageRoll({ total: 15, type: 'healing' })] };
RollStats._onPreApplyDamage(synFighter, -15, { 'system.attributes.hp.value': 15, 'system.attributes.hp.temp': 0 }, { originatingMessage: cHealMsg });
synFighter.system.attributes.hp.value = 15;
assert.equal(fSyn.drama.survivedTwoDeathFails, 1, 'survivedTwoDeathFails tracked after revive with 2 fails');
assert.equal(cSyn.synergy.pairs[synFighter.uuid]?.heals, 1, 'Cleric->Fighter pair heals counted (+1)');
assert.equal(cSyn.synergy.pairs[synFighter.uuid]?.revives, 1, 'Cleric->Fighter pair revives counted (+1)');

// Fighter rolls nat 20 death save -> deathCritComeback
RollStats._onDeathSave([new D20Roll({ total: 20, result: 20, options: { target: 10 } })], { subject: synFighter });
assert.equal(fSyn.drama.deathCritComeback, 1, 'deathCritComeback tracked on nat 20 death save');

// Fighter crits and kills Iron Warlord -> vendetta + nemesis killedByMe + round 2 hottestRound boost!
RollStats._onAttackRoll(
  [new D20Roll({ total: 26, result: 20, isCritical: true })],
  { subject: { actor: synFighter, item: synSword } }
);
const fVendettaMsg = { speaker: { actor: synFighter.id }, getAssociatedItem: () => synSword, rolls: [new DamageRoll({ total: 60, type: 'slashing' })] };
RollStats._onPreApplyDamage(synWarlord, 60, { 'system.attributes.hp.value': 0, 'system.attributes.hp.temp': 0 }, { originatingMessage: fVendettaMsg });
synWarlord.system.attributes.hp.value = 0;
assert.equal(fSyn.drama.vendettas, 1, 'Personal vendetta tracked when killing enemy who downed us');
assert.equal(fSyn.drama.nemesisBySource['Iron Warlord']?.killedByMe, 1, 'Nemesis killedByMe incremented');

// _pruneStats caps nemesisBySource to top 5 most significant enemies
const nemTest = RollStats._freshActorData();
for (let i = 1; i <= 8; i++) {
  nemTest.drama.nemesisBySource[`Enemy ${i}`] = { damage: i * 10, hits: i, downs: i === 2 ? 2 : 0, killedByMe: 0 };
}
RollStats._pruneStats(nemTest);
assert.equal(Object.keys(nemTest.drama.nemesisBySource).length, 5, '_pruneStats caps nemesisBySource to top 5');
assert.ok(nemTest.drama.nemesisBySource['Enemy 2'], 'Top-5 prune keeps enemy with downs');
assert.ok(nemTest.drama.nemesisBySource['Enemy 8'], 'Top-5 prune keeps highest damage enemy');
assert.equal(nemTest.drama.nemesisBySource['Enemy 1'], undefined, 'Top-5 prune drops lowest significance enemy');

// _sum respects MIN_KEYS for minHpSurvived
const minSum1 = RollStats._sum({ drama: { minHpSurvived: null } }, { drama: { minHpSurvived: 3 } });
const minSum2 = RollStats._sum({ drama: { minHpSurvived: 3 } }, { drama: { minHpSurvived: 1 } });
assert.equal(minSum1.drama.minHpSurvived, 3, '_sum MIN_KEYS picks non-null minHpSurvived');
assert.equal(minSum2.drama.minHpSurvived, 1, '_sum MIN_KEYS picks lower minHpSurvived');

// 10h. Hottest Round (Round 2 had: dmg = 4+1+1+60=66, heal = 15, downs = 2 (Fighter + Warlord), kills = 1, crits = 1)
const highlights = RollStats.getSessionHighlights();
assert.ok(highlights.hottestRound, 'getSessionHighlights returns hottestRound');
assert.equal(highlights.hottestRound.round, 2, 'Round 2 beat Round 1 as hottestRound');
assert.equal(highlights.hottestRound.combatName, 'Ironkeep Gate', 'hottestRound stores combatName');
const expectedScore = Math.round((
  highlights.hottestRound.totalDamage
  + highlights.hottestRound.totalHealing * 0.8
  + highlights.hottestRound.downs * 35
  + highlights.hottestRound.kills * 25
  + highlights.hottestRound.crits * 18
) * 10) / 10;
assert.equal(highlights.hottestRound.score, expectedScore, 'hottestRound score matches exact formula');
assert.ok(highlights.hottestRound.totalDamage > 0 && highlights.hottestRound.totalHealing === 15 && highlights.hottestRound.kills === 1 && highlights.hottestRound.crits === 1);

// 10i. Personal Records: empty on first session, populated when beating lifetime records in next session
assert.deepEqual(RollStats.getPersonalRecords(synFighter.uuid), [], 'No fake personal records on first session when lifetime is empty');

// StatsApp renders synergyDramaFacts for Fighter and hides it for an actor without synergy/drama
const synApp = new StatsApp(synFighter.uuid);
const synCtx = await synApp._prepareContext();
assert.ok(synCtx.detail.synergyDramaFacts.length > 0, 'StatsApp shows synergyDramaFacts for hero with synergy/drama');
await synApp.close();

const quietHero = makeLinkedActor('synQ1', 'Quiet Hero', { hp: 20, maxHp: 20 });
const quietSw = quietHero.addItem({ id: 'qSw1', name: 'Club', type: 'weapon', baseItem: 'club' });
RollStats._onAttackRoll([new D20Roll({ total: 14, result: 10 })], { subject: { actor: quietHero, item: quietSw } });
const quietApp = new StatsApp(quietHero.uuid);
const quietCtx = await quietApp._prepareContext();
assert.equal(quietCtx.detail.synergyDramaFacts.length, 0, 'StatsApp hides synergyDramaFacts when empty (no noise)');
await quietApp.close();

// Rotate session -> lifetime now populated; hottestRound cleared
await RollStats._rotateSession('2026-12-09');
assert.equal(RollStats.getSessionHighlights().hottestRound, null, 'Rotation resets hottestRound to null');

// New session: beat Fighter's previous maxHit (60 -> 75) and Cleric's previous maxHeal (15 -> 24)
const dummyNpc = makeLinkedActor('synDum1', 'Training Dummy', { type: 'npc', hp: 100, maxHp: 100, hasPlayerOwner: false });
const bigHitMsg = { speaker: { actor: synFighter.id }, getAssociatedItem: () => synSword, rolls: [new DamageRoll({ total: 75, type: 'slashing' })] };
RollStats._onPreApplyDamage(dummyNpc, 75, { 'system.attributes.hp.value': 25, 'system.attributes.hp.temp': 0 }, { originatingMessage: bigHitMsg });
synFighter.system.attributes.hp.value = 1;
const bigHealMsg = { speaker: { actor: synCleric.id }, getAssociatedItem: () => synHealSpell, rolls: [new DamageRoll({ total: 24, type: 'healing' })] };
RollStats._onPreApplyDamage(synFighter, -24, { 'system.attributes.hp.value': 25, 'system.attributes.hp.temp': 0 }, { originatingMessage: bigHealMsg });

const fRecords = RollStats.getPersonalRecords(synFighter.uuid);
const cRecords = RollStats.getPersonalRecords(synCleric.uuid);
assert.ok(fRecords.some(r => r.key === 'maxHit' && r.value === 75 && r.prevValue === 60), 'getPersonalRecords detects beaten maxHit');
assert.ok(cRecords.some(r => r.key === 'maxHeal' && r.value === 24 && r.prevValue === 15), 'getPersonalRecords detects beaten maxHeal');

/* ------------------------------ 11. Combat Bucket, GM Exclusion & Session Activity Filter ------------------------------ */

game.combat = null;
await RollStats._rotateSession('2026-12-10');
assert.equal(RollStats.hasCombatData(), false, 'No combat data right after session rotation');
assert.equal(RollStats._getPeriodData(synFighter.uuid, 'combat'), null, 'Combat period returns null before combat starts');

// Out-of-combat damage goes to session, NOT to combat bucket
dummyNpc.system.attributes.hp.value = 100;
const preCombatMsg = { speaker: { actor: synFighter.id }, getAssociatedItem: () => synSword, rolls: [new DamageRoll({ total: 75, type: 'slashing' })] };
RollStats._onPreApplyDamage(dummyNpc, 75, { 'system.attributes.hp.value': 25, 'system.attributes.hp.temp': 0 }, { originatingMessage: preCombatMsg });
applyHpUpdate(dummyNpc, { 'system.attributes.hp.value': 25, 'system.attributes.hp.temp': 0 });
assert.equal(RollStats.hasCombatData(), false, 'Out-of-combat damage does not populate combat bucket');

// Combat 1: starts, tracks only combat 1 actions, preserves data after combat ends
const combat1 = { id: 'cmb_1', started: true, round: 1, scene: { name: 'Goblin Ambush' }, name: 'Goblin Ambush' };
game.combat = combat1;
RollStats._onCombatStart(combat1);
RollStats._onAttackRoll(
  [new D20Roll({ total: 21, result: 16 })],
  { subject: { actor: synFighter, item: synSword } }
);
const cmb1HitMsg = { speaker: { actor: synFighter.id }, getAssociatedItem: () => synSword, rolls: [new DamageRoll({ total: 19, type: 'slashing' })] };
RollStats._onPreApplyDamage(dummyNpc, 19, { 'system.attributes.hp.value': 6, 'system.attributes.hp.temp': 0 }, { originatingMessage: cmb1HitMsg });
applyHpUpdate(dummyNpc, { 'system.attributes.hp.value': 6, 'system.attributes.hp.temp': 0 });

assert.equal(RollStats.hasCombatData(), true, 'hasCombatData true during active combat');
assert.equal(RollStats._getPeriodData(synFighter.uuid, 'combat')?.damage?.dealt, 19, 'Combat period isolates combat 1 damage (19), excluding prior session damage (75)');
assert.equal(RollStats._getPeriodData(synFighter.uuid, 'session')?.damage?.dealt, 94, 'Session period accumulates both prior (75) and combat 1 (19) damage');
assert.equal(RollStats.getCombatHighlights()?.hottestRound?.round, 1, 'getCombatHighlights tracks hottest round for combat 1');

// End Combat 1: data preserved for Post-Match Summary, out-of-combat actions must NOT leak into closed combat
combat1.started = false;
RollStats._onCombatEnd(combat1);
game.combat = null;
assert.equal(RollStats.hasCombatData(), true, 'Last combat data preserved after combat ends');
const postCombatMsg = { speaker: { actor: synFighter.id }, getAssociatedItem: () => synSword, rolls: [new DamageRoll({ total: 6, type: 'slashing' })] };
RollStats._onPreApplyDamage(dummyNpc, 6, { 'system.attributes.hp.value': 0, 'system.attributes.hp.temp': 0 }, { originatingMessage: postCombatMsg });
applyHpUpdate(dummyNpc, { 'system.attributes.hp.value': 0, 'system.attributes.hp.temp': 0 });
assert.equal(RollStats._getPeriodData(synFighter.uuid, 'combat')?.damage?.dealt, 19, 'Out-of-combat damage does NOT leak into closed last combat bucket');

// Combat 2: resets previous combat bucket cleanly
dummyNpc.system.attributes.hp.value = 50;
const combat2 = { id: 'cmb_2', started: true, round: 1, scene: { name: 'Dragon Lair' }, name: 'Dragon Lair' };
game.combat = combat2;
RollStats._onCombatStart(combat2);
assert.equal(RollStats._getPeriodData(synFighter.uuid, 'combat'), null, 'Starting new combat clears previous combat bucket');
const cmb2HitMsg = { speaker: { actor: synCleric.id }, getAssociatedItem: () => synHealSpell, rolls: [new DamageRoll({ total: 8, type: 'radiant' })] };
RollStats._onPreApplyDamage(dummyNpc, 8, { 'system.attributes.hp.value': 42, 'system.attributes.hp.temp': 0 }, { originatingMessage: cmb2HitMsg });
applyHpUpdate(dummyNpc, { 'system.attributes.hp.value': 42, 'system.attributes.hp.temp': 0 });
assert.equal(RollStats._getPeriodData(synCleric.uuid, 'combat')?.damage?.dealt, 8, 'Combat 2 tracks only combat 2 actors');
assert.equal(RollStats._getPeriodData(synFighter.uuid, 'combat'), null, 'Combat 1 actor does not bleed into Combat 2');

// GM-only character placed in Primary Party MUST still be excluded from isPartyMember
const gmPartyChar = makeLinkedActor('gmPartyHero1', 'GM DMPC', { type: 'character', hasPlayerOwner: false });
gmPartyChar.ownership = { default: 0, gm1: 3 };
const onlinePlayerHero = makeLinkedActor('onHero1', 'Online Zero Hero', { type: 'character', hasPlayerOwner: true });
onlinePlayerHero.ownership = { default: 0, playerOn: 3 };
const offlineInactiveHero = makeLinkedActor('offHero1', 'Offline Absent Hero', { type: 'character', hasPlayerOwner: true });
offlineInactiveHero.ownership = { default: 0, playerOff: 3 };
const offlinePlayedHero = makeLinkedActor('offPlayed1', 'Offline Played Hero', { type: 'character', hasPlayerOwner: true });
offlinePlayedHero.ownership = { default: 0, playerOff2: 3 };
await offlinePlayedHero.setFlag('showstopper', 'statTracker', {
  session: { ...RollStats._freshActorData(), attacks: { total: 3, crits: 0, fumbles: 0, nat20: 0, nat1: 0, adv: 0, dis: 0 } },
  lifetime: { ...RollStats._freshActorData(), attacks: { total: 10, crits: 0, fumbles: 0, nat20: 0, nat1: 0, adv: 0, dis: 0 } }
});
RollStats._bumpDataRev();

game.users = Object.assign([
  { id: 'gm1', name: 'GM', isGM: true, active: true, character: gmPartyChar },
  { id: 'playerOn', name: 'Online', isGM: false, active: true, character: onlinePlayerHero },
  { id: 'playerOff', name: 'Offline', isGM: false, active: false, character: offlineInactiveHero },
  { id: 'playerOff2', name: 'OfflinePlayed', isGM: false, active: false, character: offlinePlayedHero }
], { activeGM: { id: 'gm1', isGM: true, active: true } });
game.actors.party = {
  system: { members: [{ actor: gmPartyChar }, { actor: onlinePlayerHero }, { actor: offlineInactiveHero }, { actor: offlinePlayedHero }] }
};

assert.equal(RollStats.isPartyMember(gmPartyChar), false, 'GM-only character in Primary Party must NOT be a party member');
assert.equal(RollStats.isOnlineOrPlayedInSession(onlinePlayerHero), true, 'Online player with zero session rolls IS admitted');
assert.equal(RollStats.isOnlineOrPlayedInSession(offlineInactiveHero), false, 'Offline player with zero session rolls is EXCLUDED');
assert.equal(RollStats.isOnlineOrPlayedInSession(offlinePlayedHero), true, 'Offline player who played in current session IS admitted');

const activeRosterIds = RollStats.getPartyActorIds({ period: 'all', includeZeroActivity: true, onlyActiveOrPlayedInSession: true });
assert.equal(activeRosterIds.includes(gmPartyChar.uuid), false, 'Filtered roster excludes GM character');
assert.equal(activeRosterIds.includes(offlineInactiveHero.uuid), false, 'Filtered roster excludes offline non-playing player');
assert.equal(activeRosterIds.includes(onlinePlayerHero.uuid), true, 'Filtered roster includes online player');
assert.equal(activeRosterIds.includes(offlinePlayedHero.uuid), true, 'Filtered roster includes offline player who played this session');

// Pre-combat initiative roll mirrored cleanly into lastCombat on _onCombatStart without double-counting session
const preCombatInitCombat = {
  id: 'cmb_init_1',
  started: false,
  round: 0,
  scene: { name: 'Bridge' },
  name: 'Bridge',
  combatants: [{ id: 'c_init_1', actor: synFighter, initiative: 18, parent: { id: 'cmb_init_1' } }]
};
game.combat = preCombatInitCombat;
const prevSessInitTotal = RollStats._getPeriodData(synFighter.uuid, 'session')?.combat?.initiative?.total || 0;
RollStats._onRollInitiative(synFighter, preCombatInitCombat.combatants);
assert.equal(RollStats._getPeriodData(synFighter.uuid, 'session')?.combat?.initiative?.total, prevSessInitTotal + 1, 'Pre-combat initiative recorded in session');
preCombatInitCombat.started = true;
preCombatInitCombat.round = 1;
RollStats._onCombatStart(preCombatInitCombat);
assert.equal(RollStats._getPeriodData(synFighter.uuid, 'combat')?.combat?.initiative?.total, 1, 'Pre-combat initiative mirrored into lastCombat on combat start');
assert.equal(RollStats._getPeriodData(synFighter.uuid, 'session')?.combat?.initiative?.total, prevSessInitTotal + 1, 'Mirroring pre-combat initiative into lastCombat does NOT double-count session');

game.combat = null;
game.actors.party = null;
game.users = prevUsers7;

console.log('stat-tracker smoke: ALL ASSERTIONS PASSED');
process.exit(0);
