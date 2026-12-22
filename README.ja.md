<p align="center">
  <img src="docs/assets/aiand-cli-logo.svg" alt="ai&amp; CLI" width="320">
</p>

<h1 align="center">Less setup. More building.</h1>

<p align="center">
  お使いのコーディングエージェントを ai&amp; のモデルにつなぎます。<br>
  サインインは 1 回、コマンドは 1 つ。既存の設定はそのまま残ります。
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@aiand/cli"><img src="https://img.shields.io/npm/v/@aiand/cli?label=npm&amp;color=c70007" alt="npm" align="absmiddle"></a> ·
  <a href="#クイックスタート">クイックスタート</a> ·
  <a href="#3-エージェントを開く">コーディングエージェント</a> ·
  <a href="#ドキュメント">ドキュメント</a> ·
  <a href="README.md">English</a>
</p>

<p align="center">
  <img src="docs/assets/aiand-status.ja.svg" alt="ターミナル: aiand opencode on と aiand codex on で各エージェントが ai&amp; を使う設定になり、aiand status で OpenCode、Claude Code、Codex が有効かつ確認済みと表示される。" width="792">
</p>

## クイックスタート

### 1. インストール

macOS と Linux:

```bash
curl -fsSL https://github.com/aiandlabs/aiand-cli/releases/latest/download/install.sh | bash
```

Windows (PowerShell):

```powershell
irm https://github.com/aiandlabs/aiand-cli/releases/latest/download/install.ps1 | iex
```

Node.js 22.21 以降がある場合は、npm でもインストールできます:

```bash
npm install -g @aiand/cli
```

### 2. サインイン

インストーラーの最後にサインインするか聞かれます。あとで行う場合は次のコマンドを実行します。

```bash
aiand login
```

ブラウザが開きます。承認すればサインインは完了です。

### 3. エージェントを開く

```bash
aiand claude
```

<a id="対応エージェント"></a>Claude Code が ai& で開きます。エージェントごとにコマンドがあります。

| エージェント | コマンド |
| --- | --- |
| [Claude Code](https://code.claude.com/docs) | `aiand claude` |
| [Codex](https://developers.openai.com/codex/cli) | `aiand codex` |
| [OpenCode](https://opencode.ai) | `aiand opencode` |
| [GitHub Copilot CLI](https://docs.github.com/en/copilot/get-started/cli-quickstart) | `aiand copilot` |
| [GitHub Copilot アプリ](https://github.com/features/ai/github-app) | `aiand copilot-app`(そのあとアプリを開く) |
| [Pi](https://pi.dev) | `aiand pi` |
| [Oh My Pi](https://omp.sh) | `aiand omp` |
| [Hermes Agent](https://hermes-agent.nousresearch.com/docs/) | `aiand hermes` |
| [Jouzu](https://github.com/shisa-ai/jouzu) | `aiand jouzu` |
| [Sakana Code](https://sakana.ai/code/) | `aiand sakana` |

`aiand claude` と `aiand sakana` は 1 回のセッションだけ有効です。ほかのコマンドでは、`aiand <agent> off` を実行するまでエージェントが ai& に接続されたままになります。`off` は aiand が追加した内容を削除します。Claude Code も接続したままにするには、`aiand claude on` を実行します。

## ドキュメント

**CLI を使う**

- [ガイド](https://docs.aiand.com/ja/cli/)(docs.aiand.com)
- [エージェントの詳細](docs/agents.ja.md): エージェントごとに aiand が変更する内容
- <a id="終了コード"></a>[すべてのコマンド](docs/commands.ja.md): プロンプト、チャット、ログ、使用量、JSON 出力、[終了コード](docs/commands.ja.md#終了コード)
- [サインインと API キー](docs/signing-in.ja.md): キーの保存場所、CI、共用 PC
- [設定](docs/configuration.ja.md): プロファイル、環境変数、プロキシ
- [言語設定](docs/language.ja.md): 英語または日本語で表示
- [更新とアンインストール](docs/install.ja.md)
- [トラブルシューティング](docs/troubleshooting.ja.md)

**IT 管理者向け**

- [インストールガイド](docs/it-admin-install.ja.md): ミラー、オフラインインストール
- [配布と管理設定](docs/it-admin-deploy.ja.md): MSI、pkg、グループポリシー、Intune、Jamf
- [ネットワークとプロキシ](docs/it-admin-network.ja.md): CLI が接続するすべてのホスト
- [モデルポリシー](docs/models-and-policy.ja.md): 組織で許可されたモデルの一覧

<p align="center">
  <a href="CONTRIBUTING.md">コントリビューション(英語)</a> ·
  <a href="SUPPORT.ja.md">サポート</a> ·
  <a href="GOVERNANCE.ja.md">ガバナンス</a> ·
  <a href="SECURITY.md">セキュリティ(英語)</a> ·
  <a href="THANKS.md">謝辞</a> ·
  <a href="LICENSE">Apache-2.0</a>
</p>
