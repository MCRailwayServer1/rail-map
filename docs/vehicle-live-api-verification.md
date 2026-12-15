# Phase 5 車両実座標 API 検証記録（修正版 V-R01〜V-R07）

## 1. 基準コミット・作業ブランチ

| 対象 | 参照 SHA / 状態 |
|---|---|
| rail-map 今回修正基準 | `cf94ac110f64eae0af673cc6c7dd21d8f2f2eba8`（Phase 5 実装コミット、作業ブランチ HEAD） |
| rail-map 作業ブランチ | `feature/vehicle-live-api` |
| Phase 5 実装前 main | `cdd6996dfc33d602480dfebeecfc7dfd0542bf55` |
| mtr_utilities 上流参照 SHA | `a5a6b72e2d1c0fad9aef040ea4c1a3e584851a02`（`liquidcatmofu/mtr-utilities` `feature/external-api-v1`、変更なし） |
| 着手時作業ツリー | ベースライン確認時は未コミット変更なし（既存の Phase 5 実装差分のみ） |

## 2. 実行環境

| 項目 | 値 |
|---|---|
| OS | Linux 6.12.121+deb13-amd64 |
| Node.js | v26.15.0 |
| npm | 11.21.3 |
| Worker / TypeScript | `worker/tsconfig.json`（TypeScript 5.8 系） |
| JDK / Minecraft / MTR / Forge / TSC | 未実施（この環境に実機なし） |
| ブラウザ実機・Podman / Tunnel 実接続 | 未実施（この環境に実機・ブラウザなし） |

## 3. 実行コマンドと結果

### 3.1 修正前ベースライン（`cf94ac1` 作業開始時）

```sh
npm test
npm run typecheck
node --expose-gc generator/bench_vehicles.mjs /tmp/opencode/vehicle-sync-baseline.mjs
```

- `npm test`: **76 tests / 76 pass / 0 fail**
- `npm run typecheck`: 成功
- Node マイクロベンチ（合成・Node 上のみ）は下表のとおり。

### 3.2 修正後（最終確認）

```sh
npm test
npm run typecheck
node --check worker/public/app.js
node --check worker/public/view3d.js
node --check worker/public/routing/vehicle-sync.js
node --check generator/live_vehicles.mjs
node --expose-gc generator/bench_vehicles.mjs
```

- `npm test`: **92 tests / 92 pass / 0 fail**（既存 76 件を維持し、V-R01〜V-R05 の新規テストを追加）
- `npm run typecheck`: 成功
- 変更 JS の `node --check`: 成功（既存テストの一括構文検査にも `vehicle-sync.js`・`live_vehicles.mjs`・`bench_vehicles.mjs` を追加）
- 既存 `/api/live`・SDK・経路探索・発車標・L-01〜L-11・B-01〜B-08 等の回帰テスト: すべて成功

## 4. V-R01〜V-R05 の修正内容と自動試験

| ID | 修正内容 | 主な試験 |
|---|---|---|
| V-R01 | 履歴を最大 3 世代へ拡張。描画時刻 `T=estimatedUpstreamTime-1500ms` から隣接 2 世代（`S0/S1` または `S1/S2`）を選択し、最新世代の車両存在・号車 index を正として補間。区間外は最古/最新へクランプし外挿なし。`renderedAt` と最新 `capturedAt` を分離。クランプ回数を診断集計 | `test/vehicle-sync.test.mjs` V-R01 3 世代等速例・区間連続性・境界/クランプ・消滅/新規/号車欠落/partial/routeId 変更スナップ・3 世代上限 |
| V-R02 | 診断比較を「最新スナップショットの生アンカー（補間なし）」と「同じ `capturedAt` で再評価した推定（smoother 非汚染）」に変更。両者の号車端点中心の算術平均を代表位置とし、partial/曖昧 UID/未対応/重複対応/無効座標/推定範囲外/編成不一致を理由別除外。新 sequence または手動対応変更時のみ計算し、診断無効時は比較なし。オーバーレイ比較線を統計入力位置と一致 | `test/vehicle-sync.test.mjs` V-R02 誤差 0・既知誤差・除外理由・上限 256 / 重複集計防止。アプリはコード監査 |
| V-R03 | Worker の `X-Vehicle-Age-Ms` を厳密な 10 進非負安全整数のみ許可し、欠損/不正は 502 `VEHICLES_INVALID_AGE_HEADER`（本文キャンセル）。`ceil(originAge+elapsed)>2000` は 503 `VEHICLES_STALE`。Node の重複 sequence は `max(新年齢, 既存年齢+単調経過)` とし、`capturedAt`/元データ不一致は `VEHICLES_UPSTREAM_INCONSISTENT`。ブラウザは期限切れ入力で既存の新鮮世代を上書きせずバックオフ | `test/vehicle-worker.test.mjs` V-R03、`test/live-vehicles.test.mjs` V-R03 2 件、`test/vehicle-sync.test.mjs` V-R03 状態・ポーラー |
| V-R04 | `LIVE_VEHICLES_VISIBILITY`（既定 `public`、`all`、誤値は設定エラー）を追加。`public` は MTR 標準 Map API メタデータを検証し、`hidden===false` の 16 進 ID のみ allowlist 化。上流全体検証後フィルタし、フィルタ済み本文のみキャッシュ/応答。TTL 60 秒上限、single-flight、期限切れ fail-closed、allowlist 変更時のキャッシュ無効化・旧 in-flight 破棄・同一 sequence 待機。`all` はメタデータ取得なしで全対象配信。認証境界・既存 `/api/live` は不変 | `test/live-vehicles.test.mjs` V-R04 4 件（フィルタ/partial/空/メタデータ障害/期限切れ/変更/旧 in-flight/`all`/HTTP 本文非漏洩）、`test/vehicle-worker.test.mjs` 固定コード転送 |
| V-R05 | Worker 上流非 2xx 本文を `ReadableStream` から最大 4096 バイト（実測）で読み、超過時キャンセル。Content-Length 早期拒否、分割・欠損・虚偽・非 ASCII・遅い本文タイムアウト対応。既知コード許可リストのみ転送。origin 401/403 は 502 に変換しビューア認証切れと区別。404 は明示 `VEHICLES_DISABLED` のみ disabled、その他は回復可能エラー。ブラウザも明示 disabled 以外の 404 で永久停止しない | `test/vehicle-worker.test.mjs` V-R05 2 件（4096 境界・単一/複数チャンク・Content-Length・許可リスト・401/403/404 区別）、`test/vehicle-sync.test.mjs` ポーラー 404 区別 |

### テスト件数の内訳（最終 92 件）

- 既存回帰 59 件 + Phase 5 初期テスト 17 件 + 今回の V-R01〜V-R05 追加 16 件。
- テスト用 fixture はすべて **合成データ**（`test/fixtures/vehicles/README.md` に明記）。実 API 録画ではない。

## 5. V-R06 / V-R07 性能・配信負荷

### 5.1 Node マイクロベンチ（合成データ、Node 上のみ）

同一合成データ（120 km/h 等速・6 両編成、50/100/300 編成、`capturedAt` 0..1000ms、alpha 0..0.9）、同一ランタイム（Node v26.15.0、`--expose-gc`、ウォームアップあり・9 トライアル中央値/p95）で、修正前 `cf94ac1` の `vehicle-sync.js` と修正後を比較しました。

| 編成 × 号車 | 修正前 median / p95 (ms) | 修正後 median / p95 (ms) | heap増減 修正前→後 (MiB) |
|---|---:|---:|---:|
| 50 × 6 | 0.466 / 0.769 | 0.367 / 0.497 | 0.36 → 0.36 |
| 100 × 6 | 0.920 / 1.470 | 1.114 / 1.383 | 0.64 → 0.66 |
| 300 × 6 | 1.325 / 2.273 | 1.477 / 1.785 | 1.95 → 2.00 |

- 100 編成の中央値はやや増、300 編成は p95 が改善、heap 増減はほぼ同等。実行間の JIT/GC ノイズを含み、大規模再設計や TypedArray 化は不要と判断しています。
- 低リスク改善として、受信時に各世代の `vehiclesById` / `carsByVehicleId` Map を構築して 3 世代履歴（最大 3 世代）に保持し、描画フレームでは区間選択後の隣接 2 世代だけを参照するよう `resolveCarInterpolation` に既存号車 Map を渡す最適化を入れています（履歴・Map は最大 3 世代で上限、無制限キャッシュなし）。
- この数値は **Node の合成マイクロベンチ**であり、ブラウザ 2D/3D 描画性能・GC 時間・Minecraft MSPT の保証ではありません。

### 5.2 V-R07 配信負荷

- 維持設定: ブラウザ通常 1 Hz、Node 成功キャッシュ 250 ms、Worker Edge Cache なし、R2 書き込みなし、single-flight は MOD アクセスを集約するが Worker↔ブラウザ通信量は利用者数比例。
- 理論例: 100 KiB 応答を毎秒 1 回、10 人が 4 時間 = 144,000 requests/日、約 13.73 GiB/日（無圧縮）。実応答サイズ、圧縮率、取得頻度、利用者数、現行 Cloudflare プラン無料枠・料金は測定時に公式情報で確認が必要。
- **未実施**: 同時 1/5/10/想定ピーク利用者での Worker/Tunnel リクエスト数・バイト数・Node→MOD 実取得数・キャッシュヒット・エラー率・RTT・鮮度/補間クランプ率・Node RSS/CPU・Minecraft MSPT/TPS/GC の実測。実機環境がないため未検証であり、数値を確認済みとして扱っていません。

## 6. 受け入れ試験（RF）との対応

| ID | 状態（この環境） |
|---|---|
| RF-01 | 自動テスト成功（3 世代上限、S0/S1・S1/S2 選択、等速連続性、クランプ） |
| RF-02 | 自動テスト成功（ジッター/欠番/1・2 世代/再開/期限切れ/時計逆行で外挿なし、クランプ） |
| RF-03 | 自動テスト成功（消滅・新規・号車欠落・partial・routeId 変更で復活/誤補間なし） |
| RF-04 | 自動テスト成功（raw 最新と同時刻推定の誤差 0・既知誤差・partial/曖昧/重複/session 変更の扱いはモジュール＋コード監査） |
| RF-05 | 自動テスト成功（代表位置定義・除外理由・上限・重複防止）。実ブラウザ 2D/3D オーバーレイ手動確認は未実施 |
| RF-06 | 自動テスト成功（Worker 年齢ヘッダー欠損/不正 502、経過加算後 >2000 で 503、本文キャンセル） |
| RF-07 | 自動テスト成功（Node 重複 sequence 単調年齢・不整合拒否、ブラウザ期限切れ入力の非採用） |
| RF-08 | 自動テスト成功（既定 `public`、非公開/未知/null/hidden 不正/衝突 ID が Node HTTP 本文に含まれない） |
| RF-09 | 自動テスト成功（`all` で上流対象全配信、認証・/API live 回帰なし） |
| RF-10 | 自動テスト成功（設定誤記・メタデータ障害/期限切れ fail-closed 503、正常 0 本と区別） |
| RF-11 | 自動テスト成功（allowlist 変更・キャッシュ無効化・旧 in-flight 破棄・同一 sequence 待機） |
| RF-12 | 自動テスト成功（4096 バイト境界/超過キャンセル/Content-Length/許可リスト/秘密非転送） |
| RF-13 | 自動テスト成功（401/403 origin と Worker 認証の区別、明示 disabled 以外の 404 は回復可能） |
| RF-14 | 既存自動テストすべて成功。実ブラウザ手動回帰は未実施 |
| RF-15 | `npm test` 92/92、`npm run typecheck`、JS 構文検査成功 |
| RF-16 | 履歴最大 3 世代、診断各種最大 256 件、メタデータ TTL 最大 60 秒・既存依存追加なしをコード/テストで確認 |
| RF-17 | Node 合成マイクロベンチと理論配信量は記録。実機負荷・配信負荷は未実施（理由: 実機・ブラウザ環境なし） |

## 7. 実機未検証・残存制約

- 実 Minecraft / MTR / TSC からの実座標、旧 Forge クライアント併用、2D/3D の立体交差・曲線・勾配・停車・追い越し・折返し、通信断・再起動、公開範囲、Tunnel/Podman 実接続、長時間稼働・本番相当負荷は未実施であり、別途リリース条件として実施が必要です。
- `public` の公開判定は MTR 標準 Map API の `hidden === false` を厳密に要求します。`hidden` 省略を公開とみなす MTR 4.0.5 の実データ契約は本環境で確認できていないため、根拠なしに許可せず除外しています（既存 `/api/live` の挙動は維持）。実機データで省略がある場合は契約確認とテスト追加が必要です。
- 公開設定変更はメタデータ TTL 60 秒・配信済みブラウザの鮮度上限 2 秒・MTR 標準 API キャッシュのため即時回収を保証しません。機密性が高い場合は変更前に車両配信を停止する運用が必要です。
- 補間の飛び越え/急 turn/同一点/寸法変更スナップ閾値は暫定値です。3 世代でも任意の通信ジッターに対する完全な連続性は保証できず、クランプ回数を診断で計測します。
- 実機の RTT・低 TPS・高負荷での配信パラメータ調整、`LIVE_VEHICLES_VISIBILITY=all` の公開範囲承認、Cloudflare プラン・有料リソース・本番デプロイ・秘密変更・実サーバ再起動は行っていません。
