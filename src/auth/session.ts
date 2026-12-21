import type { Session } from "../api/client.js";
import { assertEnvKeyTarget, envApiKey, openSession } from "../api/client.js";
import { NotLoggedInError } from "../cli/errors.js";
import { confirm, isInteractive } from "../cli/prompt.js";
import * as login from "../commands/login.js";
import { resolveProfile } from "../config.js";
import { applyManagedBaseUrl } from "../endpoint-policy.js";
import type { LoadedPolicy } from "../policy.js";

export type ResolvedSession = {
  key: string;
  /** The profile and endpoints checked when this key was loaded. */
  profile: Session["profile"];
  /** Null under AIAND_API_KEY: the key is the user's own and goes where they point it. */
  credential: Session["credential"];
};

/**
 * Install a managed base URL over --base-url, the environment and the stored
 * profile, as `login`, `run` and `models` do. An environment key is checked
 * first against the endpoint selected without the policy, so a key refused
 * there is not sent on to the managed host instead.
 */
export function applyManagedEndpoint(policy: LoadedPolicy, profileOverride?: string): void {
  if (envApiKey()) assertEnvKeyTarget(resolveProfile(profileOverride).apiUrl);
  applyManagedBaseUrl(policy);
}

/**
 * A usable API key or a clean exit. Signed-out interactive users are offered
 * one login attempt before the NotLoggedInError (exit 2) propagates.
 */
export async function requireSessionKey(profileOverride?: string): Promise<ResolvedSession> {
  const profile = resolveProfile(profileOverride);
  const toKey = (session: Session): ResolvedSession => ({
    key: session.token,
    profile: session.profile,
    credential: session.credential,
  });

  try {
    return toKey(await openSession(profile));
  } catch (error) {
    if (!(error instanceof NotLoggedInError) || !isInteractive()) throw error;

    const wantsLogin = await confirm("Not signed in. Run aiand login now?", { default: true });
    if (!wantsLogin) throw error;

    await login.run(profileOverride ? ["--profile", profileOverride] : []);
    return toKey(await openSession(resolveProfile(profileOverride)));
  }
}
