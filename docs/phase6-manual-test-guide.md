# Phase 6 運用者向け手動試験案内（Cloudflare 試験環境）

> **履歴文書（当時の手動試験案内・現行手順ではない）**: 当時の Cloudflare 試験環境向け手順です。現在の構築・運用は [setup.md](setup.md) / [operations.md](operations.md)、分類は [verification-history.md](verification-history.md) を参照してください。

> 2026-12-16 時点の案内です。認証値（パスワード等）は本書・チャット・Git には記載していません。試験専用の認証情報はローカルファイル **`~/minecraft/phase6-20261216/cloudflare-staging/operator-manual-test-credentials.txt`**（mode 0600）にのみ保存しています。本番の認証情報・本番 URL は使用しないでください。
>
> **Phase 7 H5 更新（2026-12-16）**: staging main Worker の既定表示は **Hybrid** に変更され、SSE は Named Tunnel `railmap-sse-staging.liquidcatmofu.dev`（systemd `rail-map-staging-sse-tunnel.service`）経由になりました。Phase 6 の実座標手順を比較・確認する場合は `?trainMode=measured`、推定のみは `?trainMode=estimate` をログイン後に付けて開きます。詳細・H5 実測は [phase7-verification-and-manual-tests.md](./phase7-verification-and-manual-tests.md) を参照してください。**Phase 7 H6 最終検証・本番移行計画は [phase7-h6-final-verification.md](./phase7-h6-final-verification.md) / [phase7-production-migration-plan.md](./phase7-production-migration-plan.md)**（本番移行は未実施・承認待ち）。

## 1. 試験環境の概要と URL

| 用途 | URL | 備考 |
|---|---|---|
| 通常の試験用（既定 Hybrid、`?trainMode=estimate` / `measured` で比較可） | `https://rail-map-staging.liquidcatmofu.workers.dev` | Workers Free の試験専用 Worker `rail-map-staging`。SSE 主系（Named Tunnel `railmap-sse-staging.liquidcatmofu.dev`）＋15秒 HTTP fallback。既定は Hybrid で、実座標手順の確認は `?trainMode=measured`、推定のみは `?trainMode=estimate`。本番 Worker・本番 DNS・本番 Tunnel・本番 Node origin とは分離。認証は試験専用パスワード（session 1 時間）。 |
| 推定のみ表示（性能比較用の補助） | `https://rail-map-staging-estimate.liquidcatmofu.workers.dev` | 試験専用 Worker `rail-map-staging-estimate`。`/api/live` は Named Tunnel 経由、`/api/vehicles` は認証後に `404 VEHICLES_DISABLED`、`/api/stream` は `404 STREAM_DISABLED` を返し、ブラウザは推定表示のみ。同じパスワードでログイン。 |

- ログイン方法: 上記 URL を開くと `/auth/login` にリダイレクトされます。同ファイルに記載の試験専用パスワードを入力してください。ログイン後 1 時間でセッションが切れるため、その場合は再ログインします。
- **最新修正の反映（2026-12-16 17:45 JST）**: 実座標走行の約1秒飛び（補間スキップ）修正版を `rail-map-staging` / `rail-map-staging-estimate` に反映済みです。既に開いているページはブラウザで再読み込みしてから再確認してください。詳細は [phase6-integration-verification.md](./phase6-integration-verification.md) 11章。
- **秘密値の取扱い**: `operator-manual-test-credentials.txt` の内容・パスワードを、報告書・チャット・Issue・Git・スクリーンショットへ記載しないでください。共有端末ではファイルをコピー・共有しないでください。
- 試験環境の実データ: 実機 MOD v0.3.0 の公開車両のみ（`LIVE_VEHICLES_VISIBILITY=public`）、実 MTR `/api/live`、既存 R2 `rail-map-tiles` の読み取りのみ。R2 への書き込み・削除は行いません。
- 現在の構成: 試験用 Tunnel は **Named Tunnel `rail-map-staging-sse`**、ホスト名 `railmap-sse-staging.liquidcatmofu.dev`（CNAME が運用者により Cloudflare に追加済み・Proxied）、systemd ユーザーサービス `rail-map-staging-sse-tunnel.service` が管理します。ingress はホスト名→`http://127.0.0.1:8790`、catch-all 404 です。Node origin は `127.0.0.1:8790`（`rail-map-staging-live.service`）、Worker は `workers.dev` URL のみ（Worker 用カスタムドメインは未作成）。旧 quick Tunnel `rail-map-staging-tunnel.service` は停止・無効化済みです。Worker の version preview／alias URL は無効化済みです。

### 1.1 Free 枠・リクエスト見込み

- Workers Free はアカウントあたり 100,000 requests/日（UTC 0時＝日本時間 9時リセット）を本番と共有します。Phase 7 H5 終了時点の 24 時間合計は約 7,119 requests（本番 3,587、staging main 3,197、staging estimate 335。H5 テスト窓の staging 増分は 544）でした。最新の使用量・内訳は [phase7-verification-and-manual-tests.md](./phase7-verification-and-manual-tests.md) §7 を参照してください。
- Hybrid（staging 既定）は `/api/stream` 1 本で live/vehicles を 15 秒周期共有するため、通常時は `/api/vehicles` 1Hz は発生しません。Measured（`?trainMode=measured`）は `/api/vehicles` 約 1Hz＋`/api/live` 15秒、Estimate（`?trainMode=estimate`）は `/api/live` 15秒のみです。
- 目安: 1 タブ・実座標・30 分で API 約 1,920 requests＋静的取得。テスト終了時は必ずタブを閉じてください。**放置・自動ポーリング・長時間連続試験は行わないでください**（長時間試験は別承認）。当日の使用量が逼迫した場合や異常な増加があれば中止して連絡してください。

## 2. 開始前の確認（運用者端末）

1. 物理 GPU を搭載した実機のブラウザ（Chrome / Edge / Firefox 等）を使用します。リモートデスクトップ・ソフトウェア描画（SwiftShader）では P6-18 の物理 GPU 評価になりません。
2. ブラウザでハードウェアアクセラレーションが有効であることを確認します（Chrome の場合 `chrome://gpu` で WebGL / Canvas / Rasterization 等が Hardware accelerated であることを確認）。
3. 同一性能比較では、端末・ブラウザ・GPU・解像度・ズーム・ウィンドウサイズ・バックグラウンド負荷をそろえます。ウォームアップ時間、計測時間、他アプリの負荷を記録してください。
4. 本番タブを閉じ、試験用 URL のみを開きます。DevTools の Console に秘密値を貼り付けたり、取得した生データを保存・共有したりしないでください。

## 3. P6-14・P6-16 表示・操作・既存機能の人手確認

対象 URL: `https://rail-map-staging.liquidcatmofu.workers.dev`（ログイン後）。既定は Phase 7 Hybrid のため、Phase 6 の実座標チェックリストを実施する場合はログイン後に `?trainMode=measured` を付けて開きます。Hybrid 自体の確認は `?hybridDiag=1` と [phase7-verification-and-manual-tests.md](./phase7-verification-and-manual-tests.md) 9章を参照してください。

### 3.1 P6-14 2D/3D・選択・追尾・詳細・操作

確認項目（可能な範囲でチェックし、結果を記録。実座標表示確認時は `?trainMode=measured`）:

- [ ] 初期表示で地図・列車・UI が表示される。実座標確認時は表示ソースが `実座標`（列車数表示）である。Console/UI エラーが 0 件。
- [ ] 列車をクリックして選択・詳細カード表示（ソース `実座標`、号車数、向き不明表示等）。選択解除。
- [ ] 追尾（follow）を開始・解除し、追尾バナーと追尾中の表示・カメラ移動を確認。
- [ ] 2D → 3D → 2D の切替。選択・詳細・追尾状態が一致し、3D で WebGL が動作する（真っ暗・描画停止がない）。
- [ ] 3D 追尾、ズーム・パン・回転（可能な操作）、路線詳細・駅情報・列車一覧との連動。
- [ ] 曲線、勾配、高架・立体交差、トンネル/地下、駅停車、折返し・入れ替わりを、可能な範囲で目視確認。2D/3D の位置・向きの整合、飛び・消失の有無。無理に特定車両を長時間追わず、見つけた場面を記録。
- [ ] 不明な点・不具合は、時刻・画面・操作・再現手順を匿名化して記録（生座標・非公開情報・プレイヤー名は記載しない）。

### 3.2 P6-16 既存機能の回帰

- [ ] 発車標（駅の発車案内）が表示される。
- [ ] 経路探索・乗換案内（LIVE 時刻表示を含む）が動作する。
- [ ] 路線詳細・駅情報・路線一覧・地図操作（ズーム/パン等）に回帰がない。
- [ ] SDK（DevTools Network で `/sdk/v1/live.js` が 200、または既存の SDK 利用画面）が取得できる。
- [ ] 推定のみページ（`rail-map-staging-estimate`）で `推定` バッジ表示となり、実座標と混在しない。
- [ ] Console/UI エラーが想定外に出ていない。

## 4. P6-18 物理 GPU 性能・通信量の人手比較

目的: 同一条件で実座標方式と推定方式を比較し、物理 GPU での 2D/3D 通常表示・追尾性能と許容基準を運用者と決める。前回の headless Chromium + SwiftShader の数値は参考値であり、本試験の代替にしない。

対象 URL:

- 実座標: `https://rail-map-staging.liquidcatmofu.workers.dev`
- 推定のみ: `https://rail-map-staging-estimate.liquidcatmofu.workers.dev`

計測方法（例）:

1. 両 URL でログインし、同じ地図位置・ズーム・ウィンドウサイズにする。まず各条件で 30〜60 秒ウォームアップし、その後 60〜120 秒（短時間の参考値）計測。長時間評価は別途承認とし、今回は行わない。
2. Chrome DevTools の Performance monitor（JS heap size、CPU usage、DOM Nodes 等）と Rendering の FPS meter、Task Manager（GPU process / GPU 利用率）を使用。Performance パネルで記録できる場合はフレーム時間の median / p95 を算出する。数値取得が難しい項目は「未取得」と明記し、推測値で埋めない。
3. Network タブで `/api/vehicles` と `/api/live` の取得回数・周期・応答サイズ（転送 byte と Resource Size）を確認。実座標では `/api/vehicles` 約 1Hz、推定のみでは初回 404 以降 0 回になることを確認。
4. 補間クランプ率は、実座標ページで `?vehicleDiag=1` の診断パネル「補間区間外クランプ」を参考記録（P6-17 と併用可）。
5. 記録項目: 端末/OS/ブラウザ版/GPU/解像度/DPR/ズーム、ウォームアップと計測時間、バックグラウンド負荷、シナリオ（実座標・推定 × 2D通常・2D追尾・3D通常・3D追尾）、平均 FPS、フレーム時間 median/p95、JS heap または取得可能メモリ指標、CPU/GPU 利用率、描画負荷、API 取得頻度、応答サイズ、クランプ率、体感上の引っかかり・発熱・ファン等。短時間参考値と長時間評価を区別する。
6. 許容できる性能基準は実測を提示したうえで運用者と決める。数値だけで合否を決めず、体感・操作性・長時間安定性の情報も添える。

## 5. P6-17 診断・位置精度の人手確認

対象 URL: `https://rail-map-staging.liquidcatmofu.workers.dev/?trainMode=measured&vehicleDiag=1`（実座標用・ログイン後に付け直し）

- 診断パネル「車両実座標 診断モード」が表示されることを確認します。
- 手順:
  1. 2D または 3D 地図上で、実座標マーカー（補間なしの最新生アンカー）と推定マーカー（同じ `capturedAt` で再評価した推定位置）を表示します。両者は別レイヤーで描画されます。
  2. **同一車両であることを人手で確認**してから、パネルの「手動対応（実座標 → 推定）」で対応する推定 UID を選びます。路線名の一致だけで同一車両と判定しないでください。停車中・走行中、複数の独立した編成、異なる時間帯を含めて可能な範囲で対応付けます。
  3. 補間後の描画座標を真値として使用せず、UI が表示する同一 `capturedAt` 比較の統計（3D 距離、水平距離、Y 差、速度差、除外理由）を使用します。partial スナップショットは主統計から除外されます。
  4. 対応付けは最大 256 サンプルまで保持されます。集計だけを記録してください。生の対応付け・車両 ID・生座標・非公開路線情報・実データ由来の対応付け JSON は公開リポジトリ・報告チャットへ含めないでください。必要な場合のみ「JSON出力」ボタンでローカル保存し、集計抽出後に削除するか、リポジトリ外のローカルに保管してください。
- 記録する集計項目: 対応サンプル数、独立した編成数、走行/停車等の状態別件数、3D 距離と水平距離の中央値・p95・最大、Y 差、速度差、除外理由別件数（`unmatched` / `partial_snapshot` 等）、補間区間外クランプ回数、取得間隔・RTT・年齢等の参考値。前回の参考値（n=18、3D 中央値 12.96m 等）は誤対応を含む可能性があり全路線の精度を示さないため、今回の人手確認結果と混同しないでください。

## 6. P6-07 クライアント互換性・JourneyMap の確認案内

現行 v0.3.0 の実サーバーで、以下の組み合わせを可能な範囲で確認します。**プレイヤー接続を試験目的で切断・妨害しないこと**、本番 MOD の差し戻し・利用者クライアント変更・追加サーバー設置は別途承認であることを守ってください。

- 旧クライアント（mtr-utilities v0.2.1 を導入したクライアント）→ 現行 v0.3.0 サーバー:
  - 接続・再接続、ログイン後の正常動作、既存 MTR/Forge 機能、JourneyMap の地図更新・車両/駅/信号表示の回帰を確認。クライアント側の MOD を勝手に更新せず、必要なら隔離クライアントで確認。
- MOD 未導入の対応 Forge/MTR クライアント:
  - サーバーへ接続・再接続でき、既存機能が動作すること。
- JourneyMap:
  - 地図更新・利用に回帰がないこと。クライアント設定変更は行わない。
- プレイヤー情報:
  - 非空のプレイヤー情報がある場合、集計・表示が正常であること（表示内容の確認は匿名化し、プレイヤー名を報告へ記載しない）。プレイヤー接続中のサーバー停止・再起動は行わない。
- 新クライアント → 旧サーバー／mtr-utilities なしの組み合わせが必要な場合は、本番を変更せず隔離した試験環境の計画を別途提示・承認を得ます（現在は未構築）。
- 記録項目: クライアント/Forge/MTR/JourneyMap/mtr-utilities のバージョン、接続・再接続・ログイン結果、JourneyMap の地図更新/表示結果、非空プレイヤー情報の匿名化集計、問題の有無。端末・協力者が必要な項目は「未実施」と明記します。

## 7. P6-18・Minecraft 性能の参考値収集

- 通常利用中に取得できる範囲で、Minecraft の TPS/MSPT、JVM heap/GC、RSS、CPU、Node origin の CPU/RSS、Worker の実測を記録します。負荷注入・低 TPS の意図的発生・長時間常時接続・複数クライアント一斉試験・無人自動停止抑制の検証・MOD 有効/無効比較の本番設定変更は **未承認** です。実施しないでください。
- 長時間・高負荷の測定が必要な場合は、測定方法・所要時間・Free 枠見積もり・影響範囲を提示して別途承認を得てください。Minecraft の停止・起動が必要な場合は `mcww` を使用し、停止前に接続人数を確認してプレイヤーを切断しないでください。自動停止 timer は変更しません。

## 8. 試験環境の起動・停止・撤去手順

すべてのコマンドはユーザーシェルで実行します。本番の `rail-map` Worker・`rail-map-live.service`（8789）・`rail-map-tunnel.service`・本番 DNS・本番 R2 には触れないでください。

### 8.1 現在の稼働状態（2026-12-16 23:10 JST 時点）

- 試験 Node origin: `rail-map-staging-live.service` active（`127.0.0.1:8790`、`~/.config/rail-map/staging-live.env` 0600、読み取り専用 mcww statusProbe 有効）
- 試験 Named Tunnel: `rail-map-staging-sse-tunnel.service` active / enabled（`cloudflared tunnel --no-autoupdate run`、`~/.config/rail-map/staging-sse-tunnel.env` 0600）。ホスト名 `railmap-sse-staging.liquidcatmofu.dev`、ingress は `http://127.0.0.1:8790` と catch-all 404（Cloudflare 管理設定）
- 試験 Worker: `rail-map-staging`（main、既定 Hybrid・SSE 主系＋15秒 HTTP fallback）、`rail-map-staging-estimate`（推定のみ補助、`/api/vehicles` 404・`/api/stream` 404）。両方とも Named Tunnel を upstream に使用
- 旧 quick Tunnel `rail-map-staging-tunnel.service` は inactive / disabled。合成障害用プロセス・一時 tail・自動ポーリングは停止済みです。

### 8.2 状態確認・再起動

```sh
systemctl --user status rail-map-staging-live.service rail-map-staging-sse-tunnel.service --no-pager
curl -sS --max-time 10 http://127.0.0.1:8790/healthz
curl -sS --max-time 10 https://railmap-sse-staging.liquidcatmofu.dev/healthz
journalctl --user -u rail-map-staging-live.service -n 50 --no-pager
journalctl --user -u rail-map-staging-sse-tunnel.service -n 50 --no-pager
```

- origin の停止・起動・再起動: `systemctl --user stop rail-map-staging-live.service` / `start` / `restart`（Minecraft には触れません）
- Named Tunnel の再起動: `systemctl --user restart rail-map-staging-sse-tunnel.service`
- Worker 再デプロイ（Named Tunnel 構成を維持する補助スクリプト）:

```sh
~/minecraft/phase7-h5-20261216/scripts/deploy-staging-workers.sh
```

- 上記スクリプトは `worker/wrangler.staging.toml` とローカル secrets ファイル `~/minecraft/phase6-20261216/cloudflare-staging/staging-worker-secrets.json` を使用し、秘密値を CLI 引数やログへ出しません。main は `DEFAULT_TRAIN_MODE=hybrid` と Named Tunnel の live/vehicles/stream upstream、estimate は `/api/live` のみで車両/ストリーム無効を維持します。旧 Phase 6 の quick tunnel URL 更新スクリプトは現在の構成では使用しません。
- Named Tunnel の ingress 変更・Tunnel の停止/削除は Cloudflare 管理設定/API で行います。DNS 変更は運用者のみが行い、エージェントは変更しません。

### 8.3 試験終了後の停止（手動確認を終えたら実施）

```sh
systemctl --user stop rail-map-staging-sse-tunnel.service
systemctl --user stop rail-map-staging-live.service
```

- Worker 自体は残す場合でも、不要なアクセスを止めるには上記で origin/Named Tunnel を停止するか、下記の撤去で Worker を削除します。
- 試験終了時にタブを閉じ、ブラウザの自動ポーリング・SSE 接続が残っていないことを確認してください。

### 8.4 完全撤去（再利用しない場合）

1. 上記 8.3 で origin と Named Tunnel を停止。
2. 試験 Worker のみを削除（本番 `rail-map` は削除しない。コマンドの `--name` を確認）:

```sh
cd ~/src/rail-map
npx wrangler delete rail-map-staging --force
npx wrangler delete rail-map-staging-estimate --force
```

3. 運用者が Cloudflare Named Tunnel `rail-map-staging-sse` と追加 DNS レコード（CNAME `railmap-sse-staging` → `c82bc502-3cef-4f68-852b-84a97e2d24b9.cfargotunnel.com`）を削除。エージェントは DNS を変更しません。
4. 試験用 systemd unit・env・ローカル成果物・認証情報を削除:

```sh
systemctl --user disable --now rail-map-staging-sse-tunnel.service 2>/dev/null || true
systemctl --user disable --now rail-map-staging-tunnel.service 2>/dev/null || true
systemctl --user disable --now rail-map-staging-live.service 2>/dev/null || true
rm -f "$HOME/.config/systemd/user/rail-map-staging-sse-tunnel.service"
rm -f "$HOME/.config/systemd/user/rail-map-staging-tunnel.service"
rm -f "$HOME/.config/systemd/user/rail-map-staging-live.service"
systemctl --user daemon-reload
rm -f "$HOME/.config/rail-map/staging-sse-tunnel.env"
rm -f "$HOME/.config/rail-map/staging-live.env"
rm -rf "$HOME/minecraft/phase6-20261216/cloudflare-staging"
```

5. 本番リソース（`rail-map` Worker、`rail-map-live.service`、`rail-map-tunnel.service`、`rail-map-tiles`/`rail-map-sites`、既存 DNS、MOD v0.3.0、8888/8890 公開、Quadlet、バックアップ）は削除・変更しない。R2 には試験環境からの書き込み・削除は行われていません。

## 9. 結果報告テンプレート（秘密値を書かない）

- 実施日時・端末/GPU/ブラウザ・試験 URL（パスワードは書かない）
- P6-14: 2D/3D、選択、追尾、詳細、操作、曲線/勾配/立体交差/停車/折返しの確認結果と不具合一覧
- P6-16: 発車標、経路探索、路線/駅詳細、SDK、推定表示の回帰結果
- P6-18: シナリオ別の FPS、frame median/p95、heap、CPU/GPU、API 頻度、サイズ、クランプ率、短時間/長時間の別、体感、許容基準案
- P6-17: サンプル数、独立編成数、状態別件数、距離/Y/速度差の中央値・p95・最大、除外理由、クランプ、生データ非保存の確認
- P6-07: クライアント各バージョン、接続/再接続/ログイン、JourneyMap、非空プレイヤー情報の匿名化集計、未実施項目
- 試験環境の停止・継続希望、Free 使用量の気づき、不具合・改善要望
