import { chromium } from 'playwright-core';
import { createServer } from 'node:http';
import { promises as fsp, createReadStream } from 'node:fs';
import { spawn } from 'node:child_process';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import { renderScore } from './score.mjs';

/*
 * Cuts a reel-record.mjs take into the Instagram Reel.
 *
 *   node scripts/promo/reel-compose.mjs <take dir> <out dir> [--check]
 *
 * Two device windows stacked in a 1080x1920 frame, each with its own spring
 * camera. Scenes are re-ordered (setup was recorded first, it plays third) and
 * each is fitted to its slot on a 120 BPM grid. The last half second dissolves
 * into the exact first frame, so the Reel loops.
 *
 * Writes gitpad-reel-full-mix.mp4, gitpad-reel-sfx-only.mp4,
 * gitpad-reel-cover.png and safe-zone check frames. --check prints the
 * framing/safe-zone report and the scene timing, and renders nothing.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const [takeDir, outDir] = args.filter((a) => !a.startsWith('--'));
const CHECK = args.includes('--check');
const take = JSON.parse(await fsp.readFile(path.join(takeDir, 'take.json'), 'utf8'));
const FPS = 30;
const W = 1080;
const H = 1920;

// ---- layout: everything key stays inside Instagram's safe area --------------------
const SAFE = { x0: 60, x1: 960, y0: 260, y1: 1500 };
const CAPTION = { cx: (SAFE.x0 + SAFE.x1) / 2, cy: 368, font: 68, maxW: 880 };
const PANES = {
  split: {
    top: { x: 60, y: 480, w: 900, h: 485 },
    bottom: { x: 60, y: 1005, w: 900, h: 485 },
  },
  solo: {
    top: { x: 60, y: 480, w: 900, h: 1010 },
  },
};
const SCENES = [
  // The hook runs fast and fixed, so the line lands well inside 1.5 s; the
  // close-up absorbs whatever time that leaves, keeping every later cut on the beat.
  { name: 'hook', speed: 1.7, wait: 0.07, layout: 'split' },
  { name: 'zoom', endAt: 5.0, layout: 'split', dim: 'top', captionAt: 2.0 },
  { name: 'setup', target: 4.0, layout: 'solo' },
  { name: 'conflict', target: 6.0, layout: 'split' },
  { name: 'offline', target: 4.0, layout: 'split' },
  { name: 'loop', target: 3.0, layout: 'split' },
];
const LOOP_FADE = 0.5;

// ---- 1. the edit list ----------------------------------------------------------------
const ev = take.events;
const cuts = [];
{
  let depth = 0;
  let start;
  for (const e of ev) {
    if (e.type === 'cut-start' && depth++ === 0) start = e.t;
    if (e.type === 'cut-end' && --depth === 0) cuts.push([start, e.t]);
  }
}
const paceAt = (t) => ev.filter((e) => e.type === 'pace' && e.t <= t).at(-1)?.speed ?? 1;

const segments = [];
let T = 0;
for (const scene of SCENES) {
  const startIdx = ev.findIndex((e) => e.type === 'scene' && e.name === scene.name);
  if (startIdx < 0) throw new Error(`take has no scene ${scene.name}`);
  const t0 = ev[startIdx].t;
  const t1 = ev.slice(startIdx).find((e) => e.type === 'scene-end').t;
  // Split [t0, t1] at pace marks, then drop what falls inside cuts.
  const marks = [t0, ...ev.filter((e) => e.type === 'pace' && e.t > t0 && e.t < t1).map((e) => e.t), t1];
  const pieces = [];
  for (let i = 0; i + 1 < marks.length; i += 1) {
    let parts = [[marks[i], marks[i + 1]]];
    for (const [c0, c1] of cuts) {
      parts = parts.flatMap(([a, b]) => (c1 <= a || c0 >= b ? [[a, b]] : [[a, Math.min(b, c0)], [Math.max(a, c1), b]].filter(([x, y]) => y - x > 0.01)));
    }
    for (const [a, b] of parts) pieces.push({ t0: a, t1: b, wait: paceAt(a + 1e-6) !== 1 });
  }
  const action = pieces.filter((p) => !p.wait).reduce((s, p) => s + p.t1 - p.t0, 0);
  const waits = pieces.filter((p) => p.wait);
  // A wait shows briefly however long it really took; the action fills the rest.
  const waitOut = (p) => scene.wait ?? Math.min(0.3, Math.max(0.12, (p.t1 - p.t0) / 40));
  const waitTotal = waits.reduce((s, p) => s + waitOut(p), 0);
  const target = scene.endAt !== undefined ? scene.endAt - T : scene.target;
  const actionSpeed = scene.speed ?? action / (target - waitTotal);
  scene.actionSpeed = actionSpeed;
  for (const p of pieces) {
    const out = p.wait ? waitOut(p) : (p.t1 - p.t0) / actionSpeed;
    segments.push({ ...p, scene, T0: T, T1: T + out, speed: (p.t1 - p.t0) / out });
    T += out;
  }
  scene.T0 = segments.find((s) => s.scene === scene).T0;
  scene.T1 = T;
}
const DURATION = T;
const segAtOut = (T) => segments.find((s) => T >= s.T0 && T < s.T1) ?? segments.at(-1);
const toRaw = (T) => {
  const s = segAtOut(T);
  return s.t0 + (Math.min(T, s.T1) - s.T0) * s.speed;
};
/** Raw time to output time; undefined when that moment was cut. */
const toOut = (t) => {
  const s = segments.find((s) => t >= s.t0 && t <= s.t1);
  return s && s.T0 + (t - s.t0) / s.speed;
};
const sceneAtOut = (T) => SCENES.find((s) => T >= s.T0 && T < s.T1) ?? SCENES.at(-1);

// ---- 2. cameras --------------------------------------------------------------------------
const VIEW = take.viewports;
/** Paragraph boxes span the whole column; the text in them is short and left-aligned. */
const isColumn = (box) => box && box.width > 380 && box.x > 60 && box.x < 120;
const trim = (box) => (isColumn(box) ? { ...box, width: 300 } : box);
const focusAt = (win, t) => ev.filter((e) => e.type === 'focus' && e.win === win && e.t <= t).at(-1);

function cropFor(win, pane, f) {
  const [vw, vh] = VIEW[win];
  const sMin = Math.max(pane.w / vw, pane.h / vh);
  const box = trim(f?.box) ?? { x: 0, y: 0, width: vw, height: vh };
  // Text lines get a tight frame: the pane is small and the text must read on a phone.
  const pad = isColumn(f?.box) ? 12 : f?.pad ?? 24;
  let s = Math.min(pane.w / (box.width + 2 * pad), pane.h / (box.height + 2 * pad), 3);
  s = Math.max(sMin, s);
  const cw = pane.w / s;
  const ch = pane.h / s;
  const cx = Math.min(Math.max(box.x + box.width / 2, cw / 2), vw - cw / 2);
  const cy = Math.min(Math.max(box.y + box.height / 2, ch / 2), vh - ch / 2);
  return { cx, cy, s };
}

const frameCount = Math.round(DURATION * FPS);
const cams = { top: [], bottom: [] };
for (const win of ['top', 'bottom']) {
  let cur;
  let vel = { cx: 0, cy: 0, ls: 0 };
  let lastScene;
  for (let k = 0; k < frameCount; k += 1) {
    const T = k / FPS;
    const scene = sceneAtOut(T);
    const pane = PANES[scene.layout][win];
    if (!pane) {
      cams[win].push(null);
      lastScene = scene;
      continue;
    }
    const goal = cropFor(win, pane, focusAt(win, toRaw(T)));
    const g = { cx: goal.cx, cy: goal.cy, ls: Math.log(goal.s) };
    // A scene change is a cut: the camera starts framed, not flying in.
    if (!cur || scene !== lastScene) {
      cur = { ...g };
      vel = { cx: 0, cy: 0, ls: 0 };
    }
    const w = 9;
    for (const key of ['cx', 'cy', 'ls']) {
      vel[key] += (w * w * (g[key] - cur[key]) - 2 * w * vel[key]) / FPS;
      cur[key] += vel[key] / FPS;
    }
    cams[win].push({ cx: cur.cx, cy: cur.cy, s: Math.exp(cur.ls), pane });
    lastScene = scene;
  }
}

// ---- 3. what's on screen when --------------------------------------------------------------
const out = ev.map((e) => ({ ...e, T: toOut(e.t) })).filter((e) => e.T !== undefined);
// A scene may hold its caption back, so the previous one stays up long enough to read.
const captions = out
  .filter((e) => e.type === 'caption')
  .map(({ T, text, logo }) => {
    const scene = sceneAtOut(T + 1e-6);
    return { T: scene.captionAt !== undefined && Math.abs(T - scene.T0) < 0.05 ? scene.captionAt : T, text, logo };
  });
const highlights = out.filter((e) => e.type === 'highlight').map(({ T, win, box }) => ({ T, win, box }));
const frameOf = (win, t) => {
  const list = take.frames[win] ?? [];
  let lo = 0;
  let hi = list.length - 1;
  if (hi < 0 || list[0].t > t) return null;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (list[mid].t <= t) lo = mid;
    else hi = mid - 1;
  }
  return `/${win}/${path.basename(list[lo].file)}`;
};

// ---- 4. checks ------------------------------------------------------------------------------
const report = [];
for (const s of SCENES) report.push(`${s.name.padEnd(9)} ${s.T0.toFixed(2)}-${s.T1.toFixed(2)} s  action x${s.actionSpeed.toFixed(2)}`);
const arrive = out.find((e) => e.type === 'arrive');
report.push(`line lands on the Desktop at ${arrive.T.toFixed(2)} s (must be < 1.5)`);
report.push(`length ${DURATION.toFixed(2)} s (must be 20-25)`);
for (const [layout, panes] of Object.entries(PANES)) {
  for (const [win, p] of Object.entries(panes)) {
    const ok = p.x >= SAFE.x0 && p.x + p.w <= SAFE.x1 && p.y >= SAFE.y0 && p.y + p.h <= SAFE.y1;
    report.push(`pane ${layout}/${win} ${ok ? 'inside' : 'OUTSIDE'} the safe area`);
  }
}
// Smallest note text on screen per scene: VS Code's editor text is 16 CSS px.
for (const s of SCENES) {
  const ks = [...Array(frameCount).keys()].filter((k) => k / FPS >= s.T0 && k / FPS < s.T1);
  const scales = ks.flatMap((k) => ['top', 'bottom'].map((w) => cams[w][k]?.s).filter(Boolean));
  report.push(`${s.name.padEnd(9)} note text ${Math.round(16 * Math.min(...scales))}-${Math.round(16 * Math.max(...scales))} px on canvas`);
}
console.log(report.join('\n'));
if (CHECK) process.exit(0);

// ---- 5. draw -----------------------------------------------------------------------------------
await fsp.mkdir(outDir, { recursive: true });
const server = createServer((req, res) => {
  const url = decodeURIComponent(req.url.split('?')[0]);
  const [, root, name] = url.split('/');
  const file =
    url === '/' ? path.join(HERE, 'reel-canvas.html')
    : url === '/icon.png' ? path.join(HERE, '..', '..', 'icon.png')
    : root === 'top' || root === 'bottom' ? path.join(takeDir, `frames-${root}`, name)
    : null;
  if (!file) return res.writeHead(404).end();
  res.writeHead(200, { 'content-type': file.endsWith('.html') ? 'text/html' : file.endsWith('.png') ? 'image/png' : 'image/jpeg' });
  createReadStream(file).on('error', () => res.end()).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const browser = await chromium.launch({ executablePath: process.env.PROMO_BROWSER ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true });
const page = await browser.newPage({ viewport: { width: W, height: H } });
await page.goto(`http://127.0.0.1:${server.address().port}/`);
await page.evaluate((cfg) => window.setup(cfg), { W, H, SAFE, CAPTION, captions, highlights, views: VIEW, duration: DURATION, loopFade: LOOP_FADE, labels: { top: 'Laptop', bottom: 'Desktop' } });

const stateAt = (k) => {
  const T = k / FPS;
  const t = toRaw(T);
  const scene = sceneAtOut(T);
  return {
    T,
    scene: scene.name,
    dim: scene.dim ?? null,
    panes: Object.fromEntries(['top', 'bottom'].map((w) => [w, cams[w][k] && { src: frameOf(w, t), cam: cams[w][k] }])),
  };
};
// Frame 0, kept for the loop dissolve.
await page.evaluate((s) => window.keepAsFirst(s), stateAt(0));

const sfx = [];
for (const e of out) {
  const speed = segAtOut(e.T).speed;
  if (e.type === 'key' && speed > 1.6) continue;
  if (['click', 'key', 'arrive', 'synced', 'notify'].includes(e.type)) sfx.push({ T: e.T, type: e.type });
  if (e.type === 'offline') sfx.push({ T: e.T, type: 'thud' });
}
for (const c of captions) if (c.text && c.T > 0.05) sfx.push({ T: c.T, type: 'pop' });
sfx.push({ T: SCENES.find((s) => s.name === 'zoom').T0, type: 'whoosh' });
// A chime just before the loop point, leading into the next pass.
sfx.push({ T: DURATION - 0.45, type: 'arrive', gain: 0.7 });

const mixes = [
  { name: 'full-mix', music: true, loud: 'loudnorm=I=-14:TP=-1.5:LRA=9' },
  { name: 'sfx-only', music: false, loud: 'loudnorm=I=-16:TP=-3:LRA=11' },
];
for (const m of mixes) {
  m.wav = path.join(outDir, `score-${m.name}.wav`);
  await renderScore({ events: sfx, duration: DURATION, anchor: 0, endAt: DURATION, file: m.wav, music: m.music, ending: false });
}

// Video once (silent), then mux each mix onto it.
const silent = path.join(outDir, 'reel-video.mp4');
const ff = spawn('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'image2pipe', '-framerate', String(FPS), '-c:v', 'mjpeg', '-i', '-',
  '-c:v', 'libx264', '-preset', 'slow', '-crf', '16', '-pix_fmt', 'yuv420p', '-profile:v', 'high', '-r', String(FPS), silent], { stdio: ['pipe', 'inherit', 'inherit'] });
const done = new Promise((r, j) => ff.on('close', (c) => (c === 0 ? r() : j(new Error(`ffmpeg ${c}`)))));
const checkAt = new Map(SCENES.map((s) => [Math.round(((s.T0 + s.T1) / 2) * FPS), s.name]));
checkAt.set(0, 'first');
checkAt.set(frameCount - 1, 'last');
for (let k = 0; k < frameCount; k += 1) {
  const st = stateAt(k);
  const jpeg = await page.evaluate((s) => window.draw(s), st);
  if (!ff.stdin.write(Buffer.from(jpeg, 'base64'))) await new Promise((r) => ff.stdin.once('drain', r));
  if (checkAt.has(k)) {
    const png = await page.evaluate(() => window.snapshot({ overlay: true }));
    await fsp.writeFile(path.join(outDir, `check-${String(k).padStart(3, '0')}-${checkAt.get(k)}.png`), Buffer.from(png, 'base64'));
  }
  if (k === Math.round((arrive.T + 0.35) * FPS)) {
    // The cover: the moment the line has landed on both devices.
    await page.evaluate((s) => window.draw(s), st);
    const cover = await page.evaluate(() => window.cover());
    await fsp.writeFile(path.join(outDir, 'gitpad-reel-cover.png'), Buffer.from(cover, 'base64'));
  }
}
ff.stdin.end();
await done;

for (const m of mixes) {
  const file = path.join(outDir, `gitpad-reel-${m.name}.mp4`);
  await new Promise((r, j) => spawn('ffmpeg', ['-y', '-loglevel', 'error', '-i', silent, '-i', m.wav, '-c:v', 'copy', '-af', m.loud, '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-shortest', '-movflags', '+faststart', file], { stdio: 'inherit' }).on('close', (c) => (c === 0 ? r() : j(new Error(`mux ${c}`)))));
  console.log(`wrote ${file}`);
}
await browser.close();
server.close();
