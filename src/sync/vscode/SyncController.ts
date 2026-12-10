import * as path from 'node:path';

import * as vscode from 'vscode';

import type { OutputChannelLogger } from '../../platform/OutputChannelLogger';
import type { SyncStatusDto } from '../../shared/protocol';
import { Git } from '../Git';
import { isConflictCopy } from '../mergeRules';
import { problem, type SyncProblem } from '../problems';
import { parseRemote } from '../remoteUrl';
import { REMOTE, SyncEngine, type SyncOptions, type SyncResult } from '../SyncEngine';
import { SyncQueue } from '../SyncQueue';
import { checkVisibility } from '../visibility';

/*
 * Sync for one open vault: when to run (triggers → SyncQueue), what to show
 * (status bar, sidebar footer), and what to say when something needs the user.
 *
 * Messages follow one rule: a notification only for something the user must
 * act on, and only when it is NEW. Offline and push races stay in the status
 * bar; repeating "you're offline" every five seconds would be worse than
 * saying nothing.
 */

const VISIBILITY_RECHECK_MS = 60 * 60_000;

export class SyncController implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  private readonly engine: SyncEngine;
  private readonly queue: SyncQueue;
  private readonly statusBar = vscode.window.createStatusBarItem('gitpad.sync', vscode.StatusBarAlignment.Left, 0);
  private poll: ReturnType<typeof setInterval> | undefined;

  private status: SyncStatusDto = { state: 'idle', conflicts: [], changed: false };
  private lastProblemKind: string | undefined;
  private visibilityCheckedAt = 0;
  private nextRunOptions: SyncOptions = {};

  public constructor(
    private readonly root: string,
    private readonly logger: OutputChannelLogger,
    private readonly onStatus: (status: SyncStatusDto) => void,
  ) {
    // Hostnames like DESKTOP-8F3K2QX make poor names in conflict copies.
    const device = this.setting('deviceName', '').trim();
    this.engine = new SyncEngine(root, {
      device: device === '' ? undefined : device,
      log: (message) => logger.info(`[sync] ${message}`),
    });
    this.queue = new SyncQueue(
      () => this.runOnce(),
      (event) => {
        // Offline and paused outrank "pending": a new edit doesn't make the
        // network come back, so the footer keeps saying why sync is waiting.
        if (event.type === 'pending' && this.status.state !== 'offline' && this.status.state !== 'paused') {
          this.update({ state: 'pending', changed: false });
        }
        if (event.type === 'started') this.update({ state: 'syncing', changed: false });
        if (event.type === 'finished') void this.finished(event.result);
      },
      { idleDelayMs: this.setting('idleDelayMs', 5_000) },
    );

    this.statusBar.name = 'GitPad Sync';
    this.statusBar.command = 'gitpad.sync.menu';
    this.disposables.push(this.statusBar, this.watchVault(), this.watchFocus(), this.watchSettings());
    this.restartPoll();
  }

  public start(options: SyncOptions = {}): void {
    this.nextRunOptions = options;
    this.render();
    this.statusBar.show();
    this.queue.request();
  }

  public syncNow(options: SyncOptions = {}): void {
    this.nextRunOptions = options;
    this.queue.request();
  }

  public get current(): SyncStatusDto {
    return this.status;
  }

  public dispose(): void {
    this.queue.dispose();
    clearInterval(this.poll);
    for (const disposable of this.disposables) disposable.dispose();
  }

  // ---- triggers ------------------------------------------------------------

  /**
   * Its own watcher rather than the vault controller's event, because that one
   * also fires for `.git/` -- and every sync writes `.git/`, which would make
   * each sync schedule the next one, forever.
   *
   * Changes during a sync are NOT ignored. An edit saved while a sync runs is
   * real work the sync may already have committed past; dropping its event left
   * it unsynced until the next poll, minutes later. The cost is one follow-up
   * sync after a sync that pulled files -- that one writes only `.git/`, so it
   * ends there.
   */
  private watchVault(): vscode.Disposable {
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(this.root), '**/*'));
    const onChange = (uri: vscode.Uri) => {
      const relative = path.relative(this.root, uri.fsPath).split(path.sep);
      if (relative[0] === '.git' || !this.auto) {
        return;
      }
      this.queue.poke();
    };
    watcher.onDidChange(onChange);
    watcher.onDidCreate(onChange);
    watcher.onDidDelete(onChange);
    return watcher;
  }

  /** Coming back to the window is when other devices' work is most wanted. */
  private watchFocus(): vscode.Disposable {
    return vscode.window.onDidChangeWindowState((state) => {
      if (state.focused && this.auto) {
        this.queue.poke();
      }
    });
  }

  private watchSettings(): vscode.Disposable {
    return vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('gitpad.sync')) {
        this.queue.configure({ idleDelayMs: this.setting('idleDelayMs', 5_000) });
        this.restartPoll();
        this.render();
      }
    });
  }

  private restartPoll(): void {
    clearInterval(this.poll);
    const interval = Math.max(30_000, this.setting('pollIntervalMs', 5 * 60_000));
    this.poll = setInterval(() => {
      if (this.auto) this.queue.request();
    }, interval);
  }

  private get auto(): boolean {
    return this.setting('auto', true);
  }

  private setting<T>(key: string, fallback: T): T {
    return vscode.workspace.getConfiguration('gitpad.sync').get<T>(key, fallback);
  }

  // ---- running -------------------------------------------------------------

  private async runOnce(): Promise<SyncResult> {
    this.logger.debug('[sync] started');
    const options = this.nextRunOptions;
    this.nextRunOptions = {};

    const exposed = await this.checkPrivacy();
    if (exposed !== undefined) {
      return { status: 'problem', problem: exposed };
    }
    return this.engine.run(options);
  }

  /**
   * Plan 3.1: every sync verifies the repository is still private. Checked at
   * most hourly, because the anonymous API allows 60 requests an hour.
   */
  private async checkPrivacy(): Promise<SyncProblem | undefined> {
    if (Date.now() - this.visibilityCheckedAt < VISIBILITY_RECHECK_MS) {
      return undefined;
    }
    const url = await new Git(this.root).run(['remote', 'get-url', REMOTE], { allowFailure: true });
    const repo = parseRemote(url.stdout.trim());
    if (repo === undefined) {
      return undefined;
    }
    const visibility = await checkVisibility(repo);
    if (visibility === 'public') {
      return problem(
        'public-repo',
        `${repo.fullName} is now PUBLIC. Sync paused so your notes aren't published.`,
        'Make the repository private again, then choose Sync Now.',
      );
    }
    if (visibility === 'private') {
      this.visibilityCheckedAt = Date.now();
    }
    return undefined;
  }

  private async finished(result: SyncResult): Promise<void> {
    const conflicts = await this.listConflicts();

    if (result.status === 'ok') {
      const changed = result.committed || result.pushed || result.received.length > 0 || result.conflictCopies.length > 0;
      if (!changed) {
        this.logger.debug('[sync] up to date');
      } else {
        this.logger.info(
          `[sync] committed=${result.committed} pushed=${result.pushed} received=${result.received.length} conflictCopies=${result.conflictCopies.length}`,
        );
      }
      for (const copy of result.conflictCopies) {
        this.logger.info(`[sync] Both devices edited the same part of a note. Kept both: ${copy}`);
      }
      if (result.conflictCopies.length > 0) {
        void this.announceConflicts(result.conflictCopies);
      }
      if (result.skippedLarge.length > 0) {
        void vscode.window.showWarningMessage(
          `GitPad didn't sync ${result.skippedLarge.length} file(s) over 100 MB, because git hosts reject them: ${result.skippedLarge.join(', ')}`,
        );
      }
      this.lastProblemKind = undefined;
      this.update({ state: 'idle', lastSyncedAt: Date.now(), message: undefined, conflicts, changed });
      return;
    }

    const issue = result.problem;
    this.logger.warn(`[sync] ${issue.kind}: ${issue.message}`, issue.detail ?? '');
    const state = issue.kind === 'offline' ? 'offline' : issue.transient ? 'pending' : 'paused';
    this.update({ state, message: issue.message, conflicts, changed: !issue.transient });

    if (!issue.transient && issue.kind !== this.lastProblemKind) {
      void this.announceProblem(issue);
    }
    this.lastProblemKind = issue.kind;
  }

  private async announceProblem(issue: SyncProblem): Promise<void> {
    const actions = issue.kind === 'mass-deletion' ? ['Apply Deletions', 'Show Log'] : ['Sync Now', 'Show Log'];
    const text = issue.fix === undefined ? `GitPad sync: ${issue.message}` : `GitPad sync: ${issue.message} ${issue.fix}`;
    const choice = await vscode.window.showWarningMessage(text, ...actions);
    if (choice === 'Apply Deletions') this.syncNow({ allowMassDeletion: true });
    if (choice === 'Sync Now') this.syncNow();
    if (choice === 'Show Log') this.logger.show();
  }

  private async announceConflicts(copies: readonly string[]): Promise<void> {
    const first = copies[0]!;
    const original = path.basename(first).replace(/ \(conflict from [^)]*\)( \d+)?(?=\.[^.]+$)/, '').replace(/\.pad$/, '');
    const choice = await vscode.window.showInformationMessage(
      copies.length === 1
        ? `"${original}" was edited on two devices at once. GitPad kept both versions side by side, so nothing was lost.`
        : `${copies.length} notes were edited on two devices at once. GitPad kept both versions of each.`,
      'Open Other Version',
    );
    if (choice === 'Open Other Version') {
      await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(path.join(this.root, first)));
    }
  }

  private async listConflicts(): Promise<SyncStatusDto['conflicts']> {
    const files = await new Git(this.root).run(['ls-files', '-z'], { allowFailure: true });
    return files.stdout
      .split('\0')
      .filter((file) => file !== '' && isConflictCopy(file))
      .map((file) => ({ id: path.join(this.root, file), name: path.posix.basename(file) }));
  }

  // ---- display -------------------------------------------------------------

  private update(patch: Partial<SyncStatusDto>): void {
    this.status = { ...this.status, ...patch };
    this.render();
  }

  private render(): void {
    const { state, lastSyncedAt, message, conflicts } = this.status;
    const auto = this.auto ? '' : ' (auto-sync off)';
    const icon =
      conflicts.length > 0 && state === 'idle'
        ? '$(git-merge)'
        : { off: '$(circle-slash)', unavailable: '$(circle-slash)', idle: '$(check)', pending: '$(circle-outline)', syncing: '$(sync~spin)', offline: '$(debug-disconnect)', paused: '$(warning)' }[state];

    this.statusBar.text = conflicts.length > 0 ? `${icon} GitPad ${conflicts.length}` : `${icon} GitPad`;
    this.statusBar.tooltip =
      message ??
      (state === 'syncing'
        ? 'Syncing notes…'
        : state === 'pending'
          ? 'Changes will sync shortly'
          : lastSyncedAt !== undefined
            ? `Notes synced ${relativeTime(lastSyncedAt)}${auto}`
            : `GitPad sync${auto}`);
    this.statusBar.backgroundColor =
      state === 'paused' ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;

    this.onStatus(this.status);
  }
}

export function relativeTime(at: number): string {
  const seconds = Math.round((Date.now() - at) / 1000);
  if (seconds < 45) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  return hours < 24 ? `${hours}h ago` : `${Math.round(hours / 24)}d ago`;
}
