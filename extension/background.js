// Watch Together - arka plan servis çalışanı
//
// GÜVENLİK MODELİ
//  1) Uçtan uca şifreleme: Oda kodundan PBKDF2 ile anahtar türetilir. Tüm mesajlar (isim, zaman,
//     sayfa bilgisi) AES-GCM ile şifrelenir. Sunucu yalnızca okuyamadığı paketleri taşır;
//     sunucu ele geçirilse bile içerik okunamaz, sahte komut üretilemez, eski mesajlar tekrar oynatılamaz.
//  2) En az yetki: İçerik betiği hiçbir sayfaya otomatik yüklenmez. Yalnızca "Odaya katıl" denen
//     sekmeye, kullanıcının o anda verdiği izinle enjekte edilir. Odadan çıkınca site izni GERİ ALINIR;
//     eklenti aktif değilken hiçbir siteye erişimi yoktur.
//  3) Kullanıcı başlatmadan bağlantı yok: WebSocket yalnızca popup'taki "Odaya katıl" ile açılır.
//  4) Sıfır güven: Sunucudan ve diğer kişilerden gelen her şey beyaz listeden geçer. En kötü durumda
//     bir oda üyesi yalnızca videoyu oynatıp/durdurup/sarabilir ve isim gösterebilir.

let ws = null;
let pingTimer = null;
let reconnectTimer = null;

/** Oturum (servis çalışanı yeniden başlarsa diye storage.session'da, yalnızca bellekte tutulur) */
let session = null; // { serverUrl, room, name, tabId, origin }
let status = { state: "disconnected", members: [], mismatched: [], error: null };

const MAX_TIME = 24 * 3600;
const MAX_CLOCK_SKEW = 120 * 1000; // ms; daha eski/ileri tarihli mesajlar reddedilir (tekrar oynatma koruması)
const MIN_ROOM_LEN = 8;
const PBKDF2_ITERATIONS = 310000;
const ERRORS = { "bad-room": "Geçersiz oda", "room-full": "Oda dolu" };

// ---------- Kriptografi ----------
const enc = new TextEncoder();
const dec = new TextDecoder();
const toHex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
const randomHex = (n) => toHex(crypto.getRandomValues(new Uint8Array(n)));
const HEX64 = /^[a-f0-9]{64}$/;

function toB64(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}
function fromB64(str) {
  const s = atob(str);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/** Oda kodundan: sunucu yönlendirme kimliği, şifreleme anahtarı ve sayfa özeti anahtarı */
async function deriveRoom(code) {
  const base = await crypto.subtle.importKey("raw", enc.encode(code), "PBKDF2", false, ["deriveBits"]);
  const bits = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "PBKDF2", hash: "SHA-256", salt: enc.encode("watch-together/v2"), iterations: PBKDF2_ITERATIONS },
      base,
      768
    )
  );
  const aesKey = await crypto.subtle.importKey("raw", bits.slice(0, 32), "AES-GCM", false, ["encrypt", "decrypt"]);
  const macKey = await crypto.subtle.importKey("raw", bits.slice(64, 96), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return { roomId: toHex(bits.slice(32, 64)), aesKey, macKey };
}

async function encrypt(key, obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, enc.encode(JSON.stringify(obj))));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv);
  out.set(ct, 12);
  return toB64(out);
}

async function decrypt(key, data) {
  const bytes = fromB64(data);
  if (bytes.length < 12 + 16) throw new Error("kısa");
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.slice(0, 12) }, key, bytes.slice(12));
  return JSON.parse(dec.decode(pt));
}

async function contentMac(key, contentId) {
  return toHex(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode("content:" + contentId))));
}

// ---------- Doğrulama ----------
// Görünmez/yön değiştiren karakterleri at (isim sahteciliğini önler), uzunluğu sınırla
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
function cleanName(n) {
  if (typeof n !== "string") return null;
  return n.replace(INVISIBLE, "").trim().slice(0, 32) || null;
}
function cleanTime(t) {
  const n = Number(t);
  return Number.isFinite(n) && n >= 0 && n <= MAX_TIME ? n : null;
}

/** Yalnızca güvenli WebSocket adresleri: wss://, ya da yerel test için ws://localhost */
function isAllowedServer(url) {
  try {
    const u = new URL(url);
    if (u.protocol === "wss:") return true;
    return u.protocol === "ws:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1");
  } catch {
    return false;
  }
}

// ---------- Oda durumu (yalnızca bellekte) ----------
let room = null; // deriveRoom() sonucu
let selfId = null; // sunucunun bu bağlantıya verdiği rastgele kimlik
let sid = null; // bu bağlantı için rastgele oturum kimliği (mesajların içinde, şifreli)
let sendN = 0; // giden mesaj sayacı
let myContent = null; // bu sekmedeki sayfanın HMAC özeti
const peers = new Map(); // peerId -> { name|null, content|null, verified }
const seen = new Map(); // sid -> en son kabul edilen sayaç (tekrar oynatma koruması)
const sidOwner = new Map(); // sid -> peerId (bir oturum kimliği başka bir kişiye taşınamaz)
const pendingState = new Set(); // durum bekleyen yeni katılımcılar

function resetRoomState() {
  selfId = null;
  sid = null;
  sendN = 0;
  peers.clear();
  pendingState.clear();
}

function recomputeStatus() {
  const verified = [...peers.values()].filter((p) => p.verified);
  const members = [session?.name, ...verified.map((p) => p.name)].filter(Boolean);
  const mismatched = myContent ? verified.filter((p) => p.content && p.content !== myContent).map((p) => p.name) : [];
  status = { ...status, members, mismatched };
}

// ---------- Durum / gösterge ----------
function pushStatus() {
  chrome.runtime.sendMessage({ cmd: "status-update", status, session: publicSession() }).catch(() => {}); // popup kapalıysa sorun değil
  updateBadge();
  sendToTab({ cmd: "status", state: status.state, members: status.members.length, mismatched: status.mismatched.length });
}

function publicSession() {
  return session && { room: session.room, name: session.name, tabId: session.tabId, serverUrl: session.serverUrl };
}

// Rozet yalnızca bağlı sekmede görünür; diğer sekmelerde simge sade kalır
function updateBadge() {
  const tabId = session?.tabId;
  if (tabId == null) return;
  let text = "…";
  let color = "#ca8a04"; // sarı: bağlanıyor
  if (status.state === "connected") {
    text = status.mismatched.length ? "!" : String(status.members.length);
    color = status.mismatched.length ? "#ea580c" : "#16a34a";
  } else if (status.state === "error") {
    text = "!";
    color = "#dc2626";
  }
  chrome.action.setBadgeText({ tabId, text }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ tabId, color }).catch(() => {});
  chrome.action.setTitle({ tabId, title: "Watch Together — bu sekme odaya bağlı" }).catch(() => {});
}

function clearBadge(tabId) {
  if (tabId == null) return;
  chrome.action.setBadgeText({ tabId, text: "" }).catch(() => {});
  chrome.action.setTitle({ tabId, title: "Watch Together" }).catch(() => {});
}

function sendToTab(msg) {
  if (session?.tabId == null) return;
  chrome.tabs.sendMessage(session.tabId, msg).catch(() => {});
}

// ---------- Site izinleri ----------
// Eklenti aktif değilken hiçbir siteye erişimi olmamalı: verilen site izinlerini geri al.
async function revokeSiteAccess(except) {
  try {
    const { origins = [] } = await chrome.permissions.getAll();
    const remove = origins.filter((o) => o !== except);
    if (remove.length) await chrome.permissions.remove({ origins: remove });
  } catch {
    /* yok say */
  }
}

// İçerik betiğini yalnızca bağlı sekmeye enjekte et
async function injectInto(tabId) {
  // Önce tüm çerçevelere dene (video bir iframe içinde olabilir); izin olmayan
  // çerçeveler yüzünden hata olursa yalnızca ana çerçeveye enjekte et.
  try {
    await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ["content.js"] });
  } catch {
    await chrome.scripting.executeScript({ target: { tabId }, files: ["content.js"] });
  }
  const tab = await chrome.tabs.get(tabId);
  if (tab.url && new URL(tab.url).hostname.endsWith("netflix.com")) {
    await chrome.scripting.executeScript({ target: { tabId }, files: ["netflix-main.js"], world: "MAIN" });
  }
}

// ---------- Sunucu bağlantısı ----------
function wsSend(msg) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

// Şifreli gönderim; sıra korunur (sayaç artan sırada gitmeli)
let sendQueue = Promise.resolve();
function sendSecure(payload, to) {
  sendQueue = sendQueue
    .then(async () => {
      if (!room || !sid) return;
      const body = { ...payload, sid, n: ++sendN, ts: Date.now() };
      const data = await encrypt(room.aesKey, body);
      wsSend(to ? { type: "relay", to, data } : { type: "relay", data });
    })
    .catch(() => {});
}

// Şifreli alım; sıra korunur
let recvQueue = Promise.resolve();
function receiveSecure(from, data) {
  recvQueue = recvQueue.then(() => handleRelay(from, data)).catch(() => {});
}

async function handleRelay(from, data) {
  if (!room || typeof from !== "string" || typeof data !== "string" || data.length > 4096) return;
  const peer = peers.get(from);
  if (!peer) return;

  let m;
  try {
    m = await decrypt(room.aesKey, data); // anahtar olmadan üretilmiş/değiştirilmiş paket burada düşer
  } catch {
    return;
  }
  if (!m || typeof m !== "object" || Array.isArray(m)) return;

  // Tekrar oynatma koruması: oturum kimliği + artan sayaç + zaman damgası
  if (typeof m.sid !== "string" || !/^[a-f0-9]{32}$/.test(m.sid) || m.sid === sid) return;
  if (!Number.isSafeInteger(m.n) || m.n < 1 || typeof m.ts !== "number") return;
  if (Math.abs(Date.now() - m.ts) > MAX_CLOCK_SKEW) return;
  const owner = sidOwner.get(m.sid);
  if (owner && owner !== from) return; // başka birinin mesajını kendi adına oynatma
  if (m.n <= (seen.get(m.sid) || 0)) return;
  sidOwner.set(m.sid, from);
  seen.set(m.sid, m.n);

  // Kimliği doğrulanmamış (hello göndermemiş) kişiden yalnızca hello kabul edilir
  if (m.t !== "hello" && !peer.verified) return;

  switch (m.t) {
    case "hello": {
      const name = cleanName(m.name);
      if (!name) return;
      const isNew = !peer.verified;
      peer.name = name;
      peer.content = typeof m.c === "string" && HEX64.test(m.c) ? m.c : null;
      peer.verified = true;
      recomputeStatus();
      pushStatus();
      if (isNew && m.reply !== true) {
        // Yeni gelene kendimizi tanıt
        sendSecure({ t: "hello", name: session.name, c: myContent, reply: true }, from);
        sendToTab({ cmd: "remote", type: "user-joined", name });
      }
      sendToTab({ cmd: "remote", type: "content-status", mismatched: status.mismatched });
      break;
    }

    case "content":
      peer.content = typeof m.c === "string" && HEX64.test(m.c) ? m.c : null;
      recomputeStatus();
      pushStatus();
      sendToTab({ cmd: "remote", type: "content-status", mismatched: status.mismatched });
      break;

    case "play":
    case "pause":
    case "seek":
    case "state": {
      const time = cleanTime(m.time);
      if (time === null) return;
      sendToTab({ cmd: "remote", type: m.t, time, paused: m.paused === true, name: peer.name });
      break;
    }

    case "state-request":
      pendingState.add(from);
      sendToTab({ cmd: "remote", type: "state-request" });
      break;
  }
}

/** Sunucudan gelen düz (şifresiz) yönlendirme mesajları — yalnızca rastgele kimlikler, içerik yok */
function handleServerMessage(msg) {
  if (!msg || typeof msg !== "object") return;
  const isId = (x) => typeof x === "string" && /^[a-f0-9]{16}$/.test(x);

  switch (msg.type) {
    case "joined": {
      if (!isId(msg.self) || !Array.isArray(msg.peers)) return;
      resetRoomState();
      selfId = msg.self;
      sid = randomHex(16);
      for (const p of msg.peers.slice(0, 50)) {
        if (isId(p) && p !== selfId) peers.set(p, { name: null, content: null, verified: false });
      }
      status = { ...status, state: "connected", error: null };
      recomputeStatus();
      pushStatus();
      sendToTab({ cmd: "session", active: true }); // içerik betiği sayfa kimliğini yeniden gönderir
      sendSecure({ t: "hello", name: session.name, c: myContent });
      const first = peers.keys().next().value;
      if (first) sendSecure({ t: "state-request" }, first);
      break;
    }

    case "peer-joined":
      if (isId(msg.peer) && msg.peer !== selfId && peers.size < 50) {
        peers.set(msg.peer, { name: null, content: null, verified: false });
      }
      break;

    case "peer-left": {
      const p = peers.get(msg.peer);
      if (!p) return;
      peers.delete(msg.peer);
      pendingState.delete(msg.peer);
      recomputeStatus();
      pushStatus();
      if (p.verified) {
        sendToTab({ cmd: "remote", type: "left", name: p.name });
        sendToTab({ cmd: "remote", type: "content-status", mismatched: status.mismatched });
      }
      break;
    }

    case "relay":
      receiveSecure(msg.from, msg.data);
      break;

    case "error":
      status = { ...status, state: "error", error: ERRORS[msg.code] || "Sunucu hatası" };
      pushStatus();
      break;
  }
}

function connect() {
  if (!session || !room) return;
  clearTimeout(reconnectTimer);
  if (ws) {
    ws.onclose = null;
    ws.close();
  }
  resetRoomState();

  if (!isAllowedServer(session.serverUrl)) {
    status = { state: "error", members: [], mismatched: [], error: "Sunucu adresi wss:// ile başlamalı" };
    pushStatus();
    return;
  }

  status = { ...status, state: "connecting", error: null };
  pushStatus();

  try {
    ws = new WebSocket(session.serverUrl);
  } catch {
    status = { state: "error", members: [], mismatched: [], error: "Geçersiz sunucu adresi" };
    pushStatus();
    return;
  }

  ws.onopen = () => {
    // Sunucuya giden tek bilgi: oda kodundan türetilmiş, geri çevrilemeyen yönlendirme kimliği
    wsSend({ type: "join", room: room.roomId });
    // Servis çalışanını ve bağlantıyı canlı tutmak için düzenli ping (Chrome 116+)
    clearInterval(pingTimer);
    pingTimer = setInterval(() => wsSend({ type: "ping" }), 20000);
  };

  ws.onmessage = (ev) => {
    if (typeof ev.data !== "string" || ev.data.length > 8 * 1024) return;
    try {
      handleServerMessage(JSON.parse(ev.data));
    } catch {
      /* bozuk mesajı yok say */
    }
  };

  ws.onclose = () => {
    clearInterval(pingTimer);
    if (!session) return;
    resetRoomState();
    status = { ...status, state: "connecting", error: "Bağlantı koptu, yeniden bağlanılıyor..." };
    recomputeStatus();
    pushStatus();
    reconnectTimer = setTimeout(connect, 3000);
  };

  ws.onerror = () => {
    status = { ...status, error: "Sunucuya bağlanılamadı" };
    pushStatus();
  };
}

// ---------- Oturum ----------
async function join({ serverUrl, room: code, name, tabId, origin }) {
  serverUrl = String(serverUrl || "").trim();
  code = String(code || "").trim().slice(0, 64);
  name = cleanName(name) || "Anonim";
  if (!isAllowedServer(serverUrl)) return { ok: false, error: "Sunucu adresi wss:// ile başlamalı" };
  if (code.length < MIN_ROOM_LEN) return { ok: false, error: `Oda kodu en az ${MIN_ROOM_LEN} karakter olmalı (🎲 kullan)` };
  if (typeof origin !== "string" || !/^https:\/\/[^/*]+\/\*$/.test(origin)) return { ok: false, error: "Geçersiz site" };

  const oldTab = session?.tabId;
  const sameRoom = session?.room === code && room;
  session = { serverUrl, room: code, name, tabId, origin };
  await saveSession();
  if (!sameRoom) room = await deriveRoom(code);
  myContent = null;

  if (oldTab != null && oldTab !== tabId) {
    // Eski sekmedeki göstergeleri kaldır
    chrome.tabs.sendMessage(oldTab, { cmd: "session", active: false }).catch(() => {});
    clearBadge(oldTab);
  }
  // Yalnızca bu sitenin izni kalsın
  await revokeSiteAccess(origin);

  try {
    await injectInto(tabId);
  } catch {
    await leave();
    return { ok: false, error: "Bu sayfaya erişim izni yok" };
  }
  connect();
  return { ok: true };
}

async function leave() {
  sendToTab({ cmd: "session", active: false });
  clearBadge(session?.tabId);
  session = null;
  room = null;
  myContent = null;
  await saveSession();
  clearTimeout(reconnectTimer);
  clearInterval(pingTimer);
  if (ws) {
    wsSend({ type: "leave" });
    ws.onclose = null;
    ws.close();
    ws = null;
  }
  resetRoomState();
  seen.clear();
  sidOwner.clear();
  status = { state: "disconnected", members: [], mismatched: [], error: null };
  pushStatus();
  // Aktif değilken hiçbir siteye erişim olmasın
  await revokeSiteAccess(null);
}

async function saveSession() {
  await chrome.storage.session.set({ session });
}

// Servis çalışanı yeniden başladığında oturumu geri yükle.
// Dinleyiciler bunu bekler: aksi halde uyanır uyanmaz gelen olaylar (ör. sekme kapandı) kaçabilir.
// (Burada tüm izinleri temizlemiyoruz: servis çalışanı tam da kullanıcının az önce izin verip
// "katıl" dediği mesajla uyanmış olabilir. Genel temizlik onStartup/onInstalled'da yapılır.)
const ready = (async () => {
  const data = await chrome.storage.session.get("session");
  if (!data.session) return;
  const stale = data.session;
  try {
    await chrome.tabs.get(stale.tabId); // sekme hâlâ açık mı?
    session = stale;
    room = await deriveRoom(session.room);
  } catch {
    // Bağlı sekme biz uyurken kapanmış: oturumu bitir, o sitenin iznini geri al
    session = null;
    await saveSession();
    if (stale.origin) await chrome.permissions.remove({ origins: [stale.origin] }).catch(() => {});
    return;
  }
  connect();
})();

// Tarayıcı açılışında ve eklenti kurulumunda/güncellemesinde hiçbir oturum olamaz:
// önceden kalmış tüm site izinlerini geri al.
chrome.runtime.onStartup.addListener(() => revokeSiteAccess(null));
chrome.runtime.onInstalled.addListener(() => revokeSiteAccess(null));

// ---------- Eklenti içi mesajlar ----------
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // Yalnızca kendi eklentimizin parçalarından gelen mesajlar
  if (sender.id !== chrome.runtime.id || !msg || typeof msg !== "object") return;
  ready.then(() => handleMessage(msg, sender, sendResponse));
  return true; // yanıt asenkron
});

const fromPopup = (sender) => !sender.tab && sender.url?.startsWith(chrome.runtime.getURL(""));
const fromSessionTab = (sender) => !!session && sender.tab?.id === session.tabId;

function handleMessage(msg, sender, sendResponse) {
  switch (msg.cmd) {
    // --- Yalnızca popup'tan ---
    case "join":
      if (!fromPopup(sender)) break;
      join(msg).then(sendResponse);
      return;

    case "leave":
      if (!fromPopup(sender)) break;
      leave().then(() => sendResponse({ ok: true }));
      return;

    case "get-status":
      if (!fromPopup(sender)) break;
      sendResponse({ status, session: publicSession() });
      return;

    case "focus-tab":
      if (!fromPopup(sender)) break;
      if (session?.tabId != null) {
        chrome.tabs
          .get(session.tabId)
          .then((tab) => {
            chrome.tabs.update(tab.id, { active: true });
            chrome.windows.update(tab.windowId, { focused: true });
          })
          .catch(() => {});
      }
      break;

    // --- Yalnızca bağlı sekmedeki içerik betiğinden ---
    case "am-i-active":
      sendResponse({
        active: fromSessionTab(sender),
        state: status.state,
        members: status.members.length,
        mismatched: status.mismatched.length,
      });
      return;

    case "local": {
      if (!fromSessionTab(sender)) break;
      const time = cleanTime(msg.time);
      if (time === null) break;
      const paused = msg.paused === true;
      if (msg.type === "state") {
        // Yalnızca durum isteyen yeni katılımcılara gönder
        for (const p of pendingState) sendSecure({ t: "state", time, paused }, p);
        pendingState.clear();
      } else if (["play", "pause", "seek"].includes(msg.type)) {
        sendSecure({ t: msg.type, time, paused });
      }
      break;
    }

    case "content":
      // Sayfa kimliği (ör. "netflix:8123456") oda anahtarıyla HMAC'lenir; ham hali hiçbir yere gitmez
      if (fromSessionTab(sender) && room) {
        const r = room;
        const p = msg.id ? contentMac(r.macKey, String(msg.id).slice(0, 512)) : Promise.resolve(null);
        p.then((c) => {
          if (room !== r) return;
          myContent = c;
          recomputeStatus();
          pushStatus();
          sendToTab({ cmd: "remote", type: "content-status", mismatched: status.mismatched });
          sendSecure({ t: "content", c });
        });
      }
      break;
  }
  sendResponse(undefined);
}

// Bağlı sekme kapanırsa bağlantıyı kopar, odadan çık, site iznini geri al
chrome.tabs.onRemoved.addListener(async (tabId) => {
  await ready;
  if (session?.tabId === tabId) leave();
});

// Bağlı sekme yenilendiğinde betiği yeniden enjekte et ve rozeti yeniden uygula.
// Sekme izin verilmemiş başka bir siteye geçtiyse enjeksiyon başarısız olur → odadan çık.
chrome.tabs.onUpdated.addListener(async (tabId, info) => {
  await ready;
  if (session?.tabId !== tabId || info.status !== "complete") return;
  try {
    await injectInto(tabId);
    updateBadge();
  } catch {
    leave();
  }
});
