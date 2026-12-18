# Changelog

## Unreleased

### Changed

- `@earendil-works/pi-coding-agent` and `typebox` are now peer dependencies, as Pi packages require. `npm install -g` still installs them for you.
- Subagent cards show live status in the title, like "Review Core DSP · running · 1/2 done · now: Bash · 25 turns · 46 tools". The name comes from the `label` the run was launched with. Without one, repeated agents read as "2 reviewers" instead of "reviewer, reviewer". Xcode 27 shows only the title for these cards: it never opens a card body for outside agents, and it drops a running card's text, so the title is the only place status can live.

### Fixed

- Old Xcode chats no longer fail with "Session not found" after the pi-xcode process restarts. pi-xcode now supports `session/load` and `session/resume`. It reopens the saved Pi session by id and replays the chat history, without Xcode's project context block in your messages.
- `--model` and `--provider` are now resolved with Pi's own CLI model resolver and passed straight to the session. A model that cannot be found or has no auth now stops session creation with a clear error that lists the usable models, instead of silently falling back to another model ([#1](https://github.com/ttiimmaahh/pi-xcode/issues/1)).

- The subagent hold no longer gives up on long, busy subagents. It used to end after 15 minutes even while subagents worked, so later tool calls and messages piled up until your next message. It now stays open while subagents make real progress, and ends after 10 minutes with no new turns, tools or status changes, or when the only runs left are paused or detached.
- Ask-user, plan-mode and TodoWrite tools now always answer in their own conversation, even when another conversation starts a turn while this one is still running.
- Deleting every task now clears Xcode's plan panel.
- If two MCP servers offer a tool with the same name, the first one wins and the duplicate is skipped with a log line.

### Added

- Install `pi-xcode` as a Pi package with `pi install npm:@ttiimmaahh/pi-xcode`, then run `/xcode-setup`. It writes a launcher at `~/.pi/agent/pi-xcode/bin/pi-xcode` for Xcode's **Executable** field. The launcher runs on the Pi you already have, and `pi update --extensions` keeps it current. The global npm install still works.
- Show Pi's thinking as Xcode's live italic status line.
- Show file diffs and `+/-` counts in Xcode as soon as an `edit` or `write` starts.
- Fill Xcode's context meter from Pi's real context usage and session cost (`usage_update`) after each model turn, compaction and model switch.
- Title each conversation from Pi's session name, or the first line of the first message (`session_info_update`).
- List slash commands in Xcode's composer (`available_commands_update`): `/plan`, Pi prompt templates, `/skill:<name>` when skill commands are on, and extension commands.
- Add experimental `--xcode-file-writes`, which sends Pi `edit`/`write` changes through Xcode's `fs/read_text_file` and `fs/write_text_file` so edits start from the editor's unsaved text.
- Show files changed by background pi-subagents runs as diff cards. pi-xcode follows each run's `events.jsonl`. Subagent writes are diffed against the last git commit, since the file is already written when pi-xcode sees the event. If Xcode ever sends the ACP `subagents` capability, each run is sent as a child session instead.
- Give Xcode MCP tool calls their full `mcp__xcode-tools__<Tool>` title and structured output, so Xcode draws its own build, test and preview cards.
- Advertise `model` and `thinking` session config options so Xcode can switch the Pi model and thinking level per conversation.

### Changed

- Update `@earendil-works/pi-coding-agent` from `^0.80.10` to `^1.7.0`. The old SDK did not know newer models, which was one cause of the fallback.
- Update `@agentclientprotocol/sdk` from `^1.1.0` to `^2.12.0`. 2.x removed the old `AgentSideConnection` API, so the adapter now uses the `agent()` app builder and a small `AcpClient` wrapper (`src/acp/client.ts`).
- Accept `max` as a `--thinking` level.
- Stop no longer aborts Pi right away. If a new message arrives within 1.5 seconds, Pi gets it as a steer and keeps working. Otherwise Pi aborts after 1.5 seconds, so a running tool can keep going for that long after Stop. `--no-subagent-hold` does not change this.
- Messages sent while Pi is busy now always steer the current turn instead of failing.
- Each `todo` call now shows one TodoWrite card instead of a tool card plus a TodoWrite card.
- Ask-user questions no longer add a separate "Other" text field. Type a custom answer in the main field instead.

## 0.2.4 - 2026-07-17

Updates the embedded Pi SDK integration for the latest Pi release.

### Changed

- Update `@earendil-works/pi-coding-agent` from `^0.80.2` to `^0.80.10`.
- Migrate model diagnostics from the removed SDK service `modelRegistry` to the current `modelRuntime` API.
- Raise the minimum supported Node.js version from 20 to 22.19 to match Pi's runtime requirement.

## 0.2.3 - 2026-06-29

Improves Xcode ACP integration for plan-mode workflows, Claude-compatible tool names, artifacts, and local release validation.

### Added

- Advertise and handle ACP session modes for `default` and `plan`.
- Add `/plan` handling that switches Pi into read-only plan mode before implementation.
- Add Claude-compatible planning tools and aliases:
  - `EnterPlanMode` / `enter_plan_mode`
  - `ExitPlanMode` / `exit_plan_mode`
- Present approved plans with ACP `switch_mode` permission requests using the plan markdown as tool-call content, matching the shape Xcode uses for plan review.
- Add `ask_user_question` / `AskUserQuestion` ACP bridge.
  - Uses ACP `elicitation/create` form mode when Xcode advertises/supports it.
  - If Xcode returns `Method not supported by client: elicitation/create`, falls back to a manual chat prompt that prints the questions and answer choices so the user can reply normally.
  - This preserves the expected rich-Q&A path for when Xcode enables ACP elicitation for custom agents.
- Add Claude-compatible `TodoWrite` / `todo_write` bridge that sends ACP `sessionUpdate: "plan"` progress updates.
- Add Claude-compatible `WebSearch` / `web_search_alias` compatibility tools that steer Claude-style prompts toward Pi's native `web_search` tool.
- Add ACP diff artifact mapping for Pi `edit` and `write` tool inputs where possible.
- Preserve file/line context from ACP resource links when Xcode sends line metadata.
- Add `pi-xcode --version` for checking installed versions.
- Add README update instructions for standalone global npm installs.
- Add Vitest coverage for ACP bridge helpers and include tests in `npm run check`.

### Changed

- `npm run check` now runs typecheck, unit tests, build, and smoke test.
- Plan mode now keeps question, plan-enter, plan-exit, todo, and web-search compatibility tools available while blocking edit/write/bash-like tools before approval.

### Notes

- Xcode 27 beta currently does not advertise ACP `clientCapabilities.elicitation.form` to this custom ACP agent in local testing, and rejects `elicitation/create`. The `ask_user_question` bridge therefore prints manual answer instructions today, while retaining the ACP elicitation implementation so rich Q&A should start working automatically if Apple enables it for custom ACP agents.
- `WebSearch` is currently a compatibility alias, not a full web-search implementation. Prefer Pi's native `web_search` for actual web research.

## 0.2.2 - 2026-06-29

Documentation update for public setup.

### Changed

- Make README setup instructions user-agnostic.
- Add clearer Xcode configuration steps for installed npm package users.
- Document how to find the `pi-xcode` executable path with `command -v pi-xcode`.
- Document how to find the Node interpreter path with `node -p 'process.execPath'`.
- Clarify that Node.js 20+ is required and Node 24 is recommended.

## 0.2.1 - 2026-06-29

Release-cycle validation update for the scoped npm package.

### Changed

- Publish package as `@ttiimmaahh/pi-xcode` because npm blocks the unscoped `pi-xcode` name as too similar to unrelated package `pixcode`.
- Keep the installed executable/bin name as `pi-xcode`.
- Document the Xcode 27+ requirement more explicitly; Xcode 26 and earlier cannot run custom ACP agents.
- Update release workflow to publish the scoped package with `npm publish --access public`.

## 0.2.0 - 2026-06-29

First release candidate for `pi-xcode` as an Xcode-focused ACP adapter for Pi.

### Added

- Xcode Intelligence ACP adapter executable (`pi-xcode`).
- Pi SDK-backed sessions using normal Pi provider/model/thinking settings by default.
- Xcode argument overrides for provider, model, thinking level, Pi tool allowlist, and Pi tool denylist.
- Debug logging to `~/.pi/agent/pi-xcode/debug.log` with launch, ACP, Pi session, provider/model, MCP, prompt, and error diagnostics.
- User-visible Pi/provider error messages streamed back to Xcode.
- Xcode MCP bridge support for stdio MCP servers, including Xcode's `xcode-tools` server via `xcrun mcpbridge`.
- Native Xcode MCP tool exposure as Pi custom tools, preserving names such as `XcodeRead`, `XcodeWrite`, `XcodeGrep`, and `XcodeGlob`.
- Xcode MCP tool filtering options:
  - `--no-xcode-mcp`
  - `--xcode-mcp-tools <list>`
  - `--exclude-xcode-mcp-tools <list>`
- Manual Xcode validation checklist.

### Validated manually in Xcode

- Xcode launches local `dist/cli.js` with an explicit Node interpreter.
- Pi summarizes an Xcode project codebase.
- `XcodeRead` reads project files.
- `XcodeWrite` safely creates and deletes a test file.
- `XcodeGrep` searches project files.
- Xcode MCP tool allowlisting exposes only selected tools.

### Notes

- Compatibility is intentionally targeted at Xcode first, not all ACP clients.
- MCP support currently targets stdio MCP servers.
- `session/load` and `session/resume` are not advertised yet.
