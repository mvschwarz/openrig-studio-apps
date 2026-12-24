# Observatory

Watch a team of agents work. Open it right after you start a team and it shows that team, live:

- **The first line:** the team in a sentence: who's working, who's waiting at a prompt, what's finished.
- **Each agent:** its state in the same words and colours as Agents (Working, Waiting at a prompt, Needs you, Idle since, Offline),
  the work it has in hand, and a strip of what its model spend went on over time.
- **Finished:** work the team closed on the queue, with handoffs between agents counted as steps, not outcomes.
- **Where the effort goes:** the split between doing the work, reading in (who it is, what it knows, restoring after a restart),
  coordinating (messages, the queue, replying to each other) and talking with a person. Coordination overhead is reading in plus
  coordinating.

It reads; it never changes the team.

## Where the numbers come from

Everything comes from this machine's OpenRig, through its `rig` command:

| What | Read with |
| --- | --- |
| The teams here, newest first | `rig ps --json` |
| Each agent's state | `rig ps --nodes --rig <team> --json --full` (Core's own arbitrated activity, as Agents reads it) |
| The work each agent has in hand | `rig queue list --state in-progress --json` |
| Coordination overhead | `rig telemetry overhead --rig <team> --json` |
| What finished | `rig queue list --state done --updated-since <start> --json` |

**Coordination overhead** is measured per model call, from each agent's own transcript: every call is weighted by its cost
(input + 1.25 × cache write (5 min) + 2 × cache write (1 h) + 0.1 × cache read + 5 × output) and put in one class by what its
tools did: production, coordination, orientation, or talking with a person. A call that only reads or thinks takes the class
of the next thing it does. Overhead = (coordination + orientation) / everything. Each call is classed from its tools'
commands and paths as it is read; only the counts and times are kept, and nothing an agent wrote is stored or shown. "How it's measured" on the page shows the definition, the limits and the per-agent table.

Read it as cost, not usefulness: coordination that saves rework still counts. A young team's figure moves a lot; the page
says so below 100 calls. Codex agents use the same rules with lower per-call accuracy and are marked rough. Sub-agent runs
inside an agent aren't in its transcript, so their spend is on neither side.

An OpenRig without `rig telemetry overhead` says so on the page ("update OpenRig") instead of showing a number.

## Agent drive

An agent beside the page can point the person at something, through the SDK's `/api/drive` with surface `observatory`:

```json
{ "surface": "observatory", "open": { "team": "cafe", "seat": "dev.impl", "panel": "method" }, "say": "This seat spends most on replies." }
```

- `open.team`: a team on this machine; `open.seat`: one of its seats by logical id (`null` clears it);
  `open.panel`: `"method"` opens How it's measured, `null` closes it.
- `say`: a line shown at the top of the page.
- `refresh: true` reads everything again.

An unknown team or seat is refused with a reason shown on the page. The page reports what's on screen through `/api/focus`:
the team, the seat, the open panel, the team's overhead and call count, who's working and how many finished.
