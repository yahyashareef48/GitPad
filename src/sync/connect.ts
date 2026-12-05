import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { CONFIG_FILENAME, METADATA_DIR } from '../core/vault/VaultLayout';
import { Git, NETWORK_TIMEOUT_MS } from './Git';
import { BRANCH_CONFIG, REMOTE } from './SyncEngine';

/*
 * Connecting a vault to a repository, in two halves so the UI can ask the user
 * in between:
 *
 *   inspect()  -- read-only: what is the vault, what is in the repository?
 *   connect()  -- makes the vault a repository pointing at it.
 *
 * After connect(), the first SyncEngine run (with unrelated histories allowed)
 * merges whatever is on each side. Nothing here deletes or overwrites a note.
 */

export type LocalRepoState =
  /** No repository anywhere above the vault. */
  | { readonly kind: 'none' }
  /** The vault folder is itself a repository root. */
  | { readonly kind: 'own'; readonly remoteUrl?: string }
  /** The vault sits inside some other repository (a code project). */
  | { readonly kind: 'inside'; readonly parentRoot: string };

export type RemoteShape =
  /** Nothing in it, or only README/LICENSE-style boilerplate. */
  | 'empty'
  /** Already a GitPad vault: the second-device case. */
  | 'vault'
  /** Has other content -- code, docs. Needs explicit consent. */
  | 'foreign'
  /** Git LFS or submodules: GitPad would sync pointer files, not the content. */
  | 'unsupported';

export interface RemoteInspection {
  readonly shape: RemoteShape;
  /** The branch GitPad will sync -- the repository's default. */
  readonly branch: string;
}

const BOILERPLATE = /^(readme|license|licence|copying|\.gitignore|\.gitattributes)(\.[\w]+)?$/i;

export async function inspectLocal(root: string, git = new Git(root)): Promise<LocalRepoState> {
  const top = await git.run(['rev-parse', '--show-toplevel'], { allowFailure: true });
  if (top.code !== 0) {
    return { kind: 'none' };
  }
  if (!samePath(top.stdout.trim(), root)) {
    return { kind: 'inside', parentRoot: path.normalize(top.stdout.trim()) };
  }
  const url = await git.run(['remote', 'get-url', REMOTE], { allowFailure: true });
  return { kind: 'own', remoteUrl: url.code === 0 ? url.stdout.trim() : undefined };
}

/**
 * Reads the repository without changing the vault: `ls-remote` for the default
 * branch, then a fetch into a throwaway ref namespace to look at its files.
 * Network errors throw GitCommandError; callers classify them.
 */
export async function inspectRemote(root: string, cloneUrl: string, git = new Git(root)): Promise<RemoteInspection> {
  const heads = await git.out(['ls-remote', '--symref', cloneUrl, 'HEAD', 'refs/heads/*'], { timeoutMs: NETWORK_TIMEOUT_MS });

  const symref = /^ref: refs\/heads\/(\S+)\s+HEAD$/m.exec(heads)?.[1];
  const firstHead = /\srefs\/heads\/(\S+)$/m.exec(heads)?.[1];
  const branch = symref ?? firstHead;

  if (branch === undefined) {
    return { shape: 'empty', branch: 'main' };
  }

  // A scratch repository, so inspecting never adds objects or refs to the vault.
  const scratch = await fsp.mkdtemp(path.join(os.tmpdir(), 'gitpad-inspect-'));
  try {
    const probe = new Git(scratch);
    await probe.run(['init', '-q', '--bare']);
    await probe.run(['fetch', '-q', '--depth=1', '--no-tags', cloneUrl, `refs/heads/${branch}:refs/heads/probe`], {
      timeoutMs: NETWORK_TIMEOUT_MS,
    });
    const files = (await probe.out(['ls-tree', '-r', '--name-only', '-z', 'probe'])).split('\0').filter((f) => f !== '');
    const attributes = files.includes('.gitattributes') ? await probe.out(['show', 'probe:.gitattributes']) : '';
    return { shape: classifyRemote(files, attributes), branch };
  } finally {
    await fsp.rm(scratch, { recursive: true, force: true });
  }
}

export function classifyRemote(files: readonly string[], gitattributes: string): RemoteShape {
  if (files.includes('.gitmodules') || /filter=lfs/.test(gitattributes)) {
    return 'unsupported';
  }
  if (files.includes(`${METADATA_DIR}/${CONFIG_FILENAME}`)) {
    return 'vault';
  }
  return files.every((file) => BOILERPLATE.test(file)) ? 'empty' : 'foreign';
}

export interface ConnectOptions {
  readonly cloneUrl: string;
  readonly branch: string;
  /** Written repo-locally when git has no global identity. Never global. */
  readonly identity?: { readonly name: string; readonly email: string };
}

export async function connect(root: string, options: ConnectOptions, git = new Git(root)): Promise<void> {
  const state = await inspectLocal(root, git);
  if (state.kind !== 'own') {
    // Also the "inside a code project" case, after consent: the vault becomes
    // its own nested repository, so GitPad never commits the parent's files.
    await git.run(['init', '-q']);
  }

  await git.run(['config', 'core.autocrlf', 'false']);
  if (process.platform === 'win32') {
    // Notes nested a few folders deep exceed Windows' 260-character limit fast.
    await git.run(['config', 'core.longpaths', 'true']);
  }
  if (options.identity !== undefined) {
    await git.run(['config', 'user.name', options.identity.name]);
    await git.run(['config', 'user.email', options.identity.email]);
  }

  const existing = await git.run(['remote', 'get-url', REMOTE], { allowFailure: true });
  await git.run(existing.code === 0 ? ['remote', 'set-url', REMOTE, options.cloneUrl] : ['remote', 'add', REMOTE, options.cloneUrl]);

  const hasCommits = (await git.run(['rev-parse', '-q', '--verify', 'HEAD'], { allowFailure: true })).code === 0;
  await git.run(hasCommits ? ['branch', '-M', options.branch] : ['symbolic-ref', 'HEAD', `refs/heads/${options.branch}`]);
  await git.run(['config', BRANCH_CONFIG, options.branch]);
}

export async function disconnect(root: string, git = new Git(root)): Promise<void> {
  await git.run(['remote', 'remove', REMOTE], { allowFailure: true });
}

export async function hasIdentity(root: string, git = new Git(root)): Promise<boolean> {
  const email = await git.run(['config', 'user.email'], { allowFailure: true });
  return email.code === 0 && email.stdout.trim() !== '';
}

function samePath(a: string, b: string): boolean {
  const normalize = (p: string) => path.resolve(p).replace(/[\\/]+$/, '');
  return process.platform === 'win32' || process.platform === 'darwin'
    ? normalize(a).toLowerCase() === normalize(b).toLowerCase()
    : normalize(a) === normalize(b);
}
