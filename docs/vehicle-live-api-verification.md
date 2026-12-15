# Phase 5 車両実座標 API 検証記録

## 1. 基準コミット・実装ブランチ

| 対象 | 参照 SHA / 状態 |
|---|---|
| rail-map 基準コミット | `cdd6996dfc33d602480dfebeecfc7dfd0542bf55`（`main`、実装着手時 HEAD、差分なしを確認） |
| rail-map 実装ブランチ | `feature/vehicle-live-api`（`main` から作成） |
| mtr_utilities | `liquidcatmofu/mtr-utilities` `feature/external-api-v1` の参照 ref SHA: `a5a6b72e2d1c0fad9aef040ea4c1a3e584851a02`（`git ls-remote` で確認。本リポジトリからは変更なし。契約は指示書記載の External API v1 / v0.3.0 仕様に基づく） |
| rail-map `origin/main` 再確認 | `cdd6996dfc33d602480dfebeecfc7dfd0542bf55` |

## 2. 実行環境

| 項目 | 値 |
|---|---|
| OS | Linux 6.12.121+deb13-amd64 |
| Node.js | v26.15.0 |
| npm | 11.21.3 |
| Worker / TypeScript | `worker/tsconfig.json`（TypeScript 5.8 系） |
| ブラウザ実機 | 未実施（この環境にブラウザ/手動試験環境なし） |
| Forge / MTR / TSC | 未実施（この環境に Minecraft サーバ・mtr-utilities 実機なし） |

## 3. 実施コマンドと結果

### 3.1 実装着手時ベースライン（変更前）

```sh
npm test
npm run typecheck
```

- `npm test`: 59 tests / 59 pass / 0 fail
- `npm run typecheck`: 成功

### 3.2 実装後

```sh
npm test
npm run typecheck
```

- `npm test`: 76 tests / 76 pass / 0 fail（既存 59 件 + 新規 17 件。`test/fixtures/vehicles/` の合成 fixture 検証を含む）
- `npm run typecheck`: 成功
- `node --check` による `app.js` / `view3d.js` / `vehicle-sync.js` / `live_vehicles.mjs` 構文確認: 成功

新規テストの内訳: `live-vehicles.test.mjs` 7 件、`vehicle-worker.test.mjs` 3 件、`vehicle-sync.test.mjs` 7 件。

## 4. mock 試験と実機試験の区別

### mock / 合成データで確認した範囲

- Node→MOD 中継: モック fetch とローカル mock HTTP origin（`test/live-vehicles.test.mjs`）で、認証、single-flight、キャッシュ TTL、年齢ヘッダー更新、2 秒鮮度上限、タイムアウト（本文読み取り含む）、リダイレクト拒否、401/404/非 JSON/schema 不一致/サイズ超過の固定エラー、遅延バックオフ、`sequence` 逆行拒否、秘密非漏洩を確認。
- `live_server.mjs`: ローカル mock HTTP origin を使い、`/api/vehicles` の `X-Live-Secret` 認証（未認証 403 で上流未到達）、POST 405、成功時 200 / `Cache-Control: private, no-store` / `X-Vehicle-Age-Ms` / 64-bit ID 文字列保持、250 ms キャッシュ、`/api/live` 非変更を確認。
- Worker: `test/vehicle-worker.test.mjs` で未認証 401・POST 405・無効 404 `VEHICLES_DISABLED`、上流 fetch 非発生、設定 URL と `X-Live-Secret` のみ転送、ストリーム転送、中継経過加算、上流ヘッダー/秘密除去、固定エラー非キャッシュを確認。
- ブラウザ状態モジュール: `test/vehicle-sync.test.mjs` で schema/64-bit/重複検証、年齢 RTT/単調時計、重複 sequence 非リセット、セッション切替・遅延旧応答拒否、capturedAt 逆行リセット、ソース選択表、号車 index 補間、アンカー反転対応、テレポート/同一点スナップ、部分欠損、車体軸/Y/幅/代表中心、ポーリング直列化・abort・バックオフ上限・401/無効停止、診断上限・手動対応のみ/統計を確認。
- 既存回帰: `/api/live`、SDK、経路検索、発車標、L-01〜L-11、B-01〜B-08、N-01〜N-05、R-05/R-06/R-09/R-10、P2-01/P3-01 などの既存テストがすべて成功。

### 未実施（実機確認が必要）

- V-18: Podman 内外の実接続、Cloudflare Tunnel 経由の実通信、旧 Forge クライアント併用、本番相当負荷。
- 実機ワールドでの 2D / 3D 手動描画試験（直線・曲線・勾配・立体交差、追い越し、閉塞停止、駅停車、折返し、入出庫、無人稼働、サーバ再起動、MOD API 無効化、通信断、低 TPS）。この環境にはブラウザ・Minecraft サーバがないため未実施。
- 実 API の実測レスポンスによる fixture 採取（本記録の fixture は `test/fixtures/vehicles/README.md` に明記のとおりすべて**合成データ**）。
- 実負荷測定（利用者数別の Worker/Tunnel リクエスト数・通信量・CPU/MSPT/メモリ）は未実施。理論値のみ: 1 台 1 Hz で 3600 req/時、100 KiB 無圧縮で約 352 MiB/時。
- 上流の実機検証記録・旧 Forge クライアント互換性・負荷試験は指示書時点でも未確認であり、本実装でも独立再実行していない。

## 5. 受け入れ試験との対応（mock 範囲）

| ID | 状態（この環境） |
|---|---|
| V-01 | 既存自動テスト回帰なし（確認済み）。実ブラウザ手動回帰は未実施 |
| V-02 | Node/Worker 無効時は上流 fetch なし・ブラウザは推定へフォールバック（自動テスト確認） |
| V-03 | ソース選択が全体単位、正常 0 本で vehicle source 空表示（自動テスト確認） |
| V-04 | partial / 号車欠落 / 未知路線 / routeId null（自動テスト・合成 fixture 確認） |
| V-05 | 正負 64-bit ID 文字列保持・重複 ID/index 拒否（自動テスト確認） |
| V-06 | 同 sequence 年齢非リセット・逆順/欠番/セッション変更/時計補正（自動テスト確認） |
| V-07 | 期限切れ 503・タイムアウト・不正 JSON・サイズ超過・外挿なし（自動テスト確認） |
| V-08〜V-10 | 幾何・補間・同一モデル参照は単体/ソース監査で確認。実ブラウザ 2D/3D 手動試験は未実施 |
| V-11 | 実座標経路が liveSnapshot/networkLoadState に依存しないことをコード監査で確認。手動試験は未実施 |
| V-12 | ソース切替時の選択/追尾/smoother クリアをコード監査で確認。手動試験は未実施 |
| V-13 | Worker/origin 未認証拒否・固定エラー・秘密非漏洩（自動テスト確認） |
| V-14 | 並行要求 in-flight 集約・期限切れ非 200（自動テスト確認） |
| V-15 | 非表示/レイヤー停止で abort・停止、401 で推定非使用・停止（自動テスト/コード監査） |
| V-16 | 診断は明示有効時のみ・同時刻 capturedAt 再評価・手動対応のみ・固定上限（単体/コード監査） |
| V-17 | 履歴最大 2 世代・ポーリング次回スケジュール・キャッシュ/タイマー非累積は単体/コード監査。長時間実機は未実施 |
| V-18 | 未実施（実機確認待ち） |

## 6. 既知の未確定・運用判断事項

- 配信パラメータ（5 ticks / 250 ms / 1 Hz / 1500 ms / 2000 ms / バックオフ上限 15 s）は指示書の初期暫定値。実機 RTT・低 TPS・高負荷での調整は測定後。
- 補間の飛び越え閾値（`速度×Δt×1.5 + 10m`）、急 turn 閾値（約 78°）、同一点/寸法変化スナップは暫定。実機測定で確認が必要。
- 実座標の進行方向・先頭車・ロール角は API から保証されないため表示しない。`deviationMillis` の早着/遅延表現も未確認のため断定しない。
- 実機で mtr_utilities の公開対象と既存公開ポリシーの差を確認し、必要なら運用者承認を得るまで本番公開しない。
- Cloudflare プラン変更・有料リソース・本番デプロイ・秘密変更・実サーバ再起動は行っていない。
