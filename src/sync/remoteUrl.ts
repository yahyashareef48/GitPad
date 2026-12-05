/*
 * Repository addresses as users actually paste them.
 *
 * People copy whatever is in front of them: the browser address bar (with
 * `/tree/main` on the end), the clone box, an SSH URL, or just `owner/name`.
 * All of them should work.
 */

export type HostKind = 'github' | 'gitlab' | 'gitea' | 'other';

export interface RemoteRepo {
  /** What git is given. */
  readonly cloneUrl: string;
  readonly host: string;
  readonly kind: HostKind;
  /** `owner/name`, or `group/sub/name` on GitLab. */
  readonly fullName: string;
  /** Web page of the repository. */
  readonly webUrl: string;
}

const SSH_SCP = /^(?:[\w.-]+@)?([\w.-]+):(?!\/\/)(.+)$/;

export function parseRemote(input: string): RemoteRepo | undefined {
  const raw = input.trim();
  if (raw === '') {
    return undefined;
  }

  // `owner/name` shorthand means GitHub -- the one host everyone abbreviates.
  if (/^[\w.-]+\/[\w.-]+$/.test(raw)) {
    return build('https', 'github.com', raw);
  }

  if (/^(https?|ssh|git):\/\//i.test(raw)) {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return undefined;
    }
    const scheme = url.protocol.replace(':', '').toLowerCase();
    const repoPath = stripWebSuffix(url.pathname.replace(/^\/+/, ''));
    if (repoPath === undefined) {
      return undefined;
    }
    if (scheme === 'ssh' || scheme === 'git') {
      return build('ssh', url.hostname, repoPath, raw);
    }
    return build('https', url.host, repoPath);
  }

  const scp = SSH_SCP.exec(raw);
  if (scp !== null) {
    const repoPath = stripWebSuffix(scp[2]!);
    return repoPath === undefined ? undefined : build('ssh', scp[1]!, repoPath, raw);
  }

  return undefined;
}

/** Drops `.git`, a trailing slash, and browser suffixes like `/tree/main`. */
function stripWebSuffix(repoPath: string): string | undefined {
  const parts = repoPath
    .replace(/\.git\/?$/, '')
    .replace(/\/+$/, '')
    .split('/')
    .filter((part) => part !== '');

  const marker = parts.findIndex((part) => ['-', 'tree', 'blob', 'src', 'commits', 'issues', 'pulls', 'wiki'].includes(part));
  const kept = marker === -1 ? parts : parts.slice(0, marker);

  return kept.length >= 2 ? kept.join('/') : undefined;
}

function build(transport: 'https' | 'ssh', host: string, fullName: string, original?: string): RemoteRepo {
  const lowerHost = host.toLowerCase();
  return {
    cloneUrl:
      transport === 'https'
        ? `https://${lowerHost}/${fullName}.git`
        : (original ?? `git@${lowerHost}:${fullName}.git`),
    host: lowerHost,
    kind: hostKind(lowerHost),
    fullName,
    webUrl: `https://${lowerHost.replace(/:\d+$/, '')}/${fullName}`,
  };
}

export function hostKind(host: string): HostKind {
  if (host === 'github.com' || host.endsWith('.ghe.com')) {
    return 'github';
  }
  if (host === 'gitlab.com' || host.startsWith('gitlab.')) {
    return 'gitlab';
  }
  if (host === 'codeberg.org' || host.startsWith('gitea.') || host.startsWith('forgejo.')) {
    return 'gitea';
  }
  return 'other';
}

/**
 * An endpoint that answers 200 for a public repository and 404 for a private
 * one *without credentials*. That is the whole privacy check: no token needed,
 * which keeps GitPad free of auth code (ADR 0001).
 */
export function publicApiUrl(repo: RemoteRepo): string | undefined {
  const host = repo.host.replace(/:\d+$/, '');
  switch (repo.kind) {
    case 'github':
      return host === 'github.com'
        ? `https://api.github.com/repos/${repo.fullName}`
        : `https://api.${host}/repos/${repo.fullName}`;
    case 'gitlab':
      return `https://${host}/api/v4/projects/${encodeURIComponent(repo.fullName)}`;
    case 'gitea':
      return `https://${host}/api/v1/repos/${repo.fullName}`;
    case 'other':
      return undefined;
  }
}

/** Where to send the user to create a repository by hand. */
export function newRepoPage(kind: HostKind, host?: string): string | undefined {
  switch (kind) {
    case 'github':
      return 'https://github.com/new';
    case 'gitlab':
      return `https://${host ?? 'gitlab.com'}/projects/new`;
    case 'gitea':
      return `https://${host ?? 'codeberg.org'}/repo/create`;
    case 'other':
      return undefined;
  }
}
