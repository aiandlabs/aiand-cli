# トラブルシューティング

[English](troubleshooting.md) | **日本語**

**`Not logged in.`(終了コード 2)。** このプロファイルにサインインがないか、セッションを更新できませんでした。`aiand login` を実行してください(既存のセッションを置き換えるには `--force` を付けます)。スクリプトでは、代わりに `AIAND_API_KEY` を設定してください。

**`The key stored for profile "…" was issued for …; refusing to send it to …`(終了コード 2)。** 保存されたサインインは、それを発行したエンドポイントに対してのみ使えます。`--base-url`、`AIAND_BASE_URL`、`AIAND_AUTH_URL`、`aiand config set` が別の場所を指しています。上書きをやめるか、そのエンドポイント用に専用のプロファイルでサインインしてください: `aiand login --profile staging --base-url <url>`。

**インストール後に `aiand` が見つからない。** インストーラーはそのフォルダーを PATH に追加しますが、すでに開いているターミナルには反映されません。新しいターミナルを開いてください。VS Code では、統合ターミナルが新しい PATH を読み込むように、VS Code を再起動してください。インストーラーが PATH を更新できなかったと表示した場合は、`~/.local/bin`(Windows では `%USERPROFILE%\.local\bin`)を自分で PATH に追加してください。

**`install.ps1` をファイルとして実行したときに、PowerShell がスクリプトの実行が無効だと表示する。** ワンライナーの `irm … | iex` は影響を受けません。`update` や `uninstall` のようにファイルを実行する場合は、[更新とアンインストール](install.ja.md#更新とアンインストール)に示した形式を使ってください: `pwsh -ExecutionPolicy Bypass -File … install.ps1 …`。これはそのプロセスだけに適用されます。グループポリシーで実行ポリシーが設定されている場合は、この形式も拒否されます。代わりに、ダウンロードしたテキストをスクリプトブロックとして実行してください。例: `iex "& { $(irm https://github.com/aiandlabs/aiand-cli/releases/latest/download/install.ps1) } uninstall"`。

**管理された Windows PC で、インストーラーがランチャーを実行できなかったと表示する、または aiand が Windows がプログラムを起動しなかったと表示する。** アプリケーション制御(AppLocker、App Control for Business)が、ユーザープロファイル内のプログラムやスクリプトを拒否しています。インストーラーは、ランチャーなしで aiand を実行するコマンドを表示します。IT 部門が許可すべきものは、[管理された Windows PC 向けの IT 管理者ガイド](it-admin-windows.ja.md)にあります。

**Windows で、`aiand status` が PowerShell は制約付き言語モードで動作していると表示する。** 組織のポリシーにより Windows DPAPI の呼び出しがブロックされているため、aiand は代わりに `%USERPROFILE%\.config\aiand\` 以下の所有者のみが読めるファイルにキーを保存します。サインインやそのほかの機能は問題なく使えます。このファイルを保存時に暗号化するには、`AIAND_SECRET_STORE_MASTER_KEY` を設定してください([API キーの保存場所](signing-in.ja.md#api-キーの保存場所)を参照)。エンドポイントセキュリティが PowerShell をブロックしている場合は、`AIAND_KEY_STORAGE=file` を設定すると、新しいキーの保存に DPAPI を使いません。すでに DPAPI にあるキーを移すには、さらに `AIAND_API_KEY` を未設定にして `aiand login --force` を実行してください。PowerShell がブロックされていると、aiand は古いキーを読み取れないため無効化しません。[コンソール](https://console.aiand.com/api-keys)で無効化してください。

問題を報告するときは、`aiand --version` と `aiand status` の出力を含めてください。
