# GitPad — Instagram Reel plan

Handoff for the main thread. Build this **after** the current full-app demo is done. It is a
separate, native-vertical cut, not a resize of the landscape video.

## Summary

- **Goal:** one 20–25 s Reel people watch to the end, replay, and send to a friend. Those three
  signals (watch time, rewatches, DM sends) drive Reels reach, especially to non-followers.
- **Core idea:** two devices stacked on one phone screen. You type on the top one, and it appears
  on the bottom one. That is the "send this to a friend" moment.
- **What's different from the last videos:**
  - Recorded vertical at native 1080×1920.
  - Every caption sits inside Instagram's safe zone.
  - It ends on the same frame it starts with, so it loops.
  - It ships with a music-free version, so Yahya can add Instagram's own audio.
- **Estimated work:** ~400–600 lines of script changes. Reuse `scripts/promo` (cursor, captions,
  event-synced SFX, cut/score pipeline).

Jump to: [Rules](#rules-from-the-research) · [Storyboard](#storyboard-22-s) ·
[How to record](#how-to-record-it) · [Audio](#audio) · [Deliverables](#deliverables) ·
[Posting](#posting-notes-for-yahya) · [Checklist](#acceptance-checklist) · [Sources](#sources)

---

## Rules from the research

1. **Hook in the first 1.5 s.** Show the payoff before anything else, and never open on a logo
   card. Instagram shows its own caption overlay after about 1.5 s, so the hook must already be on
   screen.
2. **Short and complete.** 20–25 s. Under ~15 s completes best, 21–34 s is the common sweet spot,
   and over 60 s loses completion. A short Reel watched twice beats a long one abandoned.
3. **Loop.** The last frame should cut cleanly into the first frame, so replays count.
4. **Mute-friendly.** Big text carries the whole story without sound.
5. **Safe zone.** On the 1080×1920 canvas, keep text and key UI out of:
   - the top ~250 px
   - the bottom ~350–420 px (caption and username)
   - the right ~120 px (like/comment/share buttons)

   Safe area is roughly x 60–960, y 260–1500. Guides disagree a little on the exact numbers, so use
   the tighter values.
6. **Original, native-looking content.** Instagram favors originals over reposts. Upload a clean
   file without other platforms' watermarks.
7. **One promise.** "Your notes sync through your own GitHub, and nothing is lost." Every scene
   proves that promise. The feature tour belongs in the YouTube video.
8. **Built to be sent.** Include one moment someone would forward ("look, it just appears"), plus a
   caption line that asks for a send.

## Storyboard (≈22 s)

Captions are 2–5 words, at least 64 px, white on a dark pill, placed in the upper-middle safe area.

| Time | Picture | Caption | Sound |
|---|---|---|---|
| 0.0–2.0 | **Hook:** the split screen is already live. Top window types "Pack a rain jacket", and the same line pops into the bottom window. | **"Type here…"** → **"…it's on your other PC"** | key taps, then a chime as it lands |
| 2.0–5.0 | Tight zoom on the bottom note, line highlighted | **"Synced through YOUR GitHub"** | soft whoosh into the zoom |
| 5.0–9.0 | One-click setup, sped up: Set up sync → Create private repo → "Sync is on" | **"One click. Private repo."** | clicks, success chime |
| 9.0–15.0 | Conflict: both windows edit the same line at once. Toast appears, and two versions sit side by side in the tree. | **"Same line, two devices?"** → **"Both versions kept."** | two quick taps, gentle alert, chime |
| 15.0–19.0 | Offline: top window goes offline, keeps typing, footer reads "Offline". It reconnects and the line appears below. | **"Offline? Keep writing."** | muted thud, then the chime returns |
| 19.0–22.0 | **Loop setup:** pull back to the same split-screen framing as frame 0, with the logo small in the safe area. | **"GitPad · free for VS Code"** | final chime that leads into the next loop |

The final frame must match frame 0 (same layout and the same empty line), so the loop is seamless.
No end card with a URL; links aren't clickable in Reels, so the link goes in bio.

## How to record it

- **Two VS Code windows in portrait.** Launch two instances, each laid out about 720×620 logical
  at `--force-device-scale-factor=1.5`, giving about 1080×930 each. Each window uses its own vault
  clone of the same repo (the "laptop" and "desktop" devices). Composite them stacked into
  1080×1920, using the space between them for captions.
- Use the **real sync**, not a fake: both windows run GitPad against one private test repo. Set
  `gitpad.sync.idleDelayMs` low (about 800) so the line lands quickly, then speed up any remaining
  wait in the edit.
- **Zoom, don't shrink.** For close-ups, crop into one window (Screen Studio style, eased
  zoom-follow), never scale the whole window down. Text on screen should read at about 40 px or
  larger on the 1080-wide canvas.
- Hide what doesn't help: activity bar, minimap and breadcrumbs. Collapse the sidebar except in the
  tree and conflict shots.
- Keep the existing animated cursor, click ripples and event-logged SFX from `scripts/promo`.
- Capture with CDP screencast as before, with frame timestamps feeding the cut.

## Audio

- **Export two mixes:**
  1. **`reel-sfx-only.mp4`** has the UI sounds only, no music. Yahya uploads this one and adds a
     track from Instagram's library inside the app. Business accounts should use the Sound
     Collection or "Original audio" tracks; chart songs aren't licensed for business use.
  2. **`reel-full-mix.mp4`** has SFX plus our synthesized music bed, for X, LinkedIn, or if he skips
     in-app music.
- Leave room under the SFX (peak about −3 dBFS) so in-app music doesn't clip. Normalize to about
  −14 to −16 LUFS.
- Cut on the beat: scene changes on beat boundaries (a 120 BPM grid works with most library
  tracks).

## Deliverables

All 1080×1920, H.264 + AAC, 30 fps:

- `gitpad-reel-sfx-only.mp4`
- `gitpad-reel-full-mix.mp4`
- `gitpad-reel-cover.png`: a 1080×1920 cover with the hook text kept inside the centre 1080×1350,
  so the profile grid crop doesn't cut it.
- A short caption text file (below).

Save them next to the other videos, in `Videos/GitPad Promo/reel/`.

## Posting notes (for Yahya)

- **Caption line 1 (the hook, under 125 characters):** "Notes in VS Code that sync through your
  own GitHub. No account, no lost lines."
- **Line 2 (ask for the send):** "Send this to the dev who keeps notes in 5 different apps."
- **3–5 hashtags:** #vscode #developer #productivity #opensource #github
- Put the link in bio; caption links aren't clickable.
- **Optional, but it helps a lot:** a 2–3 s selfie clip of Yahya saying "I built this" at the very
  start. A real face usually lifts dev-tool Reels. Only he can record it, so leave a slot and make
  it optional.

## Acceptance checklist

- [ ] The hook payoff (a line appearing on the second device) is visible before 1.5 s.
- [ ] Total length is 20–25 s.
- [ ] The last frame loops cleanly into the first.
- [ ] No caption or key UI falls outside x 60–960 / y 260–1500. Check with an overlay of the
      Instagram UI.
- [ ] Every caption is readable on a phone at arm's length: 64 px or larger, high contrast.
- [ ] It makes sense with the sound off.
- [ ] Real sync, real GitHub, no faked UI.
- [ ] Two mixes, the cover and the caption text are exported.

## Sources

- [Hopper HQ: Reel size and safe zones](https://www.hopperhq.com/blog/instagram-reel-size/)
- [TryMyPost: Reels safe zones 2026](https://www.trymypost.com/blog/instagram-reels-safe-zones-2026)
- [Quso: Reel dimensions](https://quso.ai/blog/instagram-reel-dimensions)
- [Later: Reels algorithm](https://later.com/blog/instagram-reels-algorithm/)
- [Buffer: Instagram algorithm 2026](https://buffer.com/resources//instagram-algorithms/)
- [Epidemic Sound: how the Instagram algorithm works](https://www.epidemicsound.com/blog/how-the-instagram-algorithm-works/)
- [Socialinsider: ideal Reels length](https://socialinsider.io/blog/instagram-reels-length/amp)
- [Klap: how long should Reels be](https://klap.app/blog/how-long-should-reels-be)
- [Later: trending songs on Reels and business accounts](https://later.com/blog/trending-songs-on-instagram-reels/)
- [ManyChat: trending songs with a business account](https://manychat.com/blog/how-to-use-trendy-songs-with-an-instagram-business-account)
- [Screen Studio: product demo videos](https://www.screen.studio/create/product-demo-videos)
