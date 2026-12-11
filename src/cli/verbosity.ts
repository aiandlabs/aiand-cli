import { CliError } from "./errors.js";

const VERBOSITY_LEVELS = ["quiet", "normal", "verbose"] as const;
export type Verbosity = (typeof VERBOSITY_LEVELS)[number];

export function isVerbosity(value: unknown): value is Verbosity {
  return typeof value === "string" && (VERBOSITY_LEVELS as readonly string[]).includes(value);
}

export function parseVerbosity(value: unknown, source: string): Verbosity {
  if (isVerbosity(value)) return value;
  throw new CliError(`Invalid verbosity "${String(value)}" from ${source}.`, {
    hint: `Valid values: ${VERBOSITY_LEVELS.join(", ")}.`,
  });
}

/**
 * Resolve effective compliance/drift verbosity.
 * Precedence: CLI flags (--verbose / --quiet) > AIAND_VERBOSITY > managed
 * policy verbosity > stored profile verbosity > "normal".
 */
export function resolveVerbosity(options: {
  flagQuiet?: boolean;
  flagVerbose?: boolean;
  policyVerbosity?: Verbosity;
  profileVerbosity?: Verbosity;
  env?: NodeJS.ProcessEnv;
}): Verbosity {
  if (options.flagQuiet && options.flagVerbose) {
    throw new CliError("Pass either --quiet or --verbose, not both.");
  }
  if (options.flagVerbose) return "verbose";
  if (options.flagQuiet) return "quiet";
  const envVal = (options.env ?? process.env).AIAND_VERBOSITY?.trim();
  if (envVal) return parseVerbosity(envVal, "AIAND_VERBOSITY");
  if (options.policyVerbosity !== undefined) return options.policyVerbosity;
  if (options.profileVerbosity !== undefined) return options.profileVerbosity;
  return "normal";
}
