# IT 管理者向け配布・管理設定ガイド

[English](it-admin-deploy.md) | **日本語**

このガイドは、管理対象のマシンに `aiand` CLI を配布し、設定を一元管理する IT
チーム向けです。リリースのパッケージ（Windows 用の MSI と MSIX、macOS 用の pkg、
winget マニフェスト）と、管理設定のテンプレート（グループポリシーの ADMX/ADML、
Intune、macOS 構成プロファイル、Jamf Pro、Linux）を扱います。CLI の通信については
[IT 管理者向けネットワーク・プロキシガイド](it-admin-network.ja.md)を参照してください。

## リリースに含まれるファイル

[GitHub Releases](https://github.com/aiandlabs/aiand-cli/releases) の各リリースには
次のファイルが含まれ、それぞれの sha256 がリリースの `SHA256SUMS` に記載されています。

| ファイル | 用途 | インストール先 |
| --- | --- | --- |
| `aiand-<version>-win32-x64.msi`、`aiand-<version>-win32-arm64.msi` | Intune（Win32 アプリまたは基幹業務アプリ）、Configuration Manager、グループポリシーのソフトウェアインストール、`msiexec` | `%ProgramFiles%\aiand\aiand.exe`（マシンの `PATH` に追加） |
| `aiand-<version>-win32-x64.msix`、`aiand-<version>-win32-arm64.msix` | Intune の基幹業務アプリ、`Add-AppxProvisionedPackage` | パッケージストア。`aiand` コマンドはアプリ実行エイリアス経由 |
| `aiand-<version>-darwin.pkg` | Jamf Pro、Intune、その他の MDM、`installer` | `/usr/local/aiand/bin/aiand`（Apple シリコンと Intel を 1 ファイルで対応） |
| `aiand-policy-templates-<version>.zip` | グループポリシー、Intune、Jamf Pro、その他の MDM、Linux の構成管理 | 後述のテンプレートとこのガイド |
| `aiand-winget-<version>.zip` | 社内の winget ソース、または `winget install --manifest` | MSI 用の winget マニフェスト |

どのパッケージにも同じビルド済みの `aiand` 実行ファイルが入っており、Node.js は
不要です。実行にユーザーの管理者権限は要りません。

### ダウンロードの確認

```powershell
(Get-FileHash .\aiand-<version>-win32-x64.msi -Algorithm SHA256).Hash
```

```bash
shasum -a 256 aiand-<version>-darwin.pkg
```

結果を、同じリリースの `SHA256SUMS` にあるそのファイルの行と比べてください。

### 署名

パッケージにはまだコード署名がありません。署名付きパッケージは今後提供します。
それまでは次の点に注意してください。

- ダウンロードした MSI をユーザーが開くと、Windows SmartScreen が警告を出す場合が
  あります。`msiexec`、Intune、Configuration Manager によるサイレントインストールには
  影響しません。
- App Control for Business（WDAC）は、署名のないファイルをハッシュ規則でのみ
  許可します。リリースごとに `aiand.exe` のハッシュ規則を追加してください。
  AppLocker の既定の規則は `%ProgramFiles%` 以下をすべて許可するため、ユーザー単位の
  インストールが拒否される環境でも MSI でのインストールなら実行できます。
- 署名のない MSIX は、`Add-AppxPackage -AllowUnsigned`（Windows 11 24H2、
  Windows Server 2025 以降）でのみインストールできます。または、自組織の証明書で
  署名してから使います（後述）。それ以外の環境では MSI を使ってください。
- 署名済みパッケージを必須とする macOS の MDM アプリ種別には、現時点では pkg を
  登録できません。Jamf Pro のポリシーや MDM のスクリプトから実行する
  `sudo installer -pkg` ならインストールできます。

配布前に自組織の証明書で署名する場合は、MSI に `signtool sign /fd SHA256 ...` で
署名します。MSIX の発行元は証明書のサブジェクトと一致している必要があるため、
`AIAND_MSIX_PUBLISHER` を設定して作り直してから（`scripts/build-packages.mjs` を
参照）署名してください。

## Windows: MSI

### インストール

```powershell
msiexec /i aiand-<version>-win32-x64.msi /qn /norestart /l*v "%TEMP%\aiand-install.log"
```

MSI はマシン全体にインストールされ、管理者権限が必要です（Intune、
Configuration Manager、グループポリシーは SYSTEM として実行します）。
パブリックプロパティ:

| プロパティ | 既定値 | 意味 |
| --- | --- | --- |
| `INSTALLFOLDER` | `%ProgramFiles%\aiand\` | `aiand.exe` の配置先。アップグレード時も維持されます。 |
| `ADDTOPATH` | `1` | `1` はフォルダーをマシンの `PATH` の末尾に追加します。`0` は `PATH` を変更しません。アップグレード時も維持されます。 |

```powershell
msiexec /i aiand-<version>-win32-x64.msi /qn INSTALLFOLDER="D:\Tools\aiand" ADDTOPATH=0
```

新しい MSI はインストール済みのものをその場でアップグレードします。新しいバージョンが
インストールされているときに古い MSI をインストールすることはできません。

### 検出規則

Intune（Win32 アプリ）や Configuration Manager では、次のどちらかを使います。

- **レジストリ**: `HKEY_LOCAL_MACHINE\SOFTWARE\aiand\cli` の値 `Version`
  （`REG_SZ`）がパッケージのバージョン（例: `1.0.0`）と等しい、またはそれ以上。
- **MSI の製品コード**: Intune の基幹業務アプリでは製品コードが自動で検出されます。
  製品コードはバージョンごとに変わりますが、アップグレードコードは変わりません
  （x64 は `{6F1C3B8E-2D4A-4F59-8C77-0A9E5B3D2C10}`、arm64 は
  `{B2E5A6D1-6E6B-4C7E-9F0C-3E5D2A8C41A2}`）。

`aiand.exe` のファイルバージョンでは検出しないでください。これは内部の Node.js
ランタイムのバージョンで、CLI のバージョンではありません。

### アンインストール

```powershell
msiexec /x aiand-<version>-win32-x64.msi /qn /norestart
```

または［設定］>［アプリ］、もしくは製品コードで削除します。アンインストールすると
プログラムと `PATH` のエントリが削除されます。ユーザーのサインイン情報と設定は
削除されません。削除する場合は、先に各ユーザーで `aiand logout --all` を実行して
ください。

### 終了コード

`msiexec` は Windows インストーラーの標準のコードを返します。

| コード | 意味 |
| --- | --- |
| `0` | 成功。 |
| `3010` | 成功。完了には再起動が必要です（このパッケージでは想定していません）。 |
| `1641` | 成功。再起動を開始しました。 |
| `1602` | ユーザーが取り消しました。 |
| `1603` | インストール中の致命的なエラー。新しいバージョンの上に古いバージョンをインストールしようとした場合も含みます。理由は `/l*v` のログに出ます。 |
| `1618` | 別のインストールが進行中です。後でやり直してください。 |
| `1619` | パッケージを開けません（パスの誤り、またはダウンロードが完了していない）。 |
| `1625` | システムのポリシーでインストールが禁止されています。 |
| `1638` | この製品の別のバージョンが既にインストールされています。 |

## Windows: MSIX

MSIX は、アプリを MSIX で配布している環境向けです。中身は同じ実行ファイルで、
次の点が異なります。

- `aiand` コマンドは `%LOCALAPPDATA%\Microsoft\WindowsApps` のアプリ実行エイリアスから
  使えます。このフォルダーは既定で各ユーザーの `PATH` に含まれています。
- ユーザー単位でインストールされます。マシンのすべてのユーザーに展開するには:

  ```powershell
  Add-AppxProvisionedPackage -Online -PackagePath .\aiand-<version>-win32-x64.msix -SkipLicense
  ```

- ファイルとレジストリへの書き込みは仮想化されないため、CLI が書き込むコーディング
  エージェントの設定は、エージェントが読む設定と同じものです。
- 最小要件は Windows 10 1809 です。Windows 10 LTSC 2019 以前や、署名のない MSIX を
  インストールできない環境では MSI を使ってください。
- 検出: パッケージ名 `aiand.cli`。アンインストールは
  `Get-AppxPackage aiand.cli | Remove-AppxPackage`、または Intune から行います。

## Windows: winget

`aiand-winget-<version>.zip` には、リリースの MSI を指すマニフェスト（`aiand.cli`）が
入っています。社内の winget REST ソースに追加するか、ローカルのマニフェストを
許可している環境（管理者の設定 `winget settings --enable LocalManifestFiles`）では
zip を展開したフォルダーから直接インストールします。

```powershell
winget install --manifest .\aiand-winget-<version>
```

## macOS: pkg

### インストール

```bash
sudo installer -pkg aiand-<version>-darwin.pkg -target /
```

Jamf Pro のポリシーや、パッケージをインストールする MDM も同じコマンドを実行します。
pkg には Apple シリコンと Intel の両方に対応した実行ファイルが 1 つ入っており、
macOS 11 以降が必要です。インストールされるもの:

| パス | 内容 |
| --- | --- |
| `/usr/local/aiand/bin/aiand` | CLI |
| `/etc/paths.d/aiand` | ログインシェルの `PATH` に `/usr/local/aiand/bin` を追加 |
| `/usr/local/bin/aiand` | CLI へのリンク（そこに何もない場合だけ作成） |
| `/usr/local/aiand/uninstall.sh` | 上記をすべて削除するスクリプト |

`installer` は成功すると `0`、失敗すると `1` で終了します。理由は
`/var/log/install.log` に出ます。

### 検出

`pkgutil --pkg-info com.aiand.cli` がインストール済みのバージョンを表示します。
Jamf Pro のインベントリにはレシート `com.aiand.cli` が表示され、スマートグループの
条件に使えます。

### アンインストール

```bash
sudo /usr/local/aiand/uninstall.sh
```

ユーザーのサインイン情報と設定は削除されません。削除する場合は、先に各ユーザーで
`aiand logout --all` を実行してください。

## パッケージでインストールした CLI の更新

MSI、MSIX、pkg でインストールした CLI は、自分では更新を案内しません。実行ファイルの
隣に `aiand-package.json` というファイルがあり、これがあると CLI は更新の通知を
表示せず、ユーザー単位のインストーラーへ誘導することもありません。新しいバージョンは、
新しいパッケージを配布して展開してください。

## 管理設定

管理設定は、管理者だけが書き込める場所に置きます。CLI は実行のたびにこれを読み、
ユーザー自身の設定より優先します。`aiand status` は、固定されている設定とその出所を
一覧表示します。

```text
Managed policy
SETTING        LOCKED BY
allowedAgents  HKLM\Software\Policies\aiand\cli
```

`aiand status --json` では同じ内容が `locks` に出ます。

### 設定項目

| 設定 | Windows の値 | macOS と Linux の型 | 内容 |
| --- | --- | --- | --- |
| `baseUrl` | `REG_SZ` | 文字列 | サインインと API 呼び出しに使う ai& API のエンドポイント（例: `https://api.aiand.com`）。https を使い、`/v1` は付けません。 |
| `allowedModels` | `REG_MULTI_SZ` | 文字列の配列 | `aiand <agent> on` がコーディングエージェントの設定に書き込めるモデル ID。空のリストではどのモデルも選べません。 |
| `allowedAgents` | `REG_MULTI_SZ` | 文字列の配列 | 設定できるコーディングエージェント（`aiand <agent> on`、`aiand init`、エージェントを開く操作）: `opencode`、`claude`、`codex`、`pi`、`omp`、`copilot`、`copilot-app`、`hermes`、`jouzu`、`sakana`（セッション単位）。空のリストではどのエージェントも設定できず、同期時に残っている設定済み配線をすべてオフにします。ID を削除した場合も、次の `aiand sync` でそのエージェントの配線をオフにします。明示的なオフ操作と `aiand status` は引き続き使えます。 |
| `telemetry` | `REG_DWORD` の `0` または `1` | 真偽値 | 直接実行する CLI には、独立した自動テレメトリレポーターやテレメトリ送信先はありません。管理ポリシーの `telemetry` が未設定または `true` の場合、`aiand run` と `aiand chat` はオプションの `X-Aiand-Metrics: true` 推論リクエストメタデータを送信します。管理ポリシーの `telemetry: false` はそのヘッダーを省略しますが、`aiand run` と `aiand chat` の推論、および明示的な `aiand usage` の読み取りはブロックしません。管理ポリシーの `telemetry: false` はまた、OpenCode のランチャーセッション(`aiand run-agent opencode`)と、配線済みのエージェントをそのまま開く操作(`aiand opencode`)では、検出を有効にする設定を継承している場合でも `OPENCODE_DISABLE_MODELS_FETCH=1` を設定します。Oh My Pi では、管理ポリシーの `telemetry: false` により、`aiand omp on` と、配線済みのエージェントをそのまま開く操作(`aiand omp`)が `startup.checkUpdate: false` と、次のちょうど 6 つの aiand 管理の追加項目を含む `disabledProviders` リストを永続化します: `alibaba-coding-plan`, `charm-hyper`, `commandcode`, `kilo`, `venice`, `zenmux`。Oh My Pi のランチャーオーバーレイでは、ポリシーの値にかかわらず、これらの制御が維持されます。`aiand omp off` は aiand 所有の追加だけを削除します。これらは対象を限定した抑制であり、エージェント自身のすべての接続を一律にブロックするものではありません。Codex アダプターによる無条件の Statsig/OTEL シャットダウン(`statsig_gates = false` と `metrics_exporter = "none"`)と、Copilot ランチャーの `COPILOT_OFFLINE=true` による保護は、管理ポリシーの `telemetry` が未設定、`true`、`false` のいずれの場合も引き続き有効です。 |
| `selfUpdate` | `REG_DWORD` の `0` または `1` | 真偽値 | `0`／`false` で更新の通知をオフにします。新しいバージョンは IT が配布します。 |
| `requireClaudeSandbox` | `REG_DWORD` の `0` または `1` | 真偽値 | `1`／`true` の場合、Claude Code のセッション起動（`aiand claude` および `aiand run-agent claude`）で `--no-sandbox` と `--allow-project-hooks`（プロジェクトフックは Bash サンドボックス外で実行されます）を起動前に拒否してポリシーの出所を表示し、ユーザーの Claude Code 設定で `"0"` が指定されていても `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` を有効のままにします。さらに、後述のとおり継承環境変数をフィルタリングします。`0`／`false` または未設定では両フラグおよびユーザー設定の `"0"` を許可し、継承環境変数はフィルタリングしません。これらのフラグを使わない起動はブロックしません（サンドボックス非対応のホストを含む）。ほかのエージェントには適用されず、`aiand claude on` 後の通常の `claude` 起動に aiand のサンドボックスを追加するものでもありません。 |
| `downloadMirror` | `REG_SZ` | 文字列 | `install.sh` と `install.ps1` がリリースファイルをダウンロードする `https://` のベース URL（例: `https://artifactory.example.com/artifactory/github-aiand-cli/releases`）。認証情報・クエリ・フラグメントは使えません。 |
| `proxyPac` | `REG_SZ` | 文字列 | すべてのリクエストの経路を決める PAC ファイルの URL（例: https://proxy.example.com/proxy.pac）、または WPAD を使う `auto`。`HTTPS_PROXY` または `HTTP_PROXY` が設定されている間は無視されます。 |
| `verbosity` | `REG_SZ` | 文字列 | モデルポリシー通知、`aiand status`、`aiand sync` の既定の詳細度（`quiet`、`normal`、`verbose`）。`--verbose`／`--quiet` フラグと `AIAND_VERBOSITY` で上書きできます。 |
| `language` | `REG_SZ` | 文字列 | CLI の既定の表示言語（`en` または `ja`）。コマンド名、フラグ、終了コード、`--json` キーは英語のまま固定されます。`--lang` フラグと `AIAND_LANG` で上書きできます。 |

#### Claude Code が継承する環境変数のフィルタリング

`requireClaudeSandbox: true` の場合、`aiand claude` と
`aiand run-agent claude`（`claude-code` エイリアスを含む）による 1 セッションの
Claude Code 起動では、運用上必要な許可リストの環境変数だけを継承します。aiand が
アダプターのセッション起動値を適用する前にフィルタリングするため、一時的な
Claude Code 設定による所定のルーティングと認証は維持され、`CLAUDE_CONFIG_DIR`
によってランチャーと子プロセスが同じ設定を参照します。POSIX では名前を完全一致で
照合し、Windows では大文字小文字を区別しません。文字列値を持つ項目だけをコピーします。

共通の許可リストは次のとおりです。

```text
PATH HOME USER LOGNAME SHELL LANG LC_ALL LC_MESSAGES TERM COLORTERM NO_COLOR
TMPDIR TEMP TMP TZ CLAUDE_CONFIG_DIR
HTTPS_PROXY https_proxy HTTP_PROXY http_proxy ALL_PROXY all_proxy
NO_PROXY no_proxy NODE_USE_ENV_PROXY NODE_USE_SYSTEM_CA NODE_EXTRA_CA_CERTS
AIAND_SYSTEM_CA
```

管理対象のセッションでは、次の条件を満たす設定も引き継ぎます。

- `EDITOR`、`VISUAL`、`PAGER` には `code --wait`、`vim`、`less -R` などの一般的なコマンドを指定できます。シェル式と相対パスは除外します。POSIX では `/bin`、`/usr/bin`、`/usr/local/bin` 内の実行ファイルも指定できます。
- `XDG_CONFIG_HOME`、`XDG_DATA_HOME`、`XDG_CACHE_HOME` には絶対パスを指定します。これらのディレクトリと `PATH` のツールディレクトリは、プロジェクトと Git 作業ツリーの外に置きます。存在しないツールディレクトリと、POSIX で全ユーザーが書き込めるディレクトリは除外します。管理者は信頼できる `HOME` と `PATH` を設定してください。
- POSIX では `SSL_CERT_FILE` と `SSL_CERT_DIR` に、`/etc/ssl`、`/etc/pki`、`/usr/share/ca-certificates`、`/usr/local/share/ca-certificates` 配下のシステムパスをそれぞれ 1 つ指定できます。

Windows では、さらに次の変数を許可します。

```text
USERPROFILE HOMEDRIVE HOMEPATH COMSPEC PATHEXT APPDATA LOCALAPPDATA PROGRAMDATA
SystemRoot SystemDrive WINDIR OS PROCESSOR_ARCHITECTURE
NoDefaultCurrentDirectoryInExePath
```

これは、対象となる 1 セッションの起動における継承環境変数のフィルタリングであり、
隔離されたホームを提供するものでも、ホスト全体のファイルシステムまたは
ネットワークの境界を設けるものでもありません。子孫プロセスは新しい環境変数を作成でき、
既存のサンドボックスで許可されている範囲では、絶対パスを指定してデータを読み取ることも
できます。ほかのエージェント、配線済みのエージェントをそのまま開く操作、
`aiand claude on` による永続的な配線、およびこの設定が未設定または false の起動は
変更されません。

値がない設定は管理されません。文字列は空にできず、前後に空白を入れることもできません。

`aiand status` は、上の設定を指定した時点で固定済みとして表示します。CLI は
10 個すべての設定を適用し、`install.sh` と `install.ps1` も同じ管理者所有の
場所から `downloadMirror` を直接読み込みます。

### 新しいエージェントを追加する前に CLI を更新する

すべての対象端末が `sakana` に対応してから、`allowedAgents` に追加してください。
未対応の ID が 1 つでもあると、古い CLI はリスト全体を拒否し、すべてのエージェントの
設定と起動をブロックします。このため、サンプルのプロファイルは従来のリストを使っています。

### `allowedAgents` からエージェントを削除する

`allowedAgents` からエージェント ID を削除すると、新規設定が拒否されるだけでなく、次の `aiand sync` で既存の ai& 配線も解除されます。同期は、ピッカーの削除やモデル調整より先に、許可されなくなった設定済みエージェントを自動的にオフにします。`--yes`、対話確認、代替モデルは不要です。空のリストでは、設定済みの全エージェントが対象です。解除は所有権を認識した減算方式で、明示的な `aiand <agent> off` と同じ処理を呼び出します。スナップショットを復元するのではなく、無関係なユーザー所有設定を残します。

`aiand sync --check` と `aiand sync --dry-run` は、このライフサイクルでは読み取り専用で、`would-turn-off` の操作をプレビューします。チェックは許可されない配線があるため非ゼロ終了し、ドライランはゼロ終了で `compliant: false` を報告します。実際の同期で解除に成功すると `turned-off` を報告します。エージェントが解除を拒否または失敗した場合は、エージェントごとのエラーを表示し、ほかのエージェントの処理を継続して、実際の同期は `compliant: false` で非ゼロ終了します。`--force` はエージェントの通常の終了ガードへ渡され、アプリの終了ガードだけを回避できます。`--force` なしでガードが拒否した場合は何も書き込みません。

明示的な `aiand <agent> off` と `aiand <agent> status` は、エージェント削除後やリストが空になった後を含め、どのエージェント許可リストでも引き続き利用できます。

### 誤ったポリシーでは CLI は動作しません

CLI が読めないポリシーや、不明な設定、型の違う値、空の項目を含むポリシーがあると、
すべてのコマンドが停止し、ポリシーの場所と設定名を示すメッセージを表示します。例:

```text
Managed policy "HKLM\Software\Policies\aiand\cli" has an invalid "allowedAgents" setting.
```

CLI が理解できないポリシーを無視することはありません。ポリシーを修正すれば、
次のコマンドから動作します。

### 読み込む場所

| OS | 場所 | 優先順位 |
| --- | --- | --- |
| Windows | `HKLM\Software\Policies\aiand\cli`、次に `HKCU\Software\Policies\aiand\cli` | 設定ごとに、マシンがユーザーより優先されます。 |
| macOS | ユーザー: `/Library/Managed Preferences/<username>/com.aiand.cli.plist`。デバイス: `/Library/Managed Preferences/com.aiand.cli.plist`（ドメイン `com.aiand.cli`） | 設定ごとに、デバイスがユーザーより優先されます。どちらのファイルも root が所有する通常のファイルである必要があります。 |
| Linux | `/etc/aiand/policy.json` | root が所有する通常のファイルである必要があります。 |

macOS のユーザーパスの `<username>` は、環境変数やホームディレクトリ名ではなく、
有効な OS アカウントのユーザー名に置き換わります。CLI はユーザー plist、デバイス
plist の順に読み込みます。同じ設定が両方にある場合は、明示的な `false` や空の
リストを含めてデバイスの値と出所パスが優先されます。片方のファイルにだけある設定は
そのファイルのパスを出所として残るため、`aiand status` と `locks` には各ロックの
元になった正確な plist が表示されます。

### グループポリシー

1. `aiand-policy-templates-<version>.zip` から `windows/aiand.admx`、
   `windows/en-US/aiand.adml`、`windows/ja-JP/aiand.adml` を、言語フォルダーごと
   セントラルストア `\\<domain>\SYSVOL\<domain>\Policies\PolicyDefinitions\` に
   コピーします。1 台のマシンだけで使う場合は `%SystemRoot%\PolicyDefinitions\` に
   コピーします。
2. グループポリシー管理エディターで、［コンピューターの構成］（または
   ［ユーザーの構成］）>［ポリシー］>［管理用テンプレート］>［ai&］>［ai& CLI］を
   開きます。
3. 各ポリシーを設定します。リストは 1 行に 1 項目で、空行は入れません。

### Intune（Windows）

どちらの方法でも、書き込まれるレジストリ値は同じです。

**インポートした管理用テンプレート**: Intune 管理センターの［デバイス］>［構成］>
［ADMX のインポート］で、`aiand.admx` と `en-US/aiand.adml` をアップロードします。
次に［テンプレート］>［インポートされた管理用テンプレート］からプロファイルを作成し、
［ai& CLI］のポリシーを設定します。

**カスタムプロファイル（OMA-URI）**: `windows/intune-custom-profile.json` は
Microsoft Graph の `windows10CustomConfiguration` です。ADMX を取り込み、すべての
ポリシーを設定します。先に値を編集し（管理しない設定は削除します）、Microsoft Graph
PowerShell で作成します。

```powershell
Connect-MgGraph -Scopes DeviceManagementConfiguration.ReadWrite.All
Invoke-MgGraphRequest -Method POST `
  -Uri https://graph.microsoft.com/beta/deviceManagement/deviceConfigurations `
  -Body (Get-Content .\windows\intune-custom-profile.json -Raw) -ContentType application/json
```

各ポリシーの OMA-URI は
`./Device/Vendor/MSFT/Policy/Config/aiand~Policy~aiand~aiandCli/<setting>`
（ユーザースコープは `./User/...`）です。値は、`telemetry`、`selfUpdate`、`requireClaudeSandbox` では
`<enabled/>` または `<disabled/>`、それ以外では
`<enabled/><data id="<setting>" value="..."/>` です。リストの項目は `&#xF000;` で
区切ります。

### Configuration Manager とスクリプト

できるだけグループポリシーか Intune で設定を配布してください。それ以外の場合は、
Configuration Manager の構成項目や、管理者として実行する任意のスクリプトで値を直接
書き込めます。

```powershell
reg add HKLM\Software\Policies\aiand\cli /v allowedAgents /t REG_MULTI_SZ /d "claude\0opencode" /f
reg add HKLM\Software\Policies\aiand\cli /v telemetry /t REG_DWORD /d 0 /f
reg add HKLM\Software\Policies\aiand\cli /v verbosity /t REG_SZ /d "normal" /f
reg add HKLM\Software\Policies\aiand\cli /v language /t REG_SZ /d "en" /f
```

### macOS: 構成プロファイル

`macos/com.aiand.cli.mobileconfig` は、`com.aiand.cli` ドメイン用のペイロードを持つ
デバイススコープのプロファイルです。先に編集してください。管理しないキーは削除し、
サンプルのモデル ID は置き換えます。そのうえで:

- **Jamf Pro**: ［コンピューター］>［構成プロファイル］でアップロードします。または
  ［Application & Custom Settings］で［Custom Schema］を選び、ドメイン
  `com.aiand.cli` とスキーマ `macos/com.aiand.cli.jamf.json` でプロファイルを作成します。
- **Intune**: ［デバイス］>［macOS］>［構成］>［テンプレート］>［カスタム］で、
  展開チャネルを［デバイスチャネル］にして `.mobileconfig` を指定します。または
  ［基本設定ファイル］のプロファイルで `macos/com.aiand.cli.plist` を使います。
- **その他の MDM**: `com.aiand.cli` ドメインのカスタムプロファイルまたはカスタム設定の
  ペイロードを、デバイス（コンピューター）レベルで配布します。

ユーザースコープの管理設定を配布する場合も、同じ `com.aiand.cli` ドメインを上記の
ユーザー plist に書き込みます。同梱の `.mobileconfig` は従来どおり既存のデバイス
plist を対象とするデバイススコープのプロファイルであり、ユーザースコープの
mobileconfig は追加されていません。

### Linux

root として `/etc/aiand/policy.json` をモード `0644` で作成し、JSON オブジェクトを
1 つ書きます。

```json
{
  "baseUrl": "https://api.aiand.com",
  "allowedAgents": ["claude", "opencode"],
  "telemetry": false,
  "verbosity": "normal",
  "language": "en"
}
```

`linux/policy.schema.json` はその JSON Schema です。構成管理で配布前にファイルを
検証するのに使えます。
