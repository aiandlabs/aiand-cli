import type { Session } from "../api/client.js";
import { openSession } from "../api/client.js";
import { NotLoggedInError } from "../cli/errors.js";
import { confirm, isInteractive } from "../cli/prompt.js";
import * as login from "../commands/login.js";
import { resolveProfileWithPolicy } from "../endpoint-policy.js";
import { type LoadedPolicy, readManagedPolicy } from "../policy.js";

export type ResolvedSession = {
  key: string;
  /** Null under AIAND_API_KEY: the key is the user's own and goes where they point it. */
  credential: Session["credential"];
};

/**
 * A usable API key or a clean exit. Signed-out interactive users are offered
 * one login attempt before the NotLoggedInError (exit 2) propagates.
 */
export async function requireSessionKey(
  profileOverride?: string,
  readPolicy: () => Promise<LoadedPolicy> = readManagedPolicy,
): Promise<ResolvedSession> {
  const profile = await resolveProfileWithPolicy(profileOverride, readPolicy);
  const toKey = (session: Session): ResolvedSession => ({
    key: session.token,
    credential: session.credential,
  });

  try {
    return toKey(await openSession(profile));
  } catch (error) {
    if (!(error instanceof NotLoggedInError) || !isInteractive()) throw error;

    const wantsLogin = await confirm("Not signed in. Run aiand login now?", { default: true });
    if (!wantsLogin) throw error;

    await login.run(profileOverride ? ["--profile", profileOverride] : [], readPolicy);
    const signedInProfile = await resolveProfileWithPolicy(profileOverride, readPolicy);
    return toKey(await openSession(signedInProfile));
  }
}
