import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { classifyRemote } from '../../src/sync/connect';
import { alignUpdatedField, conflictCopyPath, unionLines } from '../../src/sync/mergeRules';
import { classifyGitOutput } from '../../src/sync/problems';
import { parseRemote, publicApiUrl } from '../../src/sync/remoteUrl';
import type { SyncResult } from '../../src/sync/SyncEngine';
import { SyncLock } from '../../src/sync/SyncLock';
import { SyncQueue, type QueueEvent } from '../../src/sync/SyncQueue';
import { checkVisibility } from '../../src/sync/visibility';

describe('classifyGitOutput (catalogue A/F)', () => {
  const cases: [string, string, boolean][] = [
    ["fatal: unable to access 'https://github.com/x/y.git/': Could not resolve host: github.com", 'offline', true],
    ['fatal: could not read Username for \'https://github.com\': terminal prompts disabled', 'auth', false],
    ['git@github.com: Permission denied (publickey).', 'auth', false],
    ['Host key verification failed.', 'host-key', false],
    ['ERROR: Repository not found.', 'not-found', false],
    ['remote: Permission to x/y.git denied to someone.', 'read-only', false],
    ['remote: error: GH006: Protected branch update failed', 'protected-branch', false],
    ['remote: error: GH001: Large files detected.', 'too-large', false],
    ['! [rejected]        HEAD -> main (fetch first)', 'push-race', true],
    // GitHub's answer when two pushes land in the same instant.
    ["!\tHEAD:refs/heads/main\t[remote rejected] (cannot lock ref 'refs/heads/main': is at cb24c3b but expected b8a3ae7)", 'push-race', true],
    ['error: Your local changes to the following files would be overwritten by merge:', 'busy', true],
    ['The requested URL returned error: 503', 'server-error', true],
    ['*** Please tell me who you are.', 'identity', false],
    ['something nobody has seen before', 'unknown', false],
  ];

  it.each(cases)('%s', (stderr, kind, transient) => {
    const result = classifyGitOutput(stderr);
    expect(result).toMatchObject({ kind, transient });
    expect(result.message).not.toBe('');
  });

  it('every non-transient problem tells the user how to fix it', () => {
    for (const [stderr] of cases) {
      const result = classifyGitOutput(stderr);
      if (!result.transient) {
        expect(result.fix, result.kind).toBeTruthy();
      }
    }
  });
});

describe('parseRemote (B13)', () => {
  it.each([
    ['owner/name', 'https://github.com/owner/name.git', 'github'],
    ['https://github.com/owner/name', 'https://github.com/owner/name.git', 'github'],
    ['https://github.com/owner/name.git', 'https://github.com/owner/name.git', 'github'],
    ['https://github.com/owner/name/tree/main/docs', 'https://github.com/owner/name.git', 'github'],
    ['git@github.com:owner/name.git', 'git@github.com:owner/name.git', 'github'],
    ['https://gitlab.com/group/sub/name', 'https://gitlab.com/group/sub/name.git', 'gitlab'],
    ['https://gitlab.com/group/name/-/tree/main', 'https://gitlab.com/group/name.git', 'gitlab'],
    ['https://codeberg.org/me/notes', 'https://codeberg.org/me/notes.git', 'gitea'],
    ['ssh://git@git.example.com:2222/me/notes.git', 'ssh://git@git.example.com:2222/me/notes.git', 'other'],
  ])('%s', (input, cloneUrl, kind) => {
    expect(parseRemote(input)).toMatchObject({ cloneUrl, kind });
  });

  it('rejects things that are not repositories', () => {
    expect(parseRemote('')).toBeUndefined();
    expect(parseRemote('https://github.com/justowner')).toBeUndefined();
    expect(parseRemote('hello world')).toBeUndefined();
  });

  it('builds the anonymous privacy-check URL per host', () => {
    expect(publicApiUrl(parseRemote('owner/name')!)).toBe('https://api.github.com/repos/owner/name');
    expect(publicApiUrl(parseRemote('https://gitlab.com/g/n')!)).toBe('https://gitlab.com/api/v4/projects/g%2Fn');
    expect(publicApiUrl(parseRemote('https://git.example.com/a/b')!)).toBeUndefined();
  });
});

describe('checkVisibility (B8/F14)', () => {
  const repo = parseRemote('owner/name')!;
  const respond = (status: number) => (async () => new Response('{}', { status })) as unknown as typeof fetch;

  it('200 to an anonymous request means public', async () => {
    expect(await checkVisibility(repo, respond(200))).toBe('public');
  });
  it('404 means private', async () => {
    expect(await checkVisibility(repo, respond(404))).toBe('private');
  });
  it('anything else, including offline, is unknown rather than public', async () => {
    expect(await checkVisibility(repo, respond(403))).toBe('unknown');
    expect(await checkVisibility(repo, (async () => { throw new Error('offline'); }) as unknown as typeof fetch)).toBe('unknown');
  });
});

describe('classifyRemote (B5-B7, B15)', () => {
  it('sorts repositories by what is in them', () => {
    expect(classifyRemote([], '')).toBe('empty');
    expect(classifyRemote(['README.md', 'LICENSE'], '')).toBe('empty');
    expect(classifyRemote(['.gitpad/config.json', 'a.pad'], '')).toBe('vault');
    expect(classifyRemote(['src/index.ts', 'README.md'], '')).toBe('foreign');
    expect(classifyRemote(['.gitmodules', 'x'], '')).toBe('unsupported');
    expect(classifyRemote(['.gitattributes'], '*.png filter=lfs diff=lfs')).toBe('unsupported');
  });
});

describe('merge rules', () => {
  it('aligns `updated` to the latest of the three versions', () => {
    const v = (stamp: string, body: string) => `---\ncreated: c\nupdated: ${stamp}\n---\n\n${body}`;
    const [b, o, t] = alignUpdatedField([v('2026-01-01', 'x'), v('2026-03-01', 'y'), v('2026-02-01', 'z')]);
    expect([b, o, t]).toEqual([v('2026-03-01', 'x'), v('2026-03-01', 'y'), v('2026-03-01', 'z')]);
  });

  it('never touches `updated:` outside the frontmatter', () => {
    const text = 'no frontmatter\nupdated: in the body\n';
    expect(alignUpdatedField([text, text, text])).toEqual([text, text, text]);
  });

  it('unions .gitignore lines', () => {
    expect(unionLines('a\nb\n', 'b\nc\n')).toBe('a\nb\nc\n');
  });

  it('names conflict copies uniquely beside the original', () => {
    const taken = new Set(['Notes/x (conflict from Laptop, 2026-12-05).pad']);
    expect(conflictCopyPath('Notes/x.pad', 'Laptop', '2026-12-05T10:00:00Z', taken)).toBe(
      'Notes/x (conflict from Laptop, 2026-12-05) 2.pad',
    );
    expect(conflictCopyPath('x.pad', 'a:b/c', '2026-12-05T10:00:00Z', new Set())).toBe('x (conflict from abc, 2026-12-05).pad');
  });
});

describe('SyncQueue (M6)', () => {
  afterEach(() => vi.useRealTimers());

  const ok: SyncResult = { status: 'ok', committed: false, pushed: false, received: [], conflictCopies: [], skippedLarge: [] };
  const offline: SyncResult = { status: 'problem', problem: { kind: 'offline', transient: true, message: 'offline' } };
  const auth: SyncResult = { status: 'problem', problem: { kind: 'auth', transient: false, message: 'auth' } };

  function setup(results: SyncResult[]) {
    vi.useFakeTimers();
    const events: QueueEvent[] = [];
    let runs = 0;
    const queue = new SyncQueue(
      async () => {
        runs += 1;
        return results.shift() ?? ok;
      },
      (event) => events.push(event),
      { idleDelayMs: 5_000 },
    );
    return { queue, events, runs: () => runs };
  }

  it('waits for the user to stop typing, resetting on each edit', async () => {
    const { queue, runs } = setup([]);
    queue.poke();
    await vi.advanceTimersByTimeAsync(4_000);
    queue.poke();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(runs()).toBe(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(runs()).toBe(1);
  });

  it('coalesces requests during a run into exactly one more run', async () => {
    const { queue, runs } = setup([]);
    queue.request();
    queue.request();
    queue.request();
    await vi.runAllTimersAsync();
    expect(runs()).toBe(2);
  });

  it('retries transient problems with growing backoff', async () => {
    const { queue, runs } = setup([offline, offline, ok]);
    queue.request();
    await vi.advanceTimersByTimeAsync(0);
    expect(runs()).toBe(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(runs()).toBe(2);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(runs()).toBe(2);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(runs()).toBe(3);
  });

  it('pauses on a problem only the user can fix, until they ask again', async () => {
    const { queue, runs } = setup([auth]);
    queue.request();
    await vi.runAllTimersAsync();
    expect(queue.isPaused).toBe(true);
    queue.poke();
    await vi.runAllTimersAsync();
    expect(runs()).toBe(1);
    queue.request();
    await vi.runAllTimersAsync();
    expect(runs()).toBe(2);
  });
});

describe('SyncLock (F3/F4)', () => {
  it('lets one holder in, and takes over a lock left by a dead process', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'gitpad-lock-'));
    const file = path.join(dir, 'lock');
    const first = new SyncLock(file);
    const second = new SyncLock(file);

    expect(await first.acquire()).toBe(true);
    expect(await second.acquire()).toBe(false);
    await first.release();
    expect(await second.acquire()).toBe(true);
    await second.release();

    await fsp.writeFile(file, JSON.stringify({ pid: 2 ** 22 + 12_345, at: Date.now() }));
    expect(await first.acquire()).toBe(true);
    await first.release();
    await fsp.rm(dir, { recursive: true, force: true });
  });
});
