// The frame between the chrome and the page under review, and the one witness the chrome trusts
// about the reviewer's gestures. It is served under the loopback name the chrome is not, so it is
// another origin, and a click or key in the chrome never activates it while one in the page always
// does (HTML's activation notification reaches a document's ancestors and its same-origin descendants
// only).
// Everything the page posts reaches the chrome through here, stamped with this frame's own
// `navigator.userActivation`, which the page can neither read nor forge. docs/THREAT-MODEL.md
// names what that check still allows.
const chromeOrigin = `http://${location.hostname === "localhost" ? "127.0.0.1" : "localhost"}:${location.port}`;
const BLANK = "about:blank";
let page = /** @type {HTMLIFrameElement | null} */ (null);
const toChrome = (message) => parent.postMessage(message, chromeOrigin);
// The page under review fills this frame edge to edge, so its coordinates are the chrome frame's.
// Set here rather than in a sheet: one connect fewer for Windows to refuse, and a refused load of this
// script is one the chrome already asks for again (docs/ENGINEERING-NOTES.md).
const FILL = { display: "block", width: "100%", height: "100%", margin: "0", border: "0" };
for (const element of [document.documentElement, document.body])
  Object.assign(element.style, FILL, { overflow: "hidden" });

window.addEventListener("message", (event) => {
  if (event.source === parent && event.origin === chromeOrigin) {
    if (event.data?.type === "show") show(event.data.url);
    else if (event.data?.type === "unload") unload(event.data.n);
    else page?.contentWindow?.postMessage(event.data, "*");
  } else if (event.source === window && event.data?.type === "loaded") {
    toChrome({ type: "loaded" });
  } else if (page && event.source === page.contentWindow) {
    toChrome({
      type: "page",
      active: navigator.userActivation?.isActive === true,
      message: event.data,
    });
  }
});

let asked = "";

/** Shows the page at `url`, making the frame the first time. */
function show(url) {
  asked = url;
  if (page) {
    page.src = url;
    return;
  }
  page = document.createElement("iframe");
  page.id = "page";
  page.title = "The page under review";
  page.setAttribute("sandbox", "allow-scripts allow-forms allow-popups");
  page.referrerPolicy = "no-referrer";
  Object.assign(page.style, FILL);
  page.src = url;
  // The chrome cannot see the page's loads through this frame, and a load the page did not
  // announce itself in is how it learns the page strayed. The load goes out through this window's
  // own message queue, behind the page's announcement already in it: WebKit fires the frame's load
  // event first, and the chrome showed every page twice (docs/ENGINEERING-NOTES.md).
  page.addEventListener("load", () => {
    // A page loaded in place of one unloaded for a note does not inherit the focus the chrome handed
    // this frame for it, so it is given that focus here, and the reviewer's next key reaches it. The
    // frame element is focused afresh, since WebKit ignores a focus() on the page's window from here
    // and a focus() on the element already focused does nothing.
    if (page && document.hasFocus()) {
      page.blur();
      page.focus();
    }
    // The blank page standing in for one unloaded for a note is no load to judge. Told late, it read as
    // the page's own failed load once the note was done, so the page was shown twice and forgot the note.
    if (asked !== BLANK) postMessage({ type: "loaded" }, location.origin);
  });
  document.body.append(page);
}

/**
 * Takes the page out of this document at once, where it can hold no focus and hear no key, and shows
 * about:blank in its place until the chrome shows the page again; navigating the frame instead leaves
 * the page able to take the focus until about:blank commits. The answer names the request it answers.
 */
function unload(n) {
  page?.remove();
  page = null;
  show(BLANK);
  toChrome({ type: "unloaded", n });
}

// Focus the chrome hands this frame belongs to the page inside it, as it did when the chrome framed
// the page directly; focus already in the page is left where it is.
window.addEventListener("focus", () => {
  if (page && document.activeElement !== page) page.focus();
});

toChrome({ type: "wrapper" });
