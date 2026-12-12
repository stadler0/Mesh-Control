// Abdeckungs- und Sichtlinien-Planer (Karte › Planer).
// - Höhendaten: Open-Meteo Elevation API (Copernicus DEM, ca. 90 m Raster). Nur auf Knopfdruck im Planer; dabei gehen die
//   Koordinaten der Strecke an den Dienst (ELEVATION_URL, "off" = aus). Antworten bleiben im Speicher (Cache).
// - Strecke A–B: Geländeprofil mit Erdkrümmung (effektiver Erdradius k = 4/3), erste Fresnelzone bei der Frequenz der Region,
//   Beugungsverlust am höchsten Hindernis (ITU-R P.526, einzelne Schneide), Freiraumdämpfung und Linkbudget gegen die
//   Empfindlichkeit des Presets (SF/Bandbreite).
// - Abdeckung: Strahlen rund um einen Punkt; je Stück Sichtlinie (Horizontwinkel) und Linkbudget mit Beugung.
// Alles sind Schätzungen: Bewuchs, Gebäude und Reflexionen kennt das Höhenmodell nicht.
'use strict';

const R_EARTH = 6371e3;
const R_EFF = R_EARTH * 4 / 3;
const C = 299792458;
const NOISE_FIGURE = 6;
const SF_SNR = { 5: -2.5, 6: -5, 7: -7.5, 8: -10, 9: -12.5, 10: -15, 11: -17.5, 12: -20 }; // SNR-Grenze der Demodulation
const PRESETS = { LONG_FAST: [11, 250], LONG_SLOW: [12, 125], LONG_MODERATE: [11, 125], VERY_LONG_SLOW: [12, 62.5], MEDIUM_SLOW: [10, 250], MEDIUM_FAST: [9, 250],
  SHORT_SLOW: [8, 250], SHORT_FAST: [7, 250], SHORT_TURBO: [7, 500], LONG_TURBO: [11, 500] };
// Mittlere Frequenz je Region in MHz (für Fresnelzone und Freiraumdämpfung genügt das)
const FREQ = { US: 906.875, EU_433: 433.875, EU_868: 869.525, CN: 490, JP: 920.8, ANZ: 919.875, ANZ_433: 433.9, KR: 921.9, TW: 923, RU: 868.9, IN: 866, NZ_865: 865,
  TH: 923, LORA_24: 2425, UA_433: 433.9, UA_868: 868, MY_433: 433, MY_919: 919, SG_923: 923, PH_433: 433, PH_868: 868, PH_915: 915, KZ_433: 433.9, KZ_863: 864, NP_865: 866, BR_902: 907 };
const GOOD_MARGIN = 10; // dB Reserve für „gut“
// Open-Meteo (kostenlos): 600 Aufrufe/Minute, 5000/Stunde, 10000/Tag; bei der Höhen-API zählt jeder Punkt einer Anfrage wie
// ein Aufruf. Das Panel bleibt mit Reserve darunter (per Umgebung änderbar, z. B. mit eigenem Open-Meteo-Server).
const LIMITS = [[60e3, Number(process.env.ELEVATION_PER_MIN) || 500], [3600e3, Number(process.env.ELEVATION_PER_HOUR) || 4500], [86400e3, Number(process.env.ELEVATION_PER_DAY) || 9000]];

const rad = (x) => (x * Math.PI) / 180, deg = (x) => (x * 180) / Math.PI;
function haversine(a, b) {
  const dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R_EARTH * Math.asin(Math.min(1, Math.sqrt(s)));
}
function destination(p, brg, d) {
  const δ = d / R_EARTH, θ = rad(brg), φ1 = rad(p.lat), λ1 = rad(p.lon);
  const φ2 = Math.asin(Math.sin(φ1) * Math.cos(δ) + Math.cos(φ1) * Math.sin(δ) * Math.cos(θ));
  const λ2 = λ1 + Math.atan2(Math.sin(θ) * Math.sin(δ) * Math.cos(φ1), Math.cos(δ) - Math.sin(φ1) * Math.sin(φ2));
  return { lat: deg(φ2), lon: ((deg(λ2) + 540) % 360) - 180 };
}
const fspl = (dM, fMHz) => 20 * Math.log10(Math.max(dM, 1) / 1000) + 20 * Math.log10(fMHz) + 32.44;
// Beugungsverlust einer Schneide (ITU-R P.526-15, Näherung für v > -0.78)
const knife = (v) => (v > -0.78 ? 6.9 + 20 * Math.log10(Math.sqrt((v - 0.1) ** 2 + 1) + v - 0.1) : 0);
const sensitivity = (sf, bwKHz) => -174 + 10 * Math.log10(bwKHz * 1000) + NOISE_FIGURE + (SF_SNR[sf] ?? -17.5);
const r1 = (x) => Math.round(x * 10) / 10;

function createPlanner({ url, httpErr, log, fetchImpl = (...a) => fetch(...a) }) {
  const enabled = !!url && url !== 'off';
  const cache = new Map(); // "lat,lon" (3 Nachkommastellen, ca. 110 × 75 m, passend zum 90-m-Raster) -> Höhe in m
  const stats = { requests: 0, points: 0, cached: 0, fetched: 0, limited: 0 };
  const keyOf = (p) => `${p.lat.toFixed(3)},${p.lon.toFixed(3)}`;
  const used = [];          // [Zeitpunkt, Anzahl Punkte] der Abrufe (für die Grenzen)
  let blockedUntil = 0;     // nach HTTP 429 bis dahin nichts abrufen
  const sleep = (ms) => new Promise((r) => { const t = setTimeout(r, ms); if (t.unref) t.unref(); });
  const missing = (points) => new Set(points.map(keyOf).filter((k) => !cache.has(k))).size;
  // Wie lange warten, bis n Punkte in alle Zeitfenster passen?
  function waitFor(n) {
    const now = Date.now();
    while (used.length && now - used[0][0] > LIMITS[LIMITS.length - 1][0]) used.shift();
    let wait = Math.max(0, blockedUntil - now);
    for (const [win, max] of LIMITS) {
      const inWin = used.filter(([t]) => now - t < win);
      let sum = inWin.reduce((a, [, k]) => a + k, 0);
      if (n > max) return Infinity;
      for (const [t, k] of inWin) { if (sum + n <= max) break; sum -= k; wait = Math.max(wait, t + win - now + 50); }
    }
    return wait;
  }
  const limitMsg = (sec) => `Open-Meteo erlaubt nur eine begrenzte Zahl von Höhenpunkten (etwa 600 pro Minute, 5000 pro Stunde). Bitte in ${sec > 90 ? `${Math.ceil(sec / 60)} Min.` : `${Math.ceil(sec)} s`} noch einmal versuchen. Bereits geladene Gebiete kosten nichts mehr.`;

  // Höhen holen: höchstens 100 Punkte je Anfrage, gebremst auf die Grenzen. maxWait = so lange darf insgesamt gewartet werden.
  async function elevations(points, { maxWait = 90e3, onProgress } = {}) {
    if (!enabled) throw httpErr(503, 'Höhendaten sind abgeschaltet (ELEVATION_URL).');
    const need = [...new Set(points.map(keyOf).filter((k) => !cache.has(k)))];
    stats.points += points.length; stats.cached += points.length - need.length;
    const until = Date.now() + maxWait;
    let done = 0;
    onProgress?.(0, need.length);
    for (let i = 0; i < need.length; i += 100) {
      const part = need.slice(i, i + 100);
      for (let tries = 0; ; tries++) {
        const w = waitFor(part.length);
        if (w === Infinity || Date.now() + w > until) { stats.limited++; throw httpErr(429, limitMsg(w === Infinity ? 3600 : w / 1000)); }
        if (w > 0) await sleep(w);
        const lat = part.map((k) => k.split(',')[0]).join(','), lon = part.map((k) => k.split(',')[1]).join(',');
        let r, j;
        try {
          stats.requests++;
          used.push([Date.now(), part.length]);
          r = await fetchImpl(`${url}?latitude=${lat}&longitude=${lon}`, { signal: AbortSignal.timeout(15000) });
          if (r.status !== 429) { if (!r.ok) throw new Error(`HTTP ${r.status}`); j = await r.json(); }
        } catch (e) {
          log(`Planer: Höhendaten nicht abrufbar: ${e.message}`);
          throw httpErr(502, `Die Höhendaten sind gerade nicht abrufbar (${e.message}).`);
        }
        if (r.status === 429) {
          // Der Dienst bremst: Wartezeit aus Retry-After (sonst eine Minute), dann einmal neu versuchen
          const ra = Number(r.headers?.get?.('retry-after'));
          blockedUntil = Date.now() + (Number.isFinite(ra) && ra > 0 ? ra * 1000 : 60e3);
          log(`Planer: Open-Meteo meldet zu viele Anfragen (429), Pause bis ${new Date(blockedUntil).toISOString()}`);
          if (tries >= 1) { stats.limited++; throw httpErr(429, limitMsg((blockedUntil - Date.now()) / 1000)); }
          continue;
        }
        if (!Array.isArray(j?.elevation) || j.elevation.length !== part.length) throw httpErr(502, 'Unerwartete Antwort des Höhendienstes.');
        part.forEach((k, n) => cache.set(k, Number(j.elevation[n]) || 0));
        stats.fetched += part.length;
        done += part.length;
        onProgress?.(done, need.length);
        break;
      }
    }
    if (cache.size > 300000) { let n = cache.size - 250000; for (const k of cache.keys()) { cache.delete(k); if (--n <= 0) break; } }
    return points.map((p) => cache.get(keyOf(p)) ?? 0);
  }

  // Funkwerte prüfen und mit den Vorgaben der eigenen Node ergänzen
  function radio(q, defaults) {
    const num = (v, def, lo, hi, what) => {
      if (v === undefined || v === null || v === '') return def;
      const x = Number(v);
      if (!Number.isFinite(x) || x < lo || x > hi) throw httpErr(400, `${what}: erlaubt sind ${lo} bis ${hi}.`);
      return x;
    };
    const sf = num(q.sf, defaults.sf, 5, 12, 'Spreizfaktor'), bw = num(q.bw, defaults.bw, 7.8, 1625, 'Bandbreite');
    return {
      freq: num(q.freq, defaults.freq, 100, 3000, 'Frequenz'), txPower: num(q.txPower, defaults.txPower, -10, 37, 'Sendeleistung'),
      gainA: num(q.gainA, 2, -10, 30, 'Antennengewinn A'), gainB: num(q.gainB, 2, -10, 30, 'Antennengewinn B'), loss: num(q.loss, 0, 0, 40, 'Kabelverlust'),
      hA: num(q.hA, 2, 0, 500, 'Höhe A'), hB: num(q.hB, 2, 0, 500, 'Höhe B'), sf: Math.round(sf), bw,
    };
  }
  const point = (p, what) => {
    const lat = Number(p?.lat), lon = Number(p?.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 85 || Math.abs(lon) > 180) throw httpErr(400, `${what}: ungültige Koordinaten.`);
    return { lat, lon };
  };

  // Vorgaben aus der LoRa-Einstellung der eigenen Node
  function defaultsFrom(lora = {}) {
    const p = lora.usePreset === false ? null : PRESETS[lora.modemPreset || 'LONG_FAST'] || PRESETS.LONG_FAST;
    const sf = p ? p[0] : lora.spreadFactor || 11, bw = p ? p[1] : lora.bandwidth || 250;
    const freq = lora.overrideFrequency || FREQ[lora.region] || 869.525;
    // tx_power 0 = Höchstwert der Region; 20 dBm ist ein vorsichtiger Schätzwert für übliche Geräte
    const txPower = lora.txPower > 0 ? lora.txPower : 20;
    return { region: lora.region || null, preset: p ? lora.modemPreset || 'LONG_FAST' : null, sf, bw, freq, txPower, sensitivity: r1(sensitivity(sf, bw)) };
  }

  async function profile(q, defaults) {
    const a = point(q.a, 'Punkt A'), b = point(q.b, 'Punkt B');
    const R = radio(q, defaults);
    const D = haversine(a, b);
    if (D < 20) throw httpErr(400, 'Die Punkte liegen zu dicht beieinander.');
    if (D > 200e3) throw httpErr(400, 'Höchstens 200 km Entfernung.');
    const n = Math.max(32, Math.min(200, Math.round(D / 90)));
    const pts = Array.from({ length: n + 1 }, (_, i) => ({ lat: a.lat + ((b.lat - a.lat) * i) / n, lon: a.lon + ((b.lon - a.lon) * i) / n }));
    const elev = await elevations(pts);
    const lambda = C / (R.freq * 1e6);
    const eA = elev[0] + R.hA, eB = elev[n] + R.hB;
    let minClear = Infinity, minRatio = Infinity, worst = null;
    const out = [];
    for (let i = 0; i <= n; i++) {
      const d = (D * i) / n;
      const terrain = elev[i] + (d * (D - d)) / (2 * R_EFF);
      const los = eA + ((eB - eA) * i) / n;
      const f1 = i > 0 && i < n ? Math.sqrt((lambda * d * (D - d)) / D) : 0;
      out.push({ d: Math.round(d), ground: r1(elev[i]), terrain: r1(terrain), los: r1(los), f1: r1(f1) });
      if (i === 0 || i === n) continue;
      const clear = los - terrain;
      minClear = Math.min(minClear, clear);
      minRatio = Math.min(minRatio, clear / f1);
      const v = -clear * Math.sqrt((2 / lambda) * (1 / d + 1 / (D - d)));
      if (!worst || v > worst.v) worst = { v, d, height: -clear };
    }
    const diff = knife(worst?.v ?? -10);
    const loss = fspl(D, R.freq);
    const rx = R.txPower + R.gainA + R.gainB - R.loss - loss - diff;
    const sens = sensitivity(R.sf, R.bw);
    const verdict = minRatio >= 0.6 ? 'clear' : minClear >= 0 ? 'fresnel' : 'blocked';
    return {
      a, b, distance: Math.round(D), radio: R, points: out, elevA: r1(elev[0]), elevB: r1(elev[n]),
      minClearance: r1(minClear), fresnelRatio: Math.round(minRatio * 100) / 100, obstacle: worst ? { d: Math.round(worst.d), height: r1(worst.height) } : null,
      fspl: r1(loss), diffraction: r1(diff), rx: r1(rx), sensitivity: r1(sens), margin: r1(rx - sens), verdict,
    };
  }

  // Abdeckung vorbereiten: prüft die Eingaben sofort und sagt, wie viele Höhenpunkte noch fehlen (die kosten Kontingent)
  function coveragePlan(q, defaults) {
    const c = point(q.center, 'Mittelpunkt');
    const R = radio(q, defaults);
    const radius = Number(q.radius ?? 10000);
    if (!(radius >= 500 && radius <= 50000)) throw httpErr(400, 'Radius: erlaubt sind 0,5 bis 50 km.');
    const rays = Math.round(Number(q.rays ?? 36)), steps = Math.round(Number(q.steps ?? 30));
    if (!(rays >= 8 && rays <= 72) || !(steps >= 5 && steps <= 40)) throw httpErr(400, 'Ungültige Auflösung.');
    // Gelände etwas feiner als die ausgegebenen Stücke abtasten (schmale Kämme), aber nicht feiner als das 90-m-Raster
    const sub = Math.max(1, Math.min(2, Math.floor(radius / steps / 150))), m = steps * sub;
    const pts = [c];
    for (let r = 0; r < rays; r++) for (let s = 1; s <= m; s++) pts.push(destination(c, (360 * r) / rays, (radius * s) / m));
    const need = missing(pts);
    // Verteilt auf mehrere Minuten ist das Minutenlimit egal; mehr als eine Stunde Kontingent lehnen wir gleich ab
    if (need > LIMITS[1][1]) throw httpErr(429, `Diese Abdeckung braucht ${need} neue Höhenpunkte, mehr als Open-Meteo in einer Stunde erlaubt. Bitte einen kleineren Radius wählen.`);
    const perMin = LIMITS[0][1];
    return { need, etaSec: Math.max(0, Math.round((need / perMin) * 60) - 60), run: (onProgress) => coverageRun({ c, R, radius, rays, steps, sub, m, pts }, onProgress) };
  }
  async function coverageRun({ c, R, radius, rays, steps, sub, m, pts }, onProgress) {
    const elev = await elevations(pts, { maxWait: 15 * 60e3, onProgress });
    const lambda = C / (R.freq * 1e6), sens = sensitivity(R.sf, R.bw);
    const base = R.txPower + R.gainA + R.gainB - R.loss;
    const e0 = elev[0] + R.hA;
    const cells = [];
    let good = 0, fair = 0;
    for (let r = 0; r < rays; r++) {
      const row = [];
      let maxAng = -Infinity, maxAt = 0;
      for (let s = 1; s <= m; s++) {
        const d = (radius * s) / m;
        const curv = (d * d) / (2 * R_EFF);
        const ground = elev[1 + r * m + (s - 1)] - curv;
        const angRx = (ground + R.hB - e0) / d;
        if (s % sub === 0) {
          let diff = 0, los = angRx >= maxAng;
          if (!los) {
            const h = (maxAng - angRx) * maxAt; // Hindernis über der Linie zum Empfänger
            const v = h * Math.sqrt((2 / lambda) * (1 / maxAt + 1 / Math.max(1, d - maxAt)));
            diff = knife(v);
          }
          const rx = base - fspl(d, R.freq) - diff;
          const st = los && rx >= sens + GOOD_MARGIN ? 2 : rx >= sens ? 1 : 0;
          if (st === 2) good++; else if (st === 1) fair++;
          row.push([st, Math.round(rx)]);
        }
        const ang = (ground - e0) / d;
        if (ang > maxAng) { maxAng = ang; maxAt = d; }
      }
      cells.push(row);
    }
    return { center: c, radius, rays, steps, radio: R, elev: r1(elev[0]), sensitivity: r1(sens), cells, share: { good: good / (rays * steps), fair: fair / (rays * steps) } };
  }

  const coverage = (q, defaults, onProgress) => coveragePlan(q, defaults).run(onProgress);
  return { enabled, profile, coverage, coveragePlan, defaultsFrom, state: () => ({ enabled, cached: cache.size, limits: LIMITS.map(([w, n]) => ({ windowMin: w / 60e3, points: n })), ...stats }), _test: { haversine, destination, fspl, knife, sensitivity } };
}

module.exports = { createPlanner, PRESETS, FREQ };
