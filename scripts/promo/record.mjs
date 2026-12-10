import { promises as fsp } from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';

import { launch, REPO, webviewFrame } from './launch.mjs';
import { installStage, makeDirector } from './stage.mjs';

/*
 * Records the raw take for the full-app promo: real VS Code, real GitHub.
 *
 *   node scripts/promo/record.mjs <empty folder> <new repo name>
 *
 * Writes frames + timestamps + an event log (take.json). compose.mjs turns it
 * into the finished videos. Creates a PRIVATE repository with that name on the
 * signed-in gh account.
 */

const [dir, REPO_NAME = 'gitpad-notes'] = process.argv.slice(2).filter((a) => !a.startsWith('--'));
// --dry stops before sync, so the local scenes can be rehearsed without creating a repository.
const DRY = process.argv.includes('--dry');
const OWNER = execFileSync('gh', ['api', 'user', '--jq', '.login']).toString().trim();

const vault = path.join(dir, 'Notes').split(path.sep).join('/');
const stamp = '2026-12-01T09:00:00.000Z';
const note = (body) => `---\ncreated: ${stamp}\nupdated: ${stamp}\n---\n\n${body}`;
const files = {
  '.gitpad/config.json': JSON.stringify({ schemaVersion: 1, createdAt: stamp }) + '\n',
  '.gitignore': '# GitPad\n.gitpad/cache/\n.gitpad/sync-state.json\n',
  'Launch plan.pad': note('Ship **GitPad 0.2** on Friday.\n\n- [x] Fix the last sync bug\n- [ ] Record the demo\n\n## Notes\n\nKeep the video under a minute.\n'),
  'Work/Standup.pad': note('- Finished the merge rules\n- Next: settings page\n'),
  'Work/API design.pad': note('Keep the public surface small.\n\n```ts\nexport function sync(root: string): Promise<Result>\n```\n'),
  'Work/Sprint retro.pad': note('**Went well:** shipped on time.\n'),
  'Personal/Trip to Lisbon.pad': note('Fly out Friday morning.\n\nPack a rain jacket for Sintra.\n\nBook the tram tour.\n\n## Budget\n\n| Day | Plan | Cost |\n| --- | --- | --- |\n| Fri | Alfama walk | €0 |\n| Sat | Sintra day trip | €25 |\n\n> Pastéis de nata at Manteigaria.\n'),
  'Personal/Books to read.pad': note('- The Pragmatic Programmer\n- A Philosophy of Software Design\n'),
  'Personal/Groceries.pad': note('- Eggs\n- Coffee\n- Lemons\n'),
  'Ideas/Side project.pad': note('A tiny habit tracker.\n'),
  'Ideas/Talk outline.pad': note('Why plain files win.\n'),
};
for (const [file, text] of Object.entries(files)) {
  await fsp.mkdir(path.dirname(path.join(vault, file)), { recursive: true });
  await fsp.writeFile(path.join(vault, file), text);
}

const { app, page } = await launch({
  dir,
  vault,
  // Rendered at 2x so the compositor can zoom in on real pixels. Windows caps
  // the window at the screen, so on a 1080p display this is 960x540 laid out;
  // the real viewport is measured below, never assumed.
  size: [960, 540],
  extraArgs: ['--force-device-scale-factor=2'],
  settings: {
    'breadcrumbs.enabled': false,
    'window.zoomLevel': 0,
    'workbench.layoutControl.enabled': false,
    'editor.minimap.enabled': false,
    'workbench.statusBar.visible': true,
    'gitpad.sync.idleDelayMs': 1500,
  },
});

const d = makeDirector(page);
const frames = [];
const frameDir = path.join(dir, 'frames');
await fsp.mkdir(frameDir, { recursive: true });
const cdp = await page.context().newCDPSession(page);
const writes = [];
cdp.on('Page.screencastFrame', ({ data, metadata, sessionId }) => {
  const file = path.join(frameDir, `f${String(frames.length).padStart(6, '0')}.jpg`);
  frames.push({ file: file.split(path.sep).join('/'), t: metadata.timestamp });
  writes.push(fsp.writeFile(file, Buffer.from(data, 'base64')));
  cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
});

const sidebar = () => webviewFrame(page, '.tree');
const footer = async () => (await (await webviewFrame(page, '.sync-footer')).textContent('.sync-footer')).trim();
async function until(predicate, label, timeout = 90_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await predicate().catch(() => false)) return;
    await d.wait(100);
  }
  throw new Error(`timed out: ${label}`);
}
const toast = (text) => page.locator(`.notifications-toasts .notification-toast:has-text("${text}")`).first();
const quickRow = (text) => page.locator(`.quick-input-widget .monaco-list-row:has-text("${text}")`).first();
const treeRow = (sb, text) => sb.locator('.row__name', { hasText: text }).first();
const paragraph = (ed, text) => ed.locator('.ProseMirror p', { hasText: text }).first();

function otherDevice(fn) {
  const clone = path.join(dir, 'desktop-pc');
  const git = (...args) => execFileSync('git', args, { cwd: clone, stdio: 'pipe' }).toString();
  fn(clone, git);
  git('add', '--all');
  git('-c', 'user.name=Desktop', '-c', 'user.email=desktop@example.invalid', 'commit', '-q', '-m', 'Edit from desktop\n\nGitPad-Device: Desktop-PC');
  git('push', '-q', 'origin', 'HEAD');
}
const editFile = (file, from, to) => {
  const text = execFileSync('node', ['-p', `require('fs').readFileSync(${JSON.stringify(file)}, 'utf8')`]).toString();
  execFileSync('node', ['-e', `require('fs').writeFileSync(${JSON.stringify(file)}, ${JSON.stringify(text.replace(from, to))})`]);
};

try {
  // ---- set the scene off camera -------------------------------------------
  await page.waitForTimeout(2500);
  await page.locator('.activitybar [aria-label*="GitPad"]').first().click();
  let sb = await sidebar();
  await sb.locator('.row__name', { hasText: 'Launch plan' }).first().click();
  let ed = await webviewFrame(page, '.ProseMirror');
  await paragraph(ed, 'Keep the video').waitFor();
  // Fold "Recently opened" so the whole tree fits on screen.
  await sb.locator('.section__header', { hasText: /recently opened/i }).first().click();
  await installStage(page);
  await d.wait(1200);
  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 90, maxWidth: 2560, maxHeight: 1440 });
  await d.wait(400);

  // ---- 1. hook: tight on the note, then pull back -------------------------
  d.mark('start');
  d.mark('scene', { name: 'hook' });
  // Just the lines being typed: big enough to read in a feed.
  const top = await paragraph(ed, 'Ship').boundingBox();
  const line = await paragraph(ed, 'Keep the video').boundingBox();
  await d.focus({ x: line.x, y: top.y, width: line.width, height: line.y + line.height - top.y + 40 }, { zoom: 2.0, pad: 10 });
  d.caption('Stop alt-tabbing to take notes.');
  await d.wait(300);
  await d.click(paragraph(ed, 'Keep the video'), { dx: 0.6 });
  await page.keyboard.press('End');
  await d.type(' Ship it from VS Code.');
  await d.wait(500);
  d.mark('scene', { name: 'reveal' });
  await d.focus(null);
  d.caption('*GitPad*: your notes, inside VS Code.');
  await d.wait(2300);

  // ---- 2. write like a doc --------------------------------------------------
  d.mark('scene', { name: 'write' });
  await d.focus(ed.locator('.ProseMirror'), { zoom: 1.7 });
  d.caption('Type / for headings, tasks, tables, code.');
  await d.key('Enter');
  await d.type('/');
  await d.wait(500);
  await d.type('task', { min: 90, max: 140 });
  await d.wait(450);
  await d.key('Enter');
  await d.wait(150);
  await d.type('Post it on launch day');
  await d.wait(450);
  // Tick an item off: the satisfying bit.
  // The checkbox sits just left of the item's paragraph.
  await d.click(paragraph(ed, 'Record the demo'), { dx: -0.035 });
  d.mark('tick');
  await d.wait(1100);

  // ---- 3. organise ----------------------------------------------------------
  d.mark('scene', { name: 'organise' });
  await d.focus(sb.locator('.shell'), { zoom: 2.0 });
  d.caption('Folders, plus a filter that keeps up with you.');
  await d.wait(300);
  await d.click(sb.locator('.search__input'), { dx: 0.3 });
  await d.type('trip', { min: 110, max: 160 });
  await d.wait(700);
  await d.click(treeRow(sb, 'Trip to Lisbon'), { dx: 0.3 });
  ed = await webviewFrame(page, '.ProseMirror p:has-text("rain jacket")');
  await d.wait(500);
  await d.click(sb.locator('.search__clear'));
  await d.wait(700);

  // ---- 4. full-text search ---------------------------------------------------
  d.mark('scene', { name: 'search' });
  d.caption('Search inside every note.', { keys: 'Ctrl+Alt+F' });
  await d.key('Control+Alt+F');
  await page.waitForSelector('.quick-input-widget input', { state: 'visible' });
  await d.focus(page.locator('.quick-input-widget'), { zoom: 1.9, pad: 8 });
  await d.wait(350);
  await d.type('tram', { min: 110, max: 160 });
  await quickRow('Trip to Lisbon').waitFor();
  await d.wait(900);
  await d.key('Escape');
  await d.wait(300);

  // ---- 5. themes -------------------------------------------------------------
  d.mark('scene', { name: 'themes' });
  await d.focus(null);
  d.caption('Looks right in every VS Code theme.');
  await d.key('Control+K');
  await d.key('Control+T');
  await page.waitForSelector('.quick-input-widget .monaco-list-row', { state: 'visible' });
  await d.wait(400);
  for (const theme of ['Light Modern', 'Solarized Light', 'Monokai', 'Dark Modern']) {
    const input = page.locator('.quick-input-widget input');
    await input.fill(theme);
    d.mark('theme', { theme });
    await d.wait(theme === 'Dark Modern' ? 300 : 950);
  }
  await d.key('Enter');
  await d.wait(500);

  if (!DRY) {
  // ---- 6. one-click sync -----------------------------------------------------
  d.mark('scene', { name: 'sync' });
  await d.focus(sb.locator('.sync-footer'), { zoom: 2.2, pad: 120 });
  d.caption('Back up to your own private GitHub repo.');
  await d.wait(300);
  await d.click(sb.locator('.sync-footer__link'), { dx: 0.35 });
  await d.focus(page.locator('.quick-input-widget'), { zoom: 1.8, pad: 8 });
  await d.click(quickRow('Create a new private repository'), { dx: 0.22 });
  d.pace(5);
  await quickRow('via gh').waitFor({ timeout: 30_000 });
  d.pace(1);
  await d.wait(250);
  await d.click(quickRow('via gh'), { dx: 0.1 });
  await page.waitForSelector('.quick-input-widget input', { state: 'visible' });
  await d.wait(250);
  await page.keyboard.press('Control+A');
  await d.type(REPO_NAME);
  await d.wait(200);
  await d.key('Enter');
  d.pace(8);
  await toast('Sync is on').waitFor({ timeout: 120_000 });
  d.pace(1);
  d.mark('notify');
  await d.focus(toast('Sync is on'), { zoom: 1.8, pad: 50 });
  await d.wait(1500);
  d.pace(4);
  await until(async () => /Synced/.test(await footer()), 'first sync');
  d.pace(1);
  await page.keyboard.press('Escape');

  // ---- 7. auto sync ----------------------------------------------------------
  d.mark('scene', { name: 'autosync' });
  d.caption('Every edit syncs on its own.');
  await d.focus(page.locator('.part.editor'), { zoom: 1.5, pad: 0 });
  await d.click(paragraph(ed, 'rain jacket'), { dx: 0.98 });
  await page.keyboard.press('End');
  await d.type(' And sunscreen.');
  d.pace(3);
  await until(async () => /Syncing|sync shortly/.test(await footer()), 'pending');
  await until(async () => /Synced just now/.test(await footer()), 'synced');
  d.pace(1);
  d.mark('synced');
  await d.focus(sb.locator('.sync-footer'), { zoom: 2.2, pad: 120 });
  await d.wait(1100);

  // ---- 8. another machine -----------------------------------------------------
  d.mark('scene', { name: 'device' });
  d.caption('Notes from your other laptop just show up.');
  await d.focus(sb.locator('.shell'), { zoom: 1.9 });
  d.pace(16);
  execFileSync('git', ['clone', '-q', `https://github.com/${OWNER}/${REPO_NAME}.git`, path.join(dir, 'desktop-pc')]);
  otherDevice((clone) => {
    execFileSync('node', ['-e', `require('fs').writeFileSync(${JSON.stringify(path.join(clone, 'Drafted on my desktop.pad'))}, ${JSON.stringify(note('Drafted this on the other machine.\n'))})`]);
  });
  d.pace(1);
  await d.wait(200);
  await d.click(sb.locator('button[aria-label="Sync now"]'));
  d.pace(4);
  await until(async () => (await sb.textContent('body')).includes('Drafted on my desktop'), 'arrived');
  d.pace(1);
  d.mark('arrive');
  await d.wait(1400);

  // ---- 9. conflicts ------------------------------------------------------------
  d.mark('scene', { name: 'conflict' });
  d.caption('Same line edited on both? Both versions kept.');
  await d.focus(page.locator('.part.editor'), { zoom: 1.4, pad: 0 });
  d.pace(16);
  otherDevice((clone, git) => {
    git('pull', '-q');
    editFile(path.join(clone, 'Personal', 'Trip to Lisbon.pad'), 'Fly out Friday morning.', 'Fly out Saturday instead.');
  });
  d.pace(1);
  await d.click(paragraph(ed, 'Fly out Friday'), { dx: 0.98 });
  await page.keyboard.press('End');
  await d.type(' Window seat.');
  d.pace(4);
  await toast('edited on two devices').waitFor({ timeout: 90_000 });
  d.pace(1);
  d.mark('notify');
  await d.focus(toast('edited on two devices'), { zoom: 1.8, pad: 60 });
  await d.wait(1200);
  // Open the other device's version: both edits, side by side in the tree.
  await d.click(toast('edited on two devices').locator('.monaco-button', { hasText: 'Open Other Version' }));
  d.pace(4); // the copy's editor loading
  const copy = await webviewFrame(page, '.ProseMirror p:has-text("Saturday instead")');
  d.pace(1);
  await d.focus(copy.locator('.ProseMirror'), { zoom: 1.6 });
  await d.wait(2000);

  }

  // ---- end card (drawn by the compositor) -----------------------------------
  d.caption('');
  d.mark('scene', { name: 'end' });
  await d.focus(null);
  await d.hideCursor(true);
  await d.wait(4500);
  d.mark('end');
} catch (error) {
  await page.screenshot({ path: path.join(dir, 'failure.png') });
  console.error('RECORD FAILED:', error);
  process.exitCode = 1;
} finally {
  await cdp.send('Page.stopScreencast').catch(() => {});
  await d.wait(300);
  await Promise.all(writes);
  const viewport = await page.evaluate(() => [innerWidth, innerHeight]);
  await fsp.writeFile(path.join(dir, 'take.json'), JSON.stringify({ frames, events: d.events, viewport, repo: REPO, owner: OWNER }, null, 1));
  console.log('frames', frames.length, 'events', d.events.length);
  await app.close();
}
