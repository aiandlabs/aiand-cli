import type { RequestOptions } from "../api/client.js";
import type { Model } from "../api/models.js";
import { CliError } from "../cli/errors.js";

/** Thrown by `refreshKey` when the rotation was saved for later rather than lost. */
export class KeyRefreshDeferredError extends CliError {}

export type Verb = "on" | "off" | "status";

export type DetectResult = { installed: boolean; path: string | null };

export type AgentBinaryPinResult = {
  pinnedVersion: string | null;
  observedVersion: string | null;
  versionMatchesPin: boolean | null;
  pinnedSha256: string | null;
  observedSha256: string | null;
  sha256MatchesPin: boolean | null;
};

export type ProbeResult = {
  active: boolean; // aiand routing live, ground truth from real files
  model: string | null;
  /** A known reason the wired agent still cannot work, for status to show. */
  warnings?: string[];
  /** An unreadable config is diagnostically unknown, not a clean off. */
  statusError?: { message: string; hint: string };
  /** The configured base URL, when it differs from the one recorded by `on`. */
  changedOutsideAiand?: { baseUrl: string };
};
/** What an adapter's own read of an active config yields: the probe, plus the base URL baked into it. */
export type ProbeDetail = ProbeResult & { baseUrl?: string };
export type EnableInput = {
  apiKey: string; // resolved session key, baked literal
  model: string; // resolved default or --model
  pinModel?: boolean; // --model was passed (not native): the adapter pins it where it keeps its model
  fastModel?: string; // --fast-model (adapters with fastModelFlag): the one other model the user asked for
  profileModel?: string; // the profile's default, for adapters with their own default order
  profileName: string; // the aiand profile, for adapters that ask aiand for the key themselves
  catalog: Model[]; // live /v1/models
  baseUrl: string; // API origin (api.json fetches)
  /** Only explicit false requests nonessential-telemetry/discovery suppression.
   * Absent or true must never relax protections the agent already applies. */
  telemetry?: boolean;
  /** Managed policy `requireClaudeSandbox: true` locks Claude's subprocess credential scrub on. */
  requireClaudeSandbox?: boolean;
};

export type ModelSlots = {
  slots: { key: string; label: string; model: string | null }[];
  warnings: string[];
};

type PickerInspection = {
  /** Model ids present in the baked picker/list that are not in the allowed catalog. */
  disallowedModels: string[];
  /** True when the baked picker/list differs from what the allowed catalog should show. */
  stale: boolean;
};

export type RefreshModelsInput = {
  /** Allowed tool-calling catalog for the signed-in org intersected with managed policy. */
  catalog?: Model[];
};

export type EnableResult = {
  model: string; // the model now in effect, in the agent's own ref format
  catalogModel?: string; // its ai& catalog id, when it is one of ours
  filesWritten: string[];
  warnings?: string[];
};

export type DisableInput = {
  loggingOut?: string; // the aiand profile being logged out, when logout calls
  loggingOutOrigin?: string; // the wired API origin for a non-active logout check
  lockWaitMs?: number; // give up on a busy agent lock after this long; unset uses the agent's default
};

export type DisableResult = {
  stripped: boolean;
  notes?: string[];
  warnings?: string[];
};

/** Everything a one-process session launcher needs to build its injection. */
export type SessionLaunchInput = {
  // Keep the resolved key out of the child environment except for Codex
  // (AIAND_API_KEY for env-key sessions).
  apiKey: string;
  /** Send through the signed-in session without passing refresh credentials to an adapter. */
  gatewayRequest: (options: RequestOptions) => Promise<Response>;
  model: string | undefined; // --model, catalog-validated; undefined = adapter picks
  fastModel?: string; // --fast-model, catalog-validated (adapters with fastModelFlag)
  profileModel?: string; // the profile's default, for adapters that must bake a concrete model
  profileName: string; // the aiand profile, for adapters that ask aiand for the key themselves
  catalog: Model[]; // allowed tool-calling models
  baseUrl?: string; // --base-url override; adapters fall back to their default
  /** Only explicit false requests nonessential-telemetry/discovery suppression.
   * Absent or true must never relax protections the agent already applies. */
  telemetry?: boolean;
  /** Omit the Claude Code `sandbox` block and disable env scrubbing for this session (`--no-sandbox`). */
  noSandbox?: boolean;
  /** Allow project `.claude` hooks for this session only (`--allow-project-hooks`). */
  allowProjectHooks?: boolean;
  /** Managed policy `requireClaudeSandbox: true` keeps Claude's subprocess credential scrub on. */
  requireClaudeSandbox?: boolean;
  args?: string[]; // agent passthrough after launchModelFlags are lifted (an alias --model stays)
};

type SessionLaunch = {
  env: Record<string, string>; // added to child env
  args?: string[]; // extra CLI args before passthrough
  // Passthrough flags the adapter must own: user-supplied `--flag value`
  // and `--flag=value` forms of these are dropped so the launcher's
  // routing cannot be overridden. Everything else passes verbatim.
  stripPassthroughFlags?: string[];
  /** Inherited names read from the user's config to drop before injection. */
  stripEnv?: string[];
  // Always run by the launcher after the child exits, success or failure:
  // remove throwaway overlays, close ephemeral servers. The launcher owns
  // this lifecycle because sessionLaunch is async — ephemeral servers can
  // bind before returning, so no pre-spawn hook is needed.
  cleanup?: () => Promise<void>;
};

type OpenExtras = {
  env?: Record<string, string>;
  args?: string[];
};

/** Options for the pre-write guards. */
type GuardOptions = { force: boolean };

export type AgentAdapter = {
  id: string; // short: "opencode"
  label: string; // "OpenCode"
  bin: string; // PATH binary: "opencode"
  install: { command: string; url: string };
  aliases?: string[];
  pinnedVersion?: string;
  pinnedSha256?: () => string | undefined;
  detect(): DetectResult; // which/where probe
  managedFiles(): string[]; // absolute paths this adapter touches
  /** Absolute paths additive to managedFiles(), consumed only by logoutAll()'s post-cleanup known-key scan. */
  // Never used for snapshot creation or restore --force.
  keyScanFiles?(): string[];
  carriesWiring?(text: string): boolean; // a managed file's text holds our marker
  // ^ Such a file is never snapshotted: it is not a pre-aiand state. Keys are
  // checked separately, so an adapter without a marker leaves this out.
  probe(): Promise<ProbeResult>; // read real config, no flags trusted
  modelSlots?(): Promise<ModelSlots | undefined>;
  // ^ Every model the wired config can send requests to, and a warning for
  // each one the user did not choose. Undefined when not wired.
  inspectPicker?(allowedCatalog: readonly Model[]): Promise<PickerInspection | undefined>;
  // ^ Check whether a baked picker or model map contains models not in allowedCatalog.
  fastModelFlag?: boolean; // accepts --fast-model (a separate model for background calls)
  noSandboxFlag?: boolean; // accepts --no-sandbox on one-session launches (Claude Code)
  allowProjectHooksFlag?: boolean; // accepts --allow-project-hooks on one-session launches (Claude Code)
  launchModelFlags?: readonly string[];
  // ^ The agent's own flags naming its model. A session launch takes their
  // value from the passthrough as its --model, so every slot follows it.
  passesLaunchModel?(value: string): boolean;
  // ^ A launch-model value the agent resolves itself (an alias): it stays in
  // the passthrough.
  enable(input: EnableInput): Promise<EnableResult>;
  enableGuard?(opts: GuardOptions): Promise<void>;
  // ^ Runs inside agentOn, before the snapshot + enable(). Adapters whose
  // target app holds config in memory refuse the write while the app is
  // running; --force (parsed by the command layer) escapes every guard.
  offGuard?(opts: GuardOptions): Promise<void>;
  // ^ Same refusal for `off`: the app rewrites its config file from memory on
  // exit, which would clobber the subtractive strip. Only adapters whose
  // target app holds the config in memory define one.
  shadowEnv?: string[]; // child-env names the launcher deletes for this agent
  // ^ Adapters that route outside the child env (an overlay file) list the
  // inherited names that would shadow or confuse that routing.
  allowUnpinnedModel?: boolean; // "--model native" skips catalog validation
  // ^ Adapters that read "native" as "leave the model unpinned" opt in;
  // every other adapter keeps the catalog-membership error for it.
  withLaunchPath?(args: string[], launch: () => Promise<void>): Promise<void>;
  // ^ Restrict PATH before binary detection and credential lookup.
  infoFlags?: readonly string[]; // standalone native help/version flags that need no session
  /** Check the policy-filtered catalog before starting the native program. */
  validateSessionCatalog?(catalog: Model[]): void;
  sessionLaunch?(input: SessionLaunchInput): Promise<SessionLaunch>;
  openExtras?(input: {
    args: string[];
    profileModel?: string;
    telemetry?: boolean;
  }): Promise<OpenExtras>;
  refreshModels?(input?: RefreshModelsInput): Promise<string[]>;
  // ^ Bring a baked model map or picker up to the org's allowed catalog,
  // touching nothing else and leaving a user-edited block alone. Never throws;
  // resolves notes to print (empty when nothing needed saying).
  disable(input?: DisableInput): Promise<undefined | DisableResult>;
  // ^ Subtract marked aiand writes; never a snapshot rewind.
  bakedBaseUrl?(): Promise<string | undefined>;
  // ^ The base URL baked into the agent's active config, read from the real
  // files, or undefined when the config is not ours or unreadable. Rebake
  // judges an agent `on` never recorded by this, so an adapter that bakes a
  // key leaves it out only if it cannot tell where the config points.
  refreshKey?(input: { apiKey: string; previousKey?: string; profile?: string }): Promise<boolean>;
  // ^ Swap ONLY the baked API-key literal in an already-active config, leaving
  // (with `previousKey`: only when that exact key is the one baked)
  // model ids and every unrelated key/byte untouched. Idempotent: a
  // config whose key already matches is a no-op. Resolves whether a marked
  // config was found (touched), so unmarked files stay silent. An adapter that
  // bakes a key but cannot swap it leaves this out, and rebake tells the user
  // to re-run `aiand <id> on`; one that bakes no key at all (Codex asks
  // `aiand key export`) defines it as `false` so rebake stays silent.
  restoreUnsupported?: string;
  // ^ Why `restore --force` cannot put this agent back byte for byte, for
  // adapters whose config shares a file with the app's own data (the
  // Copilot app's data.db). `restore` refuses with it instead of claiming a
  // restore it did not do.
  launcherOnly?: boolean; // adapters with session-only routing: on/off unsupported
  configOnly?: boolean; // adapters whose agent is a GUI app: open wires but never spawns
  openLaunchesSession?: boolean; // bare `aiand <id>` runs one session (run-agent), never `on`
  surfaces?(): Array<{ name: string; path: string | null }>;
  // ^ The programs that read this adapter's wiring, when there is more than
  // one (OpenCode: the terminal program and the desktop app). `status`
  // lists each with where it is installed.
  appOnlyOpen?(): string | undefined;
  // ^ A message when only the adapter's desktop app is installed: `open`
  // wires, prints it, and spawns nothing.
  helpScope?: string;
  // ^ A paragraph for `aiand <id> --help` saying which program each command
  // affects, when the agent ships as more than one.
};
