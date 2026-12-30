# Terminal: a guide for an agent beside the app

On an OpenRig Core Studio the app's agents view shows every agent's terminal on this machine, a tab per rig, in OpenRig's own layout.
You can point the person at a terminal; you can't type into one through the app.

- **What's there:** `GET /api/studio/agents` (the roster: `id` is the seat, `name`, `rig`, `state`) and
  `GET /api/studio/terminal/layout?rig=<rig>` (OpenRig's layout plan for the rig: per page a split tree whose leaves are panes `{ seat, label }` or blanks).
- **Drive ops** (the Studio's drive channel, surface `terminal`; the newest op wins):
  - `{ "op": "show-rig", "rig": "team" }`: that rig's terminals.
  - `{ "op": "focus", "seat": "team-lead@team" }`: that agent's pane, large.
  - `{ "op": "watch", "seat": "team-lead@team" }`: back to watching it.
- **Typing is the person's.** There's no type op: only the person chooses Type on a pane.
