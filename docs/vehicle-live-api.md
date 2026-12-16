# 車両実座標 API（Phase 5 / `/api/vehicles`）

MTR Utilities External API v1（`mtr-utilities` v0.3.0 / `feature/external-api-v1`）の TSC 車両座標を、rail-map の 2D / 3D 地図に反映するための専用 HTTP 中継です。

- 正常時は実座標を車両描画の唯一の情報源とし、取得不能時のみ既存の推定表示（MTR 標準 Map API `/api/live` 由来）へフォールバックします。
- 既存の `/api/live`（TTL・R2 フォールバック・15 秒ポーリング）、`/sdk/v1/live.js`、乗換検索、発車標、`network.json`、Phase 1〜4 / L-01〜L-11 の契約は変更しません。
- 新規ランタイム依存は追加していません（Node 標準 `fetch` / Worker 標準 / ブラウザ標準のみ）。
- 初期実装は Worker の新規座標経路で共有 Edge Cache・R2 書き込みを使用しません。

---

## 1. 経路と構成

```text
Minecraft / MTR / TSC
  ├─ MTR 標準 Map API ── live_mtr.mjs ── /api/live ── Worker ── ブラウザ（推定フォールバック）
  └─ mtr_utilities External API v1 ── live_vehicles.mjs ── /api/vehicles
                                 └─ live_server.mjs（origin 中継・X-Live-Secret）
                                     └─ Cloudflare Tunnel → Worker /api/vehicles（要認証）
                                         └─ ブラウザ（実座標 / 2D・3D 描画）
```

| ファイル | 役割 |
|---|---|
| `generator/live_vehicles.mjs` | 上流取得、厳密検証、single-flight、250 ms 成功キャッシュ、保守的年齢計算、遅延バックオフ、固定エラーコード |
| `generator/live_server.mjs` | `GET /api/vehicles` 追加（`X-Live-Secret` 認証再利用、Podman exec 不使用） |
| `worker/src/index.ts` | 認証後の独立ルート `GET /api/vehicles`（ストリーム転送、秘密ヘッダー除去、中継経過加算） |
| `worker/src/auth.ts` | 未認証 `/api/vehicles` を他 API と同様に 401 JSON で拒否 |
| `worker/public/routing/vehicle-sync.js` | DOM 非依存の検証・世代/鮮度管理・補間・ソース選択・ポーリング・診断集計 |
| `worker/public/app.js` / `view3d.js` | 共通描画モデル `getRenderableTrains(nowPerf)` と 2D / 3D / 追尾 / 詳細 / 診断の統合 |

---

## 2. 設定

### 2.1 Node origin（`live_server.mjs` / `live_vehicles.mjs`）

| 環境変数 | 既定値 | 説明 |
|---|---|---|
| `MTR_UTILITIES_API_URL` | 未設定（機能無効） | MOD 側 External API の基底 URL（例: `http://127.0.0.1:8890`）。未設定時は上流アクセスも余分なタイマーも作らず、`/api/vehicles` は `404 {"ok":false,"error":"VEHICLES_DISABLED"}` |
| `MTR_UTILITIES_API_TOKEN` | 空 | 上流 `Authorization: Bearer <token>`。中継用 `LIVE_UPSTREAM_SECRET` とは別の秘密。応答・ログ・診断に出力しない |
| `LIVE_VEHICLES_CACHE_MS` | `250` | 成功キャッシュ TTL（ms） |
| `LIVE_VEHICLES_TIMEOUT_MS` | `1500` | 上流タイムアウト（ms、レスポンス本文読み取りまで適用） |
| `LIVE_VEHICLES_DIMENSION` | `minecraft:overworld` | 対象ディメンション。現行地図と一致する値を設定 |
| `LIVE_VEHICLES_MAX_AGE_MS` | `2000` | 表示可能な最大スナップショット年齢（ms）。超過時は 503 `VEHICLES_STALE`。2000 ms 上限を緩和できず、小さい値へのみ変更可能 |
| `LIVE_VEHICLES_VISIBILITY` | `public` | 公開範囲。`public`: MTR 標準 Map API の検証済み公開路線のみ配信。`all`: 上流対象車両を全配信。それ以外は 503 `VEHICLES_CONFIG_ERROR`（`all` へフォールバックしない）。origin 再起動で反映 |
| `LIVE_VEHICLES_VISIBILITY_TTL_MS` | `60000` | 公開判定メタデータの TTL（ms、60000 が上限）。単調時計で判定し、期限切れ時は再取得成功まで公開データを返さない。車両取得完了・キャッシュ公開・各応答確定時にも妥当性を再検証する |
| `MTR_API_URL` | 未設定 | `public` モードの公開判定および `/api/live` に使う MTR 標準 Map API の基底 URL。直接 HTTP 取得（Podman exec 不使用）。恒久運用では MTR 標準 API をホストのループバック限定で公開（例: `PublishPort=127.0.0.1:8888:8888`）し `http://127.0.0.1:8888` へ直接接続する。追加の常駐プロキシは置かない |
| `LIVE_VEHICLES_MAX_BYTES` | `4194304` | 最大 JSON サイズ（4 MiB、ストリーム実測と Content-Length の両方で検査） |
| `LIVE_UPSTREAM_SECRET` | 必須 | `/api/live` と共有する中継シークレット（`X-Live-Secret`） |
| `LIVE_HOST` / `LIVE_PORT` | `127.0.0.1` / `8789` | 待ち受け（既存設定） |

### 2.2 Worker（`worker/wrangler.toml` / secret）

| 環境変数 / Secret | 説明 |
|---|---|
| `LIVE_VEHICLES_UPSTREAM_URL` | Node origin の `/api/vehicles` への Tunnel URL。未設定なら `/api/vehicles` は `404 {"ok":false,"error":"VEHICLES_DISABLED"}` |
| `LIVE_UPSTREAM_SECRET` | 既存の共有シークレット。Worker から Node origin へ `X-Live-Secret` として付与 |

実際の秘密・本番 URL はコミットしません。`wrangler.toml` にはコメント例のみがあります。

登録例:

```bash
# Worker 側
npx wrangler secret put LIVE_UPSTREAM_SECRET --config worker/wrangler.toml
# wrangler.toml の [vars] またはデプロイ環境に LIVE_VEHICLES_UPSTREAM_URL を設定

# サーバ側 origin（既存の serve:live と同じプロセスで両 API を提供）
MTR_UTILITIES_API_URL="http://127.0.0.1:8890" \
MTR_UTILITIES_API_TOKEN="<mod-token>" \
MTR_API_URL="http://127.0.0.1:8888" \
LIVE_VEHICLES_VISIBILITY="public" \
LIVE_UPSTREAM_SECRET="<shared-secret>" \
LIVE_VEHICLES_DIMENSION="minecraft:overworld" \
npm run serve:live
# -> 127.0.0.1:8789/api/live と /api/vehicles
# 全対象車両を配信する場合のみ LIVE_VEHICLES_VISIBILITY="all"（認証境界は必須のまま）
```

Tunnel は既存の `self-hosted`/`cloudflared` 設定で `http://127.0.0.1:8789` を共有し、Worker の `LIVE_VEHICLES_UPSTREAM_URL` を `https://<tunnel-host>/api/vehicles` に向けます。公開 URL は Worker の認証境界内に置きます。

Podman 環境では MOD または port forward の到達先を `MTR_UTILITIES_API_URL` に指定します（`live_transport.mjs` の `podman exec` フォールバックは車両 API には使いません）。同一ネットワーク内なら `http://127.0.0.1:<forwarded-port>`、コンテナから直接なら到達可能なコンテナ IP/ホスト名を設定してください。

---

## 3. HTTP API 契約

### 3.1 上流（参照のみ、変更しない）

```http
GET /api/v1/vehicles?dimension=minecraft%3Aoverworld
Authorization: Bearer <token>
```

- 車両 ID は Java `long` の符号付き 10 進文字列。`Number()` / ビット演算 / 丸め変換を禁止し、文字列のまま保持・比較。
- `routeId` は 16 桁 16 進文字列または `null`。照合時のみ大小文字を正規化し、先頭ゼロを保持。
- `capturedAt` は TSC 取得時刻。中継時刻に書き換えない。
- `partial: true` は部分欠損。`partial: false, vehicles: []` は正常な 0 本。
- `partial` 時も含め応答全体を検証し、不正なら 1 件も採用しない。
- `deviationMillis` の符号・意味は実機確認まで早着/遅延の断定表示に使わない。

### 3.2 Node origin `GET /api/vehicles`

- `X-Live-Secret` 必須（未認証は 403、上流へアクセスしない）。GET 以外は 405。
- 成功時: `200`、`Content-Type: application/json; charset=utf-8`、`Cache-Control: private, no-store`、`X-Vehicle-Age-Ms`。本文は上流の `sessionId` / `sequence` / `capturedAt` をそのまま保持。
- エラー時: `Cache-Control: private, no-store`、`{"ok":false,"error":"<固定コード>"}`。上流本文・秘密・内部例外は返さない。
- 内部診断（`getLiveVehiclesDiagnostics()`）にカテゴリ・上流 HTTP ステータス・最終エラーを保持（認証用シークレットは含まない）。

固定コード:

| コード | 意味 |
|---|---|
| `VEHICLES_DISABLED` | 機能未設定（Node: 404 / Worker: 404） |
| `VEHICLES_STALE` | 鮮度上限（2 秒）超過・期限切れ（503） |
| `VEHICLES_TIMEOUT` | 上流/中継タイムアウト |
| `VEHICLES_UPSTREAM_UNAUTHORIZED` | 上流 401 |
| `VEHICLES_UPSTREAM_NOT_FOUND` | 上流 404 |
| `VEHICLES_UPSTREAM_REDIRECT` | 3xx リダイレクト拒否 |
| `VEHICLES_UPSTREAM_HTTP_ERROR` | その他上流非 2xx |
| `VEHICLES_NETWORK_ERROR` | 接続・ネットワーク異常 |
| `VEHICLES_INVALID_JSON` | JSON パース失敗 |
| `VEHICLES_SCHEMA_MISMATCH` | schema/型/重複/範囲不一致 |
| `VEHICLES_PAYLOAD_TOO_LARGE` | 4 MiB 超過（実ストリーム検査） |
| `VEHICLES_CLOCK_INVALID` | `X-Server-Time` 欠損・非有限・著しい未来時刻 |
| `VEHICLES_UPSTREAM_SEQUENCE_REGRESSION` | 同一セッションで小さい `sequence` |
| `VEHICLES_UPSTREAM_INCONSISTENT` | 同一セッション・同一 `sequence` で `capturedAt` または元データが異なる |
| `VEHICLES_VISIBILITY_UNAVAILABLE` | `public` の公開判定メタデータ取得・検証不可（503、fail-closed） |
| `VEHICLES_VISIBILITY_CHANGED` | 公開判定の変更・期限切れ・メタデータ更新・設定変更（`public`/`all` 切替や `MTR_API_URL` 変更を含む）で in-flight または応答確定時の文脈が無効（503）。同じ上流 `sequence` で新ポリシーへの切替待ちの場合も同コード |

年齢計算（保守的）:

1. 上流 `X-Server-Time - capturedAt` を計算。欠損・非有限・`-10000ms` 未満の未来時刻は `VEHICLES_CLOCK_INVALID`。
2. 小さな負の時計補正（`-10000ms`〜`0`）は `0` にクランプ。
3. 上記にリクエスト開始〜応答本文完了までの経過時間を加算した値を基準年齢とする。
4. キャッシュヒット時は基準年齢に単調時計（`performance.now()`）の経過だけを加算し、`X-Vehicle-Age-Ms` を更新。壁時計補正では延長しない。
5. 年齢が 2000 ms を超えたら 200 にせず 503 `VEHICLES_STALE`。

single-flight とバックオフ:

- 同一セッション・同一 `sequence` の再取得は、`capturedAt` と元データの軽量フィンガープリントが一致する場合のみ同一世代として扱い、年齢を `max(新計算年齢, 既存基準年齢 + 単調時計経過)` で単調増加させる（壁時計後退で新鮮に見せない）。`capturedAt` や元データが異なる場合は 503 `VEHICLES_UPSTREAM_INCONSISTENT` として拒否し、旧キャッシュを上書きしない。
- 同時アクセスは同一 in-flight Promise に集約（上流要求は最大 1 件）。成功は 250 ms キャッシュ。
- 失敗時は 1, 2, 4, 8, 15 秒（上限 15 秒、ジッター付き、最大 25%）を単調時計の期限として記録し、タイマーを増やさず次のリクエスト時に判定。
- 期限切れキャッシュを 200 で返さず、エラーを正常な空配列に変換しない。

### 3.3 Worker `GET /api/vehicles`

- 既存 `requireAuth()` 必須（未認証 401 JSON、`AuthMode` / セッション境界は既存どおり）。
- 認証済みでも GET 以外は 405。
- `LIVE_VEHICLES_UPSTREAM_URL` 未設定時は 404 `VEHICLES_DISABLED`。
- 設定済み URL のみへ GET（クライアントのヘッダー・クエリは転送しない）。`X-Live-Secret` を付与し、redirect を拒否、タイムアウト 2000 ms（エラー本文読み取りまで適用）。Workers の互換日付が 2026-12-22 より前では `redirect: 'error'` が送信前に拒否されるため、実装は `redirect: 'manual'` とし、3xx 応答を明示的に検出して本文キャンセルのうえ 502 `VEHICLES_UPSTREAM_REDIRECT` を返す（Cloudflare Workers 実経路で確認・修正済み、`c70c5fb`）。
- 成功時は `X-Vehicle-Age-Ms` を厳密検証（10 進の非負安全整数のみ、空文字・空白・小数・指数・符号・負数・非有限を拒否。`0` は有効）。欠損/不正は上流本文をキャンセルして **502 `VEHICLES_INVALID_AGE_HEADER`**。
- 年齢は `ceil(検証済み Node 年齢 + max(0, Worker 中継経過))`。**2000 ms 超は上流本文をキャンセルして 503 `VEHICLES_STALE`**。2000 ms 以内なら本文をストリーム転送し、`Cache-Control: private, no-store` と加算済み `X-Vehicle-Age-Ms` を付与。上流の秘密ヘッダーや任意ヘッダー、Set-Cookie は転送しない。
- Worker / ブラウザの 2000 ms 上限は固定で、Node の `LIVE_VEHICLES_MAX_AGE_MS` を大きく設定しても緩和されません（Node 側でも 2000 ms に丸める）。
- 上流非 2xx の本文は `ReadableStream` から最大 4096 バイト（文字数ではなくバイト数）だけ読み、超過時はキャンセルする。Content-Length が上限超過なら早期拒否し、欠損・虚偽でも実ストリームで制限する。遅い本文も残りタイムアウトで打ち切る。
- エラーコードは既知コードの許可リストのみ転送し、未知コード・非 JSON・過大本文・読取エラーは `502 VEHICLES_UPSTREAM_ERROR`。上流 origin の 401/403 はビューアの認証切れにせず 502 へ変換する。origin の 404 は `404 VEHICLES_DISABLED` を明示的に返した場合のみ無効化とし、それ以外の 404 は回復可能な 502 とする。origin の 502/503/504 と許可済みコードはそのまま転送する。
- エラーはキャッシュせず `private, no-store` の固定 JSON コード。R2 `live.json` から座標を生成せず、R2 へ書き込まない。

### 3.4 公開範囲（`public` / `all`）

- `LIVE_VEHICLES_VISIBILITY=public`（未設定時既定）:
  - `MTR_API_URL/mtr/api/map/stations-and-routes` をサーバ側で検証し、`hidden === false` かつ 16 桁 16 進 ID の路線だけを公開 allowlist とする（大小文字は照合のみ正規化、先頭ゼロ保持）。
  - `hidden` が boolean でない、ID が不正、重複・衝突した路線、非公開、`routeId=null`、一覧にない未知 ID の車両は配信しない。MTR 4.0.5 の省略契約を確認できないため、`hidden` 省略は公開とみなさず fail-closed とする（既存 `/api/live` の挙動は維持）。
  - 上流スナップショット全体を先に検証してからフィルタし、フィルタ済み本文のみをキャッシュ・応答する。`partial` は上流値を維持し、意図的フィルタで `true` にしない。
  - allowlist が正常に空、または全車両除外の場合は正常な空配列（`partial` は上流どおり）。メタデータ取得・応答形式・`routes` 配列検証に失敗した場合は正常 0 本とせず 503 `VEHICLES_VISIBILITY_UNAVAILABLE`（fail-closed）。
  - メタデータは単調時計 TTL（最大 60 秒）、single-flight、タイムアウト、サイズ上限、失敗時バックオフ。期限切れ時は再取得成功まで車両キャッシュも使わず公開データを返さない。
  - 公開判定の有効性は取得開始時だけでなく、車両取得完了・キャッシュ公開・キャッシュヒット・上流応答確定の各境界で再確認する。メタデータ更新の成功ごとに内部 epoch を進め、期限切れの旧 allowlist で開始した in-flight 応答を 200 にしない（更新失敗・更新中も同様に 503）。更新後に同一内容の allowlist が取得できた場合も旧 in-flight は失敗し、次のリクエストが新 epoch で再取得する（無制限再試行はしない）。内容が変わった場合は generation も進める。
  - 現在の環境設定（`public`/`all`、`MTR_API_URL`、対象 dimension）が in-flight 開始時と一致しない場合は 503 とする。`all` のキャッシュを `public` に流用せず、モードが変わったキャッシュは破棄する。
  - allowlist 変更時は配信キャッシュを無効化し公開判定世代を進める。変更前 in-flight の結果はキャッシュ・応答に使わない。同じ上流 `sessionId`/`sequence` に異なるフィルタ結果を 200 で返さないよう、新 `sequence` が来るまで 503 `VEHICLES_VISIBILITY_CHANGED` で待つ（`sessionId`/`sequence` は捏造しない）。
- `LIVE_VEHICLES_VISIBILITY=all`: 追加のメタデータ取得を行わず、External API v1 の対象車両（非公開、未知、`routeId=null` を含む）を配信。Worker / origin 認証は常に必須で、無認証公開を意味しない。上流の `TRAIN && getIsOnRoute()` 対象外（車庫留置等）は従来どおり含まれない。`all` でも `/api/live` の非公開路線除外は変わらないため、推定フォールバック時に非公開車両が表示されない場合がある。
- 公開設定は origin の環境変数でのみ変更でき、クライアントのクエリ・Cookie・ヘッダー・URL パラメータでは変更できない。誤値は 503 `VEHICLES_CONFIG_ERROR` で `all` にフォールバックしない。
- TTL・既に配信済みクライアントの年齢（最大 2 秒）・標準 API キャッシュにより、公開設定変更は即時回収を保証しない。機密性が厳しい場合は変更前に車両配信を停止する。`all` は明示的な運用判断としてのみ設定する。

---

## 4. ブラウザの状態管理・描画・ソース選択

### 4.1 検証と世代管理

- `vehicle-sync.js` は DOM 非依存。Node から直接 import 可能。
- `validateVehicleSnapshot` / `parseVehicleSnapshotText`: schemaVersion、sessionId、安全整数 `sequence`/`capturedAt`、対象 dimension、有限 XYZ、正の length/width、非負速度、整数 index、重複 ID / index、4 MiB 上限を検証。`deviationMillis` と `realTimeSchedule` は時刻表なしを表す `null` を許容し、`0`/`false` へ変換しない（MOD の `ApiJsonSerializer` 出力と契約一致）。無効応答は全体拒否。
- 履歴は最大 **3 世代**。同一セッションの小さい `sequence` は無視、同一 `sequence` の再送は鮮度・補間アンカーをリセットしない（欠番は許容）。旧セッション ID を覚え、新しいセッション後の遅延応答で巻き戻さない。リクエスト世代も併用し、停止・再開時の古い応答を破棄。
- `capturedAt` 逆行・同値・過大間隔（暫定 5000 ms 超）では補間履歴をリセットし、リセット後は 1 世代から開始。
- 受信時の年齢は `X-Vehicle-Age-Ms + RTT` を加算し、以後 `performance.now()` の差分のみ加算。`X-Server-Time` を Worker 現在時刻の代わりには使わない。鮮度判定はこの保守的な値（+RTT 後 2000ms 上限）のままとし、描画時刻は別の単調な連続描画時計（受信ごとの age/RTT 変動を経過時間の最大 25% で滑らかに補正）で管理する。
- 受信した `X-Vehicle-Age-Ms` は Worker と同じく厳密な 10 進非負安全整数のみ有効。年齢 + RTT が 2000 ms を超える受信は既存の新鮮な世代・セッション状態を上書きせず失敗（バックオフ）として扱う。

### 4.2 ポーリング

- `/api/live` とは独立した単一ループ（`VehiclePoller`）。`setInterval` で重複取得せず、前回完了後に次回をスケジュール。
- 通常 1 秒間隔、失敗時バックオフ 1/2/4/8/15 秒（ジッター付き）、ブラウザタイムアウト 3000 ms。
- 非表示タブでは停止し in-flight を abort。`列車`レイヤー非表示かつ列車タブ・追尾・選択・診断のいずれも未使用なら停止。再表示時は即時取得し、長時間停止後は補間をリセット。
- 永続的な無効化は明示的な `404 VEHICLES_DISABLED` のみに適用し、高速再試行せず停止して既存の推定表示を維持。その他の 404・エラーは回復可能な中継障害としてバックオフ再接続する。
- Worker 自身の 401 は認証切れとして扱い、推定表示で認証を回避せず `/auth/login` へ誘導。origin の認証失敗は Worker が 502 に変換するためビューアのログイン切れと混同しない。

### 4.3 補間と車体形状

- 号車は `index` の一致でのみ対応。アンカー A/B の X/Y/Z を線形補間。
- 描画時刻 `T` = 最新受信アンカーから算出した上流時刻 − 補間遅延 1500 ms。最大 3 世代 `S0,S1,S2`（`capturedAt` 昇順）から `T` を含む隣接 2 世代だけを選び（`S0/S1` または `S1/S2`）、係数を `clamp((T-A)/(B-A),0,1)` とする。1 世代のみなら当該世代、`T` が最古以前なら最古、最新以後なら最新にクランプし外挿しない。最新の S2 を古い区間の補間終点に混ぜない。
- 車両の存在と号車 `index` 集合は最新の正常なスナップショットを正とし、消滅車両・欠落号車を古い世代から復活させない。選択区間の両端で同一車両・同一号車 `index` を確認できない場合や路線変更時は最新の有効位置へスナップし、別の車両・号車を対応付けない。位置モデルは最新メタデータの `capturedAt` を保持し、内部の描画時刻を `renderedAt` として区別する。区間外クランプ回数を診断用に集計する。
- アンカー順序反転は直接対応と反転対応の距離誤差が明確に小さい方を採用し、誤差がほぼ同値（相対5%以内）の場合は前回の車両軸方向との内積が大きい対応を優先する（1Hz でアンカー間隔以上移動する高速走行時の誤反転防止）。同一点アンカー、急な向き変更（暫定 約78°超）、寸法変更、編成（号車 index 集合）変更、速度・経過時間に基づく飛び越え閾値（`速度×Δt×1.5 + 10m`）超過は補間せず、描画時刻が属する選択区間の次世代スナップショット（routeId が最新と一致する場合は `pairNext`、そうでない場合は安全側で最新）へスナップする。新規出現車両も次世代に存在すればその raw 位置を保持し、補間開始時の後方ジャンプを防ぐ。真の瞬間移動・折返し・編成変更・セッション変更の安全側スナップは維持する。
- 新規・消滅車両、欠落号車は補間せず、最新スナップショットに存在する有効号車のみ描画。
- 車体形状: `center=(A+B)/2`, `u=normalize(B-A)`, `end1/end2=center∓u*L/2`。軸長がほぼ 0 なら正規化せず `directionUnknown` として中心マーカー（2D 円 / 3D は車体ボックス省略）。Y はアンカーのまま保持し地形標高へ置換しない。
- 既存 `carSegs` には端点ではなく算出した `end1/end2`、号車ごとの `width`/`length` を渡す。2D は号車別幅で描画、3D は号車別 `width/2` とアンカー Y を使用。
- 代表位置は利用可能な号車中心の算術平均。実座標モードでは進行方向矢印・先頭車ヘッドライト・「1号車が先頭」表示を行わない。

### 4.4 ソース選択

| 条件 | 表示 |
|---|---|
| 有効な実座標・完全（0 本含む） | 実座標のみ（`実座標`） |
| 有効な実座標・部分欠損 | 有効な号車のみ実座標（`実座標（一部欠損）`） |
| 一時的な通信失敗、直前データが鮮度内 | 直前実座標を保持（外挿なし） |
| 無効・未取得・期限切れで既存 LIVE が有効 | 推定のみ（`推定`） |
| 両方無効 | 列車非表示（`取得停止`）。地図・静的機能は維持 |
| 復旧 | 実座標のみへ戻す |

- 通常表示は全体単位で切り替え、実座標と推定を混在させない。部分欠損を推定で埋めない。
- ソース切替・セッション変更時は選択・追尾・推定 smoother の状態を破棄。部分→完全のラベル変更のみでは選択を維持。
- `getRenderableTrains(nowPerf)` を 2D `frame()`、3D `setLiveProvider()`、ヒットテスト、追尾、列車タブ、検索が共有。推定 smoother（`TrainVisualSmoother`）は実座標に適用しない。

### 4.5 列車詳細・路線情報

- 路線照合は `routeById` / `routeIdxById` を大小文字のみ正規化した索引で行い、衝突を検出。未知路線・非公開路線・`routeId: null` は車両 API の公開設定（既定 `public` では配信側で除外）に従いつつ、届いた場合は路線情報なしで実座標描画可能とし、路線詳細ボタンを無効化。
- API の路線名・行先・次駅名・実速度・号車寸法・色（0..0xFFFFFF の RGB 検証後 CSS 化）を使用し、文字列は `escHtml` でエスケープ。
- 速度 0 は「停止中」と表示し、駅停車とは断定しない。加速/巡航/減速や発車までの秒数は推定表示しない。`deviationMillis` は遅延判定未確認として早着/遅延を断定しない。
- 実座標モードでは次駅 ID・停車 index・ETA・路線タイムラインを捏造せず省略/不明表示。部分欠損時は「取得 n 両」、完全時は有効号車数を表示。

---

## 5. 診断モード（初期無効）

URL に `?vehicleDiag=1` を付けた場合のみ有効になります。通常表示とは分離し、パネルと 2D/3D の別レイヤーで実座標と推定を同時表示します。

- 比較時刻は**最新スナップショットの生 `capturedAt`**。実座標は `getLatestRawVehicles()`（補間なし・alpha=1）の生アンカーから生成し、推定は同じ `capturedAt` を `computeLiveTrains(..., { serverTimeMs: capturedAt, skipSmoother: true, skipFollow: true })` で再評価します（描画フレーム時刻や壁時計は不使用）。通常描画の補間済み列車はそのまま維持します。
- 位置比較は実座標・推定の双方について有効な号車端点から中心を算出し、その算術平均（同じ代表位置定義）で行います。推定モデルの `headPos` は使いません。編成両数または号車 index 構成が一致しない場合は `consist_mismatch` として主統計から除外します。
- `partial: true` のスナップショット全体は主精度統計から除外し `partial_snapshot` カウンターへ記録します。曖昧 UID (`ambiguous_uid`)、手動未対応 (`unmatched`)、同一推定 UID への重複対応 (`duplicate_estimate_uid`)、無効座標 (`invalid_coords`)、推定時間範囲外/未発見 (`out_of_range`)、編成不一致 (`consist_mismatch`) も除外理由別に記録します。
- 同一 `(sessionId, sequence, vehicleId, estimateUid)` は重複集計しません。セッション変更時は旧手動対応を破棄します。自動最近傍対応は行いません。
- 比較処理は新規に採用された `sequence` または手動対応変更時のみ実行し、毎フレームの推定再計算や全件 Map 構築は行いません。診断無効時は比較処理を実行しません。
- 集計: 3D 距離、水平距離、Y 差、速度差の件数・中央値・p95・最大、サンプル数、除外件数と理由。補間区間外クランプ回数。描画遅延、実測取得間隔（sequence / capturedAt 差分・欠番）、年齢ヘッダー・RTT、描画時間、CPU（描画処理の代理値）、ヒープ、リクエスト数、ペイロードサイズ、上流 MSPT/GC（API v1 非提供のため N/A）。
- 診断オーバーレイの実座標・推定マーカーと比較線は 2D/3D とも統計入力と同じ同時刻の中心座標を使用し、除外対象の pair には比較線を描画しません。
- サンプル・取得履歴・リソース履歴は各最大 256 件の固定上限。明示的な「JSON出力」ボタン押下時のみローカルにダウンロードし、自動送信・永続化は行いません。

---

## 6. 制約・配信コスト

- 初期値は暫定です（MOD 取得間隔 5 ticks / Node キャッシュ 250 ms / ブラウザ 1 Hz / 補間遅延 1500 ms / 鮮度上限 2000 ms）。実機の RTT・TPS 低下・高負荷で成立しない場合は計測して調整します。
- ブラウザ 1 台の連続表示（1 Hz）は 3600 リクエスト/時。100 KiB 無圧縮応答を仮定すると約 352 MiB/時です。実際の応答サイズ・圧縮率・利用者数・Cloudflare プラン条件で評価が必要です。
- Node の single-flight は MOD へのアクセスを集約しますが、Worker↔ブラウザ間の通信量は減らしません。4 Hz の上流取得は 4 Hz の公開配信を意味しません。
- 初期実装は Edge Cache 不使用。利用者数に比例する Worker/Tunnel 通信量を測定し、必要時のみ別途配信方式を検討します。プラン変更・有料リソース・本番デプロイは運用者承認後に行います。
- 停止時通信抑制と SSE / WebSocket の設計・比較案は [phase7-transport-efficiency-design.md](./phase7-transport-efficiency-design.md) にまとめています（未実装・未採用、Phase 7 の設計課題）。
- Phase 7 の観測補正型推定（Hybrid）と SSE の実装・契約・検証は [phase7-hybrid-train-and-sse.md](./phase7-hybrid-train-and-sse.md) / [phase7-verification-and-manual-tests.md](./phase7-verification-and-manual-tests.md) を参照。既存 `?trainMode=hybrid|estimate|measured` の明示切替で選択でき、既定動作・既存 HTTP 契約は維持しています。
- 2026-12-16 の Cloudflare 試験環境（分離した origin/Tunnel/Worker `rail-map-staging`）での実通信検証結果は [phase6-integration-verification.md](./phase6-integration-verification.md) 10章、手動試験・撤去手順は [phase6-manual-test-guide.md](./phase6-manual-test-guide.md) を参照してください。
- 上流の対象は `TRAIN && getIsOnRoute()`。車庫留置や非対象交通機関は含まれない前提です。アンカーは台車中心/周辺サンプルであり車体端点・進行方向・ロール角を示しません。

---

## 7. ロールバック

API 設定を外すだけで従来の推定表示へ戻せます。

1. Worker から `LIVE_VEHICLES_UPSTREAM_URL` を削除（または空に）して再デプロイ →
   `/api/vehicles` は `404 VEHICLES_DISABLED`、ブラウザは 1 回の確認後に取得停止し、既存 `/api/live` 推定表示を継続。
2. 併せて Node origin の `MTR_UTILITIES_API_URL` を外して再起動すれば、MOD への車両 API アクセスも停止。
3. 既存 `/api/live`・R2 `live.json`・SDK・検索・発車標は変更していないため、追加のデータ移行や削除は不要。

---

## 8. テスト

```sh
npm test
npm run typecheck
node --expose-gc generator/bench_vehicles.mjs
```

- `test/live-vehicles.test.mjs`: 上流検証、fixture、single-flight/キャッシュ/年齢/バックオフ/タイムアウト/サイズ超過/シークレット非漏洩、mock HTTP origin を使った `live_server` 統合。
- `test/vehicle-worker.test.mjs`: Worker 認証・405・無効時 404・ストリーム転送・中継経過加算・ヘッダー除去・固定エラー。
- `test/vehicle-sync.test.mjs`: ブラウザ状態の検証/世代/鮮度/補間/形状/ソース選択/ポーリング/診断上限。V-R08 の偽時計・期限切れ境界・並行取得・`all`/`public` キャッシュ分離、V-R09 の鮮度/失敗/復旧/セッション/認証/無効時オーバーレイ制御も含みます。
- `test/vehicle-integration.test.mjs`: MOD の本番シリアライザー `ApiJsonSerializer.serializeVehicles` で生成した合成 fixture（`mod-serializer-*.json`、実 API 録画ではない）を、mock HTTP origin → Node `live_server`（`public` フィルタ）→ Worker handler → `VehicleSyncState` まで結合し、ID 文字列・号車 index 欠番・Y 座標・partial・HTTP 本文非漏洩を検証します。MTR 4.0.5 の `RouteSchema.hidden` 契約も確認します。
- V-R01〜V-R08 の自動テスト（3 世代区間選択・連続性、raw/同時刻診断と除外、Worker/Node/browser の鮮度検証、`public`/`all` 公開制御と HTTP 本文非漏洩、Worker の 4096 バイト有界エラー読取とコード許可リスト、公開判定境界の再検証）を含みます。2026-12-16 時点で 103/103 成功・型検査成功（Workers redirect 回帰 1 件、補間ペアリング・通信遅延変動下の連続描画回帰 2 件を追加）。
- 既存テスト（`/api/live`、SDK、経路検索、L-01〜L-11、B-01〜B-08 等）も継続実行。
- `generator/bench_vehicles.mjs` は Node 上の合成データによる補間/モデル生成のマイクロベンチです（ブラウザ 2D/3D や実機 MSPT の代替ではありません）。

検証環境・実機未確認事項は [vehicle-live-api-verification.md](./vehicle-live-api-verification.md) を参照してください。
