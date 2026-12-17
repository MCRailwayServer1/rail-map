# Changelog

このファイルは rail-map のリリース単位の変更内容を記録します。現時点では正式タグ・公開済みリリースはなく、以下の `Unreleased` は初回正式リリース（提案 `v1.0.0`）候補の内容です。バージョン確定・タグ作成・公開は別途承認後に実施します。

## [Unreleased] — 1.0.0 候補（タグ未作成）

`main`（`cdd6996` 時点）以降に feature ブランチへ取り込まれた変更をまとめています。

### Added

- **車両実座標リレー（Measured）**: MTR Utilities External API v1 の車両位置・号車アンカーを Node origin `/api/vehicles` → Worker 認証付きリレー → ブラウザへ中継。3 世代補間、1500 ms 補間遅延、1 秒ポーリング、部分欠損・鮮度検証、`?vehicleDiag=1` の比較診断、公開 allowlist の fail-closed フィルタを追加。
- **Hybrid 観測補正型推定**: MTR `/api/live` の基準予測を 15 秒周期の実車両観測で補正する `HybridTrainEngine` を追加。経路投影・一対一同定・停車/再発車保持・有界な描画追従・観測途絶/保持期限・可視性失効時の安全側消去を実装し、列車一覧・2D/3D・詳細・追尾で共通モデルを使用。
- **SSE 共有配信と HTTP fallback**: Node origin の `SharedStreamHub` と Worker `/api/stream` 認証付き中継を追加。クライアント間で live/vehicles の 15 秒取得を共有し、SSE 障害時は 15 秒周期の `/api/live`・`/api/vehicles` fallback、約 120 秒後の SSE 復帰を行う。タブ非表示・閲覧者 0 人・Minecraft 停止中は取得を抑制。
- **Minecraft 状態プローブ**: 読み取り専用 `mcww status --json` から `running` / `stopped` / `starting` / `degraded` を判定し、停止・起動中の通常取得を抑制する statusProbe を追加（起動・停止・自動停止設定は操作しない）。
- **実行時モード制御**: Worker vars `DEFAULT_TRAIN_MODE` / `DISABLED_TRAIN_MODES` を認証済み index HTML に注入し、既定モード選択と安全側フォールバックを可能にした。
- **地図データのバージョン管理（manifest schema 2）**: 層別コンテンツハッシュ（tiles/terrainTextures/elevation/buildings/overlay/network）と `/v/<version>/...` URL、`sync_r2.mjs` の versioned → legacy → archive → manifest カットオーバー、保持世代管理、`--rollback-to` の全件検証・legacy 復元を追加。
- **キャッシュ・更新通知**: manifest を `private, no-cache`、versioned 地図データを `private, max-age=31536000, immutable` とし、R2 の条件付き GET / HEAD を利用。ログアウト/未認証時に `Clear-Site-Data: "cache"` を返す。旧世代の versioned 404 を検出して更新バナーを表示する（自動リロードなし）。
- **タイル取得・2D ズーム改善**: 操作中 100/110 ms settle までの新規取得抑制、2D/3D の 404 negative cache、親・子タイルフォールバック描画、ズームレベルヒステリシス、フォールバック使用中タイルの LRU 保護を追加。
- **UI・アクセシビリティ**: 列車一覧の位置ソース表示を Lucide SVG スプライト（`crosshair` / `route` / `radar` / `locate-fixed`）アイコンへ変更し、hover tooltip・`aria-label`・`title` を維持。favicon（SVG / ICO / apple-touch-icon）を地図画面・ログイン画面へ適用し、ログイン画面から取得できる公開ルートとキャッシュヘッダーを追加。Lucide/Feather の帰属表示をライセンスモーダルと `THIRD_PARTY_NOTICES.md` に追加。
- **会社サイト・SDK**: `/sites/<company>/` 配信、`/sdk/v1/live.js`（v1.2.1）と再利用可能なサイト配信ワークフロー、`/data/network.json` の物理配線 graph API を提供。
- **ドキュメント整備**: 現行仕様書（アーキテクチャ、セットアップ、運用、車両位置推定、通信仕様、地図配信仕様、SDK、リリースガイド）と履歴索引を整備。

### Changed

- 列車位置の既定動作を Worker vars で Hybrid に設定可能にし、`?trainMode=estimate` / `?trainMode=measured` の明示比較を維持。
- Cloudflare Workers 環境で `redirect: 'error'` が使えない問題に対応し、上流リダイレクトを `redirect: 'manual'` で明示的に拒否。
- 2D ズーム時のタイル消失を防ぐため、キャッシュ済み親・子タイルのフォールバック描画を優先し、境界付近のレベル往復を抑制。

### Fixed

- SSE 共有ハブの `statusProbe` で、閲覧者 0→1 人時に古い `stopped` / `running` 状態を再利用して即時確認せず、追加接続のたびに確認期限が延期される問題を修正。0 人時は状態を未確認へ戻し、次の接続で即時確認、追加接続では期限を維持、確認中は通常取得を開始しないようにした。
- SSE 共有ハブのキャッシュ配信で、running 確認前・停止/起動/未確認時の `live` / `vehicles` 配信を抑止し、`live` の鮮度（95 秒・非 stale・元 timestamp 保持）と `vehicles` の 2 秒年齢・公開可視性（世代・有効期限必須、fail-closed）を検証するよう修正。`validForMs` は送信時点で再計算し、状態遷移・0 人時にキャッシュを破棄する。
- 実座標走行で約 1 秒の位置飛びを抑えるため、アンカー順序反転の判定と描画時計の補正を改善。
- 遅延・重複・旧セッションの観測イベントが公開可視性世代を巻き戻したり現在の補正トラックを消去したりしないよう、受理順序と世代替更の正規化を強化。
- 詳細カードの列車ソース表示を一覧と同じ正式ラベルへ統一（詳細カードはテキスト表示を維持）。
- ログアウト・セッション失効後の長期 private キャッシュ残存対策として `Clear-Site-Data: "cache"` を追加。

### Security

- 車両実座標は既定 `public` 公開 allowlist のみ配信し、allowlist の取得・検証失敗、期限切れ、世代変更、設定不一致時は fail-closed で拒否。`all` への誤設定フォールバックを行わない。
- `/api/vehicles`・`/api/stream`・地図データは認証必須（401 JSON / 302 login）、エラーは固定コードのみ返し、上流本文・秘密・例外を転送しない。
- 共有シークレット `X-Live-Secret` は Node origin の全 API で検証し、未設定時は起動を拒否（ローカルデバッグ用の明示フラグを除く）。
