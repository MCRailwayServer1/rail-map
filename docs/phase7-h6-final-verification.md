# Phase 7 H6 最終検証・本番移行準備 完了報告

> **履歴文書（検証記録・現行仕様ではない）**: Hybrid/SSE の H6 検証・移行準備時点の記録です。現行仕様は [vehicle-position-estimation.md](vehicle-position-estimation.md) / [communication-spec.md](communication-spec.md)、分類は [verification-history.md](verification-history.md) を参照してください。

> **本番移行の実行結果（2026-12-17 追記）**: 運用者承認のもと本番移行を実行しました。Node origin `~/rail-map-prod/current` → `releases/85d89d1`、本番 Worker version `8483e3e5-7a96-4f4e-91f7-4128b75f0bab`、vars 4追加（secrets/Discord/R2/Tunnel 維持）、Node restart 実測停止0.102秒、集中監視20分（0〜1件の想定内初回競合を除き外部/認証/公開判定/サービス正常、本番 Cloudflare 112 req/0 error）。移行後監視中に Minecraft の自然停止を確認し、停止中 statusProbe・60秒周期・上流抑制・閲覧で自動起動なし・503応答を実機検証しました。詳細・バックアップ・ロールバック・未検証事項・手動確認項目は [phase7-production-migration-execution-record.md](./phase7-production-migration-execution-record.md) を参照。
>
> コード SHA: **`85d89d1`**（`feature/vehicle-live-api`。H6 修正: `bd5dd8c`, `86bd904`, `dedbcf1`, `85d89d1`）。検証日: 2026-12-17 JST（長時間計測 2026-12-16 16:13〜17:28 UTC）。実行環境・結果 JSON はローカル `~/minecraft/phase7-h6-20261217/`（0600、秘密・生座標・実車両 ID・非公開路線情報なし）。本番移行計画は [phase7-production-migration-plan.md](./phase7-production-migration-plan.md)。設計は [phase7-hybrid-train-and-sse.md](./phase7-hybrid-train-and-sse.md)、H5 までと手動試験は [phase7-verification-and-manual-tests.md](./phase7-verification-and-manual-tests.md)、Phase 6 は [phase6-integration-verification.md](./phase6-integration-verification.md) を参照。Phase 6 の記録は上書きしていません。

## 1. 採用仕様（確定候補）

| 項目 | 仕様 | 実装・検証値 |
|---|---|---|
| 既定描画モード | Hybrid | staging main / 本番移行計画で `DEFAULT_TRAIN_MODE=hybrid`（本番未反映） |
| 主通信方式 | SSE | `/api/stream`（Node 共有ハブ → Worker 認証付き中継） |
| live・vehicles 取得周期 | 各15秒 | `intervalMs=15000`、独立スケジュール |
| HTTP fallback | 各15秒 | 障害時のみ。SSE 復帰再試行 120秒 |
| 停止中の状態確認 | 60秒 | 読み取り専用 `mcww status --json` |
| 起動中の状態確認 | 15秒 | 同上 |
| 観測受理鮮度上限 | 2000ms | `ageUpperMs + deliveryAllowanceMs + 接続レイテンシ` 上限 |
| 観測途絶判定 | 20秒 | `observationLossMs=20000` |
| 観測補正保持上限 | 45秒 | `stateRetentionMs=45000` |
| 車両公開範囲 | public | MTR metadata の `hidden===false` のみ配信（fail-closed） |
| 閲覧者0人 | 上流取得・関連タイマー停止 | クライアント0で live/vehicles/status/heartbeat 停止 |
| 維持機能 | Estimate / Measured / 診断 | `?trainMode=estimate` / `measured`、`?hybridDiag=1`（明示時のみ）、`/api/stream-stats`（secret 必須） |

MOD v0.3.0 の 4Hz 更新仕様・Minecraft 設定・自動停止設定・Quadlet は変更していません。ゲイン・補正アルゴリズムの再設計は行っていません。

## 2. 自動テスト・型検査・コード整理

- `npm test`: **136 / 136 PASS、0 fail**（`node --test test/*.test.mjs`）
- `npm run typecheck`: 成功（`tsc -p worker/tsconfig.json --noEmit`）
- 追加・拡張テスト:
  - H6-03 遅延イベント防止: 古い sequence / duplicate sequence / 旧 session が可視性世代を巻き戻さず現在のトラックを消去しないこと、SSE `g0` と HTTP `0` の世代正規化。
  - H6-02 診断: hub の有界キュー上限・観測最大キュー統計、engine の `limits`・holdout 原因分類。
  - 移行縮退: `resolveInitialTrainMode`（`DEFAULT_TRAIN_MODE` / `DISABLED_TRAIN_MODES`）と Worker の認証済み HTML 注入。
- 整理:
  - 診断は `?hybridDiag=1` 明示時のみブラウザへ公開、`/api/stream-stats` は `X-Live-Secret` 必須、holdout は集計値のみ（生座標/IDなし）。
  - `DISABLED_TRAIN_MODES` で Hybrid のみを実行時に無効化可能（Estimate へ安全フォールバック、Measured は明示指定で存続）。
  - ビューアのキャッシュ更新のため `app.js?v=45`、`hybrid-train.js?v=2`、`hybrid-transport.js?v=2` に更新。
  - 一時デバッグコード・実データ・秘密情報はリポジトリに含まれないことをスキャン確認。

## 3. H6 各項目の判定

| 項目 | 判定 | 根拠・範囲 |
|---|---|---|
| H6-01 Minecraft ライフサイクル | **NOT_RUN（実機自然停止・起動未発生）/ PASS（隔離ローカル・自動）** | 75分の読み取り専用監視で `mcww` は running のまま（online 2→1、0人にならず停止・起動なし）、autostop は enabled/players_online で不変、閲覧による自動起動は検証機会なし。隔離ローカル結合で stopped 60秒・starting 15秒・running 復帰・停止中取得停止を PASS、session 変更時の旧観測破棄は自動テストで確認。自然停止・起動が発生しない場合は未検証記録とする指示に従い実機は NOT_RUN |
| H6-02 長時間稼働 | **PASS（75分・実 Cloudflare）** | 75.0分（4500.1秒）の実 Cloudflare ブラウザ接続、session 期限 3560.9秒で想定どおり login 再認証、63分時点の origin 再起動で fallback 2.0秒・観測復旧4.0秒・SSE 120.3秒復帰、engine/history/queue 有界、Worker 1063 requests/1 err（H6 全テスト窓）、リソース漏洩なし |
| H6-03 公開判定・認証 | **PASS（隔離ローカル障害注入＋実ブラウザ認証期限）** | 実 `worker/src/index.ts`＋実 `live_server.mjs`＋合成上流で allowlist 世代変更、metadata 失効/更新失敗、SSE invalidate、HTTP fallback 失効、復旧、認証失効、非公開非漏洩、遅延イベントを検証（下記 §4）。実ワールドの公開設定は未変更 |
| H6-04 既存機能・互換性 | **PASS（自動） / NO_RUN（旧クライアント・JourneyMap）** | 運用者の Hybrid 手動確認は「概ね問題なし」との記録。staging 実ブラウザで 2D/3D・選択・追尾・詳細・路線/駅情報・発車案内・乗換案内・プレイヤー表示・SDK・Estimate/Measured を確認。旧 Forge/MTR クライアント互換・JourneyMap は実クライアント環境未実施のため合格扱いにしない |
| H6-05 性能・通信効率 | **PASS（実測・合成・理論を区別して統合）** | 下記 §6。位置誤差・原因分類、SSE 配信量、閲覧者数と上流取得、停止中削減、Free 枠、Minecraft 追加負荷を整理 |

## 4. H6-03 公開判定・認証の障害注入結果

ローカル隔離スタック（実 Worker handler・実 `live_server.mjs`・合成 MOD/MTR 上流、実 Minecraft/実ワールド/本番/staging 不使用）。結果: `h6-visibility-auth-fault.json`、全 7 チェック PASS。

| シナリオ | 結果 |
|---|---|
| 公開フィルタ初期 | prompt public 1 台のみ確認。HTTP `/api/vehicles` と SSE payload の双方で非公開 ID・名称・座標の混入なし |
| allowlist 世代変更 | metadata に公開 route を追加 → ハブが `invalidate visibility_generation_changed` 送信 → 新世代 `g1` の vehicles 受理。旧トラック消去後に新観測で補正再開 |
| SSE 公開判定期限切れ・更新失敗 | metadata 503 + TTL 1200ms 失効 → hub が固定コード `VEHICLES_VISIBILITY_UNAVAILABLE` error と invalidate を送信 → engine は `visibilityStale=true`、トラック0、`predict` も0（古い推定を継続しない） |
| 正常復旧後の再受理 | metadata 復旧後の次周期で `visibilityStale=false`、トラック再生成・観測受理（recoveries 増加） |
| HTTP fallback 中の公開判定失効 | SSE 無効 Worker で fallback 動作中に metadata 失効 → 503 固定コードで engine 無効化・トラック0 → 復旧後の次15秒取得で再受理 |
| 認証失効 | `SESSION_TTL_SECONDS=4` で初期観測後にストリーム寿命切れ → fallback の 401 で `onAuthExpired` → `markAuthExpired()`、トラック0・authExpired true、再接続は 401 |
| 遅延イベントによる旧状態復活防止 | 自動テストで、遅延旧 sequence・duplicate sequence・旧 session が世代を巻き戻さず現在トラックを消去しないことを確認（修正 `bd5dd8c`）。SSE/HTTP 世代表記 `g0`/`0` の正規化も確認 |

実ブラウザの認証期限・再接続は H6-02 の75分長時間計測内でも確認しました（経過 3560.9秒で `/auth/login` へのリダイレクト（期待された `/api/live:401` と console error 1件、page error 0）を検知し、再ログイン後に同一テストを継続。制御した origin 再起動では fallback 2.0秒・観測復旧4.0秒・SSE 復帰 120.3秒を確認）。

## 5. H6-04 既存機能・互換性の確認

- 運用者手動確認: Hybrid 表示について概ね問題なしとの記録。個別未確認項目は自動合格扱いとしていません。
- staging 実ブラウザ自動確認 (`h6-browser-compat.json`): Hybrid 既定で HUD 準備完了・`観測補正済み推定`・SSE 1 本のみ、プレイヤー表示（`人:1`）・列車一覧 57・選択詳細（号車4）・追尾・3D（WebGL/overlay）・2D復帰、路線詳細（停車駅行あり）・路線一覧 67、駅検索→駅情報＋リアルタイム発車案内、乗換案内（2候補・LIVE）、SDK `/sdk/v1/live.js` 200（export 18、主要関数あり）、ズーム/パン/全体、Estimate（`推定`・`/api/live` のみ）、Measured（`実座標`・`/api/vehicles` 約1Hz）、UI エラー0。詳細カードのソースバッジは既存テンプレートが汎用 `推定` を表示していたため `trainSourceBadgeText(tr)` に修正（`bd5dd8c`）、再確認で `観測補正済み推定` 表示 （最終 staging deploy 後の再確認では、補正済み列車カード選択時に詳細カードも `観測補正済み推定`、未補正列車は `推定` を表示）。
- 旧 Forge/MTR クライアント互換（v0.2.1 クライアント等）と JourneyMap の実環境確認は **NOT_RUN**。Phase 6 P6-07 の未実施項目を継続し、今回の合格範囲に含めていません。
- 物理 GPU・人手操作（P6-14/16/17/18）は Phase 6 残課題として未変更。今回の自動確認は headless Linux Chromium（SwiftShader）です。

## 6. H6-02 長時間稼働（75分・staging 実 Cloudflare）

設定: `rail-map-staging.liquidcatmofu.dev` を headless Chromium でクエリなし既定 Hybrid として開き、75分間維持。63分時点で staging Node origin のみ意図的に再起動し、120秒 SSE 復帰を再確認。Minecraft は操作していません。結果: `h6-long-browser.json`、リソース前後: `h6-resource-before.json` / `h6-resource-after.json`、Worker 使用量: `h6-cf-before.json` / `h6-cf-after.json`。

### 6.1 接続・イベント・有界性

- 実ブラウザ 1 ページ（既定 Hybrid、SSE）を 75.0 分維持。認証期限で 1 回 `/auth/login` へリダイレクトされ（経過 3560.9秒、想定どおりの `/api/live:401`・console error 1件・page error 0）、再ログイン後に継続。ページインスタンスは 2。総 API リクエストは `/api/stream` 3（すべて 200）、`/api/live` 9（200×8、401×1）、`/api/vehicles` 8（すべて 200）。
- 通常時は transport mode は `sse` のみで HTTP fallback なし。63分時点で staging Node origin のみ再起動した制御テストでは、**2.0秒で fallback 検出、4.0秒で観測復旧、120.3秒で SSE 主系へ自動復帰**（fallback 中 live/vehicles 各8回、再接続後 HTTP fallback なし）。最終 transport は `mode=sse, fallback=false, streamOpen=true`、sseErrors=1（制御再起動のみ）。
- 有界性: 最大トラック数 **84 / 上限256**、最大履歴 **3 / 上限64**、保持 holdout サンプルは上限 **512** で頭打ち（総サンプル数 6,545、座標/ID保持なし）、最大送信キュー **0 bytes / 0件 / 上限256KiB**、slow client 切断0、hub errors 0。15秒周期の取得回数は origin 集計で 63分 pre 253/253、再起動後12分 post 37/37（合計 live 290・vehicles 290）、statusProbe 60.2秒中央値（通常時、再起動を除く最大62.2秒）。
- ブラウザ JS heap（`--enable-precise-memory-info`、1分サンプル74点）: インスタンス1（59.3分）は初回20.95MB→最終21.54MB、最小16.49MB / 最大43.51MB / 中央値26.44MB。再ログイン後のインスタンス2（15.1分）は17.64MB→37.47MB、最大43.81MB / 中央値29.12MB。全体最大 **43.81MB（約1.0% of 4.39GB limit）**、全体線形傾き -2.2MB/h、周期的なGC/再読込で有界（再ログインによりheapはリセットされるため単純な開始終了差は連続増加を意味しない）。

### 6.2 リソース（Node / cloudflared）

- Node origin は63分時点の制御再起動で PID が変わるため前後セグメントで記録:
  - 再起動前（約63分、PID 947082）: `process.memoryUsage().rss` 63.3MB→108.7MB（最大108.9MB、ウォームアップ後のプラトー）、heapUsed 11.9MB、systemd 消費 CPU 9.331s（約0.24% of 1 core）。FD 23、socket 4、thread 7 のまま。
  - 再起動後（約12分、PID 971781）: RSS 64.6MB→97.0MB、heapUsed 13.9MB、CPU 1.872s（約0.25% of 1 core、12.7分）。FD 23、socket 4、thread 7 のまま。事前後スナップショットでも origin FD 23・socket 4・thread 7 は不変、`maxQueuedBytesObserved=0`。
- cloudflared（75分間同一 PID 925935）: RSS 46,540→46,460KB（-80KB）、FD 11→11、socket 7→7、thread 13→13、CPU +7.375s（約0.164% of 1 core）、systemd memory 27.6→28.2MB（peak 29.1MB）。
- 注: 長時間計測の初期に H6-04 の staging ブラウザ確認（非制御の追加クライアント）が並行しましたが、origin の取得回数は 15秒共有スケジュールのまま（クライアント数倍にならず）、エラー0、FD/ソケット増加なし。

### 6.3 Worker リクエスト・CPU・エラー・Free 枠

- Cloudflare GraphQL（読み取り専用）: 長時間窓 16:13:07〜17:30:15 UTC の staging main は **627 requests / 1 invocation error / 115 subrequests**、CPU p50 579µs / p90 1,214µs。H6 全テスト+最終確認窓 16:13:07〜17:41:59 UTC では staging main **1,063 requests / 1 error / 255 subrequests**（CPU p50 604µs / p90 1,186µs）、staging estimate 0、本番 `rail-map` 605 requests/0 error/92 sub（通常トラフィックで本番未変更）。1件の invocation error は制御再起動/認証期限遷移に伴うストリーム切断時のもので、ブラウザは正常復旧し継続エラーなし。
- 終了時 24時間窓: 本番 `rail-map` 2,815 req / 2 err / 371 sub（開始前 2,376 からの通常増）、staging main 4,952 req / 2 err / 1,961 sub（開始前 3,889 から +1,063）、staging estimate 335 req / 0 err / 50 sub（変化なし）。アカウント 24h 合計約 **8,102 / 100,000 requests（約8.1%）** で余裕十分。アカウント購読は `Teams Free Base`（price 0）と既存 `R2 Paid`（price 0）のみで追加費用・有料プラン変更なし。

### 6.4 全閲覧者切断後の停止・再接続間隔

- 長時間テスト終了・全ブラウザ/検証クライアント切断後: origin `/api/stream-stats` は clientCount=0、timerActive=false、heartbeatActive=false、state=running、clientsAdded=clientsRemoved。上流取得・タイマー停止を確認。H5 の複数クライアント試験でも全切断後16秒間の取得増分0を確認済み。
- SSE 再接続間隔: H5（120.2秒）・H6（120.3秒）の2回とも実際の切断から SSE 主系復帰まで約120秒。fallback 中は live/vehicles を各15秒で継続し観測補正が継続（H6 では各8回/約2分）。120秒待機により再接続集中を抑えつつ2分以内に SSE 主系へ復帰できており、**現時点で短縮の必要はない**と判断（本番で切断頻度が高い場合のみ、fallback通信増16 req/クライアント/回を根拠に再検討）。

## 7. H6-01 Minecraft ライフサイクル

- 実施: 2026-12-16 16:13:16〜17:28:17 UTC の75分、`h6-lifecycle-monitor.mjs` が30秒間隔（150サンプル）で読み取り専用 `mcww -s rail status --json` と staging origin `/api/stream-stats` を記録（start/stop/autostart変更・プレイヤー切断なし）。結果: `h6-lifecycle-monitor.json`。
- 実測: `mcww` 状態は全サンプル **running**（online 2→1、0人在線にならず自然停止なし）。hub は `unknown→running`（初回接続）と制御 origin 再起動に伴う一時 `unknown→running` のみ。statusProbe は通常時 60.2秒中央値（範囲60.2〜62.2秒、再起動を除く）。`autostop` は全150サンプルで `enabled=true, stop_suppressed=false, reason=players_online`、mcww status 失敗0。閲覧クライアント接続中も Minecraft 状態に変化なし。
- **判定: 実機の自然停止・起動・停止中60秒確認・起動後自動復帰は発生機会がなく NOT_RUN（未検証として記録）**。プレイヤー在線中の停止/再起動禁止と自然発生待ちの指示に従いました。
- 代替根拠: 隔離ローカル結合（`h5-local-status-probe.json`、フェイク mcww＋別ポート live_server、実 Minecraft 不使用）で stopped 60秒 / starting 15秒 / running 復帰 / 停止中 fetchLive=0・fetchVehicles=0 / クライアント0タイマー停止を全チェック PASS。sessionId 変更時の旧観測状態破棄は自動テスト（`hybrid-train.test.mjs` H-07 系）で PASS。実機 running の statusProbe は staging H5/H6 で継続確認。閲覧操作による自動起動の否定と実 autostop 実行は、自然停止機会がなかったため実機では未確認です。

- プレイヤー接続中の停止・再起動は行っていません。`mcww` 自動停止設定・timer も変更していません。
- 実機 running の statusProbe（読み取り専用 `mcww -s rail status --json`）・話者なしの閲覧で自動起動しないことの確認方法は [phase7-production-migration-plan.md](./phase7-production-migration-plan.md) と手動試験案内に記載。
- 自然停止・起動が発生しなかった場合、実機ライフサイクルは NOT_RUN として記録し、隔離ローカル結合の stopped 60秒 / starting 15秒 / running 復帰 / 取得停止結果を補完根拠とします（前回 `h5-local-status-probe.json` 全チェック PASS）。

## 8. H6-05 性能・通信効率の統合

### 8.1 位置誤差（実機測定と合成を区別）

- **実データ（H5, 15秒 one-step holdout, n=317）**: 基準 Estimate 平均 27.32m・中央値 12.00m・p95 95.92m、Hybrid 平均 25.36m・中央値 7.55m・p95 99.12m、改善率 68.45%。中央値・平均は改善、p95 は僅差で悪化。
- **合成（駅間停止・再発車, n=1）**: 将来 75秒の実位置 450m に対し基準 750m、Hybrid 約 450m（誤差約 300m 改善）。実機精度保証ではありません。
- **H6 追加実データ分類 (`h6-accuracy-classification.json`)**: **339 サンプル**（195秒、SSE 1接続、観測間隔 min14,988 / median15,000 / max15,069ms、観測829処理・500確認、可視性失効2回は次観測で復帰）。基準 Estimate: 平均 24.46m・中央値 12.23m・p95 90.75m・最大 298.45m。Hybrid: 平均 22.90m・中央値 8.50m・p95 93.44m・最大 418.46m。改善 226/339（**66.67%**）。誤差区分: 30m以下 260、30〜100m 55、基準のみ >100m 10、Hybrid のみ >100m 11、両方 >100m 3（>100m は計24件、うち Hybrid のみ悪化11件が p95/最大を押し上げ）。重複タグとして前回状態が停車/駅間停止保持のサンプルが 91件、観測 age/gap・低投影品質・大位相オフセットのタグは0。中央値・平均は改善する一方、停車・再発車等の遷移で Hybrid 側の外れ値が残る傾向があり、ゲイン・停止判定の継続監視が必要です。
- 原因分類の枠組み: `observation_age_or_gap`（前回観測 age>1500ms または間隔>20s）、`stopped_motion`（前回が停車/駅間停止保持）、`low_projection_quality`、`large_phase_offset`（>15秒相当）、`both_models_large_100m`（基準・Hybrid 双方 >100m）、`baseline_large_100m_hybrid_ok`、`hybrid_large_100m_baseline_ok`、`moderate_30_100m`、`small_le_30m`。生座標・IDは保持しません。
- 高頻度真値・独立編成別・停車/遅延回復別の精度評価は未実施です。

### 8.2 通信量・取得回数・負荷

- **SSE 配信量（実測）**: H5 10分長接続（1クライアント, app-level）141 frames / 4,345,937 bytes（約7.2KB/s/クライアント相当、15秒 vehicles と 10秒 heartbeat 含む）。H6 75分ブラウザの origin 集計は §6。
- **閲覧者数に対する上流取得回数（実測）**: H5 3クライアント同時36秒で origin の fetchLive=3・fetchVehicles=3（クライアント数に関わらず共有）。H6 75分の取得回数は §6。SSE 1クライアントと HTTP fallback では後者がクライアントごとに 2 API/15秒を消費するため、閲覧者増加時の削減効果は SSE 共有で大きい。
- **サーバー停止中の削減（隔離ローカル実測）**: stopped 60秒+starting 15秒の間、fetchLive=0・fetchVehicles=0・statusProbes=2（60秒間隔）。通常 running の15秒周期なら同区間で live/vehicles 各約5回の取得機会があったため、停止/起動中は通常取得を100%抑制。実機の自然停止中データは §7。
- **理論値（10人4時間, APIのみ）**: Measured 1Hz+live15s 153,600 requests → 両API15秒 19,200 requests（1/8）。SSE はクライアントあたり接続1本＋再接続/1時間程度で、origin の live/vehicles 取得は閲覧者数に依存せず15秒ごと。静的アセット・R2 は別計上。
- **Minecraft への追加負荷**: MOD 内部4Hz仕様・Minecraft 設定・Quadlet は変更なし。origin の MOD External API `/api/vehicles` 取得は SSE ハブの15秒共有（クライアント0で停止）であり、Phase 6 Measured の閲覧者ごと約1Hz（Node キャッシュ250ms）より大幅に少ない。MTR `/api/live` は従来どおり15秒共有。statusProbe はローカル `mcww` 読み取りプロセスのみでゲームサーバー停止・起動・プレイヤー操作なし。
- **Cloudflare Free 枠**: H6 テスト窓（16:13:07〜17:41:59 UTC）は staging main 1,063 req / 1 err / 255 sub、CPU p50 604µs / p90 1,186µs、estimate 0 req、本番は通常トラフィック605 reqのみ。終了時 24h 合計は約 8,102 / 100,000 requests（約8.1%）、H5 時点からの staging 増分も約1,063と小さく余裕あり。追加有料プラン・追加 Tunnel/DNS なし（既存 `rail-map-live` Tunnel 再利用計画）。 追加有料プラン・追加 Tunnel/DNS なし。

## 9. 発見した問題と修正

1. **遅延イベントによる可視性世代巻き戻し・現行トラック消去の可能性**（`bd5dd8c`）: `ingestSnapshot` で sequence/session/capturedAt の拒否判定より前に可視性世代変更を適用していたため、遅延旧イベントが拒否されても現在トラックを消去・世代を巻き戻し得た。順序検証を可視性処理より先に移動し、`g0`/`0` の世代正規化を追加、回帰テストを追加。
2. **詳細カードの Hybrid ソース表示不整合**（`bd5dd8c`）: 詳細カードが常に汎用 `推定` を表示していたため `trainSourceBadgeText(tr)` に統一。再確認済み。
3. **本番移行の縮退手段不足**（`86bd904`）: Hybrid のみを無効化する実行時フラグ `DISABLED_TRAIN_MODES` とキャッシュ更新用アセット version 更新を追加。SSE 無効化は `LIVE_STREAM_UPSTREAM_URL` 削除で fallback へ移行可能。
4. **診断・有界性の可視化**（`bd5dd8c`）: hub のキュー上限/最大キュー観測値、engine の上限値、holdout 原因分類を集計に追加（生データなし）。
5. **既知の挙動（修正せず記録）**: allowlist TTL 境界で fail-closed により一時的に `推定` へ戻る場合がある（H5 で確認、次観測で復帰）。高遅延時の恒常的 `deliveryAllowanceMs=250` の妥当性は H6 以降も運用監視対象。詳細は [phase7-verification-and-manual-tests.md](./phase7-verification-and-manual-tests.md) §4/§5。

## 10. 未解決事項と本番運用への影響

- 実 Minecraft の自然停止・起動追従: H6 検証中75分は online 2→1 で自然停止・起動が発生せず H6-01 は NOT_RUN（隔離ローカルでは停止中60秒・取得停止・起動復帰を確認済み）。**本番移行後の集中監視中（2026-12-17 03:24 JST 頃）に通常運用で自然停止を実機確認**し、停止判定・60秒 statusProbe・上流取得抑制（初回競合1回を除く）・閲覧による自動起動なし・停止中503応答を確認しました（詳細は実行記録 §5.1）。自然な起動（プレイヤー再接続等）による starting 判定・起動後自動復帰・実再起動後の旧観測破棄は引き続き継続監視（NOT_RUN）です。
- 旧 Forge/MTR クライアント互換・JourneyMap は未検証。本番移行はサーバー MOD／Forge/JourneyMap を変更せず、クライアント影響は静的アセット/HTTP/SSE のみだが、必要なら移行後に既存クライアントで確認。
- 物理 GPU 人手評価（P6-14/16/17/18）は Phase 6 残課題。運用者による Hybrid 手動確認は概ね問題なしの範囲で、個別未確認項目は合格扱いにしていない。
- 高頻度真値・独立編成別精度・駅停車/遅延回復別誤差・Old route allowlist 変更の実運用検証は未実施。Holdout p95 は僅差で悪化しており、H6 以降も観測データで継続監視。
- 本番移行は Node origin/Worker のみで Minecraft/MOD/Tunnel/DNS/R2 は原則変更しない。Node 更新と Worker deploy 中の短時間の影響（<10秒想定）と、移行後の公開判定異常時の即時無効化手順を [phase7-production-migration-plan.md](./phase7-production-migration-plan.md) に定義。

## 11. 本番移行計画・ロールバック（要約）

詳細は [phase7-production-migration-plan.md](./phase7-production-migration-plan.md)。要点:

- 現行本番: Worker `rail-map` version `0051a407...`（`cdd6996`）、Node origin PID 603498（旧コード、`/api/live` のみ）、既存 Tunnel `rail-map-live`（`railmap-live.liquidcatmofu.dev` → 127.0.0.1:8789）。Tunnel/DNS 再利用で追加リソース不要。
- 更新順序: バックアップ → 専用リリースディレクトリ（baseline `cdd6996` / target `85d89d1`）準備 → Node env/unit 更新＋Node 再起動（1〜3秒、既存 Worker は旧版のため影響最小）→ Worker deploy（`--keep-vars`、新 vars 4件、secrets/Discord/R2 維持）→ 疎通・認証・公開判定検証。
- 予想停止: Node 1〜3秒＋Worker deploy 数秒、体感 <10秒。Minecraft 再起動・MOD 再配置なし。
- 即時対応: 公開判定異常は `MTR_UTILITIES_API_URL` 除去＋Node 再起動で `/api/vehicles` 無効化（SSE 観測も invalidate）、必要なら Worker rollback。Hybrid のみ無効化は `DISABLED_TRAIN_MODES=hybrid`（Estimate fallback、Measured 存続）。SSE のみ無効化は `LIVE_STREAM_UPSTREAM_URL` 除去で15秒 HTTP fallback。
- 完全ロールバック: Worker は `wrangler rollback 0051a407-be04-4547-bc98-b1521e941372 --name rail-map --yes`（旧 assets/コード/設定へ）。Node は `~/rail-map-prod/current` シンボリックリンクを baseline `cdd6996` リリースへ戻し、バックアップした `live.env` 復元・再起動（旧コードで `/api/live` のみ、`/api/vehicles`/`/api/stream` 404 を確認）。Tunnel/DNS/Minecraft は元々未変更。
- ロールバック判断条件: 非公開データ漏洩疑い、認証境界破綻、Node 起動失敗/持続的 5xx、観測更新停止、重大描画不具合、Free 枠/CPU 異常、30分以内に復旧見込みなし等。

## 12. ステージング環境

- `rail-map-staging.liquidcatmofu.workers.dev`（main Worker version `4f13f2c2-7a19-4eaf-9025-a57c9e56a2e2`）、`rail-map-staging-estimate.liquidcatmofu.workers.dev`（version `f23b81c6-2a02-4ddf-abd7-8ba7d278ccef`）、`rail-map-staging-live.service`、`rail-map-staging-sse-tunnel.service` は最終コードを反映して稼働維持（今回撤去しない）。手動確認用の URL・モード・認証情報パスは [phase7-verification-and-manual-tests.md](./phase7-verification-and-manual-tests.md) §9 を継続。
- 本番安定後の撤去計画は [phase7-production-migration-plan.md](./phase7-production-migration-plan.md) §7 に記載。Named Tunnel・CNAME は運用者承認後に撤去し、エージェントは DNS を変更しない。

## 13. 最終コミット・テスト・push・本番反映可否

- コードコミット（`feature/vehicle-live-api`, push 済み）: `bd5dd8c`（可視性順序・診断・詳細ラベル）、`86bd904`（縮退フラグ・キャッシュ version）、`dedbcf1`（holdout 原因分類）、`85d89d1`（index asset 順序修正）。文書コミットは本書・移行計画・手順更新。
- テスト: `npm test` **136/136 PASS**、`npm run typecheck` 成功。H6-03 統合 7/7 PASS、H6-04 実ブラウザ自動確認 PASS（旧クライアント/JourneyMap は NOT_RUN）、H6-02 75分実測 PASS、H5 回帰 133件は維持。
- **本番反映可否の推奨判断**: **条件付き GO（本番反映可と推奨）**。H6-02（75分長時間・再接続120.3秒・停止中/切断復旧・有界性・Worker使用量）、H6-03（公開判定・認証・遅延イベント防止）、H6-04（既存機能自動回帰、Hybrid 手動確認は概ね問題なし）、H6-05（実測統合・Free枠余裕）に本番を止める重大不具合はありません。条件: ①運用者承認後に [phase7-production-migration-plan.md](./phase7-production-migration-plan.md) のバックアップ・専用リリースディレクトリ・段階移行・即時縮退/完全ロールバック手順を実施、②移行後15〜30分の監視に加え、実機の自然停止・起動（H6-01）と旧 Forge/MTR・JourneyMap 互換（P6-07）を通常運用で確認、③Holdout p95/最大の外れ値（停車・再発車遷移）と物理GPU/人手評価は継続監視・別途評価。実機停止/起動が未検証である点を本番リスクとして受容できない場合は、プレイヤー不在時の自然停止機会を待って H6-01 を追加確認してから移行してください。
