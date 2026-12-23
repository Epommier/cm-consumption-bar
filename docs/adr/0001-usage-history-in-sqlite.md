# Keep the usage history in SQLite

Claude Code deletes old transcripts, so the plugin keeps its own usage history, built from transcripts that can be shortened and that copy messages from one another. We store it in one SQLite file through Node's built-in `node:sqlite`, with one row per reply and per tool call, and never save a prompt, a tool input or a tool output. Remembering each counted reply is the only way to keep totals exact when transcripts are copied, shortened or deleted, and SQLite provides locking and crash safety without adding a dependency.

## Considered options

- **Hourly JSON summaries per transcript, plus a list of short message IDs.** Smaller: about 1 MB for the 8 weeks we measured, against 4.7 MB in SQLite. Rejected because it needs our own locking and file replacement, and cannot exactly merge a transcript that was both shortened and continued.
- **Append-only JSON lines.** Rejected because the file grows with every correction and needs its own locking and compaction.

## Consequences

- The history needs Node 22.13 or newer.
- The file grows by about 30 MB a year at the measured pace.
- The format carries a version number from the first release.
