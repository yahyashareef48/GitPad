import * as assert from 'node:assert/strict';

import * as vscode from 'vscode';

/*
 * Proves the extension is wired into VS Code correctly. These assertions cannot
 * be made from a unit test: they are about the manifest and the host, not about
 * our own logic.
 */

const EXTENSION_ID = 'YahyaShareef.gitpad';

describe('GitPad extension', () => {
  it('is installed and activates', async () => {
    const extension = vscode.extensions.getExtension(EXTENSION_ID);
    assert.ok(extension, `extension ${EXTENSION_ID} was not found`);

    await extension.activate();

    assert.equal(extension.isActive, true);
  });

  it('contributes the sidebar view into its own activity bar container', () => {
    const extension = vscode.extensions.getExtension(EXTENSION_ID);
    assert.ok(extension);

    const contributes = extension.packageJSON.contributes;

    const containers = contributes?.viewsContainers?.activitybar ?? [];
    assert.ok(
      containers.some((container: { id: string }) => container.id === 'gitpad'),
      'expected a "gitpad" activity bar container',
    );

    // The view id must match SidebarViewProvider.viewType, or the view renders
    // as a permanently empty panel with no error anywhere.
    const views = contributes?.views?.gitpad ?? [];
    assert.ok(
      views.some((view: { id: string }) => view.id === 'gitpad.sidebar'),
      'expected a "gitpad.sidebar" view',
    );
  });
});

describe('GitPad sync wiring', () => {
  it('registers every sync command', async () => {
    const commands = await vscode.commands.getCommands(true);
    for (const id of ['gitpad.sync.setup', 'gitpad.sync.now', 'gitpad.sync.turnOff', 'gitpad.sync.disconnect', 'gitpad.sync.menu']) {
      assert.ok(commands.includes(id), `missing command ${id}`);
    }
  });

  // Plan 3.9: sync disabled means zero git and zero network. Off by default,
  // and only Set Up Sync turns it on -- after a repository is connected.
  it('ships with sync off', () => {
    const enabled = vscode.workspace.getConfiguration('gitpad.sync').inspect<boolean>('enabled');
    assert.equal(enabled?.defaultValue, false);
  });
});
