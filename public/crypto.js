// Bisik crypto — shared by the browser app (app.js) and the tests
// (test/e2e.mjs), so what gets tested is exactly what runs in the browser.
//
// One PBKDF2 run (1,000,000 iterations — above the current OWASP recommendation
// for PBKDF2-HMAC-SHA256) from the shared code produces 64 bytes: the first 32
// bytes are the code key, the next 32 are the room id. The code key never
// encrypts messages directly (v0.5+): it authenticates the session key
// exchange below, and that's all. The room id is deliberately expensive to
// guess too: the old version used a plain SHA-256 of the code, which can be
// tried billions of times per second.
const enc = new TextEncoder();

// Chunked base64 (32 KB at a time) — the all-at-once version (`...` spread)
// throws RangeError on data above a few hundred KB (the v0.2 image bug).
export function b64(buf) {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(s);
}
export const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export async function deriveSession(code) {
  const material = await crypto.subtle.importKey('raw', enc.encode(code), 'PBKDF2', false, ['deriveBits']);
  const salt = await crypto.subtle.digest('SHA-256', enc.encode('bisik-salt-v2:' + code));
  const bits = new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: 1000000, hash: 'SHA-256' }, material, 512));
  const key = await crypto.subtle.importKey('raw', bits.slice(0, 32), 'AES-GCM', false, ['encrypt', 'decrypt']);
  const room = [...bits.slice(32)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return { key, room };
}

// --- Forward secrecy (v0.5+) ------------------------------------------------
// Each side generates an EPHEMERAL ECDH key pair per connection and sends the
// public half to the peer, encrypted under the code key — so only someone
// holding the code can take part in the exchange, while the relay and any
// eavesdropper see nothing usable. The shared secret is stretched with HKDF
// (salted with the room id) into the session key that actually encrypts
// messages. The private halves live only in page memory and are gone when
// the session ends, so recorded traffic stays sealed even if the code leaks
// later. A new connection always means a new pair and a new session key.
export async function makeKeyPair() {
  return crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
}
export async function exportPub(pair) {
  return new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
}
export async function deriveShared(pair, peerPubRaw, room) {
  const secret = await ecdhSecret(pair, peerPubRaw);
  const hkdf = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits']);
  const roomBytes = new Uint8Array(room.match(/.{2}/g).map((h) => parseInt(h, 16)));
  const bits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: roomBytes, info: enc.encode('bisik-session-v1') }, hkdf, 256);
  return crypto.subtle.importKey('raw', bits, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

// The raw ECDH shared secret, shared by the session key (above) and the
// ack key (below) so each is derived from the same secret under a different
// HKDF info string — never the same key bits for two purposes.
async function ecdhSecret(pair, peerPubRaw) {
  const peerPub = await crypto.subtle.importKey('raw', peerPubRaw, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  return crypto.subtle.deriveBits({ name: 'ECDH', public: peerPub }, pair.privateKey, 256);
}

// Ack key (v0.8.1): a second key from the same ECDH secret, used only to
// authenticate delivery receipts. The relay can read and even forge the ack
// id, but it cannot forge the tag without this key — so a fake ✓✓ from the
// server is dropped by the sender instead of marking a message delivered.
export async function deriveAckKey(pair, peerPubRaw, room) {
  const secret = await ecdhSecret(pair, peerPubRaw);
  const hkdf = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits']);
  const roomBytes = new Uint8Array(room.match(/.{2}/g).map((h) => parseInt(h, 16)));
  const bits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: roomBytes, info: enc.encode('bisik-ack-v1') }, hkdf, 256);
  return crypto.subtle.importKey('raw', bits, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

// HMAC-SHA-256 tag over a string, truncated to 16 hex chars (64 bits —
// plenty for a receipt tag, and short enough to ride along in the ack).
export async function hmacWith(key, data) {
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(data)));
  return [...sig.slice(0, 8)].map((x) => x.toString(16).padStart(2, '0')).join('');
}
export async function verifyHmac(key, data, tag) {
  if (typeof tag !== 'string' || tag.length !== 16) return false;
  return (await hmacWith(key, data)) === tag;
}

// Session fingerprint: SHA-256 over the two ECDH public keys, sorted so both
// sides compute the same value regardless of who offered first. Only the
// first 8 hex chars are shown — enough to spot a different session key, and
// it authenticates the exchange itself, not just the code-derived room id.
export async function sessionFingerprint(pubA, pubB) {
  const a = new Uint8Array(pubA), b = new Uint8Array(pubB);
  let cmp = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] !== b[i]) { cmp = a[i] - b[i]; break; }
  }
  if (cmp === 0) cmp = a.length - b.length;
  const first = cmp <= 0 ? a : b, second = cmp <= 0 ? b : a;
  const combined = new Uint8Array(first.length + second.length);
  combined.set(first, 0); combined.set(second, first.length);
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', combined));
  return [...hash.slice(0, 4)].map((x) => x.toString(16).padStart(2, '0')).join('');
}

// Anti-replay: the receiver remembers message ids it has already shown
// (bounded, oldest evicted first) and drops repeats. add() returns true the
// first time an id is seen, false for any repeat.
export function makeSeenCache(limit = 5000) {
  const seen = new Set();
  return {
    add(id) {
      if (seen.has(id)) return false;
      seen.add(id);
      if (seen.size > limit) seen.delete(seen.values().next().value);
      return true;
    },
  };
}

// AES-GCM additional data binds the envelope metadata (kind, mime, id) to
// the ciphertext: a relay that flips any of those fields makes decrypt fail
// instead of silently delivering a relabelled message. `id` is a random
// per-message receipt id (not content): the receiver echoes it back in an
// ack so the sender can mark the message delivered.
function aadFor(kind, mime, id) {
  return enc.encode(`${kind || ''}|${mime || ''}|${id || ''}`);
}

export async function encryptWith(key, kind, data, mime, id) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: aadFor(kind, mime, id) }, key, data);
  return JSON.stringify({ kind, mime, id, iv: b64(iv), ct: b64(ct) });
}

export async function decryptWith(key, envelope) {
  const m = JSON.parse(envelope);
  const data = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: unb64(m.iv), additionalData: aadFor(m.kind, m.mime, m.id) },
    key, unb64(m.ct));
  return { ...m, data };
}
