// Watch Together - arka plan servis çalışanı
// Sunucuyla WebSocket bağlantısını yönetir; içerik betiği ile sunucu arasında köprü kurar.

let ws = null;
let pingTimer = null;
let reconnectTimer = null;

/** Oturum durumu (servis çalışanı yeniden başlarsa diye storage.session'da tutulur) */
let session = null; // { serverUrl, room, name, tabId }
let status = { state: "disconnected", members: [], error: null };

async function saveSession() {
  await chrome.storage.session.set({ session });
}

function pushStatus() {
  chrome.runtime
    .sendMessage({ cmd: "status-update", status, session })
    .catch(() => {}); // popup kapalıysa sorun değil
  updateBadge();
}

function updateBadge() {
  const text = status.state === "connected" ? String(status.members.length || "") : "";
  chrome.action.setBadgeText({ text });
  chrome.action.setBadgeBackgroundColor({ color: "#16a34a" });
}

function sendToTab(msg) {
  if (session?.tabId == null) return;
  chrome.tabs.sendMessage(session.tabId, msg).catch(() => {});
}

function wsSend(msg) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

function connect() {
  if (!session) return;
  clearTimeout(reconnectTimer);
  if (ws) {
    ws.onclose = null;
    ws.close();
  }

  status = { ...status, state: "connecting", error: null };
  pushStatus();

  try {
    ws = new WebSocket(session.serverUrl);
  } catch (e) {
    status = { state: "error", members: [], error: "Geçersiz sunucu adresi" };
    pushStatus();
    return;
  }

  ws.onopen = () => {
    wsSend({ type: "join", room: session.room, name: session.name });
    // Servis çalışanını ve bağlantıyı canlı tutmak için düzenli ping (Chrome 116+)
    clearInterval(pingTimer);
    pingTimer = setInterval(() => wsSend({ type: "ping" }), 20000);
  };

  ws.onmessage = (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }

    switch (msg.type) {
      case "joined":
        status = { state: "connected", members: msg.members, error: null };
        pushStatus();
        sendToTab({ cmd: "session", active: true });
        break;
      case "user-joined":
      case "left":
        status = { ...status, members: msg.members };
        pushStatus();
        sendToTab({ cmd: "remote", ...msg });
        break;
      case "error":
        status = { ...status, state: "error", error: msg.message };
        pushStatus();
        break;
      case "play":
      case "pause":
      case "seek":
      case "state":
      case "state-request":
        sendToTab({ cmd: "remote", ...msg });
        break;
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

async function join({ serverUrl, room, name, tabId }) {
  const oldTab = session?.tabId;
  session = { serverUrl, room, name, tabId };
  await saveSession();
  if (oldTab != null && oldTab !== tabId) {
    chrome.tabs.sendMessage(oldTab, { cmd: "session", active: false }).catch(() => {});
  }
  connect();
}

async function leave() {
  sendToTab({ cmd: "session", active: false });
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
  status = { state: "disconnected", members: [], error: null };
  pushStatus();
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  switch (msg.cmd) {
    case "join":
      join(msg).then(() => sendResponse({ ok: true }));
      return true;

    case "leave":
      leave().then(() => sendResponse({ ok: true }));
      return true;

    case "get-status":
      sendResponse({ status, session });
      return;

    case "am-i-active":
      sendResponse({ active: !!session && sender.tab?.id === session.tabId });
      return;

    case "local":
      // Yalnızca oturumun bağlı olduğu sekmeden gelen olayları ilet
      if (session && sender.tab?.id === session.tabId) {
        wsSend({ type: msg.type, time: msg.time, paused: msg.paused });
      }
      return;
  }
});

// Bağlı sekme kapanırsa odadan çık
chrome.tabs.onRemoved.addListener((tabId) => {
  if (session?.tabId === tabId) leave();
});

// Servis çalışanı yeniden başladığında oturumu geri yükle
chrome.storage.session.get("session").then((data) => {
  if (data.session) {
    session = data.session;
    connect();
  }
});
