import { classifySource, probeIdentity, sourceLabel, storageLabel } from "../auth/identity.js";
import { bool, parse, str } from "../cli/args.js";
import { NotLoggedInError } from "../cli/errors.js";
import { msg } from "../cli/i18n.js";
import { fields, json, out, style, styled } from "../cli/output.js";
import { CREDENTIAL_ORIGIN, maskKey } from "../config.js";
import { applyManagedBaseUrl } from "../endpoint-policy.js";
import { readManagedPolicy } from "../policy.js";
import { SECOND_MS } from "../time.js";

export const help = `${style.bold("aiand whoami")} -- show the signed-in identity

Usage
  aiand whoami [options]

Options
  --json              machine-readable output
  --local             read the cached identity without calling the API
  --profile <name>    inspect a specific profile`;

export async function run(argv: string[]): Promise<void> {
  const parsed = parse(argv, { local: { type: "boolean", default: false } });
  if (bool(parsed, "help")) return out(help);

  applyManagedBaseUrl(await readManagedPolicy());
  const { profile, session, user, org, orgs, cached, reachable, probeError } = await probeIdentity(
    str(parsed, "profile"),
    bool(parsed, "local"),
  );

  if (!reachable) {
    // Foreground identity check: failing loudly is correct. The key is
    // unverified, not absent — rethrow the gateway error rather than
    // printing cached data as if it were verified.
    throw probeError ?? new NotLoggedInError();
  }

  if (!session) {
    // whoami requires a session; probeIdentity swallows NotLoggedInError and
    // returns null. Surface the same exit the key path uses.
    throw new NotLoggedInError();
  }

  const expiresAt =
    session.credential && cached?.expires_at ? new Date(cached.expires_at * SECOND_MS) : null;
  const storage = session.credential ? (cached?.storage ?? null) : null;
  // A pasted key is saved without an expiry; only the env key has no credential at all.
  const expires = expiresAt
    ? `${expiresAt.toISOString().slice(0, 10)} ${style.dim(msg("(rotated automatically)", "（自動ローテーション）"))}`
    : style.dim(
        !session.credential
          ? msg("from AIAND_API_KEY", "AIAND_API_KEY より")
          : session.credential.origin === CREDENTIAL_ORIGIN.PASTE
            ? msg("never (pasted key)", "無期限（貼り付けキー）")
            : msg("unknown", "不明"),
      );

  if (bool(parsed, "json")) {
    return json({
      version: 1,
      profile: profile.name,
      api_url: profile.apiUrl,
      auth_url: profile.authUrl,
      user,
      org,
      organizations: orgs,
      key: maskKey(session.token),
      key_expires_at: expiresAt?.toISOString() ?? null,
      source: classifySource(session.credential),
      storage,
    });
  }
  fields([
    [msg("email", "メール"), user?.email || styled(style.dim, msg("unknown", "不明"))],
    [msg("user id", "ユーザー ID"), user?.id || styled(style.dim, msg("unknown", "不明"))],
    [
      msg("org", "組織"),
      org
        ? [`${org.name} `, styled(style.dim, `(${org.id})`)]
        : styled(style.dim, msg("none", "なし")),
    ],
    [msg("profile", "プロファイル"), profile.name],
    [msg("api", "API"), styled(style.dim, profile.apiUrl)],
    [msg("key", "キー"), styled(style.dim, maskKey(session.token))],
    [msg("source", "取得元"), styled(style.dim, sourceLabel(session.credential))],
    [msg("storage", "保存先"), styled(style.dim, storageLabel(storage, cached))],
    [msg("expires", "有効期限"), expires],
  ]);
}
