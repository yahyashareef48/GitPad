import * as assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import * as vscode from 'vscode';

import { watchNoteFile } from '../../src/ui/editor/watchNoteFile';

/*
 * An open note must hear about edits made outside VS Code -- that is how a
 * synced change from another device reaches the editor. The vault here is a
 * temp folder that is NOT a workspace folder, the normal GitPad setup and the
 * one where a plain string glob silently never fired.
 */

describe('watchNoteFile', () => {
  let root: string;

  beforeEach(async () => {
    root = await fsp.mkdtemp(path.join(os.tmpdir(), 'gitpad-watch-'));
  });

  afterEach(async () => {
    await fsp.rm(root, { recursive: true, force: true });
  });

  it('fires when the file is changed outside the editor', async () => {
    const file = path.join(root, 'Trip.pad');
    await fsp.writeFile(file, 'before');
    const watcher = watchNoteFile(vscode.Uri.file(file));

    try {
      const changed = new Promise<void>((resolve) => {
        watcher.onDidChange(() => resolve());
        watcher.onDidCreate(() => resolve());
      });
      // Give the watcher a moment to start before the write it should see.
      await new Promise((r) => setTimeout(r, 1000));
      await fsp.writeFile(file, 'after');

      const timeout = new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), 8000));
      assert.notEqual(await Promise.race([changed, timeout]), 'timeout', 'no change event for an outside-workspace note');
    } finally {
      watcher.dispose();
    }
  });
});
