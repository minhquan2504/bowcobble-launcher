import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;

export function normalizeSafeZipRelPath(raw) {
  if (typeof raw !== "string") return null;
  if (/[\0\r\n]/.test(raw)) return null;
  const s = raw.replace(/\\/g, "/").trim();
  if (!s || s.startsWith("/") || /^[a-zA-Z]:/.test(s)) return null;
  const parts = s.split("/").filter(Boolean);
  if (parts.length === 0) return null;
  for (const seg of parts) {
    if (seg === "." || seg === "..") return null;
  }
  return parts.join("/");
}

function findEocdOffset(buf) {
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buf.length) return i;
    }
  }
  throw new Error("Tệp ZIP không hợp lệ (không tìm thấy EOCD).");
}

/**
 * Giải nén tệp ZIP thuần Node.js (hỗ trợ Store & Deflate), chặn Zip-Slip & symlink tuyệt đối.
 */
export function extractZipFile(zipPath, destDir, { filter = null, flattenSingleRoot = false } = {}) {
  const buf = fs.readFileSync(zipPath);
  const eocdOffset = findEocdOffset(buf);
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  const entries = [];
  let cursor = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > buf.length || buf.readUInt32LE(cursor) !== CD_SIG) {
      throw new Error("Cấu trúc Central Directory của tệp ZIP bị hỏng.");
    }
    const method = buf.readUInt16LE(cursor + 10);
    const compSize = buf.readUInt32LE(cursor + 20);
    const uncompSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const extAttrs = buf.readUInt32LE(cursor + 38);
    const lfhOffset = buf.readUInt32LE(cursor + 42);

    const rawName = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");
    cursor += 46 + nameLen + extraLen + commentLen;

    const isDir = rawName.endsWith("/");
    // Unix symlink check: (extAttrs >>> 16) & 0o170000 === 0o120000
    const unixMode = (extAttrs >>> 16) & 0o170000;
    if (unixMode === 0o120000) continue; // Bỏ qua symlink vì lý do bảo mật

    const safeRel = normalizeSafeZipRelPath(rawName);
    if (!safeRel) continue;
    entries.push({ safeRel, isDir, method, compSize, uncompSize, lfhOffset, unixMode: (extAttrs >>> 16) & 0o777 });
  }

  let stripPrefix = "";
  if (flattenSingleRoot && entries.length > 0) {
    const roots = new Set(entries.map((e) => e.safeRel.split("/")[0]));
    if (roots.size === 1) {
      const onlyRoot = [...roots][0];
      if (entries.every((e) => e.safeRel === onlyRoot || e.safeRel.startsWith(`${onlyRoot}/`))) {
        stripPrefix = `${onlyRoot}/`;
      }
    }
  }

  fs.mkdirSync(destDir, { recursive: true });
  const realDest = fs.realpathSync(destDir);
  const extracted = [];

  for (const ent of entries) {
    let outRel = ent.safeRel;
    if (stripPrefix) {
      if (outRel === stripPrefix.slice(0, -1)) continue;
      if (outRel.startsWith(stripPrefix)) outRel = outRel.slice(stripPrefix.length);
    }
    const cleanRel = normalizeSafeZipRelPath(outRel);
    if (!cleanRel) continue;
    if (typeof filter === "function" && !filter(cleanRel, ent)) continue;

    const targetPath = path.resolve(realDest, cleanRel);
    const relCheck = path.relative(realDest, targetPath);
    if (!relCheck || relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
      throw new Error(`Phát hiện Zip-Slip khi giải nén: ${cleanRel}`);
    }

    if (ent.isDir) {
      fs.mkdirSync(targetPath, { recursive: true });
      continue;
    }

    if (ent.lfhOffset + 30 > buf.length || buf.readUInt32LE(ent.lfhOffset) !== LFH_SIG) {
      throw new Error(`Header tệp nén bị hỏng tại ${cleanRel}`);
    }
    const lfhNameLen = buf.readUInt16LE(ent.lfhOffset + 26);
    const lfhExtraLen = buf.readUInt16LE(ent.lfhOffset + 28);
    const dataStart = ent.lfhOffset + 30 + lfhNameLen + lfhExtraLen;
    const compData = buf.subarray(dataStart, dataStart + ent.compSize);

    let outBuf;
    if (ent.method === 0) {
      outBuf = compData;
    } else if (ent.method === 8) {
      outBuf = zlib.inflateRawSync(compData);
    } else {
      throw new Error(`Không hỗ trợ thuật toán nén ZIP method=${ent.method} cho ${cleanRel}`);
    }

    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, outBuf);
    if (process.platform !== "win32" && ent.unixMode && (ent.unixMode & 0o111) !== 0) {
      try {
        fs.chmodSync(targetPath, ent.unixMode);
      } catch {
        // ignore chmod errors
      }
    }
    extracted.push(cleanRel);
  }

  return extracted;
}
