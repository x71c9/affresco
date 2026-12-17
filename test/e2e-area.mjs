// End-to-end check of the capture areas on Chromium: the visible window, taken
// without scrolling or changing the page, and captures that start and end where
// the slider scrolled the page, a container or an application frame. Separate from e2e-preview.mjs because
// captureVisibleTab needs access to every site when there is no real click to
// grant activeTab.
// Usage: node test/e2e-area.mjs   (run `npm run build` first)
import { cp, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { check, connect, extensionWorker, launch, makeVisible, sleep } from './cdp.mjs';

const root = new URL('..', import.meta.url).pathname;
const ext = join(await mkdtemp(join(tmpdir(), 'affresco-area-')), 'ext');
await cp(join(root, 'dist/chromium'), ext, { recursive: true });
const manifest = JSON.parse(await readFile(join(ext, 'manifest.json'), 'utf8'));
manifest.host_permissions = ['<all_urls>'];
await writeFile(join(ext, 'manifest.json'), JSON.stringify(manifest));

const fixture = await readFile(join(root, 'test/fixture.html'));
// Content 5000 px tall: rows of 100 px, each with its colour.
const colour = (row) => `${row * 5},100,0`;
const rows = Array.from({ length: 50 }, (_, i) => `<div style="height: 100px; background: rgb(${colour(i)})"></div>`).join('');
const pages = {
  // Scrolls as a document, with a sticky header, a fixed bottom bar and a box
  // that a script shows only while the page is scrolled.
  '/long': `<!doctype html>
<style>body { margin: 0; } .head { position: sticky; top: 0; height: 50px; background: rgb(0, 0, 255); }
  .bar { position: fixed; left: 0; right: 0; bottom: 0; height: 40px; background: rgb(0, 0, 0); }
  .pin { position: fixed; left: 0; top: 0; width: 100px; height: 50px; background: rgb(255, 0, 255); display: none; }</style>
<div class="head"></div>${rows}<div class="bar"></div><div class="pin"></div>
<script>addEventListener('scroll', () => (document.querySelector('.pin').style.display = scrollY > 200 ? 'block' : 'none'));</script>`,
  // The content is inside wrappers that count as sticky and fixed but scroll
  // with the page; a box is fixed only while the page is scrolled.
  '/wrapped': `<!doctype html>
<style>body { margin: 0; } .sticky { display: contents; position: sticky; top: 0; } .fixed { display: contents; position: fixed; }
  .pin { position: fixed; left: 0; top: 0; width: 100px; height: 50px; background: rgb(255, 0, 255); display: none; }</style>
<div class="sticky">${rows}</div><div class="fixed">${rows}</div><div class="pin"></div>
<script>addEventListener('scroll', () => (document.querySelector('.pin').style.display = scrollY > 200 ? 'block' : 'none'));</script>`,
  // A narrow box that happens to end at the bottom of the window, as a side
  // menu would, with the rest of the page below it.
  '/hero': `<!doctype html>
<style>body { margin: 0; } .head { height: 100px; background: rgb(0, 0, 255); } .hero { width: 40%; background: rgb(200, 200, 0); }</style>
<div class="head"></div><div class="hero"></div>${rows}
<script>document.querySelector('.hero').style.height = innerHeight - 100 + 'px';</script>`,
  // Scrolls in a container between a toolbar and a status bar, with a sticky
  // header in it.
  '/app': `<!doctype html>
<style>html, body { margin: 0; height: 100%; overflow: hidden; } body { display: flex; flex-direction: column; }
  .bar { flex: none; height: 60px; background: rgb(40, 40, 40); }
  .panel { flex: 1; min-height: 0; overflow-y: auto; }
  .head { position: sticky; top: 0; height: 50px; background: rgb(0, 0, 255); }
  .status { flex: none; height: 30px; background: rgb(0, 0, 0); }</style>
<div class="bar"></div><div class="panel"><div class="head"></div>${rows}</div><div class="status"></div>`,
  '/shell': `<!doctype html>
<style>html, body { margin: 0; height: 100%; overflow: hidden; }
  iframe { position: absolute; top: 0; left: 0; width: 100%; height: 100%; border: 0; }</style>
<iframe src="/app"></iframe>`,
};
const server = createServer((req, res) => res.end(pages[req.url] ?? fixture)).listen(0);
const pageUrl = `http://127.0.0.1:${server.address().port}/`;
const browser = await launch(9336, [`--load-extension=${ext}`]);
const cleanup = () => { browser.close(); server.close(); };
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { cleanup(); process.exit(1); });

try {
  const w = await extensionWorker(browser);
  check(w, 'extension service worker is running');
  const page = (await browser.list()).find((t) => t.type === 'page');
  const p = await connect(page.webSocketDebuggerUrl);
  await makeVisible(p);

  // Captures `path` with `options`; returns the image size, the colour of its
  // last rows and what happened to the page.
  // With `slide`, an expression for what scrolls, the two handles are moved
  // first: `start` and `end` are the content at the top and bottom edges.
  const capture = async (path, options, slide) => {
    await p.send('Page.navigate', { url: pageUrl + path });
    await sleep(1500);
    await p.evaluate(`(() => {
      window.scrolls = 0;
      window.changes = 0;
      document.addEventListener('scroll', () => window.scrolls++, true);
      new MutationObserver((list) => (window.changes += list.length))
        .observe(document, { subtree: true, childList: true, attributes: true });
    })()`);
    const edges = {};
    for (const edge of slide ? ['from', 'to'] : []) {
      const res = await w.evaluate(`(async () => {
        const [tab] = await chrome.tabs.query({ url: ${JSON.stringify(pageUrl + path)} });
        return scrollToEdge(tab.id, ${JSON.stringify(options)}, '${edge}');
      })()`);
      check(res.scrolled, `/${path}: the page follows the slider (${edge} ${options[edge]}%)`);
      const at = await p.evaluate(`(() => {
        const el = ${slide};
        return { top: el.scrollTop, height: el.clientHeight, max: el.scrollHeight - el.clientHeight };
      })()`);
      check(Math.abs(at.top - (at.max * options[edge]) / 100) <= 1, `/${path}: scrolled to ${at.top} px of ${at.max}`);
      edges[edge === 'from' ? 'start' : 'end'] = edge === 'from' ? at.top : at.top + at.height;
    }
    // As in e2e-preview.mjs: the debugger sends the headless tab to the back.
    const keepFront = setInterval(() => makeVisible(p).catch(() => {}), 300);
    const shot = await w.evaluate(`(async () => {
      const [tab] = await chrome.tabs.query({ url: ${JSON.stringify(pageUrl + path)} });
      // The fallback of browsers without the debugger: shots while scrolling.
      const scrolling = async () => {
        const m = await run(tab.id, affrescoPrepare, ['keep']);
        try {
          return { ...m, dataUrl: await captureScrolling(tab.id, m, outputScale(m)) };
        } finally {
          await run(tab.id, affrescoRestore);
        }
      };
      const { dataUrl, width, height } = await (${Boolean(options.scrolling)} ? scrolling() : capture(tab.id, ${JSON.stringify(options)}));
      const bitmap = await createImageBitmap(await (await fetch(dataUrl)).blob());
      const ctx = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d');
      ctx.drawImage(bitmap, 0, 0);
      // Colour of every row of pixels, near the right edge.
      const { data } = ctx.getImageData(bitmap.width - 30, 0, 1, bitmap.height);
      const colours = Array.from({ length: bitmap.height }, (_, y) => data.slice(y * 4, y * 4 + 3).join());
      const corner = [...ctx.getImageData(50, 20, 1, 1).data].slice(0, 3).join();
      const left = ctx.getImageData(50, 0, 1, bitmap.height).data;
      const pinned = Array.from({ length: bitmap.height }, (_, y) => left.slice(y * 4, y * 4 + 3).join()).includes('255,0,255');
      return { width, height, corner, pinned, image: [bitmap.width, bitmap.height].join('x'), colours, bottom: colours.at(-5) };
    })()`).finally(() => clearInterval(keepFront));
    const after = await p.evaluate(`({
      scrolls, changes,
      viewport: innerWidth + 'x' + innerHeight,
      vh: innerHeight,
      lazy: document.getElementById('lazy')?.textContent,
      top: document.getElementById('main')?.scrollTop,
    })`);
    return { ...shot, ...after, ...edges };
  };

  const visible = await capture('', { area: 'visible' });
  check(visible.image === visible.viewport, `visible window: capture as large as the window (${visible.image})`);
  check(visible.bottom === '34,34,34', 'visible window: the bottom bar is at the bottom');
  check(visible.scrolls === 0 && visible.changes === 0, 'visible window: the page is neither scrolled nor changed');
  check(visible.top === 900, 'visible window: the scroll position is kept');

  // Stitched shots: what scrolls with the page is never hidden.
  const stitched = await capture('wrapped', { scrolling: true });
  const blank = [];
  for (let y = 50; y < 10000; y += 100) if (stitched.colours[y] !== colour(Math.floor(y / 100) % 50)) blank.push(y);
  check(stitched.height === 10000 && blank.length === 0, `stitched shots: every row is drawn (${blank.length} missing of 100)`);
  check(!stitched.pinned, 'stitched shots: a box shown while scrolling is left out');

  const hero = await capture('hero', { scrolling: true });
  const moved = [];
  for (let y = 50; y < 5000; y += 100) if (hero.colours[hero.vh + y] !== colour(Math.floor(y / 100))) moved.push(y);
  check(hero.height === hero.vh + 5000 && moved.length === 0, `a box that ends with the window is not a side column (${moved.length} rows out of place, ${hero.height} px)`);

  // The fixture has a 40 px bar below its scroll container.
  const main = `document.getElementById('main')`;
  const full = await capture('', { area: 'full' });
  const part = await capture('', { area: 'part', from: 0, to: 30 }, main);
  check(part.height === part.end + 40, `top of a container: ends where it was scrolled (${part.height} px of ${full.height})`);
  check(part.bottom === '34,34,34', 'top of a container: the bottom bar is at the end');
  check(full.lazy === 'LAZY: loaded' && part.lazy === 'LAZY: waiting', 'top of a container: the rest is not loaded');
  check(part.top === part.end - (part.vh - 40), 'top of a container: the scroll position is restored');
  const all = await capture('', { area: 'part', from: 0, to: 100 });
  check(all.height === full.height, '0-100%: the full page');
  const single = await capture('', { area: 'part', from: 40, to: 40 });
  check(single.height === single.vh, `40-40%: one window (${single.height} px)`);
  check(single.top === 900, '40-40% without the slider: the scroll position is restored');

  // The part between the handles, whatever the debugger bar takes from the
  // window meanwhile. `above` and `below`: height of the bars around what
  // scrolls; `over`: height of the bar over its end. The sticky header (50 px,
  // the first thing in the content) stays at the top of the part.
  const middle = async (name, path, slide, { above, below, over }) => {
    const c = await capture(path, { area: 'part', from: 20, to: 60 }, slide);
    const row = (y) => colour(Math.floor((y - 50) / 100));
    check(c.height === above + c.end - c.start + below, `${name}: as tall as the part (${c.start}-${c.end}, ${c.height} px)`);
    check(c.colours[above + 10] === '0,0,255', `${name}: the sticky header is at the top`);
    const wrong = [];
    for (let y = c.start + 55; y < c.end - over - 5; y += 10) {
      // Right at the border between two rows the colour may be either.
      if ((y - 50) % 100 < 2 || (y - 50) % 100 > 97) continue;
      if (c.colours[above + y - c.start] !== row(y)) wrong.push(y);
    }
    check(wrong.length === 0, `${name}: every row is at its place (${wrong.slice(0, 5)})`);
    check(c.bottom === '0,0,0', `${name}: the bottom bar is at the end`);
    return c;
  };
  const long = await middle('part of a page', 'long', 'document.scrollingElement', { above: 0, below: 0, over: 40 });
  check(long.corner === '255,0,255', 'part of a page: a box shown while scrolling is kept');
  const app = await middle('part of a container', 'app', `document.querySelector('.panel')`, { above: 60, below: 30, over: 0 });
  check(app.colours[10] === '40,40,40', 'part of a container: the toolbar is at the top');
  await middle('part of an application frame', 'shell', `document.querySelector('iframe').contentDocument.querySelector('.panel')`, { above: 60, below: 30, over: 0 });
} finally {
  cleanup();
}
