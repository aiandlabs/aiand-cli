/**
 * Minimal zero-dependency localization for user-facing CLI output.
 *
 * Commands, flags, exit codes, config paths, and `--json` keys remain English
 * across locales so scripts and the 1.0 CLI contract stay invariant.
 */

export type Locale = "en" | "ja";

let activeLocale: Locale | undefined;

export function isLocale(value: unknown): value is Locale {
  return value === "en" || value === "ja";
}

/**
 * Map a POSIX/BCP-47 locale tag (for example `ja`, `ja_JP.UTF-8`, `ja-JP`,
 * `en_US.UTF-8`) to a supported CLI locale, or undefined when unrecognized or
 * neutral (`C`, `POSIX`, empty).
 */
export function normalizeLocale(raw: string | undefined): Locale | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed === "c" || trimmed === "posix" || trimmed.startsWith("c.")) {
    return undefined;
  }
  const primary = trimmed.split(/[-_.@]/, 1)[0];
  if (primary === "ja" || primary === "jpn") return "ja";
  if (primary === "en" || primary === "eng") return "en";
  return undefined;
}

/** Strict parser for explicit `--lang` flags and `config set language`. */
export function parseStrictLocale(raw: string): Locale | undefined {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "en" || trimmed === "ja") return trimmed;
  return undefined;
}

export type ResolveLocaleInput = {
  flagLang?: string;
  env?: NodeJS.ProcessEnv;
  policyLanguage?: Locale;
  profileLanguage?: Locale;
  systemLocale?: string;
};

/**
 * Resolve the active CLI locale in strict precedence order:
 *   1. `--lang` flag
 *   2. `AIAND_LANG` environment variable
 *   3. Managed enterprise policy (`language`)
 *   4. Stored profile setting (`language`)
 *   5. OS/shell locale (`LC_ALL`, `LC_MESSAGES`, `LANG`, `Intl`)
 *   6. Default: `"en"`
 */
export function resolveLocale(input: ResolveLocaleInput = {}): Locale {
  const env = input.env ?? process.env;
  const fromFlag = normalizeLocale(input.flagLang);
  if (fromFlag) return fromFlag;
  const fromAiandEnv = normalizeLocale(env.AIAND_LANG);
  if (fromAiandEnv) return fromAiandEnv;
  if (input.policyLanguage && isLocale(input.policyLanguage)) return input.policyLanguage;
  if (input.profileLanguage && isLocale(input.profileLanguage)) return input.profileLanguage;
  for (const key of ["LC_ALL", "LC_MESSAGES", "LANG"] as const) {
    const raw = env[key];
    if (typeof raw === "string" && raw.trim().length > 0) {
      // POSIX precedence: a non-empty LC_ALL (including "C" / "POSIX") overrides
      // LC_MESSAGES and LANG rather than falling through to them.
      return normalizeLocale(raw) ?? "en";
    }
  }
  const system = input.systemLocale ?? Intl.DateTimeFormat().resolvedOptions().locale;
  return normalizeLocale(system) ?? "en";
}

export function setLocale(locale: Locale | undefined): void {
  activeLocale = locale;
}

export function getLocale(): Locale {
  return activeLocale ?? resolveLocale();
}

export function isJa(): boolean {
  return getLocale() === "ja";
}

/** Select localized copy for the active locale (`en` or `ja`). */
export function msg(en: string, ja: string): string {
  return getLocale() === "ja" ? ja : en;
}
