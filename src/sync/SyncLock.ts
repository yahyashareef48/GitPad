import { promises as fsp } from 'node:fs';

/*
 * Keeps two VS Code windows on the same vault from syncing at once.
 *
 * Lives inside `.git/`, which git never commits, so the lock can't be synced to
 * another device and make it wait for a process that isn't on that machine.
 *
 * A crashed window leaves its lock behind. A lock whose process is gone, or
 * that is older than any sync could take, is taken over rather than obeyed --
 * otherwise one crash would stop sync until someone found and deleted a file.
 */

const STALE_AFTER_MS = 10 * 60_000;

export class SyncLock {
  private held = false;

  public constructor(private readonly file: string) {}

  public async acquire(): Promise<boolean> {
    if (await this.tryCreate()) {
      return true;
    }
    if (await this.isStale()) {
      await fsp.rm(this.file, { force: true });
      return this.tryCreate();
    }
    return false;
  }

  public async release(): Promise<void> {
    if (this.held) {
      this.held = false;
      await fsp.rm(this.file, { force: true });
    }
  }

  private async tryCreate(): Promise<boolean> {
    try {
      // 'wx' fails if the file exists: the create is the atomic test-and-set.
      await fsp.writeFile(this.file, JSON.stringify({ pid: process.pid, at: Date.now() }), { flag: 'wx' });
      this.held = true;
      return true;
    } catch {
      return false;
    }
  }

  private async isStale(): Promise<boolean> {
    try {
      const { pid, at } = JSON.parse(await fsp.readFile(this.file, 'utf8')) as { pid: number; at: number };
      return Date.now() - at > STALE_AFTER_MS || !isAlive(pid);
    } catch {
      // Unreadable or half-written: nobody can be relying on it.
      return true;
    }
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means it exists but belongs to someone else -- still alive.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
