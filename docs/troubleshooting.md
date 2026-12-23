# Troubleshooting

**English** | [日本語](troubleshooting.ja.md)

**`Not logged in.` (exit 2).** You have no sign-in for this profile, or the
session could not be refreshed. Run `aiand login` (add `--force` to replace an
existing session). In a script, set `AIAND_API_KEY` instead.

**`The key stored for profile "…" was issued for …; refusing to send it to …`
(exit 2).** A stored sign-in only works against the endpoint that issued it, and
`--base-url`, `AIAND_BASE_URL`, `AIAND_AUTH_URL` or `aiand config set` now point
somewhere else. Drop the override, or sign in for that endpoint on its own
profile: `aiand login --profile staging --base-url <url>`.

**`aiand` is not found after installing.** The installer adds its folder to your
PATH, and a terminal that was already open does not see that. Open a new
terminal. In VS Code, restart VS Code so its terminal picks up the new PATH. If
the installer printed that it could not update the PATH, add `~/.local/bin`
(Windows: `%USERPROFILE%\.local\bin`) yourself.

**PowerShell says running scripts is disabled** when you run `install.ps1` from a
file. The one-line `irm … | iex` command is not affected. For a file, such as
`update` or `uninstall`, use the form shown in
[Updating and uninstalling](install.md#updating-and-uninstalling):
`pwsh -ExecutionPolicy Bypass -File … install.ps1 …`. It applies to that
one process only. If Group Policy sets the execution policy, that form is
refused too: run the downloaded text as a script block instead, for example
`iex "& { $(irm https://github.com/aiandlabs/aiand-cli/releases/latest/download/install.ps1) } uninstall"`.

**On a managed Windows PC, the installer says the launcher would not run, or
aiand says Windows would not start a program.** Application control (AppLocker,
App Control for Business) refuses programs and scripts in your user profile.
The installer prints a command that runs aiand without the launcher. What IT
needs to allow is in the
[IT administrator guide for managed Windows PCs](it-admin-windows.md).

**On Windows, `aiand status` says PowerShell runs in Constrained Language Mode.**
Your organization's policy blocks the Windows DPAPI call, so aiand stores the key
in an owner-only file under `%USERPROFILE%\.config\aiand\` instead. Sign-in and
everything else work. To encrypt that file at rest, set
`AIAND_SECRET_STORE_MASTER_KEY` (see
[Where your key is stored](signing-in.md#where-your-key-is-stored)). If your endpoint security
blocks PowerShell instead, set `AIAND_KEY_STORAGE=file` so new keys skip DPAPI.
To move a key that is already in DPAPI, also unset `AIAND_API_KEY` and run
`aiand login --force`. aiand cannot read the old key while PowerShell is blocked, so
it does not revoke it: revoke it in the [console](https://console.aiand.com/api-keys).

Reporting a problem: include the output of `aiand --version` and `aiand status`.
