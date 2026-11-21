# 🍿 Watch Together

Arkadaşlarınla aynı filmi **aynı anda** izlemen için bir Chrome eklentisi.
Biri durdurunca herkeste durur, biri ileri sarınca herkeste sarılır.

Prime Video, Netflix, YouTube, Disney+ ve video oynatıcısı olan çoğu sitede çalışır.

## Kurulum

1. Bu repoyu indir (**Code → Download ZIP**) ve zip dosyasını aç.
2. Chrome'da `chrome://extensions` adresine git.
3. Sağ üstten **Geliştirici modu**nu aç.
4. **Paketlenmemiş öğe yükle** butonuna bas ve `extension` klasörünü seç.

## Kullanım

1. Herkes aynı filmi açsın.
2. Eklenti simgesine tıkla, adını ve bir **oda kodu** yaz. Herkes aynı kodu kullanmalı.
3. **Odaya katıl** butonuna bas. Chrome o site için izin isterse onayla. Hepsi bu 🎉

> Her izleyicinin o platformda kendi aboneliği olmalı.

## Gizlilik ve güvenlik

- Eklenti **sadece videoyu oynatır, durdurur ve sarar.** Başka hiçbir şey yapmaz.
- **Çerezlerine, şifrelerine ya da sayfa içeriğine erişmez.** Eklentinin bunun için izni bile yok.
- **Sen "Odaya katıl"a basmadan hiçbir sunucuya bağlanmaz.** Odadan çıkınca ya da sekmeyi kapatınca bağlantı kesilir.
- Sadece katıldığın sekmede ve sadece izin verdiğin sitede çalışır. Diğer sekmelerini göremez. **Odadan çıkınca site izni geri alınır.**
- Diğer kişiler **IP adresini göremez.** Herkes yalnızca sunucuyla konuşur.
- **Uçtan uca şifreli:** Adın, video zamanı ve izlediğin sayfa oda kodunla şifrelenir. Sunucu bunları okuyamaz. Sunucu ele geçirilse bile sahte komut gönderemez, eski mesajları tekrar oynatamaz.
- Oda kodu şifreleme anahtarıdır. 🎲 ile üretilen kodu sadece birlikte izleyeceğin kişilerle paylaş.

## Kendi sunucunu çalıştırmak istersen

```bash
cd server
npm install
npm start
```

Sonra eklentideki **Sunucu ayarı** kısmına kendi adresini yaz.
