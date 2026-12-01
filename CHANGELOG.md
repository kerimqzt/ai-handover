# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [0.1.0] - 2026-12-01

### Added

- Session readers for Claude Code, Codex CLI, Gemini CLI (JSONL and older
  JSON), OpenCode (SQLite 1.x, older JSON storage, experimental 2.x) and Pi.
- Common session schema with derived facts: files touched, commands run,
  first/last user goal and the latest todo list.
- Deterministic Markdown handoff brief with a token budget
  (`--max-tokens`, default 6000).
- CLI: `ai-handover list`, `ai-handover brief`, and `ai-handover <target>` to write a
  brief and start Claude Code, Codex, Gemini CLI, OpenCode or Pi with it.
- Library API: `listSessions`, `readSession`, `findSession`, `toBrief`,
  `deriveFacts` and the per-agent `parsers`.
