import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { connect, inspectRemote } from '../../../src/sync/connect';
import { Git } from '../../../src/sync/Git';
import { SyncEngine, type SyncOptions, type SyncResult } from '../../../src/sync/SyncEngine';

/*
 * The sync simulator (plan section 5.3): a bare repository standing in for
 * GitHub, and any number of vault folders standing in for devices. Real git
 * throughout -- a fake git would test the fake.
 */

export interface Device {
  readonly name: string;
  readonly root: string;
  sync(options?: SyncOptions): Promise<SyncResult>;
  write(file: string, text: string): Promise<void>;
  read(file: string): Promise<string>;
  remove(file: string): Promise<void>;
  files(): Promise<string[]>;
  snapshot(): Promise<Map<string, string>>;
}

export interface World {
  readonly remote: string;
  device(name: string, seed?: Record<string, string>): Promise<Device>;
  cleanup(): Promise<void>;
}

const IDENTITY = { name: 'Sim User', email: 'sim@example.invalid' };

export async function createWorld(): Promise<World> {
  const base = await fsp.mkdtemp(path.join(os.tmpdir(), 'gitpad-sim-'));
  const remote = path.join(base, 'remote.git');
  await fsp.mkdir(remote);
  await new Git(remote).run(['init', '-q', '--bare', '-b', 'main']);

  return {
    remote,
    async device(name, seed = {}) {
      const root = path.join(base, name);
      await fsp.mkdir(root, { recursive: true });
      await writeAll(root, {
        '.gitpad/config.json': `{"schemaVersion":1,"createdAt":"2026-01-01T00:00:00.000Z","device":"${name}"}\n`,
        '.gitignore': '# GitPad\n.gitpad/cache/\n',
        ...seed,
      });
      const { branch } = await inspectRemote(root, remote);
      await connect(root, { cloneUrl: remote, branch, identity: IDENTITY });
      const engine = new SyncEngine(root, { device: name, now: () => new Date('2026-12-05T10:00:00Z') });
      const device = makeDevice(name, root, engine);
      const first = await device.sync({ allowUnrelatedHistories: true });
      if (first.status !== 'ok') {
        throw new Error(`initial sync of ${name} failed: ${JSON.stringify(first.problem)}`);
      }
      return device;
    },
    async cleanup() {
      await fsp.rm(base, { recursive: true, force: true });
    },
  };
}

function makeDevice(name: string, root: string, engine: SyncEngine): Device {
  const device: Device = {
    name,
    root,
    sync: (options) => engine.run(options),
    async write(file, text) {
      await writeAll(root, { [file]: text });
    },
    read: (file) => fsp.readFile(path.join(root, file), 'utf8'),
    remove: (file) => fsp.rm(path.join(root, file)),
    async files() {
      return (await walk(root)).sort();
    },
    async snapshot() {
      const map = new Map<string, string>();
      for (const file of await device.files()) {
        map.set(file, await device.read(file));
      }
      return map;
    },
  };
  return device;
}

async function writeAll(root: string, files: Record<string, string>): Promise<void> {
  for (const [file, text] of Object.entries(files)) {
    const full = path.join(root, file);
    await fsp.mkdir(path.dirname(full), { recursive: true });
    await fsp.writeFile(full, text);
  }
}

async function walk(root: string, prefix = ''): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await fsp.readdir(path.join(root, prefix), { withFileTypes: true })) {
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (rel === '.git') {
      continue;
    }
    if (entry.isDirectory()) {
      out.push(...(await walk(root, rel)));
    } else {
      out.push(rel);
    }
  }
  return out;
}

export function note(body: string, updated = '2026-12-01T00:00:00.000Z'): string {
  return `---\ncreated: 2026-01-01T00:00:00.000Z\nupdated: ${updated}\n---\n\n${body}`;
}

export function expectOk(result: SyncResult): Extract<SyncResult, { status: 'ok' }> {
  if (result.status !== 'ok') {
    throw new Error(`expected ok, got ${JSON.stringify(result.problem)}`);
  }
  return result;
}
