# Ideas, for agents

How an agent works with this app, and how the app works underneath. People read README.md (the app's About).

## How it works

The provider (`providers/studio-ideas`) is the board's one writer. It keeps the board in `$OPENRIG_HOME/ideas/board.json` (`~/.openrig/ideas/` by default) and each piece of
talk, as it was said, in `~/.openrig/ideas/sessions/<id>.json`. The page changes the board through
`POST /api/ideas/change`, so nothing is lost when two changes meet. The agent beside the app reads the board through Studio and sends its
changes to the open page as a `change` drive op, which the page applies, marked as the agent's (Studio takes writes only from its page,
and doesn't carry an agent's requests to an app's verbs yet). `GET /api/ideas/board?since=<marker>` follows the SDK's change signal.
The board's atomic commit also holds completed-talk records and delivery receipts. Session files retain the original words unchanged;
pending reads reconcile them with the committed completions. Repeated pages delivering the same drive marker reuse its receipt.

The page posts the picked card as the header's crumb (the drawer's "You're on …" line) and as the focus record, and takes `select`,
`view` and `refresh` from the drive channel.

## For the agent beside the app

Everything is in the app's skill, `skills/ideas/SKILL.md`: how to turn talk into ideas, when a connection may be drawn (only with a quote
from both ideas), and the ops. The existing `skills/ideas/wait.mjs` reports waiting talk. Claude Code can notify on background task
completion; Codex does not resume an idle conversation when a background terminal ends. Until app-to-agent push is available, a person
must ask an idle Codex agent to process the saved input. See the skill's Waiting for work section; do not add another sender or poller.

The map draws with `vendor/ideas/route-svg.mjs`, Context Architect's dots and lines, copied as it is, so the two apps look the same.
