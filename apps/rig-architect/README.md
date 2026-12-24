# Rig Architect

Design a team of agents from OpenRig's public rigs on a canvas, then start it on this machine and watch its seats come up.

- **New team:** the first screen offers a few public rigs by what they do. Pick one, then make it yours.
- **Team:** the lead on top and its groups below, a card for each agent: what it does, what it runs on and the public rig it came from.
- **Library:** OpenRig's public rigs (each can be the starting point, with "Use this") and the agents they're made of, each with
  its one-line job.
- **Start this team:** asks which project folder the team works in (or an empty one), says whose sign-ins it uses, then starts the team with this machine's own `rig` command. Each seat shows Waiting, Starting,
  Running, Needs you (with why, such as a sign-in) or Didn't start. The started team is an ordinary rig: it's in Agents and in
  `rig ps`. Leave and come back, or reload, and the page picks the team and its start up again.

Starting a team uses this machine's own Claude or Codex sign-in, the same as starting it from a terminal. If a seat needs you (to sign
in, say), the app says which and why, and you finish it in Agents. Stop a team in Agents or with `rig down`; the app can start it again.
