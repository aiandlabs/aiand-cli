# サポートポリシー

[English](SUPPORT.md) | **日本語**

## リリースチャネル

`@aiand/cli` には 2 つのリリースチャネルがあります。インストール、更新、検証の詳細は
[docs/release-channels.ja.md](docs/release-channels.ja.md) を参照してください。

| チャネル | npm dist-tag | ブランチ | 用途 |
| --- | --- | --- | --- |
| stable | `latest` | `release/<major>.x` | 本番環境およびエンタープライズ導入 |
| next | `next` | `main` | リリース前の修正・新機能の先行検証 |

## サポート期間

各メジャーリリース系列（`release/1.x` を起点とする `release/<major>.x`）は、
**次のメジャーバージョンがリリースされてから 6 か月間**、バグ修正およびセキュリティ修正を提供します。

- サポート期間中の修正はまず `main` にマージされ、`release/<major>.x` へバックポートされます。
- 新しいメジャーバージョンが `latest` になった後も、サポート対象の前メジャー系列の修正は
  npm の `latest-<major>` タグ（例: `latest-1`）で公開されます。これにより
  `npm install -g @aiand/cli` が意図せずダウングレードされることはありません。
- 1.0 未満のバージョン（`0.x`）にはバックポートを行いません。`1.x` へアップグレードしてください。

## 互換性の約束

同一メジャーバージョン（`1.x`）内では、ドキュメントに記載された CLI 契約を固定します。

- コマンドおよびサブコマンド
- ドキュメント記載のフラグおよび環境変数
- `--json` 出力のフィールドおよび構造
- ドキュメント記載の終了コード
- 設定ファイルおよび認証情報の保存先パス

マイナーリリースでは新しいコマンド、フラグ、`--json` フィールド、終了コードを追加する場合がありますが、
既存の動作の削除や破壊的変更は新しいメジャーバージョンでのみ行います。

## サポート対象のプラットフォームとランタイム

- **OS:** macOS、Linux、Windows（公開されている arm64 / x64 ネイティブパッケージを含む）
- **Node.js:** npm およびソースインストールでは Node 22.21 以降（ビルド済みバイナリおよびエンタープライズパッケージはランタイムを同梱）。Node.js 公式の Active LTS および Current に準拠します。
- **コーディングエージェント:** 本リポジトリの自動互換性チェック・コントラクトテストが対象とするバージョン

上流のコーディングエージェントの更新により CLI 連携が破損した場合、メンテナーは
**2 営業日以内**に `next` チャネルへ、**5 営業日以内**に `latest` チャネルへ修正を公開することを目標とします。

## お問い合わせ・報告先

- **CLI の不具合・機能要望:**
  [github.com/aiandlabs/aiand-cli/issues](https://github.com/aiandlabs/aiand-cli/issues)
  から Issue を作成してください。`aiand --version`、OS、および認証情報を伏せた出力を添えてください。
- **セキュリティ脆弱性:** 公開 Issue は作成せず、
  [GitHub Security Advisories](https://github.com/aiandlabs/aiand-cli/security/advisories/new)
  から非公開で報告してください。詳細は [SECURITY.md](SECURITY.md) を参照してください。
- **アカウント・請求・API ゲートウェイに関するサポート:**
  ai& コンソール（[console.aiand.com](https://console.aiand.com)）またはドキュメント
  （[docs.aiand.com](https://docs.aiand.com)）をご利用ください。
