// Watch Together relay sunucusu
// Odalara katılan istemciler arasında oynat/durdur/sar olaylarını iletir.
import http from "node:http";
import { WebSocketServer } from "ws";

const PORT = process.env.PORT || 8080;

/** roomId -> Map<ws, { name }> */
const rooms = new Map();

const server = http.createServer((req, res) => {
  // Sağlık kontrolü (Render/Railway gibi servisler için)
  res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
  res.end(`watch-together sunucusu çalışıyor. Aktif oda: ${rooms.size}\n`);
});

const wss = new WebSocketServer({ server });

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

function leave(ws) {
  const roomId = ws.roomId;
  if (!roomId) return;
  const room = rooms.get(roomId);
  if (!room) return;
  const info = room.get(ws);
  room.delete(ws);
  ws.roomId = null;
  if (room.size === 0) {
    rooms.delete(roomId);
  } else {
    broadcast(roomId, { type: "left", name: info?.name, members: members(roomId) });
  }
}

wss.on("connection", (ws) => {
  ws.isAlive = true;
  ws.on("pong", () => (ws.isAlive = true));

  ws.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    switch (msg.type) {
      case "join": {
        leave(ws);
        const roomId = String(msg.room || "").trim().slice(0, 64);
        const name = String(msg.name || "Anonim").trim().slice(0, 32) || "Anonim";
        if (!roomId) return send(ws, { type: "error", message: "Oda kodu gerekli" });

        if (!rooms.has(roomId)) rooms.set(roomId, new Map());
        const room = rooms.get(roomId);
        room.set(ws, { name });
        ws.roomId = roomId;

        send(ws, { type: "joined", room: roomId, members: members(roomId) });
        broadcast(roomId, { type: "user-joined", name, members: members(roomId) }, ws);

        // Odada başka biri varsa ondan güncel durumu iste
        const other = [...room.keys()].find((c) => c !== ws);
        if (other) {
          ws.needsState = true;
          send(other, { type: "state-request" });
        }
        break;
      }

      // Güncel durum: yalnızca durumu bekleyen (yeni katılan) kişilere gönder
      case "state": {
        const room = rooms.get(ws.roomId);
        if (!room) return;
        const name = room.get(ws)?.name;
        for (const client of room.keys()) {
          if (client !== ws && client.needsState) {
            client.needsState = false;
            send(client, { type: "state", time: Number(msg.time) || 0, paused: !!msg.paused, name });
          }
        }
        break;
      }

      case "leave":
        leave(ws);
        break;

      case "ping":
        send(ws, { type: "pong" });
        break;

      // Oynatma olayları: odadaki diğer herkese ilet
      case "play":
      case "pause":
      case "seek": {
        if (!ws.roomId) return;
        const name = rooms.get(ws.roomId)?.get(ws)?.name;
        broadcast(
          ws.roomId,
          {
            type: msg.type,
            time: Number(msg.time) || 0,
            paused: !!msg.paused,
            name,
          },
          ws
        );
        break;
      }
    }
  });

  ws.on("close", () => leave(ws));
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
