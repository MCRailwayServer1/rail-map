# 車両位置推定

この文書は rail-map の列車位置表示について、表示モード、観測データの受理、Hybrid（観測補正型推定）、Estimate、Measured（実座標）、ソース選択、鮮度、診断、設定を説明します。通信経路と SSE の詳細は [communication-spec.md](communication-spec.md)、`/api/vehicles` の中継契約は [vehicle-live-api.md](vehicle-live-api.md) を参照してください。

## 1. 表示モードと選択

ログイン後のページは次のモードを持ちます。

| モード | 選択方法 | データ源 | 一覧アイコン / ツールチップ | 詳細カードのラベル |
| --- | --- | --- | --- | --- |
| Hybrid（観測補正型推定） | `?trainMode=hybrid`、または Worker の `DEFAULT_TRAIN_MODE=hybrid` | SSE 主系（必要時 15 秒 HTTP fallback）。MTR `/api/live` の基準予測＋15 秒周期の車両実座標観測 | `crosshair` / 観測補正済み推定、観測途絶時は `radar` / 観測途絶中、未補正は `route` / 従来推定 | `観測補正済み推定` / `推定（観測途絶）` / `推定` |
| Estimate（推定） | `?trainMode=estimate` または `DEFAULT_TRAIN_MODE=estimate` | `/api/live` のみを 15 秒周期 | `route` / 従来推定 | `推定` |
| Measured（実座標・診断用） | `?trainMode=measured` または `DEFAULT_TRAIN_MODE=measured` | `/api/vehicles` 約 1Hz＋補間、`/api/live` 15 秒 | `locate-fixed` / 実座標（部分欠損は実座標（一部欠損）） | `実座標` / `実座標（一部欠損）` |
| 既定モード未設定時の互換動作 | すべて未指定 | `/api/live` 15 秒＋`/api/vehicles` 約 1Hz（従来の実座標優先・推定フォールバック） | 上記 Measured / 推定の値に従う | 同上 |

- `trainMode` は `hybrid` / `estimate` / `measured` を受け付けます（旧パラメータ `vehicleMode` も読み取り、`vehicle` は `measured` の別名）。
- Worker の `DEFAULT_TRAIN_MODE` は認証済みの `/`・`/index.html` にだけ `window.__RAIL_MAP_DEFAULT_TRAIN_MODE` として注入されます。`DISABLED_TRAIN_MODES`（カンマ区切り）で無効化されたモードは、URL 指定・既定のどちらでも選択されず、`resolveInitialTrainMode` が `estimate` → `measured` → `hybrid` の順で利用可能なモードへフォールバックします。設定がすべて未指定の場合は上記「互換動作」になります。
- URL クエリはログイン画面遷移後に引き継がれない場合があるため、ログイン後に `?trainMode=...` を付けて開くか、Worker の既定モードを設定してください。
- 現行の既定例は Worker 環境変数 `DEFAULT_TRAIN_MODE=hybrid` です。Estimate は安全な代替、Measured は 1Hz の生座標＋補間を比較・診断するための明示モードであり、Hybrid 障害時の自動フォールバック先は Measured ではありません（Hybrid 内の HTTP fallback は Estimate と Measured の中間ではなく、15 秒周期の観測を継続する仕組みです）。

### 1.1 列車一覧のソース表示とアクセシビリティ

列車一覧の位置ソースは 15px の Lucide SVG アイコン（`worker/public/icons.svg` の単一スプライト）で表示します。

| 状態 | アイコン | hover / `aria-label` |
| --- | --- | --- |
| Hybrid の補正済み観測あり | `crosshair` | 観測補正済み推定 |
| Hybrid の観測途絶（`observation_lost`） | `radar` | 観測途絶中 |
| Estimate / 未補正の基準推定 | `route` | 従来推定 |
| Measured（実座標） | `locate-fixed` | 実座標（部分欠損時は実座標（一部欠損）） |

各バッジは `role="img"`・`aria-label`・`title` を持ち、内部 SVG は `aria-hidden="true"`・`focusable="false"` です。列車詳細カードは従来どおりテキストラベルを表示します。Lucide は ISC License、`crosshair` は由来である Feather の MIT License に従い、[THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) とアプリ内ライセンスモーダルに帰属表示があります。

## 2. 観測データと鮮度の共通契約

MTR Utilities External API v1 の車両スナップショットは、列車表示の実測観測として次の契約で扱います。

- `schemaVersion: 1`、`sessionId`、単調増加 `sequence`、TSC 取得時刻 `capturedAt`、対象 `dimension`、`partial`、`vehicles[]` を持ちます。
- 車両 ID は Java long の符号付き 10 進文字列、`routeId` は 16 桁大文字 16 進または `null`。ID を数値丸め・ビット演算で変換しません。
- 号車は `index`、`anchor1` / `anchor2`（`[x, y, z]` 実座標）、`length`、`width` を持ちます。アンカー順序は進行方向・車体前後を保証しません。不正な値・重複 ID/index・サイズ超過（4 MiB）はスナップショット全体を拒否します。
- `partial: true` は一部欠損です。`partial: false, vehicles: []` は正常な 0 本であり、Minecraft 停止状態とは区別します。部分欠損でも全体を検証し、不正データを混在採用しません。
- 年齢は上流 `X-Server-Time - capturedAt` にリクエスト経過・Relay 経過・キャッシュ経過を加えた保守的な値とし、壁時計の補正で鮮度を延長しません。Node・Worker・ブラウザの表示上限は **2,000 ms** で固定上限に丸められ、設定で緩和できません。
- `sessionId` 変更時は旧セッションの状態・関連・履歴を破棄します。旧セッションの遅延応答は拒否し、`sequence` の逆転・重複、`capturedAt` の非増加を拒否します。`partial` の欠損は車両消滅の証拠にしません。
- 受信した `X-Vehicle-Age-Ms` は 10 進の非負安全整数のみ有効です。年齢＋RTT が上限を超える受信は既存の新鮮な状態を上書きせず拒否します。

## 3. Estimate（推定）

MTR 標準 Map API の `/mtr/api/map/stations-and-routes`・`/departures`・`/clients`・`/arrivals` から Node origin が `/api/live` を生成します。

- 路線・駅・番線・station/route ID は `overlay.json` と `network.json` で照合し、存在しない route/dimension のデータは使いません。
- 発車時刻は終点予定発から駅間時間・停車時間を差し引いて始発駅基準へ変換し、`/arrivals` の実時間情報と一意に照合できた場合のみ遅延を補正します。列車の座標は時刻表・走行プロファイルからの推定であり、実測座標ではありません。
- 既存の `network-track` 走行経路と区分運動プロファイル（台形加減速・駅停車・巡航）で各号車位置を計算します。物理配線 graph が未解決の hop では安全側に推定を止めます。
- 鮮度は `/api/live` の `serverTime` / `fetchedAt` と `X-Server-Time` から判定します。サーバー停止時は `ok:false` の空スナップショットとなり、列車は表示されません（地図・静的機能は維持）。
- Estimate は車両実座標を取得しないため、`/api/v1/vehicles` の設定がなくても動作します。UI ラベルは `推定`、一覧アイコンは `route` です。

## 4. Measured（実座標・診断用）

Measured は MTR Utilities External API v1 の車両実座標を Node origin で検証・公開フィルタしたうえで、Worker の `/api/vehicles` から取得します。詳細な上流検証・公開 allowlist・エラーコードは [vehicle-live-api.md](vehicle-live-api.md) を参照してください。

### 4.1 ポーリングと補間

- `VehiclePoller` は `/api/vehicles` を単一ループで取得します。通常 1 秒間隔、失敗時は 1/2/4/8/15 秒のバックオフ（ジッター付き）、ブラウザタイムアウトは 3,000 ms です。
- 非表示タブでは停止し in-flight を abort します。列車レイヤー非表示で列車タブ・追尾・選択・診断のいずれも未使用なら停止し、再表示時に即時取得します。長時間停止後は補間履歴をリセットします。
- 永続的な無効化は明示的な `404 VEHICLES_DISABLED` のみに適用し、その場合は推定表示を維持して高速再試行しません。その他の 404・通信失敗は中継障害としてバックオフ再接続します。Worker の 401 は認証切れとして `/auth/login` へ誘導します。
- 最大 3 世代の完全スナップショットを保持し、号車は `index` 一致だけで対応付けます。描画時刻 `T` は最新受信アンカーからの上流時刻 − 補間遅延 1,500 ms とし、`T` を含む隣接 2 世代（`S0/S1` または `S1/S2`）の係数 `clamp((T-A)/(B-A),0,1)` で X/Y/Z を線形補間します。外挿はしません。
- 最新スナップショットを車両・号車の存在集合の正とし、消えた車両・欠落号車を古い世代から復活させません。アンカー順序反転は直接対応と反転対応の距離誤差が小さい方を採用し、ほぼ同値なら前回の車両軸方向との内積を優先します。同一点、急な向き変更、寸法変更、編成変更、飛び越え閾値超過では補間せず安全側の世代へスナップします。
- 車体形状は `center=(A+B)/2`、`u=normalize(B-A)`、車体端 `center ± u*L/2` です。軸長がほぼ 0 の場合は `directionUnknown` として中心マーカーにします。Y 座標はアンカー Y を保持し、地形標高へ置き換えません。2D は号車別幅、3D は号車別 `width/2` とアンカー Y を使用します。進行方向矢印・先頭車ヘッドライト・「1号車が先頭」表示は行いません。
- 代表位置は有効号車中心の算術平均です。`deviationMillis` の符号・意味は早着/遅延の断定表示に使いません。

### 4.2 ソース選択と表示

- 有効な実座標（完全または部分欠損）がある場合、実座標を車両描画の唯一の情報源とします。部分欠損の欠落号車を推定で埋めず、そのスナップショットの有効号車だけ描画します。
- 一時的な通信失敗でも直前データが鮮度内なら直前実座標を保持し、外挿しません。期限切れ・無効・未取得で LIVE が有効なら推定のみに切り替え、両方無効なら列車非表示（`取得停止`）にして地図・静的機能を維持します。
- 実座標と推定を通常表示で混在させません。ソース切替・セッション変更時は選択・追尾・推定 smoother を破棄し、部分→完全のラベル変更のみでは選択を維持します。推定 smoother（`TrainVisualSmoother`）は実座標に適用しません。
- 2D 描画・3D 表示・ヒットテスト・追尾・列車タブ・検索は共通の `getRenderableTrains()` を使用します。実座標モードでは API の路線名・行先・次駅・速度・寸法・色を使い、速度 0 は「停止中」と表示しますが駅停車とは断定しません。次駅 ID・停車 index・ETA・路線タイムラインは捏造せず省略/不明表示にします。

### 4.3 診断モード（初期無効）

URL に `?vehicleDiag=1` を付けた場合のみ有効になります。通常表示とは分離し、パネルと 2D/3D の別レイヤーで実座標と推定を同時表示します。

- 比較時刻は最新スナップショットの生 `capturedAt`。実座標は補間なしの生アンカー、推定は同じ `capturedAt` で `computeLiveTrains(..., { serverTimeMs: capturedAt, skipSmoother: true, skipFollow: true })` により再評価します。
- 位置は双方とも有効な号車端点から算出した中心の算術平均で比較します。編成両数・号車 index 不一致は `consist_mismatch`、`partial: true` は `partial_snapshot`、曖昧 UID・手動未対応・重複対応・無効座標・時間範囲外なども除外理由別に集計します。自動最近傍対応は行いません。
- 同じ `(sessionId, sequence, vehicleId, estimateUid)` は重複集計しません。手動対応は UI で明示的に設定し、セッション変更で破棄します。サンプル・取得履歴・リソース履歴は各最大 256 件で、JSON は明示的な「JSON出力」操作時のみローカル保存され、自動送信・永続化しません。
- 集計項目は 3D 距離・水平距離・Y 差・速度差の件数/中央値/p95/最大、除外理由、補間区間外クランプ回数、取得間隔・年齢・RTT・描画時間・ヒープ・リクエスト数・ペイロードサイズ等です。上流 MSPT/GC は API v1 非提供のため N/A です。

## 5. Hybrid（観測補正型推定）

Hybrid は、MTR `/api/live` による基準予測（Estimate と同じ走行モデル）を維持しつつ、15 秒周期の車両実座標観測が得られた確認済みトラックだけを補正し、観測間は予測モデルで連続表示します。実装は DOM 非依存の `worker/public/routing/hybrid-train.js` と `hybrid-transport.js`、ブラウザ統合は `app.js` です。通信・停止時抑制は [communication-spec.md](communication-spec.md) を参照してください。

### 5.1 観測受理・経路投影・同定

1. **観測の受理**: 既存のスナップショット検証（schema/session/sequence/capturedAt/dimension/partial/verses/car index/有限座標等）を通ったものだけを対象にします。年齢上界（HTTP は `ageHeader + RTT`、SSE は `ageUpperMs + deliveryAllowanceMs + 接続レイテンシ + ローカル経過`）が 2,000 ms を超える場合は `stale_observation` / `invalid_age` で拒否し、既存の有効予測を上書きしません。`sessionId` 変更は旧トラックを破棄し、旧セッション遅延観測を拒否します。完全スナップショットで消えた車両は追跡終了、正常 0 本は全トラック消去、`partial` の欠損は消滅の証拠にしません。
2. **経路投影**: `routeId` が一致する `network.json` の連続 run だけを候補にし、各号車の `(anchor1+anchor2)/2` を有向走行距離 `s` へ XYZ 投影します。号車 index と車長から車間整合を確認し、車体軸と経路接線の 180° 対称内積を確認します。アンカー順だけで進行方向を断定しません。未解決 hop・run またぎ・投影誤差超過・車間不一致・軸不一致等は品質理由付きで拒否します。
3. **同定と一対一割当**: 既知の確認済み対応は継続追跡を優先（`continuation`）。新規は同一 route・同一 run・観測時刻の基準予測とのゲート内候補を距離で評価し、確認ゲート以内かつ第 2 候補との差が曖昧さマージン以上なら確認（`unique_match`）、それ以外は `tentative`、候補なしは `unmatched` です。既に別車両が確認済みの運行便候補は再利用不可とし、未確認・曖昧トラックは補正・描画に使いません。
4. **観測途絶・保持**: 最後の確認済み観測からの経過が `observationLossMs=20000` を超えると表示状態を `observation_lost` に降格し、`stateRetentionMs=45000` を超えたトラックは破棄して基準 Estimate へ安全に戻します。公開範囲の失効・世代変更・認証失効時は予測を延長せず、トラックを即時無効化します。

### 5.2 基準予測と状態補正

- `evaluateBaselineProgress(descriptor, timeMs)` は既存の `network-track` run/hop、`live` の durations/dwells/rel/dev、`hopProfiles` から、指定時刻の基準状態（走行距離、速度、位相、停車 index、ETA）を副作用なしで評価します。既存の `computeLiveTrains` は Estimate / Measured 用に維持します。
- 内部の補正 `TrainState` は `pathKey`, `s`, `v`, `a`, `motion` (`moving` / `station_stop` / `interstation_stop` / `unknown`), `stateTimeMs`, `lastObservedAtMs`, `association`, `source`, `presence`, `quality`, `positionErrorBound` を持ちます。`trackId` は `hybrid:<sessionId>:<vehicleId>`、運行便は `baselineUid` で基準予測と関連付けます。
- 観測時刻補正は基準状態との同時刻残差 `rS`, `rV` を使い、`sCorr = sRef + α rS`、`vCorr = clamp(vRef + β rV, 0, ...)` とします。品質係数（high=1 / medium=0.75 / low=0.45）を α/β に乗じます。移動中は位置残差を時間位相オフセットへ変換して基準プロファイルを時間シフト評価し、速度バイアスは時定数 `speedBiasTauSec=8s` で減衰させます。
- 停車観測は `stopSpeedMps=0.6`、再発車は `resumeSpeedMps=1.0` を境界とし、位置・進捗を保持して新しい観測が走行を支持するまで移動を継続しません。駅停車か駅間停止かは投影位置と最寄り駅距離 `stationStopRadiusM=25m` で分類し、速度 0 だけから信号現示を断定しません。
- 観測時点の基準記述（snapshot に基づく durations/dwells/dev/run）を保持し、新しい 15 秒観測で再アンカーします。Live の `dev` 更新による二重加算を避けるため、補正トラックの基準記述をそのまま利用します。
- 補正状態と描画状態は分離します。`RenderState` は最大加速度 `renderMaxAccelMps2=1.5`、最大減速度 `renderMaxDecelMps2=2.5`、フィードバック係数 `renderFeedbackGain=0.8`、スナップ閾値 `renderSnapM=150`（停車スナップ `renderStopSnapM=40`）で有界追従し、通常走行で逆行させません。停車観測時は減速して停止位置へ収束し、停止位置越え・重大な不連続・経路/run 変更・長休止後のみ再同期スナップします。
- 補正済み列車の車体形状は既存の `sampleTrainOnNetworkTrack` の均一車長モデルを再利用し、号車数・partial・品質はメタデータとして保持します。観測補正による内部遅れを旅客案内の `dev`・発車時刻・ETA へ流用しません。2D/3D・ヒットテスト・追尾・列車一覧・詳細・検索はすべて共通 RenderState 由来の `getRenderableTrains()` を使います。

### 5.3 公開範囲・認証・可視性

Node origin の `public` allowlist は実際の失効時刻・世代・epoch を HTTP ヘッダーと SSE `visibility` に付与します。ブラウザは SSE / HTTP fallback の両経路で配送遅延・RTT・ローカル経過時間を控除し、公開ポリシー失効後は古い観測で推定を継続しません。新しく権限ある未失効 visibility metadata を持つ有効観測でのみ復帰します。metadata 欠落・失効は `visibility_stale` / `visibility_expired`、世代変更・公開判定失敗は `invalidate` 等でトラックを即時消去します。401・ログアウト・接続寿命終了時は認証切れとして全依存状態を消去し `/auth/login` へ誘導します。予測を認証回避に使いません。

### 5.4 実装済み既定値

これらは `worker/public/routing/hybrid-train.js` / `hybrid-transport.js` / `generator/stream_hub.mjs` の現在の定数です（設定・実測に基づく変更はコードと本表を合わせて更新してください）。

| 領域 | 定数・既定値 |
| --- | --- |
| 観測周期・鮮度 | `observationIntervalMs=15000`, `maxObservationAgeMs=2000` |
| 途絶・保持・履歴 | `observationLossMs=20000`, `stateRetentionMs=45000`, `historyMs=30000`, `maxHistoryEntries=64`, `maxTracks=256` |
| 同定・投影品質 | `matchGateM=400`, `confirmGateM=250`, `ambiguityMarginM=60`, `maxProjectionErrorM=30`, `maxCarResidualM=18`, `minAxisCos=0.2` |
| 運動・補正 | `stopSpeedMps=0.6`, `resumeSpeedMps=1.0`, `stationStopRadiusM=25`, `alphaS=0.8`, `betaV=0.5`, `maxSpeedCorrectionMps=15`, `speedBiasTauSec=8`, `maxPhaseShiftMs=120000`, `minShiftSpeedMps=2` |
| 描画追従 | `renderMaxAccelMps2=1.5`, `renderMaxDecelMps2=2.5`, `renderFeedbackGain=0.8`, `renderSnapM=150`, `renderStopSnapM=40` |
| 通信・ハブ | `intervalMs=15000`, fallback backoff `15000/30000/60000`, `maxEventBytes=256KiB`, `sseHeaderTimeoutMs=10000`, `reconnectBaseMs=1000`, `reconnectMaxMs=60000`, `sseRetryAfterFallbackMs=120000`, heartbeat 10 秒、`maxClients=32`, `maxQueueBytes=256KiB`, `sseDeliveryAllowanceMs=250` |
| 停止時 statusProbe | `running`/`stopped` 60 秒、`starting` 15 秒、クライアント 0 で全停止 |

### 5.5 診断と精度計測

- `?hybridDiag=1` を付けた場合のみ `window.__railMapHybridState()` で engine/transport の状態・limits・集計・最後の受理結果を取得できます。生座標・車両 ID を公開せず、通常 UI には診断を表示しません。
- Node origin の `/api/stream-stats` は `X-Live-Secret` 必須で、クライアント数・取得回数・状態・エラー・キュー使用量・RSS 等の集計のみ返します。
- 実データの 15 秒 one-step holdout（実機検証当時）では、317 サンプルで Estimate 平均 27.32 m / 中央値 12.00 m / p95 95.92 m、Hybrid 平均 25.36 m / 中央値 7.55 m / p95 99.12 m、改善率 68.45% でした。追加分類では 339 サンプルで Estimate 平均 24.46 m / 中央値 12.23 m、Hybrid 平均 22.90 m / 中央値 8.50 m、改善率 66.67% でした。中央値・平均は改善する一方、p95・最大は停車/再発車遷移の外れ値で僅差または悪化しており、精度を保証する数値ではありません。検証条件・対象コミット・詳細は [verification-history.md](verification-history.md) から履歴文書を参照してください。
- 高頻度真値・独立編成別・停車/遅延回復別の精度評価や、物理 GPU での体感確認は未実施です。未検証項目は合格扱いにしていません。

## 6. 設定・環境変数（位置推定関連）

| 対象 | 変数・設定 | 既定・備考 |
| --- | --- | --- |
| Worker | `DEFAULT_TRAIN_MODE` | 未設定。`hybrid` / `estimate` / `measured`。設定時のみ認証済み index HTML に注入。 |
| Worker | `DISABLED_TRAIN_MODES` | 未設定。カンマ区切りで選択不可にする。例 `hybrid`。 |
| Worker | `LIVE_UPSTREAM_URL`, `LIVE_VEHICLES_UPSTREAM_URL`, `LIVE_STREAM_UPSTREAM_URL` | 任意。Node origin の各エンドポイント URL。未設定時は機能無効・fallback。 |
| Worker | `LIVE_UPSTREAM_SECRET` | secret。Node origin の `X-Live-Secret` と同一値。 |
| Worker | `LIVE_CACHE_SECONDS` | 既定 10（最小 3）。`/api/live` の Edge 内部キャッシュ TTL。 |
| Worker | `STREAM_MAX_LIFETIME_SECONDS` | 既定 `SESSION_TTL_SECONDS` または 3600。SSE 中継寿命。 |
| Node origin | `LIVE_VEHICLES_*`, `MTR_UTILITIES_API_URL`, `MTR_UTILITIES_API_TOKEN`, `MTR_API_URL` 等 | [setup.md](setup.md) §7.2 を参照。`public` が既定公開範囲。 |
| ブラウザ | `HYBRID_DEFAULTS` / `HYBRID_TRANSPORT_DEFAULTS` | 上記 §5.4 の定数。実行時に URL でゲイン等を変更する機能はありません。 |
| 診断 | `?vehicleDiag=1` / `?hybridDiag=1` | 明示時のみ有効。通常表示とは分離。 |

## 7. テスト・検証と制約

- 自動テスト: `npm test` は Hybrid エンジン・transport・Worker `/api/stream`・共有ハブ・車両スナップショット検証/補間/診断・公開 allowlist・Worker 401/503・SSE fallback・一時停止/復帰・キャッシュ等を含みます。`npm run typecheck` で Worker の型検査を行います。
- ローカル・staging の検証範囲: 実データと合成障害注入によるブラウザ確認、複数クライアント共有取得、10 分/75 分接続、遅延注入、origin 再起動後の HTTP fallback と約 120 秒後の SSE 復帰、停止 statusProbe の隔離ローカル確認等。詳細・対象コミット・条件・未検証項目は [verification-history.md](verification-history.md) の履歴文書に保持しています。
- **未検証・注意**: 物理 GPU・高リフレッシュ実機の描画性能、Firefox/Safari 実機、旧 Forge/MTR クライアント互換、実データ高頻度真値による精度評価、自然停止後の自然起動 `starting` 復帰の全パターン、多数クライアント同時負荷は未検証または限定的です。高遅延回線での鮮度上限・`deliveryAllowanceMs` は運用監視が必要です。
- モード・既定値の運用上の変更は Worker vars の更新、または URL パラメータで行い、コード変更時は対応するテストと履歴記録を更新します。
