# Observatory

Watch your agent teams work, and ask the agent beside it for any chart about them.

- **Now:** every team on this machine at once, each a cluster of dots, one per agent. An agent working now glows; a thin line joins
  two agents while work passes between them, across teams too. No agent's name or address is drawn, so it's safe on a screen share.
- **One team:** open a team and it shows as a ring, with the team itself below: the first line (who's working, who's waiting at a
  prompt, what's finished), each agent in the same words and colours as Agents, the work in hand, **Finished**, and **Where the
  effort goes** (doing the work, reading in, coordinating, talking with a person; coordination overhead is reading in plus
  coordinating).
- **Charts:** the charts the agent made because someone asked. Each is a small saved view: stacked bars over time ("week by week"),
  one bar per agent, or lines, for the whole team or one agent, over the last hour up to the last 26 weeks.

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

## The agent beside it

Observatory brings a skill for the agent the person picks for it in Apps (`skills/answering-in-observatory`): it answers from what's on
screen, and when there's no chart for a question it writes a view (`scripts/save-view.mjs`, checked against what Observatory can
measure, saved to `<OpenRig home>/observatory/views/`), opens it, and reads the numbers back. A preference ("one line for keeping up
with each other") is kept as a short note per person, `<OpenRig home>/observatory/what-<name>-likes.md`, and applied to the next chart. The person can remove a view under it.

It drives the page through the SDK's `/api/drive` with surface `observatory` (`rig studio drive observatory '<op>'`):

```json
{ "surface": "observatory", "open": { "team": "cafe", "seat": "dev.impl", "panel": "method" }, "say": "This seat spends most on replies." }
```

- `open.team`: a team on this machine (it opens as its ring); `open.seat`: one of its seats by logical id (`null` clears it);
  `open.panel`: `"method"` opens How it's measured, `null` closes it.
- `all: true`: every team again. `tab`: `"now"` or `"charts"`.
- `view`: a saved view's id opens it (marked "Made just now, because you asked"); `null` closes it.
- `names`: `"hidden"` shows every agent as a letter everywhere on the page; `"shown"` brings names back.
- `say`: a line shown at the top of the page. `refresh: true` reads everything again.

An unknown team, seat or view is refused with a reason on the page, and the reason is in the focus too (`view.refused`), so the agent
that asked learns why. The page reports what's on screen through `/api/focus`: the tab, every team or one team, the seat, the open
panel, the team's overhead and call count, who's working, how many finished, and the open chart's first, latest, lowest and highest
values (`view.chart`).
