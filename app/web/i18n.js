// Übersetzung der Oberfläche (Deutsch ist die Quellsprache, Englisch kommt aus i18n-en.js).
// Arbeitet auf der fertigen Seite: Textknoten und die Attribute placeholder/title/aria-label werden beim Einfügen übersetzt
// (MutationObserver). Einträge mit Platzhaltern ({0}, {1} …) werden zu Mustern; was in einem Platzhalter steht, wird
// rekursiv mit übersetzt. Inhalte aus dem Funknetz (Nachrichten, Namen) stehen in Elementen mit translate="no" und
// bleiben unangetastet.
'use strict';
(function (g) {
  const KEY = 'mc.lang';
  const read = () => { try { return localStorage.getItem(KEY); } catch { return null; } };
  const I = {
    lang: read() || 'en',
    exact: new Map(),
    patterns: [],
    missing: new Set(),
    locale() { return I.lang === 'de' ? 'de-DE' : 'en-GB'; },
    set(lang) { I.lang = lang === 'de' ? 'de' : 'en'; try { localStorage.setItem(KEY, I.lang); } catch { /* egal */ } document.documentElement.lang = I.lang; },
    load(dict) {
      for (let [de, en] of Object.entries(dict)) {
        de = de.trim(); en = en.trim(); // Leerzeichen am Rand gehören nicht zum Schlüssel (t() behält sie bei)
        if (/\{\d\}/.test(de)) {
          const names = [];
          const src = de.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\\?\{(\d)\\?\}/g, (_, n) => { names.push(Number(n)); return '([\\s\\S]*?)'; });
          I.patterns.push({ re: new RegExp('^' + src + '$'), names, en, len: de.length });
        } else I.exact.set(de, en);
      }
      I.patterns.sort((a, b) => b.len - a.len); // längere (genauere) Muster zuerst
    },
    // Einen Text übersetzen. Unbekanntes bleibt, wie es ist.
    t(s, depth = 0) {
      if (I.lang === 'de' || s == null) return s;
      const str = String(s);
      const lead = str.match(/^\s*/)[0], tail = str.slice(lead.length).match(/\s*$/)[0];
      const core = str.trim();
      if (!core || !/[A-Za-zÄÖÜäöüß]/.test(core)) return s;
      const hit = I.exact.get(core);
      if (hit != null) return lead + hit + tail;
      if (depth < 4) {
        for (const p of I.patterns) {
          const m = p.re.exec(core);
          if (!m) continue;
          let out = p.en;
          p.names.forEach((n, i) => { out = out.split(`{${n}}`).join(m[i + 1] ? I.t(m[i + 1], depth + 1) : ''); });
          return lead + out + tail;
        }
        // Zusammengesetzte Zeilen ("A · B", "A, B", "A: B") stückweise
        for (const sep of [' · ', ' – ', ': ', ', ']) {
          if (core.includes(sep)) {
            const parts = core.split(sep);
            const tr = parts.map((x) => I.t(x, depth + 1));
            if (tr.some((x, i) => x !== parts[i])) return lead + tr.join(sep) + tail;
          }
        }
      }
      if (depth === 0 && /[äöüßÄÖÜ]|\b(der|die|das|und|nicht|keine?|wird|mit|für)\b/.test(core)) I.missing.add(core);
      return s;
    },
    skip(el) { return !el || (el.closest && el.closest('[translate="no"],script,style,code,pre')); },
    // Schon übersetzte Texte nicht noch einmal übersetzen (sonst wird z. B. „Verbindungen“ → „Links“ → „Left“): das Setzen
    // löst selbst eine Mutation aus. done merkt sich je Textknoten bzw. Element+Attribut den zuletzt gesetzten Wert.
    done: new WeakMap(),
    text(x) {
      const v = x.nodeValue;
      if (I.done.get(x) === v) return;
      const tv = I.t(v);
      if (tv !== v) { I.done.set(x, tv); x.nodeValue = tv; }
    },
    attr(el, a) {
      const v = el.getAttribute(a);
      if (!v) return;
      let m = I.done.get(el);
      if (m?.[a] === v) return;
      const tv = I.t(v);
      if (tv !== v) { if (!m) { m = {}; I.done.set(el, m); } m[a] = tv; el.setAttribute(a, tv); }
    },
    node(n) {
      if (n.nodeType === 3) {
        if (I.skip(n.parentElement)) return;
        I.text(n);
      } else if (n.nodeType === 1) {
        if (I.skip(n)) return;
        for (const a of ['placeholder', 'title', 'aria-label']) I.attr(n, a);
        if (n.tagName === 'INPUT' && (n.type === 'button' || n.type === 'submit') && n.value) n.value = I.t(n.value);
        const w = document.createTreeWalker(n, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
        let x = w.nextNode();
        while (x) {
          if (x.nodeType === 1 && I.skip(x)) { x = w.nextSibling() || I.next(w); continue; }
          if (x.nodeType === 3) I.text(x);
          else for (const a of ['placeholder', 'title', 'aria-label']) I.attr(x, a);
          x = w.nextNode();
        }
      }
    },
    next(w) { while (w.parentNode()) { const s = w.nextSibling(); if (s) return s; } return null; },
    observe(root = document.documentElement) {
      document.documentElement.lang = I.lang;
      if (I.lang === 'de') return;
      I.node(root);
      if (document.title) document.title = I.t(document.title);
      new MutationObserver((list) => {
        if (I.lang === 'de') return;
        for (const m of list) {
          if (m.type === 'characterData') I.node(m.target);
          else if (m.type === 'attributes') I.node(m.target);
          else for (const n of m.addedNodes) I.node(n);
        }
      }).observe(root, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['placeholder', 'title', 'aria-label'] });
      const tt = document.querySelector('title');
      if (tt) new MutationObserver(() => { const v = document.title, tv = I.t(v); if (tv !== v) document.title = tv; }).observe(tt, { childList: true, characterData: true, subtree: true });
    },
  };
  g.I18N = I;
  g.t = (s) => I.t(s);
})(window);
