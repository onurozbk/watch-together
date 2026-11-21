// Watch Together - arka plan servis çalışanı
// Sunucuyla WebSocket bağlantısını yönetir; içerik betiği ile sunucu arasında köprü kurar.
//
// Güvenlik ilkeleri:
//  - İçerik betiği HİÇBİR sayfaya otomatik yüklenmez; yalnızca kullanıcının "katıl" dediği
//    sekmeye, kullanıcının o site için verdiği izinle enjekte edilir.
//  - Sunucuya güvenilmez: gelen her mesaj beyaz listeden geçirilir, alanlar tek tek doğrulanır.
//    Sunucu (ya da başka bir kullanıcı) en fazla oynat/durdur/sar yaptırabilir ve isim gösterebilir.
//  - Oda kodu ve izlenen sayfa sunucuya yalnızca SHA-256 özeti olarak gider.

let ws = null;
let pingTimer = null;
let reconnectTimer = null;

/** Oturum durumu (servis çalışanı yeniden başlarsa diye storage.session'da tutulur) */
let session = null; // { serverUrl, room, roomKey, name, tabId }
let status = { state: "disconnected", members: [], mismatched: [], error: null };

const MAX_TIME = 24 * 3600;
const KNOWN_ERRORS = new Set(["Geçersiz oda", "Oda dolu"]);

// ---------- Yardımcılar ----------
async function sha256(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Sunucu oda kodunu görmez, yalnızca özetini görür
const roomKeyOf = (room) => sha256("wt-room:" + room);
// Sayfa kimliği oda koduyla tuzlanır; böylece sunucu özetten hangi filmin izlendiğini çıkaramaz
const contentKeyOf = (room, contentId) => sha256("wt-content:" + room + ":" + contentId);

// Görünmez/yön değiştiren karakterleri at (isim sahteciliğini önler), uzunluğu sınırla
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
function cleanName(n) {
  if (typeof n !== "string") return "Biri";
  return n.replace(INVISIBLE, "").trim().slice(0, 32) || "Biri";
}
const cleanNames = (a) => (Array.isArray(a) ? a.slice(0, 50).map(cleanName) : []);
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

async function saveSession() {
  await chrome.storage.session.set({ session });
}

// ---------- Durum / gösterge ----------
function pushStatus() {
  chrome.runtime.sendMessage({ cmd: "status-update", status, session }).catch(() => {}); // popup kapalıysa sorun değil
  updateBadge();
  sendToTab({ cmd: "status", state: status.state, members: status.members.length, mismatched: status.mismatched.length });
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
  chrome.action.setTitle({ tabId, title: `Watch Together — bu sekme "${session.room}" odasına bağlı` }).catch(() => {});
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

// ---------- İçerik betiğini yalnızca bağlı sekmeye enjekte et ----------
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

/** Sunucudan gelen mesajı doğrula; yalnızca bilinen tipler ve alanlar geçer */
function handleServerMessage(msg) {
  if (!msg || typeof msg !== "object") return;

  switch (msg.type) {
    case "joined":
      status = { state: "connected", members: cleanNames(msg.members), mismatched: [], error: null };
      pushStatus();
      // İçerik betiği bunu alınca sayfa kimliğini yeniden gönderir
      sendToTab({ cmd: "session", active: true });
      break;

    case "user-joined":
    case "left":
      status = { ...status, members: cleanNames(msg.members) };
      pushStatus();
      sendToTab({ cmd: "remote", type: msg.type, name: cleanName(msg.name) });
      break;

    case "content-status": {
      const mismatched = cleanNames(msg.mismatched);
      status = { ...status, mismatched };
      pushStatus();
      sendToTab({ cmd: "remote", type: "content-status", mismatched });
      break;
    }

    case "error":
      status = { ...status, state: "error", error: KNOWN_ERRORS.has(msg.message) ? msg.message : "Sunucu hatası" };
      pushStatus();
      break;

    case "play":
    case "pause":
    case "seek":
    case "state": {
      const time = cleanTime(msg.time);
      if (time === null) return;
      sendToTab({ cmd: "remote", type: msg.type, time, paused: msg.paused === true, name: cleanName(msg.name) });
      break;
    }

    case "state-request":
      sendToTab({ cmd: "remote", type: "state-request" });
      break;
  }
}

function connect() {
  if (!session) return;
  clearTimeout(reconnectTimer);
  if (ws) {
    ws.onclose = null;
    ws.close();
  }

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
    wsSend({ type: "join", room: session.roomKey, name: session.name });
    // Servis çalışanını ve bağlantıyı canlı tutmak için düzenli ping (Chrome 116+)
    clearInterval(pingTimer);
    pingTimer = setInterval(() => wsSend({ type: "ping" }), 20000);
  };

  ws.onmessage = (ev) => {
    if (typeof ev.data !== "string" || ev.data.length > 16 * 1024) return;
    try {
      handleServerMessage(JSON.parse(ev.data));
    } catch {
      /* bozuk mesajı yok say */
    }
  };

  ws.onclose = () => {
    clearInterval(pingTimer);
    if (!session) return;
    status = { ...status, state: "connecting", error: "Bağlantı koptu, yeniden bağlanılıyor..." };
    pushStatus();
    reconnectTimer = setTimeout(connect, 3000);
  };

  ws.onerror = () => {
    status = { ...status, error: "Sunucuya bağlanılamadı" };
    pushStatus();
  };
}

// ---------- Oturum ----------
async function join({ serverUrl, room, name, tabId }) {
  serverUrl = String(serverUrl || "").trim();
  room = String(room || "").trim().slice(0, 64);
  name = cleanName(name);
  if (!isAllowedServer(serverUrl)) return { ok: false, error: "Sunucu adresi wss:// ile başlamalı" };
  if (!room) return { ok: false, error: "Oda kodu gerekli" };

  const oldTab = session?.tabId;
  session = { serverUrl, room, roomKey: await roomKeyOf(room), name, tabId };
  await saveSession();
  if (oldTab != null && oldTab !== tabId) {
    // Eski sekmedeki göstergeleri kaldır
    chrome.tabs.sendMessage(oldTab, { cmd: "session", active: false }).catch(() => {});
    clearBadge(oldTab);
  }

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
  await saveSession();
  clearTimeout(reconnectTimer);
  clearInterval(pingTimer);
  if (ws) {
    wsSend({ type: "leave" });
    ws.onclose = null;
    ws.close();
    ws = null;
  }
  status = { state: "disconnected", members: [], mismatched: [], error: null };
  pushStatus();
}

// Servis çalışanı yeniden başladığında oturumu geri yükle.
// Dinleyiciler bunu bekler: aksi halde uyanır uyanmaz gelen olaylar (ör. sekme kapandı) kaçabilir.
const ready = (async () => {
  const data = await chrome.storage.session.get("session");
  if (!data.session) return;
  session = data.session;
  try {
    await chrome.tabs.get(session.tabId); // sekme hâlâ açık mı?
  } catch {
    session = null;
    await saveSession();
    return;
  }
  if (!session.roomKey) session.roomKey = await roomKeyOf(session.room);
  connect();
})();

// ---------- Mesajlar ----------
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
      sendResponse({ status, session });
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

    // --- İçerik betiğinden ---
    case "am-i-active":
      sendResponse({
        active: fromSessionTab(sender),
        state: status.state,
        members: status.members.length,
        mismatched: status.mismatched.length,
      });
      return;

    case "local": {
      // Yalnızca oturumun bağlı olduğu sekmeden, yalnızca oynatma olayları
      if (!fromSessionTab(sender)) break;
      if (!["play", "pause", "seek", "state"].includes(msg.type)) break;
      const time = cleanTime(msg.time);
      if (time === null) break;
      wsSend({ type: msg.type, time, paused: msg.paused === true });
      break;
    }

    case "content":
      // Sayfa kimliğini (ör. "netflix:8123456") özetleyip gönder
      if (fromSessionTab(sender)) {
        const room = session.room;
        const p = msg.id ? contentKeyOf(room, String(msg.id).slice(0, 512)) : Promise.resolve(null);
        p.then((hash) => {
          if (session?.room === room) wsSend({ type: "content", hash });
        });
      }
      break;
  }
  sendResponse(undefined);
}

// Bağlı sekme kapanırsa bağlantıyı kopar ve odadan çık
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
