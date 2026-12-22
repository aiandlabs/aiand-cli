<img src="docs/assets/aiand-cli-logo.svg" alt="ai&amp; CLI logo" width="480">

[English](README.md) | **日本語**

**Less setup. More building.**

`aiand` は ai& の推論 API を使うためのコマンドラインツールです。ブラウザでサインインし、そのあとで Claude Code、OpenCode、Codex などのコーディングエージェントを ai& につなぎます。通常は ai& に直接接続します。[Sakana Code](docs/agents.ja.md#sakana-code) だけは、キーを aiand 内に保つため、セッション中のみ同じ端末の aiand を経由します。プロンプトの送信、モデルと料金の一覧表示、リクエストと使用量の確認もできます。

ガイド: [docs.aiand.com/ja/cli](https://docs.aiand.com/ja/cli/) · 概要: [code.aiand.com](https://code.aiand.com/)

## クイックスタート

1. **インストールします。** ビルド済みバイナリのインストーラーでは Node.js は不要です。npm でインストールする場合は Node.js 22.21 以降が必要です。

   macOS と Linux:

   ```bash
   curl -fsSL https://github.com/aiandlabs/aiand-cli/releases/latest/download/install.sh | bash
   ```

   Windows (PowerShell):

   ```powershell
   irm https://github.com/aiandlabs/aiand-cli/releases/latest/download/install.ps1 | iex
   ```

   インストーラーは PowerShell 7 でも Windows PowerShell 5.1 でも動作します。この README のそのほかの PowerShell コマンドは PowerShell 7(`pwsh`)向けです。詳しくは[更新とアンインストール](#更新とアンインストール)を参照してください。

   どの OS でも `npm install -g @aiand/cli` でインストールできます。

   管理者権限は不要です。GitHub や npm に接続できない環境では、社内の npm レジストリとダウンロードミラーを経由して、またはファイル共有に置いたオフラインバンドルからインストールできます。[IT 管理者向けインストールガイド](docs/it-admin-install.ja.md)を参照してください。

2. **サインインします。** インストーラーの最後にサインインするか聞かれます。あとで行う場合は次のコマンドを実行します。

   ```bash
   aiand login
   ```

3. **エージェントを ai& で開きます。**

   ```bash
   aiand claude    # Claude Code
   aiand code      # OpenCode
   ```

   ほかのエージェントは[対応エージェント](#対応エージェント)を参照してください。エージェントを使わない場合は `aiand run "hello"` を試してください。

インストール後に `aiand` が見つからない場合は、新しいターミナルを開いてください。

## 対応エージェント

ai& CLI は 9 つのコーディングエージェント、GitHub Copilot デスクトップアプリ、Open WebUI に対応しています。

| エージェント | コマンド | `on` コマンドが変更するもの |
| --- | --- | --- |
| [OpenCode](https://opencode.ai)(ターミナル版と Desktop) | `aiand opencode` または `aiand code` | `~/.config/opencode/opencode.json`(または `$XDG_CONFIG_HOME` 配下)に `aiand` プロバイダーを追加 |
| [Claude Code](https://code.claude.com/docs) | `aiand claude` | `~/.claude/settings.json` に `env` ブロックを書き込み |
| [Codex](https://developers.openai.com/codex/cli) | `aiand codex` | 別のプロファイル `~/.codex/aiand.config.toml` を作成。`codex --profile aiand` で起動 |
| [Pi](https://pi.dev) | `aiand pi` | `~/.pi/agent/models.json` にプロバイダー、`auth.json` にキー、`settings.json` に既定値を追加 |
| [Oh My Pi](https://omp.sh) | `aiand omp` | `~/.omp/agent/models.yml` と `config.yml` を書き込み |
| [GitHub Copilot CLI](https://docs.github.com/en/copilot/get-started/cli-quickstart) | `aiand copilot` | `~/.copilot/providers.json` にプロバイダーを追加し、`settings.json` にモデルを設定 |
| [GitHub Copilot アプリ](https://github.com/features/ai/github-app) | `aiand copilot-app` | `~/.copilot/data.db` にプロバイダーの行を書き込み。aiand は接続の設定だけを行い、アプリは自分で開きます |
| [Hermes Agent](https://hermes-agent.nousresearch.com/docs/) | `aiand hermes` | `~/.hermes/plugins/` にプロバイダープラグインを追加し、`config.yaml` と `.env` を変更 |
| [Jouzu](https://github.com/shisa-ai/jouzu) | `aiand jouzu` または `aiand jz` | Jouzu 自身の設定ディレクトリにある Pi の 3 つのファイル: `agent/models.json` にプロバイダー、`auth.json` にキー、`settings.json` に既定値を追加 |
| [Sakana Code](https://sakana.ai/code/) | `aiand sakana` | macOS・Linux でセッションごとに起動。`/model` で ai& のモデルを選択 |
| [Open WebUI](https://docs.openwebui.com/getting-started/quick-start/) | `aiand openwebui` | インスタンスの管理 API（`OPENWEBUI_URL`、`OPENWEBUI_API_KEY`）経由で ai& の OpenAI 接続を追加 |

`aiand <agent>` は、エージェントを ai& で開きます。必要ならサインインと接続の設定を先に行います。ただし `aiand claude` と `aiand sakana` は例外で、1 回のセッションだけを起動し、接続の設定はしません([下の例](#例-claude-code-で-ai-を使う)を参照)。`aiand <agent> on` は、開かずに接続だけを設定します。`aiand <agent> off` は、aiand が追加した内容を削除します。`aiand <agent> status` は、エージェントが実際に使っている接続先を表示します。

- ほかのプロバイダーやご自身の編集はそのまま残ります。`off` は aiand が書き込んだ内容だけを削除します。`aiand restore <agent> --force` は、aiand が最初に変更する前のファイルに戻します。
- `aiand run-agent <agent>` は、1 回のセッションだけ ai& を使い、エージェントの設定には何も書き込みません。
- `aiand init` は、インストール済みのエージェントを検出して、まとめて接続を設定します(`--all` で検出したすべて、`--off` で解除)。
- エージェントがインストールされていない場合、インストールコマンドが npm によるものなら、aiand がインストールするか確認します。それ以外は、コマンドを表示して終了コード `127` で終了します。
- エージェント名のあとの引数は、入力したとおりにエージェントへ渡されます。aiand 自身のフラグはエージェント名の前に置きます(`aiand --profile work codex`)。aiand がサブコマンドと解釈してしまう引数の前には `--` を置きます(`aiand opencode -- status`)。
- API キーがローテーションされると、aiand が接続済みのエージェントを更新します。

詳細とエージェントごとの注意点: [docs/agents.ja.md](https://github.com/aiandlabs/aiand-cli/blob/main/docs/agents.ja.md)

## 例: Claude Code で ai& を使う

Claude Code で ai& を使う方法は 2 つあります。1 回のセッションだけ使う方法と、すべてのセッションで使う方法です。

### 1 回のセッションだけ使う

```bash
aiand claude                              # Claude Code のセッションを 1 つ ai& で開く
aiand claude -p "explain this repo"       # Claude Code に引数を渡す
aiand claude --model <id>                 # このセッションで使う ai& のモデルを選ぶ
```

`aiand claude` は Claude Code のセッションを 1 つ ai& で起動し、Claude Code の設定には何も書き込みません。ほかのターミナルで開いた通常の `claude` のセッションは、その前も最中もあとも、Anthropic のモデルを使い続けます。`claude` のあとに続く引数は、そのまま Claude Code に渡されます。ただし `--model <id>` は、このセッションのすべてのモデルのスロットで使う ai& のモデルを選びます。モデルの一覧は `aiand models` で確認できます。

`/model` で ai& のモデルを選んで既定として保存した場合、Claude Code が保存した直後に、aiand が元の既定のモデルに戻します。そのため、ai& のセッションがまだ開いているあいだに起動した通常の `claude` でも、使えるモデルで起動します。`aiand claude on` が有効なあいだは、すべての `claude` が ai& で動くため、ai& の既定のモデルはそのまま残ります。

### すべてのセッションで使う

```bash
aiand claude on                  # すべての claude を ai& 経由にする
claude                           # ai& を使う
aiand claude status              # Claude Code の現在の接続先を確認する
aiand claude off                 # Anthropic のモデルに戻す
```

- **`aiand claude on`** は、ゲートウェイの URL、API キー、モデルの設定を `~/.claude/settings.json`(または `$CLAUDE_CONFIG_DIR/settings.json`)に書き込みます。以降は、すべての `claude` が ai& を使います。モデルを選ぶには `--model <id>` を付けます。指定すると、バックグラウンド呼び出しを含め、Claude Code のすべてのリクエストがそのモデルへ送られます。
- **すでに開いているセッションも切り替わります。** Claude Code は `on` と `off` を実行中のセッションにも反映します。`on` を実行するとすぐに ai& に切り替わり、`off` を実行すると元に戻ります。`off` は、実行中のセッションが設定を読み込み直すまで約 3 秒かかります。それでも ai& から応答するセッションは、`/exit` のあと `claude --continue` で開き直してください。
- **元に戻すには** `aiand claude off` を実行します。aiand が追加した内容だけを削除し、ご自身の編集は残します。`aiand restore claude --force` を実行すると、aiand が最初に変更する前のファイルにそのまま戻せます。

Claude Code をつないでいる間、API キーは `settings.json` に保存されます。このファイルを dotfiles のリポジトリに含めないでください。`on` が変更するその他の内容(コンテキストサイズ、`/model` の一覧、WebSearch)は [docs/agents.ja.md](https://github.com/aiandlabs/aiand-cli/blob/main/docs/agents.ja.md#claude-code) にあります。

## 組織のモデルポリシーへの準拠

組織が利用可能なモデルを制限している場合、`aiand` は設定時および毎回起動前に許可リストを強制します。

- **ポリシー準拠の既定値:** `--model` を省略すると、`aiand` は米国ホストの非中国系既定モデル群（`meta/muse-spark-open`、`amazon-fmr/ergo`、`google/gemma-4-31b-it`、`openai/gpt-oss-120b`、`motif-technologies/motif-3`）を組織のライブカタログで絞り込んで選択します。Claude Code では `--fast-model` を明示しない限り、バックグラウンド・サブエージェント・自動モードの安全性チェックを含む全スロットが選択モデルに揃います。
- **起動前のドリフト検出と `aiand sync`:** 接続済みエージェントの起動前に、全スロットを組織カタログおよび管理ポリシーと照合します。ピッカーのみのドリフトは自動で整理され、ブロック中のスロットがある場合は 1 キー操作の確認メニューと展開可能な**詳細を表示**ビューで一時停止します（アクティブモデルを暗黙に切り替えることはありません）。全エージェントをまとめて同期するには `aiand sync`（CI では `aiand sync --check`）を実行します。
- **スロット別の準拠状態:** `aiand status` はエージェント単位で `確認済み`（`verified`）または `要同期`（`needs sync`）を表示し、`aiand <agent> status` は各スロットの横に `✓ 許可` / `✗ ブロック`（`✓ allowed` / `✗ blocked`）を表示します。

詳細（既定順位、キー別キャッシュとオフライン時のフェイルクローズ、5 つのドリフトケース、`aiand sync`、詳細度レベル）:
[docs/models-and-policy.ja.md](docs/models-and-policy.ja.md)。

## 言語設定

`aiand` は外部依存なしで英語（`en`）と日本語（`ja`）のランタイム出力に対応しています。

```bash
aiand --lang ja status            # コマンド単位
export AIAND_LANG=ja              # 現在のシェル
aiand config set language ja      # アクティブなプロファイル
```

IT 管理者は管理ポリシーの `language` でも既定言語を指定できます。コマンド名、フラグ、終了コード、`--json` 出力はすべてのロケールで英語のまま不変です。詳細な優先順位（`LC_ALL`、`LC_MESSAGES`、`LANG`）:
[docs/language.ja.md](docs/language.ja.md)。

## サインイン

`aiand login` はブラウザを開きます。承認すると、組織用のAPI キーが作成されます。キーには `aiand@<hostname>` というラベルが付くので、コンソールでどのマシンのキーか区別できます。SSH 経由で接続している場合や、ブラウザでのサインインを完了できない場合(ブラウザがない、タイムアウトした、ターミナルのないスクリプトなど)は、ブラウザを開かずにコードが表示されます。任意のデバイスからそのコードを承認してください。

```
  Your code   BCDF-GHJK
  Approve at  https://api.aiand.com/auth/device?user_code=BCDF-GHJK
```

コンソールで発行済みのAPI キーがある場合:

```bash
aiand login --paste                # マスクされた入力欄に貼り付ける
aiand login --with-token < key.txt # 標準入力から読み込む
```

`aiand logout` は、`login` が作成したキーを無効化するか確認します。無効化の要求が ai& に届かなかった場合はサインインしたままになるので、もう一度 `logout` を実行できます。`--keep-remote` を付けると、キーを無効化せずにこのマシンからだけ削除します。貼り付けたキーはこのマシンから削除されるだけです。[コンソール](https://console.aiand.com/api-keys)で無効化してください。`logout` は、aiand がキーを保存するすべての場所(OS のキーチェーン、Windows DPAPI、キーのファイル)からキーを削除します。ロックされたキーチェーンなど、どれかにキーが残った場合、`logout` はキーが残った場所を表示し、サインインを残したまま終了コード 1 で終了します。キーチェーンのロックを解除してから、もう一度 `logout` を実行してください。

もう一度サインインする(`aiand login --force` を実行するか、「Sign in again and replace it?」に yes と答える)と、新しいサインインを保存する前に、以前のサインインが作成したキーを無効化します。サインインに失敗した場合や中断した場合は、以前のサインインが残ります。古いキーを無効化できなかった場合(無効化に失敗した場合や、以前のサインインにリフレッシュトークンがない、または発行元が記録されていない場合)は、それでも置き換えるかを確認します。no と答えた場合、Ctrl-C を押した場合、または端末がない場合は、以前のサインインを残し、新しいキーを無効化してエラーで終了します。古いキーを無効化したあとで新しいサインインを保存できなかった場合(キーチェーンのエラーやディスクの空き不足など)は、新しいキーも無効化し、`aiand login --force` をもう一度実行するよう案内します。新しいキーを無効化できなかった場合は、エラーにそのキーを表示するので、[コンソール](https://console.aiand.com/api-keys)で無効化してください。`--keep-remote` を付けると、サインインを置き換えて古いキーを有効なまま残します。貼り付けたキーは無効化しません。すでに保存されているキーと同じキーを貼り付けた場合も、そのキーは有効なまま残ります。

キーには有効期限があります。aiand は期限の最後の 3 日間に自動でローテーションし、サーバーがキーを拒否した場合はすぐにローテーションします。

**CI とスクリプト:** `login` は不要です。`AIAND_API_KEY` を設定してください。ディスクには何も書き込まれません。

## API キーの保存場所

`aiand status` で、どれが使われているか確認できます。

| OS | 保存場所 | 防げるもの |
| --- | --- | --- |
| macOS | キーチェーン | マシン上の他のアカウント、およびファイルを別の場所にコピーされること |
| Linux | `secret-tool` 経由の Secret Service(GNOME Keyring、KWallet) | 同上。ログイン時にキーリングのロックが解除されている場合 |
| Windows | DPAPI(Windows に付属の Windows PowerShell 経由)。暗号化されたキーは `%USERPROFILE%\.config\aiand\` にあります | 他の Windows アカウント、およびファイルを別のマシンやアカウントにコピーされること |

ご自身の権限で動くプログラムからは、いずれの方法でもキーを守れません。

これらのどれも使えない場合(キーリングのないヘッドレスな Linux、PowerShell が制約付き言語モード (Constrained Language Mode) で動作する Windows など)は、キーが `~/.config/aiand/` 以下のファイルに保存されます。復号用のキーがそのファイルのすぐ隣にあるため、`aiand status` では `file (owner-only, not encrypted at rest)` と表示されます。ちょっとした閲覧は防げますが、そのフォルダーを読める人は防げません。Windows では、DPAPI を使えなかった理由も `aiand status` に表示されます。

<details>
<summary>キーの保存についての補足</summary>

- `AIAND_KEY_STORAGE` で保存先を 1 つ指定できます。`keychain`(macOS と Linux のみ)、`dpapi`(Windows のみ)、`file`、`plaintext`(指定した場合にだけ使われる、所有者のみが読める平文ファイル)のいずれかです。`--json` の出力には、同じ ID の `storage_tier` が含まれます。
- `AIAND_SECRET_STORE_MASTER_KEY` でファイル形式の暗号鍵を自分で指定すると、フォルダーのコピーに対してファイルが保存時に暗号化されます。表示は `file (encrypted; key held outside the config folder)` になります。Windows で所有者のみのアクセス権(ACL)を設定できなかった場合(`icacls` が失敗した場合。理由は `AIAND_DEBUG=1` で確認できます)は、表示に `not owner-only` と付きます。
- Windows でファイル形式に保存されたキーは、aiand が次に読み込んだときに DPAPI に移ります。PowerShell に接続できない場合(応答しない、タイムアウトする、失敗する)は、キーはファイルに残り、`aiand status` がその理由を表示します。読み取りでは 10 分間再試行しないので、応答しない PowerShell の待ち時間は、`aiand` のプロセスごとではなく 1 回で済みます。次のサインインでは、すぐに DPAPI を試します。
- Windows で aiand をダウングレードする前に、`aiand logout` を実行してください。古いバージョンは、DPAPI に移ったキーを見つけられないため、サインアウトも revoke もできません。
- DPAPI のキーを読む `aiand` の実行ごとに、Windows PowerShell が 1 回起動します。起動直後のマシンでは少し時間がかかることがあります。エンドポイントセキュリティがこれをブロックする場合は、`AIAND_KEY_STORAGE=file` を設定して DPAPI を使わないようにしてください。

Windows 環境の多数のマシンに展開する場合のコスト、エンドポイントセキュリティの挙動、テスト計画: [docs/windows-key-storage.ja.md](https://github.com/aiandlabs/aiand-cli/blob/main/docs/windows-key-storage.ja.md)

</details>

## 共用 PC と貸出 PC

信頼の境界はオペレーティングシステムのアカウントです。同じアカウントにサインインできる人は、aiand が保存した内容を使えます。マシンを返却する前に、次のコマンドを実行してください。

```bash
aiand logout --all
```

実行前に確認が表示されます。ターミナルがない環境では `--force` を付けてください。このコマンドは次の処理を行います。

- このマシンで `login` が作成したすべてのキーを、プロファイルごとに無効化します。到達できなかったものはサインインを残すので、もう一度実行できます。
- どのプロファイルで接続したかにかかわらず、すべてのコーディングエージェントから ai& を削除し、設定ファイルに ai& のキーが残っていないか確認します。
- クラッシュした `aiand run-agent` が一時ディレクトリに残したセッションファイルを削除します。ただし、Hermes のシムがまだ指しているものは、削除すると `hermes` コマンドが動かなくなるため、削除せずに報告します。Hermes を再インストールしたあとで実行すると削除されます。
- 保存されているすべてのキー(OS のキーチェーンのエントリを含む)と、`~/.config/aiand` 自体(プロファイル、設定、スナップショット)を削除します。

CLI 自体も削除するには、インストーラーの `uninstall --purge` を実行します。先に同じサインアウト処理を行い、それが失敗した場合は何も削除しません。[アンインストール](#更新とアンインストール)を参照してください。

**貼り付けたキーはコンソールで無効化してください。** 貼り付けたキー(`--paste`、`--with-token`)は、CLI が作成したものではないため、CLI からは無効化できません。`logout --all` が一覧を表示します。[console.aiand.com/api-keys](https://console.aiand.com/api-keys) で無効化してください。無効化できなかったキーについても同様です。

そのあと、ほかのアカウントでコーディングエージェントを使っていた場合は、エージェント自体からもサインアウトしてください。

<details>
<summary><code>logout --all</code> が終了コード 1 で終わった場合</summary>

何も残らなかった場合は終了コード `0`、残ったものがあれば一覧を表示して `1` で終了します。

- 無効化できなかったキー。そのプロファイルのサインインと設定ディレクトリは残ります。キーを無効化できるのはリフレッシュトークンだけだからです。もう一度 `logout --all` を実行するか、`logout --all --keep-remote` でこのマシンからだけ削除して、コンソールで無効化してください。
- 読み取れなかった保存済みのサインイン(SSH 経由でロックされたキーチェーン、壊れた `credentials.json` など)。そのプロファイルのサインインのファイルと設定ディレクトリは残るため、再実行すればキーを無効化できます。キーチェーンのロックを解除するかファイルを直してから、もう一度 `logout --all` を実行してください。`uninstall --purge` もここで停止し、何も削除しません。
- OS のキーチェーンやキーのファイルから削除できなかったキー。そのプロファイルのサインインのファイルと設定ディレクトリは残ります。キーチェーンのロックを解除するかファイルを書き込めるようにしてから、もう一度 `logout --all` を実行してください。
- 修正できなかったエージェントの設定(たとえば JSON として無効になっているもの)。そのエージェントの `snapshots/<agent>` フォルダーと設定ディレクトリは残ります。設定を直して `aiand <agent> off` を実行し、もう一度 `logout --all` を実行してください。
- まだ実行中のセッション。
- 設定ディレクトリ内にある、ご自身のファイル。これらはそのまま残します。

`--keep-remote` は、何も無効化せずにローカルのデータをすべて削除します。`--json` は各ステップの結果を出力します。

`logout --all` が削除する設定ディレクトリは、ホームディレクトリの中にあるものだけです。ほかの場所にある `AIAND_CONFIG_DIR` を削除するには、`AIAND_WIPE_OUTSIDE_HOME=1` を設定してください。また、aiand のものだと確認できるディレクトリだけを削除します。そのため、`AIAND_CONFIG_DIR` を誤って(たとえば `~/.docker` を)指定しても何も失われません。aiand は、ディレクトリに初めて書き込むときに `.aiand-config` ファイルを作成します。ただし、そのディレクトリが新規であるか、空であるか、aiand 自身のファイルしか含まない場合に限ります(`~/.docker` へのキャッシュの書き込みでは何も作成されません)。`.aiand-config` ファイルにはランダムな ID が入っていて、そのディレクトリの `config.json` にも同じ ID が記録されます。そのため、空のファイルや別の場所からコピーしたファイルでは確認を通りません。それ以前のディレクトリは、`config.json` に `profile` と `profiles` があれば確認を通ります。サインインのファイル(`credentials.json`、`secret-store.*`)は、そのような `config.json` が同じディレクトリにある場合にだけ削除されます。`.aiand-config` ファイルだけで確認を通るのはキャッシュだけです。確認できない場合は、何も触らずに終了します。本当に aiand のディレクトリであれば、`AIAND_CONFIG_DIR` をそのディレクトリに設定して `aiand login` を実行し、aiand にこれらを書き込ませてください。`config.json` に `.aiand-config` と異なる ID が記録されている場合は、先に `.aiand-config` を削除してください。aiand は ID の入った `.aiand-config` を書き換えません。そのディレクトリに `config.json` のないサインインがある場合(`config.json` を書き込む前に中断されたサインイン)は、先に `credentials.json` にある各プロファイルについて、そこで `aiand logout --profile <name>` を実行してください。キーは発行元で revoke されます。その上に `aiand login` を実行しても、古いキーは revoke されません。`config.json` がないディレクトリや、`config.json` の ID が `.aiand-config` と一致しないディレクトリでは、発行元を記録していないサインインはどこにも送信されません。コンソールでキーを revoke してから、`aiand logout --keep-remote` を実行してください。ディレクトリ内の `locks` と `snapshots` フォルダーでは、aiand が作成していないエントリは残されます。ディレクトリは、何かを削除する直前にもう一度確認されるため、revoke の最中にリンクへすり替えられたディレクトリは拒否されます。

</details>

## 更新とアンインストール

インストーラーは、CLI を `~/.aiand/cli` に、ランチャーを `~/.local/bin` に置きます。そのフォルダーを PATH に追加します。zsh は `~/.zshrc`、macOS の bash は `~/.bash_profile`、Linux の bash は `~/.bashrc` に、Windows ではユーザーの PATH に追加します。fish と nushell では、実行するコマンドが表示されます。この変更を行いたくない場合は `AIAND_NO_MODIFY_PATH=1` を設定してください。インストーラーの再実行や `update` は `~/.config/aiand` に触れないため、エージェントの接続はそのまま残ります。

> **PowerShell 7。** この README の PowerShell コマンドは PowerShell 7(`pwsh`)向けです。Windows PowerShell 5.1 にはセキュリティ修正しか提供されないため、Microsoft は PowerShell 7 のインストールを推奨しています。[Windows への PowerShell のインストール](https://learn.microsoft.com/ja-jp/powershell/scripting/install/install-powershell-on-windows)を参照してください(Windows PowerShell 5.1 も起動のたびに同じリンクである <https://aka.ms/PSWindows> を表示します)。これは、コマンドを入力するシェルについての話です。インストーラーは引き続き Windows PowerShell 5.1 で動作するため、ワンライナーの `irm … | iex` はどちらのシェルでも使えます。また、aiand 自身は DPAPI を利用するために、Windows に付属の Windows PowerShell 5.1 を使います。

**更新。** 新しいバージョンが出ると、ターミナルでお知らせが表示されます(表示しない場合は `AIAND_UPDATE_CHECK=0` を設定してください)。npm でインストールした場合は `npm install -g @aiand/cli@latest` を実行します。インストーラーを使った場合は次のとおりです。

```bash
bash ~/.aiand/cli/install.sh update
```

```powershell
pwsh -ExecutionPolicy Bypass -File "$env:USERPROFILE\.aiand\cli\install.ps1" update
```

`-ExecutionPolicy Bypass` はその PowerShell プロセスだけに適用されるため、Windows の既定のポリシーを変更せずに実行できます。

**main のビルド。** CI を通過した `main` へのマージは、すべて npm に `@aiand/cli@next` として公開されます。インストールするには、インストーラーに `--channel next`(PowerShell では `-Channel next`)を付けるか、`npm install -g @aiand/cli@next` を実行します。next のビルドをインストールすると、更新しても next のままです。`--channel stable` でリリースに戻ります。[リリースチャネル](docs/release-channels.ja.md)を参照してください。

**アンインストール。** aiand が接続したすべてのエージェントをオフにしてから、CLI を削除します。`~/.config/aiand` 以下のプロファイルとキーは残ります。

```bash
bash ~/.aiand/cli/install.sh uninstall
```

```powershell
pwsh -ExecutionPolicy Bypass -File "$env:USERPROFILE\.aiand\cli\install.ps1" uninstall
```

npm でインストールした場合は、`aiand init --off` を実行してから `npm uninstall -g @aiand/cli` を実行します。

**共用 PC や貸出 PC では** `--purge` を付けると、何も残しません。

```bash
bash ~/.aiand/cli/install.sh uninstall --purge
```

```powershell
pwsh -ExecutionPolicy Bypass -File "$env:USERPROFILE\.aiand\cli\install.ps1" uninstall --purge
```

`--purge` は、最初に `aiand logout --all` を実行します。これにより、この CLI が作成したキーが無効化され、貼り付けたキーがこのマシンから削除されます(貼り付けたキーはコンソール上では有効なままです)。すべてのエージェントの設定からも ai& が削除されます。そのあと、設定ディレクトリ(`~/.config/aiand`、または `AIAND_CONFIG_DIR`)を CLI とともに削除します。サインアウトに失敗した場合は、何も削除されません。すべてのキーを無効化したあとに何かが残る場合(エージェントの設定に残ったキー、エージェントがまだ必要とするスナップショットなど)は、インストーラーがそれを表示し、設定ディレクトリを残したまま終了コード 1 で終了します。`--force --purge` はサインアウトを省略してファイルを削除しますが、その場合キーは無効化されないため、コンソールで無効化してください。

<details>
<summary>インストーラーがインストール内容を検証する方法</summary>

インストーラーは、常に最新のリリースをインストールし、main ブランチはインストールしません。npm から `@aiand/cli` の tarball をダウンロードし、npm の sha512 と GitHub のリリースに添付された `SHA256SUMS` の両方に一致した場合にだけインストールします。`AIAND_VERSION=x.y.z` でリリースを指定できます。現在のバージョンより古いものをインストールできるのは、この方法だけです。指定しない場合、インストーラーは古いバージョンへの変更を拒否します。`SHA256SUMS` 付きで公開された最初のリリースである 0.8.0 より古いものはインストールできません。到達できるリリースがない場合(または GitHub がダウンロードを制限した場合)は、何も変更せずに停止します。

`--channel next` を付けると、インストーラーは npm が `next` と呼ぶビルドをインストールします。GitHub の `next` プレリリースから `SHA256SUMS` を読み、tarball はリリースと同じく、それと npm の sha512 の両方に一致する必要があります。

この検証の対象は tarball であり、スクリプトではありません。ワンライナーは、最新の GitHub リリースからインストーラースクリプトを取得し、何かが検証される前に実行します。そのため、この最初のステップでは GitHub を信頼することになります。スクリプトは main ブランチではなくリリースのアセットから取得されるので、main への push で動作が変わることはありません。この最初のステップで GitHub を信頼したくない場合は、npm だけを信頼する `npm install -g @aiand/cli` を使ってください。ワンライナーが 404 を返す場合は、インストーラーを含むリリースがまだありません。その間は npm のコマンドを使ってください。

`update` は、以前の検証済みリリースに含まれていたインストーラーのコピーを実行します。そのため、ワンライナーとは違い、GitHub からスクリプトを再取得しません。古いインストーラー(main ブランチをクローンしていたもの)でインストールした場合は、このコピーがないため、ワンライナーをもう一度実行して更新します。

インストーラーは、新しいコピーで `--version` と `--help` を実行して確認できた後にだけ、`~/.aiand/cli` を置き換えます。途中で止められた場合(Ctrl-C やターミナルを閉じた場合)は、以前のコピーを元に戻します。強制終了された場合は、次の実行が何よりも先に元に戻します。その実行では、以前の実行が `~/.aiand` に残した `.cli-staging-*` と `cli.prev-*` のフォルダーも削除します。ただし、まだ実行中の別のインストーラーのフォルダーは、削除も元に戻しもしません。git のチェックアウトは、インストーラーが作成したものでない場合、ローカルの変更がある場合、アップストリームにないコミットがある場合、比較できるアップストリームがないブランチの場合には、手を付けずに、その旨を表示します。リリースとして考えられる大きさを超えるダウンロード(tarball は 16 MiB、チェックサムと npm のマニフェストは 4 MiB)は、そのサイズで中断し、メッセージを表示します。

</details>

## コマンド

| コマンド | 内容 |
| --- | --- |
| `aiand login` / `logout` | このマシンのセッションを開始 / 終了 |
| `aiand logout --all` | このマシンから ai& のすべてのキーと設定を削除 |
| `aiand whoami` | ID、組織、キーの有効期限 |
| `aiand status` | サインイン状態、キーの保存先、各エージェントの接続・準拠状態（`確認済み` / `要同期`） |
| `aiand sync` | 接続済みエージェントを組織・管理ポリシーと照合し、ドリフトしたスロットを同期 |
| `aiand code` | ターミナル版の OpenCode を ai& で開く(必要なら先に設定。この設定は OpenCode Desktop にも反映) |
| `aiand <agent>` | コーディングエージェントを同様に ai& で開く |
| `aiand <agent> on\|off\|status` | コーディングエージェントの接続・解除・スロット別の準拠状態（`✓ 許可` / `✗ ブロック`）を確認 |
| `aiand init` | インストール済みのエージェントを検出して、まとめて接続を設定 |
| `aiand run-agent <agent>` | 1 回のセッションだけ、エージェントを ai& で実行 |
| `aiand restore <agent> --force` | エージェントの設定を aiand の導入前の状態に戻す |
| `aiand run <prompt>` | プロンプトを 1 回送り、結果を標準出力にストリーミング |
| `aiand chat` | 対話モード |
| `aiand models` | モデルの一覧(請求通貨での料金つき) |
| `aiand logs` | 最近のリクエスト(`--follow` あり) |
| `aiand usage` | リクエスト数とトークン数(前の期間との比較つき) |
| `aiand orgs` | 所属している組織 |
| `aiand config` | プロファイルと既定値 |
| `aiand key export` | 現在のキーを出力(ほかのツールへのパイプ用) |

ほとんどのコマンドで `--json` が使え、すべてのコマンドで `--help` が使えます。

### コマンド名とエージェント名のコントラクト

以下の正規レジストリ名と別名は、2.0 まで安定しています。新しいコマンド、エージェント、別名は追加できますが、既存の正規名や別名の削除、改名、別の所有者への移動には、新しいメジャーバージョンが必要です。この約束の対象はこれらの名前と別名だけです。フラグには、下の独立したフラグのコントラクトが適用されます。位置引数の構文、出力形式、JSON の形は、この名前のコントラクトの対象外です。説明はドキュメントであり、コントラクトキーではありません。`Name` 列には `aiand` プレフィックスを付けません。表にない `banner` ディスパッチ語は、登録済みコマンドでもエージェントでもなく、このコントラクトの対象外です。

| Kind | Name | Aliases | 説明 |
| --- | --- | --- | --- |
| command | `login` | - | ブラウザーでの承認によりサインイン |
| command | `logout` | - | このマシンのセッションを終了 |
| command | `whoami` | - | サインイン中の ID を表示 |
| command | `run` | `ask` | プロンプトを 1 回送って回答を表示 |
| command | `chat` | - | 対話モードの会話 |
| command | `models` | `ls-models` | モデルカタログを一覧表示 |
| command | `logs` | - | 最近の推論リクエストを表示 |
| command | `usage` | `analytics` | リクエスト数とトークン数を表示 |
| command | `orgs` | - | 所属している組織を一覧表示 |
| command | `config` | - | 保存済み設定の確認と変更 |
| command | `init` | - | エージェントを検出して ai& に接続 |
| command | `restore` | - | aiand 導入前の設定スナップショットを復元 |
| command | `status` | - | 認証とエージェントの接続状態を表示 |
| command | `sync` | - | 接続済みエージェントを許可モデルと同期 |
| command | `run-agent` | - | 1 回のセッションだけ、コーディングエージェントを ai& で実行 |
| command | `key` | - | 現在有効なセッションキーを表示 |
| agent | `opencode` | `code` | OpenCode コーディングエージェント |
| agent | `claude` | `claude-code` | Claude Code コーディングエージェント |
| agent | `codex` | - | Codex コーディングエージェント |
| agent | `pi` | - | Pi コーディングエージェント |
| agent | `omp` | `oh-my-pi` | oh-my-pi コーディングエージェント |
| agent | `copilot` | - | GitHub Copilot コーディングエージェント |
| agent | `copilot-app` | - | GitHub Copilot デスクトップアプリ |
| agent | `hermes` | `hermes-agent` | Hermes コーディングエージェント |
| agent | `jouzu` | `jz` | Jouzu コーディングエージェント |
| agent | `sakana` | - | Sakana Code を 1 セッション起動 |
| agent | `openwebui` | - | Open WebUI セルフホストチャット Web アプリ |

### フラグのコントラクト

以下の表に記載したフラグは、2.0 まで安定しています。新しいフラグや、ヘルプに現れるフラグの新しい所有者は追加できますが、表に記載したフラグの削除、別の所有者への移動、ロングフラグの綴りやショートエイリアスの変更、値を取るか取らないかの変更には、新しいメジャーバージョンが必要です。説明は参考情報であり、コントラクトの一部ではありません。コマンドやエージェントの別名は、正規名の所有者の行を共有します。パーサーが受け付けるフラグでも、この表にないものは実験的であり、1.0 の安定性の約束の対象にはまだ含まれません。

| Owner | Long flag | Short flag | Takes value | 説明 |
| --- | --- | --- | --- | --- |
| top-level | `--profile` | - | yes | 使用する保存済みプロファイルを指定 |
| top-level | `--base-url` | - | yes | 別の API エンドポイントを指定 |
| top-level | `--lang` | - | yes | 表示言語を指定（`en` または `ja`） |
| top-level | `--json` | - | no | 機械可読形式で出力 |
| top-level | `--help` | `-h` | no | コマンドのヘルプを表示 |
| top-level | `--version` | `-v` | no | CLI のバージョンを表示 |
| command:login | `--base-url` | - | yes | 別の API エンドポイントを指定 |
| command:login | `--profile` | - | yes | このプロファイル名でセッションを保存 |
| command:login | `--force` | - | no | セッション済みのプロファイルでも再サインイン |
| command:login | `--keep-remote` | - | no | セッション置換時にサーバー上の旧キーを有効なまま保持 |
| command:login | `--paste` | - | no | 既存の ai& API キーをマスク入力で貼り付け |
| command:login | `--with-token` | - | no | 標準入力から API キーを読み込み |
| command:logout | `--profile` | - | yes | アクティブなプロファイルではなく指定したプロファイルからログアウト |
| command:logout | `--keep-remote` | - | no | キーを無効化せずローカルの認証情報だけを削除 |
| command:logout | `--revoke` | - | no | 確認せずにデバイスログインで発行されたリモートキーを無効化 |
| command:logout | `--all` | - | no | すべてのプロファイルとエージェント、ローカルの aiand データを対象にマシンを初期化 |
| command:logout | `--force` | - | no | `--all` と併用して確認を省略（端末以外では必須） |
| command:whoami | `--json` | - | no | サインイン中の ID 情報を機械可読形式で出力 |
| command:whoami | `--local` | - | no | API を呼ばずキャッシュ済みの ID 情報を読み込み |
| command:whoami | `--profile` | - | yes | 特定のプロファイルの ID 情報を表示 |
| command:run | `--model` | `-m` | yes | 呼び出すモデルを指定 |
| command:run | `--system` | - | yes | システムプロンプトを指定 |
| command:run | `--max-tokens` | - | yes | 生成する最大トークン数を指定 |
| command:run | `--temperature` | - | yes | 生成の温度を指定 |
| command:run | `--top-p` | - | yes | 核サンプリングの確率質量の上限を指定 |
| command:run | `--reasoning-effort` | - | yes | モデルが公開する推論強度レベルを指定 |
| command:run | `--stop` | - | yes | 停止シーケンスを指定（繰り返し指定可） |
| command:run | `--show-reasoning` | - | no | 推論トークンを標準エラー出力にストリーミング |
| command:run | `--no-stream` | - | no | 応答全体を待ってから出力 |
| command:run | `--json` | - | no | API の生のレスポンスを出力 |
| command:run | `--quiet` | `-q` | no | 統計フッターを非表示 |
| command:chat | `--model` | `-m` | yes | 呼び出すモデルを指定 |
| command:chat | `--system` | - | yes | セッションのシステムプロンプトを指定 |
| command:chat | `--max-tokens` | - | yes | 生成する最大トークン数を指定 |
| command:chat | `--temperature` | - | yes | 生成の温度を指定 |
| command:chat | `--reasoning-effort` | - | yes | モデルの推論強度レベルを指定 |
| command:chat | `--show-reasoning` | - | no | 推論トークンをストリーミング |
| command:models | `--search` | - | yes | ID・モデル名・プロバイダーでモデルを絞り込み |
| command:models | `--capability` | - | yes | 指定したケイパビリティを持つモデルだけを表示（繰り返し指定可） |
| command:models | `--sort` | - | yes | ID・入力料金・出力料金・コンテキスト長で並べ替え |
| command:models | `--long` | - | no | 説明列を表示 |
| command:models | `--json` | - | no | モデルカタログを機械可読形式で出力 |
| command:logs | `--range` | - | yes | 取得期間を 15m・1h・6h・24h・7days・30days から指定 |
| command:logs | `--errors` | - | no | 2xx 以外のリクエストだけを表示 |
| command:logs | `--limit` | - | yes | 必要に応じてページングして取得する行数を指定 |
| command:logs | `--follow` | - | no | 中断するまで新しいリクエストをポーリング |
| command:logs | `--interval` | - | yes | `--follow` のポーリング間隔を秒で指定 |
| command:logs | `--json` | - | no | リクエストログを機械可読形式で出力 |
| command:usage | `--range` | - | yes | 集計期間を 1h・24h・7days・30days・3months から指定 |
| command:usage | `--metrics` | - | no | 概要ではなくすべての指標の内訳を表示 |
| command:usage | `--json` | - | no | 使用量を機械可読形式で出力 |
| command:orgs | `--json` | - | no | 所属組織を機械可読形式で出力 |
| command:config | `--profile` | - | yes | 保存済みプロファイルを使用 |
| command:config | `--base-url` | - | yes | 別の API エンドポイントを指定 |
| command:config | `--json` | - | no | 機械可読形式で出力 |
| command:config | `--help` | `-h` | no | このヘルプを表示 |
| command:init | `--all` | - | no | 検出したすべてのエージェントを ai& に接続 |
| command:init | `--off` | - | no | 接続ではなくエージェントの aiand ルーティングを解除 |
| command:init | `--force` | - | no | アプリがメモリ内に設定を保持している場合に終了ガードを回避 |
| command:init | `--json` | - | no | エージェントごとの結果を機械可読形式で出力 |
| command:init | `--profile` | - | yes | 保存済みプロファイルのキーを使って接続 |
| command:restore | `--force` | - | no | スナップショットの復元を確認（必須） |
| command:restore | `--json` | - | no | 復元結果を機械可読形式で出力 |
| command:restore | `--help` | `-h` | no | このヘルプを表示 |
| command:status | `--json` | - | no | 認証と接続状態を機械可読形式で出力 |
| command:status | `--local` | - | no | API を呼ばずキャッシュ済みの ID 情報を読み込み |
| command:status | `--verbose` | - | no | 接続済みエージェントのポリシーとスロットの詳細を表示 |
| command:status | `--quiet` | `-q` | no | 通知を最小限に抑える |
| command:status | `--profile` | - | yes | 特定のプロファイルの状態を表示 |
| command:status | `--help` | `-h` | no | このヘルプを表示 |
| command:sync | `--model` | - | yes | 同期するエージェントに許可モデルを固定 |
| command:sync | `--yes` | - | no | 確認を省いて推奨モデルを適用 |
| command:sync | `--dry-run` | - | no | 書き込まずに予定の変更を表示 |
| command:sync | `--check` | - | no | ドリフトがある場合に非ゼロで終了（読み取り専用） |
| command:sync | `--force` | - | no | アプリがメモリ内に設定を保持している場合に終了ガードを回避 |
| command:sync | `--verbose` | - | no | すべてのスロット・設定パス・削除対象モデルを表示 |
| command:sync | `--quiet` | `-q` | no | 通知を最小限に抑える |
| command:sync | `--json` | - | no | 機械可読形式で出力 |
| command:sync | `--profile` | - | yes | 保存済みプロファイルを使用 |
| command:sync | `--base-url` | - | yes | 別の API エンドポイントを指定 |
| command:sync | `--help` | `-h` | no | このヘルプを表示 |
| command:run-agent | `--model` | - | yes | エージェントが使うすべてのモデルにカタログのモデルを指定 |
| command:run-agent | `--fast-model` | - | yes | バックグラウンド呼び出し用に別モデルを指定（Claude Code） |
| command:run-agent | `--profile` | - | yes | 保存済みプロファイルを使用 |
| command:run-agent | `--base-url` | - | yes | 別の API エンドポイントを指定 |
| command:run-agent | `--help` | `-h` | no | このヘルプを表示 |
| command:key | `--profile` | - | yes | 特定のプロファイルのキーを出力 |
| command:key | `--base-url` | - | yes | 別の API エンドポイントを指定 |
| command:key | `--for` | - | yes | キーの送信先 API オリジンを指定（保存済みログインの発行先と一致する必要あり） |
| command:key | `--help` | `-h` | no | このヘルプを表示 |
| agent:opencode | `--model` | - | yes | エージェントからのすべてのリクエストに使うモデルを指定 |
| agent:opencode | `--force` | - | no | アプリがメモリ内に設定を保持している場合に終了ガードを回避 |
| agent:opencode | `--json` | - | no | 機械可読形式で出力 |
| agent:opencode | `--profile` | - | yes | 保存済みプロファイルを使用 |
| agent:opencode | `--base-url` | - | yes | 別の API エンドポイントを指定 |
| agent:opencode | `--help` | `-h` | no | このヘルプを表示 |
| agent:claude | `--model` | - | yes | エージェントからのすべてのリクエストに使うモデルを指定 |
| agent:claude | `--fast-model` | - | yes | バックグラウンド呼び出し用に別モデルを指定（既定は `--model`） |
| agent:claude | `--force` | - | no | アプリがメモリ内に設定を保持している場合に終了ガードを回避 |
| agent:claude | `--json` | - | no | 機械可読形式で出力 |
| agent:claude | `--profile` | - | yes | 保存済みプロファイルを使用 |
| agent:claude | `--base-url` | - | yes | 別の API エンドポイントを指定 |
| agent:claude | `--help` | `-h` | no | このヘルプを表示 |
| agent:codex | `--model` | - | yes | エージェントからのすべてのリクエストに使うモデルを指定 |
| agent:codex | `--force` | - | no | アプリがメモリ内に設定を保持している場合に終了ガードを回避 |
| agent:codex | `--json` | - | no | 機械可読形式で出力 |
| agent:codex | `--profile` | - | yes | 保存済みプロファイルを使用 |
| agent:codex | `--base-url` | - | yes | 別の API エンドポイントを指定 |
| agent:codex | `--help` | `-h` | no | このヘルプを表示 |
| agent:pi | `--model` | - | yes | エージェントからのすべてのリクエストに使うモデルを指定 |
| agent:pi | `--force` | - | no | アプリがメモリ内に設定を保持している場合に終了ガードを回避 |
| agent:pi | `--json` | - | no | 機械可読形式で出力 |
| agent:pi | `--profile` | - | yes | 保存済みプロファイルを使用 |
| agent:pi | `--base-url` | - | yes | 別の API エンドポイントを指定 |
| agent:pi | `--help` | `-h` | no | このヘルプを表示 |
| agent:omp | `--model` | - | yes | エージェントからのすべてのリクエストに使うモデルを指定 |
| agent:omp | `--force` | - | no | アプリがメモリ内に設定を保持している場合に終了ガードを回避 |
| agent:omp | `--json` | - | no | 機械可読形式で出力 |
| agent:omp | `--profile` | - | yes | 保存済みプロファイルを使用 |
| agent:omp | `--base-url` | - | yes | 別の API エンドポイントを指定 |
| agent:omp | `--help` | `-h` | no | このヘルプを表示 |
| agent:copilot | `--model` | - | yes | エージェントからのすべてのリクエストに使うモデルを指定 |
| agent:copilot | `--force` | - | no | アプリがメモリ内に設定を保持している場合に終了ガードを回避 |
| agent:copilot | `--json` | - | no | 機械可読形式で出力 |
| agent:copilot | `--profile` | - | yes | 保存済みプロファイルを使用 |
| agent:copilot | `--base-url` | - | yes | 別の API エンドポイントを指定 |
| agent:copilot | `--help` | `-h` | no | このヘルプを表示 |
| agent:copilot-app | `--model` | - | yes | エージェントからのすべてのリクエストに使うモデルを指定 |
| agent:copilot-app | `--force` | - | no | アプリがメモリ内に設定を保持している場合に終了ガードを回避 |
| agent:copilot-app | `--json` | - | no | 機械可読形式で出力 |
| agent:copilot-app | `--profile` | - | yes | 保存済みプロファイルを使用 |
| agent:copilot-app | `--base-url` | - | yes | 別の API エンドポイントを指定 |
| agent:copilot-app | `--help` | `-h` | no | このヘルプを表示 |
| agent:hermes | `--model` | - | yes | エージェントからのすべてのリクエストに使うモデルを指定 |
| agent:hermes | `--force` | - | no | アプリがメモリ内に設定を保持している場合に終了ガードを回避 |
| agent:hermes | `--json` | - | no | 機械可読形式で出力 |
| agent:hermes | `--profile` | - | yes | 保存済みプロファイルを使用 |
| agent:hermes | `--base-url` | - | yes | 別の API エンドポイントを指定 |
| agent:hermes | `--help` | `-h` | no | このヘルプを表示 |
| agent:jouzu | `--model` | - | yes | エージェントからのすべてのリクエストに使うモデルを指定 |
| agent:jouzu | `--force` | - | no | アプリがメモリ内に設定を保持している場合に終了ガードを回避 |
| agent:jouzu | `--json` | - | no | 機械可読形式で出力 |
| agent:jouzu | `--profile` | - | yes | 保存済みプロファイルを使用 |
| agent:jouzu | `--base-url` | - | yes | 別の API エンドポイントを指定 |
| agent:jouzu | `--help` | `-h` | no | このヘルプを表示 |
| agent:sakana | `--model` | - | yes | エージェントからのすべてのリクエストに使うモデルを指定 |
| agent:sakana | `--json` | - | no | 機械可読形式で出力 |
| agent:sakana | `--profile` | - | yes | 保存済みプロファイルを使用 |
| agent:sakana | `--base-url` | - | yes | 別の API エンドポイントを指定 |
| agent:sakana | `--help` | `-h` | no | このヘルプを表示 |
| agent:opencode | `--verbose` | - | no | ポリシーとスロットの詳細を表示 |
| agent:opencode | `--quiet` | `-q` | no | 通知を最小限に抑える |
| agent:claude | `--verbose` | - | no | ポリシーとスロットの詳細を表示 |
| agent:claude | `--quiet` | `-q` | no | 通知を最小限に抑える |
| agent:codex | `--verbose` | - | no | ポリシーとスロットの詳細を表示 |
| agent:codex | `--quiet` | `-q` | no | 通知を最小限に抑える |
| agent:pi | `--verbose` | - | no | ポリシーとスロットの詳細を表示 |
| agent:pi | `--quiet` | `-q` | no | 通知を最小限に抑える |
| agent:omp | `--verbose` | - | no | ポリシーとスロットの詳細を表示 |
| agent:omp | `--quiet` | `-q` | no | 通知を最小限に抑える |
| agent:copilot | `--verbose` | - | no | ポリシーとスロットの詳細を表示 |
| agent:copilot | `--quiet` | `-q` | no | 通知を最小限に抑える |
| agent:copilot-app | `--verbose` | - | no | ポリシーとスロットの詳細を表示 |
| agent:copilot-app | `--quiet` | `-q` | no | 通知を最小限に抑える |
| agent:hermes | `--verbose` | - | no | ポリシーとスロットの詳細を表示 |
| agent:hermes | `--quiet` | `-q` | no | 通知を最小限に抑える |
| agent:jouzu | `--verbose` | - | no | ポリシーとスロットの詳細を表示 |
| agent:jouzu | `--quiet` | `-q` | no | 通知を最小限に抑える |
| agent:openwebui | `--model` | - | yes | エージェントからのすべてのリクエストに使うモデルを指定 |
| agent:openwebui | `--force` | - | no | 該当するガードを無視して続行 |
| agent:openwebui | `--verbose` | - | no | ポリシーとスロットの詳細を表示 |
| agent:openwebui | `--quiet` | `-q` | no | 通知を最小限に抑える |
| agent:openwebui | `--json` | - | no | 機械可読形式で出力 |
| agent:openwebui | `--profile` | - | yes | 保存済みプロファイルを使用 |
| agent:openwebui | `--base-url` | - | yes | 別の API エンドポイントを指定 |
| agent:openwebui | `--help` | `-h` | no | このヘルプを表示 |

### プロンプトの実行

```bash
aiand run "why is the sky blue?"
cat main.ts | aiand run "review this file"
git diff | aiand run "Review this diff. Be ruthless."
aiand run -m amazon-fmr/ergo --system "be terse" "summarize CAP theorem"
aiand run --no-stream --json "hello" | jq .usage
```

パイプで渡した入力は、プロンプトに追加されます。回答は標準出力に、それ以外は標準エラー出力に出るため、`aiand run … > out.md` では回答だけが保存されます。

ターミナルでは、`aiand run` と `aiand chat` はモデルが出力したエスケープシーケンスと制御シーケンスを取り除きます。これにより、返信がクリップボードを書き換えたり、ウィンドウのタイトルを変更したり、偽装したリンクを仕込んだり、カーソルを動かして前の行を上書きしたりすることはできません。単独の復帰文字(CR)は改行として表示されます。パイプやリダイレクトした出力はフィルターされません。`aiand run … > out.md` には、モデルのテキストがバイト単位でそのまま保存されます。

回答のたびに、モデル、トークン数、コスト、時間、リクエスト ID を示す薄い色のフッターが表示されます(`-q` で非表示)。ストリーミング実行でも、ゲートウェイの `metrics` イベントが `[DONE]` から 250 ミリ秒以内に届けば、コストと時間を表示します。`--no-stream` では同等のレスポンスヘッダーから読み取り、利用できない値は省略します。

```
amazon-fmr/ergo  ·  9 in / 21 out  ·  0.00001530 USD  ·  181ms  ·  919a9aa4…
```

`-m` を指定しない場合、aiand はプロファイルのモデルか、カタログの推奨既定値を使います。`-m auto` は、ご利用のアカウントが対応している場合に、ai& がリクエストごとにモデルを選びます。既定のモデルは `aiand config set model <id>` で設定できます。

推論モデルが思考だけでトークンを使い切った場合、aiand は空行を出力する代わりに、その旨を伝えて `--max-tokens` を増やすよう案内します。

### ログと使用量

```bash
aiand logs --range 1h --errors     # 失敗したリクエストだけ
aiand logs --follow                # 新しいリクエストを追跡
aiand usage --range 30days
aiand usage --metrics              # 詳細な内訳
```

どちらも、このマシンだけでなく組織全体が対象です。

## 設定

```bash
aiand config                                     # 現在の設定
aiand config set model amazon-fmr/ergo
aiand config set verbosity quiet                 # quiet / normal / verbose
aiand config set language ja                     # en または ja
aiand config profiles                            # プロファイルの一覧
aiand config use work                            # プロファイルを切り替える
aiand config path                                # ファイルの場所
```

設定は `~/.config/aiand/config.json`(または `$XDG_CONFIG_HOME` 以下)に保存されます。認証情報は別のファイルに保存されるので、設定ファイルは共有しても安全です。

プロファイルごとにサインインが分かれているため、`--profile work` と `--profile personal` で、異なる組織を同時に使えます。

優先順位は、フラグ、環境変数、保存されたプロファイルの順です。

保存されたサインインは、それを発行したエンドポイントに対してのみ使えます。`--base-url`、`AIAND_BASE_URL`、`AIAND_AUTH_URL`、`aiand config set` が別の場所を指している場合、CLI は保存されたキー(およびリフレッシュトークン)をそのホストに渡さず、終了コード 2 で拒否します。別のエンドポイントには、専用のプロファイルでサインインしてください: `aiand login --profile staging --base-url <url>`。`AIAND_API_KEY` は保存されないため、指定した場所にそのまま送られます。

| 変数 | 効果 |
| --- | --- |
| `AIAND_API_KEY` | このキーを使う。ログイン不要で、何も保存しない |
| `AIAND_PROFILE` | 使用するプロファイル |
| `AIAND_BASE_URL` | API のエンドポイント(既定は `https://api.aiand.com`) |
| `AIAND_AUTH_URL` | API と異なる場合のサインイン用エンドポイント |
| `AIAND_CONFIG_DIR` | 設定と認証情報の保存先 |
| `AIAND_HOME` | エージェントの設定を探すホームディレクトリ(たとえば WSL から見た Windows のホーム) |
| `AIAND_KEY_STORAGE` | `keychain`(macOS と Linux のみ)、`dpapi`(Windows のみ)、`file`、`plaintext` |
| `AIAND_SECRET_STORE_MASTER_KEY` | ファイル形式の暗号鍵を、暗号文の隣の `secret-store.key` ではなく、設定フォルダーの外から渡す。16 進数でちょうど 64 文字(32 バイトの AES-256 キー。たとえば `openssl rand -hex 32`)。それ以外はエラーになる。毎回の実行で設定したままにすること。未設定の場合や値が異なる場合は、保存されたキーを復号できない |
| `AIAND_NO_BROWSER=1` | ブラウザを開かず、サインイン用のリンクを表示する |
| `AIAND_ALLOW_GIT_TRACKED=1` | git リポジトリ内にあるエージェントの設定ファイル(dotfiles への Stow や chezmoi のリンク)にも、`on` がキーを書き込めるようにする。指定しない場合は、gitignore に追加済みのファイルでも拒否される。そのファイルを gitignore に追加し、かつこの変数を設定すること |
| `AIAND_WIPE_OUTSIDE_HOME=1` | ホームディレクトリの外にある `AIAND_CONFIG_DIR` を `logout --all` が削除できるようにする |
| `AIAND_UPDATE_CHECK=0` または `NO_UPDATE_CHECK=1` | 更新のお知らせを無効にする(`CI` が設定されている場合も無効) |
| `AIAND_DEBUG=1` | 通常は表示されない詳細(たとえば、ファイルをご自身のアカウントだけに制限できなかった理由)を表示する |
| `AIAND_LANG` | 表示言語の上書き（`en` または `ja`）。詳細は [docs/language.ja.md](docs/language.ja.md) を参照 |
| `AIAND_VERBOSITY` | ポリシー・ドリフト通知の詳細度（`quiet`、`normal`、`verbose`）。詳細は [docs/models-and-policy.ja.md](docs/models-and-policy.ja.md) を参照 |
| `AIAND_SYSTEM_CA=0` | CLI による OS 証明書ストアの自動追加と起動エージェントへの引き渡しを無効にする |
| `NO_COLOR` | 色を無効にする |

インストーラーには専用の変数(`AIAND_VERSION`、`AIAND_DIR`、`AIAND_NO_MODIFY_PATH`)があります。`install.sh` と `install.ps1` の冒頭を参照してください。

### 設定ファイルの場所のコントラクト

以下のディレクトリの行は優先順位順です。空でない `AIAND_CONFIG_DIR` はその値をそのまま使います。それ以外で `XDG_CONFIG_HOME` が空でない場合は `$XDG_CONFIG_HOME/aiand` を選択し、どちらも空または未設定の場合は OS のホームディレクトリから `~/.config/aiand` を選択します(Windows: `%USERPROFILE%\.config\aiand`)。`<config-dir>` は選択されたディレクトリ、`~` は OS のホームディレクトリを意味します。

| Contract key | Path | Description |
| --- | --- | --- |
| `config-dir.override` | `$AIAND_CONFIG_DIR` | 空でない場合、その値をそのまま使う明示的な上書き |
| `config-dir.xdg` | `$XDG_CONFIG_HOME/aiand` | XDG 設定ディレクトリ以下の `aiand` |
| `config-dir.home` | `~/.config/aiand` | ホームディレクトリを使うフォールバック |
| `config-file` | `<config-dir>/config.json` | 保存された設定 |
| `credentials-file` | `<config-dir>/credentials.json` | 認証情報のメタデータ |
| `managed-policy.linux` | `/etc/aiand/policy.json` | Linux のシステム管理ポリシー |
| `managed-policy.macos` | `/Library/Managed Preferences/com.aiand.cli.plist` | macOS のシステム管理ポリシー |
| `managed-policy.windows-user` | `HKCU\Software\Policies\aiand\cli` | Windows のユーザーごとの管理ポリシー |
| `managed-policy.windows-machine` | `HKLM\Software\Policies\aiand\cli` | Windows のマシンごとの管理ポリシー |
| `managed-policy.macos-user` | `/Library/Managed Preferences/<username>/com.aiand.cli.plist` | macOS のユーザースコープ管理ポリシー。`<username>` は環境変数やホームディレクトリ名ではなく有効な OS アカウントのユーザー名。設定が重複する場合は、従来どおり `managed-policy.macos` のデバイスポリシーが設定ごとに優先 |

`credentials.json` には認証情報のメタデータが含まれます。選択されたストレージ層が秘密情報をどこに保持するかを約束するものではありません。

上記のすべてのキーとパスの組は 2.0 まで安定しています。新しい行は追加できますが、行の削除や既存のキー・パスの変更には新しいメジャーバージョンが必要です。Description はドキュメントであり、コントラクトキーではありません。表にないキャッシュ、ロック、一時ファイル、ストレージ層、その他の内部ファイル名は実験的な実装詳細であり、このコントラクトの対象外です。このコントラクトは、エージェントごとの管理ファイルやインストーラーのパスを固定するものではありません。管理ポリシーの設定名、値の形、優先順位は実験的であり、この場所のコントラクトの対象外です。このコントラクトは管理ポリシーのスキーマを安定化するものではありません。

### JSON 出力コントラクト

以下の表に記載した必須フィールド、リテラルのスキーマバージョン、フィールドの型と意味は、2.0 まで安定しています。表に記載したドキュメントには新しいフィールドを追加できます。利用側は、知らないフィールドを無視しなければなりません。必須フィールドの削除や改名、リテラルバージョンの変更、記載済みフィールドの型や意味の変更には、新しいメジャーバージョンが必要です。

`object` 型は null でも配列でもない JSON オブジェクトを表し、`nullable object` 型はそのような JSON オブジェクトまたは `null` を表します。`array` 型は JSON 配列を表します。`profiles[].name` のような表記は、`profiles` 配列の各要素が、記載した型の `name` フィールドを持つオブジェクトでなければならないことを意味します。`number` 型は JSON 数値です。`nullable string` 型は JSON 文字列または `null`、`nullable number` 型は JSON 数値または `null`、`nullable array` 型は JSON 配列または `null` です。`optional string`、`optional array`、`optional boolean`、または `optional number` のパスは省略できますが、null にはできず、存在する場合は必ず記載した型でなければなりません。`warnings[]` のような省略可能な配列要素パスでは、親が存在する場合は配列であり、すべての要素が記載した型でなければなりません。特に、存在する `warnings` 配列には文字列だけを含めなければなりません。

`usage --json` では、ゲートウェイのサマリーデータは CLI が管理する `version` と並ぶトップレベルに保持されます。`usage --metrics --json` は、メトリクスがない場合の `metrics: []` を含め、常に `{ "version": 1, "metrics": [...] }` のバージョン付きエンベロープを使います。いずれのゲートウェイ分析ペイロードでも、表にない追加フィールドは出力に保持されますが、実験的なものであり、1.0 の安定性の約束の対象外です。

| Invocation | Field | Type | Description |
| --- | --- | --- | --- |
| `config --json` | `version` | `1` | JSON スキーマのバージョン |
| `config --json` | `name` | `string` | 選択されたプロファイル名 |
| `config --json` | `apiUrl` | `string` | 解決された API ベース URL |
| `config --json` | `authUrl` | `string` | 解決された認証ベース URL |
| `config --json` | `model` | `nullable string` | 設定されたデフォルトモデル。デフォルトモデルが未設定でカタログ選択が引き続き有効な場合は `null` |
| `config --json` | `signed_in` | `boolean` | 選択されたプロファイルが読み込み可能な認証情報を持つかどうか |
| `config --json` | `config_path` | `string` | 選択された設定ファイルのパス(`config.json` で終わる) |
| `config path --json` | `version` | `1` | JSON スキーマのバージョン |
| `config path --json` | `config` | `string` | 選択された設定ファイルのパス(`config.json` で終わる) |
| `config path --json` | `credentials` | `string` | 選択された認証情報メタデータファイルのパス(`credentials.json` で終わる) |
| `config set model picked-model --json` | `version` | `1` | JSON スキーマのバージョン |
| `config set model picked-model --json` | `profile` | `string` | 設定を変更したプロファイル |
| `config set model picked-model --json` | `key` | `string` | 変更した設定キー |
| `config set model picked-model --json` | `value` | `string` | 新しい設定値 |
| `config set api-url https://api.example.com --json` | `version` | `1` | JSON スキーマのバージョン |
| `config set api-url https://api.example.com --json` | `profile` | `string` | 設定を変更したプロファイル |
| `config set api-url https://api.example.com --json` | `key` | `string` | 変更した設定キー |
| `config set api-url https://api.example.com --json` | `value` | `string` | 新しい設定値 |
| `config set auth-url https://auth.example.com --json` | `version` | `1` | JSON スキーマのバージョン |
| `config set auth-url https://auth.example.com --json` | `profile` | `string` | 設定を変更したプロファイル |
| `config set auth-url https://auth.example.com --json` | `key` | `string` | 変更した設定キー |
| `config set auth-url https://auth.example.com --json` | `value` | `string` | 新しい設定値 |
| `config use work --json` | `version` | `1` | JSON スキーマのバージョン |
| `config use work --json` | `profile` | `string` | 新しく選択されたデフォルトプロファイル |
| `config profiles --json` | `version` | `1` | JSON スキーマのバージョン |
| `config profiles --json` | `profiles` | `array` | 設定に保存されている順序のプロファイル一覧 |
| `config profiles --json` | `profiles[].name` | `string` | プロファイル名 |
| `config profiles --json` | `profiles[].active` | `boolean` | 選択されたデフォルトプロファイルかどうか |
| `config profiles --json` | `profiles[].signed_in` | `boolean` | 読み込み可能な認証情報を持つかどうか |
| `usage --json` | `version` | `1` | CLI が管理するトップレベルの JSON スキーマバージョン |
| `usage --json` | `current.requests` | `number` | 現在の期間のリクエスト数 |
| `usage --json` | `current.input_tokens` | `number` | 現在の期間の入力トークン数 |
| `usage --json` | `current.output_tokens` | `number` | 現在の期間の出力トークン数 |
| `usage --json` | `previous.requests` | `number` | 直前の比較期間のリクエスト数 |
| `usage --json` | `previous.input_tokens` | `number` | 直前の比較期間の入力トークン数 |
| `usage --json` | `previous.output_tokens` | `number` | 直前の比較期間の出力トークン数 |
| `usage --json` | `timeseries` | `array` | トークン使用量の時系列 |
| `usage --json` | `timeseries[].timestamp` | `string` | 時系列バケットのタイムスタンプ |
| `usage --json` | `timeseries[].tokens` | `number` | 時系列バケットの合計トークン数 |
| `usage --metrics --json` | `version` | `1` | CLI が管理するトップレベルの JSON スキーマバージョン |
| `usage --metrics --json` | `metrics` | `array` | ゲートウェイのメトリクスエントリ。返却がない場合は空配列 |
| `usage --metrics --json` | `metrics[].metric_name` | `string` | ゲートウェイのメトリクス識別子 |
| `usage --metrics --json` | `metrics[].unit` | `string` | メトリクスの単位 |
| `usage --metrics --json` | `metrics[].aggregation` | `string` | メトリクスの集計方法 |
| `usage --metrics --json` | `metrics[].timeseries` | `array` | メトリクスの時系列 |
| `usage --metrics --json` | `metrics[].timeseries[].timestamp` | `string` | メトリクス時系列バケットのタイムスタンプ |
| `usage --metrics --json` | `metrics[].timeseries[].value` | `number` | メトリクス時系列バケットの値 |
| `usage --metrics --json` | `metrics[].summary` | `array` | メトリクスの表示用サマリー |
| `usage --metrics --json` | `metrics[].summary[].display_name` | `string` | メトリクスサマリーの表示名 |
| `usage --metrics --json` | `metrics[].summary[].value` | `number` | 集計されたメトリクスの値 |
| `usage --metrics --json` | `metrics[].info` | `nullable string` | ゲートウェイが返す追加のメトリクス情報、または `null` |
| `models --json` | `version` | `1` | JSON スキーマのバージョン |
| `models --json` | `models` | `array` | フィルター適用後のカタログエントリを要求されたソート順で一覧化したもの |
| `models --json` | `models[].id` | `string` | モデル識別子 |
| `models --json` | `models[].name` | `string` | モデルの表示名 |
| `models --json` | `models[].object` | `string` | カタログオブジェクトの種類 |
| `models --json` | `models[].created` | `number` | ゲートウェイが返す作成タイムスタンプ |
| `models --json` | `models[].owned_by` | `string` | モデルの所有者 |
| `models --json` | `models[].provider` | `string` | モデルプロバイダー |
| `models --json` | `models[].context_window` | `number` | トークン単位のコンテキストウィンドウサイズ |
| `models --json` | `models[].max_output_tokens` | `nullable number` | 最大出力トークン数。未指定の場合は `null` |
| `models --json` | `models[].capabilities` | `array` | モデルのケイパビリティタグ |
| `models --json` | `models[].reasoning_efforts` | `nullable array` | 対応する推論レベル、または `null` |
| `models --json` | `models[].reasoning_effort_default` | `nullable string` | 既定の推論レベル、または `null` |
| `models --json` | `models[].description` | `nullable string` | モデルの説明、または `null` |
| `models --json` | `models[].currency` | `string` | 価格の請求通貨 |
| `models --json` | `models[].input_per_1m` | `string` | 100 万トークン当たりの入力価格 |
| `models --json` | `models[].output_per_1m` | `string` | 100 万トークン当たりの出力価格 |
| `models --json` | `models[].cached_input_per_1m` | `nullable string` | 100 万トークン当たりのキャッシュ済み入力価格、または `null` |
| `logs --json` | `version` | `1` | CLI が管理するトップレベルの JSON スキーマバージョン |
| `logs --json` | `logs` | `array` | 要求順のログエントリ |
| `logs --json` | `logs[].id` | `string` | リクエストログの識別子 |
| `logs --json` | `logs[].model` | `string` | リクエストを処理したモデル |
| `logs --json` | `logs[].api_key` | `string` | ゲートウェイが報告する API キーの識別子 |
| `logs --json` | `logs[].status_code` | `number` | HTTP レスポンスのステータスコード |
| `logs --json` | `logs[].ttft_ms` | `nullable number` | 最初のトークンまでの時間(ミリ秒)、または `null` |
| `logs --json` | `logs[].latency_ms` | `nullable number` | リクエストのレイテンシー(ミリ秒)、または `null` |
| `logs --json` | `logs[].input_tokens` | `nullable number` | 入力トークン数、または `null` |
| `logs --json` | `logs[].output_tokens` | `nullable number` | 出力トークン数、または `null` |
| `logs --json` | `logs[].cached_tokens` | `nullable number` | キャッシュ済み入力トークン数、または `null` |
| `logs --json` | `logs[].cost` | `nullable string` | リクエストのコスト、または `null` |
| `logs --json` | `logs[].currency` | `nullable string` | コストの通貨、または `null` |
| `logs --json` | `logs[].created_at` | `string` | リクエストの作成タイムスタンプ |
| `logs --follow --json` | `version` | `1` | CLI が管理する各 NDJSON レコードのトップレベルの JSON スキーマバージョン |
| `logs --follow --json` | `id` | `string` | リクエストログの識別子 |
| `logs --follow --json` | `model` | `string` | リクエストを処理したモデル |
| `logs --follow --json` | `api_key` | `string` | ゲートウェイが報告する API キーの識別子 |
| `logs --follow --json` | `status_code` | `number` | HTTP レスポンスのステータスコード |
| `logs --follow --json` | `ttft_ms` | `nullable number` | 最初のトークンまでの時間(ミリ秒)、または `null` |
| `logs --follow --json` | `latency_ms` | `nullable number` | リクエストのレイテンシー(ミリ秒)、または `null` |
| `logs --follow --json` | `input_tokens` | `nullable number` | 入力トークン数、または `null` |
| `logs --follow --json` | `output_tokens` | `nullable number` | 出力トークン数、または `null` |
| `logs --follow --json` | `cached_tokens` | `nullable number` | キャッシュ済み入力トークン数、または `null` |
| `logs --follow --json` | `cost` | `nullable string` | リクエストのコスト、または `null` |
| `logs --follow --json` | `currency` | `nullable string` | コストの通貨、または `null` |
| `logs --follow --json` | `created_at` | `string` | リクエストの作成タイムスタンプ |
| `run --json` | `version` | `1` | CLI が管理するトップレベルの JSON スキーマバージョン |
| `run --json` | `id` | `string` | 補完の識別子 |
| `run --json` | `object` | `string` | 補完オブジェクトの種類 |
| `run --json` | `created` | `number` | 補完の作成タイムスタンプ |
| `run --json` | `model` | `string` | 補完を生成したモデル |
| `run --json` | `choices` | `array` | 補完の選択肢 |
| `run --json` | `choices[].index` | `number` | 選択肢のインデックス |
| `run --json` | `choices[].message.role` | `string` | メッセージの役割 |
| `run --json` | `choices[].message.content` | `string` | 回答テキスト |
| `run --json` | `choices[].message.reasoning_content` | `string` | 推論が存在する場合の推論テキスト |
| `run --json` | `choices[].finish_reason` | `string` | 選択肢が終了した理由 |
| `run --json` | `usage.prompt_tokens` | `number` | プロンプトのトークン数 |
| `run --json` | `usage.completion_tokens` | `number` | 補完のトークン数 |
| `run --json` | `usage.total_tokens` | `number` | 合計トークン数 |
| `run --json` | `usage.prompt_tokens_details.cached_tokens` | `number` | キャッシュ済みプロンプトのトークン数 |
| `run --json` | `cost` | `number` | メトリクスが利用可能な場合の補完コスト |
| `run --json` | `currency` | `string` | メトリクスが利用可能な場合のコスト通貨 |
| `run --json` | `inference_ms` | `number` | メトリクスが利用可能な場合の推論時間(ミリ秒) |
| `run --no-stream --json` | `version` | `1` | CLI が管理するトップレベルの JSON スキーマバージョン |
| `run --no-stream --json` | `id` | `string` | 補完の識別子 |
| `run --no-stream --json` | `object` | `string` | 補完オブジェクトの種類 |
| `run --no-stream --json` | `created` | `number` | 補完の作成タイムスタンプ |
| `run --no-stream --json` | `model` | `string` | 補完を生成したモデル |
| `run --no-stream --json` | `choices` | `array` | 補完の選択肢 |
| `run --no-stream --json` | `choices[].index` | `number` | 選択肢のインデックス |
| `run --no-stream --json` | `choices[].message.role` | `string` | メッセージの役割 |
| `run --no-stream --json` | `choices[].message.content` | `string` | 回答テキスト |
| `run --no-stream --json` | `choices[].message.reasoning_content` | `string` | 推論が存在する場合の推論テキスト |
| `run --no-stream --json` | `choices[].finish_reason` | `string` | 選択肢が終了した理由 |
| `run --no-stream --json` | `usage.prompt_tokens` | `number` | プロンプトのトークン数 |
| `run --no-stream --json` | `usage.completion_tokens` | `number` | 補完のトークン数 |
| `run --no-stream --json` | `usage.total_tokens` | `number` | 合計トークン数 |
| `run --no-stream --json` | `usage.prompt_tokens_details.cached_tokens` | `number` | キャッシュ済みプロンプトのトークン数 |
| `run --no-stream --json` | `cost` | `number` | メトリクスが利用可能な場合の補完コスト |
| `run --no-stream --json` | `currency` | `string` | メトリクスが利用可能な場合のコスト通貨 |
| `run --no-stream --json` | `inference_ms` | `number` | メトリクスが利用可能な場合の推論時間(ミリ秒) |
| `whoami --json` | `version` | `1` | ゲートウェイで検証した ID レポート成功時について、CLI が管理する JSON スキーマバージョン |
| `whoami --json` | `profile` | `string` | 選択されたプロファイル名 |
| `whoami --json` | `api_url` | `string` | 解決された API ベース URL |
| `whoami --json` | `auth_url` | `string` | 解決された認証ベース URL |
| `whoami --json` | `user` | `nullable object` | ゲートウェイで検証したユーザー。利用できない場合は `null` |
| `whoami --json` | `user.id` | `string` | `user` が null でない場合のユーザー識別子 |
| `whoami --json` | `user.email` | `string` | `user` が null でない場合のユーザーのメールアドレス |
| `whoami --json` | `org` | `nullable object` | 選択された組織。利用できない場合は `null` |
| `whoami --json` | `org.id` | `string` | `org` が null でない場合の、選択された組織識別子 |
| `whoami --json` | `org.name` | `string` | `org` が null でない場合の、選択された組織名 |
| `whoami --json` | `organizations` | `array` | ゲートウェイが報告する組織。空の場合がある |
| `whoami --json` | `organizations[].id` | `string` | 各エントリの組織識別子 |
| `whoami --json` | `organizations[].name` | `string` | 各エントリの組織名 |
| `whoami --json` | `key` | `string` | マスク済みのセッションキー。マスクされていない認証情報は含まない |
| `whoami --json` | `key_expires_at` | `nullable string` | 保存されたキーの有効期限を表す ISO 8601 タイムスタンプ。利用できない場合は `null` |
| `whoami --json` | `source` | `string` | セッションキーの発行元: `AIAND_API_KEY`、`pasted-key`、または `device-login` |
| `whoami --json` | `storage` | `nullable string` | キーストレージ層の ID。利用できない場合は `null` |
| `whoami --local --json` | `version` | `1` | キャッシュ済み ID レポート成功時について、CLI が管理する JSON スキーマバージョン |
| `whoami --local --json` | `profile` | `string` | 選択されたプロファイル名 |
| `whoami --local --json` | `api_url` | `string` | 解決された API ベース URL |
| `whoami --local --json` | `auth_url` | `string` | 解決された認証ベース URL |
| `whoami --local --json` | `user` | `nullable object` | キャッシュ済みユーザー。利用できない場合は `null` |
| `whoami --local --json` | `user.id` | `string` | `user` が null でない場合のキャッシュ済みユーザー識別子 |
| `whoami --local --json` | `user.email` | `string` | `user` が null でない場合のキャッシュ済みユーザーのメールアドレス |
| `whoami --local --json` | `org` | `nullable object` | キャッシュ済み組織。利用できない場合は `null` |
| `whoami --local --json` | `org.id` | `string` | `org` が null でない場合のキャッシュ済み組織識別子 |
| `whoami --local --json` | `org.name` | `string` | `org` が null でない場合のキャッシュ済み組織名 |
| `whoami --local --json` | `organizations` | `array` | キャッシュ済み組織がある場合はその組織だけを含む、0 または 1 エントリの配列 |
| `whoami --local --json` | `organizations[].id` | `string` | 各エントリのキャッシュ済み組織識別子 |
| `whoami --local --json` | `organizations[].name` | `string` | 各エントリのキャッシュ済み組織名 |
| `whoami --local --json` | `key` | `string` | マスク済みのセッションキー。マスクされていない認証情報は含まない |
| `whoami --local --json` | `key_expires_at` | `nullable string` | キャッシュ済みキーの有効期限を表す ISO 8601 タイムスタンプ。利用できない場合は `null` |
| `whoami --local --json` | `source` | `string` | セッションキーの発行元: `AIAND_API_KEY`、`pasted-key`、または `device-login` |
| `whoami --local --json` | `storage` | `nullable string` | キャッシュ済みキーストレージ層の ID。利用できない場合は `null` |
| `login --json` | `version` | `1` | 何も変更しないログインレポートの JSON スキーマバージョン |
| `login --json` | `profile` | `string` | 選択されたプロファイル名 |
| `login --json` | `source` | `string` | 保持したセッションの発行元を示す `AIAND_API_KEY`、`pasted-key`、または `device-login` |
| `login --force --json` | `version` | `1` | ブラウザまたはデバイスによるサインイン成功レポートの JSON スキーマバージョン |
| `login --force --json` | `profile` | `string` | 選択されたプロファイル名 |
| `login --force --json` | `user` | `object` | サインインしたユーザー |
| `login --force --json` | `user.id` | `string` | サインインしたユーザーの識別子 |
| `login --force --json` | `user.email` | `string` | サインインしたユーザーのメールアドレス |
| `login --force --json` | `org` | `nullable object` | 発行されたキーの組織。報告する組織がない場合は `null` |
| `login --force --json` | `org.id` | `string` | `org` が null でない場合の、発行されたキーの組織識別子 |
| `login --force --json` | `org.name` | `string` | `org` が null でない場合の、発行されたキーの組織名 |
| `login --force --json` | `key` | `string` | マスク済みの発行キー。マスクされていない認証情報は含まない |
| `login --with-token --json` | `version` | `1` | 貼り付けキーによるサインイン成功レポートの JSON スキーマバージョン |
| `login --with-token --json` | `profile` | `string` | 選択されたプロファイル名 |
| `login --with-token --json` | `source` | `string` | このレポートでは常に `pasted-key` |
| `login --with-token --json` | `storage` | `string` | 貼り付けキーを保持するストレージ層の ID |
| `logout --profile default --json` | `version` | `1` | 単一プロファイルのログアウト成功レポートについて、CLI が管理する JSON スキーマバージョン |
| `logout --profile default --json` | `profile` | `string` | 選択されたプロファイル名 |
| `logout --profile default --json` | `revoked` | `boolean` | ローカルの認証情報の削除だけでなく、発行元がプロファイルの発行キーの失効を確認したかどうか |
| `logout --profile default --json` | `source` | `string` | 削除した認証情報のソース。ブラウザまたはデバイスで発行されたキーは `device-login`、貼り付けキーは `pasted-key` |
| `logout --json` | `version` | `1` | 単一プロファイルのサインアウト済みログアウトレポートについて、CLI が管理する JSON スキーマバージョン |
| `logout --json` | `profile` | `string` | 選択されたプロファイル名 |
| `logout --json` | `revoked` | `boolean` | 常に `false`。このサインアウト済みレポートでは発行元が失効を確認していない |
| `logout --json` | `signed_in` | `boolean` | 常に `false`。環境変数キーがセッションを提供している場合でも、選択されたプロファイルに保存済みサインインがない |
| `logout --json` | `note` | `optional string` | 空白でない `AIAND_API_KEY` が存在する間だけ、正確な値 `AIAND_API_KEY still applies until unset` で存在し、それ以外では省略 |
| `logout --all --force --json` | `version` | `1` | 全プロファイルのログアウトの完了レポートと部分レポートについて、CLI が管理する JSON スキーマバージョン |
| `logout --all --force --json` | `complete` | `boolean` | revoke だけが成功したかではなく、集計されたクリーンアップ全体が完全に完了したかどうか |
| `logout --all --force --json` | `profiles` | `array` | インストーラーが未 revoke のキーを特定するために使う、プロファイルごとのサインインと revoke の結果 |
| `logout --all --force --json` | `profiles[].profile` | `string` | この行が認証情報と revoke の結果を報告するプロファイル名 |
| `logout --all --force --json` | `profiles[].source` | `string` | 認証情報のソース。ブラウザまたはデバイスで発行されたキーは `device-login`、貼り付けキーは `pasted-key`、保存済み認証情報を分類できない場合は `unknown` |
| `logout --all --force --json` | `profiles[].revoked` | `boolean` | ローカルの認証情報の削除だけでなく、発行元がこのプロファイルの発行キーの失効を確認したかどうか。貼り付けキーでは常に `false` |
| `logout --all --force --json` | `profiles[].kept` | `optional boolean` | 読み取れないサインインまたは revoke の失敗により、後で revoke を再試行するため認証情報を保持する場合に `true` として存在 |
| `logout --all --force --json` | `profiles[].error` | `optional string` | 認証情報を読み取れない場合、リフレッシュトークンがない場合、発行元を証明できない場合、または revoke に失敗した場合の診断メッセージ |
| `logout --all --force --json` | `profiles[].http_status` | `optional number` | 発行元が revoke リクエストに応答した場合の HTTP ステータス |
| `logout --all --force --json` | `console_url` | `optional string` | `pasted-key` のプロファイルが少なくとも 1 つ報告される場合にだけ存在し、貼り付けキーを revoke するコンソールページを示す |
| `logout --all --force --json` | `agents` | `array` | エージェントごとの配線解除の結果 |
| `logout --all --force --json` | `agents[].agent` | `string` | 正規の登録済みエージェント ID |
| `logout --all --force --json` | `agents[].stripped` | `boolean` | アダプターが ai& 配線を解除したかどうか |
| `logout --all --force --json` | `agents[].error` | `optional string` | 配線を解除できなかったエージェントの診断メッセージ |
| `logout --all --force --json` | `agents[].notes` | `optional array` | アダプターが提供するクリーンアップの注記。ない場合は省略 |
| `logout --all --force --json` | `agents[].notes[]` | `optional string` | アダプターが提供する 1 つのクリーンアップ注記 |
| `logout --all --force --json` | `keys_left_on_disk` | `array` | クリーンアップ後も ai& キーが残っているエージェント管理ファイルのパス |
| `logout --all --force --json` | `keys_left_on_disk[]` | `string` | ai& キーが残っている 1 つのエージェント管理ファイルのパス |
| `logout --all --force --json` | `overlays` | `object` | 残ったセッションオーバーレイのクリーンアップサマリー |
| `logout --all --force --json` | `overlays.removed` | `number` | 削除された残存セッションオーバーレイの数 |
| `logout --all --force --json` | `overlays.in_use` | `array` | 実行中の aiand セッションがまだ使用しているセッションオーバーレイのディレクトリ |
| `logout --all --force --json` | `overlays.in_use[]` | `string` | 使用中の 1 つのセッションオーバーレイディレクトリ |
| `logout --all --force --json` | `overlays.unmarked_with_key` | `array` | ai& キーが残っていて手動で削除する必要がある、マーカーのない旧セッションディレクトリ |
| `logout --all --force --json` | `overlays.unmarked_with_key[]` | `string` | ai& キーが残っている、マーカーのない 1 つの旧セッションディレクトリ |
| `logout --all --force --json` | `overlays.failed` | `array` | 削除できなかったセッションオーバーレイのディレクトリ |
| `logout --all --force --json` | `overlays.failed[].dir` | `string` | 削除できなかったセッションオーバーレイのディレクトリ |
| `logout --all --force --json` | `overlays.failed[].reason` | `string` | セッションオーバーレイのディレクトリを削除できなかった理由 |
| `logout --all --force --json` | `config_dir` | `object` | 選択された設定ディレクトリの最終状態 |
| `logout --all --force --json` | `config_dir.path` | `string` | 正規化された設定ディレクトリのパス。存在しなかった場合は解決された選択パス |
| `logout --all --force --json` | `config_dir.removed` | `boolean` | 設定ディレクトリが削除されたかどうか |
| `logout --all --force --json` | `config_dir.left` | `array` | aiand が所有しないため残され、設定ディレクトリの完全な削除を妨げたエントリ |
| `logout --all --force --json` | `config_dir.left[]` | `string` | 設定ディレクトリに残された 1 つのエントリ |
| `logout --all --force --json` | `config_dir.kept` | `array` | revoke の再試行または未完了のエージェントクリーンアップのため保持されたサインインまたはスナップショットのエントリ |
| `logout --all --force --json` | `config_dir.kept[]` | `string` | 設定ディレクトリに保持された 1 つのサインインまたはスナップショットのエントリ |
| `logout --all --force --json` | `problems` | `array` | インストーラーをフェイルクローズさせる、認証情報・オーバーレイ・設定クリーンアップの操作上の診断メッセージ |
| `logout --all --force --json` | `problems[]` | `string` | 1 つの操作上のクリーンアップ診断メッセージ |
| `init opencode codex --json` | `version` | `1` | CLI が管理するトップレベルの JSON スキーマバージョン |
| `init opencode codex --json` | `agents` | `array` | エージェントごとのセットアップ結果 |
| `init opencode codex --json` | `message` | `optional string` | 検出に関する案内。結果バッチでは省略 |
| `init opencode codex --json` | `detected` | `optional array` | 対話形式で選択できる、検出されたエージェント |
| `init opencode codex --json` | `detected[]` | `optional string` | 検出されたエージェントの正規 ID |
| `init opencode codex --json` | `agents[].agent` | `string` | 正規の登録済みエージェント ID |
| `init opencode codex --json` | `agents[].state` | `string` | 失敗時のフォールバック状態を含む、リテラルの `on` または `off` |
| `init opencode codex --json` | `agents[].note` | `optional string` | 解除処理の注記、または分離された失敗の診断メッセージ |
| `init opencode codex --json` | `agents[].model` | `optional string` | 接続に成功した結果で設定されたモデル |
| `init opencode codex --json` | `agents[].failed` | `optional boolean` | この行のセットアップが個別に失敗した場合は `true` |
| `init opencode codex --json` | `agents[].hint` | `optional string` | 分離された CLI エラーから保持された対処方法 |
| `init opencode codex --json` | `agents[].exit_code` | `optional number` | 分離された CLI エラーから保持された終了コード |
| `init opencode codex --json` | `agents[].warnings` | `optional array` | セットアップの警告。ない場合は省略 |
| `init opencode codex --json` | `agents[].warnings[]` | `optional string` | 1 つのセットアップ警告 |
| `restore opencode --force --json` | `version` | `1` | 復元に成功した結果の JSON スキーマバージョン |
| `restore opencode --force --json` | `agent` | `string` | エイリアスを使った場合も含め、正規の登録済みエージェント ID |
| `restore opencode --force --json` | `state` | `string` | リテラルの `restored` |
| `restore opencode --force --json` | `not_captured` | `optional array` | キャプチャ時にすでに ai& 配線を保持していたため、aiand 以前のコピーがない管理ファイルのパス。空の場合は省略 |
| `restore opencode --force --json` | `not_captured[]` | `optional string` | aiand 以前のコピーがない 1 つの管理ファイルパス |
| `restore opencode --force --json` | `kept` | `optional array` | アダプターが現在管理するファイルの範囲外にあるスナップショットエントリのパス。スナップショット内に保持され、空の場合は省略 |
| `restore opencode --force --json` | `kept[]` | `optional string` | 現在管理するファイルの範囲外で保持される 1 つのスナップショットエントリのパス |
| `<agent> on --json` | `version` | `1` | JSON スキーマのバージョン |
| `<agent> on --json` | `agent` | `string` | 正規の登録済みエージェント ID |
| `<agent> on --json` | `state` | `string` | リテラルの `on` |
| `<agent> on --json` | `model` | `string` | 接続に設定されたモデル |
| `<agent> on --json` | `files` | `array` | アダプターが書き込んだファイル |
| `<agent> on --json` | `files[]` | `string` | 書き込まれた 1 つのファイルパス |
| `<agent> on --json` | `warnings` | `array` | セットアップの警告 |
| `<agent> on --json` | `warnings[]` | `string` | 1 つのセットアップ警告 |
| `<agent> off --json` | `version` | `1` | JSON スキーマのバージョン |
| `<agent> off --json` | `agent` | `string` | 正規の登録済みエージェント ID |
| `<agent> off --json` | `state` | `string` | リテラルの `off` |
| `<agent> off --json` | `note` | `optional string` | 設定を減らす解除処理に関する注記。ない場合は省略 |
| `<agent> off --json` | `warnings` | `optional array` | 解除処理の警告。ない場合は省略 |
| `<agent> off --json` | `warnings[]` | `optional string` | 1 つの解除処理警告 |
| `<agent> status --json` | `version` | `1` | JSON スキーマのバージョン |
| `<agent> status --json` | `agent` | `string` | 正規の登録済みエージェント ID |
| `<agent> status --json` | `installed` | `boolean` | エージェントの実行ファイルが検出されたかどうか |
| `<agent> status --json` | `binary` | `nullable string` | 検出された実行ファイルのパス。未インストールの場合は `null` |
| `<agent> status --json` | `state` | `string` | `on`、`off`、`changed`、`unknown` のいずれか |
| `<agent> status --json` | `model` | `nullable string` | 有効なモデル。利用できない場合は `null` |
| `<agent> status --json` | `error` | `optional string` | 設定プローブを読み取れない場合の診断メッセージ |
| `<agent> status --json` | `hint` | `optional string` | 設定プローブを読み取れない場合の対処方法 |
| `<agent> status --json` | `baseUrl` | `optional string` | aiand の外部で変更された、秘匿情報を除去した設定済みエンドポイント |
| `<agent> status --json` | `slots` | `optional array` | アクティブなアダプターが報告するモデルスロット |
| `<agent> status --json` | `warnings` | `optional array` | アクティブなアダプターが報告するモデルスロットの警告 |
| `<agent> status --json` | `slots[].key` | `string` | スロットを識別する設定キー |
| `<agent> status --json` | `slots[].label` | `string` | スロットの表示名 |
| `<agent> status --json` | `slots[].model` | `nullable string` | スロットのモデル。未設定の場合は `null` |
| `<agent> status --json` | `warnings[]` | `optional string` | 1 つのモデルスロット警告 |
| `<agent> status --json` | `notes` | `optional array` | 接続済みのエージェントがまだ動かない理由についてのアダプター自身の注記(GitHub Copilot アプリに Copilot のアクセス権がない場合など) |
| `<agent> status --json` | `notes[]` | `optional string` | 1 つのアダプターの注記 |
| `status --json` | `version` | `1` | CLI が管理するトップレベルの JSON スキーマバージョン |
| `status --json` | `auth` | `object` | 認証レポート |
| `status --json` | `agents` | `array` | 共有エージェントステータスのレポート |
| `status --json` | `locks` | `object` | 管理ポリシーロックのソース |
| `status --json` | `auth.signed_in` | `boolean` | セッションキーがサインイン済みと検証されたかどうか |
| `status --json` | `auth.reachable` | `boolean` | キーを検証するためにゲートウェイへ到達できたかどうか |
| `status --json` | `auth.profile` | `string` | 選択されたプロファイル名 |
| `status --json` | `auth.email` | `nullable string` | 検証済みまたはキャッシュ済みのメールアドレス。利用できない場合は `null` |
| `status --json` | `auth.org` | `nullable string` | 検証済みまたはキャッシュ済みの組織名。利用できない場合は `null` |
| `status --json` | `auth.key` | `nullable string` | マスク済みのセッションキー。使用中のキーがない場合は `null` |
| `status --json` | `auth.source` | `nullable string` | セッション認証情報のソース。使用中のキーがない場合は `null` |
| `status --json` | `auth.storage` | `nullable string` | 人間が読めるキーストレージの表示名。利用できない場合は `null` |
| `status --json` | `auth.storage_tier` | `nullable string` | 機械可読のキーストレージ層。利用できない場合は `null` |
| `status --json` | `auth.storage_notice` | `nullable string` | キーストレージのフォールバックに関する注記。ない場合は `null` |
| `status --json` | `auth.reason` | `nullable string` | 保存済みサインインを使用しない理由。それ以外の場合は `null` |
| `status --json` | `agents[].version` | `1` | エージェントステータスの JSON スキーマバージョン |
| `status --json` | `agents[].agent` | `string` | 正規の登録済みエージェント ID |
| `status --json` | `agents[].installed` | `boolean` | エージェントの実行ファイルが検出されたかどうか |
| `status --json` | `agents[].binary` | `nullable string` | 検出された実行ファイルのパス。未インストールの場合は `null` |
| `status --json` | `agents[].state` | `string` | `on`、`off`、`changed`、`unknown` のいずれか |
| `status --json` | `agents[].model` | `nullable string` | 有効なモデル。利用できない場合は `null` |
| `status --json` | `agents[].error` | `optional string` | 設定プローブを読み取れない場合の診断メッセージ |
| `status --json` | `agents[].hint` | `optional string` | 設定プローブを読み取れない場合の対処方法 |
| `status --json` | `agents[].baseUrl` | `optional string` | aiand の外部で変更された、秘匿情報を除去した設定済みエンドポイント |
| `status --json` | `agents[].slots` | `optional array` | アクティブなアダプターが報告するモデルスロット |
| `status --json` | `agents[].warnings` | `optional array` | アクティブなアダプターが報告するモデルスロットの警告 |
| `status --json` | `agents[].slots[].key` | `string` | スロットを識別する設定キー |
| `status --json` | `agents[].slots[].label` | `string` | スロットの表示名 |
| `status --json` | `agents[].slots[].model` | `nullable string` | スロットのモデル。未設定の場合は `null` |
| `status --json` | `agents[].warnings[]` | `optional string` | 1 つのモデルスロット警告 |
| `status --json` | `agents[].notes` | `optional array` | 接続済みのエージェントがまだ動かない理由についてのアダプター自身の注記(GitHub Copilot アプリに Copilot のアクセス権がない場合など) |
| `status --json` | `agents[].notes[]` | `optional string` | 1 つのアダプターの注記 |
| `status --json` | `locks.baseUrl` | `optional string` | API ベース URL をロックしている管理ポリシーのソース |
| `status --json` | `locks.allowedModels` | `optional string` | 許可モデルをロックしている管理ポリシーのソース |
| `status --json` | `locks.allowedAgents` | `optional string` | 許可エージェントをロックしている管理ポリシーのソース |
| `status --json` | `locks.telemetry` | `optional string` | テレメトリーをロックしている管理ポリシーのソース |
| `status --json` | `locks.selfUpdate` | `optional string` | 自己更新をロックしている管理ポリシーのソース |

`init opencode codex --json` の行は、この代表的な呼び出しだけでなく、結果を値として返すすべての `aiand init ... --json` バリアントに共通する init エンベロープを定義します。エージェント名を指定したバッチと `--all` による接続バッチ、およびエージェント名を指定した解除バッチと自動解除バッチは、`version` と `agents` を持ち、結果行にはトップレベルの `message` と `detected` がありません。検出されたエージェントがない `aiand init --all --json` の結果は、`agents: []` と、正確に `No coding agents detected on this machine.` というメッセージを持ちます。検出されたエージェントがない裸の `aiand init --json` は、`agents: []` と、正確に `No coding agents detected on this machine. Install one and re-run aiand init.` というメッセージを持ちます。検出されたエージェントがある裸の `aiand init --json` は、代わりに `agents: []`、正規のエージェント ID からなる `detected` 配列、および TTY では正確に `Pass --all or name agents to wire them.`、非 TTY では正確に `Non-interactive: pass --all or name agents.` というメッセージを持ちます。`detected` 配列は、エージェントが検出されたこれらの検出結果にだけ存在します。接続済みエージェントがない自動 `aiand init --off --json` の結果は、メッセージを持たず、正確に `{ "version": 1, "agents": [] }` です。

接続と解除に成功した init の行は、それぞれ `on` と `off` の状態を持ちます。個別に処理された接続の失敗は `state: "off"` を保持し、解除の失敗は `state: "on"` を保持します。個別に処理されたすべての失敗は `failed: true` と診断用の `note` を持ち、CLI エラーに由来する失敗は `hint` と数値の `exit_code` も保持します。接続に成功した行は `model` と、存在する場合は `warnings` を保持します。バッチは完全な JSON 結果を出力し、失敗した `exit_code` の最大値で終了します。失敗のコードが省略されている場合は 1 を既定とし、失敗した行がない場合は終了コード 0 です。エージェント行を含む init エンベロープ内の、表にない追加フィールドは実験的なままで、1.0 の安定性の約束の対象外です。

`<agent> on --json`、`<agent> off --json`、`<agent> status --json` では、`<agent>` は登録されているすべてのエージェント ID またはエイリアスを意味します。`agent` フィールドは、エイリアスで実行した場合も正規の登録済みエージェント ID です。`files[]`、`slots[].key`、`slots[].label`、`slots[].model`、`warnings[]` の行は、対応する配列のすべての要素に、記載した要素の型を適用します。

`restore opencode --force --json` は、登録されているすべてのエージェント ID またはエイリアスに対する `aiand restore <agent> --force --json` を代表する呼び出しです。エイリアスを使った場合も、`agent` には正規の登録済み ID が報告されます。復元に成功した結果の `state` はリテラルの `restored` です。省略可能な `not_captured` と `kept` の配列は空の場合は省略され、対応する要素の行は、存在する配列のすべての要素が文字列であることを要求します。復元結果内の、表にない追加フィールドは実験的なままで、1.0 の安定性の約束の対象外です。

直接の `<agent> status --json` 結果では、設定プローブを読み取れない場合 (`state` は `unknown`) に `error` と `hint` を含めます。`baseUrl` は、設定済みエンドポイントが aiand の外部で変更された場合 (`state` は `changed`) に含め、その値は秘匿情報を除去したエンドポイントです。モデルスロットを報告するアクティブなアダプターは `slots` と `warnings` を含めます。スロットの行はすべてのスロットを、`warnings[]` はすべての警告を記述します。

トップレベルの `status --json` では、すべての `agents[]` エントリが共有の `agentStatus()` プロデューサー由来で、正規の登録済みエージェント ID を使います。これらのエントリは、プロデューサーのリテラル状態 `on`、`off`、`changed`、`unknown` と省略可能な診断を変更せずに保持します。そのため、上記の直接ステータスの意味は `agents[].error`、`agents[].hint`、`agents[].baseUrl`、`agents[].slots`、`agents[].warnings`、`agents[].notes` にも適用されます。`agents[].slots` が存在する場合、すべてのスロットが必須の `key`、`label`、nullable の `model` フィールドを持ち、`agents[].warnings[]` と `agents[].notes[]` には文字列だけを含めます。

トップレベルの `status --json` は、3 種類のレポートのいずれでも、通常の文章を混ぜずに 1 つの JSON ドキュメントを stdout に書き込みます。サインイン済みで到達可能なレポートは `auth.signed_in: true`、`auth.reachable: true` で、終了コードは 0 です。到達可能でサインアウト済みのレポートは `auth.signed_in: false`、`auth.reachable: true` で、JSON ドキュメントを書き込み、終了コードは 1 です。到達不能のレポートは `auth.signed_in: false`、`auth.reachable: false` で、JSON ドキュメントを書き込み、終了コードは 0 です。認証、エージェント、スロット、ロックの各オブジェクトを含むトップレベルの status ドキュメントにある、表にない追加フィールドは実験的なままで、1.0 の安定性の約束の対象外です。

`models` のカタログエントリにある、表にない追加フィールドは実験的なままで、1.0 の安定性の約束の対象外です。

`logs --json` は、トップレベルの `version` と `logs` 配列を持つ 1 つの JSON ドキュメントを出力します。エントリがない場合も `{ "version": 1, "logs": [] }` を出力します。一方、`logs --follow --json` は、初期シードの後に見つかった新しいエントリごとに独立した 1 つの NDJSON オブジェクトを出力します。各レコードは独自のトップレベルの `version` を持ち、単一ドキュメントの `logs` エンベロープでは包まれません。表にないゲートウェイ由来のログエントリの追加フィールドは、どちらのモードでも実験的なままで、1.0 の安定性の約束の対象外です。

`run --json` のデフォルトのストリーミングモードは、`run --no-stream --json` と同じ補完の形を再構成します。`choices[].message.reasoning_content` は推論が存在する場合に含まれます。`cost`、`currency`、`inference_ms` は、ストリーミングの metrics イベントまたは非ストリーミングのレスポンスヘッダーからメトリクスが利用可能な場合に含まれます。表にないゲートウェイ由来の補完・メッセージ・使用量の追加フィールドは実験的なままで、1.0 の安定性の約束の対象外です。

`whoami --json` の成功レポートは、セッションキーをゲートウェイで検証し、ゲートウェイで検証したユーザーと組織一覧を報告します。一方、`whoami --local --json` の成功レポートは、ゲートウェイへの接続や再検証を行わず、保存されたアイデンティティキャッシュとキャッシュ済みの有効期限を読み取ります。保存済み認証情報では、`organizations` にはキャッシュ済み組織がある場合にその組織だけが含まれます。どちらのレポートでも、選択したプロファイルと解決したエンドポイントを保持し、キーをマスクします。`user`、`org`、`key_expires_at`、`storage` フィールドは nullable です。`user` または `org` が null でない場合は、記載したネストされたフィールドが必須です。`organizations` の各エントリには、記載した `id` と `name` フィールドが必要です(配列自体は空でも構いません)。

`AIAND_API_KEY` セッションでは、`source` は正確に `AIAND_API_KEY` です。このキーには保存済み認証情報がないため、別のキャッシュ済みサインインがディスクに残っていても、`key_expires_at` と `storage` はどちらも `null` です。保存された貼り付けキーでも、有効期限が記録されていなければ null になります。それ以外の保存済みセッションでは、`pasted-key` または `device-login` と、利用可能な場合はストレージ層の ID を報告します。記載したすべてのフィールドと数値リテラルの `version: 1` は、2.0 まで安定しています。トップレベルのレポート、`user`、`org`、各組織エントリを含むあらゆるレベルにある、表にない追加フィールドは実験的な拡張専用のもので、1.0 の安定性の約束の対象外です。利用側は、知らないフィールドを無視しなければなりません。

`login --json` のこれらの行は、現在、何も変更しない次の 2 つのレポートだけを対象とします。`AIAND_API_KEY` をセッションとして使い、何も保存しない場合と、対話形式のユーザーが置き換えを拒否して既存セッションを保持する場合です。`source` は、環境変数キーのレポートでは `AIAND_API_KEY`、保持した貼り付けキーのセッションでは `pasted-key`、保持したブラウザまたはデバイスログインのセッションでは `device-login` です。これらの何も変更しないレポートでは、記載した 3 つのフィールドのみが安定しています。

`login --force --json` では、ブラウザまたはデバイスによる新規サインインが成功した場合、記載したすべてのフィールドが必須で、安定しています。これらの行は、上記の何も変更しないレポートではなく、ブラウザまたはデバイスによるサインインを実行する新規の `login --json` が出力するレポートも定義します。`user` とそのネストされた `id`、`email` フィールドは常に存在します。`org` は `null` の場合があります。null でない場合は、ネストされた `id` と `name` フィールドが必須です。`key` にはマスク済みの発行キーだけを含めます。このレポート内の、表にない追加フィールドは実験的なままで、1.0 の安定性の約束の対象外です。

`login --with-token --json` では、貼り付けキーによるサインインが成功した場合、この 4 つのフィールドがすべて必須で、安定しています。`source` は常に `pasted-key` で、`storage` は貼り付けキーを保持するストレージ層の ID です。`login --paste --json` も同じ構造です。このレポートにオプションのフィールドはありません。この貼り付けキーのレポートにある、表にない追加フィールドは実験的なままです。ブラウザまたはデバイスによるサインイン成功時には、この貼り付けキーの構造ではなく、上記の別の `login --force --json` レポートを使います。

`logout --profile default --json` の行は、`--profile` に他の名前を渡した場合も含め、あらゆる単一プロファイルのログアウトについて、成功した結果を値とする分岐を定義します。その `revoked` の値は、発行元が発行キーの失効を確認した場合だけ `true` です。ローカルの認証情報を削除しただけでは `true` になりません。その `source` の値は、削除した `device-login` の発行キーと `pasted-key` を区別します。したがって、貼り付けキーのログアウトでは、ローカルの認証情報を削除した後に `revoked: false`、`source: "pasted-key"` を報告します。

`logout --json` の行は、選択されたプロファイルがすでにサインアウト済みの場合に報告される、もう 1 つの結果を値とする分岐を定義します。`--profile` でプロファイル名を指定した場合も、同じサインアウト済みの構造が適用されます。この分岐は `revoked: false`、`signed_in: false` を持ちます。`revoked` は上記の発行元による確認という意味を保持し、`signed_in` は保存済みサインインがないことを報告するもので、環境変数キーがセッションを提供していないことを意味するものではありません。省略可能な `note` は空白でない `AIAND_API_KEY` が存在する間だけ現れ、値は正確に `AIAND_API_KEY still applies until unset` で、それ以外では省略されます。省略可能な `note` を含む両方のログアウトレポートの記載済みフィールドはすべて、2.0 まで安定しています。どちらの結果でも、表にない追加フィールドは実験的な拡張専用のもので、1.0 の安定性の約束の対象外です。利用側は、知らないフィールドを無視しなければなりません。

`logout --all --force --json` の行は、全プロファイルのログアウトについて、結果を値とする両方の分岐を定義します。`complete` は revoke だけのフラグではなく、集計されたクリーンアップの結果です。読み取れない認証情報と設定、エージェントの配線解除の失敗、ディスクに残ったキー、使用中または削除に失敗したオーバーレイ、キーを保持するマーカーのない旧オーバーレイ、対象の変更、削除されなかった設定エントリ、`problems` も考慮します。貼り付けキーはローカルでは削除されますが、リモートでは有効なままで、`revoked: false` になります。貼り付けキーがあるだけではクリーンアップは未完了になりません。完了レポートは `complete: true` で、終了コード 0 です。部分レポートは `complete: false` ですが、終了コード 1 で終了する前に JSON が stdout に出力されます。`console_url` は `pasted-key` のプロファイルが少なくとも 1 つ報告される場合にだけ存在します。部分レポートのプロファイル行では、`kept: true` は revoke を再試行するためサインインを保持したことを、`error` は認証情報または revoke の失敗の説明を、`http_status` は発行元が応答した場合の HTTP ステータスを示します。事前確認による拒否は、結果を値とするレポートではなくエラーのままで、この JSON ドキュメントは出力されません。

全プロファイルのレポートに記載したフィールドは、省略可能なフィールドと配列要素を含め、すべて 2.0 まで安定しています。ネストされたプロファイル、エージェント、オーバーレイ、削除失敗オーバーレイ、設定ディレクトリの各オブジェクトを含むレポート内のどこにあっても、表にない追加フィールドは実験的な拡張専用のもので、1.0 の安定性の約束の対象外です。利用側は、知らないフィールドを無視しなければなりません。

このコントラクトの対象は、上記のドキュメントとフィールドだけです。表にないすべての `--json` 出力(その他のログイン出力を含む)は実験的なままで、1.0 の安定性の約束の対象外です。

## 管理対象のマシンへの配布

各リリースには、Windows 用の MSI と MSIX（x64 と arm64）、macOS 用の pkg（Apple シリコンと Intel）、winget マニフェスト、IT が一元管理する設定のテンプレートが含まれます。テンプレートは、グループポリシーの ADMX/ADML（英語と日本語）、Intune のプロファイル、macOS の構成プロファイルと Jamf Pro のスキーマ、Linux の `/etc/aiand/policy.json` のスキーマです。固定されている設定とその出所は `aiand status` で確認できます。サイレントインストールのコマンド、検出規則、終了コード、各設定の内容は [IT 管理者向け配布・管理設定ガイド](docs/it-admin-deploy.ja.md)を参照してください。

## 企業プロキシの内側で使う

CLI、そのインストーラー、CLI が設定する各コーディングエージェントが接続するすべてのホスト(用途と、任意のホストを無効にする方法を含む)、ブラウザサインインのループバックコールバック、プロキシ再起動の動作については、[IT 管理者向けネットワーク・プロキシガイド](docs/it-admin-network.ja.md)を参照してください。同じ一覧を機械可読形式で [`docs/network-egress.json`](docs/network-egress.json) に置いています。AppLocker、App Control for Business、PowerShell の制約付き言語モード、リダイレクトされたプロファイルについては、[管理された Windows PC 向けの IT 管理者ガイド](docs/it-admin-windows.ja.md)を参照してください。

`HTTPS_PROXY` または `HTTP_PROXY` のいずれかが設定されている場合、CLI はそのプロキシ経由でリクエストを送信します。`NO_PROXY` の設定も尊重します。

どちらも設定されていない場合、CLI はシステム設定が指定するプロキシを使用します。Windows のプロキシ設定 (グループポリシーで配布された PAC ファイルや、WPAD による自動検出を含む)、macOS のプロキシ設定、Linux では GNOME の設定です。その他の環境では、`AIAND_PROXY_PAC` に PAC の URL (WPAD を使う場合は `auto`) を設定してください。Windows のサインイン (NTLM または Kerberos) を求めるプロキシには、パスワードを入力することなくサインインします。macOS と Linux では Kerberos チケットを使用します。認証されていない HTTP 経由の WPAD で検出した PAC が指定するプロキシには、自動サインインを行いません。明示的に設定したプロキシと PAC の動作は変わりません。ユーザー名とパスワードを求めるプロキシには、`AIAND_PROXY_USERNAME` と `AIAND_PROXY_PASSWORD` を設定してください。`AIAND_SYSTEM_PROXY=0` を設定すると、この動作は無効になります。このようなネットワークでは、コーディングエージェントを `aiand <agent>` で開くと、その通信も同じ経路を通ります。

CLI は、プロキシの有無にかかわらず、オペレーティングシステムの証明書ストアにインストールされている証明書を信頼します。そのため、企業の証明書で HTTPS を検査するネットワークでも、その証明書が証明書ストアにインストールされていれば利用できます。

企業の証明書がシステムの証明書ストアにない場合は、その証明書を含む PEM ファイルを `NODE_EXTRA_CA_CERTS` に設定してください。

CLI が起動するコーディングエージェントも、同じプロキシ変数を読み取り、このストアを引き継ぎます。各エージェントがどの種類のプロキシに対応しているかは[IT 管理者向けガイド](docs/it-admin-network.ja.md)を、直接起動したときにストアを信頼するエージェントとインストーラーに必要なことは[企業のルート証明書ガイド](docs/it-admin-certificates.ja.md)を参照してください。

Node 22.21 以降が必要です。

## トラブルシューティング

**`Not logged in.`(終了コード 2)。** このプロファイルにサインインがないか、セッションを更新できませんでした。`aiand login` を実行してください(既存のセッションを置き換えるには `--force` を付けます)。スクリプトでは、代わりに `AIAND_API_KEY` を設定してください。

**`The key stored for profile "…" was issued for …; refusing to send it to …`(終了コード 2)。** 保存されたサインインは、それを発行したエンドポイントに対してのみ使えます。`--base-url`、`AIAND_BASE_URL`、`AIAND_AUTH_URL`、`aiand config set` が別の場所を指しています。上書きをやめるか、そのエンドポイント用に専用のプロファイルでサインインしてください: `aiand login --profile staging --base-url <url>`。

**インストール後に `aiand` が見つからない。** インストーラーはそのフォルダーを PATH に追加しますが、すでに開いているターミナルには反映されません。新しいターミナルを開いてください。VS Code では、統合ターミナルが新しい PATH を読み込むように、VS Code を再起動してください。インストーラーが PATH を更新できなかったと表示した場合は、`~/.local/bin`(Windows では `%USERPROFILE%\.local\bin`)を自分で PATH に追加してください。

**`install.ps1` をファイルとして実行したときに、PowerShell がスクリプトの実行が無効だと表示する。** ワンライナーの `irm … | iex` は影響を受けません。`update` や `uninstall` のようにファイルを実行する場合は、[更新とアンインストール](#更新とアンインストール)に示した形式を使ってください: `pwsh -ExecutionPolicy Bypass -File … install.ps1 …`。これはそのプロセスだけに適用されます。グループポリシーで実行ポリシーが設定されている場合は、この形式も拒否されます。代わりに、ダウンロードしたテキストをスクリプトブロックとして実行してください。例: `iex "& { $(irm https://github.com/aiandlabs/aiand-cli/releases/latest/download/install.ps1) } uninstall"`。

**管理された Windows PC で、インストーラーがランチャーを実行できなかったと表示する、または aiand が Windows がプログラムを起動しなかったと表示する。** アプリケーション制御(AppLocker、App Control for Business)が、ユーザープロファイル内のプログラムやスクリプトを拒否しています。インストーラーは、ランチャーなしで aiand を実行するコマンドを表示します。IT 部門が許可すべきものは、[管理された Windows PC 向けの IT 管理者ガイド](docs/it-admin-windows.ja.md)にあります。

**Windows で、`aiand status` が PowerShell は制約付き言語モードで動作していると表示する。** 組織のポリシーにより Windows DPAPI の呼び出しがブロックされているため、aiand は代わりに `%USERPROFILE%\.config\aiand\` 以下の所有者のみが読めるファイルにキーを保存します。サインインやそのほかの機能は問題なく使えます。このファイルを保存時に暗号化するには、`AIAND_SECRET_STORE_MASTER_KEY` を設定してください([API キーの保存場所](#api-キーの保存場所)を参照)。エンドポイントセキュリティが PowerShell をブロックしている場合は、`AIAND_KEY_STORAGE=file` を設定して、aiand が DPAPI を試さないようにしてください。

問題を報告するときは、`aiand --version` と `aiand status` の出力を含めてください。

## 終了コード

| コード | 意味 | コントラクトキー |
| --- | --- | --- |
| `0` | 成功 | `OK` |
| `1` | リクエストまたは使い方のエラー(メッセージに内容が表示されます) | `ERROR` |
| `2` | サインインしていない、またはセッションを更新できなかった | `NOT_SIGNED_IN` |
| `3` | サインインが拒否された、またはコードの有効期限が切れた | `LOGIN_DENIED` |
| `70` | aiand のバグ。スタックトレースが表示されるので、報告してください | `BUG` |
| `127` | 不明なコマンド、またはエージェントがインストールされていない | `NOT_FOUND` |
| `130` | 中断された(Ctrl-C) | `INTERRUPTED` |
| `143` | 終了させられた(SIGTERM) | `SIGTERM` |

上記のコードとキーのペアは 2.0 まで安定しています。新しいペアは追加されることがありますが、記載済みのペアの削除、または登録済みのコードやキーの変更には、新しいメジャーバージョンが必要です。記載されていない aiand 管理のコードとキーは、引き続き実験的です。

エージェントを直接開く場合と `aiand run-agent <agent>` では、起動したエージェントの終了ステータスを伝播します。エージェントが数値の終了ステータスを返した場合、その値を変更せずに返します(例えば、`42` は `42` のままです)。エージェントがシグナルで終了した場合、終了ステータスは `128 + シグナル番号` になります(例えば、SIGHUP のシグナル番号が 1 のプラットフォームでは `129` です)。シグナル番号はプラットフォームによって異なるため、表に記載された `130` と `143` 以外の値になることがあります。

プロキシ再起動の経路も同様に、内側の CLI の数値の終了ステータスを変更せずに返すか、シグナルによる終了を `128 + シグナル番号` に変換します。`42` や `129` などの値は、サードパーティのエージェントまたは内側のプロセスから伝播した終了ステータスであり、aiand 管理のコードとキーのペアではなく、上記の安定した表への追加でもありません。ランチャーの SIGINT の動作は状況によって異なるため、中断されたすべてのフローが `130` で終了するわけではありません。

必須のキープロンプトへの入力が空または空白だけの場合、および非 TTY 入力がキーを受け取る前に終了した場合は、`Input required.` を表示して終了コード `1` で終了します。プロンプトでキーを入力するか、スクリプトや CI では `AIAND_API_KEY` を設定してください。

`aiand status` は、サインインしていれば、キーの確認のために ai& へ接続できなくても終了コード `0` を返します(`--json` では `reachable: false`)。終了コード `1` を返すのは、サインアウトしている場合だけです。これにより、これを判定に使っているスクリプトは、障害中も動き続けます。

## コントリビューションとセキュリティ

ソースからのビルド、テスト、リリース: [CONTRIBUTING.md](CONTRIBUTING.md)(英語)
サポートポリシーと互換性の約束: [SUPPORT.ja.md](SUPPORT.ja.md)([English](SUPPORT.md))
ガバナンスとリリース承認: [GOVERNANCE.ja.md](GOVERNANCE.ja.md)([English](GOVERNANCE.md))
脆弱性は非公開で報告してください: [SECURITY.md](SECURITY.md)(英語)
aiand-cli の開発に協力してくれた方々: [THANKS.md](THANKS.md)

## ライセンス

Apache-2.0
