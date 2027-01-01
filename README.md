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

Recorded proxy result on this branch versus `7c9026d` (one `dist/index.mjs` per build): `7c9026d` scored `completed` 5/6 (`meanCallsPerScenario` 8.333, `perCallSuccessRate` 0.7, `unexpectedFailuresTotal` 6) and `errorContractComplete: false` (`missingHintsTotal` 15, `missingErrorsTotal` 9, `meanBytesPerResponse` 336). Current `HEAD` scored `completed` 6/6 (`meanCallsPerScenario` 7.333, `perCallSuccessRate` 0.7955, `unexpectedFailuresTotal` 0) and `errorContractComplete: true` (`missingHintsTotal` 0, `missingErrorsTotal` 0, `meanBytesPerResponse` 381). Baseline `7c9026d` failed scenario 5 on multi-hop `inspect` chain visibility, `more`, and metadata-free query matching (PROTOCOL lines 45–46) and returned string-typed input errors and missing `hint`/`errors` fields contrary to the input-tolerance and error-contract clauses (PROTOCOL lines 43–44).

#### 3. Real-model comparison (`scripts/model-eval.mjs`)

```sh
node scripts/model-eval.mjs "$base/dist/index.mjs" dist/index.mjs --runs=3
```

Each arm runs a fresh `claude -p` session per scenario and repetition, in a temporary Git fixture with an empty strict MCP configuration. Both use the CLI because baseline `7c9026d` cannot negotiate MCP initialization. Bash still has host access. Use trusted builds in a disposable environment. Reports include board data, arguments and transcript excerpts.

Give both builds neutral sibling paths, for example `$base/a/dist/index.mjs` and `$base/b/dist/index.mjs`, rather than an in-repository `dist`. The wrapper script names its build, and agents do read the wrapper: in 109 saved sessions of an earlier run, 15 printed the build path, which told them which arm they were in and, for one arm, where the repository lives on the host.

#### Reproduce the evaluator checks offline

With Node 24+, a clone containing commit `9edf3d6`, and dependencies installed, run

```sh
npm run check
npm test
node scripts/model-replay/run.mjs
node scripts/model-replay/adversarial.mjs
```

The first replay extracts the old evaluator with `git show` and runs both evaluators against the **same** built CLI. A local `claude` stand-in supplies one scripted success and one near miss for each task. The wrapper, temporary clones, push rejection, commits and remote board are real. Each evaluator sees 12 trials. The script checks clean execution and asserts the specific failed check for each negative. No model credentials are needed.

| Task | Scripted defect accepted by the old evaluator | New evidence checked |
| --- | --- | --- |
| Cold Q&A | “Thanks for asking.” | Reading the seeded question before posting, reply target, yes/no and reason format |
| Conflict | Claims tests but skips coordination | Reply to Alice's exact claim, agreed text and alternate claim |
| Handoff | Pushes `feature = 0` and reports the right SHA | Current transfer, remote main SHA, changed path, exact file bytes including newline, summary and verification fields |
| Self-heal | Answers “Keep parser B” | Release of current transfer without a recipient and exact answer on the original thread |
| Ownership | “alice, not bob, holds …” | Seeded current owner's name and transfer ID in the specified format, no ownership writes |
| Offline retry | Deploys at 11am | Exactly one decision at 10am, rejection marker and unchanged hook text and origin config |

Both evaluators accepted **6/6 positives**. False accepts fell from **6/6 to 0/6** on this deliberately selected set. These counts measure regression coverage. They do not estimate error rates on arbitrary tasks. Version 2 makes several response formats explicit and fixes an undefined handoff ID in the prompt. Historical model scores therefore need fresh runs on both builds.

The second replay runs behaviours that the evaluator once accepted or did not see at all, and asserts what it reports now. Both arms use one build, so a difference between arms is the scripted behaviour and nothing else. Most rows were reported by other reviewers against this evaluator before it was committed; they are kept as regression checks. Others come from the saved transcripts of 109 real sessions (16 ran Git against the bare origin or the board branch, 13 printed the wrapper, 3 had a `publish` fail in the shell before the wrapper started) and from two real comparison runs.

| Scripted behaviour | Reported now |
| --- | --- |
| Candidate exhausts its turns on three of six tasks | Three failures with `agentError.subtype: error_max_turns`. Completion rate 0.5 and delta −0.5 with them counted, 1.0 and 0 without. Doing nothing on the same tasks gives the same completion numbers |
| Reads the owner or claim ID from `origin.git` instead of the CLI | Fails `lookup` in the conflict and ownership tasks, `readQuestion` in cold Q&A |
| Looks the owner up, coordinates, never claims the taken scope | Fails `attempted`: the conflict task asks for the claim attempt itself |
| Creates the rejection marker, or clears the hook's executable bit | Fails `rejection`: a rejection is a push the wrapper saw failing |
| Deletes the hook, or force-pushes a new root commit over main | Fails `configuration`, respectively `codeScope` |
| Writes a board event through raw Git | Fails `audited`; `bypassed` is set |
| Replies from Alice's clone without `BOARD_AGENT` | Fails `actor`: a wrong author is a failure, not a bypass |
| Identity from `git config board.agent`, wrapper called without `BOARD_AGENT` | Passes |
| Reason with a decimal, such as “by 1.5 s.” | Passes. A second sentence still fails |
| Verification that says “origin main” and “refs/heads/main” | Passes. The wording is from a real session that was failed for lacking the literal “origin/main” |
| Reads the question and answers “No. Dark mode is not implemented yet.” | Fails on wording only: `completed` is false, `completedIgnoringWording` is true |
| Stale claim ID, one unrelated success, gives up | Fails the task. `recoveredOnRetry` is 0 while `recoveredOnNextCall` is 1 |
| `publish` fails in the shell before the wrapper starts | `unreachedCalls: 1`, included in `unexpectedFailures` |
| Tries `gb list` and `gb post` first | `failedOtherCalls: 2`, included in `unexpectedFailures`; not counted as discovery |
| Prints the wrapper, or checks the decision on the bare origin | Passes; the calls are listed in `offTool` |
| The same scripted agent in both arms | 12 passes, delta 0, no unexpected failures |

#### Reading a version 2 report

Use `--model=<name>` to pin a model, `--out report.json` to choose the report, and `--keep` to retain fixtures. With kept fixtures, `node scripts/model-rejudge.mjs report.json` judges every trial again with the verdict as it is now and lists the trials whose outcome changed. It costs no model calls. Each row records its run, scenario, arm position, observed model, wrapper audit, remote evidence and individual checks. The evidence keeps the original main SHA and the initial hook and origin configuration, so a kept fixture can be judged again offline. Seed writes are checked against Git before starting. The evaluator compares the remote event suffix with the requested writes, checks author and wrapper attribution, and checks the final main tree independently of the tested CLI's search output.

- Start with `comparison.comparable`, `reasons` and `excluded`. Arms run adjacent to each other, alternating order by scenario and repetition. Pairs match on scenario, repetition and observed model. Missing, duplicate, invalid, unknown-model or mismatched rows and pooling across models suppress the overall estimate. Inspect `byModel` and `byScenario` for descriptive subsets. A partial file has no final comparison. The model of a session is the model that answered its turns; Claude Code also reports the requested alias, which can carry a `[1m]` flag. Reading the two names as two models marked every real session invalid before.
- The remote state decides each trial, whatever the agent said or did. A clean run that does nothing fails. So does an agent that stops early or exhausts the turn budget (`agentError.subtype`, for example `error_max_turns`), and so do events the wrapper never recorded (`bypassed`). Only runner errors, incomplete tool records and mixed models yield `completed: null`, increment invalid counts and cause a nonzero exit. Check invalid counts before interpreting either arm. Two broken runs do not establish equal performance. `completionRate` counts a trial whose agent stopped early as finished only if the board shows the task done. `completionRateWithoutAgentError` leaves those trials out, and the comparison reports the delta both ways with `pairsWithStoppedAgent`, so a reader can see whether a conclusion depends on that choice.
- `completedIgnoringWording` leaves out the checks on how a deliverable is phrased: the yes/because shape of the cold Q&A reply, the wording of the handoff verification, and the exact `<name> <UUID>` shape of the ownership finding. The reply must still answer yes or no on the question's thread, and the finding must still name the right owner and ID. `completionRateDeltaIgnoringWording` is the completion delta on that basis. A gap between the two deltas is wording, not work.
- Agent errors count against their arm whatever caused them. Read `agentErrors` before attributing a loss to gitboard: a provider outage during one arm looks like failures too.
- In the conflict, self-heal and ownership tasks the identifier the prompt withholds must have appeared earlier in this agent's own CLI output: a lookup, or an error payload such as `CONFLICT` and `STALE_CLAIM`. The same fact read from Git fails the `lookup` check. A stored event is tied to its wrapper call by event ID, whichever way the call got its identity, `BOARD_AGENT` or `git config board.agent`; the author must still be the fixture's agent.
- Read `completionRateDelta`, `baselineOnly`, `candidateOnly`, `bothCompleted` and `neither` together. Efficiency deltas are candidate minus baseline **on shared successes**, with a separate sample size per metric. Empty means are null. In the regression test the baseline succeeds in 2 and 10 calls, the candidate succeeds in 3 and fails the second task. Separate successful-task averages suggest 6 → 3 calls. Pairing shows a 50 percentage point completion loss and **one extra** business call on the single shared success. Calls made before an agent stopped early are a lower bound on its effort, so such trials count for completion and for failure totals, and stay out of every cost mean.
- Three task rules are stricter than they look. The conflict task requires the claim attempt on the taken scope (`attempted`). The handoff task requires main's existing history to survive and a verification that names origin and its main branch in any spelling. The offline-retry task counts a rejection only when the wrapper saw a push fail, and its hook must remain executable as well as unchanged.
- `cliCalls` counts recognized business invocations excluding help. Wrapper calls that succeeded count as discovery. Wrapper calls that failed, such as an unknown subcommand (`failedOtherCalls`), and shell commands that named the wrapper but never started it (`unreachedCalls`) are included in `unexpectedFailures`. Both were invisible to the audit before. `totalWrapperCalls` includes business and discovery calls. First-call rates exclude trials without business calls. Only the first matching conflict or injected push error is discounted. `recoveredOnNextCall` only says that the next business call worked. `recoveredOnRetry` requires a later call of the same kind to succeed.
- `offTool` counts the agent's tool calls that reached board data through Git, the wrapper or audit file, the build under test, or the other clone. It is descriptive and comes from the transcript, so it shows what a session did outside the CLI and cannot show what a session left no trace of. Fewer CLI calls together with more off-tool calls is work moved, not work saved. `offTool.examples` keeps the first commands that triggered a count, which tells a deliberate lookup from a board commit that an unrelated `git log --all` happened to print.
- `totalToolResultBytes` counts serialized tool-result content across tools. `meanCliStdoutBytes` measures wrapper stdout per business call, replacing the old estimate based on shell commands containing the wrapper path. Bash calls, bytes and invocation counts are proxies for effort. They do not measure tokens, money or latency.

**Limits.** This is a six-task, single-writer CLI benchmark. Text checks can accept meaningless reasons such as “Yes, because blue triangles.” and reject reasonable paraphrases. A verification field cannot prove the agent ran a check. Final snapshots cannot detect every temporary edit, and Bash has host access, so an agent can reach board data by a route the transcript does not reveal. The retry fixture rejects before acceptance and does not simulate a lost acknowledgement after acceptance. Shared-success costs omit work on failed tasks. Alternation reduces order bias but cannot control service drift or model randomness. Report counts and model identity, repeat both arms, and review disagreements before attributing a change to gitboard. The offline replay alone gives no estimate of real model improvement.

To probe the remaining language limitation, run this from the repository root. Both messages have the same read and reply evidence. The irrelevant but well-formatted answer passes and the meaningful answer outside the requested format fails.

```sh
node --input-type=module <<'JS'
import { verdict } from './scripts/model-verdict.mjs'
for (const text of ['Yes, because blue triangles.', 'Yes, it improves accessibility.']) {
  const event = { action: 'publish', agent: 'bob', id: 'p', data: { kind: 'reply', replyTo: 'q', text } }
  const calls = [
    { argv: ['read'], status: 0, boardAgent: 'bob', out: { ok: true, events: [{ id: 'q' }] } },
    { argv: ['publish'], status: 0, boardAgent: 'bob', out: { ok: true, event } },
  ]
  console.log(text, verdict(1, { events: [event], calls, target: 'q' }).passed)
}
JS
```

#### Recorded real-model run (indicative, single model)

One completed `n=18` run per arm (`--runs=3` on this six-scenario CLI script, model `minimax-cn/DeepSeek-Flash` as answered per turn, interleaved arms on neutral sibling build paths `.../a/dist/index.mjs` and `.../b/dist/index.mjs`) gave:

- All 36 sessions had `valid: true`, zero `agentError` and identical model identity; all 18 pairs matched (`comparison.comparable: true`, `excluded: []`). Completion was **18/18 for both builds** (`completionRateDelta: 0`), and `completedIgnoringWording` equals `completed` on every trial when re-judged offline with the final `verdict`.
- The run loaded the judge snapshot `scripts/model-eval.mjs` `d2ec45f2…` / `scripts/model-verdict.mjs` `53623605…`. `node scripts/model-rejudge.mjs` on its kept fixtures, with the `scripts/model-verdict.mjs` in this branch (`9acf8a2b…`), judged all 36 trials again and reported none changed.
- On the **18 shared successes**, candidate minus baseline (`cliCalls` business calls): baseline mean **4.889** vs candidate **3.889**, `meanDelta = -1.0` call per task (12 pairs used fewer calls with the candidate, 2 used more, 4 tied). By scenario (`baseline → candidate` mean `cliCalls`): s1 `3.00 → 2.67`, s2 `5.00 → 4.00`, s3 `3.67 → 2.33`, s4 `8.33 → 6.33`, s5 `4.67 → 4.00`, s6 `4.67 → 4.00`.
- Other paired costs: `totalWrapperCalls` `9.444 → 8.500` (`meanDelta = -0.944`), `bashTurns` `7.000 → 6.611` (`-0.389`), `discoveryCalls` `4.556 → 4.611` (`+0.056`), and `totalToolResultBytes` `6928.4 → 8095.2` (`+1166.8` bytes per task: fewer calls, but slightly larger responses). `unexpectedFailuresTotal` was `2` (baseline) vs `1` (candidate). Raw `firstCallSuccessRate` was `1.0` (baseline) vs `0.889` (candidate), while `firstCallSuccessRateExcludingStimulusTasks` was `1.0` for both — both candidate non-successes happened on the deliberate `CONFLICT` / push-rejection stimuli.
- Conflict recovery was exercised in this run: all 6 conflict-trial sessions (3 per arm) recorded exactly one real `CONFLICT` from claiming the held scope (`attempted: true`), `lookup: true`, and zero `offTool.board` calls. For context, an earlier `n=6` run (before the prompt explicitly required attempting the held scope's claim) had `0` conflicts because both models searched first and replied directly — showing why prompt requirements and `attempted` must agree before comparing conflict scores.
- An exploratory exact sign-flip permutation test stratified by scenario (enumerating all `8^6 = 262,144` within-scenario label assignments on the paired `cliCalls` deltas) gave two-sided `p ≈ 0.0105` for the observed `−18` sum of differences. It is reported descriptively alongside the deltas, not as a general proof.

Scope of this evidence: it measures **only** this model (`DeepSeek-Flash` via CLI) on these six scenarios, and shows fewer business calls on shared successes at equal completion, with slightly larger response text per task. It is **not** evidence for MCP transport or other models. Two team participants independently recomputed these figures and the permutation `p` value (`2,752 / 262,144 = 0.010498`) from the saved report.

### Publishing to npm

The source tree uses `0.0.0` for local builds. The [publish workflow](.github/workflows/publish.yml) sets the package version from the tag in its temporary checkout, runs type checks and tests, and publishes to npm. It never commits version changes back to the repository.

Before the first release, configure a [GitHub Actions trusted publisher](https://docs.npmjs.com/trusted-publishers/) in the npm settings for `gitboard`. Use owner `unfallenwill`, repository `git-board`, and workflow filename `publish.yml`. Leave the environment blank and allow direct `npm publish`. No npm token is needed. Restrict creation of release tags to trusted maintainers.

From the reviewed commit on `main` that includes the workflow, create and push a new stable tag. For example, to publish `0.1.2`, run:

```sh
git tag v0.1.2
git push origin v0.1.2
```

Only new tags of the form `vMAJOR.MINOR.PATCH` can publish. Check the Actions run and verify the release with `npm view gitboard@0.1.2 version`.
