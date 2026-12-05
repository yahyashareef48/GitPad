import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { Git, NETWORK_TIMEOUT_MS } from './Git';
import {
  alignUpdatedField,
  conflictCopyPath,
  countsTowardMassDeletion,
  fileRule,
  unionLines,
  unionOrder,
} from './mergeRules';
import { classifyGitOutput, problem, SyncStop, toProblem, type SyncProblem } from './problems';
import { SyncLock } from './SyncLock';

/*
 * One sync run (plan section 3.5):
 *
 *   commit local → fetch → compare → push | fast-forward | merge → push
 *
 * The rule that shapes all of it: git never merges into the working tree.
 * `git merge` and `git pull` write `<<<<<<<` markers into notes and stop, which
 * in a live editor is the worst possible outcome. Instead `merge-tree` merges
 * in memory, conflicts are settled here -- by keeping BOTH versions -- and only
 * the finished result is checked out, as a fast-forward.
 *
 * No branch of this file discards content. Every blob either side wrote ends up
 * at some path in the merged tree. See CLAUDE.md rule 4.
 */

export const REMOTE = 'origin';

/** Repo-local git config key holding the branch GitPad syncs. */
export const BRANCH_CONFIG = 'gitpad.branch';

const MAX_PUSH_ATTEMPTS = 3;
const MAX_FILE_BYTES = 100 * 1024 * 1024;

export interface SyncOptions {
  /** Only the first run after connecting a repo that already has notes. */
  readonly allowUnrelatedHistories?: boolean;
  /** The user confirmed a large incoming deletion. */
  readonly allowMassDeletion?: boolean;
}

export type SyncResult =
  | {
      readonly status: 'ok';
      /** Local changes were committed this run. */
      readonly committed: boolean;
      readonly pushed: boolean;
      /** Paths changed on disk by incoming work. */
      readonly received: readonly string[];
      /** Conflict copies created this run. */
      readonly conflictCopies: readonly string[];
      /** Files left out of the commit because the host would reject them. */
      readonly skippedLarge: readonly string[];
    }
  | { readonly status: 'problem'; readonly problem: SyncProblem };

export interface EngineEnv {
  /** Names conflict copies and stamps commits. */
  readonly device?: string;
  readonly now?: () => Date;
  readonly log?: (message: string) => void;
}

interface ConflictStage {
  readonly mode: string;
  readonly oid: string;
}

interface ConflictEntry {
  base?: ConflictStage;
  ours?: ConflictStage;
  theirs?: ConflictStage;
}

export class SyncEngine {
  private readonly git: Git;
  private readonly device: string;
  private readonly now: () => Date;
  private readonly log: (message: string) => void;

  public constructor(
    private readonly root: string,
    env: EngineEnv = {},
    git?: Git,
  ) {
    this.git = git ?? new Git(root);
    this.device = env.device ?? os.hostname();
    this.now = env.now ?? (() => new Date());
    this.log = env.log ?? (() => undefined);
  }

  public async run(options: SyncOptions = {}): Promise<SyncResult> {
    const gitDir = path.resolve(this.root, await this.git.out(['rev-parse', '--git-dir']));
    const lock = new SyncLock(path.join(gitDir, 'gitpad-sync.lock'));

    if (!(await lock.acquire())) {
      return { status: 'problem', problem: problem('locked', 'Another VS Code window is syncing this vault. Waiting for it.') };
    }

    try {
      return await this.runLocked(gitDir, options);
    } catch (error) {
      return { status: 'problem', problem: toProblem(error) };
    } finally {
      await lock.release();
    }
  }

  private async runLocked(gitDir: string, options: SyncOptions): Promise<SyncResult> {
    const branch = await this.preflight(gitDir);
    const { committed, skippedLarge } = await this.commitLocal();
    const remoteRef = `refs/remotes/${REMOTE}/${branch}`;

    let received: string[] = [];
    const conflictCopies: string[] = [];

    for (let attempt = 1; attempt <= MAX_PUSH_ATTEMPTS; attempt += 1) {
      await this.git.run(['fetch', '--prune', '--no-tags', REMOTE], { timeoutMs: NETWORK_TIMEOUT_MS });

      const local = await this.git.out(['rev-parse', 'HEAD']);
      const remote = await this.resolve(remoteRef);

      // Empty remote, or the branch was deleted there: publishing it again
      // loses nothing, since every commit on it came from here or was fetched.
      if (remote === undefined) {
        if (await this.push(branch)) {
          return this.ok(committed, true, received, conflictCopies, skippedLarge);
        }
        continue;
      }

      if (local === remote) {
        return this.ok(committed, false, received, conflictCopies, skippedLarge);
      }

      if (await this.isAncestor(remote, local)) {
        if (await this.push(branch)) {
          return this.ok(committed, true, received, conflictCopies, skippedLarge);
        }
        continue;
      }

      if (await this.isAncestor(local, remote)) {
        await this.guardDeletions(local, remote, options);
        received = [...received, ...(await this.changedPaths(local, remote))];
        await this.checkout(remote);
        return this.ok(committed, false, received, conflictCopies, skippedLarge);
      }

      const base = await this.mergeBase(local, remote);
      if (base === undefined && options.allowUnrelatedHistories !== true) {
        throw new SyncStop(
          problem(
            'history-rewritten',
            'The sync repository has a different history from this device, as if it was replaced or force-pushed.',
            'Nothing was changed. Connect it again from GitPad: Set Up Sync to merge both sets of notes.',
          ),
        );
      }

      const merged = await this.merge(local, remote, base === undefined);
      await this.guardDeletions(local, merged.commit, options);
      received = [...received, ...(await this.changedPaths(local, merged.commit))];
      conflictCopies.push(...merged.copies);
      await this.checkout(merged.commit);

      if (await this.push(branch)) {
        return this.ok(committed, true, received, conflictCopies, skippedLarge);
      }
    }

    return { status: 'problem', problem: problem('push-race', 'Other devices kept pushing at the same moment. GitPad will retry shortly.') };
  }

  private ok(
    committed: boolean,
    pushed: boolean,
    received: readonly string[],
    conflictCopies: readonly string[],
    skippedLarge: readonly string[],
  ): SyncResult {
    return { status: 'ok', committed, pushed, received: [...new Set(received)], conflictCopies, skippedLarge };
  }

  // ---- pre-flight ----------------------------------------------------------

  /**
   * Refuses to touch a repository someone has been using by hand. Every check
   * here is a state GitPad cannot reason about safely; stopping with an
   * explanation is always better than guessing.
   */
  private async preflight(gitDir: string): Promise<string> {
    const head = await this.git.run(['symbolic-ref', '-q', '--short', 'HEAD'], { allowFailure: true });
    if (head.code !== 0) {
      throw new SyncStop(
        problem('detached-head', 'The vault repository is not on a branch (detached HEAD).', 'Check out your notes branch in a terminal, then sync again.'),
      );
    }
    const current = head.stdout.trim();

    const expected = (await this.git.run(['config', '--get', BRANCH_CONFIG], { allowFailure: true })).stdout.trim();
    if (expected !== '' && expected !== current) {
      throw new SyncStop(
        problem('wrong-branch', `GitPad syncs the "${expected}" branch, but "${current}" is checked out.`, `Run \`git checkout ${expected}\` in the vault folder.`),
      );
    }

    for (const marker of ['MERGE_HEAD', 'rebase-merge', 'rebase-apply', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG']) {
      if (await exists(path.join(gitDir, marker))) {
        throw new SyncStop(
          problem('operation-in-progress', 'A git operation (merge, rebase, cherry-pick) is half-finished in the vault.', 'Finish or abort it in a terminal, then sync again.'),
        );
      }
    }

    await this.clearStaleIndexLock(gitDir);

    if ((await this.git.out(['ls-files', '--unmerged'])) !== '') {
      throw new SyncStop(
        problem('unresolved-conflicts', 'The vault has unresolved git conflicts from a manual merge.', 'Resolve them in a terminal, then sync again.'),
      );
    }

    if ((await this.git.run(['remote', 'get-url', REMOTE], { allowFailure: true })).code !== 0) {
      throw new SyncStop(problem('no-remote', 'This vault is not connected to a sync repository.', 'Run GitPad: Set Up Sync.'));
    }

    return current;
  }

  /** A crash mid-commit leaves `index.lock` behind and blocks git forever. */
  private async clearStaleIndexLock(gitDir: string): Promise<void> {
    const lockPath = path.join(gitDir, 'index.lock');
    const stat = await fsp.stat(lockPath).catch(() => undefined);
    if (stat !== undefined && Date.now() - stat.mtimeMs > 2 * 60_000) {
      this.log('Removing a stale index.lock left by a crashed git process.');
      await fsp.rm(lockPath, { force: true });
    }
  }

  // ---- local commit --------------------------------------------------------

  private async commitLocal(): Promise<{ committed: boolean; skippedLarge: string[] }> {
    await this.git.run(['add', '--all']);

    const staged = splitZ(await this.git.out(['diff', '--cached', '--name-only', '-z', '--no-renames', '--diff-filter=AM']));
    const skippedLarge: string[] = [];
    for (const file of staged) {
      const stat = await fsp.stat(path.join(this.root, file)).catch(() => undefined);
      if (stat !== undefined && stat.size > MAX_FILE_BYTES) {
        skippedLarge.push(file);
        await this.git.run(['rm', '--cached', '-q', '--', file]);
      }
    }

    const changed = splitZ(await this.git.out(['diff', '--cached', '--name-only', '-z']));
    if (changed.length === 0) {
      return { committed: false, skippedLarge };
    }

    await this.git.run(['commit', '-q', '--no-verify', '-F', '-'], { input: this.commitMessage(changed) });
    return { committed: true, skippedLarge };
  }

  private commitMessage(changed: readonly string[]): string {
    const notes = changed.filter((file) => fileRule(file) === 'note');
    const subject =
      notes.length === 1
        ? `Edit ${path.posix.basename(notes[0]!)}`
        : notes.length > 1
          ? `Update ${notes.length} notes`
          : `Update ${changed.length} file${changed.length === 1 ? '' : 's'}`;
    // The trailer is machine-readable on purpose: it says which device wrote
    // each commit, which is what conflict-copy names are built from.
    return `${subject}\n\nGitPad-Device: ${this.device}\n`;
  }

  // ---- merge ---------------------------------------------------------------

  private async merge(local: string, remote: string, unrelated: boolean): Promise<{ commit: string; copies: string[] }> {
    const args = ['merge-tree', '--write-tree', '-z', '--no-messages'];
    if (unrelated) {
      args.push('--allow-unrelated-histories');
    }
    const result = await this.git.run([...args, local, remote], { allowFailure: true });
    if (result.code !== 0 && result.code !== 1) {
      throw new SyncStop(problem('unknown', 'Git could not merge the two versions of the vault.', 'Open the GitPad output log for details.', result.stderr));
    }

    const fields = result.stdout.split('\0');
    const tree = fields[0]!;
    const conflicts = parseConflicts(fields.slice(1));

    let finalTree = tree;
    const copies: string[] = [];

    if (conflicts.size > 0) {
      const taken = new Set(splitZ(await this.git.out(['ls-tree', '-r', '--name-only', '-z', tree])));
      const theirDevice = await this.deviceOf(remote);
      const updates: { mode: string; oid: string; path: string }[] = [];

      for (const [file, entry] of conflicts) {
        for (const update of await this.settle(file, entry, taken, theirDevice)) {
          updates.push(update);
          if (update.path !== file) {
            copies.push(update.path);
            taken.add(update.path);
            this.log(`Kept both versions of "${file}"; the other device's version is "${update.path}".`);
          }
        }
      }

      finalTree = await this.writeTree(tree, updates);
    }

    const message = `Merge notes from ${REMOTE}\n\nGitPad-Device: ${this.device}\n`;
    const commit = await this.git.out(['commit-tree', finalTree, '-p', local, '-p', remote, '-F', '-'], { input: message });
    return { commit, copies };
  }

  /**
   * What ends up in the tree for one file git could not merge.
   *
   * Every stage either side has is placed somewhere. That is the invariant:
   * a modify/delete keeps the modification, an add/add or a real overlap keeps
   * ours at the path and theirs beside it.
   */
  private async settle(
    file: string,
    entry: ConflictEntry,
    taken: ReadonlySet<string>,
    theirDevice: string,
  ): Promise<{ mode: string; oid: string; path: string }[]> {
    const { ours, theirs, base } = entry;

    if (ours !== undefined && theirs === undefined) {
      return [{ ...ours, path: file }];
    }
    if (theirs !== undefined && ours === undefined) {
      return [{ ...theirs, path: file }];
    }
    if (ours === undefined || theirs === undefined || ours.oid === theirs.oid) {
      return ours === undefined ? [] : [{ ...ours, path: file }];
    }

    const resolved = await this.resolveByRule(file, base, ours, theirs);
    if (resolved !== undefined) {
      return [{ mode: ours.mode, oid: resolved, path: file }];
    }

    const copy = conflictCopyPath(file, theirDevice, this.now().toISOString(), taken);
    return [
      { ...ours, path: file },
      { ...theirs, path: copy },
    ];
  }

  private async resolveByRule(
    file: string,
    base: ConflictStage | undefined,
    ours: ConflictStage,
    theirs: ConflictStage,
  ): Promise<string | undefined> {
    const rule = fileRule(file);
    if (rule === 'other') {
      return undefined;
    }
    if (rule === 'metadata') {
      return ours.oid;
    }

    const [oursText, theirsText] = await Promise.all([this.blob(ours.oid), this.blob(theirs.oid)]);
    if (rule === 'order') {
      return this.writeBlob(unionOrder(oursText, theirsText));
    }
    if (rule === 'lines') {
      return this.writeBlob(unionLines(oursText, theirsText));
    }

    const baseText = base === undefined ? '' : await this.blob(base.oid);
    const [b, o, t] = alignUpdatedField([baseText, oursText, theirsText]);
    const merged = await this.mergeText(b, o, t);
    return merged === undefined ? undefined : this.writeBlob(merged);
  }

  /** `git merge-file` on scratch files. Undefined when the texts truly overlap. */
  private async mergeText(base: string, ours: string, theirs: string): Promise<string | undefined> {
    if (ours === theirs) {
      return ours;
    }
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'gitpad-merge-'));
    try {
      const files = ['ours', 'base', 'theirs'].map((name) => path.join(dir, name));
      await Promise.all([
        fsp.writeFile(files[0]!, ours),
        fsp.writeFile(files[1]!, base),
        fsp.writeFile(files[2]!, theirs),
      ]);
      const result = await this.git.run(['merge-file', '-p', ...files], { allowFailure: true });
      return result.code === 0 ? result.stdout : undefined;
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  }

  private async writeTree(tree: string, updates: readonly { mode: string; oid: string; path: string }[]): Promise<string> {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'gitpad-index-'));
    const env = { GIT_INDEX_FILE: path.join(dir, 'index') };
    try {
      await this.git.run(['read-tree', tree], { env });
      const info = updates.map((u) => `${u.mode} ${u.oid}\t${u.path}`).join('\0') + '\0';
      await this.git.run(['update-index', '-z', '--index-info'], { env, input: info });
      return await this.git.out(['write-tree'], { env });
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  }

  /** The device named in the incoming side's latest commit trailer. */
  private async deviceOf(commit: string): Promise<string> {
    const result = await this.git.run(['log', '-1', '--format=%(trailers:key=GitPad-Device,valueonly)', commit], { allowFailure: true });
    return result.stdout.trim() || 'another device';
  }

  // ---- safety --------------------------------------------------------------

  /**
   * A device with a broken vault, or a script gone wrong, can delete every note
   * in one push. Legitimate mass deletions are rare enough that asking first
   * costs almost nothing.
   */
  private async guardDeletions(from: string, to: string, options: SyncOptions): Promise<void> {
    if (options.allowMassDeletion === true) {
      return;
    }
    const deleted = splitZ(await this.git.out(['diff', '--name-only', '-z', '--diff-filter=D', '-M', from, to])).filter(countsTowardMassDeletion);
    if (deleted.length === 0) {
      return;
    }
    const total = splitZ(await this.git.out(['ls-tree', '-r', '--name-only', '-z', from])).filter(countsTowardMassDeletion).length;
    if (deleted.length > 20 || (deleted.length >= 5 && deleted.length * 2 > total)) {
      throw new SyncStop(
        problem(
          'mass-deletion',
          `Another device deleted ${deleted.length} of your ${total} notes. Sync paused before applying it.`,
          'Choose "Apply deletions" if that was intended. Nothing has been deleted yet.',
          deleted.join('\n'),
        ),
      );
    }
  }

  // ---- plumbing helpers ----------------------------------------------------

  private async push(branch: string): Promise<boolean> {
    const result = await this.git.run(['push', '--porcelain', REMOTE, `HEAD:refs/heads/${branch}`], {
      allowFailure: true,
      timeoutMs: NETWORK_TIMEOUT_MS,
    });
    if (result.code === 0) {
      await this.git.run(['branch', '--set-upstream-to', `${REMOTE}/${branch}`], { allowFailure: true });
      return true;
    }
    const reason = classifyGitOutput(`${result.stdout}\n${result.stderr}`);
    if (reason.kind === 'push-race') {
      this.log('Push raced another device; fetching and trying again.');
      return false;
    }
    throw new SyncStop(reason);
  }

  /** Moves the working tree forward. Refuses rather than overwrite an edit made mid-sync. */
  private async checkout(commit: string): Promise<void> {
    await this.git.run(['merge', '--ff-only', '-q', commit]);
  }

  private async resolve(ref: string): Promise<string | undefined> {
    const result = await this.git.run(['rev-parse', '-q', '--verify', `${ref}^{commit}`], { allowFailure: true });
    return result.code === 0 ? result.stdout.trim() : undefined;
  }

  private async isAncestor(ancestor: string, descendant: string): Promise<boolean> {
    return (await this.git.run(['merge-base', '--is-ancestor', ancestor, descendant], { allowFailure: true })).code === 0;
  }

  private async mergeBase(a: string, b: string): Promise<string | undefined> {
    const result = await this.git.run(['merge-base', a, b], { allowFailure: true });
    return result.code === 0 ? result.stdout.trim() : undefined;
  }

  private async changedPaths(from: string, to: string): Promise<string[]> {
    return splitZ(await this.git.out(['diff', '--name-only', '-z', from, to]));
  }

  private async blob(oid: string): Promise<string> {
    return (await this.git.run(['cat-file', 'blob', oid])).stdout;
  }

  private async writeBlob(text: string): Promise<string> {
    return this.git.out(['hash-object', '-w', '--stdin'], { input: text });
  }
}

function parseConflicts(fields: readonly string[]): Map<string, ConflictEntry> {
  const conflicts = new Map<string, ConflictEntry>();
  for (const field of fields) {
    const match = /^(\d{6}) ([0-9a-f]{40,64}) ([123])\t(.+)$/s.exec(field);
    if (match === null) {
      // The conflicted-file section has ended.
      break;
    }
    const [, mode, oid, stage, file] = match as unknown as [string, string, string, string, string];
    const entry = conflicts.get(file) ?? {};
    const value = { mode, oid };
    if (stage === '1') entry.base = value;
    if (stage === '2') entry.ours = value;
    if (stage === '3') entry.theirs = value;
    conflicts.set(file, entry);
  }
  return conflicts;
}

function splitZ(output: string): string[] {
  return output.split('\0').filter((part) => part !== '');
}

async function exists(file: string): Promise<boolean> {
  return (await fsp.stat(file).catch(() => undefined)) !== undefined;
}
