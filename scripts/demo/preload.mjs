// Loaded into every `aiand` process of a demo scene through NODE_OPTIONS.
//
// 1. test/net-guard.mjs: any fetch or TLS dial to a non-loopback host fails as
//    if offline, so a scene can only ever reach the demo gateway.
// 2. process.platform reads "linux": the scenes are recorded in a Linux
//    container, and pinning it keeps golden transcripts made on macOS
//    identical to the recordings and to CI (platform-specific hints, such as
//    how to install an agent, would otherwise differ).
// 3. Managed policy isolation: outside the root Linux container, reads of
//    /etc/aiand/policy.json are redirected to AIAND_DEMO_POLICY_FILE (when
//    set to a valid regular policy.json owned by this user and not
//    group/world-writable, with uid/gid presented as root), or fail with
//    ENOENT when unset, so a host managed policy never affects transcripts
//    and symlinks / foreign files cannot be spoofed as root-owned policy.
import { createRequire, syncBuiltinESMExports } from "node:module";
import { basename, isAbsolute, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

await import("../../test/net-guard.mjs");

Object.defineProperty(process, "platform", { value: "linux", enumerable: true });

const LINUX_POLICY_PATH = "/etc/aiand/policy.json";
const MAX_POLICY_BYTES = 64 * 1024;
const policyFile = process.env.AIAND_DEMO_POLICY_FILE;
const isRootContainer = !policyFile && process.getuid?.() === 0;

function isPolicyPath(path) {
  let text;
  if (typeof path === "string") text = path;
  else if (Buffer.isBuffer(path)) text = path.toString("utf8");
  else if (path instanceof URL && path.protocol === "file:") {
    try {
      text = fileURLToPath(path);
    } catch {
      return false;
    }
  } else {
    return false;
  }
  return posix.normalize(text) === LINUX_POLICY_PATH;
}

function makeErrno(code, message) {
  return Object.assign(new Error(message), { code });
}

function isSafePolicyTarget(path) {
  return (
    typeof path === "string" &&
    path.length > 0 &&
    isAbsolute(path) &&
    resolve(path) === path &&
    basename(path) === "policy.json"
  );
}

function isTrustedPolicyStat(stats) {
  if (!stats?.isFile() || stats.nlink !== 1 || stats.size > MAX_POLICY_BYTES) return false;
  const uid = process.getuid?.();
  if (uid !== undefined && stats.uid !== uid && stats.uid !== 0) return false;
  if (uid !== undefined && (stats.mode & 0o022) !== 0) return false;
  return true;
}

if (!isRootContainer) {
  const fs = createRequire(import.meta.url)("node:fs");
  const { constants } = fs;
  const realLstat = fs.lstatSync;
  const realOpen = fs.openSync;
  const realFstat = fs.fstatSync;
  const realClose = fs.closeSync;
  const realRead = fs.readFileSync;
  const validTarget = isSafePolicyTarget(policyFile);

  fs.lstatSync = function demoLstat(path, ...rest) {
    if (!isPolicyPath(path)) return realLstat.call(fs, path, ...rest);
    if (!policyFile) {
      if (rest[0]?.throwIfNoEntry === false) return undefined;
      throw makeErrno("ENOENT", `ENOENT: no such file or directory, lstat '${LINUX_POLICY_PATH}'`);
    }
    if (!validTarget) {
      throw makeErrno("EACCES", `EACCES: invalid demo policy path for '${LINUX_POLICY_PATH}'`);
    }
    const stats = realLstat.call(fs, policyFile, ...rest);
    if (!stats) return stats;
    if (!isTrustedPolicyStat(stats)) return stats;
    return Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, { uid: 0, gid: 0 });
  };

  fs.readFileSync = function demoRead(path, ...rest) {
    if (!isPolicyPath(path)) return realRead.call(fs, path, ...rest);
    if (!policyFile) {
      throw makeErrno("ENOENT", `ENOENT: no such file or directory, open '${LINUX_POLICY_PATH}'`);
    }
    if (!validTarget) {
      throw makeErrno("EACCES", `EACCES: invalid demo policy path for '${LINUX_POLICY_PATH}'`);
    }
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    const fd = realOpen.call(fs, policyFile, flags);
    try {
      const stats = realFstat.call(fs, fd);
      if (!isTrustedPolicyStat(stats)) {
        throw makeErrno("EACCES", `EACCES: untrusted demo policy file for '${LINUX_POLICY_PATH}'`);
      }
      return realRead.call(fs, fd, ...rest);
    } finally {
      realClose.call(fs, fd);
    }
  };
  syncBuiltinESMExports();
}
