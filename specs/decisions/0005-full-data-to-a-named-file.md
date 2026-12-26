---
status: accepted
date: 2026-10-25
supersedes: []
superseded_by:
governs:
  - specs/principles.md#preview-to-stdout-full-data-to-a-file
  - specs/api/conventions.md#export-files
---

# 0005: Full results go to a file named by a per-format flag, never to stdout

Written after the fact, on 2026-12-25, from the `preview-to-stdout-full-data-to-a-file`
principle, `specs/api/conventions.md` (§ Export files) and the body of PR 144, which merged on
2026-10-25. Decided by the project owner.

## Question

When a command can return more than fits in an agent's turn, how does the agent get the whole
result to process with `jq`, `csvkit` or a script?

## Constraints

- stdout is for deciding: is this the right data, what are the columns. Every other principle
  (minimal schemas, TOON, capped previews) depends on it staying small.
- An agent that has decided still needs every row, without reading them into its context.
- AXI itself does not prescribe an answer; the cross-AXI discussion is open.

## Options

### A: A `--json` flag that dumps the whole result to stdout

- **Buys:** Familiar, and needs no file handling.
- **Costs:** The whole payload lands in the context window, which defeats the preview.

### B: Re-query with `--full`

- **Buys:** No new flags.
- **Costs:** A second call, and the result still lands in the context window.

### C: A `--format` selector, or a format picked from the path's extension

- **Buys:** One flag for every format.
- **Costs:** The format is implied rather than named, and a selector invites a stdout dump
  through the back door.

### D: `--json-out[=path]` / `--csv-out[=path]` beside an unchanged preview

- **Buys:** The agent gets the full data without reading it; the response names the file, its
  columns and a runnable `jq` or `head` line. The flag names the format.
- **Costs:** A file to create safely (private temp directory, no overwrites of someone else's
  file), and optional-value flag parsing (`--flag=value`) that the parser did not have.

## Choice

D. It keeps stdout for deciding and gives the agent the whole result in one call without
spending its context. The costs we accept are the file-safety work and the optional-value
parsing, limited to commands whose payload can exceed their cap.

- A lost because it puts the full payload where the preview should be.
- B lost because it is a second call that still lands in the context window.
- C lost because the flag should name the format, not infer it.

## Revisit if

- AXI settles on a different convention for full results that agents expect.
- Agents gain a way to receive a large tool result without it entering their context.
