// Chromium loads this file as a service worker, Firefox as a background script
// (after page.js and store.js, listed in its manifest).
if (typeof importScripts === 'function' && typeof affrescoPrepare === 'undefined') {
  importScripts('page.js', 'store.js');
}

const api = globalThis.browser ?? globalThis.chrome;
// Capture method by available API, not by browser name: the debugger API
// (Chromium), tabs.captureTab (Firefox), or scrolling captureVisibleTab.
const hasDebugger = typeof api.debugger?.attach === 'function';
const hasCaptureTab = typeof api.tabs.captureTab === 'function';
// runtime.getBrowserInfo exists only in Firefox.
const isFirefox = typeof api.runtime.getBrowserInfo === 'function';

// Largest bitmap side and area kept below browser canvas/texture limits.
const MAX_SIDE = hasDebugger ? 16384 : 32000;
const MAX_AREA = 250_000_000;
const RECT_CHUNK = 4000;
// CSS pixels left out at the edges of each stitched shot of a scroll container.
const EDGE = 8;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const errorText = (err) => String(err?.message ?? err);

api.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  let job;
  if (msg?.type === 'capture') job = captureDirect(msg.tabId, msg.options, Boolean(msg.save));
  else if (msg?.type === 'preview') job = capturePreview(msg.tabId, msg.options);
  else if (msg?.type === 'scroll') job = scrollToEdge(msg.tabId, msg.options, msg.edge);
  else return false;
  job
    .then((result) => sendResponse({ ok: true, ...result }))
    .catch((err) => sendResponse({ ok: false, error: errorText(err) }));
  return true;
});

api.commands.onCommand.addListener(async (command) => {
  if (command !== 'capture-preview') return;
  const [tab] = await api.tabs.query({ active: true, currentWindow: true });
  if (!tab) return;
  const options = await api.storage.local.get(['mode', 'area', 'from', 'to']);
  try {
    await api.action.setBadgeText({ tabId: tab.id, text: '...' });
    await capturePreview(tab.id, options);
    await api.action.setBadgeText({ tabId: tab.id, text: '' });
  } catch (err) {
    await api.action.setBadgeText({ tabId: tab.id, text: 'ERR' });
    await api.action.setTitle({ tabId: tab.id, title: `affresco: ${errorText(err)}` });
  }
});

// Capture for the popup's Copy/Save buttons: the image goes back as a data URL.
async function captureDirect(tabId, options, save) {
  const shot = await capture(tabId, options);
  if (save && isFirefox) {
    // Firefox closes the popup when the download starts, revoking its blob
    // URLs: the download is started from here instead.
    const blob = await (await fetch(shot.dataUrl)).blob();
    const url = URL.createObjectURL(blob);
    await api.downloads.download({ url, filename: shot.filename });
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    return { width: shot.width, height: shot.height, saved: true };
  }
  return shot;
}

// Capture stored in IndexedDB and shown in a preview tab next to the page.
async function capturePreview(tabId, options) {
  const { dataUrl, ...meta } = await capture(tabId, options);
  const blob = await (await fetch(dataUrl)).blob();
  const id = await affrescoStore.add({ ...meta, blob, created: Date.now() });
  const tab = await api.tabs.get(tabId);
  await api.tabs.create({
    url: api.runtime.getURL(`preview.html?id=${id}`),
    index: tab.index + 1,
    openerTabId: tabId,
  });
  return { id };
}

async function run(tabId, func, args = []) {
  const [res] = await api.scripting.executeScript({ target: { tabId }, func, args });
  return res?.result;
}

// Waits until the viewport height stops changing (the bar appears some time
// after the debugger attaches): at least 400 ms, at most 2 s.
async function waitForStableViewport(tabId) {
  const height = () => run(tabId, () => window.innerHeight).catch(() => null);
  const t0 = Date.now();
  let last = await height();
  let since = Date.now();
  while (Date.now() - t0 < 2000) {
    await sleep(100);
    const now = await height();
    if (now !== last) {
      last = now;
      since = Date.now();
    } else if (Date.now() - since >= 400) break;
  }
}

function outputScale(m) {
  const bySide = MAX_SIDE / Math.max(m.width, m.height);
  const byArea = Math.sqrt(MAX_AREA / (m.width * m.height));
  return Math.min(m.dpr, bySide, byArea);
}

// Options of a capture, as chosen in the popup:
//   mode: fixed elements, 'keep' or 'hide';
//   area: 'full' page, 'visible' window or 'part', between the scroll
//   percentages `from` and `to` (see affrescoMarkRange).
async function capture(tabId, { mode = 'keep', area = 'full', from = 0, to = 100 } = {}) {
  if (area === 'visible') return captureVisible(tabId);
  const part = area === 'part' && (from > 0 || to < 100) ? [from, to] : null;
  let attached = false;
  try {
    if (hasDebugger) {
      await api.debugger.attach({ tabId }, '1.3');
      attached = true;
      // The "debugging this browser" bar resizes the viewport: let it settle.
      await waitForStableViewport(tabId);
    }
    const inner = await captureShell(tabId, mode, part);
    if (inner) return inner;
    if (part) await run(tabId, affrescoMarkRange, part);
    const m = await run(tabId, affrescoPrepare, [mode, Boolean(part)]);
    if (!m) throw new Error('page did not respond');
    if (m.error) throw new Error(m.error);
    const scale = outputScale(m);
    let dataUrl;
    if (hasDebugger) dataUrl = await captureDebugger(tabId, m, scale);
    else if (hasCaptureTab) dataUrl = await captureRects(tabId, m, scale);
    else dataUrl = await captureScrolling(tabId, m, scale);
    return {
      dataUrl,
      filename: fileName(m.url),
      width: m.width,
      height: m.height,
      url: m.url,
      title: m.title,
    };
  } finally {
    await run(tabId, affrescoRestore).catch(() => {});
    if (attached) await api.debugger.detach({ tabId }).catch(() => {});
  }
}

// Scrolls the page to the start ('from') or the end ('to') of a partial
// capture, while the popup slider moves. Application frames the extension cannot script are left
// alone: the debugger is attached only to capture.
async function scrollToEdge(tabId, { from, to }, edge) {
  const shell = await run(tabId, affrescoShell);
  const target = shell ? await scriptableFrame(tabId, shell.frame) : { run: (...args) => run(tabId, ...args) };
  if (!target) return { scrolled: false };
  await target.run(affrescoMarkRange, [from, to, edge]);
  return { scrolled: true };
}

// The window as it is on screen: the page is neither scrolled nor changed, and
// the debugger is not needed.
async function captureVisible(tabId) {
  const m = await run(tabId, affrescoWindow);
  if (!m) throw new Error('page did not respond');
  const { windowId } = await api.tabs.get(tabId);
  const dataUrl = await api.tabs.captureVisibleTab(windowId, { format: 'png' });
  return { dataUrl, filename: fileName(m.url), ...m };
}

// Pages that are a frame around one iframe whose content scrolls inside it
// (Word and Excel on SharePoint and OneDrive): the content is drawn only near
// the window, so it is captured by scrolling its container and stitching the
// shots. Returns null when the page is not such a frame.
async function captureShell(tabId, mode, part) {
  const shell = await run(tabId, affrescoShell).catch(() => null);
  if (!shell) return null;
  const frame = await openFrame(tabId, shell.frame);
  if (!frame) return null;
  try {
    const mark = part ? await frame.run(affrescoMarkRange, part) : null;
    const s = await frame.run(affrescoInnerPrepare);
    if (!s) return null;
    if (s.error) throw new Error(s.error);
    // Scroll container in page coordinates.
    const box = { x: shell.frame.x + s.x, y: shell.frame.y + s.y, width: s.width, height: s.height };
    // Content to capture: all of it or a part, never less than the container
    // shows.
    const end = Math.min(s.scrollHeight, mark?.end ?? Infinity);
    let start = Math.max(0, Math.min(mark?.start ?? 0, end - box.height));
    if (start > 0) start = (await frame.run(affrescoInnerScrollTo, [start, true])) ?? 0;
    const contentHeight = Math.max(box.height, end - start);
    const keep = mode !== 'hide';
    // Keep: the page around the container (toolbars above, status bar below)
    // appears once, at its place. Hide: only the content of the container.
    const below = keep ? Math.max(0, shell.viewportHeight - (box.y + box.height)) : 0;
    const origin = keep ? { x: 0, y: box.y } : { x: box.x, y: 0 };
    const m = {
      width: keep ? shell.viewportWidth : box.width,
      height: origin.y + contentHeight + below,
      dpr: shell.dpr,
    };
    const scale = outputScale(m);
    const shoot = shooter(tabId, shell, scale);
    const { canvas, ctx } = makeCanvas(m, scale);
    const draw = (bitmap, rect, x, y) => {
      ctx.drawImage(
        bitmap,
        0, 0, bitmap.width, bitmap.height,
        Math.round(x * scale), Math.round(y * scale),
        Math.round(rect.width * scale), Math.round(rect.height * scale),
      );
      bitmap.close();
    };
    // First shot: the container with its frozen band, and the page above it.
    const first = keep ? { x: 0, y: 0, width: shell.viewportWidth, height: box.y + box.height } : box;
    draw(await shoot(first), first, 0, 0);
    if (keep) fillSides(ctx, scale, box, shell.viewportWidth, contentHeight - box.height);
    // Then the content below the band, one container height at a time. Each
    // shot leaves out an edge below the band and the next one covers the
    // bottom edge of the previous: shadows drawn along the edges of the
    // container do not repeat at every seam.
    const edge = Math.min(EDGE, Math.floor((box.height - s.band) / 4));
    const step = box.height - s.band - 2 * edge;
    const rest = { x: box.x, y: box.y + s.band + edge, width: box.width, height: box.height - s.band - edge };
    let top = start;
    for (let i = 0; top + box.height < start + contentHeight - 1 && i < 500; i++) {
      const next = await frame.run(affrescoInnerScrollTo, [top + step]);
      if (next === null || next <= top) break;
      top = next;
      draw(await shoot(rest), rest, rest.x - origin.x, origin.y + top - start + s.band + edge);
    }
    if (below > 0) {
      const bar = { x: 0, y: box.y + box.height, width: shell.viewportWidth, height: below };
      draw(await shoot(bar), bar, 0, origin.y + contentHeight);
    }
    return {
      dataUrl: await canvasToDataUrl(canvas),
      filename: fileName(shell.url),
      width: m.width,
      height: m.height,
      url: shell.url,
      title: shell.title,
    };
  } finally {
    await frame.run(affrescoInnerRestore).catch(() => {});
  }
}

// Beside the scroll container (its scrollbar, side panels) the page is shot
// only once: below the first shot these areas take their most frequent
// colour in it.
function fillSides(ctx, scale, box, viewportWidth, height) {
  const sides = [[0, box.x], [box.x + box.width, viewportWidth]].filter(([a, b]) => b - a >= 1);
  for (const [a, b] of sides) {
    const x = Math.floor(((a + b) / 2) * scale);
    const counts = new Map();
    for (let i = 1; i <= 9; i++) {
      const y = Math.floor((box.y + (box.height * i) / 10) * scale);
      const [r, g, bl] = ctx.getImageData(x, y, 1, 1).data;
      const key = `rgb(${r}, ${g}, ${bl})`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    ctx.fillStyle = [...counts].sort((p, q) => q[1] - p[1])[0][0];
    ctx.fillRect(
      Math.floor(a * scale), Math.floor((box.y + box.height) * scale),
      Math.ceil((b - a) * scale), Math.ceil(height * scale),
    );
  }
}

// Runs page functions in the iframe that fills the page. Frames the extension
// can script (same origin as the page) go through the scripting API; on
// Chromium, frames of other sites (rendered by another process) go through
// the debugger's child sessions, which need no host permission.
async function openFrame(tabId, rect) {
  const frame = await scriptableFrame(tabId, rect);
  if (frame || !hasDebugger) return frame;
  const sessions = [];
  const onEvent = (source, method, params) => {
    if (source.tabId !== tabId || source.sessionId || method !== 'Target.attachedToTarget') return;
    if (params.targetInfo?.type === 'iframe') sessions.push(params.sessionId);
  };
  api.debugger.onEvent.addListener(onEvent);
  try {
    await api.debugger.sendCommand({ tabId }, 'Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
    });
    // Frames that already exist are reported right after.
    await sleep(300);
  } catch {
    return null;
  } finally {
    api.debugger.onEvent.removeListener(onEvent);
  }
  for (const sessionId of sessions) {
    const run = (func, args = []) => evaluateIn({ tabId, sessionId }, func, args);
    if (frameFits(await run(affrescoFrameSize).catch(() => null), rect)) return { run };
  }
  return null;
}

// Recognizes the frame by the size reported by affrescoFrameSize.
const frameFits = (size, rect) =>
  size && !size.top && Math.abs(size.width - rect.width) <= 2 && Math.abs(size.height - rect.height) <= 2;

async function scriptableFrame(tabId, rect) {
  const results = await api.scripting
    .executeScript({ target: { tabId, allFrames: true }, func: affrescoFrameSize })
    .catch(() => []);
  const hit = results.find((r) => r.frameId !== 0 && frameFits(r.result, rect));
  if (!hit) return null;
  return {
    run: async (func, args = []) => {
      const [res] = await api.scripting.executeScript({ target: { tabId, frameIds: [hit.frameId] }, func, args });
      return res?.result;
    },
  };
}

async function evaluateIn(target, func, args) {
  const r = await api.debugger.sendCommand(target, 'Runtime.evaluate', {
    expression: `(${func})(...${JSON.stringify(args)})`,
    awaitPromise: true,
    returnByValue: true,
  });
  if (r.exceptionDetails) {
    throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
  }
  return r.result.value;
}

// Returns a function that captures a rectangle of the visible page (CSS
// pixels) as a bitmap, with the method available in this browser.
function shooter(tabId, shell, scale) {
  if (hasDebugger) {
    return async (rect) => {
      const { data } = await api.debugger.sendCommand({ tabId }, 'Page.captureScreenshot', {
        format: 'png',
        fromSurface: true,
        clip: { ...rect, scale: scale / shell.dpr },
      });
      return createImageBitmap(await (await fetch(`data:image/png;base64,${data}`)).blob());
    };
  }
  if (hasCaptureTab) {
    return async (rect) => {
      const url = await api.tabs.captureTab(tabId, { format: 'png', rect, scale });
      return createImageBitmap(await (await fetch(url)).blob());
    };
  }
  let lastShot = 0;
  return async (rect) => {
    const { windowId } = await api.tabs.get(tabId);
    // Chromium allows two captureVisibleTab calls per second.
    if (!isFirefox) await sleep(Math.max(0, lastShot + 550 - Date.now()));
    lastShot = Date.now();
    const url = await api.tabs.captureVisibleTab(windowId, { format: 'png' });
    const full = await createImageBitmap(await (await fetch(url)).blob());
    const px = full.width / shell.viewportWidth;
    const bitmap = await createImageBitmap(
      full,
      Math.round(rect.x * px), Math.round(rect.y * px),
      Math.round(rect.width * px), Math.round(rect.height * px),
    );
    full.close();
    return bitmap;
  };
}

// Chromium: one shot of the whole page through the DevTools protocol.
async function captureDebugger(tabId, m, scale) {
  const target = { tabId };
  // A viewport as tall as the page: with captureBeyondViewport alone,
  // cross-site iframes (painted by another process) stay blank below the
  // window.
  await api.debugger.sendCommand(target, 'Emulation.setDeviceMetricsOverride', {
    width: m.viewportWidth,
    height: m.top + m.height,
    deviceScaleFactor: 0,
    mobile: false,
  });
  try {
    await sleep(500);
    // Device pixels = CSS pixels * dpr * clip.scale.
    const { data } = await api.debugger.sendCommand(target, 'Page.captureScreenshot', {
      format: 'png',
      fromSurface: true,
      clip: { x: 0, y: m.top, width: m.width, height: m.height, scale: scale / m.dpr },
    });
    return `data:image/png;base64,${data}`;
  } finally {
    await api.debugger.sendCommand(target, 'Emulation.clearDeviceMetricsOverride').catch(() => {});
  }
}

// Firefox: tabs.captureTab renders any rectangle of the page, in chunks.
async function captureRects(tabId, m, scale) {
  const { canvas, ctx } = makeCanvas(m, scale);
  for (let y = 0; y < m.height; y += RECT_CHUNK) {
    const h = Math.min(RECT_CHUNK, m.height - y);
    const url = await api.tabs.captureTab(tabId, {
      format: 'png',
      rect: { x: 0, y: m.top + y, width: m.width, height: h },
      scale,
    });
    const bitmap = await createImageBitmap(await (await fetch(url)).blob());
    ctx.drawImage(bitmap, 0, Math.round(y * scale));
    bitmap.close();
  }
  return canvasToDataUrl(canvas);
}

// Fallback: scroll the prepared page one viewport at a time and stitch the
// visible captures. Fixed elements are already absolute boxes, so they
// appear once.
async function captureScrolling(tabId, m, scale) {
  const { windowId } = await api.tabs.get(tabId);
  const { canvas, ctx } = makeCanvas(m, scale);
  for (let y = 0; y < m.height; y += m.clientHeight) {
    const top = await run(tabId, affrescoScrollTo, [m.top + y]);
    // Chromium allows two captureVisibleTab calls per second.
    if (y > 0 && !isFirefox) await sleep(550);
    const url = await api.tabs.captureVisibleTab(windowId, { format: 'png' });
    const bitmap = await createImageBitmap(await (await fetch(url)).blob());
    // Bitmap pixels per CSS pixel; the source rectangle leaves out scrollbars.
    const px = bitmap.width / m.viewportWidth;
    ctx.drawImage(
      bitmap,
      0, 0, Math.round(m.width * px), Math.round(m.clientHeight * px),
      0, Math.round((top - m.top) * scale), Math.round(m.width * scale), Math.round(m.clientHeight * scale),
    );
    bitmap.close();
  }
  return canvasToDataUrl(canvas);
}

// OffscreenCanvas works in service workers and background pages alike.
function makeCanvas(m, scale) {
  const canvas = new OffscreenCanvas(Math.round(m.width * scale), Math.round(m.height * scale));
  return { canvas, ctx: canvas.getContext('2d') };
}

async function canvasToDataUrl(canvas) {
  const blob = await canvas.convertToBlob({ type: 'image/png' });
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

function fileName(href) {
  let base = 'page';
  try {
    const u = new URL(href);
    base = `${u.hostname}${u.pathname}`;
  } catch {}
  base = base.replace(/[^a-z0-9.-]+/gi, '_').replace(/^_+|_+$/g, '').slice(0, 120) || 'page';
  const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
  return `${base}_${stamp}.png`;
}
