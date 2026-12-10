import { _electron as electron } from 'playwright-core';
import { existsSync, promises as fsp, readdirSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

/*
 * Launches the real VS Code for the promo recording. Not part of the build.
 *
 *   npm run compile && npm run test:integration   (downloads VS Code once)
 *   npm i --no-save playwright-core
 *   node scripts/promo/record.mjs <empty folder> <new repo name>
 *   node scripts/promo/compose.mjs <that folder> <output folder>
 *
 * Recording creates a PRIVATE repository with that name on the signed-in gh
 * account, so pick a name you don't have yet. See docs/marketing/promo-video.md.
 */

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function findCode() {
  const root = path.join(REPO, '.vscode-test');
  const build = existsSync(root) ? readdirSync(root).find((name) => name.startsWith('vscode-')) : undefined;
  if (build === undefined) {
    throw new Error('No downloaded VS Code. Run `npm run test:integration` once first.');
  }
  const exe = process.platform === 'win32' ? 'Code.exe' : process.platform === 'darwin' ? 'Visual Studio Code.app/Contents/MacOS/Electron' : 'code';
  return path.join(root, build, exe);
}

export const CODE = findCode();

export async function launch({ dir, vault, extraEnv = {}, name = 'vscode', settings = {}, extraArgs = [], size = [1536, 864], position }) {
  const userData = path.join(dir, `${name}-user`);
  await fsp.mkdir(path.join(userData, 'User'), { recursive: true });
  const settingsFile = path.join(userData, 'User', 'settings.json');
  // Kept across relaunches: GitPad writes gitpad.sync.enabled here.
  const previous = JSON.parse(await fsp.readFile(settingsFile, 'utf8').catch(() => '{}'));
  await fsp.writeFile(settingsFile, JSON.stringify({
    ...previous,
    'gitpad.vault.path': vault,
    'workbench.startupEditor': 'none',
    'security.workspace.trust.enabled': false,
    'workbench.colorTheme': 'Default Dark Modern',
    'workbench.tips.enabled': false,
    'update.mode': 'none',
    'telemetry.telemetryLevel': 'off',
    'extensions.ignoreRecommendations': true,
    'window.commandCenter': false,
    'chat.commandCenter.enabled': false,
    'chat.disableAIFeatures': true,
    'workbench.secondarySideBar.defaultVisibility': 'hidden',
    'gitpad.sync.idleDelayMs': 2500,
    ...settings,
  }, null, 2));
  const app = await electron.launch({
    executablePath: CODE,
    args: [
      `--extensionDevelopmentPath=${REPO}`,
      `--user-data-dir=${userData}`,
      `--extensions-dir=${path.join(dir, `${name}-ext`)}`,
      '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes',
      '--new-window', ...extraArgs,
    ],
    env: { ...process.env, ...extraEnv },
    timeout: 60_000,
  });
  const page = await app.firstWindow();
  await page.waitForSelector('.monaco-workbench', { timeout: 60_000 });
  await app.evaluate(({ BrowserWindow }, { size, position }) => {
    const win = BrowserWindow.getAllWindows()[0];
    win.setContentSize(size[0], size[1]);
    if (position) win.setPosition(position[0], position[1]);
    else win.center();
  }, { size, position });
  return { app, page };
}

export async function webviewFrame(page, selector, timeout = 20_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    for (const frame of page.frames()) {
      try {
        if (await frame.$(selector)) return frame;
      } catch {}
    }
    await page.waitForTimeout(200);
  }
  throw new Error(`no frame with ${selector}`);
}

export async function command(page, text) {
  await page.keyboard.press('Control+Shift+P');
  await page.waitForSelector('.quick-input-widget:not([style*="display: none"]) input');
  await page.keyboard.type(text, { delay: 25 });
  await page.waitForTimeout(600);
  await page.keyboard.press('Enter');
}
