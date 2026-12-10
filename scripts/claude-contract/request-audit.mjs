const isMessages = (row) =>
  row.method === "POST" && typeof row.path === "string" && row.path.endsWith("/v1/messages");
const isInference = (row) =>
  isMessages(row) ||
  (row.method === "POST" &&
    typeof row.path === "string" &&
    row.path.endsWith("/v1/messages/count_tokens"));
const describe = (row, index) =>
  `request ${index + 1} (${row.method ?? "UNKNOWN"} ${row.path ?? "unknown path"})`;

/** Audit every request captured while one real Claude Code task was running. */
export function auditClaudeRequests(rows, { expectedModel, taskToken }) {
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error("Claude request audit requires a nonempty request log");
  }

  let inferenceCount = 0;
  let foundTask = false;
  for (const [index, row] of rows.entries()) {
    const request = describe(row, index);
    const prompt = typeof row.prompt === "string" ? row.prompt : "";
    if (row.label !== "aiand") {
      throw new Error(
        `${request}: reached gateway ${JSON.stringify(row.label)} instead of "aiand"; prompt ${JSON.stringify(prompt)}`,
      );
    }
    if (!isInference(row)) continue;
    inferenceCount += 1;
    if (isMessages(row) && prompt.includes(taskToken)) foundTask = true;
    if (row.model === null || row.model === undefined || row.model === "") {
      throw new Error(
        `${request}: missing model; expected ${JSON.stringify(expectedModel)}; prompt ${JSON.stringify(prompt)}`,
      );
    }
    if (row.model !== expectedModel) {
      throw new Error(
        `${request}: expected model ${JSON.stringify(expectedModel)}, got ${JSON.stringify(row.model)}; prompt ${JSON.stringify(prompt)}`,
      );
    }
  }

  if (!foundTask) {
    throw new Error(
      `request log has no POST /v1/messages request containing task token ${JSON.stringify(taskToken)}`,
    );
  }
  return { requestCount: rows.length, inferenceCount };
}
