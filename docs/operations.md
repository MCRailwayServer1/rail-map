# 運用ガイド

この文書は、地図データの定期更新、配信、監視、バックアップ、復旧、障害時の縮退手順を説明します。コマンド例・ホスト名・バケット名は例であり、実環境の秘密情報を文書・ログ・コミットへ書かないでください。

## 1. 定期更新と配信

### 1.1 標準の更新フロー

地図データの生成は `npm run generate`（`generator/run_pipeline.mjs`）、配信は `npm run sync:r2`（`generator/sync_r2.mjs`）の 2 段階です。前段が失敗した場合は後段を実行せず、既存の manifest を維持します。

```text
npm run generate -- --workers 4
  render_regions.py → extract_overlay.py → extract_network.py → build_tiles.mjs
  → build_buildings.py → build_ground_tex.py → encode_ground_webp.mjs → finalize_manifest.mjs
npm run sync:r2
  phase 1: versioned objects（v/<version>/...）を並列アップロード
  phase 2: legacy compatibility objects、archive manifest、最後に manifest.json をカットオーバー
  成功後: 保持世代外の versioned/archive を prune（失敗時は manifest を旧版のまま）
```

- 内容が変わらなかった層はバージョンが変化せず、`sync_r2` の状態比較でアップロードされません。未変更データの再実行は `totalChanged=0` になります。
- `config.json` の `r2.versionRetentionGenerations`（既定 `1`）は「現行 + 直前 1 世代」を保持します。古い version の URL は保持期間経過後に 404 になるため、通常の更新では manifest カットオーバー前に versioned アップロードが完了している必要があります。
- 大規模削除ガード（旧 unversioned キーの消失が閾値超、または任意レイヤーの消失）に抵触した場合は中止します。意図的な削除と確認できた場合のみ `--allow-mass-delete` を付けます。
- 同期の多重実行を避けるため、手動実行前に定期 service の状態を確認し、同時実行しないでください。

例: systemd user timer の確認・手動実行:

```bash
systemctl --user status rail-map-update.timer
systemctl --user start rail-map-update.service
journalctl --user -u rail-map-update.service -n 100 --no-pager
```

### 1.2 生成物と R2

- 出力先は `config.json` の `outputDir`（既定 `./dist`）、キャッシュ・同期状態は `cacheDir`（既定 `./.cache`）。
- `manifest.json` は schema 2 で、層別 `versions`（`tiles`, `terrainTextures`, `elevation`, `buildings`, `overlay`, `network`）と `manifestVersion` を持ちます。
- R2 には versioned キー、旧互換 unversioned キー、`_manifests/<manifestVersion>.json`、`manifest.json` が存在します。詳細なレイアウト・キャッシュヘッダー・ロールバックは [map-delivery-spec.md](map-delivery-spec.md)。

### 1.3 Worker のデプロイ

```bash
# 作業ツリーの対象コミット・未コミット差分を確認してから実行
git status --short
npx wrangler deploy --config worker/wrangler.toml --name <worker-name>
# 環境固有の設定ファイルを使う場合（既存 vars を保持）
npx wrangler deploy --config worker/wrangler.local.toml --name rail-map --keep-vars
```

- `worker/wrangler.local.toml` のような個人・本番設定は `.gitignore` 対象です。カスタムドメイン、R2 bindings、既存 vars、secrets をデプロイ前後で比較し、意図しない差分がないことを確認します。
- デプロイ前後で `wrangler deployments status --name <worker> --json` の version ID を記録します。secret の値は取得・出力せず、必要な場合は secret 名だけを比較します。
- Worker は assets（`worker/public`）とコード（`worker/src`）を同一デプロイで更新します。`DEFAULT_TRAIN_MODE` / `DISABLED_TRAIN_MODES` を変更すると、認証済みの index HTML に注入される設定が変わります。

### 1.4 Node origin の更新

リアルタイム表示の Node origin は、作業リポジトリを直接参照せず、検証済みコミットを展開した独立ディレクトリ（例 `~/rail-map-prod/releases/<commit>`）とシンボリックリンク（例 `~/rail-map-prod/current`）で運用すると安全です。unit の作業ディレクトリ・実行パスを固定し、更新時は新リリースを展開してリンクを切り替えてから再起動します。Node 標準の `live_server.mjs` は追加 npm 依存なしで起動できます。

環境ファイル（`live.env` 等）は mode 0600 で管理し、`LIVE_UPSTREAM_SECRET`・MOD のトークンをコマンドライン・ログへ出しません。設定変更は再起動で反映されます。Minecraft・MOD・Quadlet・自動停止設定は、地図側の更新とは独立して扱います。

## 2. 監視

### 2.1 外形・認証境界

ブラウザ相当の `User-Agent` を付けて確認します（Cloudflare は一部の既定 CLI UA を拒否することがあります）。

| 確認対象 | 期待する状態 |
| --- | --- |
| `GET /healthz`（Worker） | 200 `ok` |
| `GET /`（未認証） | 302 `/auth/login`。応答に `Clear-Site-Data: "cache"` が付く。 |
| `GET /api/live`・`/api/vehicles`・`/api/stream`（未認証） | 401 JSON `{"error":"Unauthorized"}`、`Cache-Control: no-store`。 |
| `GET /manifest.json`・`/v/...`・`/data/overlay.json`・旧 `/tiles/...`（未認証） | 401 JSON、`Cache-Control: no-store`。 |
| favicon（`/favicon.svg`, `/favicon.ico`, `/apple-touch-icon.png`） | 200、`public, max-age=86400`。 |
| `GET /auth/login` | 200 HTML。Discord モードでは OAuth への遷移と state Cookie の付与を確認（ログイン完遂は不要）。 |
| Node origin `/healthz` | 200 `ok`。秘密なしの `/api/live` 等は 403。 |
| Tunnel 経由の内部 API | `X-Live-Secret` なし／誤りは 403。Node origin を直接インターネットへ公開していないこと。 |

### 2.2 リアルタイム状態と性能

- Node origin の `GET /api/stream-stats` は `X-Live-Secret` 必須の集計専用エンドポイントです。クライアント数、hub の状態・取得回数・エラー数・キュー使用量、プロセスの RSS/heap などを返します。秘密・生座標・車両 ID は返しません。
- SSE クライアント 0 では `clientCount=0`、`timerActive=false`、`heartbeatActive=false` が正常です。接続中は live/vehicles の取得回数がクライアント数に比例せず 15 秒共有周期で増えることを確認します。
- Minecraft の状態確認は読み取り専用の `mcww -s rail status --json` を使用します。`rail-map` の statusProbe は `running` / `stopped` / `starting` / `degraded` を記録し、停止・起動中は通常取得を抑制します。閲覧者接続を理由に Minecraft を起動・停止・再起動しません。
- Cloudflare のリクエスト数・エラー数・CPU・subrequests と R2 の Put/Delete/Get・容量は、Cloudflare Analytics/GraphQL で定期確認します。無料枠の目安は Workers 100,000 requests/日、R2 10 GB-month、Class A 1M writes/month、Class B 10M reads/month ですが、実際の契約・枠は管理画面で確認してください。
- ブラウザ確認では DevTools Network で `/manifest.json` が `private, no-cache`、`/v/<version>/...` が `private, max-age=31536000, immutable`、通常再読み込みでは manifest の再検証以外に地図データの 304 が多発しないこと、`/api/*` が `private, no-store` であることを確認します。
- Node origin のログは systemd の journal、Worker のログは Cloudflare の Workers Logs / Analytics など環境の手段で確認し、ログへ秘密値を出さない運用にします。

### 2.3 車両実座標の公開判定・異常検知

- 公開 allowlist の取得失敗・期限切れ・変更時は Node origin が 503 固定コード（例 `VEHICLES_VISIBILITY_UNAVAILABLE`, `VEHICLES_VISIBILITY_CHANGED`）を返し、配信キャッシュを破棄します。HTTP `/api/vehicles` と SSE の両方が fail-closed です。
- 障害時に古いデータを 200 で返さないこと、公開範囲変更時に旧 in-flight が 200 にならないことをログ・集計で確認します。非公開データの漏洩が疑われる場合は、原因調査より先に下記の縮退手順で車両配信を停止してください。

## 3. バックアップ

### 3.1 バックアップ対象

- **R2 地図データ**: 定期更新の前に必要に応じて `manifest.json`、`_manifests/*.json`、versioned/legacy オブジェクトを一覧・保存します。大規模な移行前は、オブジェクト一覧（key / size / ETag / Content-Type / Cache-Control）と内容をローカルへ保存し、復元手順を検証します。
- **作業状態**: `config.json`、`.cache/r2_sync_state.json`（同期状態）、必要なら `dist/`。`config.json` と秘密情報はリポジトリへコミットしません。
- **設定**: `worker/wrangler.local.toml`、Node origin の環境ファイル、systemd unit/timer、Tunnel 設定など。秘密を含むファイルは mode 0600 のバックアップ先に保管します。
- **リリース**: 対象 Git commit、Worker version ID、R2 manifestVersion、Node origin の `releases/` ディレクトリ。
- **秘密情報の扱い**: バックアップ・結果 JSON・ログへ秘密値や認証クッキーを含めません。Worker の設定スナップショットは bindings と secret 名を記録し、値は保存しません。

### 3.2 復旧の基本方針

1. まず定期更新 timer / service と同期ジョブを停止または待機し、同時更新を防ぎます。
2. 影響範囲に応じて Worker・Node origin・R2・Minecraft のどれを戻すか決めます。地図データだけの問題で Minecraft や MOD を触る必要はありません。
3. ロールバック後は `/healthz`、認証境界、manifest・地図データの配信、定期同期の終了状態を確認します。
4. 原因と実施内容を記録し、未検証項目を合格扱いにしません。

## 4. ロールバックと縮退手順

### 4.1 地図データ（manifest）のロールバック

```bash
node generator/sync_r2.mjs --rollback-to <manifestVersion>
```

- `_manifests/<manifestVersion>.json` の形式・整合性を検証し、対象 versioned オブジェクトの全件存在（タイル両形式・標高・建物 index と bin・ground・overlay・network）を確認します。欠落があれば中止し、現在の manifest を変更しません。
- 旧 unversioned 互換キーも対象 versioned データから不一致分だけ復元し、最後に `manifest.json` を切り替えます。失敗時は manifest を変更しません。
- 保持期間外で versioned データが削除済みの場合はこのコマンドで戻せません。バックアップまたは元データからの再生成・再同期で復旧します。manifest だけを戻しても不整合になるため、必ず対象 versioned データの存在を確認してから実行します。

### 4.2 Worker のロールバック

```bash
npx wrangler deployments status --name rail-map --json
npx wrangler rollback <previous-version-id> --config worker/wrangler.local.toml --name rail-map
```

- 事前に旧 version の bindings / secrets 名 / custom domain が維持されていることを確認します。旧 Worker が legacy キーを読む構成では、R2 の manifest/legacy データとの整合を確認してください。
- 設定変更（vars/secrets）を伴う切り戻しは、設定スナップショットと手順を別途用意してから行います。

### 4.3 Node origin / Tunnel のロールバック

- Node origin は `current` シンボリックリンクを旧リリースディレクトリへ戻し、環境ファイルをバックアップから復元して service を再起動します。旧コードが `/api/vehicles`・`/api/stream` を持たない場合、Worker はそれぞれ 404/障害として扱い、ブラウザは HTTP fallback または Estimate になります。
- Tunnel の ingress・ホスト名・DNS を変更した場合は、変更記録とロールバック手順を事前に用意します。通常のアプリ更新では Tunnel/DNS を変更しません。
- Node origin 再起動後に sessionId が変わるため、クライアントは旧観測を破棄して新しい観測で再同期します。

### 4.4 車両位置推定の安全側切替

| 事象 | 手順・結果 |
| --- | --- |
| 非公開車両の漏洩疑い・allowlist 検証異常 | 最優先で Node origin の `MTR_UTILITIES_API_URL` を外して再起動（`/api/vehicles` は無効化）、または Worker の車両 upstream URL を外して再デプロイ。SSE は `invalidate` / 固定エラーで観測を消去。必要なら Worker を旧 version へ戻す。原因確認まで車両配信を停止。 |
| Hybrid のみ一時停止したい | Worker の `DISABLED_TRAIN_MODES=hybrid` を設定して再デプロイ。URL・既定ともに Hybrid が拒否され Estimate へフォールバック。Measured は `?trainMode=measured` の明示指定で継続。 |
| SSE のみ停止して HTTP fallback にしたい | Worker の `LIVE_STREAM_UPSTREAM_URL` を削除して再デプロイ（`/api/stream` は 404 `STREAM_DISABLED`）。ブラウザは 15 秒 HTTP fallback へ移行し、Node のクライアント 0 でタイマー停止。 |
| 車両表示を Estimate に戻したい | `?trainMode=estimate` を案内、または既定モードを `estimate` に変更。車両 relay を無効化しても Estimate は `/api/live` のみで継続。 |
| 地図データの旧世代 404 で画面が更新できない | ページの「更新」バナー操作で再読み込み。サーバー側は `--rollback-to` または新 manifest を再公開。自動リロードは行わない仕様。 |
| 定期更新が失敗した | timer/service の journal と `generate` / `sync_r2` の終了コードを確認。manifest は旧版のまま残るため、原因修正後に再実行。大規模削除ガードを安易に上書きしない。 |

## 5. ログアウト・セッション・共用端末

- Worker はログアウト `/auth/logout`、未認証 401、リダイレクト時に `Clear-Site-Data: "cache"` を返し、ブラウザの長期 private キャッシュを消去します。
- OS ユーザーを共用するブラウザプロファイルでは、キャッシュ自体がサーバー認証を再確認しません。共用端末ではブラウザプロファイルを分離するか、ログアウト後にブラウザデータを消去する運用を徹底してください。`Clear-Site-Data` 非対応ブラウザでは特に注意が必要です。

## 6. 未検証・運用上の注意

- 本番・検証環境の実測値は各検証記録に残していますが、物理 GPU・高リフレッシュ実機での性能、Firefox/Safari 実機、実タッチ端末のピンチ操作、旧 Forge/MTR クライアント・JourneyMap 互換は未検証項目として扱います。
- 高頻度真値・独立編成別の位置推定精度や、実運用での公開 allowlist 変更・自然停止/起動の全パターンは継続監視が必要です。数値保証や「検証済み」としない項目は [verification-history.md](verification-history.md) を参照してください。
- 大量アクセス・長時間接続・障害注入は、事前に承認と影響範囲（Cloudflare 無料枠、Minecraft プレイヤー、本番・staging の区別）を定めてから実施してください。
