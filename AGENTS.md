# Project agent memory

Rules almost every agent session here needs, each with a pointer to the file that owns it.
`docs/ENGINEERING-NOTES.md` holds the measurements, run ids and incidents behind them; read its matching entry before changing anything a rule names.

## Working here

- `npm run check` is the whole gate (`docs/how-to/develop.md`); run it from an ordinary shell, because the browser suite binds a unix socket and `fs.watch` fails with `EMFILE` under a sandbox that denies `AF_UNIX` bind.
- A new `src/` module joins a layer in `scripts/check-deps.js`.
- The product name comes from `package.json` through `src/identity.js`; never write it as a literal under `src/`.
- `skills/pointback/SKILL.md` is the agent-facing CLI contract and ships outside the npm package; change it with any command, flag or field it names.
- Delivery is at-least-once, by an `ack` cursor and a session `epoch` (`#answer` in `src/session-store.js`, a `poll-cursor-*.json` for each file).
  A tab learns of sent notes only from the event stream, so Send and End never refetch the session (`changeDrafts` and `sending` in `src/browser/chrome.js`).
- A file is watched only while a stream follows its review; a save made with none open, or with no daemon running, is numbered when the next opens, against the signature the session stores as `numbered` (`catchUp` in `src/session-store.js`, `docs/ENGINEERING-NOTES.md`).
- One daemon per state directory: a start claims `daemon.<n>.lock` before it loads a session or binds (`claimDaemon` in `src/daemon-lock.js`), and `#persist` refuses a write only when the session file holds a readable session written more times than this process's copy.
  A running daemon closes within `LOCK_CHECK_MS` of its lock going, as with its state directory removed (`src/server.js`).
  A stopped daemon stamps `stoppedAt` in its lock and a start whose process began before that stamp steps aside, and an open waits for a start in progress with `START_WALL_MS` as its only clock (`ensureServer` in `src/client.js`).
- The daemon never closes an idle keep-alive connection on Node's timer (`keepAliveTimeout = 0` in `src/server.js`), so the browser always closes first; only the 30 min idle-out closes one (`docs/ENGINEERING-NOTES.md`, `test/server.test.js`).
- A frame's load is judged through the judging window's own `postMessage`, behind the frame's announcement already queued, never at the load event, which WebKit and Firefox fire first (`loaded` in `src/browser/wrapper.js`, `wrapper-loaded` in `src/browser/chrome.js`, `docs/ENGINEERING-NOTES.md`); a page loads once per open and once after each note, and its wrapper once per open, in every engine (`coreAct` in `test/engine-smoke.js`).
- A review's page is rendered and parsed once per content of its file (`page` in `src/session-store.js`); serve it and scan what it loads from there, never from the file again.
- A review shows HTML or Markdown only (`artifactKind` in `src/markdown.js`); the daemon idles out and evicts at `limits.sessions`, never a review with a tab open (`touch` in `src/server.js`, `#evict` in `src/session-store.js`).
- `src/browser/` is static, excluded from coverage, and tested only by `test/browser.test.js` over the CDP harness in `test/helpers/cdp.js`.
  Never import Playwright into `test/*.test.js`; WebKit and Firefox are `npm run smoke` only.
  The smoke gates the release pull request, so it opens a review with `open` (the chrome's `ready`), never `page.goto` (`docs/ENGINEERING-NOTES.md`).
  Drive Annotate with the CDP harness, never chrome-devtools-axi, which never moves focus into the out-of-process frame.
  The harness's launch keeps the browser out of the system keychain (`--use-mock-keychain`, `--password-store=basic` in `launchBrowser`); without them macOS asks the developer for their login password mid-suite.
- Tests touching the daemon take a private state directory and an ephemeral port from `test/helpers/env.js`, never `~/.pointback`.
  The browser suite shares one daemon, which never evicts a review holding notes and refuses an open past `limits.sessions`; its `afterEach` releases what each test leaves, its tabs, interception and listeners first (`release` in `test/helpers/cdp.js`).
  A test spawns a CLI through `cli` and a browser through `launchBrowser`, which `test/helpers/interrupt.js` ends, with each `isolatedEnv` daemon, when its file is interrupted (`test/interrupt.test.js`).
- A record or lock standing for a daemon that exited names `DEAD_PID` (`test/helpers/stall.js`), never the pid of a process the test watched exit, which Windows can hand to the next process it starts (`docs/ENGINEERING-NOTES.md`).
- A test that mocks `setTimeout` makes its HTTP requests with `node:http`, never `fetch`, which stalls on a reused connection under the mock on Node 24.20.0 (`docs/ENGINEERING-NOTES.md`).
- `clickIn` measures its point after the pointer wait and fails unless the press landed inside its element, with what it hit and every scroll the page made meanwhile (`RECORD_PRESS` in `test/browser.test.js`, `docs/ENGINEERING-NOTES.md`); never retry a click or loosen a geometry check around it.
- Every wait goes through `until` in `test/helpers/wait.js` and carries its own deadline; a failed wait on a tab or the page in it reports what the chrome showed, failed loads included (`describe` in `test/helpers/cdp.js`).
  A DevTools command left unanswered says whether the page stalled or the whole browser stopped, one answered while that is checked is returned as slow, and a stopped browser fails every later command at once (`connect` in `test/helpers/cdp.js`, `docs/ENGINEERING-NOTES.md`).
  A wait on a value the chrome publishes (`dataset.scroll`, `revision`) waits for the value this step set, never a predicate an earlier report already meets.
  A positive expectation waits for its condition; a negative one waits on the barrier proving the thing it rules out was handled (`handled` and `TRACK_API_ANSWERS` in `test/browser.test.js`), sleeping only where nothing would have fired and saying in a comment what the duration bounds; a latency is printed, never asserted.
  An order a test forces between the chrome and the page holds one side until the other is seen, never a fixed delay (`holdFace` in `test/browser.test.js`).
- Never assert on the next line of an event stream: a failed watch arrives as `reload-off` on the same stream (`src/events.js`).
- A test needing a review in a known state takes its own (`copyOfFixture`); a browser test's agent poll runs after the notes are sent, with `--timeout-ms 0`.
- A test adds or sends on a tab it opened only once the chrome publishes its event stream open (`FOLLOWING` in `test/browser.test.js`), which it does once the stream's `hello` has rebuilt the margin: Windows refuses a few of Chrome's new loopback connects, at the rate `docs/ENGINEERING-NOTES.md` measures, and a refused stream is retried after a pause.
- A test looks for the page under review alongside a wait on its tab through `frameWhile` (`test/browser.test.js`), never a bare `page.frame()` begun first, and adds a listener for one tab through `page.listen`, which `close` removes (`test/helpers/cdp.js`).
- A test holding a load of the chrome's holds the one the ready load on screen asked for and counts the reloads the chrome asks from then, never its navigation type: a chrome file the network refused on the first load reloads it first (`holdFace` in `test/browser.test.js`, `docs/ENGINEERING-NOTES.md`).
- A note leaves nothing focused in the page loaded once its card closes (a keyboard-made one gives its element the focus inside the reviewer's first key there; `init` in `src/browser/sdk.js`), so a test that points with `pointAt` and then drives the page by key moves the focus with Tab or H first.
- A test driving a tab it sent to the background calls `page.front()` first, and an animation assertion emulates `prefers-reduced-motion: no-preference` first.
  Reduced motion still eases colour over the house's 100 ms, so a test reading a control's colour after a change waits for `SETTLED` first (`test/browser.test.js`).
  After a tab was in the background it waits only on the eases of what it reads (`SWITCH_EASED`): one started there can stay pending with no start time in Chromium, and `SETTLED` then never resolves.
  Headless Chromium keeps every window focused, so a window-away test leaves the window for another tab, which hides the page.
- A key the chrome acts on is `preventDefault`ed, or headless Chromium on macOS freezes; it also sends a key the page leaves unhandled back to the page, so a test types into the page only once the element meant to take the keys holds the focus (`docs/ENGINEERING-NOTES.md`).
- A key pressed in the page that opens a note holds its keyUp until the card has the focus (`enterNote` in `test/browser.test.js`): Chromium never acknowledges a keyUp sent into the frame its keyDown removed (`docs/ENGINEERING-NOTES.md`).
- The browser suite prints `browser suite: running against <path>` or `browser suite: SKIPPED`; a skip needs an explicit `<PREFIX>BROWSER=none`.
- `npm test` runs `test/browser.test.js` as two halves in two processes, the second through `test/browser-2.test.js`; tests that depend on each other stay on one side of `SECOND_HALF`, and the file run on its own runs whole.
- Each half of the browser suite launches Chrome once, before it opens its shared review, against one `LAUNCH_MS` deadline that its `before` hook outlasts (`LAUNCH_BOUND_MS` in `test/helpers/cdp.js`); a slow first launch on `windows-2025` or `ubuntu-24.04` is a cold disk, read first and never a reason for a second attempt or a bound of its own (`docs/ENGINEERING-NOTES.md`).
- `README.md` is a browser-suite fixture: its Install paragraph opens with `` `parse5` ``.
- The chrome's own styles are `src/browser/house/`: ramps, roles, scales, components and the three faces. Measure a ramp step's contrast floor (`roles.css` lists them) before changing it.
  The chrome uses `--hw-*` roles and rem sizes only (`src/browser/chrome.css`).
  The chrome, the rendered Markdown and the pins follow `prefers-color-scheme`; the chrome, `wrapper.html` and the Markdown page each declare `color-scheme: light dark`, and the pins' house values per scheme live in `ROLES` in `src/browser/sdk.js` (`docs/ENGINEERING-NOTES.md`).
- Windows: `fileURLToPath`, never `new URL(...).pathname`; `realpathSync.native` wherever a path is watched or keyed; a read of a file another process is writing treats failure as "not yet"; in a test, no `shasum`, and spawning `npm` needs `shell: true`.

## Security boundaries

- A note is composed in the chrome, never the artifact; the chrome acts on what the frame proposes only under `gesture`, and pins carry no instruction or reply (`src/browser/chrome.js`).
  The page reaches the chrome only through the wrapper frame, served under the other loopback name (`pairedHost` in `src/http-guard.js`), whose own activation is the gesture; outside Chromium a key in the chrome also holds the page off for 5 s (`docs/THREAT-MODEL.md`).
  Read activation in a test through the wrapper's stamp, never a Playwright `evaluate` in a frame, which carries a gesture in Firefox and WebKit.
- Every note, in the card, an answer or a margin edit, takes the page out of the wrapper before it gets the focus, so no page document exists while a note is open (`intoNote` in `src/browser/chrome.js`, owner `docs/THREAT-MODEL.md`); never give a note field the focus another way.
  The page loaded once the note is done is a new document with a target of its own: a test moves its handle onto it with `pageBack` (`test/browser.test.js`, `test/engine-smoke.js`), and counts the page's keys through the console channel of `test/fixtures/focus-calls.html`, never a window flag, since the frame goes with the unload.
- Replies are set as text, never HTML (`replyLine`).
- Only fonts under the root and the house faces get `Access-Control-Allow-Origin` (`FONT_HEADERS` in `src/http-guard.js`); never widen it.
- The token in `server.json` goes only to a server that answered `tokenProof` (`src/http-guard.js`); the chrome's `connection` goes live only on such an answer, and `api` sends the token only while live (`src/browser/chrome.js`; `test/browser.test.js`, "a tab whose health check is answered without proof").
- The state directory is owner-only on both platforms (`src/state-dir.js`); assert it through `test/helpers/private.js`.
- `docs/THREAT-MODEL.md` owns the scope; no email address or personal contact detail belongs anywhere in this repository.

## Delivery

- `docs/GIT-WORKFLOW.md` is the whole of it; `scripts/apply-repo-settings.sh OWNER/REPO` alone applies the settings under `.github/rulesets/` and `.github/settings/`.
- The one required check is `checks` in `.github/workflows/ci.yml`; `test/pipeline.test.js` pins the load-bearing lines of the workflows and rulesets.
- Never hand-edit `.gitleaks.toml`, `.githooks/pre-push`, `.githooks/commit-msg`, `.githooks/pre-commit`, or the community files `repo-standard` renders (`CONTRIBUTING.md`, `SECURITY.md`, `SUPPORT.md`, `CODE_OF_CONDUCT.md`, `NOTICE`, `.github/CODEOWNERS`, `.github/ISSUE_TEMPLATE/`, `.github/PULL_REQUEST_TEMPLATE.md`); re-sync or change the standard upstream.
- No stored credential on the release path, never `provenance` in `publishConfig`, and prove a packaging change with `npm pack` (`test/identity.test.js`).

## CI runner platforms

A pull request runs Linux runners only; macOS and Windows run in `.github/workflows/cross-platform.yml`, and no tag or release is created until all three pass in the same run.
Never condition that matrix on whether a push looks like a release, never add `cancel-in-progress` to a release, publish or scheduled workflow, and never quote a glob in a `package.json` script.
A flake is proved absent by a count from `.github/workflows/windows-flake-hunt.yml`, never by a green tick.
