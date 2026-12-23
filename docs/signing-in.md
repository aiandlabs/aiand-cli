# Signing in and keys

**English** | [日本語](signing-in.ja.md)

## Signing in

`aiand login` opens your browser. Approving creates an API key for your
organization, labeled `aiand@<hostname>` so you can tell your machines apart in
the console. Over SSH, or if the browser sign-in cannot finish (no browser, a
timeout, or a script with no terminal), aiand shows a code you approve from any
device instead:

```
  Your code   BCDF-GHJK
  Approve at  https://api.aiand.com/auth/device?user_code=BCDF-GHJK
```

Already have a key from the console?

```bash
aiand login --paste                # masked prompt
aiand login --with-token < key.txt # read it from stdin
```

`aiand logout` offers to revoke a key that `login` created. If the revoke cannot
reach ai&, you stay signed in so you can run `logout` again; `--keep-remote`
forgets the key here without revoking it. A key you pasted in is only removed
from this machine: revoke it in the [console](https://console.aiand.com/api-keys).
`logout` removes the key from every place aiand stores one (the OS keychain,
Windows DPAPI and the key files). If one of them keeps it, for example a locked
keychain, `logout` exits 1, names where the key is, and keeps the sign-in:
unlock the keychain, then run `logout` again.

Signing in again (`aiand login --force`, or yes to "Sign in again and replace
it?") revokes the key the old sign-in created, before the new one is stored. A
sign-in that fails or is cancelled keeps the old one. If the old key cannot be
revoked (the revoke fails, or the old sign-in has no refresh token or does not
record where it was issued), aiand asks whether to replace the sign-in anyway;
no, Ctrl-C, or no terminal keeps the old sign-in, revokes the new key and exits
with an error. If the old key was revoked but the new sign-in cannot be saved
(a keychain error, a full disk), aiand revokes the new key too and tells you to
run `aiand login --force` again. Whenever the new key cannot be revoked, the
error names it so you can revoke it in the
[console](https://console.aiand.com/api-keys). `--keep-remote` replaces the
sign-in and keeps the old key valid. A pasted key is never revoked, and pasting
the key that is already stored keeps it valid.

Keys expire. aiand rotates one automatically in its last 3 days, or right away
if the server rejects it.

**CI and scripts:** skip `login` and set `AIAND_API_KEY`. aiand does not store
this sign-in. Opening an agent can still write the key to disk: a one-session
launch (`aiand run-agent <agent>` or `aiand claude`) gives some agents a
temporary folder only you can read, and `aiand <agent> on` writes to the agent's
own config. The temporary folder is deleted when the agent exits. A crash can
leave it behind. On a CI runner, `aiand logout --all --force` deletes it, along
with everything else aiand stored for that account. Check the exit code: `1` means
something was left, and the output [names it](#shared-and-loaner-computers).

## Where your key is stored

`aiand status` shows which of these you have.

| OS | Where | Protects against |
| --- | --- | --- |
| macOS | Keychain | Other accounts on the machine, and a copy of your files taken elsewhere |
| Linux | Secret Service (GNOME Keyring, KWallet) through `secret-tool` | The same, once the keyring is unlocked at login |
| Windows | DPAPI, through the Windows PowerShell that ships with Windows. The encrypted key is under `%USERPROFILE%\.config\aiand\` | Other Windows accounts, and a copy of the file taken to another machine or account |

Nothing here protects the key from programs running as you.

When none of these works (a headless Linux box with no keyring, or a Windows
machine whose PowerShell runs in Constrained Language Mode), the key goes to a
file under `~/.config/aiand/`. `aiand status` labels it
`file (owner-only, not encrypted at rest)`, because the decryption key sits next
to the file. It guards against a casual look, not against anyone who can read
that folder. On Windows, `aiand status` also says why DPAPI was not used.

<details>
<summary>More on key storage</summary>

- `AIAND_KEY_STORAGE` picks one tier: `keychain` (macOS and Linux only), `dpapi`
  (Windows only), `file`, or `plaintext`, a plain owner-only file used only when
  you ask for it. `--json` output adds `storage_tier` with the same ids.
- Set `AIAND_SECRET_STORE_MASTER_KEY` to supply the file tier's key yourself and
  the file is encrypted at rest against a copy of the folder. The label becomes
  `file (encrypted; key held outside the config folder)`. If the owner-only ACL
  could not be applied on Windows (`icacls` failed; `AIAND_DEBUG=1` says why),
  the label says `not owner-only`.
- A key stored in the file tier on Windows moves into DPAPI the next time aiand
  reads it. If PowerShell cannot be reached (it hangs, times out or fails), the
  key stays in the file, `aiand status` says why, and reads leave it there for
  ten minutes before trying again, so a PowerShell that hangs costs one wait and
  not one per `aiand` process. The next sign-in tries DPAPI at once.
- Before you downgrade aiand on Windows, run `aiand logout`. An older version
  cannot see a key that has moved into DPAPI, so it can neither sign it out nor
  revoke it.
- Each `aiand` run that reads a DPAPI key starts Windows PowerShell once, which
  can take a moment on a cold machine. If your endpoint security blocks that,
  set `AIAND_KEY_STORAGE=file` so new keys skip DPAPI. To move a key that is
  already in DPAPI, also unset `AIAND_API_KEY` and run `aiand login --force`. If
  PowerShell is blocked, aiand cannot read the old key, so it does not revoke it:
  revoke it in the [console](https://console.aiand.com/api-keys).

Cost, endpoint-security behaviour and a test plan for Windows fleets:
[windows-key-storage.md](windows-key-storage.md).

</details>

## Shared and loaner computers

The trust boundary is the operating-system account: anyone who can sign in to
the same account can use what aiand stored there. Before you hand a machine
back:

```bash
aiand logout --all
```

It asks first; off a terminal, pass `--force`. Then it:

- revokes every key `login` created on this machine, one profile at a time, and
  keeps the sign-in of any it could not reach, so you can run it again;
- removes ai& from every coding agent, whichever profile wired it, and checks
  that no ai& key is left in their config files;
- deletes leftover session files that a crashed `aiand run-agent` left in the
  temp directory, except one a Hermes shim still points into: deleting it
  would break your `hermes` command, so it is reported, and goes on a later
  run once Hermes is reinstalled;
- deletes every stored key, OS keychain entries included, and `~/.config/aiand`
  itself: profiles, settings and snapshots.

To remove the CLI as well, run the installer's `uninstall --purge`. It does the
same sign-out first and deletes nothing if that fails. See
[Uninstall](install.md#updating-and-uninstalling).

**Revoke pasted keys in the console.** Keys you pasted in (`--paste`,
`--with-token`) cannot be revoked from the CLI, which did not create them.
`logout --all` lists them. Revoke them at
[console.aiand.com/api-keys](https://console.aiand.com/api-keys), and do the
same for any key it could not revoke.

Then sign out of the coding agents themselves if you used them with other
accounts.

<details>
<summary>When <code>logout --all</code> exits 1</summary>

It exits `0` when nothing is left, and `1` after listing whatever was:

- a key it could not revoke. That profile's sign-in and the config directory
  stay, since the refresh token is the only thing that can revoke it. Run
  `logout --all` again, or `logout --all --keep-remote` to forget it here and
  revoke it in the console;
- a stored sign-in it could not read (a locked keychain over SSH, or a corrupt
  `credentials.json`). That profile keeps its sign-in files and the config
  directory stays, so a retry can still revoke the key. Unlock the keychain or
  fix the file, then run `logout --all` again. `uninstall --purge` stops here
  too and deletes nothing;
- a key the OS keychain or a key file would not give up. That profile keeps its
  sign-in files and the config directory stays. Unlock the keychain or make the
  file writable, then run `logout --all` again;
- an agent config it could not fix (for example one that is no longer valid
  JSON). That agent keeps its `snapshots/<agent>` folder and the config
  directory stays. Fix the config, run `aiand <agent> off`, then `logout --all`
  again;
- a session still running;
- files of your own in the config directory, which it leaves in place.

`--keep-remote` deletes everything locally without revoking anything. `--json`
reports each step.

`logout --all` deletes a config directory only inside your home directory. For
an `AIAND_CONFIG_DIR` elsewhere, set `AIAND_WIPE_OUTSIDE_HOME=1`. It also wipes
only a directory that proves it is aiand's, so a mistyped `AIAND_CONFIG_DIR`
(say `~/.docker`) loses nothing. aiand puts a `.aiand-config` file in a
directory the first time it writes there, but only when the directory is new,
empty, or holds nothing but aiand's own files (a cache write into `~/.docker`
marks nothing). The file holds a random id that the directory's `config.json`
records too, so an empty or copied one proves nothing; a directory from before
that passes when its `config.json` holds a `profile` and `profiles`. Sign-in
files (`credentials.json`, `secret-store.*`) need that `config.json` beside
them, since `.aiand-config` alone vouches only for caches. Otherwise
it refuses before touching anything; run `aiand login` with `AIAND_CONFIG_DIR`
set to the directory if it really is aiand's, so aiand writes them; if its
`config.json` records another id than `.aiand-config`, delete `.aiand-config`
first, since aiand never rewrites one that names an id. If that
directory holds a sign-in with no `config.json` (one interrupted before it was
written), run `aiand logout --profile <name>` there before that login, for each
profile in its `credentials.json`: that revokes the key where it was issued, which a new
`aiand login` over it would not. A sign-in that does not record where it was
issued is not sent anywhere from a directory with no `config.json`, or one
whose `config.json` records another id: revoke its key in the console and run
`aiand logout --keep-remote`. Inside it,
a `locks` or `snapshots` folder keeps any entry aiand did not put there. The
directory is checked again right before anything is deleted from it, so one
swapped for a link while a revoke ran is refused.

</details>
