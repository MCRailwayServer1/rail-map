# Phase 8 本番移行 実行記録（2026-12-17）

> **履歴文書（実行記録・現行手順ではない）**: 地図キャッシュ本番移行時のバックアップ・全件検証・監視・ロールバック・未検証項目の記録です。現行の運用・復旧手順は [operations.md](operations.md)、分類は [verification-history.md](verification-history.md) を参照してください。

> 実行日: 2026-12-17（JST）。対象リポジトリ: `~/src/rail-map`、ブランチ `feature/phase8-map-cache`、対象コードコミット **`8d6c13c56c0b17059209934dac8edcdcbaecf779`**。
> 秘密値・認証クッキー・OAuth state・本番非公開の生データは本書・ログ・コミットへ含めていません。結果・バックアップ・スクリプトはローカル `~/minecraft/phase8-prod-20261217/`（ディレクトリ mode 0700）に保存しています。
> 承認済み範囲のみを実行し、Node origin・Minecraft/MOD/mcww・自動停止設定・Tunnel・DNS・有料プラン・main マージ・正式リリース・staging 環境・試験 R2 バケットは変更していません。

## 1. 承認範囲と実行結果サマリ

| 項目 | 結果 |
|---|---|
| 本番 Worker `rail-map` | 更新前 version `4959c039-8c0c-401c-b3a0-14d85d492104` → **更新後 `8a9c9284-0563-4d65-8028-6b9bff90a1f0`**（2026-12-17T11:31:27Z、commit `8d6c13c`、assets 7 件更新、custom domain `railmap.mc.liquidcatmofu.dev` 維持） |
| 本番 R2 `rail-map-tiles` | **8,562 objects / 230,294,962 bytes**（移行前 4,281 objects / 115,147,116 bytes） |
| 本番 manifest | **`2c235b0ddef60c32878f6b0dba7aed47`**（manifestSchema 2、6 層のコンテンツハッシュ付き） |
| レイヤー versions | `tiles=c15315543be47e3a044bab6611baa3e3`, `terrainTextures=1a049c4d0f62367cfe5d57a6a9530bfb`, `elevation=4fbca6d64624ea78068d9817665d635f`, `buildings=67d09b04eeb80e72f61234083fe912b7`, `overlay=5f790a969159838811884f63445cf589`, `network=d88449333b51fab8ec350e9f0a391d30` |
| 初回同期の PUT / DELETE | 同期ログ・オブジェクト一覧基準: **PUT 4,282（versioned 4,280 + archive 1 + manifest 1）、legacy 追加 0、DELETE 0 / prune 0**。更新された一意キー 4,282（11:32:07〜11:32:51Z）。Cloudflare GraphQL 同期窓は PutObject 4,292 件・成功 200・追加オブジェクトなし（下記 §4.4 注記） |
| 未変更データ再同期 | **totalChanged=0（versioned 0 / legacy 0 / manifest 0 / archive 0 / prune 0）**、PUT/DELETE 0 |
| 本番 R2 バックアップ | `~/minecraft/phase8-prod-20261217/backup/rail-map-tiles/` に移行前全 4,281 objects / 115,147,116 bytes を SHA-256/MD5/ETag/headers 付きで完全保存。旧 manifest は version 情報なしのため backup からの復元手順を用意 |
| 定期更新処理 | 既存 `rail-map-update.service` / `.timer` は変更なし。WorkingDirectory `/home/user/src/rail-map` が対象 commit を参照し、`generate -- --workers 4` → `sync:r2` を順次実行。次回 2026-12-18 04:15 JST |
| 本番外郭確認 | `/healthz` 200、`/` 302 `/auth/login`、未認証 `/manifest.json`・`/tiles/...`・`/data/overlay.json`・`/v/...`・`/api/live`・`/api/vehicles`・`/api/stream` はすべて 401 `no-store` + `Clear-Site-Data: "cache"`、`/favicon.*` 200 を移行前後で確認 |
| 自動テスト | `npm test` **152 / 152 pass**、`npm run typecheck` PASS |

## 2. 移行前準備・調査

### 2.1 本番 Worker の現行状態記録

- 移行前 deployment: version **`4959c039-8c0c-401c-b3a0-14d85d492104`**（Message: `Add favicon assets for map and login screens (f695a5a)`、2026-12-17T06:37:32.174Z）。記録先 `cloudflare/prod-deployments-status-before.json`。
- 設定 snapshot `cloudflare/prod-worker-settings-before.json`: bindings は `ASSETS`、`MAP_BUCKET=rail-map-tiles`、`SITES_BUCKET=rail-map-sites`、`AUTH_MODE=discord`、`DISCORD_GUILD_ID`、`DISCORD_ROLE_ID`、`DEFAULT_TRAIN_MODE=hybrid`、TTL 系 vars、`LIVE_UPSTREAM_URL` / `LIVE_VEHICLES_UPSTREAM_URL` / `LIVE_STREAM_UPSTREAM_URL` / `STREAM_MAX_LIFETIME_SECONDS`、`LIVE_CACHE_SECONDS`。
- secret 名（`cloudflare/prod-secrets-before.json`）: `DISCORD_CLIENT_ID`、`DISCORD_CLIENT_SECRET`、`LIVE_UPSTREAM_SECRET`、`SESSION_SECRET` の 4 件。値は取得・出力していません。
- 本番用デプロイ設定は tracked の `worker/wrangler.local.toml`（custom domain `railmap.mc.liquidcatmofu.dev`、R2 2 バケット、Discord vars、Hybrid/SSE vars）。staging 設定 `worker/wrangler.staging.toml` は本番デプロイに未使用。

### 2.2 本番 R2 バックアップと成果物一致確認

- バックアップ先: `~/minecraft/phase8-prod-20261217/backup/rail-map-tiles/`
  - `objects/` に移行前本番オブジェクト全件（旧 manifest 含む）をキー構造そのまま保存。
  - `manifest.json` / `manifest-meta.json`: 移行前旧 manifest（`generatedAt=2026-12-16T19:15:27.615Z`、`versions` なし、SHA-256 `e0ce1f82ed950b8ded5db975fc386fa6642fbc56334227fa54ee4e32bdc43edd`、7,171 bytes）。
  - `inventory.json` / `summary.json`: 全 **4,281 objects / 115,147,116 bytes** の key / size / SHA-256 / MD5 / ETag / LastModified / Content-Type / Cache-Control を記録。内訳: tiles 2,402、hm 795、bldg 541、ground 540、data 2、manifest 1。`v/` キー 0、`_manifests/` 0。
- ローカル側バックアップ: `backup/local-dist-before/`（移行前 `dist/`）、`backup/local-cache-before/`（移行前 `.cache/`、旧 version2 `r2_sync_state.json` 含む）、`backup/config-before.json`、`backup/rail-map-update.service.before`、`backup/rail-map-update.timer.before`、`backup/git-head-before.txt`（`8d6c13c56c0b17059209934dac8edcdcbaecf779`）。
- **本番成果物とローカル `dist/` の一致確認**:
  - 移行前本番 R2 とローカル `dist/` の非 manifest ファイル全 4,280 件（115,139,945 bytes）でキー欠落 0・余剰 0・SHA-256 不一致 0。
  - ローカル manifest はすでに schema 2 に最終化済み（`manifestVersion=2c235b0ddef60c32878f6b0dba7aed47`、`manifestSchema=2`、`generatedAt=2026-12-17T07:20:29.108Z`）。旧 manifest と `versions` / `manifestSchema` / `manifestVersion` / `generatedAt` を除く全フィールドが一致。
  - コンテンツ層ハッシュ検証（`computeLayerData`）と manifestVersion 検証が成功。試験用データ・試験用 prefix・試験用 manifest の混入なし（本番バックアップに `v/` / `_manifests/` / `phase8-test` 等なし）。
  - 旧 `.cache/r2_sync_state.json`（version 2）は production scope の 4,281 キー・ハッシュが本番バックアップと全件一致。試験バケット `rail-map-phase8-test` は別バケット・別 state で完全分離。
- 事前計画 `results/preflight-r2-plan.json`: 対象 scope `cbc1f9810f9e6121fc306d625de505dc/rail-map-tiles/`（`R2_BUCKET=rail-map-tiles`、prefix 空、concurrency 16、保持世代 default 1）、期待 PUT 4,282（versioned 4,280 + archive 1 + manifest 1）、legacy 追加 0、DELETE 0、versioned 層別内訳:
  - tiles 2,402 / 85,876,682 bytes、terrainTextures 540 / 7,225,216 bytes、elevation 795 / 6,512,640 bytes、buildings 541 / 10,093,061 bytes、overlay 1 / 2,167,973 bytes、network 1 / 3,264,373 bytes（合計 4,280 / 115,139,945 bytes）。
- 自動テスト・型検査: `npm test` **152 / 152 pass**（Phase 8 キャッシュ/404/ズームフォールバック/既存回帰含む）、`npm run typecheck` PASS。

### 2.3 本番の地図生成・定期同期処理の調査

- `~/.config/systemd/user/rail-map-update.service`（SHA-256 `8ef4a46be396cad74963d72b833c0e94cea49f0129074c1ff329822c403f0672`）:
  - `Type=oneshot`、`WorkingDirectory=/home/user/src/rail-map`、`EnvironmentFile=~/.config/rail-map/r2.env`（0600、`R2_BUCKET=rail-map-tiles`、account 一致、access/secret key あり。値は非出力）。
  - `ExecStart` 1: `npm run generate -- --workers 4`（`generator/run_pipeline.mjs`、末尾で `finalize_manifest.mjs` が層別 version を確定）
  - `ExecStart` 2: `npm run sync:r2`（`generator/sync_r2.mjs`、versioned → legacy → archive → manifest 最後の順序）
  - `RemainAfterExit=no`、失敗時は systemd が failed として記録し、後続の `sync:r2` は実行されない。
- `~/.config/systemd/user/rail-map-update.timer`（SHA-256 `9e9d3dd27227c7e928c4d69070a76157484980c130a9c777628779886864b27e`）: `OnCalendar=*-*-* 04:15:00`、`Persistent=true`、enabled。移行時点の `ActiveState=inactive`、次回 `2026-12-18 04:15 JST`。他に本番同期を行う timer はありません（`results/prod-timers.txt`）。unit/timer は移行前後で不変。
- 実行コード参照先: `/home/user/src/rail-map` は `feature/phase8-map-cache`、HEAD `8d6c13c`（作業ツリー clean）。`config.json` は `outputDir=./dist`、`cacheDir=./.cache`、`r2.bucket=rail-map-tiles`、`prefix=""`、`concurrency=16`、`versionRetentionGenerations` 未指定 → コード既定値 **1**（現行 + 直前 1 世代を保持、それより古い versioned/archive は成功後に prune）。
- 同時同期の防止: 定期実行は単一の systemd oneshot unit のみ（timer は同 unit を起動し、systemd は同一 unit の多重起動を行わない）。移行時の手動同期も `systemctl --user is-active rail-map-update.service` が `inactive` を確認して実施。手動で `sync:r2` を併走させる運用は避け、実行前に unit 状態を確認する。
- 障害時の旧 manifest 維持: `sync_r2.mjs` は versioned/legacy upload 完了後に archive、最後に manifest を concurrency 1 で更新し、manifest 成功後のみ retention meta を確定。途中失敗時は旧 manifest が残り、再実行で未完了分から再開。ローカル自動テスト（部分失敗注入）と staging 実 R2 検証で確認済み。

## 3. 本番 Worker 更新（R2 更新前）

- 対象 commit `8d6c13c`・作業ツリーに未コミット差分なしを確認し、`worker/wrangler.local.toml` + `--name rail-map --keep-vars` でデプロイ（`cloudflare/prod-deploy-worker.log`）。
  - コマンド: `npx wrangler deploy --config worker/wrangler.local.toml --name rail-map --keep-vars --message "Phase 8 production migration: versioned map cache + zoom fallback (8d6c13c)"`
  - 20 asset files 読み込み、7 件新規/更新（`/app.js`, `/index.html`, `/style.css`, `/view3d.js`, `/routing/data-urls.js`, `/routing/data-update.js`, `/routing/tile-zoom.js`）、custom domain `railmap.mc.liquidcatmofu.dev` でデプロイ完了。
  - **新 version `8a9c9284-0563-4d65-8028-6b9bff90a1f0`**（2026-12-17T11:31:27Z）。旧 version `4959c039-8c0c-401c-b3a0-14d85d492104` はロールバック用に保持。
- 設定・secrets 検証: デプロイ前後で `prod-worker-settings-before.json` vs `prod-worker-settings-after.json` の差分 **0**、`prod-secrets-before.json` vs `prod-secrets-after.json` の差分 **0**。Discord auth/guild/role、Hybrid 既定、SSE/3D/live upstream vars、R2 2 バケット、custom domain、既存 4 secrets を維持。
- **R2 更新前の旧 manifest / legacy 事前検証（ローカル実ブラウザ、`results/legacy-preflight-browser.json`）**: 新 Worker コード/アセット + 移行前 R2 バックアップ（旧 manifest schema 1 + legacy キーのみ）で検証。
  - 認証済み `GET /manifest.json` 200 `private, no-cache`、旧 manifest SHA-256 一致、`versions` なし。
  - 旧 `GET /tiles/3/-1/-2.jxl` 200 `image/jxl` `private, max-age=3600`、バックアップと SHA-256 一致。HEAD 200。未知 `GET /v/<version>/...` は 404 `private, no-store`。
  - 未認証 `/manifest.json` は 401 `no-store` + `Clear-Site-Data: "cache"`。SDK `/sdk/v1/live.js` 200 `private, no-cache` 35,395 bytes `summarizeRoutes` あり。
  - headless Chromium 156 で旧 manifest+legacy データを描画: ready 151ms、最終タイル被覆率 1.000、legacy タイル取得 24 件・`/v/` 取得 0 件、console/page error 0。
- 本番 external 未認証確認（`results/prod-external-pre-r2.json`）: `/healthz` 200 `ok`、`/` 302 `/auth/login`、`/auth/login` 200・Discord ログイン導線あり、`/auth/login?go=1` 302 `discord.com`（state cookie 付き、ログインは回避せず未完遂）、favicon 3 種 200 `public, max-age=86400`、`/manifest.json`・`/tiles/...`・`/data/overlay.json`・`/v/...`・`/api/live`・`/api/vehicles`・`/api/stream` はすべて 401 JSON `no-store` + `Clear-Site-Data: "cache"`。app/assets/sdk は未認証では 302 `/auth/login`。

## 4. 本番 R2 移行

### 4.1 初回公開の実行

- 正規データ: ローカル `dist/` は移行前本番 R2 と全 4,280 非 manifest ファイル一致（§2.2）、manifest/層ハッシュ検証成功、試験データ混入なしを確認後、移行前バックアップとローカル state を保存済みの状態で実行。
- 実行: `~/.config/rail-map/r2.env` を読み込み `npm run sync:r2`（`logs/prod-r2-initial-sync.log`）。
- 出力要約: `manifest=2c235b0ddef60c32878f6b0dba7aed47 versioned=4280, legacy=0, manifestUpload=1, archiveUpload=1, prune=0, totalChanged=4282` → phase1 versioned 4,280/4,280 → phase2 archive `_manifests/2c235b0ddef60c32878f6b0dba7aed47.json` → phase2 cutover manifest.json → `Sync complete.`。
- オブジェクトの LastModified 実測では更新一意キーは 11:32:07〜11:32:51Z の **4,282 件のみ**（versioned 4,280 + archive 1 + manifest 1）。旧 legacy 4,280 件は再アップロードなし・削除なし。初回移行で prune は実行されず、旧 legacy キー・旧データは保持。

### 4.2 公開後の全件検証（`results/prod-r2-verify.json`）

- S3 ListObjectsV2 実測: **8,562 objects / 230,294,962 bytes**（期待 8,562 / 230,294,962 と完全一致）。
- 参照先完全性: 期待キー欠落 **0**、想定外キー **0**、旧 legacy 欠落 **0**、旧 legacy ETag/サイズ変更 **0**（manifest は新内容へ更新）。
- 内容検証: versioned 4,280 件すべてローカルファイルの MD5（ETag）・サイズと一致（不一致 **0**）。archive はローカル manifest とバイト一致。公開 manifest はローカル manifest とバイト一致（SHA-256 `349e317c0c0aac9b4cf3199bb0b9af80a30cf8b8359af28b24373c40c4b32d7d`）、`manifestVersion=2c235b0ddef60c32878f6b0dba7aed47`、schema 2、versions 一致、旧 manifest との非ランタイムフィールド一致。
- ヘッダ実測（全レイヤー代表 + manifest/archive/legacy）:

| 対象 | Cache-Control 実測 | 例 |
|---|---|---|
| `manifest.json` / `_manifests/<mv>.json` | `private, no-cache` | `application/json; charset=utf-8` |
| `v/<tiles>/tiles/...jxl`・`.webp` | `private, max-age=31536000, immutable` | `image/jxl` / `image/webp` |
| `v/<elevation>/hm/...bin`、`v/<buildings>/bldg/...bin` | `private, max-age=31536000, immutable` | `application/octet-stream` |
| `v/<buildings>/bldg/index.json`、`v/<overlay>/data/overlay.json`、`v/<network>/data/network.json` | `private, max-age=31536000, immutable` | `application/json; charset=utf-8` |
| 旧 `tiles/` `hm/` `bldg/` `ground/` | `private, max-age=3600`（従来どおり） | 適切な image/octet-stream |
| 旧 `data/overlay.json` / `data/network.json` | `private, max-age=60, must-revalidate` | `application/json; charset=utf-8` |

### 4.3 未変更データ再同期

- 直後に同一環境で `npm run sync:r2` を再実行（`logs/prod-r2-noop-resync.log`）:
  - `versioned=0, legacy=0, manifestUpload=0, archiveUpload=0, prune=0, totalChanged=0`
  - `phase2 unchanged: manifest.json (2c235b0ddef60c32878f6b0dba7aed47)` / `Sync complete.`
  - **PUT/DELETE 0**。ローカル state は version 3、scope 8,562 entries、`currentVersions` / `manifestVersion` を保存（`results/prod-r2-sync-state-after-noop.json`）。

### 4.4 Cloudflare 同期窓の操作記録（注記）

- Cloudflare GraphQL の同期窓 `2026-12-17T11:31:00〜11:35:00Z`（`results/prod-r2-sync-operations.json`）: `PutObject` は成功 200 が **4,292 requests**（responseObjectSize 117,216,915）、DELETE 行なし。同期ログ・オブジェクト一覧・内容検証では更新は **4,282 一意キー**（versioned 4,280 + archive 1 + manifest 1）で追加オブジェクト・追加キー・削除は 0。差分 10 件は SDK/配信層の再送・重複計上と推定されますが、オブジェクト状態は完全一致しています（試験用データや別プロセスの書き込みは検出されず）。
- Cloudflare の R2 storage usage summary は集計遅延のため移行直後時点で旧値（4,281 objects / 115,147,116 bytes）を返していました。容量・件数は上記 S3 object list 実測（8,562 / 230,294,962）を採用します。

## 5. 定期更新処理の移行確認

- unit / timer は移行前後で未変更（backup と SHA-256 一致）。`WorkingDirectory=/home/user/src/rail-map` の HEAD は対象 commit `8d6c13c`、branch `feature/phase8-map-cache`、作業ツリー clean。
- 実行順序: `npm run generate -- --workers 4`（render_regions → extract_overlay → extract_network → build_tiles → build_buildings → build_ground_tex → encode_ground_webp → finalize_manifest）→ `npm run sync:r2`。生成失敗時は sync が走らず旧 manifest が維持されます。
- 本番設定: `~/.config/rail-map/r2.env` の `R2_BUCKET=rail-map-tiles` / R2 認証情報を使用。`config.json` の target bucket/prefix と一致。試験用バケット・試験用 prefix への参照なし。
- バージョン保持: `versionRetentionGenerations` は既定 1。初回移行 meta は `versionHistory=[]`, `manifestHistory=[]`（現行 + 次回更新時に直前 1 世代を保持）。旧 unversioned legacy キーは互換用に並行更新され、初回移行では再更新なし。
- 同時同期の防止・失敗時挙動・ログ/終了ステータスは §2.3 のとおり。systemd 状態は `Type=oneshot`, `ActiveState=inactive`, 最終 `Result=success`, `ExecMainStatus=0`。journald ログは `journalctl --user -u rail-map-update.service` で確認可能。次回定期実行は 2026-12-18 04:15 JST。
- 未変更データ再同期で PUT/DELETE 0 を実測済み（§4.3）。将来の `generate` 実行時も、変更がないファイルは `sync_r2.mjs` の state hash 比較でアップロードされません。

## 6. バックアップ・復元・ロールバック手順

### 6.1 保存物

- 本番 R2 バックアップ: `~/minecraft/phase8-prod-20261217/backup/rail-map-tiles/`（全 4,281 objects、manifest、inventory。`restore_prod_backup.mjs` の dry-run で 4,281 件のバックアップ整合性検証済み）。
- ローカル旧状態: `backup/local-dist-before/`、`backup/local-cache-before/`（旧 `.cache/r2_sync_state.json` version2 含む）、`backup/config-before.json`、`backup/rail-map-update.service.before`、`backup/rail-map-update.timer.before`。
- Worker 設定/secret 名/deployment: `cloudflare/prod-worker-settings-before.json`、`prod-secrets-before.json`、`prod-deployments-status-before.json`。
- 実行結果・ログ・スクリプト: `~/minecraft/phase8-prod-20261217/{results,logs,scripts,cloudflare}/`（秘密値は含みません）。

### 6.2 異常時のロールバック（事前承認済み手順）

1. **定期同期の停止**: `systemctl --user stop rail-map-update.timer` で次回自動実行を停止（必要なら `.service` も active でないことを確認）。
2. **本番 Worker の切り戻し**: `WRANGLER_HIDE_BANNER=true npx wrangler rollback 4959c039-8c0c-401c-b3a0-14d85d492104 --config worker/wrangler.local.toml --name rail-map -y --message "Rollback Phase 8 production migration"`。旧 version の settings/secrets は不変（差分 0）なので bindings/auth/custom domain はそのまま。設定差分チェック不要。
3. **本番 R2 旧 manifest / legacy 復元**:
   - 旧 manifest には `versions` がないため `sync_r2.mjs --rollback-to <manifestVersion>` には依存せず、移行前バックアップから復元します（versioned オブジェクトは原因確認まで削除しません）。
   - `node ~/minecraft/phase8-prod-20261217/scripts/restore_prod_backup.mjs --execute`（すべての旧 legacy キーをバックアップと照合し、不一致/欠落のみ Content-Type/Cache-Control 付きで復元、`manifest.json` を最後に復元。現時点では legacy 4,280 件は移行前と同一なので実質 manifest 1 件のみ復元。必要なら `--manifest-only --execute` も可）。実行後は `verify_prod_r2.mjs` ではなくバックアップ inventory と ETag を再照合します。
   - 旧 Worker は legacy キーのみ参照するため、旧 manifest 復元と Worker 切り戻しで旧状態に復帰。新 Worker のままでも旧 manifest の legacy 配信は §3 の事前検証どおり動作します。
4. **定期更新処理の旧版整合**:
   - 旧方式（`9b17fed` 相当の pre-Phase8 コード）へ戻す場合は、`~/src/rail-map` の作業ツリーを旧 commit の worktree/checkout に切り替え、`.cache/r2_sync_state.json` を `backup/local-cache-before/r2_sync_state.json`（version2）へ復元してから timer を再開します。現在の service unit 自体は旧方式と互換（`generate` → `sync:r2` の 2 コマンド）で変更不要。
   - 新方式に復帰する場合は、バックアップを保全したまま `versioned` オブジェクトを残し、必要に応じて `sync_r2.mjs` で再公開します。
5. **復旧確認**: `/healthz` 200、`/` 302 `/auth/login`、未認証 401 境界、旧 manifest の legacy 配信、定期同期ログの終了ステータスを確認。異常継続時は運用者へ報告。

## 7. 反映後集中監視・Cloudflare 使用量

### 7.1 集中監視（18分01秒、2026-12-17 11:36:32〜11:54:34Z）

- 実施: 60 秒間隔・19 サンプル（`results/prod-monitor.json`、`logs/prod-monitor.log`）。エージェントは本番 Discord 認証を回避せず、意図的な障害注入・負荷試験・Minecraft 操作は行っていません。
- 外部・認証境界: 全 19 サンプルで異常 **0**。内訳（19/19 すべて期待どおり）:
  - `/healthz` 200 `ok`
  - `/` 302 `https://railmap.mc.liquidcatmofu.dev/auth/login`
  - 未認証 `/manifest.json`・`/api/live`・`/api/stream`・`/api/vehicles` はすべて 401 JSON、`Cache-Control: no-store`、`Clear-Site-Data: "cache"`
  - `/favicon.svg` 200 `public, max-age=86400`
  - `/auth/login` 200
- 移行後 external 未認証チェック（`results/prod-external-post-r2.json`、11:36:32Z）: 上記に加え `/tiles/3/-1/-2.jxl`・`/data/overlay.json`・`/v/<ver>/tiles/...` 未認証 401、favicon.ico / apple-touch-icon 200、Discord OAuth 302（state cookie 付き、ログインは未実施）、app/assets/SDK は未認証 302 `/auth/login`。本番外部からの 5xx・設定エラーなし。
- Cloudflare GraphQL（監視窓 11:36:32〜11:54:34Z、読み取り専用）: 本番 `rail-map` は **167 requests / 0 errors / 21 subrequests**、CPU p50 **518µs** / p90 **1,215µs**。監視用外部 HTTP と管理 API を含む通常範囲で、エラー・5xx の増加なし。
- R2 操作（同監視窓・`rail-map-tiles`）: `ListObjects` 9 件（公開後に実行した object 一覧検証）、`ReportUsageSummary` 1 件のみ。`PutObject` / `DeleteObject` / 想定外の書き込みは **0**。
- 最終状態再検証（11:59:21Z、`results/prod-r2-verify.json`）: 監視後も **8,562 objects / 230,294,962 bytes** で不変、versioned 4,280 件の内容不一致 0、legacy 変更 0、公開 manifest `2c235b0ddef60c32878f6b0dba7aed47` 不変。`wrangler deployments status` も version `8a9c9284-0563-4d65-8028-6b9bff90a1f0` のまま。
- 監視中に本番認証済み画面の描画・Hybrid/SSE の実操作は行っていません（§9 の運用者確認に委ねます）。ただし Worker errors 0、認証境界・healthz・favicon・manifest 未認証拒否は全サンプル正常でした。

### 7.2 Cloudflare 使用量・追加書き込み量

| 項目 | 移行前 11:30Z | 移行後最終 11:59Z | 差分・備考 |
|---|---:|---:|---|
| 本番 Worker `rail-map` 24h requests | 4,753 | 4,771 | 通常変動 +18（監視 HTTP を含む） |
| 本番 Worker 24h errors | 2 | **0** | 増加なし（ローリング窓で旧 2 件が窓外へ） |
| 本番 Worker 24h subrequests | 541 | 542 | +1 |
| 本番 Worker CPU p50 / p90 | 681µs / 1,994µs | 665µs / 1,968µs | 悪化なし |
| staging main 24h requests / errors / sub | 16,351 / 2 / 998 | 16,351 / 2 / 998 | 変化なし |
| staging estimate 24h requests / errors | 4 / 0 | 4 / 0 | 変化なし |
| 本番 R2 `rail-map-tiles` 24h PutObject（Analytics） | 171 | 4,463 | 初回同期を含む。同期ログ/一覧実測は新規 4,282 鍵、Analytics は 4,292 件（§4.4 注記） |
| 本番 R2 `rail-map-tiles` 24h Delete | 0 | **0** | 削除なし |
| 本番 R2 `rail-map-tiles` 24h GetObject | 8,401 / 541.1MB | 8,385 / 532.3MB | バックアップ・検証読み取りを含む通常範囲 |
| 本番 R2 `rail-map-tiles` 実測容量（S3 object list） | 4,281 objects / 115,147,116 bytes | **8,562 objects / 230,294,962 bytes** | 純増 **+115,147,846 bytes**（versioned 4,280 + archive + manifest 差、PUT 送信本体 115,155,017 bytes） |
| 本番 R2 `rail-map-tiles` usage summary（Cloudflare） | 4,281 objects / 115,147,116 bytes | 4,281 objects / 115,147,116 bytes（**集計遅延**） | S3 object list 実測を採用（§4.4） |
| 試験 R2 `rail-map-phase8-test` | 9,104 objects / 239,953,142 bytes | 9,104 objects / 239,953,142 bytes | 未変更・未削除 |
| 本番 R2 `rail-map-sites`（Analytics） | 74 objects / 27,528,327 bytes | 74 objects / 27,528,327 bytes | 未変更 |
| アカウント有効プラン | Teams Free Base（price 0）、R2 Paid（price 0） | 同左 | 有料プラン変更なし |

- 実際の合計保存容量（S3 実測の map tiles + Analytics の sites/test）は約 **497.8 MB**（移行前約 382.6 MB、+約 115.1 MB）。R2 の無料枠・既存契約内で、有料プラン変更・新規有料リソース作成はありません。
- Workers 24h 合計（本番 + staging 2 種）は約 **21,126 / 100,000 日**（約 21.1%）。Phase 8 検証・移行監視を含んでも Free 枠内です。
- 本番 R2 の capacity/object count は Cloudflare の storage usage summary が移行後も旧値のまま（集計遅延）でしたが、S3 ListObjectsV2 の実測と全件検証で **8,562 objects / 230,294,962 bytes** を確認しています。

## 8. テスト・実通信検証結果（要約）

- 自動テスト・型検査: `npm test` **152 / 152 pass**、`npm run typecheck` PASS。Phase 8 のコンテンツハッシュ/versioned URL/legacy 互換/rollback/404 更新バナー/取得抑制/ズームフォールバック/ヒステリシスのテストと既存回帰を含む。
- ローカル実ブラウザ（headless Chromium 156）: Phase 8 の 2D/3D・キャッシュヘッダ・ログアウト/セッション失効・高速パン/ズーム抑制・境界反復・レイテンシ 200/500/1000ms・デコード待ち・取得失敗 503・キャッシュ上限 eviction・旧世代 404 は `docs/phase8-map-cache.md` 8〜10 章のとおり PASS。ズームシームレス化は変更前後比較で重大タイル消失フレーム 12〜76→0、境界反復の取得 29→0 件、staging 実 URL（600ms 遅延注入）でも最小被覆率 0.819・消失フレーム 0。
- 本番移行前の新 Worker + 旧 manifest/legacy 事前ブラウザ検証: §3 のとおり PASS（旧 `/tiles/...` 取得 24 件、`/v/` 0 件、被覆率 1.000）。
- 本番移行後の外部未認証実通信（`results/prod-external-post-r2.json`）: `/healthz` 200、`/` 302、`/auth/login` 200、Discord OAuth 302、favicon 3 種 200、未認証 `/manifest.json`・`/tiles/...`・`/data/overlay.json`・`/v/...`・`/api/live`・`/api/vehicles`・`/api/stream` すべて 401 `no-store` + `Clear-Site-Data: "cache"`。本番 R2 の全件内容・ヘッダ検証は §4.2 のとおり PASS。
- 本番の認証済み画面（Discord ログイン後）の実操作は、エージェントが認証を回避/緩和しないため未実施です。下記 §9 の運用者手動確認項目として記録します。

## 9. 未検証事項・運用者の手動確認項目

- **運用者による本番 Discord 認証済み画面確認（必須・未実施）**: `https://railmap.mc.liquidcatmofu.dev` に Discord ログインし、guild/role 制限維持、通常 URL の既定 Hybrid / SSE / 15 秒 HTTP fallback / 列車追従、2D/3D 切替、初回表示、通常再読み込み、ブラウザ再起動後再訪問、パン・ズーム（境界付近の連続操作含む）、取得済み地域への復帰、路線・駅情報、発車案内、乗換案内、SDK（認証済み `/sdk/v1/live.js`）、ログアウト/再ログインを確認してください。
- DevTools Network での本番配信ヘッダ確認（認証済みで未確認）: `/manifest.json` が `private, no-cache`、`/v/...` が `private, max-age=31536000, immutable`、旧 `/tiles/...` が `private, max-age=3600`、`/api/live`・`/api/stream`・`/api/vehicles` が `private, no-store`、通常再読み込み・再起動後再訪問で manifest 再検証以外の地図データ 304 が発生しないこと、ログアウト/401 で `Clear-Site-Data: "cache"` が働くことを確認してください。staging 同一コードと本番 R2/Worker 設定検証では確認済みです。
- 本番では指示どおり意図的な障害注入・地図データ削除試験・Discord 認証緩和を実施していません（旧世代 404 更新バナー、取得失敗フォールバック等はローカル/staging 検証済み）。
- 物理 GPU / 高リフレッシュ実機の体感、Firefox/Safari、実タッチ端末のピンチ操作は引き続き未検証（SwiftShader / Chromium 156 の検証範囲）。旧 Forge/MTR クライアント・JourneyMap 互換も未検証。
- 集中監視は `/healthz`・認証境界・未認証外部応答・Cloudflare analytics・R2 操作を対象とし、Discord 認証済み画面の描画異常は運用者確認に委ねます。本番定期更新の次回 04:15 JST 実行結果（新方式での実更新）は運用継続中に確認してください。

## 10. commit・push 結果

- 対象コード commit **`8d6c13c56c0b17059209934dac8edcdcbaecf779`** は移行前に `feature/phase8-map-cache` へ commit・push 済み（`origin/feature/phase8-map-cache` と一致）。
- 本番 Worker は `8d6c13c` の `worker/` / assets からデプロイ。本番 R2 同期も同 commit の `generator/sync_r2.mjs` と `dist/` で実行。
- 本実行記録（`docs/phase8-production-migration-execution-record.md` 追加と `docs/phase8-map-cache.md` 状態更新）は `8d6c13c` の上に docs-only commit として追加し、同じ `feature/phase8-map-cache` へ push 済み（コード・assets・本番データは変更していません。コミット一件は `git log -1` を参照）。
- 対象リポジトリの作業ツリーは clean。秘密値・Cookie・OAuth state・本番非公開データはコミットに含めていません。

## 11. 本番運用継続可否

- **本番運用継続を推奨（条件付き GO）**。本番 Worker 更新・R2 初回 versioned 公開・全件内容/ヘッダ検証・未変更再同期 0 PUT/DELETE・18 分の集中監視（外部/認証境界 19/19 正常、Worker 0 errors、R2 書き込み 0）を完了し、重大な障害・容量問題・認証境界の破綻は検出されていません。
- 条件: ①運用者による本番 Discord 認証済み画面の手動確認（§9）、②次回定期実行（2026-12-18 04:15 JST）で `generate` → `sync:r2` の終了ステータスとログ・manifest 切替を確認、③24〜48 時間の通常運用で Worker errors/認証/描画・Hybrid/SSE を継続監視。
- 異常時は §6 の事前承認済みロールバック（Worker を `4959c039-8c0c-401c-b3a0-14d85d492104` へ戻す、バックアップから旧 manifest/legacy 復元、定期同期を旧版整合へ戻す）を実行可能です。versioned オブジェクトは原因確認まで削除しません。
- main マージ・正式リリース・staging 撤去・試験 R2 バケット削除は本タスク対象外のため未実施です。
