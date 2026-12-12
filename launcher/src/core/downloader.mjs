import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";

export const ALLOWED_DOWNLOAD_HOSTS = Object.freeze([
  "bowcobble.io.vn",
  "www.bowcobble.io.vn",
  "cobblevn.vn",
  "www.cobblevn.vn",
  "piston-meta.mojang.com",
  "piston-data.mojang.com",
  "launchermeta.mojang.com",
  "launcher.mojang.com",
  "resources.download.minecraft.net",
  "libraries.minecraft.net",
  "maven.fabricmc.net",
  "meta.fabricmc.net",
  "cdn.modrinth.com",
  "api.adoptium.net",
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "codeload.github.com",
]);

export function isAllowedDownloadUrl(rawUrl, extraOrigins = []) {
  if (typeof rawUrl !== "string") return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048 || /[\s\r\n\0\t]/.test(trimmed)) return false;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password) return false;

  const allowedOrigins = new Set(
    (Array.isArray(extraOrigins) ? extraOrigins : [])
      .map((o) => {
        try {
          return new URL(String(o)).origin.toLowerCase();
        } catch {
          return "";
        }
      })
      .filter(Boolean)
  );

  if (allowedOrigins.has(parsed.origin.toLowerCase())) {
    if (parsed.protocol === "https:") return true;
    if (parsed.protocol === "http:" && (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost")) {
      return true;
    }
    return false;
  }

  if (parsed.protocol !== "https:") return false;
  const host = parsed.hostname.toLowerCase();
  return ALLOWED_DOWNLOAD_HOSTS.includes(host);
}

export function hashFileStream(filePath, algo = "sha1") {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash(algo);
    const rs = fs.createReadStream(filePath);
    rs.on("data", (chunk) => hash.update(chunk));
    rs.on("end", () => resolve(hash.digest("hex").toLowerCase()));
    rs.on("error", reject);
  });
}

export async function verifyExistingFile(filePath, { sha512 = "", sha256 = "", sha1 = "", size = 0 } = {}) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (size > 0 && stat.size !== size) return false;
    if (sha512) return (await hashFileStream(filePath, "sha512")) === sha512.toLowerCase();
    if (sha256) return (await hashFileStream(filePath, "sha256")) === sha256.toLowerCase();
    if (sha1) return (await hashFileStream(filePath, "sha1")) === sha1.toLowerCase();
    return stat.size > 0;
  } catch {
    return false;
  }
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Đã huỷ tải."));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("Đã huỷ tải."));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Tải tệp an toàn (strict HTTPS allowlist + streaming .tmp + kiểm SHA + atomic rename).
 */
export async function downloadFileAtomic({
  url,
  destPath,
  sha512 = "",
  sha256 = "",
  sha1 = "",
  size = 0,
  extraOrigins = [],
  signal,
  onBytes,
  retries = 3,
  fetchImpl = fetch,
}) {
  if (!isAllowedDownloadUrl(url, extraOrigins)) {
    throw new Error(`Chặn URL tải không hợp lệ / không thuộc nguồn tin cậy: ${url}`);
  }

  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const hashAlgo = sha512 ? "sha512" : sha256 ? "sha256" : sha1 ? "sha1" : null;
  const expectedHash = (sha512 || sha256 || sha1 || "").toLowerCase();

  let lastErr = null;
  for (let attempt = 1; attempt <= retries; attempt++) {
    if (signal?.aborted) throw new Error("Người dùng đã huỷ tải.");
    const tmpPath = `${destPath}.${process.pid}.${Date.now()}.${attempt}.tmp`;
    let downloadedThisAttempt = 0;

    try {
      const resp = await fetchImpl(url, {
        redirect: "follow",
        signal,
        headers: { "User-Agent": "CobbleVNLauncher/1.0.0" },
      });
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status} khi tải ${path.basename(destPath)}`);
      }
      if (resp.url && !isAllowedDownloadUrl(resp.url, extraOrigins)) {
        throw new Error(`Chặn redirect sang nguồn không tin cậy: ${resp.url}`);
      }
      if (!resp.body) {
        throw new Error(`Phản hồi rỗng khi tải ${path.basename(destPath)}`);
      }

      const hasher = hashAlgo ? crypto.createHash(hashAlgo) : null;
      const ws = fs.createWriteStream(tmpPath);
      const nodeStream = Readable.fromWeb(resp.body);

      await new Promise((resolve, reject) => {
        const onAbort = () => {
          nodeStream.destroy(new Error("Người dùng đã huỷ tải."));
          ws.destroy();
        };
        signal?.addEventListener("abort", onAbort, { once: true });

        nodeStream.on("data", (chunk) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          if (hasher) hasher.update(buf);
          downloadedThisAttempt += buf.length;
          if (typeof onBytes === "function") onBytes(buf.length);
        });
        nodeStream.on("error", (err) => {
          signal?.removeEventListener("abort", onAbort);
          ws.destroy();
          reject(err);
        });
        ws.on("error", (err) => {
          signal?.removeEventListener("abort", onAbort);
          nodeStream.destroy();
          reject(err);
        });
        ws.on("finish", () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        });
        nodeStream.pipe(ws);
      });

      if (size > 0 && downloadedThisAttempt !== size) {
        throw new Error(
          `Sai dung lượng tệp ${path.basename(destPath)} (nhận ${downloadedThisAttempt}, cần ${size}).`
        );
      }
      if (hasher && expectedHash) {
        const actual = hasher.digest("hex").toLowerCase();
        if (actual !== expectedHash) {
          throw new Error(
            `Sai mã kiểm tra ${hashAlgo.toUpperCase()} cho ${path.basename(destPath)} — tệp có thể bị lỗi mạng.`
          );
        }
      }

      fs.renameSync(tmpPath, destPath);
      return { destPath, bytes: downloadedThisAttempt };
    } catch (err) {
      lastErr = err;
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // ignore cleanup error
      }
      if (signal?.aborted || attempt >= retries) break;
      await sleep(500 * attempt, signal);
    }
  }

  throw lastErr || new Error(`Tải thất bại: ${path.basename(destPath)}`);
}

/**
 * Chạy hàng đợi kiểm tra + tải song song giới hạn `concurrency` với báo cáo tiến độ MB/s.
 */
export async function runDownloadQueue(
  items,
  { concurrency = 6, extraOrigins = [], signal, onProgress, fetchImpl = fetch } = {}
) {
  const totalFiles = items.length;
  const totalBytesKnown = items.reduce((sum, it) => sum + (Number(it.size) > 0 ? Number(it.size) : 0), 0);
  let completedFiles = 0;
  let downloadedFiles = 0;
  let skippedFiles = 0;
  let completedBytes = 0;
  let networkBytes = 0;
  const startedAt = Date.now();
  let lastEmitAt = 0;

  const emit = (currentLabel = "", force = false) => {
    const now = Date.now();
    if (!force && now - lastEmitAt < 120) return;
    lastEmitAt = now;
    const elapsedSec = Math.max(0.2, (now - startedAt) / 1000);
    const speedBps = Math.round(networkBytes / elapsedSec);
    if (typeof onProgress === "function") {
      onProgress({
        completedFiles,
        totalFiles,
        downloadedFiles,
        skippedFiles,
        completedBytes,
        totalBytes: Math.max(totalBytesKnown, completedBytes),
        speedBps,
        currentLabel,
      });
    }
  };

  let nextIdx = 0;
  const workerCount = Math.max(1, Math.min(concurrency, totalFiles || 1));

  async function worker() {
    while (true) {
      if (signal?.aborted) throw new Error("Người dùng đã huỷ tải.");
      const idx = nextIdx++;
      if (idx >= totalFiles) return;
      const item = items[idx];
      const label = item.label || path.basename(item.destPath);

      const alreadyValid = await verifyExistingFile(item.destPath, item);
      if (alreadyValid) {
        skippedFiles++;
        completedFiles++;
        if (Number(item.size) > 0) completedBytes += Number(item.size);
        emit(label);
        continue;
      }

      await downloadFileAtomic({
        url: item.url,
        destPath: item.destPath,
        sha512: item.sha512 || "",
        sha256: item.sha256 || "",
        sha1: item.sha1 || "",
        size: Number(item.size) || 0,
        extraOrigins,
        signal,
        fetchImpl,
        onBytes: (delta) => {
          completedBytes += delta;
          networkBytes += delta;
          emit(label);
        },
      });
      downloadedFiles++;
      completedFiles++;
      emit(label);
    }
  }

  emit("", true);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  emit("", true);

  return { totalFiles, downloadedFiles, skippedFiles, networkBytes };
}
