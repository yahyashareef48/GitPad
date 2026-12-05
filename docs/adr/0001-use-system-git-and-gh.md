# ADR 0001 — Use the user's `git` and `gh` instead of isomorphic-git and our own auth

**Status:** Accepted · 2026-12-05 · supersedes plan §3.2 and §3.3

## Context

The plan chose isomorphic-git + `@octokit/rest` + `vscode.authentication` so GitPad would not
depend on the user's git install or config, and so we could read both sides of a conflict before
anything touched disk.

The product decision is now: **GitPad ships no auth code.** Sync uses whatever the user already has
set up — `gh`, Git Credential Manager, SSH keys. If they have nothing, we warn and sync stays off.

isomorphic-git cannot use credential helpers or SSH, so keeping it would force us to build exactly
the auth flow we've decided not to build.

## Decision

- Spawn system `git` for all repository work, and `gh` only to create/list repos.
- Neutralise the user's config per call (`-c core.autocrlf=false`, empty `core.hooksPath`,
  `commit.gpgsign=false`, `GIT_TERMINAL_PROMPT=0`, `ssh -o BatchMode=yes`).
- Never run `git merge`/`pull`/`rebase`. Read both sides with plumbing, decide in `MergeEngine`,
  write files, create the merge commit with `git commit-tree`. The original "no conflict markers on
  disk" guarantee holds.
- Check repo privacy with an unauthenticated GitHub API call (404 = private, 200 = public).

## Consequences

- **Gained:** zero auth code; every credential setup works; any git host works for *connect*.
- **Lost:** sync needs git installed (warned, not silent); no sync on vscode.dev; behaviour can vary
  slightly across git versions (minimum 2.38, tested in the simulator).
- `isomorphic-git`, `@octokit/rest` and `node-diff3` are no longer dependencies — git does the merging.
- The sync simulator runs against real `git`, so it tests what ships.
