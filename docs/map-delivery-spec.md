# 地図配信仕様

この文書は、地図データのバージョン管理、R2 レイアウト、HTTP キャッシュ、更新・ロールバック、タイル取得と 2D 描画の仕様を説明します。

## 1. manifest schema 2 と独立コンテンツバージョン

`manifest.json` は `generator/finalize_manifest.mjs` / `generator/data_versions.mjs` が生成し、次の主要フィールドを持ちます。

| フィールド | 内容 |
| --- | --- |
| `manifestSchema` | 現在 `2` |
| `generatedAt` | 出力内容が変化した場合の生成時刻（内容同一なら維持） |
| `tileSize`, `zoomMin`, `zoomMax`, `format`, `availableExts`, `primaryExt`, `tileIndex`, `quality`, `bounds` など | 地図 UI・プレビュー用の既存情報 |
| `versions` | 層別コンテンツバージョン（32 桁 hex） |
| `manifestVersion` | `generatedAt` と `manifestVersion` を除いた manifest の安定ハッシュ |

`versions` の対象:

| キー | 対象 |
| --- | --- |
| `tiles` | `tiles/**`（`tileIndex` と `availableExts` が参照する全タイル） |
| `terrainTextures` | `ground/{rx}/{rz}.webp` |
| `elevation` | `hm/{rx}/{rz}.bin` |
| `buildings` | `bldg/index.json` と `bldg/{rx}/{rz}.bin` |
| `overlay` | `data/overlay.json` |
| `network` | `data/network.json`（存在しない場合は `null`） |

バージョンはファイルパスと内容の SHA-256 を層名ドメイン付きでハッシュするため、時刻だけでは変化しません。`extract_overlay.py` / `extract_network.py` は内容同一ならファイルを書き換えず、`build_buildings.py` は決定論的な出力、`encode_ground_webp.mjs` は ground 更新時に建物インデックスの時刻を変えません。内容が完全に同一なら manifest も書き換えられず、未変更の `manifestVersion` と `generatedAt` が維持されます。

## 2. URL と R2 キー

ビューアは manifest 読込後、`worker/public/routing/data-urls.js` で次の URL を生成します。

| データ | バージョン付き URL | R2 キー（例） |
| --- | --- | --- |
| 2D タイル | `/v/<tiles>/tiles/{z}/{tx}/{ty}.{jxl|webp|auto}` | `v/<tiles>/tiles/...` |
| 3D 地面テクスチャ | `/v/<terrainTextures>/ground/{rx}/{rz}.webp` | `v/<terrainTextures>/ground/...` |
| 3D 標高 | `/v/<elevation>/hm/{rx}/{rz}.bin` | `v/<elevation>/hm/...` |
| 3D 建物 index | `/v/<buildings>/bldg/index.json` | `v/<buildings>/bldg/index.json` |
| 3D 建物 | `/v/<buildings>/bldg/{rx}/{rz}.bin` | `v/<buildings>/bldg/...` |
| overlay | `/v/<overlay>/data/overlay.json` | `v/<overlay>/data/overlay.json` |
| network | `/v/<network>/data/network.json` | `v/<network>/data/network.json` |

Worker は `/v/<version>/...` の正規表現で許可された層だけを受け付け、`v/<version>/...` を R2 キーとして読みます。該当しない `/v/...` は `404` + `private, no-store` です。旧 manifest（`versions` なし）では `legacyVer` 付きの unversioned URL にフォールバックします。

タイルの `auto` 拡張子は、`Accept: image/jxl` を含むときに JXL、それ以外は WebP を優先取得し、404 ならもう一方を試します。`both` 形式の配信では両形式を保持します。

## 3. HTTP キャッシュ契約

| 対象 | `Cache-Control` | 備考 |
| --- | --- | --- |
| `/manifest.json` | `private, no-cache` | ETag 付きの更新確認先。通常再読み込みで 304 を返す。 |
| `/v/<version>/...` | `private, max-age=31536000, immutable` | 内容ハッシュ付き URL。認証必須。同一 URL は別内容へ上書きしない。 |
| 旧 `/tiles/...`, `/hm/...`, `/bldg/...`, `/ground/...` | `private, max-age=<TILE_CACHE_SECONDS>`（既定 3600） | 旧クライアント・SDK 互換。可変キーのため短期キャッシュ。 |
| 旧 `/data/overlay.json`, `/data/network.json`, `/bldg/index.json` | `private, max-age=60` | 旧クライアント・SDK 互換。 |
| `/api/live`, `/api/vehicles`, `/api/stream` | `private, no-store`（SSE は `private, no-store, no-cache, no-transform`） | 状態に応じた固定ヘッダーは各仕様を参照。 |
| `/sdk/v1/live.js` / `/sdk/live.js` | `private, no-cache` | `X-Content-Type-Options: nosniff`、`X-RailMap-SDK-Major: 1`。 |
| favicon 3 種 | `public, max-age=86400` | 認証前に配信。内容はキャッシュ可能。 |
| 地図系 404 / 405 等 | `private, no-store` | 存在しない URL・不正 version の 404 を長期キャッシュしない。 |
| `/sites/<company>/...` | `private` 系 | ルート `index.html` 等の HTML は `private, no-cache` 系、静的アセットは短時間 private。詳細は [sdk.md](sdk.md)。 |

- `/manifest.json` の `ETag` は R2 オブジェクトの ETag を利用します。`sync_r2.mjs` は `_manifests/<manifestVersion>.json` と最後の `manifest.json` カットオーバーを原子的な順序で行います。
- すべての地図データ・API は `requireAuth()` 通過後に配信され、`public` キャッシュにはしません。未認証の地図データは 401 JSON と `Clear-Site-Data: "cache"` です。
- ログアウト・未認証リダイレクト・401 で `Clear-Site-Data: "cache"` を返し、長期 private キャッシュを消去します。共用 OS プロファイルではブラウザキャッシュ自体が認証を再確認しないため、プロファイル分離・ログアウト後のデータ消去を運用で徹底してください。
- Worker の `serveFromR2()` は `HEAD` に R2 の `head()` を使用し、単一 ETag の `If-None-Match` を R2 の条件付き GET（`onlyIf: { etagDoesNotMatch }`）へ渡します。一致時は本文なしの 304 を返し、R2 GET のオペレーションは発生しても本文転送・読み取りを避けます。

## 4. 公開・更新・ロールバック手順

### 4.1 通常の更新

```bash
npm run generate -- --workers 4
npm run sync:r2
```

`sync_r2.mjs` は次を順に実行します。

1. `finalize_manifest.mjs` により manifest の `manifestVersion`・層別バージョンを確定。
2. manifest の `manifestVersion`・全層バージョンが実ファイルの再計算値と一致することを検証。
3. 変更のない versioned キーをスキップし、新規 versioned キーを並列アップロード。同一 versioned キーに別内容が存在する場合は上書きせず中止。
4. 旧互換 unversioned キーを並列アップロード。
5. `_manifests/<manifestVersion>.json` をアップロード。
6. 最後に `manifest.json` を concurrency 1 でアップロードしてカットオーバー。
7. 成功後に保持世代外の versioned・archive・不要 legacy キーを prune（設定 `r2.versionRetentionGenerations`、既定 1）。

途中で失敗した場合、公開 manifest は旧版のままで、versioned キーは既存のものを上書きしません。再実行により未完了分から再開できます。旧クライアント・SDK 互換キーは別途短期キャッシュとして維持されます。

### 4.2 ロールバック

```bash
node generator/sync_r2.mjs --rollback-to <manifestVersion>
```

- `_manifests/<manifestVersion>.json` の存在・形式・コンテンツハッシュを検証。
- 対象 version の versioned オブジェクト一覧を R2 から確認し、タイル（両形式）・標高・建物 index/bin・ground・overlay・network の全件存在を検証。1 件でも欠落すれば中止し、manifest を変更しません。
- 旧 unversioned 互換キーを対象 versioned データと比較し、不一致・欠落のみ Content-Type / 旧短期 Cache-Control 付きで復元。
- 最後に `manifest.json` を切り替え、成功後に関連メタデータを更新。
- 保持期間外で versioned データが削除済みの場合はロールバック不可です。事前バックアップまたは再生成・再同期で復旧します。

### 4.3 旧バージョン 404 と更新バナー

`worker/public/routing/data-update.js` が、バージョン付き地図 URL の 404 を通常の「存在しないタイル」と区別します。

- 同一ページ内で versioned 404 を検出すると、manifest の再確認を single-flight・cooldown（既定 10 秒）付きで 1 回だけ実行します。
- 新しい manifest を検出した場合のみ `#update-banner`（「新しいバージョンの地図データが公開されました。ページを更新してください。」）を表示します。自動リロードは行いません。
- ユーザーが更新ボタンを押した場合だけ再読み込みします。manifest が変わらない単なる不存在オブジェクトではバナーを表示しません。
- 503 などの一時障害は 404 と区別し、更新バナーではなく従来の再試行・エラー処理に従います。

## 5. タイル取得と 2D 描画の最適化

`worker/public/app.js` / `view3d.js` / `routing/tile-zoom.js` による現行仕様です。

- **並行取得の集約**: 2D タイル・3D 地形・3D 建物は per-key で in-flight を集約し、同じキーを重複取得しません。2D の `tiles/0` と 3D の建物なしフォールバックは同じ versioned URL をブラウザ HTTP キャッシュで共有します。
- **操作中の取得抑制**: 2D はドラッグ・ピンチ・ホイール操作から 100ms settle するまで新規タイル fetch を遅延し、3D もカメラ操作から 110ms settle するまで新規地形・建物リージョン fetch を抑制します。操作中に中間位置のタイルを次々と取得しません。
- **404 negative cache**: 2D/3D とも HTTP 404 は `state: 'missing'`（再試行なし）として記憶し、可視間の再取得を行いません。ネットワーク・5xx の一時エラーは従来どおり 15/20 秒で再試行します。versioned URL の 404 は更新チェッカーへ通知されます。
- **2D 描画優先順位**: 対象 z の準備済みタイル → キャッシュ済みの親タイル（より粗い z の象限切り出し） → キャッシュ済みの子タイル（より細かい z の再帰縮小） → 背景色。フォールバックは `drawImage` のみで fetch を呼びません。
- **ズームレベルヒステリシス**: `pickHystereticZoomLevel()` は manifest の `zoomMin..zoomMax` にクランプした raw level を基に、境界付近 ±0.2 raw bit では現行 level を維持し、2 レベル以上の急変では直接切替します。対象はタイル選択のみで、カメラのスケール・ズーム中心計算・入力処理は変更しません。
- **キャッシュ保護**: フォールバック使用中のタイルは直近使用として保護し、LRU 追い出しは通常 ready → フォールバック使用中 → loading の順で行います。キャッシュ上限（2D 48〜128 タイル、3D terrain 72 リージョン、建物 48 リージョン / 128 MiB）と `ImageBitmap.close()` は維持されます。

### 検証状況と未検証項目

- 自動テスト（`npm test`, `npm run typecheck`）とローカル/staging の実ブラウザ検証（Chromium 156 headless / SwiftShader、1440×900）で、初回表示・再読み込み・部分更新・ロールバック・旧世代 404 更新バナー・ログアウト/セッション失効・ズーム/パンのフォールバックを確認しています。詳細は履歴文書 [phase8-map-cache.md](phase8-map-cache.md) と [phase8-production-migration-execution-record.md](phase8-production-migration-execution-record.md) を参照してください。
- 物理 GPU / 高リフレッシュ実機の体感性能、Firefox / Safari 実機、実タッチ端末のピンチ操作、実 Cloudflare 回線の遅延分布は未検証です。headless Chromium の数値を性能保証と見なしません。
- 旧クライアント互換キーは将来削減余地がありますが、現行仕様では旧クライアント・SDK 互換のため同期・保持しています。削除する場合は、旧クライアントの利用状況と manifest/legacy 配信の移行計画を別途承認してください。
