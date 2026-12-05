import { spawnProcess } from './Git';
import type { HostKind } from './remoteUrl';

/*
 * What the user already has installed. GitPad brings no git and no auth of its
 * own (ADR 0001), so this decides which setup options are even offered.
 */

/** `merge-tree --write-tree`, which the merge depends on, arrived in 2.38. */
export const MIN_GIT = [2, 38] as const;

export type GitProbe =
  | { readonly kind: 'ok'; readonly version: string }
  | { readonly kind: 'missing' }
  | { readonly kind: 'too-old'; readonly version: string };

export async function probeGit(cwd: string): Promise<GitProbe> {
  const result = await run('git', ['--version'], cwd);
  if (result === undefined || result.code !== 0) {
    return { kind: 'missing' };
  }
  const match = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(result.stdout);
  if (match === null) {
    return { kind: 'missing' };
  }
  const version = match[0];
  const [major, minor] = [Number(match[1]), Number(match[2])];
  const tooOld = major < MIN_GIT[0] || (major === MIN_GIT[0] && minor < MIN_GIT[1]);
  return tooOld ? { kind: 'too-old', version } : { kind: 'ok', version };
}

/** The host CLI that can create repositories, per host family. */
export interface HostCli {
  readonly host: Exclude<HostKind, 'other'>;
  readonly executable: string;
  readonly label: string;
  readonly installUrl: string;
  readonly loginCommand: string;
}

export const HOST_CLIS: readonly HostCli[] = [
  { host: 'github', executable: 'gh', label: 'GitHub', installUrl: 'https://cli.github.com', loginCommand: 'gh auth login' },
  { host: 'gitlab', executable: 'glab', label: 'GitLab', installUrl: 'https://gitlab.com/gitlab-org/cli', loginCommand: 'glab auth login' },
  { host: 'gitea', executable: 'tea', label: 'Gitea / Forgejo / Codeberg', installUrl: 'https://gitea.com/gitea/tea', loginCommand: 'tea login add' },
];

export type CliState = 'ready' | 'not-logged-in' | 'missing';

export async function probeCli(cli: HostCli, cwd: string): Promise<CliState> {
  const args =
    cli.executable === 'gh' ? ['auth', 'status'] : cli.executable === 'glab' ? ['auth', 'status'] : ['login', 'list'];
  const result = await run(cli.executable, args, cwd);
  if (result === undefined) {
    return 'missing';
  }
  if (cli.executable === 'tea') {
    // `tea login list` succeeds with an empty table when nobody is logged in.
    return result.code === 0 && result.stdout.split('\n').filter((l) => l.trim() !== '').length > 1 ? 'ready' : 'not-logged-in';
  }
  return result.code === 0 ? 'ready' : 'not-logged-in';
}

export interface CreatedRepo {
  readonly url: string;
}

/**
 * Creates a PRIVATE repository with the user's own CLI. Privacy is passed
 * explicitly every time -- never left to the CLI's default.
 */
export async function createRepo(cli: HostCli, name: string, cwd: string): Promise<CreatedRepo> {
  const args =
    cli.executable === 'gh'
      ? ['repo', 'create', name, '--private']
      : cli.executable === 'glab'
        ? ['repo', 'create', name, '--private', '--defaultBranch', 'main']
        : ['repo', 'create', '--name', name, '--private'];

  const result = await run(cli.executable, args, cwd, 60_000);
  if (result === undefined) {
    throw new Error(`${cli.executable} is not installed.`);
  }
  if (result.code !== 0) {
    throw new Error((result.stderr || result.stdout).trim() || `${cli.executable} exited with ${result.code}`);
  }

  const url = /https?:\/\/\S+/.exec(result.stdout + result.stderr)?.[0];
  if (url === undefined) {
    throw new Error(`${cli.executable} created the repository but did not print its address.`);
  }
  return { url: url.replace(/[.,]$/, '') };
}

export interface ListedRepo {
  readonly fullName: string;
  readonly isPrivate: boolean;
  readonly url: string;
}

/** Only `gh` has a stable JSON listing; the others fall back to typing a URL. */
export async function listGithubRepos(cwd: string): Promise<readonly ListedRepo[]> {
  const result = await run('gh', ['repo', 'list', '--limit', '200', '--json', 'nameWithOwner,isPrivate,url'], cwd, 30_000);
  if (result === undefined || result.code !== 0) {
    return [];
  }
  try {
    const parsed = JSON.parse(result.stdout) as { nameWithOwner: string; isPrivate: boolean; url: string }[];
    return parsed.map((r) => ({ fullName: r.nameWithOwner, isPrivate: r.isPrivate, url: r.url }));
  } catch {
    return [];
  }
}

/** A noreply identity from the signed-in GitHub account, for commits. */
export async function githubIdentity(cwd: string): Promise<{ name: string; email: string } | undefined> {
  const result = await run('gh', ['api', 'user', '--jq', '[.id, .login, .name] | @tsv'], cwd, 15_000);
  if (result === undefined || result.code !== 0) {
    return undefined;
  }
  const [id, login, name] = result.stdout.trim().split('\t');
  if (id === undefined || login === undefined) {
    return undefined;
  }
  return { name: name !== undefined && name !== '' ? name : login, email: `${id}+${login}@users.noreply.github.com` };
}

async function run(executable: string, args: readonly string[], cwd: string, timeoutMs = 10_000) {
  try {
    return await spawnProcess(executable, args, {
      cwd,
      env: { ...(process.env as Record<string, string>), GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1', NO_COLOR: '1' },
      timeoutMs,
    });
  } catch {
    return undefined;
  }
}
