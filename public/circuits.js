'use strict';
// 場所が分かっているサーキットの一覧と、ログがどのサーキットのものかの判定。
// ここに載っているサーキットのログは、計測ラインの自動検出の代わりに、決まった計測ラインとセクターの区切りを使う
// (地図で置き直した計測ライン・区切りがあれば、そちらが優先。public/app.js)。
//
// サーキットを足すには LIST に 1 件足す:
//   id      英数字の短い名前(ほかと重ならないこと。保存や検索のキーに使う想定)
//   name    画面に出す名前
//   gate    計測ライン(コントロールライン)がコースを横切る場所の緯度経度。コースの幅の中ならどこでもよい
//           (軌跡の最も近い点(30 m 以内)に、そこでの進行方向と直交するラインを置く。lap.js の gateAt)
//   sectors セクターの区切りの場所(同じく緯度経度)。並び順は問わない(ラップの中での位置で並べ直す)。無ければ []
//   note    座標の出どころ(任意)
// 座標の調べ方: ビューワーで実走ログを開き、地図を地理院の空中写真にして、ラインの場所を長押し →「ここを計測ラインにする」。
// 置いた場所はブラウザーの保存(localStorage の lapGate:<ファイル名> / sectors:<ファイル名>)に緯度経度で入る。
(function (root) {
  const LIST = [
    {
      id: 'fuji',
      name: '富士スピードウェイ',
      gate: { lat: 35.372452, lon: 138.927501 },
      sectors: [{ lat: 35.372747, lon: 138.931442 }, { lat: 35.364924, lon: 138.924566 }],
      note: '計測ラインは航空写真(地理院)で見たコントロールライン(ピットビル A 西端・コントロールセンター前のガントリー)。'
        + 'セクターの区切りは公式のコース図の Sector2(コカ・コーラコーナーの手前)/ Sector3(ダンロップコーナーの手前)の線を、'
        + '図から読んでコーナーの入口に置いたもの(座標は公表されていないので、± 20 m ほどの誤差がありうる)',
    },
    {
      id: 'okayama',
      name: '岡山国際サーキット',
      gate: { lat: 34.914305, lon: 134.218892 },
      sectors: [{ lat: 34.919335, lon: 134.222947 }, { lat: 34.913708, lon: 134.220052 }],
      note: '計測ラインは航空写真(地理院)で見たコントロールライン(コントロールタワー前、グリッドの先頭のすぐ先の白線)。'
        + 'セクターの区切りは公式のコース図の距離(Sector 1 = 962 m: モス S の先・アットウッドカーブの手前、'
        + 'Sector 2 = 2,520 m: パイパーコーナーの先)を、コントロールラインから道筋に沿って測って置いたもの'
        + '(航空写真に線は見えず、座標は公表されていないので、± 15 m ほどの誤差がありうる)',
    },
  ];

  // ログがどのサーキットのものか: 計測ラインを同じ向きに 2 回以上通っている最初のもの。
  // src は lap.js と同じ {n, t, lat, lon, speed, valid}、gateAt は lap.js の Lap.gateAt。
  // 戻り値は { circuit, lap }(lap は gateAt の結果 = その計測ラインでのラップ)。どれでもなければ null
  function detect(src, gateAt) {
    for (const c of LIST) {
      const r = gateAt(src, c.gate.lat, c.gate.lon);
      if (!r.error) return { circuit: c, lap: r };
    }
    return null;
  }

  const api = { list: LIST, detect };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.Circuits = api;
})(typeof self !== 'undefined' ? self : this);
