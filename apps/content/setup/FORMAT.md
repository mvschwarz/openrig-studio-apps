# How a Writing piece is written

Read this before you write or edit anything here. One Markdown file is one piece (a post with its self-replies, a blog post, a script,
a page, a message, a reply). The Studio's Writing app shows it and keeps every saved version. You edit the file with your normal tools;
you never run git here.

## Where a piece goes
`x/` X posts · `blog/` blog posts · `video/` video scripts · `website/` site pages · `messages/` emails, PR comments and other one-to-one
messages · `replies/` replies to comments · `other/` everything else. Name the file by the piece's stable id: `x/launch-note.md`.
Writing files a piece only in these folders. A Markdown file saved at the top of this folder is listed apart, as "Not in a kind folder",
until it has its header and is moved into one; one saved anywhere deeper or elsewhere doesn't show.
Media goes in `assets/<id>/` at the top of this folder (not beside the piece) and is listed in the header by that folder-relative path.

## The header
Between two `---` lines at the top, one `key: value` per line:

| Key | What it is |
|---|---|
| `writing` | the kind: `x-post`, `blog`, `video-script`, `website`, `message`, `reply`, `other` |
| `id` | a stable id that never changes, even if the file is renamed |
| `title` | a short title for the list |
| `owner` | the one agent who owns the piece; feedback goes to it |
| `by` | who made this save (you). It's shown as what the file says, never as proof of who saved it |
| `platform`, `account` | where it goes (e.g. `x`, `"@example"`) |
| `status` | `draft`, `held`, `needs_approval`, `approved`, `posted`, `rejected` |
| `needs-you` | the id of the person's decision card in Needs you, when you've asked |
| `needs-you-door`, `needs-you-network` | where that card was filed, when it's on a network: the network page's address and the network's id. Writing's button then opens that network's Needs you, where the person answers it; without them it opens this Studio's own |
| `suggested` | a suggested time (UTC, e.g. `2026-12-16T18:00:00Z`) |
| `scheduled` | a real posting schedule exists for this time (UTC) |
| `posted`, `permalink` | when it went out (UTC) and its link, after a verified send |
| `media` | `[assets/<id>/cover.png, ...]` in order, each path relative to this folder |
| `plan` | optional: a series or plan it belongs to |
| `set-aside` | `true` keeps it off the plan without deleting it |
| `approval-revision`, `approval-decision`, `approval-by`, `approval-at`, `approval-snapshot` | the approval record, written when the person approves: the revision approved, the decision id, who and when (UTC), and the Git commit that holds the approved bytes. Never write these yourself. |

Replies also carry `target-url`, `target-id`, `parent-id`, `container-url` (the video or original post), `source-author` and
`source-read-at`. Only real ids: if one isn't readable, leave it out and say so in Context.

A reply needs a `target-url` and nonempty words before the person can approve it; Writing holds one missing either ("Held").
Possible blanks (`[X hours]`, `[time]`, `[about 30%]`) are flagged as advice, and the person can still approve. Look the fact up, or say in
Context what you couldn't find and leave the sentence out. Writing also writes these on replies; leave them alone: `saved-edit` (the person saved their own words; theirs are in Reply
and yours in `## Proposed`), `later` (set aside by the person, with their note in Feedback), `deferred-in`, and the decision fields.

When the person sends a reply back for a rewrite, you get a message naming the file and quoting their note. Rewrite the Reply from that
note and save the file with `status: needs_approval` right away; don't ask whether to make the changes. If the file has a `## Proposed`
section, the Reply holds the person's own words: start from them, and when you save, delete the `## Proposed` section and the
`saved-edit` line, since the new words are yours. If you're told the person took a rewrite back, leave that file as it is.

## The sections
`## ` headings are the parts Writing shows, in this order:

| Kind | Sections |
|---|---|
| x-post | Summary · Post · Self-reply 1 · Self-reply 2 … · Context · Feedback |
| blog | Summary · Title · Body · Context · Feedback |
| video-script | Summary · Script · Context · Feedback |
| website | Summary · Page · Text · Context · Feedback |
| message | Summary · To / Where · Message · Context · Feedback |
| reply | Summary · Their message · Where · Thread · Reply · Context · Feedback |
| other | Summary · Text · Context · Feedback |

- **Summary**: a few lines: what the person is looking at and why.
- **Context**: everything behind it, with no limit: research, sources (as links), what's known, inferred and unknown. Keep adding to it.
- **Feedback**: the person's notes, one line each. Answer one by adding an indented `  - done: <what you changed>` under it. Don't edit
  their lines.
- **Each `##` heading is its own editing box in Writing.** Use only the `##` sections your kind lists above, nothing more. Put the
  writing's own structure inside them with `###` and smaller: a script's parts, a blog post's subheadings, a list of sources. Example: a
  video script is ONE `## Script` section with `### 1 · Cold open`, `### 2 · …` inside it, so the person edits the whole script as one
  document. Never use `#` (H1) anywhere: the title is the header's `title:`. A section is addressable as `<file>#<slug>` (lowercase,
  every run of other characters one hyphen: `Self-reply 1` is `self-reply-1`).

## Versions and approval
- Every save is a version. A save made through Writing names the person; a save you make with your tools is recorded as "changed outside
  Studio", and a burst of saves within about a minute becomes one version (every keystroke isn't kept).
- An approval covers the publishable writing (the sections listed below), where it goes (`platform`, `account`, a reply's target ids) and
  the media's bytes. Changing any of those after approval means it needs approving again. Feedback, Context, Summary, status and times
  don't. Publishable sections: x-post Post and Self-reply N; blog Title and Body; video-script Script; website Page and Text; message
  To / Where and Message; reply Reply; other Text.

## The approval revision, exactly (so you can recompute it)
One line per part, joined with a line break (`\n`); the revision is the SHA-256 (hex) of that text, UTF-8:
1. `kind` NUL `<writing>`
2. for each of `platform`, `account`, `target-url`, `target-id`, `parent-id`, `container-url` the header sets, in that order:
   `target` NUL `<key>` NUL `<value>` (the value as text, without the quotes around it in the header)
3. for each publishable section, in the file's order: `section` NUL `<slug>` NUL `<SHA-256 hex of its text>`, where its text is everything
   between its heading line and the next `#` or `##` heading (a heading inside a fenced code block or an HTML comment doesn't count; `###`
   and deeper headings stay inside the section), with `\n` line breaks (a `\r` before each removed) and empty lines at either end removed.
4. for each media file, in the header's order: `media` NUL `<path as listed in the header>` NUL `<SHA-256 hex of its bytes>`

(NUL is the character U+0000. The lines are joined with `\n` between them; there is no line break after the last one.)

## A first piece (a fictional example)

```
---
writing: x-post
id: launch-note
title: A launch note
owner: writer@team
by: writer@team
platform: x
account: "@example"
status: draft
suggested: 2026-12-16T18:00:00Z
---

## Summary
A short post announcing the launch, for the person to approve.

## Post
The words that go out.

## Self-reply 1
A link and one more line.

## Context
Why, and the sources.

## Feedback
```
