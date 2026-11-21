// Watch Together relay sunucusu
//
// Bu sunucu "kör" bir aktarıcıdır:
//  - Tüm içerik (isimler, video zamanı, izlenen sayfa) istemcide uçtan uca şifrelenir.
//    Sunucu yalnızca okuyamadığı şifreli paketleri aynı odadaki diğer bağlantılara iletir.
//  - Oda, oda kodundan türetilmiş geri çevrilemez bir kimlikle temsil edilir; sunucu oda kodunu bilmez.
//  - Kişiler sunucuda yalnızca her bağlantıda yeniden üretilen rastgele kimliklerle görünür.
//  - IP adresleri yalnızca bağlantı sınırı için bellekte sayılır; hiçbir kullanıcıya iletilmez,
//    hiçbir yere yazılmaz (log yok).
// Sunucu ele geçirilse bile şifreli paketleri okuyamaz ve geçerli sahte paket üretemez.
import crypto from "node:crypto";
import http from "node:http";
import { WebSocketServer } from "ws";

const PORT = Number(process.env.PORT) || 8080;
const MAX_CONNECTIONS = Number(process.env.MAX_CONNECTIONS) || 1000;
const MAX_CONN_PER_IP = Number(process.env.MAX_CONN_PER_IP) || 20;
const MAX_ROOM_SIZE = Number(process.env.MAX_ROOM_SIZE) || 50;
const MAX_DATA = 4096; // şifreli paket (base64) üst sınırı

const ROOM_RE = /^[a-f0-9]{64}$/;
const PEER_RE = /^[a-f0-9]{16}$/;
const B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

/** roomId -> Map<peerId, ws> */
const rooms = new Map();
/** ip -> açık bağlantı sayısı */
const connsPerIp = new Map();

const server = http.createServer((req, res) => {
  // Sağlık kontrolü; hiçbir bilgi döndürmez
  res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
  res.end("ok\n");
});

const wss = new WebSocketServer({
  server,
  maxPayload: 8 * 1024, // büyük mesajlarla bellek doldurulamasın
  perMessageDeflate: false, // sıkıştırma kapalı (sıkıştırma bombası / CPU tüketimi riski yok)
  // Yalnızca Chrome eklentilerinden gelen bağlantılar: herhangi bir web sitesi
  // ziyaretçilerin tarayıcısı üzerinden bu sunucuya bağlanamaz.
  verifyClient: ({ origin }) => typeof origin === "string" && origin.startsWith("chrome-extension://"),
});

function clientIp(req) {
  // Traefik arkasında gerçek IP X-Forwarded-For'un ilk elemanıdır
  const xff = req.headers["x-forwarded-for"];
  if (typeof xff === "string" && xff) return xff.split(",")[0].trim();
  return req.socket.remoteAddress || "unknown";
}

function send(ws, msg) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
}

function leave(ws) {
  const roomId = ws.roomId;
  if (!roomId) return;
  ws.roomId = null;
  const room = rooms.get(roomId);
  if (!room) return;
  room.delete(ws.peerId);
  if (room.size === 0) {
    rooms.delete(roomId);
  } else {
    for (const other of room.values()) send(other, { type: "peer-left", peer: ws.peerId });
  }
}

// Basit hız sınırı (token bucket): saniyede ~10 mesaj, anlık 30'a kadar
const RATE = 10;
const BURST = 30;
function allowMessage(ws) {
  const now = Date.now();
  ws.tokens = Math.min(BURST, ws.tokens + ((now - ws.lastRefill) / 1000) * RATE);
  ws.lastRefill = now;
  if (ws.tokens < 1) return false;
  ws.tokens -= 1;
  return true;
}

function handleMessage(ws, msg) {
  switch (msg.type) {
    case "join": {
      leave(ws);
      if (typeof msg.room !== "string" || !ROOM_RE.test(msg.room)) return send(ws, { type: "error", code: "bad-room" });
      const roomId = msg.room;
      if (!rooms.has(roomId)) rooms.set(roomId, new Map());
      const room = rooms.get(roomId);
      if (room.size >= MAX_ROOM_SIZE) return send(ws, { type: "error", code: "room-full" });

      ws.peerId = crypto.randomBytes(8).toString("hex"); // her katılışta yeni, anlamsız kimlik
      ws.roomId = roomId;
      send(ws, { type: "joined", self: ws.peerId, peers: [...room.keys()] });
      for (const other of room.values()) send(other, { type: "peer-joined", peer: ws.peerId });
      room.set(ws.peerId, ws);
      break;
    }

    case "leave":
      leave(ws);
      break;

    case "ping":
      send(ws, { type: "pong" });
      break;

    // Şifreli paket: içeriğe bakılmadan odadaki diğerlerine (ya da tek bir kişiye) iletilir
    case "relay": {
      const room = ws.roomId && rooms.get(ws.roomId);
      if (!room) return;
      const { data, to } = msg;
      if (typeof data !== "string" || data.length > MAX_DATA || !B64_RE.test(data)) return;
      const out = { type: "relay", from: ws.peerId, data };
      if (to !== undefined) {
        if (typeof to !== "string" || !PEER_RE.test(to)) return;
        const target = room.get(to);
        if (target && target !== ws) send(target, out);
      } else {
        for (const other of room.values()) if (other !== ws) send(other, out);
      }
      break;
    }
  }
}

wss.on("connection", (ws, req) => {
  const ip = clientIp(req);
  const count = connsPerIp.get(ip) || 0;
  if (wss.clients.size > MAX_CONNECTIONS || count >= MAX_CONN_PER_IP) {
    ws.close(1013, "Çok fazla bağlantı");
    return;
  }
  connsPerIp.set(ip, count + 1);

  ws.isAlive = true;
  ws.tokens = BURST;
  ws.lastRefill = Date.now();
  ws.on("pong", () => (ws.isAlive = true));

  ws.on("message", (raw, isBinary) => {
    if (isBinary || !allowMessage(ws)) {
      ws.close(1008, "Geçersiz");
      return;
    }
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    // "null", sayı, dizi vb. geçerli JSON ama nesne değil → yok say
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) return;
    try {
      handleMessage(ws, msg);
    } catch {
      /* hiçbir hata süreci düşürmesin; içerik loglanmaz */
    }
  });

  ws.on("close", () => {
    leave(ws);
    const c = (connsPerIp.get(ip) || 1) - 1;
    if (c <= 0) connsPerIp.delete(ip);
    else connsPerIp.set(ip, c);
  });
  ws.on("error", () => leave(ws));
});

// Kopan bağlantıları temizle
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 30000);

// Beklenmeyen bir hata tüm odaları düşürmesin
process.on("uncaughtException", () => {});
process.on("unhandledRejection", () => {});

// k8s pod'u kapatırken (SIGTERM) bağlantıları düzgünce kapat
function shutdown() {
  for (const ws of wss.clients) ws.close(1001, "Sunucu yeniden başlıyor");
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

server.listen(PORT, () => {
  console.log(`watch-together sunucusu :${PORT} portunda çalışıyor`);
});
