# Getting started with pointback

By the end you will have run one review from install to the agent's answers, taught Claude Code the loop, and opened a page whose assets sit above its own folder.

## What you need

Node 24 or newer, and a browser to review in.
`node --version` prints the version you have.

## 1. Install pointback

```sh
npm install -g pointback     # puts `pointback` on your PATH
```

Or take it one review at a time, with no global install:

```sh
npx pointback plan.html
```

`pointback --version` prints the installed version, which shows it worked.

## 2. Teach the agent the loop

For Claude Code, [`skills/pointback/SKILL.md`](../skills/pointback/SKILL.md) teaches the agent the whole loop: open, poll, apply, reply.
It is one file and is not in the npm package; save it as `~/.claude/skills/pointback/SKILL.md`, or under a project's own `.claude/skills/pointback/`.

## 3. Open a page and point at it

The agent writes a page, runs `pointback plan.html`, and a browser tab opens with the page inside a small review chrome.
Annotate is on when the tab opens, and the reviewer points: at an element, a button or a field by clicking it or Tabbing to it, at a passage by selecting the text, at a table cell by landing on it, at a spot on a chart by clicking it.
Each note is a numbered pin on the page and the same number in the margin; pressing either one leads to the other, and a note not yet sent can be edited where it stands.
[Review a page](how-to/review-a-page.md) covers pointing in detail, by mouse and by keyboard.

## 4. Read the notes

The agent runs `pointback poll plan.html` and receives each note as JSON with the element's CSS selector, tag name and visible text, plus the anchor that finds a passage or a cell again after the page has been rewritten.
`poll` waits 60000 ms unless `--timeout-ms` says otherwise, and at most 600000.
The `next_step` of an open and of each batch asks for 300000, because every wait that ends with nothing costs the agent a turn.

## 5. Answer each note

Once it has acted on a note, the agent runs `pointback reply plan.html 2 --done`, or `--declined` or `--question` with a `--message`, and the reviewer reads the answer on that note.
When the agent rewrites the file, the open tab reloads to the new page and keeps the reviewer where they were reading.
When the reviewer is done, End review closes the loop and sends whatever is still queued in the same step.

## 6. Serve assets from a wider root

The page loads its own stylesheets, scripts and images from the review's root, which is the file's own folder unless `--root <dir>` names a wider one that holds it.
A page that links `../components.css` and `../../exports/variables.css`, as a design system's component sheet does, renders unstyled under the default because both files sit above its folder; `--root` at the repository's top makes them reachable.

```sh
pointback components/sheets/actions.html --root .   # lets the page load assets from anywhere under .
```

When the page loads anything from outside the root, named in its markup or in a CSS `url()` or `@import` in the page or in a stylesheet under the root, the open output lists it under `refused_assets` and its `next_step` says to open again with `--root`, and the tab says the same to the reviewer once, above the status line, and again when a save changes which files those are.
The root is resolved to its real path when the review opens, so a symlinked spelling cannot stretch it, and nothing outside it is served: not by `../`, not by an encoding, not by a symlink inside it that points out.
Every open sets the root again, so opening the file without `--root` goes back to its folder.
The root is also everything the page under review can load, so name the narrowest folder that holds its assets.

## Where to go next

- [Review a page](how-to/review-a-page.md): every way to point, and the keyboard map.
- [CLI reference](reference/cli.md): every command, flag and environment variable, what `poll` returns, and how to answer a note.
- [Architecture](architecture.md): how the daemon, the chrome and the page are kept apart.
