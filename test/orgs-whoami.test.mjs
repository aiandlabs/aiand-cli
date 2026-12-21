import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { after, before, describe } from "node:test";
import { cliEnv, runCli, startMockGateway, withTestEnv } from "./helpers.mjs";

// Env-key sessions (credential: null) must not borrow the stored credential:
// orgs marks no org active and whoami reports no expiry. The CLI runs as a
// child process against test/mock-gateway.mjs's two-orgs scenario.
const env = withTestEnv("aiand-orgs-whoami-test-", (dir) => {
  process.env.AIAND_HOME = join(dir, "home");
  process.env.AIAND_CONFIG_DIR = dir;
  process.env.AIAND_KEY_STORAGE = "plaintext";
  delete process.env.AIAND_API_KEY;
  delete process.env.AIAND_BASE_URL;
  delete process.env.AIAND_AUTH_URL;
  delete process.env.AIAND_PROFILE;
  process.env.CI = "1"; // keep housekeeping lines off the stderr path
  process.env.NO_COLOR = "1";
});

// 2030-01-01T00:00:00.000Z — far future so nothing rotates it.
const EXPIRES_AT = 1893456000;
const ENV_KEY = "sk-env-key";
const STORED_KEY = "sk-stored-leftover";

let gateway;
before(async () => {
  gateway = await startMockGateway({
    args: ["--log", join(env.dir, "gateway-requests.jsonl")],
  });
});
after(() => gateway?.stop());

function gatewayRequests() {
  const log = join(env.dir, "gateway-requests.jsonl");
  return existsSync(log) ? readFileSync(log, "utf8") : "";
}

function assertMaskedReport(stdout) {
  assert.equal(stdout.includes(ENV_KEY), false, "the Env fixture key stays masked");
  assert.equal(stdout.includes(STORED_KEY), false, "the stored fixture key stays masked");
}

/**
 * Seed a leftover pasted-key credential (no refresh_token, so openSession
 * never rotates over the network) with a stored Org that is NOT first in the
 * stub list, so order-guessing and stored-marking stay distinguishable.
 * `expiresAt: null` is the shape a fresh paste login saves.
 */
function seedCredential({ expiresAt = EXPIRES_AT } = {}) {
  writeFileSync(
    join(env.dir, "credentials.json"),
    `${JSON.stringify({
      default: {
        origin: "paste",
        bound_to: { auth_url: stubUrl(), api_url: stubUrl() },
        storage: "plaintext",
        ...(expiresAt === null ? {} : { expires_at: expiresAt }),
        user: { id: "u1", email: "dev@example.com" },
        org: { id: "org_2", name: "Second Org" },
      },
    })}\n`,
  );
  writeFileSync(
    join(env.dir, "credentials-plaintext.json"),
    `${JSON.stringify({ default: JSON.stringify({ access_token: STORED_KEY }) })}\n`,
  );
}

const stubUrl = () => `${gateway.url}/stub/two-orgs`;

const cli = (args, overrides = {}) =>
  runCli(args, { env: cliEnv({ AIAND_BASE_URL: stubUrl(), ...overrides }) });

describe("orgs under an Env-key Session", () => {
  test("no Org is marked active despite a leftover stored Credential", async () => {
    seedCredential();
    const { code, stdout } = await cli(["orgs", "--json"], { AIAND_API_KEY: ENV_KEY });
    assert.equal(code, 0);
    const orgs = JSON.parse(stdout);
    assert.equal(orgs.length, 2);
    assert.deepEqual(
      orgs.map((o) => o.active),
      [false, false],
    );
  });

  test("text mode explains the scope is unknown", async () => {
    seedCredential();
    const { code, stdout } = await cli(["orgs"], { AIAND_API_KEY: ENV_KEY });
    assert.equal(code, 0);
    assert.match(stdout, /unknown under AIAND_API_KEY/);
    assert.doesNotMatch(stdout, /\*/);
  });
});

describe("orgs under a stored Credential Session", () => {
  test("the stored Org is still marked active", async () => {
    seedCredential();
    const { code, stdout } = await cli(["orgs", "--json"]);
    assert.equal(code, 0);
    const orgs = JSON.parse(stdout);
    assert.deepEqual(
      orgs.map((o) => [o.id, o.active]),
      [
        ["org_1", false],
        ["org_2", true],
      ],
    );
  });
});

describe("whoami under an Env-key Session", () => {
  test("key_expires_at is null and source is env despite leftover Credential", async () => {
    seedCredential();
    const { code, stdout } = await cli(["whoami", "--json"], { AIAND_API_KEY: ENV_KEY });
    assert.equal(code, 0);
    assertMaskedReport(stdout);
    const identity = JSON.parse(stdout);
    assert.equal(identity.version, 1);
    assert.equal(identity.key_expires_at, null);
    assert.equal(identity.source, "AIAND_API_KEY");
    assert.equal(identity.storage, null);
    assert.equal(identity.org.id, "org_1");
    assert.equal(identity.org.name, "First Org");
    assert.deepEqual(
      identity.organizations.map(({ id, name }) => ({ id, name })),
      [
        { id: "org_1", name: "First Org" },
        { id: "org_2", name: "Second Org" },
      ],
    );
  });

  test("the stored login's Org is not reported as the env key's", async () => {
    seedCredential();
    const { code, stdout } = await cli(["whoami", "--json"], { AIAND_API_KEY: ENV_KEY });
    assert.equal(code, 0);
    assert.notEqual(JSON.parse(stdout).org?.id, "org_2");
  });

  test("text mode reads expiry from AIAND_API_KEY", async () => {
    seedCredential();
    const { code, stdout } = await cli(["whoami"], { AIAND_API_KEY: ENV_KEY });
    assert.equal(code, 0);
    assert.match(stdout, /from AIAND_API_KEY/);
    assert.doesNotMatch(stdout, /rotated automatically/);
  });
});

describe("whoami under a stored Credential Session", () => {
  test("stored-only still shows the stored expiry", async () => {
    seedCredential();
    const { code, stdout } = await cli(["whoami", "--json"]);
    assert.equal(code, 0);
    assertMaskedReport(stdout);
    const identity = JSON.parse(stdout);
    assert.equal(identity.version, 1);
    assert.equal(identity.key_expires_at, new Date(EXPIRES_AT * 1000).toISOString());
    assert.equal(identity.source, "pasted-key");
    assert.equal(identity.storage, "plaintext");
    assert.equal(identity.org.id, "org_2");
    assert.equal(identity.org.name, "Second Org");
    assert.deepEqual(
      identity.organizations.map(({ id, name }) => ({ id, name })),
      [
        { id: "org_1", name: "First Org" },
        { id: "org_2", name: "Second Org" },
      ],
    );
  });

  test("whoami --local --json emits a versioned cached identity report through dist/index.js", async () => {
    seedCredential();
    const requestsBefore = gatewayRequests();
    const { code, stdout, stderr } = await cli(["whoami", "--local", "--json"]);
    assert.equal(code, 0, stderr);
    assert.equal(stderr, "");
    assertMaskedReport(stdout);
    const identity = JSON.parse(stdout);
    assert.ok(identity !== null && typeof identity === "object" && !Array.isArray(identity));
    assert.equal(identity.version, 1);
    assert.equal(identity.user.id, "u1");
    assert.equal(identity.user.email, "dev@example.com");
    assert.equal(identity.org.id, "org_2");
    assert.equal(identity.org.name, "Second Org");
    assert.deepEqual(
      identity.organizations.map(({ id, name }) => ({ id, name })),
      [{ id: "org_2", name: "Second Org" }],
    );
    assert.equal(identity.key_expires_at, new Date(EXPIRES_AT * 1000).toISOString());
    assert.equal(identity.source, "pasted-key");
    assert.equal(identity.storage, "plaintext");
    assert.equal(gatewayRequests(), requestsBefore, "--local makes zero gateway requests");
  });

  test("whoami --local aligns Japanese CJK fields and preserves English spacing through dist/index.js", async () => {
    seedCredential();

    const displayColumns = (text) => {
      let columns = 0;
      for (const character of text) {
        columns += /[　-鿿＀-｠]/.test(character) ? 2 : 1;
      }
      return columns;
    };
    const readFields = (stdout, labels) => {
      const lines = stdout.replaceAll("\r\n", "\n").trimEnd().split("\n");
      assert.equal(lines.length, labels.length, stdout);
      return lines.map((line, index) => {
        const label = labels[index];
        assert.ok(line.startsWith(label), `expected ${label} in ${JSON.stringify(line)}`);
        const value = line.slice(label.length).trimStart();
        assert.ok(value, `expected a populated value for ${label}`);
        const prefix = line.slice(0, line.length - value.length);
        return { value, prefixColumns: displayColumns(prefix) };
      });
    };
    const expectedIdentity = ["dev@example.com", "u1", "Second Org (org_2)", "default"];

    const japanese = await cli(["whoami", "--local", "--lang", "ja"]);
    assert.equal(japanese.code, 0, japanese.stderr);
    const japaneseFields = readFields(japanese.stdout, [
      "メール",
      "ユーザー ID",
      "組織",
      "プロファイル",
      "API",
      "キー",
      "取得元",
      "保存先",
      "有効期限",
    ]);
    assert.deepEqual(
      japaneseFields.slice(0, 4).map(({ value }) => value),
      expectedIdentity,
    );
    assert.deepEqual(
      japaneseFields.map(({ prefixColumns }) => prefixColumns),
      Array(9).fill(14),
      japanese.stdout,
    );

    const english = await cli(["whoami", "--local", "--lang", "en"]);
    assert.equal(english.code, 0, english.stderr);
    const englishFields = readFields(english.stdout, [
      "email",
      "user id",
      "org",
      "profile",
      "api",
      "key",
      "source",
      "storage",
      "expires",
    ]);
    assert.deepEqual(
      englishFields.slice(0, 4).map(({ value }) => value),
      expectedIdentity,
    );
    assert.deepEqual(
      englishFields.map(({ prefixColumns }) => prefixColumns),
      Array(9).fill(9),
      english.stdout,
    );
  });
});

describe("whoami under a pasted-key Credential without an expiry", () => {
  test("text mode says the key never expires", async () => {
    seedCredential({ expiresAt: null });
    const { code, stdout } = await cli(["whoami"]);
    assert.equal(code, 0);
    assert.match(stdout, /never \(pasted key\)/);
    assert.doesNotMatch(stdout, /from AIAND_API_KEY/);
  });

  test("--json has a null expiry and the pasted-key source", async () => {
    seedCredential({ expiresAt: null });
    const { code, stdout } = await cli(["whoami", "--json"]);
    assert.equal(code, 0);
    const identity = JSON.parse(stdout);
    assert.equal(identity.key_expires_at, null);
    assert.equal(identity.source, "pasted-key");
    assert.equal(identity.storage, "plaintext");
  });
});
