import * as path from 'node:path';

import * as vscode from 'vscode';

/**
 * Watches one note file for changes made outside the editor (git pulling
 * another device's edits, mostly).
 *
 * A RelativePattern, not the path as a string glob. A string glob only filters
 * events from the watchers VS Code already runs for workspace folders, and a
 * vault usually isn't one -- so the watcher never fired and a pulled edit never
 * reached the open editor. A RelativePattern makes VS Code watch that folder.
 */
export function watchNoteFile(uri: vscode.Uri): vscode.FileSystemWatcher {
  return vscode.workspace.createFileSystemWatcher(
    new vscode.RelativePattern(vscode.Uri.file(path.dirname(uri.fsPath)), path.basename(uri.fsPath)),
  );
}
