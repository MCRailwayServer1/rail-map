# rail-map

Minecraft (Forge 1.20.1 / MTR 4 / Create / FTB Chunks) ワールド向けの、**マイクラ非起動・定期差分更新** 対応 Web 路線・地形マッププロジェクトです。

- **地形タイル**: `.mca` から 512×512（1ブロック＝1px）＋ズームピラミッド（`z0..z4`）を **差分生成**（変更のないリージョンはスキップ）
- **画像フォーマット切替**: `config.json` の `"tileFormat"` で切替可能
  - `"jxl"`（**デフォルト**）: JPEG XL（最小サイズ・1px 境界の色滲みが少ない / Chrome 155+・Firefox 158+・Safari 17+ 対応）
  - `"webp"`: WebP（互換性優先・超高速エンコード）
  - `"both"`: 両方出力し、Cloudflare Worker が `Accept: image/jxl` ヘッダで自動ネゴシエーション
- **鉄道・保護オーバーレイ**: MTR 4（駅・ホーム・路線色・地表比較による **地上／高架／地下トンネル破線**）、Create 線路、FTB Chunks 保護エリア
- **60–120fps 軽量ビューア**: `requestAnimationFrame` 集約＋`createImageBitmap` 非同期デコード＋空間グリッドカリング＋ラベル幅事前計測＋タッチピンチ対応
- **プライベート配信（Cloudflare Workers + R2）**: Discord OAuth2（対象サーバーメンバー／ロール制限）、共有パスワード、または Cloudflare Access（`AUTH_MODE="none"`）に対応

---

## 1. セットアップとローカル生成

```bash
cd ~/src/rail-map
npm install
cp config.example.json config.json
```

`config.json` でワールドパスや画像フォーマットを調整します：

```json
{
  "worldPath": "/home/user/minecraft/rail/world",
  "tileFormat": "jxl",
  "tileQuality": 85,
  "tileLossless": false,
  "zoomMax": 4
}
```

### 生成コマンド

```bash
# デフォルト設定（config.json の tileFormat = jxl）で差分生成
npm run generate

# 一部エリアだけ試す（例: 中央 36 リージョン）
npm run generate -- --box -2,3,-3,2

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
ExecStart=/usr/bin/env npm run generate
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
