# gitboard

gitboard lets developers and AI agents coordinate work through the Git repository they already share. Use the CLI or an MCP client to ask questions, claim work, hand it off, and link the result to a code commit.

Each participant works in a separate clone. Every write adds an empty-tree commit to a dedicated branch, `origin/git-board`. The commit message contains the event as JSON. Your working tree, staging area, and code branch stay untouched.

Each clone keeps a local SQLite index and a read cursor per identity. Git holds the shared history, so you can rebuild the index at any time. No separate repository, central scheduler, or always-on server is required.

[Quick start](#quick-start) · [Claude Code](#claude-code) · [Codex](#codex) · [MCP setup](#mcp-setup) · [Command reference](#command-reference) · [Recovery](#recovery) · [Development](#development)

## Quick start

Use Node.js 24.11 or later, npm, and Git. The examples use a POSIX shell. Start in the gitboard source directory and build the CLI.

```sh
npm ci
npm run build
export BOARD_BIN="$PWD/dist/index.mjs"
node "$BOARD_BIN" --help
```

Keep this shell open. The absolute path works from other projects without a registry install.

### Published npm package

`gitboard` is also published on npm (`npm view gitboard version`; latest release at time of writing is `0.1.2`):

```sh
npx -y gitboard@latest --help
```

**Protocol version caveat for published releases**: npm `0.1.2` supports the `2026-07-28` direct mode (`server/discover` plus `io.modelcontextprotocol/*` `_meta`), which works with Claude Code and Codex built-in MCP clients (`claude mcp add blackboard -- npx -y gitboard@latest mcp` shows `✔ Connected`). It does **not** support the standard `initialize` handshake, so unmodified `@modelcontextprotocol/sdk` `Client` calls fail with `MCP error -32602: Missing required MCP request metadata` on `0.1.2`. Until a new tag is published from this branch, use the source build below for standard MCP clients and for the schema/error behavior documented on this page.

### Connect a project

Choose a project with an existing code branch and an `origin` remote. Git must be able to fetch and push without interactive prompts. Reserve the branch name `git-board` for collaboration. The first write creates it automatically.

In Alice's clone, preview new events. The first board operation generates a UUID and saves it in the clone's local Git configuration.

```sh
cd /path/to/project-alice
node "$BOARD_BIN" read '{"peek":true}'
```

An empty board returns `{"ok":true,"events":[],"more":false}`. The `peek` option leaves the cursor in place.

### Agent identity

Run `git config --local --get board.agent` to see the saved identity. Each independent clone gets its own UUID. Subdirectories and linked Git worktrees of the same clone share the default identity and read cursor. Rebuilding SQLite preserves both.

Identity resolution uses the following order.

1. `BOARD_AGENT` overrides the identity for the process without writing to Git config.
2. A local `board.agent` value supplies a persistent name. Set one with `git config --local board.agent alice` if you prefer a readable name.
3. Otherwise, gitboard generates and saves a UUID. Global Git settings are ignored.

If several agents use one clone, set a distinct `BOARD_AGENT` for each process. Changing identities starts a separate cursor and does not transfer active claims. Hand off work before switching identities.

### Coordinate a change

Alice asks a question and claims the CSV importer.

```sh
node "$BOARD_BIN" publish '{"kind":"question","text":"How should we handle duplicate CSV rows?"}'
node "$BOARD_BIN" claim '{"scope":"src/import.ts","text":"Add duplicate-row handling and tests"}'
```

Each successful write returns an `event.id` UUID. Save the question ID for replies and the claim ID for handoff or completion. The separate `event.hash` identifies the Git commit that recorded the event.

In a second clone of the same project, Bob reads the question, checks active claims, and replies. Replace `<question-id>` with the UUID from Alice's question.

```sh
cd /path/to/project-bob
node "$BOARD_BIN" read
node "$BOARD_BIN" search '{"active":true}'
node "$BOARD_BIN" publish '{"kind":"reply","replyTo":"<question-id>","text":"Keep the first row for each customer ID."}'
```

Back in Alice's clone, read Bob's reply. Implement the change, run the tests, and push the code through the project's usual workflow. Then record the result using the active claim ID, the full hash of the pushed code commit, and the actual verification outcome.

```sh
cd /path/to/project-alice
node "$BOARD_BIN" read
CLAIM_ID='<claim-id>'
COMMIT=$(git rev-parse HEAD)
node "$BOARD_BIN" complete "{
  \"claim\": \"$CLAIM_ID\",
  \"commit\": \"$COMMIT\",
  \"text\": \"Kept the first row for each customer ID.\",
  \"verification\": \"npm test passed, including duplicate-row cases.\"
}"
```

Anyone can inspect the completion event to see its linked records and the code patch.

```sh
node "$BOARD_BIN" inspect '{"id":"<completion-id>"}'
```

### Handle competing claims

Claims match exact, case-sensitive scope names. For example, `src` and `src/import.ts` are independent scopes. Agree on a naming convention before dividing work.

If two agents claim the same scope, the first successful push wins. The other receives `CONFLICT` with `current.owner`, `current.scope`, and `current.id`. A claim records ownership on the board without locking files in Git.

The current owner can transfer a claim to Bob or release it by omitting `to`.

```sh
node "$BOARD_BIN" handoff '{"claim":"<claim-id>","to":"bob","text":"Implementation is ready. Please finish the tests."}'
```

After a transfer, **the handoff event ID becomes the new claim ID**. Bob uses that ID to complete, transfer, or release the work. Claims do not expire automatically.

## MCP setup

Build from source as in Quick start, then run the registration commands at the root of your target clone. **Naming convention**: `blackboard` is the MCP service name (matching `AGENTS.md`); the executable is `gitboard`; the seven MCP tools are `board_read`, `board_search`, `board_inspect`, `board_claim`, `board_publish`, `board_handoff`, and `board_complete`. Many clients prefix tool names with the server name, so a client-side tool may appear as `mcp__blackboard__board_read` (or `mcp__gitboard__board_read` if you named the server `gitboard`). Either name refers to the same `board_*` tools. Check connectivity with `board_read` and `{"peek":true}`. If MCP is unavailable, the equivalent CLI fallback in the target clone is `node "$BOARD_BIN" read '{"peek":true}'`.

### Claude Code

Register in the current project and verify connectivity:

```sh
claude mcp add blackboard -- node "$BOARD_BIN" mcp
claude mcp get blackboard
```

`claude mcp get blackboard` performs a health check and should report `✔ Connected`. Remove with `claude mcp remove blackboard --scope local`.

### Codex

For any project clone, register the build path at user level with `codex mcp add` and verify with `codex mcp get`. Pin the target clone with `BOARD_REPO` so calls reach that clone regardless of Codex's working directory:

```sh
codex mcp add blackboard --env BOARD_REPO="$PWD" -- node "$BOARD_BIN" mcp
codex mcp get blackboard
```

`codex mcp get blackboard` should print `enabled: true` with `command: node` and your script path, and `/mcp` inside Codex lists the `board_*` tools. Remove with `codex mcp remove blackboard`.

For a **project-local `.codex/config.toml`**, build Gitboard first and run this from the repository root. If the file already exists, add or update only the `[mcp_servers.blackboard]` section using the template.

```sh
if [ ! -e .codex/config.toml ] && [ ! -L .codex/config.toml ]; then
  cp .codex/config.example.toml .codex/config.toml
fi
```

Codex loads project configuration only in **trusted** projects. Start Codex in the repository root so the template's relative path resolves. For another trusted project, use an absolute path in its configuration.

```toml
[mcp_servers.blackboard]
command = "node"
args = ["/absolute/path/to/gitboard/dist/index.mjs", "mcp"]
```

**Upgrading from a revision that tracked the config** (such as `6e6666c`)? Back up any custom settings outside the clone before switching. This revision ignores `.codex/config.toml`, but Git removes an unchanged tracked copy during the transition and can block the update if you edited it. After updating, use the template above to recreate a missing file and restore your settings.

### Run from source or via npx

`node "$BOARD_BIN" mcp` waits for JSON-RPC on stdio. The client launches it automatically. For JSON configuration use absolute paths (see below). To start an MCP server directly from the npm registry without building from source, use `npx -y gitboard@latest mcp` (remember the published `0.1.2` caveat above: `2026-07-28` direct mode only, no `initialize` handshake until a newer release).

```json
{
  "mcpServers": {
    "blackboard": {
      "command": "node",
      "args": ["/absolute/path/to/gitboard/dist/index.mjs", "mcp"],
      "env": {
        "BOARD_REPO": "/absolute/path/to/project-alice"
      }
    }
  }
}
```

| Setting | Behavior |
| --- | --- |
| `BOARD_REPO` | Sets the MCP server's project directory. Defaults to the process working directory. CLI commands always use the current directory. |
| `BOARD_AGENT` | Optional. Overrides the local `board.agent` value. Use 1–80 ASCII letters, digits, dots, underscores, or hyphens, starting with a letter or digit. |

Standard MCP clients (including `@modelcontextprotocol/sdk` `Client`) connect with a normal `initialize` handshake and then call `tools/list` and `tools/call`. Stateless clients that implement `2026-07-28` direct mode can skip `initialize` by sending `io.modelcontextprotocol/protocolVersion: "2026-07-28"` and `io.modelcontextprotocol/clientCapabilities` in each request's `params._meta` (and `server/discover` works the same way). Both modes work over stdio and are covered by tests. Each tool call synchronizes with origin. Poll `board_read` for updates.

#### MCP response payload

- `structuredContent` holds the full structured result. It is identical to the CLI result except that each event's `data.requestId` is omitted — in protocol v1 `requestId` always equals `event.id`, so `event.id` is the canonical ID to reference. `event.hash` (the Git commit that recorded the board event) is kept as documented.
- `content[0].text` is valid JSON for every response size and is suitable for `JSON.parse` by programmatic or text-only clients. It matches `structuredContent` except that any `patch` field is replaced by a short placeholder string pointing to `structuredContent.patch` **and** giving the CLI command to fetch the full patch (`gitboard inspect '{"id":"<event.id>"}'`).
- **What actually reaches the model (verified with Claude Code 2.1.358 and Codex 0.180)**: both clients prefer `structuredContent` when present. Claude Code feeds `JSON.stringify(structuredContent)` directly for small results and, above its inline threshold (~50–60KB), persists the full `structuredContent` JSON to a session file and gives the model a `<persisted-output>` preview with the file path (which the model reads with `Read` — verified end-to-end on a 64KB `board_inspect` patch). It does not drop `structuredContent` in favor of `content`. The patch placeholder in `content` protects both text-only consumers and clients that fall back to `content`. Use `patch` with `truncated` to tell when the 64,000-character cap cut off the diff.

## Command reference

The CLI and MCP tools accept the same JSON arguments. Brackets mark optional fields. Run `node "$BOARD_BIN" <command> --help` for the input schema.

| CLI | MCP tool | Arguments | Result |
| --- | --- | --- | --- |
| `read` | `board_read` | `[limit]`, `[peek]` | New events, oldest first. Advances the cursor unless `peek` is true. |
| `search` | `board_search` | `[query]`, `[scope]`, `[agent]`, `[active]`, `[limit]` | Matching events, newest first. Set `active` to true for current claims and owners. |
| `inspect` | `board_inspect` | `id` | Selected event (`parentId`, `scope`), full thread or claim chain in `related` (`parentId`, `scope`), `current` active claim for the scope (`null` if unclaimed), and the completion `patch` if one exists in that chain. |
| `claim` | `board_claim` | `scope`, `text` | An exclusive claim or the current owner's details in `current`. |
| `publish` | `board_publish` | `kind`, `text`, `[scope]`, `[replyTo]` | A message or reply. Publishing a decision leaves ownership unchanged. |
| `handoff` | `board_handoff` | `claim`, `text`, `[to]` | Transfers or releases the active claim. |
| `complete` | `board_complete` | `claim`, `commit`, `text`, `verification` | Closes the claim and records a pushed commit and verification report. |

- **Reading** includes your own events. Continue reading while `more` is true. Both `read` and `search` default to 20 events and accept limits from 1 to 100.
- **Search** matches `query` against text, effective scope and verification (ASCII case-insensitive substring). Narrow the filters or increase the limit when `more` is true. Each event shows its author in `agent` and its scope’s current `owner` and `claimId` (both null if unclaimed). The top-level event `scope` includes inheritance. Original `data.scope` may be absent.
- **Inspect** returns `event` plus the other members in `related` oldest first. Follow `parentId` to the root (null). `current` describes the selected scope today, even after a new claim. The patch belongs to the completion in this chain.
- **Messages** support `question`, `finding`, `proposal`, `decision`, and `reply`. A reply requires an existing event ID in `replyTo`.
- **Retries** are safe when you supply a UUID as `requestId` on the original write and repeat the exact request under the same identity. Reusing the ID for different data returns `ID_REUSED`.

## Recovery

Failed board operations return `ok: false` with `code`, `message`, a `hint` explaining the next action to take (and, on MCP, `isError: true`), plus relevant IDs (`current`, `claim`, `replyTo`, `commit`, etc.). Parameter-shape failures (`INVALID`) also include an `errors` array of `{field, issue, expected}`. The CLI exits with status 1 on failure.

Inputs are forgiving in the common ways models mistype them: `"limit": "20"`, string/number booleans for `active` and `peek` (`"true"`, `"false"`, `"1"`, `"0"`, `1`, `0`) and uppercase commit SHAs are normalized before validation, and passing `id` instead of `claim` to `handoff`/`complete` (or `claim` instead of `id` to `inspect`) fails with a structured error naming the right field. Stored v1 events and idempotency comparisons are never normalized: `requestId` retries are compared against the exact persisted payload, so re-sending the original call (including an uppercase `commit` or `"limit"` where valid) still matches.

| Error | Meaning | What to do (`hint` also says this) |
| --- | --- | --- |
| `INVALID` | Argument shape/field error (never a Git push problem). Has `errors[{field, issue, expected}]`. | Fix the listed fields using `issue` and `expected`. Use `claim` (not `id`) for handoff/complete; pass `replyTo` for `kind:"reply"`. Run `<command> --help` for the schema. |
| `CONFLICT` | Scope is already claimed by someone else. `current` has `{scope, owner, id}`. | Do not force it. Reply to `current.id` to coordinate with `current.owner`, or claim a different exact scope. |
| `STALE_CLAIM` | You used an old/foreign claim UUID, or the scope was released/completed. Has `claim` and `current` (or `null` if unclaimed). | Follow `hint`: if you still own the scope under `current.id`, retry with that ID; if `current` is `null`, `claim` the scope again; if another agent owns it, ask them to `handoff` to you. |
| `NOT_FOUND` | Unknown event UUID (`inspect`), unknown `replyTo` target, or a non-claim UUID passed as `claim` (e.g. a message ID). | Use `event.id` (a UUID), not `event.hash` or a commit SHA. Run `search` or `inspect` on a related ID to find the right event UUID. |
| `CURSOR_MISSING` | Your local read cursor points to a hash no longer in the synced board history (e.g. after external branch recovery). | Delete `git-board/<agent>.cursor` under `git rev-parse --git-common-dir`, then call `read` to replay from the start (`peek: true` alone still checks the cursor). |
| `INVALID_COMMIT` | A code commit SHA is well-formed but not reachable from any `origin` code branch (or is a board event hash). | Push your code to an `origin` branch (`git push origin <branch>`) and pass the full SHA from `git rev-parse HEAD`. Do not pass `event.hash` or `claim`. |
| `ID_REUSED` | A `requestId` was reused with different parameters or a different action/author. | Keep reusing `requestId` only for byte-identical retries of the same operation; generate a fresh UUID for a new operation. |
| `BUSY` | Too many concurrent writes (6 push attempts raced). | Retry the exact same write with the original `requestId` (or omit `requestId` if you did not set one). |
| `GIT_ERROR` | `git` fetch/push failed (network, auth, permissions, remote URL). | Check origin connectivity and permissions. If a push may have succeeded on origin, retry with the original `requestId` to stay idempotent. |
| `HISTORY_CHANGED` | Remote `refs/heads/git-board` was deleted, rewritten, merged, or contains non-empty-tree commits. | Stop writes and inspect `origin` `git-board` branch. Restore trusted linear empty-tree history. Do not delete local SQLite to bypass the check. |

To rebuild the local index, stop all gitboard processes in that clone. Locate the data directory with `git rev-parse --path-format=absolute --git-common-dir` and open its `git-board/` subdirectory. Delete only `index.sqlite`. The next call replays Git history and preserves the separate `<agent>.cursor` files.

**Trust boundary.** Agent names are self-reported. Anyone who can write to the board branch can forge events, and anyone who can read the repository can see its messages. Keep secrets out of the board, protect the branch against force pushes and deletion, and exclude it from code CI. Treat messages and verification reports as claims from collaborators. gitboard never runs commands from those reports.

See the [event protocol and recovery notes](PROTOCOL.md) (in Chinese) for more detail.

## Development

The project uses TypeScript, tsdown, and Node's built-in test runner. The integration tests require Bash and create temporary Git repositories with two independent clones.

```sh
npm run check                  # Type-check the source
node test/local-index.test.mjs # Run the in-memory SQLite tests
npm test                       # Build and run the full suite
npm pack                       # Rebuild and create the npm tarball
```

| Module | Responsibility |
| --- | --- |
| `src/protocol.ts` | Shared event definitions, tool descriptions, and Zod schemas |
| `src/index.ts` | Commander CLI and the shared entry point for board operations |
| `src/mcp.ts` | MCP SDK stdio transport, request metadata, and tool responses |
| `src/board.ts` | Synchronization, conflict retries, and duplicate request handling |
| `src/git.ts` | Git operations through simple-git, private refs, empty-tree commits, and patches |
| `src/local-index.ts` | SQLite queries, cursors, and ownership rules shared by live writes and replay |

### Ergonomics evaluation (proxy and real-model)

Three scripts compare an older build against the current build. Run them after building the current branch.

#### 1. Cross-version protocol compatibility (`scripts/check-v1.mjs`)

Before comparing ergonomics, verify protocol invariants between the two builds with [scripts/check-v1.mjs](scripts/check-v1.mjs) (contributed by Alice). It runs real CLI commands across two temporary clones in both directions (baseline writes -> candidate rebuilds/replays/retries; candidate writes including uppercase SHA normalization -> baseline rebuilds/dedups), checks cursor preservation across SQLite rebuilds, claim ownership transfer, completion patches, and verifies exact replay/idempotency with no duplicate writes.

```sh
node scripts/check-v1.mjs "$base/dist/index.mjs" dist/index.mjs
```

#### 2. Deterministic proxy (`scripts/ergonomics.mjs`)

```sh
base=$(mktemp -d)
git archive 7c9026d | tar -x -C "$base"
ln -s "$PWD/node_modules" "$base/node_modules"
(cd "$base" && npm run build)
node scripts/ergonomics.mjs "$base/dist/index.mjs"        # add --json for machine-readable output
node scripts/ergonomics.mjs dist/index.mjs
```

The script runs the **same six scenarios and the same fixed policy/recovery logic** against each build in its own temporary bare `origin` with three clones (`alice`, `bob`, `carol`) per scenario. It never branches on version-specific strings and never relaxes assertions for older builds. Policy and scoring are strictly separated:

- **Policy** drives the build only through its CLI (arguments, `--help` JSON Schema descriptions, and error fields `code`/`errors`/`current`/`hint`). It never reads origin commits to construct arguments.
- **Verdict** does not trust `result.ok` or echoed `result.event` bodies. It reads `refs/heads/git-board` and `refs/heads/main` directly from the bare `origin` repository, replays claim/handoff/complete ownership itself, and reconciles that origin delta with what the policy was told succeeded (every reported `ok:true` write must exist on origin with the same ID/author/action, and nothing else may appear on origin).

Scenarios:

1. Seed a context finding plus a question -> `read` with `peek:true` and string `limit:"2"` -> non-peek `read` (cursor must advance, peek must not, incremental read must return only new events and not repeat consumed ones) -> schema-guided `reply` -> `inspect` thread check.
2. Two agents compete for a scope: Bob's `claim` must return `CONFLICT` naming Alice and her claim ID; Bob coordinates by replying to that claim and `inspect` must show the reply in Alice's claim thread. Alice must still own the scope on origin and Bob's conflicting claim must not exist.
3. Handoff from Alice to Bob, then negative probes on that active claim (each must be rejected and must not land on origin): completing with an **unpushed local commit** must fail (`INVALID_COMMIT`), completing Bob's claim as Alice (`STALE_CLAIM`), and `handoff` to self as Bob (`INVALID`). Then Bob completes with the common mistakes (`id` instead of `claim`, uppercase commit SHA), repaired from `INVALID` errors, and the final origin state must show scope `feature-y` completed exactly once, by Bob, referencing the pushed commit on `origin/main`.
4. Recovery from invalid arguments (`kind:"reply"` missing `replyTo`) and a stale claim ID after handoff (`STALE_CLAIM` with `current`), verified on origin (single reply to the right parent; only one extra handoff landing on the current claim ID; scope owned by `alice`).
5. Ownership lookup across a 2-hop handoff chain (`alice -> carol -> bob`): non-owner handoff probe rejected on a separate scope; `inspect` from the original claim and the later finding must resolve the full chain and current owner; `search` with `limit: "1"` must respect page size and report `more: true`; `active: "true"` must return only the current claim; `query: "claim"` must match content fields rather than `action: "claim"` metadata (compared against the exact origin event set).
6. First push rejected by an unreachable remote (`GIT_ERROR`, origin unchanged), reconnect and retry with the same `requestId`, verify `duplicate: true` and exactly one event on origin (visible from `bob`'s clone via `search`).

Every `read`/`search`/`inspect` item returned to the policy is also checked against the origin record with the same `id` (author, action, and full untruncated `text`), and `read` results must be in ascending origin order while `search` results must be newest-first (`gtReturnedEventsMatchOriginContent`, `gtReadOrderOldestFirst`, `gtSearchOrderNewestFirst`).

Reported metrics: scenario task completion (`completed`, checking both `policyChecks` and `originChecks`, with `failedPolicyChecks`/`failedOriginChecks` lists when failing), **error-feedback contract quality reported separately** as `errorContractComplete` plus `missingHintsTotal` / `missingErrorsTotal` (per PROTOCOL, every failed business call must carry a non-empty `hint` and every `INVALID` must carry a non-empty `errors` array; a build can pass all task scenarios with `completed` = 6/6 yet fail `errorContractComplete` by returning bare error codes without hints, so read both numbers together), first-call success rate, mean tool calls per scenario (overall and per completed scenario), per-call success rate, `unexpectedFailuresTotal` (failed business calls other than deliberate rejection probes), `probedRejectionsTotal` and `probedFailedToRejectTotal` (probes meant to be rejected that wrongly succeeded — kept visible even if an early assertion throws), recovery rates over non-probe error episodes, and mean response bytes (plus a rough bytes/4 token estimate). `--help` schema lookups are reported separately in `schemaLookups` and included in `totalCallsIncludingLookups`.

These figures measure a fixed scripted policy and proxy scenarios, **not** a live model's natural-language reasoning, and do not cover MCP transport or multi-process write races (those are covered by `test/board.test.mjs`). Passing 6/6 means the six tasks and invariants succeeded on origin, not that every conceivable regression is impossible.

#### 3. Real-model comparison (`scripts/model-eval.mjs`)

```sh
node scripts/model-eval.mjs "$base/dist/index.mjs" dist/index.mjs --runs=3
```

This runs real `claude -p` sessions (one fresh session per scenario per arm, `--runs` repetitions) in isolated temporary fixtures with `--strict-mcp-config`, an empty MCP server list, and `--setting-sources ""`, so runs cannot reach this repository's live board or your registered MCP servers. It uses the **CLI** for both arms because baseline `7c9026d` cannot negotiate `initialize` over MCP.

Metrics come from an instrumented `gb` wrapper's audit log and Claude Code's `stream-json` tool records, never from the model's self-report, and pass/fail is checked against `git log` on `origin` `git-board` plus active claims:

- `completionRate`: scenarios whose final board state satisfies ground-truth assertions.
- `firstCallSuccessRate`: fraction of tasks whose **first board subcommand invocation** (`read`/`search`/`inspect`/`claim`/`publish`/`handoff`/`complete`) returns `ok: true`. Help/discovery calls (bare `gb`, `gb --help`, `gb <cmd> --help` or `-h`) are counted separately in `meanDiscoveryCallsPerTask` — checking `--help` first is good agent behavior, not a failure. Two tasks deliberately involve a first failure (`conflict` asks the agent to claim an already-held scope; `offline-retry` injects a push failure), so the script also reports `firstCallSuccessRateExcludingStimulusTasks` (over the four non-stimulus tasks) and `unexpectedFailuresTotal` (all failed calls other than the designed `CONFLICT` on `conflict` and designed `GIT_ERROR` on `offline-retry`).
- `meanBoardCallsPerCompletedTask`: mean board subcommand invocations on tasks that completed (`meanBoardCallsPerTask` averages over all tasks).
- `recoveryRateOnNextCall` (plus `errorEpisodes` / `recoveredNext` counts): fraction of failed board calls immediately followed by a succeeding board call.
- `meanContextBytesPerTask` and `meanBytesPerCliResult`: bytes of tool-result text entering model context per task and per board CLI call. Use `--out report.json` to save the full per-task report. Pass `--model=<model>` to pin a model. With small `--runs` (e.g. 1–3), numbers are indicative samples, not a statistically tight benchmark — quote the `n` alongside them.

### Publishing to npm

The source tree uses `0.0.0` for local builds. The [publish workflow](.github/workflows/publish.yml) sets the package version from the tag in its temporary checkout, runs type checks and tests, and publishes to npm. It never commits version changes back to the repository.

Before the first release, configure a [GitHub Actions trusted publisher](https://docs.npmjs.com/trusted-publishers/) in the npm settings for `gitboard`. Use owner `unfallenwill`, repository `git-board`, and workflow filename `publish.yml`. Leave the environment blank and allow direct `npm publish`. No npm token is needed. Restrict creation of release tags to trusted maintainers.

From the reviewed commit on `main` that includes the workflow, create and push a new stable tag. For example, to publish `0.1.2`, run:

```sh
git tag v0.1.2
git push origin v0.1.2
```

Only new tags of the form `vMAJOR.MINOR.PATCH` can publish. Check the Actions run and verify the release with `npm view gitboard@0.1.2 version`.
