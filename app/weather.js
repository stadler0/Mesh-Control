// Funkwetter: Ausbreitungsbedingungen aus Wetterdaten, abgeglichen mit den gemessenen Werten der verbundenen Node.
//
// Quellen (frei kombinierbar, Einstellung in app_settings 'weather'):
//   own        Umweltsensor der eigenen Node (environmentMetrics: Temperatur, Luftfeuchte, Luftdruck)
//   nodes      über Funk empfangene Umweltdaten anderer Nodes (ausgewählte oder automatisch alle im Umkreis)
//   openMeteo  Open-Meteo (immer an, nicht abwählbar): Bodenwerte und Höhenprofil (925/850 hPa) für die Position der Node, auch Vorhersage.
//              Ohne API-Key die kostenlose API, mit Key der kommerzielle Zugang (customer-api.open-meteo.com).
//
// Physik (UKW/UHF, also auch 433/868/915 MHz): Die Reichweite über den Horizont hängt am Brechungsindex der Luft.
//   N = 77,6/T · (p + 4810 · e/T)   (T in K, p und Wasserdampfdruck e in hPa)
// Entscheidend ist, wie schnell N mit der Höhe abnimmt (dN/dh in N-Einheiten pro km). Normal sind etwa −40 N/km.
//   ≤ −157   Ducting möglich (Wellen werden in einer Schicht geführt, ungewöhnlich große Reichweite)
//   −157…−79 Überbrechung (spürbar mehr Reichweite)
//   −79…0    normal
//   > 0      Unterbrechung (weniger Reichweite)
// Ohne Höhenprofil (nur Sensoren am Boden) lässt sich der Gradient nicht berechnen; dann zeigt die Seite die Bodenwerte und
// vergleicht sie mit den Messungen, bewertet aber nicht.
// Regen dämpft bei diesen Frequenzen praktisch nicht; nasses Laub und Bewuchs schon etwas (nicht berechnet).
//
// "Auf echten Daten": je Stunde die direkt gehörten Nodes (0 Hops, ohne MQTT) und deren SNR-Abweichung vom eigenen Mittel
// (gleicht aus, dass zu verschiedenen Zeiten verschiedene Nodes senden), dazu die größte Entfernung direkt gehörter Nodes.
// Daraus Korrelationen mit den Wetterwerten und der Vergleich "bessere Bedingungen" gegen "normal".
'use strict';

const httpErr = (status, message) => Object.assign(new Error(message), { status });
const nodeId = (num) => `!${(num >>> 0).toString(16).padStart(8, '0')}`;
const RANGES = { '48h': 2, '7d': 7, '30d': 30 };
const CACHE_MS = 30 * 60e3;
const DEFAULTS = { sources: { own: true, nodes: true, openMeteo: true }, nodes: [], radiusKm: 25, apiKey: '', lat: null, lon: null };
const HOURLY = ['temperature_2m', 'relative_humidity_2m', 'surface_pressure', 'precipitation', 'cloud_cover',
  'temperature_925hPa', 'relative_humidity_925hPa', 'geopotential_height_925hPa',
  'temperature_850hPa', 'relative_humidity_850hPa', 'geopotential_height_850hPa'];

// ---- Physik ----------------------------------------------------------------------------------------------------------------
const satVap = (t) => 6.1094 * Math.exp((17.625 * t) / (t + 243.04));          // hPa, Magnus-Formel
function refractivity(tC, rh, p) {
  if (tC == null || rh == null || p == null) return null;
  const T = tC + 273.15, e = (rh / 100) * satVap(tC);
  return (77.6 / T) * (p + (4810 * e) / T);
}
function dewPoint(tC, rh) {
  if (tC == null || !(rh > 0)) return null;
  const g = Math.log(rh / 100) + (17.625 * tC) / (243.04 + tC);
  return (243.04 * g) / (17.625 - g);
}
function classify(grad) {
  if (grad == null || !Number.isFinite(grad)) return null;
  return grad <= -157 ? 'duct' : grad <= -79 ? 'super' : grad <= 0 ? 'normal' : 'sub';
}
function pearson(xs, ys) {
  const n = xs.length;
  if (n < 12) return null;
  let sx = 0, sy = 0; for (let i = 0; i < n; i++) { sx += xs[i]; sy += ys[i]; }
  const mx = sx / n, my = sy / n;
  let a = 0, bx = 0, by = 0;
  for (let i = 0; i < n; i++) { const dx = xs[i] - mx, dy = ys[i] - my; a += dx * dy; bx += dx * dx; by += dy * dy; }
  return bx > 0 && by > 0 ? a / Math.sqrt(bx * by) : null;
}
const r1 = (v, d = 1) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 10 ** d) / 10 ** d);
const H = 3600e3;
const hourOf = (ms) => Math.floor(ms / H) * H;

function haversine(a, b) {
  const R = 6371e3, rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad, dLon = (b.lon - a.lon) * rad;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}

function createWeather({ adminPool, log, getSession, fetchImpl = globalThis.fetch }) {
  let cfg = JSON.parse(JSON.stringify(DEFAULTS));
  const cache = new Map(); // URL ohne Key -> { at, data }

  async function get(key) { return (await adminPool.query('SELECT value FROM app_settings WHERE key = $1', [key])).rows[0]?.value; }
  async function put(key, value) {
    await adminPool.query('INSERT INTO app_settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [key, value]);
  }
  async function init() {
    try { const o = JSON.parse((await get('weather')) || '{}'); cfg = { ...cfg, ...o, sources: { ...cfg.sources, ...(o.sources || {}) } }; } catch { /* Standard */ }
    cfg.sources.openMeteo = true; // Grundlage (Höhenprofil, Vorhersage): immer an, Sensoren sind wählbar
  }
  const publicCfg = () => ({ sources: cfg.sources, nodes: cfg.nodes, radiusKm: cfg.radiusKm, keySet: !!cfg.apiKey, lat: cfg.lat, lon: cfg.lon });

  async function save(d = {}) {
    const n = JSON.parse(JSON.stringify(cfg));
    if (d.sources && typeof d.sources === 'object') for (const k of ['own', 'nodes']) if (d.sources[k] !== undefined) n.sources[k] = !!d.sources[k];
    if (d.nodes !== undefined) {
      if (!Array.isArray(d.nodes) || d.nodes.length > 50) throw httpErr(400, 'Ungültige Auswahl der Nodes.');
      n.nodes = [...new Set(d.nodes.map((x) => Number(x) >>> 0).filter((x) => x > 0 && x !== 0xffffffff))];
    }
    if (d.radiusKm !== undefined) {
      const v = Number(d.radiusKm);
      if (!Number.isFinite(v) || v < 1 || v > 200) throw httpErr(400, 'Umkreis: 1 bis 200 km.');
      n.radiusKm = Math.round(v);
    }
    // Eigener Standort (für Nodes ohne GPS und ohne feste Position); beide leer = Position der Node
    if (d.lat !== undefined || d.lon !== undefined) {
      const empty = (v) => v === null || v === '' || v === undefined;
      if (empty(d.lat) && empty(d.lon)) { n.lat = null; n.lon = null; } else {
        const la = Number(String(d.lat).replace(',', '.')), lo = Number(String(d.lon).replace(',', '.'));
        if (!Number.isFinite(la) || la < -90 || la > 90 || !Number.isFinite(lo) || lo < -180 || lo > 180 || (la === 0 && lo === 0)) throw httpErr(400, 'Ungültiger Standort.');
        n.lat = Math.round(la * 1e4) / 1e4; n.lon = Math.round(lo * 1e4) / 1e4;
      }
    }
    if (d.apiKey !== undefined) {
      const k = String(d.apiKey).trim();
      if (k.length > 100 || /[^A-Za-z0-9_\-.]/.test(k)) throw httpErr(400, 'Der API-Key enthält ungültige Zeichen.');
      n.apiKey = k; // leer = kostenlose API
    }
    cfg = n;
    await put('weather', JSON.stringify(cfg));
    cache.clear();
    return { settings: publicCfg() };
  }

  // ---- Open-Meteo ------------------------------------------------------------------------------------------------------------
  async function openMeteo(home, days) {
    // OPEN_METEO_URL: anderer Endpunkt (eigener Open-Meteo-Server oder Tests)
    const base = process.env.OPEN_METEO_URL || (cfg.apiKey ? 'https://customer-api.open-meteo.com/v1/forecast' : 'https://api.open-meteo.com/v1/forecast');
    // Auf 2 Stellen gerundet (etwa 1 km): reicht für das Wettermodell und verrät den Standort nicht genauer als nötig
    const q = `latitude=${home.lat.toFixed(2)}&longitude=${home.lon.toFixed(2)}&hourly=${HOURLY.join(',')}&past_days=${Math.min(days, 92)}&forecast_days=2&timezone=UTC&timeformat=unixtime`;
    const key = `${base}?${q}`;
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.data;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 15000);
    const url = cfg.apiKey ? `${key}&apikey=${encodeURIComponent(cfg.apiKey)}` : key;
    const get = () => fetchImpl(url, { signal: ctl.signal, headers: { 'User-Agent': 'Mesh-Control' } });
    try {
      // Ein zweiter Versuch bei Netzfehlern (der erste Abruf nach dem Start scheitert gelegentlich an der Namensauflösung)
      const r = await get().catch((e) => { if (e.name === 'AbortError') throw e; return new Promise((ok) => setTimeout(ok, 1500)).then(get); });
      const j = await r.json().catch(() => null);
      if (!r.ok) throw new Error(j?.reason || `HTTP ${r.status}`);
      const hh = j.hourly || {};
      const rows = (hh.time || []).map((t, i) => {
        const o = { t: t * 1000 };
        for (const v of HOURLY) o[v] = hh[v]?.[i] ?? null;
        return o;
      });
      const data = { elevation: j.elevation ?? 0, rows };
      cache.set(key, { at: Date.now(), data });
      if (cache.size > 20) cache.delete(cache.keys().next().value);
      return data;
    } finally { clearTimeout(timer); }
  }

  // Gradient Boden -> nächste Druckfläche über Grund (925 hPa, sonst 850 hPa), in N-Einheiten pro km
  function gradientOf(row, elevation, surface) {
    const n0 = refractivity(surface.temp, surface.rh, surface.p);
    if (n0 == null) return { n0: null, grad: null, inversion: null };
    for (const lv of ['925', '850']) {
      const z = row[`geopotential_height_${lv}hPa`], t = row[`temperature_${lv}hPa`], rh = row[`relative_humidity_${lv}hPa`];
      if (z == null || t == null || rh == null) continue;
      const dh = (z - elevation) / 1000;
      if (dh < 0.15) continue; // Druckfläche liegt (fast) im Gelände
      const n1 = refractivity(t, rh, Number(lv));
      // Inversion: oben wärmer als nach der Standardatmosphäre (−6,5 K/km) zu erwarten
      return { n0, grad: (n1 - n0) / dh, inversion: t > surface.temp - 6.5 * dh + 1, level: Number(lv), dh };
    }
    return { n0, grad: null, inversion: null };
  }

  // ---- Daten aus dem eigenen Netz ---------------------------------------------------------------------------------------------
  async function sensorNodes(s, home) {
    const { rows } = await s.pool.query(`SELECT t.num, count(*)::int AS n, max(t.time) AS last, n.long_name, n.short_name, n.lat, n.lon
      FROM telemetry t LEFT JOIN nodes n ON n.num = t.num
      WHERE t.kind = 'environmentMetrics' AND t.time > now() - interval '30 days' AND t.time < now() + interval '1 hour'
        AND (t.data ? 'temperature' OR t.data ? 'relativeHumidity' OR t.data ? 'barometricPressure')
      GROUP BY t.num, n.long_name, n.short_name, n.lat, n.lon ORDER BY max(t.time) DESC LIMIT 100`);
    return rows.map((r) => {
      const num = Number(r.num);
      const km = home && r.lat != null ? haversine(home, { lat: r.lat, lon: r.lon }) / 1000 : null;
      return { num, id: nodeId(num), name: r.long_name || r.short_name || nodeId(num), self: num === s.num, count: r.n, last: r.last, km: r1(km) };
    });
  }

  // Stundenwerte der Sensoren. Erst je Node und Stunde mitteln, dann über die Nodes (jede Node zählt gleich).
  // Früher wurden alle Meldungen einer Stunde zusammen gemittelt: Eine Node, die nur alle ein, zwei Stunden sendet, war dann
  // stundenweise dabei und stundenweise nicht, und die Kurve sprang (besonders, wenn sie drinnen misst).
  // - Der letzte Wert einer Node gilt bis zu CARRY_H Stunden weiter, damit selten sendende Nodes nicht stundenweise fehlen.
  // - Sensoren, deren Temperatur im Median mehr als INDOOR_DIFF °C vom Wettermodell (ohne Modell: vom Median der anderen,
  //   mindestens zwei Sensoren) abweicht, messen offenbar drinnen oder in der Sonne: Temperatur und Luftfeuchte zählen nicht,
  //   der Luftdruck schon (der ist drinnen derselbe).
  const CARRY_H = 3;
  const INDOOR_DIFF = 6;
  async function sensorSeries(s, nums, from, refTemp = () => null) {
    const out = new Map();
    out.indoor = [];
    if (!nums.length) return out;
    const { rows } = await s.pool.query(`SELECT date_trunc('hour', time) AS h, num,
        avg((data->>'temperature')::float) FILTER (WHERE data ? 'temperature' AND (data->>'temperature')::float BETWEEN -50 AND 70) AS temp,
        -- Sensoren (z. B. SHT4x) melden bei gesättigter Luft leicht über 100 %: bis 105 % gilt als 100 %
        avg(least((data->>'relativeHumidity')::float, 100)) FILTER (WHERE (data->>'relativeHumidity')::float BETWEEN 1 AND 105) AS rh,
        avg((data->>'barometricPressure')::float) FILTER (WHERE (data->>'barometricPressure')::float BETWEEN 500 AND 1100) AS p,
        max(time) AS last
      FROM telemetry WHERE kind = 'environmentMetrics' AND num = ANY($1::bigint[]) AND time >= $2 AND time < now() + interval '1 hour'
      GROUP BY 1, 2 ORDER BY 1`, [nums, new Date(from)]);
    const median = (a) => { const v = [...a].sort((x, y) => x - y); const m = v.length >> 1; return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2; };
    const byHour = new Map();
    const byNode = new Map();
    for (const r of rows) {
      const x = { h: r.h.getTime(), num: Number(r.num), temp: r.temp, rh: r.rh, p: r.p, last: r.last?.getTime() ?? null };
      byHour.set(x.h, [...(byHour.get(x.h) || []), x]);
      byNode.set(x.num, [...(byNode.get(x.num) || []), x]);
    }
    // Drinnen erkennen
    for (const [num, l] of byNode) {
      const diffs = [];
      for (const x of l) {
        if (x.temp == null) continue;
        let ref = refTemp(x.h);
        if (ref == null) {
          const others = byHour.get(x.h).filter((y) => y.num !== num && y.temp != null).map((y) => y.temp);
          if (others.length >= 2) ref = median(others);
        }
        if (ref != null) diffs.push(x.temp - ref);
      }
      if (diffs.length >= 3 && Math.abs(median(diffs)) > INDOOR_DIFF) out.indoor.push(num);
    }
    for (const num of out.indoor) for (const x of byNode.get(num)) { x.temp = null; x.rh = null; }
    if (!byHour.size) return out;
    // Stundenreihe: je Node der letzte Wert (höchstens CARRY_H Std. alt), dann Mittel über die Nodes
    const hours = [...byHour.keys()];
    const end = Math.min(Math.max(...hours) + (CARRY_H - 1) * H, hourOf(Date.now()));
    const lastOf = new Map();   // num -> { temp: {v, h}, rh: …, p: …, last }
    for (let t = Math.min(...hours); t <= end; t += H) {
      for (const x of byHour.get(t) || []) {
        const st = lastOf.get(x.num) || {};
        for (const k of ['temp', 'rh', 'p']) if (x[k] != null) st[k] = { v: x[k], h: t };
        if (x.last != null) st.last = x.last;
        lastOf.set(x.num, st);
      }
      const o = { temp: null, rh: null, p: null, last: null };
      for (const k of ['temp', 'rh', 'p']) {
        const vals = [];
        for (const st of lastOf.values()) {
          if (st[k] && t - st[k].h < CARRY_H * H) { vals.push(st[k].v); if (o.last == null || st.last > o.last) o.last = st.last; }
        }
        if (vals.length) o[k] = vals.reduce((a, b) => a + b, 0) / vals.length;
      }
      if (o.temp != null || o.rh != null || o.p != null) out.set(t, o);
    }
    return out;
  }

  // Bewegte Nodes (Tracker, Handy in der Tasche): Stunden, in denen eine Node mehr als MOVED_KM von ihrem üblichen Standort
  // (Median ihrer Positionen im Zeitraum) entfernt war, zählen nicht mit. Ihr SNR ändert sich dann durch den Weg, nicht durchs Wetter.
  const MOVED_KM = 0.3;
  function placeOf(posRows) {
    const byNode = new Map();
    for (const r of posRows) {
      const num = Number(r.num);
      const l = byNode.get(num) || [];
      l.push({ h: r.h.getTime(), lat: r.lat, lon: r.lon });
      byNode.set(num, l);
    }
    const med = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
    const out = new Map();
    for (const [num, l] of byNode) {
      l.sort((a, b) => a.h - b.h);
      const ref = { lat: med(l.map((x) => x.lat)), lon: med(l.map((x) => x.lon)) };
      // Position je Stunde: letzte bekannte (bis zur nächsten Meldung fortgeschrieben)
      out.set(num, { ref, at: (h) => { let p = null; for (const x of l) { if (x.h > h) break; p = x; } return p || l[0]; } });
    }
    return out;
  }

  async function linkSeries(s, from, home) {
    const [pk, pos, hist] = await Promise.all([
      s.pool.query(`SELECT date_trunc('hour', rx_time) AS h, from_num, avg(snr)::float AS snr, avg(rssi)::float AS rssi, count(*)::int AS n
        FROM packets WHERE rx_time >= $1 AND rx_time < now() + interval '1 hour' AND hops = 0 AND NOT via_mqtt AND NOT replay AND NOT is_local
          AND snr IS NOT NULL AND from_num <> $2 GROUP BY 1, 2`, [new Date(from), s.num]),
      s.pool.query('SELECT num, lat, lon FROM nodes WHERE lat IS NOT NULL AND NOT (lat = 0 AND lon = 0)'),
      s.pool.query(`SELECT num, date_trunc('hour', time) AS h, avg(lat)::float AS lat, avg(lon)::float AS lon FROM positions
        WHERE time >= $1 AND num <> $2 AND NOT (lat = 0 AND lon = 0) GROUP BY 1, 2`, [new Date(from), s.num]),
    ]);
    const where = new Map(pos.rows.map((r) => [Number(r.num), { lat: r.lat, lon: r.lon }]));
    const places = placeOf(hist.rows);
    // Wo war die Node in dieser Stunde? null = unterwegs (nicht mitzählen)
    const posAt = (num, h) => {
      const pl = places.get(num);
      if (!pl) return where.get(num) || null;
      const p = pl.at(h);
      return haversine(pl.ref, p) / 1000 > MOVED_KM ? null : p;
    };
    const moved = new Set();
    const rows = pk.rows.filter((r) => {
      const num = Number(r.from_num), h = r.h.getTime();
      if (places.has(num) && !posAt(num, h)) { moved.add(`${num}`); return false; }
      return true;
    });
    // Mittel je Node über den ganzen Zeitraum (für die Abweichung)
    const mean = new Map();
    for (const r of rows) { const m = mean.get(Number(r.from_num)) || { s: 0, n: 0 }; m.s += r.snr * r.n; m.n += r.n; mean.set(Number(r.from_num), m); }
    const out = new Map();
    out.moved = moved.size;
    for (const r of rows) {
      const num = Number(r.from_num), h = r.h.getTime();
      const m = mean.get(num);
      const o = out.get(h) || { nodes: 0, anomS: 0, anomW: 0, snrS: 0, snrN: 0, maxKm: null };
      o.nodes++;
      if (m.n >= 6) { const w = Math.min(r.n, 10); o.anomS += (r.snr - m.s / m.n) * w; o.anomW += w; }
      o.snrS += r.snr * r.n; o.snrN += r.n;
      const p = posAt(num, h);
      if (home && p) { const km = haversine(home, p) / 1000; if (km < 300 && (o.maxKm == null || km > o.maxKm)) o.maxKm = km; }
      out.set(h, o);
    }
    return out;
  }

  // ---- Ansicht -----------------------------------------------------------------------------------------------------------------
  async function view(connId, rangeIn) {
    const s = getSession(connId);
    if (!s) throw httpErr(503, 'Es ist keine Node verbunden.');
    const range = RANGES[rangeIn] ? rangeIn : '7d';
    const days = RANGES[range];
    const now = Date.now();
    const from = hourOf(now - days * 86400e3);
    const home = cfg.lat != null ? { lat: cfg.lat, lon: cfg.lon } : s.core.homePosition();
    const notes = [];

    // Quellen bestimmen
    const all = await sensorNodes(s, home);
    const autoPick = (x) => !x.self && x.km != null && x.km <= cfg.radiusKm;
    const others = cfg.sources.nodes ? all.filter((x) => !x.self && (cfg.nodes.length ? cfg.nodes.includes(x.num) : autoPick(x))) : [];
    const own = cfg.sources.own ? all.find((x) => x.self) : null;
    const used = [...(own ? [own] : []), ...others];

    let om = null, omError = null;
    if (cfg.sources.openMeteo) {
      if (!home) omError = 'Die Position der eigenen Node ist unbekannt. Trag unter „Quellen“ einen Standort ein.';
      else {
        try { om = await openMeteo(home, days); } catch (e) { omError = e.name === 'AbortError' ? 'Zeitüberschreitung' : e.message; log('Open-Meteo:', omError); }
      }
    }
    const omBy = new Map((om?.rows || []).map((r) => [r.t, r]));
    const sensors = await sensorSeries(s, used.map((x) => x.num), from, (t) => omBy.get(t)?.temperature_2m ?? null);
    for (const x of used) if (sensors.indoor.includes(x.num)) x.indoor = true;
    const links = await linkSeries(s, from, home);

    // Stundenreihe der Vergangenheit
    const series = [];
    for (let t = from; t <= hourOf(now); t += H) {
      const sen = sensors.get(t) || {};
      const o = omBy.get(t);
      // Bodenwerte: gemessen vor Modell (der Sensor sitzt dort, wo die Antenne ist)
      const surface = {
        temp: sen.temp ?? o?.temperature_2m ?? null,
        rh: sen.rh ?? o?.relative_humidity_2m ?? null,
        p: sen.p ?? o?.surface_pressure ?? null,
      };
      const g = o ? gradientOf(o, om.elevation, surface) : { n0: refractivity(surface.temp, surface.rh, surface.p), grad: null, inversion: null };
      const l = links.get(t);
      series.push({
        t, temp: r1(surface.temp), rh: r1(surface.rh, 0), p: r1(surface.p), dew: r1(dewPoint(surface.temp, surface.rh)),
        rain: o?.precipitation ?? null, n: r1(g.n0, 0), grad: r1(g.grad, 0), cls: classify(g.grad), inversion: g.inversion,
        measured: sen.temp != null || sen.rh != null || sen.p != null,
        direct: l ? l.nodes : null, snr: l?.snrN ? r1(l.snrS / l.snrN) : null, anom: l?.anomW ? r1(l.anomS / l.anomW, 2) : null, maxKm: r1(l?.maxKm),
      });
    }
    // Vorhersage (nur mit Open-Meteo)
    const forecast = (om?.rows || []).filter((r) => r.t > hourOf(now) && r.t <= now + 36 * H).map((r) => {
      const surface = { temp: r.temperature_2m, rh: r.relative_humidity_2m, p: r.surface_pressure };
      const g = gradientOf(r, om.elevation, surface);
      return { t: r.t, temp: r1(surface.temp), rh: r1(surface.rh, 0), grad: r1(g.grad, 0), cls: classify(g.grad), inversion: g.inversion, rain: r.precipitation };
    });

    // Jetzt: letzte Stunde mit Daten, Drucktendenz über 3 Std.
    const withData = series.filter((x) => x.temp != null || x.rh != null || x.p != null);
    const cur = withData[withData.length - 1] || null;
    const p3 = cur ? series.find((x) => x.t === cur.t - 3 * H)?.p : null;
    const current = cur ? { ...cur, trend3h: cur.p != null && p3 != null ? r1(cur.p - p3) : null, ageMin: Math.max(0, Math.round((now - (sensors.get(cur.t)?.last ?? Math.min(cur.t + 30 * 60e3, now))) / 60000)) } : null;

    // Abgleich mit den Messungen
    const pairs = (fx, fy) => { const xs = [], ys = []; for (const r of series) { const x = fx(r), y = fy(r); if (x != null && y != null) { xs.push(x); ys.push(y); } } return [xs, ys]; };
    const corrOf = (xk, yk) => { const [xs, ys] = pairs((r) => r[xk], (r) => (yk === 'direct' ? (r.direct || null) : r[yk])); const r = pearson(xs, ys); return { x: xk, y: yk, r: r1(r, 2), n: xs.length }; };
    const corr = [];
    for (const x of ['rh', 'temp', 'p', 'n', 'grad']) for (const y of ['anom', 'direct']) {
      const c = corrOf(x, y);
      if (c.n) corr.push(c);
    }
    // Vergleich der Messwerte nach Klasse (mit Höhenprofil) bzw. nach Luftfeuchte (nur Bodenwerte)
    const groupBy = (key, label) => {
      const g = new Map();
      for (const r of series) {
        const k = key(r);
        if (k == null || r.anom == null) continue;
        const o = g.get(k) || { key: k, label: label(k), hours: 0, anom: 0, direct: 0, maxKm: [] };
        o.hours++; o.anom += r.anom; o.direct += r.direct || 0;
        if (r.maxKm != null) o.maxKm.push(r.maxKm);
        g.set(k, o);
      }
      return [...g.values()].map((o) => ({ key: o.key, hours: o.hours, anom: r1(o.anom / o.hours, 2), direct: r1(o.direct / o.hours),
        maxKm: o.maxKm.length ? r1(o.maxKm.sort((a, b) => a - b)[Math.floor(o.maxKm.length * 0.9)]) : null }));
    };
    const hasGrad = series.some((r) => r.cls);
    const compare = hasGrad
      ? { by: 'cls', groups: groupBy((r) => r.cls, (k) => k) }
      : { by: 'rh', groups: groupBy((r) => (r.rh == null ? null : r.rh >= 85 ? 'humid' : r.rh >= 60 ? 'mid' : 'dry'), (k) => k) };

    if (!used.length && !om) notes.push('noSource');
    if (!hasGrad) notes.push('noProfile');
    if (series.filter((r) => r.anom != null).length < 24) notes.push('fewLinks');
    if (links.moved) notes.push('moved');
    if (sensors.indoor.length) notes.push('indoor');

    return {
      range, home: home ? { lat: home.lat, lon: home.lon } : null, settings: publicCfg(),
      sources: { own: own || null, nodes: others, available: all.filter((x) => !x.self), openMeteo: cfg.sources.openMeteo ? { ok: !!om, error: omError, elevation: om?.elevation ?? null, paid: !!cfg.apiKey } : null },
      current, series, forecast, corr, compare, notes,
    };
  }

  return { init, view, save, _test: { refractivity, classify, pearson, dewPoint } };
}

module.exports = { createWeather, refractivity, classify };
