// Zwei-Faktor-Anmeldung (TOTP nach RFC 6238: HMAC-SHA1, 30 s, 6 Ziffern) und Wiederherstellungscodes, ohne Bibliothek.
// Dazu die Passwortregel. Reine Funktionen, damit sie sich ohne Server testen lassen.
'use strict';

const crypto = require('crypto');

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function base32Encode(buf) {
  let bits = 0, val = 0, out = '';
  for (const b of buf) {
    val = (val << 8) | b; bits += 8;
    while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(val << (5 - bits)) & 31];
  return out;
}
function base32Decode(s) {
  const clean = String(s || '').toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0, val = 0;
  const out = [];
  for (const ch of clean) {
    const i = B32.indexOf(ch);
    if (i < 0) throw new Error('Ungültiger Base32-Text');
    val = (val << 5) | i; bits += 5;
    if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}

const STEP = 30;
const newSecret = () => base32Encode(crypto.randomBytes(20)); // 160 Bit, wie von RFC 4226 empfohlen
function hotp(secretB32, counter) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const mac = crypto.createHmac('sha1', base32Decode(secretB32)).update(msg).digest();
  const o = mac[mac.length - 1] & 15;
  const n = (mac.readUInt32BE(o) & 0x7fffffff) % 1e6;
  return String(n).padStart(6, '0');
}
const stepOf = (ms = Date.now()) => Math.floor(ms / 1000 / STEP);
const totp = (secretB32, ms = Date.now()) => hotp(secretB32, stepOf(ms));

// Prüft einen Code mit ±1 Zeitschritt Spielraum (Uhren von Handy und Server weichen ab). Gibt den passenden Zeitschritt
// zurück (oder null). Schritte bis einschließlich lastStep sind verbraucht: derselbe Code geht nicht zweimal durch.
function verifyTotp(secretB32, code, lastStep = 0, ms = Date.now()) {
  const c = String(code || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(c) || !secretB32) return null;
  const now = stepOf(ms);
  for (const s of [now, now - 1, now + 1]) {
    if (s <= Number(lastStep || 0)) continue;
    const want = Buffer.from(hotp(secretB32, s));
    if (crypto.timingSafeEqual(want, Buffer.from(c))) return s;
  }
  return null;
}

// Link für Authenticator-Apps (als QR-Code angezeigt)
function otpauthUri(secretB32, label = 'Mesh Control', issuer = 'Mesh Control') {
  return `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(label)}?secret=${secretB32}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=${STEP}`;
}

// Wiederherstellungscodes: 10 Stück, je 10 Zeichen aus einem Alphabet ohne verwechselbare Zeichen, Form xxxxx-xxxxx.
// Gespeichert wird nur der SHA-256-Hash der normalisierten Form (Kleinbuchstaben, ohne Bindestrich).
const RC_ALPHA = 'abcdefghjkmnpqrstuvwxyz23456789';
function newRecoveryCodes(n = 10) {
  return Array.from({ length: n }, () => {
    let s = '';
    for (const b of crypto.randomBytes(10)) s += RC_ALPHA[b % RC_ALPHA.length];
    return `${s.slice(0, 5)}-${s.slice(5)}`;
  });
}
const normRecovery = (c) => String(c || '').toLowerCase().replace(/[\s-]/g, '');
const isRecoveryShape = (c) => /^[a-z0-9]{10}$/.test(normRecovery(c));
const hashRecovery = (c) => crypto.createHash('sha256').update(normRecovery(c)).digest('hex');

// Passwortregel: mindestens 10 Zeichen, Klein- und Großbuchstabe, Ziffer, Sonderzeichen (alles außer Buchstaben/Ziffern).
// Gibt null zurück, wenn das Passwort passt, sonst den Fehlertext.
const PW_RULE = 'Das Passwort braucht mindestens 10 Zeichen, darunter Klein- und Großbuchstaben, eine Ziffer und ein Sonderzeichen.';
function passwordProblem(pw) {
  if (typeof pw !== 'string' || pw.length > 200) return PW_RULE;
  if ([...pw].length < 10 || !/\p{Ll}/u.test(pw) || !/\p{Lu}/u.test(pw) || !/\p{Nd}/u.test(pw) || !/[^\p{L}\p{Nd}]/u.test(pw)) return PW_RULE;
  return null;
}

// Einmal-Passwort für neue oder zurückgesetzte Benutzer: gut abtippbar, erfüllt die Regel (etwa 70 Bit)
const PW_ALPHA = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789';
function newPassword() {
  for (;;) {
    const c = Array.from({ length: 12 }, () => PW_ALPHA[crypto.randomInt(PW_ALPHA.length)]).join('');
    const pw = `${c.slice(0, 4)}-${c.slice(4, 8)}-${c.slice(8)}`;
    if (!passwordProblem(pw)) return pw;
  }
}

module.exports = { base32Encode, base32Decode, newSecret, hotp, totp, stepOf, verifyTotp, otpauthUri, newRecoveryCodes, normRecovery, isRecoveryShape, hashRecovery, passwordProblem, newPassword, PW_RULE };
