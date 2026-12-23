# Commands and output

**English** | [日本語](commands.ja.md)

## Commands

| Command | What it does |
| --- | --- |
| `aiand login` / `logout` | Start or end this machine's session |
| `aiand logout --all` | Remove every ai& key and setting from this machine |
| `aiand whoami` | Identity, organization, and key expiry |
| `aiand status` | Sign-in state, key storage, and each agent's wiring and compliance (`verified` / `needs sync`) |
| `aiand sync` | Audit wired coding agents against org/managed policy and reconcile drifted slots |
| `aiand code` | Open the terminal OpenCode on ai&, setting it up first if needed (the setup also covers OpenCode Desktop) |
| `aiand <agent>` | Open a coding agent on ai& the same way |
| `aiand <agent> on\|off\|status` | Wire, unwire, or inspect per-slot compliance (`✓ allowed` / `✗ blocked`) |
| `aiand init` | Detect installed agents and wire them in one go |
| `aiand run-agent <agent>` | Run an agent on ai& for one session only |
| `aiand restore <agent> --force` | Put an agent's config back as it was before aiand (not the GitHub Copilot app; use `aiand copilot-app off`) |
| `aiand run <prompt>` | One prompt, streamed to stdout |
| `aiand chat` | Interactive conversation |
| `aiand models` | The model catalog, with prices in your billing currency |
| `aiand logs` | Recent requests, with `--follow` |
| `aiand usage` | Requests and tokens, compared with the previous period |
| `aiand orgs` | Organizations you belong to |
| `aiand config` | Profiles and defaults |
| `aiand key export` | Print the active key, for piping into another tool |

Most commands take `--json`, and every command takes `--help`.

### Command and agent name contract

The canonical registry names and aliases below are stable until 2.0. New commands,
agents, and aliases may be added, but an existing canonical name or alias may not be
removed, renamed, or moved to another owner without a new major version. This promise
covers only these names and aliases. Flags have the separate flag contract below;
positional syntax, output formats, and JSON shapes are not covered by this name contract.
Descriptions are documentation, not contract keys. The `Name` column omits
the `aiand` prefix. The unlisted `banner` dispatch word is not a registered command or
agent and is not part of this contract.

| Kind | Name | Aliases | Description |
| --- | --- | --- | --- |
| command | `login` | - | Sign in with a browser approval |
| command | `logout` | - | End this machine's session |
| command | `whoami` | - | Show the signed-in identity |
| command | `run` | `ask` | Send one prompt and print the answer |
| command | `chat` | - | Interactive conversation |
| command | `models` | `ls-models` | List the model catalog |
| command | `logs` | - | Show recent inference requests |
| command | `usage` | `analytics` | Show request and token usage |
| command | `orgs` | - | List your organizations |
| command | `config` | - | Inspect and change stored settings |
| command | `init` | - | Detect agents and wire them to ai& |
| command | `restore` | - | Restore a pre-aiand config snapshot |
| command | `status` | - | Show auth and agent wiring |
| command | `sync` | - | Reconcile wired agents with allowed models |
| command | `run-agent` | - | Run a coding agent on ai& for one session |
| command | `key` | - | Print the active session key |
| agent | `opencode` | `code` | OpenCode coding agent |
| agent | `claude` | `claude-code` | Claude Code coding agent |
| agent | `codex` | - | Codex coding agent |
| agent | `pi` | - | Pi coding agent |
| agent | `omp` | `oh-my-pi` | oh-my-pi coding agent |
| agent | `copilot` | - | GitHub Copilot coding agent |
| agent | `copilot-app` | - | GitHub Copilot desktop app |
| agent | `hermes` | `hermes-agent` | Hermes coding agent |
| agent | `jouzu` | `jz` | Jouzu coding agent |
| agent | `sakana` | - | Open one Sakana Code session |

### Flag contract

The documented flags below are stable until 2.0. New flags and help owners may be added,
but removing a listed flag, moving it to another owner, changing its long spelling or
short alias, or changing whether it takes a value requires a new major version.
Descriptions are documentation, not contract keys. Command and agent aliases share their
canonical owner's rows. Parser-accepted flags omitted from this table are experimental
and are not yet covered by the 1.0 stability promise.

| Owner | Long flag | Short flag | Takes value | Description |
| --- | --- | --- | --- | --- |
| top-level | `--profile` | - | yes | Use a stored profile |
| top-level | `--base-url` | - | yes | Use a different API endpoint |
| top-level | `--lang` | - | yes | Set display language (`en` or `ja`) |
| top-level | `--json` | - | no | Produce machine-readable output |
| top-level | `--help` | `-h` | no | Show help |
| top-level | `--version` | `-v` | no | Print the version |
| command:login | `--base-url` | - | yes | Use a different API endpoint |
| command:login | `--profile` | - | yes | Use a stored profile |
| command:login | `--force` | - | no | Sign in again even if a session exists |
| command:login | `--keep-remote` | - | no | Keep the remote key valid |
| command:login | `--paste` | - | no | Paste an existing API key |
| command:login | `--with-token` | - | no | Read an existing API key from stdin |
| command:logout | `--profile` | - | yes | Use a stored profile |
| command:logout | `--keep-remote` | - | no | Keep the remote key valid |
| command:logout | `--revoke` | - | no | Revoke the remote key without asking |
| command:logout | `--all` | - | no | Log out every profile and agent and remove local data |
| command:logout | `--force` | - | no | Skip confirmation when using --all |
| command:whoami | `--json` | - | no | Produce machine-readable output |
| command:whoami | `--local` | - | no | Read the cached identity without calling the API |
| command:whoami | `--profile` | - | yes | Use a stored profile |
| command:run | `--model` | `-m` | yes | Select the model |
| command:run | `--system` | - | yes | Set the system prompt |
| command:run | `--max-tokens` | - | yes | Set the maximum output tokens |
| command:run | `--temperature` | - | yes | Set the sampling temperature |
| command:run | `--top-p` | - | yes | Set nucleus sampling |
| command:run | `--reasoning-effort` | - | yes | Set the published reasoning effort |
| command:run | `--stop` | - | yes | Add a stop sequence (repeatable) |
| command:run | `--show-reasoning` | - | no | Show reasoning tokens |
| command:run | `--no-stream` | - | no | Wait for the whole response |
| command:run | `--json` | - | no | Produce machine-readable output |
| command:run | `--quiet` | `-q` | no | Suppress the stats footer |
| command:chat | `--model` | `-m` | yes | Select the model |
| command:chat | `--system` | - | yes | Set the system prompt |
| command:chat | `--max-tokens` | - | yes | Set the maximum output tokens |
| command:chat | `--temperature` | - | yes | Set the sampling temperature |
| command:chat | `--reasoning-effort` | - | yes | Set the published reasoning effort |
| command:chat | `--show-reasoning` | - | no | Show reasoning tokens |
| command:models | `--search` | - | yes | Match model id, name, or provider |
| command:models | `--capability` | - | yes | Filter by capability (repeatable) |
| command:models | `--sort` | - | yes | Select the model sort field |
| command:models | `--long` | - | no | Include model descriptions |
| command:models | `--json` | - | no | Produce machine-readable output |
| command:logs | `--range` | - | yes | Select the time window |
| command:logs | `--errors` | - | no | Show only non-2xx requests |
| command:logs | `--limit` | - | yes | Set the number of rows to fetch |
| command:logs | `--follow` | - | no | Poll for new requests until interrupted |
| command:logs | `--interval` | - | yes | Set the polling interval in seconds |
| command:logs | `--json` | - | no | Produce machine-readable output |
| command:usage | `--range` | - | yes | Select the time window |
| command:usage | `--metrics` | - | no | Show the full usage metric breakdown |
| command:usage | `--json` | - | no | Produce machine-readable output |
| command:orgs | `--json` | - | no | Produce machine-readable output |
| command:config | `--profile` | - | yes | Use a stored profile |
| command:config | `--base-url` | - | yes | Use a different API endpoint |
| command:config | `--json` | - | no | Produce machine-readable output |
| command:config | `--help` | `-h` | no | Show help |
| command:init | `--all` | - | no | Wire every detected agent |
| command:init | `--off` | - | no | Turn agents off instead of on |
| command:init | `--force` | - | no | Proceed despite the applicable guard |
| command:init | `--json` | - | no | Produce machine-readable output |
| command:init | `--profile` | - | yes | Use a stored profile |
| command:restore | `--force` | - | no | Confirm the restore |
| command:restore | `--json` | - | no | Produce machine-readable output |
| command:restore | `--help` | `-h` | no | Show help |
| command:status | `--json` | - | no | Produce machine-readable output |
| command:status | `--local` | - | no | Read the cached identity without calling the API |
| command:status | `--verbose` | - | no | Show full compliance and slot breakdown for wired agents |
| command:status | `--quiet` | `-q` | no | Minimal notices |
| command:status | `--profile` | - | yes | Use a stored profile |
| command:status | `--help` | `-h` | no | Show help |
| command:sync | `--model` | - | yes | Pin an allowed model across synced agents |
| command:sync | `--yes` | - | no | Apply recommended replacements without prompting |
| command:sync | `--dry-run` | - | no | Preview planned changes without writing |
| command:sync | `--check` | - | no | Exit non-zero if any wired agent is drifted |
| command:sync | `--force` | - | no | Proceed despite the applicable guard |
| command:sync | `--verbose` | - | no | Show every slot, config path, and pruned picker model |
| command:sync | `--quiet` | `-q` | no | Minimal notices |
| command:sync | `--json` | - | no | Produce machine-readable output |
| command:sync | `--profile` | - | yes | Use a stored profile |
| command:sync | `--base-url` | - | yes | Use a different API endpoint |
| command:sync | `--help` | `-h` | no | Show help |
| command:run-agent | `--model` | - | yes | Select the model |
| command:run-agent | `--fast-model` | - | yes | Select a separate background-call model |
| command:run-agent | `--profile` | - | yes | Use a stored profile |
| command:run-agent | `--base-url` | - | yes | Use a different API endpoint |
| command:run-agent | `--help` | `-h` | no | Show help |
| command:key | `--profile` | - | yes | Use a stored profile |
| command:key | `--base-url` | - | yes | Use a different API endpoint |
| command:key | `--for` | - | yes | Select the API origin that will receive the key |
| command:key | `--help` | `-h` | no | Show help |
| agent:opencode | `--model` | - | yes | Select the model |
| agent:opencode | `--force` | - | no | Proceed despite the applicable guard |
| agent:opencode | `--json` | - | no | Produce machine-readable output |
| agent:opencode | `--profile` | - | yes | Use a stored profile |
| agent:opencode | `--base-url` | - | yes | Use a different API endpoint |
| agent:opencode | `--help` | `-h` | no | Show help |
| agent:claude | `--model` | - | yes | Select the model |
| agent:claude | `--fast-model` | - | yes | Select a separate background-call model |
| agent:claude | `--force` | - | no | Proceed despite the applicable guard |
| agent:claude | `--json` | - | no | Produce machine-readable output |
| agent:claude | `--profile` | - | yes | Use a stored profile |
| agent:claude | `--base-url` | - | yes | Use a different API endpoint |
| agent:claude | `--help` | `-h` | no | Show help |
| agent:codex | `--model` | - | yes | Select the model |
| agent:codex | `--force` | - | no | Proceed despite the applicable guard |
| agent:codex | `--json` | - | no | Produce machine-readable output |
| agent:codex | `--profile` | - | yes | Use a stored profile |
| agent:codex | `--base-url` | - | yes | Use a different API endpoint |
| agent:codex | `--help` | `-h` | no | Show help |
| agent:pi | `--model` | - | yes | Select the model |
| agent:pi | `--force` | - | no | Proceed despite the applicable guard |
| agent:pi | `--json` | - | no | Produce machine-readable output |
| agent:pi | `--profile` | - | yes | Use a stored profile |
| agent:pi | `--base-url` | - | yes | Use a different API endpoint |
| agent:pi | `--help` | `-h` | no | Show help |
| agent:omp | `--model` | - | yes | Select the model |
| agent:omp | `--force` | - | no | Proceed despite the applicable guard |
| agent:omp | `--json` | - | no | Produce machine-readable output |
| agent:omp | `--profile` | - | yes | Use a stored profile |
| agent:omp | `--base-url` | - | yes | Use a different API endpoint |
| agent:omp | `--help` | `-h` | no | Show help |
| agent:copilot | `--model` | - | yes | Select the model |
| agent:copilot | `--force` | - | no | Proceed despite the applicable guard |
| agent:copilot | `--json` | - | no | Produce machine-readable output |
| agent:copilot | `--profile` | - | yes | Use a stored profile |
| agent:copilot | `--base-url` | - | yes | Use a different API endpoint |
| agent:copilot | `--help` | `-h` | no | Show help |
| agent:copilot-app | `--model` | - | yes | Select the model |
| agent:copilot-app | `--force` | - | no | Proceed despite the applicable guard |
| agent:copilot-app | `--json` | - | no | Produce machine-readable output |
| agent:copilot-app | `--profile` | - | yes | Use a stored profile |
| agent:copilot-app | `--base-url` | - | yes | Use a different API endpoint |
| agent:copilot-app | `--help` | `-h` | no | Show help |
| agent:hermes | `--model` | - | yes | Select the model |
| agent:hermes | `--force` | - | no | Proceed despite the applicable guard |
| agent:hermes | `--json` | - | no | Produce machine-readable output |
| agent:hermes | `--profile` | - | yes | Use a stored profile |
| agent:hermes | `--base-url` | - | yes | Use a different API endpoint |
| agent:hermes | `--help` | `-h` | no | Show help |
| agent:jouzu | `--model` | - | yes | Select the model |
| agent:jouzu | `--force` | - | no | Proceed despite the applicable guard |
| agent:jouzu | `--json` | - | no | Produce machine-readable output |
| agent:jouzu | `--profile` | - | yes | Use a stored profile |
| agent:jouzu | `--base-url` | - | yes | Use a different API endpoint |
| agent:jouzu | `--help` | `-h` | no | Show help |
| agent:sakana | `--model` | - | yes | Select the model |
| agent:sakana | `--json` | - | no | Produce machine-readable output |
| agent:sakana | `--profile` | - | yes | Use a stored profile |
| agent:sakana | `--base-url` | - | yes | Use a different API endpoint |
| agent:sakana | `--help` | `-h` | no | Show help |
| agent:opencode | `--verbose` | - | no | Show full compliance and slot details |
| agent:opencode | `--quiet` | `-q` | no | Minimal notices |
| agent:claude | `--verbose` | - | no | Show full compliance and slot details |
| agent:claude | `--quiet` | `-q` | no | Minimal notices |
| agent:codex | `--verbose` | - | no | Show full compliance and slot details |
| agent:codex | `--quiet` | `-q` | no | Minimal notices |
| agent:pi | `--verbose` | - | no | Show full compliance and slot details |
| agent:pi | `--quiet` | `-q` | no | Minimal notices |
| agent:omp | `--verbose` | - | no | Show full compliance and slot details |
| agent:omp | `--quiet` | `-q` | no | Minimal notices |
| agent:copilot | `--verbose` | - | no | Show full compliance and slot details |
| agent:copilot | `--quiet` | `-q` | no | Minimal notices |
| agent:copilot-app | `--verbose` | - | no | Show full compliance and slot details |
| agent:copilot-app | `--quiet` | `-q` | no | Minimal notices |
| agent:hermes | `--verbose` | - | no | Show full compliance and slot details |
| agent:hermes | `--quiet` | `-q` | no | Minimal notices |
| agent:jouzu | `--verbose` | - | no | Show full compliance and slot details |
| agent:jouzu | `--quiet` | `-q` | no | Minimal notices |

### Running prompts

```bash
aiand run "why is the sky blue?"
cat main.ts | aiand run "review this file"
git diff | aiand run "Review this diff. Be ruthless."
aiand run -m amazon-fmr/ergo --system "be terse" "summarize CAP theorem"
aiand run --no-stream --json "hello" | jq .usage
```

Piped input is added to the prompt. The answer goes to stdout and everything
else to stderr, so `aiand run … > out.md` saves just the answer.

On a terminal, `aiand run` and `aiand chat` strip escape and control sequences
from what the model writes, so a reply cannot set your clipboard, retitle the
window, plant a disguised link, or move the cursor to overwrite earlier lines.
A bare carriage return prints as a new line. Piped or redirected output is not
filtered: `aiand run … > out.md` gets the model's raw text, byte for byte.

After each answer, a dim footer shows the model, tokens, cost, time, and request
ID (`-q` hides it). Streaming runs also show cost and timing when the gateway's
`metrics` event arrives within 250 ms after `[DONE]`; `--no-stream` reads the
equivalent response headers. Unavailable values are omitted:

```
amazon-fmr/ergo  ·  9 in / 21 out  ·  0.00001530 USD  ·  181ms  ·  919a9aa4…
```

Without `-m`, aiand uses your profile's model, or the recommended default from
the catalog. `-m auto` lets ai& pick per request, where your account supports
it. Set a default with `aiand config set model <id>`.

If a reasoning model spends its whole budget thinking, aiand tells you so and
suggests raising `--max-tokens`, rather than printing a blank line.

### Logs and usage

```bash
aiand logs --range 1h --errors     # only failed requests
aiand logs --follow                # tail new requests
aiand usage --range 30days
aiand usage --metrics              # full breakdown
```

Both cover your whole organization, not just this machine.

### JSON output contract

The required fields listed below, the literal schema version, and the field types
and meanings are stable until 2.0. New fields may be added to a listed document,
and consumers must ignore fields they do not know. Removing or renaming a
required field, changing the literal version, or changing a listed field's type
or meaning requires a new major version.

An `object` field is a non-null, non-array JSON object; a `nullable object`
field is either such an object or `null`. An `array` field is a JSON array. A
field such as `profiles[].name` applies to every element of the
`profiles` array: each element must be an object that owns a `name` field of the
stated type. A `number` field is a JSON number. A
`nullable string` field is either a JSON string or `null`; a `nullable number`
field is either a JSON number or `null`; and a `nullable array` field is either
a JSON array or `null`. An `optional string`, `optional array`,
`optional boolean`, or `optional number` path may be absent, but is non-nullable
and must have its stated type whenever present. For an optional array-element
path such as `warnings[]`, a present parent must be
an array and every element must have the stated type; in particular, a present
`warnings` array must contain only strings.

For `usage --json`, gateway summary data stays at the top level beside the
CLI-owned `version`. `usage --metrics --json` always uses the versioned
`{ "version": 1, "metrics": [...] }` envelope, including `metrics: []` when
there are no metrics. Unlisted additive fields in either gateway analytics
payload are preserved, but remain experimental and outside the 1.0 stability
promise.

| Invocation | Field | Type | Description |
| --- | --- | --- | --- |
| `config --json` | `version` | `1` | The JSON-schema version |
| `config --json` | `name` | `string` | The selected profile name |
| `config --json` | `apiUrl` | `string` | The resolved API base URL |
| `config --json` | `authUrl` | `string` | The resolved authentication base URL |
| `config --json` | `model` | `nullable string` | The configured default model, or `null` when no default model is configured and catalog selection remains in effect |
| `config --json` | `signed_in` | `boolean` | Whether the selected profile has a loadable credential |
| `config --json` | `config_path` | `string` | The selected config file path, ending in `config.json` |
| `config path --json` | `version` | `1` | The JSON-schema version |
| `config path --json` | `config` | `string` | The selected config file path, ending in `config.json` |
| `config path --json` | `credentials` | `string` | The selected credential-metadata file path, ending in `credentials.json` |
| `config set model picked-model --json` | `version` | `1` | The JSON-schema version |
| `config set model picked-model --json` | `profile` | `string` | The profile that received the setting |
| `config set model picked-model --json` | `key` | `string` | The setting key that was changed |
| `config set model picked-model --json` | `value` | `string` | The new setting value |
| `config set api-url https://api.example.com --json` | `version` | `1` | The JSON-schema version |
| `config set api-url https://api.example.com --json` | `profile` | `string` | The profile that received the setting |
| `config set api-url https://api.example.com --json` | `key` | `string` | The setting key that was changed |
| `config set api-url https://api.example.com --json` | `value` | `string` | The new setting value |
| `config set auth-url https://auth.example.com --json` | `version` | `1` | The JSON-schema version |
| `config set auth-url https://auth.example.com --json` | `profile` | `string` | The profile that received the setting |
| `config set auth-url https://auth.example.com --json` | `key` | `string` | The setting key that was changed |
| `config set auth-url https://auth.example.com --json` | `value` | `string` | The new setting value |
| `config use work --json` | `version` | `1` | The JSON-schema version |
| `config use work --json` | `profile` | `string` | The newly selected default profile |
| `config profiles --json` | `version` | `1` | The JSON-schema version |
| `config profiles --json` | `profiles` | `array` | The discovered profiles in stored config order |
| `config profiles --json` | `profiles[].name` | `string` | The profile name |
| `config profiles --json` | `profiles[].active` | `boolean` | Whether the profile is the selected default |
| `config profiles --json` | `profiles[].signed_in` | `boolean` | Whether the profile has a loadable credential |
| `usage --json` | `version` | `1` | The CLI-owned top-level JSON-schema version |
| `usage --json` | `current.requests` | `number` | The request count in the current window |
| `usage --json` | `current.input_tokens` | `number` | The input token count in the current window |
| `usage --json` | `current.output_tokens` | `number` | The output token count in the current window |
| `usage --json` | `previous.requests` | `number` | The request count in the previous comparison window |
| `usage --json` | `previous.input_tokens` | `number` | The input token count in the previous comparison window |
| `usage --json` | `previous.output_tokens` | `number` | The output token count in the previous comparison window |
| `usage --json` | `timeseries` | `array` | The token-usage time series |
| `usage --json` | `timeseries[].timestamp` | `string` | The time-series bucket timestamp |
| `usage --json` | `timeseries[].tokens` | `number` | The total tokens in the time-series bucket |
| `usage --metrics --json` | `version` | `1` | The CLI-owned top-level JSON-schema version |
| `usage --metrics --json` | `metrics` | `array` | The gateway metric entries, or an empty array when none are returned |
| `usage --metrics --json` | `metrics[].metric_name` | `string` | The gateway metric identifier |
| `usage --metrics --json` | `metrics[].unit` | `string` | The metric unit |
| `usage --metrics --json` | `metrics[].aggregation` | `string` | The metric aggregation method |
| `usage --metrics --json` | `metrics[].timeseries` | `array` | The metric time series |
| `usage --metrics --json` | `metrics[].timeseries[].timestamp` | `string` | The metric time-series bucket timestamp |
| `usage --metrics --json` | `metrics[].timeseries[].value` | `number` | The metric value in the time-series bucket |
| `usage --metrics --json` | `metrics[].summary` | `array` | The metric display summaries |
| `usage --metrics --json` | `metrics[].summary[].display_name` | `string` | The metric summary display name |
| `usage --metrics --json` | `metrics[].summary[].value` | `number` | The summarized metric value |
| `usage --metrics --json` | `metrics[].info` | `nullable string` | Additional gateway-provided metric information, or `null` |
| `models --json` | `version` | `1` | The JSON-schema version |
| `models --json` | `models` | `array` | The filtered catalog entries in requested sort order |
| `models --json` | `models[].id` | `string` | The model identifier |
| `models --json` | `models[].name` | `string` | The model display name |
| `models --json` | `models[].object` | `string` | The catalog object type |
| `models --json` | `models[].created` | `number` | The gateway-provided creation timestamp |
| `models --json` | `models[].owned_by` | `string` | The model owner |
| `models --json` | `models[].provider` | `string` | The model provider |
| `models --json` | `models[].context_window` | `number` | The context-window size in tokens |
| `models --json` | `models[].max_output_tokens` | `nullable number` | The maximum output tokens, or `null` when unspecified |
| `models --json` | `models[].capabilities` | `array` | The model capability tags |
| `models --json` | `models[].reasoning_efforts` | `nullable array` | The supported reasoning efforts, or `null` |
| `models --json` | `models[].reasoning_effort_default` | `nullable string` | The default reasoning effort, or `null` |
| `models --json` | `models[].description` | `nullable string` | The model description, or `null` |
| `models --json` | `models[].currency` | `string` | The billing currency for the prices |
| `models --json` | `models[].input_per_1m` | `string` | The input price per one million tokens |
| `models --json` | `models[].output_per_1m` | `string` | The output price per one million tokens |
| `models --json` | `models[].cached_input_per_1m` | `nullable string` | The cached-input price per one million tokens, or `null` |
| `logs --json` | `version` | `1` | The CLI-owned top-level JSON-schema version |
| `logs --json` | `logs` | `array` | The log entries in request order |
| `logs --json` | `logs[].id` | `string` | The request log identifier |
| `logs --json` | `logs[].model` | `string` | The model that served the request |
| `logs --json` | `logs[].api_key` | `string` | The API key identifier reported by the gateway |
| `logs --json` | `logs[].status_code` | `number` | The HTTP response status code |
| `logs --json` | `logs[].ttft_ms` | `nullable number` | The time to first token in milliseconds, or `null` |
| `logs --json` | `logs[].latency_ms` | `nullable number` | The request latency in milliseconds, or `null` |
| `logs --json` | `logs[].input_tokens` | `nullable number` | The input token count, or `null` |
| `logs --json` | `logs[].output_tokens` | `nullable number` | The output token count, or `null` |
| `logs --json` | `logs[].cached_tokens` | `nullable number` | The cached input token count, or `null` |
| `logs --json` | `logs[].cost` | `nullable string` | The request cost, or `null` |
| `logs --json` | `logs[].currency` | `nullable string` | The cost currency, or `null` |
| `logs --json` | `logs[].created_at` | `string` | The request creation timestamp |
| `logs --follow --json` | `version` | `1` | The CLI-owned top-level JSON-schema version of each NDJSON record |
| `logs --follow --json` | `id` | `string` | The request log identifier |
| `logs --follow --json` | `model` | `string` | The model that served the request |
| `logs --follow --json` | `api_key` | `string` | The API key identifier reported by the gateway |
| `logs --follow --json` | `status_code` | `number` | The HTTP response status code |
| `logs --follow --json` | `ttft_ms` | `nullable number` | The time to first token in milliseconds, or `null` |
| `logs --follow --json` | `latency_ms` | `nullable number` | The request latency in milliseconds, or `null` |
| `logs --follow --json` | `input_tokens` | `nullable number` | The input token count, or `null` |
| `logs --follow --json` | `output_tokens` | `nullable number` | The output token count, or `null` |
| `logs --follow --json` | `cached_tokens` | `nullable number` | The cached input token count, or `null` |
| `logs --follow --json` | `cost` | `nullable string` | The request cost, or `null` |
| `logs --follow --json` | `currency` | `nullable string` | The cost currency, or `null` |
| `logs --follow --json` | `created_at` | `string` | The request creation timestamp |
| `run --json` | `version` | `1` | The CLI-owned top-level JSON-schema version |
| `run --json` | `id` | `string` | The completion identifier |
| `run --json` | `object` | `string` | The completion object type |
| `run --json` | `created` | `number` | The completion creation timestamp |
| `run --json` | `model` | `string` | The model that produced the completion |
| `run --json` | `choices` | `array` | The completion choices |
| `run --json` | `choices[].index` | `number` | The choice index |
| `run --json` | `choices[].message.role` | `string` | The message role |
| `run --json` | `choices[].message.content` | `string` | The answer text |
| `run --json` | `choices[].message.reasoning_content` | `string` | The reasoning text when reasoning is present |
| `run --json` | `choices[].finish_reason` | `string` | The reason the choice finished |
| `run --json` | `usage.prompt_tokens` | `number` | The number of prompt tokens |
| `run --json` | `usage.completion_tokens` | `number` | The number of completion tokens |
| `run --json` | `usage.total_tokens` | `number` | The total number of tokens |
| `run --json` | `usage.prompt_tokens_details.cached_tokens` | `number` | The number of cached prompt tokens |
| `run --json` | `cost` | `number` | The completion cost when metrics are available |
| `run --json` | `currency` | `string` | The cost currency when metrics are available |
| `run --json` | `inference_ms` | `number` | The inference time in milliseconds when metrics are available |
| `run --no-stream --json` | `version` | `1` | The CLI-owned top-level JSON-schema version |
| `run --no-stream --json` | `id` | `string` | The completion identifier |
| `run --no-stream --json` | `object` | `string` | The completion object type |
| `run --no-stream --json` | `created` | `number` | The completion creation timestamp |
| `run --no-stream --json` | `model` | `string` | The model that produced the completion |
| `run --no-stream --json` | `choices` | `array` | The completion choices |
| `run --no-stream --json` | `choices[].index` | `number` | The choice index |
| `run --no-stream --json` | `choices[].message.role` | `string` | The message role |
| `run --no-stream --json` | `choices[].message.content` | `string` | The answer text |
| `run --no-stream --json` | `choices[].message.reasoning_content` | `string` | The reasoning text when reasoning is present |
| `run --no-stream --json` | `choices[].finish_reason` | `string` | The reason the choice finished |
| `run --no-stream --json` | `usage.prompt_tokens` | `number` | The number of prompt tokens |
| `run --no-stream --json` | `usage.completion_tokens` | `number` | The number of completion tokens |
| `run --no-stream --json` | `usage.total_tokens` | `number` | The total number of tokens |
| `run --no-stream --json` | `usage.prompt_tokens_details.cached_tokens` | `number` | The number of cached prompt tokens |
| `run --no-stream --json` | `cost` | `number` | The completion cost when metrics are available |
| `run --no-stream --json` | `currency` | `string` | The cost currency when metrics are available |
| `run --no-stream --json` | `inference_ms` | `number` | The inference time in milliseconds when metrics are available |
| `whoami --json` | `version` | `1` | The CLI-owned JSON-schema version of a successful gateway-verified identity report |
| `whoami --json` | `profile` | `string` | The selected profile name |
| `whoami --json` | `api_url` | `string` | The resolved API base URL |
| `whoami --json` | `auth_url` | `string` | The resolved authentication base URL |
| `whoami --json` | `user` | `nullable object` | The gateway-verified user, or `null` when unavailable |
| `whoami --json` | `user.id` | `string` | The user identifier when `user` is non-null |
| `whoami --json` | `user.email` | `string` | The user's email address when `user` is non-null |
| `whoami --json` | `org` | `nullable object` | The selected organization, or `null` when unavailable |
| `whoami --json` | `org.id` | `string` | The selected organization identifier when `org` is non-null |
| `whoami --json` | `org.name` | `string` | The selected organization name when `org` is non-null |
| `whoami --json` | `organizations` | `array` | The gateway-reported organizations, which may be empty |
| `whoami --json` | `organizations[].id` | `string` | The organization identifier for each entry |
| `whoami --json` | `organizations[].name` | `string` | The organization name for each entry |
| `whoami --json` | `key` | `string` | The masked session key, never the unmasked credential |
| `whoami --json` | `key_expires_at` | `nullable string` | The stored key expiry as an ISO 8601 timestamp, or `null` when unavailable |
| `whoami --json` | `source` | `string` | The session key source: `AIAND_API_KEY`, `pasted-key`, or `device-login` |
| `whoami --json` | `storage` | `nullable string` | The key-storage tier id, or `null` when unavailable |
| `whoami --local --json` | `version` | `1` | The CLI-owned JSON-schema version of a successful cached identity report |
| `whoami --local --json` | `profile` | `string` | The selected profile name |
| `whoami --local --json` | `api_url` | `string` | The resolved API base URL |
| `whoami --local --json` | `auth_url` | `string` | The resolved authentication base URL |
| `whoami --local --json` | `user` | `nullable object` | The cached user, or `null` when unavailable |
| `whoami --local --json` | `user.id` | `string` | The cached user identifier when `user` is non-null |
| `whoami --local --json` | `user.email` | `string` | The cached user's email address when `user` is non-null |
| `whoami --local --json` | `org` | `nullable object` | The cached organization, or `null` when unavailable |
| `whoami --local --json` | `org.id` | `string` | The cached organization identifier when `org` is non-null |
| `whoami --local --json` | `org.name` | `string` | The cached organization name when `org` is non-null |
| `whoami --local --json` | `organizations` | `array` | The cached organization, if any, as a zero-or-one-entry array |
| `whoami --local --json` | `organizations[].id` | `string` | The cached organization identifier for each entry |
| `whoami --local --json` | `organizations[].name` | `string` | The cached organization name for each entry |
| `whoami --local --json` | `key` | `string` | The masked session key, never the unmasked credential |
| `whoami --local --json` | `key_expires_at` | `nullable string` | The cached key expiry as an ISO 8601 timestamp, or `null` when unavailable |
| `whoami --local --json` | `source` | `string` | The session key source: `AIAND_API_KEY`, `pasted-key`, or `device-login` |
| `whoami --local --json` | `storage` | `nullable string` | The cached key-storage tier id, or `null` when unavailable |
| `login --json` | `version` | `1` | The JSON-schema version of a no-op login report |
| `login --json` | `profile` | `string` | The selected profile name |
| `login --json` | `source` | `string` | `AIAND_API_KEY`, `pasted-key`, or `device-login`, identifying the retained session's source |
| `login --force --json` | `version` | `1` | The JSON-schema version of a successful browser/device sign-in report |
| `login --force --json` | `profile` | `string` | The selected profile name |
| `login --force --json` | `user` | `object` | The signed-in user |
| `login --force --json` | `user.id` | `string` | The signed-in user identifier |
| `login --force --json` | `user.email` | `string` | The signed-in user's email address |
| `login --force --json` | `org` | `nullable object` | The minted key's organization, or `null` when none is reported |
| `login --force --json` | `org.id` | `string` | The minted key's organization identifier when `org` is non-null |
| `login --force --json` | `org.name` | `string` | The minted key's organization name when `org` is non-null |
| `login --force --json` | `key` | `string` | The masked minted key, never the unmasked credential |
| `login --with-token --json` | `version` | `1` | The JSON-schema version of a successful pasted-key sign-in report |
| `login --with-token --json` | `profile` | `string` | The selected profile name |
| `login --with-token --json` | `source` | `string` | Always `pasted-key` for this report |
| `login --with-token --json` | `storage` | `string` | The storage-tier id holding the pasted key |
| `logout --profile default --json` | `version` | `1` | The CLI-owned JSON-schema version of a successful single-profile logout report |
| `logout --profile default --json` | `profile` | `string` | The selected profile name |
| `logout --profile default --json` | `revoked` | `boolean` | Whether the issuer confirmed revocation of the profile's minted key, rather than only local credential removal |
| `logout --profile default --json` | `source` | `string` | The removed credential's source: `device-login` for a browser/device-minted key or `pasted-key` for a pasted key |
| `logout --json` | `version` | `1` | The CLI-owned JSON-schema version of a signed-out single-profile logout report |
| `logout --json` | `profile` | `string` | The selected profile name |
| `logout --json` | `revoked` | `boolean` | Always `false`: the issuer did not confirm a revocation in this signed-out report |
| `logout --json` | `signed_in` | `boolean` | Always `false`: the selected profile has no stored sign-in, even if an environment key still supplies a session |
| `logout --json` | `note` | `optional string` | Present only while a nonblank `AIAND_API_KEY` is present, with the exact value `AIAND_API_KEY still applies until unset`; omitted otherwise |
| `logout --all --force --json` | `version` | `1` | The CLI-owned JSON-schema version of every complete or partial all-profile logout report |
| `logout --all --force --json` | `complete` | `boolean` | Whether aggregate cleanup completed fully, rather than whether revocation alone succeeded |
| `logout --all --force --json` | `profiles` | `array` | The per-profile sign-in and revocation outcomes used by installers to identify unrevoked keys |
| `logout --all --force --json` | `profiles[].profile` | `string` | The profile name whose credential and revocation outcome this row reports |
| `logout --all --force --json` | `profiles[].source` | `string` | The credential source: `device-login` for a browser/device-minted key, `pasted-key` for a pasted key, or `unknown` when the stored credential could not be classified |
| `logout --all --force --json` | `profiles[].revoked` | `boolean` | Whether the issuer confirmed revocation of this profile's minted key, rather than only local credential removal; pasted keys remain `false` |
| `logout --all --force --json` | `profiles[].kept` | `optional boolean` | Present as `true` when an unreadable sign-in or failed revocation keeps the credential for a later revocation retry |
| `logout --all --force --json` | `profiles[].error` | `optional string` | The diagnostic for an unreadable credential, a missing refresh token, an unproven issuer, or a failed revocation |
| `logout --all --force --json` | `profiles[].http_status` | `optional number` | The HTTP status returned by the issuer when it answered the revocation request |
| `logout --all --force --json` | `console_url` | `optional string` | Present exactly when at least one `pasted-key` profile is reported, with the console page for revoking pasted keys |
| `logout --all --force --json` | `agents` | `array` | The per-agent wiring-removal outcomes |
| `logout --all --force --json` | `agents[].agent` | `string` | The canonical registered agent id |
| `logout --all --force --json` | `agents[].stripped` | `boolean` | Whether the adapter removed its ai& wiring |
| `logout --all --force --json` | `agents[].error` | `optional string` | The diagnostic for an agent whose wiring could not be stripped |
| `logout --all --force --json` | `agents[].notes` | `optional array` | Adapter-provided cleanup notes, omitted when there are none |
| `logout --all --force --json` | `agents[].notes[]` | `optional string` | One adapter-provided cleanup note |
| `logout --all --force --json` | `keys_left_on_disk` | `array` | Managed agent-file paths that still contain an ai& key after cleanup |
| `logout --all --force --json` | `keys_left_on_disk[]` | `string` | One managed agent-file path that still contains an ai& key |
| `logout --all --force --json` | `overlays` | `object` | The leftover session-overlay cleanup summary |
| `logout --all --force --json` | `overlays.removed` | `number` | The number of leftover session overlays deleted |
| `logout --all --force --json` | `overlays.in_use` | `array` | Session-overlay directories still used by running aiand sessions |
| `logout --all --force --json` | `overlays.in_use[]` | `string` | One in-use session-overlay directory |
| `logout --all --force --json` | `overlays.unmarked_with_key` | `array` | Unmarked legacy session directories that still contain an ai& key and must be deleted manually |
| `logout --all --force --json` | `overlays.unmarked_with_key[]` | `string` | One unmarked legacy session directory that still contains an ai& key |
| `logout --all --force --json` | `overlays.failed` | `array` | Session-overlay directories that could not be deleted |
| `logout --all --force --json` | `overlays.failed[].dir` | `string` | The session-overlay directory that could not be deleted |
| `logout --all --force --json` | `overlays.failed[].reason` | `string` | Why the session-overlay directory could not be deleted |
| `logout --all --force --json` | `config_dir` | `object` | The final state of the selected config directory |
| `logout --all --force --json` | `config_dir.path` | `string` | The canonical config-directory path, or its resolved selected path when none existed |
| `logout --all --force --json` | `config_dir.removed` | `boolean` | Whether the config directory was removed |
| `logout --all --force --json` | `config_dir.left` | `array` | Entries not owned by aiand that were left in place and prevented complete directory removal |
| `logout --all --force --json` | `config_dir.left[]` | `string` | One entry left in the config directory |
| `logout --all --force --json` | `config_dir.kept` | `array` | Sign-in or snapshot entries retained for a revocation retry or unfinished agent cleanup |
| `logout --all --force --json` | `config_dir.kept[]` | `string` | One sign-in or snapshot entry retained in the config directory |
| `logout --all --force --json` | `problems` | `array` | Operational credential, overlay, and config-cleanup diagnostics that make installers fail closed |
| `logout --all --force --json` | `problems[]` | `string` | One operational cleanup diagnostic |
| `init opencode codex --json` | `version` | `1` | The CLI-owned top-level JSON-schema version |
| `init opencode codex --json` | `agents` | `array` | The per-agent setup results |
| `init opencode codex --json` | `message` | `optional string` | Discovery guidance, omitted from result batches |
| `init opencode codex --json` | `detected` | `optional array` | The detected agents available for interactive selection |
| `init opencode codex --json` | `detected[]` | `optional string` | A canonical detected agent id |
| `init opencode codex --json` | `agents[].agent` | `string` | The canonical registered agent id |
| `init opencode codex --json` | `agents[].state` | `string` | The literal `on` or `off`, including the failure fallback state |
| `init opencode codex --json` | `agents[].note` | `optional string` | An off note or an isolated failure diagnostic |
| `init opencode codex --json` | `agents[].model` | `optional string` | The wired model after a successful on result |
| `init opencode codex --json` | `agents[].failed` | `optional boolean` | `true` when setup for this row failed in isolation |
| `init opencode codex --json` | `agents[].hint` | `optional string` | The remedy preserved from an isolated CLI failure |
| `init opencode codex --json` | `agents[].exit_code` | `optional number` | The exit code preserved from an isolated CLI failure |
| `init opencode codex --json` | `agents[].warnings` | `optional array` | The setup warnings, omitted when there are none |
| `init opencode codex --json` | `agents[].warnings[]` | `optional string` | One setup warning |
| `restore opencode --force --json` | `version` | `1` | The JSON-schema version of a successful restore result |
| `restore opencode --force --json` | `agent` | `string` | The canonical registered agent id, including when an alias is used |
| `restore opencode --force --json` | `state` | `string` | The literal `restored` |
| `restore opencode --force --json` | `not_captured` | `optional array` | Managed-file paths that already held ai& wiring when captured and therefore have no pre-aiand copy, omitted when empty |
| `restore opencode --force --json` | `not_captured[]` | `optional string` | One managed-file path with no pre-aiand copy |
| `restore opencode --force --json` | `kept` | `optional array` | Snapshot-entry paths outside the adapter's currently managed files, which remain in the snapshot, omitted when empty |
| `restore opencode --force --json` | `kept[]` | `optional string` | One snapshot-entry path retained outside the currently managed files |
| `<agent> on --json` | `version` | `1` | The JSON-schema version |
| `<agent> on --json` | `agent` | `string` | The canonical registered agent id |
| `<agent> on --json` | `state` | `string` | The literal `on` |
| `<agent> on --json` | `model` | `string` | The wired model |
| `<agent> on --json` | `files` | `array` | The files written by the adapter |
| `<agent> on --json` | `files[]` | `string` | One written-file path |
| `<agent> on --json` | `warnings` | `array` | The setup warnings |
| `<agent> on --json` | `warnings[]` | `string` | One setup warning |
| `<agent> off --json` | `version` | `1` | The JSON-schema version |
| `<agent> off --json` | `agent` | `string` | The canonical registered agent id |
| `<agent> off --json` | `state` | `string` | The literal `off` |
| `<agent> off --json` | `note` | `optional string` | A note about subtractive off work, omitted when there is none |
| `<agent> off --json` | `warnings` | `optional array` | The off warnings, omitted when there are none |
| `<agent> off --json` | `warnings[]` | `optional string` | One off warning |
| `<agent> status --json` | `version` | `1` | The JSON-schema version |
| `<agent> status --json` | `agent` | `string` | The canonical registered agent id |
| `<agent> status --json` | `installed` | `boolean` | Whether the agent binary was detected |
| `<agent> status --json` | `binary` | `nullable string` | The detected binary path, or `null` when not installed |
| `<agent> status --json` | `state` | `string` | One of `on`, `off`, `changed`, or `unknown` |
| `<agent> status --json` | `model` | `nullable string` | The active model, or `null` when unavailable |
| `<agent> status --json` | `error` | `optional string` | The diagnostic for an unreadable settings probe |
| `<agent> status --json` | `hint` | `optional string` | The remedy for an unreadable settings probe |
| `<agent> status --json` | `baseUrl` | `optional string` | The redacted configured endpoint when changed outside aiand |
| `<agent> status --json` | `slots` | `optional array` | The model slots reported by an active adapter |
| `<agent> status --json` | `warnings` | `optional array` | The model-slot warnings reported by an active adapter |
| `<agent> status --json` | `slots[].key` | `string` | The configuration key identifying the slot |
| `<agent> status --json` | `slots[].label` | `string` | The slot's display label |
| `<agent> status --json` | `slots[].model` | `nullable string` | The slot's model, or `null` when none is configured |
| `<agent> status --json` | `warnings[]` | `optional string` | One model-slot warning |
| `<agent> status --json` | `notes` | `optional array` | The adapter's own notes on why the wired agent may still not work, such as the Copilot app's missing Copilot access |
| `<agent> status --json` | `notes[]` | `optional string` | One adapter note |
| `status --json` | `version` | `1` | The CLI-owned top-level JSON-schema version |
| `status --json` | `auth` | `object` | The authentication report |
| `status --json` | `agents` | `array` | The shared agent-status reports |
| `status --json` | `locks` | `object` | The managed-policy lock sources |
| `status --json` | `auth.signed_in` | `boolean` | Whether the session key was verified as signed in |
| `status --json` | `auth.reachable` | `boolean` | Whether the gateway could be reached to verify the key |
| `status --json` | `auth.profile` | `string` | The selected profile name |
| `status --json` | `auth.email` | `nullable string` | The verified or cached email address, or `null` when unavailable |
| `status --json` | `auth.org` | `nullable string` | The verified or cached organization name, or `null` when unavailable |
| `status --json` | `auth.key` | `nullable string` | The masked session key, or `null` when no key is in use |
| `status --json` | `auth.source` | `nullable string` | The session credential source, or `null` when no key is in use |
| `status --json` | `auth.storage` | `nullable string` | The human-readable key-storage label, or `null` when unavailable |
| `status --json` | `auth.storage_tier` | `nullable string` | The machine-readable key-storage tier, or `null` when unavailable |
| `status --json` | `auth.storage_notice` | `nullable string` | The key-storage fallback notice, or `null` when there is none |
| `status --json` | `auth.reason` | `nullable string` | Why a stored sign-in is not in use, or `null` otherwise |
| `status --json` | `agents[].version` | `1` | The agent-status JSON-schema version |
| `status --json` | `agents[].agent` | `string` | The canonical registered agent id |
| `status --json` | `agents[].installed` | `boolean` | Whether the agent binary was detected |
| `status --json` | `agents[].binary` | `nullable string` | The detected binary path, or `null` when not installed |
| `status --json` | `agents[].state` | `string` | One of `on`, `off`, `changed`, or `unknown` |
| `status --json` | `agents[].model` | `nullable string` | The active model, or `null` when unavailable |
| `status --json` | `agents[].error` | `optional string` | The diagnostic for an unreadable settings probe |
| `status --json` | `agents[].hint` | `optional string` | The remedy for an unreadable settings probe |
| `status --json` | `agents[].baseUrl` | `optional string` | The redacted configured endpoint when changed outside aiand |
| `status --json` | `agents[].slots` | `optional array` | The model slots reported by an active adapter |
| `status --json` | `agents[].warnings` | `optional array` | The model-slot warnings reported by an active adapter |
| `status --json` | `agents[].slots[].key` | `string` | The configuration key identifying the slot |
| `status --json` | `agents[].slots[].label` | `string` | The slot's display label |
| `status --json` | `agents[].slots[].model` | `nullable string` | The slot's model, or `null` when none is configured |
| `status --json` | `agents[].warnings[]` | `optional string` | One model-slot warning |
| `status --json` | `agents[].notes` | `optional array` | The adapter's own notes on why the wired agent may still not work, such as the Copilot app's missing Copilot access |
| `status --json` | `agents[].notes[]` | `optional string` | One adapter note |
| `status --json` | `locks.baseUrl` | `optional string` | The managed-policy source locking the API base URL |
| `status --json` | `locks.allowedModels` | `optional string` | The managed-policy source locking the allowed models |
| `status --json` | `locks.allowedAgents` | `optional string` | The managed-policy source locking the allowed agents |
| `status --json` | `locks.telemetry` | `optional string` | The managed-policy source locking telemetry |
| `status --json` | `locks.selfUpdate` | `optional string` | The managed-policy source locking self-update |

The `init opencode codex --json` rows define the shared init envelope for every
result-valued `aiand init ... --json` variant, not just that representative
invocation. Named and `--all` on batches and named and automatic off batches own
`version` and `agents`; their result rows have no top-level `message` or
`detected`. An `aiand init --all --json` result with no detected agents has
`agents: []` and the exact message `No coding agents detected on this machine.`
Bare `aiand init --json` with no detected agents has `agents: []` and the exact
message `No coding agents detected on this machine. Install one and re-run aiand init.`
With detected agents, bare `aiand init --json` instead has `agents: []`, a
`detected` array of canonical agent ids, and the exact TTY message
`Pass --all or name agents to wire them.` or non-TTY message
`Non-interactive: pass --all or name agents.` The `detected` array is present
only for these discovery results with detected agents. An automatic
`aiand init --off --json` result with no routed agents is exactly
`{ "version": 1, "agents": [] }`, with no message.

Successful init on and off rows have the respective states `on` and `off`. An
isolated on failure retains `state: "off"`; an isolated off failure retains
`state: "on"`. Every isolated failure has `failed: true` and a `note` diagnostic;
a failure originating as a CLI error also retains its `hint` and numeric
`exit_code`. Successful on rows retain their `model` and any `warnings`. A batch
still writes its complete JSON result and exits with the maximum failure
`exit_code`, defaulting an omitted failure code to 1, or exits 0 when no row
failed. Unlisted additive fields anywhere in the init envelope, including its
agent rows, remain experimental and outside the 1.0 stability promise.

For `<agent> on --json`, `<agent> off --json`, and `<agent> status --json`,
`<agent>` means every registered agent id or alias. The `agent` field is the
canonical registered id, including when an alias is used. The `files[]`,
`slots[].key`, `slots[].label`, `slots[].model`, and `warnings[]` rows apply
their stated element type to every element of the corresponding array.

`restore opencode --force --json` represents `aiand restore <agent> --force --json`
for every registered agent id or alias. Aliases still report the canonical
registered id in `agent`, and a successful restore has the literal state
`restored`. The optional `not_captured` and `kept` arrays are omitted when empty;
their element rows require every element of a present array to be a string.
Unlisted additive fields in the restore result remain experimental and outside
the 1.0 stability promise.

For direct `<agent> status --json` results, `error` and `hint` accompany an
unreadable settings probe, for which `state` is `unknown`. `baseUrl` appears
when the configured endpoint changed outside aiand, for which `state` is
`changed`, and contains the redacted endpoint. Active adapters that report
model slots include `slots` and `warnings`; the slot rows describe every slot,
and `warnings[]` describes every warning.

For top-level `status --json`, every `agents[]` entry comes from the shared
`agentStatus()` producer and uses the canonical registered agent id. These
entries retain the producer's literal `on`, `off`, `changed`, and `unknown`
states and its optional diagnostics unchanged, so the direct-status semantics
above also apply to `agents[].error`, `agents[].hint`, `agents[].baseUrl`,
`agents[].slots`, `agents[].warnings`, and `agents[].notes`. Whenever
`agents[].slots` is present, every slot owns the required `key`, `label`, and
nullable `model` fields; `agents[].warnings[]` and `agents[].notes[]` contain
only strings.

Top-level `status --json` writes one JSON document to stdout, with no prose, for
all three reports. A signed-in, reachable report has `auth.signed_in: true` and
`auth.reachable: true` and exits 0. A reachable signed-out report has
`auth.signed_in: false` and `auth.reachable: true`, writes the JSON document,
and exits 1. An unreachable report has `auth.signed_in: false` and
`auth.reachable: false`, writes the JSON document, and exits 0. Unlisted additive
fields anywhere in the top-level status document, including its auth, agent,
slot, and lock objects, remain experimental and outside the 1.0 stability
promise.

Unlisted additive fields on catalog entries in `models` remain experimental and
outside the 1.0 stability promise.

`logs --json` prints one JSON document with a top-level `version` and a `logs`
array, including `{ "version": 1, "logs": [] }` when no entries match. In
contrast, `logs --follow --json` prints one standalone NDJSON object per fresh
entry after the initial seed; those records have their own top-level `version`
and are not wrapped in the single-document `logs` envelope. Unlisted additive
gateway log-entry fields remain experimental and outside the 1.0 stability
promise in both modes.

For `run --json`, the default streaming mode reconstructs the same completion
shape as `run --no-stream --json`. `choices[].message.reasoning_content` is
included when reasoning is present. `cost`, `currency`, and `inference_ms` are
included when metrics are available from the streaming metrics event or the
non-streaming response headers. Unlisted additive gateway completion, message,
and usage fields remain experimental and outside the 1.0 stability promise.

A successful `whoami --json` report verifies the session key with the gateway and
reports the gateway-verified user and organization list. A successful
`whoami --local --json` report instead reads the stored identity cache and cached
expiry without contacting or re-verifying with the gateway; for a stored
credential, `organizations` contains only the cached organization, if any. Both
reports retain the selected profile and resolved endpoints and mask the key. The
`user`, `org`, `key_expires_at`, and `storage` fields are nullable. When `user` or
`org` is non-null, its listed nested fields are required. Every entry in
`organizations` must have the listed `id` and `name` fields; the array itself may
be empty.

For an `AIAND_API_KEY` session, `source` is exactly `AIAND_API_KEY`; because that
key has no stored credential, both `key_expires_at` and `storage` are `null` even
when a separate cached sign-in remains on disk. A stored pasted key can also have
a null expiry when none was recorded. Stored sessions otherwise report
`pasted-key` or `device-login` and their storage-tier id when available. All
listed fields and the literal numeric `version: 1` are stable until 2.0. Unlisted
additive fields at every level, including the top-level report, `user`, `org`,
and each organization entry, are experimental, extension-only, and outside the
1.0 stability promise; consumers must ignore fields they do not know.

For `login --json`, these rows currently describe only the two no-op reports:
using `AIAND_API_KEY` as the session without storing anything, and retaining
an existing session after the interactive user declines to replace it.
`source` is `AIAND_API_KEY` in the environment-key report, `pasted-key` for a
retained pasted-key session, or `device-login` for a retained browser/device
session. Only the three listed fields are stable in these no-op reports.

For `login --force --json`, all listed fields are required and stable for a
successful fresh browser/device sign-in. The rows also define the report written
by a fresh `login --json` that performs browser/device sign-in, rather than one
of the no-op reports above. `user` and its nested `id` and `email` fields are
always present. `org` may be `null`; when it is non-null, its nested `id` and
`name` fields are required. `key` contains only the masked minted key. Unlisted
additive fields anywhere in this report remain experimental and outside the 1.0
stability promise.

For `login --with-token --json`, all four fields are required and stable for a
successful pasted-key sign-in. `source` is always `pasted-key`, and `storage` is
the storage-tier id holding the pasted key. `login --paste --json` has the same
shape. This report has no optional fields. Unlisted additive fields in this
pasted-key report remain experimental. A successful browser/device sign-in uses
the separate `login --force --json` report above, not this pasted-key shape.

The `logout --profile default --json` rows define the successful result-valued
branch for any single-profile logout, including other names passed to
`--profile`. Its `revoked` value is `true` only when the issuer confirmed
revocation of the minted key; clearing a credential locally alone does not make
it `true`. Its `source` value distinguishes the removed `device-login` minted
key from a `pasted-key`. A pasted-key logout therefore reports `revoked: false`
and `source: "pasted-key"` after removing the credential locally.

The `logout --json` rows define the other result-valued branch, reported when
the selected profile is already signed out. The same signed-out shape applies
when `--profile` names a profile. It has `revoked: false` and `signed_in: false`;
`revoked` retains the issuer-confirmation meaning above, while `signed_in`
reports the absence of a stored sign-in and does not deny that an environment
key still supplies a session. The optional `note` appears only while a nonblank
`AIAND_API_KEY` is present and is exactly `AIAND_API_KEY still applies until
unset`; it is omitted otherwise. All listed fields in both logout reports,
including the optional `note`, are stable until 2.0. Unlisted additive fields
in either result are experimental, extension-only, and outside the 1.0
stability promise, and consumers must ignore fields they do not know.

The `logout --all --force --json` rows define both result-valued all-profile
logout branches. `complete` is the aggregate cleanup result, not a
revocation-only flag: it also accounts for unreadable credentials and config,
agent-strip failures, keys left on disk, in-use or failed overlays, unmarked
legacy overlays holding keys, target changes, undeleted config entries, and
`problems`. A pasted key is removed locally but remains valid remotely and has
`revoked: false`; its presence alone does not make cleanup incomplete. A complete
report has `complete: true` and exits 0. A partial report has `complete: false`
and is still printed as JSON to stdout before the command exits 1. `console_url`
is present exactly when at least one `pasted-key` profile is reported. On partial
profile rows, `kept: true` means the sign-in was retained for a revocation retry,
`error` explains the credential or revocation failure, and `http_status` records
the issuer's response status when it answered. Preflight refusals remain errors,
not result-valued reports, and emit no such JSON document.

All listed fields in the all-profile report, including optional fields and array
elements, are stable until 2.0. Additional unlisted fields anywhere in the
report, including nested profile, agent, overlay, failed-overlay, and
config-directory objects, are experimental, extension-only, and outside the 1.0
stability promise; consumers must ignore fields they do not know.

Only the documents and fields described above are covered by this contract.
Every unlisted `--json` output, including all other login output, remains
experimental and outside the 1.0 stability promise.

## Exit codes

| Code | Meaning | Contract key |
| --- | --- | --- |
| `0` | Success | `OK` |
| `1` | Request or usage error (the message says which) | `ERROR` |
| `2` | Not signed in, or the session could not be refreshed | `NOT_SIGNED_IN` |
| `3` | Sign-in denied, or the code expired | `LOGIN_DENIED` |
| `70` | A bug in aiand; the stack trace is printed, please report it | `BUG` |
| `127` | Unknown command, or the agent is not installed | `NOT_FOUND` |
| `130` | Interrupted (Ctrl-C) | `INTERRUPTED` |
| `143` | Terminated (SIGTERM) | `SIGTERM` |

The listed code/key pairs are stable until 2.0. New pairs may be added, but
removing a listed pair or changing an enrolled code or key requires a new major
version. Unlisted aiand-owned codes and keys remain experimental.

Direct agent opens and `aiand run-agent <agent>` propagate the launched agent's
exit status. A numeric agent status is returned unchanged (for example, `42`
stays `42`). If the agent exits because of a signal, the status is
`128 + signal number` (for example, SIGHUP produces `129` on platforms where
its signal number is 1). Signal numbers are platform-dependent, so this can
produce values other than the listed `130` and `143`.

The proxy-relaunch path likewise returns the inner CLI's numeric status
unchanged or maps its signal exit to `128 + signal number`. Values such as `42`
and `129` are propagated third-party or inner-process statuses, not aiand-owned
code/key pairs or additions to the stable table above. The launcher's SIGINT
behavior is context-dependent, so not every interrupted flow exits `130`.

An empty or whitespace-only value at a required key prompt, including non-TTY
input that ends before a key is provided, reports `Input required.` and exits
`1`. Provide a key at the prompt, or set `AIAND_API_KEY` for scripts and CI.

`aiand status` exits `0` when signed in, even if ai& cannot be reached to check
the key (`reachable: false` in `--json`), and `1` only when signed out. Scripts
that gate on it keep working during an outage.
