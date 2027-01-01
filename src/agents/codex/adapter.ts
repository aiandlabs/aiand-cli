import { lstat, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Model } from "../../api/models.js";
import { CliError } from "../../cli/errors.js";
import {
  agentHome,
  DEFAULT_BASE_URL,
  isRoutableBaseUrl,
  loadConfig,
  loadCredential,
  normalizeBaseUrl,
  storedBinding,
  trimSlash,
  writeFileAtomic,
} from "../../config.js";
import { existingFileMode } from "../../fsutil.js";
import { resolveDefault } from "../catalog.js";
import { detectBinary, findOnPath } from "../detect.js";
import { readTextIfExists } from "../managed-file.js";
import {
  clearAddedState,
  discardSnapshot,
  fileCreatedByUs,
  getAddedState,
  hasSnapshot,
  recordAddedState,
} from "../snapshot.js";
import type {
  AgentAdapter,
  DetectResult,
  DisableInput,
  DisableResult,
  EnableInput,
  EnableResult,
  ProbeDetail,
  ProbeResult,
  SessionLaunchInput,
} from "../types.js";
import { CODEX_ALL_FEATURE_KEYS, codexFeatures } from "./features.js";
import {
  foldDottedKeys,
  logicalLines,
  originalHeader,
  providerBaseUrls,
  readKeys,
  renderInline,
  renderTable,
  simpleKey,
  splitSections,
  type TomlSection,
  type TomlTable,
  updatePreference,
} from "./toml.js";

const CODEX_ID = "codex";
const CODEX_BIN = "codex";
const PROFILE = "aiand";
const PROVIDER_ID = "aiand";
const PROVIDER_TABLE = `model_providers.${PROVIDER_ID}`;
const AUTH_TABLE = `${PROVIDER_TABLE}.auth`;
// Also the ownership marker: --strict-config rejects unknown keys, so no marker key can be added.
const AUTH_COMMAND = "aiand";
const AUTH_ARGS = ["key", "export"];
const WIRE_API = "responses";
// ai& serves function tools only; a hosted tool fails the whole request.
const HOSTED_OFF: TomlTable = { web_search: "disabled" };
// Codex's built-in metrics exporter posts to ab.chatgpt.com independently of
// statsig_gates. A custom provider must not emit OpenAI telemetry either.
const OTEL: TomlTable = { metrics_exporter: "none" };
// Codex's product analytics go to chatgpt.com whenever Codex also holds an
// OpenAI sign-in, as a user's plain `codex` setup often does.
const ANALYTICS: TomlTable = { enabled: false };
const STARTUP_UPDATE_OVERRIDE = ["-c", "check_for_update_on_startup=false"];
const SHELL_ENV_FILTERS_TABLE = "shell_environment_policy.filters";
// Keep aiand's credentials in Codex's own environment, but not in the shell/tool
// subprocesses the model can reach. Do not widen this to Codex's pattern filters.
const AIAND_CREDENTIAL_FILTERS: TomlTable = {
  AIAND_API_KEY: "exclude",
  AIAND_SECRET_STORE_MASTER_KEY: "exclude",
};
// Codex's /model writes these into the profile: a pick, not an edit to ai&'s settings.
const PICK_KEYS = new Set(["model", "model_reasoning_effort", "plan_mode_reasoning_effort"]);
// Preferred over the catalog default, which can be the model's most expensive level.
const PREFERRED_EFFORT = "high";
const isProjectTable = (section: TomlSection): boolean => section.name.startsWith("projects.");

type CodexRecord = {
  path?: string;
  codexOwned?: string;
  previousUpdate?: string | null;
  // Codex writes `[projects."…"]` trust tables into the profile; these were there before `on`.
  userProjects?: string[];
};

const HEADER =
  "# Managed by aiand: `aiand codex off` removes it. Use with `codex --profile aiand`.\n";

function currentProfilePath(): string {
  const dir = process.env.CODEX_HOME || join(agentHome(), ".codex");
  return join(dir, `${PROFILE}.config.toml`);
}

const codexBaseUrl = (baseUrl?: string): string =>
  `${trimSlash(baseUrl ?? "") || DEFAULT_BASE_URL}/v1`;

/** What Codex runs for the key: the program and the arguments that precede `key export`. */
type AuthLauncher = { command: string; lead: string[] };

/** This install's entry point (`dist/index.js`), whichever way aiand was started. */
const AIAND_ENTRY = fileURLToPath(new URL("../../index.js", import.meta.url));

/**
 * What to bake as the auth command, or null when no aiand resolves outside
 * the current directory. Windows bakes `node` and the absolute entry script:
 * the `aiand.cmd` (or npm) shim would be run by cmd.exe, which tries Codex's
 * working directory, a project repo, before PATH for the `node` it falls back
 * to, and a bare `aiand` would search that directory too (Codex also spawns
 * without a PATHEXT lookup, so it misses `aiand.cmd`). POSIX keeps the bare
 * name so a Node version switch that moves aiand keeps working; execvp
 * reaches the working directory only through a PATH entry the user wrote.
 */
export function resolveAuthLauncher(
  platform: NodeJS.Platform = process.platform,
  find: (bin: string) => string | null = findOnPath,
  node: { execPath: string; entry: string } = { execPath: process.execPath, entry: AIAND_ENTRY },
): AuthLauncher | null {
  if (platform === "win32") return { command: node.execPath, lead: [node.entry] };
  return find(AUTH_COMMAND) === null ? null : { command: AUTH_COMMAND, lead: [] };
}

const spawnableByCodex = (command: unknown): boolean =>
  process.platform !== "win32" || (typeof command === "string" && /[\\/]/.test(command));

const programName = (command: unknown): string | null =>
  typeof command === "string"
    ? command
        .split(/[\\/]/)
        .at(-1)!
        .toLowerCase()
        .replace(/\.(?:cmd|exe|bat)$/, "")
    : null;

// `node <install>/dist/index.js`: how Windows reaches this aiand with no shim in between.
const isNodeEntryLaunch = (command: unknown, args: unknown[]): boolean =>
  programName(command) === "node" &&
  typeof args[0] === "string" &&
  args[0].replaceAll("/", "\\").toLowerCase().endsWith("\\dist\\index.js");

/** The arguments after the aiand program, or undefined when this is not aiand. */
function authArguments(auth: Record<string, unknown> | undefined): unknown[] | undefined {
  const args = auth?.args;
  if (!Array.isArray(args)) return undefined;
  if (programName(auth?.command) === AUTH_COMMAND) return args;
  return isNodeEntryLaunch(auth?.command, args) ? args.slice(1) : undefined;
}

// `/v1/responses` rejects a level the model does not publish, so one it does is always pinned.
function effortFor(model: Model | undefined, current?: unknown): string | undefined {
  const levels = model?.reasoning_efforts ?? [];
  if (levels.length === 0) return undefined;
  if (typeof current === "string" && levels.includes(current)) return current;
  if (levels.includes(PREFERRED_EFFORT)) return PREFERRED_EFFORT;
  const fallback = model?.reasoning_effort_default;
  return fallback && levels.includes(fallback) ? fallback : levels[0];
}

type Session = {
  model: string;
  effort?: string;
  // Plan Mode ignores `model_reasoning_effort` and falls back to `medium`, which most ai& models
  // don't publish.
  planEffort?: string;
  baseUrl?: string;
  telemetry?: boolean;
  auth: { command: string; args: string[] };
};

// `--for` names the origin Codex sends the key to, so `key export` can refuse a stored
// credential issued for another one. Without it a config wired by `AIAND_API_KEY=k aiand
// codex on --base-url B` would later pull the stored key to B.
const authArgs = (profileName: string | undefined, baseUrl: string | undefined): string[] => [
  ...AUTH_ARGS,
  ...(profileName ? ["--profile", profileName] : []),
  "--for",
  normalizeBaseUrl(trimSlash(baseUrl ?? "") || DEFAULT_BASE_URL),
];

function ownedTables(session: Session): [string, TomlTable][] {
  return [
    [
      "",
      {
        model: session.model,
        ...(session.effort ? { model_reasoning_effort: session.effort } : {}),
        ...(session.planEffort ? { plan_mode_reasoning_effort: session.planEffort } : {}),
        model_provider: PROVIDER_ID,
        ...HOSTED_OFF,
        ...(session.telemetry === false ? { check_for_update_on_startup: false } : {}),
      },
    ],
    [PROVIDER_TABLE, { name: "ai&", base_url: codexBaseUrl(session.baseUrl), wire_api: WIRE_API }],
    [AUTH_TABLE, session.auth],
    [SHELL_ENV_FILTERS_TABLE, AIAND_CREDENTIAL_FILTERS],
    ["features", codexFeatures()],
    ["otel", OTEL],
    ["analytics", ANALYTICS],
  ];
}

const OWNED_KEYS = new Map<string, Set<string>>([
  [
    "",
    new Set([
      "model",
      "model_reasoning_effort",
      "plan_mode_reasoning_effort",
      "model_provider",
      ...Object.keys(HOSTED_OFF),
    ]),
  ],
  [PROVIDER_TABLE, new Set(["name", "base_url", "wire_api"])],
  [AUTH_TABLE, new Set(["command", "args"])],
  [SHELL_ENV_FILTERS_TABLE, new Set(Object.keys(AIAND_CREDENTIAL_FILTERS))],
  ["features", CODEX_ALL_FEATURE_KEYS],
  ["otel", new Set(Object.keys(OTEL))],
  ["analytics", new Set(Object.keys(ANALYTICS))],
]);

function ownedKey(table: string, line: string): string | null {
  const key = simpleKey(line);
  return key !== undefined && OWNED_KEYS.get(table)?.has(key) ? key : null;
}

function theirLines(section: TomlSection, keep: (line: string) => boolean = () => false): string {
  return logicalLines(section.text)
    .filter((_line, index) => !(section.name && index === 0))
    .filter((line) => line !== HEADER && (ownedKey(section.name, line) === null || keep(line)))
    .join("")
    .replace(/\s+$/, "");
}

function ownedText(sections: TomlSection[]): string {
  return sections
    .filter((section) => OWNED_KEYS.has(section.name))
    .flatMap((section) =>
      logicalLines(section.text).filter((line) => {
        const key = ownedKey(section.name, line);
        return key !== null && !PICK_KEYS.has(key);
      }),
    )
    .map((line) => line.trim())
    .join("\n");
}

const hasContent = (text: string): boolean =>
  text.split("\n").some((line) => line.trim() !== "" && !line.trim().startsWith("#"));

function leftover(section: TomlSection, keep?: (line: string) => boolean): string {
  const lines = OWNED_KEYS.has(section.name) ? theirLines(section, keep) : section.text.trim();
  if (!hasContent(lines)) return "";
  const header = OWNED_KEYS.has(section.name) && section.name ? originalHeader(section) : "";
  return `${header}${lines.trim()}\n`;
}

type AuthPin = { profile: string | null; origin: string | null };

// Other args could select another credential, so they read as someone else's profile.
function authPin(keys: Record<string, Record<string, unknown>>): AuthPin | undefined {
  const args = authArguments(keys[AUTH_TABLE]);
  if (args === undefined) return undefined;
  if (!AUTH_ARGS.every((arg, index) => args[index] === arg)) return undefined;
  const pin: AuthPin = { profile: null, origin: null };
  let at = AUTH_ARGS.length;
  const value = (): string | undefined => {
    const next = args[at + 1];
    return typeof next === "string" && next !== "" ? next : undefined;
  };
  if (args[at] === "--profile") {
    pin.profile = value() ?? null;
    if (pin.profile === null) return undefined;
    at += 2;
  }
  if (args[at] === "--for") {
    pin.origin = value() ?? null;
    if (pin.origin === null) return undefined;
    at += 2;
  }
  return at === args.length ? pin : undefined;
}

const pinnedProfile = (keys: Record<string, Record<string, unknown>>): string | null | undefined =>
  authPin(keys)?.profile;

const markedByUs = (keys: Record<string, Record<string, unknown>>): boolean =>
  pinnedProfile(keys) !== undefined;

function routesElsewhere(sections: TomlSection[], keys: Record<string, Record<string, unknown>>) {
  if (markedByUs(keys)) return false;
  return (
    keys[""]?.model_provider !== undefined ||
    sections.some((section) => section.name === PROVIDER_TABLE || section.name === AUTH_TABLE)
  );
}

const routedByUs = (keys: Record<string, Record<string, unknown>>): boolean =>
  markedByUs(keys) &&
  spawnableByCodex(keys[AUTH_TABLE]?.command) &&
  isRoutableBaseUrl(keys[PROVIDER_TABLE]?.base_url);

const OWNED_TABLE_NAMES = new Set(OWNED_KEYS.keys());

const inCatalog = (catalog: Model[], id: unknown): id is string =>
  typeof id === "string" && catalog.some((model) => model.id === id);

async function readProfile(
  path = currentProfilePath(),
): Promise<{ raw: string; sections: TomlSection[] }> {
  const raw = await readTextIfExists(path);
  return { raw, sections: foldDottedKeys(splitSections(raw), OWNED_TABLE_NAMES) };
}

async function probeDetail(): Promise<ProbeDetail> {
  const { sections } = await readProfile();
  const keys = readKeys(sections);
  const active = routedByUs(keys);
  const model = keys[""]?.model;
  return {
    active,
    model: active && typeof model === "string" ? model : null,
    ...(active ? { baseUrl: String(keys[PROVIDER_TABLE]?.base_url) } : {}),
  };
}

async function probe(): Promise<ProbeResult> {
  const { active, model } = await probeDetail();
  return { active, model };
}

/**
 * The origin Codex sends `profileName`'s key to, read from a config that predates
 * `--for` (0.7 and earlier wrote none): its base_url, minus the `/v1` we appended.
 * Null when there is no such config, or it is not ours, unreadable, or pinned to
 * another profile; `key export` then judges by the profile's own binding.
 */
export async function legacyCodexOrigin(profileName: string): Promise<string | null> {
  try {
    const keys = readKeys((await readProfile()).sections);
    const pin = authPin(keys);
    if (!pin || pin.origin !== null) return null;
    if ((pin.profile ?? loadConfig().profile) !== profileName) return null;
    const baseUrl = keys[PROVIDER_TABLE]?.base_url;
    if (!isRoutableBaseUrl(baseUrl)) return null;
    return normalizeBaseUrl(String(baseUrl).replace(/\/v1\/*$/, ""));
  } catch {
    return null;
  }
}

async function enableGuard({ force }: { force: boolean }): Promise<void> {
  const path = currentProfilePath();
  const wired = (await getAddedState<CodexRecord>(CODEX_ID))?.path;
  // Moving on would replace the snapshot that is the only copy of the profile at the old path.
  if (wired && wired !== path && markedByUs(readKeys((await readProfile(wired)).sections))) {
    throw new CliError(`Codex is on at ${wired}.`, {
      hint: "Run aiand codex off first, then aiand codex on.",
    });
  }
  const { sections } = await readProfile();
  if (force || !routesElsewhere(sections, readKeys(sections))) return;
  throw new CliError(`${path} already routes Codex somewhere ai& does not manage.`, {
    hint: "Take it over with aiand codex on --force (aiand restore codex --force brings it back), or use aiand run-agent codex, which leaves it alone.",
  });
}

async function enable(input: EnableInput): Promise<EnableResult> {
  if (input.model === "native") {
    throw new CliError("Codex's own models are not on ai&.", {
      hint: "Pass --model with an ai& model id, or leave it out for the default.",
    });
  }
  const path = currentProfilePath();
  const { raw, sections } = await readProfile();
  const keys = readKeys(sections);
  const marked = markedByUs(keys);
  const prior = marked ? await getAddedState<CodexRecord>(CODEX_ID) : null;
  const userProjects = marked
    ? (prior?.userProjects ?? [])
    : sections.filter(isProjectTable).map((section) => section.name);
  const warnings: string[] = [];

  const current = keys[""]?.model;
  const keep = !input.pinModel && marked && inCatalog(input.catalog, current);
  const model = keep ? current : input.model;
  const launcher = resolveAuthLauncher();
  if (launcher === null) {
    warnings.push(
      "Codex runs `aiand key export` for the key, but aiand is not on PATH; run aiand codex on again once it is.",
    );
  }
  const origin = normalizeBaseUrl(trimSlash(input.baseUrl) || DEFAULT_BASE_URL);
  const stored = process.env.AIAND_API_KEY?.trim() ? await loadCredential(input.profileName) : null;
  const issuedFor = stored ? storedBinding(stored)?.api_url : undefined;
  if (issuedFor !== undefined && issuedFor !== origin) {
    warnings.push(
      `The login stored for "${input.profileName}" was issued for ${issuedFor}, not ${origin}, so \`aiand key export\` will refuse it for Codex. Keep AIAND_API_KEY exported where Codex runs, or sign in for ${origin} on its own profile.`,
    );
  }
  const catalogModel = input.catalog.find((entry) => entry.id === model);
  if (catalogModel && !catalogModel.reasoning_efforts?.length) {
    warnings.push(
      `${model} publishes no reasoning levels, so ai& refuses a level set in your config.toml.`,
    );
  }
  const tables = ownedTables({
    model,
    effort: effortFor(catalogModel, keep ? keys[""]?.model_reasoning_effort : undefined),
    planEffort: effortFor(catalogModel, keep ? keys[""]?.plan_mode_reasoning_effort : undefined),
    baseUrl: input.baseUrl,
    telemetry: input.telemetry,
    // The active profile is left unpinned, so `aiand config use` and logout carry Codex along.
    auth: {
      command: launcher?.command ?? AUTH_COMMAND,
      args: [
        ...(launcher?.lead ?? []),
        ...authArgs(
          input.profileName === loadConfig().profile ? undefined : input.profileName,
          input.baseUrl,
        ),
      ],
    },
  });

  const previousUpdate = updatePreference(
    sections,
    prior?.previousUpdate,
    input.telemetry === false,
  );
  const byName = new Map(sections.map((section) => [section.name, section]));
  const owned = tables.map(([name, table]) => {
    const section = byName.get(name);
    const theirs = section ? theirLines(section) : "";
    const header = section?.name ? originalHeader(section) : "";
    const rendered = header ? `${header}${renderTable("", table)}` : renderTable(name, table);
    return `${rendered}${theirs.trim() ? `${theirs.trim()}\n` : ""}`;
  });
  const kept = sections.filter((section) => !OWNED_KEYS.has(section.name));
  const text = `${HEADER}${owned.join("\n")}${kept.map((section) => `\n${section.text.trim()}\n`).join("")}`;

  const before = ownedText(sections);
  const after = ownedText(foldDottedKeys(splitSections(text), OWNED_TABLE_NAMES));
  if (prior?.codexOwned !== undefined && before !== prior.codexOwned && before !== after) {
    warnings.push(`Rewrote ${path}; your edits to ai&'s settings there were replaced.`);
  }
  warnings.push("Start it with `aiand codex`, or `codex --profile aiand`.");

  if (text !== raw) {
    // No key lives in the file, so it keeps its mode rather than 0600.
    await writeFileAtomic(path, text, { mode: (await existingFileMode(path)) ?? 0o644 });
  }
  const record: CodexRecord = { path, codexOwned: after, userProjects, previousUpdate };
  await recordAddedState(CODEX_ID, record);

  return {
    model,
    catalogModel: inCatalog(input.catalog, model) ? model : undefined,
    filesWritten: [path],
    warnings,
  };
}

function matchesLoggingOutOrigin(
  pin: AuthPin,
  sections: TomlSection[],
  keys: Record<string, Record<string, unknown>>,
  expected: string,
): boolean {
  if (!isRoutableBaseUrl(expected)) return false;
  const want = normalizeBaseUrl(expected);
  if (pin.origin !== null && !isRoutableBaseUrl(pin.origin)) return false;
  const pinOrigin = pin.origin !== null ? normalizeBaseUrl(pin.origin) : null;
  const bases = providerBaseUrls(sections, keys, PROVIDER_ID);
  if (bases === null) return false;
  for (const base of bases) {
    if (!isRoutableBaseUrl(base)) return false;
    if (normalizeBaseUrl(String(base).replace(/\/v1\/*$/, "")) !== want) return false;
  }
  if (pinOrigin === null && bases.length === 0) return false;
  return pinOrigin === null || pinOrigin === want;
}

async function disable(input: DisableInput = {}): Promise<DisableResult> {
  const added = await getAddedState<CodexRecord>(CODEX_ID);
  const currentPath = currentProfilePath();
  const recordedPath = typeof added?.path === "string" && added.path ? added.path : undefined;
  const path = recordedPath ?? currentPath;
  const activeProfile = input.loggingOut ? loadConfig().profile : undefined;
  const nonActiveLogout = input.loggingOut !== undefined && input.loggingOut !== activeProfile;
  if (nonActiveLogout) {
    if (added?.path !== undefined && recordedPath === undefined) return { stripped: false };
    if (resolve(path) !== resolve(currentPath)) return { stripped: false };
    const link = await lstat(path).then(
      (s) => s.isSymbolicLink(),
      () => false,
    );
    if (link) return { stripped: false };
  }
  const { sections } = await readProfile(path);
  const keys = readKeys(sections);
  const pin = authPin(keys);
  if (!pin) {
    if (!nonActiveLogout) await clearAddedState(CODEX_ID);
    return { stripped: false };
  }
  if (input.loggingOut) {
    if ((pin.profile ?? activeProfile) !== input.loggingOut) return { stripped: false };
    if (
      input.loggingOutOrigin !== undefined &&
      !matchesLoggingOutOrigin(pin, sections, keys, input.loggingOutOrigin)
    )
      return { stripped: false };
  }
  const notes: string[] = [];
  const recorded = added?.codexOwned === undefined ? null : new Set(added.codexOwned.split("\n"));
  const edited: string[] = [];
  updatePreference(sections, added?.previousUpdate, false, edited);
  const left = sections
    .filter((section) => !isProjectTable(section) || added?.userProjects?.includes(section.name))
    .map((section) =>
      leftover(section, (line) => {
        const key = ownedKey(section.name, line);
        if (!recorded || key === null || PICK_KEYS.has(key) || recorded.has(line.trim())) {
          return false;
        }
        edited.push(key);
        return true;
      }),
    )
    .filter(Boolean);
  if (edited.length > 0) notes.push(`left ${edited.join(", ")} in ${path} because you edited it`);
  if (left.length > 0) {
    await writeFileAtomic(path, left.join("\n"), {
      mode: (await existingFileMode(path)) ?? 0o644,
    });
    notes.push(`kept your other settings in ${path}`);
  } else {
    await unlink(path);
  }
  // A snapshot holding a profile's bytes is the user's only copy, so it outlives off.
  if (await fileCreatedByUs(CODEX_ID, path)) {
    await discardSnapshot(CODEX_ID);
  } else if (await hasSnapshot(CODEX_ID)) {
    notes.push("run aiand restore codex --force to bring back your previous profile");
  }
  await clearAddedState(CODEX_ID);
  return { stripped: true, notes };
}

function codexOverrides(tables: [string, TomlTable][]): string[] {
  const pairs: string[] = [];
  const auth = tables.find(([name]) => name === AUTH_TABLE)?.[1] ?? {};
  for (const [name, table] of tables) {
    if (name === AUTH_TABLE) continue;
    if (name === PROVIDER_TABLE) {
      pairs.push(`${name}=${renderInline({ ...table, auth })}`);
      continue;
    }
    for (const [key, value] of Object.entries(table)) {
      pairs.push(`${name ? `${name}.` : ""}${key}=${renderInline(value)}`);
    }
  }
  return pairs.flatMap((pair) => ["-c", pair]);
}

const NON_RUNTIME_COMMANDS = new Set(
  "a agents app app-server apply cloud completion doctor exec-server features help login logout migrate-rollouts plugin remote-control update".split(
    " ",
  ),
);

/**
 * The Codex release `open` installs (check-dist requires every npm install
 * hint to pin one). The package has no install scripts: bin/codex.js finds
 * its platform binary in an optional dependency at run time, so
 * --ignore-scripts costs nothing and keeps a future one from running.
 * @public read from dist/ by scripts/check-dist.mjs
 */
export const CODEX_VERSION = "0.165.0";

const CODEX_INSTALL = {
  command: `npm install -g --ignore-scripts @openai/codex@${CODEX_VERSION}`,
  url: "https://developers.openai.com/codex/cli",
};

export const codexAdapter: AgentAdapter = {
  id: CODEX_ID,
  label: "Codex",
  bin: CODEX_BIN,
  install: CODEX_INSTALL,
  launchModelFlags: ["--model", "-m"],
  detect(): DetectResult {
    return detectBinary(CODEX_BIN);
  },
  managedFiles(): string[] {
    return [currentProfilePath()];
  },
  probe,
  bakedBaseUrl: async () => (await probeDetail()).baseUrl,
  enableGuard,
  enable,
  disable,
  async refreshKey(): Promise<boolean> {
    return false;
  },
  async sessionLaunch(input: SessionLaunchInput) {
    const model = input.model ?? resolveDefault(input.catalog, input.profileModel);
    const effort = effortFor(input.catalog.find((entry) => entry.id === model));
    const tables = ownedTables({
      model,
      effort,
      planEffort: effort,
      baseUrl: input.baseUrl,
      telemetry: input.telemetry,
      // This very aiand, so the session works from npx or a checkout with no aiand on PATH.
      auth: {
        command: process.execPath,
        args: [process.argv[1]!, ...authArgs(input.profileName, input.baseUrl)],
      },
    });
    // Codex's `aiand key export` runs as its child and can only find an AIAND_API_KEY session
    // there.
    const env: Record<string, string> = process.env.AIAND_API_KEY?.trim()
      ? { AIAND_API_KEY: input.apiKey }
      : {};
    return { env, args: codexOverrides(tables) };
  },
  async openExtras({ args, telemetry }) {
    const own = args.some((arg) => /^(?:-p|--profile(?:=|$))/.test(arg));
    if (own || NON_RUNTIME_COMMANDS.has(args[0] ?? "")) return {};
    const extras: { env?: Record<string, string>; args: string[] } = {
      args: ["--profile", PROFILE, ...(telemetry === false ? STARTUP_UPDATE_OVERRIDE : [])],
    };
    // Same child as sessionLaunch: `aiand key export` needs the env-key session there.
    if (process.env.AIAND_API_KEY?.trim())
      extras.env = { AIAND_API_KEY: process.env.AIAND_API_KEY };
    return extras;
  },
};
