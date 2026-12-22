import { sweepOverlays } from "../agents/overlays.js";
import { AGENTS, wiringCheckFor } from "../agents/registry.js";
import { scrubSnapshotKeys } from "../agents/snapshot.js";
import { forgetWired, wiredFor } from "../agents/wired.js";
import { withRefreshLock } from "../api/client.js";
import { revokeTokens } from "../api/device.js";
import { CliError } from "../cli/errors.js";
import { err, json, out, safeLine, style } from "../cli/output.js";
import { confirm, isInteractive } from "../cli/prompt.js";
import { redactSecrets } from "../cli/redact.js";
import {
  CONSOLE_KEYS_URL,
  CREDENTIAL_ORIGIN,
  clearCredential,
  issuerBinding,
  type LoadedCredential,
  loadAllCredentials,
  loadConfig,
  loadCredential,
  normalizeBaseUrl,
  redactUrl,
  resolveProfile,
  unprovenIssuer,
} from "../config.js";
import { SecretLeftError } from "../secrets.js";
import { classifySource } from "./identity.js";

export type LogoutOptions = {
  profile?: string;
  revoke?: boolean;
  keepRemote?: boolean;
  json?: boolean;
};

/** Whether `current` is the same sign-in as `initial` (possibly after a token rotation). */
function sameSignIn(initial: LoadedCredential, current: LoadedCredential): boolean {
  if (current.origin !== initial.origin) return false;
  if (Boolean(current.refresh_token) !== Boolean(initial.refresh_token)) return false;
  // Only a sign-in with a refresh token can rotate; any other token change is a new sign-in.
  if (!initial.refresh_token && current.access_token !== initial.access_token) return false;
  if (initial.sign_in_id !== current.sign_in_id) return false;
  if (
    initial.bound_to &&
    (!current.bound_to ||
      current.bound_to.auth_url !== initial.bound_to.auth_url ||
      current.bound_to.api_url !== initial.bound_to.api_url)
  ) {
    return false;
  }
  if (initial.user?.id !== current.user?.id || initial.user?.email !== current.user?.email) {
    return false;
  }
  if (initial.org?.id !== current.org?.id || initial.org?.name !== current.org?.name) {
    return false;
  }
  return true;
}

/** End this machine's session: clear the local credential and, for a
 * device-minted key, revoke it server-side (unless --keep-remote keeps it). */
export async function logout(opts: LogoutOptions = {}): Promise<void> {
  const profile = resolveProfile(opts.profile);
  const initial = await loadCredential(profile.name);
  const reportNotSignedIn = (): void => {
    if (opts.json) {
      json({
        version: 1,
        profile: profile.name,
        revoked: false,
        signed_in: false,
        ...(process.env.AIAND_API_KEY?.trim()
          ? { note: "AIAND_API_KEY still applies until unset" }
          : {}),
      });
      return;
    }
    if (process.env.AIAND_API_KEY?.trim()) {
      out(
        style.dim(
          `Profile "${profile.name}" was not signed in. The AIAND_API_KEY environment variable still applies until it is unset.`,
        ),
      );
      return;
    }
    out(style.dim(`Profile "${profile.name}" was not signed in.`));
  };

  const profileFlag = opts.profile === undefined ? "" : ` --profile ${profile.name}`;
  /**
   * No readable credential. With no entry in credentials.json there is
   * nothing here to sign out of. An entry whose secret cannot be read (a
   * locked keychain, a DPAPI read that timed out) may still hold the only
   * refresh token that can revoke its key, so it is removed only on
   * --keep-remote, and is otherwise reported rather than called signed out.
   */
  const noCredential = async (): Promise<void> => {
    const all = await loadAllCredentials();
    if (!Object.hasOwn(all, profile.name)) return reportNotSignedIn();
    const inKeychain = all[profile.name]?.storage === "keychain";
    if (!opts.keepRemote) {
      throw new CliError(
        `Could not read the stored sign-in for "${profile.name}"${inKeychain ? " (is the keychain locked?)" : ""}; nothing was removed.`,
        {
          hint: inKeychain
            ? `Unlock the keychain${process.platform === "darwin" ? " (security unlock-keychain)" : ""}, then run \`aiand logout${profileFlag}\` again.`
            : `Fix the credential store, then run \`aiand logout${profileFlag}\` again. To forget it here without revoking its key, run \`aiand logout${profileFlag} --keep-remote\`.`,
        },
      );
    }
    try {
      await withRefreshLock(profile.name, () => clearCredential(profile.name));
    } catch (error) {
      if (!(error instanceof SecretLeftError)) throw error;
      throw new CliError(`${error.message} You are still signed in here.`, {
        hint: `${error.hint}, then run \`aiand logout${profileFlag} --keep-remote\` again.`,
      });
    }
    return reportNotSignedIn();
  };

  if (!initial) return noCredential();

  const initiallyPasted = initial.origin === CREDENTIAL_ORIGIN.PASTE;
  if (initiallyPasted && opts.revoke) {
    throw new CliError("This key was pasted, not minted by this CLI; refusing to revoke it.", {
      hint: "Revoke it in the console if you no longer need it.",
    });
  }

  let keepRemoteChoice = opts.keepRemote ?? false;
  // Only a minted refresh token revokes server-side, and only via
  // {refresh_token} — the server contract sends exactly that. No refresh
  // token means nothing to revoke: the local clear below is the whole job.
  let attempt = false;
  if (initiallyPasted) {
    keepRemoteChoice = true;
  } else if (keepRemoteChoice || !initial.refresh_token) {
    // keepRemote: caller said keep; no refresh token: local clear only.
  } else if (opts.revoke || !isInteractive()) {
    attempt = true;
  } else if (await confirm("Revoke the ai& key this machine minted?", { default: true })) {
    attempt = true;
  } else {
    keepRemoteChoice = true;
  }

  const signedOut = await withRefreshLock(profile.name, async () => {
    // A refresh may have rotated both tokens since the pre-confirmation read.
    // Only this credential is authoritative for the revoke and clear.
    const credential = await loadCredential(profile.name);
    if (!credential) return null;
    // Only revoke or clear the sign-in read before confirmation / the lock
    // (or a token rotation of that same sign-in). A different sign-in stored
    // meanwhile (a login in another terminal) is never revoked or cleared.
    if (!sameSignIn(initial, credential)) {
      throw new CliError(
        `The sign-in for "${profile.name}" changed while signing out; nothing was removed.`,
        {
          hint: `Run \`aiand logout${profileFlag}${opts.keepRemote ? " --keep-remote" : ""}\` again.`,
        },
      );
    }
    const pasted = initiallyPasted;
    const keepRemote = keepRemoteChoice;
    let revoked = false;
    const revokeToken = credential.refresh_token;
    if (attempt && !keepRemote && revokeToken) {
      const binding = await issuerBinding(profile.name, credential);
      if (!binding) {
        const { message, hint } = unprovenIssuer(
          profile.name,
          "its key was not revoked; you are still signed in",
        );
        throw new CliError(message, { hint });
      }
      const issuer = binding.auth_url;
      const result = await revokeTokens(issuer, revokeToken);
      revoked = result.revoked;
      if (!revoked) {
        // The refresh token is the only way this CLI can ever revoke the key:
        // deleting it now would leave a live key nobody here can revoke. Keep
        // the whole sign-in, untouched, for a retry.
        const cause =
          result.status === undefined
            ? "Check your connection"
            : `${safeLine(redactUrl(issuer))} answered HTTP ${result.status} to the sign-out request, so the key was not revoked. Check that this sign-in was issued there`;
        throw new CliError(
          `Could not revoke the key this machine minted for "${profile.name}"; you are still signed in.`,
          {
            hint: `${cause}, then run \`aiand logout\` again. To forget it here anyway, run \`aiand logout --keep-remote\` and revoke the key at ${CONSOLE_KEYS_URL}.`,
          },
        );
      }
    }
    const credOrigin = (await issuerBinding(profile.name, credential))?.api_url;
    // A secret a tier would not give up keeps the sign-in, but the agents
    // below are still stripped of the key before logout reports it.
    let secretLeft: SecretLeftError | null = null;
    try {
      await clearCredential(profile.name);
    } catch (error) {
      if (!(error instanceof SecretLeftError)) throw error;
      secretLeft = error;
    }
    return { credential, credOrigin, revoked, keepRemote, pasted, secretLeft };
  });
  if (!signedOut) return noCredential();
  const { credential, credOrigin, revoked, keepRemote, pasted, secretLeft } = signedOut;

  // Strip aiand's writes without holding the refresh lock. disable() checks
  // the marker itself, so it runs even when probe() reads inactive (a marked
  // config with a bad baseURL still holds our key). Codex follows the stored
  // active profile when unpinned; AIAND_PROFILE only targets commands. A strip
  // failure is a stderr hint, never fatal.
  const activeProfile = loadConfig().profile;
  if (profile.name === activeProfile) {
    for (const adapter of AGENTS) {
      if (adapter.launcherOnly) continue;
      try {
        const result = await adapter.disable({ loggingOut: profile.name });
        if (result?.stripped || !(await adapter.probe()).active) await forgetWired(adapter.id);
      } catch (error) {
        err(
          style.dim(
            `[${adapter.id}] Could not strip its key: ${redactSecrets(safeLine((error as Error).message ?? String(error)))} Re-run \`aiand ${adapter.id} off\`.`,
          ),
        );
      }
    }
  } else {
    // A recorded candidate may have been rebaked since it was wired. Prove
    // that it still holds this exact credential before stripping it; the
    // profile in wired.json does not establish ownership. Codex holds no key,
    // so its disable() checks the profile stored in its auth command instead.
    const candidates = new Map(
      (await wiredFor(profile.name)).map(({ agent, apiUrl }) => [agent, apiUrl]),
    );
    let leftInPlace = candidates.size === 0;
    const envKey = process.env.AIAND_API_KEY?.trim();
    let keyUnique =
      candidates.size > 0 && Boolean(credential.access_token) && envKey !== credential.access_token;
    if (keyUnique) {
      try {
        const all = await loadAllCredentials();
        for (const name of Object.keys(all)) {
          if (name === profile.name) continue;
          const other = await loadCredential(name);
          // Fail closed if another profile shares this token or cannot be read.
          if (!other || other.access_token === credential.access_token) {
            keyUnique = false;
            break;
          }
        }
      } catch {
        keyUnique = false;
      }
    }
    for (const adapter of AGENTS) {
      if (adapter.launcherOnly) continue;
      const wiredOrigin = candidates.get(adapter.id);
      if (wiredOrigin === undefined) continue;
      if (
        credOrigin === undefined ||
        normalizeBaseUrl(wiredOrigin) !== normalizeBaseUrl(credOrigin)
      ) {
        leftInPlace = true;
        continue;
      }
      try {
        if (adapter.id === "codex") {
          const result = await adapter.disable({
            loggingOut: profile.name,
            loggingOutOrigin: wiredOrigin,
          });
          if (result?.stripped) await forgetWired(adapter.id);
          else leftInPlace = true;
          continue;
        }
        // A key shared with another profile or AIAND_API_KEY (or when another
        // profile's secret cannot be read) cannot prove this wiring belongs to
        // the profile being logged out.
        if (!keyUnique) {
          leftInPlace = true;
          continue;
        }
        const ownsKey = await adapter.refreshKey?.({
          apiKey: credential.access_token,
          previousKey: credential.access_token,
        });
        if (!ownsKey) {
          leftInPlace = true;
          continue;
        }
        await adapter.disable({ loggingOut: profile.name });
        await forgetWired(adapter.id);
      } catch (error) {
        err(
          style.dim(
            `[${adapter.id}] Could not strip its key: ${redactSecrets(safeLine((error as Error).message ?? String(error)))} Re-run \`aiand ${adapter.id} off\`.`,
          ),
        );
      }
    }
    if (leftInPlace) {
      err(
        style.dim(
          `Profile "${profile.name}" is not the active profile ("${activeProfile}"); baked keys were left in place in agent configs. Switch to it and log out again to strip them.`,
        ),
      );
    }
  }

  // A snapshot taken by an older aiand may have copied a file that already
  // held this key; the copy would outlive logout. Best-effort, like the strip.
  await scrubKeyCopies([credential.access_token]);

  // A launcher session killed before its cleanup left its key in tmp.
  await sweepOverlays().catch(() => {});

  // openSession prefers the Env key over any stored Credential, so clearing
  // alone does not end the Session while AIAND_API_KEY is set — the same
  // warn the not-signed-in branch already prints. stderr, so --json stdout
  // stays parseable.
  if (process.env.AIAND_API_KEY?.trim()) {
    err(style.dim("The AIAND_API_KEY environment variable still applies until it is unset."));
  }

  if (secretLeft) {
    throw new CliError(
      revoked
        ? `The key for "${profile.name}" was revoked on the server, but the revoked key is still stored in ${secretLeft.locations.join(", ")}.`
        : `${secretLeft.message} You are still signed in here.`,
      {
        hint: `${secretLeft.hint ?? "Fix that"}, then run \`aiand logout${profileFlag} --keep-remote\` to finish.`,
      },
    );
  }

  if (opts.json) {
    return json({
      version: 1,
      profile: profile.name,
      revoked,
      source: classifySource(credential),
    });
  }

  out(style.green(`Signed out of "${profile.name}".`));
  if (pasted) {
    out(
      style.dim(
        `The pasted key was removed locally; it is still valid. Revoke it at ${CONSOLE_KEYS_URL} if you no longer need it.`,
      ),
    );
  } else if (!revoked && !keepRemote) {
    out(
      style.dim(
        `No refresh token was stored, so the key was only removed locally. Revoke it at ${CONSOLE_KEYS_URL} if this machine is untrusted.`,
      ),
    );
  }
}

/**
 * Remove copies of `keys` from pre-0.8 agent snapshots, which would outlive the
 * sign-in that minted them. Best-effort: a failure is a dim note, never an error.
 */
export async function scrubKeyCopies(keys: string[]): Promise<void> {
  try {
    await scrubSnapshotKeys(keys, wiringCheckFor);
  } catch (error) {
    err(
      style.dim(
        `Could not scrub snapshot copies: ${redactSecrets(safeLine((error as Error).message ?? String(error)))}`,
      ),
    );
  }
}
