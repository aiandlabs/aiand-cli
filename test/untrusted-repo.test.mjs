import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { describe, test } from "node:test";
import { plantOpencodeShim, plantRepoPrograms } from "./fixtures/untrusted-repo/shims.mjs";
import { cliEnv, FAKE_API_KEY, hermeticPath, runCli, startMockGateway } from "./helpers.mjs";

async function driveCli(args, verify) {
  const root = mkdtempSync(join(tmpdir(), "aiand-untrusted-repo-"));
  const home = join(root, "home");
  const config = join(root, "config");
  const repo = join(root, "repo");
  const bin = join(root, "bin");
  const repoMarker = join(root, "repo-programs.log");
  const fakeArgs = join(root, "fake-agent.args");
  const fakeRan = join(root, "fake-agent.ran");
  let gateway;
  try {
    for (const dir of [home, config, repo, bin]) mkdirSync(dir, { recursive: true });
    plantRepoPrograms(repo);
    plantOpencodeShim(bin);
    gateway = await startMockGateway();
    const result = await runCli(args, {
      cwd: repo,
      env: cliEnv({
        AIAND_API_KEY: FAKE_API_KEY,
        AIAND_ALLOW_KEY_TO: gateway.url,
        AIAND_BASE_URL: gateway.url,
        AIAND_CONFIG_DIR: config,
        AIAND_HOME: home,
        AIAND_TEST_FAKE_AGENT_ARGS: fakeArgs,
        AIAND_TEST_FAKE_AGENT_RAN: fakeRan,
        AIAND_TEST_UNTRUSTED_REPO_MARKER: repoMarker,
        HOME: home,
        // Keep the empty entry that hermeticPath's argument filtering would drop.
        PATH: hermeticPath(
          ".",
          "repo-bin",
          bin,
          dirname(process.execPath),
          "/usr/bin",
          "/bin",
        ).replace(
          `${delimiter}repo-bin${delimiter}`,
          `${delimiter}${delimiter}repo-bin${delimiter}`,
        ),
        USERPROFILE: home,
      }),
    });
    verify({ bin, config, fakeArgs, fakeRan, gateway, home, repo, repoMarker, result });
  } finally {
    try {
      await gateway?.stop();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
}

function assertAllowedOpenCodeRan({ fakeArgs, fakeRan, repoMarker, result }) {
  assert.equal(result.code, 42, result.stderr);
  assert.equal(existsSync(fakeRan), true, "the allowed OpenCode shim ran");
  assert.deepEqual(readFileSync(fakeArgs, "utf8").trim().split(/\r?\n/), ["--version"]);
  assert.equal(existsSync(repoMarker), false, "no repository program ran");
}

// Regression coverage for the planted-program protections in 181c991.
describe("untrusted repo: planted programs", () => {
  test("aiand opencode open does not run programs planted in an untrusted repo", async () => {
    await driveCli(["opencode", "--", "--version"], assertAllowedOpenCodeRan);
  });

  test("aiand opencode on does not run programs planted in an untrusted repo", async () => {
    await driveCli(
      ["opencode", "on"],
      ({ fakeArgs, fakeRan, gateway, home, repoMarker, result }) => {
        assert.equal(result.code, 0, result.stderr);
        const config = JSON.parse(
          readFileSync(join(home, ".config", "opencode", "opencode.json"), "utf8"),
        );
        assert.equal(config.provider.aiand.options["x-aiand"], true);
        assert.equal(config.provider.aiand.options.apiKey, FAKE_API_KEY);
        assert.equal(config.provider.aiand.options.baseURL, `${gateway.url}/v1`);
        assert.equal(existsSync(fakeArgs), false, "permanent wiring did not capture agent args");
        assert.equal(existsSync(fakeRan), false, "permanent wiring did not launch OpenCode");
        assert.equal(existsSync(repoMarker), false, "no repository program ran");
      },
    );
  });

  test("aiand run-agent opencode does not run programs planted in an untrusted repo", async () => {
    await driveCli(["run-agent", "opencode", "--", "--version"], assertAllowedOpenCodeRan);
  });
});
