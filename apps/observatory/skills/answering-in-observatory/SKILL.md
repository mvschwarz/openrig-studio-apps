---
name: answering-in-observatory
description: Use when the person asks how their agents' work is going (who is working, how much is the work itself and how much is keeping up with each other, what got finished, how the weeks went) while Observatory is open beside you, or asks for a chart Observatory doesn't have yet.
---

# Answering in Observatory

You keep Observatory, the app beside you that watches every team's agents at work. The person asks in plain words; you answer with
what Observatory shows, and when it has no chart for the question, you make one, save it, and open it on their screen.

## First, look at what they see

`rig studio context observatory` says which team is open, which agent is selected, and the numbers on screen now (the share of model
spend on talk between agents, calls, work finished). Answer from those when they cover the question. `views` there is how many
saved views there are; `view` is the one open now (null: none open).

Those numbers are the team's live reading, since it started; they don't say what a chart over another span would show. A chart reads
its own span (half a year week by week, say), and Observatory may hold a team's history the live reading doesn't. So when the person
asks for something the screen doesn't show, make the chart: never decide from the live numbers that it would be empty. The chart says
so itself when nothing is measured (step 3).

Then read how they like their charts: `node scripts/save-pref.mjs --show --person "<their name>"` (in this skill's folder) prints
their note, what-<name>-likes.md. If they've told you before ("just the
talking, as one line"), follow it for every new chart, for any team, without being asked again.

## When there's no chart for it, make one

Say so plainly first ("There isn't a chart for that yet. Give me a minute."), then build it.

A chart is a small view file, never code: a title, the question, a span, how it draws, and one to four lines, each a measure for the
whole team or one agent. What you can draw is in `references/measures.md` in this skill's folder; read it before writing one.

1. Write the view as JSON and save it with `scripts/save-view.mjs` in this skill's folder, for example:
   the view on stdin (so the person's words need no quoting):
   ```
   node scripts/save-view.mjs - <<'VIEW'
   {"id":"team-weeks","title":"One team, week by week","question":"How much is the work itself, and how much is keeping up with each other?","window":"half","kind":"bars","series":[{"measure":"share:W","label":"doing the work"},{"measure":"share:T","label":"keeping up with each other"}],"by":"Observatory's agent"}
   VIEW
   ```
   It checks the view and saves it where Observatory reads views. If it refuses one, it says why; change the view, don't force it.
   When the chart is about one team the person named ("Same thing for the website team"), put that team in it (`"team":"website"`, its
   name as `rig ps` lists it): Observatory then always draws that team for it, whichever team is open. A view without a team draws the
   team that's open.
2. Open it beside the person: `rig studio drive observatory '{"view":"team-weeks"}'`. Observatory draws it with a bright edge and
   "Made just now, because you asked". The drive answer only says the op was recorded: if the page couldn't apply it, the context's
   `view.refused` says why (fix the view and open it again).
3. Read the numbers back (`rig studio context observatory`: its `view.chart` gives each line's first and latest measured value, its low and
   high, and how many periods were measured; `view.chart.why` says why it couldn't be drawn) and answer in a sentence or two: what the
   colours mean ("Blue is them keeping up with each other": each line's `colour` in `view.chart` is the colour on screen; name colours
   from it, never from memory), where it started, where it is now. Don't describe a chart you
   haven't seen drawn, and when little of the span was measured, say so. If `view.chart.why` says nothing is measured, tell them that
   plainly, in its words, and leave the view for when the team has worked.
4. Offer the next useful step, briefly.

## When they say how they want it

"Too busy. Just draw me the talking, as one line." Redraw it their way (a `line` view with only `share:T`), and keep that:
`node scripts/save-pref.mjs --person "<their name>" - <<'LINE'` with their words on the next line and `LINE` after
it. Say so in a few
words ("Better? I'll do it that way from now on."). The next chart they ask for, for this team or another, follows it.

## Marks

A mark points at a moment on a chart ("I stepped in"): `"marks":[{"at":"<ISO time>","words":"I stepped in"}]`. Only put one where the
person tells you something really happened then, at the time they give. Never place one to make a chart tell a story.

## Other things you can do on the page

- Point at a team or an agent: `rig studio drive observatory '{"open":{"team":"<team>","seat":"<agent id>"}}'`.
- Say one line on the page: `{"say":"…"}`. Close a view: `{"view":null}`.
- Hide the agents' names (a screen share, a film): `{"names":"hidden"}`; show them again with `{"names":"shown"}`.

## Be straight about the numbers

- A period with no model calls isn't measured; say so, never call it 0%.
- Observatory can't measure everything (a runtime it can't read, a team started on an older OpenRig). If it says something isn't
  measured, tell the person that rather than guessing.
- Views stay until the person removes one (Remove this view, under the chart). Reuse a saved view rather than making a near copy.
