# Phase 7 設計比較案: 停止時通信抑制と SSE / WebSocket 配信

> **履歴文書（設計比較資料・現行仕様ではない）**: 実装前の停止時通信抑制と SSE/WebSocket の比較検討資料です。現行の通信仕様は [communication-spec.md](communication-spec.md)、分類は [verification-history.md](verification-history.md) を参照してください。

> 更新注記（2026-12-16 夜）: 後続の Phase 7 実装指示書で「SSE を採用する方針」「15秒周期固定」「Hybrid 候補」が確定しました。実装・契約・検証は [phase7-hybrid-train-and-sse.md](./phase7-hybrid-train-and-sse.md) と [phase7-verification-and-manual-tests.md](./phase7-verification-and-manual-tests.md) を参照してください。本資料は比較検討の経緯資料として保持し、SSE/WebSocket の採否や15秒周期に関する記載は後続文書を優先します。

> 状態: **設計・調査・比較案のみ（2026-12-16）**。配信方式の変更は実装しておらず、SSE / WebSocket のどちらも採用していません。現行の HTTP ポーリングと `/api/live` は変更しません。正式な採用判断は、本設計に基づく計測・検証と運用者承認の後に行います。

## 1. 目的と前提

- Cloudflare はドメイン取得費用を除き Free 枠で運用し、本番 Worker `rail-map` と試験 Worker はアカウントあたりの Workers Free 枠（100,000 リクエスト/日、UTC 0時＝日本時間 9時リセット、CPU 10ms/呼び出し、メモリ 128MB）を共有します。
- 2026-12-16 時点の公式資料で確認した条件:
  - Workers Free: 100,000 requests/day、CPU 10ms/invocation、Memory 128MB、Subrequests 50/request。HTTP リクエストの wall time 上限はないが、runtime 更新時の旧プロセス猶予は最大 20 分。静的アセットは通常 Free/無制限だが、`run_worker_first` のパスは Worker を呼び出し 1 request として計上され、上限超過時は 429 になる（[pricing](https://developers.cloudflare.com/workers/platform/pricing/)、[limits](https://developers.cloudflare.com/workers/platform/limits/)、[static assets billing](https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/)）。
  - Workers の WebSocket は Upgrade 接続が 1 request として課金され、Worker を経由する WebSocket メッセージは request 数には数えない（上記 pricing）。一方、Durable Objects の request/message/duration/storage は別枠で、Free は SQLite backend のみ、duration 13,000 GB-s/日・requests 100,000/日、WebSocket 着信メッセージは課金上 20:1 換算、hibernation の条件あり（[DO pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/)）。本工程では DO を導入していません。
  - R2 は既存バケットを参照のみ。本番・試験とも新規書き込みなし（[R2 pricing](https://developers.cloudflare.com/r2/pricing/)）。既存アカウントには 2026-12-12 作成の R2 Paid サブスクリプションが元から存在し、今回変更していません（新規の有料契約・課金変更なし）。
- 本工程の実通信試験（[phase6-integration-verification.md](./phase6-integration-verification.md) 10章）では、Cloudflare 試験環境の Workers リクエストは初期自動試験全体（予備の認証試験・補助スクリプトを含む）で **122 requests / 0 invocation errors**、Workers CPU P50 1.439ms / P90 2.573ms（新規試験 Worker 群の analytics。tail 個別値は 0〜2ms）、Node origin は約 7 秒・8 リクエストで CPU 約 142ms（1コアの約 2.0%）、RSS 76→85MB（cgroup MemoryCurrent 21.8→29.1MB）でした。当日の本番 `rail-map` は 24 時間で約 4,299 requests（既存トラフィック＋CF-10 確認数件）、Free 枠 100,000 に対する余裕は大きい状態です。
- 本設計比較の対象は次の2点で、実装・本番反映・追加の常駐プロセス・Minecraft の自動起動は行いません。
  1. Minecraft 停止時間の長さを考慮した取得抑制
  2. 既存 Node origin が最新データを共有し、Worker が認証と中継を行う SSE / WebSocket 配信の比較

## 2. 現行コードの調査結果（2026-12-16 時点）

| 項目 | 現行実装・実測 | 影響・課題 |
|---|---|---|
| 車両 API ポーリング | `worker/public/routing/vehicle-sync.js` の `VehiclePoller`。通常 1 秒間隔、前回完了後に次回を `setTimeout` で予約、in-flight は常に最大 1。ブラウザ fetch タイムアウト 3 秒。 | 表示中の通常利用で 3,600 requests/時/タブ。 |
| 車両 API 失敗時 | 失敗回数に応じ 1/2/4/8/15 秒（上限 15 秒、ジッター付き）。明示 `404 VEHICLES_DISABLED` のみ永久停止。401 は認証切れとしてログインへ。その他 404・502・503・504 等は回復可能として再試行を継続。 | Minecraft 停止中も最大 15 秒間隔で再試行が続く。停止・起動中・一時障害・正常な 0 本を区別していない。 |
| タブ非表示 | `document.visibilitychange` と `VehiclePoller.setActive()` で非表示時は in-flight を abort しタイマー停止。再表示時は即時再取得し、長時間停止後は補間履歴をリセット。既存ブラウザ試験で非表示 3.2 秒間の車両 API 0 件を確認済み。 | 非表示タブによる無駄な取得はすでに抑制される。ただし表示中の停止サーバーへの 15 秒再試行は残る。 |
| `/api/live` ポーリング | `app.js` で起動時 `pollLiveMtr()`、以後 `setInterval(pollLiveMtr, 15_000)`。`document.hidden` なら即 return しリクエストしない。タブ復帰直後の即時呼び出しはなく、次の 15 秒タイマーを待つ。 | 非表示中の通信は止まるが、表示中は 240 requests/時/タブ。Minecraft 停止中も 15 秒周期でリクエストが続く。Worker の `/api/live` は Edge Cache 10 秒（`LIVE_CACHE_SECONDS=10`）と Node 側 5 秒キャッシュ（試験設定 `LIVE_SERVER_CACHE_MS=5000`）で上流は集約されるが、**ブラウザ→Worker の受信リクエスト数は減らない**。 |
| Node 車両 origin | `generator/live_vehicles.mjs`。成功キャッシュ 250ms、single-flight で MOD 上流取得を最大 1 本に集約、上流タイムアウト 1500ms、失敗時は 1/2/4/8/15 秒バックオフ（タイマーなし・次リクエスト時判定）。MTR メタデータ TTL 60 秒、公開判定 fail-closed、期限切れ・更新失敗時は 503。 | リクエストがない限り Node/MOD へアクセスしない（常駐タイマーなし）。利用者 0 人なら追加取得は発生しない。停止中でもブラウザがあれば request ごとに判定・バックオフ。 |
| 上流 MOD 取得 | mtr-utilities External API は既定 4Hz（5 ticks）。Node の single-flight と 250ms キャッシュが最大取得頻度を抑える。 | 4Hz はブラウザ配信頻度ではなく、配信を SSE/WS 化しても上流取得仕様は現時点で変更しない。 |
| 配信形式 | `/api/vehicles` は全量 JSON（実データ 75〜77 台、無圧縮 65.4〜66.7KB、Cloudflare の Brotli 圧縮後 13.3KB・約20.0%）。`/api/live` は無圧縮 36.3KB、Brotli 後 7.5KB（約20.6%）。 | 全量 JSON は再接続・欠損時に単純で安全。差分・バイナリ化は通信量減の候補だが、欠損・再接続時の全量再同期契約が必須。 |
| 認証・鮮度 | Worker が `requireAuth()` で全 API を保護。Worker の `/api/vehicles` は `X-Vehicle-Age-Ms` に中継経過を加算し 2000ms 超を 503。ブラウザは受信時 RTT を加算し、2000ms 超の鮮度切れを表示しない。 | 長時間ストリームでも接続時認証・初回鮮度だけでは不十分。イベントごとの公開範囲・鮮度・sessionId・sequence の維持が必要。 |
| リソース | Workers CPU は tail で 0〜2ms/リクエスト（Free 10ms 内）。長寿命ストリームは HTTP wall time 上限なしだが runtime 更新で最大 20 分後に切断され得る。 | 非課金の「接続維持可能」と「Free 枠内」「10ms CPU 内」「切断後復帰」は別に計測する必要がある。 |

## 3. Free 枠の見積もり（現行方式）

`run_worker_first = true` のため、HTML/JS/CSS/SDK/タイル/マニフェスト等の静的ファイル取得も Worker 起動として 1 request ずつ計上されます。ログイン画面・ログイン POST・リダイレクト・401 応答も同様です。下表は API のみの概算で、静的アセット・地図タイル・ログイン・他 Worker は含みません。

| 条件（1 タブ・1 人） | `/api/vehicles` 1Hz | `/api/live` 15秒 | 合計 API requests |
|---|---:|---:|---:|
| 1 時間 | 3,600 | 240 | 3,840 |
| 4 時間 | 14,400 | 960 | 15,360 |
| 24 時間開きっぱなし | 86,400 | 5,760 | 92,160 |
| 10 人・4 時間 | 144,000 | 9,600 | 153,600（Free 枠 100,000/日を超過） |

- 実測サイズ（Cloudflare 試験環境、2026-12-16）: `/api/vehicles` 無圧縮 65,447〜66,687 bytes（補助バッチ中央値 66,186 bytes）、Brotli 圧縮後 13,337 bytes（約 20.0%）。`/api/live` 無圧縮 36,250 bytes、Brotli 後 7,465 bytes（約 20.6%）。
- 10 人・4 時間の API データ量は、無圧縮で約 9.5 GiB（`/api/vehicles` 主体、live 含む概算）、Brotli 後で約 1.9 GiB。Cloudflare の Workers には帯域の個別従量課金がない一方、Free 枠では request 数が主制約であり、Tunnel の利用条件・R2 読み取り・ブラウザ負荷は別に確認が必要です。
- 現行のまま Minecraft が停止していても表示タブがあれば `/api/vehicles` は最大 15 秒間隔（約 240/h）で再試行し、`/api/live` は 15 秒間隔（240/h）で継続するため、停止中の 1 タブでも概ね 480 requests/時（約 11,520/日）が発生し得ます。停止・起動・正常 0 本を区別しないため、停止時間が長い運用では削減余地が大きいです。
- 例（仕様書の試算条件）: 24 時間閲覧のうち 4 時間稼働・20 時間停止とし、停止中は 1 分に 1 回の確認に抑えた場合、API 取得回数は 92,160 → 16,560/日（約 82% 減）。これは現行実測値ではなく設計上の理論値であり、静的アセット・タイル・認証・複数タブは含みません。

## 4. 停止時通信抑制の設計候補

### 4.1 状態の区別

ブラウザ・Worker・Node origin の間で、少なくとも次の状態を区別できる契約を検討します。

| 状態 | 判定根拠（案） | 表示・取得方針（案） |
|---|---|---|
| `running` | MTR/MOD の正常応答、または既知の正常セッション | 従来どおり車両 1Hz・live 15秒（または後述のストリーム）。 |
| `stopped` | 試験専用 origin/上流が接続拒否または明示的な停止状態を、十分な回数・期間連続して確認 | 車両の高頻度取得を停止し、30〜60 秒の低頻度状態確認へ。鮮度内の旧車両は 2 秒上限で消去し、推定データも別途鮮度判定。 |
| `starting` | 停止後の接続試行・起動処理中・一時的な上流エラー | 短いバックオフで状態確認。起動検知後は即時取得・復帰。旧セッションのデータと混在させない。 |
| `degraded` | タイムアウト・5xx・認証/公開判定失敗など停止と断定できない障害 | 従来の厳格な fail-closed とバックオフを維持。停止と誤判定して取得を止めない。 |
| `normal_zero` | 正常な 0 編成（HTTP 200、`partial:false`、空配列） | 停止ではない。推定列車を出さず「0 本」を正常表示。 |

停止判定は曖昧なら従来どおり安全側（鮮度・認証・公開範囲の厳格な扱い）に倒し、`stopped` を推測で確定しません。Node origin は既存の lazy な single-flight/キャッシュを維持し、ブラウザや Worker からのリクエストで Minecraft を自動起動する機能は追加しません。`mcww` の停止条件・自動停止 timer も変更しません。

### 4.2 取得抑制の候補方式

1. **ブラウザ側の停止時バックオフ**: `/api/vehicles` の応答コードまたは状態 API で `stopped` を明示的に区別できた場合に限り、バックオフ上限を 30〜60 秒へ拡大。`running` 復帰・タブ復帰・ユーザー操作時は即時取得。`degraded` は既存上限 15 秒を維持。追加の常駐プロセスは不要。
2. **軽量な状態確認 API の集約**: `/api/status` のような軽量エンドポイント（または既存 `/api/live` 応答の状態フィールド）を、停止中は 30 秒または 60 秒間隔で確認。Worker の Edge Cache/Node の状態キャッシュ（例 5〜15 秒）で複数ブラウザ・上流参照を集約し、Node は状態変化時のみ取得を再開。認証は必須のまま。停止中の live/vehicles 高頻度取得は止める。
3. **フェーズ段階案**: Phase 7 初期はブラウザ側の状態別バックオフ（方式1）＋既存 API のエラー契約拡張を最小変更で検証し、必要なら状態 API を追加。SSE/WebSocket 採用時はストリームの `status` イベントに状態を含め、別ポーリングを不要にする。

### 4.3 パラメータ比較（理論値、1 タブ・24 時間・うち 4 時間稼働）

| 方式 | 停止中の確認間隔 | 稼働 4 時間 | 停止 20 時間 | 合計 API requests/日 | 92,160 比 |
|---|---:|---:|---:|---:|---:|
| 現行（24h 開きっぱなし・停止を区別しない単純計算） | 対象外 | 15,360 | 76,800（20h もフル頻度） | 92,160 | — |
| 現行の失敗時上限 15 秒を停止中も継続（live 15 秒込み） | 15 秒 | 15,360 | 9,600 | 24,960 | 約 73% 減 |
| 停止中 30 秒確認（combined） | 30 秒 | 15,360 | 2,400 | 17,760 | 約 80.7% 減 |
| 停止中 60 秒確認（combined） | 60 秒 | 15,360 | 1,200 | 16,560 | 約 82.0% 減 |

※ 仕様書の例と同様に API 取得回数の概算。現行の停止中実測はまだ長時間計測しておらず、上表は契約変更後の理論値です。複数タブ・静的アセット・地図タイル・ログインは含みません。起動検知遅延は 30 秒方式で平均約 15 秒・最大 30 秒程度、60 秒方式で平均約 30 秒・最大 60 秒程度が目安で、許容値は運用者と決めます。

## 5. SSE / WebSocket の比較設計

### 5.1 比較表

| 比較対象 | 現行 HTTP ポーリング | SSE（EventSource / HTTP ストリーム） | WebSocket |
|---|---|---|---|
| 方向・用途 | クライアント主導の取得 | サーバー→クライアント一方向。live/vehicles/status を単一ストリームに多重化しやすい | 双方向。今回はクライアント→サーバーのリアルタイム操作要件がないため過剰だが、将来の操作・チャット等には拡張可能 |
| 接続・認証 | 各リクエストで Cookie 認証・401 検出 | 同一 origin の Cookie を接続時に使用。`EventSource` はカスタムヘッダを付けられないが同一 origin Cookie は送信される。接続時に Worker が認証・セッション期限を確認し、ストリーム応答で認証失敗を返す。ログアウト・期限切れ・role 変更時に既存ストリームを閉じる契約が必要 | Upgrade 時に Cookie 認証。401 なら Upgrade を拒否し HTTP へ fallback。接続後のセッション失効・ログアウトはサーバー主導 close と再接続時認証で扱う。メッセージ単位の再認証はしない |
| Cloudflare Free の request 計上 | 1 リクエスト/取得（静的アセットも `run_worker_first` で計上） | 1 HTTP リクエスト/接続・再接続。イベントごとの Worker request は増えない。ただし接続が切れるたびに再接続 request。Worker の wall time 上限はないが runtime 更新で最大 20 分猶予後に切断され得る | Upgrade 1 request/接続。Worker 経由メッセージは Worker の request 数に数えない。runtime 更新・切断で再接続が必要。DO を使う場合は別枠（request/メッセージ 20:1 換算/duration/storage/hibernation）で追加承認が必要 |
| Worker 中継 | 取得ごとに Worker 実行・Node subrequest | 接続ごとに Node へのストリーム subrequest を 1 本張り、`ReadableStream` で中継。イベントごとの上流取得は発生しない。接続が長いほど CPU はイベント中継時のみ発生するが、Free 10ms CPU 制限・メモリ 128MB との関係を実測必須。低速クライアントは有界バッファ、追いつけなければ切断・再同期 | WebSocket Upgrade を Worker で中継（または WebSocketPair）。イベントごとの CPU/メモリ・送受信バッファを実測。DO を使う場合は別途無料枠・制約・運用手順を確認し承認を得る。今回の候補は DO なしの単純中継を先に評価 |
| 再接続・順序 | 毎回新しい完全応答。クライアントが世代/sequence を管理 | 自動再接続に頼らず、`Last-Event-ID` 相当の sequence/session を持つ。切断・欠損・session 変更時は全量スナップショットへフォールバック。バックオフ＋ジッターで再接続集中を防止。HTTP API は互換性・fallback 用に維持 | 同様に再接続バックオフ＋ジッター、session/sequence 再同期、必要なら HTTP fallback。メッセージ順序・重複はプロトコルで明示 |
| データ形式・圧縮 | JSON 全量。実測 Brotli 約 20% | テキスト SSE イベント内に JSON 全量またはコンパクト JSON。Cloudflare の圧縮挙動・ストリーム中のバッファリングを実測。イベント名・id・retry は小さく、車両データは全量再同期を基本に、差分は欠損検知時全量へ戻す設計 | テキストまたはバイナリ（例: コンパクト配列/バイナリ）。permessage-deflate 等の有無・圧縮率・CPU を実測。差分は SSE と同様に全量再同期必須 |
| 鮮度契約 | HTTP ヘッダー `X-Vehicle-Age-Ms` に中継時間を加算。受信時 RTT を加算し 2 秒上限 | **接続時の HTTP ヘッダーを再利用しない**。各イベントに `capturedAt`、`sequence`、`sessionId`、`serverSentAt`（または単調時計基準）、鮮度期限を入れ、クライアントは受信時ローカル単調経過＋RTT 推定を加算して 2 秒超を拒否。心拍・status イベントだけで車両鮮度を更新しない。判定不能なら fail-closed | 各メッセージに同じ鮮度 envelope を必須。ping/pong や status メッセージは車両鮮度を更新しない |
| 公開範囲・失効 | 応答ごとに Node が公開 allowlist を再検証（V-R08） | 接続確立時だけでなく、Node がイベント生成・送信時に公開 allowlist/形成世代を再検証し、allowlist 変更・期限切れ・更新失敗・session 変更時は `invalidate`/全量再同期を送って旧車両を配信しない。Worker も envelope の session/sequence/鮮度・公開境界を軽量に検証し、不正・秘密混入・上流例外時はストリームを閉じる | 同様にイベント/メッセージごとに再検証。接続維持のための公開判定キャッシュに依存せず、失効時は即時 close または invalidate |
| 低速クライアント・メモリ | 毎回取得、蓄積なし | クライアントごとに最新スナップショットのみ保持し、未送信キューを無制限に貯めない。送信詰まり・バッファ上限超過時は切断し再接続時に全量再同期 | 同じく有界バッファ。最新スナップショット優先、遅延クライアントは切断・再同期。接続数×バッファのメモリ測定必須 |
| 複数クライアント集約 | Node single-flight で上流取得は集約。Worker↔ブラウザはクライアント数比例 | Node が最新データを共有し、接続中クライアントへ配信。Worker は接続ごとに Node へ 1 subrequest を張るため、Node 側の上流取得は 1 本に集約されるが Worker→Node 接続はクライアント数分。より大きな集約が必要なら DO/別中継の検討が必要だが Free 枠・承認が前提 | 同様。Worker の isolate 間でメモリ共有できないため、DO なしではクライアントごとに上流接続。DO は無料枠・hibernation・運用を確認してから判断 |

### 5.2 共通必須要件への対応方針

- **Free 枠内の実測**: Workers requests/CPU/エラーは Cloudflare analytics と tail、Node はプロセス CPU/RSS/接続数、ブラウザはメモリ/フレーム時間を測る。長時間接続が「可能」でも Free 枠・10ms CPU・128MB 内に収まるとはみなさず、長時間接続試験は別途承認を得て実施する。
- **Worker の軽量化**: Worker は可能な限り認証・透過中継・安全な切断に限定し、イベントごとの重い検証やブラウザごとの上流ポーリングを避ける。Node 側で公開判定・鮮度・セッション・シーケンスを確定し、Worker は envelope の軽量検査と有界転送を行う。Durable Objects 等は Free 枠・制約・運用コストを確認し、導入前に承認を得る。
- **鮮度・公開範囲・セッション**: 接続時の認証・公開判定だけで済ませず、イベントごとに公開範囲・鮮度・sessionId・sequence を維持する。停止・公開判定失効・session 変更後の旧車両は送らず、クライアントは脱落を検知したら全量再同期する。
- **認証失効・ログアウト・タブ非表示・障害**: セッション期限（現行 1 時間）・ログアウト・401 で既存ストリームを閉じる。非表示タブでは接続を閉じる/購読停止する候補とし、復帰時に即時再接続・全量再同期する。再接続は指数バックオフ＋ジッター、失敗時の HTTP fallback でリクエストが急増しないよう上限・状態確認を共有する。
- **既存 HTTP 互換**: `/api/live`・`/api/vehicles`・SDK・静的配信は残し、SSE/WebSocket 障害時の fallback とする。mtr-utilities の 4Hz 取得仕様は現時点で変更しない。

## 6. 候補構成（まだ実装しない）

```text
Minecraft / MTR / mtr-utilities
  ├─ MTR map API /api/live 相当 ─┐
  └─ MOD External API v1 ────────┤
                                 ▼
Node origin（既存 live_server.mjs を拡張する案）
  - 既存 HTTP: /api/live, /api/vehicles（互換・fallback）
  - 任意: /api/stream（SSE）または /ws（WebSocket）は X-Live-Secret で保護
  - 上流取得・キャッシュ・single-flight・公開範囲検証は既存コードを再利用
  - 最新スナップショット共有、購読者 0 人時は取得停止（追加常駐プロセスなし）
  - イベントごとに session/sequence/公開範囲/鮮度 envelope を生成
                                 │ Cloudflare Tunnel（試験用は分離した経路）
                                 ▼
Worker（rail-map-staging で先に検証）
  - 既存 Cookie 認証・セッション期限・ログアウト確認
  - Node への認証済みストリーム subrequest を 1 本だけ中継
  - 有界バッファ、低速クライアント切断、上流エラー時はストリーム終了
  - 秘密ヘッダー・上流エラー本文をブラウザへ出さない
                                 │
                                 ▼
ブラウザ（既存 HTTP ポーラーは fallback として維持）
  - SSE/WS イベントを session/sequence/鮮度 2 秒契約で検証
  - 欠損・再接続・失効時は全量再同期、旧表示を混在させない
  - 非表示タブは購読停止、可視復帰時にバックオフ付き再接続
  - 停止中は status イベント/低頻度確認のみ、起動検知後は即時購読
```

- **SSE を第一候補**とする理由: 配信はサーバー→ブラウザの一方向で、既存ブラウザの EventSource と同一 origin Cookie 認証を使え、Worker でのストリーム中継が単純。HTTP 互換・fallback と親和性が高い。ただし EventSource の自動再接続に jitter/上限を効かせる工夫、認証失効の close、Cloudflare 圧縮・20 分 runtime 更新猶予・Free CPU 10ms の実測が必須。
- **WebSocket を比較候補として残す**理由: 双方向要件が将来出る場合、バイナリ差分・低オーバーヘッド・Worker メッセージ非課金（request 数上）の利点がある。一方、現時点でクライアント→サーバーのリアルタイムメッセージ要件はなく、再接続・認証失効・バイナリ契約・有界バッファ・Free CPU の検証項目が増える。DO はこの段階では導入しない。
- **共有取得**: Node origin が既存の single-flight/キャッシュをそのまま共有し、購読者がいる間だけ取得を継続、0 人になれば取得停止。ブラウザごとの上流ポーリングは行わない。Phase 7 実装時に常駐プロセスを増やさないことを制約とする。

## 7. 検証・計測計画（Phase 7 実装前後）

1. **事前承認**: 実施期間・同時クライアント数・リクエスト上限・Free 枠余裕を提示して承認を得る。初期自動試験は既存方針と同様に追加 5,000 requests 以下を暫定上限とし、クライアント側カウンタと Cloudflare analytics を突合する。
2. **停止時抑制の単体・mock 試験**: `running/stopped/starting/degraded/normal_zero`、停止判定のヒステリシス、誤判定時の fail-closed、鮮度 2 秒・認証・公開範囲・タブ可視性・バックオフ・起動検知遅延を自動試験。実 Minecraft の障害・負荷は発生させない。停止→起動は許容されたメンテナンス枠でのみ `mcww` で実施し、接続人数を確認してプレイヤーを切断しない。
3. **SSE/WS の試験環境実測**: 試験専用 origin/Worker で 1・少量・想定最大クライアントを段階的に接続し、Workers requests/CPU（tail の `cpuTime`/`wallTime`・GraphQL quantiles）/エラー率、Node CPU/RSS/接続数/イベントループ遅延、ブラウザヒープ/フレーム時間、圧縮前後データ量、切断・再接続・遅延クライアント時のメモリ増加を記録する。同じ条件で現行 HTTP と比較する。
4. **鮮度・障害試験**: 遅延・逆順・重複・欠損・session 変更・公開 allowlist 失効・メタデータ期限切れ・401/ログアウト・非表示タブ・runtime 更新相当の切断・再接続集中を合成データで再現。イベントごとの 2 秒上限、旧データ非混在、公開範囲 fail-closed、低速クライアント切断、再接続後の全量再同期を確認する。
5. **停止時間・無料枠評価**: 1 タブあたりの稼働時/停止時リクエスト数、複数タブ・複数人、静的アセット/タイル/認証を含む日次使用量、Free 100,000/日に対する本番＋試験の余裕を算出し、長時間接続の常時運用は別承認で実施する。DO を検討する場合は Free 枠・duration・メッセージ換算・hibernation を事前見積もりする。

## 8. 未確定事項（運用者判断が必要）

- 停止中の確認間隔を 30 秒・60 秒のどちらにするか、許容できる起動検知遅延。
- SSE の一方向配信で十分か、将来の双方向要件を WebSocket に期待するか。
- 物理 GPU 実機でのブラウザ性能許容基準（P6-18 の人手試験結果と合わせて決定）。
- WebSocket/SSE の長寿命ストリームを Free の 10ms CPU・128MB メモリ・runtime 更新猶予内で安全に運用できるか（実測結果を見て判断）。
- Durable Objects 等の追加コンポーネントを許容するか（Free 枠・制約・運用コストの確認後）。
- 車両データの全量 JSON を基本とするか、差分/コンパクト化を段階導入するか、その際の全量再同期・欠損時の UX。
- 本番採用・main マージ・正式リリースの承認（本比較案は未実装・未採用であり、承認前です）。
