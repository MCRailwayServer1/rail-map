# Phase 7 検証記録・手動試験案内（H0〜H6 / H-01〜H-11）

> **履歴文書（検証記録・当時手順・現行仕様ではない）**: H0〜H5 の検証結果・手動試験案内の記録です。現行仕様は [vehicle-position-estimation.md](vehicle-position-estimation.md) / [communication-spec.md](communication-spec.md)、分類は [verification-history.md](verification-history.md) を参照してください。

> コード SHA: `aff910d`（H5 時点。H6 最終コードは `85d89d1`）。2026-12-16 JST（H5 実測 2026-12-16 13:45〜14:09 UTC）。**H5 時点の記録**であり、H6 最終検証・長時間計測は [phase7-h6-final-verification.md](./phase7-h6-final-verification.md)、移行計画は [phase7-production-migration-plan.md](./phase7-production-migration-plan.md)、本番移行実行結果は [phase7-production-migration-execution-record.md](./phase7-production-migration-execution-record.md)、Phase 6/7 統合索引は [phase6-phase7-verification-summary.md](./phase6-phase7-verification-summary.md) を参照。2026-12-17 に本番移行（Node `85d89d1`・Worker version `8483e3e5-7a96-4f4e-91f7-4128b75f0bab`）を実行済みです。設計・契約は [phase7-hybrid-train-and-sse.md](./phase7-hybrid-train-and-sse.md)。Phase 6 の検証記録・総合判定は上書きしていません。

## 1. 実行環境・テスト結果

| 項目 | 値 |
|---|---|
| rail-map | `feature/vehicle-live-api` @ `aff910d`（H5 前提修正 `c7c1318` を含む） |
| mtr-utilities | `feature/external-api-v1` @ `1d4631d`（変更なし、v0.3.0 の 4Hz 仕様維持） |
| Node / npm | Node.js `v26.15.0` / npm `11.21.3` |
| `npm test` | **133 / 133 pass、0 fail**（既存 103 件維持＋Phase 7 新規 30 件） |
| `npm run typecheck` | 成功 |
| ブラウザ自動検証環境 | headless Chromium 156（Playwright core 1.64.1、SwiftShader/headless、1440×900、物理 GPU ではない）、`LD_LIBRARY_PATH=/tmp/opencode/chrome-libs` |
| ステージング環境 | `rail-map-staging`（main）と `rail-map-staging-estimate` を再利用。Named Tunnel `rail-map-staging-sse` / `railmap-sse-staging.liquidcatmofu.dev`、Node origin `127.0.0.1:8790`、systemd `rail-map-staging-live.service` / `rail-map-staging-sse-tunnel.service` |
| Cloudflare / 本番 / Minecraft | 本番 Worker `rail-map`、本番 Node 8789、本番 Tunnel、既存 DNS、R2 書き込みは未変更。Minecraft の停止・再起動・プレイヤー切断・auto-stop 設定変更は未実施（実測時 online 2）。R2 は参照のみ |

新規・拡張テスト:

- `test/phase7-h5-prefix.test.mjs`: 公開 allowlist 失効・新有効観測での復帰・metadata 欠落/失効時の fail-closed、世代変更、SSE 配送遅延（サーバー許容＋接続レイテンシ）と 2 秒上限、HTTP fallback の visibility ヘッダー/固定エラー/Worker 転送、ハブの実 allowlist 失効時刻接続、`live_vehicles` メタデータ、読み取り専用 `mcww` statusProbe の引数・正規化・異常時 degraded、`/api/stream-stats` の認証境界。
- 既存拡張: `hybrid-train.test.mjs` に実データ用 holdout 集計検証、`hybrid-transport.test.mjs` に fallback 後の SSE 主系再試行、`stream-worker.test.mjs` に `DEFAULT_TRAIN_MODE` の HTML 注入（設定時のみ・認証必須・未設定は非注入）。

## 2. 段階別判定（H0〜H6）

| 段階 | 状態 | 根拠・範囲 |
|---|---|---|
| H0 基準予測の純粋化・観測/描画時刻/ID契約分離 | **PASS（合成・ローカル・H5実通信）** | `evaluateBaselineProgress` 純粋関数、観測受理と鮮度の分離、既存 103 テスト維持。全 133 テスト成功 |
| H1 有向経路索引・投影・同定・品質 | **PASS（合成・ローカル・H5実データ）** | 投影・車間・軸・split run・未解決理由、一対一割当・曖昧保留・継続追跡。H5 実データ 625 観測処理で 543 確認/4 暫定/75 未対応/1 拒否（visibility_expired）、実路線全正解率・大幅遅延の正解率は未実施 |
| H2 状態補正・停止/進捗管理・描画平滑化・feature flag | **PASS（合成・ローカル・H5実通信）** | 15秒周期、age/RTT、停止保持/再発車、観測途絶/保持期限、RenderState 有界追従、真の不連続スナップ。H5 で staging 既定 Hybrid（`DEFAULT_TRAIN_MODE=hybrid`）と 2D/3D 切替を確認。物理 GPU 人手評価は未実施 |
| H3 15秒観測で Hybrid 結合・予測精度比較 | **PASS（合成・ローカル・H5実データ holdout）** | ローカル合成 holdout で遅延/停止時の改善を確認。H5 実データは 15秒 one-step holdout 317 サンプル（§5）。高頻度真値・独立編成別・停止検出遅れは未取得 |
| H4 SSE 共有配信・停止/不在時抑制・HTTP fallback | **PASS（ローカル・合成・H5実通信）** | Named Tunnel 経由の実 SSE、3クライアント共有取得、接続0でタイマー停止、15秒 HTTP fallback、切断→fallback→SSE 復帰、500ms 遅延、10分長接続を実測。停止中抑制は隔離ローカルで確認、実 Minecraft 停止は未実施 |
| H5 承認済み Named Tunnel 試験環境で統合検証 | **PASS（実通信・制約付き）** | 本節 §3〜§7。Quick Tunnel は使用せず、Named Tunnel・実 staging Worker・実 MOD/MTR 公開車両・実 mcww status（running）で検証。実 Minecraft 停止/再起動はプレイヤー在線のため未実施（§8 の未実施項目） |
| H6 最終検証・本番移行準備 | **完了（H6-01 実機自然停止のみ NOT_RUN）/ 本番移行は承認待ち** | H6-02 75分実 Cloudflare、H6-03 隔離障害注入 7/7、H6-04 実ブラウザ自動回帰、H6-05 実測統合。H6-01 は online 2→1 で自然停止なしのため NOT_RUN（隔離ローカル PASS）。詳細・移行計画・ロールバックは [phase7-h6-final-verification.md](./phase7-h6-final-verification.md)。本番未変更 |

## 3. H5 実施環境・構成

### 3.1 リソース

| 対象 | 設定・結果 |
|---|---|
| Named Tunnel | `rail-map-staging-sse`、ID `c82bc502-3cef-4f68-852b-84a97e2d24b9`、config_src `cloudflare`、status `healthy`（4 connections） |
| ホスト名 / DNS | `railmap-sse-staging.liquidcatmofu.dev`。運用者が CNAME `railmap-sse-staging` → `c82bc502-3cef-4f68-852b-84a97e2d24b9.cfargotunnel.com`（Proxied）を追加。エージェントは DNS を変更していません。DoH で A/AAAA 解決と `/healthz` 200 を確認 |
| Tunnel ingress | `railmap-sse-staging.liquidcatmofu.dev` → `http://127.0.0.1:8790`、catch-all `http_status:404`。本番 8789・8888/8890/RCON には接続しない |
| systemd | `rail-map-staging-sse-tunnel.service`（enabled/active）、`rail-map-staging-live.service`（active、origin 8790）。旧 `rail-map-staging-tunnel.service` は停止・無効化（quick tunnel ファイルはローカル履歴として残置） |
| staging main Worker | `rail-map-staging` version `c7e1dd0c-96d7-4809-88de-3f68a26a1a8e`。`LIVE_UPSTREAM_URL=https://railmap-sse-staging.liquidcatmofu.dev/api/live`、`LIVE_VEHICLES_UPSTREAM_URL=.../api/vehicles`、`LIVE_STREAM_UPSTREAM_URL=.../api/stream`、`DEFAULT_TRAIN_MODE=hybrid`。既存 auth/公開フィルタ/R2 読み取りを維持 |
| staging estimate Worker | `rail-map-staging-estimate` version `57b027bc-d91d-4443-a62b-663540304edb`。`LIVE_UPSTREAM_URL=.../api/live` のみ。認証後 `/api/vehicles` は `404 VEHICLES_DISABLED`、`/api/stream` は `404 STREAM_DISABLED` を維持 |
| 認証情報 | Phase 6 のローカルファイル `~/minecraft/phase6-20261216/cloudflare-staging/operator-manual-test-credentials.txt`（0600）を継続使用。値は文書・出力・Git に含めていません |

### 3.2 H5 前提修正・追加（commit `c7c1318`, `aff910d`）

- SSE `visibility.validUntilMs` を公開 allowlist の実失効時刻へ接続し、キャッシュ再配信でも `validForMs` を再計算。
- 公開ポリシー失効後は、新しく権限ある未失効 visibility metadata を持つ有効観測でのみ復帰。metadata 欠落・失効済みは fail-closed。HTTP fallback にも同じ generation/epoch/expiry ヘッダーと固定エラーコードの無効化を導入。
- SSE 鮮度はイベントの `ageUpperMs` にサーバー許容値（既定 250ms）＋計測した接続レイテンシ＋受信後ローカル経過時間を加算し、2,000ms 上限を維持。
- 読み取り専用 `mcww -s rail status --json` を Node origin の statusProbe に接続（start/stop/autostop は実行しない）。`stopped` 60秒間隔・`starting` 15秒間隔・`running` 復帰で通常取得再開。
- Worker の `DEFAULT_TRAIN_MODE` 設定時のみ認証済み index HTML に既定モードを注入（ステージング main のみ `hybrid`、本番未設定）。`?trainMode=estimate` / `measured` で比較可能。
- fallback 移行後 `sseRetryAfterFallbackMs=120000` で SSE 主系を再試行して復帰。Node origin に `X-Live-Secret` 必須の集計診断 `/api/stream-stats` を追加。Hybrid エンジンに座標/IDを保持しない one-step holdout 集計を追加。

### 3.3 疎通・認証・公開フィルタ確認（H5 worker smoke）

- `railmap-sse-staging.liquidcatmofu.dev/healthz` 200、`/api/live`・`/api/stream` は secret なし 403。Tunnel 経由 `/api/stream` は認証後に status `running`（実 mcww）→ live → vehicles を受信。
- staging Worker: 未認証 `/api/stream` は 401 JSON、ログイン後 `/` は `DEFAULT_TRAIN_MODE="hybrid"` 注入済み HTML 200。`/api/live` 200（`source=mtr4`, 47 routes）、`/api/vehicles` 200（80 vehicles, `X-Vehicle-Age-Ms=112`、visibility generation/epoch/valid-for ヘッダーあり）。estimate Worker は `/api/live` 200、`/api/vehicles` 404 無効維持。
- 公開フィルタ・厳密検証・既存 V-R08 fail-closed は既存テスト群 133 件で維持。H5 でも公開車両のみのスナップショットを処理しています（生座標・実車両ID・非公開路線は保存していません）。

## 4. H5 実通信・ブラウザ検証結果

結果 JSON はローカル `~/minecraft/phase7-h5-20261216/results/`（0600、秘密・生座標・実車両 ID・非公開路線情報なし）に保存。スクリプトは同 `scripts/`。

### 4.1 既定 Hybrid・15秒観測補正・連続描画・モード比較（`h5-browser-default-modes.json`）

- クエリなし通常 URL（ログイン後 `/`）: バッジ `● 観測補正済み推定 列車:79 人:2`、リクエストは `/api/stream` 1 回のみ、console/pageerror 0。`?hybridDiag=1`（trainMode 指定なし）でも `trainMode=hybrid`。
- Hybrid 実ブラウザ 129.25 秒計測（観測 8 スナップショット受理、1 拒否 `visibility_expired`、625 観測処理、543 確認/補正、4 暫定、75 未対応）:
  - transport: SSE 1 接続・sseEvents 31・sseErrors 0・fallbackLive/Vehicle 0。ページの API は `/api/stream` 1 件のみ（`/api/live` 0、`/api/vehicles` 0、1Hz なし）。
  - バッジは 26/26 サンプルで非空、主に `観測補正済み推定`。allowlist TTL 境界で一時的に `推定`（fail-closed 失効）を 1 サンプル記録し、次サイクルで復帰（`visibilityInvalidations=3`, `visibilityRecoveries=2`）。
  - 連続描画: 7,594 frame / 126.59 秒、平均 **59.98 fps**、p50 16.7ms / p95 16.7ms / p99 16.8ms / max 66.7ms、500ms 超ギャップ 0。
  - 3D 切替後も `mode-3d=true`、`trainMode=hybrid`、transport SSE、バッジ `観測補正済み推定`、console/pageerror 0。
- Estimate 比較（`?trainMode=estimate`）: バッジ `● 推定 列車:81 人:2`、`/api/live` 1 回、`/api/vehicles` 0、`/api/stream` 0、エラー 0。
- Measured 比較（`?trainMode=measured`、5秒）: バッジ `● 実座標 列車:78`、`/api/live` 1 回、`/api/vehicles` 5 回（約1Hz）、`/api/stream` 0、エラー 0。

### 4.2 複数クライアント共有取得（`h5-multiclient.json`）

- 認証済み SSE クライアント 3 本を staging Worker 経由で 36 秒同時接続。origin 集計の増分は **fetchLive=3、fetchVehicles=3、heartbeats=3、errors=0**（クライアント数倍にならない）。
- 3 クライアントは同一の vehicles event ID（`vehicles-3`, `vehicles-4`, `vehicles-5`）と live revision（2,3,4,5）を受信。vehicles 受信時刻は約 15 秒間隔（13:48:04 / :19 / :34 UTC）、各クライアント約 349KB。
- 全クライアント切断後 16 秒間: clientCount 0、timerActive=false、heartbeatActive=false、fetchLive/fetchVehicles/statusProbes の増分 0。クライアント0で上流取得・タイマー停止を確認。

### 4.3 500ms 遅延注入（`h5-browser-latency.json`）

- CDP で 500ms レイテンシを設定して新規接続。SSE 主系 1 接続のみ、フォールバック 0、エラー 0。
- 観測 2 件を受理（拒否 0、補正 131）。`lastIngest.ageUpperMs` は **910.7ms / 890.5ms**（サーバー許容 250ms＋計測接続レイテンシ＋age を含む上界、2,000ms 未満）。バッジは `観測補正済み推定`。

### 4.4 実切断・HTTP fallback・SSE 主系復帰（`h5-browser-origin-restart.json`）

- ブラウザ接続中に staging Node origin のみを `systemctl --user restart rail-map-staging-live.service`（Minecraft は停止・再起動していない）し、SSE を実際に切断。
- 1.6 秒後に transport が fallback へ検出（SSE close、sseErrors 1、`○ 取得停止` を一時表示）。2.6 秒後には fallback `/api/vehicles`/`/api/live` で観測受理（accepted, ageUpper 305.9ms）し復旧。
- fallback 中の HTTP は `/api/live` 8 回・`/api/vehicles` 8 回、最小間隔 15,046ms / 15,091ms、最大 15,246ms / 15,129ms（15 秒周期、1Hz なし）。
- **120.2 秒後**に SSE 主系へ自動再試行・再接続（sseConnects 2 / sseOpenCount 2、mode `sse`、fallback false）。最終状態は `観測補正済み推定`、`snapshotsAccepted=10`、拒否 0、補正 618、liveFresh true、console/pageerror 0。再接続後の HTTP fallback リクエストは 0。

### 4.5 10分長接続・リソース（`h5-long-connection.json`, `h5-resource-before-long.json`, `h5-resource-after-long.json`）

- 認証済み SSE 1 本を Named Tunnel 経由で **600.4 秒**維持。受信: live 41、vehicles 40、heartbeat 59、status 1、error/invalidate 0、合計 141 frames / 4,345,937 bytes。
- 間隔: vehicles min 14,944ms / p50 15,000ms / p95 15,032ms / max 15,051ms、heartbeat p50 10,001ms / p95 10,004ms / max 10,207ms、最大イベントギャップ 10,207ms（heartbeat）。再接続なし。
- リソース（10分前後、origin PID 929544・tunnel PID 925935、テスト全体が同時進行）:
  - Node origin: proc RSS **103,656 → 106,216 KB（+2,560KB, +2.5%）**、VmHWM 104,948 → 107,912KB、FD 23 → 23、socket 4 → 4、thread 7 → 7、CPU +1,304ms（約0.22% of 1 core）。`process.memoryUsage().rss` 105.9MB → 108.4MB、heapUsed は 13.8MB → 11.7MB。
  - cloudflared tunnel: proc RSS 40,812 → 37,688KB（減少）、FD 11 → 11、CPU +1,007ms。メモリリーク・FD 増加の兆候なし（10分・1接続の範囲）。

### 4.6 停止/起動追従・停止中取得抑制

- **実 staging**: origin の statusProbe が読み取り専用 `mcww -s rail status --json` を実行し、実機 `running`（online 2）を取得。SSE status イベント `state=running, reason=minecraft_running`、`/api/stream-stats` で `statusProbeConfigured=true`。Minecraft の停止・再起動・プレイヤー切断・auto-stop 変更は行っていません。
- **隔離ローカル結合** (`h5-local-status-probe.json`, フェイク mcww 実行ファイル＋別ポートの live_server、実 Minecraft 不使用): `stopped` 初期で statusProbes 1・fetchLive 0・fetchVehicles 0、60秒後に `starting`（fetch 0 のまま）、15秒後に `running` へ遷移して fetchLive 1、さらに 2秒後に fetchVehicles 1 を確認。status イベント遷移 unknown→stopped→starting→running、クライアント切断後に timer/heartbeat 停止。全チェック true。
- 実機の本番停止・再起動追従と停止中リクエスト抑制の実測は、プレイヤー在線（2人）の制約により未実施です（§8）。

## 5. 15秒予測精度（実データ one-step holdout）

- 定義: ある確認済みトラックについて、前回観測時点の Hybrid 状態からの予測位置を「次の実観測時刻」へ進め、次の実観測の投影位置に対する誤差を、同じ時刻の基準スケジュール位置との誤差と比較（1ステップ・約15秒先、座標/IDは保存せず集計のみ）。
- H5 実データ（`h5-browser-default-modes.json`）: **317 サンプル**、観測間隔 min 14,892ms / median 14,995ms / max 15,013ms。
  - 基準 Estimate: 平均絶対誤差 **27.32m**、中央値 12.00m、p95 95.92m、最大 488.77m。
  - Hybrid: 平均絶対誤差 **25.36m**、中央値 **7.55m**、p95 99.12m、最大 473.58m。
  - Hybrid が基準以下の誤差だった割合: **217/317（68.45%）**。
- 解釈: 中央値は約 37% 改善、平均は約 7% 改善した一方、p95 は僅かに悪化（+3.2m）、外れ値も残存。実データの遅延・停止パターンに対する暫定ゲインの効果は限定的であり、H6 でゲイン/停止判定・外れ値対応を検討する必要があります。高頻度真値・独立編成数・駅停車/駅間停止別の精度は未取得です。

## 6. ローカル既存結果（H0〜H4、再掲）

- ローカル実ブラウザ（実 MOD/MTR・実 Worker アダプタ、headless Chromium）で SSE 主系 `/api/stream` 1 接続・HTTP 0、fallback 時は live/vehicles 各 2 回/計測窓（1Hz なし）、バッジ `観測補正済み推定`、3D 切替成功、console/pageerror 0。既存 Phase 6 ブラウザ回帰（`browser-test.mjs`）passed:true。
- 合成 holdout（`test/hybrid-train.test.mjs`）: 駅間停止・再発車パターンで、補正に使わない将来 75秒時点の実位置 450m に対し基準 750m、Hybrid 約 450m（誤差改善）。
- H0〜H4 の単体/結合テストは上記 133 件に含まれています。

## 7. Cloudflare 使用量・Free 枠・プラン

2026-12-16 13:45:41 UTC（H5 開始前）と 14:09:15 UTC（H5 テスト終了後）に Cloudflare GraphQL を読み取り専用で取得（`cf-usage-before.json` / `cf-usage-after.json`、ローカル 0600）。

| 対象（24時間窓） | 開始前 | 終了後 | 増分 |
|---|---:|---:|---:|
| `rail-map`（本番 Workers、通常トラフィック含む） | 3,519 req / 2 err / 547 sub | 3,587 req / 2 err / 563 sub | +68（本番リソースは未変更） |
| `rail-map-staging`（main） | 2,664 req / 0 err / 1,447 sub | 3,197 req / 1 err / 1,666 sub | +533 |
| `rail-map-staging-estimate` | 331 req / 0 err / 49 sub | 335 req / 0 err / 50 sub | +4 |

- H5 テスト窓（13:45:41〜14:09:15 UTC）: staging main **540 requests** / 1 invocation error / 219 subrequests、CPU p50 925µs・p90 2,029µs。staging estimate 4 requests。本番 48 requests は通常トラフィック（エージェントは本番未変更）。staging 合計 **544 requests**。
- 1 件の staging main error は H5 中の強制 SSE 切断（origin 再起動）またはクライアント中断に伴うものと見られますが、ブラウザ側は fallback/再接続で復旧し console/pageerror 0、その後の継続エラーなし。
- Workers Free はアカウント共有 100,000 requests/日。終了時 24h 合計 約 7,119 requests（約 7.1%）。H5 増分 544 は 1 日枠の約 0.54%、事前上限 5,000 requests を十分下回る。追加費用・有料プラン変更なし。アカウント購読は `Teams Free Base`（price 0）と既存 `R2 Paid`（price 0）のみ確認。R2 書き込み・追加サービスなし。

## 8. 未実施・制約・残課題

- **実 Minecraft 停止/再起動追従・実停止中取得抑制**: 実測時にプレイヤー 2 人在線のため、`mcww` による停止/再起動・プレイヤー切断は実施していません。隔離ローカル結合（フェイク mcww）で statusProbe の stopped 60秒・starting 15秒・running 復帰・取得抑制・クライアント0停止を確認済みです。プレイヤー不在時に別途運用者承認のうえ実施が必要です。
- **長時間・高負荷**: 10分・1接続は確認済みですが、Worker の 1時間接続寿命、1時間超安定性、多数クライアント（>3）同時負荷、slow client の実 Cloudflare 挙動は未実施です（slow client/有界キューは単体テストで確認）。
- **物理 GPU・人手操作回帰**: P6-14/16/17/18、2D/3D 追尾詳細の物理 GPU 評価、P6-07 クライアント互換は Phase 6 からの残課題で未実施。H5 は headless SwiftShader の自動検証です。
- **公開 allowlist 世代変更の実 Cloudflare 強制**: 実 allowlist の TTL 失効・次観測復帰は観測しましたが、世代変更（allowlist 内容変更）の実上流操作は行っていません（単体/結合テストで確認）。実機の時計差・長時間ジッター上限の最終確定も H6 判断事項です。
- **精度**: 高頻度真値・独立編成数・駅停車/駅間停止/遅延回復別の精度、停止検出遅れ、対応正解率の人手検証は未取得です。実データ one-step holdout の p95 は基準より僅かに悪化しています。
- **通信量**: app-level bytes（10分で約 4.35MB）は取得しましたが、Cloudflare 転送圧縮前後の完全分離は未計測です。

## 9. 手動試験案内（staging・H5 後）

認証値はローカルファイル `~/minecraft/phase6-20261216/cloudflare-staging/operator-manual-test-credentials.txt`（0600）を参照し、報告・チャット・Git・スクリーンショットへ記載しません。

### 9.1 URL とモード

- main（実データ＋Hybrid 既定）: `https://rail-map-staging.liquidcatmofu.workers.dev`
  - ログイン後の通常 URL（クエリなし）で **Hybrid が既定**。表示は `観測補正済み推定` / `推定（観測途絶）` / `推定`。
  - 比較: `?trainMode=estimate`（Live 15秒のみ、`推定`）、`?trainMode=measured`（Phase 6 実座標 1Hz＋補間、`実座標`、診断用）。
  - ログインリダイレクトでクエリが落ちるため、ログイン完了後に URL へクエリを付け直して開きます。
- estimate 補助 Worker: `https://rail-map-staging-estimate.liquidcatmofu.workers.dev`（`/api/live` のみ、`/api/vehicles` 404、`推定` 表示）。同じ試験パスワードでログイン。
- 既存の手動試験項目（2D/3D、選択、追尾、詳細、発車標、経路探索、SDK、診断）は [phase6-manual-test-guide.md](./phase6-manual-test-guide.md) の手順を参照。既定が Hybrid になったため、Phase 6 の実座標手順を比較する場合は `?trainMode=measured` を付けて開いてください。

### 9.2 確認方法

- DevTools Network: Hybrid では `/api/stream` 1 本が維持され、正常時は `/api/live`・`/api/vehicles` の定期 HTTP が発生しません。15秒周期の vehicles 更新、SSE 切断時の 15秒 HTTP fallback、復帰時の SSE 再接続、1Hz が発生しないことを確認します。
- 診断: `?hybridDiag=1`（trainMode 未指定でも Hybrid）を開くと DevTools Console から `window.__railMapHybridState()` を取得できます。`transport.mode/stats`、`engine.stats`、`engine.holdout`（座標/IDなしの集計）、`visibility` を確認できます。
- origin 集計（運用者ローカル）: `http://127.0.0.1:8790/api/stream-stats` に `X-Live-Secret`（`~/.config/rail-map/staging-live.env`）を付けて取得。クライアント数、fetchLive/fetchVehicles/statusProbes、状態、RSS を確認できます。秘密値は表示・共有しないでください。
- 停止/再起動: プレイヤー在線中は Minecraft を停止・再起動しないでください。停止状態の確認は `mcww -s rail status --json` の読み取りのみで行い、`mcww` の start/stop/autostop 設定変更は運用者承認なしに行いません。

### 9.3 稼働状態・管理（2026-12-16 23:10 JST 時点）

```sh
systemctl --user status rail-map-staging-live.service rail-map-staging-sse-tunnel.service --no-pager
curl -sS --max-time 10 http://127.0.0.1:8790/healthz
curl -sS --max-time 10 https://railmap-sse-staging.liquidcatmofu.dev/healthz
journalctl --user -u rail-map-staging-live.service -n 30 --no-pager
journalctl --user -u rail-map-staging-sse-tunnel.service -n 30 --no-pager
```

- staging origin 再起動: `systemctl --user restart rail-map-staging-live.service`（Minecraft には触れない）。
- Named Tunnel 再起動: `systemctl --user restart rail-map-staging-sse-tunnel.service`。トークンは `~/.config/rail-map/staging-sse-tunnel.env`（0600）、Tunnel 設定は Cloudflare 管理（ingress 変更は API/ダッシュボード）。
- Worker 再デプロイ（Named Tunnel 構成維持）: ローカル補助スクリプト `~/minecraft/phase7-h5-20261216/scripts/deploy-staging-workers.sh` を使用（secrets はファイル渡し、CLI/ログに秘密値なし）。main は `DEFAULT_TRAIN_MODE=hybrid` と Named Tunnel の 3 upstream、estimate は `/api/live` のみ。旧 Phase 6 の quick tunnel 更新スクリプトは現在の構成では使用しません。
- 手動試験終了時はタブを閉じ、ポーリングを残さないでください。staging 環境は手動確認用に稼働維持し、撤去はフェーズ終了時に運用者が実施します。本番 `rail-map`・本番 Tunnel・本番 Node 8789・本番 DNS・R2・Minecraft 設定は触れません。
