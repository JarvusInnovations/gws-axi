---
status: done
pr: 151
depends: []
specs:
  - specs/architecture.md
---

# Plan: Atomic writes for token and state files

## Scope

Every file gws-axi rewrites under its config directory is replaced atomically, so a full disk
or a crash mid-write leaves the previous file rather than an empty one. Prompted by a machine
that ran out of disk space during a token refresh: `writeFileSync` truncated `tokens.json`,
the write failed, and the refresh token was lost.

An existing `tokens.json` that is empty or not valid JSON gets a message that says so (same
`TOKENS_MISSING` code and re-login suggestion).

**Out of scope:** files a user asks for (`--out`, `--json-out`, `--csv-out`, downloads), which
are outputs, not state; `setup.html`, which is regenerated from state on every `auth setup`;
a lock between concurrent writers.

## Implements

- `specs/architecture.md` — § Config layout (atomic rewrites, modes, last-writer-wins) and the
  `tokens.ts` bullet (unreadable-tokens message).

## Approach

1. `src/util/atomic-write.ts` — `writeFileAtomic(path, data, { mode })`: temp file
   `.<name>.<pid>.<random>.tmp` in the same directory opened `wx` with the target mode, write
   loop, `fsync`, close, `rename` over the target, best-effort directory `fsync`. Any error
   closes and unlinks the temp file and rethrows. An `fs` option overrides single calls for
   tests.
2. Route the state writes through it: `tokens.json` (refresh and login), `profile.json`,
   `pending-auth.json`, `people.json`, `settings.json`, `setup.json`, `config.json`, and
   `credentials.json` (was `copyFileSync`; now `0600`, since it holds the client secret).
3. `requireTokens(email)` in `tokens.ts` distinguishes absent from unreadable for
   `getValidAccessToken` and `refreshAccessToken`.

## Validation

- [x] A successful write replaces the content and leaves no temp file.
- [x] A failure in write, fsync or rename, or an unwritable directory, leaves the original file
      byte-for-byte intact and no temp file behind.
- [x] Token files are `0600` after a write, even when the previous file was looser.
- [x] An empty or corrupt `tokens.json` produces `TOKENS_MISSING` with an "unreadable" message
      and the `auth login --account <email>` suggestion.
- [x] `bun run lint`, `format:check`, `typecheck`, `build` and `test` pass.

## Risks / unknowns

- **Mode change on `credentials.json`** — it used to inherit the downloaded file's mode via
  `copyFileSync`; it is now `0600`. Only the owning user reads it.
- **Concurrent refreshes** — several processes sharing one config dir each rename a complete
  file; the last one wins. Both hold a valid access token for the same refresh token, so
  either result is correct.

## Notes

The directory `fsync` is skipped silently where the platform cannot open a directory
(Windows). `fs.renameSync` replaces an existing target on every supported platform.

## Follow-ups

None.
