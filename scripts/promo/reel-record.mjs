import { promises as fsp } from 'node:fs';
import * as path from 'node:path';
import * as net from 'node:net';
import * as http from 'node:http';
import { execFileSync } from 'node:child_process';

import { command, launch, webviewFrame } from './launch.mjs';
import { installStage, makeDirector } from './stage.mjs';

/*
 * Records the raw take for the Instagram Reel: two real VS Code windows, a
 * "Laptop" and a "Desktop", syncing one private GitHub repository for real.
 *
 *   node scripts/promo/reel-record.mjs <empty folder> <new repo name>
 *
 * Writes per-window frames and one event log (take.json); reel-compose.mjs
 * cuts it into the Reel. Scenes are recorded in the order sync needs (setup
 * first) and reordered in the cut.
 *
 * "Offline" is a real network cut: the Laptop's git and gh go through a local
 * proxy that this script stops and restarts.
 */

const [dir, REPO_NAME = 'gitpad-reel-notes'] = process.argv.slice(2);
const OWNER = execFileSync('gh', ['api', 'user', '--jq', '.login']).toString().trim();

const stamp = '2026-12-01T09:00:00.000Z';
const note = (body) => `---\ncreated: ${stamp}\nupdated: ${stamp}\n---\n\n${body}`;
const TRIP = 'Trip to Lisbon';

// ---- the Laptop's network: a CONNECT proxy we can pull the plug on ------------
function startProxy() {
  const sockets = new Set();
  const server = http.createServer((req, res) => res.writeHead(405).end());
  server.on('connect', (req, client, head) => {
    const [host, port] = req.url.split(':');
    const upstream = net.connect(Number(port) || 443, host, () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    for (const s of [client, upstream]) {
      sockets.add(s);
      s.on('close', () => sockets.delete(s));
      s.on('error', () => s.destroy());
    }
  });
  let port;
  return {
    async up() {
      await new Promise((r) => server.listen(port ?? 0, '127.0.0.1', r));
      port = server.address().port;
      return port;
    },
    async down() {
      for (const s of sockets) s.destroy();
      await new Promise((r) => server.close(r));
    },
    get url() {
      return `http://127.0.0.1:${port}`;
    },
  };
}

// ---- windows ---------------------------------------------------------------------
const FLAGS = [
  // 2x pixels so the cut can crop in and stay sharp.
  '--force-device-scale-factor=2',
  // The two windows overlap on screen; a covered window must keep painting.
  '--disable-features=CalculateNativeWinOcclusion',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
];
const SETTINGS = {
  'workbench.activityBar.location': 'hidden',
  'workbench.editor.showTabs': 'none',
  'workbench.statusBar.visible': false,
  'workbench.layoutControl.enabled': false,
  'editor.minimap.enabled': false,
  'breadcrumbs.enabled': false,
  'window.zoomLevel': 0,
  'gitpad.sync.idleDelayMs': 1000,
};

const events = [];
const frames = {};
const viewports = {};
const writes = [];

async function openWindow(name, vault, { position, env = {}, settings = {} }) {
  const w = await launch({ dir, vault, name, size: [540, 520], position, extraArgs: FLAGS, extraEnv: env, settings: { ...SETTINGS, ...settings } });
  await w.page.waitForTimeout(3000);
  // VS Code can resize a new window after launch; both devices must match.
  for (let i = 0; i < 10; i += 1) {
    const [vw, vh] = await w.page.evaluate(() => [innerWidth, innerHeight]);
    if (Math.abs(vw - 540) <= 2 && Math.abs(vh - 520) <= 2) break;
    await w.app.evaluate(({ BrowserWindow }, position) => {
      const win = BrowserWindow.getAllWindows()[0];
      win.setContentSize(540, 520);
      win.setPosition(position[0], position[1]);
    }, position);
    await w.page.waitForTimeout(500);
  }
  await command(w.page, 'View: Show GitPad');
  w.sidebar = await webviewFrame(w.page, '.tree');
  await w.sidebar.locator('.row__name', { hasText: TRIP }).first().click();
  w.editor = await webviewFrame(w.page, '.ProseMirror p:has-text("tram")');
  await installStage(w.page);
  w.d = makeDirector(w.page, { events, win: name });
  w.name = name;
  frames[name] = [];
  const frameDir = path.join(dir, `frames-${name}`);
  await fsp.mkdir(frameDir, { recursive: true });
  w.cdp = await w.page.context().newCDPSession(w.page);
  w.cdp.on('Page.screencastFrame', ({ data, metadata, sessionId }) => {
    const file = path.join(frameDir, `f${String(frames[name].length).padStart(6, '0')}.jpg`);
    frames[name].push({ file: file.split(path.sep).join('/'), t: metadata.timestamp });
    writes.push(fsp.writeFile(file, Buffer.from(data, 'base64')));
    w.cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
  });
  await w.cdp.send('Page.startScreencast', { format: 'jpeg', quality: 92, maxWidth: 1080, maxHeight: 1040 });
  return w;
}

const para = (w, text) => w.editor.locator('.ProseMirror p', { hasText: text }).first();
const toast = (w, text) => w.page.locator(`.notifications-toasts .notification-toast:has-text("${text}")`).first();
const quickRow = (w, text) => w.page.locator(`.quick-input-widget .monaco-list-row:has-text("${text}")`).first();
const footer = async (w) => (await w.sidebar.textContent('.sync-footer').catch(() => '')).trim();
/** Committed and pushed: nothing local that the remote doesn't have. */
const gitClean = async (vault) => {
  const status = execFileSync('git', ['-C', vault, 'status', '--porcelain', '--branch']).toString();
  return !/ahead|\n [MADR?]|\n[MADR?]/.test(status) && status.split('\n').filter(Boolean).length === 1;
};
const noteText = async (w) => (await w.editor.locator('.ProseMirror').textContent()).trim();
async function until(predicate, label, timeout = 120_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await predicate().catch(() => false)) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out: ${label}`);
}
/** Lines of a note as one box, for framing. */
async function linesBox(w, from, to) {
  const a = await para(w, from).boundingBox();
  const b = await para(w, to).boundingBox();
  return { x: a.x, y: a.y, width: Math.max(a.width, b.width), height: b.y + b.height - a.y };
}
/**
 * "GitPad: Sync Now" from the command palette, inside a cut so the palette
 * never shows. Waiting for the 30 s poll works too, but makes takes long and
 * flaky; this is the same sync a user starts from the footer.
 */
async function syncNow(w) {
  top.d.mark('cut-start');
  await command(w.page, 'GitPad: Sync Now');
  await w.page.waitForTimeout(400);
  top.d.mark('cut-end');
}
async function sidebarShown(w, shown) {
  await command(w.page, shown ? 'View: Show GitPad' : 'View: Close Primary Side Bar');
  await w.page.waitForTimeout(500);
  // Reopening the side bar recreates its webview: the old frame is gone.
  if (shown) w.sidebar = await webviewFrame(w.page, '.tree');
}

// ---- go ---------------------------------------------------------------------------
const proxy = startProxy();
await proxy.up();
const laptopVault = path.join(dir, 'Laptop').split(path.sep).join('/');
const desktopVault = path.join(dir, 'Desktop').split(path.sep).join('/');
for (const [file, text] of Object.entries({
  '.gitpad/config.json': JSON.stringify({ schemaVersion: 1, createdAt: stamp }) + '\n',
  '.gitignore': '# GitPad\n.gitpad/cache/\n.gitpad/sync-state.json\n',
  [`${TRIP}.pad`]: note('Fly out Friday morning.\n\nBook the tram tour.\n'),
  'Packing list.pad': note('- Passport\n- Charger\n'),
  'Ideas.pad': note('A tiny habit tracker.\n'),
})) {
  await fsp.mkdir(path.dirname(path.join(laptopVault, file)), { recursive: true });
  await fsp.writeFile(path.join(laptopVault, file), text);
}

const env = { HTTPS_PROXY: proxy.url, HTTP_PROXY: proxy.url, https_proxy: proxy.url, http_proxy: proxy.url };
const top = await openWindow('top', laptopVault, { position: [0, 0], env, settings: { 'gitpad.sync.deviceName': 'Laptop' } });
let bottom;
const cut = (on) => top.d.mark(on ? 'cut-start' : 'cut-end');

try {
  // ---- setup: one click, private repo (shown third in the cut) ----------------
  top.d.mark('scene', { name: 'setup' });
  await top.d.focus(top.sidebar.locator('.sync-footer'), { pad: 30 });
  await top.d.wait(400);
  await top.d.click(top.sidebar.locator('.sync-footer__link'), { dx: 0.35 });
  await top.page.waitForSelector('.quick-input-widget', { state: 'visible' });
  await top.d.focus(top.page.locator('.quick-input-widget'), { pad: 8 });
  await top.d.click(quickRow(top, 'Create a new private repository'), { dx: 0.25 });
  top.d.pace(5);
  await quickRow(top, 'via gh').waitFor({ timeout: 30_000 });
  top.d.pace(1);
  await top.d.click(quickRow(top, 'via gh'), { dx: 0.15 });
  await top.page.waitForSelector('.quick-input-widget input', { state: 'visible' });
  await top.page.keyboard.press('Control+A');
  await top.d.type(REPO_NAME, { min: 35, max: 60 });
  await top.d.key('Enter');
  top.d.pace(8);
  await toast(top, 'Sync is on').waitFor({ timeout: 120_000 });
  top.d.pace(1);
  top.d.mark('synced');
  await top.d.focus(toast(top, 'Sync is on'), { pad: 20 });
  await top.d.wait(1500);
  top.d.mark('scene-end');
  await until(async () => /Synced/.test(await footer(top)), 'first sync');

  // ---- off camera: the Desktop joins the same repository -------------------------
  cut(true);
  await top.page.keyboard.press('Escape');
  // autocrlf off, as GitPad's own connect does: a CRLF checkout would make the
  // Desktop's first sync rewrite every line and conflict with everything.
  execFileSync('git', ['clone', '-q', '-c', 'core.autocrlf=false', `https://github.com/${OWNER}/${REPO_NAME}.git`, desktopVault]);
  const branch = execFileSync('git', ['-C', laptopVault, 'rev-parse', '--abbrev-ref', 'HEAD']).toString().trim();
  execFileSync('git', ['-C', desktopVault, 'config', 'gitpad.branch', branch]);
  bottom = await openWindow('bottom', desktopVault, { position: [840, 0], settings: { 'gitpad.sync.enabled': true, 'gitpad.sync.deviceName': 'Desktop' } });
  await sidebarShown(top, false);
  await sidebarShown(bottom, false);
  await bottom.d.hideCursor(true);
  // Caret parked at the end of the first line, ready to type.
  await top.d.click(para(top, 'Fly out Friday'), { dx: 0.97 });
  await top.page.keyboard.press('End');
  await top.d.moveTo(...Object.values(await top.d.point(para(top, 'Fly out Friday'), { dx: 0.8, dy: 1.6 })));
  await top.d.wait(1500);
  cut(false);

  // ---- hook: type here, it's on your other PC ------------------------------------
  const hookTop = await linesBox(top, 'Fly out Friday', 'Book the tram');
  const hookBottom = await linesBox(bottom, 'Fly out Friday', 'Book the tram');
  hookTop.height += 50;
  hookBottom.height += 50;
  top.d.mark('scene', { name: 'hook' });
  top.d.mark('loop-frame');
  top.d.caption('Type here…');
  await top.d.focus(hookTop, { pad: 24 });
  await bottom.d.focus(hookBottom, { pad: 24 });
  await top.d.wait(150);
  await top.d.key('Enter');
  await top.d.type('Pack a rain jacket.', { min: 35, max: 65 });
  top.d.pace(30);
  await top.d.wait(1500); // let the edit reach disk before asking git
  await until(async () => /Synced just now/.test(await footer(top).catch(() => '')) || (await gitClean(laptopVault)), 'Laptop pushed');
  await syncNow(bottom);
  top.d.pace(30);
  await until(async () => (await noteText(bottom)).includes('Pack a rain jacket'), 'line reaches the Desktop');
  top.d.pace(1);
  bottom.d.mark('arrive');
  top.d.caption('…it’s on your other PC');
  await top.d.wait(700);
  top.d.mark('scene-end');

  // ---- the line, close up ------------------------------------------------------------
  top.d.mark('scene', { name: 'zoom' });
  top.d.caption('Synced through *your* GitHub');
  const arrived = await para(bottom, 'Pack a rain jacket').boundingBox();
  await bottom.d.focus(arrived, { pad: 30 });
  bottom.d.mark('highlight', { box: arrived });
  await top.d.wait(2600);
  top.d.mark('scene-end');

  // ---- conflict: same line, two devices -------------------------------------------
  cut(true);
  await bottom.d.hideCursor(false);
  const tramTop = await linesBox(top, 'Pack a rain', 'Book the tram');
  const tramBottom = await linesBox(bottom, 'Pack a rain', 'Book the tram');
  await top.d.focus(tramTop, { pad: 24 });
  await bottom.d.focus(tramBottom, { pad: 24 });
  await top.d.wait(300);
  cut(false);
  top.d.mark('scene', { name: 'conflict' });
  top.d.caption('Same line, two devices?');
  await bottom.d.click(para(bottom, 'Book the tram'), { dx: 0.97 });
  await bottom.page.keyboard.press('End');
  await bottom.d.type(' Tuesday.', { min: 40, max: 70 });
  await top.d.click(para(top, 'Book the tram'), { dx: 0.97 });
  await top.page.keyboard.press('End');
  await top.d.type(' Monday.', { min: 40, max: 70 });
  top.d.pace(20);
  // Whichever device syncs second finds the other's edit and keeps both.
  let loser;
  await until(async () => {
    if (await toast(top, 'edited on two devices').isVisible()) loser = top;
    else if (await toast(bottom, 'edited on two devices').isVisible()) loser = bottom;
    return loser !== undefined;
  }, 'conflict toast');
  top.d.pace(1);
  loser.d.mark('notify');
  top.d.caption('Both versions kept.');
  await loser.d.focus(toast(loser, 'edited on two devices'), { pad: 16 });
  await top.d.wait(1300);
  cut(true);
  await sidebarShown(loser, true);
  await loser.d.focus(loser.sidebar.locator('.tree'), { pad: 10 });
  await loser.d.hideCursor(true);
  cut(false);
  top.d.mark('both-versions', { win: loser.name });
  await top.d.wait(1800);
  top.d.mark('scene-end');

  // ---- offline: keep writing --------------------------------------------------------
  cut(true);
  await sidebarShown(loser, false);
  await sidebarShown(top, true);
  await top.d.hideCursor(false);
  await bottom.d.hideCursor(true);
  // Let the Desktop catch up with the conflict before the next scene.
  await until(async () => gitClean(laptopVault), 'Laptop pushed the merge');
  await syncNow(bottom);
  await until(async () => (await fsp.readdir(desktopVault)).some((f) => f.includes('conflict from')), 'Desktop has the copy');
  const offTop = await linesBox(top, 'Pack a rain', 'Book the tram');
  await top.d.focus({ x: 0, y: offTop.y - 20, width: 540, height: 540 - offTop.y + 20 }, { pad: 0 });
  await bottom.d.focus(await linesBox(bottom, 'Pack a rain', 'Book the tram'), { pad: 24 });
  await top.d.wait(300);
  cut(false);
  top.d.mark('scene', { name: 'offline' });
  top.d.caption('Offline? Keep writing.');
  await proxy.down();
  top.d.mark('offline');
  await top.d.click(para(top, 'Pack a rain'), { dx: 0.97 });
  await top.page.keyboard.press('End');
  await top.d.key('Enter');
  await top.d.type('Buy a tram card.', { min: 35, max: 65 });
  top.d.pace(12);
  await until(async () => /Offline/.test(await footer(top)), 'offline footer');
  top.d.pace(1);
  await top.d.wait(900);
  await proxy.up();
  top.d.mark('online');
  top.d.pace(30);
  await until(async () => /Synced/.test(await footer(top)), 'back online');
  await syncNow(bottom);
  top.d.pace(30);
  await until(async () => (await noteText(bottom)).includes('Buy a tram card'), 'offline line reaches the Desktop');
  top.d.pace(1);
  bottom.d.mark('arrive');
  await bottom.d.focus(await para(bottom, 'Buy a tram card').boundingBox(), { pad: 40 });
  await top.d.wait(1300);
  top.d.mark('scene-end');

  // ---- loop: back to the opening framing --------------------------------------------
  cut(true);
  await sidebarShown(top, false);
  await top.d.hideCursor(true);
  await top.d.focus(hookTop, { pad: 24 });
  await bottom.d.focus(hookBottom, { pad: 24 });
  cut(false);
  top.d.mark('scene', { name: 'loop' });
  top.d.caption('GitPad · free for VS Code', { logo: true });
  await top.d.wait(3200);
  top.d.mark('scene-end');
  top.d.mark('end');
} catch (error) {
  for (const w of [top, bottom].filter(Boolean)) await w.page.screenshot({ path: path.join(dir, `failure-${w.name}.png`) }).catch(() => {});
  console.error('RECORD FAILED:', error);
  process.exitCode = 1;
} finally {
  for (const w of [top, bottom].filter(Boolean)) {
    await w.cdp.send('Page.stopScreencast').catch(() => {});
    viewports[w.name] = await w.page.evaluate(() => [innerWidth, innerHeight, devicePixelRatio]).catch(() => null);
  }
  await new Promise((r) => setTimeout(r, 400));
  await Promise.all(writes);
  events.sort((a, b) => a.t - b.t);
  await fsp.writeFile(path.join(dir, 'take.json'), JSON.stringify({ frames, events, viewports, owner: OWNER, repo: REPO_NAME }, null, 1));
  console.log('frames', Object.fromEntries(Object.entries(frames).map(([k, v]) => [k, v.length])), 'events', events.length);
  for (const w of [top, bottom].filter(Boolean)) await w.app.close().catch(() => {});
  await proxy.down().catch(() => {});
}
