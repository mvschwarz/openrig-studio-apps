# Ideas

Talk, and your ideas land as cards in your own words. The agent beside the app looks after them: it puts each idea where it belongs and
joins a new idea to an old one when it can say why ("You've had half of this one before. On 3 March you said…"). When it can't say why,
it draws nothing.

- **Board:** one column a group, and **New today** next to the agent. Drag a card to another group, or tell the agent where it belongs.
  Older cards show the day they were said. Pick a card and the agent knows which one you mean.
- **Map:** the same ideas as dots and lines, once you ask how they connect.
- **Keep or Dismiss** a connection the agent found. A dismissed one stays dismissed.

Your board and saved words are plain files in `$OPENRIG_HOME/ideas/` (`~/.openrig/ideas/` by default).
Saved input stays visible while it waits for an agent to turn it into cards. You can always use **Type**.

**Speech recognition:** Talk uses your browser's speech recognition, which may send audio to an online service. Typed input is saved
directly on this computer. The app does not publish your board or saved words.

Pick the agent that looks after your ideas in Apps (**Agent: … · Change**). It learns how from this app's skill.


## Known limits

Ideas saves your input while it waits for the chosen agent. A Codex agent does not automatically resume when new input arrives yet:
ask it to process the saved input if its conversation is idle. The wait script reporting input is not a wake-up for an idle Codex agent.
