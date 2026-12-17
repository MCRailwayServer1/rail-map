# SDK と会社サイト向け API

`/sites/<company>/` 配下の会社・団体サイトは rail-map と **同一オリジン・同一認証** で動作します。追加の CORS 設定やトークン発行なしで、同梱のクライアント SDK と JSON API を利用できます。物理配線グラフ `network.json` のスキーマは [network-api.md](network-api.md) を参照してください。

## 1. クライアント SDK

Worker は依存ゼロの ES Module `worker/public/sdk/live.js` を配信します。

- **バージョン固定（推奨）**: `import ... from '/sdk/v1/live.js'`
- **互換エイリアス**: `import ... from '/sdk/live.js'`（現在 v1 と同一）
- 現在の `SDK_VERSION` は `1.2.1`、`SDK_MAJOR` は `1` です。
- レスポンスは `Cache-Control: private, no-cache`、`X-Content-Type-Options: nosniff`、`X-RailMap-SDK-Major: 1` で配信されます。
- v1 系内では公開関数のシグネチャと戻り値フィールドの後方互換性を維持し、新機能は追加のみとします。破壊的変更時は `/sdk/v2/live.js` を新設し、既存 v1 を移行期間中維持します。

### 1.1 基本的な使い方

```html
<script type="module">
  import {
    startLivePolling,
    summarizeLines,
    getStationDepartures,
    buildMapUrl,
  } from '/sdk/v1/live.js';

  const lineDefs = [
    { id: 'main', name: '本線', match: (r) => r.name.includes('〇〇本線') },
    { id: 'branch', name: '支線', match: /〇〇支線/ },
  ];

  const stop = startLivePolling(({ overlay, live }) => {
    const report = summarizeLines(overlay, live, lineDefs, { companyLabel: '〇〇電鉄全線' });
    if (report.state === 'unavailable') return;

    console.log(report.overallBadge, report.overallHeading);
    console.log(report.lines.main);

    const deps = getStationDepartures(overlay, live, '中央駅', {
      filter: '〇〇',
      limit: 6,
    });
    console.log('次の発車:', deps);

    const link = buildMapUrl({ x: 1200, z: -450, mode: '2d', scale: 0.8 });
    console.log('地図で開く:', link);
  }, { intervalMs: 15_000 });

  // ページ離脱時などに stop();
</script>
```

### 1.2 エクスポート一覧

| エクスポート | 役割 |
| --- | --- |
| `SDK_VERSION` / `SDK_MAJOR` | SDK のバージョン文字列・メジャーバージョン番号。 |
| `fetchOverlay({ force?, url?, timeoutMs?, signal? })` | `/data/overlay.json` を取得。既定 URL は `/data/overlay.json`、ページ内メモリキャッシュ付き。 |
| `fetchNetwork({ force?, url?, timeoutMs?, signal? })` | `/data/network.json` を取得。ページ内メモリキャッシュ付き。 |
| `extractCompanyNetwork(network, filter, opts?)` | 会社フィルタに一致する系統（回送含む）・車庫・利用線路を抽出。営業/回送/出入庫の利用関係を区別し、専用利用（`exclusiveUsedEdgeIds`）と共用利用（`sharedEdges`・共用デポ）を分離。所有権推測なし。 |
| `fetchLive({ url?, staleMs?, maxFutureSkewMs?, timeoutMs?, signal? })` | `/api/live` を取得し `{ status: 'ok' \| 'offline' \| 'unavailable', data, dtSinceFetch, fetchedAt, serverTime }` を返す。`X-Server-Time` と RTT 補正、95 秒既定 stale、未来時刻・タイムアウトを検証。 |
| `startLivePolling(onUpdate, { intervalMs?, immediate?, timeoutMs?, staleMs?, fetchOverlayFn?, fetchLiveFn? })` | overlay と live を定期取得。単一 in-flight、古いレスポンス破棄、タブ非表示停止・復帰時の即時更新、`stop()` による即時キャンセルを内蔵。既定 15 秒周期。 |
| `summarizeRoutes(overlay, liveRes, filter?, opts?)` | 条件一致する各 MTR 系統の `activeCount`（運行中本数）・`upcomingCount`（15 分以内発車）・`maxDevSec`（最大遅延秒）・`nextDepSec` を集計。 |
| `summarizeLines(overlay, liveRes, lineDefs, opts?)` | 複数路線グループのステータス（`normal` / `delay` / `major` / `suspend` / `offline`）と全体サマリーを生成。 |
| `getStationDepartures(overlay, liveRes, stationNames, opts?)` | 指定駅（文字列または別名配列）の次発列車一覧を番線（`pf`, `pfLabel`）・種別・行先・遅延・カウントダウン付きで返す。 |
| `getThroughLinks(overlay, routeId?)` | MTR 4 デポから抽出した同一車両の種別変更・直通リンク（`throughLinks`）を返す。 |
| `buildMapUrl({ x, z, y?, scale?, mode?, dist?, yaw?, pitch?, pin? })` | rail-map の 2D / 3D ビューへ遷移する URL（`/#...`）を生成。 |
| `fmtPlatform(pf)` / `fmtClock(ms, withSec?)` / `fmtDelay(sec)` / `fmtCountdown(arrSec, depSec?)` | 番線（`"3"` → `"3番線"`）・時刻・遅延・発車カウントダウン整形。 |
| `cleanRouteName(rawName)` / `inferServiceLabel(rawName)` | MTR の `|` 区切り路線名を整形し、路線名から普通・快速・特快等の種別ラベルを推定。 |

`summarizeLines` の既定しきい値:

- `offline`: マイクラサーバ停止中（`/api/live` が `ok: false` または 95 秒以上更新なし）
- `suspend`: 稼働中だが、その路線の運行中 0 本かつ 15 分以内の発車予定 0 本
- `major`: 最大遅延が `majorDelayThresholdSec`（既定 180 秒 = 3 分）以上
- `delay`: 最大遅延が `delayThresholdSec`（既定 60 秒 = 1 分）以上
- `normal`: 上記以外

### 1.3 データ取得とキャッシュの注意

- SDK の既定 `fetchOverlay` / `fetchNetwork` は旧互換エンドポイント `/data/overlay.json`・`/data/network.json` を取得します（Worker のキャッシュ契約は `private, max-age=60`）。revised manifest のバージョン付き URL を利用したい場合は `url` オプションで明示指定できますが、SDK は manifest の自動解決を行いません。地図 UI 自身は manifest schema 2 のバージョン付き URL を使用します（[map-delivery-spec.md](map-delivery-spec.md)）。
- SDK は認証済みページの同一オリジンで動作します。未認証で API・地図データを取得すると Worker は 401/302 を返します。SDK は独自のログイン処理を行わず、401 を `unavailable` として扱います。
- SDK は `/api/vehicles` や SSE `/api/stream` を直接購読しません。リアルタイムの運行本数・発車案内は `/api/live`（15 秒更新）を基に計算します。

## 2. 生エンドポイント仕様

### 2.1 `GET /api/live`

現在運行中および今後 60 分先までの MTR 4 発車ダイヤとオンラインプレイヤーを返します（`Cache-Control: private, no-store`、`X-Server-Time`）。Worker は Node originの内部キャッシュ（既定 10 秒）を利用し、Node origin が未設定・失敗時は R2 `live.json` を参照します。停止時は `{"ok":false,"routes":{},"players":[]}` です。列車の座標は実測ではなく、時刻表・走行モデルから推定します。

```json
{
  "ok": true,
  "source": "mtr4",
  "serverTime": 1797200000000,
  "fetchedAt": 1797200001200,
  "activeTrainHint": 42,
  "timings": {
    "<routeIdHex>": { "d": [120000, 95000], "w": [20000, 17000, 30000] }
  },
  "routes": {
    "<routeIdHex>": {
      "durations": [120000, 95000],
      "dwells": [20000, 17000, 30000],
      "departures": [
        { "dev": 12000, "rels": [-180000, 120000, 420000] }
      ]
    }
  },
  "players": [
    { "name": "Steve", "x": 120, "z": -340, "stationId": "...", "routeId": "..." }
  ]
}
```

- `rels`（ms）は `serverTime` 基準の始発駅の**予定発車**までの相対時間です。MTR `/map/departures` の終点予定発から駅間走行時間と始発以外の停車時間を差し引いています。負でも遅延によってはまだ発車していません。
- `dev`（ms）は遅延時間です。`/map/arrivals` の実時間情報と一意に照合できた場合だけ補正し、欠損・取得失敗時は `/map/departures` の値を使います。MTR の遅延符号・意味は実機確認まで UI で断定表示しません。
- 始発駅発車からの推定経過時間は `elapsed = dtSinceFetch - (rel + dev)` です。`dtSinceFetch` は `fetchedAt` ではなく `serverTime` 基準です。
- `players` は MTR の接続クライアント情報由来で、座標系・公開範囲は設定・上流に従います。秘密情報・認証情報は含めません。

### 2.2 `GET /data/overlay.json`

駅・路線・番線・種別変更・物理推定所要時間を含む静的 JSON です（旧パスは `Cache-Control: private, max-age=60`）。manifest schema 2 のバージョン付き URL は `/v/<overlayVersion>/data/overlay.json`（`private, max-age=31536000, immutable`）です。

- `stations[]`: `{ id, hexId, name, cx, cy, cz, x1, x2, z1, z2, color }`
- `routes[]`: `{ id, name, number, color, mode, cars, carLen, accel, decel, totalDist, estDurs, dwells, stops[] }`
  - `stops[i]`: `{ sid, name, x, z, pf?, trackDist, straightDist, cumDist, pi }`、`pf` は MTR プラットフォーム番線名（例 `"1"`, `"B2"`）
- `throughLinks[]`: `{ fromId, toId, stationId, dwellMs }`（同一車両が同一ホームで種別変更して直通する系統ペア）

### 2.3 `GET /data/network.json`

MTR 4 の物理配線グラフ（厳密な 3D 整数座標ノード、方向別制限速度・接線角付きエッジ、曲線点列）、番線、留置線、車庫、系統別（回送・非表示・欠損番線保持を含む）走行経路を返します。旧パスは `private, max-age=60`、バージョン付き URL は `/v/<networkVersion>/data/network.json` で immutable です。スキーマ・検証条件・権利関係の扱いは [network-api.md](network-api.md) を参照してください。

### 2.4 地図ディープリンク (`/#...`)

- **2D**: `/#x=1200&z=-450&s=0.8&pins=1200,-450`
- **3D**: `/#v=3d&x=1200&z=-450&y=72&d=260&yaw=0.4&pitch=0.6`

## 3. 会社サイト配信（`/sites/<company>/`）

### 3.1 配信仕様・信頼モデル

- R2 の `sites/<company>/` 配下が `https://<host>/sites/<company>/` として認証付きで配信されます。専用 `SITES_BUCKET` を使う場合のルート prefix は `SITES_R2_PREFIX`（既定 `sites`）です。
- レスポンスには `Cache-Control: private` 系、`X-Robots-Tag: noindex, nofollow`、`X-Content-Type-Options: nosniff` が付与されます。HTML/JSON は `private, no-cache` 系、その他は `private, max-age=300` です。
- `/sites/` は R2 の `sites/index.html`（あれば優先）または会社別メタデータ `sites/_meta/<company>.json`（後方互換で `sites/index.json` にフォールバック）を使った会社一覧ポータルを表示します。
- `/sites/<company>/` は地図本体と**同一オリジン・同一認証**で動作するため、会社サイトの JavaScript はログイン済み利用者の権限で `/api/live` や `/data/overlay.json` へアクセスできます。信頼済みメンバー／管理者レビュー済みのプライベートなリポジトリのみを公開する運用を前提とします。独立した信頼境界や不特定多数への公開が必要な場合は、別オリジン配信と最小権限 API へ分離してください。
- 会社サイトは地図用バケットと分離した専用バケット（例 `rail-map-sites`）と専用 R2 トークンで運用することを推奨します。地図用・サイト用トークンは互いに相手バケットへ `AccessDenied` となる最小権限構成にします。

### 3.2 デプロイスクリプトと再利用ワークフロー

正規の同期スクリプトは `generator/sync_site_r2.mjs` です。各サイトのリポジトリから再利用可能ワークフロー `.github/workflows/deploy-site.yml` を呼び出せます。

```bash
# 例: ローカルから会社サイトを同期
R2_ACCOUNT_ID=... R2_BUCKET=rail-map-sites \
R2_ACCESS_KEY_ID=... R2_SECRET_ACCESS_KEY=... \
node generator/sync_site_r2.mjs \
  --config site.config.json --dir ./dist \
  --dry-run   # まず差分確認
```

主なオプション:

| オプション | 説明 |
| --- | --- |
| `--config <path>` | `site.config.json`（会社 slug・タイトル等）を読み込み。 |
| `--company <slug\|_root>` | 会社 slug を上書き。`_root` は `/sites/` ポータルルート。 |
| `--dir <static_dir>` | アップロード元の静的ディレクトリ。 |
| `--dry-run` | アップロード・削除せず差分確認（認証情報なしでも実行可能）。 |
| `--no-delete` | 削除を伴う同期を行わない。 |
| `--skip-index` | 会社一覧メタデータを更新しない。 |
| `--allow-mass-delete` | 大量削除ガードを意図的に上書き。 |
| `--allow-no-index` | ルート `index.html` がない場合を許可（通常は非推奨）。 |

安全装置として、ルート `index.html` の必須チェック、プレースホルダー会社 slug `"example-rail"` の拒否（`--dry-run` 以外）、書き込み前の大量削除ガード、アセット先行の 2 段階公開、`DeleteObjectsCommand` エラー検知、ポータルメタデータ更新を備えます。再利用ワークフローの inputs（`build-command`, `node-version`, `config-path`, `company`, `source-dir`, `skip-index`, `no-delete`, `allow-mass-delete`, `allow-no-index`, `dry-run`）と secrets（`R2_ACCOUNT_ID`, `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`）はワークフロー定義に従います。
