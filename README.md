# pointback

Point at anything on a rendered HTML page and the agent that made it gets your note with the exact target. Local-first.

For one person reviewing an HTML or Markdown page that a coding agent wrote, and for the agent that has to act on the review.
You click an element, select a passage or land on a table cell, write a note, and the agent receives it as JSON with the CSS selector and visible text of what you pointed at.

## Requirements

Node 24 or newer, and a browser to review in.

## Install

```sh
npm install -g pointback     # puts `pointback` on your PATH
```

To run one review without installing, use `npx pointback plan.html`.

`parse5` and `markdown-it` are the only runtime dependencies, each pinned to an exact version; `THIRD-PARTY-NOTICES.md` carries their licences and those of the packages they bring.
To work on pointback rather than with it, clone the repository and follow the steps in [Develop pointback](docs/how-to/develop.md).

[Getting started](docs/getting-started.md) installs the Claude Code skill that teaches an agent the whole loop.

## Usage

The agent opens a review, waits for your notes, and answers each one:

```sh
pointback plan.html                 # opens the page in a browser tab
pointback poll plan.html            # waits until you send, then prints your notes
pointback reply plan.html 2 --done  # tells you what became of note 2
```

Every command prints JSON on stdout; `--help` and `--version` print plain text.
Opening a file prints where the review is and what to do next:

```json
{
  "session": {
    "file": "/abs/plan.html",
    "url": "http://127.0.0.1:PORT/session/KEY#TOKEN",
    "status": "opened"
  },
  "next_step": "Run `pointback poll plan.html` and wait; it returns the reviewer's annotations as JSON."
}
```

## Configuration

Five environment variables, all optional:

| Variable                    | What it sets                                                     | Default                            |
| --------------------------- | ---------------------------------------------------------------- | ---------------------------------- |
| `POINTBACK_STATE_DIR`       | Where state is kept                                              | `~/.pointback`                     |
| `POINTBACK_PORT`            | The server's port                                                | the last server's, or any free one |
| `POINTBACK_NO_OPEN`         | Set to open no browser tab                                       | unset                              |
| `POINTBACK_IDLE_MS`         | How long an idle server waits before it exits                    | 1800000 (30 minutes)               |
| `POINTBACK_POLL_REQUEST_MS` | How long one request of a poll is held before the CLI asks again | 240000, which is also the maximum  |

## Limits

Three things it never does: it never sends the page anywhere, it never edits the page on the reviewer's behalf, and it is never a multi-person tool.
One person, one agent, one local file.

The file is HTML or Markdown.
A `.md` or `.markdown` file is rendered with [markdown-it](https://github.com/markdown-it/markdown-it) in the house reading styles, raw HTML in it included, and a note on it also carries the first and last line of the block it points at, so the agent can edit the source without searching for it.
Any other file is refused with a message and exit 1, because a `.txt` served as HTML runs into one paragraph and every note on it would point nowhere useful.

The process opens no outbound connection, ever; `test/egress.test.js` proves it across the whole slice.

## Documentation

- [Getting started](docs/getting-started.md): one review from install to the agent's answers, the Claude Code skill, and serving assets from a wider `--root`.
- [Review a page](docs/how-to/review-a-page.md): pointing at elements, passages, cells and charts, by mouse or by keyboard.
- [CLI reference](docs/reference/cli.md): every command, flag and environment variable, the four `poll` statuses, the shape of a note and how to answer it.
- [Architecture](docs/architecture.md): how the daemon, the review chrome and the page under review are kept apart, and what the tab does while a review is open.
- [Develop pointback](docs/how-to/develop.md): the gate, the browser suites, the platform matrix and the vendored house design files.
- [Threat model](docs/THREAT-MODEL.md): what pointback defends, against whom, and which reports are in scope.
- [Git and delivery workflow](docs/GIT-WORKFLOW.md): how a change reaches `main`, how a release is cut, and how one is withdrawn.
- [Engineering notes](docs/ENGINEERING-NOTES.md): the measurements, run ids and incidents behind the rules in `AGENTS.md`.

## Contributing, security and support

[`CONTRIBUTING.md`](CONTRIBUTING.md) says what a pull request needs, and `AGENTS.md` holds this project's own build and test rules.
Report a vulnerability privately through [the repository's Security tab](https://github.com/Abhijeet34/pointback/security/advisories/new), and never in a public issue.
[`SECURITY.md`](SECURITY.md) carries the route and the response times one maintainer will actually meet, and [`docs/THREAT-MODEL.md`](docs/THREAT-MODEL.md) says what is in scope.
[`SUPPORT.md`](SUPPORT.md) says where a bug report, a feature request or a question goes, and [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) applies to every project space.

## Licence

Apache-2.0.
The full text is in `LICENSE`, and `THIRD-PARTY-NOTICES.md` lists the licences of the dependencies shipped with the package.
