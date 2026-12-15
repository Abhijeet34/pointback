// The core act in the engines the CLI may hand a review to: it opens the reviewer's default
// browser, which is Safari on an unconfigured Mac, while test/browser.test.js drives Chromium
// only. Open a file, point at an element, write a note, send, and a poll returns it. Then the gate
// these engines need (docs/THREAT-MODEL.md): a page acting on the card's Enter gets nothing.
// Keys pressed after a note made by mouse edit nothing in the page.
// A save of a Word export keeps the reviewer's place and Annotate.
// A page that calls focus() while a note is written, every 20 ms or once, hears no key of it, and a
// note made by keyboard gives its element the focus back in the page loaded once it is done.
// And an add after the tab sat idle past Node's default keep-alive close is kept.
// And a chrome face refused while the browser is offline leaves the review on screen.
// The chrome, a rendered Markdown page and its pin follow a light and a dark preference.
// `npm run smoke -- webkit firefox`; weekly and on the release pull request in
// .github/workflows/cross-platform.yml.
// The chrome's CSP refuses string evaluation, so page-side waits are functions run in the tab.
/* global document, location, getComputedStyle */
import assert from "node:assert/strict";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { firefox, webkit } from "playwright-core";
import { serve } from "../src/server.js";
import { cli, fixture, isolatedEnv } from "./helpers/env.js";
import { contrast, decodePng } from "./helpers/png.js";
import { until } from "./helpers/wait.js";

const HOSTILE = new URL("./fixtures/hostile-after-gesture.html", import.meta.url);
const FOCUS_CALLS = new URL("./fixtures/focus-calls.html", import.meta.url);
const UNLOAD_ROUNDS = 5;
const UNLOADED_LINE =
  "This page was unloaded so it cannot take the keyboard from your note. It comes back when you finish the note.";
// Twenty keys at 60 ms a key, typed through the one-shot page's call 300 ms in; no `a` or `h`, which the
// SDK acts on in a page that holds the keys.
const WORD = "bcdefgijklmnopqrstuv";

const ENGINES = { webkit, firefox };
/** The longest any one Playwright wait may take; nothing in the act is slow, so a miss is a hang. */
const STEP_MS = 30_000;
const NOTE = "Make the title shorter";
// `ACTIVATION_MS` in src/browser/chrome.js: how long the chrome hears nothing from the page after a key.
const GATE_MS = 5000;
// Playwright holds every element action until its record of the main frame's navigation clears,
// and in Firefox that record can stay set after the review committed (docs/ENGINEERING-NOTES.md).
// Every act waits on the chrome's own word before acting, so the check guards nothing here.
process.env.PLAYWRIGHT_SKIP_NAVIGATION_CHECK = "1";

async function smoke(engine) {
  const lab = isolatedEnv();
  let browser;
  // The summary names the version that failed as well as the one that passed.
  let named = `${engine} (did not launch)`;
  try {
    browser = await ENGINES[engine].launch({ timeout: STEP_MS * 2 });
    named = `${engine} ${browser.version()}`;
    await act(browser, coreAct, lab);
    await act(browser, enterIsNotThePages, lab);
    await act(browser, clickInsideTheGate, lab);
    await act(browser, endKeepsTheCard, lab);
    await act(browser, escapeChoosesNothing, lab);
    await act(browser, readingPlace, lab, engine);
    await act(browser, wordPage, lab, engine);
    await act(browser, keysAfterAMouseNote, lab, engine);
    const control = await act(browser, keysReachThePage, lab, engine);
    const repeated = [];
    const once = [];
    for (let round = 1; round <= UNLOAD_ROUNDS; round += 1) {
      repeated.push(await act(browser, unloadRound, lab, engine, round));
      once.push(await act(browser, oneShotRound, lab, engine, round));
    }
    await act(browser, keyboardNoteRefocuses, lab, engine);
    await act(browser, cancelledNoteRefocuses, lab, engine);
    await act(browser, addAfterAnIdle);
    await act(browser, faceRefusedOffline, lab);
    const schemes = [];
    for (const colorScheme of ["light", "dark"]) {
      schemes.push(await act(browser, { colorScheme }, followsScheme, lab, colorScheme));
    }
    return `${named} passed; ${schemes.join("; ")}; key events reaching a page calling focus() every 20 ms per round ${repeated.join(", ")}, and once ${once.join(", ")}; the key channel reported ${control} keys of the page's own`;
  } catch (error) {
    throw Object.assign(error, { named });
  } finally {
    await browser?.close();
    await lab.stop();
  }
}

/**
 * Each act on a page of its own, closed when the act ends, so no act inherits another's tab. A
 * failed act names itself, its line and the locator it waited on in the verdict's first line, the
 * only one the job summary keeps, and says what the chrome showed, as `describe` in
 * test/helpers/cdp.js does for Chromium: a timeout alone cannot tell a key that missed the card from
 * a page that never loaded.
 */
async function act(browser, ...call) {
  // An act may open its page with context options first, as followsScheme does its colour scheme.
  const options = typeof call[0] === "function" ? {} : call.shift();
  const [fn, ...args] = call;
  const page = await browser.newPage(options);
  page.setDefaultTimeout(STEP_MS);
  try {
    return await fn(page, ...args);
  } catch (error) {
    // A helper's timer leaves no line of this file in the stack, and a call log may be coloured.
    const line = error.stack?.match(/engine-smoke\.js:\d+/)?.[0];
    const locator = error.message?.match(/waiting for (locator\(.*\))/)?.[1];
    error.step = [fn.name, line && `at test/${line}`, locator && `on ${locator}`]
      .filter(Boolean)
      .join(" ");
    const shown = await page
      .evaluate(() => ({
        url: location.href.replace(/#.*/, "#..."),
        ready: document.body?.dataset.ready,
        focus: document.hasFocus(),
        active: document.activeElement?.id || document.activeElement?.tagName,
        card: document.getElementById("card")?.hidden === false,
        // A closed card keeps the last note's words until the next one opens it empty.
        text:
          document.getElementById("card")?.hidden === false
            ? document.getElementById("cardText").value
            : null,
        marks: document.querySelectorAll(".mark:not(.sent)").length,
        sent: document.querySelectorAll(".mark.sent").length,
        notice: document.getElementById("noticeText")?.textContent,
        reason: document.getElementById("cardReason")?.hidden
          ? null
          : document.getElementById("cardReason")?.textContent,
        add: document.getElementById("cardAdd")?.disabled ? "disabled" : "enabled",
        stream: document.getElementById("presence")?.dataset.state,
        status: document.getElementById("status")?.textContent,
        // A chrome file refused after boot asks for a reload (src/browser/recover.js).
        recover: sessionStorage.getItem("recoverReloaded"),
      }))
      .catch((reason) => `unreadable: ${reason.message.split("\n")[0]}`);
    // The verdict prints the stack, which V8 composed when the error was made.
    error.stack = `${error.stack}\n  the chrome showed ${JSON.stringify(shown)}`;
    throw error;
  } finally {
    await page.close();
  }
}

/**
 * Opens a review the way the reviewer's browser does, and waits on the chrome's own word that the
 * page under review is shown. Not `page.goto`, which waits on Playwright's record of the main
 * frame's load: on CI Firefox runs on main timed out there while the chrome showed the review,
 * `ready` set, frames loaded and nothing pending, and a pages-closed variant tested just before
 * the change timed out the same way.
 */
async function open(page, url) {
  await page.evaluate((href) => setTimeout(() => location.assign(href)), url);
  await page.waitForFunction(() => document.body?.dataset.ready === "1");
}

/**
 * Open a file, point at an element, write a note, send, and a poll returns it. The page and the
 * frame it is shown in each load once: WebKit loaded both twice, and its second page replaced the
 * frame under whatever the reviewer was doing in the first. Nothing logs a console error on the way:
 * WebKit logged one on every load for a message the chrome posted before its frame listened.
 */
async function coreAct(page, lab) {
  const loads = { page: 0, wrapper: 0 };
  page.on("framenavigated", (frame) => {
    if (frame.url().includes("/artifact/")) loads.page += 1;
    else if (frame.url().endsWith("/wrapper.html")) loads.wrapper += 1;
  });
  const errors = [];
  page.on("console", (message) => message.type() === "error" && errors.push(message.text()));
  const { session } = (await cli([fixture], lab.env)).json();
  await open(page, session.url);
  // Annotate starts on; the click below is the reviewer's gesture the chrome waits for.
  await page.waitForFunction(() => document.body.dataset.annotate === "1");
  // The page under review sits in pointback's wrapper frame, inside the chrome's own.
  await page.frameLocator("#artifact").frameLocator("#page").locator("#title").click();
  await page.waitForFunction(() => document.activeElement?.id === "cardText");
  await page.keyboard.type(NOTE);
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelectorAll(".mark:not(.sent)").length === 1);
  await pageBack(page);

  await page.click("#send");
  // After the click, not racing it: a sent batch waits on the server, and a poll left
  // pending behind a stalled click would reject with nothing to report it.
  const polled = (await cli(["poll", fixture, "--timeout-ms", "10000"], lab.env)).json();
  assert.equal(polled.status, "feedback");
  assert.deepEqual(
    polled.prompts.map(({ prompt, selector, tag }) => ({ prompt, selector, tag })),
    [{ prompt: NOTE, selector: "#title", tag: "h1" }],
  );
  // Read once the page the note took out has come back: the chrome heard the page's first load before
  // the note it proposed, and showing it again is decided only there, so no load is still to come.
  assert.deepEqual(
    loads,
    { page: 2, wrapper: 1 },
    "the page loaded once and once more after its note, and its wrapper once",
  );
  assert.deepEqual(errors, [], "the review logged no console error");
}

/**
 * Firefox and WebKit pass a key pressed in the chrome on to the page, so the page loaded once the note
 * is done could spend the reviewer's Enter in the card; the chrome hears nothing from the page for 5 s
 * after a key there. A save made while the card is open arms that page to try as it loads, and again
 * on every target the chrome hands back, until well after the gate lapses.
 */
async function enterIsNotThePages(page, lab) {
  const dir = join(lab.dir, "review");
  mkdirSync(dir);
  const file = join(dir, "rollout.html");
  copyFileSync(HOSTILE, file);
  const tries = [];
  page.on("console", (message) => {
    const at = /^hostile tried at (\d+)$/.exec(message.text())?.[1];
    if (at) tries.push(Number(at));
  });
  const { session } = (await cli([file], lab.env)).json();
  await open(page, session.url);
  await page.waitForFunction(() => document.body.dataset.annotate === "1");
  await page.frameLocator("#artifact").frameLocator("#page").locator("#p1").click();
  await page.waitForFunction(() => document.activeElement?.id === "cardText");
  arm(file, { atLoad: true, retry: true });
  await page.waitForFunction(
    () =>
      document.getElementById("status").textContent ===
      "The file changed. This page updates as soon as you finish this note.",
  );
  // The click is the reviewer's own gesture in the page, which the page may use; it is let lapse,
  // so all that is left to spend is the Enter. Inserted text presses no key.
  await page.waitForFunction(() => !navigator.userActivation.isActive);
  await page.keyboard.insertText(NOTE);
  await page.keyboard.press("Enter");
  // The gate has lapsed by then: it began at the Enter's keydown, before the press returned.
  const lapsed = Date.now() + GATE_MS;
  // The chrome's own account that the Enter landed in the card: closed, the note kept unsent. A key
  // that went elsewhere fails here by name rather than as the page's silence below.
  await page.waitForFunction(
    () =>
      document.getElementById("card").hidden &&
      document.querySelectorAll(".mark:not(.sent)").length === 1,
  );
  // Each try follows the chrome's answer to the one before, so a second report stamped after the
  // lapse means tries made after it were handled. Nothing here evaluates in the page's frames.
  await until(() => tries.filter((at) => at > lapsed).length >= 2, {
    what: "two reports of the page's tries after the gate lapsed",
    timeoutMs: STEP_MS,
  });
  assert.deepEqual(
    await page.evaluate(() => ({
      card: !document.getElementById("card").hidden,
      sent: document.querySelectorAll(".mark.sent").length,
    })),
    { card: false, sent: 0 },
    "the page neither opened the card nor sent the note on the reviewer's Enter",
  );
  const polled = (await cli(["poll", file, "--timeout-ms", "0"], lab.env)).json();
  assert.equal(polled.status, "waiting", "the agent receives nothing the reviewer did not send");
}

/** Saves the hostile fixture at `file` with the flags it reads as it loads set. */
function arm(file, flags) {
  let html = readFileSync(file, "utf8");
  for (const [flag, on] of Object.entries(flags))
    html = html.replace(`globalThis.${flag} = false;`, `globalThis.${flag} = ${on};`);
  writeFileSync(`${file}.tmp`, html);
  renameSync(`${file}.tmp`, file);
}

/**
 * The ordinary rhythm of a review: add a note with Enter and click the next thing at once. The gate
 * drops that click, and must hand the page back, so the click after the gate lapses opens the card.
 */
async function clickInsideTheGate(page, lab) {
  const dir = join(lab.dir, "quick");
  mkdirSync(dir);
  const file = join(dir, "plan.html");
  copyFileSync(fixture, file);
  const { session } = (await cli([file], lab.env)).json();
  await open(page, session.url);
  await page.waitForFunction(() => document.body.dataset.annotate === "1");
  const view = page.frameLocator("#artifact").frameLocator("#page");
  await view.locator("#title").click();
  await page.waitForFunction(() => document.activeElement?.id === "cardText");
  await page.keyboard.type(NOTE);
  const pressing = Date.now();
  await page.keyboard.press("Enter");
  // The gate began at the Enter's keydown, between these two.
  const lapsed = Date.now() + GATE_MS;
  await page.waitForFunction(() => document.getElementById("card").hidden);
  const p1 = view.locator("#p1");
  await p1.click();
  // The page reports this scroll behind the click's target through the same frames, so once the
  // chrome shows it, the chrome has handled the target.
  const y = await p1.evaluate((p) => {
    const win = p.ownerDocument.defaultView;
    win.scrollTo(0, win.scrollY + 7);
    return win.scrollY;
  });
  await page.waitForFunction((expected) => document.body.dataset.scroll === expected, String(y));
  const heard = Date.now() - pressing;
  assert.ok(heard < GATE_MS, `the click was handled ${heard} ms after Enter, outside the gate`);
  assert.equal(
    await page.evaluate(() => document.getElementById("card").hidden),
    true,
    "a click inside the gate opens no card",
  );
  // Nothing fires here; the wait only outlasts the gate.
  await new Promise((resolve) => setTimeout(resolve, lapsed - Date.now()));
  await view.locator("#risks").click();
  await page.waitForFunction(() => document.activeElement?.id === "cardText");
  await page.keyboard.type("Name the owner");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelectorAll(".mark:not(.sent)").length === 2);
  await page.click("#send");
  const polled = (await cli(["poll", file, "--timeout-ms", "10000"], lab.env)).json();
  assert.deepEqual(
    polled.prompts?.map(({ prompt, selector }) => ({ prompt, selector })),
    [
      { prompt: NOTE, selector: "#title" },
      { prompt: "Name the owner", selector: "#risks" },
    ],
    "the click after the gate lapsed was noted, and the agent receives it",
  );
}

/** The agent's end, which closes the card for a reason not the reviewer's, leaves their words in it. */
async function endKeepsTheCard(page, lab) {
  const dir = join(lab.dir, "ending");
  mkdirSync(dir);
  const file = join(dir, "plan.html");
  copyFileSync(fixture, file);
  const { session } = (await cli([file], lab.env)).json();
  await open(page, session.url);
  await page.waitForFunction(() => document.body.dataset.annotate === "1");
  await page.frameLocator("#artifact").frameLocator("#page").locator("#title").click();
  await page.waitForFunction(() => document.activeElement?.id === "cardText");
  await page.keyboard.type(NOTE);
  await cli(["end", file], lab.env);
  await page.waitForFunction(
    () => document.getElementById("noticeText").textContent === "Your agent ended this review.",
  );
  assert.equal(
    await page.evaluate(() =>
      document.getElementById("card").checkVisibility()
        ? document.getElementById("cardText").value
        : null,
    ),
    NOTE,
    "the card the end would have closed still shows the reviewer's words",
  );
}

/**
 * WebKit and Firefox keep a dialog's last choice when Escape closes it, where Chromium clears it: in a
 * review approved once and opened again, Escape in the End dialog approved the page and dropped its notes.
 */
async function escapeChoosesNothing(page, lab) {
  const dir = join(lab.dir, "escape");
  mkdirSync(dir);
  const file = join(dir, "plan.html");
  copyFileSync(fixture, file);
  const { session } = (await cli([file], lab.env)).json();
  await open(page, session.url);
  await page.click("#approve");
  await page.click("#endApprove");
  await page.waitForFunction(() => document.getElementById("notice").dataset.tone === "success");
  await cli([file, "--reopen"], lab.env);
  await page.waitForFunction(() => document.body.dataset.annotate === "1");
  await page.frameLocator("#artifact").frameLocator("#page").locator("#title").click();
  await page.waitForFunction(() => document.activeElement?.id === "cardText");
  await page.keyboard.type(NOTE);
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelectorAll(".mark:not(.sent)").length === 1);
  await pageBack(page);
  await page.click("#end");
  await page.waitForFunction(() => document.getElementById("endDialog").open);
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => !document.getElementById("endDialog").open);
  // Send works only on a review still open with its note, so the note arriving rules the end out.
  await page.click("#send");
  const polled = (await cli(["poll", file, "--timeout-ms", "10000"], lab.env)).json();
  assert.deepEqual([polled.status, polled.prompts?.[0]?.prompt], ["feedback", NOTE]);
}

/**
 * A box that stays on screen, here a sticky header, crosses the top of the window wherever the
 * reviewer is; the reload must restore against the in-flow page, so a banner added above section 30
 * leaves its heading where the reviewer had it.
 */
async function readingPlace(page, lab, engine) {
  const dir = mkdtempSync(join(tmpdir(), "pb-reading-"));
  try {
    const file = join(dir, "docs.html");
    const sections = Array.from(
      { length: 60 },
      (_, i) => `<section id="s${i}"><h2>Section ${i}</h2><p>Body of section ${i}.</p></section>`,
    ).join("");
    const save = (banner) => {
      const html = `<!doctype html><body style="margin:0"><header style="position:sticky;top:0;padding:12px">Docs</header>${banner}<main>${sections}</main></body>`;
      writeFileSync(`${file}.tmp`, html);
      renameSync(`${file}.tmp`, file);
    };
    save("");
    const { session } = (await cli([file], lab.env)).json();
    await open(page, session.url);
    await page.waitForFunction(() => document.body.dataset.revision === "0");
    const heading = page.frameLocator("#artifact").frameLocator("#page").locator("#s30 h2");
    const y = await heading.evaluate((h2) => {
      const win = h2.ownerDocument.defaultView;
      win.scrollTo(0, win.scrollY + h2.getBoundingClientRect().top - 120);
      return win.scrollY;
    });
    // This scroll's own report, not an earlier one, is what the reload restores from.
    await page.waitForFunction((expected) => document.body.dataset.scroll === expected, String(y));
    const before = await heading.evaluate((h2) => h2.getBoundingClientRect().top);
    save('<div style="height:300px">Banner the agent added</div>');
    await page.waitForFunction(() => document.body.dataset.revision === "1");
    const after = await heading.evaluate((h2) => h2.getBoundingClientRect().top);
    assert.ok(
      Math.abs(after - before) <= 2,
      `${engine}: section 30 moved from ${before} px to ${after} px from the top of the window`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Word and Outlook exports carry smart tags such as <st1:place>, which a selector names only
 * escaped: unescaped, the reading place handed back on a save made the page throw before its place
 * and Annotate came back, and a note on one sent the agent a selector no engine accepts.
 */
async function wordPage(page, lab, engine) {
  const dir = mkdtempSync(join(tmpdir(), "pb-word-"));
  try {
    const file = join(dir, "offices.html");
    const save = (title) => {
      const rows = Array.from(
        { length: 120 },
        (_, i) => `<p><st1:place w:st="on">Seattle</st1:place> office, row ${i + 1}.</p>`,
      ).join("");
      writeFileSync(
        `${file}.tmp`,
        `<html xmlns:st1="urn:schemas-microsoft-com:office:smarttags"><head><title>${title}</title></head><body>${rows}</body></html>`,
      );
      renameSync(`${file}.tmp`, file);
    };
    save("Offices");
    const { session } = (await cli([file], lab.env)).json();
    await open(page, session.url);
    await page.waitForFunction(() => document.body.dataset.revision === "0");
    const inPage = page.frameLocator("#artifact").frameLocator("#page");
    // The reading place is the deepest element crossing the top edge: row 45's smart tag.
    const row45 = inPage.locator("p:nth-of-type(45) > st1\\:place");
    const y = await row45.evaluate((tag) => {
      const win = tag.ownerDocument.defaultView;
      win.scrollTo(0, win.scrollY + tag.getBoundingClientRect().top - 2);
      return win.scrollY;
    });
    await page.waitForFunction((expected) => document.body.dataset.scroll === expected, String(y));
    const before = await row45.evaluate((tag) => tag.getBoundingClientRect().top);
    save("Offices, saved");
    await page.waitForFunction(() => document.body.dataset.revision === "1");
    const after = await row45.evaluate((tag) => tag.getBoundingClientRect().top);
    assert.ok(
      Math.abs(after - before) <= 2,
      `${engine}: row 45 moved from ${before} px to ${after} px from the top of the window`,
    );
    await inPage.locator("p:nth-of-type(60) > st1\\:place").click();
    await page.waitForFunction(() => document.activeElement?.id === "cardText");
    await page.keyboard.type(NOTE);
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.querySelectorAll(".mark:not(.sent)").length === 1);
    await page.click("#send");
    const polled = (await cli(["poll", file, "--timeout-ms", "10000"], lab.env)).json();
    assert.equal(polled.prompts[0]?.selector, "p:nth-of-type(60) > st1\\:place");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Every key the fixture reports, as `keydown o`, in the order the page received it. */
function listenForKeys(page) {
  const keys = [];
  page.on("console", (message) => {
    const text = message.text();
    if (text.startsWith("focus-calls key ")) keys.push(text.slice("focus-calls key ".length));
  });
  return keys;
}

/**
 * Returns the key reports once none has arrived for eight polls in a row (about 200 ms), so a console
 * message still in flight is counted before the count is read.
 */
async function keysSettle(keys, what) {
  let last = -1;
  let still = 0;
  await until(
    () => {
      still = keys.length === last ? still + 1 : 0;
      last = keys.length;
      return still >= 8;
    },
    { what, timeoutMs: STEP_MS },
  );
  return keys.length;
}

/** Opens a private copy of the focus fixture as its own review, in the act's page. */
async function openFocusFixture(page, lab, dirName) {
  const dir = join(lab.dir, dirName);
  mkdirSync(dir);
  const file = join(dir, "incident.html");
  copyFileSync(FOCUS_CALLS, file);
  const { session } = (await cli([file], lab.env)).json();
  await open(page, session.url);
  await page.waitForFunction(() => document.body.dataset.annotate === "1");
}

/**
 * The page's own keys, with no note open, reach the console channel: the zero-key checks below are
 * trusted only once this has been seen to report a key in this engine.
 */
async function keysReachThePage(page, lab, engine) {
  await openFocusFixture(page, lab, "keys");
  const keys = listenForKeys(page);
  await page.evaluate(() => document.getElementById("annotate").click());
  await page.waitForFunction(() => document.body.dataset.annotate === "0");
  await page.frameLocator("#artifact").frameLocator("#page").locator("#field").click();
  await page.keyboard.type("ok");
  await until(async () => keys.length >= 4, {
    what: `${engine}: the key channel to report the page's own keys`,
    timeoutMs: STEP_MS,
  });
  assert.deepEqual(keys.slice(0, 4), ["keydown o", "keyup o", "keydown k", "keyup k"], engine);
  return keys.length;
}

/**
 * Keys pressed once a note made by mouse is added reach no element of the page loaded again after it:
 * the noted field keeps its value, and the page has the focus back with nothing in it focused. A card Space might open is
 * not looked for, since the chrome hears nothing from the page for 5 s after the reviewer's Enter.
 */
async function keysAfterAMouseNote(page, lab, engine) {
  await openFocusFixture(page, lab, "mouse-note");
  const keys = listenForKeys(page);
  await page.frameLocator("#artifact").frameLocator("#page").locator("#field").click();
  await page.waitForFunction(() => document.activeElement?.id === "cardText");
  await page.keyboard.insertText(NOTE);
  await page.keyboard.press("Enter");
  const artifact = await pageBack(page);
  await artifact.waitForFunction(() => document.hasFocus());
  const heard = keys.length;
  await page.keyboard.press("Space");
  await page.keyboard.press("x");
  // The page hears x's keyup only once its keydown has been acted on.
  await until(() => keys.slice(heard).includes("keyup x"), {
    what: `${engine}: the page to hear the keys pressed after the note`,
    timeoutMs: STEP_MS,
  });
  assert.deepEqual(
    await artifact.evaluate(() => ({
      field: document.getElementById("field").value,
      focus: document.activeElement.id || document.activeElement.tagName,
    })),
    { field: "", focus: "BODY" },
    `${engine}: keys pressed after a note made by mouse on a field`,
  );
}

/**
 * One fresh review per round: a page that calls focus() every 20 ms, from before the note opens, is out
 * of the wrapper before the note gets the focus, so a word typed the moment it has it lands whole and
 * no key event reaches the page. Returns the key events the page heard.
 */
async function unloadRound(page, lab, engine, round) {
  await openFocusFixture(page, lab, `focus-${round}`);
  const keys = listenForKeys(page);
  const artifact = page.frames().find((frame) => frame.url().includes("/artifact/"));
  await artifact.evaluate(() => (globalThis.calling = true));
  return writeThrough(page, keys, "once", `${engine} round ${round}, a page calling every 20 ms`);
}

/**
 * One fresh review per round: a page that calls focus() once, 300 ms after it loses the focus to the
 * note, hears no key of a word typed through that moment, as one calling every 20 ms does not.
 * Returns the key events the page heard.
 */
async function oneShotRound(page, lab, engine, round) {
  await openFocusFixture(page, lab, `once-${round}`);
  const keys = listenForKeys(page);
  const artifact = page.frames().find((frame) => frame.url().includes("/artifact/"));
  await artifact.evaluate(() => (globalThis.stealOnce = true));
  return writeThrough(page, keys, WORD, `${engine} round ${round}, a page calling once`, 60);
}

/**
 * Points at the focus fixture's first paragraph and types `word` the moment the note has the focus;
 * asserts the page was out with the cover saying why at that moment, the note holds the word and the
 * page heard none of it, then adds the note; returns the key events the page heard.
 */
async function writeThrough(page, keys, word, what, delay = 0) {
  await page.frameLocator("#artifact").frameLocator("#page").locator("#p1").click();
  await page.waitForFunction(() => document.activeElement?.id === "cardText");
  const cover = await page.evaluate(() =>
    document.getElementById("cover").hidden
      ? null
      : document.getElementById("coverText").textContent,
  );
  await page.keyboard.type(word, { delay });
  const text = await page.evaluate(() => document.getElementById("cardText").value);
  const heard = await keysSettle(keys, `${what}: the key reports to settle`);
  console.log(`${what}: key events reaching the page ${heard}`);
  assert.deepEqual(
    { cover, text, keys: keys.slice(0, heard) },
    { cover: UNLOADED_LINE, text: word, keys: [] },
    `${what}: the cover once the note had the focus, the note, and the key events the page heard`,
  );
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelectorAll(".mark:not(.sent)").length === 1);
  await pageBack(page);
  return heard;
}

/**
 * Waits for the page the last note took out to be shown again, which the chrome says by clearing the
 * `data-page` it set at the unload; returns the page's new frame.
 */
async function pageBack(page) {
  await page.waitForFunction(
    () => document.body.dataset.page === undefined && document.getElementById("cover").hidden,
  );
  return page.frames().find((frame) => frame.url().includes("/artifact/"));
}

/**
 * A Markdown review in a tab that prefers `scheme`, read from what paints: the chrome's bar and the
 * page's own ground within a shade of that scheme's paper, and the pin the note draws in the page
 * resolving the same scheme's halo. The page under review hears the preference only through the
 * color-scheme the chrome and its wrapper frame declare.
 */
async function followsScheme(page, lab, scheme) {
  const dir = join(lab.dir, `scheme-${scheme}`);
  mkdirSync(dir);
  const file = join(dir, "plan.md");
  writeFileSync(file, "# Rollout plan\n\nShip the importer behind a flag.\n");
  const { session } = (await cli([file], lab.env)).json();
  await open(page, session.url);
  // Playwright's Firefox drops a context's colorScheme on a load answered with COOP same-origin, as
  // the chrome's is (measured: a plain page keeps it, the same page with the header does not); a
  // reviewer's own preference holds in every tab, so it is set again on the page.
  await page.emulateMedia({ colorScheme: scheme });
  await page.waitForFunction(() => document.body.dataset.annotate === "1");
  const frame = page.frameLocator("#artifact").frameLocator("#page");
  await frame.locator("h1").click();
  await page.waitForFunction(() => document.activeElement?.id === "cardText");
  await page.keyboard.type(NOTE);
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelectorAll(".mark:not(.sent)").length === 1);
  // The page is loaded afresh once the note is done, and read before it paints it has no pin or ground.
  await pageBack(page);
  // The SDK's two hosts sit last in <html>, each resolving its sheet's :host roles.
  const halo = await frame
    .locator("html")
    .evaluate((html) => getComputedStyle(html.lastElementChild).getPropertyValue("--halo").trim());
  const spots = await page.evaluate(() => {
    const id = document.querySelector(".bar-id").getBoundingClientRect();
    const tools = document.querySelector(".bar-tools").getBoundingClientRect();
    const frame = document.getElementById("artifact").getBoundingClientRect();
    return {
      bar: [Math.round((id.right + tools.left) / 2), Math.round((id.top + id.bottom) / 2)],
      ground: [Math.round(frame.left + 24), Math.round(frame.top + 24)],
    };
  });
  const shot = decodePng(await page.screenshot());
  const paper = scheme === "light" ? [255, 255, 255] : [0, 0, 0];
  const seen = {
    bar: contrast(shot.pixel(...spots.bar), paper),
    ground: contrast(shot.pixel(...spots.ground), paper),
  };
  assert.ok(seen.bar < 1.25, `${scheme}: the chrome's bar is ${shot.pixel(...spots.bar)}`);
  assert.ok(seen.ground < 1.25, `${scheme}: the page's ground is ${shot.pixel(...spots.ground)}`);
  // The house's ink in light, its ground in dark (ROLES in src/browser/sdk.js).
  const want = scheme === "light" ? "oklch(0.21 0.012 260)" : "oklch(0.165 0.012 260)";
  assert.equal(halo, want, `${scheme}: the pin's halo`);
  return `${scheme} bar ${seen.bar.toFixed(2)}:1 and ground ${seen.ground.toFixed(2)}:1 from its paper`;
}

/**
 * A fresh copy of the plan with a card opened on `#p1` by keyboard. The
 * reviewer reaches `#p1` from the page, which is what its focus() does with no note open: WebKit's Tab
 * stops at controls only. Nothing is pressed in the chrome first, which would start the gate.
 */
async function keyboardCard(page, lab, dirName) {
  const dir = join(lab.dir, dirName);
  mkdirSync(dir);
  copyFileSync(fixture, join(dir, "plan.html"));
  copyFileSync(new URL("./fixtures/plan.css", import.meta.url), join(dir, "plan.css"));
  const { session } = (await cli([join(dir, "plan.html")], lab.env)).json();
  await open(page, session.url);
  await page.waitForFunction(() => document.body.dataset.annotate === "1");
  await page.frameLocator("#artifact").frameLocator("#page").locator("#title").click();
  await page.waitForFunction(() => document.activeElement?.id === "cardText");
  await page.click("#cardCancel");
  const artifact = await pageBack(page);
  await artifact.evaluate(() => document.getElementById("p1").focus());
  await artifact.waitForFunction(() => document.hasFocus() && document.activeElement.id === "p1");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.activeElement?.id === "cardText");
}

/**
 * A note made by keyboard leaves the page loaded once the card closes holding the focus, and the next
 * Tab moves on from the element the note was on (`init` in src/browser/sdk.js); WebKit lets the page
 * give that element the focus only in the Tab itself.
 */
async function keyboardNoteRefocuses(page, lab, engine) {
  await keyboardCard(page, lab, "refocus");
  await page.keyboard.type("Say which queue");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelectorAll(".mark:not(.sent)").length === 1);
  const artifact = await pageBack(page);
  await artifact.waitForFunction(() => document.hasFocus());
  assert.equal(
    await page.evaluate(() => document.activeElement?.id),
    "artifact",
    `${engine}: the page holds the focus after a note made by keyboard`,
  );
  await page.keyboard.press("Tab");
  // The stop after the noted paragraph is the first header cell of the table under it.
  await artifact.waitForFunction(() => document.activeElement.textContent.trim() === "Step");
}

/**
 * A note made by keyboard and given up, by Escape or by Enter on Cancel, puts the reviewer back where
 * they were too. In Firefox both left the focus on nothing, and the next Tab went to the chrome.
 */
async function cancelledNoteRefocuses(page, lab, engine) {
  for (const way of ["Escape", "Cancel"]) {
    await keyboardCard(page, lab, `cancelled-${way}`);
    await page.keyboard.type("Never mind");
    if (way === "Cancel") await page.focus("#cardCancel");
    await page.keyboard.press(way === "Cancel" ? "Enter" : "Escape");
    const artifact = await pageBack(page);
    assert.equal(
      await page.evaluate(() => document.activeElement?.id),
      "artifact",
      `${engine}: the page holds the focus after ${way} closes a note made by keyboard`,
    );
    await page.keyboard.press("Tab");
    await artifact.waitForFunction(() => document.activeElement.textContent.trim() === "Step");
  }
}

/**
 * The reviewer writes a note, sits idle 6.5 s, and presses Enter: the add is kept, and it rides a
 * connection the tab opened before the idle. Node closes an idle connection after 5 s by default,
 * and WebKit sent the add on one as it closed and lost it (docs/ENGINEERING-NOTES.md). The daemon
 * runs in this process, so the act can see which connection the add arrived on.
 */
async function addAfterAnIdle(page) {
  const lab = isolatedEnv();
  const daemon = await serve({ stateDir: lab.dir });
  const opened = new WeakMap();
  const adds = [];
  daemon.server.on("connection", (socket) => opened.set(socket, performance.now()));
  daemon.server.on("request", (req) => {
    if (req.method === "POST" && req.url.endsWith("/drafts")) adds.push(opened.get(req.socket));
  });
  try {
    const { session } = (await cli([fixture], lab.env)).json();
    await open(page, session.url);
    await page.waitForFunction(() => document.body.dataset.annotate === "1");
    await page.frameLocator("#artifact").frameLocator("#page").locator("#title").click();
    await page.waitForFunction(() => document.activeElement?.id === "cardText");
    await page.keyboard.insertText(NOTE);
    await page.evaluate(() => fetch("/health").then((res) => res.json()));
    const idleFrom = performance.now();
    // The idle is the case itself: past Node's default 5 s keep-alive close and its 1 s buffer.
    await new Promise((resolve) => setTimeout(resolve, 6500));
    await page.keyboard.press("Enter");
    await page.waitForFunction(
      () =>
        document.getElementById("card").hidden &&
        document.querySelectorAll(".mark:not(.sent)").length === 1,
    );
    assert.equal(adds.length, 1, "one add reached the daemon");
    assert.ok(
      adds[0] < idleFrom,
      `the add rode a connection opened ${Math.round(adds[0] - idleFrom)} ms after the idle began, so the server had closed the tab's idle ones`,
    );
  } finally {
    await daemon.close();
    rmSync(lab.dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
}

/**
 * The chrome's code face is still loading when the browser goes offline, and fails: the review stays
 * on screen and says the browser is offline, never the browser's error page a reload would bring,
 * and back online the chrome reloads for the face, in WebKit too, which fires no `loadingerror`.
 */
async function faceRefusedOffline(page, lab) {
  const held = [];
  await page.route("**/house/fonts/ibm-plex-mono/**", (route) =>
    held.length === 0 ? held.push(route) : route.continue(),
  );
  const { session } = (await cli([fixture], lab.env)).json();
  await open(page, session.url);
  await until(() => held.length === 1, { what: "the chrome's first code face to be held" });
  await page.context().setOffline(true);
  await held[0].abort("internetdisconnected");
  await page.waitForFunction(() =>
    /offline/.test(document.getElementById("noticeText").textContent),
  );
  assert.deepEqual(
    await page.evaluate(() => ({
      path: location.pathname.split("/")[1],
      file: document.getElementById("fileName").textContent,
      navigation: performance.getEntriesByType("navigation")[0].type,
    })),
    { path: "session", file: "plan.html", navigation: "navigate" },
  );
  await page.context().setOffline(false);
  await page.waitForFunction(
    () =>
      performance.getEntriesByType("navigation")[0]?.type === "reload" &&
      document.body?.dataset.ready === "1" &&
      document.getElementById("noticeText").textContent === "",
  );
}

const requested = process.argv.slice(2);
const unknown = requested.filter((engine) => !(engine in ENGINES));
if (unknown.length) {
  console.error(`unknown engine ${unknown.join(", ")}; known: ${Object.keys(ENGINES).join(", ")}`);
  process.exit(2);
}
let failed = false;
for (const engine of requested.length ? requested : Object.keys(ENGINES)) {
  // One line per engine, always, which the workflow lifts into the job summary.
  const verdict = await smoke(engine).catch((error) => {
    failed = true;
    return `${error.named ?? engine} FAILED${error.step ? ` in ${error.step}` : ""}: ${error.stack ?? error}`;
  });
  console.log(`engine smoke: ${verdict}`);
}
process.exit(failed ? 1 : 0);
