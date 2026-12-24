# Rig Architect

Design a team of agents from OpenRig's public rigs on a canvas, then start it on this machine and watch its seats come up.

- **Team:** the team as the Agents graph draws it: its lead on top, its pods as columns, each seat with the runtime it starts on.
  Choose a seat to see its agent, what it does and the public rig it came from.
- **Library:** OpenRig's public rigs (each can be the starting point, with "Use this") and the agents they're made of, each with
  its one-line job.
- **Start it:** asks in place, then starts the team with this machine's own `rig` command. Each seat shows Waiting, Starting,
  Running, Needs you (with why, such as a sign-in) or Didn't start. The started team is an ordinary rig: it's in Agents and in
  `rig ps`. Leave and come back, or reload, and the page picks the team and its start up again.

Starting a team uses this machine's own Claude or Codex sign-in, the same as starting it from a terminal. If a seat needs you (to sign
in, say), the app says which and why, and you finish it in Agents. Stop a team in Agents or with `rig down`; the app can start it again.
