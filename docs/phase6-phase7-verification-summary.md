# Phase 6 / Phase 7 検証記録 統合サマリ

> **履歴文書（検証統合サマリ・現行仕様ではない）**: 当時の検証状況の統合記録です。現行仕様は [vehicle-position-estimation.md](vehicle-position-estimation.md) / [communication-spec.md](communication-spec.md) / [map-delivery-spec.md](map-delivery-spec.md)、分類は [verification-history.md](verification-history.md) を参照してください。

> 2026-12-17 JST 時点。詳細記録は上書きせず、[phase6-integration-verification.md](./phase6-integration-verification.md)、[phase7-verification-and-manual-tests.md](./phase7-verification-and-manual-tests.md)、[phase7-h6-final-verification.md](./phase7-h6-final-verification.md) を参照する統合索引です。本番移行計画は [phase7-production-migration-plan.md](./phase7-production-migration-plan.md)。

## 1. Phase 6（MTR Utilities External API v1 → 2D/3D 地図）最終状態

詳細・根拠・制約は [phase6-integration-verification.md](./phase6-integration-verification.md) 2.1 章および 10〜11 章を参照。Phase 6 の記録は変更していません。

| ID | 状態 | 要約 |
|---|---|---|
| P6-01 | PASS | 自動テスト・型検査・実ブラウザ回帰（Phase 6 時点 103/103） |
| P6-02 | PASS | V-R08 期限切れ公開判定を配信しない（mock・偽時計） |
| P6-03 | PASS | V-R09 失効診断の消去・復旧（自動＋実ブラウザ 3D 診断差分） |
| P6-04 | PASS | JSON Worker 公平性・BoundedFailureLogger の有界ログ |
| P6-05 | PASS | 実 MOD API 応答・合成 fixture・実ブラウザ結合 |
| P6-06 | PASS | 実 MTR Metadata の `hidden` 契約・public フィルタ・非公開除外 |
| P6-07 | NOT_RUN | 旧 Forge/MTR クライアント・MOD なし・JourneyMap の実クライアント互換（手順整備済み） |
| P6-08 | PASS（自動・プロセス内）/ NOT_RUN（実機） | API disabled・ポート競合・起動失敗の自己テスト |
| P6-09 | PASS | Java 子 JVM・実機 mcww 停止/起動・ポート解放・旧セッション拒否 |
| P6-10 | PASS / NOT_RUN（目視真値） | 実車両契約・2D/3D 描画整合。目視位置真値照合は未実施 |
| P6-11 | PASS（正常負荷）/ NOT_RUN（低 TPS・過負荷） | 4Hz 実測、有界キュー、低 TPS 試験なし |
| P6-12 | PASS | ローカル・実 Node・Cloudflare 試験環境（Phase 6）の実通信 |
| P6-13 | PASS | 認証・公開境界・固定エラー・非漏洩（本番未変更） |
| P6-14 | PASS（自動）/ NOT_RUN（物理 GPU・人手） | 2D/3D・選択・追尾・詳細・操作自動確認、補間スキップ修正済み |
| P6-15 | PASS（合成障害・Node 再起動）/ NOT_RUN（実機意図障害） | 通信断/502/503/遅延/鮮度/0本/partial/session 等 |
| P6-16 | PASS（自動）/ NOT_RUN（物理 GPU 人手） | 発車標・経路探索・路線/駅情報・SDK・推定表示 |
| P6-17 | PASS（実データ比較）/ 参考（人手目視未実施） | 同一 capturedAt 比較・除外集計・生データ非保存 |
| P6-18 | 参考（headless 計測）/ NOT_RUN（物理 GPU・長時間・本番負荷・許容判断） | 性能・通信・補間変位の計測、許容基準は運用者判断待ち |
| P6-19 | PASS（手順・非破壊確認）/ NOT_RUN（実ロールバック） | バックアップ・復元手順・無効化経路、実機ロールバック未実施 |

**Phase 7 本番移行**: 2026-12-17 実行済み（[phase7-production-migration-execution-record.md](./phase7-production-migration-execution-record.md)）。詳細はそちら。

**Phase 6 の残課題**: P6-07（実クライアント互換）、P6-14/16/17/18 の物理 GPU・人手・長時間/負荷評価、P6-19 の実ロールバック。これらは Phase 7 でも解消していません。

## 2. Phase 7（Hybrid 推定・SSE）状態

詳細は [phase7-verification-and-manual-tests.md](./phase7-verification-and-manual-tests.md)（H0〜H5）と [phase7-h6-final-verification.md](./phase7-h6-final-verification.md)（H6）。コードは `feature/vehicle-live-api`（H6 最終 `85d89d1` 系）、MOD / mtr-utilities は v0.3.0 のまま未変更です。

| 項目 | 状態 | 要約 |
|---|---|---|
| H-01 経路投影 | PASS（合成・ローカル・実データ投影） | 全実路線の正解付き評価は未実施 |
| H-02 車両同定 | PASS（合成）/ 実データ部分確認 | H5 実データで 625 観測処理、543 確認。遅延・入替等の正解率未取得 |
| H-03 運動状態 | PASS（合成）/ 実データ一部 | 停止保持・再発車・観測途絶・保持期限 |
| H-04 補正・時刻 | PASS（合成・ローカル・H5/H6実通信） | 15秒補正・位相補正・鮮度2秒・配送遅延考慮 |
| H-05 描画 | PASS（自動・H5連続描画）/ NOT_RUN（物理 GPU・人手） | H5 平均 59.98fps、p95 16.7ms、ギャップ0、3D切替 |
| H-06 15秒通信 | PASS（自動・H5/ H6実Cloudflare） | 15秒周期、400/500ms 遅延注入、fallback 15秒、1Hzなし |
| H-07 安全・存在 | PASS（自動・実世代/失効/認証注入） | public allowlist、失効/更新失敗 fail-closed、復旧、遅延イベント防止 |
| H-08 SSE | PASS（自動・H5/H6実通信） | Named Tunnel SSE、複数クライアント共有、切断復帰、75分長時間 |
| H-09 停止・非表示 | PASS（隔離ローカル）/ NOT_RUN（実機自然停止が未発生の場合） | stopped 60秒・starting 15秒・running 復帰・取得停止・タブ非表示 |
| H-10 既存機能 | PASS（自動・実ブラウザ）/ 旧クライアント・JourneyMap NOT_RUN | 2D/3D・選択・追尾・発車標・乗換・SDK・Estimate/Measured |
| H-11 性能・費用 | PASS（実測統合）/ 一部未実施 | 位置誤差、SSE量、共有取得、リソース、Free枠、Minecraft負荷。高頻度真値は未実施 |
| H5 Named Tunnel 統合検証 | PASS | staging Named Tunnel `railmap-sse-staging`、既定 Hybrid、SSE主系、実測 |
| H6-01 ライフサイクル | 部分確認（本番移行後に自然停止を実機確認）/ NOT_RUN（自然起動・starting・実再起動後session変化） | H6 検証75分は自然停止なし。2026-12-17 本番移行後集中監視中に通常運用で自然停止を確認し、statusProbe stopped・60秒間隔・上流取得抑制（初回競合1回除く）・閲覧で自動起動なし・停止中503応答を実機確認。隔離ローカルで starting/running復帰 PASS、自然起動は継続監視 |
| H6-02 長時間稼働 | PASS | 75分実 Cloudflare ブラウザ接続、63分時点 origin 再起動→120秒 SSE 復帰、有界性・リソース・Worker使用量 |
| H6-03 公開判定・認証 | PASS | 隔離ローカル障害注入 7/7、遅延イベント順序修正、実ブラウザ認証期限 |
| H6-04 既存機能・互換性 | PASS（自動）/ NOT_RUN（旧クライアント・JourneyMap） | Hybrid 手動確認は概ね問題なしの記録、個別未確認は合格扱いせず |
| H6-05 性能・通信効率 | PASS（実測・合成・理論統合） | H5/H6 実測と理論値を区別、誤差原因分類、Free枠余裕 |
| H6 本番移行 | 実行済み（2026-12-17） | 対象 `85d89d1`、本番 Node release dir + Worker version `8483e3e5-7a96-4f4e-91f7-4128b75f0bab`、vars 4追加（secrets/Tunnel/R2/Discord 維持）、Node停止0.102秒、20分集中監視（本番 CF 112 req/0 err）、バックアップ・縮退・ロールバック準備済み。実行記録 [phase7-production-migration-execution-record.md](./phase7-production-migration-execution-record.md) |

## 3. 統合上の注意

- **実機で確認済み**と**合成/mock/隔離ローカルで確認済み**を区別しています。実データ精度は one-step holdout の集計であり高頻度真値ではありません。
- 非公開路線設定・実ワールド・MOD・Quadlet・Minecraft 自動停止設定は全工程で未変更です。試験用 Named Tunnel/DNS は staging のみで、本番 DNS/Tunnel は既存 `rail-map-live` を再利用する計画です。
- H5/H6 のローカル結果 JSON と検証スクリプトは `~/minecraft/phase7-h5-20261216/`、`~/minecraft/phase7-h6-20261217/` に保存し、リポジトリには秘密・生座標・実車両 ID・非公開路線データを含めていません。
