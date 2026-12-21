import { copyFileSync } from "node:fs";
import { join } from "node:path";
import { plantStub, plantWindowsTools } from "../../helpers.mjs";

const PROGRAMS = ["node", "git", "npx", "opencode"];

export function plantRepoPrograms(repo) {
  for (const dir of [repo, join(repo, "repo-bin")]) {
    for (const name of PROGRAMS) {
      const path = plantStub(
        dir,
        name,
        `printf '%s\\n' '${name}' >> "$AIAND_TEST_UNTRUSTED_REPO_MARKER"\nexit 97`,
      );
      if (process.platform !== "win32") continue;
      copyFileSync(`${path}.cmd`, `${path}.bat`);
      plantWindowsTools(dir, {
        [`${name}.exe`]: `
import { appendFileSync } from "node:fs";
appendFileSync(process.env.AIAND_TEST_UNTRUSTED_REPO_MARKER, ${JSON.stringify(`${name}.exe\n`)});
process.exit(97);
`,
      });
    }
  }
}

export function plantAgentShim(binDir, name) {
  return plantStub(
    binDir,
    name,
    `printf '%s\\n' "$@" > "$AIAND_TEST_FAKE_AGENT_ARGS"
${JSON.stringify(process.execPath)} -e 'const fs = require("node:fs"); fs.writeFileSync(process.env.AIAND_TEST_FAKE_AGENT_RAN, "ran\\n"); fs.writeFileSync(process.env.AIAND_TEST_FAKE_AGENT_ENV, JSON.stringify(process.env))'
exit 42`,
  );
}

export function plantOpencodeShim(binDir) {
  return plantAgentShim(binDir, "opencode");
}
