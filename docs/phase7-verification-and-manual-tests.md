# Phase 7 検証記録・手動試験案内（H0〜H6 / H-01〜H-11）

> コード SHA: `d864c9ec8da4e4dac632901ee1d679644050bf2c`（`feature/vehicle-live-api`）。2026-12-16 JST。設計・契約は [phase7-hybrid-train-and-sse.md](./phase7-hybrid-train-and-sse.md)。Phase 6 の検証記録・総合判定（[phase6-integration-verification.md](./phase6-integration-verification.md)）は上書きしていません。

## 1. 実行環境・テスト結果

| 項目 | 値 |
|---|---|
| rail-map | `feature/vehicle-live-api` @ `d864c9e`（作業開始基準 `55cb766`、補間修正 `ae306b6` を含む） |
| mtr-utilities | `feature/external-api-v1` @ `1d4631d`（変更なし、v0.3.0 の 4Hz 仕様維持） |
| Node / npm | Node.js `v26.15.0` / npm `11.21.3` |
| `npm test` | **123 / 123 pass、0 fail**（既存 103 件維持＋Phase 7 新規 20 件） |
| `npm run typecheck` | 成功 |
| 実ブラウザ回帰（H-10） | 既存 Phase 6 ブラウザスイート（`browser-test.mjs`、headless Chromium 156、ローカルスタック）**passed:true**、UI エラー 0、Estimate/Measured・発車標・経路探索・SDK・障害・診断・性能シナリオ回帰なし |
| ローカル Hybrid 実データ結合 | 別途 `/tmp` ローカルスタック（実 `worker/src/index.ts`＋実 Node origin＋実 MOD/MTR、実データ短時間）で Chromium 検証。結果は §3 |
| Cloudflare / 本番 / Minecraft | 本工程では Cloudflare へのデプロイ・DNS/Tunnel 作成・本番/Minecraft 変更なし。既存試験環境（Phase 6）は維持 |

新規テストファイル:

- `test/hybrid-train.test.mjs`: 純粋基準予測、投影（直線・3D残差・車間・軸・split run・未解決）、15秒観測補正、停止保持/再発車、観測途絶/保持期限、鮮度2秒・重複/逆順 sequence・session・正常0本・partial・公開失効・認証失効、同定の曖昧性・一対一割当、連続フレーム描画（RTT/age変動、変位上限、履歴上限、スナップ）。
- `test/hybrid-transport.test.mjs`: モード切替、SSEパーサー、SSE主系のイベント配送/ヘッダー/非表示停止/401停止/イベント過大、15秒HTTP fallbackの単調スケジュール・バックオフ・1Hz禁止・再表示。
- `test/stream-hub.test.mjs`: 複数クライアント共有15秒取得、heartbeat非更新、再接続キャッシュ、独立スケジュール、処理中サイクルスキップ/バースト禁止、低速クライアント有界切断、クライアント0停止、statusProbeのstopped60秒/starting/running/normalZero、固定エラーコード非漏洩。
- `test/stream-worker.test.mjs`: Worker `/api/stream` 認証・405・disabled404、Streamそのまま中継・シークレット/余分ヘッダー除去、3xx/非SSE拒否、クライアントキャンセルと接続寿命（最短1秒で自動終了）。

## 2. 段階別判定（H0〜H6）

| 段階 | 状態 | 根拠・範囲 |
|---|---|---|
| H0 基準予測の純粋化・観測/描画時刻/ID契約分離 | **PASS（合成・ローカル）** | `evaluateBaselineProgress` を純粋関数として実装、`HybridTrainEngine` の観測受理と鮮度を描画時計から分離、既存 103 テストと Phase 6 実ブラウザ回帰を維持。全123テスト成功 |
| H1 有向経路索引・投影・同定・品質 | **PASS（合成・ローカル）** | `projectPointToRun`/`projectObservationToTrack` の直線・3D・曲線/勾配相当（Y差）・split run・軸・車間・未解決理由を検証。一対一割当・曖昧保留・継続追跡を検証。実ローカルハイブリッド結合で確認済み（76台中67確認、2暫定、7未対応/拒否）。暦・全実路線の正解率評価は未実施 |
| H2 状態補正・停止/進捗管理・描画平滑化・feature flag | **PASS（合成・ローカル）** | 15秒周期・age/RTT変動・駅間停止保持・再発車・観測途絶/保持期限・RenderState有界追従・真の不連続スナップを検証。`?trainMode=hybrid` の feature flag で既定動作を変えず選択可能 |
| H3 15秒 HTTP観測でHybrid結合・予測精度比較 | **PASS（合成＋ローカル実データ結合）/ NOT_RUN（実機での高頻度真値・保留精度評価）** | 合成 holdout で停止を観測した Hybrid が基準推定より誤差を低減（§4）。ローカル実データで15秒周期の HTTP fallback と SSE の両経路を実ブラウザ確認（§3）。高頻度真値・holdout の実機精度評価は承認・H5向け |
| H4 SSE共有配信・停止/不在時抑制・HTTP fallback | **PASS（ローカル・合成）** | Nodeハブ・Worker中継・ブラウザ transport・実ローカルSSE接続（実データ）・HTTP fallback・認証・401・切断・有界キュー・slow client・タブ非表示・クライアント0停止を検証。**Cloudflare Named Tunnel経由の実SSEは H5 未実施** |
| H5 承認済みNamed Tunnel試験環境で統合検証 | **NOT_RUN（承認・DNS権限待ち）** | Quick Tunnel は SSE 検証に使わない。提案する Named Tunnel/ホスト名/DNS/権限/撤去方法は [phase7-hybrid-train-and-sse.md](./phase7-hybrid-train-and-sse.md) 7章。現行 OAuth に DNS 編集権限なし |
| H6 運用者採否判断 | **NOT_RUN** | 実機精度・物理GPU・長時間安定性・Free枠実測・H5結果提示後に運用者が判断。本番反映・既定モード昇格・正式リリースは未実施 |

## 3. ローカル実ブラウザ結合結果（実データ短時間・秘密/生座標なし）

ローカルスタック: `worker/src/index.ts` をローカルアダプタで実行（認証 password、実アセット/ローカル R2 アダプタ）、実 Node origin child（`generator/live_server.mjs`、実 MOD 8890・実 MTR 8888 読み取り、公開フィルタ）、headless Chromium 156、1440×900。実機 Minecraft への負荷・障害・再起動なし。

| 経路 | 結果 |
|---|---|
| SSE 主系（`LIVE_STREAM_UPSTREAM_URL` あり） | `/api/stream` 1接続、SSE 3イベント（status/live/vehicles）、**HTTP `/api/live` 0回・`/api/vehicles` 0回**。観測 76 処理中 67 確認/2 暫定/7 未対応（拒否なし、`unique_match` 67）、`lastSummary.confirmed=67, corrected=67`。UI バッジ `● 観測補正済み推定 列車:81 人:1`、3D 切替成功、console/pageerror 0。推定モード（`?trainMode=estimate`）は `/api/live` のみで `/api/vehicles` 0回・バッジ `● 推定 ...` |
| HTTP fallback（`LIVE_STREAM_UPSTREAM_URL` なし → Worker `/api/stream` 404） | `HybridStreamTransport` が fallback へ移行。`/api/live`・`/api/vehicles` は各 1 回/15秒の単調スケジュール（計測中の HTTP は各2回、1Hzなし）。観測 80 処理中 71 確認/0 暫定/8 未対応/1 拒否（`projection_error`）、`corrected=71`。UI バッジ `● 観測補正済み推定 列車:83 人:1`、3D 切替成功。期待どおり `/api/stream` の 404 のみ console に出る |
| 既存 Phase 6 回帰 | 既存 `browser-test.mjs` 全シナリオ成功（passed:true）。既定モードの Measured/Estimate・障害・診断・性能回帰なし |

ローカル結果 JSON（秘密・生座標なし、ローカルのみ）: `~/minecraft/phase6-20261216/results/hybrid-browser-local.json`（HTTP fallback実行分）、`hybrid-browser-local-http-fallback.json`（同コピー）。SSE実行分は同テストの標準出力に記録し、結果値は上表のとおりです。

## 4. 15秒予測精度の評価（合成 holdout、実機真値は未実施）

- 合成ケース（`test/hybrid-train.test.mjs`）: 基準走行は 10m/s 等速、実際は t=15s に s=150m で駅間停車し t=45s に再発車。15秒周期の観測（15/30/45/60秒、ageUpper 120ms）で補正。**補正に使っていない将来時刻 t=75s の holdout** で、実際 s=450m に対し基準推定は s=750m（誤差約300m）、Hybrid は位相補正・停止保持・再発車追従により s=450m（誤差約0m）となり、遅延時の誤差改善を確認しました（合成データ、実機の精度保証ではありません）。
- 停止・再発車: 30秒観測で `interstation_stop`、保持中は v=0・s=150m 固定、60秒観測の走行支持で moving へ復帰。観測途絶 20秒で `observation_lost` 表示、保持上限45秒経過でトラック破棄。
- 実機での高頻度真値・独立編成数・状態別誤差は未取得です。高頻度参照観測は無料枠・Minecraft 負荷の見積もりと別途承認が必要（H3/H5）。路線名のみの便同定は行わず、手動対応・真値評価の手順は未実施です。

## 5. H-01〜H-11 検証項目の状態

| ID | 状態 | 実施内容・制約 |
|---|---|---|
| H-01 経路投影 | PASS（合成・ローカル） | 直線・3D残差/Y差・軸・車間・split run・未解決/経路なし理由、実ローカルデータ投影。曲線・複線・分岐・環状・折返し・立体交差の全実路線正解付き評価は NOT_RUN |
| H-02 車両同定 | PASS（合成）/ 部分（ローカル実データ） | 継続追跡・一意マッチ・曖昧候補・確認ゲート外・一対一 claimed 競合を検証。ローカル実データで67確認/2暫定/7未対応。大幅遅延・終着超過・直通・入替の実機正解率は NOT_RUN |
| H-03 運動状態 | PASS（合成） | 等速・停止（駅間）・再発車・保持・観測途絶。駅停車延長・加減速・遅延回復の実機検証は NOT_RUN。駅停車/駅間の実機判定精度は未確認 |
| H-04 補正・時刻 | PASS（合成・ローカル） | 観測時刻残差補正・時間位相シフト・停止保持・Live dev 二重加算防止設計・描画時計の単調性・収束・旧値/重複拒否。SSEクライアント時刻差・実機時計差の検証は H5 項目 |
| H-05 描画 | PASS（合成・ローカル） | 連続フレーム変位有界・履歴上限・真の不連続スナップ、ローカル実ブラウザ 2D/3D 切替・UIエラー0。物理GPU・人手操作・追尾詳細の長期評価は NOT_RUN（Phase 6 残課題と整合） |
| H-06 15秒通信 | PASS（合成・ローカル） | 15秒周期、age/RTT変動（100〜550ms等）、欠落/重複/順序/タイムアウト/失敗復旧の単体・transport・hub試験。実機 200〜300ms RTT・ジッターの Cloudflare SSE は H5 未実施 |
| H-07 安全・存在 | PASS（合成） | 鮮度2秒拒否、正常0本、partial保持、session切替・旧session拒否、公開失効/世代変更invalidate、認証失効消去、Live鮮度維持。実 Cloudflare での公開allowlist変更通知・認証寿命は H5 未実施 |
| H-08 SSE | PASS（ローカル） | イベント境界/サイズ上限、共有取得、heartbeat非更新、切断/再接続、HTTP fallback、invalidate、slow client、有界キュー、クライアント0停止、Worker寿命/cancel。Cloudflare Named Tunnel 実通信・長時間安定性は NOT_RUN |
| H-09 停止・非表示 | PASS（合成・ローカル）/ NOT_RUN（実機の信頼できる稼働情報連携） | statusProbeでstopped60秒/starting/running/normalZero区別、statusProbe未設定時は停止断定しない、クライアント0/タブ非表示停止。実 Minecraft の停止検知・起動検知遅れの実測、mcww等信頼情報源の接続は未実施・承認待ち |
| H-10 既存機能 | PASS | npm test 123/123・typecheck、既存 Phase 6 ブラウザスイート passed:true、Estimate/Measured の既存契約・UI維持。Hybridの物理GPU人手回帰は未実施 |
| H-11 性能・費用 | 部分（理論・ローカル基盤）/ NOT_RUN（実測） | 15秒方式の理論リクエスト（10人4時間: 1Hz+15s 153,600 → 両API15秒 19,200 → SSE接続数）と有界キュー/履歴を実装・検証。ブラウザ frame p95/p99・heap、Node RSS/CPU、Worker CPU/requests、長時間接続・切断復帰の実測は H5/承認後 |

## 6. Free 枠・リソース見積もり（理論値、APIのみ）

| 方式（10人・4時間） | 理論リクエスト数 | 備考 |
|---|---:|---|
| 基準: 車両1Hz + live15秒 | 153,600 | 既存 Phase6/Measured |
| 両 HTTP API 15秒 | 19,200 | Hybrid HTTP fallback |
| 15秒周期の単一HTTP API | 9,600 | 採用未定 |
| SSE | 接続・再接続回数等 | イベント数はリクエスト数ではない。Workerの長時間接続CPU/メモリ/圧縮/切断は実測必須 |

- 静的アセット・地図タイル・ログイン・他 Worker・再試行・R2 操作は別途消費します。`run_worker_first=true` のため静的取得も Worker request 数に計上されます。
- 今回のローカル検証は Cloudflare リクエストを消費していません（Phase 6 時点の実績: 本番4,299/24h、試験Worker群122、Free枠100,000/日）。H5 開始前・終了後に使用量を再確認し、追加 5,000 requests 以下を暫定上限とします。R2 は参照のみ、有料契約・DO 追加なし。

## 7. 運用者向け手動試験案内（H5承認後・ローカル）

認証値は Phase 6 のローカルファイル `~/minecraft/phase6-20261216/cloudflare-staging/operator-manual-test-credentials.txt`（0600）を参照し、報告・チャット・Git に記載しません。

### 7.1 モード切替

1. 通常ログインします（ログインリダイレクトでクエリが落ちるため、ログイン後に以下 URL を開き直します）。
2. 同一試験 URL で末尾にクエリを付与:
   - Hybrid: `?trainMode=hybrid`（診断は `?trainMode=hybrid&hybridDiag=1`）
   - Estimate: `?trainMode=estimate`
   - Measured（診断用・1Hz）: `?trainMode=measured`
   - 既定 Phase6 互換: クエリなし
3. 表示バッジで状態を確認: `観測補正済み推定`（観測適用中）、`推定（観測途絶）`（20秒超）、`推定`（基準のみ/Estimate）、`実座標`（Measured）。
4. H5 承認前は staging Worker に SSE 設定がなく `/api/stream` は 404 のため、Hybrid は15秒 HTTP fallback（live/vehicles 各15秒）で動作します。H5 承認後は Named Tunnel 設定で SSE 主系に切り替わります。ローカルで確認する場合は `~/minecraft/phase6-20261216/scripts/browser-stack.mjs` を起動し（exact 手順はローカル環境）、ログイン後 `http://127.0.0.1:8795/?trainMode=hybrid&hybridDiag=1` を開いてください（SSE を試す場合はローカルスタックの Worker env に `LIVE_STREAM_UPSTREAM_URL=http://127.0.0.1:8791/api/stream` を追加）。

### 7.2 比較・確認手順

- **15秒周期・連続性**: DevTools Network で `/api/stream` 接続または `/api/live`・`/api/vehicles` が約15秒周期であること、1Hz `/api/vehicles` が発生しないこと、観測受信時に描画位置がワープせず有界に収束することを確認。2D/3D、選択、追尾、詳細、検索、発車標、経路探索、SDK、推定/実座標モードを Phase 6 手順（[phase6-manual-test-guide.md](./phase6-manual-test-guide.md)）に沿って確認。
- **停止・発車・遅延**: 走行中、駅停車、駅間停止（可能な範囲）、再発車、観測途絶（通信断/機内モード等）で、停止中の移動継続・旧観測の復活・二重表示がないことを確認。物理的操作が不要な範囲で行い、サーバーへの負荷やプレイヤー切断は行わない。
- **精度比較表（同一経路・同一観測時刻・同一入力）**: 既存 Estimate (A)、Measured (B、診断1Hz)、Hybrid (C、15秒固定) を同一区間・時刻で比較。補正に使った観測時刻の残差と、補正に使わない将来観測（holdout）の予測誤差を分けて記録。経路方向誤差・XYZ誤差の中央値/p95/最大、速度差、停止認識/発車検知遅れ、対応正解率/保留率、サンプル数・独立編成数・状態別件数を集計。生座標・実車両ID・非公開情報・生対応付けJSONは保存/共有しない。
- **性能・費用**: ブラウザ frame time p95/p99、CPU、heap、追跡数・履歴・キュー、Node RSS/CPU、取得回数、Worker CPU/requests、通信量（圧縮前後）、長時間接続・切断復帰を記録。物理GPUとheadless/SwiftShaderを区別し、H5では Free 枠を確認、長時間負荷は別承認。
- **解除・終了**: 自動試験・ローカルスタック・一時プロセスを停止し、H5 の Named Tunnel/DNS を撤去した場合は除去を確認。既存本番環境・Minecraft 設定・バックアップ・自動停止 timer は変更しません。
