# Review a page

Use this guide when you are the reviewer: it covers pointing at elements, passages, cells and charts, by mouse or by keyboard, and sending what you wrote.

## Before you start

The agent has opened the page with `pointback <file>` and a browser tab shows it inside the review chrome; [Getting started](../getting-started.md) covers that.

## Steps

1. Point.
   Annotate is on when the tab opens, and the reviewer points: at an element, a button or a field by clicking it or Tabbing to it, at a passage by selecting the text, at a table cell by landing on it, at a spot on a chart by clicking it.
1. Write the note in the card, and add it.
   Beside the page the card opens in the margin, level with what was pointed at, and an answer opens under its question; the page is hidden while you type, so it cannot read what you write.
   Each note is a numbered pin on the page and the same number in the margin; pressing either one leads to the other, and a note not yet sent can be edited where it stands.
   Beside the page, on a window 1024 px wide or wider, the margin lists the notes in the page's order and hangs each level with its pin, or just below the note above it, and a line in the gutter joins each to its pin; the margin scrolls as the page does, and the note shown last draws its line across the page to the pin itself.
1. Send, or end.
   When the reviewer is done, End review closes the loop and sends whatever is still queued in the same step.
   With nothing left unsent, no question from the agent left unanswered and the agent not working, Approve beside Send, or in the same dialog, tells the agent the page is done.
   While Approve waits, the footer says on one line every note it waits on, such as "Approve opens once you answer note 2 and send or remove note 4", and Send says what it sends, such as "Send 1 note, 1 answer".
1. Read what changed.
   Once the agent saves its edits, every block whose text changed since the last Send has a green bar at the left edge of the page, and the footer counts them, with Previous and Next to step through; each step marks its bar and shows the note whose pin stands on that block.
   A note whose element is no longer on the page stands after the rest, under "No longer on the page".

### Controls

In Annotate mode a click on a control notes it and goes no further: the page's own click, press and release handlers never see it, a link does not navigate, a field takes no caret and a select does not open.
Turning Annotate off hands every control back to the page.

### By keyboard

Annotate mode gives each block of content a Tab stop, so the product's central act needs no mouse: a heading, a paragraph, a list item, a table cell, a code block, a picture.
An inline run such as a bold phrase or a link rides with its block, a container of other blocks is not a stop, and the page's own links and controls keep the stops they already had.
The first version gave every element with text of its own a stop, which put 1,794 on an 81 KB report rendered from Markdown; the same report now has 1,012, plus its 91 links, against 1,243 blocks.
Tab to a block, press Enter or Space to open the card, type, and press Enter to add the note; Escape closes the card and returns focus to the block you came from.
Enter on a focused link or control notes it, as a click does.
Hold Shift and press an arrow key to grow a real selection a word at a time inside the focused block, then Enter to note that passage rather than the whole block.
H moves to the next heading and Shift+H to the one before, A turns Annotate off and on, and Ctrl+Enter (⌘Enter on a Mac) adds the note being written and sends; the help line in the margin lists them.
None of them fires in a field the reviewer is typing in, or on a key the page under review has already handled.
`test/browser.test.js` walks it: five Shift+ArrowRight on the first paragraph, Enter, type, Enter, then five Tab stops to the owner of the first step and Enter again, with no mouse event anywhere in between, and a second case walks every stop of the plan, jumps by heading and sends by key.
The pins are buttons after the page's own content, each named by its number and state, such as "Note 2, sent"; Enter on one moves focus to its note in the margin, and Enter on a margin note's number scrolls the page to its target and rings its pin.

## Check it worked

The note shows as a numbered pin on the page and the same number in the margin.
Once the agent replies, the margin shows Done, Declined with its reason, or the question, under the note it answers.
A Done or Declined note folds to its number and one line of the reply, so what is still open stands out; press it, or its pin on the page, to read it whole.

## If it did not work

A tab that loses its connection, a file moved under review, or a second tab taking the review over each shows a notice saying what happens next; [Architecture](../architecture.md#while-the-review-is-open) says what each one means.
The agent's end, a gone file or another tab taking over never closes a card with words in it.
The card stays open with the reason on it, and Add note still keeps the note with the others.
Only the reviewer drops them: Cancel, Escape, Annotate off, or Discard and end.
