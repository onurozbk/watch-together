# 🍿 Watch Together

Arkadaşlarınla Prime Video, Netflix, YouTube, Disney+ vb. üzerinde **senkronize** film izlemek için Chrome eklentisi.
Biri durdurunca herkeste durur; biri oynatınca ya da ileri sarınca herkeste aynısı olur.

```
[Senin Chrome'un] ──┐                       ┌── [Arkadaşının Chrome'u]
   eklenti          │   WebSocket sunucusu   │      eklenti
   (video izler) ───┴──► (olayları iletir) ◄─┴─── (video izler)
```

## 1) Sunucuyu çalıştır

```bash
cd server
npm install
npm start          # ws://localhost:8080
```

`localhost` yalnızca senin bilgisayarında çalışır. Arkadaşlarının da bağlanabilmesi için sunucunun internetten erişilebilir olması gerekir:

- **Hızlı test (ngrok):** `ngrok http 8080` komutunu çalıştır. Verdiği `https://xxxx.ngrok-free.app` adresini `wss://xxxx.ngrok-free.app` olarak kullan.
- **Kalıcı (ücretsiz):** `server/` klasörünü [Render](https://render.com) üzerinde bir "Web Service" olarak yayınla (Build: `npm install`, Start: `npm start`). Adres `wss://senin-uygulaman.onrender.com` olur.
  Not: Render'ın ücretsiz planında sunucu bir süre kullanılmayınca uyur, ilk bağlantı ~30 sn sürebilir.

### k3s'e deploy (sudoku ile aynı düzen)

Akış: **GitHub Actions** imajı derleyip `ghcr.io`'ya gönderir → `deploy/k8s/kustomization.yaml` içindeki tag'i commit eder → **Argo CD** bu commit'i görüp k3s'e deploy eder.

**İlk kurulum (bir kez):**

1. GitHub'da `onurozbk/watch-together` reposunu oluştur ve kodu `main` dalına gönder.
2. DNS'te `watch.tesekkur.co` için diğer uygulamalarınla aynı sunucu IP'sine bir A kaydı ekle.
3. Argo CD uygulamasını oluştur:
   ```bash
   kubectl apply -f deploy/argocd/application.yaml
   ```
4. GitHub → **Actions → Build & Deploy → Run workflow** ile ilk deploy'u başlat.
5. ghcr.io paketi private ise pull secret'ı bu namespace'te de oluştur (ya da paketi public yap):
   ```bash
   kubectl -n watch-together create secret docker-registry ghcr \
     --docker-server=ghcr.io --docker-username=onurozbk --docker-password=<PAT: read:packages>
   ```
6. Kontrol et:
   ```bash
   kubectl -n watch-together get pods,ingress
   curl https://watch.tesekkur.co/healthz
   ```

**Sonraki deploy'lar:** Kodu push'la, ardından Actions'tan **Run workflow**'a bas.

> Odalar bellekte tutulur, bu yüzden deployment **tek replika** ve `Recreate` stratejisiyle çalışır. Deploy sırasında bağlantılar birkaç saniye kopar; eklenti kendiliğinden yeniden bağlanır.

## 2) Eklentiyi yükle (herkes yapacak)

1. Chrome'da `chrome://extensions` sayfasını aç.
2. Sağ üstten **Geliştirici modu**nu aç.
3. **Paketlenmemiş öğe yükle** butonuna basıp `extension/` klasörünü seç.
4. Eklentiyi araç çubuğuna sabitle (🧩 → 📌).

## 3) Birlikte izle

1. Herkes aynı filmi açar (ör. Prime Video'da). Eklentiyi yeni yüklediysen sayfayı bir kez **yenile**.
2. Eklenti simgesine tıkla, adını ve **ortak bir oda kodu** yaz. Sunucu adresi varsayılan olarak `wss://watch.tesekkur.co` gelir; yerelde test için "Sunucu ayarı"ndan `ws://localhost:8080` yazabilirsin.
3. **Bu sekmede odaya katıl** butonuna bas.
4. Sonradan katılan kişi, odadakilerin olduğu ana otomatik olarak eşitlenir.
5. Artık oynat, durdur ve ileri/geri sar işlemleri herkese yansır. Ekranın üstünde "Ali durdurdu ⏸" gibi bildirimler görünür.

## Dosyalar

| Dosya | Görevi |
|---|---|
| `server/server.js` | Odaları yönetir, olayları odadaki diğer kişilere iletir |
| `server/Dockerfile` | Sunucu imajı |
| `deploy/k8s/` | k3s manifest'leri (kustomize): namespace, deployment, service, ingress |
| `deploy/argocd/application.yaml` | Argo CD uygulaması |
| `.github/workflows/deploy.yml` | Build & Deploy iş akışı |
| `extension/background.js` | Sunucu bağlantısı, yeniden bağlanma, sekme ile sunucu arasında köprü |
| `extension/content.js` | Sayfadaki videoyu bulur, olayları dinler ve uygular, bildirim gösterir |
| `extension/netflix-main.js` | Netflix için özel ileri/geri sarma (Netflix doğrudan `currentTime` değiştirmeye izin vermiyor) |
| `extension/popup.*` | Eklenti arayüzü |

## Bilinen sınırlamalar

- Herkesin o platformda kendi hesabı/aboneliği olmalı. Eklenti video aktarmaz, yalnızca oynatıcıları senkronize eder.
- Reklamlar (ör. Prime Video'nun reklamlı planı) kişiden kişiye farklı zamanda çıkabilir. Reklam sonrası biri oynat/durdur yapınca herkes yeniden eşitlenir.
- Ağ gecikmesi yüzünden kişiler arasında birkaç yüz milisaniyelik fark olabilir. 1 saniyeden küçük farklar bilerek yok sayılır.
