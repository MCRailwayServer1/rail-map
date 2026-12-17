# Phase 7 実装設計・契約: 観測補正型列車位置推定と SSE 配信

> **履歴文書（実装指示・設計契約・現行仕様ではない）**: 実装開始時点の設計契約と検証計画を含みます。実装済みの現行仕様は [vehicle-position-estimation.md](vehicle-position-estimation.md) / [communication-spec.md](communication-spec.md)、分類は [verification-history.md](verification-history.md) を参照してください。

> 実装基準 SHA: `85d89d1`（`feature/vehicle-live-api`。H0〜H4 `d864c9e`、H5前提修正 `c7c1318`、H5 `aff910d`、H6 最終修正 `bd5dd8c`/`86bd904`/`dedbcf1`/`85d89d1`）。関連検証は [phase7-verification-and-manual-tests.md](./phase7-verification-and-manual-tests.md)（H5 まで）と [phase7-h6-final-verification.md](./phase7-h6-final-verification.md)（H6 最終）、本番移行計画は [phase7-production-migration-plan.md](./phase7-production-migration-plan.md)、統合索引は [phase6-phase7-verification-summary.md](./phase6-phase7-verification-summary.md)。既存 Phase 6 の記録・総合判定（[phase6-integration-verification.md](./phase6-integration-verification.md)）は変更していません。
>
> **状態**: H0〜H5 を実装・検証済み、H6 最終検証・本番移行準備も完了（H6-02 75分実 Cloudflare、H6-03 隔離障害注入、H6-04 実ブラウザ自動確認、H6-05 実測統合）。**2026-12-17 に運用者承認のもと本番移行を実行済み**（Node origin release `85d89d1`、本番 Worker version `8483e3e5-7a96-4f4e-91f7-4128b75f0bab`、本番既定 Hybrid・SSE主系・15秒周期・public、Tunnel/DNS/Minecraft/MOD/R2 は未変更）。実行結果・バックアップ・ロールバック・監視は [phase7-production-migration-execution-record.md](./phase7-production-migration-execution-record.md)。実機自然停止は移行後監視中に確認、自然起動/開始判定は継続監視です。ステージング環境は稼働維持（`DEFAULT_TRAIN_MODE=hybrid`）。

## 1. 確定方針との対応

| 方針 | 実装・契約 |
|---|---|
| 実車両観測・運行情報は通常15秒周期 | `HybridStreamTransport`（SSE接続時は Node 側ハブが live/vehicles を各15秒で共有配信。SSE障害時の HTTP fallback は `/api/live`・`/api/vehicles` を別々に15秒周期で取得し、1Hzへ戻らない） |
| ブラウザ描画は予測主体、観測受信時に状態補正 | `HybridTrainEngine` が参照予測（既存基準走行モデル）と15秒観測補正を分離。内部 `TrainState` と描画用 `RenderState` を分離し、描画は補正を有界速度・加速度で追従 |
>| SSE を採用する方針（本番採用は検証条件） | Node `/api/stream`、Worker 認証付きストリーム中継、ブラウザ fetch ストリームを実装。H5 で承認済み Named Tunnel 経由の実通信・複数クライアント共有・切断復帰・長時間接続を検証済み。**ステージング試験 Worker のみ設定済みで、本番は未設定・未デプロイです** |
| 既存 HTTP API の維持 | `/api/live`・`/api/vehicles`・既存 SDK・認証境界・401/503・V-R08 fail-closed を維持。SSE 無効/障害時の fallback に使用 |
| mtr-utilities 4Hz 仕様維持 | MOD・mtr-utilities は変更なし（v0.3.0 のまま）。ブラウザ通常取得周期とは分離 |
>| Minecraft 停止中は60秒状態確認候補 | `SharedStreamHub` に statusProbe 契約を実装し、Node origin で読み取り専用 `mcww -s rail status --json` に接続。`stopped` は信頼できる statusProbe が明示した場合のみ採用し、60秒間隔へ切替。ポート接続失敗だけでは停止と断定しない。実機の running を確認、stopped/starting/running 遷移と停止中の上流取得抑制は隔離ローカル結合で確認（実 Minecraft 停止はプレイヤー在線のため未実施） |
| 閲覧者なしは上流取得停止 | SSE クライアント0でハブの全タイマー停止（live/vehicles/status/heartbeat）。Node HTTP はオンデマンドのみ。ブラウザはタブ非表示で SSE切断・fallbackタイマー停止 |
| タブ非表示停止 | `HybridStreamTransport.setActive(false)` が接続/タイマーを停止（`visibilitychange` 連動）。復帰時は新規接続で全量状態から再同期 |
| 1Hzは比較・診断用基準 | `?trainMode=measured` が Phase 6 Measured（1Hz＋補間）の明示診断用。`hybrid` からの自動フォールバックにはしない |

## 2. モジュール構成と責務

| ファイル | 責務 |
|---|---|
| `worker/public/routing/hybrid-train.js` | DOM 非依存。`evaluateBaselineProgress`（単一運行便の純粋な基準進捗評価）、`projectPointToRun`/`projectObservationToTrack`（有向 run への XYZ 投影・車体軸・車間・品質）、`HybridTrainEngine`（観測封筒・世代・鮮度・セッション・存在・同定・状態補正・履歴・RenderState・失効） |
| `worker/public/routing/hybrid-transport.js` | `parseTrainMode`、`SseEventParser`（境界・複数 data 行・コメント・最大イベントサイズ）、`HybridStreamTransport`（fetch ストリーム SSE 主系、401/停止・タブ非表示・バックオフ付き15秒 HTTP fallback、イベント上限） |
| `generator/stream_hub.mjs` | Node 側 `SharedStreamHub`。live/vehicles の独立15秒スケジュール、単調時計、遅延/重複サイクルのスキップ、複数クライアント共有取得、初期/再接続配信、heartbeat分離、有界キュー/低速クライアント切断、statusProbe（stopped/starting/running/degraded）、固定エラーコード、invalidate、クライアント0で全停止 |
| `generator/live_server.mjs` | 既存 `/api/live`・`/api/vehicles` を維持しつつ `GET /api/stream` を追加。`X-Live-Secret` 認証、SSE ヘッダー、`SharedStreamHub` 接続、バックプレッシャー `drain` 通知。visibility metadata ヘッダーを HTTP 応答へ付与。`GET /api/stream-stats`（`X-Live-Secret` 必須、集計値のみ）を H5 診断用に追加。既存の `getLiveMtrSnapshot`/`getLiveVehiclesResponse` のキャッシュ・single-flight・公開判定を再利用 |
| `generator/mcww_status_probe.mjs` | 読み取り専用 `mcww status --json` 実行アダプタ。最小環境・タイムアウト付きで実行し、`stopped`/`starting`/`running`/`degraded` に正規化。start/stop/autostop 等の変更操作は一切実行しない |
| `worker/src/index.ts` / `auth.ts` | `/api/stream` を既存 Cookie 認証必須に追加（未認証 401 JSON）。`LIVE_STREAM_UPSTREAM_URL` 未設定時は 404 `STREAM_DISABLED`。設定時は upstream へ `X-Live-Secret` で GET、`redirect:'manual'` で 3xx 拒否、成功時は `ReadableStream` をそのまま中継（バッファリングしない）。`STREAM_MAX_LIFETIME_SECONDS`（既定 `SESSION_TTL_SECONDS` または 3600）で接続寿命を制限し、再接続時に再認証。クライアント切断で上流 cancel。`/api/vehicles` は公開 allowlist metadata ヘッダーのみ転送。`DEFAULT_TRAIN_MODE` 設定時だけ認証済み index HTML に既定モードを注入（ステージング既定 Hybrid 用、本番未設定） |
| `worker/public/app.js` | `?trainMode=hybrid\|estimate\|measured` 切替、`DEFAULT_TRAIN_MODE` 既定対応、`HybridTrainEngine`/`HybridStreamTransport` 接続、15秒観測の `computeLiveTrains` 基準予測への適用、2D/3D/選択/追尾/詳細の共通 RenderState（既存描画モデルへ変換）、モード表示（`観測補正済み推定` / `推定（観測途絶）` / `推定`）。診断 `?hybridDiag=1` はエンジン/transport と実データ holdout 集計を返す。既存の Measured/Estimate 経路と回帰を維持 |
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

- `invalidateVisibility(reason)` で全観測トラックを即時消去し fail-closed。`setVisibilityPolicy` は生成・失効情報を更新します。
- Node の `live_vehicles` は public allowlist の実際の失効時刻・世代・epoch を応答結果に付与し、HTTP `/api/vehicles` は `X-Vehicle-Visibility-Generation` / `Epoch` / `Valid-Until-Ms` / `Valid-For-Ms` を返し、Worker は許可ヘッダーのみ転送します。SSE ハブの `visibility.validUntilMs` はイベント都度の一律TTLではなく、この実 allowlist 失効時刻に接続し、`validForMs` をキャッシュ再配信時にも再計算します。
- ブラウザは SSE / HTTP fallback の両経路で remaining validity から配送遅延・RTT・ローカル経過時間を控除して反映します。公開ポリシー失効後は古い観測で推定を継続せず、新しく権限ある未失効 visibility metadata を持つ有効な観測が到着した場合のみ復帰します（metadata 欠落・失効済みは `visibility_stale` / `visibility_expired` で拒否）。世代変更・公開判定失敗エラー時はクライアント側でも観測トラックを即時無効化します。
- Node 側の公開判定有効期限・世代・変更検知は既存 V-R08（取得・キャッシュ・応答境界の再検証、fail-closed）を維持し、SSE でも `getLiveVehiclesResponse()` の検証済み結果のみを配信します。接続済みであることを公開保証とみなしません。H5 実測では allowlist TTL 境界で一時的に `visibility_expired` が発生し、次サイクルの新有効観測で復帰することを確認しました。
- 401・ログアウト・Worker の接続寿命終了時はストリームを閉じ、ブラウザは `markAuthExpired()` で全依存状態を消去し `/auth/login` へ。予測を認証回避に使いません。
- SSE 鮮度: ハブはイベントに `ageUpperMs`（origin 年齢＋emit 遅延上界）と `deliveryAllowanceMs`（既定 250ms）を付与し、transport は計測した接続レイテンシを加算、ブラウザは受信後ローカル経過時間を加算した上で **2,000ms 上限**を維持します。H5 の 500ms 遅延注入でも受理を確認しましたが、高遅延時の恒常的な上限値は H6 で運用判断が必要です。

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
| `vehicles` | `vehiclesRevision`, `eventId`, `ageUpperMs`, `deliveryAllowanceMs`, `visibility:{generation,epoch,validUntilMs,validForMs}`, `payload`（既存 `/api/vehicles` スナップショット完全形） | 15秒周期の実車両観測。イベントごとの年齢上界。接続時の HTTP ヘッダー年齢を流用しない。`validUntilMs` は公開 allowlist の実失効時刻。`payload` は既存の厳密検証・公開フィルタ済み |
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
- Node の statusProbe は `mcww_status_probe.mjs` 経由で読み取り専用 `mcww -s rail status --json` を実行します（start/stop/autostop 等は実行しない）。`stopped` の場合は live/vehicles 通常取得を止め、statusProbe を60秒間隔のみ実行。`starting` は15秒間隔、`running` 復帰時に live/vehicles を再開。タイムアウト・解析失敗・不明状態は `degraded` とし、ポート失敗だけでは `stopped` にしません。`LIVE_STATUS_PROBE_DISABLED=true` はローカル試験用に無効化できます。実機 running と隔離ローカルでの stopped/starting/running 遷移を確認済みです。

### 4.4 ブラウザ transport・fallback

- `HybridStreamTransport` は `fetch` ストリーム（`fetch('/api/stream', {headers:{Accept:'text/event-stream'},credentials:'same-origin'})`）を使用。`SseEventParser` はチャンク境界・CRLF・複数 data 行・コメント・最大イベントサイズ超過を処理（超過は fail-closed で fallback へ）。
- SSE 接続失敗・404/503・非 SSE・ストリーム断・イベント過大時は **15秒 HTTP fallback** へ移行。`/api/live` と `/api/vehicles` を独立した単調時計スケジュール（初回位相をずらす）で取得し、前回完了後に15秒待つ方式ではないため周期が延びず、遅延時もバーストしません。失敗時は 15→30→60秒の有界バックオフ＋ジッター（最大25%相当）。SSE 接続中は HTTP fallback を並行実行しません。`?trainMode=hybrid` で 1Hz `/api/vehicles` を再開することはありません。
- SSE から fallback へ移行した後も `sseRetryAfterFallbackMs`（既定 120秒）で SSE 主系を再試行し、成功すれば HTTP fallback を停止して SSE に復帰します。H5 の実切断（staging origin 再起動）で fallback 15秒周期と約120秒後の SSE 復帰を確認しました。
- 接続時 401 は `onAuthExpired` で停止・ログイン誘導。タブ非表示は `visibilitychange` で接続/タイマー停止、復帰時は新規 SSE 接続（404なら fallback）。

## 5. 表示モード・切替・運用

| モード | URL（ログイン後に付与） | 取得 | 表示 |
|---|---|---|---|
| 既定（本番・Phase 6 互換） | なし（`DEFAULT_TRAIN_MODE` 未設定時） | 既存 Phase 6 動作（Measured 1Hz＋Live15秒 / 自動fallback） | 既存どおり |
| ステージング既定（Hybrid） | なし（staging main Worker は `DEFAULT_TRAIN_MODE=hybrid`） | SSE主系、障害時15秒 HTTP fallback（live/vehicles）、タブ非表示停止 | `観測補正済み推定` / `推定（観測途絶）` / `推定` |
| Hybrid | `?trainMode=hybrid`（または `?trainMode=hybrid&hybridDiag=1`） | 同上 | 同上。観測時刻の実測を現在の実測値と呼ばない。既存 UI の追尾・選択・詳細・2D/3D は共通モデルを利用 |
| Estimate | `?trainMode=estimate` | Live 15秒のみ（`/api/vehicles` なし） | `推定`。比較・安全な代替 |
| Measured（診断） | `?trainMode=measured` | Phase 6 実座標（1Hz＋補間）＋Live15秒 | `実座標`。明示診断用で、Hybrid からの自動 fallback にはしない |

- ログイン後はクエリが引き継がれないため、**ログイン完了後に URL へ `?trainMode=...` を付けて開く**（またはリロード）。ステージングではクエリなしで Hybrid、`?trainMode=estimate` / `?trainMode=measured` で比較可能。本番 Worker は `DEFAULT_TRAIN_MODE` 未設定のため既定は変更されていません。`?hybridDiag=1` 併用時のみ `window.__railMapHybridState()` でエンジン/transport と実データ holdout 集計（座標・IDなし）を取得可能です。
- Hybrid は `computeLiveTrains` の Estimate 基準出力（Boilerplate 拡張: `baselineDescriptor` 等）を再利用し、確認済み観測トラックのみ補正して同じ列車 UID のモデルを置換する。未確認・未対応トラックは補正にも二重描画にも使わない。既存の推定便表示と観測専用トラックの重複は、確認済み同一 UID 置換と一対一割当で回避しています。
- 2D/3D・選択・検索・追尾・詳細は既存の `getRenderableTrains()` を共有。Hybrid の車体形状は現時点では既存 `sampleTrainOnNetworkTrack` の均一車長モデルを再利用し、観測号車数・partial・品質はメタデータとして保持します（不均一車長の完全反映は未実装の制約）。観測補正による内部遅れを旅客案内の dev/発車時刻/ETA へ流用していません。

## 6. 設定・環境変数・ロールバック

| 対象 | 設定 | 既定 | 備考 |
|---|---|---|---|
| Node origin SSE | `LIVE_SSE_DELIVERY_ALLOWANCE_MS` | `250` | 暫定。H5 の 500ms 遅延注入でも受理。恒常上限は H6 で判断 |
| Node origin statusProbe | `MCWW_BIN`, `MCWW_SERVER`, `MCWW_STATUS_TIMEOUT_MS`, `LIVE_STATUS_PROBE_DISABLED` | `~/.local/bin/mcww`, `rail`, `3000`, 無効 | 読み取り専用 status のみ。試験用に無効化可 |
| Node origin 診断 | `GET /api/stream-stats` | — | `X-Live-Secret` 必須。クライアント数・取得回数・状態・RSS 等の集計のみ返す |
| Worker SSE 上流 | `LIVE_STREAM_UPSTREAM_URL` | 未設定 | 未設定時 `/api/stream` は 404 `STREAM_DISABLED`（ブラウザは15秒 HTTP fallback） |
| Worker SSE 寿命 | `STREAM_MAX_LIFETIME_SECONDS` | `SESSION_TTL_SECONDS` または `3600` | 接続を寿命で閉じ、再接続時に Cookie 再認証 |
| Worker 既定モード | `DEFAULT_TRAIN_MODE` | 未設定 | staging main のみ `hybrid`。未設定なら従来どおり Phase 6 互換。許可値 `hybrid` / `estimate` / `measured`。本番適用は [phase7-production-migration-plan.md](./phase7-production-migration-plan.md) の承認後 |
| Worker モード無効化 | `DISABLED_TRAIN_MODES` | 未設定 | カンマ区切り（例 `hybrid`）。無効化モードは選択されず Estimate へ安全フォールバック。Measured は明示指定で存続。H6 移行時の Hybrid 縮退用 |
| ブラウザ | `HYBRID_DEFAULTS` / `HYBRID_TRANSPORT_DEFAULTS` | 本文記載の暫定値 | `sseRetryAfterFallbackMs=120000` を含む。ゲイン・閾値・保持期間・バックオフは H6 承認まで確定仕様としない |

**ロールバック**: ① staging の既定を戻す場合は Worker の `DEFAULT_TRAIN_MODE` を削除して再デプロイ（本番は元々未設定）② Hybrid のみを無効化する場合は `DISABLED_TRAIN_MODES=hybrid` を設定して再デプロイ（Estimate fallback、Measured は存続）③ `LIVE_STREAM_UPSTREAM_URL` を削除して再デプロイすれば `/api/stream` は 404、既存 HTTP fallback と Estimate/Measured は影響なし ④ Node origin は SSE ルートを残してもクライアント/HTTP需要がなければ上流取得・タイマーは動かない ⑤ H5 の試験用 Named Tunnel と追加 CNAME は運用者承認済み撤去手順で削除（本番リソース・既存 DNS は変更しない）。本番移行の完全ロールバックは [phase7-production-migration-plan.md](./phase7-production-migration-plan.md) を参照。

## 7. H5 実施済み試験環境・結果・残課題

- 試験専用 Named Tunnel: `rail-map-staging-sse`（ID `c82bc502-3cef-4f68-852b-84a97e2d24b9`、Cloudflare 管理設定、systemd ユーザーサービス `rail-map-staging-sse-tunnel.service` で常時管理、4 connectors healthy）。
- 試験用ホスト名: `railmap-sse-staging.liquidcatmofu.dev`。運用者が CNAME `railmap-sse-staging` → `c82bc502-3cef-4f68-852b-84a97e2d24b9.cfargotunnel.com`（Proxied）を1件追加済み。エージェントは DNS を変更していません。
- Ingress: 上記ホスト → `http://127.0.0.1:8790`、catch-all `http_status:404`。origin は staging Node のみで、本番 8789・8888/8890/RCON 等へは接続しません。
- staging Worker: `rail-map-staging` は `LIVE_UPSTREAM_URL` / `LIVE_VEHICLES_UPSTREAM_URL` / `LIVE_STREAM_UPSTREAM_URL` を Named Tunnel ホストへ向け、`DEFAULT_TRAIN_MODE=hybrid`。auth/public-route filtering/R2 read-only を維持。`rail-map-staging-estimate` は `/api/live` のみ Named Tunnel、`/api/vehicles` 404 `VEHICLES_DISABLED`、`/api/stream` 404 `STREAM_DISABLED` を維持。
- 旧 Phase 6 quick Tunnel サービス `rail-map-staging-tunnel.service` は停止・無効化済み（ファイルはローカル履歴として残置）。本番 Worker・Node・Tunnel・DNS・R2・Minecraft 設定は未変更。
- H5 実測結果（詳細は [phase7-verification-and-manual-tests.md](./phase7-verification-and-manual-tests.md)）:
  - 既定 Hybrid/SSE/15秒観測補正/連続描画/3D、Estimate・Measured モード、実データ holdout（317サンプル、中央値・平均改善、p95は僅差で悪化）、複数クライアント共有取得（3クライアントで上流取得は3回/36秒）、10分長接続（RSS +2.5MB、FD/ソケット増加なし）、500ms 遅延注入、staging origin 再起動による SSE 切断→15秒 fallback→約120秒後 SSE 復帰、Cloudflare Free 使用量（H5 窓の staging 合計 544 requests）を確認。
  - mcww 読み取り専用 statusProbe は実機 running を確認。停止中60秒探索・取得抑制・starting/running 復帰は隔離ローカル結合で確認したが、**実 Minecraft の停止/再起動はプレイヤー在線（2人）のため未実施**。
  - Cloudflare 使用量・有料プラン変更なし。無料枠 100,000 requests/日に対し当日 24h 合計約 7,119 requests（H5 開始前比の増分は staging +533、本番は通常変動）。
- 未実施・残課題: 実 Minecraft 停止/再起動追従、1時間超の接続寿命試験、多数クライアント同時負荷、物理 GPU・人手操作回帰、P6-07 クライアント互換、公開 allowlist 世代変更の実 Cloudflare 強制、実データ高頻度真値による精度・停止検出遅れ評価。H6 で運用者が既定採用・調整値を判断します。
- 撤去手順: `rail-map-staging` の `LIVE_STREAM_UPSTREAM_URL`/`DEFAULT_TRAIN_MODE` を削除して再デプロイ → `rail-map-staging-estimate` の upstream を戻すか削除 → 試験用 `rail-map-staging-sse-tunnel.service` を停止・無効化し Tunnel を削除 → 運用者が追加 CNAME 1件を削除 → ローカル設定/秘密 envを削除。本番リソース・既存 DNS・R2・本番 Worker は変更しません。
