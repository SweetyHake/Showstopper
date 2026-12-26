/**
 * Centralized PSFX audio profile table, local WebAudio trimmed player,
 * active-voice registry, and non-blocking preloader shared by both
 * `showstopper` (attacks / aa-ranged-sync / finisher engine) and
 * `showstopper-plus` (via `showstopper.sdk`).
 *
 * Why local WebAudio `GainNode` instead of `SequencerGlobalSound`:
 * `SequencerGlobalSound.fadeInAudio()` / `.fadeOutAudio()` animate volume
 * from/to `1.0` (`absolute: true`), ignoring `.volume(v)` and causing up to
 * +9 dB volume jumps. Playing the resolved PSFX file URL through a local
 * `AudioBufferSourceNode` + `GainNode` gives:
 *  - Accurate preroll trimming (`startTimeMs`) with clickless 10-15ms fade-in
 *  - Deterministic tail capping (`maxDurationMs`) with smooth fade-out
 *  - True gain normalization (including gentle boosts for -30..-44 dBFS samples)
 *  - Instant cancellation on finisher skip / `_halt()` / `canvasTearDown`
 *
 * When a raw URL or WebAudio buffer is unavailable (e.g. headless smoke tests
 * or custom Sequencer entries), playback cleanly falls back to
 * `new Sequence().sound().file(...).volume(...).startTime(...).duration(...)`
 * WITHOUT `.fadeInAudio()` or `.fadeOutAudio()`.
 */
const DEFAULT_PROFILE = Object.freeze({
    startTimeMs: 0,
    maxDurationMs: 0,
    gainMult: 1.0,
    fadeInMs: 6,
    fadeOutMs: 160
});
/**
 * Verified DSP-measured PSFX profiles (covering both `psfx` Free and `psfx-patreon`).
 * Exact key match wins first; otherwise longest dot-segment prefix match applies.
 */
export const PSFX_AUDIO_PROFILES = Object.freeze({
    // Weapon attacks (777-1190ms leading silence; peak +0.7..+1.1 dBFS)
    'psfx.weapon-attacks.sword.v1': {
        startTimeMs: 770, maxDurationMs: 1100, gainMult: 0.86, fadeInMs: 12, fadeOutMs: 180
    },
    'psfx.weapon-attacks.spear.v1': {
        startTimeMs: 780, maxDurationMs: 1050, gainMult: 0.88, fadeInMs: 12, fadeOutMs: 180
    },
    // Weapon swooshes: group06 has minP5=706ms / peak=722ms (light) and peak=759ms (heavy).
    // Trimming to 635/620ms places peak at ~87/139ms so swoosh precedes melee impact cleanly.
    'psfx.weapon-swooshes.light.v1.group06': {
        startTimeMs: 635, maxDurationMs: 650, gainMult: 0.8, fadeInMs: 12, fadeOutMs: 160
    },
    'psfx.weapon-swooshes.light.v1': {
        startTimeMs: 420, maxDurationMs: 650, gainMult: 0.85, fadeInMs: 12, fadeOutMs: 160
    },
    'psfx.weapon-swooshes.heavy.v1.group06': {
        startTimeMs: 620, maxDurationMs: 780, gainMult: 1.0, fadeInMs: 12, fadeOutMs: 180
    },
    'psfx.weapon-swooshes.heavy.v1': {
        startTimeMs: 320, maxDurationMs: 820, gainMult: 1.0, fadeInMs: 12, fadeOutMs: 180
    },
    // Elemental swooshes (fire/cold clip at +2.9 dBFS; lightning/necrotic are ultra-quiet -14..-18 dBFS peak)
    'psfx.weapon-swooshes.fire.v1': {
        startTimeMs: 110, maxDurationMs: 1100, gainMult: 0.7, fadeInMs: 12, fadeOutMs: 180
    },
    'psfx.weapon-swooshes.cold.v1': {
        startTimeMs: 280, maxDurationMs: 1200, gainMult: 0.7, fadeInMs: 12, fadeOutMs: 180
    },
    'psfx.weapon-swooshes.lightning.v1': {
        startTimeMs: 140, maxDurationMs: 1100, gainMult: 1.65, fadeInMs: 12, fadeOutMs: 180
    },
    'psfx.weapon-swooshes.necrotic.v1': {
        startTimeMs: 60, maxDurationMs: 1200, gainMult: 1.55, fadeInMs: 12, fadeOutMs: 180
    },
    'psfx.weapon-swooshes.psychic.v1': {
        startTimeMs: 280, maxDurationMs: 1200, gainMult: 1.0, fadeInMs: 12, fadeOutMs: 180
    },
    // Physical impacts (slashing has immediate 0ms onset & +1.5 dBFS peak; bludgeoning has 243ms preroll & +2.8 dBFS)
    'psfx.impacts.slashing.v1': {
        startTimeMs: 0, maxDurationMs: 950, gainMult: 0.82, fadeInMs: 6, fadeOutMs: 160
    },
    'psfx.impacts.bludgeoning.v1': {
        startTimeMs: 225, maxDurationMs: 950, gainMult: 0.72, fadeInMs: 10, fadeOutMs: 160
    },
    // Magical impacts (verified per-sample minP5 & peak dBFS; generic peaks at 186ms, necrotic starts at 0ms)
    'psfx.impacts.magicaleffects.fire': {
        startTimeMs: 220, maxDurationMs: 1400, gainMult: 0.74, fadeInMs: 12, fadeOutMs: 200
    },
    'psfx.impacts.magicaleffects.cold': {
        startTimeMs: 200, maxDurationMs: 1500, gainMult: 0.82, fadeInMs: 12, fadeOutMs: 200
    },
    'psfx.impacts.magicaleffects.lightning': {
        startTimeMs: 240, maxDurationMs: 1500, gainMult: 0.74, fadeInMs: 12, fadeOutMs: 200
    },
    'psfx.impacts.magicaleffects.generic': {
        startTimeMs: 130, maxDurationMs: 1400, gainMult: 0.92, fadeInMs: 12, fadeOutMs: 200
    },
    'psfx.impacts.magicaleffects.necrotic': {
        startTimeMs: 0, maxDurationMs: 1500, gainMult: 1.6, fadeInMs: 8, fadeOutMs: 200
    },
    'psfx.impacts.magicaleffects.psychic': {
        startTimeMs: 50, maxDurationMs: 1500, gainMult: 0.95, fadeInMs: 10, fadeOutMs: 200
    },
    // Spells & cantrips with clipping, quietness, long prerolls, or 5-14s tails
    'psfx.cantrips.thunderclap.v1': {
        startTimeMs: 0, maxDurationMs: 1800, gainMult: 0.66, fadeInMs: 6, fadeOutMs: 200
    },
    'psfx.5th-level-spells.cone-of-cold.v1': {
        startTimeMs: 200, maxDurationMs: 1700, gainMult: 0.74, fadeInMs: 12, fadeOutMs: 220
    },
    'psfx.cantrips.sacred-flame.v1.001.target': {
        startTimeMs: 580, maxDurationMs: 2100, gainMult: 0.88, fadeInMs: 15, fadeOutMs: 240
    },
    'psfx.cantrips.sacred-flame.v1': {
        startTimeMs: 580, maxDurationMs: 2100, gainMult: 0.88, fadeInMs: 15, fadeOutMs: 240
    },
    'psfx.1st-level-spells.bless.v1': {
        startTimeMs: 740, maxDurationMs: 2200, gainMult: 0.82, fadeInMs: 15, fadeOutMs: 280
    },
    'psfx.cantrips.gust.v1': {
        startTimeMs: 130, maxDurationMs: 1300, gainMult: 0.88, fadeInMs: 15, fadeOutMs: 240
    },
    'psfx.magic-signs.circle.v1': {
        startTimeMs: 160, maxDurationMs: 2000, gainMult: 0.82, fadeInMs: 15, fadeOutMs: 280
    },
    'psfx.3rd-level-spells.fireball.v1.001.explosion': {
        startTimeMs: 0, maxDurationMs: 1800, gainMult: 0.86, fadeInMs: 6, fadeOutMs: 220
    },
    'psfx.3rd-level-spells.fireball.v1': {
        startTimeMs: 140, maxDurationMs: 1800, gainMult: 0.84, fadeInMs: 12, fadeOutMs: 220
    },
    'psfx.3rd-level-spells.call-lightning.v1.secondary': {
        startTimeMs: 0, maxDurationMs: 1800, gainMult: 0.68, fadeInMs: 8, fadeOutMs: 220
    },
    'psfx.3rd-level-spells.call-lightning.v1': {
        startTimeMs: 120, maxDurationMs: 2000, gainMult: 0.68, fadeInMs: 12, fadeOutMs: 240
    },
    'psfx.class-features.divine-smite.v1.001.target': {
        startTimeMs: 235, maxDurationMs: 1900, gainMult: 0.86, fadeInMs: 12, fadeOutMs: 220
    },
    'psfx.class-features.divine-smite.v1': {
        startTimeMs: 235, maxDurationMs: 1900, gainMult: 0.86, fadeInMs: 12, fadeOutMs: 220
    },
    'psfx.2nd-level-spells.misty-step.v1.intro.generic': {
        startTimeMs: 240, maxDurationMs: 1350, gainMult: 0.82, fadeInMs: 12, fadeOutMs: 200
    },
    'psfx.2nd-level-spells.misty-step.v1': {
        startTimeMs: 180, maxDurationMs: 1400, gainMult: 0.82, fadeInMs: 12, fadeOutMs: 200
    },
    'psfx.cantrips.toll-the-dead.rasping-whispers': {
        startTimeMs: 35, maxDurationMs: 1900, gainMult: 1.75, fadeInMs: 12, fadeOutMs: 240
    },
    'psfx.cantrips.toll-the-dead.v1': {
        startTimeMs: 0, maxDurationMs: 1800, gainMult: 0.88, fadeInMs: 8, fadeOutMs: 220
    },
    'psfx.cantrips.acid-splash.v1.05ft': {
        startTimeMs: 220, maxDurationMs: 1600, gainMult: 0.78, fadeInMs: 10, fadeOutMs: 200
    },
    'psfx.cantrips.acid-splash.v1': {
        startTimeMs: 220, maxDurationMs: 1600, gainMult: 0.78, fadeInMs: 10, fadeOutMs: 200
    },
    'psfx.cantrips.poison-spray.v1': {
        startTimeMs: 140, maxDurationMs: 1700, gainMult: 0.92, fadeInMs: 10, fadeOutMs: 200
    },
    'psfx.cantrips.shocking-grasp.v1': {
        startTimeMs: 0, maxDurationMs: 1400, gainMult: 0.9, fadeInMs: 8, fadeOutMs: 180
    },
    'psfx.cantrips.mind-sliver.v1': {
        startTimeMs: 0, maxDurationMs: 1400, gainMult: 0.92, fadeInMs: 8, fadeOutMs: 180
    },
    'psfx.cantrips.eldritch-blast.v1': {
        startTimeMs: 0, maxDurationMs: 1500, gainMult: 0.9, fadeInMs: 8, fadeOutMs: 180
    },
    'psfx.1st-level-spells.arms-of-hadar.v1': {
        startTimeMs: 0, maxDurationMs: 2400, gainMult: 0.88, fadeInMs: 12, fadeOutMs: 240
    },
    'psfx.1st-level-spells.cure-wounds.v1.001': {
        startTimeMs: 215, maxDurationMs: 2200, gainMult: 0.88, fadeInMs: 12, fadeOutMs: 240
    },
    'psfx.1st-level-spells.shield-spell.intro.v1': {
        startTimeMs: 20, maxDurationMs: 1400, gainMult: 0.85, fadeInMs: 10, fadeOutMs: 200
    },
    // Ranged weapons & firearms (guns.prepare.* are 500ms files; maxDurationMs=0 avoids Sequencer loop bug)
    'psfx.ranged-weapons.longbow.v1.05ft': {
        startTimeMs: 40, maxDurationMs: 900, gainMult: 0.94, fadeInMs: 8, fadeOutMs: 150
    },
    'psfx.ranged-weapons.longbow.v1': {
        startTimeMs: 40, maxDurationMs: 1000, gainMult: 0.94, fadeInMs: 8, fadeOutMs: 160
    },
    'psfx.ranged-weapons.guns.prepare.shotgun': {
        startTimeMs: 0, maxDurationMs: 0, gainMult: 0.92, fadeInMs: 6, fadeOutMs: 90
    },
    'psfx.ranged-weapons.guns.prepare.revolver': {
        startTimeMs: 0, maxDurationMs: 0, gainMult: 0.92, fadeInMs: 6, fadeOutMs: 90
    },
    'psfx.ranged-weapons.guns.prepare': {
        startTimeMs: 0, maxDurationMs: 0, gainMult: 0.92, fadeInMs: 6, fadeOutMs: 90
    },
    'psfx.ranged-weapons.guns.single-fire': {
        startTimeMs: 0, maxDurationMs: 1400, gainMult: 0.9, fadeInMs: 4, fadeOutMs: 180
    }
});
/** Look up DSP trim/gain profile for a PSFX database key (exact match -> longest dot-prefix). */
export function getPsfxAudioProfile(dbPath) {
    if (!dbPath || typeof dbPath !== 'string')
        return DEFAULT_PROFILE;
    const exact = PSFX_AUDIO_PROFILES[dbPath];
    if (exact)
        return exact;
    let cur = dbPath;
    while (true) {
        const dot = cur.lastIndexOf('.');
        if (dot <= 0)
            break;
        cur = cur.slice(0, dot);
        const hit = PSFX_AUDIO_PROFILES[cur];
        if (hit)
            return hit;
    }
    return DEFAULT_PROFILE;
}
/** Resolve the first existing Sequencer Database key from a string or fallback chain. */
export function resolvePsfxKey(dbPath) {
    if (typeof Sequencer === 'undefined')
        return null;
    const db = Sequencer?.Database;
    if (typeof db?.entryExists !== 'function')
        return null;
    const candidates = Array.isArray(dbPath) ? dbPath : [dbPath];
    for (const p of candidates) {
        if (typeof p !== 'string' || !p)
            continue;
        try {
            if (db.entryExists(p))
                return p;
        }
        catch { /* ignore */ }
    }
    return null;
}
const AUDIO_FILE_RE = /\.(ogg|wav|mp3|webm|flac|m4a)(\?.*)?$/i;
function collectFileStrings(val, out, seen, depth = 0) {
    if (!val || depth > 6)
        return;
    if (typeof val === 'string') {
        const s = val.trim();
        if (AUDIO_FILE_RE.test(s) && !seen.has(s)) {
            seen.add(s);
            out.push(s);
        }
        return;
    }
    if (Array.isArray(val)) {
        for (const item of val)
            collectFileStrings(item, out, seen, depth + 1);
        return;
    }
    if (typeof val === 'object') {
        // Prefer non-mutating inspection (`getAllFiles`, `.file`, range-find `'05ft'`) BEFORE
        // calling `getFile()`: Sequencer's `SequencerFile.getFile()` permanently mutates
        // `this.fileIndex` on the shared DB singleton unless `.clone()` is called first!
        if (typeof val.getAllFiles === 'function') {
            try {
                const all = val.getAllFiles();
                collectFileStrings(all, out, seen, depth + 1);
                if (out.length)
                    return;
            }
            catch { /* ignore */ }
        }
        if (val.file !== undefined) {
            collectFileStrings(val.file, out, seen, depth + 1);
            if (out.length)
                return;
        }
        if (val['05ft'] !== undefined) {
            collectFileStrings(val['05ft'], out, seen, depth + 1);
            if (out.length)
                return;
        }
        if (typeof val.getFile === 'function') {
            try {
                const target = typeof val.clone === 'function' ? val.clone() : val;
                collectFileStrings(target.getFile(), out, seen, depth + 1);
                if (out.length)
                    return;
            }
            catch { /* ignore */ }
        }
        for (const v of Object.values(val)) {
            collectFileStrings(v, out, seen, depth + 1);
        }
    }
}
/** Extract ALL concrete audio file URLs under a PSFX key without mutating Sequencer DB state. */
export function resolveAllPsfxFileUrls(dbKey) {
    if (!dbKey || typeof dbKey !== 'string')
        return [];
    if (AUDIO_FILE_RE.test(dbKey))
        return [dbKey];
    const out = [];
    const seen = new Set();
    try {
        const db = globalThis.Sequencer?.Database;
        if (!db)
            return [];
        // Prefer Sequencer.Database.getAllFileEntries() (pure read, never mutates SequencerFile.fileIndex)
        if (typeof db.getAllFileEntries === 'function' && (typeof db.entryExists !== 'function' || db.entryExists(dbKey))) {
            try {
                const entries = db.getAllFileEntries(dbKey);
                if (Array.isArray(entries) && entries.length) {
                    collectFileStrings(entries, out, seen);
                    if (out.length)
                        return out;
                }
            }
            catch { /* fall through to getEntry */ }
        }
        if (typeof db.getEntry === 'function') {
            const entry = db.getEntry(dbKey, { softFail: true });
            if (entry)
                collectFileStrings(entry, out, seen);
        }
    }
    catch { /* ignore */ }
    return out;
}
/** Extract a single (randomized) concrete audio file URL from Sequencer's database for a PSFX key. */
export function resolvePsfxFileUrl(dbKey) {
    const urls = resolveAllPsfxFileUrls(dbKey);
    if (!urls.length)
        return null;
    if (urls.length === 1)
        return urls[0];
    return urls[Math.floor(Math.random() * urls.length)];
}
function resolveFetchUrl(url) {
    if (!url || /^(https?:|\/|blob:|data:)/i.test(url))
        return url;
    try {
        const getRoute = globalThis.foundry?.utils?.getRoute;
        if (typeof getRoute === 'function') {
            const routed = getRoute(url);
            if (typeof routed === 'string' && routed)
                return routed;
        }
    }
    catch { /* ignore */ }
    return url;
}
/* --------------------- Local WebAudio GainNode Player --------------------- */
const MAX_BUFFER_CACHE = 160;
const _bufferCache = new Map();
const _inflightDecode = new Map();
const _failedUrls = new Set();
const _activeVoices = new Set();
const _tagGeneration = new Map();
let _ownAudioCtx = null;
function isUsableAudioContext(c) {
    return Boolean(c && c.state !== 'closed' && typeof c.createBufferSource === 'function' && typeof c.createGain === 'function');
}
function getWebAudioContext() {
    // Foundry VTT v14 exposes unlocked AudioContexts on `game.audio.interface` / `environment` / `music`
    // (legacy/mock environments may expose `game.audio.context`).
    try {
        const audio = globalThis.game?.audio;
        const foundryCtx = isUsableAudioContext(audio?.interface)
            ? audio.interface
            : isUsableAudioContext(audio?.context)
                ? audio.context
                : null;
        if (foundryCtx) {
            if (foundryCtx.state === 'suspended') {
                try {
                    foundryCtx.resume?.()?.catch?.(() => { });
                }
                catch { /* noop */ }
            }
            return foundryCtx;
        }
    }
    catch { /* ignore */ }
    const Ctor = globalThis.AudioContext
        || globalThis.window?.AudioContext
        || globalThis.window?.webkitAudioContext;
    if (typeof Ctor !== 'function')
        return null;
    if (!_ownAudioCtx || _ownAudioCtx.state === 'closed') {
        try {
            _ownAudioCtx = new Ctor();
        }
        catch {
            return null;
        }
    }
    if (_ownAudioCtx?.state === 'suspended') {
        try {
            _ownAudioCtx.resume?.()?.catch?.(() => { });
        }
        catch { /* noop */ }
    }
    return _ownAudioCtx;
}
function getInterfaceVolume() {
    try {
        const v = Number(globalThis.game?.settings?.get?.('core', 'globalInterfaceVolume'));
        return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0.5;
    }
    catch {
        return 0.5;
    }
}
function getTagGen(tag) {
    return _tagGeneration.get(tag) ?? 0;
}
function cacheSet(url, buf) {
    if (_bufferCache.has(url))
        _bufferCache.delete(url);
    _bufferCache.set(url, buf);
    if (_bufferCache.size > MAX_BUFFER_CACHE) {
        const oldest = _bufferCache.keys().next().value;
        if (oldest !== undefined)
            _bufferCache.delete(oldest);
    }
}
async function loadAudioBuffer(url, audioCtx) {
    const fetchUrl = resolveFetchUrl(url);
    const cached = _bufferCache.get(fetchUrl);
    if (cached)
        return cached;
    if (_failedUrls.has(fetchUrl))
        return null;
    const inflight = _inflightDecode.get(fetchUrl);
    if (inflight)
        return inflight;
    const fetchFn = globalThis.fetch;
    if (typeof fetchFn !== 'function' || typeof audioCtx?.decodeAudioData !== 'function') {
        return null;
    }
    const p = (async () => {
        try {
            const resp = await fetchFn(fetchUrl);
            if (!resp?.ok) {
                _failedUrls.add(fetchUrl);
                return null;
            }
            const arr = await resp.arrayBuffer();
            const buf = await audioCtx.decodeAudioData(arr);
            if (buf && Number(buf.duration) > 0) {
                cacheSet(fetchUrl, buf);
                return buf;
            }
            _failedUrls.add(fetchUrl);
            return null;
        }
        catch {
            _failedUrls.add(fetchUrl);
            return null;
        }
        finally {
            _inflightDecode.delete(fetchUrl);
        }
    })();
    _inflightDecode.set(fetchUrl, p);
    return p;
}
function startBufferVoice(audioCtx, buf, targetGain, profile, tag) {
    try {
        const ifaceVol = getInterfaceVolume();
        if (ifaceVol <= 0.001)
            return true; // Respect muted Foundry interface channel without fallback
        const bufDur = Number(buf.duration) || 0;
        if (bufDur <= 0.01)
            return false;
        const now = Number(audioCtx.currentTime) || 0;
        const rawOffsetSec = Math.max(0, profile.startTimeMs / 1000);
        // Guard: if a variant is shorter than the nominal preroll, fall back to 0 offset
        const offsetSec = rawOffsetSec < Math.max(0, bufDur - 0.08) ? rawOffsetSec : 0;
        const availSec = Math.max(0.04, bufDur - offsetSec);
        const capped = profile.maxDurationMs > 0 && (profile.maxDurationMs / 1000) < availSec;
        const playDurSec = capped ? Math.max(0.05, profile.maxDurationMs / 1000) : availSec;
        const fadeInSec = Math.min(playDurSec * 0.25, Math.max(0.004, (offsetSec > 0 ? Math.max(10, profile.fadeInMs) : profile.fadeInMs) / 1000));
        const fadeOutSec = capped
            ? Math.min(playDurSec * 0.45, Math.max(0.04, profile.fadeOutMs / 1000))
            : Math.min(playDurSec * 0.2, 0.05);
        const peakGain = Math.max(0.0001, Math.min(2.0, targetGain) * ifaceVol);
        const src = audioCtx.createBufferSource();
        src.buffer = buf;
        const gain = audioCtx.createGain();
        gain.gain.setValueAtTime(0.0001, now);
        gain.gain.linearRampToValueAtTime(peakGain, now + fadeInSec);
        const fadeOutStart = Math.max(now + fadeInSec, now + playDurSec - fadeOutSec);
        gain.gain.setValueAtTime(peakGain, fadeOutStart);
        gain.gain.linearRampToValueAtTime(0.0001, now + playDurSec);
        src.connect(gain);
        gain.connect(audioCtx.destination);
        src.start(now, offsetSec, playDurSec);
        const voice = { src, gain, ctx: audioCtx, tag, timer: null };
        const cleanup = () => {
            if (!_activeVoices.has(voice))
                return;
            _activeVoices.delete(voice);
            if (voice.timer)
                clearTimeout(voice.timer);
            try {
                src.disconnect?.();
            }
            catch { /* noop */ }
            try {
                gain.disconnect?.();
            }
            catch { /* noop */ }
        };
        voice.timer = setTimeout(cleanup, Math.ceil(playDurSec * 1000) + 180);
        try {
            src.onended = cleanup;
        }
        catch { /* noop */ }
        _activeVoices.add(voice);
        return true;
    }
    catch {
        return false;
    }
}
/**
 * Fallback Sequencer playback WITHOUT `.fadeInAudio()` / `.fadeOutAudio()`
 * (avoids the `SequencerGlobalSound` volume-jump-to-1.0 bug).
 */
function playSequencerFallback(resolvedKey, effectiveVol, profile, tag = 'attack') {
    try {
        if (getInterfaceVolume() <= 0.001)
            return true;
        const Seq = globalThis.Sequence;
        if (typeof Seq !== 'function')
            return false;
        const vol = Math.max(0, Math.min(1, effectiveVol));
        if (vol <= 0.001)
            return false;
        const seq = new Seq({ softFail: true });
        let snd = seq.sound().file(resolvedKey).volume(vol);
        if (typeof snd.name === 'function') {
            snd = snd.name(`showstopper-psfx-${tag}`);
        }
        if (profile.startTimeMs > 0 && typeof snd.startTime === 'function') {
            snd = snd.startTime(profile.startTimeMs);
        }
        if (profile.maxDurationMs > 0 && typeof snd.duration === 'function') {
            snd = snd.duration(profile.maxDurationMs);
        }
        if (typeof snd.locally === 'function') {
            snd = snd.locally();
        }
        if (typeof snd.play === 'function') {
            snd.play({ preload: false, local: true });
        }
        else {
            seq.play({ preload: false, local: true });
        }
        return true;
    }
    catch {
        return false;
    }
}
/**
 * Play a PSFX sound locally with preroll trimming, tail cap, gain normalization,
 * clickless fade-in/out, and voice-tag cancellation support.
 */
export function playLocalPsfx(dbPath, volume = 0.65, opts = {}) {
    const rawVol = Number(volume);
    if (!Number.isFinite(rawVol) || rawVol <= 0.001)
        return false;
    if (getInterfaceVolume() <= 0.001)
        return false;
    const baseVol = Math.max(0, Math.min(1, rawVol));
    const resolved = resolvePsfxKey(dbPath);
    if (!resolved)
        return false;
    const baseProf = getPsfxAudioProfile(resolved);
    const profile = {
        startTimeMs: Number.isFinite(opts.startTimeMs) ? Math.max(0, Number(opts.startTimeMs)) : baseProf.startTimeMs,
        maxDurationMs: Number.isFinite(opts.maxDurationMs) ? Math.max(0, Number(opts.maxDurationMs)) : baseProf.maxDurationMs,
        gainMult: Number.isFinite(opts.gainMult) ? Math.max(0, Number(opts.gainMult)) : baseProf.gainMult,
        fadeInMs: Number.isFinite(opts.fadeInMs) ? Math.max(0, Number(opts.fadeInMs)) : baseProf.fadeInMs,
        fadeOutMs: Number.isFinite(opts.fadeOutMs) ? Math.max(0, Number(opts.fadeOutMs)) : baseProf.fadeOutMs
    };
    const effectiveGain = baseVol * profile.gainMult;
    if (effectiveGain <= 0.001)
        return false;
    const tag = opts.tag ?? 'attack';
    const url = resolvePsfxFileUrl(resolved);
    const fetchUrl = url ? resolveFetchUrl(url) : null;
    const audioCtx = fetchUrl ? getWebAudioContext() : null;
    if (fetchUrl && audioCtx && typeof globalThis.fetch === 'function' && typeof audioCtx.decodeAudioData === 'function') {
        const cached = _bufferCache.get(fetchUrl);
        if (cached) {
            if (startBufferVoice(audioCtx, cached, effectiveGain, profile, tag)) {
                return true;
            }
        }
        else if (!_failedUrls.has(fetchUrl)) {
            const gen = getTagGen(tag);
            void loadAudioBuffer(fetchUrl, audioCtx).then((buf) => {
                if (getTagGen(tag) !== gen)
                    return;
                if (buf && startBufferVoice(audioCtx, buf, effectiveGain, profile, tag))
                    return;
                playSequencerFallback(resolved, effectiveGain, profile, tag);
            });
            return true;
        }
    }
    return playSequencerFallback(resolved, effectiveGain, profile, tag);
}
/**
 * Smoothly stop all active local PSFX voices matching `tag` (or every tag when omitted).
 */
export function stopLocalPsfxByTag(tag) {
    let stopped = 0;
    if (tag) {
        _tagGeneration.set(tag, getTagGen(tag) + 1);
    }
    else {
        for (const k of _tagGeneration.keys()) {
            _tagGeneration.set(k, getTagGen(k) + 1);
        }
        _tagGeneration.set('finisher', getTagGen('finisher') + 1);
        _tagGeneration.set('attack', getTagGen('attack') + 1);
    }
    // Also stop any Sequencer-fallback sounds tagged for this group (local only: push = false)
    try {
        const sm = globalThis.Sequencer?.SoundManager;
        if (typeof sm?.endSounds === 'function') {
            const names = tag ? [`showstopper-psfx-${tag}`] : ['showstopper-psfx-finisher', 'showstopper-psfx-attack'];
            for (const name of names) {
                try {
                    sm.endSounds({ name }, false);
                }
                catch { /* noop */ }
            }
        }
    }
    catch { /* noop */ }
    for (const voice of [..._activeVoices]) {
        if (tag && voice.tag !== tag)
            continue;
        _activeVoices.delete(voice);
        if (voice.timer)
            clearTimeout(voice.timer);
        stopped++;
        try {
            const now = Number(voice.ctx?.currentTime) || 0;
            voice.gain.gain.cancelScheduledValues(now);
            voice.gain.gain.setValueAtTime(Math.max(0.0001, voice.gain.gain.value || 0.0001), now);
            voice.gain.gain.linearRampToValueAtTime(0.0001, now + 0.065);
            try {
                voice.src.stop(now + 0.08);
            }
            catch { /* already stopped */ }
            setTimeout(() => {
                try {
                    voice.src.disconnect?.();
                }
                catch { /* noop */ }
                try {
                    voice.gain.disconnect?.();
                }
                catch { /* noop */ }
            }, 150);
        }
        catch { /* noop */ }
    }
    return stopped;
}
/** Diagnostic helper for smoke tests: active local WebAudio PSFX voice count. */
export function getActiveLocalPsfxCount(tag) {
    if (!tag)
        return _activeVoices.size;
    let n = 0;
    for (const v of _activeVoices)
        if (v.tag === tag)
            n++;
    return n;
}
/* --------------------- Non-blocking PSFX Preloading --------------------- */
const CORE_PRELOAD_KEYS = [
    ['psfx.weapon-swooshes.light.v1.group06', 'psfx.weapon-swooshes.light.v1'],
    ['psfx.weapon-swooshes.heavy.v1.group06', 'psfx.weapon-swooshes.heavy.v1'],
    'psfx.impacts.slashing.v1',
    'psfx.impacts.bludgeoning.v1',
    'psfx.weapon-attacks.sword.v1',
    'psfx.weapon-attacks.spear.v1',
    ['psfx.ranged-weapons.longbow.v1.05ft', 'psfx.ranged-weapons.longbow.v1'],
    ['psfx.ranged-weapons.guns.single-fire.revolver', 'psfx.ranged-weapons.guns.single-fire'],
    ['psfx.ranged-weapons.guns.single-fire.rifle', 'psfx.ranged-weapons.guns.single-fire'],
    ['psfx.ranged-weapons.guns.single-fire.shotgun', 'psfx.ranged-weapons.guns.single-fire'],
    ['psfx.ranged-weapons.guns.prepare.revolver', 'psfx.ranged-weapons.guns.prepare'],
    ['psfx.ranged-weapons.guns.prepare.shotgun', 'psfx.ranged-weapons.guns.prepare'],
    'psfx.impacts.magicaleffects.fire',
    'psfx.impacts.magicaleffects.cold',
    'psfx.impacts.magicaleffects.lightning',
    'psfx.impacts.magicaleffects.necrotic',
    'psfx.impacts.magicaleffects.psychic',
    'psfx.impacts.magicaleffects.generic',
    'psfx.cantrips.thunderclap.v1',
    ['psfx.3rd-level-spells.fireball.v1.001.explosion', 'psfx.3rd-level-spells.fireball.v1'],
    ['psfx.3rd-level-spells.call-lightning.v1.secondary', 'psfx.3rd-level-spells.call-lightning.v1'],
    ['psfx.class-features.divine-smite.v1.001.target', 'psfx.class-features.divine-smite.v1'],
    ['psfx.2nd-level-spells.misty-step.v1.intro.generic', 'psfx.2nd-level-spells.misty-step.v1'],
    ['psfx.cantrips.acid-splash.v1.05ft', 'psfx.cantrips.acid-splash.v1'],
    'psfx.cantrips.poison-spray.v1',
    'psfx.cantrips.shocking-grasp.v1',
    'psfx.cantrips.mind-sliver.v1',
    'psfx.cantrips.eldritch-blast.v1'
];
const _preloadedKeys = new Set();
let _corePreloadScheduled = false;
/**
 * Non-blocking background preload of PSFX audio files into the WebAudio
 * decode cache (eliminates cold-cache 40-180ms decode latency on first trigger).
 */
export function preloadPsfxKeys(keys = CORE_PRELOAD_KEYS, maxVariantsPerKey = 2) {
    if (typeof globalThis.fetch !== 'function')
        return;
    const audioCtx = getWebAudioContext();
    if (!audioCtx || typeof audioCtx.decodeAudioData !== 'function')
        return;
    const urls = [];
    const seen = new Set();
    const variantCap = Math.max(1, Math.min(6, Math.floor(Number(maxVariantsPerKey) || 2)));
    for (const k of keys) {
        const resolved = resolvePsfxKey(k);
        if (!resolved || _preloadedKeys.has(resolved))
            continue;
        _preloadedKeys.add(resolved);
        const variants = resolveAllPsfxFileUrls(resolved).slice(0, variantCap);
        for (const rawUrl of variants) {
            const fetchUrl = resolveFetchUrl(rawUrl);
            if (fetchUrl && !seen.has(fetchUrl) && !_bufferCache.has(fetchUrl) && !_failedUrls.has(fetchUrl)) {
                seen.add(fetchUrl);
                urls.push(fetchUrl);
            }
        }
    }
    if (!urls.length)
        return;
    const BATCH_SIZE = 3;
    let idx = 0;
    const runNextBatch = () => {
        if (idx >= urls.length)
            return;
        const slice = urls.slice(idx, idx + BATCH_SIZE);
        idx += BATCH_SIZE;
        void Promise.all(slice.map((u) => loadAudioBuffer(u, audioCtx))).finally(() => {
            if (idx < urls.length)
                setTimeout(runNextBatch, 60);
        });
    };
    setTimeout(runNextBatch, 250);
}
function scheduleCorePreload() {
    if (_corePreloadScheduled)
        return;
    if (typeof Sequencer === 'undefined' || typeof globalThis.fetch !== 'function')
        return;
    _corePreloadScheduled = true;
    setTimeout(() => {
        try {
            preloadPsfxKeys(CORE_PRELOAD_KEYS);
        }
        catch { /* noop */ }
    }, 1200);
}
if (typeof Hooks !== 'undefined') {
    Hooks.once('sequencerReady', scheduleCorePreload);
    Hooks.once('ready', scheduleCorePreload);
    Hooks.on('canvasTearDown', () => {
        stopLocalPsfxByTag();
    });
}
