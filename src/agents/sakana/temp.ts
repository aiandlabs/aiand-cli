import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

// Derive the cleanup location from the requested name even if a link
// disappeared after a crash. Use a separate prefix so an ordinary aiand-*
// sweep in /tmp cannot claim another temporary directory's sessions.
export function sakanaFallback(requested: string) {
  if (process.platform === "win32") return undefined;
  const path = resolve(requested);
  const root = process.platform === "darwin" ? "/private/tmp" : "/tmp";
  if (path === "/tmp" || path === root) return undefined;
  const id = createHash("sha256").update(path).digest("hex").slice(0, 16);
  return { root, prefix: `sakana-aiand-${id}-` };
}

// A custom link must not decide where Sakana writes. Preserve the usual
// macOS aliases and pass the checked directory through to creation.
export async function sakanaTempDir() {
  const requested = tmpdir();
  const path = resolve(requested);
  const real = await realpath(requested);
  const systemAlias =
    process.platform === "darwin" && /^\/(var|tmp)(\/|$)/.test(path) && real === `/private${path}`;
  if (real !== path && !systemAlias) {
    const fallback = sakanaFallback(requested);
    if (fallback) return fallback;
  }
  return { root: real, prefix: "aiand-sakana-" };
}
