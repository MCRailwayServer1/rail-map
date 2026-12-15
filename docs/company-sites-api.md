# 会社サイト向け API & `/sdk/live.js` リファレンス

`/sites/<company>/` 配下に置かれた静的サイトは `rail-map` と **同一オリジン・同一認証** で動作するため、追加の CORS 設定やトークン発行なしで、以下のクライアント SDK と JSON API をそのまま利用できます。

---

## 1. 推奨：公式クライアント SDK (`/sdk/v1/live.js` / `/sdk/live.js`)

`rail-map` Worker が依存ゼロの ES Module（`Cache-Control: private, no-cache`）を配信しています。

- **メジャーバージョン固定（推奨）**: `import ... from '/sdk/v1/live.js'`
- **互換エイリアス**: `import ... from '/sdk/live.js'`（現在 v1 と同一）

**互換性ポリシー (SemVer):**
- `/sdk/v1/live.js` の公開関数シグネチャ・戻り値フィールドの後方互換性は v1 系内で維持します（新機能は追加のみ）。
- 破壊的変更が必要な場合は `/sdk/v2/live.js` として新設し、既存 `/sdk/v1/live.js` は移行期間中そのまま維持します。
- `startLivePolling` は同時リクエスト重複防止・タイムアウト・リクエスト世代管理（古い応答で最新状態を上書きしない）・`stop()` 後の即時キャンセルを内蔵しています。

```html
<script type="module">
  import {
    startLivePolling,
    summarizeLines,
    getStationDepartures,
    buildMapUrl,
    fmtClock,
  } from '/sdk/live.js';

  const lineDefs = [
    { id: 'main', name: '本線', match: (r) => r.name.includes('〇〇本線') },
    { id: 'branch', name: '支線', match: /〇〇支線/ },
  ];

  startLivePolling(({ overlay, live }) => {
    const report = summarizeLines(overlay, live, lineDefs, { companyLabel: '〇〇電鉄全線' });
    if (report.state === 'unavailable') return; // ローカル開発時など

    console.log(report.overallBadge, report.overallHeading);
    console.log(report.lines.main);

    const deps = getStationDepartures(overlay, live, '中央駅', {
      filter: '〇〇',
      limit: 6,
    });
    console.log('次の発車:', deps);
  }, { intervalMs: 15_000 });
</script>
```

### エクスポート関数一覧 (`/sdk/live.js`)

| 関数 | 役割 |
| --- | --- |
| `fetchOverlay({ force?, url? })` | `/data/overlay.json` を取得（同一ページ内はメモリキャッシュ） |
| `fetchNetwork({ force?, url? })` | `/data/network.json`（MTR 4 物理配線グラフ・番線・車庫・系統別走行経路）を取得（同一ページ内はメモリキャッシュ） |
| `extractCompanyNetwork(network, filter, opts?)` | 会社フィルタに一致する系統（回送含む）・車庫・利用線路を抽出。営業/回送/出入庫の利用関係をすべて考慮し、専用利用（`exclusiveUsedEdgeIds`）と共用利用（`sharedEdges`・共用デポ含む）を分離（所有権推測なし） |
| `fetchLive({ url?, staleMs? })` | `/api/live` を取得し `{ status: 'ok' \| 'offline' \| 'unavailable', data, dtSinceFetch, fetchedAt }` を返す |
| `startLivePolling(cb, { intervalMs?, immediate? })` | `overlay` と `live` を定期取得。タブ非表示中は自動停止・復帰時に即更新。戻り値の関数で停止可能 |
| `summarizeRoutes(overlay, live, filter, opts?)` | 条件一致する各 MTR 系統の `activeCount`（運行中本数）・`upcomingCount`（15分以内発車）・`maxDevSec`（最大遅延秒）・`nextDepSec` を集計 |
| `summarizeLines(overlay, live, lineDefs, opts?)` | 複数路線グループのステータス（`normal` / `delay` / `major` / `suspend` / `offline`）と全体サマリーを生成 |
| `getStationDepartures(overlay, live, stationNames, opts?)` | 指定駅（文字列または別名配列）の次発列車一覧を番線 (`pf`, `pfLabel`)・種別・行先・遅延・カウントダウン付きで返す |
| `getThroughLinks(overlay, routeId?)` | MTR 4 デポから自動抽出した同一車両の種別変更・直通リンク (`throughLinks`) を返す |
| `buildMapUrl({ x, z, y?, scale?, mode?, dist?, yaw?, pitch?, pin? })` | `rail-map` の 2D / 3D ビューへ直接飛ぶ URL (`/#...`) を生成 |
| `fmtPlatform(pf)` / `fmtClock(ms, withSec?)` / `fmtDelay(sec)` / `fmtCountdown(arrSec, depSec?)` | 番線（`"3"` → `"3番線"`）・時刻・遅延・発車カウントダウン整形ヘルパー |

### `summarizeLines` のステータス判定基準
- `offline`: マイクラサーバ停止中（`/api/live` が `ok: false` または 95 秒以上更新なし）
- `suspend`: 稼働中だが、その路線の運行中 0 本かつ 15 分以内の発車予定 0 本
- `major`: 最大遅延が `majorDelayThresholdSec`（既定 `180` 秒 = 3分）以上
- `delay`: 最大遅延が `delayThresholdSec`（既定 `60` 秒 = 1分）以上
- `normal`: 上記以外の平常運転

---

## 2. 生エンドポイント仕様（直接利用する場合）

### `GET /api/live`
現在運行中および今後 60 分先までの MTR 4 発車ダイヤとオンラインプレイヤーを返します（`Cache-Control: private, no-store`）。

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

- `rel`（ms）は `serverTime` 基準の始発駅の**予定発車**までの相対時間です。MTR `/map/departures` の終点予定発から、駅間走行時間と始発以外の停車時間を差し引いています。負でも遅延によってはまだ発車していません。
- `dev`（ms）は遅延時間です。`/map/arrivals` の実時間情報と一意に照合できた場合だけ補正し、欠損・取得失敗時は `/map/departures` の値を使います。列車の座標は実測値ではありません。
- 始発駅発車からの推定経過時間は `elapsed = dtSinceFetch - (rel + dev)` です。`dtSinceFetch` は `fetchedAt` ではなく `serverTime` からの経過時間です。SDK の `fetchLive()` は `X-Server-Time` と通信時間を使って補正します。
- サーバ停止時は `{ "ok": false, "routes": {}, "players": [] }` が返ります。

### `GET /data/overlay.json`
ワールドの駅・路線・番線・種別変更・物理推定所要時間を含む静的データです（`Cache-Control: private, max-age=60`）。

- `stations[]`: `{ id, hexId, name, cx, cy, cz, x1, x2, z1, z2, color }`
- `routes[]`: `{ id, name, number, color, mode, cars, carLen, accel, decel, totalDist, estDurs, dwells, stops[] }`
  - `stops[i]`: `{ sid, name, x, z, pf?, trackDist, straightDist, cumDist, pi }`
    - `pf`: MTR プラットフォーム番線名（例: `"1"`, `"B2"`）
- `throughLinks[]`: `{ fromId, toId, stationId, dwellMs }` — 同一車両が同一ホームで種別変更して直通する系統ペア

### `GET /data/network.json`
MTR 4 の物理配線グラフ（厳密な 3D 整数座標ノード・方向別制限速度と接線角付きエッジ・曲線点列）、番線、留置線、車庫、および系統別（回送・非表示・欠損番線保持含む）走行経路を提供する静的データです（`Cache-Control: private, max-age=60`）。
スキーマ詳細・事前計算経路の検証条件・欠損番線扱い・事前計算/推定経路に基づく利用関係と所有権非推定ポリシーは [docs/network-api.md](./network-api.md) を参照してください。

### 地図ディープリンク (`/#...`)
- **2D**: `/#x=1200&z=-450&s=0.8&pins=1200,-450`
- **3D**: `/#v=3d&x=1200&z=-450&y=72&d=260&yaw=0.4&pitch=0.6`

---

## 3. 会社サイト配信ルール・信頼モデル (`/sites/<company>/`)
- R2 の `sites/<company>/` 配下が `https://<host>/sites/<company>/` として認証付きで配信されます。
- 全レスポンスに `Cache-Control: private`・`X-Robots-Tag: noindex, nofollow`・`X-Content-Type-Options: nosniff` が付与されます。
- `/sites/` にアクセスすると、R2 の `sites/index.html`（あれば優先）または会社別の独立メタデータ `sites/_meta/<company>.json`（後方互換で `sites/index.json` にフォールバック）を使った会社一覧ポータルが表示されます。
- **信頼モデルと公開権限（運用方針）**:
  - `/sites/<company>/` は地図本体と **同一オリジン・同一認証** で動作するため、会社サイトの JavaScript はログイン済み利用者の権限で `/api/live` や `/data/overlay.json` へアクセスできます。
  - 本構成は **`MCRailwayServer1` 内の信頼済みメンバー／管理者レビューを前提としたプライベートリポジトリのみを公開する運用** を前提としています。独立した信頼境界や不特定多数による公開が必要になった場合は、別オリジン配信と必要最小限の公開 API へ分離してください。
- **R2 認証情報・デプロイ安全装置・共通ワークフロー**:
  - 正規デプロイスクリプトは `MCRailwayServer1/rail-map` の `generator/sync_site_r2.mjs` に一元化されており、各社・公式・ポータルサイトのリポジトリからは再利用可能ワークフロー `MCRailwayServer1/rail-map/.github/workflows/deploy-site.yml@main` を呼び出すだけでデプロイできます（ルート `index.html` 検証・書き込み前の大量削除ガード・アセット先行 2 段階公開・`DeleteObjectsCommand` エラー検知・`sites/index.json` 自動登録を内蔵）。
  - 会社サイトは地図用バケット（`MAP_BUCKET` = `rail-map-tiles`）から分離された専用バケット（`SITES_BUCKET` = `rail-map-sites`）と専用 R2 トークンで運用します（地図用・サイト用の両トークンは互いに相手バケットへ `AccessDenied` となる最小権限構成）。
