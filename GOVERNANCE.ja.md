# ガバナンス

[English](GOVERNANCE.md) | **日本語**

`@aiand/cli` は、ai& Labs（`aiandlabs`）が Apache-2.0 ライセンスのもとで保守するオープンソースプロジェクトです。

## 役割

- **メンテナー（Maintainers）:** プロジェクトの方向性を決定し、Issue・PR のトリアージ、
  `release/<major>.x` へのバックポート判断、セキュリティアドバイザリの調整、およびリリースを担当します。
- **コードオーナー（Code Owners）:** [`.github/CODEOWNERS`](.github/CODEOWNERS) に定義された
  セキュリティ・リリース上重要なパスの変更をレビューします。対象には認証および認証情報保存
  （`src/auth/`、`src/secrets.ts`、`src/config.ts`、`src/config-files.ts`）、インストーラー
  （`install.sh`、`install.ps1`）、パッケージマニフェスト（`package.json`、`package-lock.json`）、
  リリーススクリプト（`scripts/release.mjs`）、および CI ワークフロー（`.github/`）が含まれます。
- **コントリビューター（Contributors）:** Issue、PR、ドキュメント改善、テスト結果の報告などで
  貢献するすべての方です。詳細は [CONTRIBUTING.md](CONTRIBUTING.md) および [THANKS.md](THANKS.md)
  を参照してください。

## 意思決定とレビューゲート

- `main` および `release/*` へのすべての変更はプルリクエスト経由で行い、保護ブランチへの直接プッシュおよび
  強制プッシュは禁止します。
- マージ前に必須の CI チェック（lint、テスト、カバレッジ基準、インストーラー検証、保護パス検証）が
  すべて通過している必要があります。
- [`.github/CODEOWNERS`](.github/CODEOWNERS) に該当する変更は、マージ前にコードオーナーのレビューが必要です。
- マージされた変更により `main` が破損した場合、原則として修正の積み増し（fix forward）ではなくリバートを行います。

## リリースとバックポート

- **安定版リリース（`latest`）:** `scripts/release.mjs` でリリース PR を作成・マージし、タグ（`v<version>`）を
  付与したうえで `.github/workflows/publish.yml` から npm provenance 付きで公開します。`latest` への公開には、
  リポジトリの `release` 環境における別メンテナーの承認が必要です。
- **Next チャネル（`next`）:** `main` の CI 通過後に自動公開されます。詳細は
  [docs/release-channels.ja.md](docs/release-channels.ja.md) を参照してください。
- **バックポート:** サポート対象のメジャー系列向け修正は、まず `main` にマージします。メンテナーが対象 PR に
  `backport-<major>.x` ラベル（例: `backport-1.x`）を付与すると、`release/<major>.x` 向けのバックポート PR が
  自動作成され、同じ CI チェックを経てマージされます。

## セキュリティ対応

脆弱性報告は [SECURITY.md](SECURITY.md) に従い、メンテナーが GitHub Security Advisories 上で非公開に対応します。
修正は [SUPPORT.md](SUPPORT.md) のサポート期間に該当するリリース系列へ提供されます。
