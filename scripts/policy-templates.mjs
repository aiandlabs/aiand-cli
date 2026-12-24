#!/usr/bin/env node
// Renders the managed-policy templates under packaging/policy from one table:
// Group Policy (ADMX, ADML in en-US and ja-JP), an Intune custom profile for
// Windows, a macOS configuration profile, a preference file and a Jamf Pro
// schema, and a Linux policy.json with its JSON Schema.
//
//   node scripts/policy-templates.mjs          write the files
//   node scripts/policy-templates.mjs --check  fail when a file is stale
//
// test/policy-templates.test.mjs checks the files against the CLI's own
// policy readers (dist/policy.js), so a setting added to the readers without
// a template, or the other way round, fails the suite.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { AGENTS } from "../dist/agents/registry.js";
import { DEFAULT_BASE_URL } from "../dist/config.js";
import {
  MACOS_POLICY_PATH,
  MANAGED_POLICY_SETTINGS,
  WINDOWS_MACHINE_POLICY_KEY,
} from "../dist/policy.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
export const POLICY_TEMPLATE_DIR = join(ROOT, "packaging", "policy");

/** The macOS preference domain and the registry key below HKLM/HKCU. */
export const MACOS_DOMAIN = "com.aiand.cli";
export const REGISTRY_KEY = WINDOWS_MACHINE_POLICY_KEY.slice("HKLM\\".length);
/** ADMX namespace, categories and the Intune ADMX-ingestion names built from them. */
export const ADMX_NAMESPACE = "aiand.Policies.aiandCli";
export const ADMX_PREFIX = "aiand";
export const ADMX_CATEGORIES = ["aiand", "aiandCli"];
export const INTUNE_APP_NAME = "aiand";
export const INTUNE_ADMX_FILE_ID = "aiandCli";
/** The Windows policy CSP's delimiter between the strings of a multiText element. */
export const INTUNE_MULTITEXT_SEPARATOR = "&#xF000;";

const AGENT_IDS = AGENTS.map((agent) => agent.id);

/**
 * One row per managed-policy setting. `example` is the value the samples
 * carry; `disabled` is what a boolean's "Disabled" state writes.
 */
export const POLICY_SETTINGS = [
  {
    name: "baseUrl",
    kind: "text",
    example: DEFAULT_BASE_URL,
    en: {
      title: "ai& API endpoint",
      label: "Endpoint URL",
      explain: [
        `The ai& API base URL the CLI uses for sign-in and API calls, for example ${DEFAULT_BASE_URL}. Use https, and leave out /v1.`,
        "Enabled: the CLI uses this endpoint. User settings, environment variables and command-line flags cannot change it.",
        "Disabled or Not configured: users choose the endpoint.",
        `Registry value: baseUrl (REG_SZ) under ${REGISTRY_KEY}.`,
      ],
    },
    ja: {
      title: "ai& API エンドポイント",
      label: "エンドポイント URL",
      explain: [
        `CLI がサインインと API 呼び出しに使う ai& API のベース URL です（例: ${DEFAULT_BASE_URL}）。https を使い、/v1 は付けません。`,
        "有効: CLI はこのエンドポイントを使います。ユーザー設定、環境変数、コマンドラインのフラグでは変更できません。",
        "無効または未構成: ユーザーがエンドポイントを選びます。",
        `レジストリ値: ${REGISTRY_KEY} の baseUrl（REG_SZ）。`,
      ],
    },
  },
  {
    name: "allowedModels",
    kind: "list",
    example: ["example-model-id"],
    en: {
      title: "Models agents may be set up with",
      label: "Model ids, one per line",
      explain: [
        "The model ids that `aiand <agent> on` may write into a coding agent's configuration. Enter one model id per line, with no blank lines and no spaces around an id.",
        "Enabled: only these models can be chosen. An empty list allows none.",
        "Disabled or Not configured: any model in the account's catalog.",
        `Registry value: allowedModels (REG_MULTI_SZ) under ${REGISTRY_KEY}.`,
      ],
    },
    ja: {
      title: "エージェントに設定できるモデル",
      label: "モデル ID（1 行に 1 つ）",
      explain: [
        "`aiand <agent> on` がコーディングエージェントの設定に書き込めるモデル ID です。1 行に 1 つ入力し、空行や ID の前後の空白は入れないでください。",
        "有効: このモデルだけを選べます。空のリストではどのモデルも選べません。",
        "無効または未構成: アカウントのカタログにあるすべてのモデル。",
        `レジストリ値: ${REGISTRY_KEY} の allowedModels（REG_MULTI_SZ）。`,
      ],
    },
  },
  {
    name: "allowedAgents",
    kind: "list",
    // Clients reject the whole list on an unknown id. Keep deployed examples
    // stable when an adapter ships, while the editor help lists every choice.
    example: [
      "opencode",
      "claude",
      "codex",
      "pi",
      "omp",
      "copilot",
      "copilot-app",
      "hermes",
      "jouzu",
    ],
    en: {
      title: "Coding agents that may be set up",
      label: "Agent ids, one per line",
      explain: [
        `The coding agents that \`aiand <agent> on\`, \`aiand init\` and opening an agent may set up. Enter one agent id per line, with no blank lines: ${AGENT_IDS.join(", ")}.`,
        "Upgrade all target devices before adding a new id. Older clients block all agent setup if any id is unknown.",
        "Enabled: only these agents can be set up. An empty list blocks all setup. Turning an agent off and `aiand status` stay available.",
        "Disabled or Not configured: every agent.",
        `Registry value: allowedAgents (REG_MULTI_SZ) under ${REGISTRY_KEY}.`,
      ],
    },
    ja: {
      title: "設定できるコーディングエージェント",
      label: "エージェント ID（1 行に 1 つ）",
      explain: [
        `\`aiand <agent> on\`、\`aiand init\`、エージェントを開く操作で設定できるコーディングエージェントです。1 行に 1 つ、空行を入れずに入力します: ${AGENT_IDS.join(", ")}。`,
        "新しい ID を追加する前に、すべての対象端末の CLI を更新してください。未対応の ID が 1 つでもあると、古い CLI ではすべてのエージェントの設定がブロックされます。",
        "有効: このエージェントだけを設定できます。空のリストではどのエージェントも設定できません。エージェントをオフにする操作と `aiand status` は引き続き使えます。",
        "無効または未構成: すべてのエージェント。",
        `レジストリ値: ${REGISTRY_KEY} の allowedAgents（REG_MULTI_SZ）。`,
      ],
    },
  },
  {
    name: "telemetry",
    kind: "boolean",
    example: false,
    en: {
      title: "Allow telemetry",
      explain: [
        "Whether the CLI may send usage telemetry.",
        "Disabled: telemetry is off, and users cannot turn it on.",
        "Enabled: telemetry is allowed.",
        "Not configured: users decide.",
        `Registry value: telemetry (REG_DWORD, 0 or 1) under ${REGISTRY_KEY}.`,
      ],
    },
    ja: {
      title: "テレメトリを許可する",
      explain: [
        "CLI が利用状況のテレメトリを送信できるかどうかです。",
        "無効: テレメトリはオフになり、ユーザーはオンにできません。",
        "有効: テレメトリを許可します。",
        "未構成: ユーザーが決めます。",
        `レジストリ値: ${REGISTRY_KEY} の telemetry（REG_DWORD、0 または 1）。`,
      ],
    },
  },
  {
    name: "selfUpdate",
    kind: "boolean",
    example: false,
    en: {
      title: "Allow self-update",
      explain: [
        "Whether the CLI may update itself and offer updates.",
        "Disabled: the CLI neither updates itself nor offers updates; IT deploys new versions.",
        "Enabled: self-update is allowed.",
        "Not configured: users decide.",
        `Registry value: selfUpdate (REG_DWORD, 0 or 1) under ${REGISTRY_KEY}.`,
      ],
    },
    ja: {
      title: "自動更新を許可する",
      explain: [
        "CLI が自身を更新したり、更新を案内したりできるかどうかです。",
        "無効: CLI は自身を更新せず、更新も案内しません。新しいバージョンは IT が配布します。",
        "有効: 自動更新を許可します。",
        "未構成: ユーザーが決めます。",
        `レジストリ値: ${REGISTRY_KEY} の selfUpdate（REG_DWORD、0 または 1）。`,
      ],
    },
  },
  {
    name: "requireClaudeSandbox",
    kind: "boolean",
    example: true,
    en: {
      title: "Require Claude Code sandbox",
      explain: [
        "Whether to enforce aiand's Claude Code sandbox and credential-scrubbing protections on Claude Code session launches (`aiand claude` and `aiand run-agent claude`). This setting does not cover other agents, and does not add an aiand sandbox to plain `claude` after `aiand claude on`.",
        "Enabled: refuses `--no-sandbox` and `--allow-project-hooks` before launch (project hooks run outside the Bash sandbox), and keeps `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` on even if the user's Claude Code settings set it to `0`. Launches without those flags are not blocked, including on hosts without sandbox support.",
        "Disabled or Not configured: users may pass `--no-sandbox` or `--allow-project-hooks` for one session, or set `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB` to `0` in their own user settings.",
        `Registry value: requireClaudeSandbox (REG_DWORD, 0 or 1) under ${REGISTRY_KEY}.`,
      ],
    },
    ja: {
      title: "Claude Code サンドボックスを必須にする",
      explain: [
        "Claude Code のセッション起動（`aiand claude` および `aiand run-agent claude`）で aiand のサンドボックスと認証情報の環境変数除外を強制するかどうかです。ほかのエージェントには適用されず、`aiand claude on` 後の通常の `claude` 起動に aiand のサンドボックスを追加するものでもありません。",
        "有効: `--no-sandbox` と `--allow-project-hooks`（プロジェクトフックは Bash サンドボックス外で実行されます）を起動前に拒否し、ユーザーの Claude Code 設定で `0` が指定されていても `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` を有効のままにします。これらのフラグを使わない起動はブロックしません（サンドボックス非対応のホストを含む）。",
        "無効または未構成: ユーザーは 1 セッション限りで `--no-sandbox` や `--allow-project-hooks` を指定でき、自身のユーザー設定で `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB` を `0` にすることもできます。",
        `レジストリ値: ${REGISTRY_KEY} の requireClaudeSandbox（REG_DWORD、0 または 1）。`,
      ],
    },
  },
  {
    name: "downloadMirror",
    kind: "text",
    example: "https://artifactory.example.com/artifactory/github-aiand-cli/releases",
    en: {
      title: "Installer download mirror URL",
      label: "Mirror base URL",
      explain: [
        "The https base URL that install.sh and install.ps1 download release files from (for example https://artifactory.example.com/artifactory/github-aiand-cli/releases). Use https with no credentials, query or fragment.",
        "Enabled: installs and updates use this mirror without a flag; `--mirror` naming a different URL is refused. `--from` offline bundles stay available.",
        "Disabled or Not configured: installers download from GitHub releases unless `--mirror` is given.",
        `Registry value: downloadMirror (REG_SZ) under ${REGISTRY_KEY}.`,
      ],
    },
    ja: {
      title: "インストーラーのダウンロードミラー URL",
      label: "ミラーのベース URL",
      explain: [
        "install.sh と install.ps1 がリリースファイルをダウンロードする https のベース URL です（例: https://artifactory.example.com/artifactory/github-aiand-cli/releases）。認証情報・クエリ・フラグメントのない https URL を指定します。",
        "有効: インストールと更新はフラグなしでこのミラーを使い、別の URL を指定した `--mirror` は拒否されます。`--from` によるオフラインバンドルは引き続き使えます。",
        "無効または未構成: `--mirror` を指定しない限り GitHub リリースからダウンロードします。",
        `レジストリ値: ${REGISTRY_KEY} の downloadMirror（REG_SZ）。`,
      ],
    },
  },
  {
    name: "proxyPac",
    kind: "text",
    example: "https://proxy.example.com/proxy.pac",
    en: {
      title: "Proxy auto-configuration (PAC) URL",
      label: "PAC URL or auto",
      explain: [
        "The PAC file URL every request is routed by (for example https://proxy.example.com/proxy.pac), or `auto` for WPAD. Ignored while HTTPS_PROXY or HTTP_PROXY is set.",
        "Enabled: the CLI routes requests through this PAC configuration, overriding AIAND_PROXY_PAC and the operating system's proxy settings.",
        "Disabled or Not configured: the CLI reads AIAND_PROXY_PAC, then the operating system's proxy settings.",
        `Registry value: proxyPac (REG_SZ) under ${REGISTRY_KEY}.`,
      ],
    },
    ja: {
      title: "プロキシ自動構成 (PAC) URL",
      label: "PAC の URL または auto",
      explain: [
        "すべてのリクエストの経路を決める PAC ファイルの URL（例: https://proxy.example.com/proxy.pac）、または WPAD を使う `auto` です。HTTPS_PROXY または HTTP_PROXY が設定されている間は無視されます。",
        "有効: CLI は AIAND_PROXY_PAC やオペレーティングシステムのプロキシ設定より優先して、この PAC 設定を使います。",
        "無効または未構成: CLI は AIAND_PROXY_PAC、次にオペレーティングシステムのプロキシ設定を読み取ります。",
        `レジストリ値: ${REGISTRY_KEY} の proxyPac（REG_SZ）。`,
      ],
    },
  },
  {
    name: "verbosity",
    kind: "text",
    enum: ["quiet", "normal", "verbose"],
    example: "verbose",
    en: {
      title: "Policy and drift notice verbosity",
      label: "Verbosity (quiet, normal, or verbose)",
      explain: [
        "Default detail level for model-policy notices, `aiand status`, and `aiand sync`: `quiet`, `normal`, or `verbose`.",
        "Enabled: sets the default verbosity when no `--verbose`/`--quiet` flag or `AIAND_VERBOSITY` environment variable is given.",
        "Disabled or Not configured: uses the user's configured verbosity or `normal`.",
        `Registry value: verbosity (REG_SZ) under ${REGISTRY_KEY}.`,
      ],
    },
    ja: {
      title: "ポリシーと構成ドリフト通知の詳細度",
      label: "詳細度（quiet、normal、または verbose）",
      explain: [
        "モデルポリシー通知、`aiand status`、`aiand sync` の既定の詳細度です（`quiet`、`normal`、`verbose`）。",
        "有効: `--verbose`/`--quiet` フラグや `AIAND_VERBOSITY` 環境変数が指定されていない場合の既定の詳細度を設定します。",
        "無効または未構成: ユーザー設定の詳細度、または `normal` を使います。",
        `レジストリ値: ${REGISTRY_KEY} の verbosity（REG_SZ）。`,
      ],
    },
  },
  {
    name: "language",
    kind: "text",
    enum: ["en", "ja"],
    example: "ja",
    en: {
      title: "CLI display language",
      label: "Language (en or ja)",
      explain: [
        "Default display language for CLI prompts, notices, and help: `en` or `ja`. Commands, flags, exit codes, and `--json` keys stay English.",
        "Enabled: sets the default language when no `--lang` flag or `AIAND_LANG` environment variable is given.",
        "Disabled or Not configured: uses the user's configured language or the operating system locale.",
        `Registry value: language (REG_SZ) under ${REGISTRY_KEY}.`,
      ],
    },
    ja: {
      title: "CLI の表示言語",
      label: "表示言語（en または ja）",
      explain: [
        "CLI のプロンプト、通知、ヘルプの既定の表示言語です（`en` または `ja`）。コマンド名、フラグ、終了コード、`--json` のキーは英語のまま固定されます。",
        "有効: `--lang` フラグや `AIAND_LANG` 環境変数が指定されていない場合の既定の表示言語を設定します。",
        "無効または未構成: ユーザー設定の表示言語、またはオペレーティングシステムのロケールを使います。",
        `レジストリ値: ${REGISTRY_KEY} の language（REG_SZ）。`,
      ],
    },
  },
];

const STRINGS = {
  en: {
    culture: "en-US",
    displayName: "ai& CLI",
    description: "Managed settings for the ai& command line interface.",
    categoryVendor: "ai&",
    categoryCli: "ai& CLI",
    supported: "ai& CLI with managed policy support (0.9 and later)",
    profileName: "ai& CLI managed settings",
    profileDescription:
      "Settings for the ai& command line interface that users cannot change. Remove the keys you do not manage.",
    intuneDescription:
      "Installs the ai& CLI administrative template and sets its policies. Remove the settings you do not manage.",
    intuneAdmx: "ai& CLI administrative template",
  },
  ja: {
    culture: "ja-JP",
    displayName: "ai& CLI",
    description: "ai& コマンドラインインターフェイスの管理設定です。",
    categoryVendor: "ai&",
    categoryCli: "ai& CLI",
    supported: "管理ポリシーに対応した ai& CLI（0.9 以降）",
  },
};

function xml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** A stable UUID derived from a name, so re-rendering never changes a profile's identity. */
export function stableUuid(name) {
  const hex = createHash("sha1").update(`aiand-cli:${name}`).digest("hex");
  const variant = ((Number.parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `5${hex.slice(13, 16)}`,
    `${variant}${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ]
    .join("-")
    .toUpperCase();
}

export function renderAdmx() {
  const policies = POLICY_SETTINGS.map((setting) => {
    const open = `    <policy name="${setting.name}" class="Both" displayName="$(string.${setting.name})" explainText="$(string.${setting.name}_Explain)"`;
    const common = [
      `      <parentCategory ref="${ADMX_CATEGORIES.at(-1)}" />`,
      '      <supportedOn ref="SUPPORTED_aiandCli" />',
    ];
    if (setting.kind === "boolean") {
      return [
        `${open} key="${REGISTRY_KEY}" valueName="${setting.name}">`,
        ...common,
        '      <enabledValue><decimal value="1" /></enabledValue>',
        '      <disabledValue><decimal value="0" /></disabledValue>',
        "    </policy>",
      ].join("\n");
    }
    const element =
      setting.kind === "text"
        ? `<text id="${setting.name}" valueName="${setting.name}" required="true" maxLength="2048" />`
        : `<multiText id="${setting.name}" valueName="${setting.name}" maxLength="1024" maxStrings="1000" />`;
    return [
      `${open} presentation="$(presentation.${setting.name})" key="${REGISTRY_KEY}">`,
      ...common,
      `      <elements>${element}</elements>`,
      "    </policy>",
    ].join("\n");
  });
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    "<!-- Generated by scripts/policy-templates.mjs. Do not edit. -->",
    '<policyDefinitions xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" revision="1.0" schemaVersion="1.0" xmlns="http://schemas.microsoft.com/GroupPolicy/2006/07/PolicyDefinitions">',
    "  <policyNamespaces>",
    `    <target prefix="${ADMX_PREFIX}" namespace="${ADMX_NAMESPACE}" />`,
    "  </policyNamespaces>",
    '  <resources minRequiredRevision="1.0" />',
    "  <supportedOn>",
    "    <definitions>",
    '      <definition name="SUPPORTED_aiandCli" displayName="$(string.SUPPORTED_aiandCli)" />',
    "    </definitions>",
    "  </supportedOn>",
    "  <categories>",
    `    <category name="${ADMX_CATEGORIES[0]}" displayName="$(string.category_${ADMX_CATEGORIES[0]})" />`,
    `    <category name="${ADMX_CATEGORIES[1]}" displayName="$(string.category_${ADMX_CATEGORIES[1]})">`,
    `      <parentCategory ref="${ADMX_CATEGORIES[0]}" />`,
    "    </category>",
    "  </categories>",
    "  <policies>",
    ...policies,
    "  </policies>",
    "</policyDefinitions>",
    "",
  ].join("\n");
}

export function renderAdml(locale) {
  const text = STRINGS[locale];
  const strings = [
    ["category_aiand", text.categoryVendor],
    ["category_aiandCli", text.categoryCli],
    ["SUPPORTED_aiandCli", text.supported],
    ...POLICY_SETTINGS.flatMap((setting) => [
      [setting.name, setting[locale].title],
      [`${setting.name}_Explain`, plainText(setting[locale].explain, locale).join("\n\n")],
    ]),
  ];
  const presentations = POLICY_SETTINGS.filter((setting) => setting.kind !== "boolean").map(
    (setting) => {
      const control =
        setting.kind === "text"
          ? `<textBox refId="${setting.name}"><label>${xml(setting[locale].label)}</label></textBox>`
          : `<multiTextBox refId="${setting.name}">${xml(setting[locale].label)}</multiTextBox>`;
      return `      <presentation id="${setting.name}">${control}</presentation>`;
    },
  );
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    "<!-- Generated by scripts/policy-templates.mjs. Do not edit. -->",
    '<policyDefinitionResources xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" revision="1.0" schemaVersion="1.0" xmlns="http://schemas.microsoft.com/GroupPolicy/2006/07/PolicyDefinitions">',
    `  <displayName>${xml(text.displayName)}</displayName>`,
    `  <description>${xml(text.description)}</description>`,
    "  <resources>",
    "    <stringTable>",
    ...strings.map(([id, value]) => `      <string id="${id}">${xml(value)}</string>`),
    "    </stringTable>",
    "    <presentationTable>",
    ...presentations,
    "    </presentationTable>",
    "  </resources>",
    "</policyDefinitionResources>",
    "",
  ].join("\n");
}

/** The Windows policy CSP path of one ingested ADMX policy. */
export function intuneOmaUri(setting, scope = "Device") {
  return `./${scope}/Vendor/MSFT/Policy/Config/${INTUNE_APP_NAME}~Policy~${ADMX_CATEGORIES.join("~")}/${setting.name}`;
}

/** The SyncML data that sets one ingested ADMX policy to `value`. */
export function intuneValue(setting, value) {
  if (setting.kind === "boolean") return value ? "<enabled/>" : "<disabled/>";
  const data =
    setting.kind === "list" ? value.map(xml).join(INTUNE_MULTITEXT_SEPARATOR) : xml(value);
  return `<enabled/><data id="${setting.name}" value="${data}"/>`;
}

export function renderIntuneProfile() {
  const text = STRINGS.en;
  const profile = {
    "@odata.type": "#microsoft.graph.windows10CustomConfiguration",
    displayName: text.profileName,
    description: text.intuneDescription,
    omaSettings: [
      {
        "@odata.type": "#microsoft.graph.omaSettingString",
        displayName: text.intuneAdmx,
        omaUri: `./Device/Vendor/MSFT/Policy/ConfigOperations/ADMXInstall/${INTUNE_APP_NAME}/Policy/${INTUNE_ADMX_FILE_ID}`,
        value: renderAdmx(),
      },
      ...POLICY_SETTINGS.map((setting) => ({
        "@odata.type": "#microsoft.graph.omaSettingString",
        displayName: setting.en.title,
        omaUri: intuneOmaUri(setting),
        value: intuneValue(setting, setting.example),
      })),
    ],
  };
  return `${JSON.stringify(profile, null, 2)}\n`;
}

function plistValue(value, indent) {
  const pad = "\t".repeat(indent);
  if (typeof value === "boolean") return [`${pad}<${value}/>`];
  if (typeof value === "string") return [`${pad}<string>${xml(value)}</string>`];
  if (typeof value === "number") return [`${pad}<integer>${value}</integer>`];
  if (Array.isArray(value)) {
    return [
      `${pad}<array>`,
      ...value.flatMap((item) => plistValue(item, indent + 1)),
      `${pad}</array>`,
    ];
  }
  return [
    `${pad}<dict>`,
    ...Object.entries(value).flatMap(([key, item]) => [
      `${pad}\t<key>${xml(key)}</key>`,
      ...plistValue(item, indent + 1),
    ]),
    `${pad}</dict>`,
  ];
}

function plistDocument(value) {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    ...plistValue(value, 0),
    "</plist>",
    "",
  ].join("\n");
}

function exampleSettings() {
  return Object.fromEntries(POLICY_SETTINGS.map((setting) => [setting.name, setting.example]));
}

export function renderMobileconfig() {
  const text = STRINGS.en;
  return plistDocument({
    PayloadContent: [
      {
        PayloadDisplayName: text.profileName,
        PayloadIdentifier: `${MACOS_DOMAIN}.policy.settings`,
        PayloadType: MACOS_DOMAIN,
        PayloadUUID: stableUuid("mobileconfig-settings"),
        PayloadVersion: 1,
        ...exampleSettings(),
      },
    ],
    PayloadDescription: text.profileDescription,
    PayloadDisplayName: text.profileName,
    PayloadIdentifier: `${MACOS_DOMAIN}.policy`,
    PayloadRemovalDisallowed: true,
    PayloadScope: "System",
    PayloadType: "Configuration",
    PayloadUUID: stableUuid("mobileconfig"),
    PayloadVersion: 1,
  });
}

/** The bare preference file: Intune's macOS "Preference file" profile and Jamf's custom settings take it. */
export function renderPreferencePlist() {
  return plistDocument(exampleSettings());
}

function jsonSchemaType(setting) {
  if (setting.kind === "boolean") return { type: "boolean" };
  if (setting.kind === "text") {
    return {
      type: "string",
      minLength: 1,
      pattern: "^\\S(.*\\S)?$",
      ...(setting.enum ? { enum: setting.enum } : {}),
    };
  }
  return { type: "array", items: { type: "string", minLength: 1, pattern: "^\\S(.*\\S)?$" } };
}

/** Group Policy editors and Jamf show explain text as is: no Markdown code spans. */
function plainText(lines, locale) {
  const quote = locale === "ja" ? "「$1」" : '"$1"';
  return lines.map((line) => line.replace(/`([^`]+)`/g, quote));
}

function explainLines(setting) {
  return plainText(
    setting.en.explain.filter((line) => !line.startsWith("Registry value:")),
    "en",
  ).join(" ");
}

export function renderJamfSchema() {
  const schema = {
    title: `ai& CLI (${MACOS_DOMAIN})`,
    description: STRINGS.en.profileDescription,
    __preferencedomain: MACOS_DOMAIN,
    options: { remove_empty_properties: true },
    properties: Object.fromEntries(
      POLICY_SETTINGS.map((setting, index) => {
        const type = jsonSchemaType(setting);
        return [
          setting.name,
          {
            title: setting.en.title,
            description: explainLines(setting),
            property_order: (index + 1) * 5,
            ...type,
            ...(setting.kind === "list"
              ? { items: { ...type.items, title: setting.en.label } }
              : {}),
          },
        ];
      }),
    ),
  };
  return `${JSON.stringify(schema, null, 2)}\n`;
}

export function renderLinuxPolicy() {
  return `${JSON.stringify(exampleSettings(), null, 2)}\n`;
}

export function renderLinuxSchema() {
  const schema = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: "https://github.com/aiandlabs/aiand-cli/blob/main/packaging/policy/linux/policy.schema.json",
    title: "ai& CLI managed policy (/etc/aiand/policy.json)",
    description:
      "One JSON object, in a regular file owned by root. An unknown key, a wrong type, a blank string or a string with spaces around it makes the CLI refuse to run.",
    type: "object",
    additionalProperties: false,
    properties: Object.fromEntries(
      POLICY_SETTINGS.map((setting) => [
        setting.name,
        { description: explainLines(setting), ...jsonSchemaType(setting) },
      ]),
    ),
  };
  return `${JSON.stringify(schema, null, 2)}\n`;
}

/** Every generated file, relative to packaging/policy, with its contents. */
export function renderPolicyTemplates() {
  return {
    "windows/aiand.admx": renderAdmx(),
    "windows/en-US/aiand.adml": renderAdml("en"),
    "windows/ja-JP/aiand.adml": renderAdml("ja"),
    "windows/intune-custom-profile.json": renderIntuneProfile(),
    [`macos/${MACOS_DOMAIN}.mobileconfig`]: renderMobileconfig(),
    [`macos/${MACOS_DOMAIN}.plist`]: renderPreferencePlist(),
    [`macos/${MACOS_DOMAIN}.jamf.json`]: renderJamfSchema(),
    "linux/policy.json": renderLinuxPolicy(),
    "linux/policy.schema.json": renderLinuxSchema(),
  };
}

function assertMatchesReaders() {
  const names = POLICY_SETTINGS.map((setting) => `${setting.name}:${setting.kind}`).sort();
  const readers = Object.entries(MANAGED_POLICY_SETTINGS)
    .map(([name, kind]) => `${name}:${kind}`)
    .sort();
  if (names.join() !== readers.join()) {
    throw new Error(
      `packaging templates (${names.join(", ")}) differ from the policy readers (${readers.join(", ")}): update POLICY_SETTINGS in scripts/policy-templates.mjs`,
    );
  }
  if (!MACOS_POLICY_PATH.endsWith(`/${MACOS_DOMAIN}.plist`)) {
    throw new Error(`the macOS reader no longer reads the ${MACOS_DOMAIN} domain`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    assertMatchesReaders();
    const check = process.argv.includes("--check");
    const stale = [];
    for (const [path, contents] of Object.entries(renderPolicyTemplates())) {
      const file = join(POLICY_TEMPLATE_DIR, path);
      if (check) {
        let current = null;
        try {
          current = readFileSync(file, "utf8");
        } catch {}
        if (current !== contents) stale.push(path);
      } else {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, contents, "utf8");
      }
    }
    if (stale.length > 0) {
      throw new Error(
        `stale: ${stale.join(", ")}. Run node scripts/policy-templates.mjs after npm run build.`,
      );
    }
  } catch (error) {
    console.error(`policy-templates: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
