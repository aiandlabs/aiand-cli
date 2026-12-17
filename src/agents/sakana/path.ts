import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, sep } from "node:path";
import { absolutePathOnly } from "../../cli/spawn-env.js";
import { takeFlagValues } from "../launch.js";

function canonical(path: string): string | undefined {
  try {
    return realpathSync.native(path);
  } catch {
    return undefined;
  }
}

// Sakana runs Git before asking about project trust. Exclude project tools
// from the whole launch, including aiand's binary and keychain lookups.
export async function withLaunchPath(args: string[], launch: () => Promise<void>): Promise<void> {
  if (process.platform === "win32") return launch();
  const { values } = takeFlagValues(args, ["-C", "--cwd", "--cd"]);
  for (const arg of args) {
    if (/^-C[^=]/.test(arg)) values.push(arg.slice(2));
  }
  const home = canonical(homedir());
  const roots = new Set<string>();
  for (const path of [process.cwd(), ...values]) {
    const dir = canonical(path);
    if (!dir || dir === home || dir === sep) continue;
    roots.add(dir);
    // Package runners can put an ancestor's node_modules/.bin on PATH.
    for (let root = dir; root !== home && root !== sep; root = dirname(root)) {
      if (existsSync(join(root, ".git"))) {
        roots.add(root);
        break;
      }
    }
  }
  const original = process.env.PATH;
  const safe = absolutePathOnly(original)
    .split(delimiter)
    .filter((dir) => {
      const real = canonical(dir);
      if (!real) return false;
      for (const root of roots) {
        if (real === root || real.startsWith(root + sep)) return false;
      }
      return true;
    });
  try {
    process.env.PATH = absolutePathOnly(safe.join(delimiter));
    await launch();
  } finally {
    if (original === undefined) delete process.env.PATH;
    else process.env.PATH = original;
  }
}
