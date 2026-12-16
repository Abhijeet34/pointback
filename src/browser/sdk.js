// Runs inside the sandboxed artifact: finds the element, passage or cell the reviewer points at and hands the note up.
(() => {
  const SKIP = new Set([
    "HTML",
    "HEAD",
    "BODY",
    "SCRIPT",
    "STYLE",
    "LINK",
    "META",
    "TITLE",
    "NOSCRIPT",
  ]);
  // While Annotate is on a control is noted, never activated; Annotate off hands it back to the page.
  const CONTROL = "a[href], button, input, select, textarea, label, summary, [contenteditable]";
  const MEDIA = /^(IMG|SVG|CANVAS|VIDEO)$/;
  const STRUCTURE =
    "h1, h2, h3, h4, h5, h6, main, nav, aside, header, footer, section, article, form, dialog, table, figure, ul, ol, dl, pre, blockquote, img, svg, video, canvas, details";
  const MAX_FOCUSABLE = 2000;
  // The outline rides inside an agent's context window, so it is bounded in characters, not elements.
  const MAX_OUTLINE_CHARS = 2000;
  // The blocks whose text a round compares, each by the words that are its own and no inner block's, so
  // a changed paragraph inside a list item is marked once and the item's own line is compared too; as
  // many as the review keeps a digest of (`changeBlocks` in src/limits.js). A change to this list raises
  // `BLOCK_RULE` in src/session-store.js.
  const BLOCKS =
    "p, li, h1, h2, h3, h4, h5, h6, pre, blockquote, td, th, dt, dd, figcaption, caption, summary, div, section, article, main, aside, header, footer, nav, figure, address, details, form, fieldset, body";
  const MAX_BLOCKS = 5000;
  // The pairs an ordered comparison may weigh, 2,000 changed blocks against 2,000: 8 MB and some 20 ms.
  const MAX_COMPARED = 4_000_000;
  const QUOTE_CHARS = 32;
  let nonce = "";
  let annotate = false;
  let focusable = [];
  let open = null;

  // The house roles the highlight and the pins paint with, light and then dark, as literals: this frame
  // cannot load the chrome's sheets. The reviewer's preference reaches it through the color-scheme the
  // chrome and the wrapper declare. `--halo` rings every pin in the scheme's darkest role (--hw-ink in
  // light, --hw-bg in dark), so a pin keeps a 3:1 edge on a white page and a dark one; `--ring` is the
  // highlight, on the house focus ring in both schemes: the page under review may be white or dark
  // whatever the reviewer prefers, and the dark accent solid is under 2:1 on white.
  const ROLES = `
    :host { --hw-accent: oklch(0.78 0.12 230); --hw-on-accent: oklch(0.21 0.012 260); --hw-accent-text: oklch(0.489 0.097 230); --hw-surface: #fff; --hw-focus: oklch(0.619 0.108 230); --hw-green-9: oklch(0.55 0.14 150); --hw-amber-9: oklch(0.573 0.124 70); --hw-gray-9: oklch(0.566 0.012 260); --hw-insert: oklch(0.48 0.132 150); --hw-on-solid: #fff; --halo: oklch(0.21 0.012 260); --ring: var(--hw-focus); }
    @media (prefers-color-scheme: dark) {
      :host { --hw-on-accent: oklch(0.165 0.012 260); --hw-accent-text: oklch(0.663 0.12 230); --hw-surface: oklch(0.195 0.012 260); --hw-focus: oklch(0.516 0.102 230); --hw-insert: oklch(0.655 0.14 150); --halo: oklch(0.165 0.012 260); }
    }`;

  // A constructed sheet, since a page whose own policy allows no inline style refuses a <style> here too
  // and its pins would stand unstyled over its first words.
  function paint(root, layer, css) {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(css);
    root.adoptedStyleSheets = [sheet];
    const element = document.createElement("div");
    element.className = layer;
    root.append(element);
  }

  // Only the selection highlight lives in the artifact; the note card lives in the chrome, so the
  // artifact never composes the reviewer's instruction. See selectTarget below and chrome.js.
  const host = document.createElement("div");
  host.style.cssText = "all:initial;position:fixed;inset:0 auto auto 0;z-index:2147483647";
  const shadow = host.attachShadow({ mode: "closed" });
  paint(
    shadow,
    "boxes",
    `
      ${ROLES}
      :host { font: 14px/1.4 system-ui, sans-serif; }
      .box { position: fixed; pointer-events: none; border: 2px solid var(--ring); border-radius: 3px; box-shadow: 0 0 0 2px oklch(from var(--ring) l c h / 0.25); }`,
  );
  const boxes = /** @type {HTMLElement} */ (shadow.querySelector(".boxes"));

  // One numbered pin per note, drawn from what the chrome sends: where the note points, its number
  // and its state, never its instruction or the agent's reply, which this page must not read. The
  // layer sits in document coordinates, so the pins ride the page's own scroll without a repaint.
  // The shape is the house pin's at the default text size, and the colours its roles (ROLES above). A
  // number past two digits widens its pin rather than spilling out of it, with the house's 4 px either side.
  const PIN = 24;
  // A pin stands GAP clear of the line or box it is beside.
  const GAP = 4;
  // A row shifted clear of a sibling pin tries this many spots before settling for the one that
  // covers least, so the search always ends even when the frame is dense with obstacles.
  const MAX_SHIFT_ATTEMPTS = 200;
  // The widest ring a pin paints around its box, the active one.
  const HALO = 5;
  // How far a pin may slide under the next in a row too long for the frame: the next pin's 2 px
  // halo then stops a pixel short of even a three-digit number, so every number still reads.
  const TIGHT = -1;
  const MAX_TEXT_NODES = 20000;
  const CONTROLS = "button, input, select, textarea";
  const SOLID = `${CONTROLS}, img, svg, video, canvas, iframe, pre, table`;
  const PIN_STATES = {
    queued: "not sent yet",
    sent: "sent",
    done: "done",
    declined: "declined",
    question: "your agent asked a question",
  };
  const pinHost = document.createElement("div");
  pinHost.style.cssText =
    "all:initial;position:absolute;inset:0 auto auto 0;width:0;height:0;z-index:2147483647";
  const pinRoot = pinHost.attachShadow({ mode: "closed" });
  paint(
    pinRoot,
    "pins",
    `
      ${ROLES}
      .pin { position: absolute; box-sizing: border-box; display: grid; place-items: center; min-width: ${PIN}px; height: ${PIN}px; padding: 0 4px; border: 0; border-radius: 50% 50% 50% 2px; background: var(--hw-accent); color: var(--hw-on-accent); font: 700 12px/1 system-ui, sans-serif; font-variant-numeric: tabular-nums; cursor: pointer; box-shadow: 0 0 0 2px var(--halo); }
      .pin[hidden], .change[hidden] { display: none; }
      .pin[data-state="queued"] { background: var(--hw-surface); color: var(--hw-accent-text); box-shadow: inset 0 0 0 1px var(--hw-accent), 0 0 0 2px var(--halo); }
      .pin[data-state="done"] { background: var(--hw-green-9); color: var(--hw-on-solid); }
      .pin[data-state="question"] { background: var(--hw-amber-9); color: var(--hw-on-solid); }
      .pin[data-state="declined"] { background: var(--hw-gray-9); color: var(--hw-on-solid); }
      .pin[data-active] { box-shadow: 0 0 0 2px var(--halo), 0 0 0 5px var(--hw-accent); }
      .change { position: absolute; width: 4px; border-radius: 0; background: var(--hw-insert); pointer-events: none; }
      .change.current { width: 6px; box-shadow: 0 0 0 2px var(--halo); }
      .pin:focus-visible { outline: 2px solid var(--hw-focus); outline-offset: 2px; box-shadow: 0 0 0 6px var(--halo); }`,
  );
  const pinLayer = /** @type {HTMLElement} */ (pinRoot.querySelector(".pins"));
  // Under the pins: a bar beside each block that changed since the reviewer last sent.
  const changeLayer = document.createElement("div");
  pinRoot.prepend(changeLayer);
  /** @type {{ element: Element, own: Node | null, gone?: string, bar: HTMLElement }[]} */
  let changes = [];
  /** @type {{ n: number, state: string, selector: string, tag: string, text: string, target?: any, button: HTMLButtonElement, anchor: Element | Range | null }[]} */
  let pins = [];
  let activePin = 0;
  let missingSent = "";
  let pinsAtSent = "";

  // The parent is the review's wrapper frame, which relays this to the chrome stamped with whether the
  // reviewer's own gesture is live. This page's own origin is opaque, but its address is not.
  const { hostname, port } = new URL(location.href);
  const wrapperOrigin = `http://${hostname === "localhost" ? "127.0.0.1" : "localhost"}:${port}`;
  const send = (message) => parent.postMessage({ ...message, nonce }, wrapperOrigin);
  // SVG elements report a lowercase tagName, so every comparison against the lists above goes through this.
  const tagName = (element) => element.tagName.toUpperCase();
  const squash = (text) => text.replace(/\s+/g, " ");
  const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

  // What a browser paints behind a page that sets no background, in this page's own scheme. The frame
  // is transparent wherever that scheme matches the chrome's, and Chromium does not always fill it
  // where they differ, so the chrome paints this behind it (docs/ENGINEERING-NOTES.md).
  function sendGround() {
    const probe = document.createElement("div");
    probe.style.cssText = "display:none!important;background-color:Canvas!important";
    document.documentElement.append(probe);
    send({ type: "ground", color: getComputedStyle(probe).backgroundColor });
    probe.remove();
  }
  window.addEventListener("load", sendGround);
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", sendGround);

  window.addEventListener("message", (event) => {
    // The chrome's messages arrive through the wrapper, served under the loopback name this page is not.
    if (event.source !== parent || event.origin !== wrapperOrigin) return;
    const data = event.data;
    if (data?.type === "init") {
      nonce = data.nonce;
      // A reload replaces the document, so the chrome hands back where the reviewer was reading.
      if (data.scroll) restoreScroll(data.scroll);
      sendGround();
      setAnnotate(data.annotate);
      send({ type: "annotate-ok", on: annotate });
      // This page replaced one unloaded for a note, so H moves on from the element the note was on, and
      // one noted by keyboard gets the focus back at the reviewer's first key in this page.
      if (typeof data.noted === "string") notedLast = query(data.noted);
      if (data.refocus === true && annotate && notedLast) {
        const noted = notedLast;
        refocusNoted = () => {
          if (document.activeElement === document.body) noted.focus({ preventScroll: true });
        };
      }
      setTextSize(data.textSize);
      // The agent may have rewritten the page, so every note is found again by its anchor.
      setPins(data.pins);
      // The chrome counts the page shown only once it has finished loading, been put back where
      // the reviewer was, and become annotatable; anything earlier is a page still moving. The
      // outline goes with it for a note the chrome composes without a target, an answer.
      // The page's blocks go with it, so a note added now records the page as the reviewer saw it.
      whenLoaded(() => showChanges(data.baseline));
    } else if (data?.nonce === nonce && data.type === "baseline") {
      // The reviewer sent, so what changed is measured from here on.
      whenLoaded(() => showChanges(data.baseline));
    } else if (data?.nonce === nonce && data.type === "annotate") {
      setAnnotate(data.on);
      // The chrome cannot otherwise know when this arrived: it posts into a
      // separate event loop, so anything that acts on the new state - a click,
      // a test - would be racing delivery.
      send({ type: "annotate-ok", on: data.on });
    } else if (data?.nonce === nonce && data.type === "compose" && !data.on) {
      // The chrome dropped the target this page proposed, so the next click is heard again.
      closeTarget();
    } else if (data?.nonce === nonce && data.type === "pins") {
      setPins(data.pins);
    } else if (data?.nonce === nonce && data.type === "reveal") {
      reveal(data.n);
    } else if (data?.nonce === nonce && data.type === "change" && Number.isInteger(data.i)) {
      revealChange(data.i);
    } else if (data?.nonce === nonce && data.type === "text-size") {
      setTextSize(data.size);
    }
  });

  // The reviewer's text size, which the chrome sends only to its own Markdown render: one of the
  // house's five steps on <html>, which that page's scales.css turns into its root size.
  function setTextSize(size) {
    if (["s", "m", "l", "xl", "xxl"].includes(size))
      document.documentElement.dataset.textSize = size;
  }

  function whenLoaded(then) {
    if (document.readyState === "complete") then();
    else window.addEventListener("load", then, { once: true });
  }

  // Layout can still grow after this script runs, which clamps an early scroll short of where
  // the reviewer was; the second pass at load lands it.
  function restoreScroll(to) {
    const apply = () => {
      const element = to.selector ? readingAnchor(to) : null;
      if (!element) return window.scrollTo(to.x, to.y);
      const top = element.getBoundingClientRect().top + window.scrollY;
      window.scrollTo(to.x, Math.max(0, Math.round(top - to.top)));
    };
    apply();
    whenLoaded(apply);
  }

  /**
   * The element the reviewer was reading, found again in a page the agent has rewritten. The
   * selector is tried first and its text confirms it: a section added above shifts every
   * `:nth-of-type` down one, so the selector alone would silently name a different element.
   */
  function readingAnchor(to) {
    const bySelector = query(to.selector);
    if (!to.text || (bySelector && visibleText(bySelector) === to.text)) return bySelector;
    let seen = 0;
    for (const element of document.body.querySelectorAll("*")) {
      if (++seen > MAX_FOCUSABLE) break;
      if (visibleText(element) === to.text) return element;
    }
    return bySelector;
  }

  // Where the reviewer is reading is an element and its offset from the top of the window, not a
  // pixel count: restoring the count alone moves them off their line the moment the agent adds
  // anything above it. The place is the deepest element crossing the top edge of the window -
  // deepest because `main` crosses that edge on every page and starts at the top of every
  // document, so anchoring to it restores the same offset it was supposed to replace. A sticky
  // or fixed box, and all it holds, is passed over: it crosses that edge wherever the reviewer
  // is, so a header anchored the place to its own top and every reload came back at scroll 0.
  function readingPlace() {
    let element = /** @type {Element} */ (document.body);
    for (let depth = 0; depth < 32; depth += 1) {
      const child = [...element.children].find((node) => {
        if (node === host || SKIP.has(tagName(node)) || !node.checkVisibility()) return false;
        const rect = node.getBoundingClientRect();
        if (rect.height === 0 || rect.bottom <= 0) return false;
        return !/^(sticky|fixed)$/.test(getComputedStyle(node).position);
      });
      if (!child) break;
      element = child;
    }
    while (element !== document.body && !visibleText(element)) element = element.parentElement;
    if (element === document.body) return {};
    return {
      selector: selectorFor(element),
      text: visibleText(element),
      top: Math.round(element.getBoundingClientRect().top),
    };
  }

  // The highlight and the pins are ours, not the page's: nothing in them is a target.
  const ours = (event) => event.composedPath().some((node) => node === host || node === pinHost);
  const ownText = (element) =>
    [...element.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());

  function candidate(node) {
    let element = node instanceof Element ? node : node?.parentElement;
    if (!element || host.contains(element) || pinHost.contains(element)) return null;
    // A chart's bars and labels are one picture, so a note goes on its outermost svg, with the point.
    while (element.ownerSVGElement) element = element.ownerSVGElement;
    element = element.closest(CONTROL) ?? element;
    while (element && SKIP.has(tagName(element))) element = element.parentElement;
    return element;
  }

  const isControl = (element) => element.matches(CONTROL);
  // A field the reviewer types into keeps its keys: no shortcut fires there, and Space stays a space.
  const typing = (element) =>
    element instanceof HTMLElement &&
    (element.isContentEditable ||
      element.tagName === "TEXTAREA" ||
      element.tagName === "SELECT" ||
      (element instanceof HTMLInputElement &&
        !/^(button|submit|reset|checkbox|radio|image|file|color|range)$/.test(element.type)));

  const flows = (display) => display.startsWith("inline") || display === "contents";

  // A block that holds a line of content: text of its own, or an inline run such as a bold phrase.
  // Containers of other blocks are not stops, so a list is its items and a table its cells, and
  // neither is a run of links, controls or pictures, each of which is a stop of its own already.
  function holdsLine(element) {
    const display = getComputedStyle(element).display;
    if (display === "none" || flows(display)) return false;
    return [...element.childNodes].some((node) =>
      node instanceof Text
        ? node.data.trim() !== ""
        : node instanceof Element &&
          !SKIP.has(tagName(node)) &&
          !isControl(node) &&
          !MEDIA.test(tagName(node)) &&
          flows(getComputedStyle(node).display) &&
          node.textContent.trim() !== "",
    );
  }

  // One Tab stop per block of content and per picture, never per inline run: a stop for every
  // element with text of its own put 1,794 stops on an 81 KB report. H and Shift+H jump headings.
  function setAnnotate(on) {
    annotate = on;
    for (const element of focusable) element.removeAttribute("tabindex");
    focusable = [];
    // The target stays open while its card does: the chrome keeps a card holding words open through
    // an end or a gone file that turns Annotate off, and outlines it again when Annotate comes back.
    if (!on) {
      outlineRects([]);
      return;
    }
    for (const element of document.body.querySelectorAll("*")) {
      if (focusable.length >= MAX_FOCUSABLE) break;
      if (
        SKIP.has(tagName(element)) ||
        host.contains(element) ||
        (element instanceof SVGElement && element.ownerSVGElement) ||
        element.closest(CONTROL) ||
        element.hasAttribute("tabindex")
      )
        continue;
      if (MEDIA.test(tagName(element)) || holdsLine(element)) {
        element.setAttribute("tabindex", "0");
        focusable.push(element);
      }
    }
    if (open) outlineRects(openRects());
  }

  // A passage keeps its range rather than the rects it was selected at, so a scroll, a resize or a
  // box scrolling inside the page draws its ring where its words now are, as an element's is drawn.
  function openRects() {
    return open.range ? open.range.getClientRects() : [open.element.getBoundingClientRect()];
  }

  function outlineRects(rects) {
    // A passage has a box per run of text, and runs side by side on one line share one ring rather
    // than each drawing a border across the space between them.
    const lines = [];
    for (const r of rects) {
      const middle = r.top + r.height / 2;
      const line = lines.find((l) => middle > l.top && middle < l.bottom);
      if (!line) lines.push({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });
      else
        Object.assign(line, {
          left: Math.min(line.left, r.left),
          top: Math.min(line.top, r.top),
          right: Math.max(line.right, r.right),
          bottom: Math.max(line.bottom, r.bottom),
        });
    }
    boxes.replaceChildren(
      ...lines.map((r) => {
        const box = document.createElement("div");
        box.className = "box";
        // The house focus ring's 2 px offset outside its 2 px border, so the ring stands clear of
        // the words it marks rather than touching a heading's first letter.
        Object.assign(box.style, {
          left: `${r.left - 4}px`,
          top: `${r.top - 4}px`,
          width: `${r.right - r.left + 4}px`,
          height: `${r.bottom - r.top + 4}px`,
        });
        return box;
      }),
    );
  }

  function outline(element) {
    outlineRects(element ? [element.getBoundingClientRect()] : []);
  }

  /** Selector segments from `root` (exclusive) down to `element`, cut short at the nearest unique id. */
  function segments(element, root) {
    const parts = [];
    for (let node = element; node && node !== root; node = node.parentElement) {
      if (node.id && document.querySelectorAll(`#${CSS.escape(node.id)}`).length === 1) {
        parts.unshift(`#${CSS.escape(node.id)}`);
        break;
      }
      // Escaped, because Office exports carry tags such as `st1:place`, which unescaped reads as
      // the tag `st1` with a pseudo-class and is no selector at all.
      const tag = CSS.escape(node.tagName.toLowerCase());
      const siblings = [...node.parentElement.children].filter((s) => s.tagName === node.tagName);
      parts.unshift(
        siblings.length > 1 ? `${tag}:nth-of-type(${siblings.indexOf(node) + 1})` : tag,
      );
    }
    return parts;
  }

  const selectorFor = (element) => segments(element, document.body).join(" > ") || "body";

  // An anchor quotes the text the markup carries, never the text CSS painted. `innerText` applies
  // `text-transform`, so a header written `Owner` reached the agent as `OWNER` and matched nothing
  // in the file it was about to edit. Blocks are still spaced apart, because textContent alone runs
  // a row's cells together, and anything the reviewer could not see stays out of a note quoting them.
  function markupText(element) {
    let text = "";
    for (const node of element.childNodes) {
      if (node instanceof Text) text += node.data;
      else if (node instanceof Element && node !== host && !SKIP.has(tagName(node))) {
        if (!node.checkVisibility()) continue;
        text += getComputedStyle(node).display.startsWith("inline")
          ? markupText(node)
          : ` ${markupText(node)} `;
      }
    }
    return text;
  }

  function visibleText(element) {
    return squash(markupText(element)).trim().slice(0, 200);
  }

  // Row and column names come from the header row and the row's first cell. Any spanned cell
  // shifts the grid, and a wrong name is worse than none, so a table with spans gets no names.
  function cellTarget(element) {
    if (!/^T[DH]$/.test(tagName(element))) return null;
    const row = /** @type {HTMLTableRowElement} */ (element.parentElement);
    const table = element.closest("table");
    if (row?.tagName !== "TR" || !table) return null;
    const target = { type: "table-cell" };
    const cells = [...table.querySelectorAll("td, th")].filter((c) => c.closest("table") === table);
    if (cells.some((c) => c.rowSpan !== 1 || c.colSpan !== 1)) return target;
    const header = [...table.rows].find(
      (r) => r.cells.length && [...r.cells].every((c) => c.tagName === "TH"),
    );
    const columnCell = header && header !== row ? header.cells[element.cellIndex] : null;
    if (columnCell) target.column = visibleText(columnCell);
    const rowCell =
      [...row.cells].find((c) => c.tagName === "TH" && c.getAttribute("scope") === "row") ??
      (header === row ? null : row.cells[0]);
    if (rowCell && rowCell !== element) target.row = visibleText(rowCell);
    return target;
  }

  /** The name a screen reader announces, by the common rules, so an input with no text still has one. */
  function accessibleName(element) {
    const labelledBy = (element.getAttribute("aria-labelledby") ?? "")
      .split(/\s+/)
      .map((id) => id && document.getElementById(id))
      .filter(Boolean);
    const field = /^(INPUT|SELECT|TEXTAREA)$/.test(element.tagName);
    const name =
      labelledBy.map(visibleText).join(" ") ||
      element.getAttribute("aria-label") ||
      [...(element.labels ?? [])].map(visibleText).join(" ") ||
      (field && /^(submit|button|reset)$/.test(element.type) ? element.value : "") ||
      (field ? "" : visibleText(element)) ||
      element.getAttribute("alt") ||
      element.getAttribute("placeholder") ||
      element.getAttribute("title") ||
      "";
    return clip(squash(name).trim(), 200);
  }

  // A picture's note says which picture and, from a click, where on it: an offset in CSS pixels
  // beside the size it was drawn at, so a point on a chart scales to its viewBox or its data.
  function mediaTarget(element, point) {
    if (!MEDIA.test(tagName(element))) return null;
    const target = { type: "media" };
    if (tagName(element) === "IMG") {
      if (element.hasAttribute("alt")) target.alt = clip(element.alt, 200);
    } else {
      const name = accessibleName(element);
      if (name) target.name = name;
    }
    const src = element.getAttribute("src");
    if (src) target.src = clip(src, 2000);
    if (point) {
      const r = element.getBoundingClientRect();
      target.x = Math.max(0, Math.round(point.x - r.left));
      target.y = Math.max(0, Math.round(point.y - r.top));
      target.width = Math.round(r.width);
      target.height = Math.round(r.height);
    }
    return target;
  }

  // A block of rendered Markdown names its source lines, so a note on it, or on a passage running
  // across several, carries the first and last line beside its selector.
  function sourceLines(from, to) {
    const range = (node) =>
      (node instanceof Element ? node : node.parentElement)
        ?.closest("[data-source-lines]")
        ?.getAttribute("data-source-lines")
        ?.split("-")
        .map(Number);
    const [first] = range(from) ?? [];
    const [, last] = range(to) ?? [];
    return Number.isInteger(first) && Number.isInteger(last) && first <= last
      ? [first, last]
      : undefined;
  }

  function elementHit(element, point) {
    return {
      element,
      tag: element.tagName.toLowerCase(),
      text: visibleText(element),
      lines: sourceLines(element, element),
      target:
        cellTarget(element) ??
        (isControl(element) ? { type: "control", name: accessibleName(element) } : null) ??
        mediaTarget(element, point),
      rects: [element.getBoundingClientRect()],
    };
  }

  function offsetWithin(element, node, offset) {
    const range = document.createRange();
    range.setStart(element, 0);
    range.setEnd(node, offset);
    return range.toString().length;
  }

  // A passage is anchored by character offsets into its element's text content plus the text on
  // either side, which a page re-rendered from the same source still resolves; node paths would not.
  function passageHit(range) {
    if (range.collapsed) return null;
    const container = range.commonAncestorContainer;
    let element = container instanceof Element ? container : container.parentElement;
    if (!element || host.contains(element) || element.closest(CONTROL)) return null;
    if (SKIP.has(tagName(element))) element = document.body;
    const whole = element.textContent;
    let start = offsetWithin(element, range.startContainer, range.startOffset);
    let end = offsetWithin(element, range.endContainer, range.endOffset);
    while (start < end && /\s/.test(whole[start])) start += 1;
    while (end > start && /\s/.test(whole[end - 1])) end -= 1;
    if (start === end) return null;
    return {
      element,
      tag: "text",
      text: squash(whole.slice(start, end)).slice(0, 2000),
      target: {
        type: "text-range",
        start,
        end,
        before: squash(whole.slice(Math.max(0, start - QUOTE_CHARS), start)),
        after: squash(whole.slice(end, end + QUOTE_CHARS)),
      },
      lines: sourceLines(range.startContainer, range.endContainer),
      rects: range.getClientRects(),
      // A copy, since the selection's own range follows the reviewer's next selection.
      range: range.cloneRange(),
    };
  }

  function currentPassage(element) {
    const selection = getSelection();
    if (selection.isCollapsed || !element.contains(selection.anchorNode)) return null;
    return passageHit(selection.getRangeAt(0));
  }

  // Shift+Arrow grows a real selection a word at a time from the focused element's start, so a
  // keyboard reaches a passage the same way a drag does and the same anchor code sees it.
  function extendPassage(element, direction) {
    const selection = getSelection();
    if (selection.isCollapsed || !element.contains(selection.anchorNode)) {
      selection.setPosition(element, 0);
    }
    selection.modify("extend", direction, "word");
    if (!element.contains(selection.focusNode)) {
      selection.extend(element, direction === "forward" ? element.childNodes.length : 0);
    }
    const hit = currentPassage(element);
    outlineRects(hit ? hit.rects : [element.getBoundingClientRect()]);
  }

  // The reviewer pointed at something: hand the chrome a target to compose against - the note fields
  // as data and the highlight rects to place the card by - and never the note text, which the chrome
  // alone reads from the reviewer, nor a label, which the chrome words itself from those fields. `open` blocks a second target until the card closes.
  function selectTarget(hit) {
    open = hit;
    // A press focuses what it lands on, and a note made by mouse must leave nothing in the page
    // holding the keys once the card closes: a field would take them, and Space would note again.
    // One made by keyboard lets go too, as Firefox 157 keeps the focus in a frame whose element holds
    // it against the card's own focus(); the page loaded once the note is done gives it back (`init`).
    /** @type {HTMLElement} */ (document.activeElement)?.blur();
    outlineRects(hit.rects);
    send({
      type: "target",
      keyboard: !hit.pointed,
      note: {
        selector: selectorFor(hit.element),
        ...(hit.lines && { lines: hit.lines }),
        tag: hit.tag,
        text: hit.text,
        ...(hit.target && { target: hit.target }),
      },
      rects: [...hit.rects, ...(hit.tag === "text" ? [] : fieldWords(hit.element))].map((r) => ({
        left: r.left,
        top: r.top,
        right: r.right,
        bottom: r.bottom,
        width: r.width,
        height: r.height,
      })),
      structure: pageOutline(),
    });
  }

  // A field's label, and the hint or error sentence the page ties to it, drawn against the field, are
  // what a note on the field is often about, so the card is placed clear of them as well as of it.
  function fieldWords(element) {
    const box = element.getBoundingClientRect();
    const described = (element.getAttribute("aria-describedby") ?? "")
      .split(/\s+/)
      .slice(0, 8)
      .map((id) => (id ? document.getElementById(id) : null));
    return [...(element.labels ?? []), ...described]
      .map((words) => words?.getBoundingClientRect())
      .filter(
        (r) =>
          r &&
          r.width > 0 &&
          r.height > 0 &&
          r.left < box.right &&
          r.right > box.left &&
          Math.max(r.top - box.bottom, box.top - r.bottom) <= PIN,
      );
  }

  // Whether the focused element is outlined; not after a note made by mouse, until a key is pressed.
  let focusShown = true;
  // The target last noted, which H moves on from while nothing in the page holds the focus, as Tab
  // moves on from it by the browser's own starting point.
  let notedLast = null;
  // Gives the element a note made by keyboard was on the focus back, while this document has moved it
  // nowhere else; set by an init that asks for it, until the reviewer's first key or press here.
  let refocusNoted = null;

  function closeTarget() {
    if (!open) return;
    const { element, pointed } = open;
    open = null;
    outlineRects([]);
    // Only a target reached by keyboard is outlined once it is let go, since after a click the box
    // reads as a selection never made.
    focusShown = !pointed;
    notedLast = element;
  }

  function describe(element) {
    const tag = tagName(element);
    const text =
      tag === "TABLE"
        ? [...(element.rows[0]?.cells ?? [])].map(visibleText).join(" | ")
        : tag === "UL" || tag === "OL"
          ? `${element.children.length} items`
          : tag === "IMG"
            ? element.alt
            : tag === "FIGURE" || tag === "DETAILS"
              ? visibleText(element.querySelector("figcaption, summary") ?? element)
              : /^(H[1-6]|PRE|BLOCKQUOTE)$/.test(tag)
                ? visibleText(element)
                : "";
    return text ? ` "${clip(text, 60).replace(/"/g, "'")}"` : "";
  }

  // The page's structure as the reviewer sees it: headings, sections, tables, lists and figures,
  // each addressed relative to the listed element above it, and nothing that is not rendered.
  function pageOutline() {
    const lines = [];
    const depthOf = new Map();
    let chars = 0;
    let cut = 0;
    for (const element of document.body.querySelectorAll(STRUCTURE)) {
      if (!element.checkVisibility()) continue;
      // Past the cap only the count is reported, so nothing past it is addressed: on a page of
      // 4,000 sections, addressing every one cost 4.4 s between Enter and the note appearing.
      if (chars > MAX_OUTLINE_CHARS) {
        cut += 1;
        continue;
      }
      const parent = element.parentElement?.closest(STRUCTURE) ?? document.body;
      const depth = (depthOf.get(parent) ?? -1) + 1;
      depthOf.set(element, depth);
      const line = `${"  ".repeat(depth)}${segments(element, parent).join(" > ")}${describe(element)}`;
      chars += line.length + 1;
      if (chars > MAX_OUTLINE_CHARS) cut += 1;
      else lines.push(line);
    }
    if (cut > 0) lines.push(`… ${cut} more`);
    return lines.join("\n");
  }

  /** Marks what changed since `baseline`, and tells the chrome what this page shows. */
  function showChanges(baseline) {
    const blocks = pageBlocks();
    markChanges(changedBlocks(blocks, Array.isArray(baseline) ? baseline : []));
    send({
      type: "shown",
      structure: pageOutline(),
      blocks: blocks.map(({ digest }) => digest),
      changed: changes.length,
    });
  }

  /**
   * The blocks not in `before`, and the block beside each place one was taken out. Both are taken in
   * page order: the longest run of blocks the two share in the same order is what stayed, so a cell
   * that now reads "Yes" is found though another always did.
   */
  function changedBlocks(blocks, before) {
    if (before.length === 0 || blocks.length === 0) return [];
    let start = 0;
    let end = blocks.length;
    let was = before.length;
    while (start < end && start < was && blocks[start].digest === before[start]) start += 1;
    while (end > start && was > start && blocks[end - 1].digest === before[was - 1]) {
      end -= 1;
      was -= 1;
    }
    const now = blocks.slice(start, end);
    const then = before.slice(start, was);
    if (now.length * then.length > MAX_COMPARED) {
      const known = new Set(then);
      return now.filter(({ digest }) => !known.has(digest));
    }
    const width = then.length + 1;
    const shared = new Uint16Array((now.length + 1) * width);
    for (let i = now.length - 1; i >= 0; i -= 1)
      for (let j = then.length - 1; j >= 0; j -= 1)
        shared[i * width + j] =
          now[i].digest === then[j]
            ? shared[(i + 1) * width + j + 1] + 1
            : Math.max(shared[(i + 1) * width + j], shared[i * width + j + 1]);
    const changed = [];
    // How many fewer of each text there are: a block that only moved was not taken out.
    const fewer = new Map();
    for (const digest of then) fewer.set(digest, (fewer.get(digest) ?? 0) + 1);
    for (const { digest } of now) fewer.set(digest, (fewer.get(digest) ?? 0) - 1);
    // Since the last block that stayed: how many went, and how many changed ones stand in their place.
    let gone = 0;
    let added = 0;
    const stayed = (block, side) => {
      if (gone > added) changed.push({ ...block, gone: side });
      gone = 0;
      added = 0;
    };
    const skip = (digest) => {
      if (fewer.get(digest) <= 0) return;
      fewer.set(digest, fewer.get(digest) - 1);
      gone += 1;
    };
    let j = 0;
    for (let i = 0; i < now.length; i += 1) {
      while (
        j < then.length &&
        now[i].digest !== then[j] &&
        shared[i * width + j + 1] >= shared[(i + 1) * width + j]
      ) {
        skip(then[j]);
        j += 1;
      }
      if (j < then.length && now[i].digest === then[j]) {
        j += 1;
        stayed(now[i], "before");
      } else {
        changed.push(now[i]);
        added += 1;
      }
    }
    // On a page past the limit, the last blocks were pushed out of the count, not off the page.
    if (blocks.length < MAX_BLOCKS) for (; j < then.length; j += 1) skip(then[j]);
    if (end < blocks.length) stayed(blocks[end], "before");
    else stayed(blocks[end - 1], "after");
    return changed;
  }

  /**
   * Every visible block with words of its own, and a 32-bit FNV-1a digest of them. `own` is where they
   * start in a block that holds others, whose box is all of theirs.
   */
  function pageBlocks() {
    const words = new Map();
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!/\S/.test(node.textContent) || node.parentElement?.closest("script, style, noscript"))
        continue;
      const element = node.parentElement?.closest(BLOCKS);
      if (!element) continue;
      const held = words.get(element);
      if (held) held.text += node.textContent;
      else words.set(element, { text: node.textContent, first: node });
    }
    const blocks = [];
    for (const [element, held] of words) {
      if (blocks.length >= MAX_BLOCKS) break;
      if (!element.checkVisibility()) continue;
      const own = element.querySelector(BLOCKS) ? held.first : null;
      const text = squash(held.text).trim();
      let digest = 0x811c9dc5;
      for (let i = 0; i < text.length; i += 1) {
        digest ^= text.charCodeAt(i);
        digest = Math.imul(digest, 0x01000193) >>> 0;
      }
      blocks.push({ element, own, digest });
    }
    return blocks;
  }

  // The chrome steps through the changes by index; the page only scrolls, and says nothing back.
  function revealChange(i) {
    const change = changes[((i % changes.length) + changes.length) % changes.length];
    if (!change) return;
    for (const { bar } of changes) bar.classList.toggle("current", bar === change.bar);
    // Where the block stands on the page, so the chrome can open the note whose pin is on it.
    const origin = pinHost.getBoundingClientRect();
    const box = change.element.getBoundingClientRect();
    send({ type: "change-at", top: box.top - origin.top, bottom: box.bottom - origin.top });
    const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
    // A block that holds others can be taller than the window, and its own words anywhere in it.
    (change.own ? change.bar : change.element).scrollIntoView({
      block: "center",
      behavior: still ? "instant" : "smooth",
    });
  }

  function markChanges(changed) {
    for (const { bar } of changes) bar.remove();
    changes = changed.map(({ element, own, gone }) => {
      const bar = document.createElement("div");
      bar.className = "change";
      changeLayer.append(bar);
      return { element, own, gone, bar };
    });
    placeChanges();
  }

  // A bar stands in one gutter at the frame's left edge, the height of its block, as an editor marks
  // changed lines: beside a block it could land on a list's marker or the block's first letter.
  function placeChanges() {
    const origin = pinHost.getBoundingClientRect();
    for (const { element, own, gone, bar } of changes) {
      const words = document.createRange();
      words.selectNodeContents(own ?? element);
      // Words the page does not paint, as an image's title, leave the whole block to stand beside.
      const said = words.getBoundingClientRect();
      const box = own && said.height > 0 ? said : element.getBoundingClientRect();
      bar.hidden = !element.isConnected || box.height === 0;
      bar.style.left = `${2 - origin.left}px`;
      // Where a block was taken out there is nothing to stand beside, so a short, wide mark sits in the gap.
      bar.style.width = gone ? "12px" : "";
      bar.style.top = `${(gone === "after" ? box.bottom : box.top - (gone ? 4 : 0)) - origin.top}px`;
      bar.style.height = `${gone ? 4 : box.height}px`;
    }
  }

  // A pin keeps its button across updates, so a reviewer whose focus is on one does not lose it
  // when a reply or another note changes the set.
  function setPins(list) {
    if (!Array.isArray(list)) return;
    const kept = new Map(pins.map((pin) => [pin.n, pin.button]));
    pins = list.map((pin) => {
      const button = kept.get(pin.n) ?? pinButton(pin.n);
      kept.delete(pin.n);
      button.dataset.state = pin.state;
      button.setAttribute("aria-label", `Note ${pin.n}, ${PIN_STATES[pin.state] ?? pin.state}`);
      return { ...pin, button, anchor: findAnchor(pin) };
    });
    for (const button of kept.values()) button.remove();
    pinLayer.append(...pins.map((pin) => pin.button).filter((button) => !button.isConnected));
    activate(activePin);
    placePins();
  }

  function pinButton(n) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "pin";
    button.textContent = String(n);
    button.addEventListener("click", () => {
      activate(n);
      send({ type: "pin", n });
    });
    return button;
  }

  function activate(n) {
    activePin = n;
    for (const pin of pins) pin.button.toggleAttribute("data-active", pin.n === n);
  }

  /** Brings a note's target to the middle of the window, or its top when it is taller than that. */
  function reveal(n) {
    activate(n);
    const anchor = pins.find((pin) => pin.n === n)?.anchor;
    if (!anchor) return;
    const element = anchor instanceof Range ? anchor.startContainer.parentElement : anchor;
    const tall = element.getBoundingClientRect().height > innerHeight * 0.8;
    const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
    element.scrollIntoView({
      block: tall ? "start" : "center",
      inline: "nearest",
      behavior: still ? "instant" : "smooth",
    });
  }

  function query(selector) {
    try {
      return document.querySelector(selector);
    } catch {
      return null;
    }
  }

  /**
   * The element a note was left on, found again in a page the agent may have rewritten: the
   * selector first, confirmed by tag, text and cell, then the first element that matches all three.
   * A note whose text the agent changed stays on the element its selector still names.
   */
  function findAnchor(pin) {
    if (pin.tag === "text") return passageAnchor(pin);
    const cell = pin.target?.type === "table-cell" ? pin.target : null;
    const fits = (element) => {
      if (element.tagName.toLowerCase() !== pin.tag || visibleText(element) !== pin.text)
        return false;
      const named = cell && cellTarget(element);
      return !cell || (named?.row === cell.row && named?.column === cell.column);
    };
    const bySelector = query(pin.selector);
    if (bySelector && fits(bySelector)) return bySelector;
    let seen = 0;
    for (const element of document.body.querySelectorAll("*")) {
      if (++seen > MAX_FOCUSABLE) break;
      if (fits(element)) return element;
    }
    return bySelector;
  }

  /**
   * A passage found again: in the element its selector names if it is still there, else in the
   * smallest element that holds it, at the occurrence whose surrounding text matches and which
   * sits nearest the offset it was taken at. Falls back to the element when the words are gone.
   */
  function passageAnchor(pin) {
    const words = String(pin.text ?? "")
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    const bySelector = query(pin.selector);
    if (words.length === 0) return bySelector;
    const pattern = new RegExp(
      words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+"),
      "g",
    );
    const { start = 0, before = "", after = "" } = pin.target ?? {};
    const best = (element) => {
      const whole = element.textContent;
      // The squashed text either side of a match, read only as far as `before` and `after` need.
      // Squashing the whole prefix and suffix for every match held a long <pre> for seconds.
      const behind = (at) => {
        for (let span = 2 * QUOTE_CHARS; ; span *= 2) {
          const text = squash(whole.slice(Math.max(0, at - span), at));
          if (text.length >= before.length || span >= at) return text;
        }
      };
      const ahead = (at) => {
        for (let span = 2 * QUOTE_CHARS; ; span *= 2) {
          const text = squash(whole.slice(at, at + span));
          if (text.length >= after.length || at + span >= whole.length) return text;
        }
      };
      let found = null;
      for (const match of whole.matchAll(pattern)) {
        const end = match.index + match[0].length;
        const context = behind(match.index).endsWith(before) && ahead(end).startsWith(after);
        const score = (context ? 0 : 1e9) + Math.abs(match.index - start);
        if (!found || score < found.score) found = { start: match.index, end, score };
      }
      return found;
    };
    let hit = bySelector && best(bySelector);
    let element = hit ? bySelector : null;
    if (!element) {
      let seen = 0;
      let least = Infinity;
      for (const node of document.body.querySelectorAll("*")) {
        if (++seen > MAX_FOCUSABLE) break;
        if (SKIP.has(tagName(node)) || host.contains(node)) continue;
        const text = node.textContent;
        pattern.lastIndex = 0;
        if (text.length < least && pattern.test(text)) {
          element = node;
          least = text.length;
        }
      }
      hit = element && best(element);
    }
    return (hit && rangeAt(element, hit.start, hit.end)) ?? bySelector;
  }

  /** A range over characters `start` to `end` of the element's text content. */
  function rangeAt(element, start, end) {
    const range = document.createRange();
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    let offset = 0;
    let started = false;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const length = /** @type {Text} */ (node).data.length;
      if (!started && start <= offset + length) {
        range.setStart(node, start - offset);
        started = true;
      }
      if (started && end <= offset + length) {
        range.setEnd(node, end - offset);
        return range;
      }
      offset += length;
    }
    return null;
  }

  // A pin sits like a footnote mark on the top right of the first line of what it marks, so it
  // reads as attached to the words without covering them; a target with no text of its own, such
  // as an image or a table, gets its box. The first line is every box on it, so a paragraph that
  // opens with a code chip is marked where its line ends rather than where the chip does, and a
  // control by its box, which is what the reviewer sees of it. Where that spot would cover words, a
  // control, a picture, a code block or another pin, as it does between paragraphs closer than a pin
  // is tall, the pin moves beside the line's end, before its start, under its end, to the right of
  // the block, then onto the top right corner of the target's own box; failing all of those, to
  // whichever covers least. A spot nearer another control's box than its own target's would read
  // as a note on that control, so it is taken only when every other spot covers something.
  // A table cell has no room above its words, so its pin stays inside the cell, off the rows around it.
  // Every note on one target is placed as one block, `size` across and down, so a second pin stands
  // beside the first and a row too long for the frame goes on under itself (`layRow`).
  const elementFor = (anchor) => {
    const node = anchor instanceof Range ? anchor.commonAncestorContainer : anchor;
    return node instanceof Element ? node : node.parentElement;
  };

  // A box of the target's own, or one holding it, is a spot's ground, not something it covers.
  const overlapArea = (spot, { width, height }, avoid, element) => {
    let area = 0;
    for (const { rect, owner } of avoid) {
      if (owner && (owner === element || owner.contains(element) || element.contains(owner)))
        continue;
      const w = Math.min(spot.left + width, rect.right) - Math.max(spot.left, rect.left);
      const h = Math.min(spot.top + height, rect.bottom) - Math.max(spot.top, rect.top);
      if (w > 0.5 && h > 0.5) area += w * h;
    }
    return area;
  };

  const distance = (x, y, r) =>
    Math.hypot(Math.max(r.left - x, 0, x - r.right), Math.max(r.top - y, 0, y - r.bottom));

  // Whether a row at `spot` reads as on something else: its first pin stands nearer the box of a
  // control, picture, code block or table other than its target than the target's own boxes, or it
  // stands level with other words close by and none of the target's, as one above an item in a tight
  // list does at the end of the item before it.
  const REACH = 3 * PIN;
  const strays = (spot, { width }, avoid, element, own) => {
    const x = spot.left + Math.min(width, PIN) / 2;
    const y = spot.top + PIN / 2;
    const near = Math.min(...own.map((r) => distance(x, y, r)));
    const level = (r) => y > r.top && y < r.bottom;
    const astray = !own.some(level);
    return avoid.some(({ rect, owner, words }) =>
      words
        ? astray && level(rect) && distance(x, y, rect) < REACH
        : owner &&
          !(owner === element || owner.contains(element) || element.contains(owner)) &&
          distance(x, y, rect) < near,
    );
  };

  // What straying adds to a spot's cost: less than covering any word does, an overlap counting from
  // 0.25 px², so a pin never covers words to keep near its target, and more than a clean spot.
  const STRAY = 0.1;
  const costAt = (spot, size, avoid, element, own) =>
    overlapArea(spot, size, avoid, element) + (strays(spot, size, avoid, element, own) ? STRAY : 0);

  function pinSpot(anchor, avoid, bounds, size) {
    const { width, height } = size;
    let rects;
    if (anchor instanceof Range) rects = [...anchor.getClientRects()];
    else if (ownText(anchor) && !anchor.matches(CONTROLS)) {
      const range = document.createRange();
      range.selectNodeContents(anchor);
      rects = [...range.getClientRects()];
    } else rects = [anchor.getBoundingClientRect()];
    rects = rects.filter((r) => r.width > 0 && r.height > 0);
    const [first] = rects;
    if (!first) return null;
    const line = rects.filter((r) => {
      const middle = r.top + r.height / 2;
      return middle > first.top && middle < first.bottom;
    });
    const right = Math.max(...line.map((r) => r.right));
    const lineTop = Math.min(...line.map((r) => r.top));
    const lineBottom = Math.max(...line.map((r) => r.bottom));
    const element = elementFor(anchor);
    const cell = element?.closest("td, th");
    if (cell) {
      // Beside the words rather than above them, so it clears them by its widest ring.
      const box = cell.getBoundingClientRect();
      return {
        left: Math.max(box.left, Math.min(right + HALO, box.right - width)),
        top: Math.max(box.top, Math.min(lineTop - height, box.bottom - height)),
        own: rects,
      };
    }
    // Level with the line's middle, or with the top of a box taller than a pin.
    const beside = lineTop - (PIN - Math.min(lineBottom - lineTop, PIN)) / 2;
    const candidates = [
      // The pin's point is its lower left corner, so it stands on the line's top right corner.
      // Above the element's own box, so a heading's rule or a block's padding stays clear of it.
      {
        left: right + 1,
        top:
          (anchor instanceof Range
            ? lineTop
            : Math.min(lineTop, element.getBoundingClientRect().top)) - height,
      },
      { left: right + GAP, top: beside },
      { left: Math.min(...line.map((r) => r.left)) - width - GAP, top: beside },
      { left: right - width, top: lineBottom + GAP },
      { left: element.getBoundingClientRect().right + GAP, top: beside },
      { left: right - width / 2, top: lineTop - height / 2 },
    ].map(({ left, top }) => ({
      left: Math.min(Math.max(left, bounds.left), bounds.right - width),
      top: Math.max(top, bounds.top),
    }));
    let best = null;
    for (const spot of candidates) {
      const cost = costAt(spot, size, avoid, element, rects);
      if (cost === 0) return { ...spot, own: rects };
      if (!best || cost < best.cost) best = { ...spot, cost, own: rects };
    }
    return best;
  }

  /**
   * Where each pin of one target's row stands inside its block, in number order, given each pin's
   * width: side by side, closing up to TIGHT apart when the row is wider than `room`, and on a new
   * line under the first once the next would still run past it, so the row stays inside the frame.
   */
  function layRow(widths, room) {
    const total = widths.reduce((sum, w) => sum + w, 0);
    const gap =
      widths.length > 1
        ? Math.max(TIGHT, Math.min(GAP, (room - total) / (widths.length - 1)))
        : GAP;
    let x = 0;
    let y = 0;
    let width = 0;
    const spots = widths.map((w) => {
      if (x > 0 && x + w > room) {
        x = 0;
        y += PIN + GAP;
      }
      const spot = { x, y };
      x += w + gap;
      width = Math.max(width, x - gap);
      return spot;
    });
    return { spots, size: { width, height: y + PIN } };
  }

  // What a pin must not paint over, in viewport coordinates: every run of the page's words, and the
  // boxes of controls, pictures, code blocks and tables, each with the element that draws it. A
  // word carries no owner, so a pin keeps off its own target's words too.
  function obstacles() {
    const found = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let seen = 0;
    for (let text = walker.nextNode(); text && ++seen <= MAX_TEXT_NODES; text = walker.nextNode()) {
      if (!(/** @type {Text} */ (text).data.trim())) continue;
      const range = document.createRange();
      range.selectNodeContents(text);
      for (const rect of range.getClientRects())
        if (rect.width > 0 && rect.height > 0) found.push({ rect, owner: null, words: true });
    }
    for (const owner of document.body.querySelectorAll(SOLID)) {
      const rect = owner.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) found.push({ rect, owner });
    }
    return found;
  }

  const attached = (anchor) =>
    anchor instanceof Range
      ? !anchor.collapsed && anchor.startContainer.isConnected
      : anchor.isConnected;

  function placePins() {
    const origin = pinHost.getBoundingClientRect();
    // Inside the frame by the pin's halo, so no edge of the frame cuts its ring.
    const bounds = {
      left: HALO,
      right: document.documentElement.clientWidth - HALO,
      top: origin.top + HALO,
    };
    const avoid = obstacles();
    // A row is laid out from its pins' painted widths; a pin the last placement hid shows for the
    // measure, and nothing paints before this task decides again which pins have a spot.
    for (const pin of pins) pin.button.hidden = false;
    const placed = [];
    const missing = [];
    for (const pin of pins) {
      if (!pin.anchor || !attached(pin.anchor)) pin.anchor = findAnchor(pin);
    }
    // The notes on one element, in number order, form one row and are placed together, and so does
    // a passage that starts on that element's first line, which would otherwise want the same spot.
    const firstTop = (target) => target.getClientRects()[0]?.top;
    const rowOf = (pin) => {
      if (!(pin.anchor instanceof Range)) return pin.anchor ?? pin;
      const node = pin.anchor.commonAncestorContainer;
      const element = node instanceof Element ? node : node.parentElement;
      const whole = document.createRange();
      whole.selectNodeContents(element);
      return Math.abs(firstTop(pin.anchor) - firstTop(whole)) < 1 ? element : pin;
    };
    const rows = new Map();
    for (const pin of pins) {
      const key = rowOf(pin);
      rows.set(key, [...(rows.get(key) ?? []), pin]);
    }
    for (const row of rows.values()) {
      const { anchor } = row[0];
      const { spots, size } = layRow(
        row.map((pin) => pin.button.getBoundingClientRect().width),
        bounds.right - bounds.left,
      );
      const { width, height } = size;
      const spot = anchor && pinSpot(anchor, avoid, bounds, size);
      for (const pin of row) pin.button.hidden = !spot;
      if (!spot) {
        missing.push(...row.map((pin) => pin.n));
        continue;
      }
      const naturalX = spot.left - origin.left;
      let x = naturalX;
      let y = spot.top - origin.top;
      // Two rows on one spot stand side by side rather than one hiding the other, and a row with
      // no room left beside it in the frame starts again under it, at its own natural column.
      const right = bounds.right - origin.left - width;
      const element = elementFor(anchor);
      const areaAt = (cx, cy) =>
        placed.some(
          (p) => p.x - width < cx && cx < p.x + p.width && p.y - height < cy && cy < p.y + p.height,
        )
          ? Infinity
          : costAt(
              { left: cx + origin.left, top: cy + origin.top },
              size,
              avoid,
              element,
              spot.own,
            );
      let bestX = x;
      let bestY = y;
      let bestArea = areaAt(x, y);
      for (let attempt = 0; bestArea > 0 && attempt < MAX_SHIFT_ATTEMPTS; attempt++) {
        if (x + PIN + GAP <= right) x += PIN + GAP;
        else {
          x = naturalX;
          y += PIN + GAP;
        }
        const area = areaAt(x, y);
        if (area < bestArea) {
          bestArea = area;
          bestX = x;
          bestY = y;
        }
      }
      x = bestX;
      y = bestY;
      placed.push({ x, y, width, height });
      // A placed row is in the way of the next one, as words are.
      avoid.push({
        rect: new DOMRect(x + origin.left, y + origin.top, width, height),
        owner: null,
      });
      for (const [i, pin] of row.entries()) {
        pin.button.style.left = `${x + spots[i].x}px`;
        pin.button.style.top = `${y + spots[i].y}px`;
      }
    }
    missing.sort((a, b) => a - b);
    // The chrome says in the margin which notes no longer have anything on the page to point at.
    const report = JSON.stringify(missing);
    if (report !== missingSent) {
      missingSent = report;
      send({ type: "placed", missing });
    }
    // Where each pin stands on the page, so the chrome can hang its note level with it. Boxes, in
    // the page's own coordinates, never a word of the note: the chrome holds the words.
    const at = pins
      .filter((pin) => !pin.button.hidden)
      .map((pin) => {
        const box = pin.button.getBoundingClientRect();
        return [pin.n, box.left - origin.left, box.top - origin.top, box.width, box.height];
      });
    const where = JSON.stringify(at);
    if (where !== pinsAtSent) {
      pinsAtSent = where;
      send({ type: "pins-at", at });
    }
  }

  // Layout moves under the pins when the window resizes, the page grows, fonts or images arrive,
  // or a scrolling box inside the page scrolls; the document's own scroll needs nothing.
  let placing = false;
  const replace = () => {
    if (placing || pins.length + changes.length === 0) return;
    placing = true;
    requestAnimationFrame(() => {
      placing = false;
      if (pins.length > 0) placePins();
      placeChanges();
    });
  };
  window.addEventListener("resize", replace);
  document.addEventListener("scroll", (event) => event.target !== document && replace(), {
    capture: true,
    passive: true,
  });
  new ResizeObserver(replace).observe(document.documentElement);
  document.fonts?.ready.then(replace);
  // One that arrives later can move words along their line and change no height, which nothing else hears.
  document.fonts?.addEventListener("loadingdone", replace);
  whenLoaded(replace);

  // Every listener below is on the window in the capture phase, ahead of any the page adds to an
  // element or the document, so in Annotate mode a click notes a control and the page never sees it.
  window.addEventListener(
    "click",
    (event) => {
      if (!annotate || ours(event)) return;
      const element = candidate(event.target);
      if (!element) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      // The click that ends a text drag arrives after the card has opened for the passage.
      if (!open)
        selectTarget({
          ...elementHit(element, { x: event.clientX, y: event.clientY }),
          pointed: true,
        });
    },
    true,
  );
  window.addEventListener(
    "mouseup",
    () => {
      if (!annotate || open) return;
      const selection = getSelection();
      const hit = selection.isCollapsed ? null : passageHit(selection.getRangeAt(0));
      if (hit) selectTarget({ ...hit, pointed: true });
    },
    true,
  );
  // A press on a control would focus it, open it or start a drag, and the page may act on the
  // press itself; in Annotate mode the press belongs to the note, so none of that happens.
  for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "dblclick", "auxclick"]) {
    window.addEventListener(
      type,
      (event) => {
        if (!annotate || ours(event)) return;
        const element = candidate(event.target);
        if (!element || !isControl(element)) return;
        event.stopImmediatePropagation();
        if (type !== "mousedown") return;
        event.preventDefault();
        // Cancelling the press also keeps focus from entering this frame, and the chrome hears a
        // target only while the frame holds the reviewer's focus, so the frame takes it itself.
        window.focus();
      },
      true,
    );
  }
  // The element a keyboard note was on takes the focus back only inside the reviewer's first key here,
  // ahead of what that key does: a focus() from this page at its init took the reviewer back from the
  // chrome when they had left the frame meanwhile (issue 57), and WebKit refuses it there anyway.
  window.addEventListener(
    "keydown",
    () => {
      refocusNoted?.();
      refocusNoted = null;
    },
    true,
  );
  window.addEventListener("pointerdown", () => (refocusNoted = null), true);
  window.addEventListener(
    "keydown",
    (event) => {
      if (!annotate || open || ours(event) || event.ctrlKey || event.metaKey || event.altKey)
        return;
      const element = candidate(document.activeElement);
      if (!element) return;
      const control = isControl(element);
      if (!control && event.shiftKey && (event.key === "ArrowRight" || event.key === "ArrowLeft")) {
        extendPassage(element, event.key === "ArrowRight" ? "forward" : "backward");
      } else if (event.key === "Enter" || (event.key === " " && !typing(element))) {
        selectTarget((!control && currentPassage(element)) || elementHit(element));
      } else {
        if (event.key === "Escape" && !control) {
          if (getSelection().rangeCount > 0) getSelection().collapseToStart();
          outline(element);
        }
        return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
    },
    true,
  );
  // The review's own keys, listed in the chrome's help line. They bubble, so a key the page has
  // already handled is left alone, and none fires in a field the reviewer is typing in. A and the
  // send key are the chrome's to act on, which it does only under the reviewer's own key press.
  window.addEventListener("keydown", (event) => {
    if (event.defaultPrevented || event.isComposing || event.altKey || typing(event.target)) return;
    const command = event.metaKey || event.ctrlKey;
    if (command && event.key === "Enter") send({ type: "key", action: "send" });
    else if (command) return;
    else if (event.key.toLowerCase() === "a") send({ type: "key", action: "annotate" });
    else if (event.key.toLowerCase() === "h" && annotate && !open)
      jumpHeading(event.shiftKey ? -1 : 1);
    else return;
    event.preventDefault();
  });

  /** Moves focus to the next heading after the focused element, or the one before it. */
  function jumpHeading(direction) {
    const active = document.activeElement;
    const from =
      active && active !== document.body
        ? active
        : notedLast?.isConnected
          ? notedLast
          : document.body;
    const headings = focusable.filter((e) => /^H[1-6]$/.test(tagName(e)) && e.checkVisibility());
    const ahead = (h) =>
      !h.contains(from) &&
      Boolean(from.compareDocumentPosition(h) & Node.DOCUMENT_POSITION_FOLLOWING);
    const to =
      direction > 0
        ? headings.find(ahead)
        : headings.findLast((h) => h !== from && !h.contains(from) && !ahead(h));
    to?.focus();
  }
  document.addEventListener("mouseover", (event) => {
    if (annotate && !open) outline(candidate(event.target));
  });
  // The highlight is drawn in window coordinates, so a scroll or a resize draws it again where its
  // element now is, rather than leaving a box over whatever moved under the old spot.
  const reoutline = () => {
    if (!annotate) return;
    if (!open) outline(focusShown ? candidate(document.activeElement) : null);
    else outlineRects(openRects());
  };
  window.addEventListener("scroll", reoutline, { capture: true, passive: true });
  window.addEventListener("resize", reoutline);
  document.addEventListener("focusin", (event) => {
    if (annotate && !open && focusShown) outline(candidate(event.target));
  });
  // A key in the page is the reviewer using the keyboard again, so focus is outlined from here on.
  window.addEventListener("keydown", () => (focusShown = true), true);

  // One report per frame at most: the chrome only needs the last position before a reload.
  let scrolling = false;
  window.addEventListener(
    "scroll",
    () => {
      if (scrolling) return;
      scrolling = true;
      requestAnimationFrame(() => {
        scrolling = false;
        send({ type: "scroll", x: window.scrollX, y: window.scrollY, ...readingPlace() });
      });
    },
    { passive: true },
  );

  // The pins paint over the highlight, whose ring would otherwise cut through a pin on its target's corner.
  document.documentElement.append(host, pinHost);
  send({ type: "ready" });
})();
