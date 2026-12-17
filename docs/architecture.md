# アーキテクチャ

この文書では rail-map を構成するコンポーネントと、データが生成・配信・表示される流れを説明します。

## 1. 全体構成

```text
Minecraft ワールド / MTR 4 / Create / FTB Chunks
  │
  ├─(オフライン生成) generator/
  │    ├─ render_regions.py / build_tiles.mjs → 2D タイル
  │    ├─ extract_overlay.py → overlay.json
  │    ├─ extract_network.py → network.json
  │    ├─ build_buildings.py / build_ground_tex.py / encode_ground_webp.mjs → 3D データ
  │    └─ finalize_manifest.mjs → manifest.json（schema 2）
  │         ↓ sync_r2.mjs
  │    Cloudflare R2: rail-map-tiles（versioned + legacy）, rail-map-sites（会社サイト）
  │         ↑
  │    Cloudflare Worker: rail-map
  │    ├─ worker/public/*（地図 UI・SDK・favicon・アイコン）を ASSETS から配信
  │    ├─ /auth/* 認証境界
  │    ├─ /manifest.json・/v/<version>/...・旧パスを R2 から配信
  │    ├─ /api/live・/api/vehicles・/api/stream を認証後に上流へ中継
  │    └─ /sites/<company>/ を SITES_BUCKET（または MAP_BUCKET）から配信
  │         ↑ HTTPS（ブラウザ）
  │
  └─(リアルタイム)
       MTR 標準 Map API ── live_mtr.mjs ──┐
       MTR Utilities External API v1 ── live_vehicles.mjs ──┤
       mcww status --json（読み取り専用）── mcww_status_probe.mjs ──┤
                                                            ↓
                                                  Node origin: live_server.mjs
                                                  ├─ /api/live（HTTP）
                                                  ├─ /api/vehicles（HTTP）
                                                  ├─ /api/stream（SSE 共有ハブ）
                                                  └─ /api/stream-stats（secret 必須）
                                                            ↑ Cloudflare Tunnel + X-Live-Secret
                                                      Cloudflare Worker
```

ブラウザは Worker の認証境界内だけに接続し、Node origin・MTR API・MOD External API へ直接アクセスしません。Node origin は既定でループバック待受し、Cloudflare Tunnel で Worker からのみ到達できるようにします。

## 2. オフライン地図生成

生成パイプラインは [generator/run_pipeline.mjs](../generator/run_pipeline.mjs) が順番に実行します。

| 段階 | 実装 | 入力・出力 |
| --- | --- | --- |
| 2D 地形タイル・ハイトマップ | `render_regions.py` → `build_tiles.mjs` | `.mca` リージョンから 512×512 タイルと `z0..zN` ピラミッド、`hm/<rx>/<rz>.bin` を生成。変更のないリージョンはキャッシュでスキップ。 |
| 駅・路線 overlay | `extract_overlay.py` | MTR 駅・路線・番線・種別変更リンク・Create 駅・FTB 保護エリアを `data/overlay.json` に抽出。 |
| 物理配線 graph | `extract_network.py` | MTR 4 のレール・ノード・番線・留置線・車庫・系統別走行経路を `data/network.json` に抽出。仕様は [network-api.md](network-api.md)。 |
| 3D 建物 | `build_buildings.py` | 建物ボクセルとインデックスを `bldg/` に生成。 |
| 3D 地面テクスチャ | `build_ground_tex.py` → `encode_ground_webp.mjs` | 地面テクスチャを `ground/<rx>/<rz>.webp` に生成。 |
| manifest 最終化 | `finalize_manifest.mjs` / `data_versions.mjs` | 出力ファイルから層別 SHA-256 バージョン（`tiles`, `terrainTextures`, `elevation`, `buildings`, `overlay`, `network`）と `manifestVersion` を計算し、`manifest.json` を schema 2 で確定。 |

生成物は `config.json` の `outputDir`（既定 `./dist`）へ出力され、R2 同期用の状態は `cacheDir`（既定 `./.cache`）に保存されます。`config.json`・`dist/`・`.cache/` はバージョン管理対象外です。

## 3. R2 データレイアウト

`sync_r2.mjs` は 1 つの地図データを次のように配置します。

| キー | 内容 | 配信キャッシュ |
| --- | --- | --- |
| `manifest.json` | 現在の manifest（schema 2）。地図 UI の更新確認先。 | `private, no-cache` |
| `v/<tilesVersion>/tiles/...` | 2D タイル（JXL/WebP） | `private, max-age=31536000, immutable` |
| `v/<terrainTexturesVersion>/ground/...` | 3D 地面テクスチャ（WebP） | 同上 |
| `v/<elevationVersion>/hm/...` | 3D 標高バイナリ | 同上 |
| `v/<buildingsVersion>/bldg/index.json`・`bldg/...` | 3D 建物インデックス・ボクセル | 同上 |
| `v/<overlayVersion>/data/overlay.json` | 駅・路線 overlay | 同上 |
| `v/<networkVersion>/data/network.json` | 物理配線 graph | 同上 |
| `tiles/...`, `hm/...`, `bldg/...`, `ground/...`, `data/...` | 旧クライアント・SDK 互換の unversioned キー | 旧アセットは `private, max-age=TILE_CACHE_SECONDS`、旧 JSON は `private, max-age=60` |
| `_manifests/<manifestVersion>.json` | ロールバック用 archive manifest | 配信は Worker の `/v/` ではなく同期・復旧用 |

必要に応じて `SITES_BUCKET` に `sites/<company>/` 以下の会社サイト、`sites/_meta/<company>.json` にポータル用メタデータを配置します。地図バケットと会社サイトバケットは分離でき、専用 R2 トークンで最小権限運用できます。

## 4. Cloudflare Worker

Worker は [worker/src/index.ts](../worker/src/index.ts) と [worker/src/auth.ts](../worker/src/auth.ts) から構成されます。

- **静的アセット**: `[assets] directory = "./public"` を `ASSETS` binding として配信。`worker/public` には地図 UI（`index.html`, `app.js`, `style.css`, `view3d.js`）、`routing/` 配下の推定・通信・キャッシュ・経路探索モジュール、`sdk/live.js`、favicon、Lucide アイコンスプライト `icons.svg` が含まれます。
- **認証**: `/auth/*` と favicon（`/favicon.svg`, `/favicon.ico`, `/apple-touch-icon.png`）と `/healthz` 以外は `requireAuth()` を通過します。未認証の地図データ・API は JSON 401、ページ系は `/auth/login` への 302 を返します。`AUTH_MODE=discord` はギルド・任意でロールを検証し、`password` は `MAP_PASSWORD` を照合します。セッションは HMAC 署名 Cookie（`HttpOnly; SameSite=Lax; Secure`、TTL は `SESSION_TTL_SECONDS`）です。
- **R2 配信**: `serveFromR2()` が `R2_PREFIX` を前置したキーを読み、`ETag` / `If-None-Match` を R2 の条件付き GET に渡します。`HEAD` は `head()` を使用します。404 は `private, no-store` です。
- **地図 URL**: `/v/<version>/...` を `v/<version>/...` に写像し、旧 unversioned パスも後方互換のため提供します。`/manifest.json` は `private, no-cache` です。詳細は [map-delivery-spec.md](map-delivery-spec.md)。
- **リアルタイム API**:
  - `GET /api/live`: `LIVE_UPSTREAM_URL` があれば Node origin へ `X-Live-Secret` 付きで取得し、Workers Cache API に内部キャッシュ（`LIVE_CACHE_SECONDS`、クライアントへは常に `private, no-store`）します。未設定または失敗時は R2 の `live.json`（`push_live_r2.mjs` が更新）へフォールバックします。
  - `GET /api/vehicles`: `LIVE_VEHICLES_UPSTREAM_URL` へストリーム中継し、年齢ヘッダー・公開可視性ヘッダーを検証します。2000 ms 上限を超える応答は 503 で拒否します。詳細は [vehicle-live-api.md](vehicle-live-api.md)。
  - `GET /api/stream`: `LIVE_STREAM_UPSTREAM_URL` がある場合のみ、認証済みブラウザへ SSE をバッファリングせず中継します。接続寿命は `STREAM_MAX_LIFETIME_SECONDS`（既定 `SESSION_TTL_SECONDS` または 3600 秒）で制限します。
  - `DEFAULT_TRAIN_MODE` / `DISABLED_TRAIN_MODES` が設定されている場合、認証済みの `/`・`/index.html` に設定スクリプトを注入します。
- **会社サイト**: `/sites`・`/sites/<company>/` は R2 の `sites/` 配下を認証付きで配信します。ルート `index.html`、パストラバーサル防止、カスタム 404、`X-Robots-Tag: noindex, nofollow` などがあります。詳細は [sdk.md](sdk.md)。
- **SDK**: `/sdk/v1/live.js` を `/sdk/live.js` に写像し、`Cache-Control: private, no-cache` と `X-RailMap-SDK-Major: 1` を付与します。

## 5. Node origin

Node origin は [generator/live_server.mjs](../generator/live_server.mjs) が提供する専用の中継プロセスです。Node 標準モジュールとリポジトリ内モジュールだけで動作し、追加の npm 依存を必要としません。Cloudflare Tunnel 経由で Worker からのみ接続する構成を想定します。

| モジュール | 役割 |
| --- | --- |
| `live_server.mjs` | `GET /healthz`、`/api/live`、`/api/vehicles`、`/api/stream`、`/api/stream-stats` を提供。`X-Live-Secret` の定時間比較認証（未設定時は起動拒否、ローカルデバッグのみ `ALLOW_INSECURE_LIVE_SERVER=true`）。 |
| `live_mtr.mjs` | MTR 標準 Map API（`/mtr/api/map/stations-and-routes`・`/departures`・`/clients`・`/arrivals`）から発車・到着・プレイヤー情報を取得し、`/api/live` レスポンスを構築。到着情報による遅延補正、ルートメタデータキャッシュ、失敗時バックオフ。 |
| `live_transport.mjs` | MTR API への直接 HTTP（`MTR_API_URL`）またはローカル Podman フォールバック（`MTR_CONTAINER`・`MTR_PORT`）を抽象化。 |
| `live_vehicles.mjs` | MTR Utilities External API v1 `/api/v1/vehicles` を取得し、厳密検証・公開 allowlist フィルタ・単調時計の年齢計算・single-flight・キャッシュ・バックオフ・固定エラーコードを実装。 |
| `stream_hub.mjs` | SSE 共有ハブ。live/vehicles の独立 15 秒スケジュール、クライアント間共有取得、初期キャッシュ配信、heartbeat、有界キュー、低速クライアント切断、statusProbe による停止中抑制、クライアント 0 でのタイマー停止。 |
| `mcww_status_probe.mjs` | 読み取り専用の `mcww -s <server> status --json` 実行アダプタ。`running` / `stopped` / `starting` / `degraded` に正規化し、起動・停止・自動停止設定へは一切書き込みません。 |
| `push_live_r2.mjs` | Tunnel を使わない代替として、`live.json` を R2 に定期プッシュする常駐スクリプト（車両実座標・SSE は対象外）。 |

Node origin の設定・起動例は [setup.md](setup.md)、SSE と停止時抑制の詳細は [communication-spec.md](communication-spec.md) を参照してください。

## 6. MTR / MOD API 境界

- **MTR 標準 Map API**: Minecraft サーバー内の MTR 4 HTTP API（通常 `127.0.0.1:8888`）から路線・時刻表・発車・到着・接続クライアントを取得します。`/api/live` の元データであり、列車座標そのものは含みません。
- **MTR Utilities External API v1**: 別リポジトリ `mtr-utilities`（Mod バージョン 0.3.0）の Dedicated Server 任意機能。`GET /api/v1/vehicles?dimension=<resource-location>` で TSC 上の車両位置・号車アンカー・速度・路線情報を返します。公開サーバーでは既定の `127.0.0.1:8890` 待受とし、非ループバック公開時は Bearer トークンが必須です。詳細は `mtr-utilities` のドキュメントを参照してください。
- rail-map 側の Node origin は `LIVE_VEHICLES_VISIBILITY=public`（既定）で、MTR 標準 API の公開路線メタデータ（`hidden === false`）に含まれる車両だけを配信します。allowlist の取得・検証失敗時は fail-closed で 503 を返し、非公開車両を配信しません。`all` は明示的な運用判断時のみ使用します。

## 7. ブラウザ側モジュール構成

```text
worker/public/
├─ index.html / style.css / favicon.* / apple-touch-icon.png / icons.svg
├─ app.js                 地図 UI、2D 描画、パネル、検索、計測、経路案内、モード切替
├─ view3d.js              WebGL 3D 地形・建物・線路・列車描画
├─ routing/
│  ├─ live-sync.js        Live 時刻同期、鮮度、UID、TrainVisualSmoother、状態導出
│  ├─ vehicle-sync.js     External API v1 検証、3 世代補間、ソース選択、VehiclePoller、診断
│  ├─ hybrid-train.js     Hybrid 観測補正エンジン（DOM 非依存）
│  ├─ hybrid-transport.js SSE パーサー・SSE 主系 / HTTP fallback transport
│  ├─ network-track.js    物理配線 graph 上の走行経路・台形/区分運動プロファイル
│  ├─ transit.js          経路探索・乗換・リアルタイム時刻表照合
│  ├─ data-urls.js        manifest からバージョン付きデータ URL を生成
│  ├─ data-update.js      バージョン付き 404 の manifest 再確認・更新バナー判定
│  └─ tile-zoom.js        2D ズームレベル選択のヒステリシス
└─ sdk/live.js            会社サイト向け Zero-dependency ES Module SDK
```

2D 描画・3D 表示・ヒットテスト・追尾・列車一覧・検索は `getRenderableTrains()` が返す共通の列車モデルを使用します。地図データは起動時に `manifest.json` + `overlay.json` を読み込み、`dataUrls` を通じてバージョン付き URL を取得します。`network.json` は初回描画をブロックせず非同期に読み込みます。

## 8. セキュリティ境界と設計上の注意

- すべての R2 地図データ・会社サイト・API は Worker の認証後に提供されます。地図データのブラウザキャッシュは `private` とし、ログアウト・未認証 401・リダイレクト時に `Clear-Site-Data: "cache"` を返します。
- 会社サイト `/sites/<company>/` は地図本体と同一オリジン・同一認証で動作するため、会社サイトのコードはログイン済みユーザー権限で地図 API を呼び出せます。信頼済みメンバー／管理者レビュー済みのプライベートなサイトのみを配置します。
- Node origin はインターネットへ直接公開せず、共有シークレット `X-Live-Secret` を付与した Cloudflare Tunnel 等のプライベート経路で Worker に接続します。
- 車両実座標は `public` allowlist をサーバー側で検証し、失敗時は fail-closed で拒否します。詳細・ロールバックは [vehicle-live-api.md](vehicle-live-api.md)。
- 画像や文字列は描画・DOM 挿入時に適切にエスケープし、API エラーは固定コードのみクライアントへ返します。
