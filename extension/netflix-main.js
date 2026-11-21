// Netflix, video.currentTime doğrudan değiştirilince hata veriyor (M7375).
// Bu betik yalnızca bağlı Netflix sekmesine enjekte edilir, sayfanın kendi dünyasında çalışır
// ve Netflix'in oynatıcı API'si ile YALNIZCA oynat/durdur/sar yapar.
(() => {
  if (window.__watchTogetherNetflix) return;
  window.__watchTogetherNetflix = true;

  function getPlayer() {
    try {
      const vp = window.netflix.appContext.state.playerApp.getAPI().videoPlayer;
      const id = vp.getAllPlayerSessionIds()[0];
      return vp.getVideoPlayerBySessionId(id);
    } catch {
      return null;
    }
  }

  window.addEventListener("message", (ev) => {
    if (ev.source !== window || ev.origin !== location.origin) return;
    const data = ev.data;
    if (!data || data.source !== "watch-together") return;
    const player = getPlayer();
    if (!player) return;
    if (data.action === "seek") {
      const t = Number(data.time);
      if (Number.isFinite(t) && t >= 0) player.seek(Math.round(t * 1000));
    } else if (data.action === "play") player.play();
    else if (data.action === "pause") player.pause();
  });
})();
