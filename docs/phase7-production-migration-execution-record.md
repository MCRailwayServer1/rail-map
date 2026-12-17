# Phase 7 本番移行 実行記録（2026-12-17 JST）

> **履歴文書（実行記録・現行手順ではない）**: 本番移行時のバックアップ・監視・ロールバック・未検証項目の記録です。現行の運用・復旧手順は [operations.md](operations.md)、分類は [verification-history.md](verification-history.md) を参照してください。

> 実行日時: 2026-12-16 18:00〜18:33 UTC（2026-12-17 03:00〜03:33 JST）。対象コード: **`85d89d1ae9d50ef339dcb0ef540426d39a39012d`**（`feature/vehicle-live-api`。文書 HEAD は `49a12a5` 系だが Worker/Node のデプロイ対象追跡ファイルは `85d89d1` と一致を確認）。基本手順: [phase7-production-migration-plan.md](./phase7-production-migration-plan.md) ＋運用者指示書。
> 本番環境の秘密値・認証クッキー・実車両 ID・非公開路線情報は本書・ログ・コミットへ含めていません。結果 JSON はローカル `~/minecraft/phase7-h6-20261217/prod-migration/`（mode 0600）。

## 1. 移行前確認（H6 調査との差分なし）

`prod-baseline.json` / `backup-verify.json` / `prod-worker-preflight-before.json` に記録。

- 本番 Node origin: `rail-map-live.service` active PID **603498**、`127.0.0.1:8789`、旧コード（`main` `cdd6996` 相当、`/api/live` のみ、`/api/vehicles` 404）。旧 unit SHA-256 `2dcff199...b332fc`、`live.env` SHA-256 `8fc4e099...cec0dc`（`LIVE_HOST=127.0.0.1`, `LIVE_PORT=8789`, 既存 secret のみ）、`mtr-utilities-api.env` SHA-256 `02bd7273...0f8e1d2` は H6 調査時と一致。
- 本番 Tunnel: `rail-map-tunnel.service` active PID **1089**、Named Tunnel `rail-map-live`（ID `fa7d4e95-a222-44d5-bb01-3ec5f980dae0`）healthy、ingress `railmap-live.liquidcatmofu.dev` → `http://127.0.0.1:8789`・catch-all 404 は不変。**Tunnel・DNS は変更していません**。
- 本番 Worker `rail-map`: 移行前 version **`0051a407-be04-4547-bc98-b1521e941372`**（deployment 2026-12-15T16:52:10Z、PR #2 `cdd6996`）。bindings: ASSETS、R2 `MAP_BUCKET=rail-map-tiles` / `SITES_BUCKET=rail-map-sites`、vars `AUTH_MODE=discord`・Discord guild/role・`SESSION_TTL_SECONDS=86400`・`TILE_CACHE_SECONDS=3600`・`LIVE_CACHE_SECONDS=10`・`LIVE_UPSTREAM_URL=https://railmap-live.liquidcatmofu.dev/api/live`。secret 名: `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET`, `LIVE_UPSTREAM_SECRET`, `SESSION_SECRET`。移行前の各値・hash を記録。
- ローカル設定 `worker/wrangler.local.toml` SHA-256 `fb0114cf...8c22d4`、Quadlet `minecraft-rail.container` SHA-256 `247ac091...76f304`、待受 8789/8888/8890/25565/25575、`mcww` running/online 1/autostop enabled（players_online）、本番外部基準 `/healthz` 200・`/` 302 `/auth/login`・`/api/live` 401 JSON・`/api/vehicles`・`/api/stream` は旧 Worker のため 302（新 Worker では 401 JSON に改善）を記録。
- Cloudflare 使用状況（移行前 18:01 UTC の 24h）: 本番 `rail-map` 2,273 req / 2 err / 336 sub、staging main 4,955 / 2 / 1,962、staging estimate 335 / 0 / 50。購読は `Teams Free Base`（price 0）と既存 `R2 Paid`（price 0）のみ。Free 枠に余裕あり。
- 構成の重要変更なしのため移行を続行。

## 2. バックアップ・対象成果物の一致確認

- バックアップ先: `~/minecraft/phase7-h6-20261217/prod-migration-backup/`（dir mode 0700）。`rail-map-live.service`（0644/元664, `2dcff199...`）、`rail-map-tunnel.service`（`9f6bfcf8...`）、`live.env`（0600, `8fc4e099...`）、`tunnel.env`（0600, `ffa9e73c...`）、`mtr-utilities-api.env`（0600, `02bd7273...`）、`wrangler.local.toml`（0644, `fb0114cf...`）を `cp -p` で保存し、全件 existence/hash/mode 一致を確認。すべて元ファイルから復元可能（`cmp`/sha256 一致）。
- 独立リリースディレクトリを `~/rail-map-prod/releases/` に作成:
  - **`cdd6996`**: `git archive` 展開。全48ファイルがコミット `cdd6996` の git tree と一致（missing/mismatch 0）。一時ポートで旧 Node を起動し `/healthz` 200・`/api/live` 無認証 403 を確認（復元可能性確認）。
  - **`85d89d1`**: `git archive` 展開。全80ファイルがコミット `85d89d1` と一致（0/0）。`node --check` 成功。Node origin 用ファイルは Node 標準＋同ディレクトリ内のみ、追加 npm 依存なし。
  - `~/rail-map-prod/current` シンボリックリンクを `releases/85d89d1` へ設定。
- Worker デプロイ元の一致: `git diff 85d89d1 -- worker generator package.json package-lock.json` 空、`worker/public`・`worker/src`・`generator` の未追跡/変更なしを確認（`working_tree_matches_target_artifacts:true`）。
- `worker/wrangler.local.toml` に以下4つを追記（バックアップから復元可能、新 SHA-256 `bafbf655...f8ebf6a0`）:
  - `LIVE_VEHICLES_UPSTREAM_URL = "https://railmap-live.liquidcatmofu.dev/api/vehicles"`
  - `LIVE_STREAM_UPSTREAM_URL = "https://railmap-live.liquidcatmofu.dev/api/stream"`
  - `DEFAULT_TRAIN_MODE = "hybrid"`
  - `STREAM_MAX_LIFETIME_SECONDS = "3600"`

## 3. Node origin 更新（Worker 更新前検証まで）

- `live.env` を原子的更新（旧 hash `8fc4e099...` → 新 `bf0362d3...`、mode 0600）。既存 `LIVE_HOST`/`LIVE_PORT`/`LIVE_UPSTREAM_SECRET` は同一値・同一 secret を維持し、`MTR_API_URL=http://127.0.0.1:8888`、`MTR_UTILITIES_API_URL=http://127.0.0.1:8890`、`LIVE_VEHICLES_VISIBILITY=public` を追加。`LIVE_UPSTREAM_SECRET` が変更されていないことをハッシュ比較で確認（値は非出力）。
- `rail-map-live.service` を `WorkingDirectory=%h/rail-map-prod/current`、`ExecStart=.../node %h/rail-map-prod/current/generator/live_server.mjs`、`EnvironmentFile=live.env`＋`EnvironmentFile=mtr-utilities-api.env`（既存 token ファイルを systemd 経由で参照）に変更。新 unit SHA-256 `1ac3c37f...bf2ff2f0`、mode 0644。`systemctl --user daemon-reload` 後も旧 PID 603498 は移行まで稼働継続。
- Node origin 再起動の実測停止時間: `prod-node-restart-timing.json`。`restart` コマンド wall 8.8ms、`/healthz` の 20ms 間隔プローブで失敗4回・failure span **61ms**、直前成功〜直後成功の実測停止 **0.102秒**。新 PID **981457**、ActiveEnterTimestamp 2026-12-17 03:02:43 JST。異常なし。
- Worker 更新前検証（`prod-node-postchecks.json`、`allPassed:true`）:
  - ローカル認証境界: `/api/live`・`/api/vehicles`・`/api/stream`・`/api/stream-stats` は secret なし/誤りとも 403、`/healthz` 200。
  - `/api/live` local 200 `ok=true, source=mtr4, routes=47, players=1`、Tunnel 経由 secret でも 200 同一。
  - `/api/vehicles` local 200（age 112ms、generation 0、epoch 1、validUntil/validFor 59995ms）、Tunnel 200（age 163ms、validFor 59944ms）。MTR metadata 74 public / 6 hidden と照合し、**hidden route 漏洩0・allowlist外0**（車両80台、partial false）。公開フィルタ PASS。
  - `/api/stream` local/Tunnel とも 200 `text/event-stream; charset=utf-8`、status `running`（minecraft_running）→ live → vehicles。vehicles の ageUpperMs 43ms/85ms、deliveryAllowanceMs 250、visibility generation `g0` epoch1 validFor 57814ms/57772ms、hiddenLeakCount 0。
  - `/api/stream-stats` no secret 403、secret 200、statusProbeConfigured=true、state running/minecraft_running、clients 0/timerActive false/heartbeatActive false、limits 正常（15s/60s/期限等）。
  - 既存本番 Worker（旧 version）の `/healthz` 200、`/` 302 auth、`/api/live` 401、Tunnel 経由 `/api/live` 200 を確認。`mcww` は running・online1・autostop enabled のまま、Minecraft 操作なし。

## 4. 本番 Worker 更新

- デプロイは `worker/wrangler.local.toml`（本番設定）、`--name rail-map`、`--keep-vars` で実行し、`--config worker/wrangler.staging.toml` は使用していない。対象コード/アセット `85d89d1` 一致確認後に実行。ログ `wrangler-deploy-production.log`（秘密値なし）。
- 結果: `Uploaded rail-map (5.44 sec)`、`Deployed rail-map triggers (1.59 sec)`、**新 version ID `8483e3e5-7a96-4f4e-91f7-4128b75f0bab`**。デプロイコマンド wall 9.132秒（upload 含む。ローリング deploy のため明示的な停止時間は計測せず、直後の外部 `/healthz` は 200）。旧 version `0051a407...` はロールバック用に保持。
  - 注: `prod-worker-deploy-timing.json` の外部プローブは Python 既定 User-Agent が Cloudflare から 403 されたため無効（移行前から 403）。結果ファイルに無効理由を明記し、直後の browser UA 検証結果 `prod-worker-postchecks.json` を使用。
- 設定差分（`prod-worker-preflight-before.json` vs `after.json`）: **追加4件のみ**（`DEFAULT_TRAIN_MODE=hybrid`, `LIVE_STREAM_UPSTREAM_URL=https://railmap-live.liquidcatmofu.dev/api/stream`, `LIVE_VEHICLES_UPSTREAM_URL=https://railmap-live.liquidcatmofu.dev/api/vehicles`, `STREAM_MAX_LIFETIME_SECONDS=3600`）、removed 0、changed 0。`secret_names` 4件は前後同一、Tunnel 設定も前後同一。Discord auth/guild/role、R2 2バケット、custom domain、`LIVE_UPSTREAM_URL`、`LIVE_CACHE_SECONDS` 等すべて維持。`worker/wrangler.local.toml` 以外のリポジトリ追跡ファイルは未変更。
- 反映直後外部検証（`prod-worker-postchecks.json`, `immediateOk:true`, ブラウザ UA）:
  - `https://railmap.mc.liquidcatmofu.dev/healthz` 200（body ok）、`/` 302 `https://railmap.mc.liquidcatmofu.dev/auth/login`。
  - `/api/live`・`/api/vehicles`・`/api/stream` 未認証はすべて **401** `{"error":"Unauthorized"}`、`Cache-Control: no-store`。旧 Worker で 302 だった `/api/vehicles`・`/api/stream` も 401 JSON になり認証境界が統一。
  - `/auth/login` 200 HTML・Discord ログインページ表示（「設定未完了」なし）。`/auth/login?go=1` は 302 `discord.com/api/oauth2/authorize` に state cookie を設定し、Discord OAuth secrets が維持されていることを確認（ログイン完遂・認証回避は行っていない）。
  - Worker version `8483e3e5...` を `wrangler deployments status --name rail-map` で確認。
- 本番 Tunnel 内部境界再確認（`prod-tunnel-auth-boundary.json`）: `/api/live`・`/api/vehicles`・`/api/stream`・`/api/stream-stats` は no secret / wrong secret とも 403（`{"error":"Forbidden"}`）。
- 本番 Tunnel 共有 SSE 実通信（`prod-tunnel-shared-postchecks.json`, `allPassed:true`）: 2 クライアントを接続し、during clientCount2、fetchLive/fetchVehicles は共有スケジュール（テスト窓 delta live2・vehicles2、クライアント数倍にならない）、両クライアントが同一 vehicle eventId `vehicles-2`, `vehicles-3` と live revision を受信。`status=running`、vehicles ageUpperMs 161ms/149ms（<=2000）、deliveryAllowanceMs 250、visibility generation g0 epoch2 validFor 59996ms/45008ms、hidden漏洩なし。全切断直後 clientCount0/timerActive false/heartbeatActive false、16秒後 fetchLiveDelta0/fetchVehiclesDelta0/statusProbesDelta0。エラー0。
- 本番 HTTP fallback 用上流: Tunnel 経由 `/api/live` 200 ok true（47 routes）・`/api/vehicles` 200 visibility headers/age<2000/public filter PASS を確認。ブラウザ fallback 自体の切替ロジックは同一コードの staging H5/H6 で実測済み。本番での意図的障害注入・高負荷試験は行っていません。

## 5. 反映後集中監視（20分（18:07:27〜18:27:27 UTC））

- 実施: 2026-12-16 18:07:27〜18:27:27 UTC（20分、60秒間隔、20サンプル。`prod-monitor.json`）。エージェントは Discord 認証を回避せず、本番への障害注入・負荷試験・Minecraft操作は行っていません。
- 外部・認証境界: 全20サンプルで本番 `https://railmap.mc.liquidcatmofu.dev/healthz` 200、`/` 302 `/auth/login`、未認証 `/api/live`・`/api/vehicles`・`/api/stream` すべて401 JSON、Tunnel 内部 `/api/live`・`/api/vehicles`・`/api/stream`・`/api/stream-stats` は no/wrong secret 403（`prod-tunnel-auth-boundary.json`）。origin `/api/stream-stats` は全サンプル 200・ok=true・statusProbeConfigured=true（秘密は非出力）。監視の汎用アラートは Minecraft の通常停止（下記）を「mcww stopped / minecraft service inactive」として3サンプル記録したが、Node origin・Tunnel・Worker・外部認証境界・公開フィルタの異常ではありません（`externalAlwaysOk:true`, `originStatsOkAll:true`）。
- 公開 allowlist 再検証（4回: 18:07/12/17/22 UTC）: `/api/vehicles` Tunnel 内部 200、ageMs 86/113/210/9ms、車両75/73/73/74台、MTR metadata allow74/hidden6 と照合し **hidden漏洩0・allowlist外0**、publicFilterOk true。`validForMs`/可視性ヘッダーも正常。
- リソース（20分、監視開始→終了）:
  - Node origin PID **981457**: proc RSS 86,700〜88,464KB（開始87,792→終了88,464KB）、FD 23（処理中一時25）、socket 4（一時6）、thread 7。systemd CPU +56ms/20分（約0.005% of 1 core）、MemoryCurrent 32.8→33.5MB（peak 44.5MB）。
  - cloudflared Tunnel PID **1089**: proc RSS 41,048〜41,432KB（開始41,420→終了41,048KB）、FD 12、socket 8、thread 13。systemd CPU +1,917ms/20分（約0.16% of 1 core）、MemoryCurrent 44.97→45.24MB（peak 73.8MB）。
  - origin hub は全サンプル clientCount 0・timerActive false・heartbeatActive false（閲覧者0で停止）。外部 HTTP 監視以外の上流取得なし。
- Cloudflare GraphQL（読み取り専用, `cf-usage-after.json`）: 集中監視窓 18:04:11〜18:27:58 UTC の本番 `rail-map` は **112 requests / 0 errors / 0 subrequests**、CPU p50 **295µs** / p90 **786µs**。24h終了時: 本番 2,333 req / 2 err / 327 sub（移行前 2,273 / 2 / 336、窓移動込みの通常変動）、staging main 4,955 / 2 / 1,962（変化なし）、staging estimate 335 / 0 / 50。アカウント24h合計約 7,623 / 100,000（約7.6%）。購読は `Teams Free Base`（price 0）と既存 `R2 Paid`（price 0）のみ。
- Minecraft/mcww: 全サンプルで `mcww status --json` 読み取りは成功。オンライン1の状態から **18:24:38 UTC 頃に通常運用中に Minecraft が stopped へ遷移**（エージェントは start/stop/autostop 変更・プレイヤー切断を一切実施していない）。autostop は全サンプルで `enabled=true`、timer 未変更。origin/tunnel サービスは停止なく active、外部認証境界・healthz も stopped 中ずっと正常だった。


### 5.1 通常運用中の Minecraft 停止状態の実機確認（追加監視、18:29〜18:32 UTC）

18:24:38 UTC 以降の自然な stopped 状態を利用し、読み取り専用 `mcww status` と本番 Tunnel 内部認証済み SSE（エージェントは Minecraft を起動していません）で停止状態対応を確認（`prod-stopped-state-observation.json`, `prod-stopped-state-steady.json`）。

- 停止中の応答: `/healthz` 200。Tunnel 内部 `/api/live` は **503・ok=false（error: fetch failed）**、`/api/vehicles` は **503・ok=false・固定コード `VEHICLES_VISIBILITY_UNAVAILABLE`**（古い車両・公開外データを28秒超返さない）。`/api/stream-stats` no secret 403、secret 200。
- 停止中に SSE クライアントを1本接続（66秒）: 初期にキャッシュ status `running` の後に **status `stopped` (reason `runtime_stopped`)** を受信。60秒周期の statusProbe が +2回（接続直後と60秒後）実行され、**fetchVehicles 増分0**。fetchLive は接続直後の1回だけ増加（下記の既知の初回競合）したが、3秒後/35秒後/65秒後で 5/5/5 のまま、その後は上流取得なし。errors は初回 live 失敗1のみ、vehicles error 0。
- 閲覧操作による自動起動なし: 接続中・切断後とも `mcww` は **stopped / minecraft stopped / autostop enabled=true (runtime_stopped)** のまま。クライアント切断で clientCount0・timerActive false・heartbeatActive false。
- 状態既知の再接続（`prod-stopped-state-steady.json`、5秒）: 接続時から status `stopped` を即返し、**fetchLive 増分0・fetchVehicles 増分0**、エラーなし、切断後タイマー停止、mcww は stopped のまま（pass:true）。
- **発見した軽微な挙動（修正せず記録）**: 無クライアント時に停止前の hub state が `running` のまま保持されている状態で最初の新規クライアントが接続すると、`statusProbe` と初期 live 取得スケジュールが並行し、停止判明前に失敗する live 取得が1回だけ発生しました（データ漏洩・過剰ポーリングではなく、次回以降/状態既知時は0）。承認済み対象コード `85d89d1` 固定のため本移行では変更せず、将来の改善候補（初期状態を unknown 扱いにする/初回 probe 完了待ち）として記録します。重大なサービス障害・認証/公開判定異常ではありません。

## 6. 発見した問題と対応

- 旧 Worker の未認証 `/api/vehicles`・`/api/stream` は 302 `/auth/login` だったが、新 Worker では H5/H6 検証済みコードどおり 401 JSON `{"error":"Unauthorized"}` に統一された（想定内の認証境界改善、HTML漏洩なし）。
- Worker デプロイ時間計測用の軽量外部プローブがブラウザ UA を付けず Cloudflare から全件 403（移行前と同条件）となり、停止時間根拠として使用不可と判定。結果ファイルに明記し、直後の browser UA 検証で正常性を確認。実サービス停止は Node restart の 0.102 秒（実測）、Worker はローリング deploy で直後より正常応答。
- 移行後の集中監視中に Minecraft が通常運用で自然に stopped へ遷移（18:24:38 UTC 頃）。当エージェントは `mcww status` 読み取りのみで、停止・起動・自動停止設定変更・プレイヤー切断は行っていません。停止中は origin/tunnel/Worker の healthz・認証境界・公開フィルタが正常、`/api/live` 503 ok=false、`/api/vehicles` 503 固定コード、SSE status stopped・60秒 statusProbe・取得抑制・閲覧で自働起動しないことを確認しました（§5.1）。自然な起動（プレイヤー再接続等）はまだ発生していないため、`starting` 判定・起動後自動復帰・実再起動後の sessionId 変更は継続監視です。
- 停止中に hub が旧 `running` 状態を保持していた場合の初回新規接続で、statusProbe と初期 live スケジュールが並行し失敗 live 取得が1回だけ発生（§5.1）。次回以降と状態既知時は取得0。重大な障害ではないが将来改善候補として記録。

## 7. 未検証事項・運用者の手動確認項目

- **運用者による本番 Discord ログイン後の実画面確認（必須・未実施）**: エージェントは Discord 認証を回避/緩和していません。現在 Minecraft は通常運用で **stopped**（online 0）のため、ログイン・停止中表示・UI/認証・モード切替は確認できますが、走行中 Hybrid の列車描画確認は通常のプレイヤー接続等で Minecraft が自然起動した後に実施してください（試験のためだけに起動しないでください）。以下を `https://railmap.mc.liquidcatmofu.dev` で確認してください:
  - Discord ログインできること（ログイン後 URL クエリなしの既定で Hybrid、バッジ `観測補正済み推定` または観測前 `推定`、列車表示・2D/3D 切替）。
  - DevTools Network で `/api/stream` 1本が維持され、通常時 `/api/live`・`/api/vehicles` の周期 HTTP が無いこと。
  - `?trainMode=estimate`（`推定`、`/api/live` のみ）、`?trainMode=measured`（`実座標`、`/api/vehicles` 約1Hz、診断用）をログイン後に URL へ付けて確認。
  - 3D/選択/追尾/詳細、路線・駅情報、発車案内、乗換案内、SDK（`/sdk/v1/live.js` 200）、既存 UI 回帰。`?hybridDiag=1` は明示時のみ診断。
  - ログアウト・再ログイン、Discord 対象 guild/role 制限の既存挙動。
- 実 Minecraft の自然停止追従（H6-01）は本番移行後の 18:24:38 UTC 頃に自然停止を実測し、停止判定・60秒 statusProbe・live/vehicles取得抑制（初回競合1回を除く）・閲覧による自動起動なし・停止中 503 応答を確認しました（§5.1）。**自然な起動（プレイヤー再接続等）による `starting` 判定・起動後自動復帰・実再起動後の旧観測破棄は未発生のため継続監視（NOT_RUN）**。試験のための起動は行いません。
- 旧 Forge/MTR クライアント・JourneyMap 互換（P6-07）は未検証継続。物理 GPU・人手評価（P6-14/16/17/18）も別途。
- 本番ブラウザでの認証済み HTTP fallback 実切替は本番障害注入禁止のため未実施（staging 同一コードで検証済み）。
- 本番 SDK の認証済み取得・画面回帰は上記運用者確認で実施（未認証では取得不可）。

## 8. 通常運用の監視方法

- `systemctl --user status rail-map-live.service rail-map-tunnel.service --no-pager`、`journalctl --user -u rail-map-live.service -n 50 --no-pager`、`journalctl --user -u rail-map-tunnel.service -n 50 --no-pager`。
- 本番外部: `https://railmap.mc.liquidcatmofu.dev/healthz` 200、`/` 302 auth、未認証 `/api/stream` 401 JSON。認証済み画面で想定外エラー/列車表示異常を確認。
- 内部集計（秘密は表示・共有しない）: `https://railmap-live.liquidcatmofu.dev/api/stream-stats` に `X-Live-Secret`（`~/.config/rail-map/live.env`）を付与し、`hub.clientCount`・`timerActive`・`state`・`errors`・`slowClientsDropped`・`maxQueuedBytesObserved`・RSS を確認。クライアント0で timer/fetch停止、`mcww` running/stopped/starting と statusProbe の整合を確認。
- `mcww -s rail status --json` は読み取り専用で確認。停止中は live/vehicles 通常取得が止まり60秒 statusProbe のみ、起動時は15秒 statusProbe 後に再開、閲覧だけで自動起動しないことをログ・集計で確認（自動停止設定・timer は変更しない）。
- Cloudflare GraphQL（読み取り専用）で `rail-map` の requests/errors/subrequests/CPU と Free 枠（100,000/日）を日次確認。認証・公開判定異常時は直ちに [phase7-production-migration-plan.md](./phase7-production-migration-plan.md) §5 の縮退/ロールバックを優先し運用者へ報告。
- 24〜48時間は通常運用で自然停止/起動・SSE再接続/認証期限・メモリ/FD/CPU・位置誤差（停車/再発車）・旧クライアント/JourneyMap を確認。実際に確認できない項目は NOT_RUN のまま管理。
- 本番 Node origin は `~/rail-map-prod/current` シンボリックリンク方式を維持し、開発リポジトリを直接参照する構成に戻さない。Tunnel/DNS/Minecraft/MOD/Quadlet/R2 は本移行で未変更。

## 9. 最終状態・推奨判断

- 本番 Node origin: `~/rail-map-prod/current` → `releases/85d89d1`、PID **981457**（監視時点、active）、`rail-map-live.service` active、環境 `MTR_API_URL=http://127.0.0.1:8888` / `MTR_UTILITIES_API_URL=http://127.0.0.1:8890` / `LIVE_VEHICLES_VISIBILITY=public` / 既存 token を systemd 経由参照。
- 本番 Worker: `rail-map` version **`8483e3e5-7a96-4f4e-91f7-4128b75f0bab`**、vars 4追加、secrets/bindings/auth/tunnel 不変。ロールバック先 version `0051a407-be04-4547-bc98-b1521e941372` 保持。
- ステージング環境は稼働維持・未撤去。main マージ・タグ・正式リリース・Minecraft/MOD/Quadlet/R2/DNS/Tunnel 変更なし。
- バックアップと復元手順・監視結果・Cloudflare 使用量は §2/§5/§6 のとおり。**本番運用継続を推奨**（条件: 24〜48時間の通常運用監視、運用者による Discord 認証済み実画面確認、自然停止/起動・旧クライアント/JourneyMap 等の継続検証）。重大異常時は事前承認済みの縮退/完全ロールバックを優先する。
