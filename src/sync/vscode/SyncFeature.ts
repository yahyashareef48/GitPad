import * as vscode from 'vscode';

import type { OutputChannelLogger } from '../../platform/OutputChannelLogger';
import type { SyncStatusDto } from '../../shared/protocol';
import type { VaultController } from '../../ui/vault/VaultController';
import { disconnect } from '../connect';
import { Git } from '../Git';
import { REMOTE } from '../SyncEngine';
import { SyncController } from './SyncController';
import { runSyncSetup } from './SyncSetup';

/*
 * Sync's entry point, loaded only when sync is on or a sync command runs --
 * so a user who never syncs never loads it (plan 3.1).
 *
 * Owns the one SyncController for whichever vault is open, and the commands.
 * `gitpad.sync.enabled` is the switch; the repository itself (its `origin`)
 * is the record of WHERE to sync, so there is no second copy to drift.
 */

const OFF: SyncStatusDto = { state: 'off', conflicts: [], changed: false };

export class SyncFeature implements vscode.Disposable {
  private controller: SyncController | undefined;
  private controllerRoot: string | undefined;
  private readonly subscriptions: vscode.Disposable[] = [];

  public constructor(
    private readonly vault: VaultController,
    private readonly logger: OutputChannelLogger,
    private readonly onStatus: (status: SyncStatusDto) => void,
  ) {
    this.subscriptions.push(
      vault.onDidChangeState(() => void this.reconcile()),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration('gitpad.sync.enabled')) void this.reconcile();
      }),
    );
    void this.reconcile();
  }

  public async setup(): Promise<void> {
    const root = this.root();
    if (root === undefined) {
      void vscode.window.showInformationMessage('Open or create a vault first, then set up sync.');
      return;
    }
    const repo = await runSyncSetup(root, this.logger);
    if (repo === undefined) {
      return;
    }
    this.stop();
    await vscode.workspace.getConfiguration('gitpad.sync').update('enabled', true, vscode.ConfigurationTarget.Global);
    // The first run is the only one allowed to join two unrelated histories:
    // that is exactly "this vault's notes meet the repository's notes".
    this.begin(root, { allowUnrelatedHistories: true });
    void vscode.window.showInformationMessage(
      `Sync is on. Notes sync with ${repo.fullName} a few seconds after you stop typing.`,
    );
  }

  public syncNow(): void {
    if (this.controller === undefined) {
      void this.offerSetup('Sync is off for this vault.');
      return;
    }
    this.controller.syncNow();
  }

  public async turnOff(): Promise<void> {
    await vscode.workspace.getConfiguration('gitpad.sync').update('enabled', false, vscode.ConfigurationTarget.Global);
    this.stop();
    void vscode.window.showInformationMessage('Sync is off. Your notes and their history stay in the vault folder.');
  }

  public async disconnect(): Promise<void> {
    const root = this.root();
    if (root === undefined) return;
    const choice = await vscode.window.showWarningMessage(
      'Disconnect this vault from its sync repository? Notes and local history stay. Nothing is deleted on the host.',
      { modal: true },
      'Disconnect',
    );
    if (choice !== 'Disconnect') return;
    await disconnect(root);
    await this.turnOff();
  }

  public async menu(): Promise<void> {
    const auto = vscode.workspace.getConfiguration('gitpad.sync').get<boolean>('auto', true);
    const picked = await vscode.window.showQuickPick(
      [
        { label: '$(sync) Sync Now', id: 'now' },
        { label: auto ? '$(debug-pause) Pause Auto-Sync' : '$(play) Resume Auto-Sync', id: 'auto' },
        { label: '$(output) Show Sync Log', id: 'log' },
        { label: '$(repo) Change Sync Repository…', id: 'setup' },
        { label: '$(circle-slash) Turn Off Sync', id: 'off' },
      ],
      { title: 'GitPad Sync', placeHolder: this.controller?.current.message },
    );
    switch (picked?.id) {
      case 'now':
        return this.syncNow();
      case 'auto':
        await vscode.workspace.getConfiguration('gitpad.sync').update('auto', !auto, vscode.ConfigurationTarget.Global);
        return;
      case 'log':
        return this.logger.show();
      case 'setup':
        return this.setup();
      case 'off':
        return this.turnOff();
    }
  }

  public dispose(): void {
    this.stop();
    for (const subscription of this.subscriptions) subscription.dispose();
  }

  /** Brings the running controller in line with the setting and the open vault. */
  private async reconcile(): Promise<void> {
    const root = this.root();
    const enabled = vscode.workspace.getConfiguration('gitpad.sync').get<boolean>('enabled', false);

    if (vscode.env.uiKind === vscode.UIKind.Web) {
      this.stop();
      this.onStatus({ ...OFF, state: 'unavailable', message: 'Sync needs desktop VS Code.' });
      return;
    }
    if (root === undefined || !enabled) {
      this.stop();
      return;
    }
    if (this.controller !== undefined && this.controllerRoot === root) {
      return;
    }
    // A different vault was opened: its sync is a different repository.
    this.stop();
    const connected = (await new Git(root).run(['remote', 'get-url', REMOTE], { allowFailure: true }).catch(() => undefined))?.code === 0;
    // Setup may have started this vault's controller while we awaited git.
    if (this.controller !== undefined && this.controllerRoot === root) {
      return;
    }
    if (!connected) {
      // Enabled globally, but this vault was never connected.
      this.onStatus({ ...OFF, message: 'This vault is not connected to a repository yet.' });
      return;
    }
    this.begin(root);
  }

  private begin(root: string, options = {}): void {
    // Exactly one controller, ever: two would race each other for the sync
    // lock and both report status.
    this.controller?.dispose();
    this.controllerRoot = root;
    this.controller = new SyncController(root, this.logger, this.onStatus);
    this.controller.start(options);
  }

  private stop(): void {
    this.controller?.dispose();
    this.controller = undefined;
    this.controllerRoot = undefined;
    this.onStatus(OFF);
  }

  private root(): string | undefined {
    const state = this.vault.state;
    return state.kind === 'ready' ? state.root : undefined;
  }

  private async offerSetup(reason: string): Promise<void> {
    const choice = await vscode.window.showInformationMessage(`${reason} Set it up to sync notes between your devices.`, 'Set Up Sync');
    if (choice === 'Set Up Sync') await this.setup();
  }
}
