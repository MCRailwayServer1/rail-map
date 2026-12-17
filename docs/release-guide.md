# リリースガイド

この文書は、rail-map の正式リリース時の現行方式・バージョン・CI・成果物・ライセンスを確認し、実施手順を整理するものです。**タグ作成・リリース公開・本番反映は別途承認後に実施し、本書は手順の提案であり実施を意味しません。**

## 1. 現行のリリース関連構成

| 項目 | 現状（調査時点） |
| --- | --- |
| パッケージ | `package.json` は `name: "rail-map"`, `version: "1.0.0"`, `private: true`, `license: "MIT"`。 |
| バージョン管理 | Git リポジトリ。既存の正式タグ・GitHub Release・自動リリースワークフローはなし。`main` と feature ブランチで開発し、機能単位に feature ブランチへ commit / push している。 |
| CI | `.github/workflows/ci.yml`。`main` への push と `main` 向け Pull Request で、Ubuntu + Node.js 22 + Python 3.12 を使い `npm ci`、Worker TypeScript 型検査、生成 Python スクリプトの構文検査、`npm test` を実行。 |
| サイト配信用ワークフロー | `.github/workflows/deploy-site.yml` は会社サイトを R2 へ同期する再利用可能ワークフローであり、rail-map 本体のリリースビルドや配布物作成は行わない。 |
| ビルド・成果物 | サーバー本体の単一バイナリはない。成果物は (1) Git のリリースコミット／タグ、(2) Worker コード＋`worker/public` アセットの Wrangler デプロイ、(3) ローカル生成した地図データと R2 の versioned オブジェクト＋manifest、(4) Node origin 用リリースディレクトリ（例 `releases/<commit>`）、(5) 任意で会社サイトの静的ファイル。地図データはワールド依存のためリポジトリへコミットせず、`config.json`・`dist/`・`.cache/` は無視対象。 |
| ライセンス | プロジェクト本体は MIT（[LICENSE](../LICENSE)）。MTR `RailMath` 移植部分、Lucide（ISC）・Feather（MIT）アイコン、オフライン生成で使う sharp/libvips・@jsquash/jxl・AWS SDK、開発ツールのライセンスと帰属は [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) に記載。 |
| 秘密情報 | Discord/R2/セッション/Tunnel/MOD の秘密は環境変数・Wrangler secret・無視対象のローカル設定にのみ置き、リリース成果物・タグ・CHANGELOG へ含めない。 |

現在の feature ブランチは `main` を祖先に持ち、車両実座標リレー、Hybrid 推定・SSE、地図キャッシュバージョン管理、ファビコン・アイコン、ドキュメント整備などの変更を保持しています。正式リリース時は、承認された feature ブランチを `main` へ取り込んでからタグを打つ運用を推奨します。

## 2. バージョン番号の提案

- 現行 `package.json` は `1.0.0` です。既存の正式タグ・公開済み成果物がないため、初回正式リリースのバージョンは **`v1.0.0`（タグ名は運用ルールに合わせて `v` 前置）** を提案します。
- ただし **この文書作成時点ではバージョン確定・タグ作成・公開を行いません**。確定はリリース承認時に判断してください。
- リリース後は SemVer に従い、後方互換な機能追加を minor、バグ修正を patch、破壊的変更を major として `package.json`・成果物・タグ・CHANGELOG を同期します。
- SDK のメジャーバージョン（`/sdk/v1/live.js`）は独立した互換ポリシーを持ちます。SDK の破壊的変更時は `/sdk/v2/live.js` を新設し、rail-map 本体のバージョンと混同しないようにします。

## 3. 正式リリース前チェックリスト

### 3.1 承認・ブランチ

1. リリース対象コミットを確定し、feature ブランチから `main` への Pull Request の内容を確認する（`main` へのマージは承認後）。
2. `main` で CI（Worker 型検査・Python 構文検査・`npm test`）が成功することを確認する。
3. ローカルでも `npm ci`・`npm test`・`npm run typecheck`・Python 構文検査を実行する。
4. `git status` が clean で、秘密情報・実データ・`config.json`・`worker/wrangler.local.toml`・`.cache`・`dist`・ログがコミットされていないことを確認する。
5. `package.json` のバージョン（提案 `1.0.0`）と `CHANGELOG.md` の `Unreleased` をリリース単位へ整理する。
6. `THIRD_PARTY_NOTICES.md` とアプリ内ライセンス表示の帰属情報が最新であることを確認する。

### 3.2 成果物・設定

1. Worker のデプロイ設定（本番用設定ファイル、R2 bindings、custom domain、vars、secret 名）を確認し、必要ならデプロイ前後で設定スナップショットを比較する。
2. 本番 R2 の移行・更新前に、既存 manifest / `_manifests` / 必要オブジェクトのバックアップと対象コミットの一致を確認する。
3. Node origin を更新する場合は、リリース対象コミットを独立した `releases/<commit>` に展開し、シンボリックリンク切替でロールバック可能にする。Node origin は Node 標準モジュールと同日リリース内のファイルだけで起動できることを確認する。
4. 本番環境・Minecraft・MOD・Tunnel/DNS の変更は、リリース承認範囲に含まれるものだけを実施する。必要のないコンポーネントは触らない。

### 3.3 リリース後確認

1. Worker の `/healthz` が 200、未認証 `/` が `/auth/login` へ 302、未認証 API・地図データが 401 JSON であること。
2. 認証済みブラウザで地図・3D・検索・乗換案内・発車案内・SDK・列車位置モード（Hybrid / Estimate / Measured の利用可能モード）・キャッシュヘッダー・更新バナーを確認する（Discord 認証を自動化しない場合は運用者が手動確認し、未確認を合格扱いにしない）。
3. R2 の manifestVersion・versioned/legacy オブジェクト数・キャッシュヘッダー、定期更新の次回実行結果を確認する。
4. Worker version ID、Node origin リリースコミット／PID、manifestVersion、ライセンス、検証条件と未検証項目をリリース記録に残す。

## 4. リリース手順（承認後の実行例）

以下は手順の例です。タグ作成・公開・本番反映の各操作は、別途承認を得てから実行してください。

```bash
# 1. 対象コミット・テスト確認（main 取り込み後）
git checkout main
git pull --ff-only origin main
npm ci
npm test
npm run typecheck
python3 -m py_compile generator/render_regions.py generator/extract_overlay.py \
  generator/extract_network.py generator/build_buildings.py generator/build_ground_tex.py

# 2. CHANGELOG / バージョン確定後にコミット（承認後）
#    package.json の version と CHANGELOG.md を更新
git add package.json CHANGELOG.md
git commit -m "chore(release): v1.0.0"

# 3. 承認後に注釈付きタグを作成・push（まだ実行しない）
git tag -a v1.0.0 -m "rail-map v1.0.0"
git push origin v1.0.0

# 4. Worker 反映（環境の確認済み設定を使用）
npx wrangler deploy --config worker/wrangler.local.toml --name rail-map --keep-vars

# 5. Node origin 反映（独立リリースディレクトリ方式の例）
git archive --format=tar.gz -o /path/to/rail-map-v1.0.0.tar.gz v1.0.0
# 展開後に current シンボリックリンクを切り替え、service を再起動し /healthz 等を確認

# 6. 地図データを更新する場合はバックアップ後に生成・同期
npm run generate -- --workers 4
npm run sync:r2
```

実際のリリースでは、手順 4〜6 の前に変更対象・バックアップ・ロールバック先（Worker の旧 version、R2 の旧 manifestVersion、Node origin の旧リリースディレクトリ）を記録してください。ロールバック手順は [operations.md](operations.md) を参照します。

## 5. リリースノート・記録に含める事項

- バージョンとタグ（承認後）、対象コミット SHA、リリース日時。
- 主な変更（`CHANGELOG.md` の該当セクション）と破壊的変更・互換性への影響。
- 成果物: Worker version ID、R2 manifestVersion（地図データ更新時）、Node origin のリリースディレクトリ、任意で会社サイトのデプロイ。
- 検証結果と条件（自動テスト件数、typecheck、ローカル/実環境の検証範囲）と、未検証項目。
- ライセンス・帰属表示に変更があればその内容。
- 障害時のロールバック先と判断条件。

## 6. 既知の未確定事項

- 正式リリースバージョン・タグ命名規則・リリースノートの公開先（GitHub Releases / 社内記録等）は未確定であり、承認時に決定する必要があります。
- 自動リリースワークフロー（タグ作成時の自動ビルド・Worker デプロイ・配布物生成）は現時点で未整備です。導入する場合は、認証情報の最小権限化、R2/地図データの保護、承認ゲートを別途設計してください。
- 本番の認証済み画面確認・旧クライアント互換・物理 GPU 実機評価など、履歴検証記録上の未検証項目はリリース判定時に受容または追加検証を判断してください。
