# 検証記録・移行記録の分類索引

この文書は、これまでに作成された実装指示書・検証記録・移行計画・実行記録を、現行仕様と区別して分類するための索引です。**過去の記録は削除せず、当時の対象コミット・実行環境・検証条件・実測値・未検証項目を保持しています。** 現行仕様の説明は通常の仕様文書を参照してください。

各履歴文書の先頭には履歴であることを示す注記を追加していますが、本文中の日時・バージョン・「未設定」「未実施」等の記述は記録当時の状態を表します。最新状態は現行仕様書・実際のリリース記録・運用環境で確認してください。

## 1. 現行仕様文書（現行構成の説明）

- [README](../README.md): 概要・主要機能・対応環境・導入手順
- [architecture.md](architecture.md): 地図生成、R2、Worker、Node origin、MTR/MOD API
- [setup.md](setup.md): 初期構築、設定、認証、ビルド、ローカル検証
- [operations.md](operations.md): 定期更新、配信、監視、バックアップ、復旧
- [vehicle-position-estimation.md](vehicle-position-estimation.md): Hybrid、補正、鮮度、各描画モード
- [communication-spec.md](communication-spec.md): SSE、HTTP fallback、共有取得、停止時抑制
- [map-delivery-spec.md](map-delivery-spec.md): バージョン管理、キャッシュ、更新・ロールバック
- [sdk.md](sdk.md): SDK 利用方法、API 仕様、会社サイト配信
- [network-api.md](network-api.md): `/data/network.json` の物理配線 graph 仕様
- [vehicle-live-api.md](vehicle-live-api.md): `/api/vehicles` リレー API・公開範囲・エラー仕様
- [release-guide.md](release-guide.md): 正式リリース準備・手順・判断事項
- [CHANGELOG.md](../CHANGELOG.md): リリース単位の変更内容

## 2. 履歴文書の分類

| 分類 | 文書 | 位置づけ・現行仕様との関係 |
| --- | --- | --- |
| 実装指示・設計 | [phase7-transport-efficiency-design.md](phase7-transport-efficiency-design.md) | 停止時通信抑制と SSE/WebSocket の設計比較。現在は [communication-spec.md](communication-spec.md) が現行仕様。 |
| 実装指示・設計 | [phase7-hybrid-train-and-sse.md](phase7-hybrid-train-and-sse.md) | Hybrid と SSE の実装契約・初期検証。未実装・未採用の比較案や検証当時の「未設定」記述を含むため、現行は [vehicle-position-estimation.md](vehicle-position-estimation.md) と [communication-spec.md](communication-spec.md)。 |
| 実装指示・設計・検証 | [phase8-map-cache.md](phase8-map-cache.md) | manifest schema 2・キャッシュ・取得抑制・ズームフォールバックの設計、実測、staging 検証、本番移行計画。現行は [map-delivery-spec.md](map-delivery-spec.md)。実測詳細・条件は履歴として保持。 |
| 検証記録 | [phase6-integration-verification.md](phase6-integration-verification.md) | External API v1 と地図の横断結合検証。実機 MOD、Node origin、実ブラウザ、Cloudflare 試験環境の結果と未検証項目を保持。 |
| 検証記録 | [vehicle-live-api-verification.md](vehicle-live-api-verification.md) | 車両実座標 API の V-R 系検証と追加修正の記録。実測環境・コミット・残存制約を保持。 |
| 検証記録 | [phase7-verification-and-manual-tests.md](phase7-verification-and-manual-tests.md) | H0〜H5 の検証、長時間接続、遅延、切断復帰、精度、Cloudflare 使用量と手動試験案内。 |
| 検証記録 | [phase7-h6-final-verification.md](phase7-h6-final-verification.md) | H6 最終検証、隔離障害注入、実ブラウザ回帰、長時間稼働、採用仕様候補、未検証事項。 |
| 検証統合索引 | [phase6-phase7-verification-summary.md](phase6-phase7-verification-summary.md) | Phase 6/7 検証の統合サマリ。現行仕様ではなく当時の状態の記録。 |
| 移行計画 | [phase7-production-migration-plan.md](phase7-production-migration-plan.md) | 本番移行の手順・バックアップ・縮退/ロールバック計画（実行済み）。現行の運用手順は [operations.md](operations.md)。 |
| 移行実行記録 | [phase7-production-migration-execution-record.md](phase7-production-migration-execution-record.md) | 本番 Node/Worker 移行、監視、ロールバック先、未検証項目の記録。 |
| 移行実行記録 | [phase7-source-icon-deployment-record.md](phase7-source-icon-deployment-record.md) | 列車一覧ソースアイコン変更の検証・本番デプロイ記録。 |
| 移行実行記録 | [phase7-favicon-deployment-record.md](phase7-favicon-deployment-record.md) | favicon 追加・キャッシュ/認証確認・本番デプロイ記録。 |
| 移行実行記録 | [phase8-production-migration-execution-record.md](phase8-production-migration-execution-record.md) | 地図キャッシュ本番移行の実行・全件検証・監視・バックアップ・ロールバック・未検証項目。 |
| 手動試験案内 | [phase6-manual-test-guide.md](phase6-manual-test-guide.md) | 当時の試験環境向け運用者手順。現在のセットアップ・運用は [setup.md](setup.md) / [operations.md](operations.md) を参照。 |

## 3. 現行仕様との主な対応

| 過去文書に含まれるテーマ | 現行仕様文書 |
| --- | --- |
| 地図生成・R2・Worker・Node origin・MTR/MOD の構成 | [architecture.md](architecture.md) |
| 初期構築・環境変数・認証・ビルド・Tunnel | [setup.md](setup.md) |
| 定期更新・配信・監視・バックアップ・復旧 | [operations.md](operations.md) |
| 推定・実座標・Hybrid の補正、鮮度、診断 | [vehicle-position-estimation.md](vehicle-position-estimation.md) |
| SSE、HTTP fallback、共有ハブ、停止中 statusProbe | [communication-spec.md](communication-spec.md) |
| manifest schema 2、URL、キャッシュ、更新通知、ロールバック、タイル取得/ズーム | [map-delivery-spec.md](map-delivery-spec.md) |
| SDK・会社サイト・生 API | [sdk.md](sdk.md) / [network-api.md](network-api.md) |
| 正式リリースのバージョン・CI・成果物・タグ手順 | [release-guide.md](release-guide.md) / [CHANGELOG.md](../CHANGELOG.md) |

## 4. 未検証項目の扱い

各履歴文書に記載された未検証・制約は、検証条件とともに保持します。代表的な未検証項目は次のとおりで、合格扱いにしていません。

- 物理 GPU / 高リフレッシュ実機での性能・体感評価（検証は主に headless Chromium + SwiftShader）。
- Firefox / Safari 実機、実タッチ端末でのピンチ操作、実 Cloudflare 回線の遅延分布。
- 旧 Forge/MTR クライアント・JourneyMap 実環境互換。
- 高頻度真値・独立編成別の位置推定精度、自然停止後の自然起動・`starting` 復帰の全パターン、多数クライアント同時負荷。
- 運用者による本番 Discord 認証済み画面の最終確認（履歴記録で未実施とされているもの。認証を回避せず運用者確認に委ねる）。

実測結果の対象コミット・環境・条件は各文書を参照し、数値を保証値として扱わないでください。
