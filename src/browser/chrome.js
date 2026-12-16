// The chrome page: bootstraps the session, hosts the sandboxed artifact, keeps the notes margin,
// and stays on the server's event stream so the page, the agent's presence and the end of the
// review are never something the reviewer has to discover by trying an action that no longer works.
const key = location.pathname.split("/").pop();
const token = location.hash.slice(1);
const frame = /** @type {HTMLIFrameElement} */ (document.getElementById("artifact"));
const marks = document.getElementById("marks");
const marginBody = document.getElementById("marginBody");
const statusLine = document.getElementById("status");
const outsideLine = document.getElementById("outside");
const textSize = document.getElementById("textSize");
const notice = document.getElementById("notice");
const noticeText = document.getElementById("noticeText");
const takeOverButton = /** @type {HTMLButtonElement} */ (document.getElementById("takeOver"));
const cover = document.getElementById("cover");
const coverText = document.getElementById("coverText");
const backButton = /** @type {HTMLButtonElement} */ (document.getElementById("back"));
const sendButton = /** @type {HTMLButtonElement} */ (document.getElementById("send"));
const annotateSwitch = /** @type {HTMLInputElement} */ (document.getElementById("annotate"));
const endButton = /** @type {HTMLButtonElement} */ (document.getElementById("end"));
const endMore = /** @type {HTMLButtonElement} */ (document.getElementById("endMore"));
const endDialog = /** @type {HTMLDialogElement} */ (document.getElementById("endDialog"));
const endGo = document.getElementById("endGo");
const endDiscard = /** @type {HTMLButtonElement} */ (document.getElementById("endDiscard"));
const endApprove = /** @type {HTMLButtonElement} */ (document.getElementById("endApprove"));
const changedLine = document.getElementById("changed");
const changesBox = document.getElementById("changes");
let changeAt = -1;
const approveButton = /** @type {HTMLButtonElement} */ (document.getElementById("approve"));
const unsentLine = document.getElementById("unsent");
const answersLine = document.getElementById("answers");
const questionLink = /** @type {HTMLButtonElement} */ (document.getElementById("questionLink"));
const approveReasonLine = document.getElementById("approveReason");
const presencePill = document.getElementById("presence");
const presenceText = document.getElementById("presenceText");
const presenceWhy = document.getElementById("presenceWhy");
const card = /** @type {HTMLFormElement} */ (document.getElementById("card"));
const cardTarget = document.getElementById("cardTarget");
const cardText = /** @type {HTMLTextAreaElement} */ (document.getElementById("cardText"));
const cardCancel = /** @type {HTMLButtonElement} */ (document.getElementById("cardCancel"));
const cardAdd = /** @type {HTMLButtonElement} */ (document.getElementById("cardAdd"));
const cardReason = document.getElementById("cardReason");
const presenceSince = document.getElementById("presenceSince");

// Every label is read by a reviewer mid-review, so the resting state between two polls
// is "away", never a negative: it is the normal state, and Send works the same in it.
const PRESENCE = {
  waiting: [
    "Agent away",
    "Your agent is not checking for notes right now. Send still works: notes wait here and go out the next time it checks.",
  ],
  listening: ["Agent listening", "Your agent is connected and waiting for your notes."],
  working: [
    "Agent working",
    "Your agent took your last notes and is working on them. New notes queue for its next check.",
  ],
  // The notice beside the notes says what happens next, which differs between these two.
  lost: ["Not connected", "This page cannot reach its review right now."],
  gone: ["Disconnected", "This page's link to its review no longer works."],
};

let nonce = "";
// Annotate starts on: pointing is what this page is for, and a target the page proposes is still
// heard only after the reviewer's own gesture in it (`gesture` below), never on its own. `annotate`
// is what is in force; `wantAnnotate` is the reviewer's choice, which comes back when a gone file
// returns or an ended review is reopened.
let annotate = true;
let wantAnnotate = true;
let chat = [];
let session = null;
let revision = 0;
let shownRevision = -1;
/** The revision whose page has arrived, or -1 while one is on its way: what the reviewer can have read. */
let arrivedRevision = -1;
/** The nonce of the page being replaced, whose last words say nothing about the one on its way. */
let replacedNonce = "";
/** The revision on screen when the reviewer was asked for a verdict, which is what an approval covers. */
let askedRevision = -1;
let shownUrl = "";
let presence = { state: "waiting" };
let ended = null;
let fileGone = false;
// The frame's page announced itself as the one under review; one that loads without doing so is a
// link the reviewer followed or a missing page the server answered for, and the frame has strayed.
let announced = false;
let strayed = false;
// The first load after a show that comes back unannounced is shown once more before it counts as a
// stray: Windows refuses some of Chrome's new loopback connects, and a refused document or SDK load
// looks exactly like a page that went elsewhere (docs/ENGINEERING-NOTES.md).
let firstLoad = false;
let shownAgain = false;
// The pins the page was last sent, as JSON.
let shownPins = "";
// Every note takes the page under review out of the wrapper before it gets the focus (`intoNote`).
// `unloaded` says the frame holds about:blank until the open note is done, `out` that the wrapper has
// said so, and `unloads` numbers the requests, so an answer to an earlier one releases no later note.
let unloaded = false;
let out = false;
let unloads = 0;
// The note field waiting for the page to be out, which gets the focus once it is.
let taken = /** @type {HTMLElement | null} */ (null);
let current = true;
let liveReload = true;
// Live only once a health answer proves the server holds this page's token (`health`), since `api`
// sends the token only while live.
let connection = "lost";
// Lost because the server refused the stream for too many open (4429), not because nothing answered.
let crowded = false;
// Whether this stream's hello is in: a server that evicted the review opens the stream and only
// then refuses it with 4404, so an open alone does not say the review is there.
let following = false;
let editing = false;
let deferredReload = false;
// The ids of the notes a send has in flight: Send stays shut until the stream reports them sent,
// a hello no longer lists them as drafts, or the send fails.
let sending = /** @type {string[] | null} */ (null);
let lastScroll = null;
let workingTimer = null;
let stream = null;
let retaking = false;
let problem = null;
// Why the note in the card was not added, said on the card itself.
let cardProblem = null;
let marksDirty = true;
// Named by the first proven health answer; a notice drawn before one says "the command".
let appName = "the command";
// The reviewer's unsent notes, as the server holds them: every change goes through it first.
let pending = [];
// How many times the stream has set `pending`, so a change's own answer can tell it is stale.
let draftsHeard = 0;
// The note last shown from the margin or its pin, by number; the draft being edited in place;
// and the notes whose pin found nothing on the page to stand on.
let shownNote = 0;
let editingNote = null;
let missingPins = new Set();
/**
 * Where the page last said each pin stands, by note number, in the page's own coordinates. A hint
 * from the page under review: a page that lies can only misplace a note or a line on screen.
 * @type {Map<number, { x: number, y: number, w: number, h: number }>}
 */
let pinsAt = new Map();
/** @type {{ after?: number, x?: number, y?: number } | null} */
let composeAt = null;
// An input method's own Enter picks a candidate and its Escape drops one, so neither is the reviewer's
// word on the note. WebKit ends the composition before it sends that key, which then carries only 229.
const composes = (event) => event.isComposing || event.keyCode === 229;
const SEND_KEY = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘Enter" : "Ctrl+Enter";

// Every call ends, one way or the other, within this: a request the browser queues behind other
// connections, or a server that took it and never answered, must not leave the card or Send waiting.
const API_DEADLINE_MS = 10_000;
const api = (method, path, body) => {
  // The token goes only to the server this page proved holds it; a lost connection may mean the
  // port now belongs to something else.
  if (connection !== "live") return Promise.reject(new Error("not connected"));
  return fetch(path, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(API_DEADLINE_MS),
  })
    .catch((error) => {
      throw new Error(
        error.name === "TimeoutError"
          ? `the review server did not answer within ${API_DEADLINE_MS / 1000} seconds`
          : "the review server did not answer",
      );
    })
    .then(async (res) => {
      const json = await res.json().catch(() => ({}));
      if (!res.ok)
        throw Object.assign(new Error(json.error ?? `the review server answered ${res.status}`), {
          answered: true,
        });
      return json;
    });
};

/**
 * What answers on this page's port, with `proven` saying whether it holds this page's token; a throw
 * when nothing answers. It proves it by keying a fresh challenge with the token, which never leaves.
 */
async function health() {
  const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  const challenge = hex(crypto.getRandomValues(new Uint8Array(16)));
  const res = await fetch(`/health?challenge=${challenge}`);
  const answer = await res.json().catch(() => ({}));
  const secret = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(token),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const proof = await crypto.subtle.sign("HMAC", secret, new TextEncoder().encode(challenge));
  return { ...answer, proven: res.ok && answer.proof === hex(new Uint8Array(proof)) };
}

const pause = (failures) =>
  new Promise((resolve) => setTimeout(resolve, Math.min(500 * failures, 5000)));

/** Resolves once the reviewer can see this tab. */
const seen = () =>
  new Promise((resolve) => {
    const check = () => {
      if (document.visibilityState !== "visible") return;
      document.removeEventListener("visibilitychange", check);
      resolve(undefined);
    };
    document.addEventListener("visibilitychange", check);
    check();
  });

async function boot() {
  let app;
  for (let failures = 1; !session; failures += 1) {
    try {
      app = await health();
      if (!app.proven) throw Object.assign(new Error("unproven"), { answered: true });
      connection = "live";
      session = await api("GET", `/api/${key}/session`);
    } catch (error) {
      // Only an answer says the link is spent. A load nothing answered is a daemon between an
      // idle-out and the agent's next command, or one connect Windows refused
      // (docs/ENGINEERING-NOTES.md); the review is still there, so the page waits for it, and the
      // bar and Send say it is not connected rather than offering what cannot work yet.
      if (error.answered) return spent();
      connection = "lost";
      renderPresence();
      setText(sendButton, "Not connected");
      setText(
        statusLine,
        navigator.onLine
          ? "Not connected. This page opens the review when your agent next runs its command."
          : "Not connected. This browser is offline, and this page opens the review once it is back online.",
      );
      await pause(failures);
    }
  }
  appName = app.app;
  document.getElementById("appName").textContent = appName;
  document.title = `${session.fileName} · ${app.app}`;
  document.getElementById("fileName").textContent = session.fileName;
  sync(session);
  render();
  listen();
  startHeartbeat(typeof app.idleMs === "number" ? app.idleMs : 1_800_000);
}

/** Block digests from the page or the review, kept only as the integers they must be. */
function digests(raw) {
  return Array.isArray(raw)
    ? raw.filter((digest) => Number.isInteger(digest) && digest >= 0 && digest <= 0xffffffff)
    : [];
}

/** Adopts the state the server just described, reloading the page under review if it moved on. */
function sync(state) {
  revision = state.revision;
  // A later open with another --root moves the page's own address, so a tab promoted back follows it,
  // and changes which of the page's files the review serves.
  session.artifactUrl = state.artifactUrl;
  tellOutside(state.outside);
  presence = state.presence;
  ended = state.ended;
  baseline = digests(state.baseline);
  // The sent notes come with every hello, so a reply that landed while this page was away shows.
  chat = state.chat;
  pending = state.drafts;
  // A hello can land mid-send, before the server has the send, and still lists its notes.
  if (sending && !pending.some((draft) => sending.includes(draft.id))) sending = null;
  draftsHeard += 1;
  marksDirty = true;
  // A gone file has no page to load; the last one shown stays up under the notice.
  fileGone = state.gone === true;
  // A daemon restarted, or a watcher started again, follows the file afresh.
  liveReload = state.liveReload !== false;
  followAnnotate();
  if (!fileGone && (revision !== shownRevision || session.artifactUrl !== shownUrl)) show();
}

/** Shows the page under review afresh, with its own one chance to be shown again (`pageLoaded`). */
function show() {
  shownAgain = false;
  showPage();
}

/** Whether a reload waits for a note being typed or edited, or for the page unloaded for one. */
function holdsReload() {
  return editing || unloaded;
}
// A reload while the review does not answer lands on the browser's error page, and one before the
// hello on a review evicted meanwhile lands on the server's 404, so it waits for the hello as well.
globalThis.recover?.hold(() => holdsReload() || editingNote !== null || !following);

function showPage() {
  if (holdsReload()) {
    // A half-typed note is worth more than three seconds of freshness, and a page unloaded for a note
    // stays out until it is done; the reload lands when the note or edit closes.
    deferredReload = true;
    return;
  }
  deferredReload = false;
  shownRevision = revision;
  // Nothing has been read of a page on its way, and a dialog open over the old one asked about that.
  arrivedRevision = -1;
  askedRevision = -1;
  replacedNonce = nonce;
  shownUrl = session.artifactUrl;
  firstLoad = true;
  // Absolute: the wrapper is served under the other loopback name, and the page under this one.
  showing = new URL(`${shownUrl}?r=${revision}`, location.href).href;
  if (wrapperReady) frame.contentWindow.postMessage({ type: "show", url: showing }, wrapperOrigin);
  // A page caught up with the file can take notes again, in a tab another took over too.
  followAnnotate();
}

// The wrapper frame loads once with this page and is never navigated; the page under review is
// shown inside it, and an address asked for before the wrapper listens is sent when it does.
let wrapperReady = false;
let showing = "";
const wrapperOrigin = `http://${location.hostname === "localhost" ? "127.0.0.1" : "localhost"}:${location.port}`;

/**
 * Reads the stream until it ends, then reconnects for as long as nothing answers: a daemon that
 * idled out or was stopped comes back on the same port with the same token at the agent's next
 * command, and this page picks the review up again. Something that answers and cannot prove it
 * holds the token, or refuses it, means this page's link is spent, and it stops trying.
 */
async function listen() {
  let failures = 0;
  for (;;) {
    let code = 0;
    try {
      if (!(await health()).proven) break;
      code = await follow(() => {
        failures = 0;
        connection = "live";
        // Any stream that opens takes the review over, so a Take over pressed while none was open,
        // with nothing to close, is done here, not left to swallow the next ordinary close.
        retaking = false;
        crowded = false;
        // Published for the same reason as ready: `connection` reads live from the health check on, a
        // stream connect Windows refuses is lost for a pause then retried, and the hello rebuilds the
        // margin the page loaded with, so only this, called once the hello is applied, says the page
        // follows its review with the review's own state in (docs/ENGINEERING-NOTES.md).
        following = true;
        document.body.dataset.stream = "open";
        // A failure the lost connection caused is over once it is back.
        problem = null;
        cardProblem = null;
        render();
      });
      following = false;
      delete document.body.dataset.stream;
    } catch {
      // Nothing answered the health check: the daemon is down or restarting.
    }
    // The server's own refusals after the handshake (`eventStream` in server.js): the token or the
    // review no longer holds, so this page's link is spent.
    if (code === 4401 || code === 4404) break;
    if (retaking) {
      // Not live again until the next proven answer.
      retaking = false;
      connection = "lost";
      continue;
    }
    failures += 1;
    connection = "lost";
    crowded = code === 4429;
    render();
    await pause(failures);
    // Every try touches the daemon, so a tab crowded out tries only while the reviewer can see it:
    // a hidden one kept the daemon from ever idling out.
    if (crowded) await seen();
  }
  spent();
}

/** This page's link is spent: nothing can be added or sent from it again, and it says so once. */
function spent() {
  connection = "gone";
  followAnnotate();
  render();
}

/**
 * Follows the event stream until it closes, and answers with the code it closed with. The page is
 * following once the hello the server sends first is applied, not when the stream opens: until then
 * what it last heard of the review, the agent's presence among it, predates the reconnect.
 */
function follow(opened) {
  return new Promise((resolve) => {
    // The token rides as an offered subprotocol, since a WebSocket can carry no header.
    stream = new WebSocket(`ws://${location.host}/api/${key}/events`, [
      "events",
      `bearer.${token}`,
    ]);
    // Followed from its hello, not its open: the server takes the handshake before it refuses a
    // stream for too many (4429), and counting that open reset the backoff to 500 ms every time.
    stream.addEventListener("message", (event) => {
      const data = JSON.parse(event.data);
      apply(data);
      if (data.type === "hello") opened();
    });
    stream.addEventListener("close", (event) => resolve(event.code));
  });
}

// The daemon idles out on inactivity, so a tab keeps it alive only while the reviewer is actually on
// it: a heartbeat runs while the tab is visible and stops while it is hidden. An open tab left and
// walked away from therefore stops holding the process, rather than pinning it open for good, and the
// review is not lost - unsent notes live on the server and the tab resyncs when it comes back.
let heartbeat = null;
function beat() {
  fetch("/health").catch(() => {});
}
function startHeartbeat(idleMs) {
  clearInterval(heartbeat);
  const everyMs = Math.max(500, Math.floor(idleMs / 3));
  const tick = () => document.visibilityState === "visible" && beat();
  heartbeat = setInterval(tick, everyMs);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") beat();
  });
}

function apply(event) {
  if (event.type === "hello" || event.type === "current") {
    current = true;
    sync(event);
  } else if (event.type === "superseded") {
    current = false;
    letCardGo();
    followAnnotate();
  } else if (event.type === "reload") {
    tellOutside(event.outside);
    // A reload means the file is there to read, including one that came back after it was gone.
    fileGone = false;
    revision = event.revision;
    followAnnotate();
    // An approved review hears here that the file is no longer what was approved.
    if (event.ended) ended = event.ended;
    if (current) show();
  } else if (event.type === "rerooted") {
    session.artifactUrl = event.artifactUrl;
    tellOutside(event.outside);
    if (current) show();
  } else if (event.type === "gone") {
    fileGone = true;
    followAnnotate();
  } else if (event.type === "presence") {
    presence = { state: event.state, since: event.since };
  } else if (event.type === "ended") {
    ended = event;
    marksDirty = true;
    followAnnotate();
  } else if (event.type === "reopened") {
    ended = null;
    marksDirty = true;
    followAnnotate();
  } else if (event.type === "reload-off") {
    liveReload = false;
  } else if (event.type === "drafts") {
    pending = event.drafts;
    draftsHeard += 1;
    // The notes a send moved arrive here, and so does the end of "Sending…".
    if (event.sent) {
      baseline = digests(event.baseline);
      post({ type: "baseline", baseline });
      chat.push(...event.sent);
      sending = null;
      // The server may have refused the note in the card for want of the room this has made.
      cardProblem = null;
    }
    marksDirty = true;
  } else if (event.type === "reply") {
    const note = chat.find((entry) => entry.uid === event.uid);
    if (note) note.reply = event.reply;
    marksDirty = true;
  }
  render();
  // A question waits on the reviewer, so its Answer is brought into view, with the question
  // above it; any other reply stays put.
  if (event.type === "reply" && event.reply.status === "question")
    marks
      .querySelector(`[data-uid="${event.uid}"] .mark-answer`)
      ?.scrollIntoView({ block: "nearest" });
}

/**
 * Asks the server to change the unsent notes, or says why it was refused. The answer's list is
 * adopted only if the stream said nothing about the drafts meanwhile: a later event is newer than
 * it, and an earlier one is followed by this change's own. Ignoring every answer let the send key
 * find no note to send while the stream lagged; adopting every one could put a sent note back.
 */
async function changeDrafts(what, method, path, body) {
  problem = null;
  const heard = draftsHeard;
  try {
    const { drafts } = await api(method, path, body);
    if (draftsHeard === heard) pending = drafts;
    return true;
  } catch (error) {
    problem = `Could not ${what}: ${error.message}`;
    return false;
  } finally {
    notesChanged();
  }
}

/** Every state change lands here; the notes list is rebuilt only when the notes changed. */
function render() {
  if (marksDirty) renderMarks();
  globalThis.recover?.release();
  renderPresence();
  renderNotice();
  renderCover();
  const working = presence.state === "working" && !ended;
  const offline = connection !== "live";
  // Notes the agent's own end left behind stay sendable: they queue for its next check,
  // which is worth more than a tidy disabled button and a queue nobody can do anything with.
  // So do notes written while the agent works: the server queues them behind its batch.
  const count = pending.length;
  const asking = chat.some((entry) => unanswered(entry));
  const replied = chat.length > 0 && chat.every((entry) => entry.reply);
  // An event or the POST's own answer can land mid-send while the notes still list as unsent;
  // Send must not offer them again in that gap.
  sendButton.disabled = sending !== null || count === 0 || fileGone || offline;
  // Lost, Send is shut but keeps its label, since it opens again on reconnect. Spent, it never
  // will, so it says where the notes go instead of offering an action this page cannot take.
  sendButton.textContent = sending
    ? "Sending…"
    : fileGone
      ? "File is gone"
      : connection === "gone"
        ? "Notes wait for a fresh page"
        : count === 0
          ? ended
            ? "Review ended"
            : "Send to agent"
          : `Send ${unsentWords()}${ended ? " anyway" : ""}`;
  annotateSwitch.disabled = annotateRuledOut();
  // Offline, Add waits rather than failing: the words stay in the card, and so does the reason.
  cardAdd.disabled = offline;
  // So do the margin's changes to a note: each is a call to the review, as Send is.
  const changes = /** @type {NodeListOf<HTMLButtonElement>} */ (
    marks.querySelectorAll(".mark-edit, .mark-remove, .mark-editor [type=submit]")
  );
  for (const button of changes) button.disabled = offline;
  renderReason();
  // Ending is a call to the review, so it waits for the connection as Send does.
  endButton.disabled = ended !== null || fileGone || offline;
  endMore.disabled = endButton.disabled;
  // Approve is offered once there is something to pass and nothing unsent to contradict it.
  // Approve keeps its place beside Send while the review is open, and says what holds it shut.
  approveButton.hidden = ended !== null || fileGone;
  // A verdict over an unsent note, an unanswered question or a change still being made would
  // contradict them.
  approveButton.disabled = offline || count > 0 || asking || working || sending !== null;
  setText(approveReasonLine, ended || fileGone ? "" : approveWaits(working));
  setText(unsentLine, ended || count === 0 ? "" : `${unsentWords()} not sent`);
  setText(answersLine, answerWords());
  const questions = numbered((entry, sent) => sent && unanswered(entry));
  questionLink.hidden = ended !== null || questions.length === 0;
  setText(
    questionLink,
    `${questions.length} ${questions.length === 1 ? "question" : "questions"} for you`,
  );
  // A failure the reviewer needs to see outlives the render that would otherwise write over it.
  keyed(
    statusLine,
    problem
      ? problem
      : fileGone
        ? count === 0
          ? // The notice above and Send's own label already say it; a third line would only repeat it.
            ""
          : `${count} ${count === 1 ? "note stays" : "notes stay"} here, and Send opens again if the file comes back.`
        : ended
          ? composing && deferredReload
            ? "The file changed. This page updates as soon as you finish this note."
            : count === 0
              ? composing
                ? // A card the end left open says on itself what Add does now.
                  ""
                : "Nothing more can be sent from this page."
              : `${count} ${count === 1 ? "note was" : "notes were"} never sent. Send queues ${count === 1 ? "it" : "them"} for the agent's next check.`
          : offline
            ? // The notice above says what happens next; a second line would only repeat it.
              ""
            : strayed && count === 0
              ? "Go back to the page under review to point at it again."
              : deferredReload
                ? "The file changed. This page updates as soon as you finish this note."
                : asking
                  ? "Your agent asked you a question. Answer it on its note, then send."
                  : replied && count === 0
                    ? "Your agent has answered every note."
                    : working && count === 0
                      ? "Your agent is working on your last notes. Anything you send now waits for its next check."
                      : chat.length === 0 && count === 0
                        ? annotate
                          ? `Click or select anything on the page to note it, or Tab to it and press Enter. H jumps to the next heading, A turns Annotate off, ${SEND_KEY} sends.${keysShared ? " In this browser, a click in the page is heard only 5 seconds after your last key outside it." : ""}`
                          : annotateRuledOut()
                            ? // Only a tab another took over gets here: a gone file, an end and a spent link are said above.
                              "The file changed since this page loaded. Take over here to point at it as it is now."
                            : "Turn on Annotate, or press A, to point at the page."
                        : count === 0
                          ? "Every note has been sent."
                          : `${count} ${count === 1 ? "note" : "notes"} ready to send. ${SEND_KEY} sends.`,
  );
  // The page that would move is out while a note is written, or not the review's.
  for (const id of ["changePrev", "changeNext"])
    /** @type {HTMLButtonElement} */ (document.getElementById(id)).disabled = unloaded || strayed;
  const unready = verdictWaits();
  if (unready && !approveButton.hidden && !approveButton.disabled) {
    approveButton.disabled = true;
    setText(approveReasonLine, unready);
  }
}

/** Why a verdict would not be on what the reviewer has read and said, where the notes allow one. */
function verdictWaits() {
  if (composing || editingNote) return "Approve opens once you finish the note you are writing.";
  if (strayed) return "Approve opens once you go back to the page under review.";
  if (!current && revision !== shownRevision)
    return "Approve opens once you take over here, since the file changed.";
  if (arrivedRevision === -1) return "Approve opens once the page has loaded.";
  return "";
}

// Rebuilt only on a change to the notes, and scrolled to the end only when one was added:
// a presence flip or a reload must not yank a reviewer who scrolled up to reread a note.
function renderMarks() {
  marksDirty = false;
  // A rebuild must not take the words, the caret or the focus out of a note being edited.
  const box = /** @type {HTMLTextAreaElement | null} */ (marks.querySelector(".mark-edit-text"));
  const caret = box && document.activeElement === box && [box.selectionStart, box.selectionEnd];
  if (editingNote && !pending.some((entry) => entry.id === editingNote.id)) {
    problem = "That note was sent or removed in another tab before your edit was saved.";
    editingNote = null;
  }
  const notes = allNotes();
  const refocus = focusedInMarks();
  const built = notes.map(({ entry, sent }, index) => mark(entry, sent, index + 1));
  // The note being written keeps its item, and its field the focus, through the rebuild.
  const holder = card.closest("#marks > .composer");
  if (holder) {
    for (const li of [...marks.children]) if (li !== holder) li.remove();
    marks.append(...built);
  } else marks.replaceChildren(...built);
  refocus?.();
  if (shownNote > notes.length) shownNote = 0;
  levelNotes();
  const editor = /** @type {HTMLTextAreaElement | null} */ (marks.querySelector(".mark-edit-text"));
  if (editor && caret) {
    editor.focus();
    editor.setSelectionRange(caret[0], caret[1]);
  }
  // The page finds each note's element again for every set of pins, so only a set that differs is sent.
  const pins = pinData();
  if (JSON.stringify(pins) === shownPins) return;
  shownPins = JSON.stringify(pins);
  post({ type: "pins", pins });
}

/**
 * Puts the focus back once the list is rebuilt: a reply landing or a note removed must not drop a
 * keyboard reviewer to the top of the page. It returns to the same button of the same note; where that
 * button is gone, to the number of the note now in its place, never to the next note's Remove.
 */
function focusedInMarks() {
  const button = document.activeElement?.closest("#marks button");
  // The card's own buttons stay where they are through any rebuild.
  if (!button || card.contains(button)) return null;
  const li = /** @type {HTMLElement} */ (button.closest(".mark"));
  const { uid, id } = li.dataset;
  const index = [...marks.children].indexOf(li);
  const at = [...li.querySelectorAll("button")].indexOf(/** @type {HTMLButtonElement} */ (button));
  const editing = li.classList.contains("editing");
  return () => {
    const same = marks.querySelector(uid ? `[data-uid="${uid}"]` : `[data-id="${id}"]`);
    const held = same?.classList.contains("editing") === editing && same.querySelectorAll("button");
    const stand = same ?? marks.children[Math.min(index, marks.children.length - 1)];
    const to = (held && held[at]) || stand?.querySelector(".mark-target") || annotateSwitch;
    /** @type {HTMLElement} */ (to).focus({ preventScroll: true });
  };
}

/** Every note in the margin's order, which is the order the pins are numbered in. */
function allNotes() {
  return [
    ...chat.map((entry) => ({ entry, sent: true })),
    ...pending.map((entry) => ({ entry, sent: false })),
  ];
}

const noteState = (entry, sent) => (sent ? (entry.reply?.status ?? "sent") : "queued");

/**
 * What the artifact needs to draw a pin: a number, a state, and the anchor the page itself proposed.
 * Never the instruction or the agent's reply: the page under review reads every message it is sent.
 */
function pinData() {
  return allNotes().map(({ entry, sent }, index) => ({
    n: index + 1,
    state: noteState(entry, sent),
    selector: entry.selector,
    tag: entry.tag,
    text: entry.text,
    ...(entry.target && { target: entry.target }),
  }));
}

/** A margin note's way back to the page: its pin is highlighted and its target scrolled into view. */
function revealNote(n) {
  shownNote = n;
  markShown();
  post({ type: "reveal", n });
}

/** A pin's way back to the margin: its note is brought into view and takes the focus. */
function focusNote(n) {
  const li = noteItem(n);
  if (!li) return;
  shownNote = n;
  markShown();
  li.scrollIntoView({ block: "nearest" });
  /** @type {HTMLElement} */ (li.querySelector(".mark-target")).focus({ preventScroll: true });
}

function markShown() {
  for (const li of marks.querySelectorAll(":scope > .mark:not(.composer)")) {
    li.classList.toggle("shown", Number(/** @type {HTMLElement} */ (li).dataset.n) === shownNote);
    folded(li);
  }
  drawLeaders();
}

// Beside the page the margin is its proof's margin: each note hangs level with its pin. Under the
// page, on a narrow window, it is a list again.
const besideThePage = matchMedia("(min-width: 1024px)");
const leaders = /** @type {SVGSVGElement} */ (
  /** @type {unknown} */ (document.getElementById("leaders"))
);
const openLine = /** @type {SVGSVGElement} */ (
  /** @type {unknown} */ (document.getElementById("openLine"))
);
const SVG = "http://www.w3.org/2000/svg";

/** The page's top edge on screen, in the chrome's coordinates: a pin's y on the page plus this, less the page's scroll, is where it shows. */
function pageOrigin() {
  const box = frame.getBoundingClientRect();
  return { left: box.left + frame.clientLeft, top: box.top + frame.clientTop, box };
}

/**
 * Orders the notes by where their pins stand on the page, those with none after the rest in number
 * order, and pushes each down to its pin's height or a gap below the note above. Only an order the
 * page changed moves an item, never a scroll, so the focus and a half-typed edit stay put.
 */
function levelNotes() {
  const items = /** @type {HTMLElement[]} */ ([...marks.querySelectorAll(":scope > .mark")]);
  const gone = (li) => missingPins.has(Number(li.dataset.n));
  const place = (li) => {
    if (!li.classList.contains("composer")) return pinsAt.get(Number(li.dataset.n));
    if (!composeAt) return undefined;
    if (composeAt.after === undefined) return { x: composeAt.x, y: composeAt.y, w: 0, h: 0 };
    // Just after its question, whatever stands level with the question's pin.
    const question = pinsAt.get(composeAt.after);
    return question && { ...question, x: question.x + 0.5 };
  };
  const order = [...items].sort((a, b) => {
    const pa = place(a);
    const pb = place(b);
    if (gone(a) !== gone(b)) return gone(a) ? 1 : -1;
    if (pa && pb) return pa.y - pb.y || pa.x - pb.x || Number(a.dataset.n) - Number(b.dataset.n);
    if (pa || pb) return pa ? -1 : 1;
    return Number(a.dataset.n) - Number(b.dataset.n);
  });
  if (order.some((li, i) => li !== items[i])) {
    // The item being written in stays where it is, so its field keeps the focus; the rest move round it.
    const fixed = /** @type {HTMLElement | null} */ (card.closest("#marks > li"));
    const refocus = focusedInMarks();
    const at = order.indexOf(fixed);
    if (at === -1) marks.append(...order);
    else {
      for (const li of order.slice(0, at)) marks.insertBefore(li, fixed);
      marks.append(...order.slice(at + 1));
    }
    refocus?.();
  }
  // Notes whose element left the page follow the rest under one heading, which a screen reader
  // does not need: each of them says so on its own line.
  const firstGone = order.find(gone);
  let head = /** @type {HTMLElement | null} */ (marks.querySelector(":scope > .missing-head"));
  if (!firstGone) head?.remove();
  else if (head?.nextElementSibling !== firstGone) {
    head ??= Object.assign(document.createElement("li"), {
      className: "missing-head",
      textContent: "No longer on the page",
    });
    head.setAttribute("aria-hidden", "true");
    marks.insertBefore(head, firstGone);
  }
  const level = besideThePage.matches;
  marks.classList.toggle("level", level);
  if (!level) {
    for (const li of order) li.style.marginTop = "";
    marks.style.paddingBottom = "";
    drawLeaders();
    return;
  }
  const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
  const gap = 0.875 * rem;
  // A note's number is level with its pin when the margin is scrolled as far as the page is, so
  // both are measured in the margin's own content, from boxes on screen.
  const body = marginBody.getBoundingClientRect().top - marginBody.scrollTop;
  const shift = pageOrigin().top - body;
  for (const li of order) li.style.marginTop = "0px";
  for (const [i, li] of order.entries()) {
    const pin = place(li);
    const top = li.getBoundingClientRect().top;
    // The item being written in has no number yet: its top stands level with the place pointed at.
    const number = li.querySelector(".mark-number")?.getBoundingClientRect() ?? { top, height: 0 };
    const inset = number.top + number.height / 2 - top;
    const want = pin ? pin.y + pin.h / 2 + shift - inset - (top - body) : -Infinity;
    li.style.marginTop = `${Math.max(i === 0 ? 0 : gap, want)}px`;
  }
  // Room to scroll the last note as far up as its pin can go.
  marks.style.paddingBottom = `${marginBody.clientHeight}px`;
  followPage();
}

/** The margin scrolls as far as the page does, so every note stays level with its pin. */
function followPage() {
  if (!besideThePage.matches || !lastScroll || !Number.isFinite(lastScroll.y)) return drawLeaders();
  marginBody.scrollTop = lastScroll.y;
  drawLeaders();
}

let drawing = false;
/** Redrawn from the boxes on screen, at most once a frame. */
function drawLeaders() {
  if (drawing) return;
  drawing = true;
  requestAnimationFrame(() => {
    drawing = false;
    drawLeadersNow();
  });
}

/**
 * Each note's line runs inside the gutter between the page and the margin, from its pin's height to
 * its number's, bending in a lane of its own: a lower pin takes a lane further from the margin, so no
 * two lines cross. The open note's line alone crosses the page, from the pin itself.
 */
function drawLeadersNow() {
  leaders.replaceChildren();
  openLine.replaceChildren();
  const level = besideThePage.matches && !strayed;
  leaders.toggleAttribute("hidden", !level);
  openLine.toggleAttribute("hidden", !level);
  if (!level) return;
  const page = pageOrigin();
  const gutter = leaders.getBoundingClientRect();
  const scrollY = lastScroll && Number.isFinite(lastScroll.y) ? lastScroll.y : 0;
  const scrollX = lastScroll && Number.isFinite(lastScroll.x) ? lastScroll.x : 0;
  const lines = [];
  for (const li of /** @type {HTMLElement[]} */ ([...marks.children])) {
    const pin = pinsAt.get(Number(li.dataset.n));
    if (!pin) continue;
    const pinY = page.top + pin.y + pin.h / 2 - scrollY;
    const number = li.querySelector(".mark-number").getBoundingClientRect();
    const noteY = number.top + number.height / 2;
    const seen = (y, box) => y >= box.top && y <= box.bottom;
    if (!seen(pinY, page.box) || !seen(noteY, marginBody.getBoundingClientRect())) continue;
    lines.push({ n: Number(li.dataset.n), pin, pinY, noteY });
  }
  lines.sort((a, b) => a.pinY - b.pinY);
  const width = gutter.width;
  for (const [i, line] of lines.entries()) {
    const lane = width - ((i + 1) * width) / (lines.length + 1);
    const y1 = line.pinY - gutter.top;
    const y2 = line.noteY - gutter.top;
    const path = document.createElementNS(SVG, "path");
    // From the page's own edge, across the mount's inset, so the line leaves the frame it points into.
    const edge = page.box.right - gutter.left;
    path.setAttribute("d", `M${edge} ${y1}H${lane}V${y2}H${width}`);
    path.dataset.n = String(line.n);
    if (line.n === shownNote) {
      path.classList.add("open");
      const across = document.createElementNS(SVG, "path");
      const box = openLine.getBoundingClientRect();
      const x0 = page.left + line.pin.x + line.pin.w - scrollX - box.left;
      across.setAttribute("d", `M${x0} ${line.pinY - box.top}H${gutter.left - box.left}`);
      across.dataset.n = String(line.n);
      openLine.append(across);
    }
    leaders.append(path);
  }
}

besideThePage.addEventListener("change", seatCard);
addEventListener("resize", levelNotes);
marginBody.addEventListener("scroll", drawLeaders, { passive: true });

/** A note's item in the margin, found by its number: the margin orders notes by the page. */
function noteItem(n) {
  return /** @type {HTMLElement | null} */ (marks.querySelector(`:scope > [data-n="${n}"]`));
}

/**
 * A finished note folds to its head and one line of its reply, so the margin reads as what is
 * still open; showing it, from its head or its pin, opens it whole, as Word's resolved comments do.
 */
function folded(li) {
  const finished = li.dataset.state === "done" || li.dataset.state === "declined";
  const target = /** @type {HTMLElement} */ (li.querySelector(".mark-target"));
  if (finished) target.setAttribute("aria-expanded", String(li.classList.contains("shown")));
  else target.removeAttribute("aria-expanded");
}

function notesChanged() {
  marksDirty = true;
  render();
}

/** Says which of the page's files the review does not serve, the reason a page paints unstyled. */
function tellOutside(outside = []) {
  const one = outside.length === 1;
  setText(
    outsideLine,
    outside.length === 0
      ? ""
      : `${outside.join(", ")} ${one ? "is" : "are"} outside the folder this review serves, so the page shows without ${one ? "it" : "them"}. Your agent can open it with --root to include ${one ? "it" : "them"}.`,
  );
}

/** A live region announces every write, so an unchanged status is left alone. */
function setText(element, text) {
  if (element.textContent !== text) element.textContent = text;
}

// The keys the status line names, each as the key cap it is, so the eye finds them in the sentence.
const KEYS = /⌘Enter|Ctrl\+Enter|\b(?:Tab|Enter)\b|\b[HA]\b(?= (?:jumps|turns))|(?<=press )A\b/g;

/** Text, as setText sets it, with every key it names set as a key cap. */
function keyed(element, text) {
  if (element.textContent === text) return;
  const parts = [];
  let from = 0;
  for (const found of text.matchAll(KEYS)) {
    parts.push(text.slice(from, found.index));
    const cap = document.createElement("kbd");
    cap.className = "hw-kbd";
    cap.textContent = found[0];
    parts.push(cap);
    from = found.index + found[0].length;
  }
  parts.push(text.slice(from));
  element.replaceChildren(...parts);
}

function renderPresence() {
  // What the server last said about the agent is stale the moment the connection goes.
  const state = connection === "live" ? presence.state : connection;
  const [label, explanation] = PRESENCE[state] ?? PRESENCE.waiting;
  presencePill.dataset.state = state;
  presencePill.title = explanation;
  setText(presenceWhy, explanation);
  setText(presenceText, label);
  clearInterval(workingTimer);
  workingTimer = state === "working" ? setInterval(tickSince, 1000) : null;
  tickSince();
}

// The clock ticks outside the live region, so a screen reader hears "working" once, not every second.
function tickSince() {
  presenceSince.textContent =
    presencePill.dataset.state === "working" ? elapsed(presence.since) : "";
}

function elapsed(since) {
  const seconds = Math.max(0, Math.round((Date.now() - Date.parse(since)) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

// The stream can outlive the browser going offline, so the notice follows the browser's own word.
for (const type of ["online", "offline"]) addEventListener(type, () => session && render());

/** One line at the top of the margin for whatever has taken the page out of its normal state. */
function renderNotice() {
  const lapsed = ended?.changed_since_approval === true;
  notice.dataset.tone = ended?.verdict === "approved" && !fileGone && !lapsed ? "success" : "";
  const [text, action] = fileGone
    ? ["The file was moved or deleted. This review picks up again if it comes back.", false]
    : ended
      ? [
          ended.verdict === "approved"
            ? lapsed
              ? "The file changed after you approved it, so your approval does not cover what it says now. Ask your agent to open another round."
              : "You approved this review."
            : ended.by === "user"
              ? "You ended this review."
              : "Your agent ended this review.",
          false,
        ]
      : !current
        ? ["Another tab took over this review, so this page has stopped updating.", true]
        : connection === "gone"
          ? [
              "This page can no longer reach its review. Ask your agent to open this file again for a fresh page; your notes are kept there.",
              false,
            ]
          : !navigator.onLine
            ? [
                "This browser is offline. Your notes are kept, and this page catches up once it is back online.",
                false,
              ]
            : connection === "lost" && crowded
              ? [
                  "Too many review tabs are open, so this page is not following its review. Close one and this page reconnects.",
                  false,
                ]
              : connection === "lost"
                ? [
                    `The review server stopped answering. Your notes are kept, and this page reconnects when your agent next runs ${appName}.`,
                    false,
                  ]
                : !liveReload
                  ? [
                      "Live reload stopped, so this page no longer follows the file. Refresh to see the latest save.",
                      false,
                    ]
                  : [null, false];
  notice.hidden = text === null;
  setText(noticeText, text ?? "");
  takeOverButton.hidden = !action;
}

/** Says why a card a forced close kept open is still there, while it holds words. */
function renderReason() {
  const offline = connection !== "live";
  const forced = held && cardText.value.trim() !== "";
  const reason =
    connection === "gone"
      ? "This page can no longer add notes. Copy your words before you leave it."
      : offline
        ? `${cardAdd.textContent} opens again when this page reconnects. Your words stay here.`
        : (cardProblem ??
          (!forced
            ? null
            : fileGone
              ? `The file was moved or deleted. ${cardAdd.textContent} keeps this with your other notes, and Send opens again if the file comes back.`
              : ended
                ? `This review ended. ${cardAdd.textContent} keeps this, and Send can still send it.`
                : !current
                  ? `Another tab took over this review. ${cardAdd.textContent} keeps this, and that tab shows it too.`
                  : null));
  cardReason.hidden = !reason;
  setText(cardReason, reason ?? "");
}

/**
 * Puts the line saying the page is out in the half of its view the open card is not in; a narrow view
 * has no room beside it.
 */
function sideCover() {
  const view = frame.parentElement.getBoundingClientRect();
  const box = card.getBoundingClientRect();
  const low = box.top + box.height / 2 > view.top + view.height / 2;
  cover.dataset.side = card.hidden ? "" : low ? "start" : "end";
}

/**
 * A frame that strayed is covered where the reviewer is looking, with the way back on top, and so is
 * one the page is out of for a note, which keeps its box so the card is placed by it.
 */
function renderCover() {
  const kept = unloaded && noteOpen();
  // The note the page was unloaded for is done, so the page comes back the way a save brings it.
  if (!kept && !fileGone && (unloaded || deferredReload)) {
    unloaded = false;
    out = false;
    show();
  }
  globalThis.recover?.release();
  // A gone file has no page to load, so a page unloaded for a note stays out, under a line saying so.
  const covered = kept || (unloaded && fileGone);
  frame.style.visibility = covered ? "hidden" : "";
  cover.hidden = !strayed && !covered;
  backButton.hidden = !strayed;
  if (covered && !strayed) {
    setText(
      coverText,
      fileGone
        ? "The file was moved or deleted, so there is no page to show."
        : "Page hidden while you type. It comes back when you finish the note.",
    );
    sideCover();
  } else cover.dataset.side = "";
  if (!strayed) return;
  setText(
    coverText,
    `The frame went to a page that is missing or is not ${session.fileName}, so nothing on it can be noted.`,
  );
  setText(backButton, `Back to ${session.fileName}`);
}

function mark(entry, sent, n) {
  const li = document.createElement("li");
  li.className = sent ? "hw-note mark sent" : "hw-note mark";
  // Only a queued note has an id, so only a queued note can be the one being edited.
  const edited = !sent && editingNote !== null && editingNote.id === entry.id;
  li.classList.toggle("shown", n === shownNote);
  li.classList.toggle("editing", edited);
  li.dataset.state = noteState(entry, sent);
  // A question the reviewer has not answered is the one note waiting on them.
  li.toggleAttribute("data-open", sent && unanswered(entry));
  li.dataset.n = String(n);
  if (sent) li.dataset.uid = String(entry.uid);
  else li.dataset.id = entry.id;
  // The number and what the note points at are one button: pressing it shows the place on the page.
  const target = document.createElement("button");
  target.type = "button";
  target.className = "mark-target";
  const number = document.createElement("span");
  number.className = "hw-pin mark-number";
  number.textContent = String(n);
  const locator = document.createElement("span");
  locator.className = "hw-note-locator mark-locator";
  const tag = document.createElement("span");
  tag.className = "mark-tag";
  const text = document.createElement("span");
  text.className = "mark-text";
  // The reviewer reads what was pointed at in words; the tag itself is the agent's, in the note.
  const answered = allNotes().findIndex(({ entry: other }) => other.uid === entry.answers) + 1;
  tag.textContent = entry.answers === undefined ? kindOf(entry) : "Answer";
  text.textContent = entry.answers === undefined ? describe(entry) : `to note ${answered}`;
  locator.append(tag, text.textContent ? " · " : "", text);
  locator.title = locator.textContent;
  target.append(number, locator);
  target.setAttribute("aria-label", `Note ${n}, on ${locator.textContent}. Show it on the page`);
  target.addEventListener("click", () => revealNote(n));
  const head = document.createElement("div");
  head.className = "mark-head";
  head.append(target);
  li.append(head);
  if (missingPins.has(n)) li.append(missingLine());
  li.append(edited ? editor(n) : noteText(entry));
  if (entry.reply) li.append(replyLine(entry));
  folded(li);
  if (!sent && !edited) {
    const edit = document.createElement("button");
    edit.type = "button";
    edit.className = "hw-btn hw-btn--quiet hw-btn--sm mark-edit";
    edit.textContent = "Edit";
    edit.setAttribute("aria-label", `Edit note ${n}`);
    edit.addEventListener("click", async () => {
      // Moving to another note keeps what was typed in the last one rather than dropping it.
      if (!(await saveEdit())) return;
      editingNote = { id: entry.id, value: entry.prompt };
      notesChanged();
      const box = /** @type {HTMLTextAreaElement} */ (marks.querySelector(".mark-edit-text"));
      box.setSelectionRange(box.value.length, box.value.length);
      intoNote(box);
    });
    const remove = document.createElement("button");
    remove.type = "button";
    // A word, as Edit beside it is: the house ships no icon set, and a glyph standing in for one is a guess.
    remove.className = "hw-btn hw-btn--quiet hw-btn--sm mark-remove";
    remove.textContent = "Remove";
    remove.setAttribute("aria-label", `Remove note ${n}`);
    remove.addEventListener("click", () =>
      changeDrafts("remove the note", "DELETE", `/api/${key}/drafts/${entry.id}`),
    );
    head.append(edit, remove);
  }
  return li;
}

function noteText(entry) {
  const note = document.createElement("p");
  note.className = "mark-note";
  note.textContent = entry.prompt;
  return note;
}

function showMissing() {
  marks.querySelectorAll(":scope > .mark:not(.composer)").forEach((li) => {
    const line = li.querySelector(".mark-missing");
    const missing = missingPins.has(Number(/** @type {HTMLElement} */ (li).dataset.n));
    if (missing && !line) li.querySelector(".mark-head").after(missingLine());
    else if (!missing && line) line.remove();
  });
}

function missingLine() {
  const line = document.createElement("p");
  line.className = "mark-missing";
  line.textContent = "No longer on the page";
  return line;
}

/** A queued note edited where it stands: Enter saves, Shift+Enter breaks the line, Escape keeps it. */
function editor(n) {
  const form = document.createElement("form");
  form.className = "mark-editor";
  const box = document.createElement("textarea");
  box.className = "hw-textarea mark-edit-text";
  box.value = editingNote.value;
  box.rows = 3;
  box.setAttribute("aria-label", `Note ${n}`);
  box.addEventListener("input", () => {
    editingNote.value = box.value;
  });
  box.addEventListener("keydown", (event) => {
    if (composes(event)) return;
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      // Send saves the note being edited first, so this is save and send in one.
      event.preventDefault();
      sendNow();
    } else if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      form.requestSubmit();
    } else if (event.key === "Escape") {
      event.preventDefault();
      stopEditing();
    }
  });
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.className = "hw-btn hw-btn--quiet hw-btn--sm";
  cancel.textContent = "Cancel";
  cancel.addEventListener("click", stopEditing);
  const save = document.createElement("button");
  save.type = "submit";
  save.className = "hw-btn hw-btn--accent hw-btn--sm";
  save.textContent = "Save";
  const row = document.createElement("div");
  row.className = "card-row";
  row.append(cancel, save);
  form.append(box, row);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    // Enter submits past a Save that is waiting for the connection; the words stay in the box.
    if (save.disabled) return;
    await saveEdit();
  });
  return form;
}

/** Saves the note being edited, if any; true when nothing is left unsaved. */
async function saveEdit() {
  if (!editingNote) return true;
  const { id, value } = editingNote;
  const prompt = value.trim();
  if (prompt === "") {
    problem = "A note cannot be empty. Remove it instead.";
    render();
    return false;
  }
  const saved = await changeDrafts("save the note", "PATCH", `/api/${key}/drafts/${id}`, {
    prompt,
  });
  if (saved) stopEditing();
  return saved;
}

function stopEditing() {
  const id = editingNote?.id;
  editingNote = null;
  notesChanged();
  /** @type {HTMLElement | null} */ (marks.querySelector(`[data-id="${id}"] .mark-edit`))?.focus();
}

const REPLY_LABELS = { done: "Done", declined: "Declined", question: "Question" };

/** The agent's answer, set as text: the agent wrote it, so markup in it shows as typed. */
function replyLine(entry) {
  const line = document.createElement("p");
  line.className = "mark-reply";
  line.dataset.status = entry.reply.status;
  const label = document.createElement("span");
  label.className = "mark-reply-label";
  label.textContent = REPLY_LABELS[entry.reply.status] ?? entry.reply.status;
  line.append(label);
  if (entry.reply.message) line.append(` ${entry.reply.message}`);
  if (unanswered(entry) && composing?.note.answers !== entry.uid) {
    const answer = document.createElement("button");
    answer.type = "button";
    answer.className = "hw-btn hw-btn--sm mark-answer";
    answer.textContent = "Answer";
    answer.addEventListener("click", () => {
      if (composing) return intoNote(cardText);
      const box = line.getBoundingClientRect();
      const frameBox = frame.getBoundingClientRect();
      const { selector, lines, tag, text, target } = entry;
      // The answer points where the question's note did, and names the note it answers.
      openCompose(
        { selector, lines, tag, text, target, answers: entry.uid },
        `Answer: ${entry.reply.message}`,
        shownStructure,
        [{ left: Infinity, bottom: box.top - frameBox.top }],
        answer,
      );
    });
    line.append(answer);
  }
  return line;
}

/** A question still waiting on the reviewer: no answer to it is sent or waiting to be. */
function unanswered(entry) {
  return (
    entry.reply?.status === "question" &&
    !ended &&
    !chat.some((other) => other.answers === entry.uid) &&
    !pending.some((other) => other.answers === entry.uid)
  );
}

// What the reviewer pointed at, in their words rather than the page's markup.
const KINDS = Object.assign(Object.create(null), {
  text: "Passage",
  h1: "Heading",
  h2: "Heading",
  h3: "Heading",
  h4: "Heading",
  h5: "Heading",
  h6: "Heading",
  p: "Paragraph",
  td: "Cell",
  th: "Cell",
  tr: "Row",
  table: "Table",
  caption: "Caption",
  ul: "List",
  ol: "List",
  dl: "List",
  li: "List item",
  dt: "List item",
  dd: "List item",
  img: "Picture",
  picture: "Picture",
  svg: "Graphic",
  canvas: "Graphic",
  video: "Video",
  figure: "Figure",
  figcaption: "Caption",
  blockquote: "Quote",
  pre: "Code",
  code: "Code",
  a: "Link",
  button: "Button",
  input: "Field",
  textarea: "Field",
  select: "Choice",
  label: "Label",
  summary: "Summary",
  details: "Details",
  mark: "Highlight",
  nav: "Navigation",
  header: "Header",
  footer: "Footer",
  form: "Form",
  dialog: "Dialog",
});

const kindOf = (note) => KINDS[note.tag] ?? "Element";

// Two notes on one element have to be told apart in the margin, so a passage is quoted and a
// cell leads with the row and column it was named by, which a one-line locator must not cut.
function describe(entry) {
  if (entry.tag === "text") return `“${entry.text}”`;
  const cell = entry.target?.type === "table-cell" ? entry.target : null;
  const where = cell ? [cell.row, cell.column].filter(Boolean).join(" › ") : "";
  // A control or a picture is told apart by its name, then its text, alt or source.
  const text = entry.target?.name || entry.text || entry.target?.alt || entry.target?.src || "";
  return [where, text].filter(Boolean).join(" · ");
}

/** The card's one line: built here from the target's fields, never from words the page supplied. */
const locatorOf = (note) => [kindOf(note), describe(note)].filter(Boolean).join(" · ");

function post(message) {
  // To the wrapper, which hands it on to the page under review. Nothing goes before the page's first
  // `ready`: the frame may still hold its first document, of this origin, which WebKit refuses with a
  // console error, and `init` carries all of it once the page listens.
  if (!nonce) return;
  frame.contentWindow?.postMessage({ ...message, nonce }, wrapperOrigin);
}

function setAnnotate(on) {
  annotate = on;
  annotateSwitch.checked = on;
  post({ type: "annotate", on });
  render();
}

/**
 * Whether Annotate is off whatever the reviewer wants: the file is gone, the review ended, the link is
 * spent, or another tab took over and a save left this page behind the file, where a note's selector
 * would name an element of a page the file no longer holds. Take over, or a reload, brings that back.
 */
function annotateRuledOut() {
  return (
    fileGone || ended !== null || connection === "gone" || (!current && revision !== shownRevision)
  );
}

/** Puts Annotate where the reviewer left it, unless something rules it out (`annotateRuledOut`). */
function followAnnotate() {
  const on = wantAnnotate && !annotateRuledOut();
  if (on === annotate) return;
  if (!on) letCardGo();
  setAnnotate(on);
}

/**
 * Closes the card for a reason that is not the reviewer's: an end, a gone file, another tab. Words in
 * it are worth more than any of those, so a card holding some stays open, and says why (`render`);
 * the server takes the note in every one of those states, so Add still keeps it.
 */
function letCardGo() {
  if (cardText.value.trim() === "") closeCompose(false);
  else held = !card.hidden;
}

// A page under review can post at any moment. What it proposes is acted on only straight after the
// reviewer's own click or key inside it, so it can neither pop the card nor move focus by itself.
// `active` is the wrapper's own activation, which a click or key in this chrome never sets in
// Chromium. Firefox and WebKit set it on a key here, which would hand the page the reviewer's Enter in
// the card, so there, and in any engine not known to be Chromium, nothing is heard for ACTIVATION_MS
// after one. docs/THREAT-MODEL.md says what each engine's trust rests on.
const ACTIVATION_MS = 5000;
// Not in every engine's typings, being Chromium's own.
const agent = /** @type {{ userAgentData?: { brands: { brand: string }[] } }} */ (navigator);
const keysShared = !agent.userAgentData?.brands.some(({ brand }) => brand === "Chromium");
let chromeKeyAt = -Infinity;
window.addEventListener("keydown", () => (chromeKeyAt = performance.now()), true);
const gesture = (active) =>
  active === true &&
  document.activeElement === frame &&
  !(keysShared && performance.now() - chromeKeyAt < ACTIVATION_MS);

// The note card is composed in the chrome, from a target the artifact proposed. The artifact
// sends the fields that describe what the reviewer pointed at, and never the note text, so a
// hostile page cannot put words in the reviewer's mouth. `composing` holds the pending note.
let composing = null;
// Set when a forced close kept the card open, so the card can say why it is still there.
let held = false;
// The element a note made in the page was on, when closing it reloads the page: the page loaded in its
// place has no target of its own, so it is named in that page's `init`, with whether a note made by
// keyboard gives it the focus back.
let notedOnShow = /** @type {{ selector: string, refocus: boolean } | null} */ (null);
// The outline of the page as last shown, which an answer carries: it points at no target of its own.
let shownStructure;
// The digests of the shown page's blocks, which a note added now records, and how many of them
// changed since the reviewer last sent; `baseline` is the review's record of that last send.
/** @type {number[]} */
let shownBlocks = [];
let shownChanged = 0;
/** @type {number[]} */
let baseline = [];

function openCompose(note, label, outline, rects, from) {
  composing = { note, structure: typeof outline === "string" ? outline : undefined, from };
  notedOnShow = null;
  // A refusal belongs only to the words it refused; a fresh card gets a clean reason line.
  cardProblem = null;
  held = false;
  // A half-typed note is worth more than a live reload; the reload lands when the card closes.
  editing = true;
  cardTarget.textContent = label;
  cardTarget.title = label;
  // A question is read in full while it is answered, where a place on the page needs only its one line.
  cardTarget.classList.toggle("card-question", note.answers !== undefined);
  // An answer is the reviewer's reply to the agent's question, not a request for a change.
  const answer = note.answers !== undefined;
  card.setAttribute("aria-label", answer ? "Answer the question" : "Leave a note");
  cardText.placeholder = answer ? "Your answer to the question" : "What should change here?";
  cardText.setAttribute("aria-label", answer ? "Answer" : "Note");
  cardAdd.textContent = answer ? "Add answer" : "Add note";
  cardText.value = "";
  card.hidden = false;
  composeAt = composeSpot(note, rects);
  // The question being answered gives up its Answer button to the field under it.
  marksDirty = true;
  seatCard();
  placeCard(rects);
  render();
  // A phone's footer says why Approve waits once a note is open, and takes the line from the frame.
  placeCard(rects);
  intoNote(cardText);
}

/**
 * Where a note being written stands among the others: level with what was pointed at, or for an
 * answer, under the question it answers. In the page's coordinates, as the pins' are.
 */
function composeSpot(note, rects) {
  if (note.answers !== undefined) {
    const question = allNotes().findIndex(({ entry }) => entry.uid === note.answers) + 1;
    return { after: question };
  }
  const span = spanOf(rects);
  const scroll = lastScroll && Number.isFinite(lastScroll.y) ? lastScroll.y : 0;
  return { y: span.top + scroll, x: span.left };
}

/**
 * Beside the page, the card is written in the margin, in an item of its own among the notes; under
 * it, it floats over the page by its target. Moving a field takes its focus, so the card moves only
 * as it opens, closes or the window crosses the width that decides it, and then takes the focus
 * back the one way a note may.
 */
function seatCard() {
  const inMargin = besideThePage.matches && !card.hidden;
  const holder = card.closest("#marks > .composer");
  if (inMargin === Boolean(holder)) return levelNotes();
  const typing = document.activeElement === cardText;
  if (inMargin) {
    const item = document.createElement("li");
    item.className = "mark composer";
    item.append(card);
    marks.append(item);
  } else {
    frame.parentElement.append(card);
    holder?.remove();
  }
  card.classList.toggle("in-margin", inMargin);
  levelNotes();
  if (typing) intoNote(cardText);
}

function closeCompose(refocus) {
  if (card.hidden) return;
  card.hidden = true;
  composeAt = null;
  marksDirty = true;
  seatCard();
  const from = composing?.from;
  // The page the note was on is out, and `renderCover` loads one in its place.
  if (composing && !from && !fileGone && (unloaded || deferredReload))
    notedOnShow = {
      selector: composing.note.selector,
      refocus: refocus && composing.keyboard === true,
    };
  composing = null;
  held = false;
  editing = false;
  if (deferredReload && !fileGone) show();
  // Rendered first, so the frame is back before it takes the focus. An answer came from the margin,
  // so focus goes back there, or on to Send once it is added.
  render();
  if (refocus && from) (from.isConnected ? from : sendButton).focus();
  else if (refocus) focusFrame();
}

// How far the card stands from what it is placed by and from the frame's edges.
const CARD_GAP = 8;

/** What the card keeps in view, in the page's coordinates: every box it was given, and the last one's left. */
function spanOf(rects) {
  const boxes = Array.isArray(rects) && rects.length ? rects : [{ left: 0, bottom: 0 }];
  return {
    left: boxes[boxes.length - 1].left,
    top: Math.min(...boxes.map((r) => r.top ?? r.bottom)),
    bottom: Math.max(...boxes.map((r) => r.bottom)),
  };
}

/** Where the open card was placed for, so a card that grows can be placed for it again. */
let placedFor = null;

/**
 * Places the card inside the frame beside what the reviewer pointed at: under it, or over it when
 * there is no room under it, so the target and the hint or error the page ties to it stay in view.
 */
function placeCard(rects) {
  placedFor = rects;
  if (card.classList.contains("in-margin")) {
    card.style.top = "";
    card.style.left = "";
    return;
  }
  const mount = frame.parentElement;
  const bounds = mount.getBoundingClientRect();
  // The page's own coordinates start inside the frame's border.
  const frameBox = frame.getBoundingClientRect();
  const originX = frameBox.left + frame.clientLeft - bounds.left;
  const originY = frameBox.top + frame.clientTop - bounds.top;
  const span = spanOf(rects);
  const { offsetWidth: width, offsetHeight: height } = card;
  const room = frame.clientHeight - CARD_GAP - height;
  const below = span.bottom + CARD_GAP;
  const above = span.top - CARD_GAP - height;
  const top = below <= room || above < CARD_GAP ? below : above;
  card.style.top = `${originY + Math.max(CARD_GAP, Math.min(top, room))}px`;
  // A frame barely wider than the card shares what is left between its two sides.
  const margin = Math.max(0, Math.min(CARD_GAP, (frame.clientWidth - width) / 2));
  const left = Math.min(span.left, frame.clientWidth - width - margin);
  card.style.left = `${originX + Math.max(margin, left)}px`;
}

// A card grows after it is placed when its reason line shows, the reviewer drags its field taller or
// picks a larger text size; placed again before that paints, it never runs past the foot of the frame,
// where it would scroll the whole chrome and narrow the page under review. The frame is watched as well:
// a footer that takes another line while a note is written leaves it shorter.
const cardFits = new ResizeObserver(() => {
  if (card.hidden) return;
  placeCard(placedFor);
  if (unloaded && !strayed) sideCover();
});
cardFits.observe(card);
cardFits.observe(frame);

window.addEventListener("message", (event) => {
  // The wrapper's first load, judged here behind the wrapper's own word (below).
  if (event.source === window && event.data?.type === "wrapper-loaded") {
    if (!wrapperReady) frame.src = `${wrapperOrigin}/wrapper.html`;
    return;
  }
  // Only the wrapper this page framed is heard; the page under review reaches the chrome only through
  // it, never directly.
  if (event.source !== frame.contentWindow || event.origin !== wrapperOrigin) return;
  if (event.data?.type === "wrapper") {
    wrapperReady = true;
    // A page unloaded for a note stays out until the note is done (`renderCover`).
    if (showing && !unloaded)
      frame.contentWindow.postMessage({ type: "show", url: showing }, wrapperOrigin);
    return;
  }
  if (event.data?.type === "loaded") return pageLoaded();
  if (event.data?.type === "unloaded") {
    if (unloaded && !out && event.data.n === unloads) pageOut();
    return;
  }
  if (event.data?.type !== "page") return;
  const { active, message: data } = event.data;
  if (data?.type === "ready") {
    nonce = crypto.randomUUID();
    const noted = notedOnShow;
    notedOnShow = null;
    // Only to a reviewer still on the frame: one who moved on keeps the focus where they went.
    const refocus = noted?.refocus === true && document.activeElement === frame;
    const pins = pinData();
    shownPins = JSON.stringify(pins);
    post({
      type: "init",
      annotate,
      scroll: lastScroll,
      pins,
      textSize: frameTextSize(),
      baseline,
      ...(noted && { noted: noted.selector, refocus }),
    });
    document.body.dataset.ready = "1";
    announced = true;
    if (strayed) {
      // Back is about to be hidden under the reviewer, so the focus goes where Back led.
      const onBack = document.activeElement === backButton;
      strayed = false;
      render();
      if (onBack) focusFrame();
    }
    return;
  }
  if (data?.nonce !== nonce) return;
  if (data.type === "ground") {
    // The page's word for a colour reaches a style, so it is a colour or nothing.
    if (/^rgb\(\d{1,3}, \d{1,3}, \d{1,3}\)$/.test(data.color))
      frame.style.setProperty("--paper", data.color);
  } else if (data.type === "annotate-ok") {
    document.body.dataset.annotate = data.on ? "1" : "0";
  } else if (data.type === "shown") {
    shownStructure = data.structure;
    shownBlocks = digests(data.blocks);
    shownChanged = Number.isInteger(data.changed) && data.changed > 0 ? data.changed : 0;
    changeAt = -1;
    changesBox.hidden = shownChanged === 0;
    setText(
      changedLine,
      shownChanged === 0 ? "" : `${shownChanged === 1 ? "1 change" : `${shownChanged} changes`}`,
    );
    document.body.dataset.revision = String(shownRevision);
    delete document.body.dataset.page;
    if (nonce !== replacedNonce && arrivedRevision !== shownRevision) {
      arrivedRevision = shownRevision;
      render();
    }
  } else if (data.type === "target" && data.note && typeof data.note === "object") {
    // The artifact proposes a target; the reviewer's instruction is composed in the chrome, never
    // sent by the page. A `queue` message carrying note text is deliberately not accepted here.
    // A proposal is heard only while the reviewer has Annotate on, no card open, and has just
    // clicked or pressed a key in the page: the page can send one at any moment, and must not pop
    // the card, take focus, or wipe a note being typed.
    if (!annotate || composing || !gesture(active)) {
      // The page holds a target it proposed, deaf to every later click, until it hears the card
      // closed, so a dropped one is answered as closed; that tells it nothing proposing again would not.
      post({ type: "compose", on: false });
      return;
    }
    // Only what the reviewer pointed at: `answers` is the chrome's to set, from the margin.
    const { selector, lines, tag, text, target } = data.note;
    const note = { selector, lines, tag, text, target };
    openCompose(note, locatorOf(note), data.structure, data.rects);
    composing.keyboard = data.keyboard === true;
  } else if (data.type === "key") {
    // The review's keys pressed in the page. Like a target, a key is heard only under the
    // reviewer's own press in the frame; the controls it reaches are the ones the bar offers.
    if (!gesture(active)) return;
    if (data.action === "annotate") annotateSwitch.click();
    else if (data.action === "send") sendNow();
  } else if (data.type === "pin" && Number.isInteger(data.n)) {
    // Only the number crosses back; the note it names is the chrome's own, and focusing it is all
    // a pin can do, and only under the reviewer's own press.
    if (gesture(active)) focusNote(data.n);
  } else if (data.type === "placed" && Array.isArray(data.missing)) {
    // Toggled in place, never by a rebuild: the page can send this as often as it likes, and must
    // not be able to take the focus or a half-typed edit out of the margin by doing so.
    missingPins = new Set(data.missing.filter(Number.isInteger));
    showMissing();
    levelNotes();
  } else if (data.type === "pins-at" && Array.isArray(data.at)) {
    const known = allNotes().length;
    pinsAt = new Map(
      data.at
        .filter(
          (box) =>
            Array.isArray(box) &&
            box.length === 5 &&
            Number.isInteger(box[0]) &&
            box[0] >= 1 &&
            box[0] <= known &&
            box.slice(1).every(Number.isFinite),
        )
        .map(([n, x, y, w, h]) => [n, { x, y, w, h }]),
    );
    levelNotes();
  } else if (
    data.type === "change-at" &&
    Number.isFinite(data.top) &&
    Number.isFinite(data.bottom)
  ) {
    // The note whose pin stands on the changed block is the one that asked for the change: shown,
    // not revealed, since the page has already scrolled to the change.
    const cause = [...pinsAt]
      .filter(([, pin]) => pin.y + pin.h >= data.top && pin.y <= data.bottom)
      .sort(([, a], [, b]) => a.y - b.y)[0];
    if (cause) {
      shownNote = cause[0];
      markShown();
    }
  } else if (data.type === "scroll") {
    lastScroll = { x: data.x, y: data.y, selector: data.selector, text: data.text, top: data.top };
    followPage();
    // Published for the same reason as ready, revision and annotate: the reviewer's place is
    // what a reload restores, and it arrives from another frame's event loop. Anything acting
    // on it - a reload, a test - would otherwise be guessing that the report had landed.
    document.body.dataset.scroll = String(data.y);
    // The element the place is anchored to, published for the same reason: a container spanning
    // the document restores the offset the anchor exists to replace, and only naming it here
    // lets a test say so rather than infer it from where the page happened to land.
    document.body.dataset.place = data.selector ?? "";
  }
});

annotateSwitch.addEventListener("click", () => {
  wantAnnotate = !annotate;
  if (!wantAnnotate) closeCompose(false);
  setAnnotate(wantAnnotate);
});

function pageLoaded() {
  // A load of the page under way as it was unloaded for a note is no stray.
  if (!shownUrl || unloaded) return;
  const first = firstLoad;
  firstLoad = false;
  if (first && !announced && !shownAgain && !holdsReload()) {
    shownAgain = true;
    showPage();
    return;
  }
  strayed = !announced;
  announced = false;
  render();
  // The page the focus was in is covered now; Back is the one thing left to press there.
  if (strayed && document.activeElement === frame) backButton.focus();
}

backButton.addEventListener("click", show);

takeOverButton.addEventListener("click", () => {
  retaking = true;
  stream?.close();
});

/** What is still open, as counts the reviewer can act on: questions first, then unsent, with the agent, done. */
/** The numbers of the notes, in the margin's order, that meet a test. */
function numbered(test) {
  return allNotes().flatMap(({ entry, sent }, index) => (test(entry, sent) ? [index + 1] : []));
}

/**
 * "2 notes, 1 answer": each count that is not zero, named for its number.
 * @param {[number, string, string][]} counts
 */
function counted(counts) {
  return counts
    .filter(([n]) => n > 0)
    .map(([n, one, many]) => `${n} ${n === 1 ? one : many}`)
    .join(", ");
}

/** What Send sends, the reviewer's answers to questions counted apart. */
function unsentWords() {
  const answers = pending.filter((entry) => entry.answers !== undefined).length;
  const notes = pending.length - answers;
  return counted([
    [notes, "note", "notes"],
    [answers, "answer", "answers"],
  ]);
}

/** How the agent has answered so far, and what it still holds. */
function answerWords() {
  const by = (status) => chat.filter((entry) => entry.reply?.status === status).length;
  return counted([
    [chat.filter((entry) => !entry.reply).length, "with your agent", "with your agent"],
    [by("done"), "done", "done"],
    [by("declined"), "declined", "declined"],
    [by("question"), "question", "questions"],
  ]);
}

/** Every reason Approve waits, in one sentence, naming the notes it waits on. */
function approveWaits(working) {
  const list = (ns) =>
    `${ns.length === 1 ? "note" : "notes"} ${ns.slice(0, -1).join(", ")}${ns.length > 1 ? " and " : ""}${ns.at(-1)}`;
  const questions = numbered((entry, sent) => sent && unanswered(entry));
  const unsent = numbered((_, sent) => !sent);
  const yours = [
    ...(questions.length ? [`answer ${list(questions)}`] : []),
    ...(unsent.length ? [`send or remove ${list(unsent)}`] : []),
  ];
  const waits = [
    ...(working ? ["your agent finishes"] : []),
    ...(yours.length ? [`you ${yours.join(" and ")}`] : []),
  ];
  return waits.length ? `Approve opens once ${waits.join(", and ")}.` : "";
}

// On a phone Aa is the bar's ⋯, which holds End review too, so its name says so.
const textSizeButton = document.getElementById("textSizeButton");
const narrow = matchMedia("(max-width: 599px)");
const nameMore = () =>
  textSizeButton.setAttribute(
    "aria-label",
    narrow.matches ? "More: text size, end review" : "Text size",
  );
narrow.addEventListener("change", nameMore);
nameMore();
endMore.addEventListener("click", () => {
  document.getElementById("textSizePanel").hidePopover();
  endButton.click();
});

questionLink.addEventListener("click", () => {
  const [first] = numbered((entry, sent) => sent && unanswered(entry));
  if (first) focusNote(first);
});

for (const [id, step] of /** @type {[string, number][]} */ ([
  ["changePrev", -1],
  ["changeNext", 1],
])) {
  document.getElementById(id).addEventListener("click", () => {
    changeAt = changeAt === -1 && step === -1 ? shownChanged - 1 : changeAt + step;
    changeAt = ((changeAt % shownChanged) + shownChanged) % shownChanged;
    post({ type: "change", i: changeAt });
    setText(changedLine, `Change ${changeAt + 1} of ${shownChanged}`);
  });
}

/** Opens the dialog on the page as shown now: one that reloads behind it was not read. */
function openEndDialog() {
  askedRevision = arrivedRevision;
  endDialog.showModal();
}

approveButton.addEventListener("click", () => {
  document.getElementById("endTitle").textContent = "Approve this page?";
  document.getElementById("endText").textContent =
    "Your agent is told the page is done and stops waiting for notes.";
  endGo.hidden = true;
  endDiscard.hidden = true;
  endApprove.hidden = false;
  endApprove.disabled = false;
  openEndDialog();
  endApprove.focus();
});

endButton.addEventListener("click", () => {
  endGo.hidden = false;
  const count = pending.length + (writing() ? 1 : 0);
  const waits = chat.some((entry) => unanswered(entry))
    ? "Your agent is still waiting for an answer."
    : verdictWaits();
  endApprove.disabled = waits !== "";
  document.getElementById("endTitle").textContent = count
    ? `Send ${count} ${count === 1 ? "note" : "notes"} and end?`
    : "End this review?";
  document.getElementById("endText").textContent = count
    ? `${count === 1 ? "One note is" : `${count} notes are`} still waiting here. Ending sends ${count === 1 ? "it" : "them"} unless you discard ${count === 1 ? "it" : "them"}.`
    : waits
      ? `${waits} Ending now stops the review without a verdict.`
      : "Approve tells your agent the page is done. End stops the review without a verdict.";
  endGo.textContent = count ? `Send and end` : "End review";
  endDiscard.hidden = count === 0;
  // A verdict over notes still unsent would contradict them, so it is offered only with none left.
  endApprove.hidden = count > 0 || chat.some((entry) => unanswered(entry));
  // A decision is ink, as Send is; the accent is for writing a note.
  endGo.classList.toggle("hw-btn--primary", count > 0);
  openEndDialog();
});

endDialog.addEventListener("close", async () => {
  const choice = endDialog.returnValue;
  // Spent once read: Escape in WebKit and Firefox closes the next one with the last choice standing.
  endDialog.returnValue = "";
  if (choice !== "end" && choice !== "discard" && choice !== "approve") return;
  // Discarding drops the note being edited and the one in the card along with the rest.
  if (choice === "discard") {
    editingNote = null;
    closeCompose(false);
  }
  // What the reviewer last typed is what goes, even if they ended mid-edit.
  if (choice === "end" && !((await saveEdit()) && (await addWritten()))) return;
  problem = null;
  try {
    // As with Send, what ending changed reaches this page on the event stream: the notes, then the end.
    await api("POST", `/api/${key}/end`, {
      by: "user",
      // Approve names no notes, so the server refuses it over one that arrived behind the dialog.
      ...(choice === "approve"
        ? { verdict: "approved", revision: askedRevision }
        : { drafts: choice === "end" ? "send" : "discard" }),
    });
  } catch (error) {
    problem = `Could not ${choice === "approve" ? "approve" : "end"} the review: ${error.message}`;
    notesChanged();
  }
});

const sendForm = /** @type {HTMLFormElement} */ (document.getElementById("sendForm"));

/** True from a press of Send until what it sends is settled, so a second press sends nothing twice. */
let gathering = false;

/** True while the card holds words the reviewer has not added; ones on their way to the server are. */
function writing() {
  return Boolean(composing) && !adding && cardText.value.trim() !== "";
}

/** Adds the note being written, if any, so what leaves with Send or End is all the reviewer wrote. */
async function addWritten() {
  return !writing() || (await addNote());
}

/** The send key: adds the note being written, if any, then sends whatever Send would. */
async function sendNow() {
  if (adding || !(await addWritten())) return;
  if (!sendButton.disabled) sendForm.requestSubmit();
}

// The reviewer's text size, on top of their browser's own default, kept by this browser for the next
// review. Set before the house's radiogroup.js reads which step is checked, on DOMContentLoaded.
const TEXT_SIZE_KEY = "textSize";
try {
  const kept = localStorage.getItem(TEXT_SIZE_KEY);
  if (kept && textSize.querySelector(`[data-size="${CSS.escape(kept)}"]`))
    for (const step of textSize.querySelectorAll("[role=radio]"))
      step.setAttribute("aria-checked", String(step.getAttribute("data-size") === kept));
} catch {
  // No storage, as in a private window: every review starts at the default.
}
// A rendered Markdown page is this review's own, in the house reading styles, so the reviewer's size
// reaches it too; an HTML page keeps the sizes its author set.
const frameTextSize = () =>
  /\.(md|markdown)$/i.test(session?.fileName ?? "")
    ? (document.documentElement.dataset.textSize ?? "m")
    : undefined;

textSize.addEventListener("change", () => {
  const size = textSize.querySelector("[aria-checked=true]")?.getAttribute("data-size") ?? "m";
  document.documentElement.dataset.textSize = size;
  if (frameTextSize()) post({ type: "text-size", size });
  try {
    localStorage.setItem(TEXT_SIZE_KEY, size);
  } catch {
    // Kept for this page only.
  }
});

// The same keys in the chrome itself, outside the fields it has the reviewer type in.
document.addEventListener("keydown", (event) => {
  if (event.defaultPrevented || composes(event) || event.altKey || endDialog.open) return;
  if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
    event.preventDefault();
    sendNow();
  } else if (
    event.key.toLowerCase() === "a" &&
    !event.metaKey &&
    !event.ctrlKey &&
    // Annotate off closes the card, so A never fires while a note is being written.
    !composing &&
    !(event.target instanceof HTMLTextAreaElement)
  ) {
    event.preventDefault();
    annotateSwitch.click();
  }
});

sendForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (pending.length === 0 || gathering) return;
  gathering = true;
  try {
    if (!(await saveEdit())) return;
    // One the server refuses, as past the most it holds unsent, stays in the card with the reason, and
    // the rest go: held back too, they would leave the reviewer no way to make room for it.
    await addWritten();
  } finally {
    gathering = false;
  }
  sending = pending.map((draft) => draft.id);
  problem = null;
  render();
  try {
    // The sent notes arrive on the event stream, in order with the agent's replies to them, and
    // that event renders them. A refetch here raced the stream: it emptied the margin until it
    // landed, and one answered before a reply but read after it wiped the reply off its note.
    await api("POST", `/api/${key}/prompts`);
  } catch (error) {
    problem = `Could not send: ${error.message}`;
    sending = null;
    notesChanged();
  }
});

let adding = false;
card.addEventListener("submit", (event) => {
  event.preventDefault();
  addNote();
});

/** Adds the note in the card; true when the server kept it and the card closed. */
async function addNote() {
  const prompt = cardText.value.trim();
  if (!composing || prompt === "" || adding || connection !== "live") return false;
  // The instruction is this textarea's value; the other fields are copied by name from the target
  // the artifact proposed, so nothing else it sent rides along and nothing it sent can displace
  // `prompt`. This is the only path that adds a note, and it runs only on the reviewer's submit;
  // the server stamps it, so the moment the reviewer wrote it survives a batched send.
  const { selector, lines, tag, text, target, answers } = composing.note;
  adding = true;
  const kept = await changeDrafts("add the note", "POST", `/api/${key}/drafts`, {
    draft: { selector, lines, tag, text, target, answers, prompt },
    structure: composing.structure,
    blocks: shownBlocks,
  });
  adding = false;
  // A note the server did not take stays in the card, still typed, beside the reason.
  if (kept) closeCompose(true);
  else {
    cardProblem = problem;
    problem = null;
    render();
  }
  return kept;
}
cardText.addEventListener("input", renderReason);
cardText.addEventListener("keydown", (event) => {
  if (composes(event)) return;
  if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
    event.preventDefault();
    sendNow();
  } else if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    card.requestSubmit();
  } else if (event.key === "Escape") {
    // Handled here, so said to be: an Escape left unhandled goes on to the browser, which on macOS
    // offers it to its menus, and a headless browser froze whole doing so on the second Escape.
    event.preventDefault();
    cancelNote();
  }
});
cardCancel.addEventListener("click", cancelNote);

/**
 * Closes the card once the key or press that asked has been handled: inside its listener Firefox gives
 * the frame just shown no focus, and the reviewer's next Tab went to the chrome instead of the page.
 */
function cancelNote() {
  queueMicrotask(() => closeCompose(true));
}

const noteOpen = () => composing !== null || editingNote !== null;

/**
 * Gives a note field the focus only once the page under review is out of the wrapper's document, where
 * it can take no focus and hear no key. A page can call focus() at any moment and every engine then
 * moves the reviewer's keys into it; putting them back after that move is a race the page can win for
 * a key, so the note waits instead, and the page comes back when it is done (docs/THREAT-MODEL.md).
 */
function intoNote(field) {
  taken = field;
  if (out) field.focus();
  else if (!unloaded) unload();
}

/** Has the wrapper put about:blank in the page's place, and the note waits for it to say so. */
function unload() {
  unloaded = true;
  strayed = false;
  announced = false;
  unloads += 1;
  // Published for the same reason as ready: what acts on the page, a test, waits for the one shown in
  // its place, which says so with `shown` from another frame's event loop.
  document.body.dataset.page = "out";
  render();
  // A wrapper that has not announced itself was never asked to show a page, and is not until the note
  // is done.
  if (wrapperReady) frame.contentWindow.postMessage({ type: "unload", n: unloads }, wrapperOrigin);
  else pageOut();
}

/** The page is out, so the note gets the focus; a field closed or rebuilt meanwhile leaves it to the note still open. */
function pageOut() {
  out = true;
  if (taken?.isConnected && !taken.closest("[hidden]")) taken.focus();
  else focusFrame();
}

/** Gives the frame the focus, or the open note, which takes it only once the page is out. */
function focusFrame() {
  const field = composing ? cardText : marks.querySelector(".mark-edit-text");
  if (field) intoNote(/** @type {HTMLElement} */ (field));
  else frame.focus();
}

// The wrapper is served under the loopback name this page is not, which makes it another origin, so
// no click or key in this chrome activates it, and another site, so Chromium gives it a process of
// its own and the page under review stays an out-of-process frame whose timers run at full rate.
// It is set from here rather than the markup, so it cannot announce itself before this script listens.
// A first load that ends without the wrapper announcing itself was refused (an error page stands in
// its place, and nothing else would ever replace it), so it is loaded once more; the page under
// review gets the same one chance in `pageLoaded`. The load is judged through this window's own
// message queue, behind the wrapper's message already in it, since WebKit and Firefox fire a frame's
// load event ahead of the messages it posted, and reloaded every healthy wrapper. This listener acts
// once, so a wrapper is loaded twice at most: never a loop, never a dead end.
frame.addEventListener("load", () => postMessage({ type: "wrapper-loaded" }, location.origin), {
  once: true,
});
frame.src = `${wrapperOrigin}/wrapper.html`;
boot();
