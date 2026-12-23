# Installing, updating and uninstalling

**English** | [日本語](install.ja.md)

## Installing

The one-line commands are in the [README](../README.md#1-install). Prebuilt
installers need no Node.js; installing via npm requires Node.js 22.21 or newer.
Open a new terminal if `aiand` is not found after installing.

The installer runs on Windows PowerShell 5.1 as well as PowerShell 7.

No admin rights are needed. Where GitHub and npm are blocked, the
installers work through a company npm registry and download mirror, or from
an offline bundle on a file share: see the
[IT administrator install guide](it-admin-install.md).

## Updating and uninstalling

The installer puts the CLI in `~/.aiand/cli` and a launcher in `~/.local/bin`.
It adds that folder to your PATH: in `~/.zshrc` (zsh), `~/.bash_profile` (bash on
macOS) or `~/.bashrc` (bash on Linux), or in your user PATH on Windows. For fish
and nushell it prints the command to run instead. Set `AIAND_NO_MODIFY_PATH=1`
to skip the change. Re-running it, or `update`, never touches `~/.config/aiand`, so
your agents stay wired.

> **PowerShell 7.** The PowerShell commands on this page are for PowerShell 7
> (`pwsh`). Windows PowerShell 5.1 only receives security fixes, and Microsoft
> recommends installing PowerShell 7: see
> [Install PowerShell on Windows](https://learn.microsoft.com/powershell/scripting/install/install-powershell-on-windows)
> (Windows PowerShell 5.1 prints the same link, <https://aka.ms/PSWindows>, each
> time it starts). This is about the shell you type into. The installer still
> runs on Windows PowerShell 5.1, so the one-line `irm … | iex` install works
> from either, and aiand itself uses the Windows PowerShell 5.1 that ships with
> Windows to reach DPAPI.

**Update.** The CLI tells you on a terminal when a new version is out (set
`AIAND_UPDATE_CHECK=0` to turn that off). For an npm install, run
`npm install -g @aiand/cli@latest`. For the installer:

```bash
bash ~/.aiand/cli/install.sh update
```

```powershell
pwsh -ExecutionPolicy Bypass -File "$env:USERPROFILE\.aiand\cli\install.ps1" update
```

`-ExecutionPolicy Bypass` applies to that one PowerShell process only, so it
works under Windows' default policy without changing it.

**Builds of main.** Every merge to `main` that passes CI is published to npm
as `@aiand/cli@next`. To install it, add `--channel next` to the installer
(`-Channel next` in PowerShell), or run `npm install -g @aiand/cli@next`. An install of a next build stays on next when
it updates; `--channel stable` goes back to releases. See
[Release channels](release-channels.md).

**Uninstall.** This turns off every agent aiand wired, then removes the CLI. Your
profiles and keys under `~/.config/aiand` are kept.

```bash
bash ~/.aiand/cli/install.sh uninstall
```

```powershell
pwsh -ExecutionPolicy Bypass -File "$env:USERPROFILE\.aiand\cli\install.ps1" uninstall
```

For an npm install, run `aiand init --off`, then `npm uninstall -g @aiand/cli`.

**On a shared or loaner machine,** add `--purge` to leave nothing behind:

```bash
bash ~/.aiand/cli/install.sh uninstall --purge
```

```powershell
pwsh -ExecutionPolicy Bypass -File "$env:USERPROFILE\.aiand\cli\install.ps1" uninstall --purge
```

`--purge` runs `aiand logout --all` first. That revokes the keys this CLI
created and removes pasted keys from this machine, though a pasted key stays
valid in the console. It also removes ai& from every agent's config. Then it
deletes the config directory (`~/.config/aiand`, or `AIAND_CONFIG_DIR`) along
with the CLI. If signing out fails, nothing is deleted. If it revokes every key
but leaves something behind (a key still in an agent's config, a snapshot an
agent still needs), the installer names it, keeps the config directory, and
exits 1. `--force --purge` skips the sign-out and deletes the files anyway, but
then the keys are not revoked, so revoke them in the console.

For an npm install, run
`aiand logout --all && npm uninstall -g @aiand/cli` instead. `logout --all` does
the same sign-out and deletes the config directory. If it leaves anything
behind, it lists it and the CLI stays installed so you can run it again.

<details>
<summary>How the installer verifies what it installs</summary>

The installer installs the latest release, never the main branch. It downloads
the `@aiand/cli` tarball from npm and installs it only if it matches both npm's
sha512 and the `SHA256SUMS` attached to the GitHub release. `AIAND_VERSION=x.y.z`
picks a release, and is the only way to install one older than the version you
have; without it the installer refuses to go backwards. Nothing older than
0.8.0, the first release published with a `SHA256SUMS`, can be installed. If no
release can be reached (or GitHub rate-limits the download), it stops and
changes nothing.

With `--channel next`, the installer installs the build npm calls `next`
instead. It reads `SHA256SUMS` from the `next` prerelease on GitHub, and the
tarball has to match both it and npm's sha512, the same as a release.

Those checks cover the tarball, not the script. The one-liner fetches the
installer script from the latest GitHub release and runs it before anything is
verified, so you trust GitHub for that first step. It comes from a release's
assets, not the main branch, so a push to main does not change what it does. If
you would rather not trust GitHub for it, use `npm install -g @aiand/cli`, which
trusts npm alone. If the one-liner answers 404, no release carries the installer
yet: use the npm command meanwhile.

`update` runs the installer copy that arrived inside an earlier verified release,
so, unlike the one-liner, it does not fetch a script from GitHub again. An
install from an older installer (one that cloned the main branch) has no such
copy and updates by running the one-line install command again.

The installer swaps the new copy in for `~/.aiand/cli` only after it has run
`--version` and `--help`. If it is stopped part-way (Ctrl-C, closing the
terminal), it puts the previous copy back, and if it was killed outright the next
run does that before anything else. That run also removes the `.cli-staging-*`
and `cli.prev-*` folders an earlier run left in `~/.aiand`, except those of an
installer that is still running, which it neither deletes nor puts back. It leaves a git
checkout alone, and says so, when the installer did not create it, when it has
local changes, when it has commits its upstream lacks, or when its branch has no
upstream to compare against. A download that is larger than a release can be (16
MiB for the tarball, 4 MiB for the checksums and npm's manifest) is stopped at
that size with a message.

</details>
