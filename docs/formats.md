# Session formats

How each coding agent stores its sessions on disk, and what ai-handover reads.
Everything below was checked against the agents' source code (links pinned
to the commit that was read) and, where real sessions existed on the
developer machine, against real files. Real session contents were only used
to confirm the structure; all test fixtures in this repository are synthetic.

Checked on 2026-12-01.

| Agent | Status | Storage | Checked against |
|---|---|---|---|
| Claude Code | verified | JSONL per session | shipped CLI bundle 2.1.333 + real files |
| Codex CLI | verified | JSONL "rollouts" | source (main @ `51957a2`, rust-v0.172.0) + real files (0.154, 0.159) |
| Gemini CLI | verified | JSONL (current), JSON (older) | source (main @ `60f8082`) + real files of both kinds |
| OpenCode 1.x | verified | SQLite (`opencode.db`) | source (`v1`, `v1.2.0`) + a real 1.18 database |
| OpenCode < 1.2 | verified (source only) | JSON files under `storage/` | source (`v1.1.65`) |
| OpenCode 2.x | experimental | SQLite (`session_v2` tables) | source (`dev`, v2.4.3) only; no real 2.x database tested |
| Pi | verified (source only) | JSONL tree per session | source (main @ `7a534dd`); no real files tested |

Common rules in every parser:

- Files are streamed line by line (`readline`), so very large sessions do
  not have to fit in memory as one string.
- A line that is not valid JSON is skipped (with a note when
  `AI_HANDOVER_DEBUG=1` / `--debug`). Record types the parser does not know are
  ignored, so new agent versions degrade gracefully instead of crashing.
- Thinking/reasoning blocks are never copied into the brief.
- Tool inputs are trimmed (long strings cut) and tool outputs are cut to
  2000 characters at parse time.

---

## Claude Code

Claude Code is not open source. The rules below were read from the
JavaScript bundle shipped with the CLI (version 2.1.333) and confirmed on
real data: 299 of 300 local project folders matched the encoding rule (the
one miss was a session whose working directory changed).

**Location.** `<config>/projects/<encoded cwd>/<session uuid>.jsonl`, where
`<config>` is `$CLAUDE_CONFIG_DIR` or `~/.claude`
(bundle: `ot = (CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude")).normalize("NFC")`,
projects dir `join(ot(), "projects")`).

**Encoding of the cwd.** Every character that is not `[a-zA-Z0-9]` becomes
`-`. If the result is longer than 200 characters it is cut to 200 and
`-<base36 hash>` is appended, where the hash is the absolute value of a
32-bit Java-style string hash of the original path
(`h = (h << 5) - h + charCode | 0`). Examples: `C:\Users\dev\app` →
`C--Users-dev-app`, `/home/dev/my_app` → `-home-dev-my-app`. Non-ASCII
letters (e.g. `İ`) also become `-`. The encoding is lossy, so ai-handover also
checks the `cwd` field inside the file. (`CLAUDE_CODE_PROJECT_DIR_NAME` can
override the folder name inside Claude Code; ai-handover does not use it.)

**Records.** One JSON object per line. Relevant `type`s:

- `user`: `message.content` is a string or an array of blocks (`text`,
  `image`, `tool_result {tool_use_id, content, is_error}`). `isMeta: true`
  marks harness-injected text, `isCompactSummary: true` marks the summary
  written after `/compact`, and `origin.kind` is `"human"` for typed prompts
  (other kinds such as `task-notification` are skipped). Slash commands
  appear as `<command-name>` markup; local command output as
  `<local-command-stdout>`.
- `assistant`: `message {id, model, content[]}` with `text`, `thinking`
  and `tool_use {id, name, input}` blocks. One API message is streamed as
  several records sharing `message.id`; ai-handover merges them.
  `isApiErrorMessage: true` marks errors such as usage-limit messages.
- `system` (`subtype: compact_boundary`, ...), `attachment`, `summary`
  (older title), `ai-title` / `custom-title` (session title),
  `file-history-snapshot`, `last-prompt`, and many newer bookkeeping types
  that are ignored.
- Every message record has `uuid`, `parentUuid`, `sessionId`, `cwd`,
  `gitBranch`, `timestamp`, `isSidechain`. Rewinding/editing a prompt leaves
  the old branch in the file; ai-handover keeps only the chain from the last
  record back to the root (following `logicalParentUuid` across compaction
  boundaries). Sidechain records are skipped.

**Tools** used for derived facts: `Edit`, `MultiEdit`, `Write`,
`NotebookEdit` (`file_path` / `notebook_path`), `Bash` / `PowerShell`
(`command`), `TodoWrite` (`todos[{content, status}]`).

**Initial prompt.** `claude "<prompt>"` starts an interactive session with
that prompt (`claude --help`: "Usage: claude [options] [command] [prompt] …
starts an interactive session by default"; docs:
<https://code.claude.com/docs/en/cli-reference>).

---

## Codex CLI

Sources: <https://github.com/openai/codex> at `main` (`51957a2`,
2026-12-01). The rollout code lives in `codex-rs/rollout`,
`codex-rs/history` and `codex-rs/thread-store`.

**Location.** `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-<local time>-<thread uuid>.jsonl`
(`CODEX_HOME` defaults to `~/.codex`: `codex-rs/utils/home-dir/src/lib.rs`
`find_codex_home`; path: `codex-rs/rollout/src/recorder.rs`
`precompute_new_rollout_path`; names: `codex-rs/rollout/src/rollout_file_name.rs`,
which also allows `-<thread>_<rollout id>.jsonl`). Archived sessions go to
`$CODEX_HOME/archived_sessions/` (not listed by ai-handover). Files older than
7 days may be zstd-compressed to `.jsonl.zst` when the off-by-default
`local_thread_store_compression` feature is on
(`codex-rs/rollout/src/compression.rs`); ai-handover reads them when Node has
`zlib.createZstdDecompress` (Node >= 22.15). SQLite databases
(`state_5.sqlite`, `thread_history_1.sqlite`, ...) only supplement the JSONL
files, which remain the durable format (`codex-rs/thread-store/src/local/mod.rs`).
Thread names come from `$CODEX_HOME/session_index.jsonl`
(`{id, thread_name, updated_at}`, `codex-rs/rollout/src/session_index.rs`).

**Lines.** `{"timestamp", "ordinal"?, "type", "payload"}`
(`codex-rs/history/src/lib.rs` `RolloutLine`;
`codex-rs/history/src/rollout_payload.rs`). Types: `session_meta`
(`id`, `timestamp`, `cwd`, `originator`, `cli_version`, `source`,
`model_provider`, `base_instructions`, `history_mode`, flattened `git {commit_hash, branch, repository_url}`;
`codex-rs/protocol/src/protocol.rs`), `turn_context` (`cwd`, `model`, ...),
`response_item`, `event_msg`, `compacted`, plus `world_state`,
`token_usage_record`, `dynamic_tools_updated`, ... which are ignored.

- `response_item` payloads (`codex-rs/protocol/src/models.rs`): `message
  {role, content[input_text|output_text|input_image], phase?}`,
  `agent_message`, `reasoning`, `function_call {name, arguments (JSON
  string), call_id}`, `function_call_output {call_id, output}`,
  `custom_tool_call {name, input (string), call_id}` (freeform tools such
  as `apply_patch`), `custom_tool_call_output`, `local_shell_call {action
  {command[]}}`, `web_search_call`, `compaction`.
- `event_msg` payloads (persistence rules in `codex-rs/rollout/src/policy.rs`):
  older ("legacy") rollouts carry `user_message {message}` and
  `agent_message {message}`; current ("paginated", the default for new
  threads) rollouts carry `item_completed {item}` with `UserMessage`,
  `AgentMessage`, `CommandExecution {command[], cwd, aggregated_output,
  exit_code}`, `FileChange {changes: {path: {type, unified_diff, move_path}}}`
  and more. `turn_aborted`, `task_started/complete`, `token_count` exist in
  both.
- Very old rollouts (before ~September 2025, e.g. rust-v0.20/0.31) have a
  bare header line `{id, timestamp, instructions}` followed by bare response
  items and `{"record_type":"state"}` lines; ai-handover reads these too.

ai-handover prefers the event stream for user and assistant text (it never
contains injected context). When only `response_item` messages exist, user
messages that start with Codex's injected markers (`<environment_context>`,
`<user_instructions>`, `# AGENTS.md instructions`, `<user_shell_command>`,
`<turn_aborted>`, `<skill>`, ...; list in
`codex-rs/core/src/context/contextual_user_message.rs`) are dropped.
Current Codex runs tools through a code-mode `exec` tool whose input is
JavaScript; in that case the real commands and file changes come from the
`CommandExecution` / `FileChange` items and the `exec` wrapper calls are
dropped.

**Tools.** `exec_command {cmd}` (current), `shell {command[]}`,
`shell_command {command}`, `local_shell`, `apply_patch` (freeform patch:
`*** Begin Patch` / `*** Add File:` / `*** Update File:` / `*** Delete File:`
/ `*** Move to:`; `codex-rs/apply-patch/src/parser.rs`), `update_plan
{plan[{step, status}]}` (`codex-rs/protocol/src/plan_tool.rs`).

**Initial prompt.** `codex [OPTIONS] [PROMPT]` starts the interactive TUI
with the prompt (`codex-rs/cli/src/main.rs`, `codex-rs/tui/src/cli.rs`);
`codex exec` is the non-interactive mode.

---

## Gemini CLI

Sources: <https://github.com/google-gemini/gemini-cli> at `60f8082b14ff`
(2026-12-01).

**Location.** `<home>/.gemini/tmp/<project id>/chats/session-<YYYY-MM-DDTHH-mm>-<first 8 chars of session id>.jsonl`
where `<home>` is `$GEMINI_CLI_HOME` or the OS home directory
(`packages/core/src/utils/paths.ts`; `packages/core/src/config/storage.ts`;
file name: `packages/core/src/services/chatRecordingService.ts`). Subagent
chats live in `chats/<parent session id>/` and are not listed. Under the
macOS `sandbox-exec` sandbox the runtime dir is `~/.cache/.gemini` (not
handled by ai-handover).

**Project id.** Current versions keep a registry
`<home>/.gemini/projects.json` = `{"projects": {"<normalized path>": "<slug>"}}`
(`packages/core/src/config/projectRegistry.ts`). The path is
`path.resolve(cwd)`, lower-cased on Windows only. The slug is the
lower-cased base name with non-`[a-z0-9]` characters turned into `-`,
de-duplicated as `slug-1`, `slug-2`, ...; each slug dir also holds a
`.project_root` file with the normalized path. Older versions used
`sha256(path.resolve(cwd))` as hex (`storage.ts` `getFilePathHash`); the
migration copies (does not move) hash dirs to slug dirs. ai-handover reads the
registry and `.project_root` markers, and also checks the hash dir of the
current directory.

**Format.** Types in `packages/core/src/services/chatRecordingTypes.ts`:
`ConversationRecord {sessionId, projectHash, startTime, lastUpdated,
messages[], summary?, directories?, kind?}` and message records `{id,
timestamp, type: user|gemini|info|error|warning, content (string | Part |
Part[]), displayContent?, toolCalls?[{id, name, args, result, status,
resultDisplay}], thoughts?, tokens?, model?}`.

- Older versions: one JSON document per session (`session-*.json`).
- Current versions (since ~April 2026, PR #23749): JSONL rebuilt by an
  accumulator (`chatRecordingService.ts` `createJsonlRecordAccumulator`):
  a metadata line (`sessionId` + `projectHash`); message lines (the same id
  appended again replaces the earlier copy, keeping its position);
  `{"$set": {...}}` merges metadata (`summary`, `lastUpdated`, ...; a
  deprecated `$set.messages` replaces all messages); `{"$rewindTo": id}`
  drops that message and everything after it; `{"$patch": {...}}` updates
  content / tool results, removes or reorders messages. ai-handover applies
  the same rules.
- User messages that start with `/`, `?`, `<session_context>` or
  `<hook_context>` are commands or injected context, not prompts; ai-handover
  skips them like Gemini CLI does (`packages/core/src/utils/sessionUtils.ts`
  `isIgnoredUserContent`).

**Tools.** `replace` and `write_file` (`file_path`), `run_shell_command`
(`command`), `write_todos` (`todos[{description, status}]`)
(`packages/core/src/tools/definitions/base-declarations.ts`).

**Initial prompt.** `gemini -i "<prompt>"` / `--prompt-interactive`
("Execute the provided prompt and continue in interactive mode",
`packages/cli/src/config/config.ts`); it requires stdin to be a TTY
(`packages/cli/src/gemini.tsx`).

---

## OpenCode

Sources: <https://github.com/anomalyco/opencode> (formerly `sst/opencode`):
tags `v1.1.65` (last JSON-only release) and `v1.2.0` (SQLite), branch `v1`
(1.x), branch `dev` (2.x, v2.4.3).

**Location.** `$XDG_DATA_HOME/opencode`, default `~/.local/share/opencode`
on every OS including Windows (`xdg-basedir`;
`packages/opencode/src/global/index.ts`). The database is `opencode.db`, or
`opencode-<channel>.db` for non-default release channels;
`OPENCODE_DB` overrides the path
(`packages/core/src/database/database.ts` on `v1`). ai-handover reads all
`opencode*.db` files in the data dir.

**SQLite needs Node >= 22.13** (22.5 to 22.12 behind `--experimental-sqlite`). ai-handover uses the built-in `node:sqlite`
module, opened read-only. On older Node versions OpenCode SQLite sessions
are skipped with a notice; everything else works.

**1.x tables** (`packages/opencode/src/session/session.sql.ts` @ v1.2.0):
`session (id, project_id, parent_id, directory, title, time_created,
time_updated, ...)`, `message (id, session_id, time_created, data)`,
`part (id, message_id, session_id, data)`, `todo (session_id, content,
status, position)`. `message.data` is `MessageV2.Info` without ids
(`role`, `time`, `modelID`, `path {cwd, root}`, `error`, ...); `part.data`
is a `Part` without ids: `text {text, synthetic?}`, `reasoning`, `tool
{tool, callID, state {status, input, output | error}}`, `step-start`,
`step-finish`, `patch {files}`, `file`, ... (`message-v2.ts`). Sessions with
a `parent_id` are sub-agent sessions and are not listed. Windows paths may
be stored with forward slashes.

**Before 1.2.0** the same data lived in JSON files:
`storage/session/<projectID>/<sessionID>.json`,
`storage/message/<sessionID>/<messageID>.json`,
`storage/part/<messageID>/<partID>.json`, `storage/todo/<sessionID>.json`
(`packages/opencode/src/storage/storage.ts` @ v1.1.65; migrated once by
`json-migration.ts` in v1.2.0). ai-handover still reads this layout.

**2.x tables (experimental in ai-handover).** `session_v2`, `session_message
(id, session_id, type, seq, data)` and `session_part (message_id, ordinal,
data)` (`packages/core/src/session/sql.ts`,
`packages/schema/src/session-message.ts` on `dev`). Message types: `user
{text, files?}`, `assistant {content[text|reasoning|tool{name, state}],
model {id}}` (content usually stored as `session_part` rows ordered by
`ordinal`, followed by inline content: `packages/core/src/session/history.ts`),
`shell {command, output}`, `compaction {summary}`, `synthetic`, `system`,
... 2.x no longer writes the 1.x tables; ai-handover reads `session_v2` first
and falls back to the 1.x tables for sessions that were not imported.

**Tools.** `edit` / `write` (`filePath`, `path` in 2.x), `multiedit`,
`apply_patch` / `patch` (`patchText`), `bash` / `shell` (`command`),
`todowrite` (`todos[{content, status}]`).

**Initial prompt.** `opencode [project] --prompt "<prompt>"` starts the TUI
and submits the prompt (`packages/opencode/src/cli/cmd/tui.ts`);
`opencode run` is non-interactive.

---

## Pi

Sources: <https://github.com/earendil-works/pi> (formerly
`badlogic/pi-mono`) at `7a534dd19c63` (2026-12-01), npm
`@earendil-works/pi-coding-agent` 1.7.0 (`@mariozechner/pi-coding-agent` is
deprecated). No real Pi sessions were available for testing, so this parser
is checked against the source and synthetic fixtures only.

**Location.** `<agent dir>/sessions/--<encoded cwd>--/<ISO time>_<session id>.jsonl`.
`<agent dir>` is `$PI_CODING_AGENT_DIR` or `~/.pi/agent`
(`packages/coding-agent/src/config.ts` `getAgentDir`). The cwd is resolved,
its leading `/` or `\` removed and `/`, `\`, `:` replaced by `-`
(`packages/coding-agent/src/core/session-manager.ts`
`getDefaultSessionDirPath`); e.g. `/home/dev/app` → `--home-dev-app--`,
`D:\Work\My App` → `--D--Work-My App--`. With `--session-dir` /
`$PI_CODING_AGENT_SESSION_DIR` all sessions are stored flat in one folder
and filtered by the header `cwd`; ai-handover honours the environment variable.

**Format** (`session-manager.ts`, `docs/session-format.md`). First line:
`{type: "session", version: 3, id, timestamp, cwd, parentSession?}`. Then
entries `{type, id, parentId, timestamp, ...}`: `message {message}`,
`model_change {provider, modelId}`, `thinking_level_change`, `compaction
{summary, firstKeptEntryId}`, `branch_summary`, `session_info {name}`,
`label`, `custom`, `custom_message`, `usage`, `context_edit`. Entries form
a tree; the active branch is the chain from the last entry back to the
root, which is what ai-handover keeps. Messages (`packages/ai/src/types.ts`):
`user {content}`, `assistant {content[text|thinking|toolCall{id, name,
arguments}], model, stopReason, errorMessage?}`, `toolResult {toolCallId,
toolName, content, isError}`, plus `bashExecution {command, output,
exitCode}` for commands the user ran with `!`
(`packages/coding-agent/src/core/messages.ts`).

**Tools.** `read`, `write`, `edit` (`path`), `bash` / `powershell`
(`command`). Pi has no built-in todo tool.

**Initial prompt.** `pi "<prompt>"` starts interactive mode with the
prompt (`packages/coding-agent/src/cli/args.ts` help: "Interactive mode
with initial prompt"); Pi falls back to print mode when stdin/stdout are not
a TTY.

---

## Launching the next agent

`ai-handover <target>` writes the brief to `.ai-handover/brief-<UTC time>.md` and
starts the target with an initial prompt:

| Target | Command |
|---|---|
| claude | `claude "<prompt>"` |
| codex | `codex "<prompt>"` |
| gemini | `gemini -i "<prompt>"` |
| opencode | `opencode --prompt "<prompt>"` |
| pi | `pi "<prompt>"` |

The prompt is the whole brief when it fits on the command line. On Windows
the limit is about 8,000 characters, and npm's `.cmd` shims must go through
`cmd.exe`, which cannot pass multi-line arguments; in those cases the prompt
is a one-line instruction to read the brief file instead.
