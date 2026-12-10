# Promo video: what works, and how ours is built

The full-app promo for X, LinkedIn, YouTube (and Shorts/Reels). It is recorded from the real
extension against real GitHub, then composed by script, so it can be re-made after any UI change.

## What the research says

Sources are mostly vendor and agency blogs, so treat the numbers as rough guidance. The patterns
they agree on are the useful part.

| Finding | Where it showed up |
|---|---|
| Hook in the first 1–3 s. Show the payoff or name the pain; no logo intro, no slow build. | [PlayPlay](https://playplay.com/blog/video-hooks/), [Komet](https://www.kometmedia.com/blogs/tips-for-writing-better-video-hooks), [adsgen](https://adsgen.ai/blog/product-demo-video-examples) |
| Most feeds play muted: burn the message into on-screen text. | [Guideflow](https://www.guideflow.com/blog/social-media-demos), [Descript](https://www.descript.com/blog/article/linkedin-video-the-complete-guide) |
| Completion rate beats length. Shorts/Reels ~25–45 s; LinkedIn and X do best under ~60–90 s. | [bytecap](https://www.bytecap.io/blog/optimal-short-form-video-length-retention-analysis), [retensis](https://retensis.com/blog/audience-retention-benchmarks-2026), [Neal Schaffer](https://nealschaffer.com/linkedin-videos/) |
| Show 3–5 capabilities doing real work, then one clear CTA. | [TechSmith](https://www.techsmith.com/blog/make-demo-video/), [overseeros](https://www.overseeros.com/blog/product-demo-video-script) |
| Dev-tool launches that travel show the product doing a real task, uncut, with little copy. | [hackmamba](https://hackmamba.io/tech-influencer-marketing/best-product-launches-on-twitter/), [infrasity](https://www.infrasity.com/blog/x-twitter-product-launch-developer-tool) |
| Auto-zoom on the action, a smoothed cursor and a framed window are what make screen recordings look produced (the Screen Studio look). | [Screen Studio](https://screen.studio/), [Open Design](https://open-design.ai/blog/product-demo-zoom-effects/) |
| Sound on visual beats: cut on the music, a whoosh on camera moves, a pop on reveals; don't overdo it. | [Open Design](https://open-design.ai/blog/sound-design-product-videos/), [Uppbeat](https://uppbeat.io/blog/sound-effects/how-to-add-sound-effects-to-videos) |
| Upload natively (not a YouTube link); LinkedIn favours clean, professional visuals. | [Sendspark](https://blog.sendspark.com/linkedin-video-specs), [Adobe](https://www.adobe.com/express/learn/blog/video-ads-linkedin) |

## How the video applies it

- **Hook (0–3 s):** opens zoomed on a note mid-typing with "Stop alt-tabbing to take notes.", then
  pulls back to reveal VS Code on the music's drop.
- **Seven beats, ~4 s each:** slash commands and checklists, folders and filter, full-text search,
  themes, one-click private repo, auto-sync, a second machine, and a same-line conflict with both
  versions kept. Real GitHub, no mock-ups.
- **Muted-first:** every beat has a short caption; keyboard shortcuts are drawn as keycaps.
- **Produced look:** spring camera that follows the action, window framed on a branded
  background, captions and camera moves snapped to a 120 BPM beat grid.
- **Sound:** synthesized score (nothing to license) with a drop on the reveal; UI sounds on clicks,
  typing, captions, sync success, arrivals and conflicts. Mastered to -14 LUFS.
- **One CTA:** end card with "Search "GitPad" in Extensions" and the repo link.
- **Three cuts from one take:** 16:9 (X, YouTube, LinkedIn), 1:1 (LinkedIn feed), 9:16
  (Shorts, Reels). The vertical cut zooms tighter so UI text stays readable on a phone.

## Re-making it

```bash
npm run compile && npm run test:integration   # downloads VS Code once
npm i --no-save playwright-core
node scripts/promo/record.mjs <empty folder> <new repo name>   # add --dry to skip sync
node scripts/promo/compose.mjs <that folder> <output folder> [landscape,square,vertical]
```

Recording creates a private repository on the signed-in `gh` account. Composing needs Microsoft
Edge (or set `PROMO_BROWSER`) and `ffmpeg`.
