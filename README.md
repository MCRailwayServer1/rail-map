# rail-map

Minecraft の鉄道ワールド（MTR 4 / Create / FTB Chunks）をブラウザで閲覧するための 2D・3D Web 地図と、その生成・配信・リアルタイム運行表示を行うプロジェクトです。

- **静的配信**: Minecraft ワールドからタイル・標高・建物・駅/路線データをオフライン生成し、Cloudflare Workers + R2 で認証付き配信します。
- **リアルタイム表示**: MTR 4 の運行データと、任意で MTR Utilities External API v1 の車両実座標を Node origin → Cloudflare Tunnel → Worker 経由でブラウザへ届けます。
- **依存方針**: ブラウザ UI は Canvas 2D / WebGL / Web Crypto などの標準 API のみで動作し、外部 CDN やフロントエンドフレームワークに依存しません。

## 主要機能

- **2D タイルマップ / WebGL 3D オービット表示**
  - 512×512 タイルとズームピラミッド（JPEG XL / WebP / 自動交渉）、ハイトマップ、3D 地形・建物・地面テクスチャ。
  - ズーム操作中の親・子タイルフォールバックとズームレベルヒステリシスにより、読み込み中も地図を表示し続けます。
- **MTR 4 / Create / FTB Chunks オーバーレイ**
  - MTR 4 の曲線線路・交通種別・高架/地下、Create の線路・駅、FTB Chunks の保護エリアを描画します。
- **列車位置表示モード**
  - **Hybrid（観測補正型推定）**: 15 秒周期の観測で基準予測を補正し、観測途絶や公開範囲失効時は安全側に表示を切り替えます。
  - **Estimate（推定）**: MTR 標準 API の時刻表・遅延に基づく推定表示。
  - **Measured（実座標・診断用）**: MTR Utilities External API v1 の車両座標を 1Hz + 補間で表示。
  - 設定された既定モードはハイブリッドで、URL の `?trainMode=hybrid|estimate|measured` で切替できます。詳細は [車両位置推定](docs/vehicle-position-estimation.md)。
- **リアルタイム通信**
  - Node origin の共有 SSE ハブ（`/api/stream`）を主系とし、障害時は 15 秒周期の HTTP fallback（`/api/live`・`/api/vehicles`）へ自動切替します。タブ非表示中・閲覧者 0 人・Minecraft 停止中は取得を抑制します。詳細は [通信仕様](docs/communication-spec.md)。
- **地図データのバージョン管理とキャッシュ**
  - manifest schema 2 の層別コンテンツハッシュにより、2D タイル・3D 地形テクスチャ・標高・建物・overlay・network を独立してバージョン管理します。バージョン付き URL は `private, max-age=31536000, immutable` で配信し、旧世代の 404 は更新バナーで通知します。詳細は [地図配信仕様](docs/map-delivery-spec.md)。
- **地図操作・検索・案内**
  - 駅・路線・列車・プレイヤー・座標の検索、駅間距離計測、経路探索・乗換案内、駅の発車標、路線詳細、列車追尾、2D/3D 切替、共有リンク、座標ピン、コンパス・縮尺表示。
- **会社サイト向け API / SDK**
  - 同一オリジン・同一認証で `/sites/<company>/` の静的サイトを配信でき、`/sdk/v1/live.js` から運行状況・発車標・ディープリンク・物理配線グラフを利用できます。詳細は [SDK](docs/sdk.md) と [network.json API](docs/network-api.md)。
- **認証**
  - Discord OAuth2（ギルド/ロール制限）、パスワード、または Cloudflare Access 等の前段認証と併用する `AUTH_MODE=none` に対応します。詳細は [セットアップ](docs/setup.md)。

## 対応環境

| 対象 | 動作確認・前提 |
| --- | --- |
| ブラウザ | Canvas 2D / WebGL / ES Modules 対応のモダンブラウザ。JPEG XL 非対応環境では WebP にフォールバックします。 |
| 生成・配信 | Node.js 22 / Python 3.12 を CI で検証。Cloudflare Workers と R2、必要に応じて Cloudflare Tunnel。 |
| ワールドデータ | Minecraft 1.20.1 / Forge 1.20.1、MTR 4.0.5、Create 1.20.1、FTB Chunks。抽出対象は Overworld（`config.json` の `dimension`）。 |
| 実車両座標（任意） | MTR Utilities 0.3.0 の External API v1（Dedicated Server、任意で有効化）と Node origin。 |

## 導入方法（概要）

```bash
git clone https://github.com/MCRailwayServer1/rail-map.git
cd rail-map
npm install
cp config.example.json config.json
# config.json の worldPath などを環境に合わせて編集
npm run generate        # タイル・overlay・network・manifest を差分生成
npm run serve:local     # http://127.0.0.1:8788/ でローカルプレビュー
```

Cloudflare へは Worker と R2 を設定し、`npm run sync:r2` で生成物をアップロードします。リアルタイム表示を有効にする場合は Node origin（`npm run serve:live`）を Cloudflare Tunnel 経由で Worker に接続します。認証・環境変数・ビルド手順の詳細は [セットアップ](docs/setup.md) を参照してください。

## ドキュメント

| 文書 | 内容 |
| --- | --- |
| [docs/architecture.md](docs/architecture.md) | 地図生成、R2、Worker、Node origin、MTR/MOD API の構成とデータフロー |
| [docs/setup.md](docs/setup.md) | 初期構築、設定項目、認証、ビルド、ローカル検証 |
| [docs/operations.md](docs/operations.md) | 定期更新、配信、監視、バックアップ、復旧 |
| [docs/vehicle-position-estimation.md](docs/vehicle-position-estimation.md) | Hybrid 推定、観測補正、鮮度、Estimate / Measured 各モード |
| [docs/communication-spec.md](docs/communication-spec.md) | SSE、HTTP fallback、共有取得、停止時抑制 |
| [docs/map-delivery-spec.md](docs/map-delivery-spec.md) | manifest バージョン管理、キャッシュ、更新・ロールバック、タイル取得 |
| [docs/sdk.md](docs/sdk.md) | クライアント SDK の利用方法・API 仕様・会社サイト配信 |
| [docs/network-api.md](docs/network-api.md) | 物理配線グラフ・番線・系統別走行経路 `/data/network.json` の仕様 |
| [docs/vehicle-live-api.md](docs/vehicle-live-api.md) | `/api/vehicles` リレー API と公開範囲・エラー仕様 |
| [docs/release-guide.md](docs/release-guide.md) | 正式リリース時の手順・成果物・CI・バージョン方針 |
| [CHANGELOG.md](CHANGELOG.md) | リリース単位の変更内容 |
| [docs/verification-history.md](docs/verification-history.md) | 過去の検証記録・移行記録・実装指示書の分類索引 |

## ライセンス

- 本プロジェクトのソースコードは **MIT License** です（[LICENSE](LICENSE)）。
- 参照アルゴリズム・サードパーティライブラリ・アイコンの帰属表示は [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) を参照してください。
