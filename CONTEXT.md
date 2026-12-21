# Domain Glossary - aiand CLI

The ubiquitous language for the `@aiand/cli` command line interface: sign-in,
inference, usage, and agent setup. Terms here are the canonical names for
concepts in the codebase; architecture review and code discussion should use
these words exactly.

## The gateway

**Gateway** - api.aiand.com, the ai& inference endpoint. It speaks every
agent's native wire format. Agents normally connect directly. For Sakana Code
only, aiand listens on 127.0.0.1 for the lifetime of one session. It serves
the allowed catalog and authenticates Responses requests at the gateway.
Sakana gets a temporary session token and the gateway key stays in aiand.
No daemon remains after exit. See [ADR 4](docs/adr/0004-sakana-code-local-listener.md).

**Proxy bridge** - a loopback listener an `aiand` command runs, only while it
runs, when the corporate proxy comes from system settings (PAC, WPAD, a fixed
proxy) or wants sign-in (NTLM, Negotiate). The command relaunches itself with
`HTTPS_PROXY` and `HTTP_PROXY` pointing at it, and agents it opens inherit that.
For https it opens CONNECT tunnels without decrypting TLS; for plain http it
forwards ordinary absolute-form requests (8 MB body limit, and through a
corporate proxy only for plain fetches with no body, only basic headers, and no
credentials or token-like values in headers, path or query), never translating
any agent wire format. Lives in `src/net/`. _Avoid:_ local proxy, relay.

**Wire format** - the request/response dialect an agent speaks: OpenAI-compatible chat
(OpenCode, Pi, Jouzu, Oh My Pi, the Copilot CLI, the Copilot app, and Hermes through
its dedicated `aiand` provider) or Anthropic Messages
(Claude Code) or OpenAI Responses (Codex and Sakana Code).
The CLI uses the agent's own dialect throughout, including Sakana's local connection.

**Org** - the account scope a key is minted against and spend is reported
for. `logs` and `usage` are org-scoped.

## Agents (the setup domain)

Opening an agent and the three verbs - `on`, `off`, `status` - are the
primary product surface; `init` and the launcher are conveniences layered
over the same adapters.

**Agent** - a local coding-agent CLI (or desktop app) identified by its short id;
11 registered adapters ship today — 9 launchable coding agents (`opencode`,
`claude`, `codex`, `pi`, `omp`, `copilot`, `hermes`, `jouzu`, `sakana`), the
config-only desktop app (`copilot-app`), and Open WebUI (`openwebui`), a chat
web app wired through a running instance's admin API rather than a local file
(docs/adr/0005-open-webui-support.md).
One adapter per agent. _Avoid:_ harness, integration, connector.

**Surface** - one program that reads an adapter's wiring, when an agent
ships as more than one: OpenCode's terminal `opencode` and OpenCode
Desktop both read `opencode.json`. `status` lists each surface; open and
the Launcher run the terminal surface only. _Avoid:_ flavour, variant.

**Adapter** - the module that knows one agent: how to detect its binary,
which config files it owns, and how to enable, disable, and probe it. It lives
in `src/agents/<id>/adapter.ts`, with that agent's own helpers beside it;
`src/agents/` itself holds only what every agent shares. Adding an agent is one
folder plus one registry line.

**open** - `aiand <agent> [args…]` with no verb: install the agent after a
yes when it is missing (only when the install command is an npm install;
other hints are printed with no offer), turn it `on` unless it is already
routed (or a leading `--profile` or `--base-url` names where to route it),
then run the stock binary with the args verbatim. A config-only adapter
(copilot-app) instead wires the app and prints how to open it, without
spawning anything; Open WebUI's adapter also opens the instance in the
browser (honoring `AIAND_NO_BROWSER`). Only what the binary still needs to
start on ai& is added, never written: Codex's `--profile aiand` unless the
args pick a profile or run a management command that refuses one, and for
OpenCode an ai& model it was wired with, inline, when a model of the user's
own still decides, and for Jouzu `--provider aiand --model <id>`
unless the args already pick a model, a session or a subcommand (Jouzu's
last-used model outranks its settings). The one write is OpenCode's model
map: an already-routed open replaces `provider.aiand.models` with the
gateway's current map (cached for the catalog TTL, fetched with a 3 s limit)
while the block is still what `on` recorded, so retired ids leave the picker;
a retired `model` / `small_model` is named in a note, never changed (the
served map is public, the org may not allow a guessed default). It never
fails or stalls the open.
`aiand code` opens the default agent, OpenCode. Claude Code
opens through the Launcher instead, never `on`: Claude Code re-applies
`settings.json` to sessions already running, so wiring it would move every
open session to ai&. Sakana Code only supports one-session routing. Its
first provider applies to the whole process, so the Launcher gives it a
temporary home and serves the signed-in, filtered catalog for `/model`. _Avoid:_ launch (the Launcher's word).

**on** - wire the agent permanently so the stock binary reaches the gateway
afterwards, with no wrapper process required. The adapter adds to the
agent's own native config, marking what is ours. `open` runs it for an
agent not routed yet (except Claude Code and Sakana Code). Claude Code applies `on` and
`off` to sessions already running, but keeps a value that disappears from
`settings.json`; Claude Code's `off` therefore first writes what it removes
as empty (read as unset), waits for running sessions to reload, then
deletes it.

**off** - remove exactly what aiand added, leaving the user's own edits in
place. `off` never replays the snapshot; that is `aiand restore <agent>
--force`. When `on` set a model only because the user had none, `off` removes
that write; when the user already had a model, `on` left it and `off` leaves
it. A model `on` set aside because the gateway cannot serve it, `off` puts
back. A value the user changed in between is theirs, and `off` says so.
The Copilot app is the exception (see Managed file): `on` replaced the
model its new sessions start on, so `off` puts the replaced one back while
the selection still names an ai& model, even one the user picked since,
because that model's provider goes with `off`; `off` then says it replaced
that pick. Only a pick of another provider's model, made since, stays as
the user's. A previous pick names a provider the app has (or is `auto`),
otherwise `off` lets the app fall back to its own default.

**status** - report an agent's actual routing state by probing its real
config files, plus live compliance verification (`verified` / `needs sync` in
`aiand status`, and per-slot `✓ allowed` / `✗ blocked` lines in
`aiand <agent> status`). Never trusts the CLI's own bookkeeping. _Avoid:_ flag check.

**Drift** - mismatch between the model slots or picker list already written in a
wired agent's config and the organization's current allowed catalog or managed
policy (`managed_policy`, `org_policy`, or `retired`). Detected before launch
(`runPreLaunchComplianceCheck`) and during `aiand sync`.

**Compliance** - whether every model slot and picker entry of a wired agent is
allowed under the intersection of the signed-in organization catalog and any
managed policy (`verified` vs `drifted`). Never silently switches active models
on a blocked slot; picker-only drift is pruned automatically.

**sync** - `aiand sync [agent ...]`: audit wired coding agents against the
signed-in organization catalog and managed policy, prune disallowed picker
entries, and reconcile blocked or retired slots (`--check`, `--dry-run`,
`--yes`, `--model`).

**Verbosity** - output detail tier for compliance notices, drift prompts, and
verification receipts (`quiet`, `normal`, `verbose`), resolved in order:
`--verbose` / `-q` (`--quiet`) > `AIAND_VERBOSITY` > managed policy `verbosity` >
profile `verbosity` > `normal`.

**Language** - active CLI display locale (`en` or `ja`) for user-facing terminal
copy (`msg(en, ja)`), resolved in order: `--lang` > `AIAND_LANG` > managed
policy `language` > profile `language` > POSIX `LC_ALL` / `LC_MESSAGES` / `LANG`
/ system locale > `en`. Commands, flags, exit codes, and `--json` stay English.

**Reachable** - whether the gateway could be contacted to verify the key.
`aiand status` reports three auth states — signed in, signed out,
unreachable — and keeps them distinct so a script gating on the exit code
never mistakes an outage for a sign-out. `whoami` treats unreachable as a
hard failure instead.

**Managed file** - a config file an adapter reads or writes. Edits are
additive and marked: unrelated keys and sections always survive an aiand
write, and `on` does not replace a model the user already set unless they
passed `--model` (the literal `native` is the skip). OpenCode's `--model`
sets its root model. Claude Code's pins its model slots but leaves a `model`
setting ai& can serve in place, warning when that setting still decides where
Claude Code starts; a `model` the gateway cannot serve would fail every
request, so `on` sets it aside, says so, and `off` restores it. The Copilot
app is the exception: its one model setting is the model its new sessions
start on, and leaving the user's there would send each new session's first
message to that provider instead of ai&, so `on` always makes it the ai& model
(unless `--model native`), and `off` hands back the one it replaced.

**Snapshot** - the byte-for-byte capture of an agent's managed files, taken
before the first write to a file we don't own. For Open WebUI, whose config is
remote, it is the instance's OpenAI connection list with every key left out. Backs `restore --force` only;
a re-`on` while still active, or an inactive `on` when a snapshot already
exists, keeps the first capture. _Avoid:_ backup, checkpoint.

**Marker** - a recognizable ownership signature inside a managed file. aiand
stamps its own (`x-aiand`) so `off` can strip surgically. For OpenCode the
stamp lives on `provider.aiand.options`, not the root object — OpenCode's
schema rejects unknown top-level keys. For Claude Code it is
`env.AIAND_MANAGED` in `settings.json`: an unknown top-level key makes Claude
Code warn on every start, while `env` takes any name. For Codex it is the
profile's auth command, `aiand key export` (on Windows, this install's `node`
and `dist\index.js` run directly, never the `.cmd` shim): Codex rejects unknown keys under
`--strict-config`, and a hand-written profile prints its key another way. For Pi it is
`managedBy: "aiand"` on the `auth.json` credential: models.json is the one
Pi file with a schema behind it (TypeBox), while auth.json passes unknown
credential keys through. Jouzu runs Pi on its own agent dir, so its marker is
Pi's, in that dir's auth.json. For omp it is `managedBy: "aiand"` on the models.yml
provider block: omp has no auth.json, and its provider schema tolerates
unknown keys. For the Copilot CLI it is the provider row itself, the one
named `aiand` in providers.json: the CLI silently ignores unknown provider
fields, so a marker field would not survive as proof — ownership is the baked
row shape plus the baseUrl recorded in `on`'s added-state. For the Copilot app
it is the recorded `model_providers` row id in `data.db` (`on`'s added-state):
the `aiand-` prefix is only a naming convention, not a marker, while the
recorded row id is what `off` matches. The same added-state records the exact
`copilot-selected-model` value `on` wrote (`selection`) and the plain value it
replaced (`previousSelectedModel`), so `off` recognises its own selection even
after the app replaced the row, and hands the earlier pick back. For Hermes it is `managed_by: "aiand"`
on the `providers.aiand` block, with the key in the dedicated
`AIAND_HERMES_API_KEY` var: Hermes ignores the unknown stamp key, and probe
and `off` stay tolerant when a Hermes rewrite drops the stamp (the AddedState
record backstops it). For Open WebUI it is the connection with the recorded
base URL whose key matches the salted scrypt hash `on` recorded in its
added-state: the connection editor rebuilds each connection's settings on
save, so an in-band marker would not survive, and the key itself is never
recorded. A connection to that URL with another key is the user's. The generated plugin also declares each model's published
reasoning levels, so Hermes clamps a user's pick onto them and an unset level
runs at the model's engine default.

**restore** - `aiand restore <agent> --force`: the break-glass byte-for-byte
snapshot restore. Overwrites any edits made since `on`, which is why it is
never what plain `off` does. _Avoid:_ rollback.

**uninstall** - `bash install.sh uninstall` (Windows:
`install.ps1 uninstall`): turn every aiand-routed agent off (`init --off`),
then remove the launcher and the `~/.aiand/cli` checkout. Aborts before
deleting anything if off fails; profiles, credentials, and snapshots under
`~/.config/aiand` are kept unless `--purge` asks for the loaner-machine
wipe (`aiand logout --all` is the same wipe without uninstalling). `--purge`
signs out with `aiand logout --all --force --json` (falling back to
`logout --profile <name> --json` per profile on an older CLI) before anything
is deleted, and decides from that JSON, not the exit code: every minted key
must report `revoked`, a pasted one is the console's to revoke, and anything
unreadable counts as not revoked, so the purge then deletes nothing. It then
also deletes the config directory. Every removal target must canonicalize to a path strictly inside
HOME, and a purged config directory must be named `aiand`.

**Launcher** - `aiand run-agent <agent>`: run one agent process with routing
injected into its environment or a throwaway overlay, leaving user files
untouched. Each overlay carries a marker file naming the aiand process that
made it, so a launch (for day-old ones) and logout can sweep an overlay a
crashed session left, and never a temp dir that is not ours. Works without a prior `on`; an optional convenience beside
permanent `on` for agents that support both. _Avoid:_ wrapper, session alias.

**Store shims** - the executables in a Hermes checkout's `.hermes/bin`
(`hermes` and `hermes-acp`) that the user's PATH reaches. Hermes
self-relocates them to whatever `HERMES_HOME` is active, so a Launcher
overlay would repoint them at the throwaway home and stranding the user's
own `hermes` binary when cleanup deletes it; a Hermes session therefore
snapshots the shims before launch and restores them on cleanup, and keeps
a copy inside the overlay so the sweep of a crashed session restores them too. _Avoid:_
PATH aliases, bin wrappers.

**Install hint** - the official install command and docs URL printed for a
missing agent binary. Detection never installs agents; only `open` does,
by running the hint's command after a yes on a terminal, and only when
that command is an npm install.

**init** - the batch wrapper over the adapters: detect installed agents, wire
the chosen subset, or turn them off. Discovery and batch only - never the
primary setup path.

## Auth

**Profile** - a named credential slot (work, personal, ...) selected with
`--profile` or `AIAND_PROFILE`. Each profile keeps its own credential and can
be wired to agents separately.

**Credential** - the stored sign-in material for a profile: the identity
(user, org) plus the secret, held in the active storage tier, and bound to
the endpoints that issued it (`bound_to`). Its key is never sent, nor its
refresh token, to any other endpoint, whatever the overrides say. Codex
pulls it through `aiand key export --for <origin>`, which refuses unless that
origin is the one it was issued for. _Avoid:_ token pair.

**Session** - an authenticated request context opened from the env key or the
active profile's credential. Every API call goes through one.

**Browser sign-in** - the default interactive sign-in: authorization code
+ PKCE against the gateway, redirect caught on a loopback port. An SSH
session skips it entirely for device login. Otherwise a preflight
`GET /auth/authorize` decides the path: 404/501 (no browser flow) falls
back to device login, any other answer attempts the browser. A recoverable
browser failure falls back to device login too (browser-side cancels and
Ctrl-C still abort); a missing browser opener only prints the authorization
URL and waits.

**Device login** - the fallback sign-in for unsupported gateways,
recoverable browser failures, SSH sessions (`SSH_CONNECTION`/`SSH_CLIENT`/
`SSH_TTY`, whose loopback redirect would reach the wrong machine), and
non-interactive terminals: the OAuth
device authorization grant against the gateway, which mints an org-scoped
key for this machine.

**Minted key** - a key this CLI itself created (device login). Logout may
revoke a minted key server-side by posting its refresh token; it also strips
the baked key from active agent configs on this machine. Whether the minted
`sk-` remains valid on the gateway after the refresh token is revoked is the
server's contract. Its org is the one the token response names, else the
first `/api/orgs` lists; there is no picker. _Avoid:_ generated key.

**logout --all** - hand a shared or loaner machine back: revoke every minted
key (per profile; one whose revoke failed keeps its secret, credential entry
and the config dir, exit 1, like single `logout`: the refresh token is the
only way to revoke it, and `--keep-remote` is the way to give up), run every
adapter's `off` whichever profile wired it, sweep finished launcher overlays,
delete every other stored secret (keychain included) and the config dir with
its snapshots. Pasted keys are
listed with the console page that revokes them. A config dir outside HOME is
refused unless `AIAND_WIPE_OUTSIDE_HOME=1`, and one that does not prove it is
aiand's is refused too: the proof is the `.aiand-config` marker aiand writes
on its first write into a dir that is new, empty or holds only aiand's own
files (never into one with other files in it, so a cache write cannot vouch
for `~/.docker`), carrying a random id that `config.json` records as
`config_id`, so an empty or copied marker proves nothing; or a `config.json`
in aiand's schema from before the ids. The dir is checked again right before
the deletion, since the revokes take time. Even
in a proven dir it deletes by name, and never removes an entry of `locks/` or
`snapshots/` it did not make. An agent whose `off` failed or whose config
still holds a key keeps its `snapshots/<id>` and recorded state, so a retry
strips exactly what `on` added. _Avoid:_ wipe, reset.

**Pasted key** - a key the user supplied (`--paste`, `--with-token`) and
the CLI validated before storing. Logout clears it
locally and never revokes it - the CLI did not mint it. Its org is the
one the key is scoped to (the first `/api/orgs` lists); there is no
picker. _Avoid:_ manual key, console key.

**Env key** - `AIAND_API_KEY`: a key supplied per-process, never stored, that
takes precedence over any credential until unset. The CI escape hatch.

**Storage tier** - where a profile's secret actually lives: OS keychain
(macOS Keychain, Linux Secret Service), Windows DPAPI, `file (owner-only, not
encrypted at rest)`, or protected plaintext file. Selected by availability,
never silently downgraded to plaintext. A Windows secret that lands in the file
because PowerShell could not reach DPAPI says why, and `status` says so;
Constrained Language Mode is remembered for good, a failure that may pass
(a timeout, a PowerShell that would not start) is remembered for ten minutes of
reads and tried again at the next sign-in. Cost, rolling back and a Windows
test plan: `docs/windows-key-storage.md`.

**Session key** - the active session's resolved key, baked into agent config
at `on` time and printed raw by `key export`. Agent flows never prompt for a
raw key - pasting belongs to `aiand login`.

**Rebake** - the sign-in follow-through: storing a fresh credential swaps the
key literal in every active agent config wired for the credential's API
origin (the base URL the agent's own config bakes decides, else what `on` recorded
in `wired.json`; an agent with neither, a missing or corrupt record included, is left alone).
An agent wired for another origin
keeps its key and gets a note naming `aiand --profile <name> <agent> on`. An
automatic key rotation follows the same origin rule and also swaps only where
the rotated key is the one baked, so a config wired from another profile
keeps its org. Adapters with no
plaintext key to swap are skipped, with a re-run-`on` note where one applies.
_Avoid:_ rewire, resync.

## Models

**Catalog** - the live, priced model list served by the gateway. Defaults resolve
through it so a retired model id is never written into agent
config. _Avoid:_ model list.

**Restricted model policy** - organization-level model allowlisting enforced by
the gateway (`X-Aiand-Model-Policy: restricted`), which filters `/v1/models` to
only the models the organization allows. Intersected with managed policy
`allowedModels` when both are active.

**Key-scoped catalog cache** - `<configDir>/model-catalog-scoped.json`, storing
signed-in org catalogs for 6 hours under a non-reversible salted `scrypt` digest
of the API key and gateway base URL (never writing the raw key). Signed-in agent
flows never fall back to the unauthenticated public cache (`model-catalog.json`)
and fail closed when offline with no fresh scoped entry.

**Default model order** - the curated non-Chinese, US-hosted preference list
(`meta/muse-spark-open` → `amazon-fmr/ergo` → `google/gemma-4-31b-it` →
`openai/gpt-oss-120b` → `motif-technologies/motif-3`) filtered through the
signed-in tool-calling catalog when no `--model` or profile model is set.

**Reasoning level** - one value from the set a model accepts for reasoning
effort. The catalog publishes that set on the model. GLM-5.3 publishes low,
high, and max.

**Engine default** - the reasoning level a model runs when the request omits
one. The catalog publishes it as `reasoning_effort_default`.

Hermes's generated provider publishes its levels through `supported_reasoning_efforts`
and hands an unset level back to the model's engine default.

**Vision** - whether a catalog model accepts image input (`vision`) or text
only (`text-only`).

**Native** - the literal `native` passed as `--model` to leave
the model unpinned, so the agent's own default wins instead of a gateway
model. Codex refuses it: its profile would inherit a `config.toml` model the
gateway cannot serve. Hermes never deletes a `model.default` to get there —
with none, the stock binary sends an empty model and every turn is rejected
(0.21.5) — and its launcher takes no `native` at all, since the binary needs
`--provider` and `--model` together.

## Sources of truth

- Product surface: `README.md`; shipped decisions: `CHANGELOG.md`.
- Agent matrix: `src/agents/registry.ts`, one `src/agents/<id>/` folder per agent.
- ADRs: `docs/adr/`, numbered; add one when a decision is load-bearing.
- This file is the domain model; update it as terms crystallise.
