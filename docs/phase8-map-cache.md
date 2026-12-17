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

実ブラウザ（Chromium/Firefox）がこの環境に無いため、`generator/bench_cache.mjs` で実 `dist/` の実バイトサイズを使い、HTTP キャッシュ仕様（`max-age` / `no-cache` / `immutable` / `If-None-Match`）と旧・新 Worker ヘッダ契約を忠実にシミュレートして計測しました。ブラウザの実レンダリング・ヒープ・DevTools 値は未検証（後述）。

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
| 旧バージョンへのロールバック | `node generator/sync_r2.mjs --rollback-to <manifestVersion>`。archive manifest の整合性と versioned データ存在を確認後、`manifest.json` のみ戻す。旧版データは削除しない。保持期間外の version はロールバック不可。 |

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
- `npm test`: **148 tests / 148 pass**（Phase 8 追加 6 テスト含む）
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
2. staging 用の既存テスト環境で新フロントを実ブラウザ検証（DevTools Disable cache 無効、上記 7 シナリオ、heap/描画時間）。承認された場合のみ staging R2 へ試験データをアップロード。
3. 検証結果と移行計画の承認後、本番 Worker `rail-map` を更新（既存 bindings/secrets/auth 設定は不変）。
4. 本番 R2 へ `sync:r2` で初回 versioned 公開（Phase 1 versioned → legacy → manifest カットオーバー）。Cloudflare analytics で requests/errors/CPU、R2 Class A/B を監視。
5. 問題時は Worker を旧 version にロールバック（旧 Worker は legacy キーを参照、または新 Worker のまま `--rollback-to <previousManifestVersion>`）。`manifest.json` は旧版でもデータ削除は行わない。
6. main マージ・正式リリースは別途承認。
