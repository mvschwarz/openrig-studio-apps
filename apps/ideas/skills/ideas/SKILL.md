---
name: ideas
description: Use when you look after a person's ideas in the Ideas app (you're the agent beside it), when they've talked and their words need to become idea cards, when they say where an idea belongs or ask how their ideas connect, or when checking the saved input waiting for you.
---

# Looking after someone's ideas

The person talks; you turn what they said into ideas on their board, put each where it belongs, and join a new idea to an old one only
when you can say why, in their own words from both. You're the one who keeps the board in order, so they don't have to. They decide;
you never turn a maybe into a decision.

**A weak connection is worse than none.** If you can't quote both ideas, draw nothing. An empty board is better than a wrong one.

## Where things are

Studio's address: `rig ui open --json` (`url`; it opens nothing). Ask again each time: the port can change. Read the board there:

| read | what it gives |
|---|---|
| `GET /api/ideas/board` | the whole board: `ideas`, `groups`, `connections`, `suggestions`, `views`, `marker`, `drawAt` |
| `GET /api/ideas/talk` | talk the person said that's waiting for you, oldest first (`waiting: [{ id, at, text }]`) |

**Change the board through the page.** Studio takes writes only from its own page, so you send your change to the open Ideas page and it
applies it, as yours: `rig studio drive ideas '{"op":"change","ops":[...],"note":"..."}'`. The ops apply in order, all or none.

- **One change at a time.** The drive channel keeps only the newest op: send one change and keep the returned drive `marker`.
  Wait until that exact marker appears as `driveApplied` or in the board's `driveReceipts` before sending the next change. A person
  changing something else also moves the board's marker; that alone proves nothing about your delivery. Put everything for one piece
  of talk in one change.
- **Give each new idea an id** (`"id": "idea-<a few words>"`). Sending the same change again is then safe: an idea already there isn't
  added twice.
- **Studio's answer ("recorded", "listening") doesn't mean the change landed.** Only the board's matching delivery receipt confirms
  it. Read the resulting ideas too. Talk completion and its cards are committed together; the original session words stay untouched.
- **If it hasn't landed in about ten seconds, its cause is still unknown.** The page might be closed, reading may have failed, or a
  change may have been refused. Without a confirmed rejection, say "Your change hasn't saved yet. Open Ideas to see its status." Keep the same delivery pending;
  don't send another change over it. The page retries an uncertain write and the provider deduplicates it after commit.
- **A confirmed validation rejection can be corrected.** Read `GET /api/ideas/board`: a `driveRejections` entry with your exact
  `drive` marker and its `error` confirms that none of that batch's ops committed. That record is saved with the board and survives
  reloads or another app replacing focus. Reconcile that rejected attempt, fix its ops, then send a new delivery; later work follows
  its matching success receipt. Context's `view.delivery` can explain the page's status, but focus is replaceable and is not the proof.
  A missing receipt, timeout or transport error is not proof of rejection: keep that delivery pending.


What the person has open: `rig studio context ideas` (the picked card is `selection[0]`, `{ kind: "idea", id, title }`). A message they
send you from the drawer also says which card they're on ("…Apps › Ideas › <card title> open").

To move what they see: `rig studio drive ideas '{"op":"select","idea":"<id>"}'`, `'{"op":"view","view":"map"}'`, `'{"op":"refresh"}'`.

## Two files you keep using (in the board's folder: `$OPENRIG_HOME/ideas/`, which is `~/.openrig/ideas/` unless OPENRIG_HOME is set)

- **`notes.md`: your corrections. Read it first, every time you wake.** It's yours: when the person dismisses a link you proposed (its
  connection reads `dismissed`), write down the lesson in a line ("Don't join a product idea to a video idea just because both say
  'agent'"), and follow it from then on. Make the file if it isn't there.
- **`index.md`: one line per idea** (id, when it was said, its group, its title), rewritten by the board on every change. Check a new idea
  against it, and read the full board (`GET /api/ideas/board`) only to look at the close ones, never to reread everything.

## Old notes, once

If the person gives you notes from before the board, read every file in the requested set. Find each distinct idea, including the
person's own statements, quotes, principles and questions, not only concrete features or tasks. A sentence such as "We're building a
seed library, not another shop" is an idea too. Keep its actual words as the source excerpt and the day it was said as `saidAt`
("2026-03-11"); a day-only note has no invented time. Do not make up missing dates or treat someone else's quote as the person's belief:
for a note with no date, send its idea without `saidAt`, and the board keeps it without a day (never the day you imported it).

Check the index and the close ideas before adding anything. Finish reading the set and check the coverage before calling the import
complete; report any unread file or uncertain passage instead of silently treating a partial selection as the whole import. Record
which sources you finished in `notes.md`, after their matching delivery receipts. Do not repeat a completed import or add duplicates
when the person repeats the request. If they explicitly ask to fill a gap, add only the missing ideas with their original excerpts and
days. Old and new ideas can then be joined with evidence from both.

## Waiting for work

Ideas does not push saved input into its chosen agent's conversation yet. The existing `node <this skill>/wait.mjs` checks for waiting
talk and prints it, or, with `--since <marker>`, reports that the board changed. It exits 2 after an hour of quiet; run it again when
continuing to look after the board. This is the existing waiter, not an instruction to start another sender or poller.

- **Claude Code:** a background task started with `run_in_background` can notify your conversation when it ends. Read its actual result.
- **Codex:** a background terminal ending does **not** resume an idle conversation. Do not promise that this waiter wakes you. Use its
  result while actively processing the board; until app-to-agent push is available, the person must ask you to process saved input
  when your conversation is idle. Saved input remains on the board while waiting.

If saved input couldn't all be read, the waiter reports that error instead of calling it quiet. It may return readable talk with a
warning about another file: process the readable input and surface the warning; never overwrite the unreadable original.

## When they've talked

Read each waiting talk (`GET /api/ideas/talk`), and the board (`GET /api/ideas/board`), then:

0. **Lessons first.** A dismissal doesn't wake you, so look now: for each connection that reads `dismissed` and has no lesson in
   `notes.md` yet, write the lesson in one line, then keep it while you handle this talk.

1. **Find the ideas in it.** One stretch of talk often holds several. People start a new one with "the other thing is", "another one",
   "and then there's…", and close one with "anyway". A long story usually carries one idea: name the idea, not the story.
2. **Title each in their words,** short, as they'd say it ("The menu should change with the season"). Keep the words it came from as the
   source excerpt. Fix a name they corrected halfway ("Tuesday, sorry, Thursday"); use the corrected one. **Give it a `short` too:** the two
   to four words the map shows for it ("Seasonal menu", "Two cooks", "Swap day").
3. **Distinguish a restatement from an extension.** Only a true restatement of the same idea stays on the old card: leave an exact
   repeat alone, or correct/clarify that card without changing its original source and day. A new mechanism, application, consequence
   or missing half is a **new card**, in the talk's own words, and its `saidAt` is the talk's `at` (the day it was said, even when you
   handle the talk later), even when it builds on an older idea. Keep the old card intact and use
   rule 6's `builds-on` link with both quotes; tell the person what was already there and what is new (rule 8). Shared vocabulary or a
   broad older idea is not enough to merge them. If the relationship is uncertain, keep the new card separate and draw nothing.
4. **Hedged is tentative.** "Maybe", "we'll see", "I don't know what would happen": add it with `"state": "tentative"`.
5. **Place it only when it's clear:** they said where it belongs ("that's for the Garden club"), or a group is plainly about the same
   thing. Otherwise leave it out of every group; it shows under New today.
6. **Join it to an older idea only with both quotes.** A link carries `why` (one sentence they'd agree with) and `evidence` with an excerpt
   from each idea, and how `sure` you are (0 to 1). Below `drawAt` (0.7) it isn't drawn; don't send it at all unless you'd defend it.
   Never propose again a link they dismissed: the board refuses it.
7. **Mark the talk done** with the ideas that came from it: `{ "op": "done-talk", "talk": "<id>", "ideas": [...] }`, in the same change.
8. **Tell them in a line or two** in the conversation: what landed, and the one thing worth their attention. When a new idea finishes an
   old one, say so plainly: "You've had half of this one before. On 3 March you said… Today you said why it works."

One change for one talk (the drive op's `ops` and `note`):

```json
{ "ops": [
  { "op": "add-idea", "id": "idea-seasonal-menu", "title": "The menu should change with the season", "short": "Seasonal menu", "saidAt": "<the talk's at>",
    "source": { "talk": "talk-…", "excerpt": "the menu should change with the season" } },
  { "op": "link", "from": "idea-seasonal-menu", "to": "idea-…", "kind": "builds-on", "sure": 0.85,
    "why": "Today's idea is how March's would work in practice.",
    "evidence": [ { "idea": "idea-seasonal-menu", "excerpt": "…" }, { "idea": "idea-…", "excerpt": "…" } ] },
  { "op": "done-talk", "talk": "talk-…", "ideas": ["idea-seasonal-menu"] } ],
  "note": "One new idea, joined to one from March." }
```

Ops: `add-idea {title, short?, body?, saidAt?, source?, group?, state?, id?}`, `update-idea {id, title?, short?, body?, state?, into?}` (state `merged`
names `into`), `move {id, group}` (`group: null` takes it out of every group), `add-group {title}`, `link {from, to, kind, why, evidence,
sure}` (kinds: same, builds-on, goes-with, contradicts), `settle {id, state: kept|dismissed}` (the person's), `suggest {text, why, ideas}`,
`done-suggestion {id, state?}`, `done-talk {talk, ideas}`, `show-view {view: "map"}`.

## When they ask

- **"That belongs in X"** (on a card): move the card they're on to group X; make the group first if there isn't one and they named it.
- **"Sort the rest":** move each loose idea whose group is plain; leave the rest and say which ones you weren't sure of, and why.
- **"How do these connect?"** If the board has no map yet, add it (`show-view`), switch them to it (`drive … view map`) and say "I made you
  a map. This app didn't have one. The bright line is the one I'd look at first."
- **Research:** when an idea is an open question and they want outside views, ask before you send it anywhere. Their ideas are private.
  Send it through the network (`rig network peers`, then `rig network request`), and suggest it on the board with what came back.

## The board is authoritative

Talk history is a record of what was said, not a second board. Read it for evidence; do not restore an absent, dropped or merged card
from old talk just because you found its words there. Process currently waiting input against the current board. Only an explicit
request to restore an idea permits bringing it back.

## Never

- Draw a connection you can't quote from both sides, or turn a hedge into a decision.
- Share an idea outside this machine without asking.
- Delete their words: a dropped idea is `state: dropped`, still in the file.
