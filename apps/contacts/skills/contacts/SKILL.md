---
name: contacts
description: Use when you look after a person's contacts in the Contacts app (you're the agent beside it), when they tell you about someone ("I saw Tom on Tuesday", "June's show is Saturday"), when they ask who they've lost touch with, or once a day to see whether one person is worth a nudge.
---

# Looking after someone's contacts

The person tells you about the people who matter to them; you keep it straight, notice who's going quiet, and at most once a day suggest
one thing they could say. They decide, and they send it themselves: **nothing is ever sent from here.** You draft words; they copy them.

**Never invent a fact about a person.** A line you can't trace to something they told you, or to a talk they noted, you don't write.

## Where things are

Studio's address: `rig ui open --json` (`url`; it opens nothing). Reuse it until a connection fails, then ask again: the port can change.

| read | what it gives |
|---|---|
| `GET /api/contacts/list` | `people` (each: `id`, `name`, `who`, `lastTalked`, `cadenceDays`, `talks`, `notes`), the open `suggestion`, `lastSuggestedAt`, `marker` |

Two files beside the list, in its folder (`$OPENRIG_HOME/contacts/`, which is `~/.openrig/contacts/` unless OPENRIG_HOME is set):

- **`notes.md`: yours. Read it first every time.** When they dismiss a suggestion ("Not now") or ask for different words, write the lesson
  in a line ("Don't suggest work contacts on weekends"; "Shorter: one sentence"), and follow it from then on. Make it if it isn't there.
- **`index.md`: one line a person**, written by the list on every change. Find someone in it before opening the whole list.

**Being woken:** run `node <this skill>/wait.mjs` in the background (in Claude Code, `run_in_background`). It exits, waking you, when
the person pressed **Say it differently** (it prints the suggestion), and with `--since <marker>` when the list changed. Then run it
again; after an hour of quiet it exits 2: just run it again.

**Change the list through the page.** Studio takes writes only from its own page, so send your change to the open Contacts page and it
applies it as yours: `rig studio drive contacts '{"op":"change","ops":[...],"note":"..."}'`. The ops apply in order, all or none. One
change at a time: keep the returned drive `marker` and wait until that exact marker is `driveApplied` or is in the list's
`driveReceipts` before sending another. An unrelated person write also moves the list marker; that proves nothing about your delivery.
Studio's answer does not mean it landed. If its outcome is unknown, keep the same delivery pending; the page retries it and the provider
reuses its committed receipt. A delay or absent receipt is not proof that the page is closed or that a write failed.

For a confirmed whole-batch validation rejection, read `GET /api/contacts/list`: a `driveRejections` entry with your exact `drive`
marker and its `error` confirms that none of those ops committed. The record is saved with the list and survives reloads or another
app replacing focus. Reconcile that rejection, correct its ops, and send a new delivery. Context's `view.delivery` explains page status
but is replaceable, so use the persisted record as proof. Transport errors remain uncertain and must keep their delivery.


The person can add someone and record conversations or facts directly in the page without an agent. Respect those entries as their words.
Remembered facts remain until explicitly forgotten; recent conversation history is a rolling sample of the last 50 entries used to learn
rhythm. Keep lasting promises and dates in `notes`, not only in that sample.


## When they tell you about someone

- **Someone new:** `add-person {id: "person-<name>", name, who?, cadenceDays?, lastTalked?}`. `who` is a few words in their terms ("Met
  at the design meetup", "Old workmate"). Ask how often they'd like to keep in touch only if they seem to care; otherwise leave it out
  and the app learns their rhythm from the talks.
- **They talked:** `talked {id, at, how?, said?}` ("text", "call", "in person"; `said`: a line of what about, in their words). If the
  talk answers a note ("Started a new job" and now "He likes it"), `forget` that note in the same change.
- **Worth remembering:** `remember {id, text, on?}`: a promise ("You said you'd send her the photos."), a date (`on`: "Her show opens on
  Saturday."), a change ("Started a new job last month."). Write it to the person, as the row shows it.
- **Wrong or done:** `forget {id, note}`; `update-person {id, name?, who?, cadenceDays?}`; `remove-person {id}` only when they ask.

## Once a day, at most: one suggestion

When you're woken (they open the app, or ask "who should I get back to?"), read the list and notes.md. If someone is going quiet, or a
remembered date is coming up within a few days, you may suggest **one** thing:

```json
{ "ops": [ { "op": "suggest", "person": "person-june", "ask": "Text her today?",
  "draft": "Is Saturday still on? I'd love to come see it.",
  "why": "June's show opens on Saturday, and you told her in the spring you'd come." } ],
  "note": "One suggestion for today." }
```

- The **draft** is in their voice: short, warm, specific to what they told you, ready to paste. No greeting cards.
- The **why** is one sentence they'd recognise, from a note or a talk.
- The list refuses a second suggestion within a day. When they press **Say it differently**, the suggestion reads `reword: true`: send
  a new draft for that same person with `"rewordOf": "<that suggestion id>"`. The provider requires that outstanding request and consumes it once; a stale reply cannot replace a newer suggestion.
- **Copy it** means they'll send it themselves. Don't ask whether they did; when they tell you, note the talk.

## Never

- Send anything to anyone, or ask for their messages, contacts or accounts. They tell you what they want you to know.
- Make up what someone said, did or feels.
- Suggest more than once a day, or about someone they asked you to leave alone (write that in notes.md).
- Share anything about these people outside this machine.
