# pi-xcode

Use the [Pi coding agent](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) as a custom ACP agent in Xcode Intelligence.

`pi-xcode` is intentionally focused on Xcode. It speaks the Agent Client Protocol (ACP) shape Xcode expects over stdio, then embeds Pi through the Pi SDK. It is not currently intended to be a universal ACP compatibility layer for every ACP client.

## Status

`pi-xcode` 0.2.4 updates the Xcode-launched ACP adapter for Pi 0.80.10. The integration supports:

- Xcode can add and launch `pi-xcode` as an ACP agent.
- Xcode conversations stream Pi responses.
- Pi runs in the Xcode project working directory.
- Provider/model overrides can be passed from Xcode argument rows.
- Pi extension-registered providers are loaded before model selection.
- Xcode-provided MCP tools are connected by default and manually validated for read, search, write/delete, and allowlist filtering.
- Plan-mode workflows expose ACP `default`/`plan` modes and Claude-compatible plan tools (`EnterPlanMode`, `ExitPlanMode`, `TodoWrite`).
- `ask_user_question` is bridged toward ACP form elicitation when available, with a manual chat fallback while Xcode 27 beta does not advertise `elicitation.form` to custom ACP agents.

## Requirements

- **Xcode 27 or newer.** Xcode custom ACP agents are an Xcode 27+ feature. Xcode 27 is currently beta-only; Xcode 26 and earlier cannot launch `pi-xcode` as an Intelligence custom agent.
- **Node.js 22.19 or newer.** Node 24 is recommended and is used for release validation.
- A working Pi configuration with an authenticated provider/model.

Check your Node version with:

```bash
node --version
```

## Install

There are two ways to install `pi-xcode`. Pick one.

### Option A: as a Pi package (recommended)

Install it with Pi:

```bash
pi install npm:@ttiimmaahh/pi-xcode
```

Then start Pi and run:

```text
/xcode-setup
```

This writes a small launcher script to `~/.pi/agent/pi-xcode/bin/pi-xcode` and prints what to enter in Xcode. The launcher runs `pi-xcode` on the Pi you already have installed, so the two never drift apart. Pi also refreshes the launcher each time it starts, so a Pi or Node upgrade does not break it.

Update it with the rest of your Pi packages:

```bash
pi update --extensions
```

The Xcode **Executable** path stays the same across updates.

### Option B: as a global npm package

Install the published package globally:

```bash
npm install -g @ttiimmaahh/pi-xcode
```

Verify the executable is available:

```bash
which pi-xcode
pi-xcode --help
pi-xcode --version
```

Update an existing global install with:

```bash
npm update -g @ttiimmaahh/pi-xcode
# or force the latest published version
npm install -g @ttiimmaahh/pi-xcode@latest
```

This install brings its own copy of the Pi SDK. npm installs it for you as a peer dependency. If you set npm's `legacy-peer-deps` option, install `@earendil-works/pi-coding-agent` and `typebox` globally as well.

### Local development

```bash
git clone https://github.com/ttiimmaahh/pi-xcode.git
cd pi-xcode
npm install
npm run build
```

To try the Pi package from a checkout, run `pi install ./` in the repo after building, then `/xcode-setup` in Pi.

Make sure Pi itself is authenticated/configured before launching from Xcode:

```bash
pi
/login
```

or configure provider API keys in your shell environment / Pi auth storage.

## Xcode setup

> **Requires Xcode 27+.** If your Xcode Settings → Intelligence pane does not have custom agent support, you are probably running Xcode 26 or earlier. Install/use the Xcode 27 beta or newer before configuring `pi-xcode`.

### Setup with the Pi package

Run `/xcode-setup` in Pi. Then configure Xcode:

1. Open Xcode Settings.
2. Go to **Intelligence**.
3. In **Agents**, click **Add an Agent…**.
4. Fill the sheet:

   | Xcode field | Value |
   | --- | --- |
   | **Name** | `Pi` or `pi-xcode` |
   | **Executable** | `~/.pi/agent/pi-xcode/bin/pi-xcode`, written out in full, like `/Users/you/.pi/agent/pi-xcode/bin/pi-xcode` |
   | **Interpreter** | leave blank |
   | **Arguments** | optional; enter one argv token per Xcode row |

The launcher already holds the absolute Node path, so Xcode does not need an interpreter. The Arguments advice below applies to both setups.

### Setup with the global npm package

After installing globally, find the exact paths Xcode needs.

Print the `pi-xcode` executable path:

```bash
command -v pi-xcode
```

Print the Node executable path:

```bash
node -p 'process.execPath'
```

The outputs might look like one of these, depending on your Node/npm setup:

```text
/opt/homebrew/bin/pi-xcode
/usr/local/bin/pi-xcode
/Users/you/.nvm/versions/node/<node-version>/bin/pi-xcode
```

```text
/opt/homebrew/bin/node
/usr/local/bin/node
/Users/you/.nvm/versions/node/<node-version>/bin/node
```

Then configure Xcode:

1. Open Xcode Settings.
2. Go to **Intelligence**.
3. In **Agents**, click **Add an Agent…**.
4. Fill the sheet:

   | Xcode field | Value |
   | --- | --- |
   | **Name** | `Pi` or `pi-xcode` |
   | **Executable** | the absolute path from `command -v pi-xcode` |
   | **Interpreter** | usually blank for the npm-installed executable; if launch fails, use the absolute path from `node -p 'process.execPath'` |
   | **Arguments** | optional; enter one argv token per Xcode row |

Recommended first-run Arguments rows:

```text
--debug
--xcode-mcp-tools
XcodeRead,XcodeGrep,XcodeGlob
```

Those three rows enable debug logging and expose only read/search Xcode tools. Remove the `--xcode-mcp-tools` rows later if you want write/build/run/device tools available.

If Xcode does not launch the agent, set **Interpreter** to the absolute Node executable path from:

```bash
node -p 'process.execPath'
```

Then check the debug log:

```bash
tail -f ~/.pi/agent/pi-xcode/debug.log
```

### Local checkout setup

Use this only if you are developing `pi-xcode` from source rather than using the published package.

1. Build the local checkout:

   ```bash
   git clone https://github.com/ttiimmaahh/pi-xcode.git
   cd pi-xcode
   npm install
   npm run build
   ```

2. Find your Node executable:

   ```bash
   node -p 'process.execPath'
   ```

3. Configure Xcode:

   | Xcode field | Value |
   | --- | --- |
   | **Name** | `Pi` or `pi-xcode` |
   | **Executable** | the absolute path to `<repo>/dist/cli.js` |
   | **Interpreter** | the absolute path returned by `node -p 'process.execPath'` |
   | **Arguments** | optional; enter one argv token per Xcode row |

For local `dist/cli.js`, do not leave **Interpreter** blank. The script may work in Terminal while Xcode still fails to launch it without an explicit Node interpreter.

## Xcode Arguments examples

Xcode Arguments are not a shell command line. Each row is one argv token. Put flags and values on separate rows unless you intentionally use a supported `--flag=value` form.

### Use Pi's normal defaults

Use your normal Pi configured provider/model/thinking settings:

```text
--debug
```

### SAP AI Core / extension-registered provider

```text
--debug
--provider
sap-aicore-foundation
--model
gpt-5.5
--thinking
high
```

### OpenAI

```text
--debug
--provider
openai
--model
gpt-5.2-codex
--thinking
high
```

### Cloudflare Workers AI

Cloudflare model ids can contain `/`, so pass provider and model separately:

```text
--debug
--provider
cloudflare-workers-ai
--model
@cf/openai/gpt-oss-120b
--thinking
medium
```

### Provider/model shorthand

When the model id itself does not contain `/` ambiguity for that provider, you can use shorthand:

```text
--debug
--model
openai/gpt-5.2-codex
--thinking
high
```

This is parsed as provider `openai`, model `gpt-5.2-codex`.

### Tool filters

By default, `pi-xcode` uses Pi's normal default tools plus Xcode MCP tools when Xcode provides them.

Filter Pi tools:

```text
--tools
read,bash,edit,write
```

```text
--exclude-tools
bash
```

Disable Xcode MCP entirely:

```text
--no-xcode-mcp
```

Allow only selected Xcode MCP tools:

```text
--xcode-mcp-tools
XcodeRead,XcodeGrep,XcodeGlob
```

Deny selected Xcode MCP tools while keeping the rest:

```text
--exclude-xcode-mcp-tools
XcodeWrite,UpdateTargetBuildSetting,DeviceInteractionStartSession
```

## CLI options

```text
--debug
--debug-log <path>
--provider <provider>
--model <model-or-provider/model>
--thinking <off|minimal|low|medium|high|xhigh|max>
--tools <comma,separated,allowlist>
--exclude-tools <comma,separated,denylist>
--no-xcode-mcp
--xcode-mcp-tools <comma,separated,allowlist>
--exclude-xcode-mcp-tools <comma,separated,denylist>
--no-subagent-hold
--xcode-file-writes
```

`--flag=value` is supported for value flags, but separate Xcode rows are easier to inspect and less error-prone.

## Messages sent while Pi is working

Xcode 27 does not pass mid-turn messages to custom ACP agents. It queues them and sends them when the turn ends. `pi-xcode` works around this in two ways:

- If Xcode cancels a turn and sends a new message within 1.5 seconds, Pi keeps working and gets the new message as a steer. A plain Stop still aborts Pi after 1.5 seconds.
- While background subagents run, the Xcode turn stays open so their results show up live. Xcode only shows agent updates during an open turn. To send a message during this wait, press Stop and then send. Pi is idle, so nothing is lost, and the subagents keep running.
- The hold has no time limit while subagents make progress. It ends after 10 minutes with no new turns, tools or status changes from any subagent. Paused or detached runs do not hold the turn.
- Subagent progress comes from the [pi-subagents](https://www.npmjs.com/package/pi-subagents) extension (its `subagent-async` widget). Without it, there is nothing to hold for.
- Files that background subagents edit or write show up as diff cards, labeled with the subagent's name. Changes made while no turn is open appear at the start of your next turn. Subagent writes are diffed against the last git commit, so a card can include your own uncommitted edits to that file. A write to an untracked file shows as a new file.
- Pass `--no-subagent-hold` to end the turn as soon as Pi's main agent is idle. Queued messages then go through right away, but subagent results stay hidden until your next message.

## Editing through Xcode (experimental)

Pass `--xcode-file-writes` to send Pi's `edit` and `write` changes through Xcode's ACP file methods (`fs/read_text_file`, `fs/write_text_file`) instead of writing to disk directly.

- Edits start from the text Xcode has open, including unsaved changes.
- If Xcode refuses a write, for example a path outside the workspace, Pi writes to disk instead and logs it.
- Pi's `read` tool still reads from disk.

## Debug logs

When `--debug` is passed, `pi-xcode` writes diagnostics to:

```text
~/.pi/agent/pi-xcode/debug.log
```

Override the location with:

```text
--debug-log
/tmp/pi-xcode-debug.log
```

`pi-xcode` never writes debug logs to stdout because stdout is reserved for ACP JSON-RPC messages.

The debug log includes:

- raw argv and parsed options
- Node version, executable path, and process cwd
- Xcode initialize client info/capabilities
- `session/new` cwd and Xcode MCP server metadata
- connected MCP servers and discovered Xcode MCP tool schemas
- selected/filtered Xcode MCP tools
- Pi service diagnostics and provider/model availability summaries
- selected provider/model/thinking and active tools
- prompt start/completion and final Pi stop/error details
- summarized ACP updates sent back to Xcode
- MCP tool call duration and error summaries

## Troubleshooting

### No fresh debug log entries

If `~/.pi/agent/pi-xcode/debug.log` has no fresh `Starting pi-xcode` entry, Xcode probably did not launch the adapter.

Check:

- **Executable** points to the local `dist/cli.js` or installed `pi-xcode` path.
- **Interpreter** is an absolute Node binary path for local `dist/cli.js`.
- `npm run build` was run and `dist/cli.js` exists.
- Arguments are one token per Xcode row.

### `initialize` appears but no `session/new`

Xcode launched the process but did not create a session. Re-open the Xcode Intelligence conversation or reselect the Pi agent, then inspect the log again.

### `session/new` appears but no `Created Pi session`

Pi session creation, extension loading, provider setup, or model selection failed. Inspect nearby `Pi service diagnostic`, `Pi model fallback`, or error entries in the debug log.

### Choosing a model inside Xcode

`pi-xcode` advertises **Model** and **Thinking** session options. If Xcode shows them, you can switch models per conversation without editing Arguments. The list holds every Pi model that has auth set up. `--model` only sets the starting choice.

### Requested model is rejected

If `--model` or `--provider` names a model that Pi cannot find or has no auth for, `pi-xcode` refuses to start the session. It does not fall back to another model. The error lists the usable `provider/model` values. `--model provider/id:high` also sets the thinking level, unless `--thinking` is given. `--provider` alone picks that provider's first usable model. Confirm:

- argument rows parse as expected in the `parsedOptions` log entry
- extension-registered providers appear in the Pi provider summaries
- the `Created Pi session` entry shows the intended provider/model
- auth/config for that provider works in normal Pi

### Prompt reaches Pi but no visible Xcode response

If `session/prompt` appears but Xcode shows no response:

- inspect `session/prompt completed` for Pi stop/error details
- inspect `ACP session/update` entries to confirm chunks were sent to Xcode
- inspect the logged `sessionFile` for persisted Pi messages
- try a simple marker prompt from the manual checklist

### Xcode MCP tools are missing

Xcode sends an `xcode-tools` MCP server and prompt guidance for native tools such as `XcodeRead`, `XcodeWrite`, `XcodeGrep`, and `XcodeGlob`.

If those tools are missing:

- confirm `--no-xcode-mcp` is not set
- inspect `Connecting MCP stdio server` and `Listed MCP tools` debug entries
- check whether `--xcode-mcp-tools` allowlist excludes the desired tool
- check whether `--exclude-xcode-mcp-tools` denies the desired tool
- confirm Xcode sent an `xcode-tools` MCP server in `session/new`

## Xcode MCP tools

When Xcode provides the `xcode-tools` MCP server, `pi-xcode` connects it and exposes the native Xcode tools to Pi as custom tools. Tool names are preserved exactly.

Validated tools include:

- `XcodeRead` for reading project files
- `XcodeWrite` for safe file creation/update
- `XcodeGrep` for project search

Xcode may also expose build, run, test, device/simulator, target setting, entitlement, localization, documentation, and diagnostics tools. These can affect your project or connected devices. Use `--xcode-mcp-tools`, `--exclude-xcode-mcp-tools`, or `--no-xcode-mcp` if you want a narrower tool surface.

### Using Xcode tools from terminal Pi (pi-mcp-adapter)

To reach the same Xcode tools from normal `pi` in a terminal, add Xcode's bridge to `pi-mcp-adapter` as a server named `xcode`:

```json
{
  "mcpServers": {
    "xcode": {
      "command": "/Applications/Xcode.app/Contents/Developer/usr/bin/mcpbridge",
      "args": [],
      "lifecycle": "lazy-keep-alive",
      "directTools": false
    }
  }
}
```

- Use the full `mcpbridge` path. `xcrun mcpbridge` fails when `xcode-select` points at the Command Line Tools.
- Xcode must be running with a project open.
- Inside Xcode, `pi-xcode` already has these tools natively, so it hides the adapter's `mcp__xcode` tools to avoid a second bridge.

## Known limitations

- Compatibility is targeted at Xcode first, not every ACP client.
- MCP support currently targets stdio MCP servers, especially Xcode's `xcode-tools` server.
- Session persistence uses normal Pi session storage for the Xcode project `cwd`.
- `session/load` and `session/resume` reopen a saved Pi session by id. Load replays the chat history to Xcode. Sessions that never got a reply are not saved, so they cannot be reopened.
- Audio prompt blocks are currently omitted with a text note.
- Tool-call translation is intentionally pragmatic and may be refined after observing Xcode UI behavior.

## Development

```bash
npm install
npm run check
npm run pack:dry-run
```

The smoke client verifies ACP handshake and session creation without contacting a model by default. To run a real prompt smoke test, set:

```bash
PI_XCODE_SMOKE_PROMPT=1 npm run smoke
```

## Updating

For the Pi package install, update with:

```bash
pi update --extensions
```

The launcher path does not change, so Xcode needs no changes. If `pi-xcode` ever stops launching after you move or reinstall Pi or Node, run `/xcode-setup` again.

For the global npm install, update with:

```bash
npm update -g @ttiimmaahh/pi-xcode
pi-xcode --version
```

If npm reports no update but you want to force the newest published version:

```bash
npm install -g @ttiimmaahh/pi-xcode@latest
```

Xcode stores the executable path you configured in Intelligence settings. If `command -v pi-xcode` points to the same path after updating, no Xcode setting changes are needed. If your Node/npm manager changes the global bin path, update Xcode's **Executable** field to the new `command -v pi-xcode` output.

### Update notifications

`pi-xcode` does not currently auto-check npm for updates at runtime. Check the version manually with:

```bash
pi-xcode --version
npm view @ttiimmaahh/pi-xcode version
```

Release notes are published in `CHANGELOG.md`, GitHub Releases, and npm package versions. With the Pi package install, Pi shows new changelog entries after `pi update --extensions`.

## Releasing

This repo follows the same tag-driven release process as the other `ttiimmaahh` Pi extensions:

1. Ensure `npm run check` and `npm run pack:dry-run` pass locally.
2. Update `CHANGELOG.md` for the release.
3. Run `npm version patch` (or `minor` / `major`) to update package metadata, create a commit, and tag `vX.Y.Z`.
4. Push with `git push --follow-tags`.
5. The tag-triggered GitHub Actions workflow verifies the tag, runs checks, publishes to npm using Trusted Publishing/OIDC, and creates a GitHub Release.

One-time npm setup: configure `ttiimmaahh/pi-xcode` and `.github/workflows/publish.yml` as a Trusted Publisher for the `@ttiimmaahh/pi-xcode` package on npmjs.com.

## License

MIT
