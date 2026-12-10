// Runs the page script (src/page.js) and the Chromium capture path on a page
// in headless Chromium, checks the capture and that the page is restored.
// Usage: node test/cdp-test.mjs [url] [keep|hide] [out.png]
//   default: the fixtures test/fixture.html and test/fixture-layer.html;
//   default out: a temporary file per page
//   WAIT=<ms> waits longer after loading the page (default 1500).
import { readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { check, connect, launch, makeVisible, sleep } from './cdp.mjs';

const fixture = new URL('./fixture.html', import.meta.url).href;
const layerFixture = new URL('./fixture-layer.html', import.meta.url).href;
const [url, mode = 'keep', out] = process.argv.slice(2);
const pageJs = await readFile(new URL('../src/page.js', import.meta.url), 'utf8');

// Checks of each fixture while the page is prepared for the capture.
const prepared = {
  [fixture]: async (p, m) => {
    const lazy = await p.evaluate(`document.getElementById('lazy').textContent`);
    check(m.height > m.clientHeight * 3, 'page height covers the inner scroll container');
    check(m.height < 4300, 'blank space after the content is trimmed');
    check(lazy === 'LAZY: loaded', 'lazy content is loaded before the capture');
  },
  [layerFixture]: async (p, m) => {
    const end = await p.evaluate(`document.getElementById('end').getBoundingClientRect().bottom + scrollY`);
    const nav = await p.evaluate(`document.getElementById('nav-bottom').getBoundingClientRect().bottom + scrollY`);
    const list = await p.evaluate(`getComputedStyle(document.getElementById('list')).overflowY`);
    check(m.height > m.clientHeight * 2, 'page height covers the scroll container of the full-screen layer');
    check(end <= m.height && m.height - end < 100, 'the layer ends the page');
    check(Math.abs(nav - (m.height - 6)) <= 2, 'the side menu and its inner container reach the end of the page');
    check(list === 'auto', 'the list behind the layer keeps its own scrolling');
  },
};

const browser = await launch(9333, ['--allow-file-access-from-files']);
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { browser.close(); process.exit(1); });

try {
  for (const page of url ? [url] : [fixture, layerFixture]) {
    const name = page === layerFixture ? 'layer' : 'page';
    await capture(page, out ?? join(tmpdir(), `affresco-${name}-${mode}.png`));
  }
} finally {
  browser.close();
}

async function capture(page, file) {
  const tab = await fetch('http://127.0.0.1:9333/json/new?about:blank', { method: 'PUT' }).then((r) => r.json());
  const p = await connect(tab.webSocketDebuggerUrl);
  await p.send('Page.enable');
  await p.send('Page.navigate', { url: page });
  await makeVisible(p);
  await sleep(Number(process.env.WAIT ?? 1500));

  const scrollOf = `[scrollY, ...[...document.querySelectorAll('[id]')].map((e) => e.scrollTop)].join()`;
  const before = await p.evaluate(scrollOf);
  const m = await p.evaluate(`${pageJs}; affrescoPrepare(${JSON.stringify(mode)})`);
  console.log(`${page}: page ${m.width}x${m.height}, viewport ${m.viewportWidth}x${m.clientHeight}`);
  await prepared[page]?.(p, m);

  const scale = Math.min(m.dpr, 16384 / Math.max(m.width, m.height));
  // A tab that is not in front can hang on captureScreenshot in headless mode.
  await p.send('Page.bringToFront');
  // Same steps as captureDebugger in src/background.js.
  await p.send('Emulation.setDeviceMetricsOverride', {
    width: m.viewportWidth, height: m.height, deviceScaleFactor: 0, mobile: false,
  });
  await sleep(500);
  const { data } = await p.send('Page.captureScreenshot', {
    format: 'png', fromSurface: true,
    clip: { x: 0, y: 0, width: m.width, height: m.height, scale: scale / m.dpr },
  });
  await p.send('Emulation.clearDeviceMetricsOverride');
  await writeFile(file, Buffer.from(data, 'base64'));
  await p.evaluate('affrescoRestore()');
  console.log(`wrote ${file}`);

  check((await p.evaluate(scrollOf)) === before, 'scroll positions are restored');
  check((await p.evaluate('!!window.__affresco')) === false, 'page state is cleared');
  p.close();
}
