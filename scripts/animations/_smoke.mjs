// Attack animation audio & damageType resolution smoke test outside Foundry.
// Verifies ranged weapon, firearm, thrown, spell, and melee SFX selection
// both standalone (PSFX Free & Patreon) and with Automated Animations sync.
// Run: node scripts/animations/_smoke.mjs

import assert from 'node:assert/strict';

/* ------------------------------ Foundry stubs ------------------------------ */

const hooksMap = new Map();
globalThis.Hooks = {
  on(name, fn) {
    if (!hooksMap.has(name)) hooksMap.set(name, []);
    hooksMap.get(name).push(fn);
  },
  once(name, fn) {
    this.on(name, fn);
  },
  off(name, fn) {
    const arr = hooksMap.get(name);
    if (!arr) return;
    const idx = arr.indexOf(fn);
    if (idx >= 0) arr.splice(idx, 1);
  },
  callAll(name, ...args) {
    for (const fn of [...(hooksMap.get(name) || [])]) fn(...args);
  }
};

globalThis.foundry = {
  canvas: {
    placeables: {
      Token: class Token {}
    }
  },
  documents: {
    BaseToken: class BaseToken {}
  },
  applications: {
    api: {
      ApplicationV2: class ApplicationV2 {}
    }
  }
};
globalThis.Token = globalThis.foundry.canvas.placeables.Token;
globalThis.TokenDocument = globalThis.foundry.documents.BaseToken;

globalThis.window = { addEventListener() {} };
globalThis.document = {
  createElement() {
    return {
      width: 96,
      height: 12,
      getContext() { return null; }
    };
  }
};

const settingsStore = new Map();
const modulesMap = new Map([
  ['showstopper', { id: 'showstopper', active: true, api: {} }],
  ['autoanimations', { id: 'autoanimations', active: false }],
  ['midi-qol', { id: 'midi-qol', active: false }]
]);

globalThis.game = {
  system: { id: 'dnd5e' },
  user: { id: 'u1', isGM: true, targets: new Set() },
  users: Object.assign([{ id: 'u1', active: true, isGM: true }], {
    get(id) { return this.find((u) => u.id === id) ?? null; }
  }),
  combat: { started: true },
  modules: modulesMap,
  socket: { on() {}, emit() {} },
  settings: {
    register(mod, key, cfg) {
      if (!settingsStore.has(`${mod}.${key}`)) settingsStore.set(`${mod}.${key}`, cfg.default);
    },
    registerMenu() {},
    get(mod, key) { return settingsStore.get(`${mod}.${key}`); },
    set(mod, key, val) { settingsStore.set(`${mod}.${key}`, val); }
  },
  i18n: { localize: (k) => k }
};

const tokenMap = new Map();
globalThis.canvas = {
  grid: { size: 100 },
  scene: { id: 'scene1', grid: { distance: 5 } },
  tokens: {
    get(id) { return tokenMap.get(id) ?? null; },
    placeables: []
  },
  stage: { pivot: { x: 500, y: 500 }, scale: { x: 1 } },
  dimensions: { width: 2000, height: 2000 },
  animatePan: async () => {}
};

// Track every played Sequencer sound (string list + detailed records for audio-sync assertions)
const playedSounds = [];
const playedSoundRecords = [];
const psfxEntries = new Set([
  'psfx.weapon-swooshes.light.v1',
  'psfx.weapon-swooshes.heavy.v1',
  'psfx.weapon-swooshes.fire.v1',
  'psfx.weapon-swooshes.cold.v1',
  'psfx.weapon-swooshes.lightning.v1',
  'psfx.weapon-swooshes.necrotic.v1',
  'psfx.weapon-swooshes.psychic.v1',
  'psfx.impacts.slashing.v1',
  'psfx.impacts.bludgeoning.v1',
  'psfx.impacts.magicaleffects.fire',
  'psfx.impacts.magicaleffects.cold',
  'psfx.impacts.magicaleffects.lightning',
  'psfx.impacts.magicaleffects.necrotic',
  'psfx.impacts.magicaleffects.psychic',
  'psfx.impacts.magicaleffects.generic',
  'psfx.cantrips.acid-splash.v1.05ft',
  'psfx.cantrips.acid-splash.v1',
  'psfx.cantrips.poison-spray.v1',
  'psfx.cantrips.thunderclap.v1',
  'psfx.cantrips.sacred-flame.v1.001.target',
  'psfx.cantrips.sacred-flame.v1',
  'psfx.ranged-magic.generic.missile.only.001.05ft',
  'psfx.ranged-magic.generic.missile.only.001.15ft',
  'psfx.ranged-magic.generic.missile.only.001.30ft',
  'psfx.ranged-magic.generic.missile.only.001.60ft',
  'psfx.ranged-magic.generic.missile.only.001.90ft',
  'psfx.ranged-magic.generic.missile.only',
  'psfx.ranged-magic.generic.projectile.ranged.001.05ft',
  'psfx.ranged-magic.generic.projectile.ranged.001.15ft',
  'psfx.ranged-magic.generic.projectile.ranged.001.30ft',
  'psfx.ranged-magic.generic.projectile.ranged.001.60ft',
  'psfx.ranged-magic.generic.projectile.ranged.001.90ft',
  'psfx.ranged-magic.generic.projectile.ranged',
  'psfx.casting.generic.001',
  'psfx.ranged-weapons.longbow.v1.05ft',
  'psfx.ranged-weapons.longbow.v1.15ft',
  'psfx.ranged-weapons.longbow.v1.30ft',
  'psfx.ranged-weapons.longbow.v1.60ft',
  'psfx.ranged-weapons.longbow.v1.90ft',
  'psfx.ranged-weapons.longbow.v1',
  'psfx.ranged-weapons.guns.single-fire.revolver',
  'psfx.ranged-weapons.guns.single-fire.rifle',
  'psfx.ranged-weapons.guns.single-fire.musket',
  'psfx.ranged-weapons.guns.single-fire.shotgun',
  'psfx.ranged-weapons.guns.single-fire.energy-blaster',
  'psfx.ranged-weapons.guns.single-fire.energy-rifle',
  'psfx.ranged-weapons.guns.single-fire',
  'psfx.ranged-weapons.guns.prepare.revolver',
  'psfx.ranged-weapons.guns.prepare.shotgun',
  'psfx.ranged-weapons.guns.prepare',
  'psfx.1st-level-spells.shield-spell.intro.v1',
  'psfx.weapon-attacks.sword.v1',
  'psfx.weapon-attacks.spear.v1',
  'psfx.cantrips.mind-sliver.v1',
  'psfx.cantrips.fire-bolt',
  'psfx.cantrips.eldritch-blast.v1',
  'psfx.cantrips.ray-of-frost'
]);

globalThis.Sequencer = {
  Database: {
    entryExists: (p) => psfxEntries.has(p),
    registerEntries() {}
  },
  EffectManager: {
    getEffects: () => [],
    endEffects() {}
  }
};

class FakeSequence {
  constructor() {
    this._sounds = [];
  }
  sound() {
    const rec = { file: null, volume: 0.8, local: false, startTimeMs: 0, durationMs: 0 };
    this._sounds.push(rec);
    const builder = {
      file: (f) => { rec.file = f; return builder; },
      volume: (v) => { rec.volume = v; return builder; },
      startTime: (ms) => { rec.startTimeMs = ms; return builder; },
      duration: (ms) => { rec.durationMs = ms; return builder; },
      fadeInAudio: () => { throw new Error('SequencerGlobalSound.fadeInAudio() must not be used (volume-jump bug)'); },
      fadeOutAudio: () => { throw new Error('SequencerGlobalSound.fadeOutAudio() must not be used (volume-jump bug)'); },
      locally: () => { rec.local = true; return builder; },
      play: () => {
        for (const s of this._sounds) {
          if (s.file) {
            playedSounds.push(s.file);
            playedSoundRecords.push({ ...s });
          }
        }
        return Promise.resolve();
      }
    };
    return builder;
  }
  effect() {
    const builder = {
      file: () => builder,
      atLocation: () => builder,
      anchor: () => builder,
      rotateTowards: () => builder,
      rotate: () => builder,
      mirrorY: () => builder,
      size: () => builder,
      scale: () => builder,
      stretchTo: () => builder,
      moveTowards: () => builder,
      duration: () => builder,
      delay: () => builder,
      tint: () => builder,
      opacity: () => builder,
      playbackRate: () => builder,
      blendMode: () => builder,
      randomRotation: () => builder,
      screenSpace: () => builder,
      screenSpaceAboveUI: () => builder,
      name: () => builder,
      persist: () => builder,
      fadeIn: () => builder,
      fadeOut: () => builder,
      play: () => Promise.resolve()
    };
    return builder;
  }
  play() {
    for (const s of this._sounds) if (s.file) playedSounds.push(s.file);
    return Promise.resolve();
  }
}
globalThis.Sequence = FakeSequence;

// Fast no-op meshAnim so full choreography tests run quickly without timers hanging
globalThis.showstopper = {
  meshAnim: {
    animate: async () => {},
    flash: () => {},
    reset: async () => {}
  },
  cinematicBars: { show() {} }
};

/* ------------------------------ Load modules ------------------------------- */

const attackMod = await import('./attack.mjs');
await import('./attack-triggers.mjs');

// Trigger init hook so settings & handlers register
Hooks.callAll('init');

// Enable animations, disable camera/bars/darken to keep tests focused and fast
game.settings.set('showstopper', 'sAnimSettings', {
  enableAnim: true,
  combatOnly: false,
  enableAutoPan: false,
  enableBars: false,
  enableDarken: false,
  enableAttackAnim: true,
  enableRangedAnim: true,
  enableSpellAnim: true,
  enableCrit: true,
  midiTrigger: true,
  aaSync: true
});

function makeToken(id, x, y) {
  const tok = Object.assign(new globalThis.Token(), {
    id,
    x,
    y,
    w: 100,
    h: 100,
    bounds: { x, y, width: 100, height: 100 },
    center: { x: x + 50, y: y + 50 },
    document: { id, width: 1, height: 1 },
    actor: {
      system: { attributes: { ac: { value: 14 } } },
      items: [],
      statuses: new Set(),
      effects: []
    }
  });
  tokenMap.set(id, tok);
  return tok;
}

const MELEE_PHYSICAL_IMPACTS = new Set([
  'psfx.impacts.slashing.v1',
  'psfx.impacts.bludgeoning.v1'
]);

/* -------------------- 1. Unit tests: resolveItemDamageType ----------------- */

// dnd5e v6 Spell: damage lives ONLY on activity.damage.parts[0].types (Set)
const fireBoltActivity = {
  type: 'attack',
  attack: { type: { value: 'ranged', classification: 'spell' } },
  damage: { includeBase: false, parts: [{ types: new Set(['fire']) }] }
};
const fireBoltSpell = {
  id: 'spell-firebolt',
  name: 'Fire Bolt',
  type: 'spell',
  system: {
    activities: new Map([['atk1', fireBoltActivity]])
  }
};
assert.equal(attackMod.resolveItemDamageType(fireBoltSpell, fireBoltActivity, 'rsak'), 'fire',
  'dnd5e v6 spell with explicit activity must resolve fire');
assert.equal(attackMod.resolveItemDamageType(fireBoltSpell, null, 'rsak'), 'fire',
  'dnd5e v6 spell without explicit activity must scan item.system.activities');

// dnd5e v6 Monster Feat: ranged weapon-classified elemental spit
const acidSpitActivity = {
  type: 'attack',
  attack: { type: { value: 'ranged', classification: 'weapon' } },
  damage: { includeBase: false, parts: [{ types: new Set(['acid']) }] }
};
const acidSpitFeat = {
  id: 'feat-acidspit',
  name: 'Acid Spit',
  type: 'feat',
  system: { activities: new Map([['a1', acidSpitActivity]]) }
};
assert.equal(attackMod.resolveItemDamageType(acidSpitFeat, acidSpitActivity, 'rwak'), 'acid',
  'dnd5e v6 feat ranged attack must resolve acid, not fallback piercing');

// dnd5e v6 Weapon with alternate elemental activity (includeBase: false)
const altAct = {
  type: 'attack',
  attack: { type: { value: 'ranged', classification: 'weapon' } },
  damage: { includeBase: false, parts: [{ types: new Set(['lightning']) }] }
};
const stormBow = {
  id: 'w-stormbow',
  name: 'Storm Bow',
  type: 'weapon',
  system: {
    type: { value: 'martialR' },
    damage: { base: { types: new Set(['piercing']) } },
    activities: new Map([['alt', altAct]])
  }
};
assert.equal(attackMod.resolveItemDamageType(stormBow, altAct, 'rwak'), 'lightning',
  'activity with includeBase:false must override weapon base damage type');

// Empty string in legacy damage.parts must NOT leak as ""
const emptyLegacyItem = {
  id: 'w-empty',
  name: 'Broken Bow',
  type: 'weapon',
  system: { damage: { parts: [['1d8', '']] } }
};
assert.equal(attackMod.resolveItemDamageType(emptyLegacyItem, null, 'rwak'), 'piercing',
  'empty string in legacy damage.parts must fall through to delivery fallback');
assert.equal(attackMod.resolveItemDamageType(emptyLegacyItem, null, 'rsak'), 'force',
  'empty string in legacy damage.parts for rsak must fall through to force');

// Null item fallbacks
assert.equal(attackMod.resolveItemDamageType(null, null, 'rsak'), 'force');
assert.equal(attackMod.resolveItemDamageType(null, null, 'rwak'), 'piercing');
assert.equal(attackMod.resolveItemDamageType(null, null, 'mwak'), 'bludgeoning');

/* -------------------- 2. Unit tests: resolveImpactPsfxKey ------------------ */

// Physical ranged weapons (bow/crossbow/firearm) without AA: NO melee slash/bludgeon impact!
assert.equal(attackMod.resolveImpactPsfxKey('piercing', { delivery: 'rwak', isThrown: false, isFirearm: false }), null,
  'bow piercing hit must not play melee slashing impact');
assert.equal(attackMod.resolveImpactPsfxKey('bludgeoning', { delivery: 'rwak', isThrown: false, isFirearm: false }), null,
  'sling bludgeoning hit must not play melee bludgeoning impact');
assert.equal(attackMod.resolveImpactPsfxKey('piercing', { delivery: 'rwak', isThrown: false, isFirearm: true }), null,
  'firearm piercing hit must not play melee slashing impact');

// Elemental bow/firearm without AA: plays elemental impact
assert.equal(attackMod.resolveImpactPsfxKey('fire', { delivery: 'rwak', isThrown: false, isFirearm: false }),
  'psfx.impacts.magicaleffects.fire',
  'fire arrow hit must play fire impact');
assert.deepEqual(attackMod.resolveImpactPsfxKey('radiant', { delivery: 'rwak', isThrown: false, isFirearm: true }),
  ['psfx.cantrips.sacred-flame.v1.001.target', 'psfx.cantrips.sacred-flame.v1'],
  'radiant laser pistol hit must play radiant target impact');

// Ranged spell (rsak) with physical damage (e.g. Ice Knife, Catapult): magical impact, NOT melee slash/bludgeon
assert.equal(attackMod.resolveImpactPsfxKey('piercing', { delivery: 'rsak' }),
  'psfx.impacts.magicaleffects.generic',
  'rsak piercing (Ice Knife) must play magical generic impact, not melee slash');
assert.equal(attackMod.resolveImpactPsfxKey('bludgeoning', { delivery: 'rsak' }),
  'psfx.impacts.magicaleffects.generic',
  'rsak bludgeoning (Catapult) must play magical generic impact, not melee bludgeon');

// AA primary sound suppresses Showstopper ranged impact even when secondary sound is disabled
assert.equal(attackMod.resolveImpactPsfxKey('fire', { delivery: 'rsak', aaHasPrimarySound: true, aaHasSecondarySound: false }), null,
  'AA primary sound on ranged spell must suppress Showstopper impact');
assert.equal(attackMod.resolveImpactPsfxKey('piercing', { delivery: 'rwak', isThrown: true, aaHasPrimarySound: true, aaHasSecondarySound: false }), null,
  'AA primary sound on thrown weapon must suppress Showstopper impact');

// Melee (mwak / msak) preserved
assert.equal(attackMod.resolveImpactPsfxKey('slashing', { delivery: 'mwak' }), 'psfx.impacts.slashing.v1');
assert.equal(attackMod.resolveImpactPsfxKey('bludgeoning', { delivery: 'mwak' }), 'psfx.impacts.bludgeoning.v1');
assert.equal(attackMod.resolveImpactPsfxKey('lightning', { delivery: 'msak' }), 'psfx.impacts.magicaleffects.lightning');

// Thrown melee weapon without AA: slashing/bludgeoning keep impact, piercing does NOT play melee slashing
assert.equal(attackMod.resolveImpactPsfxKey('slashing', { delivery: 'rwak', isThrown: true }), 'psfx.impacts.slashing.v1');
assert.equal(attackMod.resolveImpactPsfxKey('bludgeoning', { delivery: 'rwak', isThrown: true }), 'psfx.impacts.bludgeoning.v1');
assert.equal(attackMod.resolveImpactPsfxKey('piercing', { delivery: 'rwak', isThrown: true }), null,
  'thrown piercing weapon (javelin/dagger) must not play melee slashing impact');

/* -------------------- 2b. Unit tests: resolveAASoundFlags ------------------ */

const pos30ft = { distance: 600, gridSize: 100 };
const pos5ft = { distance: 100, gridSize: 100 };

// Non-modules file paths & URLs in AA must be recognized as playable
assert.deepEqual(
  attackMod.resolveAASoundFlags({
    menu: 'range',
    primary: { sound: { enable: true, file: 'worlds/myworld/sfx/arrow.ogg' } }
  }, 'rwak', pos30ft),
  { aaHasPrimarySound: true, aaHasSecondarySound: false },
  'worlds/ file path in AA primary.sound must be treated as playable'
);
assert.deepEqual(
  attackMod.resolveAASoundFlags({
    menu: 'range',
    primary: { sound: { enable: true, file: 'https://cdn.example.com/bolt.mp3' } }
  }, 'rsak', pos30ft),
  { aaHasPrimarySound: true, aaHasSecondarySound: false },
  'https:// URL in AA primary.sound must be treated as playable'
);
assert.deepEqual(
  attackMod.resolveAASoundFlags({
    menu: 'range',
    primary: { sound: { enable: true, file: '   ' } }
  }, 'rwak', pos30ft),
  { aaHasPrimarySound: false, aaHasSecondarySound: false },
  'blank sound file must not suppress Showstopper audio'
);

// AA menu === "sound" ONLY uses soundOnly.sound, NOT primary.sound
assert.deepEqual(
  attackMod.resolveAASoundFlags({
    menu: 'sound',
    primary: { sound: { enable: true, file: 'psfx.cantrips.fire-bolt' } },
    soundOnly: { sound: { enable: false, file: '' } }
  }, 'rsak', pos30ft),
  { aaHasPrimarySound: false, aaHasSecondarySound: false },
  'menu:sound must ignore primary.sound when soundOnly.sound is disabled'
);
assert.deepEqual(
  attackMod.resolveAASoundFlags({
    menu: 'sound',
    soundOnly: { sound: { enable: true, file: 'psfx.ranged-weapons.longbow.v1' } }
  }, 'rwak', pos30ft),
  { aaHasPrimarySound: true, aaHasSecondarySound: false },
  'menu:sound must recognize soundOnly.sound'
);

// AA menu === "melee" with meleeSwitch (e.g. Yklwa / Dagger thrown at 30ft vs melee at 5ft)
assert.deepEqual(
  attackMod.resolveAASoundFlags({
    menu: 'melee',
    primary: { sound: { enable: true, file: 'psfx.weapon-attacks.spear.v1' } },
    meleeSwitch: { options: { switchType: 'on' }, sound: { enable: false, file: '' } }
  }, 'rwak', pos30ft),
  { aaHasPrimarySound: false, aaHasSecondarySound: false },
  'melee menu thrown at 30ft uses meleeSwitch.sound (disabled), NOT primary.sound'
);
assert.deepEqual(
  attackMod.resolveAASoundFlags({
    menu: 'melee',
    primary: { sound: { enable: false, file: '' } },
    meleeSwitch: { options: { switchType: 'on' }, sound: { enable: true, file: 'psfx.weapon-swooshes.light.v1' } }
  }, 'rwak', pos30ft),
  { aaHasPrimarySound: true, aaHasSecondarySound: false },
  'melee menu thrown at 30ft with active meleeSwitch.sound must report aaHasPrimarySound=true'
);
assert.deepEqual(
  attackMod.resolveAASoundFlags({
    menu: 'melee',
    primary: { sound: { enable: true, file: 'psfx.weapon-attacks.sword.v1' } },
    meleeSwitch: { options: { switchType: 'on' }, sound: { enable: false, file: '' } }
  }, 'rwak', pos5ft),
  { aaHasPrimarySound: true, aaHasSecondarySound: false },
  'melee menu within 5ft does not switch to rangeArray, so primary.sound plays'
);
assert.deepEqual(
  attackMod.resolveAASoundFlags({
    menu: 'melee',
    primary: { sound: { enable: false, file: '' } },
    meleeSwitch: { options: { switchType: 'off' }, sound: { enable: true, file: 'psfx.weapon-swooshes.light.v1' } }
  }, 'rwak', pos30ft),
  { aaHasPrimarySound: false, aaHasSecondarySound: false },
  'melee menu with switchType:off must ignore stale meleeSwitch.sound'
);

// AA source.enable && source.sound counts as primary audio
assert.deepEqual(
  attackMod.resolveAASoundFlags({
    menu: 'range',
    primary: { sound: { enable: false, file: '' } },
    source: { enable: true, sound: { enable: true, file: 'psfx.impacts.magicaleffects.fire' } }
  }, 'rsak', pos30ft),
  { aaHasPrimarySound: true, aaHasSecondarySound: false },
  'enabled AA source.sound must count as aaHasPrimarySound'
);

/* -------------------- 3. Integration tests: playAttackAnimation ------------ */

const shooter = makeToken('t-shooter', 100, 100);
const target1 = makeToken('t-target1', 700, 100); // 600px = 6 cells = 30ft
const target2 = makeToken('t-target2', 400, 100); // 300px = 3 cells = 15ft

// 3a. Longbow standard hit (no AA)
playedSounds.length = 0;
const longbow = {
  id: 'w-longbow',
  name: 'Longbow',
  type: 'weapon',
  system: {
    type: { value: 'martialR', baseItem: 'longbow' },
    properties: new Set(['amm', 'hvy', 'two']),
    damage: { base: { types: new Set(['piercing']) } }
  }
};
await attackMod.playAttackAnimation({
  attacker: shooter,
  target: target1,
  attackState: 'hit',
  item: longbow,
  delivery: 'rwak'
});
assert.deepEqual(playedSounds, ['psfx.ranged-weapons.longbow.v1.30ft'],
  `Longbow hit should play distance-matched longbow only, got: ${JSON.stringify(playedSounds)}`);

// 3b. Longbow critical hit (no AA) — still NO melee slash sound
playedSounds.length = 0;
await attackMod.playAttackAnimation({
  attacker: shooter,
  target: target1,
  attackState: 'crit',
  item: longbow,
  delivery: 'rwak'
});
assert.ok(playedSounds.every((s) => !MELEE_PHYSICAL_IMPACTS.has(s)),
  `Longbow crit must not play melee physical impact, got: ${JSON.stringify(playedSounds)}`);

// 3c. Longbow volley with extraTargets (no AA) — neither primary nor extra target plays melee slash
playedSounds.length = 0;
await attackMod.playAttackAnimation({
  attacker: shooter,
  target: target1,
  extraTargets: [{ target: target2, attackState: 'hit' }],
  attackState: 'hit',
  item: longbow,
  delivery: 'rwak'
});
assert.ok(playedSounds.includes('psfx.ranged-weapons.longbow.v1.30ft'), 'volley primary uses 30ft');
assert.ok(playedSounds.includes('psfx.ranged-weapons.longbow.v1.15ft'), 'volley extra uses 15ft');
assert.ok(playedSounds.every((s) => !MELEE_PHYSICAL_IMPACTS.has(s)),
  `Longbow volley must not play melee physical impact, got: ${JSON.stringify(playedSounds)}`);

// 3d. Kinetic Pistol hit & crit (no AA) — NO melee slash impact!
const pistol = {
  id: 'w-pistol',
  name: 'Pistol',
  type: 'weapon',
  system: {
    type: { value: 'martialR', baseItem: 'pistol' },
    properties: new Set(['fir', 'amm', 'lod']),
    damage: { base: { types: new Set(['piercing']) } }
  }
};
playedSounds.length = 0;
await attackMod.playAttackAnimation({
  attacker: shooter,
  target: target1,
  attackState: 'hit',
  item: pistol,
  delivery: 'rwak'
});
assert.deepEqual(playedSounds, ['psfx.ranged-weapons.guns.single-fire.revolver'],
  `Pistol hit should play revolver shot only, got: ${JSON.stringify(playedSounds)}`);

playedSounds.length = 0;
await attackMod.playAttackAnimation({
  attacker: shooter,
  target: target1,
  attackState: 'crit',
  item: pistol,
  delivery: 'rwak'
});
assert.deepEqual(playedSounds, ['psfx.ranged-weapons.guns.single-fire.rifle'],
  `Pistol crit should play heavy gunshot only (no melee slash), got: ${JSON.stringify(playedSounds)}`);

// 3e. Energy Pistol (Laser Pistol, radiant damage, no AA) — plays energy-blaster + radiant target impact, NOT piercing/slashing!
const laserPistol = {
  id: 'w-laser',
  name: 'Laser Pistol',
  type: 'weapon',
  system: {
    type: { value: 'firearm', baseItem: 'pistol' },
    properties: new Set(['fir']),
    damage: { base: { types: new Set(['radiant']) } }
  }
};
playedSounds.length = 0;
await attackMod.playAttackAnimation({
  attacker: shooter,
  target: target1,
  attackState: 'hit',
  item: laserPistol,
  delivery: 'rwak'
});
assert.deepEqual(playedSounds, [
  'psfx.ranged-weapons.guns.single-fire.energy-blaster',
  'psfx.cantrips.sacred-flame.v1.001.target'
], `Laser pistol hit should play energy-blaster + radiant impact, got: ${JSON.stringify(playedSounds)}`);

// 3f. Fire Bolt (dnd5e v6 spell, no AA) — distance-matched magical launch + fire impact, ZERO physical melee sounds!
playedSounds.length = 0;
await attackMod.playAttackAnimation({
  attacker: shooter,
  target: target1,
  attackState: 'hit',
  item: fireBoltSpell,
  delivery: 'rsak',
  activity: fireBoltActivity
});
assert.deepEqual(playedSounds, [
  'psfx.ranged-magic.generic.missile.only.001.30ft',
  'psfx.impacts.magicaleffects.fire'
], `Fire Bolt hit at 30ft should play 30ft ranged-magic launch + fire impact, got: ${JSON.stringify(playedSounds)}`);

// 3f2. Fire Bolt at point-blank (5ft) selects 05ft bucket, not random 90ft
const targetClose = makeToken('t-close', 200, 100); // 100px = 1 cell = 5ft
playedSounds.length = 0;
await attackMod.playAttackAnimation({
  attacker: shooter,
  target: targetClose,
  attackState: 'hit',
  item: fireBoltSpell,
  delivery: 'rsak',
  activity: fireBoltActivity
});
assert.deepEqual(playedSounds, [
  'psfx.ranged-magic.generic.missile.only.001.05ft',
  'psfx.impacts.magicaleffects.fire'
], `Fire Bolt hit at 5ft should play 05ft ranged-magic launch + fire impact, got: ${JSON.stringify(playedSounds)}`);

// 3g. Acid Spit (dnd5e v6 feat, delivery=rwak, no AA) — magical launch + acid impact, NO longbow & NO melee slash!
playedSounds.length = 0;
await attackMod.playAttackAnimation({
  attacker: shooter,
  target: target1,
  attackState: 'hit',
  item: acidSpitFeat,
  delivery: 'rwak',
  activity: acidSpitActivity
});
assert.deepEqual(playedSounds, [
  'psfx.ranged-magic.generic.missile.only.001.30ft',
  'psfx.cantrips.acid-splash.v1.05ft'
], `Acid Spit must play ranged-magic launch + acid impact (NOT longbow or melee slash), got: ${JSON.stringify(playedSounds)}`);

// 3g2. Dart (simpleR with thr property), Sling, Blowgun — NO melee slashing/bludgeoning impact & NO longbow twang!
const dartItem = {
  id: 'w-dart',
  name: 'Dart',
  type: 'weapon',
  system: {
    type: { value: 'simpleR', baseItem: 'dart' },
    properties: new Set(['fin', 'thr']),
    damage: { base: { types: new Set(['piercing']) } }
  }
};
playedSounds.length = 0;
await attackMod.playAttackAnimation({
  attacker: shooter,
  target: target1,
  attackState: 'hit',
  item: dartItem,
  delivery: 'rwak'
});
assert.deepEqual(playedSounds, ['psfx.weapon-swooshes.light.v1'],
  `Dart hit should play light swoosh only (no longbow, no melee slash), got: ${JSON.stringify(playedSounds)}`);

const slingItem = {
  id: 'w-sling',
  name: 'Sling',
  type: 'weapon',
  system: {
    type: { value: 'simpleR', baseItem: 'sling' },
    ammunition: { type: 'slingBullet' },
    properties: new Set(['amm']),
    damage: { base: { types: new Set(['bludgeoning']) } }
  }
};
playedSounds.length = 0;
await attackMod.playAttackAnimation({
  attacker: shooter,
  target: target1,
  attackState: 'hit',
  item: slingItem,
  delivery: 'rwak'
});
assert.deepEqual(playedSounds, ['psfx.weapon-swooshes.light.v1'],
  `Sling hit should play light swoosh only (no longbow, no melee bludgeon), got: ${JSON.stringify(playedSounds)}`);

const blowgunItem = {
  id: 'w-blowgun',
  name: 'Blowgun',
  type: 'weapon',
  system: {
    type: { value: 'martialR', baseItem: 'blowgun' },
    ammunition: { type: 'blowgunNeedle' },
    properties: new Set(['amm', 'lod']),
    damage: { base: { types: new Set(['piercing']) } }
  }
};
playedSounds.length = 0;
await attackMod.playAttackAnimation({
  attacker: shooter,
  target: target1,
  attackState: 'hit',
  item: blowgunItem,
  delivery: 'rwak'
});
assert.deepEqual(playedSounds, ['psfx.weapon-swooshes.light.v1'],
  `Blowgun hit should play light swoosh only (no longbow, no melee slash), got: ${JSON.stringify(playedSounds)}`);

// 3h. Automated Animations active with primary.sound enabled & secondary.sound disabled (like dnd5e-animations)
modulesMap.set('autoanimations', { id: 'autoanimations', active: true });
settingsStore.set('autoanimations.killAllAnim', 'on');
settingsStore.set('autoanimations.globaldelay', 0);

playedSounds.length = 0;
const clonedData = {
  item: fireBoltSpell,
  activity: fireBoltActivity,
  token: shooter,
  targets: [target1],
  deferrals: []
};
const aaAnimData = {
  menu: 'range',
  primary: {
    sound: { enable: true, file: 'psfx.cantrips.fire-bolt' },
    options: { playbackRate: 1 }
  },
  secondary: { enable: false, sound: { enable: false, file: '' } },
  target: { enable: false, sound: { enable: false, file: '' } }
};
// Register AA deferral ticket via hook, then run playAttackAnimation
Hooks.callAll('AutomatedAnimations-WorkflowStart', clonedData, aaAnimData);
// Use sound-only menu to avoid AARangedSyncSession waiting for live Sequencer effects in headless Node
const clonedLongbow = {
  item: longbow,
  token: shooter,
  targets: [target1],
  deferrals: []
};
const aaLongbowSoundOnly = {
  menu: 'sound',
  soundOnly: { sound: { enable: true, file: 'psfx.ranged-weapons.longbow.v1' } },
  secondary: { enable: false, sound: { enable: false, file: '' } }
};
// Flush previous ticket cleanly
attackMod.flushUnclaimedAATicketsForToken(shooter.id, { abort: true });
Hooks.callAll('AutomatedAnimations-WorkflowStart', clonedLongbow, aaLongbowSoundOnly);
await attackMod.playAttackAnimation({
  attacker: shooter,
  target: target1,
  attackState: 'hit',
  item: longbow,
  delivery: 'rwak'
});
assert.deepEqual(playedSounds, [],
  `With AA primary sound active on ranged hit, Showstopper must play 0 overlapping sounds, got: ${JSON.stringify(playedSounds)}`);

// Same check for Fire Bolt with AA soundOnly (and secondary disabled)
playedSounds.length = 0;
const clonedSpell = {
  item: fireBoltSpell,
  activity: fireBoltActivity,
  token: shooter,
  targets: [target1],
  deferrals: []
};
const aaSpellSoundOnly = {
  menu: 'sound',
  soundOnly: { sound: { enable: true, file: 'psfx.cantrips.fire-bolt' } },
  secondary: { enable: false, sound: { enable: false, file: '' } }
};
Hooks.callAll('AutomatedAnimations-WorkflowStart', clonedSpell, aaSpellSoundOnly);
await attackMod.playAttackAnimation({
  attacker: shooter,
  target: target1,
  attackState: 'hit',
  item: fireBoltSpell,
  delivery: 'rsak',
  activity: fireBoltActivity
});
assert.deepEqual(playedSounds, [],
  `With AA soundOnly active on ranged spell, Showstopper must play 0 overlapping sounds, got: ${JSON.stringify(playedSounds)}`);

// Ranged miss (bow + firearm) with AA primary sound must NOT layer SWOOSH_LIGHT on miss
playedSounds.length = 0;
Hooks.callAll('AutomatedAnimations-WorkflowStart',
  { item: longbow, token: shooter, targets: [target1], deferrals: [] },
  aaLongbowSoundOnly
);
await attackMod.playAttackAnimation({
  attacker: shooter,
  target: target1,
  attackState: 'miss',
  item: longbow,
  delivery: 'rwak'
});
assert.deepEqual(playedSounds, [],
  `With AA primary sound active on ranged bow miss, Showstopper must play 0 overlapping sounds, got: ${JSON.stringify(playedSounds)}`);

playedSounds.length = 0;
Hooks.callAll('AutomatedAnimations-WorkflowStart',
  { item: pistol, token: shooter, targets: [target1], deferrals: [] },
  { menu: 'sound', soundOnly: { sound: { enable: true, file: 'worlds/myworld/gunshot.ogg' } } }
);
await attackMod.playAttackAnimation({
  attacker: shooter,
  target: target1,
  attackState: 'miss',
  item: pistol,
  delivery: 'rwak'
});
assert.deepEqual(playedSounds, [],
  `With AA custom worlds/ sound active on firearm miss, Showstopper must play 0 overlapping sounds, got: ${JSON.stringify(playedSounds)}`);

// 3i. Free PSFX fallback: removing patreon-only energy-blaster still plays kinetic revolver + radiant impact (no melee slash)
modulesMap.set('autoanimations', { id: 'autoanimations', active: false });
psfxEntries.delete('psfx.ranged-weapons.guns.single-fire.energy-blaster');
psfxEntries.delete('psfx.ranged-weapons.guns.single-fire.energy-rifle');
playedSounds.length = 0;
await attackMod.playAttackAnimation({
  attacker: shooter,
  target: target1,
  attackState: 'hit',
  item: laserPistol,
  delivery: 'rwak'
});
assert.deepEqual(playedSounds, [
  'psfx.ranged-weapons.guns.single-fire.revolver',
  'psfx.cantrips.sacred-flame.v1.001.target'
], `Free PSFX laser pistol should fall back to revolver + radiant impact, got: ${JSON.stringify(playedSounds)}`);

// 3j. midi-qol.AttackRollComplete hook forwards workflow.activity so Fire Bolt resolves fire damage
modulesMap.set('midi-qol', { id: 'midi-qol', active: true });
playedSounds.length = 0;
const midiHandlers = hooksMap.get('midi-qol.AttackRollComplete') || [];
assert.ok(midiHandlers.length >= 1, 'midi-qol.AttackRollComplete handler must be registered');
for (const h of midiHandlers) {
  await h({
    token: shooter,
    item: fireBoltSpell,
    activity: fireBoltActivity,
    targets: new Set([target1]),
    hitTargets: new Set([target1]),
    attackTotal: 20,
    isCritical: false,
    isFumble: false
  });
}
assert.deepEqual(playedSounds, [
  'psfx.ranged-magic.generic.missile.only.001.30ft',
  'psfx.impacts.magicaleffects.fire'
], `Midi hook for Fire Bolt must play 30ft magical launch + fire impact, got: ${JSON.stringify(playedSounds)}`);

// 3j2. midi-qol + AA playonDamage=true defers on AttackRollComplete and claims AA ticket on DamageRollComplete
modulesMap.set('autoanimations', { id: 'autoanimations', active: true });
settingsStore.set('autoanimations.killAllAnim', 'on');
settingsStore.set('autoanimations.globaldelay', 0);
settingsStore.set('autoanimations.playonDamageCore', false);
settingsStore.set('autoanimations.playonDamage', true);
playedSounds.length = 0;
const midiWorkflow = {
  token: shooter,
  item: Object.assign({ hasDamage: true, hasAreaTarget: false }, fireBoltSpell),
  activity: Object.assign({ uuid: 'act-fb-midi-1' }, fireBoltActivity),
  targets: new Set([target1]),
  hitTargets: new Set([target1]),
  attackTotal: 20,
  isCritical: false,
  isFumble: false
};
for (const h of midiHandlers) await h(midiWorkflow);
assert.deepEqual(playedSounds, [],
  `midi AttackRollComplete with AA playonDamage=true must defer (0 sounds before damage), got: ${JSON.stringify(playedSounds)}`);

// Now AA fires on midi DamageRollComplete with its own sound
Hooks.callAll('AutomatedAnimations-WorkflowStart',
  { item: midiWorkflow.item, activity: midiWorkflow.activity, token: shooter, targets: [target1], deferrals: [] },
  { menu: 'sound', soundOnly: { sound: { enable: true, file: 'psfx.cantrips.fire-bolt' } } }
);
const midiDmgHandlers = hooksMap.get('midi-qol.DamageRollComplete') || [];
assert.ok(midiDmgHandlers.length >= 1, 'midi-qol.DamageRollComplete handler must be registered');
for (const h of midiDmgHandlers) await h(midiWorkflow);
assert.deepEqual(playedSounds, [],
  `midi DamageRollComplete with AA ticket must suppress Showstopper overlapping sounds, got: ${JSON.stringify(playedSounds)}`);
settingsStore.set('autoanimations.playonDamage', false);
modulesMap.set('autoanimations', { id: 'autoanimations', active: false });

// 3k. Melee Shocking Grasp (msak, dnd5e v6 activity damage) plays lightning swoosh + lightning impact (no regression)
const shockingActivity = {
  type: 'attack',
  attack: { type: { value: 'melee', classification: 'spell' } },
  damage: { includeBase: false, parts: [{ types: new Set(['lightning']) }] }
};
const shockingSpell = {
  id: 'spell-shocking',
  name: 'Shocking Grasp',
  type: 'spell',
  system: { activities: new Map([['a1', shockingActivity]]) }
};
playedSounds.length = 0;
await attackMod.playAttackAnimation({
  attacker: shooter,
  target: target2,
  attackState: 'hit',
  item: shockingSpell,
  delivery: 'msak',
  activity: shockingActivity
});
assert.ok(playedSounds.includes('psfx.impacts.magicaleffects.lightning'),
  `Shocking Grasp msak must play lightning impact, got: ${JSON.stringify(playedSounds)}`);

// 3l. Metric grid (1.5 m per cell = ~5 ft) maps 6 cells to 30ft bucket, not 05ft
canvas.scene.grid = { distance: 1.5, units: 'м' };
playedSounds.length = 0;
await attackMod.playAttackAnimation({
  attacker: shooter,
  target: target1,
  attackState: 'hit',
  item: longbow,
  delivery: 'rwak'
});
assert.deepEqual(playedSounds, ['psfx.ranged-weapons.longbow.v1.30ft'],
  `Metric grid (1.5 м × 6 cells) must select 30ft longbow bucket, got: ${JSON.stringify(playedSounds)}`);
canvas.scene.grid = { distance: 5, units: 'ft' };

/* -------------------- 4. Audio-sync & PSFX profile regressions ------------- */

const psfxAudio = await import('../core/psfx-audio.mjs');

// 4a. Preroll trimming, tail caps, and gain normalization profiles (DSP-verified against real PSFX .ogg files)
assert.ok(
  psfxAudio.getPsfxAudioProfile('psfx.weapon-attacks.sword.v1').startTimeMs >= 750
  && psfxAudio.getPsfxAudioProfile('psfx.weapon-attacks.sword.v1').startTimeMs <= 780,
  'sword attack profile must trim ~770ms silence without cutting earliest variant (minP5=777ms)'
);
assert.ok(
  psfxAudio.getPsfxAudioProfile('psfx.weapon-attacks.spear.v1').startTimeMs >= 760
  && psfxAudio.getPsfxAudioProfile('psfx.weapon-attacks.spear.v1').startTimeMs <= 790,
  'spear attack profile must trim ~780ms silence without cutting earliest variant (minP5=787ms)'
);
assert.ok(psfxAudio.getPsfxAudioProfile('psfx.weapon-swooshes.light.v1.group06').startTimeMs >= 600,
  'light swoosh group06 must trim >=600ms so peak (722ms) precedes melee impact');
assert.ok(psfxAudio.getPsfxAudioProfile('psfx.weapon-swooshes.heavy.v1.group06').startTimeMs >= 600,
  'heavy swoosh group06 must trim >=600ms so peak (759ms) precedes melee impact');
assert.ok(psfxAudio.getPsfxAudioProfile('psfx.impacts.bludgeoning.v1').startTimeMs >= 200,
  'bludgeoning impact must trim ~225ms silence preroll');
assert.ok(psfxAudio.getPsfxAudioProfile('psfx.impacts.magicaleffects.fire').startTimeMs >= 200,
  'magical fire impact must trim preroll');
assert.ok(
  psfxAudio.getPsfxAudioProfile('psfx.impacts.magicaleffects.generic').startTimeMs >= 100
  && psfxAudio.getPsfxAudioProfile('psfx.impacts.magicaleffects.generic').startTimeMs <= 140,
  'magical generic impact must trim silence without cutting past its 186ms peak'
);
assert.equal(psfxAudio.getPsfxAudioProfile('psfx.impacts.magicaleffects.necrotic').startTimeMs, 0,
  'magical necrotic impact has 0ms onset and must not be trimmed');
assert.equal(psfxAudio.getPsfxAudioProfile('psfx.impacts.slashing.v1').startTimeMs, 0,
  'slashing impact has 0ms onset and must not trim initial attack transient');
assert.ok(
  psfxAudio.getPsfxAudioProfile('psfx.cantrips.acid-splash.v1.05ft').startTimeMs >= 200
  && psfxAudio.getPsfxAudioProfile('psfx.cantrips.acid-splash.v1.05ft').gainMult < 0.85,
  'acid-splash.v1.05ft must trim 226ms preroll and attenuate +1.8 dBFS peak'
);
assert.equal(psfxAudio.getPsfxAudioProfile('psfx.ranged-weapons.guns.prepare.revolver').maxDurationMs, 0,
  'guns.prepare (500ms) must keep maxDurationMs=0 so Sequencer fallback does not loop');
assert.equal(psfxAudio.getPsfxAudioProfile('psfx.ranged-weapons.guns.prepare.shotgun').maxDurationMs, 0,
  'guns.prepare.shotgun (500ms) must keep maxDurationMs=0 so Sequencer fallback does not loop');
assert.ok(psfxAudio.getPsfxAudioProfile('psfx.1st-level-spells.bless.v1').startTimeMs >= 700
  && psfxAudio.getPsfxAudioProfile('psfx.1st-level-spells.bless.v1').maxDurationMs <= 2500,
  'bless must trim preroll and cap 8s tail');
assert.ok(psfxAudio.getPsfxAudioProfile('psfx.cantrips.gust.v1').maxDurationMs <= 1500,
  'gust must cap 6.4s tail');
assert.ok(psfxAudio.getPsfxAudioProfile('psfx.magic-signs.circle.v1').maxDurationMs <= 2200,
  'magic circle must cap 5-14s tail');
// Clipping attenuation
for (const clipKey of [
  'psfx.cantrips.thunderclap.v1',
  'psfx.impacts.bludgeoning.v1',
  'psfx.weapon-swooshes.fire.v1',
  'psfx.weapon-swooshes.cold.v1',
  'psfx.impacts.magicaleffects.fire',
  'psfx.impacts.magicaleffects.lightning',
  'psfx.5th-level-spells.cone-of-cold.v1',
  'psfx.3rd-level-spells.call-lightning.v1.secondary'
]) {
  assert.ok(psfxAudio.getPsfxAudioProfile(clipKey).gainMult < 0.8,
    `${clipKey} must attenuate clipping peak (gainMult < 0.8)`);
}
// Quiet sample boost
for (const quietKey of [
  'psfx.impacts.magicaleffects.necrotic',
  'psfx.cantrips.toll-the-dead.rasping-whispers',
  'psfx.weapon-swooshes.lightning.v1',
  'psfx.weapon-swooshes.necrotic.v1'
]) {
  assert.ok(psfxAudio.getPsfxAudioProfile(quietKey).gainMult >= 1.5,
    `${quietKey} must boost ultra-quiet sample (gainMult >= 1.5)`);
}
// Prefix lookup
assert.equal(
  psfxAudio.getPsfxAudioProfile('psfx.ranged-weapons.guns.single-fire.rifle').maxDurationMs,
  psfxAudio.getPsfxAudioProfile('psfx.ranged-weapons.guns.single-fire').maxDurationMs,
  'dot-prefix profile lookup must resolve gun single-fire variants'
);

// 4b. Physical BLOCK_SHIELD must NOT use 4.5s magical shield-spell hum
assert.ok(
  !attackMod.SOUND_PATHS.BLOCK_SHIELD.includes('psfx.1st-level-spells.shield-spell.intro.v1'),
  'physical BLOCK_SHIELD must not play shield-spell.intro.v1'
);
assert.equal(attackMod.SOUND_PATHS.BLOCK_SHIELD[0], 'psfx.impacts.bludgeoning.v1',
  'physical BLOCK_SHIELD must use trimmed physical bludgeoning impact');

// 4c. Narrowed .group06 swooshes selected when present, and Sequencer fallback carries startTime/duration
psfxEntries.add('psfx.weapon-swooshes.light.v1.group06');
psfxEntries.add('psfx.weapon-swooshes.heavy.v1.group06');
playedSounds.length = 0;
playedSoundRecords.length = 0;
attackMod.playAttackPsfx(attackMod.SOUND_PATHS.SWOOSH_LIGHT, 0.5, null);
assert.equal(playedSounds[0], 'psfx.weapon-swooshes.light.v1.group06',
  'SWOOSH_LIGHT must select narrowed .group06 branch when present');
assert.ok(playedSoundRecords[0].startTimeMs >= 400 && playedSoundRecords[0].durationMs > 0,
  `Sequencer fallback must pass startTime and duration without fadeInAudio/fadeOutAudio, got: ${JSON.stringify(playedSoundRecords[0])}`);

// 4d. volume === 0 stays muted (fixes Number(volume) || 0.5 bug)
playedSounds.length = 0;
const mutedRes = attackMod.playAttackPsfx(attackMod.SOUND_PATHS.SWOOSH_LIGHT, 0, null);
assert.equal(mutedRes, false, 'playAttackPsfx with volume=0 must return false');
assert.deepEqual(playedSounds, [], 'playAttackPsfx with volume=0 must remain silent');

// 4e. AA sound guards on playGunRicochetSound, playMeleeFumbleSound, playSiphonSound, and playPropBreakSound
playedSounds.length = 0;
attackMod.playGunRicochetSound({ delivery: 'rwak', aaHasPrimarySound: true, aaHasSecondarySound: false });
attackMod.playGunRicochetSound({ delivery: 'rwak', aaHasPrimarySound: false, aaHasSecondarySound: true });
attackMod.playMeleeFumbleSound({ delivery: 'mwak', aaHasSecondarySound: true });
attackMod.playSiphonSound({ delivery: 'mwak', aaHasSecondarySound: true });
attackMod.playPropBreakSound({ delivery: 'rwak', aaHasPrimarySound: true, aaHasSecondarySound: true }, 'piercing');
assert.deepEqual(playedSounds, [], 'AA sound guards must suppress ricochet/fumble/siphon/secondary-guarded prop sounds');

// Prop destruction on ranged miss MUST still sound when AA only provides primary launch audio
playedSounds.length = 0;
attackMod.playPropBreakSound({ delivery: 'rwak', aaHasPrimarySound: true, aaHasSecondarySound: false }, 'piercing');
assert.deepEqual(playedSounds, ['psfx.impacts.bludgeoning.v1'],
  'ranged miss prop break must still play smash audio when AA only has primary launch sound');

// 4f. Local WebAudio GainNode playback via Foundry v14 `game.audio.interface`, routePrefix `getRoute()`,
//     non-mutating Sequencer DB inspection, `globalInterfaceVolume === 0` mute, and SoundManager cancellation
{
  const startedArgs = [];
  const gainRamps = [];
  const fetchedUrls = [];
  const endedSoundFilters = [];
  let stopCalled = 0;
  let mutatedFileIndex = false;
  const fakeParam = () => ({
    value: 0.5,
    setValueAtTime(v, t) { gainRamps.push({ op: 'set', v, t }); },
    linearRampToValueAtTime(v, t) { gainRamps.push({ op: 'ramp', v, t }); },
    cancelScheduledValues() {}
  });
  const fakeWebAudioCtx = {
    state: 'running',
    currentTime: 10,
    destination: {},
    createBufferSource() {
      return {
        buffer: null,
        connect() {},
        disconnect() {},
        start(when, offset, dur) { startedArgs.push({ when, offset, dur }); },
        stop() { stopCalled++; }
      };
    },
    createGain() {
      return { gain: fakeParam(), connect() {}, disconnect() {} };
    },
    async decodeAudioData() {
      return { duration: 3.5 };
    }
  };
  const prevAudio = game.audio;
  const prevGetEntry = Sequencer.Database.getEntry;
  const prevGetAllFileEntries = Sequencer.Database.getAllFileEntries;
  const prevSoundManager = Sequencer.SoundManager;
  const prevFetch = globalThis.fetch;
  const prevUtils = foundry.utils;
  const prevIfaceVol = game.settings.get('core', 'globalInterfaceVolume');
  try {
    // Foundry v14 exposes `game.audio.interface` (NOT `game.audio.context`)
    game.audio = { interface: fakeWebAudioCtx };
    foundry.utils = { getRoute: (p) => `/vtt/${p}` };
    const sharedSeqFile = {
      file: ['modules/psfx/impacts/bludgeon-01.ogg', 'modules/psfx/impacts/bludgeon-02.ogg'],
      getAllFiles() { return [...this.file]; },
      getFile() { mutatedFileIndex = true; return this.file[0]; }
    };
    Sequencer.Database.getAllFileEntries = (key) => (key === 'psfx.impacts.bludgeoning.v1' ? [...sharedSeqFile.file] : false);
    Sequencer.Database.getEntry = (key) => (key === 'psfx.impacts.bludgeoning.v1' ? sharedSeqFile : null);
    Sequencer.SoundManager = {
      endSounds(filter, push) { endedSoundFilters.push({ filter, push }); }
    };
    globalThis.fetch = async (u) => {
      fetchedUrls.push(u);
      return { ok: true, arrayBuffer: async () => new ArrayBuffer(16) };
    };

    // 1) All variants extracted without mutating SequencerFile.getFile()
    const allUrls = psfxAudio.resolveAllPsfxFileUrls('psfx.impacts.bludgeoning.v1');
    assert.equal(allUrls.length, 2, 'resolveAllPsfxFileUrls must return all variant URLs');
    assert.equal(mutatedFileIndex, false, 'resolveAllPsfxFileUrls must NOT call mutating SequencerFile.getFile()');

    // 2) Playback uses game.audio.interface + foundry.utils.getRoute()
    const ok = psfxAudio.playLocalPsfx('psfx.impacts.bludgeoning.v1', 0.8, { tag: 'finisher' });
    assert.equal(ok, true, 'playLocalPsfx must accept WebAudio buffer playback via game.audio.interface');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(fetchedUrls.length, 1, 'fetch must be called once');
    assert.ok(fetchedUrls[0].startsWith('/vtt/modules/psfx/'), `fetch must honor foundry.utils.getRoute(), got ${fetchedUrls[0]}`);
    assert.equal(startedArgs.length, 1, 'WebAudio BufferSource must start once');
    assert.ok(startedArgs[0].offset >= 0.2, `bludgeoning offset must trim preroll (~0.225s), got ${startedArgs[0].offset}`);
    assert.ok(startedArgs[0].dur <= 1.0, `bludgeoning duration must be capped (<=1.0s), got ${startedArgs[0].dur}`);
    assert.ok(gainRamps.length >= 4, 'GainNode must schedule fade-in and fade-out ramps');
    assert.equal(psfxAudio.getActiveLocalPsfxCount('finisher'), 1, 'active finisher PSFX voice must be tracked');

    // 3) Cancellation stops both WebAudio voices and Sequencer.SoundManager fallback sounds (push=false)
    const stoppedCount = psfxAudio.stopLocalPsfxByTag('finisher');
    assert.equal(stoppedCount, 1, 'stopLocalPsfxByTag must stop active voice');
    assert.equal(psfxAudio.getActiveLocalPsfxCount('finisher'), 0, 'active finisher PSFX count must drop to 0');
    assert.ok(stopCalled >= 1, 'BufferSource.stop() must be invoked on cancellation');
    assert.ok(
      endedSoundFilters.some((e) => e.filter?.name === 'showstopper-psfx-finisher' && e.push === false),
      'stopLocalPsfxByTag must also cancel local Sequencer fallback sounds via SoundManager.endSounds(..., false)'
    );

    // 4) core.globalInterfaceVolume === 0 must remain completely silent (no voice started, no Sequencer fallback)
    game.settings.set('core', 'globalInterfaceVolume', 0);
    playedSounds.length = 0;
    const prevStarted = startedArgs.length;
    const mutedIface = psfxAudio.playLocalPsfx('psfx.impacts.bludgeoning.v1', 0.8, { tag: 'finisher' });
    assert.equal(mutedIface, false, 'playLocalPsfx must return false when globalInterfaceVolume === 0');
    assert.equal(startedArgs.length, prevStarted, 'globalInterfaceVolume === 0 must not start WebAudio voice');
    assert.deepEqual(playedSounds, [], 'globalInterfaceVolume === 0 must not fall back to Sequencer');
  } finally {
    game.settings.set('core', 'globalInterfaceVolume', prevIfaceVol ?? 0.5);
    game.audio = prevAudio;
    Sequencer.Database.getEntry = prevGetEntry;
    Sequencer.Database.getAllFileEntries = prevGetAllFileEntries;
    Sequencer.SoundManager = prevSoundManager;
    globalThis.fetch = prevFetch;
    foundry.utils = prevUtils;
  }
}

/* --------------- 12. Close-dodge (missed by 1-2, no shield) ---------------- */
{
  const { timeController } = await import('../core/time-dilation.mjs');
  const sword = { type: 'weapon', name: 'Longsword', system: { equipped: true, type: { value: 'martialM' } } };
  const plate = { type: 'equipment', name: 'Plate', system: { equipped: true, type: { value: 'heavy' } } };
  const shield = { type: 'equipment', name: 'Shield', system: { equipped: true, type: { value: 'shield' } } };

  const mkTarget = (id, { ac = 16, items = [], effects = [], statuses = new Set() } = {}) => {
    const t = makeToken(id, 300, 100);
    t.actor = {
      system: { attributes: { ac: { value: ac } } },
      items,
      statuses,
      effects
    };
    return t;
  };

  const unshieldedWarrior = mkTarget('cd_t1', { ac: 16, items: [sword, plate] });
  const shieldedWarrior = mkTarget('cd_t2', { ac: 16, items: [sword, shield] });
  const shieldSpellCaster = mkTarget('cd_t3', {
    ac: 16,
    items: [],
    effects: [{ name: 'Shield', disabled: false, statuses: new Set() }]
  });
  const shieldSpellRu = mkTarget('cd_t4', {
    ac: 16,
    items: [],
    effects: [{ name: 'Щит (+5)', disabled: false, statuses: new Set() }]
  });
  const paralyzedTarget = mkTarget('cd_t5', { ac: 16, statuses: new Set(['paralyzed']) });
  const invisibleTarget = mkTarget('cd_t6', { ac: 16, statuses: new Set(['invisible']) });

  // Missed by 1 or 2 without shield -> closeDodge across melee, ranged, spell
  assert.equal(attackMod.determineMissState(15, 16, unshieldedWarrior, 'mwak'), 'closeDodge', 'margin 1 melee no shield -> closeDodge');
  assert.equal(attackMod.determineMissState(14, 16, unshieldedWarrior, 'mwak'), 'closeDodge', 'margin 2 melee no shield -> closeDodge');
  assert.equal(attackMod.determineMissState(15, 16, unshieldedWarrior, 'rwak'), 'closeDodge', 'margin 1 ranged no shield -> closeDodge');
  assert.equal(attackMod.determineMissState(14, 16, unshieldedWarrior, 'rsak'), 'closeDodge', 'margin 2 spell no shield -> closeDodge');

  // Physical shield or Shield spell -> blocked, never closeDodge
  assert.equal(attackMod.determineMissState(15, 16, shieldedWarrior, 'mwak'), 'blocked', 'margin 1 with shield -> blocked');
  assert.equal(attackMod.determineMissState(14, 16, shieldedWarrior, 'rwak'), 'blocked', 'margin 2 with shield -> blocked');
  assert.equal(attackMod.determineMissState(15, 16, shieldSpellCaster, 'mwak'), 'blocked', 'margin 1 with Shield spell -> blocked');
  assert.equal(attackMod.determineMissState(14, 16, shieldSpellRu, 'rwak'), 'blocked', 'margin 2 with RU Shield spell -> blocked');

  // Margin >= 3 -> falls through to parried / armorGlance / miss
  assert.equal(attackMod.determineMissState(13, 16, unshieldedWarrior, 'mwak'), 'parried', 'margin 3 melee with sword -> parried');
  assert.equal(attackMod.determineMissState(13, 16, unshieldedWarrior, 'rwak'), 'armorGlance', 'margin 3 ranged with plate -> armorGlance');
  assert.equal(attackMod.determineMissState(11, 16, unshieldedWarrior, 'mwak'), 'miss', 'margin 5 -> miss');
  assert.equal(attackMod.determineMissState(16, 16, unshieldedWarrior, 'mwak'), 'parried', 'margin 0 midi miss -> not closeDodge');

  // Fumble (natural 1) never triggers closeDodge even if total is within 1-2 of AC
  assert.equal(attackMod.determineAttackState(15, 16, false, false, unshieldedWarrior, true, 'mwak'), 'fumble', 'melee nat 1 -> fumble');
  assert.equal(attackMod.determineAttackState(15, 16, false, true, unshieldedWarrior, true, 'rwak'), 'miss', 'ranged nat 1 -> miss');
  assert.equal(attackMod.determineAttackState(15, 16, false, false, unshieldedWarrior, true, 'msak'), 'miss', 'msak nat 1 -> miss');

  // Paralyzed or invisible targets cannot perform closeDodge
  assert.notEqual(attackMod.determineMissState(15, 16, paralyzedTarget, 'mwak'), 'closeDodge', 'paralyzed target must not closeDodge');
  assert.notEqual(attackMod.determineMissState(15, 16, invisibleTarget, 'mwak'), 'closeDodge', 'invisible target must not closeDodge');

  // Respects enableCloseDodge setting toggle
  const prevSettings = game.settings.get('showstopper', 'sAnimSettings');
  game.settings.set('showstopper', 'sAnimSettings', { ...prevSettings, enableCloseDodge: false });
  assert.equal(attackMod.determineMissState(15, 16, unshieldedWarrior, 'mwak'), 'parried', 'disabled enableCloseDodge falls back to parried');
  game.settings.set('showstopper', 'sAnimSettings', { ...prevSettings, enableCloseDodge: true });

  // Full choreography execution for melee, ranged bow, spell bolt, and firearm cleans up slow-mo cleanly
  const atkTok = makeToken('cd_atk', 100, 100);
  const bowItem = { id: 'cd_bow', type: 'weapon', name: 'Longbow', system: { actionType: 'rwak', type: { value: 'martialR' }, properties: new Set() } };
  const gunItem = { id: 'cd_gun', type: 'weapon', name: 'Pistol', system: { actionType: 'rwak', type: { value: 'firearm' }, properties: new Set(['fir']) } };
  const spellItem = { id: 'cd_spell', type: 'spell', name: 'Fire Bolt', system: { actionType: 'rsak' } };

  let sawSlowMoDuringMelee = false;
  const unsub = timeController.onChange((scale) => {
    if (scale < 0.5) sawSlowMoDuringMelee = true;
  });
  await attackMod.playAttackAnimation({ attacker: atkTok, target: unshieldedWarrior, attackState: 'closeDodge', item: sword, delivery: 'mwak' });
  unsub();
  assert.equal(sawSlowMoDuringMelee, true, 'melee closeDodge must engage time-dilation slow-mo');
  assert.equal(timeController.isActive, false, 'melee closeDodge must release slow-mo layer on finish');
  assert.equal(timeController.scale, 1, 'timeController scale must return to 1.0 after melee closeDodge');

  await attackMod.playAttackAnimation({ attacker: atkTok, target: unshieldedWarrior, attackState: 'closeDodge', item: bowItem, delivery: 'rwak' });
  assert.equal(timeController.isActive, false, 'ranged closeDodge must release slow-mo layer on finish');

  await attackMod.playAttackAnimation({ attacker: atkTok, target: unshieldedWarrior, attackState: 'closeDodge', item: spellItem, delivery: 'rsak' });
  assert.equal(timeController.isActive, false, 'spell closeDodge must release slow-mo layer on finish');

  await attackMod.playAttackAnimation({ attacker: atkTok, target: unshieldedWarrior, attackState: 'closeDodge', item: gunItem, delivery: 'rwak' });
  assert.equal(timeController.isActive, false, 'firearm closeDodge must release slow-mo layer on finish');

  // Existing GM manual slow-mo layer must be preserved when closeDodge finishes
  await timeController.set(0.35, { id: 'gm-toggle', duration: 0, local: true, broadcast: false });
  await attackMod.playAttackAnimation({ attacker: atkTok, target: unshieldedWarrior, attackState: 'closeDodge', item: sword, delivery: 'mwak' });
  assert.equal(timeController.isActive, true, 'existing GM slow-mo layer must remain active after closeDodge');
  assert.ok(Math.abs(timeController.scale - 0.35) < 0.01, `existing GM slow-mo scale (0.35) must be restored, got ${timeController.scale}`);
  await timeController.clear({ duration: 0, local: true, broadcast: false });
}

console.log('ALL ATTACK AUDIO SMOKE TESTS PASSED');
process.exit(0);
