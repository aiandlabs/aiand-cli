// Stand-in for Linux `secret-tool` in a demo scene, so `aiand login` stores
// the demo key in a "keychain" the way it does on a desktop, instead of the
// plaintext-file fallback a container without Secret Service gets. Items live
// as files in AIAND_DEMO_KEYRING (inside the throwaway sandbox). Only the
// three calls src/secrets.ts makes are handled: store, lookup, clear.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const store = process.env.AIAND_DEMO_KEYRING;
if (!store) process.exit(1);
mkdirSync(store, { recursive: true });
const [command, ...rest] = process.argv.slice(2);
// secret-tool <command> [--label=…] service aiand account <account>
const account = rest[rest.indexOf("account") + 1] ?? "";
const file = join(store, Buffer.from(account).toString("hex"));

if (command === "store") {
  writeFileSync(file, readFileSync(0, "utf8"), { mode: 0o600 });
} else if (command === "lookup") {
  if (!existsSync(file)) process.exit(1);
  process.stdout.write(`${readFileSync(file, "utf8")}\n`);
} else if (command === "clear") {
  rmSync(file, { force: true });
} else {
  process.exit(1);
}
