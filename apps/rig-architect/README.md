# Rig Architect

Design a rig of agents from OpenRig's public rigs on a canvas, then start it on this machine and watch its seats come up.

- **Your rigs:** the first screen shows the rigs running on this machine, each with what its agents are doing now. Open one to see
  it drawn as it runs, each seat in Agents' words (Working, Waiting at a prompt, Idle, Stopped).
- **A change to consider:** the agent beside the app can propose a change to a running rig, with one line on why from what really
  happened. It's drawn dashed on the rig: an added seat, one that stops, one that moves. Nothing changes until you choose **Accept**
  (or tell the agent to go ahead in the chat); **Not now** closes it, and **Undo the last change** puts the rig back as it was.
- **Rig Architect's agent:** start it once, and it looks at your rigs every day by itself: it reads how each one's work moves and
  suggests a change only when what happened gives a reason. Talk to it beside the app, or ask it to look now. It runs as its own rig
  on this machine, with this machine's Claude sign-in, and it never changes a rig itself: you accept or decline what it suggests.
- **New rig:** below your rigs, a few public rigs by what they do. Pick one, then make it yours.
- **Rig:** the lead on top and its groups below, a card for each agent: what it does, what it runs on and the public rig it came from.
- **Library:** OpenRig's public rigs (each can be the starting point, with "Use this") and the agents they're made of, each with
  its one-line job.
- **Start this rig:** asks which project folder the rig works in (or an empty one), says whose sign-ins it uses, then starts the rig
  with this machine's own `rig` command. Each seat shows Waiting, Starting, Running, Needs you (with why, such as a sign-in) or Didn't
  start. The started rig is an ordinary rig: it's in Agents and in `rig ps`. Leave and come back, or reload, and the page picks the rig
  and its start up again.

Starting a rig uses this machine's own Claude or Codex sign-in, the same as starting it from a terminal. If a seat needs you (to sign
in, say), the app says which and why, and you finish it in Agents. Stop a rig in Agents or with `rig down`; the app can start it again.
