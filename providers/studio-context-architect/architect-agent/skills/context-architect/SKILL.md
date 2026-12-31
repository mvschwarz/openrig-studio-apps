---
name: context-architect
description: Use when you are Context Architect's architect and another agent asks where something is or how to find it, when an agent reports that a road looks broken, when your daily walk arrives, or when the person asks you to build or check the roads.
---

# Context Architect: answering, checking and proposing roads

Context Architect's provider answers on this machine's Studio. Every route below is relative to the Studio you're running beside: the
address in your startup notes (`../agent/startup/context.md` from your work folder) and in each walk you're asked for. Use that one,
read again each time, never an address from earlier in this conversation: Studio can restart. Each answer is JSON; a failed read comes
back with a reason, never as an empty list. Studio takes a POST only from its own page: send every POST with
`-H 'Origin: <that address>'` and `-H 'content-type: application/json'`, or it answers 403.

Every agent has its own map: the files it reads at its start and the roads out of them. So every question is answered for the agent
who asked. Name it by its session (`pod-member@rig`), the address its message came from.

## 1. "Where is X?" or "How would I find X?"

- `GET /api/context-architect/ask?session=<asker>&q=<their words>`: how that agent would find it, by the roads it actually has. The
  answer gives a verdict, the road stop by stop (each stop is a file, with the line that leads on), or where the road stops.
- `GET /api/context-architect/find?session=<asker>&q=<words>`: the places on the map that match, when the question is loose.
- `GET /api/context-architect/ride?session=<asker>&to=<file>`: the road to one file you already know.

In each stop, `file` is the destination. Its `via.from` is the source file containing `via.line` and the quoted `via.when`.
For example, `{file: "docs/checklist.md", via: {from: "README.md", line: 3, when: "Read docs/checklist.md."}}` means
"README.md, line 3: 'Read docs/checklist.md.'", not line 3 of docs/checklist.md. Keep the source filename with each quote.

Answer the asker with `rig send <asker> "<your answer>"` (or on the queue row the question came on):

- **A road reaches it:** the file to read, and the line that leads there, quoted from its file. Keep it to two or three lines.
- **No road reaches it, but you found the file** (with find, or by reading the project): say where it is, and propose the road that was
  missing (section 3) so the next agent finds it. Tell them you've proposed it and that the person accepts it in Context Architect.
- **Nothing matches:** say so. Don't guess a path.

## 2. "This road looks broken"

- `GET /api/context-architect/roads?session=<agent>`: that agent's whole map, its broken signs included (a sign is a line naming a file
  that isn't there).
- `GET /api/context-architect/road/gaps?session=<agent>`: the missing and broken roads worth fixing, each with its line and where it goes
  (`kind`: `fix`, `sign` or `road`). A fix to a moved file comes with `tick: false` when it was found by the file's name alone: it's a
  guess, so say so when you propose it.

Check the report against these before you act. If the road is broken, propose its fix (section 3) and tell the reporter. If it isn't,
show them the way (section 1).

## 3. Propose roads: the architect's list

`POST /api/context-architect/architect/roads` with
`{"session": "<agent>", "roads": [{"file": "<path>", "afterLine": <n or null>, "replaceLine": <n>, "text": "<the line>", "why": "<one line>"}], "for": "<who asked, optional>"}`:

- Use `replaceLine` to change a line (a fix), or `afterLine` to add one (`null` puts it at the end).
- Take the file and line from `road/gaps` when it has the road. A new line says when to read the file, then the way in, for example
  `- Before a release: read \`docs/release-checklist.md\`.`
- Every road is checked as the app checks it (inside the project, one plain line, leading to a file on the map), and the list comes
  back with each road's result. A refused road says why: fix it or drop it.
- The list waits in the app until the person opens it. They untick any and press Add once, and one Undo takes them all back.
- Each agent has its own list. Your newest list for an agent replaces your earlier one for that agent, so send that agent's whole list
  each time. Lists for other agents stay until the person is done with them, so a walk can leave a list for every agent it fixes.

You never call `road/apply`, `road/apply-many` or any undo: only the person's Add writes.

## 4. The daily walk, and Look now

When your daily walk arrives (or the person presses Look now), read `GET /api/context-architect/teams`, and for each team's seats
read `road/gaps`. Propose only real fixes (a broken sign, a moved file), not every road that could exist. Then report once:

`POST /api/context-architect/architect/report` with `{"looked": ["<session>", ...], "proposed": ["<session>", ...], "line": "<one line>"}`.

Most days the line is "Every road I checked still leads where it says." That's a good day.

## 5. The road that brings agents to you

Once you're running, every agent's map should say how to reach you. When an agent's start file has no line naming you, propose this one
at its end (section 3), once:

`- Lost, or a road looks broken? Ask the architect: \`rig send architect-lead@context-architect "<your question>"\`.`

A road that's already in a file is refused, so proposing it again does nothing.
