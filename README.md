<p align="center">
  <img src="docs/assets/aiand-cli-logo.svg" alt="ai&amp; CLI" width="320">
</p>

<h1 align="center">Less setup. More building.</h1>

<p align="center">
  Connect the coding agents you love to ai&amp; models.<br>
  One sign-in, one command, and your existing config stays yours.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@aiand/cli"><img src="https://img.shields.io/npm/v/@aiand/cli?label=npm&amp;color=c70007" alt="npm" align="absmiddle"></a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#3-open-your-agent">Coding agents</a> ·
  <a href="#documentation">Documentation</a> ·
  <a href="README.ja.md">日本語</a>
</p>

<p align="center">
  <img src="docs/assets/aiand-status.en.svg" alt="Terminal: aiand opencode on and aiand codex on each report that the agent is now using ai&amp;, then aiand status lists OpenCode, Claude Code and Codex as on and verified." width="792">
</p>

## Quick start

### 1. Install

macOS and Linux:

```bash
curl -fsSL https://github.com/aiandlabs/aiand-cli/releases/latest/download/install.sh | bash
```

Windows (PowerShell):

```powershell
irm https://github.com/aiandlabs/aiand-cli/releases/latest/download/install.ps1 | iex
```

Or with npm, if you have Node.js 22.21 or newer:

```bash
npm install -g @aiand/cli
```

### 2. Sign in

```bash
aiand login
```

Your browser opens. Approve, and you're signed in.

### 3. Open your agent

```bash
aiand claude
```

That opens Claude Code on ai&. Every other agent works the same way:

| Agent | Command |
| --- | --- |
| [Claude Code](https://code.claude.com/docs) | `aiand claude` |
| [Codex](https://developers.openai.com/codex/cli) | `aiand codex` |
| [OpenCode](https://opencode.ai) | `aiand opencode` |
| [GitHub Copilot CLI](https://docs.github.com/en/copilot/get-started/cli-quickstart) | `aiand copilot` |
| [GitHub Copilot app](https://github.com/features/ai/github-app) | `aiand copilot-app`, then open the app |
| [Pi](https://pi.dev) | `aiand pi` |
| [Oh My Pi](https://omp.sh) | `aiand omp` |
| [Hermes Agent](https://hermes-agent.nousresearch.com/docs/) | `aiand hermes` |
| [Jouzu](https://github.com/shisa-ai/jouzu) | `aiand jouzu` |
| [Sakana Code](https://sakana.ai/code/) | `aiand sakana` |

`aiand claude` lasts for one session, and `aiand claude on` makes it permanent.
For any agent, `aiand <agent> off` removes only what aiand added.

## Documentation

**Using the CLI**

- [Full guide](https://docs.aiand.com/cli/) on docs.aiand.com
- [Agents in detail](docs/agents.md): exactly what aiand changes for each one
- [All commands](docs/commands.md): prompts, chat, logs, usage, JSON output, exit codes
- [Signing in and keys](docs/signing-in.md): where the key lives, CI, shared computers
- [Configuration](docs/configuration.md): profiles, environment variables, proxies
- [Updating and uninstalling](docs/install.md)
- [Troubleshooting](docs/troubleshooting.md)

**For IT admins**

- [Install guide](docs/it-admin-install.md): mirrors, offline installs
- [Deployment and managed settings](docs/it-admin-deploy.md): MSI, pkg, Group Policy, Intune, Jamf
- [Network and proxy guide](docs/it-admin-network.md): every host the CLI contacts
- [Model policy](docs/models-and-policy.md): your organization's allowlist

<p align="center">
  <a href="CONTRIBUTING.md">Contributing</a> ·
  <a href="SUPPORT.md">Support</a> ·
  <a href="GOVERNANCE.md">Governance</a> ·
  <a href="SECURITY.md">Security</a> ·
  <a href="THANKS.md">Thanks</a> ·
  <a href="LICENSE">Apache-2.0</a>
</p>
