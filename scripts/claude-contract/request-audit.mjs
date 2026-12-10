const isMessages = (row) =>
  row.method === "POST" && typeof row.path === "string" && row.path.endsWith("/v1/messages");
const isCountTokens = (row) =>
  row.method === "POST" &&
  typeof row.path === "string" &&
  row.path.endsWith("/v1/messages/count_tokens");
const isInference = (row) => isMessages(row) || isCountTokens(row);
const describe = (row, index) =>
  `request ${index + 1} (${row.method ?? "UNKNOWN"} ${row.path ?? "unknown path"})`;

const AUTO_MODE_SYSTEM_RE = /security monitor for autonomous AI coding agents/i;
const AUTO_MODE_PROMPT_RE =
  /<transcript>|Err on the side of blocking|Review the classification process|MUST begin with <block>|auto_mode/i;
const TITLE_SYSTEM_RE = /naming a coding session|session title/i;
const TITLE_PROMPT_RE = /<\/?session>|Write the title|generate_session_title/i;

/** Classify a captured Claude Code inference request into a traffic class. */
export function classifyClaudeRequest(row, { taskToken = "" } = {}) {
  if (isCountTokens(row)) return "title_background";
  const system = typeof row.system === "string" ? row.system : "";
  const prompt = typeof row.prompt === "string" ? row.prompt : "";
  const toolCount = typeof row.toolCount === "number" ? row.toolCount : 0;

  if (toolCount === 0) {
    if (AUTO_MODE_SYSTEM_RE.test(system)) return "auto_mode_safety_check";
    if (TITLE_SYSTEM_RE.test(system)) return "title_background";
    if (TITLE_PROMPT_RE.test(prompt)) return "title_background";
    if (AUTO_MODE_PROMPT_RE.test(prompt)) return "auto_mode_safety_check";
  }
  if (toolCount > 0 || (taskToken !== "" && prompt.includes(taskToken))) {
    return "main";
  }
  return "other_auxiliary";
}

/** Audit every request captured while one real Claude Code task was running. */
export function auditClaudeRequests(rows, { expectedModel, taskToken, requiredClasses = [] }) {
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error("Claude request audit requires a nonempty request log");
  }

  let inferenceCount = 0;
  let foundTask = false;
  const trafficClasses = {
    main: 0,
    title_background: 0,
    auto_mode_safety_check: 0,
    other_auxiliary: 0,
  };
  const classifiedRequests = [];
  const nonInferenceAnthropicPaths = [];

  for (const [index, row] of rows.entries()) {
    const request = describe(row, index);
    const prompt = typeof row.prompt === "string" ? row.prompt : "";
    const hasModel = row.model !== null && row.model !== undefined && row.model !== "";
    if (row.label !== "aiand") {
      if (isInference(row) || row.method === "POST" || hasModel || prompt !== "") {
        throw new Error(
          `${request}: reached gateway ${JSON.stringify(row.label)} instead of "aiand"; prompt ${JSON.stringify(prompt)}`,
        );
      }
      nonInferenceAnthropicPaths.push(`${row.method ?? "UNKNOWN"} ${row.path ?? "unknown path"}`);
      continue;
    }
    if (!isInference(row)) continue;

    inferenceCount += 1;
    const trafficClass = classifyClaudeRequest(row, { taskToken });
    trafficClasses[trafficClass] += 1;
    classifiedRequests.push({
      index: index + 1,
      method: row.method,
      path: row.path,
      trafficClass,
      model: row.model ?? null,
    });

    if (isMessages(row) && trafficClass === "main" && prompt.includes(taskToken)) {
      foundTask = true;
    }
    if (!hasModel) {
      throw new Error(
        `${request} [${trafficClass}]: missing model; expected ${JSON.stringify(expectedModel)}; prompt ${JSON.stringify(prompt)}`,
      );
    }
    if (row.model !== expectedModel) {
      throw new Error(
        `${request} [${trafficClass}]: expected model ${JSON.stringify(expectedModel)}, got ${JSON.stringify(row.model)}; prompt ${JSON.stringify(prompt)}`,
      );
    }
  }

  if (!foundTask) {
    throw new Error(
      `request log has no main POST /v1/messages request containing task token ${JSON.stringify(taskToken)}`,
    );
  }
  for (const trafficClass of requiredClasses) {
    if (!Object.hasOwn(trafficClasses, trafficClass)) {
      throw new Error(`unknown required traffic class: ${JSON.stringify(trafficClass)}`);
    }
    if (trafficClasses[trafficClass] === 0) {
      throw new Error(
        `request log exercised no ${trafficClass} traffic; observed classes: ${JSON.stringify(trafficClasses)}`,
      );
    }
  }

  return {
    requestCount: rows.length,
    inferenceCount,
    trafficClasses,
    requests: classifiedRequests,
    ...(nonInferenceAnthropicPaths.length > 0 ? { nonInferenceAnthropicPaths } : {}),
  };
}
