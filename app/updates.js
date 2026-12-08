// Hinweis auf neue Versionen: fragt alle 12 Stunden die Releases auf GitHub ab (ohne Daten über die Installation zu senden).
// Abschalten mit UPDATE_CHECK=false.
'use strict';

const REPO = 'stadler0/Mesh-Control';
const parse = (v) => { const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(v || '')); return m ? m.slice(1).map(Number) : null; };
const newer = (a, b) => { const x = parse(a), y = parse(b); if (!x || !y) return false; for (let i = 0; i < 3; i++) { if (x[i] !== y[i]) return x[i] > y[i]; } return false; };

function createUpdateCheck({ current, enabled, log }) {
  const st = { current, enabled, latest: null, url: null, published: null, checkedAt: null, error: null };
  async function check() {
    if (!enabled) return;
    try {
      const r = await fetch(`https://api.github.com/repos/${REPO}/releases?per_page=10`, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': `mesh-control/${current}` }, signal: AbortSignal.timeout(15000),
      });
      if (!r.ok) throw new Error(`GitHub antwortet ${r.status}`);
      const list = (await r.json()).filter((x) => !x.draft && parse(x.tag_name));
      list.sort((a, b) => (newer(a.tag_name, b.tag_name) ? -1 : newer(b.tag_name, a.tag_name) ? 1 : 0));
      const top = list[0];
      Object.assign(st, { latest: top ? top.tag_name.replace(/^v/, '') : null, url: top?.html_url || null, published: top?.published_at || null, checkedAt: new Date().toISOString(), error: null });
      if (top && newer(top.tag_name, current)) log(`Neue Version verfügbar: ${top.tag_name} (${top.html_url})`);
    } catch (e) {
      st.error = e.message;
      st.checkedAt = new Date().toISOString();
    }
  }
  if (enabled) {
    setTimeout(check, 20000).unref();
    setInterval(check, 12 * 3600 * 1000).unref();
  }
  return { check, state: () => ({ ...st, updateAvailable: !!(st.latest && newer(st.latest, current)) }) };
}

module.exports = { createUpdateCheck, newer };
