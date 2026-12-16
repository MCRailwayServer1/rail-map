# Phase 7 実装設計・契約: 観測補正型列車位置推定と SSE 配信

> 実装基準 SHA: `d864c9ec8da4e4dac632901ee1d679644050bf2c`（`feature/vehicle-live-api`。H0〜H4 のローカル実装・テスト）。関連検証は [phase7-verification-and-manual-tests.md](./phase7-verification-and-manual-tests.md)。既存 Phase 6 の記録・総合判定（[phase6-integration-verification.md](./phase6-integration-verification.md)）は変更していません。
>
> **状態**: H0〜H4 をローカル実装・合成/ローカル結合検証済み。**H5（Cloudflare Named Tunnel での SSE 実通信検証）は運用者承認・DNS 権限待ちのため NOT_RUN**、H6（運用者採否判断）も NOT_RUN。本番 Worker・Node・Tunnel・DNS・R2・Minecraft 設定は未変更。既定モード（`?trainMode` 未指定）は Phase 6 互換の既存動作を維持し、Hybrid/Estimate/Measured はクエリで明示切替します（H6 承認まで既定へ昇格しない）。

## 1. 確定方針との対応

| 方針 | 実装・契約 |
|---|---|
| 実車両観測・運行情報は通常15秒周期 | `HybridStreamTransport`（SSE接続時は Node 側ハブが live/vehicles を各15秒で共有配信。SSE障害時の HTTP fallback は `/api/live`・`/api/vehicles` を別々に15秒周期で取得し、1Hzへ戻らない） |
| ブラウザ描画は予測主体、観測受信時に状態補正 | `HybridTrainEngine` が参照予測（既存基準走行モデル）と15秒観測補正を分離。内部 `TrainState` と描画用 `RenderState` を分離し、描画は補正を有界速度・加速度で追従 |
| SSE を採用する方針（本番採用は検証条件） | Node `/api/stream`、Worker 認証付きストリーム中継、ブラウザ fetch ストリームを実装。Cloudflare 実通信検証は H5 で実施予定。**未だ本番採用・デプロイ済みではありません** |
| 既存 HTTP API の維持 | `/api/live`・`/api/vehicles`・既存 SDK・認証境界・401/503・V-R08 fail-closed を維持。SSE 無効/障害時の fallback に使用 |
| mtr-utilities 4Hz 仕様維持 | MOD・mtr-utilities は変更なし（v0.3.0 のまま）。ブラウザ通常取得周期とは分離 |
| Minecraft 停止中は60秒状態確認候補 | `SharedStreamHub` に statusProbe 契約を実装。`stopped` は信頼できる statusProbe が明示した場合のみ採用し、60秒間隔へ切替。ポート接続失敗だけでは停止と断定しない。statusProbe 未設定環境では `stopped` を報告しない |
| 閲覧者なしは上流取得停止 | SSE クライアント0でハブの全タイマー停止（live/vehicles/status/heartbeat）。Node HTTP はオンデマンドのみ。ブラウザはタブ非表示で SSE切断・fallbackタイマー停止 |
| タブ非表示停止 | `HybridStreamTransport.setActive(false)` が接続/タイマーを停止（`visibilitychange` 連動）。復帰時は新規接続で全量状態から再同期 |
| 1Hzは比較・診断用基準 | `?trainMode=measured` が Phase 6 Measured（1Hz＋補間）の明示診断用。`hybrid` からの自動フォールバックにはしない |

## 2. モジュール構成と責務

| ファイル | 責務 |
|---|---|
| `worker/public/routing/hybrid-train.js` | DOM 非依存。`evaluateBaselineProgress`（単一運行便の純粋な基準進捗評価）、`projectPointToRun`/`projectObservationToTrack`（有向 run への XYZ 投影・車体軸・車間・品質）、`HybridTrainEngine`（観測封筒・世代・鮮度・セッション・存在・同定・状態補正・履歴・RenderState・失効） |
| `worker/public/routing/hybrid-transport.js` | `parseTrainMode`、`SseEventParser`（境界・複数 data 行・コメント・最大イベントサイズ）、`HybridStreamTransport`（fetch ストリーム SSE 主系、401/停止・タブ非表示・バックオフ付き15秒 HTTP fallback、イベント上限） |
| `generator/stream_hub.mjs` | Node 側 `SharedStreamHub`。live/vehicles の独立15秒スケジュール、単調時計、遅延/重複サイクルのスキップ、複数クライアント共有取得、初期/再接続配信、heartbeat分離、有界キュー/低速クライアント切断、statusProbe（stopped/starting/running/degraded）、固定エラーコード、invalidate、クライアント0で全停止 |
| `generator/live_server.mjs` | 既存 `/api/live`・`/api/vehicles` を維持しつつ `GET /api/stream` を追加。`X-Live-Secret` 認証、SSE ヘッダー、`SharedStreamHub` 接続、バックプレッシャー `drain` 通知。既存の `getLiveMtrSnapshot`/`getLiveVehiclesResponse` のキャッシュ・single-flight・公開判定を再利用 |
| `worker/src/index.ts` / `auth.ts` | `/api/stream` を既存 Cookie 認証必須に追加（未認証 401 JSON）。`LIVE_STREAM_UPSTREAM_URL` 未設定時は 404 `STREAM_DISABLED`。設定時は upstream へ `X-Live-Secret` で GET、`redirect:'manual'` で 3xx 拒否、成功時は `ReadableStream` をそのまま中継（バッファリングしない）。`STREAM_MAX_LIFETIME_SECONDS`（既定 `SESSION_TTL_SECONDS` または 3600）で接続寿命を制限し、再接続時に再認証。クライアント切断で上流 cancel |
| `worker/public/app.js` | `?trainMode=hybrid\|estimate\|measured` 切替、`HybridTrainEngine`/`HybridStreamTransport` 接続、15秒観測の `computeLiveTrains` 基準予測への適用、2D/3D/選択/追尾/詳細の共通 RenderState（既存描画モデルへ変換）、モード表示（`観測補正済み推定` / `推定（観測途絶）` / `推定`）。既存の Measured/Estimate 経路と回帰を維持 |
| `docs/phase7-*` | 本設計文書・検証/手動試験案内。既存 `phase7-transport-efficiency-design.md` は比較検討資料として保持し、本指示書の方針を追記 |

## 3. 観測・時刻・ID・状態モデル契約

### 3.1 観測受理と世代

- 既存の MOD/Node/Worker スキーマ、文字列64-bit ID、`sessionId`/`sequence`、厳密な公開判定を維持。
- 観測受理上限は **2,000ms**（`ageHeader + RTT` または SSE の `ageUpperMs + deliveryAllowanceMs`）。緩和しません。超過・欠損は `stale_observation` / `invalid_age` で拒否し、既存の有効予測を上書きしません。
- `sessionId` 変更時は旧トラック・関連・履歴を破棄（`session_change`）、旧セッションの遅延観測は `stale_session` で拒否。`sequence` の逆転・重複は `stale_sequence` / `duplicate_sequence` で拒否。`capturedAt` 非増加は拒否。sequence 欠番は許容し統計記録。
- 完全スナップショットで消えた実車両は即時追跡終了（`absent_in_complete_observation`）。正常0本は全実車両トラックを消去し、停止状態とは区別（`normalZero`）。partial の欠損は消滅の証拠にしない（既存トラックは保持し、欠損号車を実測として生成しない）。
- 観測履歴は `historyMs=30000` と `maxHistoryEntries=64` の二重上限で有界。長時間欠損分の一括再実行・長期イベント再送キューは初期版に持ちません。

### 3.2 経路投影・編成中心・品質（H1）

- `routeId` 一致の `network-track` 連続 run だけを候補にし、各号車の `(anchor1+anchor2)/2` を XYZ で投影（走行距離 s は既存 XZ 累積距離、Y は別評価）。未解決 hop・別 run をまたぐ編成は安全側拒否（`split_runs` / 投影不能）。
- 号車 index と車長から車間整合（両方向の向き符号を評価し中央値残差が小さい方）を確認。車体軸と経路接線の180°対称内積を確認。アンカー順だけで進行方向を断定しない。
- 品質は `high/medium/low`（投影誤差・車間残差・軸内積の下限比から算出）。統計確率としては表示しません。理由コード: `no_cars`, `invalid_car`, `degenerate_axis`, `projection_failed`, `projection_error`, `axis_mismatch`, `split_runs`, `car_spacing_mismatch`, `out_of_run_bounds`, `route_track_unavailable`。
- 暫定閾値（`HYBRID_DEFAULTS`、運用者承認まで暫定）: `maxProjectionErrorM=30`, `maxCarResidualM=18`, `minAxisCos=0.2`。

### 3.3 同定・一対一対応（H1/H2）

- 車両キーは `(sessionId, vehicleId)`。既知の確認済み対応は継続追跡を優先（`continuation`）。新規は同一 `routeId`・同一 run・観測時刻の基準予測とのゲート内候補を距離で評価し、`confirmGateM` 以内かつ第2候補との差が `ambiguityMarginM` 以上なら確認（`unique_match`）、曖昧・確認ゲート外は `tentative`、候補なしは `unmatched`。
- 一対一割当: 既に別車両が確認済みの運行便候補は再利用不可（`candidate_already_claimed`）。未確認・曖昧トラックは補正・描画に使わず、続く観測で一意に確認できた場合のみ昇格。
- 暫定値: `matchGateM=400`, `confirmGateM=250`, `ambiguityMarginM=60`。大幅遅延は物理連続性・同一 route/run を厳格にし、時刻表残差だけで排除しません（ゲートで収まらない場合は安全側で保留）。MTR の departureIndex/運行インスタンスID等の新規上流契約は追加していません。

### 3.4 状態補正・参照予測・描画時計（H0/H2/H4）

- `evaluateBaselineProgress(descriptor, timeMs)` は既存 `network-track` の run/hop・既存 `live` の durations/dwells/rel/dev・`hopProfiles` から指定時刻の基準状態（s, runId, speed, phase, stopIndex, eta）を副作用なしで評価する純粋関数です。既存 `computeLiveTrains` は従来どおり Estimate/Measured 用に維持し、Hybrid の観測時刻評価・位相補正評価に本関数を使用します。
- 内部 `TrainState`（プロトタイプ）: `pathKey`, `s`, `v`, `a`, `motion` (`moving` / `station_stop` / `interstation_stop` / `unknown`), `stateTimeMs`, `lastObservedAtMs`, `association`, `source`, `presence`, `quality`, `positionErrorBound`。`trackId` は `hybrid:<sessionId>:<vehicleId>`、運行便は `baselineUid`。
- 観測時刻補正（暫定ゲイン `alphaS=0.8`, `betaV=0.5`、品質係数 high=1/medium=0.75/low=0.45）: 基準状態との同時刻残差 `rS`, `rV` を計算し、`sCorr = sRef + α rS`、`vCorr = clamp(vRef + β rV, 0, ...)`。移動中は位置残差を基準速度で時間位相 `phaseOffsetMs` に変換して基準プロファイルを時間シフト評価し、残差 `positionOffsetM` と速度残差 `speedBiasMps`（時定数 `speedBiasTauSec=8s` で減衰）を保持。停車観測（`stopSpeedMps=0.6`, 再発車 `resumeSpeedMps=1.0`）は位置・進捗を保持し、新しい観測が走行を支持するまで移動を継続しません。駅停車か駅間停止かは投影位置と最寄り駅距離 `stationStopRadiusM=25m` で分類（速度0だけから信号現示を断定しない）。
- 既存 Live の `dev` 更新による二重加算を避けるため、補正トラックの基準記述は観測時のスナップショットから保持し、新しい15秒観測で再アンカーします（運用上の Live 改訂詳細は H5 実測で確認）。
- 描画 `RenderState` は内部状態と分離。`renderMaxAccelMps2=1.5`, `renderMaxDecelMps2=2.5`, `renderFeedbackGain=0.8`, `renderSnapM=150` の有界追従を行い、通常走行で逆行させません。停車観測時は減速して停止位置へ収束し、停止位置を越えた場合・重大な不連続（>150m）・経路/run 変更・長休止後のみ再同期スナップします。停車観測を優先し誤った走行を継続しません。
- 鮮度・認証・公開範囲は予測期間で延長しません。観測途絶の表示降格は `observationLossMs=20000`（推定（観測途絶））、補正状態保持上限は `stateRetentionMs=45000` で期限後はトラック破棄（基準 Estimate へ安全に戻る）。これらは **暫定値** です。

### 3.5 公開範囲・認証・失効（H-07）

- `setVisibilityPolicy({generation, validUntilPerf})` / `invalidateVisibility(reason)` で全観測トラックを即時消去し fail-closed。ブラウザは SSE の `visibility.generation` / `validUntilMs` をイベントごとに反映し、HTTP fallback は `X-Vehicle-Visibility-Generation` / `X-Vehicle-Visibility-Valid-Until-Ms` ヘッダー（将来の Node 側拡張契約）を読む対応を入れています。現行 HTTP は既存 Node の公開フィルタを維持し、SSE ハブは `getLiveVehiclesDiagnostics().visibilityGeneration` を世代として配信、世代変化または公開判定失敗時に `invalidate` を送信します。
- Node 側の公開判定有効期限・世代・変更検知は既存 V-R08（取得・キャッシュ・応答境界の再検証、fail-closed）を維持し、SSE でも `getLiveVehiclesResponse()` の検証済み結果のみを配信します。接続済みであることを公開保証とみなしません。
- 401・ログアウト・Worker の接続寿命終了時はストリームを閉じ、ブラウザは `markAuthExpired()` で全依存状態を消去し `/auth/login` へ。予測を認証回避に使いません。
- 注意（H5で確認する未確定点）: SSE イベントの配送遅延上限は現状 `sseDeliveryAllowanceMs=250`（暫定）をハブがイベントに付与し、ブラウザは `ageUpperMs + deliveryAllowanceMs` が2秒を超える観測を拒否します。実際の Cloudflare/Tunnel 遅延・ジッターに対する保守的な上限値は H5 実測で確定が必要です。SSE の Live イベントはクライアント時刻との対応を既存 fallback と同様に扱っており、Worker/Node 間の時計差・一方向遅延の厳密な扱いも H5 の検証項目です。

## 4. SSE 契約・配信制御

### 4.1 エンドポイントと認証

| 区間 | エンドポイント | 認証 | 備考 |
|---|---|---|---|
| ブラウザ → Worker | `GET /api/stream` | 既存セッション Cookie（`requireAuth`） | 未認証は 401 JSON。認証済みでも GET 以外は 405。`LIVE_STREAM_UPSTREAM_URL` 未設定は 404 `STREAM_DISABLED`。クライアントの Cookie/任意ヘッダー/クエリは上流へ転送しない |
| Worker → Node origin | `GET /api/stream`（試験用 Named Tunnel 経由を想定） | `X-Live-Secret`（既存共有シークレット） | 3xx は `STREAM_UPSTREAM_REDIRECT`、非2xx/非 `text/event-stream` は固定コード。上流本文をエラーに使わない。接続寿命 `STREAM_MAX_LIFETIME_SECONDS`（既定1時間）、切断時上流 cancel |
| ローカル Node | `GET /api/stream` | `X-Live-Secret` | 失敗時 403 JSON。応答ヘッダー `Content-Type: text/event-stream; charset=utf-8`, `Cache-Control: no-cache, no-transform`, `Connection: keep-alive`, `X-Accel-Buffering: no` |

Worker 応答は `Content-Type: text/event-stream; charset=utf-8`, `Cache-Control: private, no-store, no-cache, no-transform`, `X-Accel-Buffering: no`。ストリームはバッファリングせず `ReadableStream` のまま中継します。

### 4.2 イベント封筒

すべて `schema: "rail-map.sse/1"`, `type`, `emittedAtMs` を持ち、SSE の `event:` 名と `id:`（単調イベントID）を付与します。1イベント最大 256KiB（ハブ/パーサー双方で強制）。

| イベント | データ | 鮮度・意味 |
|---|---|---|
| `live` | `liveRevision`, `serverTime`, `fetchedAt`, `payload`（既存 Live スナップショット完全形） | 15秒周期の基準運行情報。新規/再接続クライアントへキャッシュ全量を送る。`stale`/`ok:false` は既存 Live 鮮度契約で扱い、SSE が鮮度を延長しない |
| `vehicles` | `vehiclesRevision`, `eventId`, `ageUpperMs`, `deliveryAllowanceMs`, `visibility:{generation,validUntilMs}`, `payload`（既存 `/api/vehicles` スナップショット完全形） | 15秒周期の実車両観測。イベントごとの年齢上界。接続時の HTTP ヘッダー年齢を流用しない。`payload` は既存の厳密検証・公開フィルタ済み |
| `status` | `state`: `running` / `stopped` / `starting` / `degraded` / `unknown`, `reason`, `changedAtMs`, `normalZero` | 状態変化時に送信。正常0本は `running` かつ `normalZero:true` で `stopped` と区別 |
| `invalidate` | `reason`, `generation?` | 公開判定世代変更、公開判定失効、手動失効通知。受信側は観測補正トラックを即時消去し必要なら全量再同期 |
| `error` | `scope`, `code`（固定 `[A-Z0-9_]{3,64}` のみ）, `emittedAtMs` | 上流本文・秘密値・例外文字列を転送しない |
| `heartbeat` | `emittedAtMs`, `note` | 接続維持専用。**車両/Live の鮮度、認証、公開期限を更新しない** |

### 4.3 スケジュール・接続・バックプレッシャー

- Node ハブは live/vehicles を別々の単調時計スケジュール（既定15秒）で管理し、開始時刻が来たら次回予定を `intervalMs` ずつ進め、遅延・処理中でも追いつくためのバーストや重複取得をしません。複数クライアントは同一取得結果を共有し、ブラウザごとの上流ポーリングはしません。
- クライアント0で live/vehicles/status/heartbeat タイマーをすべて停止。HTTP `/api/live`・`/api/vehicles` は既存どおりオンデマンド。追加常駐プロセス・DB はありません。
- 新規クライアントは接続時に現在の status、鮮度内有効なキャッシュ live、鮮度2秒以内のキャッシュ vehicles（あれば）を受信し、最初のクライアントでは直ちに取得を開始、既存接続中は次の共有スケジュール取得を待ちます（再接続時の強制上流再取得による集中を避ける）。
- 各クライアントは送信キュー上限 `maxQueueBytes=256KiB`。書き込みバックプレッシャー中に上限超過した低速クライアントは `SSE_SLOW_CLIENT_CLOSED` を試みて切断し、再接続時に全量再同期。クライアント数上限 `maxClients=32`（超過は接続拒否）。
- リクエスト/イベントの再送キューは長期保持せず、再接続は全量状態または次サイクルで再同期（`Last-Event-ID` は補助 ID として扱い、長期リプレイを約束しない）。
- Node の statusProbe はテスト/将来の信頼できる稼働情報源用の注入契約。`stopped` の場合は live/vehicles 通常取得を止め、statusProbe を60秒間隔のみ実行。`starting` は15秒間隔、`running` 復帰時に live/vehicles を再開。ポート失敗だけでは `stopped` にしない。現行 `live_server.mjs` は statusProbe 未注入のため、停止と断定せず通常の上流失敗を `degraded`/固定エラーとして扱います（mcww 等の信頼できる状態源連携は承認・H5 の検討項目）。

### 4.4 ブラウザ transport・fallback

- `HybridStreamTransport` は `fetch` ストリーム（`fetch('/api/stream', {headers:{Accept:'text/event-stream'},credentials:'same-origin'})`）を使用。`SseEventParser` はチャンク境界・CRLF・複数 data 行・コメント・最大イベントサイズ超過を処理（超過は fail-closed で fallback へ）。
- SSE 接続失敗・404/503・非 SSE・ストリーム断・イベント過大時は **15秒 HTTP fallback** へ移行。`/api/live` と `/api/vehicles` を独立した単調時計スケジュール（初回位相をずらす）で取得し、前回完了後に15秒待つ方式ではないため周期が延びず、遅延時もバーストしません。失敗時は 15→30→60秒の有界バックオフ＋ジッター（最大25%相当）。SSE 接続中は HTTP fallback を並行実行しません。`?trainMode=hybrid` で 1Hz `/api/vehicles` を再開することはありません。
- 接続時 401 は `onAuthExpired` で停止・ログイン誘導。タブ非表示は `visibilitychange` で接続/タイマー停止、復帰時は新規 SSE 接続（404なら fallback）。

## 5. 表示モード・切替・運用

| モード | URL（ログイン後に付与） | 取得 | 表示 |
|---|---|---|---|
| 既定（互換） | なし | 既存 Phase 6 動作（Measured 1Hz＋Live15秒 / 自動fallback） | 既存どおり |
| Hybrid（候補） | `?trainMode=hybrid` | SSE主系、障害時15秒 HTTP fallback（live/vehicles）、タブ非表示停止 | `観測補正済み推定` / `推定（観測途絶）` / `推定`。観測時刻の実測を現在の実測値と呼ばない。既存 UI の追尾・選択・詳細・2D/3D は共通モデルを利用 |
| Estimate | `?trainMode=estimate` | Live 15秒のみ（`/api/vehicles` なし） | `推定`。比較・安全な代替 |
| Measured（診断） | `?trainMode=measured` | Phase 6 実座標（1Hz＋補間）＋Live15秒 | `実座標`。明示診断用で、Hybrid からの自動 fallback にはしない |

- ログイン後はクエリが引き継がれないため、**ログイン完了後に URL へ `?trainMode=...` を付けて開く**（またはリロード）。`?hybridDiag=1` 併用時のみ `window.__railMapHybridState()` でエンジン/transport の診断情報を取得可能（秘密情報なし）。
- Hybrid は `computeLiveTrains` の Estimate 基準出力（Boilerplate 拡張: `baselineDescriptor` 等）を再利用し、確認済み観測トラックのみ補正して同じ列車 UID のモデルを置換する。未確認・未対応トラックは補正にも二重描画にも使わない。既存の推定便表示と観測専用トラックの重複は、確認済み同一 UID 置換と一対一割当で回避しています。
- 2D/3D・選択・検索・追尾・詳細は既存の `getRenderableTrains()` を共有。Hybrid の車体形状は現時点では既存 `sampleTrainOnNetworkTrack` の均一車長モデルを再利用し、観測号車数・partial・品質はメタデータとして保持します（不均一車長の完全反映は未実装の制約）。観測補正による内部遅れを旅客案内の dev/発車時刻/ETA へ流用していません。

## 6. 設定・環境変数・ロールバック

| 対象 | 設定 | 既定 | 備考 |
|---|---|---|---|
| Node origin SSE | `LIVE_SSE_DELIVERY_ALLOWANCE_MS` | `250` | 暫定。H5実測で確定 |
| Worker SSE 上流 | `LIVE_STREAM_UPSTREAM_URL` | 未設定 | 未設定時 `/api/stream` は 404 `STREAM_DISABLED`（ブラウザは15秒 HTTP fallback） |
| Worker SSE 寿命 | `STREAM_MAX_LIFETIME_SECONDS` | `SESSION_TTL_SECONDS` または `3600` | 接続を寿命で閉じ、再接続時に Cookie 再認証 |
| ブラウザ | `HYBRID_DEFAULTS` / `HYBRID_TRANSPORT_DEFAULTS` | 本文記載の暫定値 | ゲイン・閾値・保持期間・バックオフは試験で調整し、運用者承認まで確定仕様としない |

**ロールバック**: ① URL から `?trainMode=hybrid` を外す（既定 Phase 6 動作へ即時復帰）② Worker の `LIVE_STREAM_UPSTREAM_URL` を削除して再デプロイすれば `/api/stream` は 404、既存 HTTP と Estimate/Measured は影響なし ③ Node origin は SSE ルートを残してもクライアント/HTTP需要がなければ上流取得・タイマーは動かない（必要なら旧 live_server へ戻す）④ H5 の Named Tunnel/DNS は承認済み撤去手順で削除。既存 HTTP API・R2・本番設定は変更しません。

## 7. H5（Cloudflare Named Tunnel 実通信試験）の承認依頼

Quick Tunnel は SSE の実通信検証に使わない方針のため、以下を **未実施の提案** として提示します。既存本番 Tunnel・DNS は変更しません。

- 提案リソース:
  - 試験専用 Named Tunnel 名: `rail-map-staging-sse`（本番 `rail-map-live` とは別）
  - 試験用ホスト名: `railmap-sse-staging.liquidcatmofu.dev`（2026-12-16 時点で Cloudflare DoH Status 3 = NXDOMAIN、未使用を確認）
  - DNS: 上記ホストの CNAME を `<新規Tunnel ID>.cfargotunnel.com` へ1件追加（既存レコード変更なし）
  - Tunnel ingress: `railmap-sse-staging.liquidcatmofu.dev` → `http://127.0.0.1:8790`（試験 Node origin のみ、`/api/stream` は `X-Live-Secret` 必須）、catch-all `http_service: http_status:404`。8888/8890/RCON/本番8789へは接続しない
  - 試験 Worker（`rail-map-staging`）の環境変数 `LIVE_STREAM_UPSTREAM_URL=https://railmap-sse-staging.liquidcatmofu.dev/api/stream`。`LIVE_VEHICLES_UPSTREAM_URL` 等の既存設定は維持
- 必要権限: Cloudflare アカウントの Tunnel 編集（`connectivity:admin` 相当）と、ゾーン `liquidcatmofu.dev` の **DNS 編集（`dns_records:edit` / `DNS:Edit`）**。現行 Wrangler OAuth トークンは `zone:read` のみで DNS 書き込み権限がなく、Phase 6 でも DNS API は 403 でした。運用者による OAuth 再許可（`wrangler login --scopes dns_records:edit --device` 等）または運用者による DNS レコード/トンネル作成の承認が必要です。
- 追加費用: Workers Free/Tunnel/DNS の範囲内を想定（有料契約・追加サービスなし）。承認前にアカウントの当日使用量と 5,000 requests 上限の余裕を再確認します。
- 撤去方法: 試験 Worker の `LIVE_STREAM_UPSTREAM_URL` を削除して再デプロイ → 試験用 Named Tunnel の接続/ルートを停止・削除 → 追加した CNAME 1件を削除 → ローカル設定/結果を整理。既存本番 Tunnel/DNS/Worker/R2 には触れない。
- 承認後に実施する H5 検証: Named Tunnel 経由の SSE 実接続・イベント配送・圧縮/バッファリング・切断/再接続集中・Worker CPU/リクエスト・長時間接続のメモリ/AGE・認証寿命・Free枠消費・遅延上限（`sseDeliveryAllowanceMs`）の実測。Quick Tunnel の結果を SSE 合格根拠にしません。
