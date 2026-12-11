import { toolCallingCatalog } from "../agents/catalog.js";
import {
  type AgentCompliance,
  buildComplianceContext,
  inspectAllCompliance,
} from "../agents/compliance.js";
import { formatDriftNotice } from "../agents/drift-ui.js";
import { AGENTS, findAgent } from "../agents/registry.js";
import { type AgentStatusResult, agentStatus, resolveSignedInCatalog } from "../agents/setup.js";
import { authStatus } from "../auth/identity.js";
import { requireSessionKey } from "../auth/session.js";
import { bool, parse, str } from "../cli/args.js";
import { CliError, EXIT } from "../cli/errors.js";
import { err, fields, json, out, safeLine, style, styled, table } from "../cli/output.js";
import { resolveVerbosity, type Verbosity } from "../cli/verbosity.js";
import { resolveProfile } from "../config.js";
import { applyManagedBaseUrl } from "../endpoint-policy.js";
import { type LoadedPolicy, readManagedPolicy } from "../policy.js";
import { stateLabel } from "./agent.js";

const STATUS_CATALOG_TIMEOUT_MS = 3_000;

export const help = `${style.bold("aiand status")} -- sign-in state at a glance

Usage
  aiand status [options]

Options
      --json              machine-readable output
      --local             read the cached identity without calling the API
      --verbose           show full compliance and slot breakdown for wired agents
  -q, --quiet             minimal notices
      --profile <name>    inspect a specific profile
  -h, --help              show this help

Exit codes
  0  signed in, or the gateway could not be reached (sign-in unknown,
     so scripts must not treat it as signed out)
  1  not signed in

Shows who you are signed in as, where the active key comes from, which
storage tier holds it, and whether coding agents are wired to ai&.`;

export async function run(
  argv: string[],
  readPolicy: () => Promise<LoadedPolicy> = readManagedPolicy,
): Promise<void> {
  const parsed = parse(argv, {
    local: { type: "boolean", default: false },
    verbose: { type: "boolean", default: false },
    quiet: { type: "boolean", short: "q", default: false },
  });
  if (bool(parsed, "help")) return out(help);
  if (parsed.positionals.length > 0) {
    throw new CliError(`Unknown argument "${parsed.positionals[0]}".`, {
      hint: "Run `aiand status --help` to see its flags.",
    });
  }

  const policy = await readPolicy();
  const profileName = str(parsed, "profile");
  applyManagedBaseUrl(policy);
  const profile = resolveProfile(profileName);
  const verbosity = resolveVerbosity({
    flagQuiet: bool(parsed, "quiet"),
    flagVerbose: bool(parsed, "verbose"),
    policyVerbosity: policy.settings.verbosity,
    profileVerbosity: profile.verbosity,
  });
  const local = bool(parsed, "local");
  const [auth, agents] = await Promise.all([
    authStatus({
      profile: profileName,
      local,
    }),
    Promise.all(AGENTS.map((adapter) => agentStatus(adapter))),
  ]);

  if (!local && auth.signed_in && auth.reachable && agents.some((a) => a.state === "on")) {
    const complianceMap = await fetchComplianceMap(profileName, profile.apiUrl, policy);
    if (complianceMap) {
      for (const agent of agents) {
        const compliance = complianceMap.get(agent.agent);
        if (compliance) agent.compliance = compliance;
      }
    }
  }

  if (bool(parsed, "json")) {
    json({ version: 1, auth, agents, locks: policy.sources });
    // Set the exit code and return rather than throw, so stdout stays pure
    // JSON. Only a reachable signed-out profile exits 1.
    if (!auth.signed_in && auth.reachable) process.exitCode = EXIT.ERROR;
    return;
  }

  if (!auth.reachable) {
    // Present-but-unreachable: exit 0 so scripts gating on this command do
    // not false-fail during an outage. The key is unverified, not absent.
    out(style.yellow("Gateway unreachable."));
    err(style.dim(auth.reason ? safeLine(auth.reason) : "Check your network and retry."));
    printManagedPolicy(policy);
    printAgents(agents, verbosity);
    return;
  }

  if (!auth.signed_in) {
    out(style.yellow("Not signed in."));
    err(style.dim(auth.reason ? safeLine(auth.reason) : "Run `aiand login` first."));
    printManagedPolicy(policy);
    printAgents(agents, verbosity);
    process.exitCode = EXIT.ERROR;
    return;
  }

  fields([
    ["email", auth.email || styled(style.dim, "unknown")],
    ["org", auth.org || styled(style.dim, "none")],
    ["profile", auth.profile],
    ["key", styled(style.dim, auth.key ?? "unknown")],
    ["source", styled(style.dim, auth.source ?? "unknown")],
    ["storage", styled(style.dim, auth.storage ?? "unknown")],
  ]);
  if (auth.storage_notice) err(style.yellow(`Note: ${auth.storage_notice}`));

  printManagedPolicy(policy);
  printAgents(agents, verbosity);
}

async function fetchComplianceMap(
  profileName: string | undefined,
  apiUrl: string,
  policy: LoadedPolicy,
): Promise<Map<string, AgentCompliance> | null> {
  try {
    const session = await requireSessionKey(profileName).catch(() => null);
    if (!session) return null;
    const signedIn = await resolveSignedInCatalog(session.key, apiUrl, {
      timeoutMs: STATUS_CATALOG_TIMEOUT_MS,
    });
    if (!signedIn) return null;
    const ctx = buildComplianceContext(
      toolCallingCatalog(signedIn.models),
      policy,
      signedIn.policyRestricted,
    );
    return await inspectAllCompliance(ctx);
  } catch {
    return null;
  }
}

function policyLabel(a: AgentStatusResult) {
  if (a.state !== "on") return styled(style.dim, "—");
  if (!a.compliance) return styled(style.dim, "unchecked");
  return a.compliance.state === "verified" ? style.green("verified") : style.yellow("needs sync");
}

function printManagedPolicy(policy: LoadedPolicy): void {
  const locks = Object.entries(policy.sources);
  if (locks.length === 0) return;
  out("");
  out(style.bold("Managed policy"));
  table(locks, [
    { header: "setting", value: ([setting]) => setting },
    { header: "locked by", value: ([, source]) => source },
  ]);
}

function printAgents(agents: AgentStatusResult[], verbosity: Verbosity): void {
  if (agents.length === 0) return;
  const hasCompliance = agents.some((a) => a.compliance !== undefined);
  out("");
  table(agents, [
    { header: "agent", value: (a) => a.agent },
    { header: "state", value: (a) => stateLabel(a.state) },
    { header: "model", value: (a) => a.model || "—" },
    ...(hasCompliance
      ? [{ header: "policy", value: (a: AgentStatusResult) => policyLabel(a) }]
      : []),
    {
      header: "binary",
      value: (a) =>
        a.installed ? (a.binary ?? "yes") : styled(style.dim, `install: ${installCmd(a)}`),
    },
  ]);

  const drifted = agents.filter((a) => a.compliance?.state === "drifted");
  if (drifted.length > 0) {
    for (const row of drifted) {
      const adapter = findAgent(row.agent);
      if (!adapter || !row.compliance) continue;
      if (row.compliance.blockedSlots.length > 0) {
        for (const line of formatDriftNotice(adapter, row.compliance, verbosity)) err(line);
      } else if (verbosity === "verbose" && row.compliance.prunedPickerModels.length > 0) {
        err(
          style.dim(
            `[${row.agent}] Picker has ${row.compliance.prunedPickerModels.length} disallowed model(s): ${row.compliance.prunedPickerModels.map(safeLine).join(", ")}`,
          ),
        );
      }
    }
    err(style.dim("Run `aiand sync` to review and update wired agent configs."));
  }
}

function installCmd(a: AgentStatusResult): string {
  const adapter = AGENTS.find((entry) => entry.id === a.agent);
  return adapter?.install.command ?? "";
}
