#!/usr/bin/env node
// サーキットの判定(public/circuits.js)のテスト: デモ(富士のコースの形の合成データ)が富士と判定され、3 周・3 セクターになること。
// サーキットを足したときに、一覧の形が崩れていないかも見る。
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const zlib = require('zlib');
const Lap = require('./public/lap.js');
const Circuits = require('./public/circuits.js');

const ids = new Set();
for (const c of Circuits.list) {
  assert(/^[a-z0-9-]+$/.test(c.id) && !ids.has(c.id), `id が不正か重複: ${c.id}`);
  ids.add(c.id);
  assert(c.name, `${c.id}: name が無い`);
  for (const p of [c.gate, ...c.sectors]) assert(p && Math.abs(p.lat) <= 90 && Math.abs(p.lon) <= 180, `${c.id}: 緯度経度が不正`);
}

const lines = zlib.gunzipSync(fs.readFileSync(path.join(__dirname, 'public', 'demo.csv.gz'))).toString('utf8').split('\n').filter((l) => l && l[0] !== '#');
const H = lines[0].split(','), col = (n) => H.indexOf(n);
const rows = lines.slice(1).map((l) => l.split(','));
const num = (n) => Float64Array.from(rows, (r) => +r[col(n)]);
const src = { n: rows.length, t: num('t_ms').map((v) => v / 1000), lat: num('lat'), lon: num('lon'), speed: num('speed_kmh') };

const found = Circuits.detect(src, Lap.gateAt);
assert(found && found.circuit.id === 'fuji', 'デモが富士と判定されない');
const cross = found.lap.crossings.map((c) => c.t);
assert.strictEqual(cross.length, 4, `計測ラインの通過が 4 回(3 周)でない: ${cross.length}`);
const laps = cross.slice(1).map((t, i) => t - cross[i]);
assert(laps.every((t) => t > 120 && t < 140), `ラップタイムが想定外: ${laps.map((t) => t.toFixed(1))}`);
for (const s of found.circuit.sectors) {
  const r = Lap.gateAt(src, s.lat, s.lon);
  assert(!r.error && r.crossings.length === 3, 'セクターの区切りを各周 1 回ずつ通っていない');
}
// 別の場所のログ(デモを 1 度ずらしたもの)は、どのサーキットにもならない
assert.strictEqual(Circuits.detect({ ...src, lat: src.lat.map((v) => v + 1) }, Lap.gateAt), null);
console.log(`circuits: ${Circuits.list.length} 件。デモ = ${found.circuit.name}、ラップ ${laps.map((t) => t.toFixed(1)).join(' / ')} 秒`);
console.log('OK');
