import net from "node:net";
import { LAUNCHER_USER_AGENT } from "./config.mjs";

export const MAX_PACKET_BYTES = 262_144; // 256 KiB guard against unbounded TCP frames

function encodeVarInt(value) {
  const bytes = [];
  let v = value >>> 0;
  do {
    let temp = v & 0x7f;
    v >>>= 7;
    if (v !== 0) temp |= 0x80;
    bytes.push(temp);
  } while (v !== 0);
  return Buffer.from(bytes);
}

function decodeVarInt(buf, offset = 0) {
  let numRead = 0;
  let result = 0;
  while (true) {
    if (offset + numRead >= buf.length) return null;
    const read = buf[offset + numRead];
    result |= (read & 0x7f) << (7 * numRead);
    numRead++;
    if (numRead > 5) throw new Error("VarInt vượt 5 byte.");
    if ((read & 0x80) === 0) return { value: result, length: numRead };
  }
}

function encodeString(str) {
  const b = Buffer.from(String(str), "utf8");
  return Buffer.concat([encodeVarInt(b.length), b]);
}

function framePacket(packetId, payload) {
  const body = Buffer.concat([encodeVarInt(packetId), payload]);
  return Buffer.concat([encodeVarInt(body.length), body]);
}

function flattenMotd(desc) {
  if (typeof desc === "string") return desc.replace(/§[0-9a-fk-or]/gi, "").trim();
  if (!desc || typeof desc !== "object") return "";
  let out = typeof desc.text === "string" ? desc.text : "";
  if (Array.isArray(desc.extra)) {
    for (const part of desc.extra) out += flattenMotd(part);
  }
  return out.replace(/§[0-9a-fk-or]/gi, "").trim();
}

function isSafeStatusOrigin(raw) {
  if (typeof raw !== "string" || !raw.trim()) return false;
  try {
    const u = new URL(raw.trim());
    if (u.username || u.password) return false;
    if (u.protocol === "https:") return true;
    return u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost");
  } catch {
    return false;
  }
}

async function fetchHttpServerStatus(portalUrl, host, port, { timeoutMs = 3000, fetchImpl = fetch } = {}) {
  if (!isSafeStatusOrigin(portalUrl)) return null;
  const url = `${String(portalUrl).trim().replace(/\/+$/, "")}/api/server-status`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Math.min(timeoutMs, 5000));
  const startedAt = Date.now();
  try {
    const resp = await fetchImpl(url, {
      signal: ctrl.signal,
      headers: { "User-Agent": LAUNCHER_USER_AGENT, Accept: "application/json" },
    });
    if (!resp.ok) return null;
    const data = await resp.json();
    if (!data || typeof data !== "object") return null;
    return {
      online: Boolean(data.reachable),
      host,
      port,
      latencyMs: Date.now() - startedAt,
      playersOnline: Number(data.online || 0),
      playersMax: Number(data.max || 0),
      versionName: String(data.version || ""),
      motd: flattenMotd(data.motd || ""),
      viaHttp: true,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function pingTcpOnce(host, port, { timeoutMs = 4000, protocolVersion = 767 } = {}) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    let settled = false;
    let recvBuf = Buffer.alloc(0);

    const offline = () => ({ online: false, host, port, latencyMs: null, playersOnline: 0, playersMax: 0, motd: "" });

    const finish = (result) => {
      if (settled) return;
      settled = true;
      try {
        socket.destroy();
      } catch {
        // ignore
      }
      resolve(result);
    };

    const socket = net.createConnection({ host, port });
    socket.setTimeout(timeoutMs);

    socket.on("timeout", () => finish(offline()));
    socket.on("error", () => finish(offline()));

    socket.on("connect", () => {
      const portBuf = Buffer.alloc(2);
      portBuf.writeUInt16BE(port, 0);
      const handshakePayload = Buffer.concat([
        encodeVarInt(protocolVersion),
        encodeString(host),
        portBuf,
        encodeVarInt(1), // next state: status
      ]);
      const handshake = framePacket(0x00, handshakePayload);
      const statusRequest = framePacket(0x00, Buffer.alloc(0));
      socket.write(Buffer.concat([handshake, statusRequest]));
    });

    socket.on("data", (chunk) => {
      if (recvBuf.length + chunk.length > MAX_PACKET_BYTES) {
        finish(offline());
        return;
      }
      recvBuf = Buffer.concat([recvBuf, chunk]);
      try {
        const pktLen = decodeVarInt(recvBuf, 0);
        if (!pktLen) return;
        if (pktLen.value < 0 || pktLen.value > MAX_PACKET_BYTES) {
          finish(offline());
          return;
        }
        const fullPacketEnd = pktLen.length + pktLen.value;
        if (fullPacketEnd > MAX_PACKET_BYTES) {
          finish(offline());
          return;
        }
        if (recvBuf.length < fullPacketEnd) return;

        let pos = pktLen.length;
        const pktId = decodeVarInt(recvBuf, pos);
        if (!pktId || pktId.value !== 0x00) {
          finish(offline());
          return;
        }
        pos += pktId.length;
        const jsonLen = decodeVarInt(recvBuf, pos);
        if (!jsonLen) return;
        if (jsonLen.value < 0 || pos + jsonLen.length + jsonLen.value > fullPacketEnd) {
          finish(offline());
          return;
        }
        pos += jsonLen.length;
        const jsonStr = recvBuf.subarray(pos, pos + jsonLen.value).toString("utf8");
        const parsed = JSON.parse(jsonStr);
        finish({
          online: true,
          host,
          port,
          latencyMs: Date.now() - startedAt,
          playersOnline: Number(parsed?.players?.online || 0),
          playersMax: Number(parsed?.players?.max || 0),
          versionName: String(parsed?.version?.name || ""),
          motd: flattenMotd(parsed?.description),
        });
      } catch {
        finish(offline());
      }
    });
  });
}

/**
 * Gửi gói tin Minecraft Server List Ping (SLP) qua TCP (chặn trần 256 KiB).
 * Nếu TCP thất bại và truyền `portalUrl`, tự fallback sang HTTP `GET /api/server-status`.
 */
export async function pingMinecraftServer(
  host,
  port = 25565,
  { timeoutMs = 4000, protocolVersion = 767, portalUrl = "", fetchImpl = fetch } = {}
) {
  const tcp = await pingTcpOnce(host, port, { timeoutMs, protocolVersion });
  if (tcp.online || !portalUrl) return tcp;
  const http = await fetchHttpServerStatus(portalUrl, host, port, { timeoutMs, fetchImpl });
  return http || tcp;
}
