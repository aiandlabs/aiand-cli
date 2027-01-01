import { simpleKey } from "./toml.js";

const SETTING = "check_for_update_on_startup";
const SUPPRESS = ["-c", `${SETTING}=false`];

/** A user-supplied config option can occur after the launcher options. Replace
 * this one setting where it occurs, preserving all other options and operands. */
export function startupArgs(
  prefix: string[],
  args: readonly string[] = [],
  telemetry?: boolean,
): { args: string[]; passthrough?: string[] } {
  if (telemetry !== false) return { args: prefix };
  const passthrough: string[] = [];
  let replaced = false;
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--") {
      passthrough.push(...args.slice(i));
      break;
    }
    const separate = token === "-c" || token === "--config";
    const assignment = separate ? args[i + 1] : /^(?:--config=|-c=?)(.+)$/s.exec(token)?.[1];
    if (assignment && simpleKey(assignment) === SETTING) {
      if (!replaced) passthrough.push(...SUPPRESS);
      replaced = true;
      if (separate) i++;
    } else {
      passthrough.push(token);
    }
  }
  return replaced ? { args: prefix, passthrough } : { args: [...prefix, ...SUPPRESS] };
}
