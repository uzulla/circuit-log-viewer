'use strict';
// Logger Viewer。地図は Leaflet + 無料タイル(国土地理院 / Esri)。

const $ = (id) => document.getElementById(id);

// ---- 地図 ----
const map = L.map('map', { zoomControl: true, preferCanvas: true, maxZoom: 22 }).setView([35.68, 139.76], 5);
// maxNativeZoom を超えた分は、最大ズームのタイルを引き伸ばして拡大する(サーキットの細部を大きく見るため)
// Esri は日本ではズーム 19 以上の写真が無く、「Map data not yet available」の画像を 200 で返してくるので、18 で止めて引き伸ばす
const GSI = '<a href="https://maps.gsi.go.jp/development/ichiran.html">地理院タイル</a>';
const baseLayers = {
  '地理院 標準地図': L.tileLayer('https://cyberjapandata.gsi.go.jp/xyz/std/{z}/{x}/{y}.png', { maxZoom: 22, maxNativeZoom: 18, attribution: GSI }),
  '地理院 空中写真': L.tileLayer('https://cyberjapandata.gsi.go.jp/xyz/seamlessphoto/{z}/{x}/{y}.jpg', { maxZoom: 22, maxNativeZoom: 18, attribution: GSI }),
  'Esri 衛星写真': L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', { maxZoom: 22, maxNativeZoom: 18, attribution: 'Tiles © Esri — Source: Esri, Maxar, Earthstar Geographics, and the GIS User Community' }),
};
let baseName = '地理院 標準地図';
try { const v = localStorage.getItem('baseLayer'); if (v && baseLayers[v]) baseName = v; } catch (e) { /* 保存できなくても動く */ }
baseLayers[baseName].addTo(map);
L.control.layers(baseLayers, null, { position: 'topright' }).addTo(map);
map.on('baselayerchange', (e) => { try { localStorage.setItem('baseLayer', e.name); } catch (err) { /* 無視 */ } });
// 地図タイルを薄くして、描いた線を目立たせる
function setMapDim(v) {
  document.documentElement.style.setProperty('--tile-opacity', String(v / 100));
}
let trackLayer = L.layerGroup().addTo(map);
let lapLayer = L.layerGroup().addTo(map); // サーキットモード: 現在 / 選択ラップ
let marker = null, refMarker = null; // 現在位置(A)のコマ / B のラップのコマ(同じ経過時間の位置)

// ---- データ ----
let D = null; // {n, t, speed, ..., posIdx, duration}。A のログ(再生位置・地図・数値はすべてこれ)
// B に別の CSV を開いたときのログ。null = B は A と同じ CSV。B で選んだラップは、B のログの lap.sel に持つ(同じ CSV なら D.lap.sel)
let DB = null;
const BD = () => DB || D;
const bLap = () => { const d = BD(); return d && d.lap && d.lap.sel >= 0 ? d.lap.laps[d.lap.sel] : null; };
const COLS = ['t_ms', 'utc', 'fix', 'sats', 'lat', 'lon', 'alt_m', 'speed_kmh', 'heading_deg', 'hacc_m', 'acc_x', 'acc_y', 'acc_z', 'gyro_x', 'gyro_y', 'gyro_z', 'batt', 'charging', 'head_acc_deg'];
// 列はヘッダー行の名前で読む(README「読める CSV」)。無い列は NaN になる。head_acc_deg(進行方向の精度)は
// LogBox のログにあり、esp32-racebox のログ(charging までの 18 列)には無い

function parseCsv(text) {
  const lines = text.split(/\r?\n/);
  let header = null;
  const rows = [];
  for (const line of lines) {
    if (!line || line[0] === '#') continue;
    const f = line.split(',');
    if (!header) { header = f; continue; }
    if (f.length < header.length) continue; // 書きかけの最終行
    const o = {};
    header.forEach((h, i) => { o[h] = f[i]; });
    rows.push(o);
  }
  if (!header || !header.includes('t_ms')) throw new Error('ロガーのログ CSV ではありません');
  return rows;
}

// ---- 停止の判定(ゼロ速度更新) ----
// GPS の位置は、完全に止まっていても数十 m ふらつき、速度も時々跳ねる。一方、加速度とジャイロが静かな間は
// 速度が変わらない(加速度が無い)。そこで、IMU が静かな区間を見つけ、その間の GPS 速度の中央値がほぼ 0
// なら「動いていない」と判定して、位置を区間の中央値に固定、速度を 0 にする。
// 一定速度の巡航も IMU は静かなので、GPS 速度(中央値 2 km/h 未満)も条件にしている。
const STILL_ACC = 0.04;  // G。静止時の加速度(基準)からの差
const STILL_GYRO = 3;    // deg/s。静止時のジャイロ(バイアス)からの差
const STILL_MIN = 2;     // 秒。IMU が静かな状態がこれ以上続いたら候補
const STILL_MEDIAN = 2;  // km/h。区間の GPS 速度の中央値
const STILL_P90 = 3;     // km/h。同じく 90 パーセンタイル(跳ねの許容)
let stillOn = true;

const median = (a) => { const b = Float64Array.from(a).sort(); return b[b.length >> 1]; };
const percentile = (a, p) => { const b = Float64Array.from(a).sort(); return b[Math.min(b.length - 1, Math.floor(b.length * p))]; };

function computeStill(d) {
  d.still = new Uint8Array(d.n);
  d.rLat = d.lat; d.rLon = d.lon; d.rSpeed = d.speed_kmh; // 元の値
  d.fLat = Float64Array.from(d.lat); d.fLon = Float64Array.from(d.lon); d.fSpeed = Float64Array.from(d.speed_kmh);
  d.stillRuns = 0; d.stillSec = 0;
  if (!d.hasG) return;
  const quiet = new Uint8Array(d.n);
  for (let i = 0; i < d.n; i++) {
    const sg = d._segs[d._segOf[i]];
    const dyn = vlen(vsub(accAt(d, i), sg.ref));
    const gy = vlen([d.gyro_x[i] - sg.gbias[0], d.gyro_y[i] - sg.gbias[1], d.gyro_z[i] - sg.gbias[2]]);
    if (dyn < STILL_ACC && gy < STILL_GYRO) quiet[i] = 1; // NaN は偽になる
  }
  for (let i = 0; i < d.n;) {
    if (!quiet[i]) { i++; continue; }
    let j = i; // 0.3 秒までの切れ目は同じ区間として続ける
    for (let k = i + 1; k < d.n && d.t[k] - d.t[j] <= 0.3; k++) if (quiet[k]) j = k;
    if (d.t[j] - d.t[i] >= STILL_MIN) {
      const sp = [], la = [], lo = [];
      for (let k = i; k <= j; k++) {
        if (d.fix[k] === 3 && isFinite(d.speed_kmh[k])) sp.push(d.speed_kmh[k]);
        if (d.valid[k]) { la.push(d.lat[k]); lo.push(d.lon[k]); }
      }
      // GPS の速度が十分あって(行の 1/4 以上)、中央値が 0 に近いときだけ停止とする(FIX が無いと一定速度の巡航と区別できない)
      if (sp.length >= Math.max(10, (j - i + 1) / 4) && median(sp) < STILL_MEDIAN && percentile(sp, 0.9) < STILL_P90 && la.length) {
        const ma = median(la), mo = median(lo);
        for (let k = i; k <= j; k++) {
          d.still[k] = 1;
          d.fSpeed[k] = 0;
          if (d.valid[k]) { d.fLat[k] = ma; d.fLon[k] = mo; }
        }
        d.stillRuns++; d.stillSec += d.t[j] - d.t[i];
      }
    }
    i = j + 1;
  }
}

function applyStill(d, on) {
  d.lat = on ? d.fLat : d.rLat;
  d.lon = on ? d.fLon : d.rLon;
  d.speed_kmh = on ? d.fSpeed : d.rSpeed;
  d.vmax = 0;
  for (let i = 0; i < d.n; i++) if (d.valid[i]) d.vmax = Math.max(d.vmax, d.speed_kmh[i]);
}


// ---- 走行距離 ----
function haversine(lat1, lon1, lat2, lon2) {
  const R = 6371008.8, r = Math.PI / 180;
  const a = Math.sin((lat2 - lat1) * r / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin((lon2 - lon1) * r / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

// 速度(ドップラー)を時間で積分する。位置の差を足すと、停止中の GPS のゆらぎが距離として積もるため。
// FIX が GAP_MIN 秒より長く途切れた区間(gap)は、analyzeGaps() で補完した距離を足す。
const GAP_MIN = 1;  // これより長く位置が無ければ「途切れ」
const GAP_MAX = 60; // これより長い途切れは補完しない(距離にも足さない)
let gapInertial = true; // 途切れの補完: true = 慣性(加速度 + ジャイロ)、false = 直線

function computeDistance(d, useInertial) {
  d.cum = new Float64Array(d.n);
  const gapAt = new Map(d.gaps.map((g) => [g.b, g]));
  let total = 0, last = -1;
  for (let i = 0; i < d.n; i++) {
    if (d.valid[i]) {
      if (last >= 0) {
        const dt = d.t[i] - d.t[last];
        if (dt <= GAP_MIN) {
          const v = (d.speed_kmh[i] + d.speed_kmh[last]) / 2;
          if (v >= 1) total += v / 3.6 * dt; // 1 km/h 未満は止まっているとみなす
        } else {
          const g = gapAt.get(i);
          if (g && !g.skipped) total += (useInertial && g.inertial ? g.inertial : g.line).dist;
        }
      }
      last = i;
    }
    d.cum[i] = total;
  }
  for (const g of d.gaps) { // 途切れの間の行は、時間に比例して配る
    for (let r = g.a + 1; r < g.b; r++) d.cum[r] = d.cum[g.a] + (d.cum[g.b] - d.cum[g.a]) * (d.t[r] - d.t[g.a]) / (d.t[g.b] - d.t[g.a]);
  }
  d.distance = total;
}

// ---- 途切れの補完 ----
// 直線: 前後の位置を結ぶ(道のりの下限)。
// 慣性: 途切れる直前の速度 / 向きから、前後の加速度(G の前後成分)とジャイロのヨーを積分して道筋を作る。
//   積分のずれは、途切れの前後に GPS で分かっている速度 / 向き / 位置に合うよう線形に補正する(境界条件)。
const wrap180 = (x) => ((x % 360) + 540) % 360 - 180;
const K_ENU = 6371008.8 * Math.PI / 180;
const toEnu = (lat0, lon0, lat, lon) => [(lon - lon0) * K_ENU * Math.cos(lat0 * Math.PI / 180), (lat - lat0) * K_ENU];
const fromEnu = (lat0, lon0, x, y) => [lat0 + y / K_ENU, lon0 + x / (K_ENU * Math.cos(lat0 * Math.PI / 180))];

// ジャイロのヨー角速度(deg/s、上向き軸まわり、静止時のバイアスを引く)
function yawRate(d, i) {
  const sg = d._segs[d._segOf[i]];
  const u = vunit(sg.ref);
  const w = (d.gyro_x[i] - sg.gbias[0]) * u[0] + (d.gyro_y[i] - sg.gbias[1]) * u[1] + (d.gyro_z[i] - sg.gbias[2]) * u[2];
  return isFinite(w) ? w : NaN;
}

// ジャイロの向き(符号)を、走行中の GPS の方位変化と比べて決める。曲がった区間が足りなければ 0(不明)
function estimateYawSign(d) {
  if (!d.hasG) return 0;
  const k = d._k;
  let S = 0, cnt = 0;
  for (let i = k; i < d.n - k; i++) {
    if (!d.valid[i - k] || !d.valid[i + k] || d.speed_kmh[i] < 8) continue;
    const span = d.t[i + k] - d.t[i - k];
    if (span <= 0 || span > 1.5) continue;
    const rc = wrap180(d.heading_deg[i + k] - d.heading_deg[i - k]) / span; // 方位(時計回りが正)の変化 deg/s
    const w = yawRate(d, i);
    if (!isFinite(rc + w) || Math.abs(w) < 3) continue;
    S += rc * w; cnt++;
  }
  return cnt < 25 ? 0 : (S < 0 ? 1 : -1); // rc ≈ -σ·w
}

// ---- 車体の向き・スリップアングル(heading.js) ----
// ジャイロのヨー(上向き軸まわり、静止区間のバイアスを引いたもの)を、GPS の方位変化と比べた符号で「方位の変化(時計回り +)」に直して渡す
function computeHeading(d) {
  d.hdg = null;
  d.hdgWhy = '';
  if (!d.hasG) { d.hdgWhy = '静止区間が無い(ジャイロの軸が決まらない)'; return; }
  const sigma = estimateYawSign(d);
  if (!sigma) { d.hdgWhy = '曲がった区間が足りない(ジャイロの向きが決まらない)'; return; }
  const rate = Float64Array.from({ length: d.n }, (_, i) => -sigma * yawRate(d, i));
  const r = Heading.estimate({
    n: d.n, t: d.t, valid: d.valid, speed_kmh: d.speed_kmh, heading_deg: d.heading_deg,
    head_acc: d.head_acc_deg.some((v) => isFinite(v)) ? d.head_acc_deg : null, rate, lr: d.hasAxes ? d.lr : null,
  });
  if (!r.ok) { d.hdgWhy = '速度があってまっすぐ走った区間が無い'; return; }
  d.hdg = r;
}

function inertialGap(d, a, b, sigma) {
  const ta = d.t[a], tb = d.t[b];
  const idx = [a];
  for (let k = a + 1; k < b; k++) if (isFinite(d.fb[k])) idx.push(k);
  idx.push(b);
  const m = idx.length;
  if (m < 4) return null; // 途切れの間の行が(通信切れなどで)無い
  const T = idx.map((k) => d.t[k]);
  const G = 9.80665;
  const af = (k) => (isFinite(d.fb[k]) ? d.fb[k] * G : 0);
  // 速度: 前後加速度を積分し、復帰時の GPS 速度に合うよう線形に補正
  const v = new Float64Array(m);
  v[0] = d.speed_kmh[a] / 3.6;
  for (let j = 1; j < m; j++) v[j] = v[j - 1] + 0.5 * (af(idx[j - 1]) + af(idx[j])) * (T[j] - T[j - 1]);
  const e = d.speed_kmh[b] / 3.6 - v[m - 1];
  for (let j = 0; j < m; j++) v[j] = Math.max(0, v[j] + e * (T[j] - ta) / (tb - ta));
  // 向き(方位 deg、時計回り): ジャイロの積分を、前後の GPS の方位に合うよう線形に補正
  const psi = new Float64Array(m);
  psi[0] = d.hd[a];
  const movingEnds = d.speed_kmh[a] > 2 && d.speed_kmh[b] > 2;
  const haveYaw = sigma !== 0 && idx.every((k) => k === a || k === b || isFinite(yawRate(d, k)));
  if (haveYaw) {
    for (let j = 1; j < m; j++) {
      const w0 = isFinite(yawRate(d, idx[j - 1])) ? yawRate(d, idx[j - 1]) : 0, w1 = isFinite(yawRate(d, idx[j])) ? yawRate(d, idx[j]) : 0;
      psi[j] = psi[j - 1] - sigma * 0.5 * (w0 + w1) * (T[j] - T[j - 1]);
    }
    if (movingEnds) {
      const raw = psi[m - 1] - psi[0];
      const corr = raw + wrap180(d.hd[b] - d.hd[a] - raw) - raw; // 目標との差(360° の周回は raw 側に任せる)
      for (let j = 0; j < m; j++) psi[j] += corr * (T[j] - ta) / (tb - ta);
    }
  } else {
    const dpsi = movingEnds ? wrap180(d.hd[b] - d.hd[a]) : 0; // ジャイロが無ければ、方位を直線的に変える
    for (let j = 0; j < m; j++) psi[j] = psi[0] + dpsi * (T[j] - ta) / (tb - ta);
  }
  // 位置: 速度と向きを積分(a を原点の東・北 m)
  const P = [[0, 0]];
  const S = [0];
  for (let j = 1; j < m; j++) {
    const dt = T[j] - T[j - 1], vm = (v[j - 1] + v[j]) / 2;
    const pm = (psi[j - 1] + psi[j]) / 2 * Math.PI / 180;
    const dx = vm * dt * Math.sin(pm), dy = vm * dt * Math.cos(pm);
    P.push([P[j - 1][0] + dx, P[j - 1][1] + dy]);
    S.push(S[j - 1] + Math.hypot(dx, dy));
  }
  const end = toEnu(d.lat[a], d.lon[a], d.lat[b], d.lon[b]);
  // 速度の積分は長い途切れで低め / 高めにずれやすい(加速度のバイアス・傾き)。道筋の形(向き)は信用して、
  // 復帰位置に届くよう全体の長さだけ拡縮する。拡縮が大きすぎる(= 向きも怪しい)場合は直線に戻す。
  const pe = P[m - 1], pn = pe[0] * pe[0] + pe[1] * pe[1];
  if (pn > 1) {
    const k = (end[0] * pe[0] + end[1] * pe[1]) / pn;
    if (k < 0.4 || k > 2.5) return null;
    for (let j = 0; j < m; j++) { P[j] = [P[j][0] * k, P[j][1] * k]; S[j] *= k; }
  }
  const L = S[m - 1];
  const r = [end[0] - P[m - 1][0], end[1] - P[m - 1][1]];
  if (Math.hypot(r[0], r[1]) > 0.5 * L + 30) return null; // 向きが復帰位置と合わない = 信用しない(直線に戻す)
  for (let j = 0; j < m; j++) { // 復帰位置に合うよう、進んだ距離に比例して補正
    const f = L > 1e-6 ? S[j] / L : (T[j] - ta) / (tb - ta);
    P[j] = [P[j][0] + r[0] * f, P[j][1] + r[1] * f];
  }
  let dist = 0;
  for (let j = 1; j < m; j++) dist += Math.hypot(P[j][0] - P[j - 1][0], P[j][1] - P[j - 1][1]);
  return { dist, pts: P.map((p) => fromEnu(d.lat[a], d.lon[a], p[0], p[1])) };
}

function analyzeGaps(d) {
  d.gaps = [];
  d.gapSec = 0;
  d.skippedSec = 0;
  const sigma = estimateYawSign(d);
  let last = -1;
  for (let i = 0; i < d.n; i++) {
    if (!d.valid[i]) continue;
    if (last >= 0 && d.t[i] - d.t[last] > GAP_MIN) {
      const dt = d.t[i] - d.t[last];
      const line = haversine(d.lat[last], d.lon[last], d.lat[i], d.lon[i]);
      const g = { a: last, b: i, dt, skipped: dt > GAP_MAX || line / dt >= 100, // 360 km/h 超は FIX の飛び
        line: { dist: line, pts: [[d.lat[last], d.lon[last]], [d.lat[i], d.lon[i]]] }, inertial: null };
      if (g.skipped) d.skippedSec += dt;
      else { d.gapSec += dt; g.inertial = d.hasAxes ? inertialGap(d, last, i, sigma) : null; }
      d.gaps.push(g);
    }
    last = i;
  }
}

// ---- G ----
// 1 段階目: 静止区間ごとに「静止時の加速度 = 重力(上向き)」を取り、各行は時間的に最も近い静止区間を基準にして
//   重力を引く。取り付けや路面の傾きが途中で変わっても、次に止まった時点から合う。
// 2 段階目: GPS の速度変化(前後の加速度)と加速度センサーの向きを回帰して、車の前方向を推定し、前後 / 左右に分ける。
const vsub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const vdot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const vlen = (a) => Math.hypot(a[0], a[1], a[2]);
const vadd = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const vscale = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
const vcross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const vunit = (a) => vscale(a, 1 / (vlen(a) || 1));
const accAt = (d, i) => [d.acc_x[i], d.acc_y[i], d.acc_z[i]];

function findStationary(d) {
  const segs = [];
  const still = (i) => d.valid[i] && d.speed_kmh[i] < 1 && isFinite(d.acc_x[i] + d.acc_y[i] + d.acc_z[i]);
  for (let i = 0; i < d.n;) {
    if (!still(i)) { i++; continue; }
    let j = i;
    while (j + 1 < d.n && still(j + 1) && d.t[j + 1] - d.t[j] < 0.5) j++;
    // 前後 0.3 秒は、止まる / 動き出す途中の揺れを含むので除く
    let a = i, b = j;
    while (a < b && d.t[a] - d.t[i] < 0.3) a++;
    while (b > a && d.t[j] - d.t[b] < 0.3) b--;
    if (d.t[j] - d.t[i] >= 1.5) { // 長さは除く前の停止時間で見る(平均は除いた後の区間で取る)
      const m = [0, 0, 0];
      for (let k = a; k <= b; k++) { m[0] += d.acc_x[k]; m[1] += d.acc_y[k]; m[2] += d.acc_z[k]; }
      const cnt = b - a + 1;
      const ref = vscale(m, 1 / cnt);
      let dev = 0; // 手で持って動かしているなど、揺れている区間は基準にしない
      for (let k = a; k <= b; k++) dev = Math.max(dev, vlen(vsub(accAt(d, k), ref)));
      if (dev < 0.06 && Math.abs(vlen(ref) - 1) < 0.1) {
        const gb = [0, 0, 0]; // 静止中のジャイロの読み = バイアス(慣性補完で引く)
        for (let k = a; k <= b; k++) { gb[0] += d.gyro_x[k]; gb[1] += d.gyro_y[k]; gb[2] += d.gyro_z[k]; }
        segs.push({ a, b, t0: d.t[a], t1: d.t[b], ref, gbias: vscale(gb, 1 / cnt) });
      }
    }
    i = j + 1;
  }
  return segs;
}

function computeG(d) {
  const n = d.n;
  d.dynG = new Float64Array(n).fill(NaN);
  d.fb = new Float64Array(n).fill(NaN);
  d.lr = new Float64Array(n).fill(NaN);
  d.hasG = false;
  d.hasAxes = false;
  d.vmax = 0;
  d.gmax = 0.5;
  for (let i = 0; i < n; i++) if (d.valid[i]) d.vmax = Math.max(d.vmax, d.speed_kmh[i]);

  const segs = findStationary(d);
  d.segCount = segs.length;
  d._segs = segs;
  if (!segs.length) return; // 基準が取れないと G は出せない(走行中の加速度を基準にすると狂う)
  d.hasG = true;

  // 各行 → 時間的に最も近い静止区間
  const segOf = new Int32Array(n);
  let p = 0;
  for (let i = 0; i < n; i++) {
    while (p + 1 < segs.length && segs[p + 1].t0 <= d.t[i]) p++;
    const dist = (s) => Math.max(0, s.t0 - d.t[i], d.t[i] - s.t1);
    segOf[i] = p + 1 < segs.length && dist(segs[p + 1]) < dist(segs[p]) ? p + 1 : p;
  }
  d._segOf = segOf;
  // 取り付けが同じとみなせる区間をまとめる(基準ベクトルが近い)。傾斜での停止程度の差(約 8°)は同じ取り付けとみなす
  const groups = [];
  const groupOf = segs.map((s) => {
    let g = groups.findIndex((q) => vlen(vsub(q.mean, s.ref)) < 0.15);
    if (g < 0) { groups.push({ mean: s.ref, n: 0 }); g = groups.length - 1; }
    const q = groups[g];
    q.mean = vscale(vadd(vscale(q.mean, q.n), s.ref), 1 / (q.n + 1));
    q.n++;
    return g;
  });
  d.groupCount = groups.length;

  // G(合成)
  for (let i = 0; i < n; i++) {
    const a = accAt(d, i);
    if (!isFinite(a[0] + a[1] + a[2])) continue;
    const g = vlen(vsub(a, segs[segOf[i]].ref));
    d.dynG[i] = g;
    if (g > d.gmax) d.gmax = g;
  }

  // 前後の加速度(GPS の速度変化)
  const dts = [];
  for (let i = 1; i < n; i += Math.max(1, Math.floor(n / 200))) dts.push(d.t[i] - d.t[i - 1]);
  dts.sort((x, y) => x - y);
  const k = Math.max(1, Math.round(0.4 / Math.max(0.005, dts[dts.length >> 1] || 0.04)));
  d._k = k;
  const v = Float64Array.from({ length: n }, (_, i) => (d.fix[i] === 3 ? d.speed_kmh[i] / 3.6 : NaN));
  const al = new Float64Array(n).fill(NaN);
  for (let i = k; i < n - k; i++) {
    const span = d.t[i + k] - d.t[i - k];
    if (isFinite(v[i + k] + v[i - k]) && span > 0 && span < 1.5) al[i] = (v[i + k] - v[i - k]) / span / 9.80665;
  }

  // グループごとに前方向を推定する: ah(水平の動的加速度) ≈ al × 前方向
  const acc = groups.map(() => ({ s1: [0, 0, 0], s2: 0, cnt: 0 }));
  const horiz = (i) => {
    const sg = segOf[i], u = vunit(segs[sg].ref);
    const dyn = vsub(accAt(d, i), segs[sg].ref);
    return { u, ah: vsub(dyn, vscale(u, vdot(dyn, u))), sg };
  };
  for (let i = 0; i < n; i++) {
    if (!isFinite(al[i]) || !isFinite(d.dynG[i]) || v[i] < 8 / 3.6 || Math.abs(al[i]) < 0.05) continue;
    const { u, ah, sg } = horiz(i);
    const yaw = (d.gyro_x[i] * u[0] + d.gyro_y[i] * u[1] + d.gyro_z[i] * u[2]); // 曲がっている最中は左右の加速度が混ざる
    if (!isFinite(yaw) || Math.abs(yaw) > 6) continue;
    const q = acc[groupOf[sg]];
    q.s1 = [q.s1[0] + al[i] * ah[0], q.s1[1] + al[i] * ah[1], q.s1[2] + al[i] * ah[2]];
    q.s2 += al[i] * al[i];
    q.cnt++;
  }
  const fwd = acc.map((q) => {
    if (q.cnt < 40 || q.s2 <= 0) return null;
    const f = vscale(q.s1, 1 / q.s2);
    const m = vlen(f);
    return m > 0.5 && m < 1.5 ? vunit(f) : null; // 大きさが 1 から外れる = 加速度と GPS の向きが合っていない
  });
  d.axesGroups = fwd.filter(Boolean).length;
  if (!d.axesGroups) return;
  d.hasAxes = true;
  for (let i = 0; i < n; i++) {
    if (!isFinite(d.dynG[i])) continue;
    const f0 = fwd[groupOf[segOf[i]]];
    if (!f0) continue;
    const sg = segOf[i], u = vunit(segs[sg].ref);
    const f = vunit(vsub(f0, vscale(u, vdot(f0, u)))); // 路面の傾きが違っても水平に直す
    const r = vcross(f, u); // 右
    const dyn = vsub(accAt(d, i), segs[sg].ref);
    d.fb[i] = vdot(dyn, f);
    d.lr[i] = vdot(dyn, r);
  }
}

// 1 行だけ離れた位置(前後の行はつながっているのに、その行だけ速度から見てありえない距離にある)を無効にする。
// 続けて飛んだ場合は本当の移動と区別できないので触らない
const JUMP_SLACK = 30; // m。速度から出した移動距離に足す余裕(GPS のゆらぎ分)
function dropJumps(d) {
  const far = (a, b) => haversine(d.lat[a], d.lon[a], d.lat[b], d.lon[b]) >
    Math.max(d.speed_kmh[a], d.speed_kmh[b]) / 3.6 * (d.t[b] - d.t[a]) * 2 + JUMP_SLACK;
  const bad = [];
  let p = -1, c = -1; // 直前 2 つの有効な行
  for (let i = 0; i < d.n; i++) {
    if (!d.valid[i]) continue;
    if (p >= 0 && d.t[i] - d.t[p] <= GAP_MIN && far(p, c) && far(c, i) && !far(p, i)) bad.push(c);
    p = c; c = i;
  }
  if (!bad.length) return 0;
  for (const i of bad) d.valid[i] = 0;
  for (let i = 0, last = -1; i < d.n; i++) { if (d.valid[i]) last = i; d.posIdx[i] = last; }
  return bad.length;
}

function build(rows, name) {
  // fix は 0 / 2 / 3 だけが本物。起動直後のダミー行(fix=87 など)は捨てる
  const ok = rows.filter((r) => ['0', '2', '3'].includes(r.fix) && r.t_ms !== '' && isFinite(+r.t_ms));
  const n = ok.length;
  if (!n) throw new Error('有効な行がありません');
  // 時刻が戻るログ(複数のファイルをつなげたものなど)は、時間差が負になり距離や時間が壊れるので読まない
  if (ok.some((r, i) => i > 0 && +r.t_ms < +ok[i - 1].t_ms)) throw new Error('t_ms が時間順になっていません');
  // 空欄は 0 ではなく欠測(NaN)として扱う
  const num = (k) => Float64Array.from(ok, (r) => (r[k] === '' || r[k] === undefined ? NaN : +r[k]));
  // batt は Mini が整数(%)、Micro が小数 1 桁(V)。区別のため元の文字列を残す
  const d = { name, n, utc: ok.map((r) => r.utc), battRaw: ok.map((r) => r.batt ?? '') };
  for (const k of COLS.filter((c) => c !== 'utc')) d[k] = num(k);
  const t0 = d.t_ms[0];
  d.t = Float64Array.from(d.t_ms, (v) => (v - t0) / 1000);
  d.duration = d.t[n - 1];
  d.valid = new Uint8Array(n); // 位置が使える行
  d.posIdx = new Int32Array(n); // その行以前で最後に位置が使えた行
  let last = -1, nvalid = 0;
  for (let i = 0; i < n; i++) {
    if (d.fix[i] === 3 && d.hacc_m[i] < 100 && isFinite(d.speed_kmh[i]) && (d.lat[i] !== 0 || d.lon[i] !== 0) &&
        Math.abs(d.lat[i]) <= 90 && Math.abs(d.lon[i]) <= 180) { d.valid[i] = 1; last = i; nvalid++; }
    d.posIdx[i] = last;
  }
  nvalid -= dropJumps(d);
  d.nvalid = nvalid;
  d.firstValid = d.valid.indexOf(1);
  // 方位: その行以前で最後に走っていた(2 km/h 超)ときの値。シークの履歴に依らない。走り出す前は最初の値
  d.hd = new Float64Array(n).fill(NaN);
  let cur = NaN;
  for (let i = 0; i < n; i++) {
    if (d.fix[i] === 3 && d.speed_kmh[i] > 2 && isFinite(d.heading_deg[i])) cur = d.heading_deg[i];
    d.hd[i] = cur;
  }
  d.hasHd = d.hd.some((v) => isFinite(v)); // 方位が 1 つも無いログ(計算用には 0 で埋めるが、画面には出さない)
  const firstHd = d.hd.find((v) => isFinite(v)) ?? 0;
  for (let i = 0; i < n && !isFinite(d.hd[i]); i++) d.hd[i] = firstHd;
  computeG(d);
  computeHeading(d); // 停止の判定(applyStill)で速度を 0 にする前の値で推定する
  computeStill(d);
  applyStill(d, stillOn);
  analyzeGaps(d);
  computeDistance(d, gapInertial);
  detectLaps(d);
  return d;
}

// ---- ラップ ----
// コースの事前情報なしで、軌跡から計測ラインを自動で見つける(lap.js)。位置は GPS の生の値で見る(停止固定の切り替えに左右されない)
// 計測ラインを手動で置いたログは、その場所(緯度経度)をブラウザに覚えておく(ログのファイル名ごと)
// localStorage が使えない(保存できない)ブラウザでは、ページを開いている間だけメモリに覚えておく
const memStore = {};
function storeGet(key) {
  if (key in memStore) return memStore[key];
  try { return localStorage.getItem(key); } catch (e) { return null; }
}
function storeSet(key, value) {
  try { localStorage.setItem(key, value); delete memStore[key]; } catch (e) { memStore[key] = value; }
}
function storeDel(key) {
  // 消せなかったときは「消した」ことをメモリに覚えておく(保存に残った古い値を読み直さない)
  try { localStorage.removeItem(key); delete memStore[key]; } catch (e) { memStore[key] = null; }
}
const gateKey = (name) => 'lapGate:' + name;
function savedGate(name) {
  try { const v = JSON.parse(storeGet(gateKey(name))); return v && isFinite(v.lat) && isFinite(v.lon) ? v : null; } catch (e) { return null; }
}
function detectLaps(d) {
  d.lap = null;
  d.lapManualError = '';
  d.circuit = null;
  if (!d.nvalid) return;
  const src = lapSrc(d);
  // 場所が分かっているサーキット(circuits.js)のログなら、自動検出の代わりにその計測ラインを使う。セクターの既定にも使うので、計測ラインを置き直していても調べる
  const found = Circuits.detect(src, Lap.gateAt); // circuits.js
  const known = found ? found.lap : null;
  if (found) d.circuit = found.circuit;
  const manual = savedGate(d.name);
  let r = null;
  if (manual) {
    r = Lap.gateAt(src, manual.lat, manual.lon);
    if (r.error) { d.lapManualError = r.error; r = null; } // 覚えていた場所が使えなければ自動に戻す(メッセージを出す)
    else r.gate.placed = true;
  }
  if (!r) r = known || Lap.detect(src);
  if (r) d.lap = lapStats(r);
  computeSectors(d);
}
// B に別の CSV を開いているときは、A と同じ計測ライン・セクターの区切りで B のラップを切り直す(同じ場所どうしで比べるため)。
// A の計測ラインを B が通っていない(別のコースなど)ときは、B だけで検出した結果に戻す
function syncB() {
  if (!DB) return;
  const keep = DB.lap ? DB.lap.sel : -1, nOld = DB.lap ? DB.lap.laps.length : -1;
  let done = false;
  if (D && D.lap && DB.nvalid) {
    const g = D.lap.gate, r = Lap.gateAt(lapSrc(DB), g.lat, g.lon);
    if (!r.error) { r.gate.fromA = true; DB.lap = lapStats(r); computeSectors(DB, savedSectors(D)); done = true; }
  }
  if (!done) detectLaps(DB);
  if (DB.lap && DB.lap.laps.length === nOld) DB.lap.sel = keep; // 周の数が同じなら、選んでいたラップはそのまま
  if (D && D.lap) D.lap.delta = null;
}

// ---- セクター ----
// 地図で置いた区切り(緯度経度)をログのファイル名ごとに覚えておく。区切りごとに計測ラインと同じゲートを置き、
// 各ラップの中で最初に横切った時刻で区切る。区切りの順番は、ラップの中での位置(平均)で決める
const sectorKey = (name) => 'sectors:' + name;
const SECTOR_MIN_DIST = 10; // m。これより近い区切りは同じ場所とみなす(同じ時刻に横切り、セクターにならない)
// 保存が無いログは、サーキットが分かっていればその区切りを使う。一度でも置いたり消したりしたら、保存した方だけを使う
function savedSectors(d) {
  const raw = storeGet(sectorKey(d.name));
  if (raw == null) return d.circuit ? d.circuit.sectors.map((p) => ({ lat: p.lat, lon: p.lon })) : [];
  try { const v = JSON.parse(raw); return Array.isArray(v) ? v.filter((p) => p && isFinite(p.lat) && isFinite(p.lon)) : []; } catch (e) { return []; }
}
function storeSectors(d, list) {
  // サーキットの区切りがあるログで全部消したときは「空」を保存する(保存を消すと、サーキットの区切りに戻ってしまう)
  if (list.length || d.circuit) storeSet(sectorKey(d.name), JSON.stringify(list)); else storeDel(sectorKey(d.name));
}
const lapSrc = (d) => ({ n: d.n, t: d.t, lat: d.rLat, lon: d.rLon, speed: d.rSpeed, valid: d.valid });
function computeSectors(d, marks = savedSectors(d)) { // marks: 区切りの場所(B のログには A の区切りを渡す)
  d.sectors = null;
  if (!d.lap || !marks.length) return;
  const laps = d.lap.laps;
  const src = lapSrc(d);
  const ms = [];
  for (const m of marks) {
    if (ms.some((x) => haversine(x.lat, x.lon, m.lat, m.lon) < SECTOR_MIN_DIST)) continue; // 同じ場所の区切りは 1 つにする
    const r = Lap.gateAt(src, m.lat, m.lon);
    if (r.error === 'far') continue;
    // ラップごとに、その中で最初に横切った時刻
    const at = laps.map((l) => { const c = r.crossings.find((x) => x.t > l.start && x.t < l.end); return c ? c.t : NaN; });
    const fr = at.map((t, k) => (t - laps[k].start) / laps[k].time).filter((v) => isFinite(v));
    if (!fr.length) continue; // どのラップの中でも通っていない(ピットなど)
    ms.push({ lat: m.lat, lon: m.lon, gate: r.gate, at, pos: fr.reduce((a, b) => a + b, 0) / fr.length });
  }
  if (!ms.length) return;
  ms.sort((a, b) => a.pos - b.pos);
  // セクタータイム: [ラップ開始, 区切り 1, ..., 区切り k, ラップ終了] の差。区切りを通っていないラップは、その前後のセクターを出さない
  const times = laps.map((l, k) => {
    const b = [l.start, ...ms.map((m) => m.at[k]), l.end];
    const out = [];
    for (let j = 1; j < b.length; j++) out.push(isFinite(b[j]) && isFinite(b[j - 1]) && b[j] > b[j - 1] ? b[j] - b[j - 1] : NaN);
    return out;
  });
  const n = ms.length + 1;
  const best = [];
  for (let j = 0; j < n; j++) {
    let v = Infinity;
    laps.forEach((l, k) => { if (!l.outlier && isFinite(times[k][j]) && times[k][j] < v) v = times[k][j]; });
    best.push(isFinite(v) ? v : NaN);
  }
  const ideal = best.every((v) => isFinite(v)) ? best.reduce((a, b) => a + b, 0) : NaN;
  d.sectors = { marks: ms, times, best, ideal };
}
// ベスト・平均・参考扱いの周回を付ける
function lapStats(r) {
  const times = r.laps.map((l) => l.time).sort((a, b) => a - b);
  // 偶数個のときは中央 2 つの速い方を中央値にする。遅い方を取ると、2 周のログで速い方の周回が「速すぎる」として
  // 参考扱いになり、ベストから外れる(おかしな周回はピットやスピンで遅くなる方が多いので、速い側を基準にする)
  const med = times[(times.length - 1) >> 1];
  // 中央値の 1.25 倍を超える周回(ピット、スピン、検出漏れ)と 0.75 倍に満たない周回は参考扱いにして、ベストと平均から外す
  for (const l of r.laps) l.outlier = l.time > med * 1.25 || l.time < med * 0.75;
  const good = r.laps.filter((l) => !l.outlier);
  r.median = med;
  r.best = good.length ? good.reduce((a, b) => (b.time < a.time ? b : a)) : null;
  r.sel = -1; // B のラップは最初は選ばない(B の表の行をタップで選ぶ)
  r.avg = good.length ? good.reduce((s, l) => s + l.time, 0) / good.length : NaN;
  return r;
}

// ---- サーキットモード ----
// A で選んだラップ(curLap)だけを見る: 再生・シーク・グラフの範囲は、そのラップの計測ラインから計測ラインまで。
// ラップの外(インラップ / アウトラップなど)は、サーキットモードを外すと見られる
let circuitOn = true;
function viewRange(d) {
  const l = circuitOn && d.lap ? d.lap.laps[curLap] : null;
  if (l) return { t0: l.start, t1: l.end, c0: l.start, c1: l.end };
  return { t0: 0, t1: d.duration, c0: 0, c1: d.duration };
}
let V = { t0: 0, t1: 0, c0: 0, c1: 0 };
// 凡例: サーキットモードで周回があるときは、ラップの線の見方(色 = どのラップか、線の種類 = 減速かどうか)にする。それ以外は速度の色
// 凡例の最高速度。サーキットモードで周回があるときは、この欄は無い
function setVmax(text) { const e = $('vmax'); if (e) e.textContent = text; }
function updateLegend() {
  const lap = circuitOn && D && D.lap;
  const key = (css, label) => `<span class="lkey"><b style="border-top:${css}"></b>${label}</span>`;
  $('legend').innerHTML = lap
    ? key(`3px solid ${LAP_COLOR}`, 'A') + key(`3px solid ${LAP_COLOR_R}`, 'B') + key('3px dashed currentColor', '減速(強いほど細かい)')
    : '<span>0</span><i></i><span id="vmax">-- km/h</span>';
  if (!lap && D) $('vmax').textContent = `${Math.round(D.vmax)} km/h`;
}
function updateView() {
  updateLegend();
  V = D ? viewRange(D) : { t0: 0, t1: 0, c0: 0, c1: 0 };
  $('seek').min = V.t0; $('seek').max = V.t1;
}

// ---- ラップの比較表示(A = 赤、B = 青。減速は点線) ----
// 前後加速度(G)は GPS 速度の変化から出す(IMU の取り付け向きに依らない)。±0.15 秒の差分
function accelAt(d, i) {
  const lo = Math.max(0, upperBound(d.t, d.t[i] - 0.2) - 1), hi = Math.min(d.n - 1, upperBound(d.t, d.t[i] + 0.2));
  const dt = d.t[hi] - d.t[lo];
  if (dt < 0.1 || !isFinite(d.speed_kmh[hi]) || !isFinite(d.speed_kmh[lo])) return 0;
  return (d.speed_kmh[hi] - d.speed_kmh[lo]) / 3.6 / dt / 9.80665;
}
// A のラップは赤、B のラップは青の一色。加減速は線の種類で表す: 加速と加減速なし = 実線、減速 = 点線(強いほど細かく途切れる 3 段階)
const LAP_COLOR = 'rgb(230,30,40)', LAP_COLOR_R = 'rgb(70,170,255)';
const DECEL_LV = [0.03, 0.2, 0.45]; // 減速の段階の境目(G)。弱 = 0.03〜0.2、中 = 0.2〜0.45、強 = 0.45〜
const DECEL_DASH = [null, [4, 1.2], [1.6, 1.6], [0.6, 1.6]]; // 段階ごとの [線, 隙間](線の太さの倍数)。弱 = 長い破線、中 = 破線、強 = 点
const decelLevel = (a) => { let lv = 0; while (lv < DECEL_LV.length && -a >= DECEL_LV[lv]) lv++; return lv; }; // 0 = 実線

// ---- B のラップとの差(デルタ) ----
// 各ラップを走行距離の割合(0〜1)でそろえ、同じ地点に着いた時刻の差を出す。+ = B のラップより遅い。B は別の CSV のこともある
function lapProfile(d, l) {
  const i0 = upperBound(d.t, l.start), i1 = upperBound(d.t, l.end);
  if (i1 - i0 < 5) return null;
  const d0 = d.cum[i0], total = d.cum[i1 - 1] - d0;
  if (!(total > 10)) return null;
  const fr = new Float64Array(i1 - i0), tt = new Float64Array(i1 - i0);
  let prev = 0;
  for (let k = 0; k < fr.length; k++) { prev = Math.max(prev, Math.min(1, (d.cum[i0 + k] - d0) / total)); fr[k] = prev; tt[k] = d.t[i0 + k] - l.start; }
  return { i0, i1, fr, tt };
}
function ensureDelta() {
  const r = D && D.lap, b = BD(), rb = b && b.lap;
  if (!r || !rb || rb.sel < 0) return null;
  if (r.delta && r.delta.sel === rb.sel && r.delta.ref === b) return r.delta;
  const arr = new Float64Array(D.n).fill(NaN);
  const ref = lapProfile(b, rb.laps[rb.sel]);
  if (!ref) { r.delta = { sel: rb.sel, ref: b, arr, scale: 1 }; return r.delta; }
  const tRef = (f) => {
    let lo = 0, hi = ref.fr.length - 1;
    while (lo < hi) { const m = (lo + hi) >> 1; if (ref.fr[m] < f) lo = m + 1; else hi = m; }
    if (lo === 0) return ref.tt[0];
    const a = ref.fr[lo - 1], b = ref.fr[lo];
    return b > a ? ref.tt[lo - 1] + (ref.tt[lo] - ref.tt[lo - 1]) * ((f - a) / (b - a)) : ref.tt[lo];
  };
  const mags = [];
  r.laps.forEach((l) => {
    const pr = lapProfile(D, l);
    if (!pr) return;
    for (let k = 0; k < pr.fr.length; k++) {
      const v = pr.tt[k] - tRef(pr.fr[k]);
      arr[pr.i0 + k] = v;
      if (!l.outlier && k % 5 === 0) mags.push(Math.abs(v));
    }
  });
  mags.sort((a, b) => a - b);
  const p95 = mags.length ? mags[Math.min(mags.length - 1, Math.floor(mags.length * 0.95))] : 1;
  r.delta = { sel: rb.sel, ref: b, arr, scale: Math.max(0.5, Math.ceil(p95 * 2) / 2) };
  return r.delta;
}
// 差をセクターごとに見る: 見ているラップでセクターの区切りを通るたびに、差を 0 に戻す(その区切りを通った時点の差を引く)。
// 戻り値は、区切りを通った時刻 t と、その時点の差 v の並び(時刻順)。「B をセクターごとに並べ直す」を外しているか、区切りが無ければ空
function deltaBases(dl) {
  if (!D.lap || !D.lap.laps[curLap]) return [];
  // セクターの区切り: 線を通った時刻は行と行の間なので、その次の行から新しいセクター(基準も次の行の差)
  const bs = (ghostBySector && D.sectors ? D.sectors.marks.map((m) => m.at[curLap]).filter((t) => isFinite(t)) : [])
    .map((t) => ({ t, v: dl.arr[Math.min(D.n - 1, upperBound(D.t, t))] }));
  // SYNC ポイントも、区切りと同じく 0 に戻す。こちらは置いたときに表示していた行(その時刻以前の最後の行)からで、その行がちょうど 0 になる
  for (const p of syncPts) { const i = Math.max(0, upperBound(D.t, p.t) - 1); bs.push({ t: D.t[i], v: dl.arr[i], from: true }); }
  return bs.filter((x) => isFinite(x.v)).sort((a, b) => a.t - b.t);
}
// 行 i が入っているセクターの番号(0 = 最初の区切りの手前)と、そのセクターの中での差
function deltaSeg(bases, i) { let k = 0; while (k < bases.length && (bases[k].from ? D.t[i] >= bases[k].t : D.t[i] > bases[k].t)) k++; return k; }
// 差を読む行。ラップの頭は行と行の間なので、その時刻以前の行は前のラップの行(前のラップの差が入っている)。そのときは次の行を読む
const deltaRow = (i) => (D.t[i] <= V.c0 && i + 1 < D.n ? i + 1 : i);
const deltaIn = (dl, bases, i, k = deltaSeg(bases, i)) => dl.arr[i] - (k ? bases[k - 1].v : 0);
// SYNC ポイント: B のコマを A のコマと同じ場所にそろえ直す場所(セクターの区切りを、好きな場所に足すのと同じ)。いくつでも置ける。
// { t: A のログの時刻, r: そのとき A と同じ地点にいる B のログの時刻 } を時刻の順に。A / B のラップを選び直すと全部消える
let syncPts = [];
const SYNC_NEAR = 0.5; // s。これより近くにもう 1 つは置かない(置き直しになる)
function clearSync() { syncPts = []; }
function syncChanged() { updateSyncButtons(); layoutChart(); show(T); }
function updateSyncButtons() {
  $('syncadd').disabled = !D || !lapOverlay(); // そろえる相手(A と別の B のラップ)があるときだけ押せる
  $('syncdel').disabled = !syncPts.length;
}
// A の行 i のコマの場所を、B のラップが通った時刻(B のログ)。
// 走行距離の割合で合わせた行(ov.rows)は、走るラインや GPS の誤差で前後に数 m〜数十 m ずれるので、
// その前後 SYNC_SEARCH_M の B の道筋から、A のコマにいちばん近い点を探す(位置の記録の間は直線でつなぎ、その上に垂線を下ろす)
const SYNC_SEARCH_M = 150;
function syncTimeB(ov, i) {
  const b = ov.b, guess = ov.rows[i - ov.i0], sel = bLap();
  const pa = D.posIdx[i];
  if (pa < 0 || b.posIdx[guess] < 0) return b.t[guess];
  const lat0 = D.lat[pa], lon0 = D.lon[pa], kx = 111320 * Math.cos(lat0 * Math.PI / 180), ky = 110540;
  const xy = (j) => [(b.lon[j] - lon0) * kx, (b.lat[j] - lat0) * ky]; // A のコマを原点にした m
  // 探す範囲の、位置が記録された行(posIdx が自分自身の行)を順に
  const j0 = upperBound(b.t, sel.start), j1 = upperBound(b.t, sel.end);
  // まず前後 SYNC_SEARCH_M。いちばん近い点が範囲の端なら、その先にもっと近い点があるかもしれないので、端でなくなるまでそちらへ広げる
  // (コースアウトや迂回で、距離の割合の当たりが大きく外れたとき。最初からラップ全体を探すと、ヘアピンや並走する区間の別の場所に合うことがある)
  let lo = guess, hi = guess, loLim = SYNC_SEARCH_M, hiLim = SYNC_SEARCH_M, bestT = b.t[guess];
  for (;;) {
    while (lo > j0 && b.cum[guess] - b.cum[lo] < loLim) lo--;
    while (hi < j1 - 1 && b.cum[hi] - b.cum[guess] < hiLim) hi++;
    let best = Infinity, bestJ = -1, first = -1, last = -1, prev = -1, pp = null;
    for (let j = lo; j <= hi; j++) {
      if (b.posIdx[j] !== j) continue;
      if (first < 0) first = j;
      last = j;
      const q = xy(j);
      if (prev >= 0) { // 線分 prev → j の上で、原点にいちばん近い点
        const dx = q[0] - pp[0], dy = q[1] - pp[1], len2 = dx * dx + dy * dy;
        const u = len2 > 0 ? Math.max(0, Math.min(1, -(pp[0] * dx + pp[1] * dy) / len2)) : 0;
        const ex = pp[0] + dx * u, ey = pp[1] + dy * u, d2 = ex * ex + ey * ey;
        if (d2 < best) { best = d2; bestT = b.t[prev] + (b.t[j] - b.t[prev]) * u; bestJ = u < 0.5 ? prev : j; }
      } else { const d2 = q[0] * q[0] + q[1] * q[1]; if (d2 < best) { best = d2; bestT = b.t[j]; bestJ = j; } }
      prev = j; pp = q;
    }
    if (bestJ >= 0 && bestJ === first && lo > j0) loLim += SYNC_SEARCH_M;
    else if (bestJ >= 0 && bestJ === last && hi < j1 - 1) hiLim += SYNC_SEARCH_M;
    else break;
  }
  return bestT;
}
// SYNC+: いまの再生位置に置く
function syncAdd() {
  const ov = lapOverlay();
  if (!ov) return;
  const i = Math.max(ov.i0, Math.min(ov.i1 - 1, upperBound(D.t, T) - 1));
  syncPts = syncPts.filter((p) => Math.abs(p.t - T) > SYNC_NEAR);
  syncPts.push({ t: T, r: syncTimeB(ov, i) });
  syncPts.sort((a, b) => a.t - b.t);
  syncChanged();
}
// SYNC−: 再生位置にいちばん近いもの(前後どちらでも)を消す
function syncDel() {
  if (!syncPts.length) return;
  let k = 0;
  for (let i = 1; i < syncPts.length; i++) if (Math.abs(syncPts[i].t - T) < Math.abs(syncPts[k].t - T)) k = i;
  syncPts.splice(k, 1);
  syncChanged();
}
// グラフに B のラップを重ねるための対応: A の今のラップの各行 → 同じ地点(走行距離の割合)にいる B の行
function lapOverlay() {
  if (!circuitOn || !D || !D.lap) return null;
  const b = BD(), sel = bLap(), cur = D.lap.laps[curLap];
  if (!sel || !cur || sel === cur) return null;
  const pa = lapProfile(D, cur), pb = lapProfile(b, sel);
  if (!pa || !pb) return null;
  const rows = new Int32Array(pa.fr.length);
  for (let k = 0, j = 0; k < rows.length; k++) { while (j < pb.fr.length - 1 && pb.fr[j] < pa.fr[k]) j++; rows[k] = pb.i0 + j; }
  return { i0: pa.i0, i1: pa.i1, rows, b };
}

function lapIndexAt(t) {
  if (!D || !D.lap) return -1;
  const laps = D.lap.laps;
  for (let k = 0; k < laps.length; k++) if (t >= laps[k].start && t < laps[k].end) return k;
  return -1;
}
// 時刻 t のラップ。どのラップにも入っていなければ、そのあと最初に始まるラップ(無ければ最後のラップ)
function lapNear(t) {
  if (!D || !D.lap || !D.lap.laps.length) return -1;
  const laps = D.lap.laps, k = lapIndexAt(t);
  if (k >= 0) return k;
  const next = laps.findIndex((l) => l.start >= t);
  return next >= 0 ? next : laps.length - 1;
}
// A で選んでいるラップ(サーキットモードで周回があるとき。それ以外は -1)。再生位置から決めるのではなく、選んだものを持つ
// (ラップの終わり = 次のラップの始まりの時刻で止まっても、選んだラップのまま)
let curLap = -1;
// A のラップを選ぶ: 表示範囲をそのラップにして、頭(t を渡せばその時刻)へ
function selectLapA(k, t) {
  if (!D || !D.lap || !D.lap.laps[k]) return;
  if (!circuitOn) { setTime(t === undefined ? D.lap.laps[k].start : t); return; } // サーキットモードでなければ、頭へ移るだけ
  curLap = k;
  clearSync();
  updateView();
  CZ = null;
  T = t === undefined ? V.t0 : Math.min(V.t1, Math.max(V.t0, t));
  updateLapRows();
  drawLaps();
  layoutChart();
  show(T);
}
const lapRenderer = L.canvas({ padding: 0.5 }); // 描き直すたびにキャンバスが増えないよう共有する
function paintLap(d, l, opts) {
  const i0 = upperBound(d.t, l.start), i1 = upperBound(d.t, l.end);
  const renderer = lapRenderer;
  if (opts.casing) { // 縁取り。途切れの区間は結ばない
    let seg = [], last = -1;
    const emit = () => { if (seg.length > 1) L.polyline(seg, { color: opts.casingColor || '#000', weight: opts.casing, opacity: opts.casingOpacity || 0.6, renderer, interactive: false }).addTo(lapLayer); seg = []; };
    for (let i = i0; i < i1; i++) {
      if (!d.valid[i]) continue;
      if (last >= 0 && d.t[i] - d.t[last] > GAP_MIN) emit();
      if (!seg.length || d.t[i] - d.t[last] >= 1 / trackHz - 1e-6) { seg.push([d.lat[i], d.lon[i]]); last = i; }
    }
    emit();
  }
  let run = null, prev = -1;
  const flush = () => {
    if (run && run.pts.length > 1) {
      const dash = DECEL_DASH[run.bin];
      L.polyline(run.pts, { color: opts.ref ? LAP_COLOR_R : LAP_COLOR, weight: opts.weight, opacity: opts.opacity, renderer, interactive: false,
        ...(dash ? { dashArray: `${opts.weight * dash[0]} ${opts.weight * dash[1]}`, lineCap: 'butt' } : {}) }).addTo(lapLayer);
    }
    run = null;
  };
  const step = 1 / trackHz; // 画面上部の「軌跡の細かさ」に従う
  let lastT = -1e9;
  for (let i = i0; i < i1; i++) {
    if (!d.valid[i] || d.t[i] - lastT < step - 1e-6) continue;
    lastT = d.t[i];
    const bin = decelLevel(accelAt(d, i)); // 減速の段階(0 = 実線)。同じ段階が続く間は 1 本の線にまとめる
    const pt = [d.lat[i], d.lon[i]];
    if (prev >= 0 && d.t[i] - d.t[prev] > GAP_MIN) { flush(); }
    if (run && run.bin === bin) run.pts.push(pt);
    else { const last = run ? run.pts[run.pts.length - 1] : null; flush(); run = { bin, pts: last ? [last, pt] : [pt] }; }
    prev = i;
  }
  flush();
}
function drawLaps() {
  lapLayer.clearLayers();
  if (!D || !D.lap || !circuitOn) return;
  const sel = bLap();
  if (sel) paintLap(BD(), sel, { weight: 2.5, opacity: 1, ref: true }); // B のラップ: A と同じ細さ、縁取りなし(先に描くので A の下になる)
  const cur = D.lap.laps[curLap];
  if (cur) paintLap(D, cur, { weight: 2.5, opacity: 1 });  // A のラップ: 細く不透明で上に重ねる
}
// ラップ表の「差」: A で選んでいるラップのタイムとの差(A の表も B の表も)。A で選んでいないとき(サーキットモードを外したとき)は、その表のベストとの差
function lapDiff(d, l) {
  if (l.outlier) return '参考';
  const ref = D && D.lap && D.lap.laps[curLap] ? D.lap.laps[curLap] : d.lap.best;
  if (!ref) return '';
  const v = l.time - ref.time;
  return `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(3)}`;
}
// 差の欄に入れる: 遅い(+)は赤、速い(−)は青。ちょうど 0 と「参考」は色を付けない
function setLapDiff(row, d, l) {
  const el = row.querySelector('.diff'), text = lapDiff(d, l), zero = /^.0\.000$/.test(text);
  el.textContent = text;
  el.classList.toggle('plus', text[0] === '+' && !zero);
  el.classList.toggle('minus', text[0] === '−' && !zero);
}
function updateLapRows() {
  updateSyncButtons();
  if (!D) return;
  const b = BD();
  [...$('lapsA').children].forEach((row, k) => { row.classList.toggle('cur', k === curLap); setLapDiff(row, D, D.lap.laps[k]); });
  [...$('lapsB').children].forEach((row, k) => { row.classList.toggle('sel', !!b.lap && k === b.lap.sel); setLapDiff(row, b, b.lap.laps[k]); });
}
// B のラップを選ぶ(もう一度で外す)
function setSelLap(k) {
  const b = BD();
  if (!b || !b.lap) return;
  b.lap.sel = b.lap.sel === k ? -1 : k;
  clearSync();
  updateLapRows();
  drawLaps();
  layoutChart();
  show(T);
}
const fmtLap = (s) => `${Math.floor(s / 60)}:${(s % 60).toFixed(3).padStart(6, '0')}`;
// ラップ表を片側ぶん作る。side = 'A' / 'B'、d = その側のログ
function renderLaps(side, d) {
  const box = $('laps' + side), head = $('lapshead' + side), sum = $('lapsum' + side);
  box.textContent = '';
  head.textContent = '';
  if (!d || !d.lap) {
    sum.textContent = d ? '周回を検出できませんでした' : '--';
    return;
  }
  const r = d.lap, sc = d.sectors;
  const nsec = sc ? sc.marks.length + 1 : 0;
  sum.textContent = `${r.laps.length} 周 / ベスト ${r.best ? fmtLap(r.best.time) : '--'} / 平均 ${fmtLap(r.avg)}` +
    (sc && isFinite(sc.ideal) ? ` / 理論ベスト ${fmtLap(sc.ideal)}` : '') + ` / 計測ライン: ${r.gate.fromA ? 'A と同じ' : r.gate.placed ? '手動' : d.circuit && r.gate.manual ? d.circuit.name : '自動'}`;
  // 列: 周 / タイム / A で選んだラップとの差 / セクター 1..n
  const cols = `3em 6.5em 5.5em${' 5.5em'.repeat(nsec)}`;
  head.style.setProperty('--cols', cols);
  box.style.setProperty('--cols', cols);
  head.innerHTML = `<span>周</span><span>タイム</span><span title="A で選んでいるラップとのタイムの差(+ = そのラップの方が遅い)">差</span>${Array.from({ length: nsec }, (_, j) => `<span>S${j + 1}</span>`).join('')}`;
  const fs = (v) => (isFinite(v) ? (v >= 60 ? fmtLap(v) : v.toFixed(3)) : '--');
  r.laps.forEach((l, i) => {
    const row = document.createElement('div');
    row.className = 'lap' + (l === r.best ? ' best' : '') + (l.outlier ? ' out' : '');
    const secs = sc ? sc.times[i].map((v, j) => `<span class="sec${!l.outlier && v === sc.best[j] ? ' sbest' : ''}">${fs(v)}</span>`).join('') : '';
    row.innerHTML = `<span>${i + 1}</span><span>${fmtLap(l.time)}</span><span class="diff"></span>${secs}`;
    setLapDiff(row, d, l);
    row.title = side === 'A' ? 'タップ / Enter: A のラップに選ぶ(このラップの頭へ)' : 'タップ / Enter: B のラップに選ぶ(もう一度で外す)';
    row.tabIndex = 0; // キーボードでも選べるようにする
    row.setAttribute('role', 'button');
    // A は選ぶとそのラップの頭へ行く(再生・グラフの範囲もそのラップになる)。B は選ぶだけ
    const pick = () => (side === 'A' ? selectLapA(i) : setSelLap(i));
    row.onclick = pick;
    row.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); pick(); } };
    box.appendChild(row);
  });
}
function updateLapInfo() {
  renderLaps('A', D);
  renderLaps('B', BD());
  $('nameA').textContent = D ? (D.demo ? 'デモ(合成データ)' : D.name) : '';
  $('nameB').textContent = DB ? DB.name : D ? 'A と同じ CSV' : '';
  $('closeB').hidden = !DB;
  updateLapRows();
}

// ---- 表示 ----
const RAMP = [[59, 107, 255], [50, 230, 120], [255, 208, 0], [255, 70, 70]];
function speedColor(v, vmax) {
  if (!isFinite(v)) v = 0;
  const f = Math.min(1, v / Math.max(vmax, 1)) * (RAMP.length - 1);
  const i = Math.min(RAMP.length - 2, Math.floor(f)), u = f - i;
  const c = RAMP[i].map((a, k) => Math.round(a + (RAMP[i + 1][k] - a) * u));
  return `rgb(${c[0]},${c[1]},${c[2]})`;
}

// 軌跡の細かさ(Hz)。25Hz のまま全点を描くと長いログで重いので、既定は 2Hz
let trackHz = 25;
const BINS = 24; // 速度の色段階。同じ段階が続く区間は 1 本の線にまとめる

function drawPath() {
  trackLayer.clearLayers();
  if (!D.nvalid) return;
  if (circuitOn && D.lap && D.lap.laps.length) { drawGate(); drawLaps(); return; } // サーキットモード: 現在 / 選択ラップだけ描く
  lapLayer.clearLayers();
  const renderer = L.canvas({ padding: 0.5 });
  const minDt = 1 / trackHz - 1e-6;
  const kept = [];
  const breaks = new Set(); // 途切れ(GAP_MIN 秒超)の直後の点。間引き後の間隔ではなく、元のデータで判定する
  let lastValid = -1;
  for (let i = 0; i < D.n; i++) {
    if (!D.valid[i] || D.t[i] < V.t0 || D.t[i] > V.t1) continue;
    if (lastValid < 0 || D.t[i] - D.t[lastValid] > GAP_MIN) {
      breaks.add(i);
      if (lastValid >= 0 && kept[kept.length - 1] !== lastValid) kept.push(lastValid); // 途切れの手前の点も残す
      kept.push(i);
    } else if (D.t[i] - D.t[kept[kept.length - 1]] >= minDt) {
      kept.push(i);
    }
    lastValid = i;
  }
  if (kept[kept.length - 1] !== lastValid) kept.push(lastValid);
  const binOf = (v) => Math.min(BINS - 1, Math.floor(Math.max(0, v) / Math.max(D.vmax, 1) * BINS));
  let run = null;
  const flush = () => {
    if (run && run.pts.length > 1) {
      const out = run.bin >= 100, bin = run.bin % 100;
      L.polyline(run.pts, out ? { color: '#6b7390', weight: 4, opacity: 0.55, renderer }
        : { color: speedColor((bin + 0.5) / BINS * D.vmax, D.vmax), weight: 5, opacity: 0.9, renderer }).addTo(trackLayer);
    }
    run = null;
  };
  for (let k = 1; k < kept.length; k++) {
    const p = kept[k - 1], i = kept[k];
    if (breaks.has(i)) { flush(); continue; } // 途切れた区間は実線で結ばない(下で点線の補完線を引く)
    const b = binOf(D.speed_kmh[i]) + (D.t[i] < V.c0 || D.t[i] > V.c1 ? 100 : 0);
    if (run && run.bin === b) {
      run.pts.push([D.lat[i], D.lon[i]]);
    } else {
      flush();
      run = { bin: b, pts: [[D.lat[p], D.lon[p]], [D.lat[i], D.lon[i]]] };
    }
  }
  flush();
  for (const g of D.gaps) { // 途切れ: 補完した道筋を点線で
    if (D.t[g.a] < V.t0 || D.t[g.b] > V.t1) continue;
    const est = gapInertial && g.inertial ? g.inertial : g.line;
    const how = gapInertial && g.inertial ? '慣性' : '直線';
    L.polyline(est.pts, { color: g.skipped ? '#8591b0' : '#ffb000', weight: 3, opacity: 0.9, dashArray: '6 8', renderer })
      .bindTooltip(g.skipped ? `GPS 途切れ ${g.dt.toFixed(0)} 秒(補完しない)` : `GPS 途切れ ${g.dt.toFixed(0)} 秒 / ${how}で補完 ${est.dist.toFixed(0)} m`)
      .addTo(trackLayer);
  }
  const s0 = kept[0], e = kept[kept.length - 1];
  L.circleMarker([D.lat[s0], D.lon[s0]], { radius: 6, color: '#fff', fillColor: '#32e678', fillOpacity: 1, weight: 2 }).bindTooltip('START').addTo(trackLayer);
  L.circleMarker([D.lat[e], D.lon[e]], { radius: 6, color: '#fff', fillColor: '#ff4646', fillOpacity: 1, weight: 2 }).bindTooltip('END').addTo(trackLayer);
  if (D.lap) drawGate();
}

// ---- ラップ表の高さ(上端の取っ手をドラッグ。ブラウザに覚えておく) ----
(function () {
  const panel = $('lappanel'), grip = $('lpresize');
  const DEF = 200, MIN = 60, MAP_MIN = 120; // px。MAP_MIN: ラップ表を高くしても地図に残す高さ
  // ウィンドウの高さの 7 割まで。ただし地図が MAP_MIN より低くならない範囲
  // (ウィンドウから上のバーと下の再生・グラフを引いた残りを、地図とラップ表で分け合う)
  const maxH = () => {
    // 幅の狭い画面はページ全体をスクロールするので、地図と分け合わない
    if (window.matchMedia('(max-width: 800px)').matches) return Math.max(MIN, window.innerHeight * 0.7);
    const room = window.innerHeight - document.querySelector('header').offsetHeight - document.querySelector('footer').offsetHeight - MAP_MIN;
    return Math.max(MIN, Math.min(window.innerHeight * 0.7, room));
  };
  let want = DEF; // 選んだ高さ。ウィンドウが低いときは表示だけ縮め、広げたらこの高さに戻す
  const clamp = (h) => Math.round(Math.min(maxH(), Math.max(MIN, h)));
  const show = (h) => { // 表示だけ変える(選んだ高さは変えない)
    panel.style.height = clamp(h) + 'px';
    map.invalidateSize(); // 地図の高さが変わる
  };
  const choose = (h) => { // 選んだ高さを変えて、覚える
    want = Math.max(MIN, Math.round(h));
    try { localStorage.setItem('lapPanelHeight', String(want)); } catch (e) { /* 無視 */ }
    show(want);
  };
  try { const v = +localStorage.getItem('lapPanelHeight'); if (v) want = Math.max(MIN, v); } catch (e) { /* 既定 */ }
  show(want);
  // ウィンドウの大きさや、上のバー・下の再生欄の高さ(ログを読むと変わる、幅が狭いと折り返す)が変わったら、上限に合わせ直す
  window.addEventListener('resize', () => show(want));
  if (window.ResizeObserver) {
    const ro = new ResizeObserver(() => show(want));
    ro.observe(document.querySelector('header')); ro.observe(document.querySelector('footer'));
  }
  let drag = null;
  grip.addEventListener('pointerdown', (e) => {
    e.preventDefault(); grip.setPointerCapture(e.pointerId); grip.classList.add('drag');
    drag = { y: e.clientY, h: panel.getBoundingClientRect().height, moved: false };
  });
  grip.addEventListener('pointermove', (e) => { // 上へドラッグ = 高く
    if (!drag || (!drag.moved && e.clientY === drag.y)) return;
    drag.moved = true;
    show(drag.h - (e.clientY - drag.y));
  });
  // 動かしたときだけ、今の表示の高さを選んだ高さにする(取っ手を押しただけでは、縮めて表示している高さで上書きしない)
  const end = () => {
    if (!drag) return;
    const moved = drag.moved;
    drag = null; grip.classList.remove('drag');
    if (moved) choose(panel.getBoundingClientRect().height);
  };
  grip.addEventListener('pointerup', end);
  grip.addEventListener('pointercancel', end);
  grip.addEventListener('dblclick', () => choose(DEF));
})();

// ---- 計測ラインを地図で指定する(軌跡の上を長押し / 右クリック → メニュー) ----
// スマホでも使えるよう、長押しを基本にする(Android は長押しで contextmenu、iPhone は Leaflet が長押しを contextmenu にする)
const LONG_PRESS_MS = 600, LONG_PRESS_MOVE = 8; // ミリ秒 / px。この間に指やマウスが動いたら地図の移動とみなす
function lapMenu(latlng) {
  if (!D || !D.nvalid) return;
  const box = document.createElement('div');
  box.className = 'mapmenu';
  const add = (label, fn) => {
    const b = document.createElement('button');
    b.textContent = label;
    b.onclick = () => { map.closePopup(); fn(); };
    box.appendChild(b);
  };
  add('ここを計測ラインにする', () => setManualGate(latlng));
  if (savedGate(D.name)) add(D.circuit ? `計測ラインを${D.circuit.name}の位置に戻す` : '計測ラインを自動検出に戻す', () => setManualGate(null));
  add('ここにセクターの区切りを置く', () => addSector(latlng));
  // 近くにある区切りは消せる(地図に出ている区切りの線から画面上で 30 px 以内の、最も近いもの)。
  // 線の中央ではなく線そのものからの距離で見る(拡大すると線が長くなり、端や番号の近くを押しても中央から 30 px を超える)。
  // 保存の並びで最初に当たったものを消すと、隣の区切りや、地図に出ていない区切り(ラップの中で通っていないもの)が消える
  const marks = savedSectors(D);
  const pt = map.latLngToContainerPoint(latlng);
  let near = null, nearPx = 30;
  for (const m of D.sectors ? D.sectors.marks : []) {
    const px = L.LineUtil.pointToSegmentDistance(pt, map.latLngToContainerPoint([m.gate.a.lat, m.gate.a.lon]), map.latLngToContainerPoint([m.gate.b.lat, m.gate.b.lon]));
    if (px < nearPx) { near = m; nearPx = px; }
  }
  if (near) {
    add('このセクターの区切りを消す', () => {
      // 保存済みのうち、その区切りから 10 m 以内のもの(以前の版で重ねて置けた分)も一緒に消す。
      // 地図に出ている区切り同士は 10 m 以上離れているので、ほかの区切りは消えない
      // 保存分はここで読み直す(メニューを開いたあとに変わっていても、古い一覧で上書きしない)
      storeSectors(D, savedSectors(D).filter((m) => haversine(m.lat, m.lon, near.lat, near.lon) >= SECTOR_MIN_DIST));
      computeSectors(D);
      applyLapChange();
    });
  }
  if (marks.length) add('セクターの区切りをすべて消す', () => { storeSectors(D, []); computeSectors(D); applyLapChange(); });
  // サーキットの区切りを置き直したり消したりしたログは、元の区切りに戻せる
  if (D.circuit && storeGet(sectorKey(D.name)) != null) add(`セクターの区切りを${D.circuit.name}の位置に戻す`, () => { storeDel(sectorKey(D.name)); computeSectors(D); applyLapChange(); });
  // 長押しを離したときのクリックで閉じないよう、地図のクリックでは閉じない(× か別の場所の長押しで閉じる)
  L.popup({ closeOnClick: false, autoClose: true, className: 'mapmenu-popup' }).setLatLng(latlng).setContent(box).openOn(map);
}
function setManualGate(latlng) {
  if (!D) return;
  if (latlng) {
    const r = Lap.gateAt(lapSrc(D), latlng.lat, latlng.lng);
    if (r.error) {
      $('notice').textContent = r.error === 'far' ? '計測ラインは軌跡の近く(30 m 以内)を長押ししてください' : 'その場所を 2 回以上通っていないため、ラップになりません';
      return;
    }
    storeSet(gateKey(D.name), JSON.stringify({ lat: r.gate.lat, lon: r.gate.lon }));
    detectLaps(D);
    if (!D.lap || !D.lap.gate.placed) { r.gate.placed = true; D.lap = lapStats(r); computeSectors(D); } // 念のため(保存はメモリにも落ちるので、普段はここに来ない。セクターも新しいラップで)
  } else {
    storeDel(gateKey(D.name));
    detectLaps(D);
  }
  $('notice').textContent = '';
  applyLapChange();
}
function addSector(latlng) {
  if (!D) return;
  if (!D.lap) { $('notice').textContent = 'ラップが無いログには、セクターを置けません'; return; }
  const r = Lap.gateAt(lapSrc(D), latlng.lat, latlng.lng);
  if (r.error === 'far') { $('notice').textContent = 'セクターの区切りは軌跡の近く(30 m 以内)を長押ししてください'; return; }
  const marks = savedSectors(D);
  const mark = { lat: r.gate.lat, lon: r.gate.lon };
  if (marks.some((m) => haversine(m.lat, m.lon, mark.lat, mark.lon) < SECTOR_MIN_DIST)) { $('notice').textContent = 'その場所には、すでにセクターの区切りがあります'; return; }
  marks.push(mark);
  storeSectors(D, marks);
  computeSectors(D);
  // 今置いた区切りが使われたかで判断する(以前に置いて使われなかった区切りが残っていても、関係なく)
  const used = D.sectors && D.sectors.marks.some((m) => m.lat === mark.lat && m.lon === mark.lon);
  $('notice').textContent = used ? '' : 'その場所はラップの中で通っていないため、セクターになりません';
  applyLapChange();
}
// ラップが変わったら、表示範囲・ラップ一覧・地図・グラフを作り直す
function applyLapChange() {
  syncB(); // A の計測ライン・区切りが変わったら、B も同じ場所で切り直す
  clearSync();
  updateLapInfo();
  updateLapButtons();
  curLap = circuitOn ? lapNear(T) : -1;
  updateView();
  CZ = null;
  setTime(Math.min(V.t1, Math.max(V.t0, T)));
  updateLapRows();
  if (D.nvalid) drawPath();
  layoutChart();
  show(T);
}
(function () {
  const mc = map.getContainer();
  // 1 回の長押しで、長押しのタイマーと contextmenu の両方が来ることがある。同じ押下の 2 つ目だけを捨てる
  // (時間で区切ると、続けて素早く開いたメニューまで捨ててしまう)
  let lp = null, opened = false; // opened: 今の押下で、長押しのタイマーがもうメニューを開いた
  const cancel = () => { if (lp) { clearTimeout(lp.timer); lp = null; } };
  mc.addEventListener('pointerdown', (e) => {
    cancel();
    opened = false;
    if (e.button !== 0 || e.target.closest('.leaflet-control, .leaflet-popup')) return;
    const at = map.mouseEventToLatLng(e);
    lp = { x: e.clientX, y: e.clientY, timer: setTimeout(() => { lp = null; opened = true; lapMenu(at); }, LONG_PRESS_MS) };
  });
  mc.addEventListener('pointermove', (e) => { if (lp && Math.hypot(e.clientX - lp.x, e.clientY - lp.y) > LONG_PRESS_MOVE) cancel(); });
  for (const t of ['pointerup', 'pointercancel', 'pointerleave']) mc.addEventListener(t, cancel);
  // 押下が終わったら「もう開いた」を消す(このあとキーボードのメニューキーなど、押下なしで来る contextmenu を捨てない)。
  // 地図の外で離しても届くよう、window で受ける
  for (const t of ['pointerup', 'pointercancel']) window.addEventListener(t, () => { opened = false; });
  map.on('contextmenu', (e) => { // 右クリック、スマホの長押し
    cancel(); // contextmenu が先に来たら、長押しのタイマーは止める
    if (!opened) lapMenu(e.latlng);
  });
})();

function drawGate() {
  if (D.lap) {
    const g = D.lap.gate;
    // スタートライン(自動検出)。黒地に白の破線でチェッカー風にして、軌跡の上でも目立たせる
    const ll = [[g.a.lat, g.a.lon], [g.b.lat, g.b.lon]];
    L.polyline(ll, { color: '#000', weight: 9, opacity: 1, interactive: false }).addTo(trackLayer);
    L.polyline(ll, { color: '#fff', weight: 6, opacity: 1, dashArray: '5 5' }).addTo(trackLayer);
  }
  if (D.sectors) { // セクターの区切り: 黄色の線と番号(区切り k = セクター k と k+1 の境目)
    D.sectors.marks.forEach((m, k) => {
      const g = m.gate;
      L.polyline([[g.a.lat, g.a.lon], [g.b.lat, g.b.lon]], { color: '#ffd400', weight: 4, opacity: 0.95, interactive: false }).addTo(trackLayer);
      L.marker([g.a.lat, g.a.lon], { interactive: false, keyboard: false,
        icon: L.divIcon({ className: 'secmark', html: `S${k + 1}|S${k + 2}`, iconSize: null }) }).addTo(trackLayer);
    });
  }
}

function drawTrack() {
  trackLayer.clearLayers(); lapLayer.clearLayers();
  removeCars();
  if (!D.nvalid) { $('notice').textContent = '位置(3D FIX)が取れていないログです。地図は表示できません'; return; }
  drawPath();
  remakeCars();
  fitTrack();
}
// コマを作り直す(B のログが変わると、B のコマの形 = 向きの有無も変わる)
function remakeCars() {
  removeCars();
  if (!D || !D.nvalid) return;
  marker = makeCar(false, D);
  refMarker = makeCar(true, BD());
  refMarker.getElement().style.display = 'none'; // B のラップを選んで、A のラップと並べられるときだけ出す
  sizeCar();
}

// コマ: 車体(半透明の箱 + 前へ伸ばした線 = 車体の向き)と位置の点。進行方向は軌跡の線で分かるので線では出さない。
// 車体の向きが推定できていないところは、箱を進行方向に向けて、線は出さない(線があれば車体の向き、と読める)。
// A のラップは薄い赤、B のラップは薄い青(軌跡の線の色と同じ系統)。方位が無いログは、向きを持たない丸で出す
const CAR_RGB = ['255,130,130', '130,195,255']; // [A, B]
const CAR_BAR_G = 1; // 札の前後 G / 左右 G の棒の端(±G)
function makeCar(ref, d) {
  const c = CAR_RGB[ref ? 1 : 0];
  const hasCar = d.hdg || d.hasHd;
  const car = hasCar ? `<svg class="arrow car" viewBox="-60 -60 120 120"><path class="car-line" stroke="rgba(${c},.9)" stroke-width="1.5" stroke-linecap="round"/>` +
    `<path class="car-box" fill="rgba(${c},.5)" stroke="rgba(${c},.9)" stroke-width="1" stroke-linejoin="round"/></svg>` : '';
  const dot = hasCar ? `<circle r="2" fill="rgb(${c})"/>` : `<circle r="6" fill="rgba(${c},.7)" stroke="#fff" stroke-width="1.5"/>`;
  const icon = L.divIcon({
    className: '', iconSize: [120, 120], iconAnchor: [60, 60],
    // 速度と G(合成)の札: 現在のラップはコマの右上、比較ラップは左下(2 台が並んでも重ならない)。
    // 前後 G は ±1G の棒でも出す(中央が 0、左へ赤 = 減速、右へ緑 = 加速)。ブレーキをかけ始める場所を見るため。
    // その下に左右 G の棒(水色。右へ = 右コーナー、左へ = 左コーナー)
    html: `<div class="arrows">${car}<svg class="arrow" viewBox="-60 -60 120 120">${dot}</svg><div class="carinfo ${ref ? 'ref' : 'cur'}" style="border-color:rgba(${c},.8)"><span class="ctext"></span><div class="cbar fb"><i></i></div><div class="cbar lr"><i></i></div></div></div>`,
  });
  return L.marker([D.lat[D.firstValid], D.lon[D.firstValid]], { icon, interactive: false, keyboard: false, zIndexOffset: ref ? 900 : 1000 }).addTo(map);
}
function removeCars() {
  if (marker) { map.removeLayer(marker); marker = null; }
  if (refMarker) { map.removeLayer(refMarker); refMarker = null; }
}
// 札の棒: 中央が 0、値が + なら右へ、− なら左へ伸ばす
function setCarBar(bar, v, pos, neg) {
  const ok = Number.isFinite(v), fill = bar.firstChild;
  bar.style.display = ok ? '' : 'none';
  if (!ok) return;
  const w = Math.min(1, Math.abs(v) / CAR_BAR_G) * 50;
  fill.style.width = w + '%';
  fill.style.left = (v >= 0 ? 50 : 50 - w) + '%';
  fill.style.background = v >= 0 ? pos : neg;
}
// コマをログ d の位置 pi に置き、車体を行 i の向きに回す
function placeCar(m, d, pi, i) {
  const ll = [d.lat[pi], d.lon[pi]];
  m.setLatLng(ll);
  const el = m.getElement(), car = el?.querySelector('.car'), info = el?.querySelector('.carinfo');
  if (info) {
    const v = d.fix[i] === 3 && Number.isFinite(d.speed_kmh[i]) ? `${Math.round(d.speed_kmh[i])} km/h` : '-- km/h';
    info.querySelector('.ctext').textContent = d.hasG && Number.isFinite(d.dynG[i]) ? `${v}  ${d.dynG[i].toFixed(2)} G` : v; // 数字は合成 G(右パネルの G と同じ)
    setCarBar(info.querySelector('.cbar.fb'), d.fb[i], '#32e678', '#ff4646'); // 前後 G(+ = 加速)
    setCarBar(info.querySelector('.cbar.lr'), d.lr[i], '#00cdff', '#00cdff'); // 左右 G(+ = 右向きの加速度 = 右コーナー)
  }
  if (car) {
    const body = d.hdg ? d.hdg.body[i] : NaN;
    const b = isFinite(body) ? body : d.hasHd ? d.hd[i] : NaN; // 車体の向きが無ければ進行方向
    car.style.display = isFinite(b) ? '' : 'none';
    if (isFinite(b)) car.style.transform = `rotate(${b}deg)`;
    car.querySelector('.car-line').style.display = isFinite(body) ? '' : 'none';
  }
  return ll;
}
// B のラップのコマを置く行(B のログの行。無いときは -1)。直前に通った計測ライン / セクターの区切りをゼロ点にして、
// そこからの経過時間と同じだけ、B のラップが同じラインから進んだ位置。区切りを通るたびに並び直すので、セクターごとの差が見える。
// 出さないのは、B のラップ = A のラップのときと、並べた位置が B のラップのゴールを過ぎたとき。後者は時刻ごとに決めるので、
// いったん消えても、次の区切りで並び直した位置がゴールの手前なら、また出る(そのセクターの比較はできるので、消したままにしない)
// 「B をセクターごとに並べ直す」を外すと、ゼロ点は計測ライン(ラップの頭)だけになり、ラップ全体での差がそのまま位置の差に出る
let ghostBySector = true;
// 時刻 t(A のログ)に並べる B のログの時刻。並べる相手が無いときは NaN
function refTimeAt(t) {
  if (!circuitOn || !D || !D.lap) return NaN;
  const b = BD(), sel = bLap(), cur = D.lap.laps[curLap];
  if (!sel || !cur || sel === cur) return NaN;
  let t0 = cur.start, r0 = sel.start;
  const bm = b.sectors ? b.sectors.marks : [];
  for (const m of ghostBySector && D.sectors ? D.sectors.marks : []) { // 両方のラップが通った区切りのうち、A のラップで最後に通ったもの
    const mb = b === D ? m : bm.find((x) => x.lat === m.lat && x.lon === m.lon); // 別の CSV でも、区切りの場所は A と同じ(syncB)
    if (!mb) continue;
    const a = m.at[curLap], rb = mb.at[b.lap.sel];
    if (isFinite(a) && isFinite(rb) && a <= t && a >= t0) { t0 = a; r0 = rb; }
  }
  for (const p of syncPts) if (p.t <= t && p.t >= t0) { t0 = p.t; r0 = p.r; } // SYNC ポイントが、いちばん最後のゼロ点なら、そこから
  return r0 + (t - t0);
}
function refIndexAt(t) {
  const tr = refTimeAt(t);
  if (!isFinite(tr) || tr > bLap().end) return -1;
  const bt = BD().t, j = Math.max(0, upperBound(bt, tr) - 1);
  return j + 1 < bt.length && bt[j + 1] - tr < tr - bt[j] ? j + 1 : j; // 時刻がいちばん近い行(手前の行に寄せると、B のコマがいつも少し後ろになる)
}

// 車体の箱を、地図の縮尺で実車くらいの大きさ(長さ 4.5 m、幅 1.8 m)にする。小さくなりすぎるときは見える大きさで止める。
// 車体の向きの線は、箱の先から一定の長さだけ伸ばす
const CAR_LEN = 4.5, CAR_WIDTH = 1.8, CAR_MIN_PX = 8, LINE_PX = 46;
function sizeCar() {
  for (const m of [marker, refMarker]) {
    const el = m && m.getElement();
    if (!el) continue;
    const lat = m.getLatLng().lat;
    const mPerPx = 40075016.686 * Math.cos(lat * Math.PI / 180) / 2 ** (map.getZoom() + 8);
    const k = Math.max(1, CAR_MIN_PX / (CAR_LEN / mPerPx)); // 小さすぎるときの拡大率(縦横比は保つ)
    const l = CAR_LEN / mPerPx * k / 2, w = CAR_WIDTH / mPerPx * k / 2, nose = Math.min(w, l * 0.3);
    const f = (v) => v.toFixed(1);
    el.querySelector('.car-box')?.setAttribute('d', `M0 ${f(-l)} L${f(w)} ${f(-l + nose)} L${f(w)} ${f(l)} L${f(-w)} ${f(l)} L${f(-w)} ${f(-l + nose)} Z`);
    el.querySelector('.car-line')?.setAttribute('d', `M0 ${f(-l)} L0 ${f(-l - LINE_PX)}`);
  }
}
map.on('zoom', sizeCar);

function clearView() {
  map.closePopup();
  updateLapButtons();
  trackLayer.clearLayers(); lapLayer.clearLayers();
  removeCars();
  for (const id of ['delta', 'g', 'acc', 'hdg', 'alt', 'gps', 'hacc', 'yaw', 'batt', 'clock', 'body', 'slip', 'crate']) $(id).textContent = '--';
  $('speed').firstChild.nodeValue = '--';
  $('gbar').style.width = '0';
  $('dist').textContent = '--'; $('fblr').textContent = '--'; $('gapinfo').textContent = '--'; $('stillinfo').textContent = '--';
  $('pos').textContent = '0:00 / 0:00';
  updateLapInfo();
  $('seek').min = 0; $('seek').max = 0; $('seek').value = 0;
  setVmax('-- km/h');
  layoutChart();
  drawCursor(0);
  drawBall(0);
}

function fitTrack() {
  const ll = [];
  for (let i = 0; i < D.n; i++) if (D.valid[i] && D.t[i] >= V.c0 && D.t[i] <= V.c1) ll.push([D.lat[i], D.lon[i]]);
  if (ll.length) map.fitBounds(L.latLngBounds(ll), { padding: [40, 40], maxZoom: 20 });
}

// 欠測(NaN)は「NaN」と出さずに「--」にする
const fnum = (v, digits, unit = '') => (Number.isFinite(v) ? v.toFixed(digits) + unit : '--');
const fmtKm = (m) => (m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(2)} km`);
const signed = (v) => (v >= 0 ? '+' : '−') + Math.abs(v).toFixed(2);
const fmtT = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
function jst(utc) {
  const m = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)/.exec(utc);
  if (!m || +m[1] < 2020) return null;
  const t = new Date(Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]) + 9 * 3600e3);
  return t.toISOString().slice(0, 19).replace('T', ' ') + ' JST';
}

function upperBound(arr, x) { let lo = 0, hi = arr.length; while (lo < hi) { const m = (lo + hi) >> 1; if (arr[m] <= x) lo = m + 1; else hi = m; } return lo; }

function show(T) {
  if (!D) return;
  followChart(T);
  const i = Math.max(0, upperBound(D.t, T) - 1);
  const pi = D.posIdx[i] >= 0 ? D.posIdx[i] : D.firstValid; // FIX 前は最初の有効位置に置く
  const fix3 = D.fix[i] === 3;
  $('speed').firstChild.nodeValue = fix3 && Number.isFinite(D.speed_kmh[i]) ? Math.round(D.speed_kmh[i]) : '--';
  $('clock').textContent = jst(D.utc[i]) || '--';
  $('g').textContent = D.hasG ? fnum(D.dynG[i], 2, ' G') : '--';
  $('dist').textContent = `${fmtKm(D.cum[i])} / ${fmtKm(D.distance)}`;
  const dl = circuitOn ? ensureDelta() : null;
  // B との差: セクターごとに 0 に戻す設定で区切りがあれば「このセクターの中での差 / ラップの頭からの差」、無ければラップの頭からの差
  const fd = (v) => `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(3)} s`;
  const bases = dl ? deltaBases(dl) : [];
  const di = dl ? deltaRow(i) : i;
  $('delta').textContent = dl && isFinite(dl.arr[di]) ? (bases.length ? `${fd(deltaIn(dl, bases, di))} (周 ${fd(dl.arr[di])})` : fd(dl.arr[di])) : '--';
  $('fblr').textContent = isFinite(D.fb[i]) ? `${signed(D.fb[i])} / ${signed(D.lr[i])} G` : '--';
  drawBall(i);
  $('gbar').style.width = D.hasG && Number.isFinite(D.dynG[i]) ? Math.min(100, D.dynG[i] / Math.max(1.5, D.gmax) * 100) + '%' : '0';
  $('acc').textContent = `${fnum(D.acc_x[i], 2)} / ${fnum(D.acc_y[i], 2)} / ${fnum(D.acc_z[i], 2)}`;
  $('alt').textContent = fix3 ? fnum(D.alt_m[i], 0, ' m') : '--';
  const sats = Number.isFinite(D.sats[i]) ? D.sats[i] : '--';
  $('gps').textContent = fix3 ? `3D FIX ${sats} 衛星` : D.fix[i] === 2 ? `2D FIX ${sats} 衛星` : 'FIX なし';
  $('hacc').textContent = fix3 ? fnum(D.hacc_m[i], 1, ' m') : '--';
  // ヨーレート: 車体の向きが推定できたら、その変化(バイアス補正済み、時計回り = 右 +)。できなければ生の gyro_z
  const H = D.hdg;
  $('yaw').textContent = H ? fnum(H.bodyRate[i], 1, ' °/s') : fnum(D.gyro_z[i], 1, ' °/s(生)');
  $('crate').textContent = H ? fnum(H.courseRate[i], 1, ' °/s') : '--';
  $('body').textContent = H && isFinite(H.body[i]) ? `${Math.round(H.body[i])}°` : '--';
  if (H && isFinite(H.slip[i])) {
    const sl = H.slip[i], cr = H.courseRate[i];
    // コーナー中(進行方向が 3°/s 以上変化)は、車体がコーナーの内側 / 外側どちらを向いているかも出す
    const side = isFinite(cr) && Math.abs(cr) >= 3 ? (Math.sign(sl) === Math.sign(cr) ? ' 内向き' : ' 外向き') : '';
    $('slip').textContent = `${sl >= 0 ? '右' : '左'} ${Math.abs(sl).toFixed(1)}°${side}`;
  } else $('slip').textContent = '--';
  $('slip').title = H ? '' : D.hdgWhy;
  const braw = D.battRaw[i];
  $('batt').textContent = braw === '' || !isFinite(+braw) ? '--' : braw.includes('.') ? `${(+braw).toFixed(1)} V` : `${braw} %` + (D.charging[i] ? ' 充電中' : '');
  const heading = D.hd[i];
  $('hdg').textContent = fix3 && D.hasHd ? `${Math.round(heading)}°` : '--';
  $('pos').textContent = `${fmtT(T - V.t0)} / ${fmtT(V.t1 - V.t0)}`;
  $('seek').value = T;
  if (marker && pi >= 0) {
    const ll = placeCar(marker, D, pi, i);
    if ($('follow').checked && !map.getBounds().pad(-0.3).contains(ll)) map.panTo(ll, { animate: false });
  }
  if (refMarker) {
    const b = BD(), ri = refIndexAt(T), rpi = ri >= 0 ? b.posIdx[ri] : -1;
    refMarker.getElement().style.display = rpi >= 0 ? '' : 'none';
    if (rpi >= 0) placeCar(refMarker, b, rpi, ri);
  }
  drawCursor(T);
}

// ---- G ボール(体が感じる G。上 = 減速、下 = 加速、右 = 左コーナー、左 = 右コーナー。直近 1.5 秒の軌跡つき) ----
// 加速度(前後 fb: + = 加速、左右 lr: + = 右向き)の逆向きに描く。ボウルの中のボールと同じ動き
const ballCv = $('ball'), bctx = ballCv.getContext('2d');
const BALL_MAX_G = 2; // G ボールの外周
function drawBall(i) {
  const dpr = window.devicePixelRatio || 1;
  const size = Math.round(ballCv.clientWidth * dpr);
  if (size && ballCv.width !== size) { ballCv.width = size; ballCv.height = size; }
  const W = ballCv.width, c = W / 2, R = W / 2 - 4 * dpr, scale = R / BALL_MAX_G;
  bctx.clearRect(0, 0, W, W);
  bctx.lineWidth = dpr;
  bctx.strokeStyle = '#26304d'; // 外周 = 2G
  bctx.beginPath(); bctx.arc(c, c, BALL_MAX_G * scale, 0, 2 * Math.PI); bctx.stroke();
  bctx.strokeStyle = 'rgba(255,70,70,.35)'; // 1G(薄い線)
  bctx.beginPath(); bctx.arc(c, c, scale, 0, 2 * Math.PI); bctx.stroke();
  bctx.strokeStyle = '#26304d';
  bctx.beginPath(); bctx.moveTo(c, c - R); bctx.lineTo(c, c + R); bctx.moveTo(c - R, c); bctx.lineTo(c + R, c); bctx.stroke();
  if (!D || !isFinite(D.fb[i])) return;
  for (let j = i; j >= 0 && D.t[i] - D.t[j] < 1.5; j -= 2) {
    if (!isFinite(D.fb[j])) continue;
    bctx.fillStyle = `rgba(0,205,255,${0.6 * (1 - (D.t[i] - D.t[j]) / 1.5)})`;
    bctx.beginPath(); bctx.arc(c - D.lr[j] * scale, c + D.fb[j] * scale, 2.5 * dpr, 0, 2 * Math.PI); bctx.fill();
  }
  bctx.fillStyle = D.dynG[i] > 1 ? '#ff4646' : '#00cdff';
  bctx.strokeStyle = '#fff'; bctx.lineWidth = 2 * dpr;
  bctx.beginPath(); bctx.arc(c - D.lr[i] * scale, c + D.fb[i] * scale, 6 * dpr, 0, 2 * Math.PI); bctx.fill(); bctx.stroke();
}

// ---- グラフ(速度 + G。クリック / ドラッグでシーク) ----
const cv = $('chart'), ctx = cv.getContext('2d');
let base = null; // 背景(データ部分)のキャッシュ
// チャートの表示範囲(ズーム)。null = 表示範囲(V)全体
let CZ = null;
function chartRange() {
  if (!CZ) return { t0: V.t0, t1: V.t1 };
  const span = Math.min(V.t1 - V.t0, CZ.t1 - CZ.t0);
  const t0 = Math.min(V.t1 - span, Math.max(V.t0, CZ.t0));
  return { t0, t1: t0 + span };
}
function zoomChart(factor, anchorT) {
  if (!D) return;
  const R = chartRange(), span = R.t1 - R.t0, full = V.t1 - V.t0;
  const ns = Math.min(full, Math.max(5, span * factor));
  if (ns >= full - 1e-6) { CZ = null; } else {
    const f = (anchorT - R.t0) / span; // アンカーの画面上の位置は保つ
    const t0 = Math.min(V.t1 - ns, Math.max(V.t0, anchorT - f * ns));
    CZ = { t0, t1: t0 + ns };
  }
  layoutChart(); drawCursor(T);
}
function panChart(dt) {
  if (!D || !CZ) return;
  const R = chartRange(), span = R.t1 - R.t0;
  const t0 = Math.min(V.t1 - span, Math.max(V.t0, R.t0 + dt));
  CZ = { t0, t1: t0 + span };
  layoutChart(); drawCursor(T);
}
function layoutChart() {
  const dpr = window.devicePixelRatio || 1;
  const w = cv.clientWidth, h = cv.clientHeight;
  cv.width = w * dpr; cv.height = h * dpr;
  base = document.createElement('canvas'); base.width = cv.width; base.height = cv.height;
  const c = base.getContext('2d');
  c.scale(dpr, dpr);
  if (!D) { updateScrollbar(); return; }
  const R = chartRange();
  const padL = 40, padR = 8, sw = w - padL - padR, span = Math.max(1e-6, R.t1 - R.t0);
  const xOf = (t) => padL + ((t - R.t0) / span) * sw;
  const delta = circuitOn ? ensureDelta() : null;
  // 出す段(上から順)。入 / 切はグラフの上のボタン。Δ は B のラップを選んでいるとき、β は車体の向きを推定できたログだけ、
  // 前後 G・左右 G は G を前後 / 左右に分けられたログだけ
  const rows = ['v', 'g', 'f', 'l', 'd', 'b'].filter((k) => chartOn[k] && (k !== 'd' || delta) && (k !== 'b' || D.hdg) && ((k !== 'f' && k !== 'l') || D.hasAxes));
  const rowOf = (k) => rows.indexOf(k);
  const np = Math.max(1, rows.length), ph = h / np;
  const yTop = (k) => k * ph + 4, yBot = (k) => (k + 1) * ph - 4;
  const i0 = Math.max(0, upperBound(D.t, R.t0) - 1), i1 = Math.min(D.n, upperBound(D.t, R.t1) + 1);
  const stepV = Math.max(1, Math.floor((i1 - i0) / (w * 2)));
  const frame = (y0, y1, label, top, bottom) => {
    c.strokeStyle = '#26304d'; c.fillStyle = '#8591b0'; c.font = '11px sans-serif'; c.lineWidth = 1;
    c.beginPath(); c.moveTo(padL, y0); c.lineTo(w - padR, y0); c.moveTo(padL, y1); c.lineTo(w - padR, y1); c.stroke();
    // 段が低いと見出しが重なるので、入る分だけ出す(段の名前 > 上の目盛り > 下の目盛り)
    // 速度・G は label が空で、bottom が段の名前
    const rh = y1 - y0, lines = (label ? 1 : 0) + 1 + (bottom ? 1 : 0);
    if (rh >= lines * 13 - 1) {
      c.fillText(top, 2, y0 + 10);
      if (bottom) c.fillText(bottom, 2, y1 - 2);
      if (label) c.fillText(label, 2, (y0 + y1) / 2 + 4);
    } else if (!label && rh >= 25) { c.fillText(top, 2, y0 + 10); c.fillText(bottom, 2, y1 - 2); } // 2 行は入る
    else c.fillText(label || bottom || top, 2, (y0 + y1) / 2 + 4); // 名前だけ
  };
  // B のラップ(青)。A の今のラップの区間に、B のコマと同じ時刻どうしを重ねる: ある時刻の B の値は、そのとき地図の B のコマがいる場所の値。
  // ゼロ点(計測ライン、セクターの区切り、SYNC ポイント)で B を並べ直すと、グラフの B もそこで時刻がずれる(線はそこで切れる)。
  // B が先にゴールしたあとは、B の線は無い。A より先に描く(重なるところは A が上)
  const ovD = lapOverlay();
  const ov = ovD && { b: ovD.b, i0: ovD.i0, i1: ovD.i1, rows: Int32Array.from({ length: ovD.i1 - ovD.i0 }, (_, k) => refIndexAt(D.t[ovD.i0 + k])) };
  // B を並べ直す時刻(A のログ)。ここで B の線を切る
  const ovCuts = !ov ? [] : [...(ghostBySector && D.sectors ? D.sectors.marks.map((m) => m.at[curLap]) : []), ...syncPts.map((p) => p.t)].filter((t) => isFinite(t)).sort((a, b) => a - b);
  const plotB = (arr, yOf) => {
    if (!ov) return;
    c.strokeStyle = CHART_B; c.lineWidth = 1.5; c.beginPath();
    let started = false;
    let cut = 0, prev = -Infinity;
    for (let i = Math.max(ov.i0, i0); i < Math.min(ov.i1, i1); i += stepV) {
      const v = arr[ov.rows[i - ov.i0]];
      while (cut < ovCuts.length && ovCuts[cut] <= D.t[i]) { if (ovCuts[cut] > prev) started = false; cut++; } // 並べ直したところはつながない
      prev = D.t[i];
      if (!isFinite(v)) { started = false; continue; }
      const x = xOf(D.t[i]), y = yOf(v);
      if (!started) { c.moveTo(x, y); started = true; } else c.lineTo(x, y);
    }
    c.stroke();
  };
  // 山(と谷)の値を線のそばに書く。delta より大きく上下したところだけを山 / 谷とみなす(細かいぎざぎざは拾わない)。
  // at(n) = n 番目の点の [時刻, 値](値が無ければ NaN)。重なる数字は、大きい山(深い谷)を優先して残す
  const labelPeaks = (count, at, yOf, y0, y1, o, placed) => {
    const found = []; // [x, 値, 山か]
    let hi = -Infinity, hiT = 0, lo = Infinity, loT = 0, up = null, cut = 0; // up = null: まだ向きが決まっていない(範囲の端の値は、山 / 谷にしない)
    for (let n = 0; n < count; n++) {
      const [t, v] = at(n);
      if (!isFinite(v)) continue;
      while (o.cuts && cut < o.cuts.length && o.cuts[cut] <= t) { cut++; hi = -Infinity; lo = Infinity; up = null; } // B を並べ直したところの段差は、山 / 谷にしない
      if (v > hi) { hi = v; hiT = t; }
      if (v < lo) { lo = v; loT = t; }
      if (up !== false && v < hi - o.delta) { if (up !== null) found.push([xOf(hiT), hi, true]); up = false; lo = v; loT = t; }
      else if (up !== true && v > lo + o.delta) { if (o.mins && up !== null) found.push([xOf(loT), lo, false]); up = true; hi = v; hiT = t; }
    }
    c.font = '10px sans-serif'; c.fillStyle = o.color; c.textAlign = 'center';
    found.sort((a, b) => (a[2] === b[2] ? (a[2] ? b[1] - a[1] : a[1] - b[1]) : a[2] ? -1 : 1));
    for (const [x, v, isMax] of found) {
      const text = o.fmt(v), tw = c.measureText(text).width, above = isMax !== !!o.flip;
      const ty = Math.max(y0 + 9, Math.min(y1 - 2, yOf(v) + (above ? -4 : 11)));
      const rx = Math.max(padL + tw / 2, Math.min(w - padR - tw / 2, x));
      const box = [rx - tw / 2 - 2, ty - 9, rx + tw / 2 + 2, ty + 2];
      if (placed.some((q) => box[0] < q[2] && box[2] > q[0] && box[1] < q[3] && box[3] > q[1])) continue;
      placed.push(box);
      c.fillText(text, rx, ty);
    }
    c.textAlign = 'left';
  };
  const plot = (arr, arrB, y0, y1, max, color, label, unit, pk) => {
    frame(y0, y1, '', `${max.toFixed(max < 5 ? 1 : 0)}${unit}`, label);
    const yOf = (v) => y1 - Math.min(1, v / max) * (y1 - y0);
    if (arrB) plotB(arrB, yOf);
    c.strokeStyle = color; c.lineWidth = 1.5; c.beginPath();
    let started = false;
    let outside = null;
    for (let i = i0; i < i1; i += stepV) {
      const isOut = D.t[i] < V.c0 || D.t[i] > V.c1;
      if (outside !== null && isOut !== outside) { c.stroke(); c.beginPath(); started = false; }
      if (outside !== isOut) { c.strokeStyle = isOut ? '#4a526e' : color; outside = isOut; }
      // 間引くときも区間の最小・最大を残す(短いピークが消えないように)
      let lo = Infinity, hi = -Infinity;
      for (let j = i; j < Math.min(i1, i + stepV); j++) {
        const v = arr[j];
        if (isFinite(v)) { if (v < lo) lo = v; if (v > hi) hi = v; }
      }
      if (lo === Infinity) { started = false; continue; }
      const x = xOf(D.t[i]);
      if (!started) { c.moveTo(x, yOf(lo)); started = true; } else c.lineTo(x, yOf(lo));
      if (hi !== lo) c.lineTo(x, yOf(hi));
    }
    c.stroke();
    if (pk && y1 - y0 >= 30) { // 段が低すぎるときは書かない
      const placed = [];
      labelPeaks(i1 - i0, (n) => [D.t[i0 + n], arr[i0 + n]], yOf, y0, y1, { ...pk, color: '#ff9a9a' }, placed); // A: 山は上、谷は下
      if (arrB && ov && pk.b) { // B: 山は下、谷は上(A の数字と重なるときは出さない)
        const a = Math.max(ov.i0, i0), e = Math.min(ov.i1, i1);
        labelPeaks(e - a, (n) => [D.t[a + n], arrB[ov.rows[a + n - ov.i0]]], yOf, y0, y1, { ...pk, color: '#8fcaff', flip: true, cuts: ovCuts }, placed);
      }
    }
  };
  // 線の色は A = 赤、B = 青(どの段も同じ。段の中身は左の見出しで分かる)。目盛りは A と B の大きい方に合わせる
  const spOf = (d) => Float64Array.from({ length: d.n }, (_, i) => (d.fix[i] === 3 ? d.speed_kmh[i] : NaN));
  const vmax = ov ? Math.max(D.vmax, ov.b.vmax) : D.vmax;
  // G の目盛りは、いま見えている範囲の最大に合わせる(ログのどこかに大きな値が 1 つあると、ほかの区間が平らになって読めない)
  let gmax = 0;
  for (let i = i0; i < i1; i++) { const v = D.dynG[i]; if (v > gmax) gmax = v; }
  if (ov) for (let i = Math.max(ov.i0, i0); i < Math.min(ov.i1, i1); i++) { const v = ov.b.dynG[ov.rows[i - ov.i0]]; if (v > gmax) gmax = v; }
  const spA = spOf(D);
  if (rowOf('v') >= 0) plot(spA, ov && (ov.b === D ? spA : spOf(ov.b)), yTop(rowOf('v')), yBot(rowOf('v')), Math.max(10, Math.ceil(vmax / 10) * 10), CHART_A, '速度', 'km/h', { delta: 8, mins: true, b: true, fmt: (v) => v.toFixed(0) });
  if (rowOf('g') >= 0) plot(D.dynG, ov && ov.b.dynG, yTop(rowOf('g')), yBot(rowOf('g')), Math.max(0.5, Math.ceil(gmax * 4) / 4), CHART_A, 'G', 'G');
  // 前後 G(上 = 加速、下 = 減速)と左右 G(上 = 右コーナー、下 = 左コーナー)。中央が 0。目盛りは見えている範囲の大きさに合わせる
  const plotSigned = (k, arr, arrB, label) => {
    if (rowOf(k) < 0) return;
    let peak = 0;
    for (let i = i0; i < i1; i++) { const v = Math.abs(arr[i]); if (v > peak) peak = v; }
    if (ov && arrB) for (let i = Math.max(ov.i0, i0); i < Math.min(ov.i1, i1); i++) { const v = Math.abs(arrB[ov.rows[i - ov.i0]]); if (v > peak) peak = v; }
    const sc = Math.max(0.5, Math.ceil(peak * 2) / 2); // 0.5 G 刻み(左の見出しの幅に収まる桁数にする)
    const y0 = yTop(rowOf(k)), y1 = yBot(rowOf(k)), ym = (y0 + y1) / 2, half = (y1 - y0) / 2;
    frame(y0, y1, label, `+${sc.toFixed(1)}G`, `−${sc.toFixed(1)}G`);
    c.strokeStyle = '#4a526e'; c.lineWidth = 1; c.beginPath(); c.moveTo(padL, ym); c.lineTo(w - padR, ym); c.stroke();
    const yOf = (v) => ym - Math.max(-1, Math.min(1, v / sc)) * half;
    if (ov && arrB) plotB(arrB, yOf);
    c.strokeStyle = CHART_A; c.lineWidth = 1.5; c.beginPath();
    let started = false;
    for (let i = i0; i < i1; i += stepV) {
      let lo = Infinity, hi = -Infinity; // 間引いても短いピークを残す
      for (let j = i; j < Math.min(i1, i + stepV); j++) { const v = arr[j]; if (isFinite(v)) { if (v < lo) lo = v; if (v > hi) hi = v; } }
      if (lo === Infinity) { started = false; continue; }
      const x = xOf(D.t[i]);
      if (!started) { c.moveTo(x, yOf(lo)); started = true; } else c.lineTo(x, yOf(lo));
      if (hi !== lo) c.lineTo(x, yOf(hi));
    }
    c.stroke();
  };
  plotSigned('f', D.fb, ov && ov.b.hasAxes ? ov.b.fb : null, '前後');
  plotSigned('l', D.lr, ov && ov.b.hasAxes ? ov.b.lr : null, '左右');
  if (rowOf('d') >= 0) { // B のラップとの差。上 = 遅い(+)、下 = 速い(−)
    // 目盛りは、いま見えている範囲の差の大きさに合わせる(ログ全体の周に合わせると、差の小さい周どうしでは線が平らになって読めない)
    let peak = 0;
    // 見ているラップの行だけを使う(範囲の端に掛かる前後の周の行は、その周の差なので入れない)
    const inLap = (i) => D.t[i] > V.c0 && D.t[i] <= V.c1;
    const bases = deltaBases(delta); // セクターの区切りごとに 0 に戻す(設定による)
    for (let i = i0; i < i1; i++) { const v = Math.abs(deltaIn(delta, bases, i)); if (v > peak && inLap(i)) peak = v; }
    const sc = [0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 50, 100, 200, 500].find((v) => v >= peak * 1.05) || Math.ceil(peak / 500) * 500;
    const y0 = yTop(rowOf('d')), y1 = yBot(rowOf('d')), ym = (y0 + y1) / 2, half = (y1 - y0) / 2;
    frame(y0, y1, 'Δ', `+${sc < 1 ? sc.toFixed(1) : sc}s`, `−${sc < 1 ? sc.toFixed(1) : sc}s`);
    c.strokeStyle = '#4a526e'; c.beginPath(); c.moveTo(padL, ym); c.lineTo(w - padR, ym); c.stroke();
    c.lineWidth = 1.5;
    let px = null, py = null, pseg = -1;
    for (let i = i0; i < i1; i += stepV) {
      const seg = deltaSeg(bases, i), v = deltaIn(delta, bases, i, seg);
      if (!isFinite(v) || !inLap(i)) { px = null; continue; }
      if (seg !== pseg) { px = null; pseg = seg; } // 区切りで 0 に戻るところは、線をつながない
      const x = xOf(D.t[i]), y = ym - Math.max(-1, Math.min(1, v / sc)) * half;
      if (px !== null) { c.strokeStyle = v >= 0 ? '#ff7a7a' : '#5ee08a'; c.beginPath(); c.moveTo(px, py); c.lineTo(x, y); c.stroke(); }
      px = x; py = y;
    }
  }
  if (rowOf('b') >= 0) { // スリップアングル(車体 − 進行方向)。上 = 車体が右を向く、下 = 左。±SLIP_CHART_DEG を超える分は端に張り付ける
    const y0 = yTop(rowOf('b')), y1 = yBot(rowOf('b')), ym = (y0 + y1) / 2, sc = SLIP_CHART_DEG, half = (y1 - y0) / 2;
    frame(y0, y1, 'β', `右${sc}°`, `左${sc}°`);
    c.strokeStyle = '#4a526e'; c.lineWidth = 1; c.beginPath(); c.moveTo(padL, ym); c.lineTo(w - padR, ym); c.stroke();
    const yOf = (v) => ym - Math.max(-1, Math.min(1, v / sc)) * half;
    if (ov && ov.b.hdg) plotB(ov.b.hdg.slip, yOf);
    c.strokeStyle = CHART_A; c.lineWidth = 1.5; c.beginPath();
    let started = false;
    for (let i = i0; i < i1; i += stepV) {
      const x = xOf(D.t[i]);
      let lo = Infinity, hi = -Infinity; // 間引いても短いピークを残す
      const flush = () => {
        if (lo === Infinity) return;
        if (!started) { c.moveTo(x, yOf(lo)); started = true; } else c.lineTo(x, yOf(lo));
        if (hi !== lo) c.lineTo(x, yOf(hi));
        lo = Infinity; hi = -Infinity;
      };
      for (let j = i; j < Math.min(i1, i + stepV); j++) {
        const v = D.hdg.slip[j];
        if (isFinite(v)) { if (v < lo) lo = v; if (v > hi) hi = v; }
        else { flush(); started = false; } // 推定できない行で線を切る(間引きの 1 区切りの途中でも、またいでつながない)
      }
      flush();
    }
    c.stroke();
  }
  if (R.t0 < V.c0 || R.t1 > V.c1) { // 範囲外(グレーアウト)の背景
    c.fillStyle = 'rgba(133,145,176,.12)';
    const l = xOf(V.c0), r = xOf(V.c1);
    if (l > padL) c.fillRect(padL, 0, Math.min(l, w - padR) - padL, h);
    if (r < w - padR) c.fillRect(Math.max(padL, r), 0, w - padR - Math.max(padL, r), h);
  }
  if (D.lap && circuitOn) { // 周回の区切り
    c.strokeStyle = 'rgba(255,255,255,.25)'; c.lineWidth = 1; c.beginPath();
    for (const l of D.lap.laps) { if (l.start < R.t0 || l.start > R.t1) continue; const x = xOf(l.start); c.moveTo(x, 0); c.lineTo(x, h); }
    c.stroke();
    if (D.sectors && D.lap.laps[curLap]) { // 見ているラップのセクターの区切り(地図の区切りと同じ黄色)
      c.strokeStyle = 'rgba(255,212,0,.45)'; c.beginPath();
      for (const m of D.sectors.marks) { const t = m.at[curLap]; if (!isFinite(t) || t < R.t0 || t > R.t1) continue; const x = xOf(t); c.moveTo(x, 0); c.lineTo(x, h); }
      c.stroke();
      // いちばん上に、セクターの名前(Sector 1 = 計測ラインから最初の区切りまで)。区切りの右に書き、頭が左に切れていれば左端に
      const lap = D.lap.laps[curLap];
      // 番号はラップ表の S1, S2… と同じ(区切り k の先が Sector k + 2)。このラップで通らなかった区切りがあっても、番号は詰めない
      const starts = [{ t: lap.start, no: 1 }, ...D.sectors.marks.map((m, k) => ({ t: m.at[curLap], no: k + 2 })).filter((x) => isFinite(x.t) && x.t > lap.start && x.t < lap.end).sort((a, b) => a.t - b.t)];
      c.font = '10px sans-serif'; c.fillStyle = 'rgba(255,212,0,.9)';
      starts.forEach(({ t, no }, n) => {
        const end = n + 1 < starts.length ? starts[n + 1].t : lap.end;
        if (end <= R.t0 || t >= R.t1) return;
        const text = `Sector ${no}`, x = Math.max(padL, xOf(t)) + 4;
        if (x + c.measureText(text).width < Math.min(w - padR, xOf(end))) c.fillText(text, x, 10); // 入らないほど狭ければ書かない
      });
    }
    if (syncPts.length) { // SYNC ポイント(水色の破線)
      c.strokeStyle = 'rgba(0,205,255,.7)'; c.setLineDash([4, 4]); c.beginPath();
      for (const p of syncPts) { if (p.t < R.t0 || p.t > R.t1) continue; const x = xOf(p.t); c.moveTo(x, 0); c.lineTo(x, h); }
      c.stroke(); c.setLineDash([]);
    }
  }
  chartGeom = { padL, padR, w, R, rows: rows.map((k, n) => ({ k, y0: yTop(n), y1: yBot(n) })) };
  updateScrollbar();
}
let chartGeom = null;
// グラフの段の入 / 切(速度 v、合成 G g、前後 G f、左右 G l、B との差 d、スリップアングル b)。ブラウザに覚えておく
const chartOn = { v: true, g: true, f: true, l: true, d: true, b: true };
(function () {
  try { const o = JSON.parse(localStorage.getItem('chartRows')); for (const k in chartOn) if (o && typeof o[k] === 'boolean') chartOn[k] = o[k]; } catch (e) { /* 既定 */ }
  for (const k in chartOn) {
    const box = $('row' + k);
    box.checked = chartOn[k];
    box.onchange = () => {
      chartOn[k] = box.checked;
      try { localStorage.setItem('chartRows', JSON.stringify(chartOn)); } catch (e) { /* 無視 */ }
      layoutChart(); drawCursor(T);
    };
  }
})();
// ---- グラフの高さ(取っ手をドラッグ。ブラウザに覚えておく) ----
(function () {
  const grip = $('chresize');
  const DEF = 220, MIN = 80, MAP_MIN = 120; // px。MAP_MIN: グラフを高くしても地図に残す高さ(PC 幅)
  const narrow = () => window.matchMedia('(max-width: 800px)').matches; // スマホ幅はページ全体をスクロールするので、地図と分け合わない
  const maxH = () => {
    if (narrow()) return Math.max(MIN, window.innerHeight * 0.9);
    const rest = document.querySelector('footer').offsetHeight - cv.offsetHeight; // 再生ボタンなど、グラフ以外の高さ
    return Math.max(MIN, window.innerHeight - document.querySelector('header').offsetHeight - $('lappanel').offsetHeight - rest - MAP_MIN);
  };
  let want = DEF, ready = false;
  const apply = (h) => {
    cv.style.height = Math.round(Math.min(maxH(), Math.max(MIN, h))) + 'px';
    if (!ready) return; // 読み込みの最初(まだ再生位置などが無い)は高さだけ。グラフは init が描く
    layoutChart(); drawCursor(T);
    map.invalidateSize(); // 地図の高さが変わる
  };
  const choose = (h) => {
    want = Math.max(MIN, Math.round(h));
    try { localStorage.setItem('chartHeight', String(want)); } catch (e) { /* 無視 */ }
    apply(want);
  };
  try { const v = +localStorage.getItem('chartHeight'); if (v) want = Math.max(MIN, v); } catch (e) { /* 既定 */ }
  if (want !== DEF) apply(want);
  ready = true;
  window.addEventListener('resize', () => { if (want !== DEF || cv.offsetHeight !== DEF) apply(want); });
  let drag = null;
  grip.addEventListener('pointerdown', (e) => {
    e.preventDefault(); grip.setPointerCapture(e.pointerId); grip.classList.add('drag');
    drag = { y: e.clientY, h: cv.offsetHeight, moved: false, dir: narrow() ? 1 : -1 }; // PC 幅は取っ手が上にあるので、上へ = 高く
  });
  grip.addEventListener('pointermove', (e) => {
    if (!drag || (!drag.moved && e.clientY === drag.y)) return;
    drag.moved = true;
    apply(drag.h + (e.clientY - drag.y) * drag.dir);
  });
  const end = () => {
    if (!drag) return;
    const moved = drag.moved;
    drag = null; grip.classList.remove('drag');
    if (moved) choose(cv.offsetHeight);
  };
  grip.addEventListener('pointerup', end);
  grip.addEventListener('pointercancel', end);
  grip.addEventListener('dblclick', () => choose(DEF));
})();
const CHART_A = '#ff4646', CHART_B = '#46aaff'; // グラフの線: A = 赤、B = 青
const SLIP_CHART_DEG = 10; // グラフのスリップアングルの範囲(左右)
function drawCursor(T) {
  const dpr = window.devicePixelRatio || 1;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, cv.width, cv.height);
  if (base && base.width && base.height) ctx.drawImage(base, 0, 0); // 幅 0(まだ配置前)のキャンバスは描けない
  if (!D || !chartGeom) return;
  const { padL, padR, w, R } = chartGeom;
  if (T < R.t0 || T > R.t1) return;
  const x = (padL + ((T - R.t0) / Math.max(1e-6, R.t1 - R.t0)) * (w - padL - padR)) * dpr;
  ctx.fillStyle = '#fff'; ctx.fillRect(x - 1, 0, 2, cv.height);
  drawChips(x, dpr);
}
// 白線(再生位置)の横に、各段のその時刻の値を出す。A = 赤、B = 青(B は線と同じく、B のコマがいる場所の値)。Δ は 1 つ
function chipValues(k, i, j) {
  const b = BD(), sg = (v, n, u) => `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(n)}${u}`;
  const two = (a, bv, f) => [isFinite(a) ? f(a) : null, j >= 0 && isFinite(bv) ? f(bv) : null];
  if (k === 'v') return two(D.fix[i] === 3 ? D.speed_kmh[i] : NaN, j >= 0 && b.fix[j] === 3 ? b.speed_kmh[j] : NaN, (v) => `${v.toFixed(1)} km/h`);
  if (k === 'g') return two(D.dynG[i], j >= 0 ? b.dynG[j] : NaN, (v) => `${v.toFixed(2)} G`);
  if (k === 'f') return two(D.fb[i], j >= 0 && b.hasAxes ? b.fb[j] : NaN, (v) => sg(v, 2, ' G'));
  if (k === 'l') return two(D.lr[i], j >= 0 && b.hasAxes ? b.lr[j] : NaN, (v) => sg(v, 2, ' G'));
  if (k === 'b') return two(D.hdg ? D.hdg.slip[i] : NaN, j >= 0 && b.hdg ? b.hdg.slip[j] : NaN, (v) => `${v >= 0 ? '右' : '左'} ${Math.abs(v).toFixed(1)}°`);
  if (k === 'd') { const dl = ensureDelta(); const v = dl ? deltaIn(dl, deltaBases(dl), deltaRow(i)) : NaN; return [isFinite(v) ? sg(v, 3, ' s') : null, null, '#dfe6ff']; }
  return [null, null];
}
function drawChips(x, dpr) {
  const i = Math.max(0, Math.min(D.n - 1, upperBound(D.t, T) - 1));
  const j = lapOverlay() ? refIndexAt(T) : -1;
  const fs = 11 * dpr, padX = 4 * dpr, hgt = 15 * dpr, gap = 3 * dpr;
  ctx.font = `${fs}px sans-serif`; ctx.textBaseline = 'middle';
  for (const r of chartGeom.rows) {
    const [a, bv, col] = chipValues(r.k, i, j);
    const chips = [];
    if (a) chips.push([a, col || CHART_A]);
    if (bv) chips.push([bv, CHART_B]);
    if (!chips.length) continue;
    const ws = chips.map(([t]) => ctx.measureText(t).width + padX * 2);
    const total = ws.reduce((p, c) => p + c, 0) + gap * (chips.length - 1);
    let cx = x + 6 * dpr;
    if (cx + total > cv.width - 2 * dpr) cx = x - 6 * dpr - total; // 右端では白線の左へ
    const cy = Math.min(r.y0 * dpr + 1 * dpr, r.y1 * dpr - hgt); // 段の上端
    chips.forEach(([t, color], n) => {
      ctx.fillStyle = 'rgba(10,14,28,.85)'; ctx.strokeStyle = color; ctx.lineWidth = dpr;
      ctx.beginPath(); ctx.roundRect(cx, cy, ws[n], hgt, 3 * dpr); ctx.fill(); ctx.stroke();
      ctx.fillStyle = color; ctx.fillText(t, cx + padX, cy + hgt / 2 + 0.5 * dpr);
      cx += ws[n] + gap;
    });
  }
  ctx.textBaseline = 'alphabetic';
}
function seekFromEvent(e) {
  if (!D || !chartGeom) return;
  const r = cv.getBoundingClientRect();
  const { padL, padR, w, R } = chartGeom;
  const f = (e.clientX - r.left - padL) / (w - padL - padR);
  setTime(R.t0 + Math.min(1, Math.max(0, f)) * (R.t1 - R.t0));
}
// 再生中にズームしていて、カーソルが範囲の外に出たら、範囲を送る
function followChart(t) {
  if (!CZ || !playing) return;
  const R = chartRange();
  if (t >= R.t0 && t <= R.t1) return;
  const span = R.t1 - R.t0;
  CZ = { t0: Math.min(V.t1 - span, Math.max(V.t0, t - span * 0.2)), t1: 0 };
  CZ.t1 = CZ.t0 + span;
  layoutChart();
}
// 左ボタン = シーク、右(または中)ボタンのドラッグ = 左右に移動(つかんで動かす向き)
let dragging = false, panning = null;
// 指 2 本(タッチ): つまむ = 拡大 / 縮小、2 本のまま左右に動かす = 左右に移動。指の下の時刻がずれないように範囲を決める
const touches = new Map(); // pointerId -> { x, y }
let pinch = null, touchT0 = null; // touchT0: 1 本目の指でシークする前の時刻(2 本目が来たら戻す)
function pinchState() {
  const [a, b] = [...touches.values()];
  const rect = cv.getBoundingClientRect(), { padL, padR, w } = chartGeom;
  const f = Math.min(1, Math.max(0, ((a.x + b.x) / 2 - rect.left - padL) / (w - padL - padR)));
  return { d: Math.max(24, Math.hypot(a.x - b.x, a.y - b.y)), f };
}
function startPinch() { // 今の 2 本の指の位置と表示範囲を基準にする
  const R = chartRange(), st = pinchState();
  pinch = { d: st.d, span: R.t1 - R.t0, anchor: R.t0 + st.f * (R.t1 - R.t0) };
}
function pinchMove() {
  const { d, f } = pinchState(), full = V.t1 - V.t0;
  const ns = Math.min(full, Math.max(Math.min(5, full), pinch.span * pinch.d / d));
  if (ns >= full - 1e-6) CZ = null;
  else { const t0 = Math.min(V.t1 - ns, Math.max(V.t0, pinch.anchor - f * ns)); CZ = { t0, t1: t0 + ns }; }
  layoutChart(); drawCursor(T);
}
cv.addEventListener('pointerdown', (e) => {
  cv.setPointerCapture(e.pointerId);
  if (e.pointerType === 'touch') {
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (touches.size >= 2) {
      dragging = false;
      if (touches.size === 2 && D && chartGeom) {
        if (touchT0 !== null) { setTime(touchT0); touchT0 = null; } // 1 本目で動かしたカーソルを戻す
        startPinch();
      }
      return;
    }
    touchT0 = T;
  }
  if (e.button === 1 || e.button === 2) { e.preventDefault(); panning = { x: e.clientX }; return; }
  dragging = true; seekFromEvent(e);
});
cv.addEventListener('pointermove', (e) => {
  if (touches.has(e.pointerId)) {
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (touches.size >= 2) { if (pinch && touches.size === 2) pinchMove(); return; }
  }
  if (panning && chartGeom) {
    const { padL, padR, w, R } = chartGeom;
    panChart(-(e.clientX - panning.x) / (w - padL - padR) * (R.t1 - R.t0));
    panning.x = e.clientX;
  } else if (dragging) seekFromEvent(e);
});
// 操作が中断されたとき(pointercancel)も終わらせる。残すと、ボタンを押していないのにシークや移動が続く
for (const t of ['pointerup', 'pointercancel']) cv.addEventListener(t, (e) => {
  dragging = false; panning = null;
  touches.delete(e.pointerId); pinch = null; // 指が 1 本残っても、離すまでシークはしない
  if (touches.size === 2 && D && chartGeom) startPinch(); // 3 本目を離して 2 本に戻ったら、そこから続ける
  if (!touches.size) touchT0 = null;
});
cv.addEventListener('contextmenu', (e) => e.preventDefault());

// スクロールバー: つまみ = グラフに見えている範囲。つまみのドラッグで移動、溝のクリックで 1 画面ずつ移動
const sbar = $('cscroll'), sthumb = $('cthumb');
function updateScrollbar() {
  const full = V.t1 - V.t0;
  if (!D || full <= 0) { sthumb.style.left = '0'; sthumb.style.width = '100%'; sbar.classList.add('full'); return; }
  const R = chartRange();
  sthumb.style.left = `${(R.t0 - V.t0) / full * 100}%`;
  sthumb.style.width = `${Math.max(2, (R.t1 - R.t0) / full * 100)}%`;
  sbar.classList.toggle('full', !CZ);
}
let thumbDrag = null;
sthumb.addEventListener('pointerdown', (e) => {
  if (!D || !CZ) return;
  e.stopPropagation(); sthumb.setPointerCapture(e.pointerId);
  thumbDrag = { x: e.clientX };
});
sthumb.addEventListener('pointermove', (e) => {
  if (!thumbDrag) return;
  panChart((e.clientX - thumbDrag.x) / sbar.clientWidth * (V.t1 - V.t0));
  thumbDrag.x = e.clientX;
});
for (const t of ['pointerup', 'pointercancel']) sthumb.addEventListener(t, () => { thumbDrag = null; });
sbar.addEventListener('pointerdown', (e) => {
  if (!D || !CZ || e.target !== sbar) return;
  const R = chartRange(), r = sthumb.getBoundingClientRect();
  panChart((e.clientX < r.left ? -1 : 1) * (R.t1 - R.t0) * 0.9);
});
// ズーム: ホイール(トラックパッドはピンチ)でカーソル位置を中心に拡大 / 縮小、Shift+ホイール(横スクロール)で左右に移動
cv.addEventListener('wheel', (e) => {
  if (!D || !chartGeom) return;
  e.preventDefault();
  const { padL, padR, w, R } = chartGeom;
  const rect = cv.getBoundingClientRect();
  const f = Math.min(1, Math.max(0, (e.clientX - rect.left - padL) / (w - padL - padR)));
  const anchor = R.t0 + f * (R.t1 - R.t0);
  if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) panChart(((e.deltaX || e.deltaY) / (w - padL - padR)) * (R.t1 - R.t0));
  else zoomChart(Math.exp(e.deltaY * (e.ctrlKey ? 0.01 : 0.0025)), anchor);
}, { passive: false });
$('zin').onclick = () => { const R = chartRange(); zoomChart(0.5, T >= R.t0 && T <= R.t1 ? T : (R.t0 + R.t1) / 2); };
$('zout').onclick = () => { const R = chartRange(); zoomChart(2, T >= R.t0 && T <= R.t1 ? T : (R.t0 + R.t1) / 2); };
$('zall').onclick = () => { CZ = null; if (D) { layoutChart(); drawCursor(T); } };
window.addEventListener('resize', () => { layoutChart(); show(T); map.invalidateSize(); });

// ---- 再生 ----
let T = 0, playing = false, lastFrame = 0;
let rafId = 0; // 再生のループは常に 1 本(向きを切り替えたときに増やさない)
let playDir = 1; // 1 = 再生、-1 = 逆再生
function setTime(t) { T = Math.min(D ? V.t1 : 0, Math.max(D ? V.t0 : 0, t)); show(T); }
function frame(now) {
  if (!playing) return;
  // requestAnimationFrame の now はフレームの開始時刻で、再生を押した時刻(lastFrame)より前のことがある。
  // 戻る向きには進めない。止めるのは進んでいる向きの端に着いた時だけ(再生を先頭から始めた直後に止まらないように)
  T += Math.max(0, (now - lastFrame) / 1000) * +$('rate').value * playDir;
  lastFrame = now;
  if (playDir > 0 && T >= V.t1) { T = V.t1; setPlaying(false); } // A がゴール(サーキットモードでは、選んだラップの終わり)。B が先にゴールしても止めない(B のコマは消える)
  if (playDir < 0 && T <= V.t0) { T = V.t0; setPlaying(false); }
  show(T);
  if (playing) rafId = requestAnimationFrame(frame);
}
// dir: 1 = 再生、-1 = 逆再生(省略時は今の向き)。端にいるときは反対の端から始める
function setPlaying(p, dir = playDir) {
  playDir = dir;
  if (p && D && playDir > 0 && T >= V.t1) T = V.t0;
  if (p && D && playDir < 0 && T <= V.t0) T = V.t1;
  playing = p && !!D;
  $('play').textContent = playing && playDir > 0 ? '❚❚' : '▶';
  $('rev').textContent = playing && playDir < 0 ? '❚❚' : '◀';
  cancelAnimationFrame(rafId);
  if (playing) { lastFrame = performance.now(); rafId = requestAnimationFrame(frame); }
}
$('play').onclick = () => setPlaying(!(playing && playDir > 0), 1);
$('rev').onclick = () => setPlaying(!(playing && playDir < 0), -1);

// コマ送り: 前後の行(記録の 1 行 = 1 コマ)へ。再生は止める
function stepFrame(dir) {
  if (!D) return;
  setPlaying(false);
  // 今の時刻から EPS より離れた、いちばん近い行へ。EPS 以内の行は「今いる行」とみなす
  // (シークバーの刻みで行の時刻からわずかにずれていても 1 回で動く。同じ時刻の行が続いても止まらない)
  const EPS = 1e-6;
  if (dir > 0) { const j = upperBound(D.t, T + EPS); if (j < D.n) setTime(D.t[j]); }
  else { const j = upperBound(D.t, T - EPS) - 1; if (j >= 0) setTime(D.t[j]); } // j = T - EPS 以下で最後の行
}
// ラップ送り: 次のラップの頭へ / 今のラップの頭へ(頭から 1 秒以内なら前のラップの頭へ)。再生中なら再生を続ける
function stepLap(dir) {
  if (!D || !D.lap || !D.lap.laps.length) return;
  if (circuitOn && curLap >= 0) { // サーキットモード: A で選ぶラップを送る
    if (dir > 0) { if (curLap + 1 < D.lap.laps.length) selectLapA(curLap + 1); }
    else if (T - V.t0 > 1 || curLap === 0) setTime(V.t0);
    else selectLapA(curLap - 1);
    return;
  }
  const starts = D.lap.laps.map((l) => l.start);
  let t;
  if (dir > 0) t = starts.find((s) => s > T + 1e-3);
  else { // 最初のラップより前にいるときは動かない(先へ進めない)
    const prev = starts.filter((s) => s < T - 1);
    t = prev.length ? prev[prev.length - 1] : (starts[0] <= T ? starts[0] : undefined);
  }
  if (t !== undefined) setTime(t);
}
$('fprev').onclick = () => stepFrame(-1);
$('fnext').onclick = () => stepFrame(1);
$('syncadd').onclick = syncAdd;
$('syncdel').onclick = syncDel;
$('lprev').onclick = () => stepLap(-1);
$('lnext').onclick = () => stepLap(1);
// ラップが無いログではラップ送りを押せなくする
function updateLapButtons() {
  const has = !!(D && D.lap && D.lap.laps.length);
  $('lprev').disabled = $('lnext').disabled = !has;
}
updateLapButtons(); // 読み込み前は押せない
$('seek').oninput = (e) => setTime(+e.target.value);
$('fit').onclick = () => D && fitTrack();
document.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'SELECT' || e.target.tagName === 'INPUT' && e.target.type !== 'range' && e.target.type !== 'checkbox') return;
  if (isBusy()) return; // 読み込み中の覆いが出ている間は、ショートカットも受けない
  if (e.metaKey || e.ctrlKey || e.altKey) return; // ブラウザや OS のショートカット(Cmd+[ = 戻る など)と一緒には動かさない
  if (e.code === 'Space') { e.preventDefault(); setPlaying(!playing, 1); } // 逆再生のあとでも、再生は順方向
  else if (e.code === 'Comma') stepFrame(-1);
  else if (e.code === 'Period') stepFrame(1);
  else if (e.code === 'BracketLeft') stepLap(-1);
  else if (e.code === 'BracketRight') stepLap(1);
  else if (e.code === 'ArrowLeft') setTime(T - (e.shiftKey ? 30 : 5));
  else if (e.code === 'ArrowRight') setTime(T + (e.shiftKey ? 30 : 5));
});
map.on('dragstart', () => { $('follow').checked = false; });

// ---- 読み込み ----
// 上のバーの注意書きを、A のログの内容にする(ログの名前とラップの要約は、ラップ欄に出す)
function describe() {
  const skipped = D.n - D.nvalid, note = [];
  if (skipped) note.push(`位置なし ${skipped} 行`);
  if (!D.hasG) note.push('静止区間が無いため、G は表示しません');
  else if (!D.hasAxes) note.push('直進での加減速が足りないため、前後 / 左右には分けません(合成 G のみ)');
  if (!D.hdg) note.push(`車体の向き・スリップアングルは出せません: ${D.hdgWhy}`);
  else if (D.hdg.breaks.length) note.push(`機器が車内で動いたとみなした箇所が ${D.hdg.breaks.length} つあります(その前後はスリップアングルを出しません)`);
  if (D.lapManualError) note.push('保存していた計測ラインではラップにならないため、自動検出に戻しました');
  if (DB && !(DB.lap && DB.lap.gate.fromA)) note.push('B の CSV は A の計測ラインを通っていません(別のコースかもしれません)。B だけで検出したラップを出しています');
  $('notice').textContent = note.join(' / ');
}
// A のログが変わったあと、画面全体を作り直す。t = 再生位置(省略時は最初のラップの頭)、fit = 地図を軌跡に合わせ直す
function showLog(t, fit) {
  clearSync();
  describe();
  setVmax(`${Math.round(D.vmax)} km/h`);
  updateGapInfo();
  updateStillInfo();
  updateLapInfo();
  updateLapButtons();
  // サーキットモードは A で選んだラップだけを見るので、最初のラップ(t があれば、その時刻のラップ)を選ぶ
  curLap = circuitOn ? (t === undefined ? (D.lap && D.lap.laps.length ? 0 : -1) : lapNear(t)) : -1;
  updateView();
  CZ = null;
  T = t === undefined ? V.t0 : Math.min(V.t1, Math.max(V.t0, t));
  updateLapRows();
  if (fit) drawTrack(); else { trackLayer.clearLayers(); lapLayer.clearLayers(); if (D.nvalid) drawPath(); remakeCars(); }
  layoutChart();
  show(T);
}
// 2 つのログが別のサーキットかもしれないか。a = A 側、b = B 側。
// どちらもサーキットが分かっていればその違い、そうでなければ、片方の計測ラインの近く(30 m 以内)をもう片方が通っているかで見る
function otherCircuit(a, b) {
  if (a.circuit && b.circuit) return a.circuit !== b.circuit;
  if (!a.nvalid || !b.nvalid) return false; // 位置の無いログは判断できない
  if (a.lap) return Lap.gateAt(lapSrc(b), a.lap.gate.lat, a.lap.gate.lon).error === 'far';
  if (b.lap) return Lap.gateAt(lapSrc(a), b.lap.gate.lat, b.lap.gate.lon).error === 'far';
  return haversine(a.lat[a.firstValid], a.lon[a.firstValid], b.lat[b.firstValid], b.lon[b.firstValid]) > 3000; // どちらも周回なし: 走り出しの場所が 3 km 以上離れている
}
// 確認の窓を出して、答えを待つ(true = ロードする)。Esc と「やめる」は false
function askConfirm(msg) {
  return new Promise((resolve) => {
    const box = $('ask');
    const done = (v) => { box.hidden = true; box.onkeydown = null; resolve(v); };
    $('askmsg').textContent = msg;
    $('askok').onclick = () => done(true);
    $('askno').onclick = () => done(false);
    box.onkeydown = (e) => { if (e.key === 'Escape') { e.preventDefault(); done(false); } };
    box.hidden = false;
    $('askno').focus();
  });
}
const askOther = (name, other) => askConfirm(`${name} は、${other} とは別のサーキットの CSV かもしれません。本当にロードしますか？`);
// A に CSV を開く。B に別の CSV を開いてあれば、それは残す(新しい A の計測ラインで切り直す)。
// 戻り値は、開いたかどうか(読めなかった / 確認でやめたら false)。loadB・loadFile も同じ
async function load(text, name, demo, noAsk) { // noAsk: B もこのあと入れ替えるので、今の B とは比べない
  loadSeq++; // 保留中のサーバー読み込みを無効にする
  let d;
  try {
    d = build(parseCsv(text), name);
    d.demo = !!demo;
  } catch (e) {
    setPlaying(false);
    map.closePopup();
    D = null; DB = null;
    clearView();
    $('notice').textContent = e.message;
    return false;
  }
  // B に開いてある CSV と別のサーキットかもしれないときは、開く前に聞く(やめたら今のまま)
  if (!noAsk && DB && otherCircuit(d, DB) && !(await askOther(name, `B の ${DB.name}`))) return false;
  setPlaying(false);
  map.closePopup(); // 前のログの地図メニュー(計測ライン・セクター)を残さない
  D = d;
  syncB();
  showLog(undefined, true);
  return true;
}
// B に CSV を開く。A がまだ無ければ A に開く
async function loadB(text, name) {
  if (!D) return load(text, name);
  loadSeq++;
  let d;
  try { d = build(parseCsv(text), name); } catch (e) { $('notice').textContent = `B: ${e.message}`; return false; } // 読めなければ、今の B のまま
  if (otherCircuit(D, d) && !(await askOther(name, `A の ${D.demo ? 'デモ' : D.name}`))) return false;
  map.closePopup();
  DB = d;
  syncB();
  showLog(T, false);
  return true;
}
// B の CSV を閉じて、A と同じ CSV にする
function closeB() {
  if (!D || !DB) return;
  DB = null;
  if (D.lap) D.lap.delta = null;
  $('filesB').value = '';
  showLog(T, false);
}
// A と B を入れ替える: ラップの選択を入れ替え、別の CSV を開いていれば CSV も入れ替える。
// 入れ替えたあとの A は、B で選んでいたラップの頭から。B で何も選んでいなければ、A のラップの選択だけが B に移る
function swapAB() {
  if (!D) return;
  const b = BD();
  const toA = b.lap ? b.lap.sel : -1, toB = circuitOn ? curLap : lapIndexAt(T);
  const sep = !!DB, tOld = T;
  setPlaying(false);
  map.closePopup();
  if (sep) {
    [D, DB] = [DB, D];
    // 計測ラインは入れ替え前のまま(どちらも同じ場所)。「A と同じ」の印だけ付け替える
    if (D.lap) { D.lap.gate.fromA = false; D.lap.sel = -1; D.lap.delta = null; }
    if (DB.lap) DB.lap.gate.fromA = !!D.lap;
  }
  const nb = BD();
  if (nb.lap) nb.lap.sel = toB;
  if (D.lap) D.lap.delta = null;
  const t = toA >= 0 && D.lap ? D.lap.laps[toA].start : sep ? undefined : tOld;
  showLog(t, sep);
  for (const side of ['A', 'B']) { const v = $('files' + side); v.value = ''; }
}

// 選び直したとき、遅れて届いた古い応答で上書きしないよう連番で最新だけ反映する
let loadSeq = 0;
// 読み込みに失敗したら、選択欄を今表示しているログに戻す(名前と表示内容を食い違わせない)
function loadFailed(err, side = 'A') {
  if (err) console.error(err);
  $('notice').textContent = '読み込めませんでした' + (err ? `(${err.message})` : '');
  const d = side === 'B' ? DB : D, sel = $('files' + side);
  sel.value = d ? d.name : '';
  if (d && !sel.value) sel.value = d.name + '.gz'; // 一覧の名前が .csv.gz のログ
}
// ---- ログの取得元 ----
// プルダウンに出すログは {name, size, url} の一覧(catalog)。name は表示と、計測ライン・セクターの保存のキーに使う。
// 中身は url から CSV のテキストで取る。取得元を増やすとき(クラウドに保存したログなど)は listLogs に足す。
//  - /api/files: ローカルの server.js が logs/ の一覧を返す。静的ホスティング(Cloudflare)には無いので、その場合は空
// ドロップ / 「CSV を開く」で開いた CSV は、ここを通らずブラウザーの中だけで読む(loadFile)
const catalog = new Map(); // name → {name, size, url}
async function listLogs() {
  const items = [];
  try {
    const r = await fetch('/api/files');
    if (r.ok && /json/.test(r.headers.get('content-type') || '')) {
      for (const f of await r.json()) items.push({ name: f.name, size: f.size, url: '/api/file?name=' + encodeURIComponent(f.name) });
    }
  } catch (e) { /* 一覧が無い(静的ホスティング)。ドロップだけで使う */ }
  return items;
}
// gzip で圧縮した CSV(.csv.gz)は展開してから読む。名前ではなく中身の先頭 2 バイト(1f 8b)で見分ける
// (サーバーが Content-Encoding: gzip で送ってきた分は、ブラウザーが先に展開しているので、そのまま読める)
async function readCsvText(blob) {
  const head = new Uint8Array(await blob.slice(0, 2).arrayBuffer());
  if (head[0] !== 0x1f || head[1] !== 0x8b) return blob.text();
  if (typeof DecompressionStream === 'undefined') throw new Error('このブラウザーは gzip の展開に対応していません');
  return new Response(blob.stream().pipeThrough(new DecompressionStream('gzip'))).text();
}
// 計測ライン・セクターの保存のキーには、圧縮の有無で変わらない名前を使う(log.csv.gz → log.csv)
const csvName = (name) => name.replace(/\.gz$/i, '');
// ---- 読み込み中の覆い ----
// ページを開いた直後(HTML に書いてある)と、ログを取ってきて解析している間は、画面を覆って操作を受けない。
// 覆いは「ページを開いてから init が終わるまで」と「いちばん新しい読み込み」のもの。途中で別のログが選ばれて
// 置き換えられた古い読み込みは、まだ通信が終わっていなくても覆いを残さない(新しい方が終われば操作できる)
let busyInit = true, busyLoad = 0; // busyLoad: 覆いを出している読み込みの番号(loadSeq)。0 = なし
const isBusy = () => busyInit || busyLoad !== 0;
function showBusy() {
  const busy = isBusy();
  $('loading').hidden = !busy;
  for (const el of document.body.children) if (el.id !== 'loading' && el.id !== 'ask' && el.tagName !== 'SCRIPT') el.inert = busy; // キーボードでも触れない
}
function beginBusy(seq, msg) { busyLoad = seq; $('loadingmsg').textContent = msg; showBusy(); }
function endBusy(seq) { if (busyLoad === seq) { busyLoad = 0; showBusy(); } }
// 覆いを実際に描かせてから重い処理(解析は同期で、その間は画面が止まる)に入る。裏のタブでは描画が来ないので、待ちすぎない
const painted = () => new Promise((r) => { const t = setTimeout(r, 150); requestAnimationFrame(() => setTimeout(() => { clearTimeout(t); r(); })); });
// side: 'A' / 'B'(どちらに開くか)
async function loadUrl(url, name, demo, side = 'A') {
  const seq = ++loadSeq;
  beginBusy(seq, demo ? 'デモを読み込み中…' : `${name} を読み込み中…`);
  try {
    const r = await fetch(url);
    if (seq !== loadSeq) return;
    if (!r.ok) { loadFailed(null, side); return; }
    const text = await readCsvText(await r.blob());
    await painted();
    if (seq !== loadSeq) return;
    if (side === 'B') await loadB(text, csvName(name)); else await load(text, csvName(name), demo);
  } catch (e) {
    if (seq === loadSeq) loadFailed(e, side);
  } finally {
    endBusy(seq);
  }
}
function loadServer(name, side = 'A') {
  const item = catalog.get(name);
  if (item) loadUrl(item.url, name, false, side); else loadFailed(null, side);
}
// 開くログがまだ無いとき(一覧が空 = 静的ホスティングなど)は、画面が空にならないよう合成データのデモを出しておく
const loadDemo = () => loadUrl('/demo.csv.gz', 'demo.csv.gz', true);
// await 中に別のファイルが選ばれたら、遅れて解決した古い方は捨てる
async function loadFile(f, side = 'A', noAsk = false) {
  const seq = ++loadSeq;
  beginBusy(seq, `${f.name} を読み込み中…`);
  try {
    let text;
    await painted(); // 大きいファイルは読むだけでも時間がかかるので、先に覆いを出す
    try { text = await readCsvText(f); await painted(); } catch (e) { if (seq === loadSeq) loadFailed(e, side); return false; }
    if (seq !== loadSeq) return false;
    $('files' + side).value = ''; // 選択欄を空に戻す(表示中のログと食い違わせない。同じ項目も選び直せる)
    return side === 'B' ? await loadB(text, csvName(f.name)) : await load(text, csvName(f.name), false, noAsk);
  } finally {
    endBusy(seq);
  }
}
// ファイルを開く。1 つなら side に。2 つ以上なら、どちらの欄で選んでも(落としても)、名前の順に 1 つ目を A、2 つ目を B に開く
async function loadFiles(files, side) {
  const list = [...files];
  if (list.length < 2) { if (list[0]) await loadFile(list[0], side); return; }
  list.sort((a, b) => a.name.localeCompare(b.name, 'ja', { numeric: true }));
  const [fa, fb] = list;
  // A が開けなかったら、B には進まない(今の B もそのまま。注意書きは A の分が出ている)。名前ではなく、今回の読み込みの結果で見る
  if (!(await loadFile(fa, 'A', true))) return;
  if (DB) closeB(); // 前の B は残さない(2 つ目を開くのをやめたら、B は A と同じ CSV)
  const okB = await loadFile(fb, 'B');
  if (list.length > 2) { // 実際に開けた分だけを言う
    const what = okB ? `${fa.name} を A、${fb.name} を B に開きました` : `${fa.name} を A に開きました。${fb.name} は B に開いていません`;
    $('notice').textContent = ($('notice').textContent ? $('notice').textContent + ' / ' : '') + `開けるのは 2 つまでです(${what})`;
  }
}
// ラップ欄の A / B それぞれの「CSV を開く」と、ローカルの一覧
for (const side of ['A', 'B']) {
  $('open' + side).onclick = () => $('pick' + side).click();
  $('pick' + side).onchange = (e) => { const files = [...e.target.files]; e.target.value = ''; loadFiles(files, side); };
  $('files' + side).onchange = (e) => e.target.value && loadServer(e.target.value, side);
}
$('closeB').onclick = closeB;
$('swap').onclick = swapAB;
function updateGapInfo() {
  if (!D) { $('gapinfo').textContent = '--'; return; }
  const n = D.gaps.length;
  const inert = D.gaps.filter((g) => g.inertial).length;
  $('gapinfo').textContent = n ? `${n} 回 / ${D.gapSec.toFixed(0)} 秒` + (gapInertial ? ` (慣性 ${inert})` : '') + (D.skippedSec ? ` +補完なし ${D.skippedSec.toFixed(0)} 秒` : '') : 'なし';
}
function refreshDistance() {
  computeDistance(D, gapInertial);
  if (DB) computeDistance(DB, gapInertial);
  if (D.lap) D.lap.delta = null; // B のラップとの差は走行距離でそろえているので、作り直す
  updateGapInfo();
  setVmax(`${Math.round(D.vmax)} km/h`);
}
function updateStillInfo() {
  $('stillinfo').textContent = !D ? '--' : D.hasG ? (D.stillRuns ? `${D.stillRuns} 回 / ${D.stillSec.toFixed(0)} 秒` : 'なし') : '静止区間なし(判定不可)';
}
$('still').onchange = (e) => {
  stillOn = e.target.checked;
  if (!D) return;
  for (const d of DB ? [D, DB] : [D]) { applyStill(d, stillOn); analyzeGaps(d); }
  refreshDistance();
  layoutChart();
  if (D.nvalid) { drawPath(); }
  show(T);
};
$('gapmode').onchange = (e) => {
  gapInertial = e.target.value === 'inertial';
  if (!D) return;
  refreshDistance();
  layoutChart();
  if (D.nvalid) drawPath();
  show(T);
};
$('bysector').onchange = (e) => {
  ghostBySector = e.target.checked;
  try { localStorage.setItem('ghostBySector', ghostBySector ? '1' : '0'); } catch (err) { /* 無視 */ }
  if (D) { layoutChart(); show(T); } // グラフの Δ も、セクターごとに 0 に戻すかが変わる
};
try { if (localStorage.getItem('ghostBySector') === '0') { ghostBySector = false; $('bysector').checked = false; } } catch (e) { /* 既定 */ }
$('density').onchange = (e) => { trackHz = +e.target.value; if (D && D.nvalid) drawPath(); };

// ---- ドロップ: ラップ欄の A / B それぞれの枠に落とす(落とした側に開く)。ほかの場所に落としても何もしない ----
// ドラッグ中は両方の枠に破線を出し、乗っている側を濃くする
let dragDepth = 0;
const dropSide = (e) => { const el = e.target instanceof Element ? e.target.closest('.lpside') : null; return el ? el.id.slice(-1) : ''; };
function markDrop(on, side = '') {
  $('lappanel').classList.toggle('dragging', on);
  for (const x of ['A', 'B']) $('side' + x).classList.toggle('over', on && x === side);
}
addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; markDrop(true, dropSide(e)); });
addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; markDrop(false); } });
addEventListener('dragover', (e) => { // 枠の外では「落とせない」カーソルにする(ブラウザーがファイルを開いてしまうのも止める)
  e.preventDefault();
  const side = dropSide(e);
  if (e.dataTransfer) e.dataTransfer.dropEffect = side ? 'copy' : 'none';
  markDrop(true, side);
});
addEventListener('drop', (e) => {
  e.preventDefault(); dragDepth = 0; markDrop(false);
  const side = dropSide(e);
  if (side) loadFiles(e.dataTransfer.files, side);
});

(async function init() {
  const seq = loadSeq; // 一覧を待つ間にユーザーが別のファイルを選んだら、自動では何も開かない
  try {
  layoutChart();
  const files = await listLogs();
  for (const f of files) catalog.set(f.name, f);
  for (const side of ['A', 'B']) {
    const list = $('files' + side);
    list.replaceChildren(new Option('ログを選ぶ…', ''), ...files.map((f) => new Option(`${f.name} (${(f.size / 1024).toFixed(0)} KB)`, f.name)));
    list.hidden = !files.length; // 一覧が無い(静的ホスティング)ときはプルダウンごと出さない
  }
  const sel = $('filesA');
  if (seq !== loadSeq) return;
  // 実走ログ(最も大きい CSV)があれば最初に開く。無ければデモ
  const pick = files.slice().sort((a, b) => b.size - a.size)[0];
  if (pick) { sel.value = pick.name; loadServer(pick.name); } else loadDemo();
  } finally {
    busyInit = false; showBusy(); // ページを開いたときの分。ログの読み込みが始まっていれば、覆いはそれが終わるまで残る
  }
})();

$('circuit').onchange = (e) => {
  circuitOn = e.target.checked;
  clearSync();
  if (!D) return;
  curLap = circuitOn ? lapNear(T) : -1;
  updateView();
  CZ = null;
  setTime(Math.min(V.t1, Math.max(V.t0, T)));
  updateLapRows();
  if (D.nvalid) drawPath();
  layoutChart();
  show(T);
};

// ---- 上のバーの設定をたたむ(幅の狭い画面では、はじめからたたんでおく。選んだ状態はブラウザに覚えておく) ----
(function () {
  const btn = $('optsbtn'), head = document.querySelector('header');
  const set = (open) => {
    head.classList.toggle('min', !open);
    btn.setAttribute('aria-expanded', String(open));
    map.invalidateSize(); // バーの高さが変わると地図の高さも変わる
  };
  let open = !window.matchMedia('(max-width: 800px)').matches;
  try { const v = localStorage.getItem('headerOpts'); if (v === '1' || v === '0') open = v === '1'; } catch (e) { /* 既定 */ }
  set(open);
  btn.onclick = () => {
    open = !open;
    set(open);
    try { localStorage.setItem('headerOpts', open ? '1' : '0'); } catch (e) { /* 無視 */ }
  };
})();

$('dim').oninput = (e) => {
  setMapDim(+e.target.value);
  try { localStorage.setItem('mapDim', e.target.value); } catch (err) { /* 無視 */ }
};
(function () {
  let v = 55;
  try { const x = localStorage.getItem('mapDim'); if (x !== null && isFinite(+x)) v = Math.min(100, Math.max(10, +x)); } catch (e) { /* 既定 */ }
  $('dim').value = v;
  setMapDim(v);
})();
