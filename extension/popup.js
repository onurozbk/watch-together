const $ = (id) => document.getElementById(id);

const DEFAULT_SERVER = "wss://watch.tesekkur.co";

const STATUS_TEXT = {
  disconnected: "Bağlı değil",
  connecting: "Bağlanıyor...",
  connected: "Bağlı",
  error: "Hata",
};

function render({ status, session }) {
  currentSession = session;
  const pill = $("status");
  pill.textContent = STATUS_TEXT[status.state] || status.state;
  pill.className = "pill " + status.state;

  const inRoom = !!session;
  $("join-form").hidden = inRoom;
  $("room-view").hidden = !inRoom;

  if (inRoom) {
    const here = session.tabId === currentTabId;
    $("tab-here").hidden = !here;
    $("tab-other").hidden = here;
    $("room-name").textContent = session.room;
    const ul = $("members");
    ul.replaceChildren();
    const mismatched = status.mismatched || [];
    for (const m of status.members) {
      const li = document.createElement("li");
      li.textContent = mismatched.includes(m) ? `⚠️ ${m} (farklı sayfada)` : m;
      if (mismatched.includes(m)) li.className = "warn";
      ul.appendChild(li);
    }
  }

  const error = status.error || ((status.mismatched || []).length ? "Herkes aynı filmi açmalı." : "");
  $("error").hidden = !error;
  $("error").textContent = error;
}

let currentTabId = null;
let currentSession = null;

let currentOrigin = null; // ör. "https://www.primevideo.com/*"

// Eklenti yalnızca https sitelerde, kullanıcının izin verdiği siteye erişir
function originPattern(url) {
  try {
    const u = new URL(url);
    return u.protocol === "https:" ? `https://${u.hostname}/*` : null;
  } catch {
    return null;
  }
}

function showError(text) {
  $("error").hidden = !text;
  $("error").textContent = text || "";
}

// Seçili sekmenin sitesine erişim izni iste (Chrome izin penceresi açılır; zaten verildiyse açılmaz).
// Not: permissions.request kullanıcı tıklamasının hemen içinde, ilk await'ten önce çağrılmalı.
function requestSiteAccess() {
  if (!currentOrigin) return Promise.resolve(false);
  return chrome.permissions.request({ origins: [currentOrigin] }).catch(() => false);
}

async function sendJoin(params) {
  const res = await chrome.runtime.sendMessage({ cmd: "join", ...params, origin: currentOrigin });
  if (!res?.ok) showError(res?.error || "Katılınamadı");
}

async function init() {
  // activeTab sayesinde yalnızca popup açıldığında, yalnızca bu sekmenin adresi okunabilir
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  currentTabId = tab?.id ?? null;
  currentOrigin = originPattern(tab?.url);

  const saved = await chrome.storage.local.get(["name", "room", "server"]);
  $("name").value = saved.name || "";
  $("room").value = saved.room || "";
  $("server").value = saved.server || DEFAULT_SERVER;

  render(await chrome.runtime.sendMessage({ cmd: "get-status" }));
}

$("random").addEventListener("click", () => {
  // Tahmin edilemez 12 karakterlik kod (~60 bit) (karışan 0/o, 1/l harfleri yok)
  const chars = "abcdefghijkmnpqrstuvwxyz23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  $("room").value = [...bytes].map((b) => chars[b % chars.length]).join("");
});

$("join-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!currentOrigin || currentTabId == null) return showError("Bu sayfada kullanılamaz (yalnızca https siteler).");
  const name = $("name").value.trim();
  const room = $("room").value.trim();
  const serverUrl = $("server").value.trim();
  // Kısa kodlar tahmin edilebilir → şifreleme anahtarı da tahmin edilebilir olur
  if (room.length < 8) return showError("Oda kodu en az 8 karakter olmalı. 🎲 ile güçlü bir kod üret.");

  const access = requestSiteAccess(); // kullanıcı tıklaması içinde, ilk await'ten önce
  if (!(await access)) return showError("Bu siteye erişim izni verilmedi.");

  await chrome.storage.local.set({ name, room, server: serverUrl });
  await sendJoin({ name, room, serverUrl, tabId: currentTabId });
});

$("leave").addEventListener("click", () => chrome.runtime.sendMessage({ cmd: "leave" }));

$("go-tab").addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ cmd: "focus-tab" });
  window.close();
});

// Aynı odaya, bu sekmeden yeniden bağlan (eski sekmenin bağlantısı kalkar)
$("move-tab").addEventListener("click", async () => {
  if (!currentSession || currentTabId == null) return;
  if (!currentOrigin) return showError("Bu sayfada kullanılamaz (yalnızca https siteler).");
  if (!(await requestSiteAccess())) return showError("Bu siteye erişim izni verilmedi.");
  const { serverUrl, room, name } = currentSession;
  await sendJoin({ serverUrl, room, name, tabId: currentTabId });
});

$("copy").addEventListener("click", () => {
  navigator.clipboard.writeText($("room-name").textContent);
  $("copy").textContent = "✅";
  setTimeout(() => ($("copy").textContent = "📋"), 1200);
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.cmd === "status-update") render(msg);
});

init();
