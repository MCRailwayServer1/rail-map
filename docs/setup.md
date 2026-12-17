# セットアップ

この文書は rail-map の初期構築、設定項目、認証、ビルド、ローカル検証、Cloudflare への配備手順をまとめます。本番環境固有の値や秘密情報はリポジトリへ書かず、環境変数・Secret・無視対象のローカル設定に置いてください。

## 1. 前提環境

- **Node.js**: CI は Node.js 22 で検証。`package.json` は ESM プロジェクトです。
- **Python**: CI は Python 3.12 で構文検査を実施。生成パイプラインは Python 3 と標準ライブラリ＋リポジトリ内スクリプトを使います。
- **Minecraft データ**: Minecraft Java Edition 1.20.1 / Forge 1.20.1 のワールド。MTR 4.0.5、Create 1.20.1、FTB Chunks のデータに対応します。抽出対象は `config.json` の `dimension`（既定 `minecraft:overworld`）。
- **Cloudflare**: Workers と R2。リアルタイム表示には任意で Node origin 用ホストと Cloudflare Tunnel。
- **実車両座標を有効にする場合**: MTR Utilities 0.3.0 の External API v1 を Dedicated Server で有効化し、Node origin から到達できるようにします（[mtr-utilities のドキュメント](https://github.com/liquidcatmofu/mtr-utilities) を参照）。

## 2. ソース取得と依存関係

```bash
git clone https://github.com/MCRailwayServer1/rail-map.git
cd rail-map
npm install
cp config.example.json config.json
```

`config.json` は `.gitignore` 対象です。`worker/wrangler.local.toml`・`.dev.vars`・`.cache/`・`dist/` もコミットしません。

## 3. `config.json`（生成パイプライン設定）

`config.example.json` とコードの既定値を整理します。

```json
{
  "worldPath": "/path/to/minecraft/world",
  "dimension": "minecraft:overworld",
  "outputDir": "./dist",
  "cacheDir": "./.cache",
  "tileFormat": "both",
  "tileQuality": 85,
  "tileLossless": false,
  "jxlEffort": 5,
  "webpEffort": 4,
  "zoomMax": 4,
  "workers": 0,
  "regionBox": null,
  "r2": {
    "bucket": "rail-map-tiles",
    "accountId": "",
    "prefix": "",
    "concurrency": 16,
    "versionRetentionGenerations": 1
  }
}
```

| キー | 既定・意味 |
| --- | --- |
| `worldPath` | 必須。Minecraft ワールドのルート（`region/`・`data/` 等を含むディレクトリ）。 |
| `dimension` | 既定 `minecraft:overworld`。生成・overlay・manifest の対象ディメンション。 |
| `outputDir` | 既定 `./dist`。生成物の出力先。 |
| `cacheDir` | 既定 `./.cache`。リージョン差分キャッシュ・R2 同期状態の保存先。 |
| `tileFormat` | `"jxl"`（コード既定） / `"webp"` / `"both"`。同梱例は `both`。`both` では `Accept: image/jxl` により JXL/WebP を自動交渉し、非対応環境は WebP を使います。 |
| `tileQuality` | 既定 `85`。タイル品質。 |
| `tileLossless` | 既定 `false`。可逆圧縮にするか。 |
| `jxlEffort` / `webpEffort` | 既定 `5` / `4`。エンコード努力量。 |
| `zoomMax` | 既定 `4`。ズームレベル上限。 |
| `workers` | 既定 `0`（CPU 数に応じて自動）。正の整数で並列数を制限。 |
| `regionBox` | 既定 `null`。`[minRx, maxRx, minRz, maxRz]` 形式で生成対象リージョンを限定する例設定。 |
| `r2.bucket` | R2 バケット名。既定 `rail-map-tiles`。環境変数 `R2_BUCKET` で上書き可能（`sync_r2.mjs`）。 |
| `r2.accountId` | 省略可。`R2_ACCOUNT_ID` を推奨。 |
| `r2.prefix` | 既定空。バケット内 prefix。 |
| `r2.concurrency` | 既定 `16`。アップロード並列数。 |
| `r2.versionRetentionGenerations` | 既定 `1`。現行 manifest + 直前 1 世代の versioned データ・archive を保持し、それより古いものを成功後に削除。 |

### 生成コマンド

```bash
# 既定設定で差分生成（render_regions → extract_overlay → extract_network →
# build_tiles → build_buildings → build_ground_tex → encode_ground_webp → finalize_manifest）
npm run generate

# 形式・並列数・対象ボックス・出力先を一時上書き
npm run generate -- --workers 4
npm run generate -- --format webp
npm run generate -- --box -2,2,-2,2 --cache ./.cache-test --output ./dist-test

# package.json のエイリアス
npm run generate:jxl
npm run generate:webp
```

`run_pipeline.mjs` が受け付ける主な引数は `--config`, `--world`, `--cache`, `--output`, `--box`, `--workers`, `--format`, `--quality`, `--lossless`, `--zoomMax`, `--force` です。リージョン限定や実験時は本番の `dist` / `.cache` と分けた出力先・キャッシュを使ってください。

ネイティブ `cjxl`（libjxl-tools）が `PATH` にあれば JXL エンコードに使われ、無い場合は `@jsquash/jxl` の WASM 並列エンコードを使います。

## 4. ローカルプレビュー

```bash
npm run serve:local
# http://127.0.0.1:8788/
```

`generator/local_preview_server.mjs` は `worker/public` と `dist` を静的配信し、`/api/live` を MTR 標準 API から取得して返します（認証なしのローカル確認用）。`.ico` を含む静的 MIME と、バージョン付きタイル URL の配信に対応しています。

## 5. Cloudflare Worker の設定

Worker は [worker/wrangler.toml](../worker/wrangler.toml) を土台にし、本番用のカスタムドメイン・本番バケット・環境固有値は `.gitignore` 対象の `worker/wrangler.local.toml` に分離する運用ができます。デプロイ時は設定に応じて `--config` と `--name` を指定します。

```bash
npx wrangler deploy --config worker/wrangler.toml
# 本番用ローカル設定を使う例（既存 vars を保持）
npx wrangler deploy --config worker/wrangler.local.toml --name rail-map --keep-vars
```

### 5.1 R2 バケットと binding

- `MAP_BUCKET`: 地図データ用 R2 バケット（既定名 `rail-map-tiles`）。
- `SITES_BUCKET`: 任意。会社サイト用の分離 R2 バケット（`rail-map-sites` 等）。未指定時は `MAP_BUCKET` の `SITES_R2_PREFIX`（既定 `sites`）配下を使用します。
- `SITES_R2_PREFIX`: 任意。会社サイトのプレフィックス（既定 `sites`）。
- `R2_PREFIX`: 任意。地図キー全体に前置する prefix（空可）。

```bash
npx wrangler r2 bucket create rail-map-tiles
npx wrangler r2 bucket create rail-map-sites   # 会社サイトを分離する場合
```

### 5.2 Worker の環境変数・Secret

| 名前 | 種別 | 既定・説明 |
| --- | --- | --- |
| `AUTH_MODE` | var | `"discord"`（既定） / `"password"` / `"none"`。`none` は Cloudflare Access 等の前段認証で保護する場合専用。 |
| `SESSION_SECRET` | secret | 必須。セッション Cookie の HMAC 署名キー（十分な長さのランダム値）。 |
| `SESSION_TTL_SECONDS` | var | 既定 `86400`。セッション有効期間（秒）。 |
| `DISCORD_CLIENT_ID` / `DISCORD_CLIENT_SECRET` | secret | Discord OAuth2 モードで必須。 |
| `DISCORD_GUILD_ID` | var | Discord モードで必須。対象ギルド ID。未設定時はログインを拒否します。 |
| `DISCORD_ROLE_ID` | var | 任意。指定時は `guilds.members.read` スコープで対象ロールを確認。 |
| `ALLOW_ANY_DISCORD_USER` | var | 既定未設定。`"true"` のときだけギルド制限なしの Discord ログインを許可（通常は設定しない）。 |
| `MAP_PASSWORD` | secret | パスワードモードで必須。 |
| `TILE_CACHE_SECONDS` | var | 既定 `3600`。旧 unversioned タイル・hm・bldg・ground のキャッシュ秒数。 |
| `LIVE_CACHE_SECONDS` | var | 既定 `10`（最小 3）。`/api/live` の Workers 内部キャッシュ秒数。クライアントへは常に `private, no-store`。 |
| `LIVE_UPSTREAM_URL` | var | 任意。Node origin の `/api/live` へ到達する Tunnel URL。未設定時は R2 `live.json` フォールバック。 |
| `LIVE_VEHICLES_UPSTREAM_URL` | var | 任意。Node origin の `/api/vehicles` URL。未設定時は `/api/vehicles` が 404 `VEHICLES_DISABLED`。 |
| `LIVE_STREAM_UPSTREAM_URL` | var | 任意。Node origin の `/api/stream` URL。未設定時は `/api/stream` が 404 `STREAM_DISABLED` で、ブラウザは HTTP fallback を使用。 |
| `LIVE_UPSTREAM_SECRET` | secret | Node origin との共有シークレット。Worker から `X-Live-Secret` に付与。 |
| `STREAM_MAX_LIFETIME_SECONDS` | var | 任意。既定は `SESSION_TTL_SECONDS` または `3600`。SSE 中継接続の最大寿命。 |
| `DEFAULT_TRAIN_MODE` | var | 任意。`"hybrid"` / `"estimate"` / `"measured"`。設定時のみ認証済み `/`・`/index.html` に注入。未設定時は旧来のクライアント動作（推定＋車両 1Hz 取得）になります。 |
| `DISABLED_TRAIN_MODES` | var | 任意。カンマ区切り（例 `hybrid`）。無効化モードは URL 指定・既定ともに選択されず、Estimate 等へ安全側フォールバック。 |

Secret 登録例:

```bash
npx wrangler secret put SESSION_SECRET --config worker/wrangler.toml
# Discord モード
npx wrangler secret put DISCORD_CLIENT_ID --config worker/wrangler.toml
npx wrangler secret put DISCORD_CLIENT_SECRET --config worker/wrangler.toml
# パスワードモード
npx wrangler secret put MAP_PASSWORD --config worker/wrangler.toml
# Node origin 共有シークレット
npx wrangler secret put LIVE_UPSTREAM_SECRET --config worker/wrangler.toml
```

### 5.3 認証モード

- **Discord OAuth2**（`AUTH_MODE=discord`）: `/auth/login?go=1` で `discord.com/api/oauth2/authorize` へ遷移します。`DISCORD_GUILD_ID` は必須で、`DISCORD_ROLE_ID` 指定時は対象ロール保持を確認します。OAuth callback 後、HMAC 署名したセッション Cookie を発行します。
- **パスワード**（`AUTH_MODE=password`）: `/auth/login` のフォームで `MAP_PASSWORD` を照合します。IP 単位の失敗回数制限（10 分間）と一定遅延があります。ローカル・ステージング検証向けです。
- **前段認証**（`AUTH_MODE=none`）: Worker 側の認証を無効化します。Cloudflare Access など別層で確実に保護されている場合のみ使用してください。未保護の公開状態では地図・API が誰でも閲覧可能になります。

セッション Cookie は `Path=/; HttpOnly; SameSite=Lax; Max-Age=<ttl>; Secure`（HTTPS 時）で発行されます。ログアウト `/auth/logout`、未認証 401/302 では `Clear-Site-Data: "cache"` を返し、長期キャッシュされた地図データをブラウザから消去します。

## 6. R2 への同期

`sync_r2.mjs` は環境変数 `R2_ACCOUNT_ID`、`R2_ACCESS_KEY_ID`、`R2_SECRET_ACCESS_KEY`、任意で `R2_BUCKET` を使用します。`config.json` の `r2.bucket` / `r2.prefix` と揃えてください。

```bash
export R2_ACCOUNT_ID="<cloudflare-account-id>"
export R2_ACCESS_KEY_ID="<r2-access-key-id>"
export R2_SECRET_ACCESS_KEY="<r2-secret-access-key>"
export R2_BUCKET="rail-map-tiles"
npm run sync:r2
```

`sync_r2.mjs` は manifest の整合性・不変 versioned キーの上書き検出・大規模削除ガードを確認し、versioned → legacy → archive → `manifest.json` の順にアップロードします。詳細とロールバックは [operations.md](operations.md) と [map-delivery-spec.md](map-delivery-spec.md) を参照してください。

## 7. リアルタイム表示用 Node origin

### 7.1 起動

```bash
LIVE_UPSTREAM_SECRET="<shared-secret>" \
MTR_API_URL="http://127.0.0.1:8888" \
MTR_UTILITIES_API_URL="http://127.0.0.1:8890" \
MTR_UTILITIES_API_TOKEN="<mod-api-token>" \
LIVE_VEHICLES_VISIBILITY="public" \
npm run serve:live
# 既定: http://127.0.0.1:8789/api/live, /api/vehicles, /api/stream
```

`LIVE_UPSTREAM_SECRET` が未設定の場合は起動を拒否します。`ALLOW_INSECURE_LIVE_SERVER=true` はローカルデバッグ専用であり、公開環境で使用しないでください。

### 7.2 Node origin 環境変数

| 変数 | 既定 | 説明 |
| --- | --- | --- |
| `LIVE_HOST` / `LIVE_PORT` | `127.0.0.1` / `8789` | 待ち受けホスト・ポート。 |
| `LIVE_UPSTREAM_SECRET` | 必須 | Worker の `LIVE_UPSTREAM_SECRET` と同一の共有シークレット。`/api/live`・`/api/vehicles`・`/api/stream`・`/api/stream-stats` の `X-Live-Secret` 認証に使用。 |
| `LIVE_SERVER_CACHE_MS` | `5000`（最小 2000） | `live_server.mjs` が `getLiveMtrSnapshot` に渡すキャッシュ TTL。 |
| `MTR_API_URL` | 未設定 | MTR 標準 API の基底 URL（例 `http://127.0.0.1:8888`）。未設定時は `podman exec` フォールバック。 |
| `MTR_CONTAINER` / `MTR_PORT` | `minecraft-rail` / `8888` | `MTR_API_URL` 未設定時の Podman 実行コンテナ名・コンテナ内ポート。 |
| `MTR_UTILITIES_API_URL` | 未設定 | MTR Utilities External API v1 の基底 URL。未設定時は `/api/vehicles` が `404 VEHICLES_DISABLED`。 |
| `MTR_UTILITIES_API_TOKEN` | 空 | External API への `Authorization: Bearer <token>`。ログ・レスポンスに出力しません。 |
| `LIVE_VEHICLES_CACHE_MS` | `250` | 成功キャッシュ TTL（ms）。 |
| `LIVE_VEHICLES_TIMEOUT_MS` | `1500` | 上流タイムアウト（ms）。 |
| `LIVE_VEHICLES_DIMENSION` | `minecraft:overworld` | 対象ディメンション。 |
| `LIVE_VEHICLES_MAX_AGE_MS` | `2000` | 表示可能な最大年齢（ms）。2000 ms を上限に小さい値のみ設定可能。 |
| `LIVE_VEHICLES_VISIBILITY` | `public` | `public`: 公開路線 allowlist のみ配信。`all`: 上流対象車両を全配信（認証境界は必須のまま）。不正値は 503 `VEHICLES_CONFIG_ERROR` で `all` にフォールバックしません。 |
| `LIVE_VEHICLES_VISIBILITY_TTL_MS` | `60000` | 公開判定メタデータ TTL（ms、上限 60000）。 |
| `LIVE_VEHICLES_MAX_BYTES` | `4194304` | 上流 JSON 最大サイズ（4 MiB）。 |
| `MTR_API_URL`（公開判定） | 未設定 | `public` モードで MTR 標準 API の公開路線 metadata を取得するためにも使用。取得不能時は fail-closed。 |
| `LIVE_STATUS_PROBE_DISABLED` | 未設定 | `true` で mcww statusProbe を無効化（ローカル検証用）。 |
| `MCWW_BIN` | `~/.local/bin/mcww` | 読み取り専用 status 実行コマンド。 |
| `MCWW_SERVER` | `rail` | `mcww -s <server>` のサーバー名。 |
| `MCWW_STATUS_TIMEOUT_MS` | `3000` | statusProbe タイムアウト（ms）。 |
| `LIVE_SSE_DELIVERY_ALLOWANCE_MS` | `250` | SSE `deliveryAllowanceMs` の既定値。 |

### 7.3 Cloudflare Tunnel と Worker 接続

Cloudflare Tunnel で例として `http://127.0.0.1:8789` を専用ホスト名へ公開し、Worker の vars に Tunnel 経由の URL（`/api/live`, `/api/vehicles`, `/api/stream`）と `LIVE_UPSTREAM_SECRET` を設定します。Tunnel の ingress は Node origin のポートのみへ向け、catch-all は 404 にします。ブラウザから Tunnel へ直接アクセスせず、必ず Worker の認証付きルートを使用してください。

### 7.4 R2 プッシュ方式（Tunnel なしの代替）

`/api/live` のみでよい場合は、Node 常駐で `push_live_r2.mjs` を実行し、`live.json` を R2 の `config.json` prefix へ定期アップロードできます。`LIVE_PUSH_INTERVAL_SEC` は既定 20 秒（最小 5 秒）、単発実行は `node generator/push_live_r2.mjs --once` です。この方式は `/api/vehicles` と SSE を提供しません。

### 7.5 MTR Utilities External API v1 側（任意）

Dedicated Server の `serverconfig/mtr_utilities-server.toml` の `[externalApi]` を `enabled = true` にします。既定は `bindAddress = "127.0.0.1"`, `port = 8890`, `dimensions = ["minecraft:overworld"]`, `vehicleRefreshIntervalTicks = 5`（約 4 Hz）, `snapshotMaxAgeMillis = 2000` です。ループバック以外へバインドする場合は環境変数 `MTR_UTILITIES_API_TOKEN` が必須です。設定はサーバー再起動時に読み込まれ、変更には再起動が必要です。

## 8. 定期更新サービスの初期設定例

systemd user タイマーで生成と R2 同期を定期実行する例です。環境ファイルは mode 0600 にして秘密情報をコミットしません。

`~/.config/systemd/user/rail-map-update.service`:

```ini
[Unit]
Description=Update rail-map tiles and sync to Cloudflare R2

[Service]
Type=oneshot
WorkingDirectory=%h/src/rail-map
Environment=PATH=%h/.local/share/mise/shims:/usr/local/bin:/usr/bin:/bin
EnvironmentFile=%h/.config/rail-map/r2.env
ExecStart=/usr/bin/env npm run generate -- --workers 4
ExecStart=/usr/bin/env npm run sync:r2
```

`~/.config/systemd/user/rail-map-update.timer`:

```ini
[Unit]
Description=Run rail-map update daily at 04:15 JST

[Timer]
OnCalendar=*-*-* 04:15:00
Persistent=true

[Install]
WantedBy=timers.target
```

```bash
systemctl --user daemon-reload
systemctl --user enable --now rail-map-update.timer
```

本番用のコード参照先は作業用リポジトリと分けるか、検証済みコミットを固定して運用してください。詳細は [operations.md](operations.md) を参照してください。

## 9. ビルド・テスト・ローカル確認

```bash
npm test
npm run typecheck
python3 -m py_compile generator/render_regions.py generator/extract_overlay.py \
  generator/extract_network.py generator/build_buildings.py generator/build_ground_tex.py
```

CI（`.github/workflows/ci.yml`）は main への push と main 向け Pull Request で、Node 22・Python 3.12 を使い `npm ci`、型検査、Python 構文検査、`npm test` を実行します。

ローカルで UI を確認する場合は `npm run serve:local` を開き、Chrome/Chromium の DevTools Network で `/manifest.json`、`/v/<version>/...`、`/api/live` 等の応答とキャッシュヘッダーを確認します。リアルタイム表示や認証を含む結合確認は、`worker/src/index.ts` をローカル HTTP サーバーから呼ぶか `wrangler dev` とローカル Node origin を組み合わせて実施します。
