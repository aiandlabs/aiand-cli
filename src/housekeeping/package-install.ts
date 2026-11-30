import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type LoadedPolicy, readManagedPolicy } from "../policy.js";

/** The file the MSI, MSIX and macOS packages put beside the executable. */
export const PACKAGE_MARKER = "aiand-package.json";

export type InstallPackage = "msi" | "msix" | "pkg";

/**
 * The operating-system package that installed the running executable, or
 * undefined for any other install. IT updates those copies by deploying a new
 * package, so the CLI does not offer an update of its own: the installer
 * scripts' `update` would put a second copy in the user's home.
 */
export function installPackage(
  execPath: string = process.execPath,
  readFile: (path: string) => string = (path) => readFileSync(path, "utf8"),
): InstallPackage | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFile(join(dirname(execPath), PACKAGE_MARKER)));
  } catch {
    return undefined;
  }
  const kind = (parsed as { package?: unknown } | null)?.package;
  return kind === "msi" || kind === "msix" || kind === "pkg" ? kind : undefined;
}

/**
 * Whether this run may show the update notice: never for a package install
 * (above), never when managed policy sets selfUpdate to false, and never when
 * the policy cannot be read, since a run that cannot read it must not reach
 * for the network on its behalf.
 */
export async function updateNoticeAllowed(
  options: {
    installedBy?: () => InstallPackage | undefined;
    readPolicy?: () => Promise<LoadedPolicy>;
  } = {},
): Promise<boolean> {
  if ((options.installedBy ?? installPackage)() !== undefined) return false;
  try {
    const policy = await (options.readPolicy ?? readManagedPolicy)();
    return policy.settings.selfUpdate !== false;
  } catch {
    return false;
  }
}
