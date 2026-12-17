# Phase 5 車両実座標 API 検証記録（修正版 V-R01〜V-R07）

> **履歴文書（検証記録・現行仕様ではない）**: 車両実座標 API の V-R 系検証と追加修正の記録です。現行仕様は [vehicle-live-api.md](vehicle-live-api.md) / [vehicle-position-estimation.md](vehicle-position-estimation.md)、分類は [verification-history.md](verification-history.md) を参照してください。

> 更新注記（2026-12-16 16:45 JST）: 以下の履歴は各実施時点の記録です。Phase 6 の Cloudflare 試験環境実通信、Workers redirect 互換修正、P6-01〜19 の最終状態は [phase6-integration-verification.md](./phase6-integration-verification.md)（特に 2.1・3・10章）、手動試験案内は [phase6-manual-test-guide.md](./phase6-manual-test-guide.md)、Phase 7 設計比較は [phase7-transport-efficiency-design.md](./phase7-transport-efficiency-design.md) を参照してください。Tunnel/Worker 経由の未実施記載は 13章で更新しています。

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

## 8. Phase 6 追加修正・再検証（2026-12-16）

### 8.1 環境・SHA

| 項目 | 値 |
| --- | --- |
| rail-map 実行コード SHA | `dbc03156a3c13446bad228fa24b3c7a915e7efdf`（`feature/vehicle-live-api`、文書追加前） |
| mtr-utilities 対応 SHA | `9ccd7c4ffba5fe99527ee220bf13fd181ccf3594`（`feature/external-api-v1`、文書追加前） |
| 変更前基準 SHA | rail-map `86c73a5269f8c671ed91342acf689e9d14bf4815` / mtr-utilities `a5a6b72e2d1c0fad9aef040ea4c1a3e584851a02` |
| OS / CPU / RAM | Debian GNU/Linux 13 (trixie) / Linux 6.12.121+deb13-amd64 / 8 CPU / 31 GiB |
| Node / npm | Node.js `v26.15.0` / npm `11.21.3` |
| JDK（MOD ビルド） | Eclipse Temurin `17.0.21.1+2`（ローカル展開先 `/tmp/opencode/jdk17`） |
| MOD ビルド成果物 | `mtr_utilities-0.3.0.jar` SHA-256 `f919f7b6cfa69703865635f321862a0c0bed7800c6a8d065f4e1e99ad3df5a68` |
| 実稼働環境（読み取り調査のみ） | Minecraft 1.20.1 / Forge `47.4.23` / Java 21 コンテナ（rootless Podman + Quadlet）/ MTR `4.0.5` / JourneyMap `5.10.3` / 導入済み MOD は `mtr_utilities-0.2.1.jar`（SHA-256 `5ed5c354a09a62e8d57bbdb23c286aeb9e9c5a08f0a5802fafe1d4f94ad54a14`） |
| 実稼働 External API 状態 | 未導入・無効（0.2.1 JAR に External API なし、`world/serverconfig/mtr_utilities-server.toml` に `[externalApi]` なし） |
| 実稼働 Node origin / Tunnel | `rail-map-live.service`（127.0.0.1:8789）および `rail-map-tunnel.service` が active。秘密・接続先の秘密値は未記録 |
| 実稼働ワールド / バックアップ | `~/minecraft/rail/world`（約 5.5 GiB）、FTB Backups 約 3.9 GiB が `~/minecraft/rail/backups` に存在 |

### 8.2 修正内容

- **V-R08（公開判定の有効期限）**: `generator/live_vehicles.mjs` で公開判定メタデータの有効性を取得開始時だけでなく、車両取得完了・キャッシュ公開・キャッシュヒット・上流応答確定時に再検証するようにしました。メタデータ更新成功ごとに内部 epoch を進め、期限切れ・更新失敗・更新中・allowlist 変更・設定変更（`public`/`all`、`MTR_API_URL`、dimension）で開始済み in-flight を 200 にしません。同一内容の更新でも旧 in-flight は 503 `VEHICLES_VISIBILITY_CHANGED` として失敗し、次のリクエストが新 epoch で再取得します（無制限再試行なし）。`all` キャッシュに `visibilityMode` を持たせ、`public` へ流用しません。
- **V-R09（診断オーバーレイの鮮度）**: `evaluateDiagnosticOverlayAvailability` を `vehicle-sync.js` に追加し、`app.js` の 2D 描画・3D provider・比較再計算・タブ visibilitychange・401/disabled で最新実座標が現在値でない場合はオーバーレイの実座標/推定ゴースト、比較線、現在の対応候補を消去し、状態を明示します。過去の統計・JSON 出力は保持し、復旧時は新 snapshot の `capturedAt` で再評価します。毎フレームの再計算は行いません。
- **契約不一致の修正（実データ由来ではないが本番シリアライザーで発見）**: MOD の `ApiJsonSerializer` は時刻表なしで `deviationMillis: null` / `realTimeSchedule: null` を出力しますが、rail-map の Node/ブラウザ検証が boolean/finite のみを許可していました。`null` を契約どおり許容し `0`/`false` に変換しないよう両検証関数を修正し、`null` 許容・不正型拒否のテストを追加しました（`routeColor` は MOD 側 record が非 null の整数を出力するため、既存の合成 fixture にある null も互換のため維持）。
- **MTR 4.0.5 公開判定の根拠**: 実 JAR `MTR-forge-4.0.5+1.20.1.jar` の `org.mtr.core.map.Route` / `RouteSchema` を `javap` で確認し、`hidden` は primitive `boolean` で `Route#getHidden()` から構築され、`serializeData` が常に `writeBoolean("hidden", ...)` を出力することを確認しました。現行の厳密な `hidden === false` と一致します（省略・null・非 boolean は fail-closed を維持）。

### 8.3 追加・実行した自動試験

- `test/live-vehicles.test.mjs`: V-R08 の偽時計テスト 3 件（期限切れ中の取得完了 × メタデータ更新失敗/更新成功（同一内容・変更あり）/並行リクエスト、TTL 境界、空 allowlist、`all`→`public` キャッシュ非流用）。既存の V-R01〜V-R07 回帰を維持。
- `test/vehicle-sync.test.mjs`: V-R09 の状態遷移テスト（鮮度内失敗・2 秒超過・復旧・セッション変更・0 本・partial・タブ復帰相当の reset・401・disabled）と 2D/3D 配線ガードの検査。`null` スケジュールフィールドの検証テスト。
- `test/vehicle-integration.test.mjs`: MOD 本番 `ApiJsonSerializer.serializeVehicles` で生成した合成 fixture `test/fixtures/vehicles/mod-serializer-{complete,partial}.json`（生成元 SHA・合成データであることを fixture README に明記）を、mock HTTP origin → Node `live_server`（`public` フィルタ）→ Worker handler → `VehicleSyncState` まで結合。実機録画ではなく、実機条件の PASS ではない。
- `test/worker_and_pipeline.test.mjs` ほか既存回帰、`unit.test.mjs` の構文検査も継続実行。

実行結果（2026-12-16 JST）:

```sh
cd ~/src/rail-map
npm test
npm run typecheck
node --expose-gc generator/bench_vehicles.mjs
```

- `npm test`: **100 tests / 100 pass / 0 fail**（修正前ベースライン 92/92 を維持し、V-R08/V-R09/統合の 8 件を追加）
- `npm run typecheck`: 成功
- `node --expose-gc generator/bench_vehicles.mjs`（Node 合成データ、Node v26.15.0、各 9 トライアル、`--expose-gc`）:
  - 50 編成 × 6 両: median 0.299 ms / p95 1.010 ms / heap 増減 0.33 MiB
  - 100 編成 × 6 両: median 0.836 ms / p95 1.195 ms / heap 増減 0.66 MiB
  - 300 編成 × 6 両: median 3.824 ms / p95 10.176 ms / heap 増減 2.09 MiB
  - Node 上の合成マイクロベンチであり、実ブラウザ 2D/3D・Minecraft MSPT の測定値ではありません（実行間ノイズを含む）。

### 8.4 未実施・制約

- 実 MOD からの実レスポンス取得・実データ由来 fixture は未実施（本番サーバーへの JAR 導入・設定追加・再起動は運用者承認待ち）。
- 実ブラウザ 2D/3D の手動確認（V-R09 の見た目・操作、P6-14）、実 Forge/MTR クライアント互換、実 Tunnel/Worker 経由の通信、実 Minecraft の TPS/MSPT/GC/CPU 計測、長時間稼働は未実施です。
- 公開設定・既存 `/api/live`・R2・Forge 通信・SDK・発車標・経路探索・Phase 1〜4 の契約は変更していません。

詳細な試験条件・結果・承認待ち項目は [phase6-integration-verification.md](./phase6-integration-verification.md) を参照してください。

## 9. Phase 6 実機単体試験準備・比較検証（2026-12-16 13:50 JST）

### 9.1 3D 診断オーバーレイの修正

- `app.js` の 3D `setLiveProvider` が `pairLines`・`realCenters`・`estimateCenters` を渡していなかったため、3D はマーカー中心に `tr.x/y/z` フォールバックを使い、比較線も手動対応全件（除外対象を含む）へフォールバックし得ました。
- 3D provider に `pairLines: vehicleDiagPairLines`、`realCenters: vehicleDiagRealCenters`、`estimateCenters: vehicleDiagEstimateCenters` を渡すよう修正しました。
- `view3d.js` は `pairLines` 配列がある場合のみ比較線を描画し、除外対象を含み得る `manualPairs` へのフォールバックを削除しました。比較線は 2D と同じく `evaluateVehicleEstimateComparison` で採用された pair のみです。
- `test/vehicle-sync.test.mjs` の V-R09 検査に、3 フィールドの受け渡し・`manualPairs` フォールバック不存在の確認を追加しました。
- 実行コード SHA: `7eee75836125671b8c4a4e2413f5c12a3e3a6fa8`。`npm test` 100/100 pass、`npm run typecheck` 成功を再確認。

### 9.2 Java 21 での MOD API 自己テスト・JVM 自然終了試験

- JDK 21.0.13.1（OpenJDK 21、実稼働コンテナと同じメジャー）で本番 API クラスと子 JVM 試験を直接実行しました。
- コマンド: Gradle の test runtimeClasspath を取得し `/usr/lib/jvm/java-21-openjdk-amd64/bin/java -cp <classpath> dev.liquidcatmofu.mtrutilities.api.ApiSelfTest` を実行（親・子 JVM ともに Java 21）。
- 結果: 17 グループすべて PASS、子 JVM 4 モード（`api-running` / `http-handler-blocked` / `json-worker-blocked` / `stop-requested`）が `System.exit()` なし・タイムアウトなしで自然終了。実行時間約 5.3 秒。

### 9.3 Phase 5 修正版と Phase 6 の同一環境比較ベンチマーク

- 同一環境（Node `v26.15.0`、8 CPU / 31 GiB、`--expose-gc`、同一 `generator/bench_vehicles.mjs`、合成 120km/h・6両、9 トライアル）で、Phase 5 修正版 `86c73a5` の `vehicle-sync.js` と Phase 6 の同モジュールを交互に 11 ラウンド実行しました（各ラウンド別プロセス）。Node 合成マイクロベンチであり、実ブラウザ/Minecraft の代替ではありません。
- ラウンド中央値の中央値（min〜max はラウンド間）:

| 編成 × 号車 | Phase 5 修正版 median / p95 / heap | Phase 6 median / p95 / heap |
|---|---|---|
| 50 × 6 | 0.266 ms (0.256〜0.361) / 0.477 ms / 0.357 MiB | 0.268 ms (0.254〜0.351) / 0.482 ms / 0.356 MiB |
| 100 × 6 | 0.419 ms (0.406〜1.041) / 0.577 ms / 0.659 MiB | 0.432 ms (0.401〜1.070) / 0.565 ms / 0.659 MiB |
| 300 × 6 | 1.895 ms (1.345〜2.871) / 4.484 ms / 2.087 MiB | 1.943 ms (1.362〜2.377) / 4.412 ms / 2.087 MiB |

- 差分は実行間ノイズの範囲で、Phase 6 の描画/補間コードに追加した診断有効性判定は描画フレームの補間処理に影響していません（差は最大数 % 程度、heap は同値）。Phase 6 の主な変更は `vehicle-sync.js` の入力検証と診断状態判定、Node/Worker/3D 配線です。

### 9.4 実機単体試験の準備状況（未実行・承認待ち）

- バックアップ取得・復元検証・ステージングは実施済み（稼働ファイルは未変更）。詳細は `~/minecraft/phase6-20261216/` の `backup/README.md`、`staging/`、`EXECUTION-PLAN.md` を参照。
- 稼働サーバーは 2026-12-16 13:00 JST に `mcww` の自動停止で停止済み（読み取り確認のみ）。`mcww-autostop@rail.timer` は有効。自動停止は正常な 0 人観測 30 分以上・15 分間隔 timer で判定されるため、実機単体試験は起動から 20〜25 分以内に完了する計画とし、延長時は timer の一時停止承認を別途得る方針です。
- 本番 MOD 差し替え・External API 有効化・トークン設定・ループバック限定ポート公開・再起動は、`EXECUTION-PLAN.md` の具体的計画に対する運用者承認後に実施します。Node origin・Tunnel・Worker の変更は引き続き保留です。

## 10. Phase 6 実機 Node origin 結合試験（2026-12-16 14:16〜14:19 JST）

- `feature/vehicle-live-api`（`fc20c3e`）の一時 `live_server.mjs` を既存 8789 とは別のループバックポートで起動し、実 MOD API（127.0.0.1:8890、既存トークンファイルをプロセス内参照）と実 MTR API（読み取り専用 `podman exec ... curl ...:8888` を一時プロキシで中継）へ接続しました。`LIVE_VEHICLES_VISIBILITY=public`。
- 実 MTR: routes 80（hidden true 6 / false 74 / 欠損・不正 0）、公開 allowlist 74。実 MOD raw: 85 台（public 80 / hidden 1 / null route 4 / unknown 0）。Node origin public 応答: 200・80 台・応答 70,932 bytes・age 102ms・両 validator 成功・全 routeId 公開 allowlist 一致。応答/ヘッダーへのトークン・シークレット・非公開 ID/名称漏洩 0。
- キャッシュ TTL 内 2 連続で上流車両取得 1 回・同一 sequence、12 並行（一時プロキシ 350ms 遅延）で上流車両取得 1 回・メタデータ追加 0・全 200・一意 sequence 1。
- メタデータ失効/失敗: 別一時 origin（TTL 1000ms）で期限切れ後プロキシ失敗 → 503 `VEHICLES_VISIBILITY_UNAVAILABLE`、車両上流 0、snapshot なし、復旧後 200。
- `mcww` で online 0 を確認し停止→起動: 停止中は 503（snapshot なし）、起動後は初回 503 `VEHICLES_VISIBILITY_UNAVAILABLE` → 200、sessionId 変化・sequence 4264→2・66 台・契約検証成功。既存 `/api/live` は 200 `ok=true` routes 47 を維持。
- 一時 origin の実測参考値: RSS 65,908→80,160 kB、CPU 150ms/100.7s（wall）、通常応答 median 6.2ms / p95 17.4ms / max 18.9ms（20 回連続、プロキシ遅延なし）、キャッシュヒット 1.9ms、応答 58,148〜59,684 bytes（並行最大 71,115 bytes）。一時プロセスはすべて停止。
- 合成試験と区別: unknown route 除外は既存合成テスト、メタデータ失敗/遅延は一時プロキシ注入、TTL 失効は一時 origin の 1000ms 設定。詳細は [phase6-integration-verification.md](./phase6-integration-verification.md) 7 章。

## 11. MTR 標準 API ループバック公開・Node origin 直接接続試験（2026-12-16 14:25〜14:45 JST）

- 恒久構成として Quadlet に `PublishPort=127.0.0.1:8888:8888` を追加（追加前バックアップ `~/minecraft/phase6-20261216/backup-pre-mtr8888/`、変更前 SHA `3106ee45...`、変更後 `247ac091...`）。`mcww -s rail stop/start` と `daemon-reload` で適用。MTR 側の設定変更は不要。待受はホスト IPv4 ループバック `127.0.0.1:8888` のみで、IPv6・非ループバック待受なし。既存 25565/25575/8890/8789 と既存 Node origin は不変。
- 一時 Node origin（既存 8789 と分離、別ループバックポート、一時プロキシなし）で `MTR_API_URL=http://127.0.0.1:8888`、`MTR_UTILITIES_API_URL=http://127.0.0.1:8890`、`LIVE_VEHICLES_VISIBILITY=public` を設定し検証。
- 実 MTR 標準 API 直接取得: routes 80（hidden true 6 / false 74 / 欠損 0）、stations 72、departures 50 entries、clients 0、応答約 73〜95ms・64,401 bytes。
- `/api/vehicles`: 実 MOD raw 88 台（公開 77 / hidden 2 / null route 9）から Node origin は 200・77 台・partial false・age 48ms・66,332 bytes、両 validator 成功、全 routeId 公開 allowlist 一致、非公開・unknown・null・不正形式 0、トークン/シークレット/非公開 ID・名称漏洩 0。キャッシュ内 2 連続は同一 sequence/capturedAt・age 115→117ms・8.9→2.4ms。10 サンプル性能 median 6.07ms / p95 11.68ms、age median 124ms、66,355〜67,738 bytes。
- 新コード `/api/live`: 200・ok true・source mtr4・36,658 bytes・players 0（生クライアント 0 と一致）。serverTime は raw `cachedResponseTime` と差分 0ms、公開 routes/timings 47、activeTrainHint 85 が独立計算と一致。同一 serverTime で raw departures と比較し 47 路線・595 trip の rel 集合一致、raw 163 グループ→175 グループ、deviation 変化 12 trip・分割 12 路線を確認し到着補正が実データに適用。arrivals 32 件の routeId は全件文字列として取得・hex 変換一致。8 サンプル/約 2.4 秒で serverTime 1 種・fetchedAt 2 種（2 秒キャッシュ 1 回更新）、応答 median 1.62ms（更新時 82.86ms）。漏洩なし。
- 既存 Node origin `/api/live` は 200・ok true・routes 47・players 0 を維持。一時 Node origin は停止済み、8888 ループバック公開設定は維持し、サーバーは `mcww` 通常運用へ復帰。コード修正なし、`npm test` 100/100・typecheck 成功。詳細は [phase6-integration-verification.md](./phase6-integration-verification.md) 8 章。

## 12. 実ブラウザ結合試験（2026-12-16 15:10〜15:32 JST・headless Chromium）

- 実行コード SHA: `6ab2d41a2a647636e408414d9a77de0d1af07a3c`。環境: Chromium headless shell `156.0.8078.4`（Playwright core 1.64.1、SwiftShader WebGL、headless、1440×900 DPR 1、Linux x86_64、8 vCPU / 31 GiB、Node v26.15.0）。
- 実 Worker `worker/src/index.ts` をローカルアダプタ（`ASSETS`/`MAP_BUCKET` をローカルの `worker/public`・`dist` へ読み替え、Edge Cache 無効、AUTH_MODE=password の一時秘密）で実行し、分離した一時 Node origin（127.0.0.1:8791、MTR `http://127.0.0.1:8888`・MOD `http://127.0.0.1:8890`・`public` 直接接続）へ接続。推定専用 Worker（`/api/vehicles` 404 disabled）と合成障害用 Worker/fault proxy（実 MOD へ負荷なし）も一時ループバックで用意し、終了時に全停止。R2・本番 Worker・既存 Node origin/Tunnel は未変更。ブラウザへ上流トークン・シークレットを渡していない。
- **描画・操作**: 実データ 10 スナップショット（72〜74 台、契約検証成功、partial 0、UI エラー 0）。2D/3D 選択・詳細・追尾でソースバッジ `実座標`・号車数 4・向き不明ヒント・lead クラスなし・追尾状態が 2D→3D→2D で一致、WebGL glError 0。既存機能は発車標 6 件、乗換案内 LIVE 候補 2、路線詳細、SDK 200（18 exports）、地図ズーム/パン、推定表示モードを確認。
- **障害（合成 fault proxy）**: 0 本は `実座標 列車:0` で推定非表示、partial は `実座標（一部欠損）` で 1 両・部分取得表示。503（`VEHICLES_UPSTREAM_HTTP_ERROR`）、通信断 502（`VEHICLES_UPSTREAM_ERROR`）、鮮度超過 503 `VEHICLES_STALE`、遅延 504 `VEHICLES_TIMEOUT` は 2 秒経過後に全カード `推定` へ排他切替、復旧 200 で全カード `実座標` へ戻ることを確認。セッション変更で選択/追尾解除、遅延した旧セッション 200 は無視され追尾が維持、タブ非表示 3.2 秒間は応答 0 件・復帰直後 200。診断の鮮度切れで `診断オーバーレイ: 消去済み`・比較候補消去・過去統計維持、復旧で有効に戻ることを確認。
- **診断・位置精度（参考）**: 実データで手動対応 2 行（一意路線名ラベルの自動補助選択）・18 サンプル。3D 距離 n=18 / 中央値 12.96m / p95 167.31m / 最大 167.31m、水平 12.93/167.31/167.31m、Y 差 0.00/1.72/1.72m、速度差 -1.18/17.11/17.11km/h、除外計 776（`unmatched=776`）、JSON 出力 18 件。簡易状態分類は走行中 18 件、停止は同一ラベル対応なしのため N/A。人手目視対応・真値照合・回転/種別/停車状態別の区分は未実施。3D 診断 ON/OFF の画面差分 8.02% ピクセル。診断パネルが上部バーの 3D ボタンを覆う軽微な UI 不具合を発見し、`style.css` を `var(--topbar-h)` 基準に修正（`6ab2d41`、`npm test` 100/100・typecheck 成功）。
- **性能（headless Chromium / SwiftShader / 1440×900・各 5 秒、参考値）**: 実座標 2D 通常 59.7fps（frame median 16.7 / p95 16.7ms、heap 46.46MiB、renderer task 15.5%、API 5回/5秒=1Hz、応答 68,648B）、2D 追尾 59.7fps（16.7/16.8ms、heap 28.45MiB、task 46.1%、70,041B）、3D 通常 14.7fps（99.9/116.7ms、heap 18.60MiB、task 98.0%、68,892B）、3D 追尾 7.2fps（133.3/150.1ms、heap 39.85MiB、task 105.4%、69,493B）。推定のみは 2D 59.9fps（16.7/16.8ms、heap 18.68MiB、task 14.1%）・3D 13.9fps（100.0/116.7ms、heap 24.03MiB、task 99.0%）、車両 API 0 回。補間クランプは 2D/3D 各 6 秒で増加 0 件（2D 348 frames / 3D 93 frames）。renderer task は CDP TaskDuration 増分/経過で単一スレッド CPU% ではない。SwiftShader の 3D 数値は物理 GPU 実機の代替にせず、長時間・本番負荷・許容判断は未実施。
- 成果物: `~/minecraft/phase6-20261216/results/browser-test.json`、`browser-diag-3d-screenshot-diff.json`、`browser-shots/`（秘密・生座標なし、ローカルのみ）。詳細は [phase6-integration-verification.md](./phase6-integration-verification.md) 9 章。

## 13. Cloudflare 試験環境実通信・Workers redirect 修正（2026-12-16 16:15〜16:45 JST）

- 実行コード SHA: `c70c5fb21a42a173832cb7e6a9529c6827ce6677`（`feature/vehicle-live-api`、基準 `2f7ca956...` に Workers redirect 修正を追加）。文書更新は別コミット。mtr-utilities は変更なし。
- 分離構成: 試験専用 Node origin `rail-map-staging-live.service`（127.0.0.1:8790、別 env/シークレット、`MTR_API_URL=8888`・`MTR_UTILITIES_API_URL=8890`・`LIVE_VEHICLES_VISIBILITY=public`）、quick Tunnel（初回検証時 `https://thereafter-eligibility-mostly-deaf.trycloudflare.com`、Tunnel 復旧後は systemd `rail-map-staging-tunnel.service` 管理・`https://animation-argued-compliant-unto.trycloudflare.com`、`127.0.0.1:8790` へのみ中継、DNS/named Tunnel は未作成）、試験 Worker `rail-map-staging`（CF 検証時 version `8ac4a7a8-4e36-4fa4-8ba9-519a5b4bbfe8`、Tunnel 復旧後 `dbe05fde-5d4f-4c23-b036-5ff117a0d6e8`、password 認証、専用秘密、R2 参照のみ、`preview_urls=false`）と推定のみ補助 Worker `rail-map-staging-estimate`（`/api/vehicles` 404 disabled、比較用、復旧後 version `732dade7-ca33-46fb-9d84-81ee88aa016b`）。本番 Node origin（8789）・本番 Tunnel・本番 Worker `rail-map`・本番 DNS・R2 は未変更。
- **Workers redirect 互換不具合（発見・修正済み）**: `/api/vehicles` の上流 fetch が `redirect: 'error'` を使用しており、`compatibility_date = "2026-01-01"` の Workers ではリクエスト送信前に `TypeError` となり、正常な origin でも 502 `VEHICLES_UPSTREAM_ERROR` になっていた。`redirect: 'manual'` に変更し、3xx を明示的に検出して本文キャンセルのうえ 502 `VEHICLES_UPSTREAM_REDIRECT` を返すよう修正。`test/vehicle-worker.test.mjs` に manual 302 拒否・`Location` 非転送の回帰テストを追加し、ステージング Worker を修正後コードで再デプロイした。本番 Worker は未再デプロイ。
- **CF-01〜CF-10 実通信結果（詳細は phase6-integration-verification.md 10章）**:
  - CF-01/03: 実経路 `/api/live` 200・`ok=true`・`source=mtr4`・47 routes/timings、公開 allowlist 一致、raw `/departures` と `serverTime` 一致、到着補正で 47 路線中 7 路線・7 trip の deviation グループ変化を確認、route ID 16 桁 hex、players 0 一致。
  - CF-02: 未認証 302/401、誤パスワード拒否、正ログイン後 Cookie 発行・API 200、version preview/alias URL は有効化して同境界を確認後に無効化（最終 404）。origin/Tunnel は秘密なし・誤秘密 403。推定補助 Worker も伝播後に未認証 401/302 を確認。
  - CF-04/05/07: 実 `/api/vehicles` 6 サンプルは全件 200、Node/ブラウザ validator 成功、75〜76 台、全 routeId 公開 allowlist、partial false、age 80〜287ms。raw MOD 82 台に含まれる null route 5・hidden 1・その他非公開 1 は応答に 0。0 本/partial は合成 fault server 経由の実経路で両 validator 成功（実データは非 0・partial false）。
  - CF-06: 実経路で origin 停止→502、合成 fault server の 503→503、2500ms 遅延→504 `VEHICLES_TIMEOUT`（約2035ms）、age 1900ms＋遅延→503 `VEHICLES_STALE`、復旧→200（77 台・両 validator 成功）を確認。実 Minecraft の障害・再起動は行っていない。
  - CF-08: 全応答・ログで秘密値・非公開路線 ID/名称 0。fault server のエラー本文・任意ヘッダー・Set-Cookie マーカーは Worker が転送せず、固定エラー/安全なヘッダーのみ返すことを確認。
  - CF-09: Workers 使用量は新規試験 Worker 群で 122 requests / 0 invocation errors（実座標用 106 ＋推定補助追加分）、クライアント上限 5,000 に対し十分小さい。Workers CPU P50 1.439ms / P90 2.573ms（tail 個別 0〜2ms、Free 10ms 内）。実経路 RTT 通常 median 95〜99ms（初回 686.7ms 含むバッチ p95 686.7ms）、サイズ `/api/vehicles` 無圧縮 65,447〜66,687B → Brotli 13,337B（20.0%）、`/api/live` 36,250B → Brotli 7,465B（20.6%）。Node origin は約7秒・8リクエストで CPU 142.4ms（1コア約2.0%）、RSS 76.3→85.2MB、cgroup MemoryPeak 32.8MB。
  - CF-10: 本番 Node origin `/api/live` 200・47 routes、本番 Worker custom domain healthz 200/root 302/api-live 401、本番設定・デプロイ（2026-12-15 のまま）・R2 オブジェクト数（4,281/69）・設定ファイル 5 ハッシュ不変。本番認証済み画面の再ログイン確認は未実施。
- 試験終了処理: fault server・tail・一時プロセスは停止済み。手動確認用に試験 origin/Tunnel/Worker 2 つは維持し、停止・撤去手順と認証情報ローカルパス（値は記載しない）を [phase6-manual-test-guide.md](./phase6-manual-test-guide.md) に用意。`mcww` は runtime running / online 0 / autostop enabled のまま、自動停止設定・MOD v0.3.0・8888/8890 公開・バックアップは不変。
- 回帰: `npm test` **101/101 pass**、`npm run typecheck` 成功。mtr-utilities は変更なしのため再ビルド・自己テストなし。

### 13.1 試験 Tunnel 復旧・systemd 管理（2026-12-16 17:09〜17:11 JST）

- 手動試験中に旧 quick Tunnel プロセスが SIGTERM で終了し旧 URL が NXDOMAIN になっていたため、試験専用 systemd ユーザーサービス `rail-map-staging-tunnel.service`（wrapper `run-staging-tunnel.sh`、`Restart=no`）で再起動・常時管理するようにしました。新 URL `https://animation-argued-compliant-unto.trycloudflare.com` を発行し、両 Worker を新 URL で再デプロイしました。推定専用 Worker は `LIVE_VEHICLES_UPSTREAM_URL` なし（認証後 `/api/vehicles` 404 `VEHICLES_DISABLED`）を維持しています。
- 修復後確認: `rail-map-staging` は認証後 `/api/vehicles` 200（68 台、age 423ms、partial false）・`/api/live` 200（ok true、47 routes）、未認証 401/302。`rail-map-staging-estimate` は `/api/vehicles` 404 disabled・`/api/live` 200、未認証 401/302。Cloudflare API 設定でも main は live/vehicles 両 upstream、estimate は live のみ新 URL を確認。本番・Minecraft は未変更。詳細は [phase6-integration-verification.md](./phase6-integration-verification.md) 10.6、更新された運用手順は [phase6-manual-test-guide.md](./phase6-manual-test-guide.md) 8章。

## 14. 実座標補間スキップ（約1秒飛び）調査・修正（2026-12-16 17:15〜17:45 JST）

- **原因**: 1Hz スナップショットで車両がアンカー間隔（実測 13.5〜18.1m）以上移動すると、`resolveCarInterpolation` の直接対応・反転対応の誤差距離がほぼ同値になり、微小な曲線差で反転対応が誤選択され、軸反転により `sharp_turn` が誤発火して編成全体が最新スナップショットへスナップしていました。高速度車両（実測 60〜279km/h 等）で頻発し、約49km/h 未満では直接対応が選ばれるため「ときどき滑らかに動く」症状になっていました。
- **実データ段階比較**: MOD raw 4Hz は `capturedAt` 間隔 median 250ms（245〜255ms）・sequence 欠番 0・90 台。Node public は unique snapshot 20（約500ms間隔）で修正前 `sharp_turn` 159/1,494 車両ペア（10.6%）、修正後 15秒・1Hz の 1,141 ペアで snapped 0（new_vehicle 6 のみ）。Worker→実ブラウザは 20 スナップショット/20秒（median 1,000ms、age median 180ms、RTT median 83.5ms）、source は全フレーム `vehicle` で切替 0 でした。
- **修正（コード `ae306b6`）**: (1) 誤差がほぼ同値（相対5%以内）の場合は車両軸方向の内積が大きいアンカー対応を採用し、高速直進の誤反転を防止（高速でラベルが反転した場合・真の90°旋回の `sharp_turn` は維持）。(2) スナップ先を未来の latest ではなく選択区間の次世代 `pairNext` の raw 位置に統一（routeId 不一致時は安全側で latest）。(3) 鮮度判定（`ageHeader + RTT <= 2000ms`）は変更せず、描画時刻だけを単調・連続な時計（誤差を経過時間の最大25%で滑らかに補正）に分離。
- **実ブラウザ比較（headless Chromium 156・20秒・Cloudflare 実経路）**: 補間成功率 62.67%→**99.79%**、skip理由 修正前 sharp_turn 33,813 / missing_vehicle 170 / route_change 153 → 修正後 sharp_turn **0** / missing_vehicle 138 / route_change 67。フレーム間変位 p99 1.142→0.928m、>5m 622→1 件、最大 93.925→6.123m。描画時刻後退 3→0、最大ステップ誤差 25.2→4.2ms。追加 10 秒計測は成功率 99.83%・>2m 0 件・jump 0。source 切替 0、履歴 3 世代維持、修正前は新規クランプ 0、修正後は 1,201 フレーム中 6 フレームで after_latest（取得間隔 1,259ms の長時間区間）のみ。
- **試験反映**: `rail-map-staging` version `6947bd09-29b0-4156-99df-b9680426254e`、`rail-map-staging-estimate` version `cb2e4252-edcc-422e-a03f-c9da2bdb5374`。配信 `vehicle-sync.js` の SHA-256 がローカル修正版と一致（`cfe51b5e...`）。main は `/api/vehicles` 200（79台・age132ms）・`/api/live` 200、estimate は `/api/vehicles` 404 `VEHICLES_DISABLED` 維持・`/api/live` 200、未認証 401/302。本番環境・Minecraft 未変更。
- **テスト**: `npm test` **103/103 pass**、`npm run typecheck` 成功。通信遅延（age/RTT）変動下の 312 連続フレーム回帰テスト、高速直進・高速ラベル反転・真の sharp_turn の単体テストを追加。詳細は [phase6-integration-verification.md](./phase6-integration-verification.md) 11章。
