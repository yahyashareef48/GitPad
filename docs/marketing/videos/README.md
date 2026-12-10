# GitPad videos

Every video made for GitPad so far. All are recorded from the real extension against real GitHub;
the scripts that make them are in `scripts/demo/` and `scripts/promo/`.

| Folder | What | Made by |
|---|---|---|
| `sync-demo/` | 2:45 walkthrough proving sync works, plus 15 screenshots of each state | `scripts/demo/demo.mjs` |
| `promo-30s/` | First 30 s promo: 16:9, 1:1 and 9:16 | earlier promo scripts (superseded) |
| `full-demo/` | 45 s full-app demo: 16:9 (X, YouTube, LinkedIn), 1:1 (LinkedIn), 9:16 (Shorts) | `scripts/promo/record.mjs` + `compose.mjs` |
| `instagram-reel/` | **First draft** of the 22 s Reel, a music-free mix for in-app audio, cover and caption | `scripts/promo/reel-record.mjs` + `reel-compose.mjs` |

The research behind the full demo is in [../promo-video.md](../promo-video.md); the Reel follows
[../instagram-reel-plan.md](../instagram-reel-plan.md).

Known weak spots in the Reel draft: the setup, conflict and offline scenes use windows too narrow
for their side bar, the "Sync is on" toast is cut off, and the cover is cluttered.
