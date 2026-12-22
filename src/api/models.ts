import {
  parseJsonResponse,
  publicJson,
  publicRequest,
  requestJson,
  type Session,
  toApiError,
} from "./client.js";

export type Model = {
  id: string;
  name: string;
  object: "model";
  created: number;
  owned_by: string;
  provider: string;
  context_window: number;
  /**
   * The context the model still handles well, when the gateway publishes one
   * below `context_window`. Read through `effectiveContextWindow`.
   */
  effective_context_window?: number | null;
  max_output_tokens: number | null;
  capabilities: string[];
  reasoning_efforts: string[] | null;
  reasoning_effort_default: string | null;
  description: string | null;
  currency: "usd" | "jpy";
  input_per_1m: string;
  output_per_1m: string;
  cached_input_per_1m: string | null;
};

type ModelList = { object: "list"; data: Model[] };

export type ModelsWithPolicy = {
  models: Model[];
  policyRestricted: boolean;
};

export async function listModels(session: Session | null, apiUrl: string): Promise<Model[]> {
  const body = session
    ? await requestJson<ModelList>(session, { path: "/v1/models" })
    : await publicJson<ModelList>(`${apiUrl}/v1/models`);
  return body.data;
}

export async function listModelsWithKeyDetailed(
  key: string,
  apiUrl: string,
  options: { timeoutMs?: number } = {},
): Promise<ModelsWithPolicy> {
  const signal =
    options.timeoutMs !== undefined ? AbortSignal.timeout(options.timeoutMs) : undefined;
  const response = await publicRequest(`${apiUrl}/v1/models`, {
    headers: { Authorization: `Bearer ${key}` },
    ...(signal ? { signal } : {}),
  });
  if (!response.ok) throw await toApiError(response);
  const data = await parseJsonResponse<ModelList>(response);
  const policyHeader = response.headers.get("x-aiand-model-policy")?.trim().toLowerCase();
  return {
    models: data.data,
    policyRestricted: policyHeader === "restricted",
  };
}
