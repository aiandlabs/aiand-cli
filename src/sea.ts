import { isSea } from "node:sea";

/** Safe check for Node's Single Executable Application runtime. */
export function isSeaRuntime(): boolean {
  try {
    return isSea();
  } catch {
    return false;
  }
}
