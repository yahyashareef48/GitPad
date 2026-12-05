import { publicApiUrl, type RemoteRepo } from './remoteUrl';

/*
 * Is the sync repository public? Asked WITHOUT credentials: a host answers an
 * anonymous request for a private repository with 404, exactly as if it did not
 * exist. So 200 means anyone on the internet can read these notes.
 *
 * Anything else (offline, rate-limited, an unknown host) is 'unknown' -- never
 * treated as public, which would pause sync over a flaky network.
 */

export type Visibility = 'private' | 'public' | 'unknown';

export async function checkVisibility(repo: RemoteRepo, fetchImpl: typeof fetch = fetch): Promise<Visibility> {
  const url = publicApiUrl(repo);
  if (url === undefined) {
    return 'unknown';
  }
  try {
    const response = await fetchImpl(url, {
      headers: { 'User-Agent': 'GitPad-VSCode', Accept: 'application/json' },
      signal: AbortSignal.timeout(10_000),
    });
    if (response.status === 200) {
      return 'public';
    }
    if (response.status === 404) {
      return 'private';
    }
    return 'unknown';
  } catch {
    return 'unknown';
  }
}
