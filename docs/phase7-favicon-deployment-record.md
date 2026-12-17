# ファビコン追加・本番 Worker 反映記録（2026-12-17 UTC）

> **履歴文書（実行記録・現行手順ではない）**: favicon 追加時の検証・本番デプロイ記録です。現行の配信・認証・運用は [setup.md](setup.md) / [operations.md](operations.md)、分類は [verification-history.md](verification-history.md) を参照してください。

> 対象コード: **`f695a5aa8a7c6e024d36aeeb3931cb7275bca0ea`**（`feature/vehicle-live-api`）。本番 Worker のコード/アセットのみを反映し、Node origin・Tunnel・DNS・Minecraft/MOD・Quadlet・R2・認証設定は変更していません。秘密値・認証クッキー等は記録に含めていません。結果 JSON / ログはローカル `~/minecraft/phase7-h6-20261217/favicon-deploy/`（mode 0700）に保存しています。

## 1. 追加・変更内容

- 提供された SVG を `worker/public/favicon.svg` として配置（64×64 viewBox）。
- 同 SVG から以下を生成:
  - `worker/public/favicon.ico`: 16×16 / 32×32 / 48×48 の 3 画像を格納した PNG-in-ICO（2,608 bytes）。
  - `worker/public/apple-touch-icon.png`: 180×180 RGBA PNG（6,017 bytes）。
- 地図画面（`worker/public/index.html`）とログイン画面（`worker/src/auth.ts` の共通 `htmlPage`）の両方に以下を追加:
  - `<link rel="icon" type="image/svg+xml" href="/favicon.svg">`
  - `<link rel="icon" type="image/x-icon" href="/favicon.ico" sizes="any">`
  - `<link rel="apple-touch-icon" href="/apple-touch-icon.png" sizes="180x180">`
- `worker/src/index.ts` に完全一致パスの favicon 公開ルートを追加（`/favicon.svg`・`/favicon.ico`・`/apple-touch-icon.png` のみ）:
  - 認証必須ルートより前に処理し、ログイン画面からも取得可能。
  - `GET` / `HEAD` のみ許可（それ以外は 405・`Allow: GET, HEAD`）。
  - `Content-Type` を明示し、`Cache-Control: public, max-age=86400`・`X-Content-Type-Options: nosniff` を付与。
  - Assets の `ETag` を保持し、`If-None-Match` に対する 304 をそのまま返却。
  - `/`・`/api/*` 等の認証境界は変更なし。`/favicon.svg/extra` のような別パスは公開しない。
- `generator/local_preview_server.mjs` のローカル MIME に `.ico`（`image/x-icon`）を追加。
- 回帰テスト `test/favicon.test.mjs` を追加（アセット形式・寸法、両画面の link、認証境界、キャッシュヘッダー、304、405）。

## 2. 検証結果

| 項目 | 結果 |
|---|---|
| `npm test` | **142 / 142 pass、0 fail**（新規 favicon テスト 3 件を含む） |
| `npm run typecheck` | 成功 |
| `node --check worker/public/app.js` / `generator/local_preview_server.mjs` | 成功 |
| `git diff --check` | 問題なし |
| ローカルブラウザ（headless Chromium 156、Playwright core 1.64.1、1440×900） | 全項目 PASS |

ローカルブラウザ検証は、変更済み `worker/public` / `worker/src` をローカル Worker アダプタ（試験用パスワード認証）で配信し、既存 staging Node origin を上流に使用（読み取りのみ）。本番・staging Worker の設定やコードは変更していません。

- **ログイン画面**（`/auth/login`、未認証）: favicon 3 link を確認。3 アセットとも認証なしで 200、正しい Content-Type、`Cache-Control: public, max-age=86400`、`ETag`、`nosniff` を確認。画像デコード成功（ICO は 48×48 選択、apple-touch-icon は 180×180）。
- **地図画面**（パスワードログイン後 `/`）: favicon 3 link を確認。3 アセット 200 / キャッシュヘッダー / 画像デコード成功。同一ブラウザコンテキストで再取得時の `transferSize` は 0（ブラウザキャッシュ利用）を確認。`If-None-Match` で 304 を確認。
- 未認証境界: `/` は 302 `/auth/login`、`/api/live` は 401 JSON のまま。コンソールエラー・失敗リクエスト 0。
- スクリーンショット: `/tmp/opencode/favicon-login.png`、`/tmp/opencode/favicon-map.png`。

## 3. 本番 Worker デプロイ

- 事前記録: デプロイ前 version **`7796dba4-0f43-4416-a4e7-9076e12e28a5`**（deployment `bb6d73de-5e90-4e53-8a0a-3ec02fadeb69`、メッセージ「Train-list source badges: Lucide SVG icons (e7b88d5)」）。デプロイ前の本番 `/favicon.svg`・`/favicon.ico`・`/apple-touch-icon.png` はすべて 302 `/auth/login` であることを記録。
- 実行コマンド: `wrangler deploy --config worker/wrangler.local.toml --name rail-map --keep-vars --message "Add favicon assets for map and login screens (f695a5a)"`（staging デプロイなし）。
- デプロイ結果: アップロードは `favicon.svg` / `favicon.ico` / `apple-touch-icon.png` / `index.html` の 4 件のみ。カスタムドメイン `railmap.mc.liquidcatmofu.dev` を維持。**デプロイ後 version `4959c039-8c0c-401c-b3a0-14d85d492104`**（deployment `2ea9e9a5-6394-4ac0-b36d-0ba4d4908126`）。ロールバック先として旧 version `7796dba4...` を保持。
- 設定比較（前後 JSON）: Worker bindings、secret 名 4 件（`DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET`, `LIVE_UPSTREAM_SECRET`, `SESSION_SECRET`）、`script_runtime` は**完全一致**。`worker/wrangler.local.toml` SHA-256 は `bafbf655...f8ebf6a0` のまま未変更。
- 反映後の本番外部確認（ブラウザ UA、`post-external-checks.json`）:
  - `/favicon.svg` 200 `image/svg+xml`、`/favicon.ico` 200 `image/x-icon`、`/apple-touch-icon.png` 200 `image/png`。3 件とも **認証なしで取得可能**、`Cache-Control: public, max-age=86400`、`X-Content-Type-Options: nosniff`、`ETag` あり、`If-None-Match` で 304。取得バイト列はローカル配置ファイルと完全一致（SHA-256 一致）。
  - `/auth/login` 200、HTML に SVG / ICO / apple-touch-icon の 3 link を含む。`/auth/login?go=1` は 302 `discord.com` へ state cookie 付きで遷移（Discord 認証は回避せず、ログイン完遂は未実施）。
  - `/healthz` 200、`/` 302 `/auth/login`、未認証 `/api/live`・`/api/vehicles`・`/api/stream` はすべて 401 `{"error":"Unauthorized"}`。
- 本番 Node origin / Tunnel / Minecraft: `rail-map-live.service` active PID **1049**、`rail-map-tunnel.service` active（Tunnel PID **1053**）、`~/rail-map-prod/current` → `releases/85d89d1` 不変。Minecraft は読み取り確認のみで、開始・停止・設定変更・操作なし。Quadlet・DNS・R2・MOD への変更なし。
- ステージング環境は稼働を維持し、デプロイ・設定変更なし。

## 4. 運用者確認

- 本番の Discord 認証済み地図画面はエージェントがログインできないため、ログイン後のブラウザタブに新アイコンが表示されることの最終目視は運用者に委ねます（ログイン画面は未認証で取得可能な HTML と favicon アセットを本番外部から確認済み）。
- 重大な不具合時のロールバック先: `7796dba4-0f43-4416-a4e7-9076e12e28a5`。
