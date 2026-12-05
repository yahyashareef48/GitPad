import { promises as fsp } from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';

/*
 * Records the VS Code window through Chrome DevTools screencast frames, then
 * stitches them into an mp4 with their real timing. Works without the window
 * having focus, and captures exactly what VS Code renders.
 */
export async function startRecording(page, outDir) {
  await fsp.mkdir(outDir, { recursive: true });
  const cdp = await page.context().newCDPSession(page);
  const frames = [];
  let n = 0;
  cdp.on('Page.screencastFrame', async ({ data, metadata, sessionId }) => {
    const file = path.join(outDir, `f${String(n++).padStart(6, '0')}.jpg`);
    frames.push({ file, t: metadata.timestamp });
    await fsp.writeFile(file, Buffer.from(data, 'base64'));
    await cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
  });
  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 85, everyNthFrame: 1 });

  return async function stop(mp4) {
    await cdp.send('Page.stopScreencast').catch(() => {});
    await new Promise((r) => setTimeout(r, 300));
    const end = Date.now() / 1000;
    const lines = [];
    frames.forEach((frame, i) => {
      const next = frames[i + 1]?.t ?? end;
      lines.push(`file '${frame.file.replace(/\\/g, '/')}'`, `duration ${Math.max(0.01, next - frame.t).toFixed(3)}`);
    });
    lines.push(`file '${frames.at(-1).file.replace(/\\/g, '/')}'`);
    const list = path.join(outDir, 'frames.txt');
    await fsp.writeFile(list, lines.join('\n'));
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', list, '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2,fps=30', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '20', mp4]);
    return frames.length;
  };
}

/** A caption bar drawn into the workbench, so the video explains itself. */
export async function caption(page, text) {
  await page.evaluate((value) => {
    let el = document.getElementById('demo-caption');
    if (!el) {
      el = document.createElement('div');
      el.id = 'demo-caption';
      el.style.cssText = 'position:fixed;left:50%;bottom:44px;transform:translateX(-50%);z-index:100000;max-width:70%;padding:10px 18px;border-radius:8px;background:rgba(0,0,0,.82);color:#fff;font:600 17px/1.35 Segoe UI,sans-serif;text-align:center;box-shadow:0 4px 18px rgba(0,0,0,.4);pointer-events:none;transition:opacity .25s';
      document.body.appendChild(el);
    }
    el.style.opacity = value ? '1' : '0';
    if (value) el.textContent = value;
  }, text);
}
