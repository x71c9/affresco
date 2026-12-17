<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)"
      srcset="https://raw.githubusercontent.com/x71c9/affresco/HEAD/.github/logo-dark.svg">
    <source media="(prefers-color-scheme: light)"
      srcset="https://raw.githubusercontent.com/x71c9/affresco/HEAD/.github/logo-light.svg">
    <img alt="Affresco logo" width="160"
      src="https://raw.githubusercontent.com/x71c9/affresco/HEAD/.github/logo-light.svg">
  </picture>
</div>

# affresco

Browser extension that captures a full page screenshot, shows it in a preview
tab and copies it to the clipboard or saves it as PNG.

Built for application layouts, where the page does not scroll as a document:
the content lives in an inner scroll container, surrounded by fixed sidebars,
headers and bottom bars (dashboards, admin panels, settings pages). On these
pages, scroll-and-stitch tools repeat the fixed elements over the content or
capture only the visible part. Affresco lays the page out at its full height
first, then captures it in one pass.

Built for Firefox and Chromium-based browsers (Chromium, Chrome, Brave) from a
single code base, with no dependencies at runtime.

https://github.com/user-attachments/assets/a6bb66c9-60e3-44d6-a4eb-1691b3cc5e20

## Install

| Browser | Store |
| ------- | ----- |
| Firefox | [addons.mozilla.org](https://addons.mozilla.org/firefox/addon/affresco-full-page-screenshot/) |
| Chromium, Chrome, Brave | [Chrome Web Store](https://chromewebstore.google.com/detail/lbapjkljcpmfhcabmbcleenihgbpjnni) |

Packages of every version are also attached to the
[GitHub releases](https://github.com/x71c9/affresco/releases).

## Usage

The toolbar button opens a popup with the area to capture, the fixed elements
mode and three actions:

- **Preview**: captures the page and opens a preview tab next to it. The
  preview fits the whole capture in the window or shows it at actual size
  (button or click on the image), and offers Copy (`Ctrl+C`) and Save PNG
  (`Ctrl+S`).
- **Copy** and **Save PNG**: capture and copy or save directly, without
  preview.

| Area | Capture |
| ---- | ------- |
| Full page | The whole page |
| Visible window, no scrolling | The window as it is on screen, at its scroll position: the page is neither scrolled nor changed, and the fixed elements mode does not apply |
| Part of the page | From a start to an end set with the two handles of a slider, shown when the option is selected. The page scrolls along with them: the top of the window is where the capture starts, the bottom is where it ends. Fixed and sticky elements stay around the part as they are in the window; what is outside is not loaded |

| Mode | Fixed sidebars, headers and bars |
| ---- | -------------------------------- |
| Keep | Kept once, in place: headers at the top, sidebars stretched to the end of the page, bottom bars at the end |
| Hide | Left out of the capture |

| Shortcut | Action |
| -------- | ------ |
| `Alt+Shift+S` | Opens the popup |
| `Alt+Shift+F` | Captures with the last used area and mode and opens the preview |

Shortcuts can be changed in `chrome://extensions/shortcuts` (Chromium) and in
`about:addons` > gear menu > Manage Extension Shortcuts (Firefox).

The preview keeps the last 5 captures in the extension storage, so a preview
tab survives a reload. Captures never leave the browser unless copied or saved.

## How it works

Before the capture, a script injected into the current tab:

1. scrolls the window and every large scroll container to the top;
2. records the position of every `position: fixed` element;
3. expands scroll containers and their ancestors (`overflow: visible`,
   `height: auto`), so the document takes the full content height; a
   full-screen layer (see below) becomes the page instead;
4. turns `position: sticky` elements into static ones, hides tooltips and
   removes the focus from the active element;
5. scrolls through the page so lazy content (IntersectionObserver,
   `loading="lazy"`) is requested, then waits until no network request
   completes for 700 ms (at most 6 s); a partial capture scrolls only its part;
6. computes the content height from the lowest element that paints (text,
   media, controls, boxes with background or border), ignoring wrappers as tall
   as the page, and trims the blank area below it; a partial capture ends
   where the slider was set;
7. keeps fixed elements as absolutely positioned boxes (keep mode) or hides
   them (hide mode);
8. stretches narrow side columns sized to the viewport to the end of the page,
   together with the nested boxes that span the same height; a box that would
   push the rest of the page down is not a side column and keeps its size.

The page is then captured and every change is reverted, scroll positions
included.

The visible window skips all of this: it is a single `tabs.captureVisibleTab`
shot, without the `debugger` API.

### Full-screen layers

Some applications open a view over the current page as a fixed layer: a task
in a task tracker opened over its list, for example. A `position: fixed`
element that covers at least half of the window and holds a scroll container
is captured as the page: it becomes an absolutely positioned box at the same
place that grows with its content, its scroll containers expand up to it, and
the page ends with it. Scroll containers hidden behind it (at least nine tenths
covered) and the shell around it keep their size; side columns that end at
its bottom edge stretch with it.

| Browser | Capture method |
| ------- | -------------- |
| Chromium | `Page.captureScreenshot` with `captureBeyondViewport`, through the `debugger` API |
| Firefox | `tabs.captureTab` with a page rectangle, in 4000 px pieces stitched on a canvas |
| Fallback | scrolls the prepared page one viewport at a time and stitches `tabs.captureVisibleTab` shots |

### Application frames

Some pages are a frame around one iframe that holds the whole application:
Word and Excel on SharePoint and OneDrive, where the document comes from
`*.officeapps.live.com`. The page does not scroll, the content scrolls in a
container inside the iframe and is drawn only near the window (Word pages,
Excel cell tiles on canvas), so expanding the container would leave it blank.
When the page does not scroll and an iframe covers at least half of the window,
affresco:

1. runs its script in the iframe: through the scripting API when the frame
   has the origin of the page, through a debugger child session
   (`Target.setAutoAttach`) when it comes from another site, which needs no
   host permission (Chromium only);
2. picks the largest scroll container in the iframe, scrolls it a little and
   records what does not move: a band at its top (column headers, frozen rows)
   and floating boxes over it (buttons);
3. scrolls the container one height at a time, waits until the content stops
   changing (at least 400 ms, at most 3 s) and captures its rectangle; the band
   and the floating boxes appear only in the first shot, 8 px along the edges
   of each later shot are left out so that shadows drawn there do not repeat;
4. stitches the shots: in keep mode with the page around the container
   (toolbars above, status bar below) once, in hide mode the content of the
   container only.

The scroll position of the container is restored after the capture.

### Permissions

| Permission | Use |
| ---------- | --- |
| `activeTab`, `scripting` | Prepare and capture the current tab, only after a click on the toolbar button or a shortcut |
| `debugger` (Chromium only) | Call the browser screenshot function on the current tab; attached for one capture and detached right after. Chromium shows the "started debugging this browser" bar meanwhile |
| `clipboardWrite` | Copy the capture to the clipboard |
| `downloads` | Save the capture as PNG |
| `storage` | Remember the area and the fixed elements mode |

See [PRIVACY.md](PRIVACY.md): no data is collected.

## Limits

- Captures are downscaled to stay below 16384 px (Chromium) or 32000 px
  (Firefox) on the longest side.
- Without moving the slider first (keyboard shortcut), the percentages of a
  partial capture refer to the page height before the capture.
- A partial capture expands only what the slider scrolls: other scroll
  containers stay as they are in the window.
- Application frames from another site do not follow the slider: they scroll
  only during the capture.
- Content still loading after the 6 s wait is captured in its loading state.
- Virtualized lists (rows rendered only while visible) show only the rendered
  rows, except in application frames.
- Application frames are captured to the full height of their scroll
  container, not its width: columns outside the window are left out. In keep
  mode the areas beside the container (scrollbar, side panels) appear only in
  the first shot and are filled with their most frequent colour below it.
- On Firefox, application frames from another site are captured as the
  visible window only, unless the extension has access to that site.
- On Chromium the viewport grows to the page size during the capture: elements
  sized in `vh` units may come out taller.
- Pages where browsers block extensions (`chrome://`, `about:`, the extension
  stores) cannot be captured.

## Development

```bash
npm ci
npm run build            # dist/chromium, dist/firefox
npm test                 # build, page script test, end-to-end preview test
npm run lint             # web-ext lint of the Firefox build
npm run start:firefox    # or start:chromium
```

The tests run headless Chromium over the DevTools protocol; `CHROMIUM` selects
the binary (default `chromium`). Branded Google Chrome ignores
`--load-extension`, so the end-to-end test needs Chromium or Chrome for
Testing.

| Command | Output |
| ------- | ------ |
| `npm run icons` | Logo (`.github/logo-*.svg`) and icons (`icons/`), from `scripts/geometry.mjs`; the 16 px icon is drawn on the pixel grid |
| `scripts/store-images` | Store screenshots and promo tile (`store/screenshots/`) |
| `scripts/package` | Release packages (`artifacts/`) |

See [CONTRIBUTING.md](CONTRIBUTING.md) for pull requests and releases.

## License

[MIT](LICENSE)
