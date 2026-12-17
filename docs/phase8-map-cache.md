# Phase 8 地図データ配信・キャッシュ最適化

> 状態: **feature ブランチ `feature/phase8-map-cache` で実装・ローカル検証済み（ステージング/本番未反映）**。
> 本番 Worker 更新・本番 R2 変更・新規 Cloudflare リソース作成は実施していません。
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
- `npm test`: **149 tests / 149 pass**（Phase 8 追加 7 テスト含む）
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

### 8.5 実 Cloudflare 検証に必要な試験用 R2 データの配置方法・容量・撤去方法（提案・未実施）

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
