// End-to-end check of the preview flow on Chromium: loads the built extension
// (with <all_urls> added, since activeTab needs a real click), serves the
// fixture over HTTP, runs capturePreview from the service worker and checks
// the preview tab. A second page holds a cross-site iframe taller than the
// window, rendered by another process.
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
manifest.host_permissions = ['<all_urls>'];
await writeFile(join(ext, 'manifest.json'), JSON.stringify(manifest));

const fixture = await readFile(join(root, 'test/fixture.html'));
// 127.0.0.1 and localhost are different sites: the iframe gets its own process.
const frameServer = createServer((_req, res) =>
  res.end(`<!doctype html><body style="margin: 0; font: 40px sans-serif">${
    Array.from({ length: 12 }, (_, i) => `<div style="height: 200px; background: rgb(0, 128, 255)">block ${i + 1}</div>`).join('')
  }`),
).listen(0);
const framePage = `<!doctype html>
<style>html, body { margin: 0; height: 100%; overflow: hidden; }
  .main { height: 100vh; overflow-y: auto; }
  iframe { display: block; width: 100%; height: 2400px; border: 0; }</style>
<div class="main"><iframe src="http://localhost:${frameServer.address().port}/"></iframe><p>end</p></div>`;
const server = createServer((req, res) => res.end(req.url === '/iframe' ? framePage : fixture)).listen(0);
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
  const capture = async (url) => {
    await p.send('Page.navigate', { url });
    await sleep(1500);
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
} finally {
  cleanup();
}
