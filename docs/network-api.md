# MTR 物理配線グラフ・番線・系統別走行経路 API (`/data/network.json`)

`GET /data/network.json` は、MTR 4 の保存データ（`stations` / `platforms` / `rails` / `sidings` / `depots` / `routes`）を **読み取り専用** で抽出し、**物理配線グラフ・番線・車庫・系統別走行経路** を損失なく公開する静的 JSON データセットです。

- **認証境界**: 既存の `/data/overlay.json`・`/api/live` と同一の `rail-map` 認証（Discord OAuth2 / パスワード等）配下で配信されます。
- **キャッシュ**: `Cache-Control: private, max-age=60`（ETag / 304 対応）
- **既存 API との互換性**: `/data/overlay.json` や `/api/live` への破壊的変更はありません（純粋な追加エンドポイント）。
- **推奨用途**: 会社サイトや外部ツールでの路線図・駅構内配線図・番線案内・車両基地/回送経路の可視化・共用区間の分析など。
- **非対象（明示的なスコープ外）**: 運賃表・計画ダイヤ・業務マスタの自動生成、MTR 閉塞信号・連動装置の完全シミュレーション。

---

## 1. トップレベル構造 (`schemaVersion: 1`)

```json
{
  "schemaVersion": 1,
  "generatedAt": "2026-12-15T13:12:59Z",
  "dimension": "minecraft:overworld",
  "coordSystem": {
    "system": "minecraft_block_world",
    "x": "+east",
    "y": "+up",
    "z": "+south",
    "nodeKey": "n:{x},{y},{z} (exact integer coordinates; never merged by proximity)"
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
    "routesUnresolved": 6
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
| `angU`, `angV` | `string` | `u` 端・`v` 端における MTR 4 の 16 方位接線角度（`"N"`, `"NE"`, `"ENE"` 等） |
| `shape` | `string` | `"QUADRATIC"` / `"TWO_RADII"` / `"CABLE"` 等 |
| `verticalRadius` | `number` | 縦曲線半径 |
| `length` | `number` | 曲線弧長（ブロック ≒ メートル） |
| `speedUV`, `speedVU` | `number` | `u→v` / `v→u` 方向の制限速度（km/h、`0` は通行不可） |
| `allowUV`, `allowVU` | `boolean` | `u→v` / `v→u` 方向の走行許可（`speed > 0`） |
| `mode` | `string` | `"TRAIN"` / `"CABLE_CAR"` / `"BOAT"` / `"AIRPLANE"` |
| `flags` | `object` | `{ isPlatform, isSiding, canTurnBack, canAccelerate, canHaveSignal, canConnectRemotely }` |
| `signalColors` | `number[]` | 設定されている信号色 ID 配列 |
| `styles` | `string[]` | レールスタイル ID 配列 |
| `platformId` | `string \| null` | 対応する番線 ID（番線レールの場合） |
| `sidingId` | `string \| null` | 対応する留置線 ID（留置線レールの場合） |
| `usedByRouteIds` | `string[]` | このエッジを走行経路に含む MTR 系統 ID 一覧（**利用実績のみ**） |
| `usedBySidingPullOutIds` | `string[]` | 出庫経路でこのエッジを通過する留置線 ID 一覧 |
| `usedBySidingPullInIds` | `string[]` | 入庫経路でこのエッジを通過する留置線 ID 一覧 |
| `pts` | `[number, number, number][]` | MTR 4 `RailMath` 準拠の 3D 曲線サンプリング点列 `[x, y, z]` |

### `stations[]`（駅）
- `{ id, overlayId, name, color, mode, bounds: { x1, x2, z1, z2 }, center: { x, y, z }, zones: [z1, z2, z3], platformIds }`

### `platforms[]`（番線 / プラットフォーム）
- `{ id, name, stationId, overlayStationId, mode, dwellMs, length, u, v, edgeId, routeIds }`
- 駅エリア外に置かれた番線（引上線・信号場等）では `stationId: null` となります。

### `sidings[]`（留置線 / 車庫線）
- `{ id, name, depotId, mode, length, maxVehicles, carCount, avgCarLen, accelMps2, decelMps2, u, v, edgeId, pullOut, pullIn }`
- `pullOut` / `pullIn`: `{ source: "siding_precomputed" | "unresolved" | "none", length, steps: [{ edgeId, dir: "uv" | "vu" }] }`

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
| `platforms[]` | `object[]` | `{ index, platformId, stationId, customDestination }`（停車・通過番線列） |
| `pathSource` | `string` | `"depot_precomputed"` / `"mixed"` / `"estimated"` / `"unresolved"` |
| `hops[]` | `object[]` | 連続する番線間ごとの走行経路 `{ fromPlatformIndex, toPlatformIndex, fromPlatformId, toPlatformId, source, length, steps: [{ edgeId, dir }] }` |
| `usedEdgeIds` | `string[]` | この系統の全ホップおよび停車番線で使用する物理エッジ ID の順序付きユニーク配列 |

---

## 4. 物理接続と走行可能方向の区別

配線グラフ上で「2 本のエッジが同じノード `n:{x},{y},{z}` を共有している」こと（**物理接続**）と、「列車がエッジ A からエッジ B へ進行できる」こと（**方向付き走行可能性**）は厳密に区別されます。

1. **一方通行・速度制限**: エッジの `u→v` は `allowUV`（`speedUV > 0`）、`v→u` は `allowVU`（`speedVU > 0`）のときのみ進行可能です。
2. **分岐器（ポイント）の接線角連続性**: ノードへ進入したエッジの到着端接線角 `inAng` に対し、次の進出エッジの出発端接線角 `outAng` は原則として **正反対の 16 方位**（例: `E` 進入 → `W` 進出、`NE` → `SW`）である必要があります。鋭角折り返しは不可です。
3. **折り返しレール (`flags.canTurnBack === true`)**: 進入エッジまたは進出エッジに `canTurnBack` が立っている場合のみ、同一方位への折り返し（スイッチバック・引上線折り返し）が許可されます。
4. **立体交差・並走複線**: ノード ID は完全一致の `(x, y, z)` 整数座標のみで結ばれるため、高さ `y` が異なる立体交差や 1 ブロック隣の複線へ誤って渡ることはありません。

---

## 5. 事前計算済み経路 (`depot_precomputed`) と推定経路 (`estimated`)・欠損時の扱い

各ホップ (`routes[].hops[].source`) は次の優先順位で解決されます：

1. **`depot_precomputed`**:
   その系統を参照しているデポ（`route.depotIds`）の MTR 4 事前計算済みパス（`depot.path`）から該当番線間区間を抽出し、**全セグメントが現在の物理レールと一致した場合** に採用されます。
2. **`estimated`**:
   デポ未割当・デポの `path` が空・またはパス生成後に物理レールが編集されて一部エッジが一致しなくなった場合、上記の方向・接線角・折り返しルールを厳守したグラフ探索（Dijkstra）で推定経路を求めます。
3. **`unresolved`**:
   番線が 0〜1 個しかない未完成系統、または物理的に到達不能な番線間（断線・一方通行逆走・分岐方向不整合等）は `steps: []`, `source: "unresolved"` として明示的に返します（無理に直線接続や欠損隠蔽を行いません）。
4. **系統全体の `pathSource`**:
   全ホップが `depot_precomputed` なら `"depot_precomputed"`、全ホップが `estimated` なら `"estimated"`、両者が混在すれば `"mixed"`（一部レール再敷設時など）、ホップ無しまたは全ホップ未解決なら `"unresolved"` です。
5. **環状線 (`CLOCKWISE` / `ANTICLOCKWISE`)**:
   `platforms` の末尾が先頭と同一番線で閉じている場合は重複ホップを作らず、閉じられていない場合のみ最終番線→先頭番線の周回ホップを自動補完します。

---

## 6. 利用線路と所有線路の区別（会社別抽出ポリシー）

MTR 4 のデータ構造には **会社 ID や線路の所有権フィールドは存在しません**。そのため `network.json` および SDK は次の原則を徹底します：

- `edges[].usedByRouteIds` / `usedBySidingPullOutIds` / `usedBySidingPullInIds` が表すのは **「どの系統・留置線がその線路を利用しているか（利用線路）」という事実のみ** であり、所有線路（法的帰属）ではありません。
- **共用区間**（複数会社の系統が同じエッジを通過する区間）は、通過する全系統 ID がそのまま `usedByRouteIds` に記録されます。
- **未使用線路・建設中線路・回送専用の未割当線路** について、近接駅名や座標から会社帰属を推測して割り当てることは一切行いません。

---

## 7. クライアント SDK での利用例 (`/sdk/v1/live.js`)

`/sdk/v1/live.js`（v1.2.0 以降）には `fetchNetwork()` と `extractCompanyNetwork()` が追加されています。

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
  console.log('利用エッジ総数:', shinkyu.usedEdgeIds.length);
  console.log('自社系統のみ利用中のエッジ（所有ではない）:', shinkyu.exclusiveUsedEdgeIds.length);
  console.log('他系統との共用エッジ:', shinkyu.sharedEdges);
</script>
```

> 会社サイトの業務マスタ（正式な路線帰属・自社所有区間・運賃・計画ダイヤ等）が必要な場合は、`extractCompanyNetwork()` で得た永続 ID（`route.id` / `platform.id` / `edge.id`）をキーにして、各社サイト側のリポジトリで明示的にマスタ定義してください。
