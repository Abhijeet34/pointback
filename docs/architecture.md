# Architecture

pointback is a CLI and a loopback daemon: the CLI is what the agent runs, the daemon serves the page under review to one reviewer's browser tab inside a review chrome, and the reviewer's notes come back to the agent as JSON.
This page says how the daemon, the chrome and the page under review are kept apart, and what the tab does while a review is open.

## Context

The agent that wrote the page runs the CLI, and one reviewer reads the page in a browser tab.
It reads one local file and the assets under that file's review root, and keeps its state in `~/.pointback` (`POINTBACK_STATE_DIR`).
The process opens no outbound connection, ever; `test/egress.test.js` proves it across the whole slice.

## Parts

The first CLI call starts a detached server bound to `127.0.0.1` only and records its port and a random capability token in `~/.pointback/server.json`, readable by the owner alone.
A restarted server takes the same port and token again while that port is free and its token has not been retired, which is what lets an open tab reconnect, and mints a fresh token whenever it has to take another port.
One daemon serves a state directory: a start claims it before loading any session, and a start that finds a live daemon there exits while its CLI goes on to that daemon, so commands an agent runs at once share one (`src/daemon-lock.js`).
Because the token outlives the process, whatever holds a dead daemon's port must never receive it: the CLI and the tab present it only to a server that first answers a fresh challenge keyed with it (`tokenProof` in `src/http-guard.js`).
There is one exception, for a daemon from 0.1.4 or earlier, which cannot answer the challenge: the CLI shows it the token once on `POST /shutdown` and retires the token whether or not it stopped (`stopServer` in `src/client.js`, scope in `docs/THREAT-MODEL.md`).
A retired token is never shown again, so while its recorded process is alive and its port still answers as this app, every open refuses with `the server on port N answers as pointback but did not stop, and a second daemon beside it would split this state directory; end the process listening on port N and retry (the record names pid P, which may since belong to another process)`, and `pointback stop` answers `{"status":"refused","pid":P,"port":N}` without signalling P.
Once that port stops answering, the next daemon mints a fresh token.
A process squatting the port with that answer receives a token that no running daemon accepts.
Every API call, from the CLI or from the chrome page, carries that token; the browser receives it in the URL fragment, which never reaches a server log.
A session is keyed by a hash of the file's canonical path, but that key opens nothing: the artifact bytes are served under a second random per-session token, and the store is a `Map`, so no key can resolve to an inherited property.
The page under review runs in a sandboxed iframe with an opaque origin, framed by a wrapper the daemon serves under the other loopback name (`pairedHost` in `src/http-guard.js`).
The page cannot read the chrome, cannot call the API, and reaches the chrome only through that wrapper, which relays each message stamped with its own `navigator.userActivation` rather than the page's; the chrome acts on a proposed target, a pin or a review key only while that stamp is active (`docs/THREAT-MODEL.md`).
The review script is inserted into the artifact as a DOM node through a real HTML parser, so nothing in the page's own markup can swallow or reshape it.
It goes last in the body, or, on a page with a `<base>` or a Content-Security-Policy in a `<meta>`, ahead of both in the head, where neither can move or refuse it; the policy still holds for everything of the page's own.
Such a page can load once more than another after a note, because the script there announces the page later.
Assets resolve within the review's root through a path check that survives encoded traversal, backslashes, unicode lookalikes, null bytes, absolute paths and symlink escape.
A font (`.woff2`, `.woff`, `.ttf`, `.otf`) is the one asset served with `Access-Control-Allow-Origin`, because the opaque origin makes every `@font-face` load a CORS request; any other file under the root, and the API, stay unreadable to the page's own script, so a stray `.env` beside the artifact cannot be read and sent out.
Each session is its own file under `sessions/` in the state directory, so a file save rewrites the one review it belongs to rather than every review the daemon holds.
Each write to a session file counts itself in the file, and before it replaces the file a daemon checks whether the file holds a readable session written more times than its own copy: if it does, the daemon takes that copy and refuses that one change, so a stale process cannot overwrite a note the reviewer sent.
`npm run bench` times exactly that save at 200 notes a session: when every session shared one `state.json` it wrote 0.22 MB in about 0.4 ms with 1 session held and 14.05 MB in about 17.5 ms with 64, and now it writes 0.21 MB in about 0.4 ms at every count from 1 to 64.
A `state.json` from an earlier version is split on the first start, and renamed to `state.json.migrated` only once every session in it reads back from its own file.
State is written to a temporary file and renamed, a temporary file a crash left behind is removed on the next start, and nothing but the owning user can read it.
POSIX says that in the mode bits, `0600` in a `0700` directory.
Windows has no such bits, so the state directory's ACL is reset to a single full-control entry for the current user and every file written inside inherits it.

## How a request flows

### While the review is open

The tab holds one WebSocket, `/api/<key>/events`, and the server sends a JSON message on it per event.
It was first a held `fetch` response, and a browser gives one host six HTTP connections, so the sixth review tab could not add a note and the seventh never loaded; a WebSocket does not count against those six.
A browser cannot put a header on a WebSocket, so the capability token travels as the offered subprotocol `bearer.<token>` and the server answers with `events`.
Every call the tab makes over HTTP gives up after 10 seconds and says so, so no add, edit or send leaves the reviewer waiting on nothing.
It carries seven things.

- **Live reload.** The server watches the artifact's directory, not its inode, so an editor's write-and-rename save still counts, and a burst of writes inside 100 ms is one change. Each change numbers a new revision; the tab reloads the artifact at that revision and puts the element the reviewer was reading back where it was on screen, so a section added above it does not push their line down the page. A reload that would interrupt a half-typed note waits until the note is added. A watch that fails says so on the page, and a daemon started again, or the next tab opened on the review, watches afresh and clears that notice.
- **Presence.** `waiting` when no poll is attached, `listening` while one is and for `pollGraceMs` in `src/limits.js` after one that ended with nothing, so the requests a long poll is made of read as one wait, `working` from the moment a poll takes a batch until the agent has replied to every note in it or the file goes. Working is bounded by `workingMaxMs` in `src/limits.js`, so an agent that took the feedback and never came back stops showing as working after three minutes. It never locks Send: a note sent while the agent works queues behind the batch it holds and arrives on its next poll.
- **Unsent notes.** A note is kept by the server the moment the reviewer adds it, so closing the tab, reloading it or restarting the daemon loses nothing, and every tab on the review shows the same list. Send hands every unsent note to the agent as one batch, which is why at most `promptsPerRequest` of them wait at once.
- **Replies.** The agent's answer to a note lands on that note as it is given, and the status line says when the agent has asked a question or answered every note. Every connect carries the sent notes with their replies, so a tab that was away catches up.
- **The handover.** Opening the file again while a tab shows the review opens nothing new, and the agent is told the review is already open; if that open names a different `--root`, the tab follows to the address the new root gives it rather than reloading into a 404. A second tab the reviewer opens themselves owns the artifact view; the older one is told the moment it happens and offers to take the review back, rather than finding out at the next save. Once a save leaves the older tab's page behind the file, its Annotate turns off, because a note made there would name an element of a page the file no longer holds; taking the review back, or reloading the tab, turns it on again. It never takes the review back on its own.
- **A gone file.** A file moved or deleted under review stops the page: Annotate, Send and End review turn off and the notice says why, and the file coming back turns Annotate on again, if the reviewer had wanted it on, and reloads the review where it was.
- **The end.** Ending from the tab confirms first, and when notes are queued the confirming action is to send them. The agent's own `end` leaves a queue sendable, because notes nobody can deliver are worse than a queue the agent picks up on its next check.

When the stream drops, the header says the tab is not connected and the notice says what happens next, once each; Send and End review turn off until it is back, as do a queued note's Edit, × and an open edit's Save, and a note being written stays in its card with Add note held until then.
It keeps trying, because a daemon that idled out or was stopped comes back at the agent's next command on the same port with the same token, and the tab picks the review up from there.
A tab opened while nothing answers waits the same way, including when the request for the review itself goes unanswered; only an answer makes it say it can no longer reach its review, an HTTP error or a health check that does not prove the token.
If something else took that port in the meantime and answers there, the tab cannot prove it holds the token it was given, so it says once that it is disconnected and promises no reconnection, and turns Annotate off, since nothing pointed at can be added from it; asking the agent to open the file again opens a fresh tab with the notes in it.

The agent's end, a gone file or another tab taking over never closes a card with words in it.
The card stays open with the reason on it, and Add note still keeps the note with the others.
Only the reviewer drops them: Cancel, Escape, Annotate off, or Discard and end.

The frame can leave the page under review too: a link followed with Annotate off, or an address with nothing at it, which the server answers inside a review with a short page in the house reading styles rather than JSON.
Only the page under review announces itself to the chrome, so a page that loads without doing so is covered, where the reviewer is looking, by a notice saying the frame went to a page that is missing or is not the file, with a button back to it.
A first load that comes back unannounced is asked for once more before that, and so is a first load of the frame the page sits in, because a load the network refused looks exactly like a page that went elsewhere.
While a note being written holds a reload back, a refused first load of the page gets the cover at once, without the second ask.
A refused file of the chrome's own, its script, a stylesheet or a font, reloads the tab once for that file, and a reload that would take a half-typed note with it waits until the note is added, saved or cancelled; it also waits while the browser is offline or the tab is not following its review, since the browser would refuse that reload too, and runs once both are back. A refused stylesheet of the page is asked for once more, so one connect the network refused leaves neither a dead chrome nor an unstyled page.
A page can call `focus()` on its own elements at any moment and take the keyboard, so every note, in the card, an answer or a margin edit, unloads the page before it takes the focus, with a line where the page was saying why.
The page comes back when the note is added or cancelled, at the reviewer's place, and after a note made by keyboard the next Tab moves on from its element; anything the page held in memory, such as a field typed into, starts over.
A page unloaded for a note whose file then goes stays covered, with a line saying there is no page to show, until the file comes back.

The cap on live tabs is `eventStreams` in `src/limits.js`, beside the caps on sessions, prompts and open polls.
A tab past it says too many review tabs are open, and follows its review once another closes.

## Constraints

A review is a bounded thing that ends, not state that piles up.
The daemon idles out after `POINTBACK_IDLE_MS` of no activity, and a review tab keeps it alive only while the reviewer is on it: the tab heartbeats while its page is visible and stops when it is hidden, so a review left open and walked away from releases the process rather than pinning it open for good.
Sessions are capped at `sessions` in `src/limits.js`; opening past the cap disposes the least-recently-active session, an ended review before a running one, so `sessions/` holds at most that many files no matter how many files have been reviewed.
A session with a tab open on it, a poll attached or within its grace, or notes not yet sent or received is never the one disposed; when every session held is one of those, the new open is refused with a line for each cause, saying how to clear it and which files it holds, and opening a file whose review is already held still works.
A batch whose every note has a reply counts as received, so a review the agent finished and stopped polling makes room.
After a hundred reviews on a long-lived machine, then, there is one small loopback daemon that exits on its own when idle, and a `sessions/` directory bounded to the most recent sessions, each holding that session's path and the notes sent in it.

## Known limits

The check and the replace are not a single atomic step, so the one-daemon lock is the real guarantee and the check catches a second writer only when one gets in.
It is never a multi-person tool: one person, one agent, one local file.
