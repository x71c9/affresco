const api = globalThis.browser ?? globalThis.chrome;

const statusEl = document.getElementById('status');
const buttons = [...document.querySelectorAll('button')];
const modes = [...document.querySelectorAll('input[name="mode"]')];
const areas = [...document.querySelectorAll('input[name="area"]')];
const rangeEl = document.getElementById('range');
const fromEl = document.getElementById('from');
const toEl = document.getElementById('to');
const amountEl = document.getElementById('amount');
const fixedEl = document.getElementById('fixed');

function show(text, isError = false) {
  statusEl.textContent = text;
  statusEl.classList.toggle('error', isError);
}

function options() {
  return {
    mode: modes.find((r) => r.checked)?.value ?? 'keep',
    area: areas.find((r) => r.checked)?.value ?? 'full',
    from: fromEl.valueAsNumber,
    to: toEl.valueAsNumber,
  };
}

function refresh() {
  const { area, from, to } = options();
  // The slider shows only with its option.
  rangeEl.hidden = area !== 'part';
  amountEl.textContent = area === 'part' ? `${from}–${to}%` : '';
  rangeEl.style.setProperty('--from', `${from}%`);
  rangeEl.style.setProperty('--to', `${to}%`);
  // Where the handles meet, the one that can still move is on top.
  fromEl.style.zIndex = from > 50 ? 1 : 0;
  // The visible window is captured as it is, fixed elements included.
  fixedEl.disabled = area === 'visible';
}

const activeTab = async () => (await api.tabs.query({ active: true, currentWindow: true }))[0];

// The page follows the slider: the top of the window is where the capture
// starts, the bottom is where it ends. One request at a time, always for the
// latest position.
let scrolling = null;
let wanted = null;
function followSlider(edge) {
  wanted = { options: options(), edge };
  scrolling ??= (async () => {
    try {
      const tab = await activeTab();
      while (wanted !== null) {
        const request = wanted;
        wanted = null;
        const res = await api.runtime.sendMessage({ type: 'scroll', tabId: tab.id, ...request });
        if (!res?.ok) throw new Error(res?.error ?? 'no response from background');
        show(res.scrolled ? '' : 'This page scrolls only during the capture');
      }
    } catch (err) {
      show(String(err?.message ?? err), true);
    } finally {
      scrolling = null;
    }
  })();
}

// The options live in storage.local so the keyboard shortcut uses them too.
// storage is missing when the files changed but the extension was not reloaded.
const storage = api.storage?.local;
if (storage) {
  storage.get(['mode', 'area', 'from', 'to']).then(({ mode, area, from = 0, to = 100 }) => {
    for (const r of [...modes, ...areas]) if (r.value === mode || r.value === area) r.checked = true;
    fromEl.value = from;
    toEl.value = to;
    refresh();
  });
  const store = () => {
    refresh();
    storage.set(options());
  };
  for (const r of [...modes, ...areas]) r.addEventListener('change', store);
  for (const el of [fromEl, toEl]) {
    el.addEventListener('input', () => {
      // The handles do not cross.
      if (el === fromEl) fromEl.value = Math.min(fromEl.valueAsNumber, toEl.valueAsNumber);
      else toEl.value = Math.max(fromEl.valueAsNumber, toEl.valueAsNumber);
      store();
      followSlider(el.id);
    });
  }
} else {
  show('Extension updated on disk: reload it from the extensions page', true);
}

async function run(action) {
  buttons.forEach((b) => (b.disabled = true));
  try {
    await scrolling;
    show('Capturing...');
    const tab = await activeTab();
    if (action === 'preview') {
      const res = await api.runtime.sendMessage({ type: 'preview', tabId: tab.id, options: options() });
      if (!res?.ok) throw new Error(res?.error ?? 'no response from background');
      window.close();
      return;
    }
    const save = action === 'save';
    const res = await api.runtime.sendMessage({ type: 'capture', tabId: tab.id, options: options(), save });
    if (!res?.ok) throw new Error(res?.error ?? 'no response from background');
    const size = `${res.width}x${res.height}`;
    if (res.saved) {
      show(`Saved (${size})`);
      return;
    }
    const blob = await (await fetch(res.dataUrl)).blob();
    if (save) {
      const url = URL.createObjectURL(blob);
      await api.downloads.download({ url, filename: res.filename });
      show(`Saved (${size})`);
    } else {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      show(`Copied to clipboard (${size})`);
    }
  } catch (err) {
    show(String(err?.message ?? err), true);
  } finally {
    buttons.forEach((b) => (b.disabled = false));
  }
}

for (const action of ['preview', 'copy', 'save']) {
  document.getElementById(action).addEventListener('click', () => run(action));
}
