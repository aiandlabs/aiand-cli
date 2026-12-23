**English** | [日本語](agents.ja.md)

# Coding agents on ai&

Per-agent detail for the table in the [README](../README.md#3-open-your-agent).

Every agent takes the same commands:

| Command | What it does |
| --- | --- |
| `aiand <agent>` | Open the agent on ai&. Wires it first if it is not wired yet |
| `aiand <agent> on` | Wire the agent permanently, so the plain binary uses ai& |
| `aiand <agent> status` | Show what the agent is actually configured to use, with per-slot compliance (`✓ allowed` / `✗ blocked`) |
| `aiand <agent> off` | Remove exactly what aiand added |
| `aiand run-agent <agent>` | Use ai& for one session and write nothing to the agent's config |
| `aiand restore <agent> --force` | Put the agent's config back byte for byte as it was before aiand first touched it |

Four agents differ. [Sakana Code](#sakana-code) runs one session at a time.
It needs no permanent setup. The GitHub Copilot app is a desktop app with
no session launch, so `aiand run-agent copilot-app` does not apply: it stops
with "GitHub Copilot app does not support session launches", and
`aiand copilot-app on` is the only way to wire it. Jouzu has no session launch
either, because the setting that would point it at a throwaway config also moves
its sessions: `aiand run-agent jouzu` stops the same way, and `aiand jouzu` or
`aiand jouzu on` wires it. And `aiand codex on` does not
make plain `codex` use ai&: it writes a separate profile, so start Codex with
`codex --profile aiand` (or `aiand codex`). See [Codex](#codex),
[GitHub Copilot app](#github-copilot-app) and [Jouzu](#jouzu).

`aiand code` opens the default agent, OpenCode. `aiand init` detects installed
agents and wires them in one go (`--all` for every detected agent, `--off` to
turn them off).

## What `on` changes

| Agent | Command | What the `on` command changes |
| --- | --- | --- |
| [OpenCode](https://opencode.ai) (terminal and Desktop) | `aiand opencode` or `aiand code` | Adds an `aiand` provider to `~/.config/opencode/opencode.json` (or under `$XDG_CONFIG_HOME`) |
| [Claude Code](https://code.claude.com/docs) | `aiand claude on` | Writes an `env` block to `~/.claude/settings.json` |
| [Codex](https://developers.openai.com/codex/cli) | `aiand codex` | Writes a separate profile, `~/.codex/aiand.config.toml`. Run `codex --profile aiand` |
| [Pi](https://pi.dev) | `aiand pi` | Adds a provider to `~/.pi/agent/models.json`, the key to `auth.json`, the default to `settings.json` |
| [Oh My Pi](https://omp.sh) | `aiand omp` | Writes `~/.omp/agent/models.yml` and `config.yml` |
| [GitHub Copilot CLI](https://docs.github.com/en/copilot/get-started/cli-quickstart) | `aiand copilot` | Adds a provider to `~/.copilot/providers.json` and sets the model in `settings.json` |
| [GitHub Copilot app](https://github.com/features/ai/github-app) | `aiand copilot-app` | Writes provider rows to `~/.copilot/data.db`. aiand wires it; you open the app |
| [Hermes Agent](https://hermes-agent.nousresearch.com/docs/) | `aiand hermes` | Adds a provider plugin under `~/.hermes/plugins/`, plus `config.yaml` and `.env` |
| [Jouzu](https://github.com/shisa-ai/jouzu) | `aiand jouzu` or `aiand jz` | Pi's three files, in Jouzu's own config dir: a provider in `agent/models.json`, the key in `auth.json`, the default in `settings.json` |
| [Sakana Code](https://sakana.ai/code/) | `aiand sakana` | One session on macOS or Linux. Choose an ai& model with `/model` |

Your other providers and your own edits are left alone.

## How `aiand <agent>` behaves

- If you are signed out, aiand offers to sign you in (on a terminal; it asks
  first).
- If the agent is missing and its install command is an npm install, aiand
  offers to run the install command shown by `aiand <agent> --help`. Other
  install hints are printed with no offer. Without a terminal to ask on, aiand
  never installs anything: it prints the install command and exits with `127`.
- If the agent is not wired yet, aiand runs `on`, so the plain `opencode`,
  `codex --profile aiand`, `pi`, `omp`, `copilot` and `hermes` use ai&
  afterwards too. A plain `jouzu` has ai& available afterwards, but starts on
  its own last-used or project model when it has one; `aiand jouzu` starts on
  the ai& model. That is the difference from `aiand run-agent <agent>`,
  which changes nothing. `aiand claude` and `aiand sakana` open a single
  session, just like `aiand run-agent`.
- Everything after the agent name goes to the agent as typed, such as
  `aiand claude -p "explain this repo"`. Put aiand's own flags before the agent
  name (`aiand --profile work codex`), and put `--` before an argument aiand
  would read as a verb (`aiand opencode -- status`).
- `on` takes `--model <id>` to pick a model, and `--model native` to leave the
  agent's own default alone, for every agent except Codex and Claude Code.
  Codex refuses `native`: its profile would inherit a `config.toml` model the
  gateway cannot serve. `aiand claude on --model native` points Claude Code at
  the gateway but leaves Claude Code's own model selected, which ai& may not
  serve, so its requests can fail; aiand warns about it. Pass `--model <id>`
  for Claude Code.
- The agent starts with a `PATH` of absolute entries only. An empty, `.` or
  relative entry (such as `./node_modules/.bin`) is dropped, because it would
  resolve to the folder you are standing in, where a cloned repository could
  plant the program the agent runs. Give the agent's tools as absolute paths.
- Before launching a wired agent, aiand checks every configured model slot and
  picker list against your organization's allowed catalog and any managed
  policy. Picker-only drift is pruned automatically; blocked slots pause with a
  confirmation menu so your active model is never switched silently. Reconcile
  all wired agents at once with `aiand sync`. See
  [Models, Policy, and Config Drift](models-and-policy.md).
- When your key rotates, aiand updates the agents it wired, so they keep
  working without another `on`. It does so only for an agent wired for the
  same API endpoint as the key, and only where the agent still holds the key
  that was replaced. An agent wired for another endpoint (or one aiand cannot
  tell the endpoint of) keeps its key, and aiand prints the
  `aiand --profile <name> <agent> on` command that moves it.

The agent CLIs are the vendors' own. Their install commands and docs:
[OpenCode](https://opencode.ai) (the terminal
`opencode` and OpenCode Desktop),
[Claude Code](https://code.claude.com/docs),
[Codex](https://developers.openai.com/codex/cli), [Pi](https://pi.dev),
[Oh My Pi](https://omp.sh),
[GitHub Copilot CLI](https://docs.github.com/en/copilot/get-started/cli-quickstart),
the [GitHub Copilot app](https://github.com/features/ai/github-app),
[Hermes Agent](https://hermes-agent.nousresearch.com/docs/) (Nous Research),
[Jouzu](https://github.com/shisa-ai/jouzu) (Shisa AI) and
[Sakana Code](https://sakana.ai/code/).

## OpenCode

```bash
aiand opencode           # open OpenCode on ai&, wiring it first if needed
aiand opencode on        # route OpenCode through ai&
aiand opencode status    # check what OpenCode is actually configured to use
aiand opencode off       # remove exactly what aiand added
aiand run-agent opencode # or: use ai& for this one session, change nothing
```

`on` adds an `aiand` provider to `~/.config/opencode/opencode.json` (or
`$XDG_CONFIG_HOME/opencode/opencode.json` when `XDG_CONFIG_HOME` is an
absolute path; a relative one is ignored), with the models from the live
catalog, so plain `opencode` uses ai& afterwards. Your
other providers and your own edits are left alone. If you already chose a
model it stays chosen; pass `--model <id>` to switch, or `--model native` to
keep OpenCode's own default. `small_model`, which OpenCode uses for titles and
summaries, is set to the same ai& model, so OpenCode does not pick another one;
`off` hands back a `small_model` of your own. `aiand opencode` still opens on
an ai& model, for that run only.

A repository's project config can override the provider endpoint, including the
endpoint where OpenCode sends the ai& session key that permanent wiring writes.
`on` therefore refuses to run from the current repository when it finds a
project `provider.aiand.options.baseURL` in `opencode.json`, `opencode.jsonc`,
`.opencode/opencode.json`, or `.opencode/opencode.jsonc`. It checks these files
from the current directory up through the nearest Git root, and refuses before
snapshotting or changing the user config. Remove the override before permanent
wiring, or use `aiand opencode on --force` only when you trust the project
endpoint with your session key.

`aiand run-agent opencode` is the safer way to use a repository without changing
that project file: its per-session inline config keeps the ai& endpoint in the
session overlay, so project routing cannot replace it, and permanent user config
is left alone.

Both `on` and `aiand run-agent opencode` deny reads of files carrying the
session key and shell commands starting with `aiand key export*`. Existing
`bash` and `read` permission rules are preserved, and `off` restores the
original permission object when you have not edited it. This string-pattern
rule is not a full shell sandbox.

Both `on` and `aiand run-agent opencode` set `permission.webfetch` to `"ask"`, so
OpenCode requires approval before fetching a URL. An existing `"deny"` stays
denied, while an existing `"allow"` becomes `"ask"`. If you have not edited the
permission object, `off` restores its original value; a later edit is left in
place with a note.

Launched sessions (`aiand opencode` and `aiand run-agent opencode`) also set
`OPENCODE_DISABLE_MODELS_FETCH=1` so OpenCode does not fetch external model
lists at startup.

This approval rule is not an OS credential sandbox or a network sandbox. It only
controls OpenCode's web-fetch permission, not other programs or network paths.

`status` compares `provider.aiand.options.baseURL` in the config with the exact
URL `on` recorded. If you edit it to another URL, human-readable status shows
`changed outside aiand` and the actual endpoint, with credentials, query strings,
and fragments removed for safe display. Run `aiand opencode on` to restore the
endpoint aiand wrote. With `--json`, status reports `state: "changed"` and the
same redacted endpoint in `baseUrl`.

`off` removes only what aiand wrote. If a config ever ends up in a state you
do not want, `aiand restore opencode --force` puts back the exact file from
before aiand first touched it.

Before it honored `XDG_CONFIG_HOME`, aiand always wrote to
`~/.config/opencode/opencode.json`. When `XDG_CONFIG_HOME` points elsewhere,
`on` and `off` remove the `aiand` provider (and its key) that aiand left in
that old file. The rest of the file, and its permissions, stay as they were.

OpenCode comes as the terminal `opencode` and as OpenCode Desktop, and both
read that one `opencode.json`. What each command affects:

| Command | Terminal `opencode` | OpenCode Desktop |
| --- | --- | --- |
| `aiand opencode on` / `off` | Yes | Yes. An open window picks up the change within a few seconds. |
| `aiand opencode status` | Reports the shared config, and where each is installed | Same |
| `aiand opencode`, `aiand code` | Runs it | Never launches the app. With only the app installed, it wires the config and tells you to open the app. |
| `aiand run-agent opencode` | One session | Not affected |

OpenCode 2.x (`@opencode/cli`) and Desktop share one background service.
`aiand run-agent opencode`, and `aiand opencode` when it passes a model for
one run, hand their settings to that one run, which the shared service would
not see, so aiand adds `--standalone` to give the run its own server. It
leaves the flag out only for OpenCode 1.x (`opencode-ai`), which refuses it,
and checks which one is installed once per `opencode` binary. An
`AIAND_API_KEY` in OpenCode's environment, including your shell profile,
which Desktop loads, is used instead of the key `on` wrote.

`aiand run-agent opencode` writes each model's published reasoning levels into
the session. `meta/muse-spark-open` gets low, medium, high, and xhigh. `aiand opencode on` already
copies those levels from the gateway.

## Claude Code

```bash
aiand claude             # one Claude Code session on ai&, nothing wired
aiand claude on          # route every claude through ai&
aiand claude status
aiand claude off         # back to Anthropic's models
```

### For one session only

```bash
aiand claude                              # open one Claude Code session on ai&
aiand claude -p "explain this repo"       # pass arguments to Claude Code
aiand claude --model <id>                 # pick the ai& model for this session
```

`aiand claude` starts one Claude Code session on ai& and writes nothing to your
Claude Code settings. Unless `aiand claude on` is in effect, plain `claude`
sessions in other terminals keep using Anthropic's models, before, during and
after. Everything after `claude` goes to Claude Code as typed, except `--model <id>`, which picks the ai& model for every
model slot of the session; `aiand models` lists them.

If you pick an ai& model in `/model` and save it as your default, aiand puts
your own default back as soon as Claude Code saves it, so a plain `claude`, even
one started while the ai& session is still open, starts on a model it can use.
While `aiand claude on` is in effect, an ai& default is left in place, since
every `claude` runs on ai& then.

### For every session

```bash
aiand claude on                  # route every claude through ai&
claude                           # now uses ai&
aiand claude status              # check what Claude Code is configured to use
aiand claude off                 # back to Anthropic's models
```

- **`aiand claude on`** writes the gateway URL, your key and model settings into
  `~/.claude/settings.json` (or `$CLAUDE_CONFIG_DIR/settings.json`). After that,
  every `claude` uses ai&. Pass `--model <id>` to pick a model; Claude Code
  then sends every request to it, background calls included.
- **Sessions that are already open switch too.** Claude Code applies `on` and
  `off` to running sessions: `on` moves them to ai& at once, and `off` moves
  them back. `off` takes about three seconds while running sessions reload. If
  a session still answers from ai&, restart it: `/exit`, then
  `claude --continue`.
- **To go back,** run `aiand claude off`. It removes what aiand added and keeps
  your own edits. `aiand restore claude --force` puts back the file exactly as
  it was before aiand first changed it.

`on` writes an `env` block into `~/.claude/settings.json` (or
`$CLAUDE_CONFIG_DIR/settings.json`): the gateway URL, your key, and a catalog
model for every slot. Claude Code sends requests from more than one slot:
session titles and other background calls go to the `haiku` slot, and auto
mode's safety checks to the Sonnet slot.

- **You chose a model** (`--model <id>`, or `aiand config set model <id>`):
  every slot gets that model, the `haiku` slot too, so Claude Code sends
  requests to no other model. That includes auto mode's safety checks:
  `on` writes `CLAUDE_CODE_AUTO_MODE_MODEL` too, so a value exported in your
  shell cannot move them. Add `--fast-model <id>` to give background calls
  and safety checks a separate model. A re-run of `on`, and `aiand claude`
  sessions, keep a `--model` choice; a profile model is followed as it
  changes.
- **You did not:** every slot gets the default model from the
  [curated default preference order](models-and-policy.md#default-model-preference-order),
  so Claude Code still sends requests to one model only unless you pass
  `--fast-model <id>`.

`aiand claude --model <id>` (one session) does the same for that session.
`aiand claude status` lists the model in every slot and warns about any slot
that holds a model other than the one you chose, such as one you set by hand.
A `model` setting ai& cannot serve is set aside until `off`; one it can serve
is kept, and Claude Code starts on it.

If Claude Code's `settings.json` cannot be read or parsed, `aiand claude status`
reports `unknown` rather than guessing `on` or `off`. Fix or move the file, then
run `aiand claude on or off`; status leaves the file unchanged.

What else `on` changes:

- **Context size.** Claude Code's context budget
  (`CLAUDE_CODE_MAX_CONTEXT_TOKENS`) is the `context_window` the ai& catalog
  publishes for the model Claude Code starts on, including windows above 1M.
  That is the model you chose, a kept `model` setting, or the slot an alias
  such as `aiand claude --model haiku` starts on; `--fast-model` does not
  change it. Claude Code holds one budget per process, so after a `/model`
  switch the session keeps the startup model's budget. To work on another
  model, exit and start a new session with `aiand claude --model <id>`, or run
  `aiand claude on --model <id>` before starting `claude`.
  `CLAUDE_CODE_DISABLE_1M_CONTEXT=1` stays set so a model shown with a `[1m]`
  suffix is sized by its catalog window rather than an assumed 1M. Claude Code
  may keep its built-in window for model ids it recognizes as Claude models;
  see its
  [context override rules](https://code.claude.com/docs/en/model-config#which-ids-claude_code_max_context_tokens-applies-to).
  For a window above 200k, Claude Code notes at start that
  `CLAUDE_CODE_DISABLE_1M_CONTEXT` is set but its 200K limit isn't enforced;
  that is expected, since the catalog window applies instead.
- **Skill list.** `SLASH_COMMAND_TOOL_CHAR_BUDGET=30000` gives Claude Code's
  skill list the room it gives Anthropic's own 1M models. Otherwise Claude
  Code sizes the list at 1% of the context window (6,000 characters at 200k),
  and past that lists your skills by name only, without the descriptions it
  uses to pick them.
- **Attribution header.** It is turned off, since ai& would otherwise pass it
  to the model as prompt text.
- **`/model`.** It lists every ai& model. Claude Code only discovers gateway
  models whose id contains "claude", so `on` writes them into its
  `modelPicker` setting, replacing the built-in Opus, Sonnet and Haiku rows (a
  `modelPicker` of your own is kept). Each row shows the model's published
  context window (`ai& · 1M context`), and text-only models add
  `· text only`.
- **Other clouds.** The Bedrock, Vertex and Foundry switches are written as
  `0`, so one left on elsewhere cannot route Claude Code away from ai&.
- **Auto-mode safety checks.** In auto mode (Claude Code's default permission
  mode) Claude Code asks a model whether each checked action is safe. `on`
  writes `CLAUDE_CODE_AUTO_MODE_MODEL` (Claude Code 2.1.302 or later; older
  versions ignore it and use the main model) to the same model as every other
  slot, or to `--fast-model <id>` when you opt into a cheaper model for
  background calls and checks. It also sets `CLAUDE_CODE_AUTO_MODE_SERVER=0`,
  so Claude Code always runs the checks itself: the checks Anthropic runs
  server-side need Claude models, and without that setting Claude Code would
  ask for them, fall back, and show a notice that a later release will ask
  about or deny every checked action instead.
  See [ADR 2](adr/0002-claude-auto-mode-safety-checks.md).
- **WebSearch** is denied because it runs on Anthropic's servers. WebFetch
  still works.
- **Traffic to Anthropic.** Pointing Claude Code at ai& does not stop its
  telemetry, feature-flag and update checks to Anthropic, so `on` sets
  `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`. That switch also turns off
  Claude Code's auto-updater, error reporting and `/bug` (`/feedback`); aiand
  installs a pinned Claude Code release anyway. To keep them, set
  `"CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": ""` in the `env` of
  `settings.json` (`0` does not work: any non-empty value turns the traffic
  off). `on` and `aiand claude` leave that empty value in place. WebFetch
  still checks each domain against Anthropic's list of blocked sites. Every
  host Claude Code can still contact is in the
  [IT administrator network guide](it-admin-network.md#claude-code).
- **`/effort`** is sent to ai& as the model's reasoning level, so pick one the
  model publishes: `meta/muse-spark-open` takes `low`, `medium`, `high` and `xhigh`, and any
  other level is rejected.

One-session launches through `aiand claude` and `aiand run-agent claude` use
Claude Code's OS-enforced Bash sandbox where supported. Bash cannot read the
throwaway key-bearing settings file or aiand's credential config directory, and
commands cannot opt out of the sandbox. Support is native on macOS; Linux and
WSL2 need both `bwrap` (bubblewrap) and `socat` to resolve to executables on
`PATH`. This sandbox is only for those one-session launches; persistent
`aiand claude on` does not gain it. Native Windows and hosts without sandbox
support retain only the previous best-effort `Read(...)` and
`Bash(aiand key export*)` permission rules, which are not an OS-enforced
credential boundary.

The key sits in that file while Claude Code is wired, so keep it out of a
dotfiles repo. Claude Code passes it to every command and hook it runs, as it
does every `env` value.

A project's `.claude/settings.json` or `.claude/settings.local.json` can set
`env.ANTHROPIC_BASE_URL`, replacing the configured endpoint while retaining the
ai& session key. `aiand claude on`, `aiand claude`, and `aiand run-agent claude`
all refuse that state. Permanent wiring refuses before snapshotting or writing
user settings; both session-launch commands refuse before creating the
key-bearing overlay or starting Claude Code. They check both project files from
the current directory through the nearest Git root (a `.git` directory or file),
inclusive; outside Git, they check only the current directory. Malformed project
settings are also refused, so the check fails closed. Remove the
`env.ANTHROPIC_BASE_URL` override before wiring or launching.

The same three commands refuse a non-empty project `apiKeyHelper` string or a
project `hooks` object with at least one own property: either can execute
repository-controlled code with your ai& session key. An absent or empty-string
`apiKeyHelper`, and `hooks: {}`, remain allowed. Remove the offending project
setting before wiring or launching.

Use `aiand claude on --force` only for deliberate permanent wiring when you
trust both the project endpoint and any repository-controlled helpers or hooks
with your ai& session key. This bypass applies only to permanent wiring; neither
session-launch command has a force bypass.

`off` removes what aiand wrote and hands back a `model` it set aside, so Claude
Code uses your own sign-in and Anthropic's models again.

## Codex

```bash
aiand codex              # open Codex on its ai& profile, writing it first if needed
aiand codex on           # write an ai& profile for Codex
codex --profile aiand    # then start Codex on ai&
aiand codex status
aiand codex off
aiand run-agent codex    # launch Codex on ai&, nothing written
```

`on` writes a separate profile, `~/.codex/aiand.config.toml` (or
`$CODEX_HOME/aiand.config.toml`), and leaves your `config.toml` alone, so plain
`codex` keeps your usual setup and `codex --profile aiand` uses ai&. Your
`config.toml` still loads under the profile, so its MCP servers and plugins
come along.

- **No key in the profile.** Codex runs `aiand key export` for your active
  aiand profile, so a rotation or `aiand config use` needs nothing (`on
  --profile <name>` pins another profile instead). On Windows it runs this
  install's Node and `dist\index.js` directly rather than the `aiand.cmd` shim,
  which would look for `node` in Codex's working directory.
- **Credentials stay out of tool environments.** Both permanent `on` wiring and
  one-session launches exclude exactly `AIAND_API_KEY` and
  `AIAND_SECRET_STORE_MASTER_KEY` from model-reachable shell/tool subprocesses;
  they do not enable Codex's broad `*KEY*`, `*SECRET*`, or `*TOKEN*` filters.
  The filters do not apply to the Codex process or its auth command: both
  variables remain available there, so `aiand key export` still works. This is
  defense in depth, not a filesystem boundary or a block on running `aiand key
  export`; Codex and its tools can still read any credential files they can
  access.
- **Reasoning and tools.** It pins a reasoning level the model publishes, for
  Plan Mode too, and turns off Codex's hosted tools (web search, image
  generation and the like), which ai& does not run.
- **No metrics or analytics to OpenAI.** The profile sets
  `[otel] metrics_exporter = "none"` and `[analytics] enabled = false`. When
  installed Codex is `0.174` or newer (including `0.177+`), aiand also writes
  `[features] statsig_gates = false` to suppress Statsig feature-flag calls; on
  Codex `< 0.174`, which rejects that key, aiand omits it automatically.
- **Your changes survive.** A model or level you pick in Codex's `/model` stays
  across another `on`; pass `--model <id>` to switch. Settings of your own in
  the profile survive `on` and `off`.
- **Conflicts.** `on` refuses a profile that already routes Codex elsewhere;
  `--force` takes it over, and `aiand restore codex --force` brings the old one
  back.

Which Codex versions work with ai&, and what changed between them, is in the
[Codex guide](https://docs.aiand.com/integrations/codex/).

## Pi

```bash
aiand pi                 # open Pi on ai&, wiring it first if needed
aiand pi on              # route Pi through ai&
aiand pi status
aiand pi off
aiand run-agent pi       # or: one Pi session on ai&, no Pi config written
```

`on` writes an `aiand` provider into `~/.pi/agent/models.json` speaking the
gateway's OpenAI-compatible dialect, with every model from the live catalog,
saves the session key in `~/.pi/agent/auth.json` (readable only by you), and
sets `defaultProvider`/`defaultModel` in `~/.pi/agent/settings.json`. Your
other providers and credentials are untouched. A `defaultModel` ai& cannot
serve is set aside until `off`; one it can serve is kept. Pass
`--model <id>` to switch, or `--model native` to leave Pi's own default.

Pi reads project configuration only from the current working directory's
`.pi/`, never from parent directories. That configuration could expose the ai&
session key to repository-controlled code, so `aiand pi on`, bare `aiand pi`,
and `aiand run-agent pi` refuse every `.pi/settings.json` key except
`sessionDir`, malformed or non-object settings, and the presence of
`.pi/extensions`, `.pi/skills`, `.pi/prompts`, `.pi/themes`, `.pi/SYSTEM.md`,
or `.pi/APPEND_SYSTEM.md`. A missing `.pi/`, absent or empty settings, settings
containing only `sessionDir`, and unrelated entries such as `.pi/.gitkeep`
remain allowed. A fresh bare open refuses before snapshotting or writing
persistent Pi config; an already-wired bare open refuses before starting Pi;
and a one-session launch refuses before creating the key-bearing overlay.

Use `aiand pi on --force` only for deliberate permanent wiring when you trust
the project configuration with your ai& session key. That exception does not
apply to bare `aiand pi` or `aiand run-agent pi`: neither session-launch path
has a force or approval bypass.

Persistent `on` wiring and Launcher overlays also register aiand's packaged Pi
extension in `settings.json`'s top-level `extensions` array. Its `tool_call`
handler denies direct Bash tool invocations of `aiand`, `aiand.cmd`, or
`aiand.exe` followed by `key export`, including absolute executable paths and
commands in a shell chain. Other Bash commands and tools remain available.
Persistent wiring preserves your other extensions; `off` removes only the guard
entry aiand added, and an identical entry that predated aiand stays yours.

This direct-command protection is not an OS filesystem or network sandbox and
does not establish a filesystem credential boundary. It does not block indirect
invocation through Node or another interpreter, reads of the key-bearing
`auth.json`, or edits that disable the extension or remove it from settings.

Pi offers each model's published reasoning levels. A level the model does not
publish stays hidden. Pi's own default is medium. When medium is not in the
model's list, Pi moves up to the next level it does publish. On
`google/gemma-4-31b-it` that level is high.

`on` also sets `enableInstallTelemetry: false`, so Pi does not report installs
and upgrades to pi.dev; a value of your own is left as it is, and `off` removes
only the `false` it wrote. `aiand run-agent pi` always writes
`enableInstallTelemetry: false` into its temporary session overlay. It does not
modify `~/.pi/agent/settings.json` or inherit `enableInstallTelemetry` from it.
If `PI_CODING_AGENT_SESSION_DIR` is unset or empty, the launcher reads Pi's user
settings and the project's `.pi/settings.json` to resolve `sessionDir`.

Pi's config root moves wholesale with `PI_CODING_AGENT_DIR`.

## Oh My Pi

```bash
aiand omp                # open Oh My Pi on ai&, wiring it first if needed
aiand omp on             # wire Oh My Pi through ai&
aiand omp status
aiand omp off
aiand run-agent omp      # or: one Oh My Pi session on ai&, no omp config written
```

`on` writes an override-only `aiand` provider block into
`~/.omp/agent/models.yml` (omp already bundles the aiand provider, so only the
gateway URL, your key and the ownership marker are written) and pins
`modelRoles.default` in `~/.omp/agent/config.yml`. Your other providers and
settings are untouched. A `modelRoles.default` ai& cannot serve is set aside
until `off`; one it can serve is kept. Pass `--model <id>` to switch, or
`--model native` to leave omp's own default. `PI_CODING_AGENT_DIR` moves the
config root wholesale; `PI_CONFIG_DIR` renames the `.omp` root.

Both persistent `on` wiring and Launcher overlays prepend
`{match: "aiand key export*", approval: deny}` to `bash.patterns` in
`config.yml`. Putting this direct-command deny first keeps an earlier broad
`allow` from winning Oh My Pi's first-match rule evaluation. Existing bash
patterns retain their relative order, and approval modes and other settings
stay untouched. `off` removes only a deny rule aiand added; a rule that was
already present is left byte-for-byte unchanged.

This is Oh My Pi bash approval policy for direct `aiand key export*` commands,
not an OS filesystem or network sandbox. It does not close `eval`, execution
through another interpreter, or every other route to the key-bearing
`models.yml`, so it is not an OS credential boundary.

One-session launches keep session history in omp's own session dir, including
its XDG location (`$XDG_DATA_HOME/omp/sessions`) when omp was migrated with
`omp config init-xdg`. Session overlays also set `startup.checkUpdate: false`
and disable six unauthenticated third-party startup discovery providers so
launched sessions do not dial external endpoints outside ai&.

## GitHub Copilot CLI

```bash
aiand copilot            # open Copilot CLI on ai&, wiring it first if needed
aiand copilot on         # wire GitHub Copilot CLI through ai&
aiand copilot status
aiand copilot off
aiand run-agent copilot  # or: one Copilot CLI session on ai&, no config written
```

`on` writes an `aiand` provider into `~/.copilot/providers.json` (or
`$COPILOT_HOME/providers.json`) with every model from the live catalog, and
pins the `aiand/<id>` model in `~/.copilot/settings.json`, which a bare
`copilot` launch needs: a BYOK provider has no built-in default. Your other
providers and their rows are untouched, and the provider row holds the session
key itself, so no GitHub sign-in is involved. Pass `--model <id>` to switch
models; `off` hands back the `model` selection it replaced, or drops the key it
added, and leaves a value you changed in between. The key sits in that file
while Copilot is wired, so keep it out of a dotfiles repo. `--model native`
leaves settings.json's model as it is. Each model row lists the reasoning
levels the model publishes (`capabilities.supports.reasoning_effort`), so
Copilot offers exactly those levels; `--reasoning-effort` picks one, and with
none the model runs at its default. Models that take images are marked
`vision`, so Copilot sends them images that tools return.

Both `aiand copilot` and `aiand run-agent copilot` pass
`--deny-tool=shell(aiand key export)` so Copilot CLI denies that direct shell
command. This is launch-only protection: after permanent wiring, a bare
`copilot` invocation is not protected. It is command policy, not an OS
filesystem or network sandbox. It does not prevent indirect invocation, other
programs, or reads of the key-bearing `providers.json`.

## GitHub Copilot app

The desktop app takes the same wiring through its own provider store, and
nothing else. `aiand copilot-app on` writes an `aiand-`-prefixed provider row
and one model row per catalog model into `~/.copilot/data.db` (or
`$COPILOT_HOME/data.db`); the app has to have created that database, so open it
once first.

The app needs a GitHub account with Copilot access, even when every request
goes to ai&: without it, the app stops at "You need an active GitHub Copilot
subscription" and will not start a session. Copilot Free is enough: turn it on
at <https://github.com/settings/copilot>, then reopen the app. `on` and `status`
read the access the app cached for each signed-in account (github.com and
GitHub Enterprise Server) when it last ran, and say when one has none or when
no account is signed in. Copilot Free is not offered on GitHub Enterprise
Server, so an account there without access is told to ask its administrator
for a seat; they never read the app's tokens and make no network
call. The app picks an account for each project, so when only some accounts
lack access, only projects using one of them are affected.

`on` makes the ai& model (the profile default, or `--model <id>`) the one the
app's new sessions start on, by setting the app's selected model in the same
transaction as the provider rows; `status` shows it. Sessions you already have
keep their own model, and you can still pick another provider or model in any
session. `off` puts back the model the app had selected before `on`, unless you
picked another provider's model since, in which case it leaves yours and says
so. An ai& model you picked since cannot stay, since its provider goes with
`off`: `off` replaces it with the earlier pick and says so. When the earlier
pick named a provider the app no longer has, `off` lets the app fall back to
its own default.
`--model native` leaves the app's selection alone. An older app with no
selected-model store starts new sessions on Copilot Fusion (GitHub's own
model): `on` says so, and you pick the ai& model in the app's model menu before
you send.

The app keeps its provider and model pick per session, which makes it the
exception to aiand's chosen-model request guarantee. Requests from a session
you switch to GitHub Copilot or another provider go to that provider and model
rather than ai&, so aiand cannot promise that every desktop-app request,
including auxiliary or background traffic, uses one chosen ai& model.

Quit the app before `on` or `off`, since it rewrites the database as it exits
and would clobber the change; `--force` goes ahead anyway. The app is a GUI, so
there is no `run-agent copilot-app`. Bare `aiand copilot-app` wires the app and
tells you how to open it yourself: aiand cannot launch a GUI app, and anything
after `copilot-app` errors. `aiand restore copilot-app` refuses: `data.db`
also holds the app's own data, so aiand keeps no copy of it, and `on` only
adds rows of its own, so `aiand copilot-app off` is what puts the database
back. A key rotation that happens while the app is open cannot update it;
aiand says so, and the next aiand command you run after quitting the app
updates the key (or run `aiand copilot-app on`).

## Hermes Agent

```bash
aiand hermes             # open Hermes on ai&, wiring it first if needed
aiand hermes on          # route Hermes through ai&
aiand hermes status
aiand hermes off
aiand run-agent hermes   # launch Hermes on ai& for one session, nothing written
```

`on` ships a dedicated `aiand` model provider as a `model-provider` plugin
under `~/.hermes/plugins/model-providers/aiand`, adds a `providers.aiand`
block to `~/.hermes/config.yaml`, and bakes your key into `~/.hermes/.env`
(mode 0600) under a dedicated name. Hermes's file tools already deny reads of
`.env`. The key lives in Hermes's own process after the `.env` load, but the
generated provider keeps it out of terminal and tool child environments: it
declares the var, which mirrors into Hermes's provider env blocklist, so those
children are spawned without it.

Both persistent `on` wiring and Launcher sessions also add the double-quoted
`- "aiand key export*"` item under `approvals.deny`. This blocks direct
`aiand key export*` terminal commands while retaining your existing approval
modes and deny rules. `off` removes the rule only when aiand added it; a rule
you already had stays yours.

This approval rule is command policy, not an OS filesystem sandbox. Hermes's
local terminal backend can still reach `.env` through other programs or
interpreters, so these protections do not prove that a prompt-injected Hermes
session cannot read the key.

- **Reasoning levels.** The generated provider carries each model's published
  levels (`meta/muse-spark-open` offers low, medium, high, and xhigh). A stock install leaves the level
  unset, so no `reasoning_effort` is sent and the gateway's per-model default
  applies; a level you pick is clamped onto the published set.
- **Model.** The top-level model pins from the live catalog. Pass `--model <id>`
  to switch, or `--model native` to leave the model section exactly as it is
  (Hermes needs a default to send, so ai& never deletes one).
- **Your own entries.** Your other providers, plugins, sessions, and edits are
  left alone. Your own `ANTHROPIC_API_KEY`, `ANTHROPIC_BASE_URL` and
  `ANTHROPIC_TOKEN` entries in `~/.hermes/.env` are commented out where they sit
  (`# aiand set aside: …`) and `off` uncomments them.

`off` removes only what aiand wrote. If a config ever ends up in a state you do
not want, `aiand restore hermes --force` puts back the exact files from before
aiand first touched it.

`run-agent` routes one session through a throwaway `HERMES_HOME` overlay
without a prior `on`. Your sessions, skills, memories, logs, and own plugins are
symlinked back so they stay native and resumable, while credentials exist only
inside the overlay and the real `~/.hermes`, including its `config.yaml`, is
never written. The overlay ships the same dedicated `aiand` model provider, and
its `config.yaml` pins the model from the live catalog: use `--model <id>` to
choose (a session launch always names a model, so `--model native` is the usual
catalog error). `--model` or `-m` in the arguments after `--` counts as
`--model`: the session runs on it. `--provider` there is stripped so nothing
can override the injected routing, and the overlay is removed after the
session ends: success, failure, or Ctrl-C.

## Jouzu

```bash
aiand jouzu              # open Jouzu on ai&, wiring it first if needed (also: aiand jz)
aiand jouzu on           # route Jouzu through ai&
aiand jouzu status
aiand jouzu off
```

Jouzu is Shisa AI's terminal coding harness, built on Pi. It keeps Pi's files
in its own config dir, so `on` writes the same `aiand` provider, credential
(readable only by you) and `defaultProvider`/`defaultModel` as `aiand pi on`,
but into Jouzu's `agent` dir: `~/Library/Application Support/Jouzu/agent` on
macOS, `$XDG_CONFIG_HOME/jouzu/agent` (default `~/.config/jouzu/agent`) on
Linux, `%APPDATA%\Jouzu\agent` on Windows, or `$JOUZU_HOME/agent` when
`JOUZU_HOME` is set. Pi's own `~/.pi` is not touched, and your Shisa sign-in and
other providers stay as they are. `off` removes only what aiand wrote, and
`aiand restore jouzu --force` puts back the exact files from before aiand first
touched them.

`on` also registers the same packaged Pi `tool_call` extension in Jouzu's own
`settings.json`, denying the direct `aiand key export*` Bash tool invocations
described above while preserving your other extensions. `off` removes that
entry only when aiand added it; a pre-existing entry remains. As with Pi, this
is not an OS filesystem or network sandbox and establishes no filesystem
credential boundary: indirect invocation through Node or another interpreter,
reads of the key-bearing `auth.json`, and edits that disable the extension are
not blocked.

`on` sets `enableInstallTelemetry: false` in Jouzu's `settings.json` too, as
for Pi.

Jouzu starts on its project default or last-used model before `defaultModel`,
so `aiand jouzu` adds `--provider aiand --model <id>` for that run, unless your
arguments already pick a model, a session or a Jouzu command; `/model` switches
inside the session as usual. `--model native` leaves Jouzu's own choice. The
signed Windows launcher keeps its config elsewhere: set `JOUZU_HOME` to its data
dir before `on`. There is no `run-agent jouzu`, because `JOUZU_HOME` also moves
Jouzu's sessions and state, so a one-session overlay would hide your history.

Jouzu is third-party software that ai& does not control. ai&'s data residency
and retention commitments cover only the data our API receives, not what Jouzu
itself stores, sends or does on your machine.

## Sakana Code

Install the [Sakana Code CLI](https://sakana.ai/code/) on macOS or Linux.
Make sure `sakana` is on your PATH. A personal install in `~/.local/bin`
works. When you launch from home, aiand skips tool directories inside Git
checkouts under your home directory. Sign in to ai&.

```bash
aiand sakana
aiand sakana --model <id>
aiand sakana exec "Explain this project"
aiand sakana resume --last
```

Open `/model` to choose from your organization's tool-calling models.
As with every other agent, models without tool calling are not listed.
For models with reasoning levels, the first option is the published default.
aiand applies your device's `allowedModels` policy to the list at launch and
checks each request against that list. Restart the session to refresh it.
If you see only Sakana's built-in choices, reopen the picker after the list loads.

`aiand sakana` and `aiand run-agent sakana` use a temporary `SAKANA_HOME`.
Your provider and saved model stay unchanged. There is no permanent `on`
setting. Background updates and provider web search are off. Run
`sakana update` separately. Sakana keeps transcripts in the workspace and
session names in its normal index. Resume through aiand with the same
profile or environment key, endpoint, directory and permission flags.
Plain `sakana resume` uses your usual provider.

Keep `sessions.db` and `trusted_repos.json` inside your Sakana home. Links
within that directory work. To move both files elsewhere, set `SAKANA_HOME`
to the directory that holds them. If `skills` links to a shared directory,
aiand copies each `<name>/SKILL.md` into the session. It skips nested links
and other files. Changes to the copies last only until you exit.

For an external editor, use a program name or an absolute path with simple
flags, such as `code --wait`. aiand ignores editor commands that refer to
project tools, relative paths or shell expressions.

Use `aiand sakana -- --help` or `aiand sakana -- --version` for Sakana's
own help or version without signing in. Keep `SAKANA_HOME`, its session files,
its `skills` directory and your temporary directory outside Git repositories.
This includes the targets of symbolic links. For a custom temporary directory,
use its real path. If the path goes through a custom link, aiand uses the
system temporary directory for the session. If a new home would
be created inside a repository, Sakana uses temporary storage and forgets
session names and project trust on exit. An existing home inside a repository
blocks launch. The session omits tool and middleware manifest lists.
Your original `config.toml` stays unchanged.

After `aiand login`, run `aiand sakana` directly. You can also set
`AIAND_API_KEY`. Your ai& key stays in aiand. Sakana connects to aiand on
`127.0.0.1` with a temporary token. Helpers such as Git and editors can inherit
that token and use the session while it is open. When Sakana exits, aiand
closes the connection and the token stops working. Each request, including
images, can be up to 64 MiB.

Use only tools and projects you trust. Sakana's `exec` and `-p` skip the
interactive project trust prompt. On macOS, Sakana's `/login` and `/logout`
change your usual Keychain entry.
