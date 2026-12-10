import { chromium } from 'playwright-core';
import { createServer } from 'node:http';
import { promises as fsp, createReadStream } from 'node:fs';
import { spawn } from 'node:child_process';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import { BEAT, renderScore } from './score.mjs';

/*
 * Turns a raw take into finished videos.
 *
 *   node scripts/promo/compose.mjs <take dir> <out dir> [landscape,square,vertical]
 *
 * 1. Retimes the take: action plays near real time, waits are squeezed.
 * 2. Snaps captions and camera moves to the music's beat grid.
 * 3. Simulates a spring camera that follows each logged focus box.
 * 4. Draws every output frame in a headless Edge canvas (the window framed on
 *    a background, rounded and shadowed; captions; end card) and pipes the
 *    frames to ffmpeg with the synthesized score.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const [takeDir, outDir, formatArg = 'landscape,square,vertical'] = process.argv.slice(2);
const take = JSON.parse(await fsp.readFile(path.join(takeDir, 'take.json'), 'utf8'));
const FPS = 60;
const BASE = 1.2;
const END_CARD = 4.2;

// ---- 1. retime ------------------------------------------------------------------
const ev = take.events;
const tStart = ev.find((e) => e.type === 'start').t;
const tEndScene = ev.find((e) => e.type === 'scene' && e.name === 'end').t;

/** Segments of raw time with one playback speed each. */
const cuts = [];
{
  const marks = ev.filter((e) => e.type === 'pace' && e.t > tStart && e.t < tEndScene);
  let t = tStart;
  let pace = 1;
  for (const m of [...marks, { t: tEndScene, speed: 1 }]) {
    if (m.t > t) {
      const dur = m.t - t;
      // A squeezed wait never lasts more than ~0.4 s on screen, however long it took.
      const speed = pace === 1 ? BASE : Math.max(6, dur / 0.4);
      cuts.push({ t0: t, t1: m.t, speed });
    }
    t = m.t;
    pace = m.speed;
  }
  cuts.push({ t0: tEndScene, t1: tEndScene + END_CARD, speed: 1 });
  let T = 0;
  for (const c of cuts) {
    c.T0 = T;
    T += (c.t1 - c.t0) / c.speed;
    c.T1 = T;
  }
}
const duration = cuts.at(-1).T1;
const toOut = (t) => {
  const c = cuts.find((c) => t >= c.t0 && t < c.t1) ?? (t < tStart ? cuts[0] : cuts.at(-1));
  return c.T0 + (Math.min(Math.max(t, c.t0), c.t1) - c.t0) / c.speed;
};
const toRaw = (T) => {
  const c = cuts.find((c) => T >= c.T0 && T < c.T1) ?? cuts.at(-1);
  return c.t0 + (Math.min(T, c.T1) - c.T0) * c.speed;
};
const speedAtOut = (T) => (cuts.find((c) => T >= c.T0 && T < c.T1) ?? cuts.at(-1)).speed;

// ---- 2. beat grid ------------------------------------------------------------------
const reveal = ev.find((e) => e.type === 'scene' && e.name === 'reveal');
const anchor = toOut(reveal.t);
const endAt = toOut(tEndScene);
const snap = (T, step = BEAT / 2) => anchor + Math.round((T - anchor) / step) * step;

const out = ev.map((e) => ({ ...e, T: toOut(e.t) }));
const captions = out.filter((e) => e.type === 'caption').map((e) => ({ ...e, T: e.T < anchor ? e.T : snap(e.T) }));
const sceneAt = (t) => ev.filter((e) => e.type === 'scene' && e.t <= t).at(-1)?.name;
const focuses = out.filter((e) => e.type === 'focus').map((e) => ({ ...e, scene: sceneAt(e.t), T: e.T < anchor ? e.T : snap(e.T) }));

// ---- 3. layouts and camera ---------------------------------------------------------
const [VW, VH] = take.viewport;
const LAYOUTS = {
  landscape: { w: 1920, h: 1080, win: { x: 170, y: 150, w: 1580 }, font: 46, maxZoom: 2.0, top: 150 },
  square: { w: 1080, h: 1080, win: { x: 40, y: 300, w: 1000 }, font: 50, maxZoom: 2.3, top: 300, footer: true },
  // A whole VS Code window is too small to read on a phone: the vertical cut
  // never shows less than ~60% of it, except for the reveal and the end card.
  vertical: { w: 1080, h: 1920, win: { x: 20, y: 620, w: 1040 }, font: 58, maxZoom: 2.6, minZoom: 1.6, fullZoom: 1.55, top: 620, footer: true },
};

function planCamera(L) {
  const win = { ...L.win, h: L.win.w * (VH / VW) };
  const s = win.w / VW;
  const full = { cx: L.w / 2, cy: L.h / 2, z: 1 };
  const target = (f) => {
    if (!f.box) {
      if (!L.fullZoom || f.scene === 'reveal' || f.scene === 'end') return full;
      return { cx: win.x + win.w * 0.55, cy: win.y + win.h / 2, z: L.fullZoom };
    }
    const pad = f.pad ?? 40;
    const bx = win.x + (f.box.x - pad) * s;
    const by = win.y + (f.box.y - pad) * s;
    const bw = (f.box.width + 2 * pad) * s;
    const bh = (f.box.height + 2 * pad) * s;
    // Leave room for the caption band at the top of the frame.
    const usableH = L.h - L.font * 3.2;
    let z = Math.min(f.zoom ?? 2, L.maxZoom, L.w / bw, usableH / bh);
    z = Math.max(L.minZoom ?? 1, z);
    let cx = bx + bw / 2;
    let cy = by + bh / 2 - (L.font * 1.6) / z;
    // Keep the view on the window (a sliver of background at most).
    const clamp = (c, viewSize, lo, hi) => (hi - lo <= viewSize ? (lo + hi) / 2 : Math.min(Math.max(c, lo + viewSize / 2), hi - viewSize / 2));
    const m = 24;
    cx = clamp(cx, L.w / z, win.x - m, win.x + win.w + m);
    cy = clamp(cy, L.h / z, Math.min(win.y - m, 0), Math.max(win.y + win.h + m, L.h));
    return { cx, cy, z };
  };
  const frames = [];
  const n = Math.ceil(duration * FPS);
  let cur = null;
  let vel = { cx: 0, cy: 0, lz: 0 };
  let fi = -1;
  const w = 8.5; // spring stiffness: settles in about half a second
  const dt = 1 / FPS;
  for (let k = 0; k < n; k += 1) {
    const T = k / FPS;
    while (fi + 1 < focuses.length && focuses[fi + 1].T <= T) fi += 1;
    const tgt = fi >= 0 ? target(focuses[fi]) : full;
    const goal = { cx: tgt.cx, cy: tgt.cy, lz: Math.log(tgt.z) };
    if (!cur) cur = { ...goal };
    for (const key of ['cx', 'cy', 'lz']) {
      const a = w * w * (goal[key] - cur[key]) - 2 * w * vel[key];
      vel[key] += a * dt;
      cur[key] += vel[key] * dt;
    }
    frames.push({ cx: cur.cx, cy: cur.cy, z: Math.exp(cur.lz) });
  }
  return { frames, win };
}

/** Whooshes for camera moves big enough to feel like a cut. */
function cameraSounds(L) {
  const sounds = [];
  let last = null;
  const s = L.win.w / VW;
  for (const f of focuses) {
    const z = f.box ? Math.min(f.zoom ?? 2, L.maxZoom) : 1;
    const c = f.box ? { x: f.box.x + f.box.width / 2, y: f.box.y + f.box.height / 2 } : { x: VW / 2, y: VH / 2 };
    if (last) {
      const dz = Math.abs(Math.log(z / last.z));
      const dist = Math.hypot(c.x - last.c.x, c.y - last.c.y) * s;
      if (dz > 0.35 || dist > 380) sounds.push({ T: f.T, type: 'whoosh' });
    }
    last = { z, c };
  }
  return sounds;
}

await fsp.mkdir(outDir, { recursive: true });
await fsp.writeFile(path.join(outDir, 'timeline.txt'), out.filter((e) => !['key', 'click', 'pace'].includes(e.type)).map((e) => `${e.T.toFixed(2)}  ${e.type} ${e.name ?? e.text ?? e.theme ?? ''}`).join('\n'));

// ---- 4. draw --------------------------------------------------------------------------
const formats = formatArg.split(',');

// The canvas must load frames over http: file:// images taint it.
const server = createServer((req, res) => {
  const url = decodeURIComponent(req.url.split('?')[0]);
  const file = url === '/' ? path.join(HERE, 'canvas.html') : url.startsWith('/frames/') ? path.join(takeDir, url) : url === '/icon.png' ? path.join(HERE, '..', '..', 'icon.png') : null;
  if (!file) return res.writeHead(404).end();
  res.writeHead(200, { 'content-type': file.endsWith('.html') ? 'text/html' : file.endsWith('.png') ? 'image/png' : 'image/jpeg', 'cache-control': 'max-age=3600' });
  createReadStream(file).on('error', () => res.end()).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const edge = process.env.PROMO_BROWSER ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const browser = await chromium.launch({ executablePath: edge, headless: true });

const frameName = (f) => `/frames/${path.basename(f.file)}`;
const rawFrames = take.frames.map((f) => ({ t: f.t, src: frameName(f) }));
const sourceAt = (t) => {
  let lo = 0, hi = rawFrames.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (rawFrames[mid].t <= t) lo = mid; else hi = mid - 1;
  }
  return lo;
};

const sfxEvents = [];
for (const e of out) {
  if (e.T > endAt + 0.01) continue;
  if (e.type === 'key' && speedAtOut(e.T) > 2) continue;
  if (['click', 'key', 'tick', 'theme', 'notify', 'synced', 'arrive'].includes(e.type)) sfxEvents.push({ T: e.T, type: e.type });
}
for (const c of captions) if (c.text) sfxEvents.push({ T: c.T, type: 'pop' });

for (const format of formats) {
  const L = LAYOUTS[format];
  const { frames: cam, win } = planCamera(L);
  const wav = path.join(outDir, `score-${format}.wav`);
  await renderScore({ events: [...sfxEvents, ...cameraSounds(L)], duration, anchor, endAt, file: wav });

  const page = await browser.newPage({ viewport: { width: L.w, height: L.h } });
  await page.goto(base);
  await page.evaluate((cfg) => window.setup(cfg), { L, win, captions: captions.map(({ T, text, style, keys }) => ({ T, text, style, keys })), endAt, duration, owner: take.owner });

  const file = path.join(outDir, `gitpad-${format}.mp4`);
  const ff = spawn('ffmpeg', [
    '-y', '-loglevel', 'error',
    '-f', 'image2pipe', '-framerate', String(FPS), '-c:v', 'mjpeg', '-i', '-',
    '-i', wav,
    '-c:v', 'libx264', '-preset', 'slow', '-crf', '17', '-pix_fmt', 'yuv420p', '-profile:v', 'high', '-r', String(FPS),
    '-movflags', '+faststart',
    '-af', 'loudnorm=I=-14:TP=-1.5:LRA=9',
    '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-shortest', file,
  ], { stdio: ['pipe', 'inherit', 'inherit'] });
  const done = new Promise((r, j) => ff.on('close', (code) => (code === 0 ? r() : j(new Error(`ffmpeg ${code}`)))));

  const started = Date.now();
  for (let k = 0; k < cam.length; k += 1) {
    const T = k / FPS;
    const idx = sourceAt(toRaw(T));
    const ahead = [sourceAt(toRaw(T + 0.25)), sourceAt(toRaw(T + 0.5))].map((i) => rawFrames[i].src);
    const jpeg = await page.evaluate(({ state, ahead }) => window.draw(state, ahead), {
      state: { T, src: rawFrames[idx].src, cam: cam[k] },
      ahead,
    });
    if (!ff.stdin.write(Buffer.from(jpeg, 'base64'))) await new Promise((r) => ff.stdin.once('drain', r));
    if (k % 300 === 0) console.log(`${format}: ${k}/${cam.length} frames, ${((Date.now() - started) / 1000).toFixed(0)} s`);
  }
  ff.stdin.end();
  await done;
  await page.close();
  console.log(`wrote ${file} (${duration.toFixed(1)} s)`);
}

await browser.close();
server.close();
