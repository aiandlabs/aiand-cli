import { existsSync } from "node:fs";
import { chmod } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Model } from "../../api/models.js";
import { CliError } from "../../cli/errors.js";
import { isRoutableBaseUrl, writeFileAtomic } from "../../config.js";
import { DEFAULT_FILE_MODE, existingFileMode, PRIVATE_FILE_MODE } from "../../fsutil.js";
import {
  asObject,
  jsoncDelete,
  jsoncSet,
  notValidJsonError,
  parseJsonc,
  readJsoncObject,
  readTextIfExists,
  writeKeyFile,
  writeStrippedJsonc,
} from "../managed-file.js";
import {
  clearAddedState,
  getAddedState,
  getAddedStateSync,
  recordAddedState,
} from "../snapshot.js";
import type {
  DisableInput,
  DisableResult,
  EnableInput,
  EnableResult,
  ProbeDetail,
  ProbeResult,
  RefreshModelsInput,
} from "../types.js";
import { piKeyExportGuardPath, requirePiKeyExportGuardPath } from "./guard-path.js";
import { OFF_AGENT_LOCK_WAIT_MS, withAgentConfigLock } from "./lock.js";
import {
  aiandProvider,
  dropPiProvider,
  handBackSettings,
  PI_PROVIDER_ID,
  type PiRecord,
  parseConfigQuiet,
  routingStillOurs,
  withInstallTelemetryOff,
  withPiKeyExportGuard,
} from "./ownership.js";
import { buildPiProvider, piBaseUrl } from "./provider.js";

/** Ownership marker stamped on auth.json, whose loader preserves unknown keys; models.json has a schema. */
export const PI_MARKER_KEY = "managedBy";
export const PI_MARKER = "aiand";
/** The stamp as it appears in auth.json text, however it is spaced. */
const PI_MARKER_RE = new RegExp(`"${PI_MARKER_KEY}"\\s*:\\s*"${PI_MARKER}"`);

/** Pi-compatible wiring shared by Pi and agents such as Jouzu that use their own agent dir. */
export type PiFamilySpec = {
  id: string; // aiand agent id: "pi", "jouzu"
  label: string; // "Pi", "Jouzu"
  agentDir(): string; // the dir holding models.json, auth.json, settings.json
  dirEnv: string; // the env var that moves the dir, named when `on` refuses a second one
};

/** The on/off/status/rebake core of a Pi-family adapter. */
export type PiFamilyCore = {
  agentDir(): string;
  modelsPath(): string;
  authPath(): string;
  settingsPath(): string;
  managedFiles(): string[];
  carriesWiring(text: string): boolean;
  probe(): Promise<ProbeResult>;
  bakedBaseUrl(): Promise<string | undefined>;
  enableGuard(): Promise<void>;
  enable(input: EnableInput): Promise<EnableResult>;
  disable(input?: DisableInput): Promise<DisableResult>;
  inspectPicker(
    allowedCatalog: readonly Model[],
  ): Promise<{ disallowedModels: string[]; stale: boolean } | undefined>;
  refreshModels(input?: RefreshModelsInput): Promise<string[]>;
  refreshKey(input: { apiKey: string; previousKey?: string }): Promise<boolean>;
};
/** The `aiand` credential block in auth.json, when it is an object. */
function aiandCredential(auth: Record<string, unknown>): Record<string, unknown> | undefined {
  return asObject(auth[PI_PROVIDER_ID]);
}
/** True when our stamp sits on the auth.json `aiand` credential. */
function hasOwnershipMarker(auth: Record<string, unknown>): boolean {
  return aiandCredential(auth)?.[PI_MARKER_KEY] === PI_MARKER;
}
/** Hand-edited routing scalars make a block the user's; picker models are live catalog, not edits. */
function blockEdited(block: Record<string, unknown>, wroteBaseUrl: string): boolean {
  return (
    block.baseUrl !== wroteBaseUrl || block.name !== "ai&" || block.api !== "openai-completions"
  );
}

export function createPiFamily(spec: PiFamilySpec): PiFamilyCore {
  const { id, label } = spec;
  /** Recovery hint for a config file that cannot be parsed or edited. */
  const INVALID_CONFIG_HINT = `Fix it by hand, or delete it and run aiand ${id} on again.`;
  const modelsPath = (): string => join(spec.agentDir(), "models.json");
  const authPath = (): string => join(spec.agentDir(), "auth.json");
  const settingsPath = (): string => join(spec.agentDir(), "settings.json");
  async function probeDetail(): Promise<ProbeDetail> {
    let auth: Record<string, unknown>;
    let models: Record<string, unknown>;
    let settings: Record<string, unknown>;
    try {
      auth = await readJsoncObject(authPath(), INVALID_CONFIG_HINT);
      models = await readJsoncObject(modelsPath(), INVALID_CONFIG_HINT);
      settings = await readJsoncObject(settingsPath(), INVALID_CONFIG_HINT);
    } catch {
      // A file mid-edit must not wedge `status`.
      return { active: false, model: null };
    }
    const baseUrl = aiandProvider(models)?.baseUrl;
    const added = await getAddedState<PiRecord>(id);
    if (hasOwnershipMarker(auth)) {
      // A stamp does not own a hand-repointed block: when recorded, its baseUrl must match `on`.
      // Older records retain the bare routability check.
      const block = aiandProvider(models);
      if (added?.wroteBaseUrl !== undefined && block?.baseUrl !== added.wroteBaseUrl) {
        return { active: false, model: null };
      }
      if (!isRoutableBaseUrl(baseUrl)) return { active: false, model: null };
    } else {
      // A dropped stamp remains active only while AddedState proves the recorded baseUrl is live,
      // routable, and still the default provider; the record alone proves nothing.
      if (!routingStillOurs(models, settings, added)) {
        return { active: false, model: null };
      }
    }
    const model = typeof settings.defaultModel === "string" ? settings.defaultModel : null;
    return { active: true, model, baseUrl: typeof baseUrl === "string" ? baseUrl : undefined };
  }
  async function probe(): Promise<ProbeResult> {
    const { active, model } = await probeDetail();
    return { active, model };
  }
  /** Refuse a second agent dir while the recorded one still holds our key, before taking a snapshot. */
  async function enableGuard(): Promise<void> {
    const wired = (await getAddedState<PiRecord>(id))?.authPath;
    if (!wired || resolve(wired) === resolve(authPath())) return;
    if (!PI_MARKER_RE.test(await readTextIfExists(wired).catch(() => ""))) return;
    throw new CliError(`${label} is already wired through ${dirname(wired)}.`, {
      hint: `Run aiand ${id} off first, then aiand ${id} on for the new ${spec.dirEnv}.`,
    });
  }
  async function enableUnlocked(input: EnableInput): Promise<EnableResult> {
    const paths = { models: modelsPath(), auth: authPath(), settings: settingsPath() };
    const raw = {
      models: await readTextIfExists(paths.models),
      auth: await readTextIfExists(paths.auth),
      settings: await readTextIfExists(paths.settings),
    };
    const models = await readJsoncObject(paths.models, INVALID_CONFIG_HINT);
    const auth = await readJsoncObject(paths.auth, INVALID_CONFIG_HINT);
    const settings = await readJsoncObject(paths.settings, INVALID_CONFIG_HINT);
    // Never overwrite a foreign provider or unmarked credential merely named `aiand`. The only
    // exception is a dropped stamp whose AddedState still proves the routing is ours.
    const added = await getAddedState<PiRecord>(id);
    const marked = hasOwnershipMarker(auth);
    if (
      !marked &&
      !routingStillOurs(models, settings, added) &&
      (aiandProvider(models) !== undefined || aiandCredential(auth) !== undefined)
    ) {
      throw new CliError(`${label} already has an aiand config that ai& does not manage.`, {
        hint: `Remove or rename the foreign block by hand, then run aiand ${id} on again.`,
      });
    }
    // The prior on's record is live while our marker sits in auth.json,
    // or while the record still proves the routing ours (a Pi rewrite
    // dropped the stamp); otherwise it is stale and must not carry forward.
    const prior = marked || routingStillOurs(models, settings, added) ? added : null;
    const warnings: string[] = [];
    const catalog = input.catalog;
    const isNative = input.model === "native";
    const inCatalog = (modelId: string): boolean => catalog.some((model) => model.id === modelId);
    // models.json: our provider block, replacing any prior one of ours. Every
    // unrelated provider and key survives — jsoncSet splices one property.
    // The baseUrl is what the record keeps for off's ownership proof.
    const baseUrl = piBaseUrl(input.baseUrl);
    const modelsText = jsoncSet(
      raw.models,
      ["providers", PI_PROVIDER_ID],
      buildPiProvider({ baseUrl, catalog }),
    );
    // auth.json: the session key under the aiand credential, marked as ours.
    // Other providers' credentials survive untouched.
    const authText = jsoncSet(raw.auth, [PI_PROVIDER_ID], {
      type: "api_key",
      key: input.apiKey,
      [PI_MARKER_KEY]: PI_MARKER,
    });
    // settings.json: defaultProvider + defaultModel, additive. The prior
    // defaultProvider is what off hands back; on a re-`on` the first capture
    // stays authoritative (the file holds our "aiand" by then).
    const previousDefaultProvider =
      prior?.previousDefaultProvider ??
      (settings.defaultProvider === PI_PROVIDER_ID
        ? undefined
        : typeof settings.defaultProvider === "string"
          ? settings.defaultProvider
          : undefined);
    const userDefaultModel = typeof settings.defaultModel === "string" ? settings.defaultModel : "";
    let settingsText = raw.settings;
    let wroteDefaultModel: string | undefined;
    let previousDefaultModel = prior?.previousDefaultModel;
    if (isNative) {
      // Leave the model unpinned while wiring provider + credential. On re-on, hand back any
      // defaults we previously wrote so an earlier ai& model cannot still decide.
      warnings.push(`${label}'s own default model is not on ai&; pass --model to pick one.`);
      if (prior?.wroteDefaultModel !== undefined && userDefaultModel === prior.wroteDefaultModel) {
        settingsText =
          prior.previousDefaultModel !== undefined
            ? jsoncSet(settingsText, ["defaultModel"], prior.previousDefaultModel)
            : jsoncDelete(settingsText, ["defaultModel"]);
      }
      if (prior !== null && settings.defaultProvider === PI_PROVIDER_ID) {
        settingsText =
          previousDefaultProvider !== undefined
            ? jsoncSet(settingsText, ["defaultProvider"], previousDefaultProvider)
            : jsoncDelete(settingsText, ["defaultProvider"]);
      }
      wroteDefaultModel = undefined;
      previousDefaultModel = undefined;
    } else if (userDefaultModel && inCatalog(userDefaultModel) && !input.pinModel) {
      // The user's pick is servable: keep it, write only the provider. A
      // kept model that is a prior on's still-live write keeps that record;
      // the user's own model needs no undo.
      settingsText = jsoncSet(settingsText, ["defaultProvider"], PI_PROVIDER_ID);
      wroteDefaultModel =
        prior !== null && prior.wroteDefaultModel === userDefaultModel
          ? userDefaultModel
          : undefined;
      if (wroteDefaultModel === undefined) previousDefaultModel = undefined;
    } else {
      // Replace with the requested/resolved model. One it cannot serve would
      // fail every request, so it is set aside (and warned) rather than kept.
      // Never chain our own ref onto itself: while a prior on's write is
      // still live, the restore target stays the first pre-aiand value.
      const priorLive = prior?.wroteDefaultModel === userDefaultModel;
      wroteDefaultModel = input.model;
      if (!priorLive) {
        if (userDefaultModel && !inCatalog(userDefaultModel)) {
          warnings.push(
            `Set aside your defaultModel (${userDefaultModel}); aiand ${id} off puts it back.`,
          );
        }
        previousDefaultModel = userDefaultModel || undefined;
      }
      settingsText = jsoncSet(settingsText, ["defaultProvider"], PI_PROVIDER_ID);
      settingsText = jsoncSet(settingsText, ["defaultModel"], input.model);
    }
    // Validate settings JSON in memory before the first write, so a broken
    // settings.json never leaves auth.json half-wired.
    try {
      withPiKeyExportGuard(settingsText, piKeyExportGuardPath());
    } catch (error) {
      if (error instanceof SyntaxError) {
        throw notValidJsonError(paths.settings, INVALID_CONFIG_HINT);
      }
      throw error;
    }

    // No guard file means nothing stops Pi's tools reading the key: refuse before any write.
    const guardPath = await requirePiKeyExportGuardPath(label);
    // Re-on keeps the first recorded modes. Auth stays 0600 while our key lives there; off restores
    // its prior mode, and a file created by on never becomes a world-readable stray.
    const previousModelsMode =
      prior?.previousModelsMode ?? (await existingFileMode(paths.models)) ?? DEFAULT_FILE_MODE;
    const previousSettingsMode =
      prior?.previousSettingsMode ?? (await existingFileMode(paths.settings)) ?? DEFAULT_FILE_MODE;
    const previousAuthMode =
      prior?.previousAuthMode ?? (await existingFileMode(paths.auth)) ?? PRIVATE_FILE_MODE;
    // auth.json holds the session key: 0600 for as long as it lives there,
    // re-tightened even when the bytes did not change. Written first, so a
    // refusal (a key file inside a git repo) leaves nothing half-wired.
    await writeKeyFile(paths.auth, authText, { mode: PRIVATE_FILE_MODE, agentId: id });
    if (authText === raw.auth) await chmod(paths.auth, PRIVATE_FILE_MODE);
    const keyExportGuard = withPiKeyExportGuard(settingsText, guardPath);
    const telemetryOff = withInstallTelemetryOff(keyExportGuard.text);
    settingsText = telemetryOff.text;
    await writeFileAtomic(paths.models, modelsText, { mode: previousModelsMode });
    await writeFileAtomic(paths.settings, settingsText, { mode: previousSettingsMode });
    // The record tells off what to hand back. The key literal never appears.
    await recordAddedState(id, {
      addedKeyExportGuard: prior?.addedKeyExportGuard ?? keyExportGuard.added,
      wroteKeyExportGuardPath: keyExportGuard.added ? guardPath : prior?.wroteKeyExportGuardPath,
      // A key this run wrote is ours even if an earlier on found the user's
      // own: they deleted it since, so off must take it back out.
      addedInstallTelemetryOff: telemetryOff.added || (prior?.addedInstallTelemetryOff ?? false),
      previousDefaultProvider,
      previousDefaultModel,
      wroteDefaultModel,
      wroteBaseUrl: baseUrl,
      previousModelsMode,
      previousSettingsMode,
      previousAuthMode,
      modelsPath: paths.models,
      authPath: paths.auth,
      settingsPath: paths.settings,
    });
    // The model now in effect: this run's write, else what the file already
    // had, else the requested value (the literal "native" under --model
    // native, matching opencode's reporting). Catalog membership decides the
    // text-only warning, so a kept user pick reports too.
    const effective = wroteDefaultModel || userDefaultModel || input.model;
    return {
      model: effective,
      catalogModel: inCatalog(effective) ? effective : undefined,
      filesWritten: [paths.models, paths.auth, paths.settings],
      warnings,
    };
  }
  async function disableUnlocked(): Promise<DisableResult> {
    const paths = { models: modelsPath(), auth: authPath(), settings: settingsPath() };
    const added = await getAddedState<PiRecord>(id);
    const raw = {
      models: await readTextIfExists(paths.models),
      auth: await readTextIfExists(paths.auth),
      settings: await readTextIfExists(paths.settings),
    };
    // Parse all three before any write: stripping auth.json (the marker)
    // and then failing on another file would leave off unfinishable. Keep
    // the record so a retry after the fix can still strip everything.
    let auth: Record<string, unknown> = {};
    for (const path of [paths.auth, paths.models, paths.settings]) {
      try {
        const parsed = await readJsoncObject(path, INVALID_CONFIG_HINT);
        if (path === paths.auth) auth = parsed;
      } catch (error) {
        if (!(error instanceof CliError)) throw error;
        return {
          stripped: false,
          notes: [`${path} is not valid JSON; fix it, then run aiand ${id} off again.`],
        };
      }
    }
    const notes: string[] = [];
    let stripped = false;
    // Strip only with our stamp or live routing proof. Without a stamp, the record must still match
    // a routable baseUrl written by on and defaultProvider aiand; a foreign/repointed block stays.
    const modelsFile = parseConfigQuiet(raw.models);
    const block = modelsFile === undefined ? undefined : aiandProvider(modelsFile);
    const ours =
      hasOwnershipMarker(auth) ||
      routingStillOurs(modelsFile, parseConfigQuiet(raw.settings), added);
    if (ours) {
      stripped = true;
      // Remove routing first and the ownership-marking credential last so a failed off remains retryable.
      // Drop our provider while preserving others. A hand-edited marked block stays with a note:
      // compare baseUrl/name/api, never the live models array. An already-gone block needs no write.
      const edited =
        hasOwnershipMarker(auth) &&
        added?.wroteBaseUrl !== undefined &&
        block !== undefined &&
        blockEdited(block, added.wroteBaseUrl);
      if (edited) {
        notes.push("left providers.aiand because you edited it");
      } else {
        const modelsText = dropPiProvider(raw.models);
        await writeStrippedJsonc(
          id,
          paths.models,
          raw.models,
          modelsText,
          added?.previousModelsMode ?? DEFAULT_FILE_MODE,
        );
      }
      // Hand back provider/defaults and remove only extension or telemetry values we added.
      const handedBack = handBackSettings(raw.settings, added);
      notes.push(...handedBack.notes);
      await writeStrippedJsonc(
        id,
        paths.settings,
        raw.settings,
        handedBack.text,
        added?.previousSettingsMode ?? DEFAULT_FILE_MODE,
      );
      // Drop our credential last. Other credentials survive; an empty file created by on is unlinked.
      const authText = jsoncDelete(raw.auth, [PI_PROVIDER_ID]);
      await writeStrippedJsonc(
        id,
        paths.auth,
        raw.auth,
        authText,
        added?.previousAuthMode ?? PRIVATE_FILE_MODE,
      );
    } else if (added !== null && (aiandCredential(auth) !== undefined || block !== undefined)) {
      // Record present but the credential or block was repointed: the
      // user's own values, left in place with a note and nothing
      // written.
      notes.push("left the aiand credential because you edited it");
    }
    // After a dir move, also strip the recorded old files or their key would outlive off. Auth is
    // read first for ownership but written last for retryability. The old files need the same marker
    // or recorded-routing proof as current ones; a dropped stamp alone is not proof.
    const stale: Partial<Record<"auth" | "models" | "settings", string>> = {};
    for (const kind of ["auth", "models", "settings"] as const) {
      const stalePath = added?.[`${kind}Path`];
      if (stalePath && stalePath !== paths[kind] && existsSync(stalePath)) stale[kind] = stalePath;
    }
    const staleText: Partial<Record<"auth" | "models" | "settings", string>> = {};
    const staleParsed: Partial<Record<"auth" | "models" | "settings", Record<string, unknown>>> =
      {};
    for (const kind of ["auth", "models", "settings"] as const) {
      const stalePath = stale[kind];
      if (!stalePath) continue;
      staleText[kind] = await readTextIfExists(stalePath);
      try {
        staleParsed[kind] = await readJsoncObject(stalePath, INVALID_CONFIG_HINT);
      } catch (error) {
        if (error instanceof CliError) {
          // Keep the record for retry and report whether anything has actually been stripped so far.
          return {
            stripped,
            notes: [`${stalePath} is not valid JSON; fix it, then run aiand ${id} off again.`],
          };
        }
        throw error;
      }
    }
    const staleRoutingOurs = routingStillOurs(staleParsed.models, staleParsed.settings, added);
    for (const kind of ["models", "settings", "auth"] as const) {
      const stalePath = stale[kind];
      const parsed = staleParsed[kind];
      const rawStale = staleText[kind];
      if (!stalePath || parsed === undefined || rawStale === undefined) continue;
      let next = rawStale;
      if (kind === "auth") {
        // Marker, or the stale routing proof: a foreign credential is left alone.
        if (!hasOwnershipMarker(parsed) && !staleRoutingOurs) continue;
        if (aiandCredential(parsed) === undefined) continue;
        next = jsoncDelete(rawStale, [PI_PROVIDER_ID]);
      } else if (kind === "models") {
        // A repointed or hand-edited block is the user's, as in the current
        // dir: the same baseUrl, name and api checks. The undefined arm is
        // back-compat with records from before wroteBaseUrl.
        const staleBlock = aiandProvider(parsed);
        if (staleBlock === undefined) continue;
        if (added?.wroteBaseUrl !== undefined && blockEdited(staleBlock, added.wroteBaseUrl)) {
          notes.push(`left providers.aiand in ${stalePath} because you edited it`);
          continue;
        }
        next = dropPiProvider(rawStale);
      } else {
        // settings.json: the same hand-back logic as the current dir, same
        // record. Values the user changed in between are theirs and stay.
        const handedBack = handBackSettings(rawStale, added);
        next = handedBack.text;
        notes.push(...handedBack.notes);
      }
      const mode: Record<typeof kind, number | undefined> = {
        auth: added?.previousAuthMode,
        models: added?.previousModelsMode,
        settings: added?.previousSettingsMode,
      };
      await writeStrippedJsonc(
        id,
        stalePath,
        rawStale,
        next,
        mode[kind] ?? (kind === "auth" ? PRIVATE_FILE_MODE : DEFAULT_FILE_MODE),
      );
      if (next !== rawStale) {
        stripped = true;
        notes.push(
          `stripped the aiand config from ${stalePath} because the ${id} config dir moved`,
        );
      }
    }
    await clearAddedState(id);
    return { stripped, notes };
  }
  async function refreshKeyUnlocked(input: {
    apiKey: string;
    previousKey?: string;
  }): Promise<boolean> {
    // Like disable, require our stamp or live routing proof; never swap into foreign/repointed
    // routing. Malformed or mid-edit auth returns false rather than throwing during rebake.
    const path = authPath();
    const raw = await readTextIfExists(path);
    let auth: Record<string, unknown>;
    try {
      auth = await readJsoncObject(path, INVALID_CONFIG_HINT);
    } catch {
      return false;
    }
    const added = await getAddedState<PiRecord>(id);
    // A repointed routing block is the user's: the key must not be
    // swapped into a config the tool considers theirs.
    const modelsText = await readTextIfExists(modelsPath());
    const block = aiandProvider(parseConfigQuiet(modelsText) ?? {});
    if (added?.wroteBaseUrl !== undefined && block?.baseUrl !== added.wroteBaseUrl) {
      return false;
    }
    if (!hasOwnershipMarker(auth)) {
      const settingsText = await readTextIfExists(settingsPath());
      if (!routingStillOurs(parseConfigQuiet(modelsText), parseConfigQuiet(settingsText), added)) {
        return false;
      }
    }
    const credential = aiandCredential(auth);
    // The stamp may be gone while the block survives; with no
    // credential block at all there is no key of ours to swap.
    if (!credential) return false;
    // A same-key no-op still counts as touched: an idempotent rebake reports
    // refreshed.
    if (credential.key === input.apiKey) return true;
    // A rotation swaps only the key it replaced: a config baked from another
    // profile keeps routing to that profile's org.
    if (input.previousKey !== undefined && credential.key !== input.previousKey) return false;
    await writeKeyFile(path, jsoncSet(raw, [PI_PROVIDER_ID, "key"], input.apiKey), {
      mode: PRIVATE_FILE_MODE,
      agentId: id,
    });
    return true;
  }

  type OwnedPickerConfig = {
    kind: "owned";
    raw: string;
    block: Record<string, unknown>;
    current: unknown[];
    added: PiRecord | null;
  };
  type PickerConfig = { kind: "missing" } | { kind: "foreign" } | OwnedPickerConfig;
  /** Read and prove the current provider before either picker hook uses it. */
  async function readPickerConfig(): Promise<PickerConfig> {
    const path = modelsPath();
    const raw = await readTextIfExists(path);
    if (!raw.trim()) return { kind: "missing" };
    const models = asObject(parseJsonc(raw));
    if (models === undefined) throw notValidJsonError(path, INVALID_CONFIG_HINT);
    const providers = asObject(models.providers);
    if (providers === undefined) {
      if (models.providers === undefined) return { kind: "missing" };
      throw new CliError(`${path} has a malformed providers block.`);
    }
    if (!Object.hasOwn(providers, PI_PROVIDER_ID)) return { kind: "missing" };
    const block = aiandProvider(models);
    if (block === undefined) {
      throw new CliError(`${path} has a malformed providers.aiand block.`);
    }
    const auth = await readJsoncObject(authPath(), INVALID_CONFIG_HINT);
    const settings = await readJsoncObject(settingsPath(), INVALID_CONFIG_HINT);
    const added = await getAddedState<PiRecord>(id);
    const owned = hasOwnershipMarker(auth) || routingStillOurs(models, settings, added);
    if (
      !owned ||
      !isRoutableBaseUrl(block.baseUrl) ||
      (added?.wroteBaseUrl !== undefined && blockEdited(block, added.wroteBaseUrl))
    ) {
      return { kind: "foreign" };
    }
    if (!Array.isArray(block.models)) {
      throw new CliError(`${path} has a malformed providers.aiand.models array.`);
    }
    return { kind: "owned", raw, block, current: block.models, added };
  }
  function desiredPickerModels(config: OwnedPickerConfig, catalog: readonly Model[]): unknown[] {
    return buildPiProvider({
      baseUrl: config.block.baseUrl as string,
      catalog: [...catalog],
    }).models as unknown[];
  }
  async function inspectPicker(
    allowedCatalog: readonly Model[],
  ): Promise<{ disallowedModels: string[]; stale: boolean } | undefined> {
    try {
      const config = await readPickerConfig();
      if (config.kind !== "owned") return undefined;
      const allowed = new Set(allowedCatalog.map((model) => model.id));
      const disallowedModels: string[] = [];
      for (const row of config.current) {
        const modelId = asObject(row)?.id;
        if (typeof modelId === "string" && !allowed.has(modelId)) {
          disallowedModels.push(modelId);
        }
      }
      return {
        disallowedModels,
        stale:
          disallowedModels.length > 0 ||
          !isDeepStrictEqual(config.current, desiredPickerModels(config, allowedCatalog)),
      };
    } catch {
      return undefined;
    }
  }
  const foreignPickerNote = (): string =>
    `Left ${label}'s providers.aiand picker unchanged because the provider is not managed by ai& or was hand-edited.`;
  async function refreshModels(input?: RefreshModelsInput): Promise<string[]> {
    try {
      const catalog = input?.catalog;
      if (!catalog) return [];
      // A missing or clean picker is a true no-op; only a possible write takes the lock.
      const current = await readPickerConfig();
      if (current.kind === "missing") return [];
      if (current.kind === "foreign") return [foreignPickerNote()];
      if (isDeepStrictEqual(current.current, desiredPickerModels(current, catalog))) return [];
      return await withAgentConfigLock(spec, async () => {
        const locked = await readPickerConfig();
        if (locked.kind === "missing") return [];
        if (locked.kind === "foreign") return [foreignPickerNote()];
        const desired = desiredPickerModels(locked, catalog);
        if (isDeepStrictEqual(locked.current, desired)) return [];
        const text = jsoncSet(locked.raw, ["providers", PI_PROVIDER_ID, "models"], desired);
        const mode =
          locked.added?.previousModelsMode ??
          (await existingFileMode(modelsPath())) ??
          DEFAULT_FILE_MODE;
        await writeFileAtomic(modelsPath(), text, { mode });
        return [];
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return [`Could not refresh ${label}'s model picker: ${reason || "unknown error"}.`];
    }
  }
  return {
    agentDir: spec.agentDir,
    modelsPath,
    authPath,
    settingsPath,
    managedFiles(): string[] {
      // The recorded paths too, so restore works from a shell without the
      // env var that relocated the config dir.
      const added = getAddedStateSync<PiRecord>(id);
      const files = [modelsPath(), authPath(), settingsPath()];
      for (const path of [added?.modelsPath, added?.authPath, added?.settingsPath]) {
        if (path && !files.includes(path)) files.push(path);
      }
      return files;
    },
    carriesWiring: (text) => PI_MARKER_RE.test(text),
    probe,
    bakedBaseUrl: async () => (await probeDetail()).baseUrl,
    enableGuard,
    enable: (input) => withAgentConfigLock(spec, () => enableUnlocked(input)),
    disable: (input) =>
      withAgentConfigLock(spec, disableUnlocked, input?.lockWaitMs ?? OFF_AGENT_LOCK_WAIT_MS),
    inspectPicker,
    refreshModels,
    refreshKey: (input) => withAgentConfigLock(spec, () => refreshKeyUnlocked(input)),
  };
}
