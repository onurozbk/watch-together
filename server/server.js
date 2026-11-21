// Watch Together relay sunucusu
// Odalara katılan istemciler arasında oynat/durdur/sar olaylarını iletir.
//
// Gizlilik: Sunucu oda kodunu ve izlenen sayfayı hiç görmez. İstemci ikisini de
// SHA-256 ile özetleyip gönderir; sunucu yalnızca özetlerin eşit olup olmadığına bakar.
// IP adresleri yalnızca bağlantı sınırı için bellekte sayılır; hiçbir kullanıcıya
// iletilmez ve hiçbir yere yazılmaz (log yok).
import http from "node:http";
import { WebSocketServer } from "ws";

const PORT = Number(process.env.PORT) || 8080;
const MAX_CONNECTIONS = Number(process.env.MAX_CONNECTIONS) || 1000;
const MAX_CONN_PER_IP = Number(process.env.MAX_CONN_PER_IP) || 20;
const MAX_ROOM_SIZE = Number(process.env.MAX_ROOM_SIZE) || 50;
const MAX_TIME = 24 * 3600; // saniye; bundan büyük zaman değerleri geçersiz

const HASH_RE = /^[a-f0-9]{64}$/;

/** roomId -> Map<ws, { name }> */
const rooms = new Map();
/** ip -> açık bağlantı sayısı */
const connsPerIp = new Map();

const server = http.createServer((req, res) => {
  // Sağlık kontrolü
  res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("ok\n");
});

const wss = new WebSocketServer({
  server,
  maxPayload: 4 * 1024, // mesajlarımız çok küçük; büyük mesajlarla bellek doldurulamasın
  // Yalnızca Chrome eklentilerinden gelen bağlantılar: herhangi bir web sitesi
  // ziyaretçilerin tarayıcısı üzerinden bu sunucuya bağlanamaz.
  verifyClient: ({ origin }) => typeof origin === "string" && origin.startsWith("chrome-extension://"),
});

// Görünmez/yön değiştiren karakterler (isim sahteciliği için kullanılabilir)
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

function clientIp(req) {
  // Traefik arkasında gerçek IP X-Forwarded-For'un ilk elemanıdır
  const xff = req.headers["x-forwarded-for"];
  if (typeof xff === "string" && xff) return xff.split(",")[0].trim();
  return req.socket.remoteAddress || "unknown";
}

function send(ws, msg) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
}

function broadcast(roomId, msg, except) {
  const room = rooms.get(roomId);
  if (!room) return;
  for (const client of room.keys()) {
    if (client !== except) send(client, msg);
  }
}

function members(roomId) {
  const room = rooms.get(roomId);
  return room ? [...room.values()].map((m) => m.name) : [];
}

function validTime(t) {
  const n = Number(t);
  return Number.isFinite(n) && n >= 0 && n <= MAX_TIME ? n : null;
}

// Her üyeye, kendisinden farklı sayfada olan kişilerin listesini gönder
function sendContentStatus(roomId) {
  const room = rooms.get(roomId);
  if (!room) return;
  for (const [client] of room) {
    const mismatched = [];
    if (client.content) {
      for (const [other, info] of room) {
        if (other !== client && other.content && other.content !== client.content) {
          mismatched.push(info.name);
        }
      }
    }
    send(client, { type: "content-status", mismatched });
  }
}

function leave(ws) {
  const roomId = ws.roomId;
  if (!roomId) return;
  const room = rooms.get(roomId);
  ws.roomId = null;
  ws.content = null;
  ws.needsState = false;
  if (!room) return;
  const info = room.get(ws);
  room.delete(ws);
  if (room.size === 0) {
    rooms.delete(roomId);
  } else {
    broadcast(roomId, { type: "left", name: info?.name, members: members(roomId) });
    sendContentStatus(roomId);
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
      // Oda, istemcide oda kodunun SHA-256 özetiyle temsil edilir
      const roomId = typeof msg.room === "string" ? msg.room : "";
      if (!HASH_RE.test(roomId)) return send(ws, { type: "error", message: "Geçersiz oda" });
      const name = (typeof msg.name === "string" ? msg.name : "").replace(INVISIBLE, "").trim().slice(0, 32) || "Anonim";

      if (!rooms.has(roomId)) rooms.set(roomId, new Map());
      const room = rooms.get(roomId);
      if (room.size >= MAX_ROOM_SIZE) return send(ws, { type: "error", message: "Oda dolu" });

      room.set(ws, { name });
      ws.roomId = roomId;

      send(ws, { type: "joined", members: members(roomId) });
      broadcast(roomId, { type: "user-joined", name, members: members(roomId) }, ws);

      // Odada başka biri varsa ondan güncel durumu iste
      const other = [...room.keys()].find((c) => c !== ws);
      if (other) {
        ws.needsState = true;
        send(other, { type: "state-request" });
      }
      break;
    }

    case "leave":
      leave(ws);
      break;

    case "ping":
      send(ws, { type: "pong" });
      break;

    // İzlenen sayfanın özeti (oda koduyla tuzlanmış SHA-256)
    case "content": {
      if (!ws.roomId) return;
      const hash = msg.hash === null ? null : typeof msg.hash === "string" && HASH_RE.test(msg.hash) ? msg.hash : undefined;
      if (hash === undefined || hash === ws.content) return;
      ws.content = hash;
      sendContentStatus(ws.roomId);
      break;
    }

    // Güncel durum: yalnızca durumu bekleyen (yeni katılan) kişilere gönder
    case "state": {
      const room = rooms.get(ws.roomId);
      const time = validTime(msg.time);
      if (!room || time === null) return;
      const name = room.get(ws)?.name;
      for (const client of room.keys()) {
        if (client !== ws && client.needsState) {
          client.needsState = false;
          send(client, { type: "state", time, paused: !!msg.paused, name });
        }
      }
      break;
    }

    // Oynatma olayları: odadaki diğer herkese ilet
    case "play":
    case "pause":
    case "seek": {
      const time = validTime(msg.time);
      if (!ws.roomId || time === null) return;
      const name = rooms.get(ws.roomId)?.get(ws)?.name;
      broadcast(ws.roomId, { type: msg.type, time, paused: !!msg.paused, name }, ws);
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

  ws.on("message", (raw) => {
    if (!allowMessage(ws)) {
      ws.close(1008, "Çok hızlı");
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
    } catch (err) {
      console.error("Mesaj işlenemedi:", err);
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

// k8s pod'u kapatırken (SIGTERM) bağlantıları düzgünce kapat
function shutdown() {
  console.log("Kapatılıyor...");
  for (const ws of wss.clients) ws.close(1001, "Sunucu yeniden başlıyor");
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

server.listen(PORT, () => {
  console.log(`watch-together sunucusu ws://localhost:${PORT} adresinde çalışıyor`);
});
