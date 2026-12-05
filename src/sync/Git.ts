import { spawn } from 'node:child_process';
import * as os from 'node:os';
import * as path from 'node:path';

/*
 * The only place GitPad runs `git`.
 *
 * GitPad uses the user's own git so that whatever credentials they already have
 * (Git Credential Manager, `gh auth setup-git`, SSH keys) just work -- see
 * docs/adr/0001. The cost is that their git config comes along too, so every
 * call here neutralises the settings that would change what we commit or hang
 * waiting for a human.
 */

export interface GitResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export class GitCommandError extends Error {
  public constructor(
    public readonly args: readonly string[],
    public readonly result: GitResult,
  ) {
    super(`git ${args[0] ?? ''} failed (${result.code}): ${result.stderr.trim()}`);
  }
}

export interface RunOptions {
  readonly input?: string;
  readonly env?: Readonly<Record<string, string>>;
  /** Non-zero exits resolve instead of throwing; the caller reads `code`. */
  readonly allowFailure?: boolean;
  readonly timeoutMs?: number;
}

// A directory that never exists: pointing hooksPath at it disables the user's
// global hooks (husky, pre-commit) without touching their config.
const NO_HOOKS_DIR = path.join(os.tmpdir(), 'gitpad-no-hooks-do-not-create');

const NEUTRAL_CONFIG = [
  '-c', 'core.autocrlf=false',
  '-c', 'core.safecrlf=false',
  '-c', `core.hooksPath=${NO_HOOKS_DIR}`,
  '-c', 'commit.gpgsign=false',
  '-c', 'tag.gpgsign=false',
  '-c', 'core.quotepath=off',
  '-c', 'core.fsmonitor=false',
  '-c', 'merge.renames=true',
  '-c', 'pull.rebase=false',
];

/** Network calls get longer: Git Credential Manager may be showing its own sign-in. */
export const NETWORK_TIMEOUT_MS = 120_000;
const LOCAL_TIMEOUT_MS = 30_000;

export class Git {
  private sshCommand: Promise<string | undefined> | undefined;

  public constructor(
    public readonly cwd: string,
    private readonly executable = 'git',
  ) {}

  public async run(args: readonly string[], options: RunOptions = {}): Promise<GitResult> {
    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      // A terminal password prompt would wait forever for a human who is not
      // looking at a terminal. Fail instead, and explain the fix.
      GIT_TERMINAL_PROMPT: '0',
      // Stable English stderr, because classifyError matches on it.
      LC_ALL: 'C',
      LANG: 'C',
      ...(options.env ?? {}),
    };

    const ssh = await this.batchSshCommand();
    if (ssh !== undefined) {
      env.GIT_SSH_COMMAND = ssh;
    }

    const result = await spawnProcess(this.executable, [...NEUTRAL_CONFIG, ...args], {
      cwd: this.cwd,
      env,
      input: options.input,
      timeoutMs: options.timeoutMs ?? LOCAL_TIMEOUT_MS,
    });

    if (result.code !== 0 && options.allowFailure !== true) {
      throw new GitCommandError(args, result);
    }

    return result;
  }

  /** Trimmed stdout of a command that must succeed. */
  public async out(args: readonly string[], options: RunOptions = {}): Promise<string> {
    return (await this.run(args, options)).stdout.trim();
  }

  /**
   * `ssh -o BatchMode=yes`, so a passphrase prompt fails fast instead of
   * hanging -- but only when the user has not chosen their own ssh command
   * (1Password, Windows OpenSSH). Overriding theirs would break their auth.
   */
  private batchSshCommand(): Promise<string | undefined> {
    this.sshCommand ??= (async () => {
      if (process.env.GIT_SSH_COMMAND !== undefined || process.env.GIT_SSH !== undefined) {
        return undefined;
      }
      const configured = await spawnProcess(this.executable, ['config', '--get', 'core.sshCommand'], {
        cwd: this.cwd,
        env: process.env as Record<string, string>,
        timeoutMs: LOCAL_TIMEOUT_MS,
      }).catch(() => undefined);
      return configured !== undefined && configured.stdout.trim() !== ''
        ? undefined
        : 'ssh -o BatchMode=yes';
    })();
    return this.sshCommand;
  }
}

export interface SpawnOptions {
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly input?: string;
  readonly timeoutMs: number;
}

/** Resolves with the exit code; rejects only when the executable is missing (ENOENT). */
export function spawnProcess(
  executable: string,
  args: readonly string[],
  options: SpawnOptions,
): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      cwd: options.cwd,
      env: options.env,
      windowsHide: true,
    });

    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, options.timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        code: timedOut ? 124 : (code ?? 1),
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: timedOut
          ? `timed out after ${options.timeoutMs} ms`
          : Buffer.concat(stderr).toString('utf8'),
      });
    });

    if (options.input !== undefined) {
      child.stdin.end(options.input);
    } else {
      child.stdin.end();
    }
  });
}
