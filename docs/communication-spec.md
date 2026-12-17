# 通信仕様

この文書はブラウザ、Cloudflare Worker、Node origin、MTR / MOD API の間のリアルタイム通信、SSE、HTTP fallback、共有取得、停止時抑制を説明します。車両位置の計算・表示そのものは [vehicle-position-estimation.md](vehicle-position-estimation.md) を参照してください。

## 1. エンドポイントと認証境界

| 区間 | エンドポイント | 認証・役割 |
| --- | --- | --- |
| ブラウザ → Worker | `GET /api/stream` | 既存セッション Cookie 必須（未認証 401 JSON）。認証済みでも GET 以外は 405。`LIVE_STREAM_UPSTREAM_URL` 未設定時は 404 `STREAM_DISABLED`。クライアントの Cookie・任意ヘッダー・クエリは Node origin へ転送しない。 |
| ブラウザ → Worker | `GET /api/live` | セッション Cookie 必須。Workers Cache API に内部キャッシュ（`LIVE_CACHE_SECONDS`、既定 10 秒）し、クライアントへは常に `private, no-store`・`X-Server-Time`。Node upstream 未設定・失敗時は R2 `live.json` を参照し、無ければ `{"ok":false,"routes":{},"players":[]}` を返す。 |
| ブラウザ → Worker | `GET /api/vehicles` | セッション Cookie 必須。Node origin の `/api/vehicles` をストリーム中継し、年齢・公開可視性ヘッダーを検証。未設定時は 404 `VEHICLES_DISABLED`。詳細は [vehicle-live-api.md](vehicle-live-api.md)。 |
| Worker → Node origin | `GET /api/stream`, `/api/live`, `/api/vehicles` | `X-Live-Secret`（共有シークレット）必須。Node origin は秘密なし／誤りを 403 JSON で拒否。 |
| Node origin 内部 | `GET /api/stream-stats` | `X-Live-Secret` 必須の集計専用 JSON。クライアント数・hub 状態・取得回数・エラー・キュー使用量・プロセスメモリ等のみ返し、秘密・生座標・ID は返さない。 |
| Node origin health | `GET /healthz` | 200 `ok`（秘密不要の稼働確認）。 |
| 認証 | `/auth/*` | Discord OAuth2 / パスワード / 前段認証モードのログイン・ログアウト。セッションは HMAC 署名 Cookie、`HttpOnly; SameSite=Lax; Secure`。 |
| 公開基本情報 | `/favicon.svg`, `/favicon.ico`, `/apple-touch-icon.png`, Worker `/healthz` | 認証前に配信。favicon は `public, max-age=86400`。 |

Worker の `/api/stream` 応答ヘッダーは `Content-Type: text/event-stream; charset=utf-8`、`Cache-Control: private, no-store, no-cache, no-transform`、`X-Accel-Buffering: no` です。Node origin からのストリームは `ReadableStream` のまま中継し、バッファリングしません。Worker は `STREAM_MAX_LIFETIME_SECONDS`（既定は `SESSION_TTL_SECONDS`、未設定なら 3600 秒）で接続寿命を制限し、寿命到達・クライアント切断時に upstream を cancel します。寿命後はクライアントが再接続し、Cookie を再認証します。

エラー本文に上流の例外文字列・秘密・生データを含めず、固定コード（`[A-Z0-9_]{3,64}`）のみ返します。

## 2. SSE イベント契約

SSE の全データは JSON で、共通の `schema: "rail-map.sse/1"`、`type`、`emittedAtMs` を持ちます。1 イベントの最大サイズは 256 KiB で、ハブ・ブラウザ双方で強制します。`event:` 名は `type` と対応し、`id:` に単調イベント ID を付けます。長期的なリプレイキューは持たず、再接続時はキャッシュまたは次サイクルの全量で再同期します。

| イベント | 主なデータ | 意味・鮮度 |
| --- | --- | --- |
| `live` | `liveRevision`, `serverTime`, `fetchedAt`, `payload`（`/api/live` と同等の完全スナップショット）, `eventId`, `cached?` | 15 秒周期の基準運行情報。新規・再接続クライアントへのキャッシュ配信は、状態が running と確認済みかつ鮮度内有効（95 秒以内・非 stale）な場合だけ行い、元の `serverTime` を保持する。 |
| `vehicles` | `vehiclesRevision`, `eventId`, `ageUpperMs`, `deliveryAllowanceMs`, `visibility`, `payload`（`/api/vehicles` と同等の完全スナップショット）, `cached?` | 15 秒周期の車両実座標観測。`ageUpperMs` は origin 年齢＋emit 遅延の上界。`visibility` は generation・epoch・validUntilMs・validForMs。 |
| `status` | `state` (`running` / `stopped` / `starting` / `degraded` / `unknown`), `reason`, `changedAtMs`, `normalZero` | Minecraft ライフサイクル・上流状態の通知。正常 0 本は `state=running` かつ `normalZero=true` で `stopped` と区別。 |
| `invalidate` | `reason`, `generation?` | 公開判定世代変更・失効・手動無効化。受信側は観測補正トラックを即時消去し、必要なら全量再同期。 |
| `error` | `scope`, `code`, `emittedAtMs` | 固定コードのみ。上流本文・秘密・例外を転送しない。 |
| `heartbeat` | `emittedAtMs`, `note` | 接続維持専用（既定 10 秒）。live/vehicles の鮮度、認証、可視性期限を更新しない。 |

`deliveryAllowanceMs` は Node の `LIVE_SSE_DELIVERY_ALLOWANCE_MS`（既定 250 ms）を基にし、ブラウザは接続レイテンシと受信後ローカル経過時間を加算して観測の受理可否を判定します。観測受理の上限は **2,000 ms** で、予測期間によって緩和しません。

## 3. Node 共有ハブのスケジュールとバックプレッシャー

`generator/stream_hub.mjs` の `SharedStreamHub` が SSE クライアントを多重化します。

- `live` と `vehicles` は別々の単調時計スケジュール（既定 15 秒、`intervalMs`）で管理します。複数クライアントは同じ取得結果を共有し、クライアント数に比例して上流取得しません。遅延・処理中のサイクルをスキップし、追いつくための連続取得（バースト）をしません。
- クライアント 0 になると `live` / `vehicles` / `status` / `heartbeat` の全タイマーを停止します。HTTP `/api/live`・`/api/vehicles` は従来どおりオンデマンドです。追加の常駐 DB や常設ジョブはありません。
- 新規クライアント接続時は現在の `status` を送信し、状態が running と確認済みの場合だけキャッシュ済みの `live` / `vehicles` を送信します。キャッシュ配信ルール:
  - `live`: `ok === true`、`stale !== true`、`serverTime`（無ければ `fetchedAt`）が現在から未来 10 秒を超えておらず、年齢が `liveCacheFreshMs`（既定 95,000 ms、クライアントの Live stale 境界と同一）以内。元の `serverTime` / `fetchedAt` を書き換えず、古い運行情報を新しい時刻として扱いません。
  - `vehicles`: 送信時点の年齢上界が 2,000 ms 以内で、`visibility.generation` が非空、`visibility.validUntilMs` が有限かつ現在より未来であること。`visibility.validForMs` は送信時点で再計算します。可視性メタデータ欠落・期限切れは fail-closed で配信しません。
  - 状態が `unknown` / `stopped` / `starting` / `degraded` のとき、および 0 人期間から状態を未確認へ戻したときはキャッシュを配信しません。停止・起動・未確認へ遷移した時点と 0 人でタイマー停止した時点で `_lastLive` / `_lastVehicleEmission` を破棄し、古い状態・公開判定の再利用を防ぎます。
- 最初のクライアントがいれば状態確認完了後（running 確認後）に直ちに取得を開始し、既存クライアントがいる場合は次の共有スケジュール取得を待ちます。
- クライアント数上限は 32、クライアントごとの送信キュー上限は 256 KiB です。書き込みバックプレッシャー中に上限を超えた低速クライアントは `SSE_SLOW_CLIENT_CLOSED` を送って切断し、再接続時に全量再同期します。
- SSE クライアントの `Last-Event-ID` は補助的な ID として扱い、長期リプレイを保証しません。
- Node origin の `/api/stream` は `X-Live-Secret` 認証後、クエリ付きの SSE ヘッダー（`Content-Type: text/event-stream; charset=utf-8`, `Cache-Control: no-cache, no-transform`, `Connection: keep-alive`, `X-Accel-Buffering: no`）を返します。

## 4. ブラウザ transport と HTTP fallback

`worker/public/routing/hybrid-transport.js` の `HybridStreamTransport` と `SseEventParser` が通信を担当します。

- SSE は `fetch('/api/stream', { headers: { Accept: 'text/event-stream' }, credentials: 'same-origin', cache: 'no-store' })` のストリーム読み取りで受信します。パーサーはチャンク境界・CRLF・複数 `data:` 行・コメント行を処理し、1 イベントが 256 KiB を超えたら fail-closed で fallback へ移行します。
- 接続ヘッダーのタイムアウトは既定 10 秒、SSE 再接続バックオフは 1 秒〜最大 60 秒（ジッター付き）です。イベント過大・非 SSE・404/503・接続断・ストリーム終了では HTTP fallback へ移行します。
- HTTP fallback は `/api/live` と `/api/vehicles` を独立した単調時計スケジュール（`intervalMs=15000`）で取得します。初回位相をずらし、前回完了後に固定待機する方式ではないため周期が延びず、遅延時もバーストしません。失敗時は 15→30→60 秒の有界バックオフ＋ジッターに切り替わります（周期は 15 秒を下回りません）。SSE 接続中に HTTP fallback を並行実行しません。
- SSE から fallback へ移行した後も `sseRetryAfterFallbackMs`（既定 120 秒）で SSE 主系を再試行し、成功すれば HTTP fallback を停止して SSE に復帰します。
- ブラウザのタイムアウト・世代管理・単一ループにより、古いレスポンスで最新状態を上書きしません。auth 401 は `onAuthExpired` で状態を消去し `/auth/login` へ誘導します。タブ非表示（`visibilitychange`）では接続・タイマーを停止し、復帰時に新しい SSE 接続（404 なら fallback）を開始します。
- 起動時のモードが Hybrid の場合だけこの transport を使用します。Estimate は `/api/live` を 15 秒周期で直接取得し、Measured（および既定モード未設定時の互換動作）は `/api/live` 15 秒＋`/api/vehicles` 約 1Hz を別ポーラーで取得します。

## 5. 停止時抑制と Minecraft ライフサイクル

Node origin は読み取り専用の `mcww_status_probe.mjs` から `mcww -s <server> status --json` を実行し、状態を正規化します。start/stop/autostop 変更コマンドは一切実行しません。

| 正規化状態 | 判定例 | 通常取得の扱い | statusProbe 間隔 |
| --- | --- | --- | --- |
| `running` | runtime running かつ minecraft running（SLP 到達可） | `live` / `vehicles` を 15 秒周期で実行 | 60 秒 |
| `stopped` | runtime stopped、または runtime running かつ minecraft stopped | `live` / `vehicles` を停止 | 60 秒 |
| `starting` | runtime starting、または minecraft starting/restarting/created | `live` / `vehicles` を停止 | 15 秒 |
| `degraded` | status 実行失敗・タイムアウト・解析不能・不明状態・SLP unreachable | 停止とは断定しない（通常取得を継続し、エラーを記録） | 60 秒（または通常周期） |
| `unknown` | statusProbe 未設定・初期状態 | 通常取得 | — |

- `LIVE_STATUS_PROBE_DISABLED=true` はローカル検証用に statusProbe を無効化します。
- statusProbe の結果は `status` イベントとして接続クライアントへ配信されます。追加クライアントには現在確認済みの状態を送りますが、**追加接続で `statusProbe` の期限や `nextDue` を延期しません**（期限は最初の接続と状態遷移で決まり、追加接続時は既存のタイマーと期限をそのまま維持）。
- クライアント 0 人になると statusProbe を含む全タイマーを停止し、hub の状態は `unknown` / `not_probed` に戻します（0 人期間の古い状態を検証済みとして再利用しない）。**0→1 人目の接続時はその場で statusProbe を直ちに実行**し、新規クライアントにはまず `unknown`（未確認）を送り、確認結果を `status` イベントで通知します。状態確認中は通常の `live` / `vehicles` 取得を開始しません。確認結果が `running` の場合だけ通常取得を再開し、`stopped` / `starting` の場合は抑制を継続します。
- **重要**: ポート接続失敗だけでは停止と断定せず、信頼できる statusProbe が `stopped` / `starting` を明示した場合のみ通常取得を抑制します。閲覧操作や SSE 接続を理由に Minecraft を起動・停止するコードはありません。
- クライアント 0 人の間は statusProbe 自体も含めて全タイマーが停止します。停止中の HTTP アクセスは既存のオンデマンド処理となり、statusProbe による状態判定・失敗時 503 等の契約は [vehicle-live-api.md](vehicle-live-api.md) に従います。頻繁な再接続時は 0→1 ごとに即時 statusProbe が実行されます（進行中の statusProbe がある場合は重複起動せず、その結果を新しい接続へ反映します）。

## 6. ヘッダー・年齢・公開判定

- SSE `vehicles` イベントの `ageUpperMs` は origin の `X-Vehicle-Age-Ms` 相当の年齢に emit までの時間を加えた上界です。イベントごとに計算し、HTTP 接続時の年齢を流用しません。
- `visibility` は Node origin の公開 allowlist の実際の失効時刻・世代・epoch を反映します。キャッシュ再配信時は `validForMs` を現在時刻から再計算します。クライアントは配送遅延・RTT・ローカル経過時間を控除し、失効後は古い観測を破棄します。
- Node origin は `LIVE_VEHICLES_VISIBILITY=public`（既定）のとき MTR 標準 API の `hidden === false` 路線だけを配信し、metadata 取得・検証失敗時は 503 で fail-closed します。`all` は明示的な運用判断時のみ使用し、Worker/origin 認証は常に必須です。
- `/api/live` の Node 上流レスポンスは MTR 標準 API の情報（列車位置そのものは含まない）で、R2 の `live.json` は `push_live_r2.mjs` が更新する代替経路です。Workers Cache API の内部キャッシュキーはリクエスト URL ではなく固定の内部キーで、クライアントへは `private, no-store` のヘッダーだけを返します。

## 7. 既知の制約・未検証項目

- 多数クライアント同時接続の本番負荷試験、1 時間を超える長時間接続、異なる回線品質での継続運用は限定的な検証にとどまります。SSE 復帰は既定 120 秒待機で、切断頻度が高い場合は fallback 通信量（クライアントごとに live/vehicles 各 15 秒）を評価して調整してください。
- 停止中 statusProbe の実機 natural stop は確認されていますが、自然起動時の `starting` 判定・復帰・再起動後 session 変更の全パターンは継続監視項目です。隔離ローカルでは stopped/starting/running と取得抑制を確認しています。
- 500 ms 程度の遅延注入では観測受理を確認していますが、恒常的に高遅延な回線での `deliveryAllowanceMs=250` の妥当性は運用計測が必要です。
- MTR 標準 API・MOD External API の仕様変更や MTR 4.0.5 以外のバージョンでの挙動は保証していません。
