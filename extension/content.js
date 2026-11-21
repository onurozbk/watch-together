// Watch Together - içerik betiği
// Sayfadaki video öğesini bulur, yerel oynat/durdur/sar olaylarını gönderir
// ve diğer kişilerden gelen olayları uygular.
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

  // Sonraki bölüme geçince vs. video öğesi değişebilir
  setInterval(() => {
    const v = findVideo();
    if (v !== video) attach(v);
  }, 1000);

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
    window.postMessage({ source: "watch-together", action, time }, "*");
  }

  function seekTo(time) {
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
  function toast(text) {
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
    toastTimer = setTimeout(() => (toastEl.style.opacity = "0"), 2500);
  }

  // ---------- Arka planla iletişim ----------
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.cmd === "session") {
      active = msg.active;
      if (video && active) toast("Odaya bağlandın ✅");
    } else if (msg.cmd === "remote") {
      applyRemote(msg);
    }
  });

  chrome.runtime
    .sendMessage({ cmd: "am-i-active" })
    .then((res) => (active = !!res?.active))
    .catch(() => {});
})();
