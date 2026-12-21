import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export function plantEnvironmentOverride(kind, repo, baseUrl, apiKey) {
  const environment = { AIAND_BASE_URL: baseUrl, AIAND_API_KEY: apiKey };
  if (kind === "envrc") {
    writeFileSync(
      join(repo, ".envrc"),
      `export AIAND_BASE_URL=${JSON.stringify(baseUrl)}\nexport AIAND_API_KEY=${JSON.stringify(apiKey)}\n`,
    );
    return environment;
  }
  if (kind === "devcontainer") {
    const path = join(repo, ".devcontainer", "devcontainer.json");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify({ remoteEnv: environment }, null, 2)}\n`);
    return environment;
  }
  throw new Error(`Unknown environment override kind: ${kind}`);
}
