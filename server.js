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

// 回転イベントがこの時間途切れたら停止とみなす (約20rpm相当)
const STOP_TIMEOUT_MS = 3000;

// --- HTTP: 静的ファイルと設定を配信 ---
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.kml': 'application/vnd.google-earth.kml+xml; charset=utf-8',
  '.kmz': 'application/vnd.google-earth.kmz',
};

// 配信対象は public/ 以下のみ。.env などルートのファイルは配信されない
const PUBLIC_DIR = path.join(__dirname, 'public');

const server = http.createServer((req, res) => {
  const urlPath = req.url === '/' ? '/index.html' : req.url.split('?')[0];

  // /config.js は .env のキーをブラウザへ渡すため動的に生成する
  if (urlPath === '/config.js') {
    const key = process.env.MAPS_API_KEY || '';
    res.writeHead(200, { 'Content-Type': MIME_TYPES['.js'] });
    res.end(`window.MAPS_API_KEY = ${JSON.stringify(key)};\n`);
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
let prevCrank = null;
let lastEventTimestamp = 0;

function onMeasurement(data) {
  const flags = data.readUInt8(0);
  const hasWheelData = flags & 0x01;
  const hasCrankData = flags & 0x02;
  if (!hasCrankData) return;

  const offset = hasWheelData ? 7 : 1;
  const revolutions = data.readUInt16LE(offset);
  const eventTime = data.readUInt16LE(offset + 2);
  updateCadence(revolutions, eventTime);
}

function updateCadence(revolutions, eventTime) {
  if (prevCrank !== null) {
    // 値は uint16 でロールオーバーするため差分も uint16 に丸める
    const revDiff = (revolutions - prevCrank.revolutions) & 0xffff;
    const timeDiff = (eventTime - prevCrank.eventTime) & 0xffff;
    if (revDiff > 0 && timeDiff > 0) {
      const rpm = (revDiff * 1024 * 60) / timeDiff;
      broadcast({ type: 'cadence', rpm });
      lastEventTimestamp = Date.now();
    }
  }
  prevCrank = { revolutions, eventTime };
}

// 回転が止まると同じ値の通知が続くだけなので、途切れを検出して 0 を送る
setInterval(() => {
  if (lastEventTimestamp && Date.now() - lastEventTimestamp > STOP_TIMEOUT_MS) {
    broadcast({ type: 'cadence', rpm: 0 });
    lastEventTimestamp = 0;
  }
}, 1000);
