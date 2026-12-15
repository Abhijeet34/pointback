# Develop pointback

Use this guide to build, test and change pointback itself: the gate, the browser suites, the platform matrix and the vendored house design files.

## Before you start

A clone of the repository and Node 24 or newer.
`AGENTS.md` holds this project's own build and test rules, and [`CONTRIBUTING.md`](../../CONTRIBUTING.md) says what a pull request needs.
Run the gate from an ordinary shell: the browser suite binds a unix socket, which a sandbox that denies `AF_UNIX` bind refuses.

## Steps

```sh
npm install
npm run check      # lint, format, types, dependency direction, tests with coverage thresholds
```

Tests use `node:test`; the type check covers `bin`, `src` and `scripts`, and tests are exercised rather than typed.
Coverage thresholds are enforced in `package.json`, not reported and forgotten.
`scripts/check-deps.js` states the dependency direction of `src/` as an ordered list of layers and fails on an upward import or a cycle; `test/deps.test.js` proves it catches both.
`test/browser.test.js` drives the slice in a real headless Chromium-family browser over the DevTools protocol using Node's built-in `WebSocket`, by mouse and by keyboard, at 800x600.
One case runs at 390x844, a phone held upright, where the bar takes two lines: it fails if anything in the chrome scrolls sideways or if Annotate, End review, the note card, the note or Send is off screen or covered where a press would land.
The artifact runs in a sandboxed, opaque-origin iframe, which Chromium puts in a process of its own and leaves out of the page's frame tree, so the test reads its DOM through an auto-attached session and drives it with page-level input.
A dispatched press, path and release does make a real DOM selection: the test asserts that with annotate off, before any passage assertion leans on it.
`npm test` runs it as two halves side by side, each with a browser and a daemon of its own, the second through `test/browser-2.test.js`; `node --test test/browser.test.js` runs the whole file, so `--test-name-pattern` finds any test in it.
It finds Chrome, Chromium or Brave in the usual places, in that order since CI drives Chrome, or takes `POINTBACK_BROWSER=/path/to/binary`; `POINTBACK_BROWSER=none` skips it loudly.
It prints the build the browser reports, which Brave 1.97.56 gives as `Chrome/155.0.8059.40`, so a local transcript says whether it ran what CI runs.

### Other engines

The CLI opens the reviewer's default browser, which is Safari on an unconfigured Mac, so Chromium alone is not the whole audience.
`npm run smoke -- webkit firefox` runs the core act in both engines: open the fixture through the CLI, point at the title, write a note, send it, and poll it back.
It then has a hostile page try to spend the note card's Enter, which exercises the gate those engines rely on (`docs/THREAT-MODEL.md`).
It then has a page call `focus()` every 20 ms, and another call it once, 300 ms after the note opens, each in five fresh reviews, and checks that the page is out with the line saying why once the note has the focus, that a word typed from that moment lands in the note, and that no key event reaches the page (`unloadRound` and `oneShotRound` in `test/engine-smoke.js`).
Last, it writes a note, idles 6.5 s past Node's default keep-alive close, and adds it on a connection the tab opened before the idle (`addAfterAnIdle`).
The `engines` job in `.github/workflows/cross-platform.yml` runs it every Monday and on the release pull request, WebKit on `macos-15` and Firefox on `ubuntu-24.04`, and names the engine and its version in the job summary, failed or passed.
On the release pull request it reaches the required `checks` through `ci.yml`, so a release does not merge until both engines pass; it skips when `release.yml` calls that workflow on a push to `main`, so the tag itself waits on the platform matrix alone.
The DevTools harness above cannot reach either engine: WebKit speaks its own inspector protocol and Firefox removed its CDP support in Firefox 141 in favour of WebDriver BiDi.
Playwright can, through `playwright-core`, one package with no dependencies and no install script; it fetches nothing until `npx playwright-core install webkit firefox` asks it to.
It is a dev dependency used by `test/engine-smoke.js` alone, so the Chromium suite keeps its own harness and the tarball is unchanged.
Playwright's WebKit is the engine Safari is built on rather than Safari itself; driving real Safari takes `safaridriver`, which has no headless mode, and Firefox would then need `geckodriver` beside it.

### Name, mark and house design

The product name lives in `package.json` and is derived everywhere else through `src/identity.js`; `test/identity.test.js` fails if it appears anywhere else under `src/`.
The mark is `src/browser/icon.svg`, the house pin answered: its square corner is the point and the dot at its centre the answer, drawn on a 16px grid so the tab icon stays crisp; it follows the tab strip's light or dark scheme, and the same paths are inlined in `chrome.html` beside the wordmark.
`src/browser/icon-32.png` is the fallback for browsers that take no SVG tab icon, rendered from the SVG with `rsvg-convert -w 32 -h 32 src/browser/icon.svg -o src/browser/icon-32.png`; regenerate it whenever the SVG changes.
The chrome is built from the house design system, [halderworks-design](https://github.com/Abhijeet34/halderworks-design): its buttons, switch, popover, dialog, notes, pins, segmented control and text areas are the house components, and `chrome.css` lays them out with the house roles and scales alone; its only colour literal is `--paper`, which stands in for the page under review until that page paints its own ground.
Every size is rem on the house ramp, so `data-text-size` on `<html>` (13 to 22 px at the root) grows the whole chrome.
The bar's Aa button opens the five steps, S to XL and XXL, in a house popover, and the size reaches a rendered Markdown page, the review's own, while an HTML page keeps the sizes its author set; this browser keeps the choice for the next review, and each step is a share of the browser's own default size, so a reviewer who raised that keeps the raise.
The faces are Archivo for the interface, IBM Plex Mono for file names, and Literata for a rendered Markdown page's prose, served by the daemon from `src/browser/house/fonts/` with their OFL texts, so a review makes no request off loopback.
The pins inside the page under review cannot load the chrome's sheets, so `sdk.js` draws them with the house pin's shape and its roles, light and dark, as literals.
Its brand ramps, `roles.css`, `scales.css`, `components.css`, `radiogroup.js` (the segmented control's arrow keys) and the three faces are vendored byte for byte into `src/browser/house/`, and `src/browser/house/pin.json` records the commit they came from and each file's SHA-256; `.gitattributes` keeps that directory out of line-ending normalisation, because IBM Plex Mono's `OFL.txt` is CRLF upstream.
A copy rather than a package, because the house publishes no package and the chrome makes no request off the daemon; a commit rather than a branch, because a look that changes when someone else merges is not one anybody reviewed.
`test/house.test.js` fails if a vendored file differs from its recorded digest, so a hand edit there is drift: change the house and move the pin with `node scripts/sync-house.js ../halderworks-design`, which refuses a checkout with an uncommitted change to any file it vendors.
The chrome and a rendered Markdown page follow the reviewer's `prefers-color-scheme`, light or dark, from the same roles.
`docs/GIT-WORKFLOW.md` covers how a change reaches `main`, how a release is cut, and what npm does and does not permit when one has to be withdrawn.

## Check it worked

`npm run check` exits 0, and the browser suite prints `browser suite: running against <path>` rather than `browser suite: SKIPPED`.
CI runs the suite on `ubuntu-24.04` every pull request, and on `macos-15` and `windows-2025` weekly, on the release pull request, and on every push to `main`.
All three pass the whole suite, with the browser suite driving real Chrome on each.
A smoke runs the core act in WebKit and Firefox as well, weekly and on the release pull request, which cannot merge until both pass; "Other engines" above says how.
