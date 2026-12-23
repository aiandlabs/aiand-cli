# コマンドと出力

[English](commands.md) | **日本語**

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
| `aiand restore <agent> --force` | エージェントの設定を aiand の導入前の状態に戻す(GitHub Copilot アプリは対象外。`aiand copilot-app off` を使用) |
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
