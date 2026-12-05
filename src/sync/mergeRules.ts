import * as path from 'node:path';

import { parseOrderFile, serializeOrderFile } from '../core/ordering/orderFile';
import { METADATA_DIR, NOTE_EXTENSION, ORDER_FILENAME, TRASH_DIR } from '../core/vault/VaultLayout';

/*
 * File-type rules applied only where git's own merge gave up on a file.
 *
 * Git merges everything it can. These exist for the handful of files where a
 * git "conflict" is not a real disagreement between two people, and turning it
 * into a conflict copy would be noise:
 *
 *   - Notes: every save rewrites `updated:` in the frontmatter, so two devices
 *     editing different paragraphs of one note ALWAYS collide on that line.
 *   - `.gitpad-order`: an advisory list (plan section 2.7); a union is correct.
 *   - `.gitignore`: a set of patterns; a union of lines is correct.
 *   - `.gitpad/` metadata: device-irrelevant, ours is as good as theirs.
 *
 * Anything else that conflicts keeps both versions. That rule lives in
 * SyncEngine and is never bypassed here.
 */

export type FileRule = 'note' | 'order' | 'lines' | 'metadata' | 'other';

export function fileRule(filePath: string): FileRule {
  const normalized = filePath.replace(/\\/g, '/');
  if (path.posix.basename(normalized) === ORDER_FILENAME) {
    return 'order';
  }
  if (normalized === '.gitignore') {
    return 'lines';
  }
  if (normalized.startsWith(`${METADATA_DIR}/`)) {
    return 'metadata';
  }
  if (normalized.endsWith(NOTE_EXTENSION)) {
    return 'note';
  }
  return 'other';
}

const UPDATED_LINE = /^updated:[ \t]*(.*?)[ \t]*$/m;

/**
 * Sets `updated:` to the latest of the three versions in all of them, so the
 * line no longer differs and git's line merge can decide on the body alone.
 */
export function alignUpdatedField(
  versions: readonly [string, string, string],
): [string, string, string] {
  const stamps = versions
    .map((text) => frontmatterOf(text)?.match(UPDATED_LINE)?.[1])
    .filter((value): value is string => value !== undefined && value !== '');

  if (stamps.length === 0) {
    return [...versions];
  }

  // ISO 8601 UTC strings sort chronologically as plain strings.
  const latest = stamps.reduce((a, b) => (b > a ? b : a));

  return versions.map((text) => {
    const block = frontmatterOf(text);
    if (block === undefined || !UPDATED_LINE.test(block)) {
      return text;
    }
    return text.replace(block, block.replace(UPDATED_LINE, `updated: ${latest}`));
  }) as [string, string, string];
}

function frontmatterOf(text: string): string | undefined {
  const start = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  return /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.exec(text.slice(start))?.[0];
}

/** Ours first, then anything only theirs listed. Never a conflict. */
export function unionOrder(ours: string, theirs: string): string {
  const names = [...parseOrderFile(ours)];
  const seen = new Set(names);
  for (const name of parseOrderFile(theirs)) {
    if (!seen.has(name)) {
      seen.add(name);
      names.push(name);
    }
  }
  return serializeOrderFile(names);
}

/** Ours, then any line only theirs has. */
export function unionLines(ours: string, theirs: string): string {
  const lines = ours.split(/\r?\n/);
  if (lines[lines.length - 1] === '') {
    lines.pop();
  }
  const seen = new Set(lines);
  for (const line of theirs.split(/\r?\n/)) {
    if (line !== '' && !seen.has(line)) {
      seen.add(line);
      lines.push(line);
    }
  }
  return `${lines.join('\n')}\n`;
}

/**
 * `Folder/Note (conflict from LAPTOP, 2026-12-05).pad`, made unique against
 * paths already taken. The copy sits next to the original so the user finds it
 * where they were looking.
 */
export function conflictCopyPath(
  original: string,
  device: string,
  dateIso: string,
  taken: ReadonlySet<string>,
): string {
  const dir = path.posix.dirname(original);
  const ext = path.posix.extname(original);
  const stem = path.posix.basename(original, ext);
  const label = `${stem} (conflict from ${sanitizeDevice(device)}, ${dateIso.slice(0, 10)})`;

  for (let n = 1; ; n += 1) {
    const name = n === 1 ? `${label}${ext}` : `${label} ${n}${ext}`;
    const candidate = dir === '.' ? name : `${dir}/${name}`;
    if (!taken.has(candidate)) {
      return candidate;
    }
  }
}

function sanitizeDevice(device: string): string {
  const cleaned = device.replace(/[\\/:*?"<>|()]/g, '').trim();
  return cleaned === '' ? 'another device' : cleaned;
}

export function isConflictCopy(filePath: string): boolean {
  return /\(conflict from [^)]*\)(?: \d+)?\.[^./]+$/.test(filePath);
}

/** Deletions inside the trash are emptying it, which is the trash doing its job. */
export function countsTowardMassDeletion(filePath: string): boolean {
  return filePath.endsWith(NOTE_EXTENSION) && !filePath.startsWith(`${TRASH_DIR}/`);
}
