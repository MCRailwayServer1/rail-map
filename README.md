# rail-map

Minecraft (Forge 1.20.1 / **MTR 4** / **Create** / **FTB Chunks**) ワールド向けの、**2D + 軽量 WebGL 3D オービット表示**・**リアルタイム列車運行マップ**・**差分タイル生成** 対応の Web 鉄道地図プロジェクトです。

フロントエンド（`worker/public/*`）および Cloudflare Worker（`worker/src/index.ts`）は **外部ライブラリ依存ゼロ**（標準 Canvas 2D / WebGL / Web Crypto API のみ）で動作します。

---

## 主な機能

- **2D タイルマップ & オフライン差分生成**
  - `.mca` から 512×512（1ブロック＝1px）＋ズームピラミッド（`z0..z4`）と 64×64 ハイトマップ（`/hm/{rx}/{rz}.bin`）を **差分生成**（変更のないリージョンはスキップ）。
  - 画像フォーマットは `config.json` の `tileFormat` で切替可能：`"jxl"`（JPEG XL、デフォルト） / `"webp"` / `"both"`（`Accept: image/jxl` 自動ネゴシエーション）。
- **軽量 WebGL 3D オービットビュー**
  - 地形メッシュ（2パス深度プリパスによる正確な半透明奥行き表現・高さ倍率 `1x/2x/3x`）＋3D 線路リボン・高架橋脚・直方体 3D 列車。
  - 2D と統一された上部バー・サイドパネル・駅／列車クリック・路線ハイライト・列車追尾に対応。
- **MTR 4 / Create / FTB Chunks オーバーレイ**
  - **MTR 4**: `RailMath`（`QUADRATIC` / `TWO_RADII`）準拠の正確な曲線線路、交通種別（鉄道・ロープウェイ・航路・航空）、地上／高架／地下表示。
  - **Create**: ベジェ曲線線路・軌間別カラー（標準・モノレール・狭軌・広軌）および駅。
  - **FTB Chunks**: 保護チャンクエリア表示。
- **リアルタイム MTR 4 列車・プレイヤー表示**
  - MTR 4 Web API から運行データ・発車時刻・オンラインプレイヤーを取得し、実編成両数・台形加減速プロファイルで滑らかに描画。
  - **Phase 5 車両実座標（任意）**: MTR Utilities External API v1 の TSC 車両座標を専用中継 `GET /api/vehicles` 経由で取得し、2D/3D 地図・追尾・列車詳細に実座標表示。取得不能時は従来の推定表示へ全体単位でフォールバック。設定・契約・診断・ロールバックは [docs/vehicle-live-api.md](./docs/vehicle-live-api.md) を参照。
  - 列車詳細カード（号車編成図・速度／遅延・駅間リアルタイム走行位置タイムライン・`📍 追尾` モード）。実座標モードでは「実座標 / 実座標（一部欠損） / 推定 / 取得停止」を明記。
- **ユニバーサル検索・駅間距離計測・縮尺＆コンパス**
  - 駅・路線・運行中列車・プレイヤー・座標（`X, Z`）を横断検索（`/` キー対応）。
  - 経由駅・直通／乗換あり／指定路線／物理線路モード対応の距離・所要時間計測（`📍地図` クリック選択対応）。
  - 2D / 3D 両対応の縮尺バーとクリックで北上に戻るコンパス。
- **プライベート配信（Cloudflare Workers + R2）**
  - Discord OAuth2（ギルド／ロール制限対応）、共有パスワード、または Cloudflare Access（`AUTH_MODE="none"`）に対応。
  - Phase 8: manifest を更新確認先とし、2Dタイル・3D地形テクスチャ・標高・3D建物・overlay・network を独立した内容ハッシュでバージョン管理。バージョン付き URL は `private, max-age=31536000, immutable`、manifest は `private, no-cache`、旧データは短期 private キャッシュを維持。詳細は [docs/phase8-map-cache.md](./docs/phase8-map-cache.md)。
- **鉄道各社向け静的サイトホスティング & 運行・配線 API SDK（`/sites/<company>/`・`/sdk/live.js`・`/data/network.json`）**
  - 同じ認証境界・同一オリジン上で各社の静的サイト（Astro / 素の HTML 等）を R2 から配信でき、共通クライアント SDK（`/sdk/live.js`）で運行状況・発車標・マップディープリンク・物理配線グラフ＆系統別走行経路（`/data/network.json`）を簡単に連動可能（詳細は [docs/company-sites-api.md](./docs/company-sites-api.md)・[docs/network-api.md](./docs/network-api.md)）。

---

## 1. セットアップとローカル生成

```bash
git clone https://github.com/MCRailwayServer1/rail-map.git
cd rail-map
npm install
cp config.example.json config.json
```

`config.json` でワールドパスや画像フォーマットを設定します：

```json
{
  "worldPath": "/path/to/minecraft/world",
  "tileFormat": "jxl",
  "tileQuality": 85,
  "tileLossless": false,
  "zoomMax": 4
}
```

### 生成・プレビューコマンド

```bash
# デフォルト設定（config.json の tileFormat = jxl）で差分生成
npm run generate

# 稼働中サーバと同じマシンで負荷を抑えて生成する例（ワーカー数制限）
npm run generate -- --workers 4

# 一部エリアだけ試す場合は出力先とキャッシュを本番と分けることを推奨
npm run generate -- --box -2,3,-3,2 --cache ./.cache-test --output ./dist-test

# WebP（互換性優先）へ一時的に切り替えて生成
npm run generate:webp

# ローカルブラウザでプレビュー (http://127.0.0.1:8788/)
npm run serve:local
```

> ネイティブ `cjxl`（`libjxl-tools`）が `PATH` にあれば自動使用します。無い場合はマルチスレッドの `@jsquash/jxl` WASM で並列エンコードします。

---

## 2. Cloudflare Workers + R2 へのデプロイ

1. R2 バケット作成：
   ```bash
   npx wrangler r2 bucket create rail-map-tiles
   ```
2. `worker/wrangler.toml` の `AUTH_MODE` / `DISCORD_GUILD_ID` を設定し、シークレットを登録：
   ```bash
   # セッション署名キー（32バイト以上のランダム文字列）
   npx wrangler secret put SESSION_SECRET --config worker/wrangler.toml

   # AUTH_MODE = "discord" の場合
   npx wrangler secret put DISCORD_CLIENT_ID --config worker/wrangler.toml
   npx wrangler secret put DISCORD_CLIENT_SECRET --config worker/wrangler.toml

   # AUTH_MODE = "password" の場合
   npx wrangler secret put MAP_PASSWORD --config worker/wrangler.toml
   ```
3. Worker デプロイ：
   ```bash
   npm run worker:deploy
   ```
4. タイル＆オーバーレイを R2 へ差分アップロード：
   ```bash
   export R2_ACCOUNT_ID="your-cloudflare-account-id"
   export R2_ACCESS_KEY_ID="your-r2-access-key"
   export R2_SECRET_ACCESS_KEY="your-r2-secret-key"
   npm run sync:r2
   ```
   - `sync:r2` は内容ハッシュ版付きキー（`v/<version>/...`）と旧クライアント互換キーをアップロードし、`_manifests/<manifestVersion>.json` の後に `manifest.json` を最後にカットオーバーします。未変更データは再アップロードしません。
   - 既定で現行＋直前1世代の versioned データを保持します（`config.json` の `r2.versionRetentionGenerations`）。旧 manifest へのロールバックは `node generator/sync_r2.mjs --rollback-to <manifestVersion>` です。詳細・容量影響・移行手順は [docs/phase8-map-cache.md](./docs/phase8-map-cache.md) を参照してください。
5. **（任意）本番環境でリアルタイム列車・プレイヤーを有効化**
   - **方式 A（Cloudflare Tunnel・R2 書き込みゼロ・推奨）**:
     1. サーバ側で専用の軽量中継オリジンを起動（`LIVE_UPSTREAM_SECRET` は必須・未設定時は起動拒否）：
        ```bash
        LIVE_UPSTREAM_SECRET="your-random-secret" npm run serve:live
        # -> http://127.0.0.1:8789/api/live で待受
        ```
     2. Cloudflare Tunnel（`cloudflared`）で `http://127.0.0.1:8789` を公開ホスト名（例: `railmap-live.example.com`）へ接続。
     3. Worker 側に `LIVE_UPSTREAM_URL="https://railmap-live.example.com/api/live"` と同じ `LIVE_UPSTREAM_SECRET` を登録すると、Edge Cache 付きで中継します（クライアントへは常に `Cache-Control: private, no-store`）。
   - **方式 B（R2 プッシュ・独自ドメイン不要）**:
     - サーバ側で `npm run push:live` を常駐（デフォルト 20 秒ごと、`LIVE_PUSH_INTERVAL_SEC` で変更可）して `live.json` を R2 へ更新。Worker は自動的に R2 の `live.json` を配信します（90 秒以上更新が止まると自動でオフライン表示）。
   - **（任意）車両実座標 API（Phase 5）**:
     - 同じ `serve:live` に `MTR_UTILITIES_API_URL`（MOD 側 External API v1 の基底 URL）と必要なら `MTR_UTILITIES_API_TOKEN` を設定すると `/api/vehicles` が有効になります。既定の公開範囲は `LIVE_VEHICLES_VISIBILITY=public`（MTR 標準 Map API の公開路線のみ、`MTR_API_URL` で判定）で、全対象車両を配信する場合のみ運用判断で `all` を設定します（Worker / origin 認証は必須のまま）。Worker には `LIVE_VEHICLES_UPSTREAM_URL`（Tunnel 経由の `/api/vehicles`）と既存の `LIVE_UPSTREAM_SECRET` を設定します。未設定時は従来の推定表示のみで動作します。詳細・設定例・診断モード（`?vehicleDiag=1`）・ロールバックは [docs/vehicle-live-api.md](./docs/vehicle-live-api.md)、検証記録は [docs/vehicle-live-api-verification.md](./docs/vehicle-live-api-verification.md) を参照。

> **補足**: 現在の抽出・描画パイプラインは Overworld（`minecraft:overworld`）を対象としています。`worker/wrangler.toml` の Discord 認証では安全のため `DISCORD_GUILD_ID` の設定が必須です（ロール制限 `DISCORD_ROLE_ID` は OAuth2 の `guilds.members.read` スコープを使用するため Bot Token は不要です）。本番用の個人設定は `.gitignore` 対象の `worker/wrangler.local.toml` に分離して `npx wrangler deploy --config worker/wrangler.local.toml` でデプロイできます。

---

## 3. 定期自動更新（systemd user timer 例）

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

`run_pipeline.mjs` は生成物確定後に manifest の層別バージョンを最終化するため、未変更データでは `sync_r2.mjs` のアップロードは発生しません。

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

---

## ライセンス

- 本プロジェクトのソースコードは **MIT License** の下で公開されています（詳細は [LICENSE](./LICENSE) を参照）。
- 参照アルゴリズム（Minecraft Transit Railway `RailMath` 等）およびオフライン生成ツールのサードパーティライセンスについては [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) を参照してください。
