import { revokeTokens } from "../api/device.js";
import { CliError, EXIT } from "../cli/errors.js";
import { err, safeLine, style } from "../cli/output.js";
import { redactSecrets } from "../cli/redact.js";
import {
  CONSOLE_KEYS_URL,
  CREDENTIAL_ORIGIN,
  type CredentialBinding,
  type CredentialOrigin,
  isRoutableBaseUrl,
  issuerBinding,
  type LoadedCredential,
  loadAllCredentials,
  loadCredential,
  maskKey,
  redactUrl,
  storedBinding,
  unprovenIssuer,
} from "../config.js";
import {
  deleteSecret,
  deleteSecretFromTier,
  detectTier,
  loadSecret,
  type Tier,
} from "../secrets.js";

/** What a login replacing `previous` needs to retire it. The issuer is read
 * before the login runs: a login can rewrite config.json, which is where an
 * unbound sign-in takes its issuer from. */
export type ReplacedSignIn = {
  profile: string;
  previous: LoadedCredential;
  binding: CredentialBinding | null;
};

export async function noteReplacedSignIn(
  profile: string,
  previous: LoadedCredential,
): Promise<ReplacedSignIn> {
  const minted = previous.origin !== CREDENTIAL_ORIGIN.PASTE && Boolean(previous.refresh_token);
  return {
    profile,
    previous,
    binding: minted ? await issuerBinding(profile, previous) : null,
  };
}

/** The sign-in about to be saved: its key, its refresh token if it has one, and where it was issued. */
export type IncomingSignIn = {
  accessToken: string;
  refreshToken?: string;
  binding: CredentialBinding;
  origin?: CredentialOrigin;
};

/** Revoke an unsaved newly minted key; returns the note to add to the error when that fails. */
export async function discardIncoming(incoming: IncomingSignIn): Promise<string | undefined> {
  if (!incoming.refreshToken) return undefined;
  if (isRoutableBaseUrl(incoming.binding.auth_url)) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await revokeTokens(incoming.binding.auth_url, incoming.refreshToken);
      if (result.revoked) return undefined;
    }
  }
  return `The new key (${safeLine(maskKey(incoming.accessToken))}) was not saved and was not revoked: revoke it at ${CONSOLE_KEYS_URL}.`;
}

/** Scrub credentials (including the incoming tokens) and terminal controls out of an error string. */
function sanitizeSaveError(text: string, incoming: IncomingSignIn): string {
  let clean = text;
  if (incoming.accessToken) clean = clean.replaceAll(incoming.accessToken, "sk-[redacted]");
  if (incoming.refreshToken) clean = clean.replaceAll(incoming.refreshToken, "[redacted]");
  return redactSecrets(safeLine(clean));
}

/** Parse a raw secret-store JSON blob, returning null when absent or invalid. */
function parseSecretBlob(
  blob: string | null,
): { access_token?: string; refresh_token?: string } | null {
  if (!blob) return null;
  try {
    const parsed = JSON.parse(blob) as { access_token?: string; refresh_token?: string };
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export type SaveOutcome<T> =
  | { kind: "saved"; value: T }
  | { kind: "partial"; error: CliError }
  | { kind: "fail"; error: unknown; message?: string; skipDiscard?: boolean };

/**
 * Run `save()` while snapshotting pre-save secret state so a failed write can
 * distinguish an untouched existing sign-in from a partial write (same tier,
 * cross-tier, or unreadable credentials.json). Keeps a partial save unrevoked
 * only when the stored metadata binds it to the same issuer and origin;
 * otherwise clears the unsaved secret and reports any cleanup failure.
 */
export async function attemptCredentialSave<T>(
  profile: string,
  incoming: IncomingSignIn,
  retired: boolean,
  save: () => Promise<T>,
): Promise<SaveOutcome<T>> {
  let before: LoadedCredential | null = null;
  let hadMetadata: boolean | null = null;
  try {
    const all = await loadAllCredentials();
    hadMetadata = Object.hasOwn(all, profile);
    if (hadMetadata) before = await loadCredential(profile);
  } catch {
    hadMetadata = null;
  }
  let activeTier: Tier | null = null;
  let activeBefore: string | null = null;
  try {
    activeTier = await detectTier();
    activeBefore = await loadSecret(profile, activeTier);
  } catch {
    activeTier = null;
  }
  const checkFallback = activeTier === "keychain" || activeTier === "dpapi";
  const fileBefore = checkFallback ? await loadSecret(profile, "file").catch(() => null) : null;
  try {
    return { kind: "saved", value: await save() };
  } catch (error) {
    let stored: LoadedCredential | null = null;
    let hasMetadata: boolean | null = null;
    try {
      const all = await loadAllCredentials();
      hasMetadata = Object.hasOwn(all, profile);
      if (hasMetadata) stored = await loadCredential(profile);
    } catch {
      hasMetadata = null;
    }
    const reason = sanitizeSaveError((error as Error)?.message ?? String(error), incoming);
    const baseHint =
      error instanceof CliError && error.hint ? sanitizeSaveError(error.hint, incoming) : undefined;
    const exitCode = error instanceof CliError ? error.exitCode : EXIT.ERROR;
    const unchangedFromBefore =
      before !== null &&
      stored !== null &&
      stored.access_token === before.access_token &&
      stored.refresh_token === before.refresh_token;
    const incomingInStored =
      !unchangedFromBefore &&
      stored !== null &&
      stored.access_token === incoming.accessToken &&
      stored.refresh_token === incoming.refreshToken;
    let cleanupNote: string | undefined;
    const runCleanup = async (op: () => Promise<void>): Promise<void> => {
      try {
        await op();
      } catch (cleanupError) {
        const detail = sanitizeSaveError(
          (cleanupError as Error)?.message ?? String(cleanupError),
          incoming,
        );
        cleanupNote = `Could not clear the unsaved key from the secret store (${detail}). Fix the store and run \`aiand logout --profile ${safeLine(profile)} --keep-remote\`.`;
      }
    };
    if (incomingInStored && stored !== null) {
      const storedBound = storedBinding(stored);
      const sameBinding =
        storedBound !== null &&
        storedBound.auth_url === incoming.binding.auth_url &&
        storedBound.api_url === incoming.binding.api_url;
      const expectedOrigin =
        incoming.origin ??
        (incoming.refreshToken ? CREDENTIAL_ORIGIN.DEVICE : CREDENTIAL_ORIGIN.PASTE);
      const sameOrigin = (stored.origin ?? CREDENTIAL_ORIGIN.DEVICE) === expectedOrigin;
      if (sameBinding && sameOrigin) {
        return {
          kind: "partial",
          error: new CliError(
            `The new key (${safeLine(maskKey(incoming.accessToken))}) was saved, but updating credentials.json failed: ${reason}`,
            {
              exitCode,
              hint: [
                "The save was partial; the new key was not revoked. Fix the credential store and run `aiand login --force` to finish.",
                baseHint,
              ]
                .filter(Boolean)
                .join(" "),
            },
          ),
        };
      }
      const recordedTier = stored.storage;
      await runCleanup(() => deleteSecret(profile, recordedTier));
    } else {
      const activeAfter = activeTier
        ? await loadSecret(profile, activeTier).catch(() => null)
        : null;
      const wroteToActive =
        activeTier !== null &&
        activeAfter !== activeBefore &&
        parseSecretBlob(activeAfter)?.access_token === incoming.accessToken;
      const fileAfter = checkFallback ? await loadSecret(profile, "file").catch(() => null) : null;
      const wroteToFallback =
        checkFallback &&
        fileAfter !== fileBefore &&
        parseSecretBlob(fileAfter)?.access_token === incoming.accessToken;
      if (hasMetadata === false || hadMetadata === false) {
        await runCleanup(() => deleteSecret(profile));
      } else if (wroteToActive || wroteToFallback) {
        if (retired || !unchangedFromBefore || before === null) {
          await runCleanup(() => deleteSecret(profile));
        } else {
          if (wroteToActive && activeTier && activeTier !== before.storage) {
            const tier = activeTier;
            await runCleanup(() => deleteSecretFromTier(profile, tier));
          }
          if (wroteToFallback && before.storage !== "file") {
            await runCleanup(() => deleteSecretFromTier(profile, "file"));
          }
        }
      }
    }
    const skipDiscard =
      unchangedFromBefore &&
      before !== null &&
      incoming.refreshToken !== undefined &&
      incoming.refreshToken === before.refresh_token;
    if (!retired) {
      return {
        kind: "fail",
        skipDiscard,
        error: new CliError(reason, {
          exitCode,
          hint: [cleanupNote, baseHint].filter(Boolean).join(" ") || undefined,
        }),
      };
    }
    return {
      kind: "fail",
      skipDiscard,
      error: new CliError(reason, {
        exitCode,
        hint: [cleanupNote, `Run \`aiand login --force\` to sign in again.`]
          .filter(Boolean)
          .join(" "),
      }),
      message: `The key "${safeLine(profile)}" signed in with before was revoked, but the new sign-in was not saved: ${reason}`,
    };
  }
}

type RetireOutcome =
  | "revoked"
  | "kept"
  | "failed"
  | "pasted"
  | "unrevocable"
  | "unconfirmed"
  | "unchanged";

export type RetireResult = {
  outcome: RetireOutcome;
  /** The replaced key, for scrubbing its copies once the new sign-in is saved. */
  key?: string;
  /** Set when the old key could not be revoked: what to ask, and the error that keeps the old sign-in. */
  failed?: { question: string; keep: CliError };
};

export type RetireOptions = { keepRemote?: boolean };

/**
 * Revoke the key the replaced sign-in minted. Runs under the profile's refresh
 * lock, after the new tokens arrive and before they are saved, so the old
 * refresh token is still on disk while it is spent. An old key that cannot be
 * revoked, whether the revoke failed or there is nothing to revoke it with, is
 * reported in `failed`, never decided here: the caller asks outside the lock,
 * or keeps the old sign-in, as `aiand logout` refuses. Everything goes to
 * stderr, so `--json` stdout stays one JSON document.
 */
export async function retireBeforeSave(
  replaced: ReplacedSignIn,
  incoming: IncomingSignIn,
  opts: RetireOptions = {},
): Promise<RetireResult> {
  const { profile, previous } = replaced;
  const shown = safeLine(profile);
  // Re-read under the lock: the sign-in may have rotated during a slow browser login.
  let target = previous;
  let alreadyCleared = false;
  try {
    const now = await loadCredential(profile);
    if (now) {
      target = now;
    } else {
      // loadCredential returns null both when the profile was removed and
      // when its secret store (keychain/DPAPI) could not be read. Only an
      // absent metadata entry proves the sign-in is gone from disk.
      const all = await loadAllCredentials();
      alreadyCleared = !Object.hasOwn(all, profile);
    }
  } catch {
    // An unreadable store: the copy read when login started is the best there is.
  }
  // `--with-token` with the key already stored: revoking it would kill the key being saved.
  if (target.access_token === incoming.accessToken) return { outcome: "unchanged" };
  const sameCredential =
    target.access_token === previous.access_token &&
    target.refresh_token === previous.refresh_token &&
    storedBinding(target)?.auth_url === storedBinding(previous)?.auth_url &&
    storedBinding(target)?.api_url === storedBinding(previous)?.api_url;
  let binding: CredentialBinding | null;
  if (sameCredential) {
    binding = replaced.binding;
  } else {
    try {
      binding = await issuerBinding(profile, target);
    } catch {
      binding = null;
    }
  }
  if (binding && !isRoutableBaseUrl(binding.auth_url)) binding = null;
  const key = target.access_token;
  const stillValid = `The key "${shown}" signed in with before is still valid. Revoke it at ${CONSOLE_KEYS_URL} if you no longer need it.`;

  if (target.origin === CREDENTIAL_ORIGIN.PASTE) {
    err(style.dim(`The replaced key was pasted, so this CLI did not revoke it. ${stillValid}`));
    return { outcome: "pasted", key };
  }
  if (opts.keepRemote) {
    err(style.dim(`--keep-remote: the replaced key was not revoked. ${stillValid}`));
    return { outcome: "kept", key };
  }
  if (typeof target.refresh_token !== "string" || !target.refresh_token) {
    err(
      style.yellow(
        `No refresh token was stored for the key "${shown}" signed in with before, so it cannot be revoked here.`,
      ),
    );
    return alreadyCleared
      ? { outcome: "unconfirmed", key }
      : { outcome: "unrevocable", key, failed: notRevoked(shown) };
  }
  if (!binding) {
    err(style.yellow(unprovenIssuer(shown, "its key cannot be revoked here").message));
    return alreadyCleared
      ? { outcome: "unconfirmed", key }
      : { outcome: "unrevocable", key, failed: notRevoked(shown) };
  }

  const result = await revokeTokens(binding.auth_url, target.refresh_token);
  if (result.revoked) {
    err(style.dim("Revoked the key this profile signed in with before."));
    return { outcome: "revoked", key };
  }
  const cause =
    result.status === undefined
      ? "the request did not reach it"
      : `it answered HTTP ${result.status}`;
  err(
    style.yellow(
      `Could not revoke the key "${shown}" signed in with before, at ${safeLine(redactUrl(binding.auth_url))}: ${cause}.`,
    ),
  );
  // If another process already cleared the old sign-in, there is nothing left on disk to protect.
  return alreadyCleared
    ? { outcome: "unconfirmed", key }
    : { outcome: "failed", key, failed: notRevoked(shown) };
}

/** The question and the refusal for an old key this login could not revoke. */
function notRevoked(shown: string): { question: string; keep: CliError } {
  return {
    question: `Replace the sign-in anyway? Its old key stays valid until you revoke it at ${CONSOLE_KEYS_URL}.`,
    keep: new CliError(`Kept the existing sign-in for "${shown}".`, {
      hint: `Try again later, or revoke the old key at ${CONSOLE_KEYS_URL} and run \`aiand login --force --keep-remote\` to replace the sign-in.`,
    }),
  };
}
