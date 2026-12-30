# What a view can draw

Each line is one measure, for the whole team, or one agent named by its id in the team (`"seat": "<id>"`). One view draws one kind of
number: shares or counts, not both. One to four lines.

| measure | what it is | unit | one agent? |
|---|---|---|---|
| `share:T` | Keeping up with each other: coordinating with other agents plus reading in (Core's own "overhead"; with `share:W` it makes the whole) | share | yes |
| `share:W` | Doing the work: everything else (the work itself and talking with a person) | share | yes |
| `share:C` | Talking to each other: the share spent coordinating between agents | share | yes |
| `share:P` | Working: the share of model spend doing the work itself | share | yes |
| `share:O` | Reading in: the share spent reading in context | share | yes |
| `share:H` | With a person: the share spent talking with a person | share | yes |
| `calls` | Model calls | count | yes |
| `finished` | Work finished | count | team only |
| `handoffs` | Work handed on to another agent | count | team only |

"How much is the work itself, and how much is keeping up with each other" is `share:W` with `share:T`. `share:C` alone is the coordinating part of the talk.

## Spans (`window`)

`hour` (the last hour), `day` (the last 24 hours), `week` (the last 7 days), `month` (the last 30 days), `half` (the last 26 weeks,
week by week), `start` (since the team was last started: a restart starts it again, so for a team restarted lately it's short).
For "everything this team does" or "how it's been going", use `half`, week by week: it reads the team's whole recent history.

## How it draws (`kind`)

- `line` (the default): lines over time, each named at its end.
- `bars`: a bar per period, its shares stacked (shares only). "Week by week" is `bars` over `half`.
- `seats`: one bar per agent over the whole span, split by the lines' measures (shares only; name no agent on a line).

## The rest of a view

- `id`: lowercase letters, digits and `-`, up to 48; it names the file, so saving the same id replaces that view.
- `team`: the team it's about, by its name on this machine (`rig ps`), when the person named one ("Same thing for the website team").
  Opening the view then shows that team. Leave it out to draw whichever team is open.
- `title`: up to 80 characters, said the way the person would ("One team, week by week").
- `question`: the person's question, in their words.
- `label` on a line: its name on the chart (default: the measure's words above).
- `marks`: up to four `{ "at": "<ISO time>", "words": "…" }`, only for a moment the person says really happened.
- `by`: who made it (your name).
