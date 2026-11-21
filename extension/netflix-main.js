// Netflix, video.currentTime doğrudan değiştirilince hata veriyor (M7375).
// Bu betik sayfanın kendi dünyasında çalışır ve Netflix'in oynatıcı API'sini kullanır.
(() => {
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
    if (ev.source !== window || ev.data?.source !== "watch-together") return;
    const player = getPlayer();
    if (!player) return;
    const { action, time } = ev.data;
    if (action === "seek") player.seek(Math.round(time * 1000));
    else if (action === "play") player.play();
    else if (action === "pause") player.pause();
  });
})();
