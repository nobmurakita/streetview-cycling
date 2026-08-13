const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
const noble = require('@abandonware/noble');

// .env から MAPS_API_KEY などを読み込む (Node 標準機能、追加ライブラリ不要)
try {
  process.loadEnvFile();
} catch {
  console.warn('.env が見つかりません (.env.example を参考に作成してください)');
}

const PORT = 3000;

// Magene S014 は BLE 標準の Cycling Speed and Cadence (CSC) プロファイルを使用する
// CSC Service: 0x1816 / CSC Measurement Characteristic: 0x2A5B (Notify)
const CSC_SERVICE = '1816';
const CSC_MEASUREMENT = '2a5b';

// 回転が実時間でこの時間途切れたら停止（0）とみなす
const STOP_TIMEOUT_MS = 3000;
// これより長く通知が途切れたら BLE の一時的な途切れとみなし、停止判定しない
const KEEPALIVE_TIMEOUT_MS = 2000;
// 1通知あたりの回転数差分の上限。これを超える差分はリセット/誤受信とみなす
const MAX_REV_DIFF = 100;

// --- HTTP: 静的ファイルと設定を配信 ---
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.kml': 'application/vnd.google-earth.kml+xml; charset=utf-8',
  '.kmz': 'application/vnd.google-earth.kmz',
  '.gpx': 'application/gpx+xml; charset=utf-8',
};

// 配信対象は public/ 以下のみ。.env などルートのファイルは配信されない
const PUBLIC_DIR = path.join(__dirname, 'public');

const server = http.createServer((req, res) => {
  const urlPath = req.url === '/' ? '/index.html' : req.url.split('?')[0];

  // Street View タイル/メタデータのプロキシ（API キーをサーバー側に隠す）
  if (urlPath.startsWith('/sv/')) {
    handleStreetView(urlPath, req, res);
    return;
  }

  // 経路取得（Directions REST をプロキシ）
  if (urlPath === '/route') {
    handleRoute(req, res);
    return;
  }

  // 外部サイトの GPX を取得（ブラウザの CORS 制限を回避するためサーバー経由で中継）
  if (urlPath === '/gpx') {
    handleGpx(req, res);
    return;
  }

  // Maps JavaScript API 用にキーをブラウザへ渡す（ミニマップ表示に必要）
  if (urlPath === '/config.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
    res.end(`window.MAPS_API_KEY = ${JSON.stringify(process.env.MAPS_API_KEY || '')};`);
    return;
  }

  const filePath = path.join(PUBLIC_DIR, path.normalize(urlPath));
  // public/ の外へのアクセスを防ぐ
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  fs.readFile(filePath, (error, data) => {
    if (error) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME_TYPES[path.extname(filePath)] || 'application/octet-stream' });
    res.end(data);
  });
});

// --- Map Tiles API (Street View) のプロキシ ---
const TILES_BASE = 'https://tile.googleapis.com/v1';
let sessionPromise = null;

// セッショントークンを発行してキャッシュする（有効期限が切れたら破棄して再取得）
function getStreetViewSession() {
  if (!sessionPromise) {
    sessionPromise = fetch(`${TILES_BASE}/createSession?key=${process.env.MAPS_API_KEY}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mapType: 'streetview', language: 'ja-JP', region: 'JP' }),
    })
      .then((response) => response.json())
      .then((data) => {
        if (!data.session) throw new Error(`セッション作成に失敗: ${JSON.stringify(data)}`);
        return data.session;
      })
      .catch((error) => {
        sessionPromise = null;
        throw error;
      });
  }
  return sessionPromise;
}

async function handleStreetView(urlPath, req, res) {
  try {
    const params = new URL(req.url, 'http://localhost').searchParams;
    const session = await getStreetViewSession();
    const key = process.env.MAPS_API_KEY;

    if (urlPath === '/sv/panoid') {
      const lat = Number(params.get('lat'));
      const lng = Number(params.get('lng'));
      const radius = Number(params.get('radius')) || 50;
      const response = await fetch(`${TILES_BASE}/streetview/panoIds?session=${session}&key=${key}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ locations: [{ lat, lng }], radius }),
      });
      sendJson(res, await response.json());
      return;
    }

    if (urlPath === '/sv/metadata') {
      const panoId = encodeURIComponent(params.get('panoId'));
      const response = await fetch(`${TILES_BASE}/streetview/metadata?session=${session}&key=${key}&panoId=${panoId}`);
      sendJson(res, await response.json());
      return;
    }

    if (urlPath === '/sv/tile') {
      const panoId = encodeURIComponent(params.get('panoId'));
      const { z, x, y } = { z: params.get('z'), x: params.get('x'), y: params.get('y') };
      const response = await fetch(`${TILES_BASE}/streetview/tiles/${z}/${x}/${y}?session=${session}&key=${key}&panoId=${panoId}`);
      if (!response.ok) {
        res.writeHead(response.status);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': response.headers.get('content-type') || 'image/jpeg' });
      res.end(Buffer.from(await response.arrayBuffer()));
      return;
    }

    res.writeHead(404);
    res.end('Not Found');
  } catch (error) {
    res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: String(error) }));
  }
}

function sendJson(res, data) {
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

// --- 経路取得（Routes API: computeRoutes）---
const TRAVEL_MODES = { driving: 'DRIVE', bicycling: 'BICYCLE', walking: 'WALK' };

async function handleRoute(req, res) {
  try {
    const params = new URL(req.url, 'http://localhost').searchParams;
    const [originLat, originLng] = params.get('origin').split(',').map(Number);
    const [destLat, destLng] = params.get('destination').split(',').map(Number);
    const travelMode = TRAVEL_MODES[params.get('mode')] || 'DRIVE';

    const response = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': process.env.MAPS_API_KEY,
        // ステップごとのポリラインだけを返してもらう（道なりの密な経路にするため）
        'X-Goog-FieldMask': 'routes.legs.steps.polyline.encodedPolyline',
      },
      body: JSON.stringify({
        origin: { location: { latLng: { latitude: originLat, longitude: originLng } } },
        destination: { location: { latLng: { latitude: destLat, longitude: destLng } } },
        travelMode,
        polylineEncoding: 'ENCODED_POLYLINE',
      }),
    });
    const data = await response.json();
    if (!data.routes || !data.routes[0]) {
      sendJson(res, { status: 'ZERO_RESULTS', path: [], detail: data.error });
      return;
    }
    // 各ステップのポリラインを連結して道なりの密な経路にする
    const path = [];
    for (const leg of data.routes[0].legs) {
      for (const step of leg.steps) {
        for (const point of decodePolyline(step.polyline.encodedPolyline)) {
          const last = path[path.length - 1];
          if (!last || last.lat !== point.lat || last.lng !== point.lng) path.push(point);
        }
      }
    }
    sendJson(res, { status: 'OK', path });
  } catch (error) {
    res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: String(error) }));
  }
}

// --- GPX 中継（外部サイトの GPX を CORS 制限なしに取得する）---
async function handleGpx(req, res) {
  try {
    const target = new URL(req.url, 'http://localhost').searchParams.get('url');
    // http/https のみ許可（file:// などのローカル参照を防ぐ）
    if (!target || !/^https?:\/\//i.test(target)) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('url パラメータ（http/https）が必要です');
      return;
    }
    const response = await fetch(target);
    if (!response.ok) {
      res.writeHead(response.status);
      res.end();
      return;
    }
    const text = await response.text();
    res.writeHead(200, { 'Content-Type': 'application/gpx+xml; charset=utf-8' });
    res.end(text);
  } catch (error) {
    res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: String(error) }));
  }
}

// Google のエンコード済みポリラインを [{lat, lng}] に展開する
function decodePolyline(encoded) {
  const points = [];
  let index = 0;
  let lat = 0;
  let lng = 0;
  while (index < encoded.length) {
    let result = 0;
    let shift = 0;
    let byte;
    do {
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);
    lat += result & 1 ? ~(result >> 1) : result >> 1;

    result = 0;
    shift = 0;
    do {
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);
    lng += result & 1 ? ~(result >> 1) : result >> 1;

    points.push({ lat: lat / 1e5, lng: lng / 1e5 });
  }
  return points;
}

// --- WebSocket: ブラウザへ rpm と状態を配信 ---
const wss = new WebSocketServer({ server });

function broadcast(message) {
  const json = JSON.stringify(message);
  for (const client of wss.clients) {
    if (client.readyState === client.OPEN) {
      client.send(json);
    }
  }
}

function reportStatus(text) {
  console.log(text);
  broadcast({ type: 'status', text });
}

server.listen(PORT, () => {
  console.log(`http://localhost:${PORT} を開いてください`);
});

// --- BLE: センサーに自動接続する ---
noble.on('stateChange', (state) => {
  if (state === 'poweredOn') {
    startScanning();
  } else {
    noble.stopScanning();
  }
});

async function startScanning() {
  reportStatus('センサーを探しています…');
  // CSC サービスをアドバタイズしているデバイスだけを対象にする
  await noble.startScanningAsync([CSC_SERVICE], false);
}

noble.on('discover', async (peripheral) => {
  await noble.stopScanningAsync();
  const name = peripheral.advertisement.localName || peripheral.id;
  reportStatus(`接続中: ${name}`);
  try {
    await peripheral.connectAsync();
    const { characteristics } =
      await peripheral.discoverSomeServicesAndCharacteristicsAsync([CSC_SERVICE], [CSC_MEASUREMENT]);
    const measurement = characteristics[0];
    measurement.on('data', onMeasurement);
    await measurement.subscribeAsync();
    reportStatus(`接続済み: ${name}`);

    peripheral.once('disconnect', () => {
      prevCrank = null;
      lastRotationTime = 0;
      lastNotifyTime = 0;
      notifyGapLogged = false;
      reportStatus('切断されました。再接続します…');
      startScanning();
    });
  } catch (error) {
    reportStatus(`接続エラー: ${error.message}。再接続します…`);
    startScanning();
  }
});

// --- CSC Measurement を rpm に変換して配信する ---
// フォーマット (Bluetooth SIG 仕様):
//   flags: uint8 (bit0: 車輪回転データあり, bit1: クランク回転データあり)
//   [車輪] 累積回転数: uint32, 最終イベント時刻: uint16 (1/1024秒単位)
//   [クランク] 累積回転数: uint16, 最終イベント時刻: uint16 (1/1024秒単位)
let prevCrank = null;       // { rev, eventTime }（生の uint16）
let lastRotationTime = 0;   // 最後に回転が進んだ実時刻（停止判定用）
let lastNotifyTime = 0;     // 最後に通知を受けた実時刻（キープアライブ判定用）
let notifyGapLogged = false; // 通知途切れ（BLE ギャップ）をログ済みか

// ログ用の時刻文字列（HH:MM:SS.mmm）
function timeStr(ms) {
  const d = new Date(ms);
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

function onMeasurement(data) {
  const flags = data.readUInt8(0);
  const hasWheelData = flags & 0x01;
  const hasCrankData = flags & 0x02;
  if (!hasCrankData) return;

  const offset = hasWheelData ? 7 : 1;
  updateCadence(data.readUInt16LE(offset), data.readUInt16LE(offset + 2));
}

// 回転が進むたびに、その1回転の dt から瞬間 rpm を求めて即配信する
function updateCadence(revolutions, eventTime) {
  const now = Date.now();
  lastNotifyTime = now; // 通知が来た＝センサーと BLE が生存（dRev=0 も含む）
  if (notifyGapLogged) {
    console.log(`[${timeStr(now)}][keepalive] 通知復帰`);
    notifyGapLogged = false;
  }
  if (prevCrank !== null) {
    // uint16 のロールオーバーは差分を & 0xffff で丸めれば正しく求まる
    const revDiff = (revolutions - prevCrank.rev) & 0xffff;
    const timeDiff = (eventTime - prevCrank.eventTime) & 0xffff;
    if (revDiff > 0) {
      console.log(`[${timeStr(now)}][sensor] rev=${revolutions} ev=${eventTime} dRev=${revDiff} dt=${timeDiff}`);
    }
    if (revDiff > 0 && revDiff <= MAX_REV_DIFF && timeDiff > 0) {
      const rpm = (revDiff * 1024 * 60) / timeDiff;
      lastRotationTime = now;
      console.log(`[${timeStr(now)}][rpm] ${rpm.toFixed(1)} (dRev=${revDiff} dt=${timeDiff})`);
      broadcast({ type: 'cadence', rpm });
    }
  }
  prevCrank = { rev: revolutions, eventTime };
}

// 通知は来ている（センサー生存）のに回転が STOP_TIMEOUT 無ければ停止（0）にする。
// 通知そのものが途切れている（BLE の一時的な途切れ）場合は停止にせず直前値を保持する。
setInterval(() => {
  const now = Date.now();
  // 通知が途切れた（BLE ギャップ）＝キープアライブ喪失を検知
  if (lastNotifyTime && now - lastNotifyTime >= KEEPALIVE_TIMEOUT_MS && !notifyGapLogged) {
    console.log(`[${timeStr(now)}][keepalive] 通知途切れ（BLE ギャップ検知・停止判定を保留）`);
    notifyGapLogged = true;
  }
  if (lastRotationTime &&
      now - lastRotationTime > STOP_TIMEOUT_MS &&
      now - lastNotifyTime < KEEPALIVE_TIMEOUT_MS) {
    lastRotationTime = 0;
    console.log(`[${timeStr(now)}][rpm] 0.0 (停止)`);
    broadcast({ type: 'cadence', rpm: 0 });
  }
}, 200);
