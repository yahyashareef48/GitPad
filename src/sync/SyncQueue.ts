import type { SyncResult } from './SyncEngine';

/*
 * Decides WHEN a sync runs (plan section 3.4). SyncEngine decides what one does.
 *
 *   - Single-flight: a request during a run marks the queue dirty, and exactly
 *     one more run follows. Ten edits during a slow push cause one extra run,
 *     not ten.
 *   - `poke()` is the "5 s after you stop typing" debounce.
 *   - Transient problems (offline, a push race) retry on exponential backoff,
 *     5 s doubling to a 5 min cap. Anything else pauses until the user acts --
 *     retrying a sign-in failure forever only fills the log.
 */

export interface QueueOptions {
  readonly idleDelayMs: number;
  readonly minBackoffMs?: number;
  readonly maxBackoffMs?: number;
}

export type QueueEvent =
  | { readonly type: 'pending' }
  | { readonly type: 'started' }
  | { readonly type: 'finished'; readonly result: SyncResult };

export class SyncQueue {
  private running = false;
  private dirty = false;
  private paused = false;
  private failures = 0;
  private debounce: ReturnType<typeof setTimeout> | undefined;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  public constructor(
    private readonly runSync: () => Promise<SyncResult>,
    private readonly onEvent: (event: QueueEvent) => void,
    private options: QueueOptions,
  ) {}

  public configure(options: QueueOptions): void {
    this.options = options;
  }

  /** Something changed. Sync once things go quiet. Ignored while paused. */
  public poke(): void {
    if (this.disposed || this.paused) {
      return;
    }
    clearTimeout(this.debounce);
    this.onEvent({ type: 'pending' });
    this.debounce = setTimeout(() => this.request(), this.options.idleDelayMs);
  }

  /** Sync now. Also how a user clears a pause. */
  public request(): void {
    if (this.disposed) {
      return;
    }
    clearTimeout(this.debounce);
    clearTimeout(this.retry);
    this.paused = false;

    if (this.running) {
      this.dirty = true;
      return;
    }
    void this.loop();
  }

  public get isPaused(): boolean {
    return this.paused;
  }

  public dispose(): void {
    this.disposed = true;
    clearTimeout(this.debounce);
    clearTimeout(this.retry);
  }

  private async loop(): Promise<void> {
    this.running = true;
    try {
      do {
        this.dirty = false;
        this.onEvent({ type: 'started' });
        const result = await this.runSync();
        if (this.disposed) {
          return;
        }
        this.onEvent({ type: 'finished', result });

        if (result.status === 'ok') {
          this.failures = 0;
        } else if (result.problem.transient) {
          this.scheduleRetry();
          return;
        } else {
          this.paused = true;
          return;
        }
      } while (this.dirty);
    } finally {
      this.running = false;
    }
  }

  private scheduleRetry(): void {
    const min = this.options.minBackoffMs ?? 5_000;
    const max = this.options.maxBackoffMs ?? 5 * 60_000;
    const delay = Math.min(max, min * 2 ** this.failures);
    this.failures += 1;
    this.retry = setTimeout(() => this.request(), delay);
  }
}
