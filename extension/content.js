// Watch Together - içerik betiği
// Sayfadaki video öğesini bulur, yerel oynat/durdur/sar olaylarını gönderir
// ve diğer kişilerden gelen olayları uygular.
//
// Bu betik yalnızca kullanıcının "Odaya katıl" dediği sekmeye enjekte edilir.
// Yaptığı tek şey: <video> öğesini oynat/durdur/sar, başlığa durum işareti ve ekrana bildirim koymak.
// Çerezlere, form alanlarına, sayfa içeriğine dokunmaz; ağ isteği yapmaz.
(() => {
  if (window.__watchTogetherLoaded) return;
  window.__watchTogetherLoaded = true;

  const IS_NETFLIX = location.hostname.includes("netflix.com");
  const SEEK_TOLERANCE = 1.0; // saniye: bu kadar farkı yok say

  let active = false;
  let video = null;
  let suppressUntil = 0; // uzaktan gelen komutun tetiklediği olayları yok saymak için
  let lastRemote = { time: -1, at: 0 };

  // ---------- Video bulma ----------
  function findVideo() {
    let best = null;
    let bestArea = 0;
    for (const v of document.querySelectorAll("video")) {
      const r = v.getBoundingClientRect();
      const area = r.width * r.height;
      if (area > bestArea && v.readyState > 0) {
        best = v;
        bestArea = area;
      }
    }
    return best;
  }

  function attach(v) {
    if (video) {
      video.removeEventListener("play", onPlay);
      video.removeEventListener("pause", onPause);
      video.removeEventListener("seeked", onSeeked);
    }
    video = v;
    if (!video) return;
    video.addEventListener("play", onPlay);
    video.addEventListener("pause", onPause);
    video.addEventListener("seeked", onSeeked);
  }

  // ---------- Sayfa kimliği (herkes aynı içerikte mi?) ----------
  // URL'den platforma göre içerik kimliği çıkarır. Ham değer sunucuya gitmez;
  // arka plan betiği bunu oda koduyla birlikte SHA-256 ile özetleyip gönderir.
  const IS_TOP = window.top === window;
  let sentContentId; // undefined = henüz gönderilmedi

  function getContentId() {
    const host = location.hostname.replace(/^www\./, "");
    const path = location.pathname;
    let m;

    if (/(^|\.)primevideo\.com$/.test(host) || /(^|\.)amazon\.[a-z.]+$/.test(host)) {
      if ((m = path.match(/\/(?:detail|dp)\/([A-Z0-9]{10,})/i))) return "prime:" + m[1].toUpperCase();
    }
    if (host.endsWith("netflix.com")) {
      if ((m = path.match(/\/(?:watch|title)\/(\d+)/))) return "netflix:" + m[1];
    }
    if (host.endsWith("youtube.com") || host === "youtu.be") {
      const v = new URLSearchParams(location.search).get("v");
      if (v) return "youtube:" + v;
      if ((m = path.match(/\/(?:shorts|embed|live)\/([\w-]{6,})/))) return "youtube:" + m[1];
      if (host === "youtu.be" && path.length > 1) return "youtube:" + path.slice(1);
    }
    if (host.endsWith("disneyplus.com")) {
      if ((m = path.match(/\/(?:video|play)\/([\w-]+)/))) return "disney:" + m[1];
    }
    // Diğer siteler: sorgu parametreleri hariç adres
    return host + path.replace(/\/+$/, "");
  }

  function syncContentId(force = false) {
    if (!IS_TOP || !active) return;
    const id = getContentId();
    if (!force && id === sentContentId) return;
    sentContentId = id;
    chrome.runtime.sendMessage({ cmd: "content", id }).catch(() => {});
  }

  let lastMismatch = "";
  function showContentStatus(mismatched) {
    if (!IS_TOP) return;
    const key = mismatched.join(", ");
    if (key === lastMismatch) return;
    if (key) toast(`⚠️ Farklı sayfadasınız: ${key}`, 6000);
    else if (lastMismatch) toast("✅ Herkes aynı sayfada");
    lastMismatch = key;
  }

  // ---------- Bağlı sekme göstergesi ----------
  // Sekme başlığının başına durum işareti eklenir (sekme çubuğunda görünür)
  // ve sayfanın köşesinde küçük bir rozet gösterilir.
  const TITLE_MARKS = ["🟢 ", "🟡 ", "🟠 ", "🔴 "];
  let conn = { state: "connecting", members: 0, mismatched: 0 };

  function currentMark() {
    if (conn.state === "connected") return conn.mismatched ? "🟠 " : "🟢 ";
    if (conn.state === "error") return "🔴 ";
    return "🟡 ";
  }

  function stripMark(title) {
    for (const m of TITLE_MARKS) if (title.startsWith(m)) return title.slice(m.length);
    return title;
  }

  function updateTitle() {
    if (!IS_TOP) return;
    const base = stripMark(document.title);
    const want = active ? currentMark() + base : base;
    if (document.title !== want) document.title = want;
  }

  let pill = null;
  let pillDimTimer = null;
  function updatePill() {
    if (!IS_TOP) return;
    if (!active) {
      pill?.remove();
      return;
    }
    if (!pill) {
      pill = document.createElement("div");
      Object.assign(pill.style, {
        position: "fixed",
        top: "12px",
        left: "12px",
        zIndex: "2147483647",
        padding: "5px 11px",
        borderRadius: "999px",
        background: "rgba(17, 24, 39, 0.85)",
        color: "#fff",
        font: "600 12px system-ui, -apple-system, Segoe UI, sans-serif",
        pointerEvents: "none",
        transition: "opacity .4s",
      });
    }
    const host = document.fullscreenElement || document.body;
    if (pill.parentNode !== host) host.appendChild(pill);

    const text =
      conn.state === "connected"
        ? conn.mismatched
          ? `🟠 Watch Together · ${conn.mismatched} kişi farklı sayfada`
          : `🟢 Watch Together · ${conn.members} kişi`
        : conn.state === "error"
          ? "🔴 Watch Together · bağlantı hatası"
          : "🟡 Watch Together · bağlanıyor…";
    if (pill.textContent !== text) {
      pill.textContent = text;
      // Değişince belirgin göster, sonra filmi rahatsız etmesin diye soluklaştır
      pill.style.opacity = "1";
      clearTimeout(pillDimTimer);
      pillDimTimer = setTimeout(() => pill && (pill.style.opacity = "0.3"), 4000);
    }
  }

  function updateIndicators() {
    updateTitle();
    updatePill();
  }

  // Sonraki bölüme geçince vs. video öğesi değişebilir; SPA'larda adres ve başlık da değişir
  setInterval(() => {
    const v = findVideo();
    if (v !== video) attach(v);
    syncContentId();
    updateIndicators();
  }, 1000);
  document.addEventListener("fullscreenchange", updatePill);

  // ---------- Yerel olaylar ----------
  function isEcho() {
    return Date.now() < suppressUntil;
  }

  function sendLocal(type) {
    if (!active || !video) return;
    chrome.runtime
      .sendMessage({ cmd: "local", type, time: video.currentTime, paused: video.paused })
      .catch(() => {});
  }

  function onPlay() {
    if (!isEcho()) sendLocal("play");
  }

  function onPause() {
    if (!isEcho()) sendLocal("pause");
  }

  function onSeeked() {
    if (isEcho()) return;
    // Uzaktan gelen bir sarmanın gecikmeli "seeked" olayı ise tekrar yayınlama
    if (Date.now() - lastRemote.at < 5000 && Math.abs(video.currentTime - lastRemote.time) < 0.5) return;
    sendLocal("seek");
  }

  // ---------- Uzaktan gelen komutları uygulama ----------
  function suppress(ms = 1000) {
    suppressUntil = Date.now() + ms;
  }

  function netflixCmd(action, time) {
    window.postMessage({ source: "watch-together", action, time }, location.origin);
  }

  function seekTo(time) {
    if (!Number.isFinite(time) || time < 0) return;
    if (Number.isFinite(video.duration)) time = Math.min(time, video.duration);
    lastRemote = { time, at: Date.now() };
    if (IS_NETFLIX) netflixCmd("seek", time);
    else video.currentTime = time;
  }

  function doPlay() {
    if (IS_NETFLIX) return netflixCmd("play");
    video.play().catch(() => toast("Oynatmak için videoya bir kez tıkla ▶"));
  }

  function doPause() {
    if (IS_NETFLIX) return netflixCmd("pause");
    video.pause();
  }

  function fmt(t) {
    t = Math.floor(t);
    const h = Math.floor(t / 3600);
    const m = Math.floor((t % 3600) / 60);
    const s = t % 60;
    const mm = String(m).padStart(2, "0");
    const ss = String(s).padStart(2, "0");
    return h ? `${h}:${mm}:${ss}` : `${m}:${ss}`;
  }

  function applyRemote(msg) {
    if (msg.type === "content-status") return showContentStatus(msg.mismatched || []);

    // Kullanıcı bildirimleri videosu olmayan çerçevede de gösterilmesin
    if (!video) return;

    const who = msg.name || "Biri";
    const off = Math.abs(video.currentTime - msg.time);

    switch (msg.type) {
      case "play":
        suppress();
        if (off > SEEK_TOLERANCE) seekTo(msg.time);
        doPlay();
        toast(`${who} oynattı ▶`);
        break;

      case "pause":
        suppress();
        doPause();
        if (off > SEEK_TOLERANCE) seekTo(msg.time);
        toast(`${who} durdurdu ⏸`);
        break;

      case "seek":
        if (off > 0.5) {
          suppress(1500);
          seekTo(msg.time);
        }
        toast(`${who} ${fmt(msg.time)} anına sardı ⏩`);
        break;

      case "state":
        // Odaya yeni katıldık: mevcut durumu eşitle
        suppress(1500);
        if (off > SEEK_TOLERANCE) seekTo(msg.time);
        if (msg.paused) doPause();
        else doPlay();
        toast(`${who} ile eşitlendi (${fmt(msg.time)})`);
        break;

      case "state-request":
        // Yeni gelen biri var: ona mevcut durumumuzu gönder
        sendLocal("state");
        break;

      case "user-joined":
        toast(`${who} odaya katıldı 👋`);
        break;

      case "left":
        toast(`${who} odadan ayrıldı`);
        break;
    }
  }

  // ---------- Ekran bildirimi ----------
  let toastEl = null;
  let toastTimer = null;
  function toast(text, duration = 2500) {
    if (!toastEl) {
      toastEl = document.createElement("div");
      Object.assign(toastEl.style, {
        position: "fixed",
        top: "24px",
        left: "50%",
        transform: "translateX(-50%)",
        zIndex: "2147483647",
        background: "rgba(17, 24, 39, 0.88)",
        color: "#fff",
        padding: "10px 18px",
        borderRadius: "999px",
        font: "600 15px system-ui, -apple-system, Segoe UI, sans-serif",
        pointerEvents: "none",
        transition: "opacity .25s",
        opacity: "0",
      });
    }
    // Tam ekrandayken de görünsün
    const host = document.fullscreenElement || document.body;
    if (toastEl.parentNode !== host) host.appendChild(toastEl);
    toastEl.textContent = text;
    toastEl.style.opacity = "1";
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (toastEl.style.opacity = "0"), duration);
  }

  // ---------- Arka planla iletişim ----------
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.cmd === "session") {
      active = msg.active;
      lastMismatch = "";
      if (video && active) toast("Odaya bağlandın ✅");
      syncContentId(true); // (yeniden) bağlanınca sayfa kimliğini gönder
      if (active) conn = { state: "connected", members: conn.members, mismatched: 0 };
      updateIndicators();
    } else if (msg.cmd === "status") {
      conn = { state: msg.state, members: msg.members, mismatched: msg.mismatched };
      updateIndicators();
    } else if (msg.cmd === "remote") {
      applyRemote(msg);
    }
  });

  chrome.runtime
    .sendMessage({ cmd: "am-i-active" })
    .then((res) => {
      active = !!res?.active;
      if (res) conn = { state: res.state, members: res.members, mismatched: res.mismatched };
      syncContentId(true);
      updateIndicators();
    })
    .catch(() => {});
})();
