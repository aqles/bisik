// Bisik — all encryption happens in this browser (WebCrypto).
// The key is derived from the shared code and is NEVER sent to the server.
// The server only receives the room id (to pair two people up) and relays
// ciphertext. Chat history lives only in this page's variables:
// refresh / close the tab = gone. No localStorage/sessionStorage anywhere.
import { deriveSession, encryptWith, decryptWith, makeKeyPair, exportPub, deriveShared, deriveAckKey, hmacWith, verifyHmac, makeSeenCache, sessionFingerprint } from './crypto.js';

const $ = (s) => document.querySelector(s);
const t = (k, v) => window.BisikI18n.t(k, v); // UI language: device language by default (see i18n.js)
const enc = new TextEncoder();
const dec = new TextDecoder();

const WORDS = ['amber','anchor','apple','arrow','atlas','autumn','bamboo','banana','beacon','berry',
  'birch','breeze','bridge','brook','candle','canyon','cedar','cherry','cinder','cliff',
  'cloud','clover','coast','comet','copper','coral','cosmos','cricket','delta','desert',
  'ember','falcon','fern','fjord','flint','forest','garnet','glacier','harbor','hazel',
  'heron','ivory','jasmine','juniper','lagoon','lantern','laurel','linden','meadow','mercury',
  'acorn','almond','apricot','arctic','ash','aspen','avocado','azalea','badger','basil',
  'basket','bay','bear','beaver','beetle','begonia','bison','blackberry','blaze','blossom',
  'blueberry','bolt','bonfire','boulder','branch','brave','brick','bramble','brass','bright',
  'bronze','brown','bubble','buckwheat','bud','buffalo','bulb','bunny','butter','button',
  'cactus','cairn','camel','canvas','captain','carbon','cardinal','carnation','carrot','cascade',
  'castle','celery','chalk','chamomile','chase','chestnut','chick','chili','chip','chocolate',
  'cinnamon','circle','citrus','clay','clementine','cloak','clock','cocoa','coconut','coffee',
  'coin','collar','colony','color','compass','cookie','corn','cotton','couch','cougar',
  'coyote','cranberry','crater','cream','creek','crescent','crocus','crown','crystal','cub',
  'cumin','cup','current','curry','curtain','curve','custard','daffodil','dahlia','daisy','dance',
  'dandelion','dawn','denim','dew','diamond','diary','dill','dinner','diver','dock',
  'dogwood','dollar','dolphin','domino','donut','dove','dragon','dream','drift','drum',
  'duck','dune','dust','eagle','earth','echo','eclipse','edge','eel','egg',
  'elm','emerald','engine','envelope','estate','evening','evergreen','fabric','factory','fairy',
  'feather','fence','festival','fiddle','field','fig','finch','fire','firefly','fish',
  'flag','flame','flamingo','flash','flask','fleet','flood','floor','flour','flower',
  'flute','foam','fog','fork','fortune','fox','frost','fruit','fuchsia','fuel',
  'galaxy','gallery','game','garden','garlic','gas','gate','gazebo','gem','gentle',
  'geranium','ghost','giant','gift','ginger','glass','globe','glory','glove','glow',
  'goat','gold','golf','goose','granite','grape','grass','gravel','green','grove',
  'guitar','gum','gypsum','habit','hail','hair','half','hall','hamlet','hand',
  'handle','happy','harp','harvest','hat','haven','hawk','head','heart','heat',
  'heather','hedge','heath','helix','helmet','help','herb','hero','hidden','high',
  'hiking','hill','hint','hippo','history','hobby','hockey','holiday','hollow','holly',
  'honey','honor','hood','hope','horizon','horn','horse','host','hotel','hound',
  'house','hub','huddle','humble','hunter','hurry','husky','hut','hybrid','ice',
  'icon','idea','idle','igloo','image','impact','inch','index','indigo','ink',
  'inlet','insect','inside','insight','iron','island','iris','jade','jaguar','january',
  'jazz','jeans','jelly','jewel','jigsaw','jog','joke','journey','joy','jubilee',
  'judge','juice','july','jumbo','jump','june','jungle','junior','jupiter','justice'];

let ws, codeKey, roomHash, peerOnline = false;
// Forward secrecy: messages are encrypted with an ephemeral session key,
// re-negotiated on every connection (see offerKey/handleKey below). The code
// key only authenticates that exchange. No session key = nothing can be sent.
let sessionKey = null, ackKey = null, myPair = null, sessionFp = null, offeredKey = false;
const seen = makeSeenCache(); // ids of messages already shown (anti-replay)

// The fingerprint line shows the room fingerprint (from the code) and, once
// the session key is negotiated, the session fingerprint (from the two ECDH
// public keys). Both sides must show the same session fingerprint — if they
// don't, the key exchange was tampered with.
function updateFingerprint() {
  const el = $('#fingerprint');
  if (!el || !roomHash) return;
  el.textContent = '#' + roomHash.slice(0, 6) + (sessionFp ? ' · session #' + sessionFp : '');
}
// A random seat id for this page load, kept only in memory and sent with
// every join: when this tab reconnects, the server replaces our lingering
// old socket instead of counting it as a second person.
const seat = crypto.randomUUID();
let ownTabPeer = false;       // the other seat is this browser's own other tab
let leaving = false;          // true when the user ends the session themselves
let reconnectTimer = null, reconnectAttempts = 0, slowTimer = null;
const pending = new Map(); // message id -> { el, tick, timer } while awaiting its receipt

const encrypt = (kind, data, mime, id) => encryptWith(sessionKey, kind, data, mime, id);
const decrypt = (envelope) => decryptWith(sessionKey, envelope);

// Offer our ephemeral public key to the peer, encrypted under the code key:
// only a code-holder can take part in the exchange. A fresh pair is made for
// every (re)connection, so every session gets its own key. One offer per
// connection (v0.8.1): offering again after the session key is set would
// re-derive a different key on each side and strand in-flight messages, so
// the flag below makes offerKey() a no-op once it has fired.
async function offerKey() {
  if (offeredKey || !ws || ws.readyState !== 1 || !codeKey) return;
  myPair = await makeKeyPair();
  const pub = await exportPub(myPair);
  if (ws.readyState === 1) {
    offeredKey = true;
    ws.send(JSON.stringify({ type: 'key', data: await encryptWith(codeKey, 'key', pub) }));
  }
}
async function handleKey(envelope) {
  // First offer wins: a second key frame after the session key exists is
  // dropped, not re-derived — otherwise the two sides can land on different
  // keys and messages encrypted under the first key stop opening.
  if (sessionKey) return;
  try {
    const d = await decryptWith(codeKey, envelope);
    if (!myPair) await offerKey();
    if (myPair) {
      const peerPub = new Uint8Array(d.data);
      sessionKey = await deriveShared(myPair, peerPub, roomHash);
      ackKey = await deriveAckKey(myPair, peerPub, roomHash);
      sessionFp = await sessionFingerprint(await exportPub(myPair), peerPub);
      updateFingerprint();
      peerStatus();
    }
  } catch { /* a key offer we can't open isn't from a code-holder — ignore */ }
}

// Delivery receipts for our own messages, WhatsApp-style but honest:
// ✓ sent → ✓✓ delivered (your friend's app showed it and acked) or
// ✕ not delivered (the server dropped it — your friend is offline). If no
// ack comes back in 6 s the mark stays "unconfirmed" rather than faking success.
function trackSent(id, el) {
  const tick = document.createElement('div');
  tick.className = 'meta'; tick.textContent = t('sent');
  el.append(tick);
  const timer = setTimeout(() => { pending.delete(id); tick.textContent = t('sentUnconfirmed'); }, 6000);
  pending.set(id, { el, tick, timer });
}
function resolveSent(id, delivered) {
  const p = pending.get(id); if (!p) return;
  pending.delete(id); clearTimeout(p.timer);
  if (delivered) { p.tick.textContent = t('delivered'); return; }
  p.el.classList.add('failed'); p.tick.classList.add('bad');
  p.tick.textContent = t('notDelivered');
}

function systemNote(text) {
  const el = document.createElement('div');
  el.className = 'system'; el.textContent = text;
  $('#messages').append(el); el.scrollIntoView();
}

function addBubble(mine, build) {
  const el = document.createElement('div');
  el.className = 'bubble' + (mine ? ' me' : '');
  build(el);
  $('#messages').append(el); el.scrollIntoView();
  return el;
}

function setStatus(text, online) {
  const s = $('#status');
  s.textContent = text;
  s.classList.toggle('online', !!online);
}

// The join screen's message line (#join-error) carries three kinds of text
// and they must not look alike: real errors are red, in-progress info is
// neutral, and the "server waking up" note is amber (v0.8.2). The text is
// stored as a translation KEY, not a rendered string, so flipping EN/ID
// mid-join re-renders it in the new language instead of stranding the old one.
let joinStatusKey = null, joinStatusKind = 'info';
function setJoinStatus(key, kind = 'info') {
  const el = $('#join-error');
  joinStatusKey = key; joinStatusKind = kind;
  el.textContent = key ? t(key) : '';
  el.classList.toggle('error', kind === 'error');
  el.classList.toggle('info', kind === 'info');
  el.classList.toggle('wake', kind === 'wake');
}

function peerStatus() {
  if (peerOnline && ownTabPeer) setStatus(t('statusOwnTab'), true);
  else if (peerOnline && !sessionKey) setStatus(t('statusSecuring'), true);
  else setStatus(peerOnline ? t('statusConnected')
                            : t('statusWaiting'), peerOnline);
}

// Tabs of the same browser can hear each other over a BroadcastChannel that
// never leaves this device. When the "other person" in the room turns out
// to be your own other tab, say so — and undo any friend-joined title flash.
const bc = ('BroadcastChannel' in window) ? new BroadcastChannel('bisik-tabs') : null;
if (bc) bc.onmessage = (ev) => {
  const m = ev.data || {};
  if (m.room !== roomHash || !codeKey || ownTabPeer) return;
  ownTabPeer = true;
  peerStatus();
  systemNote(t('noteOwnTab'));
  clearInterval(flashTimer); document.title = 'Bisik';
  if (!m.reply) bc.postMessage({ room: roomHash, from: seat, reply: true });
};

// Title flash: if the tab is in the background when your friend arrives or
// leaves, blink the tab title until you come back to it. In-foreground users
// already see the status line, so nothing happens for them. No permission
// prompt, no sound — deliberately quiet.
let flashTimer = null;
function flashTitle(text) {
  if (!document.hidden) return;
  clearInterval(flashTimer);
  let show = false;
  flashTimer = setInterval(() => { document.title = (show = !show) ? text : 'Bisik'; }, 1000);
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) { clearInterval(flashTimer); document.title = 'Bisik'; }
});

// If the visitor flips the language mid-session, refresh the live status
// line (already-printed notes and receipts keep the language they were
// written in — same as a person switching mid-conversation).
window.addEventListener('bisik:lang', () => {
  if (codeKey) peerStatus();
  if (joinStatusKey) setJoinStatus(joinStatusKey, joinStatusKind);
  if (joining) $('#enter-label').textContent = t('cancel'); // apply() just reset it to "Join"
});

function connect() {
  clearTimeout(reconnectTimer);
  $('#reconnect').hidden = true;
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(`${proto}//${location.host}`);
  // Free hosting sleeps when idle and can take ±30 s to wake. Tell the user,
  // so they don't think the app is broken.
  clearTimeout(slowTimer);
  slowTimer = setTimeout(() => {
    if (ws.readyState !== 1) {
      if ($('#chat-screen').hidden) setJoinStatus('noteWaking', 'wake');
      else systemNote(t('noteWaking'));
    }
  }, 10000);
  ws.onopen = () => { clearTimeout(slowTimer); ws.send(JSON.stringify({ type: 'join', room: roomHash, seat })); };
  ws.onmessage = onMessage;
  ws.onclose = onClose;
}

function onClose() {
  if (leaving) return;
  peerOnline = false;
  setStatus(t('statusDisconnected'), false);
  $('#reconnect').hidden = false;
  if ($('#auto-reconnect').checked && reconnectAttempts < 10) {
    const delay = Math.min(1000 * 2 ** reconnectAttempts, 15000);
    reconnectAttempts++;
    systemNote(t('noteReconnecting', { n: Math.round(delay / 1000) }));
    reconnectTimer = setTimeout(connect, delay);
  } else {
    systemNote(t('noteLost'));
  }
}

async function onMessage(ev) {
  const m = JSON.parse(ev.data);
  if (m.type === 'key') {
    await handleKey(m.data);
  } else if (m.type === 'joined') {
    reconnectAttempts = 0;
    endJoin(); // the 45-second join budget is over — we're in
    sessionKey = null; ackKey = null; myPair = null; sessionFp = null; offeredKey = false; // every connection negotiates fresh keys
    $('#reconnect').hidden = true;
    if (bc) bc.postMessage({ room: roomHash, from: seat }); // ask: is the other seat my own tab?
    if ($('#chat-screen').hidden) {
      $('#join-screen').hidden = true;
      $('#chat-screen').hidden = false;
      updateFingerprint();
      systemNote(t('noteSessionStarted'));
    } else {
      systemNote(t('noteReconnected'));
    }
    peerOnline = m.peers > 1; peerStatus();
    if (peerOnline) offerKey();
  } else if (m.type === 'full') {
    leaving = true; // don't reconnect — the server refused us on purpose
    setJoinStatus('errFull', 'error');
    $('#join-screen').hidden = false;
    $('#chat-screen').hidden = true;
    ws.close();
    endJoin();
  } else if (m.type === 'peer') {
    peerOnline = m.online;
    if (!m.online) { ownTabPeer = false; sessionKey = null; ackKey = null; myPair = null; sessionFp = null; offeredKey = false; updateFingerprint(); } // whoever held the other seat is gone — and so is that session's key
    peerStatus();
    if (m.online) offerKey();
    systemNote(m.online ? t('noteFriendJoined') : t('noteFriendLeft'));
    flashTitle(m.online ? t('flashJoined') : t('flashLeft'));
  } else if (m.type === 'dropped') {
    // The server discarded a message because the recipient isn't there.
    // Flag exactly that message — never resend (gone means gone).
    if (m.id) resolveSent(m.id, false);
    else for (const id of [...pending.keys()]) resolveSent(id, false);
  } else if (m.type === 'ack') {
    // A receipt is only believed if it carries a valid HMAC over the id,
    // made with the session's ack key. The relay sees the id and could send
    // its own ack — without the tag it is dropped silently, never ✓✓.
    if (ackKey && m.id && m.mac && await verifyHmac(ackKey, m.id, m.mac)) resolveSent(m.id, true);
  } else if (m.type === 'msg') {
    if (!sessionKey) return; // arrived before the key exchange finished — can't be opened anyway
    try {
      const m2 = await decrypt(m.data);
      if (m2.id && !seen.add(m2.id)) return; // replay of a message already shown — drop it
      if (m2.kind === 'text') addBubble(false, (el) => { el.textContent = dec.decode(m2.data); });
      else addBubble(false, (el) => {
        const img = document.createElement('img');
        img.src = URL.createObjectURL(new Blob([m2.data], { type: m2.mime }));
        img.alt = t('imgAltFriend');
        el.append(img);
      });
      // Shown on screen: acknowledge it so the sender gets their ✓✓. The
      // ack carries an HMAC over the id (see above) so only the peer — the
      // only other holder of the ack key — can produce a believable receipt.
      if (m2.id && ws.readyState === 1 && ackKey) {
        ws.send(JSON.stringify({ type: 'ack', id: m2.id, mac: await hmacWith(ackKey, m2.id) }));
      }
    } catch {
      systemNote(t('noteUnopenable'));
    }
  }
}

function sendPayload(envelope, id) {
  ws.send(JSON.stringify({ type: 'msg', id, data: envelope }));
}

$('#gen').addEventListener('click', () => {
  const pick = () => WORDS[crypto.getRandomValues(new Uint8Array(1))[0] % WORDS.length];
  const num = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, '0');
  $('#code').value = `${pick()}-${pick()}-${pick()}-${pick()}-${pick()}-${pick()}-${num}`;
  setJoinStatus(null);
});

// A random code of 6 words (from 200+ words) + 6 digits is easy to share
// and far harder to guess than the old 4-word code. For serious use, a long
// custom code is still fine (see README).
$('#copy').addEventListener('click', async () => {
  const value = $('#code').value.trim();
  if (!value) { setJoinStatus('errEnterCode', 'error'); return; }
  setJoinStatus(null);
  try { await navigator.clipboard.writeText(value); }
  catch { $('#code').select(); document.execCommand('copy'); } // fallback for older browsers
  const btn = $('#copy');
  btn.textContent = t('copied');
  setTimeout(() => { btn.textContent = t('copy'); }, 1600);
});

// A short custom code is the one weak spot a user can choose for themselves:
// block below 12 characters, warn at 12–15 (a generated code is 40+
// characters and never triggers this).
$('#code').addEventListener('input', () => {
  if (joining) return; // don't wipe the in-progress status while joining
  const n = $('#code').value.trim().length;
  if (n >= 12 && n < 16) setJoinStatus('warnShortCode', 'error');
  else setJoinStatus(null);
});

// Join is a state machine, not a fire-and-forget click (v0.8.2): while a
// join is in progress the button becomes Cancel — its only job then is to
// stop the attempt — a spinner + staged status show where it is, and a
// 45-second budget covers key derivation + server wake-up + the join reply.
// Past that, the attempt is abandoned and Join comes back as "try again":
// the app never just sits there looking broken. A token invalidates any
// attempt a cancel/timeout already abandoned, so a late PBKDF2 result can't
// connect a session the user already walked away from.
let joining = false, joinToken = 0, joinTimer = null;
function setJoiningUI(on) {
  joining = on;
  $('#enter-spinner').hidden = !on;
  $('#enter-label').textContent = t(on ? 'cancel' : 'join');
}
function endJoin() {
  clearTimeout(joinTimer); joinTimer = null;
  clearTimeout(slowTimer);
  clearTimeout(reconnectTimer); reconnectTimer = null;
  if (joining) setJoiningUI(false);
}
function cancelJoin() {
  joinToken++; // abandon whatever is in flight
  leaving = true; // so closing the socket doesn't trigger auto-reconnect
  if (ws) ws.close();
  setJoinStatus(null);
  endJoin();
}
$('#enter').addEventListener('click', async () => {
  if (joining) { cancelJoin(); return; } // the button is Cancel while joining
  // The code is used exactly as typed (capitals are different characters) —
  // forcing lowercase would silently weaken custom codes.
  const code = $('#code').value.trim();
  if (code.length < 12) { setJoinStatus('errShortCode', 'error'); return; }
  const token = ++joinToken;
  setJoiningUI(true);
  setJoinStatus('notePreparing', 'info');
  joinTimer = setTimeout(() => {
    if (token !== joinToken) return;
    joinToken++; // abandon the attempt
    leaving = true;
    if (ws) ws.close();
    setJoinStatus('errJoinTimeout', 'error');
    endJoin();
  }, 45000);
  ({ key: codeKey, room: roomHash } = await deriveSession(code));
  if (token !== joinToken) return; // cancelled / timed out while deriving
  leaving = false;
  setJoinStatus('noteConnecting', 'info');
  connect();
});

$('#reconnect').addEventListener('click', () => { reconnectAttempts = 0; connect(); });

$('#composer').addEventListener('submit', async (e) => {
  e.preventDefault();
  const text = $('#text').value.trim();
  if (!text || !ws || ws.readyState !== 1) {
    if (text) systemNote(t('noteNotConnectedMsg'));
    return;
  }
  $('#text').value = '';
  const id = crypto.randomUUID();
  const el = addBubble(true, (b) => { b.textContent = text; });
  trackSent(id, el);
  // No session key = no peer secured yet: the message has nowhere safe to
  // go, so it dies right here — the same honest ✕, just without the server.
  if (!sessionKey) { resolveSent(id, false); return; }
  sendPayload(await encrypt('text', enc.encode(text), undefined, id), id);
});

// Re-encode an image through a canvas before sending: camera photos carry
// EXIF metadata (GPS location, device info) and your friend doesn't need it.
// Drawing the pixels into a fresh canvas leaves all of that behind. If the
// browser can't decode the image, return null — never fall back to the raw
// file, or the EXIF we just promised to strip would go out intact.
async function stripImage(file) {
  try {
    const bmp = await createImageBitmap(file);
    const c = document.createElement('canvas');
    c.width = bmp.width; c.height = bmp.height;
    c.getContext('2d').drawImage(bmp, 0, 0);
    const blob = await new Promise((r) => c.toBlob(r, file.type === 'image/png' ? 'image/png' : 'image/jpeg', 0.92));
    if (blob) return { buf: await blob.arrayBuffer(), mime: blob.type, blob };
  } catch { /* undecodable format — refuse, don't send the raw file */ }
  return null;
}

$('#attach').addEventListener('click', () => $('#file').click());
$('#file').addEventListener('change', async () => {
  const file = $('#file').files[0];
  $('#file').value = '';
  if (!file) return;
  if (!ws || ws.readyState !== 1) { systemNote(t('noteNotConnectedImg')); return; }
  if (file.size > 5 * 1024 * 1024) { systemNote(t('noteTooBig')); return; }
  const stripped = await stripImage(file);
  if (!stripped) { systemNote(t('noteImageUnreadable')); return; }
  const { buf, mime, blob } = stripped;
  if (buf.byteLength > 6_800_000) { systemNote(t('noteTooBig')); return; }
  const id = crypto.randomUUID();
  const el = addBubble(true, (b) => {
    const img = document.createElement('img');
    img.src = URL.createObjectURL(blob); img.alt = t('imgAltMine');
    b.append(img);
  });
  trackSent(id, el);
  if (!sessionKey) { resolveSent(id, false); return; }
  sendPayload(await encrypt('image', buf, mime, id), id);
});

$('#leave').addEventListener('click', () => { leaving = true; location.reload(); }); // reload = everything gone

// Warn before an accidental refresh/close throws the session away — but never
// when the user ends the session on purpose (that's the reload above).
window.addEventListener('beforeunload', (e) => {
  if (codeKey && !leaving) e.preventDefault();
});

// Pre-warm (v0.8.2): the free-tier relay sleeps when idle, so wake it with
// a cheap GET /health while the visitor is still reading and copying the
// code — the wait then happens before they press Join, not after.
// Fire-and-forget: if the server is asleep this just takes a while, and
// nothing depends on it.
if (typeof fetch !== 'undefined') fetch('/health', { cache: 'no-store' }).catch(() => {});

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js');
