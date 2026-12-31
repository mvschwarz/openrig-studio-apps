# Contacts, for agents

How an agent works with this app, and how the app works underneath. People read README.md (the app's About).

## How it works

The provider (`providers/studio-contacts`) is the list's one writer. It keeps the list in `$OPENRIG_HOME/contacts/contacts.json`
(`~/.openrig/contacts/` by default) and writes `index.md` beside it on every change. The page changes the list through
`POST /api/contacts/change`, so nothing is lost when two changes meet. The agent beside the app reads the list through Studio and sends
its changes to the open page as a `change` drive op, which the page applies, marked as the agent's (Studio takes writes only from its
page). `GET /api/contacts/list?since=<marker>` follows the SDK's change signal.

A suggestion is the agent's only, at most one a day (the provider refuses a second), and is words the person copies: nothing in this app
sends a message.

The page posts the picked person as the header's crumb (the drawer's "You're on …" line) and as the focus record, and takes `select`
(`person`), `view` (`quiet` or `all`) and `refresh` from the drive channel.

## For the agent beside the app

Everything is in the app's skill, `skills/contacts/SKILL.md`.
