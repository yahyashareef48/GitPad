import { promises as fsp } from 'node:fs';
import * as path from 'node:path';

import { describe, expect, it, onTestFinished } from 'vitest';

import { Git } from '../../src/sync/Git';
import { isConflictCopy } from '../../src/sync/mergeRules';
import { createWorld, expectOk, note } from './support/sim';

/*
 * Each case from docs/PHASE2_PLAN.md's catalogue that a real repository can
 * prove. IDs in the test names point back at the catalogue.
 */

async function setup() {
  const world = await createWorld();
  onTestFinished(() => world.cleanup());
  return world;
}

describe.concurrent('sync engine', () => {
  it('D1: nothing changed means no commit and no push', async () => {
    const world = await setup();
    const a = await world.device('A', { 'n.pad': note('hello\n') });
    const result = expectOk(await a.sync());
    expect(result).toMatchObject({ committed: false, pushed: false, received: [] });
  });

  it('D2/D3: a change on one device arrives on the other', async () => {
    const world = await setup();
    const a = await world.device('A', { 'n.pad': note('hello\n') });
    const b = await world.device('B');
    expect(await b.read('n.pad')).toBe(note('hello\n'));

    await a.write('n.pad', note('hello\nfrom A\n'));
    expect(expectOk(await a.sync())).toMatchObject({ committed: true, pushed: true });
    expect(expectOk(await b.sync()).received).toEqual(['n.pad']);
    expect(await b.read('n.pad')).toBe(note('hello\nfrom A\n'));
  });

  it('D4: different files changed on both sides merge silently', async () => {
    const world = await setup();
    const a = await world.device('A', { 'one.pad': note('1\n'), 'two.pad': note('2\n') });
    const b = await world.device('B');

    await a.write('one.pad', note('1 by A\n'));
    await b.write('two.pad', note('2 by B\n'));
    expectOk(await a.sync());
    const merged = expectOk(await b.sync());
    expect(merged.conflictCopies).toEqual([]);
    expectOk(await a.sync());

    expect(await a.snapshot()).toEqual(await b.snapshot());
    expect(await a.read('one.pad')).toBe(note('1 by A\n'));
    expect(await a.read('two.pad')).toBe(note('2 by B\n'));
  });

  it('D5/E9: different paragraphs of one note merge, even though both bumped `updated`', async () => {
    const world = await setup();
    const body = 'para one\n\npara two\n\npara three\n';
    const a = await world.device('A', { 'n.pad': note(body) });
    const b = await world.device('B');

    await a.write('n.pad', note('para one EDITED BY A\n\npara two\n\npara three\n', '2026-12-05T09:00:00.000Z'));
    await b.write('n.pad', note('para one\n\npara two\n\npara three EDITED BY B\n', '2026-12-05T09:30:00.000Z'));
    expectOk(await a.sync());
    const result = expectOk(await b.sync());

    expect(result.conflictCopies).toEqual([]);
    expect(await b.read('n.pad')).toBe(
      note('para one EDITED BY A\n\npara two\n\npara three EDITED BY B\n', '2026-12-05T09:30:00.000Z'),
    );
  });

  it('D6: the same paragraph edited on both sides keeps both versions as two files', async () => {
    const world = await setup();
    const a = await world.device('A', { 'Ideas/n.pad': note('shared line\n') });
    const b = await world.device('B');

    await a.write('Ideas/n.pad', note('A wrote this\n'));
    await b.write('Ideas/n.pad', note('B wrote this\n'));
    expectOk(await a.sync());
    const result = expectOk(await b.sync());

    expect(result.conflictCopies).toEqual(['Ideas/n (conflict from A, 2026-12-05).pad']);
    expect(await b.read('Ideas/n.pad')).toBe(note('B wrote this\n'));
    expect(await b.read('Ideas/n (conflict from A, 2026-12-05).pad')).toBe(note('A wrote this\n'));

    // Never a conflict marker on disk.
    for (const [, text] of await b.snapshot()) {
      expect(text).not.toMatch(/^<<<<<<<|^>>>>>>>/m);
    }
    expectOk(await a.sync());
    expect(await a.snapshot()).toEqual(await b.snapshot());
  });

  it('E1: deleted on one side, edited on the other keeps the edit', async () => {
    const world = await setup();
    const a = await world.device('A', { 'n.pad': note('v1\n'), 'keep.pad': note('k\n') });
    const b = await world.device('B');

    await a.remove('n.pad');
    await b.write('n.pad', note('v2 edited\n'));
    expectOk(await a.sync());
    expectOk(await b.sync());
    expectOk(await a.sync());

    expect(await a.read('n.pad')).toBe(note('v2 edited\n'));
  });

  it('E3: the same new path added on both sides keeps both', async () => {
    const world = await setup();
    const a = await world.device('A');
    const b = await world.device('B');

    await a.write('new.pad', note('A version\n'));
    await b.write('new.pad', note('B version\n'));
    expectOk(await a.sync());
    const result = expectOk(await b.sync());

    expect(result.conflictCopies).toHaveLength(1);
    const contents = [...(await b.snapshot()).values()];
    expect(contents).toContain(note('A version\n'));
    expect(contents).toContain(note('B version\n'));
  });

  it('E10: .gitpad-order edited on both sides is a union, not a conflict', async () => {
    const world = await setup();
    const a = await world.device('A', { '.gitpad-order': '# h\nx.pad\n' });
    const b = await world.device('B');

    await a.write('.gitpad-order', '# h\nx.pad\na.pad\n');
    await b.write('.gitpad-order', '# h\nx.pad\nb.pad\n');
    expectOk(await a.sync());
    const result = expectOk(await b.sync());

    expect(result.conflictCopies).toEqual([]);
    expect(await b.read('.gitpad-order')).toMatch(/x\.pad\nb\.pad\na\.pad\n$/);
  });

  it('C2/C8: connecting a vault with notes to a repo with other notes merges both', async () => {
    const world = await setup();
    const a = await world.device('A', { 'from-a.pad': note('a\n') });
    const b = await world.device('B', { 'from-b.pad': note('b\n') });

    expect(await b.read('from-a.pad')).toBe(note('a\n'));
    expectOk(await a.sync());
    expect(await a.read('from-b.pad')).toBe(note('b\n'));
    expect(await a.snapshot()).toEqual(await b.snapshot());
  });

  it('D7: a push race is retried and still converges', async () => {
    const world = await setup();
    const a = await world.device('A', { 'n.pad': note('x\n') });
    const b = await world.device('B');

    await a.write('a.pad', note('a\n'));
    await b.write('b.pad', note('b\n'));
    const [ra, rb] = await Promise.all([a.sync(), b.sync()]);
    expectOk(ra);
    expectOk(rb);
    expectOk(await a.sync());
    expectOk(await b.sync());
    expect(await a.snapshot()).toEqual(await b.snapshot());
  });

  it('E16: a mass deletion from another device pauses until confirmed', async () => {
    const world = await setup();
    const seed = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`n${i}.pad`, note(`${i}\n`)]));
    const a = await world.device('A', seed);
    const b = await world.device('B');

    for (let i = 0; i < 6; i += 1) {
      await a.remove(`n${i}.pad`);
    }
    expectOk(await a.sync());

    const paused = await b.sync();
    expect(paused.status === 'problem' && paused.problem.kind).toBe('mass-deletion');
    expect((await b.files()).filter((f) => f.endsWith('.pad'))).toHaveLength(8);

    expectOk(await b.sync({ allowMassDeletion: true }));
    expect((await b.files()).filter((f) => f.endsWith('.pad'))).toHaveLength(2);
  });

  it('F7: a half-finished manual git operation pauses sync', async () => {
    const world = await setup();
    const a = await world.device('A', { 'n.pad': note('x\n') });
    await fsp.writeFile(path.join(a.root, '.git', 'MERGE_HEAD'), '0'.repeat(40));
    const result = await a.sync();
    expect(result.status === 'problem' && result.problem.kind).toBe('operation-in-progress');
  });

  it('F6: a different branch checked out pauses sync', async () => {
    const world = await setup();
    const a = await world.device('A', { 'n.pad': note('x\n') });
    await new Git(a.root).run(['checkout', '-q', '-b', 'experiment']);
    const result = await a.sync();
    expect(result.status === 'problem' && result.problem).toMatchObject({ kind: 'wrong-branch', transient: false });
  });

  it('F10: a remote with rewritten history pauses instead of merging blindly', async () => {
    const world = await setup();
    const a = await world.device('A', { 'n.pad': note('x\n') });
    const b = await world.device('B');

    // Simulate a force-push of unrelated history to the remote.
    const git = new Git(b.root);
    await git.run(['checkout', '-q', '--orphan', 'replacement']);
    await b.write('other.pad', note('other\n'));
    await git.run(['add', '--all']);
    await git.run(['commit', '-q', '-m', 'replace']);
    await git.run(['push', '-q', '--force', 'origin', 'replacement:main']);

    await a.write('n.pad', note('still mine\n'));
    const result = await a.sync();
    expect(result.status === 'problem' && result.problem.kind).toBe('history-rewritten');
    expect(await a.read('n.pad')).toBe(note('still mine\n'));
  });

  it('F2/F5: a note edited after the commit but before the fast-forward is never overwritten', async () => {
    const world = await setup();
    const a = await world.device('A', { 'n.pad': note('v1\n') });
    const b = await world.device('B');

    await a.write('n.pad', note('v2 from A\n'));
    expectOk(await a.sync());

    // B has an edit on disk that has not been committed yet. Sync commits it
    // first, so it merges rather than being clobbered.
    await b.write('n.pad', note('v2 from B\n'));
    expectOk(await b.sync());
    const contents = [...(await b.snapshot()).values()];
    expect(contents).toContain(note('v2 from A\n'));
    expect(contents).toContain(note('v2 from B\n'));
  });

  it('copies are recognised as conflict copies', () => {
    expect(isConflictCopy('Ideas/n (conflict from A, 2026-12-05).pad')).toBe(true);
    expect(isConflictCopy('Ideas/n (conflict from A, 2026-12-05) 2.pad')).toBe(true);
    expect(isConflictCopy('Ideas/n.pad')).toBe(false);
  });
});
