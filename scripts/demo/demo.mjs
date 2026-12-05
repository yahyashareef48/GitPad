import { promises as fsp } from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';

import { command, launch, webviewFrame } from './launch.mjs';
import { caption, startRecording } from './recorder.mjs';

/*
 * The Phase 2 demo, driven end to end in real VS Code against real GitHub.
 * "Another device" is a second clone of the repository, edited and pushed by
 * plain git with the same GitPad-Device trailer GitPad writes.
 */

const dir = process.argv[2];
const REPO_NAME = process.argv.find((arg) => arg.startsWith('--repo='))?.slice(7) ?? 'gitpad-demo-notes';
const OWNER = execFileSync('gh', ['api', 'user', '--jq', '.login']).toString().trim();
const SKIP_MAIN = process.argv.includes("--skip-main");
const shots = path.join(dir, 'shots');
await fsp.mkdir(shots, { recursive: true });
let shot = 0;

const vault = path.join(dir, 'My Notes').replace(/\\/g, '/');
const stamp = '2026-12-01T09:00:00.000Z';
const note = (body) => `---\ncreated: ${stamp}\nupdated: ${stamp}\n---\n\n${body}`;
const files = {
  '.gitpad/config.json': JSON.stringify({ schemaVersion: 1, createdAt: stamp }) + '\n',
  '.gitignore': '# GitPad\n.gitpad/cache/\n.gitpad/sync-state.json\n',
  'Welcome.pad': note('# Welcome\n\nThese notes live in a plain folder on this laptop.\n'),
  'Trip plan.pad': note('# Trip plan\n\nFly out Friday morning.\n\nBook the cabin by the lake.\n\nPack hiking boots.\n'),
  'Groceries.pad': note('# Groceries\n\n- Eggs\n- Coffee\n'),
};
if (!SKIP_MAIN) for (const [file, text] of Object.entries(files)) {
  await fsp.mkdir(path.dirname(path.join(vault, file)), { recursive: true });
  await fsp.writeFile(path.join(vault, file), text);
}

const { app, page } = await launch({ dir, vault });
const stop = await startRecording(page, path.join(dir, 'frames'));
const snap = async (name) => page.screenshot({ path: path.join(shots, `${String(++shot).padStart(2, '0')}-${name}.png`) });
const wait = (ms) => page.waitForTimeout(ms);
const sidebar = async () => webviewFrame(page, '.sync-footer');
const footerText = async () => (await (await sidebar()).textContent('.sync-footer')).trim();
async function until(predicate, label, timeout = 60_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await predicate().catch(() => false)) return;
    await wait(250);
  }
  throw new Error(`timed out waiting for: ${label}`);
}
const toast = (text) => page.waitForSelector(`.notifications-toasts .notification-toast:has-text("${text}")`, { timeout: 90_000 });
async function editorFrame() {
  return webviewFrame(page, '.ProseMirror');
}
async function typeAtEndOf(paragraphText, text) {
  const frame = await editorFrame();
  const p = frame.locator('.ProseMirror p', { hasText: paragraphText }).first();
  await p.click();
  await page.keyboard.press('End');
  await page.keyboard.type(text, { delay: 45 });
}
function otherDevice(...steps) {
  const clone = path.join(dir, 'desktop-pc');
  const git = (...args) => execFileSync('git', args, { cwd: clone, stdio: 'pipe' }).toString();
  for (const step of steps) step(clone, git);
}
const commitAndPush = (message) => (clone, git) => {
  git('add', '--all');
  git('-c', 'user.name=Me on Desktop', '-c', 'user.email=desktop@example.invalid', 'commit', '-q', '-m', `${message}\n\nGitPad-Device: Desktop-PC`);
  git('push', '-q', 'origin', 'HEAD');
};

try {
  if (SKIP_MAIN) throw new Error('skipped main clip');
  // 1. Local only.
  await command(page, 'View: Show GitPad');
  await sidebar();
  await caption(page, 'GitPad notes start local-only. Sync is opt-in.');
  await wait(2500);
  await snap('local-only');

  // 2. Set up sync with the user's own gh.
  await caption(page, 'Set up sync: GitPad uses the git and GitHub CLI you already have. No sign-in of its own.');
  await (await sidebar()).click('.sync-footer__link');
  await page.waitForSelector('.quick-input-widget .quick-input-list .monaco-list-row');
  await wait(1200);
  await snap('setup-choose');
  await page.keyboard.type('Create', { delay: 40 });
  await wait(500);
  await page.keyboard.press('Enter');
  await page.waitForSelector('.quick-input-widget .monaco-list-row:has-text("via gh")', { timeout: 30_000 });
  await wait(1500);
  await snap('setup-hosts');
  await page.keyboard.type('GitHub', { delay: 40 });
  await wait(400);
  await page.keyboard.press('Enter');
  await page.waitForSelector('.quick-input-widget input[aria-label*="Repository name"], .quick-input-widget .quick-input-message', { timeout: 15_000 });
  await page.keyboard.press('Control+A');
  await page.keyboard.type(REPO_NAME, { delay: 40 });
  await wait(800);
  await snap('setup-name');
  await page.keyboard.press('Enter');
  await toast('Sync is on');
  await caption(page, `A private repository was created and the vault pushed to it.`);
  await until(async () => /Synced/.test(await footerText()), 'first sync');
  await wait(2500);
  await snap('sync-on');

  // 3. Edit → auto-sync.
  await caption(page, 'Edit a note. It saves, then syncs a few seconds after you stop typing.');
  await (await sidebar()).click('text=Trip plan');
  await editorFrame();
  await wait(1200);
  await typeAtEndOf('Pack hiking boots', ' And a rain jacket.');
  await until(async () => /sync shortly|Syncing/.test(await footerText()), 'pending');
  await snap('pending');
  await until(async () => /Synced just now/.test(await footerText()), 'synced after edit');
  await wait(2000);
  await snap('synced-after-edit');

  // 4. Another device adds a note.
  await caption(page, 'Meanwhile, another computer adds a note and edits the grocery list…');
  execFileSync('git', ['clone', '-q', `https://github.com/${OWNER}/${REPO_NAME}.git`, path.join(dir, 'desktop-pc')]);
  otherDevice(
    async () => {},
    (clone) => {
      execFileSync('node', ['-e', `require('fs').writeFileSync(${JSON.stringify(path.join(clone, 'From my desktop.pad'))}, ${JSON.stringify(note('# From my desktop\n\nWritten on the other computer.\n'))})`]);
      execFileSync('node', ['-e', `require('fs').appendFileSync(${JSON.stringify(path.join(clone, 'Groceries.pad'))}, '- Oat milk\\n')`]);
    },
    commitAndPush('Update 2 notes'),
  );
  await wait(1500);
  await caption(page, '…and it arrives here. (Sync now forces it instead of waiting for the next check.)');
  await (await sidebar()).click('button[aria-label="Sync now"]');
  await until(async () => (await (await sidebar()).textContent('body')).includes('From my desktop'), 'new note in tree');
  await wait(1500);
  await (await sidebar()).click('text=Groceries');
  await wait(2500);
  await snap('received');

  // 5. Same paragraph on both → both kept.
  await caption(page, 'Now both computers edit the SAME line at the same time…');
  await (await sidebar()).click('text=Trip plan');
  await wait(1200);
  otherDevice(
    (clone, git) => git('pull', '-q'),
    (clone) => {
      const file = path.join(clone, 'Trip plan.pad');
      execFileSync('node', ['-e', `const f=${JSON.stringify(file)};const fs=require('fs');fs.writeFileSync(f, fs.readFileSync(f,'utf8').replace('Fly out Friday morning.','Fly out Saturday instead (desktop).'))`]);
    },
    commitAndPush('Edit Trip plan.pad'),
  );
  await typeAtEndOf('Fly out Friday', ' Leave at 7am.');
  await toast('edited on two devices');
  await caption(page, 'Git merges what it can. A true clash keeps BOTH versions, never a lost line.');
  await wait(1500);
  await snap('conflict-toast');
  await (await sidebar()).click('.sync-footer__conflict-toggle');
  await wait(1500);
  await snap('conflict-footer');
  await (await sidebar()).click('.sync-footer__conflict');
  await wait(3000);
  await snap('conflict-copy-open');

  // 6. Status bar menu.
  await caption(page, 'The status bar shows sync state, with a menu for pausing, the log, and turning sync off.');
  await page.click('.statusbar-item:has-text("GitPad")');
  await wait(2500);
  await snap('status-menu');
  await page.keyboard.press('Escape');
  await caption(page, '');
  await wait(800);
} catch (error) {
  await page.screenshot({ path: path.join(shots, 'zz-failure-main.png') });
  console.error('DEMO FAILED:', error);
} finally {
  console.log('frames', await stop(path.join(dir, SKIP_MAIN ? "skipped.mp4" : "clip1.mp4")));
  await app.close();
}

// ---- Clip 2: offline, then back online -------------------------------------
{
  // A proxy on a dead port: git's traffic fails exactly as it does with no network.
  const { app, page } = await launch({ dir, vault, settings: { "gitpad.sync.enabled": true }, extraEnv: { HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9' } });
  const stop2 = await startRecording(page, path.join(dir, 'frames2'));
  try {
    const bar = async () => webviewFrame(page, '.sync-footer');
    const text = async () => (await (await bar()).textContent('.sync-footer')).trim();
    const until2 = async (pred, label, timeout = 60_000) => {
      const end = Date.now() + timeout;
      while (Date.now() < end) { if (await pred().catch(() => false)) return; await page.waitForTimeout(250); }
      throw new Error(`timed out: ${label}`);
    };
    await command(page, 'View: Show GitPad');
    await bar();
    await caption(page, 'Offline? Keep writing. Changes are committed locally and wait.');
    await (await bar()).click('text=Welcome');
    const editor = await webviewFrame(page, '.ProseMirror p:has-text("plain folder")');
    await page.waitForTimeout(1000);
    await editor.locator('.ProseMirror p', { hasText: 'plain folder' }).first().click();
    await page.keyboard.press('End');
    await page.keyboard.type(' Notes from the train, offline.', { delay: 45 });
    await until2(async () => /Offline/.test(await text()), 'offline state');
    await page.waitForTimeout(2500);
    await page.screenshot({ path: path.join(shots, '13-offline.png') });
  } catch (error) {
    await page.screenshot({ path: path.join(shots, 'zz-failure-offline.png') });
    console.error('OFFLINE CLIP FAILED:', error);
  } finally {
    await stop2(path.join(dir, 'clip2.mp4'));
    await app.close();
  }
}
{
  const { app, page } = await launch({ dir, vault });
  const stop3 = await startRecording(page, path.join(dir, 'frames3'));
  try {
    await command(page, 'View: Show GitPad');
    const bar = await webviewFrame(page, '.sync-footer');
    await caption(page, 'Back online: the waiting change syncs by itself.');
    const end = Date.now() + 60_000;
    while (Date.now() < end && !/Synced just now/.test(await bar.textContent('.sync-footer'))) await page.waitForTimeout(250);
    await page.waitForTimeout(2500);
    await page.screenshot({ path: path.join(shots, '14-back-online.png') });
    const log = execFileSync('git', ['log', '-3', '--format=%s', 'origin/main'], { cwd: vault }).toString();
    console.log('remote log after reconnect:\n' + log);
  } catch (error) {
    await page.screenshot({ path: path.join(shots, 'zz-failure-online.png') });
    console.error('ONLINE CLIP FAILED:', error);
  } finally {
    await stop3(path.join(dir, 'clip3.mp4'));
    await app.close();
  }
}

// ---- Clip 4: no git installed ----------------------------------------------
{
  const fresh = path.join(dir, 'Other Notes').split(path.sep).join('/');
  await fsp.mkdir(path.join(fresh, '.gitpad'), { recursive: true });
  await fsp.writeFile(path.join(fresh, '.gitpad', 'config.json'), JSON.stringify({ schemaVersion: 1, createdAt: stamp }));
  await fsp.writeFile(path.join(fresh, 'Welcome.pad'), note('# Welcome\n'));
  const key = Object.keys(process.env).find((k) => k.toLowerCase() === 'path');
  const noGit = process.env[key].split(';').filter((entry) => !entry.toLowerCase().includes(`${path.sep}git${path.sep}`)).join(';');
  const { app, page } = await launch({ dir, vault: fresh, name: 'nogit', extraEnv: { [key]: noGit } });
  const stop4 = await startRecording(page, path.join(dir, 'frames4'));
  try {
    await command(page, 'View: Show GitPad');
    const bar = await webviewFrame(page, '.sync-footer');
    await caption(page, "No Git on this machine? GitPad says so plainly. Notes keep working locally.");
    await bar.click('.sync-footer__link');
    await page.waitForSelector('.notifications-toasts .notification-toast:has-text("needs Git")', { timeout: 30_000 });
    await page.waitForTimeout(3500);
    await page.screenshot({ path: path.join(shots, '15-no-git.png') });
    await caption(page, '');
    await page.waitForTimeout(600);
  } catch (error) {
    await page.screenshot({ path: path.join(shots, 'zz-failure-nogit.png') });
    console.error('NO-GIT CLIP FAILED:', error);
  } finally {
    await stop4(path.join(dir, 'clip4.mp4'));
    await app.close();
  }
}

const list = path.join(dir, 'clips.txt');
await fsp.writeFile(list, ['clip1', 'clip2', 'clip3', 'clip4'].map((c) => `file '${path.join(dir, c + '.mp4').split(path.sep).join('/')}'`).join('\n'));
execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', path.join(dir, 'gitpad-sync-demo.mp4')]);
console.log('wrote', path.join(dir, 'gitpad-sync-demo.mp4'));
