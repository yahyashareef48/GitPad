import { GitCommandError } from './Git';

/*
 * Everything that can stop a sync, as the user should hear about it.
 *
 * Every problem says what happened, and -- where there is one -- the single
 * thing that fixes it. "Sync failed" with a stack trace is not an option: the
 * user did not run git and should not have to read its output.
 *
 * `transient` decides what the scheduler does next. Transient problems (offline,
 * a push race) retry on backoff by themselves. Everything else pauses
 * automatic sync until the user acts, because retrying an auth failure every
 * five seconds only fills the log.
 */

export type ProblemKind =
  | 'offline'
  | 'auth'
  | 'not-found'
  | 'read-only'
  | 'archived'
  | 'protected-branch'
  | 'host-key'
  | 'timeout'
  | 'server-error'
  | 'push-race'
  | 'busy'
  | 'locked'
  | 'too-large'
  | 'public-repo'
  | 'wrong-branch'
  | 'detached-head'
  | 'operation-in-progress'
  | 'unresolved-conflicts'
  | 'history-rewritten'
  | 'mass-deletion'
  | 'no-remote'
  | 'identity'
  | 'unknown';

export interface SyncProblem {
  readonly kind: ProblemKind;
  readonly transient: boolean;
  /** One sentence: what happened. */
  readonly message: string;
  /** One sentence: how to fix it. Absent when there is nothing to do but wait. */
  readonly fix?: string;
  /** Raw tool output, for the output channel only -- never shown in a notification. */
  readonly detail?: string;
}

export class SyncStop extends Error {
  public constructor(public readonly problem: SyncProblem) {
    super(problem.message);
  }
}

export function problem(
  kind: ProblemKind,
  message: string,
  fix?: string,
  detail?: string,
): SyncProblem {
  return { kind, transient: TRANSIENT.has(kind), message, fix, detail };
}

const TRANSIENT = new Set<ProblemKind>([
  'offline',
  'timeout',
  'server-error',
  'push-race',
  'busy',
  'locked',
]);

interface Rule {
  readonly pattern: RegExp;
  readonly build: (detail: string) => SyncProblem;
}

/*
 * Ordered: the first match wins, so specific messages sit above generic ones.
 * Patterns are git's and the hosts' own wording, forced to English by LC_ALL=C.
 */
const RULES: readonly Rule[] = [
  {
    pattern: /Could not resolve host|Could not resolve hostname|unable to access.*(Failed to connect|Couldn't connect|Connection refused|Network is unreachable)|Connection timed out|Operation timed out|Temporary failure in name resolution|getaddrinfo/i,
    build: (d) => problem('offline', "You're offline, so notes can't sync right now.", undefined, d),
  },
  {
    pattern: /Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i,
    build: (d) =>
      problem(
        'host-key',
        "Git doesn't trust this server's SSH key yet.",
        'Run `ssh -T git@<host>` once in a terminal and accept the key.',
        d,
      ),
  },
  {
    pattern: /repository.*archived|archived.*read-only/i,
    build: (d) =>
      problem('archived', 'The sync repository is archived, so it is read-only.', 'Unarchive it on the host, or connect a different repository.', d),
  },
  {
    pattern: /protected branch|GH006|pre-receive hook declined/i,
    build: (d) =>
      problem('protected-branch', 'The host rejected the push because the branch is protected.', 'Allow pushes to this branch in the repository settings.', d),
  },
  {
    pattern: /GH001|exceeds GitHub's file size limit|file size limit|too large/i,
    build: (d) =>
      problem('too-large', 'The host rejected a file because it is too large.', 'Remove or shrink the file named in the GitPad output log.', d),
  },
  {
    pattern: /Permission to .* denied|The requested URL returned error: 403|403 Forbidden|You are not allowed to push|write access to repository not granted/i,
    build: (d) =>
      problem('read-only', 'You can read this repository but not push to it.', 'Ask the owner for write access, or connect a repository you own.', d),
  },
  {
    pattern: /Repository not found|does not appear to be a git repository|The requested URL returned error: 404|project you were looking for could not be found/i,
    build: (d) =>
      problem('not-found', "The sync repository wasn't found, or you don't have access to it.", 'Check it still exists, or connect a different one from GitPad: Set Up Sync.', d),
  },
  {
    pattern: /Authentication failed|could not read Username|could not read Password|terminal prompts disabled|Permission denied \(publickey|Invalid username or password|returned error: 401|HTTP Basic: Access denied|bad credentials/i,
    build: (d) =>
      problem(
        'auth',
        "Git couldn't sign in to the sync repository.",
        'Run `gh auth login` then `gh auth setup-git` in a terminal, or add your SSH key to an agent.',
        d,
      ),
  },
  {
    // "cannot lock ref ... but expected" is GitHub's answer when two pushes land in the same instant.
    pattern: /\[rejected\].*(fetch first|non-fast-forward)|Updates were rejected because the remote contains work|failed to push some refs.*fetch first|\[remote rejected\].*cannot lock ref/is,
    build: (d) => problem('push-race', 'Another device pushed at the same moment. Retrying.', undefined, d),
  },
  {
    pattern: /returned error: 5\d\d|Internal Server Error|Service Unavailable|Bad Gateway|rate limit/i,
    build: (d) => problem('server-error', 'The git host is having trouble right now. GitPad will retry.', undefined, d),
  },
  {
    pattern: /would be overwritten by merge|index\.lock.*File exists|Unable to create .*index\.lock/i,
    build: (d) => problem('busy', 'A note changed while syncing. GitPad will retry in a moment.', undefined, d),
  },
  {
    pattern: /timed out after \d+ ms/,
    build: (d) => problem('timeout', 'Git took too long to answer. GitPad will retry.', undefined, d),
  },
  {
    pattern: /Please tell me who you are|empty ident name|unable to auto-detect email address/i,
    build: (d) =>
      problem('identity', "Git doesn't know your name and email for commits.", 'Run GitPad: Set Up Sync again, or set `user.name` and `user.email` with git config.', d),
  },
];

export function classifyGitOutput(stderr: string): SyncProblem {
  const rule = RULES.find((candidate) => candidate.pattern.test(stderr));
  return (
    rule?.build(stderr) ??
    problem('unknown', 'Sync hit an unexpected git error.', 'Open the GitPad output log for the full message.', stderr)
  );
}

export function toProblem(error: unknown): SyncProblem {
  if (error instanceof SyncStop) {
    return error.problem;
  }
  if (error instanceof GitCommandError) {
    return classifyGitOutput(error.result.stderr);
  }
  return problem(
    'unknown',
    'Sync hit an unexpected error.',
    'Open the GitPad output log for the full message.',
    error instanceof Error ? (error.stack ?? error.message) : String(error),
  );
}
