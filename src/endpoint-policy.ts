import { CliError } from "./cli/errors.js";
import {
  assertHttpsBaseUrl,
  assertNoV1Suffix,
  type ResolvedProfile,
  resolveProfile,
  trimSlash,
} from "./config.js";
import { type LoadedPolicy, readManagedPolicy } from "./policy.js";

export function applyManagedBaseUrl(policy: LoadedPolicy): void {
  const baseUrl = policy.settings.baseUrl;
  if (baseUrl === undefined) return;
  try {
    assertHttpsBaseUrl(baseUrl);
    assertNoV1Suffix(baseUrl);
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    throw new CliError(
      `Managed policy "${policy.sources.baseUrl}" has an invalid "baseUrl" setting.`,
      { hint: error.hint },
    );
  }
  const managedBaseUrl = trimSlash(baseUrl);
  process.env.AIAND_BASE_URL = managedBaseUrl;
  process.env.AIAND_AUTH_URL = managedBaseUrl;
}

export async function resolveProfileWithPolicy(
  override?: string,
  readPolicy: () => Promise<LoadedPolicy> = readManagedPolicy,
): Promise<ResolvedProfile> {
  applyManagedBaseUrl(await readPolicy());
  return resolveProfile(override);
}
