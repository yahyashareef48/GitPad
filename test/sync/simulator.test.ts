import { describe, expect, it, onTestFinished } from 'vitest';

import { createWorld, expectOk, note, type Device } from './support/sim';

/*
 * Randomised interleavings: three devices editing, creating and syncing in a
 * seeded random order. Two properties must hold however the steps fall:
 *
 *   convergence  -- after everyone syncs, every device has the same files.
 *   conservation -- every line anyone ever wrote still exists somewhere.
 *
 * Steps only ever ADD lines, so any missing line is content the merge lost.
 * The seed is in the test name, so a failure is reproducible.
 */

function rng(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2 ** 31;
    return state / 2 ** 31;
  };
}

async function scenario(seed: number, steps: number): Promise<void> {
  const world = await createWorld();
  onTestFinished(() => world.cleanup());
  const random = rng(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;

  const devices: Device[] = [
    await world.device('A', { 'a.pad': note('start a\n'), 'b.pad': note('start b\n\nmiddle b\n\nend b\n') }),
    await world.device('B'),
    await world.device('C'),
  ];
  const written: string[] = [];
  const log: string[] = [];

  for (let step = 0; step < steps; step += 1) {
    const device = pick(devices);
    const roll = random();
    const token = `token-${seed}-${step}-${device.name}`;

    if (roll < 0.5) {
      const file = pick((await device.files()).filter((f) => f.endsWith('.pad')));
      const lines = (await device.read(file)).split('\n');
      const at = 5 + Math.floor(random() * Math.max(1, lines.length - 5));
      lines.splice(at, 0, token);
      await device.write(file, lines.join('\n'));
      written.push(token);
      log.push(`${step} ${device.name} insert ${token} into ${file}`);
    } else if (roll < 0.65) {
      // Same few names on purpose, so devices collide on creation (E3). A name
      // this device already has gets the line appended rather than replaced:
      // replacing is a real deletion, which conservation can't tell apart from
      // a lost merge.
      const file = `${pick(['x', 'y', 'z'])}.pad`;
      const existing = (await device.files()).includes(file) ? await device.read(file) : undefined;
      await device.write(file, existing === undefined ? note(`${token}\n`) : `${existing}${token}\n`);
      written.push(token);
      log.push(`${step} ${device.name} create/append ${token} in ${file}`);
    } else {
      const result = await device.sync();
      log.push(`${step} ${device.name} sync ${JSON.stringify(result)}`);
      if (result.status === 'problem') {
        expect(result.problem.transient, result.problem.message).toBe(true);
      }
    }
  }

  for (let round = 0; round < 2; round += 1) {
    for (const device of devices) {
      expectOk(await device.sync());
    }
  }

  const [first, ...rest] = await Promise.all(devices.map((d) => d.snapshot()));
  for (const other of rest) {
    expect(other).toEqual(first);
  }

  const everything = [...first!.values()].join('\n');
  const lost = written.filter((token) => !everything.includes(token));
  if (lost.length > 0 && process.env.SIM_DEBUG) {
    console.log(log.join('\n'));
    for (const [f, t] of first!) console.log(`=== ${f}\n${t}`);
    console.log('remote', world.remote);
  }
  expect(lost, 'lines lost by a merge').toEqual([]);
  expect(everything).not.toMatch(/^(<<<<<<<|>>>>>>>)/m);
}

describe('sync simulator', () => {
  for (const seed of [1, 7, 42, 1337]) {
    it(`converges and loses nothing (seed ${seed})`, () => scenario(seed, 40), 240_000);
  }
});
