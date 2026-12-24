# Rig Architect, for agents

How an agent works with this app, and how the app works underneath. People read README.md (the app's About).

## How it works

The provider (`providers/studio-rig-architect`) reads the library and starts teams through the person's own `rig` command, so it
sees the same specs and rigs they see in a terminal. A started team's spec is saved in `~/.openrig/rig-architect/<name>/rig.yaml`.
The canvas's team is kept in `~/.openrig/rig-architect/canvas.json`, so a reload or a Studio restart finds it again.

## For an agent beside the app

The person asks you for a team; you compose it from the public parts and draw it on the canvas. The person starts it themselves.

1. **Read the parts:** `GET /api/rig-architect/library` on the Studio. `parts` lists each agent you can use (`agent`, `job`,
   `usedIn`); `rigs` lists the public rigs, each already as a `team`.
2. **Read the canvas first** when the person asks for a change: `GET /api/rig-architect/team`.
3. **Draw a team:** `POST /api/drive` with `{ "surface": "rig-architect", "op": "show-team", "team": {…}, "note": "Added a second reviewer." }`.
   The newest op wins, so send the whole team every time. A team is:
   ```json
   { "name": "pr-review-notes", "summary": "Reviews pull requests and writes the release notes.",
     "pods": [ { "id": "orch", "label": "Lead", "members": [ { "id": "lead", "agent": "orchestrator", "runtime": "claude-code", "from": "code-review" } ] },
               { "id": "review", "label": "Review", "members": [ { "id": "r1", "agent": "independent-reviewer", "runtime": "codex", "from": "code-review" } ] } ],
     "edges": [ { "from": "orch.lead", "to": "review.r1", "kind": "delegates_to" } ] }
   ```
   - `name`, pod and seat ids: lowercase letters, digits and dashes. The seat called `lead` is drawn as the lead.
   - `agent`: a name from `parts`. `runtime`: `claude-code` or `codex`. `from`: the public rig the seat came from, if any.
   - `edges[].kind`: `delegates_to`, `spawned_by`, `can_observe`, `collaborates_with` or `escalates_to`.
4. **Other ops:** `{ "op": "use-rig", "rig": "code-review" }` draws a public rig; `{ "op": "select", "seat": "review.r1" }` shows a seat's
   details; `{ "op": "check" }` lists what's wrong. `POST /api/rig-architect/check { "team": … }` answers the same in JSON (`ready`,
   `problems`, and `rename`: a free name when the team's name is already a rig on this machine).
5. **Starting is the person's click.** There's no start op. Tell them it's ready and that they choose **Start this team**.

To sequence ops, wait until the drive answer's `appliedGen` reaches the `gen` your POST returned.
