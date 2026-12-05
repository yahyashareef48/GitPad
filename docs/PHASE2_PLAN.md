# Phase 2 — Git sync: build plan (M5 → M7)

## Summary

Turn the shipped local vault into an **opt-in, invisible** Git-synced vault. Three milestones, each
shippable on its own and each ending in something you can click:

| | Milestone | You can… | Est. lines |
|---|---|---|---|
| **M5** | Auth · setup wizard · `GitService` · **Sync now** | sign in with GitHub, create/connect a private repo, press a button and it syncs (fast-forward cases only) | ~1,400 |
| **M6** | Scheduler · status bar · sidebar footer · offline/backoff | stop pressing the button — it syncs 5 s after you stop typing, and tells you quietly | ~800 |
| **M7** | `MergeEngine` · conflict copies · Conflicts view · **sync simulator** | edit on two machines at once and never lose a byte → **Phase 2 ships** | ~1,300 |

**Total ≈ 3,500 lines** (≈ 55 % tests). M8 (history compaction) stays deferred — see §3.8 of the plan.

Jump to: [Decisions to make first](#decisions-to-make-first) · [Architecture](#architecture) ·
[M5](#m5--auth-wizard-gitservice-sync-now) · [M6](#m6--scheduler-and-sync-ui) ·
[M7](#m7--merge-engine-and-simulator) · [Exit criteria](#exit-criteria) · [Risks](#risks)

The design and its reasoning live in [IMPLEMENTATION_PLAN.md §3](IMPLEMENTATION_PLAN.md#3-phase-2--optional-git-sync).
This file is the **build order**, not a second copy of the design.

---

## Decisions to make first

Each has a recommendation; none blocks starting M5 except **D1**.

| # | Decision | Recommendation | Why |
|---|---|---|---|
| **D1** | Where does sync code sit relative to the `vscode` boundary? | `src/sync/` split in two: `sync/engine/` (pure, lint-banned from `vscode`, vitest-tested) and `sync/vscode/` (auth, status bar, wiring) | Merge logic is where the bugs will be; it must run in plain vitest like `core/` does |
| **D2** | How does isomorphic-git reach the disk? | Give it Node's `fs` directly, **not** our `FileSystem` port | isomorphic-git needs `lstat`, `readlink`, etc. Adapting the port is busywork, and sync never runs in the browser host anyway. Note editing still goes through the port |
| **D3** | Is sync available in **vscode.dev** (web extension host)? | No, not in Phase 2. Sync commands hide when `env.uiKind === Web` | Node `fs` + CORS proxy for git-over-HTTP are both problems there; revisit later |
| **D4** | Co-author trailer default | Keep default **on**, disclosed in the wizard with the toggle inline (§6 of the plan) | Already argued; just confirming it ships this way |
| **D5** | Ship M5 to the Marketplace before M7? | **No.** M5/M6 build behind `SYNC_ENABLED` in `shared/features.ts`; flag flips at M7 | A sync with no merge engine can hit "diverged" and has nothing safe to do but stop. Users shouldn't meet that |

---

## Architecture

```
src/sync/                         ← new; lazily imported, absent from activation when sync is off
├─ engine/                        pure — NO vscode (lint-enforced, like core/)
│  ├─ ports/   GitPort.ts  RemotePort.ts  AuthPort.ts
│  ├─ SyncEngine.ts               one run: commit → fetch → compare → ff / push / merge (§3.5)
│  ├─ SyncQueue.ts                single-flight + dirty flag + backoff            (M6)
│  ├─ SyncLock.ts                 .gitpad/sync.lock, stale-lock takeover
│  ├─ commitMessage.ts            "Edit X" / "Update N notes" + trailers          (§3.7)
│  └─ merge/                                                                      (M7)
│     ├─ MergeEngine.ts           per-file decision table (§3.6)
│     ├─ lineMerge.ts             node-diff3 wrapper
│     └─ conflictCopy.ts          "Note (conflict from <device>, <date>).pad"
├─ git/        IsomorphicGit.ts   implements GitPort over isomorphic-git + node fs
├─ remote/     GitHubRemote.ts    implements RemotePort over @octokit/rest
└─ vscode/                        extension-host side
   ├─ GitHubAuth.ts               vscode.authentication 'github' ['repo']
   ├─ SyncWizard.ts               create / connect / adopt flows
   ├─ SyncStatusBar.ts                                                            (M6)
   ├─ SyncTriggers.ts             edit/fs/focus/timer → SyncQueue                 (M6)
   └─ activateSync.ts             the single entry point extension.ts lazy-imports
```

Rules carried over:

- `extension.ts` does `if (syncEnabled) await import('./sync/vscode/activateSync')` — nothing else
  touches `sync/`. Sync off = zero git, zero network, zero activation cost (exit criterion 4).
- `MergeEngine` gets a per-type `merge` hook through `DocumentType` (§1.2) — not a `.pad` special case.
- `core/` must not import from `sync/`. Add that to the ESLint boundary rule in the same commit that
  creates the folder.
- New deps — `isomorphic-git` (MIT), `@octokit/rest` (MIT), `node-diff3` (MIT). Licence re-checked
  at install time per §5.1.

---

## M5 — Auth, wizard, GitService, Sync now

Goal: a user can go from a local vault to a private GitHub repo, and a second machine can clone it.

| Step | Work | Proof |
|---|---|---|
| 5.1 | Create `sync/` skeleton, ports, ESLint boundary for `sync/engine/`, `SYNC_ENABLED` flag, lazy import | lint fails on a deliberate `vscode` import in `engine/` |
| 5.2 | `IsomorphicGit` adapter: init, status, add/remove all, commit, fetch, push, fast-forward, resolve refs, `isDescendent` | vitest against a temp dir + local bare repo (no network) |
| 5.3 | `GitHubAuth` + `GitHubRemote`: session, create private repo, `checkVisibility`, credential callback for isomorphic-git | integration test with a stubbed Octokit; one manual run against real GitHub |
| 5.4 | `SyncEngine.run()` **without merge**: commit → fetch → equal / push / fast-forward; `diverged` returns a `needs-merge` result and stops cleanly | vitest: all four branches over two clones of a bare repo |
| 5.5 | `SyncLock` in `.gitpad/` with stale-lock takeover (pid + timestamp) | vitest: two engines, one waits |
| 5.6 | Privacy gate: every run checks the remote is still private; public → **pause + warn** | vitest with fake RemotePort |
| 5.7 | Wizard — **Create new repo** (seed from vault) · **Connect existing** (clone into empty folder; non-empty → explicit warning) · **Adopt local `.git`** (reuse §2.1 `detectVaultCandidate`, re-verified now) · attribution disclosure | manual walkthrough of all three on a scratch account |
| 5.8 | `GitPad: Sync now` command + `GitPad: Enable Sync` / `Disable Sync`; reload open editors after fast-forward | integration: command registered; manual two-machine fast-forward |
| 5.9 | Settings page **Sync** section: account, repo, sign out, attribution toggle — reading/writing VS Code config only (§5.4) | manual |
| 5.10 | `.gitignore` the device-local files (`.gitpad/sync.lock`, device id) | vitest: they never appear in a commit |

**Watch for:** `.gitpad/config.json` *is* synced; the device id and lock are *not*. Get this split
right in 5.10 or two machines will fight over one lock file.

---

## M6 — Scheduler and sync UI

Goal: nobody presses Sync now except when they want to.

| Step | Work | Proof |
|---|---|---|
| 6.1 | `SyncQueue`: single-flight, dirty-flag coalescing, exponential backoff 5 s → 5 min | vitest with the fake `Clock` — no real timers |
| 6.2 | `SyncTriggers`: debounced (`gitpad.sync.idleDelayMs`, 5 s) on save + vault fs change; focus/blur; poll (`pollIntervalMs`, 5 min); activation | vitest for debounce reset; integration for wiring |
| 6.3 | Offline as a state: network errors → `offline`, commits keep accumulating, no backoff spam in the log | vitest: fetch throws `ENOTFOUND` → state `offline`, local commit exists |
| 6.4 | Status bar: `idle · pending · syncing · offline · conflict · paused`, click → quick-pick menu | integration + manual |
| 6.5 | Sidebar footer: state line, `⟳ Sync now`, `↻ Reload`, conflict click-through. **Animate only on real change** | manual: leave idle 1 min, footer must not flash |
| 6.6 | `gitpad.sync.auto` / `.enabled` / `.idleDelayMs` / `.pollIntervalMs` / `.onStartup` / `.attribution` in the manifest + settings page | manual: change in either UI shows in the other |

---

## M7 — Merge engine and simulator

Goal: the `needs-merge` stop from 5.4 becomes a silent, lossless merge. **Build the simulator first.**

| Step | Work | Proof |
|---|---|---|
| 7.1 | **Sync simulator** (`test/sim/`): bare repo + N vault dirs in temp, scripted edit/sync interleavings, asserts convergence **and** a content-conservation check (every line ever written is in some file) | runs red against M5's engine on a diverged case — that's the point |
| 7.2 | `MergeEngine` decision table from §3.6, one pure function per row | vitest table-driven, one case per row |
| 7.3 | `lineMerge` via `node-diff3`; overlap → `conflictCopy` with the `GitPad-Device` trailer naming | vitest + round-trip fixtures |
| 7.4 | Frontmatter-aware: merge `updated` by taking the max, never conflict on it alone | vitest: two edits to different paragraphs never produce a copy |
| 7.5 | `.gitpad-order` merge — advisory file, union and dedupe rather than conflict (§2.7) | vitest |
| 7.6 | Wire into `SyncEngine`: diverged → merge → commit → push; push rejected → retry from fetch, max 3 | simulator goes green |
| 7.7 | **Conflicts** section in the sidebar tree, listing conflict copies until deleted/renamed | manual |
| 7.8 | Merge log to the output channel — "what happened to my note" always answerable | manual |
| 7.9 | Randomised simulator run (seeded, ~500 interleavings incl. kill-mid-sync) in CI | green, seed printed on failure |
| 7.10 | Flip `SYNC_ENABLED`, update README (attribution line), PROGRESS, bump to 0.2.0 | `test:integration` + two real machines |

---

## Exit criteria

Straight from §3.9 — each mapped to the thing that proves it:

| Criterion | Proven by |
|---|---|
| Two machines editing the same vault converge without intervention | simulator 7.1/7.9 + manual two-machine run |
| Killing the network mid-sync and restoring it loses nothing | simulator kill-points + 6.3 |
| Same paragraph edited on two machines → two files, not one mangled one | 7.3 fixtures + simulator |
| Sync disabled = zero network, zero git, zero activation cost | integration test asserting `sync/` module never loaded; activation time measured |

---

## Risks

| Risk | Mitigation |
|---|---|
| isomorphic-git edge cases on Windows paths / CRLF | `core.autocrlf` irrelevant (isomorphic-git ignores user config); add a CRLF note to the simulator corpus |
| An open, unsaved editor during a fast-forward | Reload only clean editors; dirty ones keep their buffer and the next save becomes a normal local change that merges |
| Two VS Code windows on one vault | `SyncLock` (5.5) |
| GitHub rate limits from 5-minute polling | Fetch is plain git, not the REST API; Octokit is only used for create + visibility (visibility check cached per session) |
| Merge engine loses content | Content-conservation assertion in the simulator is the gate, not code review |
| `.vsix` size jump | isomorphic-git + Octokit load lazily; measure after M5 and record in PROGRESS |
