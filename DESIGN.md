# Street View サイクリング（プロトタイプ版 設計書）

ケイデンスセンサーから取得した速度を使って、あらかじめ決めた経路の Google Street View
を前進するサイクリングアプリのプロトタイプ設計。前進のみ・固定経路。

## 実現方式

リアルタイムに Google Maps JavaScript API の Street View を呼び出す方式を採用する。
速度に応じて経路上を進み、対応するパノラマを次々と表示する。

## 全体構成

既存の速度配信（`server.js` の WebSocket）をそのまま流用し、ブラウザ側に Street View 表示と
前進ロジックを追加する。

```
[センサー] ─BLE→ [server.js: noble] ─WebSocket(rpm)→ [ブラウザ: ride.html]
                  静的ファイル配信 ─HTTP→            Google Maps JS API
                                                      (Street View / Directions)
```

- **server.js**: 複数ファイルを配信できるよう小改修する。BLE・WebSocket 部分は無改修。
- **ride.html**: WebSocket で rpm を受信 → 速度に換算 → 距離を積分 → 経路上を前進 →
  最寄りパノラマを表示する。

## ファイル構成

静的配信は `public/` ディレクトリ以下のみを対象とする。`.env` や `server.js` など
ルートのファイルは配信されない。

| ファイル | 役割 | Git |
|---|---|---|
| server.js | 静的配信・キー注入・BLE・WebSocket | 追跡 |
| public/index.html | 現状のセンサー確認用ページ（残す） | 追跡 |
| public/ride.html | Street View サイクリング本体（新規） | 追跡 |
| public/*.kml / public/*.kmz | 経路ファイル（ブラウザが fetch） | 追跡 |
| .env.example | API キーのテンプレート | 追跡 |
| .env | 実際の API キー（`MAPS_API_KEY`） | 除外 |

プロトタイプでは JSZip などのライブラリは CDN から読み込む（ローカル配信を前提とするため
外部 CDN が利用できる）。経路ファイル（KML/KMZ）はコミットしてよい。

### API キーの受け渡し

Maps JS API はブラウザで動くため、キーは最終的にクライアントへ渡す必要がある。

- `.env` の `MAPS_API_KEY` を `server.js` が起動時に読み込む（Node 標準の
  `process.loadEnvFile()`、追加ライブラリ不要）。
- `server.js` が `/config.js` を動的生成し、`window.MAPS_API_KEY` としてブラウザへ渡す。
- ドットファイル（`.env` 等）は HTTP 配信しないようブロックする。
- キーがブラウザに露出するのは仕様上避けられないため、実際の防御は
  **HTTP リファラー制限**と **Quota 上限**で行う。`.env` 方式の利点はキーがリポジトリに
  入らずサーバー側で一元管理できること。

## 経路ソースの抽象化

DirectionsService も KML/KMZ も、最終的に得たいものは同じ「緯度経度の配列（path）」。
共通インターフェースにしてローダーだけ差し替える。

```
経路ソース ─→ path: [{lat, lng}, ...] ─→ 累積距離・補間・前進ロジック（共通）
   ├ DirectionsLoader : 始点/終点 → route(overview_path)
   └ KmlLoader        : KML/KMZ ファイル → LineString の座標を抽出
```

プロトタイプでは経路定義は ride.html にベタ書きする。将来は複数ルートからの選択も検討するが、
その際に置き場所（設定ファイル化など）を改めて考える。

```js
// 例1: Directions で自動生成
const RIDE_ROUTE = {
  type: 'directions',
  origin: { lat: 35.6812, lng: 139.7671 },
  destination: { lat: 35.6852, lng: 139.7528 },
  travelMode: 'DRIVING',
};

// 例2: Google マイマップで作った経路の KML / KMZ
const RIDE_ROUTE = {
  type: 'kml',
  file: 'route.kmz',
};
```

## KML / KMZ ローダー

- **.kml**: `fetch` してテキストを `DOMParser` で解析。`<LineString>` の `<coordinates>` を抽出する。
- **.kmz**: `fetch` して arraybuffer を JSZip で展開 → 中の `.kml` を取り出して同じ解析へ。
  JSZip はプロトタイプでは CDN から読み込む。

### 解析のポイント

- **座標順の罠**: KML は `経度,緯度,標高` の順（lat,lng ではない）。変換時に注意する。
- **複数セグメント**: `<LineString>` が複数ある場合はドキュメント順に連結して 1 本の経路にする。
- **手描き線の注意**: 道路を無視した直線は Street View の無い場所を通ることがある。
  マイマップの「ルート（道路追従）」機能で作るのが安全。

## 前進ロジック（ride.html）

1. **経路の取得**: 経路ソースから `path`（緯度経度の配列）を得る。Directions の走行モードは
   Street View カバレッジが安定する DRIVING を既定とする（自転車道はパノラマ欠損が多い）。
2. **累積距離テーブル**: 経路の各頂点間距離を `geometry.spherical.computeDistanceBetween` で積算。
3. **速度の積分**: WebSocket の rpm → `speed = rpm × KMH_PER_RPM` → 毎フレーム
   `距離 += speed × dt` で累積走行距離を更新。停止（rpm 0）で前進停止。
4. **位置とカメラ向き**: 累積距離に対応する経路上の点を線形補間、進行方位（heading）を
   `computeHeading` で算出。
5. **パノラマ更新**: 前回更新から `UPDATE_INTERVAL_M` 進むごとに `StreetViewService.getPanorama`
   （無料）で最寄りパノラマを取得 → `setPano`（課金対象）+ `setPov(heading)`。
6. **パノラマ欠損**: 最寄り探索で拾えなければその位置はスキップして前進を継続する。
7. **ゴール**: 累積走行距離が総距離に達したら停止する。

## テストモード

ペダルを漕がずにキー操作で仮の速度を与え、Street View 部分だけを検証できるようにする。

## 主要パラメータ（可変）

| パラメータ | 既定値 | 備考 |
|---|---|---|
| `UPDATE_INTERVAL_M` | 10m | パノラマ更新間隔。コストに直結。後で調整 |
| `KMH_PER_RPM` | 0.275 | 既存の速度換算係数を流用 |
| 走行モード | DRIVING | カバレッジ優先 |
| getPanorama radius | 50m | 欠損時に最寄りを拾う探索半径 |

## 画面（ride.html）

- Street View を全画面表示（操作 UI は無効化、前進のみ）。
- 左上オーバーレイ: 速度 / ケイデンス / 走行距離 / 進捗率。
- 右下ミニマップ: 経路ポリライン + 現在地マーカー（Dynamic Maps、セッション 1 ロード）。

## コスト（Google Maps Platform、2025年3月〜の新体系）

| サービス | 用途 | カテゴリ | 無料枠/月 | 超過単価 |
|---|---|---|---|---|
| Dynamic Street View | パノラマ表示（主コスト） | Pro | 5,000 回 | $14 / 1000 回 |
| Street View Metadata | 最寄りパノラマ検索 | Essentials | 無制限（無料） | $0 |
| Dynamic Maps | ミニマップ | Essentials | 10,000 回 | $7 / 1000 回 |

- パノラマの「表示・切り替え」1 回ごとに Dynamic Street View が 1 課金。
- パノラマ間隔は約 10m。10m 更新なら約 100 回/km、無料枠 5,000 回で **約 50 km/月**。
- `UPDATE_INTERVAL_M` を大きくすると走行可能距離が伸びる（20m で約 100 km/月）。
- 経路の欠損チェック等に使う Metadata 検索は無料。課金されるのは実際の表示時のみ。

### コスト管理

1. 課金アカウント（クレジットカード）の登録が必須。
2. API の割り当て上限（Quota）を日次でハードキャップして青天井の請求を防ぐ。
3. 予算アラートを設定する。
4. API キーに HTTP リファラー制限を掛ける。

## プロトタイプでの割り切り

- パノラマ欠損区間は一旦スキップのみ（代替経路などは考えない）。
- KMZ 展開はブラウザ側（JSZip）で行う。サーバー側展開は将来の選択肢として残す。
- 更新間隔は滑らかさ優先で 10m 固定スタート（後で調整）。
