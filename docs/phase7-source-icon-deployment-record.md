# 列車一覧ソースアイコン変更・本番 Worker 反映記録（2026-12-17 UTC）

> **履歴文書（実行記録・現行手順ではない）**: 列車一覧ソースアイコン変更時の検証・本番デプロイ記録です。現行の UI 仕様は [vehicle-position-estimation.md](vehicle-position-estimation.md)、分類は [verification-history.md](verification-history.md) を参照してください。

> 対象コード: **`e7b88d53eb2f4dad9e4f54a9edbcffdce8543977`**（`feature/vehicle-live-api`）。本番はコード変更のみを反映し、Node origin・Tunnel・DNS・Minecraft/MOD・Quadlet・R2・認証設定は変更していません。秘密値・認証クッキー・実車両 ID・非公開路線情報・生座標は記録に含めていません。結果 JSON / ログはローカル `~/minecraft/phase7-h6-20261217/source-icon-deploy/`（mode 0700）に保存しています。

## 1. 変更内容

- `worker/public/icons.svg` を新設し、Lucide の 4 シンボル（`crosshair` / `route` / `radar` / `locate-fixed`）を単一のリポジトリ内 SVG スプライトとして定義。外部 CDN・追加 npm 依存は使用していません。
- 列車一覧（`#train-list-body .jr-list-card`）の位置ソース表示を、15px の `<svg><use href="/icons.svg#...">` アイコンに置換。
  - 観測補正済み推定（Hybrid corrected）: `crosshair`（tooltip / aria-label: `観測補正済み推定`）
  - 従来推定（estimate / legacy）: `route`（`従来推定`）
  - 観測途絶中（`observation_lost`）: `radar`（`観測途絶中`）
  - 実座標（measured / actual）: `locate-fixed`（`実座標`、partial は `実座標（一部欠損）`）
- 各バッジは `role="img"`・`aria-label`・`title` を保持し、内部 SVG は `aria-hidden="true"`・`focusable="false"`。hover 時の正式名称とアクセシブルネームを維持しています。
- 列車詳細カード（選択時）のテキストラベル（`trainSourceBadgeText(tr)`）は変更していません。
- Lucide（ISC License）および `crosshair` の由来である Feather（MIT License）の帰属表示を、アプリ内ライセンスモーダルと `THIRD_PARTY_NOTICES.md` に追加。既存の MTR 等の帰属表示は維持。
- アセットキャッシュバストを `app.js?v=46` / `style.css?v=30` に更新。

## 2. 検証結果

| 項目 | 結果 |
|---|---|
| `npm test` | **139 / 139 pass、0 fail**（新規 `test/source-icons.test.mjs` 3 件を含む） |
| `npm run typecheck` | 成功 |
| `node --check worker/public/app.js` | 成功 |
| `git diff --check` | 問題なし |
| ローカルブラウザ（headless Chromium 156、Playwright core 1.64.1、1440×900） | 下記 4 状態・詳細カード・ライセンスモーダルすべて PASS |

ローカルブラウザ検証は、変更済み `worker/public` と `dist` をローカル Worker アダプタ（試験用パスワード認証）で配信し、既存の staging Node origin（`127.0.0.1:8790`、読み取りのみ）の実データを上流に使用しました。本番 Worker・staging Worker・Node origin の設定・コードは変更していません。

- **Measured（実座標）** `?trainMode=measured`: 列車一覧 75 件すべて `locate-fixed`、`15×15` 表示、`/icons.svg#locate-fixed` 200 (`image/svg+xml`)、SVG 実描画・aria/title 一致、詳細カードはテキスト `実座標`、console/pageerror 0。
- **Estimate（従来推定）** `?trainMode=estimate`: 一覧 80 件すべて `route`、tooltip/aria `従来推定`、詳細カードはテキスト `推定`、console/pageerror 0。
- **Hybrid 補正済み** `?trainMode=hybrid`: 一覧 78 件中 66 件 `crosshair`（残り 12 件は未補正の `route`）、tooltip/aria `観測補正済み推定`、詳細カードはテキスト `観測補正済み推定`、SSE 接続・console/pageerror 0。
- **Hybrid 観測途絶**（ローカル検証内で `/api/vehicles` の後続取得を遮断し 20 秒超経過を意図的に再現）: 一覧 82 件中 65 件 `radar`（残り 17 件 `route`）、tooltip/aria `観測途絶中`、詳細カードはテキスト `推定（観測途絶）`。遮断によるネットワークエラー 3 件のみで、UI 例外なし。
- **ライセンスモーダル**: Lucide・ISC License・Feather・既存 MTR 表記を表示。
- 全状態でアイコンの境界ボックスは 15×15px、`use` の実描画 bbox が正値、スプライト応答 200 を確認。スクリーンショットはローカル `/tmp/opencode/source-icons-*.png` に保存。

## 3. 本番 Worker デプロイ

- 事前記録: 本番 `rail-map` のデプロイ前 version **`8483e3e5-7a96-4f4e-91f7-4128b75f0bab`**（deployment `e931f1cc-0f94-40df-b298-d5259c6e13c0`、2026-12-16T18:04:18Z、メッセージ「Phase 7 production: Hybrid default + SSE + public vehicles (85d89d1)」）。
- 実行コマンド: `wrangler deploy --config worker/wrangler.local.toml --name rail-map --keep-vars --message "Train-list source badges: Lucide SVG icons (e7b88d5)"`（staging 設定は未使用、staging デプロイなし）。
- デプロイ結果: アップロードは `icons.svg` / `app.js` / `index.html` / `style.css` の 4 件のみ、カスタムドメイン `railmap.mc.liquidcatmofu.dev` を維持。**デプロイ後 version `7796dba4-0f43-4416-a4e7-9076e12e28a5`**（deployment `bb6d73de-5e90-4e53-8a0a-3ec02fadeb69`）。ロールバック先として旧 version `8483e3e5...` を保持。
- 設定比較（デプロイ前後 JSON）:
  - Worker bindings（ASSETS、R2 `MAP_BUCKET=rail-map-tiles` / `SITES_BUCKET=rail-map-sites`、`AUTH_MODE=discord`、Discord guild/role、Hybrid/SSE 用 vars、`LIVE_UPSTREAM_URL` 等）: **完全一致**。
  - secret 名（`DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET`, `LIVE_UPSTREAM_SECRET`, `SESSION_SECRET`）: **一致**（値は変更せず）。
  - `script_runtime`（assets 設定、compatibility_date、usage_model）: **一致**。
  - `worker/wrangler.local.toml` SHA-256 は `bafbf655...f8ebf6a0` のまま未変更。
- 本番外部確認（ブラウザ UA、`post-external-checks.json`）:
  - `/healthz` 200 `ok`、`/` 302 `https://railmap.mc.liquidcatmofu.dev/auth/login`。
  - 未認証 `/api/live`・`/api/vehicles`・`/api/stream` はすべて 401 `{"error":"Unauthorized"}`。
  - `/auth/login` 200、`/auth/login?go=1` は 302 `discord.com` へ state cookie 付きで遷移（Discord 認証は回避せず、ログイン完遂は未実施）。
- 本番 Node origin / Tunnel / Minecraft: `rail-map-live.service` active PID **1049**、`rail-map-tunnel.service` active（Tunnel PID **1053**）、`~/rail-map-prod/current` → `releases/85d89d1` 不変。Minecraft は running / online 1 / autostop enabled（`players_online`）の読み取り確認のみで、開始・停止・操作なし。Quadlet・DNS・R2・MOD への変更なし。
- ステージング環境は稼働を維持し、デプロイ・設定変更なし。

## 4. 残作業（運用者確認）

- エージェントは本番 Discord 認証をバイパスできないため、**本番ログイン後の実画面でのアイコン表示確認は運用者に委ねます**。通常 URL（Hybrid）、`?trainMode=estimate`、`?trainMode=measured` で列車一覧を開き、各ソースアイコン・hover tooltip・詳細カードのテキストラベル維持を目視確認してください。
- 重大な表示不具合がある場合のロールバック先は旧 version `8483e3e5-7a96-4f4e-91f7-4128b75f0bab`（必要に応じて Wrangler のロールバック手順で戻す）。
