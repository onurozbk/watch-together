const $ = (id) => document.getElementById(id);

const DEFAULT_SERVER = "wss://watch.tesekkur.co";

const STATUS_TEXT = {
  disconnected: "Bağlı değil",
  connecting: "Bağlanıyor...",
  connected: "Bağlı",
  error: "Hata",
};

function render({ status, session }) {
  const pill = $("status");
  pill.textContent = STATUS_TEXT[status.state] || status.state;
  pill.className = "pill " + status.state;

  const inRoom = !!session;
  $("join-form").hidden = inRoom;
  $("room-view").hidden = !inRoom;

  if (inRoom) {
    $("room-name").textContent = session.room;
    const ul = $("members");
    ul.innerHTML = "";
    for (const m of status.members) {
      const li = document.createElement("li");
      li.textContent = m;
      ul.appendChild(li);
    }
  }

  $("error").hidden = !status.error;
  $("error").textContent = status.error || "";
}

async function init() {
  const saved = await chrome.storage.local.get(["name", "room", "server"]);
  $("name").value = saved.name || "";
  $("room").value = saved.room || "";
  $("server").value = saved.server || DEFAULT_SERVER;

  render(await chrome.runtime.sendMessage({ cmd: "get-status" }));
}

$("random").addEventListener("click", () => {
  $("room").value = Math.random().toString(36).slice(2, 8);
});

$("join-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const name = $("name").value.trim();
  const room = $("room").value.trim();
  const serverUrl = $("server").value.trim();
  await chrome.storage.local.set({ name, room, server: serverUrl });

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  await chrome.runtime.sendMessage({ cmd: "join", name, room, serverUrl, tabId: tab.id });
});

$("leave").addEventListener("click", () => chrome.runtime.sendMessage({ cmd: "leave" }));

$("copy").addEventListener("click", () => {
  navigator.clipboard.writeText($("room-name").textContent);
  $("copy").textContent = "✅";
  setTimeout(() => ($("copy").textContent = "📋"), 1200);
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.cmd === "status-update") render(msg);
});

init();
