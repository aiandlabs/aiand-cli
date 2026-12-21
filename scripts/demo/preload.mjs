// Loaded into every `aiand` process of a demo scene through NODE_OPTIONS.
//
// 1. test/net-guard.mjs: any fetch or TLS dial to a non-loopback host fails as
//    if offline, so a scene can only ever reach the demo gateway.
// 2. process.platform reads "linux": the scenes are recorded in a Linux
//    container, and pinning it keeps golden transcripts made on macOS
//    identical to the recordings and to CI (platform-specific hints, such as
//    how to install an agent, would otherwise differ).
// 3. AIAND_DEMO_POLICY_FILE (set by sandbox.mjs for every scene outside a
//    root Linux container): /etc/aiand/policy.json reads come from that path
//    (owned by "root" when present, ENOENT when absent), so a host managed
//    policy cannot affect demo transcripts. In the VHS container the scene
//    writes the real /etc/aiand/policy.json instead and this hook stays off.
import { createRequire, syncBuiltinESMExports } from "node:module";

await import("../../test/net-guard.mjs");

Object.defineProperty(process, "platform", { value: "linux", enumerable: true });

const policyFile = process.env.AIAND_DEMO_POLICY_FILE;
if (policyFile) {
  const LINUX_POLICY_PATH = "/etc/aiand/policy.json";
  const fs = createRequire(import.meta.url)("node:fs");
  const realLstat = fs.lstatSync;
  const realRead = fs.readFileSync;
  fs.lstatSync = function demoLstat(path, ...rest) {
    if (path !== LINUX_POLICY_PATH) return realLstat.call(fs, path, ...rest);
    const stats = realLstat.call(fs, policyFile, ...rest);
    return Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, { uid: 0, gid: 0 });
  };
  fs.readFileSync = function demoRead(path, ...rest) {
    return realRead.call(fs, path === LINUX_POLICY_PATH ? policyFile : path, ...rest);
  };
  syncBuiltinESMExports();
}
