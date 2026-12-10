import { promises as fsp } from 'node:fs';

/*
 * The soundtrack, synthesized from scratch -- nothing to license.
 *
 * A 120 BPM house-ish bed (kick, clap, hats, offbeat bass, side-chained
 * chords, plucks) whose bar grid is anchored on the reveal, so the drop lands
 * on the pull-back and every caption the compositor snapped to the grid lands
 * on a beat. UI sounds sit on top, one per on-screen event.
 */

export const BPM = 120;
export const BEAT = 60 / BPM;
const SR = 48_000;
const TAU = Math.PI * 2;
const midi = (m) => 440 * 2 ** ((m - 69) / 12);

let seed = 11;
const noise = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;

function buffer(seconds) {
  return new Float32Array(Math.max(1, Math.round(seconds * SR)));
}
function synth(seconds, fn) {
  const out = buffer(seconds);
  for (let i = 0; i < out.length; i += 1) out[i] = fn(i / SR, i);
  return out;
}
/** Band-limited saw (polyBLEP), so chords don't fizz with aliasing. */
function saw(freq) {
  let phase = Math.random();
  const dt = freq / SR;
  return () => {
    phase += dt;
    if (phase >= 1) phase -= 1;
    let v = 2 * phase - 1;
    if (phase < dt) { const x = phase / dt; v -= x + x - x * x - 1; }
    else if (phase > 1 - dt) { const x = (phase - 1) / dt; v -= x * x + x + x + 1; }
    return v;
  };
}
function lowpass(cutoffHz) {
  let a = 0, b = 0;
  return (x, cutoff = cutoffHz) => {
    const k = 1 - Math.exp((-TAU * cutoff) / SR);
    a += k * (x - a);
    b += k * (a - b);
    return b;
  };
}

// ---- instruments -------------------------------------------------------------
const kick = (punch = 1) => synth(0.32, (t) => punch * Math.sin(TAU * (45 * t + (110 / 18) * (1 - Math.exp(-18 * t)))) * Math.exp(-9 * t) * Math.min(1, t * 900));
const clap = () => {
  const lp = lowpass(3500);
  let hp = 0;
  return synth(0.22, (t) => {
    const n = noise();
    hp = 0.7 * hp + 0.3 * n;
    const bursts = t < 0.03 ? 0.6 + 0.4 * Math.sin(TAU * 110 * t) : 1;
    return lp(n - hp) * bursts * Math.exp(-22 * t) * 1.6;
  });
};
const hat = (open = false) => {
  let prev = 0;
  return synth(open ? 0.16 : 0.045, (t) => {
    const n = noise();
    const hp = n - prev;
    prev = n;
    return hp * Math.exp((open ? -24 : -90) * t) * 0.5;
  });
};
function bassNote(m, len) {
  const osc = saw(midi(m));
  const lp = lowpass(300);
  return synth(len, (t) => lp(osc(), 180 + 900 * Math.exp(-14 * t)) * Math.min(1, t * 400) * Math.min(1, (len - t) * 60) * 0.9 + 0.5 * Math.sin(TAU * midi(m) * t) * Math.exp(-3 * t));
}
function chord(notes, len, cutoff) {
  const oscs = notes.flatMap((m) => [saw(midi(m) * 0.997), saw(midi(m) * 1.003)]);
  const lp = lowpass(cutoff);
  return synth(len, (t) => {
    let v = 0;
    for (const o of oscs) v += o();
    const env = Math.min(1, t / 0.04) * Math.min(1, (len - t) / 0.12);
    return lp(v / oscs.length) * env;
  });
}
function pluck(m, len = 0.35, bright = 1) {
  const f = midi(m);
  return synth(len, (t) => (Math.sin(TAU * f * t) + 0.4 * bright * Math.sin(TAU * 2 * f * t) * Math.exp(-14 * t) + 0.15 * bright * Math.sin(TAU * 3 * f * t) * Math.exp(-20 * t)) * Math.exp(-9 * t) * Math.min(1, t * 1500));
}
function bell(m, len = 1.2, decay = 4) {
  const f = midi(m);
  return synth(len, (t) => Math.min(1, t * 600) * Math.exp(-decay * t) * (Math.sin(TAU * f * t) + 0.3 * Math.sin(TAU * f * 2.76 * t) * Math.exp(-7 * t) + 0.12 * Math.sin(TAU * f * 5.4 * t) * Math.exp(-12 * t)));
}
function whoosh(len = 0.5) {
  const lp = lowpass(800);
  return synth(len, (t) => {
    const x = t / len;
    const shape = Math.sin(Math.PI * x) ** 2;
    return lp(noise(), 300 + 2600 * shape) * shape * 1.4;
  });
}
function riser(len) {
  const lp = lowpass(500);
  return synth(len, (t) => {
    const x = t / len;
    return lp(noise(), 200 + 5000 * x * x) * x * x * 0.9;
  });
}
const impact = () => synth(1.6, (t) => 0.9 * Math.sin(TAU * (38 * t + (80 / 10) * (1 - Math.exp(-10 * t)))) * Math.exp(-3.2 * t) + 0.25 * noise() * Math.exp(-9 * t));

// ---- UI sounds ---------------------------------------------------------------
const SFX = {
  click: () => synth(0.05, (t) => (0.5 * Math.sin(TAU * 1700 * t) + 0.25 * noise()) * Math.exp(-120 * t)),
  key: () => {
    const lp = lowpass(2600 + noise() * 500);
    return synth(0.035, (t) => lp(noise()) * Math.exp(-150 * t) * 1.2);
  },
  pop: () => synth(0.16, (t) => Math.sin(TAU * (520 * t + 900 * t * t)) * Math.exp(-22 * t) * Math.min(1, t * 800) * 0.8),
  tick: () => mixAll([[0, pluck(88, 0.5)], [0.06, pluck(93, 0.6)]]),
  theme: (k = 0) => pluck(76 + [0, 4, 7, 12][k % 4], 0.5, 0.6),
  notify: () => mixAll([[0, bell(79, 1, 5)], [0.11, bell(84, 1, 5)]]),
  synced: () => mixAll([[0, bell(84, 1.2)], [0.08, bell(88, 1.2)], [0.16, bell(91, 1.4)]]),
  arrive: () => mixAll([84, 88, 91, 96].map((m, k) => [k * 0.06, bell(m, 1.0, 5)])),
  whoosh: () => whoosh(0.45),
  // The network dropping: a muffled low thud.
  thud: () => {
    const lp = lowpass(400);
    return synth(0.5, (t) => 0.9 * Math.sin(TAU * (48 * t + 30 * (1 - Math.exp(-14 * t)) / 14)) * Math.exp(-7 * t) + 0.5 * lp(noise()) * Math.exp(-20 * t));
  },
};

function mixAll(parts) {
  const len = Math.max(...parts.map(([at, b]) => Math.round(at * SR) + b.length));
  const out = new Float32Array(len);
  for (const [at, b] of parts) {
    const o = Math.round(at * SR);
    for (let i = 0; i < b.length; i += 1) out[o + i] += b[i];
  }
  return out;
}

/** Schroeder reverb on a send bus: four combs into two allpasses. */
function reverb(input, mix = 0.25) {
  const combs = [1557, 1617, 1491, 1422].map((n) => ({ buf: new Float32Array(Math.round(n * SR / 44100)), i: 0, store: 0 }));
  const aps = [556, 441].map((n) => ({ buf: new Float32Array(Math.round(n * SR / 44100)), i: 0 }));
  const out = new Float32Array(input.length);
  for (let n = 0; n < input.length; n += 1) {
    const x = input[n] * 0.015;
    let acc = 0;
    for (const c of combs) {
      const y = c.buf[c.i];
      c.store = y * 0.8 + c.store * 0.2;
      c.buf[c.i] = x + c.store * 0.84;
      c.i = (c.i + 1) % c.buf.length;
      acc += y;
    }
    for (const a of aps) {
      const b = a.buf[a.i];
      a.buf[a.i] = acc + b * 0.5;
      a.i = (a.i + 1) % a.buf.length;
      acc = b - acc * 0.5;
    }
    out[n] = input[n] + acc * mix * 8;
  }
  return out;
}

/**
 * @param events  [{T, type, ...}] in OUTPUT seconds
 * @param duration output length in seconds
 * @param anchor  output time of the drop (bar 0, beat 0)
 * @param endAt   output time the end card lands
 * @param music   false for UI sounds only (a mix to lay in-app music under)
 * @param ending  false for a loop: no final chord, no fade-in at the head
 */
export async function renderScore({ events, duration, anchor, endAt, file, music: withMusic = true, ending = true }) {
  const N = Math.ceil((duration + 0.5) * SR);
  const music = new Float32Array(N);
  const sfx = new Float32Array(N);
  const put = (target, at, samples, gain = 1) => {
    const o = Math.round(at * SR);
    for (let i = 0; i < samples.length; i += 1) {
      const k = o + i;
      if (k >= 0 && k < N) target[k] += samples[i] * gain;
    }
  };

  // vi - IV - I - V in C: Am F C G. Bar = 4 beats.
  const progression = [
    { root: 45, notes: [57, 60, 64, 69] },
    { root: 41, notes: [57, 60, 65, 69] },
    { root: 48, notes: [55, 60, 64, 67] },
    { root: 43, notes: [55, 59, 62, 67] },
  ];
  const bar = BEAT * 4;
  const firstBar = Math.floor((0 - anchor) / bar) - 1;
  const lastBar = Math.ceil((endAt - anchor) / bar);
  const duck = new Float32Array(N).fill(1);

  for (let b = firstBar; b < lastBar; b += 1) {
    const t0 = anchor + b * bar;
    const { root, notes } = progression[((b % 4) + 4) % 4];
    const intro = t0 < anchor - 1e-6;
    if (t0 + bar < 0) continue;
    const barEnd = Math.min(t0 + bar, endAt);
    if (barEnd <= t0) continue;

    // Chords: dark and filtered before the drop, opening up after it.
    put(music, t0, chord(notes, barEnd - t0 + 0.05, intro ? 700 : 2400), intro ? 0.22 : 0.17);
    if (intro) continue;

    for (let k = 0; k < 4; k += 1) {
      const at = t0 + k * BEAT;
      if (at >= endAt) break;
      put(music, at, kick(), 0.75);
      // Side-chain: everything but the kick ducks on each beat.
      for (let i = 0; i < 0.3 * SR; i += 1) {
        const n = Math.round(at * SR) + i;
        if (n >= 0 && n < N) duck[n] = Math.min(duck[n], 1 - 0.55 * Math.exp(-i / SR * 11));
      }
      if (k % 2 === 1) put(music, at, clap(), 0.32);
      put(music, at + BEAT / 2, hat(), 0.12);
      put(music, at + BEAT / 2, bassNote(root, BEAT / 2 - 0.02), 0.32);
      put(music, at + BEAT / 4, hat(), 0.04);
      put(music, at + (3 * BEAT) / 4, hat(), 0.05);
    }
    // Plucked arpeggio, an octave up.
    const pattern = [0, 2, 1, 3, 2, 1, 3, 2];
    for (let k = 0; k < 8; k += 1) {
      const at = t0 + k * (BEAT / 2);
      if (at < endAt) put(music, at, pluck(notes[pattern[k]] + 12, 0.3, 0.8), 0.07);
    }
  }
  // Build-up into the drop, then the hit.
  const riseLen = Math.min(anchor, 2 * BEAT * 2);
  if (riseLen > 0.3) put(music, anchor - riseLen, riser(riseLen), 0.1);
  put(music, anchor, impact(), 0.5);

  for (let i = 0; i < N; i += 1) music[i] *= duck[i];

  if (ending) {
    // End card: one big final chord that rings out.
    put(music, endAt, kick(1.2), 0.9);
    put(music, endAt, impact(), 0.5);
    put(music, endAt, chord([45, 57, 60, 64, 69, 72], 3.2, 1800).map((v, i) => v * Math.exp(-i / SR * 0.9)), 0.3);
    put(music, endAt + 0.05, mixAll([[0, bell(81, 2, 2)], [0.09, bell(84, 2, 2)], [0.18, bell(88, 2.2, 2)]]), 0.12);
    // Fade the bed in from silence at the head.
    for (let i = 0; i < Math.min(N, 0.6 * SR); i += 1) music[i] *= i / (0.6 * SR);
  }
  if (!withMusic) music.fill(0);

  const GAIN = { click: 0.35, key: 0.18, pop: 0.3, tick: 0.28, theme: 0.22, notify: 0.3, synced: 0.3, arrive: 0.26, whoosh: 0.22, thud: 0.4 };
  let themeCount = 0;
  for (const e of events) {
    const make = SFX[e.type];
    if (!make) continue;
    const sample = e.type === 'theme' ? make(themeCount++) : make();
    put(sfx, e.T - (e.type === 'whoosh' ? 0.12 : 0), sample, GAIN[e.type] * (e.gain ?? 1));
  }

  const wet = reverb(Float32Array.from(music, (v, i) => v * 0.55 + sfx[i] * 0.6), 0.18);
  const mix = new Float32Array(N);
  for (let i = 0; i < N; i += 1) mix[i] = 0.42 * music[i] + sfx[i] + 0.35 * (wet[i] - (music[i] * 0.55 + sfx[i] * 0.6));
  // Soft clip, then normalise; ffmpeg's loudnorm sets the final level.
  let peak = 0;
  for (let i = 0; i < N; i += 1) { mix[i] = Math.tanh(mix[i] * 1.2); peak = Math.max(peak, Math.abs(mix[i])); }
  const pcm = Buffer.alloc(N * 4);
  for (let i = 0; i < N; i += 1) {
    const v = Math.round((mix[i] / peak) * 0.9 * 32767);
    pcm.writeInt16LE(v, i * 4);
    pcm.writeInt16LE(v, i * 4 + 2);
  }
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(2, 22);
  h.writeUInt32LE(SR, 24); h.writeUInt32LE(SR * 4, 28); h.writeUInt16LE(4, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
  await fsp.writeFile(file, Buffer.concat([h, pcm]));
}
