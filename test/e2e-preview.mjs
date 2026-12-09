// End-to-end check of the preview flow on Chromium: loads the built extension
// (with host permission for the test pages added, since activeTab needs a
// real click), serves the fixture over HTTP, runs capturePreview from the
// service worker and checks the preview tab. A second page holds a cross-site
// iframe taller than the window, rendered by another process. Two more pages
// are a frame around an application iframe (as Word and Excel online) whose
// list draws only the rows near the window: one from the same site, reached
// through the scripting API, one from another site, which the extension may
// not script and reaches through the debugger.
// Usage: node test/e2e-preview.mjs [out.png]   (run `npm run build` first)
import { cp, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { check, connect, launch, makeVisible, sleep } from './cdp.mjs';

const root = new URL('..', import.meta.url).pathname;
const work = await mkdtemp(join(tmpdir(), 'affresco-e2e-'));
const out = process.argv[2] ?? join(work, 'preview.png');
const ext = join(work, 'ext');
await cp(join(root, 'dist/chromium'), ext, { recursive: true });
const manifest = JSON.parse(await readFile(join(ext, 'manifest.json'), 'utf8'));
// The pages only, not the cross-site frames (localhost).
manifest.host_permissions = ['http://127.0.0.1/*'];
await writeFile(join(ext, 'manifest.json'), JSON.stringify(manifest));

const fixture = await readFile(join(root, 'test/fixture.html'));
// Application in an iframe: a toolbar, a status bar, a list of 300 rows of
// 30 px that renders only the rows near the window, a sticky header in the
// list and a floating button over it.
const ROWS = 300;
const appPage = `<!doctype html>
<style>html, body { margin: 0; height: 100%; overflow: hidden; }
  .bar { position: absolute; top: 0; left: 0; right: 0; height: 60px; background: rgb(40, 40, 40); }
  .panel { position: absolute; top: 60px; left: 0; right: 0; bottom: 30px; overflow-y: auto; }
  .head { position: sticky; top: 0; height: 30px; background: rgb(255, 200, 0); z-index: 1; }
  .rows { position: relative; height: ${ROWS * 30}px; }
  .row { position: absolute; left: 0; right: 0; height: 30px; }
  .float { position: absolute; top: 70px; left: 10px; width: 40px; height: 40px; background: rgb(255, 0, 255); }
  .status { position: absolute; bottom: 0; left: 0; right: 0; height: 30px; background: rgb(0, 0, 0); }</style>
<div class="bar"></div>
<div class="panel" id="panel"><div class="head"></div><div class="rows" id="rows"></div></div>
<div class="float"></div><div class="status"></div>
<script>
  const panel = document.getElementById('panel');
  const rows = document.getElementById('rows');
  const colors = ['rgb(255, 0, 0)', 'rgb(0, 160, 0)', 'rgb(0, 0, 255)'];
  const render = () => {
    const first = Math.max(0, Math.floor(panel.scrollTop / 30) - 2);
    const last = Math.min(${ROWS - 1}, Math.ceil((panel.scrollTop + panel.clientHeight) / 30) + 2);
    rows.textContent = '';
    for (let i = first; i <= last; i++) {
      const row = document.createElement('div');
      row.className = 'row';
      row.style.top = i * 30 + 'px';
      row.style.background = colors[i % 3];
      rows.appendChild(row);
    }
  };
  panel.addEventListener('scroll', render);
  render();
</script>`;
const shellPage = (src) => `<!doctype html>
<style>html, body { margin: 0; height: 100%; overflow: hidden; }
  iframe { position: absolute; top: 0; left: 0; width: 100%; height: 100%; border: 0; }</style>
<iframe src="${src}"></iframe>`;
// 127.0.0.1 and localhost are different sites: the iframe gets its own process.
const frameServer = createServer((req, res) =>
  res.end(req.url === '/app' ? appPage : `<!doctype html><body style="margin: 0; font: 40px sans-serif">${
    Array.from({ length: 12 }, (_, i) => `<div style="height: 200px; background: rgb(0, 128, 255)">block ${i + 1}</div>`).join('')
  }`),
).listen(0);
const frameOrigin = `http://localhost:${frameServer.address().port}`;
const framePage = `<!doctype html>
<style>html, body { margin: 0; height: 100%; overflow: hidden; }
  .main { height: 100vh; overflow-y: auto; }
  iframe { display: block; width: 100%; height: 2400px; border: 0; }</style>
<div class="main"><iframe src="${frameOrigin}/"></iframe><p>end</p></div>`;
const pages = {
  '/iframe': framePage,
  '/app': appPage,
  '/shell-same-site': shellPage('/app'),
  '/shell-cross-site': shellPage(`${frameOrigin}/app`),
};
const server = createServer((req, res) => res.end(pages[req.url] ?? fixture)).listen(0);
const pageUrl = `http://127.0.0.1:${server.address().port}/`;

const browser = await launch(9335, [`--load-extension=${ext}`]);
const cleanup = () => { browser.close(); server.close(); frameServer.close(); };
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { cleanup(); process.exit(1); });

try {
  // Some browser builds load other extensions too: pick ours by name.
  let w;
  for (let i = 0; i < 50 && !w; i++) {
    await sleep(200);
    for (const t of (await browser.list()).filter((t) => t.type === 'service_worker')) {
      const c = await connect(t.webSocketDebuggerUrl);
      if ((await c.evaluate('chrome.runtime.getManifest().short_name')) === 'Affresco') { w = c; break; }
      c.close();
    }
  }
  check(w, 'extension service worker is running');
  // The browser drops a suggested shortcut that conflicts with its own ones
  // (Alt+Shift+P creates a tab group in recent Chromium versions)
  const shortcuts = await w.evaluate('chrome.commands.getAll().then((all) => all.map((c) => [c.name, c.shortcut]))');
  const missing = shortcuts.filter(([, shortcut]) => !shortcut).map(([name]) => name);
  check(missing.length === 0, `every command has its shortcut (${shortcuts.map((s) => s.join(' ')).join(', ')})`);

  const page = (await browser.list()).find((t) => t.type === 'page');
  const p = await connect(page.webSocketDebuggerUrl);
  await makeVisible(p);

  // Captures `url` in the page tab and returns the preview tab it opens.
  const seen = new Set();
  const capture = async (url, before) => {
    await p.send('Page.navigate', { url });
    await sleep(1500);
    if (before) await before();
    // The extension attaching the debugger sends the headless tab back to the
    // background, where rendering stops and captureScreenshot hangs: keep it
    // in front while the capture runs (a real browser captures the visible tab).
    const keepFront = setInterval(() => makeVisible(p).catch(() => {}), 300);
    const res = await w.evaluate(`(async () => {
      const [tab] = await chrome.tabs.query({ url: ${JSON.stringify(url)} });
      return capturePreview(tab.id, 'keep');
    })()`);
    clearInterval(keepFront);
    check(res?.id, 'capture is stored');
    let preview;
    for (let i = 0; i < 30 && !preview; i++) {
      await sleep(200);
      preview = (await browser.list()).find(
        (t) => t.type === 'page' && t.url.includes('/preview.html') && !seen.has(t.id),
      );
    }
    check(preview, 'preview tab is opened');
    seen.add(preview.id);
    const v = await connect(preview.webSocketDebuggerUrl);
    await makeVisible(v);
    await sleep(800);
    return v;
  };

  const v = await capture(pageUrl);
  const state = await v.evaluate(`({
    meta: document.getElementById('meta').textContent,
    status: document.getElementById('status').textContent,
    natural: [img.naturalWidth, img.naturalHeight],
    shown: [img.clientWidth, img.clientHeight],
    viewport: [innerWidth, innerHeight],
  })`);
  check(state.natural[0] > 1000 && state.natural[1] > 3000, `preview shows the capture (${state.natural.join('x')})`);
  check(state.shown[1] <= state.viewport[1], 'fit mode shows the whole image in the window');
  check(state.status === '', 'preview reports no error');
  const { data } = await v.send('Page.captureScreenshot', { format: 'png' });
  await writeFile(out, Buffer.from(data, 'base64'));
  console.log(`wrote ${out}`);

  // Cross-site iframe: its content is painted down to the bottom of the
  // iframe, not only near the window.
  const f = await capture(`${pageUrl}iframe`);
  const pixel = await f.evaluate(`(() => {
    const c = document.createElement('canvas');
    c.width = img.naturalWidth;
    c.height = img.naturalHeight;
    const ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0);
    // The 2400 px iframe fills almost the whole page: 90% is near its bottom.
    const y = Math.round(img.naturalHeight * 0.9);
    return [...ctx.getImageData(Math.round(c.width / 2), y, 1, 1).data].slice(0, 3).join(',');
  })()`);
  check(pixel === '0,128,255', `cross-site iframe is painted to its bottom (pixel ${pixel})`);

  // Application frames: the list is captured by scrolling it. Every row is
  // drawn, down to the last one; the sticky header and the floating button
  // appear once; the list scroll position comes back.
  for (const [name, path] of [['same-site', '/shell-same-site'], ['cross-site', '/shell-cross-site']]) {
    const panel = async (expression) => {
      if (name === 'same-site') {
        return p.evaluate(`document.querySelector('iframe').contentDocument.getElementById('panel').${expression}`);
      }
      const t = (await browser.list()).find((x) => x.type === 'iframe' && x.url === `${frameOrigin}/app`);
      const c = await connect(t.webSocketDebuggerUrl);
      try {
        return await c.evaluate(`document.getElementById('panel').${expression}`);
      } finally {
        c.close();
      }
    };
    const a = await capture(`${pageUrl}${path.slice(1)}`, () => panel('scrollTop = 500'));
    const shot = await a.evaluate(`(() => {
      const c = document.createElement('canvas');
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      const ctx = c.getContext('2d');
      ctx.drawImage(img, 0, 0);
      const at = (x, y) => [...ctx.getImageData(x, y, 1, 1).data].slice(0, 3).join(',');
      const column = (x, from) => {
        const seen = new Set();
        for (let y = from; y < c.height; y++) seen.add(at(x, y));
        return [...seen];
      };
      const row = (i) => at(640, 60 + 30 + i * 30 + 15);
      return {
        size: [c.width, c.height],
        head: at(640, 75),
        rows: [row(0), row(151), row(${ROWS - 1})],
        status: at(640, c.height - 15),
        heads: column(640, 120).includes('255,200,0'),
        floats: column(30, 120).includes('255,0,255'),
      };
    })()`);
    check(shot.size[1] === 60 + 30 + ROWS * 30 + 30, `${name} application: capture as tall as the whole list (${shot.size.join('x')})`);
    check(shot.head === '255,200,0', `${name} application: list header at the top`);
    check(shot.rows.join(' ') === '255,0,0 0,160,0 0,0,255', `${name} application: rows drawn down to the last one (${shot.rows.join(' ')})`);
    check(shot.status === '0,0,0', `${name} application: status bar at the bottom`);
    check(!shot.heads && !shot.floats, `${name} application: header and floating button appear once`);
    check((await panel('scrollTop')) === 500, `${name} application: list scroll position is restored`);
  }
} finally {
  cleanup();
}
