import { promises as fsp } from 'node:fs';
import * as path from 'node:path';

import * as vscode from 'vscode';

import type { Logger } from '../../core/ports/Logger';
import { connect, hasIdentity, inspectLocal, inspectRemote, type RemoteInspection } from '../connect';
import { toProblem } from '../problems';
import { newRepoPage, parseRemote, type RemoteRepo } from '../remoteUrl';
import { createRepo, githubIdentity, HOST_CLIS, listGithubRepos, probeCli, probeGit, type HostCli } from '../tools';
import { checkVisibility } from '../visibility';

/*
 * "GitPad: Set Up Sync" -- from a local vault to a connected repository.
 *
 * Uses only what the user already has: their git, their host CLI, their
 * credentials (ADR 0001). Every dead end explains itself and offers the one
 * next step, rather than failing with a tool's raw output.
 *
 * Returns the connected repository, or undefined if the user stopped or
 * something blocked it. Nothing is changed in the vault until the last step.
 */

export async function runSyncSetup(root: string, logger: Logger): Promise<RemoteRepo | undefined> {
  if (vscode.env.uiKind === vscode.UIKind.Web) {
    void vscode.window.showWarningMessage(
      "Sync isn't available in VS Code for the Web, because it needs Git installed. Open this vault in desktop VS Code to sync it. Your notes still work here.",
    );
    return undefined;
  }

  const git = await probeGit(root);
  if (git.kind !== 'ok') {
    const text =
      git.kind === 'missing'
        ? "Sync needs Git, and it isn't installed (or isn't on your PATH). Your notes still work locally."
        : `Sync needs Git 2.38 or newer; you have ${git.version}. Your notes still work locally.`;
    const choice = await vscode.window.showWarningMessage(text, 'Get Git');
    if (choice === 'Get Git') {
      void vscode.env.openExternal(vscode.Uri.parse('https://git-scm.com/downloads'));
    }
    return undefined;
  }

  if (!(await confirmLocalState(root))) {
    return undefined;
  }

  const mode = await vscode.window.showQuickPick(
    [
      { label: '$(add) Create a new private repository', id: 'create' as const },
      { label: '$(repo) Connect an existing repository', id: 'connect' as const },
    ],
    { title: 'Set Up GitPad Sync', placeHolder: 'Where should your notes sync?' },
  );
  if (mode === undefined) {
    return undefined;
  }

  const repo = mode.id === 'create' ? await createFlow(root, logger) : await connectFlow(root);
  if (repo === undefined) {
    return undefined;
  }

  return (await finishConnect(root, repo, logger)) ? repo : undefined;
}

// ---- local checks -----------------------------------------------------------

async function confirmLocalState(root: string): Promise<boolean> {
  const local = await inspectLocal(root);

  if (local.kind === 'inside') {
    const choice = await vscode.window.showWarningMessage(
      `This vault is inside another git repository (${local.parentRoot}). GitPad will make the vault its own repository, so it never commits that project's files.`,
      { modal: true, detail: 'The outer repository will see the vault folder as untracked. Add it to that project\'s .gitignore if you want it hidden there.' },
      'Continue',
    );
    if (choice !== 'Continue') return false;
  }

  if (await adoptedForeignRepo(root)) {
    const choice = await vscode.window.showWarningMessage(
      "This vault is a git repository GitPad didn't create. Sync will commit and push EVERYTHING in it, not just notes.",
      { modal: true },
      'Sync Everything',
    );
    if (choice !== 'Sync Everything') return false;
  }

  if (/onedrive|dropbox|icloud|google drive|googledrive|box sync/i.test(root)) {
    const choice = await vscode.window.showWarningMessage(
      'This vault is inside a cloud-synced folder (OneDrive, Dropbox, iCloud…). Two sync systems on one folder can corrupt the git repository.',
      { modal: true, detail: 'Moving the vault to a normal folder is safer. You can continue anyway.' },
      'Continue Anyway',
    );
    if (choice !== 'Continue Anyway') return false;
  }

  return true;
}

async function adoptedForeignRepo(root: string): Promise<boolean> {
  try {
    const config = JSON.parse(await fsp.readFile(path.join(root, '.gitpad', 'config.json'), 'utf8')) as { adoptedForeignRepo?: boolean };
    return config.adoptedForeignRepo === true;
  } catch {
    return false;
  }
}

// ---- create -----------------------------------------------------------------

type HostChoice = vscode.QuickPickItem & { cli?: HostCli; state?: 'ready' | 'not-logged-in' | 'missing' };

async function createFlow(root: string, logger: Logger): Promise<RemoteRepo | undefined> {
  const states = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'Checking which git host tools are installed…' },
    () => Promise.all(HOST_CLIS.map(async (cli) => ({ cli, state: await probeCli(cli, root) }))),
  );

  const items: HostChoice[] = states.map(({ cli, state }) => ({
    label: cli.label,
    description:
      state === 'ready'
        ? `via ${cli.executable}`
        : state === 'not-logged-in'
          ? `${cli.executable} is installed but not signed in`
          : `${cli.executable} not installed`,
    cli,
    state,
  }));
  items.push({ label: '$(globe) Another host', description: 'create it on the website, then paste its address' });

  const host = await vscode.window.showQuickPick(items, { title: 'Create a private repository on…' });
  if (host === undefined) {
    return undefined;
  }
  if (host.cli === undefined) {
    return connectByUrl('Create a private repository on your host, then paste its address here.');
  }
  if (host.state !== 'ready') {
    return explainMissingCli(host.cli, host.state === 'missing');
  }

  const name = await vscode.window.showInputBox({
    title: `New private ${host.cli.label} repository`,
    prompt: 'Repository name. It will be private.',
    value: suggestedName(root),
    validateInput: (value) => (/^[\w.-]+$/.test(value) ? undefined : 'Use letters, numbers, dots, dashes and underscores.'),
  });
  if (name === undefined) {
    return undefined;
  }

  try {
    const created = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Creating private repository "${name}"…` },
      () => createRepo(host.cli!, name, root),
    );
    logger.info(`[sync] Created ${created.url}`);
    return parseRemote(created.url);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn(`[sync] Creating ${name} failed`, message);
    if (/already exists|name already|has already been taken/i.test(message)) {
      const choice = await vscode.window.showWarningMessage(
        `You already have a repository called "${name}".`,
        'Connect to It',
        'Choose Another Name',
      );
      if (choice === 'Connect to It') return connectByUrl(undefined, name);
      if (choice === 'Choose Another Name') return createFlow(root, logger);
      return undefined;
    }
    void vscode.window.showErrorMessage(`Couldn't create the repository: ${message}`);
    return undefined;
  }
}

async function explainMissingCli(cli: HostCli, missing: boolean): Promise<RemoteRepo | undefined> {
  const text = missing
    ? `Creating a ${cli.label} repository from GitPad uses the ${cli.executable} command-line tool, which isn't installed. You can install it, or create the repository on the website.`
    : `${cli.executable} is installed but not signed in. Sign in once in a terminal, or create the repository on the website.`;
  const actions = missing ? ['Install ' + cli.executable, 'Create on Website'] : ['Sign In in Terminal', 'Create on Website'];
  const choice = await vscode.window.showWarningMessage(text, ...actions);

  if (choice === 'Sign In in Terminal') {
    const terminal = vscode.window.createTerminal(`${cli.executable} sign-in`);
    terminal.show();
    terminal.sendText(cli.executable === 'gh' ? `${cli.loginCommand}; gh auth setup-git` : cli.loginCommand);
    void vscode.window.showInformationMessage(`When you've signed in, run "GitPad: Set Up Sync" again.`);
  } else if (choice?.startsWith('Install')) {
    void vscode.env.openExternal(vscode.Uri.parse(cli.installUrl));
  } else if (choice === 'Create on Website') {
    const page = newRepoPage(cli.host);
    if (page !== undefined) void vscode.env.openExternal(vscode.Uri.parse(page));
    return connectByUrl('Make it PRIVATE, create it, then paste its address here.');
  }
  return undefined;
}

// ---- connect ----------------------------------------------------------------

async function connectFlow(root: string): Promise<RemoteRepo | undefined> {
  const gh = HOST_CLIS.find((cli) => cli.executable === 'gh')!;
  if ((await probeCli(gh, root)) !== 'ready') {
    return connectByUrl();
  }

  const repos = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'Listing your GitHub repositories…' },
    () => listGithubRepos(root),
  );
  const typeIt = { label: '$(link) Enter a repository address…', id: '' };
  const picked = await vscode.window.showQuickPick(
    [
      typeIt,
      ...repos.map((repo) => ({
        label: repo.isPrivate ? `$(lock) ${repo.fullName}` : `$(eye) ${repo.fullName}`,
        description: repo.isPrivate ? 'private' : 'PUBLIC — anyone can read it',
        id: repo.url,
      })),
    ],
    { title: 'Connect an existing repository', placeHolder: 'Pick a repository, or enter any git address', matchOnDescription: true },
  );
  if (picked === undefined) return undefined;
  return picked.id === '' ? connectByUrl() : parseRemote(picked.id);
}

async function connectByUrl(prompt?: string, value?: string): Promise<RemoteRepo | undefined> {
  const input = await vscode.window.showInputBox({
    title: 'Connect an existing repository',
    prompt: prompt ?? 'Paste the repository address. HTTPS, SSH, or owner/name for GitHub all work.',
    placeHolder: 'https://github.com/you/notes',
    value,
    ignoreFocusOut: true,
    validateInput: (text) => (text.trim() === '' || parseRemote(text) !== undefined ? undefined : "That doesn't look like a repository address."),
  });
  return input === undefined ? undefined : parseRemote(input);
}

// ---- finish -----------------------------------------------------------------

async function finishConnect(root: string, repo: RemoteRepo, logger: Logger): Promise<boolean> {
  const visibility = await checkVisibility(repo);
  if (visibility === 'public') {
    const choice = await vscode.window.showWarningMessage(
      `${repo.fullName} is PUBLIC. Anyone on the internet could read every note you sync to it.`,
      { modal: true, detail: 'Make it private on the host first. GitPad will also pause sync if it ever becomes public later.' },
      'Sync to a Public Repository',
    );
    if (choice !== 'Sync to a Public Repository') return false;
  } else if (visibility === 'unknown' && repo.kind === 'other') {
    const choice = await vscode.window.showWarningMessage(
      `GitPad can't check whether ${repo.fullName} on ${repo.host} is private. Make sure it is before syncing notes to it.`,
      { modal: true },
      "It's Private",
    );
    if (choice !== "It's Private") return false;
  }

  let inspection: RemoteInspection;
  try {
    inspection = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Looking at ${repo.fullName}…` },
      () => inspectRemote(root, repo.cloneUrl),
    );
  } catch (error) {
    const issue = toProblem(error);
    logger.warn(`[sync] Could not read ${repo.cloneUrl}`, issue.detail ?? '');
    void vscode.window.showErrorMessage(`Couldn't reach ${repo.fullName}. ${issue.message}${issue.fix ? ` ${issue.fix}` : ''}`);
    return false;
  }

  if (inspection.shape === 'unsupported') {
    void vscode.window.showErrorMessage(
      `${repo.fullName} uses Git LFS or submodules, which GitPad can't sync safely. Use an empty repository or another GitPad vault.`,
    );
    return false;
  }
  if (inspection.shape === 'foreign') {
    const choice = await vscode.window.showWarningMessage(
      `${repo.fullName} already has files that aren't GitPad notes. Syncing will merge them into this vault, and your notes into it.`,
      { modal: true, detail: 'Usually this means the wrong repository was picked. Nothing has been changed yet.' },
      'Merge Anyway',
    );
    if (choice !== 'Merge Anyway') return false;
  }

  const identity = (await hasIdentity(root)) ? undefined : await askIdentity(root);
  if (identity === null) {
    return false;
  }

  await connect(root, { cloneUrl: repo.cloneUrl, branch: inspection.branch, identity });
  logger.info(`[sync] Connected ${root} to ${repo.cloneUrl} (${inspection.branch}, ${inspection.shape})`);
  return true;
}

/** Undefined = use git's own; null = the user cancelled. */
async function askIdentity(root: string): Promise<{ name: string; email: string } | undefined | null> {
  const fromGithub = await githubIdentity(root);
  if (fromGithub !== undefined) {
    return fromGithub;
  }
  const name = await vscode.window.showInputBox({
    title: 'Your name for note history',
    prompt: "Git doesn't know who you are yet. This is stored in the vault only, not in your global git settings.",
    ignoreFocusOut: true,
    validateInput: (text) => (text.trim() === '' ? 'Required' : undefined),
  });
  if (name === undefined) return null;
  const email = await vscode.window.showInputBox({
    title: 'Your email for note history',
    prompt: 'Any address works. A host "noreply" address keeps your real one private.',
    ignoreFocusOut: true,
    validateInput: (text) => (/.+@.+/.test(text) ? undefined : 'Enter an email address'),
  });
  if (email === undefined) return null;
  return { name: name.trim(), email: email.trim() };
}

function suggestedName(root: string): string {
  const base = path.basename(root).replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '');
  return base === '' ? 'gitpad-notes' : base;
}
