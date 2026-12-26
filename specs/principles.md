# Principles

The project's philosophy, written down as principles. Each is decisive: it picks a side of a real trade-off so an implementer can resolve an unspecified case the way the author would. Feature specs reference the relevant entries *down* into their own `## Principles` sections (`principles.md#<anchor>`).

The umbrella over most of these is **agent-first output**: every response is meant to be read and acted on by an LLM agent in one pass, without re-querying and without parsing noise. The principles below are the teeth of that stance.

## minimal-default-schemas

Default output carries only the fields an agent needs to act; richer detail is opt-in behind explicit flags, never on by default. Long text is truncated to a fixed cap (500 chars) unless `--full`; lists default to a bounded `--limit`.

> **Why:** Token-budget discipline. An agent should parse a response and act without paying for fields it didn't ask for or re-querying for ones it did. Progressive disclosure keeps the common case cheap and the detailed case reachable.

## provenance-by-default

When a command surfaces content an agent may port into another system (download it, copy it, re-author it elsewhere), the content's **provenance** — which revision/version it came from, when, and by whom — rides along in the *default* output, not behind a flag. This deliberately overrides [minimal-default-schemas](#minimal-default-schemas) for the narrow case of provenance fields: they are always worth their tokens.

> **Why:** gws-axi is the read side of cross-system content moves — an agent reads a Doc here and writes it into a ticket, a repo, or another document. If it can't see *which version* it read, the destination records content with no traceable source, and a later "is this still current?" question is unanswerable without a re-query the agent won't know to make. Provenance is the one piece of metadata whose absence silently corrupts the downstream artifact, so it is never opt-in on a content read. This rules out hiding revision identity / recent-revision context behind `--full` on commands whose output is meant to be carried elsewhere.

## contextual-help-suggestions

Every response — success *and* error — carries a `help[]` array of concrete, runnable next-step commands tailored to the current state, referencing the real IDs/accounts from the result. Never generic advice.

> **Why:** The response is self-guiding: the agent's next move is in hand without a separate lookup. Generic help teaches nothing the agent couldn't already read in `--help`.

## ids-are-first-class

When a command surfaces records that an agent will act on or hand to another tool, the identifier (fileId, revisionId, messageId, …) is a first-class column, never truncated, and echoed into the `help[]` next-step suggestions. Discovery output exists to produce IDs the caller can use elsewhere.

> **Why:** gws-axi is frequently the discovery layer in a larger workflow — an agent surveys, finds the relevant items, and the ID is the handoff to the next step (re-fetch, mutate, or a separate tool). An ID that's truncated or buried forces a re-query and breaks the chain. This is a sharpened, cross-command case of [minimal-default-schemas](#minimal-default-schemas) and [contextual-help-suggestions](#contextual-help-suggestions): trim everything else, never the ID.

## surface-completeness-limits

When an API cannot guarantee a complete or exact result — the upstream documents the response may omit data, or the data is a lossy/partial representation — the command states that limit in its output (a `note`/`warning` field or `help[]` line), rather than presenting a partial result as if it were whole.

> **Why:** Traceable, trustworthy results are an AXI goal. An agent that's told "this list may omit older entries" can reason about the gap and seek another source; one handed a silently-partial list will treat it as exhaustive and conclude wrongly. Honesty about coverage is more useful than a clean-looking lie.

## no-dead-end-surfaces

A command that cannot do the thing names the command that can. Every `NOT_IMPLEMENTED` /
`NOT_SUPPORTED` short-circuit, every stubbed subcommand's `--help`, and every service help
screen that lists stubs points at the working alternative — **with its limits stated** — or
says plainly that no alternative exists. Never leave the caller holding only "not
implemented; see `--help`", where `--help` lists the same unimplemented command.

> **Why:** Agents don't browse a command surface; they act on the response in front of them.
> A refusal whose only suggestion loops back to the surface that refused is a closed circuit,
> and the agent's next move is to leave the tool entirely — extract the OAuth token and
> hand-roll raw API calls, discarding write-protection, error translation, and every other
> guarantee gws-axi exists to provide. A wrong turn inside the tool is recoverable; being
> pushed outside it is not. The signpost must also be honest about where the alternative
> falls short ([surface-completeness-limits](#surface-completeness-limits)) — these
> substitutes are typically wholesale-replace standing in for a granular edit, and a
> signpost that oversells is worse than none. `gmail send`'s redirect to `draft` is the
> reference shape.

## toon-over-json

Output is TOON, not JSON. JSON is debugging-only (`doctor --json`).

> **Why:** TOON's tabular `name[N]{cols}:` form is more token-dense and more legible to an agent than JSON for list/record data — directly serving the agent-first stance.

## canonical-empty-list-shape

An empty list collapses to a scalar human-readable message under the list's own field name (`<name>: <reason>`) — not `<name>[0]:` plus a sibling `message:` field.

> **Why:** One field to read instead of two; the array-vs-string polymorphism *is* the signal that the list was empty. A uniform empty shape across every command means an agent handles "nothing found" the same way everywhere.

## structured-errors-to-stdout

All errors are `AxiError` with a stable `code` and actionable `suggestions[]`, written to **stdout** (not stderr). Google API errors are always funneled through `translateGoogleError` — never surfaced raw.

> **Why:** Agents read one channel and parse a predictable shape. Raw Google error JSON, or a message on stderr, is unparseable noise that corrupts the output contract.


## fail-loud-on-unknown-flags

Every command declares the flags it takes, and refuses any other by name — before any network
call, with exit code 2, listing the command's valid flags and pointing at its `--help`, so the
agent corrects itself in one turn. The same goes for the values of list flags such as
`--fields`: an unknown name is an error, not a skipped column. A flag that is a likely guess for
one that exists (`--transparency` for `--free`/`--busy`, `--url` for `--callback-url`) gets a
targeted hint. `--help` is always allowed, and `--account` on every command that acts as an
account.

> **Why:** a dropped flag is worse than an error. The command succeeds, the output looks filtered
> or applied, and the caller acts on it — `calendar update --transparency transparent` reported
> success while changing nothing (#62). This is AXI principle 6, "Fail loud on unrecognized
> input" ([kunchenguid/axi#63](https://github.com/kunchenguid/axi/pull/63), from
> [#62](https://github.com/kunchenguid/axi/issues/62)); `axi-sdk-js` does not enforce it, so
> gws-axi does.

How it is enforced: commands parse with `parseArgs` in `src/util/flags.ts`, or their dispatcher
entry declares a `flags` spec checked by `checkFlags` before the handler runs. A test fails when
a subcommand has no declaration or its declaration disagrees with the flags its `--help`
documents.

## no-dependency-noise-on-stdout

Stdout is exclusively AXI-structured output. Never leak dependency chatter (`gcloud` stderr, raw `googleapis` errors, library logs) into it.

> **Why:** The agent parses stdout as a contract. Any tool chatter mixed in breaks parsing. This is the input side of the same discipline as [structured-errors-to-stdout](#structured-errors-to-stdout).

## self-describing-account-header

Every command echoes `account: <email>` in its output. It adds `account_source: env` whenever a `GWS_AXI_ACCOUNT` pin decided the account, and `account_source: default` when 2+ accounts are authenticated and the default was used implicitly. An account named by `--account` needs no source line — it is already on the command line.

> **Why:** Parallel agent sessions share one config file. The response must state which account it acted as, so a default changed by another session never silently misleads the reader. The `env` source matters for the opposite reason: an environment pin is *invisible* on the command line, so the response is the only place a reader can learn the session was constrained ([env-pins-context-never-expands-capability](#env-pins-context-never-expands-capability)).

## write-protection-requires-explicit-account

With 2+ accounts authenticated, **write** operations REQUIRE an explicit account choice; reads fall back to the configured default. With exactly 1 account, neither requires one.

"Explicit" means the caller named the account for this invocation — `--account <email>` — or the environment pins it for every invocation via `GWS_AXI_ACCOUNT` (see [env-pins-context-never-expands-capability](#env-pins-context-never-expands-capability)). Both are deliberate acts by whoever runs the command; what write-protection forbids is the *implicit* path, where a mutation silently inherits a `default_account` another session may have just changed. Absent either, the error is `ACCOUNT_REQUIRED`.

> **Why:** In shared-config parallel sessions, one session flipping the default must never cause another's write to land on the wrong account. A little friction on writes buys zero silent wrong-account mutations. Reads are reversible, so they keep the convenience. An environment pin satisfies the rule rather than bypassing it: it is set once, out of band, by the operator configuring the session — and unlike the default, no other session can change it.

Not the default account for writes, because another session sharing the config can change the default while this one runs.

## env-pins-context-never-expands-capability

An environment variable may only **pin ambient context** the operator has already decided out of band — which account to act as, where config lives. It never enables a capability, unlocks a behavior unreachable by flag, or turns something on as a side effect. And every choice an env var makes is echoed in the output that acted on it (`account_source: env`), so the reader can see it.

The corollary is a ceiling on how much env vars may ever do here: `GWS_AXI_ACCOUNT` and `XDG_CONFIG_HOME` are the whole surface. There is deliberately no env toggle for hook installation (`specs/commands/setup.md`), no env-selected output format, no env flag that turns a refusal into a success.

> **Why:** An agent inherits its environment silently and never sees it in the transcript. That property is exactly what makes env vars right for a pin — an operator constrains a session once, and no prompt injection or flag guess undoes it — and exactly what makes them wrong for capability. A behavior reachable *only* through an invisible variable is a behavior nobody reviewing the command line can audit, and the failure mode is discovering after the fact that a session's environment, not its instructions, decided what it could do. Pinning is the safe half: it can only narrow what happens, and the echo makes even that narrowing visible in the response.

## authoritative-identity-from-id-token

The account storage key is always the OAuth ID-token `email` claim (lowercased), never a user-supplied string. A `--account` expectation that mismatches the returned email refuses to write tokens (`ACCOUNT_MISMATCH`).

> **Why:** Prevents identity spoofing via flag and catches the common "clicked the wrong account in Google's chooser" mistake at the moment it happens.

## byo-oauth-single-user

Ship BYO-only — each user brings their own Google Cloud OAuth client. No embedded shared client. Do not add one without hitting a documented re-assessment trigger (see `docs/shared-client-future.md`).

> **Why:** A shared client carrying Gmail scopes requires perpetual, costly CASA security audits with suspension risk on miss; BYO confines suspension blast-radius to one user and removes all ongoing compliance overhead. Ship-first, verify-later.

Why, and the options weighed: [0001](decisions/0001-byo-oauth-client-only.md).

## never-auto-launch-browsers

The CLI never opens a browser itself. `setup.html` is the single browser surface; the CLI prints a `file://` link the user clicks, and all Console deep-links live on that page.

> **Why:** Auto-launching hits whatever Chrome profile is default, which is usually the wrong Google account. A link the user clicks from their own terminal lands in the profile they intend.

## read-only-stays-read-only

Commands classified as reads must not mutate server state as a side effect of reading — including not triggering writes on the upstream service (e.g. opening a document in a way that records a new revision or access event). Diagnostics (`doctor`) are likewise strictly read-only and safe to run anytime.

> **Why:** Agents run reads liberally, in parallel, and inside automated hooks. A read with a hidden write is unsafe to retry and corrupts exactly the history an exploration command exists to observe. Keeping reads pure makes them free to call.

## single-source-of-truth-helpers

Cross-cutting rules live in exactly one place and every call site routes through it: account resolution → `resolveAccount` (`src/google/account.ts`); Gmail label name↔id resolution → `src/commands/gmail/labels-shared.ts`; Google error translation → `translateGoogleError` (`src/google/client.ts`).

> **Why:** A rule copied into N call sites drifts into N subtly-different rules. One implementation, many callers, means write-protection (and every other shared rule) is enforced identically everywhere.

## gmail-send-out-of-scope-by-design

Gmail `send` is intentionally NOT implemented — it short-circuits with `NOT_SUPPORTED`, redirecting to `draft`. This is a product boundary enforced in code, not a token limitation (the granted `gmail.modify` token *is* send-capable). Do not "implement" send.

> **Why:** No Gmail scope grants drafting + label edits while withholding send, so the safety boundary "agent composes, human sends" can't be drawn with scopes — it's drawn in code instead. Crossing it would let an agent send mail unsupervised.

Not a `send` verb, because no Gmail scope allows drafting while withholding send, so only the code can keep a person between the agent and the recipient.

This is a rule about Gmail, where a draft exists for the human to review and release — not a general "gws-axi never sends". `chat send` is implemented, deliberately, because Google Chat has no draft to stop at; the reasoning and the safeguards that replace the review step are in [commands/chat-send.md](commands/chat-send.md#why-chat-sends-when-gmail-does-not). Neither command is to be "aligned" with the other.

## composed-output-is-wire-final

When gws-axi composes content that reaches another person — a draft a human will send without re-authoring, or a message gws-axi sends itself — the command is responsible for the representation that reaches the **recipient**, not merely for content that looks right at an intermediate step. Choose the wire format whose rendering this tool controls, never rely on the receiving or sending client to infer structure from unstructured text, and verify against the delivered artifact rather than the request or the compose view.

> **Why:** Every composing surface has a point where the content looks correct and is not yet what the recipient will see. For Gmail it was the compose window: single-part `text/plain` was correct there and hard-wrapped on arrival, with no signal in between. For Chat it is the request body: markup is interpreted on the way in, and only the stored message shows what it became. A check made at the intermediate step passes on exactly the defects this rule exists to catch.

## preview-to-stdout-full-data-to-a-file

When a command can return more data than fits an agent's turn, stdout carries a small,
capped, agent-readable **preview**, and the **full payload goes to a file** only when an
explicit per-format flag asks for it (`--json-out[=path]`, `--csv-out[=path]`;
[api/conventions.md § Export files](api/conventions.md#export-files)). Writing the file never
changes the preview. gws-axi never offers a `--json`-to-stdout dump, and never picks the
format from a path's extension or a `--format` selector: the flag names the format.

> **Why:** stdout is for *deciding* — is this the right data, what are the columns — and a
> raw dump there defeats every other principle on this page. But an agent that has decided
> needs the whole result to process with `jq`, `csvkit` or a script, and re-querying with
> `--full` is a second call that still lands in the context window. A side-channel file, named
> in the response with its columns, gives the agent the full data without reading it. This is
> the house realization of the cross-AXI discussion in
> [kunchenguid/axi#32](https://github.com/kunchenguid/axi/issues/32); AXI itself does not
> prescribe it, so it is a gws-axi rule, applied only where a command's payload can exceed
> its cap.

Not a `--json` dump to stdout or a re-query with `--full`, because both put the whole payload in the context window the preview exists to protect.
