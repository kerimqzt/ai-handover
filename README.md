# ai-handover

**Hit a usage limit mid-task? Hand it over to another coding agent without losing context.**

`ai-handover` reads the session files that Claude Code, Codex CLI, Gemini CLI, OpenCode and Pi keep on your disk, turns the latest one into a compact handoff brief (goal, what was done, files touched, commands run, where it stopped), and starts the next agent with it.
No API keys, no network calls, no runtime dependencies.

```sh
npx ai-handover codex
```

That's it: the most recent session for the current directory (from any other agent) becomes a brief in `.ai-handover/`, and Codex starts with it as its first prompt.

## Usage

```sh
npx ai-handover <target>            # write a brief and start <target> with it
npx ai-handover brief               # print the brief for the latest session (Markdown)
npx ai-handover list [agent]        # sessions for this directory, newest first
```

`<target>` is one of `claude`, `codex`, `gemini`, `opencode`, `pi`.

### Examples

```sh
# Claude Code ran out of quota: continue in Codex
npx ai-handover codex

# Continue a Gemini CLI session in Claude Code
npx ai-handover claude --from gemini

# Pick a specific session (id prefix from `list`)
npx ai-handover list
npx ai-handover opencode 3f2a9c1d

# Just write the brief somewhere, no agent launch
npx ai-handover brief -o handoff.md
npx ai-handover codex --no-launch      # writes the brief, prints the command to run

# Smaller brief for a model with a small context
npx ai-handover brief --max-tokens 2000

# Every session on this machine, as JSON
npx ai-handover list --all --json
```

When the target CLI is not installed, ai-handover prints the exact command to run instead.

### Options

| Option | Meaning |
|---|---|
| `--from <agent>` (alias `--agent`) | Only use sessions from this agent |
| `--latest` | Use the most recent session (the default) |
| `--all` | Sessions from every directory, not only this project |
| `--max-tokens <n>` | Size budget of the brief, default 6000 (about 4 characters per token) |
| `-o, --output <file>` | Write the brief to a file |
| `--no-launch` | With `<target>`: write the brief and print the command, do not start anything |
| `--json` | `list`: JSON output. `brief`: the parsed session plus derived facts as JSON |
| `--limit <n>` | `list`: show at most n sessions (default 20, `0` = all) |
| `--cwd <dir>` | Act as if run in `<dir>` |
| `--debug` | Parser diagnostics on stderr (file names and counts only) |

Exit codes: `0` success, `1` error (for example no session found), `2` invalid usage. With `<target>`, the exit code of the started agent is passed through.

### Which session is picked?

- A session belongs to the current project when it was started in the current directory, or anywhere inside the same git work tree. In your home directory (or a filesystem root) only sessions started exactly there count.
- Without a session id, the newest session wins. For `ai-handover <target>`, sessions of the target agent itself are skipped (handing Codex its own session makes little sense; use `codex resume` for that) unless you pass `--from <target>`.
- Sessions with no user prompt are skipped.

## What is in a brief

```markdown
# Handoff brief: Add dark mode toggle

This brief continues a **Claude Code** session that stopped before the work was finished. ...

- Session: `11111111-2222-4333-8444-555555555555` (Claude Code), last active 2026-11-30 10:07 UTC
- Project: `/work/demo-app` (git branch `feature/dark-mode`)

## Original goal          <- first user prompt, kept whole when it fits
## Latest user request    <- last user prompt
## Progress so far        <- the middle, condensed to one line per step
## Where it stopped       <- last assistant messages, final tool output, errors such as "usage limit reached"
## Files touched
## Commands run
## Open TODOs             <- from TodoWrite / todowrite / write_todos / update_plan
## Continue from here     <- instructions for the next agent
```

The brief is built by fixed rules (no LLM call), so the same session always gives the same brief. It always fits the `--max-tokens` budget: the first and last user messages and the last assistant messages get most of the room, and the middle of the session is shortened first. Thinking/reasoning blocks are never included.

On the command line the whole brief is passed as the first prompt when it fits. On Windows (about 8,000 characters, and npm `.cmd` shims cannot take multi-line arguments) the agent gets a one-line prompt telling it to read the brief file instead.

Briefs are written to `.ai-handover/` in the current directory. ai-handover never edits your `.gitignore`; it reminds you to add `.ai-handover/` if it is missing.

## Supported agents

| Agent | Reads | Status |
|---|---|---|
| [Claude Code](https://code.claude.com/docs) | `~/.claude/projects/<project>/<id>.jsonl` (`CLAUDE_CONFIG_DIR`) | verified |
| [Codex CLI](https://github.com/openai/codex) | `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` (`CODEX_HOME`) | verified |
| [Gemini CLI](https://github.com/google-gemini/gemini-cli) | `~/.gemini/tmp/<project>/chats/session-*.jsonl` and older `.json` (`GEMINI_CLI_HOME`) | verified |
| [OpenCode](https://github.com/anomalyco/opencode) 1.x | `~/.local/share/opencode/opencode.db` (`XDG_DATA_HOME`, `OPENCODE_DB`), needs Node >= 22.13 | verified |
| OpenCode < 1.2 | `~/.local/share/opencode/storage/` JSON files | verified (source) |
| OpenCode 2.x | `session_v2` tables in the same database | experimental |
| [Pi](https://github.com/earendil-works/pi) | `~/.pi/agent/sessions/--<cwd>--/*.jsonl` (`PI_CODING_AGENT_DIR`) | verified (source) |

"verified" means the format was checked against the agent's source code and against real session files; "verified (source)" means against source code and synthetic fixtures only. Details and source links: [docs/formats.md](docs/formats.md). If an agent changes its format, unknown records are skipped rather than crashing; please open an issue with the agent version.

## Library

```js
import { listSessions, readSession, toBrief, deriveFacts, parsers } from 'ai-handover';

const [latest] = await listSessions({ cwd: process.cwd() }); // newest first, cheap metadata only
if (latest) {
  const session = await readSession(latest);  // full parse into the common schema
  console.log(deriveFacts(session).filesTouched);
  console.log(toBrief(session, { maxTokens: 4000 }));
}
```

- `listSessions({ cwd?, all?, agent?, exclude?, env? })` returns `SessionRef[]` (`agent`, `id`, `file`, `cwd`, `title`, `startedAt`, `updatedAt`).
- `readSession(refOrFileOrId, opts?)` returns a `Session`: `{ agent, id, cwd, title?, startedAt, updatedAt, gitBranch?, model?, file, messages: [{ role, text, timestamp?, toolCalls?: [{ name, input, output?, isError? }] }] }`.
- `toBrief(session, { maxTokens?, lastAssistant?, target? })` returns the Markdown brief.
- `deriveFacts(session)` returns `{ filesTouched, commandsRun, firstUserGoal, lastUserGoal, todos }`.
- `parsers.claude | codex | gemini | opencode | pi` expose `list()` and `read()` per agent; `ai-handover/parsers` also exports the low-level file parsers and path helpers.

Types are written as JSDoc in [src/schema.js](src/schema.js).

## Privacy

Everything stays on your machine. ai-handover only reads local session files (SQLite databases are opened read-only), writes the brief to `.ai-handover/` in your project, and makes no network requests. Briefs contain parts of your conversations, so review them before sharing and keep `.ai-handover/` out of version control.

## Requirements

Node.js 18 or newer. Reading OpenCode's SQLite database needs Node.js 22.13 or newer (built-in `node:sqlite`; 22.5 to 22.12 only with `--experimental-sqlite`); on older versions OpenCode SQLite sessions are skipped with a note.

## Development

```sh
npm test
```

Tests use only synthetic fixtures (`test/fixtures/`); no real session data is stored in this repository.

## License

MIT
