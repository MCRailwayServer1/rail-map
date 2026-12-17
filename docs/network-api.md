# MTR 物理配線グラフ・番線・系統別走行経路 API (`/data/network.json`)

`GET /data/network.json` は、MTR 4 の保存データ（`stations` / `platforms` / `rails` / `sidings` / `depots` / `routes`）を **読み取り専用** で抽出し、**物理配線グラフ・番線・車庫・系統別走行経路** を公開する静的 JSON データセットです。

- **認証境界**: 既存の `/data/overlay.json`・`/api/live` と同一の `rail-map` 認証（Discord OAuth2 / パスワード等）配下で配信されます。
- **キャッシュ**: 旧パス `/data/network.json` は `Cache-Control: private, max-age=60`（ETag / 304 対応）。manifest schema 2 のバージョン付き URL `/v/<networkVersion>/data/network.json` は `private, max-age=31536000, immutable`（詳細は [map-delivery-spec.md](./map-delivery-spec.md)）。
- **既存 API との互換性**: `/data/overlay.json` や `/api/live` への破壊的変更はありません（純粋な追加エンドポイント）。
- **推奨用途**: 会社サイトや外部ツールでの路線図・駅構内配線図・番線案内・車両基地/回送経路の可視化・共用区間の分析など。
- **非対象（明示的なスコープ外）**: 運賃表・計画ダイヤ・業務マスタの自動生成、MTR 閉塞信号・連動装置の完全シミュレーション。

---

## 1. トップレベル構造 (`schemaVersion: 1`)

```json
{
  "schemaVersion": 1,
  "generatedAt": "2026-12-15T13:43:36Z",
  "dimension": "minecraft:overworld",
  "coordSystem": {
    "unit": "minecraft_block",
    "axes": ["x", "y", "z"],
    "note": "Exact integer block coordinates from MTR4 saved data; nodes are matched strictly by (x, y, z) equality (never by proximity)."
  },
  "stats": {
    "nodes": 2429,
    "edges": 2615,
    "stations": 72,
    "platforms": 266,
    "sidings": 65,
    "depots": 48,
    "routes": 79,
    "routesPrecomputed": 45,
    "routesMixed": 6,
    "routesEstimated": 22,
    "routesUnresolved": 6,
    "missingPlatformRefs": 0
  },
  "nodes": [],
  "edges": [],
  "stations": [],
  "platforms": [],
  "sidings": [],
  "depots": [],
  "routes": []
}
```

### バージョン管理・生成時刻・サイズ目安

- `schemaVersion`: 現在 `1`。後方互換なフィールド追加は v1 内で維持し、破壊的変更時は `schemaVersion` をインクリメントします。
- `generatedAt`: UTC ISO-8601 形式の生成時刻。
- 実ワールド規模（2,615 レール・79 系統）での生成時間は約 **0.35 秒**、サイズは非圧縮約 **3.1 MiB**（gzip 転送時約 **385 KiB**）です。

---

## 2. 座標系・ID 安定性

### 座標系
- Minecraft ワールドブロック座標（`+X = 東`, `+Y = 上`, `+Z = 南`）をそのまま使用します。
- 物理ノード ID は `n:{x},{y},{z}` の厳密な 3 次元整数座標キーです。**高架・地下の立体交差（同一 `(x, z)` で `y` が異なる）や並走複線は近接距離で自動結合しません。**

### ID の永続性・安定性
- `stations[].id` / `platforms[].id` / `sidings[].id` / `depots[].id` / `routes[].id`:
  MTR 4 内部の符号付き 64bit 整数 ID を 16 桁大文字 16 進数（例: `"8BF510E5E0CE0D78"`）に正規化した **永続 ID** です。ワールド上で該当エンティティを削除・再作成しない限り、再生成しても変化しません。
- `/data/overlay.json`・`/api/live` との対応:
  - `routes[].id` は `/data/overlay.json` の `routes[].id` および `/api/live` の `routes[routeId]` キーと同一です。
  - `stations[].id` は `/data/overlay.json` の `stations[].hexId` と同一で、`stations[].overlayId`（および `platforms[].overlayStationId`）から数値インデックス `sid` も参照できます。
- `edges[].id`:
  両端座標を辞書順に正規化した `e:{x1},{y1},{z1}~{x2},{y2},{z2}`（同一端点間に複数レールがある場合は `#2`, `#3` 付与）です。レールを引き直さない限り安定します。

---

## 3. 各エンティティのスキーマ

### `nodes[]`（物理ノード）
| フィールド | 型 | 説明 |
| --- | --- | --- |
| `id` | `string` | `n:{x},{y},{z}` |
| `x`, `y`, `z` | `number` | 整数ブロック座標 |
| `edgeIds` | `string[]` | このノードに接続する物理エッジ ID 一覧（物理接続であり、走行可否とは別） |

### `edges[]`（物理レールエッジ）
| フィールド | 型 | 説明 |
| --- | --- | --- |
| `id` | `string` | 正規化エッジ ID |
| `u`, `v` | `string` | 両端のノード ID（`u <= v` に正規化済み） |
| `angU`, `angV` | `string` | `u` 端・`v` 端における MTR 4 の 16 方位接線角度（`N`, `NE`, `NEE`, `SWW`, `SEE`, `NWW` 等） |
| `shape` | `string` | `"QUADRATIC"` / `"TWO_RADII"` / `"CABLE"` 等 |
| `verticalRadius` | `number` | 縦曲線半径 |
| `length` | `number` | 曲線弧長（近似サンプリングによるブロック ≒ メートル値） |
| `speedUV`, `speedVU` | `number` | `u→v` / `v→u` 方向の制限速度（km/h、`0` は通行不可） |
| `allowUV`, `allowVU` | `boolean` | `u→v` / `v→u` 方向の走行許可（`speed > 0`） |
| `mode` | `string` | `"TRAIN"` / `"CABLE_CAR"` / `"BOAT"` / `"AIRPLANE"` |
| `flags` | `object` | `{ isPlatform, isSiding, canTurnBack, canAccelerate, canHaveSignal, canConnectRemotely }` |
| `signalColors` | `number[]` | 設定されている信号色 ID 配列 |
| `styles` | `string[]` | レールスタイル ID 配列 |
| `platformId` | `string \| null` | 対応する番線 ID（番線レールの場合） |
| `sidingId` | `string \| null` | 対応する留置線 ID（留置線レールの場合） |
| `usedByRouteIds` | `string[]` | 事前計算済み・推定走行経路でこのエッジを利用する MTR 系統 ID 一覧（**走行経路に基づく利用関係**であり、実運行履歴や所有権ではない） |
| `usedBySidingPullOutIds` | `string[]` | 検証済み出庫経路でこのエッジを通過する留置線 ID 一覧 |
| `usedBySidingPullInIds` | `string[]` | 検証済み入庫経路でこのエッジを通過する留置線 ID 一覧 |
| `pts` | `[number, number, number][]` | 描画向けの 3D 曲線サンプリング点列 `[x, y, z]`（小数第 1 位丸め） |

### `stations[]`（駅）
- `{ id, overlayId, name, color, mode, bounds: { x1, x2, z1, z2 }, platformIds }`

### `platforms[]`（番線 / プラットフォーム）
- `{ id, name, stationId, overlayStationId, mode, dwellMs, length, u, v, edgeId, routeIds }`
- 駅エリアおよび近傍範囲外に置かれた番線（引上線・信号場等）では `stationId: null` となります。

### `sidings[]`（留置線 / 車庫線）
- `{ id, name, depotId, mode, length, maxVehicles, carCount, avgCarLen, accelMps2, decelMps2, u, v, edgeId, pullOut, pullIn }`
- `pullOut` / `pullIn`: `{ source: "siding_precomputed" | "unresolved" | "none", length, steps: [{ edgeId, dir: "uv" | "vu" }] }`
  - 検証に失敗した不整合・断線パスは部分採用せず `source: "unresolved", steps: []` として返します。

### `depots[]`（車両基地 / デポ）
- `{ id, name, color, mode, bounds: { x1, x2, z1, z2 }, routeIds, sidingIds, lastGeneratedStatus, hasPrecomputedPath }`

### `routes[]`（系統 — 回送・非表示系統を含む）
| フィールド | 型 | 説明 |
| --- | --- | --- |
| `id` | `string` | 永続 64bit hex 系統 ID |
| `name`, `routeNumber`, `color`, `mode`, `routeType` | `string` | 系統メタデータ |
| `hidden` | `boolean` | 非表示系統（回送系統等）なら `true` |
| `circularState` | `string` | `"NONE"` / `"CLOCKWISE"` / `"ANTICLOCKWISE"` |
| `depotIds` | `string[]` | この系統を参照しているデポ ID 一覧 |
| `platforms[]` | `object[]` | `{ index, platformId, stationId, customDestination, missing }`（元の番線順序と欠損番線 ID をそのまま保持） |
| `pathSource` | `string` | `"depot_precomputed"` / `"mixed"` / `"estimated"` / `"unresolved"` |
| `hops[]` | `object[]` | 連続する番線間ごとの走行経路 `{ fromPlatformIndex, toPlatformIndex, fromPlatformId, toPlatformId, source, unresolvedReason?, length, steps: [{ edgeId, dir }] }` |
| `usedEdgeIds` | `string[]` | この系統の解決済みホップおよび実在する停車番線で使用する物理エッジ ID の順序付きユニーク配列 |

---

## 4. 物理接続と走行可能方向の区別

配線グラフ上で「2 本のエッジが同じノード `n:{x},{y},{z}` を共有している」こと（**物理接続**）と、「列車がエッジ A からエッジ B へ進行できる」こと（**方向付き走行可能性**）は厳密に区別されます。

1. **一方通行・速度制限**: エッジの `u→v` は `allowUV`（`speedUV > 0`）、`v→u` は `allowVU`（`speedVU > 0`）のときのみ進行可能です。
2. **分岐器（ポイント）の接線角連続性**: ノードへ進入したエッジの到着端接線角 `inAng` に対し、次の進出エッジの出発端接線角 `outAng` は **正反対の 16 方位**（`N↔S`, `E↔W`, `NE↔SW`, `NW↔SE`, `NNE↔SSW`, `NNW↔SSE`, `NEE↔SWW`, `SEE↔NWW`）である必要があります。鋭角折り返しは不可です。
3. **折り返しレール (`flags.canTurnBack === true`)**: MTR 4 の実際の仕様に従い、`canTurnBack` が立っているレール上では **同一レール上を逆向きに折り返す遷移**（同一エッジ・逆方向・同一接線角）のみ許可されます。
4. **番線での折り返し**: 始点番線からの発車（ホップ境界）では、その番線レールが走行許可しているどちらの方向にも発車できます（終端駅での折り返し運転に対応）。
5. **立体交差・並走複線**: ノード ID は完全一致の `(x, y, z)` 整数座標のみで結ばれるため、高さ `y` が異なる立体交差や 1 ブロック隣の複線へ誤って渡ることはありません。

---

## 5. 事前計算済み経路 (`depot_precomputed`)・推定経路 (`estimated`)・未解決 (`unresolved`)・欠損番線

### 事前計算済み経路の採用条件
`depot_precomputed`（系統ホップ）および `siding_precomputed`（留置線出入庫）は、以下の全条件を満たした場合のみ採用されます：

1. **対象エンティティへの帰属**: 系統ホップはその系統を `routeIds` に含むデポ (`route.depotIds`) の `depot.path` のみを参照します（他デポの経路を流用しません）。
2. **属性の完全一致と欠損拒否**: 各セグメントに `startPosition` / `endPosition` / `startAngle` / `endAngle` / `shape` が揃っており、現行物理レールと両端 3D 座標・進行方向別走行可否 (`allowUV`/`allowVU`)・接線角・レール形状・`verticalRadius`・交通種別 (`mode`) が一致すること。必要属性が欠損しているセグメントは確定採用しません。
3. **一意一致**: 同一端点間に条件を満たす物理レールが複数存在する曖昧な場合は確定採用しません。
4. **連続性・折り返し整合**: 連続するセグメントの終点・始点 3D 座標が一致し、上記の 16 方位接線角連続性または `canTurnBack` 同一レール折り返し規則を満たすこと。
5. **始点・終点アンカー整合**: ホップの始点が対象出発番線の端点・接線角と整合し、終点が対象到着番線エッジと一致すること（留置線も同様に留置線端点・エッジと整合すること）。

### 推定経路 (`estimated`) と未解決経路 (`unresolved`)
- **`estimated`**: デポ未割当・`depot.path` が空・または上記検証に失敗（敷設変更・一方通行化・断線・属性不整合等）した場合、現行物理グラフ上の方向・接線角・折り返し制約付き最短距離探索（Dijkstra）で推定経路を求めます。
- **`unresolved`**: 番線が 0〜1 個の未完成系統、欠損番線を含むホップ（`unresolvedReason: "missing_platform"`）、または物理的に到達不能な番線間（`unresolvedReason: "no_valid_path"`）は `steps: []` として明示的に返します。
- **部分的に解決された系統 (`pathSource: "mixed"`)**: 一部ホップが `depot_precomputed`、他ホップが `estimated` や `unresolved` の場合は `mixed` となり、解決できたホップの経路情報はそのまま保持されます。

### 欠損番線と環状線の扱い
- 系統の `routePlatformData` が存在しない番線 ID を参照している場合でも、**配列から除去せず元の `index` と `platformId` を保持** し、`missing: true`, `stationId: null` として出力します。
- 欠損番線を始点または終点に含むホップは `source: "unresolved", unresolvedReason: "missing_platform", steps: []` となり、**欠損番線を跨いだ架空ホップ（例: `A → B(欠損) → C` を `A → C` に繋ぎ直す等）は生成しません**。
- 環状線 (`CLOCKWISE` / `ANTICLOCKWISE`) は、末尾番線が先頭番線と異なる場合のみ最終番線→先頭番線の周回ホップを補完します。先頭または末尾が欠損番線の場合もそのまま `unresolved` (`missing_platform`) として整合性を保ちます。

---

## 6. 利用関係と所有権の区別（会社別抽出ポリシー）

MTR 4 の保存データには **会社 ID や線路の所有権フィールドは存在しません**。そのため `network.json` および SDK は次の原則を徹底します：

- `edges[].usedByRouteIds` / `usedBySidingPullOutIds` / `usedBySidingPullInIds` が表すのは、**事前計算済み・推定走行経路に基づく利用関係** であり、実際の列車走行履歴や法的所有権（所有線路）ではありません。
- **営業系統・回送（非表示）系統・出入庫経路の 3 種類** の利用関係をすべて区別します。他社系統が通過する線路だけでなく、**他社や共用デポ・帰属不明の留置線が出入庫経路として利用する線路** も共用線路として識別されます。
- **共用デポ**（選択対象外の系統も `routeIds` に含むデポ）や `depotId: null` の帰属不明留置線を、根拠なく特定会社の専用設備として扱いません。
- **未使用線路・建設中線路・未割当線路** について、近接駅名や座標から会社帰属を推測して割り当てることは一切行いません。

---

## 7. API が保証する事項と保証しない事項

### 保証する事項
- ノード `n:{x},{y},{z}` の厳密な 3D 整数座標一致（立体交差・並走複線を近接結合しない）。
- `depot_precomputed` / `siding_precomputed` は、生成時点の物理レールに対する座標・接線角・形状・方向別走行可否・連続性・アンカー整合の検証を通過した経路のみであること。
- 欠損番線を黙って除去せず、欠損を跨いだ架空経路を生成しないこと。
- 入力ディレクトリ欠落や破損ファイル時に既存の正常な `network.json` を上書きせずエラー終了すること、および R2 同期前の参照整合性・異常減少検証を行うこと。

### 保証しない事項
- **曲線幾何 (`pts` / `length`) の完全一致**: `pts` は描画向けの離散サンプリング点列（小数第 1 位丸め）であり、`length` もその折れ線近似長です。MTR 4 内部の厳密な連続曲線長や車両当たり判定の完全再現は保証しません。
- **駅と番線・デポと留置線の関連付け**: MTR 4 保存データ上では番線・留置線から駅・デポへの明示的外部キーが存在しないため、`stationId`（駅バウンディングボックス包含、外れる場合は中心距離 120 ブロック以内の最近傍フォールバック）および `depotId`（デポバウンディングボックス +2 ブロック包含）は **座標に基づく推定関連付け** です。駅境界が重複・近接している場合は意図しない駅が紐づく可能性があります。
- **推定経路 (`estimated`) の運行実態一致**: グラフ上の最短弧長探索であり、待避線選択や運転上の番線使い分けを再現するとは限りません。
- **線路所有権・リアルタイム在線・閉塞信号**: 静的配線データであり、所有権判定・実運行履歴・信号閉塞シミュレーションは対象外です。

---

## 8. クライアント SDK での利用例 (`/sdk/v1/live.js`)

`/sdk/v1/live.js`（v1.2.1 以降）の `fetchNetwork()` と `extractCompanyNetwork()` を利用できます。

```html
<script type="module">
  import { fetchNetwork, extractCompanyNetwork } from '/sdk/v1/live.js';

  const network = await fetchNetwork();
  if (!network) throw new Error('network.json を取得できませんでした');

  // 例: 「進急」系統（回送・非表示系統および車庫出入庫線を含む）の利用グラフを抽出
  const shinkyu = extractCompanyNetwork(network, {
    routeMatch: (r) => r.name.includes('進急'),
    depotMatch: (d) => d.name.includes('進急'),
    includeHidden: true,
    includeSidingPaths: true,
  });

  console.log('営業系統:', shinkyu.serviceRoutes.length);
  console.log('回送/非表示系統:', shinkyu.hiddenRoutes.length);
  console.log('共用デポ:', shinkyu.sharedDepotIds.length);
  console.log('営業系統利用エッジ:', shinkyu.serviceRouteEdgeIds.length);
  console.log('回送系統利用エッジ:', shinkyu.hiddenRouteEdgeIds.length);
  console.log('出入庫利用エッジ:', shinkyu.sidingPathEdgeIds.length);
  console.log('自社系統/専用留置線のみ利用中のエッジ（所有ではない）:', shinkyu.exclusiveUsedEdgeIds.length);
  console.log('他系統・他社/共用留置線との共用エッジ:', shinkyu.sharedEdges);
</script>
```

> 会社サイトの業務マスタ（正式な路線帰属・自社所有区間・運賃・計画ダイヤ等）が必要な場合は、`extractCompanyNetwork()` で得た永続 ID（`route.id` / `platform.id` / `edge.id`）をキーにして、各社サイト側のリポジトリで明示的にマスタ定義してください。
