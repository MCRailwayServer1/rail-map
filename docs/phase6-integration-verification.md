# Phase 6 横断結合検証記録（MTR Utilities External API v1 → 2D/3D 地図）

> **履歴文書（検証記録・現行仕様ではない）**: External API v1 と地図の横断結合検証の記録です。検証当時の対象コミット・環境・実測値・未検証項目を保持しています。現行仕様は [architecture.md](architecture.md) / [setup.md](setup.md) / [vehicle-position-estimation.md](vehicle-position-estimation.md)、分類は [verification-history.md](verification-history.md) を参照してください。


> 最終更新注記（2026-12-16 17:45 JST）: 本文 1〜5章は初回時点の記録、6〜9章は実機 MOD・直接 Node origin・headless Chromium の記録です。最新の Cloudflare 試験環境実通信（CF-01〜10）、Workers redirect 修正、試験 Tunnel 復旧、P6-01〜19 の最新状態と総合判定は **2.1・3・10章**、実座標補間スキップ不具合の調査・修正・実ブラウザ比較は **11章** を参照してください。手動試験案内は [phase6-manual-test-guide.md](./phase6-manual-test-guide.md)、Phase 7 設計比較は [phase7-transport-efficiency-design.md](./phase7-transport-efficiency-design.md) です。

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

### 2.1 受け入れ試験の最終状態（2026-12-16 16:45 JST 時点）

上記の各詳細節は初回時点の記録です。その後の実機 MOD・Node origin・MTR ループバック・実ブラウザ試験・Cloudflare 試験環境実通信試験（6〜10章）を反映した最終状態は次のとおりです。条件が複数ある行は根拠ごとに分けます。

| ID | 最終状態 | 根拠・条件 |
| --- | --- | --- |
| P6-01 | PASS（自動・実ブラウザ回帰） | rail-map 103/103・typecheck（Workers redirect 回帰 1 件＋補間・描画時刻回帰 2 件追加）、mtr-utilities Java 21 自己テスト 17 グループ+子 JVM 4 モード（変更なし）、実ブラウザ機能回帰（UI エラー 0） |
| P6-02 | PASS（mock・偽時計） | V-R08 期限切れ・更新失敗・並行・TTL・all/public 分離試験 |
| P6-03 | PASS（自動 + 実ブラウザ自動） | V-R09 状態試験、headless Chromium の 3D 診断 ON/OFF 画像差分 8.02%、鮮度切れ後の消去・復旧 |
| P6-04 | PASS（自動・コード根拠） | JSON Worker 公平性・BoundedFailureLogger 60 秒制限 |
| P6-05 | PASS（実 MOD 実応答・合成 fixture・実ブラウザ） | 実 MOD API の実データ契約確認、本番シリアライザー合成 fixture 結合、実ブラウザ 72〜80 台の検証。実データ由来 fixture のコミットは未実施（生データ保存は別承認） |
| P6-06 | PASS（実 MTR 実レスポンス + Node public フィルタ） | MTR 4.0.5 JAR 契約、実 MTR routes 80（hidden true 6 / false 74）、Node HTTP 本文で非公開・null route 除外。隔離実機での `all` は未実施 |
| P6-07 | NOT_RUN（案内整備済み・運用者実施待ち） | 実 Forge/MTR クライアント（旧 v0.2.1・MOD なし・新→旧・JourneyMap）が必要。手順は [phase6-manual-test-guide.md](./phase6-manual-test-guide.md) 6章 |
| P6-08 | PASS（自動・プロセス内）/ NOT_RUN（実機無効・ポート競合） | API disabled/ポート競合/起動失敗の自己テストは PASS。実 Minecraft での無効化・競合確認は未実施 |
| P6-09 | PASS（自動・子 JVM・実機 mcww 停止/起動） | Java 21 子 JVM 4 モード自然終了、mcww による実機停止・起動・ポート解放・旧セッション拒否 |
| P6-10 | PASS（実 API 契約・実ブラウザ描画）/ NOT_RUN（実ワールド目視照合） | 実車両 72〜90 台の ID・号車 index・XYZ・寸法・partial・RSS/CPU 等契約検証と 2D/3D 描画整合。プレイヤー目視での位置真値照合は未実施 |
| P6-11 | PASS（正常 TPS・有界キュー）/ NOT_RUN（低 TPS・過負荷） | 実機 8Hz×5 秒・4Hz×10 秒で capturedAt 間隔 median 250ms（約 4Hz）、1 in-flight、2 worker/キュー 16/backlog 16 を確認。低 TPS・遅い接続・過負荷計測は未実施 |
| P6-12 | PASS（ローカル結合・実 Node origin 直接・実ブラウザ・Cloudflare 試験環境実経路） | 分離した試験 Worker `rail-map-staging`→quick Tunnel→試験 Node origin 8790→8888/8890 で `/api/live`・`/api/vehicles` の実通信を確認（10章 CF-01）。本番 origin/Tunnel/Worker は未変更・本番未反映 |
| P6-13 | PASS（MOD/Node/ブラウザ境界・Cloudflare 試験環境実境界） | 401/403/405、固定エラーコード、鮮度、公開範囲、秘密非漏洩、ブラウザ障害遷移を確認。試験 Worker の通常・version preview・alias URL の認証境界、origin/Tunnel のシークレット境界、実経路の障害・鮮度・公開フィルタを確認（10章 CF-02〜08）。本番 Worker/Tunnel は未変更 |
| P6-14 | PASS（実ブラウザ自動操作・実データ）/ NOT_RUN（人手目視・物理 GPU） | headless Chromium 156 で 2D/3D 切替・選択・追尾・詳細・編成/向き不明表示・地図操作を確認、詳細と編成の整合、WebGL glError 0、UI エラー 0。人手試験で発見した実座標走行の約1秒飛びを補間・描画時刻修正（11章、実ブラウザ補間成功率 62.67%→99.79%、5m超フレーム変位 622→1）し、試験 Worker に反映済み。Cloudflare 試験環境 URL と手順を用意済み。修正後の人手による目視・物理 GPU 確認は再実施待ち（[phase6-manual-test-guide.md](./phase6-manual-test-guide.md) 3章） |
| P6-15 | PASS（実ブラウザ合成障害・Node 実再起動・Cloudflare 実経路合成障害）/ NOT_RUN（実機意図障害の実ブラウザ） | 通信断/502、503、鮮度超過、遅延タイムアウト、0 本、partial、セッション変更、旧応答遅延、タブ非表示・復帰、再起動後復旧。Cloudflare 実経路でも合成 fault server で 502/503/504/503 stale と復旧、0 本/partial を確認（10章 CF-06）。実 Minecraft の意図障害は未実施 |
| P6-16 | PASS（自動 + 実ブラウザ回帰）/ NOT_RUN（物理 GPU 人手確認） | 発車標 6 件、経路探索 LIVE 候補、駅/路線詳細、SDK 200・18 exports、推定表示、地図操作、既存テスト 101/101。Cloudflare 試験環境は実座標用と推定のみ補助の両 URL を用意（[phase6-manual-test-guide.md](./phase6-manual-test-guide.md) 3章） |
| P6-17 | PASS（実データ同時刻比較・除外集計・JSON 出力）/ 参考（人手目視未実施） | 実ブラウザ `?vehicleDiag=1` で手動対応 2 行（一意な路線名ラベルの自動補助選択）・同一 capturedAt 比較 18 サンプル、除外集計 unmatched=776、JSON 出力 18 件、生データ非保存。人手による地図目視対応・真値照合は未実施、停止状態は同一ラベル対応なしのため N/A。Cloudflare 試験環境の `?vehicleDiag=1` と手順を用意（[phase6-manual-test-guide.md](./phase6-manual-test-guide.md) 5章） |
| P6-18 | PASS（参考：headless Chromium ブラウザ性能 + Node 合成 + Cloudflare 実経路実測）/ NOT_RUN（物理 GPU・長時間・本番負荷・許容判断） | 2D/3D の FPS/フレーム時間、heap、レンダラー task 比率、API 頻度/サイズ、補間クランプ 0、推定表示比較を取得（SwiftShader 制約あり）。Cloudflare 実経路で RTT・CPU・RSS・圧縮前後サイズ・Free 使用量を取得（10章 CF-09）、実座標補間のフレーム間変位・成功率を修正前後で計測（11章）。長時間稼働・本番相当負荷・物理 GPU での運用者許容判断は未実施（比較用手順と推定専用補助 URL を用意） |
| P6-19 | PASS（手順・非破壊復元確認・自動無効化経路・試験環境撤去手順）/ NOT_RUN（実変更後の実ロールバック・試験環境撤去） | v0.2.1 バックアップ・SHA-256・復元シミュレーション、8890/8888 追加設定のロールバック手順、disabled 404・旧セッション拒否を確認。試験環境の停止・撤去手順を [phase6-manual-test-guide.md](./phase6-manual-test-guide.md) 8章に整備（手動試験用に環境は維持、撤去未実施）。実機ロールバックは未実施 |

---

## 3. 総合判定・残課題

### リリース判定

- **候補ビルド可**: 満たす。V-R08/V-R09/M-R01/M-R02 の修復、Workers redirect 互換修正、M-R04 ライフサイクル確認、両リポジトリ自動回帰（rail-map 101/101・型検査、mtr-utilities 変更なし・自己テスト 17 グループ + 子 JVM 4 モード）、実機 MOD v0.3.0 単体、実 Node origin 結合、MTR 8888 ループバック直接接続、headless Chromium による実ブラウザ結合・障害・診断・性能計測、Cloudflare 試験環境での CF-01〜CF-10 実通信検証が成功。
- **実機試験合格**: 満たさない。Cloudflare 試験環境の実通信経路（P6-12・13 相当）は確認したが、未実施・保留の必須条件が残るため:
  - **P6-07**: 旧 v0.2.1 / MOD なし / 新→旧 / JourneyMap の実 Forge クライアント互換（手順整備済み・運用者実施待ち）。
  - **P6-14・P6-16**: 物理 GPU 実機での人手目視・操作・既存機能回帰確認（headless Chromium 自動試験は成功、手順整備済み）。
  - **P6-17**: 人手による同一車両対応付け・真値照合と状態別精度集計（ロジックと参考集計は成功、手順整備済み）。
  - **P6-18**: 物理 GPU・実ブラウザ人手体感、長時間稼働、本番相当負荷、運用者による性能許容判断（Cloudflare 実経路の参考実測と理論値は取得済み、headless SwiftShader の 3D 数値は本番判断に使わない）。
  - 補助条件: 実ワールドでの人手目視位置照合（P6-10）、実機意図障害の実ブラウザ確認（P6-15）、実機無効・ポート競合確認（P6-08）は未実施。
- **本番反映可**: 満たさない。試験環境の検証結果は本番 Worker・Node origin・Tunnel の変更承認を意味しない。本番は未変更であり、変更計画・バックアップ・ロールバック・運用者承認が未取得。main マージ・タグ・正式リリースは未実施。

### 新規発見事項

1. **契約不一致（修正済み・重大度: 高〜中）**: MOD 本番シリアライザーは時刻表なしで `deviationMillis: null` / `realTimeSchedule: null` を出力するが、rail-map の Node/ブラウザ検証が null を拒否し、実機では該当車両を含む snapshot 全体が拒否される可能性があった。修正・回帰テスト追加済み。
2. **公開判定の境界（修正済み・重大度: 中〜高）**: 修正前はメタデータ TTL 経過中/更新中に開始済みの車両取得が 200 で完了し得た。また `all` キャッシュが `public` に流用され得た。V-R08 修正で fail-closed 化・キャッシュ分離済み。
3. **診断オーバーレイ（修正済み・重大度: 中）**: 修正前は失効・401・disabled・タブ復帰で旧診断ゴースト/比較線/候補が残り得た。V-R09 修正で現在値のみ表示・復旧時再評価に変更済み。
4. **診断パネルと上部ボタンの重なり（修正済み・軽微）**: 1440×900 で `?vehicleDiag=1` パネル（`top: 64px`）が折り返し 2 行の上部バー下端と重なり、3D 切替ボタン付近のクリックを遮っていた。`top` / `max-height` を `var(--topbar-h)` 基準へ変更し、実ブラウザで通常クリックによる 3D 切替を再確認（実行コード SHA `6ab2d41a2a647636e408414d9a77de0d1af07a3c`）。
5. **ブラウザ性能の計測制約（未解決・制約）**: headless Chromium + SwiftShader では 3D が 2D より大幅に低 FPS（実座標 14.7fps 通常 / 7.2fps 追尾、推定 15.5/13.9fps、2D は約 60fps）となった。ソフトウェア描画の参考値であり、物理 GPU 実機で再計測し運用者と許容値を決める必要がある。3D 追尾時の CPU task 比率が 100% を超える値は CDP 指標の集計定義によるため、単純な単一スレッド CPU% と解釈しない。
6. **実機未確認（残課題・重大度: リリース判定ブロッカー）**: 旧 Forge/MTR クライアント互換、物理 GPU での実ブラウザ人手操作・性能・長時間安定性、人手位置精度、本番相当負荷・許容判断。Cloudflare 試験環境の実通信経路（実 Tunnel/Worker 相当）は 10章で確認済みだが、本番反映は未承認。
7. **Workers 互換不具合（修正済み・重大度: 中〜高）**: Worker の `/api/vehicles` が `redirect: 'error'` で上流 fetch していたため、`compatibility_date = "2026-01-01"` の Cloudflare Workers ではリクエスト送信前に `TypeError` となり、正常な origin でも 502 `VEHICLES_UPSTREAM_ERROR` になっていた。`redirect: 'manual'` に変更し、3xx 応答を明示的にキャンセルして 502 `VEHICLES_UPSTREAM_REDIRECT` を返すよう修正（`c70c5fb`）。回帰テスト追加。試験 Worker は修正後コードでデプロイし、本番 Worker は未再デプロイ。
8. **Free 枠・既存契約の確認事項（要確認）**: Workers はアカウント `standard` / Teams Free Base（price 0）で Free 枠内。一方、アカウントには 2026-12-12 作成の既存 R2 Paid サブスクリプション（price 0 の pay-as-you-go）が元から存在し、今回の作業で契約・課金変更や R2 書き込みは行っていない。R2 は無料枠内（Storage 10GB、Class A 1M/月、Class B 10M/月）だが、運用者が必要に応じて契約状態を確認する項目として記録する。
9. **実座標走行の約1秒飛び（修正済み・重大度: 高）**: 1Hz スナップショットで列車が車体アンカー間隔（実測 13.5〜18.1m）以上移動すると、直接対応と反転対応の誤差距離がほぼ同値になり、微小な曲線差で反転対応が誤選択されていた。軸が反転して `sharp_turn` が誤発火し、編成全体が最新スナップショットへスナップしていた（修正前の実ブラウザ補間成功率 62.67%、5m超フレーム変位 622 件、最大 93.9m）。また、受信ごとの描画時刻が ageHeader/RTT の変動で微小に非単調になる問題と、スナップ先が選択区間の次世代ではなく未来の最新スナップショットになっていた問題も合わせて修正（11章、コード `ae306b6`）。修正後は補間成功率 99.79%、`sharp_turn` 0、描画時刻後退 0、5m超フレーム変位 1 件（最大 6.1m、主に新規出現・路線変更）。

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
| Worker/Tunnel 実通信・RTT・エラー率 | 試験環境 実経路で成功。CF-01〜10、Workers 使用量 122 requests/0 invocation errors、Workers CPU P50 1.439ms / P90 2.573ms（tail 個別 0〜2ms） | 実測（Cloudflare 試験環境・2026-12-16） |
| Cloudflare 試験 `/api/vehicles` RTT・サイズ | 通常時 min 91.0ms / median 98.9ms（別バッチ median 95.2ms、冷初回 686.7ms）/ p95・max 198.6ms（別バッチ p95 686.7ms は冷初回込み）。無圧縮 65,447〜66,687 bytes、Brotli 13,337 bytes（約20.0%） | 実測（クライアント壁時計、Cloudflare 経由） |
| Cloudflare 試験 `/api/live` | 36,250〜36,521 bytes、Brotli 7,465 bytes（約20.6%）；routes/timings 47、serverTime 一致、到着補正 47路線中7路線（trip 7件）変化を確認 | 実測（Cloudflare 試験環境） |
| Cloudflare 試験 Node origin リソース | 約7秒・8リクエストで CPU 約142ms（1コア約2.0%）、RSS 76.3→85.2MB、HWM 85.8MB、cgroup MemoryCurrent 21.8→29.1MB、MemoryPeak 32.8MB；Tunnel RSS 約44.6MB | 実測（補助計測・本番容量ではない） |
| Cloudflare 試験 静的アセット圧縮 | root HTML 22,339→7,194B（32.2%）、app.js 231,423→61,619B（26.6%）、manifest.json 7,171→2,233B（31.1%）、タイル 69,174B（JXL） | 実測（Brotli、`run_worker_first` の Worker request 対象） |
| Cloudflare 実経路 実ブラウザ補間（修正前→後） | 編成単位補間成功率 62.67%→99.79%、skip理由: 修正前 sharp_turn 33,813 / missing_vehicle 170 / route_change 153、修正後 sharp_turn 0 / missing_vehicle 138 / route_change 67（20秒・headless Chromium 156・1Hz）。フレーム間変位 p99 1.142→0.928m、>5m 622→1 件、最大 93.925→6.123m。描画時刻後退 3→0、最大ステップ誤差 25.2→4.2ms | 実測（Cloudflare 試験環境・修正前後比較） |
| 実データ段階比較（MOD/Node/Worker/ブラウザ） | MOD raw 4Hz capturedAt 間隔 median 250ms（245〜255ms）・sequence 欠番 0。Node public 20 unique snaps（約500ms間隔）で修正前 sharp_turn 159/1,494 pairs（10.6%）、修正後 0/1,141 pair（new_vehicle 6 のみ）。Worker→ブラウザ 20 snaps/20s（median 1,000ms、age median 180ms、RTT median 83.5ms）、source は全フレーム `vehicle`（切替 0）、履歴 3 世代・reset 0 | 実測（短時間・参考値） |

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

---

## 10. Cloudflare 試験環境構築・実通信試験（2026-12-16 16:15〜16:45 JST）

### 10.1 方針・構成・実行コード

- **分離方針**: 既存ドメイン `liquidcatmofu.dev` の本番 DNS は変更せず、既存の本番 `rail-map-live.service`（127.0.0.1:8789）・`rail-map-tunnel.service`・本番 Worker `rail-map`・本番 custom domain・R2 には一切変更を加えていません。Cloudflare OAuth トークンに DNS 書き込み権限がなく（`/zones/:id/dns_records` は 403）、権限追加も行っていないため、試験用 DNS レコード・named Tunnel は作成せず、**Cloudflare の一時 quick Tunnel と Workers Free の `workers.dev` URL** で実通信経路を構成しました。quick Tunnel は試験用 Node origin のみを中継し、既存 origin・本番 Tunnel には接続しません。
- **実行コード SHA**: `c70c5fb21a42a173832cb7e6a9529c6827ce6677`（`feature/vehicle-live-api`。基準 HEAD `2f7ca9565246c6f599108a66f1087e70b9cbdf5a` に Workers redirect 修正を追加。文書更新は別コミット）。mtr-utilities は変更なし（`1d4631d7f3c58a6e8c683ce464dd8543ede90023` のまま）。
- **構成図（秘密値なし）**:

```text
ブラウザ（実座標 / 推定のみ補助 / ?vehicleDiag=1）
  │ HTTPS, test-only password auth (Cookie, 1h)
  ▼
Cloudflare Workers Free
  ├─ rail-map-staging (version 8ac4a7a8-4e36-4fa4-8ba9-519a5b4bbfe8)
  │    AUTH_MODE=password, R2 rail-map-tiles read-only, run_worker_first=true
  │    LIVE_UPSTREAM_URL       = <quick-tunnel>/api/live
  │    LIVE_VEHICLES_UPSTREAM_URL = <quick-tunnel>/api/vehicles
  │    LIVE_UPSTREAM_SECRET    = test-only random secret
  │
  └─ rail-map-staging-estimate (version 363a01ae-91e9-4153-8b90-5447f82cedd9)
       /api/vehicles = 404 VEHICLES_DISABLED, /api/live = same quick tunnel
  │
  ▼ Cloudflare quick Tunnel (trycloudflare.com, test-only hostname)
cloudflared tunnel --no-autoupdate --url http://127.0.0.1:8790
  ▼ X-Live-Secret required (no/wrong secret = 403)
rail-map-staging-live.service (separate Node origin, 127.0.0.1:8790)
  ├─ MTR_API_URL=http://127.0.0.1:8888 (MTR standard API loopback)
  ├─ MTR_UTILITIES_API_URL=http://127.0.0.1:8890 (MOD External API v1 loopback)
  ├─ LIVE_VEHICLES_VISIBILITY=public (explicit MTR hidden=false allowlist)
  └─ separate ~/.config/rail-map/staging-live.env (0600), no production secret reuse
```

- **試験専用リソース一覧**:

| 種別 | 名前・場所 | 設定・備考 |
|---|---|---|
| Node origin | `rail-map-staging-live.service` / `~/.config/systemd/user/rail-map-staging-live.service` | `127.0.0.1:8790`、`LIVE_SERVER_CACHE_MS=5000`、`staging-live.env`（0600、別ランダム `LIVE_UPSTREAM_SECRET`）。本番 8789 とは別 PID・別ポート。 |
| Tunnel | quick Tunnel プロセス（systemd ユーザーサービス `rail-map-staging-tunnel.service`、wrapper `~/minecraft/phase6-20261216/cloudflare-staging/run-staging-tunnel.sh`） | `cloudflared tunnel --no-autoupdate --url http://127.0.0.1:8790`。初回検証時ホスト名は `thereafter-eligibility-mostly-deaf.trycloudflare.com`、Tunnel 復旧後（10.6）は `animation-argued-compliant-unto.trycloudflare.com`（現在の URL は `tunnel-url.txt`）。DNS レコード・named Tunnel は未作成。再起動すると URL が変わるため `update-staging-workers.sh` で両 Worker を再デプロイ（手順は手動試験案内）。 |
| 実座標用 Worker | `rail-map-staging`（`https://rail-map-staging.liquidcatmofu.workers.dev`） | `worker/wrangler.staging.toml` を新規追加（追跡ファイルに URL/秘密なし）。`AUTH_MODE=password`、専用ランダム `MAP_PASSWORD`/`SESSION_SECRET`/`LIVE_UPSTREAM_SECRET`。`preview_urls=false`（version/alias URL は有効化して認証境界検証後に無効化、最終 404）。R2 `rail-map-tiles` は参照のみ（コードに put/delete なし）。CF 検証時 version `8ac4a7a8-4e36-4fa4-8ba9-519a5b4bbfe8`、Tunnel 復旧後 version `dbe05fde-5d4f-4c23-b036-5ff117a0d6e8`。 |
| 推定のみ補助 Worker | `rail-map-staging-estimate`（`https://rail-map-staging-estimate.liquidcatmofu.workers.dev`） | P6-18 の同一条件比較用。同一設定・同一試験用認証、`LIVE_VEHICLES_UPSTREAM_URL` なし（認証後 `/api/vehicles` は 404 `VEHICLES_DISABLED`）、`/api/live` は同じ quick Tunnel。CF 検証時 version `363a01ae-91e9-4153-8b90-5447f82cedd9`、Tunnel 復旧後 version `732dade7-ca33-46fb-9d84-81ee88aa016b`。デプロイ直後の伝播過渡で unauth `/api/vehicles` が Cloudflare 1042 を返したが、伝播後は未認証 401・root/app.js 302 を再確認（認証バイパスなし）。 |
| 試験用認証情報 | `~/minecraft/phase6-20261216/cloudflare-staging/operator-manual-test-credentials.txt`（0600） | URL と試験専用パスワードのみ。session secret・上流 token は含めない。報告・チャット・Git へ値は記載しない。 |
| 検証結果・ローカル成果物 | `~/minecraft/phase6-20261216/cloudflare-staging/` | `cf-final-results.json`、`cf-metrics-supplement.json`、`cf-usage-final.json`、`auth-boundary-test.json`、`estimate-worker-check.json`、`cf-worker-tail-summary.jsonl` ほか（秘密値・生データなし、ローカルのみ）。 |

- **設定差分（秘密値を除く）**: `worker/wrangler.staging.toml` を追加（`name = "rail-map-staging"`、`main = "src/index.ts"`、`compatibility_date = "2026-01-01"`、`preview_urls = false`、`[assets] directory = "./public", binding = "ASSETS", run_worker_first = true`、R2 `MAP_BUCKET = rail-map-tiles`、vars `AUTH_MODE=password`, `SESSION_TTL_SECONDS=3600`, `TILE_CACHE_SECONDS=3600`, `LIVE_CACHE_SECONDS=10`）。`LIVE_UPSTREAM_URL`・`LIVE_VEHICLES_UPSTREAM_URL` は quick Tunnel の `/api/live`・`/api/vehicles`、秘密は `--secrets-file` で投入。本番 `worker/wrangler.toml`・gitignore 済み `worker/wrangler.local.toml`・本番 systemd unit・`live.env`・本番 Tunnel・本番 DNS・R2 は変更していません。
- **試験環境の起動・停止・撤去・手動試験手順**: [phase6-manual-test-guide.md](./phase6-manual-test-guide.md) に記載（認証値は同ガイドのローカルファイル参照のみ）。
- **Free 利用条件の確認**: アカウントは `standard` / `Teams Free Base`（price 0）、Workers Free 100,000 requests/日を本番と共有。既存 R2 Paid サブスクリプション（2026-12-12 作成、price 0 pay-as-you-go）は元から存在し、今回変更なし。R2 は参照のみ。試験前に本番含む 24 時間使用量と R2 オブジェクト数（`rail-map-tiles` 4,281 / 115MB、`rail-map-sites` 69 / 27.8MB）を記録し、自動試験は追加 5,000 requests 以下を上限として実施しました。

### 10.2 発見・修正した不具合（Workers redirect 互換）

- 試験 Worker 初回デプロイ後の `/api/vehicles` が 502 `VEHICLES_UPSTREAM_ERROR` となりましたが、同じ試験 Node origin への直接リクエストは 200、quick Tunnel 経由の認証付きリクエストも 200 でした。
- 原因は `worker/src/index.ts` の `/api/vehicles` 上流 fetch が `redirect: 'error'` を指定していたことです。Cloudflare Workers は `compatibility_date` が 2026-12-22 より前だと `redirect: 'error'` をリクエスト送信前に拒否して `TypeError` になるため（公式 Request docs で確認）、正常応答でも 502 になっていました。
- 修正: `redirect: 'manual'` に変更し、`upRes.redirected` または 3xx 応答を明示的に本文キャンセルして 502 `VEHICLES_UPSTREAM_REDIRECT` にする処理を追加（既存の上流リダイレクト拒否契約は維持）。`test/vehicle-worker.test.mjs` に 302 応答で `VEHICLES_UPSTREAM_REDIRECT` を返し `Location` を転送しない回帰テストを追加しました（テスト 100→101 件）。
- 修正をコミット `c70c5fb` とし、試験 Worker を修正後コードで再デプロイして CF 試験を実施しました。**本番 Worker `rail-map` は再デプロイしていません**（本番の既存デプロイは 2026-12-15 のまま）。

### 10.3 CF-01〜CF-10 実通信試験結果

試験方法: 実 MOD/MTR への負荷・障害・再起動は行わず、異常系は試験 Node origin を一時停止して同じ 8790 ポートに置いた合成 fault server（実 Minecraft 不使用の合成データ・固定エラー）で再現しました。すべての確認で秘密値を結果へ保存せず、非公開路線 ID・名称の漏洩走査も行っています。数値は 2026-12-16 16:36〜16:41 JST の実測です。

| ID | 判定 | 実施内容・実測結果 |
|---|---|---|
| CF-01 | PASS | 試験 Worker 設定の upstream は quick Tunnel の `/api/live`・`/api/vehicles`、origin は `127.0.0.1:8790`（本番 8789 ではない、別 PID）。試験 Node origin の環境は `LIVE_HOST=127.0.0.1`, `LIVE_PORT=8790`, `MTR_API_URL=http://127.0.0.1:8888`, `MTR_UTILITIES_API_URL=http://127.0.0.1:8890`, `LIVE_VEHICLES_VISIBILITY=public`、Worker と一致する専用シークレットあり。Worker 認証付き `/api/live` 200・`ok=true`・`source=mtr4`・47 routes、`/api/vehicles` 200 を確認。本番 Node origin は 8789 のまま `/api/live` 200、`/api/vehicles` は旧コード 404。 |
| CF-02 | PASS | 実座標用 Worker: 未認証 `/`・`/app.js` は 302→`/auth/login`、`/manifest.json`・`/api/live`・`/api/vehicles`・`/tiles/...` は 401 JSON、`/healthz` 200、誤パスワードは 200 エラー表示で Cookie なし、正パスワードは 302 `/`＋`rail_map_session`（Path=/; HttpOnly; SameSite=Lax; Max-Age=3600; Secure）発行、認証後 root 200・manifest/tile/app.js 200。**version preview URL と alias URL を一時有効化**して同一の認証境界（未認証 302/401、誤パスワード拒否、正ログイン後 API 200）を確認後に `preview_urls=false` で無効化し、最終的に両 URL とも 404 を確認。推定のみ補助 Worker も伝播後に未認証 302/401・認証後 `/api/vehicles` 404 `VEHICLES_DISABLED`・`/api/live` 200 を確認。試験 Node origin と quick Tunnel は `<secret>` なし・誤 secret ともに `/api/live`・`/api/vehicles` 403（データ非返却）。 |
| CF-03 | PASS | 実 MTR の `/api/live`（Worker 経由）: 200・`application/json; charset=utf-8`・`Cache-Control: private, no-store`、`ok=true`, `source=mtr4`, `serverTime` は同時取得の raw `/departures` `cachedResponseTime` と一致、routes/timings 47 件すべて公開 allowlist の 16 桁 hex ルート ID、`activeTrainHint` あり、players 0 は raw `/clients` 0 と一致。raw `/departures` から到着補正前を再構成して比較すると 47 路線で rel 集合が一致し、raw groups 156 → snapshot groups 161、7 路線・7 trip で deviation グループが変化しており `/map/arrivals` による到着補正が実データへ適用されていることを確認。非公開・null route の ID/名称は 0 件。 |
| CF-04 | PASS | 実 MOD の `/api/vehicles`（Worker 経由・1 秒間隔 6 サンプル）: 全件 200、Node validator とブラウザ validator が全件成功、75〜76 台、`schemaVersion=1`、`partial=false`、全 `routeId` が公開 allowlist（null/非公開/不正形式 0）、全車両 ID 文字列、sequence 単調、session 変化なし。同時期の raw MOD 直接取得は 82 台で、null route 5・hidden route 1・その他非公開 1 を含むが Worker 応答には 0。正常 0 本と partial は合成 fault server 経由の実 Cloudflare 経路でも両 validator 成功（0 台 `partial=false`、1 台 `partial=true`）を確認（実データは非 0・partial false）。 |
| CF-05 | PASS | 実経路 `/api/vehicles` は全サンプル 200・`Content-Type: application/json; charset=utf-8`・`Cache-Control: private, no-store`、`X-Vehicle-Age-Ms` は厳密な 10 進整数で 80〜287ms（全件 ≤2000ms）。合成 fault server で age 1900ms＋300ms 遅延を返すと Worker が本文を破棄して 503 `VEHICLES_STALE`。2 秒超過データを表示しないブラウザ挙動は既存自動試験・ブラウザ障害試験で確認済み。 |
| CF-06 | PASS | 実 Cloudflare 経路の障害・復旧: (1) 試験 Node origin プロセス停止→Worker 502 `VEHICLES_UPSTREAM_ERROR`（本番 origin へは迂回しない）、(2) 合成 fault server 503→503 `VEHICLES_UPSTREAM_HTTP_ERROR`、(3) 2500ms 遅延→約 2035ms で 504 `VEHICLES_TIMEOUT`、(4) age 1900ms＋遅延→503 `VEHICLES_STALE`、(5) fault server 停止後に実 origin を再起動し 200 復旧（77 台、両 validator 成功、age 364ms）。合成 0 本・partial 中継も成功。セッション変更・旧セッション遅延破棄・再起動後復旧は既存実ブラウザ合成障害試験（9.3）と実機停止/起動試験（7.2）で確認済み。本工程では実 Minecraft への障害・負荷・再起動は行っていません。 |
| CF-07 | PASS | 実データ 6 サンプルで全 `routeId` が `hidden===false` の MTR 公開 allowlist に一致し、null route・hidden・unknown 0。raw MOD 82 台には non-public 車両が含まれるが、Worker 応答・ヘッダーに非公開 route ID/名称は 0。公開判定不能時の fail-closed（TTL 期限切れ・メタデータ更新失敗・旧 in-flight 破棄）は既存 V-R08 自動試験と 7.2 の一時プロキシ実証で確認済み（本番 R2/Node には注入していない）。 |
| CF-08 | PASS | 全応答（未認証・認証・静的・API・エラー・fault server 応答）で MOD token、staging/worker/prod upstream secret、試験パスワード、session secret の出現 0、非公開 route ID/名称 0。fault server がエラー本文・任意ヘッダー・Set-Cookie にマーカーを入れた場合も Worker は固定 502 `VEHICLES_UPSTREAM_ERROR` のみ返しマーカーを転送せず、成功応答でも上流の秘密/任意ヘッダー/Set-Cookie を転送しないことを確認。quick Tunnel ログ、deploy ログ、fault server ログ、staging origin journal の秘密走査も 0。 |
| CF-09 | PASS | 後述 10.4 の実測を記録。Workers 使用量は試験全体で 122 requests / 0 invocation errors（新規試験 Worker 2 つを含む analytics の新規スクリプト枠。うち実座標用は 07:39Z 時点で 106 requests、推定補助追加後合計 122）。クライアント側カウンタ: 最終自動試験 34 Worker requests（＋Tunnel 4）・補助計測 8 Worker requests、および準備・認証境界・伝播確認等を含む全試験分が上記 Cloudflare 実測に含まれる。初期上限 5,000 requests に対し 122 と大幅に少なく、0 errors。 |
| CF-10 | PASS（運用者認証での本番画面再ログインは未実施） | 本番 `rail-map-live.service` PID 603498（8789）継続、本番 Node `/api/live` 200 `ok=true` `source=mtr4` 47 routes・`/api/vehicles` 旧コード 404。本番 Worker custom domain `railmap.mc.liquidcatmofu.dev` は `/healthz` 200、`/` 302→`/auth/login`、`/api/live` 401。本番 Worker 設定は `AUTH_MODE=discord`・`LIVE_VEHICLES_UPSTREAM_URL` なし・custom domain は `railmap.mc.liquidcatmofu.dev → rail-map` のみ、本番デプロイは 2026-12-15 のまま新規デプロイなし。本番設定ファイル 5 件のハッシュ不変、R2 オブジェクト数・サイズ（4,281/115MB, 69/27.8MB）不変、本番 `rail-map-live.service`・`rail-map-tunnel.service` は未変更。本番 Tunnel 設定・DNS は変更しておらず、試験用 DNS/カスタムドメインは未作成。本番の認証済み地図画面は運用者ログインなしでは再確認していないが、Worker デプロイ・設定・R2 資産は不変。 |

### 10.4 CF-09 実測詳細（Cloudflare 実経路）

- **Workers 使用量**（Cloudflare GraphQL `workersInvocationsAdaptive`、2026-12-16 07:41:28 UTC 時点、直近 24 時間）:
  - 本番 `rail-map`: requests 4,299 / errors 0 / subrequests 547、cpuTime P50 854µs・P90 1,993µs（基準 07:18:34 UTC は 4,297 requests。CF-10 の本番確認 3 リクエスト等を含む増加分）。
  - 新規試験 Worker 群（analytics 上は `__unknown__` 枠、tail で `rail-map-staging` を確認）: requests 122 / errors 0 / subrequests 45、cpuTime P50 1,439µs・P90 2,573µs。
  - アカウント当日の Workers Free 枠 100,000 requests/日に対し合計約 4,421 requests（24 時間枠）で余裕あり。Client 側カウンタとサーバ側 analytics の差は準備・認証・伝播確認等の試験リクエストによるもので、上限 5,000 を大きく下回る。試験終了後、自動ポーリング・tail・fault server は停止済み（現在は手動確認用の試験 origin/Tunnel/Worker のみ稼働、ブラウザポーリングなし）。
- **Worker CPU・wall time（`wrangler tail` の安全抽出）**: 最終 Version `8ac4a7a8...` に対する補助計測で、認証 login POST cpuTime 1ms/wall 1ms、`/api/vehicles` 0〜2ms/wall 43〜630ms（初回 630ms、通常 43〜56ms）、`/api/live` cpuTime 1ms/wall 400ms。全件 outcome ok・exceptions 0・logs 0。Free の CPU 10ms/invocation 内。
- **RTT・鮮度・サイズ**:
  - 実経路 `/api/vehicles` 6 サンプル（1 秒間隔）: クライアント壁時計 min 91.0ms / median 98.9ms / p95・max 198.6ms、age 80〜287ms。補助バッチ 6 サンプル（1 秒間隔、再起動後初回含む）: 初回 686.7ms（キャッシュ更新・暖機）、以降 91.2〜103.0ms、median 95.2ms、age 59〜747ms。両バッチとも Node/ブラウザ validator 全件成功。
  - 応答サイズ: `/api/vehicles` 無圧縮 65,447〜66,687 bytes（補助バッチ中央値 66,186B）、Brotli 13,337 bytes（20.0%）。`/api/live` 無圧縮 36,250 bytes（補助バッチ 36,295B）、Brotli 7,465 bytes（20.6%）。静的: root HTML 22,339→7,194B（Brotli 32.2%）、`app.js` 231,423→61,619B（26.6%）、`manifest.json` 7,171→2,233B（31.1%）、タイル例 JXL 69,174B。`run_worker_first=true` のためこれら静的取得も Worker request 数に計上される（認証回避のため変更しない）。
- **Node origin CPU/RSS（補助計測、再起動後 PID 857952、約 7 秒・login 含む 8 Worker リクエスト）**:
  - `/proc` CPU ticks 17→31（100Hz 換算 140ms）、systemd cgroup `CPUUsageNSec` 増分 142.4ms、1 コアあたり約 2.04%。wall は上流待ちが主体。
  - `/proc` VmRSS 76,280→85,244 kB、VmHWM 85,780 kB。systemd cgroup MemoryCurrent 21.8→29.1MB、MemoryPeak 32.8MB（RSS と cgroup 集計の差は共有ライブラリ等を含むため区別して記録）。Tunnel プロセスは RSS 44,640→44,696 kB、CPU ticks +4/約7秒。
  - これらは単一利用者・短時間の参考値であり、本番容量・長時間安定性の保証ではない。
- **クラウド側利用量・制約**: Cloudflare Free の Workers は 100,000 requests/日・CPU 10ms/呼び出し・メモリ 128MB。Tunnel 利用条件、R2 無料枠、静的アセットと `run_worker_first` の課金ルールを公式資料で再確認（[pricing](https://developers.cloudflare.com/workers/platform/pricing/)、[limits](https://developers.cloudflare.com/workers/platform/limits/)、[static assets](https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/)、[R2 pricing](https://developers.cloudflare.com/r2/pricing/)）。Phase 7 向けの停止時抑制・SSE/WebSocket 比較は [phase7-transport-efficiency-design.md](./phase7-transport-efficiency-design.md) に整理（未実装・未採用）。

### 10.5 手動試験環境・終了処理・変更なし確認

- 運用者向け手動試験案内は [phase6-manual-test-guide.md](./phase6-manual-test-guide.md)（URL・認証方法・P6-14/16/18/17・P6-07・P6-18 参考値・起動停止撤去手順、認証値はローカル 0600 ファイル参照のみ）。認証値は本書・チャット・Git へ記載していません。
- 終了処理: 一時 fault server、tail、追加ポーリング・ブラウザ自動化・合成障害用プロセスは停止済み。試験 Node origin `rail-map-staging-live.service`（127.0.0.1:8790）、quick Tunnel、試験 Worker 2 つは運用者手動確認用に稼働を維持しています（不要になったら手動試験案内 8 章で停止・撤去）。本番 `rail-map-live.service` 8789・本番 Tunnel・本番 Worker は不変・稼働継続。
- Minecraft/mcww: 本工程中は意図的な負荷・障害・再起動・プレイヤー切断を行わず、`mcww -s rail status` は runtime running / minecraft running / online 0 / autostop enabled・idle_in_progress のまま（自動停止 timer 未変更）。v0.3.0、External API、8888/8890 ループバック公開、トークンファイル、Quadlet、バックアップは不変。
- 回帰試験: `npm test` **101/101 pass**（redirect 回帰追加）、`npm run typecheck` 成功。mtr-utilities はコード変更なしのため再ビルド・自己テストは省略（前回 17 グループ + 子 JVM 4 モード PASS のまま）。
- 総合判定は 2.1・3 のとおり。Cloudflare 試験環境の CF 実通信は成功したが、物理 GPU・人手操作、P6-07/P6-14/P6-16/P6-17/P6-18 の必須確認、長時間・本番相当負荷、本番反映承認は未完了であり、実機試験全面合格・本番反映可とはしません。

### 10.6 試験 Tunnel 復旧・systemd ユーザーサービス管理（2026-12-16 17:09〜17:11 JST）

- 手動試験開始時、`rail-map-staging-live.service` は active・`127.0.0.1:8790/healthz` 200 でしたが、試験用 quick Tunnel プロセス（旧 PID 853701）は既に終了しており、旧 URL `thereafter-eligibility-mostly-deaf.trycloudflare.com` は DNS NXDOMAIN（Cloudflare DoH Status 3）で `curl (6) Could not resolve host` となっていました。旧 `tunnel.log` には 2026-12-16 16:47:26 JST に SIGTERM で graceful shutdown した記録があり、シェル起動のバックグラウンドプロセスがセッション終了後に停止したことが原因と判断しました。
- 対策: 試験専用 systemd ユーザーサービス **`rail-map-staging-tunnel.service`** を新規作成して `enable --now` しました。サービスは wrapper `~/minecraft/phase6-20261216/cloudflare-staging/run-staging-tunnel.sh` を実行し、quick Tunnel のログを `tunnel.log` に保存し、起動時に新しい URL を `tunnel-url.txt` へ書き込みます。シェルセッション終了後も systemd 管理下で維持されます。quick Tunnel は再起動ごとに URL が変わるため、意図的に `Restart=no` とし、異常終了時は `systemctl --user start rail-map-staging-tunnel.service` の後に `update-staging-workers.sh` で両 Worker を更新する運用にしています（手動試験案内 8.2）。
- 再起動後: 新しい URL `https://animation-argued-compliant-unto.trycloudflare.com` を発行し、DoH 解決成功、Tunnel `/healthz` 200、秘密なし `/api/vehicles` 403 を確認しました。両 Worker を新しい URL で再デプロイしました（`rail-map-staging` version `dbe05fde-5d4f-4c23-b036-5ff117a0d6e8`、`rail-map-staging-estimate` version `732dade7-ca33-46fb-9d84-81ee88aa016b`）。推定専用 Worker には `LIVE_VEHICLES_UPSTREAM_URL` を設定していません。
- 修復後の動作確認（`tunnel-recovery-check.json`、秘密値なし）:
  - `rail-map-staging`: 未認証 `/api/vehicles`・`/api/live` 401、`/` 302→`/auth/login`、ログイン後 `/api/vehicles` 200・`application/json; charset=utf-8`・`private, no-store`・age 423ms・68 台・`partial=false`、`/api/live` 200・`ok=true`・`source=mtr4`・47 routes。
  - `rail-map-staging-estimate`: 未認証 `/api/vehicles` 401、ログイン後 `/api/vehicles` 404 `{"ok":false,"error":"VEHICLES_DISABLED"}`、`/api/live` 200・`ok=true`・47 routes。
  - Cloudflare API の設定読み取りで、main は `LIVE_UPSTREAM_URL` と `LIVE_VEHICLES_UPSTREAM_URL` が新 URL、estimate は `LIVE_UPSTREAM_URL` のみ新 URL であることを確認しました。本番環境・Minecraft は変更していません（`mcww` は runtime running、online 1、autostop enabled のまま）。
- 手動試験案内 8章を systemd 管理・URL 変更時ヘルパー（`update-staging-workers.sh`）・停止撤去手順に合わせて更新しました。

---

## 11. 実座標走行の約1秒飛び（補間スキップ）調査・修正（2026-12-16 17:15〜17:45 JST）

### 11.1 症状と調査結果（原因）

人手試験で、実座標方式の走行時に約1秒周期で列車位置が飛び、ときどき滑らかに移動する事象（2D/3D 共通、地図描画は正常）が確認されました。調査対象ごとの結果は次のとおりです。

- **原因（アンカー対応の誤反転 → `sharp_turn` 誤発火）**: `resolveCarInterpolation` は前後スナップショットの車両アンカー（bogie 位置）対応を、直接対応 `directError = |pa1-na1| + |pa2-na2|` と反転対応 `swappedError = |pa1-na2| + |pa2-na1|` の単純比較で `swappedError < directError - 1e-6` のときに反転と判定していました。列車が 1 スナップショット間にアンカー間隔（実測 13.5〜18.1m）以上移動すると、直線では `directError == swappedError` となり、微小な曲線・浮動小数点差で反転が誤選択されます。反転すると車両軸方向がほぼ逆転（内積 -0.94〜-1）し、`maxTurnCos=0.2` の `sharp_turn` が誤発火します。その後、編成単位で「1両でも snap なら全車を最新スナップショットへ snap」する処理により、**走行中の編成全体が約1秒ごとに最新位置へ飛ぶ**状態でした。速度が約49km/h 未満（1秒移動 < アンカー間隔）の列車では直接対応が選ばれ滑らかに動くため、「ときどき正常に滑る」症状になっていました。
- **速度・距離判定**: `speedKmh / 3.6` で m/s に変換しており単位は正しく、`allowedMove = max(10, maxSpeedMps * dtSec * 1.5 + 10)` も通常走行では十分な余裕がありました（実測 4Hz/1Hz の `move/allowed` 最大 0.58）。`discontinuity` の誤発火は確認されませんでした。
- **実データ比較（MOD → Node → Worker → ブラウザ）**:
  - **MOD 生 API（4Hz 直接取得、40 サンプル・約9.75秒）**: `capturedAt` 間隔 median 250ms（min 245 / p95 252 / max 255ms）、`sequence` 欠番 0、90 台。4Hz でも高速度車両では同じ誤反転が起こり得て、修正前ロジックで 62/3,510 車両ペア（1.8%）が `sharp_turn`。
  - **Node public origin（同時間帯、unique snapshot 20・約500ms 間隔）**: 78〜79 台。修正前ロジックで 159/1,494 車両ペア（10.6%）が `sharp_turn`。修正後ロジック（15秒・1Hz 取得、1,141 車両ペア）では **snapped 0、interpolated 1,141、new_vehicle 6** でした。
  - **Worker → 実ブラウザ（20 秒・1Hz）**: 20 スナップショット（`capturedAt` 間隔 median 1,000ms / p95 1,259ms）、age header median 180ms、RTT median 83.5ms、HTTP 200 のみ。1Hz 取得周期・2 秒鮮度上限は変更していません。
- **修正前の編成単位スキップ率（実ブラウザ 20 秒・headless Chromium 156・1440×900、Cloudflare 実経路）**: 車両フレーム 91,436 のうち **補間成功 57,300（62.67%）、スキップ 34,136（37.33%）**。理由別: `sharp_turn` 33,813（36.98%）、`missing_vehicle` 170、`route_change` 153。`consist_change`・`discontinuity`・`session_change` は 0。49 台で計 622 件のフレーム間変位 >5m（最大 93.925m、>2m 627 件、>20m 405 件）が発生し、到着フレームの p95 41.078m / 最大 93.925m でした。フレーム時間は median 16.7ms で描画ループ自体は正常でした。
- **スナップショット受信前後の描画時刻（項目5）**: 修正前は `getEstimatedUpstreamTimeMs` が `latest.capturedAt + (ageHeader + RTT) + elapsed` を直接使用していたため、受信ごとの ageHeader/RTT 変動が描画時刻の前後ジャンプになり得ました。実測 20 秒では後退 3 回（最大 7.6ms）、最大ステップ誤差 25.2ms。通信遅延を変動させた回帰テストではさらに大きな段差が生じるため、鮮度判定と分離した連続描画時計へ修正しました。
- **区間外クランプ・履歴不足・取得間隔（項目6）**: 修正前ブラウザは履歴 3 世代を常に保持（min=max=3、single_generation 0、reset 0）、新規クランプ 0、`capturedAt` 間隔 865〜1,251ms で取得ギャップによる履歴リセットなし。取得周期は 1Hz のままで問題ありませんでした。
- **実座標・推定の意図しない切替（項目8）**: 修正前後の実ブラウザ計測とも 1,201/1,201 フレームが `vehicle`（実座標）で、source 遷移 0、リセット 0、UI エラー 0。推定への切替は発生していませんでした。

### 11.2 修正内容（コード `ae306b6`）

1. **アンカー対応の曖昧時タイブレーク**: `resolveCarInterpolation` で、誤差距離の差が十分大きければ従来どおり小さい方（反転含む）を採用し、ほぼ同値（相対 5% 以内）の場合は「前回の車両軸方向との内積が大きい対応」を優先するようにしました。高速直進（直接対応で内積 +1、反転で −1）では直接対応を維持し、アンカーラベルが実際に入れ替わった場合（反転対応で内積 +1）は反転を維持します。真の急旋回（約90°）は引き続き `sharp_turn` で編成ごと snap します。高速度で反転したラベル、瞬間移動、編成変更、セッション変更の安全処理は維持しています。
2. **スナップ先を「選択区間の次世代」に統一**: `interpolateDisplayVehicles` で、スナップが必要な場合（`route_change`・`discontinuity`・`sharp_turn` 等）に未来の最新スナップショット（`latestVehicle`）ではなく、描画時刻が属する選択区間の `pairNext`（`nextVehicle`）の生位置へスナップするよう変更しました（routeId が最新と一致する場合のみ。異なる場合は安全側で最新 raw を使用）。新規出現車両も、選択区間の次世代に存在すればその raw 位置を保持し、補間開始時に後方へ飛ばないようにしました。これによりスナップ時も描画時刻との整合を保ち、旧路線・旧セッションの混在を防止します。
3. **鮮度と分離した単調・連続描画時計**: `VehicleSyncState` に `_renderClock` を追加し、スナップショット受信時は新しい `capturedAt + baseAge` との誤差を即時ジャンプさせず、フレームごとに経過時間の最大 25%（`renderClockCorrectionRate`）で滑らかに補正するようにしました。描画時刻は後退しません。セッション変更・履歴リセット時は初期化します。**鮮度判定（`ageHeader + RTT <= 2000ms`、古いスナップショット拒否、2 秒超過で推定へ）は従来の保守的な値をそのまま維持**し、緩和していません。取得周期 1Hz も変更していません。
4. **回帰テスト追加**:
   - 高速直進のほぼ同値ケース（曲線微小差で `swappedError` がわずかに小さい）で反転せず `interpolated` になること、高速でラベル反転した場合は `interpolated_flipped` になること、真の 90° 旋回は `sharp_turn` で snap することを検証。
   - 通信遅延（age/RTT）が変動する 5 スナップショット・312 連続フレームの回帰試験で、描画時刻後退 0、最大ステップ誤差 <10ms、フレーム間車両変位 <0.7m、鮮度計算は従来どおりであることを検証。
   - 既存の瞬間移動 `discontinuity`、新規・消滅・partial、route_change、セッション変更・古い応答破棄、鮮度・認証・公開範囲テストを維持。`npm test` **103/103 pass**、`npm run typecheck` 成功。

### 11.3 修正後の実ブラウザ比較結果

同一の Cloudflare 試験環境（`rail-map-staging`・実 MOD/MTR データ）で、修正前バージョンと修正後バージョンを同じ headless Chromium 156・1440×900・20 秒・1Hz で計測しました（秘密値・生座標・実車両 ID は保存せず集計のみ）。修正前は旧 Worker version `dbe05fde-5d4f-4c23-b036-5ff117a0d6e8`、修正後は `6947bd09-29b0-4156-99df-b9680426254e` です。

| 指標（20秒・実ブラウザ） | 修正前 | 修正後 |
|---|---:|---:|
| 車両フレームサンプル | 91,436 | 98,480 |
| 編成単位 補間成功率 | 62.67% | **99.79%** |
| 編成単位 スキップ率 | 37.33% | **0.21%** |
| skip理由 `sharp_turn` | 33,813 | **0** |
| skip理由 `missing_vehicle` | 170 | 138 |
| skip理由 `route_change` | 153 | 67 |
| フレーム間変位 median / p95 / p99 | 0 / 0.576 / 1.142m | 0.271 / 0.760 / 0.928m |
| フレーム間変位 最大 | 93.925m | 6.123m |
| >2m / >5m / >10m / >20m フレーム | 627 / 622 / 603 / 405 | 19 / 1 / 0 / 0 |
| 到着フレーム変位 p95 / 最大 | 41.078 / 93.925m | 1.036 / 6.123m |
| 描画時刻の後退回数 / 最大後退 | 3 / 7.6ms | **0 / 0ms** |
| 描画時刻ステップ誤差 最大 | 25.2ms | **4.2ms** |
| source 遷移（実座標→推定等） | 0 | 0 |
| 履歴世代数 min / max・reset | 3 / 3・0 | 3 / 3・0 |
| API 応答（20秒） | 200 のみ・UIエラー 0 | 200 のみ・UIエラー 0 |

- 追加の 10 秒詳細計測（修正後）では補間成功率 99.83%、フレーム間変位最大 1.451m、>2m フレーム 0、jump 0、描画時刻後退 0 でした。20 秒計測の残る 0.21% は新規出現（`missing_vehicle`）と路線変更（`route_change`）で、通常走行の `sharp_turn` は 0 になりました。真の瞬間移動・折返し・編成変更・セッション変更の安全側スナップは維持しています。
- 検証結果ローカル保存（秘密・生座標なし）: `~/minecraft/phase6-20261216/results/interp-browser-before.json`、`interp-browser-after.json`、`~/minecraft/phase6-20261216/cloudflare-staging/interp-fix-worker-check.json`。

### 11.4 試験 Worker 反映・動作確認（本番未変更）

- 修正版を `rail-map-staging`（version `6947bd09-29b0-4156-99df-b9680426254e`）と `rail-map-staging-estimate`（version `cb2e4252-edcc-422e-a03f-c9da2bdb5374`）の両方へ再デプロイしました。静的ファイル `/routing/vehicle-sync.js` の配信 SHA-256 はローカル修正版と一致（`cfe51b5edee36144144ad286b54175be15b2fa818c959ddb1897553f6e584078`、両 Worker で確認）。
- 確認結果:
  - `rail-map-staging`: 未認証 `/api/vehicles` 401・`/` 302、認証後 `/api/vehicles` 200（79 台、`partial=false`、age 132ms、`private, no-store`）、`/api/live` 200（`ok=true`、`source=mtr4`、47 routes）。
  - `rail-map-staging-estimate`: 未認証 `/api/vehicles` 401、認証後 **404 `VEHICLES_DISABLED`** を維持、`/api/live` 200（47 routes）。
  - Cloudflare API の設定読み取りで、両 Worker の upstream は現在の quick Tunnel URL、estimate には `LIVE_VEHICLES_UPSTREAM_URL` なしを確認。
  - 本番環境・Minecraft は未変更（本番 Worker/Node/Tunnel/R2 への操作なし、`mcww` は runtime running・online 1・autostop enabled のまま）。試験 URL・認証方法は変わらないため、運用者はブラウザでページを再読み込み（`Cache-Control: max-age=0, must-revalidate` のため新しい `vehicle-sync.js` を取得）して実座標の滑らかな走行を再確認できます。

### 11.5 制約・残課題

- 実ブラウザ比較は headless Chromium 156・SwiftShader 環境の参考値であり、物理 GPU・人手による最終確認は未実施です。短時間（10〜20秒）の実データ計測であり、長時間安定性・低 TPS・高負荷は未検証です。取得周期 1Hz、鮮度上限 2000ms、MOD 4Hz 仕様、公開範囲フィルタは変更していません。
- 修正により通常走行の誤スナップは解消しましたが、真の路線変更・新規出現・瞬間移動・編成変更・セッション変更時の安全なスナップは意図的に残しています。これらは通常走行の補間成功率とは区別して評価します。
