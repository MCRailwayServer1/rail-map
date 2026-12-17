# Phase 8 地図データ配信・キャッシュ最適化

> **履歴文書（実装設計・検証記録・現行仕様ではない）**: manifest バージョン管理・キャッシュ・ズームフォールバックの設計・実測・staging 検証・移行計画の記録です。実装済みの現行仕様は [map-delivery-spec.md](map-delivery-spec.md)、分類は [verification-history.md](verification-history.md) を参照してください。

> 状態: **feature ブランチ `feature/phase8-map-cache` で実装済み・ローカル実ブラウザ検証済み・staging 実環境検証済み・2026-12-17 に運用者承認のもと本番移行実行済み**。
> 2026-12-17 に 2D ズームレベル切替のシームレス描画とヒステリシス（`6ce80be`、`app.js?v=49`）を既存 staging Worker `rail-map-staging` へ反映（Worker version `130948cb-9898-432e-8859-e6601a279375`）。
> 本番移行: 対象 commit `8d6c13c`、本番 Worker `rail-map` version `8a9c9284-0563-4d65-8028-6b9bff90a1f0`、本番 manifest `2c235b0ddef60c32878f6b0dba7aed47`、本番 R2 8,562 objects / 230,294,962 bytes（旧 manifest/legacy 全件とバックアップ保存済み）。詳細・監視・復元手順は [phase8-production-migration-execution-record.md](./phase8-production-migration-execution-record.md) を参照。main マージ・正式リリース・staging 撤去・試験バケット削除は別工程。
> mtr-utilities、位置推定アルゴリズム、リアルタイム通信仕様（`/api/live` / `/api/vehicles` / `/api/stream` の挙動）は変更していません。

## 1. 現行実装の通信増加原因（調査結果）

| 対象 | 現行実装 | 増加原因 |
|---|---|---|
| 公開 manifest | `build_tiles.mjs` が毎回 `generatedAt` を更新。Worker は `private, max-age=60`。 | 地図データが未変更でも再生成のたびに `generatedAt` が変わり、フロントの `tileVer` が変化。全タイル・hm・bldg・ground の URL が変わり、キャッシュが全面失効。 |
| 2D/3D データ | URL は `?v=<generatedAt>` のクエリのみ。R2 キーはバージョンなしの可変キー。 | 同一バージョン URL が別内容を指し得るため長期 immutable にできない。旧データは 1 時間/60 秒で期限切れ→再検証。 |
| overlay / network / bldg index | 常に無クエリ URL、R2 ヘッダは `private, max-age=60`。 | 通常再訪問のたびに 304 再検証が発生。overlay/network の `generatedAt` も毎回更新され内容ハッシュが安定しない。 |
| Worker の 304 処理 | `MAP_BUCKET.get(key)` で本文取得後に ETag 比較。 | 304 でも R2 GET が発生し、本文ストリームを取得する実装だった。 |
| 2D タイル取得 | パン/ズーム中の各フレームで可視タイルを即 fetch。404 は 15 秒ごとに再試行。 | 高速ドラッグ中の中間タイル取得、404 の反復取得。 |
| 3D タイル取得 | カメラ操作中も毎フレーム `_ensureTerrainRegion` / `_ensureBldgRegion` が新規 fetch。404 は 15/20 秒ごとに再試行。 | 高速パン/ズーム時の中間リージョン取得、404 の反復取得。 |
| 2D/3D 共通データ | 2D の `tiles/0` と 3D の ground なしフォールバックは同じデータ。 | バージョンなし URL でブラウザキャッシュが短命。versioned URL 化により同一 URL の HTTP キャッシュを共有可能。 |

## 2. 改善内容とキャッシュ契約

### 2.1 独立コンテンツバージョン（manifest schema 2）

`generator/data_versions.mjs` が公開対象ファイルそのものから層ごとの SHA-256 コンテンツバージョン（32 hex）を計算します。ファイルパスとファイル内容 SHA-256 を層名ドメイン付きでハッシュするため、`generatedAt` 等の時刻だけでは変化しません。

| manifest `versions` キー | 対象ファイル |
|---|---|
| `tiles` | `tiles/**`（manifest の `tileIndex` と `availableExts` が参照する全ファイル） |
| `terrainTextures` | `ground/{rx}/{rz}.webp` |
| `elevation` | `hm/{rx}/{rz}.bin` |
| `buildings` | `bldg/index.json` と `bldg/{rx}/{rz}.bin` |
| `overlay` | `data/overlay.json` |
| `network` | `data/network.json`（存在しない場合は `null`） |

`manifest.json` には `manifestSchema: 2`、`versions`、`generatedAt`、`manifestVersion`（`generatedAt` と `manifestVersion` を除いた manifest の安定ハッシュ）が入ります。内容が同一なら `manifestVersion` と `generatedAt` を維持し、manifest ファイルも書き換えません。

コンテンツ安定化のため以下も修正しました。

- `extract_overlay.py` / `extract_network.py`: 既存ファイルと内容が同一なら書き換えず、`generatedAt` も維持（mtime も不変 → R2 同期もスキップ）。
- `build_buildings.py`: `bldg/index.json` の per-run 統計を排し、決定的な合計値のみに変更。未変更時はバイト同一。
- `encode_ground_webp.mjs`: ground 更新時に `bldg/index.json` の `generatedAt` を更新しない（ground と buildings のバージョンを独立させる）。
- `build_tiles.mjs`: タイル側の manifest 項目が同じなら `generatedAt` を維持。
- `run_pipeline.mjs` 末尾で `finalize_manifest.mjs` を実行し、全生成物確定後に versions を付与。

### 2.2 URL と R2 キーの 1:1 対応

新ビューアは manifest の versions からバージョン付きパスを生成します。

```
/v/<tilesVersion>/tiles/{z}/{tx}/{ty}.{jxl|webp}
/v/<terrainTexturesVersion>/ground/{rx}/{rz}.webp
/v/<elevationVersion>/hm/{rx}/{rz}.bin
/v/<buildingsVersion>/bldg/index.json
/v/<buildingsVersion>/bldg/{rx}/{rz}.bin
/v/<overlayVersion>/data/overlay.json
/v/<networkVersion>/data/network.json
```

Worker は `/v/<version>/<rel>` をそのまま R2 キー `v/<version>/<rel>` に写像します（クエリパラメータではない）。`sync_r2.mjs` は：

- アップロード前に manifest の `manifestVersion` と全層 versions が実ファイルの再計算値と一致することを検証し、不一致なら中止。
- versioned キーは同じバージョンから別内容への上書きを検出したら中止（`immutable versioned key ... already exists with different content`）。
- 旧 manifest クライアント互換のため、バージョンなしの旧 R2 キー（`tiles/...` 等）も短期キャッシュ用に同時アップロードする。

### 2.3 HTTP キャッシュ契約

| 対象 | Cache-Control | 備考 |
|---|---|---|
| `/manifest.json` | `private, no-cache` | ETag 付き。更新確認先。毎回再検証するが本文は 304 で 0 バイト。 |
| `/v/<version>/...`（バージョン付き地図データ） | `private, max-age=31536000, immutable` | 認証境界維持のため `public` にはしない。 |
| 旧 `/tiles/*`, `/hm/*`, `/bldg/*`, `/ground/*` | `private, max-age=<TILE_CACHE_SECONDS>`（デフォルト 3600） | 旧データは既存の短期キャッシュを維持。 |
| 旧 `/data/overlay.json`, `/data/network.json`, `/bldg/index.json` | `private, max-age=60` | 旧データは既存の短期キャッシュを維持。 |
| `/api/live`, `/api/vehicles`, `/api/stream` | 既存の `private, no-store` 等 | 変更なし。 |
| 地図系 404 | `private, no-store` | 誤った 404 の長期キャッシュを防止。 |
| 認証・セッション | 既存仕様維持 | Cookie は `HttpOnly; SameSite=Lax; Path=/; Secure(https)`。 |

#### 認証境界・ログアウト・共用端末

- バージョン付き URL も Worker の `requireAuth()` 通過後にのみ R2 へアクセスします。未認証の `/v/...`, `/bldg/...`, `/ground/...` は JSON 401 + `Cache-Control: no-store`。
- `public` キャッシュには変更しません（共有プロキシ/CDN に認証付きデータを置かない）。
- 長期 private キャッシュがログアウト・セッション失効後もブラウザプロファイル内に残るリスクに対し、`/auth/logout`、未認証リダイレクト、地図系 401 に `Clear-Site-Data: "cache"` を付与し、ブラウザの HTTP キャッシュを消去します。
- 残存リスク: OS ユーザー共用の同一ブラウザプロファイルでは、ブラウザキャッシュ自体はサーバー認証を再確認しません。共用端末ではブラウザプロファイル分離またはログアウト時のキャッシュ消去運用が必要です（`Clear-Site-Data` は主要ブラウザで対応）。サーバー側のアクセス権検査・セッション TTL は従来どおりです。

#### ETag / 304 の R2 処理

- `serveFromR2` は `If-None-Match` の単一 ETag を R2 の条件付き GET `{ onlyIf: { etagDoesNotMatch: etag } }` に渡します。一致時は R2 が本文なしのメタデータを返し、Worker は 304 を返します。**R2 の GET オペレーション自体は 1 回発生しますが、本文転送/読み取りは 0** です。
- `HEAD` は R2 の `head()` を使用し本文を取得しません。
- バージョン付きデータはブラウザが immutable キャッシュするため、通常再訪問では Worker/R2 自体に到達しません。

### 2.4 タイル取得最適化

- **並行取得の集約**: 2D `tileCache` / 3D `terrainCache` / `bldgCache` の既存 per-key 集約を維持。in-flight 重複なし。2D と 3D が同じ `tiles/0` フォールバックを使う場合は versioned URL が同一になりブラウザ HTTP キャッシュを共有（追加のメモリキャッシュは増やさない）。
- **高速パン/ズーム抑制**: 2D はドラッグ/ピンチ/ホイール操作から 100ms settle するまで新規タイル fetch を開始しない。3D もカメラ操作から 110ms settle まで新規地形/建物リージョン fetch を抑止。settle 後は最終可視範囲/既存の 3D 先行リング（地形 rad 2/3、建物 rad 1/2）をそのまま読み込む。
- **中止・再取得削減**: 中間フレームでリクエストを作らないため、中止→再取得の連鎖を抑制。既存キャッシュの LRU/GPU 予算と eviction は維持。
- **404 反復防止**: 2D/3D とも HTTP 404 は `state: 'missing'`（`retryAt: Infinity`）として記憶し、可視中は再取得しない。ネットワーク/5xx の一時エラーは従来どおり 15/20 秒で再試行。
- **2D/3D 共通データ**: 共有可能なのは 3D 建物なし地域の `tiles/0` フォールバック。同一 versioned URL により HTTP キャッシュを共有する。hm は 3D 専用、ground は建物あり地域専用、2D は z0..z4 ピラミッド。追加の Service Worker / IndexedDB / 追加 npm 依存 / Durable Objects は導入していません。
- **メモリ上限**: 2D タイルキャッシュ上限（48〜128 tiles）、3D terrain 72 regions、3D buildings 48 regions / 128 MiB は変更なし。404 の negative entry は tiny で bitmap を持ちません。

## 3. 改善前後の実測比較（プロトコルシミュレーション）

初期実装時のプロトコルシミュレーションとして、`generator/bench_cache.mjs` で実 `dist/` の実バイトサイズを使い、HTTP キャッシュ仕様（`max-age` / `no-cache` / `immutable` / `If-None-Match`）と旧・新 Worker ヘッダ契約をシミュレートして計測しました。追加検証では headless Chromium 156 実ブラウザでも計測しています（8.3・8.4）。

再現コマンド: `node generator/finalize_manifest.mjs --output dist --cache .cache && node generator/bench_cache.mjs`

| シナリオ | Req Before→After | 200 | 304 | 404 | Cache hit(mem/disk) | 転送bytes | Worker | R2 read | R2 body |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 初回表示（キャッシュなし） | 14→14 | 14→14 | 0→0 | 0→0 | 0/0→0/0 | 5,823,114→5,823,480 | 14→14 | 14→14 | 14→14 |
| 2 新地域へ移動 | 6→6 | 6→6 | 0→0 | 0→0 | 0/0→0/0 | 66,185→66,185 | 6→6 | 6→6 | 6→6 |
| 3 閲覧済み地域へ復帰 | 0→0 | 0→0 | 0→0 | 0→0 | 11/0→11/0 | 0→0 | 0→0 | 0→0 | 0→0 |
| 4 ズームイン/アウト | 25→25 | 25→25 | 0→0 | 0→0 | 11/0→11/0 | 531,591→531,591 | 25→25 | 25→25 | 25→25 |
| 5 2D/3D切替（2回開閉） | 36→36 | 36→36 | 0→0 | 0→0 | 31/0→31/0 | 745,106→745,106 | 36→36 | 36→36 | 36→36 |
| 6 通常再読み込み（10分後） | 3→1 | 0→0 | 3→1 | 0→0 | 0/11→0/13 | 0→0 | 3→1 | 3→1 | 0→0 |
| 7 ブラウザ再起動後再訪問（2時間後） | 14→1 | 0→0 | 14→1 | 0→0 | 0/0→0/13 | 0→0 | 14→1 | 14→1 | 0→0 |
| 8 部分更新（overlayのみ・2時間後） | 50→2 | 37→2 | 13→0 | 0→0 | 2/0→2/48 | 3,069,004→2,175,511 | 50→2 | 50→2 | 37→2 |
| 参考: 即時再読み込み（15秒後） | 0→1 | 0→0 | 0→1 | 0→0 | 0/14→0/13 | 0→0 | 0→1 | 0→1 | 0→0 |
| **合計（参考含む）** | **148→86 (-41.9%)** | **118→83** | **30→3** | **0→0** | 55/25→55/87 | **10,235,000→9,341,873 (-8.7%)** | **148→86** | **148→86** | **118→83** |

- シナリオ8の転送バイトは更新された overlay 本体 2.17 MB が支配的。旧実装は overlay 更新で manifest の `generatedAt` が変わり、可視タイル 11 枚と 3D の hm 等も再取得（+893,493 bytes、+35 の 200、+13 の 304、+48 Worker/R2）。
- シナリオ7では、旧実装は期限切れの 11 タイル + overlay + network + manifest を 304 再検証（14 Worker/R2）。新実装は manifest の 304 のみで、バージョン付き地図データはディスクキャッシュから復元（13 hits）。
- 参考行の即時再読み込みだけは旧実装が `manifest max-age=60` で 0 リクエスト、新実装が更新確認のため manifest 304 を 1 回発生させます。これは「manifest を更新確認先とし `private, no-cache` にする」契約による意図した差分です（旧実装は最大60秒古い manifest を返し得る）。
- 初回・新規地域・ズーム・2D/3D切替はデータ取得量が本質的に同じため横ばい。2D/3D切替では 31 回のメモリキャッシュヒット（同一 URL 再利用）を確認。
- 404 は通常操作で 0 件。negative cache は 404 が発生した場合に再取得を止めます。
- 転送バイトは非圧縮の実ファイルサイズで比較（Cloudflare の Brotli 圧縮後サイズではない）。

### 未検証（実ブラウザ・実環境）

- Chromium/Firefox 実機の DevTools（Disable cache 無効）での HTTP リクエスト数・304・メモリ/ディスクキャッシュヒット・実転送バイト
- 初期表示時間、2D/3D 描画 FPS、ブラウザ heap、GPU/JS メモリ使用量
- Cloudflare 本番/ステージングの Worker analytics・R2 読み取り課金メトリクス
- 実 R2 での条件付き GET（`onlyIf.etagDoesNotMatch`）の本文非転送挙動（Workers 型定義・Miniflare 実装で確認済みだが実 R2 未検証）
- Discord 認証・公開判定・SSE・15秒 HTTP fallback・Estimate/Measured の実環境回帰（既存自動テストは通過）

手動検証手順は既存の [phase6-manual-test-guide.md](./phase6-manual-test-guide.md) / [phase7-verification-and-manual-tests.md](./phase7-verification-and-manual-tests.md) に準拠し、DevTools Network で `/manifest.json` のみ 304、`/v/...` が `(disk cache)` / `(memory cache)`、`/manifest.json` が `private, no-cache`、`/v/...` が `private, max-age=31536000, immutable` であることを確認します。

## 4. データ更新・公開・復元手順

### 4.1 通常生成・公開

```bash
npm run generate                 # 変更が無ければ finalize_manifest は unchanged
npm run sync:r2                  # 要 R2_* 認証情報
```

`sync_r2.mjs` の公開順序:

1. ローカル `manifest.json` を最終化（versions / manifestVersion / 安定 generatedAt）。
2. 変更のある versioned オブジェクト（`v/<version>/...`）を並列アップロード。
3. 旧クライアント互換の unversioned オブジェクト（`tiles/...` 等）を並列アップロード。
4. `_manifests/<manifestVersion>.json` をアップロード。
5. **最後に** `manifest.json` を concurrency 1 でカットオーバー。
6. 成功後に期限外の旧 versioned / 旧 manifest archive / 削除済み旧キーを prune。

- 途中で失敗した場合、`manifest.json` は旧版のまま。versioned オブジェクトは旧版を上書きしない。再実行すると state の進捗から再開。
- `r2.versionRetentionGenerations`（デフォルト 1）で「現行 + 直前 1 世代」を保持。2 世代以上前の versioned / archive は成功後に削除。
- 大規模削除ガード: 旧 unversioned キーの消失が 35%（最低50件）を超える場合は中止。意図的なら `--allow-mass-delete`。
- 新旧混在防止: 新ビューアは manifest 読込後に versioned URL のみを使う。閲覧中に新 manifest が公開されても、旧ページは保持された旧 versioned URL を使い続け、リロードで新版に切り替わる。1 世代前は保持されるため通常の更新中閲覧は安全。

### 4.2 部分更新ケースの検証結果

| ケース | 期待・確認 |
|---|---|
| 変更なし | versions / manifestVersion / generatedAt 不変。sync は versioned/legacy/manifest とも 0 upload（テストで確認）。 |
| overlay のみ変更 | overlay のみ新 version。tiles/elevation/buildings/terrainTextures/network の version と既存キャッシュ URL は不変。 |
| 地図タイルのみ変更 | tiles のみ新 version。elevation/buildings/ground/overlay/network は不変。 |
| 3D 建物のみ変更 | buildings のみ新 version。ground/terrainTextures は不変（`encode_ground_webp` が bldg index timestamp を変えない）。 |
| 一部アップロード失敗 | manifest 未更新のまま旧 manifest が有効。次回再実行で残りをアップロード。 |
| 閲覧中の新バージョン公開 | 現行版 manifest を読んだタブは旧 versioned データを継続利用（直前世代保持）。 |
| 旧バージョンへのロールバック | `node generator/sync_r2.mjs --rollback-to <manifestVersion>`。archive manifest の整合性・全 versioned 必須オブジェクト存在（タイル/標高/建物 index+bin/ground/overlay/network）を確認し、legacy 互換キーも対象 versioned データから復元してから `manifest.json` を最後に戻す。失敗時は manifest 未変更。旧版データは削除しない。保持期間外の version はロールバック不可。詳細は 8.1。 |

### 4.3 初回移行時の互換性

- 新 Worker は versioned / legacy 両ルートを提供。先に Worker を展開すれば旧 manifest（versions なし）でも旧フロントは従来どおり動作。
- 旧フロントは新 manifest の追加フィールドを無視し、unversioned キーを使う。移行中の初回 sync では unversioned キーも更新されるため、旧フロントの開きっぱなしタブは移行完了後にリロードを推奨。
- legacy キーはバージョンなし可変のため旧クライアントの完全な新旧非混在は保証しない（新ビューアは versioned で保証）。旧クライアントの十分な移行期間後に legacy アップロードを停止する案は将来の削減余地。

## 5. R2 保存容量と Free 枠への影響

実測 `dist/`（2026-12-17 時点）: 合計約 **115.1 MB / 4,281 objects**（tiles 85.9 MB/2,402、hm 6.5 MB/795、bldg 10.1 MB/541、ground 7.2 MB/540、overlay+network 5.4 MB/2、manifest 7 KB）。

| 構成 | 容量概算 | オブジェクト数概算 |
|---|---:|---:|
| 現行 legacy のみ | 115.1 MB | 4,281 |
| legacy + 現行 versioned（移行後通常） | 230.3 MB | 8,562 |
| + 直前 1 世代 versioned 保持（全層変更の最悪値） | 345.4 MB | 12,842 |

- R2 Free 枠は 10 GB-month ストレージ / Class A 1M writes/month / Class B 10M reads/month。最悪 345 MB は約 3.5% で、既存の R2 サブスクリプション（Free 枠内、price 0）の範囲。追加の有料プラン・新規バケットは不要。
- 初回移行の書き込みは約 8.56k Class A（1M の約 0.86%）。通常の未変更 sync は 0 書き込み。タイル全更新時でも versioned+legacy 約 4,806 writes（約 0.48%）。Free 枠を圧迫しません。
- 容量削減案: 旧クライアント互換キーを将来廃止すれば約 50% 削減。現時点では旧 manifest 互換・既存短期キャッシュ仕様維持のため保持します。

## 6. テスト・検証結果

- `npm run typecheck`（Worker TypeScript）: PASS
- `python3 -m py_compile generator/render_regions.py generator/extract_overlay.py generator/extract_network.py generator/build_buildings.py generator/build_ground_tex.py`: PASS
- `npm test`: **150 tests / 150 pass**（Phase 8 追加 8 テスト含む）
  - 追加: `test/phase8-cache.test.mjs`
    - 層別コンテンツハッシュ独立性・未変更 manifest 不変・CLI finalizer
    - 同期 plan の versioned/legacy/archive キーと manifestVersion 改ざん拒否
    - retention ポリシー・部分アップロード失敗時の旧 manifest 維持・再開・prune・ロールバック（mock S3）
    - Worker キャッシュヘッダ契約・ETag 304 本文非読み取り・HEAD・404 no-store・認証 401/Clear-Site-Data・live no-store
    - フロント URL ビルダー（v2 / 旧 manifest / 不正 version フォールバック）と最適化配線
    - 3D 404 negative cache
- 実データでの generator 安定性確認: `extract_overlay.py` / `extract_network.py` を同一 world で 2 回実行し、SHA-256 と mtime が不変であることを確認。
- local_preview_server で versioned tile の 200 immutable / 304 / 404 and legacy 3600 を確認。
- 既存回帰: Hybrid・SSE・15秒 HTTP fallback・Estimate/Measured・路線/駅/発車案内/乗換案内・2D/3D・Discord認証/公開判定・SDK・favicon/列車一覧アイコンの既存テストすべて通過。

## 7. 本番反映計画（承認後）

1. staging Worker（`worker/wrangler.staging.toml`）へ新 Worker をデプロイし、既存 staging R2 は書き換えず versioned ルートの 404/認証/ヘッダ・legacy ルート回帰を確認（本番 R2 試験データアップロードなし）。
2. staging 用の既存テスト環境で新フロントを実ブラウザ検証（DevTools Disable cache 無効、上記 7 シナリオ、heap/描画時間）。試験用 R2 データの配置・容量・撤去は 8.5 の分離 prefix / 専用バケット案に従い、承認された場合のみ実施。
3. 検証結果と移行計画の承認後、本番 Worker `rail-map` を更新（既存 bindings/secrets/auth 設定は不変）。
4. 本番 R2 へ `sync:r2` で初回 versioned 公開（Phase 1 versioned → legacy → manifest カットオーバー）。Cloudflare analytics で requests/errors/CPU、R2 Class A/B を監視。
5. 問題時は Worker を旧 version にロールバック（旧 Worker は legacy キーを参照、または新 Worker のまま `--rollback-to <previousManifestVersion>`）。`manifest.json` は旧版でもデータ削除は行わない。
6. main マージ・正式リリースは別途承認。


## 8. 追加検証（2026-12-17・実ブラウザ / 復旧・ロールバック / 長期キャッシュ）

実施環境: headless Chromium `156.0.8078.4`（Playwright core 1.64.1、SwiftShader WebGL、1440×900 DPR 1、Linux x86_64、Node `v26.15.0`、`LD_LIBRARY_PATH=/tmp/opencode/chrome-libs/usr/lib/x86_64-linux-gnu`）。比較対象は Phase 8 直前の親コミット `9b17fed` を worktree 化した旧 Worker/フロントと、現行 `feature/phase8-map-cache`。両方ともローカル Worker アダプタ + 現行 `dist/`（manifest schema 2）で実行し、本番・staging Cloudflare リソースは使用・変更していません。秘密・セッション Cookie は結果に保存していません。

### 8.1 旧バージョン削除時の復旧処理とロールバック互換キー整合性

実装を強化し、自動テスト（mock S3）で以下を確認しました。

- **ロールバック前検証の完全化**: `--rollback-to <manifestVersion>` は archive manifest の `manifestVersion` / コンテンツハッシュを検証したうえで、対象 version の R2 オブジェクト一覧を全件確認する。タイル（両 format）・標高（z0 hm）・overlay・network は manifest から期待キーを列挙し、建物は `bldg/index.json` を読み込んで全 `bldg/{rx}/{rz}.bin` と全 `ground/{rx}/{rz}.webp` の存在を照合する。1 件でも欠落していれば `Cannot roll back: versioned <layer> data is incomplete` で中止し、`manifest.json` は変更しない。
- **互換キー（unversioned legacy）の整合性**: 従来のロールバックは `manifest.json` のみ戻していたため、versioned ビューアは旧版・legacy エンドポイント（旧フロント / SDK の `/data/overlay.json` 等）は新版のままという混在が発生し得た。修正後は、ロールバック対象の全 versioned オブジェクトについて legacy キーの状態 hash と比較し、差分があるものだけを対象 versioned オブジェクトから復元（Content-Type / 旧短期 Cache-Control 付き）してから `manifest.json` を最後に切り替える。未変更レイヤーは hash 一致でスキップする。復元に失敗した場合も manifest は変更しない。
- **旧バージョン削除（prune）と復旧**: 3 世代目の公開で保持期間外の versioned オブジェクトと `_manifests/<old>.json` が削除されることを確認。削除済みバージョンへのロールバックは archive 不在で安全に失敗し manifest 不変。旧データをローカルに再生成して `sync:r2` すると、同じコンテンツハッシュの versioned キー（と archive）が再アップロードされ、manifest も復旧する。旧 URL を保持した古いタブは削除後 404 `Cache-Control: private, no-store` を受け、再読み込みで現行 manifest に復帰する。
- 追加テストは [test/phase8-cache.test.mjs](/home/user/src/rail-map/test/phase8-cache.test.mjs) の `Phase 8 rollback consistency` に含まれます（legacy overlay 復元、未変更 legacy キーのスキップ、prune 後の再公開復旧、一部 versioned オブジェクト欠落時の安全な中止と修復後ロールバック）。

### 8.2 長期 private キャッシュ・ログアウト・セッション失効（実ブラウザ）

同一オリジンのローカル Worker（password 認証）で、地図読込後にログアウトまたはセッション失効させ、直前に取得したバージョン付きタイル URL（`private, max-age=31536000, immutable`）を `fetch(url, { cache: 'default' })` で再取得して確認しました。

| ケース | 旧実装（before） | Phase 8（after） |
|---|---|---|
| ログアウト後のキャッシュ済みタイル取得 | **200（キャッシュから地図データ取得可能）** | **401 `{"error":"Unauthorized"}`**（`Cache-Control: no-store`） |
| ログアウト後の遷移先 | `/auth/login`（Clear-Site-Data なし） | `/auth/login`（logout/redirect 応答の `Clear-Site-Data: "cache"` でキャッシュ消去） |
| セッション失効後の `/manifest.json` 再検証 | 401（`Cache-Control: no-store`、Clear-Site-Data なし） | 401（`Cache-Control: no-store`、`Clear-Site-Data: "cache"`） |
| セッション失効後のキャッシュ済みタイル取得 | **200（キャッシュから取得可能）** | **401（キャッシュ消去を確認）** |
| 失効後のページ再読み込み | ログインへリダイレクト | ログインへリダイレクト |

- `Clear-Site-Data` は Fetch API の `Response.headers` には公開されない（forbidden response header）ため JS からは `null` に見えますが、実ブラウザではヘッダ処理後にキャッシュ済みタイル取得が 401 になることで消去を確認しました（単体テストでは Worker 応答ヘッダの付与も検証）。
- 検証ではセッション TTL を 4 秒に設定した一時的な署名トークン（ブラウザ Cookie 自体は将来期限）でサーバー側 `exp` 失効を再現しました。
- ログアウト・401・未認証リダイレクトのいずれでも `public` キャッシュには変更していません。残存する制約は、同一 OS ユーザーのブラウザプロファイルを直接共用する場合のブラウザキャッシュであり、共用端末ではプロファイル分離またはログアウト運用（`Clear-Site-Data` 対応ブラウザ）が必要です。

### 8.3 実ブラウザ通信・キャッシュ・描画性能（headless Chromium 156 / SwiftShader）

ローカル Worker アダプタ + mock R2（ETag / 条件付き GET / R2 キー単位の実ファイル配信）で、実 `dist/` を使い、Cookie 認証・通常キャッシュ（`cacheDisabled=false`）の実ブラウザで計測しました。数値は地図データ URL（`/manifest.json`, `/v/...`, 旧 `/tiles/...` 等）に対する実 HTTP 応答（サーバー側でカウントした実ステータス）と、CDP のディスク/メモリキャッシュヒット、エンコード転送バイト数です。

| シナリオ | Before: Req (200/304/404) | After: Req (200/304/404) | Before: Cache hit (mem/disk) | After: Cache hit (mem/disk) | Before→After 転送bytes | Before→After Worker / R2 read | Before→After R2条件付き(bodyなし) |
|---|---:|---:|---:|---:|---:|---:|---:|
| 1 初回表示（キャッシュなし） | 14 (14/0/0) | 14 (14/0/0) | 0 / 0 | 0 / 0 | 5,827,030→5,827,227 | 14→14 / 14→14 | 0→0 |
| 2 新地域へ移動（ドラッグ） | 17 (17/0/0) | **14 (14/0/0)** | 0 / 0 | 0 / 0 | 448,390→**345,859** | 17→14 / 17→14 | 0→0 |
| 3 閲覧済み地域へ復帰 | 0 (0/0/0) | 0 (0/0/0) | 0 / 0 | 0 / 0 | 0→0 | 0→0 / 0→0 | 0→0 |
| 4 ズームイン/アウト | 33 (33/0/0) | 33 (33/0/0) | 0 / 0 | 0 / 0 | 830,734→831,229 | 33→33 / 33→33 | 0→0 |
| 5 2D/3D切替 | 44 (44/0/0) | 44 (44/0/0) | 0 / 4 | 0 / 4 | 483,030→483,692 | 44→44 / 44→44 | 0→0 |
| 5b 3D→2D復帰 | 0 | 0 | 0 / 0 | 0 / 0 | 0→0 | 0→0 / 0→0 | 0→0 |
| 6 通常再読み込み（65秒後） | 3 (0/3/0) | **1 (0/1/0)** | 0 / 17 | 0 / 19 | 573→189 | **3→1 / 3→1** | **0→1** |
| 7 ブラウザ再起動後再訪問（直後） | 0 (0/0/0) | 1 (0/1/0) | 0 / 14 | 0 / 13 | 0→189 | 0→1 / 0→1 | 0→1 |
| 8 部分更新（overlayのみ・65秒後） | 45 (44/1/0) | **2 (2/0/0)** | 0 / 17 | **0 / 60** | 2,898,515→**2,176,065** | **45→2 / 45→2** | 0→0 |

- シナリオ6: 旧実装は manifest/overlay/network の 3 件を 304 再検証（R2 GET 3）。新実装は manifest のみ 1 件 304、R2 条件付き GET で本文なし、バージョン付き 19 件はディスクキャッシュヒット。**変更されていない地図データへの 304 は 0 件**。
- シナリオ7: 再起動直後の再訪問は旧実装が `manifest max-age=60` の鮮度内キャッシュで 0 リクエスト（更新確認を省略し得る）、新実装は manifest を常に 1 回 304 再検証（更新確認契約）。バージョン付き地図データはディスクキャッシュから復元（13 hits）。長期公開後の旧タイル期限切れは 8.3 のプロトコル検証（2時間後: 旧 14 リクエスト→新 1）で補完。
- シナリオ8: overlay 更新後、旧実装は manifest の `generatedAt` 変化で 11 タイル + 3D の hm/ground/z0 等 44 件を 200 再取得（+1 件 304）。新実装は manifest と新 overlay の 2 件のみ 200、他 60 件は versioned immutable のディスクキャッシュヒット。転送量も約 2.90MB→2.18MB（差分 -722KB、大部分は更新 overlay 本体）。
- 404 は全シナリオ 0。console error / pageerror も全シナリオ 0。
- ヘッダ実測: manifest `private, max-age=60` → `private, no-cache`、タイル `private, max-age=3600` → `private, max-age=31536000, immutable`、ETag は同一内容で同一値。CDP は 304 再検証を `200 (fromDiskCache=false, encodedDataLength=headersのみ)` として報告するため、ステータス件数は Worker アダプタの実 HTTP 応答でカウントしました。

描画性能（参考値・SwiftShader、1440×900）:

| 項目 | Before | After |
|---|---:|---:|
| 初回表示 ready（ローカル、中央値/代表値） | 171ms | 158ms |
| 2D 静止 3 秒 | 60.00fps、median 16.7 / p95 16.8ms、long>50ms 0 | 60.00fps、16.7 / 16.8ms、0 |
| 2D JS heap（CDP JSHeapUsedSize） | 11.66MB (11,663,596B) | 11.68MB (11,683,252B)（+0.17%） |
| 3D 静止（requestAnimationFrame 監視・描画は on-demand） | 60fps、heap 15.77MB | 60fps、heap 14.95MB（-5.2%） |
| 3D 描画確認（スクリーンショット、SwiftShader） | 127,692B / mean 20.4 / std 13.48 | 127,692B / mean 20.4 / std 13.48（同一）、glError 0 / contextLost false |
| 3D 操作時フレーム（中央値 3 回） | 39.05fps、p95 66.7–83.4ms、long50 11 | 39.52fps、p95 83.3ms、long50 11（同等・SwiftShader） |

### 8.4 高速パン・ズーム時の取得抑制と操作性（実ブラウザ 3 回反復の中央値）

| 操作 | Before: 操作中リクエスト / 合計 | After: 操作中 / 合計 | Before FPS (p95, long50) | After FPS (p95, long50) | After settle〜タイル完了 |
|---|---:|---:|---:|---:|---:|
| 2D 高速ドラッグ（約 3 秒） | 12 / 17 | **0 / 14** | 59.67 (16.7ms, 0) | 59.67 (16.7ms, 0) | 214ms |
| 2D ホイール高速ズーム（12 連続） | 33 / 33 | **0 / 6** | 55.24 (33.3ms, 1) | **58.95 (16.7ms, 0)** | — |
| 3D Shift+ドラッグ高速パン（約 2 秒） | 2 / 2 | **0 / 2** | 39.05 (66.7ms, 11) | 39.52 (83.3ms, 11) | — |

- 2D 高速パン/ズーム中のリクエストは 12/33 → **0/0**。settle 後に最終可視タイルのみ取得し、2D フレーム性能は 60fps を維持（ズームは rAF 改善）。最終キャンバスは非背景ピクセル比率 0.24 / 0.22 で正常描画。
- 3D パン中のリクエストは 2→0、最終的に必要な 2 件は settle 後に取得。SwiftShader の 3D は fps 中央値同等（39.05→39.52）・50ms 超フレーム数同等。**追加検証中に、低速な SwiftShader では pointermove 間隔が 100ms を超え、settle タイマーがドラッグ中に発火してしまう問題を発見**したため、ポインタキャプチャ中はタイマー発火させず pointerup で単一 settle を予約するよう修正し（2D/3D 両方）、上記 3 回反復で操作中リクエスト 0 を確認しました。
- 操作後の最終タイル完了までの時間はローカル 2D で中央値 214ms（100ms settle + 読み込み/デコード）。操作不能・長時間ブランク・console error はありません。物理 GPU 実機での体感確認は未実施です。

### 8.5 実 Cloudflare 検証に必要な試験用 R2 データの配置方法・容量・撤去方法（提案）

> 実 Cloudflare staging 検証は 2026-12-17 に実施済み。実際の結果は 9 章を参照してください。

現行 staging Worker `rail-map-staging` は本番と同じ `rail-map-tiles` バケットを参照します（`worker/wrangler.staging.toml`）。本番 R2 を書き換えずに実 Cloudflare 検証するため、**いずれも別途承認後**に以下のどちらかを選択します。

1. **専用の staging バケット（推奨・新規 Cloudflare リソース承認が必要）**: 例 `rail-map-phase8-test` を作成し、staging 検証専用 Worker/設定の `MAP_BUCKET` をそれに向ける。本番 `rail-map-tiles` には一切触れない。
2. **既存 `rail-map-tiles` 内の隔離 prefix（新規リソース不要だが本番バケットへの書き込み承認が必要）**: prefix 例 `phase8-test/20261217/` に全オブジェクトを配置し、staging Worker の環境変数 `R2_PREFIX=phase8-test/20261217` を設定してデプロイする。Worker は `/manifest.json` 等を `<prefix>/manifest.json` から読む。**prefix は空にしない・本番ルート prefix を使わない**。

配置手順（どちらも一時 worktree で行い、本番 config / 本番 Worker を変更しない）:

```bash
# 一時 worktree と設定を分離（本番 repo の config.json は触らない）
git worktree add /tmp/rail-map-phase8-staging feature/phase8-map-cache
cd /tmp/rail-map-phase8-staging
ln -s /home/user/src/rail-map/node_modules node_modules
cp config.example.json config.json   # r2.bucket / r2.prefix / versionRetentionGenerations を試験用に設定

# データ生成例（既存 dist を使う場合は不要。合成 minimal は --box で地域を限定）
# npm run generate -- --config config.json --output ./dist-phase8-test --cache ./.cache-phase8-test --box -2,-1,-3,-2 --workers 4

# R2 認証は既存環境変数（R2_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY）を使用
R2_BUCKET=<test-bucket-or-approved-bucket> npm run sync:r2
```

- 配置レイアウトは通常公開と同じ: `<prefix>/manifest.json`、`<prefix>/v/<layer-version>/...`、`<prefix>/tiles|hm|bldg|ground|data/...`（legacy 互換）、`<prefix>/_manifests/<manifestVersion>.json`。
- staging Worker は `rail-map-staging` を再利用し、`R2_PREFIX=<prefix>` と新 Worker/assets をデプロイ（`R2_BUCKET`/bucket binding は 1 または 2 の選択に合わせる）。認証は既存 staging パスワードを維持し、本番 Worker `rail-map` は変更しない。
- 検証項目: `/manifest.json` が `private, no-cache`、`/v/...` が `private, max-age=31536000, immutable`、未認証 `/v/...` が 401、Cloudflare analytics で Worker/R2 読み取り削減、update/rollback と旧版 404 の実 R2 挙動。
- 容量と Free 枠（既存 R2 は Free 枠内 10GB / Class A 1M/月 / Class B 10M/月）:

| 配置データ | 元サイズ/object 数 | legacy+versioned+archive（初回同期） | 最大保持（現行+直前1世代） |
|---|---:|---:|---:|
| 合成 minimal（1〜4 region + overlay/network。`--box` 実データでは overlay/network が約 5.4MB を占める） | 約 5.5〜6MB / 約 100〜200 | 約 11〜12MB | 約 17〜18MB |
| フル `dist/`（2026-12-17 実測） | 115.1MB / 4,281 | 約 230.3MB / 8,563 | 約 345.4MB / 12,842 |

初回同期の Class A 書き込みは minimal なら数百件、フルでも約 8.6k 件（月 1M の 0.86%）。既存の有料プラン変更・新規バケット追加は承認なしに行いません。

撤去手順（承認後・対象 prefix を厳格に限定）:

```bash
# 1. staging Worker を試験前の構成（R2_PREFIX なし・旧コード）へ戻すか、検証用 Worker を削除
# 2. 対象 prefix のオブジェクトだけを一覧・削除（空 prefix / 本番ルートは拒否）
TEST_PREFIX="phase8-test/20261217/" R2_BUCKET="<bucket>" \
node --input-type=module <<'EOF'
import { S3Client, ListObjectsV2Command, DeleteObjectsCommand } from '@aws-sdk/client-s3';
const prefix = process.env.TEST_PREFIX;
if (!/^phase8-test\/[0-9A-Za-z_-]+\/$/.test(prefix || '')) throw new Error('unsafe test prefix');
const s3 = new S3Client({ region: 'auto', endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`, credentials: { accessKeyId: process.env.R2_ACCESS_KEY_ID, secretAccessKey: process.env.R2_SECRET_ACCESS_KEY } });
let token, total = 0;
do {
  const listed = await s3.send(new ListObjectsV2Command({ Bucket: process.env.R2_BUCKET, Prefix: prefix, ContinuationToken: token }));
  const keys = (listed.Contents || []).map((x) => x.Key);
  for (let i = 0; i < keys.length; i += 1000) {
    await s3.send(new DeleteObjectsCommand({ Bucket: process.env.R2_BUCKET, Delete: { Quiet: true, Objects: keys.slice(i, i + 1000).map((Key) => ({ Key })) } }));
  }
  total += keys.length;
  token = listed.IsTruncated ? listed.NextContinuationToken : undefined;
} while (token);
console.log(`deleted ${total} objects under ${prefix}`);
EOF

# 3. ListObjects で prefix が 0 件であることを確認。専用バケット案なら承認後にバケット自体を削除
# 4. 一時 worktree・結果・認証ファイルを整理（本番 R2/Worker/DNS/Tunnel/Minecraft は触れない）
```

### 8.6 追加検証で残る未実施・制約

- 実 Cloudflare staging / 本番 R2 での versioned 配信・条件付き GET・analytics・課金メトリクス（8.5 の承認後実施）
- 物理 GPU 実機での 2D/3D 操作感、長時間（2 時間超）の実時間 cache 期限切れ、複数利用者・高負荷
- 共用 OS ブラウザプロファイルを直接使う利用者間のキャッシュ分離（`Clear-Site-Data` はログアウト・401 で有効だが、ブラウザプロファイル自体の共用は運用で分離が必要）


## 9. Cloudflare staging 実検証（2026-12-17・承認済み範囲）

### 9.1 実施環境・境界

| 項目 | 設定・結果 |
|---|---|
| 試験 R2 バケット | **新規作成** `rail-map-phase8-test`（APAC / Standard）。本番 `rail-map-tiles`・`rail-map-sites` は未変更 |
| Worker | 既存 `rail-map-staging` を更新。Phase 8 最終コード/アセットへデプロイ（コード version `3add168a-f782-4602-9732-4212c5786216`、その後一時秘密削除で version `e6957cbb-383e-4736-97ae-49e0ecdb6a2a`） |
| 認証・vars | 既存 staging password 認証を維持。`MAP_PASSWORD` / `SESSION_SECRET` / `LIVE_UPSTREAM_SECRET` の 3 secret のみ（一時アップロード用 secret は削除済み）。`DEFAULT_TRAIN_MODE=hybrid`、`SESSION_TTL_SECONDS=3600`、`TILE_CACHE_SECONDS=3600`、Named Tunnel の live/vehicles/stream URL を維持 |
| Node origin / Tunnel | 既存 staging origin `127.0.0.1:8790` / Named Tunnel `railmap-sse-staging.liquidcatmofu.dev` を変更なしで利用 |
| データ | フル `dist/`（4,280 versioned + 4,280 legacy + archive + manifest）。保持世代は現行＋直前1世代 |
| 本番環境 | 本番 Worker `rail-map`・本番 R2・DNS・Tunnel・Minecraft/MOD/mcww・Node 本番 origin は変更なし |
| 一時ハーネス | Cloudflare 内部 R2 API のレート制限（約4 ops/s）を避けるため、検証中のみ staging Worker に secret 保護の `/__phase8_test/*` アップロード経路を一時デプロイし、検証後にコード・secret を除去。本番コード/本リポジトリには含まれません |

### 9.2 事前確認（契約・使用量）

- 契約: `Teams Free Base`（price 0）、既存 `R2 Paid`（price 0）。有料プラン変更なし。
- 検証前: `rail-map-tiles` 4,281 objects / 115,147,116 bytes、`rail-map-sites` 74 objects / 27,528,327 bytes。
- Workers 24h（08:29 UTC）: 本番 4,848 / staging 3,625 / staging-estimate 19 requests。新規バケット作成前の時点で Free 枠（100,000/day）に十分な余裕（約8.5%）。
- `rail-map-phase8-test` を空の状態で作成後、初回同期から実測を開始。

### 9.3 実 R2 公開・更新・失敗復旧・世代管理・ロールバック結果

実 R2 バケット上の同期結果（`syncMapDataToR2` / `rollbackManifestInR2` を実際の R2 binding 経由で実行）:

| 段階 | 操作 | versioned upload | legacy upload | archive/manifest | prune | 結果・検証 |
|---|---|---:|---:|---:|---:|---|
| m1 初回同期 | フル `dist/` | 4,280 | 4,280 | 1 / 1 | 0 | 8,562 PUT / 230,294,962 bytes / 82.5s。manifest を最後に公開 |
| m1 再同期 | 内容変更なし | 0 | 0 | 0 / 0 | 0 | 0 PUT・0 delete、manifest のバージョン/bytes 不変 |
| m2 | 路線情報のみ更新（overlay+network） | 2 | 2 | 1 / 1 | 0 | 他4層（tiles/terrain/elevation/buildings）の version 不変。旧 m1 overlay versioned は内容・ハッシュ不変で保持 |
| m3 | 地図タイルのみ更新（z0 tile 1件差替え） | 2,402 | 1 | 1 / 1 | 3 | 他5層の version 不変。legacy tile と versioned tile の hash 一致。旧 m1 overlay は prune |
| m4 失敗注入 | 路線情報更新の overlay versioned PUT を注入失敗 | — | — | — | — | **manifest は m3 のまま**（前後で `860f926...` 不変）、state meta も m3 のまま。再試行で残りを完了 |
| m4 再試行 | 同更新を再実行 | 1 | 2 | 1 / 1 | 2,403 | manifest m4 `6c53d44...` に更新。旧 m1/m2 の archive は prune、旧 m1 tile/overlay URL は 404 `private, no-store` |
| m3 ロールバック | `--rollback-to m3` | — | restored 2 / skipped 4,278 | — | 0 | 対象 versioned 全件検証後、legacy overlay/network を m3 内容へ復元して manifest を m3 `860f926...` に切替。legacy/versioned hash 一致（overlay/network/tile）、cache-control も legacy 短期 / versioned immutable を維持 |
| m4 ロールフォワード | ローカル m4 を再同期 | 0 | 2 | 0 / 1 | 0 | m4 `6c53d44...` に復帰。legacy overlay/tile hash が m4 versioned と一致 |
| m5（ブラウザ検証中） | overlay のみ部分更新 | 1 | 1 | 1 / 1 | 3 | 変更層のみ。ブラウザ再読み込みは manifest+overlay の2リクエストのみ |
| m6 / m7（ブラウザ検証中） | buildings のみ更新を2回（旧 m4 buildings を削除させる） | 541 / 541 | 1 / 1 | 1 / 1 | 2 / 542 | m4 の buildings version が prune され、旧世代 404 検出・更新案内・手動更新復旧を実ブラウザで確認 |
| 最終状態 | m7 `1de5806...` | 現行 versioned + 直前 buildings 世代 | legacy 互換キー | archive 2 + manifest | — | 実際の一覧: **9,104 objects / 239,953,142 bytes** |

- 同じバージョン付き URL は更新前後で同一内容を返すこと、新バージョンは別 versioned キーにのみ書き込まれること、manifest が常に最後に切り替わることを実 R2 で確認。
- 旧世代削除後の URL は `404` + `Cache-Control: private, no-store`。保持期間（現行＋直前1世代）内の前世代は 200 で保持される。
- 注: Cloudflare の `GET /accounts/{id}/r2/buckets/rail-map-phase8-test/usage` は検証終了時点で objectCount=0 を返す状態だったが、実際の R2 object list API / `wrangler r2 bucket info` の一覧では 9,104 objects / 239,953,142 bytes が存在し、Worker からの読み出しも成功。Usage summary の集計遅延/不整合として一覧 API の実測値を採用しました。

### 9.4 実 Cloudflare 実ブラウザ検証（headless Chromium 156・DevTools cache 有効）

実 staging URL `https://rail-map-staging.liquidcatmofu.workers.dev` にログインし、`Network.setCacheDisabled=false`（Disable cache 無効）の実ブラウザで計測。転送バイトは Cloudflare の実際の圧縮後ネットワーク転送量（CDP encodedDataLength）。比較は同一ローカル実ブラウザ検証（8.3/8.4）および旧実装挙動に対して行っています。

| シナリオ | 実 HTTP network Req | 200 / 304 / 404 (実測) | Cache hit (mem/disk) | 転送bytes | 備考 |
|---|---:|---:|---:|---:|---|
| 1 初回表示（キャッシュなし） | 14 | 14 / 0 / 0 | 0 / 0 | 1,190,660 | 1.19MB（Cloudflare Brotli 後）。ready 1,076ms |
| 2 新地域へ移動 | 14 | 14 / 0 / 0 | 0 / 0 | 349,225 | 新規タイルのみ |
| 3 閲覧済み地域へ復帰 | 0 | 0 / 0 / 0 | 0 / 0 | 0 | JS/HTTP キャッシュヒット |
| 4 高速ズーム（12連続wheel） | 操作中 0 / 合計 6 | 6 / 0 / 0 | 0 / 0 | 約65KB | 操作中リクエスト0、settle後6。58.99fps、p95 16.8ms、long>50ms 0 |
| 4b 高速2Dドラッグ（別途未訪問地域） | 操作中 0 / 合計 14 | 14 / 0 / 0 | 0 / 0 | — | 操作中0、settle〜tile完了262ms、60fps（median16.7 / p95 16.8ms）、最終canvas非空白 |
| 5 2D/3D切替 | 25（15件完了時点） | 15 / 0 / 0 | 0 / 1 | 162,421 | 3D terrain/bldg読み込み。glError 0、contextLost false、screenshot std 30.05 |
| 5b 3D→2D復帰 | 0 | 0 / 0 / 0 | 0 / 0 | 0 | cache再利用 |
| 6 通常再読み込み | 1 | manifest revalidationのみ | 0 / 8 | 466 | manifest のみ再検証（直接HTTPで304確認）。他キャッシュデータへの304 0件 |
| 7 ブラウザ再起動後再訪問 | 1 | manifest revalidationのみ | 0 / 13 | 471 | 永続プロファイルのディスクキャッシュから復元、manifestのみ再確認 |
| 8 overlay 部分更新後の再読み込み | 2 | manifest+overlay 200 / 0 / 0 | 0 / 12 | 410,472 | 変更なしの tiles/network/bldg等はdisk hit。旧実装相当の全タイル再取得なし |
| 旧世代削除後の旧タブ復旧 | 旧 bldg index 1件404 + manifest再確認1件 | 期待どおり | — | — | 下記 9.5 |

- 性能・メモリ（実 Cloudflare / SwiftShader 1440×900）: 2D idle **60.0fps**（median16.7 / p95 16.7ms）、JS heap **12.66MB**（3.3.2後 13.62MB）。3D idle screenshot 746,970B / mean40.5 / std30.05、glError 0。3D Shift+ドラッグ中 39.07fps（median16.7 / p95 83.4ms）。初回表示 ready 1,076ms。
- ローカル事前検証（8.3）の 65秒後/2時間相当と合わせ、**変更されていないキャッシュ済み地図データへの304は0件**（通常再読み込み・再起動後はいずれも manifest の条件付き再検証1回のみ、直接HTTP検証では manifest 304 / versioned tile 304 / HEAD 200 body 0 bytes）。
- 直接HTTP追加確認: versioned URL は `private, max-age=31536000, immutable`、manifest は `private, no-cache`、旧/未知 version は `404 private, no-store`、未認証 versioned は `401 no-store` + `Clear-Site-Data: "cache"`、`HEAD /manifest.json` と `HEAD /v/.../bldg/index.json` は 200 body0。`app.js?v=48` に 404 更新案内ロジックが含まれる。

### 9.5 旧世代削除後の画面復旧（実 Cloudflare・実ブラウザ）

m4 manifest を保持した旧タブを開いたまま m5〜m7 を公開し、m4 の buildings version を prune させました。

- 旧タブが 3D を開いた際、prune 済み `buildings` index が **404** を返した。
- フロントは通常のタイル不存在と区別するため `/manifest.json` を **1回だけ**再確認。新 manifest m7 を検出し、`#update-banner`（「新しいバージョンの地図データが公開されました。ページを更新してください。」）を表示。
- 追加待機後も manifest 再確認は **1件のまま**、`window` のロードマーカーと URL は不変で**自動再読み込みなし**（ループなし）。
- ユーザーが「更新」ボタンを押した場合のみ手動リロードし、m7 読み込み・バナー非表示・準備完了を確認。
- 通常の不存在オブジェクト（manifest 不変）は cooldown 内の単一 manifest 確認で `current_missing` となり、更新バナーを出さないことを自動テストで確認。

### 9.6 認証・ログアウト・セッション失効（実 Cloudflare）

- 未認証 `/manifest.json`・versioned `/v/...` は 401 `Cache-Control: no-store` + `Clear-Site-Data: "cache"`。
- 実ブラウザでログアウト後、直前にキャッシュしていた versioned タイルを取得すると **401**（ログアウト応答の `Clear-Site-Data: "cache"` により HTTP キャッシュ消去）。ログイン画面へ遷移。
- 4秒期限の署名トークンでセッション失効を再現: 失効後の manifest 再検証は401、キャッシュ済みタイル取得も **401**、再読み込みでログイン画面へリダイレクト。
- 長期 private キャッシュ残存リスク: ブラウザプロファイルを共用する同一 OS ユーザー間では、ログアウト・401 時の `Clear-Site-Data` が効かないブラウザや、ブラウザプロファイル自体を直接操作できる場合にキャッシュが残る可能性があります。共用端末ではプロファイル分離・ログアウト後のブラウザデータ消去を運用で徹底し、サーバー側認証・session TTL は維持します（本検証で新たな認証バイパスはありません）。
- R2 条件付き GET / HEAD: 直接HTTPで manifest 304 / versioned tile 304 / HEAD body0 を確認。Cloudflare 側でも getObject 数と 304 再検証の削減を analytics で確認（9.7）。

### 9.7 既存機能回帰（実 Cloudflare）

- **Hybrid+SSE**: `?hybridDiag=1` で `trainMode=hybrid`, `transport.mode=sse`, `sseConnects=1`, `sseOpenCount=1`, `sseEvents=4`, `sseErrors=0`、通常時 API は `/api/stream` 1本のみ（`/api/live`・`/api/vehicles` なし）。
- **15秒 HTTP fallback**: ブラウザで `/api/stream` を中断すると `transport.mode=fallback`、`sseErrors=2`、`/api/live` 1回・`/api/vehicles` 1回の fallback 取得を確認（既存の15秒周期仕様・位置推定ロジックは未変更）。
- **Estimate**: `?trainMode=estimate` で `/api/live` のみ。**Measured**: `?trainMode=measured` で `/api/live` + `/api/vehicles`。
- 検証時の staging origin は `state=stopped` / `reason=runtime_stopped`（Minecraft 稼働停止状態、`/api/stream-stats` で確認）だったため、live バッジは `○ 取得停止`、`/api/live` は `ok:false`、`/api/vehicles` は `503 VEHICLES_VISIBILITY_UNAVAILABLE` でした。これは既存 upstream 稼働状態によるもので、Phase 8 の転送・表示ロジック変更による回帰ではありません（SSE接続・fallback・各モードのリクエスト経路は正常）。
- **SDK**: `/sdk/v1/live.js` 200、`private, no-cache`、35,395 bytes、`x-railmap-sdk-major: 1`、`summarizeRoutes` 含む。**favicon**: `/favicon.svg`・`/favicon.ico` 200、`public, max-age=86400`。**地図 UI**: `app.js?v=48` 読み込み、エラーは旧世代404と upstream 503 の想定内のみ、pageerror 0。
- **自動テスト**: `npm run typecheck` PASS、Python 構文チェック PASS、`npm test` **150 / 150 pass**（404 更新復旧の単体テストを含む）。位置推定・通信仕様・mtr-utilities は未変更。

### 9.8 Cloudflare 使用量（検証前後・Free 枠）

- 検証開始前（08:29 UTC）→ 検証後（09:00 UTC 頃）:
  - 本番 Worker `rail-map`: 24h 4,848 → 4,742（通常変動、エージェントは本番未変更）。本番 R2 2バケットのオブジェクト数・容量は不変（`rail-map-tiles` 4,281 / 115,147,116 bytes、`rail-map-sites` 74 / 27,528,327 bytes）。
  - staging Worker `rail-map-staging`: 24h requests 3,625 → 15,621（検証中のデータ同期・一時アップロードハーネス・ブラウザ検証を含む。24h 合計でも 100,000/day の約15.6%、Free 枠内。ローリング24h窓のため既存通常トラフィック分が含まれる）。errors 2 → 2（増加0）。CPU P50 883µs → 438µs、P90 1,834µs → 967µs。
  - staging 推定補助 Worker: 低頻度利用のみで本検証による増加なし。
  - **R2 試験バケット**（直接 object list 実測）: 0 → **9,104 objects / 239,953,142 bytes**（現行 versioned 4,821 objects 125,011,207 bytes（うち直前 buildings 世代 541 objects 10,091,823 bytesを含む）+ legacy 4,280 objects 115,147,116 bytes + archive 2 + manifest 1）。R2 操作（検証期間中の GraphQL 集計、テストバケット）: PutObject **14,382**（responseObjectSize 合計 420,644,211 bytes）、DeleteObjects 31、DeleteObject 4、GetObject **256回 / 46,682,715 bytes**、HeadObject 4、HeadBucket 9、ListObjects 116、PutBucket 1、ReportUsageSummary 3。既存の R2 バケット操作は本検証で増加なし。
  - 参考: 初回同期は 8,562 PutObject / 230MB。更新は overlay のみ 4 PUT、tiles 更新 2,405 PUT（96MB）、buildings 更新 541 PUT（10MB）と変更層に比例。Cloudflare の `r2/buckets/.../usage` 集計は検証終了時点で新バケットを 0 と返す遅延/不整合があったため、object list API 実測を採用しました。
- 有料プラン変更・新規 Workers/R2 以外のリソース作成・本番変更はありません。試験バケットと staging 環境は承認境界に従い**撤去せず維持**しています。

### 9.9 本番移行・ロールバック確定手順（承認後）

1. 本番反映前に運用者承認: 本ドキュメントと staging 実測（3add168a/e6957cbb、テストバケット 9,104 objects/240MB）を提示。
2. 本番 Worker `rail-map` の更新承認後、新 Worker（versioned + legacy 両対応、404 更新案内含む）をデプロイ。既存 Discord auth / guild / role / secrets / custom domain / R2 bindings は変更しない。先に staging で最終確認した同一コード/アセットを使用。
3. 本番 R2 (`rail-map-tiles`) への初回 Phase 8 sync は別途承認後に実施（既存 `r2.env` の地図用トークンを使用）。初回は versioned 4,280 + legacy 4,280 + archive/manifest を書くため約230MB増・約8.6k Put。既存 R2 は既に4,281 objects/115MBで、合算約345MB以内（Free/既存R2枠内、有料プラン変更なし）。既存 production `rail-map-tiles` は本検証中どおり未変更。sync は manifest を最後に公開し、未変更再実行は0 upload。
4. 定期更新（systemd timer）は既存 `npm run generate` → `npm run sync:r2` のまま。更新は変更層のみ versioned 追加＋legacy 更新＋manifest cutover、旧世代は `versionRetentionGenerations=1` で prune。
5. 本番検証: Cloudflare analytics で staging と同様に manifest 以外の304が原則0、Worker/R2 reads 削減、404 旧世代→更新バナー、ログアウト/401 Clear-Site-Data、Hybrid/SSE/fallback/Estimate/Measured を確認。
6. ロールバック: Worker は `wrangler deployments` で旧 version に戻す（旧コードは legacy キーを読む。切り戻し中も legacy キーは現行内容）。データは `node generator/sync_r2.mjs --rollback-to <前回 manifestVersion>`（archive/versioned 全件検証 + legacy キー復元 + manifest 切替）。保持期間外はロールバック不可のため即時復旧は再生成/sync。本番 R2 データは削除しない。
7. 本番安定後に staging Worker/試験バケットの撤去は別承認。今回の承認範囲では撤去しません。

### 9.10 staging 確認 URL

- URL: `https://rail-map-staging.liquidcatmofu.workers.dev`（既存 staging パスワード認証。認証情報はリポジトリ/ドキュメントに記載しない）
- 現在の manifest: m7 `1de58065556407fb6d8e3f786efede96`（versioned/legacy 両方稼働、current + previous buildings 世代を保持）
- 注意: 検証時点で staging origin の Minecraft は `stopped` のため、リアルタイム列車は取得停止表示になります。地図キャッシュ・更新案内・認証・SSE接続/fallback は確認可能です。

## 10. 2D ズームレベル切替のシームレス描画とヒステリシス（2026-12-17 追加）

対象: `worker/public/app.js` の 2D タイル描画（`pickZoomLevel` / `getTile` / `drawParentFallback` / `evictOldTiles` / `frame`）、新規 `worker/public/routing/tile-zoom.js`、`worker/public/index.html`（`app.js?v=49`）。Hybrid / SSE / 3D / 路線 / 列車追従 / 位置推定 / mtr-utilities / 通信仕様は変更していません。

### 10.1 原因（実装調査）

1. **操作中の `null` を「描画不要」と扱っていた**: Phase 8 の取得抑制中、`getTile()` は未キャッシュのタイルについて意図的に `null` を返していましたが、`frame()` が `const entry = getTile(...); if (!entry) continue;` としていたため、親・子のキャッシュがあっても描画自体をスキップし、背景色だけになっていました（ズーム操作中のタイル消失）。
2. **ズームアウト用の子フォールバックが無かった**: 旧 `drawParentFallback()` は粗い親（`z+1` 以上）の切り出しのみで、細かい子（`z-1` 以下）を正しいワールド座標へ縮小描画する処理がありませんでした。ズームアウト時は新しいターゲットタイルが届くまで全面背景になっていました。
3. **境界付近のズームレベルヒステリシスが無かった**: `pickZoomLevel()` は毎回 `floor(log2(1/scale))` をそのまま返すため、境界付近の微小なホイール揺れでターゲットの z が往復し、フォールバック対象・取得タイミング・キャッシュ内容が頻繁に切り替わっていました。
4. **フォールバック使用中のタイルが保護されていなかった**: LRU は loading/ready の 2 区分のみで、描画に使っている親・子タイルの使用時刻も更新していませんでした。キャッシュ上限超過時にフォールバック中のタイルが古い ready と同列に追い出され得ました。

### 10.2 修正内容

- **描画優先順位**: ターゲット z の cached ready タイル → cached parent（`z+1` 以上の粗いタイルを正しい象限で切り出し） → cached child（`z-1` 以下の細かいタイルを `tx*2+dx / ty*2+dy` の 2×2 象限へ再帰的に縮小描画） → 背景色。`getTile()` が抑制中・不存在・エラーで `null` / 非 ready を返しても、必ず親・子フォールバックを試します。親・子はターゲットタイル単位で混在可能で、ワールド座標は `manifest.tileSize * (1 << z)` とカメラ変換に一致します。
- **フォールバックのみの通信なし**: `drawParentFallback` / `drawChildFallback` は `tileCache` の参照と `ctx.drawImage` のみで、`fetch` を呼びません。Phase 8 の高速操作抑制（settle まで新規取得しない）は維持し、settle 後の `getTile()` が最終可視タイルのみ取得します。
- **段階的置換**: 既存の `getTile()` は画像デコード完了ごとに `entry.state='ready'` として `scheduleRender()` するため、全タイル完了を待たず、decode 済みタイルから順にターゲット描画へ置き換わります。クロスフェードアニメーションや全画面用の追加キャンバス・大規模別キャッシュは追加していません。
- **ズームレベルヒステリシス**: 新規 `worker/public/routing/tile-zoom.js` の純粋関数 `pickHystereticZoomLevel()` を追加。`raw = log2(1/scale)` を manifest の `zoomMin..zoomMax` にクランプし、境界付近 ±0.2 raw bit（スケール比で約 ±14.9%）は現行レベルを維持、2 レベル以上の急変では直接目標レベルへ切替します。これは**タイルレベル選択だけ**に作用し、`scale` の範囲・ホイール/ピンチのズーム中心計算・マウス操作は変更していません。
- **キャッシュ保護と正常復帰**: フォールバック描画時に `entry.ts = now` と `fallbackLastFrame = tileRenderFrame` を更新し、`evictOldTiles()` は「通常 ready → 直近フォールバック使用中 → loading」の順で追い出すよう変更（loading 優先は従来どおり、既存の上限 48〜128 タイル・`abort()`・`ImageBitmap.close()` は維持）。新しいターゲットタイルが ready になってフォールバックが使われなくなると数フレームで通常 ready 扱いへ戻り、通常の LRU 追い出しに復帰します。
- **キャッシュバストとテスト**: `index.html` の `app.js?v=49` 更新。`test/zoom-fallback.test.mjs` にヒステリシス境界/多段ジャンプ/クランプと、描画優先順位・子フォールバック座標・フォールバック内非 fetch・eviction 保護/`bmp.close()`・Phase 8 抑制維持のテストを追加。既存 `test/phase8-cache.test.mjs` / `test/source-icons.test.mjs` の `v=49` 期待値を更新。

### 10.3 ローカル実ブラウザ検証（変更前 61468a7 → 変更後）

実施環境は 8 章と同じ headless Chromium `156.0.8078.4` / Playwright core 1.64.1 / SwiftShader / 1440×900 DPR 1 / ローカル Worker アダプタ + 現行 `dist/`（manifest schema 2）。変更前は `61468a7` の worktree `/tmp/opencode/rail-map-zoom-baseline`、変更後は現行 working tree で同一シナリオを実行しました。ハーネスは `/home/user/minecraft/phase8-20261217/scripts/phase8-zoom-browser.mjs`、生データは `/home/user/minecraft/phase8-20261217/results/zoom-browser-results.json` です。

計測方法（本番コードは変更せず、ローカル検証用にのみ ad-hoc 計測スクリプトを注入）:

- **タイル被覆率 `tileCoverage`**: `ctx.drawImage` のうち 512×512 `ImageBitmap`（実タイル描画）の転送先矩形をビューポートへクリップして面積を合算し、画面比を毎 rAF で記録。地図タイル自体の透明/未探索領域に影響されず、ターゲット・親・子フォールバックの実描画面積を示します。停止状態の前後カバレッジの大きい方を基準に、**重大タイル消失フレーム**を「タイル被覆率が基準の 10% 未満になったフレーム」と定義しました。
- **空白面積比**: 計測用コンテキストのみ背景 `#0d1117` をマゼンタ `#ff00ff` に置換して canvas を 72×45 に縮小サンプリングし、背景色の割合を算出（地図タイルの透明/未探索領域も背景に含むため、静止時でも約 0.50〜0.56 になります）。連続スクリーンショットは実色のまま別コンテキストで取得しています。
- **ネットワーク**: CDP Network の実リクエスト（`cacheDisabled=false`、各シナリオ新規コンテキスト + キャッシュクリア）を Node 時刻で集計。操作中リクエストは入力開始〜入力終了の開始時刻で判定。
- **レイテンシ/失敗/デコード待ち**: ローカル Worker アダプタで対象タイル応答を 200/500/1000ms 遅延、503 失敗を注入。デコード待ちはページ側 `createImageBitmap(blob)` を検証時のみ 850ms 遅延。キャッシュ上限検証はオフスクリーンの z0 タイルを既存 `getTile()` で 82 枚先読みしてキャッシュを 94 枚（94 MiB）にし、650ms 遅延で新 z3 タイルを 12 枚 loading にしました。旧世代 404 はサーバー side で manifest の tiles version を更新し旧 version を 404 にしました。

#### 10.3.1 描画・フレーム性能比較

`Before → After`。FPS は遷移中の rAF 区間（`fps / p95 ms / 50ms超フレーム数`）。全シナリオで console error / pageerror は 0、long>50ms は 0 でした。

| シナリオ | 重大タイル消失フレーム (ms) | 最小 / 平均タイル被覆率 | 最大 / 平均空白面積比 | FPS (p95) |
|---|---:|---:|---:|---:|
| 初回表示（キャッシュなし） | — | — | — | idle 60.0→60.0 |
| ズームイン（z3→z2, .105→.150） | 12 (217) → **0 (0)** | 0.000 / 0.815 → **1.000 / 1.000** | 0.952 / 0.543 → **0.552 / 0.453** | 59.10 (16.8) → 58.18 (16.8) |
| ズームアウト（z2→z3, .160→.105） | 17 (283) → **0 (0)** | 0.000 / 0.756 → **0.819 / 0.964** | 0.956 / 0.628 → **0.589 / 0.535** | 60.01 (16.7) → 59.16 (16.8) |
| 多段高速ズーム（z3→z1, .10→.32, 連続wheel） | 32 (583) → **0 (0)** | 0.000 / 0.605 → **1.000 / 1.000** | 0.947 / 0.545 → **0.483 / 0.303** | 57.18 (16.8) → 57.11 (33.3) |
| 境界反復（z2/z3 境界 .118↔.128、19イベント） | 34 (584) → **0 (0)** | 0.000 / 0.694 → **1.000 / 1.000** | 0.957 / 0.636 → **0.507 / 0.489** | 57.92 (16.8) → 58.84 (16.8) |
| 高速パン+ズーム複合 | 45 (800) → **0 (0)** | 0.000 / 0.646 → **1.000 / 1.000** | 0.982 / 0.693 → **0.573 / 0.543** | 58.17 (16.8) → 57.54 (16.8) |
| レイテンシ 200ms（z2→z3） | 27 (467) → **0 (0)** | 0.000 / 0.620 → **0.819 / 0.939** | 0.956 / 0.679 → **0.589 / 0.543** | 59.32 (16.8) → 59.34 (16.7) |
| レイテンシ 500ms | 46 (767) → **0 (0)** | 0.000 / 0.521 → **0.819 / 0.910** | 0.956 / 0.718 → **0.589 / 0.554** | 60.00 (16.7) → 60.00 (16.7) |
| レイテンシ 1000ms | 76 (1267) → **0 (0)** | 0.000 / 0.428 → **0.819 / 0.893** | 0.956 / 0.755 → **0.589 / 0.561** | 60.00 (16.7) → 60.00 (16.8) |
| デコード待ち 850ms | 67 (1117) → **0 (0)** | 0.000 / 0.422 → **0.819 / 0.902** | 0.956 / 0.773 → **0.589 / 0.558** | 60.00 (16.7) → 60.00 (16.7) |
| 取得失敗 503（失敗継続） | 51 (850) → **0 (0)** | 0.000 / 0.215 → **0.819 / 0.873** | 0.956 / 0.845 → **0.589 / 0.550** | 60.00 (16.7) → 59.10 (16.8) |
| キャッシュ上限 eviction（上限96） | 50 (850) → **0 (0)** | 0.000 / 0.546 → **0.387 / 0.716** | 0.954 / 0.700 → **0.762 / 0.623** | 58.92 (16.8) → 58.20 (16.8) |
| 旧世代削除 404（更新バナー） | 15 (267) → **0 (0)** | 0.000 / 0.924 → **1.000 / 1.000** | 0.958 / 0.465 → **0.552 / 0.426** | 59.40 (16.8) → 59.40 (16.8) |

- 変更前は操作中の `null` スキップとズームアウトの子フォールバック欠如により、全ズーム/パン/遅延/デコード待ち/失敗/上限/404 シナリオで画面のタイル描画が一時的に 0 になっていました（重大タイル消失）。変更後は全シナリオで重大消失 0 フレームで、最低でも直前ビューポートのキャッシュ領域（.819 等）を維持し、ターゲット ready ごとに 1.000 へ段階的に復帰します。
- 変更後の `incomplete`（被覆率 <95%）フレームはレイテンシ 200/500/1000ms で 35/76/136、デコード待ち 66、失敗 46 と、遅延時間に比例して残りますが、これは新規に画面外から入る領域を全タイル取得完了までフォールバック領域（.819）で埋めている正常な過渡状態です（重大消失は 0）。
- 性能は median 16.7ms 前後・FPS 57〜60 を維持し、long>50ms は前後とも 0。変更後は多段ズーム境界で p95 が 33.3ms になるフレームがありましたが、平均 FPS は 57.18→57.11 と同等で、体感の持続的低下はありません。物理 GPU / 高リフレッシュ実機での体感確認は未実施です。
- 初回表示性能: ready **192→137ms**、初タイル ready **285→265ms**、全可視タイル安定 **865→841ms**、ネットワーク **15（タイル12）→15（タイル12）で不変**、idle 60fps、キャッシュ 12 枚 / 12.0 MiB で不変。初回表示の通信・キャッシュ挙動に回帰はありません。

#### 10.3.2 ネットワーク・キャッシュ・メモリ比較

| シナリオ | ネットワーク Req (Before→After) | タイル Req (Before→After) | 操作中 Req (Before→After) | 最終キャッシュ枚数/推定decodeメモリ (Before→After) | JS heap (Before→After, MiB) |
|---|---:|---:|---:|---:|---:|
| 初回表示 | 15→15 | 12→12 | 0→0 | 12 / 12.0MiB → 12 / 12.0MiB | 11.2→11.3MiB（CDP JSHeapUsedSize） |
| ズームイン | 24→24 | 24→24 | 0→0 | 36 / 36.0MiB → 36 / 36.0MiB | 20.8→20.7MiB |
| ズームアウト | 12→12 | 12→12 | 0→0 | 36 / 36.0MiB → 36 / 36.0MiB | 21.0→21.0MiB |
| 多段高速ズーム | 18→18 | 18→18 | 0→0 | 30 / 30.0MiB → 30 / 30.0MiB | 11.6→11.5MiB |
| 境界反復 | **29→0** | **29→0** | 0→0 | 41 / 41.0MiB → **12 / 12.0MiB** | 19.4→18.9MiB |
| 高速パン+ズーム | 20→20 | 20→20 | 0→0 | 32 / 32.0MiB → 32 / 32.0MiB | 14.5→14.8MiB |
| レイテンシ 200ms | 12→12 | 12→12 | 0→0 | 36 / 36MiB → 36 / 36MiB | 20.7→21.4MiB |
| レイテンシ 500ms | 12→12 | 12→12 | 0→0 | 36 / 36MiB → 36 / 36MiB | 21.4→21.6MiB |
| レイテンシ 1000ms | 12→12 | 12→12 | 0→0 | 36 / 36MiB → 36 / 36MiB | 22.0→21.7MiB |
| デコード待ち 850ms | 12→12 | 12→12 | 0→0 | 36 / 36MiB → 36 / 36MiB | 21.0→21.2MiB |
| 取得失敗 503 | 12→12 (503) | 12→12 | 0→0 | 36 / ready24+err12 24MiB → 同 | 20.7→20.6MiB |
| キャッシュ上限 | 12→12（先読み82含め94→85） | 12→12 | 0→0 | 94→85 枚 / 94→85MiB（上限96） | 19.1→18.6MiB |
| 旧世代削除 404 | 25→25（404:24, manifest再確認1） | 24→24 | 0→0 | 旧z3 12 + 新z2 24 = 36 / 36MiB | — |

- **Phase 8 の通信削減は非回帰**: 全シナリオで操作中リクエストは前後とも 0。変更後の合計ネットワーク数は変更前以下（境界反復は 29→0、他は同数）。フォールバック描画は fetch を一切行わず、フォールバック専用の追加リクエストは 0 件です。
- **境界反復のヒステリシス効果**: 旧実装は .118↔.128 の揺れで z3/z2 を往復し 29 リクエスト（キャッシュ 41 枚 / 41 MiB）でしたが、変更後は z3 を維持して **0 リクエスト**、キャッシュ 12 枚のまま。タイル被覆率も 1.000 を維持しました。
- **キャッシュ上限 eviction**: 上限 96 枚（1440×900 の既存式）。先読み後 94 枚・ready 94・推定デコードメモリ 94 MiB。遅延付き z3 新規 12 枚 loading 時に、変更後は可視 z2 フォールバック 12 枚が `recentFallback` として保護され、オフスクリーンの古い z0 21 枚が先に追い出され `size=85 / ready=73 / loading=12`（上限以下）。新タイル ready 後は全 85 枚 ready・`recentFallback=0` となり通常 LRU に復帰しました。旧実装はフォールバック保護なしで同じ上限内の eviction 自体は行いますが、タイル消失は 50 フレーム（850ms）でした。JS heap は 19.1→18.6MiB で増加なし。追加キャンバス・別キャッシュはありません。
- **旧世代削除 404**: 旧 z2 タイル 24 件が 404 でも `/manifest.json` 再確認は単一 flight の 1 件のみ、更新バナー表示（入力終了後約 251ms）、自動リロードなし（マーカー保持）、ユーザーの「更新」操作後に新 manifest（tiles version `9...9`）で ready 復帰を確認。変更前後で同じ挙動で、回帰なし。503 失敗は 12 件の error エントリとして記憶され、フォールバック表示を維持しつつ更新バナーは出ません（404 と 503 の区別維持）。

#### 10.3.3 変更前後の連続スクリーンショット

変更前後の同一操作（ズームアウト→ズームイン→ドラッグ+ズーム複合）を約 55ms 間隔で連続撮影しました（実色、1440×900）。変更前は遷移中に地図タイルが消えて背景・ベクトル線のみになるフレームがありますが、変更後はキャッシュ済みタイル/フォールバックが継続表示されています。

- 比較コンタクトシート: `/home/user/minecraft/phase8-20261217/results/zoom-before-after/contact-sheet-before-after.jpg`（上 3 行 = 変更前、下 3 行 = 変更後）
- 連続フレーム: `/home/user/minecraft/phase8-20261217/results/zoom-before-after/before/` と `.../after/`（各 `frames.json` に時刻・マーカー）
- 比較用の再実行: `LD_LIBRARY_PATH=/tmp/opencode/chrome-libs/usr/lib/x86_64-linux-gnu ZOOM_MODES=before,after node /home/user/minecraft/phase8-20261217/scripts/phase8-zoom-browser.mjs`

- 自動テスト: `npm test` **152 / 152 pass**（新規 `test/zoom-fallback.test.mjs` と既存 Phase 8 テストを含む）、`npm run typecheck` PASS。JS 構文チェック（`app.js` / `tile-zoom.js` / `data-update.js`）も通過。

#### 10.3.4 未検証・制約

- 物理 GPU / 高リフレッシュレート実機での体感フレーム時間・GPU メモリ（SwiftShader とヘッドレス Chromium のみ）。ImageBitmap の推定メモリは論理解像度ベースで、ブラウザ/GPU 実測ではありません。
- Firefox / Safari 実機（JXL 非対応環境の WebP フォールバック経路は既存テストの範囲、今回の 2D 実ブラウザ検証は Chromium のみ）。
- 2 本指ピンチの実タッチ端末操作（ポインタ/ピンチ処理自体は未変更、今回はホイール・ドラッグ・複合操作とコード経路で確認）。
- 実 Cloudflare 回線のレイテンシ/パケットロス分布（ローカル Worker アダプタの注入遅延 200/500/1000ms とデコード遅延で代替。staging 実 URL での基本動作は 10.4 で確認）。
- 本番 Worker・本番 R2・Node origin・Minecraft への反映は本タスクの対象外で未変更。

### 10.4 既存 Cloudflare staging Worker への反映と実環境確認（2026-12-17）

- 対象は既存 `rail-map-staging` のみ。設定は `worker/wrangler.staging.toml`（テストバケット `rail-map-phase8-test` のまま）、`--keep-vars` と既存 vars を明示指定してデプロイし、secrets は指定せず維持。
- デプロイ前に `6ce80be` を commit / push 済み。アセットは新規/更新 3 件（`/routing/tile-zoom.js`, `/index.html`, `/app.js`）のみアップロード（Read 20 files、15 既存アセットは再利用）。
- 反映後 Worker version: **`130948cb-9898-432e-8859-e6601a279375`**（Message: `Phase 8 zoom seamless rendering (6ce80be)`）。
- デプロイ前後で Cloudflare API の settings snapshot と `wrangler secret list` を比較し、差分 0 を確認: bindings は `ASSETS` / `MAP_BUCKET=rail-map-phase8-test` / `AUTH_MODE=password` / `DEFAULT_TRAIN_MODE=hybrid` / 各 LIVE URL / TTL vars、secrets は `LIVE_UPSTREAM_SECRET` / `MAP_PASSWORD` / `SESSION_SECRET` の 3 件で不変。
- 本番 Worker `rail-map`・本番 R2・Node origin・Named Tunnel・Minecraft には一切操作していません（staging 確認はログイン + GET/読み取りブラウザのみ）。

実 staging URL `https://rail-map-staging.liquidcatmofu.workers.dev` での確認結果（`/home/user/minecraft/phase8-20261217/scripts/phase8-zoom-staging-check.mjs`、結果 `/home/user/minecraft/phase8-20261217/results/zoom-staging-results.json`）:

| 確認項目 | 結果 |
|---|---|
| `GET /` | 200、`app.js?v=49` 参照、`update-banner` あり |
| `GET /app.js?v=49` | 200、`pickHystereticZoomLevel` / `drawChildFallback` / `isRecentFallbackEntry` を含む |
| `GET /routing/tile-zoom.js?v=1` | 200、`pickHystereticZoomLevel` を含む |
| `GET /manifest.json`（staging データ） | 200、m7 `1de58065556407fb6d8e3f786efede96`、tiles `1d7f4e0a848d8e47387443d0cca59f91`（staging データは未変更） |
| 実ブラウザ: ズームアウト（`.16→.105`）+ タイル応答 600ms 遅延注入（実ブラウザ route 遅延、1440×900） | フレーム 175、**最小タイル被覆率 0.819 / 平均 0.945 / 最終 1.000**、タイル消失フレーム 0、fps 59.66（median 16.7 / p95 16.8ms）、タイル取得は 12 件すべて操作終了+settle 後（wheel 324ms に対し取得開始 437ms）で操作中 0、manifest 再取得 0、console/page error 0 |
| 実ブラウザ: 境界反復（`.118↔.128` 19 wheel イベント、約 0.95 秒） | **タイル取得 0 件**（z3 維持）、最小/平均被覆率 1.000、fps 60.01（median 16.7 / p95 16.8ms）、console/page error 0 |

- 実 staging でも、遅延中にキャッシュ済み z2 子タイルフォールバックが維持され、操作中は Phase 8 の取得抑制で新規タイル取得 0、settle 後に最終 z3 タイル 12 件のみ取得されることを確認しました。境界反復でもヒステリシスによりレベル切替・追加取得は 0 件でした。
- staging 用の連続スクリーンショットは既存のローカル before/after 記録（10.3.3）および `staging-after-zoom-out.png`（`/home/user/minecraft/phase8-20261217/results/zoom-before-after/`）を参照。
- 未実施: 物理 GPU/実機体感フレーム、Firefox/Safari、本番反映。staging origin の Minecraft 状態・リアルタイム位置推定ロジックは今回変更/再起動していません。

