import { AGENTS } from "../agents/registry.js";
import { nearestMatch } from "../cli/args.js";
import { isJa } from "../cli/i18n.js";
import * as chat from "./chat.js";
import * as config from "./config.js";
import * as init from "./init.js";
import * as key from "./key.js";
import * as login from "./login.js";
import * as logout from "./logout.js";
import * as logs from "./logs.js";
import * as models from "./models.js";
import * as orgs from "./orgs.js";
import * as restore from "./restore.js";
import * as run from "./run.js";
import * as runAgent from "./run-agent.js";
import * as status from "./status.js";
import * as sync from "./sync.js";
import * as usage from "./usage.js";
import * as whoami from "./whoami.js";

export type Command = {
  name: string;
  summary: string;
  summaryJa?: string;
  help: string;
  helpText?: () => string;
  run: (argv: string[]) => Promise<void>;
  aliases?: string[];
};

export const COMMANDS: Command[] = [
  {
    name: "login",
    summary: "Sign in with a browser approval",
    summaryJa: "ブラウザ承認でサインインする",
    help: login.help,
    run: login.run,
  },
  {
    name: "logout",
    summary: "End this machine's session",
    summaryJa: "この端末のセッションを終了する",
    help: logout.help,
    run: logout.run,
  },
  {
    name: "whoami",
    summary: "Show the signed-in identity",
    summaryJa: "サインイン中のアカウント情報を表示する",
    help: whoami.help,
    run: whoami.run,
  },
  {
    name: "run",
    summary: "Send one prompt and print the answer",
    summaryJa: "プロンプトを 1 回送信して応答を表示する",
    aliases: ["ask"],
    help: run.help,
    run: run.run,
  },
  {
    name: "chat",
    summary: "Interactive conversation",
    summaryJa: "対話形式でチャットする",
    help: chat.help,
    run: chat.run,
  },
  {
    name: "models",
    summary: "List the model catalog",
    summaryJa: "利用可能なモデル一覧を表示する",
    aliases: ["ls-models"],
    help: models.help,
    run: models.run,
  },
  {
    name: "logs",
    summary: "Recent inference requests",
    summaryJa: "最近の推論リクエスト履歴を表示する",
    help: logs.help,
    run: logs.run,
  },
  {
    name: "usage",
    summary: "Request and token usage",
    summaryJa: "リクエスト数とトークン使用量を表示する",
    aliases: ["analytics"],
    help: usage.help,
    run: usage.run,
  },
  {
    name: "orgs",
    summary: "List your organizations",
    summaryJa: "所属する組織一覧を表示する",
    help: orgs.help,
    run: orgs.run,
  },
  {
    name: "config",
    summary: "Inspect and change stored settings",
    summaryJa: "保存済み設定の確認・変更を行う",
    help: config.help,
    helpText: config.configHelp,
    run: config.run,
  },
  {
    name: "init",
    summary: "Detect agents and wire them to ai&",
    summaryJa: "エージェントを検出して ai& に接続する",
    help: init.help,
    run: init.run,
  },
  {
    name: "restore",
    summary: "Restore a pre-aiand config snapshot",
    summaryJa: "aiand 設定前のスナップショットを復元する",
    help: restore.help,
    run: restore.run,
  },
  {
    name: "status",
    summary: "Show auth and agent wiring",
    summaryJa: "認証状態とエージェント設定を表示する",
    help: status.help,
    helpText: status.statusHelp,
    run: status.run,
  },
  {
    name: "sync",
    summary: "Reconcile wired agents with allowed models",
    summaryJa: "設定済みエージェントを許可モデルに同期する",
    help: sync.help,
    helpText: sync.syncHelp,
    run: sync.run,
  },
  {
    name: "run-agent",
    summary: "Run a coding agent on ai& for one session",
    summaryJa: "コーディングエージェントを 1 セッション実行する",
    help: runAgent.help,
    helpText: runAgent.runAgentHelp,
    run: runAgent.run,
  },
  {
    name: "key",
    summary: "Print the active session key",
    summaryJa: "有効なセッションキーを表示する",
    help: key.help,
    run: key.run,
  },
];

export function commandSummary(command: Command): string {
  return isJa() && command.summaryJa ? command.summaryJa : command.summary;
}

export function commandHelp(command: Command): string {
  return command.helpText ? command.helpText() : command.help;
}

export function findCommand(name: string): Command | undefined {
  return COMMANDS.find((c) => c.name === name || c.aliases?.includes(name));
}

export function suggest(name: string): string | undefined {
  // Agent nouns are valid dispatch targets, so include them in the
  // suggestion candidate set alongside commands.
  const candidates = [
    ...COMMANDS.map((c) => c.name),
    ...AGENTS.flatMap((a) => [a.id, ...(a.aliases ?? [])]),
  ];
  return nearestMatch(name, candidates);
}
