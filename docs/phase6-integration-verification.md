# Phase 6 横断結合検証記録（MTR Utilities External API v1 → 2D/3D 地図）

## 1. 対象・実行環境・変更範囲

| 項目 | 値 |
| --- | --- |
| 実行日時 | 2026-12-16 03:00〜03:15 JST（読み取り調査・ビルド・mock/ローカル結合・計測） |
| rail-map 実行コード SHA | `dbc03156a3c13446bad228fa24b3c7a915e7efdf`（`feature/vehicle-live-api`。文書のみの追加コミットは別管理） |
| mtr-utilities 実行コード SHA | `9ccd7c4ffba5fe99527ee220bf13fd181ccf3594`（`feature/external-api-v1`。文書のみの追加コミットは別管理） |
| 変更前基準 SHA | rail-map `86c73a5269f8c671ed91342acf689e9d14bf4815` / mtr-utilities `a5a6b72e2d1c0fad9aef040ea4c1a3e584851a02` |
| OS / CPU / RAM | Debian GNU/Linux 13 (trixie) / Linux 6.12.121+deb13-amd64 / 8 CPU / 31 GiB |
| Node / npm | Node.js `v26.15.0` / npm `11.21.3` |
| JDK（MOD ビルド・自己テスト） | Eclipse Temurin `17.0.21.1+2`（Linux x64、作業環境 `/tmp/opencode/jdk17`） |
| MOD JAR | `mtr_utilities-0.3.0.jar` SHA-256 `f919f7b6cfa69703865635f321862a0c0bed7800c6a8d065f4e1e99ad3df5a68` |
| 実稼働環境 | `~/minecraft/rail`: rootless Podman + Quadlet + user systemd `minecraft-rail.service` active、コンテナ `minecraft-rail`（`eclipse-temurin:21-jdk-noble`、Java 21）、Minecraft 1.20.1 / Forge `47.4.23`、MTR `4.0.5`、JourneyMap `5.10.3`。MOD は `mtr_utilities-0.2.1.jar`（SHA-256 `5ed5c354a09a62e8d57bbdb23c286aeb9e9c5a08f0a5802fafe1d4f94ad54a14`） |
| 実稼働 External API | 未導入・無効（0.2.1 JAR には External API 未搭載、`world/serverconfig/mtr_utilities-server.toml` に `[externalApi]` なし） |
| 実稼働 Node origin / Tunnel | `rail-map-live.service`（`127.0.0.1:8789`）active、`rail-map-tunnel.service` active。秘密値・環境変数一覧・認証 Cookie は記録していません |
| 稼働インスタンス状態（読み取りのみ） | `mcww version`: `592558b`。`mcww -s rail status --json`: runtime running / minecraft running / SLP reachable / online 0 / autostop idle_in_progress。稼働環境への変更は行っていません |
| ワールド / バックアップ | `~/minecraft/rail/world` 約 5.5 GiB、`~/minecraft/rail/backups` に約 3.9 GiB の FTB Backups が存在。コピー・復元・変更は未実施 |
| ツール | 実サーバー操作は `mcww`（README: `~/src/mcww/README.md`）を使用する前提。今回は読み取り `status` / `version` のみ実行 |

### 変更内容（両リポジトリ独立コミット）

- **mtr-utilities**（`9ccd7c4`）:
  - M-R01: `VehicleSnapshotJsonWorker` の待機マップを `LinkedHashMap` の挿入順処理に変更。既存待機 dimension の更新は順序を維持し、各 dimension 最新 1 件を維持。
  - M-R02: `BoundedFailureLogger` を追加し、スケジューラーのタイムアウト/発行失敗/収集失敗と JSON 生成失敗を初回即時・状態変化即時・同一障害 60 秒レート制限＋抑制件数集約・復旧即時記録に変更。固定メッセージと例外クラス名のみで秘密・車両データを出さない。
  - M-R03: 2 worker・キュー 16・backlog 16 と JDK HttpServer の制約記述を再確認（コード変更なし）。
  - M-R04: セッション分離自己テストと子 JVM `stop-requested` 自然終了試験を追加。既存の起動停止競合・ポート競合・デーモンスレッド検査を維持。
  - Forge パケット・プロトコル・既存 DTO・MTR 内部呼び出しは変更なし。
- **rail-map**（`dbc0315`）:
  - V-R08: `generator/live_vehicles.mjs` で公開判定の有効性を取得開始・車両取得完了・キャッシュ公開・各応答確定時に再検証。メタデータ更新成功ごとに epoch を進め、期限切れ・更新失敗・更新中・allowlist/設定変更時の旧 in-flight を 200 にしない。`all`/`public` キャッシュを分離。
  - V-R09: `vehicle-sync.js` に診断オーバーレイ有効性判定を追加し、`app.js` / `view3d.js` で失効・401・disabled・セッション変更・タブ非表示/復帰時に現在のゴースト・比較線・候補を消去。過去統計は保持し、毎フレーム再計算しない。
  - 契約修正: MOD 本番シリアライザーが出力する `deviationMillis: null` / `realTimeSchedule: null` を Node/ブラウザ検証で許容（`0`/`false` に変換しない）。
  - テスト・fixture 追加: `test/vehicle-integration.test.mjs`、本番シリアライザー生成の合成 fixture `test/fixtures/vehicles/mod-serializer-{complete,partial}.json`（実 API 録画ではない）。

---

## 2. 受け入れ試験結果（P6-01〜P6-19）

状態は `PASS` / `FAIL` / `NOT_RUN` / `N/A`。mock/自動のみの PASS は実機条件の PASS ではありません。条件が複数ある行は根拠ごとに分けます。

### P6-01 両リポジトリの既存テストと新規回帰テスト
- **状態**: PASS（自動・mock）
- **実行日時**: 2026-12-16 03:07〜03:12 JST
- **SHA / 環境**: rail-map `dbc0315`（Node 26.15.0）、mtr-utilities `9ccd7c4`（JDK 17.0.21.1、JAR SHA 上記）
- **試験種別**: 自動（本番環境なし）
- **手順・条件**: 修正前ベースライン実行後、`npm test`・`npm run typecheck`、`JAVA_HOME=/tmp/opencode/jdk17 ./gradlew build --console=plain`
- **期待値**: 既存回帰と新規 V-R08/V-R09/M-R01/02/04 試験が全成功
- **実測値**: rail-map ベースライン 92/92 → 最終 **100/100 pass・typecheck 成功**。mtr-utilities build 成功、`apiSelfTest` 17 グループ PASS + 子 JVM 4 モード自然終了（ベースライン 14 グループ + 子 JVM 3 モードから追加）
- **根拠**: 実行ログ、`build/libs/mtr_utilities-0.3.0.jar`、各テストファイル
- **制約・未確認**: 実機・実ブラウザは未実行
- **次の対応**: なし（追加承認不要）
- **承認の要否**: 不要

### P6-02 V-R08 期限切れ公開判定を配信しない
- **状態**: PASS（mock・偽単調時計）
- **実行日時**: 2026-12-16 03:11 JST
- **SHA / 環境**: rail-map `dbc0315` / Node 26.15.0
- **試験種別**: mock（`createLiveVehiclesClient` + 偽時計・mock fetch）
- **手順・条件**: TTL 直前に車両取得を開始し、TTL 経過後に完了させる。メタデータ更新失敗、更新成功（同一内容・変更あり）、並行リクエスト、TTL 境界（999ms/1000ms）、空 allowlist、`all`→`public` 切替を検証。
- **期待値**: 期限切れ旧 allowlist による 200 が発生しない。エラーは既存の固定コード 503。空 allowlist は正常 200 空配列。`all` キャッシュを `public` に流用しない。
- **実測値**: `test/live-vehicles.test.mjs` の V-R08 3 テスト全成功。旧 in-flight は `VEHICLES_VISIBILITY_CHANGED` 503、更新失敗は `VEHICLES_VISIBILITY_UNAVAILABLE` 503、失敗後のバックオフ中もキャッシュ 200 なし、復旧後 200。TTL 境界で再取得、並行 fetch 集約、`all`→`public` で public 1 台のみ。
- **根拠**: `generator/live_vehicles.mjs`、`test/live-vehicles.test.mjs`
- **制約・未確認**: mock 時計による検証。実 MTR メタデータの更新タイミング・実運用の TTL 回収は未検証
- **次の対応**: 実 MOD/MTR 導入後に実環境で公開設定変更を評価（承認後）
- **承認の要否**: 実機確認は承認必要

### P6-03 V-R09 失効診断が現在値として残らない
- **状態**: 自動・状態論理 PASS / 実ブラウザ 2D/3D 確認 NOT_RUN
- **実行日時**: 2026-12-16 03:11 JST
- **SHA / 環境**: rail-map `dbc0315` / Node 26.15.0
- **試験種別**: 自動（Node import + ソース配線検査）、実ブラウザ未実施
- **手順・条件**: 鮮度内失敗、2 秒超過、復旧、セッション変更、0 本、partial、タブ復帰相当の履歴リセット、401、disabled を `VehicleSyncState` で再現。`app.js`/`view3d.js` のガードと `frame()` に診断再計算がないことを検査。
- **期待値**: 鮮度内のみ現在値として有効。失効・401・disabled・セッション変更・タブ復帰で旧オーバーレイ/候補を消去し、過去統計は保持。毎フレーム再計算なし。復旧後は新 `capturedAt` で再評価。
- **実測値**: `test/vehicle-sync.test.mjs` の V-R09 2 テスト成功。状態理由 `stale`/`auth_expired`/`disabled`/`no_snapshot`/`current` を確認。2D 描画ガード、3D provider の `diagnostic` null 切替、visibilitychange/auth の消去配線を確認。
- **根拠**: `test/vehicle-sync.test.mjs`、`worker/public/app.js`、`worker/public/view3d.js`、`worker/public/routing/vehicle-sync.js`
- **制約・未確認**: 実ブラウザでの見た目・操作確認は未実施
- **次の対応**: 承認後にローカル/隔離ブラウザで `?vehicleDiag=1` の 2D/3D 手動確認
- **承認の要否**: 実ブラウザ確認・実機接続は承認必要

### P6-04 M-R01/02 の公平性・障害ログ制限
- **状態**: PASS（自動・コード根拠）
- **実行日時**: 2026-12-16 03:11 JST
- **SHA / 環境**: mtr-utilities `9ccd7c4` / JDK 17.0.21.1
- **試験種別**: 自動（`apiSelfTest`）
- **手順・条件**: 2 dimension で片方を連続更新し、他 dimension の待機データが新しい更新より先に処理されることを確認。偽時計で初回・同一障害抑制・抑制件数集約・60 秒相当の再ログ・状態変化即時・復旧記録を確認。
- **期待値**: 飢餓なし、各 dimension 最新 1 件維持、ログ有界、秘密/車両大量データなし。
- **実測値**: `json-worker-fairness` PASS、`bounded-failure-logger` PASS。実装は `LinkedHashMap` 挿入順 + `BoundedFailureLogger`（60 秒、固定メッセージ・例外クラス名のみ）。
- **根拠**: `VehicleSnapshotJsonWorker.java`、`VehicleSnapshotScheduler.java`、`BoundedFailureLogger.java`、`ApiSelfTest.java`
- **制約・未確認**: 実 Mod 環境での高負荷継続試験は未実施
- **次の対応**: 実機ログでレート制限動作を確認（承認後）
- **承認の要否**: 実機確認は承認必要

### P6-05 実 MOD と rail-map の API 契約一致
- **状態**: 本番シリアライザー合成 fixture + mock 結合 PASS / 実 MOD 実応答・実データ由来 fixture NOT_RUN
- **実行日時**: 2026-12-16 03:12 JST
- **SHA / 環境**: mtr-utilities `9ccd7c4` の本番 `ApiJsonSerializer` で合成 JSON 生成、rail-map `dbc0315` / Node 26.15.0
- **試験種別**: 合成 fixture（実 MOD 本番シリアライザー実行）+ mock HTTP origin → Node `live_server` → Worker handler → `VehicleSyncState`
- **手順・条件**: 合成 `VehicleSnapshot3D` から `ApiJsonSerializer.serializeVehicles` で `mod-serializer-{complete,partial}.json` を生成。mock upstream が MTR metadata + 車両 API を返し、Node origin の `public` フィルタ、Worker 認証/年齢ヘッダー/本文転送、ブラウザ状態適用まで通す。
- **期待値**: schemaVersion 1、signed 64-bit ID 文字列保持、routeId 先頭ゼロ保持、号車 index 欠番保持、XYZ/Y 有限値、partial 維持、`deviationMillis`/`realTimeSchedule` の null を 0/false に変換しない、秘密・非公開車両が本文に出ない。
- **実測値**: ベースライン契約検証で `deviationMillis: null` / `realTimeSchedule: null` が失敗する契約不一致を発見・修正。修正後 `test/vehicle-integration.test.mjs` 3/3 PASS。Node origin HTTP 本文に hidden/null-route 車両なし、Worker 応答は 200 / `application/json; charset=utf-8` / `private, no-store` / 年齢ヘッダー、状態適用で ID・2 号車（index 0,2）・Y=67.5・partial が保持された。
- **根拠**: `test/vehicle-integration.test.mjs`、`test/fixtures/vehicles/mod-serializer-*.json`、`test/fixtures/vehicles/README.md`、`ApiJsonSerializer.java`
- **制約・未確認**: 実 MOD 実レスポンスからの fixture は未取得。実機の ID 形式・nullable・号車数・座標・路線メタデータの実データ照合は未実施
- **次の対応**: 承認後に MOD を導入し、匿名化・縮約した実データ由来 fixture を追加
- **承認の要否**: 実機取得・本番操作は承認必要

### P6-06 実 MTR の公開判定を検証し、非公開対象を配信しない
- **状態**: MTR 4.0.5 JAR 契約確認 + mock HTTP 本文非漏洩 PASS / 実 MTR 実レスポンス確認 NOT_RUN
- **実行日時**: 2026-12-16 03:08〜03:13 JST
- **SHA / 環境**: 実稼働 `~/minecraft/rail/mods/MTR-forge-4.0.5+1.20.1.jar` / JDK 17.0.21.1 `javap`、rail-map `dbc0315`
- **試験種別**: 実 JAR バイトコード調査（実レスポンスではない） + mock HTTP
- **手順・条件**: `org.mtr.core.map.Route` / `org.mtr.core.generated.map.RouteSchema` の `hidden` 型・シリアライズを確認。`parsePublicRouteAllowlist` に hidden true/false/省略/null/文字列を入力。Node `live_server` public モードの HTTP 本文に hidden・null route・未知 ID が含まれないことを確認。`all` モードは既存 mock テストで上流対象全件を返すことを確認。
- **期待値**: `hidden` の契約と厳密 `hidden === false` が一致し、非公開対象を Node HTTP 本文から除外。`all` は明示設定時のみ上流対象を返す。
- **実測値**: JAR の `RouteSchema.hidden` は primitive `boolean`、`Route(data.Route)` が `getHidden()` を渡し、`serializeData` が常に `writeBoolean("hidden", ...)` を実行。rail-map テストは `hidden === false` のみ allowlist 化し省略/null/文字列/重複 ID を除外。mock `public` の Node HTTP 本文非漏洩テスト成功。`all` テスト成功。
- **根拠**: `javap -p -c` 実行結果、`generator/live_mtr.mjs`、`test/live-vehicles.test.mjs`、`test/vehicle-integration.test.mjs`
- **制約・未確認**: 実稼働 MTR 標準 Map API の実レスポンス直接取得は未実施（実機 MOD 導入・承認前）。`all` の隔離実機試験は未実施
- **次の対応**: 実機導入後、標準 Map API 実レスポンスと Node 本文を匿名化して照合
- **承認の要否**: 実機確認は承認必要

### P6-07 旧クライアント接続・JourneyMap 互換
- **状態**: NOT_RUN
- **実行日時**: 未実施（2026-12-16 調査時点）
- **SHA / 環境**: mtr-utilities `9ccd7c4`（Forge 通信・パケット・既存 DTO 未変更のコード差分のみ）
- **試験種別**: 実機（Forge/MTR クライアント）が必要
- **手順・条件**: 旧 v0.2.1 クライアント → 新サーバー、MOD なしクライアント、新クライアント → 旧サーバー/ mtr-utilities なし、JourneyMap 車両/駅/信号回帰
- **期待値**: 既存通信・接続許容条件・JourneyMap 機能に回帰なし
- **実測値**: 未実施。コード差分上 `mtr/network`・パケット・既存 DTO は変更なし
- **根拠**: `git diff a5a6b72..9ccd7c4`（API パッケージと自己テストのみ）
- **制約・未確認**: 実クライアント・実サーバー操作が必要
- **次の対応**: 承認後に隔離サーバー/クライアントで確認
- **承認の要否**: 実機操作・クライアント接続は承認必要

### P6-08 MOD 無効/ポート競合時に既存機能へ影響なし
- **状態**: 自動・プロセス内 mock PASS / 実 Minecraft 確認 NOT_RUN
- **実行日時**: 2026-12-16 03:11 JST
- **SHA / 環境**: mtr-utilities `9ccd7c4` / JDK 17.0.21.1
- **試験種別**: 自動（`apiSelfTest`）+ 実機未実施
- **手順・条件**: 設定 disabled / invalid、ポート競合、起動失敗、停止中起動、旧セッション分離、デーモンスレッド属性、子 JVM 自然終了
- **期待値**: API 失敗で Minecraft 本体や既存機能を妨げない。失敗後自動再起動しない。
- **実測値**: `lifecycle-port-conflict`（BindException が FAILED として報告され `isActive=false`）、`lifecycle-session-isolation`、`thread-daemon-inspection` PASS。子 JVM `api-running`/`http-handler-blocked`/`json-worker-blocked`/`stop-requested` が自然終了。
- **根拠**: `ApiSelfTest.java`、`ApiLifecycleChildMain.java`
- **制約・未確認**: 実稼働 Forge プロセスでの動作確認は未実施
- **次の対応**: 承認後に実機で設定 disabled/ポート競合を確認
- **承認の要否**: 実機変更は承認必要

### P6-09 正常停止・子 JVM 自然終了・旧応答破棄
- **状態**: 自動・子 JVM PASS / 実 Minecraft 停止確認 NOT_RUN
- **実行日時**: 2026-12-16 03:11 JST
- **SHA / 環境**: mtr-utilities `9ccd7c4` / JDK 17.0.21.1
- **試験種別**: 自動（子 JVM 4 モード）+ 実機未実施
- **手順・条件**: 起動中 main return、HTTP ハンドラー/JSON Worker 意図的ブロック、起動直後 stop-requested、旧セッション停止後の cache/worker 呼び出し。タイムアウト強制終了は PASS 条件にしない。
- **期待値**: `System.exit()`/強制終了なしで 5 秒以内に終了コード 0。停止後 publish/submit 拒否。ポート解放。
- **実測値**: 4 子 JVM モードすべてタイムアウトなしで自然終了、`lifecycle-stop-during-start`・`lifecycle-post-stop-publish`・`lifecycle-session-isolation` PASS。実稼働サーバーの停止/再起動は未実施。
- **根拠**: `ApiSelfTest.java`、`ApiLifecycleChildMain.java`
- **制約・未確認**: 実 Minecraft 停止イベント・再起動は未実施。実サーバー停止は承認必要（`mcww -s rail stop` を使用）
- **次の対応**: 承認済みメンテナンス時間に `mcww -s rail stop` → 完全終了確認 → 変更 → `mcww -s rail start` で確認
- **承認の要否**: 要

### P6-10 実車両の座標・ID・速度・寸法・欠損の整合性
- **状態**: NOT_RUN
- **実行日時**: 未実施
- **SHA / 環境**: 実機未導入（0.3.0 JAR 未配置、実稼働 0.2.1）
- **試験種別**: 実機（Minecraft / MTR ワールド）
- **手順・条件**: 実列車で ID・座標・速度・路線 ID・複数両・勾配・高架/地下・停止/信号待ち・折返し・入出庫を確認
- **期待値**: API 契約と実データが一致、非対象車両を欠陥と断定しない
- **実測値**: 未実施（合成 fixture のみ）
- **根拠**: External API 仕様・MTR JAR 確認のみ
- **制約・未確認**: 本番 MOD 差し替え・設定追加・再起動が承認待ち
- **次の対応**: 承認後に隔離または保守時間で実施
- **承認の要否**: 要

### P6-11 TPS に応じた取得周期・キュー有界性
- **状態**: NOT_RUN（実機計測未実施）
- **実行日時**: 未実施
- **SHA / 環境**: mtr-utilities `9ccd7c4`（コード確認のみ）
- **試験種別**: 実機（Minecraft TPS/MSPT 計測）
- **手順・条件**: 隔離環境で 5〜10Hz 読み取り・重複 sequence 除外・低 TPS・停止・起動直後を計測
- **期待値**: 公称 4Hz、各 dimension 1 in-flight、キュー上限有界、追い付き再発行なし
- **実測値**: 実測なし。コード上は `vehicleRefreshIntervalTicks`・1 in-flight・2 worker/キュー16/backlog16・タイムアウト後再発行なしを確認
- **根拠**: `VehicleSnapshotScheduler.java`、`ApiHttpServer.java`、`docs/external-api.md`
- **制約・未確認**: 実機負荷・TPS 低下の意図的再現は承認必要
- **次の対応**: 承認後に隔離実機で計測
- **承認の要否**: 要

### P6-12 Podman / Node origin / Tunnel / Worker の接続
- **状態**: ローカル mock 経路 PASS / 実 Tunnel・Worker 経路 NOT_RUN
- **実行日時**: 2026-12-16 03:12 JST（local mock）、実経路は未実施
- **SHA / 環境**: rail-map `dbc0315` / Node 26.15.0、mock upstream・Node origin・Worker handler をループバック一時ポートで使用
- **試験種別**: mock / ローカル結合（実 Tunnel/Worker デプロイなし）
- **手順・条件**: mock MOD HTTP origin → Node `live_server`（`public`）→ Worker handler（認証セッション）→ `VehicleSyncState`。実稼働の `rail-map-live.service`（8789）と `rail-map-tunnel.service` は読み取り状態のみ確認。
- **期待値**: 認証・公開フィルタ・年齢加算・本文/ヘッダー非漏洩。実経路では RTT/公開境界/エラーを確認。
- **実測値**: ローカル結合テスト 3/3 PASS。実 Tunnel/Worker への車両 API 配線は未確認（`wrangler.toml` に `LIVE_VEHICLES_UPSTREAM_URL` なし、本番デプロイ未実施）。Worker デプロイ・Tunnel 設定変更は行っていません。
- **根拠**: `test/vehicle-integration.test.mjs`、`test/vehicle-worker.test.mjs`、`test/live-vehicles.test.mjs`
- **制約・未確認**: 実ネットワーク経路・Cloudflare Worker 本番設定・実 Tunnel RTT は未計測
- **次の対応**: 承認後に試験用 Tunnel/Worker（本番と分離）で接続確認
- **承認の要否**: 要（Worker デプロイ・Tunnel/ポート公開変更）

### P6-13 認証・エラー・鮮度・公開範囲の一貫性
- **状態**: mock/自動 PASS / 実機境界確認 NOT_RUN
- **実行日時**: 2026-12-16 03:11 JST
- **SHA / 環境**: rail-map `dbc0315`、mtr-utilities `9ccd7c4`
- **試験種別**: mock / 自動
- **手順・条件**: MOD 自己テスト（401/エラー/ヘッダー/鮮度）、Node（single-flight・年齢・バックオフ・公開判定）、Worker（認証・405・502/503/504・4096 バイト有界読取）、ブラウザ（401/403/404/503 区別・2 秒上限・公開範囲）
- **期待値**: 各層で固定コード・年齢上限 2000ms・認証境界・本文非漏洩が一貫
- **実測値**: rail-map 既存 V-R01〜V-R07 + V-R08/V-R09 追加を含む 100/100 PASS、`npm run typecheck` 成功。mtr-utilities `http-api`/`http-auth`/V-R03 等 PASS。401 は認証迂回せず、origin 401/403 は Worker で 502、明示 `VEHICLES_DISABLED` のみ永久無効を確認。
- **根拠**: 各テストファイル・自己テスト
- **制約・未確認**: 実機の実際の 401/503 応答・実 MTR/Forge 認証境界は未確認
- **次の対応**: 実機導入後に確認
- **承認の要否**: 実機確認は要

### P6-14 2D/3D・選択・追尾・詳細表示の整合性
- **状態**: NOT_RUN
- **実行日時**: 未実施
- **SHA / 環境**: rail-map `dbc0315`
- **試験種別**: 実ブラウザ手動
- **手順・条件**: 実車両同一データで 2D/3D 一致、選択・追尾・詳細・急曲線・勾配・立体交差・停車・折返しを確認
- **期待値**: 2D/3D 描画一致、飛び・消失なし、実座標と推定の排他切替
- **実測値**: 未実施。自動テストで State/補間/ソース選択/診断配線は確認済み
- **根拠**: 自動テストのみ
- **制約・未確認**: 実ブラウザ操作・実車両データが必要
- **次の対応**: 承認後に隔離環境でブラウザ手動試験
- **承認の要否**: 要（実機・ブラウザ環境接続）

### P6-15 障害・再起動・0本・partial・fallback
- **状態**: mock/自動 PASS / 実機確認 NOT_RUN
- **実行日時**: 2026-12-16 03:11〜03:12 JST
- **SHA / 環境**: rail-map `dbc0315`、mtr-utilities `9ccd7c4`
- **試験種別**: mock / 自動（実機未実施）
- **手順・条件**: 0 本・partial・通信断・期限切れ・再起動（session 変更）・401/disabled・公開変更・Worker エラーをシミュレート
- **期待値**: 0 本で推定列車を出さない、partial を推定で埋めない、期限切れで全体単位に推定へ、旧 session 混在なし、旧応答破棄
- **実測値**: 既存・新規テスト成功。統合テストで partial 維持、公開フィルタで非公開除外、Node 本文非漏洩を確認。mtr 自己テストで旧 session publish/submit 拒否を確認。
- **根拠**: `test/vehicle-sync.test.mjs`、`test/live-vehicles.test.mjs`、`test/vehicle-worker.test.mjs`、`test/vehicle-integration.test.mjs`、`ApiSelfTest.java`
- **制約・未確認**: 実機の通信断・再起動・実障害は未実施
- **次の対応**: 承認後に隔離実機で確認
- **承認の要否**: 要

### P6-16 発車標・SDK・経路探索・推定等の回帰なし
- **状態**: 自動回帰 PASS / 実ブラウザ確認 NOT_RUN
- **実行日時**: 2026-12-16 03:12 JST
- **SHA / 環境**: rail-map `dbc0315` / Node 26.15.0
- **試験種別**: 自動（既存回帰テスト）
- **手順・条件**: `npm test` 全 100 件、`npm run typecheck`
- **期待値**: `/api/live`、SDK、経路探索、発車標、`network.json`、Phase 1〜4、L-01〜11、B-01〜08、到着補正に回帰なし
- **実測値**: 100/100 pass、typecheck 成功（既存 92 件維持 + 追加 8 件）
- **根拠**: 実行ログ、`test/*.test.mjs`
- **制約・未確認**: 実ブラウザ操作は未確認
- **次の対応**: 実ブラウザ手動回帰（承認後）
- **承認の要否**: 実ブラウザ確認は要

### P6-17 同時刻の診断比較が測定に使用可能
- **状態**: 自動ロジック PASS / 実測サンプル NOT_RUN
- **実行日時**: 2026-12-16 03:11 JST（ロジック）、実測未実施
- **SHA / 環境**: rail-map `dbc0315`
- **試験種別**: 自動（Phase 5 の V-R02 回帰）+ 実測未実施
- **手順・条件**: 最新 raw snapshot と同一 `capturedAt` 推定を比較。partial/曖昧 UID/重複対応/範囲外/無効座標/編成不一致を除外理由別集計。実測は手動対応 + 真値サンプルが必要。
- **期待値**: 統計が再現可能、補間描画座標を統計に不使用、実測ではサンプル数・中央値/p95/最大・除外理由を記録
- **実測値**: ロジックは V-R02 自動テスト成功。実車両サンプル・列車種別/状態別誤差は未取得（実機 MOD 未導入）
- **根拠**: `test/vehicle-sync.test.mjs` の V-R02 テスト、`docs/vehicle-live-api.md`
- **制約・未確認**: 実機データ・手動対応作業が必要
- **次の対応**: 承認後に `?vehicleDiag=1` で実測し、匿名化集計を追記
- **承認の要否**: 要

### P6-18 性能・通信量・長時間稼働を評価し許容範囲を確認
- **状態**: 合成ベンチ・理論値記録 / 実機・実ブラウザ・長時間・許容範囲判断 NOT_RUN
- **実行日時**: 2026-12-16 03:11 JST（Node 合成ベンチ・環境調査）
- **SHA / 環境**: rail-map `dbc0315` / Node 26.15.0、8 CPU / 31 GiB
- **試験種別**: 合成マイクロベンチ（Node）・机上計算。実機負荷・本番相当負荷は未実施
- **手順・条件**: `node --expose-gc generator/bench_vehicles.mjs`（120km/h 直線・6 両・50/100/300 編成、9 トライアル）、理論通信量計算。
- **期待値**: ボトルネックと通信量の根拠を提示。実機での CPU/MSPT/heap/GC/通信量/フレーム時間/補間クランプ率を取得。
- **実測値**:
  - Node 合成マイクロベンチ: 50×6 median 0.299ms / p95 1.010ms / heap +0.33MiB、100×6 median 0.836ms / p95 1.195ms / heap +0.66MiB、300×6 median 3.824ms / p95 10.176ms / heap +2.09MiB（Node 上の参考値、実行間ノイズあり）
  - 理論通信量（既存設定: 1Hz、応答 100KiB 仮定、10人・4時間 = 144,000 req/日 ≒ 13.73 GiB/日、無圧縮）は机上計算。実応答サイズ・圧縮率・Cloudflare 料金は未確認
  - Minecraft TPS/MSPT/GC/CPU/RSS、MOD 取得世代間隔、Node RSS/CPU/RTT、Worker/Tunnel 実通信量、ブラウザ 2D/3D フレーム時間/FPS/GC/クランプ率はすべて **N/A（未計測）**
- **根拠**: `generator/bench_vehicles.mjs` 実行結果、`docs/vehicle-live-api-verification.md` 8.3
- **制約・未確認**: 実機アクセス・本番相当負荷には承認が必要。長時間安定性未確認
- **次の対応**: 承認後に隔離実機で条件 A〜E とブラウザ計測を実施し、運用者と許容値を決定
- **承認の要否**: 要

### P6-19 ロールバック手順を確認
- **状態**: 手順書・無効化コード経路の自動試験 PASS / 実稼働ロールバック NOT_RUN
- **実行日時**: 2026-12-16 調査・自動試験時点
- **SHA / 環境**: 稼働環境は未変更
- **試験種別**: 文書確認・mock/自動（disabled 404・旧 session 拒否）、実操作なし
- **手順・条件**: 既存の [vehicle-live-api.md](./vehicle-live-api.md#7-ロールバック) と [external-api.md] の設定無効化・旧 JAR 復元方針を確認。自動テストで `VEHICLES_DISABLED` 404 と旧セッション拒否を確認。
- **期待値**: 設定解除・旧 JAR/設定復元で既存 `/api/live`・静的機能・認証を維持。ワールドは上書きしない。
- **実測値**: 稼働環境への変更なし。復元対象は JAR `mtr_utilities-0.2.1.jar`（SHA-256 `5ed5c354a09a62e8d57bbdb23c286aeb9e9c5a08f0a5802fafe1d4f94ad54a14`）と現行 `world/serverconfig/mtr_utilities-server.toml`（`[externalApi]` なし）・Quadlet `~/.config/containers/systemd/minecraft-rail.container`。復元手順は未実行。
- **根拠**: ファイル読み取り、`test/live-vehicles.test.mjs`、`ApiSelfTest.java`
- **制約・未確認**: 実機変更後の実ロールバックは未実施
- **次の対応**: 変更承認時にバックアップ取得・復元手順を確定し、隔離環境または非破壊確認を実施
- **承認の要否**: 要（実変更・復元）

### 2.1 受け入れ試験の最終状態（2026-12-16 15:30 JST 時点）

上記の各詳細節は初回時点の記録です。その後の実機 MOD・Node origin・MTR ループバック・実ブラウザ試験（6〜9章）を反映した最終状態は次のとおりです。条件が複数ある行は根拠ごとに分けます。

| ID | 最終状態 | 根拠・条件 |
| --- | --- | --- |
| P6-01 | PASS（自動・実ブラウザ回帰） | rail-map 100/100・typecheck、mtr-utilities Java 21 自己テスト 17 グループ+子 JVM 4 モード、実ブラウザ機能回帰（UI エラー 0） |
| P6-02 | PASS（mock・偽時計） | V-R08 期限切れ・更新失敗・並行・TTL・all/public 分離試験 |
| P6-03 | PASS（自動 + 実ブラウザ自動） | V-R09 状態試験、headless Chromium の 3D 診断 ON/OFF 画像差分 8.02%、鮮度切れ後の消去・復旧 |
| P6-04 | PASS（自動・コード根拠） | JSON Worker 公平性・BoundedFailureLogger 60 秒制限 |
| P6-05 | PASS（実 MOD 実応答・合成 fixture・実ブラウザ） | 実 MOD API の実データ契約確認、本番シリアライザー合成 fixture 結合、実ブラウザ 72〜80 台の検証。実データ由来 fixture のコミットは未実施（生データ保存は別承認） |
| P6-06 | PASS（実 MTR 実レスポンス + Node public フィルタ） | MTR 4.0.5 JAR 契約、実 MTR routes 80（hidden true 6 / false 74）、Node HTTP 本文で非公開・null route 除外。隔離実機での `all` は未実施 |
| P6-07 | NOT_RUN | 実 Forge/MTR クライアント（旧 v0.2.1・MOD なし・新→旧・JourneyMap）が必要 |
| P6-08 | PASS（自動・プロセス内）/ NOT_RUN（実機無効・ポート競合） | API disabled/ポート競合/起動失敗の自己テストは PASS。実 Minecraft での無効化・競合確認は未実施 |
| P6-09 | PASS（自動・子 JVM・実機 mcww 停止/起動） | Java 21 子 JVM 4 モード自然終了、mcww による実機停止・起動・ポート解放・旧セッション拒否 |
| P6-10 | PASS（実 API 契約・実ブラウザ描画）/ NOT_RUN（実ワールド目視照合） | 実車両 72〜90 台の ID・号車 index・XYZ・寸法・partial・RSS/CPU 等契約検証と 2D/3D 描画整合。プレイヤー目視での位置真値照合は未実施 |
| P6-11 | PASS（正常 TPS・有界キュー）/ NOT_RUN（低 TPS・過負荷） | 実機 8Hz×5 秒・4Hz×10 秒で capturedAt 間隔 median 250ms（約 4Hz）、1 in-flight、2 worker/キュー 16/backlog 16 を確認。低 TPS・遅い接続・過負荷計測は未実施 |
| P6-12 | PASS（ローカル結合・実 Node origin 直接・実ブラウザ）/ NOT_RUN（実 Tunnel/Worker 経由） | 実 MTR/MOD への直接 HTTP、公開フィルタ、既存 `/api/live`、実ブラウザ結合を確認。Tunnel/Worker の設定変更・デプロイは保留 |
| P6-13 | PASS（MOD/Node/ブラウザ境界）/ NOT_RUN（実 Tunnel/Worker 境界） | 401/403/405、固定エラーコード、鮮度、公開範囲、秘密非漏洩、ブラウザ障害遷移を確認。実 Worker 認証境界・Tunnel は保留 |
| P6-14 | PASS（実ブラウザ自動操作・実データ）/ NOT_RUN（人手目視・物理 GPU） | headless Chromium 156 で 2D/3D 切替・選択・追尾・詳細・編成/向き不明表示・地図操作を確認、詳細と編成の整合、WebGL glError 0、UI エラー 0。人手による目視・物理 GPU は未実施 |
| P6-15 | PASS（実ブラウザ合成障害・Node 実再起動）/ NOT_RUN（実機意図障害の実ブラウザ） | 通信断/502、503、鮮度超過、遅延タイムアウト、0 本、partial、セッション変更、旧応答遅延、タブ非表示・復帰、再起動後復旧。障害注入は一時ローカル中継の合成データ |
| P6-16 | PASS（自動 + 実ブラウザ回帰） | 発車標 6 件、経路探索 LIVE 候補、駅/路線詳細、SDK 200・18 exports、推定表示、地図操作、既存テスト 100/100 |
| P6-17 | PASS（実データ同時刻比較・除外集計・JSON 出力）/ 参考（人手目視未実施） | 実ブラウザ `?vehicleDiag=1` で手動対応 2 行（一意な路線名ラベルの自動補助選択）・同一 capturedAt 比較 18 サンプル、除外集計 unmatched=776、JSON 出力 18 件、生データ非保存。人手による地図目視対応・真値照合は未実施、停止状態は同一ラベル対応なしのため N/A |
| P6-18 | PASS（参考：headless Chromium ブラウザ性能 + Node 合成）/ NOT_RUN（物理 GPU・長時間・本番負荷・許容判断） | 2D/3D の FPS/フレーム時間、heap、レンダラー task 比率、API 頻度/サイズ、補間クランプ 0、推定表示比較を取得（SwiftShader 制約あり）。長時間稼働・本番相当負荷・運用者許容判断は未実施 |
| P6-19 | PASS（手順・非破壊復元確認・自動無効化経路）/ NOT_RUN（実変更後の実ロールバック） | v0.2.1 バックアップ・SHA-256・復元シミュレーション、8890/8888 追加設定のロールバック手順、disabled 404・旧セッション拒否を確認。実機ロールバックは未実施 |

---

## 3. 総合判定・残課題

### リリース判定

- **候補ビルド可**: 満たす。V-R08/V-R09/M-R01/M-R02 の修復、M-R04 ライフサイクル確認、両リポジトリ自動回帰（rail-map 100/100・型検査、mtr-utilities build・自己テスト 17 グループ + 子 JVM 4 モード）、実機 MOD v0.3.0 単体、実 Node origin 結合、MTR 8888 ループバック直接接続、headless Chromium による実ブラウザ結合・障害・診断・性能計測が成功。
- **実機試験合格**: 満たさない。未実施・保留の必須条件が残るため:
  - **P6-07**: 旧 v0.2.1 / MOD なし / 新→旧 / JourneyMap の実 Forge クライアント互換。
  - **P6-12**: 実 Tunnel / Worker 経由の `/api/vehicles` 接続（既存 Node origin 更新・Tunnel/Worker 変更は保留）。
  - **P6-18**: 物理 GPU・実ブラウザ人手体感、長時間稼働、本番相当負荷、運用者による性能許容判断（headless SwiftShader の 3D 数値は本番判断に使わない）。
  - 補助条件: 実ワールドでの人手目視位置照合（P6-10）、人手による診断対応・真値照合（P6-17）、実機意図障害の実ブラウザ確認（P6-15）、実機無効・ポート競合確認（P6-08）は未実施。
- **本番反映可**: 満たさない。上記に加え、変更計画・バックアップ・ロールバック・運用者承認が未取得。main マージ・タグ・正式リリースは未実施。

### 新規発見事項

1. **契約不一致（修正済み・重大度: 高〜中）**: MOD 本番シリアライザーは時刻表なしで `deviationMillis: null` / `realTimeSchedule: null` を出力するが、rail-map の Node/ブラウザ検証が null を拒否し、実機では該当車両を含む snapshot 全体が拒否される可能性があった。修正・回帰テスト追加済み。
2. **公開判定の境界（修正済み・重大度: 中〜高）**: 修正前はメタデータ TTL 経過中/更新中に開始済みの車両取得が 200 で完了し得た。また `all` キャッシュが `public` に流用され得た。V-R08 修正で fail-closed 化・キャッシュ分離済み。
3. **診断オーバーレイ（修正済み・重大度: 中）**: 修正前は失効・401・disabled・タブ復帰で旧診断ゴースト/比較線/候補が残り得た。V-R09 修正で現在値のみ表示・復旧時再評価に変更済み。
4. **診断パネルと上部ボタンの重なり（修正済み・軽微）**: 1440×900 で `?vehicleDiag=1` パネル（`top: 64px`）が折り返し 2 行の上部バー下端と重なり、3D 切替ボタン付近のクリックを遮っていた。`top` / `max-height` を `var(--topbar-h)` 基準へ変更し、実ブラウザで通常クリックによる 3D 切替を再確認（実行コード SHA `6ab2d41a2a647636e408414d9a77de0d1af07a3c`）。
5. **ブラウザ性能の計測制約（未解決・制約）**: headless Chromium + SwiftShader では 3D が 2D より大幅に低 FPS（実座標 14.7fps 通常 / 7.2fps 追尾、推定 15.5/13.9fps、2D は約 60fps）となった。ソフトウェア描画の参考値であり、物理 GPU 実機で再計測し運用者と許容値を決める必要がある。3D 追尾時の CPU task 比率が 100% を超える値は CDP 指標の集計定義によるため、単純な単一スレッド CPU% と解釈しない。
6. **実機未確認（残課題・重大度: リリース判定ブロッカー）**: 旧 Forge/MTR クライアント互換、実 Tunnel/Worker 経由、物理 GPU での実ブラウザ性能・長時間安定性、本番相当負荷・許容判断。

### 計測結果サマリ（実測と机上の区別）

| 指標 | 結果 | 種別 |
| --- | --- | --- |
| rail-map Node 合成ベンチ 50/100/300×6 | 約 0.27 / 0.43 / 1.94ms median、heap 同値（Phase 5 と誤差範囲） | Node 合成、実ブラウザ/Minecraft 代替なし |
| 理論配信量（100KiB・1Hz・10人・4h） | 約 13.73 GiB/日（無圧縮） | 机上計算、実測・プラン料金未確認 |
| 実機 Minecraft API（正常 TPS） | 取得周期 median 250ms（約 4Hz）、応答 58〜71KB、age 115〜255ms | 実機・ローカル直接 |
| 実 Node origin（前回比較） | 応答 median 6.07ms、age median 124ms、応答 66〜67KB | 実機・ループバック |
| **実ブラウザ 2D（実座標）** | FPS 59.7、frame median 16.7ms / p95 16.7ms、heap 46.46MiB、renderer task 15.5%、API 5回/5s（1Hz）、応答 median 68,648B | headless Chromium/SwiftShader |
| **実ブラウザ 2D 追尾（実座標）** | FPS 59.7、16.7/16.8ms、heap 28.45MiB、task 46.1%、API 1Hz、70,041B | 同上 |
| **実ブラウザ 3D 通常（実座標）** | FPS 14.7、frame 99.9/116.7ms、heap 18.60MiB、task 98.0%、API 0.96Hz、68,892B | 同上・物理 GPU 未検証 |
| **実ブラウザ 3D 追尾（実座標）** | FPS 7.2、frame 133.3/150.1ms、heap 39.85MiB、task 105.4%、API 0.76Hz、69,493B | 同上・物理 GPU 未検証 |
| **実ブラウザ 2D/3D（推定のみ）** | 2D 59.9fps（16.7/16.8ms, heap 18.68MiB, task 14.1%）、3D 13.9fps（100/116.7ms, heap 24.03MiB, task 99.0%）、車両 API 0回 | 同上、`/api/vehicles` 404 disabled |
| 補間クランプ率（実ブラウザ診断） | 2D 0件/348 frames、3D 0件/93 frames（計測区間） | headless Chromium、累計起動時 3 件 |
| 位置精度同時刻比較（参考） | n=18、3D距離 median 12.96m / p95 167.31m / max 167.31m、水平 12.93m、Y 差 0 / 1.72 / 1.72m、速度差 -1.18 / 17.11 / 17.11km/h | 実データ・手動対応 2 行（一意ラベル自動補助選択）・headless Chromium。人手目視真値・停止状態は未確認 |
| Minecraft TPS/MSPT/heap/RSS/GC/CPU（性能条件 A〜E） | N/A | 本番相当負荷・長時間は未承認・未実施 |
| Worker/Tunnel 実通信・RTT・エラー率 | N/A | Tunnel/Worker 変更は保留 |

## 4. 運用者への承認依頼（未実行・実行計画）

※本節は承認前の計画記録です。以下の内容は承認され、6〜9章のとおり実行・検証済みです（Node origin・Tunnel・Worker 変更など保留項目を除く）。本書作成時点では稼働環境への変更は行っていませんでした。以下は承認後に実施する具体的な変更計画です（秘密値は記載しません）。

### 4.1 実機 MOD 単体・E2E 検証のための承認

1. **バックアップ**
   - 対象: `~/minecraft/rail/mods/mtr_utilities-0.2.1.jar`（SHA-256 上記）、`~/minecraft/rail/world/serverconfig/mtr_utilities-server.toml`、`~/.config/containers/systemd/minecraft-rail.container`。秘密を含む `server.properties` 等はコピー対象に含めず、変更もしない。
   - 保存先例: `~/minecraft/rail/backups/phase6-2026-12-16/`（ファイル名・SHA-256 を記録）。ワールドデータのコピー・変更は行わない。
2. **MOD 差し替えと設定追加（承認ゲート）**
   - 新 JAR: `mtr_utilities-0.3.0.jar`（SHA-256 `f919f7b6cfa69703865635f321862a0c0bed7800c6a8d065f4e1e99ad3df5a68`）を `~/minecraft/rail/mods/` へ配置し、旧 `mtr_utilities-0.2.1.jar` は `mods/` 外のバックアップへ移動（併用しない）。
   - `~/minecraft/rail/world/serverconfig/mtr_utilities-server.toml` に `[externalApi]` を追加（現行 `[trackSpawnProtection]` は維持）:
     ```toml
     [externalApi]
     enabled = true
     bindAddress = "0.0.0.0"
     port = 8890
     dimensions = ["minecraft:overworld"]
     vehicleRefreshIntervalTicks = 5
     snapshotMaxAgeMillis = 2000
     ```
     コンテナ内 `127.0.0.1` はホストと別のため、コンテナ内では非ループバック待受が必要。その場合 `MTR_UTILITIES_API_TOKEN` が必須（現行安全な方法で環境変数注入。秘密値はログ・Git・チャットに記録しない）。
   - Quadlet `~/.config/containers/systemd/minecraft-rail.container` の変更案: コンテナ公開ポートをホストループバック限定で追加 `PublishPort=127.0.0.1:8890:8890`。既存 25565/25575 と `Pull=never`・bind mount・network 等は維持。承認後に `systemctl --user daemon-reload` → 確認。
   - 代替案（承認判断用）: 公開ポートを増やさず、Node origin をコンテナと同一ネットワーク/別経路にする案は現行構成（ホスト systemd 上 Node、Pasta）では追加設計が必要なため、上記ループバック限定公開を推奨。
3. **Minecraft 停止・起動（`mcww` 使用）**
   - 停止: `mcww -s rail stop`（mcwarden 経由で通常停止。RCON `stop` 相当）。停止完了・world 保存・`minecraft-rail.service` inactive を確認。
   - 起動: `mcww -s rail start` → `~/minecraft/rail/logs/latest.log` の `Done (...)` と `healthz`/`info`/`vehicles` を確認。
   - 復旧条件/手順: 起動失敗・既存機能異常時は JAR を 0.2.1 へ戻し、`[externalApi]` を削除（または `enabled=false`）、Quadlet の追加 PublishPort を戻して `mcww -s rail stop` → `mcww -s rail start`。秘密トークンは必要に応じてローテーション。
4. **Node origin / Tunnel / Worker**
   - Node origin（`rail-map-live.service`）: `MTR_UTILITIES_API_URL=http://127.0.0.1:8890`、`MTR_API_URL=<ホストから到達可能な MTR 標準 Map API>`、必要なら `MTR_UTILITIES_API_TOKEN`、`LIVE_VEHICLES_VISIBILITY=public`（既定）、既存 `LIVE_UPSTREAM_SECRET` を安全な注入方法で設定して再起動。
   - 実 Tunnel/Worker 試験は本番と分離した試験用設定・ポートで行い、既存 `LIVE_UPSTREAM_URL` 経路や R2 を試験データで上書きしない。Worker の `LIVE_VEHICLES_UPSTREAM_URL` 設定・デプロイは別途承認。
5. **実行する実機試験**
   - MOD 単体: `/healthz`、`/api/v1/info`、`/api/v1/vehicles?dimension=minecraft%3Aoverworld`、認証 401、起動直後 `NOT_READY`、正常 0 本/取得、低 TPS・停止・期限切れ・再起動、`X-Server-Time` と `capturedAt`、隔離環境で 5〜10Hz 短時間読み取りによる世代間隔（重複 sequence 除外）。
   - クライアント互換・JourneyMap、実ブラウザ 2D/3D 手動、診断 `?vehicleDiag=1`（匿名化した集計のみ）、性能（可能なら同一条件で条件 A〜E・ブラウザ計測）・長時間稼働。

### 4.2 秘密・公開設定・リリースに関する承認

- `MTR_UTILITIES_API_TOKEN` の新規設定と保管方法、非ループバックバインド + ホストループバック限定公開、`LIVE_VEHICLES_VISIBILITY=all` を実機で使う場合は別途明示承認（本計画は既定 `public`）。
- Worker デプロイ・Tunnel 変更・ポート公開変更は別途承認。
- main へのマージ・タグ・正式リリースは、実機試験合格後に別途承認。

### 4.3 復元手順（要約）

1. 車両 API 障害時: Worker の `LIVE_VEHICLES_UPSTREAM_URL` を無効化（または設定解除）→ Node origin の `MTR_UTILITIES_API_URL` を外して再起動。既存 `/api/live`・R2・静的機能は維持。
2. MOD 障害時: `mcww -s rail stop` → バックアップから `mtr_utilities-0.2.1.jar` と元の `mtr_utilities-server.toml`・Quadlet を復元 → `systemctl --user daemon-reload` → `mcww -s rail start`。ワールドデータは上書きしない。
3. 復元後に Minecraft 起動・`Done`・標準 Map API・`/api/live`・静的マップ・認証を確認。

---

## 5. 実機単体試験準備・追加検証（2026-12-16 13:50 JST）

- **3D 診断修正（実行コード SHA `7eee75836125671b8c4a4e2413f5c12a3e3a6fa8`）**: 3D provider に `pairLines`・`realCenters`・`estimateCenters` を渡し、`view3d.js` は採用済み `pairLines` のみ描画（除外 pair を含む `manualPairs` フォールバックを削除）。`npm test` 100/100 pass、`npm run typecheck` 成功。
- **Java 21 API 自己テスト・JVM 自然終了**: OpenJDK 21.0.13.1 で `ApiSelfTest` を直接実行。17 グループ PASS、子 JVM 4 モード自然終了 PASS（約 5.3 秒）。
- **Phase 5 修正版 vs Phase 6 比較ベンチマーク**: Node 26.15.0、同一合成ベンチを交互 11 ラウンド。中央値の中央値は 50×6: 0.266→0.268ms、100×6: 0.419→0.432ms、300×6: 1.895→1.943ms、heap は同値（誤差範囲）。詳細は [vehicle-live-api-verification.md](./vehicle-live-api-verification.md) 9.3。
- **バックアップ・復元検証・MOD 導入準備**: `~/minecraft/phase6-20261216/` にバックアップ（原本一致確認済み）、ステージング（v0.3.0 JAR SHA-256 `f919f7b6cfa69703865635f321862a0c0bed7800c6a8d065f4e1e99ad3df5a68`、提案 serverconfig/Quadlet、安全な単体試験スクリプト）、復元手順、最終実行計画を配置。非破壊復元シミュレーション成功。稼働ファイル・ワールドは未変更。
- **実稼働状態**: `mcww` 自動停止により 13:00 JST に停止済み（`runtime=stopped`, `stop_suppressed=true`）。`mcww-autostop@rail.timer` は有効（15 分間隔）。単体試験は起動から 20〜25 分以内で完了する計画とし、延長時は timer 一時停止の別承認を要する。
- **承認待ち**: 本番 MOD 差し替え・External API 有効化・トークン設定・ホストループバック限定ポート公開・`mcww` による起動/停止/再起動・試験後復元。Node origin・Tunnel・Worker 変更と本番負荷試験・main マージ/正式リリースは保留継続。

---

## 6. 実機 MOD 単体試験（2026-12-16 13:55〜14:00 JST・承認済み実施）

### 6.1 環境・構成

| 項目 | 値 |
| --- | --- |
| 実行日時 | 2026-12-16 13:55:48〜14:00 JST |
| 実機環境 | Minecraft 1.20.1 / Forge 47.4.23 / Java 21 コンテナ / rootless Podman + Quadlet / MTR 4.0.5 / JourneyMap 5.10.3 |
| 導入 MOD | `mtr_utilities-0.3.0.jar` SHA-256 `f919f7b6cfa69703865635f321862a0c0bed7800c6a8d065f4e1e99ad3df5a68` |
| 使用 JAR ビルド元 | mtr-utilities `9ccd7c4ffba5fe99527ee220bf13fd181ccf3594` |
| rail-map 実行コード | `7eee75836125671b8c4a4e2413f5c12a3e3a6fa8` / 文書 `6f6b778d148cb8cf257525f74a1b02ad2a54879e` |
| バックアップ | `~/minecraft/phase6-20261216/backup/`（旧 JAR・serverconfig・clientconfig・Quadlet。`sha256sum -c` 成功、原本一致確認後に変更） |
| ステージング・計画・結果 | `~/minecraft/phase6-20261216/staging/`、`EXECUTION-PLAN.md`、`results/` |
| 実施前状態 | サーバーは 13:00 の mcww 自動停止で停止済み、online 0、timer 有効、8890 未使用 |

### 6.2 実施した変更（実際の差分）

- MOD: `mods/mtr_utilities-0.2.1.jar` を `~/minecraft/phase6-20261216/removed/` へ退避し、`mtr_utilities-0.3.0.jar` を配置（`mods/` に 0.2.1 と 0.3.0 を同居させない）。
- `world/serverconfig/mtr_utilities-server.toml`: 既存 `[trackSpawnProtection]` を維持し `[externalApi]` を追加。
  - 有効値: `enabled=true`, `bindAddress="0.0.0.0"`, `port=8890`, `dimensions=["minecraft:overworld"]`, `vehicleRefreshIntervalTicks=5`, `snapshotMaxAgeMillis=2000`。
  - 起動後に Forge が設定コメントを展開したため実ファイルの SHA-256 は `6f52d3484a71235021f6488357124bdce6d2474fda4aea9a6cf0bf100c14d426`（値は計画どおり）。
- トークン: `~/.config/rail-map/mtr-utilities-api.env`（0600、`MTR_UTILITIES_API_TOKEN` 64 hex、内容・秘密は記録しない）を新規作成。既存 `live.env`/`tunnel.env`/`r2.env` は変更なし。
- Quadlet `~/.config/containers/systemd/minecraft-rail.container`: `EnvironmentFile=%h/.config/rail-map/mtr-utilities-api.env` と `PublishPort=127.0.0.1:8890:8890` を追加（他設定不変、`daemon-reload` 実施）。
- 起動・停止・再起動はすべて `mcww` を使用。ワールドデータ・既存 Node origin・Tunnel・Worker・自動停止設定は変更なし。

### 6.3 試験結果

- **起動・待受**: `mcww -s rail start` 13:55:48→13:57:00 running、ログ `Done (4.225s)` 13:57:00.633。External API セッション起動 13:57:02.516。待受は `127.0.0.1:8890`（ホストループバック限定）、`0.0.0.0:25565`、`127.0.0.1:25575`、既存 `127.0.0.1:8789`。`0.0.0.0:8890` は非待受。
- **起動直後〜TSC catch-up**: 13:57:05 の取得は 503 `NOT_READY`。13:57:06.912 に TSC の 57 分差分 catch-up（3426 ticks / 2.258 秒）完了後、200 応答を確認。初回取得 snapshot は catch-up の影響で `X-Server-Time - capturedAt` が約 1827ms だったが、安定後は 115〜150ms（median 118ms）に低下。
- **認証・ヘッダー**: `/healthz`・`/api/v1/info`・`/api/v1/vehicles` の認証なしおよび誤トークンは 401 `UNAUTHORIZED` + `WWW-Authenticate: Bearer`。正トークンは 200。全応答 `Content-Type: application/json; charset=utf-8`、`Cache-Control: no-store`、`X-Server-Time` を確認。
- **info**: `modVersion=0.3.0`, `apiVersion=1`, `capabilities=["vehicles"]`, `dimensions=["minecraft:overworld"]`, `vehicleRefreshIntervalTicks=5`, `nominalRefreshRateHz=4`, セッション ID あり。
- **エラー契約**: 対象外 dimension 404 `DIMENSION_NOT_AVAILABLE`、不正/欠損/未知パラメータ 400 `INVALID_REQUEST`、POST 405 `METHOD_NOT_ALLOWED` + `Allow: GET`、未知パス 404 `NOT_FOUND`。
- **実車両データ**: 200 応答で 90→89→78→77 台（シミュレーション進行で変動）、`partial=false`、観測した号車数は 2/3/4/6/8。全観測で ID は 10 進文字列、routeId は 16 桁 16 進または null、号車 index 重複なし、XYZ 有限値、length/width 正値、`validationErrors=[]`。実車両の生 ID・座標・路線名・プレイヤー情報はログ・文書へ出力していません。
- **取得頻度（TPS 正常時）**: 8Hz×5 秒（40 リクエスト）で 40 応答成功・一意 sequence 21・重複応答 19、`capturedAt` 間隔 247〜254ms（median 250ms）、世代到着間隔 median 250ms。4Hz×10 秒では 41 リクエストすべて一意 sequence、`capturedAt` 間隔 248〜254ms（median 250ms）。5 ticks = 20 TPS で 250ms 周期（約 4Hz）と一致。重複リクエストは同一 sequence を返し、新しい世代として数えないことを確認。HTTP 応答時間 median 約 2ms・最大 38ms（初回 warmup を含む）。
- **再起動・セッション分離**: `mcww -s rail stop` 13:58:00→停止完了 13:58:09（`Stopping server`/`Saving players`/`Saving worlds`/`Saving chunks` を確認）、サービス inactive、25565/25575/8890 の待受解放、コンテナ残存なし。`mcww -s rail start` 13:58:11→13:59:22 running、`Done (4.308s)`。API セッション ID が旧 `1731e21c-...` から新 `97185f0a-...` に変化し、sequence は新セッションの 1 から開始。再起動直後 13:59:26・13:59:28 は 503 `NOT_READY`、13:59:30 に 200（初回 age 1702ms）、安定後 13:59:47 の 10 秒計測は全 41 応答成功・一意 sequence 41・`capturedAt` 間隔 210〜290ms（median 250ms）、age 141〜210ms（median 180ms）、77 台、全契約検証成功。
- **既存機能への影響**: Minecraft ログに mtr_utilities external API のエラー/警告なし。SLP は online 0 / reachable true / generation verified。既存 Node origin `rail-map-live.service` は active のまま `/healthz` 200、既存 `X-Live-Secret` 認証付き `/api/live` は 200・`ok:true`・`source:mtr4`・routes 47・players 0。Tunnel サービス active。Node origin の `/api/vehicles` は稼働中 Node プロセスが変更禁止のため旧コードのままで 404（プレーンテキスト Not Found、変更なし）。静的マップ/Worker の実ブラウザ確認は未実施（Node origin・Worker 未変更）。
- **自動停止・通常運用**: 自動停止設定・timer は未変更。14:00 の timer が新世代を正常観測し `idle_started`（idle 0s、stop_suppressed false）を記録、次回 14:15、現在 `idle_in_progress`。試験後は復元せず承認どおり v0.3.0・External API・トークン・Quadlet 追加設定・バックアップを維持し、`mcww` 通常運用（サーバー稼働・自動停止有効）へ戻した。
- **結果ファイル（秘密・生座標なし）**: `~/minecraft/phase6-20261216/results/startup-not-ready.json`、`initial-api.json`、`endpoints-and-steady8hz.json`、`phase5-vs-phase6-benchmark.json`。

### 6.4 未検証・制約

- 実機での `503 SNAPSHOT_STALE`（snapshotMaxAge 超過）・低 TPS 時の取得周期・タイムアウト・HTTP 遅延/過負荷は未再現（本番負荷試験は未承認・未実施）。
- 2D/3D ブラウザ表示・選択・追尾・診断 `?vehicleDiag=1` の実ブラウザ手動確認は未実施。
- 旧 Forge/MTR クライアント互換・JourneyMap 回帰の実クライアント確認は未実施。
- Node origin への車両中継設定、Tunnel/Worker 経由の `/api/vehicles`、`LIVE_VEHICLES_VISIBILITY=public/all` の実機結合は未実施（Node origin・Tunnel・Worker 変更は引き続き保留）。
- 実データ由来 fixture のコミット、実車両による位置精度測定（P6-17）、長時間稼働・本番性能測定（P6-18）は未実施。

---

## 7. 実機 Node origin 結合試験（2026-12-16 14:16〜14:19 JST）

### 7.1 条件・構成

- rail-map `feature/vehicle-live-api`（実行時コード SHA `fc20c3e1586af45d76675dd36034b153c2de174d`、文書追加前）を使用。
- 既存 `rail-map-live.service`（127.0.0.1:8789）は変更・再起動せず、別のループバック一時ポートで `generator/live_server.mjs` を起動（メイン一時 origin ポート 34987、別途 Direct 確認 34385）。一時 `LIVE_UPSTREAM_SECRET` はプロセスごとにランダム生成し記録しない。
- MOD API: 実機 Minecraft の `127.0.0.1:8890`（v0.3.0、トークンは既存 0600 ファイルから Node プロセス内で読み込み、argv・ログへ出さない）。実 MOD への直接接続と、ループバック一時プロキシ経由の転送を併用（プロキシは実 MOD API と実 MTR API へ転送するだけ）。
- 実 MTR API: ホストへ直接公開されていないため、既存 `live_mtr.mjs` と同じ読み取り専用 `podman exec minecraft-rail curl http://127.0.0.1:8888/mtr/api/map/stations-and-routes` を一時ループバックプロキシで中継。Minecraft への意図的な負荷・障害操作は行わず、異常系は一時プロキシで注入。
- 設定: `LIVE_VEHICLES_VISIBILITY=public`、キャッシュ 250ms、公開判定 TTL 60 秒（メタデータ失効試験のみ別の一時 origin で 1000ms に短縮）。
- 一時 origin・プロキシは試験終了時にすべて停止（指定ポート 34385/34987/45427 は閉塞、既存 `live_server.mjs` PID 603498 のみ 8789 で稼働）。永久設定・Node origin・Tunnel・Worker は未変更。

### 7.2 検証結果

- **実 MTR メタデータによる公開判定**: 実 MTR レスポンスは routes 80（`hidden=true` 6、`hidden=false` 74、欠損 0、非 boolean 0、不正 ID 0）。`parsePublicRouteAllowlist` は `ok=true`、allowlist 74 件（大小文字正規化・先頭ゼロ保持）。実 JAR の boolean `hidden` 契約と一致。
- **実車両データの取得・中継・契約適合性**: 実 MOD API の同時点サンプルは 85 台（public 80、hidden 1、null route 4、unknown 0、partial false）。Node origin `public` 応答は 200・80 台・`partial=false`・`X-Vehicle-Age-Ms=102`・応答 70,932 bytes・`Content-Type: application/json; charset=utf-8`・`Cache-Control: private, no-store`。rail-map の Node/ブラウザ両 validator 成功、号車数分布 2/3/4/6/8、全 routeId が公開 allowlist に一致。実 MOD API への直接接続確認でも 200・68 台・58,704 bytes・age 255ms・全 routeId 公開形式・秘密漏洩なし。
- **非公開・所属不明車両の除外**: 実データで hidden 1 台・null route 4 台を確認し、Node origin `public` 応答では hidden/unknown/null/不正形式がすべて 0 台。unknown route 車両は実データサンプルに存在しなかったため、unknown 除外は既存の合成試験（`test/live-vehicles.test.mjs` V-R04、`test/vehicle-integration.test.mjs`）の範囲とし、実機結果と区別する。
- **メタデータ失効・取得失敗の fail-closed**: 別一時 origin（TTL 1000ms）で初回 200 後、TTL 経過後に一時プロキシのメタデータを 503 に切替。応答は 503 `VEHICLES_VISIBILITY_UNAVAILABLE`、バックオフ中の再要求も同 503、車両上流リクエスト増加 0、snapshot なし、秘密・非公開識別子なし。プロキシ復旧後の再要求は 200・車両上流 1 回・validator 成功で回復。
- **キャッシュ・並行取得・上流集約**: キャッシュ TTL 内の連続 2 リクエストで車両上流取得 1 回、同一 sequence/capturedAt、age 223→227ms。キャッシュ失効後に一時プロキシで 350ms 遅延させた 12 並行リクエストは全 200、車両上流取得 1 回（集約）、メタデータ上流追加 0 回、一意 sequence 1、wall 368.5ms（遅延込み median 363ms）、最大応答 71,115 bytes。
- **サーバー停止・起動・セッション変更**: 停止直前の `mcww` 状態で online 0 を確認してから `mcww -s rail stop`（16.8 秒で停止、サービス inactive、ポート解放）。停止中の origin 応答は 503 `VEHICLES_UPSTREAM_HTTP_ERROR`（一時プロキシが上流接続失敗を 502 に変換）で snapshot なし。`mcww -s rail start`（70.0 秒で running）後の初回ポーリングは MTR 起動中メタデータ取得不可により 503 `VEHICLES_VISIBILITY_UNAVAILABLE`、次のポーリングで 200 に回復。sessionId は変化し sequence 4264→2、66 台、両 validator 成功、秘密・非公開漏洩なし。プレイヤー接続中の停止・再起動は行っていません。
- **既存 `/api/live` 回帰**: 既存 Node origin（変更なし）への認証付き確認は 200・`ok=true`・`source=mtr4`・routes 47・players 0・`Cache-Control: private, no-store`。応答・ヘッダーにシークレットなし。
- **秘密情報・非公開情報の漏洩防止**: 無認証 `/api/vehicles` は 403、POST は 405 + `Allow: GET`、`/healthz` 200。全確認でトークン、テスト用シークレット、非公開路線 ID・固有名称の応答本文/ヘッダーへの出現は 0。
- **Node リソース・応答時間・サイズ**（ローカル単一利用者・一時プロセスの参考値で、本番容量ではない）:
  - メイン一時 origin: RSS 65,908→80,160 kB（+14,252 kB）、CPU 5→20 ticks（100Hz 換算 150ms / wall 100.7 秒）。応答サイズは反復計測で 58,148〜59,684 bytes（20 回連続）、並行時最大 71,115 bytes。
  - 応答時間（プロキシ遅延なし・20 回連続 300ms 間隔）: median 6.2ms / p95 17.4ms / max 18.9ms、初回 warm 46.4ms、キャッシュヒット 1.9ms。age は median 125ms（13〜239ms）。初回プロキシ経由 warm は 120.8ms（メタデータ取得を含む）、キャッシュヒット 3ms。
  - 結果 JSON: `~/minecraft/phase6-20261216/results/node-origin-real-integration.json`、`node-origin-direct-mod.json`、`node-origin-response-times.json`。

### 7.3 実機と合成の区別・未検証

- 実機で確認: 実 MOD API からの実車両取得、実 MTR メタデータの公開判定、実データの hidden/null 除外、実機停止/起動時の接続断・復帰・session 変更、既存 `/api/live`、実測の RSS/CPU/応答時間/サイズ、秘密非漏洩。
- 合成・一時プロキシで確認: unknown route の除外（既存自動テスト）、メタデータ取得失敗の注入、並行取得の遅延注入、短縮 TTL による失効再現。本番 Minecraft に負荷・障害は発生させていません。
- 未検証（保留継続）: 本番 Node origin の設定変更・再起動、Cloudflare Tunnel / Worker 経由の `/api/vehicles` 実通信、実ブラウザ 2D/3D、`LIVE_VEHICLES_VISIBILITY=all`、本番負荷試験・長時間稼働、main マージ・正式リリース。自動停止設定は未変更で、サーバーは `mcww` 通常運用（online 0、新世代の timer 観測待ち）のままです。

---

## 8. 実機 MTR 標準 API ループバック公開・Node origin 直接接続試験（2026-12-16 14:25〜14:45 JST）

### 8.1 事前確認・恒久構成

- 目的: 恒久運用で MTR 標準 API をホストのループバック限定で公開し、Node origin から直接 HTTP 接続する。追加の常駐プロキシは設置しない。
- ホスト `8888` は未使用（変更前の `ss` で待受なし）。
- コンテナ `minecraft-rail` の MTR 標準 API は `config/mtr.json` の `server.webserverPort=8888` で有効、コンテナ内で `0.0.0.0:8888`（`/proc/net/tcp6` で全アドレス待受）として起動し、コンテナ内 loopback から 200 を確認。MTR 側の設定変更は不要だった。
- 変更前に現行 Quadlet を追加バックアップ: `~/minecraft/phase6-20261216/backup-pre-mtr8888/minecraft-rail.container`（SHA-256 `3106ee451b12408a2482ed2488f36e5fc2d8ab83f871312d7a96f6de0b19b3fb`、`SHA256SUMS` と復元手順 `README.md` 付き）。旧 v0.2.1 導入時の `backup/` は上書きせず、`sha256sum -c` で不変を確認。
- 変更前 `mcww -s rail status --json`: runtime running, online 0。`mcww -s rail stop` で停止し inactive を確認後、Quadlet に `PublishPort=127.0.0.1:8888:8888` を 1 行追加。`systemctl --user daemon-reload` 後、`mcww -s rail start`（14:40:46→14:41:55 running、`Done (4.084s)`）で起動した。
- 変更後の Quadlet SHA-256: `247ac091559805f3cda76931bd2e1535c0c07a261c6fbad1252a152cbb76f304`。既存の `EnvironmentFile`・8890/25575/25565・`Pull=never`・bind mount・ネットワーク設定は不変。

### 8.2 待受・既存機能・メタデータ直接取得確認

- 待受: `127.0.0.1:8888`（IPv4 ループバックのみ）。IPv6 の `::1:8888` や `[::]:8888`、ホストの非ループバック IP（`192.168.0.72:8888`）への待受・接続なし。`ss -ltn` / `ss -ltn6` と実接続で確認。
- 既存ポート: `*:25565`（Minecraft）、`127.0.0.1:25575`（RCON）、`127.0.0.1:8888`（MTR 標準 API）、`127.0.0.1:8890`（External API）、`127.0.0.1:8789`（既存 Node origin）。
- External API: `/healthz` 無認証 401 を維持。ログに v0.3.0 External API セッション起動（`0.0.0.0:8890`、コンテナ内）を確認。Minecraft 正常起動・SLP online 0。
- ホストから MTR 標準 API `GET http://127.0.0.1:8888/mtr/api/map/stations-and-routes` を直接取得し 200・`application/json` を確認。routes 80（`hidden=false` 74、`hidden=true` 6、欠損・その他型 0、不正 ID 0）、stations 72。`/departures` 200（route entries 50、ID は 16 桁 16 進、グループ形状正常）、`/clients` 200（clients 0）。メタデータ取得は約 73〜95ms・64,401 bytes。
- 既存 Node origin `rail-map-live.service` は未変更・active のまま、認証付き `/api/live` は 200・`ok=true`・`source=mtr4`・routes 47・players 0・シークレット非漏洩を維持。

### 8.3 新 Node origin 直接接続試験（一時プロキシなし）

- rail-map `feature/vehicle-live-api` の一時 `generator/live_server.mjs` を別ループバックポート 33901 で起動（一時シークレットはランダム生成・非記録）。設定: `MTR_API_URL=http://127.0.0.1:8888`、`MTR_UTILITIES_API_URL=http://127.0.0.1:8890`、`LIVE_VEHICLES_VISIBILITY=public`。トークンは既存 0600 ファイルから Node プロセス内で読み込み。**一時プロキシは使用せず**、実 MTR API・実 MOD API へ直接接続した。
- 認証境界: `/api/vehicles`・`/api/live` の無認証は 403、POST `/api/vehicles` は 405 + `Allow: GET`。
- `/api/vehicles`（直接取得）:
  - 実 MOD raw 88 台（公開 77、hidden 2、null route 9、unknown 0、partial false）。Node origin `public` 応答は 200・77 台・`partial=false`・`X-Vehicle-Age-Ms=48`・66,332 bytes・`Content-Type: application/json; charset=utf-8`・`Cache-Control: private, no-store`。
  - rail-map の Node/ブラウザ両 validator 成功、全 77 台の routeId が公開 allowlist に一致、hidden/unknown/null/不正形式は 0。応答本文・ヘッダーにトークン、テスト用シークレット、非公開路線 ID/固有名称なし。sessionId あり、sequence 699、capturedAt あり。
  - キャッシュ: キャッシュ TTL 内の連続 2 リクエストは 200・同一 sequence/capturedAt、age 115→117ms、応答 8.9→2.4ms。
  - 性能（300ms 間隔 10 サンプル・直接）：応答時間 median 6.07ms / p95 11.68ms / max 11.68ms、age median 124ms（25〜236ms）、応答サイズ 66,355〜67,738 bytes、10 件すべて一意 sequence、partial 0、車両数 77〜78。
- 新コード `/api/live` 実機回帰確認:
  - 200・`ok=true`・`source=mtr4`・`Cache-Control: private, no-store`・36,658 bytes・`players` 配列 0 件（同時取得の `/clients` 0 件と一致）。
  - `serverTime` は同時取得の `/departures` `cachedResponseTime` と差分 0ms。routes/timings 47 件、全 route key が公開 allowlist に一致、スキーマ・timings 形状・departures の有限値検証成功。`activeTrainHint=85` はスナップショットから独立計算した稼働中本数 85 と一致。
  - **発車時刻・到着補正の互換性**: 同一 `serverTime` の raw `/departures` と新 `/api/live` を比較し、公開メタデータの有効時刻 47 路線で rel 集合が全一致（595 件）、raw グループ 163 に対しスナップショット 175 グループ。**deviation が変わった trip 12 件、グループ分割 12 路線**を確認し、`/map/arrivals` による到着補正が実データへ実際に適用されていることを確認した。到着 API 契約も直接確認（arrivals 32 件、routeId は文字列でメタデータ 16 桁 hex へ変換一致、platformId は文字列/null、数値・真偽値フィールド有限）。
  - **64-bit ID**: `/departures` の routeId は全件 16 桁 hex 文字列、`/arrivals` の routeId は `fetchMtrJson` の長整数保持で全件文字列として取得でき、10 進→16 桁 hex 変換がメタデータと一致。route/platform の数値精度欠落なし。極端な 53bit 超値の実サンプル有無は限定され、既存の合成試験でカバー。
  - **プレイヤー情報**: 同時刻の実クライアントは 0 人で `/api/live.players` は空配列として一致（非空プレイヤー変換は今回実データで未確認、既存の自動テスト範囲）。
  - キャッシュ・性能: 300ms 間隔 8 サンプル（約 2.4 秒）で `serverTime` 1 種、`fetchedAt` 2 種（`LIVE_SERVER_CACHE_MS=2000` の 1 回更新）、応答時間 median 1.62ms（初回更新時 p95 82.86ms）、36,658 bytes、`activeTrainHint` 正値。異常・非公開漏洩なし。
- 一時 Node origin の参考リソース: RSS 66,280→93,748 kB（+27,468 kB）、CPU 250ms / wall 6.46 秒。
- 既存 Node origin: 試験中も変更なく active、認証付き `/api/live` 200・routes 47・players 0、シークレット非漏洩。既存プロセス PID 603498 のまま。
- 終了処理: 一時 Node origin を停止し、一時ポート閉塞を確認。8888 のループバック公開設定は合格のため維持。サーバーは `mcww` で稼働中（online 0、新世代の timer 観測待ち・`idle_in_progress`）で、自動停止設定は未変更。v0.3.0・External API 設定・トークンファイル・既存バックアップは維持。検証結果 JSON は `~/minecraft/phase6-20261216/results/node-origin-direct-mtr-integration.json`（秘密・生座標なし）。

### 8.4 回帰・変更なし確認

- コード修正は不要だった。`npm test` 100/100 pass、`npm run typecheck` 成功、`node --check`（`app.js`・`vehicle-sync.js`）成功。
- 既存 Node origin 更新、Tunnel/Worker 設定変更・デプロイ、自動停止設定変更、本番負荷試験、all モード、main マージ・タグ・正式リリースは未実施（保留継続）。

### 8.5 今回追加設定のロールバック手順

異常時は今回追加した 8888 行のみ戻す。v0.3.0 と External API 設定は維持する。
1. `mcww -s rail status --json` で online 0 を確認し、`mcww -s rail stop` で停止・inactive を確認。
2. `~/minecraft/phase6-20261216/backup-pre-mtr8888/minecraft-rail.container` を `~/.config/containers/systemd/minecraft-rail.container` へ復元。
3. `systemctl --user daemon-reload`。
4. `mcww -s rail start` で起動し、`127.0.0.1:8888` 非待受、既存 8890/25575/25565・Minecraft 正常を確認。


---

## 9. 実ブラウザ結合試験（2026-12-16 15:10〜15:32 JST・実データ + 合成障害）

### 9.1 試験環境・制約

| 項目 | 値 |
| --- | --- |
| 実行コード SHA | `6ab2d41a2a647636e408414d9a77de0d1af07a3c`（CSS 修正後。文書更新は別コミット） |
| ブラウザ | Chromium headless shell `156.0.8078.4`（Playwright core 1.64.1、SwiftShader WebGL、headless、Linux x86_64） |
| ビューポート | 1440×900、deviceScaleFactor 1 |
| ホスト | 8 vCPU / 31 GiB / Linux 6.12.121+deb13-amd64 / Node v26.15.0 |
| ローカル Worker | `worker/src/index.ts` を Node 上で直接実行。`ASSETS`/`MAP_BUCKET` をローカルの `worker/public`・`dist` へ読み替えるアダプタ、Edge Cache は無効。AUTH_MODE=password（ローカル試験用の一時ランダム SESSION_SECRET・テスト用パスワード）。 |
| 一時 Node origin | 既存 8789 と分離した 127.0.0.1:8791。`MTR_API_URL=http://127.0.0.1:8888`、`MTR_UTILITIES_API_URL=http://127.0.0.1:8890`、`LIVE_VEHICLES_VISIBILITY=public`。実 MTR API・実 MOD API に直接接続。 |
| ローカル Worker インスタンス | 実データ用 8795、合成障害用 8796（`/api/vehicles` は一時ループバック fault proxy 8792、`/api/live` は実 origin）、推定専用 8797（`/api/vehicles` 無効 404、`/api/live` は実 origin）。 |
| 秘密情報 | MOD トークン・origin シークレットは Node プロセス内のみで参照し、ブラウザへは渡していない。ブラウザ応答・文書・結果 JSON にトークン、シークレット、非公開路線 ID・名称、生車両座標は含めていない。 |
| 静的データ | ローカルの現行 `dist/`（manifest/overlay/network/tiles/hm/bldg/ground）をそのまま利用。R2・本番 Worker は未変更。 |
| 制約 | デスクトップ T3 ブラウザはホストの共有ライブラリ不足で起動できなかったため、実 Chromium を headless で使用した。ソフトウェア WebGL のため 3D 性能は参考値。人手による目視・マウス手動操作の代替ではなく、自動操作・スクリーンショット・DOM/ネットワーク計測による検証。 |

### 9.2 描画・操作・既存機能の結果（実データ）

- **2D 描画**: 実データで初期表示 `実座標 列車:73`、10 スナップショット（72〜74 台、すべて契約 validator 成功、sequence 単調、partial 0、セッション 1）。UI エラー 0。
- **選択・詳細・追尾**: 列車一覧 73 件・全カードのバッジ `実座標`。選択後に詳細カード表示、号車 4 両、`先頭方向・進行方向は不明` 表示、lead クラスなし（実モードで先頭車を断定しない）、実測速度表示、地図中央・追尾・路線詳細ボタンあり。追尾バナーに `追尾中` と `実座標` 表示。
- **2D/3D 切替の整合**: 選択 1 回で 2D→3D→2D を遷移し、詳細のソースバッジ `実座標`、号車数 4、向き不明ヒント、追尾状態が 3 方すべてで一致（`detailPersistedTo3d=true`、`detailPersistedBack2d=true`）。3D は `mode-3d`、`#map3d-canvas` 1440×900、WebGL 取得成功、glError 0、follow 継続。一覧件数は実時間の車両増減で 73→74 と変動。スクリーンショット `real-2d-navigation.png`・`real-3d-selected-follow.png` は非空白（標準偏差・エントロピー確認済み、ローカル結果ディレクトリのみ）。
- **実データの形状・状態カバレッジ**（10 スナップショット・732 車両サンプル、集計のみ）: 停止 122 / 走行 610、勾配あり号車 829、曲線編成 80、Y 帯 60 未満 26 / 60〜75 177 / 75 超 529、進行方向不明号車 0、非連続 car index 0、1 秒間の方向反転イベント 0、大きな位置飛び 0、最大観測変位 79.8m。折返し・閉塞停止・立体交差そのものを 10 秒程度の短時間で個別確定はしていない（単体・結合の自動試験で補完し、実機の手動観察は未実施）。
- **既存機能回帰**: 路線詳細 4 停留所・駅間距離/所要ヘッダー表示、路線一覧 67 件、駅情報とリアルタイム発車案内 6 件・隣接/発着路線表示、乗換案内 2 候補・LIVE 時刻表示、SDK `/sdk/v1/live.js` 200（34,199 bytes、18 exports、`summarizeRoutes`/`getStationDepartures`/`buildMapUrl` あり）、2D のズーム・パンでハッシュ更新、推定表示モード（`推定` バッジ・全カード `推定`・70〜80 台）を確認。UI エラー 0。
- **推定/実座標の排他切替**: 実データページは全表示 `実座標`、推定専用 Worker は全表示 `推定`（車両 API は 404 disabled の想定コンソール 1 件のみ）。障害時も全カードが一斉に `推定` に切り替わり、実座標との混在なし。

### 9.3 障害時試験（すべて一時ローカル fault proxy の合成データ・実 MOD に障害負荷なし）

fault proxy は実 MOD/MTR に負荷をかけず、合成 snapshot を返す。復旧は新しい合成セッション ID の正常 snapshot（`実座標`）で確認した。各シナリオで UI エラーは注入した 502/503/504 のブラウザ標準リソースエラーのみ。

| ケース | 期待 | 実測 |
| --- | --- | --- |
| 正常 0 編成 | 正常な 0 本を実座標として表示し推定を出さない | `実座標 列車:0`、一覧 0 件・「該当する対象車両がありません。」、復旧 200 で `実座標 列車:1` |
| partial | 欠損号車を推定で埋めない | `実座標（一部欠損） 列車:1`、カード・詳細バッジ同一、詳細 1 両・部分取得表示・向き不明ヒントあり、復旧 200 |
| 503 | 固定コードを返し鮮度内は直前を保持、失効後は推定へ | Worker 503 `VEHICLES_UPSTREAM_HTTP_ERROR`、2 秒超過後に `推定 列車:71 人:1`・全カード `推定`、復旧 200 で `実座標` |
| 通信断 | Worker が固定 502 に変換し同様に全体切替 | 502 `VEHICLES_UPSTREAM_ERROR`、`推定 列車:71 人:1`（全カード `推定`）、復旧 200 |
| 鮮度超過 | 期限切れを 200 にしない | 503 `VEHICLES_STALE`、`推定 列車:71 人:1`、復旧 200 |
| 遅延応答/タイムアウト | タイムアウトを固定コード化し旧データを現在値にしない | 504 `VEHICLES_TIMEOUT`、`推定 列車:71 人:1`、復旧 200 |
| セッション変更 | 選択・追尾・比較対応を破棄 | 追尾中に変更するとバナー非表示・詳細解除・一覧表示、バッジ `実座標` 維持 |
| 旧セッションの遅延到着 | superseded セッションの 200 を採用しない | 150ms 遅延の旧セッション 200 受信後も追尾バナー・詳細が維持され `実座標` のまま（`oldSessionIgnored=true`）、新セッション復旧時は選択解除 |
| タブ非表示・復帰 | 非表示中の取得停止・復帰で即時再取得・履歴リセット | 非表示 3.2 秒間の `/api/vehicles` 応答 0 件、復帰直後 200・`実座標 列車:1`、resumed=true |
| 通信復旧後の実座標切替 | 全単位で実座標へ戻る | 6 障害すべてで復旧後 `実座標 列車:1`、一覧全カード `実座標` |
| 診断の鮮度切れ | 現在の対応候補を消去し過去統計は保持 | fault proxy 503 後 `診断オーバーレイ: 消去済み`、`比較候補を消去しました`、過去統計表示維持、復旧後に有効へ復帰 |

### 9.4 診断・位置精度測定（実データ、headless Chromium）

- `?vehicleDiag=1` でパネル表示、手動対応行 72 件・推定候補 79 件前後。自動照合なし。実際の UI 操作で一意な路線名ラベルが一致する 2 行を手動対応として選択（自動テスト補助のため、人手による地図上の目視対応付けではない）。
- 収集結果（パネル・手動 JSON 出力）：対応サンプル 18、自動 0、未対応 776、除外計 776（`unmatched=776`）。3D 距離 n=18 / 中央値 12.96m / p95 167.31m / 最大 167.31m、水平距離 中央値 12.93m / p95 167.31m / 最大 167.31m、Y 差（推定−実測）中央値 0.00m / p95 1.72m / 最大 1.72m、速度差 中央値 -1.18 / p95 17.11 / 最大 17.11km/h。
- JSON 出力ボタンで 18 サンプルのダウンロードを確認。ローカルでスナップショットの実測速度と突合した簡易分類は走行中 18 件（中央値 12.96m / p95 167.31m / 最大 167.31m）、停止 0 件のため停止状態は N/A。生の対応付け・ID・座標・JSON は保存せず集計のみ記録。回転・種別（普通/快速等）・停車/巡航/減速/閉塞停止の区分は今回の自動補助対応では確定できないため N/A（次回は人手による目視対応と真値で実施）。
- 3D 診断オーバーレイ: 診断 ON と OFF を同一条件で撮影し、画面の **8.02% のピクセルが変化**（平均絶対差 4.94/255）。パネル表示・メトリクス有効・対応行の存在を確認。診断パネルが上部バーの 3D ボタンを覆う軽微な UI 不具合を発見し、`style.css` のパネル位置を `var(--topbar-h)` 基準に修正後に通常クリックで 3D 切替できることを確認。
- 補間クランプ: 2D 6 秒間 348 フレーム・3D 6 秒間 93 フレームでいずれも増加 0 件（クランプ率 0 events/frame）。起動時累計 3 件は計測前のもの。

### 9.5 ブラウザ性能（参考値・headless Chromium / SwiftShader / 1440×900）

同一ブラウザ・同一ビューポート・各 5 秒間、推定表示は一時 Worker 8797（`/api/vehicles` 404 disabled、実 `/api/live` 使用）で比較。`renderer task` は CDP `Performance.getMetrics` の TaskDuration 増分 / 経過時間で、単一スレッド CPU% ではなく 100% を超える場合がある。heap は JSHeapUsedSize。応答は実座標 `/api/vehicles` の 5 秒間中央値。

| シナリオ | 平均 FPS | frame median / p95 (ms) | renderer task / script | heap (MiB) | 車両 API 回数 (Hz) | 応答 median (bytes) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 実座標 2D 通常 | 59.7 | 16.7 / 16.7 | 15.5% / 10.5% | 46.46 | 5 (1.0) | 68,648 |
| 実座標 2D 追尾 | 59.7 | 16.7 / 16.8 | 46.1% / 3.7% | 28.45 | 5 (1.0) | 70,041 |
| 実座標 3D 通常 | 14.7 | 99.9 / 116.7 | 98.0% / 0.9% | 18.60 | 5 (0.96) | 68,892 |
| 実座標 3D 追尾 | 7.2 | 133.3 / 150.1 | 105.4% / 1.2% | 39.85 | 4 (0.76) | 69,493 |
| 推定 2D 通常 | 59.9 | 16.7 / 16.8 | 14.1% / 9.6% | 18.68 | 0 (404 disabled) | N/A |
| 推定 3D 通常 | 13.9 | 100.0 / 116.7 | 99.0% / 0.7% | 24.03 | 0 | N/A |

- 車両 API は通常 1 Hz、応答間隔 median 約 1.0 秒、実座標応答 67〜70KB（5 秒で約 342KB/ブラウザ）。`/api/live` は 15 秒周期のため 5 秒シナリオ内では 0〜1 回。実機 Node origin の別計測では 10 秒連続 20 回・median 250ms 周期・応答 58〜60KB。
- 2D は実座標/推定とも約 60fps で同等。3D は SwiftShader ソフトウェア描画で大幅に低 FPS、追尾でさらに低下した。物理 GPU 実機・ハードウェアアクセラレーションでの再計測が必要であり、この数値を本番容量の結論に使わない。
- 補間クランプは 9.4 のとおり計測区間 2D/3D とも 0 件。長時間・複数クライアント・本番負荷の性能は未実施（P6-18 の保留条件）。

### 9.6 終了処理・成果物

- 一時 Node origin・ローカル Worker 3 インスタンス・一時 fault proxy・headless Chromium はすべて停止し、一時ポート 8791/8792/8795/8796/8797 の閉塞を確認。既存 Node origin 8789（PID 603498）・Tunnel は未変更・稼働継続。
- `mcww` 状態は runtime running / online 1 / 維持された自動停止設定のまま（プレイヤー接続中のため停止・再起動は行っていない）。`8888`/`8890` ループバック公開、v0.3.0、External API 設定、トークン、バックアップはハッシュ不変。
- 結果 JSON（秘密・生座標なし）: `~/minecraft/phase6-20261216/results/browser-test.json`、`browser-diag-3d-screenshot-diff.json`、`browser-shots/`（ローカルのみ、リポジトリ未コミット）。
- コード修正: `worker/public/style.css`（診断パネルと上部バーの重なり解消、SHA `6ab2d41`）。`npm test` 100/100、`npm run typecheck` 成功。
