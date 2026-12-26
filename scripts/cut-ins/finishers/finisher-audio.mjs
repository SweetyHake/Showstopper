/**
 * Procedural finisher sounds (asset-free WebAudio synthesis).
 *
 * Each flavor is assembled from a small set of building blocks:
 * filtered noise, frequency-ramped oscillator, FM wobble, and reverb.
 * When an effect specifies an audio file (`soundPath` in settings), the file
 * takes precedence and synthesis is skipped (see finisher-effect.mjs).
 *
 * An active-voice registry lets us silence everything immediately (skip button,
 * scene teardown): stopAllFinisherSounds().
 */
import { stopLocalPsfxByTag } from '../../core/psfx-audio.mjs';
const AudioCtx = window.AudioContext || window.webkitAudioContext;
let _ctx = null;
function isUsableSynthCtx(c) {
    return Boolean(c && c.state !== 'closed'
        && typeof c.createOscillator === 'function'
        && typeof c.createGain === 'function'
        && typeof c.createBuffer === 'function'
        && typeof c.createConvolver === 'function');
}
function ctx() {
    try {
        const foundryCtx = globalThis.game?.audio?.interface;
        if (isUsableSynthCtx(foundryCtx)) {
            if (foundryCtx.state === 'suspended') {
                try {
                    foundryCtx.resume?.()?.catch?.(() => { });
                }
                catch { /* noop */ }
            }
            return foundryCtx;
        }
    }
    catch { /* fall back to dedicated AudioContext */ }
    if (!_ctx || _ctx.state === 'closed')
        _ctx = new AudioCtx();
    if (_ctx.state === 'suspended') {
        try {
            _ctx.resume?.()?.catch?.(() => { });
        }
        catch { /* noop */ }
    }
    return _ctx;
}
function interfaceVolume() {
    try {
        return game.settings.get('core', 'globalInterfaceVolume') ?? 0.5;
    }
    catch {
        return 0.5;
    }
}
const _voices = new Set();
/** Quickly fade out and stop all active finisher sounds (synth + local PSFX). */
export function stopAllFinisherSounds() {
    try {
        stopLocalPsfxByTag('finisher');
    }
    catch { /* noop */ }
    const mutedContexts = new Set();
    for (const v of [..._voices]) {
        clearTimeout(v.timer);
        _voices.delete(v);
        try {
            const c = v.master.context;
            const t = c.currentTime;
            if (c && !mutedContexts.has(c)) {
                mutedContexts.add(c);
                muteSharedReverbBuses(c, t);
            }
            v.master.gain.cancelScheduledValues(t);
            v.master.gain.setValueAtTime(v.master.gain.value, t);
            v.master.gain.linearRampToValueAtTime(0.0001, t + 0.08);
            for (const n of v.stoppables) {
                try {
                    n.stop(t + 0.1);
                }
                catch { /* already stopped */ }
            }
            // Graph is no longer needed: disconnect master AFTER the brief fade-out
            // (otherwise the gain ramp never gets to play); ignore disconnect errors
            setTimeout(() => {
                try {
                    v.master._ssTeardown?.();
                }
                catch { /* noop */ }
                try {
                    v.master.disconnect();
                }
                catch { /* noop */ }
            }, 200);
        }
        catch { /* noop */ }
    }
    // Also retire any lingering reverb tail even when `_voices` is already empty
    // (e.g. dry voices finished just before skip / canvasTearDown while the 1.8s IR tail rings)
    if (_lastReverbCtx && !mutedContexts.has(_lastReverbCtx) && _lastReverbCtx.state !== 'closed') {
        try {
            muteSharedReverbBuses(_lastReverbCtx, _lastReverbCtx.currentTime);
        }
        catch { /* noop */ }
    }
}
/** Diagnostic helper for smoke tests: active procedural synth voice count. */
export function getActiveSynthVoiceCount() {
    return _voices.size;
}
function registerVoice(master, stoppables, hardEndSec) {
    const v = { master, stoppables, timer: null };
    v.timer = setTimeout(() => {
        _voices.delete(v);
        try {
            master?._ssTeardown?.();
        }
        catch { /* noop */ }
        try {
            master?.disconnect?.();
        }
        catch { /* noop */ }
    }, hardEndSec * 1000 + 500);
    _voices.add(v);
}
// Impulse-response cache: AudioBuffer is immutable and reusable across any number
// of ConvolverNodes; generating stereo 1.8–3.6s (~0.3–0.6 MB) + hundreds of thousands
// of Math.random() calls on EVERY finisher sound causes unnecessary churn during chains
const _impulseCache = new Map();
// Shared send-ConvolverNode cache per (AudioContext, irKey): avoids allocating and
// partitioning a 1.8s stereo FFT ConvolverNode on every scaffold() / playFinisherBeat() call.
const _sharedReverbBuses = new WeakMap();
let _lastReverbCtx = null;
function getImpulseBuffer(c, duration = 1.8, decay = 2.5) {
    const rate = c.sampleRate;
    const key = `${duration}|${decay}|${rate}`;
    let impulse = _impulseCache.get(key);
    if (!impulse) {
        const len = Math.max(1, Math.floor(rate * duration));
        impulse = c.createBuffer(2, len, rate);
        for (let ch = 0; ch < 2; ch++) {
            const data = impulse.getChannelData(ch);
            for (let i = 0; i < len; i++) {
                data[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, decay);
            }
        }
        _impulseCache.set(key, impulse);
    }
    return { key, impulse };
}
function getSharedReverbBus(c, duration = 1.8, decay = 2.5, dest = c.destination) {
    const { key, impulse } = getImpulseBuffer(c, duration, decay);
    let ctxMap = _sharedReverbBuses.get(c);
    if (!ctxMap) {
        ctxMap = new Map();
        _sharedReverbBuses.set(c, ctxMap);
    }
    let entry = ctxMap.get(key);
    if (entry && entry.dest !== dest) {
        try {
            entry.outGain.disconnect();
        }
        catch { /* noop */ }
        try {
            entry.conv.disconnect();
        }
        catch { /* noop */ }
        entry = undefined;
    }
    if (!entry) {
        const conv = c.createConvolver();
        conv.buffer = impulse;
        const outGain = c.createGain();
        outGain.gain.value = 1;
        conv.connect(outGain);
        outGain.connect(dest);
        entry = { conv, outGain, dest };
        ctxMap.set(key, entry);
    }
    _lastReverbCtx = c;
    return entry;
}
function muteSharedReverbBuses(c, t) {
    const ctxMap = _sharedReverbBuses.get(c);
    if (!ctxMap || ctxMap.size === 0)
        return;
    const retired = [...ctxMap.values()];
    // Evict immediately so a subsequent finisher gets a clean ConvolverNode with zero old tail
    ctxMap.clear();
    for (const entry of retired) {
        try {
            entry.outGain.gain.cancelScheduledValues(t);
            entry.outGain.gain.setValueAtTime(entry.outGain.gain.value, t);
            entry.outGain.gain.linearRampToValueAtTime(0.0001, t + 0.08);
        }
        catch { /* noop */ }
        setTimeout(() => {
            try {
                entry.conv.disconnect();
            }
            catch { /* noop */ }
            try {
                entry.outGain.disconnect();
            }
            catch { /* noop */ }
        }, 150);
    }
}
function reverb(c, duration = 1.8, decay = 2.5) {
    const { impulse } = getImpulseBuffer(c, duration, decay);
    const conv = c.createConvolver();
    conv.buffer = impulse;
    return conv;
}
let _noiseBuf = null;
function noiseBuffer(c) {
    if (!_noiseBuf || _noiseBuf.sampleRate !== c.sampleRate) {
        const len = Math.floor(c.sampleRate * 2);
        _noiseBuf = c.createBuffer(1, len, c.sampleRate);
        const d = _noiseBuf.getChannelData(0);
        for (let i = 0; i < len; i++)
            d[i] = Math.random() * 2 - 1;
    }
    return _noiseBuf;
}
/**
 * Building block: filtered white noise with a frequency ramp.
 * opts: { dur, type='bandpass', f0, f1, q=1, gain=0.5, at=0, attack=0.02 }
 */
function noise({ dur = 0.5, type = 'bandpass', f0 = 400, f1 = f0, q = 1, gain = 0.5, at = 0, attack = 0.02, dest }) {
    const c = ctx();
    const t = c.currentTime + at;
    const src = c.createBufferSource();
    src.buffer = noiseBuffer(c);
    src.loop = true;
    const f = c.createBiquadFilter();
    f.type = type;
    f.frequency.setValueAtTime(Math.max(20, f0), t);
    f.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t + dur);
    f.Q.value = q;
    const g = c.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(gain, t + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(f);
    f.connect(g);
    g.connect(dest);
    src.start(t);
    src.stop(t + dur + 0.05);
    return src;
}
/**
 * Building block: oscillator with a pitch glide (glissando).
 * opts: { wave='sine', f0, f1=f0, dur, gain=0.4, at=0, attack=0.01, detune=0 }
 */
function tone({ wave = 'sine', f0 = 440, f1 = f0, dur = 0.5, gain = 0.4, at = 0, attack = 0.01, dest }) {
    const c = ctx();
    const t = c.currentTime + at;
    const o = c.createOscillator();
    o.type = wave;
    o.frequency.setValueAtTime(Math.max(20, f0), t);
    o.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t + dur);
    const g = c.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(gain, t + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g);
    g.connect(dest);
    o.start(t);
    o.stop(t + dur + 0.05);
    return o;
}
/** Short snap/crackle burst — used for embers, shattering ice/glass, and static. */
function pop({ at = 0, f = 2000, gain = 0.3, dur = 0.04, dest }) {
    return noise({ dur, type: 'bandpass', f0: f, f1: f * 0.6, q: 6, gain, at, attack: 0.004, dest });
}
/** Voice bus scaffold: master + dry + shared send-reverb bus, returns { out, master }. */
function scaffold(volume, reverbAmt = 0.3) {
    const c = ctx();
    const master = c.createGain();
    const ifaceNode = game?.audio?.interface?.gainNode;
    let dest = c.destination;
    if (ifaceNode) {
        dest = ifaceNode;
        master.gain.value = Math.max(0.0001, volume);
    }
    else {
        master.gain.value = Math.max(0.0001, volume * interfaceVolume());
    }
    const dry = c.createGain();
    dry.gain.value = 1 - reverbAmt * 0.5;
    master.connect(dry);
    try {
        dry.connect(dest);
    }
    catch {
        dest = c.destination;
        master.gain.value = Math.max(0.0001, volume * interfaceVolume());
        dry.connect(dest);
    }
    const wet = c.createGain();
    wet.gain.value = reverbAmt;
    master.connect(wet);
    const revBus = getSharedReverbBus(c, 1.8, 2.5, dest);
    wet.connect(revBus.conv);
    master._ssTeardown = () => {
        try {
            dry.disconnect();
        }
        catch { /* noop */ }
        try {
            wet.disconnect();
        }
        catch { /* noop */ }
    };
    // Shared input bus: building blocks route into master -> (dry + shared wet reverb send)
    const out = c.createGain();
    out.connect(master);
    return { out, master };
}
/* --------------------------------- flavors --------------------------------- */
const Flavors = {
    fire(volume) {
        // Aligned with sequential FireFinisher (2.2s): t=0 instant ignition -> 0.56s roar/char burst -> ash dissolve
        const { out, master } = scaffold(volume, 0.28);
        const s = [
            tone({ wave: 'sine', f0: 96, f1: 26, dur: 0.72, gain: 0.68, at: 0, attack: 0.005, dest: out }),
            noise({ dur: 0.85, type: 'lowpass', f0: 920, f1: 140, gain: 0.56, at: 0, attack: 0.008, dest: out }),
            noise({ dur: 0.9, type: 'bandpass', f0: 220, f1: 780, q: 0.9, gain: 0.42, at: 0.12, attack: 0.05, dest: out }),
            // Phase 2 upward ash sweep at +0.62s
            noise({ dur: 0.85, type: 'bandpass', f0: 1350, f1: 320, q: 1.0, gain: 0.42, at: 0.62, attack: 0.012, dest: out }),
            noise({ dur: 0.9, type: 'lowpass', f0: 520, f1: 110, gain: 0.34, at: 0.72, attack: 0.05, dest: out })
        ];
        for (let i = 0; i < 10; i++) {
            s.push(pop({ at: 0.1 + i * 0.17, f: 1300 + (i % 4) * 550, gain: 0.14, dur: 0.03, dest: out }));
        }
        registerVoice(master, s, 2.2);
    },
    cold(volume) {
        // Aligned with sequential ColdFinisher (2.1s): t=0 flash-freeze impact -> 0.38s perimeter shard encase -> frost settle
        const { out, master } = scaffold(volume, 0.42);
        const s = [
            tone({ wave: 'sine', f0: 115, f1: 34, dur: 0.52, gain: 0.46, at: 0, attack: 0.005, dest: out }),
            noise({ dur: 0.55, type: 'highpass', f0: 2000, f1: 5000, gain: 0.48, at: 0, attack: 0.006, dest: out }),
            // Phase 2 perimeter ice spikes at +0.38s
            noise({ dur: 0.52, type: 'bandpass', f0: 1200, f1: 3600, q: 1.8, gain: 0.42, at: 0.38, attack: 0.01, dest: out }),
            noise({ dur: 0.65, type: 'highpass', f0: 2600, f1: 4800, gain: 0.28, at: 0.52, attack: 0.02, dest: out })
        ];
        for (let i = 0; i < 6; i++) {
            s.push(tone({ wave: 'sine', f0: 1900 + i * 320, f1: 2700, dur: 0.24, gain: 0.09, at: 0.06 + i * 0.06, attack: 0.005, dest: out }));
        }
        for (let i = 0; i < 5; i++) {
            s.push(pop({ at: 0.38 + i * 0.09, f: 3400 + i * 380, gain: 0.18, dest: out }));
        }
        registerVoice(master, s, 2.1);
    },
    lightning(volume) {
        // Aligned with sequential LightningFinisher (2.2s): t=0 voltage surge -> dancing arcs -> 0.85s terminal discharge
        const { out, master } = scaffold(volume, 0.28);
        const s = [
            noise({ dur: 0.14, type: 'highpass', f0: 1600, f1: 4200, gain: 0.68, at: 0, attack: 0.003, dest: out }),
            tone({ wave: 'sawtooth', f0: 1400, f1: 95, dur: 0.34, gain: 0.28, at: 0.01, dest: out }),
            tone({ wave: 'sine', f0: 76, f1: 30, dur: 0.62, gain: 0.54, at: 0.02, attack: 0.005, dest: out }),
            // Terminal discharge at +0.85s
            noise({ dur: 0.22, type: 'highpass', f0: 1800, f1: 4800, gain: 0.58, at: 0.85, attack: 0.004, dest: out }),
            tone({ wave: 'sine', f0: 84, f1: 24, dur: 0.72, gain: 0.58, at: 0.86, attack: 0.005, dest: out }),
            noise({ dur: 0.55, type: 'bandpass', f0: 420, f1: 110, q: 1.3, gain: 0.34, at: 0.88, dest: out })
        ];
        for (let i = 0; i < 6; i++) {
            s.push(pop({ at: 0.15 + i * 0.11, f: 2400 + (i % 3) * 500, gain: 0.16, dest: out }));
        }
        registerVoice(master, s, 2.1);
    },
    thunder(volume) {
        // Aligned with sequential ThunderFinisher (2.15s): t=0 & 0.28s cavitation waves -> 0.65s radial shatter
        const { out, master } = scaffold(volume, 0.34);
        const s = [
            ...[0, 0.28].flatMap((at, i) => [
                tone({ wave: 'sine', f0: 76 + i * 14, f1: 30, dur: 0.28, gain: 0.42 + i * 0.08, at, attack: 0.008, dest: out }),
                noise({ dur: 0.24, type: 'bandpass', f0: 440 + i * 180, f1: 140, q: 1.2, gain: 0.38 + i * 0.08, at, attack: 0.008, dest: out })
            ]),
            // Radial acoustic shatter at +0.65s
            tone({ wave: 'sine', f0: 70, f1: 22, dur: 1.25, gain: 0.72, at: 0.65, attack: 0.005, dest: out }),
            noise({ dur: 1.2, type: 'lowpass', f0: 520, f1: 68, gain: 0.6, at: 0.65, attack: 0.008, dest: out }),
            noise({ dur: 0.4, type: 'highpass', f0: 1400, f1: 3800, gain: 0.32, at: 0.66, attack: 0.005, dest: out })
        ];
        registerVoice(master, s, 2.15);
    },
    acid(volume) {
        // Aligned with sequential AcidFinisher (2.25s): t=0 corrosive splash -> bubbling meltdown
        const { out, master } = scaffold(volume, 0.32);
        const s = [
            noise({ dur: 0.42, type: 'bandpass', f0: 1500, f1: 540, q: 2.6, gain: 0.46, at: 0, attack: 0.006, dest: out }),
            noise({ dur: 1.75, type: 'lowpass', f0: 920, f1: 240, gain: 0.44, at: 0.04, attack: 0.06, dest: out })
        ];
        for (let i = 0; i < 12; i++) {
            const f = 140 + (i % 5) * 95;
            s.push(tone({ wave: 'sine', f0: f, f1: f * 0.65, dur: 0.1, gain: 0.08, at: 0.12 + i * 0.14, attack: 0.005, dest: out }));
        }
        registerVoice(master, s, 2.25);
    },
    poison(volume) {
        // Aligned with sequential PoisonFinisher (2.25s): t=0 toxin pulse -> noxious miasma decay
        const { out, master } = scaffold(volume, 0.38);
        const s = [
            noise({ dur: 0.35, type: 'bandpass', f0: 900, f1: 300, q: 1.8, gain: 0.42, at: 0, attack: 0.008, dest: out }),
            tone({ wave: 'sawtooth', f0: 185, f1: 120, dur: 1.7, gain: 0.12, at: 0.05, attack: 0.18, dest: out }),
            tone({ wave: 'sawtooth', f0: 192, f1: 112, dur: 1.7, gain: 0.12, at: 0.08, attack: 0.22, dest: out }),
            noise({ dur: 1.8, type: 'bandpass', f0: 320, f1: 170, q: 0.8, gain: 0.26, at: 0.12, attack: 0.25, dest: out })
        ];
        registerVoice(master, s, 2.25);
    },
    necrotic(volume) {
        const { out, master } = scaffold(volume, 0.42);
        const s = [
            tone({ wave: 'sawtooth', f0: 58, f1: 38, dur: 2.0, gain: 0.24, attack: 0.12, dest: out }),
            tone({ wave: 'sine', f0: 62, f1: 40, dur: 2.0, gain: 0.24, attack: 0.15, dest: out }),
            tone({ wave: 'sine', f0: 440, f1: 72, dur: 1.6, gain: 0.18, at: 0.1, attack: 0.15, dest: out }),
            noise({ dur: 1.9, type: 'bandpass', f0: 240, f1: 140, q: 0.7, gain: 0.22, attack: 0.2, dest: out })
        ];
        registerVoice(master, s, 2.3);
    },
    radiant(volume) {
        // Aligned with sequential SmiteFinisher (2.25s): t=0 divine flare -> 0.56s halo ascension -> bright fade
        const { out, master } = scaffold(volume, 0.5);
        const s = [
            tone({ wave: 'sine', f0: 108, f1: 28, dur: 0.78, gain: 0.64, at: 0, attack: 0.005, dest: out }),
            noise({ dur: 0.62, type: 'lowpass', f0: 2200, f1: 180, gain: 0.48, at: 0, attack: 0.008, dest: out }),
            noise({ dur: 0.7, type: 'highpass', f0: 2800, f1: 5600, gain: 0.22, at: 0.04, attack: 0.03, dest: out }),
            // Ascension bloom at +0.56s
            noise({ dur: 1.15, type: 'highpass', f0: 3400, f1: 5800, gain: 0.16, at: 0.56, attack: 0.18, dest: out })
        ];
        [523.25, 659.25, 783.99, 1046.5].forEach((f, i) => {
            s.push(tone({ wave: 'sine', f0: f, f1: f * 1.008, dur: 1.4, gain: 0.12, at: 0.02 + i * 0.06, attack: 0.08, dest: out }));
            s.push(tone({ wave: 'triangle', f0: f * 2, dur: 0.9, gain: 0.06, at: 0.56 + i * 0.05, attack: 0.04, dest: out }));
        });
        registerVoice(master, s, 2.25);
    },
    psychic(volume) {
        // Aligned with sequential SingularityFinisher (2.2s): t=0 inward warp -> 0.66s crystalline psychic burst
        const { out, master } = scaffold(volume, 0.45);
        const c = ctx();
        const carrier = c.createOscillator();
        carrier.type = 'sine';
        const mod = c.createOscillator();
        mod.type = 'sine';
        mod.frequency.value = 9;
        const modGain = c.createGain();
        modGain.gain.value = 150;
        mod.connect(modGain);
        modGain.connect(carrier.frequency);
        carrier.frequency.value = 420;
        const g = c.createGain();
        const t = c.currentTime;
        g.gain.setValueAtTime(0.0001, t);
        g.gain.linearRampToValueAtTime(0.28, t + 0.08);
        g.gain.setValueAtTime(0.28, t + 0.65);
        g.gain.exponentialRampToValueAtTime(0.0001, t + 1.4);
        carrier.connect(g);
        g.connect(out);
        carrier.start(t);
        carrier.stop(t + 1.5);
        mod.start(t);
        mod.stop(t + 1.5);
        const s = [
            carrier, mod,
            tone({ wave: 'sine', f0: 260, f1: 720, dur: 0.64, gain: 0.16, at: 0, attack: 0.04, dest: out }),
            // Psychic crystalline fracture burst at +0.66s
            tone({ wave: 'sine', f0: 96, f1: 26, dur: 0.75, gain: 0.62, at: 0.66, attack: 0.005, dest: out }),
            noise({ dur: 0.58, type: 'bandpass', f0: 1200, f1: 3200, q: 3, gain: 0.36, at: 0.66, attack: 0.006, dest: out })
        ];
        registerVoice(master, s, 2.1);
    },
    force(volume) {
        // Aligned with sequential ForceFinisher (2.2s): t=0 arcane resonance impact -> 0.52s disintegration dust gust
        const { out, master } = scaffold(volume, 0.32);
        const s = [
            tone({ wave: 'sine', f0: 90, f1: 24, dur: 0.72, gain: 0.68, at: 0, attack: 0.005, dest: out }),
            noise({ dur: 0.65, type: 'bandpass', f0: 2200, f1: 280, q: 1.2, gain: 0.5, at: 0, attack: 0.006, dest: out }),
            tone({ wave: 'sawtooth', f0: 320, f1: 140, dur: 0.48, gain: 0.16, at: 0.04, attack: 0.01, dest: out }),
            // Disintegration gust at +0.52s
            noise({ dur: 1.15, type: 'highpass', f0: 1600, f1: 3600, gain: 0.24, at: 0.52, attack: 0.08, dest: out }),
            tone({ wave: 'sine', f0: 420, f1: 120, dur: 0.45, gain: 0.22, at: 0.52, attack: 0.02, dest: out })
        ];
        registerVoice(master, s, 2.15);
    },
    slash(volume) {
        // Aligned with SlashingFinisher: instant iaijutsu dash-slash 0s -> impact 0.135s -> clean split 0.355s
        const { out, master } = scaffold(volume, 0.22);
        const s = [
            noise({ dur: 0.18, type: 'bandpass', f0: 600, f1: 3000, q: 2.2, gain: 0.55, dest: out }),
            tone({ wave: 'sine', f0: 130, f1: 42, dur: 0.45, gain: 0.52, at: 0.13, attack: 0.004, dest: out }),
            noise({ dur: 0.26, type: 'bandpass', f0: 1800, f1: 360, q: 1.4, gain: 0.48, at: 0.13, attack: 0.004, dest: out }),
            noise({ dur: 0.48, type: 'highpass', f0: 2400, f1: 3600, gain: 0.18, at: 0.35, dest: out })
        ];
        registerVoice(master, s, 1.1);
    },
    pierce(volume) {
        // Aligned with PiercingFinisher: lunge + 7-8 rapid thrusts (0.12..0.82s) -> final deep impale (~0.84s) -> body topples & thuds (~2.28s)
        const { out, master } = scaffold(volume, 0.26);
        const s = [];
        for (let i = 0; i < 7; i++) {
            const at = 0.12 + i * 0.095;
            s.push(noise({ dur: 0.075, type: 'highpass', f0: 1700 + (i % 3) * 350, f1: 4200, gain: 0.28, at, attack: 0.003, dest: out }));
            if (i % 2 === 0) {
                s.push(tone({ wave: 'sine', f0: 120, f1: 46, dur: 0.09, gain: 0.24, at: at + 0.015, attack: 0.003, dest: out }));
            }
        }
        // Deep final thrust
        s.push(noise({ dur: 0.18, type: 'highpass', f0: 1900, f1: 4600, gain: 0.48, at: 0.82, attack: 0.003, dest: out }));
        s.push(tone({ wave: 'sine', f0: 105, f1: 32, dur: 0.46, gain: 0.55, at: 0.84, attack: 0.004, dest: out }));
        // Ground impact thud after topple (~2.28s)
        s.push(tone({ wave: 'sine', f0: 82, f1: 22, dur: 0.72, gain: 0.7, at: 2.28, attack: 0.005, dest: out }));
        s.push(noise({ dur: 0.4, type: 'lowpass', f0: 420, f1: 90, gain: 0.52, at: 2.28, attack: 0.006, dest: out }));
        registerVoice(master, s, 3.3);
    },
    blunt(volume) {
        const { out, master } = scaffold(volume, 0.25);
        const s = [
            tone({ wave: 'sine', f0: 85, f1: 28, dur: 0.9, gain: 0.7, attack: 0.005, dest: out }),
            noise({ dur: 0.3, type: 'lowpass', f0: 500, f1: 150, gain: 0.55, dest: out }),
            noise({ dur: 0.8, type: 'lowpass', f0: 300, f1: 80, gain: 0.35, at: 0.05, attack: 0.05, dest: out })
        ];
        registerVoice(master, s, 1.4);
    },
    blood(volume) {
        const { out, master } = scaffold(volume, 0.25);
        const s = [
            noise({ dur: 0.35, type: 'bandpass', f0: 220, f1: 90, q: 1.6, gain: 0.65, dest: out }),
            tone({ wave: 'sine', f0: 120, f1: 40, dur: 0.5, gain: 0.4, attack: 0.005, dest: out }),
            noise({ dur: 0.28, type: 'bandpass', f0: 300, f1: 120, q: 2, gain: 0.5, at: 0.22, dest: out })
        ];
        for (let i = 0; i < 4; i++) {
            s.push(tone({ wave: 'sine', f0: 900 + Math.random() * 500, f1: 300, dur: 0.07, gain: 0.08, at: 0.5 + i * 0.16, attack: 0.004, dest: out }));
        }
        registerVoice(master, s, 1.6);
    },
    /* Crushing: beat-driven choreography — press rumble (0–0.85s), falling
       whoosh (~0.88s), slam (~1.03s), grinding crunches (~1.3s), blood geyser
       as the press lifts (~1.95s). Timings aligned with the retired bludgeoning finisher. */
    crush(volume) {
        const { out, master } = scaffold(volume, 0.25);
        const s = [
            // Build-up: heavy mass hovering over the victim
            noise({ dur: 0.85, type: 'lowpass', f0: 60, f1: 200, gain: 0.3, attack: 0.6, dest: out }),
            tone({ wave: 'sine', f0: 30, f1: 74, dur: 0.85, gain: 0.3, attack: 0.5, dest: out }),
            // Falling monolith whoosh
            noise({ dur: 0.16, type: 'highpass', f0: 500, f1: 2600, gain: 0.28, attack: 0.02, at: 0.87, dest: out }),
            // Slam: deep impact + crunch
            tone({ wave: 'sine', f0: 95, f1: 24, dur: 1.0, gain: 0.75, attack: 0.005, at: 1.02, dest: out }),
            noise({ dur: 0.25, type: 'lowpass', f0: 600, f1: 140, gain: 0.5, at: 1.02, dest: out }),
            noise({ dur: 0.3, type: 'bandpass', f0: 260, f1: 90, q: 1.6, gain: 0.6, at: 1.05, dest: out }),
            // Grind: press finishes flattening the target
            noise({ dur: 0.25, type: 'bandpass', f0: 220, f1: 80, q: 1.8, gain: 0.45, at: 1.32, dest: out }),
            // Geyser: wound bursts open with spray
            tone({ wave: 'sine', f0: 130, f1: 42, dur: 0.5, gain: 0.45, attack: 0.005, at: 1.95, dest: out }),
            noise({ dur: 0.5, type: 'bandpass', f0: 340, f1: 120, q: 2, gain: 0.55, at: 1.97, dest: out })
        ];
        for (let i = 0; i < 6; i++) {
            s.push(pop({ at: 2.0 + Math.random() * 0.5, f: 700 + Math.random() * 900, gain: 0.09, dur: 0.04, dest: out }));
        }
        registerVoice(master, s, 3.0);
    },
    soul(volume) {
        // Aligned with sequential SoulFinisher (2.3s): t=0 necrotic rot wrench -> spectral ascent -> 1.85s dissolve
        const { out, master } = scaffold(volume, 0.55);
        const s = [
            tone({ wave: 'sine', f0: 96, f1: 34, dur: 0.42, gain: 0.44, at: 0, attack: 0.008, dest: out }),
            noise({ dur: 1.8, type: 'highpass', f0: 2800, f1: 4600, gain: 0.08, at: 0.04, attack: 0.2, dest: out }),
            tone({ wave: 'sine', f0: 240, f1: 720, dur: 1.55, gain: 0.11, at: 0.14, attack: 0.25, dest: out }),
            noise({ dur: 0.48, type: 'highpass', f0: 2400, f1: 5200, gain: 0.16, at: 1.8, attack: 0.05, dest: out })
        ];
        [392, 523.25, 587.33, 783.99].forEach((f, i) => {
            s.push(tone({ wave: 'sine', f0: f, f1: f * 1.01, dur: 1.65, gain: 0.1, at: 0.08 + i * 0.1, attack: 0.25, dest: out }));
        });
        registerVoice(master, s, 2.3);
    },
    glitch(volume) {
        // Aligned with GlitchFinisher: injection/jitter 0..0.64s -> flash 0.64s -> scanline de-rez 0.70..1.58s -> CRT power-off 1.58s
        const { out, master } = scaffold(volume, 0.14);
        const s = [];
        for (let i = 0; i < 7; i++) {
            const f = 900 + (i % 4) * 650;
            s.push(pop({ at: i * 0.09, f, gain: 0.16, dur: 0.032, dest: out }));
        }
        s.push(noise({ dur: 0.22, type: 'bandpass', f0: 2600, f1: 800, q: 2.0, gain: 0.26, at: 0.64, dest: out }));
        for (let i = 0; i < 7; i++) {
            s.push(pop({ at: 0.7 + i * 0.12, f: 1100 + (i % 5) * 520, gain: 0.14, dur: 0.028, dest: out }));
        }
        // CRT power-off implosion at 1.58s
        s.push(noise({ dur: 0.26, type: 'bandpass', f0: 2800, f1: 420, q: 1.6, gain: 0.34, at: 1.58, attack: 0.004, dest: out }));
        s.push(tone({ wave: 'sine', f0: 130, f1: 24, dur: 0.36, gain: 0.56, at: 1.58, attack: 0.004, dest: out }));
        registerVoice(master, s, 2.3);
    },
    void(volume) {
        // Aligned with SingularityFinisher: lock-on 0..0.30s -> implosion 0.30..1.12s -> vacuum 1.12..1.30s -> supernova outburst 1.30s
        const { out, master } = scaffold(volume, 0.4);
        const s = [
            tone({ wave: 'sine', f0: 42, f1: 30, dur: 1.15, gain: 0.55, attack: 0.25, dest: out }),
            tone({ wave: 'sine', f0: 45, f1: 32, dur: 1.15, gain: 0.35, attack: 0.3, dest: out }),
            tone({ wave: 'sine', f0: 920, f1: 180, dur: 0.85, gain: 0.08, at: 0.28, attack: 0.18, dest: out }),
            noise({ dur: 0.65, type: 'lowpass', f0: 520, f1: 110, gain: 0.22, at: 0.5, attack: 0.05, dest: out }),
            // Vacuum pinpoint pulse at 1.12s
            tone({ wave: 'sine', f0: 66, f1: 24, dur: 0.2, gain: 0.45, at: 1.12, attack: 0.008, dest: out }),
            // Supernova outburst at 1.30s
            tone({ wave: 'sine', f0: 56, f1: 20, dur: 0.85, gain: 0.7, at: 1.3, attack: 0.005, dest: out }),
            noise({ dur: 0.65, type: 'lowpass', f0: 900, f1: 85, gain: 0.52, at: 1.3, dest: out })
        ];
        registerVoice(master, s, 2.4);
    },
    blackhole(volume) {
        // Aligned with BlackholeFinisher: horizon open 0..0.84s -> accretion vortex 0.84..2.86s -> implosive collapse at 2.86s
        const { out, master } = scaffold(volume, 0.44);
        const s = [
            tone({ wave: 'sine', f0: 36, f1: 28, dur: 2.9, gain: 0.58, attack: 0.55, dest: out }),
            tone({ wave: 'sine', f0: 39, f1: 30.5, dur: 2.9, gain: 0.38, attack: 0.65, dest: out }),
            noise({ dur: 2.15, type: 'lowpass', f0: 460, f1: 120, gain: 0.24, at: 0.72, attack: 0.25, dest: out }),
            tone({ wave: 'sine', f0: 680, f1: 95, dur: 2.0, gain: 0.06, at: 0.84, attack: 0.4, dest: out }),
            // Horizon collapse snap at 2.86s
            tone({ wave: 'sine', f0: 64, f1: 20, dur: 0.82, gain: 0.7, at: 2.86, attack: 0.006, dest: out }),
            noise({ dur: 0.62, type: 'lowpass', f0: 820, f1: 75, gain: 0.48, at: 2.86, attack: 0.008, dest: out })
        ];
        registerVoice(master, s, 3.8);
    },
    starward(volume) {
        // Aligned with StarwardFinisher: entry 0s -> 10 slashes 0.07..0.71s -> sheath glint 0.86s -> X-cleave shatter 0.97s
        const { out, master } = scaffold(volume, 0.22);
        const s = [
            noise({ dur: 0.14, type: 'bandpass', f0: 900, f1: 3200, q: 1.6, gain: 0.36, at: 0, attack: 0.006, dest: out }),
            ...Array.from({ length: 9 }, (_, i) => {
                const at = 0.07 + i * 0.072;
                return noise({ dur: 0.068, type: 'bandpass', f0: 1400 + (i % 3) * 380, f1: 4200, q: 2.0, gain: 0.25, at, attack: 0.004, dest: out });
            }),
            pop({ at: 0.86, f: 3600, gain: 0.2, dur: 0.03, dest: out }),
            tone({ wave: 'sine', f0: 88, f1: 24, dur: 0.55, gain: 0.6, at: 0.97, attack: 0.004, dest: out }),
            noise({ dur: 0.38, type: 'lowpass', f0: 2400, f1: 120, gain: 0.48, at: 0.97, attack: 0.005, dest: out })
        ];
        registerVoice(master, s, 1.8);
    },
    cleave(volume) {
        // Heavy two-handed swing + earth-splitting slam (impact at 0.25s)
        const { out, master } = scaffold(volume, 0.28);
        const s = [
            noise({ dur: 0.25, type: 'bandpass', f0: 280, f1: 1100, q: 1.2, gain: 0.45, at: 0, attack: 0.02, dest: out }),
            tone({ wave: 'sine', f0: 92, f1: 24, dur: 0.85, gain: 0.72, at: 0.25, attack: 0.005, dest: out }),
            noise({ dur: 0.55, type: 'lowpass', f0: 1400, f1: 90, gain: 0.62, at: 0.25, attack: 0.005, dest: out }),
            noise({ dur: 0.7, type: 'bandpass', f0: 420, f1: 110, q: 0.9, gain: 0.35, at: 0.32, attack: 0.02, dest: out })
        ];
        registerVoice(master, s, 1.5);
    },
    flurry(volume) {
        // Aligned with FlurryFinisher: 6 strikes (0..0.55s) -> twin stance -> X-rend climax at 0.72s
        const { out, master } = scaffold(volume, 0.22);
        const s = [
            ...Array.from({ length: 6 }, (_, i) => noise({ dur: 0.075, type: 'bandpass', f0: 1200 + (i % 2) * 500, f1: 3600, q: 1.9, gain: 0.3, at: i * 0.092, attack: 0.004, dest: out })),
            tone({ wave: 'sine', f0: 96, f1: 28, dur: 0.5, gain: 0.58, at: 0.72, attack: 0.004, dest: out }),
            noise({ dur: 0.34, type: 'bandpass', f0: 2600, f1: 320, q: 1.1, gain: 0.52, at: 0.72, attack: 0.005, dest: out })
        ];
        registerVoice(master, s, 1.5);
    },
    bow(volume) {
        // Aligned with VolleyFinisher: 4 shots (0..0.60s) -> draw 0.60..0.94s -> killshot at 0.94s
        const { out, master } = scaffold(volume, 0.24);
        const s = [
            ...Array.from({ length: 4 }, (_, i) => noise({ dur: 0.09, type: 'bandpass', f0: 1800, f1: 4200, q: 2.2, gain: 0.28, at: i * 0.15, attack: 0.004, dest: out })),
            noise({ dur: 0.14, type: 'highpass', f0: 1400, f1: 4800, gain: 0.42, at: 0.91, attack: 0.004, dest: out }),
            tone({ wave: 'sine', f0: 98, f1: 28, dur: 0.55, gain: 0.58, at: 0.94, attack: 0.004, dest: out }),
            noise({ dur: 0.35, type: 'lowpass', f0: 1800, f1: 140, gain: 0.45, at: 0.94, attack: 0.005, dest: out })
        ];
        registerVoice(master, s, 1.7);
    },
    pistol(volume) {
        // Aligned with DeadeyeFinisher: hammer cock 0.02s -> 5 fanned shots (0.26 + i*0.112s) -> 6th lock 0.84s -> 6th shot 1.10s
        const { out, master } = scaffold(volume, 0.26);
        const s = [
            pop({ at: 0.02, f: 2400, gain: 0.22, dur: 0.03, dest: out })
        ];
        for (let i = 0; i < 5; i++) {
            const at = 0.26 + i * 0.112;
            s.push(noise({ dur: 0.085, type: 'bandpass', f0: 2200, f1: 240, q: 0.8, gain: 0.48, at, attack: 0.002, dest: out }));
            s.push(tone({ wave: 'sine', f0: 150, f1: 42, dur: 0.105, gain: 0.38, at, attack: 0.002, dest: out }));
        }
        s.push(pop({ at: 0.84, f: 2200, gain: 0.24, dur: 0.03, dest: out }));
        s.push(noise({ dur: 0.24, type: 'lowpass', f0: 2800, f1: 140, gain: 0.65, at: 1.1, attack: 0.002, dest: out }));
        s.push(tone({ wave: 'sine', f0: 130, f1: 26, dur: 0.5, gain: 0.62, at: 1.1, attack: 0.002, dest: out }));
        registerVoice(master, s, 1.85);
    },
    shotgun(volume) {
        // Pump clack + thunderous point-blank buckshot boom at 0.25s
        const { out, master } = scaffold(volume, 0.32);
        const s = [
            pop({ at: 0.04, f: 2400, gain: 0.26, dur: 0.035, dest: out }),
            pop({ at: 0.12, f: 1800, gain: 0.28, dur: 0.04, dest: out }),
            tone({ wave: 'sine', f0: 115, f1: 22, dur: 0.85, gain: 0.78, at: 0.25, attack: 0.002, dest: out }),
            noise({ dur: 0.48, type: 'lowpass', f0: 2600, f1: 90, gain: 0.72, at: 0.25, attack: 0.002, dest: out }),
            noise({ dur: 0.32, type: 'highpass', f0: 1600, f1: 4000, gain: 0.36, at: 0.27, attack: 0.004, dest: out })
        ];
        registerVoice(master, s, 1.5);
    },
    rifle(volume) {
        // Bolt click + supersonic high-caliber crack & shock boom at 0.66s
        const { out, master } = scaffold(volume, 0.34);
        const s = [
            pop({ at: 0.12, f: 2800, gain: 0.24, dur: 0.03, dest: out }),
            noise({ dur: 0.14, type: 'highpass', f0: 2200, f1: 5200, gain: 0.64, at: 0.66, attack: 0.002, dest: out }),
            tone({ wave: 'sine', f0: 135, f1: 24, dur: 0.9, gain: 0.75, at: 0.67, attack: 0.002, dest: out }),
            noise({ dur: 0.65, type: 'lowpass', f0: 2000, f1: 85, gain: 0.58, at: 0.68, attack: 0.003, dest: out })
        ];
        registerVoice(master, s, 1.9);
    },
    fall(volume) {
        // Plummeting wind rush (0–0.58s) -> bone-crushing crater slam + wet splat
        const { out, master } = scaffold(volume, 0.3);
        const s = [
            noise({ dur: 0.58, type: 'bandpass', f0: 1500, f1: 260, q: 1.4, gain: 0.44, at: 0, attack: 0.08, dest: out }),
            tone({ wave: 'sine', f0: 96, f1: 20, dur: 0.95, gain: 0.82, at: 0.58, attack: 0.003, dest: out }),
            noise({ dur: 0.58, type: 'lowpass', f0: 1600, f1: 75, gain: 0.72, at: 0.58, attack: 0.003, dest: out }),
            noise({ dur: 0.36, type: 'bandpass', f0: 360, f1: 110, q: 1.5, gain: 0.52, at: 0.6, attack: 0.005, dest: out })
        ];
        registerVoice(master, s, 1.85);
    },
    fallImpact(volume) {
        // Seamless ground-impact slam + crater crunch + wet splat at t=0 (used when native fall hands off)
        const { out, master } = scaffold(volume, 0.32);
        const s = [
            tone({ wave: 'sine', f0: 98, f1: 20, dur: 0.95, gain: 0.85, at: 0, attack: 0.003, dest: out }),
            noise({ dur: 0.58, type: 'lowpass', f0: 1700, f1: 75, gain: 0.74, at: 0, attack: 0.003, dest: out }),
            noise({ dur: 0.38, type: 'bandpass', f0: 380, f1: 110, q: 1.5, gain: 0.56, at: 0.02, attack: 0.005, dest: out })
        ];
        registerVoice(master, s, 1.25);
    },
    generic(volume) {
        const { out, master } = scaffold(volume, 0.35);
        const s = [
            noise({ dur: 1.3, type: 'bandpass', f0: 120, f1: 500, q: 1.2, gain: 0.4, dest: out }),
            tone({ wave: 'sine', f0: 110, f1: 55, dur: 1.8, gain: 0.4, at: 0.1, attack: 0.05, dest: out })
        ];
        registerVoice(master, s, 2.2);
    }
};
const _builtinFlavorNames = new Set(Object.keys(Flavors));
const _customFlavors = {};
function _audioHelpers() {
    return { ctx, scaffold, noise, tone, pop, reverb, registerVoice };
}
/**
 * Register a custom procedural finisher sound flavor.
 * Callback receives `(volume, helpers)` with `{ ctx, scaffold, noise, tone, pop, reverb, registerVoice }`.
 */
export function registerFinisherSound(name, fn) {
    if (!name || typeof name !== 'string' || !name.trim()) {
        throw new Error('showstopper | registerFinisherSound: non-empty string name is required');
    }
    if (typeof fn !== 'function') {
        throw new Error(`showstopper | registerFinisherSound('${name}'): function is required`);
    }
    const key = name.trim();
    _customFlavors[key] = fn;
    if (!FINISHER_SOUND_FLAVORS.includes(key))
        FINISHER_SOUND_FLAVORS.push(key);
    return key;
}
/** Unregister a custom finisher sound flavor (built-in flavors remain intact). */
export function unregisterFinisherSound(name) {
    if (!name || !(name in _customFlavors))
        return false;
    delete _customFlavors[name];
    if (!_builtinFlavorNames.has(name)) {
        const idx = FINISHER_SOUND_FLAVORS.indexOf(name);
        if (idx >= 0)
            FINISHER_SOUND_FLAVORS.splice(idx, 1);
    }
    return true;
}
/** Return a snapshot of all registered finisher sound flavor names. */
export function getFinisherSoundFlavors() {
    return [...FINISHER_SOUND_FLAVORS];
}
/* ----------------------------- event-driven beats ----------------------------- */
const BeatSynths = {
    swooshLight(volume) {
        const { out, master } = scaffold(volume, 0.16);
        const s = [
            noise({ dur: 0.14, type: 'bandpass', f0: 1100, f1: 3600, q: 2.0, gain: 0.46, attack: 0.005, dest: out })
        ];
        registerVoice(master, s, 0.35);
    },
    swooshHeavy(volume) {
        const { out, master } = scaffold(volume, 0.22);
        const s = [
            noise({ dur: 0.24, type: 'bandpass', f0: 320, f1: 1350, q: 1.2, gain: 0.54, attack: 0.012, dest: out }),
            tone({ wave: 'sine', f0: 115, f1: 52, dur: 0.22, gain: 0.26, attack: 0.01, dest: out })
        ];
        registerVoice(master, s, 0.5);
    },
    sword(volume) {
        const { out, master } = scaffold(volume, 0.2);
        const s = [
            noise({ dur: 0.16, type: 'bandpass', f0: 1600, f1: 4200, q: 2.4, gain: 0.48, attack: 0.004, dest: out }),
            tone({ wave: 'triangle', f0: 1450, f1: 680, dur: 0.14, gain: 0.14, attack: 0.003, dest: out })
        ];
        registerVoice(master, s, 0.4);
    },
    spear(volume) {
        const { out, master } = scaffold(volume, 0.18);
        const s = [
            noise({ dur: 0.11, type: 'highpass', f0: 1900, f1: 4800, gain: 0.44, attack: 0.003, dest: out }),
            tone({ wave: 'sine', f0: 140, f1: 48, dur: 0.14, gain: 0.36, attack: 0.003, dest: out })
        ];
        registerVoice(master, s, 0.35);
    },
    impactSlash(volume) {
        const { out, master } = scaffold(volume, 0.22);
        const s = [
            tone({ wave: 'sine', f0: 128, f1: 36, dur: 0.38, gain: 0.56, attack: 0.003, dest: out }),
            noise({ dur: 0.24, type: 'bandpass', f0: 2100, f1: 380, q: 1.3, gain: 0.54, attack: 0.003, dest: out })
        ];
        registerVoice(master, s, 0.65);
    },
    impactBlunt(volume) {
        const { out, master } = scaffold(volume, 0.26);
        const s = [
            tone({ wave: 'sine', f0: 94, f1: 22, dur: 0.65, gain: 0.72, attack: 0.003, dest: out }),
            noise({ dur: 0.34, type: 'lowpass', f0: 850, f1: 95, gain: 0.58, attack: 0.004, dest: out })
        ];
        registerVoice(master, s, 0.95);
    },
    bow(volume) {
        const { out, master } = scaffold(volume, 0.18);
        const s = [
            noise({ dur: 0.11, type: 'bandpass', f0: 1800, f1: 4400, q: 2.2, gain: 0.42, attack: 0.003, dest: out }),
            tone({ wave: 'triangle', f0: 260, f1: 110, dur: 0.12, gain: 0.24, attack: 0.003, dest: out })
        ];
        registerVoice(master, s, 0.35);
    },
    gunPrepare(volume) {
        const { out, master } = scaffold(volume, 0.14);
        const s = [
            pop({ at: 0, f: 2800, gain: 0.34, dur: 0.028, dest: out }),
            pop({ at: 0.045, f: 1950, gain: 0.28, dur: 0.032, dest: out })
        ];
        registerVoice(master, s, 0.28);
    },
    click(volume) {
        const { out, master } = scaffold(volume, 0.15);
        const s = [
            pop({ at: 0, f: 3600, gain: 0.34, dur: 0.026, dest: out }),
            tone({ wave: 'triangle', f0: 2400, f1: 1800, dur: 0.07, gain: 0.14, attack: 0.002, dest: out })
        ];
        registerVoice(master, s, 0.25);
    },
    gunRevolver(volume) {
        const { out, master } = scaffold(volume, 0.22);
        const s = [
            noise({ dur: 0.14, type: 'bandpass', f0: 2400, f1: 220, q: 0.85, gain: 0.62, attack: 0.002, dest: out }),
            tone({ wave: 'sine', f0: 155, f1: 34, dur: 0.22, gain: 0.52, attack: 0.002, dest: out })
        ];
        registerVoice(master, s, 0.55);
    },
    gunShotgun(volume) {
        const { out, master } = scaffold(volume, 0.28);
        const s = [
            tone({ wave: 'sine', f0: 118, f1: 22, dur: 0.65, gain: 0.74, attack: 0.002, dest: out }),
            noise({ dur: 0.38, type: 'lowpass', f0: 2600, f1: 90, gain: 0.68, attack: 0.002, dest: out }),
            noise({ dur: 0.24, type: 'highpass', f0: 1600, f1: 4200, gain: 0.34, at: 0.01, attack: 0.003, dest: out })
        ];
        registerVoice(master, s, 0.95);
    },
    gunRifle(volume) {
        const { out, master } = scaffold(volume, 0.28);
        const s = [
            noise({ dur: 0.12, type: 'highpass', f0: 2200, f1: 5400, gain: 0.64, attack: 0.002, dest: out }),
            tone({ wave: 'sine', f0: 135, f1: 24, dur: 0.55, gain: 0.68, at: 0.006, attack: 0.002, dest: out }),
            noise({ dur: 0.42, type: 'lowpass', f0: 1900, f1: 85, gain: 0.52, at: 0.01, attack: 0.003, dest: out })
        ];
        registerVoice(master, s, 0.85);
    },
    ricochet(volume) {
        const c = ctx();
        const { out, master } = scaffold(volume, 0.28);
        const p = 0.84 + Math.random() * 0.34;
        const dur = 0.24 + Math.random() * 0.07;
        const t0 = c.currentTime + 0.005;
        // Spinning deformed-bullet whine: brief upward chirp then falling Doppler sweep with FM wobble
        const whine = c.createOscillator();
        whine.type = 'sine';
        whine.frequency.setValueAtTime(2150 * p, t0);
        whine.frequency.exponentialRampToValueAtTime(3050 * p, t0 + 0.018);
        whine.frequency.exponentialRampToValueAtTime(640 * p, t0 + dur);
        const whineGain = c.createGain();
        whineGain.gain.setValueAtTime(0.0001, t0);
        whineGain.gain.linearRampToValueAtTime(0.36, t0 + 0.008);
        whineGain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
        const lfo = c.createOscillator();
        lfo.type = 'sine';
        lfo.frequency.setValueAtTime(32 + Math.random() * 14, t0);
        const lfoDepth = c.createGain();
        lfoDepth.gain.setValueAtTime(95 * p, t0);
        lfo.connect(lfoDepth);
        lfoDepth.connect(whine.frequency);
        whine.connect(whineGain);
        whineGain.connect(out);
        lfo.start(t0);
        whine.start(t0);
        lfo.stop(t0 + dur + 0.04);
        whine.stop(t0 + dur + 0.04);
        const s = [
            // Crisp stone/metal surface strike crack + metallic ring overtone
            pop({ at: 0, f: 4200 * p, gain: 0.44, dur: 0.022, dest: out }),
            noise({ dur: 0.06, type: 'bandpass', f0: 5400 * p, f1: 2200 * p, q: 4.2, gain: 0.36, attack: 0.002, dest: out }),
            tone({ wave: 'triangle', f0: 4300 * p, f1: 1120 * p, dur: 0.14, gain: 0.13, at: 0.004, attack: 0.002, dest: out }),
            whine,
            lfo
        ];
        registerVoice(master, s, dur + 0.25);
    },
    bulletHit(volume) {
        const { out, master } = scaffold(volume, 0.2);
        const p = 0.9 + Math.random() * 0.2;
        const s = [
            noise({ dur: 0.09, type: 'bandpass', f0: 1450 * p, f1: 310, q: 1.1, gain: 0.58, attack: 0.002, dest: out }),
            pop({ at: 0, f: 2350 * p, gain: 0.32, dur: 0.02, dest: out }),
            tone({ wave: 'sine', f0: 142 * p, f1: 35, dur: 0.19, gain: 0.64, attack: 0.002, dest: out })
        ];
        registerVoice(master, s, 0.42);
    },
    fire(volume) {
        const { out, master } = scaffold(volume, 0.26);
        const s = [
            tone({ wave: 'sine', f0: 96, f1: 26, dur: 0.55, gain: 0.62, attack: 0.005, dest: out }),
            noise({ dur: 0.68, type: 'lowpass', f0: 980, f1: 130, gain: 0.54, attack: 0.008, dest: out }),
            pop({ at: 0.08, f: 1800, gain: 0.16, dur: 0.03, dest: out }),
            pop({ at: 0.22, f: 2400, gain: 0.14, dur: 0.03, dest: out })
        ];
        registerVoice(master, s, 1.0);
    },
    fireSwoosh(volume) {
        const { out, master } = scaffold(volume, 0.24);
        const s = [
            noise({ dur: 0.52, type: 'bandpass', f0: 360, f1: 1100, q: 0.9, gain: 0.48, attack: 0.015, dest: out }),
            pop({ at: 0.12, f: 2100, gain: 0.14, dur: 0.028, dest: out })
        ];
        registerVoice(master, s, 0.85);
    },
    cold(volume) {
        const { out, master } = scaffold(volume, 0.36);
        const s = [
            tone({ wave: 'sine', f0: 118, f1: 36, dur: 0.42, gain: 0.44, attack: 0.005, dest: out }),
            noise({ dur: 0.44, type: 'highpass', f0: 2000, f1: 5200, gain: 0.48, attack: 0.006, dest: out }),
            tone({ wave: 'sine', f0: 2400, f1: 3100, dur: 0.24, gain: 0.12, at: 0.03, attack: 0.004, dest: out }),
            pop({ at: 0.06, f: 3800, gain: 0.18, dur: 0.03, dest: out })
        ];
        registerVoice(master, s, 0.85);
    },
    coldSwoosh(volume) {
        const { out, master } = scaffold(volume, 0.32);
        const s = [
            noise({ dur: 0.42, type: 'bandpass', f0: 1200, f1: 3800, q: 1.8, gain: 0.4, attack: 0.01, dest: out }),
            pop({ at: 0.08, f: 3600, gain: 0.15, dur: 0.026, dest: out })
        ];
        registerVoice(master, s, 0.75);
    },
    lightning(volume) {
        const { out, master } = scaffold(volume, 0.25);
        const s = [
            noise({ dur: 0.14, type: 'highpass', f0: 1700, f1: 4600, gain: 0.62, attack: 0.003, dest: out }),
            tone({ wave: 'sawtooth', f0: 1350, f1: 95, dur: 0.28, gain: 0.26, at: 0.01, dest: out }),
            tone({ wave: 'sine', f0: 82, f1: 28, dur: 0.45, gain: 0.48, at: 0.02, attack: 0.005, dest: out }),
            pop({ at: 0.16, f: 2800, gain: 0.16, dest: out })
        ];
        registerVoice(master, s, 0.8);
    },
    thunder(volume) {
        const { out, master } = scaffold(volume, 0.34);
        const s = [
            tone({ wave: 'sine', f0: 74, f1: 22, dur: 0.82, gain: 0.7, attack: 0.005, dest: out }),
            noise({ dur: 0.78, type: 'lowpass', f0: 560, f1: 72, gain: 0.58, attack: 0.006, dest: out }),
            noise({ dur: 0.26, type: 'highpass', f0: 1400, f1: 3600, gain: 0.28, at: 0.01, attack: 0.004, dest: out })
        ];
        registerVoice(master, s, 1.15);
    },
    acid(volume) {
        const { out, master } = scaffold(volume, 0.28);
        const s = [
            noise({ dur: 0.55, type: 'bandpass', f0: 1450, f1: 480, q: 2.2, gain: 0.46, attack: 0.006, dest: out }),
            noise({ dur: 0.85, type: 'lowpass', f0: 880, f1: 240, gain: 0.38, at: 0.05, attack: 0.04, dest: out }),
            tone({ wave: 'sine', f0: 260, f1: 420, dur: 0.11, gain: 0.1, at: 0.16, attack: 0.005, dest: out }),
            tone({ wave: 'sine', f0: 340, f1: 210, dur: 0.1, gain: 0.09, at: 0.34, attack: 0.005, dest: out })
        ];
        registerVoice(master, s, 1.15);
    },
    poison(volume) {
        const { out, master } = scaffold(volume, 0.34);
        const s = [
            noise({ dur: 0.65, type: 'bandpass', f0: 720, f1: 220, q: 1.5, gain: 0.42, attack: 0.01, dest: out }),
            tone({ wave: 'sawtooth', f0: 185, f1: 118, dur: 0.75, gain: 0.13, at: 0.04, attack: 0.06, dest: out }),
            tone({ wave: 'sawtooth', f0: 193, f1: 110, dur: 0.75, gain: 0.13, at: 0.06, attack: 0.08, dest: out })
        ];
        registerVoice(master, s, 1.1);
    },
    necrotic(volume) {
        const { out, master } = scaffold(volume, 0.42);
        const s = [
            tone({ wave: 'sawtooth', f0: 66, f1: 36, dur: 0.78, gain: 0.28, attack: 0.02, dest: out }),
            tone({ wave: 'sine', f0: 380, f1: 88, dur: 0.65, gain: 0.2, at: 0.04, attack: 0.04, dest: out }),
            noise({ dur: 0.72, type: 'bandpass', f0: 280, f1: 140, q: 0.9, gain: 0.26, attack: 0.03, dest: out })
        ];
        registerVoice(master, s, 1.1);
    },
    radiant(volume) {
        const { out, master } = scaffold(volume, 0.44);
        const s = [
            tone({ wave: 'sine', f0: 108, f1: 32, dur: 0.56, gain: 0.54, attack: 0.005, dest: out }),
            noise({ dur: 0.48, type: 'highpass', f0: 2600, f1: 5400, gain: 0.24, attack: 0.01, dest: out }),
            tone({ wave: 'sine', f0: 523.25, dur: 0.72, gain: 0.13, at: 0.01, attack: 0.02, dest: out }),
            tone({ wave: 'sine', f0: 783.99, dur: 0.72, gain: 0.11, at: 0.04, attack: 0.03, dest: out }),
            tone({ wave: 'triangle', f0: 1046.5, dur: 0.58, gain: 0.08, at: 0.06, attack: 0.02, dest: out })
        ];
        registerVoice(master, s, 1.05);
    },
    psychic(volume) {
        const { out, master } = scaffold(volume, 0.4);
        const s = [
            tone({ wave: 'sine', f0: 540, f1: 160, dur: 0.48, gain: 0.28, attack: 0.01, dest: out }),
            tone({ wave: 'sine', f0: 556, f1: 148, dur: 0.48, gain: 0.24, attack: 0.015, dest: out }),
            noise({ dur: 0.42, type: 'bandpass', f0: 1100, f1: 2900, q: 3.2, gain: 0.34, attack: 0.008, dest: out })
        ];
        registerVoice(master, s, 0.85);
    },
    force(volume) {
        const { out, master } = scaffold(volume, 0.3);
        const s = [
            tone({ wave: 'sine', f0: 94, f1: 24, dur: 0.56, gain: 0.62, attack: 0.004, dest: out }),
            noise({ dur: 0.48, type: 'bandpass', f0: 2200, f1: 280, q: 1.2, gain: 0.46, attack: 0.006, dest: out })
        ];
        registerVoice(master, s, 0.85);
    },
    void(volume) {
        const { out, master } = scaffold(volume, 0.4);
        const s = [
            tone({ wave: 'sine', f0: 46, f1: 22, dur: 0.85, gain: 0.62, attack: 0.04, dest: out }),
            tone({ wave: 'sine', f0: 50, f1: 24, dur: 0.85, gain: 0.36, attack: 0.05, dest: out }),
            noise({ dur: 0.68, type: 'lowpass', f0: 420, f1: 80, gain: 0.34, attack: 0.03, dest: out })
        ];
        registerVoice(master, s, 1.15);
    },
    gust(volume) {
        const { out, master } = scaffold(volume, 0.26);
        const s = [
            noise({ dur: 0.55, type: 'bandpass', f0: 1400, f1: 260, q: 1.4, gain: 0.44, attack: 0.04, dest: out })
        ];
        registerVoice(master, s, 0.85);
    },
    misty(volume) {
        const { out, master } = scaffold(volume, 0.38);
        const s = [
            noise({ dur: 0.38, type: 'highpass', f0: 1800, f1: 4800, gain: 0.3, attack: 0.02, dest: out }),
            tone({ wave: 'sine', f0: 320, f1: 680, dur: 0.32, gain: 0.14, attack: 0.02, dest: out })
        ];
        registerVoice(master, s, 0.7);
    },
    generic(volume) {
        const { out, master } = scaffold(volume, 0.28);
        const s = [
            tone({ wave: 'sine', f0: 105, f1: 36, dur: 0.42, gain: 0.48, attack: 0.005, dest: out }),
            noise({ dur: 0.32, type: 'bandpass', f0: 900, f1: 260, q: 1.2, gain: 0.4, attack: 0.006, dest: out })
        ];
        registerVoice(master, s, 0.7);
    }
};
/**
 * Play a single event-driven procedural WebAudio beat synchronized to an exact
 * visual cue timestamp (used as fallback when PSFX is not installed).
 */
export function playFinisherBeat(kind, volume = 0.6) {
    const v = Number(volume);
    if (!Number.isFinite(v) || v <= 0.001)
        return;
    const fn = BeatSynths[kind] ?? BeatSynths.generic;
    try {
        fn(Math.min(1, v));
    }
    catch (e) {
        console.warn(`showstopper | finisher beat '${kind}' failed`, e);
    }
}
/**
 * Play a synthesized finisher sound.
 * @param {string} flavor  key in Flavors (built-in or custom)
 * @param {number} volume  0..1 (before interface volume scaling)
 */
export function playFinisherSound(flavor, volume = 0.6) {
    const v = Number(volume);
    if (!Number.isFinite(v) || v <= 0.001)
        return;
    const customFn = _customFlavors[flavor];
    const fn = customFn ?? Flavors[flavor] ?? Flavors.generic;
    try {
        fn(Math.min(1, v), _audioHelpers());
    }
    catch (e) {
        console.warn(`showstopper | finisher sound '${flavor}' failed`, e);
    }
}
let _audioWarmed = false;
let _audioGestureArmed = false;
function _tryWarmupAudioNow() {
    if (_audioWarmed)
        return true;
    let c = null;
    try {
        const foundryCtx = globalThis.game?.audio?.interface;
        if (isUsableSynthCtx(foundryCtx))
            c = foundryCtx;
        else if (isUsableSynthCtx(_ctx))
            c = _ctx;
    }
    catch {
        c = null;
    }
    if (!c)
        return false;
    try {
        noiseBuffer(c);
        // Pre-build the shared default reverb send bus (1.8s, decay 2.5) used by flavors & beats
        const dest = game?.audio?.interface?.gainNode ?? c.destination;
        try {
            getSharedReverbBus(c, 1.8, 2.5, dest);
        }
        catch {
            getSharedReverbBus(c, 1.8, 2.5, c.destination);
        }
        _audioWarmed = true;
        return true;
    }
    catch {
        return false;
    }
}
/**
 * Pre-generates procedural white-noise and stereo reverb impulse AudioBuffers
 * ahead of the first finisher so synthesis incurs zero CPU spike on impact.
 * Never constructs an unsolicited AudioContext prior to user gesture.
 */
export function warmupFinisherAudio() {
    if (_tryWarmupAudioNow())
        return true;
    if (!_audioGestureArmed && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        _audioGestureArmed = true;
        const onGesture = () => {
            window.removeEventListener('pointerdown', onGesture, true);
            window.removeEventListener('keydown', onGesture, true);
            if (_audioWarmed)
                return;
            // Only create/resume the AudioContext inside the user gesture; defer heavy
            // procedural reverb/noise buffer synthesis so the first click/RMB pan never stalls.
            let c = null;
            try {
                c = ctx();
            }
            catch {
                c = null;
            }
            const finishWarmup = () => {
                if (_audioWarmed)
                    return;
                if (_tryWarmupAudioNow())
                    return;
                try {
                    const activeCtx = c && isUsableSynthCtx(c) ? c : ctx();
                    if (isUsableSynthCtx(activeCtx)) {
                        noiseBuffer(activeCtx);
                        const dest = game?.audio?.interface?.gainNode ?? activeCtx.destination;
                        try {
                            getSharedReverbBus(activeCtx, 1.8, 2.5, dest);
                        }
                        catch {
                            getSharedReverbBus(activeCtx, 1.8, 2.5, activeCtx.destination);
                        }
                        _audioWarmed = true;
                    }
                }
                catch { /* noop */ }
            };
            if (typeof globalThis.requestIdleCallback === 'function') {
                globalThis.requestIdleCallback(finishWarmup, { timeout: 1500 });
            }
            else {
                setTimeout(finishWarmup, 250);
            }
        };
        window.addEventListener('pointerdown', onGesture, { capture: true, passive: true });
        window.addEventListener('keydown', onGesture, { capture: true, passive: true });
    }
    return false;
}
export const FINISHER_SOUND_FLAVORS = Object.keys(Flavors);
// Scene teardown: stop finisher voices so they don't bleed into the next canvas
// (same pattern as overlay-utils.mjs — Hooks is available at module top level)
Hooks.on('canvasTearDown', () => stopAllFinisherSounds());
