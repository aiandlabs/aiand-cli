# aiand の設定

[English](configuration.md) | **日本語**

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
| `AIAND_LANG` | 表示言語の上書き（`en` または `ja`）。詳細は [language.ja.md](language.ja.md) を参照 |
| `AIAND_VERBOSITY` | ポリシー・ドリフト通知の詳細度（`quiet`、`normal`、`verbose`）。詳細は [models-and-policy.ja.md](models-and-policy.ja.md) を参照 |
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

## 企業プロキシの内側で使う

CLI、そのインストーラー、CLI が設定する各コーディングエージェントが接続するすべてのホスト(用途と、任意のホストを無効にする方法を含む)、ブラウザサインインのループバックコールバック、プロキシ再起動の動作については、[IT 管理者向けネットワーク・プロキシガイド](it-admin-network.ja.md)を参照してください。同じ一覧を機械可読形式で [`docs/network-egress.json`](network-egress.json) に置いています。AppLocker、App Control for Business、PowerShell の制約付き言語モード、リダイレクトされたプロファイルについては、[管理された Windows PC 向けの IT 管理者ガイド](it-admin-windows.ja.md)を参照してください。

`HTTPS_PROXY` または `HTTP_PROXY` のいずれかが設定されている場合、CLI はそのプロキシ経由でリクエストを送信します。`NO_PROXY` の設定も尊重します。

どちらも設定されていない場合、CLI はシステム設定が指定するプロキシを使用します。Windows のプロキシ設定 (グループポリシーで配布された PAC ファイルや、WPAD による自動検出を含む)、macOS のプロキシ設定、Linux では GNOME の設定です。その他の環境では、`AIAND_PROXY_PAC` に PAC の URL (WPAD を使う場合は `auto`) を設定してください。Windows のサインイン (NTLM または Kerberos) を求めるプロキシには、パスワードを入力することなくサインインします。macOS と Linux では Kerberos チケットを使用します。認証されていない HTTP 経由の WPAD で検出した PAC が指定するプロキシには、自動サインインを行いません。明示的に設定したプロキシと PAC の動作は変わりません。ユーザー名とパスワードを求めるプロキシには、`AIAND_PROXY_USERNAME` と `AIAND_PROXY_PASSWORD` を設定してください。`AIAND_SYSTEM_PROXY=0` を設定すると、この動作は無効になります。このようなネットワークでは、コーディングエージェントを `aiand <agent>` で開くと、その通信も同じ経路を通ります。

CLI は、プロキシの有無にかかわらず、オペレーティングシステムの証明書ストアにインストールされている証明書を信頼します。そのため、企業の証明書で HTTPS を検査するネットワークでも、その証明書が証明書ストアにインストールされていれば利用できます。

企業の証明書がシステムの証明書ストアにない場合は、その証明書を含む PEM ファイルを `NODE_EXTRA_CA_CERTS` に設定してください。

CLI が起動するコーディングエージェントも、同じプロキシ変数を読み取り、このストアを引き継ぎます。各エージェントがどの種類のプロキシに対応しているかは[IT 管理者向けガイド](it-admin-network.ja.md)を、直接起動したときにストアを信頼するエージェントとインストーラーに必要なことは[企業のルート証明書ガイド](it-admin-certificates.ja.md)を参照してください。

Node 22.21 以降が必要です。
