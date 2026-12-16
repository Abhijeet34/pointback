# <picture><source media="(prefers-color-scheme: dark)" srcset=".github/brand/header-dark.svg"><img alt="pointback" src=".github/brand/header-light.svg"></picture>

Comment on elements of an HTML or Markdown page; your coding agent gets the exact selector.

When an agent writes you a plan, telling it "fix the third bullet" leaves it guessing which element you mean.
With pointback you click the element and type a note, like a pull-request comment on the page.

```text
you     on the review page, click "Ship on Friday", type "Which Friday?", press the Send 1 note button
agent   runs `pointback poll plan.md`, which waits for your notes and prints each one as JSON:
        your words, the element's CSS selector, and its line numbers in plan.md
agent   edits plan.md or asks back with `pointback reply`; the answer appears under your note
```

Try it on your own machine with Node 24 or newer: `npx pointback` on any Markdown file, or follow [Usage](#usage).
One reviewer, one local file, and nothing leaves your machine: see [Limits](#limits).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/review-dark.png">
  <img alt="Note 1 on Ship on Friday, the agent's question beside it" src="docs/images/review-light.png">
</picture>

- **No guessing.** Notes carry the CSS selector and text, a passage's exact characters, or a table cell's column.
- **Edits land on the right lines.** Markdown notes give the block's line numbers.
- **Every note gets an answer.** Done, Declined with a reason, or a question.
- **You keep your place.** When the agent saves its edit, the page reloads where you were reading.
- **You see what changed.** The next round marks every block the agent changed, added or moved since you sent.
- **Approve covers what you read.** If the file changes afterwards, the tab and `pointback verify` say it is no longer what you approved.

Use it for the long plans, reports, specs and docs pages an agent writes you as HTML or Markdown, from any agent that runs shell commands.
It is not for a framework app on a dev server, where your agent's own preview can map an element to its component, nor for one quick visual fix, where a screenshot says enough.

## Requirements

Node 24 or newer and a browser, on macOS, Linux or Windows; `node --version` prints your Node version.

## Install

Trying it needs no install: the steps under [Usage](#usage) run it with `npx`.
To keep `pointback` on your PATH, install it machine-wide:

```sh
npm install -g pointback
```

`parse5` and `markdown-it` are its only runtime dependencies, each pinned to one exact version.
`THIRD-PARTY-NOTICES.md` lists their licences and those of the packages they bring in.

## Usage

You can run the whole loop alone, playing both sides: the reviewer in the browser and the agent in a terminal.

1. Write a page and open it for review:

   ```sh
   mkdir pointback-try && cd pointback-try
   printf '# Launch plan\n\nShip the new billing page to every customer.\n\n- Ship on Friday\n- Email every customer\n- Watch the error rate for a day\n' > plan.md
   npx pointback plan.md
   ```

   A browser tab opens with the page, and the terminal prints where the review is:

   ```json
   {
     "session": {
       "file": "/home/you/pointback-try/plan.md",
       "url": "http://127.0.0.1:PORT/session/KEY#TOKEN",
       "status": "opened"
     },
     "next_step": "Run `pointback poll plan.md --timeout-ms 300000` and wait, with a longer timeout than that on the shell call; it returns the reviewer's annotations as JSON."
   }
   ```

1. In the tab, click "Ship on Friday", type `Which Friday? Give the date`, press Enter, then press **Send 1 note** at the bottom right.
1. In the terminal, take the note as the agent would:

   ```sh
   npx pointback poll plan.md
   ```

   ```json
   {
     "status": "feedback",
     "prompts": [
       {
         "uid": 1,
         "prompt": "Which Friday? Give the date",
         "selector": "main > ul > li:nth-of-type(1)",
         "lines": [5, 5],
         "tag": "li",
         "text": "Ship on Friday"
       }
     ]
   }
   ```

   The full answer also carries the page's outline and the exact reply command.

1. Answer the note, and watch the question appear under it in the tab:

   ```sh
   npx pointback reply plan.md 1 --question --message "This Friday or next?"
   ```

`npx pointback end plan.md` closes the review.
Opening a review starts a background server on 127.0.0.1 that exits after 30 idle minutes; `npx pointback stop` ends it now, and `--no-open` or `POINTBACK_NO_OPEN=1` opens the review without a browser tab.
The try writes only npm's cache and `~/.pointback`, where reviews are kept.

## Use it with your coding agent

For Claude Code, save the skill file that teaches the loop (open, poll, apply, reply); it is one file and not in the npm package:

```sh
curl -fsSL --create-dirs -o ~/.claude/skills/pointback/SKILL.md \
  https://raw.githubusercontent.com/Abhijeet34/pointback/main/skills/pointback/SKILL.md
```

Then ask Claude Code to review a page it wrote with pointback.
Any other agent that runs shell commands can follow the same loop: every `poll` answer says what to run next and how to reply.

| The agent runs                                         | You see on the note                   |
| ------------------------------------------------------ | ------------------------------------- |
| `pointback reply plan.md 1 --done`                     | Done                                  |
| `pointback reply plan.md 1 --declined --message "..."` | Declined, with the reason             |
| `pointback reply plan.md 1 --question --message "..."` | The question, to answer in the margin |

## Limits

- One reviewer, one agent, one local file; it is not a tool for a team reviewing together.
- HTML (`.html`, `.htm`) and Markdown (`.md`, `.markdown`) only; any other file is refused with a message and exit 1.
- It never edits the page; your agent does.
- Nothing leaves your machine: the review page is served on 127.0.0.1 only, and pointback never opens an outbound connection.
- The page loads its stylesheets, scripts and images only from its own folder, unless `--root` names a wider one.

## Documentation

- [Your first review, step by step](docs/getting-started.md): install, the Claude Code skill, and pages whose assets sit above their folder.
- [Pointing as a reviewer](docs/how-to/review-a-page.md): elements, passages, table cells and charts, by mouse or keyboard.
- [Every command, flag and setting](docs/reference/cli.md): the environment variables, what `poll` returns, the shape of a note and how to answer it.
- [How it is built](docs/architecture.md): how the server, the review tab and the page under review are kept apart.
- [What it defends against](docs/THREAT-MODEL.md): the threats in scope for a security report.
- [Working on pointback itself](docs/how-to/develop.md): the checks, the browser test suites and the platform matrix.
- [How a change ships](docs/GIT-WORKFLOW.md): from pull request to `main`, and how a release is cut or withdrawn.
- [Why the rules are what they are](docs/ENGINEERING-NOTES.md): the measurements and incidents behind the project's build and test rules.

## Contributing, security and support

[CONTRIBUTING.md](CONTRIBUTING.md) says what a pull request needs, and `AGENTS.md` holds the project's build and test rules.
Report a vulnerability privately through [the repository's Security tab](https://github.com/Abhijeet34/pointback/security/advisories/new), never in a public issue; [SECURITY.md](SECURITY.md) carries the route and the response times.
[SUPPORT.md](SUPPORT.md) says where a bug report, a feature request or a question goes, and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) applies to every project space.

## Licence

Apache-2.0.
The full text is in `LICENSE`, and `THIRD-PARTY-NOTICES.md` lists the licences of the dependencies shipped with the package.
