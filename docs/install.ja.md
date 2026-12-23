# インストール、更新、アンインストール

[English](install.md) | **日本語**

## インストール

ワンライナーのコマンドは [README](../README.ja.md#1-インストール) にあります。ビルド済みバイナリのインストーラーでは Node.js は不要です。npm でインストールする場合は Node.js 22.21 以降が必要です。インストール後に `aiand` が見つからない場合は、新しいターミナルを開いてください。

インストーラーは PowerShell 7 でも Windows PowerShell 5.1 でも動作します。

管理者権限は不要です。GitHub や npm に接続できない環境では、社内の npm レジストリとダウンロードミラーを経由して、またはファイル共有に置いたオフラインバンドルからインストールできます。[IT 管理者向けインストールガイド](it-admin-install.ja.md)を参照してください。

## 更新とアンインストール

インストーラーは、CLI を `~/.aiand/cli` に、ランチャーを `~/.local/bin` に置きます。そのフォルダーを PATH に追加します。zsh は `~/.zshrc`、macOS の bash は `~/.bash_profile`、Linux の bash は `~/.bashrc` に、Windows ではユーザーの PATH に追加します。fish と nushell では、実行するコマンドが表示されます。この変更を行いたくない場合は `AIAND_NO_MODIFY_PATH=1` を設定してください。インストーラーの再実行や `update` は `~/.config/aiand` に触れないため、エージェントの接続はそのまま残ります。

> **PowerShell 7。** このページの PowerShell コマンドは PowerShell 7(`pwsh`)向けです。Windows PowerShell 5.1 にはセキュリティ修正しか提供されないため、Microsoft は PowerShell 7 のインストールを推奨しています。[Windows への PowerShell のインストール](https://learn.microsoft.com/ja-jp/powershell/scripting/install/install-powershell-on-windows)を参照してください(Windows PowerShell 5.1 も起動のたびに同じリンクである <https://aka.ms/PSWindows> を表示します)。これは、コマンドを入力するシェルについての話です。インストーラーは引き続き Windows PowerShell 5.1 で動作するため、ワンライナーの `irm … | iex` はどちらのシェルでも使えます。また、aiand 自身は DPAPI を利用するために、Windows に付属の Windows PowerShell 5.1 を使います。

**更新。** 新しいバージョンが出ると、ターミナルでお知らせが表示されます(表示しない場合は `AIAND_UPDATE_CHECK=0` を設定してください)。npm でインストールした場合は `npm install -g @aiand/cli@latest` を実行します。インストーラーを使った場合は次のとおりです。

```bash
bash ~/.aiand/cli/install.sh update
```

```powershell
pwsh -ExecutionPolicy Bypass -File "$env:USERPROFILE\.aiand\cli\install.ps1" update
```

`-ExecutionPolicy Bypass` はその PowerShell プロセスだけに適用されるため、Windows の既定のポリシーを変更せずに実行できます。

**main のビルド。** CI を通過した `main` へのマージは、すべて npm に `@aiand/cli@next` として公開されます。インストールするには、インストーラーに `--channel next`(PowerShell では `-Channel next`)を付けるか、`npm install -g @aiand/cli@next` を実行します。next のビルドをインストールすると、更新しても next のままです。`--channel stable` でリリースに戻ります。[リリースチャネル](release-channels.ja.md)を参照してください。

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

npm でインストールした場合は、代わりに `aiand logout --all && npm uninstall -g @aiand/cli` を実行します。`logout --all` は同じサインアウト処理を行い、設定ディレクトリも削除します。何かが残った場合は一覧を表示し、CLI は削除されないため、もう一度実行できます。

<details>
<summary>インストーラーがインストール内容を検証する方法</summary>

インストーラーは、常に最新のリリースをインストールし、main ブランチはインストールしません。npm から `@aiand/cli` の tarball をダウンロードし、npm の sha512 と GitHub のリリースに添付された `SHA256SUMS` の両方に一致した場合にだけインストールします。`AIAND_VERSION=x.y.z` でリリースを指定できます。現在のバージョンより古いものをインストールできるのは、この方法だけです。指定しない場合、インストーラーは古いバージョンへの変更を拒否します。`SHA256SUMS` 付きで公開された最初のリリースである 0.8.0 より古いものはインストールできません。到達できるリリースがない場合(または GitHub がダウンロードを制限した場合)は、何も変更せずに停止します。

`--channel next` を付けると、インストーラーは npm が `next` と呼ぶビルドをインストールします。GitHub の `next` プレリリースから `SHA256SUMS` を読み、tarball はリリースと同じく、それと npm の sha512 の両方に一致する必要があります。

この検証の対象は tarball であり、スクリプトではありません。ワンライナーは、最新の GitHub リリースからインストーラースクリプトを取得し、何かが検証される前に実行します。そのため、この最初のステップでは GitHub を信頼することになります。スクリプトは main ブランチではなくリリースのアセットから取得されるので、main への push で動作が変わることはありません。この最初のステップで GitHub を信頼したくない場合は、npm だけを信頼する `npm install -g @aiand/cli` を使ってください。ワンライナーが 404 を返す場合は、インストーラーを含むリリースがまだありません。その間は npm のコマンドを使ってください。

`update` は、以前の検証済みリリースに含まれていたインストーラーのコピーを実行します。そのため、ワンライナーとは違い、GitHub からスクリプトを再取得しません。古いインストーラー(main ブランチをクローンしていたもの)でインストールした場合は、このコピーがないため、ワンライナーをもう一度実行して更新します。

インストーラーは、新しいコピーで `--version` と `--help` を実行して確認できた後にだけ、`~/.aiand/cli` を置き換えます。途中で止められた場合(Ctrl-C やターミナルを閉じた場合)は、以前のコピーを元に戻します。強制終了された場合は、次の実行が何よりも先に元に戻します。その実行では、以前の実行が `~/.aiand` に残した `.cli-staging-*` と `cli.prev-*` のフォルダーも削除します。ただし、まだ実行中の別のインストーラーのフォルダーは、削除も元に戻しもしません。git のチェックアウトは、インストーラーが作成したものでない場合、ローカルの変更がある場合、アップストリームにないコミットがある場合、比較できるアップストリームがないブランチの場合には、手を付けずに、その旨を表示します。リリースとして考えられる大きさを超えるダウンロード(tarball は 16 MiB、チェックサムと npm のマニフェストは 4 MiB)は、そのサイズで中断し、メッセージを表示します。

</details>
