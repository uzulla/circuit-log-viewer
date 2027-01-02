#!/usr/bin/env node
// 動作確認用の合成ログ public/demo.csv.gz を作る(gzip で圧縮した CSV。富士スピードウェイを 3 周、約 7 分、25Hz)。
// 道筋(demo-course.json)は、実走の 3 周分の位置と標高を 5 m ごとに並べ直し、計測ラインの前後でつないでなめらかにした
// ひと続きの線で、周ごとにライン取りが違う。速度・時刻・G は含まない。
// 走りはここで作る: カーブの曲がり具合から出せる速度を決め、加速・減速の限界でつなぐ。ホームストレートで止まった状態から
// 走り出し、3 周してホームストレートで止まる。周ごとにグリップ(出せる横 G)を変えてあるので、ラップタイムが違う。
// カーブでは車体が内側を向き(スリップ)、後半の周ほど大きく滑る。
// ジャイロにはバイアスとノイズを足してある(車体の向きの推定が補正できるかを見るため)。
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const HZ = 25, G = 9.80665;
const course = JSON.parse(fs.readFileSync(path.join(__dirname, 'demo-course.json'), 'utf8'));
const { lat0, lon0 } = course, PT = course.points, M = PT.length - 1, DS = course.ds;
const LINE = course.line;          // 計測ライン(public/circuits.js の富士)を通る点の番号。4 回
const mPerDegLat = 111320, mPerDegLon = 111320 * Math.cos(lat0 * Math.PI / 180);
const GYRO_BIAS = 0.4;            // deg/s
const STILL = 5;                  // 秒。最初と最後の静止(G の基準に使われる)
const VMAX = 175 / 3.6;           // m/s
const GRIP = [0.9, 0.9, 1.0, 0.95, 0.8]; // 横 G の限界(G)。計測ラインの手前 / 1 周目 / 2 周目(最速)/ 3 周目 / 3 周を終えたあと
const SLIP = [2.5, 2.5, 4, 6.5, 3]; // スリップアングル(横 1G あたりの度)。同じ並び
const BRAKE = 0.9 * G;            // 減速の限界(m/s²)
const accel = (v) => 4.2 * Math.max(0.12, 1 - v / 58); // 加速の限界(m/s²)。速いほど伸びない
let seed = 7;
const noise = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32 * 2 - 1; };

// ---- 道筋: 進行方向(北から時計回り rad、巻き戻さない)、曲率(右カーブ +、1/m) ----
const hdg = [];
for (let i = 0; i <= M; i++) {
  const p = PT[Math.max(0, i - 1)], q = PT[Math.min(M, i + 1)];
  let h = Math.atan2(q[0] - p[0], q[1] - p[1]);
  if (i) h += 2 * Math.PI * Math.round((hdg[i - 1] - h) / (2 * Math.PI));
  hdg.push(h);
}
const clampAt = (a, i) => a[Math.max(0, Math.min(M, i))];
let kap = hdg.map((_, i) => (clampAt(hdg, i + 1) - clampAt(hdg, i - 1)) / (2 * DS));
for (let pass = 0; pass < 2; pass++) kap = kap.map((_, i) => { let s = 0; for (let k = -3; k <= 3; k++) s += clampAt(kap, i + k); return s / 7; });

// 道筋の上の位置 u(点の番号、小数)→ 位置・進行方向・曲率
function place(u) {
  const i = Math.min(M - 1, Math.floor(u)), j = i + 1, w = u - i;
  const mix = (a, b) => a + (b - a) * w;
  return { x: mix(PT[i][0], PT[j][0]), y: mix(PT[i][1], PT[j][1]), alt: mix(PT[i][2], PT[j][2]), course: mix(hdg[i], hdg[j]), kap: mix(kap[i], kap[j]) };
}

// ---- 速度: 点ごとの上限(横 G)を、前から加速の限界、後ろから減速の限界でつなぐ。両端は 0 ----
const lapOf = (k) => LINE.filter((i) => i <= k).length; // 計測ラインを通るたびに 1 つ進む(0 = 最初の通過の前)
const v = [];
for (let k = 0; k <= M; k++) v.push(Math.min(VMAX, Math.sqrt(GRIP[lapOf(k)] * G / Math.max(1e-6, Math.abs(kap[k])))));
v[0] = 0; v[M] = 0;
for (let k = 1; k <= M; k++) v[k] = Math.min(v[k], Math.sqrt(v[k - 1] ** 2 + 2 * accel(v[k - 1]) * DS));
for (let k = M - 1; k >= 0; k--) v[k] = Math.min(v[k], Math.sqrt(v[k + 1] ** 2 + 2 * BRAKE * DS));
// 点と点の間は加速度一定(v² が距離に比例して変わる)として、各点を通る時刻を出す
const acc = [], tAt = [0];
for (let k = 0; k < M; k++) {
  acc.push((v[k + 1] ** 2 - v[k] ** 2) / (2 * DS));
  tAt.push(tAt[k] + (Math.abs(acc[k]) > 1e-6 ? (v[k + 1] - v[k]) / acc[k] : DS / v[k]));
}
const DRIVE = tAt[M];
// 走り出してからの時刻 → 進んだ点の数(小数)と速度(m/s)
let kk = 0;
function posAt(t) {
  if (t <= 0) return { s: 0, v: 0 };
  if (t >= DRIVE) return { s: M, v: 0 };
  while (tAt[kk + 1] < t) kk++;
  const dt = t - tAt[kk];
  return { s: kk + (v[kk] * dt + acc[kk] * dt * dt / 2) / DS, v: v[kk] + acc[kk] * dt };
}

// ---- 1 行ずつ作る ----
const total = Math.ceil((STILL + DRIVE + STILL) * HZ);
const rows = [];
const start = Date.UTC(2026, 0, 1, 0, 0, 0);
const deg = (r) => r * 180 / Math.PI;
let prevV = 0, prevBody = 0;
for (let i = 0; i < total; i++) {
  const t = i / HZ;
  const { s: pos, v: spd } = posAt(t - STILL);
  const p = place(pos);
  const at = (spd - prevV) * HZ, an = spd * spd * p.kap; // 前後の加速、向心加速度(右向き +)
  // スリップ: 横 G に比例して車体がカーブの内側を向く(右カーブで右 = +)。周ごとに大きくする
  const slip = SLIP[lapOf(Math.floor(pos))] * an / G;
  const body = deg(p.course) + slip;
  // 加速度(世界: 東 / 北)を車の座標(x = 前, y = 左, z = 上)に直す。車体は進行方向から slip だけ右を向いている
  const fwdW = [Math.sin(p.course), Math.cos(p.course)], rightW = [Math.cos(p.course), -Math.sin(p.course)];
  const A = [fwdW[0] * at + rightW[0] * an, fwdW[1] * at + rightW[1] * an];
  const br = body * Math.PI / 180;
  const fwdB = [Math.sin(br), Math.cos(br)], leftB = [-Math.cos(br), Math.sin(br)];
  const ax = (A[0] * fwdB[0] + A[1] * fwdB[1]) / G, ay = (A[0] * leftB[0] + A[1] * leftB[1]) / G;
  // ジャイロ z(上向き軸、左回り +)= 車体の向きの変化(時計回り)の符号を反転
  const yawCw = i ? (body - prevBody) * HZ : 0;
  const gz = -yawCw + GYRO_BIAS + 0.3 * noise();
  const lat = lat0 + p.y / mPerDegLat, lon = lon0 + p.x / mPerDegLon;
  const heading = ((deg(p.course) + (spd > 1 ? 0.2 * noise() : 0)) % 360 + 360) % 360;
  const utc = new Date(start + i * 1000 / HZ).toISOString();
  rows.push([
    Math.round(t * 1000), utc, 3, 12, lat.toFixed(7), lon.toFixed(7), p.alt.toFixed(1), (spd * 3.6).toFixed(2),
    heading.toFixed(2), '1.2', (ax + 0.005 * noise()).toFixed(3), (ay + 0.005 * noise()).toFixed(3), (0.995 + 0.005 * noise()).toFixed(3),
    (0.1 * noise() + GYRO_BIAS / 2).toFixed(2), (0.1 * noise()).toFixed(2), gz.toFixed(2), 90, 0, spd > 1 ? '0.40' : '180.00',
  ].join(','));
  prevV = spd; prevBody = body;
}
const out = [
  '# session 0 seq 0',
  '# Synthetic demo log (not a real drive), generated by make-demo.js. Course shape: Fuji Speedway; speed, G and time are made up',
  '# lat/lon: deg, alt: m (MSL), speed: km/h, heading: deg, hacc: m, acc: G (x forward, y left, z up), gyro: deg/s, batt: %, head_acc: deg',
  't_ms,utc,fix,sats,lat,lon,alt_m,speed_kmh,heading_deg,hacc_m,acc_x,acc_y,acc_z,gyro_x,gyro_y,gyro_z,batt,charging,head_acc_deg',
  ...rows,
].join('\n') + '\n';
const gz = zlib.gzipSync(out, { level: 9 }); // 読み込みを軽くするため圧縮して置く(ビューワーが展開する)
fs.writeFileSync(path.join(__dirname, 'public', 'demo.csv.gz'), gz);
console.log(`public/demo.csv.gz: ${(gz.length / 1024).toFixed(0)} KB (csv ${(out.length / 1024).toFixed(0)} KB), ${rows.length} rows, ${(total / HZ).toFixed(0)} s, ${(M * DS / 1000).toFixed(2)} km, max ${(Math.max(...v) * 3.6).toFixed(0)} km/h`);
