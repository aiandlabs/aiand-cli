import type { AgentAdapter } from "../agents/types.js";
import { isJa, msg } from "../cli/i18n.js";
import { safeLine, style } from "../cli/output.js";
import { agentHome } from "../config.js";

export function agentHelp(adapter: AgentAdapter): string {
  if (adapter.launcherOnly) {
    return `${style.bold(`aiand ${adapter.id}`)} -- ${msg(
      `Open one ${adapter.label} session on ai&`,
      `${adapter.label} を ai& で 1 セッション起動`,
    )}

${msg("Usage", "使い方")}
  aiand [--profile <name>] [--base-url <url>] ${adapter.id} [--model <id>] [args…]
  aiand ${adapter.id} status [--json]

${msg(
  "Choose a model with /model. Your usual connection settings stay unchanged.",
  "/model でモデルを選択できます。既存の接続設定は変更しません。",
)}

${msg("Options", "オプション")}
      --model <id>       ${msg("start with this ai& model", "指定した ai& モデルで起動")}
      --profile <name>   ${msg("use a stored profile", "使用するプロファイルを指定")}
      --base-url <url>   ${msg("use a different API endpoint", "API エンドポイントを指定")}
      --json             ${msg("show status as JSON", "状態を JSON で表示")}
  -h, --help             ${msg("show this help", "ヘルプを表示")}

${msg("Install", "インストール")}
  ${adapter.install.command}
  ${adapter.install.url}`;
  }

  const files = adapter
    .managedFiles()
    .map((file) => `  ${safeLine(file.replace(agentHome(), "~"))}`)
    .join("\n");

  const openUsage = adapter.configOnly
    ? `  aiand [--profile <name>] ${adapter.id}`
    : adapter.noSandboxFlag
      ? `  aiand [--profile <name>] ${adapter.id} [--no-sandbox] [--allow-project-hooks] [args…]`
      : `  aiand [--profile <name>] ${adapter.id} [args…]`;

  if (isJa()) {
    const flagsJa = [
      "      --model <id>        エージェントが送信するモデルを指定（既定: カタログ推奨）",
      ...(adapter.fastModelFlag
        ? ["      --fast-model <id>   バックグラウンド呼び出し用モデル（既定: --model と同じ）"]
        : []),
      ...(adapter.noSandboxFlag
        ? [
            "      --no-sandbox        このセッションの Bash サンドボックスと認証情報の環境変数除外を無効化（シェルコマンドから ai& キーや環境内のほかの認証情報を読み取れます）",
          ]
        : []),
      ...(adapter.allowProjectHooksFlag
        ? [
            "      --allow-project-hooks  このセッションでプロジェクトのフックを許可（端末上で実行され、ai& キーを読み取れます）",
          ]
        : []),
      "      --force             アプリ起動中の終了ガードを回避して強制更新",
      "      --verbose           全スロットおよびポリシー詳細を表示",
      "  -q, --quiet             最小限の通知のみ表示",
      "      --json              機械可読な JSON 出力",
      "      --profile <name>    使用するプロファイルを指定",
      "      --base-url <url>    接続先の API エンドポイントを指定",
      "      --lang <en|ja>      表示言語を指定（en または ja）",
      "  -h, --help              ヘルプを表示",
    ].join("\n");
    return `${style.bold(`aiand ${adapter.id}`)} -- ${adapter.label} を ai& で使用する

使い方
${openUsage}
  aiand ${adapter.id} on|off|status [options]

サブコマンド
  on       ${adapter.label} を ai& に接続設定する
  off      aiand の設定を解除する（ユーザー編集は保持）
  status   ${adapter.label} の接続状態とポリシー適合状況を表示する

オプション
${flagsJa}

${files === "" ? "" : `設定ファイル\n${files}\n\n`}インストール
  インストール手順: ${adapter.install.command}
  詳細: ${adapter.install.url}`;
  }

  const flags = [
    "      --model <id>        model for everything the agent sends (default: catalog preferred)",
    ...(adapter.fastModelFlag
      ? ["      --fast-model <id>   a separate model for background calls (default: --model)"]
      : []),
    ...(adapter.noSandboxFlag
      ? [
          "      --no-sandbox           leave Claude Code's Bash sandbox and env scrub off for this session (shell commands can read the ai& key and other credentials in the environment)",
        ]
      : []),
    ...(adapter.allowProjectHooksFlag
      ? [
          "      --allow-project-hooks  allow project hooks for this session (hooks run on your machine and can read the ai& key)",
        ]
      : []),
    "      --force             escape quit-guards when the app holds config in memory",
    "      --verbose           show full compliance and slot details",
    "  -q, --quiet             minimal notices",
    "      --json              machine-readable output",
    "      --profile <name>    use a stored profile",
    "      --base-url <url>    point at a different API endpoint",
    "  -h, --help              show this help",
  ].join("\n");

  const openPara = adapter.openLaunchesSession
    ? `  When you run \`aiand ${adapter.id}\` on its own, it starts one ${adapter.label} session on ai&. Your other ${adapter.label} windows stay as they are. If ${adapter.label} is not installed, aiand shows the install command (and runs npm installs if you say yes). Your args go straight to ${adapter.bin}. Put aiand's own flags before "${adapter.id}", and put \`--\` before an arg that is also an aiand command (on, off, status). To send every ${adapter.bin} through ai&, use \`aiand ${adapter.id} on\`.`
    : adapter.configOnly
      ? `  When you run \`aiand ${adapter.id}\` on its own, it sets up ${adapter.label} to use ai&. If ${adapter.label} is not installed, aiand shows the install command (and runs npm installs if you say yes). Then open the GitHub Copilot app yourself: new sessions start on the ai& model. The app needs Copilot access on its GitHub account, even on ai&; Copilot Free is enough.`
      : `  When you run \`aiand ${adapter.id}\` on its own, it opens ${adapter.label} on ai&. If ${adapter.label} is not installed, aiand shows the install command (and runs npm installs if you say yes). If it is not set up for ai& yet, aiand runs \`aiand ${adapter.id} on\` first. Your args go straight to ${adapter.bin}. Put aiand's own flags before "${adapter.id}", and put \`--\` before an arg that is also an aiand command (on, off, status).`;
  const scope = adapter.helpScope ? `\n\n  ${adapter.helpScope}` : "";
  return `${style.bold(`aiand ${adapter.id}`)} -- ${adapter.label} on ai&

Usage
${openUsage}
  aiand ${adapter.id} on|off|status [options]

${openPara}${scope}

Verbs
  on       wire ${adapter.label} to ai&
  off      remove aiand routing (keeps your edits)
  status   show whether ${adapter.label} is wired to ai&

Options
${flags}

${files === "" ? "" : `Config files\n${files}\n\n`}Install
  Install it with: ${adapter.install.command}
  See: ${adapter.install.url}`;
}
