# studio-collab (library only)

`lib/box-chat.mjs` is the Studio's agent conversations: an agent's sessions, its current and earlier records, and a send, for this
machine's agents and a paired machine's. The Studio's UI host loads it in-process from the apps folder
(`providers/studio-collab/lib/box-chat.mjs`); it has no provider of its own here, so the apps runtime starts nothing for it.
