# Phase 2 — Git sync: build plan (M5 → M7)

## Summary

Turn the shipped local vault into an **opt-in, invisible** Git-synced vault, using **the git and
`gh` the user already has**. GitPad ships no auth code: no sign-in flow, no tokens, no PAT prompts.

| | Milestone | You can… | Est. lines |
|---|---|---|---|
| **M5** | Tool detection · setup (create **or** connect repo) · `GitService` · **Sync now** | press a button and it syncs (fast-forward cases); a second machine can clone | ~1,300 |
| **M6** | Scheduler · status bar · sidebar footer · offline/backoff | stop pressing the button — syncs 5 s after you stop typing | ~800 |
| **M7** | `MergeEngine` · conflict copies · Conflicts view · **sync simulator** | edit on two machines at once, never lose a byte → **Phase 2 ships** | ~1,300 |

**Total ≈ 3,200 lines** (≈ 55 % tests). M8 (history compaction) stays deferred.

Jump to: [Tooling model](#tooling-model) · [Decisions](#decisions) · [Architecture](#architecture) ·
[**Case catalogue**](#case-catalogue) · [M5](#m5--detection-setup-gitservice-sync-now) ·
[M6](#m6--scheduler-and-sync-ui) · [M7](#m7--merge-engine-and-simulator) ·
[Exit criteria](#exit-criteria)

Design reasoning: [IMPLEMENTATION_PLAN.md §3](IMPLEMENTATION_PLAN.md#3-phase-2--optional-git-sync)
and [ADR 0001](adr/0001-use-system-git-and-gh.md). This file is the **build order** and the
**exhaustive case list**.

---

## Tooling model

| Tool | Required? | Used for | If missing |
|---|---|---|---|
| **`git`** on PATH | **Yes** for any sync | everything: init, commit, fetch, push, clone, plumbing for merges | Warning: *"Sync needs Git installed. Your notes still work locally."* + link to install. Sync UI disabled. |
| **`gh` / `glab` / `tea`**, logged in | **Only to create a repo** (and list repos in a picker) | `<cli> repo create --private`, repo list, current user | *Create* falls back to opening the host's new-repo page; *Connect* always works by URL. |
| Credentials | Whatever git already uses: Git Credential Manager, `gh auth setup-git`, SSH keys, macOS Keychain | push / fetch | First fetch fails with an auth error → warning naming the fix (*"run `gh auth login`"* or *"check your SSH key"*). |

GitPad never reads, stores, or forwards a token. It spawns `git`/`gh` and reads exit codes.

**Privacy check without auth:** an **unauthenticated** `GET https://api.github.com/repos/<owner>/<name>`
returns **404 for a private repo and 200 for a public one**. 200 ⇒ public ⇒ pause sync. Cached per
session + re-checked hourly (unauthenticated limit is 60 req/h per IP). Same trick on GitLab
(`/api/v4/projects/<id>`) and Gitea/Forgejo (`/api/v1/repos/<owner>/<name>`). Unknown hosts: can't
verify → one-time warning, user acknowledges.

---

## Decisions

| # | Decision | Choice | Why |
|---|---|---|---|
| **D1** | Git engine | **System `git` via child process**, not isomorphic-git. Reverses plan §3.3 — see ADR 0001 | You asked for zero auth code. isomorphic-git can't use the user's credential helper or SSH keys, so it would *force* us to build auth. System git gets every credential setup for free |
| **D2** | Taming the user's git config | Every call passes `-c core.autocrlf=false -c core.hooksPath=<empty dir> -c commit.gpgsign=false -c core.quotepath=off -c merge.conflictstyle=merge`, and env `GIT_TERMINAL_PROMPT=0`, `GIT_SSH_COMMAND="ssh -o BatchMode=yes"`, `LC_ALL=C`. **Every failure surfaces a warning that says what failed, why, and the one command or click that fixes it** — never a bare "sync failed" | Keeps us immune to the user's gitconfig. A hung password prompt would freeze sync forever; these make it fail fast — and the warning makes the fast failure useful |
| **D3** | Who merges | **Git merges** (`git merge-tree --write-tree`, git ≥ 2.38) — no hand-written line merge, `node-diff3` dropped. On a file git **can't** auto-merge: keep ours at the path, save theirs as `Note (conflict from <device>, <date>).pad`. **Pending your call** vs "force-merge, accept loss" — see note below the table | Git's merge already handles the 99 % case. The 1 % (same paragraph both sides) costs one extra file instead of a lost paragraph, and keeps CLAUDE.md rule 4. `merge-tree` works in memory, so no `<<<<<<<` markers on disk |
| **D4** | Testing | Tests use **real git** (installed on every dev machine and CI runner). Pure pieces (error classifier, URL normaliser, conflict-copy naming, decision of what to do with git's result) are plain vitest with no git. The simulator spins up temp repos with real git | Can't test git behaviour without git — and testing a fake git would test the wrong thing |
| **D5** | Ship before M7? | **No.** Behind `SYNC_ENABLED` until M7 | A sync that can hit "diverged" with nothing safe to do shouldn't reach users |
| **D6** | vscode.dev (web host) | Sync UI shows a warning: *"Sync isn't available in browser VS Code — open this vault in desktop VS Code to sync."* | No child processes there; the warning beats silently missing buttons |
| **D7** | Hosts | **Create and connect on every host**, using whatever CLI the user has: GitHub → `gh`, GitLab → `glab`, Gitea/Forgejo/Codeberg → `tea`. No CLI (or Bitbucket/self-hosted other) → button opens the host's "new repo" page in the browser, user pastes the URL back. Connect = any git URL | Same "use what's installed" rule as D1; the browser fallback means no host is a dead end |

**D3 note.** "Force-merge" in git terms means `-X ours` / `-X theirs`: on a clash it silently keeps
one side's paragraph and deletes the other's. Recommended instead: let git merge everything it can,
and only for real clashes keep both versions as two files. Same automation, one extra file, zero loss.

---

## Architecture

```
src/sync/                          ← lazily imported; never loaded when sync is off
├─ engine/                         pure — no vscode, no child_process (lint-enforced)
│  ├─ ports/  GitPort.ts  HostPort.ts  ToolProbe.ts
│  ├─ SyncEngine.ts                one run (§3.5)
│  ├─ SyncQueue.ts                 single-flight + backoff                (M6)
│  ├─ SyncLock.ts                  .gitpad/sync.lock
│  ├─ repoHealth.ts                pre-flight: branch, detached HEAD, in-progress ops, remote URL
│  ├─ classifyError.ts             git stderr → offline | auth | not-found | rejected | too-large | …
│  ├─ commitMessage.ts             messages + trailers (§3.7)
│  └─ merge/                       MergeEngine · lineMerge · conflictCopy  (M7)
├─ git/     CliGit.ts              implements GitPort by spawning git with D2's flags
│           CliGh.ts               implements HostPort via gh + unauthenticated visibility check
│           probeTools.ts          git/gh presence, versions, gh auth status
└─ vscode/  SyncSetup.ts · SyncStatusBar.ts · SyncTriggers.ts · activateSync.ts
```

---

## Case catalogue

Every case gets a **behaviour** and a **proof** (`U` = vitest unit, `S` = simulator, `I` =
integration, `M` = manual). Rule for anything unlisted: **stop syncing, keep every file, say what
happened in plain words.** Stopping is always safe; guessing is not.

### A. Tooling & credentials

| # | Case | Behaviour | Proof |
|---|---|---|---|
| A1 | `git` not installed | Warning + install link; sync commands disabled; local notes unaffected | U, M |
| A2 | `git` too old (< 2.38, needed for `merge-tree --write-tree`) | Same warning, naming the version found | U |
| A3 | Host CLI (`gh`/`glab`/`tea`) not installed | *Create* offers: install link **or** "create on website" (opens new-repo page, paste URL back); *Connect* works | U, M |
| A4 | `gh` installed, not logged in | *Create* offers "Run `gh auth login`" (opens a terminal with it) | U, M |
| A5 | `gh` logged in to a different account than the repo owner | `gh repo list` shows that account's repos; connecting by URL still works if git's creds can reach it | M |
| A6 | `gh` token lacks `repo` scope | `gh repo create` fails → message with `gh auth refresh -s repo` | U |
| A7 | git has no credentials for the host | Fetch fails, `classifyError` → `auth`. State **paused (sign-in needed)**, message suggests `gh auth setup-git` / GCM / SSH | U |
| A8 | Credential helper wants to prompt (terminal) | `GIT_TERMINAL_PROMPT=0` → fails fast → A7 | U |
| A9 | SSH key with passphrase, no agent | `BatchMode=yes` → fails fast → A7, message mentions ssh-agent | U |
| A10 | Unknown SSH host key (first connect) | Fails fast → message: "connect once from a terminal to trust github.com" | U |
| A11 | Git Credential Manager opens its own browser sign-in | Allowed (that's the user's tool). Run has a 120 s timeout so it can't hang forever | M |
| A12 | Credentials revoked/expired later | Same as A7, mid-life. Local commits keep accumulating | U, S |
| A13 | Remote dev (WSL / SSH / Codespaces / Dev Containers) | git runs where the extension host runs; credentials there apply. Codespaces' built-in creds work. Documented, not special-cased | M |
| A14 | vscode.dev | Warning in the sync UI (D6) | I |
| A15 | git present but `user.name`/`user.email` unset | Set **repo-local** identity from `gh api user` (noreply email); if no `gh`, ask once and store repo-locally. Never touch global config | U |
| A16 | Corporate proxy / custom CA | Handled by user's git config (`http.proxy`, `http.sslCAInfo`) — we don't override those | M |

### B. Setup — choosing a repo

| # | Case | Behaviour | Proof |
|---|---|---|---|
| B1 | **Create new** — name free | `gh repo create <name> --private`, push vault, done | I (stubbed gh), M |
| B2 | Create — name already exists on the account | Offer: pick another name, or *connect to it instead* (→ B5–B10 checks) | U |
| B3 | Create under an org | Picker lists `gh` user + orgs; org may forbid private repos → surface gh's error | M |
| B4 | Create while offline | Fail with "you're offline", stay local, offer retry | U |
| B5 | **Connect existing** — repo is **empty** | Push the local vault into it | S |
| B6 | Connect — repo already a **GitPad vault** (`.gitpad/config.json` present) | Second-device path. See C-section for combining with local notes | S |
| B7 | Connect — repo has **non-GitPad content** (code, docs) | Refuse by default; explicit consent dialog mirroring §2.1; record `adoptedForeignRepo` | U, M |
| B8 | Connect — repo is **public** | Refuse; "make it private first" with link to settings. Override only via explicit consent | U |
| B9 | Connect — 404 / no access | "Repo not found or you don't have access" — git can't distinguish, so say both | U |
| B10 | Connect — read-only access (can fetch, can't push) | Detect on first push (`403`) → state **paused (read-only)** | U |
| B11 | Connect — archived repo | Push rejected → paused, "repo is archived" | U |
| B12 | Connect — no default branch / unusual default (`master`, `notes`) | Use the remote's HEAD branch; empty repo → create `main` | S |
| B13 | Connect — URL forms: `https://`, `git@`, `owner/name` shorthand, trailing `.git`, browser URL with `/tree/main` | Normalise all; shorthand assumes github.com | U |
| B14 | Create/connect — GitLab, Gitea, Forgejo, Codeberg | Same flows via `glab`/`tea` or browser fallback; privacy checked via their API | U, M |
| B14b | Create/connect — unknown host | Browser fallback for create; privacy unverifiable → one-time acknowledgement | U, M |
| B15 | Connect — repo uses **Git LFS** or **submodules** | Refuse: "unsupported repo shape" (we'd silently mis-sync pointer files) | U |
| B16 | Connect — repo is huge | Clone with progress + cancel; no blocking modal | M |

### C. Setup — the local vault's starting state

| # | Local vault | Behaviour | Proof |
|---|---|---|---|
| C1 | Empty, not git | `git clone` into it (or `init` + push for create) | S |
| C2 | Has notes, not git | `init`, commit local notes, then: empty remote → push; non-empty remote → **merge unrelated histories** through MergeEngine with an empty base (every same-path pair = "both added" → keep both) | S |
| C3 | Already a GitPad repo with **no remote** | Add remote, then as C2 | S |
| C4 | Already a GitPad repo with **the same remote** | Nothing to set up — just enable | U |
| C5 | Already a GitPad repo with a **different remote** | Ask: switch remote (unsynced commits kept and pushed) or cancel | M |
| C6 | Foreign repo, consent given in Phase 1 | Re-verify consent now (plan §3.1); still never auto-enabled | U |
| C7 | Vault folder sits **inside** a parent git repo | Refuse unless the vault itself becomes its own repo root (nested `.git`) — and warn that the parent repo will now see it as untracked unless they ignore it | U, M |
| C8 | Has notes **and** remote is a different GitPad vault | Same as C2 — two vaults merge; nothing deleted; name clashes become "(from <device>)" copies | S |

### D. Every sync run — happy paths

| # | Case | Behaviour | Proof |
|---|---|---|---|
| D1 | Nothing changed anywhere | No commit, no animation, timestamp updates silently | S |
| D2 | Local changes only | Commit → push | S |
| D3 | Remote changes only | Fast-forward; reload **clean** open editors | S |
| D4 | Both changed, different files | Merge commit with two parents → push | S |
| D5 | Both changed, same file, different paragraphs | Line merge, no copy | S |
| D6 | Both changed, same paragraph | Keep local, write `Note (conflict from <device>, <date>).pad`, list in Conflicts | S |
| D7 | Push rejected (someone pushed meanwhile) | Re-fetch, re-merge, retry — max 3, then back off | S |

### E. Every sync run — the file-level cases

| # | Case | Behaviour | Proof |
|---|---|---|---|
| E1 | Deleted here, edited there (and vice versa) | Keep the edited version | S |
| E2 | Deleted both sides | Gone (both agreed) | S |
| E3 | Same new path added both sides, different content | Keep both, rename one | S |
| E4 | Renamed here, edited there | Detect rename (`--find-renames`); apply edit at the new path. If undetectable → keep both | S |
| E5 | Renamed both sides to different names | Keep one file at one name, other name gets a copy — never lose either edit | S |
| E6 | **Case-only rename** (`note.pad` → `Note.pad`) on Windows/macOS | Two-step rename via temp name; treat case-twins arriving from Linux as E3 | S, M |
| E7 | Remote filename **invalid on this OS** (`:` `?` trailing dot, reserved `CON`) | Don't check it out raw — write it under a sanitised name, log it, keep git's path intact | U, M |
| E8 | Path > 260 chars on Windows | Set repo-local `core.longpaths=true` | M |
| E9 | Frontmatter `updated` differs only | Take the later value, no conflict | U |
| E10 | `.gitpad-order` both changed | Union + dedupe, never a conflict copy | U |
| E11 | Trash (`.trash/`) | Syncs as ordinary files — restoring on one device restores everywhere | S |
| E12 | Non-`.pad` files in the repo (README, images) | Synced as-is, invisible in the tree, never deleted by us | S |
| E13 | Binary file both-modified | Keep both, no line merge | U |
| E14 | CRLF from another device | `autocrlf=false` → bytes preserved; markdown pipeline already tolerates CRLF | U |
| E15 | Empty folders | Git can't store them → add `.gitkeep` on folder creation so folders sync | U |
| E16 | **Mass deletion arriving** (> 50 % of notes, or > 20 files) | Pause and ask before applying. Legit deletes are rare; a bad device or script is not | S |
| E17 | File > 100 MB (GitHub hard limit) | Exclude from commit, warn by name, keep it local | U |

### F. Every sync run — the environment fighting back

| # | Case | Behaviour | Proof |
|---|---|---|---|
| F1 | Offline / DNS / timeout | State **offline**, commits accumulate, retry on backoff + on window focus | S |
| F2 | Network dies **mid-push** or **mid-fetch** | Next run re-fetches; git's objects are atomic; nothing lost | S |
| F3 | VS Code crashes / killed mid-run | Leftover `.git/index.lock` older than 2 min + no live owner → remove; our own `sync.lock` has pid+timestamp takeover | S |
| F4 | Two VS Code windows, same vault | `sync.lock` serialises; second window waits | U |
| F5 | User edits a note **during** a sync | Commit snapshots first; edits after the snapshot are the next run's changes. Fast-forward never overwrites a **dirty** editor buffer | S, M |
| F6 | User ran git by hand: different branch checked out | Pause: "GitPad syncs `<branch>`, you're on `<other>`". Never switch for them | U |
| F7 | Detached HEAD / mid-rebase / mid-merge / mid-cherry-pick / stash present | Pause with plain explanation. Don't touch it | U |
| F8 | Conflict markers already in a file (from manual git use) | Treat as ordinary content — never "resolve" them | U |
| F9 | `.git` corrupt | Pause; offer "re-clone into a fresh folder and copy unsynced notes over" — never delete the broken one | M |
| F10 | Remote **force-pushed** (unrelated / rewritten history) | Pause: "remote history was rewritten". No auto-reset. The full recovery is M8 | S |
| F11 | Remote branch deleted | Pause, offer to re-push | S |
| F12 | Repo **renamed / transferred** | GitHub redirects — works; we update the stored URL from the redirect | M |
| F13 | Repo **deleted** | Fetch 404 → pause; offer *create new* or *connect other*; local stays intact | U |
| F14 | Repo flips **public** | Visibility check → pause + warn (plan §3.1) | U |
| F15 | Branch protection rejects push | Pause, show GitHub's message | U |
| F16 | Rate limited / GitHub outage (5xx) | Treat as offline with longer backoff | U |
| F17 | User edited files outside VS Code while closed | Next run commits them like any change | S |
| F18 | Clock skew between devices | We never order by commit time; frontmatter `updated` uses each device's clock — accepted | — |
| F19 | User's global hooks (husky, pre-commit), signing, `autocrlf` | Neutralised per call (D2) | U |
| F20 | Antivirus / OneDrive locks a file on Windows (`EBUSY`) | Retry the run on backoff; never half-apply | M |
| F21 | Vault itself inside OneDrive/Dropbox | Warn once at setup — two sync systems on one folder corrupt `.git` | M |

### G. Lifecycle

| # | Case | Behaviour | Proof |
|---|---|---|---|
| G1 | Turn sync **off** | Stop the scheduler; keep `.git` and remote; nothing deleted | I |
| G2 | Turn back on | Normal run catches up | S |
| G3 | Disconnect repo | Remove remote config only; local history stays | U |
| G4 | Switch to another repo | = C5 | M |
| G5 | Change vault folder while sync on | Sync follows the vault; new folder goes through setup checks | M |
| G6 | Uninstall GitPad | Nothing to clean — it's a normal git repo the user can keep using | — |
| G7 | Device id | Random id in device-local, gitignored `.gitpad/device.json`; used only for conflict-copy names + trailer | U |
| G8 | `.gitignore` | GitPad writes `.gitpad/sync.lock`, `.gitpad/device.json`, `.gitpad/cache/` on setup; never removes user lines | U |

---

## M5 — Detection, setup, GitService, Sync now

| Step | Work | Covers |
|---|---|---|
| 5.1 | `sync/` skeleton, ports, lint boundary, `SYNC_ENABLED`, lazy import | — |
| 5.2 | `probeTools` + `classifyError` (table of real stderr strings from git/gh) | A1–A12, F1, F13–F16 |
| 5.3 | `CliGit` with D2 flags, timeouts, cancellation | A8–A11, F19 |
| 5.4 | `CliGh` + unauthenticated visibility check + URL normaliser | B1–B4, B8, B13, B14, F14 |
| 5.5 | `repoHealth` pre-flight | F6–F9, B15, C7 |
| 5.6 | `SyncEngine.run()` without merge; diverged → stop as `needs-merge` | D1–D3, D7, F2, F10, F11 |
| 5.7 | `SyncLock` + stale lock cleanup | F3, F4 |
| 5.8 | Setup flow: **Create** or **Connect** (picker from `gh repo list` if available, else URL box) + all B/C checks + attribution disclosure | B, C, A15, F21, G8 |
| 5.9 | Commands: Enable/Disable Sync, Sync now, Disconnect; settings page Sync section | G1–G4 |

## M6 — Scheduler and sync UI

| Step | Work | Covers |
|---|---|---|
| 6.1 | `SyncQueue` single-flight + backoff (fake Clock) | D7, F1, F16 |
| 6.2 | Triggers: save/fs change debounce, focus, poll, startup | F17 |
| 6.3 | Status bar states incl. **paused (reason)** | A7, F6–F15 |
| 6.4 | Sidebar footer — animate only on real change | D1 |
| 6.5 | Settings keys in manifest + settings page | — |

## M7 — Merge engine and simulator

| Step | Work | Covers |
|---|---|---|
| 7.1 | **Simulator first**: bare repo + N vaults, scripted + seeded-random interleavings, kill points, content-conservation assertion. Runs against real `git` | everything marked S |
| 7.2 | `MergeEngine`: run `git merge-tree`, apply its clean result, turn each conflicted path into a conflict copy | D4–D6, E1–E5, E13 |
| 7.3 | Unrelated-history merge (empty base) | C2, C3, C8 |
| 7.4 | Frontmatter + `.gitpad-order` + `.gitkeep` special cases via `DocumentType` merge hooks | E9, E10, E15 |
| 7.5 | OS hazards: case-only rename, invalid names, long paths | E6–E8 |
| 7.6 | Mass-deletion guard + 100 MB guard | E16, E17 |
| 7.7 | Conflicts section in the tree; merge log in output channel | D6 |
| 7.8 | Flip `SYNC_ENABLED`, README, PROGRESS, 0.2.0 | — |

---

## Exit criteria

| Criterion (plan §3.9) | Proven by |
|---|---|
| Two machines converge without intervention | Simulator + real two-machine run |
| Killing the network mid-sync loses nothing | Simulator kill points (F2, F3) |
| Same paragraph on two machines → two files | D6 fixtures + simulator |
| Sync disabled = zero network, zero git, zero activation cost | Integration test: `sync/` never loaded, no child process spawned |
| **New:** every case above has its proof, or is listed in PROGRESS as knowingly unproven | Checklist in PROGRESS |

---

## Demo deliverable

At the end of M7: a recorded walkthrough in **real desktop VS Code**, driven by Playwright's Electron
mode with video recording on, plus a screenshot per step. Script covers: no-git warning, setup
(create + connect), Sync now, auto-sync after typing, offline → reconnect, a two-vault same-paragraph
edit producing a conflict copy. Uses a throwaway private repo created for the demo.
