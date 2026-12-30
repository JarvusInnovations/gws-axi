# Architecture

Foundational, concrete structure and model decisions for `gws-axi`. These are facts an implementer can rely on. Value judgments that resolve trade-offs live in [principles.md](principles.md); this file is the "what is" of the system.

## Tech stack & runtime constraints

- TypeScript **strict mode**, **ESM** (`"type": "module"`), **Node16** module resolution, target **ES2022**.
- **Runs under Node, not bun.** Bun is the dev/build tool only; implementations must avoid bun-specific runtime APIs because consumers run under Node. Engine requirement: `node >=20`.
- Build: `tsc` then `chmod +x dist/bin/gws-axi.js`. Dev: run TS directly via bun. Test: Vitest.
- Published unscoped on npm as `gws-axi`. Successor to four Google MCP servers (calendar, docs, slides, gmail); v1 bar is feature parity with those reads plus the documented write surface.
- Load-bearing deps: `axi-sdk-js` (CLI runtime, `AxiError`, hook install), `googleapis`, `google-auth-library`, `@toon-format/toon`.

## Entry → dispatch → handler

- Entry `bin/gws-axi.ts` → `src/cli.ts`, which calls `runAxiCli(...)` from `axi-sdk-js` with: description, version (from `package.json`), `TOP_HELP`, a `home` handler, a `commands` map, and `getCommandHelp`.
- Top-level commands: `(none)=home`, `auth`, `doctor`, `calendar`, `gmail`, `docs`, `drive`, `slides`, `sheets`, `chat`, `meet`, `setup`.
- Per service: dispatcher `src/commands/<service>.ts` routes to per-subcommand handlers `src/commands/<service>/<sub>.ts`.
- A subcommand handler is `(account: string, args: string[]) => Promise<string>`: it parses its own flags (hand-rolled loop over `args`, no arg-parsing library), does the work, and returns a rendered TOON string. Each handler exports a `<SUB>_HELP` constant.
- The SessionStart hook is installed **only** by the explicit `setup hooks` command — never as a side effect of running other commands, and there is no env toggle. `runAxiCli` is called without a `hooks` option (the SDK does not auto-install). See [SessionStart hook](#sessionstart-hook) and `specs/commands/setup.md`.

## Google API client layer (`src/google/`)

- **`client.ts`** — per-service factory functions `calendarClient` / `gmailClient` / `docsClient` / `driveClient` / `slidesClient` / `sheetsClient` / `chatClient` / `meetClient`, each `(email) => Promise<client>`, all built on `oauthClientForAccount(email)` which seeds a `google-auth-library` `OAuth2Client` with stored tokens (access + refresh + `expiry_date` + scope) for proactive/mid-request refresh. `peopleClient` is a factory of the same shape for the People API, which is not a service of its own — it backs the shared people resolver ([api/conventions.md § People](api/conventions.md#people)). Also exports `translateGoogleError`.
- **`tokens.ts`** — token lifecycle. `getValidAccessToken(email)` refreshes before expiry with a 5-minute safety buffer. Reads OAuth client creds from `credentials.json`; throws `CREDENTIALS_MISSING` if absent. Tokens written `0600`, atomically (see [Config layout](#config-layout-xdg)). A `tokens.json` that is absent throws `TOKENS_MISSING` ("No stored tokens"); one that exists but is empty or not valid JSON throws the same code with a message saying the stored sign-in is unreadable, and both suggest `auth login --account <email>`.
- **`probe.ts`** — doctor's live per-service read probes via raw `fetch` + bearer token; classifies `ok | warn | fail`. Scope-presence checks (`hasScope`) key off the single representative scope per service.
- **`account.ts`** — `resolveAccount` (account resolution + write-protection; single source of truth) and `accountHeaderFields`.

## Auth model

- **BYO single-user OAuth**: each user creates their own GCP project + Desktop OAuth client. No shared/embedded client in v1.
- One BYO client authenticates **multiple Google accounts**; each is added as a test user (while in Testing) and authenticates via its own loopback run.
- **Progressive setup (steps 0–7)** driven by `setup.json`: `auth setup` finds the first incomplete step, performs it (if automatable via `gcloud`) or prints a Console deep-link + instructions, marks it done, re-invokes. Automatable: project create, API enable, credentials save, loopback token grant. Manual: Desktop OAuth client creation, consent screen, test-user add.
- **A completed `apis_enabled` step can go stale.** The step records the list of APIs it enabled. It is complete only while that list covers every API in `allApis()`; when a release adds one, the step is **stale**, and a stale step is an incomplete step everywhere completeness is read:
  - `auth setup` performs it as the next step, enabling only the missing APIs. Later steps keep their state — nothing is reset, and no account re-authenticates because an API was enabled.
  - `doctor` reports it as a failing setup check that names the missing APIs.
  - The home view's setup progress counts it as not done.
  - A **joined** install (`via: "team-join"`) asserted its APIs rather than recording them, and has no access to enable one, so it is never computed stale. It learns of a missing API from the runtime `API_NOT_ENABLED` error, whose suggestion for a joined install names the distributor and the API — never `auth setup` and never a Console link.
  - `API_NOT_ENABLED` on an owned install suggests `auth setup`, which is only true because of the rule above.
- **Loopback prepare/wait split**: `auth login --account X` runs prepare + wait in one blocking command (for humans). Agents use `--no-wait` (prepare-only, fast) then `auth login --wait` in a separate turn to bind the callback server.
- **Login account resolution**: `auth login` without `--account` resolves the target account — 0 accounts → first sign-in (Google shows its account chooser, no hint); exactly 1 account → re-auth that account; 2+ accounts → `ACCOUNT_REQUIRED` (the user must name which). The resolved account populates **both** the setup.html `authenticate as <email>` prompt **and** the Google `login_hint` (which pre-selects the account), so the user knows which browser profile/session to use. A post-OAuth mismatch is still caught by `ACCOUNT_MISMATCH`.
- **ID-token identity**: post-OAuth the lowercased ID-token `email` claim is the authoritative storage key; a `--account` mismatch refuses tokens (`ACCOUNT_MISMATCH`).
- **`auth publish`** walks Testing→Production to eliminate the 7-day Testing-state refresh-token expiry; doctor warns on `publishing_status=testing`.
- Lifecycle: `auth login`, `auth accounts`, `auth use <email>`, `auth revoke <email>`, `auth status`, `auth reset [--from N]`. First account auto-promotes to default; revoking the default auto-promotes another.

## Scope model (`src/auth/scopes.ts`)

- `BASE_SCOPES` = `openid email profile`.
- `SERVICE_SCOPES` = one representative scope per service: gmail→`gmail.modify`, calendar→`calendar`, docs→`documents`, drive→`drive`, slides→`presentations`, sheets→`spreadsheets`, chat→`chat.spaces.readonly`, meet→`meetings.space.readonly` (read-only, Google-classified sensitive; the `meet` service has no writes — [commands/meet-read.md](commands/meet-read.md#scope-and-api)).
- `ADDITIONAL_SCOPES` = scopes layered on top of a representative service scope but **not** implied by it, kept separate so per-service probes keep keying off the single representative scope: `gmail.settings.basic` (Gmail filter management), `drive.activity.readonly` (Drive activity timeline), and Chat's `chat.messages` (read, search, and send messages), `chat.memberships.readonly` (list members, name direct messages), `chat.memberships` (join a space, [commands/chat-invites.md](commands/chat-invites.md)), `chat.users.readstate` (mark read / unread), and `directory.readonly` (name the people behind ids; parent service `drive`, whose activity timeline is its main consumer). Adding an entry here means pre-existing accounts must re-auth once.
- **Chat messages use the one broad scope, like every other service.** `chat.messages` covers reading, searching, and sending in a single grant, rather than pairing `chat.messages.readonly` with `chat.messages.create`. It is one consent line instead of two, and later message writes need no second re-auth. The grant is wider than the command surface — the token can also edit and delete the account's messages, which no gws-axi command does — and that boundary is held in code, the same way `gmail.modify` is send-capable while `gmail send` is withheld. Spaces stay read-only because no command creates a conversation. Memberships take `chat.memberships` for `chat join`, the one membership write; it also permits adding and removing other people, which no command does, held in code like `chat.messages`. It sits beside `chat.memberships.readonly` rather than replacing it, so an account signed in before it keeps listing members and doctor names only the capability it lacks.
- `allScopes()` = base ∪ service ∪ additional, requested together at login (single consent screen). `REQUIRED_APIS` maps each service to its `*.googleapis.com` API (chat→`chat.googleapis.com`, meet→`meet.googleapis.com`); `ADDITIONAL_APIS` holds APIs that back a capability rather than a service (`driveactivity.googleapis.com`, `people.googleapis.com`).

## Config layout (XDG)

All state under `$XDG_CONFIG_HOME/gws-axi/` (default `~/.config/gws-axi/`):

- `setup.json` — progressive setup state.
- `config.json` — preferences incl. `default_account`.
- `credentials.json` — the user's downloaded Desktop OAuth client JSON.
- `setup.html` — generated Console deep-link page (regenerated each `auth setup`; the only browser surface).
- `accounts/<email>/{tokens.json,profile.json}` — per-account; `tokens.json` is `0600`.
- `accounts/<email>/settings.json` and `accounts/<email>/people.json` — per-account **caches** of remote data (the Calendar `weekStart` preference; resolved people). Each is its own file, carries fetch timestamps, and expires. Neither lives inside `profile.json`, which sign-in rewrites wholesale from the ID token. A missing, corrupt, or expired cache is a cache miss, never an error.

- **Every rewrite of a state file is atomic.** `tokens.json`, `profile.json`, `settings.json`, `people.json`, `setup.json`, `config.json`, `credentials.json` and `pending-auth.json` are written through `writeFileAtomic` (`src/util/atomic-write.ts`): a temporary file in the same directory, flushed with `fsync`, then renamed over the target (and the directory synced where the platform allows). The target is never truncated in place, so a full disk or a crash mid-write leaves the previous file intact rather than empty. Secret files (`tokens.json`, `credentials.json`, `pending-auth.json`, `people.json`) are created `0600` on every write; the others get the default mode less the umask. Two processes rewriting the same file each rename a complete file and the last one wins; there is no lock.
- Not routed through it: `setup.html` (regenerated from state on every `auth setup`) and files a user asks for with `--out` / `--json-out` / `--csv-out` (outputs, not state).

Reset = remove the config dir (or `auth reset`).

`XDG_CONFIG_HOME` and `GWS_AXI_ACCOUNT` are the only environment variables gws-axi reads
([api/conventions.md § Environment](api/conventions.md#environment)).

## Output system (TOON) — `src/output/`

- All output is TOON via `@toon-format/toon` `encode()`. Builders in `schema.ts`, renderers in `render.ts`, re-exported from `index.js`.
- **Schema builders** produce `FieldDef = { name, extract(item) }`: `field(name)`, `lower(name)`, `pluck(parent, child, alias?)`, `mapEnum(name, mapping, fallback, alias?)`, `computed(name, fn)`, `truncated(name, max, alias?)`. Missing values coerce to `""`.
- **Renderers**: `renderList(name, items, schema)` → `name[N]{cols}:` table; `renderObject(value)` → key/value; `renderHelp(suggestions)` → `help[N]:` block (`""` if empty); `joinBlocks(...)` → join non-empty blocks; `renderListResponse({header?, summary?, name, items, schema, suggestions?, emptyMessage?})` → composes header + summary + list (or empty scalar) + help.
- **Canonical empty-list shape**: empty `items` collapses to `{ [name]: emptyMessage ?? "0 <name> found" }`. Handlers not using `renderListResponse` replicate this by hand. (See [principles.md#canonical-empty-list-shape](principles.md#canonical-empty-list-shape).)
- **Self-describing header**: output includes `account: <email>`; `account_source: env` is added whenever a `GWS_AXI_ACCOUNT` pin decided the account, and `account_source: default` when 2+ accounts and the default was used implicitly. Handlers render `account:` themselves but receive only the resolved email string, so the **dispatcher** splices the source line in via `withAccountSource(resolution, output)` — inserted after the `account:` line, or prepended when a handler renders none. `accountSourceLabel` holds the rule; `accountHeaderFields` is the object-shaped form for handlers that build a header map.
- `--json` exists on `doctor` only.

## Error model

- All errors are `AxiError(message, code, suggestions[])` on **stdout**; unrecoverable → non-zero exit, idempotent no-ops → exit 0.
- `translateGoogleError(err, { account, operation })` maps Google errors to `AxiError`: 401/`UNAUTHENTICATED` → `TOKEN_INVALID` (+ publish nudge when not published); 403/`PERMISSION_DENIED` insufficient-scope branch; 404 → `NOT_FOUND`, which handlers re-wrap into domain codes (e.g. `DOCUMENT_NOT_FOUND`) with access-check suggestions.
- A 403 is `SCOPE_MISSING` only when Google's **reason** says the scope is insufficient, or its message says so in those words. A message that merely contains the word "scope" is not evidence of a scope problem; re-authentication advice attached to a failure it cannot fix is a dead end ([principles.md#no-dead-end-surfaces](principles.md#no-dead-end-surfaces)).
- Validation failures throw `AxiError(..., "VALIDATION_ERROR", [usage])`. Account-resolution codes: `NO_ACCOUNTS`, `ACCOUNT_NOT_FOUND`, `ACCOUNT_REQUIRED`, `NO_DEFAULT_ACCOUNT`, `ACCOUNT_MISMATCH`, `ACCOUNT_LOCKED`, `ACCOUNT_LOCK_INVALID`.
- `doctor` exit codes: `0` ok (incl. warnings), `1` failing check, `2` usage error.

## Account resolution & write-protection (`src/google/account.ts`)

`resolveAccount(requestedAccount, { mutation, commandName })` is the single source of truth, in order:

- 0 accounts → `NO_ACCOUNTS`.
- `GWS_AXI_ACCOUNT` set (non-empty after trim) → the **pin**, checked before anything else:
  - names an unauthenticated account → `ACCOUNT_LOCK_INVALID`.
  - `--account` names a different account → `ACCOUNT_LOCKED`.
  - otherwise → use the pinned account with `source: "env"`, which counts as explicit and so
    satisfies the `mutation` branch below.
- explicit `--account` → validate authenticated (`ACCOUNT_NOT_FOUND` else).
- exactly 1 account → use it (no flag needed).
- 2+ accounts + `mutation: true` + no explicit account → `ACCOUNT_REQUIRED`.
- 2+ accounts + read + no explicit account → use default; if none set → `NO_DEFAULT_ACCOUNT`.

The resolution carries a `source` of `"env" | "flag" | "single" | "default"`; `accountHeaderFields`
turns it into the `account_source` line. The `mutation` flag is declared per subcommand in each
service's dispatcher. `auth` subcommands do not route through `resolveAccount` and are not pinned —
they read `GWS_AXI_ACCOUNT` only as a fallback for `auth login`'s missing `--account`. Full contract:
[api/conventions.md § Environment](api/conventions.md#environment).

## --help routing

Services with a real dispatcher (e.g. Calendar) handle `--help` themselves so `<service> <sub> --help` shows subcommand-specific help; these are **omitted** from `COMMAND_HELP` in `cli.ts`. Pure help-printing stubs (`auth`, `doctor`) stay in `COMMAND_HELP` and use the SDK auto-help map. `TOP_HELP` is itself TOON-shaped.

## SessionStart hook

The SessionStart hook is installed **only** by the explicit `setup hooks` command (`gws-axi setup hooks`) — never auto-installed on first run, and there is no env toggle. This is the AXI standard: hooks register from a user-invoked setup command, not as a side effect of ordinary commands. The command delegates to `installSessionStartHooks({ marker: "gws-axi", timeoutSeconds: 10 })` from `axi-sdk-js`, which installs/repairs across Claude Code (`~/.claude/settings.json`), Codex (`~/.codex/hooks.json` + `config.toml`), and OpenCode. It is idempotent and self-repairing (updates a stale executable path). The hook runs bare `gws-axi` — the content-first home view (account, other accounts, write protection, setup progress, help), which reads local state only and makes no network calls. `gws-axi doctor --summary` is the separate one-line health check (setup progress / ok / N failing checks) and exits 1 when anything fails. Full contract: `specs/commands/setup.md`.
