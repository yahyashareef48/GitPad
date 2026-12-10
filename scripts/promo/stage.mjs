/*
 * What the recording needs inside VS Code: a smooth, visible cursor with click
 * ripples. Captions, camera moves and cards are NOT drawn here -- they're
 * logged as events and drawn by compose.mjs, so the camera can zoom without
 * zooming the text and the cut can be retimed without re-recording.
 */

const STAGE_CSS = `
#promo-cursor{position:fixed;left:0;top:0;z-index:2147483647;width:30px;height:30px;pointer-events:none;
  transform:translate(-3px,-2px);filter:drop-shadow(0 3px 6px rgba(0,0,0,.45));
  transition-property:left,top,opacity;transition-timing-function:cubic-bezier(.45,.05,.2,1)}
#promo-cursor svg{transition:transform .08s}
#promo-cursor.press svg{transform:scale(.84);transform-origin:3px 2px}
#promo-cursor.hidden{opacity:0}
.promo-ripple{position:fixed;z-index:2147483646;width:14px;height:14px;margin:-7px 0 0 -7px;border-radius:50%;
  border:3px solid #ff7a45;pointer-events:none;animation:promo-ripple .55s ease-out forwards}
@keyframes promo-ripple{to{transform:scale(4);opacity:0}}
.window-title,.window-title-text{visibility:hidden!important}
`;

const CURSOR_PATH = 'M3 2 L3 24 L9 18.5 L13 27 L17 25.2 L13 16.8 L21 16.8 Z';

export async function installStage(page) {
  await page.evaluate(({ css, d }) => {
    if (document.getElementById('promo-cursor')) return;
    const style = document.createElement('style');
    style.textContent = css;
    document.head.appendChild(style);
    // VS Code enforces Trusted Types, so no innerHTML: build the arrow by hand.
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('width', '30');
    svg.setAttribute('height', '30');
    svg.setAttribute('viewBox', '0 0 30 30');
    const arrow = document.createElementNS(ns, 'path');
    arrow.setAttribute('d', d);
    arrow.setAttribute('fill', '#fff');
    arrow.setAttribute('stroke', '#111');
    arrow.setAttribute('stroke-width', '1.6');
    arrow.setAttribute('stroke-linejoin', 'round');
    svg.appendChild(arrow);
    const cursor = document.createElement('div');
    cursor.id = 'promo-cursor';
    cursor.appendChild(svg);
    cursor.style.left = `${innerWidth * 0.6}px`;
    cursor.style.top = `${innerHeight * 0.6}px`;
    document.body.appendChild(cursor);
  }, { css: STAGE_CSS, d: CURSOR_PATH });
}

/**
 * `events` lets several windows log into one timeline; `win` tags every event
 * with the window it happened in.
 */
export function makeDirector(page, { events = [], win } = {}) {
  const now = () => Date.now() / 1000;
  const mark = (type, extra = {}) => events.push({ t: now(), type, ...(win ? { win } : {}), ...extra });
  const wait = (ms) => page.waitForTimeout(ms);

  async function cursorPos() {
    return page.evaluate(() => {
      const c = document.getElementById('promo-cursor');
      return { x: parseFloat(c.style.left), y: parseFloat(c.style.top) };
    });
  }

  async function moveTo(x, y) {
    const from = await cursorPos();
    const dist = Math.hypot(x - from.x, y - from.y);
    const ms = Math.round(Math.min(700, Math.max(240, dist * 0.85)));
    await page.evaluate(({ x, y, ms }) => {
      const c = document.getElementById('promo-cursor');
      c.style.transitionDuration = `${ms}ms`;
      c.style.left = `${x}px`;
      c.style.top = `${y}px`;
    }, { x, y, ms });
    await wait(ms + 50);
  }

  async function point(locator, { dx = 0.5, dy = 0.5 } = {}) {
    await locator.waitFor({ state: 'visible', timeout: 60_000 });
    const box = await locator.boundingBox();
    return { x: box.x + box.width * dx, y: box.y + box.height * dy };
  }

  async function click(locator, { dx, dy, before = 110 } = {}) {
    const { x, y } = await point(locator, { dx, dy });
    await moveTo(x, y);
    await wait(before);
    await page.evaluate(({ x, y }) => {
      const c = document.getElementById('promo-cursor');
      c.classList.add('press');
      setTimeout(() => c.classList.remove('press'), 140);
      const r = document.createElement('div');
      r.className = 'promo-ripple';
      r.style.left = `${x}px`;
      r.style.top = `${y}px`;
      document.body.appendChild(r);
      setTimeout(() => r.remove(), 700);
    }, { x, y });
    mark('click', { x, y });
    await page.mouse.click(x, y);
    await wait(160);
  }

  async function type(text, { min = 45, max = 95 } = {}) {
    for (const ch of text) {
      await page.keyboard.type(ch);
      mark('key');
      await wait(min + Math.random() * (max - min));
    }
  }

  async function key(combo) {
    mark('key');
    await page.keyboard.press(combo);
  }

  /** Caption text, drawn by the compositor. Empty string clears it. */
  const caption = (text, extra = {}) => mark('caption', { text, ...extra });

  /**
   * Where the camera should look: a locator, a {x,y,width,height} box in page
   * CSS pixels, or null for the whole window. `zoom` caps the zoom factor.
   */
  async function focus(target, { zoom = 2.2, pad = 40 } = {}) {
    let box = null;
    if (target && typeof target.boundingBox === 'function') {
      await target.waitFor({ state: 'visible', timeout: 60_000 });
      box = await target.boundingBox();
    } else if (target) {
      box = target;
    }
    mark('focus', { box, zoom, pad });
  }

  const hideCursor = (hidden) => page.evaluate((h) => document.getElementById('promo-cursor').classList.toggle('hidden', h), hidden);

  /** Playback speed for everything after this point (applied in the cut). */
  const pace = (speed) => mark('pace', { speed });

  return { events, mark, wait, moveTo, point, click, type, key, caption, focus, hideCursor, pace };
}
