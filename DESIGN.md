# Street View サイクリング 設計書

BLE ケイデンスセンサー（Magene S014）の回転数を速度に換算し、あらかじめ決めた経路の
Google Street View を自動前進する自宅エアロバイク用アプリ。前進のみ・固定経路。

## 実現方式

Maps JavaScript API の Street View パノラマ表示は**使わない**。
**Map Tiles API（Street View Tiles）のタイル画像を three.js の天球（内側反転させた球）に
自前で貼り付けて描画する**方式を採用する。

- Street View 系 API（panoIds / metadata / tiles）と経路系 API（Routes API）は
  すべて `server.js` がプロキシし、**API キーをサーバー側に隠蔽**する。
- Maps JavaScript API は**ミニマップ表示のみ**に使う（このためだけにキーを
  `/config.js` 経由でブラウザへ渡す）。
- ビルドレス方針: three.js は CDN（unpkg）から ES Modules で import し、
  各 HTML は単一ファイルで完結させる。

## 全体構成

```
[センサー] ─BLE(CSC)→ [server.js: noble] ─WebSocket {type:'cadence', rpm}→ [ブラウザ: ride3d.html]
                        │                                                    │ three.js 天球描画
                        ├─ 静的配信 (public/ のみ)                           │ 前進ロジック
                        ├─ /sv/*   → Map Tiles API (Street View) プロキシ ←──┤
                        ├─ /route  → Routes API プロキシ                 ←──┤
                        ├─ /gpx    → 外部 GPX の CORS 回避中継           ←──┤
                        └─ /config.js → ミニマップ用キー配布             ←──┘
```

## ファイル構成

静的配信は `public/` 以下のみ。`path.normalize` で `public/` 外へのパス参照を遮断し、
`.env` や `server.js` は配信されない。

| ファイル | 役割 | Git |
|---|---|---|
| server.js | 静的配信・API プロキシ・BLE・WebSocket（単一ファイルバックエンド） | 追跡 |
| public/ride3d.html | 本体。天球描画＋前進ロジック＋ミニマップ | 追跡 |
| public/pano.html | 描画部分の単体検証用プロトタイプ（1 パノラマの表示・画質切替） | 追跡 |
| public/index.html | センサー確認用ページ | 追跡 |
| public/courses/ | ローカル専用の経路ファイル置き場（GPX/KML） | 除外（gitignore 済み・コミットしない） |
| .env.example | API キーのテンプレート | 追跡 |
| .env | 実際の API キー（`MAPS_API_KEY`） | 除外 |

`.env` は Node 標準の `process.loadEnvFile()` で読む（**Node 20.12 以上**が必要）。

## server.js のエンドポイント

### Street View プロキシ（`/sv/*`）

Map Tiles API の `createSession`（`mapType: 'streetview'`）で**セッショントークン**を
発行・キャッシュし（失敗時は破棄して再取得）、以下を中継する。

| エンドポイント | 中継先 | 用途 |
|---|---|---|
| `/sv/panoid?lat=&lng=&radius=` | streetview/panoIds | 座標から最寄りパノラマ ID を検索 |
| `/sv/metadata?panoId=` | streetview/metadata | メタデータ（座標・heading・links・標高・copyright・date・タイル寸法） |
| `/sv/tile?panoId=&z=&x=&y=` | streetview/tiles | タイル画像（JPEG） |

### 経路取得（`/route`）

`/route?origin=<lat,lng>&destination=<lat,lng>&mode=<driving|bicycling|walking>` を受け、
**Routes API `v2:computeRoutes`** をプロキシする。FieldMask で
`routes.legs.steps.polyline.encodedPolyline` のみを要求し、**step 単位の encodedPolyline を
`decodePolyline`（自前実装）で展開・重複点を除去しながら連結**して、道なりの密な
`path: [{lat, lng}]` を返す。

### GPX 中継（`/gpx`）

`/gpx?url=<絶対URL>` で外部サイトの GPX を取得して返す（ブラウザの CORS 制限の回避）。
http/https 以外の URL（`file://` 等）は拒否する。

### キー配布（`/config.js`）

`window.MAPS_API_KEY` を定義する JS を動的生成する。**ミニマップ（Maps JavaScript API）
専用**であり、Street View・経路系のキーは露出しない。

## BLE / WebSocket（server.js）

- BLE 標準の CSC プロファイル（Service 0x1816 / Measurement 0x2A5B）を購読し、
  クランク回転の差分から**1 回転ごとの瞬間 rpm** を求めて即時
  `{type:'cadence', rpm}` をブロードキャストする（速度換算はクライアント側）。
- 停止判定: 通知は来ている（センサー生存）のに回転が `STOP_TIMEOUT_MS`（3000ms）進まなければ
  rpm 0 を配信。**通知自体が `KEEPALIVE_TIMEOUT_MS`（2000ms）以上途切れた場合は BLE の
  一時的な途切れとみなして停止判定を保留**し、直前値を保持する。
- `MAX_REV_DIFF`（100）超の差分はリセット/誤受信とみなし破棄。uint16 のロールオーバーは
  `& 0xffff` で吸収。切断時は自動再スキャン・再接続する。
- 接続状態は `{type:'status', text}` でも配信する。

## 経路指定（ride3d.html）

経路はクエリパラメータで指定する。最終的に得るものは共通の `path: [{lat, lng}]`。

- `?gpx=<URL|パス>` — GPX を読み込む（`trkpt` 優先、無ければ `rtept` / `wpt`）。
  **絶対 URL は `/gpx?url=` 経由**で取得（CORS 回避）、相対パスは静的配信から直接取得。
- `?kml=<URL|パス>` — KML を読み込む（`coordinates` をドキュメント順に連結。
  座標順は `経度,緯度[,標高]` で GPX と逆順な点に注意）。
- 無指定時 — `ride3d.html` 冒頭にベタ書きの `RIDE_ROUTE`
  （`origin` / `destination` は `'lat,lng'` 形式の文字列、`mode: 'driving'`）を
  `/route` に渡して Routes API で解決する。走行モードは Street View カバレッジが安定する
  driving を既定とする。

**KMZ は現状未対応。今後対応予定**（ブラウザ側で JSZip により展開して KML を取り出す想定。
`server.js` の MIME 定義に `.kmz` は用意済み）。

## 前進ロジック（ride3d.html）

位置は 2 軸で管理する。

- `routePos` — **現在表示中パノラマ**の経路上の位置（パノラマ座標を `projectOntoRoute` で
  経路へ投影した距離。後戻りしない）。
- `ridden` — **ライダー**の累積走行距離。WebSocket の rpm → `speedKmh = rpm × KMH_PER_RPM`
  → 毎フレーム `ridden += speed × dt` で積分する。表示・ゴール判定・切替の基準。

### 次パノラマの決定（先読み）

1. `planNext` が現在パノラマから `findNext` で次の描画対象を決め、到着時に向くべき方位
   （さらにその先の対象への方位）とテクスチャまで**先読み**して `nextTarget` に保持する。
   `planId`（世代番号）で古い計画を破棄し、切替とプランの競合を防ぐ。
2. `findNext` はまず **links 追跡**（`walkAhead`）: メタデータの `links` から
   `chooseForwardLink` でルート方向に最も近いリンクを選んで辿り、累積距離が `STEP_M` に
   最も近いパノラマを返す（間引き）。
3. links で経路上を進めなければ**位置ベース探索**（`searchOnRoute`）: 経路上を `STEP_M`
   刻みで前方へプローブし、`/sv/panoid` で最寄りパノラマを探す。

### 経路追従の堅牢化

採用するパノラマは以下で絞り込む。

- **経路外排除**: 経路から `ROUTE_MAX_OFFSET_M`（10m）を超えて外れたパノラマは表示しない。
- **非公式排除**: `isOfficial()` — copyright が "Photo by: Google" のもののみ採用
  （ユーザー投稿フォトスフィアはタイル欠損・リンク無しで不安定なため）。
- **地下回避**: 直近標高（`originalElevationAboveEgm96`）から `ELEVATION_DROP_M`（10m）を
  超えて下がるパノラマ／リンクは地下とみなし除外。
- **前進限定**: ルート方向から `FORWARD_LIMIT_DEG`（120°）以内のリンクだけ前進候補にする。
  ルート方位は `LOOK_AHEAD_M`（20m）先を先読みして求める（`routeBearingAt`）。

### 切り替え

- 切り替えタイミングは STEP_M 固定ではなく、**`ridden` が次パノラマの経路最近点
  `nextTarget.routePos` に到達した時点**で確定する（`commitNext`）。
- 演出は**天球 2 枚のクロスフェード＋ドリー**: 1 歩の末尾 `CROSSFADE_FRAC`（0.2）区間で
  不透明度を重ね、`SWITCH_DOLLY`（20）分だけ現在の天球を後退・次の天球を前方から寄せる。
  正面方位のズレは天球の `rotation.y` で補正し、確定時に同時解除してスナップを消す。
- 先読み未完了の間は `ridden` を `routePos + STEP_M` までに制限する（マップの先走り防止）。

### カバレッジ欠損（グレー橋渡し）

- links が切れた後の位置ベース探索で、次パノラマまで `GAP_MIN_M`（60m）以上空いた場合は
  カバレッジ無しとみなし、天球を隠して**グレー一色（`GRAY_COLOR`）の背景で橋渡し**する。
  次パノラマの経路最近点に到達したらハードカットで復帰する（`resumeFromGap`）。
- 前方に経路上のパノラマがまったく無い場合は `grayToEnd` を立て、終端までグレーのまま前進する。
- 起点のパノラマが経路外／非公式の場合も表示せず、グレーで開始して最初の経路上の
  公式パノラマで復帰する。

### ゴール判定

- `ridden` が総距離に達したらゴール。
- 加えて、前方にパノラマが無く `routePos` が終端の `GOAL_EPS_M`（1m）以内なら
  終端とみなしてゴール確定する（それ以降は新しい切替を始めない）。

### 手動前進

スペースキーで現在地を次パノラマの経路最近点まで進めて確定させる（デバッグ用）。
先読み中に押された場合は `pendingManualStep` に予約し、`planNext` 完了時に自動実行する。

## パノラマ描画（フォービエイテッド）

視点はほぼ正面固定であることを利用し、タイル取得量を抑える。

- 前方 180°（`BASE_HALF_DEG`=90°）に低解像ベース（`BASE_ZOOM`=1）を敷き、
  視線中心 ±`CENTER_HALF_DEG`（20°）だけ高解像（`ZOOM`=3）を重ねてキャンバスに合成し、
  `CanvasTexture` として天球に貼る（`buildPanoramaTexture`）。後方・全球は描かない。
- `tileGridOf` がメタデータの画像寸法から各 zoom のタイル格子を求め、`windowTiles` が
  視野窓に**交差する**タイルだけを列挙する（横 360° 折り返し・半端タイル対応）。
- 距離・方位計算は自前実装（`distanceM`: ハーバサイン / `bearingDeg`。
  Maps JS API の geometry ライブラリは使わない）。

## 主要パラメータ（ride3d.html 冒頭に集約）

**タイル取得量＝ Google Maps API の課金に直結**するため、特に `ZOOM` / `STEP_M` /
`CENTER_HALF_DEG` などの変更は慎重に行うこと。

| パラメータ | 値 | 備考 |
|---|---|---|
| `ZOOM` | 3 | 中央の高解像タイルの zoom。**課金直結** |
| `BASE_ZOOM` | 1 | 前方に敷く低解像ベースの zoom |
| `CENTER_HALF_DEG` | 20 | 高解像にする中央領域の半角 |
| `BASE_HALF_DEG` | 90 | ベースを敷く範囲の半角（前方 180°） |
| `STEP_M` | 20 | 描画するパノラマの間隔。**課金直結** |
| `LOOK_AHEAD_M` | 20 | ルート進行方向の先読み距離 |
| `ELEVATION_DROP_M` | 10 | これ以上低いパノラマ/リンクは地下とみなし除外 |
| `FORWARD_LIMIT_DEG` | 120 | ルート方向からこの角度以内のリンクだけ前進候補 |
| `KMH_PER_RPM` | 0.275 | rpm → km/h の換算係数 |
| `CROSSFADE_FRAC` | 0.2 | 1 歩の末尾この割合でクロスフェード |
| `SWITCH_DOLLY` | 20 | クロスフェード中のドリー量 |
| `GOAL_EPS_M` | 1 | 終端判定の許容距離 |
| `ROUTE_MAX_OFFSET_M` | 10 | 経路からの最大オフセット（超えたら不採用） |
| `GAP_MIN_M` | 60 | この距離以上の欠損はグレーで橋渡し |
| `MINIMAP_ZOOM` | 17 | ミニマップの初期ズーム |
| `MINIMAP_ZOOM_MIN` / `MAX` | 3 / 21 | ホイールズームの範囲 |
| `MINIMAP_ZOOM_SENSITIVITY` | 0.01 | スクロール量あたりのズーム変化 |
| `MINIMAP_UPDATE_MS` | 120 | ミニマップ更新の間引き間隔 |

## 画面（ride3d.html）

- **全画面**: three.js の天球描画（canvas）。
- **左上オーバーレイ**: 速度・ケイデンス・走行時間・走行距離/総距離・進捗率・歩数・
  方位補正/進行方位/画像方位・ステータス（走行中/ゴール/カバレッジ無し等）・操作ヒント。
- **右上ミニマップ**: Maps JavaScript API（Advanced Marker 使用、Map ID 必須）。
  経路ポリライン・スタート（緑）/ゴール（赤）のドット・現在地の進行方向矢印を表示し、
  現在地を中心に追従する（`MINIMAP_UPDATE_MS` で間引き）。ホイールズームは自前実装で、
  **現在地を中心に保ったまま `moveCamera` で即時反映**する（ネイティブ操作は無効化）。
- **右下 attribution**: メタデータの著作権表記・撮影年月。

### 操作

| 操作 | 動作 |
|---|---|
| ペダル（センサー） | 速度に応じて自動前進 |
| スペース | 手動 1 歩前進（デバッグ用） |
| ← / → | 方位補正（`headingOffset` を ±5°） |
| ドラッグ | 視点の見回し |

## コストの考え方

課金は Map Tiles API（Street View: セッショントークン＋タイル取得）と
ミニマップの Maps JavaScript API に発生する。**タイル取得量＝課金に直結**するため、
詳細な試算よりも以下の方針で管理する。

- 1 パノラマあたりの取得タイル数を抑える設計（フォービエイテッド描画・前方のみ・
  `STEP_M` による間引き）を崩さない。`ZOOM` / `STEP_M` / `CENTER_HALF_DEG` 等の
  定数変更は取得量への影響を見積もってから行う。
- API の割り当て上限（Quota）の日次ハードキャップと予算アラートで青天井の請求を防ぐ。
- API キーにはリファラー制限等を掛ける（プロキシ構成によりキー自体はサーバー側に閉じるが、
  `/config.js` で配るミニマップ用の露出があるため）。

## テスト・動作確認

テスト・リント・CI は存在しない。動作確認には BLE 実機と API キーが必要なため
**ユーザーが行う**（Claude はコード変更までを担当）。デバッグにはスペースキーの
手動前進を使う（仮の速度を与えるテストモードは無い）。

## 今後の予定

- **KMZ 対応**: `?kmz=` または `?kml=` での KMZ 読み込み。ブラウザ側で JSZip（CDN）により
  展開し、中の KML を既存の `parseKml` に渡す。サーバー側展開も選択肢として残す。
- 複数ルートからの選択 UI（現状は `RIDE_ROUTE` ベタ書き＋クエリパラメータ）。
