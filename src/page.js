// Functions injected into the captured tab with scripting.executeScript.
// Each one must stay self-contained: it is serialized and run in the page.

async function affrescoPrepare(mode) {
  if (window.__affresco) {
    return { error: 'a capture is already in progress on this page' };
  }
  const state = { styles: new Map(), scrolls: [], spacer: null };
  window.__affresco = state;

  const set = (el, prop, value) => {
    if (!state.styles.has(el)) state.styles.set(el, el.getAttribute('style'));
    el.style.setProperty(prop, value, 'important');
  };
  // Waits for layout to settle; the timeout covers tabs where rAF is paused.
  const frame = () =>
    new Promise((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(resolve));
      setTimeout(resolve, 100);
    });

  const root = document.scrollingElement || document.documentElement;
  const body = document.body || document.documentElement;
  // No page scrollbar: the width measured here stays the width of the capture
  // (the scrollbar would disappear only while capturing, cutting the right edge).
  set(document.documentElement, 'scrollbar-width', 'none');
  await frame();
  const vh = window.innerHeight;
  const elements = [document.documentElement, ...document.documentElement.querySelectorAll('*')];

  // 1. Scroll the window and every scroll container back to the top.
  state.scrolls.push([root, root.scrollLeft, root.scrollTop]);
  window.scrollTo(0, 0);
  const scrollers = [];
  for (const el of elements) {
    if (el === root || el.scrollHeight <= el.clientHeight + 1) continue;
    const s = getComputedStyle(el);
    if (!/(auto|scroll)/.test(s.overflowY)) continue;
    // Small widgets (dropdowns, code boxes) keep their own scrolling.
    if (el.clientHeight < vh * 0.4) continue;
    scrollers.push(el);
    state.scrolls.push([el, el.scrollLeft, el.scrollTop]);
    el.scrollTop = 0;
  }
  await frame();

  // 2. Record fixed elements (outermost only) while the page is at the top.
  const fixed = [];
  const sticky = [];
  for (const el of elements) {
    const s = getComputedStyle(el);
    if (s.position !== 'fixed' && s.position !== 'sticky') continue;
    if (s.display === 'none') continue;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    if (s.position === 'sticky') {
      sticky.push(el);
      continue;
    }
    if (fixed.some((f) => f.el.contains(el))) continue;
    fixed.push({ el, r });
  }

  // A fixed layer over most of the window that holds a scroll container (a
  // full-screen task or document view opened over a list) is the page to
  // capture: its content counts, it grows with it, and the scroll containers
  // hidden behind it stay as they are.
  const vw = window.innerWidth;
  let layer = null;
  for (const f of fixed) {
    const w = Math.min(f.r.right, vw) - Math.max(f.r.left, 0);
    const h = Math.min(f.r.bottom, vh) - Math.max(f.r.top, 0);
    if (w * h < vw * vh * 0.5 || !scrollers.some((s) => f.el.contains(s))) continue;
    if (!layer || w * h > layer.area) layer = { ...f, area: w * h };
  }
  // Hidden behind the layer: at least nine tenths of the box under it.
  const covered = (r) => {
    if (!layer || r.width === 0 || r.height === 0) return false;
    const w = Math.min(r.right, layer.r.right) - Math.max(r.left, layer.r.left);
    const h = Math.min(r.bottom, layer.r.bottom) - Math.max(r.top, layer.r.top);
    return w > 0 && h > 0 && w * h >= r.width * r.height * 0.9;
  };
  if (layer) {
    fixed.splice(fixed.indexOf(fixed.find((f) => f.el === layer.el)), 1);
    for (let i = scrollers.length - 1; i >= 0; i--) {
      const s = scrollers[i];
      if (!layer.el.contains(s) && covered(s.getBoundingClientRect())) scrollers.splice(i, 1);
    }
  }
  // Bottom edge of the frame the side columns run along: the window, or the
  // layer when it stops short of it.
  const frameBottom = layer ? layer.r.bottom : vh;

  // Side columns sized to the viewport (menus in flex/grid shells): they end
  // at the bottom of the screen and later stretch to the end of the page.
  // Nested boxes that span the same height stretch too: a column whose inner
  // container has its own height would otherwise stay as tall as the window.
  const columns = [];
  for (const el of elements) {
    if (el === document.documentElement || el === document.body) continue;
    const r = el.getBoundingClientRect();
    if (Math.abs(r.bottom - vh) > 2 && Math.abs(r.bottom - frameBottom) > 2) continue;
    if (r.top > vh * 0.3 || r.height < vh * 0.6) continue;
    if (r.width > vw * 0.5 || r.width === 0) continue;
    if (scrollers.some((s) => s.contains(el) || el.contains(s))) continue;
    if (fixed.some((f) => f.el.contains(el))) continue;
    if (layer && (layer.el.contains(el) || covered(r))) continue;
    columns.push({ el, r });
  }

  // Focused controls often show a tooltip (e.g. a menu dock button).
  if (document.activeElement && document.activeElement !== body) document.activeElement.blur();

  // 3. Let scroll containers and their ancestors grow to their full content.
  const unlock = (el) => {
    set(el, 'overflow', 'visible');
    set(el, 'height', 'auto');
    set(el, 'max-height', 'none');
  };
  unlock(document.documentElement);
  if (document.body) unlock(document.body);
  for (const el of scrollers) {
    unlock(el);
    // Inside the layer the unlocking stops at the layer: the shell around it
    // keeps its size.
    const stop = layer && layer.el.contains(el) ? layer.el.parentElement : document.body;
    for (let p = el.parentElement; p && p !== stop; p = p.parentElement) unlock(p);
  }
  if (layer) {
    // Out of the fixed position, at the same place, as tall as its content.
    set(layer.el, 'position', 'absolute');
    set(layer.el, 'top', `${layer.r.top}px`);
    set(layer.el, 'left', `${layer.r.left}px`);
    set(layer.el, 'right', 'auto');
    set(layer.el, 'bottom', 'auto');
    set(layer.el, 'box-sizing', 'border-box');
    set(layer.el, 'width', `${layer.r.width}px`);
    set(layer.el, 'min-height', `${layer.r.height}px`);
    await frame();
    const now = layer.el.getBoundingClientRect();
    set(layer.el, 'top', `${2 * layer.r.top - now.top}px`);
    set(layer.el, 'left', `${2 * layer.r.left - now.left}px`);
  }

  // 4. Sticky elements sit at their natural place when the page is at the top.
  for (const el of sticky) set(el, 'position', 'static');
  // Hover tooltips left over from the mouse position.
  for (const el of document.querySelectorAll('[role="tooltip"]')) set(el, 'display', 'none');

  // 5. Scroll through the page so lazy content (IntersectionObserver,
  //    loading="lazy") is requested, then wait for the network to go quiet.
  await frame();
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  let requests = 0;
  const observer = new PerformanceObserver((list) => (requests += list.getEntries().length));
  try {
    observer.observe({ type: 'resource', buffered: false });
  } catch {}
  const pageBottom = () => Math.max(root.scrollHeight, body.scrollHeight);
  if (pageBottom() > vh * 1.2) {
    const step = Math.max(200, Math.floor(vh * 0.8));
    // IntersectionObserver runs in the rendering steps: wait for a full frame
    // at every position (a browser that renders slowly needs more than 120 ms).
    const rendered = () =>
      new Promise((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(resolve));
        setTimeout(resolve, 1000);
      });
    for (let y = step, i = 0; y < pageBottom() && i < 60; y += step, i++) {
      window.scrollTo(0, y);
      await Promise.all([sleep(120), rendered()]);
    }
    window.scrollTo(0, 0);
  }
  const t0 = performance.now();
  let seen = requests;
  let quietSince = t0;
  await sleep(600);
  while (performance.now() - t0 < 6000) {
    if (requests !== seen) {
      seen = requests;
      quietSince = performance.now();
    } else if (performance.now() - quietSince >= 700) break;
    await sleep(100);
  }
  observer.disconnect();
  await frame();

  // 6. Height of the real content: the lowest thing that paints (text,
  //    media, controls, boxes with background or border). Empty boxes and
  //    wrappers as tall as the page make the blank space at the end.
  const docHeight = pageBottom();
  const media = /^(img|svg|canvas|video|iframe|input|textarea|select|button|object|embed|hr)$/;
  const transparent = /^(transparent|rgba\(0, 0, 0, 0\))$/;
  const inFixed = (node) => fixed.some((f) => f.el.contains(node));
  let contentBottom = 0;
  for (const el of body.querySelectorAll('*')) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0 || r.height >= docHeight * 0.9) continue;
    const s = getComputedStyle(el);
    if (s.visibility === 'hidden' || s.opacity === '0') continue;
    const paints =
      media.test(el.localName) ||
      s.backgroundImage !== 'none' ||
      !transparent.test(s.backgroundColor) ||
      (parseFloat(s.borderBottomWidth) > 0 && s.borderBottomStyle !== 'none');
    if (paints && r.bottom > contentBottom && !inFixed(el)) contentBottom = r.bottom;
  }
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (!n.textContent.trim()) continue;
    range.selectNodeContents(n);
    const r = range.getBoundingClientRect();
    if (r.height === 0 || r.bottom <= contentBottom || inFixed(n)) continue;
    const s = getComputedStyle(n.parentElement);
    if (s.visibility !== 'hidden' && s.opacity !== '0') contentBottom = r.bottom;
  }
  contentBottom += window.scrollY;
  let contentHeight = contentBottom > 0
    ? Math.min(docHeight, Math.ceil(contentBottom) + 24)
    : docHeight;
  if (layer) {
    // The layer ends the page, with the margin it had below it in the window.
    const layerBottom = layer.el.getBoundingClientRect().bottom + window.scrollY + (vh - layer.r.bottom);
    contentHeight = Math.max(contentHeight, Math.ceil(layerBottom));
  }

  // 7. Fixed elements: hide them, or pin them as absolute boxes on the page.
  let pageHeight = contentHeight;
  if (mode === 'hide') {
    for (const { el } of fixed) set(el, 'display', 'none');
  } else {
    let bottomRoom = 0;
    for (const f of fixed) {
      // Tall boxes anchored at the top (sidebars) stretch to the end of the page.
      f.fullHeight = f.r.top <= 1 && f.r.height >= vh * 0.6;
      f.bottom = !f.fullHeight && f.r.bottom >= vh - 2 && f.r.top > vh * 0.5;
      if (f.bottom) bottomRoom = Math.max(bottomRoom, vh - f.r.top);
      set(f.el, 'position', 'absolute');
      set(f.el, 'top', '0px');
      set(f.el, 'left', '0px');
      set(f.el, 'right', 'auto');
      set(f.el, 'bottom', 'auto');
      set(f.el, 'box-sizing', 'border-box');
      set(f.el, 'width', `${f.r.width}px`);
      set(f.el, 'height', `${f.r.height}px`);
    }
    pageHeight = contentHeight + Math.ceil(bottomRoom);
    if (pageHeight > docHeight) {
      // Room at the end of the page for bars anchored to the bottom.
      state.spacer = document.createElement('div');
      state.spacer.style.cssText = `display:block!important;height:${pageHeight - docHeight}px!important`;
      body.appendChild(state.spacer);
    }
    await frame();
    for (const f of fixed) {
      const now = f.el.getBoundingClientRect();
      const targetTop = f.bottom ? pageHeight - (vh - f.r.top) : f.r.top;
      set(f.el, 'top', `${targetTop - now.top}px`);
      set(f.el, 'left', `${f.r.left - now.left}px`);
      if (f.fullHeight) set(f.el, 'height', `${pageHeight - f.r.top - (vh - f.r.bottom)}px`);
    }
  }

  for (const c of columns) {
    // Columns along the layer keep the margin below them.
    const h = `${pageHeight - c.r.top - (vh - c.r.bottom)}px`;
    set(c.el, 'height', h);
    set(c.el, 'min-height', h);
    set(c.el, 'max-height', 'none');
  }

  window.scrollTo(0, 0);
  await frame();
  return {
    width: root.clientWidth,
    height: pageHeight,
    dpr: window.devicePixelRatio || 1,
    viewportWidth: window.innerWidth,
    // Visible content area, without scrollbars.
    clientHeight: root.clientHeight,
    title: document.title,
    url: location.href,
  };
}

function affrescoRestore() {
  const state = window.__affresco;
  if (!state) return;
  for (const [el, style] of state.styles) {
    if (style === null) el.removeAttribute('style');
    else el.setAttribute('style', style);
  }
  if (state.spacer) state.spacer.remove();
  for (const [el, left, top] of state.scrolls) {
    if (el === (document.scrollingElement || document.documentElement)) window.scrollTo(left, top);
    else {
      el.scrollLeft = left;
      el.scrollTop = top;
    }
  }
  delete window.__affresco;
}

// Scrolling fallback step: scrolls to `to` and hides fixed/sticky elements
// that pages show only after scrolling (compact headers, back-to-top buttons),
// so they do not repeat in every stitched piece. Returns the real scroll top.
async function affrescoScrollTo(to) {
  window.scrollTo(0, to);
  await new Promise((resolve) => setTimeout(resolve, 150));
  const state = window.__affresco;
  if (state && to > 0) {
    for (const el of document.body.querySelectorAll('*')) {
      const p = getComputedStyle(el).position;
      if (p !== 'fixed' && p !== 'sticky') continue;
      if (!state.styles.has(el)) state.styles.set(el, el.getAttribute('style'));
      el.style.setProperty('visibility', 'hidden', 'important');
    }
    await new Promise((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(resolve));
      setTimeout(resolve, 100);
    });
  }
  return window.scrollY;
}

// Application pages that are a frame around one iframe (online office
// editors: Word and Excel on SharePoint and OneDrive): the page does not
// scroll and an iframe covers most of the window. Returns the iframe content
// box, or null when the regular capture applies.
function affrescoShell() {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const root = document.scrollingElement || document.documentElement;
  if (root.scrollHeight > vh + 2) return null;
  for (const el of document.querySelectorAll('*')) {
    if (el.clientHeight < vh * 0.4 || el.scrollHeight <= el.clientHeight + 1) continue;
    if (/(auto|scroll)/.test(getComputedStyle(el).overflowY)) return null;
  }
  let best = null;
  for (const f of document.querySelectorAll('iframe, frame')) {
    const r = f.getBoundingClientRect();
    const w = Math.min(r.right, vw) - Math.max(r.left, 0);
    const h = Math.min(r.bottom, vh) - Math.max(r.top, 0);
    if (w <= 0 || h <= 0 || w * h < vw * vh * 0.5) continue;
    if (best && w * h <= best.area) continue;
    best = {
      area: w * h,
      x: r.left + f.clientLeft,
      y: r.top + f.clientTop,
      width: f.clientWidth,
      height: f.clientHeight,
    };
  }
  if (!best) return null;
  return {
    frame: { x: best.x, y: best.y, width: best.width, height: best.height },
    viewportWidth: vw,
    viewportHeight: vh,
    dpr: window.devicePixelRatio || 1,
    title: document.title,
    url: location.href,
  };
}

// Size of the frame it runs in: identifies the iframe found by affrescoShell.
function affrescoFrameSize() {
  return { width: window.innerWidth, height: window.innerHeight, top: window === window.top };
}

// Inside the iframe: finds the largest scroll container and the parts that
// stay put while it scrolls. Editors that draw only the content near the
// window (pages, canvas tiles) cannot be expanded: the capture scrolls this
// container and stitches the shots. Frozen bands at its top (column headers,
// frozen rows) appear once; other boxes that do not scroll with the content
// (floating buttons) are hidden after the first shot.
async function affrescoInnerPrepare() {
  if (window.__affrescoInner) return { error: 'a capture is already in progress on this page' };
  const vh = window.innerHeight;
  let el = null;
  for (const e of document.querySelectorAll('*')) {
    if (e.clientHeight < vh * 0.4 || e.scrollHeight <= e.clientHeight + 1) continue;
    if (!/(auto|scroll)/.test(getComputedStyle(e).overflowY)) continue;
    if (!el || e.clientWidth * e.clientHeight > el.clientWidth * el.clientHeight) el = e;
  }
  if (!el) return null;
  const state = { el, top: el.scrollTop, left: el.scrollLeft, styles: new Map(), overlays: [] };
  window.__affrescoInner = state;

  // Waits until the content stops changing after a scroll (min 400 ms, max 3 s).
  const settle = async () => {
    const t0 = performance.now();
    let last = t0;
    const observer = new MutationObserver(() => (last = performance.now()));
    observer.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
    await new Promise((resolve) => setTimeout(resolve, 400));
    while (performance.now() - last < 300 && performance.now() - t0 < 3000) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    observer.disconnect();
    await new Promise((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(resolve));
      setTimeout(resolve, 100);
    });
  };

  // No caret or focus ring in the capture.
  if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
  el.scrollLeft = 0;
  el.scrollTop = 0;
  await settle();

  const r = el.getBoundingClientRect();
  const box = {
    x: r.left + el.clientLeft,
    y: r.top + el.clientTop,
    width: el.clientWidth,
    height: el.clientHeight,
  };
  const overlaps = (q) =>
    q.width > 0 && q.height > 0 &&
    q.bottom > box.y && q.top < box.y + box.height &&
    q.right > box.x && q.left < box.x + box.width;
  const candidates = [];
  for (const e of document.body.querySelectorAll('*')) {
    if (e.contains(el)) continue;
    const q = e.getBoundingClientRect();
    if (overlaps(q)) candidates.push([e, q.top]);
  }
  // Scroll a little and see what moved.
  el.scrollTop = Math.min(200, el.scrollHeight - el.clientHeight);
  await settle();
  const moved = new Set();
  const still = [];
  for (const [e, top] of candidates) {
    if (!e.isConnected) continue;
    const q = e.getBoundingClientRect();
    if (Math.abs(q.top - top) > 0.5) moved.add(e);
    else still.push([e, q]);
  }
  // Boxes holding moving content are wrappers, not frozen parts.
  const holders = new Set();
  for (const e of moved) {
    for (let p = e.parentElement; p && p !== el && !holders.has(p); p = p.parentElement) holders.add(p);
  }
  const frozen = still.filter(([e, q]) => !holders.has(e) && q.width * q.height < box.width * box.height * 0.5);
  // Wide frozen boxes from the top edge down make the band.
  let band = 0;
  for (const [, q] of [...frozen].sort((a, b) => a[1].top - b[1].top)) {
    if (q.width < box.width * 0.5 || q.top > box.y + band + 2) continue;
    band = Math.max(band, q.bottom - box.y);
  }
  band = Math.min(Math.ceil(band), Math.floor(box.height / 2));
  state.overlays = frozen.filter(([, q]) => q.bottom > box.y + band + 1).map(([e]) => e);

  el.scrollTop = 0;
  await settle();
  return { ...box, scrollHeight: el.scrollHeight, band };
}

// Scrolls the container of affrescoInnerPrepare to `to` and returns the real
// scroll top once the content is drawn.
async function affrescoInnerScrollTo(to) {
  const state = window.__affrescoInner;
  if (!state) return null;
  if (to > 0) {
    for (const e of state.overlays) {
      if (!state.styles.has(e)) state.styles.set(e, e.getAttribute('style'));
      e.style.setProperty('visibility', 'hidden', 'important');
    }
  }
  state.el.scrollTop = to;
  const t0 = performance.now();
  let last = t0;
  const observer = new MutationObserver(() => (last = performance.now()));
  observer.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
  await new Promise((resolve) => setTimeout(resolve, 400));
  while (performance.now() - last < 300 && performance.now() - t0 < 3000) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  observer.disconnect();
  await new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(resolve));
    setTimeout(resolve, 100);
  });
  return state.el.scrollTop;
}

function affrescoInnerRestore() {
  const state = window.__affrescoInner;
  if (!state) return;
  for (const [e, style] of state.styles) {
    if (style === null) e.removeAttribute('style');
    else e.setAttribute('style', style);
  }
  state.el.scrollTop = state.top;
  state.el.scrollLeft = state.left;
  delete window.__affrescoInner;
}
