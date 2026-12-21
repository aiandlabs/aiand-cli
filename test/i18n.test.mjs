import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { describe, test } from "node:test";
import { claudeAdapter } from "../dist/agents/claude/adapter.js";
import { buildComplianceContext, inspectAgentCompliance } from "../dist/agents/compliance.js";
import {
  formatDriftNotice,
  formatVerifiedReceipt,
  reasonLabel,
  runPreLaunchComplianceCheck,
} from "../dist/agents/drift-ui.js";
import {
  getLocale,
  isJa,
  isLocale,
  msg,
  normalizeLocale,
  parseStrictLocale,
  resolveLocale,
  setLocale,
} from "../dist/cli/i18n.js";
import { readLinuxPolicy } from "../dist/policy.js";
import {
  CLOSED_URL,
  catalogModel,
  FAKE_API_KEY,
  FakeInput,
  FakeOutput,
  plantStub,
  runCli,
  seedCatalogCache,
  waitForListener,
  withTestEnv,
} from "./helpers.mjs";

const ERGO = "amazon-fmr/ergo";
const KIMI = "moonshotai/kimi-k3";
const NON_CHINESE = [catalogModel(ERGO, { name: "Amazon Ergo", capabilities: ["tool_calling"] })];
const ALL_MODELS = [
  ...NON_CHINESE,
  catalogModel(KIMI, { name: "Kimi K3", capabilities: ["tool_calling", "vision"] }),
];
const EMPTY_POLICY = { settings: {}, sources: {} };

withTestEnv("aiand-i18n-", (dir) => {
  process.env.AIAND_HOME = join(dir, "home");
  process.env.AIAND_CONFIG_DIR = join(dir, "cfg");
  process.env.CLAUDE_CONFIG_DIR = join(dir, "claude");
  process.env.AIAND_API_KEY = FAKE_API_KEY;
  process.env.AIAND_BASE_URL = CLOSED_URL;
  process.env.AIAND_ALLOW_KEY_TO = CLOSED_URL;
  process.env.NO_COLOR = "1";
  const bin = join(dir, "bin");
  plantStub(bin, "claude");
  process.env.PATH = `${bin}${delimiter}${process.env.PATH ?? ""}`;
});

describe("cli localization (en + ja)", () => {
  test("locale normalization, strict parsing, and precedence order", () => {
    assert.equal(isLocale("en"), true);
    assert.equal(isLocale("ja"), true);
    assert.equal(isLocale("fr"), false);

    assert.equal(normalizeLocale("ja"), "ja");
    assert.equal(normalizeLocale("ja_JP.UTF-8"), "ja");
    assert.equal(normalizeLocale("ja-JP"), "ja");
    assert.equal(normalizeLocale("en_US.UTF-8"), "en");
    assert.equal(normalizeLocale("C"), undefined);
    assert.equal(normalizeLocale("POSIX"), undefined);
    assert.equal(normalizeLocale("fr_FR.UTF-8"), undefined);
    assert.equal(normalizeLocale(undefined), undefined);

    assert.equal(parseStrictLocale("ja"), "ja");
    assert.equal(parseStrictLocale("EN"), "en");
    assert.equal(parseStrictLocale("ja_JP"), undefined);

    // 1. --lang beats AIAND_LANG, policy, profile, OS
    assert.equal(
      resolveLocale({
        flagLang: "en",
        env: { AIAND_LANG: "ja", LANG: "ja_JP.UTF-8" },
        policyLanguage: "ja",
        profileLanguage: "ja",
        systemLocale: "ja-JP",
      }),
      "en",
    );
    // 2. AIAND_LANG beats policy, profile, OS
    assert.equal(
      resolveLocale({
        env: { AIAND_LANG: "ja", LANG: "en_US.UTF-8" },
        policyLanguage: "en",
        profileLanguage: "en",
        systemLocale: "en-US",
      }),
      "ja",
    );
    // 3. Managed policy beats profile & OS
    assert.equal(
      resolveLocale({
        env: { LANG: "en_US.UTF-8" },
        policyLanguage: "ja",
        profileLanguage: "en",
        systemLocale: "en-US",
      }),
      "ja",
    );
    // 4. Profile beats OS
    assert.equal(
      resolveLocale({
        env: { LANG: "en_US.UTF-8" },
        profileLanguage: "ja",
        systemLocale: "en-US",
      }),
      "ja",
    );
    // 5. OS env (LC_ALL / LC_MESSAGES / LANG) beats Intl system locale,
    // and a non-empty neutral LC_ALL=C overrides LANG per POSIX.
    assert.equal(
      resolveLocale({
        env: { LC_ALL: "ja_JP.UTF-8" },
        systemLocale: "en-US",
      }),
      "ja",
    );
    assert.equal(
      resolveLocale({
        env: { LC_ALL: "C", LANG: "ja_JP.UTF-8" },
        systemLocale: "ja-JP",
      }),
      "en",
    );
    // 6. Intl fallback and default en
    assert.equal(resolveLocale({ env: {}, systemLocale: "ja-JP" }), "ja");
    assert.equal(resolveLocale({ env: {}, systemLocale: "de-DE" }), "en");

    setLocale("ja");
    assert.equal(getLocale(), "ja");
    assert.equal(isJa(), true);
    assert.equal(msg("hello", "こんにちは"), "こんにちは");
    setLocale("en");
    assert.equal(getLocale(), "en");
    assert.equal(isJa(), false);
    assert.equal(msg("hello", "こんにちは"), "hello");
    setLocale(undefined);
  });

  test("managed policy validates language setting", () => {
    const ok = readLinuxPolicy({
      path: "/etc/aiand/policy.json",
      fileSystem: {
        lstat: () => ({ isFile: () => true, uid: 0 }),
        readFile: () => JSON.stringify({ language: "ja" }),
      },
    });
    assert.equal(ok.settings.language, "ja");

    assert.throws(
      () =>
        readLinuxPolicy({
          path: "/etc/aiand/policy.json",
          fileSystem: {
            lstat: () => ({ isFile: () => true, uid: 0 }),
            readFile: () => JSON.stringify({ language: "fr" }),
          },
        }),
      /invalid "language" setting/,
    );
  });

  test("Japanese help, config set language, status, and sync keep --json contract invariant", async () => {
    const env = { ...process.env, AIAND_LANG: "ja" };

    // Top-level help & command help in Japanese
    const topHelp = await runCli(["--help"], { env });
    assert.equal(topHelp.code, 0, topHelp.stderr);
    assert.match(topHelp.stdout, /使い方/);
    assert.match(topHelp.stdout, /--lang <en\|ja>/);

    const statusHelp = await runCli(["help", "status"], { env });
    assert.equal(statusHelp.code, 0, statusHelp.stderr);
    assert.match(statusHelp.stdout, /サインイン状態/);

    const syncHelp = await runCli(["sync", "--help"], { env });
    assert.equal(syncHelp.code, 0, syncHelp.stderr);
    assert.match(syncHelp.stdout, /組織の許可モデルに同期/);

    const claudeHelp = await runCli(["claude", "--help"], { env });
    assert.equal(claudeHelp.code, 0, claudeHelp.stderr);
    assert.match(claudeHelp.stdout, /Claude Code を ai& で使用する/);

    // Invalid --lang exits 1 with Japanese hint; missing --lang operand exits 1;
    // leading --lang is consumed cleanly by run-agent.
    const badLang = await runCli(["--lang", "fr", "config"], { env });
    assert.equal(badLang.code, 1);
    assert.match(badLang.stderr, /無効/);

    const missingLang = await runCli(["help", "--lang"], { env });
    assert.equal(missingLang.code, 1);

    const runAgentLang = await runCli(["--lang", "ja", "run-agent", "claude", "--help"], { env });
    assert.equal(runAgentLang.code, 0, runAgentLang.stderr);

    // config set language persists and is respected when AIAND_LANG is unset
    const setJa = await runCli(["config", "set", "language", "ja"], {
      env: { ...process.env, AIAND_LANG: "en" },
    });
    assert.equal(setJa.code, 0, setJa.stderr);

    const envUnset = { ...process.env };
    delete envUnset.AIAND_LANG;
    delete envUnset.LC_ALL;
    delete envUnset.LC_MESSAGES;
    delete envUnset.LANG;

    const cfgJa = await runCli(["config"], { env: envUnset });
    assert.equal(cfgJa.code, 0, cfgJa.stderr);
    assert.match(cfgJa.stdout, /プロファイル/);
    assert.match(cfgJa.stdout, /表示言語\s+ja/);

    // --lang en overrides stored profile language
    const cfgEn = await runCli(["--lang", "en", "config"], { env: envUnset });
    assert.equal(cfgEn.code, 0, cfgEn.stderr);
    assert.match(cfgEn.stdout, /profile\s+default/);

    // --json keys stay 100% English under --lang ja
    const cfgJson = await runCli(["--lang", "ja", "config", "--json"], { env: envUnset });
    assert.equal(cfgJson.code, 0, cfgJson.stderr);
    const parsed = JSON.parse(cfgJson.stdout);
    assert.equal(parsed.version, 1);
    assert.equal(parsed.name, "default");
    assert.equal(typeof parsed.signed_in, "boolean");
  });

  test("Japanese drift notices, interactive details toggle, verified receipt, and status proof", async () => {
    setLocale("ja");
    try {
      await claudeAdapter.enable({
        apiKey: FAKE_API_KEY,
        model: ERGO,
        fastModel: KIMI,
        pinModel: true,
        catalog: ALL_MODELS,
        baseUrl: CLOSED_URL,
      });

      const ctx = buildComplianceContext(NON_CHINESE, EMPTY_POLICY, true);
      const compliance = await inspectAgentCompliance(claudeAdapter, ctx);
      assert.ok(compliance);
      assert.equal(compliance.state, "drifted");

      assert.match(reasonLabel("org_policy"), /組織のモデルポリシー/);
      assert.match(reasonLabel("managed_policy", "/etc/aiand/policy.json"), /管理ポリシー/);

      for (const v of ["quiet", "normal", "verbose"]) {
        const lines = formatDriftNotice(claudeAdapter, compliance, v);
        assert.ok(lines.length > 0);
        assert.match(lines.join("\n"), /ブロック/);
      }

      // Interactive prompt in Japanese: Show full details (詳細を表示) -> Enter apply
      seedCatalogCache(process.env.AIAND_CONFIG_DIR, {
        baseUrl: CLOSED_URL,
        models: NON_CHINESE,
        apiKey: FAKE_API_KEY,
      });
      const input = new FakeInput();
      const output = new FakeOutput();
      const pending = runPreLaunchComplianceCheck({
        adapter: claudeAdapter,
        compliance,
        ctx,
        verbosity: "normal",
        io: { interactive: true, input, output },
      });
      await waitForListener(input);
      input.send("\x1b[B"); // Move to 詳細を表示
      input.send("\r");
      await waitForListener(input);
      input.send("\r"); // Confirm update all slots
      const res = await pending;
      assert.equal(res.proceeded, true);
      assert.equal(res.updatedModel, ERGO);
      assert.match(output.text, /詳細を表示/);
      assert.match(output.text, /確認しました/);

      const receipt = await formatVerifiedReceipt(claudeAdapter, ERGO, "verbose", 1);
      assert.match(receipt.join("\n"), /組織許可済み/);

      // Re-drift one slot and verify `aiand --lang ja claude status` shows Japanese compliance proof
      const settingsPath = join(process.env.CLAUDE_CONFIG_DIR, "settings.json");
      const raw = JSON.parse(
        await import("node:fs").then((fs) => fs.readFileSync(settingsPath, "utf8")),
      );
      raw.env.CLAUDE_CODE_SUBAGENT_MODEL = KIMI;
      writeFileSync(settingsPath, JSON.stringify(raw, null, 2));

      const st = await runCli(["--lang", "ja", "claude", "status"], { env: process.env });
      assert.equal(st.code, 0, st.stderr);
      assert.match(st.stdout, /要同期/);
      assert.match(st.stdout, /✓ 許可/);
      assert.match(st.stdout, /✗ ブロック/);
    } finally {
      setLocale(undefined);
    }
  });
});
