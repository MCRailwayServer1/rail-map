# Phase 7 H6 本番移行計画（承認・実行済み）

> **履歴文書（実行済み移行計画・現行手順ではない）**: 当時の本番移行計画です。現行の運用・縮退・ロールバックは [operations.md](operations.md)、分類は [verification-history.md](verification-history.md) を参照してください。

> 対象リポジトリ: `~/src/rail-map`（`feature/vehicle-live-api`）。対象コードコミット: **`85d89d1`**。作成日: 2026-12-17 JST。
> **2026-12-17 に運用者承認後に実行済み**。実行結果・監視・バックアップ・ロールバック・未検証事項は [phase7-production-migration-execution-record.md](./phase7-production-migration-execution-record.md) を参照してください。本書は移行手順・縮退/ロールバック手順の基準文書として維持します。

## 1. 本番環境の読み取り調査結果（2026-12-17 01:xx JST 時点）

| 対象 | 現行状態（読み取りのみ） |
|---|---|
| `rail-map-live.service` | active。PID 603498、`127.0.0.1:8789`、active since 2026-12-16 01:52 JST。`WorkingDirectory=%h/src/rail-map`、`ExecStart=.../generator/live_server.mjs`、`EnvironmentFile=%h/.config/rail-map/live.env`。unit SHA-256 `2dcff199...b332fc` |
| 本番 Node origin コード | 起動時点の本番コードは `main` @ `cdd6996`（PR #2）相当。現行プロセスは旧 `live_server.mjs` で `/healthz`・`/api/live` のみ提供（`/api/vehicles` 404、`/api/stream` なし、statusProbe なし）。ディスク上のリポジトリは現在 Phase 7 feature branch のため、**無計画な再起動は未承認コードを読み込む危険がある** |
| 本番 `live.env` | mode 0600、SHA-256 `8fc4e099...cec0dc`。変数は `LIVE_HOST=127.0.0.1`、`LIVE_PORT=8789`、`LIVE_UPSTREAM_SECRET` のみ（`MTR_API_URL` / `MTR_UTILITIES_API_URL` / `LIVE_VEHICLES_VISIBILITY` 未設定） |
| 本番 `mtr-utilities-api.env` | mode 0600、SHA-256 `02bd7273...0f8e1d2`。`MTR_UTILITIES_API_TOKEN` を保持。Quadlet 側で利用済み。トークン値は本書・ログへ記載しない |
| 本番 `rail-map-tunnel.service` | active。PID 1089、`cloudflared tunnel --no-autoupdate run`（Cloudflare 管理 Tunnel `rail-map-live`、ID `fa7d4e95-a222-44d5-bb01-3ec5f980dae0`、status healthy）。ingress は `railmap-live.liquidcatmofu.dev` → `http://127.0.0.1:8789`、catch-all `http_status:404`、warp-routing false。**Tunnel・DNS 変更は不要** |
| 本番 Worker `rail-map` | 現行 version `0051a407-be04-4547-bc98-b1521e941372`（deployment 2026-12-15T16:52:10Z、PR #2 `cdd6996`）。設定: `AUTH_MODE=discord`、Discord role/guild 設定、`LIVE_UPSTREAM_URL=https://railmap-live.liquidcatmofu.dev/api/live`、`LIVE_CACHE_SECONDS=10`、`SESSION_TTL_SECONDS=86400`、`TILE_CACHE_SECONDS=3600`、R2 `MAP_BUCKET=rail-map-tiles` と `SITES_BUCKET=rail-map-sites`。Secrets 名: `DISCORD_CLIENT_ID` / `DISCORD_CLIENT_SECRET` / `LIVE_UPSTREAM_SECRET` / `SESSION_SECRET`。`LIVE_VEHICLES_UPSTREAM_URL`・`LIVE_STREAM_UPSTREAM_URL`・`DEFAULT_TRAIN_MODE` は未設定 |
| 本番ローカル設定 | `worker/wrangler.local.toml`（gitignore 対象、SHA-256 `fb0114cf...8c22d4`）が本番デプロイ設定。custom domain `railmap.mc.liquidcatmofu.dev`、R2 2 バケット、Discord vars、`LIVE_UPSTREAM_URL` を含む |
| ホスト待受 | `127.0.0.1:8789`（本番 Node origin）、`127.0.0.1:8888`（MTR 標準 API）、`127.0.0.1:8890`（MOD External API v1）、`127.0.0.1:25575`、`*:25565`。8888/8890 は既存設定済みで変更不要 |
| 本番 Worker/環境の未変更点 | 本番 DNS 一覧 API は現トークン権限で 403（読み取り不可）。既存 Tunnel 設定と既存 docs/設定からホスト名は不変。R2・DNS・Tunnel の変更は本移行で行わない |
| `mcww` | 読み取り専用 `mcww -s rail status --json` は自動停止設定変更なし。移行は Node origin / Worker のみで Minecraft・MOD・Quadlet の再起動は不要 |

### 1.1 現行構成との差分（移行後）

| 層 | 現行（cdd6996） | 移行後（85d89d1 + 設定） |
|---|---|---|
| 本番 Node origin | `/api/live` のみ、旧コード、MTR は Podman exec フォールバック | 専用リリースディレクトリの新コード。`/api/live`・`/api/vehicles`（public allowlist）・`/api/stream`（SSE 共有ハブ）・`/api/stream-stats`（secret 必須集計）・読み取り専用 `mcww` statusProbe。`MTR_API_URL=http://127.0.0.1:8888`、`MTR_UTILITIES_API_URL=http://127.0.0.1:8890`、`LIVE_VEHICLES_VISIBILITY=public`、既存 `MTR_UTILITIES_API_TOKEN` を追加 |
| 本番 Tunnel / DNS | `railmap-live.liquidcatmofu.dev` → 127.0.0.1:8789 | **変更なし**（同一 Tunnel・同一 ingress で `/api/stream` も 8789 へ到達） |
| 本番 Worker | Phase 6 以前の assets/コード、`/api/live` のみ、既定は legacy | 新 Worker コード/assets（`app.js?v=45`、Hybrid エンジン/transport、診断は明示フラグ、`DEFAULT_TRAIN_MODE=hybrid`、`LIVE_VEHICLES_UPSTREAM_URL`、`LIVE_STREAM_UPSTREAM_URL`、`STREAM_MAX_LIFETIME_SECONDS=3600` 推奨）。Discord 認証・guild/role・R2 2 バケット・既存 secrets は維持 |
| 既定表示 | legacy（実質推定/旧動作） | Hybrid（`観測補正済み推定`）。`?trainMode=estimate` / `measured` で比較可能 |
| Minecraft/MOD | 変更なし | **変更なし**（MOD v0.3.0 の 4Hz 仕様、Quadlet、8888/8890、自動停止設定は触れない） |

> 注: `STREAM_MAX_LIFETIME_SECONDS` を未設定にすると既定で `SESSION_TTL_SECONDS=86400`（24時間）になる。H5/H6 の検証済み構成（1時間で再接続・再認証）に合わせるため `3600` を明示設定することを推奨します。長時間接続ポリシーを変える場合は運用者が判断してください。

## 2. 対象成果物・バックアップ対象

### 2.1 成果物

- コード: `feature/vehicle-live-api` の対象コミット `85d89d1`（Node origin: `generator/live_server.mjs`, `live_mtr.mjs`, `live_transport.mjs`, `live_arrivals.mjs`, `live_vehicles.mjs`, `stream_hub.mjs`, `mcww_status_probe.mjs`。Worker: `worker/src/index.ts`, `worker/src/auth.ts`, `worker/public/**`）。Node origin は Node 標準モジュール＋同ディレクトリ内ファイルのみで動作し、追加 npm 依存なしを確認済み。
- 設定: `worker/wrangler.local.toml`（本番用ローカル設定）、`~/.config/rail-map/live.env`、systemd unit、既存 `mtr-utilities-api.env`（値は変更しない）。
- 検証文書: H6 最終検証記録（別紙）。

### 2.2 バックアップ（移行前に実施、すべてローカル 0600/0700）

バックアップディレクトリ例: `~/minecraft/phase7-h6-20261217/prod-migration-backup/`。

1. systemd unit 2 件（`rail-map-live.service`, `rail-map-tunnel.service`）と `live.env` / `mtr-utilities-api.env` / `worker/wrangler.local.toml` をハッシュ付きでコピー（mode 保持）。
2. 現行本番コード `cdd6996` のスナップショット: `git archive --format=tar.gz -o .../rail-map-cdd6996.tar.gz cdd6996`。移行後は専用リリースディレクトリ方式にするため、このアーカイブを `tar -xzf ... -C ~/rail-map-prod/releases/cdd6996` で展開して保持する（**旧 Node 完全ロールバック用**）。
3. 本番 Worker の現行 version ID `0051a407-be04-4547-bc98-b1521e941372` と settings（秘密値なし）を記録。Cloudflare の Worker version はロールバック可能だが、設定スナップショット（bindings/secret 名/vars）も保存する。
4. 既存 `worker/wrangler.local.toml` のコピー（gitignore 対象、コミットしない）。
5. 移行前の `mtr-utilities-api.env` と `tunnel.env` は**変更しない**ことをハッシュで記録。Minecraft/Quadlet/backup-pre-mtr8888 は対象外・不変。

## 3. サービス更新順序と予想停止時間

推奨: 本番 Node origin を**独立リリースディレクトリ**（`~/rail-map-prod/releases/<sha>`、`~/rail-map-prod/current` シンボリックリンク）で実行するよう unit を一度だけ切替える。これにより開発リポジトリの未コミット/将来変更から本番を分離し、旧 Node へのロールバックをシンボリックリンク切替だけで行える。

1. **事前準備（停止なし）**
   - バックアップ・ハッシュ記録、`git archive` で baseline `cdd6996` と target `85d89d1` を `~/rail-map-prod/releases/` に展開。
   - `live.env` バックアップ後に追記（値をログへ出さない）:
     ```sh
     MTR_API_URL=http://127.0.0.1:8888
     MTR_UTILITIES_API_URL=http://127.0.0.1:8890
     LIVE_VEHICLES_VISIBILITY=public
     ```
     `LIVE_UPSTREAM_SECRET` / `LIVE_HOST` / `LIVE_PORT` は変更しない。mode 0600 を維持。
   - `rail-map-live.service` を新 unit に変更（バックアップ済み）:
     - `WorkingDirectory=%h/rail-map-prod/current`
     - `ExecStart=/home/user/.local/share/mise/installs/node/latest/bin/node %h/rail-map-prod/current/generator/live_server.mjs`
     - `EnvironmentFile=%h/.config/rail-map/live.env` の後に `EnvironmentFile=%h/.config/rail-map/mtr-utilities-api.env` を追加（既存 token ファイルを systemd 経由で注入。コマンドライン/ログへ出さない）。
     - 既存 `Path`/`Restart=always` 等は維持。
   - `~/rail-map-prod/current` を target `85d89d1` へ向ける（まだサービスは再起動しない。現行 PID 603498 は旧コードのまま稼働継続）。
   - 移行前確認: 8888/8890 が 127.0.0.1 で待受、`mcww -s rail status --json` が running（または停止中でも可）、Cloudflare 使用量・エラー確認、staging H6 検証 PASS。
2. **Node origin 切替（先に実施、既存 Worker はまだ旧版なので既存画面への影響は最小）**
   - `systemctl --user daemon-reload`
   - `systemctl --user restart rail-map-live.service`（予想停止 **約1〜3秒**。Minecraft は再起動しない）。
   - すぐにローカル検証:
     ```sh
     systemctl --user is-active rail-map-live.service
     curl -fsS http://127.0.0.1:8789/healthz
     # 秘密は ~/.config/rail-map/live.env から読み、画面/ログへ出さない
     # /api/live 200 ok=true source=mtr4、/api/vehicles 200 + visibility headers
     # /api/stream で status:running + live + vehicles を受信
     # /api/stream-stats で statusProbeConfigured=true, state=running, clientCount=0 を確認
     journalctl --user -u rail-map-live.service -n 30 --no-pager
     ```
   - 公開 allowlist 検査: `/api/vehicles` と SSE vehicles payload に hidden 路線 ID/名称/車両が含まれないこと（`/mtr/api/map/stations-and-routes` の hidden 一覧と比較する読み取り専用チェック）。`/api/live` の routes が従来どおり 47 前後で `ok=true` であること。
3. **Worker デプロイ（新 assets/コード + 新 vars）**
   - バックアップ済み `worker/wrangler.local.toml` を編集し（または CLI `--var` で上書き）、以下を追加:
     - `LIVE_VEHICLES_UPSTREAM_URL = "https://railmap-live.liquidcatmofu.dev/api/vehicles"`
     - `LIVE_STREAM_UPSTREAM_URL = "https://railmap-live.liquidcatmofu.dev/api/stream"`
     - `DEFAULT_TRAIN_MODE = "hybrid"`
     - `STREAM_MAX_LIFETIME_SECONDS = "3600"`（推奨; 未設定時は SESSION_TTL 86400）
   - 既存の Discord vars/route/R2 bindings/secrets は変更しない。コマンド例:
     ```sh
     cd ~/src/rail-map
     # worker/wrangler.local.toml に上記 4 vars を追記した状態（バックアップから復元可能）
     WRANGLER_HIDE_BANNER=true npx --no-install wrangler deploy \
       --config worker/wrangler.local.toml --name rail-map \
       --keep-vars \
       --message "Phase 7 H6 production: Hybrid default + SSE + public vehicles"
     ```
     `--keep-vars` で既存 vars を保持し、secrets は指定しないことで既存 secret bindings を維持（デプロイ前後で secret 名と settings を比較）。デプロイ後の新 version ID を記録する。
   - 予想停止・影響: Worker deploy は通常数秒。既存 SSE 接続は再接続の可能性、通常 HTTP はほぼ無停止。Node 再起動と合わせた体感停止は **10 秒未満**想定。ロールバック判断用に監視継続。
4. **Tunnel / DNS / Minecraft**
   - **変更なし**。既存 `rail-map-tunnel.service` と `railmap-live.liquidcatmofu.dev` を再利用。Minecraft・MOD・Quadlet・自動停止には触れない。

## 4. 反映直後の疎通・認証・公開判定確認

- インフラ:
  - `systemctl --user is-active rail-map-live.service rail-map-tunnel.service`、PID 更新確認。
  - `curl -fsS https://railmap-live.liquidcatmofu.dev/healthz`（Tunnel→Node）。
  - `https://railmap-live.liquidcatmofu.dev/api/stream` は secret なし 403 JSON、`X-Live-Secret` 付きで SSE 200（status=running → live → vehicles、visibility generation/validForMs あり）。
  - `https://railmap-live.liquidcatmofu.dev/api/stream-stats` secret なし 403 / secret あり 200（クライアント数・状態・取得回数・RSS）。
- Worker/認証/公開ルート:
  - `https://railmap.mc.liquidcatmofu.dev`（既存本番 custom domain）または既存本番 URL で `/healthz` 200、`/` 302 `/auth/login`、未認証 `/api/stream` 401 JSON、`/api/vehicles` 401。
  - Cloudflare API/`wrangler deployments status` で version 更新、settings の secrets 名（4 件）・R2 2 バケット・Discord auth vars・custom domain が維持されていることを確認。
  - 運用者が Discord ログインで本番画面を確認: クエリなし既定で `観測補正済み推定`（Hybrid）、`/api/stream` 1 本・HTTP `/api/live`/`/api/vehicles` の定期取得なし、`?trainMode=estimate`・`?trainMode=measured` が動作、2D/3D・選択/追尾・発車案内・乗換案内・SDK に回帰なし。`?hybridDiag=1` で engine/transport 状態取得可。
  - `mcww -s rail status --json` が移行前後で running/autostop 設定不変（Minecraft 再起動なし）。browser 閲覧だけで Minecraft が起動しないことも確認。
  - Cloudflare GraphQL で `rail-map` の requests/errors/subrequests/CPU が平常範囲、Free 枠 100,000/日に対し余裕があること。
  - 公開判定異常時: 即時対応は §5。監視は少なくとも移行後 15〜30 分は `/api/stream` エラー、Worker 5xx、Node `/api/vehicles` の visibility エラー、Tunnel/Node ログを確認する。

## 5. 異常時の即時対応・縮退手順

### 5.1 公開判定異常（非公開データの漏洩疑い・allowlist 検証失敗）

1. **最優先で本番配信を停止**（既存 `/api/live` は維持）:
   - 本番 `live.env` から `MTR_UTILITIES_API_URL` を外して `systemctl --user restart rail-map-live.service` → `/api/vehicles` は `404 VEHICLES_DISABLED`、SSE の vehicles はエラー/invalidate で観測消去（既存 public allowlist 失敗時も fail-closed）。
   - 併せて Worker の `LIVE_VEHICLES_UPSTREAM_URL` / `LIVE_STREAM_UPSTREAM_URL` を外すか、後述の Worker ロールバックを実施。
2. 非公開データを含む応答/SSE を保存・公開せず、時刻・エンドポイント・件数のみ匿名で記録し運用者へ連絡。実ワールドの route hidden 設定は変更しない。
3. 原因確認まで本番 Worker は旧 version へロールバック（§5.4）。必要なら Node も baseline へロールバック。

### 5.2 Hybrid のみを無効化（Estimate / Measured は維持）

Worker の実行時フラグ `DISABLED_TRAIN_MODES` を設定して再デプロイ（対象コミット `85d89d1` 以降で有効）:

```sh
# 例: worker/wrangler.local.toml に DISABLED_TRAIN_MODES = "hybrid" を追記して deploy、または
WRANGLER_HIDE_BANNER=true npx --no-install wrangler deploy \
  --config worker/wrangler.local.toml --name rail-map --keep-vars \
  --var "DISABLED_TRAIN_MODES:hybrid" \
  --message "Phase 7 degrade: disable Hybrid mode only"
```

- 挙動: クエリなし・`?trainMode=hybrid` の双方で `resolveInitialTrainMode` が Hybrid を拒否し **Estimate にフォールバック**（`推定`、`/api/stream`・`/api/vehicles` を使わない）。`?trainMode=measured` は明示指定で引き続き利用可能（診断用 1Hz）。既存の Hybrid 明示 URL も安全に Estimate になります。
- 復旧: `DISABLED_TRAIN_MODES` を空文字または削除して再デプロイ。既定 Hybrid に戻る（ページ再読み込み）。
- 診断機能は `?hybridDiag=1` のみ、`/api/stream-stats` は secret のみで有効なまま。

### 5.3 SSE を無効化して 15秒 HTTP fallback に切替

Worker の `LIVE_STREAM_UPSTREAM_URL` を外して（空にして）再デプロイ:

```sh
# local config から LIVE_STREAM_UPSTREAM_URL を削除して deploy（または --var "LIVE_STREAM_UPSTREAM_URL:"）
WRANGLER_HIDE_BANNER=true npx --no-install wrangler deploy \
  --config worker/wrangler.local.toml --name rail-map --keep-vars \
  --var "LIVE_STREAM_UPSTREAM_URL:" \
  --message "Phase 7 degrade: disable SSE, use 15s HTTP fallback"
```

- `/api/stream` は 404 `STREAM_DISABLED` になり、ブラウザの `HybridStreamTransport` は自動的に 15秒 HTTP fallback（`/api/live` と `/api/vehicles` を独立15秒、1Hz なし）へ移行。SSE 用の Node タイマーはクライアント0で停止。復旧は元の URL を戻して再デプロイ。

### 5.4 完全ロールバック（旧 Node・Worker・配信アセット）

**Worker（コード・配信アセット・設定）**:

```sh
cd ~/src/rail-map
# 現在の production version ID は 0051a407-be04-4547-bc98-b1521e941372（移行前確認済み）
WRANGLER_HIDE_BANNER=true npx --no-install wrangler rollback 0051a407-be04-4547-bc98-b1521e941372 \
  --name rail-map --message "Phase 7 H6 rollback to pre-migration production version" --yes
# 必要に応じ worker/wrangler.local.toml をバックアップから復元
```

- ロールバック後: `wrangler deployments status --name rail-map` で version が戻ったこと、Discord auth / R2 bindings / secrets 名が移行前と一致することを確認。旧 Worker は `/api/stream` エンドポイントを持たず、旧アセットを配信する。ブラウザタブを再読み込みする。

**Node origin（旧コード・旧 env）**:

```sh
ln -sfn "$HOME/rail-map-prod/releases/cdd6996" "$HOME/rail-map-prod/current"
# live.env をバックアップから復元（追加した MTR_API_URL 等を除去、既存 LIVE_UPSTREAM_SECRET は維持、mode 0600）
# systemd unit は新 path（%h/rail-map-prod/current）のままでも baseline を指す。旧 unit を復元する場合は
# dev repo を指さないよう注意（現行 repo は feature branch のため）。必要なら baseline 用の unit を別途使用。
systemctl --user daemon-reload
systemctl --user restart rail-map-live.service
systemctl --user is-active rail-map-live.service rail-map-tunnel.service
curl -fsS http://127.0.0.1:8789/healthz
# 既存 X-Live-Secret で /api/live が 200 ok=true source=mtr4 であること
# 旧 Node は /api/vehicles 404、/api/stream 404 を確認
```

- Worker と Node のロールバック後、本番画面・認証・`/api/live`・静的アセットが移行前と同じ動作であることを運用者が確認。Tunnel/DNS/Minecraft/MOD/自動停止はもともと未変更なので操作不要。
- 旧 Node のバックアップアーカイブ `rail-map-cdd6996.tar.gz` と移行前 unit/env バックアップは、安定確認まで保持する。

## 6. ロールバック判断条件

以下のいずれかを満たした場合は、部分縮退（§5.1〜5.3）または完全ロールバック（§5.4）を速やかに実施し、原因調査はその後行う:

- 非公開路線・車両・座標・識別子の配信、または公開 allowlist の検証失敗が疑われる（即時：§5.1）。
- 認証境界の破綻（未認証で `/api/stream`・`/api/vehicles`・`/api/live` が取得可能、Discord 認証設定の消失）。
- Node origin のクラッシュループ・起動失敗・`/healthz` 応答なし・`/api/live` の持続的失敗（5 分以上または連続 3 回以上）。
- Worker 5xx/エラー率が移行前比で明らかに増加し、5 分以上継続、または SSE/fallback の双方で観測更新が継続的に停止。
- ブラウザで重大な描画不具合・列車の誤表示/ワープ・操作不能が再現し、Hybrid 無効化で解消しない。
- Cloudflare 使用量・CPU/エラーが急増し、Free 枠/運用基準を圧迫する。
- 本番反映から 30 分以内に復旧見込みが立たない、または運用者がロールバックを判断した。

## 7. ステージング環境の扱い

- 既存の `rail-map-staging.liquidcatmofu.workers.dev`、`rail-map-staging-estimate.liquidcatmofu.workers.dev`、`rail-map-staging-live.service`、`rail-map-staging-sse-tunnel.service` は本移行後も維持し、**今回は撤去しない**。
- 本番安定確認後に撤去する場合の順序: staging Worker 2 つを削除 → `rail-map-staging-sse-tunnel.service` を停止・無効化 → 運用者が Named Tunnel `rail-map-staging-sse` と CNAME `railmap-sse-staging` を削除 → ローカル env/unit/結果を整理。本番リソース・既存 DNS は触れない。
