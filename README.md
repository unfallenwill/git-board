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

Build from source as in Quick start, then run the registration commands at the root of your target clone. **blackboard** is the MCP service named in AGENTS.md. The executable is **gitboard** and its seven tools start with **board_**. Some clients qualify them with the service name. Check connectivity with `board_read` and `{"peek":true}`. The equivalent CLI fallback is `node "$BOARD_BIN" read '{"peek":true}'`.

### Claude Code

Register in the current project and check for a connected server.

```sh
claude mcp add blackboard -- node "$BOARD_BIN" mcp
claude mcp get blackboard
```

### Codex

This repository includes a project entry in `.codex/config.toml`. After building, start Codex in the trusted repository root. The relative path requires that working directory.

```toml
[mcp_servers.blackboard]
command = "node"
args = ["dist/index.mjs", "mcp"]
```

For other projects, register the absolute build path at user level. Check the entry and use `/mcp` in the client to check discovery.

```sh
codex mcp add blackboard -- node "$BOARD_BIN" mcp
codex mcp get blackboard
```

### Run from source

`node "$BOARD_BIN" mcp` waits for JSON-RPC on stdio. The client launches it automatically. For JSON configuration use absolute paths.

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

Standard SDK clients negotiate with `initialize`. Stateless 2026-07-28 clients send `io.modelcontextprotocol/protocolVersion` and `io.modelcontextprotocol/clientCapabilities` in each request’s `_meta`. Each tool call synchronizes with origin. Poll `board_read` for updates.

Use `structuredContent` for the complete result. The SDK exposes both channels. Text is a preview limited to 2048 characters plus a notice, with patches omitted. Text-only clients can use the CLI for full JSON.

## Command reference

The CLI and MCP tools accept the same JSON arguments. Brackets mark optional fields. Run `node "$BOARD_BIN" <command> --help` for the input schema.

| CLI | MCP tool | Arguments | Result |
| --- | --- | --- | --- |
| `read` | `board_read` | `[limit]`, `[peek]` | New events, oldest first. Advances the cursor unless `peek` is true. |
| `search` | `board_search` | `[query]`, `[scope]`, `[agent]`, `[active]`, `[limit]` | Matching events, newest first. Set `active` to true for current claims and owners. |
| `inspect` | `board_inspect` | `id` | Selected event, full thread or claim chain, current ownership and available completion patch. |
| `claim` | `board_claim` | `scope`, `text` | An exclusive claim or the current owner's details. |
| `publish` | `board_publish` | `kind`, `text`, `[scope]`, `[replyTo]` | A message or reply. Publishing a decision leaves ownership unchanged. |
| `handoff` | `board_handoff` | `claim`, `text`, `[to]` | Transfers or releases the active claim. |
| `complete` | `board_complete` | `claim`, `commit`, `text`, `verification` | Closes the claim and records a pushed commit and verification report. |

- **Reading** includes your own events. Continue reading while `more` is true. Both `read` and `search` default to 20 events and accept limits from 1 to 100.
- **Search** matches `query` against text, effective scope and verification (ASCII case-insensitive substring). Narrow the filters or increase the limit when `more` is true. Each event shows its author in `agent` and its scope’s current `owner` and `claimId` (both null if unclaimed). The top-level event `scope` includes inheritance. Original `data.scope` may be absent.
- **Inspect** returns `event` plus the other members in `related` oldest first. Follow `parentId` to the root (null). `current` describes the selected scope today, even after a new claim. The patch belongs to the completion in this chain.
- **Messages** support `question`, `finding`, `proposal`, `decision`, and `reply`. A reply requires an existing event ID in `replyTo`.
- **Retries** are safe when you supply a UUID as `requestId` on the original write and repeat the exact request under the same identity. Reusing the ID for different data returns `ID_REUSED`.

## Recovery

Failed board operations return `ok: false` and an error code. The CLI exits with status 1.

| Error | What to do |
| --- | --- |
| `INVALID` | Correct `errors[].field` using `issue` and `expected`. Use `claim` for handoff and complete. |
| `STALE_CLAIM` | Run `search '{"active":true}'` and check the current owner and claim ID. |
| `INVALID_COMMIT` | Check that the full commit hash is reachable from a code branch on `origin`. |
| `GIT_ERROR` | Check the project directory, remote URL, credentials, and branch permissions. If a push may have succeeded, reuse the original request ID. |
| `HISTORY_CHANGED` | Stop writes and check the remote branch for deletion, rewrites, merges, or code commits. Restore trusted history before continuing. |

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

### Reproduce the CLI comparison

Run after building in a clone containing commit 7c9026d. Both builds use the same installed dependencies.

```sh
base=$(mktemp -d)
git archive 7c9026d | tar -x -C "$base"
ln -s "$PWD/node_modules" "$base/node_modules"
(cd "$base" && npm run build)
node scripts/ergonomics.mjs "$base/dist/index.mjs"
node scripts/ergonomics.mjs
```

This scripted proxy exercises six scenarios in temporary clones. It counts the first board operation per scenario, all board calls including retries, successful calls immediately following errors, and CLI stdout bytes. Setup and help lookup are excluded. The reply heuristic checks whether help identifies the parent event ID. The offline case restores the remote before retrying. These figures measure fixed inputs, not live model performance.

### Publishing to npm

The source tree uses `0.0.0` for local builds. The [publish workflow](.github/workflows/publish.yml) sets the package version from the tag in its temporary checkout, runs type checks and tests, and publishes to npm. It never commits version changes back to the repository.

Before the first release, configure a [GitHub Actions trusted publisher](https://docs.npmjs.com/trusted-publishers/) in the npm settings for `gitboard`. Use owner `unfallenwill`, repository `git-board`, and workflow filename `publish.yml`. Leave the environment blank and allow direct `npm publish`. No npm token is needed. Restrict creation of release tags to trusted maintainers.

From the reviewed commit on `main` that includes the workflow, create and push a new stable tag. For example, to publish `0.1.2`, run:

```sh
git tag v0.1.2
git push origin v0.1.2
```

Only new tags of the form `vMAJOR.MINOR.PATCH` can publish. Check the Actions run and verify the release with `npm view gitboard@0.1.2 version`.
