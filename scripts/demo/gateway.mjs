// The demo gateway: scripts/policy-metaharness/strict-gateway.mjs with a fixed
// demo identity. It listens on 127.0.0.1 only, answers every model-catalog
// request with `X-Aiand-Model-Policy: restricted`, and checks that each
// request carries the demo key. Scenes change what the org allows with
// setAllowedModels. Nothing here reaches a real host: the CLI children also
// load test/net-guard.mjs (see sandbox.mjs).
import { startStrictGateway } from "../policy-metaharness/strict-gateway.mjs";

/** Obviously fake: the CLI wants `sk-`, and check-public allows only this exact placeholder. */
export const DEMO_KEY = "sk-demo-aiand-00000000000000000000000000000";
const DEMO_ORG = { id: "org_demo_acme", name: "Acme Corp" };
const DEMO_USER = { id: "user_demo", email: "demo@example.com" };

export const ERGO = "amazon-fmr/ergo";
export const MUSE = "meta/muse-spark-open";
export const KIMI = "moonshotai/kimi-k3";
const GLM = "zai-org/glm-5.3";
export const DEEPSEEK = "deepseek-ai/deepseek-v4.1-flash-1017";

/** Everything the gateway serves before a scene narrows the org's allowlist. */
export const ALL_MODELS = [ERGO, MUSE, KIMI, GLM, DEEPSEEK];
/** Acme Corp's restricted allowlist after the admin tightens it. */
export const ACME_ALLOWED = [ERGO, MUSE];

/**
 * Start the demo gateway on loopback. `allowedModels` is what /v1/models
 * returns (always flagged restricted); /v1/api.json, the public map, lists
 * every model so pickers can show what the org blocked.
 */
export function startDemoGateway({ allowedModels = ALL_MODELS } = {}) {
  return startStrictGateway({
    allowedModels,
    publicModels: ALL_MODELS,
    restricted: true,
    expectedAuth: DEMO_KEY,
    strictAuth: true,
    user: DEMO_USER,
    org: DEMO_ORG,
    label: "demo",
  });
}
