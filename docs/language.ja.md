# 言語設定とローカライズ

`aiand` は外部依存なしで英語（`en`）と日本語（`ja`）のランタイム出力に対応しています。

- **English:** [Language and Localization](language.md)

## 言語の選び方

表示言語はコマンド単位、シェル単位、プロファイル単位、または管理ポリシーによる組織一括設定で切り替えられます。

```bash
# コマンド単位で一時的に切り替え
aiand --lang ja status
aiand --lang en claude status

# 現在のシェル全体に設定
export AIAND_LANG=ja

# プロファイルに永続保存
aiand config set language ja
```

アクティブなプロファイルの保存済み設定を確認したり英語へ戻したりするには次を実行します。

```bash
aiand config
aiand config set language en
```

## 解決の優先順位

`aiand` は次の厳密な優先順位（最初に一致したもの）で表示言語を決定します。

1. `--lang <en|ja>` CLI フラグ
2. `AIAND_LANG` 環境変数
3. 管理ポリシーの `language` 設定
4. プロファイル設定（`aiand config set language <en|ja>`）
5. OS / シェルのロケール: `LC_ALL` → `LC_MESSAGES` → `LANG` → ランタイムのシステムロケール（`Intl.DateTimeFormat`）
6. 既定値: `en`

### POSIX `LC_ALL` の優先規則

`--lang`、`AIAND_LANG`、管理ポリシー、プロファイル `language` のいずれも設定されていない場合、`aiand` は POSIX のロケール優先規則に従います。空でない `LC_ALL` は常に `LC_MESSAGES` や `LANG` より優先され、`LC_ALL=C` や `LC_ALL=POSIX` のような中立値でも `LANG=ja_JP.UTF-8` にフォールスルーせず英語が選ばれます。

```bash
# LANG が日本語でも英語で表示される
LC_ALL=C LANG=ja_JP.UTF-8 aiand status
```

## 管理ポリシー（`language`）

IT 管理者は `language` ポリシー設定（`en` または `ja`）を使って、管理端末全体の既定表示言語を指定できます。

- **Windows（GPO / Intune）:** `HKLM\Software\Policies\aiand\cli\language`（`REG_SZ`）— ADMX/ADML（`en-US`・`ja-JP`）および Intune テンプレートに含まれています。
- **macOS（MDM / Jamf）:** `com.aiand.cli.plist` / `.mobileconfig` / Jamf スキーマの `language` 文字列キー。
- **Linux:** `/etc/aiand/policy.json` の `"language": "ja"`。

トラブルシューティングやスクリプト連携で英語出力が必要な場合でも、ユーザーはコマンド単位で `--lang` を渡すか `AIAND_LANG` を指定できます。ポリシーテンプレートの詳細は [IT 管理者向け導入・管理設定ガイド](it-admin-deploy.ja.md) を参照してください。

## スクリプト互換性（`--json` と CLI 契約）

ローカライズ対象は人向けの端末出力のみです。スクリプト・自動化・1.0 CLI 契約の互換性を保つため、以下はすべてのロケールで英語のまま不変です。

- コマンド名、エージェント ID、エイリアス、フラグ名
- 終了コード
- 設定ファイルのパスおよびキー名
- すべての `--json` 出力のキー名、列挙値、機械可読ペイロード
