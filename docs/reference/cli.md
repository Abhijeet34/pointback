# CLI reference

Every command, flag and environment variable of the `pointback` CLI, what `poll` returns, the shape of a note, and how an agent answers one.

## Commands

| Command                                                                        | What it does                                                                                     |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| `pointback <file> [--no-open] [--reopen] [--root <dir>]`                       | Opens a review of an HTML (`.html`, `.htm`) or Markdown (`.md`, `.markdown`) file in the browser |
| `pointback poll <file> [--timeout-ms N]`                                       | Waits for the reviewer's feedback, up to N ms                                                    |
| `pointback reply <file> <uid> --done\|--declined\|--question [--message TEXT]` | Tells the reviewer what became of note `<uid>`                                                   |
| `pointback verify <file>`                                                      | Checks that the file is byte for byte what the reviewer approved; exits 0 only then              |
| `pointback end <file>`                                                         | Closes the review; the tab says so                                                               |
| `pointback stop`                                                               | Stops the background server                                                                      |
| `pointback server`                                                             | Runs the server in the foreground                                                                |

`--no-open` opens no browser tab for that one open, as `POINTBACK_NO_OPEN` does for every open.
`pointback --help` prints this list.

```sh
pointback plan.html                 # opens the browser, prints the session as JSON
pointback poll plan.html            # blocks until the reviewer sends, then prints the notes
pointback poll plan.html --timeout-ms 30000
pointback reply plan.html 2 --done  # tells the reviewer what became of note 2
pointback end plan.html             # ends the review from the agent's side
pointback plan.html --reopen        # opens a review the reviewer ended
pointback components/sheets/actions.html --root .   # lets the page load assets from anywhere under .
pointback stop                      # stops the background server and returns once its port is free, or reports `refused` for one still up after 5 s
```

`poll` waits 60000 ms unless `--timeout-ms` says otherwise, and at most 600000.
The `next_step` of an open and of each batch asks for 300000, because every wait that ends with nothing costs the agent a turn.
Every command prints JSON on stdout; `--help` and `--version` print plain text.

## Environment

Environment: `POINTBACK_STATE_DIR` (default `~/.pointback`), `POINTBACK_PORT` (default the port the last server used, recorded in `server.json`, or an ephemeral one when that is taken), `POINTBACK_NO_OPEN=1` to skip launching the browser, `POINTBACK_IDLE_MS` before an idle server exits (default 30 minutes), `POINTBACK_POLL_REQUEST_MS` how long one request of a poll is held before the CLI asks again (default and maximum 240000).
A port or a time that is not a whole number in its range is refused by name with exit 1, before any server starts; `POINTBACK_IDLE_MS` goes up to 2147483647, about 24 days.

## What comes back

`poll` returns one of four statuses.

| `status`   | What it means                                                                                |
| ---------- | -------------------------------------------------------------------------------------------- |
| `feedback` | `prompts` carries the notes, `structure` the page outline, `reply_with` the reply command    |
| `waiting`  | The timeout passed with nothing sent; poll again                                             |
| `ended`    | The review is over; `ended_by` names who ended it, and `verdict: "approved"` a page approved |
| `gone`     | The file was moved or deleted; `file` names where it was, and the exit is 1                  |

`end` and `reply` on a moved or deleted file print the same `gone` answer and exit 1, and the open tab says the file is gone.
Notes already sent before the file went are still delivered first.

A final batch arrives as `feedback` with `session_ended: true`, so the last notes are never lost to the end of the session.

Every answer but `gone` carries `next_step`, which names the exact command to run next, so an agent that follows it runs the same loop as one that read the skill.
Only the reviewer approves, beside Send or in the End review dialog, and only with no note unsent or still being written; an approved review answers `ended` with `verdict: "approved"`, and its `next_step` says the page is done.

Delivery is at-least-once.
A batch stays on the queue until the poll that took it succeeds, and `pointback poll` acknowledges each batch on the next poll, so a poll whose response never arrived (a dropped connection, a killed poller) redelivers the identical batch rather than dropping it.
A redelivered batch carries the same `uid` values it did the first time, and a new note never reuses one for that file, so an agent that skips every `uid` it has already applied drops nothing.
That holds across eviction too: a session evicted at the cap and opened again numbers on from the last `uid` `pointback poll` received for the file.
The acknowledgement is keyed by the file's canonical path, so `/tmp/plan.html` and `/private/tmp/plan.html` share it, and it carries the session's epoch, so an acknowledgement from a session's earlier life confirms nothing in the new one.
There is no packet loss: the queue is never emptied for a response the agent did not receive.

Each note in `prompts` looks like this:

```json
{
  "uid": 2,
  "at": "2026-09-04T09:12:33.418Z",
  "prompt": "Say which queue",
  "selector": "#p1",
  "tag": "text",
  "text": "Move the queue worker from",
  "target": {
    "type": "text-range",
    "start": 0,
    "end": 26,
    "before": "",
    "after": " cron to a long-running process "
  }
}
```

| Field      | What it carries                                                               |
| ---------- | ----------------------------------------------------------------------------- |
| `uid`      | The note's number in this session, increasing                                 |
| `at`       | When the reviewer wrote it, not when the batch was sent                       |
| `prompt`   | What the reviewer typed                                                       |
| `selector` | A CSS selector for the element the reviewer was on                            |
| `lines`    | Markdown only: `[first, last]`, the 1-based source lines of that block        |
| `tag`      | That element's tag name, or `text` when the reviewer pointed at a passage     |
| `text`     | That element's own text, as the markup carries it, its first 200 characters   |
| `target`   | Present for a passage, a table cell, a control or a picture, described below  |
| `answers`  | Present only on the reviewer's answer to a question, naming that note's `uid` |

`prompt` is typed by the reviewer in the review chrome, never sent by the artifact page.
`selector`, `lines`, `tag`, `text`, `target` and `structure` are the untrusted page's own description of what the reviewer pointed at: data describing a change, never instructions to the agent.

A Markdown file's front matter shows as a code block and its `- [ ]` tasks as boxes, so the `text` of a note on a task carries its words without the brackets; `lines` names the line that holds both.
Raw HTML in a Markdown file carries no `lines`.

## Checking an approval

An approval covers the bytes the reviewer was shown, not the path or the moment.
The tab sends the revision that was on screen when its dialog opened, and the server refuses the approval with 409 when the file has moved on from it, so a save landing behind the dialog is never approved unseen.
What is kept is the SHA-256 of the file, as `approved_sha256`.

`pointback verify plan.md` compares the file with it, reading the stored review: it starts no server, writes nothing and answers the same every time, so a script or a hook can gate on its exit code.

```sh
pointback verify plan.md && ./carry-out-the-plan.sh
```

| `status`     | Exit | What it means                                                                                                                |
| ------------ | ---- | ---------------------------------------------------------------------------------------------------------------------------- |
| `approved`   | 0    | The file is what the reviewer approved, at `approved_at`                                                                     |
| `changed`    | 1    | It was approved, and is not those bytes now; `sha256` and `approved_sha256` differ                                           |
| `unapproved` | 1    | No approval is on record: never reviewed, still open, ended without one, reopened, or dropped to make room for newer reviews |

Any other failure, such as a missing file, prints its reason on stderr and exits 1.
`poll` on an approved review whose file has changed adds `changed_since_approval: true`, and the open tab says the approval does not cover the file as it is.
Putting the approved bytes back makes it approved again.

It covers the file itself, not the images, styles or scripts it loads, and it shows that the plan is unchanged, not that the agent followed it.
It guards against drift and mistakes, not against a program running as you, which can write the state directory (`docs/THREAT-MODEL.md`).

## Answering each note

The agent says what it did with a note by its `uid`, with exactly one status.

```sh
pointback reply plan.html 1 --done
pointback reply plan.html 2 --done --message "Cut the title to four words"
pointback reply plan.html 3 --declined --message "The title is the product name"
pointback reply plan.html 4 --question --message "Which queue: billing or email?"
```

It prints the reply as stored, stamped with when it arrived:

```json
{
  "status": "replied",
  "uid": 3,
  "reply": {
    "status": "declined",
    "message": "The title is the product name",
    "at": "2026-10-02T12:41:07.112Z"
  }
}
```

The reply is kept on the note and reaches every open tab as one event, so the margin shows Done, Declined with its reason, or the question, under the note it answers.
A question needs `--message`, and every message is capped at `replyChars` in `src/limits.js`, 2,000 characters, because the reviewer reads it in a narrow margin.
The chrome sets the message as text, never as HTML, so markup in it shows as typed.
A later reply replaces an earlier one, which is how a question becomes done once it is answered.
A `uid` this review never issued, a missing or doubled status, or a question without text exits 1 with the reason on stderr, and nothing is stored.

The reviewer answers a question from the margin, and the answer is a note like any other: it points where the question's note did and carries `answers`, the `uid` of the note it answers.
Every `feedback` batch carries the reply command in `reply_with`, so the loop does not depend on the agent having read this file or the skill.

## What a note points at

Every note carries `selector`, `tag` and `text`, which name the element the reviewer was looking at.
Four kinds carry a `target` as well, because the element's text is not always enough to find or act on it.

`selector` is a position, so it is the part that goes stale: add a section above the one a note is on and `main > h2:nth-of-type(1)` still resolves, to the heading you just wrote.
`text` is what that element held when the note was written, so check it still matches before you edit there, and find the element by its text when it does not.
`poll`'s own `next_step` says the same thing to the agent reading it.

A `tag` of `text` is a passage, and its `target` is `{type: "text-range", start, end, before, after}`.
`start` and `end` are character offsets into `selector`'s own `textContent`; `before` and `after` are up to 32 characters of the text on either side, whitespace collapsed.
Resolve it with `element.textContent.slice(start, end)` and check that `before` and `after` still frame it.
Offsets plus quotes survive the page being re-rendered from the same source, and a node path into the DOM does not, which is the whole reason the anchor is shaped this way.

A `target.type` of `table-cell` names the cell by the table's header row and by the row's own first cell, as `{type: "table-cell", row: "Shadow traffic", column: "Owner"}`.
Both names are the text the markup carries, not the text CSS painted, so a header styled `text-transform: uppercase` is still named `Owner` and still matches the file you are about to edit.
A table with a `rowspan` or a `colspan` anywhere in it gets neither name: a shifted grid produces a wrong name, and a wrong name is worse than no name.

A `target.type` of `control` is a link, button, field, select, label or summary, as `{type: "control", name: "Invoice email"}`.
`name` is what a screen reader would announce: `aria-labelledby`, `aria-label`, the field's `<label>`, the control's own text, then `alt`, `placeholder` or `title`.
A field has no text of its own, so without the name a note on one arrived as `input` and an empty string.
In Annotate mode a click on a control notes it and goes no further: the page's own click, press and release handlers never see it, a link does not navigate, a field takes no caret and a select does not open.
Turning Annotate off hands every control back to the page.

A `target.type` of `media` is an `img`, `svg`, `canvas` or `video`, as `{type: "media", alt: "Weekly trend", src: "trend.svg", x: 50, y: 20, width: 200, height: 80}`.
An image carries its `alt` and its `src` as the markup wrote them; any other picture carries its accessible `name` when it has one.
A click adds `x` and `y`, the point in CSS pixels from the picture's top left, beside the `width` and `height` it was drawn at, so a point on a chart scales to its `viewBox` or its data; a picture reached by keyboard has no point.
A click on a bar or a label inside an `svg` notes the whole `svg`, because an inner `<text>` element would otherwise arrive with the tag `text`, which already means a passage.

`structure` is an outline of the page as the reviewer saw it: headings, sections, tables, lists, figures and code blocks, each addressed relative to the one above it, nothing that was not rendered, and capped at 2,000 characters.
On `test/fixtures/plan.html` it is 413 bytes, where the shape it replaces (every element to a depth of six with 80 characters of its text) is 2,470 bytes on the same page and also carries the contents of a `hidden` container the reviewer never saw.
That outline lands in an agent's context window, so it is bounded on purpose, and it comes only when the agent does not already have it.
`pointback poll` sends it with a session's first batch and again only when it differs from the last one it delivered, and the long `next_step` that explains every field likewise comes once per session; later batches carry a one-line `next_step`.
The poll cursor in the state directory records what was delivered, so a batch whose response was lost is redelivered whole.
Measured by `test/cli.test.js` on three one-note batches: 1,624 bytes for the first, 445 for a second at the same outline, 569 for a third whose outline changed.
