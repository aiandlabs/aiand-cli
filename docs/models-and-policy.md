# Models, Policy, and Config Drift

How `aiand` chooses default models, enforces your organization's allowed model policy, detects configuration drift before launch, and lets you reconcile wired agents with `aiand sync`.

- **Japanese:** [モデル・ポリシー・設定ドリフト](models-and-policy.ja.md)

## Default model preference order

When you do not pass `--model <id>` or set a default model on your profile (`aiand config set model <id>`), `aiand` filters your organization's live catalog to tool-calling models and picks the first available model in this curated preference order:

1. `meta/muse-spark-open`
2. `amazon-fmr/ergo`
3. `google/gemma-4-31b-it`
4. `openai/gpt-oss-120b`
5. `motif-technologies/motif-3`

If none of those models is present in your organization's allowed catalog, `aiand` falls back to the first tool-calling model your organization allows.

All five preferred defaults are US-hosted, non-Chinese models so organizations with strict data-residency or geopolitical model policies start on compliant defaults without extra flags.

### Single-model Claude Code slots and `--fast-model`

By default, `aiand claude on`, `aiand claude`, and `aiand run-agent claude` route **every** Claude Code model slot — primary (`model`), Opus, Sonnet, Fable, Haiku (background titles and summaries), subagent, and `CLAUDE_CODE_AUTO_MODE_MODEL` (auto-mode safety checks) — to the same chosen model. This guarantees that background or auxiliary calls never silently fall back to a disallowed model.

If you want a separate allowed model for background calls and auto-mode safety checks, pass `--fast-model <id>` explicitly:

```bash
aiand claude on --model meta/muse-spark-open --fast-model google/gemma-4-31b-it
```

Re-running `aiand claude on` automatically migrates installs left on the 0.8.0 default model chain while preserving explicit model choices you configured yourself.

## Organization restricted model policy and key-scoped cache

When an organization restricts which models members may use (configured in the console under **Settings → Models**), the gateway returns only the allowed models from `/v1/models` and marks the response with `X-Aiand-Model-Policy: restricted`.

`aiand` caches the signed-in catalog for 6 hours in `<configDir>/model-catalog-scoped.json`, keyed by a non-reversible salted `scrypt` digest of your API key and the gateway base URL (your raw API key is never written to the cache file).

### Fail-closed offline behavior

- Signed-in agent setup (`aiand <agent> on`), pre-launch checks (`aiand <agent>`), `aiand run-agent`, and `aiand sync` **never** fall back to the unauthenticated public catalog (`model-catalog.json`).
- If the gateway is unreachable and a fresh scoped cache entry exists for your exact key and endpoint, `aiand` uses that cached allowlist.
- If the gateway is unreachable and no fresh scoped cache exists, `aiand` fails closed and refuses to write or launch:

```text
Could not reach the gateway to verify your organization's allowed models.
Hint: Check your network and retry when online.
```

If a managed enterprise policy also sets `allowedModels`, `aiand` enforces the intersection of the organization's signed-in catalog and the managed allowlist.

## Pre-launch config drift workflow

Before launching an already-wired coding agent (`aiand <agent>`), `aiand` inspects every model slot and picker list in that agent's configuration against your organization's allowed catalog and any managed policy. It handles five cases:

### Case 1: Clean (verified)

Every configured slot and picker entry is allowed. `aiand` launches the agent immediately with no extra prompts.

### Case 2: Picker-only drift

Every active model slot is allowed, but the agent's model picker still lists models that are no longer allowed. `aiand` silently prunes the disallowed entries from the picker without changing any active routing and launches the agent. (Under `--verbose`, `aiand` prints the pruned model ids.)

### Case 3: Auxiliary slot blocked, primary model still allowed

Your primary model is still allowed, but one or more auxiliary slots (such as Claude Code's fast, subagent, or auto-mode slot) point at a blocked or retired model. On an interactive terminal, `aiand` pauses before launch, prints the drift notice, and presents a one-keypress confirmation menu:

```text
Your model policy changed since Claude Code was last configured (blocked by your organization's model policy (Settings → Models)).
  Blocked slots (1): fast / haiku (moonshotai/kimi-k3)

? Claude Code config update required
❯ Update all Claude Code slots to amazon-fmr/ergo and launch (recommended)
  Choose a different allowed model…
  Show full details
  Cancel without launching
```

Selecting **Show full details** expands the notice inline to verbose detail (config paths, policy source, every blocked slot key, and every picker model that will be removed) and returns to the menu so you can confirm with full visibility. Once confirmed, `aiand` reconciles the config, prints a verification receipt (`✓ All … slots verified on <model> (org-allowed).`), and launches the agent.

### Case 4: Primary model blocked or retired

The agent's primary model is itself blocked by policy or retired from the catalog. On an interactive terminal, `aiand` pauses and opens an allowed-only model picker (with the recommended model first, plus **Show full details** and **Cancel**):

```text
? Select an allowed model for Claude Code
❯ meta/muse-spark-open (recommended)
  amazon-fmr/ergo
  Show full details
  Cancel
```

`aiand` never silently switches your active model without confirmation.

### Case 5: Zero allowed models or non-interactive environment

- **Zero allowed tool-calling models:** `aiand` fails closed regardless of interactivity or verbosity:

```text
No tool-calling models are currently allowed for Claude Code under your organization's model policy (Settings → Models).
Hint: Contact your organization's admin to allow at least one tool-calling model, then run `aiand sync`.
```

- **Non-interactive / CI / piped stdin:** `aiand` never silently rewrites an active model. It exits non-zero and prints the exact remediation command:

```text
Claude Code has wired models blocked by your organization's model policy (Settings → Models): fast / haiku (ANTHROPIC_DEFAULT_HAIKU_MODEL=moonshotai/kimi-k3).
Hint: Run `aiand sync --model amazon-fmr/ergo` or `aiand claude on --model amazon-fmr/ergo` to update.
```

## Reconciling wired agents with `aiand sync`

`aiand sync` audits every wired coding agent (or the specific agents you name) against your organization's signed-in catalog and any managed policy, prunes disallowed picker entries, and updates blocked or retired slots:

```bash
# Audit all wired agents and reconcile interactively
aiand sync

# Read-only check for CI or scripts (exits non-zero if any agent is drifted)
aiand sync --check

# Preview planned changes without writing files
aiand sync --dry-run

# Apply recommended replacements without prompting
aiand sync --yes

# Pin a specific allowed model across synced agents
aiand sync --model meta/muse-spark-open

# Sync a single agent
aiand sync claude
```

When managed `allowedAgents` is defined, `aiand sync` checks agent membership as soon as it finds a wired agent, before picker pruning or model reconciliation. A wired agent whose id has been removed from the list is turned off automatically during a real sync—even when every model slot is otherwise verified. An empty allowlist turns off every wired agent. This automatic teardown needs neither `--yes` nor an interactive confirmation or replacement model.

Automatic teardown uses the same subtractive, ownership-aware operation as `aiand <agent> off`: it removes only ai&-owned wiring and preserves unrelated user settings. `--check` and `--dry-run` instead report `would-turn-off` without changing configuration or recorded wired state. Check exits non-zero because the denied wiring is drift; dry-run retains its zero exit and reports `compliant: false`. A successful real sync reports `turned-off`.

If the adapter's off guard or subtractive teardown fails, sync records and prints that agent's error, continues with other agents, and exits non-zero after a real sync with `compliant: false`. Pass `--force` to bypass the adapter's existing quit guard when an app holds configuration in memory; it does not replace ownership checks or teardown errors. Explicit `aiand <agent> off` and `aiand <agent> status` remain available while the agent is denied by `allowedAgents`.

Add `--json` for a machine-readable compliance and sync report. A successful real teardown reports `turned-off`, and overall compliance can be `true` once no other failure remains.

## Reading `aiand status` vs `aiand <agent> status`

- **`aiand status`** shows a summary row per wired agent with its overall compliance state: **`verified`** (all slots and picker entries are allowed) or **`needs sync`** (one or more slots or picker entries need updating).
- **`aiand <agent> status`** inspects one agent in detail and displays a per-slot compliance breakdown (`✓ allowed` / `✗ blocked`) next to every model slot the agent can send requests to, plus the drift notice and `aiand sync <agent>` hint when drifted.

```bash
aiand status
aiand claude status
```

## Verbosity levels

You can control how much detail `aiand` prints for compliance notices, drift prompts, and verification receipts across three tiers:

| Level | Behavior |
|---|---|
| `quiet` | Single-line compact drift summary; omits auxiliary notes |
| `normal` | Default: clear policy reason, blocked slot list, and picker count |
| `verbose` | Full compliance receipt: config file paths, policy source, every blocked slot key, every pruned picker model, and every verified slot after reconciliation |

### Precedence

Effective verbosity is resolved in strict order (first match wins):

1. CLI flag: `--verbose` or `-q` / `--quiet` (passing both is an error)
2. Environment variable: `AIAND_VERBOSITY=quiet|normal|verbose`
3. Managed enterprise policy: `verbosity` (see the [IT Administrator Deployment Guide](it-admin-deploy.md))
4. Stored profile setting: `aiand config set verbosity <quiet|normal|verbose>`
5. Default: `normal`

Even under `quiet` or `normal`, selecting **Show full details** inside an interactive drift prompt expands that prompt to `verbose` detail on demand.
