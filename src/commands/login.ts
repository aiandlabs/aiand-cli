import { CREDENTIAL_SOURCE, classifySource } from "../auth/identity.js";
import { browserLogin, deviceLogin, type OnReplace, pasteLogin } from "../auth/login.js";
import { noteReplacedSignIn, type ReplacedSignIn, retireReplacedSignIn } from "../auth/replace.js";
import { bool, parse, str } from "../cli/args.js";
import { CliError } from "../cli/errors.js";
import { msg } from "../cli/i18n.js";
import { json, out, safeLine, style } from "../cli/output.js";
import { confirm, isInteractive } from "../cli/prompt.js";
import { loadCredential } from "../config.js";
import { resolveProfileWithPolicy } from "../endpoint-policy.js";
import { type LoadedPolicy, readManagedPolicy } from "../policy.js";

export const help = `${style.bold("aiand login")} -- sign in with a browser approval, or store a key you already have

Usage
  aiand login [options]

Options
  --base-url <url>    point at a different API endpoint
  --profile <name>    store the session under this profile
  --force             sign in again even if this profile already has a session
  --keep-remote       when replacing a session, keep its key valid on the server
  --paste             paste an existing ai& API key (masked input)
  --with-token        read the key from stdin (aiand login --with-token < key.txt)

The default path opens your browser and signs in. Over SSH, or when browser
sign-in is unavailable, it uses device login (approve a code in any browser);
if that also fails (service unreachable) an interactive terminal offers to
paste a key instead. Paste paths validate the key against the
API first; a pasted key is never rotated or revoked by this CLI.

Signing in again replaces the profile's session. Once the new sign-in is
stored, the key the old session minted is revoked where it was issued, as
\`aiand logout\` would. A sign-in that fails or is cancelled before the new
one is stored keeps the old session; a step that fails after that still
revokes the old key.`;

/** Add the fresh-sign-in JSON schema version at the command boundary, without
 * changing the shared sign-in operations or their human-readable output. */
async function signInWithVersion<T extends { json?: boolean }>(
  signIn: (opts: T) => Promise<void>,
  opts: T,
): Promise<void> {
  if (!opts.json) return signIn(opts);

  const write = process.stdout.write;
  let document = "";
  process.stdout.write = ((chunk: string | Uint8Array) => {
    document += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  try {
    await signIn(opts);
  } finally {
    process.stdout.write = write;
  }

  const report = JSON.parse(document) as Record<string, unknown>;
  report.version = 1;
  json(report);
}

export async function run(
  argv: string[],
  readPolicy: () => Promise<LoadedPolicy> = readManagedPolicy,
): Promise<void> {
  const parsed = parse(argv, {
    force: { type: "boolean", default: false },
    "keep-remote": { type: "boolean", default: false },
    paste: { type: "boolean", default: false },
    "with-token": { type: "boolean", default: false },
  });
  if (bool(parsed, "help")) return out(help);
  if (parsed.positionals.length > 0) {
    throw new CliError(`Unknown argument "${parsed.positionals[0]}".`, {
      hint: "Run `aiand login --help` to see its flags.",
    });
  }

  const pasteMode = bool(parsed, "paste") || bool(parsed, "with-token");
  const profile = await resolveProfileWithPolicy(str(parsed, "profile"), readPolicy);

  // CI mode: the environment key is the session — nothing stored, nothing done.
  // Whitespace-only reads as unset (same normalization as openSession).
  if (process.env.AIAND_API_KEY?.trim()) {
    if (bool(parsed, "json")) {
      return json({ version: 1, profile: profile.name, source: CREDENTIAL_SOURCE.ENV });
    }
    out(
      style.yellow(
        msg(
          "AIAND_API_KEY is set — using it as the session. Nothing stored.",
          "AIAND_API_KEY が設定されているため、そのキーをセッションとして使用します（保存は行いません）。",
        ),
      ),
    );
    return;
  }

  const existing = await loadCredential(profile.name);
  if (!bool(parsed, "force") && existing) {
    if (isInteractive()) {
      const email = safeLine(existing.user?.email ?? msg("unknown", "不明"));
      const again = await confirm(
        msg(
          `Profile ${profile.name} is already signed in as ${email}. Sign in again and replace it?`,
          `プロファイル ${profile.name} は既に ${email} としてサインイン済みです。再サインインして上書きしますか？`,
        ),
        {
          default: false,
        },
      );
      if (!again) {
        if (bool(parsed, "json")) {
          return json({ version: 1, profile: profile.name, source: classifySource(existing) });
        }
        out(msg("Keeping the existing session.", "既存のセッションを維持します。"));
        return;
      }
    } else {
      throw new CliError(
        msg(
          `Profile "${profile.name}" is already signed in.`,
          `プロファイル "${profile.name}" は既にサインイン済みです。`,
        ),
        {
          hint: msg(
            "Run `aiand whoami` to see who, or `aiand login --force` to replace it.",
            "確認するには `aiand whoami`、上書きするには `aiand login --force` を実行してください。",
          ),
        },
      );
    }
  }

  let replaced: ReplacedSignIn | null = existing
    ? await noteReplacedSignIn(profile.name, existing)
    : null;
  // What the save overwrote, not what was read above: a rotation elsewhere in
  // between leaves the old refresh token stale and the rotated key live. With
  // nothing overwritten, a sign-out elsewhere may not have revoked the old key,
  // so it is still retired; the issuer answers 200 for a token already revoked.
  const onReplace: OnReplace = async (overwritten) => {
    if (!replaced || !overwritten) return;
    if (overwritten.access_token === replaced.previous.access_token) return;
    try {
      replaced = await noteReplacedSignIn(profile.name, overwritten);
    } catch {
      replaced = { profile: profile.name, previous: overwritten, binding: null };
    }
  };

  // A step that fails after the new sign-in is stored must not skip retiring the old one.
  let failure: unknown;
  try {
    await signIn();
  } catch (error) {
    failure = error;
  }
  if (replaced) await retireReplacedSignIn(replaced, { keepRemote: bool(parsed, "keep-remote") });
  if (failure !== undefined) throw failure;

  async function signIn(): Promise<void> {
    if (pasteMode) {
      await signInWithVersion(pasteLogin, {
        profile: profile.name,
        fromStdin: bool(parsed, "with-token"),
        interactive: bool(parsed, "paste"),
        json: bool(parsed, "json"),
        onReplace,
      });
    } else if (isInteractive()) {
      await signInWithVersion(browserLogin, {
        profile: profile.name,
        json: bool(parsed, "json"),
        onReplace,
      });
    } else {
      await signInWithVersion(deviceLogin, {
        profile: profile.name,
        json: bool(parsed, "json"),
        onReplace,
      });
    }
  }
}
